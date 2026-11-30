import * as React from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useToast } from "@/components/ui/use-toast";

import {
  taxonomyErrorMessage,
  useArchiveCategory,
  useArchiveSubcategory,
  useCategoryImpact,
  useCreateCategory,
  useMergeCategory,
  type Category,
  type CategoryImpact,
  type Subcategory,
} from "./taxonomy-hooks";

const SELECT_CLASS = "h-9 w-full rounded-md border border-input bg-transparent px-2 text-sm shadow-sm";

type Counts = Pick<CategoryImpact, "transactions" | "merchant_map" | "rules" | "learned">;

export function isInUse(c: Counts): boolean {
  return c.transactions + c.merchant_map + c.rules + c.learned > 0;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function ImpactSummary({ counts, name }: { counts: Counts; name: string }) {
  if (!isInUse(counts)) {
    return <p className="text-sm">&ldquo;{name}&rdquo; is not used by any transaction, rule or learned mapping.</p>;
  }
  return (
    <p className="text-sm">
      &ldquo;{name}&rdquo; is used by {plural(counts.transactions, "transaction", "transactions")},{" "}
      {plural(counts.rules, "rule", "rules")}, {plural(counts.learned, "learned mapping", "learned mappings")} and{" "}
      {plural(counts.merchant_map, "merchant mapping", "merchant mappings")}.
    </p>
  );
}

function ErrorText({ message }: { message: string | null }) {
  return message ? (
    <p role="alert" className="text-sm text-destructive">
      {message}
    </p>
  ) : null;
}

/** Active (not archived, not merged) categories, with their active subcategories. */
export function activeTargets(categories: Category[], excludeCategoryKey?: string): Category[] {
  return categories
    .filter((c) => !c.archived && c.key !== excludeCategoryKey)
    .map((c) => ({
      ...c,
      subcategories: c.subcategories.filter((s) => !s.archived && !s.pending && !s.merged_into),
    }))
    .filter((c) => c.subcategories.length > 0);
}

// --- Add category ----------------------------------------------------------------------------

export function AddCategoryDialog({ onClose }: { onClose: () => void }) {
  const [name, setName] = React.useState("");
  const [subs, setSubs] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const create = useCreateCategory();
  const { toast } = useToast();
  const titleId = React.useId();

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    const subcategoryNames = subs
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    create.mutate(
      { name: trimmed, subcategory_names: subcategoryNames.length > 0 ? subcategoryNames : null },
      {
        onSuccess: () => {
          toast({ title: `Added category "${trimmed}"`, variant: "success" });
          onClose();
        },
        onError: (err) => setError(taxonomyErrorMessage(err)),
      },
    );
  }

  return (
    <Dialog onClose={onClose} aria-labelledby={titleId} className="max-w-md">
      <form onSubmit={submit} className="flex min-h-0 flex-col">
        <DialogHeader>
          <DialogTitle id={titleId}>Add category</DialogTitle>
          <DialogDescription>A &ldquo;general&rdquo; subcategory is added if you list none.</DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-3">
          <label className="flex flex-col gap-1 text-sm">
            Category name
            <Input value={name} onChange={(e) => setName(e.target.value)} autoFocus />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            Subcategories (optional, comma-separated)
            <Input value={subs} onChange={(e) => setSubs(e.target.value)} placeholder="e.g. Fuel, Parking" />
          </label>
          <ErrorText message={error} />
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" size="sm" disabled={name.trim() === "" || create.isPending}>
            Add category
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

// --- Archive / merge category ----------------------------------------------------------------

function TargetPicker({
  categories,
  categoryKey,
  subKey,
  onCategory,
  onSub,
  withSub,
}: {
  categories: Category[];
  categoryKey: string;
  subKey: string;
  onCategory: (key: string) => void;
  onSub: (key: string) => void;
  withSub: boolean;
}) {
  const chosen = categories.find((c) => c.key === categoryKey);
  return (
    <div className="flex flex-col gap-2">
      <label className="flex flex-col gap-1 text-sm">
        Target category
        <select
          className={SELECT_CLASS}
          value={categoryKey}
          onChange={(e) => {
            onCategory(e.target.value);
            onSub("");
          }}
        >
          <option value="">Choose a category…</option>
          {categories.map((c) => (
            <option key={c.key} value={c.key}>
              {c.name}
            </option>
          ))}
        </select>
      </label>
      {withSub ? (
        <label className="flex flex-col gap-1 text-sm">
          Target subcategory
          <select
            className={SELECT_CLASS}
            value={subKey}
            onChange={(e) => onSub(e.target.value)}
            disabled={!chosen}
          >
            <option value="">Choose a subcategory…</option>
            {(chosen?.subcategories ?? []).map((s) => (
              <option key={s.key} value={s.key}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
      ) : null}
    </div>
  );
}

const KEPT_NOTE =
  "Nothing is deleted: transactions, rules and learned mappings are kept and re-filed under the target.";

export function ArchiveCategoryDialog({
  category,
  categories,
  mode,
  onClose,
}: {
  category: Category;
  categories: Category[];
  mode: "archive" | "merge";
  onClose: () => void;
}) {
  const impact = useCategoryImpact(category.key);
  const archive = useArchiveCategory();
  const merge = useMergeCategory();
  const { toast } = useToast();
  const [targetCat, setTargetCat] = React.useState("");
  const [targetSub, setTargetSub] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const titleId = React.useId();
  const targets = activeTargets(categories, category.key);
  const inUse = impact.data ? isInUse(impact.data) : false;
  const merging = mode === "merge";
  const needsTarget = merging || inUse;
  const ready =
    impact.data !== undefined && (!needsTarget || (targetCat !== "" && (merging || targetSub !== "")));
  const busy = archive.isPending || merge.isPending;
  const verb = merging ? "Merge" : "Archive";

  function onError(err: unknown) {
    setError(taxonomyErrorMessage(err));
  }

  function confirm() {
    setError(null);
    const done = (title: string) => () => {
      toast({ title, variant: "success" });
      onClose();
    };
    if (merging) {
      merge.mutate(
        { key: category.key, intoKey: targetCat },
        { onSuccess: done(`Merged "${category.name}"`), onError },
      );
    } else {
      archive.mutate(
        {
          key: category.key,
          reassignCategory: inUse ? targetCat : undefined,
          reassignSubcategory: inUse ? targetSub : undefined,
        },
        { onSuccess: done(`Archived "${category.name}"`), onError },
      );
    }
  }

  return (
    <Dialog onClose={onClose} aria-labelledby={titleId} className="max-w-md">
      <DialogHeader>
        <DialogTitle id={titleId}>
          {verb} category &ldquo;{category.name}&rdquo;
        </DialogTitle>
      </DialogHeader>
      <DialogBody className="flex flex-col gap-3">
        {impact.isLoading ? <p className="text-sm text-muted-foreground">Checking usage…</p> : null}
        {impact.isError ? <ErrorText message={taxonomyErrorMessage(impact.error)} /> : null}
        {impact.data ? <ImpactSummary counts={impact.data} name={category.name} /> : null}
        {impact.data && needsTarget ? (
          <>
            <p className="text-sm text-muted-foreground">
              {merging
                ? "Its subcategories move under the target category. "
                : "Choose where its data should go. "}
              {KEPT_NOTE}
            </p>
            <TargetPicker
              categories={targets}
              categoryKey={targetCat}
              subKey={targetSub}
              onCategory={setTargetCat}
              onSub={setTargetSub}
              withSub={!merging}
            />
          </>
        ) : null}
        {impact.data && !needsTarget ? (
          <p className="text-sm text-muted-foreground">It will be archived and can be shown with &ldquo;Show archived&rdquo;.</p>
        ) : null}
        <ErrorText message={error} />
      </DialogBody>
      <DialogFooter>
        <Button type="button" variant="outline" size="sm" onClick={onClose}>
          Cancel
        </Button>
        <Button type="button" variant="destructive" size="sm" disabled={!ready || busy} onClick={confirm}>
          {verb} category
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

// --- Archive subcategory -------------------------------------------------------------------

export function ArchiveSubcategoryDialog({
  category,
  subcategory,
  categories,
  onClose,
}: {
  category: Category;
  subcategory: Subcategory;
  categories: Category[];
  onClose: () => void;
}) {
  const impact = useCategoryImpact(category.key);
  const archive = useArchiveSubcategory();
  const { toast } = useToast();
  const [targetId, setTargetId] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const titleId = React.useId();
  const counts = impact.data?.subcategories.find((s) => s.id === subcategory.id);
  const inUse = counts ? isInUse(counts) : false;
  const ready = counts !== undefined && (!inUse || targetId !== "");
  // Prefer siblings, then other categories.
  const targets = activeTargets(categories)
    .map((c) => ({ ...c, subcategories: c.subcategories.filter((s) => s.id !== subcategory.id) }))
    .filter((c) => c.subcategories.length > 0)
    .sort((a, b) => Number(b.key === category.key) - Number(a.key === category.key));

  function confirm() {
    setError(null);
    archive.mutate(
      { id: subcategory.id, reassignToId: inUse ? Number(targetId) : undefined },
      {
        onSuccess: () => {
          toast({ title: `Archived "${subcategory.name}"`, variant: "success" });
          onClose();
        },
        onError: (err) => setError(taxonomyErrorMessage(err)),
      },
    );
  }

  return (
    <Dialog onClose={onClose} aria-labelledby={titleId} className="max-w-md">
      <DialogHeader>
        <DialogTitle id={titleId}>
          Archive subcategory &ldquo;{subcategory.name}&rdquo;
        </DialogTitle>
      </DialogHeader>
      <DialogBody className="flex flex-col gap-3">
        {impact.isLoading ? <p className="text-sm text-muted-foreground">Checking usage…</p> : null}
        {impact.isError ? <ErrorText message={taxonomyErrorMessage(impact.error)} /> : null}
        {impact.data && !counts ? (
          <ErrorText message="Could not determine how this subcategory is used." />
        ) : null}
        {counts ? <ImpactSummary counts={counts} name={subcategory.name} /> : null}
        {counts && inUse ? (
          <>
            <p className="text-sm text-muted-foreground">Choose where its data should go. {KEPT_NOTE}</p>
            <label className="flex flex-col gap-1 text-sm">
              Target subcategory
              <select className={SELECT_CLASS} value={targetId} onChange={(e) => setTargetId(e.target.value)}>
                <option value="">Choose a subcategory…</option>
                {targets.map((c) => (
                  <optgroup key={c.key} label={c.name}>
                    {c.subcategories.map((s) => (
                      <option key={s.id} value={String(s.id)}>
                        {c.name} / {s.name}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </label>
          </>
        ) : null}
        <ErrorText message={error} />
      </DialogBody>
      <DialogFooter>
        <Button type="button" variant="outline" size="sm" onClick={onClose}>
          Cancel
        </Button>
        <Button type="button" variant="destructive" size="sm" disabled={!ready || archive.isPending} onClick={confirm}>
          Archive subcategory
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
