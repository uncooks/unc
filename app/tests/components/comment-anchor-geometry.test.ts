import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AnchorRail } from "@/components/comments/anchor-rail";
import {
  hitTest,
  layoutRail,
  orderAnchors,
  unionPath,
} from "@/components/comments/anchor-geometry";
import {
  useTextCommentAnchors,
  clientRectToContentRect,
  contentRectToClientRect,
  contentRectToHostRect,
} from "@/components/comments/use-text-comment-anchors";
import type { AnchorExtent, RailLayout, Rect } from "@/components/comments/types";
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
  type PlacedStop,
  type Stop,
} from "@/components/diff-review/change-rail-geometry";

const rect = (left: number, top: number, right: number, bottom: number): Rect => ({
  left,
  top,
  right,
  bottom,
});
const extent = (id: string, top: number, bottom = top + 18): AnchorExtent => ({ id, top, bottom });

/** Sample SVG quadratic contours for point-in-fill assertions away from edges. */
function contours(path: string): { x: number; y: number }[][] {
  const tokens = path.match(/[MLQZ]|-?(?:\d*\.)?\d+(?:e[-+]?\d+)?/g) ?? [];
  const loops: { x: number; y: number }[][] = [];
  let loop: { x: number; y: number }[] = [],
    cursor = 0,
    current = { x: 0, y: 0 };
  const point = () => ({ x: Number(tokens[cursor++]), y: Number(tokens[cursor++]) });
  while (cursor < tokens.length) {
    const command = tokens[cursor++];
    if (command === "M") {
      current = point();
      loop = [current];
      loops.push(loop);
    } else if (command === "L") {
      current = point();
      loop.push(current);
    } else if (command === "Q") {
      const control = point(),
        end = point(),
        start = current;
      for (let i = 1; i <= 16; i++) {
        const t = i / 16,
          inv = 1 - t;
        loop.push({
          x: inv * inv * start.x + 2 * inv * t * control.x + t * t * end.x,
          y: inv * inv * start.y + 2 * inv * t * control.y + t * t * end.y,
        });
      }
      current = end;
    } else if (command !== "Z") throw new Error(`Unexpected SVG command: ${String(command)}`);
  }
  return loops;
}
function covers(path: string, x: number, y: number): boolean {
  let inside = false;
  for (const loop of contours(path))
    for (let i = 0; i < loop.length; i++) {
      const a = loop[i],
        b = loop[(i + 1) % loop.length];
      if (!a || !b) continue;
      if (a.y > y !== b.y > y && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x)
        inside = !inside;
    }
  return inside;
}
function bounded(
  layout: RailLayout,
  viewport: { top: number; bottom: number },
  total: number,
  pinSize = 24,
) {
  const height = viewport.bottom - viewport.top;
  const boxes = layout.pins.map((pin) => ({ y: pin.y - viewport.top, height: pinSize }));
  if (layout.topDock) boxes.push(layout.topDock);
  if (layout.bottomDock) boxes.push(layout.bottomDock);
  boxes.sort((a, b) => a.y - b.y);
  for (const [i, box] of boxes.entries()) {
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(height);
    const next = boxes[i + 1];
    if (next) expect(box.y + box.height).toBeLessThanOrEqual(next.y);
  }
  const ids = [...layout.pins.map((p) => p.id), ...layout.above, ...layout.below];
  expect(ids).toHaveLength(total);
  expect(new Set(ids).size).toBe(total);
}

describe("comment selection union", () => {
  it("unions multiline fragments and the body, with concave fillets and no internal seams", () => {
    const fragments = [rect(20, 0, 100, 18), rect(0, 24, 100, 42)];
    const source = structuredClone(fragments);
    const path = unionPath(fragments, rect(0, 44, 60, 100), { pad: 2, radius: 8 });
    expect(path.match(/M /g)).toHaveLength(1);
    expect(path).toContain("Q 60 44 60 52");
    expect(path).not.toMatch(/NaN|Infinity/);
    expect(covers(path, 50, 8)).toBe(true);
    expect(covers(path, 50, 21)).toBe(true); // inter-line leading joined here
    expect(covers(path, 10, 30)).toBe(true);
    expect(covers(path, 30, 80)).toBe(true); // editor body
    expect(covers(path, 10, 5)).toBe(false); // first-line selection starts later
    expect(covers(path, 85, 80)).toBe(false); // concave body-side cutout
    expect(fragments).toEqual(source);
  });
  it("removes overlapping internal edges and supports disjoint fragments", () => {
    const path = unionPath([rect(0, 0, 60, 20), rect(40, 0, 100, 20)], null, { pad: 0, radius: 4 });
    expect(path.match(/M /g)).toHaveLength(1);
    expect(covers(path, 50, 10)).toBe(true);
    const disjoint = unionPath([rect(0, 0, 20, 20), rect(100, 100, 120, 120)], null, {
      pad: 0,
      radius: 4,
    });
    expect(disjoint.match(/M /g)).toHaveLength(2);
    expect(covers(disjoint, 60, 60)).toBe(false);
  });
  it("keeps diagonal contact as closed contours and preserves a hole", () => {
    const diagonal = unionPath([rect(0, 0, 20, 20), rect(20, 20, 40, 40)], null, {
      pad: 0,
      radius: 0,
    });
    expect(diagonal.match(/M /g)).toHaveLength(2);
    const ring = unionPath(
      [rect(0, 0, 100, 20), rect(0, 80, 100, 100), rect(0, 20, 20, 80), rect(80, 20, 100, 80)],
      null,
      { pad: 0, radius: 0 },
    );
    expect(covers(ring, 10, 50)).toBe(true);
    expect(covers(ring, 50, 50)).toBe(false);
  });
  it("does not join paragraph gaps or emit invalid geometry", () => {
    expect(unionPath([], null, { pad: 2, radius: 8 })).toBe("");
    expect(unionPath([rect(0, 0, 0, 20), rect(NaN, 0, 10, 20)], null, { pad: 2, radius: 8 })).toBe(
      "",
    );
    const path = unionPath([rect(0, 0, 100, 20), rect(0, 100, 100, 120)], null, {
      pad: 2,
      radius: 100,
    });
    expect(covers(path, 50, 60)).toBe(false);
    expect(unionPath([], rect(0, 0, 20, 20), { pad: 10, radius: 4 })).not.toBe("");
  });
});

describe("comment hit testing and order", () => {
  const a = { id: "a", top: 0, bottom: 50, fragments: [rect(40, 0, 80, 20), rect(0, 30, 80, 50)] };
  const b = { id: "b", top: 0, bottom: 20, fragments: [rect(0, 0, 20, 20)] };
  it("tests actual fragments, not the union bounding box, and prioritizes caller order", () => {
    expect(hitTest([a], { x: 10, y: 10 })).toBeNull();
    expect(hitTest([a], { x: 10, y: 40 })).toBe("a");
    expect(hitTest([a, { ...a, id: "duplicate" }], { x: 50, y: 10 })).toBe("a");
    expect(hitTest([b], { x: 20, y: 20 })).toBe("b");
  });
  it("orders a shared line left-to-right and keeps equal-anchor insertion order", () => {
    const duplicate = { ...b, id: "duplicate" };
    expect(
      orderAnchors([a, b, duplicate, { id: "later", top: 90, bottom: 100 }]).map((x) => x.id),
    ).toEqual(["b", "duplicate", "a", "later"]);
  });
});

describe("bounded comment rail", () => {
  it("lays pins out in content coordinates, independent of the scroll position", () => {
    const anchors = [extent("first", 120), extent("second", 150), extent("third", 400)];
    const top = layoutRail({ anchors, viewport: { top: 100, bottom: 300 } });
    const scrolled = layoutRail({ anchors, viewport: { top: 110, bottom: 310 } });
    expect(top.pins).toEqual([
      { id: "first", y: 120 },
      { id: "second", y: 150 },
    ]);
    expect(scrolled.pins).toEqual(top.pins);
    expect(top.below).toEqual(["third"]);
    bounded(top, { top: 100, bottom: 300 }, 3);
    bounded(scrolled, { top: 110, bottom: 310 }, 3);
  });
  it("docks partly visible pins and orders stack activation nearest-first", () => {
    const anchors = [
      extent("farAbove", 0),
      extent("nearAbove", 70, 90),
      extent("clipped", 95, 120),
      extent("middle", 160),
      extent("farBelow", 450),
      extent("nearBelow", 290),
    ];
    const viewport = { top: 100, bottom: 300 };
    const layout = layoutRail({ anchors, viewport });
    expect(layout.above).toEqual(["clipped", "nearAbove", "farAbove"]);
    expect(layout.below).toEqual(["nearBelow", "farBelow"]);
    expect(layout.pins).toEqual([{ id: "middle", y: 160 }]);
    expect(layout.topDock).toEqual({ y: 0, height: 28 });
    expect(layout.bottomDock).toEqual({ y: 172, height: 28 });
    bounded(layout, viewport, 6);
  });
  it("docks a pin hidden under a dock reserved by another anchor", () => {
    const anchors = [extent("gone", 0), extent("underDock", 110)];
    const viewport = { top: 100, bottom: 300 };
    const layout = layoutRail({ anchors, viewport });
    expect(layout.pins).toEqual([]);
    expect(layout.above).toEqual(["underDock", "gone"]);
    bounded(layout, viewport, 2);
  });
  it("keeps colliding pins one pitch apart in reading order", () => {
    const anchors = [extent("a", 100), extent("b", 100), extent("c", 110)];
    const layout = layoutRail({ anchors, viewport: { top: 0, bottom: 400 } });
    expect(layout.pins).toEqual([
      { id: "a", y: 100 },
      { id: "b", y: 128 },
      { id: "c", y: 156 },
    ]);
  });
  it("keeps compact diff pins on adjacent rows and the first row at their own y", () => {
    // Diff rows are 18px; each anchor is centred on its line number.
    const anchors = [extent("first", 0), extent("second", 18), extent("third", 36)];
    const content = { top: 0, bottom: 200 };
    const layout = layoutRail({
      anchors,
      viewport: { top: 0, bottom: 200 },
      content,
      pinSize: 18,
      pitch: 18,
    });
    expect(layout.pins).toEqual([
      { id: "first", y: 0 },
      { id: "second", y: 18 },
      { id: "third", y: 36 },
    ]);
    expect(layout.above).toEqual([]);
  });
  it("pulls a same-line stack at the end of content back inside it", () => {
    const anchors = ["a", "b", "c", "d"].map((id) => extent(id, 190, 200));
    const content = { top: 0, bottom: 200 };
    const layout = layoutRail({ anchors, viewport: { top: 0, bottom: 200 }, content });
    expect(layout.pins).toEqual([
      { id: "a", y: 92 },
      { id: "b", y: 120 },
      { id: "c", y: 148 },
      { id: "d", y: 176 },
    ]);
    for (const pin of layout.pins) expect(pin.y + 24).toBeLessThanOrEqual(content.bottom);
    bounded(layout, { top: 0, bottom: 200 }, 4);
  });
  it("sends pins that cannot fit a short content to the bottom dock in reading order", () => {
    const anchors = ["a", "b", "c", "d", "e"].map((id) => extent(id, 40, 50));
    const content = { top: 0, bottom: 80 };
    const viewport = { top: 0, bottom: 80 };
    const layout = layoutRail({ anchors, viewport, content });
    // a/b/c fit the content; the reserved bottom dock then covers c.
    expect(layout.pins.map((pin) => pin.id)).toEqual(["a", "b"]);
    expect(layout.below).toEqual(["c", "d", "e"]);
    bounded(layout, viewport, 5);
  });
  it("fits docks even in a tiny viewport", () => {
    const viewport = { top: 0, bottom: 20 };
    const tiny = layoutRail({
      anchors: [extent("above", -100), extent("inside", 2), extent("below", 100)],
      viewport,
    });
    expect(tiny.pins).toHaveLength(0);
    bounded(tiny, viewport, 3);
  });
  it("accounts for every anchor exactly once across dense layouts", () => {
    for (const height of [0, 20, 28, 40, 56, 84, 100, 300])
      for (let count = 0; count <= 36; count++) {
        const anchors = Array.from({ length: count }, (_, i) =>
          extent(String(i), ((i * 37) % (height + 100)) - 40),
        );
        for (const top of [0, 13, 60]) {
          const viewport = { top, bottom: top + height };
          bounded(
            layoutRail({ anchors, viewport, content: { top: -40, bottom: height + 100 } }),
            viewport,
            count,
          );
        }
      }
  });
  it("accounts for point anchors once in a zero-height viewport", () => {
    const viewport = { top: 0, bottom: 0 };
    const layout = layoutRail({ anchors: [extent("point", 0, 0)], viewport });
    bounded(layout, viewport, 1);
    expect(layout.above).toEqual(["point"]);
  });
  it("ignores invalid extents and safely handles an unavailable viewport", () => {
    expect(
      layoutRail({ anchors: [extent("bad", NaN)], viewport: { top: 0, bottom: 100 } }).pins,
    ).toEqual([]);
    expect(layoutRail({ anchors: [], viewport: { top: NaN, bottom: 0 } }).bottomDock).toBeNull();
    expect(layoutRail({ anchors: [], viewport: { top: 20, bottom: 0 } }).pins).toEqual([]);
  });
});

function fakeRoot(
  left: number,
  top: number,
  width: number,
  height: number,
  scale = 1,
): HTMLElement {
  return {
    offsetWidth: width,
    offsetHeight: height,
    clientLeft: 2,
    clientTop: 3,
    scrollLeft: 30,
    scrollTop: 80,
    getBoundingClientRect: () => ({ left, top, width: width * scale, height: height * scale }),
    ownerDocument: { body: {}, documentElement: {} },
  } as HTMLElement;
}
describe("anchor coordinate conversion", () => {
  it("round-trips client/content coordinates including scaled borders and scroll", () => {
    const root = fakeRoot(100, 50, 200, 100, 2),
      client = rect(144, 96, 204, 136);
    const content = clientRectToContentRect(client, root);
    expect(content).toEqual(rect(50, 100, 80, 120));
    expect(contentRectToClientRect(content, root)).toEqual(client);
  });
  it("converts modal-host coordinates and leaves body portals viewport-relative", () => {
    const root = fakeRoot(100, 50, 200, 100, 2),
      host = fakeRoot(20, 10, 800, 400);
    expect(contentRectToHostRect(rect(50, 100, 80, 120), root, host)).toEqual(
      rect(152, 163, 212, 203),
    );
    Object.assign(host.ownerDocument, { body: host });
    expect(contentRectToHostRect(rect(50, 100, 80, 120), root, host)).toEqual(
      rect(144, 96, 204, 136),
    );
  });
});

describe("comment anchors before hydration", () => {
  it("does not require browser APIs when rendering the hook or an unattached rail", () => {
    function Probe() {
      const anchors = useTextCommentAnchors({ scrollRoot: null });
      return createElement(
        "output",
        null,
        `${String(anchors.highlightSupported)}:${String(anchors.anchors.size)}`,
      );
    }
    expect(renderToStaticMarkup(createElement(Probe))).toBe("<output>false:0</output>");
    expect(
      renderToStaticMarkup(
        createElement(AnchorRail, {
          anchors: [{ ...extent("one", 20), face: "1" }],
          scrollRoot: null,
          label: "Comments",
          onActivate: () => undefined,
        }),
      ),
    ).toBe("");
  });
});

describe("change rail geometry", () => {
  const metrics = { minBar: 8, gap: 4 };
  const stop = (top: number, bottom: number, context = 0, targets = [0]): Stop => ({
    top,
    bottom,
    context,
    targets,
    kind: "inserted",
  });

  it("joins whitespace-separated runs within one clipping context only", () => {
    expect(
      joinRuns([
        { kind: "deleted", context: 0, joinsPrevious: false },
        { kind: "inserted", context: 0, joinsPrevious: true },
        { kind: "inserted", context: 0, joinsPrevious: false },
        { kind: "inserted", context: 1, joinsPrevious: true },
        { kind: "deleted", context: 1, joinsPrevious: true },
      ]),
    ).toEqual([
      { start: 0, end: 1, kind: "mixed", context: 0 },
      { start: 2, end: 2, kind: "inserted", context: 0 },
      { start: 3, end: 4, kind: "mixed", context: 1 },
    ]);
  });

  it("groups changed rows across comment widgets but not unchanged lines or hunks", () => {
    const groups = groupRows([
      [
        { isLine: true, kind: "deleted" },
        { isLine: false, kind: null },
        { isLine: true, kind: "inserted" },
        { isLine: true, kind: null },
        { isLine: true, kind: "inserted" },
      ],
      [{ isLine: true, kind: "inserted" }],
    ]);
    expect(groups).toEqual([
      {
        rows: [
          [0, 0],
          [0, 2],
        ],
        kind: "mixed",
      },
      { rows: [[0, 4]], kind: "inserted" },
      { rows: [[1, 0]], kind: "inserted" },
    ]);
  });

  it("merges same-line changes by unclipped extent, never across contexts", () => {
    // Two edits hidden in a fence (context 1) whose raw Y sits inside a long
    // inserted paragraph after it (context 0) stay three stops.
    const stops = mergeOverlapping([
      { top: 400, bottom: 420, kind: "inserted", context: 1 },
      { top: 600, bottom: 620, kind: "deleted", context: 1 },
      { top: 380, bottom: 700, kind: "inserted", context: 0 },
    ]);
    expect(stops.map((entry) => entry.targets)).toEqual([[0], [1], [2]]);
    const sameLine = mergeOverlapping([
      { top: 10, bottom: 30, kind: "deleted", context: 1 },
      { top: 12, bottom: 30, kind: "inserted", context: 1 },
    ]);
    expect(sameLine).toEqual([{ targets: [0, 1], top: 10, bottom: 30, kind: "mixed", context: 1 }]);
  });

  it("clips vertically only and names the hiding band and edge", () => {
    const fence: Band = { id: 1, top: 100, bottom: 340 };
    expect(clipToAncestors({ top: 120, bottom: 140 }, [fence])).toEqual({
      visible: true,
      top: 120,
      bottom: 140,
      cutTop: false,
      cutBottom: false,
    });
    expect(clipToAncestors({ top: 500, bottom: 520 }, [fence])).toEqual({
      visible: false,
      by: 1,
      edge: "bottom",
    });
    expect(clipToAncestors({ top: 20, bottom: 40 }, [fence])).toEqual({
      visible: false,
      by: 1,
      edge: "top",
    });
    expect(clipToAncestors({ top: 335, bottom: 355 }, [fence])).toMatchObject({
      visible: true,
      top: 335,
      bottom: 340,
      cutBottom: true,
    });
  });

  function place(stops: Stop[], bands: Band[], revealed: number | null = null) {
    const byId = new Map(bands.map((band) => [band.id, band]));
    const placed: PlacedStop[] = stops.map((entry) => {
      const chain = entry.context ? [byId.get(entry.context)].filter((band) => !!band) : [];
      return { stop: entry, clipped: clipToAncestors(entry, chain), band: chain[0] ?? null };
    });
    return placeStops(placed, byId, metrics, revealed);
  }

  it("folds hidden edits behind a fence edge into one cluster reached in order", () => {
    const fence: Band = { id: 1, top: 100, bottom: 340 };
    const placement = place(
      [stop(120, 140, 1), stop(500, 520, 1), stop(700, 720, 1), stop(400, 420, 0)],
      [fence],
    );
    expect(placement.bars.map((bar) => bar.stop)).toEqual([0, 3]);
    expect(placement.clusters).toEqual([
      { by: 1, edge: "bottom", stops: [1, 2], kind: "inserted", top: 332, bottom: 340 },
    ]);
    const cluster = placement.clusters[0];
    expect(cluster && clusterTarget(cluster)).toBe(1);
  });

  it("absorbs a few-pixel-visible edit into the cluster at the edge that cut it", () => {
    const fence: Band = { id: 1, top: 100, bottom: 340 };
    // 3px visible at the bottom edge, one hidden below, one hidden above,
    // and 3px visible at the top edge.
    const placement = place(
      [stop(80, 90, 1), stop(97, 103, 1), stop(337, 357, 1), stop(500, 520, 1)],
      [fence],
    );
    expect(placement.bars).toEqual([]);
    const top = placement.clusters.find((cluster) => cluster.edge === "top");
    const bottom = placement.clusters.find((cluster) => cluster.edge === "bottom");
    expect(top?.stops).toEqual([0, 1]);
    expect(bottom?.stops).toEqual([2, 3]);
    // Each cluster reaches the partly visible edit first.
    expect(top && clusterTarget(top)).toBe(1);
    expect(bottom && clusterTarget(bottom)).toBe(2);
  });

  it("keeps a revealed stop too tall for its block out of the cluster", () => {
    const fence: Band = { id: 1, top: 100, bottom: 340 };
    // A replacement centred at its first span (220) still runs to 420, past
    // the block's bottom edge.
    const stops = [stop(220, 420, 1), stop(500, 520, 1)];
    // Revealed: a bar trimmed off the cluster's reserve band, and the cluster
    // offers the later edit.
    const revealed = place(stops, [fence], 0);
    expect(revealed.bars).toEqual([{ stop: 0, top: 220, bottom: 340 - 8 - 4 }]);
    const bottom = revealed.clusters.find((cluster) => cluster.edge === "bottom");
    expect(bottom?.stops).toEqual([1]);
    expect(bottom && clusterTarget(bottom)).toBe(1);
    // Scrolled away again (not revealed), it folds and is the nearest target.
    const folded = place(stops, [fence]).clusters.find((cluster) => cluster.edge === "bottom");
    expect(folded?.stops).toEqual([0, 1]);
    expect(folded && clusterTarget(folded)).toBe(0);
  });

  it("keeps a stop cut at both edges off both cluster controls", () => {
    const fence: Band = { id: 1, top: 100, bottom: 340 };
    // Scrolled into the middle of a long replacement, with an edit hidden on
    // each side of it.
    const placement = place([stop(50, 70, 1), stop(75, 370, 1), stop(380, 400, 1)], [fence]);
    expect(placement.bars).toEqual([{ stop: 1, top: 100 + 8 + 4, bottom: 340 - 8 - 4 }]);
    expect(placement.clusters.map((cluster) => [cluster.edge, cluster.stops])).toEqual([
      ["top", [0]],
      ["bottom", [2]],
    ]);
    for (const cluster of placement.clusters) {
      expect(
        placement.bars.some((bar) => bar.top < cluster.bottom && bar.bottom > cluster.top),
      ).toBe(false);
    }
  });

  it("folds a revealed stop with no room left beside its cluster", () => {
    const fence: Band = { id: 1, top: 100, bottom: 340 };
    // Scrolled until 3px of the revealed replacement remain at the bottom edge.
    const placement = place([stop(337, 520, 1), stop(600, 620, 1)], [fence], 0);
    expect(placement.bars).toEqual([]);
    expect(placement.clusters[0]?.stops).toEqual([0, 1]);
  });

  it("keeps a fully visible edit away from the cluster band as its own bar", () => {
    const fence: Band = { id: 1, top: 100, bottom: 340 };
    const placement = place([stop(300, 320, 1), stop(330, 338, 1), stop(500, 520, 1)], [fence]);
    expect(placement.bars.map((bar) => bar.stop)).toEqual([0]);
    expect(placement.clusters[0]?.stops).toEqual([1, 2]);
    // Without a mounted cluster nothing is reserved.
    expect(place([stop(330, 338, 1)], [fence]).bars.map((bar) => bar.stop)).toEqual([0]);
  });

  it("counts docks beyond the view, plus what a mounted pill covers", () => {
    const viewport = { top: 1000, bottom: 1600 };
    const drawn = [
      { top: 100, bottom: 120 },
      { top: 1010, bottom: 1030 },
      { top: 1200, bottom: 1220 },
      { top: 1580, bottom: 1595 },
      { top: 2000, bottom: 2020 },
    ];
    const sets = dockSets(drawn, viewport, 36);
    expect(sets).toEqual({ above: [0, 1], below: [3, 4] });
    expect(nearestAbove(sets)).toBe(1);
    expect(nearestBelow(sets)).toBe(3);
    // No pill above, so the stop at the top edge is not reserved for one.
    expect(dockSets(drawn.slice(1), viewport, 36).above).toEqual([]);
  });

  it("places clustered stops at their cluster for docks", () => {
    const fence: Band = { id: 1, top: 100, bottom: 340 };
    const placement = place([stop(120, 140, 1), stop(500, 520, 1)], [fence]);
    expect(drawnExtents(placement, 2)).toEqual([
      { stop: 0, top: 120, bottom: 140 },
      expect.objectContaining({ top: 332, bottom: 340 }),
    ]);
  });

  it("walks the targets of a same-line stop and enters from the end going up", () => {
    const line = stop(10, 30, 1, [4, 5, 6]);
    expect(nextTarget(line, null)).toBe(4);
    expect(nextTarget(line, null, "end")).toBe(6);
    expect(nextTarget(line, 4)).toBe(5);
    expect(nextTarget(line, 6)).toBe(4);
    expect(nextTarget(line, 99)).toBe(4);
  });
});
