import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";

import { apiClient, ApiError, throwIfError, type components } from "@/api/client";

/** Hooks for the Taxonomy tab editor: category/subcategory CRUD, reorder, archive and merge. */

export type Category = components["schemas"]["Category"];
export type Subcategory = components["schemas"]["Subcategory"];
export type CategoryImpact = components["schemas"]["CategoryImpact"];

/** Everything that displays a category or subcategory name, and so goes stale after an edit. */
const DEPENDENT_KEYS = [
  ["taxonomy"],
  ["transactions"],
  ["rules"],
  ["review"],
  ["analytics"],
  ["dashboard"],
  ["learned"],
] as const;

function invalidateTaxonomyDependents(queryClient: QueryClient): Promise<void> {
  return Promise.all(DEPENDENT_KEYS.map((queryKey) => queryClient.invalidateQueries({ queryKey }))).then(
    () => undefined,
  );
}

/** The taxonomy for the editor; `includeArchived` is part of the key, under the `["taxonomy"]` prefix. */
export function useEditableTaxonomy(includeArchived: boolean) {
  return useQuery({
    queryKey: ["taxonomy", { includeArchived }],
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/taxonomy", {
        params: { query: { include_archived: includeArchived } },
      });
      throwIfError(error);
      return data ?? [];
    },
  });
}

/** What archiving or merging a category would touch; fetched only while `key` is set. */
export function useCategoryImpact(key: string | null) {
  return useQuery({
    queryKey: ["taxonomy", "impact", key],
    enabled: key !== null,
    gcTime: 0,
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/taxonomy/categories/{key}/impact", {
        params: { path: { key: key ?? "" } },
      });
      throwIfError(error);
      if (!data) throw new Error("impact returned no body");
      return data;
    },
  });
}

export function useCreateCategory() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (body: components["schemas"]["CategoryCreate"]) => {
      const { data, error } = await apiClient.POST("/taxonomy/categories", { body });
      throwIfError(error);
      return data;
    },
    onSuccess: () => {
      void invalidateTaxonomyDependents(queryClient);
    },
  });
}

export function useUpdateCategory() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ pathKey, name, key }: { pathKey: string; name?: string; key?: string }) => {
      const { data, error } = await apiClient.PATCH("/taxonomy/categories/{key}", {
        params: { path: { key: pathKey } },
        body: { name, key },
      });
      throwIfError(error);
      return data;
    },
    onSuccess: () => {
      void invalidateTaxonomyDependents(queryClient);
    },
  });
}

export function useReorderCategories() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (keys: string[]) => {
      const { data, error } = await apiClient.POST("/taxonomy/categories/reorder", {
        body: { keys },
      });
      throwIfError(error);
      return data;
    },
    onSuccess: (_data, keys) => {
      // Show the new order immediately so a quick second move builds on it, not on stale data.
      queryClient.setQueriesData<Category[]>({ queryKey: ["taxonomy"] }, (old) =>
        Array.isArray(old) ? applyOrder(old, keys) : old,
      );
      // Returned so `isPending` lasts until the refetch lands.
      return invalidateTaxonomyDependents(queryClient);
    },
  });
}

/** Re-slot the categories named in `keys` into that order, leaving every other category in place. */
function applyOrder(categories: Category[], keys: string[]): Category[] {
  const byKey = new Map(categories.map((c) => [c.key, c]));
  const ordered = keys.map((k) => byKey.get(k)).filter((c): c is Category => c !== undefined);
  const queue = [...ordered];
  return categories.map((c) => (keys.includes(c.key) ? (queue.shift() ?? c) : c));
}

export function useArchiveCategory() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      key,
      reassignCategory,
      reassignSubcategory,
    }: {
      key: string;
      reassignCategory?: string;
      reassignSubcategory?: string;
    }) => {
      const { data, error } = await apiClient.DELETE("/taxonomy/categories/{key}", {
        params: {
          path: { key },
          query: { reassign_category: reassignCategory, reassign_subcategory: reassignSubcategory },
        },
      });
      throwIfError(error);
      return data;
    },
    onSuccess: () => {
      void invalidateTaxonomyDependents(queryClient);
    },
  });
}

export function useRestoreCategory() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (key: string) => {
      const { data, error } = await apiClient.POST("/taxonomy/categories/{key}/restore", { params: { path: { key } } });
      throwIfError(error);
      return data;
    },
    onSuccess: () => void invalidateTaxonomyDependents(queryClient),
  });
}

export function useDeleteCategoryPermanently() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (key: string) => {
      const { error } = await apiClient.DELETE("/taxonomy/categories/{key}/permanent", { params: { path: { key } } });
      throwIfError(error);
    },
    onSuccess: () => void invalidateTaxonomyDependents(queryClient),
  });
}

export function useMergeCategory() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ key, intoKey }: { key: string; intoKey: string }) => {
      const { data, error } = await apiClient.POST("/taxonomy/categories/{key}/merge", {
        params: { path: { key } },
        body: { into_key: intoKey },
      });
      throwIfError(error);
      return data;
    },
    onSuccess: () => {
      void invalidateTaxonomyDependents(queryClient);
    },
  });
}

export function useCreateSubcategory() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ categoryKey, name }: { categoryKey: string; name: string }) => {
      const { data, error } = await apiClient.POST("/taxonomy/categories/{key}/subcategories", {
        params: { path: { key: categoryKey } },
        body: { name },
      });
      throwIfError(error);
      return data;
    },
    onSuccess: () => {
      void invalidateTaxonomyDependents(queryClient);
    },
  });
}

/** Rename (`name`) and/or move (`categoryKey`) a subcategory. */
export function useUpdateSubcategory() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      id,
      name,
      categoryKey,
      key,
    }: {
      id: number;
      name?: string;
      categoryKey?: string;
      key?: string;
    }) => {
      const { data, error } = await apiClient.PATCH("/taxonomy/subcategories/{subcategory_id}", {
        params: { path: { subcategory_id: id } },
        body: { name, category_key: categoryKey, key },
      });
      throwIfError(error);
      return data;
    },
    onSuccess: () => {
      void invalidateTaxonomyDependents(queryClient);
    },
  });
}

export function useArchiveSubcategory() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, reassignToId }: { id: number; reassignToId?: number }) => {
      const { data, error } = await apiClient.DELETE("/taxonomy/subcategories/{subcategory_id}", {
        params: { path: { subcategory_id: id }, query: { reassign_to_id: reassignToId } },
      });
      throwIfError(error);
      return data;
    },
    onSuccess: () => {
      void invalidateTaxonomyDependents(queryClient);
    },
  });
}

export function useRestoreSubcategory() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: number) => {
      const { data, error } = await apiClient.POST("/taxonomy/subcategories/{subcategory_id}/restore", { params: { path: { subcategory_id: id } } });
      throwIfError(error);
      return data;
    },
    onSuccess: () => void invalidateTaxonomyDependents(queryClient),
  });
}

export function useDeleteSubcategoryPermanently() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: number) => {
      const { error } = await apiClient.DELETE("/taxonomy/subcategories/{subcategory_id}/permanent", { params: { path: { subcategory_id: id } } });
      throwIfError(error);
    },
    onSuccess: () => void invalidateTaxonomyDependents(queryClient),
  });
}

/** A readable message for a failed taxonomy call (400/404/409 `detail`). */
export function taxonomyErrorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  return err instanceof Error ? err.message : String(err);
}
