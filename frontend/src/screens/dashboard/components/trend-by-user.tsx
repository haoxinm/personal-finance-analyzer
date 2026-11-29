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
import { trendByUser, userKey, type SplitUser } from "../split";

export interface TrendByUserProps {
  rows: readonly AnalyticsRow[];
  users: readonly SplitUser[];
  currency: string;
  kind: "line" | "bar";
}

const TOTAL_COLOR = "hsl(var(--muted-foreground))";

/** The spend trend with one series per user in their own colour: lines plus a dashed total, or
 * grouped bars (one bar per user in each period). Users with no spending in a period read 0. */
export function TrendByUser({ rows, users, currency, kind }: TrendByUserProps) {
  const data = React.useMemo(() => trendByUser(rows, users), [rows, users]);
  const format = React.useMemo(() => {
    const formatter = new Intl.NumberFormat("en-US", { style: "currency", currency });
    return (minorUnits: number) => formatter.format(minorUnits / 100);
  }, [currency]);

  if (data.length === 0) {
    return <EmptyState title="No trend yet" description="Spending totals will appear here once classified." />;
  }

  const margin = { top: 8, right: 8, bottom: 0, left: 8 };
  const names = new Map(users.map((u) => [userKey(u.id), u.name]));
  const tooltipFormatter = (value: number, name: string) => [format(value), names.get(name) ?? name] as [string, string];

  return (
    <div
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
            <XAxis dataKey="period" {...CHART_AXIS_PROPS} />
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
                dot={{ r: 3 }}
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
            <XAxis dataKey="period" {...CHART_AXIS_PROPS} />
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
}
