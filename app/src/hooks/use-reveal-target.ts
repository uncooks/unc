"use client";

import { useMemo } from "react";

/** Reveal inside one scroller, never moving the drawer shell or the page behind it. */
export function revealInNearestScroller(target: HTMLElement, block: "start" | "center"): void {
  for (let parent = target.parentElement; parent; parent = parent.parentElement) {
    if (!/^(auto|scroll)$/.test(getComputedStyle(parent).overflowY)) continue;
    const targetBox = target.getBoundingClientRect();
    const parentBox = parent.getBoundingClientRect();
    const margin = Number.parseFloat(getComputedStyle(target).scrollMarginTop) || 0;
    const offset =
      targetBox.top -
      parentBox.top -
      parent.clientTop -
      (block === "center" ? (parent.clientHeight - targetBox.height) / 2 : margin);
    parent.scrollTop += offset;
    return;
  }
}

/** A request survives node replacement; a new target creates a new request. */
export function createRevealRequest(
  targetKey: string | null | undefined,
  block: "start" | "center",
): (node: HTMLElement | null) => void {
  let consumed = false;
  return (node) => {
    if (!node || targetKey == null || consumed) return;
    consumed = true;
    revealInNearestScroller(node, block);
  };
}

/** Consume the deep link once, even when live updates replace its DOM node. */
export function useRevealTarget(
  targetKey: string | null | undefined,
  block: "start" | "center" = "center",
): (node: HTMLElement | null) => void {
  return useMemo(() => createRevealRequest(targetKey, block), [targetKey, block]);
}
