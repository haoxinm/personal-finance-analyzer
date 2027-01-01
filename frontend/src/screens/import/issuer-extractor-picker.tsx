import * as React from "react";
import { Link } from "react-router-dom";

import { existingIssuerIdFromError } from "@/api/client";
import { templateLabel, useParserTemplates } from "@/api/templates";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

import { useCreateIssuer, useImportSettings, useIssuers, useLayoutSpecs } from "./api";
import { CONFIDENT_SCORE_THRESHOLD, extractorChoiceForIssuer } from "./use-import-queue";
import type { ExtractorChoice, ImportItem } from "./types";

export interface IssuerExtractorPickerProps {
  item: ImportItem;
  onIssuerChange: (issuerId: number, extractorChoice: ExtractorChoice | null) => void;
  onExtractorChange: (choice: ExtractorChoice) => void;
  /** A new issuer was created here (after it is selected): other pending files may now match it. */
  onIssuerCreated?: (issuerId: number) => void;
}

/** Issuer and extractor override (§2f.2/§2f.4): a select for the matched (or overridden) issuer,
 * an inline "new issuer" form seeded with `match_terms`, and a select for the extractor —
 * either the proposed built-in layout parser or one of that issuer's approved layout specs
 * (§2f.1). Both selects are one click to open; nothing here forces a dialog. */
export function IssuerExtractorPicker({
  item,
  onIssuerChange,
  onExtractorChange,
  onIssuerCreated,
}: IssuerExtractorPickerProps) {
  const issuersQuery = useIssuers();
  const specsQuery = useLayoutSpecs();
  const settingsQuery = useImportSettings();
  const templatesQuery = useParserTemplates();
  const createIssuer = useCreateIssuer();
  const [isCreatingIssuer, setIsCreatingIssuer] = React.useState(false);
  const [newIssuerName, setNewIssuerName] = React.useState("");

  const issuers = issuersQuery.data ?? [];
  const typedName = newIssuerName.trim();
  const nameMatch = typedName
    ? issuers.find((i) => i.name.toLowerCase() === typedName.toLowerCase())
    : undefined;
  // After a 409 the server names the existing issuer; fall back to the typed-name match.
  const existingId = existingIssuerIdFromError(createIssuer.error);
  const existingIssuer =
    (existingId !== null ? issuers.find((i) => i.id === existingId) : undefined) ?? nameMatch;
  const selectIssuer = (issuerId: number) => {
    const target = issuers.find((issuer) => issuer.id === issuerId);
    const remembered = target?.default_parser_id;
    const current = item.extractorChoice;
    const explicitChoice = item.choiceTouched && current && (
      (current.kind === "parser" && current.parserId === "auto") ||
      (current.kind === "spec" && specs.some((spec) =>
        spec.id === current.layoutSpecId && spec.issuer_id === issuerId && spec.approved))
    );
    const conflictingTemplate = target?.default_spec_id == null && remembered &&
      remembered !== "auto" && remembered !== "llm" && remembered !== detectedParserId;
    const strongGuess = item.proposal && !item.proposal.remembered &&
      item.proposal.confidence >= CONFIDENT_SCORE_THRESHOLD && detectedParserId && conflictingTemplate;
    const choice = explicitChoice ? current : strongGuess
      ? { kind: "parser" as const, parserId: detectedParserId }
      : extractorChoiceForIssuer(
          issuerId,
          issuers,
          fallbackParserId,
          // While settings or layouts load, nothing is ruled out.
          settingsQuery.data && specsQuery.data
            ? {
                llmConfigured: settingsQuery.data.llm.mode !== "none",
                approvedSpecIds: new Set(specsQuery.data.filter((spec) => spec.approved).map((spec) => spec.id)),
              }
            : undefined,
        );
    onIssuerChange(issuerId, choice);
  };
  const closeCreateForm = () => {
    setIsCreatingIssuer(false);
    setNewIssuerName("");
    createIssuer.reset();
  };
  const specs = specsQuery.data ?? [];
  const specsForIssuer = specs.filter((s) => s.issuer_id === item.issuerId && s.approved);
  // The built-in template the proposal detected. A spec-based proposal (layout_spec_id set) has
  // no template guess: `parser_id` is not a template there.
  const proposal = item.proposal;
  const detectedParserId =
    proposal && proposal.layout_spec_id === null && proposal.parser_id !== null && proposal.parser_id !== "llm"
      ? proposal.parser_id
      : null;
  const fallbackParserId = detectedParserId;
  const builtInParserId = detectedParserId;
  const templates = React.useMemo(() => {
    const all = templatesQuery.data ?? [];
    return [...all.filter((t) => !t.is_fallback), ...all.filter((t) => t.is_fallback)];
  }, [templatesQuery.data]);
  const knownTemplateIds = new Set(templates.map((t) => t.id));
  const choiceParserId = item.extractorChoice?.kind === "parser" ? item.extractorChoice.parserId : null;
  // A template that is chosen/detected but missing from the list (not loaded yet) stays selectable.
  const extraTemplateIds = [builtInParserId, choiceParserId].filter(
    (id, i, all): id is string =>
      id !== null && id !== "auto" && id !== "llm" && !knownTemplateIds.has(id) && all.indexOf(id) === i,
  );

  const llmMode = settingsQuery.data?.llm.mode;
  const llmUnavailable = llmMode === undefined || llmMode === "none";

  const extractorValue =
    item.extractorChoice === null
      ? ""
      : item.extractorChoice.kind === "parser"
        ? `parser:${item.extractorChoice.parserId}`
        : `spec:${item.extractorChoice.layoutSpecId}`;

  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:gap-4">
      <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs font-medium text-muted-foreground">
        Issuer
        {isCreatingIssuer ? (
          <>
            <div className="flex gap-1.5">
              <Input
                autoFocus
                placeholder="Issuer name, e.g. Bank of America"
                value={newIssuerName}
                onChange={(event) => {
                  setNewIssuerName(event.target.value);
                  createIssuer.reset();
                }}
                aria-invalid={createIssuer.isError || undefined}
                className="h-8 text-sm"
              />
              <Button
                type="button"
                size="sm"
                disabled={typedName.length === 0 || createIssuer.isPending}
                onClick={() => {
                  createIssuer.mutate(
                    { name: typedName, match_terms: [typedName.toLowerCase()] },
                    {
                      onSuccess: (issuer) => {
                        closeCreateForm();
                        selectIssuer(issuer.id);
                        onIssuerCreated?.(issuer.id);
                      },
                    },
                  );
                }}
              >
                Add
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={closeCreateForm}>
                Cancel
              </Button>
            </div>
            {createIssuer.isError ? (
              <p role="alert" className="font-normal text-destructive">
                {createIssuer.error.message}
              </p>
            ) : nameMatch ? (
              <p className="font-normal">An issuer named '{nameMatch.name}' already exists.</p>
            ) : null}
            {existingIssuer && (createIssuer.isError || nameMatch) ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="self-start"
                onClick={() => {
                  closeCreateForm();
                  selectIssuer(existingIssuer.id);
                }}
              >
                Use existing '{existingIssuer.name}'
              </Button>
            ) : null}
          </>
        ) : (
          <div className="flex gap-1.5">
            <select
              className="h-8 flex-1 rounded-md border border-input bg-transparent px-2 text-sm text-foreground"
              value={item.issuerId ?? ""}
              onChange={(event) => {
                selectIssuer(Number(event.target.value));
              }}
            >
              <option value="" disabled>
                {item.issuerId === null ? "Select an issuer…" : ""}
              </option>
              {issuers.map((issuer) => (
                <option key={issuer.id} value={issuer.id}>
                  {issuer.name}
                </option>
              ))}
            </select>
            <Button type="button" size="sm" variant="outline" onClick={() => setIsCreatingIssuer(true)}>
              New
            </Button>
          </div>
        )}
      </label>

      <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs font-medium text-muted-foreground">
        Extractor
        <select
          className="h-8 w-full min-w-0 rounded-md border border-input bg-transparent px-2 text-sm text-foreground"
          value={extractorValue}
          // The server requires an issuer to run an extraction, so choose one first.
          disabled={item.issuerId === null}
          onChange={(event) => {
            const [kind, rest] = event.target.value.split(":", 2);
            if (kind === "parser" && rest) {
              onExtractorChange({ kind: "parser", parserId: rest });
            } else if (kind === "spec" && rest) {
              onExtractorChange({ kind: "spec", layoutSpecId: Number(rest) });
            }
          }}
        >
          <option value="" disabled>
            Select an extractor…
          </option>
          <option value="parser:auto">Auto-detect (best template)</option>
          <optgroup label="Built-in templates">
            {templates.map((t) => (
              <option key={t.id} value={`parser:${t.id}`} title={t.id}>
                {t.id} · {templateLabel(t)}
                {t.id === builtInParserId && proposal ? ` (detected, ${Math.round(proposal.confidence * 100)}%)` : ""}
              </option>
            ))}
            {extraTemplateIds.map((id) => (
              <option key={id} value={`parser:${id}`} title={id}>
                {id.replace(/_/g, " ")}
                {id === builtInParserId && proposal ? ` (detected, ${Math.round(proposal.confidence * 100)}%)` : ""}
              </option>
            ))}
          </optgroup>
          {specsForIssuer.length > 0 ? (
            <optgroup label="This issuer's layouts">
              {specsForIssuer.map((spec) => (
                <option key={spec.id} value={`spec:${spec.id}`}>
                  {spec.name} v{spec.version}
                </option>
              ))}
            </optgroup>
          ) : null}
          <option value="parser:llm" disabled={llmUnavailable && extractorValue !== "parser:llm"}>
            LLM (reads the selected pages)
          </option>
        </select>
        {llmMode === "none" ? (
          <span className="font-normal">
            <Link to="/settings" className="underline">
              Set up an LLM in Settings
            </Link>{" "}
            to use the LLM extractor.
          </span>
        ) : null}
      </label>
    </div>
  );
}
