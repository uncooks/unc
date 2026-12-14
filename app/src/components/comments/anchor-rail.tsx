"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";
import { layoutRail } from "./anchor-geometry";
import { acquirePositionedRoot } from "./positioned-root";
import { clientRectToContentRect } from "./use-text-comment-anchors";
import type { AnchorRailProps, RailDock } from "./types";

/** A rail pin's box; hosts centring a pin on a point anchor size its extent to this. */
export const RAIL_PIN_SIZE = 24;
/** Prose rails sit this far into their 32px gutter, centring the 24px lane. */
export const RAIL_GUTTER_INSET = 4;

interface RailGeometry {
  /** The scroll root's visible band, in its content coordinates. */
  top: number;
  bottom: number;
  /** pinRoot's content origin in scroll-root content coordinates. */
  originTop: number;
  /** pinRoot's scrollable height. */
  contentHeight: number;
  /** Lane x in pinRoot content coordinates, derived from the docks overlay. */
  left: number;
}

const sameGeometry = (a: RailGeometry, b: RailGeometry) =>
  a.top === b.top &&
  a.bottom === b.bottom &&
  a.originTop === b.originTop &&
  a.contentHeight === b.contentHeight &&
  a.left === b.left;

/**
 * Mount in a positioned overlay aligned with the scroll viewport; that overlay
 * holds the viewport-bound docks. Pins are portaled into `pinRoot` (default
 * `scrollRoot`) in content coordinates, so the browser scrolls them with the
 * content instead of a scroll handler chasing it. Adapters set style.left for
 * their exact gutter lane. Hosts own activation so they can reveal or mount
 * off-screen anchors first.
 */
export function AnchorRail({
  anchors,
  scrollRoot,
  pinRoot: pinRootProp,
  pinLeft,
  lane = "left",
  onActivate,
  label,
  activeId = null,
  disabled = false,
  pitch = 28,
  pinSize = RAIL_PIN_SIZE,
  pinShape = "circle",
  pinWidth = pinSize,
  className,
  style,
}: AnchorRailProps) {
  const pinRoot = pinRootProp ?? scrollRoot;
  const overlayRef = useRef<HTMLDivElement>(null);
  const [geometry, setGeometry] = useState<RailGeometry | null>(null);
  const measureRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!scrollRoot || !pinRoot) return;
    const release = acquirePositionedRoot(pinRoot);
    let frame: number | null = null;
    const measure = () => {
      frame = null;
      const top = scrollRoot.scrollTop;
      const pinBox = pinRoot.getBoundingClientRect();
      const originTop =
        pinRoot === scrollRoot
          ? 0
          : clientRectToContentRect(pinBox, scrollRoot).top + pinRoot.clientTop - pinRoot.scrollTop;
      const overlay = overlayRef.current?.getBoundingClientRect();
      const next: RailGeometry = {
        top,
        bottom: top + scrollRoot.clientHeight,
        originTop,
        contentHeight: pinRoot.scrollHeight,
        left: overlay ? overlay.left - pinBox.left - pinRoot.clientLeft + pinRoot.scrollLeft : 0,
      };
      setGeometry((previous) => (previous && sameGeometry(previous, next) ? previous : next));
    };
    const schedule = () => {
      frame ??= requestAnimationFrame(measure);
    };
    measureRef.current = schedule;
    schedule();
    scrollRoot.addEventListener("scroll", schedule, { passive: true });
    if (pinRoot !== scrollRoot) pinRoot.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
    observer?.observe(scrollRoot);
    observer?.observe(pinRoot);
    for (const child of pinRoot.children) observer?.observe(child);
    return () => {
      measureRef.current = null;
      scrollRoot.removeEventListener("scroll", schedule);
      pinRoot.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      observer?.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
      release();
    };
  }, [scrollRoot, pinRoot]);
  // Anchors move with content changes the observers may not see (e.g. a new
  // highlight); their layer origin and height are re-read with them.
  useEffect(() => {
    measureRef.current?.();
  }, [anchors, style?.left]);
  const layout = useMemo(
    () =>
      geometry
        ? layoutRail({
            anchors,
            viewport: { top: geometry.top, bottom: geometry.bottom },
            content: {
              top: geometry.originTop,
              bottom: geometry.originTop + geometry.contentHeight,
            },
            pitch,
            pinSize,
          })
        : null,
    [anchors, geometry, pitch, pinSize],
  );
  const byId = useMemo(() => new Map(anchors.map((anchor) => [anchor.id, anchor])), [anchors]);
  if (!scrollRoot || !pinRoot || anchors.length === 0) return null;
  const visible = !!geometry && !!layout && geometry.bottom > geometry.top;
  const badge = pinShape === "badge";
  // The dot leaves a hover ring inside the pin's box: 2px at full size, 1px when compact.
  const dotSize = Math.max(1, pinSize - (pinSize < RAIL_PIN_SIZE ? 2 : 4));
  const dock = (ids: string[], placement: RailDock | null, direction: "above" | "below") => {
    const nearest = ids[0];
    if (!placement || !nearest) return null;
    return (
      <button
        type="button"
        disabled={disabled}
        aria-label={`${String(ids.length)} ${ids.length === 1 ? "anchor" : "anchors"} ${direction}; open nearest`}
        data-comment-rail-stack={direction}
        className="pointer-events-auto absolute left-0 flex flex-col items-center justify-center overflow-hidden rounded-6 bg-tone-attention-soft text-11 leading-none text-t1 outline-none focus-visible:[outline:var(--focus-ring)] disabled:opacity-50"
        style={{ top: placement.y, width: pinWidth, height: placement.height, minHeight: 0 }}
        onClick={() => {
          onActivate(nearest);
        }}
      >
        <span aria-hidden>{direction === "above" ? "↑" : "↓"}</span>
        <span aria-hidden>{String(ids.length)}</span>
      </button>
    );
  };
  return (
    <>
      <div
        ref={overlayRef}
        data-comment-rail={lane}
        data-comment-rail-docks=""
        className={cn(
          "pointer-events-none absolute top-0 z-20 motion-reduce:transition-none",
          className,
        )}
        style={{
          left: lane === "new" ? "50%" : 0,
          width: pinWidth,
          height: geometry ? geometry.bottom - geometry.top : 0,
          ...style,
        }}
      >
        {visible && dock(layout.above, layout.topDock, "above")}
        {visible && dock(layout.below, layout.bottomDock, "below")}
      </div>
      {visible &&
        createPortal(
          <nav
            aria-label={label}
            data-comment-rail={lane}
            data-comment-rail-pins=""
            className="pointer-events-none absolute top-0 z-10 h-0"
            style={{ left: pinLeft ?? geometry.left, width: pinWidth }}
          >
            {layout.pins.map(({ id, y }) => {
              const anchor = byId.get(id);
              if (!anchor) return null;
              return (
                <button
                  key={id}
                  type="button"
                  disabled={disabled}
                  aria-label={anchor.label ?? `Comment ${anchor.face}`}
                  aria-current={activeId === id ? "true" : undefined}
                  data-comment-rail-pin={id}
                  className={cn(
                    "group pointer-events-auto absolute left-0 grid place-items-center outline-none focus-visible:[outline:var(--focus-ring)] disabled:opacity-50",
                    badge ? "rounded-6" : "rounded-full hover:bg-tone-attention-soft",
                  )}
                  style={{ top: y - geometry.originTop, width: pinWidth, height: pinSize }}
                  onClick={() => {
                    onActivate(id);
                  }}
                >
                  <span
                    className={cn(
                      "grid place-items-center bg-tone-attention text-11 font-semibold text-[#23221e]",
                      badge
                        ? "rounded-6 leading-none group-hover:bg-[color-mix(in_srgb,var(--tone-attention),var(--t1)_18%)]"
                        : "rounded-full",
                      activeId === id && "outline-2 outline-offset-1 outline-tone-attention",
                    )}
                    style={
                      badge
                        ? { width: pinWidth, height: pinSize }
                        : { width: dotSize, height: dotSize }
                    }
                  >
                    {anchor.face}
                  </span>
                </button>
              );
            })}
          </nav>,
          pinRoot,
        )}
    </>
  );
}
