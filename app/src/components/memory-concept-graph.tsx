"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft } from "lucide-react";
import type { ForceGraphMethods, LinkObject, NodeObject } from "react-force-graph-2d";
import { lazyComponent } from "@/components/lazy-component";
import { Badge } from "@/components/ui/badge";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { trpc } from "@/components/providers";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";

// ForceGraph2D loads lazily through the wrapper in memory-mindmap-inner.tsx,
// which takes the graph ref as the plain `fgRef` prop.
const ForceGraphCanvas = lazyComponent(() =>
  import("./memory-mindmap-inner").then((m) => m.default),
);

// ---------------------------------------------------------------------------
// Visual constants (mirrors memory-mindmap.tsx so the two graphs read alike)
// ---------------------------------------------------------------------------
const ISOLATED_COLOR = "#4a5568";
const DIMMED_ALPHA = 0.12;
const DIMMED_LINK_ALPHA = 0.06;

const LABEL_BG = "rgba(12, 15, 22, 0.92)";
const LABEL_BORDER = "rgba(148, 163, 184, 0.18)";
const LABEL_FG = "rgba(238, 244, 252, 0.96)";
const SELECT_RING_OUTER = "rgba(168, 204, 255, 0.85)";
const SELECT_RING_GHOST = "rgba(168, 204, 255, 0.22)";

// Layout forces. Centroid distances cluster in a narrow band (~0.05–0.32), so
// the link distance uses a steep coefficient to stretch that band into a wide
// px range, and charge repulsion is strong, to keep the overview from packing
// into a congested blob.
const LINK_DISTANCE_BASE = 360;
const LINK_DISTANCE_MIN = 24;
const CHARGE_STRENGTH = -180;
const RECENTER_STRENGTH = 0.05;
const COLLIDE_PAD = 8;

// Distinct muted hue per community via golden-angle rotation (avoids the color
// recycling a fixed palette causes once there are many communities).
function communityColor(communityId: number): string {
  if (communityId < 0) return ISOLATED_COLOR;
  const hue = (communityId * 137.508) % 360;
  return `hsl(${hue.toFixed(1)}, 50%, 62%)`;
}

// ---------------------------------------------------------------------------
// d3-force typings (minimal) + custom forces ported from memory-mindmap.tsx
// ---------------------------------------------------------------------------
interface D3ChargeForce {
  strength: (n: number) => D3ChargeForce;
}
interface D3LinkForce {
  distance: (d: number | ((link: { sim?: number }) => number)) => D3LinkForce;
}
interface SimNode {
  x?: number;
  y?: number;
  vx?: number;
  vy?: number;
}
type D3CustomForce = ((alpha: number) => void) & { initialize: (nodes: SimNode[]) => void };

/** Gentle radial pull toward (0,0) so disconnected nodes don't drift away. */
function makeRecenterForce(strength: number): D3CustomForce {
  let nodes: SimNode[] = [];
  const force = ((alpha: number) => {
    const k = alpha * strength;
    for (const n of nodes) {
      if (n.x == null || n.y == null || n.vx == null || n.vy == null) continue;
      n.vx -= n.x * k;
      n.vy -= n.y * k;
    }
  }) as D3CustomForce;
  force.initialize = (n: SimNode[]) => {
    nodes = n;
  };
  return force;
}

/** Position-based collision resolver — keeps the sized bubbles from overlapping. */
function makeCollideForce(getRadius: (n: GraphNode) => number, strength = 0.8): D3CustomForce {
  let nodes: GraphNode[] = [];
  const force = ((_alpha: number) => {
    const n = nodes.length;
    for (let i = 0; i < n; i++) {
      const a = nodes[i];
      if (a?.x == null || a.y == null) continue;
      const ra = getRadius(a);
      for (let j = i + 1; j < n; j++) {
        const b = nodes[j];
        if (b?.x == null || b.y == null) continue;
        const rb = getRadius(b);
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist2 = dx * dx + dy * dy;
        const min = ra + rb;
        if (dist2 > 0 && dist2 < min * min) {
          const dist = Math.sqrt(dist2);
          const push = ((min - dist) / 2) * strength;
          const fx = (dx / dist) * push;
          const fy = (dy / dist) * push;
          a.x -= fx;
          a.y -= fy;
          b.x += fx;
          b.y += fy;
        }
      }
    }
  }) as D3CustomForce;
  force.initialize = (ns: SimNode[]) => {
    nodes = ns as GraphNode[];
  };
  return force;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
interface GraphNode {
  id: string;
  kind: "community" | "chunk";
  community: number;
  label: string; // text rendered below the node (short, ≤3 tokens)
  rawLabel?: string; // community: full comma-separated c-TF-IDF token string
  badge: string; // id rendered inside the node
  color: string;
  size?: number; // community: chunk count
  memories?: number; // community: distinct memory count
  memorySeq?: number; // chunk: source memory seq
  chunkText?: string; // chunk: raw chunk text
  // react-force-graph-2d adds x/y/vx/vy at runtime
  x?: number;
  y?: number;
}

interface GraphEdge {
  source: string;
  target: string;
  sim: number;
}

function radiusOf(n: GraphNode): number {
  if (n.kind === "community") return Math.min(28, 7 + Math.sqrt(n.size ?? 1) * 2.2);
  return Math.min(10, 5 + (n.chunkText?.length ?? 0) * 0.01);
}

function endpointId(e: string | number | NodeObject | undefined): string {
  if (e && typeof e === "object") return (e as { id?: string }).id ?? "";
  return String(e ?? "");
}

/** Short label from the concept's comma-separated c-TF-IDF tokens. */
function conceptLabel(raw: string): string {
  const tokens = raw
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  return tokens.slice(0, 3).join(", ");
}

/** Short snippet from a chunk's text for the below-node label. */
function chunkSnippet(text: string): string {
  const words = text.trim().split(/\s+/).slice(0, 5).join(" ");
  return words.length > 32 ? `${words.slice(0, 32)}…` : words;
}

function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function drawPillLabel(
  ctx: CanvasRenderingContext2D,
  text: string,
  cx: number,
  cy: number,
  fontSize: number,
  globalScale: number,
): void {
  if (!text) return;
  ctx.font = `500 ${String(fontSize)}px ui-sans-serif, system-ui, sans-serif`;
  const metrics = ctx.measureText(text);
  const padX = fontSize * 0.55;
  const padY = fontSize * 0.3;
  const bgW = metrics.width + padX * 2;
  const bgH = fontSize + padY * 2;
  roundRectPath(ctx, cx - bgW / 2, cy - bgH / 2, bgW, bgH, fontSize * 0.45);
  ctx.fillStyle = LABEL_BG;
  ctx.fill();
  ctx.lineWidth = 0.75 / globalScale;
  ctx.strokeStyle = LABEL_BORDER;
  ctx.stroke();
  ctx.fillStyle = LABEL_FG;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, cx, cy);
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------
export interface MemoryConceptGraphProps {
  projectId: string;
  /** Called when a chunk node is activated, or a memory is clicked in the sidebar. */
  onChunkClick?: (memorySeq: number, chunkText: string) => void;
  className?: string;
}

export function MemoryConceptGraph({
  projectId,
  onChunkClick,
  className,
}: MemoryConceptGraphProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const fgRef = useRef<ForceGraphMethods | undefined>(undefined);
  const { data, isLoading } = trpc.memory.concepts.useQuery({ projectId });

  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  // null = community overview; a community id = drilled into that concept.
  const [selectedCommunity, setSelectedCommunity] = useState<number | null>(null);
  // Clicked node within the current view (persistent focus).
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Reverse highlight: hovering a sidebar row focuses the matching node(s) in the
  // graph. A concept row maps to one community node; a memory row maps to ALL of
  // that memory's chunk nodes. Transient — cleared on row mouse-leave.
  const [sidebarHover, setSidebarHover] = useState<
    { type: "community"; id: number } | { type: "memory"; seq: number } | null
  >(null);

  // --- size tracking ------------------------------------------------------
  // Depends on isLoading/data: the container div isn't rendered during the
  // loading/empty early-returns, so this must re-run once it actually mounts
  // (otherwise `size` stays null forever and the canvas never appears).
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () => {
      const r = el.getBoundingClientRect();
      setSize({ w: Math.max(1, Math.floor(r.width)), h: Math.max(1, Math.floor(r.height)) });
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => {
      ro.disconnect();
    };
  }, [isLoading, data]);

  // Reset drill + selection when the project or drilled-in view changes. Done
  // during render (React's "adjust state on prop change" pattern) rather than in
  // an effect, to avoid a cascading-render and an extra paint. The prev-value
  // refs are read+written during render on purpose — that's how this pattern
  // detects the change.
  /* eslint-disable react-hooks/refs */
  const prevProjectRef = useRef(projectId);
  if (prevProjectRef.current !== projectId) {
    prevProjectRef.current = projectId;
    setSelectedCommunity(null);
    setSelectedId(null);
    setSidebarHover(null);
  }
  const prevCommunityRef = useRef(selectedCommunity);
  if (prevCommunityRef.current !== selectedCommunity) {
    prevCommunityRef.current = selectedCommunity;
    setSelectedId(null);
    setSidebarHover(null);
  }
  /* eslint-enable react-hooks/refs */

  const selected =
    selectedCommunity !== null
      ? (data?.communities.find((c) => c.id === selectedCommunity) ?? null)
      : null;
  const inDetail = selectedCommunity !== null && selected !== null;

  // Memoize graphData by reference (keyed on view) so hover/selection redraws
  // don't reheat the simulation — only a view switch rebuilds it.
  const graphData = useMemo(() => {
    const empty = { nodes: [] as GraphNode[], links: [] as GraphEdge[] };
    if (!data) return empty;

    if (selectedCommunity === null || !data.communities.some((c) => c.id === selectedCommunity)) {
      const nodes: GraphNode[] = data.communities.map((c) => ({
        id: `c${String(c.id)}`,
        kind: "community",
        community: c.id,
        label: conceptLabel(c.label) || `#${String(c.id)}`,
        rawLabel: c.label,
        badge: String(c.id),
        color: communityColor(c.id),
        size: c.size,
        memories: c.memories.length,
      }));
      const links: GraphEdge[] = data.communityEdges.map((e) => ({
        source: `c${String(e.source)}`,
        target: `c${String(e.target)}`,
        sim: e.sim,
      }));
      return { nodes, links };
    }

    const commOf = new Map<string, number>();
    for (const n of data.nodes) commOf.set(String(n.id), n.community);
    const nodes: GraphNode[] = data.nodes
      .filter((n) => n.community === selectedCommunity)
      .map((n) => ({
        id: String(n.id),
        kind: "chunk",
        community: n.community,
        label: chunkSnippet(n.text),
        badge: String(n.memorySeq),
        color: communityColor(n.community),
        memorySeq: n.memorySeq,
        chunkText: n.text,
      }));
    const links: GraphEdge[] = data.edges
      .filter(
        (e) =>
          commOf.get(String(e.source)) === selectedCommunity &&
          commOf.get(String(e.target)) === selectedCommunity,
      )
      .map((e) => ({ source: String(e.source), target: String(e.target), sim: e.sim }));
    return { nodes, links };
  }, [data, selectedCommunity]);

  // Primary focused node ids: the sidebar hover (concept → one node, memory →
  // all its chunks) takes precedence over the click selection.
  const primaryIds = useMemo(() => {
    const s = new Set<string>();
    if (sidebarHover) {
      if (sidebarHover.type === "community") {
        s.add(`c${String(sidebarHover.id)}`);
      } else {
        for (const n of graphData.nodes) if (n.memorySeq === sidebarHover.seq) s.add(n.id);
      }
    } else if (selectedId) {
      s.add(selectedId);
    }
    return s;
  }, [sidebarHover, selectedId, graphData]);

  // Primary set + its 1-hop neighborhood (everything else is dimmed).
  const highlighted = useMemo(() => {
    if (primaryIds.size === 0 || !data) return null;
    const set = new Set<string>(primaryIds);
    const overview =
      selectedCommunity === null || !data.communities.some((c) => c.id === selectedCommunity);
    const add = (a: string, b: string) => {
      if (primaryIds.has(a)) set.add(b);
      if (primaryIds.has(b)) set.add(a);
    };
    if (overview) {
      for (const e of data.communityEdges) add(`c${String(e.source)}`, `c${String(e.target)}`);
    } else {
      for (const e of data.edges) add(String(e.source), String(e.target));
    }
    return set;
  }, [primaryIds, selectedCommunity, data]);

  // Memory seqs covered by the primary set (drives the memory-row highlight).
  const primaryMemorySeqs = useMemo(() => {
    const s = new Set<number>();
    for (const n of graphData.nodes) {
      if (primaryIds.has(n.id) && n.memorySeq != null) s.add(n.memorySeq);
    }
    return s;
  }, [primaryIds, graphData]);

  // --- stable painter state (read at draw time; never triggers re-sync) ----
  const stateRef = useRef({ primaryIds, highlighted });
  useEffect(() => {
    stateRef.current = { primaryIds, highlighted };
    // Poke a redraw: painters are stable so the library won't redraw on its
    // own once the simulation has cooled. Re-applying zoom flips needsRedraw.
    const fg = fgRef.current;
    if (fg) fg.zoom(fg.zoom());
  }, [primaryIds, highlighted]);

  // --- manual hit detection ----------------------------------------------
  // react-force-graph's built-in node picking uses a hidden shadow canvas that
  // goes stale once the simulation cools (and misfires under canvas
  // fingerprinting protection), which made clicks need 2–4 tries to register.
  // We disable its pointer interaction (`enablePointerInteraction={false}`) and
  // hit-test ourselves against the live node positions — same approach as
  // memory-mindmap.tsx. Refs feed fresh state into the stable listeners.
  const nodesRef = useRef(graphData.nodes);
  useEffect(() => {
    nodesRef.current = graphData.nodes;
  }, [graphData]);
  const selectedIdRef = useRef(selectedId);
  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);
  const onChunkClickRef = useRef(onChunkClick);
  useEffect(() => {
    onChunkClickRef.current = onChunkClick;
  }, [onChunkClick]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !size) return;
    let canvas: HTMLCanvasElement | null = null;
    let cancelled = false;
    let cleanup: (() => void) | null = null;

    const hitTest = (clientX: number, clientY: number): GraphNode | null => {
      const fg = fgRef.current;
      if (!canvas || !fg) return null;
      const rect = canvas.getBoundingClientRect();
      const gc = fg.screen2GraphCoords(clientX - rect.left, clientY - rect.top);
      let best: { node: GraphNode; d2: number } | null = null;
      for (const n of nodesRef.current) {
        if (n.x == null || n.y == null) continue;
        const dx = n.x - gc.x;
        const dy = n.y - gc.y;
        const d2 = dx * dx + dy * dy;
        const r = radiusOf(n) + 4;
        if (d2 <= r * r && (!best || d2 < best.d2)) best = { node: n, d2 };
      }
      return best?.node ?? null;
    };

    // Treat only a near-stationary, short left-press as a click (not a drag/pan).
    const CLICK_MAX_MOVE_SQ = 16;
    const CLICK_MAX_MS = 500;
    let downX = 0,
      downY = 0,
      downTime = 0,
      downButton = -1;
    const onPointerDown = (e: PointerEvent) => {
      downX = e.clientX;
      downY = e.clientY;
      downTime = Date.now();
      downButton = e.button;
    };
    const onPointerUp = (e: PointerEvent) => {
      if (e.button !== downButton || e.button !== 0) return;
      const dt = Date.now() - downTime;
      const dx = e.clientX - downX;
      const dy = e.clientY - downY;
      if (dt > CLICK_MAX_MS || dx * dx + dy * dy > CLICK_MAX_MOVE_SQ) return;
      const hit = hitTest(e.clientX, e.clientY);
      if (!hit) {
        setSelectedId(null);
        return;
      }
      if (selectedIdRef.current === hit.id) {
        if (hit.kind === "community") setSelectedCommunity(hit.community);
        else onChunkClickRef.current?.(hit.memorySeq ?? -1, hit.chunkText ?? "");
      } else {
        setSelectedId(hit.id);
      }
    };
    const onMouseMove = (e: MouseEvent) => {
      const hit = hitTest(e.clientX, e.clientY);
      if (canvas) canvas.style.cursor = hit ? "pointer" : "default";
    };

    const attach = (c: HTMLCanvasElement) => {
      canvas = c;
      c.addEventListener("pointerdown", onPointerDown);
      c.addEventListener("pointerup", onPointerUp);
      c.addEventListener("mousemove", onMouseMove);
      cleanup = () => {
        c.removeEventListener("pointerdown", onPointerDown);
        c.removeEventListener("pointerup", onPointerUp);
        c.removeEventListener("mousemove", onMouseMove);
        c.style.cursor = "default";
      };
    };

    const MAX_ATTEMPTS = 120;
    let attempts = 0;
    const tryAttach = () => {
      if (cancelled) return;
      const c = container.querySelector("canvas");
      if (c) {
        attach(c);
        return;
      }
      attempts++;
      if (attempts >= MAX_ATTEMPTS) return;
      requestAnimationFrame(tryAttach);
    };
    tryAttach();

    return () => {
      cancelled = true;
      cleanup?.();
    };
  }, [size]);

  // --- painters (stable refs) --------------------------------------------
  const paintNode = useCallback(
    (node: NodeObject, ctx: CanvasRenderingContext2D, globalScale: number) => {
      const n = node as GraphNode;
      if (n.x == null || n.y == null) return;
      const r = radiusOf(n);
      const { primaryIds: primary, highlighted: hi } = stateRef.current;
      const dimmed = hi != null && !hi.has(n.id);
      const isSel = primary.has(n.id);

      ctx.save();
      ctx.globalAlpha = dimmed ? DIMMED_ALPHA : 1;

      if (isSel) {
        ctx.beginPath();
        ctx.arc(n.x, n.y, r + 6, 0, 2 * Math.PI, false);
        ctx.lineWidth = 1;
        ctx.strokeStyle = SELECT_RING_GHOST;
        ctx.stroke();
      }

      ctx.beginPath();
      ctx.arc(n.x, n.y, r, 0, 2 * Math.PI, false);
      ctx.fillStyle = n.color;
      ctx.fill();

      if (isSel) {
        ctx.beginPath();
        ctx.arc(n.x, n.y, r + 1.75, 0, 2 * Math.PI, false);
        ctx.lineWidth = 1.75;
        ctx.strokeStyle = SELECT_RING_OUTER;
        ctx.stroke();
      }

      // id badge inside the node (community id / memory seq).
      const scaledR = r * globalScale;
      if (isSel || scaledR > 11) {
        const fontSize = Math.max(7, Math.min(r * 0.85, 13));
        ctx.font = `600 ${String(fontSize)}px ui-sans-serif, system-ui, sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillStyle = "rgba(12, 15, 22, 0.82)";
        ctx.fillText(n.badge, n.x, n.y);
      }

      // text label below the node — only for the focused node + its neighbors
      // (otherwise every node's label renders at once into an unreadable wall).
      if (hi?.has(n.id)) {
        const fontSize = 11 / globalScale;
        drawPillLabel(ctx, n.label, n.x, n.y + r + fontSize * 1.2, fontSize, globalScale);
      }

      ctx.restore();
    },
    [],
  );

  const linkColor = useCallback((link: LinkObject) => {
    const l = link as LinkObject & GraphEdge;
    const sim = l.sim;
    const { primaryIds: primary } = stateRef.current;
    if (primary.size > 0) {
      const incident = primary.has(endpointId(l.source)) || primary.has(endpointId(l.target));
      if (!incident) return `rgba(148, 170, 210, ${String(DIMMED_LINK_ALPHA)})`;
      return "rgba(168, 204, 255, 0.7)";
    }
    const alpha = Math.min(0.7, Math.max(0.12, (sim - 0.4) / 0.6));
    return `rgba(148, 163, 184, ${String(alpha)})`;
  }, []);

  const linkWidth = useCallback((link: LinkObject) => {
    const l = link as LinkObject & GraphEdge;
    const { primaryIds: primary } = stateRef.current;
    if (
      primary.size > 0 &&
      (primary.has(endpointId(l.source)) || primary.has(endpointId(l.target)))
    )
      return 1.6;
    return 0.8;
  }, []);

  // Similarity label on the focused node's edges (see comment below).
  const paintLinkLabel = useCallback(
    (link: LinkObject, ctx: CanvasRenderingContext2D, globalScale: number) => {
      const { primaryIds: primary } = stateRef.current;
      if (primary.size === 0) return;
      const l = link as LinkObject & GraphEdge;
      if (!primary.has(endpointId(l.source)) && !primary.has(endpointId(l.target))) return;
      const s = l.source as NodeObject;
      const t = l.target as NodeObject;
      if (typeof s !== "object" || typeof t !== "object") return;
      if (s.x == null || s.y == null || t.x == null || t.y == null) return;
      const mx = (s.x + t.x) / 2;
      const my = (s.y + t.y) / 2;
      // Label with cosine SIMILARITY to match the settings vocabulary
      // (edgeMin / related threshold are similarities). Layout still uses
      // 1 - sim for link length, so higher-similarity edges sit shorter.
      drawPillLabel(ctx, l.sim.toFixed(2), mx, my, 9 / globalScale, globalScale);
    },
    [],
  );

  const emptyLabel = useCallback(() => "", []);
  const replaceMode = useCallback(() => "replace" as const, []);
  const afterMode = useCallback(() => "after" as const, []);

  // --- simulation config (once) ------------------------------------------
  const configuredRef = useRef(false);
  const configureSimulation = useCallback(() => {
    if (configuredRef.current) return;
    const fg = fgRef.current;
    if (!fg) return;
    const charge = fg.d3Force("charge") as D3ChargeForce | undefined;
    charge?.strength(CHARGE_STRENGTH);
    const link = fg.d3Force("link") as D3LinkForce | undefined;
    link?.distance((l) => LINK_DISTANCE_MIN + LINK_DISTANCE_BASE * (1 - (l.sim ?? 0)));
    fg.d3Force("recenter", makeRecenterForce(RECENTER_STRENGTH));
    fg.d3Force(
      "collide",
      makeCollideForce((n) => radiusOf(n) + COLLIDE_PAD),
    );
    fg.d3ReheatSimulation();
    configuredRef.current = true;
  }, []);

  // Refit the view whenever the simulation settles (incl. after a view switch).
  const handleEngineStop = useCallback(() => {
    fgRef.current?.zoomToFit(400, 50);
  }, []);

  // Info card shows the focused node when exactly one is primary (a concept, a
  // clicked node, or a single-chunk memory hover); a multi-chunk memory hover
  // has no single node to describe.
  const focusedNode = useMemo(() => {
    if (primaryIds.size !== 1) return null;
    const [id] = primaryIds;
    return graphData.nodes.find((n) => n.id === id) ?? null;
  }, [primaryIds, graphData]);

  // Memories listed in the drill-down sidebar.
  const memoriesInCommunity = useMemo(() => {
    if (!inDetail || !data) return [];
    return selected.memories
      .map((seq) => ({ seq, description: data.descriptionBySeq[seq] ?? `Memory #${String(seq)}` }))
      .sort((a, b) => a.seq - b.seq);
  }, [inDetail, selected, data]);

  if (isLoading) {
    return (
      <div className={cn("flex items-center gap-2 text-sm text-t3", className)}>
        <Spinner className="size-4" />
        Computing concepts…
      </div>
    );
  }

  if (!data || data.total === 0) {
    return (
      <Empty className={cn("border border-dashed", className)}>
        <EmptyHeader>
          <EmptyTitle>No indexed chunks</EmptyTitle>
          <EmptyDescription>
            Run a reindex from the Embedding settings to build concepts.
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  return (
    <div className={cn("flex min-h-0 flex-1 overflow-hidden", className)}>
      {/* Graph canvas */}
      <div
        ref={containerRef}
        className="relative min-h-0 flex-1 overflow-hidden rounded-md border border-line"
      >
        {size ? (
          <ForceGraphCanvas
            fgRef={fgRef}
            width={size.w}
            height={size.h}
            graphData={graphData}
            backgroundColor="transparent"
            nodeId="id"
            linkSource="source"
            linkTarget="target"
            nodeLabel={emptyLabel}
            nodeCanvasObject={paintNode}
            nodeCanvasObjectMode={replaceMode}
            linkColor={linkColor}
            linkWidth={linkWidth}
            linkCanvasObjectMode={afterMode}
            linkCanvasObject={paintLinkLabel}
            enablePointerInteraction={false}
            enableNodeDrag={false}
            onEngineTick={configureSimulation}
            onEngineStop={handleEngineStop}
            cooldownTime={4000}
            warmupTicks={20}
            d3AlphaDecay={0.02}
            d3VelocityDecay={0.4}
          />
        ) : null}

        {/* Top-left: back button in detail, stats in overview */}
        {inDetail ? (
          <button
            type="button"
            onClick={() => {
              setSelectedCommunity(null);
              setSelectedId(null);
            }}
            className="absolute left-2 top-2 z-10 flex items-center gap-1.5 rounded-md border border-line bg-content/90 px-2 py-1 text-[11px] text-t1 shadow-sm hover:bg-bubble"
          >
            <ArrowLeft className="size-3" />
            <span className="max-w-40 truncate">
              {conceptLabel(selected.label) || "All concepts"}
            </span>
          </button>
        ) : (
          <div className="pointer-events-none absolute left-2 top-2 flex flex-col gap-0.5 text-[10px] text-t3">
            <span>{String(data.communities.length)} concepts</span>
            <span>{String(data.isolated)} isolated chunks</span>
            <span>click to focus · again to drill in</span>
          </div>
        )}

        {/* Selected node info card */}
        {focusedNode ? (
          <div className="pointer-events-none absolute right-2 top-2 z-10 w-56 rounded-lg border border-line bg-content/95 p-3 text-xs shadow-md">
            <div className="mb-1 flex items-center gap-1.5">
              <span
                className="size-2 shrink-0 rounded-full"
                style={{ background: focusedNode.color }}
              />
              <span className="font-medium text-t1">
                {focusedNode.kind === "community"
                  ? (focusedNode.rawLabel ?? focusedNode.label)
                  : `Memory #${String(focusedNode.memorySeq)}`}
              </span>
            </div>
            {focusedNode.kind === "community" ? (
              <>
                <div className="text-t3">
                  {String(focusedNode.size ?? 0)} chunks · {String(focusedNode.memories ?? 0)}{" "}
                  memories
                </div>
                <div className="mt-1.5 text-[10px] text-t3">Click again to open this concept</div>
              </>
            ) : (
              <>
                <p className="mb-1.5 line-clamp-2 text-t3">
                  {data.descriptionBySeq[focusedNode.memorySeq ?? -1] ?? ""}
                </p>
                <p className="line-clamp-3 text-t3">{focusedNode.chunkText ?? ""}</p>
                <div className="mt-1.5 text-[10px] text-t3">Click again to open the memory</div>
              </>
            )}
          </div>
        ) : null}
      </div>

      {/* Sidebar: concepts (overview) or memories (drill-down) */}
      {inDetail ? (
        <aside className="ml-2 flex w-48 shrink-0 flex-col gap-1 overflow-y-auto">
          <p className="mb-1 text-[11px] font-medium text-t3">
            Memories · {String(memoriesInCommunity.length)}
          </p>
          {memoriesInCommunity.map((m) => (
            <button
              key={m.seq}
              type="button"
              onClick={() => {
                onChunkClick?.(m.seq, "");
              }}
              onMouseEnter={() => {
                setSidebarHover({ type: "memory", seq: m.seq });
              }}
              onMouseLeave={() => {
                setSidebarHover(null);
              }}
              className={cn(
                "flex items-start gap-1.5 rounded px-1.5 py-1 text-left text-[11px] hover:bg-bubble/40",
                primaryMemorySeqs.has(m.seq) && "bg-bubble",
              )}
            >
              <span className="mt-0.5 shrink-0 font-mono text-[10px] text-t3">
                #{String(m.seq)}
              </span>
              <span className="min-w-0 truncate">{m.description}</span>
            </button>
          ))}
        </aside>
      ) : data.communities.length > 0 ? (
        <aside className="ml-2 flex w-48 shrink-0 flex-col gap-1 overflow-y-auto">
          <p className="mb-1 text-[11px] font-medium text-t3">Concepts</p>
          {data.communities.map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => {
                setSelectedCommunity(c.id);
                setSelectedId(null);
              }}
              onMouseEnter={() => {
                setSidebarHover({ type: "community", id: c.id });
              }}
              onMouseLeave={() => {
                setSidebarHover(null);
              }}
              className={cn(
                "flex items-start gap-1.5 rounded px-1.5 py-1 text-left text-[11px] hover:bg-bubble/40",
                primaryIds.has(`c${String(c.id)}`) && "bg-bubble",
              )}
            >
              <span
                className="mt-0.5 size-2.5 shrink-0 rounded-full"
                style={{ background: communityColor(c.id) }}
              />
              <div className="min-w-0">
                <div className="truncate font-medium">{c.label || `#${String(c.id)}`}</div>
                <div className="text-t3">
                  {String(c.size)} chunks · {String(c.memories.length)} memories
                </div>
              </div>
            </button>
          ))}
          <div className="mt-2 rounded border border-line/60 px-2 py-1.5 text-[10px] text-t3">
            <div>Isolated: {String(Math.round(data.stats.isolatedPct * 100))}%</div>
            <div>Cross-memory: {String(Math.round(data.stats.spanning2Pct * 100))}%</div>
            <div>Median size: {String(data.stats.size.median)}</div>
          </div>
        </aside>
      ) : null}

      {/* Isolated-only note */}
      {data.isolated > 0 && data.communities.length === 0 ? (
        <aside className="ml-2 flex w-48 shrink-0 items-start">
          <Badge variant="outline" className="text-[10px]">
            All {String(data.isolated)} chunks isolated — lower edgeMin or add more content
          </Badge>
        </aside>
      ) : null}
    </div>
  );
}
