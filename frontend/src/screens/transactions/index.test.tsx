import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Category } from "./types";

const CATEGORIES: Category[] = [
  {
    key: "groceries",
    name: "Groceries",
    subcategories: [{ id: 1, key: "supermarket", name: "Supermarket", pending: false }],
  },
];

const TRANSACTIONS = [
  {
    id: 1,
    statement_id: 1,
    account_id: 1,
    posted_date: "2026-01-05",
    transaction_date: null,
    description_clean: "Corner Store",
    amount_minor: 1250,
    currency: "USD",
    kind: "purchase",
    category_key: null,
    subcategory_key: null,
    merchant_key: "corner-store",
    notes: null,
    needs_review: true,
  },
  {
    id: 2,
    statement_id: 1,
    account_id: 1,
    posted_date: "2026-01-06",
    transaction_date: null,
    description_clean: "Big Mart",
    amount_minor: 3400,
    currency: "USD",
    kind: "purchase",
    category_key: "groceries",
    subcategory_key: "supermarket",
    merchant_key: "big-mart",
    notes: null,
    needs_review: false,
  },
];

const USERS = [
  { id: 1, name: "Alex", is_default: true },
  { id: 2, name: "Sam", is_default: false },
];

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** `openapi-fetch` always calls `fetch(new Request(url, init))` — a single `Request` argument,
 *  not `fetch(url, init)` — so every mock below reads the method/url off that `Request` (see
 *  `src/api/client.test.ts` for the same pattern). */
function callsTo(fetchMock: FetchMock, method: string, urlIncludes: string): Request[] {
  return fetchMock.mock.calls
    .map(([request]) => request)
    .filter((request) => request.method === method && request.url.includes(urlIncludes));
}

type FetchMock = ReturnType<typeof vi.fn<(request: Request) => Response | Promise<Response>>>;

describe("TransactionsScreen", () => {
  beforeEach(() => {
    vi.resetModules();
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  // Every test needs the *typed API client's* `globalThis.fetch` reference captured after this
  // test's own mock is installed (`openapi-fetch` binds `fetch` once, at `createClient()` time
  // — see `src/api/client.ts`). `vi.resetModules()` plus a dynamic import of the whole chain
  // (provider included, so the `ToastContext` object `useToast` reads is the same instance the
  // dynamically-imported screen was built against) gives each test a fresh, correctly-bound
  // module graph.
  async function mountWithFetch(
    fetchImpl: (request: Request) => Promise<Response> | Response,
    initialEntry = "/spending/transactions",
  ) {
    const fetchMock: FetchMock = vi.fn((request) => {
      if (request.url.includes("/api/users")) return jsonResponse(USERS);
      return fetchImpl(request);
    });
    vi.stubGlobal("fetch", fetchMock);
    const [{ default: TransactionsScreen }, { ToastContextProvider }, { Toaster }, { WithUserSwitcher }] = await Promise.all([
      import("./index"),
      import("@/components/ui/toast-provider"),
      import("@/components/ui/toaster"),
      import("@/test/with-user-switcher"),
    ]);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter
          initialEntries={[initialEntry]}
          future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
        >
          <ToastContextProvider>
            <WithUserSwitcher>
              <TransactionsScreen />
            </WithUserSwitcher>
            <Toaster />
          </ToastContextProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    return fetchMock;
  }

  it("lists transactions once the grid and taxonomy load", async () => {
    await mountWithFetch((request) => {
      if (request.url.includes("/api/taxonomy")) return jsonResponse(CATEGORIES);
      if (request.url.includes("/api/transactions")) {
        return jsonResponse({ items: TRANSACTIONS, total: 2 });
      }
      throw new Error(`unexpected fetch: ${request.method} ${request.url}`);
    });

    expect(await screen.findByText("Corner Store")).toBeInTheDocument();
    expect(screen.getByText("Big Mart")).toBeInTheDocument();
    expect(screen.getByText("2 transactions")).toBeInTheDocument();
  });

  it("shows an empty state when no transaction matches", async () => {
    await mountWithFetch((request) => {
      if (request.url.includes("/api/taxonomy")) return jsonResponse(CATEGORIES);
      if (request.url.includes("/api/transactions")) return jsonResponse({ items: [], total: 0 });
      throw new Error(`unexpected fetch: ${request.method} ${request.url}`);
    });

    expect(await screen.findByText("No transactions match these filters")).toBeInTheDocument();
  });

  it("edits a transaction's category through the inline popover", async () => {
    const user = userEvent.setup();
    const fetchMock = await mountWithFetch((request) => {
      if (request.url.includes("/api/taxonomy")) return jsonResponse(CATEGORIES);
      if (request.method === "GET" && request.url.includes("/api/transactions")) {
        return jsonResponse({ items: TRANSACTIONS, total: 2 });
      }
      if (request.method === "PATCH" && request.url.includes("/api/transactions/1")) {
        return jsonResponse({
          ...TRANSACTIONS[0],
          category_key: "groceries",
          subcategory_key: "supermarket",
        });
      }
      throw new Error(`unexpected fetch: ${request.method} ${request.url}`);
    });

    await screen.findByText("Corner Store");
    await user.click(screen.getByRole("button", { name: "Uncategorized" }));

    const dialog = await screen.findByRole("dialog", { name: "Edit transaction" });
    await user.selectOptions(within(dialog).getByLabelText("Category"), "groceries");
    await user.selectOptions(within(dialog).getByLabelText("Subcategory"), "supermarket");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    const patchCalls = callsTo(fetchMock, "PATCH", "/api/transactions/1");
    expect(patchCalls).toHaveLength(1);
    const body = (await patchCalls[0]!.clone().json()) as Record<string, unknown>;
    expect(body).toMatchObject({ category_key: "groceries", subcategory_key: "supermarket" });
  });

  it("sends corrected date, description and amount, and reverts, as snake_case PATCH fields", async () => {
    const user = userEvent.setup();
    const fetchMock = await mountWithFetch((request) => {
      if (request.url.includes("/api/taxonomy")) return jsonResponse(CATEGORIES);
      if (request.method === "GET" && request.url.includes("/api/transactions")) {
        return jsonResponse({
          items: [
            { ...TRANSACTIONS[0], corrections: { amount_minor: 111 } },
            TRANSACTIONS[1],
          ],
          total: 2,
        });
      }
      if (request.method === "PATCH" && request.url.includes("/api/transactions/1")) {
        return jsonResponse(TRANSACTIONS[0]);
      }
      throw new Error(`unexpected fetch: ${request.method} ${request.url}`);
    });

    await screen.findByText("Corner Store");
    await user.click(screen.getByRole("button", { name: "Edit Corner Store" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit transaction" });
    const description = within(dialog).getByLabelText("Description");
    await user.clear(description);
    await user.type(description, "Renamed");
    await user.click(within(dialog).getByRole("button", { name: "Restore imported amount" }));
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    const body = (await callsTo(fetchMock, "PATCH", "/api/transactions/1")[0]!.clone().json()) as Record<
      string,
      unknown
    >;
    expect(body).toMatchObject({ description_clean: "Renamed", revert_fields: ["amount_minor"] });
    expect(body).not.toHaveProperty("amount_minor");
  });

  it("opens the editor from the keyboard and returns focus to the row's Edit button on Escape", async () => {
    const user = userEvent.setup();
    await mountWithFetch((request) => {
      if (request.url.includes("/api/taxonomy")) return jsonResponse(CATEGORIES);
      if (request.method === "GET" && request.url.includes("/api/transactions")) {
        return jsonResponse({ items: TRANSACTIONS, total: 2 });
      }
      throw new Error(`unexpected fetch: ${request.method} ${request.url}`);
    });

    await screen.findByText("Corner Store");
    const edit = screen.getByRole("button", { name: "Edit Corner Store" });
    edit.focus();
    await user.keyboard("{Enter}");

    const dialog = await screen.findByRole("dialog", { name: "Edit transaction" });
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(edit).toHaveFocus();
  });

  it("moves focus to the grid when saving drops the edited row out of the filter", async () => {
    const user = userEvent.setup();
    let saved = false;
    await mountWithFetch((request) => {
      if (request.url.includes("/api/taxonomy")) return jsonResponse(CATEGORIES);
      if (request.method === "GET" && request.url.includes("/api/transactions")) {
        return saved
          ? jsonResponse({ items: TRANSACTIONS.slice(1), total: 1 })
          : jsonResponse({ items: TRANSACTIONS, total: 2 });
      }
      if (request.method === "PATCH" && request.url.includes("/api/transactions/1")) {
        saved = true;
        return jsonResponse({ ...TRANSACTIONS[0], notes: "x" });
      }
      throw new Error(`unexpected fetch: ${request.method} ${request.url}`);
    });

    await screen.findByText("Corner Store");
    const edit = screen.getByRole("button", { name: "Edit Corner Store" });
    edit.focus();
    await user.keyboard("{Enter}");
    const dialog = await screen.findByRole("dialog", { name: "Edit transaction" });
    await user.type(within(dialog).getByLabelText("Notes"), "x");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(screen.queryByText("Corner Store")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId("transactions-grid")).toHaveFocus());
  });

  it("sends create_rule: false for a plain edit and true only when the rule box is ticked", async () => {
    const user = userEvent.setup();
    const fetchMock = await mountWithFetch((request) => {
      if (request.url.includes("/api/taxonomy")) return jsonResponse(CATEGORIES);
      if (request.method === "GET" && request.url.includes("/api/transactions")) {
        return jsonResponse({ items: TRANSACTIONS, total: 2 });
      }
      if (request.method === "PATCH" && request.url.includes("/api/transactions/1")) {
        return jsonResponse(TRANSACTIONS[0]);
      }
      throw new Error(`unexpected fetch: ${request.method} ${request.url}`);
    });

    await screen.findByText("Corner Store");
    for (const ticked of [false, true]) {
      await user.click(screen.getByRole("button", { name: "Uncategorized" }));
      const dialog = await screen.findByRole("dialog", { name: "Edit transaction" });
      expect(within(dialog).getByTestId("edit-scope-note")).toHaveTextContent("this transaction only");
      await user.selectOptions(within(dialog).getByLabelText("Category"), "groceries");
      await user.selectOptions(within(dialog).getByLabelText("Subcategory"), "supermarket");
      if (ticked) await user.click(within(dialog).getByRole("checkbox", { name: /Also create a rule/ }));
      await user.click(within(dialog).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    }

    const patchCalls = callsTo(fetchMock, "PATCH", "/api/transactions/1");
    expect(patchCalls).toHaveLength(2);
    const bodies = await Promise.all(
      patchCalls.map((call) => call.clone().json() as Promise<Record<string, unknown>>),
    );
    expect(bodies[0]).toMatchObject({ category_key: "groceries", create_rule: false });
    expect(bodies[1]).toMatchObject({ category_key: "groceries", create_rule: true });
  });

  it("bulk-applies a label to selected rows", async () => {
    const user = userEvent.setup();
    const fetchMock = await mountWithFetch((request) => {
      if (request.url.includes("/api/taxonomy")) return jsonResponse(CATEGORIES);
      if (request.method === "GET" && request.url.includes("/api/transactions")) {
        return jsonResponse({ items: TRANSACTIONS, total: 2 });
      }
      if (request.method === "POST" && request.url.includes("/api/transactions/bulk-update")) {
        return jsonResponse({ updated: 1 });
      }
      throw new Error(`unexpected fetch: ${request.method} ${request.url}`);
    });

    await screen.findByText("Corner Store");
    await user.click(screen.getByRole("checkbox", { name: "Select transaction 1" }));

    expect(screen.getByText("1 selected")).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText("Bulk category"), "groceries");
    await user.selectOptions(screen.getByLabelText("Bulk subcategory"), "supermarket");
    await user.click(screen.getByRole("button", { name: "Apply to 1" }));

    await waitFor(() => expect(screen.getByText("Updated 1 transaction")).toBeInTheDocument());

    const bulkCalls = callsTo(fetchMock, "POST", "/api/transactions/bulk-update");
    expect(bulkCalls).toHaveLength(1);
    const body = (await bulkCalls[0]!.clone().json()) as Record<string, unknown>;
    expect(body).toEqual({ transaction_ids: [1], category_key: "groceries", subcategory_key: "supermarket" });
  });

  it("bulk-applies a kind without an explicit category change", async () => {
    const user = userEvent.setup();
    const fetchMock = await mountWithFetch((request) => {
      if (request.url.includes("/api/taxonomy")) return jsonResponse(CATEGORIES);
      if (request.method === "GET" && request.url.includes("/api/transactions")) {
        return jsonResponse({ items: TRANSACTIONS, total: 2 });
      }
      if (request.method === "POST" && request.url.includes("/api/transactions/bulk-update")) {
        return jsonResponse({ updated: 2 });
      }
      throw new Error(`unexpected fetch: ${request.method} ${request.url}`);
    });

    await screen.findByText("Corner Store");
    await user.click(screen.getByRole("checkbox", { name: "Select transaction 1" }));
    await user.click(screen.getByRole("checkbox", { name: "Select transaction 2" }));
    const bulkKind = screen.getByLabelText("Bulk kind");
    const apply = screen.getByRole("button", { name: "Apply to 2" });
    expect(bulkKind).toHaveValue("");
    expect(apply).toBeDisabled();
    await user.selectOptions(bulkKind, "transfer");
    await user.click(apply);

    await screen.findByText("Updated 2 transactions");
    const bulkCalls = callsTo(fetchMock, "POST", "/api/transactions/bulk-update");
    expect(bulkCalls).toHaveLength(1);
    expect(await bulkCalls[0]!.clone().json()).toEqual({ transaction_ids: [1, 2], kind: "transfer" });
    await user.click(screen.getByRole("checkbox", { name: "Select transaction 1" }));
    expect(screen.getByLabelText("Bulk kind")).toHaveValue("");
  });

  it("scopes the grid to the user chosen in the switcher", async () => {
    const user = userEvent.setup();
    const fetchMock = await mountWithFetch((request) => {
      if (request.url.includes("/api/taxonomy")) return jsonResponse(CATEGORIES);
      if (request.url.includes("/api/transactions")) return jsonResponse({ items: TRANSACTIONS, total: 2 });
      throw new Error(`unexpected fetch: ${request.method} ${request.url}`);
    });
    expect(await screen.findByText("Corner Store")).toBeInTheDocument();
    expect(callsTo(fetchMock, "GET", "/api/transactions").every((r) => !r.url.includes("user_ids"))).toBe(true);

    await user.click(screen.getByRole("radio", { name: "Sam" }));

    await waitFor(() => {
      const calls = callsTo(fetchMock, "GET", "/api/transactions");
      expect(new URL(calls.at(-1)!.url).searchParams.getAll("user_ids")).toEqual(["2"]);
    });
  });

  it("honours ?user= from the URL on first load", async () => {
    const fetchMock = await mountWithFetch((request) => {
      if (request.url.includes("/api/taxonomy")) return jsonResponse(CATEGORIES);
      if (request.url.includes("/api/transactions")) return jsonResponse({ items: TRANSACTIONS, total: 2 });
      throw new Error(`unexpected fetch: ${request.method} ${request.url}`);
    }, "/spending/transactions?user=1");
    expect(await screen.findByText("Corner Store")).toBeInTheDocument();
    const calls = callsTo(fetchMock, "GET", "/api/transactions");
    expect(calls.every((r) => new URL(r.url).searchParams.getAll("user_ids").join() === "1")).toBe(true);
    expect(screen.getByRole("radio", { name: "Alex" })).toHaveAttribute("aria-checked", "true");
  });

  it("selects every matching transaction via the ids endpoint, then confirms before applying", async () => {
    const user = userEvent.setup();
    const allIds = Array.from({ length: 1234 }, (_, i) => i + 1);
    const fetchMock = await mountWithFetch((request) => {
      if (request.url.includes("/api/taxonomy")) return jsonResponse(CATEGORIES);
      if (request.method === "GET" && request.url.includes("/api/transactions/ids")) {
        return jsonResponse({ ids: allIds, total: allIds.length });
      }
      if (request.method === "GET" && request.url.includes("/api/transactions")) {
        return jsonResponse({ items: TRANSACTIONS, total: allIds.length });
      }
      if (request.method === "POST" && request.url.includes("/api/transactions/bulk-update")) {
        return jsonResponse({ updated: allIds.length });
      }
      throw new Error(`unexpected fetch: ${request.method} ${request.url}`);
    });

    await screen.findByText("Corner Store");
    await user.click(screen.getByRole("checkbox", { name: "Select transaction 1" }));
    await user.click(screen.getByRole("button", { name: "Select all 1234 matching filters" }));

    expect(await screen.findByText("All 1,234 matching selected")).toBeInTheDocument();
    // The grid's list endpoint caps a page at 500 rows: the selection must come from /ids.
    expect(callsTo(fetchMock, "GET", "/api/transactions/ids")).toHaveLength(1);

    await user.selectOptions(screen.getByLabelText("Bulk category"), "groceries");
    await user.selectOptions(screen.getByLabelText("Bulk subcategory"), "supermarket");
    await user.selectOptions(screen.getByLabelText("Bulk kind"), "fee");
    await user.click(screen.getByRole("button", { name: "Apply to 1234" }));

    // Applying to everything matching asks first, with the count, and sends nothing yet.
    const confirm = await screen.findByRole("alertdialog", { name: "Confirm bulk update" });
    expect(confirm).toHaveTextContent("all 1,234 matching transactions");
    expect(confirm).toHaveTextContent("category to Groceries / Supermarket and kind to fee");
    expect(callsTo(fetchMock, "POST", "/api/transactions/bulk-update")).toHaveLength(0);

    await user.click(within(confirm).getByRole("button", { name: "Yes, apply to 1,234" }));
    await waitFor(() => expect(screen.getByText("Updated 1234 transactions")).toBeInTheDocument());
    const bulkCalls = callsTo(fetchMock, "POST", "/api/transactions/bulk-update");
    expect(await bulkCalls[0]!.clone().json()).toEqual({
      transaction_ids: allIds,
      category_key: "groceries",
      subcategory_key: "supermarket",
      kind: "fee",
    });
  });

  it("drops the selection, including select-all-matching, when a filter changes", async () => {
    const user = userEvent.setup();
    const allIds = Array.from({ length: 1234 }, (_, i) => i + 1);
    await mountWithFetch((request) => {
      if (request.url.includes("/api/taxonomy")) return jsonResponse(CATEGORIES);
      if (request.method === "GET" && request.url.includes("/api/transactions/ids")) {
        return jsonResponse({ ids: allIds, total: allIds.length });
      }
      if (request.method === "GET" && request.url.includes("/api/transactions")) {
        return jsonResponse({ items: TRANSACTIONS, total: allIds.length });
      }
      throw new Error(`unexpected fetch: ${request.method} ${request.url}`);
    });

    await screen.findByText("Corner Store");
    await user.click(screen.getByRole("checkbox", { name: "Select transaction 1" }));
    await user.click(screen.getByRole("button", { name: "Select all 1234 matching filters" }));
    expect(await screen.findByText("All 1,234 matching selected")).toBeInTheDocument();

    // Sorting keeps the same matched set, so the selection survives it.
    await user.click(screen.getByRole("columnheader", { name: /Amount/ }));
    expect(screen.getByText("All 1,234 matching selected")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Needs review" }));
    await waitFor(() => expect(screen.queryByText("All 1,234 matching selected")).not.toBeInTheDocument());
    expect(screen.queryByText(/selected/)).not.toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Select transaction 1" })).not.toBeChecked();

    // A hand-ticked row is dropped the same way when the filters change again.
    await user.click(screen.getByRole("checkbox", { name: "Select transaction 1" }));
    expect(screen.getByText("1 selected")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Needs review" }));
    await waitFor(() => expect(screen.queryByText("1 selected")).not.toBeInTheDocument());
  });

  it("does not report a partial bulk update as a success", async () => {
    const user = userEvent.setup();
    await mountWithFetch((request) => {
      if (request.url.includes("/api/taxonomy")) return jsonResponse(CATEGORIES);
      if (request.method === "GET" && request.url.includes("/api/transactions")) {
        return jsonResponse({ items: TRANSACTIONS, total: 2 });
      }
      if (request.method === "POST" && request.url.includes("/api/transactions/bulk-update")) {
        return jsonResponse({ updated: 1 });
      }
      throw new Error(`unexpected fetch: ${request.method} ${request.url}`);
    });

    await screen.findByText("Corner Store");
    await user.click(screen.getByRole("checkbox", { name: "Select transaction 1" }));
    await user.click(screen.getByRole("checkbox", { name: "Select transaction 2" }));
    await user.selectOptions(screen.getByLabelText("Bulk category"), "groceries");
    await user.selectOptions(screen.getByLabelText("Bulk subcategory"), "supermarket");
    await user.click(screen.getByRole("button", { name: "Apply to 2" }));

    const notifications = await screen.findByRole("region", { name: /notifications/i });
    expect(await within(notifications).findByText("Updated 1 of 2 transactions")).toBeInTheDocument();
    expect(within(notifications).getByText(/1 could not be updated/)).toBeInTheDocument();
  });

  it("saves a kind-only edit and a notes edit without sending a category", async () => {
    const user = userEvent.setup();
    const fetchMock = await mountWithFetch((request) => {
      if (request.url.includes("/api/taxonomy")) return jsonResponse(CATEGORIES);
      if (request.method === "GET" && request.url.includes("/api/transactions")) {
        return jsonResponse({ items: TRANSACTIONS, total: 2 });
      }
      if (request.method === "PATCH" && request.url.includes("/api/transactions/1")) {
        return jsonResponse(TRANSACTIONS[0]);
      }
      throw new Error(`unexpected fetch: ${request.method} ${request.url}`);
    });

    await screen.findByText("Corner Store");
    await user.click(screen.getByRole("button", { name: "Uncategorized" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit transaction" });
    await user.selectOptions(within(dialog).getByLabelText("Kind"), "transfer");
    await user.type(within(dialog).getByLabelText("Notes"), "moved to savings");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    const patchCalls = callsTo(fetchMock, "PATCH", "/api/transactions/1");
    expect(patchCalls).toHaveLength(1);
    const body = (await patchCalls[0]!.clone().json()) as Record<string, unknown>;
    expect(body).toMatchObject({ kind: "transfer", notes: "moved to savings" });
    expect(body).not.toHaveProperty("category_key");
  });

  it("filters to needs-review rows and sorts by amount through the API", async () => {
    const user = userEvent.setup();
    const fetchMock = await mountWithFetch((request) => {
      if (request.url.includes("/api/taxonomy")) return jsonResponse(CATEGORIES);
      if (request.url.includes("/api/transactions")) return jsonResponse({ items: TRANSACTIONS, total: 2 });
      throw new Error(`unexpected fetch: ${request.method} ${request.url}`);
    });
    await screen.findByText("Corner Store");

    await user.click(screen.getByRole("button", { name: "Needs review" }));
    await waitFor(() => {
      const last = new URL(callsTo(fetchMock, "GET", "/api/transactions").at(-1)!.url);
      expect(last.searchParams.get("needs_review")).toBe("true");
    });

    await user.click(screen.getByRole("columnheader", { name: /Amount/ }));
    await waitFor(() => {
      const last = new URL(callsTo(fetchMock, "GET", "/api/transactions").at(-1)!.url);
      expect(last.searchParams.get("sort")).toBe("-amount_minor");
      expect(last.searchParams.get("needs_review")).toBe("true"); // the two params coexist
    });
  });

  it("opens on one statement's rows from ?statement_id=", async () => {
    const fetchMock = await mountWithFetch((request) => {
      if (request.url.includes("/api/taxonomy")) return jsonResponse(CATEGORIES);
      if (request.url.includes("/api/transactions")) return jsonResponse({ items: TRANSACTIONS, total: 2 });
      throw new Error(`unexpected fetch: ${request.method} ${request.url}`);
    }, "/spending/transactions?statement_id=9&needs_review=true");
    expect(await screen.findByText("Corner Store")).toBeInTheDocument();
    const params = new URL(callsTo(fetchMock, "GET", "/api/transactions").at(-1)!.url).searchParams;
    expect(params.get("statement_id")).toBe("9");
    expect(params.get("needs_review")).toBe("true");
    expect(screen.getByRole("button", { name: "Remove filter: statement 9" })).toBeInTheDocument();
  });
  describe("conflicting suggestions", () => {
    const CONFLICT_CANDIDATES = {
      transaction_id: 1,
      conflict: true,
      candidates: [
        {
          source: "user_rule",
          category_key: "groceries",
          subcategory_key: "supermarket",
          kind: null,
          label: "corner",
          rule_id: 2,
          is_current: true,
        },
        {
          source: "builtin_rule",
          category_key: "fuel",
          subcategory_key: "gasoline",
          kind: "refund",
          label: "CORNER",
          rule_id: 7,
          is_current: false,
        },
      ],
    };
    const CATEGORIES_WITH_FUEL: Category[] = [
      ...CATEGORIES,
      {
        key: "fuel",
        name: "Fuel",
        subcategories: [{ id: 2, key: "gasoline", name: "Gasoline", pending: false }],
      },
    ];
    const FLAGGED = [
      { ...TRANSACTIONS[1], category_key: "groceries", subcategory_key: "supermarket", conflict: true },
      { ...TRANSACTIONS[0], category_key: "groceries", subcategory_key: "supermarket", conflict: false },
    ];

    function routes(fetchLog?: string[]) {
      return (request: Request) => {
        const url = new URL(request.url);
        fetchLog?.push(`${request.method} ${url.pathname}${url.search}`);
        if (url.pathname === "/api/taxonomy") return jsonResponse(CATEGORIES_WITH_FUEL);
        if (url.pathname === "/api/transactions/1/candidates") {
          return jsonResponse(CONFLICT_CANDIDATES);
        }
        if (request.method === "GET" && url.pathname === "/api/transactions") {
          return jsonResponse({ items: FLAGGED, total: 2 });
        }
        if (request.method === "POST" && url.pathname === "/api/review/accept") {
          return jsonResponse({
            transaction: { ...FLAGGED[1], category_key: "fuel", subcategory_key: "gasoline" },
            similar_ids: [],
            undo: { transactions: [], rule: null },
          });
        }
        if (request.method === "POST" && url.pathname === "/api/review/undo") {
          return jsonResponse({ restored: 1, skipped: [], rule_skipped: false });
        }
        throw new Error(`unexpected fetch: ${request.method} ${request.url}`);
      };
    }

    it("marks only rows whose sources disagree, and asks the list for the flags", async () => {
      const fetchMock = await mountWithFetch(routes());
      await screen.findByText("Big Mart");

      expect(screen.getAllByRole("img", { name: "Conflicting suggestions" })).toHaveLength(1);
      const list = callsTo(fetchMock, "GET", "/api/transactions").at(-1)!;
      expect(new URL(list.url).searchParams.get("include_conflict")).toBe("true");
    });

    it("filters to conflicting rows through the API and the URL", async () => {
      const user = userEvent.setup();
      const fetchMock = await mountWithFetch(routes());
      await screen.findByText("Big Mart");

      await user.click(screen.getByRole("button", { name: "Conflicting suggestions" }));

      await waitFor(() => {
        const last = new URL(callsTo(fetchMock, "GET", "/api/transactions").at(-1)!.url);
        expect(last.searchParams.get("conflict")).toBe("true");
      });
      expect(screen.getByRole("button", { name: "Conflicting suggestions" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
    });

    it("opens on conflicting rows from ?conflict=true", async () => {
      const fetchMock = await mountWithFetch(routes(), "/spending/transactions?conflict=true");
      await screen.findByText("Big Mart");
      const params = new URL(callsTo(fetchMock, "GET", "/api/transactions").at(-1)!.url).searchParams;
      expect(params.get("conflict")).toBe("true");
    });

    it("shows the chips for the edited row and applies one as a one-time edit", async () => {
      const user = userEvent.setup();
      const fetchMock = await mountWithFetch(routes());
      await screen.findByText("Corner Store");

      await user.click(screen.getByRole("button", { name: "Edit Corner Store" }));
      const dialog = await screen.findByRole("dialog", { name: "Edit transaction" });
      const group = await within(dialog).findByRole("group", { name: "Suggested categories" });
      expect(within(group).getByRole("note")).toHaveTextContent("Sources disagree");

      await user.click(
        within(group).getByRole("button", { name: "Fuel › Gasoline, built-in" }),
      );

      // One click: the dialog closes and the edit goes out as an accept (a one-time edit with an
      // undo token) for that row only, with no rule and the candidate's kind.
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      const accepts = callsTo(fetchMock, "POST", "/api/review/accept");
      expect(accepts).toHaveLength(1);
      expect(await accepts[0]!.clone().json()).toEqual({
        transaction_id: 1,
        category_key: "fuel",
        subcategory_key: "gasoline",
        create_rule: false,
        similar_ids: [],
        kind: "refund",
      });
      expect(callsTo(fetchMock, "PATCH", "/api/transactions")).toHaveLength(0);

      expect(await screen.findByText("Set to Fuel › Gasoline")).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Undo" }));
      await waitFor(() => expect(callsTo(fetchMock, "POST", "/api/review/undo")).toHaveLength(1));
      expect(await screen.findByText("Undone")).toBeInTheDocument();
    });
  });

  describe("reverting to automatic", () => {
    const EDITED_CANDIDATES = {
      transaction_id: 1,
      conflict: false,
      candidates: [
        {
          source: "one_time_edit",
          category_key: "fuel",
          subcategory_key: "gasoline",
          kind: null,
          label: "your one-time edit",
          rule_id: null,
          is_current: true,
          is_automatic: false,
        },
        {
          source: "user_rule",
          category_key: "groceries",
          subcategory_key: "supermarket",
          kind: null,
          label: "corner",
          rule_id: 2,
          is_current: false,
          is_automatic: true,
        },
      ],
    };
    const CATEGORIES_WITH_FUEL: Category[] = [
      ...CATEGORIES,
      {
        key: "fuel",
        name: "Fuel",
        subcategories: [{ id: 2, key: "gasoline", name: "Gasoline", pending: false }],
      },
    ];
    const TOKEN_STATE = {
      confidence: 1,
      needs_review: false,
      kind: "purchase",
      is_spend: true,
      merchant_canonical: null,
    };
    const TOKEN = {
      transactions: [
        {
          transaction_id: 1,
          before: { ...TOKEN_STATE, category_id: 2, subcategory_id: 2, classified_by: "user" },
          after: { ...TOKEN_STATE, category_id: 3, subcategory_id: 3, classified_by: "user_rule" },
        },
      ],
      rule: null,
    };

    function routes(undoResponse: object = { restored: 1, skipped: [], rule_skipped: false }) {
      return (request: Request) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/taxonomy") return jsonResponse(CATEGORIES_WITH_FUEL);
        if (url.pathname === "/api/transactions/1/candidates") {
          return jsonResponse(EDITED_CANDIDATES);
        }
        if (request.method === "GET" && url.pathname === "/api/transactions") {
          return jsonResponse({ items: TRANSACTIONS, total: 2 });
        }
        if (request.method === "POST" && url.pathname === "/api/transactions/1/revert-to-automatic") {
          return jsonResponse({ transaction: TRANSACTIONS[0], undo: TOKEN });
        }
        if (request.method === "POST" && url.pathname === "/api/transactions/bulk-revert-to-automatic") {
          return jsonResponse({ reverted: 1, skipped: 1, undo: TOKEN });
        }
        if (request.method === "POST" && url.pathname === "/api/review/undo") {
          return jsonResponse(undoResponse);
        }
        throw new Error(`unexpected fetch: ${request.method} ${request.url}`);
      };
    }

    it("reverts an edited row from the edit dialog, and Undo restores the edit", async () => {
      const user = userEvent.setup();
      const fetchMock = await mountWithFetch(routes());
      await screen.findByText("Corner Store");

      await user.click(screen.getByRole("button", { name: "Edit Corner Store" }));
      const dialog = await screen.findByRole("dialog", { name: "Edit transaction" });
      await user.click(await within(dialog).findByRole("button", { name: "Revert to automatic" }));

      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(callsTo(fetchMock, "POST", "/api/transactions/1/revert-to-automatic")).toHaveLength(1);
      expect(callsTo(fetchMock, "POST", "/api/review/accept")).toHaveLength(0);
      expect(await screen.findByText("Reverted to automatic")).toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: "Undo" }));
      await waitFor(() => expect(callsTo(fetchMock, "POST", "/api/review/undo")).toHaveLength(1));
      const undoBody = (await callsTo(fetchMock, "POST", "/api/review/undo")[0]!.clone().json()) as unknown;
      expect(undoBody).toEqual(TOKEN);
      expect(await screen.findByText("Undone")).toBeInTheDocument();
    });

    it("tells when Undo left a row alone because it was edited again since", async () => {
      const user = userEvent.setup();
      await mountWithFetch(routes({ restored: 0, skipped: [1], rule_skipped: false }));
      await screen.findByText("Corner Store");

      await user.click(screen.getByRole("button", { name: "Edit Corner Store" }));
      const dialog = await screen.findByRole("dialog", { name: "Edit transaction" });
      await user.click(await within(dialog).findByRole("button", { name: "Revert to automatic" }));
      await user.click(await screen.findByRole("button", { name: "Undo" }));

      expect(await screen.findByText("Nothing to undo")).toBeInTheDocument();
      expect(
        screen.getByText("1 transaction was edited since, so it was left as you set it."),
      ).toBeInTheDocument();
    });

    it("reverts the selected rows from the bulk bar and reports the skipped ones", async () => {
      const user = userEvent.setup();
      const fetchMock = await mountWithFetch(routes());
      await screen.findByText("Corner Store");

      await user.click(screen.getByRole("checkbox", { name: "Select transaction 1" }));
      await user.click(screen.getByRole("checkbox", { name: "Select transaction 2" }));
      await user.click(screen.getByRole("button", { name: "Revert to automatic" }));

      await waitFor(() =>
        expect(callsTo(fetchMock, "POST", "/api/transactions/bulk-revert-to-automatic")).toHaveLength(1),
      );
      const body = (await callsTo(fetchMock, "POST", "/api/transactions/bulk-revert-to-automatic")[0]!
        .clone()
        .json()) as unknown;
      expect(body).toEqual({ transaction_ids: [1, 2] });
      // Radix mounts a visually hidden copy of every toast in a live region for a second (it is
      // what screen readers announce), so the same sentence is in the document twice for a while
      // and an unscoped query is flaky. Read the description off the visible toast itself.
      const toastBody = (await screen.findByText("Reverted to automatic")).parentElement!;
      expect(within(toastBody).getByText(/1 had no one-time edit and was left as is/)).toBeInTheDocument();
      await waitFor(() => expect(screen.queryByText("2 selected")).not.toBeInTheDocument());
    });
  });

  describe("exclude, add and delete", () => {
    const MANUAL = { ...TRANSACTIONS[0], source: "manual", excluded: false };
    const errorResponse = (body: unknown, status: number) =>
      new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

    function routes(extra: (request: Request) => Response | undefined = () => undefined, items: unknown[] = TRANSACTIONS) {
      return (request: Request) => {
        const url = new URL(request.url);
        const custom = extra(request);
        if (custom) return custom;
        if (url.pathname === "/api/taxonomy") return jsonResponse(CATEGORIES);
        if (request.method === "GET" && url.pathname === "/api/transactions") {
          return jsonResponse({ items, total: items.length });
        }
        if (url.pathname === "/api/statements") return jsonResponse([]);
        if (url.pathname === "/api/accounts" || url.pathname === "/api/issuers") return jsonResponse([]);
        throw new Error(`unexpected fetch: ${request.method} ${request.url}`);
      };
    }

    it("excludes the selection and Undo sends back exactly changed_ids, negated", async () => {
      const user = userEvent.setup();
      const fetchMock = await mountWithFetch(
        routes((request) => {
          const url = new URL(request.url);
          if (request.method === "POST" && url.pathname === "/api/transactions/bulk-exclude") {
            // Only row 2 actually changed (row 1 already was excluded), on the exclude and on the undo.
            return jsonResponse({ updated: 1, changed_ids: [2] });
          }
          return undefined;
        }),
      );
      await screen.findByText("Corner Store");
      await user.click(screen.getByRole("checkbox", { name: "Select transaction 1" }));
      await user.click(screen.getByRole("checkbox", { name: "Select transaction 2" }));
      await user.click(screen.getByRole("button", { name: "Exclude" }));

      await waitFor(() => expect(callsTo(fetchMock, "POST", "/api/transactions/bulk-exclude")).toHaveLength(1));
      expect(await callsTo(fetchMock, "POST", "/api/transactions/bulk-exclude")[0]!.clone().json()).toEqual({
        transaction_ids: [1, 2],
        excluded: true,
      });
      const notifications = await screen.findByRole("region", { name: /notifications/i });
      expect(await within(notifications).findByText("Excluded 1 transaction")).toBeInTheDocument();
      expect(within(notifications).getByText(/1 was already excluded or no longer exists/)).toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: "Undo" }));
      await waitFor(() => expect(callsTo(fetchMock, "POST", "/api/transactions/bulk-exclude")).toHaveLength(2));
      expect(await callsTo(fetchMock, "POST", "/api/transactions/bulk-exclude")[1]!.clone().json()).toEqual({
        transaction_ids: [2],
        excluded: false,
      });
      expect(await screen.findByText("Undone")).toBeInTheDocument();
    });

    it("says so when nothing changed, and offers no Undo", async () => {
      const user = userEvent.setup();
      await mountWithFetch(
        routes((request) =>
          request.method === "POST" && request.url.includes("/bulk-exclude")
            ? jsonResponse({ updated: 0, changed_ids: [] })
            : undefined,
        ),
      );
      await screen.findByText("Corner Store");
      await user.click(screen.getByRole("checkbox", { name: "Select transaction 1" }));
      await user.click(screen.getByRole("button", { name: "Include again" }));
      expect(await screen.findByText("Nothing to include")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
    });

    it("reports a failed bulk exclude and keeps the selection", async () => {
      const user = userEvent.setup();
      await mountWithFetch(
        routes((request) =>
          request.method === "POST" && request.url.includes("/bulk-exclude")
            ? errorResponse({ detail: "boom" }, 500)
            : undefined,
        ),
      );
      await screen.findByText("Corner Store");
      await user.click(screen.getByRole("checkbox", { name: "Select transaction 1" }));
      await user.click(screen.getByRole("button", { name: "Exclude" }));
      expect(await screen.findByText("Could not exclude")).toBeInTheDocument();
      expect(screen.getByText("1 selected")).toBeInTheDocument();
    });

    it("asks the server for excluded rows only when the filter says so", async () => {
      const fetchMock = await mountWithFetch(routes(), "/spending/transactions?excluded=only&source=manual");
      await screen.findByText("Corner Store");
      const url = new URL(callsTo(fetchMock, "GET", "/api/transactions")[0]!.url);
      expect(url.searchParams.get("excluded")).toBe("only");
      expect(url.searchParams.get("source")).toBe("manual");
    });

    it("opens the Add dialog preset to the statement for ?statement_id=1&add=1", async () => {
      const fetchMock = await mountWithFetch(
        routes((request) =>
          new URL(request.url).pathname === "/api/statements"
            ? jsonResponse([
                {
                  id: 1,
                  user_id: 1,
                  account_id: null,
                  status: "parsed",
                  period_start: "2026-01-01",
                  period_end: "2026-01-31",
                  original_name: "jan.pdf",
                  created_at: "2026-02-01T00:00:00Z",
                },
                { id: 4, user_id: 1, account_id: null, status: "parsed", original_name: "other.pdf", created_at: "2026-02-01T00:00:00Z" },
              ])
            : undefined,
        ),
        "/spending/transactions?statement_id=1&add=1",
      );
      const dialog = await screen.findByRole("dialog", { name: "Add transaction" });
      await waitFor(() => expect(within(dialog).getByLabelText("Statement")).toHaveValue("1"));
      // The grid is still filtered to the statement, and `add` is a one-shot: closing leaves it closed.
      await waitFor(() => {
        const last = callsTo(fetchMock, "GET", "/api/transactions").at(-1)!;
        expect(new URL(last.url).searchParams.get("statement_id")).toBe("1");
      });
      await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    });

    it("opens the Add dialog from the header button", async () => {
      await mountWithFetch(routes());
      await screen.findByText("Corner Store");
      await userEvent.click(screen.getByRole("button", { name: "Add transaction…" }));
      expect(await screen.findByRole("dialog", { name: "Add transaction" })).toBeInTheDocument();
    });

    it("excludes the edited row from the editor, with an Undo that includes it again", async () => {
      const user = userEvent.setup();
      const fetchMock = await mountWithFetch(
        routes((request) =>
          request.method === "PATCH" ? jsonResponse({ ...TRANSACTIONS[0], excluded: true }) : undefined,
        ),
      );
      await screen.findByText("Corner Store");
      await user.click(screen.getByRole("button", { name: "Edit Corner Store" }));
      const dialog = await screen.findByRole("dialog", { name: "Edit transaction" });
      await user.click(within(dialog).getByRole("button", { name: "Exclude from totals" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      let body = (await callsTo(fetchMock, "PATCH", "/api/transactions/1")[0]!.clone().json()) as Record<string, unknown>;
      expect(body.excluded).toBe(true);
      await user.click(await screen.findByRole("button", { name: "Undo" }));
      await waitFor(() => expect(callsTo(fetchMock, "PATCH", "/api/transactions/1")).toHaveLength(2));
      body = (await callsTo(fetchMock, "PATCH", "/api/transactions/1")[1]!.clone().json()) as Record<string, unknown>;
      expect(body.excluded).toBe(false);
    });

    it("deletes a hand-added row after confirming", async () => {
      const user = userEvent.setup();
      const fetchMock = await mountWithFetch(
        routes(
          (request) => (request.method === "DELETE" ? new Response(null, { status: 204 }) : undefined),
          [MANUAL],
        ),
      );
      await screen.findByText("Corner Store");
      await user.click(screen.getByRole("button", { name: "Edit Corner Store" }));
      const dialog = await screen.findByRole("dialog", { name: "Edit transaction" });
      await user.click(within(dialog).getByRole("button", { name: "Delete…" }));
      await user.click(within(dialog).getByRole("button", { name: "Delete transaction" }));
      await waitFor(() => expect(callsTo(fetchMock, "DELETE", "/api/transactions/1")).toHaveLength(1));
      expect(await screen.findByText("Transaction deleted")).toBeInTheDocument();
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    });

    it("suggests excluding when the server refuses to delete a parsed row (409 parsed_row)", async () => {
      const user = userEvent.setup();
      await mountWithFetch(
        routes(
          (request) =>
            request.method === "DELETE"
              ? errorResponse(
                  { detail: { code: "parsed_row", message: "Rows read from the statement can't be deleted." } },
                  409,
                )
              : undefined,
          // Stale view: the grid still thinks it is hand-added.
          [MANUAL],
        ),
      );
      await screen.findByText("Corner Store");
      await user.click(screen.getByRole("button", { name: "Edit Corner Store" }));
      const dialog = await screen.findByRole("dialog", { name: "Edit transaction" });
      await user.click(within(dialog).getByRole("button", { name: "Delete…" }));
      await user.click(within(dialog).getByRole("button", { name: "Delete transaction" }));
      expect(await within(dialog).findByRole("alert")).toHaveTextContent(/Exclude from totals/);
      // The dialog stays open so the user can do exactly that.
      expect(within(dialog).getByRole("button", { name: "Exclude from totals" })).toBeInTheDocument();
    });
  });
});
