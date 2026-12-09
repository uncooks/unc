/**
 * Tracks whether content scrolled under a resting pointer.
 *
 * When a list scrolls beneath a pointer that does not move, the browser fires
 * `mouseenter` on every row that slides under it. Hover popups (tooltips) that
 * open on `mouseenter` would then mount and unmount once per row for the whole
 * scroll. This module records the pointer position at the last scroll; a hover
 * whose coordinates still equal that position came from the scroll, not from
 * the user. Any real pointer movement clears it, so there is no time window.
 */

interface Point {
  x: number;
  y: number;
}

let lastPointer: Point | null = null;
let scrolledAt: Point | null = null;
let installed = false;

/** `pointermove` reports fractional coordinates; `mouseenter` reports whole pixels. */
function samePoint(a: Point, x: number, y: number): boolean {
  return Math.abs(a.x - x) < 1 && Math.abs(a.y - y) < 1;
}

export function notePointerMove(x: number, y: number): void {
  if (scrolledAt && !samePoint(scrolledAt, x, y)) scrolledAt = null;
  lastPointer = { x, y };
}

export function noteScroll(): void {
  scrolledAt = lastPointer;
}

/** A wheel gesture scrolls under the pointer at its own coordinates. Browsers
 *  can re-target hover before the frame's `scroll` event is dispatched, so the
 *  wheel marks the position first. */
export function noteWheel(x: number, y: number): void {
  lastPointer = { x, y };
  scrolledAt = { x, y };
}

/** True when content scrolled since the pointer last moved and the pointer still rests at `(x, y)`. */
export function isScrolledUnderPointer(x: number, y: number): boolean {
  return scrolledAt !== null && samePoint(scrolledAt, x, y);
}

export function resetScrollActivity(): void {
  lastPointer = null;
  scrolledAt = null;
}

/** Installs the document listeners once; a no-op without a document. */
export function ensureScrollActivityListeners(): void {
  if (installed || typeof document === "undefined") return;
  installed = true;
  document.addEventListener(
    "pointermove",
    (event) => {
      notePointerMove(event.clientX, event.clientY);
    },
    { capture: true, passive: true },
  );
  document.addEventListener(
    "wheel",
    (event) => {
      noteWheel(event.clientX, event.clientY);
    },
    { capture: true, passive: true },
  );
  document.addEventListener("scroll", noteScroll, { capture: true, passive: true });
}
