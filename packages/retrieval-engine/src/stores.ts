import { toVector, type Queryable } from '@kg/database';
import type { Scope } from '@kg/graph-engine';

export type Filters = { documentIds?: string[]; folderId?: string; formats?: string[] };
export type Hit = { chunkId: string; score: number };

/** Seam for replacing pgvector, for example with Qdrant. */
export interface VectorStore { search(s: Scope, vector: number[], model: string, k: number, f: Filters): Promise<Hit[]> }
export interface KeywordStore { search(s: Scope, question: string, k: number, f: Filters): Promise<Hit[]> }

const INDEXED_DIMS = new Set([384, 1024, 1536]);

function filterSql(f: Filters, params: unknown[]) {
  const w: string[] = [];
  if (f.documentIds?.length) { params.push(f.documentIds); w.push(`c.document_id = ANY($${params.length})`); }
  if (f.folderId) { params.push(f.folderId); w.push(`EXISTS (SELECT 1 FROM documents d WHERE d.id = c.document_id AND d.folder_id = $${params.length})`); }
  if (f.formats?.length) { params.push(f.formats); w.push(`EXISTS (SELECT 1 FROM documents d WHERE d.id = c.document_id AND d.format = ANY($${params.length}))`); }
  return w.length ? ` AND ${w.join(' AND ')}` : '';
}

export class PgVectorStore implements VectorStore {
  constructor(private db: { tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> }) {}
  search(s: Scope, vector: number[], model: string, k: number, f: Filters) {
    const dim = vector.length;
    const cast = INDEXED_DIMS.has(dim) ? `::vector(${dim})` : '';
    const params: unknown[] = [s.kbId, s.orgId, model, toVector(vector), k];
    const extra = filterSql(f, params);
    return this.db.tx(async (q) => {
      // Keep scanning past other tenants' rows until k of this one's are found.
      await q.query('SET LOCAL hnsw.iterative_scan = strict_order');
      const rows = await q.query(`SELECT c.id, 1 - (e.embedding${cast} <=> $4::vector) AS score FROM embeddings_metadata e JOIN document_chunks c ON c.id = e.chunk_id
        WHERE e.kb_id = $1 AND e.org_id = $2 AND e.model = $3 AND e.dim = ${dim} AND c.active${extra} ORDER BY e.embedding${cast} <=> $4::vector LIMIT $5`, params);
      return rows.map((r) => ({ chunkId: r.id as string, score: Number(r.score) }));
    });
  }
}

export class PgKeywordStore implements KeywordStore {
  constructor(private q: Queryable) {}
  async search(s: Scope, question: string, k: number, f: Filters) {
    const params: unknown[] = [s.kbId, s.orgId, question, k];
    const extra = filterSql(f, params);
    // Any term may match; ts_rank_cd rewards passages where many terms stand close together.
    const rows = await this.q.query(`WITH q AS (SELECT replace(plainto_tsquery('english', $3)::text, ' & ', ' | ')::tsquery AS t)
      SELECT c.id, ts_rank_cd(c.tsv, q.t, 33) AS score FROM document_chunks c, q WHERE c.kb_id = $1 AND c.org_id = $2 AND c.active AND c.tsv @@ q.t${extra} ORDER BY score DESC, c.id LIMIT $4`, params);
    return rows.map((r) => ({ chunkId: r.id as string, score: Number(r.score) }));
  }
}
