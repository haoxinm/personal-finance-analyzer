import { act, render } from "@testing-library/react";
import * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DashboardGrid } from "./grid";
import type { LayoutItem } from "./model";
import { useContainerWidth } from "./use-container-width";

interface Instance {
  callback: () => void;
  observed: Set<Element>;
  disconnected: boolean;
}
let instances: Instance[] = [];
const widths = new WeakMap<Element, number>();

class FakeResizeObserver {
  inst: Instance;
  constructor(callback: () => void) {
    this.inst = { callback, observed: new Set(), disconnected: false };
    instances.push(this.inst);
  }
  observe(el: Element) {
    this.inst.observed.add(el);
  }
  unobserve(el: Element) {
    this.inst.observed.delete(el);
  }
  disconnect() {
    this.inst.observed.clear();
    this.inst.disconnected = true;
  }
}

const live = () => instances.filter((i) => !i.disconnected && i.observed.size > 0);
const resize = (el: Element, px: number) => {
  widths.set(el, px);
  act(() => {
    for (const i of live()) if (i.observed.has(el)) i.callback();
  });
};

beforeEach(() => {
  instances = [];
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    return widths.get(this) ?? 0;
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function Probe({ wide }: { wide: boolean }) {
  const ref = React.useRef<HTMLDivElement>(null);
  const width = useContainerWidth(ref);
  // Different element types per branch: the ref object stays the same, its element does not.
  return (
    <>
      <span data-testid="w">{width}</span>
      {wide ? <section ref={ref} data-testid="box" /> : <div ref={ref} data-testid="box" />}
    </>
  );
}

describe("useContainerWidth", () => {
  it("follows the live element when the ref moves (narrow -> wide -> narrow)", () => {
    const { rerender, getByTestId } = render(<Probe wide={false} />);
    const narrow1 = getByTestId("box");
    expect(live().flatMap((i) => [...i.observed])).toEqual([narrow1]);
    resize(narrow1, 300);
    expect(getByTestId("w")).toHaveTextContent("300");

    rerender(<Probe wide />);
    const wide = getByTestId("box");
    expect(wide).not.toBe(narrow1);
    expect(live().flatMap((i) => [...i.observed])).toEqual([wide]);
    resize(wide, 900);
    expect(getByTestId("w")).toHaveTextContent("900");

    rerender(<Probe wide={false} />);
    const narrow2 = getByTestId("box");
    expect(live().flatMap((i) => [...i.observed])).toEqual([narrow2]);
    resize(narrow2, 320);
    expect(getByTestId("w")).toHaveTextContent("320");
  });

  it("does not recreate the observer while the element stays the same, and disconnects on unmount", () => {
    const { rerender, unmount } = render(<Probe wide />);
    const count = instances.length;
    rerender(<Probe wide />);
    rerender(<Probe wide />);
    expect(instances.length).toBe(count);
    unmount();
    expect(live()).toEqual([]);
  });
});

describe("DashboardGrid width across stacked <-> grid", () => {
  const items: LayoutItem[] = [{ id: "a", type: "trend", x: 0, y: 0, w: 6, h: 4 }];
  const grid = (stacked: boolean) => (
    <DashboardGrid
      items={items}
      editing={false}
      stacked={stacked}
      onChange={() => {}}
      onHide={() => {}}
      titleFor={() => "A"}
      renderPanel={() => <div />}
    />
  );
  it("keeps observing the container after switching modes", () => {
    const { rerender, getByTestId } = render(grid(true));
    const stacked = getByTestId("dashboard-grid");
    expect(live().flatMap((i) => [...i.observed])).toContain(stacked);
    rerender(grid(false));
    const gridEl = getByTestId("dashboard-grid");
    expect(gridEl).not.toBe(stacked);
    const observed = live().flatMap((i) => [...i.observed]);
    expect(observed).toContain(gridEl);
    expect(observed).not.toContain(stacked);
    resize(gridEl, 1200);
    expect(gridEl.querySelector("[data-panel-id]")).not.toBeNull();
  });
});
