import { describe, expect, it } from "vitest";

import {
  allowedViz,
  applySuggestion,
  closest,
  defaultViz,
  formatName,
  parseQuery,
  shapeOf,
  suggest,
  type QueryAst,
  type Vocabulary,
} from "./lang";

function ok(text: string, vocab?: Vocabulary) {
  const result = parseQuery(text, vocab);
  if (!result.ok) throw new Error(`"${text}" failed: ${result.error.message} @${result.error.start}`);
  return result;
}
function bad(text: string) {
  const result = parseQuery(text);
  if (result.ok) throw new Error(`"${text}" should not parse`);
  return result.error;
}
/** The source text an error points at. */
function pointed(text: string) {
  const e = bad(text);
  return text.slice(e.start, e.end);
}

const SUM_SPEND = { type: "agg", fn: "sum", metric: "spend", where: [] } as const;

describe("parseQuery: valid queries", () => {
  it("parses a bare aggregate", () => {
    expect(ok("sum(spend)").ast).toEqual({ expr: SUM_SPEND, group_by: [], where: [], top: null, rollup: false });
  });

  it("parses the headline example with filters", () => {
    const { ast } = ok('sum(spend) by category where category in (Dining, Groceries) and merchant ~ "costco"');
    expect(ast.group_by).toEqual(["category"]);
    expect(ast.where).toEqual([
      { field: "category", op: "in", values: ["Dining", "Groceries"] },
      { field: "merchant", op: "contains", values: ["costco"] },
    ]);
  });

  it("parses top N and rollup in either spelling", () => {
    expect(ok("count(txns) by merchant top 10").ast).toMatchObject({ top: 10, rollup: false, group_by: ["merchant"] });
    expect(ok("sum(spend) by category top 5 rollup").ast).toMatchObject({ top: 5, rollup: true });
    expect(ok("sum(spend) by category top 5 ROLLUP").ast.rollup).toBe(true);
  });

  it("parses time buckets, two groups and plural aliases", () => {
    expect(ok("avg(spend) by month").ast.group_by).toEqual(["month"]);
    expect(ok("sum(spend) by month, category").ast.group_by).toEqual(["month", "category"]);
    expect(ok("sum(spend) by merchants").ast.group_by).toEqual(["merchant"]);
    expect(ok("sum(spend) by weekly").ast.group_by).toEqual(["week"]);
  });

  it("parses a user filter", () => {
    expect(ok("sum(spend) by week where user = Alex").ast.where).toEqual([{ field: "user", op: "eq", values: ["Alex"] }]);
  });

  it("parses the percentage example with a filter inside the aggregate", () => {
    const { ast } = ok("sum(spend where category = Dining) / sum(spend) * 100");
    expect(ast.expr).toEqual({
      type: "bin",
      op: "*",
      left: {
        type: "bin",
        op: "/",
        left: { type: "agg", fn: "sum", metric: "spend", where: [{ field: "category", op: "eq", values: ["Dining"] }] },
        right: SUM_SPEND,
      },
      right: { type: "num", value: 100 },
    });
  });

  it("respects precedence and parentheses", () => {
    const a = ok("spend + 2 * 3").ast.expr;
    expect(a).toMatchObject({ op: "+", right: { op: "*" } });
    const b = ok("(spend + 2) * 3").ast.expr;
    expect(b).toMatchObject({ op: "*", left: { op: "+" } });
    expect(ok("sum(spend) - sum(refunds) - 5").ast.expr).toMatchObject({ op: "-", left: { op: "-" } });
  });

  it("handles unary minus, currency signs and decimals", () => {
    expect(ok("-5 + sum(spend)").ast.expr).toMatchObject({ left: { type: "num", value: -5 } });
    expect(ok("-sum(spend)").ast.expr).toMatchObject({ op: "*", left: { value: -1 } });
    expect(ok("sum(spend where amount >= $12.50)").ast.expr).toMatchObject({
      where: [{ field: "amount", op: "gte", values: [12.5] }],
    });
  });

  it("supports every comparison operator", () => {
    const ops = (q: string) => (ok(q).ast.where?.[0] as { op: string }).op;
    expect(ops("sum(spend) where category != Dining")).toBe("ne");
    expect(ops("sum(spend) where category not in (a, b)")).toBe("not_in");
    expect(ops("sum(spend) where merchant !~ amazon")).toBe("not_contains");
    expect(ops("sum(spend) where amount > 5")).toBe("gt");
    expect(ops("sum(spend) where amount < 5")).toBe("lt");
    expect(ops("sum(spend) where amount <= 5")).toBe("lte");
    expect(ops("sum(spend) where amount == 5")).toBe("eq");
    expect(ops("sum(spend) where category <> a")).toBe("ne");
    expect(ops("sum(spend) where category in Dining")).toBe("in");
  });

  it("is case-insensitive for keywords and fields, and keeps value case", () => {
    const { ast } = ok("SUM(Spend) BY Category WHERE Category IN (Dining) AND User = Alex TOP 3");
    expect(ast.where).toEqual([
      { field: "category", op: "in", values: ["Dining"] },
      { field: "user", op: "eq", values: ["Alex"] },
    ]);
    expect(ast.top).toBe(3);
  });

  it("accepts bare metrics, aliases and quoted names", () => {
    expect(ok("spend").ast.expr).toEqual(SUM_SPEND);
    expect(ok("txns").ast.expr).toMatchObject({ fn: "count", metric: "txns" });
    expect(ok("average(spending)").ast.expr).toMatchObject({ fn: "avg", metric: "spend" });
    expect(ok("count(transactions)").ast.expr).toMatchObject({ fn: "count", metric: "txns" });
    expect(ok("sum(spend) where category = 'Online Shopping'").ast.where?.[0]?.values).toEqual(["Online Shopping"]);
    expect(ok('sum(spend) where merchant = "a \\"b\\" c"').ast.where?.[0]?.values).toEqual(['a "b" c']);
    expect(ok("sum(spend) where merchant = 7eleven").ast.where?.[0]?.values).toEqual(["7eleven"]);
    expect(ok("sum(spend) where merchant ~ trader-joes").ast.where?.[0]?.values).toEqual(["trader-joes"]);
  });

  it("lets clauses come in any order", () => {
    const a = ok("sum(spend) where user = Alex by month").ast;
    expect(a.group_by).toEqual(["month"]);
    expect(a.where).toHaveLength(1);
  });

  it("gives the AST the shape the server expects (round-trips through JSON)", () => {
    const { ast } = ok("sum(spend) by month");
    const typed = JSON.parse(JSON.stringify(ast)) as QueryAst;
    expect(typed.top).toBeNull();
  });
});

describe("parseQuery: errors point at the problem", () => {
  it("rejects empty input", () => {
    expect(bad("   ").message).toMatch(/Type a query/);
  });

  it("points at an unknown function and suggests a fix", () => {
    const text = "summ(spend)";
    expect(pointed(text)).toBe("summ");
    expect(bad(text).message).toMatch(/Unknown function "summ".*"sum"/);
  });

  it("points at an unknown metric", () => {
    const text = "sum(spnd)";
    expect(pointed(text)).toBe("spnd");
    expect(bad(text).message).toMatch(/"spend"/);
  });

  it("points at an unknown group and lists the choices", () => {
    const text = "sum(spend) by categry";
    expect(pointed(text)).toBe("categry");
    expect(bad(text).message).toMatch(/Did you mean "category"/);
    expect(bad("sum(spend) by zzz").message).toMatch(/Group by: category/);
  });

  it("points at an unknown field", () => {
    const text = "sum(spend) where merchnt ~ a";
    expect(pointed(text)).toBe("merchnt");
    expect(bad(text).message).toMatch(/"merchant"/);
  });

  it("points at a missing closing parenthesis, at the end of input", () => {
    const text = "sum(spend";
    const e = bad(text);
    expect(e.message).toMatch(/Expected "\)"/);
    expect(e.start).toBe(text.length);
    expect(bad("(sum(spend) + 1").message).toMatch(/Expected "\)"/);
  });

  it("points at a missing value", () => {
    const text = "sum(spend) where category =";
    expect(bad(text).message).toMatch(/Expected a value for category, found the end/);
    expect(bad(text).start).toBe(text.length);
  });

  it("points at an unterminated quote", () => {
    const text = 'sum(spend) where merchant ~ "cost';
    expect(bad(text).message).toMatch(/never closed/);
    expect(pointed(text)).toBe('"cost');
  });

  it("points at a stray character", () => {
    const text = "sum(spend) # by month";
    expect(pointed(text)).toBe("#");
  });

  it("points at an unexpected word after the expression", () => {
    const text = "sum(spend) bye category";
    expect(pointed(text)).toBe("bye");
    expect(bad(text).message).toMatch(/"by"/);
  });

  it("explains operator and field mismatches", () => {
    expect(bad("sum(spend) where amount ~ 5").message).toMatch(/amount compares numbers/);
    expect(bad("sum(spend) where amount = ten").message).toMatch(/amount needs a number/);
    expect(pointed("sum(spend) where amount = ten")).toBe("ten");
    expect(bad("sum(spend) where category ~ din").message).toMatch(/merchant only/);
    expect(bad("sum(spend) where category > din").message).toMatch(/cannot be compared/);
    expect(bad("sum(spend) where category = (a, b)").message).toMatch(/needs "in"/);
    expect(bad("sum(spend) where category in (a b)").message).toMatch(/Expected "," or "\)"/);
  });

  it("rejects bad aggregates", () => {
    expect(bad("sum(txns)").message).toMatch(/count\(txns\)/);
    expect(pointed("sum(txns)")).toBe("txns");
    expect(bad("sum()").message).toMatch(/Expected what to sum/);
    expect(bad("hello").message).toMatch(/Unknown name "hello"/);
    expect(bad("sum(spend) +").message).toMatch(/Expected a number or an aggregate/);
    expect(bad("42 by month").message).toMatch(/needs an aggregate/);
    expect(pointed("1 + 2")).toBe("1 + 2");
  });

  it("rejects bad grouping combinations", () => {
    expect(pointed("sum(spend) by month, week")).toBe("week");
    expect(pointed("sum(spend) by category, merchant, user")).toBe("user");
    expect(pointed("sum(spend) by category, category")).toBe("category");
    expect(bad("sum(spend) by month top 3").message).toMatch(/group by something other than time/);
    expect(pointed("sum(spend) by category rollup")).toBe("rollup");
    expect(bad("sum(spend) by category, merchant top 3 rollup").message).toMatch(/one non-time group/);
    expect(bad("sum(spend) by category by month").message).toMatch(/already used/);
    expect(bad("sum(spend) where user = b where category = d").message).toMatch(/already used/);
  });

  it("rejects bad top values", () => {
    expect(bad("sum(spend) by category top").message).toMatch(/whole number/);
    expect(bad("sum(spend) by category top 2.5").message).toMatch(/whole number/);
    expect(bad("sum(spend) by category top 0").message).toMatch(/between 1 and 100/);
    expect(pointed("sum(spend) by category top 500")).toBe("500");
  });

  it("rejects a keyword used as a bare value", () => {
    expect(bad("sum(spend) where merchant = and").message).toMatch(/keyword "and"/);
  });
});

describe("parseQuery: warnings from known names", () => {
  const vocab: Vocabulary = {
    categories: [
      { key: "restaurant", name: "Restaurant" },
      { key: "grocery", name: "Grocery" },
    ],
    users: ["Alex", "Sam"],
  };

  it("accepts keys, labels and uncategorized", () => {
    expect(ok("sum(spend) where category in (restaurant, Grocery, uncategorized)", vocab).warnings).toEqual([]);
  });

  it("warns, with a position and a suggestion, about an unknown category or user", () => {
    const text = "sum(spend) where category = Restarant and user = Alx";
    const { warnings } = ok(text, vocab);
    expect(warnings).toHaveLength(2);
    expect(text.slice(warnings[0]!.start, warnings[0]!.end)).toBe("Restarant");
    expect(warnings[0]!.message).toMatch(/"restaurant"/);
    expect(text.slice(warnings[1]!.start, warnings[1]!.end)).toBe("Alx");
    expect(warnings[1]!.message).toMatch(/"Alex"/);
  });

  it("does not warn without a vocabulary", () => {
    expect(ok("sum(spend) where category = nope").warnings).toEqual([]);
  });
});

describe("shape and default visualization", () => {
  const shape = (q: string) => shapeOf(ok(q).ast);
  it("picks a sensible default", () => {
    expect(defaultViz(shape("sum(spend)"))).toBe("stat");
    expect(defaultViz(shape("sum(spend) by month"))).toBe("line");
    expect(defaultViz(shape("sum(spend) by year"))).toBe("bar");
    expect(defaultViz(shape("sum(spend) by day"))).toBe("area");
    expect(defaultViz(shape("sum(spend) by category"))).toBe("bar");
    expect(defaultViz(shape("count(txns) by merchant top 10"))).toBe("toplist");
    expect(defaultViz(shape("sum(spend) by month, category"))).toBe("stacked");
    expect(defaultViz(shape("sum(spend) by category, merchant"))).toBe("table");
  });

  it("only offers visualizations that fit", () => {
    expect(allowedViz(shape("sum(spend)"))).toEqual(["stat", "table"]);
    expect(allowedViz(shape("sum(spend) by category"))).toContain("pie");
    expect(allowedViz(shape("sum(spend) by month, category"))).not.toContain("pie");
    expect(allowedViz(shape("sum(spend) by month, category"))).toContain("stacked");
  });

  it("describes the dimensions", () => {
    expect(shape("sum(spend) by month, category")).toEqual({ dimensions: 2, time: "month", keyed: ["category"], ranked: false });
  });
});

describe("suggest", () => {
  const vocab: Vocabulary = {
    categories: [
      { key: "restaurant", name: "Restaurant" },
      { key: "grocery", name: "Grocery" },
    ],
    users: ["Alex", "Sam Lee"],
  };
  const at = (text: string) => suggest(text, text.length, vocab).items.map((i) => i.label);

  it("offers aggregates at the start and after an operator", () => {
    expect(at("")).toEqual(expect.arrayContaining(["sum(", "avg(", "count(", "spend"]));
    expect(at("sum(spend) / ")).toContain("sum(");
    expect(at("su")).toEqual(["sum("]);
  });

  it("offers metrics inside an aggregate", () => {
    expect(at("sum(")).toEqual(["spend", "refunds", "txns"]);
    expect(at("count(t")).toEqual(["txns"]);
  });

  it("offers the continuation after an expression", () => {
    expect(at("sum(spend) ")).toEqual(expect.arrayContaining(["by", "where", "top"]));
    expect(at("sum(spend) by category ")).not.toContain("by");
    expect(at("sum(spend) by category top 5 ")).toEqual(["rollup"]);
  });

  it("offers groups after by and after a comma", () => {
    expect(at("sum(spend) by ")).toEqual(expect.arrayContaining(["category", "merchant", "month"]));
    expect(at("sum(spend) by month, ")).toContain("category");
    expect(at("sum(spend) by mo")).toEqual(["month"]);
  });

  it("offers fields, operators and values", () => {
    expect(at("sum(spend) where ")).toEqual(["category", "subcategory", "merchant", "user", "account", "amount"]);
    expect(at("sum(spend) where category ")).toEqual(["=", "!=", "in", "not in"]);
    expect(at("sum(spend) where amount ")).toContain(">");
    expect(at("sum(spend) where merchant ")).toContain("~");
    expect(at("sum(spend) where category = ")).toEqual(["restaurant", "grocery", "uncategorized"]);
    expect(at("sum(spend) where category = gr")).toEqual(["grocery"]);
    expect(at("sum(spend) where category in (restaurant, ")).toContain("grocery");
    expect(at("sum(spend where user = ")).toEqual(["Alex", "Sam Lee"]);
    expect(suggest("sum(spend) where user = ", 25, vocab).items[1]!.insert).toBe('"Sam Lee"');
    expect(at("sum(spend) where category = a and ")).toContain("merchant");
  });

  it("offers nothing inside a quoted name", () => {
    expect(at('sum(spend) where merchant ~ "cos')).toEqual([]);
  });

  it("applies a suggestion with the right spacing", () => {
    const text = "sum(spend) by mo";
    const set = suggest(text, text.length, vocab);
    expect(applySuggestion(text, set, set.items[0]!)).toEqual({ text: "sum(spend) by month ", caret: 20 });
    const t2 = "su";
    const s2 = suggest(t2, 2, vocab);
    expect(applySuggestion(t2, s2, s2.items[0]!).text).toBe("sum(");
    const t3 = "sum(spend)";
    const s3 = suggest(t3 + " ", t3.length + 1, vocab);
    const by = s3.items.find((i) => i.label === "by")!;
    expect(applySuggestion(t3 + " ", s3, by).text).toBe("sum(spend) by ");
  });

  it("completes in the middle of a query", () => {
    const text = "sum(spend) by mo where user = Alex";
    const set = suggest(text, "sum(spend) by mo".length, vocab);
    const next = applySuggestion(text, set, set.items[0]!);
    expect(next.text).toBe("sum(spend) by month where user = Alex");
  });
});

describe("helpers", () => {
  it("quotes names that are not a simple word", () => {
    expect(formatName("Dining")).toBe("Dining");
    expect(formatName("Online Shopping")).toBe('"Online Shopping"');
    expect(formatName("a\"b")).toBe('"a\\"b"');
    expect(formatName("in")).toBe('"in"');
  });

  it("finds near matches", () => {
    expect(closest("categry", ["category", "merchant"])).toEqual(["category"]);
    expect(closest("zzzzzz", ["category", "merchant"])).toEqual([]);
  });
});
