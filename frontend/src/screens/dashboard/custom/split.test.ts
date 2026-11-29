import { describe, expect, it } from "vitest";

import type { CustomQueryResult } from "./format";
import { parseQuery } from "./lang";
import { planSplit, rowsByUser, valuesByUser, withUserGroup } from "./split";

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
  it("splits a plain category grouping but not a ranked or rolled-up one", () => {
    expect(planSplit(ast("sum(spend) by category")).kind).toBe("implicit");
    expect(planSplit(ast("sum(spend) by category top 5")).kind).toBe("impossible");
    expect(planSplit(ast("sum(spend) by category top 5 rollup")).kind).toBe("impossible");
  });
  it("has no room for a third group, and leaves a query that already groups by user alone", () => {
    expect(planSplit(ast("sum(spend) by month, category")).kind).toBe("impossible");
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
