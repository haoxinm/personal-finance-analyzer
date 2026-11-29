/**
 * The Overview page's layout model and the pure grid math behind edit mode.
 *
 * A layout is a flat list of `LayoutItem`s on a 12-column grid with a fixed row height. Every item
 * has a `type` (what to render, looked up in `PANEL_DEFS`) and an `id` (which instance it is). The
 * built-in panels are singletons whose `id` equals their `type`; a future user-defined "custom"
 * panel is `type: "custom"` with its own unique `id` and a `config` payload that only that panel
 * type interprets. Nothing in this file knows what a panel draws.
 *
 * Everything here is pure (no React, no DOM), so it is unit-tested directly.
 */

export const GRID_COLS = 12;
/** Height of one grid row, in px. */
export const ROW_HEIGHT = 40;
/** Gap between cells, in px (both axes). */
export const GRID_GAP = 16;
/** Below this container width (px) the grid collapses to one stacked column and is not editable. */
export const STACK_BREAKPOINT = 768;
/** Largest `config` (serialized, in characters) kept on a loaded item; a bigger one is dropped. */
export const MAX_CONFIG_CHARS = 8_000;
/** Bump when the stored shape changes in a way `parseLayout` can't absorb. */
export const LAYOUT_VERSION = 1;

export type PanelType = "category-spend" | "trend" | "period-compare" | "top-merchants" | "by-user" | "custom";

export interface LayoutItem {
  /** Unique within a layout. For singleton panels it equals `type`. */
  id: string;
  type: PanelType;
  /** Column (0-based), row (0-based), width in columns, height in rows. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** Per-instance settings, interpreted only by the panel type (e.g. a custom panel's query). */
  config?: Record<string, unknown>;
}

export interface Layout {
  version: typeof LAYOUT_VERSION;
  items: LayoutItem[];
}

export interface PanelDef {
  title: string;
  minW: number;
  minH: number;
  maxW: number;
  maxH: number;
  /** Size a freshly added panel of this type gets. */
  defaultW: number;
  defaultH: number;
  /** One instance at most (id === type); non-singletons get generated ids. */
  singleton: boolean;
}

export const PANEL_DEFS: Record<PanelType, PanelDef> = {
  "category-spend": { title: "Spending by category", minW: 4, minH: 5, maxW: 12, maxH: 14, defaultW: 12, defaultH: 8, singleton: true },
  trend: { title: "Trend", minW: 3, minH: 4, maxW: 12, maxH: 12, defaultW: 6, defaultH: 6, singleton: true },
  "period-compare": { title: "This period vs. last", minW: 3, minH: 3, maxW: 12, maxH: 10, defaultW: 6, defaultH: 6, singleton: true },
  "top-merchants": { title: "Top merchants", minW: 3, minH: 4, maxW: 12, maxH: 14, defaultW: 6, defaultH: 6, singleton: true },
  "by-user": { title: "By user", minW: 3, minH: 3, maxW: 12, maxH: 10, defaultW: 6, defaultH: 6, singleton: true },
  custom: { title: "Custom panel", minW: 3, minH: 3, maxW: 12, maxH: 14, defaultW: 6, defaultH: 6, singleton: false },
};

const PANEL_TYPES = Object.keys(PANEL_DEFS) as PanelType[];

/** Today's page: full-width category chart, then Trend | This period, then Top merchants | By user. */
export const DEFAULT_LAYOUT: Layout = {
  version: LAYOUT_VERSION,
  items: [
    { id: "category-spend", type: "category-spend", x: 0, y: 0, w: 12, h: 8 },
    { id: "trend", type: "trend", x: 0, y: 8, w: 6, h: 6 },
    { id: "period-compare", type: "period-compare", x: 6, y: 8, w: 6, h: 6 },
    { id: "top-merchants", type: "top-merchants", x: 0, y: 14, w: 6, h: 6 },
    { id: "by-user", type: "by-user", x: 6, y: 14, w: 6, h: 6 },
  ],
};

export function defaultLayout(): Layout {
  return { version: LAYOUT_VERSION, items: DEFAULT_LAYOUT.items.map((i) => ({ ...i })) };
}

// --- Sizes -------------------------------------------------------------------------------------

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(Math.max(value, lo), Math.max(lo, hi));
}

/** `w`/`h` clamped to the type's min/max, and `w` to the grid; then `x` to keep it inside. */
export function clampItem(item: LayoutItem): LayoutItem {
  const def = PANEL_DEFS[item.type];
  const w = clamp(Math.round(item.w), def.minW, Math.min(def.maxW, GRID_COLS));
  const h = clamp(Math.round(item.h), def.minH, def.maxH);
  const x = clamp(Math.round(item.x), 0, GRID_COLS - w);
  const y = Math.max(0, Math.round(item.y));
  return { ...item, x, y, w, h };
}

// --- Pixel <-> grid ----------------------------------------------------------------------------

export function columnWidth(containerWidth: number, cols = GRID_COLS, gap = GRID_GAP): number {
  return (containerWidth - gap * (cols - 1)) / cols;
}

/** Pixels spanned by `n` cells including the gaps between them. */
export function spanPx(n: number, cell: number, gap = GRID_GAP): number {
  return n * cell + Math.max(0, n - 1) * gap;
}

/** Snap a pixel distance to a whole number of cells (cell + gap is the pitch). */
export function snapDelta(deltaPx: number, cell: number, gap = GRID_GAP): number {
  return Math.round(deltaPx / (cell + gap));
}

// --- Collision & compaction --------------------------------------------------------------------

export function collides(a: LayoutItem, b: LayoutItem): boolean {
  return a.id !== b.id && a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

/** Whether any two items overlap. */
export function hasOverlap(items: readonly LayoutItem[]): boolean {
  return items.some((a, i) => items.slice(i + 1).some((b) => collides(a, b)));
}

function byPosition(a: LayoutItem, b: LayoutItem): number {
  return a.y - b.y || a.x - b.x;
}

/**
 * Vertical compaction: items float up until they touch another item or the top, and nothing
 * overlaps. Items in `priority` (e.g. the one just dropped) are placed first at their requested
 * position, so everything else flows around them rather than the other way round. The result is
 * sorted top-to-bottom, left-to-right and the input is not mutated.
 */
export function compact(items: readonly LayoutItem[], priority: readonly string[] = []): LayoutItem[] {
  const pinned = items.filter((i) => priority.includes(i.id)).sort(byPosition);
  const rest = items.filter((i) => !priority.includes(i.id)).sort(byPosition);
  const placed: LayoutItem[] = [];
  // Pinned items keep their y, but may still need pushing down if they overlap one another.
  for (const item of pinned) {
    let y = Math.max(0, item.y);
    while (placed.some((p) => collides({ ...item, y }, p))) y += 1;
    placed.push({ ...item, y });
  }
  for (const item of rest) {
    let y = 0;
    while (placed.some((p) => collides({ ...item, y }, p))) y += 1;
    placed.push({ ...item, y });
  }
  return placed.sort(byPosition);
}

/** Move `id` to (x, y) (clamped into the grid), then compact around it. Unknown id: unchanged. */
export function moveItem(items: readonly LayoutItem[], id: string, x: number, y: number): LayoutItem[] {
  const target = items.find((i) => i.id === id);
  if (!target) return [...items];
  const moved = clampItem({ ...target, x, y });
  return compact(
    items.map((i) => (i.id === id ? moved : i)),
    [id],
  );
}

/** Resize `id` to (w, h), clamped to its type's limits and the grid edge, then compact. */
export function resizeItem(items: readonly LayoutItem[], id: string, w: number, h: number): LayoutItem[] {
  const target = items.find((i) => i.id === id);
  if (!target) return [...items];
  const resized = clampItem({ ...target, w, h });
  // A wider panel must not poke past the right edge: keep its left edge where it was if it fits.
  const x = Math.min(target.x, GRID_COLS - resized.w);
  return compact(
    items.map((i) => (i.id === id ? { ...resized, x } : i)),
    [id],
  );
}

/** Most rows a panel may grow to fit its content (display only). */
export const MAX_GROWN_ROWS = 40;

/** Grid rows needed to show `px` of content (rows are `ROW_HEIGHT` tall with `GRID_GAP` between). */
export function rowsForHeight(px: number): number {
  if (!Number.isFinite(px) || px <= 0) return 0;
  return Math.ceil((px + GRID_GAP) / (ROW_HEIGHT + GRID_GAP));
}

/**
 * The layout as displayed when panels report the height their content needs (`naturalPx`, by item
 * id): each panel is at least its saved height and grows to fit, then everything is re-compacted so
 * what is below moves down. Display only: the saved layout is never changed, a panel never shrinks
 * below its saved `h`, and one that reports nothing keeps it. Returns the input when nothing grows.
 */
export function growToContent(
  items: readonly LayoutItem[],
  naturalPx: Readonly<Record<string, number>>,
): LayoutItem[] {
  let grew = false;
  const grown = items.map((item) => {
    const px = naturalPx[item.id];
    if (px === undefined) return item;
    const needed = Math.min(rowsForHeight(px), MAX_GROWN_ROWS);
    if (needed <= item.h) return item;
    grew = true;
    return { ...item, h: needed };
  });
  return grew ? compact(grown) : [...items];
}

/** The lowest occupied row edge, i.e. how many rows the layout needs. */
export function layoutRows(items: readonly LayoutItem[]): number {
  return items.reduce((max, i) => Math.max(max, i.y + i.h), 0);
}

// --- Adding / removing -------------------------------------------------------------------------

export function removeItem(items: readonly LayoutItem[], id: string): LayoutItem[] {
  return compact(items.filter((i) => i.id !== id));
}

/** Panel types not currently on the layout that can be added again (singletons only). */
export function addablePanels(items: readonly LayoutItem[]): PanelType[] {
  return PANEL_TYPES.filter((t) => PANEL_DEFS[t].singleton && !items.some((i) => i.type === t));
}

let customCounter = 0;
function newId(type: PanelType, items: readonly LayoutItem[]): string {
  if (PANEL_DEFS[type].singleton) return type;
  let id: string;
  do {
    customCounter += 1;
    id = `${type}-${Date.now().toString(36)}${customCounter}`;
  } while (items.some((i) => i.id === id));
  return id;
}

/** Append a panel at the bottom at its default size. Refuses a second instance of a singleton. */
export function addPanel(
  items: readonly LayoutItem[],
  type: PanelType,
  config?: Record<string, unknown>,
  size?: { w: number; h: number },
): LayoutItem[] {
  const def = PANEL_DEFS[type];
  if (def.singleton && items.some((i) => i.type === type)) return [...items];
  const sized = clampItem({
    id: newId(type, items),
    type,
    x: 0,
    y: 0,
    w: size?.w ?? def.defaultW,
    h: size?.h ?? def.defaultH,
    ...(config ? { config } : {}),
  });
  // First free spot, scanning rows top to bottom and columns left to right, so a new panel fills a
  // gap beside an existing one before it opens a new row.
  const bottom = layoutRows(items);
  let placed: LayoutItem = { ...sized, y: bottom };
  search: for (let y = 0; y <= bottom; y += 1) {
    for (let x = 0; x + sized.w <= GRID_COLS; x += 1) {
      const candidate = { ...sized, x, y };
      if (!items.some((i) => collides(candidate, i))) {
        placed = candidate;
        break search;
      }
    }
  }
  return compact([...items, placed]);
}

/** Replace one item's `config` (a custom panel saved from the editor). Unknown id: unchanged. */
export function setItemConfig(
  items: readonly LayoutItem[],
  id: string,
  config: Record<string, unknown>,
): LayoutItem[] {
  return items.map((i) => (i.id === id ? { ...i, config } : i));
}

/** A copy of a non-singleton item, directly below the original (the rest flow around it). The
 * copy's config comes from `config` when given (e.g. a title marked as a copy). */
export function duplicateItem(
  items: readonly LayoutItem[],
  id: string,
  config?: Record<string, unknown>,
): LayoutItem[] {
  const source = items.find((i) => i.id === id);
  if (!source || PANEL_DEFS[source.type].singleton) return [...items];
  const copy: LayoutItem = {
    ...source,
    id: newId(source.type, items),
    y: source.y + source.h,
    ...(config ?? source.config ? { config: config ?? source.config } : {}),
  };
  return compact([...items, copy], [copy.id]);
}

// --- Serialization -----------------------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function finite(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function configSize(config: Record<string, unknown>): number {
  try {
    return JSON.stringify(config).length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/**
 * Turn whatever was stored (server JSON, localStorage, an older/newer app version, garbage) into a
 * valid layout, or `null` if there is nothing usable (callers then use the default). Items with an
 * unknown `type` (a panel removed in this version, or added by a newer one), non-string or
 * duplicate ids, or a second instance of a singleton are dropped; sizes are clamped to the type's
 * limits; a `config` is kept as stored (only the panel type interprets it) unless it is not an
 * object or is larger than `MAX_CONFIG_CHARS`; overlaps are resolved by compaction. An empty `items` list is valid: the user hid
 * everything.
 */
export function parseLayout(raw: unknown): Layout | null {
  if (!isRecord(raw) || !Array.isArray(raw.items)) return null;
  // A `version` newer than ours is read best-effort: types we do not know are dropped below.
  const seen = new Set<string>();
  const items: LayoutItem[] = [];
  for (const entry of raw.items as unknown[]) {
    if (!isRecord(entry)) continue;
    const type = entry.type;
    if (typeof type !== "string" || !PANEL_TYPES.includes(type as PanelType)) continue;
    const panelType = type as PanelType;
    const id = typeof entry.id === "string" && entry.id ? entry.id : null;
    if (id === null || seen.has(id)) continue;
    if (PANEL_DEFS[panelType].singleton && (id !== panelType || items.some((i) => i.type === panelType))) continue;
    seen.add(id);
    const item = clampItem({
      id,
      type: panelType,
      x: finite(entry.x, 0),
      y: finite(entry.y, Number.MAX_SAFE_INTEGER),
      w: finite(entry.w, PANEL_DEFS[panelType].defaultW),
      h: finite(entry.h, PANEL_DEFS[panelType].defaultH),
      ...(isRecord(entry.config) && configSize(entry.config) <= MAX_CONFIG_CHARS ? { config: entry.config } : {}),
    });
    items.push(item);
  }
  // Absurd y values from missing/garbage fields sort last; compaction pulls them up.
  return { version: LAYOUT_VERSION, items: compact(items.map((i) => ({ ...i, y: Math.min(i.y, 10_000) }))) };
}

/** The JSON document that is stored (a plain object, safe to send as the API body). */
export function serializeLayout(layout: Layout): Layout {
  return {
    version: LAYOUT_VERSION,
    items: layout.items.map(({ id, type, x, y, w, h, config }) => ({
      id,
      type,
      x,
      y,
      w,
      h,
      ...(config ? { config } : {}),
    })),
  };
}

export function layoutsEqual(a: Layout, b: Layout): boolean {
  return JSON.stringify(serializeLayout({ ...a, items: [...a.items].sort(byId) })) ===
    JSON.stringify(serializeLayout({ ...b, items: [...b.items].sort(byId) }));
}

function byId(a: LayoutItem, b: LayoutItem): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
