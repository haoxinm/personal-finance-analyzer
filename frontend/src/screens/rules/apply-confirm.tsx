import { Button } from "@/components/ui/button";

import type { RuleApplyPreview } from "./hooks";

export interface PendingApply {
  id: number;
  pattern: string;
  kind: string | null;
  preview: RuleApplyPreview;
  includeUserEdits?: boolean;
}

function plural(count: number, noun: string): string {
  return `${count.toLocaleString()} ${noun}${count === 1 ? "" : "s"}`;
}

export function ApplyConfirm({
  pending,
  busy,
  onConfirm,
  onCancel,
  onIncludeChange,
}: {
  pending: PendingApply;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  onIncludeChange?: (checked: boolean) => void;
}) {
  const { preview } = pending;
  return (
    <div
      role="alertdialog"
      aria-label="Confirm apply rule"
      className="flex flex-col gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm"
    >
      {preview.matches === 0 ? (
        <p>No existing transactions would change. Matching rows may already have this result, belong to a higher-priority rule, or be protected edits or payments. You can opt in to include protected rows below.</p>
      ) : (
        <p>Apply &ldquo;{pending.pattern}&rdquo; to <strong>{plural(preview.matches, "existing transaction")}</strong>? Each one gets the rule&rsquo;s category and is no longer flagged for review.</p>
      )}
      {(preview.skipped_protected || preview.skipped_priority || preview.skipped_unchanged) ? (
        <p>Skipped: {preview.skipped_protected ?? 0} protected edits or payments, {preview.skipped_priority ?? 0} claimed by an earlier rule, {preview.skipped_unchanged ?? 0} already matching the result.</p>
      ) : null}
      {preview.all_users ? (
        <p data-testid="apply-scope">
          This rule has no owner, so it applies to every user&rsquo;s transactions
          {preview.user_count > 1 ? ` (these belong to ${preview.user_count} users)` : ""}.
        </p>
      ) : preview.user_count > 1 ? (
        <p data-testid="apply-scope">These belong to {preview.user_count} users.</p>
      ) : null}
      {preview.kind_changes > 0 ? (
        <p data-testid="apply-kind">
          {plural(preview.kind_changes, "transaction")} will also change kind
          {pending.kind ? ` to ${pending.kind}` : ""}, which moves them in or out of spend totals.
        </p>
      ) : null}
      <label className="flex items-start gap-2"><input type="checkbox" checked={pending.includeUserEdits ?? false} disabled={busy} onChange={(event) => onIncludeChange?.(event.target.checked)} />
        Include manually edited transactions and payments or transfers. This may change spend totals.
      </label>
      <p className="text-muted-foreground">You can undo this right after.</p>
      <div className="flex gap-2">
        <Button type="button" size="sm" disabled={busy || preview.matches === 0} onClick={onConfirm}>
          {busy ? "Applying…" : `Yes, apply to ${preview.matches.toLocaleString()}`}
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
