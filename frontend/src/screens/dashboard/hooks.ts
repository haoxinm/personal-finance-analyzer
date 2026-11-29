import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { useStatements } from "@/api/hooks";
import { apiClient, throwIfError } from "@/api/client";

/** The subset of `SpendQuery` (§3.9) every dashboard chart shares: who, when, and which
 * currency to filter to (D5: never converted). Each hook below adds its own `group_by` /
 * `granularity` / `limit` on top, since those differ per chart and per `/api/analytics/*`
 * route (§3.12). */
export interface DashboardFilters {
  userIds?: number[];
  dateFrom?: string;
  dateTo?: string;
  currency?: string;
}

type Granularity = "day" | "week" | "month" | "quarter" | "year" | "all";

/** All accounts, used only to detect other currencies in scope (D5's banner) — the dashboard
 * does not offer per-account filtering in v1. */
export function useAccounts() {
  return useQuery({
    queryKey: ["accounts"],
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/accounts");
      throwIfError(error);
      return data ?? [];
    },
  });
}

/** `GET /api/analytics/summary` grouped by `["period", "category"]` — feeds the stacked bar. With
 * `byUser` it also groups by user (one call for every user, for the Overview's "By user" mode). */
export function useCategoryBreakdown(
  filters: DashboardFilters,
  granularity: Granularity,
  enabled = true,
  byUser = false,
) {
  return useQuery({
    enabled,
    queryKey: byUser
      ? ["dashboard", "category-breakdown", filters, granularity, "by-user"]
      : ["dashboard", "category-breakdown", filters, granularity],
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/analytics/summary", {
        params: {
          query: {
            user_ids: filters.userIds,
            date_from: filters.dateFrom,
            date_to: filters.dateTo,
            currency: filters.currency,
            granularity,
            group_by: byUser ? ["period", "category", "user"] : ["period", "category"],
          },
        },
      });
      throwIfError(error);
      return data ?? [];
    },
  });
}

/** `GET /api/analytics/summary` grouped by `["user"]` — feeds the user-comparison panel, only
 * fetched (`enabled`) when more than one user exists (P3-D's brief). */
export function useUserBreakdown(filters: DashboardFilters, enabled: boolean) {
  return useQuery({
    queryKey: ["dashboard", "user-breakdown", filters],
    enabled,
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/analytics/summary", {
        params: {
          query: {
            user_ids: filters.userIds,
            date_from: filters.dateFrom,
            date_to: filters.dateTo,
            currency: filters.currency,
            granularity: "all",
            group_by: ["user"],
          },
        },
      });
      throwIfError(error);
      return data ?? [];
    },
  });
}

/** `GET /api/analytics/timeseries` grouped by `["period"]` — feeds the trend line and the
 * trend charts. */
export function useTrend(filters: DashboardFilters, granularity: Granularity, enabled = true, byUser = false) {
  return useQuery({
    enabled,
    queryKey: byUser ? ["dashboard", "trend", filters, granularity, "by-user"] : ["dashboard", "trend", filters, granularity],
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/analytics/timeseries", {
        params: {
          query: {
            user_ids: filters.userIds,
            date_from: filters.dateFrom,
            date_to: filters.dateTo,
            currency: filters.currency,
            granularity,
            group_by: byUser ? ["period", "user"] : ["period"],
          },
        },
      });
      throwIfError(error);
      return data ?? [];
    },
  });
}

/** One range's total spend: `GET /api/analytics/summary` with `granularity: "all"` for exactly
 * `[from, to]` (inclusive), reusing the generic range support rather than a bespoke endpoint.
 * The rows (one per period bucket and currency) are summed by the caller. */
export function useRangeTotal(filters: DashboardFilters, from: string, to: string, enabled = true, byUser = false) {
  return useQuery({
    enabled,
    queryKey: byUser
      ? ["dashboard", "range-total", filters.userIds, filters.currency, from, to, "by-user"]
      : ["dashboard", "range-total", filters.userIds, filters.currency, from, to],
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/analytics/summary", {
        params: {
          query: {
            user_ids: filters.userIds,
            date_from: from,
            date_to: to,
            currency: filters.currency,
            granularity: "all",
            group_by: byUser ? ["period", "user"] : ["period"],
          },
        },
      });
      throwIfError(error);
      return data ?? [];
    },
  });
}

/** `GET /api/analytics/top-merchants`, ranked server-side (§3.12). With `byUser`, `limit` applies per
 * user and each row carries its `user`. */
export function useTopMerchants(filters: DashboardFilters, limit = 8, enabled = true, byUser = false) {
  return useQuery({
    enabled,
    queryKey: byUser
      ? ["dashboard", "top-merchants", filters, limit, "by-user"]
      : ["dashboard", "top-merchants", filters, limit],
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/analytics/top-merchants", {
        params: {
          query: {
            user_ids: filters.userIds,
            date_from: filters.dateFrom,
            date_to: filters.dateTo,
            currency: filters.currency,
            limit,
            ...(byUser ? { by_user: true } : {}),
          },
        },
      });
      throwIfError(error);
      return data ?? [];
    },
  });
}

export interface ImportAttention {
  /** Parsed statements carrying an attention flag (reconciliation mismatch, no rows, layout drift) or stuck (error, unsupported layout, ...). */
  statements: number;
  /** Files in the watched folder that failed or are not in a folder the app imports from. */
  folderProblems: number;
  total: number;
  /** Identifies exactly what is flagged, so a dismissal only holds until something new appears. */
  signature: string;
}

const ACTIONABLE_CODES = new Set(["no_transactions", "reconciliation_mismatch", "layout_drift"]);
const STUCK_STATUSES = new Set(["error", "unsupported_layout", "awaiting_extractor", "no_text_layer"]);

/**
 * What on the Import page needs a look, for the Overview's hint: statements the server flags
 * (`attention`) plus folder-import problems. Quiet by design: a failed lookup counts as zero,
 * the hint is a nudge and must never turn the Overview into an error screen.
 */
export function useImportAttention(userId?: number, enabled = true) {
  const statements = useStatements(userId);
  const problems = useQuery({
    enabled,
    queryKey: ["dashboard", "watch-problems"],
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/watch/files", {
        params: { query: { view: "problems", limit: 1 } },
      });
      throwIfError(error);
      return data?.total ?? 0;
    },
    refetchInterval: 60_000,
  });
  const attention: ImportAttention = React.useMemo(() => {
    const pairs: string[] = [];
    for (const statement of statements.data ?? []) {
      if (STUCK_STATUSES.has(statement.status)) {
        if (!statement.stuck_dismissed) pairs.push(`${statement.id}:${statement.status}`);
      }
      else if (statement.status === "parsed") {
        for (const code of statement.attention ?? []) {
          if (ACTIONABLE_CODES.has(code)) pairs.push(`${statement.id}:${code}`);
        }
      }
    }
    const flagged = new Set(pairs.map((pair) => pair.split(":")[0])).size;
    const folder = problems.data ?? 0;
    return {
      statements: flagged,
      folderProblems: folder,
      total: flagged + folder,
      signature: `${[...pairs].sort().join(",")}|${folder}`,
    };
  }, [statements.data, problems.data]);
  return { ...attention, isLoading: statements.isLoading || problems.isLoading };
}

/**
 * "Dismiss all" on the Overview's attention hint: dismisses every flag on the imported statements
 * (`POST /statements/attention-dismissals`) and every folder-import problem
 * (`POST /watch/files/dismiss-all`), then refreshes what the hint reads. Both run even if one
 * fails; the failure is thrown afterwards so the caller can say so.
 */
export function useDismissAllAttention(userId?: number) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const [statements, folder] = await Promise.all([
        apiClient.POST("/statements/attention-dismissals", {
          params: { query: { user_id: userId } },
        }),
        apiClient.POST("/watch/files/dismiss-all"),
      ]);
      throwIfError(statements.error);
      throwIfError(folder.error);
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["statements"] });
      void queryClient.invalidateQueries({ queryKey: ["watch"] });
      void queryClient.invalidateQueries({ queryKey: ["dashboard", "watch-problems"] });
    },
  });
}
