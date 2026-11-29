import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { usePersistentChoice, usePersistentIdSelection } from "./use-persistent-choice";

const ALLOWED = ["a", "b", "c"] as const;

beforeEach(() => window.localStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe("usePersistentChoice", () => {
  it("returns the fallback by default and persists a choice", () => {
    const { result } = renderHook(() => usePersistentChoice("pfa:test:one", ALLOWED, "a"));
    expect(result.current[0]).toBe("a");
    act(() => result.current[1]("b"));
    expect(result.current[0]).toBe("b");
    expect(window.localStorage.getItem("pfa:test:one")).toBe("b");
  });

  it("reads a stored value on mount", () => {
    window.localStorage.setItem("pfa:test:two", "c");
    const { result } = renderHook(() => usePersistentChoice("pfa:test:two", ALLOWED, "a"));
    expect(result.current[0]).toBe("c");
  });

  it("falls back when the stored value is not allowed", () => {
    window.localStorage.setItem("pfa:test:three", "zzz");
    const { result } = renderHook(() => usePersistentChoice("pfa:test:three", ALLOWED, "a"));
    expect(result.current[0]).toBe("a");
  });

  it("keeps two hook instances with the same key in sync", () => {
    const first = renderHook(() => usePersistentChoice("pfa:test:four", ALLOWED, "a"));
    const second = renderHook(() => usePersistentChoice("pfa:test:four", ALLOWED, "a"));
    act(() => first.result.current[1]("c"));
    expect(second.result.current[0]).toBe("c");
  });

  it("follows a storage event from another tab", () => {
    const { result } = renderHook(() => usePersistentChoice("pfa:test:five", ALLOWED, "a"));
    act(() => {
      window.localStorage.setItem("pfa:test:five", "b");
      window.dispatchEvent(new StorageEvent("storage", { key: "pfa:test:five", newValue: "b" }));
    });
    expect(result.current[0]).toBe("b");
  });

  it("still works in memory when storage throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    const { result } = renderHook(() => usePersistentChoice("pfa:test:six", ALLOWED, "a"));
    expect(result.current[0]).toBe("a");
    act(() => result.current[1]("c"));
    expect(result.current[0]).toBe("c");
  });
});

describe("usePersistentIdSelection", () => {
  const KEY = "pfa:test:ids";
  it("defaults to every available id and stores 'all' when everything is selected", () => {
    const { result } = renderHook(() => usePersistentIdSelection(KEY, [1, 2, 3]));
    expect(result.current[0]).toEqual([1, 2, 3]);
    act(() => result.current[1]([1, 2, 3]));
    expect(window.localStorage.getItem(KEY)).toBe("all");
  });

  it("persists a subset and restores it on a fresh mount", () => {
    const first = renderHook(() => usePersistentIdSelection(KEY, [1, 2, 3]));
    act(() => first.result.current[1]([3, 1]));
    expect(window.localStorage.getItem(KEY)).toBe("1,3");
    expect(first.result.current[0]).toEqual([1, 3]);
    const second = renderHook(() => usePersistentIdSelection(KEY, [1, 2, 3]));
    expect(second.result.current[0]).toEqual([1, 3]);
  });

  it("ignores ids that no longer exist and falls back to everyone when none remain", () => {
    window.localStorage.setItem(KEY, "2,99");
    expect(renderHook(() => usePersistentIdSelection(KEY, [1, 2])).result.current[0]).toEqual([2]);
    window.localStorage.setItem(KEY, "98,99");
    expect(renderHook(() => usePersistentIdSelection(KEY, [1, 2])).result.current[0]).toEqual([1, 2]);
    window.localStorage.setItem(KEY, "garbage");
    expect(renderHook(() => usePersistentIdSelection(KEY, [1, 2])).result.current[0]).toEqual([1, 2]);
  });

  it("never stores an empty selection", () => {
    const { result } = renderHook(() => usePersistentIdSelection(KEY, [1, 2]));
    act(() => result.current[1]([]));
    expect(window.localStorage.getItem(KEY)).toBe("all");
  });
});
