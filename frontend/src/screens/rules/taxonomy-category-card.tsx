import * as React from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { useToast } from "@/components/ui/use-toast";
import { cn } from "@/utils";

import { useApproveSubcategory, useMergeSubcategory } from "./hooks";
import {
  taxonomyErrorMessage,
  useCreateSubcategory,
  useUpdateCategory,
  useUpdateSubcategory,
  type Category,
  type Subcategory,
} from "./taxonomy-hooks";

const SELECT_CLASS = "h-8 rounded-md border border-input bg-transparent px-2 text-xs shadow-sm";

/** Why a protected row cannot be archived, merged or moved. */
export function protectedReason(categoryKey: string, subKey?: string): string {
  if (categoryKey === "others" && subKey === "payments_transfers") {
    return "Locked: used by the app to file payments and transfers. You can still rename it.";
  }
  if (categoryKey === "others" && subKey === "uncategorized") {
    return "Locked: used by the app to file transactions that have no category yet. You can still rename it.";
  }
  if (categoryKey === "online_shopping") {
    return "Locked: managed by the app; its subcategories appear as stores are seen and are approved or merged here. You can still rename it.";
  }
  return "Locked: used by the app to file uncategorized and payments/transfers rows. You can still rename it.";
}

function LockIcon({ reason }: { reason: string }) {
  return (
    <span title={reason} aria-label={reason} role="img" className="cursor-help text-xs">
      <svg aria-hidden="true" viewBox="0 0 24 24" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="2">
        <rect x="5" y="11" width="14" height="9" rx="2" />
        <path d="M8 11V8a4 4 0 0 1 8 0v3" />
      </svg>
    </span>
  );
}

/** A label that turns into an input on "Rename": Enter saves, Escape cancels. */
function InlineName({
  name,
  className,
  onSave,
}: {
  name: string;
  className?: string;
  onSave: (name: string, callbacks: { onSuccess: () => void; onError: (e: unknown) => void }) => void;
}) {
  const [editing, setEditing] = React.useState(false);
  const [draft, setDraft] = React.useState(name);
  const [error, setError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);

  function start() {
    setDraft(name);
    setError(null);
    setEditing(true);
  }

  function save() {
    const trimmed = draft.trim();
    if (trimmed === "") {
      setError("Name cannot be empty.");
      return;
    }
    if (trimmed === name) {
      setEditing(false);
      return;
    }
    setSaving(true);
    onSave(trimmed, {
      onSuccess: () => {
        setSaving(false);
        setEditing(false);
      },
      onError: (e) => {
        setSaving(false);
        setError(taxonomyErrorMessage(e));
      },
    });
  }

  if (!editing) {
    return (
      <>
        <span className={className}>{name}</span>
        <Button type="button" variant="ghost" size="sm" className="h-6 px-2 text-xs" aria-label={`Rename ${name}`} onClick={start}>
          Rename
        </Button>
      </>
    );
  }
  return (
    <span className="flex flex-col gap-1">
      <Input
        autoFocus
        className="h-8 w-56"
        aria-label={`New name for ${name}`}
        value={draft}
        disabled={saving}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            save();
          } else if (e.key === "Escape") {
            e.stopPropagation();
            setEditing(false);
          }
        }}
      />
      {error ? (
        <span role="alert" className="text-xs text-destructive">
          {error}
        </span>
      ) : null}
    </span>
  );
}

function SubcategoryRow({
  category,
  subcategory,
  mergeTargets,
  moveTargets,
  onArchive,
}: {
  category: Category;
  subcategory: Subcategory;
  mergeTargets: Array<{ id: number; key: string; name: string }>;
  moveTargets: Category[];
  onArchive: (sub: Subcategory) => void;
}) {
  const [mergeTarget, setMergeTarget] = React.useState("");
  const approveSubcategory = useApproveSubcategory();
  const mergeSubcategory = useMergeSubcategory();
  const updateSubcategory = useUpdateSubcategory();
  const { toast } = useToast();
  const archived = subcategory.archived === true;
  const isProtected = subcategory.protected === true;
  const reason = protectedReason(category.key, subcategory.key);

  function fail(title: string) {
    return (err: unknown) =>
      toast({ title, description: taxonomyErrorMessage(err), variant: "destructive" });
  }

  function approve() {
    approveSubcategory.mutate(subcategory.id, {
      onSuccess: () => toast({ title: `Approved "${subcategory.name}"`, variant: "success" }),
      onError: fail(`Could not approve "${subcategory.name}"`),
    });
  }

  function merge() {
    const into = mergeTargets.find((t) => t.key === mergeTarget);
    if (!into) return;
    mergeSubcategory.mutate(
      { subcategoryId: subcategory.id, body: { into_id: into.id } },
      {
        onSuccess: () => {
          toast({ title: `Merged "${subcategory.name}" into "${into.name}"`, variant: "success" });
          setMergeTarget("");
        },
        onError: fail(`Could not merge "${subcategory.name}"`),
      },
    );
  }

  function move(toKey: string) {
    if (!toKey) return;
    const to = moveTargets.find((c) => c.key === toKey);
    updateSubcategory.mutate(
      { id: subcategory.id, categoryKey: toKey },
      {
        onSuccess: () =>
          toast({ title: `Moved "${subcategory.name}" to "${to?.name ?? toKey}"`, variant: "success" }),
        onError: fail(`Could not move "${subcategory.name}"`),
      },
    );
  }

  const busy = approveSubcategory.isPending || mergeSubcategory.isPending || updateSubcategory.isPending;
  const pendingOnly = subcategory.pending && !subcategory.merged_into;
  const editable = !archived && !subcategory.merged_into;

  return (
    <div className={cn("flex flex-col gap-2 border-b border-border py-2 last:border-b-0", archived && "opacity-60")}>
      <div className="flex flex-wrap items-center gap-2">
        {editable ? (
          <InlineName
            name={subcategory.name}
            className="text-sm"
            onSave={(name, cb) => updateSubcategory.mutate({ id: subcategory.id, name }, cb)}
          />
        ) : (
          <span className="text-sm">{subcategory.name}</span>
        )}
        <span className="text-xs text-muted-foreground">({subcategory.key})</span>
        {isProtected ? <LockIcon reason={reason} /> : null}
        {subcategory.origin === "user" ? <Badge variant="accent">Custom</Badge> : null}
        {archived ? <Badge variant="outline">Archived</Badge> : null}
        {subcategory.pending ? <Badge variant="secondary">pending approval</Badge> : null}
        {subcategory.merged_into ? (
          <Badge variant="outline">merged into {subcategory.merged_into}</Badge>
        ) : null}
        {editable && !pendingOnly ? (
          <span className="ml-auto flex items-center gap-2" title={isProtected ? reason : undefined}>
            <select
              className={SELECT_CLASS}
              aria-label={`Move ${subcategory.name} to`}
              value=""
              disabled={isProtected || busy}
              onChange={(e) => move(e.target.value)}
            >
              <option value="">Move to…</option>
              {moveTargets.map((c) => (
                <option key={c.key} value={c.key}>
                  {c.name}
                </option>
              ))}
            </select>
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-label={`Archive ${subcategory.name}`}
              disabled={isProtected || busy}
              onClick={() => onArchive(subcategory)}
            >
              Archive
            </Button>
          </span>
        ) : null}
      </div>
      {pendingOnly && !archived ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" onClick={approve} disabled={busy}>
            Approve
          </Button>
          <select
            className={SELECT_CLASS}
            aria-label={`Merge ${subcategory.name} into`}
            value={mergeTarget}
            onChange={(e) => setMergeTarget(e.target.value)}
            disabled={busy}
          >
            <option value="">Merge into…</option>
            {mergeTargets
              .filter((t) => t.key !== subcategory.key)
              .map((t) => (
                <option key={t.key} value={t.key}>
                  {category.key} / {t.name}
                </option>
              ))}
          </select>
          <Button size="sm" variant="outline" onClick={merge} disabled={busy || mergeTarget === ""}>
            Merge
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function AddSubcategory({ categoryKey }: { categoryKey: string }) {
  const [open, setOpen] = React.useState(false);
  const [name, setName] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const create = useCreateSubcategory();

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    create.mutate(
      { categoryKey, name: trimmed },
      {
        onSuccess: () => {
          setName("");
          setError(null);
          setOpen(false);
        },
        onError: (err) => setError(taxonomyErrorMessage(err)),
      },
    );
  }

  if (!open) {
    return (
      <Button type="button" size="sm" variant="ghost" className="self-start" onClick={() => setOpen(true)}>
        Add subcategory
      </Button>
    );
  }
  return (
    <form onSubmit={submit} className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <Input
          autoFocus
          className="h-8 w-56"
          aria-label={`New subcategory name for ${categoryKey}`}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              setOpen(false);
            }
          }}
        />
        <Button type="submit" size="sm" disabled={name.trim() === "" || create.isPending}>
          Save subcategory
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
      {error ? (
        <span role="alert" className="text-xs text-destructive">
          {error}
        </span>
      ) : null}
    </form>
  );
}

export function CategoryCard({
  category,
  index,
  total,
  allCategories,
  reorderBusy,
  onMove,
  onArchive,
  onMerge,
  onArchiveSub,
}: {
  category: Category;
  /** Position among the active categories (archived cards pass -1). */
  index: number;
  total: number;
  allCategories: Category[];
  reorderBusy: boolean;
  onMove: (key: string, delta: -1 | 1) => void;
  onArchive: (category: Category) => void;
  onMerge: (category: Category) => void;
  onArchiveSub: (category: Category, sub: Subcategory) => void;
}) {
  const updateCategory = useUpdateCategory();
  const archived = category.archived === true;
  const isProtected = category.protected === true;
  const reason = protectedReason(category.key);
  const mergeTargets = category.subcategories
    .filter((s) => !s.archived)
    .map((s) => ({ id: s.id, key: s.key, name: s.name }));
  const moveTargets = allCategories.filter((c) => c.key !== category.key && !c.archived && c.dynamic !== true);

  return (
    <Card className={cn(archived && "opacity-60")}>
      <CardHeader className="flex flex-row flex-wrap items-center gap-2 space-y-0">
        <div className="flex flex-wrap items-center gap-2">
          {archived ? (
            <span className="text-base font-semibold">{category.name}</span>
          ) : (
            <InlineName
              name={category.name}
              className="text-base font-semibold"
              onSave={(name, cb) => updateCategory.mutate({ key: category.key, name }, cb)}
            />
          )}
          <span className="text-xs font-normal text-muted-foreground">({category.key})</span>
          {isProtected ? <LockIcon reason={reason} /> : null}
          {category.origin === "user" ? <Badge variant="accent">Custom</Badge> : null}
          {archived ? <Badge variant="outline">Archived</Badge> : null}
        </div>
        {!archived ? (
          <div className="ml-auto flex flex-wrap items-center gap-1">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-label={`Move ${category.name} up`}
              disabled={reorderBusy || index <= 0}
              onClick={() => onMove(category.key, -1)}
            >
              ↑
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-label={`Move ${category.name} down`}
              disabled={reorderBusy || index >= total - 1}
              onClick={() => onMove(category.key, 1)}
            >
              ↓
            </Button>
            <span title={isProtected ? reason : undefined}>
              <Button
                type="button"
                size="sm"
                variant="outline"
                aria-label={`Merge ${category.name} into another category`}
                disabled={isProtected}
                onClick={() => onMerge(category)}
              >
                Merge…
              </Button>
            </span>
            <span title={isProtected ? reason : undefined}>
              <Button
                type="button"
                size="sm"
                variant="outline"
                aria-label={`Archive category ${category.name}`}
                disabled={isProtected}
                onClick={() => onArchive(category)}
              >
                Archive
              </Button>
            </span>
          </div>
        ) : null}
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        {category.subcategories.length === 0 ? (
          <p className="text-sm text-muted-foreground">No subcategories.</p>
        ) : (
          category.subcategories.map((sub) => (
            <SubcategoryRow
              key={sub.key}
              category={category}
              subcategory={sub}
              mergeTargets={mergeTargets}
              moveTargets={moveTargets}
              onArchive={(s) => onArchiveSub(category, s)}
            />
          ))
        )}
        {!archived && category.dynamic !== true ? <AddSubcategory categoryKey={category.key} /> : null}
      </CardContent>
    </Card>
  );
}
