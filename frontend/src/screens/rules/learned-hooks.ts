import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { apiClient, throwIfError, type components } from "@/api/client";

/** Hooks for the Rules screen's Learned tab: merchant→category mappings learned from corrections. */

export type LearnedMerchant = components["schemas"]["LearnedMerchant"];
export type Rule = components["schemas"]["Rule"];

export function useLearned(includePending: boolean) {
  return useQuery({
    queryKey: ["learned", { includePending }],
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/learned", {
        params: { query: { include_pending: includePending } },
      });
      throwIfError(error);
      return data ?? [];
    },
  });
}

/** Forget what was learned for a merchant; rows already filed keep their category. */
export function useForgetLearned() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (merchantKey: string) => {
      const { error } = await apiClient.DELETE("/learned/{merchant_key}", {
        params: { path: { merchant_key: merchantKey } },
      });
      throwIfError(error);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["learned"] });
    },
  });
}

/** Turn a learned mapping into an exact user rule (the evidence is forgotten server-side). */
export function usePromoteLearned() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (merchantKey: string): Promise<Rule> => {
      const { data, error } = await apiClient.POST("/learned/{merchant_key}/promote", {
        params: { path: { merchant_key: merchantKey } },
      });
      throwIfError(error);
      if (!data) throw new Error("promote returned no body");
      return data.rule;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["learned"] });
      void queryClient.invalidateQueries({ queryKey: ["rules"] });
    },
  });
}
