import * as React from "react";

import { EmptyState, ErrorState, LoadingState } from "@/components/primitives/states";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/use-toast";

import { CategoryCard } from "./taxonomy-category-card";
import {
  AddCategoryDialog,
  ArchiveCategoryDialog,
  ArchiveSubcategoryDialog,
} from "./taxonomy-dialogs";
import {
  taxonomyErrorMessage,
  useEditableTaxonomy,
  useReorderCategories,
  type Category,
  type Subcategory,
} from "./taxonomy-hooks";

type Dialogs =
  | { kind: "add" }
  | { kind: "archive" | "merge"; category: Category }
  | { kind: "archive-sub"; category: Category; sub: Subcategory };

/** The Taxonomy tab: edit categories and subcategories, and approve/merge pending shop subcategories. */
export function TaxonomyTab() {
  const [showArchived, setShowArchived] = React.useState(false);
  const taxonomyQuery = useEditableTaxonomy(showArchived);
  const reorder = useReorderCategories();
  const { toast } = useToast();
  const [dialog, setDialog] = React.useState<Dialogs | null>(null);
  const addButtonRef = React.useRef<HTMLButtonElement>(null);
  const refocusAfterClose = React.useRef(false);

  // After a dialog's action succeeds its opener may be gone (archived, merged away), so the
  // dialog's own focus restore lands on <body>. Park focus on "Add category" instead.
  React.useEffect(() => {
    if (dialog === null && refocusAfterClose.current) {
      refocusAfterClose.current = false;
      addButtonRef.current?.focus();
    }
  }, [dialog]);

  const closeDialog = () => setDialog(null);
  const finishDialog = () => {
    refocusAfterClose.current = true;
    setDialog(null);
  };

  const categories = React.useMemo(() => taxonomyQuery.data ?? [], [taxonomyQuery.data]);
  const active = React.useMemo(() => categories.filter((c) => c.archived !== true), [categories]);
  const archived = React.useMemo(() => categories.filter((c) => c.archived === true), [categories]);
  const pendingCount = active.reduce(
    (sum, cat) =>
      sum + cat.subcategories.filter((s) => s.pending && !s.merged_into && s.archived !== true).length,
    0,
  );

  function moveCategory(key: string, delta: -1 | 1) {
    if (reorder.isPending) return;
    const keys = active.map((c) => c.key);
    const from = keys.indexOf(key);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= keys.length) return;
    const moved = keys.splice(from, 1)[0];
    if (moved === undefined) return;
    keys.splice(to, 0, moved);
    reorder.mutate(keys, {
      onError: (err) =>
        toast({ title: "Could not reorder categories", description: taxonomyErrorMessage(err), variant: "destructive" }),
    });
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <Button ref={addButtonRef} type="button" size="sm" onClick={() => setDialog({ kind: "add" })}>
          Add category
        </Button>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={showArchived}
            onChange={(e) => setShowArchived(e.target.checked)}
          />
          Show archived
        </label>
        {pendingCount > 0 ? (
          <p className="text-sm text-muted-foreground">
            {pendingCount} subcategor{pendingCount === 1 ? "y" : "ies"} awaiting approval or merge.
          </p>
        ) : null}
      </div>
      {taxonomyQuery.isLoading ? <LoadingState rows={4} /> : null}
      {taxonomyQuery.isError ? (
        <ErrorState
          description={taxonomyQuery.error instanceof Error ? taxonomyQuery.error.message : undefined}
          onRetry={() => void taxonomyQuery.refetch()}
        />
      ) : null}
      {taxonomyQuery.data && taxonomyQuery.data.length === 0 ? (
        <EmptyState title="No taxonomy loaded" description="Taxonomy should be seeded on startup (§3.3)." />
      ) : null}
      {[...active, ...archived].map((category) => (
        <CategoryCard
          key={category.key}
          category={category}
          index={active.indexOf(category)}
          total={active.length}
          allCategories={categories}
          reorderBusy={reorder.isPending}
          onMove={moveCategory}
          onArchive={(c) => setDialog({ kind: "archive", category: c })}
          onMerge={(c) => setDialog({ kind: "merge", category: c })}
          onArchiveSub={(c, sub) => setDialog({ kind: "archive-sub", category: c, sub })}
        />
      ))}
      {dialog?.kind === "add" ? <AddCategoryDialog onClose={closeDialog} onDone={finishDialog} /> : null}
      {dialog?.kind === "archive" || dialog?.kind === "merge" ? (
        <ArchiveCategoryDialog
          category={dialog.category}
          categories={categories}
          mode={dialog.kind}
          onClose={closeDialog}
          onDone={finishDialog}
        />
      ) : null}
      {dialog?.kind === "archive-sub" ? (
        <ArchiveSubcategoryDialog
          category={dialog.category}
          subcategory={dialog.sub}
          categories={categories}
          onClose={closeDialog}
          onDone={finishDialog}
        />
      ) : null}
    </div>
  );
}
