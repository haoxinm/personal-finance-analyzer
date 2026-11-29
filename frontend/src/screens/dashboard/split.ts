/**
 * Data shaping for the Overview's "By user" mode: the same analytics rows as Combined, grouped by
 * user as well, pivoted so every included user is a series. Users with no rows in a bucket count as
 * zero (a missing user would otherwise vanish from a chart or shift the other users' bars), and
 * rows of users outside the included set are ignored.
 */
import {
  OTHER_KEY,
  distinctCategories,
  pivotByCategory,
  totalsByCategory,
  type AnalyticsRow,
  type CategoryTotal,
  type TopMerchantRow,
  type User,
} from "./logic";

/** The users shown as series, in display order. */
export interface SplitUser {
  id: number;
  name: string;
}

/** Recharts data key of a user's series. */
export function userKey(id: number): string {
  return `u${id}`;
}

/** A comparison needs at least this many users in scope to be offered at all. */
export const MIN_SPLIT_USERS = 2;

/**
 * Which users a split view covers: the users in scope (`scopeIds`, or everyone when undefined)
 * that are selected (`selectedIds`; ids of users that no longer exist are ignored). At least one
 * user always stays: an empty or stale selection falls back to everyone in scope.
 */
export function resolveSplitUsers(
  users: readonly Pick<User, "id" | "name">[],
  scopeIds: readonly number[] | undefined,
  selectedIds: readonly number[] | null,
): SplitUser[] {
  const inScope = users.filter((u) => !scopeIds || scopeIds.includes(u.id));
  const kept = selectedIds ? inScope.filter((u) => selectedIds.includes(u.id)) : inScope;
  return (kept.length > 0 ? kept : inScope).map((u) => ({ id: u.id, name: u.name }));
}

/** The `user_ids` filter for a split view: `undefined` (everyone in scope, as in Combined) unless
 * some users were switched off. */
export function splitUserIds(
  split: readonly SplitUser[],
  scopeIds: readonly number[] | undefined,
  allUsers: readonly Pick<User, "id">[],
): number[] | undefined {
  const full = scopeIds ?? allUsers.map((u) => u.id);
  if (split.length === full.length) return scopeIds ? [...scopeIds] : undefined;
  return split.map((u) => u.id);
}

function includedSet(users: readonly SplitUser[]): Set<number> {
  return new Set(users.map((u) => u.id));
}

// --- Trend ---------------------------------------------------------------------------------------

export type SplitTrendRow = { period: string; total: number } & Record<string, number | string>;

/** One row per period (chronological) with each user's total under `userKey(id)` and the sum of
 * the included users under `total`. */
export function trendByUser(rows: readonly AnalyticsRow[], users: readonly SplitUser[]): SplitTrendRow[] {
  const included = includedSet(users);
  const byPeriod = new Map<string, Map<number, number>>();
  for (const row of rows) {
    if (row.user === null || row.user === undefined || !included.has(row.user)) continue;
    const period = row.period ?? "unknown";
    const cells = byPeriod.get(period) ?? new Map<number, number>();
    cells.set(row.user, (cells.get(row.user) ?? 0) + row.total_minor);
    byPeriod.set(period, cells);
  }
  return Array.from(byPeriod.keys())
    .sort((a, b) => a.localeCompare(b))
    .map((period) => {
      const cells = byPeriod.get(period)!;
      const out: SplitTrendRow = { period, total: 0 };
      for (const user of users) {
        const value = cells.get(user.id) ?? 0;
        out[userKey(user.id)] = value;
        out.total += value;
      }
      return out;
    });
}

// --- Dense time series ---------------------------------------------------------------------------

/** More periods than this, for at least `DENSE_MIN_USERS` users, is too many grouped bars to read. */
export const DENSE_BUCKETS = 16;
export const DENSE_MIN_USERS = 3;
/** Most x-axis labels shown on a dense series. */
export const DENSE_MAX_TICKS = 8;

/** Whether `buckets` periods x `users` series would draw as unreadably thin grouped bars. */
export function isDenseSplitSeries(buckets: number, users: number): boolean {
  return buckets > DENSE_BUCKETS && users >= DENSE_MIN_USERS;
}

/** The chart kind to draw: grouped bars become lines when the series is dense (lines stay lines,
 * and stacked bars, which do not get thinner per user, are left alone). */
export function splitSeriesKind<K extends string>(requested: K, buckets: number, users: number): K | "line" {
  return requested === "bar" && isDenseSplitSeries(buckets, users) ? "line" : requested;
}

/** How many x-axis labels fit in `widthPx` (about 84px each, such as "2026-W18"), at least 2 and
 * at most `DENSE_MAX_TICKS`; `DENSE_MAX_TICKS` while the width is not known. */
export function maxTicksForWidth(widthPx: number): number {
  if (!(widthPx > 0)) return DENSE_MAX_TICKS;
  return Math.max(2, Math.min(DENSE_MAX_TICKS, Math.floor(widthPx / 84)));
}

/** Recharts `interval` for an x axis of `buckets` labels: 0 (all) normally, else every n-th label so
 * at most `maxTicks` are drawn. */
export function xTickInterval(buckets: number, maxTicks = DENSE_MAX_TICKS): number {
  if (buckets <= maxTicks) return 0;
  return Math.ceil(buckets / maxTicks) - 1;
}

// --- Categories ----------------------------------------------------------------------------------

function userRows(rows: readonly AnalyticsRow[], userId: number): AnalyticsRow[] {
  return rows.filter((r) => r.user === userId);
}

/** The `n` categories with the largest absolute total across the included users (ties by key). */
export function topCategoryKeys(rows: readonly AnalyticsRow[], users: readonly SplitUser[], n: number): string[] {
  const included = includedSet(users);
  const totals = totalsByCategory(rows.filter((r) => r.user !== null && r.user !== undefined && included.has(r.user)));
  return totals
    .sort((a, b) => Math.abs(b.totalMinor) - Math.abs(a.totalMinor) || a.key.localeCompare(b.key))
    .slice(0, n)
    .map((t) => t.key);
}

/** `totals` limited to the `top` categories, everything else summed into one `OTHER_KEY` entry
 * (only present when something was folded). Order follows `top`, then Other. */
export function foldCategoryTotals(totals: readonly CategoryTotal[], top: readonly string[]): CategoryTotal[] {
  const byKey = new Map(totals.map((t) => [t.key, t.totalMinor]));
  const kept: CategoryTotal[] = top.filter((k) => byKey.has(k)).map((key) => ({ key, totalMinor: byKey.get(key)! }));
  const rest = totals.filter((t) => !top.includes(t.key));
  if (rest.length > 0) kept.push({ key: OTHER_KEY, totalMinor: rest.reduce((sum, t) => sum + t.totalMinor, 0) });
  return kept;
}

export interface CategoryBarRow {
  /** Category key (or `OTHER_KEY`). */
  category: string;
  /** Sum across the included users. */
  total: number;
  [userDataKey: string]: number | string;
}

/**
 * Grouped-bar data: one row per category (the `n` biggest across the included users, then one
 * "other" row when there are more), each carrying every user's total for that category (0 when
 * they spent nothing there). Rows are ordered by combined spend, largest first, Other last.
 */
export function categoryBarsByUser(
  rows: readonly AnalyticsRow[],
  users: readonly SplitUser[],
  n = 8,
): CategoryBarRow[] {
  const top = topCategoryKeys(rows, users, n);
  const perUser = new Map(users.map((u) => [u.id, foldCategoryTotals(totalsByCategory(userRows(rows, u.id)), top)]));
  const keys = [...top];
  if ([...perUser.values()].some((t) => t.some((x) => x.key === OTHER_KEY))) keys.push(OTHER_KEY);
  const seen = new Set<string>();
  const out: CategoryBarRow[] = [];
  for (const category of keys) {
    const row: CategoryBarRow = { category, total: 0 };
    for (const user of users) {
      const value = perUser.get(user.id)!.find((t) => t.key === category)?.totalMinor ?? 0;
      row[userKey(user.id)] = value;
      row.total += value;
    }
    if (!seen.has(category)) out.push(row);
    seen.add(category);
  }
  return out;
}

export interface UserCategoryLines {
  user: SplitUser;
  data: ({ period: string } & Record<string, number | string>)[];
  totalMinor: number;
}

/**
 * Small-multiples data for per-category lines: one chart per user, all on the same periods and the
 * same category keys (the `n` biggest overall, plus `OTHER_KEY` when there are more), so the charts
 * compare directly. `max`/`min` give a shared y-domain.
 */
export function categoryLinesByUser(
  rows: readonly AnalyticsRow[],
  users: readonly SplitUser[],
  n = 6,
): { keys: string[]; charts: UserCategoryLines[]; min: number; max: number } {
  const included = includedSet(users);
  const scoped = rows.filter((r) => r.user !== null && r.user !== undefined && included.has(r.user));
  const periods = pivotByCategory(scoped).map((p) => p.period);
  const top = topCategoryKeys(scoped, users, n);
  const hasOther = distinctCategories(pivotByCategory(scoped)).length > top.length;
  const keys = hasOther ? [...top, OTHER_KEY] : top;
  let min = 0;
  let max = 0;
  const charts = users.map((user) => {
    const points = new Map(pivotByCategory(userRows(scoped, user.id)).map((p) => [p.period, p]));
    let totalMinor = 0;
    const data = periods.map((period) => {
      const point = points.get(period);
      const row: UserCategoryLines["data"][number] = { period };
      let other = 0;
      for (const [category, value] of Object.entries(point?.categories ?? {})) {
        if (!top.includes(category)) other += value;
      }
      for (const key of top) row[key] = point?.categories[key] ?? 0;
      if (hasOther) row[OTHER_KEY] = other;
      for (const key of keys) {
        const v = row[key] as number;
        totalMinor += v;
        min = Math.min(min, v);
        max = Math.max(max, v);
      }
      return row;
    });
    return { user, data, totalMinor };
  });
  return { keys, charts, min, max };
}

export interface UserPie {
  user: SplitUser;
  /** Totals per category folded onto the shared `top` keys (see `foldCategoryTotals`). */
  totals: CategoryTotal[];
  /** The user's total across all categories (net of refunds). */
  totalMinor: number;
}

/** One category breakdown per user, all folded onto the same top categories so the pies share a
 * legend. */
export function categoryPiesByUser(
  rows: readonly AnalyticsRow[],
  users: readonly SplitUser[],
  n = 6,
): { keys: string[]; pies: UserPie[] } {
  const top = topCategoryKeys(rows, users, n);
  const pies = users.map((user) => {
    const all = totalsByCategory(userRows(rows, user.id));
    return {
      user,
      totals: foldCategoryTotals(all, top),
      totalMinor: all.reduce((sum, t) => sum + t.totalMinor, 0),
    };
  });
  const keys = [...top];
  if (pies.some((p) => p.totals.some((t) => t.key === OTHER_KEY))) keys.push(OTHER_KEY);
  return { keys, pies };
}

// --- This period vs last -------------------------------------------------------------------------

export interface UserPeriodDelta {
  /** `null` for the total row. */
  user: SplitUser | null;
  currentMinor: number;
  previousMinor: number;
  deltaMinor: number;
  /** `null` when the previous period was exactly zero (a percentage is undefined). */
  deltaPct: number | null;
}

function totalsPerUser(rows: readonly AnalyticsRow[]): Map<number, number> {
  const out = new Map<number, number>();
  for (const row of rows) {
    if (row.user === null || row.user === undefined) continue;
    out.set(row.user, (out.get(row.user) ?? 0) + row.total_minor);
  }
  return out;
}

function delta(user: SplitUser | null, currentMinor: number, previousMinor: number): UserPeriodDelta {
  const deltaMinor = currentMinor - previousMinor;
  return {
    user,
    currentMinor,
    previousMinor,
    deltaMinor,
    deltaPct: previousMinor === 0 ? null : deltaMinor / Math.abs(previousMinor),
  };
}

/** One row per included user (zero when they have no spending in a range) plus the total of the
 * included users. */
export function periodDeltasByUser(
  currentRows: readonly AnalyticsRow[],
  previousRows: readonly AnalyticsRow[],
  users: readonly SplitUser[],
): { rows: UserPeriodDelta[]; total: UserPeriodDelta } {
  const current = totalsPerUser(currentRows);
  const previous = totalsPerUser(previousRows);
  const rows = users.map((u) => delta(u, current.get(u.id) ?? 0, previous.get(u.id) ?? 0));
  const total = delta(
    null,
    rows.reduce((sum, r) => sum + r.currentMinor, 0),
    rows.reduce((sum, r) => sum + r.previousMinor, 0),
  );
  return { rows, total };
}

// --- Top merchants -------------------------------------------------------------------------------

export interface UserMerchants {
  user: SplitUser;
  rows: TopMerchantRow[];
}

/** The per-user merchant rankings, one entry per included user (an empty list when they have
 * none), each ranked by spend and cut to `limit`. */
export function merchantsByUser(
  rows: readonly TopMerchantRow[],
  users: readonly SplitUser[],
  limit = 5,
): UserMerchants[] {
  return users.map((user) => ({
    user,
    rows: rows
      .filter((r) => r.user === user.id)
      .sort((a, b) => b.total_minor - a.total_minor || a.merchant.localeCompare(b.merchant))
      .slice(0, limit),
  }));
}
