import type {
  AnchorExtent,
  FragmentAnchor,
  Point,
  RailLayout,
  RailLayoutInput,
  Rect,
  UnionPathOptions,
} from "./types";

const finiteRect = (r: Rect): boolean =>
  [r.left, r.top, r.right, r.bottom].every(Number.isFinite) && r.right > r.left && r.bottom > r.top;

/** Stable reading order; a shared first line is ordered by its first fragment. */
export function orderAnchors<T extends AnchorExtent>(anchors: readonly T[]): T[] {
  return anchors
    .map((anchor, index) => ({ anchor, index }))
    .sort((a, b) => {
      const left = (anchor: T) => (anchor as T & Partial<FragmentAnchor>).fragments?.[0]?.left ?? 0;
      return a.anchor.top - b.anchor.top || left(a.anchor) - left(b.anchor) || a.index - b.index;
    })
    .map(({ anchor }) => anchor);
}

/** The first matching anchor wins, allowing callers to prioritize an active range. */
export function hitTest(anchors: readonly FragmentAnchor[], point: Point): string | null {
  return (
    anchors.find((anchor) =>
      anchor.fragments.some(
        (r) =>
          finiteRect(r) &&
          point.x >= r.left &&
          point.x <= r.right &&
          point.y >= r.top &&
          point.y <= r.bottom,
      ),
    )?.id ?? null
  );
}

function paddedFragments(fragments: readonly Rect[], pad: number): Rect[] {
  const rows: { top: number; bottom: number; boxes: Rect[] }[] = [];
  for (const fragment of fragments.filter(finiteRect).toSorted((a, b) => a.top - b.top)) {
    const box = {
      left: fragment.left - pad,
      top: fragment.top - pad,
      right: fragment.right + pad,
      bottom: fragment.bottom + pad,
    };
    const row = rows.at(-1);
    if (row && Math.abs(row.top - box.top) < 2) {
      row.boxes.push(box);
      row.bottom = Math.max(row.bottom, box.bottom);
    } else {
      rows.push({ top: box.top, bottom: box.bottom, boxes: [box] });
    }
  }
  // Join ordinary inter-line leading within the paragraph. Both rows share
  // each seam so rounded corners meet continuously.
  for (let i = 1; i < rows.length; i++) {
    const previous = rows[i - 1];
    const current = rows[i];
    if (!previous || !current) continue;
    const gap = current.top - previous.bottom;
    const lineHeight = Math.max(previous.bottom - previous.top, current.bottom - current.top);
    if (gap > 0 && gap <= lineHeight * 0.8) {
      const seam = (previous.bottom + current.top) / 2;
      for (const box of previous.boxes) box.bottom = seam;
      for (const box of current.boxes) box.top = seam;
    }
  }
  return rows.flatMap((row) => row.boxes);
}

type Vertex = [number, number];
interface Edge {
  from: Vertex;
  to: Vertex;
  direction: number;
  used: boolean;
}
const key = (point: Vertex) => `${String(point[0])},${String(point[1])}`;
const svgNumber = (value: number) => String(Number(value.toFixed(3)));
const svgPoint = (point: Vertex) => point.map(svgNumber).join(" ");

function roundedLoop(points: Vertex[], radius: number): string {
  const corners = points.filter((p, i) => {
    const previous = points[(i + points.length - 1) % points.length] ?? p;
    const next = points[(i + 1) % points.length] ?? p;
    return !(
      (previous[0] === p[0] && p[0] === next[0]) ||
      (previous[1] === p[1] && p[1] === next[1])
    );
  });
  if (corners.length < 3) return "";
  let path = "";
  for (let i = 0; i < corners.length; i++) {
    const vertex = corners[i];
    if (!vertex) continue;
    const previous = corners[(i + corners.length - 1) % corners.length] ?? vertex;
    const next = corners[(i + 1) % corners.length] ?? vertex;
    const incoming = Math.hypot(previous[0] - vertex[0], previous[1] - vertex[1]);
    const outgoing = Math.hypot(next[0] - vertex[0], next[1] - vertex[1]);
    const r = Math.min(radius, incoming / 2, outgoing / 2);
    const entry: Vertex = [
      vertex[0] + ((previous[0] - vertex[0]) * r) / incoming,
      vertex[1] + ((previous[1] - vertex[1]) * r) / incoming,
    ];
    const exit: Vertex = [
      vertex[0] + ((next[0] - vertex[0]) * r) / outgoing,
      vertex[1] + ((next[1] - vertex[1]) * r) / outgoing,
    ];
    path += `${i === 0 ? "M" : "L"} ${svgPoint(entry)} Q ${svgPoint(vertex)} ${svgPoint(exit)} `;
  }
  return `${path}Z`;
}

/**
 * Union of padded line fragments and an unpadded body, in one coordinate space.
 * Shared grid edges disappear; concave and convex contour vertices get fillets.
 * Disconnected selections and holes retain separate closed subpaths.
 */
export function unionPath(
  fragments: readonly Rect[],
  body: Rect | null,
  { pad, radius }: UnionPathOptions,
): string {
  const boxes = paddedFragments(fragments, Number.isFinite(pad) ? Math.max(0, pad) : 0);
  if (body && finiteRect(body)) boxes.push({ ...body });
  if (boxes.length === 0) return "";
  const xs = [...new Set(boxes.flatMap((r) => [r.left, r.right]))].sort((a, b) => a - b);
  const ys = [...new Set(boxes.flatMap((r) => [r.top, r.bottom]))].sort((a, b) => a - b);
  const xIndex = new Map(xs.map((x, i) => [x, i]));
  const yIndex = new Map(ys.map((y, i) => [y, i]));
  const stride = xs.length;
  const coverage = new Int32Array(stride * ys.length);
  for (const r of boxes) {
    const left = xIndex.get(r.left);
    const right = xIndex.get(r.right);
    const top = yIndex.get(r.top);
    const bottom = yIndex.get(r.bottom);
    if (left === undefined || right === undefined || top === undefined || bottom === undefined)
      continue;
    coverage[top * stride + left] = (coverage[top * stride + left] ?? 0) + 1;
    coverage[top * stride + right] = (coverage[top * stride + right] ?? 0) - 1;
    coverage[bottom * stride + left] = (coverage[bottom * stride + left] ?? 0) - 1;
    coverage[bottom * stride + right] = (coverage[bottom * stride + right] ?? 0) + 1;
  }
  for (let y = 0; y < ys.length; y++) {
    for (let x = 0; x < xs.length; x++) {
      const index = y * stride + x;
      coverage[index] =
        (coverage[index] ?? 0) +
        (x > 0 ? (coverage[index - 1] ?? 0) : 0) +
        (y > 0 ? (coverage[index - stride] ?? 0) : 0) -
        (x > 0 && y > 0 ? (coverage[index - stride - 1] ?? 0) : 0);
    }
  }
  const occupied = (x: number, y: number) =>
    x >= 0 &&
    x < xs.length - 1 &&
    y >= 0 &&
    y < ys.length - 1 &&
    (coverage[y * stride + x] ?? 0) > 0;
  const edges: Edge[] = [];
  const add = (from: Vertex, to: Vertex, direction: number) =>
    edges.push({ from, to, direction, used: false });
  for (let y = 0; y < ys.length - 1; y++) {
    for (let x = 0; x < xs.length - 1; x++) {
      if (!occupied(x, y)) continue;
      const left = xs[x] ?? 0;
      const right = xs[x + 1] ?? 0;
      const top = ys[y] ?? 0;
      const bottom = ys[y + 1] ?? 0;
      if (!occupied(x, y - 1)) add([left, top], [right, top], 0);
      if (!occupied(x + 1, y)) add([right, top], [right, bottom], 1);
      if (!occupied(x, y + 1)) add([right, bottom], [left, bottom], 2);
      if (!occupied(x - 1, y)) add([left, bottom], [left, top], 3);
    }
  }
  const starts = new Map<string, Edge[]>();
  for (const edge of edges) {
    const at = key(edge.from);
    const siblings = starts.get(at) ?? [];
    siblings.push(edge);
    starts.set(at, siblings);
  }
  const paths: string[] = [];
  for (const first of edges) {
    if (first.used) continue;
    const points: Vertex[] = [];
    let edge: Edge | undefined = first;
    while (edge && !edge.used) {
      edge.used = true;
      points.push(edge.from);
      const direction: number = edge.direction;
      // At diagonal contact, take the right turn to keep each contour closed.
      const rank = (candidate: Edge) => {
        const turn = (candidate.direction - direction + 4) % 4;
        return turn === 1 ? 0 : turn === 0 ? 1 : turn === 3 ? 2 : 3;
      };
      edge = starts
        .get(key(edge.to))
        ?.filter((candidate) => !candidate.used)
        .sort((a, b) => rank(a) - rank(b))[0];
    }
    paths.push(roundedLoop(points, Number.isFinite(radius) ? Math.max(0, radius) : 0));
  }
  return paths.filter(Boolean).join(" ");
}

/**
 * Pins are laid out in scroll-root content coordinates and do not depend on
 * the viewport: a visible pin keeps its place against the content while the
 * user scrolls, so a pin layer inside the scroller moves with it natively.
 *
 * Collisions, in reading order with `step = max(pinSize, pitch)`:
 * 1. forward, each pin sits at its anchor or one step below the previous pin;
 * 2. backward, the stack is pulled up so the last pin ends at `content.bottom`;
 * 3. when the stack is taller than the content, it restarts at `content.top`
 *    and the pins past `content.bottom` permanently join the bottom dock.
 *
 * A pin not fully inside the viewport band left between the docks joins the
 * dock at its nearer edge. Docks are viewport-local.
 */
export function layoutRail({
  anchors,
  viewport,
  content = { top: -Infinity, bottom: Infinity },
  pitch = 28,
  pinSize = 24,
  dockSize = 28,
}: RailLayoutInput): RailLayout {
  if (
    !Number.isFinite(viewport.top) ||
    !Number.isFinite(viewport.bottom) ||
    viewport.bottom < viewport.top
  ) {
    return { pins: [], above: [], below: [], topDock: null, bottomDock: null };
  }
  const height = Math.max(0, viewport.bottom - viewport.top);
  const size = Number.isFinite(pinSize) ? Math.max(1, pinSize) : 24;
  const step = Number.isFinite(pitch) ? Math.max(size, pitch) : size;
  const dock = Number.isFinite(dockSize) ? Math.max(1, dockSize) : 28;
  const contentTop = Number.isNaN(content.top) ? -Infinity : content.top;
  const contentBottom = Number.isNaN(content.bottom) ? Infinity : content.bottom;
  const valid = orderAnchors(
    anchors.filter((a) => Number.isFinite(a.top) && Number.isFinite(a.bottom) && a.bottom >= a.top),
  ).filter((anchor, i, all) => all.findIndex((other) => other.id === anchor.id) === i);

  const ys: number[] = [];
  for (const [i, anchor] of valid.entries()) {
    ys.push(Math.max(anchor.top, contentTop, (ys[i - 1] ?? -Infinity) + step));
  }
  for (let i = ys.length - 1; i >= 0; i--) {
    ys[i] = Math.min(ys[i] ?? 0, (ys[i + 1] ?? contentBottom - size + step) - step);
  }
  const overflow: string[] = [];
  if (ys.length > 0 && (ys[0] ?? 0) < contentTop) {
    for (let i = 0; i < ys.length; i++) ys[i] = contentTop + i * step;
  }
  const placed: { id: string; y: number }[] = [];
  for (const [i, anchor] of valid.entries()) {
    const y = ys[i] ?? anchor.top;
    if (y + size > contentBottom) overflow.push(anchor.id);
    else placed.push({ id: anchor.id, y });
  }

  const above = new Set<string>();
  const below = new Set<string>(overflow);
  let topHeight = 0;
  let bottomHeight = 0;
  for (;;) {
    const dockCount = Number(above.size > 0) + Number(below.size > 0);
    const dockHeight = dockCount > 0 ? Math.min(dock, height / dockCount) : 0;
    topHeight = above.size > 0 ? dockHeight : 0;
    bottomHeight = below.size > 0 ? dockHeight : 0;
    const bandTop = viewport.top + topHeight;
    const bandBottom = viewport.bottom - bottomHeight;
    let changed = false;
    for (const pin of placed) {
      if (above.has(pin.id) || below.has(pin.id)) continue;
      if (pin.y >= bandTop && pin.y + size <= bandBottom) continue;
      const topDistance = Math.abs(pin.y - viewport.top);
      const bottomDistance = Math.abs(viewport.bottom - (pin.y + size));
      (topDistance < bottomDistance ? above : below).add(pin.id);
      changed = true;
    }
    if (!changed) break;
  }
  const byId = new Map(valid.map((a) => [a.id, a]));
  const distance = (id: string, edge: "top" | "bottom") => {
    const a = byId.get(id);
    if (!a) return Infinity;
    return edge === "top"
      ? a.bottom <= viewport.top
        ? viewport.top - a.bottom
        : Math.abs(a.top - viewport.top)
      : a.top >= viewport.bottom
        ? a.top - viewport.bottom
        : Math.abs(viewport.bottom - a.bottom);
  };
  const permanent = new Set(overflow);
  return {
    pins: placed.filter((pin) => !above.has(pin.id) && !below.has(pin.id)),
    above: [...above].sort((a, b) => distance(a, "top") - distance(b, "top")),
    below: [
      ...[...below]
        .filter((id) => !permanent.has(id))
        .sort((a, b) => distance(a, "bottom") - distance(b, "bottom")),
      ...overflow,
    ],
    topDock: above.size ? { y: 0, height: topHeight } : null,
    bottomDock: below.size ? { y: height - bottomHeight, height: bottomHeight } : null,
  };
}
