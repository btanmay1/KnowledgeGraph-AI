/** Runs a question end to end and stores the answer, claims, citations and trace. */
import { insertMany, sha256, type Database, type Row, type SecretBox } from '@kg/database';
import { loadLlmSettings, type AiClient } from '@kg/ai-client';
import type { GraphStore, Scope } from '@kg/graph-engine';
import { DEFAULT_RETRIEVAL, EntityLinker, HybridRetriever, PgKeywordStore, PgVectorStore, type RetrievalOptions } from '@kg/retrieval-engine';
import { notFound, Ontology } from '@kg/shared';
import { ReasoningEngine, type EngineResult, type TraceStep } from './engine.ts';

export type QueryOptions = {
  max_hops?: number; min_confidence?: number; allow_relaxed?: boolean; strategy?: 'rrf' | 'weighted'; weights?: Partial<RetrievalOptions['weights']>;
  top_k?: number; relation_types?: string[]; document_ids?: string[]; folder_id?: string;
};
export type Cache = { get(k: string): Promise<string | null>; set(k: string, v: string, seconds: number): Promise<unknown> };
type ServiceDeps = { db: Database; graph: GraphStore; ai: AiClient; box: SecretBox; cache: Cache; tokenBudget: number; maxDepth: number };

export class QueryService {
  readonly linker: EntityLinker;
  readonly retriever: HybridRetriever;
  constructor(private d: ServiceDeps) {
    const embed = async (t: string) => {
      const key = `embed:${sha256(t)}`;
      const hit = await d.cache.get(key).catch(() => null);
      if (hit) return JSON.parse(hit) as { model: string; vector: number[] };
      const r = await d.ai.embed([t], 'query');
      const v = { model: r.model, vector: r.vectors[0]! };
      void d.cache.set(key, JSON.stringify(v), 3600).catch(() => {});
      return v;
    };
    this.linker = new EntityLinker(d.db, embed);
    this.retriever = new HybridRetriever(d.db, new PgVectorStore(d.db), new PgKeywordStore(d.db), d.graph, embed);
  }

  retrievalOptions(kb: Row, o: QueryOptions): RetrievalOptions {
    const k = (kb.settings?.retrieval ?? {}) as Partial<RetrievalOptions>;
    return {
      ...DEFAULT_RETRIEVAL, ...k, tokenBudget: this.d.tokenBudget, strategy: o.strategy ?? k.strategy ?? DEFAULT_RETRIEVAL.strategy, weights: { ...DEFAULT_RETRIEVAL.weights, ...k.weights, ...o.weights },
      k: o.top_k ?? k.k ?? DEFAULT_RETRIEVAL.k, relationTypes: o.relation_types, filters: { documentIds: o.document_ids, folderId: o.folder_id },
    };
  }

  async ask(s: Scope, question: string, o: QueryOptions, actor: { userId: string | null; apiKeyId: string | null }, onStep?: (id: string, t: TraceStep) => void): Promise<{ id: string; duration_ms: number } & EngineResult> {
    const { db } = this.d;
    const kb = await db.one('SELECT * FROM knowledge_bases WHERE id = $1 AND org_id = $2', [s.kbId, s.orgId]);
    if (!kb) throw notFound('Knowledge base');
    const id = (await db.one('INSERT INTO query_history (org_id, kb_id, user_id, api_key_id, question, options) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id', [s.orgId, s.kbId, actor.userId, actor.apiKeyId, question, JSON.stringify(o)]))!.id as string;
    const t = performance.now();
    try {
      const llm = await loadLlmSettings(db, this.d.box, s.orgId);
      // The known-entity hints change as documents arrive, so cached plans live for ten minutes only.
      const prefix = `plan:${sha256(JSON.stringify([s.kbId, kb.ontology, llm.provider, llm.model]))}:`;
      const maxDepth = Math.min(o.max_hops ?? this.d.maxDepth, this.d.maxDepth);
      const engine = new ReasoningEngine(s, {
        q: db, graph: this.d.graph, ai: this.d.ai.withSettings(llm), linker: this.linker, retriever: this.retriever, ontology: new Ontology(kb.ontology), onStep: (x) => onStep?.(id, x),
        planCache: { get: (k) => this.d.cache.get(prefix + sha256(k)), set: (k, v) => this.d.cache.set(prefix + sha256(k), v, 600) },
      }, { minConfidence: o.min_confidence ?? 0.3, maxDepth, allowRelaxed: o.allow_relaxed ?? true, retrieval: this.retrievalOptions(kb, o) });
      const r = await engine.run(question);
      const duration_ms = Math.round(performance.now() - t);
      await this.save(s, id, r, duration_ms);
      return { id, ...r, duration_ms };
    } catch (e) {
      await db.query(`UPDATE query_history SET status = 'failed', error = $2, duration_ms = $3 WHERE id = $1`, [id, (e as Error).message.slice(0, 1000), Math.round(performance.now() - t)]);
      throw e;
    }
  }

  private save(s: Scope, id: string, r: EngineResult, ms: number) {
    return this.d.db.tx(async (q) => {
      const { plan, answers, paths, conflicts, passages, missing, usage, synthesized_by } = r;
      await q.query(`UPDATE query_history SET status = 'completed', outcome = $2, intent = $3, answer = $4, confidence = $5, result = $6, duration_ms = $7 WHERE id = $1`,
        [id, r.outcome, r.intent, r.answer, r.confidence, JSON.stringify({ plan, answers, paths, conflicts, passages, missing, usage, synthesized_by }), ms]);
      await insertMany(q, 'reasoning_traces', r.trace.map((t, ordinal) => ({ org_id: s.orgId, query_id: id, ordinal, step: t.step, summary: t.summary, detail: JSON.stringify(t.detail), duration_ms: t.duration_ms })));
      const byNumber = new Map(r.citations.map((c) => [c.number, c]));
      for (const [ordinal, c] of r.claims.entries()) {
        const claim = await q.one('INSERT INTO claims (org_id, query_id, ordinal, text, kind, confidence, entity_ids, relationship_ids) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id', [s.orgId, id, ordinal, c.text, c.kind, c.confidence, c.entity_ids, c.relationship_ids]);
        await insertMany(q, 'citations', c.citations.map((n) => {
          const e = byNumber.get(n)!;
          return { org_id: s.orgId, claim_id: claim!.id, query_id: id, number: n, evidence_id: e.id, document_id: e.document_id, version_id: e.version_id, document_title: e.document_title, passage: e.passage, section: e.section, page: e.page, char_start: e.char_start, char_end: e.char_end };
        }));
      }
    });
  }
}
