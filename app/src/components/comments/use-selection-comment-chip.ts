"use client";

import { useCallback, useEffect, useRef } from "react";

export interface PickedSelection {
  range: Range;
  quote: string;
}

/**
 * The "Comment" chip lifecycle of a text-selection review surface.
 *
 * Selecting never authors: copy and browser find-in-page (which moves the
 * document selection per typed letter) must leave the content alone. A
 * settled selection inside `contentRoot` (mouse release; touch immediately;
 * any other change after ~200ms) is retained as a cloned Range and handed to
 * `place`, which positions the chip (or hides it, on null). No chip while the
 * mouse is held.
 *
 * The chip itself carries `data-selection-comment-chip` (a press on it is not
 * a new selection gesture), commits on `onPointerDown` (after
 * `preventDefault`, before the press can collapse the selection) and on
 * `onClick` (Enter/Space on a focused chip). `commitChip` takes the live
 * selection or, once focus or the press collapsed it, the retained clone.
 * `commit` reports whether the host accepted it; only then is the selection
 * consumed — the retained Range, the chip and the native selection cleared
 * synchronously — so the click following a pointerdown commit finds nothing,
 * and a refused one (an upload holding the surface) keeps everything.
 */
export function useSelectionCommentChip({
  enabled,
  contentRoot,
  observe,
  place,
  commit,
}: {
  enabled: boolean;
  /** Both ends of a selection must lie inside it. */
  contentRoot: HTMLElement | null;
  /** Further elements whose resize re-places a shown chip. */
  observe?: HTMLElement | null;
  place: (range: Range | null) => void;
  commit: (picked: PickedSelection) => boolean;
}): { commitChip: () => void; reposition: () => void } {
  const chipRange = useRef<Range | null>(null);
  const placeRef = useRef(place);
  const commitRef = useRef(commit);
  useEffect(() => {
    placeRef.current = place;
    commitRef.current = commit;
  });

  /** The current selection when it lies within `contentRoot`. */
  const liveSelection = useCallback((): PickedSelection | null => {
    if (!contentRoot) return null;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
    const range = selection.getRangeAt(0);
    if (!contentRoot.contains(range.startContainer) || !contentRoot.contains(range.endContainer))
      return null;
    const quote = selection.toString().trim();
    if (!quote || range.getBoundingClientRect().height === 0) return null;
    return { range, quote };
  }, [contentRoot]);

  const commitChip = useCallback(() => {
    const live = liveSelection();
    const range = live?.range ?? chipRange.current;
    if (!range) return;
    const quote = live?.quote ?? range.toString().trim();
    if (!quote) return;
    if (!commitRef.current({ range, quote })) return;
    chipRange.current = null;
    placeRef.current(null);
    window.getSelection()?.removeAllRanges();
  }, [liveSelection]);

  const reposition = useCallback(() => {
    if (chipRange.current) placeRef.current(chipRange.current);
  }, []);

  useEffect(() => {
    if (!enabled || !contentRoot) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A held mouse is still choosing: the chip appears on release.
    let held = false;
    let touch = false;
    const sync = () => {
      const picked = liveSelection();
      chipRange.current = picked ? picked.range.cloneRange() : null;
      placeRef.current(chipRange.current);
    };
    const selectionChanged = () => {
      clearTimeout(timer);
      if (held) return;
      if (touch) {
        sync();
        return;
      }
      timer = setTimeout(sync, 200);
    };
    const pointerDown = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest("[data-selection-comment-chip]"))
        return;
      touch = event.pointerType === "touch";
      held = !touch && event.button === 0;
      if (held) {
        clearTimeout(timer);
        chipRange.current = null;
        placeRef.current(null);
      }
    };
    const pointerUp = () => {
      if (!held) return;
      held = false;
      clearTimeout(timer);
      // After the browser finalizes the selection for this release.
      timer = setTimeout(sync, 0);
    };
    const resized = () => {
      if (chipRange.current) placeRef.current(chipRange.current);
    };
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(resized) : null;
    observer?.observe(contentRoot);
    if (observe) observer?.observe(observe);
    window.visualViewport?.addEventListener("resize", resized);
    document.addEventListener("selectionchange", selectionChanged);
    document.addEventListener("pointerdown", pointerDown, true);
    document.addEventListener("pointerup", pointerUp, true);
    document.addEventListener("pointercancel", pointerUp, true);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("selectionchange", selectionChanged);
      document.removeEventListener("pointerdown", pointerDown, true);
      document.removeEventListener("pointerup", pointerUp, true);
      document.removeEventListener("pointercancel", pointerUp, true);
      observer?.disconnect();
      window.visualViewport?.removeEventListener("resize", resized);
    };
  }, [enabled, contentRoot, observe, liveSelection]);

  return { commitChip, reposition };
}
