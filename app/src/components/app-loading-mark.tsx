"use client";

import { UncLoadingMark } from "@/components/brand-mark";
import { cn } from "@/lib/utils";

/**
 * The start time every mounted mark's stroke animation shares, and how many
 * marks hold it. A document open swaps the route's `loading.tsx` mark for the
 * editor's own one; two elements means two CSS animations, and without a
 * shared start the second one snaps back to the faint end mid-breath. The first mark to
 * mount keeps its own clock — the server-rendered one is already animating
 * before hydration, so moving it would be the very jump this exists to stop —
 * and every later mark adopts it. Released when the last mark unmounts, so the
 * next wait starts fresh.
 */
let anchor: CSSNumberish | null = null;
let holders = 0;

function joinSharedClock(svg: SVGSVGElement | null): (() => void) | undefined {
  if (!svg) return undefined;
  // Empty under `prefers-reduced-motion`, where the stylesheet removes the
  // animation: nothing to keep in step, and still a holder of nothing.
  const animations = svg.getAnimations({ subtree: true });
  anchor ??= animations[0]?.startTime ?? document.timeline.currentTime;
  // Both paths take the same start; the second path's offset is its
  // `animation-delay`, which lives in the effect timing and survives this.
  for (const animation of animations) animation.startTime = anchor;
  holders += 1;
  return () => {
    holders -= 1;
    if (holders === 0) anchor = null;
  };
}

/**
 * The main surface's loading state: a route's whole content column with
 * nothing in it yet, on the project page and the document page (their route
 * `loading.tsx` and the document editor). Renders a transparent, full-height
 * container with the brand mark breathing in the centre; the caller's
 * wrapper paints the `.surface-page` under it. Task pages load as
 * `TaskPageSkeleton`, and everything that is not the main surface loads as a
 * skeleton of its own layout.
 *
 * The mark is inline SVG (`components/brand-mark.tsx`), which is what lets it
 * both take the theme's ink through `currentColor` and be animated from the
 * stylesheet. Held at 60% so a route change reads as a pause, not as an event.
 */
export function AppLoadingMark({
  className,
  "data-testid": testId = "app-loading-mark",
}: {
  className?: string;
  "data-testid"?: string;
}) {
  return (
    <div
      role="status"
      className={cn(
        "flex h-full min-h-0 w-full flex-1 items-center justify-center bg-transparent",
        className,
      )}
      data-testid={testId}
    >
      <span className="sr-only">Loading…</span>
      <UncLoadingMark ref={joinSharedClock} className="text-t1 opacity-60" />
    </div>
  );
}
