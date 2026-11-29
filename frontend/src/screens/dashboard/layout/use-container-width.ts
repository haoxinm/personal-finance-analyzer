import * as React from "react";

/**
 * The element's content width in px (0 until measured).
 *
 * `ref.current` can change without the ref object changing (a component renders the ref'd element
 * in different branches, or only after loading), so the check runs after every commit: when the
 * live element differs from the one being observed, the observer moves to it and the width is
 * re-read. A commit with the same element does nothing.
 */
export function useContainerWidth(ref: React.RefObject<HTMLElement>): number {
  const [width, setWidth] = React.useState(0);
  const observed = React.useRef<HTMLElement | null>(null);
  const observer = React.useRef<ResizeObserver | null>(null);

  // No dependency list on purpose: see above.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  React.useLayoutEffect(() => {
    const el = ref.current;
    if (el === observed.current) return;
    observer.current?.disconnect();
    observer.current = null;
    observed.current = el;
    if (!el) return;
    setWidth(el.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    observer.current = new ResizeObserver(() => setWidth(el.clientWidth));
    observer.current.observe(el);
  });

  React.useLayoutEffect(
    () => () => {
      observer.current?.disconnect();
      observer.current = null;
      observed.current = null;
    },
    [],
  );
  return width;
}
