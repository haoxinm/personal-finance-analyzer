import type { ReactNode } from "react";

import { Money } from "@/components/primitives/money";
import { EmptyState, ErrorState, LoadingState } from "@/components/primitives/states";
import { usePersistentChoice } from "@/hooks/use-persistent-choice";
import { cn } from "@/utils";

import { type DashboardFilters, useRangeTotal } from "../hooks";
import { computePeriodDelta, sumTotals } from "../logic";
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
export function MonthOverMonth({ filters, dateFrom, dateTo, currency, today, enabled = true }: MonthOverMonthProps) {
  const todayIso = today ?? localToday();
  const [baseline, setBaseline] = usePersistentChoice<ComparisonBaseline>(
    "pfa:overview:comparison-baseline",
    COMPARISON_BASELINES,
    "previous",
  );
  const comparison = computePeriodComparison({ from: dateFrom, to: dateTo }, todayIso, baseline);
  const currentQuery = useRangeTotal(filters, comparison.current.from, comparison.current.to, enabled);
  const previousQuery = useRangeTotal(filters, comparison.previous.from, comparison.previous.to, enabled);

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
