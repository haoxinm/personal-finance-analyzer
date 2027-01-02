import { useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import { useLocation } from "react-router-dom";

import { useUsers } from "@/api/hooks";
import { useTemplateLabels } from "@/api/templates";
import { FileDropZone } from "@/components/primitives/file-drop-zone";
import { Page, PageHeader } from "@/components/primitives/page";
import { ErrorState, LoadingState } from "@/components/primitives/states";
import { useSelectedUser } from "@/hooks/use-selected-user";
import type { JobEvent } from "@/hooks/use-job-progress";
import { isCsvFile } from "@/utils";

import {
  fetchStatement,
  reproposeStatement,
  useExtractStatement,
  useImportSettings,
  useIssuers,
  useLayoutSpecs,
  useUploadStatement,
} from "./api";
import { CsvImportPanel, type CsvImportItem } from "./csv-import-panel";
import { FolderImportsPanel } from "./folder-imports-panel";
import { ImportedStatementsPanel, type OpenRequest } from "./imported-statements-panel";
import { IssuerExtractorPicker } from "./issuer-extractor-picker";
import { StatementCard } from "./statement-card";
import { PageSelector } from "./page-selector";
import { SummaryBar } from "./summary-bar";
import type { ExtractorChoice, ImportItem, Issuer, LayoutSpec, Statement } from "./types";
import {
  applyRefreshedProposal,
  extractorChoiceFromProposal,
  pendingPeers,
  refreshAfterJob,
  shouldAutoConfirm,
  useImportQueue,
} from "./use-import-queue";

/** A short name for an extractor choice, for the "remembered extractor" suggestion. */
function describeChoice(
  choice: ExtractorChoice | null,
  specs: readonly LayoutSpec[],
  labelFor: (parserId: string) => string | null = () => null,
): string {
  if (choice === null) return "an extractor";
  if (choice.kind === "spec") {
    const spec = specs.find((s) => s.id === choice.layoutSpecId);
    return spec ? `${spec.name} v${spec.version}` : "a saved layout";
  }
  if (choice.parserId === "llm") return "the LLM";
  if (choice.parserId === "auto") return "Auto-detect (best template)";
  return labelFor(choice.parserId) ?? choice.parserId.replace(/_/g, " ");
}

/** The "remember" checkbox's wording for `item`: exactly which extractor is kept for which bank,
 * and, when the bank already remembers a different one, that this replaces it. */
function rememberInfoFor(
  item: ImportItem,
  issuers: readonly Issuer[],
  specs: readonly LayoutSpec[],
  labelFor: (parserId: string) => string | null,
): { label: string; note?: string } | undefined {
  const issuer = issuers.find((i) => i.id === item.issuerId);
  if (!issuer || item.extractorChoice === null) return undefined;
  const chosen = describeChoice(item.extractorChoice, specs, labelFor);
  const stored = extractorChoiceFromProposal({
    layout_spec_id: issuer.default_spec_id ?? null,
    parser_id: issuer.default_parser_id ?? null,
  });
  const info: { label: string; note?: string } = { label: `Use ${chosen} for future ${issuer.name} statements` };
  const same =
    stored !== null &&
    stored.kind === item.extractorChoice.kind &&
    (stored.kind === "spec"
      ? stored.layoutSpecId === (item.extractorChoice as typeof stored).layoutSpecId
      : stored.parserId === (item.extractorChoice as typeof stored).parserId);
  if (stored !== null && !same) {
    const was = describeChoice(stored, specs, labelFor);
    info.note = item.remember
      ? `${issuer.name} currently remembers ${was}. Importing will replace it with ${chosen}; untick the box to keep ${was}.`
      : `${issuer.name} currently remembers ${was}; it will stay that way.`;
  }
  return info;
}

/** Choose the import owner up front, then confirm extraction for each PDF or set the account
 * and amount direction for each transaction CSV. */
function ImportScreen() {
  const usersQuery = useUsers();
  const queryClient = useQueryClient();
  const { items, queueFiles, dispatch } = useImportQueue();
  const uploadStatement = useUploadStatement();
  const extractStatement = useExtractStatement();
  const settingsQuery = useImportSettings();
  const issuersQuery = useIssuers();
  const specsQuery = useLayoutSpecs();
  const { labelFor } = useTemplateLabels();
  const llmMode = settingsQuery.data?.llm.mode;
  const llmConfigured = llmMode !== undefined && llmMode !== "none";

  const users = usersQuery.data ?? [];
  // The upload target is the app-wide selected user. Only when "All users" is selected do we
  // ask which user to import for (the pick is local to this screen).
  const sel = useSelectedUser();
  const dropRef = React.useRef<HTMLDivElement>(null);
  const [finishHint, setFinishHint] = React.useState<{ statementId: number; text: string } | null>(null);
  React.useLayoutEffect(() => {
    setFinishHint(null);
  }, [sel.selectedUserId]);
  const [openRequest, setOpenRequest] = React.useState<OpenRequest | null>(null);
  const [pickedUserId, setPickedUserId] = React.useState<number | null>(null);
  const selectedUser = users.find((user) => user.id === (sel.selectedUserId ?? pickedUserId));
  const [csvItems, setCsvItems] = React.useState<CsvImportItem[]>([]);
  const nextCsvId = React.useRef(0);

  // `mutateAsync`, not `mutate(vars, { onSuccess, onError })`: TanStack Query v5 fires per-call
  // callbacks only for the *latest* `mutate` on a shared `useMutation`, so with several files in
  // flight every earlier file would sit at "Uploading…" forever. Each promise settles for its own
  // call regardless of how many others are running.
  // Items whose extract request is in flight: a second confirm (a peer refresh racing the
  // user's click, or a double click) must never send another.
  const inFlight = React.useRef(new Set<string>());
  const bulkLockedStatements = React.useRef(new Set<number>());
  const confirmImport = React.useCallback(
    async (item: ImportItem) => {
      if (item.statementId === undefined || item.issuerId === null || item.extractorChoice === null) {
        return;
      }
      if (item.selectedPages?.length === 0) return;
      if (inFlight.current.has(item.clientId) || bulkLockedStatements.current.has(item.statementId)) return;
      inFlight.current.add(item.clientId);
      const choice = item.extractorChoice;
      try {
        const response = await extractStatement.mutateAsync({
          statementId: item.statementId,
          body: {
            issuer_id: item.issuerId,
            layout_spec_id: choice.kind === "spec" ? choice.layoutSpecId : null,
            parser_id: choice.kind === "parser" ? choice.parserId : null,
            remember: item.remember,
            pages: item.selectedPages ?? null,
          },
        });
        dispatch({ type: "extract_started", clientId: item.clientId, jobId: response.job_id });
      } catch (error) {
        dispatch({
          type: "extract_failed",
          clientId: item.clientId,
          message: error instanceof Error ? error.message : "Import failed",
        });
      } finally {
        inFlight.current.delete(item.clientId);
      }
    },
    [extractStatement, dispatch],
  );

  // Pending files are proposed an issuer and extractor once, at upload. When something changes
  // what a fresh upload would be offered (an extractor remembered, an issuer created, "don't ask
  // again" ticked), the other pending files are asked again, one after the other. Files the user
  // has already decided about keep their choice and are only offered the new one.
  const itemsRef = React.useRef(items);
  itemsRef.current = items;
  const peerQueue = React.useRef<Promise<void>>(Promise.resolve());
  const autoStarted = React.useRef(new Set<string>());
  const refreshPeers = React.useCallback(
    (sourceClientId: string, issuerId: number | null, includeOtherIssuers = false) => {
      peerQueue.current = peerQueue.current
        .then(async () => {
          for (const peer of pendingPeers(itemsRef.current, sourceClientId, issuerId, includeOtherIssuers)) {
            // Never touch an item that is importing (or about to): an in-flight request, or one
            // the screen already started on its own.
            if (inFlight.current.has(peer.clientId) || autoStarted.current.has(peer.clientId)) continue;
            let response: Awaited<ReturnType<typeof reproposeStatement>>;
            try {
              response = await reproposeStatement(peer.statementId as number);
            } catch {
              // 409: already parsed (another tab, or it was started meanwhile), or its PDF is gone.
              // Quietly show the statement as it is now; never an error.
              if (!inFlight.current.has(peer.clientId) && peer.statementId !== undefined) {
                const current = await fetchStatement(peer.statementId).catch(() => null);
                const again = itemsRef.current.find((candidate) => candidate.clientId === peer.clientId);
                if (current?.status === "parsed" && again?.status === "awaiting_extractor" && !inFlight.current.has(peer.clientId)) {
                  dispatch({ type: "statement_refreshed", clientId: peer.clientId, statement: current, llmConfigured });
                }
              }
              continue;
            }
            const latest = itemsRef.current.find((candidate) => candidate.clientId === peer.clientId);
            if (!latest || latest.status !== "awaiting_extractor") continue;
            if (inFlight.current.has(latest.clientId) || autoStarted.current.has(latest.clientId)) continue;
            dispatch({
              type: "proposal_refreshed",
              clientId: latest.clientId,
              statement: response.statement,
              proposal: response.proposal,
            });
            const updated = applyRefreshedProposal(latest, response.statement, response.proposal);
            // Exactly what a fresh upload gets: one click saved only where it would be.
            if (
              !updated.choiceTouched &&
              response.statement.status === "awaiting_extractor" &&
              shouldAutoConfirm(updated) &&
              !autoStarted.current.has(updated.clientId)
            ) {
              autoStarted.current.add(updated.clientId);
              await confirmImport(updated);
            }
          }
        })
        .catch(() => undefined);
    },
    [dispatch, confirmImport, llmConfigured],
  );

  const uploadFile = React.useCallback(
    async (clientId: string, file: File, userId: number) => {
      let response: Awaited<ReturnType<typeof uploadStatement.mutateAsync>>;
      try {
        response = await uploadStatement.mutateAsync({ file, userId });
      } catch (error) {
        dispatch({
          type: "upload_failed",
          clientId,
          message: error instanceof Error ? error.message : "Upload failed",
        });
        return;
      }
      dispatch({
        type: "upload_succeeded",
        clientId,
        statement: response.statement,
        proposal: response.proposal,
        duplicate: response.duplicate,
        llmConfigured,
      });
      const updatedItem: ImportItem = {
        clientId,
        fileName: file.name,
        userId,
        status: "awaiting_extractor",
        statementId: response.statement.id,
        statement: response.statement,
        proposal: response.proposal,
        issuerId: response.proposal.issuer_id,
        extractorChoice: extractorChoiceFromProposal(response.proposal),
        remember: true,
        selectedPages: response.statement.selected_pages ?? null,
        // A re-uploaded statement whose built-in parse already failed must not auto-run it.
        failure: response.statement.error_detail
          ? { detail: response.statement.error_detail, llm: false, previous: true }
          : undefined,
      };
      if (response.statement.status === "awaiting_extractor" && shouldAutoConfirm(updatedItem)) {
        autoStarted.current.add(clientId);
        await confirmImport(updatedItem);
      }
    },
    [uploadStatement, dispatch, confirmImport, llmConfigured],
  );

  const handleFiles = React.useCallback(
    (files: File[]) => {
      if (!selectedUser) return;
      const pdfs: File[] = [];
      const csvs: CsvImportItem[] = [];
      for (const file of files) {
        if (isCsvFile(file)) {
          csvs.push({
            id: nextCsvId.current++,
            file,
            fileName: file.name,
            userId: selectedUser.id,
            ownerName: selectedUser.name,
          });
        } else {
          pdfs.push(file);
        }
      }
      if (csvs.length > 0) setCsvItems((previous) => [...previous, ...csvs]);
      if (pdfs.length === 0) return;
      const clientIds = queueFiles(pdfs, selectedUser.id);
      pdfs.forEach((file, index) => {
        const clientId = clientIds[index];
        if (clientId !== undefined) void uploadFile(clientId, file, selectedUser.id);
      });
    },
    [selectedUser, queueFiles, uploadFile],
  );

  // Once an item's extract job reaches a terminal state, refresh its statement (and, once
  // parsed, its needs-review count) exactly once per terminal event.
  const refreshedJobIds = React.useRef(new Set<string>());
  const handleJobEvent = React.useCallback(
    (clientId: string, event: JobEvent) => {
      dispatch({ type: "job_event", clientId, event });
      if (event.status !== "done" && event.status !== "error") return;
      const item = items.find((candidate) => candidate.clientId === clientId);
      if (!item || item.statementId === undefined || item.jobId === undefined) return;
      const dedupeKey = `${clientId}:${item.jobId}`;
      if (refreshedJobIds.current.has(dedupeKey)) return;
      refreshedJobIds.current.add(dedupeKey);
      void refreshAfterJob(
        clientId,
        item.statementId,
        item.jobId,
        dispatch,
        queryClient,
        llmConfigured,
        (job) => {
          const issuerCorrected = item.proposal?.issuer_id !== item.issuerId;
          if (issuerCorrected || (item.remember && job?.remembered)) {
            refreshPeers(clientId, item.issuerId, issuerCorrected);
          }
        },
      );
    },
    [items, dispatch, queryClient, llmConfigured, refreshPeers],
  );

  // Resume a staged statement from its saved PDF, with a fresh proposal for review.
  const resuming = React.useRef(new Set<number>());
  const isStatementImporting = (id: number) => resuming.current.has(id) || itemsRef.current.some(
    (item) => item.statementId === id && (item.status === "extracting" || inFlight.current.has(item.clientId)),
  );
  const claimForBulkAction = (id: number) => {
    if (isStatementImporting(id) || bulkLockedStatements.current.has(id)) return undefined;
    bulkLockedStatements.current.add(id);
    return () => { bulkLockedStatements.current.delete(id); };
  };
  const finishImport = React.useCallback((statement: Statement) => {
    if (resuming.current.has(statement.id) || bulkLockedStatements.current.has(statement.id)) return;
    if (itemsRef.current.some((item) => item.statementId === statement.id)) {
      setFinishHint({ statementId: statement.id, text: "This statement is already in the import list below." });
      dropRef.current?.scrollIntoView?.({ block: "center", behavior: "smooth" });
      return;
    }
    resuming.current.add(statement.id);
    dropRef.current?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    setFinishHint({ statementId: statement.id, text: "Preparing the saved statement…" });
    // A person switch clears this hint, and a later request can replace it while the proposal loads.
    const updateHint = (text: string) => {
      setFinishHint((current) => current?.statementId === statement.id ? { ...current, text } : current);
    };
    void reproposeStatement(statement.id).then((response) => {
      const clientId = `resume-${statement.id}-${Date.now()}`;
      dispatch({
        type: "files_queued",
        items: [{
          clientId,
          fileName: statement.original_name || `statement ${statement.id}`,
          userId: statement.user_id ?? null,
          status: "uploading",
          issuerId: null,
          extractorChoice: null,
          remember: false,
        }],
      });
      dispatch({
        type: "upload_succeeded",
        clientId,
        statement: response.statement,
        proposal: response.proposal,
        llmConfigured: false,
      });
      updateHint("Choose an issuer and extractor below, then import the saved statement.");
    }).catch((error: unknown) => {
      updateHint(error instanceof Error ? error.message : "Could not prepare the saved statement. Drop the PDF again to retry.");
    }).finally(() => resuming.current.delete(statement.id));
  }, [dispatch]);
  // A link from elsewhere (`/spending/import#imported-statements`, `#folder-imports`): once that
  // card exists, scroll to it and focus its title. The cards render after their data loads, so look
  // for a little while; a hash that names nothing here is ignored.
  const { hash } = useLocation();
  React.useEffect(() => {
    const id = hash.replace(/^#/, "");
    if (id !== "imported-statements" && id !== "folder-imports") return;
    let tries = 0;
    const timer = window.setInterval(() => {
      tries += 1;
      const card = document.getElementById(id);
      if (card) {
        window.clearInterval(timer);
        card.scrollIntoView?.({ block: "start", behavior: "smooth" });
        document.getElementById(`${id}-title`)?.focus();
      } else if (tries >= 40) window.clearInterval(timer);
    }, 100);
    return () => window.clearInterval(timer);
  }, [hash]);
  const nonceRef = React.useRef(0);
  const reimportExisting = React.useCallback((statementId: number) => {
    nonceRef.current += 1;
    setOpenRequest({ statementId, nonce: nonceRef.current });
  }, []);
  const requestHandled = React.useCallback((nonce: number) => {
    setOpenRequest((prev) => (prev?.nonce === nonce ? null : prev));
  }, []);

  const header = (
    <PageHeader
      title="Import statements"
      description="Upload statement PDFs or transaction CSVs. PDFs are matched to an issuer and extractor that you can change before importing."
    />
  );
  const isOwnerVisible = (userId: number | null) => sel.selectedUserId === null || userId === sel.selectedUserId;
  const visibleItems = items.filter((item) => isOwnerVisible(item.userId));

  if (usersQuery.isLoading) {
    return (
      <Page>
        {header}
        <LoadingState rows={3} />
      </Page>
    );
  }
  if (usersQuery.isError) {
    return (
      <Page>
        {header}
        <ErrorState description="Could not load users." onRetry={() => void usersQuery.refetch()} />
      </Page>
    );
  }

  return (
    <Page>
      {header}

      {sel.selectedUserId === null ? (
        <label className="flex max-w-xs flex-col gap-1 text-xs font-medium text-muted-foreground">
          Import for which user? (&ldquo;All users&rdquo; is selected above)
          <select
            aria-label="Importing for"
            className="h-9 rounded-md border border-input bg-transparent px-3 text-sm text-foreground"
            value={selectedUser?.id ?? ""}
            onChange={(event) => setPickedUserId(event.target.value === "" ? null : Number(event.target.value))}
          >
            <option value="">Choose a user…</option>
            {users.map((user) => (
              <option key={user.id} value={user.id}>
                {user.name}
                {user.is_default ? " (default)" : ""}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <p className="text-sm text-muted-foreground" data-testid="import-target">
          Importing for <strong className="text-foreground">{sel.selectedUser?.name}</strong>. Change the user above to import for someone else.
        </p>
      )}

      <div ref={dropRef} className="flex flex-col gap-2">
        <FileDropZone
          onFiles={handleFiles}
          disabled={!selectedUser}
          acceptCsv
          title="Drag PDFs or CSVs here, or click to browse"
          hint="Use digital PDFs with selectable text or transaction CSV exports."
          inputLabel="Choose statement PDFs or transaction CSVs"
        />
        {finishHint ? (
          <p role="status" className="text-sm text-muted-foreground" data-testid="finish-hint">
            {finishHint.text}
          </p>
        ) : null}
      </div>

      {csvItems.map((item) => (
        <CsvImportPanel
          key={item.id}
          item={item}
          hidden={!isOwnerVisible(item.userId)}
          onImported={() => setCsvItems((previous) => previous.map((entry) => (
            entry.id === item.id ? { ...entry, file: null } : entry
          )))}
          onDismiss={() => setCsvItems((previous) => previous.filter((entry) => entry.id !== item.id))}
        />
      ))}

      <SummaryBar items={visibleItems} />

      {items.length > 0 ? (
        <div className={visibleItems.length > 0 ? "flex flex-col gap-3" : "hidden"}>
          {items.map((item) => (
            <StatementCard
              key={item.clientId}
              item={item}
              hidden={!isOwnerVisible(item.userId)}
              onJobEvent={handleJobEvent}
              onConfirm={() => void confirmImport(item)}
              onReimportExisting={reimportExisting}
              onSkipConfirmChange={() => refreshPeers(item.clientId, item.issuerId)}
              suggestion={
                item.suggestedChoice
                  ? {
                      text: `${
                        (issuersQuery.data ?? []).find((i) => i.id === item.suggestedChoice?.issuerId)?.name ?? "This issuer"
                      }'s remembered extractor is ${describeChoice(item.suggestedChoice.extractorChoice, specsQuery.data ?? [], labelFor)}.`,
                      onUse: () => dispatch({ type: "suggestion_applied", clientId: item.clientId }),
                    }
                  : undefined
              }
              rememberInfo={rememberInfoFor(item, issuersQuery.data ?? [], specsQuery.data ?? [], labelFor)}
              onRememberChange={(remember) =>
                dispatch({ type: "remember_toggled", clientId: item.clientId, remember })
              }
              pages={<PageSelector item={item} dispatch={dispatch} />}
              picker={
                <IssuerExtractorPicker
                  item={item}
                  onIssuerCreated={(issuerId) => refreshPeers(item.clientId, issuerId, true)}
                  onIssuerChange={(issuerId: number, extractorChoice: ExtractorChoice | null) =>
                    dispatch({
                      type: "issuer_selected",
                      clientId: item.clientId,
                      issuerId,
                      extractorChoice,
                    })
                  }
                  onExtractorChange={(extractorChoice: ExtractorChoice) =>
                    dispatch({ type: "extractor_selected", clientId: item.clientId, extractorChoice })
                  }
                />
              }
            />
          ))}
        </div>
      ) : null}

      <ImportedStatementsPanel
        userId={sel.selectedUserId}
        onFinishImport={finishImport}
        isStatementImporting={isStatementImporting}
        claimForBulkAction={claimForBulkAction}
        onBulkActionSuccess={(statementId) => dispatch({ type: "statement_handled_in_bulk", statementId })}
        request={openRequest}
        onRequestHandled={requestHandled}
      />

      <FolderImportsPanel key={sel.selectedUserId ?? "all"} userId={sel.selectedUserId} canShowAll={users.length <= 1} onReimportStatement={reimportExisting} />
    </Page>
  );
}

export default ImportScreen;

export const screenMeta = { path: "/spending/import", title: "Import" };
