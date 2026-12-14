import type { Rect } from "./types";

const clamp = (value: number, low: number, high: number) =>
  Math.max(low, Math.min(value, Math.max(low, high)));

/** Place the body beneath the last fragment; a narrow viewport docks it at the bottom. */
export function placeCommentBody(
  last: Rect,
  bounds: Rect,
  size: { width: number; height: number },
  narrow: boolean,
  padding = { x: 4, y: 4 },
  /** Go above the anchor, clamped to bounds, when the card does not fit below it. */
  flip = false,
): Rect {
  const width = Math.min(size.width, Math.max(0, bounds.right - bounds.left));
  const height = Math.min(size.height, Math.max(0, bounds.bottom - bounds.top));
  const left = narrow
    ? bounds.left + (bounds.right - bounds.left - width) / 2
    : clamp(last.left - padding.x, bounds.left, bounds.right - width);
  const below = last.bottom + padding.y;
  const top = narrow
    ? bounds.bottom - height
    : flip && below + height > bounds.bottom
      ? clamp(last.top - padding.y - height, bounds.top, bounds.bottom - height)
      : below;
  return { left, top, right: left + width, bottom: top + height };
}

/** Only reveal on opening, resizing or keyboard changes, never in response to user scrolling. */
export function commentRevealDelta(last: Rect, visible: Rect): { x: number; y: number } {
  return {
    x:
      last.right > visible.right
        ? last.right - visible.right
        : Math.min(0, last.left - visible.left),
    y:
      last.bottom > visible.bottom
        ? last.bottom - visible.bottom
        : Math.min(0, last.top - visible.top),
  };
}

export interface CommentPopoverState {
  id: string;
  mode: "read" | "edit";
}

/** Highlight clicks toggle; rail/navigator callers can open explicitly instead. */
export function toggleCommentPopover(
  current: CommentPopoverState | null,
  id: string,
  mode: CommentPopoverState["mode"] = "read",
): CommentPopoverState | null {
  return current?.id === id ? null : { id, mode };
}
