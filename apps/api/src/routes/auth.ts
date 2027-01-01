import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { hashPassword, randomToken, sha256, verifyPassword } from '@kg/database';
import { AppError, conflict, forbidden, notFound } from '@kg/shared';
import { audit, requireUser, type Context, type Principal } from '../context.ts';
import { Id } from '../schemas.ts';

const COOKIE = 'kg_session';
const SESSION_DAYS = 14;

/** Resolves the caller from an API key or a session cookie. Leaves `principal` null when there is neither. */
export async function authenticate(ctx: Context, req: FastifyRequest) {
  const bearer = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? (req.headers['x-api-key'] as string | undefined);
  if (bearer) {
    const k = await ctx.db.one(`UPDATE api_keys SET last_used_at = now() WHERE key_hash = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now()) RETURNING id, org_id, role`, [sha256(bearer)]);
    if (!k) throw new AppError(401, 'invalid_api_key', 'This API key is not valid');
    req.principal = { kind: 'api_key', userId: null, apiKeyId: k.id, orgId: k.org_id, role: k.role };
    return;
  }
  const token = req.cookies[COOKIE];
  if (!token) return;
  // SameSite=Strict already stops cross-site requests; the Origin check covers sibling subdomains.
  const origin = req.headers.origin;
  if (origin && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && origin !== ctx.config.PUBLIC_ORIGIN && URL.parse(origin)?.host !== req.host) throw forbidden('This request came from another site');
  const s = await ctx.db.one(`SELECT s.user_id, s.org_id, m.role FROM sessions s JOIN organization_members m ON m.user_id = s.user_id AND m.org_id = s.org_id WHERE s.token_hash = $1 AND s.expires_at > now()`, [sha256(token)]);
  if (s) req.principal = { kind: 'user', userId: s.user_id, apiKeyId: null, orgId: s.org_id, role: s.role };
}

const Password = z.string().min(10, 'Use at least 10 characters').max(200);
let dummy: Promise<string> | null = null;

export const authRoutes = (ctx: Context): FastifyPluginAsyncZod => async (app) => {
  const { db } = ctx;
  const setCookie = (reply: FastifyReply, token: string) => reply.setCookie(COOKIE, token, { httpOnly: true, sameSite: 'strict', secure: ctx.config.NODE_ENV === 'production' && ctx.config.PUBLIC_ORIGIN.startsWith('https'), path: '/', maxAge: SESSION_DAYS * 86400 });
  async function startSession(reply: FastifyReply, userId: string, orgId: string) {
    const token = randomToken();
    await db.query(`INSERT INTO sessions (token_hash, user_id, org_id, expires_at) VALUES ($1,$2,$3, now() + make_interval(days => $4))`, [sha256(token), userId, orgId, SESSION_DAYS]);
    setCookie(reply, token);
  }
  const strict = { rateLimit: { max: 10, timeWindow: '1 minute', keyGenerator: (r: FastifyRequest) => `auth:${r.ip}` } };

  app.get('/auth/config', { schema: { tags: ['Auth'], summary: 'Public sign-in options' } }, async () => ({ signup_enabled: ctx.config.ALLOW_SIGNUP }));

  app.post('/auth/signup', { config: strict, schema: { tags: ['Auth'], summary: 'Create an account and an organization', body: z.object({ email: z.email().max(254), name: z.string().trim().min(1).max(100), password: Password, organization: z.string().trim().min(1).max(100) }) } }, async (req, reply) => {
    if (!ctx.config.ALLOW_SIGNUP) throw forbidden('Sign-up is turned off. Ask an administrator for an account.');
    const { email, name, password, organization } = req.body;
    const hash = await hashPassword(password);
    const { userId, orgId } = await db.tx(async (q) => {
      if (await q.one('SELECT 1 FROM users WHERE lower(email) = lower($1)', [email])) throw conflict('An account with this email already exists');
      const u = await q.one('INSERT INTO users (email, name, password_hash) VALUES ($1,$2,$3) RETURNING id', [email, name, hash]);
      const o = await q.one('INSERT INTO organizations (name) VALUES ($1) RETURNING id', [organization]);
      await q.query(`INSERT INTO organization_members (org_id, user_id, role) VALUES ($1,$2,'owner')`, [o!.id, u!.id]);
      const as: Principal = { kind: 'user', userId: u!.id, apiKeyId: null, orgId: o!.id, role: 'owner' };
      await audit(q, req, 'organization.create', { type: 'organization', id: o!.id }, as);
      return { userId: u!.id as string, orgId: o!.id as string };
    });
    await startSession(reply, userId, orgId);
    return reply.status(201).send({ user_id: userId, organization_id: orgId });
  });

  app.post('/auth/login', { config: strict, schema: { tags: ['Auth'], summary: 'Start a session', body: z.object({ email: z.string().max(254), password: z.string().max(200) }) } }, async (req, reply) => {
    const u = await db.one(`SELECT u.id, u.password_hash, (SELECT m.org_id FROM organization_members m WHERE m.user_id = u.id ORDER BY m.created_at LIMIT 1) AS org_id FROM users u WHERE lower(u.email) = lower($1)`, [req.body.email]);
    // Hash even when the account is unknown, so that timing does not reveal which emails exist.
    const ok = await verifyPassword(req.body.password, u?.password_hash ?? (await (dummy ??= hashPassword(randomToken()))));
    if (!u || !ok || !u.org_id) throw new AppError(401, 'invalid_credentials', 'Email or password is incorrect');
    await startSession(reply, u.id, u.org_id);
    return { user_id: u.id, organization_id: u.org_id };
  });

  app.post('/auth/logout', { schema: { tags: ['Auth'], summary: 'End the session' } }, async (req, reply) => {
    const token = req.cookies[COOKIE];
    if (token) await db.query('DELETE FROM sessions WHERE token_hash = $1', [sha256(token)]);
    reply.clearCookie(COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get('/auth/me', { schema: { tags: ['Auth'], summary: 'Current user and organizations' } }, async (req) => {
    const p = requireUser(req);
    const user = await db.one('SELECT id, email, name FROM users WHERE id = $1', [p.userId]);
    const organizations = await db.query('SELECT o.id, o.name, m.role FROM organization_members m JOIN organizations o ON o.id = m.org_id WHERE m.user_id = $1 ORDER BY o.name', [p.userId]);
    return { user, organization_id: p.orgId, role: p.role, organizations };
  });

  app.post('/auth/organization', { schema: { tags: ['Auth'], summary: 'Switch the active organization', body: z.object({ organization_id: Id }) } }, async (req) => {
    const p = requireUser(req);
    if (!(await db.one('SELECT 1 FROM organization_members WHERE user_id = $1 AND org_id = $2', [p.userId, req.body.organization_id]))) throw notFound('Organization');
    await db.query('UPDATE sessions SET org_id = $2 WHERE token_hash = $1', [sha256(req.cookies[COOKIE]!), req.body.organization_id]);
    return { ok: true };
  });

  app.post('/auth/password', { config: strict, schema: { tags: ['Auth'], summary: 'Change password and end other sessions', body: z.object({ current: z.string().max(200), next: Password }) } }, async (req) => {
    const p = requireUser(req);
    const u = await db.one('SELECT password_hash FROM users WHERE id = $1', [p.userId]);
    if (!(await verifyPassword(req.body.current, u!.password_hash))) throw new AppError(400, 'invalid_credentials', 'The current password is incorrect');
    await db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [p.userId, await hashPassword(req.body.next)]);
    await db.query('DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2', [p.userId, sha256(req.cookies[COOKIE]!)]);
    await audit(db, req, 'user.password_change');
    return { ok: true };
  });
};
