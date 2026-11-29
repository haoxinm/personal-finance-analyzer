import * as React from "react";

/**
 * A per-browser viewing preference (e.g. which chart type a card shows) kept in `localStorage`.
 *
 * Built on `useSyncExternalStore` over a module-level listener registry plus the `storage` event,
 * so every component using the same key (both panes in compare mode) switches together and other
 * tabs follow. Every storage access is wrapped in try/catch; when storage is unavailable the
 * choice still works for this page load via an in-memory copy. A stored value outside `allowed`
 * falls back to `fallback`.
 */
const listeners = new Map<string, Set<() => void>>();
const memory = new Map<string, string>();

function notify(key: string): void {
  listeners.get(key)?.forEach((listener) => listener());
}

function readRaw(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return memory.get(key) ?? null;
  }
}

function subscribeTo(key: string, callback: () => void): () => void {
  let set = listeners.get(key);
  if (!set) {
    set = new Set();
    listeners.set(key, set);
  }
  set.add(callback);
  const onStorage = (event: StorageEvent) => {
    if (event.key === key || event.key === null) callback();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    set.delete(callback);
    window.removeEventListener("storage", onStorage);
  };
}

/** The raw stored string for `key` (null when unset) and a setter; the shared core of the hooks
 * below. Same storage, in-memory fallback and cross-component/tab sync as `usePersistentChoice`. */
export function usePersistentRaw(key: string): [string | null, (value: string) => void] {
  const subscribe = React.useCallback((cb: () => void) => subscribeTo(key, cb), [key]);
  const getSnapshot = React.useCallback(() => readRaw(key), [key]);
  const raw = React.useSyncExternalStore(subscribe, getSnapshot, () => null);
  const setValue = React.useCallback(
    (next: string) => {
      memory.set(key, next);
      try {
        window.localStorage.setItem(key, next);
      } catch {
        // Blocked or full storage: the in-memory copy keeps this page load consistent.
      }
      notify(key);
    },
    [key],
  );
  return [raw, setValue];
}

export function usePersistentChoice<T extends string>(
  key: string,
  allowed: readonly T[],
  fallback: T,
): [T, (value: T) => void] {
  const [raw, setValue] = usePersistentRaw(key);
  const value = (allowed as readonly string[]).includes(raw ?? "") ? (raw as T) : fallback;
  return [value, setValue];
}

/** Stored form of a set of ids: `"all"` (the default, also for an empty or unreadable value) or
 * a comma-separated list. */
export function parseIdSelection(raw: string | null): number[] | null {
  if (!raw || raw === "all") return null;
  const ids = raw.split(",").map(Number).filter((n) => Number.isInteger(n));
  return ids.length > 0 ? ids : null;
}

/**
 * A persisted subset of ids (e.g. which users a comparison includes). Returns the selected ids
 * restricted to `available` (ids that no longer exist are ignored; an empty result falls back to
 * everyone) and a setter. Selecting everything is stored as "all", so users added later join
 * the default.
 */
export function usePersistentIdSelection(
  key: string,
  available: readonly number[],
): [number[], (ids: readonly number[]) => void] {
  const [raw, setRaw] = usePersistentRaw(key);
  const stored = parseIdSelection(raw);
  const selected = React.useMemo(() => {
    const kept = stored ? available.filter((id) => stored.includes(id)) : [];
    return kept.length > 0 ? kept : [...available];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [raw, available.join(",")]);
  const set = React.useCallback(
    (ids: readonly number[]) => {
      const chosen = available.filter((id) => ids.includes(id));
      setRaw(chosen.length === 0 || chosen.length === available.length ? "all" : chosen.join(","));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [setRaw, available.join(",")],
  );
  return [selected, set];
}
