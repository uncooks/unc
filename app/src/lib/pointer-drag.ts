/**
 * The pointer-drag primitive's pure half: when a press becomes a drag, how a
 * hovered row rewrites an order, and the module-wide "a row drag is running"
 * flag other gesture handlers check before claiming a touch.
 *
 * It lives apart from the hook because the vitest environment is `node` with
 * no jsdom, so this is the part of the gesture that can actually be tested.
 */

/** How long a finger must sit still before the row lifts. Short enough that a
 *  deliberate press does not feel stuck, long enough that a flick to scroll is
 *  gone before it fires. */
export const LONG_PRESS_MS = 400;
/** Movement that abandons a pending long press, handing the gesture back to
 *  the scroller. */
export const TOUCH_SLOP_PX = 8;
/** Movement that starts a mouse drag. A mouse has no ambiguity to resolve —
 *  it cannot scroll by dragging — so it needs no delay, only enough travel to
 *  tell a drag from a shaky click. */
export const MOUSE_ACTIVATION_PX = 4;

/** Marks the list a row or zone belongs to. Two reorder lists on one page
 *  (prompt rules and command denials) must never hit-test into each other. */
export const DND_SCOPE_ATTR = "data-dnd-scope";
/** What the element under the pointer means to the list that owns it. */
export const DND_ZONE_ATTR = "data-dnd-zone";
/** Present on rows, absent on drop-only zones. */
export const DND_ID_ATTR = "data-dnd-id";

/** What the pointer is over: the nearest enclosing zone of the dragging list. */
export interface PointerDragHit {
  zone: string;
  id: string | null;
}

export type PressVerdict = "activate" | "cancel" | "wait";

/**
 * Whether a press has become a drag, been abandoned, or is still undecided.
 *
 * Called from both the long-press timer (elapsed crosses the delay) and every
 * move (distance grows), so it takes both and answers for the pair.
 */
export function pressVerdict({
  pointerType,
  elapsedMs,
  distance,
}: {
  pointerType: string;
  elapsedMs: number;
  distance: number;
}): PressVerdict {
  if (pointerType === "mouse") {
    // No delay: a mouse that has travelled is dragging, and a mouse that has
    // not is still a click. Nothing cancels a mouse press but releasing it.
    return distance >= MOUSE_ACTIVATION_PX ? "activate" : "wait";
  }
  // Touch and pen: the finger owns scrolling until it proves it is not
  // scrolling by staying put. Movement first means scroll, and the press is
  // handed back rather than merely postponed.
  if (distance > TOUCH_SLOP_PX) return "cancel";
  return elapsedMs >= LONG_PRESS_MS ? "activate" : "wait";
}

/** A press that lands on one of these belongs to that control. The source
 *  element itself is exempt: a task row IS an `<a>`. */
const INTERACTIVE_SELECTOR =
  'button, input, select, textarea, label, [role="button"], [contenteditable="true"]';

/** The two `Element` members the ownership check reads. Structural, so the
 *  check runs without a DOM. */
export interface PressNode<N> {
  contains(other: N | null): boolean;
  closest(selector: string): N | null;
}

/**
 * Whether a press on `target` may pick up the row `source`.
 *
 * React bubbles synthetic events along the component tree, portals included,
 * so a press inside a popover the row opened (the quick-create composer) still
 * reaches the row's `onPointerDown`. Its DOM target is outside the row, and it
 * belongs to whatever the portal holds. Inside the row, a press on a nested
 * control belongs to that control; the row matching the selector itself does
 * not count.
 */
export function pressOwnedBySource<N extends PressNode<N>>(source: N, target: N | null): boolean {
  if (!target || !source.contains(target)) return false;
  const control = target.closest(INTERACTIVE_SELECTOR);
  return !control || control === source;
}

/** Place `draggingId` where `overId` currently sits. Returns `order` itself
 *  when either id is absent or they are the same, so a stream of moves over
 *  one row is idempotent. */
export function moveWithinOrder(
  order: readonly string[],
  draggingId: string,
  overId: string,
): string[] {
  if (draggingId === overId) return [...order];
  const from = order.indexOf(draggingId);
  const to = order.indexOf(overId);
  if (from === -1 || to === -1) return [...order];
  const next = [...order];
  next.splice(from, 1);
  next.splice(to, 0, draggingId);
  return next;
}

// ---------------------------------------------------------------------------
// Cross-gesture lock
// ---------------------------------------------------------------------------

// A counter rather than a boolean: two lists could in principle each hold a
// press, and a single flag would be cleared by whichever finished first.
let activeDrags = 0;

/** Claim the page for a row drag. Every claim must be matched by a release —
 *  the hook's teardown is idempotent and runs on every exit path. */
export function beginPointerDrag(): void {
  activeDrags += 1;
}

export function endPointerDrag(): void {
  activeDrags = Math.max(0, activeDrags - 1);
}

/**
 * True while a row is being dragged. `useEdgeDrawerGesture` checks this and
 * stands down: it picks `close-left` on ANY touch while the left drawer is
 * open, so without the check a sideways move during a row drag would drag the
 * drawer shut under the finger that is carrying a row.
 */
export function isPointerDragActive(): boolean {
  return activeDrags > 0;
}
