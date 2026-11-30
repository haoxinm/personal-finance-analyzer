import { SegmentedControl, type SegmentedOption } from "@/components/primitives/segmented-control";
import { Button } from "@/components/ui/button";

import type { StatementSort, StatementSortKey } from "./statement-format";

const OPTIONS: readonly SegmentedOption<StatementSortKey>[] = [
  { value: "imported", label: "Import date" },
  { value: "statement", label: "Statement date" },
  { value: "name", label: "Name (A–Z)" },
];

/** What each direction means for a key: dates run newest/oldest, names A–Z / Z–A. */
function directionLabel(sort: StatementSort): string {
  if (sort.key === "name") return sort.dir === "asc" ? "A–Z" : "Z–A";
  return sort.dir === "desc" ? "Newest first" : "Oldest first";
}

export function StatementSortControl({
  sort,
  onChange,
}: {
  sort: StatementSort;
  onChange: (sort: StatementSort) => void;
}) {
  const label = directionLabel(sort);
  const flipped = directionLabel({ ...sort, dir: sort.dir === "asc" ? "desc" : "asc" });
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="statement-sort">
      <SegmentedControl
        label="Sort statements by"
        size="sm"
        value={sort.key}
        options={OPTIONS}
        // A new key starts in its natural direction: newest first for dates, A–Z for names.
        onChange={(key) => onChange({ key, dir: key === "name" ? "asc" : "desc" })}
      />
      <Button
        type="button"
        size="sm"
        variant="outline"
        aria-label={`Sort order: ${label}. Switch to ${flipped}`}
        title={`Switch to ${flipped}`}
        onClick={() => onChange({ ...sort, dir: sort.dir === "asc" ? "desc" : "asc" })}
      >
        <span aria-hidden="true">{sort.dir === "asc" ? "↑" : "↓"}</span>
        <span className="ml-1">{label}</span>
      </Button>
    </div>
  );
}
