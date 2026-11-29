/**
 * What a custom panel stores in its layout item's `config`: the query text, how to draw it and a
 * few options, versioned so a later change can migrate old panels. The query is kept as the text a
 * person wrote (re-parsed on render) rather than as a parsed tree, so what they see in the editor
 * is exactly what they saved.
 */
import { COMPARISON_BASELINES, type ComparisonBaseline } from "../period-comparison";
import { VIZ_TYPES, type VizType } from "./lang";

export const CONFIG_VERSION = 1;
export const MAX_EXPR_LENGTH = 500;
export const MAX_TITLE_LENGTH = 80;

/** Fixed windows a panel can pin instead of following the dashboard's date range. */
export const PINNED_DAYS = [7, 30, 90, 180, 365] as const;

export interface CustomOptions {
  /** Ignore the dashboard's date range and use the last N days up to today. */
  pinnedDays: number | null;
  /** Number viz only: also show the change against the previous period. */
  compare: boolean;
  baseline: ComparisonBaseline;
}

export interface CustomConfig {
  v: typeof CONFIG_VERSION;
  title: string;
  expr: string;
  viz: VizType;
  options: CustomOptions;
}

export const DEFAULT_OPTIONS: CustomOptions = { pinnedDays: null, compare: false, baseline: "previous" };

export type ConfigResult = { ok: true; config: CustomConfig } | { ok: false; reason: string };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Read a stored `config`. Strict about what the panel needs (a string expression and a known
 * visualization) and forgiving about the rest (missing or odd options fall back to defaults), so
 * a half-damaged panel still opens in the editor instead of vanishing.
 */
export function parseCustomConfig(raw: unknown): ConfigResult {
  if (!isRecord(raw)) return { ok: false, reason: "This panel has no saved settings." };
  if (typeof raw.v === "number" && raw.v > CONFIG_VERSION) {
    return { ok: false, reason: "This panel was saved by a newer version of the app." };
  }
  if (typeof raw.expr !== "string" || raw.expr.trim() === "") {
    return { ok: false, reason: "This panel has no query." };
  }
  if (raw.expr.length > MAX_EXPR_LENGTH) return { ok: false, reason: "This panel's query is too long." };
  const viz = (VIZ_TYPES as readonly unknown[]).includes(raw.viz) ? (raw.viz as VizType) : null;
  if (viz === null) return { ok: false, reason: "This panel has an unknown visualization." };
  const o = isRecord(raw.options) ? raw.options : {};
  const pinned =
    typeof o.pinnedDays === "number" && (PINNED_DAYS as readonly number[]).includes(o.pinnedDays) ? o.pinnedDays : null;
  const baseline = (COMPARISON_BASELINES as readonly unknown[]).includes(o.baseline)
    ? (o.baseline as ComparisonBaseline)
    : DEFAULT_OPTIONS.baseline;
  return {
    ok: true,
    config: {
      v: CONFIG_VERSION,
      title: typeof raw.title === "string" ? raw.title.slice(0, MAX_TITLE_LENGTH) : "",
      expr: raw.expr,
      viz,
      options: { pinnedDays: pinned, compare: o.compare === true, baseline },
    },
  };
}

/** The title to show: the saved one, or the query text when none was given. */
export function panelTitle(config: Record<string, unknown> | undefined): string {
  if (config && typeof config.title === "string" && config.title.trim() !== "") return config.title.trim();
  if (config && typeof config.expr === "string" && config.expr.trim() !== "") return config.expr.trim().slice(0, 40);
  return "Custom panel";
}

export function toRecord(config: CustomConfig): Record<string, unknown> {
  return { ...config, options: { ...config.options } };
}

/** Grid size (columns, rows) a new panel of this visualization starts at. */
export function sizeForViz(viz: VizType): { w: number; h: number } {
  if (viz === "stat") return { w: 4, h: 4 };
  if (viz === "stacked") return { w: 12, h: 8 };
  return { w: 6, h: 6 };
}

export interface PanelTemplate {
  id: string;
  name: string;
  description: string;
  config: CustomConfig;
  /** Grid size (columns, rows) a freshly added panel gets. */
  size: { w: number; h: number };
}

function template(
  id: string,
  name: string,
  description: string,
  expr: string,
  viz: VizType,
  size: { w: number; h: number },
  options: Partial<CustomOptions> = {},
): PanelTemplate {
  return {
    id,
    name,
    description,
    size,
    config: { v: CONFIG_VERSION, title: name, expr, viz, options: { ...DEFAULT_OPTIONS, ...options } },
  };
}

export const TEMPLATES: readonly PanelTemplate[] = [
  template(
    "restaurant-share",
    "Restaurant share of spend",
    "Restaurant spending as a percentage of everything, against the previous period",
    "sum(spend where category = restaurant) / sum(spend) * 100",
    "stat",
    { w: 4, h: 4 },
    { compare: true },
  ),
  template("weekly-spend", "Weekly spend", "Total spend for each week", "sum(spend) by week", "bar", { w: 6, h: 6 }),
  template(
    "top-merchants-count",
    "Top 10 merchants by count",
    "The merchants you visit most often",
    "count(txns) by merchant top 10",
    "toplist",
    { w: 6, h: 7 },
  ),
  template(
    "avg-transaction",
    "Average transaction by month",
    "How big a typical purchase is, month by month",
    "avg(spend) by month",
    "line",
    { w: 6, h: 6 },
  ),
  template(
    "category-by-month",
    "Spend by category each month",
    "The six biggest categories, with the rest rolled into Other",
    "sum(spend) by month, category top 6 rollup",
    "stacked",
    { w: 12, h: 8 },
  ),
];

export const BLANK_CONFIG: CustomConfig = {
  v: CONFIG_VERSION,
  title: "",
  expr: "",
  viz: "stat",
  options: { ...DEFAULT_OPTIONS },
};
