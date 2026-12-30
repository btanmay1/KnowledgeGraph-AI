/**
 * Every change to knowledge goes through here: change evidence, then recompute the triples touched.
 * Callers must hold the knowledge base lock (Database.kbTx).
 */
import { AppError, badRequest, normalizeName, notFound, Ontology, stableId } from '@kg/shared';
import { insertMany, type Queryable, type Row } from '@kg/database';
import { consolidate, type EvidenceInput } from './consolidate.ts';

export type Scope = { orgId: string; kbId: string };
export type Triple = { source: string; type: string; target: string };

export type MentionInput = {
  /** original_id differs when the text used the name of an entity that was merged away. */
  entity_id: string; original_id: string; surface: string; type: string; aliases: string[]; description: string; attributes: Record<string, string>;
  confidence: number; chunk_id: string; char_start: number; char_end: number; page: number | null;
};
export type EvidenceRowInput = {
  source: string; target: string; original_source: string; original_target: string; type: string; chunk_id: string; passage: string; section: string | null; page: number | null;
  char_start: number; char_end: number; description: string; attributes: Record<string, string>; confidence: number;
  valid_from: string | null; valid_to: string | null; negated: boolean; extractor: string;
};

const uniq = <T>(a: T[]) => [...new Set(a)];

export class Ledger {
  constructor(private q: Queryable, private scope: Scope, private ontology: Ontology, private today = new Date().toISOString().slice(0, 10)) {}

  static async open(q: Queryable, scope: Scope) {
    const kb = await q.one('SELECT ontology FROM knowledge_bases WHERE id = $1 AND org_id = $2', [scope.kbId, scope.orgId]);
    if (!kb) throw notFound('Knowledge base');
    return new Ledger(q, scope, new Ontology(kb.ontology));
  }

  private outbox(kind: 'entity' | 'relationship' | 'document' | 'kb', items: { id: string; meta?: Row }[]) {
    return insertMany(this.q, 'graph_outbox', items.map((i) => ({ org_id: this.scope.orgId, kb_id: this.scope.kbId, kind, ref_id: i.id, meta: JSON.stringify(i.meta ?? {}) })));
  }

  /** Replaces everything a document contributes with the given mentions and evidence. */
  async replaceDocument(documentId: string, versionId: string, mentions: MentionInput[], evidence: EvidenceRowInput[]) {
    const { kbId, orgId } = this.scope;
    const before = await this.detach(documentId);
    await this.q.query('UPDATE document_chunks SET active = (version_id = $2) WHERE document_id = $1', [documentId, versionId]);
    await insertMany(this.q, 'entity_mentions', mentions.map((m) => ({
      id: stableId('mention', versionId, m.entity_id, m.char_start, m.surface), org_id: orgId, kb_id: kbId, entity_id: m.entity_id, original_entity_id: m.original_id,
      document_id: documentId, version_id: versionId, chunk_id: m.chunk_id, surface: m.surface, type: m.type, aliases: m.aliases, description: m.description,
      attributes: JSON.stringify(m.attributes), confidence: m.confidence, char_start: m.char_start, char_end: m.char_end, page: m.page,
    })), 'ON CONFLICT (id) DO NOTHING');
    const rows = evidence.filter((e) => e.source !== e.target).map((e) => {
      // Symmetric relationships are stored in one direction so that both phrasings support one fact.
      const flip = this.ontology.get(e.type).symmetric && e.source > e.target;
      const [s, t] = flip ? [e.target, e.source] : [e.source, e.target];
      const [os, ot] = flip ? [e.original_target, e.original_source] : [e.original_source, e.original_target];
      return {
        id: stableId('evidence', versionId, e.char_start, e.char_end, s, e.type, t, e.valid_from, e.valid_to, String(e.negated), JSON.stringify(e.attributes)), org_id: orgId, kb_id: kbId,
        source_entity_id: s, target_entity_id: t, original_source_id: os, original_target_id: ot, type: e.type, document_id: documentId, version_id: versionId,
        chunk_id: e.chunk_id, passage: e.passage, section: e.section, page: e.page, char_start: e.char_start, char_end: e.char_end, description: e.description,
        attributes: JSON.stringify(e.attributes), confidence: e.confidence, valid_from: e.valid_from, valid_to: e.valid_to, negated: e.negated, extractor: e.extractor,
      };
    });
    await insertMany(this.q, 'relationship_evidence', rows, 'ON CONFLICT (id) DO NOTHING');
    const touched = uniq([...before.entities, ...mentions.map((m) => m.entity_id)]);
    await this.recompute([...before.triples, ...rows.map((r) => ({ source: r.source_entity_id, type: r.type, target: r.target_entity_id }))]);
    await this.refreshEntities(touched);
    await this.outbox('document', [{ id: documentId }]);
  }

  /** Deletes a document's evidence, then every fact and entity that no longer has any. */
  async removeDocument(documentId: string) {
    const before = await this.detach(documentId);
    await this.q.query('UPDATE documents SET active_version_id = NULL WHERE id = $1 AND kb_id = $2', [documentId, this.scope.kbId]);
    await this.q.query('DELETE FROM documents WHERE id = $1 AND kb_id = $2', [documentId, this.scope.kbId]);
    await this.recompute(before.triples);
    await this.refreshEntities(before.entities);
    await this.outbox('document', [{ id: documentId }]);
  }

  private async detach(documentId: string) {
    const ev = await this.q.query('DELETE FROM relationship_evidence WHERE document_id = $1 AND kb_id = $2 RETURNING source_entity_id, type, target_entity_id', [documentId, this.scope.kbId]);
    const me = await this.q.query('DELETE FROM entity_mentions WHERE document_id = $1 AND kb_id = $2 RETURNING entity_id', [documentId, this.scope.kbId]);
    return { triples: ev.map((r) => ({ source: r.source_entity_id, type: r.type, target: r.target_entity_id }) as Triple), entities: uniq(me.map((r) => r.entity_id as string)) };
  }

  /** Recomputes facts and conflicts for the triples and everything that can contradict them. */
  async recompute(triples: Triple[]) {
    if (!triples.length) return;
    const { kbId, orgId } = this.scope;
    const keys = uniq(triples.map((t) => `${t.source}|${t.type}|${t.target}`)).map((k) => k.split('|') as [string, string, string]);
    const related = `
      WITH t(s, ty, o) AS (SELECT * FROM unnest($2::uuid[], $3::text[], $4::uuid[])),
      scope(s, ty, o) AS (
        SELECT s, ty, o FROM t UNION SELECT o, ty, s FROM t
        UNION SELECT e.source_entity_id, e.type, e.target_entity_id FROM relationship_evidence e JOIN t ON e.kb_id = $1 AND e.type = t.ty AND e.target_entity_id = t.o AND t.ty = ANY($5::text[])
      )`;
    const exclusive = [...this.ontology.relations.values()].filter((r) => r.exclusiveTarget).map((r) => r.name);
    const params = [kbId, keys.map((k) => k[0]), keys.map((k) => k[1]), keys.map((k) => k[2]), exclusive];
    const evidence = await this.q.query(`${related}
      SELECT e.id, e.source_entity_id AS source, e.target_entity_id AS target, e.type, e.attributes, e.confidence, e.valid_from, e.valid_to, e.negated,
             e.document_id, e.description, e.relationship_id, d.reliability, d.published_at
      FROM relationship_evidence e JOIN scope ON e.source_entity_id = scope.s AND e.type = scope.ty AND e.target_entity_id = scope.o
      JOIN documents d ON d.id = e.document_id WHERE e.kb_id = $1`, params);
    const old = await this.q.query(`${related}
      SELECT r.id, r.review_status, r.source_entity_id AS source, r.type, r.target_entity_id AS target FROM relationships r
      JOIN scope ON r.source_entity_id = scope.s AND r.type = scope.ty AND r.target_entity_id = scope.o WHERE r.kb_id = $1`, params);

    // Human decisions survive: matched by fact first, then by the evidence they were made on.
    const reviewById = new Map(old.map((r) => [r.id as string, r.review_status as string]));
    const linked = uniq(evidence.map((e) => e.relationship_id).filter((x) => x && !reviewById.has(x)));
    if (linked.length) for (const r of await this.q.query('SELECT id, review_status FROM relationships WHERE id = ANY($1)', [linked])) reviewById.set(r.id, r.review_status);
    const reviewByEvidence = new Map(evidence.filter((e) => e.relationship_id).map((e) => [e.id as string, reviewById.get(e.relationship_id)]));
    const review = (f: { id: string; evidence_ids: string[] }) => {
      const own = reviewById.get(f.id);
      if (own) return own;
      const s = uniq(f.evidence_ids.map((i) => reviewByEvidence.get(i)).filter((x) => x !== undefined));
      return s.length === 1 ? s[0]! : 'unreviewed';
    };

    const { facts, conflicts } = consolidate(kbId, evidence as unknown as EvidenceInput[], this.ontology, this.today, (f) => review(f) === 'rejected');
    await insertMany(this.q, 'relationships', facts.map((f) => ({
      id: f.id, org_id: orgId, kb_id: kbId, source_entity_id: f.source, target_entity_id: f.target, type: f.type, description: f.description,
      attributes: JSON.stringify(f.attributes), confidence: f.confidence, valid_from: f.valid_from, valid_to: f.valid_to, valid_to_inferred: f.valid_to_inferred,
      negated: f.negated, temporal_status: f.temporal_status, review_status: review(f), evidence_count: f.evidence_ids.length,
    })), `ON CONFLICT (id) DO UPDATE SET description = excluded.description, attributes = excluded.attributes, confidence = excluded.confidence,
      valid_from = excluded.valid_from, valid_to = excluded.valid_to, valid_to_inferred = excluded.valid_to_inferred, temporal_status = excluded.temporal_status,
      review_status = excluded.review_status, evidence_count = excluded.evidence_count, updated_at = now()`);
    const pairs = facts.flatMap((f) => f.evidence_ids.map((e) => [e, f.id] as const));
    await this.q.query('UPDATE relationship_evidence e SET relationship_id = x.r FROM unnest($1::uuid[], $2::uuid[]) AS x(e, r) WHERE e.id = x.e AND e.relationship_id IS DISTINCT FROM x.r', [pairs.map((p) => p[0]), pairs.map((p) => p[1])]);

    const keep = new Set(facts.map((f) => f.id));
    const gone = old.filter((r) => !keep.has(r.id));
    // Conflicts inside this scope are fully known now, so any other open one is stale. Resolved ones stay as a record.
    const ids = [...keep, ...gone.map((g) => g.id)];
    await this.q.query('DELETE FROM conflicts WHERE status = \'open\' AND (relationship_a = ANY($1) AND relationship_b = ANY($1)) AND NOT id = ANY($2)', [ids, conflicts.map((c) => c.id)]);
    if (gone.length) await this.q.query('DELETE FROM relationships WHERE id = ANY($1)', [gone.map((g) => g.id)]);
    await insertMany(this.q, 'conflicts', conflicts.map((c) => ({ id: c.id, org_id: orgId, kb_id: kbId, kind: c.kind, relationship_a: c.a, relationship_b: c.b, explanation: c.explanation })),
      'ON CONFLICT (id) DO UPDATE SET explanation = excluded.explanation');
    await this.outbox('relationship', [...facts, ...gone].map((f) => ({ id: f.id as string, meta: { source: f.source, type: f.type, target: f.target } })));
  }

  /** Recalculates names, types, aliases and confidence from mentions, and deletes entities that have none. */
  async refreshEntities(ids: string[]) {
    if (!ids.length) return;
    const { kbId } = this.scope;
    const orphan = await this.q.query(`DELETE FROM entities_metadata e WHERE e.id = ANY($1) AND e.kb_id = $2 AND e.status = 'active'
      AND NOT EXISTS (SELECT 1 FROM entity_mentions m WHERE m.entity_id = e.id) RETURNING id`, [ids, kbId]);
    const gone = new Set(orphan.map((o) => o.id));
    // Records merged into a deleted entity have nothing left to restore.
    if (gone.size) await this.q.query(`DELETE FROM entities_metadata WHERE kb_id = $1 AND status = 'merged' AND merged_into IS NULL`, [kbId]);
    const live = ids.filter((i) => !gone.has(i));
    const mentions = await this.q.query(`SELECT m.entity_id, m.surface, m.type, m.aliases, m.description, m.attributes, m.confidence, m.document_id, d.reliability
      FROM entity_mentions m JOIN documents d ON d.id = m.document_id WHERE m.entity_id = ANY($1) ORDER BY m.id`, [live]);
    const current = new Map((await this.q.query('SELECT id, canonical_name, type, pinned FROM entities_metadata WHERE id = ANY($1)', [live])).map((e) => [e.id, e]));
    const aliasRows: Row[] = [];
    for (const [id, ms] of Map.groupBy(mentions, (m) => m.entity_id as string)) {
      const e = current.get(id);
      if (!e) continue;
      const count = (xs: string[]) => { const c = new Map<string, number>(); for (const x of xs) c.set(x, (c.get(x) ?? 0) + 1); return c; };
      const types = count(ms.map((m) => m.type));
      const type = e.pinned ? e.type : [...types].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]![0];
      // The canonical name is the longest form used as a primary name, so "IBM" gives way to the full name.
      const forms = uniq(ms.map((m) => m.surface as string));
      const name = e.pinned ? e.canonical_name : forms.sort((a, b) => b.length - a.length || (a < b ? -1 : 1))[0]!;
      const perDoc = new Map<string, number>();
      for (const m of ms) perDoc.set(m.document_id, Math.max(perDoc.get(m.document_id) ?? 0, m.confidence * (0.5 + m.reliability / 2)));
      const confidence = Math.min(0.99, 1 - [...perDoc.values()].reduce((p, c) => p * (1 - c), 1));
      const attributes = Object.assign({}, ...ms.map((m) => m.attributes));
      const description = ms.map((m) => m.description as string).sort((a, b) => b.length - a.length)[0] ?? '';
      await this.q.query(`UPDATE entities_metadata SET canonical_name = $2, name_norm = $3, type = $4, description = $5, attributes = $6, confidence = $7, updated_at = now() WHERE id = $1`,
        [id, name, normalizeName(name), type, description, JSON.stringify(attributes), confidence]);
      const seen = new Set([normalizeName(name)]);
      for (const a of [...forms, ...ms.flatMap((m) => m.aliases as string[])]) {
        const n = normalizeName(a);
        if (n && !seen.has(n)) { seen.add(n); aliasRows.push({ kb_id: kbId, entity_id: id, alias: a, alias_norm: n, source: 'extracted' }); }
      }
    }
    await this.q.query(`DELETE FROM entity_aliases WHERE entity_id = ANY($1) AND source = 'extracted'`, [live]);
    await insertMany(this.q, 'entity_aliases', aliasRows, 'ON CONFLICT (entity_id, alias_norm) DO NOTHING');
    await this.outbox('entity', ids.map((id) => ({ id })));
  }

  private async activeEntity(id: string) {
    const e = await this.q.one(`SELECT * FROM entities_metadata WHERE id = $1 AND kb_id = $2 AND org_id = $3 AND status = 'active'`, [id, this.scope.kbId, this.scope.orgId]);
    if (!e) throw notFound('Entity');
    return e;
  }
  private async triplesOf(ids: string[]): Promise<Triple[]> {
    return (await this.q.query('SELECT DISTINCT source_entity_id AS source, type, target_entity_id AS target FROM relationship_evidence WHERE kb_id = $1 AND (source_entity_id = ANY($2) OR target_entity_id = ANY($2))', [this.scope.kbId, ids])) as Triple[];
  }

  /** Moves mentions and evidence to the survivor. The absorbed record stays, so its ID still resolves. */
  async merge(survivorId: string, absorbedId: string, method: string, userId: string | null, detail: Row = {}) {
    if (survivorId === absorbedId) throw badRequest('Choose two different entities');
    const survivor = await this.activeEntity(survivorId), absorbed = await this.activeEntity(absorbedId);
    const { kbId, orgId } = this.scope;
    const before = await this.triplesOf([absorbedId]);
    await this.q.query('UPDATE entity_mentions SET entity_id = $1 WHERE entity_id = $2 AND kb_id = $3', [survivorId, absorbedId, kbId]);
    await this.q.query('UPDATE relationship_evidence SET source_entity_id = $1 WHERE source_entity_id = $2 AND kb_id = $3', [survivorId, absorbedId, kbId]);
    await this.q.query('UPDATE relationship_evidence SET target_entity_id = $1 WHERE target_entity_id = $2 AND kb_id = $3', [survivorId, absorbedId, kbId]);
    await this.canonicalDirection(survivorId);
    await this.q.query(`INSERT INTO entity_aliases (kb_id, entity_id, alias, alias_norm, source) SELECT kb_id, $1, alias, alias_norm, source FROM entity_aliases WHERE entity_id = $2 AND source = 'manual' ON CONFLICT DO NOTHING`, [survivorId, absorbedId]);
    await this.q.query(`UPDATE entities_metadata SET status = 'merged', merged_into = $1, updated_at = now() WHERE id = $2 OR merged_into = $2`, [survivorId, absorbedId]);
    const row = await this.q.one(`INSERT INTO entity_merges (org_id, kb_id, survivor_id, absorbed_id, method, detail, merged_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [orgId, kbId, survivorId, absorbedId, method, JSON.stringify({ ...detail, survivor: survivor.canonical_name, absorbed: absorbed.canonical_name }), userId]);
    await this.q.query(`DELETE FROM resolution_candidates WHERE status = 'pending' AND (entity_a = $1 OR entity_b = $1)`, [absorbedId]);
    await this.recompute([...before, ...(await this.triplesOf([survivorId]))]);
    await this.refreshEntities([survivorId]);
    await this.outbox('entity', [{ id: absorbedId }]);
    return row!.id as string;
  }

  /** Evidence rows store symmetric relationships smaller ID first; a merge can break that order. */
  private async canonicalDirection(entityId: string) {
    const sym = [...this.ontology.relations.values()].filter((r) => r.symmetric).map((r) => r.name);
    await this.q.query(`UPDATE relationship_evidence SET source_entity_id = target_entity_id, target_entity_id = source_entity_id, original_source_id = original_target_id, original_target_id = original_source_id
      WHERE kb_id = $1 AND type = ANY($2) AND source_entity_id > target_entity_id AND (source_entity_id = $3 OR target_entity_id = $3)`, [this.scope.kbId, sym, entityId]);
  }

  /** Reverses a merge using the original IDs that evidence rows never lose. */
  async undoMerge(mergeId: string) {
    const { kbId } = this.scope;
    const m = await this.q.one('SELECT * FROM entity_merges WHERE id = $1 AND kb_id = $2 AND undone_at IS NULL', [mergeId, kbId]);
    if (!m) throw notFound('Merge');
    const holder = await this.activeEntity(m.survivor_id);
    // Everything that had been folded into the absorbed entity goes back with it.
    const family = [m.absorbed_id, ...(await this.q.query(`WITH RECURSIVE f(id) AS (SELECT absorbed_id FROM entity_merges WHERE survivor_id = $1 AND undone_at IS NULL
      UNION SELECT x.absorbed_id FROM entity_merges x JOIN f ON x.survivor_id = f.id WHERE x.undone_at IS NULL) SELECT id FROM f`, [m.absorbed_id])).map((r) => r.id)];
    const before = await this.triplesOf([holder.id]);
    await this.q.query(`UPDATE entities_metadata SET status = 'active', merged_into = NULL, updated_at = now() WHERE id = $1`, [m.absorbed_id]);
    await this.q.query(`UPDATE entities_metadata SET merged_into = $1 WHERE id = ANY($2) AND id <> $1`, [m.absorbed_id, family]);
    await this.q.query('UPDATE entity_mentions SET entity_id = $1 WHERE entity_id = $2 AND original_entity_id = ANY($3)', [m.absorbed_id, holder.id, family]);
    await this.q.query('UPDATE relationship_evidence SET source_entity_id = $1 WHERE source_entity_id = $2 AND original_source_id = ANY($3)', [m.absorbed_id, holder.id, family]);
    await this.q.query('UPDATE relationship_evidence SET target_entity_id = $1 WHERE target_entity_id = $2 AND original_target_id = ANY($3)', [m.absorbed_id, holder.id, family]);
    await this.canonicalDirection(m.absorbed_id);
    await this.q.query('UPDATE entity_merges SET undone_at = now() WHERE id = $1', [mergeId]);
    await this.keepApart(holder.id, m.absorbed_id, 'A person reversed this merge.');
    await this.recompute([...before, ...(await this.triplesOf([holder.id, m.absorbed_id]))]);
    await this.refreshEntities([holder.id, m.absorbed_id]);
    return { restored: m.absorbed_id as string, survivor: holder.id as string };
  }

  /** Splits chosen mentions, with the evidence from the same passages, into a new entity. */
  async split(entityId: string, mentionIds: string[], newName: string, userId: string | null) {
    const e = await this.activeEntity(entityId);
    const { kbId, orgId } = this.scope;
    const all = await this.q.query('SELECT id, chunk_id, char_start FROM entity_mentions WHERE entity_id = $1', [entityId]);
    const chosen = all.filter((m) => mentionIds.includes(m.id));
    if (!chosen.length || chosen.length !== new Set(mentionIds).size) throw badRequest('Some mentions do not belong to this entity');
    if (chosen.length === all.length) throw badRequest('At least one mention must stay with the original entity');
    const before = await this.triplesOf([entityId]);
    const n = await this.q.one(`INSERT INTO entities_metadata (org_id, kb_id, canonical_name, name_norm, type, pinned, confidence) VALUES ($1,$2,$3,$4,$5,true,$6) RETURNING id`,
      [orgId, kbId, newName, normalizeName(newName), e.type, e.confidence]);
    const id = n!.id as string;
    const chunks = uniq(chosen.map((m) => m.chunk_id));
    const staying = new Set(all.filter((m) => !mentionIds.includes(m.id)).map((m) => m.chunk_id));
    const moved = chunks.filter((c) => !staying.has(c));
    await this.q.query('UPDATE entity_mentions SET entity_id = $1, original_entity_id = $1 WHERE id = ANY($2)', [id, mentionIds]);
    // In a chunk that mentions both, evidence stays put unless a person moves it.
    await this.q.query('UPDATE relationship_evidence SET source_entity_id = $1, original_source_id = $1 WHERE source_entity_id = $2 AND chunk_id = ANY($3)', [id, entityId, moved]);
    await this.q.query('UPDATE relationship_evidence SET target_entity_id = $1, original_target_id = $1 WHERE target_entity_id = $2 AND chunk_id = ANY($3)', [id, entityId, moved]);
    await this.canonicalDirection(id);
    await this.keepApart(entityId, id, 'A person split these entities.', userId);
    await this.recompute([...before, ...(await this.triplesOf([entityId, id]))]);
    await this.refreshEntities([entityId, id]);
    return id;
  }

  /** Records that two entities differ, so resolution never joins them again. */
  async keepApart(x: string, y: string, reason: string, userId: string | null = null) {
    const [a, b] = x < y ? [x, y] : [y, x];
    await this.q.query(`INSERT INTO resolution_candidates (id, org_id, kb_id, entity_a, entity_b, score, signals, reason, status, decided_by, decided_at)
      VALUES ($1,$2,$3,$4,$5,0,'{}',$6,'rejected',$7,now()) ON CONFLICT (id) DO UPDATE SET status = 'rejected', reason = excluded.reason, decided_by = excluded.decided_by, decided_at = now()`,
      [stableId('candidate', a, b), this.scope.orgId, this.scope.kbId, a, b, reason, userId]);
  }

  async updateEntity(id: string, patch: { name?: string; type?: string }) {
    const e = await this.activeEntity(id);
    if (patch.type && !this.ontology.entityTypes.includes(patch.type)) throw badRequest(`Unknown entity type ${patch.type}`);
    const name = patch.name?.trim() || e.canonical_name;
    await this.q.query('UPDATE entities_metadata SET canonical_name = $2, name_norm = $3, type = $4, pinned = true, updated_at = now() WHERE id = $1', [id, name, normalizeName(name), patch.type ?? e.type]);
    await this.refreshEntities([id]);
  }
  async setAlias(id: string, alias: string, add: boolean) {
    await this.activeEntity(id);
    const n = normalizeName(alias);
    if (!n) throw badRequest('The alias needs at least one letter or digit');
    if (add) await this.q.query(`INSERT INTO entity_aliases (kb_id, entity_id, alias, alias_norm, source) VALUES ($1,$2,$3,$4,'manual') ON CONFLICT (entity_id, alias_norm) DO UPDATE SET source = 'manual', alias = excluded.alias`, [this.scope.kbId, id, alias.trim(), n]);
    else {
      const r = await this.q.query(`DELETE FROM entity_aliases WHERE entity_id = $1 AND alias_norm = $2 AND source = 'manual' RETURNING id`, [id, n]);
      if (!r.length) throw new AppError(409, 'extracted_alias', 'This alias comes from a document. Split the entity if it is wrong.');
    }
    await this.outbox('entity', [{ id }]);
  }

  async review(relationshipId: string, status: 'unreviewed' | 'confirmed' | 'rejected') {
    const r = await this.q.one('UPDATE relationships SET review_status = $3, updated_at = now() WHERE id = $1 AND kb_id = $2 RETURNING source_entity_id AS source, type, target_entity_id AS target', [relationshipId, this.scope.kbId, status]);
    if (!r) throw notFound('Relationship');
    await this.recompute([r as Triple]);
  }

  async resolveConflict(id: string, action: 'prefer' | 'dismiss' | 'reopen', preferred: string | null, note: string, userId: string | null) {
    const c = await this.q.one('SELECT * FROM conflicts WHERE id = $1 AND kb_id = $2 FOR UPDATE', [id, this.scope.kbId]);
    if (!c) throw notFound('Conflict');
    const sides = [c.relationship_a, c.relationship_b];
    if (action === 'prefer' && !sides.includes(preferred)) throw badRequest('Choose one of the two conflicting facts');
    const status = { prefer: 'resolved', dismiss: 'dismissed', reopen: 'open' }[action];
    await this.q.query('UPDATE conflicts SET status = $2, preferred_relationship_id = $3, resolution_note = $4, resolved_by = $5, resolved_at = CASE WHEN $2 = \'open\' THEN NULL ELSE now() END WHERE id = $1',
      [id, status, action === 'prefer' ? preferred : null, note, userId]);
    if (action === 'prefer') { await this.review(sides.find((s) => s !== preferred)!, 'rejected'); await this.review(preferred!, 'confirmed'); }
    else if (action === 'reopen') for (const s of sides) await this.review(s, 'unreviewed');
    else await this.outbox('relationship', (await this.q.query('SELECT id, source_entity_id AS source, type, target_entity_id AS target FROM relationships WHERE id = ANY($1)', [sides])).map((r) => ({ id: r.id, meta: { source: r.source, type: r.type, target: r.target } })));
  }

  /** Recomputes every fact from evidence and queues the whole graph for projection. */
  async rebuild() {
    const { kbId } = this.scope;
    await this.outbox('kb', [{ id: kbId, meta: { action: 'clear' } }]);
    const triples = (await this.q.query('SELECT DISTINCT source_entity_id AS source, type, target_entity_id AS target FROM relationship_evidence WHERE kb_id = $1', [kbId])) as Triple[];
    for (let i = 0; i < triples.length; i += 5000) await this.recompute(triples.slice(i, i + 5000));
    const ents = (await this.q.query(`SELECT id FROM entities_metadata WHERE kb_id = $1 AND status = 'active'`, [kbId])).map((r) => r.id as string);
    for (let i = 0; i < ents.length; i += 5000) await this.refreshEntities(ents.slice(i, i + 5000));
    await this.outbox('document', (await this.q.query('SELECT id FROM documents WHERE kb_id = $1', [kbId])).map((r) => ({ id: r.id })));
    return { triples: triples.length, entities: ents.length };
  }
}
