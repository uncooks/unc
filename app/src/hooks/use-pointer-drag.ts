"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  beginPointerDrag,
  DND_ID_ATTR,
  DND_SCOPE_ATTR,
  DND_ZONE_ATTR,
  endPointerDrag,
  LONG_PRESS_MS,
  pressOwnedBySource,
  pressVerdict,
  type PointerDragHit,
} from "@/lib/pointer-drag";

/** Spread on a row that can be picked up. */
export interface PointerDragSourceProps {
  /** Off, explicitly: the sidebar's rows are `<a>`, and a browser will happily
   *  start its own link drag on top of ours. */
  draggable: false;
  onPointerDown: (e: React.PointerEvent<HTMLElement>) => void;
  onContextMenu: (e: React.MouseEvent<HTMLElement>) => void;
  [DND_SCOPE_ATTR]: string;
  [DND_ZONE_ATTR]: string;
  [DND_ID_ATTR]: string;
  "data-dragging": "" | undefined;
}

/** Spread on something that can only be dropped onto. */
export interface PointerDragZoneProps {
  [DND_SCOPE_ATTR]: string;
  [DND_ZONE_ATTR]: string;
}

export interface UsePointerDragResult {
  draggingId: string | null;
  sourceProps: (id: string, zone: string) => PointerDragSourceProps;
  zoneProps: (zone: string) => PointerDragZoneProps;
}

/** How close to a scroller's edge the pointer must be for the list to follow. */
const AUTOSCROLL_EDGE_PX = 48;
/** Pixels per frame while it does. */
const AUTOSCROLL_STEP_PX = 12;

/** Marks the page while a row is in the air: no text selection, no iOS
 *  long-press callout, grabbing cursor. */
const DRAGGING_BODY_CLASS = "dnd-dragging";
/** The carried copy of the row, parked on `<body>` for the length of a drag. */
const GHOST_CLASS = "dnd-ghost";

interface PressState {
  pointerId: number;
  pointerType: string;
  id: string;
  startX: number;
  startY: number;
  x: number;
  y: number;
  /** Where inside the row the pointer took hold, so the carried copy stays
   *  under the same part of it instead of snapping its corner to the cursor. */
  grabDx: number;
  grabDy: number;
  startedAt: number;
  active: boolean;
  hit: PointerDragHit | null;
  scroller: HTMLElement | null;
  ghost: HTMLElement | null;
  timer: ReturnType<typeof setTimeout> | null;
  frame: number | null;
  detach: () => void;
}

function nearestScroller(from: Element | null): HTMLElement | null {
  let el = from instanceof HTMLElement ? from : null;
  while (el) {
    const style = getComputedStyle(el);
    if (
      (style.overflowY === "auto" || style.overflowY === "scroll") &&
      el.scrollHeight > el.clientHeight + 4
    ) {
      return el;
    }
    el = el.parentElement;
  }
  return null;
}

/**
 * One pointer-driven drag gesture, shared by every reorderable list.
 *
 * Pointer events rather than HTML5 drag-and-drop because no touch browser
 * fires the latter. Activation is deliberately asymmetric: a mouse drags as
 * soon as it has travelled (it has no other use for a press-and-move), while a
 * finger must hold still for `LONG_PRESS_MS` first, because a finger's default
 * job on a list is scrolling it and that has to keep working.
 *
 * Hit-testing is `document.elementsFromPoint` walked up to the nearest
 * `[data-dnd-zone]` of the same scope, which is also what lets a container and
 * the rows inside it both be targets without the `stopPropagation` dance the
 * bubbling drag events needed.
 *
 * The gesture is driven by two different event streams, and the reason is the
 * remount. The up-next preview moves a row between two container elements as
 * it lands, so React destroys the pressed node and builds a new one — and
 * Chromium answers a removed touch target with `pointercancel`, even when the
 * pointer was captured on `<html>` first. Touch events do not care: they keep
 * firing at the node they started on, detached or not. So:
 *
 * - mouse (and pen) ride pointer events on `document.documentElement`, with
 *   capture taken at ACTIVATION so a release outside the window still lands.
 *   Capture is not taken at press, because until the row is in the air the
 *   page's own pointer handling (tooltips, taps, scrolling) must keep working.
 * - touch rides `touchmove`/`touchend` bound to the pressed row itself, which
 *   is what survives the remount, and preventDefaults each move while the drag
 *   is live so the list underneath stays still.
 */
export function usePointerDrag({
  scope,
  enabled = true,
  onStart,
  onOver,
  onRelease,
  onCancel,
}: {
  /** Isolates one list's zones from another's on the same page. */
  scope: string;
  enabled?: boolean;
  onStart: (id: string) => void;
  /** The pointer entered a different zone (or left every zone: null). */
  onOver: (hit: PointerDragHit | null) => void;
  /** Released while dragging, over `hit` — null when over no zone at all. The
   *  owner decides whether that commits. */
  onRelease: (hit: PointerDragHit | null) => void;
  onCancel: () => void;
}): UsePointerDragResult {
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const press = useRef<PressState | null>(null);

  // Callbacks read synchronously from inside native listeners, so the
  // listeners never have to be re-bound. Written in an effect, never during
  // render (`react-hooks/refs`).
  const callbacks = useRef({ onStart, onOver, onRelease, onCancel });
  useEffect(() => {
    callbacks.current = { onStart, onOver, onRelease, onCancel };
  });

  // One teardown for every exit path — release, cancel, Escape, a lost window,
  // unmount. Anything less and a stranded press keeps `isPointerDragActive()`
  // true, which would leave the drawer gesture disabled for the whole session.
  useEffect(() => {
    return () => {
      press.current?.detach();
      press.current = null;
    };
  }, []);

  const onPointerDown = useCallback(
    (e: React.PointerEvent<HTMLElement>, id: string) => {
      if (!enabled || press.current) return;
      if (e.button !== 0) return;
      // The pressed node itself. For touch it is also where the gesture's
      // listeners live, because a remount detaches it and touch events follow
      // the node while pointer events give up on it.
      const source = e.currentTarget;
      const target = e.target instanceof Element ? e.target : null;
      if (!pressOwnedBySource<Element>(source, target)) return;

      const root = document.documentElement;
      const state: PressState = {
        pointerId: e.pointerId,
        pointerType: e.pointerType,
        id,
        startX: e.clientX,
        startY: e.clientY,
        x: e.clientX,
        y: e.clientY,
        grabDx: 0,
        grabDy: 0,
        startedAt: performance.now(),
        active: false,
        hit: null,
        scroller: null,
        ghost: null,
        timer: null,
        frame: null,
        detach: () => {
          /* replaced below */
        },
      };

      // Pen goes the pointer route with the finger's long press: it produces
      // pointer events everywhere, touch events only on some platforms.
      const touchDriven = e.pointerType === "touch";

      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === "Escape") finish("cancel");
      };
      /**
       * A press that might become a drag is never a text selection.
       *
       * `user-select: none` arrives with the body class at ACTIVATION, which is
       * a mouse-move (or 400ms) too late: the browser has already begun a
       * selection anchored in the pressed row, and every later move extends it
       * across whatever the drag passes over. It only becomes visible once the
       * body class comes off again — most obviously on a drag that changes
       * nothing, where no re-render clears it and half the page stays blue.
       */
      const onSelectStart = (ev: Event) => {
        ev.preventDefault();
      };
      const onWindowBlur = () => {
        finish("cancel");
      };
      const onVisibility = () => {
        if (document.visibilityState === "hidden") finish("cancel");
      };

      state.detach = () => {
        if (state.timer !== null) clearTimeout(state.timer);
        if (state.frame !== null) cancelAnimationFrame(state.frame);
        state.timer = null;
        state.frame = null;
        root.removeEventListener("pointermove", onPointerMove);
        root.removeEventListener("pointerup", onPointerUp);
        root.removeEventListener("pointercancel", onPointerCancel);
        source.removeEventListener("touchmove", onTouchMove);
        source.removeEventListener("touchend", onTouchEnd);
        source.removeEventListener("touchcancel", onTouchCancel);
        document.removeEventListener("selectstart", onSelectStart);
        document.removeEventListener("keydown", onKeyDown);
        window.removeEventListener("blur", onWindowBlur);
        document.removeEventListener("visibilitychange", onVisibility);
        state.ghost?.remove();
        state.ghost = null;
        if (state.active) {
          state.active = false;
          endPointerDrag();
          document.body.classList.remove(DRAGGING_BODY_CLASS);
          // Whatever the press managed to anchor before `selectstart` was
          // blocked goes with it, so a drag never ends on a highlighted page.
          window.getSelection()?.removeAllRanges();
          if (!touchDriven && root.hasPointerCapture(state.pointerId)) {
            root.releasePointerCapture(state.pointerId);
          }
        }
      };

      /** Swallow the click the browser derives from this release, so the row's
       *  `<a>` does not navigate and a clickable row does not activate. */
      const swallowNextClick = () => {
        const swallow = (ev: MouseEvent) => {
          ev.preventDefault();
          ev.stopPropagation();
          document.removeEventListener("click", swallow, true);
        };
        document.addEventListener("click", swallow, true);
        setTimeout(() => {
          document.removeEventListener("click", swallow, true);
        }, 0);
      };

      function finish(reason: "release" | "cancel" | "idle"): void {
        if (press.current !== state) return;
        const wasActive = state.active;
        const hit = state.hit;
        press.current = null;
        state.detach();
        if (!wasActive) return;
        setDraggingId(null);
        swallowNextClick();
        if (reason === "release") callbacks.current.onRelease(hit);
        else callbacks.current.onCancel();
      }

      /**
       * The thing the pointer is carrying.
       *
       * Without one a drag is only a list rearranging itself under the cursor:
       * the row's new place is shown, the row itself is not. It is a CLONE of
       * the pressed element rather than markup each list has to supply, so
       * every reorderable list gets the same lift with no wiring and the
       * carried copy is by construction the row it came from. Fixed to
       * `<body>` because the row's own scroll container would clip it.
       */
      function createGhost(): void {
        const rect = source.getBoundingClientRect();
        state.grabDx = state.startX - rect.left;
        state.grabDy = state.startY - rect.top;
        const clone = source.cloneNode(true);
        if (!(clone instanceof HTMLElement)) return;
        // The copy is decoration: it must not be hit-tested as a drop target,
        // duplicate an id the page already has, or answer to the testid of the
        // row it copies.
        clone.removeAttribute("data-dragging");
        clone.removeAttribute(DND_SCOPE_ATTR);
        clone.removeAttribute(DND_ZONE_ATTR);
        clone.removeAttribute(DND_ID_ATTR);
        for (const el of [clone, ...clone.querySelectorAll("*")]) {
          el.removeAttribute("id");
          el.removeAttribute("data-testid");
        }
        const ghost = document.createElement("div");
        ghost.className = GHOST_CLASS;
        ghost.setAttribute("aria-hidden", "true");
        ghost.style.width = `${String(rect.width)}px`;
        ghost.style.height = `${String(rect.height)}px`;
        ghost.appendChild(clone);
        document.body.appendChild(ghost);
        state.ghost = ghost;
        moveGhost();
      }

      function moveGhost(): void {
        const ghost = state.ghost;
        if (!ghost) return;
        const x = state.x - state.grabDx;
        const y = state.y - state.grabDy;
        ghost.style.transform = `translate3d(${String(x)}px, ${String(y)}px, 0)`;
      }

      function updateHit(): void {
        // Every path that moves the pointer lands here, autoscroll included, so
        // the carried copy is repositioned from one place.
        moveGhost();
        // The whole stack, not just the topmost element: a row carries controls
        // laid OVER it (the related-task chip) and a hovered
        // tooltip is portaled to the body right where the drag goes. Asking only
        // for the top element reads all of those as "over nothing", which lands
        // a drop into empty space.
        const stack = document.elementsFromPoint(state.x, state.y);
        state.scroller = nearestScroller(stack[0] ?? null);
        let next: PointerDragHit | null = null;
        for (const el of stack) {
          const zoneEl = el.closest(`[${DND_ZONE_ATTR}]`);
          if (!zoneEl || zoneEl.getAttribute(DND_SCOPE_ATTR) !== scope) continue;
          next = {
            zone: zoneEl.getAttribute(DND_ZONE_ATTR) ?? "",
            id: zoneEl.getAttribute(DND_ID_ATTR),
          };
          break;
        }
        const same =
          (next === null && state.hit === null) ||
          (next !== null &&
            state.hit !== null &&
            next.zone === state.hit.zone &&
            next.id === state.hit.id);
        if (same) return;
        state.hit = next;
        callbacks.current.onOver(next);
      }

      function step(): void {
        state.frame = null;
        if (!state.active) return;
        const scroller = state.scroller;
        if (scroller) {
          const box = scroller.getBoundingClientRect();
          const up = state.y - box.top < AUTOSCROLL_EDGE_PX;
          const down = box.bottom - state.y < AUTOSCROLL_EDGE_PX;
          if (up !== down) {
            const before = scroller.scrollTop;
            scroller.scrollTop = before + (up ? -AUTOSCROLL_STEP_PX : AUTOSCROLL_STEP_PX);
            // The rows under the finger moved even though the finger did not.
            if (scroller.scrollTop !== before) updateHit();
          }
        }
        state.frame = requestAnimationFrame(step);
      }

      function activate(): void {
        if (state.active) return;
        state.active = true;
        if (state.timer !== null) {
          clearTimeout(state.timer);
          state.timer = null;
        }
        beginPointerDrag();
        document.body.classList.add(DRAGGING_BODY_CLASS);
        document.addEventListener("keydown", onKeyDown);
        window.addEventListener("blur", onWindowBlur);
        document.addEventListener("visibilitychange", onVisibility);
        if (!touchDriven) {
          // Only now: until the row is in the air the page's own pointer
          // handling (tooltips, taps, scrolling) has to keep working.
          try {
            root.setPointerCapture(state.pointerId);
          } catch {
            // A pointer that ended between press and activation cannot be
            // captured; the listeners below still finish the gesture.
          }
        }
        setDraggingId(state.id);
        callbacks.current.onStart(state.id);
        // Cloned from the pressed node while it is still the one on screen: the
        // hit test below previews the drop, which is what moves the row between
        // containers and remounts it.
        createGhost();
        updateHit();
        state.frame = requestAnimationFrame(step);
      }

      function onPointerMove(ev: PointerEvent): void {
        if (ev.pointerId !== state.pointerId) return;
        state.x = ev.clientX;
        state.y = ev.clientY;
        if (state.active) {
          updateHit();
          return;
        }
        const verdict = pressVerdict({
          pointerType: state.pointerType,
          elapsedMs: performance.now() - state.startedAt,
          distance: Math.hypot(ev.clientX - state.startX, ev.clientY - state.startY),
        });
        if (verdict === "cancel") finish("idle");
        else if (verdict === "activate") activate();
      }

      function onPointerUp(ev: PointerEvent): void {
        if (ev.pointerId !== state.pointerId) return;
        // The release point, not the last move's. A pointer that travels and
        // lifts inside one frame reports the distance it covered on `pointerup`
        // alone, and dropping a row is precisely the moment to be exact about
        // where it went.
        if (state.active) {
          state.x = ev.clientX;
          state.y = ev.clientY;
          updateHit();
        }
        finish(state.active ? "release" : "idle");
      }

      function onPointerCancel(ev: PointerEvent): void {
        if (ev.pointerId !== state.pointerId) return;
        finish(state.active ? "cancel" : "idle");
      }

      function onTouchMove(ev: TouchEvent): void {
        // A second finger is a pinch or a scroll, not a carried row.
        if (ev.touches.length !== 1) {
          finish(state.active ? "cancel" : "idle");
          return;
        }
        const point = ev.touches[0];
        if (!point) return;
        state.x = point.clientX;
        state.y = point.clientY;
        if (state.active) {
          // This, and not `touch-action`, is what holds the list still.
          // A browser reads `touch-action` off the element chain when the touch
          // STARTS and ignores every later change to it, so a rule applied at
          // activation — 400ms in — has no say over the gesture already
          // underway. The long press is what buys the guarantee instead: 400ms
          // within 8px means no pan has begun, so these touchmoves are still
          // cancelable and cancelling them is enough.
          if (ev.cancelable) ev.preventDefault();
          updateHit();
          return;
        }
        const verdict = pressVerdict({
          pointerType: state.pointerType,
          elapsedMs: performance.now() - state.startedAt,
          distance: Math.hypot(point.clientX - state.startX, point.clientY - state.startY),
        });
        if (verdict === "cancel") finish("idle");
        else if (verdict === "activate") activate();
      }

      function onTouchEnd(ev: TouchEvent): void {
        // `touches` is already empty here; the finger that left is in
        // `changedTouches`. Same reason as `onPointerUp`: drop where the finger
        // actually lifted, not where its last reported move was.
        if (state.active) {
          const point = ev.changedTouches[0];
          if (point) {
            state.x = point.clientX;
            state.y = point.clientY;
          }
          updateHit();
        }
        finish(state.active ? "release" : "idle");
      }

      function onTouchCancel(): void {
        finish(state.active ? "cancel" : "idle");
      }

      // From the press, not from activation — see `onSelectStart`.
      document.addEventListener("selectstart", onSelectStart);
      if (touchDriven) {
        source.addEventListener("touchmove", onTouchMove, { passive: false });
        source.addEventListener("touchend", onTouchEnd);
        source.addEventListener("touchcancel", onTouchCancel);
      } else {
        root.addEventListener("pointermove", onPointerMove);
        root.addEventListener("pointerup", onPointerUp);
        root.addEventListener("pointercancel", onPointerCancel);
      }
      press.current = state;

      if (e.pointerType !== "mouse") {
        state.timer = setTimeout(() => {
          state.timer = null;
          if (press.current !== state) return;
          const verdict = pressVerdict({
            pointerType: state.pointerType,
            elapsedMs: performance.now() - state.startedAt,
            distance: Math.hypot(state.x - state.startX, state.y - state.startY),
          });
          if (verdict === "activate") activate();
          else if (verdict === "cancel") finish("idle");
        }, LONG_PRESS_MS);
      }
    },
    [enabled, scope],
  );

  const onContextMenu = useCallback((e: React.MouseEvent<HTMLElement>) => {
    // Only the gesture that owns the long press suppresses the menu: on touch
    // and pen the callout is what the long press would otherwise summon. A
    // mouse right-click keeps its menu, open-in-new-tab included.
    const state = press.current;
    if (state && state.pointerType !== "mouse") e.preventDefault();
  }, []);

  const sourceProps = useCallback(
    (id: string, zone: string): PointerDragSourceProps => ({
      draggable: false,
      onPointerDown: (e) => {
        onPointerDown(e, id);
      },
      onContextMenu,
      [DND_SCOPE_ATTR]: scope,
      [DND_ZONE_ATTR]: zone,
      [DND_ID_ATTR]: id,
      "data-dragging": draggingId === id ? "" : undefined,
    }),
    [draggingId, onContextMenu, onPointerDown, scope],
  );

  const zoneProps = useCallback(
    (zone: string): PointerDragZoneProps => ({
      [DND_SCOPE_ATTR]: scope,
      [DND_ZONE_ATTR]: zone,
    }),
    [scope],
  );

  return { draggingId, sourceProps, zoneProps };
}
