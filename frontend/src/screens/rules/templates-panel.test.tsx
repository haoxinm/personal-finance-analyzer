import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { components } from "@/api/client";

import { setMockHandlers, TestProviders } from "./test-utils";
import { TemplatesPanel } from "./templates-panel";

vi.mock("@/api/client", async () => {
  const { dynamicMockFetch } = await import("./test-utils");
  vi.stubGlobal("fetch", dynamicMockFetch);
  return vi.importActual("@/api/client");
});

type ParserTemplate = components["schemas"]["ParserTemplate"];

let templates: ParserTemplate[] = [];

describe("TemplatesPanel", () => {
  beforeEach(() => {
    templates = [
      { id: "layout_a_credit", kind: "parser", default_label: "Sectioned credit card, dual dates", display_name: null, is_fallback: false },
      { id: "layout_e_credit", kind: "parser", default_label: "Sectioned, two-line header", display_name: "Travel card", is_fallback: false },
    ];
    setMockHandlers({
      "GET /parsers": () => templates,
      "PUT /display-name": async (req) => {
        const body = (await req.json()) as { display_name: string };
        const id = new URL(req.url).pathname.split("/").at(-2) ?? "";
        templates = templates.map((t) => (t.id === id ? { ...t, display_name: body.display_name } : t));
        return templates.find((t) => t.id === id);
      },
      "DELETE /display-name": (req) => {
        const id = new URL(req.url).pathname.split("/").at(-2) ?? "";
        templates = templates.map((t) => (t.id === id ? { ...t, display_name: null, is_fallback: false } : t));
        return undefined;
      },
    });
  });

  it("shows the display name, or the descriptive default, with the stable id alongside", async () => {
    render(<TemplatesPanel />, { wrapper: TestProviders });
    expect(await screen.findByText("Travel card")).toBeInTheDocument();
    expect(screen.getByText("Sectioned credit card, dual dates")).toBeInTheDocument();
    expect(screen.getByText("layout_a_credit")).toBeInTheDocument();
    expect(screen.getByText("layout_e_credit")).toBeInTheDocument();
  });

  it("renames a template inline and resets it to the default", async () => {
    const user = userEvent.setup();
    render(<TemplatesPanel />, { wrapper: TestProviders });
    await screen.findByText("Travel card");

    await user.click(screen.getByRole("button", { name: "Rename layout_a_credit" }));
    const input = screen.getByLabelText("Display name for layout_a_credit");
    await user.type(input, "  Everyday card ");
    await user.click(within(input.closest("form") as HTMLElement).getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Everyday card")).toBeInTheDocument();
    expect(templates[0]?.display_name).toBe("Everyday card");

    await user.click(screen.getByRole("button", { name: "Reset name of layout_a_credit" }));
    await waitFor(() => expect(templates[0]?.display_name).toBeNull());
    expect(await screen.findByText("Sectioned credit card, dual dates")).toBeInTheDocument();
  });

  it("sets an issuer's default extractor to a template from \"Use for issuer…\"", async () => {
    let patched: { id: string; body: unknown } | null = null;
    setMockHandlers({
      "GET /parsers": () => templates,
      "GET /issuers": () => [
        { id: 1, name: "Bank of America", slug: "boa", match_terms: [], default_spec_id: null },
        { id: 2, name: "Chase", slug: "chase", match_terms: [], default_spec_id: null },
      ],
      "PATCH /issuers/2": async (req) => {
        patched = { id: new URL(req.url).pathname, body: await req.json() };
        return { id: 2, name: "Chase", slug: "chase", match_terms: [], default_spec_id: null, default_parser_id: "layout_a_credit" };
      },
    });
    const user = userEvent.setup();
    render(<TemplatesPanel />, { wrapper: TestProviders });
    await screen.findByText("Travel card");

    await user.click(screen.getByRole("button", { name: "Use layout_a_credit for an issuer" }));
    const select = await screen.findByLabelText("Issuer to use layout_a_credit for");
    await waitFor(() => expect(screen.getByRole("option", { name: "Chase" })).toBeInTheDocument());
    await user.selectOptions(select, "2");
    await waitFor(() => expect(patched).not.toBeNull());
    expect(patched!.body).toEqual({ default_parser_id: "layout_a_credit" });
    // Rename / Reset remain available.
    expect(screen.getByRole("button", { name: "Rename layout_a_credit" })).toBeInTheDocument();
  });

  it("asks before replacing an issuer's different default, and leaves it when declined", async () => {
    const patches: unknown[] = [];
    setMockHandlers({
      "GET /parsers": () => templates,
      "GET /issuers": () => [
        { id: 2, name: "Chase", slug: "chase", match_terms: [], default_spec_id: 9, default_parser_id: null },
      ],
      "PATCH /issuers/2": async (req) => {
        patches.push(await req.json());
        return { id: 2, name: "Chase", slug: "chase", match_terms: [], default_spec_id: null, default_parser_id: "layout_a_credit" };
      },
    });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const user = userEvent.setup();
    render(<TemplatesPanel />, { wrapper: TestProviders });
    await screen.findByText("Travel card");
    await user.click(screen.getByRole("button", { name: "Use layout_a_credit for an issuer" }));
    await waitFor(() => expect(screen.getByRole("option", { name: "Chase" })).toBeInTheDocument());
    await user.selectOptions(screen.getByLabelText("Issuer to use layout_a_credit for"), "2");
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(patches).toEqual([]);

    confirm.mockReturnValue(true);
    await user.click(screen.getByRole("button", { name: "Use layout_a_credit for an issuer" }));
    await waitFor(() => expect(screen.getByRole("option", { name: "Chase" })).toBeInTheDocument());
    await user.selectOptions(screen.getByLabelText("Issuer to use layout_a_credit for"), "2");
    await waitFor(() => expect(patches).toEqual([{ default_parser_id: "layout_a_credit" }]));
    confirm.mockRestore();
  });
});
