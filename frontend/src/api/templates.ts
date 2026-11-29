import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { apiClient, throwIfError, type components } from "./client";

export type ParserTemplate = components["schemas"]["ParserTemplate"];

/**
 * The built-in extractor templates with their descriptive default label and the user's own display
 * name (`GET /api/parsers`). Display names are local labels: the stable id (`layout_e_credit`) is
 * what every other API takes and what the UI keeps in a tooltip.
 */
export function useParserTemplates() {
  return useQuery({
    queryKey: ["parsers"],
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/parsers");
      throwIfError(error);
      return data ?? [];
    },
    staleTime: 60_000,
  });
}

/** What to show for a template: the user's display name, else the descriptive default label. */
export function templateLabel(template: ParserTemplate): string {
  return template.display_name ?? template.default_label;
}

/**
 * `labelFor(id)` for a template id: its display name or default label, or `null` when the list has
 * not loaded (or the id is not a known template) so the caller can fall back to the raw id.
 */
export function useTemplateLabels(): { labelFor: (parserId: string | null | undefined) => string | null } {
  const query = useParserTemplates();
  const byId = new Map((query.data ?? []).map((t) => [t.id, t]));
  return {
    labelFor: (parserId) => {
      if (!parserId) return null;
      const template = byId.get(parserId);
      return template ? templateLabel(template) : null;
    },
  };
}

export function useSetTemplateName() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, displayName }: { id: string; displayName: string }) => {
      const { data, error } = await apiClient.PUT("/parsers/{parser_id}/display-name", {
        params: { path: { parser_id: id } },
        body: { display_name: displayName },
      });
      throwIfError(error);
      return data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["parsers"] });
      void queryClient.invalidateQueries({ queryKey: ["statement-extractors"] });
    },
  });
}

export function useResetTemplateName() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const { error } = await apiClient.DELETE("/parsers/{parser_id}/display-name", {
        params: { path: { parser_id: id } },
      });
      throwIfError(error);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["parsers"] });
      void queryClient.invalidateQueries({ queryKey: ["statement-extractors"] });
    },
  });
}
