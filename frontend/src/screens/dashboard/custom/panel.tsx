import * as React from "react";

import { LoadingState } from "@/components/primitives/states";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

import { computePeriodComparison, formatRange, type IsoRange } from "../period-comparison";
import { panelTitle, parseCustomConfig, type CustomConfig } from "./config";
import { parseQuery, type QueryAst, type Vocabulary } from "./lang";
import { useCustomQuery, type CustomScope } from "./use-custom-query";
import { Viz, type Comparison } from "./viz";

export function localToday(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** The last `days` days up to and including `today`. */
export function lastDays(days: number, today: string): IsoRange {
  const [y, m, d] = today.split("-").map(Number);
  const end = Date.UTC(y!, m! - 1, d!);
  return { from: new Date(end - (days - 1) * 86_400_000).toISOString().slice(0, 10), to: today };
}

export interface CustomPanelProps {
  /** The layout item's saved `config`. */
  config: Record<string, unknown> | undefined;
  /** The dashboard's own filters (user, currency and, unless the panel pins one, the date range). */
  scope: CustomScope;
  vocab?: Vocabulary;
  enabled?: boolean;
  /** Today's ISO date; injectable for tests. */
  today?: string;
}

/**
 * A user-defined panel. It never throws into the page: an unreadable config, a query that does not
 * parse and a query the server rejects each show an explanatory card in the panel's own box.
 */
export function CustomPanel({ config, scope, vocab, enabled = true, today }: CustomPanelProps) {
  const todayIso = today ?? localToday();
  const title = panelTitle(config);
  const parsed = React.useMemo(() => parseCustomConfig(config), [config]);
  const cfg: CustomConfig | null = parsed.ok ? parsed.config : null;
  const query = React.useMemo(() => (cfg ? parseQuery(cfg.expr, vocab) : null), [cfg, vocab]);
  const ast: QueryAst | null = query?.ok ? query.ast : null;

  const compareOn = cfg?.viz === "stat" && cfg.options.compare;
  const pinned = cfg?.options.pinnedDays ?? null;
  const base = pinned !== null ? lastDays(pinned, todayIso) : { from: scope.dateFrom, to: scope.dateTo };
  const comparison = compareOn ? computePeriodComparison(base, todayIso, cfg.options.baseline) : null;
  const currentRange = comparison ? comparison.current : base;

  const currentScope: CustomScope = { ...scope, dateFrom: currentRange.from, dateTo: currentRange.to };
  const previousScope: CustomScope = { ...scope, dateFrom: comparison?.previous.from, dateTo: comparison?.previous.to };
  const current = useCustomQuery(ast, currentScope, enabled);
  const previous = useCustomQuery(ast, previousScope, enabled && comparison !== null);

  let description: string | null = null;
  if (pinned !== null) description = `Last ${pinned} days`;

  let body: React.ReactNode;
  if (!parsed.ok) {
    body = <PanelProblem heading="This panel can't be shown" message={parsed.reason} hint="Edit the panel to fix it, or hide it." />;
  } else if (query && !query.ok) {
    body = (
      <PanelProblem
        heading="This query doesn't parse"
        message={query.error.message}
        hint={`At character ${query.error.start + 1}: ${cfg!.expr.slice(0, 80)}`}
      />
    );
  } else if (current.error) {
    body = (
      <PanelProblem
        heading="This query couldn't run"
        message={current.error.message}
        action={
          <Button size="sm" variant="outline" onClick={() => void current.refetch()}>
            Try again
          </Button>
        }
      />
    );
  } else if (!current.data || (comparison && previous.isLoading)) {
    body = <LoadingState rows={2} />;
  } else {
    const cmp: Comparison | undefined =
      comparison && !previous.error
        ? { value: previous.data?.rows[0]?.value ?? null, label: formatRange(comparison.previous, todayIso) }
        : undefined;
    body = <Viz result={current.data} viz={cfg!.viz} currency={scope.currency} comparison={cmp} />;
  }

  return (
    <Card className="flex h-full flex-col" data-testid="custom-panel">
      <CardHeader className="space-y-0">
        <CardTitle className="truncate">{title}</CardTitle>
        {description ? <CardDescription>{description}</CardDescription> : null}
      </CardHeader>
      <CardContent className="min-h-0 flex-1 overflow-auto">{body}</CardContent>
    </Card>
  );
}

function PanelProblem({
  heading,
  message,
  hint,
  action,
}: {
  heading: string;
  message: string;
  hint?: string;
  action?: React.ReactNode;
}) {
  return (
    <div
      role="alert"
      className="flex h-full min-h-24 flex-col items-start justify-center gap-1.5 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm"
      data-testid="custom-panel-error"
    >
      <p className="font-medium text-destructive">{heading}</p>
      <p className="text-foreground">{message}</p>
      {hint ? <p className="break-all text-xs text-muted-foreground">{hint}</p> : null}
      {action}
    </div>
  );
}
