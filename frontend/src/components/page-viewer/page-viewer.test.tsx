import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as React from "react";
import { describe, expect, it, vi } from "vitest";

import { PageViewer } from "./page-viewer";

function Harness({ fetchText, total = 3 }: { fetchText: (n: number) => Promise<string>; total?: number }) {
  const [page, setPage] = React.useState(1);
  return (
    <QueryClientProvider client={new QueryClient()}>
      <PageViewer
        total={total}
        page={page}
        onPageChange={setPage}
        imageUrl={(n, w) => `/img/${n}?width=${w}`}
        fetchText={fetchText}
        textKey={["doc", 1]}
        renderTextError={() => <p>custom error</p>}
      />
    </QueryClientProvider>
  );
}

describe("PageViewer", () => {
  it("shows a high-resolution page and zooms in steps, with Fit going back", async () => {
    render(<Harness fetchText={vi.fn()} />);
    const img = screen.getByAltText("Page 1 of 3");
    expect(img).toHaveAttribute("src", "/img/1?width=1600");
    expect(img).toHaveStyle({ width: "100%" });
    await userEvent.click(screen.getByLabelText("Zoom in"));
    await userEvent.click(screen.getByLabelText("Zoom in"));
    expect(screen.getByTestId("page-viewer-zoom")).toHaveTextContent("200%");
    expect(screen.getByAltText("Page 1 of 3")).toHaveStyle({ width: "200%" });
    await userEvent.click(screen.getByRole("button", { name: "Fit" }));
    expect(screen.getByTestId("page-viewer-zoom")).toHaveTextContent("100%");
    await userEvent.click(screen.getByLabelText("Zoom out"));
    expect(screen.getByAltText("Page 1 of 3")).toHaveStyle({ width: "75%" });
  });

  it("moves between pages with the buttons and the thumbnail strip", async () => {
    render(<Harness fetchText={vi.fn()} />);
    expect(screen.getByLabelText("Previous page")).toBeDisabled();
    await userEvent.click(screen.getByLabelText("Next page"));
    expect(screen.getByTestId("page-viewer-position")).toHaveTextContent("Page 2 of 3");
    await userEvent.click(within(screen.getByTestId("page-viewer-strip")).getByLabelText("Show page 3"));
    expect(screen.getByAltText("Page 3 of 3")).toBeInTheDocument();
    expect(screen.getByLabelText("Next page")).toBeDisabled();
  });

  it("loads the text only on the Text tab and highlights search matches", async () => {
    const fetchText = vi.fn((n: number) => Promise.resolve(`Total 12.50\nFee 12.50 page ${n}`));
    render(<Harness fetchText={fetchText} />);
    expect(fetchText).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("tab", { name: "Extracted text" }));
    const text = await screen.findByTestId("page-viewer-text");
    expect(text).toHaveTextContent("Total 12.50");
    await userEvent.type(screen.getByLabelText("Search this page"), "12.50");
    expect(screen.getByRole("status")).toHaveTextContent("2 matches");
    expect(text.querySelectorAll("mark")).toHaveLength(2);
    await userEvent.click(screen.getByLabelText("Next page"));
    expect(await screen.findByText(/page 2/)).toBeInTheDocument();
    expect(fetchText).toHaveBeenCalledWith(2);
  });

  it("explains a page with no text layer and renders the caller's error", async () => {
    const { unmount } = render(<Harness fetchText={() => Promise.resolve("  ")} />);
    await userEvent.click(screen.getByRole("tab", { name: "Extracted text" }));
    expect(await screen.findByTestId("page-viewer-empty")).toHaveTextContent(/no text layer/);
    unmount();
    render(<Harness fetchText={() => Promise.reject(new Error("x"))} />);
    await userEvent.click(screen.getByRole("tab", { name: "Extracted text" }));
    expect(await screen.findByText("custom error")).toBeInTheDocument();
  });

  it("says so when the page image fails to load", () => {
    render(<Harness fetchText={vi.fn()} total={1} />);
    screen.getByAltText("Page 1 of 1").dispatchEvent(new Event("error"));
    return screen.findByRole("alert").then((a) => expect(a).toHaveTextContent("Page 1 could not be shown"));
  });
});
