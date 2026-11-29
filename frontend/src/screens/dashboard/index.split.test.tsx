import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as React from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { apiClient } from "@/api/client";
import { ToastContextProvider } from "@/components/ui/toast-provider";
import { WithUserSwitcher } from "@/test/with-user-switcher";

import DashboardScreen from "./index";

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal("ResizeObserver", ResizeObserverStub);

vi.mock("@/api/client", async () => {
  const actual = await vi.importActual<typeof import("@/api/client")>("@/api/client");
  return { ...actual, apiClient: { GET: vi.fn() } };
});

const MODE_KEY = "pfa:overview:mode";
const USERS_KEY = "pfa:overview:split-users";

beforeEach(() => window.localStorage.clear());
afterEach(() => vi.restoreAllMocks());

function wrapper({ children }: { children: React.ReactNode }) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/spending"]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <ToastContextProvider>
          <WithUserSwitcher>{children}</WithUserSwitcher>
        </ToastContextProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

const TWO = [
  { id: 1, name: "Alex", is_default: true },
  { id: 2, name: "Sam", is_default: false },
];
const ROW = { currency: "USD", txn_count: 1, avg_minor: 1 };

function mockApi(users: unknown = TWO) {
  (apiClient.GET as ReturnType<typeof vi.fn>).mockImplementation((path: string) => {
    const data: Record<string, unknown> = {
      "/users": users,
      "/accounts": [],
      "/analytics/summary": [
        { ...ROW, period: "2025-01", category: "food", user: 1, total_minor: 1000 },
        { ...ROW, period: "2025-01", category: "fuel", user: 2, total_minor: 2000 },
      ],
      "/analytics/timeseries": [
        { ...ROW, period: "2025-01", user: 1, total_minor: 1000 },
        { ...ROW, period: "2025-01", user: 2, total_minor: 2000 },
      ],
      "/analytics/top-merchants": [
        { merchant: "shell", display_name: "Shell", user: 2, total_minor: 900, txn_count: 2 },
        { merchant: "costco", display_name: "Costco", user: 1, total_minor: 700, txn_count: 1 },
      ],
    };
    return Promise.resolve({ data: data[path] ?? [], error: undefined });
  });
}

function queriesFor(path: string): { user_ids?: number[]; group_by?: string[]; by_user?: boolean }[] {
  return (apiClient.GET as ReturnType<typeof vi.fn>).mock.calls
    .filter(([p]) => p === path)
    .map(([, init]) => (init as { params: { query: never } }).params.query);
}

describe("Overview By user mode", () => {
  it("offers Combined | By user for two users, defaulting to Combined with unchanged queries", async () => {
    mockApi();
    render(<DashboardScreen />, { wrapper });
    const group = await screen.findByRole("radiogroup", { name: "Overview view" });
    expect(within(group).getByRole("radio", { name: "Combined" })).toHaveAttribute("aria-checked", "true");
    await screen.findByTestId("trend-line");
    expect(screen.queryByRole("group", { name: "Users to include" })).not.toBeInTheDocument();
    for (const q of queriesFor("/analytics/timeseries")) expect(q.group_by).toEqual(["period"]);
    expect(queriesFor("/analytics/top-merchants").every((q) => q.by_user === undefined)).toBe(true);
    expect(screen.getByTestId("user-comparison")).toBeInTheDocument();
  });

  it("is not offered with a single user, or once one user is selected", async () => {
    mockApi([{ id: 1, name: "Alex", is_default: true }]);
    const { unmount } = render(<DashboardScreen />, { wrapper });
    await screen.findByTestId("trend-line");
    expect(screen.queryByRole("radiogroup", { name: "Overview view" })).not.toBeInTheDocument();
    unmount();

    mockApi();
    render(<DashboardScreen />, { wrapper });
    await screen.findByRole("radiogroup", { name: "Overview view" });
    await userEvent.click(screen.getByRole("radio", { name: "Sam" }));
    await waitFor(() => expect(screen.queryByRole("radiogroup", { name: "Overview view" })).not.toBeInTheDocument());
  });

  it("By user groups every panel by user in one call, draws per-user panels and remembers the choice", async () => {
    mockApi();
    render(<DashboardScreen />, { wrapper });
    await userEvent.click(await screen.findByRole("radio", { name: "By user" }));

    expect(await screen.findByTestId("trend-by-user-line")).toBeInTheDocument();
    expect(await screen.findByTestId("category-bars-by-user")).toBeInTheDocument();
    expect(await screen.findByTestId("top-merchants-by-user")).toBeInTheDocument();
    expect(await screen.findByTestId("month-over-month-by-user")).toBeInTheDocument();
    // The standalone By user panel is redundant here.
    expect(screen.queryByTestId("user-comparison")).not.toBeInTheDocument();
    expect(queriesFor("/analytics/timeseries").at(-1)!.group_by).toEqual(["period", "user"]);
    expect(queriesFor("/analytics/summary").some((q) => q.group_by?.join() === "period,category,user")).toBe(true);
    expect(queriesFor("/analytics/top-merchants").at(-1)).toMatchObject({ by_user: true, limit: 5 });
    expect(window.localStorage.getItem(MODE_KEY)).toBe("by-user");
    // The total row of the comparison names who is in it.
    expect(within(screen.getByTestId("month-over-month-by-user")).getByText("Total")).toBeInTheDocument();
  });

  it("restores By user from storage and can switch back", async () => {
    window.localStorage.setItem(MODE_KEY, "by-user");
    mockApi();
    render(<DashboardScreen />, { wrapper });
    expect(await screen.findByTestId("trend-by-user-line")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("radio", { name: "Combined" }));
    expect(await screen.findByTestId("trend-line")).toBeInTheDocument();
    expect(screen.queryByTestId("trend-by-user-line")).not.toBeInTheDocument();
  });

  it("lets users be switched off, keeps at least one, and applies the selection to every query", async () => {
    window.localStorage.setItem(MODE_KEY, "by-user");
    mockApi();
    render(<DashboardScreen />, { wrapper });
    const picker = await screen.findByRole("group", { name: "Users to include" });
    const alex = within(picker).getByRole("button", { name: /Alex/ });
    const sam = within(picker).getByRole("button", { name: /Sam/ });
    expect(alex).toHaveAttribute("aria-pressed", "true");
    expect(sam).toHaveAttribute("aria-pressed", "true");

    await userEvent.click(sam);
    expect(sam).toHaveAttribute("aria-pressed", "false");
    await waitFor(() => expect(queriesFor("/analytics/timeseries").at(-1)!.user_ids).toEqual([1]));
    expect(queriesFor("/analytics/top-merchants").at(-1)!.user_ids).toEqual([1]);
    expect(window.localStorage.getItem(USERS_KEY)).toBe("1");
    // The total row says it only covers the selected users.
    expect(await screen.findByText("Total (selected users)")).toBeInTheDocument();

    // The last user cannot be switched off.
    await userEvent.click(alex);
    expect(alex).toHaveAttribute("aria-pressed", "true");
    expect(alex).toHaveAttribute("aria-disabled", "true");
    expect(window.localStorage.getItem(USERS_KEY)).toBe("1");

    await userEvent.click(sam);
    await waitFor(() => expect(window.localStorage.getItem(USERS_KEY)).toBe("all"));
    await waitFor(() => expect(queriesFor("/analytics/timeseries").at(-1)!.user_ids).toBeUndefined());
  });

  it("restores a stored selection and ignores users that no longer exist", async () => {
    window.localStorage.setItem(MODE_KEY, "by-user");
    window.localStorage.setItem(USERS_KEY, "2,99");
    mockApi();
    render(<DashboardScreen />, { wrapper });
    const picker = await screen.findByRole("group", { name: "Users to include" });
    expect(within(picker).getByRole("button", { name: /Sam/ })).toHaveAttribute("aria-pressed", "true");
    expect(within(picker).getByRole("button", { name: /Alex/ })).toHaveAttribute("aria-pressed", "false");
    await waitFor(() => expect(queriesFor("/analytics/timeseries").at(-1)!.user_ids).toEqual([2]));
  });
});
