import { estimateTokens } from '@kg/shared';
import type { Queryable } from '@kg/database';
import type { EdgeFilter, GraphStore, Scope } from '@kg/graph-engine';
import type { Filters, Hit, KeywordStore, VectorStore } from './stores.ts';

export type RetrievalOptions = {
  strategy: 'rrf' | 'weighted'; weights: { vector: number; keyword: number; graph: number };
  k: number; candidates: number; maxHops: number; minVectorScore: number; minEdgeConfidence: number; relationTypes?: string[]; tokenBudget: number; filters: Filters;
};
export const DEFAULT_RETRIEVAL: RetrievalOptions = {
  strategy: 'rrf', weights: { vector: 1, keyword: 1, graph: 1.2 }, k: 10, candidates: 40, maxHops: 2, minVectorScore: 0.2, minEdgeConfidence: 0.3, tokenBudget: 6000, filters: {},
};
export type Passage = {
  chunk_id: string; document_id: string; version_id: string; document_title: string; section: string | null; page: number | null; char_start: number; char_end: number; content: string;
  score: number; scores: { vector?: number; keyword?: number; graph?: number };
};
export type HybridResult = { passages: Passage[]; counts: { vector: number; keyword: number; graph: number; fused: number; in_context: number }; ms: { vector: number; keyword: number; graph: number } };

type Lists = Record<'vector' | 'keyword' | 'graph', Hit[]>;

/** Pure. Reciprocal rank fusion compares positions; weighted fusion compares scores scaled to 0..1. */
export function fuse(lists: Lists, o: Pick<RetrievalOptions, 'strategy' | 'weights'>): { chunkId: string; score: number; scores: Passage['scores'] }[] {
  const out = new Map<string, { chunkId: string; score: number; scores: Passage['scores'] }>();
  for (const name of ['vector', 'keyword', 'graph'] as const) {
    const list = [...lists[name]].sort((a, b) => b.score - a.score);
    const top = list[0]?.score || 1;
    list.forEach((h, i) => {
      const x = out.get(h.chunkId) ?? { chunkId: h.chunkId, score: 0, scores: {} };
      x.score += o.weights[name] * (o.strategy === 'rrf' ? 1 / (60 + i + 1) : h.score / top);
      x.scores[name] = Math.round(h.score * 1000) / 1000;
      out.set(h.chunkId, x);
    });
  }
  return [...out.values()].sort((a, b) => b.score - a.score || (a.chunkId < b.chunkId ? -1 : 1));
}

/** Takes passages in rank order until the token budget is used, skipping near-duplicates. */
export function fitContext(passages: Passage[], budget: number): Passage[] {
  const out: Passage[] = [];
  const seen = new Set<string>();
  let used = 0;
  for (const p of passages) {
    const key = p.content.toLowerCase().replace(/\W+/g, ' ').slice(0, 300);
    const cost = estimateTokens(p.content) + 20;
    if (seen.has(key) || used + cost > budget) continue;
    seen.add(key);
    used += cost;
    out.push(p);
  }
  return out;
}

export class HybridRetriever {
  constructor(private q: Queryable, private vector: VectorStore, private keyword: KeywordStore, private graph: GraphStore, private embed: (t: string) => Promise<{ model: string; vector: number[] }>) {}

  async retrieve(s: Scope, question: string, seeds: string[], o: RetrievalOptions): Promise<HybridResult> {
    const timed = async (fn: () => Promise<Hit[]>) => { const t = performance.now(); const hits = await fn(); return { hits, ms: Math.round(performance.now() - t) }; };
    const [v, k, g] = await Promise.all([
      timed(async () => { const e = await this.embed(question); return (await this.vector.search(s, e.vector, e.model, o.candidates, o.filters)).filter((h) => h.score >= o.minVectorScore); }),
      timed(() => this.keyword.search(s, question, o.candidates, o.filters)),
      timed(() => this.graphHits(s, seeds, o)),
    ]);
    const fused = fuse({ vector: v.hits, keyword: k.hits, graph: g.hits }, o);
    const passages = await this.load(s, fused.slice(0, o.k * 2), o.filters);
    const context = fitContext(passages, o.tokenBudget).slice(0, o.k);
    return { passages: context, counts: { vector: v.hits.length, keyword: k.hits.length, graph: g.hits.length, fused: fused.length, in_context: context.length }, ms: { vector: v.ms, keyword: k.ms, graph: g.ms } };
  }

  /** Chunks that state the relationships around the seed entities. Each hop away halves the weight. */
  private async graphHits(s: Scope, seeds: string[], o: RetrievalOptions): Promise<Hit[]> {
    if (!seeds.length || o.maxHops < 1) return [];
    const f: EdgeFilter = { types: o.relationTypes, minConfidence: o.minEdgeConfidence };
    const weight = new Map<string, number>();
    const seen = new Set(seeds);
    let frontier = seeds;
    for (let hop = 0; hop < o.maxHops && frontier.length; hop++) {
      const { steps } = await this.graph.neighbors(s, frontier.slice(0, 50), null, f, 25);
      const next: string[] = [];
      for (const st of steps) {
        weight.set(st.edge.id, Math.max(weight.get(st.edge.id) ?? 0, st.edge.confidence * 0.5 ** hop));
        if (!seen.has(st.to)) { seen.add(st.to); next.push(st.to); }
      }
      frontier = next;
    }
    if (!weight.size) return [];
    const rows = await this.q.query('SELECT chunk_id, relationship_id FROM relationship_evidence WHERE relationship_id = ANY($1) AND kb_id = $2', [[...weight.keys()], s.kbId]);
    const score = new Map<string, number>();
    for (const r of rows) score.set(r.chunk_id, Math.max(score.get(r.chunk_id) ?? 0, weight.get(r.relationship_id)!));
    return [...score].map(([chunkId, x]) => ({ chunkId, score: x })).sort((a, b) => b.score - a.score || (a.chunkId < b.chunkId ? -1 : 1)).slice(0, o.candidates);
  }

  private async load(s: Scope, hits: ReturnType<typeof fuse>, f: Filters): Promise<Passage[]> {
    const rows = await this.q.query(`SELECT c.id, c.document_id, c.version_id, c.section, c.page_start, c.char_start, c.char_end, c.content, d.title, d.folder_id, d.format FROM document_chunks c JOIN documents d ON d.id = c.document_id
      WHERE c.id = ANY($1) AND c.kb_id = $2 AND c.org_id = $3 AND c.active`, [hits.map((h) => h.chunkId), s.kbId, s.orgId]);
    const by = new Map(rows.filter((r) => (!f.documentIds?.length || f.documentIds.includes(r.document_id)) && (!f.folderId || r.folder_id === f.folderId) && (!f.formats?.length || f.formats.includes(r.format))).map((r) => [r.id, r]));
    return hits.flatMap((h) => {
      const r = by.get(h.chunkId);
      return r ? [{ chunk_id: r.id, document_id: r.document_id, version_id: r.version_id, document_title: r.title, section: r.section, page: r.page_start, char_start: r.char_start, char_end: r.char_end, content: r.content, score: h.score, scores: h.scores }] : [];
    });
  }
}
