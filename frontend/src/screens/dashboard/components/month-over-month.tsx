import * as React from "react";
import type { ReactNode } from "react";

import { Money } from "@/components/primitives/money";
import { EmptyState, ErrorState, LoadingState } from "@/components/primitives/states";
import { UserChip } from "@/components/primitives/user-chip";
import { usePersistentChoice } from "@/hooks/use-persistent-choice";
import { cn } from "@/utils";

import { useContainerWidth } from "../layout/use-container-width";

import { type DashboardFilters, useRangeTotal } from "../hooks";
import { computePeriodDelta, sumTotals } from "../logic";
import { periodDeltasByUser, type SplitUser, type UserPeriodDelta } from "../split";
import {
  COMPARISON_BASELINES,
  COMPARISON_BASELINE_LABELS,
  type ComparisonBaseline,
  computePeriodComparison,
  describeComparison,
  formatRange,
} from "../period-comparison";

export interface MonthOverMonthProps {
  filters: DashboardFilters;
  /** The dashboard's selected range (ISO dates); either may be absent ("All time"). */
  dateFrom?: string;
  dateTo?: string;
  currency: string;
  /** Today's ISO date; injectable for tests. */
  today?: string;
  enabled?: boolean;
  /** "By user" mode: one row per user (current, previous, change) plus a total row. */
  users?: readonly SplitUser[];
  /** Label of the total row in "By user" mode ("Total (selected users)" when some are switched off). */
  totalLabel?: string;
}

function localToday(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** The "This period vs last" panel: total spend over the dashboard's selected range against a
 * baseline range (the preceding period by default, or the same dates a year earlier, a choice kept
 * per browser). The subtitle always spells out the two ranges. A lower spend reads as good news
 * throughout: the arrow, its colour and the delta amount's sign all agree. `deltaMinor` is
 * `current - previous` over positive (outflow) sums, so a negative one means spend fell, which
 * `<Money>` already renders as a plain `-` in the inflow colour. */
export function MonthOverMonth({ filters, dateFrom, dateTo, currency, today, enabled = true, users, totalLabel }: MonthOverMonthProps) {
  const split = users !== undefined;
  const todayIso = today ?? localToday();
  const [baseline, setBaseline] = usePersistentChoice<ComparisonBaseline>(
    "pfa:overview:comparison-baseline",
    COMPARISON_BASELINES,
    "previous",
  );
  const comparison = computePeriodComparison({ from: dateFrom, to: dateTo }, todayIso, baseline);
  const currentQuery = useRangeTotal(filters, comparison.current.from, comparison.current.to, enabled, split);
  const previousQuery = useRangeTotal(filters, comparison.previous.from, comparison.previous.to, enabled, split);

  const selector = (
    <label className="flex items-center gap-2 text-xs text-muted-foreground">
      Compare with
      <select
        aria-label="Compare with"
        className="h-8 rounded-md border border-input bg-transparent px-2 text-xs"
        value={baseline}
        onChange={(e) => setBaseline(e.target.value as ComparisonBaseline)}
      >
        {COMPARISON_BASELINES.map((b) => (
          <option key={b} value={b}>
            {COMPARISON_BASELINE_LABELS[b]}
          </option>
        ))}
      </select>
    </label>
  );

  const error = currentQuery.error ?? previousQuery.error;
  let body: ReactNode;
  if (error) {
    body = (
      <ErrorState
        description={error instanceof Error ? error.message : String(error)}
        onRetry={() => {
          void currentQuery.refetch();
          void previousQuery.refetch();
        }}
      />
    );
  } else if (currentQuery.isLoading || previousQuery.isLoading) {
    body = <LoadingState rows={2} />;
  } else if (!currentQuery.data?.length && !previousQuery.data?.length) {
    body = (
      <EmptyState
        title="No spending in either period"
        description="There is nothing to compare for these dates."
      />
    );
  } else if (users) {
    body = (
      <UserDeltaTable
        data={periodDeltasByUser(currentQuery.data ?? [], previousQuery.data ?? [], users)}
        currency={currency}
        totalLabel={totalLabel ?? "Total"}
      />
    );
  } else {
    const delta = computePeriodDelta(sumTotals(currentQuery.data ?? []), sumTotals(previousQuery.data ?? []));
    const increased = delta.deltaMinor > 0;
    const unchanged = delta.deltaMinor === 0;
    const previousLabel = formatRange(comparison.previous, todayIso);
    body = (
      <div className="flex flex-col gap-3" data-testid="month-over-month">
        <div className="flex items-baseline gap-2">
          <Money minorUnits={delta.currentMinor} currency={currency} className="text-2xl font-semibold" />
          <span className="text-xs text-muted-foreground">{formatRange(comparison.current, todayIso)}</span>
        </div>
        <div className="flex items-center gap-2 text-sm">
          <span
            aria-hidden="true"
            className={cn(unchanged ? "text-muted-foreground" : increased ? "text-outflow" : "text-inflow")}
          >
            {unchanged ? "→" : increased ? "▲" : "▼"}
          </span>
          <Money minorUnits={delta.deltaMinor} currency={currency} className="font-medium" />
          <span className="text-muted-foreground">
            {delta.deltaPct === null
              ? `vs. ${previousLabel} (no prior spend)`
              : `(${(delta.deltaPct * 100).toFixed(1)}%) vs. ${previousLabel}`}
          </span>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground" data-testid="comparison-subtitle">
          {describeComparison(comparison, todayIso)}
        </p>
        {selector}
      </div>
      {body}
    </div>
  );
}

function DeltaCell({ row, currency }: { row: UserPeriodDelta; currency: string }) {
  const increased = row.deltaMinor > 0;
  const unchanged = row.deltaMinor === 0;
  return (
    <span className="inline-flex items-center justify-end gap-1.5">
      <span
        aria-hidden="true"
        className={cn(unchanged ? "text-muted-foreground" : increased ? "text-outflow" : "text-inflow")}
      >
        {unchanged ? "→" : increased ? "▲" : "▼"}
      </span>
      <Money minorUnits={row.deltaMinor} currency={currency} className="font-medium" />
      <span className="min-w-14 text-right text-xs text-muted-foreground">
        {row.deltaPct === null ? "no prior" : `${(row.deltaPct * 100).toFixed(1)}%`}
      </span>
    </span>
  );
}

/** Below this width (px) the per-user table becomes one card per user: four columns do not fit. */
export const COMPACT_TABLE_WIDTH = 440;

/** One row per user plus a total: this period, the baseline period and the change between them. On a
 * narrow box (`compact`, or measured under `COMPACT_TABLE_WIDTH`) each user is a small card with
 * the change beside their name and the two periods below, so nothing is clipped or scrolled. */
export function UserDeltaTable({
  data,
  currency,
  totalLabel,
  compact,
}: {
  data: { rows: UserPeriodDelta[]; total: UserPeriodDelta };
  currency: string;
  totalLabel: string;
  /** Force the layout (tests); by default it follows the measured width. */
  compact?: boolean;
}) {
  const ref = React.useRef<HTMLDivElement>(null);
  const width = useContainerWidth(ref);
  const narrow = compact ?? (width > 0 && width < COMPACT_TABLE_WIDTH);
  return (
    <div ref={ref} data-testid="month-over-month-by-user" data-layout={narrow ? "cards" : "table"}>
      {narrow ? <UserDeltaCards data={data} currency={currency} totalLabel={totalLabel} /> : <UserDeltaGrid data={data} currency={currency} totalLabel={totalLabel} />}
    </div>
  );
}

function UserDeltaCards({
  data,
  currency,
  totalLabel,
}: {
  data: { rows: UserPeriodDelta[]; total: UserPeriodDelta };
  currency: string;
  totalLabel: string;
}) {
  const card = (row: UserPeriodDelta, key: string, label: ReactNode, total = false) => (
    <li key={key} className={cn("flex flex-col gap-1 py-2", total ? "border-t-2 border-border font-semibold" : "border-t border-border first:border-t-0")}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <span className="min-w-0">{label}</span>
        <DeltaCell row={row} currency={currency} />
      </div>
      <p className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
        <span>
          This period <Money tone="neutral" minorUnits={row.currentMinor} currency={currency} className="text-foreground" />
        </span>
        <span>
          Previous <Money tone="neutral" minorUnits={row.previousMinor} currency={currency} className="text-foreground" />
        </span>
      </p>
    </li>
  );
  return (
    <ul className="flex flex-col" aria-label="Change by user">
      {data.rows.map((row) => card(row, String(row.user!.id), <UserChip userId={row.user!.id} name={row.user!.name} size="sm" />))}
      {card(data.total, "total", totalLabel, true)}
    </ul>
  );
}

function UserDeltaGrid({
  data,
  currency,
  totalLabel,
}: {
  data: { rows: UserPeriodDelta[]; total: UserPeriodDelta };
  currency: string;
  totalLabel: string;
}) {
  return (
    <div>
      <table className="w-full text-sm">
        <thead className="text-left text-xs text-muted-foreground">
          <tr>
            <th scope="col" className="py-1.5 pr-2 font-medium">
              User
            </th>
            <th scope="col" className="px-2 py-1.5 text-right font-medium">
              This period
            </th>
            <th scope="col" className="px-2 py-1.5 text-right font-medium">
              Previous
            </th>
            <th scope="col" className="py-1.5 pl-2 text-right font-medium">
              Change
            </th>
          </tr>
        </thead>
        <tbody>
          {data.rows.map((row) => (
            <tr key={row.user!.id} className="border-t border-border">
              <th scope="row" className="py-1.5 pr-2 text-left font-normal">
                <UserChip userId={row.user!.id} name={row.user!.name} size="sm" />
              </th>
              <td className="px-2 py-1.5 text-right tabular-nums">
                <Money tone="neutral" minorUnits={row.currentMinor} currency={currency} />
              </td>
              <td className="px-2 py-1.5 text-right tabular-nums">
                <Money tone="neutral" minorUnits={row.previousMinor} currency={currency} />
              </td>
              <td className="py-1.5 pl-2 text-right">
                <DeltaCell row={row} currency={currency} />
              </td>
            </tr>
          ))}
          <tr className="border-t-2 border-border font-semibold">
            <th scope="row" className="py-1.5 pr-2 text-left">
              {totalLabel}
            </th>
            <td className="px-2 py-1.5 text-right tabular-nums">
              <Money tone="neutral" minorUnits={data.total.currentMinor} currency={currency} />
            </td>
            <td className="px-2 py-1.5 text-right tabular-nums">
              <Money tone="neutral" minorUnits={data.total.previousMinor} currency={currency} />
            </td>
            <td className="py-1.5 pl-2 text-right">
              <DeltaCell row={data.total} currency={currency} />
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}
