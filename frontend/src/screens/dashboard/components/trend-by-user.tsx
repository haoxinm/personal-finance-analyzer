import * as React from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

import { EmptyState } from "@/components/primitives/states";
import { userChartColor } from "@/components/primitives/user-colors";
import {
  CHART_AXIS_PROPS,
  CHART_GRID_PROPS,
  CHART_LEGEND_STYLE,
  CHART_LINE_CURSOR,
  CHART_TOOLTIP_PROPS,
} from "@/lib/chart-theme";

import { type AnalyticsRow } from "../logic";
import { useContainerWidth } from "../layout/use-container-width";
import { isDenseSplitSeries, maxTicksForWidth, splitSeriesKind, trendByUser, userKey, xTickInterval, type SplitUser } from "../split";

export interface TrendByUserProps {
  rows: readonly AnalyticsRow[];
  users: readonly SplitUser[];
  currency: string;
  kind: "line" | "bar";
}

const TOTAL_COLOR = "hsl(var(--muted-foreground))";

/** The spend trend with one series per user in their own colour: lines plus a dashed total, or
 * grouped bars (one bar per user in each period). Users with no spending in a period read 0. */
export function TrendByUser({ rows, users, currency, kind: requested }: TrendByUserProps) {
  const data = React.useMemo(() => trendByUser(rows, users), [rows, users]);
  const boxRef = React.useRef<HTMLDivElement>(null);
  const boxWidth = useContainerWidth(boxRef);
  const format = React.useMemo(() => {
    const formatter = new Intl.NumberFormat("en-US", { style: "currency", currency });
    return (minorUnits: number) => formatter.format(minorUnits / 100);
  }, [currency]);

  if (data.length === 0) {
    return <EmptyState title="No trend yet" description="Spending totals will appear here once classified." />;
  }

  // Many periods x several users: grouped bars turn into slivers, so draw lines (with fewer labels).
  const kind = splitSeriesKind(requested, data.length, users.length);
  const dense = isDenseSplitSeries(data.length, users.length);
  const xAxis = (
    <XAxis dataKey="period" {...CHART_AXIS_PROPS} interval={dense ? xTickInterval(data.length, maxTicksForWidth(boxWidth)) : "preserveEnd"} minTickGap={24} />
  );
  const margin = { top: 8, right: dense ? 40 : 8, bottom: 0, left: 8 };
  const names = new Map(users.map((u) => [userKey(u.id), u.name]));
  const tooltipFormatter = (value: number, name: string) => [format(value), names.get(name) ?? name] as [string, string];

  const chart = (
    <div
      ref={boxRef}
      className="h-full min-h-48 w-full"
      data-testid={kind === "line" ? "trend-by-user-line" : "trend-by-user-bars"}
      role="img"
      aria-label={`Spending trend by user: ${users.map((u) => u.name).join(", ")}; ${data.length} ${
        data.length === 1 ? "period" : "periods"
      }`}
    >
      <ResponsiveContainer width="100%" height="100%">
        {kind === "line" ? (
          <LineChart data={data} margin={margin}>
            <CartesianGrid {...CHART_GRID_PROPS} />
            {xAxis}
            <YAxis tickFormatter={(v: number) => format(v)} width={80} {...CHART_AXIS_PROPS} />
            <Tooltip
              {...CHART_TOOLTIP_PROPS}
              cursor={CHART_LINE_CURSOR}
              formatter={tooltipFormatter}
              labelFormatter={(label: string) => `Period: ${label}`}
            />
            <Legend wrapperStyle={CHART_LEGEND_STYLE} />
            {users.map((u) => (
              <Line
                key={u.id}
                type="monotone"
                dataKey={userKey(u.id)}
                name={u.name}
                stroke={userChartColor(u.id)}
                strokeWidth={2}
                dot={data.length > 24 ? false : { r: 3 }}
                isAnimationActive={false}
              />
            ))}
            <Line
              type="monotone"
              dataKey="total"
              name="Total"
              stroke={TOTAL_COLOR}
              strokeWidth={1.5}
              strokeDasharray="5 4"
              dot={false}
              isAnimationActive={false}
            />
          </LineChart>
        ) : (
          <BarChart data={data} margin={margin}>
            <CartesianGrid {...CHART_GRID_PROPS} />
            {xAxis}
            <YAxis tickFormatter={(v: number) => format(v)} width={80} {...CHART_AXIS_PROPS} />
            <Tooltip
              {...CHART_TOOLTIP_PROPS}
              formatter={tooltipFormatter}
              labelFormatter={(label: string) => `Period: ${label}`}
            />
            <Legend wrapperStyle={CHART_LEGEND_STYLE} />
            {users.map((u) => (
              <Bar
                key={u.id}
                dataKey={userKey(u.id)}
                name={u.name}
                fill={userChartColor(u.id)}
                isAnimationActive={false}
              />
            ))}
          </BarChart>
        )}
      </ResponsiveContainer>
    </div>
  );
  if (requested === "bar" && kind === "line") {
    return (
      <div className="flex h-full min-h-0 flex-col gap-1">
        <div className="min-h-0 flex-1">{chart}</div>
        <p className="text-xs text-muted-foreground" data-testid="trend-dense-note">
          Shown as lines: {data.length} periods for {users.length} users are too many bars to read.
        </p>
      </div>
    );
  }
  return chart;
}
