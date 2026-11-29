import { Money } from "@/components/primitives/money";
import { EmptyState } from "@/components/primitives/states";
import { UserChip } from "@/components/primitives/user-chip";
import { userChartColor } from "@/components/primitives/user-colors";

import { humanizeMerchantKey, type TopMerchantRow } from "../logic";
import { merchantsByUser, type SplitUser } from "../split";

export interface TopMerchantsByUserProps {
  rows: readonly TopMerchantRow[];
  users: readonly SplitUser[];
  currency: string;
  /** Merchants listed per user. */
  limit?: number;
}

/** Each user's own top merchants as side-by-side lists (wrapping onto more rows when narrow), the
 * bars in that user's colour. Scaled per user so a small spender's list is as legible as a big one's. */
export function TopMerchantsByUser({ rows, users, currency, limit = 5 }: TopMerchantsByUserProps) {
  const columns = merchantsByUser(rows, users, limit);
  if (columns.every((c) => c.rows.length === 0)) {
    return (
      <EmptyState
        title="No merchants yet"
        description="Top merchants will appear here once transactions are classified."
      />
    );
  }
  return (
    <div
      className="grid gap-x-5 gap-y-4"
      style={{ gridTemplateColumns: "repeat(auto-fit, minmax(11rem, 1fr))" }}
      data-testid="top-merchants-by-user"
    >
      {columns.map(({ user, rows: list }) => {
        const max = Math.max(...list.map((r) => Math.abs(r.total_minor)), 1);
        return (
          <section key={user.id} className="flex min-w-0 flex-col gap-2" aria-label={`${user.name}: top merchants`}>
            <div>
              <UserChip userId={user.id} name={user.name} size="sm" />
            </div>
            {list.length === 0 ? (
              <p className="text-sm text-muted-foreground">No merchants in this range.</p>
            ) : (
              <ol className="flex flex-col gap-1.5">
                {list.map((row) => (
                  <li key={row.merchant} className="flex flex-col gap-1">
                    <div className="flex items-baseline justify-between gap-2 text-sm">
                      <span className="min-w-0 truncate font-medium" title={row.merchant}>
                        {row.display_name || humanizeMerchantKey(row.merchant)}
                      </span>
                      <span className="shrink-0" title={`${row.txn_count} transaction${row.txn_count === 1 ? "" : "s"}`}>
                        <Money tone="neutral" minorUnits={row.total_minor} currency={currency} />
                      </span>
                    </div>
                    <div className="h-1.5 overflow-hidden rounded bg-muted">
                      <div
                        className="h-full rounded"
                        style={{
                          width: `${(Math.abs(row.total_minor) / max) * 100}%`,
                          background: userChartColor(user.id),
                        }}
                      />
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
