import * as React from "react";

import { cn } from "@/utils";

import { PanelMeasureContext } from "./panel-measure";
import { useContainerWidth } from "./use-container-width";

import {
  GRID_COLS,
  GRID_GAP,
  ROW_HEIGHT,
  columnWidth,
  growToContent,
  layoutRows,
  moveItem,
  resizeItem,
  snapDelta,
  spanPx,
  type LayoutItem,
  PANEL_DEFS,
} from "./model";

/** Width assumed before the container has been measured (and in jsdom, which never measures). */
const FALLBACK_WIDTH = 1200;
/** Extra empty rows shown below the last panel in edit mode, so there is room to drop into. */
const SPARE_ROWS = 3;

type Interaction = {
  id: string;
  mode: "move" | "resize";
  startX: number;
  startY: number;
  origin: LayoutItem;
  /** Snapped layout the drop would produce. */
  preview: LayoutItem[];
  dx: number;
  dy: number;
};

export interface DashboardGridProps {
  items: readonly LayoutItem[];
  /** Edit mode: grid guides, drag/resize/keyboard handles and hide buttons. Ignored when `stacked`. */
  editing: boolean;
  /** Narrow screens: one column in reading order, not editable. */
  stacked: boolean;
  onChange: (items: LayoutItem[]) => void;
  onHide: (id: string) => void;
  titleFor: (item: LayoutItem) => string;
  /** Extra buttons in a panel's edit-mode title bar, next to Hide (e.g. Edit, Duplicate). */
  renderActions?: (item: LayoutItem) => React.ReactNode;
  /** Narrow screens: the least height (px) a panel keeps; it grows with its content beyond that.
   * Defaults to the panel's grid height, capped, which suits a chart; lists and numbers pass less. */
  stackedMinHeight?: (item: LayoutItem) => number;
  /** Panels (charts) whose content needs a definite height to size itself: the floor becomes the height. */
  stackedFixedHeight?: (item: LayoutItem) => boolean;
  /** The panel body. It must fill its box (`h-full`); the grid decides the size. */
  renderPanel: (item: LayoutItem) => React.ReactNode;
}

/**
 * A 12-column grid of absolutely positioned panels. Presentation and interaction only: it knows
 * nothing about what a panel shows (`renderPanel`) and delegates every layout decision to the
 * pure functions in `model.ts`.
 *
 * Edit mode puts a focusable overlay on each panel. Pointer: drag the overlay to move, drag the
 * corner handle to resize, with a ghost showing the snapped, compacted result. Keyboard: arrow
 * keys move the focused panel one cell, Shift+arrows resize it, Delete/Backspace hides it,
 * Escape cancels a drag in progress; changes are announced in a live region.
 */
/** Largest default floor for a stacked panel: a chart needs room, but never the full grid height. */
const STACKED_MAX_MIN_HEIGHT = 320;
const STACKED_MIN_HEIGHT = 120;

function defaultStackedMinHeight(item: LayoutItem): number {
  return Math.max(STACKED_MIN_HEIGHT, Math.min(spanPx(item.h, ROW_HEIGHT), STACKED_MAX_MIN_HEIGHT));
}

/** Hides a card's own header (its first child) while editing: the edit-mode title bar sits over
 * that spot instead, so the title is never drawn twice. The header keeps its space. */
const HIDE_CARD_HEADER = "[&>*>:first-child]:invisible";

/** Gives one panel's `NaturalHeight` content a way to report to the grid. */
function MeasureProvider({
  id,
  onReport,
  children,
}: {
  id: string;
  onReport: (id: string, px: number | null) => void;
  children: React.ReactNode;
}) {
  const value = React.useMemo(() => ({ report: (px: number | null) => onReport(id, px) }), [id, onReport]);
  return <PanelMeasureContext.Provider value={value}>{children}</PanelMeasureContext.Provider>;
}

export function DashboardGrid({
  items,
  editing,
  stacked,
  onChange,
  onHide,
  titleFor,
  renderActions,
  stackedMinHeight = defaultStackedMinHeight,
  stackedFixedHeight = () => true,
  renderPanel,
}: DashboardGridProps) {
  const containerRef = React.useRef<HTMLDivElement>(null);
  const measured = useContainerWidth(containerRef);
  const width = measured > 0 ? measured : FALLBACK_WIDTH;
  const cell = columnWidth(width);
  const pitchX = cell + GRID_GAP;
  const pitchY = ROW_HEIGHT + GRID_GAP;
  const [interaction, setInteraction] = React.useState<Interaction | null>(null);
  const [announcement, setAnnouncement] = React.useState("");
  const canEdit = editing && !stacked;
  // Heights panels say their content needs, by id. Used only to display (never saved), and not while
  // editing, so dragging and resizing work on the saved sizes.
  const [natural, setNatural] = React.useState<Record<string, number>>({});
  const reportNatural = React.useCallback((id: string, px: number | null) => {
    setNatural((prev) => {
      if (px === null) {
        if (!(id in prev)) return prev;
        const { [id]: _gone, ...rest } = prev;
        return rest;
      }
      return prev[id] === px ? prev : { ...prev, [id]: px };
    });
  }, []);

  if (stacked) {
    const ordered = [...items].sort((a, b) => a.y - b.y || a.x - b.x);
    return (
      <div ref={containerRef} className="flex flex-col gap-4" data-testid="dashboard-grid" data-mode="stacked">
        {ordered.map((item) => (
          <div
            key={item.id}
            className="flex flex-col [&>*]:flex-1"
            style={
              stackedFixedHeight(item)
                ? { height: stackedMinHeight(item) }
                : { minHeight: stackedMinHeight(item) }
            }
            data-panel-id={item.id}
          >
            {renderPanel(item)}
          </div>
        ))}
      </div>
    );
  }

  const shown = interaction?.preview ?? (canEdit ? items : growToContent(items, natural));
  const rows = Math.max(layoutRows(shown), 1) + (canEdit ? SPARE_ROWS : 0);
  const rect = (item: Pick<LayoutItem, "x" | "y" | "w" | "h">) => ({
    left: item.x * pitchX,
    top: item.y * pitchY,
    width: spanPx(item.w, cell),
    height: spanPx(item.h, ROW_HEIGHT),
  });

  function announce(item: LayoutItem) {
    setAnnouncement(
      `${titleFor(item)}: column ${item.x + 1}, row ${item.y + 1}, ${item.w} columns wide, ${item.h} rows tall`,
    );
  }

  function begin(event: React.PointerEvent<HTMLElement>, item: LayoutItem, mode: Interaction["mode"]) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setInteraction({
      id: item.id,
      mode,
      startX: event.clientX,
      startY: event.clientY,
      origin: item,
      preview: [...items],
      dx: 0,
      dy: 0,
    });
  }

  function track(event: React.PointerEvent<HTMLElement>) {
    if (!interaction) return;
    const dx = event.clientX - interaction.startX;
    const dy = event.clientY - interaction.startY;
    const { origin, id, mode } = interaction;
    const cols = snapDelta(dx, cell);
    const rowsDelta = snapDelta(dy, ROW_HEIGHT);
    const preview =
      mode === "move"
        ? moveItem(items, id, origin.x + cols, origin.y + rowsDelta)
        : resizeItem(items, id, origin.w + cols, origin.h + rowsDelta);
    setInteraction({ ...interaction, dx, dy, preview });
  }

  function finish(commit: boolean) {
    if (!interaction) return;
    if (commit) {
      onChange(interaction.preview);
      const moved = interaction.preview.find((i) => i.id === interaction.id);
      if (moved) announce(moved);
    }
    setInteraction(null);
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLElement>, item: LayoutItem) {
    if (event.key === "Escape" && interaction) {
      event.preventDefault();
      finish(false);
      return;
    }
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      onHide(item.id);
      return;
    }
    const step = {
      ArrowLeft: [-1, 0],
      ArrowRight: [1, 0],
      ArrowUp: [0, -1],
      ArrowDown: [0, 1],
    }[event.key] as [number, number] | undefined;
    if (!step) return;
    event.preventDefault();
    const next = event.shiftKey
      ? resizeItem(items, item.id, item.w + step[0], item.h + step[1])
      : moveItem(items, item.id, item.x + step[0], item.y + step[1]);
    onChange(next);
    const after = next.find((i) => i.id === item.id);
    if (after) announce(after);
  }

  return (
    <div>
      <div
        ref={containerRef}
        className="relative"
        style={{ height: spanPx(rows, ROW_HEIGHT) }}
        data-testid="dashboard-grid"
        data-mode={canEdit ? "edit" : "view"}
      >
        {canEdit ? (
          <div aria-hidden className="pointer-events-none absolute inset-0" data-testid="grid-guides">
            {Array.from({ length: rows }, (_, row) =>
              Array.from({ length: GRID_COLS }, (_, col) => (
                <div
                  key={`${row}-${col}`}
                  className="absolute rounded border border-dashed border-foreground/10 bg-foreground/[0.02]"
                  style={{ left: col * pitchX, top: row * pitchY, width: cell, height: ROW_HEIGHT }}
                />
              )),
            )}
          </div>
        ) : null}

        {interaction ? (
          <div
            aria-hidden
            className="absolute rounded-lg border-2 border-dashed border-primary bg-primary/10"
            style={rect(interaction.preview.find((i) => i.id === interaction.id) ?? interaction.origin)}
            data-testid="drop-ghost"
          />
        ) : null}

        {shown.map((item) => {
          const active = interaction?.id === item.id;
          let box: React.CSSProperties = rect(item);
          if (active && interaction) {
            const o = interaction.origin;
            const def = PANEL_DEFS[o.type];
            if (interaction.mode === "move") {
              const base = rect(o);
              box = { ...base, left: Math.max(0, base.left + interaction.dx), top: Math.max(0, base.top + interaction.dy) };
            } else {
              const base = rect(o);
              box = {
                ...base,
                width: Math.min(Math.max(base.width + interaction.dx, spanPx(def.minW, cell)), spanPx(def.maxW, cell)),
                height: Math.min(Math.max(base.height + interaction.dy, spanPx(def.minH, ROW_HEIGHT)), spanPx(def.maxH, ROW_HEIGHT)),
              };
            }
          }
          const title = titleFor(item);
          return (
            <div
              key={item.id}
              className={cn(
                "absolute",
                !active && "transition-[left,top,width,height] duration-150 motion-reduce:transition-none",
                active && "z-20 opacity-90 shadow-lg",
              )}
              style={box}
              data-panel-id={item.id}
            >
              <div
                className={cn("h-full", canEdit && HIDE_CARD_HEADER)}
                {...(canEdit ? { inert: "", "aria-hidden": true } : {})}
              >
                <MeasureProvider id={item.id} onReport={reportNatural}>
                  {renderPanel(item)}
                </MeasureProvider>
              </div>
              {canEdit ? (
                <div
                  role="group"
                  tabIndex={0}
                  aria-label={`${title} panel`}
                  aria-describedby="dashboard-grid-help"
                  data-testid={`panel-handle-${item.id}`}
                  className={cn(
                    "absolute inset-0 touch-none select-none rounded-lg border-2 border-dashed border-primary/50",
                    "bg-background/55 outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    active ? "cursor-grabbing" : "cursor-grab",
                  )}
                  onPointerDown={(e) => begin(e, item, "move")}
                  onPointerMove={track}
                  onPointerUp={() => finish(true)}
                  onPointerCancel={() => finish(false)}
                  onKeyDown={(e) => onKeyDown(e, item)}
                >
                  {/* The title bar stands in for the card's own (hidden) header. */}
                  <div className="flex items-center justify-between gap-2 rounded-t-md border-b border-dashed border-primary/40 bg-card/95 px-3 py-2.5">
                    <span className="pointer-events-none flex min-w-0 items-center gap-2 text-sm font-medium">
                      <span aria-hidden className="shrink-0 text-muted-foreground">⠿</span>
                      <span className="truncate">{title}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1" onPointerDown={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
                      {renderActions?.(item)}
                      <button
                        type="button"
                        aria-label={`Hide ${title}`}
                        title="Hide"
                        className="grid h-7 w-7 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={() => onHide(item.id)}
                      >
                        <span aria-hidden className="text-base leading-none">×</span>
                      </button>
                    </span>
                  </div>
                  <span
                    aria-hidden
                    data-testid={`resize-handle-${item.id}`}
                    className="absolute bottom-0 right-0 h-6 w-6 cursor-nwse-resize rounded-br-lg"
                    style={{
                      background:
                        "linear-gradient(135deg, transparent 50%, hsl(var(--primary)) 50%, hsl(var(--primary)) 60%, transparent 60%, transparent 70%, hsl(var(--primary)) 70%, hsl(var(--primary)) 80%, transparent 80%)",
                    }}
                    onPointerDown={(e) => begin(e, item, "resize")}
                    onPointerMove={track}
                    onPointerUp={() => finish(true)}
                    onPointerCancel={() => finish(false)}
                  />
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
      {canEdit ? (
        <p id="dashboard-grid-help" className="sr-only">
          Drag a panel to move it and its bottom-right corner to resize it. With a panel focused, use the arrow
          keys to move it, Shift plus arrow keys to resize it, and Delete to hide it.
        </p>
      ) : null}
      <div role="status" aria-live="polite" className="sr-only" data-testid="grid-announcer">
        {announcement}
      </div>
    </div>
  );
}
