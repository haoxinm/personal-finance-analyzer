import * as React from "react";

import { SegmentedControl } from "@/components/primitives/segmented-control";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/utils";

import { COMPARISON_BASELINES, COMPARISON_BASELINE_LABELS, type ComparisonBaseline } from "../period-comparison";
import {
  CONFIG_VERSION,
  MAX_EXPR_LENGTH,
  MAX_TITLE_LENGTH,
  PINNED_DAYS,
  type CustomConfig,
} from "./config";
import {
  VIZ_LABELS,
  allowedViz,
  applySuggestion,
  defaultViz,
  parseQuery,
  shapeOf,
  suggest,
  type ParseError,
  type Suggestion,
  type VizType,
  type Vocabulary,
} from "./lang";
import { CustomPanel } from "./panel";
import type { CustomScope } from "./use-custom-query";

export interface CustomPanelEditorProps {
  /** The panel being edited, or a template / blank for a new one. */
  initial: CustomConfig;
  mode: "add" | "edit";
  scope: CustomScope;
  vocab: Vocabulary;
  onSave: (config: CustomConfig) => void;
  onCancel: () => void;
  /** Today's ISO date; injectable for tests. */
  today?: string;
}

function examplesFor(vocab: Vocabulary): { expr: string; note: string }[] {
  const user = vocab.users[0] ?? "Alex";
  const user1 = /^[\p{L}_][\p{L}\p{N}_]*$/u.test(user) ? user : `"${user}"`;
  return [
    { expr: "count(txns) by merchant top 10", note: "Most visited merchants" },
    { expr: "avg(spend) by month", note: "Average purchase per month" },
    { expr: `sum(spend) by week where user = ${user1}`, note: "One person's weekly spend" },
    { expr: "sum(spend where category = restaurant) / sum(spend) * 100", note: "Restaurant share, as a percentage" },
    { expr: 'sum(spend) by category where category in (restaurant, grocery) and merchant ~ "costco"', note: "Costco by category" },
    { expr: "sum(spend) by month, category top 5 rollup", note: "Stacked monthly categories" },
  ];
}

const HELP: { term: string; text: string }[] = [
  { term: "Measures", text: "sum(spend), avg(spend), count(txns), sum(refunds). Bare spend means sum(spend)." },
  { term: "Group by", text: "by category, subcategory, merchant, user, account, or day, week, month, quarter, year. Two at most: by month, category." },
  { term: "Filter", text: 'where category in (restaurant, grocery) and merchant ~ "costco" and amount > 50. ~ matches part of a name; * is a wildcard.' },
  { term: "Inside a measure", text: "sum(spend where category = restaurant) filters just that measure." },
  { term: "Arithmetic", text: "+ - * / and ( ). sum(spend where category = restaurant) / sum(spend) * 100 is a percentage." },
  { term: "Options", text: "top 10 keeps the biggest groups; add rollup to merge the rest into Other." },
  { term: "Names", text: 'Put names with spaces in quotes: category = "Online Shopping". Categories also work by key: online_shopping.' },
];

/** The text with the span `[start, end)` marked, for an inline error. */
function ErrorSnippet({ text, error }: { text: string; error: ParseError }) {
  const start = Math.min(error.start, text.length);
  const end = Math.max(Math.min(error.end, text.length), start);
  const from = Math.max(0, start - 30);
  const to = Math.min(text.length, Math.max(end, start + 1) + 30);
  const before = text.slice(from, start);
  const mark = text.slice(start, end) || " ";
  const after = text.slice(end, to);
  return (
    <code className="block overflow-x-auto whitespace-pre rounded bg-muted px-2 py-1 font-mono text-xs" aria-hidden="true">
      {from > 0 ? "…" : ""}
      {before}
      <mark className="rounded-sm bg-destructive/20 px-0.5 text-foreground underline decoration-destructive decoration-wavy underline-offset-2">
        {mark}
      </mark>
      {after}
      {to < text.length ? "…" : ""}
    </code>
  );
}

function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = React.useState(value);
  React.useEffect(() => {
    const id = window.setTimeout(() => setDebounced(value), ms);
    return () => window.clearTimeout(id);
  }, [value, ms]);
  return debounced;
}

/**
 * The editor for a custom panel: a title, a query with autocomplete and inline errors, a
 * visualization, and a few options, beside a live preview that runs the query for real. Saving
 * hands back the versioned `CustomConfig`; nothing is written until then.
 */
export function CustomPanelEditor({ initial, mode, scope, vocab, onSave, onCancel, today }: CustomPanelEditorProps) {
  const [title, setTitle] = React.useState(initial.title);
  const [expr, setExpr] = React.useState(initial.expr);
  const [chosenViz, setChosenViz] = React.useState<VizType | null>(initial.expr ? initial.viz : null);
  const [pinnedDays, setPinnedDays] = React.useState<number | null>(initial.options.pinnedDays);
  const [compare, setCompare] = React.useState(initial.options.compare);
  const [baseline, setBaseline] = React.useState<ComparisonBaseline>(initial.options.baseline);

  const parsed = React.useMemo(() => (expr.trim() === "" ? null : parseQuery(expr, vocab)), [expr, vocab]);
  const shape = parsed?.ok ? shapeOf(parsed.ast) : null;
  const allowed = shape ? allowedViz(shape) : null;
  const viz: VizType = allowed ? (chosenViz && allowed.includes(chosenViz) ? chosenViz : defaultViz(shape!)) : (chosenViz ?? "stat");
  const canSave = parsed?.ok === true && expr.length <= MAX_EXPR_LENGTH;

  const config: CustomConfig = {
    v: CONFIG_VERSION,
    title: title.trim(),
    expr: expr.trim(),
    viz,
    options: { pinnedDays, compare: viz === "stat" && compare, baseline },
  };
  const previewConfig = useDebounced(config, 350);
  const previewRecord = React.useMemo(() => ({ ...previewConfig, options: { ...previewConfig.options } }), [previewConfig]);
  const previewParsed = React.useMemo(
    () => (previewConfig.expr === "" ? null : parseQuery(previewConfig.expr, vocab)),
    [previewConfig.expr, vocab],
  );

  // --- Autocomplete ---
  const inputRef = React.useRef<HTMLTextAreaElement>(null);
  const [caret, setCaret] = React.useState(initial.expr.length);
  const [open, setOpen] = React.useState(false);
  const [active, setActive] = React.useState(0);
  const suggestions = React.useMemo(() => suggest(expr, caret, vocab), [expr, caret, vocab]);
  const showList = open && suggestions.items.length > 0;
  const listId = React.useId();

  function accept(item: Suggestion) {
    const next = applySuggestion(expr, suggestions, item);
    setExpr(next.text);
    setCaret(next.caret);
    setActive(0);
    setOpen(true);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(next.caret, next.caret);
      }
    });
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && canSave) {
      e.preventDefault();
      onSave(config);
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key === " ") {
      e.preventDefault();
      setOpen(true);
      return;
    }
    if (!showList) return;
    const count = suggestions.items.length;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => (a + 1) % count);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => (a - 1 + count) % count);
    } else if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      accept(suggestions.items[Math.min(active, count - 1)]!);
    } else if (e.key === "Escape") {
      // Close the list, not the dialog.
      e.preventDefault();
      e.nativeEvent.stopImmediatePropagation();
      setOpen(false);
    }
  }

  const examples = React.useMemo(() => examplesFor(vocab), [vocab]);
  const heading = mode === "add" ? "New custom panel" : "Edit custom panel";

  return (
    <Dialog onClose={onCancel} aria-labelledby="custom-panel-editor-title" className="max-w-5xl">
      <DialogHeader>
        <DialogTitle id="custom-panel-editor-title">{heading}</DialogTitle>
        <DialogDescription>
          Ask a question about your transactions in a line, and pick how to draw it. The dashboard's date range and
          person filter apply unless you pin a range.
        </DialogDescription>
      </DialogHeader>
      <DialogBody className="gap-0 p-0 lg:flex-row">
        <div className="flex min-w-0 flex-1 flex-col gap-4 p-4 lg:max-w-[28rem] lg:border-r lg:border-border">
          <label className="flex flex-col gap-1.5 text-sm font-medium">
            Title
            <Input
              value={title}
              maxLength={MAX_TITLE_LENGTH}
              placeholder="Untitled panel"
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="custom-panel-query" className="text-sm font-medium">
              Query
            </label>
            <div className="relative">
              <textarea
                id="custom-panel-query"
                ref={inputRef}
                data-autofocus=""
                rows={3}
                spellCheck={false}
                autoComplete="off"
                autoCapitalize="off"
                maxLength={MAX_EXPR_LENGTH + 100}
                value={expr}
                placeholder="sum(spend) by category"
                role="combobox"
                aria-expanded={showList}
                aria-controls={listId}
                aria-autocomplete="list"
                aria-activedescendant={showList ? `${listId}-${active}` : undefined}
                aria-invalid={parsed?.ok === false}
                aria-describedby="custom-panel-query-status"
                className={cn(
                  "w-full resize-y rounded-md border bg-transparent px-3 py-2 font-mono text-sm shadow-sm placeholder:text-muted-foreground",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  parsed?.ok === false ? "border-destructive" : "border-input",
                )}
                onChange={(e) => {
                  setExpr(e.target.value);
                  setCaret(e.target.selectionStart);
                  setActive(0);
                  setOpen(true);
                }}
                onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
                onKeyDown={onKeyDown}
                onBlur={() => setOpen(false)}
              />
              {showList ? (
                <ul
                  id={listId}
                  role="listbox"
                  aria-label="Suggestions"
                  className="absolute left-0 right-0 top-full z-10 mt-1 max-h-52 overflow-auto rounded-md border border-border bg-card p-1 shadow-md"
                >
                  {suggestions.items.map((item, i) => (
                    <li
                      key={`${item.label}-${i}`}
                      id={`${listId}-${i}`}
                      role="option"
                      aria-selected={i === active}
                      className={cn(
                        "flex cursor-pointer items-baseline justify-between gap-3 rounded px-2 py-1 text-sm",
                        i === active ? "bg-muted" : "hover:bg-muted/60",
                      )}
                      // mousedown, not click: the textarea would blur (and close the list) first.
                      onMouseDown={(e) => {
                        e.preventDefault();
                        accept(item);
                      }}
                    >
                      <span className="font-mono">{item.label}</span>
                      {item.detail ? <span className="truncate text-xs text-muted-foreground">{item.detail}</span> : null}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
            <div id="custom-panel-query-status" className="flex flex-col gap-1.5" aria-live="polite">
              {parsed?.ok === false ? (
                <div role="alert" className="flex flex-col gap-1.5" data-testid="query-error">
                  <p className="text-sm text-destructive">
                    <span className="font-medium">Character {parsed.error.start + 1}:</span> {parsed.error.message}
                  </p>
                  <ErrorSnippet text={expr} error={parsed.error} />
                </div>
              ) : null}
              {parsed?.ok
                ? parsed.warnings.map((w, i) => (
                    <p key={i} className="text-xs text-amber-700 dark:text-amber-400" data-testid="query-warning">
                      {w.message}
                    </p>
                  ))
                : null}
              {parsed === null ? (
                <p className="text-xs text-muted-foreground">Start typing, or pick an example below. Press Ctrl+Space for suggestions.</p>
              ) : null}
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">Examples</span>
            <div className="flex flex-wrap gap-1.5">
              {examples.map((ex) => (
                <button
                  key={ex.expr}
                  type="button"
                  title={ex.expr}
                  className="rounded-full border border-border px-2.5 py-1 text-xs hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => {
                    setExpr(ex.expr);
                    setCaret(ex.expr.length);
                    setChosenViz(null);
                  }}
                >
                  {ex.note}
                </button>
              ))}
            </div>
          </div>

          <details className="rounded-md border border-border text-sm">
            <summary className="cursor-pointer select-none px-3 py-2 font-medium">Syntax help</summary>
            <dl className="flex flex-col gap-2 border-t border-border px-3 py-2">
              {HELP.map((h) => (
                <div key={h.term}>
                  <dt className="text-xs font-semibold">{h.term}</dt>
                  <dd className="text-xs text-muted-foreground">{h.text}</dd>
                </div>
              ))}
            </dl>
          </details>

          <fieldset className="flex flex-col gap-2">
            <legend className="mb-1 text-sm font-medium">Show as</legend>
            <div className="flex flex-wrap gap-2">
              {allowed ? (
                <SegmentedControl
                  label="Visualization"
                  value={viz}
                  options={allowed.map((v) => ({ value: v, label: VIZ_LABELS[v] }))}
                  onChange={setChosenViz}
                  size="sm"
                  className="flex-wrap"
                />
              ) : (
                <p className="text-xs text-muted-foreground">Choices appear once the query is valid.</p>
              )}
            </div>
          </fieldset>

          <div className="flex flex-col gap-2">
            <label className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <span className="font-medium">Date range</span>
              <select
                aria-label="Date range"
                className="h-8 rounded-md border border-input bg-transparent px-2 text-sm"
                value={pinnedDays === null ? "inherit" : String(pinnedDays)}
                onChange={(e) => setPinnedDays(e.target.value === "inherit" ? null : Number(e.target.value))}
              >
                <option value="inherit">Follow the dashboard</option>
                {PINNED_DAYS.map((d) => (
                  <option key={d} value={d}>
                    Always the last {d} days
                  </option>
                ))}
              </select>
            </label>
            {viz === "stat" && parsed?.ok ? (
              <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={compare} onChange={(e) => setCompare(e.target.checked)} />
                  <span className="font-medium">Compare with an earlier period</span>
                </label>
                {compare ? (
                  <select
                    aria-label="Compare with"
                    className="h-8 rounded-md border border-input bg-transparent px-2 text-sm"
                    value={baseline}
                    onChange={(e) => setBaseline(e.target.value as ComparisonBaseline)}
                  >
                    {COMPARISON_BASELINES.map((b) => (
                      <option key={b} value={b}>
                        {COMPARISON_BASELINE_LABELS[b]}
                      </option>
                    ))}
                  </select>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>

        <div className="flex min-w-0 flex-1 flex-col gap-2 bg-muted/30 p-4" data-testid="editor-preview">
          <span className="text-xs font-medium text-muted-foreground">Preview</span>
          <div className="h-72 lg:min-h-80 lg:flex-1">
            {previewParsed?.ok ? (
              <CustomPanel config={previewRecord} scope={scope} vocab={vocab} today={today} />
            ) : (
              <div className="flex h-full items-center justify-center rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
                {previewParsed ? "Fix the query to see a preview." : "Your panel will appear here."}
              </div>
            )}
          </div>
        </div>
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button disabled={!canSave} onClick={() => onSave(config)}>
          {mode === "add" ? "Add panel" : "Save changes"}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
