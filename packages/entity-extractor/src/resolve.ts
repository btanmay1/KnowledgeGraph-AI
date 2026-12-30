/**
 * Decides which existing entity a mention refers to. Similar names only ever produce candidates;
 * joining two of them also needs corroboration, a model's judgement, or a person.
 */
import { acronymOf, coreName, normalizeName, stableId, type Adjudication } from '@kg/shared';
import { insertMany, toVector, type Queryable, type Row } from '@kg/database';
import type { GroundedEntity, GroundedRelation } from './ground.ts';

export type ResolverDeps = {
  embed: (texts: string[]) => Promise<{ model: string; dim: number; vectors: number[][] }>;
  adjudicate: (a: Side, b: Side) => Promise<Adjudication>;
};
type Side = { name: string; type: string; context: string[] };
export type ResolutionSettings = { autoMerge: number; review: number; maxAdjudications: number };
export const DEFAULT_RESOLUTION: ResolutionSettings = { autoMerge: 0.85, review: 0.6, maxAdjudications: 20 };

export type LocalEntity = GroundedEntity & { chunkId: string; chunkOffset: number; context: string };
export type Group = { key: string; name: string; type: string; forms: Set<string>; members: LocalEntity[]; neighbors: Set<string> };
export type Resolved = { entityId: string; originalId: string };
export type Signals = { exact: boolean; stated_alias: boolean; core_name: boolean; acronym: boolean; name_similarity: number; type_match: boolean; shared_neighbors: number; context_similarity: number | null };

export const typesCompatible = (a: string, b: string) => a === b || a === 'Concept' || b === 'Concept';

/** Joins mentions inside one document: same name, or an alias the text itself states. */
export function groupMentions(entities: LocalEntity[], relations: GroundedRelation[]): Group[] {
  const groups: Group[] = [];
  const find = (e: LocalEntity, forms: string[]) => groups.find((g) => typesCompatible(g.type, e.type) && forms.some((f) => g.forms.has(f)));
  // Longest first, so "International Business Machines (IBM)" claims "IBM" before "IBM" stands alone.
  for (const e of [...entities].sort((a, b) => b.aliases.length - a.aliases.length || b.name.length - a.name.length)) {
    const forms = [e.name, ...e.aliases].map(normalizeName).filter(Boolean);
    const g = find(e, forms);
    if (g) { g.members.push(e); forms.forEach((f) => g.forms.add(f)); if (g.type === 'Concept') g.type = e.type; }
    else groups.push({ key: `${normalizeName(e.name)}|${e.type}`, name: e.name, type: e.type, forms: new Set(forms), members: [e], neighbors: new Set() });
  }
  const owner = (n: string) => groups.find((g) => g.forms.has(normalizeName(n)));
  for (const r of relations) {
    const s = owner(r.source), t = owner(r.target);
    if (s && t && s !== t) { t.forms.forEach((f) => s.neighbors.add(f)); s.forms.forEach((f) => t.neighbors.add(f)); }
  }
  return groups;
}

export function scoreCandidate(s: Signals): number {
  if (!s.type_match) return Math.min(0.55, s.name_similarity * 0.5);
  if (s.exact) return 0.97;
  if (s.stated_alias) return 0.95;
  const name = s.core_name ? 0.75 : s.acronym ? 0.62 : s.name_similarity * 0.6;
  const context = Math.min(0.2, s.shared_neighbors * 0.12) + (s.context_similarity !== null && s.context_similarity > 0.55 ? 0.1 : 0);
  return Math.min(0.94, name + context);
}

/** A similar name needs support from somewhere other than the name. */
export const corroborated = (s: Signals) => s.shared_neighbors > 0 || (s.context_similarity ?? 0) > 0.6;

const mask = (context: string, forms: Iterable<string>) => {
  let out = context;
  for (const f of [...forms].sort((a, b) => b.length - a.length)) out = out.replace(new RegExp(f.split(' ').map((w) => w.replace(/[^\p{L}\p{N}]/gu, '')).join('[^\\p{L}\\p{N}]+'), 'giu'), 'it');
  return out;
};
const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i]!, 0);

export class EntityResolver {
  constructor(private q: Queryable, private scope: { orgId: string; kbId: string }, private deps: ResolverDeps, private cfg: ResolutionSettings = DEFAULT_RESOLUTION) {}

  /** Must run inside the knowledge base lock. Creates entities for groups that match nothing. */
  async resolve(groups: Group[], vectors: { model: string; vectors: number[][] }): Promise<{ ids: Map<Group, Resolved>; created: number; review: number }> {
    const { kbId, orgId } = this.scope;
    const ids = new Map<Group, Resolved>();
    const candidates: Row[] = [];
    const stats = { created: 0 };
    let calls = 0;
    // Groups with stated aliases go first: they give later groups more to match against.
    const order = groups.map((g, i) => ({ g, v: vectors.vectors[i]! })).sort((a, b) => b.g.forms.size - a.g.forms.size);
    for (const { g, v } of order) {
      const found = await this.candidates(g, v, vectors.model);
      const apart = new Set<string>();
      let chosen: string | null = null;
      const pending: { id: string; score: number; signals: Signals; reason: string }[] = [];
      for (const c of found) {
        const signals = await this.signals(g, c);
        const score = scoreCandidate(signals);
        const verdict = this.decide(g, signals, score);
        if (verdict === 'no') continue;
        if (verdict === 'merge' && !(await this.contradicts(g, c, signals))) { chosen = c.id; break; }
        let reason = signals.type_match ? 'Similar name without enough supporting context.' : 'Same name, different entity type.';
        if (signals.exact) reason = 'Same name, but the documents describe different current employers.';
        if (signals.type_match && calls < this.cfg.maxAdjudications) {
          calls++;
          const a = await this.deps.adjudicate({ name: g.name, type: g.type, context: g.members.slice(0, 4).map((m) => m.context) }, { name: c.canonical_name, type: c.type, context: await this.contexts(c.id) });
          if (a.decision === 'same' && a.confidence >= this.cfg.autoMerge) { chosen = c.id; break; }
          if (a.decision === 'different' && a.confidence >= this.cfg.autoMerge) { apart.add(c.id); continue; }
          reason = `${reason} ${a.reason}`;
        }
        pending.push({ id: c.id, score, signals, reason });
      }
      if (chosen) {
        const merged = await this.q.one(`SELECT id FROM entities_metadata WHERE kb_id = $1 AND status = 'merged' AND merged_into = $2 AND name_norm = ANY($3) LIMIT 1`, [kbId, chosen, [...g.forms]]);
        ids.set(g, { entityId: chosen, originalId: merged?.id ?? chosen });
        // Make the new forms matchable for the rest of this document.
        await insertMany(this.q, 'entity_aliases', [...g.forms].map((f) => ({ kb_id: kbId, entity_id: chosen, alias: f, alias_norm: f, source: 'extracted' })), 'ON CONFLICT (entity_id, alias_norm) DO NOTHING');
        continue;
      }
      const row = await this.q.one(`INSERT INTO entities_metadata (org_id, kb_id, canonical_name, name_norm, type, embedding, embedding_model) VALUES ($1,$2,$3,$4,$5,$6::vector,$7) RETURNING id`,
        [orgId, kbId, g.name, normalizeName(g.name), g.type, toVector(v), vectors.model]);
      const id = row!.id as string;
      stats.created++;
      ids.set(g, { entityId: id, originalId: id });
      await insertMany(this.q, 'entity_aliases', [...g.forms].map((f) => ({ kb_id: kbId, entity_id: id, alias: f, alias_norm: f, source: 'extracted' })), 'ON CONFLICT (entity_id, alias_norm) DO NOTHING');
      for (const p of pending.slice(0, 5)) {
        const [a, b] = id < p.id ? [id, p.id] : [p.id, id];
        candidates.push({ id: stableId('candidate', a, b), org_id: orgId, kb_id: kbId, entity_a: a, entity_b: b, score: p.score, signals: JSON.stringify(p.signals), reason: p.reason, status: 'pending' });
      }
      for (const other of apart) {
        const [a, b] = id < other ? [id, other] : [other, id];
        candidates.push({ id: stableId('candidate', a, b), org_id: orgId, kb_id: kbId, entity_a: a, entity_b: b, score: 0, signals: '{}', reason: 'The language model judged these to be different.', status: 'rejected' });
      }
    }
    await insertMany(this.q, 'resolution_candidates', candidates, 'ON CONFLICT (id) DO NOTHING');
    return { ids, created: stats.created, review: candidates.filter((c) => c.status === 'pending').length };
  }

  private decide(g: Group, s: Signals, score: number): 'merge' | 'consider' | 'no' {
    if (!s.type_match) return s.exact ? 'consider' : 'no';
    if (s.exact || s.stated_alias) return 'merge';
    if (score >= this.cfg.autoMerge && corroborated(s) && (s.core_name || s.acronym)) return 'merge';
    return score >= this.cfg.review && (s.core_name || s.acronym || s.name_similarity > 0.8) ? 'consider' : 'no';
  }

  /** Two people can share a full name. Different current employers with nothing in common is a warning sign. */
  private async contradicts(g: Group, c: Row, s: Signals): Promise<boolean> {
    if (g.type !== 'Person' || c.type !== 'Person' || s.shared_neighbors > 0 || !g.neighbors.size) return false;
    const theirs = await this.q.query(`SELECT DISTINCT r.target_entity_id FROM relationships r WHERE r.source_entity_id = $1 AND r.type = 'EMPLOYED_BY' AND r.temporal_status <> 'historical' AND r.valid_to IS NULL`, [c.id]);
    const mineCurrent = g.members.some((m) => /\b(?:is|serves as|works (?:for|at)|leads|heads)\b/i.test(m.context));
    return theirs.length > 0 && mineCurrent && (s.context_similarity ?? 0) < 0.35;
  }

  private async candidates(g: Group, v: number[], model: string): Promise<Row[]> {
    const forms = [...g.forms];
    const cores = [...new Set(forms.map(coreName))];
    const acronyms = [...new Set([...g.members.map((m) => acronymOf(m.name))].filter((a) => a.length >= 2))];
    const kept = await this.q.query(`
      WITH hit AS (
        SELECT id FROM entities_metadata WHERE kb_id = $1 AND status = 'active' AND name_norm = ANY($2)
        UNION SELECT entity_id FROM entity_aliases WHERE kb_id = $1 AND alias_norm = ANY($2 || $3 || $4)
        UNION SELECT id FROM entities_metadata WHERE kb_id = $1 AND status = 'active' AND name_norm = ANY($3 || $4)
        UNION (SELECT id FROM entities_metadata WHERE kb_id = $1 AND status = 'active' AND name_norm % $5 ORDER BY similarity(name_norm, $5) DESC LIMIT 8)
        UNION (SELECT id FROM entities_metadata WHERE kb_id = $1 AND status = 'active' AND embedding_model = $7 AND type = $8 ORDER BY embedding <=> $6::vector LIMIT 5)
        ${/^[a-z]{2,6}$/.test(forms[0] ?? '') || forms.some((f) => /^[a-z]{2,6}$/.test(f)) ? `UNION SELECT id FROM entities_metadata WHERE kb_id = $1 AND status = 'active' AND type = $8 AND name_norm ~ ' '
          AND (SELECT string_agg(left(w, 1), '' ORDER BY o) FROM regexp_split_to_table(name_norm, ' ') WITH ORDINALITY x(w, o) WHERE w NOT IN ('of','and','the','for','inc','corp','corporation','company','ltd','limited')) = ANY($2)` : ''}
      )
      SELECT e.id, e.canonical_name, e.name_norm, e.type, similarity(e.name_norm, $5) AS sim,
        (SELECT coalesce(array_agg(a.alias_norm), '{}') FROM entity_aliases a WHERE a.entity_id = e.id) AS aliases
      FROM entities_metadata e JOIN hit ON hit.id = e.id
      WHERE e.status = 'active' AND NOT EXISTS (
        SELECT 1 FROM resolution_candidates rc JOIN entities_metadata o ON o.id = CASE WHEN rc.entity_a = e.id THEN rc.entity_b ELSE rc.entity_a END
        WHERE rc.status = 'rejected' AND (rc.entity_a = e.id OR rc.entity_b = e.id) AND o.name_norm = ANY($2) AND NOT e.name_norm = ANY($2))`,
      [this.scope.kbId, forms, cores, acronyms, normalizeName(g.name), toVector(v), model, g.type]);
    const rank = (c: Row) => (g.forms.has(c.name_norm) ? 3 : 0) + (c.aliases.some((a: string) => g.forms.has(a)) ? 2 : 0) + (typesCompatible(c.type, g.type) ? 1 : 0) + Number(c.sim);
    return kept.sort((a, b) => rank(b) - rank(a) || (a.id < b.id ? -1 : 1)).slice(0, 8);
  }

  private async signals(g: Group, c: Row): Promise<Signals> {
    const theirs = new Set<string>([c.name_norm, ...c.aliases]);
    const exact = g.forms.has(c.name_norm) || theirs.has(normalizeName(g.name));
    const statedAlias = !exact && [...g.forms].some((f) => theirs.has(f));
    const cores = new Set([...g.forms].map(coreName));
    const core = [...theirs].some((t) => cores.has(coreName(t)));
    const acr = (xs: Iterable<string>, ys: Set<string>) => [...xs].some((x) => { const a = acronymOf(x); return a.length >= 2 && ys.has(a); });
    const acronym = acr(g.forms, theirs) || acr(theirs, g.forms);
    const s: Signals = { exact, stated_alias: statedAlias, core_name: core, acronym, name_similarity: Math.round(Number(c.sim) * 1000) / 1000, type_match: typesCompatible(c.type, g.type), shared_neighbors: 0, context_similarity: null };
    if (!core && !acronym && !exact && !statedAlias && s.name_similarity <= 0.8) return s;
    const near = await this.q.query(`SELECT DISTINCT n.name_norm, (SELECT coalesce(array_agg(a.alias_norm), '{}') FROM entity_aliases a WHERE a.entity_id = n.id) AS aliases
      FROM relationships r JOIN entities_metadata n ON n.id = CASE WHEN r.source_entity_id = $1 THEN r.target_entity_id ELSE r.source_entity_id END
      WHERE r.source_entity_id = $1 OR r.target_entity_id = $1 LIMIT 200`, [c.id]);
    s.shared_neighbors = near.filter((n) => [n.name_norm, ...n.aliases].some((x: string) => g.neighbors.has(x))).length;
    if ((!exact && !statedAlias) || g.type === 'Person') {
      const theirContext = (await this.contexts(c.id)).map((t) => mask(t, theirs)).join(' ').slice(0, 1500);
      const mine = g.members.slice(0, 4).map((m) => mask(m.context, g.forms)).join(' ').slice(0, 1500);
      if (theirContext && mine) { const { vectors } = await this.deps.embed([mine, theirContext]); s.context_similarity = Math.round(dot(vectors[0]!, vectors[1]!) * 1000) / 1000; }
    }
    return s;
  }

  private async contexts(entityId: string): Promise<string[]> {
    const rows = await this.q.query(`SELECT substring(c.content FROM greatest(1, m.char_start - c.char_start - 150) FOR 400) AS t FROM entity_mentions m JOIN document_chunks c ON c.id = m.chunk_id WHERE m.entity_id = $1 ORDER BY m.confidence DESC, m.id LIMIT 4`, [entityId]);
    return rows.map((r) => r.t as string);
  }
}
