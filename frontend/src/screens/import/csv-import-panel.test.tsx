import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Link, MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

const users = [
  { id: 1, name: "Alex", is_default: true },
  { id: 2, name: "Sam", is_default: false },
];
const accounts = [
  { id: 11, user_id: 1, issuer_id: 3, account_type: "credit", currency: "USD" },
  { id: 12, user_id: 2, issuer_id: 3, account_type: "checking", currency: "USD" },
];
const outcome = { statement_id: 5, account_id: 12, inserted: 2, skipped_duplicates: 1, parsed_count: 3, duplicate: false };
const csv = (name = "test.csv", type = "text/csv") => new File(["Date,Description,Amount\n2026-01-02,Bookshop,-20.00\n"], name, { type });
const picker = () => screen.getByLabelText("Choose statement PDFs or transaction CSVs");
const dropZone = () => screen.getByRole("button", { name: /Drag PDFs or CSVs here/ });

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

async function renderImport(user: string, respond: () => Response = () => json(outcome, 201)) {
  vi.resetModules();
  const token = document.createElement("meta");
  token.name = "pfa-token";
  token.content = "test-csv-token";
  document.head.append(token);

  const uploads: Request[] = [];
  const pdfUploads: Request[] = [];
  const append = vi.spyOn(FormData.prototype, "append");
  vi.stubGlobal("fetch", vi.fn<typeof fetch>((input) => {
    const request = input instanceof Request ? input : new Request(input);
    switch (new URL(request.url).pathname) {
      case "/api/users": return Promise.resolve(json(users));
      case "/api/accounts": return Promise.resolve(json(accounts));
      case "/api/issuers": return Promise.resolve(json([{ id: 3, name: "Demo Bank" }]));
      case "/api/settings": return Promise.resolve(json({ llm: { mode: "none" } }));
      case "/api/statements":
        if (request.method !== "POST") return Promise.resolve(json([]));
        pdfUploads.push(request);
        return Promise.resolve(json({
          statement: { id: 6, user_id: 2, status: "parsed", txn_count: 2, original_name: "statement.pdf" },
          proposal: { issuer_id: null, parser_id: null, layout_spec_id: null, confidence: 0 },
        }, 201));
      case "/api/statements/csv":
        uploads.push(request);
        return Promise.resolve(respond());
      default: return Promise.resolve(json([]));
    }
  }));
  const { default: ImportScreen } = await import("./index");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/spending/import?user=${user}`]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <Link to="?user=1">Show Alex</Link>
        <Link to="?user=2">Show Sam</Link>
        <ImportScreen />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  const interaction = userEvent.setup();
  await screen.findByRole("button", { name: /Drag PDFs or CSVs here/ });
  return { client, interaction, uploads, pdfUploads, append };
}

afterEach(() => {
  document.querySelector('meta[name="pfa-token"]')?.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Transaction CSV import", () => {
  it("uses the picked owner, sends multipart fields for an owned account, and refreshes cached data", async () => {
    const { client, interaction, uploads, append } = await renderImport("all");
    const invalidate = vi.spyOn(client, "invalidateQueries");
    expect(picker()).toBeDisabled();
    fireEvent.drop(dropZone(), { dataTransfer: { files: [csv()] } });
    expect(screen.queryByRole("region", { name: "test.csv" })).not.toBeInTheDocument();

    await interaction.selectOptions(screen.getByLabelText("Importing for"), "2");
    const file = csv();
    await interaction.upload(picker(), file);
    await screen.findByRole("option", { name: "Demo Bank checking #12 (USD)" });
    expect(screen.queryByRole("option", { name: "Demo Bank credit #11 (USD)" })).not.toBeInTheDocument();
    await interaction.selectOptions(screen.getByLabelText("Account", { exact: true }), "12");
    await interaction.selectOptions(screen.getByLabelText("Amount direction"), "positive_income");
    await interaction.click(screen.getByRole("button", { name: "Import CSV" }));

    expect(await screen.findByText("CSV imported. 2 added · 1 already present")).toBeVisible();
    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.method).toBe("POST");
    expect(uploads[0]?.headers.get("X-PFA-Token")).toBe("test-csv-token");
    expect(uploads[0]?.headers.get("Content-Type")).toMatch(/^multipart\/form-data; boundary=/);
    expect(append.mock.calls).toEqual([
      ["file", file], ["user_id", "2"], ["account_id", "12"], ["amount_direction", "positive_income"],
    ]);
    expect(invalidate).toHaveBeenCalled();
  });

  it("omits automatic fields and reports a previously imported Discover export", async () => {
    const { interaction, append } = await renderImport("1", () => json({
      ...outcome, account_id: 11, inserted: 0, skipped_duplicates: 3, duplicate: true,
    }, 201));
    const discoverCsv = new File([
      "Trans. Date,Post Date,Description,Amount,Category\n01/02/2026,01/02/2026,Bookshop,20.00,Merchandise\n",
    ], "discover.csv", { type: "text/csv" });
    await interaction.upload(picker(), discoverCsv);
    await interaction.click(screen.getByRole("button", { name: "Import CSV" }));

    expect(await screen.findByText("This CSV was already imported. 0 added · 3 already present")).toBeVisible();
    expect(append.mock.calls).toEqual([["file", discoverCsv], ["user_id", "1"]]);
  });

  it("shows actionable validation errors and keeps the file available to retry", async () => {
    const respond = vi.fn<() => Response>()
      .mockReturnValueOnce(json({ detail: "Choose whether positive amounts represent spending or income." }, 400))
      .mockReturnValueOnce(json(outcome, 201));
    const { interaction, uploads } = await renderImport("2", respond);
    await interaction.upload(picker(), csv());
    await interaction.click(screen.getByRole("button", { name: "Import CSV" }));

    expect(await screen.findByText("Choose whether positive amounts represent spending or income.")).toHaveAttribute("role", "alert");
    expect(screen.getByRole("button", { name: "Import CSV" })).toBeEnabled();
    await interaction.selectOptions(screen.getByLabelText("Amount direction"), "positive_spending");
    await interaction.selectOptions(screen.getByLabelText("Account", { exact: true }), "12");
    await interaction.click(screen.getByRole("button", { name: "Import CSV" }));

    expect(await screen.findByText("CSV imported. 2 added · 1 already present")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Import CSV" })).not.toBeInTheDocument();
    expect(uploads).toHaveLength(2);
  });

  it("routes a mixed drop, queues each CSV separately, and retains its original owner", async () => {
    const { interaction, uploads, pdfUploads, append } = await renderImport("all");
    const ownerPicker = screen.getByLabelText("Importing for");
    await interaction.selectOptions(ownerPicker, "2");
    const pdf = new File(["%PDF-1.4"], "statement.pdf", { type: "application/pdf" });
    const firstCsv = csv("checking.CSV", "application/vnd.ms-excel");
    const secondCsv = csv("card.csv");
    const unsupported = new File(["other"], "notes.txt", { type: "text/plain" });
    fireEvent.drop(dropZone(), { dataTransfer: { files: [firstCsv, pdf, secondCsv, unsupported] } });

    expect(await screen.findByText("statement.pdf")).toBeVisible();
    expect(pdfUploads).toHaveLength(1);
    expect(uploads).toHaveLength(0);
    expect(screen.queryByText("notes.txt")).not.toBeInTheDocument();

    const checking = within(screen.getByRole("region", { name: "checking.CSV" }));
    const card = within(screen.getByRole("region", { name: "card.csv" }));
    await checking.findByRole("option", { name: "Demo Bank checking #12 (USD)" });
    await interaction.selectOptions(checking.getByLabelText("Account", { exact: true }), "12");
    await interaction.selectOptions(checking.getByLabelText("Amount direction"), "positive_spending");
    await interaction.selectOptions(ownerPicker, "1");

    expect(checking.getByText("Importing for Sam")).toBeVisible();
    expect(card.getByLabelText("Account", { exact: true })).toHaveValue("");
    expect(card.getByLabelText("Amount direction")).toHaveValue("");
    await interaction.click(card.getByRole("button", { name: "Import CSV" }));
    await interaction.click(checking.getByRole("button", { name: "Import CSV" }));
    expect(await card.findByRole("status")).toHaveTextContent("CSV imported.");
    expect(await checking.findByRole("status")).toHaveTextContent("CSV imported.");
    expect(append.mock.calls).toEqual([
      ["file", pdf], ["user_id", "2"],
      ["file", secondCsv], ["user_id", "2"],
      ["file", firstCsv], ["user_id", "2"], ["account_id", "12"], ["amount_direction", "positive_spending"],
    ]);
  });

  it("scopes the displayed queue by person and restores pending CSV choices when switching back", async () => {
    const { interaction } = await renderImport("2");
    const pdf = new File(["%PDF-1.4"], "statement.pdf", { type: "application/pdf" });
    await interaction.upload(picker(), [csv(), pdf]);
    const region = await screen.findByRole("region", { name: "test.csv" });
    await interaction.selectOptions(within(region).getByLabelText("Amount direction"), "positive_income");
    expect(await screen.findByText(/1 PDF imported/)).toBeVisible();

    await interaction.click(screen.getByRole("link", { name: "Show Alex" }));
    expect(screen.queryByRole("region", { name: "test.csv" })).not.toBeInTheDocument();
    expect(screen.getByText("statement.pdf")).not.toBeVisible();
    expect(screen.queryByText(/1 PDF imported/)).not.toBeInTheDocument();

    await interaction.click(screen.getByRole("link", { name: "Show Sam" }));
    expect(screen.getByRole("region", { name: "test.csv" })).toBeVisible();
    expect(within(region).getByLabelText("Amount direction")).toHaveValue("positive_income");
    expect(screen.getByText("statement.pdf")).toBeVisible();
    expect(screen.getByText(/1 PDF imported/)).toBeVisible();
  });
});
