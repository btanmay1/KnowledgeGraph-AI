/**
 * Solves a query plan against the graph: a small join engine that expands one bound variable at a
 * time. Deterministic, bounded, and it records every edge it relied on. No model is involved.
 */
import { lower, relaxOptions, upper, type Ontology, type PlanPattern, type QueryPlan, type RelationOption } from '@kg/shared';
import type { EdgeFilter, GraphEdge, GraphStore, Scope } from '@kg/graph-engine';

export type StepUse = { pattern: string; edges: GraphEdge[]; nodes: string[]; relaxed: boolean };
export type Binding = { vars: Record<string, string>; steps: StepUse[]; score: number };
export type StepLog = { pattern: string; question: string; from_bound: string[]; matches: number; relaxed: boolean; truncated: boolean; ms: number };
export type ExecutionResult = { bindings: Binding[]; log: StepLog[]; failed: { pattern: PlanPattern; partial: Binding[] } | null };

export type ExecuteDeps = {
  graph: GraphStore; ontology: Ontology;
  entityTypes: (ids: string[]) => Promise<Map<string, string>>;
  /** True when the evidence for an edge mentions the qualifier. */
  mentions: (edgeIds: string[], text: string) => Promise<Set<string>>;
};
export type ExecuteOptions = { minConfidence: number; maxDepth: number; beam: number; allowRelaxed: boolean };

const flip = (o: RelationOption): RelationOption => ({ type: o.type, direction: o.direction === 'out' ? 'in' : 'out' });
const RELAX_PENALTY = 0.8;

const ROLE_WORDS: Record<string, string> = { ceo: 'chief executive officer', cto: 'chief technology officer', cfo: 'chief financial officer', coo: 'chief operating officer', cio: 'chief information officer' };
const canonicalRole = (r: string) => r.toLowerCase().replace(/\b(ceo|cto|cfo|coo|cio)\b/g, (m) => ROLE_WORDS[m]!).replace(/\bchief executive\b(?! officer)/g, 'chief executive officer').trim();

function inYear(e: GraphEdge, year: string, event: boolean) {
  if (event) return e.valid_from?.startsWith(year) ?? false;
  return (!e.valid_from || lower(e.valid_from) <= `${year}-12-31`) && (!e.valid_to || upper(e.valid_to) >= `${year}-01-01`) && !!(e.valid_from || e.valid_to);
}

export async function executePlan(s: Scope, plan: QueryPlan, anchors: Record<string, { id: string; score: number }[]>, d: ExecuteDeps, o: ExecuteOptions): Promise<ExecutionResult> {
  let bindings: Binding[] = [{ vars: {}, steps: [], score: 1 }];
  for (const [v, options] of Object.entries(anchors)) bindings = bindings.flatMap((b) => options.map((x) => ({ vars: { ...b.vars, [v]: x.id }, steps: b.steps, score: b.score * x.score })));
  const filter: EdgeFilter = { minConfidence: o.minConfidence, time: plan.time };
  const typeOf = new Map(plan.variables.map((v) => [v.var, v.entity_type]));
  const log: StepLog[] = [];
  const todo = [...plan.patterns];

  while (todo.length) {
    const bound = new Set(Object.keys(bindings[0]!.vars));
    const ends = (p: PlanPattern) => Number(bound.has(p.from)) + Number(bound.has(p.to));
    // Cheapest first: a pattern with both ends bound only filters.
    const p = [...todo].sort((a, b) => ends(b) - ends(a))[0]!;
    if (ends(p) === 0) return { bindings: [], log, failed: { pattern: p, partial: bindings } };
    todo.splice(todo.indexOf(p), 1);
    const t = performance.now();
    const start = bound.has(p.from) ? p.from : p.to, end = start === p.from ? p.to : p.from;
    const ids = [...new Set(bindings.map((b) => b.vars[start]!))];
    let next: Binding[] = [], relaxed = false, truncated = false;
    for (const options of [p.options, ...(o.allowRelaxed ? [relaxOptions(p.options)] : [])]) {
      if (!options.length) continue;
      relaxed = options !== p.options;
      const oriented = start === p.from ? options : options.map(flip);
      const r = await reach(ids, oriented, p);
      truncated ||= r.truncated;
      next = join(r.found, p, start, end, relaxed);
      if (next.length) break;
    }
    const want = typeOf.get(end);
    if (want && next.length && !bound.has(end)) {
      const types = await d.entityTypes([...new Set(next.map((b) => b.vars[end]!))]);
      const typed = next.filter((b) => types.get(b.vars[end]!) === want);
      if (typed.length) next = typed;
    }
    log.push({ pattern: p.id, question: p.question, from_bound: ids.slice(0, 20), matches: next.length, relaxed: relaxed && next.length > 0, truncated, ms: Math.round((performance.now() - t) * 10) / 10 });
    if (!next.length) return { bindings: [], log, failed: { pattern: p, partial: bindings } };
    bindings = next.sort((a, b) => b.score - a.score).slice(0, o.beam);
  }
  return { bindings, log, failed: null };

  type Found = { from: string; to: string; edges: GraphEdge[]; nodes: string[] };

  async function reach(ids: string[], options: RelationOption[], p: PlanPattern): Promise<{ found: Found[]; truncated: boolean }> {
    // A step that names its own year replaces the overall time scope.
    const f: EdgeFilter = p.year ? { minConfidence: o.minConfidence } : filter;
    const keep = async (steps: { from: string; to: string; edge: GraphEdge }[]) => {
      let out = p.year ? steps.filter((x) => inYear(x.edge, p.year!, d.ontology.get(x.edge.type).event)) : steps;
      if (p.qualifier && out.length) {
        const q = canonicalRole(p.qualifier);
        const direct = out.filter((x) => Object.values(x.edge.attributes).some((v) => canonicalRole(v).includes(q)));
        if (direct.length) out = direct;
        else { const ok = await d.mentions(out.map((x) => x.edge.id), p.qualifier); out = out.filter((x) => ok.has(x.edge.id)); }
      }
      return out;
    };
    const first = await d.graph.neighbors(s, ids, options, f);
    let truncated = first.truncated;
    let frontier: Found[] = (await keep(first.steps)).map((x) => ({ from: x.from, to: x.to, edges: [x.edge], nodes: [x.from, x.to] }));
    if (!p.transitive) return { found: frontier, truncated };
    const all = new Map(frontier.map((x) => [`${x.from}|${x.to}`, x]));
    const inner = new Set<string>();
    for (let hop = 1; hop < o.maxDepth && frontier.length; hop++) {
      const r = await d.graph.neighbors(s, [...new Set(frontier.map((x) => x.to))], options, f);
      truncated ||= r.truncated;
      const by = Map.groupBy(await keep(r.steps), (x) => x.from);
      const fresh: Found[] = [];
      for (const x of frontier) for (const st of by.get(x.to) ?? []) {
        if (x.nodes.includes(st.to)) continue;
        inner.add(`${x.from}|${x.to}`);
        const key = `${x.from}|${st.to}`;
        if (all.has(key)) continue;
        const y = { from: x.from, to: st.to, edges: [...x.edges, st.edge], nodes: [...x.nodes, st.to] };
        all.set(key, y);
        fresh.push(y);
      }
      frontier = fresh;
    }
    const found = [...all.values()];
    return { found: p.terminal_only ? found.filter((x) => !inner.has(`${x.from}|${x.to}`)) : found, truncated };
  }

  function join(found: Found[], p: PlanPattern, start: string, end: string, relaxed: boolean): Binding[] {
    const by = Map.groupBy(found, (f) => f.from);
    return bindings.flatMap((b) => (by.get(b.vars[start]!) ?? []).flatMap((f) => {
      if (b.vars[end] !== undefined ? b.vars[end] !== f.to : Object.values(b.vars).includes(f.to)) return [];
      const step: StepUse = start === p.from ? { pattern: p.id, edges: f.edges, nodes: f.nodes, relaxed } : { pattern: p.id, edges: [...f.edges].reverse(), nodes: [...f.nodes].reverse(), relaxed };
      return [{ vars: { ...b.vars, [end]: f.to }, steps: [...b.steps, step], score: b.score * f.edges.reduce((x, e) => x * e.confidence, 1) * (relaxed ? RELAX_PENALTY : 1) }];
    }));
  }
}
