import * as React from "react";

import type { components } from "@/api/client";
import { Money } from "@/components/primitives/money";
import { cn } from "@/utils";

import { NET_WORTH_CATEGORY_COLORS } from "./chart-colors";
import { ASSET_CATEGORIES, categoryLabel, changeDirection, periodLabel, retirementTotals } from "./logic";

type Snapshot = components["schemas"]["NetWorthSnapshot"];
type Point = components["schemas"]["NetWorthPoint"];
type User = components["schemas"]["User"];

export interface BreakdownProps {
  snapshot: Snapshot;
  users: readonly User[];
  currency: string;
}

/** Headline tiles: net worth with its change vs the previous entered period, plus assets
 * and credit card owed. The change is stated in words and with a glyph, never colour alone. */
export function NetWorthHeadline({
  snapshot,
  currency,
  previous,
}: {
  snapshot: Snapshot;
  currency: string;
  previous?: Point;
}) {
  const dir = changeDirection(snapshot.change_minor);
  const change = snapshot.change_minor ?? 0;
  const retirement = retirementTotals(snapshot);
  const comparison = snapshot.previous_period;
  return (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,15rem),1fr))] gap-3" data-testid="net-worth-headline">
      <MetricTile label="Net worth excl. retirement" value={retirement.net_worth_excluding_retirement_minor} delta={previous ? retirement.net_worth_excluding_retirement_minor - (previous.net_worth_minor - (previous.by_category.retirement ?? 0)) : null} previousPeriod={comparison} currency={currency} testId="net-worth-ex-retirement" />
      <div className="min-w-0 rounded-lg border border-border p-3 sm:p-4">
        <p className="text-xs font-medium text-muted-foreground">
          Net worth incl. retirement · {periodLabel(snapshot.period)}
        </p>
        <p className="mt-1 whitespace-nowrap text-2xl font-semibold" data-testid="net-worth-total">
          <Money tone="neutral" minorUnits={snapshot.net_worth_minor} currency={currency} />
        </p>
        <p
          className={cn(
            "mt-1 text-sm",
            dir === "up" && "text-inflow",
            dir === "down" && "text-outflow",
            (dir === "flat" || dir === "none") && "text-muted-foreground",
          )}
          data-testid="net-worth-change"
        >
          {dir === "none" || !snapshot.previous_period ? (
            "No earlier period to compare"
          ) : dir === "flat" ? (
            <>No change vs {periodLabel(snapshot.previous_period)}</>
          ) : (
            <>
              <span aria-hidden="true">{dir === "up" ? "▲" : "▼"} </span>
              {dir === "up" ? "Up " : "Down "}
              <Money
                tone="neutral"
                minorUnits={Math.abs(change)}
                currency={currency}
                className="text-current"
              />{" "}
              vs {periodLabel(snapshot.previous_period)}
            </>
          )}
        </p>
      </div>
      <MetricTile label="Assets excl. retirement" value={retirement.assets_excluding_retirement_minor} delta={previous ? retirement.assets_excluding_retirement_minor - (previous.assets_minor - (previous.by_category.retirement ?? 0)) : null} previousPeriod={comparison} currency={currency} />
      <MetricTile label="Assets incl. retirement" value={snapshot.assets_minor} delta={previous ? snapshot.assets_minor - previous.assets_minor : null} previousPeriod={comparison} currency={currency} />
      <MetricTile label="Retirement total" value={retirement.retirement_minor} delta={previous ? retirement.retirement_minor - (previous.by_category.retirement ?? 0) : null} previousPeriod={comparison} currency={currency} testId="retirement-total" />
      <MetricTile label="Credit card owed" value={snapshot.liabilities_minor} delta={previous ? snapshot.liabilities_minor - previous.liabilities_minor : null} previousPeriod={comparison} currency={currency} />
    </div>
  );
}

function MetricTile({
  label,
  value,
  delta,
  previousPeriod,
  currency,
  testId,
}: {
  label: string;
  value: number;
  delta?: number | null;
  previousPeriod: string | null;
  currency: string;
  testId?: string;
}) {
  return (
    <div className="min-w-0 rounded-lg border border-border p-3 sm:p-4">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <p className="mt-1 whitespace-nowrap text-base font-semibold">
        <Money tone="neutral" minorUnits={value} currency={currency} data-testid={testId} />
      </p>
      <p className="mt-1 text-xs text-muted-foreground">
        {!previousPeriod ? "No earlier period to compare" : delta == null ? "Previous period unavailable" : delta === 0 ? (
          <>No change vs {periodLabel(previousPeriod)}</>
        ) : (
          <>{delta > 0 ? "Up " : "Down "}<Money tone="neutral" minorUnits={Math.abs(delta)} currency={currency} /> vs {periodLabel(previousPeriod)}</>
        )}
      </p>
    </div>
  );
}

/** Per-category and per-account table. Credit card shows as a negative (it reduces net worth);
 * carried accounts say which month their balance comes from. */
export function Breakdown({ snapshot, users, currency }: BreakdownProps) {
  const owners = new Set(snapshot.accounts.map((a) => a.user_id));
  const nameOf = (id: number) => users.find((u) => u.id === id)?.name ?? `User ${id}`;
  const staleCount = snapshot.accounts.filter((a) => a.stale && a.balance_minor > 0).length;
  const retirement = retirementTotals(snapshot);

  return (
    <>
    <table className="w-full text-sm" data-testid="net-worth-breakdown">
      <caption className="sr-only">Net worth by category and account</caption>
      <thead>
        <tr className="border-b border-border text-left text-xs text-muted-foreground">
          <th scope="col" className="py-2 pr-3 font-medium">Category / account</th>
          <th scope="col" className="py-2 pr-3 text-right font-medium">Balance</th>
          <th scope="col" className="py-2 text-right font-medium">Share of assets</th>
        </tr>
      </thead>
      <tbody>
        {snapshot.categories.map((cat) => {
          const isAsset = (ASSET_CATEGORIES as readonly string[]).includes(cat.category);
          const accounts = snapshot.accounts.filter((a) => a.category === cat.category);
          const share = (minor: number) =>
            isAsset && snapshot.assets_minor > 0
              ? `${((minor / snapshot.assets_minor) * 100).toFixed(0)}%`
              : "–";
          return (
            <React.Fragment key={cat.category}>
              <tr className="border-b border-border/60 font-medium" data-testid={`category-${cat.category}`}>
                <th scope="row" className="py-2 pr-3 text-left font-medium">
                  <span
                    aria-hidden="true"
                    className="mr-2 inline-block h-2.5 w-2.5 rounded-sm"
                    style={{ background: NET_WORTH_CATEGORY_COLORS[cat.category] }}
                  />
                  {categoryLabel(cat.category)}
                  {!isAsset ? <span className="ml-1 font-normal text-muted-foreground">(owed)</span> : null}
                </th>
                <td className="py-2 pr-3 text-right">
                  <Money tone="neutral" minorUnits={cat.signed_minor} currency={currency} />
                </td>
                <td className="py-2 text-right tabular-nums text-muted-foreground">
                  {share(cat.balance_minor)}
                </td>
              </tr>
              {accounts.map((a) => (
                <tr
                  key={`${a.user_id}:${a.category}:${a.account_name}`}
                  className="border-b border-border/40 text-muted-foreground"
                >
                  <th scope="row" className="py-1.5 pr-3 pl-6 text-left font-normal">
                    {a.account_name}
                    {owners.size > 1 ? ` (${nameOf(a.user_id)})` : ""}
                    {a.stale && a.balance_minor > 0 ? (
                      <span
                        className="ml-2 rounded border border-amber-500/50 bg-amber-500/10 px-1.5 py-0.5 text-xs font-medium not-italic text-foreground"
                        data-testid={`stale-${a.account_name}`}
                      >
                        Stale: last updated {periodLabel(a.as_of)} ({a.months_old} {a.months_old === 1 ? "month" : "months"} ago)
                      </span>
                    ) : a.carried ? (
                      <span className="ml-2 text-xs italic">carried from {periodLabel(a.as_of)}</span>
                    ) : null}
                  </th>
                  <td className="py-1.5 pr-3 text-right">
                    <Money tone="neutral" minorUnits={a.signed_minor} currency={currency} />
                  </td>
                  <td className="py-1.5 text-right tabular-nums">{share(a.balance_minor)}</td>
                </tr>
              ))}
            </React.Fragment>
          );
        })}
      </tbody>
      <tfoot>
        <tr className="border-t border-border">
          <th scope="row" className="py-2 pr-3 text-left font-medium">Assets incl. retirement</th>
          <td className="py-2 pr-3 text-right">
            <Money tone="neutral" minorUnits={snapshot.assets_minor} currency={currency} />
          </td>
          <td />
        </tr>
        <tr>
          <th scope="row" className="py-1 pr-3 text-left font-medium">Assets excl. retirement</th>
          <td className="py-1 pr-3 text-right">
            <Money
              tone="neutral"
              minorUnits={retirement.assets_excluding_retirement_minor}
              currency={currency}
            />
          </td>
          <td />
        </tr>
        <tr>
          <th scope="row" className="py-1 pr-3 text-left font-medium">Retirement total</th>
          <td className="py-1 pr-3 text-right">
            <Money
              tone="neutral"
              minorUnits={retirement.retirement_minor}
              currency={currency}
            />
          </td>
          <td />
        </tr>
        <tr>
          <th scope="row" className="py-1 pr-3 text-left font-medium">Liabilities</th>
          <td className="py-1 pr-3 text-right">
            <Money tone="neutral" minorUnits={-snapshot.liabilities_minor} currency={currency} />
          </td>
          <td />
        </tr>
        <tr className="border-t border-border font-semibold">
          <th scope="row" className="py-2 pr-3 text-left font-semibold">Net worth incl. retirement</th>
          <td className="py-2 pr-3 text-right" data-testid="breakdown-net-worth">
            <Money tone="neutral" minorUnits={snapshot.net_worth_minor} currency={currency} />
          </td>
          <td />
        </tr>
        <tr className="font-semibold">
          <th scope="row" className="py-2 pr-3 text-left font-semibold">Net worth excl. retirement</th>
          <td className="py-2 pr-3 text-right">
            <Money
              tone="neutral"
              minorUnits={retirement.net_worth_excluding_retirement_minor}
              currency={currency}
            />
          </td>
          <td />
        </tr>
      </tfoot>
    </table>
    {staleCount > 0 ? (
      <p className="mt-3 text-xs text-muted-foreground" data-testid="stale-hint">
        {staleCount === 1 ? "1 account hasn't" : `${staleCount} accounts haven't`} been updated in over 3 months but still{" "}
        {staleCount === 1 ? "counts" : "count"} toward net worth. If an account is closed or was renamed, add a balance
        of 0 for it in the current month (the Add balance form); otherwise enter its latest balance.
      </p>
    ) : null}
    </>
  );
}
