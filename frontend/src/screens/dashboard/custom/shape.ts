/** Reshapes a query result for the charts: one x axis, and one series per value of a second key. */
import { OTHER_KEY } from "../logic";
import type { CustomQueryResult } from "./format";

export interface Series {
  key: string;
  label: string;
}

export interface Pivot {
  /** x-axis categories in display order, with the raw key each came from. */
  xs: { key: string | null; label: string }[];
  series: Series[];
  /** One row per x: `{ x: label, [series key]: value }`. */
  data: Record<string, string | number | null>[];
  /** The group the series come from (two groups only); `undefined` for a single series. */
  seriesBy?: string;
}

const SINGLE = "value";

function keyOf(key: string | null | undefined): string {
  return key === null || key === undefined ? "∅" : key;
}

/**
 * One group -> one series. Two groups -> x is the time group when there is one (else the first
 * group) and the series are the other. Series come out ranked by total, "Other" last.
 */
export function pivot(result: CustomQueryResult): Pivot {
  const dims = result.group_by.length;
  if (dims === 0) return { xs: [], series: [{ key: SINGLE, label: "Value" }], data: [] };
  if (dims === 1) {
    const xs = result.rows.map((r) => ({ key: r.keys[0] ?? null, label: r.labels[0] ?? "" }));
    return {
      xs,
      series: [{ key: SINGLE, label: "Value" }],
      data: result.rows.map((r) => ({ x: r.labels[0] ?? "", [SINGLE]: r.value })),
    };
  }
  const timeIdx = result.group_by.findIndex((g) => ["day", "week", "month", "quarter", "year"].includes(g));
  const xIdx = timeIdx >= 0 ? timeIdx : 0;
  const sIdx = xIdx === 0 ? 1 : 0;
  const xs: Pivot["xs"] = [];
  const xSeen = new Set<string>();
  const totals = new Map<string, { label: string; total: number; other: boolean }>();
  const cells = new Map<string, number | null>();
  for (const row of result.rows) {
    const xk = keyOf(row.keys[xIdx]);
    if (!xSeen.has(xk)) {
      xSeen.add(xk);
      xs.push({ key: row.keys[xIdx] ?? null, label: row.labels[xIdx] ?? "" });
    }
    const sk = keyOf(row.keys[sIdx]);
    const entry = totals.get(sk) ?? { label: row.labels[sIdx] ?? "", total: 0, other: row.keys[sIdx] === OTHER_KEY };
    entry.total += row.value ?? 0;
    totals.set(sk, entry);
    cells.set(`${xk}\u0000${sk}`, row.value);
  }
  const ordered = [...totals.entries()].sort((a, b) =>
    a[1].other !== b[1].other ? (a[1].other ? 1 : -1) : b[1].total - a[1].total,
  );
  const series = ordered.map(([key, v]) => ({ key, label: v.label }));
  const data = xs.map((x) => {
    const row: Record<string, string | number | null> = { x: x.label };
    for (const s of series) row[s.key] = cells.get(`${keyOf(x.key)}\u0000${s.key}`) ?? null;
    return row;
  });
  return { xs, series, data, seriesBy: result.group_by[sIdx] };
}
