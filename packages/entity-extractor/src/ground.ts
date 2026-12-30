import {
  containsName, coreName, isPartialDate, locateQuote, normalizeName, type ExtractedEntity, type ExtractedRelation, type ExtractionResult, type Ontology,
} from '@kg/shared';

export type GroundedEntity = {
  name: string; type: string; aliases: string[]; description: string; attributes: Record<string, string>; confidence: number;
  start: number; end: number;
};
export type GroundedRelation = {
  source: string; target: string; type: string; description: string; attributes: Record<string, string>; confidence: number;
  valid_from: string | null; valid_to: string | null; negated: boolean; passage: string; start: number; end: number;
};
export type Grounded = { entities: GroundedEntity[]; relations: GroundedRelation[] };
export type Rejection = { item: string; reason: string };

const attrs = (a: { key: string; value: string }[]) =>
  Object.fromEntries(a.filter((x) => x.key && x.value).map((x) => [x.key.trim().toLowerCase().replace(/\s+/g, '_'), x.value.trim()]));

function normalizeAttributes(a: Record<string, string>) {
  if (a.percentage) {
    const n = Number(/\d+(?:\.\d+)?/.exec(a.percentage)?.[0]);
    if (Number.isFinite(n) && n >= 0 && n <= 100) a.percentage = String(n); else delete a.percentage;
  }
  return a;
}

/**
 * The gate between model output and the ledger. Anything that cannot be found in the source text,
 * or that breaks the ontology, is rejected with a reason. Offsets come from here, never from the model.
 */
export function groundExtraction(chunkText: string, raw: ExtractionResult, ontology: Ontology): { grounded: Grounded; rejected: Rejection[] } {
  const rejected: Rejection[] = [];
  const entities = new Map<string, GroundedEntity>();
  const locate = (e: ExtractedEntity) => {
    for (const form of [e.name, ...e.aliases]) { const at = locateQuote(chunkText, form); if (at) return at; }
    return null;
  };
  for (const e of raw.entities) {
    const at = locate(e);
    if (!at) { rejected.push({ item: `entity "${e.name}"`, reason: 'name does not appear in the text' }); continue; }
    if (!ontology.entityTypes.includes(e.type)) { rejected.push({ item: `entity "${e.name}"`, reason: `unknown type ${e.type}` }); continue; }
    if (!normalizeName(e.name)) continue;
    entities.set(e.name, {
      name: e.name.trim(), type: e.type, aliases: [...new Set(e.aliases.map((a) => a.trim()))].filter((a) => a && a !== e.name && containsName(chunkText, a)),
      description: e.description.trim(), attributes: attrs(e.attributes), confidence: e.confidence, start: at.start, end: at.end,
    });
  }
  const byForm = new Map<string, string>();
  for (const e of entities.values()) for (const f of [e.name, ...e.aliases]) if (!byForm.has(normalizeName(f))) byForm.set(normalizeName(f), e.name);
  const resolve = (n: string) => entities.get(n) ?? entities.get(byForm.get(normalizeName(n)) ?? '');

  const relations: GroundedRelation[] = [];
  for (const r of raw.relationships) {
    const why = (reason: string) => rejected.push({ item: `${r.source} ${r.type} ${r.target}`, reason });
    const problem = check(r);
    if (problem) { why(problem); continue; }
    const s = resolve(r.source)!, t = resolve(r.target)!;
    const at = locateQuote(chunkText, r.evidence_quote)!;
    const passage = chunkText.slice(at.start, at.end);
    const named = (e: GroundedEntity) => [e.name, coreName(e.name), ...e.aliases].some((f) => containsName(passage, f));
    if (!named(s) || !named(t)) { why('the quoted passage does not name both entities'); continue; }
    relations.push({
      source: s.name, target: t.name, type: r.type, description: r.description.trim(), attributes: normalizeAttributes(attrs(r.attributes)), confidence: r.confidence,
      valid_from: r.valid_from, valid_to: r.valid_to, negated: r.negated, passage, start: at.start, end: at.end,
    });
  }
  return { grounded: { entities: [...entities.values()], relations }, rejected };

  function check(r: ExtractedRelation): string | null {
    if (!ontology.has(r.type)) return `unknown relationship type ${r.type}`;
    const s = resolve(r.source), t = resolve(r.target);
    if (!s || !t) return 'an endpoint is not an accepted entity';
    if (s === t) return 'both endpoints are the same entity';
    if (!ontology.allowsTypes(r.type, s.type, t.type)) return `${r.type} does not allow ${s.type} to ${t.type}`;
    if (!locateQuote(chunkText, r.evidence_quote)) return 'the quoted passage is not in the text';
    if ((r.valid_from && !isPartialDate(r.valid_from)) || (r.valid_to && !isPartialDate(r.valid_to))) return 'invalid date';
    if (r.valid_from && r.valid_to && r.valid_from.slice(0, r.valid_to.length) > r.valid_to) return 'the end date is before the start date';
    return null;
  }
}
