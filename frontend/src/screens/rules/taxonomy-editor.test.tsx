import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { components } from "@/api/client";

import { TaxonomyTab } from "./taxonomy-tab";
import { jsonResponse, setMockHandlers, TestProviders, type ApiHandler } from "./test-utils";

vi.mock("@/api/client", async () => {
  const { dynamicMockFetch } = await import("./test-utils");
  vi.stubGlobal("fetch", dynamicMockFetch);
  return vi.importActual("@/api/client");
});

type Category = components["schemas"]["Category"];

const base = { archived: false, dynamic: false, origin: "seed" };
const TAXONOMY: Category[] = [
  {
    ...base,
    key: "food",
    name: "Food",
    id: 1,
    sort_order: 0,
    protected: false,
    subcategories: [
      { id: 1, key: "groceries", name: "Groceries", pending: false, protected: false, origin: "seed" },
      { id: 2, key: "dining", name: "Dining", pending: false, protected: false, origin: "seed" },
    ],
  },
  {
    ...base,
    key: "travel",
    name: "Travel",
    id: 2,
    sort_order: 1,
    protected: false,
    origin: "user",
    subcategories: [{ id: 4, key: "general", name: "General", pending: false, protected: false, origin: "user" }],
  },
  {
    ...base,
    key: "others",
    name: "Others",
    id: 3,
    sort_order: 2,
    protected: true,
    subcategories: [
      { id: 3, key: "uncategorized", name: "Uncategorized", pending: false, protected: true, origin: "seed" },
    ],
  },
];

const IMPACT_USED = {
  category_key: "food",
  transactions: 12,
  merchant_map: 2,
  rules: 3,
  learned: 4,
  subcategories: [
    { id: 1, key: "groceries", name: "Groceries", transactions: 10, merchant_map: 1, rules: 2, learned: 3 },
    { id: 2, key: "dining", name: "Dining", transactions: 0, merchant_map: 0, rules: 0, learned: 0 },
  ],
};

interface Call {
  method: string;
  path: string;
  search: string;
  body?: unknown;
}

function setUp(extra: Record<string, ApiHandler> = {}) {
  const calls: Call[] = [];
  const record =
    (result: unknown): ApiHandler =>
    async (req) => {
      const url = new URL(req.url);
      const text = await req.clone().text();
      calls.push({
        method: req.method,
        path: url.pathname,
        search: url.search,
        body: text ? JSON.parse(text) : undefined,
      });
      return result;
    };
  setMockHandlers({
    "GET /taxonomy/categories": record(IMPACT_USED),
    "GET /taxonomy": record(TAXONOMY),
    "POST /taxonomy/categories/reorder": record([]),
    "POST /taxonomy/categories": record(TAXONOMY[0]),
    "PATCH /taxonomy": record(TAXONOMY[0]),
    "DELETE /taxonomy": record(TAXONOMY[0]),
    ...extra,
  });
  return calls;
}

describe("TaxonomyTab editor", () => {
  beforeEach(() => {
    setUp();
  });

  it("adds a category with initial subcategories", async () => {
    const calls = setUp();
    render(<TaxonomyTab />, { wrapper: TestProviders });
    await screen.findByRole("button", { name: "Rename Food" });

    await userEvent.click(screen.getByRole("button", { name: "Add category" }));
    await userEvent.type(screen.getByLabelText("Category name"), "Pets");
    await userEvent.type(screen.getByLabelText(/Subcategories/), "Vet, Food ");
    await userEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Add category" }));

    await waitFor(() =>
      expect(calls.find((c) => c.method === "POST")?.body).toEqual({
        name: "Pets",
        subcategory_names: ["Vet", "Food"],
      }),
    );
  });

  it("renames a category on Enter and cancels on Escape", async () => {
    const calls = setUp();
    render(<TaxonomyTab />, { wrapper: TestProviders });
    await screen.findByRole("button", { name: "Rename Food" });

    await userEvent.click(screen.getByRole("button", { name: "Rename Food" }));
    await userEvent.type(screen.getByLabelText("New name for Food"), "x{Escape}");
    expect(screen.queryByLabelText("New name for Food")).not.toBeInTheDocument();
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);

    await userEvent.click(screen.getByRole("button", { name: "Rename Food" }));
    const input = screen.getByLabelText("New name for Food");
    await userEvent.clear(input);
    await userEvent.type(input, "Eating{Enter}");

    await waitFor(() => {
      const patch = calls.find((c) => c.method === "PATCH");
      expect(patch?.path).toBe("/api/taxonomy/categories/food");
      expect(patch?.body).toEqual({ name: "Eating" });
    });
  });

  it("shows the server's message when a rename conflicts (409)", async () => {
    setUp({
      "PATCH /taxonomy": () => jsonResponse(409, { detail: { code: "conflict", message: "A category named Travel already exists" } }),
    });
    render(<TaxonomyTab />, { wrapper: TestProviders });
    await screen.findByRole("button", { name: "Rename Food" });

    await userEvent.click(screen.getByRole("button", { name: "Rename Food" }));
    const input = screen.getByLabelText("New name for Food");
    await userEvent.clear(input);
    await userEvent.type(input, "Travel{Enter}");

    expect(await screen.findByRole("alert")).toHaveTextContent("A category named Travel already exists");
    expect(screen.getByLabelText("New name for Food")).toBeInTheDocument();
  });

  it("reorders categories with the up and down buttons", async () => {
    const calls = setUp();
    render(<TaxonomyTab />, { wrapper: TestProviders });
    await screen.findByRole("button", { name: "Rename Food" });

    expect(screen.getByRole("button", { name: "Move Food up" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Move Travel up" }));

    await waitFor(() =>
      expect(calls.find((c) => c.path.endsWith("/reorder"))?.body).toEqual({
        keys: ["travel", "food", "others"],
      }),
    );
  });

  it("requires a reassign target before archiving a category that is in use", async () => {
    const calls = setUp();
    render(<TaxonomyTab />, { wrapper: TestProviders });
    await screen.findByRole("button", { name: "Rename Food" });

    await userEvent.click(screen.getByRole("button", { name: "Archive category Food" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText(/12 transactions, 3 rules, 4 learned mappings/)).toBeInTheDocument();
    expect(within(dialog).getByText(/Nothing is deleted/)).toBeInTheDocument();
    const confirm = within(dialog).getByRole("button", { name: "Archive category" });
    expect(confirm).toBeDisabled();

    await userEvent.selectOptions(within(dialog).getByLabelText("Target category"), "Travel");
    expect(confirm).toBeDisabled();
    await userEvent.selectOptions(within(dialog).getByLabelText("Target subcategory"), "General");
    await userEvent.click(confirm);

    await waitFor(() => {
      const del = calls.find((c) => c.method === "DELETE");
      expect(del?.path).toBe("/api/taxonomy/categories/food");
      expect(del?.search).toContain("reassign_category=travel");
      expect(del?.search).toContain("reassign_subcategory=general");
    });
  });

  it("archives an unused subcategory without a target", async () => {
    const calls = setUp();
    render(<TaxonomyTab />, { wrapper: TestProviders });
    await screen.findByText("Dining");

    await userEvent.click(screen.getByRole("button", { name: "Archive Dining" }));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText(/not used by any transaction/);
    await userEvent.click(within(dialog).getByRole("button", { name: "Archive subcategory" }));

    await waitFor(() => {
      const del = calls.find((c) => c.method === "DELETE");
      expect(del?.path).toBe("/api/taxonomy/subcategories/2");
      expect(del?.search).toBe("");
    });
  });

  it("disables destructive actions on protected rows and explains why", async () => {
    render(<TaxonomyTab />, { wrapper: TestProviders });
    await screen.findByRole("button", { name: "Rename Others" });

    expect(screen.getByRole("button", { name: "Archive category Others" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Merge Others into another category" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Archive Uncategorized" })).toBeDisabled();
    expect(screen.getAllByRole("img", { name: /Locked: used by the app/ }).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Rename Others" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Archive category Food" })).toBeEnabled();
  });

  it("shows the conflict error from a rejected archive in the dialog", async () => {
    setUp({
      "DELETE /taxonomy": () =>
        jsonResponse(409, {
          detail: { code: "in_use", message: "category 'food' is in use; choose where its data should go" },
        }),
      "GET /taxonomy/categories": () => ({ ...IMPACT_USED, transactions: 0, merchant_map: 0, rules: 0, learned: 0 }),
    });
    render(<TaxonomyTab />, { wrapper: TestProviders });
    await screen.findByRole("button", { name: "Rename Food" });

    await userEvent.click(screen.getByRole("button", { name: "Archive category Food" }));
    const dialog = await screen.findByRole("dialog");
    const confirm = within(dialog).getByRole("button", { name: "Archive category" });
    await waitFor(() => expect(confirm).toBeEnabled());
    await userEvent.click(confirm);

    expect(await within(dialog).findByRole("alert")).toHaveTextContent("is in use; choose where its data should go");
  });

  it("badges custom categories and requests archived rows on demand", async () => {
    const calls = setUp();
    render(<TaxonomyTab />, { wrapper: TestProviders });
    await screen.findByRole("button", { name: "Rename Travel" });
    expect(screen.getAllByText("Custom").length).toBeGreaterThan(0);

    await userEvent.click(screen.getByLabelText("Show archived"));
    await waitFor(() => expect(calls.some((c) => c.search.includes("include_archived=true"))).toBe(true));
  });
  it("builds each reorder from the latest order, not stale data, on rapid clicks", async () => {
    let order = TAXONOMY.map((c) => c.key);
    const reorderBodies: string[][] = [];
    setUp({
      "GET /taxonomy": () => order.map((k) => TAXONOMY.find((c) => c.key === k)),
      "POST /taxonomy/categories/reorder": async (req) => {
        const { keys } = (await req.json()) as { keys: string[] };
        reorderBodies.push(keys);
        await new Promise((r) => setTimeout(r, 300));
        order = keys;
        return [];
      },
    });
    render(<TaxonomyTab />, { wrapper: TestProviders });
    await screen.findByRole("button", { name: "Rename Food" });

    await userEvent.click(screen.getByRole("button", { name: "Move Travel up" }));
    // A second click while the first is in flight is ignored (buttons are disabled).
    await userEvent.click(screen.getByRole("button", { name: "Move Others up" }));
    expect(reorderBodies).toEqual([["travel", "food", "others"]]);

    await waitFor(() => expect(screen.getByRole("button", { name: "Move Others up" })).toBeEnabled());
    await userEvent.click(screen.getByRole("button", { name: "Move Others up" }));
    await waitFor(() => expect(reorderBodies).toHaveLength(2));
    expect(reorderBodies[1]).toEqual(["travel", "others", "food"]);
  });

  it("returns focus to the Rename button after Enter and Escape", async () => {
    render(<TaxonomyTab />, { wrapper: TestProviders });
    await screen.findByRole("button", { name: "Rename Food" });

    await userEvent.click(screen.getByRole("button", { name: "Rename Food" }));
    await userEvent.type(screen.getByLabelText("New name for Food"), "{Escape}");
    expect(screen.getByRole("button", { name: "Rename Food" })).toHaveFocus();

    await userEvent.click(screen.getByRole("button", { name: "Rename Food" }));
    const input = screen.getByLabelText("New name for Food");
    await userEvent.clear(input);
    await userEvent.type(input, "Eating{Enter}");
    await waitFor(() => expect(screen.queryByLabelText("New name for Food")).not.toBeInTheDocument());
    expect(document.activeElement).toHaveAttribute("aria-label", expect.stringMatching(/^Rename /));
  });

  it("moves focus to Add category after a dialog action succeeds", async () => {
    setUp();
    render(<TaxonomyTab />, { wrapper: TestProviders });
    await screen.findByText("Dining");

    await userEvent.click(screen.getByRole("button", { name: "Archive Dining" }));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText(/not used by any transaction/);
    await userEvent.click(within(dialog).getByRole("button", { name: "Archive subcategory" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Add category" })).toHaveFocus();
  });

  it("names the target of a merged subcategory instead of showing its id", async () => {
    setUp({
      "GET /taxonomy": () => [
        {
          ...TAXONOMY[0],
          subcategories: [
            { id: 1, key: "groceries", name: "Groceries", pending: false },
            { id: 2, key: "club", name: "Club", pending: true, merged_into: "1" },
            { id: 5, key: "x", name: "X", pending: true, merged_into: "99" },
          ],
        },
      ],
    });
    render(<TaxonomyTab />, { wrapper: TestProviders });

    expect(await screen.findByText("merged into Groceries")).toBeInTheDocument();
    expect(screen.getByText("merged into another subcategory")).toBeInTheDocument();
  });

  it("offers an alternate key when a move collides", async () => {
    const calls = setUp({
      "GET /taxonomy": () => TAXONOMY.map((category) => category.key === "travel" ? {
        ...category,
        subcategories: [...category.subcategories, { id: 9, key: "dining", name: "Dining Elsewhere", pending: false, protected: false, origin: "user" }],
      } : category),
      "PATCH /taxonomy": async (req) => {
        const body = (await req.clone().json()) as { key?: string; name?: string };
        calls.push({ method: req.method, path: new URL(req.url).pathname, search: new URL(req.url).search, body });
        if (!body.key) {
          return jsonResponse(409, { detail: { code: "taxonomy_conflict", message: "travel already has a subcategory with key dining; choose a new key to move it" } });
        }
        return jsonResponse(200, { id: 2, key: body.key, name: body.name ?? "Dining", archived: false });
      },
    });
    render(<TaxonomyTab />, { wrapper: TestProviders });
    await screen.findByText("Dining");

    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Move Dining to" }), "Travel");
    const keyInput = await screen.findByLabelText("New key for destination");
    await userEvent.type(keyInput, "restaurants");
    await userEvent.click(screen.getByRole("button", { name: "Move with new key" }));
    await waitFor(() => expect(calls.filter((call) => call.method === "PATCH")).toHaveLength(2));

  });

  it("restores archived built-in categories and subcategories", async () => {
    const food = TAXONOMY[0]!;
    const dining = food.subcategories[1]!;
    const archivedFood = { ...food, archived: true, subcategories: [] };
    const activeFood = { ...food, subcategories: [{ ...dining, archived: true }] };
    let rows: Category[] = [archivedFood];
    const restoreCategory = vi.fn(() => {
      rows = [activeFood];
      return activeFood;
    });
    const restoreSubcategory = vi.fn(() => {
      rows = [food];
      return dining;
    });
    setMockHandlers({
      "GET /taxonomy": (req) => new URL(req.url).searchParams.has("include_archived") ? rows : [],
      "POST /taxonomy/categories/food/restore": restoreCategory,
      "POST /taxonomy/subcategories/2/restore": restoreSubcategory,
    });
    render(<TaxonomyTab />, { wrapper: TestProviders });
    await userEvent.click(screen.getByLabelText("Show archived"));
    await userEvent.click(await screen.findByRole("button", { name: "Restore" }));
    await waitFor(() => expect(restoreCategory).toHaveBeenCalledOnce());

    await screen.findByText("Dining", { exact: true });
    expect(screen.queryByRole("button", { name: "Delete permanently" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Restore" }));
    await waitFor(() => expect(restoreSubcategory).toHaveBeenCalledOnce());
  });

  it("asks before permanently deleting an archived category", async () => {
    const archived: Category = { ...TAXONOMY[1]!, key: "old_travel", name: "Old Travel", archived: true };
    const calls = setUp({
      "GET /taxonomy": () => [archived],
      "DELETE /taxonomy/categories": () => jsonResponse(204, undefined),
    });
    render(<TaxonomyTab />, { wrapper: TestProviders });
    await userEvent.click(await screen.findByRole("checkbox"));
    await userEvent.click(await screen.findByRole("button", { name: "Delete permanently" }));
    expect(await screen.findByRole("heading", { name: /Delete .* permanently\?/ })).toBeInTheDocument();
    expect(calls.some((call) => call.method === "DELETE" && call.path.includes("permanent"))).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(calls.some((call) => call.method === "DELETE" && call.path.includes("permanent"))).toBe(false);
  });

  it("keeps restore and delete available for reassigned rows while hiding them for merged rows", async () => {
    const travel = TAXONOMY[1]!;
    const general = travel.subcategories[0]!;
    const mergedCategory = { ...travel, key: "old_travel", name: "Old Travel", archived: true, merged: true, subcategories: [] };
    const reassigned = { ...general, id: 5, key: "trips", name: "Trips", archived: true, merged: false, merged_into: String(general.id) };
    const mergedSubcategory = { ...reassigned, id: 6, key: "tours", name: "Tours", merged: true };
    setUp({
      "GET /taxonomy": (req) => new URL(req.url).searchParams.has("include_archived")
        ? [mergedCategory, { ...travel, subcategories: [general, reassigned, mergedSubcategory] }]
        : [travel],
    });
    render(<TaxonomyTab />, { wrapper: TestProviders });
    await userEvent.click(screen.getByLabelText("Show archived"));
    await screen.findByText("Old Travel", { exact: true });
    await screen.findByText("Tours", { exact: true });
    expect(screen.getAllByRole("button", { name: "Restore" })).toHaveLength(1);
    await userEvent.click(screen.getByRole("button", { name: "Delete permanently" }));
    expect(await screen.findByRole("heading", { name: "Delete “Trips” permanently?" })).toBeInTheDocument();
  });
});
