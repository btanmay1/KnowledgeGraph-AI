import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Queryable } from '@kg/database';
import { Ledger, projectPending, type EdgeFilter, type Scope } from '@kg/graph-engine';
import { describeFacts } from '@kg/reasoning-engine';
import { conflict, notFound, Ontology, PARTIAL_DATE, RELATION_NAME } from '@kg/shared';
import { publish } from '@kg/queue';
import { audit, authorizeKb, authorizeRow, type Context } from '../context.ts';
import { Id, IdParams, KbQuery, List, page, Page } from '../schemas.ts';

const EdgeQuery = z.object({
  types: List, min_confidence: z.coerce.number().min(0).max(1).optional(), time: z.enum(['any', 'current', 'historical', 'as_of']).default('any'), as_of: z.string().regex(PARTIAL_DATE).optional(),
});
const edgeFilter = (q: z.infer<typeof EdgeQuery>): EdgeFilter => ({ types: q.types?.filter((t) => RELATION_NAME.test(t)), minConfidence: q.min_confidence, time: { mode: q.as_of ? 'as_of' : q.time === 'as_of' ? 'any' : q.time, date: q.as_of ?? null } });

export const graphRoutes = (ctx: Context): FastifyPluginAsyncZod => async (app) => {
  const { db, graph } = ctx;

  /** Every edit: take the lock, change the ledger, write the audit row, then project. */
  async function edit<T>(req: FastifyRequest, scope: Scope, action: string, target: { type: string; id: string; detail?: Record<string, unknown> }, fn: (l: Ledger, q: Queryable) => Promise<T>): Promise<T> {
    const out = await db.kbTx(scope.kbId, async (q) => { const r = await fn(await Ledger.open(q, scope), q); await audit(q, req, action, target); return r; });
    await projectPending(db, graph, scope.kbId).catch((err) => req.log.warn({ err }, 'graph projection deferred to the worker'));
    await publish(ctx.redis, { org_id: scope.orgId, kb_id: scope.kbId, type: 'graph', payload: { changed: true } });
    return out;
  }

  app.get('/graph/entities', { schema: { tags: ['Graph'], summary: 'Search and list entities', querystring: KbQuery.extend(Page.shape).extend({ search: z.string().max(200).optional(), type: List, sort: z.enum(['connections', 'name', 'confidence', 'updated_at']).default('connections') }) } }, async (req) => {
    const f = req.query;
    const { scope } = await authorizeKb(ctx, req, f.knowledge_base_id, 'viewer');
    const params: unknown[] = [scope.kbId];
    const w = [`e.kb_id = $1`, `e.status = 'active'`];
    if (f.type?.length) { params.push(f.type); w.push(`e.type = ANY($${params.length})`); }
    if (f.search?.trim()) {
      params.push(`%${f.search.trim().replace(/[\\%_]/g, '\\$&')}%`);
      w.push(`(e.canonical_name ILIKE $${params.length} OR EXISTS (SELECT 1 FROM entity_aliases a WHERE a.entity_id = e.id AND a.alias ILIKE $${params.length}))`);
    }
    params.push(f.limit, f.offset);
    const order = { connections: 'connections DESC, e.canonical_name', name: 'e.canonical_name', confidence: 'e.confidence DESC, e.canonical_name', updated_at: 'e.updated_at DESC' }[f.sort];
    return page(await db.query(`SELECT e.id, e.canonical_name AS name, e.type, e.description, e.confidence, e.created_at, e.updated_at,
        (SELECT coalesce(array_agg(a.alias ORDER BY a.alias), '{}') FROM entity_aliases a WHERE a.entity_id = e.id) AS aliases,
        (SELECT count(*) FROM relationships r WHERE (r.source_entity_id = e.id OR r.target_entity_id = e.id) AND NOT r.negated AND r.review_status <> 'rejected') AS connections,
        (SELECT count(DISTINCT m.document_id) FROM entity_mentions m WHERE m.entity_id = e.id) AS document_count, count(*) OVER () AS total
      FROM entities_metadata e WHERE ${w.join(' AND ')} ORDER BY ${order}, e.id LIMIT $${params.length - 1} OFFSET $${params.length}`, params), f);
  });

  app.get('/graph/entities/:id', { schema: { tags: ['Graph'], summary: 'Entity with aliases, facts, mentions and sources. A merged ID resolves to its survivor.', params: IdParams } }, async (req) => {
    let { row, scope } = await authorizeRow(ctx, req, 'entities_metadata', req.params.id, 'viewer', 'Entity');
    const mergedFrom = row.status === 'merged' ? row.id : null;
    if (row.merged_into) row = (await db.one('SELECT * FROM entities_metadata WHERE id = $1', [row.merged_into]))!;
    const [aliases, facts, mentions, documents, merges] = await Promise.all([
      db.query('SELECT alias, source FROM entity_aliases WHERE entity_id = $1 ORDER BY alias', [row.id]),
      db.query(`SELECT r.id, r.type, r.attributes, r.confidence, r.valid_from, r.valid_to, r.valid_to_inferred, r.negated, r.temporal_status, r.review_status, r.evidence_count,
          r.source_entity_id = $1 AS outgoing, o.id AS other_id, o.canonical_name AS other_name, o.type AS other_type, EXISTS (SELECT 1 FROM conflicts c WHERE c.status = 'open' AND r.id IN (c.relationship_a, c.relationship_b)) AS has_conflict
        FROM relationships r JOIN entities_metadata o ON o.id = CASE WHEN r.source_entity_id = $1 THEN r.target_entity_id ELSE r.source_entity_id END
        WHERE r.source_entity_id = $1 OR r.target_entity_id = $1 ORDER BY r.type, r.valid_from NULLS LAST, o.canonical_name LIMIT 500`, [row.id]),
      db.query(`SELECT m.id, m.surface, m.type, m.confidence, m.page, m.char_start, m.char_end, m.document_id, m.version_id, d.title AS document_title, substring(c.content FROM greatest(1, m.char_start - c.char_start - 80) FOR 240) AS context
        FROM entity_mentions m JOIN documents d ON d.id = m.document_id JOIN document_chunks c ON c.id = m.chunk_id WHERE m.entity_id = $1 ORDER BY d.title, m.char_start LIMIT 200`, [row.id]),
      db.query('SELECT d.id, d.title, d.format, count(*) AS mentions FROM entity_mentions m JOIN documents d ON d.id = m.document_id WHERE m.entity_id = $1 GROUP BY d.id ORDER BY mentions DESC', [row.id]),
      db.query('SELECT id, absorbed_id, method, detail, created_at FROM entity_merges WHERE survivor_id = $1 AND undone_at IS NULL ORDER BY created_at DESC', [row.id]),
    ]);
    return { id: row.id, knowledge_base_id: scope.kbId, merged_from: mergedFrom, name: row.canonical_name, type: row.type, description: row.description, attributes: row.attributes, confidence: row.confidence, pinned: row.pinned, created_at: row.created_at, updated_at: row.updated_at, aliases, relationships: facts, mentions, documents, merges };
  });

  app.get('/graph/entities/:id/neighbors', { schema: { tags: ['Graph'], summary: 'Directly connected entities', params: IdParams, querystring: EdgeQuery.extend({ limit: z.coerce.number().int().min(1).max(200).default(50) }) } }, async (req) => {
    const { row, scope } = await authorizeRow(ctx, req, 'entities_metadata', req.params.id, 'viewer', 'Entity');
    return graph.subgraph(scope, [row.merged_into ?? row.id], 1, edgeFilter(req.query), req.query.limit + 1);
  });

  app.get('/graph/subgraph', { schema: { tags: ['Graph'], summary: 'Neighbourhood of chosen entities, or the best-connected part of the graph', querystring: KbQuery.extend(EdgeQuery.shape).extend({ entity_ids: List, entity_types: List, depth: z.coerce.number().int().min(0).max(8).default(1), limit: z.coerce.number().int().min(1).max(500).default(60) }) } }, async (req) => {
    const f = req.query;
    const { scope } = await authorizeKb(ctx, req, f.knowledge_base_id, 'viewer');
    const ids = (f.entity_ids ?? []).filter((i) => Id.safeParse(i).success);
    return ids.length ? graph.subgraph(scope, ids, f.depth, edgeFilter(f), f.limit) : graph.overview(scope, { ...edgeFilter(f), entityTypes: f.entity_types }, f.limit);
  });

  app.get('/graph/paths', { schema: { tags: ['Graph'], summary: 'Shortest paths between two entities', querystring: KbQuery.extend(EdgeQuery.shape).extend({ from: Id, to: Id, max_depth: z.coerce.number().int().min(1).max(8).default(5), limit: z.coerce.number().int().min(1).max(20).default(5) }) } }, async (req) => {
    const f = req.query;
    const { scope } = await authorizeKb(ctx, req, f.knowledge_base_id, 'viewer');
    return { items: await graph.paths(scope, f.from, f.to, f.max_depth, f.limit, edgeFilter(f)) };
  });

  app.get('/graph/centrality', { schema: { tags: ['Graph'], summary: 'Most influential entities by PageRank', querystring: KbQuery.extend({ limit: z.coerce.number().int().min(1).max(100).default(20) }) } }, async (req) => {
    const { scope } = await authorizeKb(ctx, req, req.query.knowledge_base_id, 'viewer');
    return { items: await graph.centrality(scope, req.query.limit) };
  });

  app.get('/graph/relationships/:id', { schema: { tags: ['Graph'], summary: 'One fact with its evidence and its history', params: IdParams } }, async (req) => {
    const { row: r } = await authorizeRow(ctx, req, 'relationships', req.params.id, 'viewer', 'Relationship');
    const [names, evidence, history, conflicts] = await Promise.all([
      db.query('SELECT id, canonical_name AS name, type FROM entities_metadata WHERE id = ANY($1)', [[r.source_entity_id, r.target_entity_id]]),
      db.query('SELECT e.id, e.document_id, e.version_id, d.title AS document_title, d.reliability, d.published_at, e.passage, e.section, e.page, e.char_start, e.char_end, e.confidence, e.valid_from, e.valid_to, e.extractor, e.extracted_at FROM relationship_evidence e JOIN documents d ON d.id = e.document_id WHERE e.relationship_id = $1 ORDER BY e.confidence DESC', [r.id]),
      db.query('SELECT id, attributes, valid_from, valid_to, valid_to_inferred, temporal_status, negated, review_status, confidence FROM relationships WHERE kb_id = $1 AND source_entity_id = $2 AND target_entity_id = $3 AND type = $4 ORDER BY valid_from NULLS LAST', [r.kb_id, r.source_entity_id, r.target_entity_id, r.type]),
      db.query('SELECT id, kind, explanation, status FROM conflicts WHERE relationship_a = $1 OR relationship_b = $1', [r.id]),
    ]);
    const n = new Map(names.map((x) => [x.id, x]));
    return { id: r.id, type: r.type, description: r.description, attributes: r.attributes, confidence: r.confidence, valid_from: r.valid_from, valid_to: r.valid_to, valid_to_inferred: r.valid_to_inferred, negated: r.negated, temporal_status: r.temporal_status, review_status: r.review_status, extracted_at: r.extracted_at, source: n.get(r.source_entity_id), target: n.get(r.target_entity_id), evidence, history, conflicts };
  });

  // --- curation ---
  app.post('/graph/relationships/:id/review', { schema: { tags: ['Curation'], summary: 'Confirm or reject a fact', params: IdParams, body: z.object({ status: z.enum(['unreviewed', 'confirmed', 'rejected']) }) } }, async (req) => {
    const { row, scope } = await authorizeRow(ctx, req, 'relationships', req.params.id, 'editor', 'Relationship');
    await edit(req, scope, 'relationship.review', { type: 'relationship', id: row.id, detail: req.body }, (l) => l.review(row.id, req.body.status));
    return { ok: true };
  });
  app.patch('/graph/entities/:id', { schema: { tags: ['Curation'], summary: 'Rename or retype an entity', params: IdParams, body: z.object({ name: z.string().trim().min(1).max(300), type: z.string() }).partial() } }, async (req) => {
    const { row, scope } = await authorizeRow(ctx, req, 'entities_metadata', req.params.id, 'editor', 'Entity');
    await edit(req, scope, 'entity.update', { type: 'entity', id: row.id, detail: req.body }, (l) => l.updateEntity(row.id, req.body));
    return { ok: true };
  });
  const AliasBody = z.object({ alias: z.string().trim().min(1).max(300) });
  app.post('/graph/entities/:id/aliases', { schema: { tags: ['Curation'], summary: 'Add an alias', params: IdParams, body: AliasBody } }, async (req) => {
    const { row, scope } = await authorizeRow(ctx, req, 'entities_metadata', req.params.id, 'editor', 'Entity');
    await edit(req, scope, 'entity.alias_add', { type: 'entity', id: row.id, detail: req.body }, (l) => l.setAlias(row.id, req.body.alias, true));
    return { ok: true };
  });
  app.delete('/graph/entities/:id/aliases', { schema: { tags: ['Curation'], summary: 'Remove an alias that a person added', params: IdParams, querystring: AliasBody } }, async (req) => {
    const { row, scope } = await authorizeRow(ctx, req, 'entities_metadata', req.params.id, 'editor', 'Entity');
    await edit(req, scope, 'entity.alias_remove', { type: 'entity', id: row.id, detail: req.query }, (l) => l.setAlias(row.id, req.query.alias, false));
    return { ok: true };
  });
  app.post('/graph/entities/merge', { schema: { tags: ['Curation'], summary: 'Merge one entity into another', body: z.object({ survivor_id: Id, absorbed_id: Id }) } }, async (req) => {
    const { row, scope } = await authorizeRow(ctx, req, 'entities_metadata', req.body.survivor_id, 'editor', 'Entity');
    const merge_id = await edit(req, scope, 'entity.merge', { type: 'entity', id: row.id, detail: req.body }, (l) => l.merge(req.body.survivor_id, req.body.absorbed_id, 'manual', req.principal!.userId));
    return { merge_id };
  });
  app.post('/graph/merges/:id/undo', { schema: { tags: ['Curation'], summary: 'Undo a merge', params: IdParams } }, async (req) => {
    const { row, scope } = await authorizeRow(ctx, req, 'entity_merges', req.params.id, 'editor', 'Merge');
    return edit(req, scope, 'entity.unmerge', { type: 'entity', id: row.survivor_id }, (l) => l.undoMerge(row.id));
  });
  app.post('/graph/entities/:id/split', { schema: { tags: ['Curation'], summary: 'Move some mentions, and the facts from those passages, to a new entity', params: IdParams, body: z.object({ mention_ids: z.array(Id).min(1).max(500), name: z.string().trim().min(1).max(300) }) } }, async (req) => {
    const { row, scope } = await authorizeRow(ctx, req, 'entities_metadata', req.params.id, 'editor', 'Entity');
    return { entity_id: await edit(req, scope, 'entity.split', { type: 'entity', id: row.id, detail: { name: req.body.name } }, (l) => l.split(row.id, req.body.mention_ids, req.body.name, req.principal!.userId)) };
  });

  app.get('/graph/resolution-candidates', { schema: { tags: ['Curation'], summary: 'Possible duplicates waiting for a person', querystring: KbQuery.extend(Page.shape).extend({ status: z.enum(['pending', 'merged', 'rejected']).default('pending') }) } }, async (req) => {
    const f = req.query;
    const { scope } = await authorizeKb(ctx, req, f.knowledge_base_id, 'viewer');
    const side = (x: string) => `jsonb_build_object('id', ${x}.id, 'name', ${x}.canonical_name, 'type', ${x}.type, 'context', (SELECT substring(c.content FROM greatest(1, m.char_start - c.char_start - 80) FOR 240) FROM entity_mentions m JOIN document_chunks c ON c.id = m.chunk_id WHERE m.entity_id = ${x}.id LIMIT 1))`;
    return page(await db.query(`SELECT r.id, r.score, r.signals, r.reason, r.status, r.created_at, ${side('a')} AS a, ${side('b')} AS b, count(*) OVER () AS total FROM resolution_candidates r JOIN entities_metadata a ON a.id = r.entity_a JOIN entities_metadata b ON b.id = r.entity_b
      WHERE r.kb_id = $1 AND r.status = $2 ORDER BY r.score DESC, r.id LIMIT $3 OFFSET $4`, [scope.kbId, f.status, f.limit, f.offset]), f);
  });
  app.post('/graph/resolution-candidates/:id/decide', { schema: { tags: ['Curation'], summary: 'Merge a possible duplicate, or keep the two apart for good', params: IdParams, body: z.object({ decision: z.enum(['merge', 'reject']), survivor_id: Id.optional() }) } }, async (req) => {
    const { row, scope } = await authorizeRow(ctx, req, 'resolution_candidates', req.params.id, 'editor', 'Candidate');
    if (row.status !== 'pending') throw conflict('This has already been decided');
    const survivor = req.body.survivor_id ?? row.entity_a;
    if (![row.entity_a, row.entity_b].includes(survivor)) throw notFound('Survivor');
    await edit(req, scope, `resolution.${req.body.decision}`, { type: 'entity', id: survivor }, async (l, q) => {
      if (req.body.decision === 'reject') return l.keepApart(row.entity_a, row.entity_b, 'A person confirmed these are different.', req.principal!.userId);
      await q.query(`UPDATE resolution_candidates SET status = 'merged', decided_by = $2, decided_at = now() WHERE id = $1`, [row.id, req.principal!.userId]);
      await l.merge(survivor, survivor === row.entity_a ? row.entity_b : row.entity_a, 'reviewed', req.principal!.userId, { score: row.score });
    });
    return { ok: true };
  });

  app.get('/graph/conflicts', { schema: { tags: ['Curation'], summary: 'Contradicting facts with the evidence on each side', querystring: KbQuery.extend(Page.shape).extend({ status: z.enum(['open', 'resolved', 'dismissed']).default('open') }) } }, async (req) => {
    const f = req.query;
    const { scope, kb } = await authorizeKb(ctx, req, f.knowledge_base_id, 'viewer');
    const rows = await db.query('SELECT c.*, count(*) OVER () AS total FROM conflicts c WHERE c.kb_id = $1 AND c.status = $2 ORDER BY c.created_at DESC, c.id LIMIT $3 OFFSET $4', [scope.kbId, f.status, f.limit, f.offset]);
    const ids = rows.flatMap((r) => [r.relationship_a, r.relationship_b]);
    const text = await describeFacts(db, ids, new Ontology(kb.ontology));
    const rel = new Map((await db.query('SELECT id, confidence, valid_from, valid_to, temporal_status, review_status FROM relationships WHERE id = ANY($1)', [ids])).map((r) => [r.id, r]));
    const ev = Map.groupBy(await db.query('SELECT e.id, e.relationship_id, e.document_id, e.version_id, d.title AS document_title, d.reliability, d.published_at, e.passage, e.page, e.char_start, e.char_end, e.confidence FROM relationship_evidence e JOIN documents d ON d.id = e.document_id WHERE e.relationship_id = ANY($1) ORDER BY e.confidence DESC', [ids]), (e) => e.relationship_id);
    const side = (id: string) => ({ ...rel.get(id), id, text: text.get(id), evidence: ev.get(id) ?? [] });
    return page(rows.map((r) => ({ id: r.id, kind: r.kind, explanation: r.explanation, status: r.status, preferred_relationship_id: r.preferred_relationship_id, resolution_note: r.resolution_note, resolved_at: r.resolved_at, created_at: r.created_at, a: side(r.relationship_a), b: side(r.relationship_b), total: r.total })), f);
  });
  app.post('/graph/conflicts/:id/resolve', { schema: { tags: ['Curation'], summary: 'Prefer one side, dismiss the conflict, or reopen it', params: IdParams, body: z.object({ action: z.enum(['prefer', 'dismiss', 'reopen']), preferred_relationship_id: Id.nullable().default(null), note: z.string().trim().max(1000).default('') }) } }, async (req) => {
    const { row, scope } = await authorizeRow(ctx, req, 'conflicts', req.params.id, 'editor', 'Conflict');
    await edit(req, scope, `conflict.${req.body.action}`, { type: 'conflict', id: row.id, detail: req.body }, (l) => l.resolveConflict(row.id, req.body.action, req.body.preferred_relationship_id, req.body.note, req.principal!.userId));
    return { ok: true };
  });
};
