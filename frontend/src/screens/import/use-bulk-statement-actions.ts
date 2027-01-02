import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";

import { fetchStatement, reproposeStatement, useExtractStatement } from "./api";
import { followInBackground, useDeleteStatement, waitForStatementJob } from "./imported-statements-api";
import type { Statement } from "./types";
import { errorMessage } from "./use-safe-toast";

export type BulkStatementAction = "finish" | "delete";

const noneImporting = () => false;

export function isUnfinished(statement: Statement): boolean {
  return statement.status !== "parsed";
}

export function canFinishLocally(statement: Statement): boolean {
  return isUnfinished(statement) && statement.status !== "no_text_layer" && statement.user_id != null &&
    statement.has_pdf && !statement.pdf_missing;
}

export function useBulkStatementActions(
  userId: number | null,
  isStatementImporting: (id: number) => boolean = noneImporting,
  claim?: (id: number) => (() => void) | undefined,
  onSuccess?: (id: number) => void,
) {
  const queryClient = useQueryClient();
  const { mutateAsync: extract } = useExtractStatement();
  const { mutateAsync: remove } = useDeleteStatement();
  const [selectedIds, setSelectedIds] = React.useState<ReadonlySet<number>>(new Set());
  const [confirmation, setConfirmation] = React.useState<BulkStatementAction | null>(null);
  const [progress, setProgress] = React.useState<{ total: number; completed: number } | null>(null);
  const [outcome, setOutcome] = React.useState<{
    action: BulkStatementAction;
    succeeded: number;
    failures: { id: number; name: string; detail: string }[];
  } | null>(null);
  const active = React.useRef(false);
  const running = React.useRef(false);
  React.useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  function toggle(id: number) {
    setSelectedIds((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function run(action: BulkStatementAction, targets: readonly Statement[]) {
    if (running.current || targets.length === 0) return;
    running.current = true;
    setConfirmation(null);
    setOutcome(null);
    setProgress({ total: targets.length, completed: 0 });
    const failures: NonNullable<typeof outcome>["failures"] = [];
    let succeeded = 0;
    try {
      for (const [index, requested] of targets.entries()) {
        if (!active.current) return;
        let release: (() => void) | undefined;
        try {
          const current = await fetchStatement(requested.id);
          if (!active.current) return;
          if (!current || !isUnfinished(current) || current.user_id !== requested.user_id ||
              (userId !== null && current.user_id !== userId) || isStatementImporting(current.id)) {
            throw new Error("This statement changed. Review it before trying again.");
          }
          release = claim?.(current.id);
          if (claim && !release) throw new Error("This statement is currently importing.");

          if (action === "delete") {
            await remove({ statementId: current.id, deletePdf: false, onlyUnfinished: true });
          } else {
            if (!canFinishLocally(current)) throw new Error("This statement needs individual review.");
            const issuerId = current.issuer_id ?? (await reproposeStatement(current.id)).proposal.issuer_id;
            if (!active.current) return;
            if (issuerId == null) throw new Error("Choose an issuer using Finish import.");
            const response = await extract({
              statementId: current.id,
              body: { issuer_id: issuerId, parser_id: "auto", remember: false, local_only: true },
            });
            const job = await waitForStatementJob(response.job_id);
            void queryClient.invalidateQueries();
            if (job?.classify_job_id) void followInBackground(queryClient, job.classify_job_id);
            if (!job) throw new Error("The import result could not be confirmed. Check the statement before retrying.");
            if (job.status !== "done") throw new Error(job.error_detail || job.message || "Import did not complete.");
          }

          succeeded += 1;
          onSuccess?.(current.id);
          if (active.current) {
            setSelectedIds((previous) => {
              const next = new Set(previous);
              next.delete(requested.id);
              return next;
            });
          }
        } catch (error) {
          failures.push({ id: requested.id, name: requested.original_name || `Statement ${requested.id}`, detail: errorMessage(error) });
        } finally {
          release?.();
        }
        if (active.current) setProgress({ total: targets.length, completed: index + 1 });
      }
      if (active.current) setOutcome({ action, succeeded, failures });
    } finally {
      running.current = false;
      if (active.current) setProgress(null);
    }
  }

  return { selectedIds, setSelectedIds, toggle, confirmation, setConfirmation, progress, outcome, run };
}
