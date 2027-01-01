import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Row } from '@kg/database';
import { publish } from '@kg/queue';
import { RELATION_NAME } from '@kg/shared';
import { audit, authorizeKb, authorizeRow, principalOf, visibleKb, type Context } from '../context.ts';
import { Id, IdParams, Page, page } from '../schemas.ts';

const Options = z.object({
  max_hops: z.number().int().min(1).max(8).optional(), min_confidence: z.number().min(0).max(1).optional(), allow_relaxed: z.boolean().optional(),
  strategy: z.enum(['rrf', 'weighted']).optional(), weights: z.object({ vector: z.number().min(0).max(5), keyword: z.number().min(0).max(5), graph: z.number().min(0).max(5) }).partial().optional(),
  top_k: z.number().int().min(1).max(50).optional(), relation_types: z.array(z.string().regex(RELATION_NAME)).max(50).optional(), document_ids: z.array(Id).max(200).optional(), folder_id: Id.optional(),
});
const Ask = z.object({ knowledge_base_id: Id, question: z.string().trim().min(3).max(2000), options: Options.default({}), client_id: z.string().max(64).optional() });

export const queryRoutes = (ctx: Context): FastifyPluginAsyncZod => async (app) => {
  const { db, queries } = ctx;
  const limited = { rateLimit: { max: ctx.config.QUERY_RATE_LIMIT_PER_MINUTE, timeWindow: '1 minute' } };

  app.post('/query', { config: limited, schema: { tags: ['Query'], summary: 'Ask a question and get an answer with its reasoning path and citations', body: Ask } }, async (req) => {
    const { scope, principal } = await authorizeKb(ctx, req, req.body.knowledge_base_id, 'viewer');
    const r = await queries.ask(scope, req.body.question, req.body.options, { userId: principal.userId, apiKeyId: principal.apiKeyId }, (id, t) => {
      // Progress for the person waiting: names the step only, never its content.
      if (req.body.client_id) void publish(ctx.redis, { org_id: scope.orgId, kb_id: scope.kbId, type: 'query', payload: { query_id: id, client_id: req.body.client_id, step: t.step, duration_ms: t.duration_ms } });
    });
    await audit(db, req, 'query.ask', { type: 'query', id: r.id });
    const { usage: _u, ...body } = r;
    return body;
  });

  app.post('/search', { config: limited, schema: { tags: ['Query'], summary: 'Hybrid passage search without an answer', body: Ask.omit({ client_id: true }) } }, async (req) => {
    const { scope, kb } = await authorizeKb(ctx, req, req.body.knowledge_base_id, 'viewer');
    const seeds = await queries.linker.mentionsIn(scope, req.body.question);
    const r = await queries.retriever.retrieve(scope, req.body.question, seeds.map((s) => s.id), queries.retrievalOptions(kb, req.body.options));
    return { entities: seeds.map(({ form: _f, ...s }) => s), ...r };
  });

  app.get('/query', { schema: { tags: ['Query'], summary: 'Query history', querystring: Page.extend({ knowledge_base_id: Id.optional() }) } }, async (req) => {
    const p = principalOf(req), f = req.query;
    if (f.knowledge_base_id) await authorizeKb(ctx, req, f.knowledge_base_id, 'viewer');
    return page(await db.query(`SELECT q.id, q.kb_id AS knowledge_base_id, k.name AS knowledge_base_name, q.question, q.status, q.outcome, q.intent, q.answer, q.confidence, q.duration_ms, q.error, q.created_at, u.name AS asked_by,
        (SELECT count(*) FROM citations c WHERE c.query_id = q.id) AS citation_count, count(*) OVER () AS total
      FROM query_history q JOIN knowledge_bases k ON k.id = q.kb_id LEFT JOIN users u ON u.id = q.user_id WHERE ${visibleKb(p)} AND ($3::uuid IS NULL OR q.kb_id = $3) ORDER BY q.created_at DESC, q.id LIMIT $4 OFFSET $5`,
      [p.orgId, p.userId, f.knowledge_base_id ?? null, f.limit, f.offset]), f);
  });

  const claimsOf = async (id: string) => {
    const claims = await db.query('SELECT id, ordinal, text, kind, confidence, entity_ids, relationship_ids FROM claims WHERE query_id = $1 ORDER BY ordinal', [id]);
    const cites = await db.query('SELECT claim_id, number, evidence_id, document_id, version_id, document_title, passage, section, page, char_start, char_end FROM citations WHERE query_id = $1 ORDER BY number', [id]);
    const by = Map.groupBy(cites, (c) => c.claim_id as string);
    return { claims: claims.map((c) => ({ ...c, citations: (by.get(c.id) ?? []).map((x) => x.number) })), citations: [...new Map(cites.map(({ claim_id: _c, ...c }) => [c.number as number, c as Row])).values()] };
  };
  app.get('/query/:id', { schema: { tags: ['Query'], summary: 'A stored answer', params: IdParams } }, async (req) => {
    const { row: q } = await authorizeRow(ctx, req, 'query_history', req.params.id, 'viewer', 'Query');
    const { usage: _u, ...result } = q.result ?? {};
    return { id: q.id, knowledge_base_id: q.kb_id, question: q.question, options: q.options, status: q.status, outcome: q.outcome, intent: q.intent, answer: q.answer, confidence: q.confidence, error: q.error, duration_ms: q.duration_ms, created_at: q.created_at, ...result, ...(await claimsOf(q.id)), trace: await db.query('SELECT step, summary, detail, duration_ms FROM reasoning_traces WHERE query_id = $1 ORDER BY ordinal', [q.id]) };
  });
  app.get('/query/:id/evidence', { schema: { tags: ['Query'], summary: 'Claims and citations of a stored answer', params: IdParams } }, async (req) => {
    const { row } = await authorizeRow(ctx, req, 'query_history', req.params.id, 'viewer', 'Query');
    return claimsOf(row.id);
  });
};
