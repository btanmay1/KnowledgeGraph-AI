import { AppError, normalizeName, Ontology, type ClaimKind, type QueryPlan, type Usage } from '@kg/shared';
import type { Queryable, Row } from '@kg/database';
import type { GraphEdge, GraphPath, GraphStore, Scope } from '@kg/graph-engine';
import type { EntityLinker, HybridRetriever, LinkedEntity, Passage, RetrievalOptions } from '@kg/retrieval-engine';
import type { AiClient } from '@kg/ai-client';
import { conclude, describeEdge, verifySynthesis, type AnswerEntity, type AnswerPath, type ConflictInfo, type DraftClaim, type EvidenceItem } from './answer.ts';
import { executePlan, type Binding } from './execute.ts';
import { validatePlan } from './plan.ts';

export type TraceStep = { step: 'decompose' | 'link' | 'traverse' | 'evidence' | 'conflicts' | 'retrieve' | 'synthesize' | 'verify'; summary: string; detail: Row; duration_ms: number };
export type EngineOptions = { minConfidence: number; maxDepth: number; retrieval: RetrievalOptions; allowRelaxed: boolean };
type Outcome = 'answered' | 'partial' | 'insufficient';
export type EngineResult = {
  outcome: Outcome; intent: string; answer: string; confidence: number; plan: QueryPlan;
  answers: AnswerEntity[]; paths: AnswerPath[]; claims: (DraftClaim & { citations: number[] })[]; citations: (EvidenceItem & { number: number })[];
  conflicts: ConflictInfo[]; passages: Passage[]; missing: string[]; trace: TraceStep[]; usage: Usage[]; synthesized_by: 'graph' | 'model' | 'extract';
};
type Deps = {
  q: Queryable; graph: GraphStore; ai: AiClient; linker: EntityLinker; retriever: HybridRetriever; ontology: Ontology; onStep?: (s: TraceStep) => void;
  planCache?: { get(k: string): Promise<string | null>; set(k: string, v: string): Promise<unknown> };
};

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
const round = (n: number) => Math.round(n * 1000) / 1000;
const unsupported = (text: string): DraftClaim => ({ text, kind: 'unsupported', confidence: 0, entity_ids: [], relationship_ids: [], evidence_ids: [] });

export class ReasoningEngine {
  constructor(private s: Scope, private d: Deps, private o: EngineOptions) {}

  async run(question: string): Promise<EngineResult> {
    const trace: TraceStep[] = [], usage: Usage[] = [];
    const step = async <T>(name: TraceStep['step'], fn: () => Promise<{ value: T; summary: string; detail?: Row }>): Promise<T> => {
      const t = performance.now();
      const r = await fn();
      const s: TraceStep = { step: name, summary: r.summary, detail: r.detail ?? {}, duration_ms: Math.round((performance.now() - t) * 10) / 10 };
      trace.push(s);
      this.d.onStep?.(s);
      return r.value;
    };
    const { ontology } = this.d;

    // 1. The model interprets the question. It returns a pattern to look for, never an answer.
    const mentioned = await this.d.linker.mentionsIn(this.s, question);
    const plan = await step('decompose', async () => {
      const cached = await this.d.planCache?.get(question).catch(() => null);
      const r = cached ? (JSON.parse(cached) as Awaited<ReturnType<AiClient['plan']>>) : await this.d.ai.plan(question, [...new Set(mentioned.flatMap((m) => [m.name, m.form]))], ontology);
      if (!cached) { usage.push(r.usage); void this.d.planCache?.set(question, JSON.stringify(r)).catch(() => {}); }
      const v = validatePlan(r.result, question, ontology, 8);
      return {
        value: v.plan, summary: v.plan.patterns.length ? `${plural(v.plan.patterns.length, 'step')}, intent ${v.plan.intent}` : `Intent ${v.plan.intent}, no graph pattern`,
        detail: { plan: v.plan, problems: v.problems, model: `${r.usage.provider}:${r.usage.model}`, cached: !!cached },
      };
    });

    // 2. Names in the question become entities in this knowledge base.
    const linked = await step('link', async () => {
      const out: Record<string, { mention: string; matches: LinkedEntity[] }> = {};
      for (const a of plan.anchors) out[a.var] = { mention: a.mention, matches: await this.d.linker.link(this.s, a.mention) };
      const lost = Object.values(out).filter((x) => !x.matches.length).map((x) => x.mention);
      return { value: out, summary: lost.length ? `Not in this knowledge base: ${lost.join(', ')}` : `${plan.anchors.length} ${plan.anchors.length === 1 ? 'entity' : 'entities'} linked`, detail: { links: out } };
    });
    const result: EngineResult = {
      outcome: 'insufficient', intent: plan.intent, answer: '', confidence: 0, plan, answers: [], paths: [], claims: [], citations: [], conflicts: [], passages: [], missing: [], trace, usage, synthesized_by: 'graph',
    };
    const lost = Object.values(linked).filter((x) => !x.matches.length);
    if (lost.length && plan.operation !== 'summarize') {
      result.missing = lost.map((u) => `No entity named "${u.mention}" exists in this knowledge base.`);
      return this.finish(result, result.missing.map(unsupported), [], `I cannot answer this from the documents. ${result.missing.join(' ')}`, 'insufficient', 0);
    }
    // Keep a second reading of a name only when it is as good as the first.
    const anchors = Object.fromEntries(Object.entries(linked).filter(([, x]) => x.matches.length).map(([v, x]) => [v, x.matches.filter((m) => m.score >= x.matches[0]!.score - 0.02).map((m) => ({ id: m.id, score: m.score }))]));

    // 3. Deterministic traversal.
    let bindings: Binding[] = [];
    let connections: GraphPath[] = [];
    let failure = null as { question: string; partial: Binding[] } | null;
    if (plan.operation === 'connect') {
      const [a, b] = plan.anchors.slice(0, 2).map((x) => anchors[x.var]![0]!.id) as [string, string];
      connections = await step('traverse', async () => {
        const p = await this.d.graph.paths(this.s, a, b, this.o.maxDepth, 5, { minConfidence: this.o.minConfidence, time: plan.time });
        return { value: p, summary: p.length ? `${plural(p.length, 'path')}, shortest has ${plural(p[0]!.edges.length, 'hop')}` : `No path within ${plural(this.o.maxDepth, 'hop')}`, detail: { max_depth: this.o.maxDepth, lengths: p.map((x) => x.edges.length) } };
      });
      if (!connections.length) failure = { question: `a connection within ${plural(this.o.maxDepth, 'hop')}`, partial: [] };
    } else if (plan.patterns.length) {
      const r = await step('traverse', async () => {
        const x = await executePlan(this.s, plan, anchors, { graph: this.d.graph, ontology, entityTypes: (ids) => this.typesOf(ids), mentions: (e, t) => this.edgesMentioning(e, t) },
          { minConfidence: this.o.minConfidence, maxDepth: this.o.maxDepth, beam: 200, allowRelaxed: this.o.allowRelaxed });
        return { value: x, summary: x.failed ? `Stopped: nothing found for "${x.failed.pattern.question.trim()}"` : plural(x.bindings.length, 'matching path'), detail: { steps: x.log } };
      });
      bindings = r.bindings;
      if (r.failed) failure = { question: r.failed.pattern.question, partial: r.failed.partial.filter((b) => b.steps.length) };
    }

    // 4. Every edge must still have evidence in the ledger; paths that lean on one that does not are dropped.
    const edges = new Map<string, GraphEdge>();
    for (const b of [...bindings, ...(failure?.partial ?? [])]) for (const x of b.steps) for (const e of x.edges) edges.set(e.id, e);
    for (const p of connections) for (const e of p.edges) edges.set(e.id, e);
    const evidence = new Map<string, EvidenceItem[]>();
    const addEvidence = (items: EvidenceItem[]) => { for (const e of items) { const l = evidence.get(e.relationship_id!); if (l) l.push(e); else evidence.set(e.relationship_id!, [e]); } };
    if (edges.size) await step('evidence', async () => {
      addEvidence(await this.evidenceFor([...edges.keys()]));
      const ok = (b: Binding) => b.steps.every((x) => x.edges.every((e) => evidence.has(e.id)));
      const before = bindings.length + connections.length;
      bindings = bindings.filter(ok);
      connections = connections.filter((p) => p.edges.every((e) => evidence.has(e.id)));
      if (failure) failure.partial = failure.partial.filter(ok);
      const dropped = before - bindings.length - connections.length;
      if (dropped && !bindings.length && !connections.length) failure ??= { question: 'a path in which every step has evidence', partial: [] };
      const all = [...evidence.values()].flat(), docs = [...new Set(all.map((e) => e.document_id))];
      return { value: null, summary: `${plural(all.length, 'passage')} from ${plural(docs.length, 'document')}${dropped ? `, ${plural(dropped, 'unsupported path')} dropped` : ''}`, detail: { edges: edges.size, documents: docs, dropped } };
    });
    const names = await this.entities([...new Set([...[...edges.values()].flatMap((e) => [e.source, e.target]), ...Object.values(anchors).flat().map((a) => a.id)])]);
    const entity = (id: string) => names.get(id) ?? { name: 'Unknown entity', type: 'Concept' };
    const say = (e: GraphEdge) => describeEdge(e, (id) => entity(id).name, ontology);
    const pathOf = (b: Binding): AnswerPath => ({
      nodes: [...new Set(b.steps.flatMap((x) => x.nodes))].map((id) => ({ id, ...entity(id) })), score: round(b.score), answer: plan.answer_vars.map((v) => b.vars[v]!).filter(Boolean),
      steps: b.steps.map((x) => ({ pattern: x.pattern, question: plan.patterns.find((p) => p.id === x.pattern)?.question ?? '', edges: x.edges, relaxed: x.relaxed })),
    });

    const solved = bindings.length ? conclude(plan, bindings, entity, ontology) : null;
    if (solved) {
      result.answers = solved.answers;
      result.paths = solved.best.slice(0, 20).map(pathOf);
    } else if (connections.length) {
      result.paths = connections.map((p) => ({
        nodes: p.nodes.map((n) => ({ id: n.id, name: n.name, type: n.type })), score: round(p.edges.reduce((x, e) => x * e.confidence, 1)), answer: [],
        steps: p.edges.map((e, i) => ({ pattern: `hop${i + 1}`, question: '', edges: [e], relaxed: false })),
      }));
    } else if (failure?.partial.length) result.paths = failure.partial.slice(0, 5).map(pathOf);

    const pathEdges = [...new Map(result.paths.flatMap((p) => p.steps.flatMap((x) => x.edges)).map((e) => [e.id, e])).values()];
    if (pathEdges.length) result.conflicts = await step('conflicts', async () => {
      const c = await this.conflictsFor(pathEdges.map((e) => e.id));
      return { value: c, summary: c.length ? `${plural(c.length, 'open conflict')} on this path` : 'No conflicting evidence', detail: { conflicts: c } };
    });

    // A source that denies the relationship answers a yes/no question too.
    if (failure && plan.operation === 'exists' && plan.patterns.length === 1) {
      const p = plan.patterns[0]!, from = anchors[p.from]?.[0]?.id, to = anchors[p.to]?.[0]?.id;
      const denial = from && to ? await this.denials(from, to, p.options.map((o) => o.type)) : [];
      if (denial.length) {
        const text = `No. A source explicitly states otherwise: "${denial[0]!.passage}"`;
        return this.finish(result, [{ text, kind: 'stated', confidence: denial[0]!.confidence, entity_ids: [from!, to!], relationship_ids: [denial[0]!.relationship_id!], evidence_ids: denial.map((e) => e.id) }], denial, text, 'answered', denial[0]!.confidence);
      }
    }

    // 5. Supporting passages. For open questions they are the evidence; otherwise they are context.
    const seeds = [...new Set([...Object.values(anchors).flat().map((a) => a.id), ...mentioned.map((m) => m.id), ...result.answers.map((a) => a.id)])];
    result.passages = await step('retrieve', async () => {
      const h = await this.d.retriever.retrieve(this.s, question, seeds, this.o.retrieval);
      return { value: h.passages, summary: `${plural(h.counts.in_context, 'passage')} kept from ${h.counts.vector} vector, ${h.counts.keyword} keyword and ${h.counts.graph} graph hits`, detail: { counts: h.counts, ms: h.ms } };
    });

    // 6. Claims from the graph. These alone are a complete, cited answer.
    const conflicted = new Set(result.conflicts.flatMap((c) => [c.relationship_a, c.relationship_b]));
    const idsFor = (rels: string[]) => [...new Set(rels.flatMap((r) => (evidence.get(r) ?? []).map((x) => x.id)))];
    const claims: DraftClaim[] = pathEdges.map((e) => ({ text: `${say(e)}.`, kind: conflicted.has(e.id) ? 'conflicting' : 'stated', confidence: e.confidence, entity_ids: [e.source, e.target], relationship_ids: [e.id], evidence_ids: idsFor([e.id]) }));
    for (const c of result.conflicts) {
      const sides = [c.relationship_a, c.relationship_b];
      addEvidence(await this.evidenceRows('e.relationship_id = ANY($3)', [sides.filter((r) => !evidence.has(r))]));
      claims.push({ text: `Conflict: ${c.explanation} One reading: ${c.text_a}. The other: ${c.text_b}.`, kind: 'conflicting', confidence: 0.5, entity_ids: [], relationship_ids: sides, evidence_ids: idsFor(sides) });
    }
    let text = '', outcome: Outcome = 'answered', confidence = 0;
    if (solved) {
      const chain = solved.best[0]!.steps.flatMap((x) => x.edges);
      text = solved.summary;
      if (plan.answer_vars.length) {
        if (!plan.operation.startsWith('compare_')) text += ` ${[...new Set(chain.map(say))].join('. ')}.`;
        const rels = [...new Set(solved.best.flatMap((b) => b.steps.flatMap((x) => x.edges.map((e) => e.id))))];
        claims.push({ text: solved.summary, kind: solved.direct && !conflicted.has(chain[0]!.id) ? 'stated' : 'inferred', confidence: solved.confidence, entity_ids: solved.answers.map((a) => a.id), relationship_ids: rels, evidence_ids: idsFor(rels) });
      }
      if (solved.best.some((b) => b.steps.some((x) => x.relaxed))) text += ' One step was matched through an equivalent relationship, not the exact one asked for.';
      confidence = solved.confidence;
    } else if (connections.length) {
      const best = connections[0]!;
      text = `${best.nodes[0]!.name} and ${best.nodes.at(-1)!.name} are connected through ${plural(best.edges.length, 'relationship')}. ${best.edges.map(say).join('. ')}.`;
      confidence = result.paths[0]!.score;
    } else if (failure) {
      const partial = failure.partial[0]?.steps.flatMap((x) => x.edges.map(say)) ?? [];
      result.missing = [`No evidence was found for: ${failure.question.trim()}.`];
      text = `The documents do not contain enough evidence to answer this. ${partial.length ? `Established so far: ${partial.join('. ')}. ` : ''}${result.missing[0]}`;
      outcome = partial.length ? 'partial' : 'insufficient';
      claims.push(unsupported(result.missing[0]!));
    }
    if (result.conflicts.length) { text += ` Sources conflict: ${result.conflicts.map((c) => c.explanation).join(' ')}`; confidence *= 0.7; }

    // 7. Prose from a model, accepted only when it passes verification.
    const graphEvidence = [...new Map([...evidence.values()].flat().map((e) => [e.id, e])).values()];
    const open = plan.operation === 'summarize';
    const mock = String(trace[0]!.detail.model).startsWith('mock:');
    if (open || !mock) {
      const items = [...graphEvidence, ...result.passages.map(asEvidence)].slice(0, 60).map((e, i) => ({ ...e, label: `E${i + 1}` }));
      const draft = items.length ? await step('synthesize', async () => {
        const x = await this.d.ai.synthesize({ question, findings: open ? [] : [text], evidence: items.map((i) => ({ id: i.label, text: i.passage, source: `${i.document_title}${i.page ? `, page ${i.page}` : ''}` })) })
          .catch((e: Error) => { if (open) throw new AppError(503, 'synthesis_failed', `The language model did not return an answer: ${e.message}`); return null; });
        if (x) usage.push(x.usage);
        return { value: x?.result ?? null, summary: x ? (x.result.sufficient ? `${plural(x.result.claims.length, 'claim')} drafted` : 'The evidence does not answer the question') : 'Model unavailable; using the graph answer', detail: x ? { draft: x.result } : {} };
      }) : null;
      if (draft) {
        const byLabel = new Map(items.map((i) => [i.label, i]));
        const check = await step('verify', async () => {
          const corpus = `${question}\n${text}\n${items.map((i) => `${i.passage} ${i.document_title}`).join('\n')}`;
          const forms = await this.d.linker.mentionsIn(this.s, `${draft.answer} ${draft.claims.map((c) => c.text).join(' ')}`, 60);
          const v = verifySynthesis(draft, new Set(byLabel.keys()), corpus, forms, solved ? solved.answers.map((a) => a.name) : []);
          return { value: v, summary: v.ok ? 'Every claim is backed by supplied evidence' : `Rejected: ${v.problems[0]}`, detail: { problems: v.problems } };
        });
        if (check.ok && draft.sufficient) {
          const drafts = check.claims.filter((c) => c.evidence_ids.length).map((c) => toDraft(c, c.evidence_ids.map((l) => byLabel.get(l)!)));
          const conflictClaims = drafts.some((x) => x.kind === 'conflicting') ? [] : claims.filter((c) => c.text.startsWith('Conflict:'));
          result.synthesized_by = mock ? 'extract' : 'model';
          const loose = open || !!failure;
          return this.finish(result, [...drafts, ...conflictClaims], items, draft.answer, failure ? 'partial' : 'answered', loose ? Math.min(0.8, ...drafts.map((c) => c.confidence)) : confidence);
        }
        if (open) result.missing = [draft.missing || (check.ok ? 'The retrieved passages do not answer the question.' : 'The drafted answer did not pass verification.')];
      }
    }
    if (open) {
      if (!result.missing.length) result.missing = ['No relevant passage was found.'];
      return this.finish(result, [unsupported(result.missing[0]!)], [], `The documents do not contain enough evidence to answer this. ${result.missing[0]}`, 'insufficient', 0);
    }
    return this.finish(result, claims, graphEvidence, text, outcome, confidence);

    function toDraft(c: { text: string; kind: ClaimKind }, ev: EvidenceItem[]): DraftClaim {
      const rels = [...new Set(ev.map((e) => e.relationship_id).filter((x): x is string => !!x))];
      return { text: c.text, kind: c.kind, confidence: Math.min(...ev.map((e) => e.confidence)), relationship_ids: rels, entity_ids: [...new Set(rels.flatMap((r) => { const e = edges.get(r); return e ? [e.source, e.target] : []; }))], evidence_ids: ev.map((e) => e.id) };
    }
  }

  private finish(r: EngineResult, claims: DraftClaim[], evidence: EvidenceItem[], answer: string, outcome: Outcome, confidence: number): EngineResult {
    const by = new Map(evidence.map((e) => [e.id, e]));
    const numbers = new Map<string, number>();
    r.claims = claims.map((c) => {
      const ids = c.evidence_ids.filter((i) => by.has(i));
      return { ...c, evidence_ids: ids, citations: ids.map((i) => { if (!numbers.has(i)) numbers.set(i, numbers.size + 1); return numbers.get(i)!; }) };
    });
    r.citations = [...numbers].map(([id, number]) => ({ ...by.get(id)!, number }));
    r.answer = answer.trim(); r.outcome = outcome; r.confidence = round(confidence);
    return r;
  }

  // --- ledger reads ---------------------------------------------------------
  private async evidenceRows(where: string, params: unknown[]) {
    return this.d.q.query<EvidenceItem>(`SELECT e.id, '' AS label, e.relationship_id, e.chunk_id, e.document_id, e.version_id, d.title AS document_title, e.passage, e.section, e.page, e.char_start, e.char_end, e.confidence
      FROM relationship_evidence e JOIN documents d ON d.id = e.document_id JOIN relationships r ON r.id = e.relationship_id
      WHERE e.kb_id = $1 AND e.org_id = $2 AND ${where} ORDER BY e.confidence * d.reliability DESC, e.id`, [this.s.kbId, this.s.orgId, ...params]);
  }
  private evidenceFor(ids: string[]) { return this.evidenceRows(`e.relationship_id = ANY($3) AND NOT r.negated AND r.review_status <> 'rejected'`, [ids]); }
  private denials(from: string, to: string, types: string[]) {
    return this.evidenceRows(`r.negated AND r.review_status <> 'rejected' AND r.type = ANY($5) AND ((r.source_entity_id = $3 AND r.target_entity_id = $4) OR (r.source_entity_id = $4 AND r.target_entity_id = $3))`, [from, to, types]);
  }
  private async entities(ids: string[]) {
    const rows = await this.d.q.query('SELECT id, canonical_name AS name, type FROM entities_metadata WHERE id = ANY($1) AND kb_id = $2', [ids, this.s.kbId]);
    return new Map(rows.map((r) => [r.id as string, { name: r.name as string, type: r.type as string }]));
  }
  private async typesOf(ids: string[]) { return new Map([...(await this.entities(ids))].map(([k, v]) => [k, v.type])); }
  private async edgesMentioning(ids: string[], text: string) {
    const rows = await this.d.q.query('SELECT relationship_id, passage, description FROM relationship_evidence WHERE relationship_id = ANY($1) AND kb_id = $2', [ids, this.s.kbId]);
    const want = normalizeName(text);
    return new Set(rows.filter((r) => normalizeName(`${r.passage} ${r.description}`).includes(want)).map((r) => r.relationship_id as string));
  }
  private async conflictsFor(ids: string[]): Promise<ConflictInfo[]> {
    const rows = await this.d.q.query(`SELECT id, kind, explanation, relationship_a, relationship_b FROM conflicts WHERE kb_id = $1 AND status = 'open' AND (relationship_a = ANY($2) OR relationship_b = ANY($2))`, [this.s.kbId, ids]);
    const text = await describeFacts(this.d.q, rows.flatMap((r) => [r.relationship_a, r.relationship_b]), this.d.ontology);
    return rows.map((r) => ({ ...(r as Omit<ConflictInfo, 'text_a' | 'text_b'>), text_a: text.get(r.relationship_a) ?? '', text_b: text.get(r.relationship_b) ?? '' }));
  }
}

const asEvidence = (p: Passage): EvidenceItem => ({
  id: p.chunk_id, label: '', relationship_id: null, chunk_id: p.chunk_id, document_id: p.document_id, version_id: p.version_id, document_title: p.document_title,
  passage: p.content, section: p.section, page: p.page, char_start: p.char_start, char_end: p.char_end, confidence: 0.8,
});

/** One readable sentence per fact, for conflict screens and answers. */
export async function describeFacts(q: Queryable, ids: string[], ontology: Ontology): Promise<Map<string, string>> {
  const rows = await q.query(`SELECT r.*, s.canonical_name AS s, t.canonical_name AS t FROM relationships r JOIN entities_metadata s ON s.id = r.source_entity_id JOIN entities_metadata t ON t.id = r.target_entity_id WHERE r.id = ANY($1)`, [ids]);
  return new Map(rows.map((r) => {
    const e: GraphEdge = { id: r.id, source: r.source_entity_id, target: r.target_entity_id, type: r.type, confidence: r.confidence, valid_from: r.valid_from, valid_to: r.valid_to, valid_to_inferred: r.valid_to_inferred, status: r.temporal_status, attributes: r.attributes, evidence_count: r.evidence_count, has_conflict: false };
    return [r.id as string, `${r.negated ? 'It is denied that ' : ''}${describeEdge(e, (id) => (id === e.source ? r.s : r.t), ontology)}`];
  }));
}
