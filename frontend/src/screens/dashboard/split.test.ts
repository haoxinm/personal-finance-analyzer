import { describe, expect, it } from "vitest";

import { OTHER_KEY, type AnalyticsRow, type TopMerchantRow } from "./logic";
import {
  categoryBarsByUser,
  categoryLinesByUser,
  categoryPiesByUser,
  foldCategoryTotals,
  merchantsByUser,
  periodDeltasByUser,
  resolveSplitUsers,
  splitUserIds,
  trendByUser,
  userKey,
  DENSE_BUCKETS,
  isDenseSplitSeries,
  maxTicksForWidth,
  splitSeriesKind,
  xTickInterval,
} from "./split";

const ALEX = { id: 1, name: "Alex" };
const SAM = { id: 2, name: "Sam" };
const JO = { id: 3, name: "Jo" };

function row(over: Partial<AnalyticsRow>): AnalyticsRow {
  return { currency: "USD", total_minor: 0, txn_count: 1, avg_minor: 0, ...over };
}

describe("resolveSplitUsers / splitUserIds", () => {
  const all = [ALEX, SAM, JO];
  it("defaults to every user in scope", () => {
    expect(resolveSplitUsers(all, undefined, null)).toEqual(all);
  });
  it("applies the selection, ignoring ids of users that no longer exist", () => {
    expect(resolveSplitUsers(all, undefined, [1, 99])).toEqual([ALEX]);
  });
  it("never ends up empty: a stale selection falls back to everyone in scope", () => {
    expect(resolveSplitUsers(all, undefined, [99])).toEqual(all);
    expect(resolveSplitUsers(all, [2, 3], [1])).toEqual([SAM, JO]);
  });
  it("only narrows the user_ids filter when some users are switched off", () => {
    expect(splitUserIds(all, undefined, all)).toBeUndefined();
    expect(splitUserIds([ALEX, SAM], undefined, all)).toEqual([1, 2]);
    expect(splitUserIds([SAM, JO], [2, 3], all)).toEqual([2, 3]);
  });
});

describe("trendByUser", () => {
  const rows = [
    row({ period: "2026-02", user: 1, total_minor: 300 }),
    row({ period: "2026-01", user: 1, total_minor: 100 }),
    row({ period: "2026-01", user: 2, total_minor: 50 }),
    row({ period: "2026-01", user: 3, total_minor: 9999 }),
  ];
  it("pivots to one row per period, sorted, with a column per user and a total", () => {
    expect(trendByUser(rows, [ALEX, SAM])).toEqual([
      { period: "2026-01", total: 150, [userKey(1)]: 100, [userKey(2)]: 50 },
      { period: "2026-02", total: 300, [userKey(1)]: 300, [userKey(2)]: 0 },
    ]);
  });
  it("zero-fills a user with no rows at all and drops users outside the selection", () => {
    const out = trendByUser(rows, [ALEX, { id: 7, name: "New" }]);
    expect(out.map((r) => r[userKey(7)])).toEqual([0, 0]);
    expect(out[0]!.total).toBe(100);
  });
  it("is empty without rows", () => {
    expect(trendByUser([], [ALEX, SAM])).toEqual([]);
  });
});

describe("categories", () => {
  const rows = [
    row({ period: "2026-01", category: "food", user: 1, total_minor: 500 }),
    row({ period: "2026-02", category: "food", user: 1, total_minor: 100 }),
    row({ period: "2026-01", category: "fuel", user: 2, total_minor: 400 }),
    row({ period: "2026-01", category: "food", user: 2, total_minor: 50 }),
    row({ period: "2026-01", category: "travel", user: 2, total_minor: 10 }),
  ];
  it("folds totals onto the top keys with an Other entry only when something is folded", () => {
    const totals = [
      { key: "a", totalMinor: 5 },
      { key: "b", totalMinor: 3 },
      { key: "c", totalMinor: 2 },
    ];
    expect(foldCategoryTotals(totals, ["a", "b", "c"])).toEqual(totals);
    expect(foldCategoryTotals(totals, ["a"])).toEqual([
      { key: "a", totalMinor: 5 },
      { key: OTHER_KEY, totalMinor: 5 },
    ]);
  });
  it("builds grouped bars: biggest categories first, zero for users with none, Other last", () => {
    const bars = categoryBarsByUser(rows, [ALEX, SAM], 2);
    expect(bars.map((b) => b.category)).toEqual(["food", "fuel", OTHER_KEY]);
    expect(bars[0]).toMatchObject({ [userKey(1)]: 600, [userKey(2)]: 50, total: 650 });
    expect(bars[1]).toMatchObject({ [userKey(1)]: 0, [userKey(2)]: 400 });
    expect(bars[2]).toMatchObject({ [userKey(1)]: 0, [userKey(2)]: 10 });
  });
  it("has no Other row when every category fits", () => {
    expect(categoryBarsByUser(rows, [ALEX, SAM], 8).map((b) => b.category)).toEqual(["food", "fuel", "travel"]);
  });
  it("builds small multiples on shared periods, categories and y-range", () => {
    const { keys, charts, max, min } = categoryLinesByUser(rows, [ALEX, SAM], 2);
    expect(keys).toEqual(["food", "fuel", OTHER_KEY]);
    expect(charts.map((c) => c.data.map((d) => d.period))).toEqual([
      ["2026-01", "2026-02"],
      ["2026-01", "2026-02"],
    ]);
    expect(charts[0]!.data[1]).toMatchObject({ food: 100, fuel: 0, [OTHER_KEY]: 0 });
    expect(charts[1]!.data[1]).toMatchObject({ food: 0, fuel: 0 });
    expect(max).toBe(500);
    expect(min).toBe(0);
  });
  it("builds one pie breakdown per user with a shared key list and per-user totals", () => {
    const { keys, pies } = categoryPiesByUser(rows, [ALEX, SAM], 2);
    expect(keys).toEqual(["food", "fuel", OTHER_KEY]);
    expect(pies[0]!.totals).toEqual([{ key: "food", totalMinor: 600 }]);
    expect(pies[0]!.totalMinor).toBe(600);
    expect(pies[1]!.totalMinor).toBe(460);
  });
  it("gives a user with no spending an empty pie rather than dropping them", () => {
    const { pies } = categoryPiesByUser(rows, [ALEX, JO], 8);
    expect(pies.map((p) => p.user.id)).toEqual([1, 3]);
    expect(pies[1]!.totals).toEqual([]);
  });
});

describe("periodDeltasByUser", () => {
  const current = [row({ user: 1, total_minor: 300 }), row({ user: 2, total_minor: 100 }), row({ user: 3, total_minor: 5 })];
  const previous = [row({ user: 1, total_minor: 200 }), row({ user: 2, total_minor: 400 })];
  it("computes current, previous and change per user, and totals only the included users", () => {
    const { rows, total } = periodDeltasByUser(current, previous, [ALEX, SAM]);
    expect(rows.map((r) => [r.currentMinor, r.previousMinor, r.deltaMinor])).toEqual([
      [300, 200, 100],
      [100, 400, -300],
    ]);
    expect(rows[0]!.deltaPct).toBeCloseTo(0.5);
    expect(total).toMatchObject({ user: null, currentMinor: 400, previousMinor: 600, deltaMinor: -200 });
  });
  it("zero-fills a user missing from a period and leaves the percentage undefined for no prior spend", () => {
    const { rows } = periodDeltasByUser(current, previous, [JO, { id: 9, name: "Ghost" }]);
    expect(rows[0]).toMatchObject({ currentMinor: 5, previousMinor: 0, deltaPct: null });
    expect(rows[1]).toMatchObject({ currentMinor: 0, previousMinor: 0, deltaMinor: 0 });
  });
});

describe("merchantsByUser", () => {
  const m = (merchant: string, user: number, total: number): TopMerchantRow => ({
    merchant,
    display_name: merchant,
    user,
    total_minor: total,
    txn_count: 1,
  });
  it("partitions per user, ranks by spend, cuts to the limit and keeps users without rows", () => {
    const rows = [m("a", 1, 10), m("b", 1, 30), m("c", 1, 20), m("d", 2, 5)];
    const out = merchantsByUser(rows, [ALEX, SAM, JO], 2);
    expect(out[0]!.rows.map((r) => r.merchant)).toEqual(["b", "c"]);
    expect(out[1]!.rows.map((r) => r.merchant)).toEqual(["d"]);
    expect(out[2]!.rows).toEqual([]);
  });
});

describe("dense series rule", () => {
  it("is dense only with many periods and at least three users", () => {
    expect(isDenseSplitSeries(DENSE_BUCKETS, 4)).toBe(false);
    expect(isDenseSplitSeries(DENSE_BUCKETS + 1, 4)).toBe(true);
    expect(isDenseSplitSeries(DENSE_BUCKETS + 1, 3)).toBe(true);
    expect(isDenseSplitSeries(40, 2)).toBe(false);
  });
  it("turns grouped bars into lines when dense, and leaves everything else alone", () => {
    expect(splitSeriesKind("bar", 31, 4)).toBe("line");
    expect(splitSeriesKind("bar", 12, 4)).toBe("bar");
    expect(splitSeriesKind("bar", 31, 2)).toBe("bar");
    expect(splitSeriesKind("line", 31, 4)).toBe("line");
    expect(splitSeriesKind("stacked", 31, 4)).toBe("stacked");
  });
  it("thins x-axis labels to at most maxTicks", () => {
    expect(xTickInterval(8)).toBe(0);
    expect(xTickInterval(31, 8)).toBe(3); // every 4th label: 8 shown
    expect(Math.ceil(31 / (xTickInterval(31, 6) + 1))).toBeLessThanOrEqual(6);
    expect(Math.ceil(100 / (xTickInterval(100, 5) + 1))).toBeLessThanOrEqual(5);
  });
  it("fits labels to the width", () => {
    expect(maxTicksForWidth(0)).toBe(8);
    expect(maxTicksForWidth(1000)).toBe(8);
    expect(maxTicksForWidth(300)).toBe(3);
    expect(maxTicksForWidth(50)).toBe(2);
  });
});
