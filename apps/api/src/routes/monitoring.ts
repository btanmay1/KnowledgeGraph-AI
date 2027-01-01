import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { conflict, JOB_STATUSES } from '@kg/shared';
import { audit, authorizeKb, authorizeRow, principalOf, visibleKb, type Context } from '../context.ts';
import { Id, IdParams, Page, page } from '../schemas.ts';

export const monitoringRoutes = (ctx: Context): FastifyPluginAsyncZod => async (app) => {
  const { db } = ctx;

  app.get('/processing-jobs', { schema: { tags: ['Monitoring'], summary: 'Processing jobs, newest first', querystring: Page.extend({ knowledge_base_id: Id.optional(), document_id: Id.optional(), status: z.enum(JOB_STATUSES).optional() }) } }, async (req) => {
    const p = principalOf(req), f = req.query;
    return page(await db.query(`SELECT j.id, j.kb_id AS knowledge_base_id, j.document_id, d.title AS document_title, j.kind, j.status, j.stage, j.completed_stages, j.progress, j.attempts, j.max_attempts, j.error, j.stage_ms, j.usage, j.created_at, j.started_at, j.finished_at, count(*) OVER () AS total
      FROM processing_jobs j JOIN knowledge_bases k ON k.id = j.kb_id LEFT JOIN documents d ON d.id = j.document_id
      WHERE ${visibleKb(p)} AND ($3::uuid IS NULL OR j.kb_id = $3) AND ($4::uuid IS NULL OR j.document_id = $4) AND ($5::text IS NULL OR j.status = $5) ORDER BY j.created_at DESC, j.id LIMIT $6 OFFSET $7`,
      [p.orgId, p.userId, f.knowledge_base_id ?? null, f.document_id ?? null, f.status ?? null, f.limit, f.offset]), f);
  });
  app.post('/processing-jobs/:id/retry', { schema: { tags: ['Monitoring'], summary: 'Retry a dead-lettered job from the stage it reached', params: IdParams } }, async (req) => {
    const { row } = await authorizeRow(ctx, req, 'processing_jobs', req.params.id, 'editor', 'Job');
    const r = await db.one(`UPDATE processing_jobs SET status = 'queued', attempts = 0, error = NULL, finished_at = NULL WHERE id = $1 AND status = 'dead_letter' RETURNING id`, [row.id]);
    if (!r) throw conflict('Only jobs that have given up can be retried');
    await ctx.queue.dead.remove(row.id).catch(() => 0);
    if (row.document_id) await db.query(`UPDATE documents SET status = 'queued', error = NULL WHERE id = $1`, [row.document_id]);
    await ctx.queue.deliver(row.id);
    await audit(db, req, 'job.retry', { type: 'job', id: row.id });
    return { ok: true };
  });

  app.get('/analytics', { schema: { tags: ['Monitoring'], summary: 'Totals, growth, distributions, latency and extraction quality', querystring: z.object({ knowledge_base_id: Id.optional(), days: z.coerce.number().int().min(1).max(365).default(30) }) } }, async (req) => {
    const p = principalOf(req), kb = req.query.knowledge_base_id ?? null, days = req.query.days;
    if (kb) await authorizeKb(ctx, req, kb, 'viewer');
    const key = `analytics:${p.orgId}:${p.userId}:${p.role}:${kb}:${days}`;
    const hit = await ctx.redis.get(key).catch(() => null);
    if (hit) return JSON.parse(hit);
    const ids = (await db.query(`SELECT k.id FROM knowledge_bases k WHERE ${visibleKb(p)} AND ($3::uuid IS NULL OR k.id = $3)`, [p.orgId, p.userId, kb])).map((r) => r.id);
    const live = `kb_id = ANY($1) AND NOT negated AND review_status <> 'rejected'`;
    const series = (table: string, where = '') => db.query(`WITH d AS (SELECT generate_series(current_date - ($2::int - 1), current_date, '1 day')::date AS day), n AS (SELECT created_at::date AS day, count(*) AS c FROM (SELECT ${table === 'relationships' ? 'extracted_at AS created_at' : 'created_at'} FROM ${table} WHERE kb_id = ANY($1) ${where}) t GROUP BY 1),
      base AS (SELECT coalesce(sum(c), 0) AS b FROM n WHERE day < current_date - ($2::int - 1)) SELECT to_char(d.day, 'YYYY-MM-DD') AS day, ((SELECT b FROM base) + sum(coalesce(n.c, 0)) OVER (ORDER BY d.day))::int AS total FROM d LEFT JOIN n USING (day) ORDER BY d.day`, [ids, days]);
    const [totals, docs, ents, rels, entityTypes, relationTypes, queries, daily, stages, steps, quality, jobs] = await Promise.all([
      db.one(`SELECT (SELECT count(*) FROM documents WHERE kb_id = ANY($1)) AS documents, (SELECT count(*) FROM entities_metadata WHERE kb_id = ANY($1) AND status = 'active') AS entities, (SELECT count(*) FROM relationships WHERE ${live}) AS relationships,
        (SELECT count(*) FROM relationship_evidence WHERE kb_id = ANY($1)) AS evidence, (SELECT count(*) FROM document_chunks WHERE kb_id = ANY($1) AND active) AS chunks, cardinality($1) AS knowledge_bases,
        (SELECT count(*) FROM conflicts WHERE kb_id = ANY($1) AND status = 'open') AS open_conflicts, (SELECT count(*) FROM resolution_candidates WHERE kb_id = ANY($1) AND status = 'pending') AS pending_reviews`, [ids]),
      series('documents'), series('entities_metadata', `AND status = 'active'`), series('relationships', `AND NOT negated AND review_status <> 'rejected'`),
      db.query(`SELECT type AS name, count(*) AS count FROM entities_metadata WHERE kb_id = ANY($1) AND status = 'active' GROUP BY 1 ORDER BY 2 DESC`, [ids]),
      db.query(`SELECT type AS name, count(*) AS count FROM relationships WHERE ${live} GROUP BY 1 ORDER BY 2 DESC`, [ids]),
      db.one(`SELECT count(*) AS total, count(*) FILTER (WHERE outcome = 'answered') AS answered, count(*) FILTER (WHERE outcome = 'partial') AS partial, count(*) FILTER (WHERE outcome = 'insufficient') AS insufficient, count(*) FILTER (WHERE status = 'failed') AS failed,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) AS p50_ms, percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) AS p95_ms FROM query_history WHERE kb_id = ANY($1) AND created_at > now() - make_interval(days => $2)`, [ids, days]),
      db.query(`SELECT to_char(created_at::date, 'YYYY-MM-DD') AS day, count(*) AS queries, percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) AS p50_ms, percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) AS p95_ms FROM query_history WHERE kb_id = ANY($1) AND created_at > now() - make_interval(days => $2) AND duration_ms IS NOT NULL GROUP BY 1 ORDER BY 1`, [ids, days]),
      db.query(`SELECT s.key AS stage, round(avg(s.value::numeric))::int AS avg_ms, percentile_cont(0.95) WITHIN GROUP (ORDER BY s.value::numeric)::int AS p95_ms, count(*) AS runs FROM processing_jobs j, jsonb_each_text(j.stage_ms) s WHERE j.kb_id = ANY($1) AND j.created_at > now() - make_interval(days => $2) GROUP BY 1`, [ids, days]),
      db.query(`SELECT t.step, round(avg(t.duration_ms)::numeric, 1)::float AS avg_ms, percentile_cont(0.95) WITHIN GROUP (ORDER BY t.duration_ms) AS p95_ms, count(*) AS runs FROM reasoning_traces t JOIN query_history q ON q.id = t.query_id WHERE q.kb_id = ANY($1) AND q.created_at > now() - make_interval(days => $2) GROUP BY 1`, [ids, days]),
      db.one(`SELECT (SELECT count(*) FROM relationship_evidence WHERE kb_id = ANY($1)) AS accepted, (SELECT coalesce(sum(jsonb_array_length(rejected)), 0)::int FROM chunk_extractions WHERE kb_id = ANY($1)) AS rejected,
        (SELECT round(avg(confidence)::numeric, 3)::float FROM relationships WHERE ${live}) AS avg_confidence, (SELECT count(*) FROM relationships WHERE ${live} AND (SELECT count(DISTINCT document_id) FROM relationship_evidence e WHERE e.relationship_id = relationships.id) > 1) AS multi_source,
        (SELECT count(*) FROM relationships WHERE ${live} AND NOT EXISTS (SELECT 1 FROM relationship_evidence e WHERE e.relationship_id = relationships.id)) AS without_evidence`, [ids]),
      db.query(`SELECT status, count(*) AS count FROM processing_jobs WHERE kb_id = ANY($1) AND created_at > now() - make_interval(days => $2) GROUP BY 1`, [ids, days]),
    ]);
    const out = { totals, growth: docs.map((d, i) => ({ day: d.day, documents: d.total, entities: ents[i]!.total, relationships: rels[i]!.total })), entity_types: entityTypes, relation_types: relationTypes, queries, query_latency: daily, ingestion_stages: stages, query_steps: steps, extraction_quality: quality, jobs };
    void ctx.redis.set(key, JSON.stringify(out), 'EX', 10).catch(() => {});
    return out;
  });

  app.get('/system/health', { schema: { tags: ['Monitoring'], summary: 'State of every dependency' } }, async (req, reply) => {
    principalOf(req);
    const check = async (name: string, fn: () => Promise<unknown>) => {
      const t = performance.now();
      try {
        const detail = await Promise.race([fn(), new Promise((_, rej) => setTimeout(() => rej(new Error('No answer within 3 seconds')), 3000).unref())]);
        return { name, status: 'ok' as const, latency_ms: Math.round(performance.now() - t), detail: detail ?? null };
      } catch (err) { req.log.warn({ err, dependency: name }, 'health check failed'); return { name, status: 'down' as const, latency_ms: Math.round(performance.now() - t), detail: null }; }
    };
    const services = await Promise.all([
      check('postgres', () => db.query('SELECT 1').then(() => null)), check('neo4j', () => ctx.graph.health().then(() => null)), check('redis', () => ctx.redis.ping().then(() => null)), check('object storage', () => ctx.store.health().then(() => null)),
      check('processor', async () => { const i = await ctx.ai.info(); return { llm: `${i.llm_provider}:${i.llm_model}`, llm_configured: i.llm_configured, embedding: i.embedding_model }; }), check('queue', () => ctx.queue.counts()),
    ]);
    const lag = await db.one(`SELECT count(*) AS pending, coalesce(extract(epoch FROM now() - min(created_at)), 0)::int AS oldest_seconds FROM graph_outbox WHERE org_id = $1`, [principalOf(req).orgId]).catch(() => null);
    const ok = services.every((s) => s.status === 'ok');
    return reply.status(ok ? 200 : 503).send({ status: ok ? 'ok' : 'degraded', services, graph_projection: lag });
  });
};
