import { useQuery } from "@tanstack/react-query";

import { ApiError, apiClient } from "@/api/client";

import type { CustomQueryResult } from "./format";
import type { QueryAst } from "./lang";

/** The dashboard's own filters, which bound every custom panel. */
export interface CustomScope {
  currency: string;
  userIds?: number[];
  dateFrom?: string;
  dateTo?: string;
}

function messageOf(error: unknown): string {
  const detail = typeof error === "object" && error !== null && "detail" in error ? (error as { detail: unknown }).detail : error;
  if (typeof detail === "string") return detail;
  // A schema-level rejection (422 with a list): the text is not meant for people.
  return "The server could not accept this query.";
}

/**
 * Runs a parsed query through `POST /api/analytics/query`. A rejected query (an unknown category,
 * a limit hit) surfaces as the server's own sentence; it is never retried, since the same query
 * would be rejected again.
 */
export function useCustomQuery(ast: QueryAst | null, scope: CustomScope, enabled = true) {
  return useQuery<CustomQueryResult, Error>({
    enabled: enabled && ast !== null,
    retry: false,
    queryKey: ["dashboard", "custom-query", ast, scope],
    queryFn: async () => {
      const { data, error } = await apiClient.POST("/analytics/query", {
        body: {
          query: ast as QueryAst,
          scope: {
            currency: scope.currency,
            user_ids: scope.userIds ?? null,
            date_from: scope.dateFrom ?? null,
            date_to: scope.dateTo ?? null,
          },
        },
      });
      if (error !== undefined && error !== null) throw new ApiError(messageOf(error), error);
      if (!data) throw new Error("The server returned no result.");
      return data;
    },
  });
}
