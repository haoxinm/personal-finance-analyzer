import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { components } from "@/api/client";

import { IssuerPanel } from "./issuer-panel";
import { type ApiHandler, setMockHandlers, TestProviders } from "./test-utils";

vi.mock("@/api/client", async () => {
  const { dynamicMockFetch } = await import("./test-utils");
  vi.stubGlobal("fetch", dynamicMockFetch);
  return vi.importActual("@/api/client");
});

type Issuer = components["schemas"]["Issuer"];
type IssuerMatchPreviewRow = components["schemas"]["IssuerMatchPreviewRow"];

const ISSUERS: Issuer[] = [
  { id: 1, name: "Bank of America", slug: "bank_of_america", match_terms: ["bank of america", "bankofamerica"], default_spec_id: null },
];

const PREVIEW_MATCHES: IssuerMatchPreviewRow[] = [
  { statement_id: 100, original_name: "BANK OF AMERICA", status: "parsed", period_start: "2026-01-01", period_end: "2026-01-31" },
];

function setUpHandlers(overrides: Partial<Record<string, ApiHandler>> = {}) {
  setMockHandlers({
    "GET /issuers": () => ISSUERS,
    "POST /preview-match": () => PREVIEW_MATCHES,
    ...overrides,
  });
}

describe("IssuerPanel", () => {
  beforeEach(() => {
    setUpHandlers();
  });

  it("lists issuers with their match terms and a live match count", async () => {
    render(<IssuerPanel />, { wrapper: TestProviders });

    expect(await screen.findByText("Bank of America")).toBeInTheDocument();
    expect(screen.getByText("bank of america")).toBeInTheDocument();
    expect(screen.getByText("bankofamerica")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByText(/Matches 1 past statement/)).toBeInTheDocument();
    });
  });

  it("creates a new issuer from name + comma-separated terms", async () => {
    let created: unknown = null;
    setUpHandlers({
      "POST /issuers": async (req) => {
        created = await req.json();
        return { id: 2, name: "Chase", slug: "chase", match_terms: ["chase", "jpmorgan"], default_spec_id: null };
      },
    });
    const user = userEvent.setup();
    render(<IssuerPanel />, { wrapper: TestProviders });
    await screen.findByText("Bank of America");

    await user.type(screen.getByLabelText("New issuer name"), "Chase");
    await user.type(screen.getByLabelText("New issuer match terms"), "chase, jpmorgan");
    await user.click(screen.getByRole("button", { name: "Add issuer" }));

    await waitFor(() => {
      expect(created).toEqual({ name: "Chase", match_terms: ["chase", "jpmorgan"] });
    });
  });

  it("sets an issuer's default extractor to Auto-detect, a template or a layout", async () => {
    const patches: unknown[] = [];
    setUpHandlers({
      "GET /parsers": () => [
        { id: "generic_table", kind: "parser", default_label: "Generic table", display_name: null, is_fallback: true },
        { id: "layout_a_credit", kind: "parser", default_label: "Sectioned credit card", display_name: "Everyday card", is_fallback: false },
      ],
      "GET /layout-specs": () => [
        { id: 7, name: "BoA custom", version: 2, issuer_id: 1, approved: true, source: "user" },
        { id: 8, name: "Other bank", version: 1, issuer_id: 2, approved: true, source: "user" },
      ],
      "PATCH /issuers/1": async (req) => {
        patches.push(await req.json());
        return ISSUERS[0];
      },
    });
    const user = userEvent.setup();
    render(<IssuerPanel />, { wrapper: TestProviders });
    const select = await screen.findByLabelText("Default extractor for Bank of America");
    await waitFor(() => expect(screen.getByRole("option", { name: "Everyday card" })).toBeInTheDocument());
    const values = Array.from((select as HTMLSelectElement).options).map((o) => o.value);
    expect(values).toEqual(["", "parser:auto", "parser:layout_a_credit", "parser:generic_table", "spec:7", "parser:llm"]);

    await user.selectOptions(select, "parser:auto");
    await user.selectOptions(select, "parser:layout_a_credit");
    await user.selectOptions(select, "spec:7");
    await waitFor(() => expect(patches).toHaveLength(3));
    expect(patches).toEqual([
      { default_parser_id: "auto" },
      { default_parser_id: "layout_a_credit" },
      { default_spec_id: 7 },
    ]);
  });

  it("clears the default extractor with an explicit null via \"Not set\"", async () => {
    const patches: unknown[] = [];
    setUpHandlers({
      "GET /issuers": () => [{ ...ISSUERS[0], default_parser_id: "auto" }],
      "PATCH /issuers/1": async (req) => {
        patches.push(await req.json());
        return ISSUERS[0];
      },
    });
    const user = userEvent.setup();
    render(<IssuerPanel />, { wrapper: TestProviders });
    const select = await screen.findByLabelText("Default extractor for Bank of America");
    await user.selectOptions(select, "");
    await waitFor(() => expect(patches).toEqual([{ default_parser_id: null }]));
  });

  it("removes one learned term by PATCHing the remaining learned terms", async () => {
    const patches: unknown[] = [];
    setUpHandlers({
      "GET /issuers": () => [{ ...ISSUERS[0], learned_terms: ["bankofamerica-x", "800-555-0100"] }],
      "PATCH /issuers/1": async (req) => {
        patches.push(await req.json());
        return ISSUERS[0];
      },
    });
    const user = userEvent.setup();
    render(<IssuerPanel />, { wrapper: TestProviders });
    await user.click(await screen.findByRole("button", { name: "Remove learned term bankofamerica-x" }));
    await waitFor(() => expect(patches).toEqual([{ learned_terms: ["800-555-0100"] }]));
  });

  it("labels a remembered layout that is not approved", async () => {
    setUpHandlers({
      "GET /issuers": () => [{ ...ISSUERS[0], default_spec_id: 42 }],
      "GET /layout-specs": () => [],
    });
    render(<IssuerPanel />, { wrapper: TestProviders });
    expect(await screen.findByRole("option", { name: "Layout #42 (not approved)" })).toBeInTheDocument();
  });

  it("shows the issuer's remembered extractor", async () => {
    setUpHandlers({
      "GET /issuers": () => [{ ...ISSUERS[0], default_parser_id: "auto" }],
    });
    render(<IssuerPanel />, { wrapper: TestProviders });
    const select = await screen.findByLabelText("Default extractor for Bank of America");
    expect(select).toHaveValue("parser:auto");
  });

  it("shows an empty state when there are no issuers", async () => {
    setUpHandlers({ "GET /issuers": () => [] });
    render(<IssuerPanel />, { wrapper: TestProviders });

    expect(await screen.findByText("No issuers yet")).toBeInTheDocument();
  });
});
