import * as React from "react";

import { usePersistentChoice } from "@/hooks/use-persistent-choice";

import { DEFAULT_STATEMENT_SORT, type StatementSort, type StatementSortKey } from "./statement-format";

const KEYS: readonly StatementSortKey[] = ["imported", "statement", "name"];
const STORAGE_KEY = "pfa:import:statement-sort";
const STORED_VALUES = KEYS.flatMap((key) => [`${key}:asc`, `${key}:desc`]);

/** The sort of the "Imported statements" list, remembered per browser. */
export function useStatementSort(): [StatementSort, (sort: StatementSort) => void] {
  const fallback = `${DEFAULT_STATEMENT_SORT.key}:${DEFAULT_STATEMENT_SORT.dir}`;
  const [stored, setStored] = usePersistentChoice(STORAGE_KEY, STORED_VALUES, fallback);
  // Memoized: the panel's row list depends on this object's identity.
  const sort = React.useMemo(() => {
    const [key, dir] = stored.split(":") as [StatementSortKey, StatementSort["dir"]];
    return { key, dir };
  }, [stored]);
  const setSort = React.useCallback((next: StatementSort) => setStored(`${next.key}:${next.dir}`), [setStored]);
  return [sort, setSort];
}
