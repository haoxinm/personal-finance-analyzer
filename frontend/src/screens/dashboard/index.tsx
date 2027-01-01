import * as React from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";

import type { DateRange } from "@/components/primitives/date-range-picker";
import { Page, PageHeader } from "@/components/primitives/page";
import { EmptyState, ErrorState, LoadingState } from "@/components/primitives/states";
import { Button } from "@/components/ui/button";
import { useTaxonomy } from "@/api/hooks";
import { ChartTypeToggle } from "@/components/primitives/chart-type-toggle";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useToast } from "@/components/ui/use-toast";
import { usePersistentChoice, usePersistentIdSelection } from "@/hooks/use-persistent-choice";
import { COMPARE_USER_PARAM, SELECTED_USER_PARAM, useSelectedUser } from "@/hooks/use-selected-user";
import { useSpendQueryParams } from "@/hooks/use-spend-query-params";

import { stableColorMap } from "./chart-colors";
import { CategoryLines } from "./components/category-lines";
import { CategoryPie } from "./components/category-pie";
import { CategoryStackedBar } from "./components/category-stacked-bar";
import { AttentionHint } from "./components/attention-hint";
import { CurrencyBanner } from "./components/currency-banner";
import { CategoryBarsByUser, CategoryLinesByUser, CategoryPiesByUser } from "./components/category-by-user";
import { FiltersBar, OVERVIEW_MODES, type OverviewMode } from "./components/filters-bar";
import { TopMerchantsByUser } from "./components/top-merchants-by-user";
import { TrendByUser } from "./components/trend-by-user";
import { MonthOverMonth } from "./components/month-over-month";
import { TopMerchants } from "./components/top-merchants";
import { TrendBars } from "./components/trend-bars";
import { TrendLine } from "./components/trend-line";
import { UserComparison } from "./components/user-comparison";
import { CustomPanelEditor } from "./custom/editor-dialog";
import { BLANK_CONFIG, TEMPLATES, panelTitle, parseCustomConfig, sizeForViz, toRecord, type CustomConfig } from "./custom/config";
import { CustomPanel } from "./custom/panel";
import { parseQuery, type Vocabulary } from "./custom/lang";
import { isContentSized, planSplit } from "./custom/split";
import { DashboardGrid } from "./layout/grid";
import { NaturalHeight } from "./layout/natural-height";
import { useContainerWidth } from "./layout/use-container-width";
import {
  PANEL_DEFS,
  STACK_BREAKPOINT,
  addPanel,
  addablePanels,
  compact,
  defaultLayout,
  duplicateItem,
  layoutsEqual,
  removeItem,
  setItemConfig,
  type Layout,
  type LayoutItem,
  type PanelType,
} from "./layout/model";
import { useDashboardLayout } from "./layout/use-dashboard-layout";
import {
  type DashboardFilters,
  useAccounts,
  useCategoryBreakdown,
  useDismissAllAttention,
  useImportAttention,
  useTopMerchants,
  useTrend,
  useUserBreakdown,
} from "./hooks";
import { MIN_SPLIT_USERS, resolveSplitUsers, splitUserIds } from "./split";
import {
  buildCategoryDrillParams,
  defaultCategoryLabel,
  detectOtherCurrencies,
  distinctCategories,
  pivotByCategory,
  totalsByUser,
} from "./logic";

const CATEGORY_CHART_TYPES = ["bar", "line", "pie"] as const;
const TREND_CHART_TYPES = ["line", "bar"] as const;

/**
 * The Spending Overview screen (P3-D): period selector, category composition over time, an overall
 * trend line, top merchants, the most recent period-over-period change, a per-user comparison
 * when more than one user exists, and the D5 mixed-currency banner. Every chart degrades to an
 * `EmptyState` before any data exists, rather than rendering an empty axis.
 */
export default function DashboardScreen() {
  const [params, setParams] = useSpendQueryParams();
  const sel = useSelectedUser();
  const accountsQuery = useAccounts();
  const navigate = useNavigate();
  const { search: currentSearch } = useLocation();

  const granularity = params.granularity ?? "month";
  const currency = params.currency ?? "USD";

  const scopeUserIds = sel.userIds ?? params.userIds;
  const users = sel.users;

  // "By user" mode: every panel shows each (selected) user's data side by side. Offered when two or
  // more users are in scope (everyone, or a multi-user selection); one selected user has nothing to compare.
  const scopeUsers = React.useMemo(
    () => users.filter((u) => !scopeUserIds || scopeUserIds.includes(u.id)),
    [users, scopeUserIds],
  );
  const scopeUserKey = scopeUsers.map((u) => u.id);
  const splitAvailable = scopeUsers.length >= MIN_SPLIT_USERS;
  const [overviewMode, setOverviewMode] = usePersistentChoice<OverviewMode>(
    "pfa:overview:mode",
    OVERVIEW_MODES,
    "combined",
  );
  const [selectedSplitIds, setSelectedSplitIds] = usePersistentIdSelection("pfa:overview:split-users", scopeUserKey);
  const splitActive = splitAvailable && overviewMode === "by-user";
  const splitUsers = React.useMemo(
    () => resolveSplitUsers(users, scopeUserIds, selectedSplitIds),
    [users, scopeUserIds, selectedSplitIds],
  );
  const splitIdsFilter = splitUserIds(splitUsers, scopeUserIds, users);

  const filters: DashboardFilters = React.useMemo(
    () => ({
      userIds: splitActive ? splitIdsFilter : scopeUserIds,
      dateFrom: params.dateFrom,
      dateTo: params.dateTo,
      currency,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [splitActive, splitIdsFilter?.join(","), scopeUserIds?.join(","), params.dateFrom, params.dateTo, currency],
  );

  // The by-user comparison only makes sense across everyone; one selected user is a single bar.
  // (By user mode shows the same thing in every panel, so the extra panel is redundant there.)
  const showUserComparison = users.length > 1 && sel.selectedUserId === null && !splitActive;
  const ready = !sel.isLoading;

  const importAttention = useImportAttention(sel.selectedUserId ?? undefined, ready);
  const dismissAllAttention = useDismissAllAttention(sel.selectedUserId ?? undefined);
  const categoryQuery = useCategoryBreakdown(filters, granularity, ready, splitActive);
  const trendQuery = useTrend(filters, granularity, ready, splitActive);
  const topMerchantsQuery = useTopMerchants(filters, splitActive ? (splitUsers.length > 2 ? 3 : 5) : 8, ready, splitActive);
  const userBreakdownQuery = useUserBreakdown(filters, showUserComparison && ready);

  const dateRange: DateRange = { from: params.dateFrom ?? null, to: params.dateTo ?? null };

  const currencyOptions = React.useMemo(() => {
    const set = new Set<string>([currency]);
    for (const account of accountsQuery.data ?? []) set.add(account.currency);
    return Array.from(set).sort();
  }, [accountsQuery.data, currency]);

  const otherCurrencies = React.useMemo(
    () => detectOtherCurrencies(accountsQuery.data ?? [], currency),
    [accountsQuery.data, currency],
  );

  const userTotals = React.useMemo(() => totalsByUser(userBreakdownQuery.data ?? []), [userBreakdownQuery.data]);

  const [categoryChart, setCategoryChart] = usePersistentChoice<(typeof CATEGORY_CHART_TYPES)[number]>(
    "pfa:overview:category-chart",
    CATEGORY_CHART_TYPES,
    "bar",
  );
  const [trendChart, setTrendChart] = usePersistentChoice<(typeof TREND_CHART_TYPES)[number]>(
    "pfa:overview:trend-chart",
    TREND_CHART_TYPES,
    "line",
  );

  // One colour map and one label lookup for all three category charts, so a category keeps its
  // colour and its taxonomy name when the chart type changes.
  const taxonomyQuery = useTaxonomy();
  const categoryColors = React.useMemo(() => {
    const order = Array.isArray(taxonomyQuery.data) ? taxonomyQuery.data.map((c) => c.key) : [];
    return stableColorMap(distinctCategories(pivotByCategory(categoryQuery.data ?? [])), order);
  }, [categoryQuery.data, taxonomyQuery.data]);
  const labelFor = React.useMemo(() => {
    const names = new Map<string, string>();
    if (Array.isArray(taxonomyQuery.data)) {
      for (const category of taxonomyQuery.data) names.set(category.key, category.name);
    }
    return (key: string) => names.get(key) ?? defaultCategoryLabel(key);
  }, [taxonomyQuery.data]);

  // Pie slice / legend click: the Transactions grid for that category in the current range.
  function showCategoryTransactions(key: string, userId?: number) {
    const next = buildCategoryDrillParams(key, {
      currency,
      userIds: userId !== undefined ? [userId] : filters.userIds,
      dateFrom: params.dateFrom,
      dateTo: params.dateTo,
    });
    // Keep the user view and an active compare.
    for (const carried of [SELECTED_USER_PARAM, COMPARE_USER_PARAM]) {
      const value = new URLSearchParams(currentSearch).get(carried);
      if (value) next.set(carried, value);
    }
    navigate({ pathname: "/spending/transactions", search: `?${next.toString()}` });
  }

  const pieCaption =
    params.dateFrom || params.dateTo
      ? `Share of spending, ${params.dateFrom ?? "start"} – ${params.dateTo ?? "today"}`
      : "Share of spending, all dates";

  // --- Layout: saved per user; `draft` is non-null exactly while editing. ---------------------------
  const { toast } = useToast();
  const layoutOwner = sel.selectedUserId ?? users.find((u) => u.is_default)?.id ?? users[0]?.id ?? null;
  const saved = useDashboardLayout(layoutOwner);
  const [draft, setDraft] = React.useState<Layout | null>(null);
  const [addOpen, setAddOpen] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  // The custom-panel editor: adding a new panel (`itemId` null) or editing one on the layout.
  const [editor, setEditor] = React.useState<{ itemId: string | null; initial: CustomConfig } | null>(null);
  const gridRef = React.useRef<HTMLDivElement>(null);
  const gridWidth = useContainerWidth(gridRef);
  // Narrow containers (phones, a compare pane): one stacked column, no editing.
  const stacked = gridWidth > 0 && gridWidth < STACK_BREAKPOINT;
  const editing = draft !== null && !stacked;

  // Panels that have nothing to show for the current selection (By user with one user) are
  // neither drawn nor offered, but keep their saved slot.
  const isAvailable = React.useCallback(
    (type: PanelType) => type !== "by-user" || showUserComparison,
    [showUserComparison],
  );
  const shownLayout = editing && draft ? draft : saved.layout;
  const visibleItems = React.useMemo(
    () => shownLayout.items.filter((i) => isAvailable(i.type)),
    [shownLayout, isAvailable],
  );
  const gridItems = React.useMemo(() => (editing ? visibleItems : compact(visibleItems)), [editing, visibleItems]);
  const addable = draft ? addablePanels(draft.items).filter(isAvailable) : [];

  const customScope = React.useMemo(
    () => ({ currency, userIds: filters.userIds, dateFrom: filters.dateFrom, dateTo: filters.dateTo }),
    [currency, filters.userIds, filters.dateFrom, filters.dateTo],
  );
  const vocab: Vocabulary = React.useMemo(
    () => ({
      categories: Array.isArray(taxonomyQuery.data) ? taxonomyQuery.data.map((c) => ({ key: c.key, name: c.name })) : [],
      users: users.map((u) => u.name),
    }),
    [taxonomyQuery.data, users],
  );

  function saveCustomPanel(config: CustomConfig) {
    const target = editor?.itemId ?? null;
    setDraft((d) => {
      if (!d) return d;
      return {
        ...d,
        items: target
          ? setItemConfig(d.items, target, toRecord(config))
          : addPanel(d.items, "custom", toRecord(config), sizeForViz(config.viz)),
      };
    });
    setEditor(null);
  }
  function duplicatePanel(item: LayoutItem) {
    const parsed = parseCustomConfig(item.config);
    const config = parsed.ok
      ? toRecord({ ...parsed.config, title: `${parsed.config.title || panelTitle(item.config)} (copy)`.slice(0, 80) })
      : item.config;
    setDraft((d) => (d ? { ...d, items: duplicateItem(d.items, item.id, config) } : d));
  }

  function updateVisible(next: LayoutItem[]) {
    setDraft((d) =>
      d ? { ...d, items: [...next, ...d.items.filter((i) => !isAvailable(i.type))] } : d,
    );
  }
  function startEditing() {
    setDraft({ ...saved.layout, items: compact(saved.layout.items.filter((i) => isAvailable(i.type))).concat(saved.layout.items.filter((i) => !isAvailable(i.type))) });
  }
  function stopEditing() {
    setDraft(null);
    setAddOpen(false);
  }
  async function finishEditing() {
    if (!draft) return;
    const next: Layout = { ...draft, items: compact(draft.items) };
    setSaving(true);
    try {
      if (layoutsEqual(next, saved.layout)) {
        // Nothing changed.
      } else if (layoutsEqual(next, defaultLayout())) {
        await saved.reset();
      } else {
        await saved.save(next);
      }
      stopEditing();
    } catch (err) {
      toast({
        variant: "destructive",
        title: "Couldn't save the layout",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSaving(false);
    }
  }
  React.useEffect(() => {
    // Squeezing the page narrow while editing drops the draft rather than saving half an edit.
    if (stacked && draft) setDraft(null);
  }, [stacked, draft]);

  function renderPanel(item: LayoutItem): React.ReactNode {
    switch (item.type) {
      case "category-spend":
        return (
          <Card className="flex h-full flex-col">
            <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0">
              <div className="flex flex-col gap-1">
                <CardTitle>Spending by category</CardTitle>
                {categoryChart === "pie" ? <CardDescription>{pieCaption}</CardDescription> : null}
              </div>
              <ChartTypeToggle
                chartLabel="Spending by category"
                value={categoryChart}
                options={CATEGORY_CHART_TYPES}
                onChange={setCategoryChart}
              />
            </CardHeader>
            <CardContent className="min-h-0 flex-1 overflow-auto">
              {splitActive ? (
                categoryChart === "pie" ? (
                  <CategoryPiesByUser
                    rows={categoryQuery.data ?? []}
                    users={splitUsers}
                    currency={currency}
                    colors={categoryColors}
                    labelFor={labelFor}
                    onSelectCategory={showCategoryTransactions}
                  />
                ) : categoryChart === "line" ? (
                  <CategoryLinesByUser
                    rows={categoryQuery.data ?? []}
                    users={splitUsers}
                    currency={currency}
                    colors={categoryColors}
                    labelFor={labelFor}
                  />
                ) : (
                  <CategoryBarsByUser
                    rows={categoryQuery.data ?? []}
                    users={splitUsers}
                    currency={currency}
                    labelFor={labelFor}
                  />
                )
              ) : categoryChart === "pie" ? (
                <CategoryPie
                  rows={categoryQuery.data ?? []}
                  currency={currency}
                  colors={categoryColors}
                  labelFor={labelFor}
                  onSelectCategory={showCategoryTransactions}
                />
              ) : categoryChart === "line" ? (
                <CategoryLines
                  rows={categoryQuery.data ?? []}
                  currency={currency}
                  colors={categoryColors}
                  labelFor={labelFor}
                />
              ) : (
                <CategoryStackedBar
                  rows={categoryQuery.data ?? []}
                  currency={currency}
                  colors={categoryColors}
                  labelFor={labelFor}
                />
              )}
            </CardContent>
          </Card>
        );
      case "trend":
        return (
          <Card className="flex h-full flex-col">
            <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0">
              <CardTitle>Trend</CardTitle>
              <ChartTypeToggle
                chartLabel="Trend"
                value={trendChart}
                options={TREND_CHART_TYPES}
                onChange={setTrendChart}
              />
            </CardHeader>
            <CardContent className="min-h-0 flex-1 overflow-auto">
              {splitActive ? (
                <TrendByUser rows={trendQuery.data ?? []} users={splitUsers} currency={currency} kind={trendChart} />
              ) : trendChart === "bar" ? (
                <TrendBars rows={trendQuery.data ?? []} currency={currency} />
              ) : (
                <TrendLine rows={trendQuery.data ?? []} currency={currency} />
              )}
            </CardContent>
          </Card>
        );
      case "period-compare":
        return (
          <Card className="flex h-full flex-col">
            <CardHeader>
              <CardTitle>This period vs. last</CardTitle>
            </CardHeader>
            <CardContent className="min-h-0 flex-1 overflow-auto">
              <NaturalHeight>
                <MonthOverMonth
                  filters={filters}
                  dateFrom={params.dateFrom}
                  dateTo={params.dateTo}
                  currency={currency}
                  enabled={ready}
                  users={splitActive ? splitUsers : undefined}
                  totalLabel={splitUsers.length < scopeUsers.length ? "Total (selected users)" : "Total"}
                />
              </NaturalHeight>
            </CardContent>
          </Card>
        );
      case "top-merchants":
        return (
          <Card className="flex h-full flex-col">
            <CardHeader>
              <CardTitle>Top merchants</CardTitle>
            </CardHeader>
            <CardContent className="min-h-0 flex-1 overflow-auto">
              <NaturalHeight>
                {splitActive ? (
                  <TopMerchantsByUser
                    rows={topMerchantsQuery.data ?? []}
                    users={splitUsers}
                    currency={currency}
                    limit={splitUsers.length > 2 ? 3 : 5}
                  />
                ) : (
                  <TopMerchants rows={topMerchantsQuery.data ?? []} currency={currency} />
                )}
              </NaturalHeight>
            </CardContent>
          </Card>
        );
      case "by-user":
        return (
          <Card className="flex h-full flex-col">
            <CardHeader>
              <CardTitle>By user</CardTitle>
            </CardHeader>
            <CardContent className="min-h-0 flex-1 overflow-auto">
              <NaturalHeight>
                {userBreakdownQuery.isLoading ? (
                  <LoadingState rows={2} />
                ) : (
                  <UserComparison totals={userTotals} users={users} currency={currency} />
                )}
              </NaturalHeight>
            </CardContent>
          </Card>
        );
      case "custom":
        return <CustomPanel
            config={item.config}
            scope={customScope}
            vocab={vocab}
            enabled={ready}
            splitUsers={splitActive ? splitUsers : undefined}
          />;
    }
  }

  /** Stacked (narrow) layout: lists and numbers size to their content, charts keep some height. */
  function stackedMinHeight(item: LayoutItem): number {
    switch (item.type) {
      case "category-spend":
        return splitActive ? 460 : 340;
      case "trend":
        return splitActive ? 320 : 280;
      case "period-compare":
        return 150;
      case "top-merchants":
      case "by-user":
        return 120;
      case "custom": {
        const cfg = parseCustomConfig(item.config);
        if (!cfg.ok) return 120;
        return cfg.config.viz === "stat" ? 140 : cfg.config.viz === "table" || cfg.config.viz === "toplist" ? 200 : 340;
      }
    }
  }

  /** Charts need a definite height; lists, numbers and tables grow with their content. */
  function stackedFixedHeight(item: LayoutItem): boolean {
    if (item.type === "category-spend" || item.type === "trend") return true;
    if (item.type !== "custom") return false;
    const cfg = parseCustomConfig(item.config);
    if (!cfg.ok) return false;
    if (cfg.config.viz === "stat") return false;
    const query = splitActive ? parseQuery(cfg.config.expr, vocab) : null;
    return !isContentSized(cfg.config.viz, query?.ok ? planSplit(query.ast) : null);
  }

  const anyError = categoryQuery.error ?? trendQuery.error ?? topMerchantsQuery.error;
  const anyLoading =
    categoryQuery.isLoading || trendQuery.isLoading || topMerchantsQuery.isLoading || sel.isLoading;

  const hasAnyData =
    (categoryQuery.data?.length ?? 0) > 0 ||
    (trendQuery.data?.length ?? 0) > 0 ||
    (topMerchantsQuery.data?.length ?? 0) > 0;

  const gridShown = !anyError && !anyLoading && hasAnyData;

  const layoutActions = !gridShown || stacked ? undefined : editing ? (
    <>
      <div className="relative">
        <Button
          size="sm"
          variant="outline"
          aria-expanded={addOpen}
          aria-haspopup="true"
          onClick={() => setAddOpen((o) => !o)}
        >
          Add panel
        </Button>
        {addOpen ? (
          <div className="absolute right-0 z-30 mt-1 w-72 rounded-md border border-border bg-card p-1 shadow-md">
            {addable.length > 0 ? (
              <>
                <p className="px-3 pb-0.5 pt-1.5 text-xs font-medium text-muted-foreground">Hidden panels</p>
                <ul aria-label="Hidden panels">
                  {addable.map((type) => (
                    <li key={type}>
                      <button
                        type="button"
                        className="w-full rounded px-3 py-1.5 text-left text-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={() => {
                          setDraft((d) => (d ? { ...d, items: addPanel(d.items, type) } : d));
                          setAddOpen(false);
                        }}
                      >
                        {PANEL_DEFS[type].title}
                      </button>
                    </li>
                  ))}
                </ul>
                <hr className="my-1 border-border" />
              </>
            ) : null}
            <p className="px-3 pb-0.5 pt-1.5 text-xs font-medium text-muted-foreground">Custom panels</p>
            <ul aria-label="Custom panels">
              <li>
                <button
                  type="button"
                  className="w-full rounded px-3 py-1.5 text-left text-sm font-medium hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => {
                    setEditor({ itemId: null, initial: BLANK_CONFIG });
                    setAddOpen(false);
                  }}
                >
                  Custom panel…
                </button>
              </li>
              {TEMPLATES.map((t) => (
                <li key={t.id}>
                  <button
                    type="button"
                    className="w-full rounded px-3 py-1.5 text-left hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => {
                      setDraft((d) => (d ? { ...d, items: addPanel(d.items, "custom", toRecord(t.config), t.size) } : d));
                      setAddOpen(false);
                    }}
                  >
                    <span className="block text-sm">{t.name}</span>
                    <span className="block text-xs text-muted-foreground">{t.description}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
      <Button size="sm" variant="outline" onClick={() => setDraft(defaultLayout())}>
        Reset to default
      </Button>
      <Button size="sm" variant="ghost" onClick={stopEditing} disabled={saving}>
        Cancel
      </Button>
      <Button size="sm" onClick={() => void finishEditing()} disabled={saving}>
        {saving ? "Saving..." : "Done"}
      </Button>
    </>
  ) : (
    <Button size="sm" variant="outline" onClick={startEditing}>
      Edit layout
    </Button>
  );

  return (
    <Page>
      <PageHeader
        title="Spending overview"
        description="Spending by category over time, top merchants, and how this period compares to the last."
        actions={layoutActions}
      />

      <FiltersBar
        dateRange={dateRange}
        onDateRangeChange={(range) => setParams({ dateFrom: range.from ?? undefined, dateTo: range.to ?? undefined })}
        granularity={granularity}
        onGranularityChange={(g) => setParams({ granularity: g })}
        currency={currency}
        currencyOptions={currencyOptions}
        onCurrencyChange={(c) => setParams({ currency: c })}
        split={
          splitAvailable
            ? {
                users: scopeUsers,
                mode: overviewMode,
                onModeChange: setOverviewMode,
                selectedIds: splitUsers.map((u) => u.id),
                onSelectedChange: setSelectedSplitIds,
              }
            : undefined
        }
      />

      <CurrencyBanner currencies={otherCurrencies} selectedCurrency={currency} />
      <AttentionHint
        userId={sel.selectedUserId}
        attention={importAttention}
        onDismissAll={() =>
          dismissAllAttention.mutate(undefined, {
            onError: (error) =>
              toast({ title: "Could not dismiss", description: error instanceof Error ? error.message : "Try again.", variant: "destructive" }),
          })
        }
        dismissing={dismissAllAttention.isPending}
      />

      <div ref={gridRef}>
      {anyError ? (
        <ErrorState
          description={anyError instanceof Error ? anyError.message : String(anyError)}
          onRetry={() => {
            void categoryQuery.refetch();
            void trendQuery.refetch();
            void topMerchantsQuery.refetch();
          }}
        />
      ) : anyLoading ? (
        <LoadingState rows={4} />
      ) : !hasAnyData ? (
        <EmptyState
          title="No data yet"
          description="Import a statement and classify its transactions to see your spending overview."
          action={
            <Button asChild size="sm" variant="outline">
              <Link to="/spending/import">Import statements</Link>
            </Button>
          }
        />
      ) : (
        <DashboardGrid
          items={gridItems}
          editing={editing}
          stacked={stacked}
          onChange={updateVisible}
          onHide={(id) => setDraft((d) => (d ? { ...d, items: removeItem(d.items, id) } : d))}
          titleFor={(item) => (item.type === "custom" ? panelTitle(item.config) : PANEL_DEFS[item.type].title)}
          renderActions={(item) =>
            item.type === "custom" ? (
              <>
                <button
                  type="button"
                  aria-label={`Edit ${panelTitle(item.config)}`}
                  title="Edit"
                  className="grid h-7 w-7 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => {
                    const parsed = parseCustomConfig(item.config);
                    setEditor({ itemId: item.id, initial: parsed.ok ? parsed.config : BLANK_CONFIG });
                  }}
                >
                  <span aria-hidden className="text-sm leading-none">✎</span>
                </button>
                <button
                  type="button"
                  aria-label={`Duplicate ${panelTitle(item.config)}`}
                  title="Duplicate"
                  className="grid h-7 w-7 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => duplicatePanel(item)}
                >
                  <span aria-hidden className="text-sm leading-none">⧉</span>
                </button>
              </>
            ) : null
          }
          stackedMinHeight={stackedMinHeight}
          stackedFixedHeight={stackedFixedHeight}
          renderPanel={renderPanel}
        />
      )}
      </div>
      {editor ? (
        <CustomPanelEditor
          mode={editor.itemId ? "edit" : "add"}
          initial={editor.initial}
          scope={customScope}
          vocab={vocab}
          onSave={saveCustomPanel}
          onCancel={() => setEditor(null)}
        />
      ) : null}
    </Page>
  );
}

export const screenMeta = { path: "/spending", title: "Overview" };
