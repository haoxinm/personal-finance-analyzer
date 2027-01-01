import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";

import { apiClient, throwIfError, type components } from "@/api/client";

import { errorMessage, useSafeToast } from "./use-safe-toast";

/** Hooks of the "Folder imports" panel: PDFs put into the documents folder by hand are imported by
 * a background scan (`/api/watch/*`). */

export type WatchStatus = components["schemas"]["WatchStatus"];
export type WatchFile = components["schemas"]["WatchFile"];
export type WatchView = "recent" | "problems" | "dismissed";

const WATCH_KEY = ["watch"] as const;

function invalidateWatch(queryClient: QueryClient) {
  void queryClient.invalidateQueries({ queryKey: WATCH_KEY });
  void queryClient.invalidateQueries({ queryKey: ["dashboard", "watch-problems"] });
}

/** Poll quickly while a scan runs (so "Scanning..." ends promptly), slowly otherwise. */
export function useWatchStatus() {
  return useQuery({
    queryKey: [...WATCH_KEY, "status"],
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/watch/status");
      throwIfError(error);
      if (!data) throw new Error("The server returned no folder-import status.");
      return data;
    },
    refetchInterval: (query) => (query.state.data?.running ? 1500 : 15000),
  });
}

export function useWatchFiles(view: WatchView, userId: number | null = null) {
  return useQuery({
    queryKey: [...WATCH_KEY, "files", view, userId],
    queryFn: async () => {
      const query = { view, limit: view === "recent" ? 10 : 100, user_id: userId ?? undefined };
      const { data, error } = await apiClient.GET("/watch/files", {
        params: { query },
      });
      throwIfError(error);
      return data ?? { items: [], total: 0 };
    },
    refetchInterval: 15000,
  });
}

/** "Scan now": starts a scan in the background; the status query shows it running. */
export function useScanNow() {
  const queryClient = useQueryClient();
  const toast = useSafeToast();
  return useMutation({
    mutationFn: async () => {
      const { data, error } = await apiClient.POST("/watch/scan");
      throwIfError(error);
      if (!data) throw new Error("The server returned no answer.");
      return data;
    },
    onSuccess: (data) => {
      queryClient.setQueryData([...WATCH_KEY, "status"], data.status);
      invalidateWatch(queryClient);
    },
    onError: (error: unknown) => {
      toast({ title: "Could not start a scan", description: errorMessage(error), variant: "destructive" });
    },
  });
}

/** Retry: forget a problem so the next scan looks at the file again. */
export function useRetryWatchFile() {
  const queryClient = useQueryClient();
  const toast = useSafeToast();
  return useMutation({
    mutationFn: async (fileId: number) => {
      const { error } = await apiClient.POST("/watch/files/{file_id}/retry", {
        params: { path: { file_id: fileId } },
      });
      throwIfError(error);
    },
    onSuccess: () => {
      invalidateWatch(queryClient);
    },
    onError: (error: unknown) => {
      toast({ title: "Could not retry", description: errorMessage(error), variant: "destructive" });
    },
  });
}

/** Dismiss a failed file: hide it from "Needs attention" until the file changes. Undo is offered
 * by a toast (`undismiss`). */
export function useDismissWatchFile() {
  const queryClient = useQueryClient();
  const toast = useSafeToast();
  return useMutation({
    mutationFn: async (fileId: number) => {
      const { error } = await apiClient.POST("/watch/files/{file_id}/dismiss", {
        params: { path: { file_id: fileId } },
      });
      throwIfError(error);
    },
    onSuccess: () => {
      invalidateWatch(queryClient);
    },
    onError: (error: unknown) => {
      toast({ title: "Could not dismiss", description: errorMessage(error), variant: "destructive" });
    },
  });
}

/** Put a dismissed file back under "Needs attention" (the toast's Undo, and "Show again"). */
export function useUndismissWatchFile() {
  const queryClient = useQueryClient();
  const toast = useSafeToast();
  return useMutation({
    mutationFn: async (fileId: number) => {
      const { error } = await apiClient.POST("/watch/files/{file_id}/undismiss", {
        params: { path: { file_id: fileId } },
      });
      throwIfError(error);
    },
    onSuccess: () => {
      invalidateWatch(queryClient);
    },
    onError: (error: unknown) => {
      toast({ title: "Could not show it again", description: errorMessage(error), variant: "destructive" });
    },
  });
}

export function useDismissAllWatchFiles(userId: number | null = null) {
  const queryClient = useQueryClient();
  const toast = useSafeToast();
  return useMutation({
    mutationFn: async () => {
      const query = { user_id: userId ?? undefined };
      const { data, error } = await apiClient.POST("/watch/files/dismiss-all", { params: { query } });
      throwIfError(error);
      return data?.dismissed ?? 0;
    },
    onSuccess: () => {
      invalidateWatch(queryClient);
    },
    onError: (error: unknown) => {
      toast({ title: "Could not dismiss", description: errorMessage(error), variant: "destructive" });
    },
  });
}
