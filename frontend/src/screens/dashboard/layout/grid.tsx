import * as React from "react";

import { cn } from "@/utils";

import { useContainerWidth } from "./use-container-width";

import {
  GRID_COLS,
  GRID_GAP,
  ROW_HEIGHT,
  columnWidth,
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
export function DashboardGrid({ items, editing, stacked, onChange, onHide, titleFor, renderPanel }: DashboardGridProps) {
  const containerRef = React.useRef<HTMLDivElement>(null);
  const measured = useContainerWidth(containerRef);
  const width = measured > 0 ? measured : FALLBACK_WIDTH;
  const cell = columnWidth(width);
  const pitchX = cell + GRID_GAP;
  const pitchY = ROW_HEIGHT + GRID_GAP;
  const [interaction, setInteraction] = React.useState<Interaction | null>(null);
  const [announcement, setAnnouncement] = React.useState("");
  const canEdit = editing && !stacked;

  if (stacked) {
    const ordered = [...items].sort((a, b) => a.y - b.y || a.x - b.x);
    return (
      <div ref={containerRef} className="flex flex-col gap-4" data-testid="dashboard-grid" data-mode="stacked">
        {ordered.map((item) => (
          <div key={item.id} style={{ height: spanPx(item.h, ROW_HEIGHT) }} data-panel-id={item.id}>
            {renderPanel(item)}
          </div>
        ))}
      </div>
    );
  }

  const shown = interaction?.preview ?? items;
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
          <div aria-hidden className="pointer-events-none absolute inset-0 z-[5]" data-testid="grid-guides">
            {Array.from({ length: rows }, (_, row) =>
              Array.from({ length: GRID_COLS }, (_, col) => (
                <div
                  key={`${row}-${col}`}
                  className="absolute rounded-sm ring-1 ring-inset ring-primary/25"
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
              <div className="h-full" {...(canEdit ? { inert: "", "aria-hidden": true } : {})}>
                {renderPanel(item)}
              </div>
              {canEdit ? (
                <div
                  role="group"
                  tabIndex={0}
                  aria-label={`${title} panel`}
                  aria-describedby="dashboard-grid-help"
                  data-testid={`panel-handle-${item.id}`}
                  className={cn(
                    "absolute inset-0 flex touch-none select-none items-start justify-between rounded-lg border-2 border-dashed",
                    "border-primary/60 bg-background/75 p-2 outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    active ? "cursor-grabbing" : "cursor-grab",
                  )}
                  onPointerDown={(e) => begin(e, item, "move")}
                  onPointerMove={track}
                  onPointerUp={() => finish(true)}
                  onPointerCancel={() => finish(false)}
                  onKeyDown={(e) => onKeyDown(e, item)}
                >
                  <span className="pointer-events-none flex min-w-0 items-center gap-1 rounded bg-card px-2 py-1 text-xs font-medium shadow-sm">
                    <span aria-hidden className="shrink-0 text-muted-foreground">⠿</span>
                    <span className="truncate">{title}</span>
                  </span>
                  <button
                    type="button"
                    aria-label={`Hide ${title}`}
                    className="rounded bg-card p-1 shadow-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onPointerDown={(e) => e.stopPropagation()}
                    onKeyDown={(e) => e.stopPropagation()}
                    onClick={() => onHide(item.id)}
                  >
                    <span aria-hidden className="block h-3.5 w-3.5 text-center text-sm leading-[14px]">×</span>
                  </button>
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
