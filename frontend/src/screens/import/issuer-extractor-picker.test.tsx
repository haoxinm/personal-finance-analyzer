import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ImportItem, Issuer, LayoutSpec } from "./types";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function describeRequest(input: RequestInfo | URL): { url: string; method: string } {
  if (input instanceof Request) return { url: input.url, method: input.method };
  return { url: input.toString(), method: "GET" };
}

const ISSUERS: Issuer[] = [
  { id: 3, name: "Chase", slug: "chase", match_terms: ["chase"], default_spec_id: null },
  { id: 4, name: "Amex", slug: "amex", match_terms: ["amex"], default_spec_id: null },
];
const TEMPLATES = [
  { id: "layout_a_credit", kind: "parser", default_label: "Sectioned credit card", display_name: "Everyday card", is_fallback: false },
  { id: "layout_e_credit", kind: "parser", default_label: "Two-line header", display_name: null, is_fallback: false },
  { id: "generic_table", kind: "parser", default_label: "Generic table", display_name: null, is_fallback: true },
];
const SPECS: LayoutSpec[] = [
  { id: 10, name: "Chase custom", version: 1, issuer_id: 3, approved: true, source: "user" },
];

async function renderPicker(
  itemOverrides: Partial<ImportItem> = {},
  createResponse?: Response,
  issuers: Issuer[] = ISSUERS,
) {
  vi.resetModules();
  const fetchMock = vi.fn<typeof fetch>((input) => {
    const { url, method } = describeRequest(input);
    if (url.includes("/api/issuers") && method === "POST") {
      if (createResponse) return Promise.resolve(createResponse.clone());
      return Promise.resolve(
        jsonResponse({ id: 99, name: "New Bank", slug: "new-bank", match_terms: ["new bank"], default_spec_id: null }, 201),
      );
    }
    if (url.includes("/api/issuers")) return Promise.resolve(jsonResponse(issuers));
    if (url.includes("/api/parsers")) return Promise.resolve(jsonResponse(TEMPLATES));
    if (url.includes("/api/layout-specs")) return Promise.resolve(jsonResponse(SPECS));
    return Promise.resolve(jsonResponse({ detail: "unhandled" }, 404));
  });
  vi.stubGlobal("fetch", fetchMock);

  const { IssuerExtractorPicker } = await import("./issuer-extractor-picker");
  const onIssuerChange = vi.fn();
  const onExtractorChange = vi.fn();
  const onIssuerCreated = vi.fn();
  const item: ImportItem = {
    clientId: "c1",
    fileName: "statement.pdf",
    userId: 1,
    status: "awaiting_extractor" as const,
    issuerId: 3,
    extractorChoice: { kind: "parser" as const, parserId: "layout_a_credit" },
    remember: true,
    proposal: {
      issuer_id: 3,
      parser_id: "layout_a_credit",
      layout_spec_id: null,
      confidence: 0.9,
      auto_confirmed: false,
      remembered: false,
    },
    ...itemOverrides,
  };

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <IssuerExtractorPicker item={item} onIssuerChange={onIssuerChange} onExtractorChange={onExtractorChange}
        onIssuerCreated={onIssuerCreated}
      />
    </QueryClientProvider>,
  );
  return { onIssuerChange, onExtractorChange, onIssuerCreated, fetchMock };
}

describe("IssuerExtractorPicker", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("lists issuers and preselects the proposed one", async () => {
    await renderPicker();
    await waitFor(() => expect(screen.getByRole("option", { name: "Chase" })).toBeInTheDocument());
    const select: HTMLSelectElement = screen.getByLabelText("Issuer");
    expect(select.value).toBe("3");
  });

  it("offers Auto-detect, every template (generic last), the issuer's layouts and the LLM", async () => {
    await renderPicker();
    await waitFor(() => expect(screen.getByText(/Chase custom v1/)).toBeInTheDocument());
    const select: HTMLSelectElement = screen.getByLabelText("Extractor");
    const values = Array.from(select.options).map((o) => o.value);
    expect(values).toEqual([
      "",
      "parser:auto",
      "parser:layout_a_credit",
      "parser:layout_e_credit",
      "parser:generic_table",
      "spec:10",
      "parser:llm",
    ]);
    expect(screen.getByRole("option", { name: "Auto-detect (best template)" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "layout_a_credit · Everyday card (detected, 90%)" })).toBeInTheDocument();
    expect(select.value).toBe("parser:layout_a_credit");
  });

  it("selects Auto-detect and an undetected template", async () => {
    const { onExtractorChange } = await renderPicker();
    await waitFor(() => expect(screen.getByText(/Chase custom v1/)).toBeInTheDocument());
    const select = screen.getByLabelText("Extractor");
    await userEvent.selectOptions(select, "parser:auto");
    expect(onExtractorChange).toHaveBeenLastCalledWith({ kind: "parser", parserId: "auto" });
    await userEvent.selectOptions(select, "parser:generic_table");
    expect(onExtractorChange).toHaveBeenLastCalledWith({ kind: "parser", parserId: "generic_table" });
  });

  it("does not mistake a spec-based proposal's parser_id for a detected template", async () => {
    await renderPicker({
      extractorChoice: { kind: "spec", layoutSpecId: 10 },
      proposal: { issuer_id: 3, parser_id: "10", layout_spec_id: 10, confidence: 0.9, auto_confirmed: false, remembered: true },
    });
    await waitFor(() => expect(screen.getByText(/Chase custom v1/)).toBeInTheDocument());
    const select: HTMLSelectElement = screen.getByLabelText("Extractor");
    expect(Array.from(select.options).some((o) => o.value === "parser:10")).toBe(false);
    expect(select.value).toBe("spec:10");
  });

  it("is disabled until an issuer is chosen (the server requires one)", async () => {
    await renderPicker({ issuerId: null, extractorChoice: null });
    await waitFor(() => expect(screen.getByRole("option", { name: "Chase" })).toBeInTheDocument());
    expect(screen.getByLabelText("Extractor")).toBeDisabled();
  });

  it("keeps the detected parser when the new issuer has no default", async () => {
    const { onIssuerChange } = await renderPicker();
    await waitFor(() => expect(screen.getByRole("option", { name: "Amex" })).toBeInTheDocument());

    await userEvent.selectOptions(screen.getByLabelText("Issuer"), "4");

    expect(onIssuerChange).toHaveBeenCalledWith(4, { kind: "parser", parserId: "layout_a_credit" });
  });

  it("keeps a confident parser when a different template is remembered", async () => {
    const issuers: Issuer[] = [
      { id: 3, name: "Example One", slug: "example-one", match_terms: [], default_spec_id: null },
      { id: 4, name: "Example Two", slug: "example-two", match_terms: [], default_spec_id: null, default_parser_id: "layout_e_credit" },
    ];
    const { onIssuerChange } = await renderPicker({}, undefined, issuers);
    await screen.findByRole("option", { name: "Example Two" });
    await userEvent.selectOptions(screen.getByLabelText("Issuer"), "4");
    expect(onIssuerChange).toHaveBeenCalledWith(4, { kind: "parser", parserId: "layout_a_credit" });
  });

  it("creates a new issuer inline and selects it", async () => {
    const { onIssuerChange } = await renderPicker();
    await userEvent.click(screen.getByRole("button", { name: "New" }));

    await userEvent.type(screen.getByPlaceholderText(/Issuer name/), "New Bank");
    await userEvent.click(screen.getByRole("button", { name: "Add" }));

    await waitFor(() =>
      expect(onIssuerChange).toHaveBeenCalledWith(99, { kind: "parser", parserId: "layout_a_credit" }),
    );
  });

  it("tells the screen when an issuer was created, so pending files can be matched to it", async () => {
    const { onIssuerCreated } = await renderPicker();
    await userEvent.click(screen.getByRole("button", { name: "New" }));
    await userEvent.type(screen.getByPlaceholderText(/Issuer name/), "New Bank");
    await userEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(onIssuerCreated).toHaveBeenCalledWith(99));
  });

  it("shows the server's 409 inline and selects the existing issuer on request", async () => {
    const { onIssuerChange } = await renderPicker(
      {},
      jsonResponse(
        { detail: { message: "An issuer named 'Amex' already exists.", existing_issuer_id: 4 } },
        409,
      ),
    );
    await waitFor(() => expect(screen.getByRole("option", { name: "Amex" })).toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: "New" }));
    await userEvent.type(screen.getByPlaceholderText(/Issuer name/), "American Express");
    await userEvent.click(screen.getByRole("button", { name: "Add" }));

    expect((await screen.findByRole("alert")).textContent).toBe("An issuer named 'Amex' already exists.");
    expect(onIssuerChange).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Use existing 'Amex'" }));

    expect(onIssuerChange).toHaveBeenCalledWith(4, { kind: "parser", parserId: "layout_a_credit" });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("warns before submitting when the typed name matches an existing issuer", async () => {
    const { onIssuerChange } = await renderPicker();
    await waitFor(() => expect(screen.getByRole("option", { name: "Amex" })).toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: "New" }));
    await userEvent.type(screen.getByPlaceholderText(/Issuer name/), "chase");

    expect(screen.getByText("An issuer named 'Chase' already exists.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Use existing 'Chase'" }));
    expect(onIssuerChange).toHaveBeenCalledWith(3, expect.anything());
  });
});
