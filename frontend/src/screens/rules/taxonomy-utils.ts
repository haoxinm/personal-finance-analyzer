import type { Category, CategoryImpact } from "./taxonomy-hooks";

/** Non-component helpers shared by the taxonomy card and dialogs. */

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

export type Counts = Pick<CategoryImpact, "transactions" | "merchant_map" | "rules" | "learned">;

export function isInUse(c: Counts): boolean {
  return c.transactions + c.merchant_map + c.rules + c.learned > 0;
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
