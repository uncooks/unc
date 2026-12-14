"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { acquirePositionedRoot } from "@/components/comments/positioned-root";
import { clientRectToContentRect } from "@/components/comments/use-text-comment-anchors";
import { cn } from "@/lib/utils";
import {
  clipToAncestors,
  clusterTarget,
  dockSets,
  drawnExtents,
  groupRows,
  joinRuns,
  mergeOverlapping,
  nearestAbove,
  nearestBelow,
  nextTarget,
  placeStops,
  type Band,
  type ChangeKind,
  type ChangeRun,
  type DiffRow,
  type DockSets,
  type Extent,
  type MeasuredGroup,
  type RailPlacement,
  type Stop,
} from "./change-rail-geometry";

/** Smallest drawn bar, and the space kept clear beside an edge cluster. */
const MIN_BAR = 8;
const EDGE_GAP = 4;
/** A pill's inset from the visible edge plus its height and a gap: what it covers. */
const PILL_BAND = 8 + 24 + 4;

const SCALAR_FIELDS = '[data-testid="document-diff-scalar-changes"]';

/** One change: the elements it marks, and the element a reveal scrolls to. */
interface ChangeGroup {
  elements: HTMLElement[];
  reveal: HTMLElement;
  kind: ChangeKind;
  /** Vertically clipping ancestors below the scroll root, innermost first. */
  chain: HTMLElement[];
}

interface RailLayout {
  groups: ChangeGroup[];
  stops: Stop[];
  placement: RailPlacement;
  docks: DockSets;
}

/** Vertically clipping ancestors of `element` below `root`, innermost first. */
function clippingChain(
  element: HTMLElement,
  root: HTMLElement,
  cache: Map<HTMLElement, boolean>,
): HTMLElement[] {
  const chain: HTMLElement[] = [];
  for (let node = element.parentElement; node && node !== root; node = node.parentElement) {
    let clips = cache.get(node);
    if (clips === undefined) {
      clips = getComputedStyle(node).overflowY !== "visible";
      cache.set(node, clips);
    }
    if (clips) chain.push(node);
  }
  return chain;
}

function hasBox(element: HTMLElement): boolean {
  return element.getClientRects().length > 0;
}

function markKind(element: HTMLElement): ChangeKind {
  const value = element.dataset.diffBlock ?? element.dataset.diff;
  return value === "deleted" || value === "mixed" ? value : "inserted";
}

/**
 * The rendered body's changes: a changed diagram block is one run (its Source
 * spans are inside it), every other diff mark is a run. Mark runs separated by
 * whitespace alone join into one change.
 */
function renderedGroups(
  content: HTMLElement,
  root: HTMLElement,
  cache: Map<HTMLElement, boolean>,
  contextIds: Map<HTMLElement | null, number>,
): ChangeGroup[] {
  const marks = Array.from(
    content.querySelectorAll<HTMLElement>("[data-diff-block], [data-diff]"),
  ).filter(
    (element) =>
      (element.matches("[data-diff-block]") ||
        !element.parentElement?.closest("[data-diff-block]")) &&
      hasBox(element),
  );
  const chains = marks.map((element) => clippingChain(element, root, cache));
  const contextOf = (chain: HTMLElement[]) => {
    const inner = chain[0] ?? null;
    let id = contextIds.get(inner);
    if (id === undefined) {
      id = contextIds.size;
      contextIds.set(inner, id);
    }
    return id;
  };
  const range = document.createRange();
  const runs: ChangeRun[] = marks.map((element, index) => {
    const previous = marks[index - 1];
    let joinsPrevious = false;
    // A changed diagram is always its own stop: adjacent prose edits keep theirs.
    const block =
      element.hasAttribute("data-diff-block") || previous?.hasAttribute("data-diff-block");
    if (previous && !block && !previous.contains(element)) {
      range.setStartAfter(previous);
      range.setEndBefore(element);
      joinsPrevious = range.toString().trim() === "";
    }
    return { kind: markKind(element), context: contextOf(chains[index] ?? []), joinsPrevious };
  });
  return joinRuns(runs).map((group) => {
    const elements = marks.slice(group.start, group.end + 1);
    const first = elements[0] ?? content;
    return { elements, reveal: first, kind: group.kind, chain: chains[group.start] ?? [] };
  });
}

function rowKind(row: HTMLTableRowElement): DiffRow["kind"] {
  const inserted = row.querySelector(".diff-code-insert") !== null;
  const deleted = row.querySelector(".diff-code-delete") !== null;
  if (inserted && deleted) return "mixed";
  if (inserted) return "inserted";
  if (deleted) return "deleted";
  return null;
}

/** The line diff's changes: consecutive changed source rows of one hunk. */
function lineGroups(
  content: HTMLElement,
  root: HTMLElement,
  cache: Map<HTMLElement, boolean>,
): ChangeGroup[] {
  const hunks = Array.from(
    content.querySelectorAll<HTMLTableSectionElement>("tbody.diff-hunk"),
  ).map((body) => Array.from(body.rows));
  const described = hunks.map((rows) =>
    rows.map((row) => ({ isLine: row.classList.contains("diff-line"), kind: rowKind(row) })),
  );
  return groupRows(described).flatMap((group) => {
    const elements = group.rows.flatMap(([hunk, index]) => {
      const row = hunks[hunk]?.[index];
      return row ? [row] : [];
    });
    const first = elements[0];
    if (!first) return [];
    // Reveals target the first changed cell so a split pane scrolls to that side.
    const reveal =
      first.querySelector<HTMLElement>(".diff-code-insert, .diff-code-delete") ?? first;
    return [{ elements, reveal, kind: group.kind, chain: clippingChain(first, root, cache) }];
  });
}

function extentOf(elements: readonly HTMLElement[], root: HTMLElement): Extent | null {
  let top = Infinity;
  let bottom = -Infinity;
  for (const element of elements) {
    for (const rect of element.getClientRects()) {
      const content = clientRectToContentRect(rect, root);
      top = Math.min(top, content.top);
      bottom = Math.max(bottom, content.bottom);
    }
  }
  return Number.isFinite(top) && bottom > top ? { top, bottom } : null;
}

function bandOf(element: HTMLElement, root: HTMLElement, id: number): Band {
  const box = element.getBoundingClientRect();
  const top = box.top + element.clientTop;
  const content = clientRectToContentRect(
    { left: box.left, right: box.right, top, bottom: top + element.clientHeight },
    root,
  );
  return { id, top: content.top, bottom: content.bottom };
}

/** Whether a group's reveal point is inside every clipping ancestor and the viewport. */
function revealPointShown(group: ChangeGroup, root: HTMLElement, bands: readonly Band[]): boolean {
  const rect = group.reveal.getClientRects()[0];
  if (!rect) return false;
  const point = clientRectToContentRect(rect, root);
  const viewport = { top: root.scrollTop, bottom: root.scrollTop + root.clientHeight };
  return [...bands, viewport].every((band) => point.top < band.bottom && point.bottom > band.top);
}

function measure(
  content: HTMLElement,
  root: HTMLElement,
  mode: "rendered" | "lines",
  active: number | null,
): RailLayout {
  const cache = new Map<HTMLElement, boolean>();
  const contextIds = new Map<HTMLElement | null, number>([[null, 0]]);
  const scalars: ChangeGroup[] = Array.from(
    content.querySelectorAll<HTMLElement>(SCALAR_FIELDS),
  ).map((section) => ({
    elements: [section],
    reveal: section,
    kind: "changed",
    chain: clippingChain(section, root, cache),
  }));
  const body =
    mode === "rendered"
      ? renderedGroups(content, root, cache, contextIds)
      : lineGroups(content, root, cache);
  const candidates = [...scalars, ...body];
  const bandIds = new Map<HTMLElement, number>();
  const bandId = (element: HTMLElement) => {
    let id = bandIds.get(element);
    if (id === undefined) {
      id = bandIds.size + 1;
      bandIds.set(element, id);
    }
    return id;
  };
  const groups: ChangeGroup[] = [];
  const measured: MeasuredGroup[] = [];
  for (const group of candidates) {
    const extent = extentOf(group.elements, root);
    if (!extent) continue;
    groups.push(group);
    measured.push({
      ...extent,
      kind: group.kind,
      context: group.chain[0] ? bandId(group.chain[0]) : 0,
    });
  }
  const stops = mergeOverlapping(measured);
  const bands = new Map<number, Band>();
  const placed = stops.map((stop) => {
    const chain = groups[stop.targets[0] ?? 0]?.chain ?? [];
    const chainBands = chain.map((element) => {
      const id = bandId(element);
      const band = bands.get(id) ?? bandOf(element, root, id);
      bands.set(id, band);
      return band;
    });
    return {
      stop,
      chainBands,
      clipped: clipToAncestors(stop, chainBands),
      band: chainBands[0] ?? null,
    };
  });
  // The active stop, when its reveal target is currently visible; `placeStops`
  // decides what that means for its bar.
  const activeGroup = active === null ? undefined : groups[active];
  const activeStop =
    active === null ? -1 : stops.findIndex((stop) => stop.targets.includes(active));
  const revealed =
    activeGroup &&
    activeStop >= 0 &&
    revealPointShown(activeGroup, root, placed[activeStop]?.chainBands ?? [])
      ? activeStop
      : null;
  const placement = placeStops(placed, bands, { minBar: MIN_BAR, gap: EDGE_GAP }, revealed);
  const docks = dockSets(
    drawnExtents(placement, stops.length),
    { top: root.scrollTop, bottom: root.scrollTop + root.clientHeight },
    PILL_BAND,
  );
  return { groups, stops, placement, docks };
}

const KIND_LABEL: Record<ChangeKind, string> = {
  inserted: "added",
  deleted: "removed",
  mixed: "replaced",
  changed: "changed",
};

const KIND_FILL: Record<ChangeKind, string> = {
  inserted: "bg-emerald-500",
  deleted: "bg-red-500",
  mixed: "bg-[linear-gradient(to_bottom,var(--color-red-500)_50%,var(--color-emerald-500)_50%)]",
  changed: "bg-t3",
};

function changeCount(count: number): string {
  return `${String(count)} ${count === 1 ? "change" : "changes"}`;
}

/**
 * The document diff's change rail, on the right of the reading column: a bar
 * per change that scrolls with the content, a bar per code-block edge hiding
 * changes, and sticky pills counting the changes above and below the view.
 * It mirrors the comment rail on the left, in the diff's own colours.
 */
export function ChangeRail({
  content,
  mode,
}: {
  /** The fields wrapper inside the scroll area. */
  content: HTMLElement | null;
  mode: "rendered" | "lines";
}) {
  const root = content?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]') ?? null;
  const host = root?.parentElement ?? null;
  const [layout, setLayout] = useState<RailLayout | null>(null);
  const [active, setActive] = useState<number | null>(null);
  // The revealed stop's elements carry an unstyled `data-diff-active` marker;
  // only the active bar's ring shows the reveal.
  const marked = useRef<HTMLElement[]>([]);
  // Read by the measuring frame; a reveal re-measures even when nothing scrolls.
  const activeRef = useRef<number | null>(null);
  const remeasure = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!content || !root) return;
    const release = acquirePositionedRoot(root);
    let frame: number | null = null;
    const run = () => {
      frame = null;
      setLayout(measure(content, root, mode, activeRef.current));
    };
    const schedule = () => {
      frame ??= requestAnimationFrame(run);
    };
    schedule();
    remeasure.current = schedule;
    // Capture: a code block's own scroll moves its hidden edits too.
    root.addEventListener("scroll", schedule, { capture: true, passive: true });
    window.addEventListener("resize", schedule);
    const resize = new ResizeObserver(schedule);
    resize.observe(root);
    resize.observe(content);
    const mutation = new MutationObserver(schedule);
    mutation.observe(content, {
      childList: true,
      subtree: true,
      characterData: true,
      // A diagram's After/Before/Source toggle hides views by attribute.
      attributes: true,
      attributeFilter: ["hidden"],
    });
    return () => {
      root.removeEventListener("scroll", schedule, { capture: true });
      window.removeEventListener("resize", schedule);
      resize.disconnect();
      mutation.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
      remeasure.current = null;
      release();
    };
  }, [content, root, mode]);

  useEffect(
    () => () => {
      for (const element of marked.current) element.removeAttribute("data-diff-active");
    },
    [],
  );

  const reveal = useCallback(
    (group: ChangeGroup | undefined, index: number) => {
      if (!group) return;
      for (const element of marked.current) element.removeAttribute("data-diff-active");
      for (const element of group.elements) element.setAttribute("data-diff-active", "");
      marked.current = group.elements;
      activeRef.current = index;
      setActive(index);
      group.reveal.scrollIntoView({
        block: "center",
        // Line mode keeps the pane's horizontal scroll unless the cell is outside it.
        inline: mode === "rendered" ? "center" : "nearest",
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
      });
      remeasure.current?.();
    },
    [mode],
  );

  const activateStop = useCallback(
    (stopIndex: number | undefined, from: "start" | "end" = "start") => {
      if (!layout || stopIndex === undefined) return;
      const stop = layout.stops[stopIndex];
      if (!stop) return;
      const target = nextTarget(stop, active, from);
      reveal(layout.groups[target], target);
    },
    [layout, active, reveal],
  );

  if (!root || !host || !layout || layout.stops.length === 0) return null;
  const total = layout.stops.length;
  const activeStop = layout.stops.findIndex(
    (stop) => active !== null && stop.targets.includes(active),
  );

  const bars = (
    <nav
      data-change-rail=""
      aria-label="Document changes"
      className="pointer-events-none absolute top-0 right-2.5 z-10 h-0 w-2"
    >
      {layout.placement.bars.map((bar) => {
        const stop = layout.stops[bar.stop];
        if (!stop) return null;
        const position =
          stop.targets.length > 1 && active !== null ? stop.targets.indexOf(active) : -1;
        const onLine =
          stop.targets.length > 1
            ? ` (${String(position >= 0 ? position + 1 : 1)} of ${String(stop.targets.length)} on this line)`
            : "";
        return (
          <button
            key={`bar:${String(stop.targets[0])}`}
            type="button"
            data-change-rail-bar={bar.stop}
            aria-label={`Change ${String(bar.stop + 1)} of ${String(total)}, ${KIND_LABEL[stop.kind]}${onLine}`}
            aria-current={activeStop === bar.stop ? "true" : undefined}
            className="group/bar pointer-events-auto absolute right-0 flex w-2 cursor-pointer justify-end outline-none"
            style={{ top: bar.top, height: bar.bottom - bar.top }}
            onClick={() => {
              activateStop(bar.stop);
            }}
          >
            <span
              className={cn(
                "h-full w-1 rounded-full transition-[width] group-hover/bar:w-1.5 group-focus-visible/bar:[outline:var(--focus-ring)]",
                KIND_FILL[stop.kind],
                activeStop === bar.stop && "ring-2 ring-t2 ring-offset-1 ring-offset-content",
              )}
            />
          </button>
        );
      })}
      {layout.placement.clusters.map((cluster) => (
        <button
          key={`cluster:${String(cluster.by)}:${cluster.edge}`}
          type="button"
          data-change-rail-cluster={cluster.edge}
          aria-label={`${changeCount(cluster.stops.length).replace("change", "hidden change")} in this block`}
          className="group/bar pointer-events-auto absolute right-0 flex w-2 cursor-pointer justify-end outline-none"
          style={{ top: cluster.top, height: cluster.bottom - cluster.top }}
          onClick={() => {
            activateStop(clusterTarget(cluster), cluster.edge === "top" ? "end" : "start");
          }}
        >
          <span
            className={cn(
              "h-full w-1 rounded-full opacity-60 outline-1 outline-offset-1 outline-t3 outline-dashed group-hover/bar:opacity-100 group-focus-visible/bar:[outline:var(--focus-ring)]",
              KIND_FILL[cluster.kind],
            )}
          />
        </button>
      ))}
    </nav>
  );

  const pill = (direction: "above" | "below") => {
    const ids = layout.docks[direction];
    if (ids.length === 0) return null;
    return (
      <button
        type="button"
        data-change-rail-dock={direction}
        aria-label={`${changeCount(ids.length)} ${direction}; go to nearest`}
        className={cn(
          "pointer-events-auto absolute right-3 inline-flex h-6 cursor-pointer items-center gap-1 rounded-full border border-line bg-content px-2 text-11 text-t2 shadow-sm outline-none hover:text-t1 focus-visible:[outline:var(--focus-ring)]",
          direction === "above" ? "top-2" : "bottom-2",
        )}
        onClick={() => {
          if (direction === "above") activateStop(nearestAbove(layout.docks), "end");
          else activateStop(nearestBelow(layout.docks));
        }}
      >
        <span aria-hidden>{direction === "above" ? "▲" : "▼"}</span>
        {changeCount(ids.length)}
      </button>
    );
  };

  return (
    <>
      {createPortal(bars, root)}
      {createPortal(
        <div data-change-rail-docks="" className="pointer-events-none absolute inset-0 z-20">
          {pill("above")}
          {pill("below")}
        </div>,
        host,
      )}
    </>
  );
}
