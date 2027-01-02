import { useQueryClient } from "@tanstack/react-query";
import * as React from "react";

import { useToast } from "@/components/ui/use-toast";
import { invalidateAfterRowChange } from "@/screens/transactions/api";

import { acceptReview, fetchNeedsReviewQueue, undoReview } from "./api";
import type { Transaction, UndoEntry } from "./types";

interface CategoryPick {
  categoryKey: string;
  subcategoryKey: string;
}

interface StagedPick extends Partial<CategoryPick> {
  kind?: Transaction["kind"];
}

/** A one-click suggestion (`SuggestionChips`) applied to the current row. */
export interface SuggestionPick extends CategoryPick {
  /** A rule's kind override, applied together with the category. */
  kind?: Transaction["kind"];
}

export interface UseReviewQueueResult {
  status: "loading" | "error" | "ready";
  error: unknown;
  queue: Transaction[];
  index: number;
  current: Transaction | null;
  isMutating: boolean;
  canUndo: boolean;
  /** Moves the cursor to the next transaction in the queue (the `j` key). Clamped at the end. */
  next: () => void;
  /** Moves the cursor to the previous transaction (the `k` key). Clamped at the start. */
  previous: () => void;
  /** Stages a category/subcategory pick for the current transaction, without saving it yet. */
  stage: (categoryKey: string, subcategoryKey: string) => void;
  /** Stages a kind for the current transaction, without saving it yet. */
  stageKind: (kind: Transaction["kind"]) => void;
  stagedForCurrent: StagedPick | undefined;
  /** The other queue rows from the same merchant as the current one (same non-empty
   * `merchant_key`): what "apply to the rest" would also categorize. */
  similarForCurrent: Transaction[];
  /** Whether an accept also applies to `similarForCurrent` (default on). */
  applyToSimilar: boolean;
  setApplyToSimilar: (apply: boolean) => void;
  /**
   * Accepts the current transaction: the staged pick if one was made, otherwise whatever
   * category the cascade already proposed — and, when `applyToSimilar` is on, the same for the
   * merchant's other queue rows. Optimistically removes the current row from the queue; on a
   * failed request it is reinserted at its original position and the user is told why (rollback).
   * `createRule` mirrors the `r` key — "always categorize this merchant this way" (§P3-B) — via
   * `POST /review/accept`'s `create_rule`. `suggestion` is a click on one of the row's suggestion
   * chips: it is accepted as a one-time edit of *this row only* (never the merchant's other rows,
   * never a rule), over any staged pick, and goes on the same undo stack.
   */
  accept: (options?: { createRule?: boolean; suggestion?: SuggestionPick }) => Promise<void>;
  /**
   * Reverts the single most recent `accept` through the server's undo token: every row it touched
   * returns to its previous category (or to none), `needs_review` flag and kind, and the
   * rule it created (an "always categorize" accept) is removed or restored. The rows return to the queue
   * where they were, and survive a reload because the server state is genuinely restored.
   */
  undo: () => Promise<void>;
  refetch: () => void;
  /** Puts a server-corrected row (after "Edit details…") back in place; a row the server no longer
   * flags for review leaves the queue. */
  replaceRow: (updated: Transaction) => void;
}

/**
 * Drives the review queue: loads every `needs_review` transaction (`fetchNeedsReviewQueue`,
 * `api.ts`) and manages the session's local cursor, staged category picks, optimistic
 * accept/undo, and the undo stack that `index.tsx` wires to the `u` key.
 *
 * The queue lives in local component state rather than the TanStack Query cache: once loaded,
 * accept/undo mutate this array directly (removing or reinserting rows) so the visible order and
 * cursor position survive a rollback exactly, which a query-cache `setQueryData` dance over a
 * paginated, client-filtered list would not do cleanly.
 */
export function useReviewQueue(userIds?: number[], enabled = true): UseReviewQueueResult {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [queue, setQueue] = React.useState<Transaction[]>([]);
  const [status, setStatus] = React.useState<"loading" | "error" | "ready">("loading");
  const [error, setError] = React.useState<unknown>(null);
  const [index, setIndex] = React.useState(0);
  const [staged, setStaged] = React.useState<Record<number, StagedPick>>({});
  const [isMutating, setIsMutating] = React.useState(false);
  const [canUndo, setCanUndo] = React.useState(false);
  const [applyToSimilar, setApplyToSimilar] = React.useState(true);
  const undoStack = React.useRef<UndoEntry[]>([]);

  // Stable dependency: callers pass a fresh array each render.
  const userKey = userIds?.join(",");

  const load = React.useCallback(() => {
    setStatus("loading");
    setError(null);
    fetchNeedsReviewQueue(userKey === undefined ? undefined : userKey.split(",").map(Number))
      .then((items) => {
        setQueue(items);
        setIndex(0);
        setStaged({});
        undoStack.current = [];
        setCanUndo(false);
        setStatus("ready");
      })
      .catch((caught: unknown) => {
        setError(caught);
        setStatus("error");
      });
  }, [userKey]);

  React.useEffect(() => {
    if (enabled) load();
  }, [load, enabled]);

  // Keep the cursor in range as the queue shrinks (an accept removes its row).
  React.useEffect(() => {
    setIndex((i) => Math.min(i, Math.max(queue.length - 1, 0)));
  }, [queue.length]);

  const current = queue[index] ?? null;

  const similarForCurrent = React.useMemo(
    () =>
      current && current.merchant_key !== ""
        ? queue.filter((t) => t.id !== current.id && t.merchant_key === current.merchant_key)
        : [],
    [queue, current],
  );

  const next = React.useCallback(() => {
    setIndex((i) => Math.min(i + 1, Math.max(queue.length - 1, 0)));
  }, [queue.length]);

  const previous = React.useCallback(() => {
    setIndex((i) => Math.max(i - 1, 0));
  }, []);

  const stage = React.useCallback(
    (categoryKey: string, subcategoryKey: string) => {
      if (!current) return;
      setStaged((prev) => ({
        ...prev,
        [current.id]: { ...prev[current.id], categoryKey, subcategoryKey },
      }));
    },
    [current],
  );

  const stageKind = React.useCallback(
    (kind: Transaction["kind"]) => {
      if (!current) return;
      setStaged((prev) => ({
        ...prev,
        [current.id]: { ...prev[current.id], kind: kind === current.kind ? undefined : kind },
      }));
    },
    [current],
  );

  // Accepting or undoing changes categories, kinds and (via a rule) possibly other rows, so the
  // Transactions grid and every analytics view that is cached elsewhere in the app are stale.
  const invalidateClassificationQueries = React.useCallback(() => {
    invalidateAfterRowChange(queryClient);
  }, [queryClient]);

  const accept = React.useCallback(
    async ({
      createRule = false,
      suggestion,
    }: { createRule?: boolean; suggestion?: SuggestionPick } = {}) => {
      const txn = current;
      if (!txn) return;
      const pick = suggestion ?? staged[txn.id];
      const categoryKey = pick?.categoryKey ?? txn.category_key;
      const subcategoryKey = pick?.subcategoryKey ?? txn.subcategory_key;
      if (!categoryKey || !subcategoryKey) {
        toast({
          title: "Pick a category first",
          description: "Press a number key to choose one, then Enter or r.",
          variant: "destructive",
        });
        return;
      }

      const snapshot = txn;
      const queueIndexAtAccept = index;
      const similar = applyToSimilar && suggestion === undefined ? similarForCurrent : [];
      const positions = new Map(queue.map((t, position) => [t.id, position]));

      // Optimistic: the row leaves the queue immediately.
      setQueue((prevQueue) => prevQueue.filter((t) => t.id !== txn.id));
      setIsMutating(true);
      try {
        const result = await acceptReview({
          transactionId: txn.id,
          categoryKey,
          subcategoryKey,
          createRule,
          similarIds: similar.map((t) => t.id),
          kind: pick?.kind,
        });
        // The server skips any row that no longer qualifies; only the applied ones leave the queue.
        const applied = new Set(result.similar_ids);
        setQueue((prevQueue) => prevQueue.filter((t) => !applied.has(t.id)));
        const appliedRows = similar.filter((t) => applied.has(t.id));
        undoStack.current = [
          ...undoStack.current,
          {
            undo: result.undo,
            removed: [
              { queueIndex: queueIndexAtAccept, transaction: snapshot },
              ...appliedRows.map((t) => ({ queueIndex: positions.get(t.id) ?? 0, transaction: t })),
            ].sort((a, b) => a.queueIndex - b.queueIndex),
          },
        ];
        setCanUndo(true);
        invalidateClassificationQueries();
        setStaged((prev) => {
          const rest = { ...prev };
          delete rest[txn.id];
          for (const id of applied) delete rest[id];
          return rest;
        });
        toast({
          title: createRule
            ? "Accepted — rule created"
            : suggestion
              ? "Applied suggestion — this transaction only"
              : "Accepted",
          description:
            appliedRows.length > 0
              ? `Applied to ${appliedRows.length} more from this merchant. Press u to undo.`
              : undefined,
          variant: "success",
        });
      } catch (caught) {
        // Rollback: put the row back exactly where it was.
        setQueue((prevQueue) => {
          const restored = [...prevQueue];
          restored.splice(Math.min(queueIndexAtAccept, restored.length), 0, snapshot);
          return restored;
        });
        setIndex(queueIndexAtAccept);
        toast({
          title: "Could not save — restored to the queue",
          description: caught instanceof Error ? caught.message : undefined,
          variant: "destructive",
        });
      } finally {
        setIsMutating(false);
      }
    },
    [
      current,
      index,
      staged,
      queue,
      applyToSimilar,
      similarForCurrent,
      toast,
      invalidateClassificationQueries,
    ],
  );

  const undo = React.useCallback(async () => {
    const entry = undoStack.current.at(-1);
    if (!entry) return;
    setIsMutating(true);
    try {
      const outcome = await undoReview(entry.undo);
      undoStack.current = undoStack.current.slice(0, -1);
      setCanUndo(undoStack.current.length > 0);
      invalidateClassificationQueries();
      // A row edited elsewhere since the accept was left as the user set it: it stays out of the
      // queue instead of being reverted and re-queued.
      const skipped = new Set(outcome.skipped);
      const reinstated = entry.removed.filter(({ transaction }) => !skipped.has(transaction.id));
      setQueue((prevQueue) => {
        // Ascending original positions put each row back where it sat before the accept.
        const restored = [...prevQueue];
        for (const { queueIndex, transaction } of reinstated) {
          restored.splice(Math.min(queueIndex, restored.length), 0, transaction);
        }
        return restored;
      });
      setIndex(reinstated[0]?.queueIndex ?? entry.removed[0]?.queueIndex ?? 0);
      const notes: string[] = [];
      if (outcome.skipped.length > 0) {
        notes.push(
          `${outcome.skipped.length} transaction${outcome.skipped.length === 1 ? " was" : "s were"} edited since, so ${outcome.skipped.length === 1 ? "it was" : "they were"} left as you set ${outcome.skipped.length === 1 ? "it" : "them"}.`,
        );
      }
      if (outcome.ruleSkipped) notes.push("The rule was changed since, so it was left alone.");
      toast({
        title:
          outcome.restored === 0
            ? "Nothing to undo"
            : reinstated.length > 1
              ? `Undone — ${reinstated.length} transactions restored`
              : "Undone",
        description: notes.length > 0 ? notes.join(" ") : undefined,
      });
    } catch (caught) {
      toast({
        title: "Undo failed",
        description: caught instanceof Error ? caught.message : undefined,
        variant: "destructive",
      });
    } finally {
      setIsMutating(false);
    }
  }, [toast, invalidateClassificationQueries]);

  const replaceRow = React.useCallback(
    (updated: Transaction) => {
      setQueue((prev) =>
        updated.needs_review
          ? prev.map((t) => (t.id === updated.id ? { ...t, ...updated, candidates: t.candidates } : t))
          : prev.filter((t) => t.id !== updated.id),
      );
      invalidateClassificationQueries();
    },
    [invalidateClassificationQueries],
  );

  return {
    status,
    error,
    queue,
    index,
    current,
    isMutating,
    canUndo,
    next,
    previous,
    stage,
    stageKind,
    stagedForCurrent: current ? staged[current.id] : undefined,
    similarForCurrent,
    applyToSimilar,
    setApplyToSimilar,
    accept,
    undo,
    refetch: load,
    replaceRow,
  };
}
