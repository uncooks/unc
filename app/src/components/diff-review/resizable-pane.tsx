"use client";

import { useCallback, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";

import { cn } from "@/lib/utils";

/**
 * A draggable divider that resizes the pane to its left.
 *
 * Pointer capture rather than window listeners: capture keeps every move event
 * coming to this element once the drag starts, so the divider does not lose the
 * pointer the moment it crosses the diff — which is exactly where the pointer
 * goes when you widen the tree.
 *
 * The caller owns the width. Persisting it is the caller's business too; a
 * divider that remembered its own position would remember it across unrelated
 * surfaces that happen to reuse this component.
 */
export function ResizeHandle({
  width,
  onWidthChange,
  min,
  max,
  className,
}: {
  width: number;
  onWidthChange: (width: number) => void;
  min: number;
  max: number;
  className?: string;
}) {
  const drag = useRef<{ id: number; startX: number; startWidth: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  const onPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      drag.current = { id: e.pointerId, startX: e.clientX, startWidth: width };
      setDragging(true);
    },
    [width],
  );

  const onPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      const d = drag.current;
      if (d?.id !== e.pointerId) return;
      onWidthChange(clamp(d.startWidth + (e.clientX - d.startX), min, max));
    },
    [onWidthChange, min, max],
  );

  const onPointerUp = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current?.id !== e.pointerId) return;
    drag.current = null;
    setDragging(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }, []);

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize file list"
      aria-valuenow={Math.round(width)}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      data-testid="diff-resize-handle"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      // Keyboard parity: a divider that only answers to a pointer is
      // unreachable for anyone not using one.
      onKeyDown={(e) => {
        const step = e.shiftKey ? 48 : 12;
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          onWidthChange(clamp(width - step, min, max));
        } else if (e.key === "ArrowRight") {
          e.preventDefault();
          onWidthChange(clamp(width + step, min, max));
        }
      }}
      className={cn(
        // 1px of line, 9px of target. A hairline is the right visual weight and
        // an unhittable hit area, so the element is wide and its `::after` does
        // the drawing.
        "group/resize relative w-[9px] shrink-0 cursor-col-resize touch-none select-none",
        // The rule sits on the RIGHT edge, so a caller can give the handle the
        // left pane's own background and have the two read as one panel with a
        // divider. Centred and transparent, it showed a strip of the host's
        // surface on either side of the hairline — a third, empty column.
        "after:absolute after:inset-y-0 after:right-0 after:w-px after:bg-line after:transition-colors",
        // Lit while dragging, so the divider stays visible under the cursor
        // that is holding it.
        dragging ? "after:bg-t3" : "hover:after:bg-t3",
        className,
      )}
    />
  );
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
