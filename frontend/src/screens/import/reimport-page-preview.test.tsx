import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const STATEMENT = {
  id: 7,
  user_id: 1,
  account_id: 5,
  issuer_id: 3,
  parser_id: "layout_a_credit",
  layout_spec_id: null,
  status: "parsed",
  txn_count: 4,
  page_count: 3,
  selected_pages: null,
  flip_sign: false,
  original_name: "march.pdf",
  has_pdf: true,
};

/** `openapi-fetch` binds `fetch` when the client module loads, so stub it first and import after. */
async function renderPanel(pdfMissing: boolean, onClose: () => void = vi.fn()) {
  vi.resetModules();
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((input) => {
      const url = input instanceof Request ? input.url : input.toString();
      calls.push(url);
      if (url.endsWith("/api/statements/7/pages")) {
        return Promise.resolve(
          pdfMissing
            ? json({ detail: { code: "pdf_not_found", message: "PDF not found: gone" } }, 404)
            : json([1, 2, 3].map((n) => ({ page_number: n, char_count: 10 * n, snippet: `s${n}`, selected: true }))),
        );
      }
      if (/\/pages\/\d+\/text$/.test(url)) {
        return Promise.resolve(json({ page_number: 2, char_count: 20, text: "02/03 RENT 900.00" }));
      }
      if (url.includes("/extractors")) return Promise.resolve(json({ detail: "no" }, 404));
      return Promise.resolve(json({ detail: "unexpected" }, 500));
    }),
  );
  const { ReimportPanel } = await import("./reimport-panel");
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <ReimportPanel statement={STATEMENT as never} specs={[]} llmConfigured={false} onClose={onClose} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return calls;
}

describe("Re-import page previews", () => {
  const onClose = vi.fn();
  afterEach(() => {
    onClose.mockReset();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("starts with saved pages and edit options collapsed, and lets the user expand them", async () => {
    await renderPanel(false);
    const details = screen.getByText(/^Pages and advanced options ·/).closest("details");
    expect(details).not.toHaveAttribute("open");
    expect(screen.getByRole("button", { name: "Start re-import" })).toBeInTheDocument();
    await userEvent.click(screen.getByText(/^Pages and advanced options ·/));
    expect(details).toHaveAttribute("open");
    expect(screen.getByLabelText(/^Pages \(of 3\)/)).toHaveValue("1-3");
  });

  it("shows page thumbnails whose selection drives the pages field", async () => {
    await renderPanel(false);
    const box = await screen.findByLabelText("Page 2");
    expect(box).toBeChecked();
    const field = screen.getByLabelText(/^Pages \(of 3\)/);
    expect(field).toHaveValue("1-3");
    await userEvent.click(box);
    expect(field).toHaveValue("1,3");
    expect(screen.getByLabelText("Page 2")).not.toBeChecked();
    await userEvent.clear(field);
    await userEvent.type(field, "2");
    expect(screen.getByLabelText("Page 2")).toBeChecked();
    expect(screen.getByLabelText("Page 1")).not.toBeChecked();
    expect(screen.getByAltText("Page 3 preview")).toHaveAttribute("src", expect.stringContaining("/api/statements/7/pages/3/image"));
  });

  it("enlarges a thumbnail into the readable viewer with its text", async () => {
    await renderPanel(false);
    await screen.findByLabelText("Page 2");
    await userEvent.click(screen.getByLabelText("Enlarge page 2"));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByAltText("Page 2 of 3")).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("tab", { name: "Extracted text" }));
    expect(await within(dialog).findByText(/RENT 900\.00/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("closes only the enlarged page on Escape, not the whole panel", async () => {
    await renderPanel(false, onClose);
    await screen.findByLabelText("Page 2");
    await userEvent.click(screen.getByLabelText("Enlarge page 2"));
    await screen.findByRole("dialog");
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    await userEvent.type(screen.getByLabelText(/^Pages \(of 3\)/), "{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("says the PDF is missing instead of showing thumbnails, and the form still works", async () => {
    await renderPanel(true);
    expect(await screen.findByTestId("pdf-not-found")).toHaveTextContent(/PDF not found/);
    expect(screen.queryByAltText("Page 1 preview")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Start re-import" })).toBeEnabled();
  });
});
