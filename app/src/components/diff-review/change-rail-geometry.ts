/**
 * Pure geometry of the document diff's change rail: which marks form one
 * change, where each change is drawn, and which controls reach the ones the
 * reader cannot see. The DOM adapter (`change-rail.tsx`) measures; everything
 * that decides lives here so it can be tested without a layout engine.
 *
 * Coordinates are scroll-root content coordinates (viewport + scroll offset).
 */

export type ChangeKind = "inserted" | "deleted" | "mixed" | "changed";

export interface Extent {
  top: number;
  bottom: number;
}

export function combineKinds(a: ChangeKind, b: ChangeKind): ChangeKind {
  if (a === b) return a;
  if (a === "changed" || b === "changed") return "changed";
  return "mixed";
}

/** One marked element in document order. */
export interface ChangeRun {
  kind: ChangeKind;
  /** Nearest vertically clipping ancestor below the scroll root (0 = the root). */
  context: number;
  /** Only whitespace separates it from the previous run. */
  joinsPrevious: boolean;
}

/** Runs `start..end` (inclusive) form one change. */
export interface RunGroup {
  start: number;
  end: number;
  kind: ChangeKind;
  context: number;
}

/**
 * Consecutive runs separated by whitespace only are one change: a replacement
 * (deleted then inserted) or an inserted section spanning paragraphs. Runs
 * never join across clipping contexts, so a code fence's edit stays apart from
 * the prose around the fence.
 */
export function joinRuns(runs: readonly ChangeRun[]): RunGroup[] {
  const groups: RunGroup[] = [];
  runs.forEach((run, index) => {
    const last = groups.at(-1);
    if (last && run.joinsPrevious && last.context === run.context && last.end === index - 1) {
      last.end = index;
      last.kind = combineKinds(last.kind, run.kind);
    } else {
      groups.push({ start: index, end: index, kind: run.kind, context: run.context });
    }
  });
  return groups;
}

/** A table row of the line diff. Widget rows (comments) are not source lines. */
export interface DiffRow {
  isLine: boolean;
  /** Null for an unchanged line. */
  kind: "inserted" | "deleted" | "mixed" | null;
}

/**
 * Consecutive changed source lines of one hunk are one change. Comment widget
 * rows between them do not split it; an unchanged line or a hunk boundary does.
 * Returns row indices per hunk as `[hunk, row]` pairs.
 */
export function groupRows(
  hunks: readonly (readonly DiffRow[])[],
): { rows: [number, number][]; kind: ChangeKind }[] {
  const groups: { rows: [number, number][]; kind: ChangeKind }[] = [];
  hunks.forEach((rows, hunk) => {
    let open: { rows: [number, number][]; kind: ChangeKind } | null = null;
    rows.forEach((row, index) => {
      if (!row.isLine) return;
      if (row.kind === null) {
        open = null;
        return;
      }
      if (open) {
        open.rows.push([hunk, index]);
        open.kind = combineKinds(open.kind, row.kind);
      } else {
        open = { rows: [[hunk, index]], kind: row.kind };
        groups.push(open);
      }
    });
  });
  return groups;
}

/** A measured change, before visibility. */
export interface MeasuredGroup extends Extent {
  kind: ChangeKind;
  context: number;
}

/** One rail stop: changes sharing a line, in document order. */
export interface Stop extends Extent {
  /** Indices into the measured groups, in document order. */
  targets: number[];
  kind: ChangeKind;
  context: number;
}

/**
 * Changes on one line share a bar: consecutive groups merge when they share a
 * clipping context and their UNCLIPPED extents overlap. Clipped positions are
 * never compared, so edits hidden in a fence cannot fold into prose that
 * happens to sit at the same screen height.
 */
export function mergeOverlapping(groups: readonly MeasuredGroup[]): Stop[] {
  const stops: Stop[] = [];
  groups.forEach((group, index) => {
    const last = stops.at(-1);
    if (
      last &&
      last.context === group.context &&
      group.top < last.bottom &&
      group.bottom > last.top
    ) {
      last.targets.push(index);
      last.top = Math.min(last.top, group.top);
      last.bottom = Math.max(last.bottom, group.bottom);
      last.kind = combineKinds(last.kind, group.kind);
    } else {
      stops.push({
        targets: [index],
        top: group.top,
        bottom: group.bottom,
        kind: group.kind,
        context: group.context,
      });
    }
  });
  return stops;
}

/** A vertically clipping ancestor's visible band. */
export interface Band extends Extent {
  id: number;
}

export type Clipped =
  | {
      visible: true;
      top: number;
      bottom: number;
      /** The innermost band cut this edge of the extent. */
      cutTop: boolean;
      cutBottom: boolean;
    }
  | { visible: false; by: number; edge: "top" | "bottom" };

/**
 * Clips an extent by its ancestors' bands, innermost first, on the vertical
 * axis only: an edit scrolled sideways out of a long line is still at a
 * visible line, and keeps its bar there.
 */
export function clipToAncestors(extent: Extent, bands: readonly Band[]): Clipped {
  let top = extent.top;
  let bottom = extent.bottom;
  const inner = bands[0];
  for (const band of bands) {
    const nextTop = Math.max(top, band.top);
    const nextBottom = Math.min(bottom, band.bottom);
    if (nextBottom <= nextTop) {
      return { visible: false, by: band.id, edge: top >= band.bottom ? "bottom" : "top" };
    }
    top = nextTop;
    bottom = nextBottom;
  }
  return {
    visible: true,
    top,
    bottom,
    cutTop: !!inner && extent.top < inner.top,
    cutBottom: !!inner && extent.bottom > inner.bottom,
  };
}

export interface RailMetrics {
  /** Smallest drawn bar. */
  minBar: number;
  /** Space kept clear beside an edge control. */
  gap: number;
}

export interface PlacedStop {
  stop: Stop;
  clipped: Clipped;
  /** The stop's innermost band, if any. */
  band: Band | null;
}

export interface RailBar extends Extent {
  /** Index into the stops. */
  stop: number;
}

/** Stops behind one edge of a clipping ancestor, reached one at a time. */
export interface EdgeCluster extends Extent {
  by: number;
  edge: "top" | "bottom";
  /** Stop indices in document order. */
  stops: number[];
  kind: ChangeKind;
}

export interface RailPlacement {
  bars: RailBar[];
  clusters: EdgeCluster[];
}

function padBar(extent: Extent, minBar: number): Extent {
  const height = extent.bottom - extent.top;
  if (height >= minBar) return { top: extent.top, bottom: extent.bottom };
  const middle = (extent.top + extent.bottom) / 2;
  return { top: middle - minBar / 2, bottom: middle + minBar / 2 };
}

const overlaps = (a: Extent, b: Extent) => a.top < b.bottom && a.bottom > b.top;

/**
 * Draws each visible stop as a bar and folds hidden ones into one control per
 * (ancestor, edge). A mounted cluster reserves a band at its edge; a visible
 * stop of that ancestor joins it when it overlaps the band or is too short to
 * draw. Every bar is trimmed off its block's reserved bands, and one with no
 * room left folds in, so no two controls share pixels. A partly visible stop
 * only joins the cluster at the edge that cut it.
 *
 * `revealed` is the active stop while its reveal point is on screen: while a
 * full bar fits outside its block's cluster bands it stays that bar, so its
 * cluster does not offer it again and a pill counts it only by the usual
 * pill-band rule. With less room, or scrolled away, it folds as usual.
 */
export function placeStops(
  placed: readonly PlacedStop[],
  bands: ReadonlyMap<number, Band>,
  { minBar, gap }: RailMetrics,
  revealed: number | null = null,
): RailPlacement {
  const clusters = new Map<string, EdgeCluster>();
  const key = (by: number, edge: "top" | "bottom") => `${String(by)}:${edge}`;
  placed.forEach(({ clipped }, index) => {
    if (clipped.visible || index === revealed) return;
    const band = bands.get(clipped.by);
    if (!band) return;
    const id = key(clipped.by, clipped.edge);
    const existing = clusters.get(id);
    const kind = placed[index]?.stop.kind ?? "changed";
    if (existing) {
      existing.stops.push(index);
      existing.kind = combineKinds(existing.kind, kind);
    } else {
      clusters.set(id, {
        by: clipped.by,
        edge: clipped.edge,
        stops: [index],
        kind,
        ...(clipped.edge === "bottom"
          ? { top: band.bottom - minBar, bottom: band.bottom }
          : { top: band.top, bottom: band.top + minBar }),
      });
    }
  });
  const reserve = (cluster: EdgeCluster, band: Band): Extent =>
    cluster.edge === "bottom"
      ? { top: band.bottom - minBar - gap, bottom: band.bottom }
      : { top: band.top, bottom: band.top + minBar + gap };

  const bars: RailBar[] = [];
  placed.forEach(({ clipped, band }, index) => {
    if (!clipped.visible) return;
    const top = band ? clusters.get(key(band.id, "top")) : undefined;
    const bottom = band ? clusters.get(key(band.id, "bottom")) : undefined;
    const join = (cluster: EdgeCluster) => {
      cluster.stops.push(index);
      cluster.kind = combineKinds(cluster.kind, placed[index]?.stop.kind ?? "changed");
    };
    if (band && index !== revealed) {
      const short = clipped.bottom - clipped.top < minBar;
      const candidates: EdgeCluster[] = [];
      // The edge that cut the stop owns it; an uncut stop goes to the band it overlaps.
      if (clipped.cutBottom && !clipped.cutTop) {
        if (bottom) candidates.push(bottom);
      } else if (clipped.cutTop && !clipped.cutBottom) {
        if (top) candidates.push(top);
      } else if (!clipped.cutTop && !clipped.cutBottom) {
        const middle = (clipped.top + clipped.bottom) / 2;
        const ordered = [top, bottom]
          .filter((cluster): cluster is EdgeCluster => !!cluster)
          .toSorted(
            (a, b) =>
              Math.abs((a.top + a.bottom) / 2 - middle) - Math.abs((b.top + b.bottom) / 2 - middle),
          );
        candidates.push(...ordered);
      }
      const cutByEdge = clipped.cutTop !== clipped.cutBottom;
      const joined = candidates.find(
        (cluster) => overlaps(clipped, reserve(cluster, band)) || (short && cutByEdge),
      );
      if (joined) {
        join(joined);
        return;
      }
    }
    // A bar keeps off every reserved cluster band of its block: a stop cut at
    // both edges, or the revealed one, spans them otherwise.
    const topReserve = top && band ? reserve(top, band) : null;
    const bottomReserve = bottom && band ? reserve(bottom, band) : null;
    const trimmed = {
      top: topReserve ? Math.max(clipped.top, topReserve.bottom) : clipped.top,
      bottom: bottomReserve ? Math.min(clipped.bottom, bottomReserve.top) : clipped.bottom,
    };
    if (trimmed.bottom - trimmed.top >= minBar) {
      bars.push({ stop: index, ...trimmed });
      return;
    }
    if (trimmed.top === clipped.top && trimmed.bottom === clipped.bottom) {
      bars.push({ stop: index, ...padBar(clipped, minBar) });
      return;
    }
    // No room for a bar beside the clusters: it folds into the one it reaches.
    const reaches =
      bottom && bottomReserve && overlaps(clipped, bottomReserve) ? bottom : (top ?? bottom);
    if (reaches) join(reaches);
  });
  const ordered = [...clusters.values()].map((cluster) => ({
    ...cluster,
    stops: cluster.stops.toSorted((a, b) => a - b),
  }));
  return { bars, clusters: ordered };
}

/** The stop a cluster activates: nearest to its edge from inside the band. */
export function clusterTarget(cluster: EdgeCluster): number | undefined {
  return cluster.edge === "bottom" ? cluster.stops[0] : cluster.stops.at(-1);
}

/** Where each stop is drawn: its bar, or its cluster's control. */
export function drawnExtents(placement: RailPlacement, stopCount: number): (Extent | null)[] {
  const drawn: (Extent | null)[] = Array.from({ length: stopCount }, () => null);
  for (const bar of placement.bars) drawn[bar.stop] = bar;
  for (const cluster of placement.clusters) for (const stop of cluster.stops) drawn[stop] = cluster;
  return drawn;
}

export interface DockSets {
  /** Stop indices in document order. */
  above: number[];
  below: number[];
}

/**
 * Stops counted by the sticky pills. Pass 1: drawn entirely beyond the visible
 * band. Pass 2, per mounted pill only: stops drawn entirely inside the pill's
 * band, which the pill covers. Without a pill nothing is reserved, so a pill
 * can never mount for a change it alone hides.
 */
export function dockSets(
  drawn: readonly (Extent | null)[],
  viewport: Extent,
  pillBand: number,
): DockSets {
  const above: number[] = [];
  const below: number[] = [];
  drawn.forEach((extent, index) => {
    if (!extent) return;
    if (extent.bottom <= viewport.top) above.push(index);
    else if (extent.top >= viewport.bottom) below.push(index);
  });
  const hasAbove = above.length > 0;
  const hasBelow = below.length > 0;
  drawn.forEach((extent, index) => {
    if (!extent || above.includes(index) || below.includes(index)) return;
    if (hasAbove && extent.top >= viewport.top && extent.bottom <= viewport.top + pillBand)
      above.push(index);
    else if (
      hasBelow &&
      extent.bottom <= viewport.bottom &&
      extent.top >= viewport.bottom - pillBand
    )
      below.push(index);
  });
  return { above: above.toSorted((a, b) => a - b), below: below.toSorted((a, b) => a - b) };
}

/** Nearest stop the top pill reaches: last above, in document order. */
export function nearestAbove(sets: DockSets): number | undefined {
  return sets.above.at(-1);
}

/** Nearest stop the bottom pill reaches: first below, in document order. */
export function nearestBelow(sets: DockSets): number | undefined {
  return sets.below[0];
}

/**
 * The target a stop activation reveals. Re-activating the active stop walks
 * its targets (edits sharing a line, possibly beyond the horizontal view);
 * entering from above starts at the last target.
 */
export function nextTarget(
  stop: Stop,
  active: number | null,
  from: "start" | "end" = "start",
): number {
  const index = active === null ? -1 : stop.targets.indexOf(active);
  if (index >= 0) return stop.targets[(index + 1) % stop.targets.length] ?? stop.targets[0] ?? 0;
  return (from === "end" ? stop.targets.at(-1) : stop.targets[0]) ?? 0;
}
