import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import * as React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { apiClient } from "@/api/client";

import { useDismissAllAttention } from "./hooks";

vi.mock("@/api/client", async () => {
  const actual = await vi.importActual<typeof import("@/api/client")>("@/api/client");
  return { ...actual, apiClient: { GET: vi.fn(), POST: vi.fn() } };
});

const post = apiClient.POST as unknown as ReturnType<typeof vi.fn>;

function wrapper({ children }: { children: React.ReactNode }) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

describe("useDismissAllAttention", () => {
  beforeEach(() => {
    post.mockReset();
  });

  it("dismisses only what the banner counts, for the selected user", async () => {
    post.mockResolvedValue({ data: {}, error: undefined });
    const { result } = renderHook(() => useDismissAllAttention(7), { wrapper });
    await act(async () => {
      await result.current.mutateAsync();
    });
    const statements = post.mock.calls.find(([path]) => path === "/statements/attention-dismissals");
    expect(statements?.[1]).toEqual({
      params: {
        query: {
          user_id: 7,
          codes: [
            "no_transactions",
            "reconciliation_mismatch",
            "layout_drift",
            "error",
            "unsupported_layout",
            "awaiting_extractor",
            "no_text_layer",
          ],
        },
      },
    });
    expect(post).toHaveBeenCalledWith("/watch/files/dismiss-all", { params: { query: { user_id: 7 } } });
  });

  it("runs both calls even when one rejects, then reports the failure", async () => {
    post.mockImplementation((path: string) =>
      path === "/statements/attention-dismissals"
        ? Promise.reject(new Error("network down"))
        : Promise.resolve({ data: {}, error: undefined }),
    );
    const { result } = renderHook(() => useDismissAllAttention(), { wrapper });
    act(() => {
      result.current.mutate();
    });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(post).toHaveBeenCalledTimes(2);
    expect((result.current.error as Error).message).toBe("network down");
  });

  it("reports a failed folder call after the statements call succeeded", async () => {
    post.mockImplementation((path: string) =>
      Promise.resolve(path === "/watch/files/dismiss-all" ? { data: undefined, error: { detail: "boom" } } : { data: {}, error: undefined }),
    );
    const { result } = renderHook(() => useDismissAllAttention(), { wrapper });
    act(() => {
      result.current.mutate();
    });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(post).toHaveBeenCalledTimes(2);
  });
});
