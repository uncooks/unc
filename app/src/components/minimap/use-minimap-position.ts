"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * One stop on a minimap, drawn as a neutral line: a turn or key point in the
 * task chat, a section in a document.
 */
export interface MinimapMark {
  id: string;
  title: string;
  detail: string;
}

/** Row attribute the minimap finds a mark's frame by when the host gives no `markOffset`. */
export const MARK_ATTR = "data-mark-id";

/** Distance between tick centres; each tick's hit target is the full pitch. */
export const PITCH_PX = 10;
/** The tick strip takes at most this share of the scroller's extent. */
const STRIP_SHARE = 0.5;
/** A mark is the one being read once its top has passed this share of the viewport. */
const READING_LINE = 1 / 3;
/** Within this many px of an end counts as being there. */
const EDGE_SLACK = 8;

/** A `ScrollArea`'s scrollbar, rendered beside its viewport. */
const SCROLLBAR = '[data-slot="scroll-area-scrollbar"]';

/** The content counts as settled after this long without a resize… */
const SETTLE_QUIET_MS = 250;
/** …or after this long regardless. */
const SETTLE_MAX_MS = 1500;

export interface MinimapPosition {
  active: number;
  atTop: boolean;
  atBottom: boolean;
  capacity: number;
}

/**
 * Where the reader is among a scroller's marks: which one is being read,
 * whether the scroller sits at either end, and the slice of ticks a strip has
 * room for around the active one.
 *
 * It only reads the scroller. Every move belongs to the host, which knows how
 * its own scroller has to be driven; `pin` holds the mark a tick click jumped
 * to.
 */
export function useMinimapPosition({
  marks,
  viewportOf,
  contentOf,
  markOffset,
  extent,
}: {
  marks: readonly MinimapMark[];
  viewportOf: () => HTMLElement | null;
  contentOf: () => HTMLElement | null;
  /** A mark's top in the scroller's content coordinates; without it, `MARK_ATTR` rows are measured. */
  markOffset?: (id: string) => number | undefined;
  /** The length, in px, the strip lays its ticks along. */
  extent: (viewport: HTMLElement) => number;
}) {
  const [pos, setPos] = useState<MinimapPosition>({
    active: -1,
    atTop: true,
    atBottom: true,
    capacity: 0,
  });
  /**
   * The mark last jumped to. It stays the active one until the reader scrolls
   * by hand: the reading line would otherwise pick whichever mark sits close
   * below it, and the line you clicked would not be the one lit.
   */
  const pinnedRef = useRef<string | null>(null);
  /**
   * Hidden until the content stops reflowing. Caught-up is not settled:
   * prose and editors keep resizing for a while after the last row lands,
   * and the active line hopped between marks in full view while they did.
   */
  const [settled, setSettled] = useState(false);
  // From mount, not from the measuring effect: that one re-runs on every new
  // mark, and a stream that never goes quiet would push this back forever.
  useEffect(() => {
    const cap = setTimeout(() => {
      setSettled(true);
    }, SETTLE_MAX_MS);
    return () => {
      clearTimeout(cap);
    };
  }, []);

  const measure = useCallback(() => {
    const vp = viewportOf();
    const content = contentOf();
    if (!vp || !content) return;
    const indexById = new Map(marks.map((m, i) => [m.id, i]));
    const pinned = pinnedRef.current == null ? undefined : indexById.get(pinnedRef.current);
    const atTop = vp.scrollTop <= EDGE_SLACK;
    const atBottom = vp.scrollHeight - vp.clientHeight - vp.scrollTop <= EDGE_SLACK;
    // Above every mark (a task header, the first reply) the first one is still
    // the nearest; lighting nothing there blinked the strip dark on the way up.
    let active = pinned ?? (marks.length > 0 ? 0 : -1);
    // At an end, that end's mark is the one being read: the last turn's reply
    // is often too short to carry its mark up to the reading line, and that
    // left the one before it lit while sitting at the bottom.
    if (pinned == null && atBottom !== atTop) {
      active = atBottom ? marks.length - 1 : 0;
    } else if (pinned == null && markOffset) {
      const line = vp.scrollTop + vp.clientHeight * READING_LINE;
      for (let i = 0; i < marks.length; i++) {
        const mark = marks[i];
        if (!mark) continue;
        const offset = markOffset(mark.id);
        if (offset === undefined) continue;
        if (offset > line) break;
        active = i;
      }
    } else if (pinned == null) {
      const line = vp.getBoundingClientRect().top + vp.clientHeight * READING_LINE;
      for (const el of content.querySelectorAll<HTMLElement>(`[${MARK_ATTR}]`)) {
        const i = indexById.get(el.getAttribute(MARK_ATTR) ?? "");
        if (i == null) continue;
        if (el.getBoundingClientRect().top > line) break;
        active = i;
      }
    }
    const next: MinimapPosition = {
      active,
      atTop,
      atBottom,
      capacity: Math.max(3, Math.floor((extent(vp) * STRIP_SHARE) / PITCH_PX)),
    };
    setPos((prev) =>
      prev.active === next.active &&
      prev.atTop === next.atTop &&
      prev.atBottom === next.atBottom &&
      prev.capacity === next.capacity
        ? prev
        : next,
    );
  }, [viewportOf, contentOf, marks, markOffset, extent]);

  useEffect(() => {
    const vp = viewportOf();
    const content = contentOf();
    if (!vp || !content) return;
    let raf = 0;
    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        measure();
      });
    };
    // A hand scroll releases the pin. On the scroller's parent for the same
    // reason `ChatTranscript` listens there: the scrollbar is a sibling of
    // the viewport.
    const release = () => {
      if (pinnedRef.current == null) return;
      pinnedRef.current = null;
      schedule();
    };
    const gestureTarget = vp.parentElement ?? vp;
    const gestures = ["wheel", "touchstart", "keydown"] as const;
    for (const type of gestures) gestureTarget.addEventListener(type, release, { passive: true });
    // A press on a ScrollArea's own bar, a sibling of the viewport, is a
    // hand scroll, and so is one in the gutter a classic native bar takes
    // outside the scroller's client box: its paging scroll can start only
    // after the press ends. Any other press on the scroller itself lands on
    // its padding or on an overlay native bar: a hand scroll only if the
    // scroller moves before it ends. Anywhere else a press is a click — a
    // tick's among them. On the window, captured, so every press ends a held
    // one and a bar that handles its own drag cannot stop it arriving.
    let pressedOnScroller = false;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      const bar = target instanceof Element ? target.closest(SCROLLBAR) : null;
      const onNativeGutter =
        target === vp && (event.offsetX >= vp.clientWidth || event.offsetY >= vp.clientHeight);
      if (bar?.parentElement === gestureTarget || onNativeGutter) release();
      pressedOnScroller = target === vp;
    };
    const onPointerUp = () => {
      pressedOnScroller = false;
    };
    const onScroll = () => {
      if (pressedOnScroller) release();
      schedule();
    };
    const pressOptions = { capture: true, passive: true } as const;
    window.addEventListener("pointerdown", onPointerDown, pressOptions);
    window.addEventListener("pointerup", onPointerUp, pressOptions);
    window.addEventListener("pointercancel", onPointerUp, pressOptions);
    // Settled = no resize for SETTLE_QUIET_MS (the mount-time cap is above).
    let quiet: ReturnType<typeof setTimeout> | undefined;
    const armSettle = () => {
      clearTimeout(quiet);
      quiet = setTimeout(() => {
        setSettled(true);
      }, SETTLE_QUIET_MS);
    };
    measure();
    armSettle();
    vp.addEventListener("scroll", onScroll, { passive: true });
    const ro = new ResizeObserver(() => {
      schedule();
      armSettle();
    });
    ro.observe(content);
    ro.observe(vp);
    return () => {
      clearTimeout(quiet);
      cancelAnimationFrame(raf);
      for (const type of gestures) gestureTarget.removeEventListener(type, release);
      window.removeEventListener("pointerdown", onPointerDown, pressOptions);
      window.removeEventListener("pointerup", onPointerUp, pressOptions);
      window.removeEventListener("pointercancel", onPointerUp, pressOptions);
      vp.removeEventListener("scroll", onScroll);
      ro.disconnect();
    };
  }, [viewportOf, contentOf, measure]);

  /** Holds `id` as the active mark until the next hand scroll. */
  const pin = useCallback((id: string) => {
    pinnedRef.current = id;
  }, []);
  /** Lets the reading line decide again. */
  const unpin = useCallback(() => {
    pinnedRef.current = null;
  }, []);

  // The slice of ticks around the mark being read; it follows the reader.
  const count = Math.min(marks.length, pos.capacity);
  const anchor = pos.active < 0 ? 0 : pos.active;
  const start = Math.min(Math.max(0, anchor - Math.floor(count / 2)), marks.length - count);
  const visible = marks.slice(start, start + count);

  return { pos, settled, start, visible, pin, unpin, measure };
}
