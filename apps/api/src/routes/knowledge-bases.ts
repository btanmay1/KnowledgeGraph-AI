import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { Readable } from 'node:stream';
import { conflict, CustomOntologySchema, notFound, Ontology } from '@kg/shared';
import { projectPending } from '@kg/graph-engine';
import { audit, authorizeKb, authorizeRow, requireRole, visibleKb, type Context } from '../context.ts';
import { Id, IdParams, KbQuery } from '../schemas.ts';

const Settings = z.object({
  retrieval: z.object({
    strategy: z.enum(['rrf', 'weighted']).optional(),
    weights: z.object({ vector: z.number().min(0).max(5), keyword: z.number().min(0).max(5), graph: z.number().min(0).max(5) }).partial().optional(),
    k: z.number().int().min(1).max(50).optional(), maxHops: z.number().int().min(0).max(4).optional(),
    minVectorScore: z.number().min(0).max(1).optional(), minEdgeConfidence: z.number().min(0).max(1).optional(),
  }).optional(),
});

// Defaults are added for creation only: in a partial update they would overwrite stored values.
const Fields = z.object({ name: z.string().trim().min(1).max(120), description: z.string().trim().max(2000), visibility: z.enum(['organization', 'restricted']), ontology: CustomOntologySchema, settings: Settings });
const Body = Fields.extend({ description: Fields.shape.description.default(''), visibility: Fields.shape.visibility.default('organization'), ontology: CustomOntologySchema.default({ entity_types: [], relation_types: [] }), settings: Settings.default({}) });

const STATS = `(SELECT count(*) FROM documents d WHERE d.kb_id = k.id) AS document_count,
  (SELECT count(*) FROM entities_metadata e WHERE e.kb_id = k.id AND e.status = 'active') AS entity_count,
  (SELECT count(*) FROM relationships r WHERE r.kb_id = k.id AND NOT r.negated AND r.review_status <> 'rejected') AS relationship_count,
  (SELECT count(*) FROM processing_jobs j WHERE j.kb_id = k.id AND j.status IN ('queued','running','failed')) AS active_jobs,
  (SELECT count(*) FROM documents d WHERE d.kb_id = k.id AND d.status = 'failed') AS failed_documents,
  (SELECT count(*) FROM conflicts c WHERE c.kb_id = k.id AND c.status = 'open') AS open_conflicts,
  (SELECT count(*) FROM resolution_candidates c WHERE c.kb_id = k.id AND c.status = 'pending') AS pending_reviews`;
const COLS = 'k.id, k.name, k.description, k.visibility, k.ontology, k.settings, k.created_at, k.updated_at';

export const knowledgeBaseRoutes = (ctx: Context): FastifyPluginAsyncZod => async (app) => {
  const { db } = ctx;
  const unique = (e: { code?: string }) => { throw e.code === '23505' ? conflict('A knowledge base with this name already exists') : e; };

  app.post('/knowledge-bases', { schema: { tags: ['Knowledge bases'], summary: 'Create a knowledge base', body: Body } }, async (req, reply) => {
    const p = requireRole(req, 'editor');
    const b = req.body;
    const kb = await db.tx(async (q) => {
      const r = await q.one('INSERT INTO knowledge_bases (org_id, name, description, visibility, ontology, settings, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id', [p.orgId, b.name, b.description, b.visibility, JSON.stringify(b.ontology), JSON.stringify(b.settings), p.userId]);
      if (b.visibility === 'restricted' && p.userId) await q.query(`INSERT INTO knowledge_base_members (kb_id, user_id, role) VALUES ($1,$2,'admin')`, [r!.id, p.userId]);
      await audit(q, req, 'knowledge_base.create', { type: 'knowledge_base', id: r!.id, detail: { name: b.name } });
      return r!;
    }).catch(unique);
    return reply.status(201).send({ id: kb!.id, name: b.name });
  });

  app.get('/knowledge-bases', { schema: { tags: ['Knowledge bases'], summary: 'List knowledge bases with counts' } }, async (req) => {
    const p = requireRole(req, 'viewer');
    return { items: await db.query(`SELECT ${COLS}, ${STATS} FROM knowledge_bases k WHERE ${visibleKb(p)} ORDER BY k.name`, [p.orgId, p.userId]) };
  });

  app.get('/knowledge-bases/:id', { schema: { tags: ['Knowledge bases'], summary: 'One knowledge base, its counts and its effective ontology', params: IdParams } }, async (req) => {
    const { kb, role } = await authorizeKb(ctx, req, req.params.id, 'viewer');
    const o = new Ontology(kb.ontology);
    return { ...(await db.one(`SELECT ${COLS}, ${STATS} FROM knowledge_bases k WHERE k.id = $1`, [kb.id])), role, entity_types: o.entityTypes, relation_types: [...o.relations.values()] };
  });

  app.patch('/knowledge-bases/:id', { schema: { tags: ['Knowledge bases'], summary: 'Update name, access, ontology or retrieval settings', params: IdParams, body: Fields.partial() } }, async (req) => {
    const { kb } = await authorizeKb(ctx, req, req.params.id, 'admin');
    const raw = req.body;
    await db.query(`UPDATE knowledge_bases SET name = coalesce($2, name), description = coalesce($3, description), visibility = coalesce($4, visibility), ontology = coalesce($5, ontology), settings = coalesce($6, settings), updated_at = now() WHERE id = $1`,
      [kb.id, raw.name ?? null, raw.description ?? null, raw.visibility ?? null, raw.ontology ? JSON.stringify(raw.ontology) : null, raw.settings ? JSON.stringify(raw.settings) : null]).catch(unique);
    await audit(db, req, 'knowledge_base.update', { type: 'knowledge_base', id: kb.id, detail: { fields: Object.keys(raw) } });
    return { ok: true };
  });

  app.delete('/knowledge-bases/:id', { schema: { tags: ['Knowledge bases'], summary: 'Delete a knowledge base with its documents, graph and embeddings', params: IdParams } }, async (req) => {
    const { kb, scope } = await authorizeKb(ctx, req, req.params.id, 'admin');
    await db.kbTx(scope.kbId, async (q) => {
      await q.query(`INSERT INTO graph_outbox (org_id, kb_id, kind, ref_id) VALUES ($1,$2,'kb',$2)`, [scope.orgId, scope.kbId]);
      await q.query('DELETE FROM knowledge_bases WHERE id = $1', [scope.kbId]);
      await audit(q, req, 'knowledge_base.delete', { type: 'knowledge_base', id: kb.id, detail: { name: kb.name } });
    });
    await ctx.store.deletePrefix(`${scope.orgId}/${scope.kbId}`);
    await projectPending(db, ctx.graph, scope.kbId).catch((err) => req.log.warn({ err }, 'graph cleanup deferred to the worker'));
    return { ok: true };
  });

  app.post('/knowledge-bases/:id/rebuild', { schema: { tags: ['Knowledge bases'], summary: 'Recompute every fact from stored evidence and rewrite the graph', params: IdParams } }, async (req, reply) => {
    const { scope } = await authorizeKb(ctx, req, req.params.id, 'editor');
    if (await db.one(`SELECT 1 FROM processing_jobs WHERE kb_id = $1 AND kind = 'rebuild' AND status IN ('queued','running')`, [scope.kbId])) throw conflict('A rebuild is already running');
    const id = await ctx.queue.create(db, { ...scope, kind: 'rebuild' });
    await ctx.queue.deliver(id);
    await audit(db, req, 'knowledge_base.rebuild', { type: 'knowledge_base', id: scope.kbId });
    return reply.status(202).send({ job_id: id });
  });

  /** NDJSON, one record per line, so that a large export streams instead of building up in memory. */
  app.get('/knowledge-bases/:id/export', { schema: { tags: ['Knowledge bases'], summary: 'Export documents, entities, relationships and evidence as NDJSON', params: IdParams } }, async (req, reply) => {
    const { scope, kb } = await authorizeKb(ctx, req, req.params.id, 'viewer');
    const sets: [string, string][] = [
      ['document', `SELECT id, title, filename, format, source_url, published_at, reliability, metadata, created_at FROM documents WHERE kb_id = $1`],
      ['entity', `SELECT e.id, e.canonical_name AS name, e.type, e.description, e.attributes, e.confidence, (SELECT coalesce(array_agg(alias), '{}') FROM entity_aliases a WHERE a.entity_id = e.id) AS aliases FROM entities_metadata e WHERE e.kb_id = $1 AND e.status = 'active'`],
      ['relationship', `SELECT id, source_entity_id, target_entity_id, type, attributes, confidence, valid_from, valid_to, valid_to_inferred, negated, temporal_status, review_status FROM relationships WHERE kb_id = $1`],
      ['evidence', `SELECT id, relationship_id, document_id, passage, section, page, char_start, char_end, confidence, valid_from, valid_to, negated, extractor, extracted_at FROM relationship_evidence WHERE kb_id = $1`],
      ['conflict', `SELECT id, kind, relationship_a, relationship_b, explanation, status, preferred_relationship_id, resolution_note FROM conflicts WHERE kb_id = $1`],
    ];
    async function* lines() {
      yield `${JSON.stringify({ kind: 'knowledge_base', id: kb.id, name: kb.name, description: kb.description, ontology: kb.ontology, exported_at: new Date().toISOString() })}\n`;
      for (const [kind, sql] of sets) {
        let last = '00000000-0000-0000-0000-000000000000';
        for (;;) {
          const rows = await db.query(`SELECT * FROM (${sql}) x WHERE id > $2 ORDER BY id LIMIT 2000`, [scope.kbId, last]);
          if (!rows.length) break;
          last = rows.at(-1)!.id;
          yield rows.map((r) => `${JSON.stringify({ kind, ...r })}\n`).join('');
        }
      }
    }
    await audit(db, req, 'knowledge_base.export', { type: 'knowledge_base', id: kb.id });
    return reply.type('application/x-ndjson').header('content-disposition', `attachment; filename="knowledge-base-${kb.id}.ndjson"`).send(Readable.from(lines()));
  });

  // --- access ---
  app.get('/knowledge-bases/:id/members', { schema: { tags: ['Knowledge bases'], summary: 'People with explicit access', params: IdParams } }, async (req) => {
    const { scope } = await authorizeKb(ctx, req, req.params.id, 'viewer');
    return { items: await db.query('SELECT u.id, u.name, u.email, m.role FROM knowledge_base_members m JOIN users u ON u.id = m.user_id WHERE m.kb_id = $1 ORDER BY u.name', [scope.kbId]) };
  });
  app.put('/knowledge-bases/:id/members', { schema: { tags: ['Knowledge bases'], summary: 'Grant or change access', params: IdParams, body: z.object({ user_id: Id, role: z.enum(['viewer', 'editor', 'admin']).nullable() }) } }, async (req) => {
    const { scope } = await authorizeKb(ctx, req, req.params.id, 'admin');
    const { user_id, role } = req.body;
    if (!(await db.one('SELECT 1 FROM organization_members WHERE org_id = $1 AND user_id = $2', [scope.orgId, user_id]))) throw notFound('Member');
    if (role) await db.query('INSERT INTO knowledge_base_members (kb_id, user_id, role) VALUES ($1,$2,$3) ON CONFLICT (kb_id, user_id) DO UPDATE SET role = excluded.role', [scope.kbId, user_id, role]);
    else await db.query('DELETE FROM knowledge_base_members WHERE kb_id = $1 AND user_id = $2', [scope.kbId, user_id]);
    await audit(db, req, 'knowledge_base.access', { type: 'knowledge_base', id: scope.kbId, detail: { user_id, role } });
    return { ok: true };
  });

  // --- folders ---
  app.get('/folders', { schema: { tags: ['Documents'], summary: 'List folders', querystring: KbQuery } }, async (req) => {
    const { scope } = await authorizeKb(ctx, req, req.query.knowledge_base_id, 'viewer');
    return { items: await db.query('SELECT f.id, f.parent_id, f.name, (SELECT count(*) FROM documents d WHERE d.folder_id = f.id) AS document_count FROM folders f WHERE f.kb_id = $1 ORDER BY lower(f.name)', [scope.kbId]) };
  });
  app.post('/folders', { schema: { tags: ['Documents'], summary: 'Create a folder', body: z.object({ knowledge_base_id: Id, parent_id: Id.nullable().default(null), name: z.string().trim().min(1).max(120) }) } }, async (req, reply) => {
    const { scope } = await authorizeKb(ctx, req, req.body.knowledge_base_id, 'editor');
    if (req.body.parent_id && !(await db.one('SELECT 1 FROM folders WHERE id = $1 AND kb_id = $2', [req.body.parent_id, scope.kbId]))) throw notFound('Parent folder');
    const f = await db.one('INSERT INTO folders (org_id, kb_id, parent_id, name) VALUES ($1,$2,$3,$4) RETURNING id, name, parent_id', [scope.orgId, scope.kbId, req.body.parent_id, req.body.name])
      .catch((e) => { throw e.code === '23505' ? conflict('A folder with this name already exists here') : e; });
    return reply.status(201).send(f);
  });
  app.delete('/folders/:id', { schema: { tags: ['Documents'], summary: 'Delete an empty folder', params: IdParams } }, async (req) => {
    const { row } = await authorizeRow(ctx, req, 'folders', req.params.id, 'editor', 'Folder');
    const used = await db.one('WITH RECURSIVE t(id) AS (SELECT $1::uuid UNION SELECT f.id FROM folders f JOIN t ON f.parent_id = t.id) SELECT 1 FROM documents WHERE folder_id IN (SELECT id FROM t) LIMIT 1', [row.id]);
    if (used) throw conflict('Move or delete the documents in this folder first');
    await db.query('DELETE FROM folders WHERE id = $1', [row.id]);
    return { ok: true };
  });
};
