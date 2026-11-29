import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { apiClient } from "@/api/client";

import { MonthOverMonth, UserDeltaTable } from "./month-over-month";

vi.mock("@/api/client", async () => {
  const actual = await vi.importActual<typeof import("@/api/client")>("@/api/client");
  return { ...actual, apiClient: { GET: vi.fn() } };
});

type Query = { date_from: string; date_to: string };

/** Answers each range's total from a `{ "from..to": minor }` table; anything else is empty. */
function mockTotals(table: Record<string, number>) {
  (apiClient.GET as ReturnType<typeof vi.fn>).mockImplementation(
    (_path: string, init: { params: { query: Query } }) => {
      const { date_from, date_to } = init.params.query;
      const total = table[`${date_from}..${date_to}`];
      const data =
        total === undefined
          ? []
          : [{ period: "all", currency: "USD", total_minor: total, txn_count: 1, avg_minor: total }];
      return Promise.resolve({ data, error: undefined });
    },
  );
}

function renderPanel(props: Partial<React.ComponentProps<typeof MonthOverMonth>> = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MonthOverMonth
        filters={{ currency: "USD" }}
        dateFrom="2026-11-22"
        dateTo="2026-11-28"
        currency="USD"
        today="2026-11-29"
        {...props}
      />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  window.localStorage.clear();
  vi.clearAllMocks();
});

describe("MonthOverMonth", () => {
  it("states the exact ranges and reads a decrease as good news throughout", async () => {
    mockTotals({ "2026-11-22..2026-11-28": 5195, "2026-11-15..2026-11-21": 15000 });
    renderPanel();

    expect(screen.getByTestId("comparison-subtitle")).toHaveTextContent("Nov 22–28 vs Nov 15–21");
    expect(await screen.findByText("▼")).toBeInTheDocument();
    expect(screen.getByText(/^-\$98\.05$/)).toBeInTheDocument();
    expect(screen.getByText(/\(-65\.4%\)/)).toBeInTheDocument();
    expect(screen.getByText("▼").className).toContain("text-inflow");
  });

  it("reads an increase as bad news throughout", async () => {
    mockTotals({ "2026-11-22..2026-11-28": 15000, "2026-11-15..2026-11-21": 5195 });
    renderPanel();

    expect(await screen.findByText("▲")).toBeInTheDocument();
    expect(screen.getByText(/^\$98\.05$/)).toBeInTheDocument();
    expect(screen.getByText(/\(188\.7%\)/)).toBeInTheDocument();
    expect(screen.getByText("▲").className).toContain("text-outflow");
  });

  it("compares month to date with the same days of last month and says so", async () => {
    mockTotals({ "2026-11-01..2026-11-29": 2000, "2026-10-01..2026-10-29": 1000 });
    renderPanel({ dateFrom: "2026-11-01", dateTo: "2026-11-29" });

    expect(screen.getByTestId("comparison-subtitle")).toHaveTextContent(
      "Nov 1–29 vs Oct 1–29 (month to date vs the same days of the previous month)",
    );
    expect(await screen.findByText("▲")).toBeInTheDocument();
  });

  it("switches to the same period last year and remembers the choice", async () => {
    mockTotals({ "2026-11-22..2026-11-28": 3000, "2025-11-22..2025-11-28": 1000 });
    const { unmount } = renderPanel();
    await userEvent.selectOptions(screen.getByLabelText("Compare with"), "last-year");

    await waitFor(() =>
      expect(screen.getByTestId("comparison-subtitle")).toHaveTextContent(
        "Nov 22–28 vs Nov 22–28, 2025 (same period last year)",
      ),
    );
    expect(await screen.findByText("▲")).toBeInTheDocument();
    unmount();

    renderPanel();
    expect(screen.getByLabelText("Compare with")).toHaveValue("last-year");
  });

  it("shows an empty state when neither period has spending", async () => {
    mockTotals({});
    renderPanel();
    expect(await screen.findByText("No spending in either period")).toBeInTheDocument();
  });
});

describe("UserDeltaTable on a narrow box", () => {
  const user = (id: number, name: string) => ({ id, name });
  const row = (id: number, name: string, cur: number, prev: number) => ({
    user: user(id, name),
    currentMinor: cur,
    previousMinor: prev,
    deltaMinor: cur - prev,
    deltaPct: prev === 0 ? null : (cur - prev) / prev,
  });
  const data = {
    rows: [row(1, "Alex", 140000, 150000), row(2, "Sam", 61000, 0)],
    total: { user: null, currentMinor: 201000, previousMinor: 150000, deltaMinor: 51000, deltaPct: 0.34 },
  };

  it("stacks into one card per user with the change visible, no table to scroll", () => {
    render(<UserDeltaTable data={data} currency="USD" totalLabel="Total" compact />);
    const box = screen.getByTestId("month-over-month-by-user");
    expect(box).toHaveAttribute("data-layout", "cards");
    expect(screen.queryByRole("table")).toBeNull();
    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveTextContent("Alex");
    expect(items[0]).toHaveTextContent("-$100.00");
    expect(items[0]).toHaveTextContent("-6.7%");
    expect(items[0]).toHaveTextContent("This period $1,400.00");
    expect(items[0]).toHaveTextContent("Previous $1,500.00");
    expect(items[1]).toHaveTextContent("no prior");
    expect(items[2]).toHaveTextContent("Total");
  });

  it("keeps the four-column table when there is room", () => {
    render(<UserDeltaTable data={data} currency="USD" totalLabel="Total" compact={false} />);
    expect(screen.getByTestId("month-over-month-by-user")).toHaveAttribute("data-layout", "table");
    expect(screen.getByRole("columnheader", { name: "Change" })).toBeInTheDocument();
  });
});
