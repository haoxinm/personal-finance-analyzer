import * as React from "react";

import type { components } from "@/api/client";
import { useSettings, useTaxonomy } from "@/api/hooks";
import { CategoryBadge } from "@/components/primitives/category-badge";
import { EmptyState, ErrorState, LoadingState } from "@/components/primitives/states";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { useToast } from "@/components/ui/use-toast";
import { useUpdateSettings } from "@/screens/settings/lib/hooks";
import { cn } from "@/utils";

import { type LearnedMerchant, useForgetLearned, useLearned, usePromoteLearned } from "./learned-hooks";
import { useApplyRuleFlow } from "./use-apply-rule-flow";

type ClassifySettings = components["schemas"]["ClassifySettings"];

const DEFAULT_CLASSIFY: ClassifySettings = {
  learn_from_corrections: true,
  learn_min_support: 2,
  learn_token_fallback: false,
};

function plural(count: number, noun: string): string {
  return `${count.toLocaleString()} ${noun}${count === 1 ? "" : "s"}`;
}

/** "3 days · 5 transactions · 86%" */
function evidenceText(m: LearnedMerchant): string {
  return `${plural(m.votes, "day")} · ${plural(m.transactions, "transaction")} · ${Math.round(m.share * 100)}%`;
}

function formatLastSeen(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function LearningSettings() {
  const settings = useSettings();
  const update = useUpdateSettings();
  const { toast } = useToast();
  const data = settings.data;
  const classify = data?.classify ?? DEFAULT_CLASSIFY;
  const [minSupport, setMinSupport] = React.useState(String(classify.learn_min_support));
  // Last value sent: Enter then blur would otherwise PUT the same number twice.
  const lastCommitted = React.useRef<number | null>(null);

  React.useEffect(() => {
    setMinSupport(String(classify.learn_min_support));
  }, [classify.learn_min_support]);

  if (!data) return null;

  function save(patch: Partial<ClassifySettings>) {
    if (!data) return;
    // PUT replaces the whole document: send every other section back untouched.
    update.mutate(
      { ...data, classify: { ...classify, ...patch } },
      {
        onError: (err) => {
          lastCommitted.current = null;
          toast({
            title: "Could not save settings",
            description: err instanceof Error ? err.message : String(err),
            variant: "destructive",
          });
        },
      },
    );
  }

  function commitMinSupport() {
    const n = Number.parseInt(minSupport, 10);
    if (!Number.isInteger(n) || n < 1) {
      setMinSupport(String(classify.learn_min_support));
      return;
    }
    if (update.isPending || n === lastCommitted.current || n === classify.learn_min_support) return;
    lastCommitted.current = n;
    save({ learn_min_support: n });
  }

  const disabled = update.isPending;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Learning</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 text-sm">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={classify.learn_from_corrections}
            disabled={disabled}
            onChange={(e) => save({ learn_from_corrections: e.target.checked })}
          />
          Learn from my corrections
        </label>
        <label className="flex items-center gap-2">
          <span>Days of corrections needed</span>
          <Input
            type="number"
            min={1}
            step={1}
            className="w-20"
            aria-label="Minimum days of corrections"
            value={minSupport}
            disabled={disabled || !classify.learn_from_corrections}
            onChange={(e) => setMinSupport(e.target.value)}
            onBlur={commitMinSupport}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitMinSupport();
            }}
          />
        </label>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={classify.learn_token_fallback}
            disabled={disabled || !classify.learn_from_corrections}
            onChange={(e) => save({ learn_token_fallback: e.target.checked })}
          />
          Guess from similar merchants
        </label>
      </CardContent>
    </Card>
  );
}

export function LearnedTab() {
  const [showPending, setShowPending] = React.useState(false);
  const learned = useLearned(showPending);
  const taxonomy = useTaxonomy();
  const forget = useForgetLearned();
  const promote = usePromoteLearned();
  const { toast } = useToast();
  const applyFlow = useApplyRuleFlow();
  const [offer, setOffer] = React.useState<{
    id: number;
    pattern: string;
    kind: string | null;
    matches: number;
  } | null>(null);

  function names(m: LearnedMerchant) {
    const category = taxonomy.data?.find((c) => c.key === m.category_key);
    const sub = category?.subcategories.find((s) => s.key === m.subcategory_key);
    return { category: category?.name, subcategory: sub?.name ?? m.subcategory_key };
  }

  function fail(title: string, err: unknown) {
    toast({
      title,
      description: err instanceof Error ? err.message : String(err),
      variant: "destructive",
    });
  }

  function onForget(m: LearnedMerchant) {
    if (
      !window.confirm(
        `Forget what was learned about "${m.merchant_name}"? Transactions already filed keep their category.`,
      )
    )
      return;
    forget.mutate(m.merchant_key, {
      onSuccess: () => toast({ title: "Forgotten", variant: "success" }),
      onError: (err) => fail("Could not forget", err),
    });
  }

  function onPromote(m: LearnedMerchant) {
    promote.mutate(m.merchant_key, {
      onSuccess: (rule) => {
        const matches = rule.existing_matches ?? 0;
        toast({ title: `Rule created for "${m.merchant_name}"`, variant: "success" });
        setOffer(
          matches > 0
            ? { id: rule.id, pattern: rule.pattern, kind: rule.kind ?? null, matches }
            : null,
        );
      },
      onError: (err) => fail("Could not make a rule", err),
    });
  }

  const rows = learned.data ?? [];

  return (
    <div className="flex flex-col gap-4">
      <LearningSettings />

      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={showPending}
          onChange={(e) => setShowPending(e.target.checked)}
        />
        Show pending
      </label>

      {offer ? (
        <div
          role="status"
          data-testid="apply-offer"
          className="flex flex-wrap items-center gap-3 rounded-md border border-border bg-muted/40 p-3 text-sm"
        >
          <span>
            &ldquo;{offer.pattern}&rdquo; also matches {plural(offer.matches, "transaction")} you
            already have. Rules only apply to new imports unless you apply them. Transactions you
            categorized yourself are never changed.
          </span>
          <Button
            type="button"
            size="sm"
            disabled={applyFlow.busy}
            onClick={() => applyFlow.start(offer)}
          >
            {applyFlow.busy ? "Checking…" : `Apply to ${offer.matches} existing`}
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setOffer(null)}>
            Not now
          </Button>
        </div>
      ) : null}
      {applyFlow.dialog}

      {learned.isPending ? (
        <LoadingState />
      ) : learned.isError ? (
        <ErrorState
          title="Could not load learned mappings"
          description={String(learned.error)}
          onRetry={() => void learned.refetch()}
        />
      ) : rows.length === 0 ? (
        <EmptyState
          title="Nothing learned yet"
          description="Correct the same merchant on two different days and it will be filed automatically; explicit rules always win."
        />
      ) : (
        <ul className="flex flex-col divide-y divide-border rounded-lg border border-border">
          {rows.map((m) => {
            const n = names(m);
            return (
              <li
                key={m.merchant_key}
                data-testid="learned-row"
                className={cn(
                  "flex flex-wrap items-center gap-3 p-3 text-sm",
                  !m.active && "opacity-60",
                )}
              >
                <div className="min-w-0 flex-1 basis-48">
                  <div className="truncate font-medium">{m.merchant_name}</div>
                  <div className="text-xs text-muted-foreground">
                    {evidenceText(m)} · last seen {formatLastSeen(m.last_seen)}
                    {m.active ? "" : " · pending"}
                  </div>
                </div>
                <div className="w-56 max-w-full">
                  <CategoryBadge
                    categoryKey={m.category_key}
                    label={n.category}
                    subcategoryLabel={n.subcategory}
                  />
                </div>
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={promote.isPending}
                    aria-label={`Make a rule for ${m.merchant_name}`}
                    onClick={() => onPromote(m)}
                  >
                    Make a rule
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={forget.isPending}
                    aria-label={`Forget ${m.merchant_name}`}
                    onClick={() => onForget(m)}
                  >
                    Forget
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
