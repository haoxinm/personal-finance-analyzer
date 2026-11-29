import { DateRangePicker, type DateRange } from "@/components/primitives/date-range-picker";
import { SegmentedControl } from "@/components/primitives/segmented-control";
import { cn } from "@/utils";

import { UserSwatch } from "./user-swatch";

type Granularity = "day" | "week" | "month" | "quarter" | "year" | "all";

const GRANULARITIES: readonly Granularity[] = ["day", "week", "month", "quarter", "year", "all"];

export type OverviewMode = "combined" | "by-user";
export const OVERVIEW_MODES = ["combined", "by-user"] as const;

/** The Combined / By user control and the user picker, shown when two or more users are in scope. */
export interface SplitControls {
  /** Users in scope (everyone, or the multi-user selection). */
  users: readonly { id: number; name: string }[];
  mode: OverviewMode;
  onModeChange: (mode: OverviewMode) => void;
  /** Ids of the users included in By user mode (always at least one). */
  selectedIds: readonly number[];
  onSelectedChange: (ids: number[]) => void;
}

export interface FiltersBarProps {
  dateRange: DateRange;
  onDateRangeChange: (range: DateRange) => void;
  granularity: Granularity;
  onGranularityChange: (granularity: Granularity) => void;
  currency: string;
  currencyOptions: readonly string[];
  onCurrencyChange: (currency: string) => void;
  split?: SplitControls;
}

const selectClassName =
  "flex h-9 items-center rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm " +
  "transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** The dashboard's period selector: date range, bucket granularity, and currency (the user
 * view is the page-level `UserSwitcher`). All of it round-trips through the URL via
 * `useSpendQueryParams` at the call site, so a filtered view is bookmarkable. */
export function FiltersBar({
  dateRange,
  onDateRangeChange,
  granularity,
  onGranularityChange,
  currency,
  currencyOptions,
  onCurrencyChange,
  split,
}: FiltersBarProps) {
  return (
    <div className="flex flex-wrap items-start gap-4">
      <DateRangePicker value={dateRange} onChange={onDateRangeChange} />

      <label className="flex flex-col gap-1 text-xs text-muted-foreground">
        Granularity
        <select
          aria-label="Granularity"
          className={cn(selectClassName, "w-32")}
          value={granularity}
          onChange={(e) => onGranularityChange(e.target.value as Granularity)}
        >
          {GRANULARITIES.map((g) => (
            <option key={g} value={g}>
              {g[0]!.toUpperCase() + g.slice(1)}
            </option>
          ))}
        </select>
      </label>

      {currencyOptions.length > 1 ? (
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          Currency
          <select
            aria-label="Currency"
            className={cn(selectClassName, "w-24")}
            value={currency}
            onChange={(e) => onCurrencyChange(e.target.value)}
          >
            {currencyOptions.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
      ) : null}

      {split ? <SplitPicker split={split} /> : null}
    </div>
  );
}

function SplitPicker({ split }: { split: SplitControls }) {
  const { users, mode, selectedIds } = split;
  function toggle(id: number) {
    const on = selectedIds.includes(id);
    // At least one user always stays selected.
    if (on && selectedIds.length === 1) return;
    split.onSelectedChange(on ? selectedIds.filter((x) => x !== id) : [...selectedIds, id]);
  }
  return (
    <div className="flex flex-wrap items-start gap-x-4 gap-y-2" data-testid="split-controls">
      <div className="flex flex-col gap-1 text-xs text-muted-foreground">
        <span>View</span>
        <SegmentedControl
          label="Overview view"
          value={mode}
          onChange={split.onModeChange}
          options={[
            { value: "combined", label: "Combined" },
            { value: "by-user", label: "By user" },
          ]}
          className="h-9 items-center"
        />
      </div>
      {mode === "by-user" ? (
        <div className="flex flex-col gap-1 text-xs text-muted-foreground">
          <span>Users</span>
          <div role="group" aria-label="Users to include" className="flex flex-wrap items-center gap-1.5">
            {users.map((u) => {
              const on = selectedIds.includes(u.id);
              const last = on && selectedIds.length === 1;
              return (
                <button
                  key={u.id}
                  type="button"
                  aria-pressed={on}
                  aria-disabled={last || undefined}
                  title={last ? "At least one user must stay selected" : on ? `Hide ${u.name}` : `Show ${u.name}`}
                  onClick={() => toggle(u.id)}
                  className={cn(
                    "inline-flex h-9 items-center gap-2 rounded-md border px-2.5 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    on ? "border-input bg-muted font-medium text-foreground" : "border-dashed border-input text-muted-foreground hover:text-foreground",
                    last && "cursor-not-allowed",
                  )}
                >
                  <UserSwatch userId={u.id} className={cn("inline-block h-2.5 w-2.5 shrink-0 rounded-full", !on && "opacity-40")} />
                  <span className={cn(!on && "line-through decoration-muted-foreground/60")}>{u.name}</span>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
      <p className="max-w-xs self-end pb-2 text-xs text-muted-foreground">
        {mode === "by-user"
          ? "Each user's data in the same charts."
          : "All spending added together."}{" "}
        For two full pages side by side, use Compare in the user bar.
      </p>
    </div>
  );
}
