"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Overflow-edge attributes for a plain scrolling element, under the same names
 * Base UI's ScrollArea puts on its root (`data-overflow-y-start`,
 * `data-overflow-y-end`), so `.scroll-fade` styles both kinds of scroller.
 * Spread `props` on the element that scrolls.
 */
export function useScrollOverflowEdges<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [edges, setEdges] = useState({ start: false, end: false });
  const measure = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const start = el.scrollTop > 0;
    const end = el.scrollTop + el.clientHeight < el.scrollHeight - 1;
    setEdges((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const resize = new ResizeObserver(measure);
    const observeChildren = () => {
      resize.disconnect();
      resize.observe(el);
      for (const child of el.children) resize.observe(child);
      measure();
    };
    // Children come and go (sidebar panes mount with their mode), and a new
    // child changes scrollHeight without resizing the scroller itself.
    const mutations = new MutationObserver(observeChildren);
    mutations.observe(el, { childList: true });
    observeChildren();
    return () => {
      resize.disconnect();
      mutations.disconnect();
    };
  }, [measure]);
  return {
    ref,
    onScroll: measure,
    "data-overflow-y-start": edges.start ? "" : undefined,
    "data-overflow-y-end": edges.end ? "" : undefined,
  };
}
