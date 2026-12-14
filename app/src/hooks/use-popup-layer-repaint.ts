"use client";

import { useCallback, type Ref, type RefCallback } from "react";
import { attachPopupLayerRepaint } from "@/lib/popup-layer-repaint";

/** Hand `node` to a caller's ref, returning the cleanup React 19 expects. */
export function assignRef<T>(ref: Ref<T> | undefined, node: T): () => void {
  if (typeof ref === "function") {
    const cleanup = ref(node);
    return typeof cleanup === "function"
      ? cleanup
      : () => {
          ref(null);
        };
  }
  if (ref) {
    ref.current = node;
    return () => {
      ref.current = null;
    };
  }
  return () => undefined;
}

/**
 * Callback ref for a Base UI `*.Popup` that repaints its positioner on mount and
 * on resize, so iOS Safari hit-tests taps against where the popup is painted.
 * See `attachPopupLayerRepaint`. `ref` is the caller's own ref, forwarded.
 */
export function usePopupLayerRepaint<T extends HTMLElement>(ref?: Ref<T>): RefCallback<T> {
  return useCallback(
    (node: T | null) => {
      if (!node) return;
      const unforward = assignRef(ref, node);
      const detach = attachPopupLayerRepaint(node);
      return () => {
        detach();
        unforward();
      };
    },
    [ref],
  );
}
