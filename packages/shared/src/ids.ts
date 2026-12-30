import { createHash } from 'node:crypto';

/** UUIDv5-style deterministic ID. Re-running a stage yields the same rows. */
export function stableId(...parts: (string | number | null | undefined)[]): string {
  const h = createHash('sha1').update(parts.map((p) => (p === null || p === undefined ? '\u0000' : String(p))).join('\u001f')).digest();
  h[6] = (h[6]! & 0x0f) | 0x50;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}
