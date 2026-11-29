/**
 * "By user" mode for custom panels: the panel's own query gets an extra `by user` group (so one
 * request returns every user's figures), when the query has room for it. The result is then drawn
 * with one series per user, or as a per-user list for a single number.
 */
import { TIME_GROUPS, type QueryAst, type VizType } from "./lang";
import type { CustomQueryResult, CustomQueryRow } from "./format";
import { OTHER_KEY } from "../logic";
import type { SplitUser } from "../split";

export type SplitPlan =
  /** The query already groups by user: nothing to add, the series just take user colours. */
  | { kind: "already" }
  /** No group or a time bucket only: evaluate with `withUserGroup(ast)`. */
  | { kind: "implicit" }
  /** A single non-time group (with or without `top` / `rollup`): evaluate with `withUserGroup(ast)`
   * and `partition_by: "user"`, so the server limits and ranks within each user. Without it the
   * default row limit would apply across all (group, user) pairs and could drop a user's rows. */
  | { kind: "partitioned" }
  /** Not possible: show the combined result with this note. */
  | { kind: "impossible"; reason: string };

const isTime = (g: string) => (TIME_GROUPS as readonly string[]).includes(g);

/** Whether (and how) a query can be split by user. */
export function planSplit(ast: QueryAst): SplitPlan {
  const groups = ast.group_by ?? [];
  if (groups.includes("user")) return { kind: "already" };
  if (groups.length >= 2) {
    return { kind: "impossible", reason: "this query already groups by two things, so there is no room to split by user" };
  }
  if (groups.some((g) => !isTime(g))) return { kind: "partitioned" };
  // No group, or a time bucket only: the limit applies to the user series themselves, never
  // to the (period, user) pairs, so nothing is dropped.
  return { kind: "implicit" };
}

/** The query to run for a split plan: the user group added, and ranking per user when planned. */
export function splitQuery(ast: QueryAst, plan: SplitPlan): QueryAst {
  if (plan.kind === "implicit") return withUserGroup(ast);
  if (plan.kind === "partitioned") return { ...withUserGroup(ast), partition_by: "user" };
  return ast;
}

/** Whether a panel's result is drawn as lists / tables / figures with a height of their own (so the
 * grid can grow the panel to fit) rather than a chart that fills its box. */
export function isContentSized(viz: VizType, plan: SplitPlan | null): boolean {
  if (viz === "table" || viz === "toplist") return true;
  if (plan?.kind === "partitioned") return true;
  return plan?.kind === "implicit" && (viz === "stat" || viz === "pie");
}

/** The query with `user` added as its last group. */
export function withUserGroup(ast: QueryAst): QueryAst {
  return { ...ast, group_by: [...(ast.group_by ?? []), "user"] };
}

export interface UserCell {
  user: SplitUser;
  /** `null`: no figure (an average of nothing, a ratio over zero). */
  value: number | null;
}

/** One value per included user for a result grouped by `user` only (a split single number). A user
 * with no rows counts as 0 for amounts and counts, and has no figure for averages and ratios. */
export function valuesByUser(result: CustomQueryResult, users: readonly SplitUser[]): UserCell[] {
  const byId = new Map<string, number | null>();
  for (const row of result.rows) byId.set(row.keys[row.keys.length - 1] ?? "", row.value);
  const zeroFill = result.unit === "money" || result.unit === "count";
  return users.map((user) => {
    const key = String(user.id);
    return { user, value: byId.has(key) ? (byId.get(key) ?? null) : zeroFill ? 0 : null };
  });
}

export interface UserGroupRows {
  user: SplitUser;
  /** The user's rows, still carrying the first group's key and label. */
  rows: CustomQueryRow[];
}

/** The rows of a result whose last group is `user`, partitioned per included user (users with no
 * rows get an empty list) and ranked by value, largest first, a rolled-up "Other" last. */
export function rowsByUser(result: CustomQueryResult, users: readonly SplitUser[]): UserGroupRows[] {
  return users.map((user) => ({
    user,
    rows: result.rows
      .filter((r) => r.keys[r.keys.length - 1] === String(user.id))
      .sort(
        (a, b) =>
          Number(a.keys[0] === OTHER_KEY) - Number(b.keys[0] === OTHER_KEY) ||
          (b.value ?? -Infinity) - (a.value ?? -Infinity),
      ),
  }));
}

/** Previous-period values keyed by user id text, for per-user deltas. */
export function previousByUser(result: CustomQueryResult | undefined): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const row of result?.rows ?? []) out[row.keys[row.keys.length - 1] ?? ""] = row.value;
  return out;
}
