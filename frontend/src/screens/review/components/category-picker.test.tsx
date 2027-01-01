import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";

import { CategoryPicker } from "./category-picker";

it("offers active categories beyond the nine keyboard shortcuts", async () => {
  const categories = Array.from({ length: 11 }, (_, index) => ({
    key: `category_${index}`,
    name: index === 10 ? "Other custom" : `Category ${index}`,
    subcategories: [{ key: "general", name: "General", pending: false, archived: false, merged_into: null }],
  }));
  const onPick = vi.fn();
  render(<CategoryPicker categories={categories as never} onPick={onPick} />);
  expect(screen.getAllByRole("button")).toHaveLength(9);
  await userEvent.selectOptions(screen.getByLabelText("All categories"), "category_10");
  expect(onPick).toHaveBeenCalledWith("category_10", "general");
});
