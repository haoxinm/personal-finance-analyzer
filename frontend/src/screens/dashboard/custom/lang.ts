/**
 * The custom-panel query language: a tokenizer and parser that turn what a person types into the
 * structured query the server runs (`POST /analytics/query`), with errors that point at the exact
 * characters at fault. Pure (no React, no network); `docs/DASHBOARD.md` is the user-facing reference.
 *
 *     query  := expr clause*
 *     clause := "by" group ("," group)*  |  "where" cond ("and" cond)*  |  "top" N ["rollup"]
 *     expr   := term (("+" | "-") term)*          term := factor (("*" | "/") factor)*
 *     factor := NUMBER | "(" expr ")" | "-" factor | agg | metric
 *     agg    := ("sum" | "avg" | "count") "(" metric ["where" cond ("and" cond)*] ")"
 *     cond   := field op value
 *     op     := "=" | "!=" | "~" | "!~" | ">" | ">=" | "<" | "<=" | "in" | "not in"
 *     value  := word | "quoted text" | number | "(" value ("," value)* ")"
 *
 * Keywords and names are case-insensitive. The server re-validates everything, so this parser is a
 * convenience for good messages, not a security boundary.
 */
import type { components } from "@/api/schema";

export type QueryAst = components["schemas"]["CustomQueryBody"];
export type QueryNode = components["schemas"]["CustomQueryBody"]["expr"];
export type QueryCond = components["schemas"]["QueryCond"];

export const FUNCTIONS = ["sum", "avg", "count"] as const;
export const METRICS = ["spend", "refunds", "txns"] as const;
export const FIELDS = ["category", "subcategory", "merchant", "user", "account", "amount"] as const;
export const TIME_GROUPS = ["day", "week", "month", "quarter", "year"] as const;
export const GROUPS = ["category", "subcategory", "merchant", "user", "account", ...TIME_GROUPS] as const;
export type GroupName = (typeof GROUPS)[number];
export const MAX_TOP = 100;

const FN_ALIASES: Record<string, (typeof FUNCTIONS)[number]> = { average: "avg", mean: "avg", total: "sum" };
const METRIC_ALIASES: Record<string, (typeof METRICS)[number]> = {
  spending: "spend",
  refund: "refunds",
  txn: "txns",
  transactions: "txns",
  transaction: "txns",
};
const GROUP_ALIASES: Record<string, GroupName> = {
  categories: "category",
  subcategories: "subcategory",
  merchants: "merchant",
  users: "user",
  accounts: "account",
  days: "day",
  weeks: "week",
  months: "month",
  quarters: "quarter",
  years: "year",
  daily: "day",
  weekly: "week",
  monthly: "month",
  quarterly: "quarter",
  yearly: "year",
};
const KEYWORDS = new Set(["by", "where", "and", "in", "not", "top", "rollup"]);
const CLAUSES = ["by", "where", "top", "rollup"];

export interface ParseError {
  message: string;
  /** Character offsets into the source: `[start, end)`. `end > start` unless at the end of input. */
  start: number;
  end: number;
}

export type ParseWarning = ParseError;

export type ParseResult = { ok: true; ast: QueryAst; warnings: ParseWarning[] } | { ok: false; error: ParseError };

/** Names the editor knows about, to warn about a misspelt category or person before running. */
export interface Vocabulary {
  categories: readonly { key: string; name: string }[];
  users: readonly string[];
}

// --- Tokens ------------------------------------------------------------------------------------

type TokenKind = "num" | "word" | "str" | "op" | "lparen" | "rparen" | "comma" | "eof";

interface Token {
  kind: TokenKind;
  text: string;
  start: number;
  end: number;
  /** Number value, or the unescaped contents of a quoted string. */
  value?: number | string;
}

class SyntaxProblem extends Error {
  constructor(
    message: string,
    readonly start: number,
    readonly end: number,
  ) {
    super(message);
  }
}

const WORD_START = /[\p{L}\p{N}_]/u;
const WORD_PART = /[\p{L}\p{N}_.&/'’-]/u;
const NUMBER = /^\d+(\.\d+)?$/;

/** Splits `text` into tokens. Throws `SyntaxProblem` for a character or an unterminated string. */
function tokenize(text: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (/\s/.test(c)) {
      i += 1;
      continue;
    }
    const start = i;
    if (c === '"' || c === "'") {
      let value = "";
      i += 1;
      let closed = false;
      while (i < text.length) {
        const d = text[i]!;
        if (d === "\\" && i + 1 < text.length) {
          value += text[i + 1];
          i += 2;
          continue;
        }
        if (d === c) {
          closed = true;
          i += 1;
          break;
        }
        value += d;
        i += 1;
      }
      if (!closed) throw new SyntaxProblem(`This quote is never closed; add a closing ${c}`, start, text.length);
      out.push({ kind: "str", text: text.slice(start, i), start, end: i, value });
      continue;
    }
    if (c === "(") {
      out.push({ kind: "lparen", text: c, start, end: ++i });
      continue;
    }
    if (c === ")") {
      out.push({ kind: "rparen", text: c, start, end: ++i });
      continue;
    }
    if (c === ",") {
      out.push({ kind: "comma", text: c, start, end: ++i });
      continue;
    }
    const two = text.slice(i, i + 2);
    if (["!=", ">=", "<=", "!~", "==", "<>"].includes(two)) {
      i += 2;
      out.push({ kind: "op", text: two === "==" ? "=" : two === "<>" ? "!=" : two, start, end: i });
      continue;
    }
    if ("=~<>+-*/".includes(c)) {
      out.push({ kind: "op", text: c, start, end: ++i });
      continue;
    }
    if (c === "$" || /\d/.test(c)) {
      // A number, optionally with a leading currency sign; digits followed by letters are a word
      // ("7eleven"). `-` never continues a word that starts with a digit ("100-sum(spend)").
      let j = c === "$" ? i + 1 : i;
      const digitsStart = j;
      while (j < text.length && /[\d.]/.test(text[j]!)) j += 1;
      if (j === digitsStart) throw new SyntaxProblem("A $ must be followed by a number", start, start + 1);
      if (c !== "$" && j < text.length && /[\p{L}_]/u.test(text[j]!)) {
        while (j < text.length && /[\p{L}\p{N}_.&/'’]/u.test(text[j]!)) j += 1;
        out.push({ kind: "word", text: text.slice(i, j), start, end: j });
        i = j;
        continue;
      }
      const raw = text.slice(digitsStart, j);
      if (!NUMBER.test(raw)) throw new SyntaxProblem(`"${raw}" is not a valid number`, start, j);
      out.push({ kind: "num", text: text.slice(i, j), start, end: j, value: Number(raw) });
      i = j;
      continue;
    }
    if (WORD_START.test(c)) {
      let j = i + 1;
      while (j < text.length && WORD_PART.test(text[j]!)) j += 1;
      // A trailing separator belongs to the next token ("Dining." / "a-").
      while (j > i + 1 && /[.\-/&'’]/.test(text[j - 1]!)) j -= 1;
      out.push({ kind: "word", text: text.slice(i, j), start, end: j });
      i = j;
      continue;
    }
    throw new SyntaxProblem(`Unexpected character "${c}"`, start, start + 1);
  }
  out.push({ kind: "eof", text: "", start: text.length, end: text.length });
  return out;
}

// --- Did-you-mean ------------------------------------------------------------------------------

function distance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    let diagonal = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const above = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return prev[b.length]!;
}

/** The candidates closest to `word` (case-insensitive), best first; empty when none is close. */
export function closest(word: string, candidates: readonly string[], max = 3): string[] {
  const w = word.toLowerCase();
  return candidates
    .map((c) => ({ c, d: Math.min(distance(w, c.toLowerCase()), c.toLowerCase().startsWith(w) ? 0 : 99) }))
    .filter(({ c, d }) => d <= Math.max(2, Math.floor(c.length / 3)))
    .sort((a, b) => a.d - b.d)
    .slice(0, max)
    .map(({ c }) => c);
}

function hint(word: string, candidates: readonly string[], fallbackLabel: string): string {
  const near = closest(word, candidates);
  if (near.length > 0) return ` Did you mean ${near.map((n) => `"${n}"`).join(" or ")}?`;
  return ` ${fallbackLabel}: ${candidates.join(", ")}.`;
}

// --- Parser ------------------------------------------------------------------------------------

function hasAggregate(node: QueryNode): boolean {
  return node.type === "agg" || (node.type === "bin" && (hasAggregate(node.left) || hasAggregate(node.right)));
}

class Parser {
  private pos = 0;
  readonly warnings: ParseWarning[] = [];

  constructor(
    private readonly tokens: Token[],
    private readonly vocab?: Vocabulary,
  ) {}

  private get tok(): Token {
    return this.tokens[this.pos]!;
  }
  /** Current token kind, re-read on every call so TS does not keep a stale narrowed literal across `next()`. */
  private kind(): TokenKind {
    return this.tokens[this.pos]!.kind;
  }
  private next(): Token {
    const t = this.tokens[this.pos]!;
    if (t.kind !== "eof") this.pos += 1;
    return t;
  }
  private isWord(word: string, offset = 0): boolean {
    const t = this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)]!;
    return t.kind === "word" && t.text.toLowerCase() === word;
  }
  private isOp(text: string): boolean {
    return this.tok.kind === "op" && this.tok.text === text;
  }
  private describe(t: Token): string {
    return t.kind === "eof" ? "the end of the query" : `"${t.text}"`;
  }
  private fail(message: string, t: Token = this.tok): never {
    throw new SyntaxProblem(message, t.start, Math.max(t.end, t.start));
  }

  parseQuery(): QueryAst {
    if (this.tok.kind === "eof") this.fail("Type a query, for example: sum(spend) by category");
    const first = this.tok;
    const expr = this.parseExpr();
    if (!hasAggregate(expr)) {
      throw new SyntaxProblem(
        "This needs an aggregate such as sum(spend) or count(txns); a number on its own has nothing to measure",
        first.start,
        this.tokens[Math.max(this.pos - 1, 0)]!.end,
      );
    }
    const groupBy: GroupName[] = [];
    const ast: QueryAst = { expr, group_by: groupBy, where: [], top: null, rollup: false };
    let seenBy = false;
    let seenWhere = false;
    let seenTop = false;
    const groupTokens: Token[] = [];
    let topToken: Token | null = null;
    let rollupToken: Token | null = null;
    while (this.kind() !== "eof") {
      const t = this.tok;
      const word = t.kind === "word" ? t.text.toLowerCase() : "";
      if (word === "by") {
        if (seenBy) this.fail('"by" is already used once; list several groups after it: by category, month');
        seenBy = true;
        this.next();
        do {
          const g = this.tok;
          if (g.kind !== "word") this.fail(`Expected something to group by (${GROUPS.join(", ")}), found ${this.describe(g)}`);
          const name = g.text.toLowerCase();
          const group = (GROUPS as readonly string[]).includes(name) ? (name as GroupName) : GROUP_ALIASES[name];
          if (!group) this.fail(`Unknown group "${g.text}".${hint(g.text, GROUPS, "Group by")}`);
          this.next();
          groupBy.push(group);
          groupTokens.push(g);
        } while (this.kind() === "comma" && this.next());
      } else if (word === "where") {
        if (seenWhere) this.fail('"where" is already used once; join filters with "and"');
        seenWhere = true;
        this.next();
        ast.where = this.parseConds();
      } else if (word === "top") {
        if (seenTop) this.fail('"top" is already used once');
        seenTop = true;
        topToken = this.next();
        const n = this.tok;
        if (n.kind !== "num" || !Number.isInteger(n.value)) this.fail("Expected a whole number after top, for example: top 10");
        const count = n.value as number;
        if (count < 1 || count > MAX_TOP) this.fail(`top must be between 1 and ${MAX_TOP}`, n);
        this.next();
        ast.top = count;
        if (this.isWord("rollup")) {
          rollupToken = this.next();
          ast.rollup = true;
        }
      } else if (word === "rollup") {
        rollupToken = this.next();
        ast.rollup = true;
      } else {
        this.fail(`Unexpected ${this.describe(t)}; expected ${CLAUSES.slice(0, 3).join(", ")} or an operator.${hint(t.text, CLAUSES, "Try")}`);
      }
    }
    this.checkGroups(ast, groupBy, groupTokens, topToken, rollupToken);
    return ast;
  }

  private checkGroups(ast: QueryAst, groupBy: GroupName[], groupTokens: Token[], topToken: Token | null, rollupToken: Token | null) {
    const isTime = (g: GroupName) => (TIME_GROUPS as readonly string[]).includes(g);
    if (groupBy.length > 2) this.fail("Group by at most two things, for example: by category, month", groupTokens[2]);
    const dup = groupBy.findIndex((g, i) => groupBy.indexOf(g) !== i);
    if (dup >= 0) this.fail(`"${groupBy[dup]}" appears twice in the group list`, groupTokens[dup]);
    const times = groupTokens.filter((_, i) => isTime(groupBy[i]!));
    if (times.length > 1) this.fail("Use only one time bucket (day, week, month, quarter or year)", times[1]);
    const nonTime = groupBy.filter((g) => !isTime(g));
    if (topToken && nonTime.length === 0) {
      this.fail("top ranks groups, so group by something other than time first, e.g. by merchant top 10", topToken);
    }
    if (rollupToken) {
      if (ast.top === null) this.fail("rollup needs top, for example: top 5 rollup", rollupToken);
      if (nonTime.length === 2) this.fail("rollup works with one non-time group", rollupToken);
    }
  }

  // expr := term (("+"|"-") term)*
  private parseExpr(): QueryNode {
    let left = this.parseTerm();
    while (this.isOp("+") || this.isOp("-")) {
      const op = this.next().text as "+" | "-";
      left = { type: "bin", op, left, right: this.parseTerm() };
    }
    return left;
  }

  private parseTerm(): QueryNode {
    let left = this.parseFactor();
    while (this.isOp("*") || this.isOp("/")) {
      const op = this.next().text as "*" | "/";
      left = { type: "bin", op, left, right: this.parseFactor() };
    }
    return left;
  }

  private parseFactor(): QueryNode {
    const t = this.tok;
    if (t.kind === "num") {
      this.next();
      return { type: "num", value: t.value as number };
    }
    if (this.isOp("-")) {
      this.next();
      const operand = this.parseFactor();
      return operand.type === "num"
        ? { type: "num", value: -operand.value }
        : { type: "bin", op: "*", left: { type: "num", value: -1 }, right: operand };
    }
    if (t.kind === "lparen") {
      this.next();
      const inner = this.parseExpr();
      if (this.tok.kind !== "rparen") this.fail(`Expected ")" to close the "(" at position ${t.start + 1}, found ${this.describe(this.tok)}`);
      this.next();
      return inner;
    }
    if (t.kind === "word") return this.parseAggregate();
    return this.fail(`Expected a number or an aggregate such as sum(spend), found ${this.describe(t)}`);
  }

  private metricOf(t: Token): (typeof METRICS)[number] | null {
    const name = t.text.toLowerCase();
    return (METRICS as readonly string[]).includes(name) ? (name as (typeof METRICS)[number]) : (METRIC_ALIASES[name] ?? null);
  }

  private parseAggregate(): QueryNode {
    const t = this.next();
    const name = t.text.toLowerCase();
    // A bare metric is shorthand: `spend` is sum(spend), `txns` is count(txns).
    if (this.tok.kind !== "lparen") {
      const metric = this.metricOf(t);
      if (metric) return { type: "agg", fn: metric === "txns" ? "count" : "sum", metric, where: [] };
      return this.fail(
        `Unknown name "${t.text}". Use an aggregate such as sum(spend).${hint(t.text, [...FUNCTIONS, ...METRICS], "Try")}`,
        t,
      );
    }
    const fn = (FUNCTIONS as readonly string[]).includes(name) ? (name as (typeof FUNCTIONS)[number]) : FN_ALIASES[name];
    if (!fn) this.fail(`Unknown function "${t.text}".${hint(t.text, FUNCTIONS, "Use one of")}`, t);
    const open = this.next();
    const m = this.tok;
    if (m.kind !== "word") this.fail(`Expected what to ${fn} (${METRICS.join(", ")}), found ${this.describe(m)}`);
    const metric = this.metricOf(m);
    if (!metric) this.fail(`Unknown metric "${m.text}".${hint(m.text, METRICS, "Use one of")}`);
    this.next();
    if (metric === "txns" && fn !== "count") this.fail("Transactions can only be counted: count(txns)", m);
    let where: QueryCond[] = [];
    if (this.isWord("where")) {
      this.next();
      where = this.parseConds();
    }
    if (this.kind() !== "rparen") {
      this.fail(`Expected ")" to close the "(" at position ${open.start + 1}, found ${this.describe(this.tok)}`);
    }
    this.next();
    return { type: "agg", fn, metric, where };
  }

  private parseConds(): QueryCond[] {
    const conds = [this.parseCond()];
    while (this.isWord("and")) {
      this.next();
      conds.push(this.parseCond());
    }
    return conds;
  }

  private parseCond(): QueryCond {
    const f = this.tok;
    if (f.kind !== "word" || KEYWORDS.has(f.text.toLowerCase())) {
      this.fail(`Expected a field to filter on (${FIELDS.join(", ")}), found ${this.describe(f)}`);
    }
    const field = f.text.toLowerCase() as QueryCond["field"];
    if (!(FIELDS as readonly string[]).includes(field)) this.fail(`Unknown field "${f.text}".${hint(f.text, FIELDS, "Filter on")}`);
    this.next();

    let op: QueryCond["op"];
    const o = this.tok;
    if (o.kind === "op") {
      const table: Record<string, QueryCond["op"]> = {
        "=": "eq",
        "!=": "ne",
        "~": "contains",
        "!~": "not_contains",
        ">": "gt",
        ">=": "gte",
        "<": "lt",
        "<=": "lte",
      };
      const mapped = table[o.text];
      if (!mapped) this.fail(`"${o.text}" is not a comparison; use =, !=, ~, >, <, in`, o);
      op = mapped;
      this.next();
    } else if (this.isWord("in")) {
      op = "in";
      this.next();
    } else if (this.isWord("not") && this.isWord("in", 1)) {
      op = "not_in";
      this.next();
      this.next();
    } else {
      this.fail(`Expected a comparison after "${f.text}" such as =, !=, ~, in, found ${this.describe(o)}`);
    }

    if (field === "amount") {
      if (op !== "gt" && op !== "gte" && op !== "lt" && op !== "lte" && op !== "eq" && op !== "ne") {
        this.fail('amount compares numbers: use >, >=, <, <=, = or !=', o);
      }
    } else if (op === "gt" || op === "gte" || op === "lt" || op === "lte") {
      this.fail(`${field} cannot be compared with ${o.text}; use = or in${field === "merchant" ? " or ~" : ""}`, o);
    } else if ((op === "contains" || op === "not_contains") && field !== "merchant") {
      this.fail(`~ matches text and works on merchant only; use = or in for ${field}`, o);
    }

    const listy = op === "in" || op === "not_in";
    const values: (string | number)[] = [];
    if (this.tok.kind === "lparen" && listy) {
      this.next();
      for (;;) {
        values.push(this.parseValue(field));
        if (this.kind() === "comma") {
          this.next();
          continue;
        }
        break;
      }
      if (this.kind() !== "rparen") this.fail(`Expected "," or ")" in the list, found ${this.describe(this.tok)}`);
      this.next();
    } else {
      if (this.kind() === "lparen") this.fail(`A list needs "in": ${field} in (a, b)`);
      values.push(this.parseValue(field));
    }
    return { field, op, values };
  }

  private parseValue(field: QueryCond["field"]): string | number {
    const t = this.tok;
    if (t.kind === "eof" || t.kind === "rparen" || t.kind === "comma" || t.kind === "op" || t.kind === "lparen") {
      this.fail(`Expected a value for ${field}, found ${this.describe(t)}`);
    }
    if (t.kind === "word" && KEYWORDS.has(t.text.toLowerCase()) && t.kind === "word") {
      this.fail(`Expected a value for ${field}, found the keyword "${t.text}" (put it in quotes to use it as a name)`);
    }
    this.next();
    if (field === "amount") {
      if (t.kind !== "num") this.fail(`amount needs a number such as 50 or 12.50, found ${this.describe(t)}`, t);
      return t.value as number;
    }
    const text = t.kind === "str" ? (t.value as string) : t.kind === "num" ? t.text.replace(/^\$/, "") : t.text;
    if (text.trim() === "") this.fail(`Expected a value for ${field}, found an empty string`, t);
    this.checkName(field, text, t);
    return text;
  }

  /** Soft check against known names; the server stays the judge. */
  private checkName(field: string, name: string, t: Token) {
    const v = this.vocab;
    if (!v) return;
    const lower = name.trim().toLowerCase();
    if (field === "category" && lower !== "uncategorized" && v.categories.length > 0) {
      const known = v.categories.some((c) => c.key.toLowerCase() === lower || c.name.toLowerCase() === lower);
      if (!known) {
        this.warnings.push({
          message: `No category called "${name}".${hint(name, v.categories.map((c) => c.key), "Categories")}`,
          start: t.start,
          end: t.end,
        });
      }
    }
    if (field === "user" && v.users.length > 0 && !v.users.some((u) => u.toLowerCase() === lower)) {
      this.warnings.push({
        message: `No user called "${name}".${hint(name, v.users, "Users")}`,
        start: t.start,
        end: t.end,
      });
    }
  }
}

/** Parse `text`. Never throws: a problem is returned as `{ ok: false, error }` with its position. */
export function parseQuery(text: string, vocab?: Vocabulary): ParseResult {
  try {
    const parser = new Parser(tokenize(text), vocab);
    const ast = parser.parseQuery();
    return { ok: true, ast, warnings: parser.warnings };
  } catch (err) {
    if (err instanceof SyntaxProblem) return { ok: false, error: { message: err.message, start: err.start, end: err.end } };
    throw err;
  }
}

// --- Shape & defaults --------------------------------------------------------------------------

export const VIZ_TYPES = ["stat", "bar", "line", "area", "stacked", "pie", "table", "toplist"] as const;
export type VizType = (typeof VIZ_TYPES)[number];

export const VIZ_LABELS: Record<VizType, string> = {
  stat: "Number",
  bar: "Bars",
  line: "Lines",
  area: "Area",
  stacked: "Stacked bars",
  pie: "Pie",
  table: "Table",
  toplist: "Top list",
};

export interface QueryShape {
  /** 0 = a single number, 1 or 2 = grouped. */
  dimensions: 0 | 1 | 2;
  time: (typeof TIME_GROUPS)[number] | null;
  /** The non-time groups, in order. */
  keyed: GroupName[];
  ranked: boolean;
}

export function shapeOf(ast: QueryAst): QueryShape {
  const groupBy = ast.group_by ?? [];
  const time = groupBy.find((g) => (TIME_GROUPS as readonly string[]).includes(g)) as QueryShape["time"] | undefined;
  return {
    dimensions: groupBy.length as 0 | 1 | 2,
    time: time ?? null,
    keyed: groupBy.filter((g) => !(TIME_GROUPS as readonly string[]).includes(g)),
    ranked: ast.top !== null,
  };
}

/** The visualizations that make sense for a query's shape. */
export function allowedViz(shape: QueryShape): VizType[] {
  if (shape.dimensions === 0) return ["stat", "table"];
  if (shape.dimensions === 1) return ["bar", "line", "area", "pie", "table", "toplist"];
  return shape.time ? ["stacked", "line", "area", "bar", "table"] : ["table", "stacked", "bar"];
}

/** A sensible first choice for a query's shape. */
export function defaultViz(shape: QueryShape): VizType {
  if (shape.dimensions === 0) return "stat";
  if (shape.dimensions === 2) return shape.time ? "stacked" : "table";
  if (shape.time) return shape.time === "quarter" || shape.time === "year" ? "bar" : shape.time === "day" ? "area" : "line";
  return shape.ranked ? "toplist" : "bar";
}

// --- Autocomplete ------------------------------------------------------------------------------

export interface Suggestion {
  /** Text shown in the list. */
  label: string;
  /** Text that replaces the word being typed. */
  insert: string;
  detail?: string;
}

export interface SuggestionSet {
  /** The span of the word being completed (empty when the caret follows a space). */
  from: number;
  to: number;
  items: Suggestion[];
}

const FIELD_HELP: Record<string, string> = {
  category: "a category name",
  subcategory: "a subcategory",
  merchant: "merchant text; ~ matches part of a name",
  user: "a person",
  account: "an account name",
  amount: "a transaction amount",
};
const GROUP_HELP: Record<string, string> = {
  category: "by category",
  subcategory: "by subcategory",
  merchant: "by merchant",
  user: "by person",
  account: "by account",
  day: "one value per day",
  week: "one value per week",
  month: "one value per month",
  quarter: "one value per quarter",
  year: "one value per year",
};

/** A name as the language wants it written: bare when it is one simple word, otherwise quoted. */
export function formatName(name: string): string {
  return /^[\p{L}_][\p{L}\p{N}_]*$/u.test(name) && !KEYWORDS.has(name.toLowerCase())
    ? name
    : `"${name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Tolerant tokenizer for completion: stops at the first thing it cannot read. */
function looseTokens(text: string): Token[] {
  for (let end = text.length; end > 0; end -= 1) {
    try {
      return tokenize(text.slice(0, end)).filter((t) => t.kind !== "eof");
    } catch {
      /* shorten and retry */
    }
  }
  return [];
}

/**
 * What could come next at `caret`. Context is read from the few tokens before the word being typed:
 * after `by` the groups, after `where`/`and` the fields, after a field its operators, after an
 * operator the known names for that field, and so on.
 */
export function suggest(text: string, caret: number, vocab?: Vocabulary): SuggestionSet {
  const head = text.slice(0, caret);
  const partialMatch = /[\p{L}\p{N}_]+$/u.exec(head);
  const partial = partialMatch ? partialMatch[0] : "";
  const from = caret - partial.length;
  const before = looseTokens(head.slice(0, from));
  const last = before[before.length - 1];
  const lastWord = last?.kind === "word" ? last.text.toLowerCase() : "";
  const prev = before[before.length - 2];
  const prevWord = prev?.kind === "word" ? prev.text.toLowerCase() : "";

  // A quote left open means a name is being typed: nothing to complete.
  if ((head.match(/"/g)?.length ?? 0) % 2 === 1) return { from, to: caret, items: [] };

  const items: Suggestion[] = [];
  const add = (label: string, insert = label, detail?: string) => items.push({ label, insert, detail });

  // Which clause are we in?
  let clause: "expr" | "by" | "where" | "top" = "expr";
  let depth = 0;
  for (const t of before) {
    if (t.kind === "lparen") depth += 1;
    else if (t.kind === "rparen") depth -= 1;
    else if (t.kind === "word" && depth === 0) {
      const w = t.text.toLowerCase();
      if (w === "by" || w === "where" || w === "top") clause = w;
    }
  }
  const inAgg = depth > 0;

  const operatorSet = (field: string): string[] =>
    field === "amount" ? [">", ">=", "<", "<=", "=", "!="] : field === "merchant" ? ["~", "!~", "=", "!=", "in"] : ["=", "!=", "in", "not in"];

  type Want = "start" | "metric" | "groups" | "fields" | "ops" | "values" | "after" | "rollup" | "none";
  let want: Want = "after";
  let valueField = "";
  /** The field of the `in (` list the caret is inside, if any. */
  const listField = (): string | null => {
    for (let i = before.length - 1; i >= 0; i -= 1) {
      const t = before[i]!;
      if (t.kind === "rparen") return null;
      if (t.kind === "lparen") {
        const w = before[i - 1];
        if (w?.kind === "word" && w.text.toLowerCase() === "in") {
          const f = before[i - 2];
          return f?.kind === "word" && f.text.toLowerCase() === "not"
            ? (before[i - 3]?.text.toLowerCase() ?? "")
            : (f?.text.toLowerCase() ?? "");
        }
        return null;
      }
    }
    return null;
  };
  const isFn = (w: string) => (FUNCTIONS as readonly string[]).includes(w) || w in FN_ALIASES;
  const isMetric = (w: string) => (METRICS as readonly string[]).includes(w) || w in METRIC_ALIASES;
  const isArith = last?.kind === "op" && "+-*/".includes(last.text);

  if (!last || isArith) {
    want = "start";
  } else if (last.kind === "lparen") {
    want = prevWord === "in" ? "values" : isFn(prevWord) ? "metric" : "start";
    if (want === "values") valueField = listField() ?? "";
  } else if (last.kind === "comma") {
    const field = listField();
    if (field !== null) {
      want = "values";
      valueField = field;
    } else {
      want = clause === "by" ? "groups" : "none";
    }
  } else if (lastWord === "by") {
    want = "groups";
  } else if (lastWord === "where" || lastWord === "and") {
    want = "fields";
  } else if (last.kind === "op") {
    want = "values";
    valueField = prevWord;
  } else if ((FIELDS as readonly string[]).includes(lastWord) && (prevWord === "where" || prevWord === "and")) {
    want = "ops";
    valueField = lastWord;
  } else if (lastWord === "not") {
    want = "none";
    add("in");
  } else if (last.kind === "num" && prevWord === "top") {
    want = "rollup";
  } else if (isMetric(lastWord) && inAgg) {
    want = "none";
    add("where", "where", "filter inside the aggregate");
  } else if (lastWord === "in" || lastWord === "top") {
    want = "none";
  }

  switch (want) {
    case "start":
      add("sum(", "sum(", "total of a metric");
      add("avg(", "avg(", "average per transaction");
      add("count(", "count(", "number of transactions");
      add("spend", "spend", "same as sum(spend)");
      break;
    case "metric":
      for (const m of METRICS) add(m, m, m === "spend" ? "purchases, fees, interest (net of refunds)" : m === "refunds" ? "money returned" : "transactions");
      break;
    case "groups":
      for (const g of GROUPS) add(g, g, GROUP_HELP[g]);
      break;
    case "fields":
      for (const f of FIELDS) add(f, f, FIELD_HELP[f]);
      break;
    case "ops":
      for (const o of operatorSet(valueField)) add(o, o);
      break;
    case "values":
      if (valueField === "category") {
        for (const c of vocab?.categories ?? []) add(c.key, formatName(c.key), c.name);
        add("uncategorized", "uncategorized", "transactions with no category");
      } else if (valueField === "user") {
        for (const u of vocab?.users ?? []) add(u, formatName(u));
      }
      break;
    case "rollup":
      add("rollup", "rollup", "merge the rest into Other");
      break;
    case "after":
      if (clause === "expr" || inAgg) {
        for (const op of ["+", "-", "*", "/"]) add(op, ` ${op} `, "arithmetic");
      }
      if (!inAgg) {
        add("by", "by", "group the result");
        add("where", "where", "filter everything");
        add("top", "top", "keep the N biggest groups");
      }
      break;
    case "none":
      break;
  }

  const needle = partial.toLowerCase();
  const matches = needle
    ? items.filter((i) => i.label.toLowerCase().startsWith(needle) && i.label.toLowerCase() !== needle)
    : items;
  // Do not offer a clause keyword again once it is in use.
  const used = new Set(before.filter((t) => t.kind === "word").map((t) => t.text.toLowerCase()));
  const filtered = matches.filter((i) => !((i.label === "by" || i.label === "top") && used.has(i.label)));
  return { from, to: caret, items: filtered.slice(0, 12) };
}

/** Apply a suggestion to `text`, returning the new text and caret. A space is added where the
 * language needs one (before a word that follows a word or `)`, after a completed word). */
export function applySuggestion(text: string, set: SuggestionSet, item: Suggestion): { text: string; caret: number } {
  const before = text.slice(0, set.from);
  const after = text.slice(set.to);
  const lead = /[\p{L}\p{N}_")]$/u.test(before) && /^[\p{L}\p{N}_"]/u.test(item.insert) ? " " : "";
  const tail = item.insert.endsWith("(") || item.insert.endsWith(" ") || /^[\s,)]/.test(after) ? "" : " ";
  const inserted = lead + item.insert + tail;
  return { text: before + inserted + after, caret: before.length + inserted.length };
}
