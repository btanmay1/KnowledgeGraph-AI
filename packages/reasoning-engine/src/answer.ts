/** Turns solved bindings into findings, and checks model prose against the evidence it was given. */
import { lower, normalizeName, type ClaimKind, type Ontology, type QueryPlan, type Synthesis } from '@kg/shared';
import type { GraphEdge } from '@kg/graph-engine';
import type { Binding } from './execute.ts';

export type EvidenceItem = {
  id: string; label: string; relationship_id: string | null; chunk_id: string | null; document_id: string; version_id: string; document_title: string;
  passage: string; section: string | null; page: number | null; char_start: number; char_end: number; confidence: number;
};
export type AnswerEntity = { id: string; name: string; type: string; confidence: number };
export type AnswerPath = { nodes: { id: string; name: string; type: string }[]; steps: { pattern: string; question: string; edges: GraphEdge[]; relaxed: boolean }[]; score: number; answer: string[] };
export type ConflictInfo = { id: string; kind: string; explanation: string; relationship_a: string; relationship_b: string; text_a: string; text_b: string };
export type DraftClaim = { text: string; kind: ClaimKind; confidence: number; entity_ids: string[]; relationship_ids: string[]; evidence_ids: string[] };

export type NameOf = (id: string) => string;

export function describeEdge(e: GraphEdge, name: NameOf, ontology: Ontology): string {
  const a = e.attributes, details: string[] = [];
  if (a.percentage) details.push(`${a.percentage}%`);
  if (a.role) details.push(a.role);
  if (a.amount) details.push(a.amount);
  if (a.item && e.type === 'SUPPLIES_TO') details.push(a.item);
  const event = ontology.has(e.type) && ontology.get(e.type).event;
  if (event) { if (e.valid_from) details.push(e.valid_from); }
  else if (e.valid_from && e.valid_to && !e.valid_to_inferred) details.push(`${e.valid_from} to ${e.valid_to}`);
  else if (e.valid_from) details.push(`since ${e.valid_from}`);
  else if (e.valid_to) details.push(`until ${e.valid_to}`);
  if (e.status === 'historical' && !event) details.push('no longer current');
  return `${name(e.source)} ${ontology.verb(e.type)} ${name(e.target)}${details.length ? ` (${details.join(', ')})` : ''}`;
}

const list = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);

export type Solved = { summary: string; answers: AnswerEntity[]; best: Binding[]; confidence: number; direct: boolean };

/** Applies the plan's operation to the bindings. All arithmetic happens here, not in a model. */
export function conclude(plan: QueryPlan, bindings: Binding[], entity: (id: string) => { name: string; type: string }, ontology: Ontology): Solved {
  const name: NameOf = (id) => entity(id).name;
  const edgesOf = (b: Binding) => b.steps.flatMap((s) => s.edges);
  const direct = (b: Binding) => edgesOf(b).length === 1 && !b.steps[0]!.relaxed;
  const pick = (v: string) => {
    const best = new Map<string, Binding>();
    for (const b of bindings) { const id = b.vars[v]!; if (!best.has(id) || best.get(id)!.score < b.score) best.set(id, b); }
    return [...best].sort((a, b) => b[1].score - a[1].score);
  };
  const toAnswer = ([id, b]: [string, Binding]): AnswerEntity => ({ id, ...entity(id), confidence: Math.round(b.score * 1000) / 1000 });

  if (plan.operation.startsWith('compare_') && plan.answer_vars.length === 2) {
    const [va, vb] = plan.answer_vars as [string, string];
    const patternOf = (v: string) => plan.patterns.find((x) => x.from === v || x.to === v)!;
    // The group is the named entity on the other side of the pattern, or the answer variable itself.
    const group = (v: string) => { const p = patternOf(v); return plan.anchors.some((a) => a.var === v) ? v : p.from === v ? p.to : p.from; };
    const label = (v: string) => name(bindings[0]!.vars[group(v)]!);
    const edge = (v: string) => (b: Binding) => b.steps.find((s) => s.pattern === patternOf(v).id)!.edges[0]!;
    const A = pick(va), B = pick(vb);
    let summary: string, winner: string | null = null;
    if (plan.operation === 'compare_count') {
      winner = A.length === B.length ? null : A.length > B.length ? va : vb;
      const part = (v: string, x: typeof A) => `${label(v)}: ${x.length} (${list(x.map(([i]) => name(i)))}).`;
      summary = `${part(va, A)} ${part(vb, B)} ${winner ? `${label(winner)} has more.` : 'They are equal.'}`;
    } else {
      const dates = plan.operation === 'compare_date';
      const value = (v: string) => {
        const es = bindings.map(edge(v));
        return dates ? es.map((e) => e.valid_from).filter((x): x is string => !!x).sort()[0] ?? null : es.map((e) => e.attributes.percentage ?? null).find((x) => x) ?? null;
      };
      const x = value(va), y = value(vb);
      if (x === null || y === null) summary = `The documents do not give a ${dates ? 'date' : 'value'} for ${x === null ? label(va) : label(vb)}.`;
      else if (dates) {
        const p = lower(x), q = lower(y);
        winner = p === q ? null : p < q ? va : vb;
        summary = `${label(va)}: ${x}. ${label(vb)}: ${y}. ${winner ? `${label(winner)} came first.` : 'The dates are the same at the precision given.'}`;
      } else {
        winner = Number(x) === Number(y) ? null : Number(x) > Number(y) ? va : vb;
        summary = `${label(va)}: ${x}%. ${label(vb)}: ${y}%. ${winner ? `${label(winner)} has the larger value.` : 'They are equal.'}`;
      }
    }
    const best = [...new Set([...A, ...B].map(([, b]) => b))];
    const id = winner ? bindings[0]!.vars[group(winner)]! : null;
    const confidence = best[0]?.score ?? 0;
    return { summary, answers: id ? [{ id, ...entity(id), confidence }] : [], best, confidence, direct: false };
  }

  if (!plan.answer_vars.length) {
    const facts = [...new Set(bindings.flatMap((b) => edgesOf(b).map((e) => describeEdge(e, name, ontology))))];
    return { summary: `${plan.operation === 'exists' ? 'Yes. ' : ''}${facts.join('. ')}.`, answers: [], best: bindings.slice(0, 10), confidence: bindings[0]!.score, direct: direct(bindings[0]!) };
  }
  const found = plan.answer_vars.map(pick);
  const answers = found.flat().map(toAnswer);
  const best = [...new Set(found.flat().map(([, b]) => b))];
  const names = list([...new Set(answers.map((a) => a.name))]);
  const summary = plan.operation === 'count' ? `${answers.length}: ${names}.` : `${names}.`;
  return { summary, answers, best, confidence: best[0]?.score ?? 0, direct: best.every(direct) };
}

/**
 * Accepts model prose only if it stays inside its evidence: known evidence IDs, no figure that is
 * not in the evidence, no graph entity that is not in the evidence, and the solved answer named.
 */
export function verifySynthesis(s: Synthesis, known: Set<string>, corpus: string, mentioned: { name: string; form: string }[], mustName: string[]): { ok: boolean; problems: string[]; claims: Synthesis['claims'] } {
  const problems: string[] = [];
  const claims = s.claims.map((c) => {
    const ids = c.evidence_ids.filter((i) => known.has(i));
    if (ids.length < c.evidence_ids.length) problems.push('A claim cited evidence that was not supplied.');
    return { ...c, evidence_ids: ids, kind: ids.length ? c.kind : ('unsupported' as const) };
  });
  const text = ` ${normalizeName(corpus)} `;
  const prose = `${s.answer} ${claims.map((c) => c.text).join(' ')}`;
  const figures = new Set(corpus.match(/\d+(?:[.,]\d+)*/g) ?? []);
  for (const n of new Set(prose.match(/\d+(?:[.,]\d+)*/g) ?? [])) if (!figures.has(n)) problems.push(`The figure ${n} is not in the evidence.`);
  for (const m of mentioned) if (!text.includes(` ${m.form} `)) problems.push(`"${m.name}" is not in the evidence.`);
  const answer = ` ${normalizeName(s.answer)} `;
  if (mustName.length && !mustName.some((n) => answer.includes(` ${normalizeName(n)} `))) problems.push('The answer does not name the entity the graph found.');
  if (s.sufficient && !claims.some((c) => c.evidence_ids.length)) problems.push('No claim has valid evidence.');
  return { ok: problems.length === 0, problems, claims };
}
