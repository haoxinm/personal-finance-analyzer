import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { apiClient } from "@/api/client";

import { BLANK_CONFIG, TEMPLATES, parseCustomConfig, panelTitle } from "./config";
import { CustomPanelEditor } from "./editor-dialog";
import { formatValue } from "./format";
import type { Vocabulary } from "./lang";
import { CustomPanel } from "./panel";
import { pivot } from "./shape";

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal("ResizeObserver", ResizeObserverStub);

vi.mock("@/api/client", async () => {
  const actual = await vi.importActual<typeof import("@/api/client")>("@/api/client");
  return { ...actual, apiClient: { POST: vi.fn() } };
});
const post = apiClient.POST as unknown as ReturnType<typeof vi.fn>;

const vocab: Vocabulary = { categories: [{ key: "restaurant", name: "Restaurant" }], users: ["Alex"] };
const scope = { currency: "USD", dateFrom: "2026-11-01", dateTo: "2026-11-30" };

function wrap(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

const statResult = (value: number | null, unit = "money") => ({
  data: { group_by: [], unit, currency: "USD", truncated: false, rows: [{ keys: [], labels: [], value }] },
  error: undefined,
});

beforeEach(() => post.mockReset());

describe("config", () => {
  it("round-trips a template and falls back for odd options", () => {
    const t = TEMPLATES[0]!.config;
    const parsed = parseCustomConfig({ ...t, options: { pinnedDays: 13, baseline: "nope", compare: "yes" } });
    expect(parsed).toMatchObject({ ok: true, config: { options: { pinnedDays: null, baseline: "previous", compare: false } } });
  });
  it("explains why a config is unusable", () => {
    expect(parseCustomConfig(undefined)).toMatchObject({ ok: false });
    expect(parseCustomConfig({ v: 9, expr: "x", viz: "bar" })).toMatchObject({ ok: false, reason: "This panel was saved by a newer version of the app." });
    expect(parseCustomConfig({ v: 1, expr: "sum(spend)", viz: "hologram" })).toMatchObject({ ok: false });
    expect(parseCustomConfig({ v: 1, expr: "", viz: "stat" })).toMatchObject({ ok: false });
  });
  it("every template parses and has a unique id", async () => {
    const { parseQuery } = await import("./lang");
    for (const t of TEMPLATES) expect(parseQuery(t.config.expr).ok).toBe(true);
    expect(new Set(TEMPLATES.map((t) => t.id)).size).toBe(TEMPLATES.length);
    expect(panelTitle({ title: "  ", expr: "sum(spend)" })).toBe("sum(spend)");
  });
});

describe("format and pivot", () => {
  it("formats by unit", () => {
    expect(formatValue("money", 12345, "USD")).toBe("$123.45");
    expect(formatValue("money", 12345, "USD", true)).toBe("$123");
    expect(formatValue("percent", 19.44, "USD")).toBe("19.4%");
    expect(formatValue("count", 1234, "USD")).toBe("1,234");
    expect(formatValue("money", null, "USD")).toBe("—");
  });
  it("pivots two groups into series ranked by total, Other last", () => {
    const rows = [
      ["2026-01", "a", 1],
      ["2026-01", "__other__", 50],
      ["2026-01", "b", 5],
      ["2026-02", "b", 7],
    ] as const;
    const p = pivot({
      group_by: ["month", "category"],
      unit: "money",
      currency: "USD",
      truncated: false,
      rows: rows.map(([m, c, v]) => ({ keys: [m, c], labels: [m, c], value: v })),
    });
    expect(p.series.map((s) => s.key)).toEqual(["b", "a", "__other__"]);
    expect(p.data).toEqual([
      { x: "2026-01", b: 5, a: 1, __other__: 50 },
      { x: "2026-02", b: 7, a: null, __other__: null },
    ]);
  });
});

describe("CustomPanel", () => {
  it("shows the number for a stat query and sends the dashboard scope", async () => {
    post.mockResolvedValue(statResult(123456));
    wrap(<CustomPanel config={{ v: 1, title: "Total", expr: "sum(spend)", viz: "stat", options: {} }} scope={scope} vocab={vocab} />);
    expect(await screen.findByTestId("custom-stat")).toHaveTextContent("$1,234.56");
    const body = (post.mock.calls[0]![1] as { body: { scope: Record<string, unknown>; query: { expr: unknown } } }).body;
    expect(body.scope).toMatchObject({ currency: "USD", date_from: "2026-11-01", date_to: "2026-11-30" });
    expect(body.query.expr).toMatchObject({ type: "agg", fn: "sum", metric: "spend" });
  });

  it("pins a relative range instead of the dashboard's", async () => {
    post.mockResolvedValue(statResult(1));
    wrap(<CustomPanel config={{ v: 1, title: "T", expr: "sum(spend)", viz: "stat", options: { pinnedDays: 30 } }} scope={scope} today="2026-11-29" />);
    await screen.findByTestId("custom-stat");
    const body = (post.mock.calls[0]![1] as { body: { scope: Record<string, unknown> } }).body;
    expect(body.scope).toMatchObject({ date_from: "2026-10-31", date_to: "2026-11-29" });
    expect(screen.getByText("Last 30 days")).toBeInTheDocument();
  });

  it("compares a stat with the previous period", async () => {
    post.mockImplementation((...args: unknown[]) => {
      const init = args[1] as { body: { scope: { date_from: string } } } | undefined;
      return Promise.resolve(statResult(init?.body.scope.date_from === "2026-11-01" ? 12000 : 10000));
    });
    wrap(
      <CustomPanel
        config={{ v: 1, title: "T", expr: "sum(spend)", viz: "stat", options: { compare: true } }}
        scope={scope}
        today="2026-11-29"
      />,
    );
    expect(await screen.findByTestId("custom-stat-delta")).toHaveTextContent("+$20.00");
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("renders a bar chart for a grouped query", async () => {
    post.mockResolvedValue({
      data: {
        group_by: ["category"],
        unit: "money",
        currency: "USD",
        truncated: false,
        rows: [{ keys: ["restaurant"], labels: ["Restaurant"], value: 500 }],
      },
      error: undefined,
    });
    wrap(<CustomPanel config={{ v: 1, title: "T", expr: "sum(spend) by category", viz: "bar", options: {} }} scope={scope} vocab={vocab} />);
    expect(await screen.findByTestId("custom-chart")).toBeInTheDocument();
  });

  it("shows an error card, never throwing, for a bad config, a parse error and a server error", async () => {
    const { unmount } = wrap(<CustomPanel config={{ title: "Broken" }} scope={scope} />);
    expect(screen.getByRole("alert")).toHaveTextContent(/can't be shown/);
    expect(screen.getByText("Broken")).toBeInTheDocument();
    unmount();

    const second = wrap(<CustomPanel config={{ v: 1, title: "P", expr: "sum(spnd)", viz: "stat", options: {} }} scope={scope} />);
    expect(screen.getByRole("alert")).toHaveTextContent(/Unknown metric "spnd"/);
    expect(post).not.toHaveBeenCalled();
    second.unmount();

    post.mockResolvedValue({ data: undefined, error: { detail: 'unknown category "nope".' } });
    wrap(<CustomPanel config={{ v: 1, title: "S", expr: "sum(spend where category = nope)", viz: "stat", options: {} }} scope={scope} />);
    expect(await screen.findByRole("alert")).toHaveTextContent('unknown category "nope".');
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("shows an empty state when nothing matches", async () => {
    post.mockResolvedValue({ data: { group_by: ["merchant"], unit: "money", currency: "USD", truncated: false, rows: [] }, error: undefined });
    wrap(<CustomPanel config={{ v: 1, title: "E", expr: "sum(spend) by merchant", viz: "toplist", options: {} }} scope={scope} />);
    expect(await screen.findByText("Nothing to show")).toBeInTheDocument();
  });
});

describe("CustomPanelEditor", () => {
  function setup(initial = BLANK_CONFIG, mode: "add" | "edit" = "add") {
    post.mockResolvedValue(statResult(5000));
    const onSave = vi.fn();
    const onCancel = vi.fn();
    wrap(<CustomPanelEditor initial={initial} mode={mode} scope={scope} vocab={vocab} onSave={onSave} onCancel={onCancel} />);
    return { onSave, onCancel, query: screen.getByRole("combobox", { name: "Query" }) };
  }

  it("blocks saving an empty or invalid query and points at the error", async () => {
    const { query } = setup();
    expect(screen.getByRole("button", { name: "Add panel" })).toBeDisabled();
    await userEvent.type(query, "sum(spend) by categry");
    const error = await screen.findByTestId("query-error");
    expect(error).toHaveTextContent("Character 15");
    expect(error).toHaveTextContent(/Did you mean "category"/);
    expect(screen.getByRole("button", { name: "Add panel" })).toBeDisabled();
  });

  it("autocompletes a category after 'category =' and saves a versioned config", async () => {
    const { query, onSave } = setup();
    await userEvent.type(query, "sum(spend) where category = res");
    const option = await screen.findByRole("option", { name: /restaurant/ });
    await userEvent.click(option);
    expect(query).toHaveValue("sum(spend) where category = restaurant ");
    // Accepting a suggestion hands focus back to the query on the next frame.
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await userEvent.type(screen.getByLabelText("Title"), "Dining total");
    await userEvent.click(screen.getByRole("button", { name: "Add panel" }));
    expect(onSave).toHaveBeenCalledWith({
      v: 1,
      title: "Dining total",
      expr: "sum(spend) where category = restaurant",
      viz: "stat",
      options: { pinnedDays: null, compare: false, baseline: "previous" },
    });
  });

  it("picks a default visualization from the shape and lets the user override it", async () => {
    const { query, onSave } = setup();
    await userEvent.type(query, "sum(spend) by month");
    await userEvent.keyboard("{Escape}");
    expect(await screen.findByRole("radio", { name: "Lines" })).toHaveAttribute("aria-checked", "true");
    await userEvent.click(screen.getByRole("radio", { name: "Bars" }));
    await userEvent.click(screen.getByRole("button", { name: "Add panel" }));
    expect(onSave.mock.calls[0]![0]).toMatchObject({ viz: "bar", expr: "sum(spend) by month" });
  });

  it("warns about an unknown category but still allows saving", async () => {
    const { query } = setup();
    await userEvent.type(query, "sum(spend where category = restarant)");
    expect(await screen.findByTestId("query-warning")).toHaveTextContent(/"restaurant"/);
    expect(screen.getByRole("button", { name: "Add panel" })).toBeEnabled();
  });

  it("runs a live preview of a valid query", async () => {
    const { query } = setup();
    await userEvent.type(query, "sum(spend)");
    await waitFor(() => expect(screen.getByTestId("editor-preview")).toHaveTextContent("$50.00"));
  });

  it("edits an existing panel, offers compare for numbers, and Cancel discards", async () => {
    const { onSave, onCancel } = setup({ ...TEMPLATES[0]!.config }, "edit");
    expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled();
    expect(screen.getByLabelText("Title")).toHaveValue("Restaurant share of spend");
    expect(screen.getByRole("checkbox", { name: /Compare/ })).toBeChecked();
    await userEvent.selectOptions(screen.getByLabelText("Date range"), "90");
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(onSave.mock.calls[0]![0]).toMatchObject({ options: { pinnedDays: 90, compare: true } });
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalled();
  });

  it("fills the query from an example", async () => {
    const { query } = setup();
    await userEvent.click(screen.getByRole("button", { name: "Most visited merchants" }));
    expect(query).toHaveValue("count(txns) by merchant top 10");
  });
});

describe("CustomPanel in By user mode", () => {
  const users = [
    { id: 1, name: "Alex" },
    { id: 2, name: "Sam" },
  ];
  const userRows = (rows: { keys: string[]; labels: string[]; value: number }[], group_by: string[]) => ({
    data: { group_by, unit: "money", currency: "USD", truncated: false, rows },
    error: undefined,
  });
  const bodyOf = (call: number) => (post.mock.calls[call] as [string, { body: { query: { group_by: string[] } } }])[1].body;

  it("evaluates a plain number with an implicit `by user` group and lists each user", async () => {
    post.mockResolvedValue(userRows([{ keys: ["1"], labels: ["Alex"], value: 12300 }], ["user"]));
    wrap(
      <CustomPanel
        config={{ v: 1, title: "Total", expr: "sum(spend)", viz: "stat", options: {} }}
        scope={scope}
        splitUsers={users}
      />,
    );
    const list = await screen.findByTestId("custom-stat-by-user");
    expect(bodyOf(0).query.group_by).toEqual(["user"]);
    expect(list).toHaveTextContent("Alex");
    expect(list).toHaveTextContent("$123.00");
    // Sam has no rows: zero, not missing.
    expect(list).toHaveTextContent("Sam");
    expect(list).toHaveTextContent("$0.00");
  });

  it("ranks a top query within each user and draws one ranked list per user", async () => {
    post.mockResolvedValue(
      userRows(
        [
          { keys: ["restaurant", "1"], labels: ["Restaurant", "Alex"], value: 500 },
          { keys: ["__other__", "1"], labels: ["Other", "Alex"], value: 900 },
          { keys: ["grocery", "2"], labels: ["Grocery", "Sam"], value: 300 },
        ],
        ["category", "user"],
      ),
    );
    wrap(
      <CustomPanel
        config={{ v: 1, title: "Top", expr: "sum(spend) by category top 3 rollup", viz: "bar", options: {} }}
        scope={scope}
        vocab={vocab}
        splitUsers={users}
      />,
    );
    const lists = await screen.findByTestId("custom-toplist-by-user");
    expect(screen.queryByTestId("custom-split-note")).toBeNull();
    const body = bodyOf(0).query as unknown as { group_by: string[]; top: number; rollup: boolean; partition_by: string };
    expect(body).toMatchObject({ group_by: ["category", "user"], top: 3, rollup: true, partition_by: "user" });
    expect(lists).toHaveTextContent("Alex");
    expect(lists).toHaveTextContent("Grocery");
  });

  it("partitions a single non-time group without top per user, so no user's rows are cut by the shared limit", async () => {
    post.mockResolvedValue(
      userRows(
        [
          { keys: ["acme", "1"], labels: ["Acme", "Alex"], value: 500 },
          { keys: ["bodega", "2"], labels: ["Bodega", "Sam"], value: 300 },
        ],
        ["merchant", "user"],
      ),
    );
    wrap(
      <CustomPanel
        config={{ v: 1, title: "Merchants", expr: "sum(spend) by merchant", viz: "bar", options: {} }}
        scope={scope}
        splitUsers={users}
      />,
    );
    const lists = await screen.findByTestId("custom-toplist-by-user");
    const body = bodyOf(0).query as unknown as { group_by: string[]; top?: number; partition_by?: string };
    expect(body).toMatchObject({ group_by: ["merchant", "user"], partition_by: "user" });
    expect(body.top ?? null).toBeNull();
    expect(lists).toHaveTextContent("Acme");
    expect(lists).toHaveTextContent("Bodega");
  });

  it("keeps the query as is, and says so, when it already groups by two things", async () => {
    post.mockResolvedValue(
      userRows([{ keys: ["restaurant"], labels: ["Restaurant"], value: 500 }], ["category"]),
    );
    wrap(
      <CustomPanel
        config={{ v: 1, title: "Top", expr: "sum(spend) by month, category top 3", viz: "bar", options: {} }}
        scope={scope}
        vocab={vocab}
        splitUsers={users}
      />,
    );
    expect(await screen.findByTestId("custom-split-note")).toHaveTextContent(/shown combined/i);
    expect(bodyOf(0).query.group_by).toEqual(["month", "category"]);
  });

  it("does not touch the query without splitUsers (Combined mode)", async () => {
    post.mockResolvedValue(statResult(100));
    wrap(<CustomPanel config={{ v: 1, title: "T", expr: "sum(spend)", viz: "stat", options: {} }} scope={scope} />);
    await screen.findByTestId("custom-stat");
    expect(bodyOf(0).query.group_by).toEqual([]);
    expect(screen.queryByTestId("custom-split-note")).not.toBeInTheDocument();
  });
});
