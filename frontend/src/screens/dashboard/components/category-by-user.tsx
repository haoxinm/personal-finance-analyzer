import * as React from "react";
import {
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

import { cn } from "@/utils";
import { Money } from "@/components/primitives/money";
import { useContainerWidth } from "../layout/use-container-width";
import { EmptyState } from "@/components/primitives/states";
import { UserChip } from "@/components/primitives/user-chip";
import { userChartColor } from "@/components/primitives/user-colors";
import {
  CHART_AXIS_PROPS,
  CHART_GRID_PROPS,
  CHART_LEGEND_STYLE,
  CHART_LINE_CURSOR,
  CHART_TOOLTIP_PROPS,
} from "@/lib/chart-theme";

import { OTHER_KEY, defaultCategoryLabel, pieSlicesFromTotals, type AnalyticsRow } from "../logic";
import {
  categoryBarsByUser,
  categoryLinesByUser,
  categoryPiesByUser,
  userKey,
  type SplitUser,
} from "../split";

interface CommonProps {
  rows: readonly AnalyticsRow[];
  users: readonly SplitUser[];
  currency: string;
  /** Shared category -> colour map, so a category keeps its colour across chart types. */
  colors?: Map<string, string>;
  labelFor?: (key: string) => string;
}

const NO_SPENDING = (
  <EmptyState
    title="No spending yet"
    description="Import and classify a statement to see spending by category for each user."
  />
);

function useFormatters(currency: string) {
  return React.useMemo(() => {
    const full = new Intl.NumberFormat("en-US", { style: "currency", currency });
    const whole = new Intl.NumberFormat("en-US", { style: "currency", currency, maximumFractionDigits: 0 });
    const compact = new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
      notation: "compact",
      maximumFractionDigits: 1,
    });
    return {
      full: (m: number) => full.format(m / 100),
      // Axis ticks: whole amounts below 1,000, "$1.2K" above.
      compact: (m: number) => (Math.abs(m) < 100_000 ? whole.format(m / 100) : compact.format(m / 100)),
    };
  }, [currency]);
}

function categoryColor(key: string, colors: Map<string, string> | undefined): string {
  return key === OTHER_KEY ? "hsl(var(--muted-foreground))" : (colors?.get(key) ?? "hsl(var(--chart-sky))");
}

// --- Bars ----------------------------------------------------------------------------------------

/** Grouped columns: one group per category (the biggest eight, then "All other categories"), one
 * column per user in their own colour, over the whole date range. Category names tilt when the
 * panel is narrow so they never overlap. */
export function CategoryBarsByUser({ rows, users, currency, labelFor = defaultCategoryLabel }: CommonProps) {
  const data = React.useMemo(() => categoryBarsByUser(rows, users, 8), [rows, users]);
  const { full, compact } = useFormatters(currency);
  const ref = React.useRef<HTMLDivElement>(null);
  const width = useContainerWidth(ref);
  if (data.length === 0) return <div ref={ref}>{NO_SPENDING}</div>;
  const names = new Map(users.map((u) => [userKey(u.id), u.name]));
  const tilt = width > 0 && width / data.length < 110;
  const clip = (key: string) => {
    const label = labelFor(key);
    const max = tilt ? 14 : 12;
    return label.length > max ? `${label.slice(0, max - 1)}…` : label;
  };
  return (
    <div
      ref={ref}
      className="h-full min-h-56 w-full"
      data-testid="category-bars-by-user"
      role="img"
      aria-label={`Spending by category for each user: ${data.length} categories, ${users
        .map((u) => u.name)
        .join(", ")}`}
    >
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: 0 }} barCategoryGap="18%" barGap={1}>
          <CartesianGrid {...CHART_GRID_PROPS} />
          <XAxis
            dataKey="category"
            interval={0}
            tickFormatter={clip}
            height={tilt ? 64 : 30}
            angle={tilt ? -35 : 0}
            textAnchor={tilt ? "end" : "middle"}
            {...CHART_AXIS_PROPS}
          />
          <YAxis tickFormatter={compact} width={56} {...CHART_AXIS_PROPS} />
          <Tooltip
            {...CHART_TOOLTIP_PROPS}
            formatter={(value: number, name: string) => [full(value), names.get(name) ?? name]}
            labelFormatter={(key: string) => labelFor(key)}
          />
          <Legend wrapperStyle={CHART_LEGEND_STYLE} />
          {users.map((u) => (
            <Bar
              key={u.id}
              dataKey={userKey(u.id)}
              name={u.name}
              fill={userChartColor(u.id)}
              radius={[2, 2, 0, 0]}
              isAnimationActive={false}
            />
          ))}
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

// --- Lines (small multiples) ---------------------------------------------------------------------

function CategoryKey({
  keys,
  colors,
  labelFor,
}: {
  keys: readonly string[];
  colors: Map<string, string> | undefined;
  labelFor: (key: string) => string;
}) {
  return (
    <ul className="flex flex-wrap justify-center gap-x-4 gap-y-1 text-xs text-muted-foreground" data-testid="category-key">
      {keys.map((key) => (
        <li key={key} className="flex items-center gap-1.5">
          <span
            aria-hidden="true"
            className="inline-block h-2.5 w-2.5 shrink-0 rounded-sm"
            style={{ background: categoryColor(key, colors) }}
          />
          {labelFor(key)}
        </li>
      ))}
    </ul>
  );
}

/** Small multiples: one category-lines chart per user, all on the same periods, categories,
 * colours and y-scale so users compare at a glance. */
export function CategoryLinesByUser({ rows, users, currency, colors, labelFor = defaultCategoryLabel }: CommonProps) {
  const { keys, charts, min, max } = React.useMemo(() => categoryLinesByUser(rows, users, 6), [rows, users]);
  const { full, compact } = useFormatters(currency);
  if (charts.every((c) => c.data.length === 0)) return NO_SPENDING;
  return (
    <div className="flex h-full min-h-48 flex-col gap-3" data-testid="category-lines-by-user">
      <div
        className={cn(
          "grid flex-1 grid-cols-1 gap-x-4 gap-y-3 sm:grid-cols-2",
          charts.length <= 4 ? "xl:grid-cols-4" : "xl:grid-cols-3",
          charts.length === 1 && "xl:grid-cols-1",
          charts.length === 2 && "xl:grid-cols-2",
          charts.length === 3 && "xl:grid-cols-3",
        )}
        style={{ gridAutoRows: "minmax(9.5rem, 1fr)" }}
      >
        {charts.map(({ user, data, totalMinor }) => (
          <section key={user.id} className="flex min-h-0 flex-col gap-1" aria-label={`${user.name}: spending by category over time`}>
            <div className="flex items-center justify-between gap-2">
              <UserChip userId={user.id} name={user.name} size="sm" />
              <Money tone="neutral" minorUnits={totalMinor} currency={currency} className="text-xs text-muted-foreground" />
            </div>
            <div className="min-h-0 flex-1" role="img" aria-label={`${user.name}: line chart of spending by category over time`}>
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={data} margin={{ top: 6, right: 6, bottom: 0, left: 0 }}>
                  <CartesianGrid {...CHART_GRID_PROPS} />
                  <XAxis dataKey="period" {...CHART_AXIS_PROPS} interval="preserveStartEnd" minTickGap={16} />
                  <YAxis domain={[Math.min(min, 0), max]} tickFormatter={compact} width={46} {...CHART_AXIS_PROPS} />
                  <Tooltip
                    {...CHART_TOOLTIP_PROPS}
                    cursor={CHART_LINE_CURSOR}
                    formatter={(value: number, name: string) => [full(value), labelFor(name)]}
                    labelFormatter={(label: string) => `${user.name}, ${label}`}
                  />
                  {keys.map((key) => (
                    <Line
                      key={key}
                      type="monotone"
                      dataKey={key}
                      name={key}
                      stroke={categoryColor(key, colors)}
                      strokeWidth={1.75}
                      dot={data.length < 8 ? { r: 2 } : false}
                      isAnimationActive={false}
                    />
                  ))}
                </LineChart>
              </ResponsiveContainer>
            </div>
          </section>
        ))}
      </div>
      <CategoryKey keys={keys} colors={colors} labelFor={labelFor} />
    </div>
  );
}

// --- Pies ----------------------------------------------------------------------------------------

export interface CategoryPiesByUserProps extends CommonProps {
  /** Click a slice: the Transactions grid for that category and user. */
  onSelectCategory?: (key: string, userId: number) => void;
}

/** One small donut per user side by side, sharing one category legend. */
export function CategoryPiesByUser({
  rows,
  users,
  currency,
  colors,
  labelFor = defaultCategoryLabel,
  onSelectCategory,
}: CategoryPiesByUserProps) {
  const { keys, pies } = React.useMemo(() => categoryPiesByUser(rows, users, 6), [rows, users]);
  const { full } = useFormatters(currency);
  if (pies.every((p) => p.totals.length === 0)) return NO_SPENDING;
  return (
    <div className="flex h-full min-h-48 flex-col justify-between gap-3" data-testid="category-pies-by-user">
      <div className="flex flex-wrap items-start justify-center gap-x-6 gap-y-4">
        {pies.map(({ user, totals, totalMinor }) => {
          const { slices } = pieSlicesFromTotals(totals, keys.length);
          const data = slices.map((s) => ({ ...s, label: labelFor(s.key) }));
          const summary = slices.map((s) => `${labelFor(s.key)} ${s.percent.toFixed(0)}%`).join(", ");
          return (
            <section key={user.id} className="flex w-44 flex-col items-center gap-2" aria-label={`${user.name}: spending by category`}>
              <UserChip userId={user.id} name={user.name} size="sm" />
              {slices.length === 0 ? (
                <p className="grid aspect-square w-40 place-items-center rounded-full border border-dashed border-border px-4 text-center text-xs text-muted-foreground">
                  No spending in this range
                </p>
              ) : (
                <div className="relative aspect-square w-40" role="img" aria-label={`${user.name}: ${summary}`}>
                  <ResponsiveContainer width="100%" height="100%">
                    <PieChart>
                      <Pie
                        data={data}
                        dataKey="totalMinor"
                        nameKey="label"
                        innerRadius="58%"
                        outerRadius="96%"
                        paddingAngle={slices.length > 1 ? 2 : 0}
                        stroke="hsl(var(--card))"
                        isAnimationActive={false}
                      >
                        {slices.map((s) => (
                          <Cell
                            key={s.key}
                            fill={categoryColor(s.key, colors)}
                            cursor={onSelectCategory && s.key !== OTHER_KEY ? "pointer" : undefined}
                            onClick={
                              onSelectCategory && s.key !== OTHER_KEY ? () => onSelectCategory(s.key, user.id) : undefined
                            }
                          />
                        ))}
                      </Pie>
                      <Tooltip
                        {...CHART_TOOLTIP_PROPS}
                        formatter={(value: number, name: string) => [full(value), name]}
                      />
                    </PieChart>
                  </ResponsiveContainer>
                  <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
                    <span className="text-[11px] text-muted-foreground">Total</span>
                    <Money tone="neutral" minorUnits={totalMinor} currency={currency} className="text-sm font-semibold" />
                  </div>
                </div>
              )}
            </section>
          );
        })}
      </div>
      <CategoryKey keys={keys} colors={colors} labelFor={labelFor} />
    </div>
  );
}
