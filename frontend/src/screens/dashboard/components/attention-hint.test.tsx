import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

import { AttentionHint } from "./attention-hint";

function renderHint(statements: number, folderProblems: number) {
  return render(
    <MemoryRouter>
      <AttentionHint attention={{ statements, folderProblems }} />
    </MemoryRouter>,
  );
}

describe("AttentionHint", () => {
  it("renders nothing when everything is fine", () => {
    const { container } = renderHint(0, 0);
    expect(container).toBeEmptyDOMElement();
  });

  it("links statements to the imported-statements card, singular and plural", () => {
    const { unmount } = renderHint(1, 0);
    expect(screen.getByRole("link", { name: "1 statement needs attention" })).toHaveAttribute(
      "href",
      "/spending/import#imported-statements",
    );
    expect(screen.queryByRole("link", { name: /folder/ })).not.toBeInTheDocument();
    unmount();
    renderHint(3, 0);
    expect(screen.getByRole("link", { name: "3 statements need attention" })).toBeInTheDocument();
  });

  it("links folder problems to the folder-imports card", () => {
    renderHint(0, 2);
    expect(screen.getByRole("link", { name: "2 folder files could not be imported" })).toHaveAttribute(
      "href",
      "/spending/import#folder-imports",
    );
    expect(screen.queryByRole("link", { name: /statement/ })).not.toBeInTheDocument();
  });

  it("retains the selected person in links to the import cards", () => {
    render(<MemoryRouter><AttentionHint userId={7} attention={{ statements: 1, folderProblems: 1 }} /></MemoryRouter>);
    expect(screen.getByRole("link", { name: /statement needs attention/ })).toHaveAttribute("href", "/spending/import?user=7#imported-statements");
    expect(screen.getByRole("link", { name: /folder file could not be imported/ })).toHaveAttribute("href", "/spending/import?user=7#folder-imports");
  });

  it("shows both links when both apply", () => {
    renderHint(1, 1);
    expect(screen.getAllByRole("link")).toHaveLength(2);
    expect(screen.getByTestId("attention-hint")).toHaveTextContent("totals may be off");
  });
});

describe("AttentionHint Hide", () => {
  it("stores each user's dismissal independently", async () => {
    window.localStorage.clear();
    const { default: userEvent } = await import("@testing-library/user-event");
    const hint = (userId: number | null) => (
      <MemoryRouter>
        <AttentionHint userId={userId} attention={{ statements: 0, folderProblems: 1, signature: "same" }} />
      </MemoryRouter>
    );
    const { rerender } = render(hint(1));
    await userEvent.click(screen.getByRole("button", { name: "Hide" }));
    rerender(hint(2));
    expect(screen.getByTestId("attention-hint")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Hide" }));
    rerender(hint(null));
    expect(screen.getByTestId("attention-hint")).toBeInTheDocument();
    rerender(hint(1));
    expect(screen.queryByTestId("attention-hint")).not.toBeInTheDocument();
    rerender(hint(2));
    expect(screen.queryByTestId("attention-hint")).not.toBeInTheDocument();
    window.localStorage.clear();
  });

  it("hides until the signature changes", async () => {
    window.localStorage.clear();
    const { default: userEvent } = await import("@testing-library/user-event");
    const view = render(
      <MemoryRouter>
        <AttentionHint attention={{ statements: 1, folderProblems: 0, signature: "1:no_transactions|0" }} />
      </MemoryRouter>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(screen.queryByTestId("attention-hint")).not.toBeInTheDocument();
    view.unmount();
    const same = render(
      <MemoryRouter>
        <AttentionHint attention={{ statements: 1, folderProblems: 0, signature: "1:no_transactions|0" }} />
      </MemoryRouter>,
    );
    expect(screen.queryByTestId("attention-hint")).not.toBeInTheDocument();
    same.unmount();
    render(
      <MemoryRouter>
        <AttentionHint attention={{ statements: 2, folderProblems: 0, signature: "1:no_transactions,2:error|0" }} />
      </MemoryRouter>,
    );
    expect(screen.getByTestId("attention-hint")).toBeInTheDocument();
    window.localStorage.clear();
  });
});

describe("AttentionHint Dismiss all", () => {
  it("is not offered without a handler", () => {
    renderHint(1, 1);
    expect(screen.queryByRole("button", { name: "Dismiss all" })).not.toBeInTheDocument();
  });

  it("calls the handler and disables itself while running", async () => {
    const { default: userEvent } = await import("@testing-library/user-event");
    const onDismissAll = vi.fn();
    const view = render(
      <MemoryRouter>
        <AttentionHint attention={{ statements: 1, folderProblems: 1 }} onDismissAll={onDismissAll} />
      </MemoryRouter>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Dismiss all" }));
    expect(onDismissAll).toHaveBeenCalledTimes(1);
    view.rerender(
      <MemoryRouter>
        <AttentionHint attention={{ statements: 1, folderProblems: 1 }} onDismissAll={onDismissAll} dismissing />
      </MemoryRouter>,
    );
    expect(screen.getByRole("button", { name: "Dismissing…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Hide" })).toBeEnabled();
  });
});
