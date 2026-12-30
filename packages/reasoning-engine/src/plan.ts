import { normalizeName, type Ontology, type QueryPlan } from '@kg/shared';

/**
 * A plan comes from a model, so it is checked before it runs. Anchors must be words from the
 * question: a model that already "knows" the answer cannot slip it in as a starting point.
 */
export function validatePlan(plan: QueryPlan, question: string, ontology: Ontology, maxPatterns: number): { plan: QueryPlan; problems: string[] } {
  const problems: string[] = [];
  const q = ` ${normalizeName(question)} `;
  const anchors = plan.anchors.filter((a) => {
    const ok = q.includes(` ${normalizeName(a.mention)} `);
    if (!ok) problems.push(`Dropped "${a.mention}": it is not in the question.`);
    return ok;
  });
  const known = new Set([...anchors.map((a) => a.var), ...plan.variables.map((v) => v.var)]);
  const dropped = new Set(plan.anchors.filter((a) => !anchors.includes(a)).map((a) => a.var));
  const patterns = plan.patterns.flatMap((p) => {
    if (p.from === p.to) { problems.push(`Dropped step ${p.id}: it links a variable to itself.`); return []; }
    const options = p.options.filter((o) => ontology.has(o.type));
    if (options.length < p.options.length) problems.push(`Ignored unknown relationship types in step ${p.id}.`);
    if (!options.length) return [];
    for (const v of [p.from, p.to]) if (!known.has(v)) known.add(v);
    return [{ ...p, options }];
  }).slice(0, maxPatterns);
  const variables = [...known].filter((v) => !anchors.some((a) => a.var === v)).map((v) => plan.variables.find((x) => x.var === v) ?? { var: v, label: dropped.has(v) ? 'entity' : v, entity_type: null });
  const used = new Set(patterns.flatMap((p) => [p.from, p.to]));
  const answer_vars = plan.answer_vars.filter((v) => used.has(v));
  const needsGraph = !['summarize', 'connect'].includes(plan.operation);
  const usable = plan.operation === 'connect' ? anchors.length >= 2 : !needsGraph || (patterns.length > 0 && anchors.some((a) => used.has(a.var)));
  if (!usable) {
    problems.push('No usable graph pattern; falling back to passage retrieval.');
    return { plan: { ...plan, anchors, variables, patterns: [], answer_vars: [], operation: 'summarize', intent: 'open' }, problems };
  }
  return { plan: { ...plan, anchors, variables, patterns, answer_vars }, problems };
}
