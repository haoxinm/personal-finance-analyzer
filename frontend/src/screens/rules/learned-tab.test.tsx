import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { components } from "@/api/client";
import { Toaster } from "@/components/ui/toaster";

import { LearnedTab } from "./learned-tab";
import { setMockHandlers, TestProviders } from "./test-utils";

vi.mock("@/api/client", async () => {
  const { dynamicMockFetch } = await import("./test-utils");
  vi.stubGlobal("fetch", dynamicMockFetch);
  return vi.importActual("@/api/client");
});

type Learned = components["schemas"]["LearnedMerchant"];

const TAXONOMY = [
  {
    key: "food",
    name: "Food",
    subcategories: [{ id: 1, key: "coffee_shops", name: "Coffee shops", pending: false }],
  },
];

const SETTINGS = {
  llm: { marker: "keep-me" },
  privacy: {},
  ingest: {},
  server: {},
  classify: { learn_from_corrections: true, learn_min_support: 2, learn_token_fallback: false },
};

const ROW: Learned = {
  merchant_key: "blue bottle",
  merchant_name: "Blue Bottle",
  category_key: "food",
  subcategory_key: "coffee_shops",
  votes: 3,
  transactions: 5,
  total_votes: 3,
  share: 0.86,
  confidence: 0.9,
  last_seen: "2026-11-01T00:00:00Z",
  active: true,
};

function render_() {
  return render(
    <TestProviders>
      <LearnedTab />
      <Toaster />
    </TestProviders>,
  );
}

describe("LearnedTab", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setMockHandlers({
      "GET /taxonomy": () => TAXONOMY,
      "GET /settings": () => SETTINGS,
      "GET /learned": () => [ROW],
    });
  });

  it("shows evidence and resolved category labels", async () => {
    render_();
    const row = await screen.findByTestId("learned-row");
    expect(within(row).getByText("Blue Bottle")).toBeInTheDocument();
    expect(within(row).getByText(/3 days · 5 transactions · 86%/)).toBeInTheDocument();
    await waitFor(() => expect(within(row).getByText("Food")).toBeInTheDocument());
    expect(within(row).getByText(/Coffee shops/)).toBeInTheDocument();
  });

  it("shows the explanatory empty state", async () => {
    setMockHandlers({
      "GET /taxonomy": () => TAXONOMY,
      "GET /settings": () => SETTINGS,
      "GET /learned": () => [],
    });
    render_();
    expect(await screen.findByText(/explicit rules always win/)).toBeInTheDocument();
  });

  it("requests pending mappings when toggled and mutes inactive rows", async () => {
    const queries: string[] = [];
    setMockHandlers({
      "GET /taxonomy": () => TAXONOMY,
      "GET /settings": () => SETTINGS,
      "GET /learned": (req) => {
        queries.push(new URL(req.url).search);
        return queries.length > 1 ? [{ ...ROW, active: false }] : [];
      },
    });
    render_();
    await screen.findByText("Nothing learned yet");
    await userEvent.click(screen.getByLabelText("Show pending"));
    const row = await screen.findByTestId("learned-row");
    expect(row).toHaveClass("opacity-60");
    expect(queries.some((q) => q.includes("include_pending=true"))).toBe(true);
  });

  it("forgets after confirmation only", async () => {
    const deleted: string[] = [];
    setMockHandlers({
      "GET /taxonomy": () => TAXONOMY,
      "GET /settings": () => SETTINGS,
      "GET /learned": () => [ROW],
      "DELETE /learned/": (req) => {
        deleted.push(new URL(req.url).pathname);
        return undefined;
      },
    });
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    render_();
    const button = await screen.findByRole("button", { name: "Forget Blue Bottle" });
    await userEvent.click(button);
    expect(deleted).toHaveLength(0);
    await userEvent.click(button);
    await waitFor(() => expect(deleted).toEqual(["/api/learned/blue%20bottle"]));
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it("makes a rule and offers to apply it to existing rows", async () => {
    setMockHandlers({
      "GET /taxonomy": () => TAXONOMY,
      "GET /settings": () => SETTINGS,
      "GET /learned": () => [ROW],
      "POST /learned/": () => ({
        rule: {
          id: 9,
          pattern: "blue bottle",
          category_key: "food",
          subcategory_key: "coffee_shops",
          kind: null,
          source: "user",
          match_type: "exact",
          priority: 50,
          existing_matches: 4,
        },
      }),
    });
    render_();
    await userEvent.click(await screen.findByRole("button", { name: "Make a rule for Blue Bottle" }));
    const offer = await screen.findByTestId("apply-offer");
    expect(offer).toHaveTextContent("4 transactions");
    expect(within(offer).getByRole("button", { name: "Apply to 4 existing" })).toBeInTheDocument();
  });

  it("saves classify settings while preserving other sections", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    setMockHandlers({
      "GET /taxonomy": () => TAXONOMY,
      "GET /settings": () => SETTINGS,
      "GET /learned": () => [],
      "PUT /settings": async (req) => {
        const body = (await req.json()) as Record<string, unknown>;
        bodies.push(body);
        return body;
      },
    });
    render_();
    await userEvent.click(await screen.findByLabelText("Guess from similar merchants"));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({
      llm: { marker: "keep-me" },
      classify: { learn_from_corrections: true, learn_min_support: 2, learn_token_fallback: true },
    });

    const input = screen.getByLabelText("Minimum days of corrections");
    await userEvent.clear(input);
    await userEvent.type(input, "3");
    await userEvent.tab();
    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies[1]).toMatchObject({ classify: { learn_min_support: 3 } });
  });

  it("sends the min-support PUT once when Enter is followed by blur", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    setMockHandlers({
      "GET /taxonomy": () => TAXONOMY,
      "GET /settings": () => SETTINGS,
      "GET /learned": () => [],
      "PUT /settings": async (req) => {
        const body = (await req.json()) as Record<string, unknown>;
        bodies.push(body);
        return body;
      },
    });
    render_();
    const input = await screen.findByLabelText("Minimum days of corrections");
    await userEvent.clear(input);
    await userEvent.type(input, "4{Enter}");
    await userEvent.tab();
    await new Promise((r) => setTimeout(r, 50));
    expect(bodies).toHaveLength(1);
  });
});
