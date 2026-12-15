"use client";

import { useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, ReactNode, Ref } from "react";
import { Minus, Plus, RotateCcw } from "lucide-react";
import { cn } from "@/lib/utils";

const MIN_ZOOM = 1;
const MAX_ZOOM = 8;
const ZOOM_STEP = 1.25;
/** Movement past which a press is a pan, never a tap. */
const TAP_SLOP = 3;

export interface ZoomPanTransform {
  zoom: number;
  x: number;
  y: number;
}

export interface ZoomPanHandle {
  reset: () => void;
}

function clampZoom(z: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));
}

/**
 * Zoom (wheel / +/- buttons) and pan (drag when zoomed) over any content.
 * At zoom 1 the content is whatever fit its own sizing gives inside the
 * surface; double-click or the reset button returns there. The transform
 * wraps the content, centred, so the content keeps its own DOM and styles.
 */
export function ZoomPan({
  children,
  className,
  onTap,
  doubleClickZoom = true,
  selectable = false,
  onTransformChange,
  rootRef,
  ref,
}: {
  children: ReactNode;
  className?: string;
  /**
   * A primary click that never moved past the tap slop and did not start on
   * an element marked `data-zoom-pan-ignore` (pins, controls). The point is
   * the press's client position: pointer events keep fractional pixels that a
   * click's coordinates round away.
   */
  onTap?: (point: { clientX: number; clientY: number }) => void;
  doubleClickZoom?: boolean;
  /**
   * Content text stays selectable. Presses on `data-zoom-pan-ignore` elements
   * (the selectable text) never pan, so selection works at any zoom.
   */
  selectable?: boolean;
  onTransformChange?: (transform: ZoomPanTransform) => void;
  /** The outer, untransformed element; it clips and is never a scroll container. */
  rootRef?: Ref<HTMLDivElement>;
  ref?: Ref<ZoomPanHandle>;
}) {
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{
    startX: number;
    startY: number;
    ox: number;
    oy: number;
    id: number;
  } | null>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  // The primary press in progress: whether it started on an ignored element
  // and whether it has moved past the tap slop at any point.
  const pressRef = useRef<{
    id: number;
    x: number;
    y: number;
    ignored: boolean;
    moved: boolean;
  } | null>(null);

  const reset = useCallback(() => {
    setZoom(1);
    setOffset({ x: 0, y: 0 });
  }, []);
  useImperativeHandle(ref, () => ({ reset }), [reset]);
  const transformListener = useRef(onTransformChange);
  useEffect(() => {
    transformListener.current = onTransformChange;
  });
  useEffect(() => {
    transformListener.current?.({ zoom, x: offset.x, y: offset.y });
  }, [zoom, offset]);

  const applyZoom = useCallback((factor: number) => {
    setZoom((prev) => {
      const clamped = clampZoom(prev * factor);
      if (clamped === 1) setOffset({ x: 0, y: 0 });
      return clamped;
    });
  }, []);

  // Wheel zoom via a native, non-passive listener: React attaches `wheel` as a
  // passive root listener in React 19, so `preventDefault()` on the synthetic
  // event is a no-op (and warns). Bind directly to stop the page from scrolling.
  useEffect(() => {
    const el = surfaceRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      applyZoom(e.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
    };
  }, [applyZoom]);

  const onPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (!e.isPrimary || e.button !== 0) return;
      const ignored =
        e.target instanceof Element && e.target.closest("[data-zoom-pan-ignore]") !== null;
      pressRef.current = { id: e.pointerId, x: e.clientX, y: e.clientY, ignored, moved: false };
      // A pin or control press stays its own: no capture, so its click lands on it.
      if (ignored || zoom <= 1) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      dragRef.current = {
        startX: e.clientX,
        startY: e.clientY,
        ox: offset.x,
        oy: offset.y,
        id: e.pointerId,
      };
      setDragging(true);
    },
    [zoom, offset],
  );

  const onPointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const press = pressRef.current;
    if (
      press?.id === e.pointerId &&
      Math.hypot(e.clientX - press.x, e.clientY - press.y) > TAP_SLOP
    )
      press.moved = true;
    const d = dragRef.current;
    if (d?.id !== e.pointerId) return;
    // Within the slop the press may still be a tap: the content stays put, so
    // the tap's point lands on the pixel that was under it.
    if (press?.id === e.pointerId && !press.moved) return;
    setOffset({ x: d.ox + (e.clientX - d.startX), y: d.oy + (e.clientY - d.startY) });
  }, []);

  const onPointerUp = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.id === e.pointerId) {
      dragRef.current = null;
      setDragging(false);
      if (e.currentTarget.hasPointerCapture(e.pointerId))
        e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }, []);

  const transform = `translate(${String(offset.x)}px, ${String(offset.y)}px) scale(${String(zoom)})`;

  return (
    <div
      ref={rootRef}
      className={cn(
        "group relative overflow-clip rounded border border-line/50 bg-bubble/20",
        className,
      )}
    >
      <div
        ref={surfaceRef}
        className={cn(
          "size-full",
          // Zoomed, a finger pans the content, not the page: a surface that
          // left touch to the browser would scroll it and cancel the drag on
          // its first move. A long press on text still selects.
          zoom > 1
            ? "cursor-grab touch-none active:cursor-grabbing"
            : onTap
              ? "cursor-crosshair"
              : selectable
                ? "cursor-default"
                : "cursor-zoom-in",
        )}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onClick={() => {
          const press = pressRef.current;
          pressRef.current = null;
          if (!onTap || !press || press.ignored || press.moved) return;
          onTap({ clientX: press.x, clientY: press.y });
        }}
        onDoubleClick={() => {
          if (!doubleClickZoom) return;
          if (zoom > 1) {
            reset();
          } else {
            applyZoom(ZOOM_STEP * 2);
          }
        }}
      >
        <div
          className={cn("flex size-full items-center justify-center", !selectable && "select-none")}
          style={{ transform, transition: dragging ? "none" : "transform 80ms ease-out" }}
        >
          {children}
        </div>
      </div>
      <div className="reveal-fade absolute right-2 bottom-2 flex items-center gap-1 rounded-md border border-line/60 bg-content/85 p-0.5 shadow-sm backdrop-blur">
        <ZoomButton
          label="Zoom out"
          onClick={() => {
            applyZoom(1 / ZOOM_STEP);
          }}
          disabled={zoom <= MIN_ZOOM}
        >
          <Minus className="size-3.5" />
        </ZoomButton>
        <span className="min-w-9 text-center text-[0.65rem] tabular-nums text-t3">
          {Math.round(zoom * 100)}%
        </span>
        <ZoomButton
          label="Zoom in"
          onClick={() => {
            applyZoom(ZOOM_STEP);
          }}
          disabled={zoom >= MAX_ZOOM}
        >
          <Plus className="size-3.5" />
        </ZoomButton>
        <ZoomButton
          label="Reset"
          onClick={reset}
          disabled={zoom === MIN_ZOOM && offset.x === 0 && offset.y === 0}
        >
          <RotateCcw className="size-3.5" />
        </ZoomButton>
      </div>
    </div>
  );
}

function ZoomButton({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      className="inline-flex size-6 items-center justify-center rounded text-t3 transition-colors hover:bg-bubble hover:text-t1 disabled:pointer-events-none disabled:opacity-40"
    >
      {children}
    </button>
  );
}
