import pg from 'pg';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

pg.types.setTypeParser(20, Number); // bigint counts fit in a double

export type Row = Record<string, any>;
export interface Queryable {
  query<T extends Row = Row>(sql: string, params?: unknown[]): Promise<T[]>;
  one<T extends Row = Row>(sql: string, params?: unknown[]): Promise<T | null>;
}

const wrap = (c: pg.Pool | pg.PoolClient): Queryable => ({
  async query<T extends Row>(sql: string, params: unknown[] = []) { return (await c.query(sql, params)).rows as T[]; },
  async one<T extends Row>(sql: string, params: unknown[] = []) { return ((await c.query(sql, params)).rows[0] as T) ?? null; },
});

export class Database implements Queryable {
  readonly pool: pg.Pool;
  private q: Queryable;
  constructor(url: string, max = 15) {
    this.pool = new pg.Pool({ connectionString: url, max, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000 });
    this.pool.on('error', () => {}); // idle client dropped; the pool replaces it
    this.q = wrap(this.pool);
  }
  query<T extends Row = Row>(sql: string, params?: unknown[]) { return this.q.query<T>(sql, params); }
  one<T extends Row = Row>(sql: string, params?: unknown[]) { return this.q.one<T>(sql, params); }

  async tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const out = await fn(wrap(c));
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally { c.release(); }
  }
  /** Transaction holding an exclusive lock on one knowledge base. Serialises every change to its ledger. */
  kbTx<T>(kbId: string, fn: (q: Queryable) => Promise<T>): Promise<T> {
    return this.tx(async (q) => {
      await q.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 7))', [kbId]);
      return fn(q);
    });
  }
  close() { return this.pool.end(); }
}

/** Multi-row insert. Every row must have the same keys. */
export async function insertMany(q: Queryable, table: string, rows: Row[], suffix = '') {
  if (!rows.length) return;
  const cols = Object.keys(rows[0]!);
  const batch = Math.max(1, Math.floor(60_000 / cols.length));
  for (let i = 0; i < rows.length; i += batch) {
    const params: unknown[] = [];
    const values = rows.slice(i, i + batch).map((r) => `(${cols.map((c) => { params.push(r[c]); return `$${params.length}`; }).join(',')})`);
    await q.query(`INSERT INTO ${table} (${cols.join(',')}) VALUES ${values.join(',')} ${suffix}`, params);
  }
}

export const toVector = (v: number[]) => `[${v.join(',')}]`;

export async function migrate(db: Database, dir = process.env.MIGRATIONS_DIR ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '../migrations')) {
  const c = await db.pool.connect();
  const applied: string[] = [];
  try {
    await c.query('SELECT pg_advisory_lock(727274)');
    await c.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const done = new Set((await c.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    for (const f of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
      if (done.has(f)) continue;
      await c.query('BEGIN');
      try {
        await c.query(await readFile(path.join(dir, f), 'utf8'));
        await c.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f]);
        await c.query('COMMIT');
        applied.push(f);
      } catch (e) { await c.query('ROLLBACK'); throw e; }
    }
  } finally { await c.query('SELECT pg_advisory_unlock(727274)').catch(() => {}); c.release(); }
  return applied;
}
