import type { FastifyRequest } from 'fastify';
import type { AiClient } from '@kg/ai-client';
import type { Database, ObjectStore, Queryable, Row, SecretBox } from '@kg/database';
import type { GraphStore, Scope } from '@kg/graph-engine';
import type { JobQueue, Redis } from '@kg/queue';
import type { QueryService } from '@kg/reasoning-engine';
import { AppError, forbidden, notFound, roleAtLeast, type Config, type Role } from '@kg/shared';

export type Context = { config: Config; db: Database; store: ObjectStore; graph: GraphStore; ai: AiClient; box: SecretBox; redis: Redis; queue: JobQueue; queries: QueryService };
export type Principal = { kind: 'user' | 'api_key'; userId: string | null; apiKeyId: string | null; orgId: string; role: Role };

declare module 'fastify' {
  interface FastifyRequest { principal: Principal | null }
}

export function principalOf(req: FastifyRequest): Principal {
  if (!req.principal) throw new AppError(401, 'unauthenticated', 'Sign in or send an API key');
  return req.principal;
}
export function requireRole(req: FastifyRequest, need: Role): Principal {
  const p = principalOf(req);
  if (!roleAtLeast(p.role, need)) throw forbidden();
  return p;
}
export function requireUser(req: FastifyRequest): Principal & { userId: string } {
  const p = principalOf(req);
  if (p.kind !== 'user' || !p.userId) throw forbidden('This action needs a signed-in user, not an API key');
  return p as Principal & { userId: string };
}

/** SQL condition for the knowledge bases a principal can see. Uses $1 = org, $2 = user. */
export const visibleKb = (p: Principal, alias = 'k') => roleAtLeast(p.role, 'admin')
  ? `${alias}.org_id = $1 AND ($2::uuid IS NULL OR true)`
  : `${alias}.org_id = $1 AND (${alias}.visibility = 'organization' OR EXISTS (SELECT 1 FROM knowledge_base_members m WHERE m.kb_id = ${alias}.id AND m.user_id = $2::uuid))`;

/** Every tenant check goes through here. A knowledge base the caller cannot see looks the same as one that does not exist. */
export async function authorizeKb(ctx: Context, req: FastifyRequest, kbId: string, need: Role): Promise<{ scope: Scope; kb: Row; principal: Principal; role: Role }> {
  const p = principalOf(req);
  const kb = await ctx.db.one('SELECT k.*, (SELECT m.role FROM knowledge_base_members m WHERE m.kb_id = k.id AND m.user_id = $3) AS member_role FROM knowledge_bases k WHERE k.id = $1 AND k.org_id = $2', [kbId, p.orgId, p.userId]);
  if (!kb) throw notFound('Knowledge base');
  let role: Role | null = p.role;
  if (!roleAtLeast(p.role, 'admin')) {
    const granted = kb.member_role as Role | null;
    role = kb.visibility === 'restricted' ? granted : granted && roleAtLeast(granted, p.role) ? granted : p.role;
  }
  if (!role) throw notFound('Knowledge base');
  if (!roleAtLeast(role, need)) throw forbidden();
  return { scope: { orgId: p.orgId, kbId }, kb, principal: p, role };
}

/** Finds a row by ID, then applies the rules of the knowledge base it belongs to. */
export async function authorizeRow(ctx: Context, req: FastifyRequest, table: 'documents' | 'entities_metadata' | 'relationships' | 'conflicts' | 'resolution_candidates' | 'entity_merges' | 'query_history' | 'processing_jobs' | 'folders', id: string, need: Role, label: string) {
  const row = await ctx.db.one(`SELECT * FROM ${table} WHERE id = $1 AND org_id = $2`, [id, principalOf(req).orgId]);
  if (!row) throw notFound(label);
  const auth = await authorizeKb(ctx, req, row.kb_id, need).catch((e) => { throw e instanceof AppError && e.status === 404 ? notFound(label) : e; });
  return { row, ...auth };
}

export async function audit(q: Queryable, req: FastifyRequest, action: string, target: { type?: string; id?: string; detail?: Row } = {}, as?: Principal) {
  const p = as ?? principalOf(req);
  await q.query('INSERT INTO audit_logs (org_id, actor_type, actor_id, action, target_type, target_id, detail, ip) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
    [p.orgId, p.kind, p.userId ?? p.apiKeyId, action, target.type ?? null, target.id ?? null, JSON.stringify(target.detail ?? {}), req.ip]);
}
