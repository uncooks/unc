"use client";

import { useEffect, useRef } from "react";
import { isPointerDragActive } from "@/lib/pointer-drag";

// How close to a screen edge a touch must start to count as an edge-open swipe.
const EDGE_PX = 32;
// Movement (px) before an ambiguous gesture locks into drag vs. scroll.
const ACTIVATION_PX = 6;
// Release velocity (px/ms) in the opening/closing direction that settles the
// drawer regardless of how far it was dragged (a "fling").
const FLING_VELOCITY = 0.35;

/** Which drawer a gesture is driving and in which direction. */
type Mode = "open-left" | "open-right" | "close-left" | "close-right";

type Side = "left" | "right";

function modeSide(mode: Mode): Side {
  return mode === "open-left" || mode === "close-left" ? "left" : "right";
}

/**
 * Sign of the horizontal delta that *opens* the drawer for a side: the left
 * drawer opens as the finger moves right (+1); the right drawer opens as the
 * finger moves left (−1).
 */
function openingSign(side: Side): 1 | -1 {
  return side === "left" ? 1 : -1;
}

/**
 * Decide whether a released drag should settle open or closed. Pure so it can
 * be unit-tested. `velocity` is the signed horizontal release velocity in
 * px/ms (positive = rightward); `progress` is the drawer's open fraction [0,1].
 */
export function settleOpen(args: { progress: number; velocity: number; side: Side }): boolean {
  const opening = args.velocity * openingSign(args.side);
  if (opening > FLING_VELOCITY) return true;
  if (opening < -FLING_VELOCITY) return false;
  return args.progress > 0.5;
}

/**
 * True when the touch begins inside a horizontally-scrollable element (a wide
 * code block, table, or diff). Those produce horizontal-dominant touch moves
 * that would otherwise be misread as a sidebar swipe, so we skip the gesture.
 */
function startsInHorizontalScroller(target: EventTarget | null): boolean {
  let el = target instanceof Element ? target : null;
  while (el && el !== document.body) {
    const style = getComputedStyle(el);
    if (
      (style.overflowX === "auto" || style.overflowX === "scroll") &&
      el.scrollWidth > el.clientWidth + 4
    ) {
      return true;
    }
    el = el.parentElement;
  }
  return false;
}

/**
 * True when the touch begins on (or inside) an interactive control — a button,
 * link, form field, or anything with an explicit button role / contenteditable.
 * We must NOT `preventDefault()` the `touchstart` on these, or their taps (the
 * synthetic click iOS derives from an un-prevented touch) would be swallowed —
 * most importantly the sidebar hamburger trigger, which sits inside the left
 * edge band.
 */
function isInteractiveTarget(target: EventTarget | null): boolean {
  const el = target instanceof Element ? target : null;
  return !!el?.closest(
    'button, a, input, textarea, select, label, [role="button"], [contenteditable="true"]',
  );
}

export interface EdgeDrawerGestureOptions {
  /** Left-drawer gestures enabled (phones). */
  leftEnabled: boolean;
  /** Right-drawer gestures enabled (narrow: phones + tablets). */
  rightEnabled: boolean;
  leftOpen: boolean;
  rightOpen: boolean;
  /** Right drawer may be opened (task view with an available right panel). */
  rightAvailable: boolean;
  /** Live drag progress writers (null clears the drag, reverting to open state). */
  setLeftProgress: (p: number | null) => void;
  setRightProgress: (p: number | null) => void;
  setLeftOpen: (open: boolean) => void;
  setRightOpen: (open: boolean) => void;
}

interface GestureState {
  x: number;
  y: number;
  width: number;
  mode: Mode;
  /** false once the gesture is disqualified (vertical scroll, wrong direction, multitouch). */
  valid: boolean;
  /** true once we've committed to driving the drawer. */
  active: boolean;
  /** Last sample for velocity (screen x, event timestamp ms). */
  lastX: number;
  lastT: number;
  velocity: number;
}

/**
 * Continuous, finger-following edge-drawer gesture. `touchend` is passive;
 * `touchstart` and `touchmove` are non-passive. A left-edge-open `touchstart`
 * calls `preventDefault()` (skipping interactive targets) to cancel iOS
 * Safari's native back-swipe at the only point WebKit still lets us — by the
 * first `touchmove` the edge gesture is usually already non-cancelable.
 * `touchmove` stays non-passive so an active drag keeps suppressing native
 * navigation as it follows the finger. While a drag is active it writes
 * the drawer's open progress (0→1) each move; on release it settles open or
 * closed by distance + velocity (see `settleOpen`).
 */
export function useEdgeDrawerGesture(options: EdgeDrawerGestureOptions) {
  const optsRef = useRef(options);
  useEffect(() => {
    optsRef.current = options;
  });

  const { leftEnabled, rightEnabled } = options;

  useEffect(() => {
    if (!leftEnabled && !rightEnabled) return;

    let g: GestureState | null = null;

    const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

    const setProgress = (side: Side, p: number | null) => {
      const o = optsRef.current;
      if (side === "left") o.setLeftProgress(p);
      else o.setRightProgress(p);
    };

    /** Progress [0,1] for the current mode given horizontal travel dx. */
    const progressFor = (mode: Mode, dx: number, width: number): number => {
      switch (mode) {
        case "open-left":
          return clamp01(dx / width);
        case "open-right":
          return clamp01(-dx / width);
        case "close-left":
          return clamp01(1 + dx / width);
        case "close-right":
          return clamp01(1 - dx / width);
      }
    };

    const pickMode = (o: EdgeDrawerGestureOptions, clientX: number, width: number): Mode | null => {
      // Closing an open drawer takes precedence over edge-opening.
      if (o.leftEnabled && o.leftOpen) return "close-left";
      if (o.rightEnabled && o.rightOpen) return "close-right";
      if (o.leftEnabled && !o.leftOpen && clientX <= EDGE_PX) return "open-left";
      if (o.rightEnabled && o.rightAvailable && !o.rightOpen && clientX >= width - EDGE_PX)
        return "open-right";
      return null;
    };

    const reset = () => {
      g = null;
    };

    const onStart = (e: TouchEvent) => {
      // A row drag owns the finger. `pickMode` answers `close-left` for ANY
      // touch while the left drawer is open, not just one near the edge, so
      // without this a sideways move while carrying a row would drag the
      // drawer shut underneath it.
      if (isPointerDragActive()) {
        if (g?.active) setProgress(modeSide(g.mode), null);
        g = null;
        return;
      }
      if (e.touches.length !== 1 || startsInHorizontalScroller(e.target)) {
        // A second finger (or a scroller-origin touch) abandons any in-flight
        // drag — revert its live progress so the panel doesn't freeze mid-open.
        if (g?.active) setProgress(modeSide(g.mode), null);
        g = null;
        return;
      }
      const t = e.touches[0];
      if (!t) return;
      const width = window.innerWidth;
      const mode = pickMode(optsRef.current, t.clientX, width);
      if (!mode) {
        g = null;
        return;
      }
      // iOS Safari claims a left-edge swipe for its native interactive back
      // navigation as soon as the gesture starts. By the first `touchmove` the
      // event is frequently already `cancelable === false`, so preventing the
      // default there is a no-op and the page navigates back instead of opening
      // the drawer. The only reliable point to cancel it is here, on
      // `touchstart` (listener is non-passive) — but we skip interactive targets
      // so their taps (e.g. the hamburger trigger in the edge band) still fire.
      if (mode === "open-left" && e.cancelable && !isInteractiveTarget(e.target)) {
        e.preventDefault();
      }
      g = {
        x: t.clientX,
        y: t.clientY,
        width,
        mode,
        valid: true,
        active: false,
        lastX: t.clientX,
        lastT: e.timeStamp,
        velocity: 0,
      };
    };

    const onMove = (e: TouchEvent) => {
      if (!g) return;
      // The row drag activates on a long press, i.e. AFTER this gesture has
      // already picked its mode — so the hand-off has to happen here too.
      if (isPointerDragActive()) {
        if (g.active) setProgress(modeSide(g.mode), null);
        g = null;
        return;
      }
      if (e.touches.length > 1) {
        // Pinch/second finger cancels the gesture and reverts the drawer.
        if (g.active) setProgress(modeSide(g.mode), null);
        g.valid = false;
        g.active = false;
        return;
      }
      if (!g.valid) return;
      const t = e.touches[0];
      if (!t) return;
      const dx = t.clientX - g.x;
      const dy = t.clientY - g.y;
      const side = modeSide(g.mode);
      const isEdgeOpen = g.mode === "open-left" || g.mode === "open-right";
      // The activating direction is the *opening* direction for edge-open modes
      // and the *closing* direction (its opposite) for drag-to-close modes.
      const wantSign: 1 | -1 = isEdgeOpen ? openingSign(side) : (-openingSign(side) as 1 | -1);

      if (!g.active) {
        const adx = Math.abs(dx);
        const ady = Math.abs(dy);
        const dir = dx > 0 ? 1 : dx < 0 ? -1 : 0;
        if (isEdgeOpen) {
          // Edge-open owns the thin edge band: claim the touch — blocking BOTH
          // page scroll and iOS native edge nav — and yield only to a *clearly*
          // vertical scroll. Without this, a slightly-diagonal open swipe over a
          // vertical scroll container behind the edge (e.g. the task chat behind
          // the right edge) leaks into a random vertical scroll.
          const clearlyVertical = ady > adx * 1.2 && ady > ACTIVATION_PX;
          if (clearlyVertical) {
            g.valid = false;
            return;
          }
          if (dir !== 0 && dir !== wantSign) {
            // Horizontal but opposite the opening direction — not ours.
            g.valid = false;
            return;
          }
          // preventDefault every pre-activation move so the underlying scroll /
          // native nav can't start while we wait to cross the threshold.
          if (e.cancelable) e.preventDefault();
          if (adx > ACTIVATION_PX) g.active = true;
          else return;
        } else {
          // Drag-to-close an already-open drawer: don't hijack the drawer's own
          // vertical scroll — only a horizontal-dominant closing move activates.
          if (adx < ady) {
            g.valid = false;
            return;
          }
          if (dir !== 0 && dir !== wantSign) {
            g.valid = false;
            return;
          }
          if (adx > ACTIVATION_PX) g.active = true;
          else return;
        }
      }

      // Active drag: follow the finger.
      if (e.cancelable) e.preventDefault();
      const now = e.timeStamp;
      const dt = now - g.lastT;
      if (dt > 0) g.velocity = (t.clientX - g.lastX) / dt;
      g.lastX = t.clientX;
      g.lastT = now;
      setProgress(side, progressFor(g.mode, dx, g.width));
    };

    const onEnd = (e: TouchEvent) => {
      const cur = g;
      reset();
      if (!cur || !cur.valid || !cur.active) return;
      const t = e.changedTouches[0];
      const side = modeSide(cur.mode);
      const dx = t ? t.clientX - cur.x : cur.lastX - cur.x;
      const progress = progressFor(cur.mode, dx, cur.width);
      const shouldOpen = settleOpen({ progress, velocity: cur.velocity, side });
      const o = optsRef.current;
      if (side === "left") o.setLeftOpen(shouldOpen);
      else o.setRightOpen(shouldOpen);
      // Clear the drag so the panel transitions from the released position to
      // its settled state.
      setProgress(side, null);
    };

    // Non-passive: onStart preventDefaults a left-edge-open touch to cancel iOS
    // Safari's native back-swipe before WebKit commits to it (see onStart).
    window.addEventListener("touchstart", onStart, { passive: false });
    // Non-passive: onMove may preventDefault to cancel native edge navigation.
    window.addEventListener("touchmove", onMove, { passive: false });
    window.addEventListener("touchend", onEnd, { passive: true });
    window.addEventListener("touchcancel", onEnd, { passive: true });
    return () => {
      // If the enabled flags flip mid-drag (e.g. an orientation change crosses
      // the breakpoint during a touch), the pending touchend will never run —
      // revert any live progress so the drawer can't be left stuck mid-open.
      if (g?.active) setProgress(modeSide(g.mode), null);
      window.removeEventListener("touchstart", onStart);
      window.removeEventListener("touchmove", onMove);
      window.removeEventListener("touchend", onEnd);
      window.removeEventListener("touchcancel", onEnd);
    };
  }, [leftEnabled, rightEnabled]);
}
