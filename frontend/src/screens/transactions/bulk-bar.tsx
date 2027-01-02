import * as React from "react";

import { Button } from "@/components/ui/button";

import type { BulkUpdatePatch } from "./api";
import { KINDS, type Category, type Kind } from "./types";

export interface BulkBarProps {
  selectedCount: number;
  totalMatching: number;
  loadedCount: number;
  categories: Category[];
  onSelectAllMatching: () => void;
  onClear: () => void;
  onApply: (patch: BulkUpdatePatch) => void;
  applying?: boolean;
  /** Hand every selected row that was edited by hand back to automatic classification. */
  onRevert?: () => void;
  reverting?: boolean;
  selectingAll?: boolean;
  /** The selection is "everything the filters match" (not rows the user ticked): applying a label
   *  then asks for confirmation, with the count, first. */
  allMatchingSelected?: boolean;
  /** Leave the selected rows out of totals (`true`), or count them again (`false`). */
  onExclude?: (excluded: boolean) => void;
  excluding?: boolean;
}

/**
 * The bulk-edit bar: appears once at least one row is selected, and applies a category or kind to
 * every selected transaction via `POST /transactions/bulk-update` (§3.12). "Select all N
 * matching filters" resolves the *whole* filtered set into ids first (`useAllMatchingIds`) —
 * without it, a selection could only ever cover what has scrolled into memory so far.
 */
export function BulkBar({
  selectedCount,
  totalMatching,
  loadedCount,
  categories,
  onSelectAllMatching,
  onClear,
  onApply,
  applying,
  onRevert,
  reverting,
  selectingAll,
  allMatchingSelected,
  onExclude,
  excluding,
}: BulkBarProps) {
  const [categoryKey, setCategoryKey] = React.useState("");
  const [subcategoryKey, setSubcategoryKey] = React.useState("");
  const [kind, setKind] = React.useState<Kind | "">("");
  const [confirming, setConfirming] = React.useState(false);

  const selectedCategory = categories.find((c) => c.key === categoryKey);
  const selectedSubcategory = selectedCategory?.subcategories.find((s) => s.key === subcategoryKey);
  const patch: BulkUpdatePatch = {
    ...(selectedSubcategory ? { categoryKey, subcategoryKey } : {}),
    ...(kind ? { kind } : {}),
  };
  const hasChanges = categoryKey ? selectedSubcategory !== undefined : kind !== "";
  const canApply = hasChanges && !applying;

  if (confirming && allMatchingSelected && hasChanges) {
    const changes = [
      selectedCategory && selectedSubcategory && `category to ${selectedCategory.name} / ${selectedSubcategory.name}`,
      kind && `kind to ${kind}`,
    ].filter(Boolean).join(" and ");
    return (
      <div
        role="alertdialog"
        aria-label="Confirm bulk update"
        className="flex flex-wrap items-center gap-3 rounded-lg border border-destructive/40 bg-destructive/5 p-3"
      >
        <span className="text-sm">
          Set <strong>{changes}</strong> on all <strong>{selectedCount.toLocaleString()}</strong> matching transactions?
        </span>
        <Button
          type="button"
          size="sm"
          disabled={applying}
          onClick={() => {
            setConfirming(false);
            onApply(patch);
          }}
        >
          {applying ? "Applying…" : `Yes, apply to ${selectedCount.toLocaleString()}`}
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={() => setConfirming(false)}>
          Cancel
        </Button>
      </div>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-primary/30 bg-primary/5 p-3">
      <span className="text-sm font-medium">
        {allMatchingSelected ? `All ${selectedCount.toLocaleString()} matching selected` : `${selectedCount} selected`}
        {totalMatching > loadedCount && selectedCount < totalMatching ? (
          <Button type="button" variant="link" size="sm" onClick={onSelectAllMatching} disabled={selectingAll}>
            {selectingAll ? "Selecting…" : `Select all ${totalMatching} matching filters`}
          </Button>
        ) : null}
      </span>

      <select
        className="h-9 rounded-md border border-input bg-transparent px-2 text-sm"
        value={categoryKey}
        onChange={(e) => {
          setCategoryKey(e.target.value);
          setSubcategoryKey("");
        }}
        aria-label="Bulk category"
      >
        <option value="">Category…</option>
        {categories.map((category) => (
          <option key={category.key} value={category.key}>
            {category.name}
          </option>
        ))}
      </select>
      <select
        className="h-9 rounded-md border border-input bg-transparent px-2 text-sm"
        value={subcategoryKey}
        onChange={(e) => setSubcategoryKey(e.target.value)}
        disabled={!selectedCategory}
        aria-label="Bulk subcategory"
      >
        <option value="">Subcategory…</option>
        {selectedCategory?.subcategories.map((subcategory) => (
          <option key={subcategory.key} value={subcategory.key}>
            {subcategory.name}
          </option>
        ))}
      </select>
      <select
        className="h-9 rounded-md border border-input bg-transparent px-2 text-sm"
        value={kind}
        onChange={(e) => setKind(e.target.value as Kind | "")}
        aria-label="Bulk kind"
      >
        <option value="">Leave kind unchanged</option>
        {KINDS.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </select>

      <Button
        type="button"
        size="sm"
        disabled={!canApply}
        onClick={() => {
          if (allMatchingSelected) setConfirming(true);
          else onApply(patch);
        }}
      >
        {applying ? "Applying…" : `Apply to ${selectedCount}`}
      </Button>
      {onRevert ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={reverting || applying}
          onClick={onRevert}
          title="Remove your one-time edits from the selected transactions and let the rules decide again. Rows you never edited are left as they are."
        >
          {reverting ? "Reverting…" : "Revert to automatic"}
        </Button>
      ) : null}
      {onExclude ? (
        <>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={excluding || applying}
            onClick={() => onExclude(true)}
            title="Keep the selected rows on file but leave them out of every total and chart. You can undo it."
          >
            {excluding ? "Working…" : "Exclude"}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={excluding || applying}
            onClick={() => onExclude(false)}
            title="Count the selected excluded rows in totals again"
          >
            Include again
          </Button>
        </>
      ) : null}
      <Button type="button" variant="ghost" size="sm" onClick={onClear}>
        Clear selection
      </Button>
    </div>
  );
}
