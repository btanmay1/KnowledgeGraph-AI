/**
 * Turns the evidence for related triples into facts and conflicts.
 * Pure and independent of input order, so upload order cannot change the graph.
 */
import {
  datesCompatible, intervalsOverlap, lower, moreSpecific, stableId, upper, type Ontology,
} from '@kg/shared';

export type EvidenceInput = {
  id: string; source: string; target: string; type: string;
  attributes: Record<string, string>; confidence: number;
  valid_from: string | null; valid_to: string | null; negated: boolean;
  document_id: string; reliability: number; description: string; published_at: string | null;
};
export type Fact = {
  id: string; source: string; target: string; type: string; description: string; attributes: Record<string, string>;
  confidence: number; valid_from: string | null; valid_to: string | null; valid_to_inferred: boolean; negated: boolean;
  temporal_status: 'current' | 'historical' | 'uncertain'; evidence_ids: string[]; latest_source: string | null; rejected: boolean;
};
export type ConflictKind = 'value' | 'date' | 'exclusive' | 'direction' | 'negation';
export type Conflict = { id: string; kind: ConflictKind; a: string; b: string; explanation: string };

const UNCERTAIN_BELOW = 0.5;
const pct = (e: { attributes: Record<string, string> }) => e.attributes.percentage ?? null;
const role = (e: { attributes: Record<string, string>; type: string }) => (e.type === 'EMPLOYED_BY' ? e.attributes.role?.toLowerCase() ?? null : null);
const same = (a: string | null, b: string | null) => a === null || b === null || a === b;

type Group = { pct: string | null; role: string | null; from: string | null; to: string | null; negated: boolean; former: boolean; items: EvidenceInput[] };

function orderKey(e: EvidenceInput) {
  const known = [pct(e), role(e), e.valid_from, e.valid_to].filter((x) => x !== null).length;
  return `${9 - known}|${e.valid_from ?? '~'}|${e.valid_to ?? '~'}|${pct(e) ?? '~'}|${role(e) ?? '~'}|${e.id}`;
}

function groupTriple(evidence: EvidenceInput[], event: boolean): Group[] {
  const groups: Group[] = [];
  for (const e of [...evidence].sort((x, y) => (orderKey(x) < orderKey(y) ? -1 : 1))) {
    const former = e.attributes.status === 'former';
    const fits = (g: Group) => {
      if (g.negated !== e.negated || !same(g.pct, pct(e)) || !same(g.role, role(e))) return false;
      if (event) return datesCompatible(g.from, e.valid_from);
      // A state restated with another start date is still the same state unless the periods are apart.
      return intervalsOverlap(g.from, g.to, e.valid_from, e.valid_to);
    };
    const g = groups.find(fits);
    if (!g) { groups.push({ pct: pct(e), role: role(e), from: e.valid_from, to: e.valid_to, negated: e.negated, former, items: [e] }); continue; }
    g.items.push(e);
    g.pct ??= pct(e);
    g.role ??= role(e);
    g.former &&= former;
    if (event || datesCompatible(g.from, e.valid_from)) g.from = moreSpecific(g.from, e.valid_from);
    else if (lower(e.valid_from!) < lower(g.from!)) g.from = e.valid_from;
    if (datesCompatible(g.to, e.valid_to)) g.to = moreSpecific(g.to, e.valid_to);
    else if (upper(e.valid_to!) > upper(g.to!)) g.to = e.valid_to;
  }
  return groups;
}

/** Independent documents reinforce each other; repeats within one document do not. */
function combinedConfidence(items: EvidenceInput[]) {
  const perDoc = new Map<string, number>();
  for (const e of items) perDoc.set(e.document_id, Math.max(perDoc.get(e.document_id) ?? 0, e.confidence * (0.5 + e.reliability / 2)));
  let miss = 1;
  for (const c of perDoc.values()) miss *= 1 - c;
  return Math.min(0.99, Math.round((1 - miss) * 1000) / 1000);
}

export function consolidate(kbId: string, evidence: EvidenceInput[], ontology: Ontology, today: string, isRejected: (f: Fact) => boolean = () => false): { facts: Fact[]; conflicts: Conflict[] } {
  const triples = Map.groupBy(evidence, (e) => `${e.source}|${e.type}|${e.target}`);
  const facts: Fact[] = [];
  for (const items of triples.values()) {
    const { source, target, type } = items[0]!;
    const event = ontology.get(type).event;
    const used = new Map<string, number>();
    for (const g of groupTriple(items, event)) {
      const key = [g.negated, g.pct, g.role, event ? g.from?.slice(0, 4) ?? null : null].join('|');
      const n = used.get(key) ?? 0;
      used.set(key, n + 1);
      const attributes: Record<string, string> = {};
      for (const e of [...g.items].sort((a, b) => a.confidence - b.confidence || (a.id < b.id ? -1 : 1))) Object.assign(attributes, e.attributes);
      if (!g.former) delete attributes.status;
      const f: Fact = {
        id: stableId('fact', kbId, source, type, target, key, n), source, target, type,
        description: g.items.map((e) => e.description).sort((a, b) => b.length - a.length || (a < b ? -1 : 1))[0] ?? '',
        attributes, confidence: combinedConfidence(g.items), valid_from: g.from, valid_to: g.to, valid_to_inferred: false, negated: g.negated,
        temporal_status: g.former || (g.to !== null && upper(g.to) < today) ? 'historical' : 'current',
        evidence_ids: g.items.map((e) => e.id).sort(),
        latest_source: g.items.map((e) => e.published_at).filter((x): x is string => !!x).sort().at(-1) ?? null, rejected: false,
      };
      f.rejected = isRejected(f);
      facts.push(f);
    }
  }
  facts.sort((a, b) => (a.id < b.id ? -1 : 1));
  const conflicts = relate(facts, ontology);
  for (const f of facts) if (f.temporal_status === 'current' && f.confidence < UNCERTAIN_BELOW) f.temporal_status = 'uncertain';
  return { facts, conflicts };
}

const overlap = (a: Fact, b: Fact) => intervalsOverlap(a.valid_from, a.valid_to, b.valid_from, b.valid_to);

/** One fact superseded another when both are dated and the later one started after the earlier. */
function supersede(a: Fact, b: Fact): boolean {
  if (!a.valid_from || !b.valid_from || datesCompatible(a.valid_from, b.valid_from)) return false;
  const [old, next] = lower(a.valid_from) < lower(b.valid_from) ? [a, b] : [b, a];
  if (old.valid_to && !old.valid_to_inferred) return lower(next.valid_from!) >= lower(old.valid_to);
  if (!old.valid_to || lower(next.valid_from!) < lower(old.valid_to)) old.valid_to = next.valid_from;
  old.valid_to_inferred = true;
  old.temporal_status = 'historical';
  return true;
}

function relate(all: Fact[], ontology: Ontology): Conflict[] {
  const out: Conflict[] = [];
  const live = all.filter((f) => !f.rejected);
  const add = (kind: ConflictKind, x: Fact, y: Fact, explanation: string) => {
    const [a, b] = x.id < y.id ? [x, y] : [y, x];
    out.push({ id: stableId('conflict', kind, a.id, b.id), kind, a: a.id, b: b.id, explanation });
  };
  const newer = (x: Fact, y: Fact, fmt: (f: Fact) => string) => {
    if (!x.latest_source || !y.latest_source || x.latest_source === y.latest_source) return '';
    const n = x.latest_source > y.latest_source ? x : y;
    return ` The more recent source (${n.latest_source}) says ${fmt(n)}.`;
  };
  const pairs = (list: Fact[], fn: (a: Fact, b: Fact) => void) => { for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) fn(list[i]!, list[j]!); };
  const former = (f: Fact) => f.attributes.status === 'former';

  for (const group of Map.groupBy(live, (f) => `${f.source}|${f.type}|${f.target}`).values()) {
    const t = ontology.get(group[0]!.type);
    pairs(group, (a, b) => {
      if (a.negated !== b.negated) {
        if (overlap(a, b)) add('negation', a, b, `One source states that this holds and another denies it.`);
        return;
      }
      if (a.negated) return;
      const pa = pct(a), pb = pct(b);
      if (pa !== null && pb !== null && pa !== pb) {
        if (former(a) !== former(b) || !overlap(a, b) || supersede(a, b)) return;
        add('value', a, b, `Sources give different percentages for the same period: ${pa}% and ${pb}%.${newer(a, b, (f) => `${pct(f)}%`)}`);
      } else if (t.event && a.valid_from && b.valid_from && t.exclusiveTarget) {
        add('date', a, b, `Sources give different dates for the same event: ${a.valid_from} and ${b.valid_from}.${newer(a, b, (f) => f.valid_from!)}`);
      }
    });
  }
  for (const group of Map.groupBy(live.filter((f) => !f.negated && ontology.get(f.type).exclusiveTarget), (f) => `${f.type}|${f.target}`).values()) {
    // Oldest first, so that each supersession closes the period directly before it.
    const sorted = [...group].sort((a, b) => ((a.valid_from ?? '~') + a.id < (b.valid_from ?? '~') + b.id ? -1 : 1));
    pairs(sorted, (a, b) => {
      if (a.source === b.source || !overlap(a, b) || former(a) !== former(b) || supersede(a, b)) return;
      add('exclusive', a, b, `Two different sources of "${ontology.verb(a.type)}" are given for the same target, and the dates do not put one after the other.`);
    });
  }
  const byTriple = Map.groupBy(live.filter((f) => !f.negated && ontology.get(f.type).antisymmetric), (f) => `${f.source}|${f.type}|${f.target}`);
  for (const [, group] of byTriple) {
    const { source, target, type } = group[0]!;
    if (source > target) continue;
    for (const a of group) for (const b of byTriple.get(`${target}|${type}|${source}`) ?? []) {
      if (overlap(a, b) && former(a) === former(b)) add('direction', a, b, `Sources state "${ontology.verb(type)}" in opposite directions for the same period.`);
    }
  }
  return out;
}
