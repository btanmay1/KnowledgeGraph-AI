import { coreName, normalizeName } from '@kg/shared';
import { toVector, type Queryable } from '@kg/database';
import type { Scope } from '@kg/graph-engine';

export type LinkedEntity = { id: string; name: string; type: string; score: number; method: 'exact' | 'alias' | 'core_name' | 'fuzzy' | 'semantic' };

export class EntityLinker {
  constructor(private q: Queryable, private embed: (text: string) => Promise<{ model: string; vector: number[] }>) {}

  /** Best matches for one mention, strongest first. Merged IDs never appear. */
  async link(s: Scope, mention: string, limit = 3): Promise<LinkedEntity[]> {
    const n = normalizeName(mention), core = coreName(mention);
    if (!n) return [];
    const exact = await this.q.query(`
      SELECT DISTINCT ON (e.id) e.id, e.canonical_name AS name, e.type, e.confidence,
        CASE WHEN e.name_norm = $3 THEN 1.0 WHEN a.alias_norm = $3 THEN 0.97 ELSE 0.9 END AS score,
        CASE WHEN e.name_norm = $3 THEN 'exact' WHEN a.alias_norm = $3 THEN 'alias' ELSE 'core_name' END AS method
      FROM entities_metadata e LEFT JOIN entity_aliases a ON a.entity_id = e.id AND a.alias_norm = ANY($4)
      WHERE e.kb_id = $1 AND e.org_id = $2 AND e.status = 'active' AND (e.name_norm = ANY($4) OR a.id IS NOT NULL)
      ORDER BY e.id, score DESC`, [s.kbId, s.orgId, n, [n, core]]);
    if (exact.length) return rank(exact).slice(0, limit);
    const fuzzy = await this.q.query(`
      SELECT e.id, e.canonical_name AS name, e.type, e.confidence, 'fuzzy' AS method,
        greatest(similarity(e.name_norm, $3), coalesce((SELECT max(similarity(a.alias_norm, $3)) FROM entity_aliases a WHERE a.entity_id = e.id), 0)) * 0.9 AS score
      FROM entities_metadata e WHERE e.kb_id = $1 AND e.org_id = $2 AND e.status = 'active'
        AND (e.name_norm % $3 OR EXISTS (SELECT 1 FROM entity_aliases a WHERE a.entity_id = e.id AND a.alias_norm % $3)) ORDER BY score DESC, e.id LIMIT 10`, [s.kbId, s.orgId, n]);
    const good = fuzzy.filter((f) => f.score >= 0.5 && differsOnlyInSpelling(n, normalizeName(f.name), f.score));
    if (good.length) return rank(good).slice(0, limit);
    const { model, vector } = await this.embed(mention);
    const sem = await this.q.query(`SELECT id, canonical_name AS name, type, confidence, 'semantic' AS method, 1 - (embedding <=> $3::vector) AS score FROM entities_metadata
      WHERE kb_id = $1 AND org_id = $2 AND status = 'active' AND embedding_model = $4 ORDER BY embedding <=> $3::vector LIMIT 3`, [s.kbId, s.orgId, toVector(vector), model]);
    return rank(sem.filter((r) => r.score >= 0.75)).slice(0, limit);
  }

  /** Entities whose name or alias appears word for word in the text. Uses n-grams, so cost does not grow with the graph. */
  async mentionsIn(s: Scope, text: string, limit = 25): Promise<{ id: string; name: string; form: string; type: string }[]> {
    const words = normalizeName(text).split(' ');
    const grams = new Set<string>();
    for (let i = 0; i < words.length; i++) for (let n = 1; n <= 8 && i + n <= words.length; n++) grams.add(words.slice(i, i + n).join(' '));
    const rows = await this.q.query(`SELECT e.id, e.canonical_name AS name, e.type, e.name_norm AS form FROM entities_metadata e WHERE e.kb_id = $1 AND e.org_id = $2 AND e.status = 'active' AND e.name_norm = ANY($3)
      UNION SELECT e.id, e.canonical_name, e.type, a.alias_norm FROM entity_aliases a JOIN entities_metadata e ON e.id = a.entity_id WHERE a.kb_id = $1 AND e.org_id = $2 AND e.status = 'active' AND a.alias_norm = ANY($3)`,
      [s.kbId, s.orgId, [...grams]]);
    const sorted = (rows as { id: string; name: string; form: string; type: string }[]).sort((a, b) => b.form.length - a.form.length);
    const kept: typeof sorted = [];
    for (const r of sorted) if (!kept.some((k) => k.form !== r.form && ` ${k.form} `.includes(` ${r.form} `))) kept.push(r);
    return kept.slice(0, limit);
  }
}

/** "Company Gama" may mean "Company Gamma"; "Company Beta" must not. */
function differsOnlyInSpelling(a: string, b: string, score: number) {
  const x = a.split(' '), y = b.split(' ');
  if (x.length !== y.length) return score >= 0.6 && (y.every((w) => x.includes(w)) || x.every((w) => y.includes(w)));
  return x.every((w, i) => w === y[i] || (editDistance(w, y[i]!) <= Math.max(1, Math.floor(w.length / 5)) && !/\d/.test(w + y[i]!)));
}
function editDistance(a: string, b: string) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(next[j - 1]! + 1, row[j]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length]!;
}
const rank = (rows: any[]): LinkedEntity[] => rows.map((r) => ({ id: r.id, name: r.name, type: r.type, method: r.method, score: Number(r.score), c: r.confidence }))
  .sort((a, b) => b.score - a.score || b.c - a.c || (a.id < b.id ? -1 : 1)).map(({ c: _c, ...r }) => r);
