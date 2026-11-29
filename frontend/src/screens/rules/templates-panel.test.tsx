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
      { id: "layout_a_credit", kind: "parser", default_label: "Sectioned credit card, dual dates", display_name: null },
      { id: "layout_e_credit", kind: "parser", default_label: "Sectioned, two-line header", display_name: "Travel card" },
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
        templates = templates.map((t) => (t.id === id ? { ...t, display_name: null } : t));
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
});
