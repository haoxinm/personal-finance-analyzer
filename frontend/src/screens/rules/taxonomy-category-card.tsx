import * as React from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/use-toast";
import { cn } from "@/utils";

import { useApproveSubcategory, useMergeSubcategory } from "./hooks";
import {
  taxonomyErrorMessage,
  useCreateSubcategory,
  useDeleteCategoryPermanently,
  useDeleteSubcategoryPermanently,
  useRestoreCategory,
  useRestoreSubcategory,
  useUpdateCategory,
  useUpdateSubcategory,
  type Category,
  type Subcategory,
} from "./taxonomy-hooks";
import { protectedReason } from "./taxonomy-utils";

const SELECT_CLASS = "h-8 rounded-md border border-input bg-transparent px-2 text-xs shadow-sm";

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

function PencilIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </svg>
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
  const renameRef = React.useRef<HTMLButtonElement>(null);
  const refocusRename = React.useRef(false);

  // The Rename button is unmounted while editing; hand focus back to it when it returns.
  React.useEffect(() => {
    if (!editing && refocusRename.current) {
      refocusRename.current = false;
      renameRef.current?.focus();
    }
  }, [editing]);

  function stop() {
    refocusRename.current = true;
    setEditing(false);
  }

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
      stop();
      return;
    }
    setSaving(true);
    onSave(trimmed, {
      onSuccess: () => {
        setSaving(false);
        stop();
      },
      onError: (e) => {
        setSaving(false);
        setError(taxonomyErrorMessage(e));
      },
    });
  }

  if (!editing) {
    return (
      <span className="group inline-flex items-center gap-1">
        <span className={className}>{name}</span>
        <Button
          ref={renameRef}
          type="button"
          variant="ghost"
          size="sm"
          title="Rename"
          className="h-6 w-6 p-0 opacity-0 transition-opacity focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100"
          aria-label={`Rename ${name}`}
          onClick={start}
        >
          <PencilIcon />
        </Button>
      </span>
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
            stop();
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

function InlineKey({
  value,
  onSave,
}: {
  value: string;
  onSave: (key: string, callbacks: { onSuccess: () => void; onError: (e: unknown) => void }) => void;
}) {
  const [editing, setEditing] = React.useState(false);
  const [draft, setDraft] = React.useState(value);
  const [error, setError] = React.useState<string | null>(null);
  if (!editing) {
    return <Button type="button" size="sm" variant="ghost" className="h-6 px-1 text-xs" onClick={() => { setDraft(value); setError(null); setEditing(true); }}>Rename key</Button>;
  }
  return (
    <span className="flex items-center gap-1">
      <Input autoFocus className="h-7 w-36 font-mono text-xs" aria-label={`New key for ${value}`} value={draft} onChange={(e) => setDraft(e.target.value)} />
      <Button type="button" size="sm" variant="outline" onClick={() => onSave(draft.trim(), { onSuccess: () => setEditing(false), onError: (e) => setError(taxonomyErrorMessage(e)) })}>Save key</Button>
      <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(false)}>Cancel</Button>
      {error ? <span role="alert" className="text-xs text-destructive">{error}</span> : null}
    </span>
  );
}

/** `merged_into` is a subcategory id (or key); show its name, or something readable if it is not loaded. */
function mergedIntoLabel(mergedInto: string, categories: Category[]): string {
  for (const cat of categories) {
    for (const sub of cat.subcategories) {
      if (String(sub.id) === mergedInto || sub.key === mergedInto) return sub.name;
    }
  }
  return /^\d+$/.test(mergedInto) ? "another subcategory" : mergedInto;
}

function DeleteConfirmation({ label, busy, error, onCancel, onConfirm }: { label: string; busy: boolean; error: string | null; onCancel: () => void; onConfirm: () => void }) {
  const titleId = React.useId();
  return <Dialog onClose={onCancel} aria-labelledby={titleId} className="max-w-sm">
    <DialogHeader><DialogTitle id={titleId}>Delete &ldquo;{label}&rdquo; permanently?</DialogTitle><DialogDescription>This cannot be undone.</DialogDescription></DialogHeader>
    <DialogBody>{error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}</DialogBody>
    <DialogFooter><Button type="button" size="sm" variant="outline" onClick={onCancel}>Cancel</Button><Button type="button" size="sm" variant="destructive" disabled={busy} onClick={onConfirm}>Delete permanently</Button></DialogFooter>
  </Dialog>;
}

function SubcategoryRow({
  category,
  subcategory,
  mergeTargets,
  moveTargets,
  allCategories,
  onArchive,
}: {
  category: Category;
  subcategory: Subcategory;
  allCategories: Category[];
  mergeTargets: Array<{ id: number; key: string; name: string }>;
  moveTargets: Category[];
  onArchive: (sub: Subcategory) => void;
}) {
  const [mergeTarget, setMergeTarget] = React.useState("");
  const approveSubcategory = useApproveSubcategory();
  const mergeSubcategory = useMergeSubcategory();
  const updateSubcategory = useUpdateSubcategory();
  const restoreSubcategory = useRestoreSubcategory();
  const deleteSubcategory = useDeleteSubcategoryPermanently();
  const { toast } = useToast();
  const [moveTargetKey, setMoveTargetKey] = React.useState("");
  const [moveNewKey, setMoveNewKey] = React.useState("");
  const [moveNewName, setMoveNewName] = React.useState("");
  const [moveError, setMoveError] = React.useState<string | null>(null);
  const [deleteOpen, setDeleteOpen] = React.useState(false);
  const [deleteError, setDeleteError] = React.useState<string | null>(null);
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

  function move(toKey: string, key?: string) {
    if (!toKey) return;
    const to = moveTargets.find((c) => c.key === toKey);
    updateSubcategory.mutate(
      { id: subcategory.id, categoryKey: toKey, key, name: moveNewName.trim() || undefined },
      {
        onSuccess: () =>
          toast({ title: `Moved "${subcategory.name}" to "${to?.name ?? toKey}"`, variant: "success" }),
        onError: (err) => {
          const message = taxonomyErrorMessage(err);
          if (message.includes("choose a new key")) {
            setMoveError(null);
            setMoveTargetKey(toKey);
          } else if (message.includes("already has a subcategory named")) {
            setMoveError(message);
            setMoveTargetKey(toKey);
          }
          else fail(`Could not move "${subcategory.name}"`)(err);
        },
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
        {subcategory.origin === "user" && editable ? (
          <InlineKey value={subcategory.key} onSave={(key, cb) => updateSubcategory.mutate({ id: subcategory.id, key }, cb)} />
        ) : null}
        {isProtected ? <LockIcon reason={reason} /> : null}
        {subcategory.origin === "user" ? <Badge variant="accent">Custom</Badge> : null}
        {archived ? <Badge variant="outline">Archived</Badge> : null}
        {subcategory.pending ? <Badge variant="secondary">pending approval</Badge> : null}
        {subcategory.merged_into ? (
          <Badge variant="outline">merged into {mergedIntoLabel(subcategory.merged_into, allCategories)}</Badge>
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
        {archived && !subcategory.merged ? (
          <span className="ml-auto flex gap-2">
            <Button size="sm" variant="outline" disabled={busy || restoreSubcategory.isPending || category.archived === true} onClick={() => restoreSubcategory.mutate(subcategory.id, {
              onSuccess: () => toast({ title: `Restored "${subcategory.name}"`, variant: "success" }),
              onError: fail(`Could not restore "${subcategory.name}"`),
            })}>Restore</Button>
            {subcategory.origin === "user" ? (
              <Button size="sm" variant="destructive" disabled={busy} onClick={() => { setDeleteError(null); setDeleteOpen(true); }}>Delete permanently</Button>
            ) : null}
          </span>
        ) : null}
      </div>
      {moveTargetKey ? (
        <div className="flex flex-wrap items-center gap-2">
          <label className="text-xs" htmlFor={`move-key-${subcategory.id}`}>New key for destination</label>
          <Input id={`move-key-${subcategory.id}`} className="h-8 w-40 font-mono text-xs" value={moveNewKey} onChange={(e) => setMoveNewKey(e.target.value)} />
          <label className="text-xs" htmlFor={`move-name-${subcategory.id}`}>Destination name (if needed)</label>
          <Input id={`move-name-${subcategory.id}`} className="h-8 w-40" value={moveNewName} onChange={(e) => setMoveNewName(e.target.value)} />
          <Button size="sm" disabled={!moveNewKey.trim() || busy} onClick={() => move(moveTargetKey, moveNewKey.trim())}>Move with new key</Button>
          <Button size="sm" variant="ghost" onClick={() => { setMoveTargetKey(""); setMoveError(null); setMoveNewName(""); }}>Cancel</Button>
          {moveError ? <span role="alert" className="text-xs text-destructive">{moveError}</span> : null}
        </div>
      ) : null}
      {deleteOpen ? <DeleteConfirmation label={subcategory.name} busy={deleteSubcategory.isPending} error={deleteError} onCancel={() => setDeleteOpen(false)} onConfirm={() => deleteSubcategory.mutate(subcategory.id, {
        onSuccess: () => { toast({ title: `Deleted "${subcategory.name}" permanently`, variant: "success" }); setDeleteOpen(false); },
        onError: (err) => setDeleteError(taxonomyErrorMessage(err)),
      })} /> : null}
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
  const restoreCategory = useRestoreCategory();
  const deleteCategory = useDeleteCategoryPermanently();
  const { toast } = useToast();
  const [deleteOpen, setDeleteOpen] = React.useState(false);
  const [deleteError, setDeleteError] = React.useState<string | null>(null);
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
              onSave={(name, cb) => updateCategory.mutate({ pathKey: category.key, name }, cb)}
            />
          )}
          <span className="text-xs font-normal text-muted-foreground">({category.key})</span>
          {category.origin === "user" ? (
            <InlineKey value={category.key} onSave={(key, cb) => updateCategory.mutate({ pathKey: category.key, key }, cb)} />
          ) : null}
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
        {archived && !category.merged ? (
          <span className="ml-auto flex gap-2">
            <Button size="sm" variant="outline" disabled={restoreCategory.isPending} onClick={() => restoreCategory.mutate(category.key, {
              onSuccess: () => toast({ title: `Restored "${category.name}"`, variant: "success" }),
              onError: (err) => toast({ title: `Could not restore "${category.name}"`, description: taxonomyErrorMessage(err), variant: "destructive" }),
            })}>Restore</Button>
            {category.origin === "user" ? (
              <Button size="sm" variant="destructive" disabled={deleteCategory.isPending} onClick={() => { setDeleteError(null); setDeleteOpen(true); }}>Delete permanently</Button>
            ) : null}
          </span>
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
              allCategories={allCategories}
              onArchive={(s) => onArchiveSub(category, s)}
            />
          ))
        )}
        {!archived && category.dynamic !== true ? <AddSubcategory categoryKey={category.key} /> : null}
      </CardContent>
      {deleteOpen ? <DeleteConfirmation label={category.name} busy={deleteCategory.isPending} error={deleteError} onCancel={() => setDeleteOpen(false)} onConfirm={() => deleteCategory.mutate(category.key, {
        onSuccess: () => { toast({ title: `Deleted "${category.name}" permanently`, variant: "success" }); setDeleteOpen(false); },
        onError: (err) => setDeleteError(taxonomyErrorMessage(err)),
      })} /> : null}
    </Card>
  );
}
