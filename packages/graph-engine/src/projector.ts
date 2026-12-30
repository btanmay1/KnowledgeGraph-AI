/** Drains graph_outbox into the graph store. Safe to repeat: it always writes the ledger's present state. */
import type { Database, Row } from '@kg/database';
import type { GraphStore } from './store.ts';

export async function projectPending(db: Database, store: GraphStore, kbId: string, batch = 1000): Promise<number> {
  let total = 0;
  for (;;) {
    const n = await db.tx(async (q) => {
      // One projector per knowledge base, separate from the ledger lock so ingestion can go on.
      await q.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 11))', [kbId]);
      const rows = await q.query('SELECT * FROM graph_outbox WHERE kb_id = $1 ORDER BY id LIMIT $2', [kbId, batch]);
      if (!rows.length) return 0;
      const s = { orgId: rows[0]!.org_id as string, kbId };
      const clearAt = rows.findIndex((r) => r.kind === 'kb');
      // A clear must take effect between what came before it and what comes after.
      const work = clearAt > 0 ? rows.slice(0, clearAt) : rows;
      if (clearAt === 0) await store.clear(s);
      const of = (kind: string) => [...new Map(work.filter((r) => r.kind === kind).map((r) => [r.ref_id as string, r])).values()];

      const docIds = of('document').map((r) => r.ref_id as string);
      if (docIds.length) {
        const docs = await q.query('SELECT id, title FROM documents WHERE id = ANY($1) AND kb_id = $2', [docIds, kbId]);
        await store.upsertDocuments(s, docs as { id: string; title: string }[]);
        const alive = new Set(docs.map((d) => d.id));
        await store.deleteNodes(s, 'Document', docIds.filter((d) => !alive.has(d)));
      }
      const entIds = of('entity').map((r) => r.ref_id as string);
      let dead: string[] = [];
      const touched = of('relationship').map((r) => ({ id: r.ref_id as string, ...(r.meta as { source: string; type: string; target: string }) }));
      const need = [...new Set([...entIds, ...touched.flatMap((t) => [t.source, t.target])])];
      if (need.length) {
        const ents = await q.query(`SELECT e.id, e.canonical_name AS name, e.name_norm, e.type, e.description, e.confidence,
            coalesce((SELECT array_agg(a.alias ORDER BY a.alias) FROM entity_aliases a WHERE a.entity_id = e.id), '{}') AS aliases
          FROM entities_metadata e WHERE e.id = ANY($1) AND e.kb_id = $2 AND e.status = 'active'`, [need, kbId]);
        await store.upsertEntities(s, ents as any);
        const alive = new Set(ents.map((e) => e.id));
        dead = need.filter((e) => !alive.has(e));
      }
      if (touched.length) {
        const facts = await q.query(`SELECT r.*, EXISTS (SELECT 1 FROM conflicts c WHERE c.status = 'open' AND (c.relationship_a = r.id OR c.relationship_b = r.id)) AS has_conflict
          FROM relationships r WHERE r.id = ANY($1) AND r.kb_id = $2 AND NOT r.negated AND r.review_status <> 'rejected'`, [touched.map((t) => t.id), kbId]);
        const ev = await q.query(`SELECT id, relationship_id, document_id, passage, page, char_start, char_end, confidence FROM relationship_evidence WHERE relationship_id = ANY($1)`, [facts.map((f) => f.id)]);
        const byRel = Map.groupBy(ev, (e) => e.relationship_id as string);
        const needDocs = [...new Set(ev.map((e) => e.document_id as string))];
        await store.upsertDocuments(s, (await q.query('SELECT id, title FROM documents WHERE id = ANY($1)', [needDocs])) as { id: string; title: string }[]);
        await store.replaceFacts(s, touched, facts.map((f: Row) => ({
          id: f.id, source: f.source_entity_id, target: f.target_entity_id, type: f.type, confidence: f.confidence, valid_from: f.valid_from, valid_to: f.valid_to,
          valid_to_inferred: f.valid_to_inferred, status: f.temporal_status, attributes: f.attributes, evidence_count: f.evidence_count, has_conflict: f.has_conflict,
          evidence: (byRel.get(f.id) ?? []).map(({ relationship_id: _r, ...e }) => e as any),
        })));
      }
      if (dead.length) await store.deleteNodes(s, 'Entity', dead);
      await q.query('DELETE FROM graph_outbox WHERE id = ANY($1)', [work.map((r) => r.id)]);
      return work.length;
    });
    total += n;
    if (!n) return total;
  }
}

export async function pendingKnowledgeBases(db: Database): Promise<string[]> {
  return (await db.query(`SELECT DISTINCT kb_id FROM graph_outbox WHERE created_at < now() - interval '10 seconds'`)).map((r) => r.kb_id);
}
