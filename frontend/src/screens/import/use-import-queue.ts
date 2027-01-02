import type { QueryClient } from "@tanstack/react-query";
import * as React from "react";

import type { JobEvent } from "@/hooks/use-job-progress";

import {
  fetchJob,
  fetchNeedsReviewCount,
  fetchStatement,
  pollClassifyJobNeedsReview,
} from "./api";
import { isSkipConfirmForIssuer } from "./storage";
import type { components } from "@/api/client";
import type { ExtractorChoice, ExtractorProposal, ImportItem, ImportItemStatus, Issuer, Statement } from "./types";

/** A parser/spec is a "confident" proposal (§2f.2: "the parser's `detect_score` is >= 0.8")
 * worth pre-selecting and importable in one click. Mirrors the backend's own
 * `CONFIDENT_SCORE_THRESHOLD` (`ingest/pipeline.py`) so the UI's definition of "confident"
 * matches the one that already decided whether to resolve an issuer at all. */
export const CONFIDENT_SCORE_THRESHOLD = 0.8;

function newClientId(): string {
  return `import-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** The extractor a fresh proposal implies, before any user override. */
export function extractorChoiceFromProposal(proposal: {
  layout_spec_id: number | null;
  parser_id: string | null;
}): ExtractorChoice | null {
  if (proposal.layout_spec_id !== null) {
    return { kind: "spec", layoutSpecId: proposal.layout_spec_id };
  }
  if (proposal.parser_id !== null) {
    return { kind: "parser", parserId: proposal.parser_id };
  }
  return null;
}

/** What can actually be run: a remembered LLM needs the LLM configured, a remembered spec must be
 * an approved layout of the issuer. Omitted: nothing is checked. */
export interface ExtractorAvailability {
  llmConfigured: boolean;
  approvedSpecIds: ReadonlySet<number>;
}

/** The extractor to offer when the user switches issuer: what that issuer remembered (its
 * `default_spec_id`, or `default_parser_id` including "auto"), else the original built-in template
 * guess (layout detection is issuer-agnostic), else nothing. An issuer's approved spec is not
 * preferred merely for existing: the template guess wins unless the issuer remembered the spec.
 * A remembered choice that cannot be run (see `ExtractorAvailability`) is skipped for the guess. */
export function extractorChoiceForIssuer(
  issuerId: number,
  issuers: readonly Pick<Issuer, "id" | "default_spec_id" | "default_parser_id">[],
  fallbackParserId: string | null,
  availability?: ExtractorAvailability,
): ExtractorChoice | null {
  const issuer = issuers.find((i) => i.id === issuerId);
  if (issuer?.default_spec_id != null) {
    if (!availability || availability.approvedSpecIds.has(issuer.default_spec_id)) {
      return { kind: "spec", layoutSpecId: issuer.default_spec_id };
    }
  } else if (issuer?.default_parser_id) {
    if (issuer.default_parser_id !== "llm" || !availability || availability.llmConfigured) {
      return { kind: "parser", parserId: issuer.default_parser_id };
    }
  }
  if (fallbackParserId !== null) return { kind: "parser", parserId: fallbackParserId };
  return null;
}

function statusFromStatement(statement: Statement): ImportItemStatus {
  switch (statement.status) {
    case "parsed":
      return "parsed";
    case "no_text_layer":
      return "no_text_layer";
    case "unsupported_layout":
      return "unsupported_layout";
    case "error":
      return "error";
    default:
      return "awaiting_extractor";
  }
}

type Job = components["schemas"]["Job"];

const LLM_CHOICE: ExtractorChoice = { kind: "parser", parserId: "llm" };

/** Applies a (re)loaded statement to `item`. A statement that failed to parse — or one re-proposed
 * after such a failure — is a retryable warning. A new failed attempt can offer the LLM when
 * configured; a reopened failure keeps the freshly proposed alternative for review. */
function applyStatement(item: ImportItem, statement: Statement, llmConfigured: boolean): ImportItem {
  const failed =
    statement.status === "unsupported_layout" ||
    statement.status === "error" ||
    (statement.status === "awaiting_extractor" && Boolean(statement.error_detail));
  if (!failed) {
    return {
      ...item,
      statement,
      status: statusFromStatement(statement),
      errorMessage: statement.error_detail ?? undefined,
      failure: undefined,
    };
  }
  const llm = item.attemptedLlm === true;
  return {
    ...item,
    statement,
    status: "awaiting_extractor",
    errorMessage: undefined,
    failure: {
      detail: statement.error_detail ?? "unknown error",
      llm,
      // Reopened server-side by a re-upload: the failure is from an earlier session/attempt.
      ...(!item.jobId ? { previous: true } : {}),
    },
    extractorChoice: !llm && llmConfigured && item.jobId && statement.status !== "awaiting_extractor" ? LLM_CHOICE : item.extractorChoice,
  };
}

/** `item` with a fresh proposal applied (what a new upload of the same file would show): issuer,
 * extractor, proposal and statement are replaced; the pages, "remember" and any earlier failure
 * stay. A touched item keeps its own choice and only records the proposal as a suggestion when it
 * is a remembered one that differs. Legacy reopened failures retain their retry choice too. */
export function applyRefreshedProposal(item: ImportItem, statement: Statement, proposal: ExtractorProposal): ImportItem {
  if (item.status !== "awaiting_extractor") return item;
  const extractorChoice = extractorChoiceFromProposal(proposal);
  if (item.choiceTouched || (item.failure !== undefined && item.statement?.status === "awaiting_extractor")) {
    const differs = !sameChoice(item.extractorChoice, extractorChoice) || item.issuerId !== proposal.issuer_id;
    return {
      ...item,
      statement,
      suggestedChoice:
        proposal.remembered && differs ? { issuerId: proposal.issuer_id, extractorChoice, proposal } : undefined,
    };
  }
  return { ...item, statement, proposal, issuerId: proposal.issuer_id, extractorChoice, suggestedChoice: undefined };
}

function sameChoice(a: ExtractorChoice | null, b: ExtractorChoice | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.kind !== b.kind) return false;
  return a.kind === "spec" ? a.layoutSpecId === (b as typeof a).layoutSpecId : a.parserId === (b as typeof a).parserId;
}

/** Other items still waiting for the user's extractor decision that a change to `issuerId`'s
 * remembered choice (or to the issuer list) could affect, including a previously misidentified issuer. */
export function pendingPeers(items: readonly ImportItem[], sourceClientId: string, issuerId: number | null, includeOtherIssuers = false): ImportItem[] {
  return items.filter(
    (item) =>
      item.clientId !== sourceClientId &&
      item.status === "awaiting_extractor" &&
      item.statementId !== undefined &&
      (includeOtherIssuers || item.issuerId === issuerId || item.issuerId === null),
  );
}

export type Action =
  | { type: "files_queued"; items: ImportItem[] }
  | {
      type: "upload_succeeded";
      clientId: string;
      statement: Statement;
      proposal: ImportItem["proposal"];
      duplicate?: boolean;
      llmConfigured?: boolean;
    }
  | { type: "upload_failed"; clientId: string; message: string }
  | { type: "issuer_selected"; clientId: string; issuerId: number | null; extractorChoice: ExtractorChoice | null }
  | { type: "extractor_selected"; clientId: string; extractorChoice: ExtractorChoice }
  | { type: "pages_selected"; clientId: string; pages: number[] | null }
  | { type: "remember_toggled"; clientId: string; remember: boolean }
  | { type: "proposal_refreshed"; clientId: string; statement: Statement; proposal: ExtractorProposal }
  | { type: "suggestion_applied"; clientId: string }
  | { type: "extract_started"; clientId: string; jobId: string }
  | { type: "extract_failed"; clientId: string; message: string }
  | { type: "job_event"; clientId: string; event: JobEvent }
  | { type: "statement_refreshed"; clientId: string; statement: Statement; llmConfigured?: boolean }
  | { type: "needs_review_counted"; clientId: string; count: number | undefined }
  | { type: "statement_handled_in_bulk"; statementId: number }
  | { type: "import_counted"; clientId: string; inserted: number; skippedDuplicates: number; absorbedManual?: number };

function reducer(items: ImportItem[], action: Action): ImportItem[] {
  const patch = (clientId: string, fn: (item: ImportItem) => ImportItem): ImportItem[] =>
    items.map((item) => (item.clientId === clientId ? fn(item) : item));

  switch (action.type) {
    case "files_queued":
      return [...items, ...action.items];

    case "upload_failed":
      return patch(action.clientId, (item) => ({
        ...item,
        status: "upload_failed",
        errorMessage: action.message,
      }));

    case "upload_succeeded":
      return patch(action.clientId, (item) =>
        applyStatement(
          {
            ...item,
            statementId: action.statement.id,
            duplicate: action.duplicate ?? false,
            proposal: action.proposal,
            selectedPages: action.statement.selected_pages ?? null,
            issuerId: action.proposal?.issuer_id ?? null,
            extractorChoice: action.proposal ? extractorChoiceFromProposal(action.proposal) : null,
          },
          action.statement,
          action.llmConfigured ?? false,
        ),
      );

    case "issuer_selected":
      return patch(action.clientId, (item) => ({
        ...item,
        issuerId: action.issuerId,
        extractorChoice: action.extractorChoice,
        remember: action.issuerId === item.issuerId ? item.remember : false,
        choiceTouched: true,
      }));

    case "extractor_selected":
      return patch(action.clientId, (item) => ({ ...item, extractorChoice: action.extractorChoice, choiceTouched: true }));

    case "pages_selected":
      return patch(action.clientId, (item) => ({ ...item, selectedPages: action.pages }));

    case "remember_toggled":
      return patch(action.clientId, (item) => ({ ...item, remember: action.remember }));

    case "proposal_refreshed":
      return patch(action.clientId, (item) => applyRefreshedProposal(item, action.statement, action.proposal));

    case "suggestion_applied":
      return patch(action.clientId, (item) =>
        item.suggestedChoice
          ? {
              ...item,
              issuerId: item.suggestedChoice.issuerId,
              extractorChoice: item.suggestedChoice.extractorChoice,
              proposal: item.suggestedChoice.proposal,
              choiceTouched: false,
              suggestedChoice: undefined,
            }
          : item,
      );

    case "extract_started":
      return patch(action.clientId, (item) => ({
        ...item,
        status: "extracting",
        jobId: action.jobId,
        errorMessage: undefined,
        failure: undefined,
        attemptedLlm: isLlmChoice(item.extractorChoice),
      }));

    case "extract_failed":
      return patch(action.clientId, (item) => ({
        ...item,
        status: "awaiting_extractor",
        errorMessage: action.message,
      }));

    case "job_event":
      return patch(action.clientId, (item) => ({ ...item, jobEvent: action.event }));

    case "statement_refreshed":
      return patch(action.clientId, (item) =>
        applyStatement(item, action.statement, action.llmConfigured ?? false),
      );

    case "needs_review_counted":
      return patch(action.clientId, (item) => ({ ...item, needsReviewCount: action.count }));

    case "statement_handled_in_bulk":
      return items.filter((item) => item.statementId !== action.statementId);

    case "import_counted":
      return patch(action.clientId, (item) => ({
        ...item,
        insertedCount: action.inserted,
        skippedDuplicates: action.skippedDuplicates,
        absorbedManual: action.absorbedManual,
      }));

    default:
      return items;
  }
}

export interface UseImportQueueResult {
  items: ImportItem[];
  /** Queue newly dropped/picked files for `userId`; returns their assigned `clientId`s so the
   * caller can kick off the upload for each. */
  queueFiles: (files: File[], userId: number) => string[];
  dispatch: React.Dispatch<Action>;
}

/**
 * Owns the Import screen's per-file state machine (`types.ts`'s `ImportItem`). Pure reducer plus
 * a thin `queueFiles` convenience — the actual network calls (upload, extract, job polling,
 * needs-review counting) are orchestrated by `index.tsx`, which dispatches the results here so
 * this hook stays a plain, easily-tested state container.
 */
export function useImportQueue(): UseImportQueueResult {
  const [items, dispatch] = React.useReducer(reducer, []);

  const queueFiles = React.useCallback((files: File[], userId: number): string[] => {
    const newItems: ImportItem[] = files.map((file) => ({
      clientId: newClientId(),
      fileName: file.name,
      userId,
      status: "uploading",
      issuerId: null,
      extractorChoice: null,
      remember: true,
    }));
    dispatch({ type: "files_queued", items: newItems });
    return newItems.map((item) => item.clientId);
  }, []);

  return { items, queueFiles, dispatch };
}

/** Whether the chosen extractor is the LLM statement parser. */
export function isLlmChoice(choice: ExtractorChoice | null): boolean {
  return choice?.kind === "parser" && choice.parserId === "llm";
}

/** Whether `item`'s current proposal is confident enough to import in one click (§2f.2). */
export function isConfidentProposal(item: ImportItem): boolean {
  return (
    !isLlmChoice(item.extractorChoice) &&
    item.issuerId !== null &&
    item.extractorChoice !== null &&
    (item.proposal?.confidence ?? 0) >= CONFIDENT_SCORE_THRESHOLD
  );
}

/** Whether `item` should skip the confirmation step entirely (a confident proposal from an
 * issuer the user has told the screen not to ask about again). */
export function shouldAutoConfirm(item: ImportItem): boolean {
  // Never auto-import with the LLM: it sends statement text off-device (or to a local model) and
  // its output always needs a human look first.
  // Nor re-run a built-in parser that already failed on this statement.
  return (
    !isLlmChoice(item.extractorChoice) &&
    item.failure === undefined &&
    isConfidentProposal(item) &&
    item.issuerId !== null &&
    isSkipConfirmForIssuer(item.issuerId)
  );
}

/** Refreshes a statement after its extract job reaches a terminal state, then — once parsed —
 * gets its exact needs-review count: first by waiting on the chained classify job's own count
 * (`pollClassifyJobNeedsReview`), falling back to `fetchNeedsReviewCount`'s `statement_id` query
 * if the import job never chained one. Takes only the ids it needs (not the full `ImportItem`)
 * so it never closes over a stale item from before the job finished.
 *
 * Also invalidates every other screen's cached queries (`invalidateQueries()` with no key
 * filter — screens each own their own query-key namespace, so there is no single shared key to
 * target). Without this, a screen visited earlier in the same session — the Spending overview, most
 * visibly — keeps showing the "before this import" snapshot it cached, for as long as TanStack
 * Query's 30 s `staleTime` (§4) has not yet elapsed, even though new transactions now exist.
 */
export async function refreshAfterJob(
  clientId: string,
  statementId: number,
  jobId: string,
  dispatch: React.Dispatch<Action>,
  queryClient: QueryClient,
  llmConfigured = false,
  onParsed?: (job: Job | null) => void,
): Promise<void> {
  const statement = await fetchStatement(statementId);
  if (statement === null) return;
  dispatch({ type: "statement_refreshed", clientId, statement, llmConfigured });

  if (statement.status === "parsed") {
    const importJob = await fetchJob(jobId);
    if (importJob?.inserted != null) {
      dispatch({
        type: "import_counted",
        clientId,
        inserted: importJob.inserted,
        skippedDuplicates: importJob.skipped_duplicates ?? 0,
        absorbedManual: importJob.absorbed_manual ?? 0,
      });
    }
    onParsed?.(importJob);
    const count =
      (await pollClassifyJobNeedsReview(jobId, { importJob })) ??
      (await fetchNeedsReviewCount({ statementId }));
    dispatch({ type: "needs_review_counted", clientId, count });
    void queryClient.invalidateQueries();
  }
}
