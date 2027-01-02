import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { apiClient, throwIfError } from "@/api/client";
import { validatePattern, type RuleMatchType } from "./rule-matching";

export interface RuleMatchPreview {
  matchCount: number;
  searchedCount: number;
  truncated: boolean;
  loading: boolean;
  patternError?: string;
}

/** The server uses the same matcher as classification, including bounded regex evaluation. */
export function useRuleMatchPreview(pattern: string, matchType: RuleMatchType, enabled = true, ownerId?: number): RuleMatchPreview {
  const [debounced, setDebounced] = React.useState(pattern);
  React.useEffect(() => {
    const handle = setTimeout(() => setDebounced(pattern), 300);
    return () => clearTimeout(handle);
  }, [pattern]);
  const validation = validatePattern(debounced, matchType);
  const query = useQuery({
    queryKey: ["rule-match-preview", debounced, matchType, ownerId],
    enabled: enabled && validation.valid,
    queryFn: async () => {
      const { data, error } = await apiClient.POST("/rules/match-preview", { body: { pattern: debounced, match_type: matchType, ...(ownerId !== undefined ? { user_id: ownerId } : {}) } });
      throwIfError(error);
      return data;
    },
  });
  return {
    matchCount: query.data?.matches ?? 0,
    searchedCount: query.data?.searched ?? 0,
    truncated: false,
    loading: enabled && validation.valid && (query.isLoading || pattern !== debounced),
    patternError: validation.error ?? (query.isError ? "Could not check matches." : undefined),
  };
}
