import { describe, expect, it } from "vitest";

import {
  DEFAULT_LAYOUT,
  GRID_COLS,
  PANEL_DEFS,
  addPanel,
  addablePanels,
  clampItem,
  collides,
  columnWidth,
  compact,
  MAX_CONFIG_CHARS,
  defaultLayout,
  duplicateItem,
  growToContent,
  rowsForHeight,
  MAX_GROWN_ROWS,
  ROW_HEIGHT,
  GRID_GAP,
  setItemConfig,
  hasOverlap,
  layoutsEqual,
  moveItem,
  parseLayout,
  removeItem,
  resizeItem,
  serializeLayout,
  snapDelta,
  spanPx,
  type LayoutItem,
} from "./model";

const item = (id: string, x: number, y: number, w: number, h: number): LayoutItem => ({
  id,
  type: "trend",
  x,
  y,
  w,
  h,
});
const pos = (items: LayoutItem[], id: string) => {
  const i = items.find((it) => it.id === id)!;
  return [i.x, i.y, i.w, i.h];
};

describe("pixel snapping", () => {
  it("computes column width and spans", () => {
    expect(columnWidth(1200 + 0, 12, 16)).toBeCloseTo((1200 - 176) / 12);
    expect(spanPx(1, 50, 16)).toBe(50);
    expect(spanPx(3, 50, 16)).toBe(182);
  });
  it("snaps a drag distance to whole cells", () => {
    expect(snapDelta(0, 50, 16)).toBe(0);
    expect(snapDelta(32, 50, 16)).toBe(0);
    expect(snapDelta(34, 50, 16)).toBe(1);
    expect(snapDelta(-100, 50, 16)).toBe(-2);
  });
});

describe("collision and compaction", () => {
  it("detects overlap but not touching edges or self", () => {
    expect(collides(item("a", 0, 0, 6, 4), item("b", 6, 0, 6, 4))).toBe(false);
    expect(collides(item("a", 0, 0, 6, 4), item("b", 5, 3, 6, 4))).toBe(true);
    expect(collides(item("a", 0, 0, 6, 4), item("a", 0, 0, 6, 4))).toBe(false);
  });
  it("floats items up and removes gaps", () => {
    const out = compact([item("a", 0, 5, 6, 4), item("b", 6, 9, 6, 4)]);
    expect(pos(out, "a")).toEqual([0, 0, 6, 4]);
    expect(pos(out, "b")).toEqual([6, 0, 6, 4]);
  });
  it("resolves overlaps by pushing the later item down", () => {
    const out = compact([item("a", 0, 0, 6, 4), item("b", 3, 0, 6, 4)]);
    expect(hasOverlap(out)).toBe(false);
    expect(pos(out, "b")[1]).toBe(4);
  });
  it("does not mutate its input", () => {
    const input = [item("a", 0, 5, 6, 4)];
    compact(input);
    expect(input[0]!.y).toBe(5);
  });
  it("lets a priority item keep its slot and pushes others below it", () => {
    const items = [item("a", 0, 0, 6, 4), item("b", 0, 4, 6, 4)];
    const out = compact([{ ...items[1]!, y: 0 }, items[0]!], ["b"]);
    expect(pos(out, "b")[1]).toBe(0);
    expect(pos(out, "a")[1]).toBe(4);
  });
});

describe("moveItem", () => {
  it("clamps into the grid and never overlaps", () => {
    const base = [item("a", 0, 0, 6, 4), item("b", 6, 0, 6, 4)];
    const out = moveItem(base, "a", 99, -5);
    expect(pos(out, "a")[0]).toBe(GRID_COLS - 6);
    expect(pos(out, "a")[1]).toBe(0);
    expect(hasOverlap(out)).toBe(false);
  });
  it("dropping onto another item pushes it down", () => {
    const base = [item("a", 0, 0, 6, 4), item("b", 6, 0, 6, 4)];
    const out = moveItem(base, "a", 6, 0);
    expect(pos(out, "a")).toEqual([6, 0, 6, 4]);
    expect(pos(out, "b")).toEqual([6, 4, 6, 4]);
    expect(hasOverlap(out)).toBe(false);
  });
  it("ignores unknown ids", () => {
    const base = [item("a", 0, 0, 6, 4)];
    expect(moveItem(base, "zzz", 3, 3)).toEqual(base);
  });
});

describe("resizeItem", () => {
  it("clamps to the type's min and max", () => {
    const base = [item("a", 0, 0, 6, 6)];
    const def = PANEL_DEFS.trend;
    expect(pos(resizeItem(base, "a", 1, 1), "a").slice(2)).toEqual([def.minW, def.minH]);
    expect(pos(resizeItem(base, "a", 50, 50), "a").slice(2)).toEqual([def.maxW, def.maxH]);
  });
  it("keeps the panel inside the right edge", () => {
    const base = [item("a", 8, 0, 4, 6)];
    const out = resizeItem(base, "a", 8, 6);
    expect(pos(out, "a")).toEqual([4, 0, 8, 6]);
  });
  it("pushes neighbours down when growing", () => {
    const base = [item("a", 0, 0, 6, 4), item("b", 0, 4, 6, 4)];
    const out = resizeItem(base, "a", 6, 6);
    expect(pos(out, "b")[1]).toBe(6);
  });
  it("clampItem respects per-type limits", () => {
    const c = clampItem({ id: "x", type: "custom", x: 10, y: -3, w: 99, h: 0 });
    expect(c).toMatchObject({ x: 0, y: 0, w: PANEL_DEFS.custom.maxW, h: PANEL_DEFS.custom.minH });
  });
});

describe("add and remove", () => {
  it("hides a panel and offers it again", () => {
    const items = removeItem(defaultLayout().items, "trend");
    expect(items.some((i) => i.id === "trend")).toBe(false);
    expect(hasOverlap(items)).toBe(false);
    expect(addablePanels(items)).toEqual(["trend"]);
  });
  it("re-adds at the bottom at the default size, once", () => {
    const hidden = removeItem(defaultLayout().items, "trend");
    const again = addPanel(hidden, "trend");
    const t = again.find((i) => i.id === "trend")!;
    expect([t.w, t.h]).toEqual([PANEL_DEFS.trend.defaultW, PANEL_DEFS.trend.defaultH]);
    expect(hasOverlap(again)).toBe(false);
    expect(addPanel(again, "trend")).toHaveLength(again.length);
  });
  it("custom panels get unique ids and keep their config", () => {
    let items = defaultLayout().items;
    items = addPanel(items, "custom", { query: "q1" });
    items = addPanel(items, "custom", { query: "q2" });
    const customs = items.filter((i) => i.type === "custom");
    expect(new Set(customs.map((c) => c.id)).size).toBe(2);
    expect(customs.map((c) => c.config)).toEqual(expect.arrayContaining([{ query: "q1" }, { query: "q2" }]));
    expect(addablePanels(items)).not.toContain("custom");
  });
});

describe("default layout", () => {
  it("is valid, non-overlapping and round-trips", () => {
    expect(hasOverlap(DEFAULT_LAYOUT.items)).toBe(false);
    expect(parseLayout(serializeLayout(defaultLayout()))).toEqual(defaultLayout());
    for (const i of DEFAULT_LAYOUT.items) expect(clampItem(i)).toEqual(i);
  });
  it("mirrors today's arrangement", () => {
    const by = Object.fromEntries(DEFAULT_LAYOUT.items.map((i) => [i.id, i]));
    expect(by["category-spend"]).toMatchObject({ x: 0, w: 12 });
    expect(by.trend!.y).toBe(by["period-compare"]!.y);
    expect(by["top-merchants"]!.y).toBe(by["by-user"]!.y);
  });
});

describe("parseLayout", () => {
  it("rejects non-layouts", () => {
    for (const bad of [null, undefined, 5, "x", [], {}, { items: "no" }]) expect(parseLayout(bad)).toBeNull();
  });
  it("drops unknown types, bad and duplicate ids, and second singletons", () => {
    const out = parseLayout({
      version: 1,
      items: [
        { id: "trend", type: "trend", x: 0, y: 0, w: 6, h: 6 },
        { id: "trend", type: "trend", x: 6, y: 0, w: 6, h: 6 },
        { id: "gone", type: "removed-panel", x: 0, y: 6, w: 6, h: 6 },
        { id: 7, type: "trend", x: 0, y: 0, w: 3, h: 3 },
        { id: "trend-2", type: "trend", x: 0, y: 0, w: 3, h: 3 },
        "junk",
        { id: "c1", type: "custom", x: 0, y: 6, w: 6, h: 6, config: { a: 1 } },
      ],
    })!;
    expect(out.items.map((i) => i.id).sort()).toEqual(["c1", "trend"]);
    expect(out.items.find((i) => i.id === "c1")!.config).toEqual({ a: 1 });
  });
  it("clamps wild sizes, fills missing fields and de-overlaps", () => {
    const out = parseLayout({
      version: 99,
      items: [
        { id: "trend", type: "trend", x: 50, y: -4, w: 100, h: 0.2 },
        { id: "top-merchants", type: "top-merchants" },
        { id: "by-user", type: "by-user", x: 0, y: 0, w: 6, h: 6 },
      ],
    })!;
    expect(hasOverlap(out.items)).toBe(false);
    for (const i of out.items) expect(clampItem(i)).toEqual(i);
  });
  it("keeps an intentionally empty layout", () => {
    expect(parseLayout({ version: 1, items: [] })).toEqual({ version: 1, items: [] });
  });
  it("layoutsEqual ignores order and extra fields", () => {
    const a = defaultLayout();
    const b = { ...defaultLayout(), items: [...defaultLayout().items].reverse() };
    expect(layoutsEqual(a, b)).toBe(true);
    expect(layoutsEqual(a, { ...a, items: a.items.slice(1) })).toBe(false);
  });
});

describe("custom panel helpers", () => {
  const custom = (id: string, y: number, config?: Record<string, unknown>): LayoutItem => ({
    id,
    type: "custom",
    x: 0,
    y,
    w: 6,
    h: 4,
    ...(config ? { config } : {}),
  });

  it("addPanel takes a size, clamped to the type's limits", () => {
    const added = addPanel([], "custom", { v: 1 }, { w: 4, h: 4 }).find((i) => i.type === "custom")!;
    expect(added).toMatchObject({ w: 4, h: 4 });
    const big = addPanel([], "custom", { v: 1 }, { w: 99, h: 99 }).find((i) => i.type === "custom")!;
    expect(big).toMatchObject({ w: PANEL_DEFS.custom.maxW, h: PANEL_DEFS.custom.maxH });
  });

  it("setItemConfig replaces only that item's config", () => {
    const items = [custom("c1", 0, { a: 1 }), custom("c2", 4, { b: 2 })];
    const next = setItemConfig(items, "c1", { a: 9 });
    expect(next.find((i) => i.id === "c1")!.config).toEqual({ a: 9 });
    expect(next.find((i) => i.id === "c2")!.config).toEqual({ b: 2 });
    expect(setItemConfig(items, "nope", {})).toEqual(items);
  });

  it("duplicateItem copies a custom panel under the original with a fresh id", () => {
    const items = [custom("c1", 0, { title: "A" }), custom("c2", 4, { title: "B" })];
    const next = duplicateItem(items, "c1", { title: "A (copy)" });
    expect(next).toHaveLength(3);
    const copy = next.find((i) => i.id !== "c1" && i.id !== "c2")!;
    expect(copy).toMatchObject({ type: "custom", w: 6, h: 4, config: { title: "A (copy)" } });
    expect(copy.y).toBe(4);
    expect(next.find((i) => i.id === "c2")!.y).toBe(8);
    expect(hasOverlap(next)).toBe(false);
    expect(new Set(next.map((i) => i.id)).size).toBe(3);
  });

  it("duplicateItem keeps the config when none is given, and refuses singletons and unknown ids", () => {
    const next = duplicateItem([custom("c1", 0, { title: "A" })], "c1");
    expect(next.map((i) => i.config)).toEqual([{ title: "A" }, { title: "A" }]);
    expect(duplicateItem(defaultLayout().items, "trend")).toHaveLength(defaultLayout().items.length);
    expect(duplicateItem([], "x")).toEqual([]);
  });

  it("parseLayout keeps unknown config keys but drops a config that is oversized or not an object", () => {
    const config = { v: 7, expr: "x", future: { nested: [1, 2, 3] } };
    const huge = { v: 1, expr: "y".repeat(MAX_CONFIG_CHARS) };
    const parsed = parseLayout({
      version: 1,
      items: [
        { id: "c1", type: "custom", x: 0, y: 0, w: 6, h: 4, config },
        { id: "c2", type: "custom", x: 6, y: 0, w: 6, h: 4, config: huge },
        { id: "c3", type: "custom", x: 0, y: 4, w: 6, h: 4, config: "text" },
        { id: "c4", type: "custom", x: 6, y: 4, w: 6, h: 4, config: [1] },
      ],
    })!;
    const byId = Object.fromEntries(parsed.items.map((i) => [i.id, i]));
    expect(byId.c1!.config).toEqual(config);
    expect(byId.c2).toBeDefined();
    expect(byId.c2!.config).toBeUndefined();
    expect(byId.c3!.config).toBeUndefined();
    expect(byId.c4!.config).toBeUndefined();
  });
});

describe("growToContent", () => {
  const base = [item("a", 0, 0, 6, 4), item("b", 6, 0, 6, 4), item("c", 0, 4, 12, 3)];
  it("converts a content height to the rows that show it", () => {
    expect(rowsForHeight(0)).toBe(0);
    expect(rowsForHeight(spanPx(4, ROW_HEIGHT))).toBe(4);
    expect(rowsForHeight(spanPx(4, ROW_HEIGHT) + 1)).toBe(5);
    expect(rowsForHeight(ROW_HEIGHT + GRID_GAP)).toBe(2);
    expect(rowsForHeight(Number.NaN)).toBe(0);
  });
  it("grows a panel to fit and pushes the panels below it down", () => {
    const out = growToContent(base, { a: spanPx(7, ROW_HEIGHT) });
    expect(pos(out, "a")).toEqual([0, 0, 6, 7]);
    expect(pos(out, "b")).toEqual([6, 0, 6, 4]);
    expect(pos(out, "c")[1]).toBe(7);
    expect(hasOverlap(out)).toBe(false);
  });
  it("lets a panel beside a taller one move up again (re-compacts)", () => {
    const out = growToContent([item("a", 0, 0, 6, 4), item("b", 6, 0, 6, 4), item("d", 6, 4, 6, 2)], { a: spanPx(8, ROW_HEIGHT) });
    expect(pos(out, "d")[1]).toBe(4);
  });
  it("never shrinks below the saved height, and ignores panels that report nothing", () => {
    const out = growToContent(base, { a: 10, b: spanPx(4, ROW_HEIGHT) });
    expect(out.map((i) => i.h).sort()).toEqual([3, 4, 4]);
    expect(growToContent(base, {})).toEqual(base);
  });
  it("does not mutate the saved layout and is stable once grown", () => {
    const saved = base.map((i) => ({ ...i }));
    const first = growToContent(saved, { a: spanPx(9, ROW_HEIGHT) });
    expect(saved).toEqual(base);
    // Feeding the same measurement again (after the panel grew) changes nothing: no feedback loop.
    expect(growToContent(saved, { a: spanPx(9, ROW_HEIGHT) })).toEqual(first);
  });
  it("caps how far a panel may grow", () => {
    const out = growToContent(base, { a: 1_000_000 });
    expect(pos(out, "a")[3]).toBe(MAX_GROWN_ROWS);
  });
});
