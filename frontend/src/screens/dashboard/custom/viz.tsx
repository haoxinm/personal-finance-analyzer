import * as React from "react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

import { EmptyState } from "@/components/primitives/states";
import {
  CHART_AXIS_PROPS,
  CHART_GRID_PROPS,
  CHART_LEGEND_STYLE,
  CHART_LINE_CURSOR,
  CHART_TOOLTIP_PROPS,
} from "@/lib/chart-theme";
import { cn } from "@/utils";

import { CHART_OUTFLOW, colorByIndex, colorMapForKeys, stableColorMap } from "../chart-colors";
import { formatValue, type CustomQueryResult, type ResultUnit } from "./format";
import type { VizType } from "./lang";
import { pivot, type Series } from "./shape";
import type { SplitUser } from "../split";
import { useContainerWidth } from "../layout/use-container-width";
import { isDenseSplitSeries, maxTicksForWidth, splitSeriesKind, xTickInterval } from "../split";
import { PiesByUser, StatByUser, ToplistsByUser } from "./viz-split";
import { userChartColor } from "@/components/primitives/user-colors";

export interface Comparison {
  value: number | null;
  /** e.g. "Oct 1–31". */
  label: string;
  /** "By user" mode: the previous figure per user, keyed by user id. */
  values?: Record<string, number | null>;
}

export interface VizProps {
  result: CustomQueryResult;
  viz: VizType;
  currency: string;
  comparison?: Comparison;
  /** Taxonomy order of category keys, so a category keeps the colour it has in the other charts. */
  categoryOrder?: readonly string[];
  /** "By user" mode: the result was grouped by an extra, last `user` group (see `planSplit`); these
   * are the users to show, drawn as one series / list / pie per user. */
  splitUsers?: readonly SplitUser[];
  /** The groups were limited and ranked within each user (`partition_by: "user"`, a single non-time group), so
   * each user has their own ranking and a shared axis would mix different groups: drawn as one
   * ranked list (or pie) per user whatever the chart type. */
  partitioned?: boolean;
}

const GROUP_TITLES: Record<string, string> = {
  category: "Category",
  subcategory: "Subcategory",
  merchant: "Merchant",
  user: "User",
  account: "Account",
  day: "Day",
  week: "Week",
  month: "Month",
  quarter: "Quarter",
  year: "Year",
};

function seriesColors(
  series: readonly Series[],
  unit: ResultUnit,
  categorySeries: boolean,
  categoryOrder: readonly string[],
  userSeries = false,
): Map<string, string> {
  if (userSeries) return new Map(series.map((s) => [s.key, userChartColor(Number(s.key))]));
  if (series.length === 1) return new Map([[series[0]!.key, unit === "money" ? CHART_OUTFLOW : colorByIndex(5)]]);
  if (categorySeries) {
    const colors = stableColorMap(
      series.filter((s) => s.key !== "__other__").map((s) => s.key),
      categoryOrder,
    );
    colors.set("__other__", "hsl(var(--chart-slate))");
    return colors;
  }
  const colors = colorMapForKeys(
    series.filter((s) => s.key !== "__other__").map((s) => s.key),
    true,
  );
  colors.set("__other__", "hsl(var(--chart-slate))");
  return colors;
}

/** Renders a query result as the chosen visualization. A shape the visualization cannot show
 * (a pie of two groups, a number of many) falls back to a table rather than an empty chart. */
export function Viz({ result, viz, currency, comparison, categoryOrder = [], splitUsers, partitioned = false }: VizProps) {
  // With an implicit user split the panel's own shape is the result minus that last group.
  const dims = result.group_by.length - (splitUsers ? 1 : 0);
  const fits =
    viz === "stat" ? dims === 0 : viz === "pie" || viz === "toplist" ? dims === 1 : dims > 0 || viz === "table";
  const effective: VizType = fits ? viz : dims === 0 ? "stat" : "table";

  if (effective !== "stat" && result.rows.length === 0) {
    return (
      <EmptyState
        title="Nothing to show"
        description="No transactions match this query in the selected date range."
        className="h-full p-6"
      />
    );
  }

  let body: React.ReactNode;
  const bySplit =
    splitUsers &&
    (effective === "stat" ||
      effective === "pie" ||
      effective === "toplist" ||
      (partitioned && effective !== "table"));
  if (bySplit && effective === "stat") {
    body = <StatByUser result={result} users={splitUsers} currency={currency} comparison={comparison} />;
  } else if (bySplit && effective === "pie") {
    body = <PiesByUser result={result} users={splitUsers} currency={currency} categoryOrder={categoryOrder} />;
  } else if (bySplit) {
    body = <ToplistsByUser result={result} users={splitUsers} currency={currency} />;
  } else
  switch (effective) {
    case "stat":
      body = <StatViz result={result} currency={currency} comparison={comparison} />;
      break;
    case "table":
      body = <TableViz result={result} currency={currency} />;
      break;
    case "toplist":
      body = <TopListViz result={result} currency={currency} />;
      break;
    case "pie":
      body = <PieViz result={result} currency={currency} categoryOrder={categoryOrder} />;
      break;
    default:
      body = <CartesianViz result={result} viz={effective} currency={currency} categoryOrder={categoryOrder} />;
  }
  return (
    <div className="flex h-full min-h-0 flex-col gap-2" data-testid="custom-viz" data-viz={effective}>
      <div className="min-h-0 flex-1">{body}</div>
      {result.truncated ? (
        <p className="text-xs text-muted-foreground">Showing the biggest groups only. Add "rollup" to keep the rest as Other.</p>
      ) : null}
    </div>
  );
}

// --- Number ------------------------------------------------------------------------------------

function StatViz({ result, currency, comparison }: Pick<VizProps, "result" | "currency" | "comparison">) {
  const value = result.rows[0]?.value ?? null;
  const prev = comparison?.value ?? null;
  let delta: React.ReactNode = null;
  if (comparison && value !== null && prev !== null) {
    const diff = value - prev;
    const unchanged = Math.abs(diff) < 1e-9;
    const up = diff > 0;
    const pct = prev !== 0 ? (diff / Math.abs(prev)) * 100 : null;
    // A money amount that rose is "outflow" coloured (spend went up); other units stay neutral.
    const tone =
      unchanged || result.unit !== "money" ? "text-muted-foreground" : up ? "text-outflow" : "text-inflow";
    const amount =
      result.unit === "percent" ? `${Math.abs(diff).toFixed(1)} pts` : formatValue(result.unit, Math.abs(diff), currency);
    delta = (
      <div className="flex flex-wrap items-center gap-x-2 text-sm" data-testid="custom-stat-delta">
        <span aria-hidden="true" className={tone}>
          {unchanged ? "→" : up ? "▲" : "▼"}
        </span>
        <span className={cn("font-medium tabular-nums", tone)}>
          {unchanged ? "No change" : `${up ? "+" : "-"}${amount}`}
        </span>
        {pct !== null && !unchanged && result.unit !== "percent" ? (
          <span className="text-muted-foreground">({Math.abs(pct).toFixed(1)}%)</span>
        ) : null}
        <span className="text-muted-foreground">
          vs {comparison.label} ({formatValue(result.unit, prev, currency)})
        </span>
      </div>
    );
  } else if (comparison) {
    delta = <p className="text-sm text-muted-foreground">No figure for {comparison.label} to compare with.</p>;
  }
  return (
    <div className="flex h-full flex-col justify-center gap-1" data-testid="custom-stat">
      <span className="text-4xl font-semibold tabular-nums tracking-tight">
        {formatValue(result.unit, value, currency)}
      </span>
      {delta}
    </div>
  );
}

// --- Charts ------------------------------------------------------------------------------------

function CartesianViz({
  result,
  viz: requested,
  currency,
  categoryOrder,
}: {
  result: CustomQueryResult;
  viz: Exclude<VizType, "stat" | "table" | "toplist" | "pie">;
  currency: string;
  categoryOrder: readonly string[];
}) {
  const { series, data, seriesBy } = React.useMemo(() => pivot(result), [result]);
  const boxRef = React.useRef<HTMLDivElement>(null);
  const boxWidth = useContainerWidth(boxRef);
  const seriesIsCategory = result.group_by.length === 2 && result.group_by.some((g) => g === "category");
  const colors = React.useMemo(
    () => seriesColors(series, result.unit, seriesIsCategory, categoryOrder, seriesBy === "user"),
    [series, result.unit, seriesIsCategory, categoryOrder, seriesBy],
  );
  const fmt = (v: number | null) => formatValue(result.unit, v, currency);
  const tick = (v: number) => formatValue(result.unit, v, currency, true);
  const timeAxis = result.group_by.some((g) => ["day", "week", "month", "quarter", "year"].includes(g));
  // Many periods x several users (a "By user" split): grouped bars are slivers, so use lines.
  const userSeries = seriesBy === "user" && timeAxis;
  const viz = userSeries ? splitSeriesKind(requested, data.length, series.length) : requested;
  const dense = userSeries && isDenseSplitSeries(data.length, series.length);
  // One group that is not time (categories, merchants) reads best as horizontal bars.
  const horizontal = viz === "bar" && !timeAxis && series.length === 1;
  const multi = series.length > 1;
  const tooltip = {
    ...CHART_TOOLTIP_PROPS,
    formatter: (value: number, name: string) => [fmt(value), name === "value" ? "Value" : name],
  };
  const margin = { top: 8, right: dense ? 40 : 8, bottom: 0, left: 8 };
  const xAxis = <XAxis dataKey="x" {...CHART_AXIS_PROPS} interval={dense ? xTickInterval(data.length, maxTicksForWidth(boxWidth)) : "preserveStartEnd"} minTickGap={12} />;
  const yAxis = <YAxis tickFormatter={tick} width={72} {...CHART_AXIS_PROPS} />;
  const legend = multi ? <Legend wrapperStyle={CHART_LEGEND_STYLE} /> : null;
  const named = (s: Series) => ({ dataKey: s.key, name: s.label, stroke: colors.get(s.key), fill: colors.get(s.key) });

  let chart: React.ReactElement;
  if (viz === "line") {
    chart = (
      <LineChart data={data} margin={margin}>
        <CartesianGrid {...CHART_GRID_PROPS} />
        {xAxis}
        {yAxis}
        <Tooltip {...tooltip} cursor={CHART_LINE_CURSOR} />
        {legend}
        {series.map((s) => (
          <Line key={s.key} {...named(s)} fill={undefined} type="monotone" strokeWidth={2} dot={data.length < 25 && !dense} connectNulls isAnimationActive={false} />
        ))}
      </LineChart>
    );
  } else if (viz === "area") {
    chart = (
      <AreaChart data={data} margin={margin}>
        <CartesianGrid {...CHART_GRID_PROPS} />
        {xAxis}
        {yAxis}
        <Tooltip {...tooltip} cursor={CHART_LINE_CURSOR} />
        {legend}
        {series.map((s) => (
          <Area key={s.key} {...named(s)} type="monotone" strokeWidth={2} fillOpacity={0.35} stackId={multi ? "a" : undefined} connectNulls isAnimationActive={false} />
        ))}
      </AreaChart>
    );
  } else if (horizontal) {
    chart = (
      <BarChart data={data} layout="vertical" margin={{ top: 4, right: 16, bottom: 0, left: 0 }}>
        <CartesianGrid {...CHART_GRID_PROPS} horizontal={false} vertical />
        <XAxis type="number" tickFormatter={tick} {...CHART_AXIS_PROPS} />
        <YAxis type="category" dataKey="x" width={120} interval={0} tickFormatter={(v: string) => (v.length > 18 ? `${v.slice(0, 17)}…` : v)} {...CHART_AXIS_PROPS} />
        <Tooltip {...tooltip} />
        {series.map((s) => (
          <Bar key={s.key} {...named(s)} stroke={undefined} radius={[0, 3, 3, 0]} maxBarSize={28} isAnimationActive={false} />
        ))}
      </BarChart>
    );
  } else {
    chart = (
      <BarChart data={data} margin={margin}>
        <CartesianGrid {...CHART_GRID_PROPS} />
        {xAxis}
        {yAxis}
        <Tooltip {...tooltip} />
        {legend}
        {series.map((s) => (
          <Bar key={s.key} {...named(s)} stroke={undefined} stackId={viz === "stacked" ? "a" : undefined} isAnimationActive={false} />
        ))}
      </BarChart>
    );
  }

  const summary = `${viz} chart, ${data.length} ${data.length === 1 ? "point" : "points"}${multi ? `, ${series.length} series` : ""}`;
  const box = (
    <div ref={boxRef} className="h-full min-h-40 w-full" role="img" aria-label={summary} data-testid="custom-chart">
      <ResponsiveContainer width="100%" height="100%">
        {chart}
      </ResponsiveContainer>
    </div>
  );
  if (viz !== requested) {
    return (
      <div className="flex h-full min-h-0 flex-col gap-1">
        <div className="min-h-0 flex-1">{box}</div>
        <p className="text-xs text-muted-foreground" data-testid="custom-dense-note">
          Shown as lines: {data.length} periods for {series.length} users are too many bars to read.
        </p>
      </div>
    );
  }
  return box;
}

function PieViz({ result, currency, categoryOrder }: { result: CustomQueryResult; currency: string; categoryOrder: readonly string[] }) {
  const catColors = result.group_by[0] === "category" ? stableColorMap(result.rows.map((r) => r.keys[0] ?? ""), categoryOrder) : null;
  const slices = result.rows
    .filter((r) => r.value !== null && r.value > 0)
    .map((r, i) => ({ key: r.keys[0] ?? "∅", label: r.labels[0] ?? "", value: r.value as number, color: r.keys[0] === "__other__" ? "hsl(var(--chart-slate))" : (catColors?.get(r.keys[0] ?? "") ?? colorByIndex(i)) }));
  const total = slices.reduce((sum, s) => sum + s.value, 0);
  if (slices.length === 0) {
    return <EmptyState title="Nothing to show" description="A pie needs groups with a value above zero." className="h-full p-6" />;
  }
  return (
    <div className="flex h-full min-h-0 flex-col items-center gap-3 sm:flex-row" data-testid="custom-pie">
      <div className="aspect-square h-full max-h-64 min-h-32 shrink-0" role="img" aria-label={`Pie chart, ${slices.map((s) => `${s.label} ${((s.value / total) * 100).toFixed(0)}%`).join(", ")}`}>
        <ResponsiveContainer width="100%" height="100%">
          <PieChart>
            <Pie data={slices} dataKey="value" nameKey="label" innerRadius="55%" outerRadius="95%" paddingAngle={slices.length > 1 ? 2 : 0} stroke="hsl(var(--card))" isAnimationActive={false}>
              {slices.map((s) => (
                <Cell key={s.key} fill={s.color} />
              ))}
            </Pie>
            <Tooltip {...CHART_TOOLTIP_PROPS} formatter={(v: number, name: string) => [formatValue(result.unit, v, currency), name]} />
          </PieChart>
        </ResponsiveContainer>
      </div>
      <ul className="flex min-w-0 max-w-sm flex-1 flex-col gap-1.5 self-stretch overflow-auto text-sm sm:self-center">
        {slices.map((s) => (
          <li key={s.key} className="flex items-center justify-between gap-3">
            <span className="flex min-w-0 items-center gap-2">
              <span aria-hidden="true" className="inline-block h-3 w-3 shrink-0 rounded-sm" style={{ background: s.color }} />
              <span className="truncate">{s.label}</span>
            </span>
            <span className="shrink-0 tabular-nums">
              {formatValue(result.unit, s.value, currency)}
              <span className="ml-2 inline-block w-10 text-right text-muted-foreground">{((s.value / total) * 100).toFixed(0)}%</span>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

// --- Lists -------------------------------------------------------------------------------------

function TopListViz({ result, currency }: { result: CustomQueryResult; currency: string }) {
  const rows = result.rows;
  const max = Math.max(...rows.map((r) => Math.abs(r.value ?? 0)), 1);
  return (
    <ul className="flex h-full flex-col gap-2 overflow-auto" data-testid="custom-toplist">
      {rows.map((r, i) => (
        <li key={`${r.keys.join("/")}-${i}`} className="flex items-center gap-3">
          <span className="w-5 shrink-0 text-right text-xs tabular-nums text-muted-foreground">{i + 1}</span>
          <span className="w-32 shrink-0 truncate text-sm font-medium" title={r.labels[0]}>
            {r.labels[0]}
          </span>
          <span className="relative h-4 min-w-8 flex-1 overflow-hidden rounded bg-muted">
            <span
              className={cn("block h-full rounded", result.unit === "money" ? "bg-outflow" : "bg-[hsl(var(--chart-sky))]")}
              style={{ width: `${(Math.abs(r.value ?? 0) / max) * 100}%` }}
            />
          </span>
          <span className="w-24 shrink-0 text-right text-sm tabular-nums">{formatValue(result.unit, r.value, currency)}</span>
        </li>
      ))}
    </ul>
  );
}

function TableViz({ result, currency }: { result: CustomQueryResult; currency: string }) {
  const heads = result.group_by.map((g) => GROUP_TITLES[g] ?? g);
  return (
    <div className="h-full overflow-auto" data-testid="custom-table">
      <table className="w-full text-sm">
        <thead className="sticky top-0 bg-card text-left text-xs text-muted-foreground">
          <tr>
            {heads.map((h) => (
              <th key={h} className="px-2 py-1.5 font-medium">
                {h}
              </th>
            ))}
            <th className="px-2 py-1.5 text-right font-medium">{heads.length === 0 ? "Value" : "Result"}</th>
          </tr>
        </thead>
        <tbody>
          {result.rows.map((r, i) => (
            <tr key={`${r.keys.join("/")}-${i}`} className="border-t border-border">
              {r.labels.map((label, j) => (
                <td key={j} className="max-w-48 truncate px-2 py-1.5">
                  {label}
                </td>
              ))}
              <td className="px-2 py-1.5 text-right tabular-nums">{formatValue(result.unit, r.value, currency)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
