import { Cell, Pie, PieChart, ResponsiveContainer, Tooltip } from "recharts";

import { EmptyState } from "@/components/primitives/states";
import { UserChip } from "@/components/primitives/user-chip";
import { userChartColor } from "@/components/primitives/user-colors";
import { CHART_TOOLTIP_PROPS } from "@/lib/chart-theme";
import { cn } from "@/utils";

import { colorByIndex, stableColorMap } from "../chart-colors";
import type { SplitUser } from "../split";
import { formatValue, type CustomQueryResult } from "./format";
import { previousByUser, rowsByUser, valuesByUser } from "./split";
import type { Comparison } from "./viz";

interface Props {
  result: CustomQueryResult;
  users: readonly SplitUser[];
  currency: string;
}

/** A single number per user: a list of "user, figure" rows (with the change against the previous
 * period when the panel compares). */
export function StatByUser({ result, users, currency, comparison }: Props & { comparison?: Comparison }) {
  const cells = valuesByUser(result, users);
  const previous = comparison?.values ?? (comparison ? previousByUser(undefined) : undefined);
  return (
    <ul className="my-auto flex flex-col gap-2" data-testid="custom-stat-by-user">
      {cells.map(({ user, value }) => {
        const prev = previous ? (previous[String(user.id)] ?? (result.unit === "money" || result.unit === "count" ? 0 : null)) : null;
        const diff = value !== null && prev !== null ? value - prev : null;
        const up = (diff ?? 0) > 0;
        const unchanged = diff !== null && Math.abs(diff) < 1e-9;
        const tone = diff === null || unchanged || result.unit !== "money" ? "text-muted-foreground" : up ? "text-outflow" : "text-inflow";
        return (
          <li key={user.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
            <UserChip userId={user.id} name={user.name} size="sm" />
            <span className="flex items-baseline gap-3">
              {diff !== null && comparison ? (
                <span className={cn("text-xs tabular-nums", tone)} title={`vs ${comparison.label}`}>
                  {unchanged ? "→ no change" : `${up ? "▲ +" : "▼ -"}${result.unit === "percent" ? `${Math.abs(diff).toFixed(1)} pts` : formatValue(result.unit, Math.abs(diff), currency)}`}
                </span>
              ) : null}
              <span className="text-xl font-semibold tabular-nums tracking-tight">
                {formatValue(result.unit, value, currency)}
              </span>
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** A top list per user, side by side. */
export function ToplistsByUser({ result, users, currency }: Props) {
  const groups = rowsByUser(result, users);
  return (
    <div
      className="grid gap-x-6 gap-y-4"
      style={{ gridTemplateColumns: "repeat(auto-fit, minmax(13rem, 1fr))" }}
      data-testid="custom-toplist-by-user"
    >
      {groups.map(({ user, rows }) => {
        const max = Math.max(...rows.map((r) => Math.abs(r.value ?? 0)), 1);
        return (
          <section key={user.id} className="flex min-w-0 flex-col gap-2" aria-label={`${user.name}: results`}>
            <div>
              <UserChip userId={user.id} name={user.name} size="sm" />
            </div>
            {rows.length === 0 ? (
              <p className="text-sm text-muted-foreground">Nothing in this range.</p>
            ) : (
              <ol className="flex flex-col gap-2">
                {rows.map((r, i) => (
                  <li key={`${r.keys[0]}-${i}`} className="flex flex-col gap-1">
                    <div className="flex items-baseline justify-between gap-2 text-sm">
                      <span className="min-w-0 truncate font-medium" title={r.labels[0]}>{r.labels[0]}</span>
                      <span className="shrink-0 tabular-nums">{formatValue(result.unit, r.value, currency)}</span>
                    </div>
                    <div className="h-1.5 overflow-hidden rounded bg-muted">
                      <div className="h-full rounded" style={{ width: `${(Math.abs(r.value ?? 0) / max) * 100}%`, background: userChartColor(user.id) }} />
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </section>
        );
      })}
    </div>
  );
}

/** One small pie per user, sharing one colour key for the groups. */
export function PiesByUser({ result, users, currency, categoryOrder }: Props & { categoryOrder: readonly string[] }) {
  const groups = rowsByUser(result, users);
  const keys: { key: string; label: string }[] = [];
  for (const r of result.rows) {
    const key = r.keys[0] ?? "∅";
    if (!keys.some((k) => k.key === key)) keys.push({ key, label: r.labels[0] ?? "" });
  }
  const catColors = result.group_by[0] === "category" ? stableColorMap(keys.map((k) => k.key), categoryOrder) : null;
  const color = (key: string) =>
    key === "__other__" ? "hsl(var(--chart-slate))" : (catColors?.get(key) ?? colorByIndex(keys.findIndex((k) => k.key === key)));
  if (!result.rows.some((r) => (r.value ?? 0) > 0)) {
    return <EmptyState title="Nothing to show" description="A pie needs groups with a value above zero." className="h-full p-6" />;
  }
  return (
    <div className="flex h-full min-h-0 flex-col justify-between gap-3" data-testid="custom-pies-by-user">
      <div className="flex flex-wrap items-start justify-center gap-x-6 gap-y-4">
        {groups.map(({ user, rows }) => {
          const slices = rows
            .filter((r) => r.value !== null && r.value > 0)
            .map((r) => ({ key: r.keys[0] ?? "∅", label: r.labels[0] ?? "", value: r.value as number }));
          const total = slices.reduce((s, x) => s + x.value, 0);
          return (
            <section key={user.id} className="flex w-40 flex-col items-center gap-2" aria-label={`${user.name}: pie chart`}>
              <UserChip userId={user.id} name={user.name} size="sm" />
              {slices.length === 0 ? (
                <p className="grid aspect-square w-36 place-items-center rounded-full border border-dashed border-border px-3 text-center text-xs text-muted-foreground">Nothing in this range</p>
              ) : (
                <div className="relative aspect-square w-36" role="img" aria-label={`${user.name}: ${slices.map((s) => `${s.label} ${((s.value / total) * 100).toFixed(0)}%`).join(", ")}`}>
                  <ResponsiveContainer width="100%" height="100%">
                    <PieChart>
                      <Pie data={slices} dataKey="value" nameKey="label" innerRadius="58%" outerRadius="96%" paddingAngle={slices.length > 1 ? 2 : 0} stroke="hsl(var(--card))" isAnimationActive={false}>
                        {slices.map((s) => (
                          <Cell key={s.key} fill={color(s.key)} />
                        ))}
                      </Pie>
                      <Tooltip {...CHART_TOOLTIP_PROPS} formatter={(v: number, name: string) => [formatValue(result.unit, v, currency), name]} />
                    </PieChart>
                  </ResponsiveContainer>
                  <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-sm font-semibold tabular-nums">
                    {formatValue(result.unit, total, currency, true)}
                  </div>
                </div>
              )}
            </section>
          );
        })}
      </div>
      <ul className="flex flex-wrap justify-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        {keys.map((k) => (
          <li key={k.key} className="flex items-center gap-1.5">
            <span aria-hidden="true" className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: color(k.key) }} />
            {k.label}
          </li>
        ))}
      </ul>
    </div>
  );
}
