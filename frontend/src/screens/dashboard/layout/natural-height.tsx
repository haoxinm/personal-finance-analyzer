import * as React from "react";

import { PanelMeasureContext } from "./panel-measure";

/**
 * Wraps content that has a height of its own (a list, a table, a handful of numbers), so the
 * Overview grid can grow the panel to fit it instead of scrolling inside the card. It must sit
 * directly in the card's content box, and its content must not fill the parent (`h-full`): the
 * wrapper is sized by its content, so what is measured is the content, never the stretched box.
 * Charts, which fill whatever they are given, are not wrapped.
 *
 * The panel's natural height is the card's chrome (header, paddings) plus the wrapper's height.
 * The chrome is the card height minus the content box, which does not depend on how tall the card
 * currently is, so growing the panel cannot change what is reported (no resize loop).
 */
export function NaturalHeight({ children }: { children: React.ReactNode }) {
  const measure = React.useContext(PanelMeasureContext);
  const ref = React.useRef<HTMLDivElement>(null);
  React.useLayoutEffect(() => {
    const el = ref.current;
    const box = el?.parentElement;
    const panel = el?.closest<HTMLElement>("[data-panel-id]");
    if (!measure || !el || !box || !panel || typeof ResizeObserver === "undefined") return;
    let last: number | null = null;
    const update = () => {
      const style = getComputedStyle(box);
      const pad = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
      const contentBox = box.clientHeight - (Number.isFinite(pad) ? pad : 0);
      const chrome = panel.getBoundingClientRect().height - contentBox;
      const natural = Math.ceil(chrome + el.getBoundingClientRect().height);
      if (Number.isFinite(natural) && natural !== last) {
        last = natural;
        measure.report(natural);
      }
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    observer.observe(panel);
    return () => {
      observer.disconnect();
      measure.report(null);
    };
  }, [measure]);
  return <div ref={ref}>{children}</div>;
}
