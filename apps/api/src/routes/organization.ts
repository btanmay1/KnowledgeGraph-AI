import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { hashPassword, randomToken, sha256 } from '@kg/database';
import { AppError, badRequest, forbidden, notFound } from '@kg/shared';
import { audit, requireRole, requireUser, type Context } from '../context.ts';
import { IdParams, page, Page } from '../schemas.ts';

export const organizationRoutes = (ctx: Context): FastifyPluginAsyncZod => async (app) => {
  const { db, box } = ctx;

  // --- members ---
  app.get('/organization/members', { schema: { tags: ['Organization'], summary: 'List members' } }, async (req) => {
    const p = requireRole(req, 'viewer');
    return { items: await db.query('SELECT u.id, u.email, u.name, m.role, m.created_at FROM organization_members m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1 ORDER BY u.name', [p.orgId]) };
  });
  app.post('/organization/members', { schema: { tags: ['Organization'], summary: 'Add a member, creating the account when the email is new', body: z.object({ email: z.email().max(254), name: z.string().trim().max(100).optional(), password: z.string().min(10).max(200).optional(), role: z.enum(['viewer', 'editor', 'admin']) }) } }, async (req, reply) => {
    const p = requireRole(req, 'admin');
    const { email, name, password, role } = req.body;
    const id = await db.tx(async (q) => {
      let u = await q.one('SELECT id FROM users WHERE lower(email) = lower($1)', [email]);
      if (!u) {
        if (!name || !password) throw badRequest('This email has no account yet. Give a name and an initial password.');
        u = await q.one('INSERT INTO users (email, name, password_hash) VALUES ($1,$2,$3) RETURNING id', [email, name, await hashPassword(password)]);
      }
      if (await q.one('SELECT 1 FROM organization_members WHERE org_id = $1 AND user_id = $2', [p.orgId, u!.id])) throw new AppError(409, 'conflict', 'This person is already a member');
      await q.query('INSERT INTO organization_members (org_id, user_id, role) VALUES ($1,$2,$3)', [p.orgId, u!.id, role]);
      await audit(q, req, 'member.add', { type: 'user', id: u!.id, detail: { role } });
      return u!.id;
    });
    return reply.status(201).send({ id });
  });
  const target = async (orgId: string, userId: string) => {
    const m = await db.one('SELECT role FROM organization_members WHERE org_id = $1 AND user_id = $2', [orgId, userId]);
    if (!m) throw notFound('Member');
    if (m.role === 'owner') throw forbidden('The owner cannot be changed or removed');
  };
  app.patch('/organization/members/:id', { schema: { tags: ['Organization'], summary: 'Change a role', params: IdParams, body: z.object({ role: z.enum(['viewer', 'editor', 'admin']) }) } }, async (req) => {
    const p = requireRole(req, 'admin');
    await target(p.orgId, req.params.id);
    await db.query('UPDATE organization_members SET role = $3 WHERE org_id = $1 AND user_id = $2', [p.orgId, req.params.id, req.body.role]);
    await audit(db, req, 'member.role', { type: 'user', id: req.params.id, detail: req.body });
    return { ok: true };
  });
  app.delete('/organization/members/:id', { schema: { tags: ['Organization'], summary: 'Remove a member', params: IdParams } }, async (req) => {
    const p = requireRole(req, 'admin');
    await target(p.orgId, req.params.id);
    await db.tx(async (q) => {
      await q.query('DELETE FROM organization_members WHERE org_id = $1 AND user_id = $2', [p.orgId, req.params.id]);
      await q.query('DELETE FROM sessions WHERE org_id = $1 AND user_id = $2', [p.orgId, req.params.id]);
      await q.query('DELETE FROM knowledge_base_members WHERE user_id = $2 AND kb_id IN (SELECT id FROM knowledge_bases WHERE org_id = $1)', [p.orgId, req.params.id]);
      await audit(q, req, 'member.remove', { type: 'user', id: req.params.id });
    });
    return { ok: true };
  });

  // --- API keys ---
  app.get('/api-keys', { schema: { tags: ['Organization'], summary: 'List API keys' } }, async (req) => {
    const p = requireRole(req, 'admin');
    return { items: await db.query('SELECT id, name, prefix, role, last_used_at, expires_at, revoked_at, created_at FROM api_keys WHERE org_id = $1 ORDER BY created_at DESC', [p.orgId]) };
  });
  app.post('/api-keys', { schema: { tags: ['Organization'], summary: 'Create an API key. The secret is returned once.', body: z.object({ name: z.string().trim().min(1).max(100), role: z.enum(['viewer', 'editor', 'admin']).default('viewer'), expires_in_days: z.number().int().min(1).max(730).nullable().default(null) }) } }, async (req, reply) => {
    requireRole(req, 'admin');
    const p = requireUser(req);
    const key = `kg_${randomToken(30)}`;
    const r = await db.one(`INSERT INTO api_keys (org_id, created_by, name, prefix, key_hash, role, expires_at) VALUES ($1,$2,$3,$4,$5,$6, CASE WHEN $7::int IS NULL THEN NULL ELSE now() + make_interval(days => $7) END) RETURNING id, name, prefix, role, expires_at, created_at`,
      [p.orgId, p.userId, req.body.name, key.slice(0, 10), sha256(key), req.body.role, req.body.expires_in_days]);
    await audit(db, req, 'api_key.create', { type: 'api_key', id: r!.id, detail: { name: req.body.name, role: req.body.role } });
    return reply.status(201).send({ ...r, key });
  });
  app.delete('/api-keys/:id', { schema: { tags: ['Organization'], summary: 'Revoke an API key', params: IdParams } }, async (req) => {
    const p = requireRole(req, 'admin');
    if (!(await db.one('UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND org_id = $2 AND revoked_at IS NULL RETURNING id', [req.params.id, p.orgId]))) throw notFound('API key');
    await audit(db, req, 'api_key.revoke', { type: 'api_key', id: req.params.id });
    return { ok: true };
  });

  // --- model provider ---
  app.get('/settings/llm', { schema: { tags: ['Organization'], summary: 'Language model settings. Never returns the key.' } }, async (req) => {
    const p = requireRole(req, 'viewer');
    const s = await db.one('SELECT llm_provider, llm_model, llm_base_url, llm_key_encrypted IS NOT NULL AS has_key, updated_at FROM organization_settings WHERE org_id = $1', [p.orgId]);
    const info = await ctx.ai.info().catch(() => null);
    return { organization: s?.llm_provider ? s : null, platform: info && { provider: info.llm_provider, model: info.llm_model, configured: info.llm_configured }, embedding: info && { model: info.embedding_model, dim: info.embedding_dim } };
  });
  app.put('/settings/llm', { schema: { tags: ['Organization'], summary: 'Set the language model provider for this organization', body: z.object({ provider: z.enum(['anthropic', 'openai']).nullable(), model: z.string().trim().max(200).nullable().default(null), base_url: z.url().max(500).nullable().default(null), api_key: z.string().trim().min(8).max(500).optional() }) } }, async (req) => {
    const p = requireRole(req, 'admin');
    const { provider, model, base_url, api_key } = req.body;
    if (!provider) await db.query('DELETE FROM organization_settings WHERE org_id = $1', [p.orgId]);
    else {
      const old = await db.one('SELECT llm_provider, llm_key_encrypted FROM organization_settings WHERE org_id = $1', [p.orgId]);
      const sealed = api_key ? box.seal(api_key) : old?.llm_provider === provider ? old.llm_key_encrypted : null;
      if (!sealed) throw badRequest('Enter an API key for this provider');
      await db.query(`INSERT INTO organization_settings (org_id, llm_provider, llm_model, llm_base_url, llm_key_encrypted) VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT (org_id) DO UPDATE SET llm_provider = excluded.llm_provider, llm_model = excluded.llm_model, llm_base_url = excluded.llm_base_url, llm_key_encrypted = excluded.llm_key_encrypted, updated_at = now()`, [p.orgId, provider, model || null, base_url, sealed]);
    }
    await audit(db, req, 'settings.llm', { detail: { provider, model, key_changed: !!api_key } });
    return { ok: true };
  });

  app.get('/audit-logs', { schema: { tags: ['Organization'], summary: 'Audit log, newest first', querystring: Page } }, async (req) => {
    const p = requireRole(req, 'admin');
    return page(await db.query(`SELECT a.id, a.action, a.actor_type, coalesce(u.name, k.name) AS actor, a.target_type, a.target_id, a.detail, a.ip, a.created_at, count(*) OVER () AS total
      FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_id LEFT JOIN api_keys k ON k.id = a.actor_id WHERE a.org_id = $1 ORDER BY a.id DESC LIMIT $2 OFFSET $3`, [p.orgId, req.query.limit, req.query.offset]), req.query);
  });
};
