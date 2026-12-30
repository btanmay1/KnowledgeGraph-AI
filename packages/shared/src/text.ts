const LEGAL = /\b(incorporated|inc|corporation|corp|company|co|limited|ltd|llc|llp|plc|gmbh|ag|sa|nv|bv|holdings?|group)\b\.?/g;

/** Case, accent and punctuation-insensitive form. */
export function normalizeName(s: string): string {
  return s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/&/g, ' and ').replace(/[’']s\b/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}
/** Also drops legal suffixes: "IBM Corporation" and "IBM" share a core name. */
export function coreName(s: string): string {
  const n = normalizeName(s);
  const c = n.replace(LEGAL, ' ').replace(/\s+/g, ' ').replace(/^the /, '').trim();
  return c || n;
}
export function acronymOf(s: string): string {
  const words = coreName(s).split(' ').filter((w) => !['of', 'and', 'the', 'for'].includes(w));
  return words.length >= 2 ? words.map((w) => w[0]).join('') : '';
}
/** Conservative estimate; providers count exactly, this only bounds the context. */
export function estimateTokens(s: string) { return Math.ceil(s.length / 3.6); }

/** Find a quote in text, tolerating whitespace and typographic differences. Returns offsets into `text`. */
export function locateQuote(text: string, quote: string, from = 0): { start: number; end: number } | null {
  const q = quote.trim();
  if (!q) return null;
  const exact = text.indexOf(q, from);
  if (exact >= 0) return { start: exact, end: exact + q.length };
  const pattern = q.split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/["“”]/g, '["“”]').replace(/['‘’]/g, "['‘’]").replace(/[-–—]/g, '[-–—]')).join('\\s+');
  const re = new RegExp(pattern, 'giu');
  re.lastIndex = from;
  const m = re.exec(text);
  return m ? { start: m.index, end: m.index + m[0].length } : null;
}
export function containsName(text: string, name: string): boolean {
  const n = normalizeName(name);
  return n.length > 0 && ` ${normalizeName(text)} `.includes(` ${n} `);
}
