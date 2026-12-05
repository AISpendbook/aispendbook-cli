/** Date ranges from flags: "7d" (today and the 6 days before it) or "YYYY-MM-DD", in local time. */

export interface DateRange {
  since: Date; // inclusive
  until: Date | null; // exclusive; null = now
}

const DAYS = /^(\d{1,4})d$/;
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

function startOfLocalDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

/** Start of the local day a flag names. Throws a plain message on bad input. */
export function parseDay(value: string, now: Date, flag: string): Date {
  const v = value.trim();
  const days = v.match(DAYS);
  if (days) {
    const n = Number(days[1]);
    if (n < 1) throw new Error(`${flag} must be at least 1d`);
    const d = startOfLocalDay(now);
    d.setDate(d.getDate() - (n - 1));
    return d;
  }
  const iso = v.match(ISO_DAY);
  if (iso) {
    const d = new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
    if (d.getMonth() === Number(iso[2]) - 1 && d.getDate() === Number(iso[3])) return d;
  }
  throw new Error(`${flag} must look like 7d or 2026-11-01, got "${value}"`);
}

/** `until` names the last day included, so the range ends at the start of the next day. */
export function parseRange(since: string, until: string | undefined, now: Date): DateRange {
  const s = parseDay(since, now, "--since");
  let u: Date | null = null;
  if (until) {
    u = parseDay(until, now, "--until");
    u.setDate(u.getDate() + 1);
    if (u <= s) throw new Error("--until must not be before --since");
  }
  return { since: s, until: u };
}

export function inRange(d: Date, r: DateRange): boolean {
  return d >= r.since && (r.until === null || d < r.until);
}

export function localDay(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
