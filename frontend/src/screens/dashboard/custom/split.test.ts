import { describe, expect, it } from "vitest";

import type { CustomQueryResult } from "./format";
import { parseQuery } from "./lang";
import { isContentSized, planSplit, rowsByUser, splitQuery, valuesByUser, withUserGroup } from "./split";

function ast(text: string) {
  const parsed = parseQuery(text);
  if (!parsed.ok) throw new Error(parsed.error.message);
  return parsed.ast;
}

describe("planSplit", () => {
  it("adds a user group to a plain number and to a time series", () => {
    expect(planSplit(ast("sum(spend)")).kind).toBe("implicit");
    expect(planSplit(ast("sum(spend) by month")).kind).toBe("implicit");
    expect(withUserGroup(ast("sum(spend) by month")).group_by).toEqual(["month", "user"]);
    expect(withUserGroup(ast("sum(spend)")).group_by).toEqual(["user"]);
  });
  it("partitions any single non-time group per user, ranked or not", () => {
    expect(planSplit(ast("sum(spend) by category")).kind).toBe("partitioned");
    expect(planSplit(ast("sum(spend) by merchant")).kind).toBe("partitioned");
    expect(planSplit(ast("sum(spend) by category top 5")).kind).toBe("partitioned");
    expect(planSplit(ast("sum(spend) by category top 5 rollup")).kind).toBe("partitioned");
    expect(planSplit(ast("count(txns) by merchant top 10")).kind).toBe("partitioned");
  });
  it("asks the server to rank per user only for a partitioned plan", () => {
    const ranked = ast("sum(spend) by merchant top 3 rollup");
    const q = splitQuery(ranked, planSplit(ranked));
    expect(q).toMatchObject({ group_by: ["merchant", "user"], top: 3, rollup: true, partition_by: "user" });
    const plain = ast("sum(spend) by month");
    expect(splitQuery(plain, planSplit(plain)).partition_by).toBeUndefined();
    // Regression: a bare single key used to be "implicit", so the server's default limit of 50
    // applied across all (merchant, user) pairs and silently dropped one user's rows.
    const bare = ast("sum(spend) by merchant");
    expect(splitQuery(bare, planSplit(bare))).toMatchObject({ group_by: ["merchant", "user"], partition_by: "user" });
    expect(splitQuery(bare, planSplit(bare)).top ?? null).toBeNull();
    const two = ast("sum(spend) by month, category top 3");
    expect(splitQuery(two, planSplit(two))).toBe(two);
  });
  it("knows which results are lists with a height of their own", () => {
    const ranked = planSplit(ast("sum(spend) by merchant top 3"));
    const series = planSplit(ast("sum(spend) by month"));
    expect(isContentSized("table", null)).toBe(true);
    expect(isContentSized("line", ranked)).toBe(true);
    expect(isContentSized("line", series)).toBe(false);
    expect(isContentSized("stat", planSplit(ast("sum(spend)")))).toBe(true);
    expect(isContentSized("stat", null)).toBe(false);
  });
  it("has no room for a third group, and leaves a query that already groups by user alone", () => {
    expect(planSplit(ast("sum(spend) by month, category")).kind).toBe("impossible");
    expect(planSplit(ast("sum(spend) by month, category top 3 rollup")).kind).toBe("impossible");
    expect(planSplit(ast("sum(spend) by user")).kind).toBe("already");
    expect(planSplit(ast("sum(spend) by month, user")).kind).toBe("already");
  });
  it("does not mutate the original query", () => {
    const q = ast("sum(spend)");
    withUserGroup(q);
    expect(q.group_by).toEqual([]);
  });
});

function result(over: Partial<CustomQueryResult>): CustomQueryResult {
  return { group_by: ["user"], unit: "money", currency: "USD", rows: [], truncated: false, ...over };
}
const ALEX = { id: 1, name: "Alex" };
const SAM = { id: 2, name: "Sam" };

describe("valuesByUser", () => {
  it("lists every selected user, zero-filling amounts and leaving averages empty", () => {
    const rows = [{ keys: ["1"], labels: ["Alex"], value: 50 }];
    expect(valuesByUser(result({ rows }), [ALEX, SAM]).map((c) => c.value)).toEqual([50, 0]);
    expect(valuesByUser(result({ rows, unit: "ratio" }), [ALEX, SAM]).map((c) => c.value)).toEqual([50, null]);
  });
  it("ignores users outside the selection", () => {
    const rows = [
      { keys: ["1"], labels: ["Alex"], value: 5 },
      { keys: ["9"], labels: ["Zed"], value: 99 },
    ];
    expect(valuesByUser(result({ rows }), [ALEX]).map((c) => c.value)).toEqual([5]);
  });
});

describe("rowsByUser", () => {
  it("partitions rows by the trailing user key, largest first, keeping empty users", () => {
    const rows = [
      { keys: ["food", "1"], labels: ["Food", "Alex"], value: 1 },
      { keys: ["fuel", "1"], labels: ["Fuel", "Alex"], value: 9 },
      { keys: ["food", "2"], labels: ["Food", "Sam"], value: 3 },
    ];
    const out = rowsByUser(result({ group_by: ["category", "user"], rows }), [ALEX, SAM, { id: 3, name: "Jo" }]);
    expect(out[0]!.rows.map((r) => r.keys[0])).toEqual(["fuel", "food"]);
    expect(out[1]!.rows).toHaveLength(1);
    expect(out[2]!.rows).toEqual([]);
  });
});

describe("rowsByUser with a rolled-up Other", () => {
  it("keeps Other last even when it is the biggest", () => {
    const rows = [
      { keys: ["__other__", "1"], labels: ["Other", "Alex"], value: 900 },
      { keys: ["a", "1"], labels: ["A", "Alex"], value: 50 },
      { keys: ["b", "1"], labels: ["B", "Alex"], value: 70 },
    ];
    const got = rowsByUser(result({ rows, group_by: ["merchant", "user"] }), [ALEX]);
    expect(got[0]!.rows.map((r) => r.keys[0])).toEqual(["b", "a", "__other__"]);
  });
});
