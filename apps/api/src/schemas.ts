import { z } from 'zod';

export const Id = z.uuid();
export const IdParams = z.object({ id: Id });
export const Page = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).max(1_000_000).default(0) });
export const KbQuery = z.object({ knowledge_base_id: Id });
/** Repeated or comma-separated query values. */
export const List = z.union([z.string(), z.array(z.string())]).optional().transform((v) => (v === undefined ? undefined : (Array.isArray(v) ? v : v.split(',')).map((s) => s.trim()).filter(Boolean)));
export const Flag = z.enum(['true', 'false']).optional().transform((v) => v === 'true');
export const page = <T>(rows: (T & { total?: number })[], p: { limit: number; offset: number }) => ({ items: rows.map(({ total: _t, ...r }) => r), total: rows[0]?.total ?? 0, limit: p.limit, offset: p.offset });
