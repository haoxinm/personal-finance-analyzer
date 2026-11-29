/**
 * Pure period math for the Overview's "This period vs last" panel. Everything works on ISO
 * `yyyy-mm-dd` strings via UTC `Date`s, so the result never depends on the machine's time zone
 * or a DST change.
 */

export type ComparisonBaseline = "previous" | "last-year";

export const COMPARISON_BASELINES = ["previous", "last-year"] as const;

export const COMPARISON_BASELINE_LABELS: Record<ComparisonBaseline, string> = {
  previous: "Previous period",
  "last-year": "Same period last year",
};

export interface IsoRange {
  from: string; // inclusive
  to: string; // inclusive
}

/** How the "current" range was understood, for the subtitle's like-for-like wording. */
export type PeriodKind =
  | "month"
  | "month-to-date"
  | "quarter"
  | "quarter-to-date"
  | "year"
  | "year-to-date"
  | "days";

export interface PeriodComparison {
  current: IsoRange;
  previous: IsoRange;
  kind: PeriodKind;
  baseline: ComparisonBaseline;
}

const MS_PER_DAY = 86_400_000;

function parse(iso: string): { y: number; m: number; d: number } {
  const [y, m, d] = iso.split("-").map(Number);
  return { y: y!, m: m!, d: d! };
}

function toIso(y: number, m: number, d: number): string {
  return new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);
}

function dayNumber(iso: string): number {
  const { y, m, d } = parse(iso);
  return Date.UTC(y, m - 1, d) / MS_PER_DAY;
}

function fromDayNumber(n: number): string {
  return new Date(n * MS_PER_DAY).toISOString().slice(0, 10);
}

/** Days in month `m` (1-12) of year `y`; Feb 29 in leap years included. */
export function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** Inclusive number of days in a range. */
export function rangeLength(range: IsoRange): number {
  return dayNumber(range.to) - dayNumber(range.from) + 1;
}

/** `iso` moved by whole months, the day clamped to the target month's length (Mar 31 - 1 month
 * is Feb 28/29, never "Mar 3"). */
export function shiftMonths(iso: string, months: number): string {
  const { y, m, d } = parse(iso);
  const index = y * 12 + (m - 1) + months;
  const ny = Math.floor(index / 12);
  const nm = (index % 12) + 1;
  return toIso(ny, nm, Math.min(d, daysInMonth(ny, nm)));
}

function endOfMonth(iso: string): string {
  const { y, m } = parse(iso);
  return toIso(y, m, daysInMonth(y, m));
}

function isEndOfMonth(iso: string): boolean {
  return parse(iso).d === daysInMonth(parse(iso).y, parse(iso).m);
}

/** Calendar unit (in months) the range starts on, if `from` is the first day of a month,
 * quarter or year and `to` lies inside that same unit. The smallest fitting unit wins, so Jan 1 - Jan 20
 * is month-to-date rather than year-to-date. */
function calendarUnit(range: IsoRange): 1 | 3 | 12 | null {
  const from = parse(range.from);
  if (from.d !== 1) return null;
  for (const unit of [1, 3, 12] as const) {
    if ((from.m - 1) % unit !== 0) continue;
    const unitEnd = endOfMonth(shiftMonths(range.from, unit - 1));
    if (range.to <= unitEnd) return unit;
  }
  return null;
}

const UNIT_KIND = {
  1: ["month", "month-to-date"],
  3: ["quarter", "quarter-to-date"],
  12: ["year", "year-to-date"],
} as const;

/**
 * Works out what to compare a selected range against.
 *
 * - A range that starts on a month / quarter / year boundary and stays inside that unit is
 *   compared with the previous month / quarter / year. A complete unit is compared with the
 *   complete previous unit; a partial one (month-to-date) with the same number of elapsed days of
 *   the previous unit, capped at that unit's end, so it is like-for-like.
 * - Any other range of N days is compared with the N days immediately before it.
 * - With the "last-year" baseline the range is shifted back one year (Feb 29 becomes Feb 28; a
 *   range ending on a month's last day ends on the last day of that month a year earlier).
 *
 * `from`/`to` missing (the "All time" preset) fall back to the current month to date, since an
 * open-ended range has no preceding period. `today` is the ISO date used for that fallback and
 * for an open `to`.
 */
export function computePeriodComparison(
  selection: { from?: string | null; to?: string | null },
  today: string,
  baseline: ComparisonBaseline = "previous",
): PeriodComparison {
  let from = selection.from ?? null;
  let to = selection.to ?? null;
  if (!from) {
    const anchor = to ?? today;
    from = toIso(parse(anchor).y, parse(anchor).m, 1);
  }
  if (!to) to = today < from ? from : today;
  if (to < from) [from, to] = [to, from];
  const current: IsoRange = { from, to };

  const unit = calendarUnit(current);
  const complete = unit !== null && to === endOfMonth(shiftMonths(from, unit - 1));
  const kind: PeriodKind =
    unit === null ? "days" : UNIT_KIND[unit][complete ? 0 : 1];

  let previous: IsoRange;
  if (baseline === "last-year") {
    const shiftedTo = isEndOfMonth(to) ? endOfMonth(shiftMonths(to, -12)) : shiftMonths(to, -12);
    previous = { from: shiftMonths(from, -12), to: shiftedTo };
  } else if (unit !== null) {
    const prevFrom = shiftMonths(from, -unit);
    const prevEnd = endOfMonth(shiftMonths(prevFrom, unit - 1));
    if (complete) {
      previous = { from: prevFrom, to: prevEnd };
    } else {
      const elapsed = rangeLength(current);
      const sameLength = fromDayNumber(dayNumber(prevFrom) + elapsed - 1);
      previous = { from: prevFrom, to: sameLength < prevEnd ? sameLength : prevEnd };
    }
  } else {
    const days = rangeLength(current);
    previous = {
      from: fromDayNumber(dayNumber(from) - days),
      to: fromDayNumber(dayNumber(from) - 1),
    };
  }
  return { current, previous, kind, baseline };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Nov 22–28", "Oct 30 – Nov 5", "Nov 22"; the year is added when it is not `today`'s year or
 * the range crosses a year boundary ("Dec 28, 2025 – Jan 3, 2026"). */
export function formatRange(range: IsoRange, today: string): string {
  const a = parse(range.from);
  const b = parse(range.to);
  const thisYear = parse(today).y;
  const showYear = a.y !== b.y || a.y !== thisYear;
  const label = (p: { y: number; m: number; d: number }, withYear: boolean) =>
    `${MONTHS[p.m - 1]} ${p.d}${withYear ? `, ${p.y}` : ""}`;
  if (range.from === range.to) return label(a, showYear);
  if (a.y === b.y && a.m === b.m) {
    return `${MONTHS[a.m - 1]} ${a.d}–${b.d}${showYear ? `, ${a.y}` : ""}`;
  }
  return `${label(a, a.y !== b.y)} – ${label(b, showYear)}`;
}

/** Subtitle stating the exact ranges, e.g. "Nov 22–28 vs Nov 15–21", plus how like-for-like
 * comparisons were made ("month to date, same days of last month"). */
export function describeComparison(comparison: PeriodComparison, today: string): string {
  const ranges = `${formatRange(comparison.current, today)} vs ${formatRange(comparison.previous, today)}`;
  const partial =
    comparison.kind === "month-to-date" || comparison.kind === "quarter-to-date" || comparison.kind === "year-to-date";
  if (comparison.baseline === "last-year") return `${ranges} (same period last year)`;
  if (!partial) return ranges;
  const unit = comparison.kind === "month-to-date" ? "month" : comparison.kind === "quarter-to-date" ? "quarter" : "year";
  return `${ranges} (${unit} to date vs the same days of the previous ${unit})`;
}
