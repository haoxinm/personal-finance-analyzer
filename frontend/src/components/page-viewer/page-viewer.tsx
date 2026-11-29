import { useQuery } from "@tanstack/react-query";
import * as React from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/utils";

import { splitMatches } from "./highlight";

/** Width, in pixels, of the rendered page the viewer asks for (the server caps it at the same). */
export const VIEWER_IMAGE_WIDTH = 1600;
const STRIP_WIDTH = 96;
const ZOOM_STEPS = [0.5, 0.75, 1, 1.5, 2, 3] as const;

type Tab = "image" | "text";

export interface PageViewerProps {
  /** Number of pages; pages are 1..total. */
  total: number;
  /** The page shown (controlled). */
  page: number;
  onPageChange: (page: number) => void;
  /** URL of the rendered page at a width in pixels (`<img>` cannot send headers; the caller adds
   * any token). */
  imageUrl: (pageNumber: number, width: number) => string;
  /** The page's extracted text. Runs only while the Text tab is open. */
  fetchText: (pageNumber: number) => Promise<string>;
  /** Distinguishes this document's cached text from another's. */
  textKey: readonly unknown[];
  /** Shown instead of the text when `fetchText` fails (e.g. a PDF-not-found note). */
  renderTextError?: (error: unknown) => React.ReactNode;
  /** Scroll-area height classes; the default suits a full-width panel. */
  heightClassName?: string;
  className?: string;
}

/**
 * A readable view of one page of a PDF: a high-resolution image with zoom (scrolls when larger
 * than the pane), and an "extracted text" tab with search and highlighting, for copying dates and
 * amounts. A strip of small thumbnails jumps between pages. Nothing here talks to the network
 * beyond the two URLs the caller supplies.
 */
export function PageViewer({
  total,
  page,
  onPageChange,
  imageUrl,
  fetchText,
  textKey,
  renderTextError,
  heightClassName = "h-[50vh]",
  className,
}: PageViewerProps) {
  const ids = React.useId();
  const [tab, setTab] = React.useState<Tab>("image");
  const [zoomIndex, setZoomIndex] = React.useState<number>(ZOOM_STEPS.indexOf(1));
  const [query, setQuery] = React.useState("");
  const [imageFailed, setImageFailed] = React.useState<number | null>(null);
  const zoom = ZOOM_STEPS[zoomIndex] ?? 1;
  const current = Math.min(Math.max(page, 1), Math.max(total, 1));

  const text = useQuery({
    queryKey: [...textKey, "page-text", current],
    queryFn: () => fetchText(current),
    enabled: tab === "text" && total > 0,
    retry: false,
    staleTime: 60_000,
  });
  const parts = React.useMemo(() => splitMatches(text.data ?? "", query), [text.data, query]);
  const matchCount = parts.filter((p) => p.match).length;

  const go = (next: number) => onPageChange(Math.min(Math.max(next, 1), total));
  const tabButton = (value: Tab, label: string) => (
    <button
      type="button"
      role="tab"
      id={`${ids}-tab-${value}`}
      aria-selected={tab === value}
      aria-controls={`${ids}-panel`}
      className={cn(
        "rounded-md px-2.5 py-1 text-xs font-medium",
        tab === value ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted",
      )}
      onClick={() => setTab(value)}
    >
      {label}
    </button>
  );

  return (
    <div className={cn("flex min-w-0 flex-col gap-2", className)} data-testid="page-viewer">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <div role="tablist" aria-label="Page view" className="flex gap-1">
          {tabButton("image", "Page")}
          {tabButton("text", "Extracted text")}
        </div>
        <span className="ml-auto flex items-center gap-1">
          <Button type="button" size="sm" variant="outline" aria-label="Previous page" disabled={current <= 1} onClick={() => go(current - 1)}>
            &lsaquo;
          </Button>
          <span aria-live="polite" data-testid="page-viewer-position">
            Page {current} of {total}
          </span>
          <Button type="button" size="sm" variant="outline" aria-label="Next page" disabled={current >= total} onClick={() => go(current + 1)}>
            &rsaquo;
          </Button>
        </span>
        {tab === "image" ? (
          <span className="flex items-center gap-1" role="group" aria-label="Zoom">
            <Button type="button" size="sm" variant="outline" aria-label="Zoom out" disabled={zoomIndex <= 0} onClick={() => setZoomIndex((i) => i - 1)}>
              &minus;
            </Button>
            <span data-testid="page-viewer-zoom" className="w-10 text-center tabular-nums">
              {Math.round(zoom * 100)}%
            </span>
            <Button type="button" size="sm" variant="outline" aria-label="Zoom in" disabled={zoomIndex >= ZOOM_STEPS.length - 1} onClick={() => setZoomIndex((i) => i + 1)}>
              +
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={zoom === 1} onClick={() => setZoomIndex(ZOOM_STEPS.indexOf(1))}>
              Fit
            </Button>
          </span>
        ) : (
          <span className="flex items-center gap-1">
            <Input
              type="search"
              aria-label="Search this page"
              placeholder="Find on page"
              className="h-8 w-40 text-sm"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query.trim() !== "" && text.data !== undefined ? (
              <span role="status" className="text-muted-foreground">
                {matchCount === 1 ? "1 match" : `${matchCount} matches`}
              </span>
            ) : null}
          </span>
        )}
      </div>

      <div
        role="tabpanel"
        id={`${ids}-panel`}
        aria-labelledby={`${ids}-tab-${tab}`}
        className={cn("overflow-auto rounded-md border border-input bg-muted/30", heightClassName)}
        data-testid="page-viewer-pane"
      >
        {tab === "image" ? (
          imageFailed === current ? (
            <p role="alert" className="p-3 text-sm text-destructive">
              Page {current} could not be shown.
            </p>
          ) : (
            <img
              key={current}
              src={imageUrl(current, VIEWER_IMAGE_WIDTH)}
              alt={`Page ${current} of ${total}`}
              style={{ width: `${zoom * 100}%`, maxWidth: "none" }}
              className="block bg-white"
              onError={() => setImageFailed(current)}
            />
          )
        ) : text.isPending ? (
          <p className="p-3 text-sm text-muted-foreground">Reading the page text…</p>
        ) : text.isError ? (
          (renderTextError?.(text.error) ?? (
            <p role="alert" className="p-3 text-sm text-destructive">
              Could not read this page&rsquo;s text.
            </p>
          ))
        ) : (text.data ?? "").trim() === "" ? (
          <p className="p-3 text-sm text-muted-foreground" data-testid="page-viewer-empty">
            This page has no text layer (it may be a scan). Use the Page tab to read it.
          </p>
        ) : (
          <pre
            className="select-text whitespace-pre-wrap break-words p-3 font-mono text-xs leading-relaxed"
            data-testid="page-viewer-text"
          >
            {parts.map((part, i) =>
              part.match ? (
                <mark key={i} className="rounded-sm bg-yellow-200 text-black dark:bg-yellow-500/70">
                  {part.text}
                </mark>
              ) : (
                <React.Fragment key={i}>{part.text}</React.Fragment>
              ),
            )}
          </pre>
        )}
      </div>

      {total > 1 ? (
        <div className="flex gap-1.5 overflow-x-auto pb-1" role="group" aria-label="Pages" data-testid="page-viewer-strip">
          {Array.from({ length: total }, (_, i) => i + 1).map((n) => (
            <button
              key={n}
              type="button"
              aria-label={`Show page ${n}`}
              aria-current={n === current ? "page" : undefined}
              className={cn(
                "shrink-0 rounded-sm border p-0.5",
                n === current ? "border-primary ring-2 ring-primary" : "border-input opacity-70 hover:opacity-100",
              )}
              onClick={() => go(n)}
            >
              <img src={imageUrl(n, STRIP_WIDTH)} alt="" loading="lazy" width={STRIP_WIDTH / 2} className="block bg-white" />
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
