import type { components } from "@/api/schema";

export type CustomQueryResult = components["schemas"]["CustomQueryResult"];
export type CustomQueryRow = components["schemas"]["CustomQueryRow"];
export type ResultUnit = CustomQueryResult["unit"];

const cache = new Map<string, Intl.NumberFormat>();
function nf(key: string, options: Intl.NumberFormatOptions): Intl.NumberFormat {
  let f = cache.get(key);
  if (!f) {
    f = new Intl.NumberFormat("en-US", options);
    cache.set(key, f);
  }
  return f;
}

/** A result value as text. Money arrives in minor units; `compact` drops the cents for axes. */
export function formatValue(unit: ResultUnit, value: number | null, currency: string, compact = false): string {
  if (value === null || !Number.isFinite(value)) return "—";
  switch (unit) {
    case "money":
      return nf(`m:${currency}:${compact}`, {
        style: "currency",
        currency,
        maximumFractionDigits: compact ? 0 : 2,
        minimumFractionDigits: compact ? 0 : 2,
      }).format(value / 100);
    case "count":
      return nf("c", { maximumFractionDigits: 0 }).format(value);
    case "percent":
      return `${nf("p", { maximumFractionDigits: 1 }).format(value)}%`;
    case "ratio":
      return nf("r", { maximumFractionDigits: 3 }).format(value);
    default:
      return nf("n", { maximumFractionDigits: 2 }).format(value);
  }
}

export const UNIT_NAMES: Record<ResultUnit, string> = {
  money: "amount",
  count: "count",
  percent: "percent",
  ratio: "ratio",
  number: "number",
};
