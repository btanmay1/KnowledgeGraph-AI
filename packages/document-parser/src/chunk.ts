import { estimateTokens, stableId, type ParsedBlock } from '@kg/shared';

export type NormalizedBlock = ParsedBlock & { start: number; end: number; section: string | null };
export type NormalizedDocument = {
  text: string;
  blocks: NormalizedBlock[];
  sections: { title: string; level: number; start: number; page: number | null }[];
  pages: { page: number; start: number; end: number }[];
};

/** Joins blocks into one text. All offsets in the platform index into this string. */
export function normalizeDocument(blocks: ParsedBlock[]): NormalizedDocument {
  let text = '';
  const out: NormalizedBlock[] = [];
  const sections: NormalizedDocument['sections'] = [];
  const pages: NormalizedDocument['pages'] = [];
  const trail: { level: number; title: string }[] = [];
  for (const b of blocks) {
    const body = b.text.trim();
    if (!body) continue;
    if (text) text += b.kind === 'table_row' || b.kind === 'list_item' ? '\n' : '\n\n';
    const start = text.length;
    text += body;
    if (b.kind === 'heading') {
      const level = b.level ?? 2;
      while (trail.length && trail.at(-1)!.level >= level) trail.pop();
      trail.push({ level, title: body });
      sections.push({ title: body, level, start, page: b.page });
    }
    out.push({ ...b, text: body, start, end: text.length, section: trail.length ? trail.map((t) => t.title).join(' > ').slice(0, 300) : null });
    if (b.page) {
      const p = pages.at(-1);
      if (p?.page === b.page) p.end = text.length;
      else pages.push({ page: b.page, start, end: text.length });
    }
  }
  return { text, blocks: out, sections, pages };
}

export type Chunk = {
  id: string; ordinal: number; content: string; section: string | null;
  page_start: number | null; page_end: number | null; char_start: number; char_end: number; token_estimate: number;
};

/** Sentence ends inside a block, used only when the block alone exceeds a chunk. */
function splitLong(b: NormalizedBlock, max: number): NormalizedBlock[] {
  if (b.text.length <= max) return [b];
  const cuts: number[] = [];
  let last = 0, best = -1;
  const re = /[.!?]["”’)]?\s+(?=[A-Z0-9"“(])|\n/g;
  for (let m = re.exec(b.text); ; m = re.exec(b.text)) {
    const at = m ? m.index + m[0].length : b.text.length;
    while (at - last > max) {
      let cut = best > last ? best : b.text.lastIndexOf(' ', last + max) + 1;
      if (cut <= last) cut = last + max;
      cuts.push(cut);
      last = cut;
    }
    best = at;
    if (!m) break;
  }
  return [0, ...cuts].map((s, i, a) => {
    const e = a[i + 1] ?? b.text.length;
    const t = b.text.slice(s, e).trimEnd();
    return { ...b, text: t, start: b.start + s, end: b.start + s + t.length };
  });
}

/**
 * Packs whole blocks into chunks without crossing a section. Chunks do not overlap, so a fact is
 * extracted once; `content` is always an exact slice of the normalized text.
 */
export function chunkDocument(doc: NormalizedDocument, versionId: string, opts = { target: 900, max: 1400 }): Chunk[] {
  const chunks: Chunk[] = [];
  let cur: NormalizedBlock[] = [];
  const flush = () => {
    const content = cur.filter((b) => b.kind !== 'heading');
    if (content.length) {
      const start = cur[0]!.start, end = cur.at(-1)!.end;
      const pages = cur.map((b) => b.page).filter((p): p is number => p !== null);
      const slice = doc.text.slice(start, end);
      chunks.push({
        id: stableId('chunk', versionId, start, end), ordinal: chunks.length, content: slice, section: content[0]!.section,
        page_start: pages.length ? Math.min(...pages) : null, page_end: pages.length ? Math.max(...pages) : null,
        char_start: start, char_end: end, token_estimate: estimateTokens(slice),
      });
      cur = [];
    }
  };
  for (const block of doc.blocks) {
    for (const b of splitLong(block, opts.max)) {
      const size = cur.length ? b.end - cur[0]!.start : 0;
      if (b.kind === 'heading' ? cur.some((c) => c.kind !== 'heading') : size > opts.max || (cur.length && cur.at(-1)!.end - cur[0]!.start >= opts.target)) flush();
      cur.push(b);
    }
  }
  flush();
  return chunks;
}

export function pageAt(doc: Pick<NormalizedDocument, 'blocks'>, offset: number): number | null {
  let lo = 0, hi = doc.blocks.length - 1, page: number | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (doc.blocks[mid]!.start <= offset) { page = doc.blocks[mid]!.page; lo = mid + 1; } else hi = mid - 1;
  }
  return page;
}
