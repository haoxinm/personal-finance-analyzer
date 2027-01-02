import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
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
const csv = () => new File(["Date,Description,Amount\n2026-01-02,Bookshop,-20.00\n"], "test.csv", { type: "text/csv" });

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
  const append = vi.spyOn(FormData.prototype, "append");
  vi.stubGlobal("fetch", vi.fn<typeof fetch>((input) => {
    const request = input instanceof Request ? input : new Request(input);
    switch (new URL(request.url).pathname) {
      case "/api/users": return Promise.resolve(json(users));
      case "/api/accounts": return Promise.resolve(json(accounts));
      case "/api/issuers": return Promise.resolve(json([{ id: 3, name: "Demo Bank" }]));
      case "/api/settings": return Promise.resolve(json({ llm: { mode: "none" } }));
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
        <ImportScreen />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  const interaction = userEvent.setup();
  await interaction.click(await screen.findByText("Import transactions from CSV"));
  return { client, interaction, uploads, append };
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
    expect(screen.getByLabelText("Transaction CSV")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Import CSV" })).toBeDisabled();

    await interaction.selectOptions(screen.getByLabelText("Importing for"), "2");
    await screen.findByRole("option", { name: "Demo Bank checking #12 (USD)" });
    expect(screen.queryByRole("option", { name: "Demo Bank credit #11 (USD)" })).not.toBeInTheDocument();
    await interaction.selectOptions(screen.getByLabelText("Account", { exact: true }), "12");
    await interaction.selectOptions(screen.getByLabelText("Amount direction"), "positive_income");
    const file = csv();
    await interaction.upload(screen.getByLabelText("Transaction CSV"), file);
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
    await interaction.upload(screen.getByLabelText("Transaction CSV"), discoverCsv);
    await interaction.click(screen.getByRole("button", { name: "Import CSV" }));

    expect(await screen.findByText("This CSV was already imported. 0 added · 3 already present")).toBeVisible();
    expect(append.mock.calls).toEqual([["file", discoverCsv], ["user_id", "1"]]);
  });

  it("shows actionable validation errors and keeps the file available to retry", async () => {
    const respond = vi.fn<() => Response>()
      .mockReturnValueOnce(json({ detail: "Choose whether positive amounts represent spending or income." }, 400))
      .mockReturnValueOnce(json(outcome, 201));
    const { interaction, uploads } = await renderImport("2", respond);
    await interaction.upload(screen.getByLabelText("Transaction CSV"), csv());
    await interaction.click(screen.getByRole("button", { name: "Import CSV" }));

    expect(await screen.findByText("Choose whether positive amounts represent spending or income.")).toHaveAttribute("role", "alert");
    expect(screen.getByRole("button", { name: "Import CSV" })).toBeEnabled();
    await interaction.selectOptions(screen.getByLabelText("Amount direction"), "positive_spending");
    await interaction.selectOptions(screen.getByLabelText("Account", { exact: true }), "12");
    await interaction.click(screen.getByRole("button", { name: "Import CSV" }));

    expect(await screen.findByText("CSV imported. 2 added · 1 already present")).toBeVisible();
    await waitFor(() => expect(screen.getByRole("button", { name: "Import CSV" })).toBeDisabled());
    expect(uploads).toHaveLength(2);
  });
});
