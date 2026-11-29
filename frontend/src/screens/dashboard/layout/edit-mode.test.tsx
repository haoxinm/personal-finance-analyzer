import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as React from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { apiClient } from "@/api/client";
import { ToastContextProvider } from "@/components/ui/toast-provider";
import { Toaster } from "@/components/ui/toaster";
import { WithUserSwitcher } from "@/test/with-user-switcher";

import DashboardScreen from "../index";
import { defaultLayout, serializeLayout, type Layout } from "./model";

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal("ResizeObserver", ResizeObserverStub);

// jsdom has no `PointerEvent`; a `MouseEvent` carrying `pointerId` is enough for the drag handlers
// (testing-library builds the event from `window.PointerEvent` when it exists).
class PointerEventStub extends MouseEvent {
  readonly pointerId: number;
  constructor(type: string, init: MouseEventInit & { pointerId?: number } = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
  }
}
vi.stubGlobal("PointerEvent", PointerEventStub);

vi.mock("@/api/client", async () => {
  const actual = await vi.importActual<typeof import("@/api/client")>("@/api/client");
  return { ...actual, apiClient: { GET: vi.fn(), PUT: vi.fn(), POST: vi.fn(), DELETE: vi.fn() } };
});

const get = apiClient.GET as unknown as ReturnType<typeof vi.fn>;
const put = apiClient.PUT as unknown as ReturnType<typeof vi.fn>;
const postQuery = apiClient.POST as unknown as ReturnType<typeof vi.fn>;
const del = apiClient.DELETE as unknown as ReturnType<typeof vi.fn>;

function wrapper({ children }: { children: React.ReactNode }) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter
        initialEntries={["/spending"]}
        future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
      >
        <ToastContextProvider>
          <WithUserSwitcher>{children}</WithUserSwitcher>
          <Toaster />
        </ToastContextProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

const DATA: Record<string, unknown> = {
  "/users": [{ id: 1, name: "Alex", is_default: true }],
  "/accounts": [],
  "/analytics/summary": [
    { period: "2025-01", category: "groceries", currency: "USD", total_minor: 5000, txn_count: 3, avg_minor: 1666 },
  ],
  "/analytics/timeseries": [
    { period: "2025-01", currency: "USD", total_minor: 5000, txn_count: 3, avg_minor: 1666 },
    { period: "2025-02", currency: "USD", total_minor: 6000, txn_count: 4, avg_minor: 1500 },
  ],
  "/analytics/top-merchants": [{ merchant: "Corner Store", total_minor: 2000, txn_count: 2 }],
};

function mockApi(savedLayout: unknown = null) {
  get.mockImplementation((path: string) => {
    if (path === "/users/{user_id}/dashboard-layout") {
      return Promise.resolve({ data: { layout: savedLayout }, error: undefined });
    }
    return Promise.resolve({ data: DATA[path] ?? [], error: undefined });
  });
  put.mockResolvedValue({ data: {}, error: undefined });
  del.mockResolvedValue({ data: undefined, error: undefined });
}

async function openEditor() {
  render(<DashboardScreen />, { wrapper });
  await userEvent.click(await screen.findByRole("button", { name: "Edit layout" }));
}

const panel = (id: string) => document.querySelector(`[data-panel-id="${id}"]`);

beforeEach(() => {
  window.localStorage.clear();
  vi.clearAllMocks();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("Overview edit mode", () => {
  it("shows the default arrangement without edit chrome", async () => {
    mockApi();
    render(<DashboardScreen />, { wrapper });
    await screen.findByTestId("trend-line");
    expect(screen.getByTestId("dashboard-grid")).toHaveAttribute("data-mode", "view");
    expect(screen.queryByTestId("grid-guides")).not.toBeInTheDocument();
    expect(panel("category-spend")).toBeInTheDocument();
    expect(panel("by-user")).not.toBeInTheDocument(); // one user
  });

  it("enters edit mode with a visible grid and a handle per panel", async () => {
    mockApi();
    await openEditor();
    expect(screen.getByTestId("dashboard-grid")).toHaveAttribute("data-mode", "edit");
    expect(screen.getByTestId("grid-guides")).toBeInTheDocument();
    for (const id of ["category-spend", "trend", "period-compare", "top-merchants"]) {
      expect(screen.getByTestId(`panel-handle-${id}`)).toBeInTheDocument();
    }
    expect(screen.getByRole("button", { name: "Done" })).toBeInTheDocument();
  });

  it("Cancel reverts hidden panels without saving", async () => {
    mockApi();
    await openEditor();
    await userEvent.click(screen.getByRole("button", { name: "Hide Top merchants" }));
    expect(panel("top-merchants")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(panel("top-merchants")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit layout" })).toBeInTheDocument();
    expect(put).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });

  it("hides a panel, saves on Done, and can add it back from the menu", async () => {
    mockApi();
    await openEditor();
    await userEvent.click(screen.getByRole("button", { name: "Hide Top merchants" }));
    await userEvent.click(screen.getByRole("button", { name: "Done" }));

    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    const call = put.mock.calls[0]![1] as { params: { path: { user_id: number } }; body: { layout: Layout } };
    expect(call.params.path.user_id).toBe(1);
    expect(call.body.layout.items.map((i) => i.id)).not.toContain("top-merchants");
    await waitFor(() => expect(screen.getByRole("button", { name: "Edit layout" })).toBeInTheDocument());
    expect(panel("top-merchants")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Edit layout" }));
    await userEvent.click(screen.getByRole("button", { name: "Add panel" }));
    await userEvent.click(within(screen.getByRole("list", { name: "Hidden panels" })).getByRole("button", { name: "Top merchants" }));
    expect(panel("top-merchants")).toBeInTheDocument();
  });

  it("restores a saved layout, dropping unknown panel types", async () => {
    const saved = serializeLayout(defaultLayout());
    saved.items = saved.items.filter((i) => i.id !== "trend");
    saved.items.push({ id: "mystery", type: "from-the-future", x: 0, y: 30, w: 3, h: 3 } as never);
    mockApi(saved);
    render(<DashboardScreen />, { wrapper });
    await screen.findByTestId("top-merchants");
    await waitFor(() => expect(panel("trend")).not.toBeInTheDocument());
    expect(panel("mystery")).not.toBeInTheDocument();
  });

  it("Reset to default then Done on a custom layout clears the saved layout", async () => {
    const saved = serializeLayout(defaultLayout());
    saved.items = saved.items.filter((i) => i.id !== "trend");
    mockApi(saved);
    render(<DashboardScreen />, { wrapper });
    await screen.findByRole("button", { name: "Edit layout" });
    await waitFor(() => expect(panel("trend")).not.toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: "Edit layout" }));
    await userEvent.click(screen.getByRole("button", { name: "Reset to default" }));
    expect(panel("trend")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(del).toHaveBeenCalledTimes(1));
    expect(put).not.toHaveBeenCalled();
  });

  it("moves and resizes a focused panel with the keyboard and announces it", async () => {
    mockApi();
    await openEditor();
    const handle = screen.getByTestId("panel-handle-top-merchants");
    handle.focus();
    // top-merchants starts at column 1 (x=0); move it right one cell.
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(screen.getByTestId("grid-announcer")).toHaveTextContent(/Top merchants: column 2/);
    fireEvent.keyDown(handle, { key: "ArrowRight", shiftKey: true });
    expect(screen.getByTestId("grid-announcer")).toHaveTextContent(/7 columns wide/);
    fireEvent.keyDown(handle, { key: "ArrowDown", shiftKey: true });
    expect(screen.getByTestId("grid-announcer")).toHaveTextContent(/7 rows tall/);
    fireEvent.keyDown(handle, { key: "Delete" });
    expect(panel("top-merchants")).not.toBeInTheDocument();
  });

  it("drags a panel by pointer, snapping to the grid", async () => {
    mockApi();
    await openEditor();
    const handle = screen.getByTestId("panel-handle-trend");
    // jsdom has no layout: the grid assumes 1200px, so one column pitch is ~101px.
    fireEvent.pointerDown(handle, { button: 0, clientX: 100, clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientX: 100 + 101 * 6 + 20, clientY: 100, pointerId: 1 });
    expect(screen.getByTestId("drop-ghost")).toBeInTheDocument();
    fireEvent.pointerUp(handle, { clientX: 100 + 101 * 6 + 20, clientY: 100, pointerId: 1 });
    expect(screen.queryByTestId("drop-ghost")).not.toBeInTheDocument();
    expect(screen.getByTestId("grid-announcer")).toHaveTextContent(/Trend: column 7/);
  });

  it("resizes a panel from its corner handle, clamped to the type's limits", async () => {
    mockApi();
    await openEditor();
    const corner = screen.getByTestId("resize-handle-top-merchants");
    fireEvent.pointerDown(corner, { button: 0, clientX: 500, clientY: 500, pointerId: 1 });
    fireEvent.pointerMove(corner, { clientX: 500 + 205, clientY: 500, pointerId: 1 });
    fireEvent.pointerUp(corner, { clientX: 500 + 205, clientY: 500, pointerId: 1 });
    expect(screen.getByTestId("grid-announcer")).toHaveTextContent(/8 columns wide/);
    fireEvent.pointerDown(corner, { button: 0, clientX: 500, clientY: 500, pointerId: 1 });
    fireEvent.pointerMove(corner, { clientX: 500 + 5000, clientY: 500, pointerId: 1 });
    fireEvent.pointerUp(corner, { clientX: 5500, clientY: 500, pointerId: 1 });
    expect(screen.getByTestId("grid-announcer")).toHaveTextContent(/12 columns wide/);
  });

  it("is single-column and not editable on a narrow container", async () => {
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 500 });
    try {
      mockApi();
      render(<DashboardScreen />, { wrapper });
      await screen.findByTestId("trend-line");
      expect(screen.getByTestId("dashboard-grid")).toHaveAttribute("data-mode", "stacked");
      expect(screen.queryByRole("button", { name: "Edit layout" })).not.toBeInTheDocument();
    } finally {
      if (original) Object.defineProperty(HTMLElement.prototype, "clientWidth", original);
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth;
    }
  });

  it("keeps editing and reports an error when saving fails", async () => {
    mockApi();
    put.mockResolvedValue({ data: undefined, error: { detail: "nope" } });
    await openEditor();
    await userEvent.click(screen.getByRole("button", { name: "Hide Trend" }));
    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(await screen.findByText("Couldn't save the layout")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Done" })).toBeInTheDocument();
  });

  describe("custom panels", () => {
    const customItem = (id: string, config: unknown, y = 20) => ({ id, type: "custom", x: 0, y, w: 6, h: 6, config });
    const CONFIG = { v: 1, title: "Dining share", expr: "sum(spend where category = restaurant) / sum(spend) * 100", viz: "stat", options: {} };
    const withCustom = (...items: unknown[]) => {
      const saved = serializeLayout(defaultLayout());
      saved.items.push(...(items as never[]));
      return saved;
    };
    beforeEach(() => {
      postQuery.mockResolvedValue({
        data: { group_by: [], unit: "percent", currency: "USD", truncated: false, rows: [{ keys: [], labels: [], value: 19.4 }] },
        error: undefined,
      });
    });

    it("renders a saved custom panel, and bad ones as error cards without breaking the page", async () => {
      mockApi(withCustom(customItem("custom-a", CONFIG), customItem("custom-b", { v: 1, title: "Oops", expr: "sum(", viz: "stat" }, 26)));
      render(<DashboardScreen />, { wrapper });
      expect(await screen.findByTestId("custom-stat")).toHaveTextContent("19.4%");
      expect(screen.getByText("Dining share")).toBeInTheDocument();
      expect(screen.getByRole("alert")).toHaveTextContent(/doesn't parse/);
      expect(panel("trend")).toBeInTheDocument();
    });

    it("adds a template from the menu and saves it on Done", async () => {
      mockApi();
      await openEditor();
      await userEvent.click(screen.getByRole("button", { name: "Add panel" }));
      await userEvent.click(within(screen.getByRole("list", { name: "Custom panels" })).getByRole("button", { name: /Weekly spend/ }));
      expect(screen.getByTestId(/^panel-handle-custom-/)).toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Done" }));
      await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
      const layout = (put.mock.calls[0]![1] as { body: { layout: Layout } }).body.layout;
      const added = layout.items.find((i) => i.type === "custom")!;
      expect(added.config).toMatchObject({ v: 1, title: "Weekly spend", expr: "sum(spend) by week", viz: "bar" });
    });

    it("creates a panel from the editor dialog", async () => {
      mockApi();
      await openEditor();
      await userEvent.click(screen.getByRole("button", { name: "Add panel" }));
      await userEvent.click(screen.getByRole("button", { name: "Custom panel…" }));
      await userEvent.type(screen.getByRole("combobox", { name: "Query" }), "count(txns)");
      await userEvent.keyboard("{Escape}");
      await userEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Add panel" }));
      await waitFor(() => expect(document.querySelector('[data-panel-id^="custom-"]')).toBeInTheDocument());
    });

    it("edits and duplicates an existing custom panel", async () => {
      mockApi(withCustom(customItem("custom-a", CONFIG)));
      await openEditor();
      await userEvent.click(screen.getByRole("button", { name: "Duplicate Dining share" }));
      expect(screen.getAllByRole("button", { name: /^Edit Dining share/ })).toHaveLength(2);
      expect(screen.getByRole("button", { name: "Edit Dining share (copy)" })).toBeInTheDocument();

      await userEvent.click(screen.getByRole("button", { name: "Edit Dining share" }));
      const title = screen.getByLabelText("Title");
      await userEvent.clear(title);
      await userEvent.type(title, "Eating out");
      await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
      expect(screen.getByRole("button", { name: "Edit Eating out" })).toBeInTheDocument();
      expect(put).not.toHaveBeenCalled(); // nothing is stored until Done
    });
  });
});
