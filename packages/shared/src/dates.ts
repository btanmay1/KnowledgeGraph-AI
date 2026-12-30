/** Partial ISO dates ("2021", "2021-03", "2021-03-14") compared as closed intervals. */
export const PARTIAL_DATE = /^\d{4}(-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?)?$/;

export type PartialDate = string;

export function isPartialDate(v: unknown): v is PartialDate {
  return typeof v === 'string' && PARTIAL_DATE.test(v);
}
export function lower(d: PartialDate): string {
  return d.length === 4 ? `${d}-01-01` : d.length === 7 ? `${d}-01` : d;
}
export function upper(d: PartialDate): string {
  if (d.length === 4) return `${d}-12-31`;
  if (d.length === 7) {
    const [y, m] = d.split('-').map(Number) as [number, number];
    return `${d}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
  }
  return d;
}
/** One date is a coarser statement of the other: "2021" and "2021-03". */
export function datesCompatible(a: PartialDate | null, b: PartialDate | null) {
  return !a || !b || a.startsWith(b) || b.startsWith(a);
}
export function moreSpecific(a: PartialDate | null, b: PartialDate | null) {
  if (!a) return b;
  if (!b) return a;
  return b.length > a.length ? b : a;
}
/** Null bounds are open: unknown start or still true. */
export function intervalsOverlap(aFrom: string | null, aTo: string | null, bFrom: string | null, bTo: string | null) {
  const af = aFrom ? lower(aFrom) : '0000', at = aTo ? upper(aTo) : '9999';
  const bf = bFrom ? lower(bFrom) : '0000', bt = bTo ? upper(bTo) : '9999';
  return af <= bt && bf <= at;
}
