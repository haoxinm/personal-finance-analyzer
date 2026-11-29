import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as React from "react";

import { apiClient, throwIfError } from "@/api/client";

import { defaultLayout, parseLayout, serializeLayout, type Layout } from "./model";

/**
 * A user's saved Overview layout. The server (`users.dashboard_layout`, via
 * `/users/{id}/dashboard-layout`) is the source of truth, so the layout follows the user across
 * browsers. The last known layout is mirrored into `localStorage` purely so a reload paints the
 * right arrangement immediately and so the page still works when the API call fails.
 */
const CACHE_PREFIX = "pfa:overview:layout:";

function readCache(userId: number): Layout | null {
  try {
    const raw = window.localStorage.getItem(CACHE_PREFIX + userId);
    return raw ? parseLayout(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

function writeCache(userId: number, layout: Layout | null): void {
  try {
    if (layout) window.localStorage.setItem(CACHE_PREFIX + userId, JSON.stringify(serializeLayout(layout)));
    else window.localStorage.removeItem(CACHE_PREFIX + userId);
  } catch {
    // Blocked or full storage: the server copy is what matters.
  }
}

export interface DashboardLayoutState {
  /** The layout to show: the saved one, else the cached one, else the default. */
  layout: Layout;
  /** Whether the user has saved a custom layout (false = showing the default). */
  isCustom: boolean;
  save: (layout: Layout) => Promise<void>;
  reset: () => Promise<void>;
}

/** `userId === null` (no user resolved yet) yields the default layout and a no-op persistence. */
export function useDashboardLayout(userId: number | null): DashboardLayoutState {
  const queryClient = useQueryClient();
  const key = React.useMemo(() => ["dashboard-layout", userId] as const, [userId]);

  const query = useQuery({
    queryKey: key,
    enabled: userId !== null,
    queryFn: async (): Promise<Layout | null> => {
      const { data, error } = await apiClient.GET("/users/{user_id}/dashboard-layout", {
        params: { path: { user_id: userId as number } },
      });
      throwIfError(error);
      const layout = parseLayout(data?.layout);
      writeCache(userId as number, layout);
      return layout;
    },
    placeholderData: () => (userId === null ? undefined : (readCache(userId) ?? undefined)),
  });

  const saveMutation = useMutation({
    mutationFn: async (layout: Layout) => {
      const { error } = await apiClient.PUT("/users/{user_id}/dashboard-layout", {
        params: { path: { user_id: userId as number } },
        body: { layout: serializeLayout(layout) as unknown as Record<string, unknown> },
      });
      throwIfError(error);
      return layout;
    },
    onSuccess: (layout) => {
      writeCache(userId as number, layout);
      queryClient.setQueryData(key, layout);
    },
  });

  const resetMutation = useMutation({
    mutationFn: async () => {
      const { error } = await apiClient.DELETE("/users/{user_id}/dashboard-layout", {
        params: { path: { user_id: userId as number } },
      });
      throwIfError(error);
    },
    onSuccess: () => {
      writeCache(userId as number, null);
      queryClient.setQueryData(key, null);
    },
  });

  const cached = userId === null ? null : readCache(userId);
  const saved = query.data ?? (query.isError ? cached : null);

  return {
    layout: saved ?? defaultLayout(),
    isCustom: saved !== null,
    save: async (layout) => {
      if (userId === null) return;
      await saveMutation.mutateAsync(layout);
    },
    reset: async () => {
      if (userId === null) return;
      await resetMutation.mutateAsync();
    },
  };
}
