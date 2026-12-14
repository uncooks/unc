"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Maximize2 } from "lucide-react";
import type { ForceGraphMethods, LinkObject, NodeObject } from "react-force-graph-2d";
import { lazyComponent } from "@/components/lazy-component";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

// ForceGraph2D loads lazily through the wrapper in `memory-mindmap-inner.tsx`,
// which imports it statically and takes the graph ref as the plain `fgRef` prop.
// See https://github.com/vasturiano/react-force-graph/issues/357
const ForceGraphCanvas = lazyComponent(() =>
  import("./memory-mindmap-inner").then((m) => m.default),
);

// Visual constants
const NODE_BASE_RADIUS = 6;
const NODE_REL_SIZE = 5;
const DIMMED_ALPHA = 0.12;
const DIMMED_LINK_ALPHA = 0.07; // must be lower than minimum undimmed alpha
const LINK_DISTANCE_BASE = 70;
const LINK_DISTANCE_PER_LOG_DEGREE = 20;
const CHARGE_STRENGTH = -180;
const RECENTER_STRENGTH = 0.06;
const FALLBACK_KIND_COLOR = "#7a8598"; // dusty slate

// Label pill colors are intentionally fixed rather than theme-resolved:
// labels are annotations that must remain readable over any graph-paint
// mixture, so we use the standard tooltip treatment (dark pill, light text)
// in every theme — same convention as tooltips elsewhere in the UI.
const LABEL_BG = "rgba(12, 15, 22, 0.92)";
const LABEL_BORDER = "rgba(148, 163, 184, 0.18)";
const LABEL_FG = "rgba(238, 244, 252, 0.96)";

// Selection ring — a cool near-white tinted toward the accent hue so it
// reads as "focused" without the bloom/glow that made the previous halo
// feel loud.
const SELECT_RING_OUTER = "rgba(168, 204, 255, 0.85)";
const SELECT_RING_GHOST = "rgba(168, 204, 255, 0.22)";

// --- color helpers ------------------------------------------------------

const rgbCache = new Map<string, [number, number, number]>();

function parseHex(hex: string): [number, number, number] {
  const cached = rgbCache.get(hex);
  if (cached) return cached;
  const raw = hex.startsWith("#") ? hex.slice(1) : hex;
  const full =
    raw.length === 3
      ? raw
          .split("")
          .map((c) => c + c)
          .join("")
      : raw;
  const n = Number.parseInt(full, 16);
  if (!Number.isFinite(n)) {
    const fallback: [number, number, number] = [148, 163, 184];
    rgbCache.set(hex, fallback);
    return fallback;
  }
  const rgb: [number, number, number] = [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
  rgbCache.set(hex, rgb);
  return rgb;
}

/** Midpoint blend of two hex colors, returned as rgba(...) with the given alpha. */
function blendRgba(a: string, b: string, alpha: number): string {
  const [ar, ag, ab] = parseHex(a);
  const [br, bg, bb] = parseHex(b);
  const r = Math.round((ar + br) / 2);
  const g = Math.round((ag + bg) / 2);
  const bl = Math.round((ab + bb) / 2);
  return `rgba(${String(r)}, ${String(g)}, ${String(bl)}, ${String(alpha)})`;
}

/**
 * Draws a rounded rect into the current path. Works even on older browsers
 * where `CanvasRenderingContext2D.roundRect` isn't available (Safari <16).
 */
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

export interface MindmapNode {
  id: string;
  seq: number;
  description: string;
  kindId: string;
  kindName: string;
  readOnly: boolean;
}

export interface MindmapEdge {
  from: string;
  to: string;
  count: number;
}

interface Props {
  nodes: MindmapNode[];
  edges: MindmapEdge[];
  kindColorFor: (kindId: string) => string;
  onEdit: (memoryId: string) => void;
  className?: string;
}

interface FgNode extends MindmapNode {
  degree: number;
  x?: number;
  y?: number;
}

interface FgLinkData {
  count: number;
  curvature: number;
}

interface D3ChargeForce {
  strength: (n: number) => D3ChargeForce;
}
/** d3-force link force. `distance` accepts a constant or a per-link function. */
interface D3LinkForce {
  distance: (d: number | ((link: { source: FgNode; target: FgNode }) => number)) => D3LinkForce;
}

interface SimNode {
  x?: number;
  y?: number;
  vx?: number;
  vy?: number;
}
type D3CustomForce = ((alpha: number) => void) & {
  initialize: (nodes: SimNode[]) => void;
};

/**
 * A gentle radial pull toward (0, 0). d3-force's built-in `forceCenter` only
 * shifts the mean — it doesn't tug isolated nodes back. Without something
 * like this, unconnected memories get repelled by the charge force and drift
 * off to infinity. Strength is per-unit of alpha per tick, so small values
 * (~0.05) are enough.
 */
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

/**
 * Position-based collision resolver. Prevents node circles from overlapping
 * regardless of connectivity — isolated nodes no longer pile on top of each
 * other. O(n²) per tick, fine for up to ~500 nodes.
 *
 * `strength` in [0, 1] controls how aggressively overlaps are resolved per
 * tick: 1 fully separates each pair in a single pass, lower values soften
 * the correction so collision plays nicely with link/charge forces.
 */
function makeCollideForce(getRadius: (n: FgNode) => number, strength = 0.8): D3CustomForce {
  let nodes: FgNode[] = [];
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
    nodes = ns as FgNode[];
  };
  return force;
}

function nodeRadius(degree: number): number {
  return NODE_BASE_RADIUS + Math.sqrt(Math.log1p(degree)) * 3;
}

/**
 * Produce a short label for a mindmap node from its full description.
 *
 * Rules, in priority order:
 *   1. If the description contains ` - ` or ` — ` (dash with spaces), cut there
 *      and return the left side — common "title - subtitle" pattern.
 *   2. If the first word contains an underscore (snake_case identifier),
 *      return just that word.
 *   3. Leading run of Capitalized words is treated as a title — return them
 *      joined; append ellipsis if there were more non-capitalized words after.
 *   4. Otherwise return the first 2 words, ellipsis if more follow.
 */
function formatNodeLabel(description: string): string {
  const desc = description.trim();
  if (!desc) return "";

  // Rule 1: dash with spaces (hyphen or em dash)
  const dashMatch = /^(.+?)\s+[-—]\s+/.exec(desc);
  if (dashMatch?.[1]) return dashMatch[1].trim();

  const words = desc.split(/\s+/);
  const first = words[0];
  if (!first) return desc;

  // Rule 2: first word is snake_case
  if (first.includes("_")) return first;

  // Rule 3: leading capitalized words
  if (/^[A-Z]/.test(first)) {
    const caps: string[] = [];
    for (const w of words) {
      if (/^[A-Z]/.test(w)) caps.push(w);
      else break;
    }
    return caps.length < words.length ? `${caps.join(" ")}…` : caps.join(" ");
  }

  // Rule 4: fall back to first 2 words
  if (words.length <= 2) return desc;
  return `${words.slice(0, 2).join(" ")}…`;
}

export function MemoryMindmap({ nodes, edges, kindColorFor, onEdit, className }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const fgRef = useRef<ForceGraphMethods | undefined>(undefined);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Optional kind-based filter driven by the legend. Null = show all kinds.
  const [kindFilter, setKindFilter] = useState<Set<string> | null>(null);

  // --- size tracking ------------------------------------------------------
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
  }, []);

  // --- graph data transform (preserves object identity across updates) --
  //
  // react-force-graph keeps simulation state (x, y, vx, vy) on the node
  // objects it receives. If we hand it fresh `{...n}` spreads on every
  // render, positions reset and the layout re-runs from scratch — a jarring
  // jump any time a memory is added, edited, or deleted.
  //
  // We instead reuse the existing FgNode object for each id, mutate fields
  // that may have changed (description/kind/degree), and only allocate
  // fresh nodes when a new id appears. The library compares structurally,
  // so the existing positions persist.
  const nodeMapRef = useRef(new Map<string, FgNode>());
  // react-hooks/refs disabled here: the ref serves as a node-identity cache so
  // react-force-graph preserves positions across renders (see comment above
  // nodeMapRef). The mutation during render is the entire point of the cache.
  /* eslint-disable react-hooks/refs */
  const graphData = useMemo(() => {
    const degree = new Map<string, number>();
    for (const e of edges) {
      degree.set(e.from, (degree.get(e.from) ?? 0) + e.count);
      degree.set(e.to, (degree.get(e.to) ?? 0) + e.count);
    }

    const prev = nodeMapRef.current;
    const next = new Map<string, FgNode>();
    const fgNodes: FgNode[] = nodes.map((n) => {
      const existing = prev.get(n.id);
      const deg = degree.get(n.id) ?? 0;
      if (existing) {
        existing.seq = n.seq;
        existing.description = n.description;
        existing.kindId = n.kindId;
        existing.kindName = n.kindName;
        existing.readOnly = n.readOnly;
        existing.degree = deg;
        next.set(n.id, existing);
        return existing;
      }
      const fresh: FgNode = { ...n, degree: deg };
      next.set(n.id, fresh);
      return fresh;
    });
    nodeMapRef.current = next;

    const pairKey = (a: string, b: string) => `${a}→${b}`;
    const edgeSet = new Set(edges.map((e) => pairKey(e.from, e.to)));

    const fgLinks: (LinkObject & FgLinkData)[] = edges.map((e) => ({
      source: e.from,
      target: e.to,
      count: e.count,
      curvature: edgeSet.has(pairKey(e.to, e.from)) ? 0.22 : 0,
    }));

    return { nodes: fgNodes, links: fgLinks };
  }, [nodes, edges]);
  /* eslint-enable react-hooks/refs */

  // --- stable state ref (accessed by the canvas painters + handlers) ----
  //
  // react-force-graph re-applies every accessor function when it sees a new
  // reference on props. If we closed over `selectedId` / `kindFilter` via
  // useCallback deps, every state change would rebind these, which in turn
  // re-synchronizes internal kapsule state mid-interaction — that's what was
  // causing the "every fifth click" + voluntary zoom-out + style flicker.
  //
  // Instead, the painters read from a mutable ref that is updated on every
  // render. The functions themselves never change reference, so no rebinds.
  // react-hooks/refs disabled: reading nodeMapRef here seeds stateRef, which
  // canvas painters then read at draw time (event-handler-equivalent, not a
  // render-time dependency).
  /* eslint-disable react-hooks/refs */
  const stateRef = useRef({
    selectedId,
    kindFilter,
    highlighted: null as Set<string> | null,
    kindColorFor,
    nodeMap: nodeMapRef.current,
  });
  /* eslint-enable react-hooks/refs */

  // Pre-compute the highlighted set (selected + 1-hop neighbors).
  const highlighted = useMemo(() => {
    if (!selectedId) return null;
    const set = new Set<string>([selectedId]);
    for (const e of edges) {
      if (e.from === selectedId) set.add(e.to);
      if (e.to === selectedId) set.add(e.from);
    }
    return set;
  }, [selectedId, edges]);

  // Keep stateRef up to date AND force a canvas redraw.
  //
  // The canvas painters are stable-by-design (they read from stateRef), so
  // react-force-graph never sees a prop change and never flips its internal
  // `needsRedraw` flag. Meanwhile the library runs in autoPauseRedraw mode
  // after the simulation cools down, so the canvas stays on the last frame
  // until *something* pokes it. Selection/filter changes need to be visible
  // immediately, so we trigger a redraw by re-applying the current zoom —
  // `setZoom(k)` sets `needsRedraw = true` internally (force-graph.js:12300).
  // Any zoom/pan interaction by the user would have done the same, which is
  // exactly why selection seemed to "update on zoom" before this fix.
  useEffect(() => {
    stateRef.current = {
      selectedId,
      kindFilter,
      highlighted,
      kindColorFor,
      nodeMap: nodeMapRef.current,
    };
    const fg = fgRef.current;
    if (!fg) return;
    fg.zoom(fg.zoom());
  }, [selectedId, kindFilter, highlighted, kindColorFor]);

  const isDimmedForId = (id: string): boolean => {
    const { highlighted: hi, kindFilter: kf, nodeMap } = stateRef.current;
    if (hi && !hi.has(id)) return true;
    if (kf) {
      const n = nodeMap.get(id);
      if (!n || !kf.has(n.kindId)) return true;
    }
    return false;
  };

  // --- kind legend data --------------------------------------------------
  const kindLegend = useMemo(() => {
    const counts = new Map<string, { kindId: string; kindName: string; count: number }>();
    for (const n of nodes) {
      const prev = counts.get(n.kindId);
      if (prev) prev.count++;
      else counts.set(n.kindId, { kindId: n.kindId, kindName: n.kindName, count: 1 });
    }
    return [...counts.values()].sort((a, b) => a.kindName.localeCompare(b.kindName));
  }, [nodes]);

  // --- manual hit detection ---------------------------------------------
  //
  // react-force-graph relies on a hidden shadow canvas + getImageData() to
  // identify which node is under the cursor. Browsers with canvas
  // fingerprinting protection (Brave, Firefox with resistFingerprinting, etc.)
  // randomize pixel reads, so ~50% of node hits fail. That's the "every fifth
  // click" pattern. We bypass it entirely: `enablePointerInteraction={false}`
  // turns off the library's hit detection, and we do our own on the container
  // via `screen2GraphCoords` + distance-to-center on the live node positions.
  //
  // See: https://github.com/vasturiano/force-graph/issues/177

  const onEditRef = useRef(onEdit);
  useEffect(() => {
    onEditRef.current = onEdit;
  }, [onEdit]);

  const nodesRef = useRef(graphData.nodes);
  useEffect(() => {
    nodesRef.current = graphData.nodes;
  }, [graphData.nodes]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !size) return;

    // The library creates the <canvas> asynchronously inside its own wrapper
    // div. Poll briefly until it exists, then attach listeners directly to it.
    let canvas: HTMLCanvasElement | null = null;
    let cancelled = false;
    let cleanup: (() => void) | null = null;

    const hitTest = (clientX: number, clientY: number): FgNode | null => {
      const fg = fgRef.current;
      if (!canvas || !fg) return null;
      const rect = canvas.getBoundingClientRect();
      const gc = fg.screen2GraphCoords(clientX - rect.left, clientY - rect.top);
      let best: { node: FgNode; d2: number } | null = null;
      for (const n of nodesRef.current) {
        if (n.x == null || n.y == null) continue;
        const dx = n.x - gc.x;
        const dy = n.y - gc.y;
        const d2 = dx * dx + dy * dy;
        const r = nodeRadius(n.degree) + 4;
        if (d2 <= r * r && (!best || d2 < best.d2)) {
          best = { node: n, d2 };
        }
      }
      return best?.node ?? null;
    };

    // Manual click detection on pointerdown/pointerup so we can't be
    // confused by the library's drag/zoom state or by browsers suppressing
    // the synthetic `click` event. Only stationary pointer interactions
    // with movement <= 4px and duration <= 500ms count as a click.
    const CLICK_MAX_MOVE_SQ = 16;
    const CLICK_MAX_MS = 500;
    let downX = 0;
    let downY = 0;
    let downTime = 0;
    let downButton = -1;

    const onPointerDown = (e: PointerEvent) => {
      downX = e.clientX;
      downY = e.clientY;
      downTime = Date.now();
      downButton = e.button;
    };

    const onPointerUp = (e: PointerEvent) => {
      if (e.button !== downButton) return;
      const dt = Date.now() - downTime;
      const dx = e.clientX - downX;
      const dy = e.clientY - downY;
      const d2 = dx * dx + dy * dy;
      if (dt > CLICK_MAX_MS || d2 > CLICK_MAX_MOVE_SQ) return; // drag or long-press

      if (e.button === 0) {
        const hit = hitTest(e.clientX, e.clientY);
        setSelectedId((prev) => (hit ? (prev === hit.id ? null : hit.id) : null));
      } else if (e.button === 2) {
        const hit = hitTest(e.clientX, e.clientY);
        if (hit) {
          onEditRef.current(hit.id);
        } else {
          // Right-click on empty canvas clears the current selection so the
          // behavior matches a left-click on empty space — users don't have
          // to think about which button to use to deselect.
          setSelectedId(null);
        }
      }
    };

    // The graph canvas is an interactive surface — suppress the browser's
    // default context menu everywhere. Right-click actions are handled via
    // onPointerUp above.
    const onContextMenu = (e: MouseEvent) => {
      e.preventDefault();
    };

    const onMouseMove = (e: MouseEvent) => {
      const hit = hitTest(e.clientX, e.clientY);
      if (canvas) canvas.style.cursor = hit ? "pointer" : "default";
    };

    const attach = (c: HTMLCanvasElement) => {
      canvas = c;
      c.addEventListener("pointerdown", onPointerDown);
      c.addEventListener("pointerup", onPointerUp);
      c.addEventListener("contextmenu", onContextMenu);
      c.addEventListener("mousemove", onMouseMove);
      cleanup = () => {
        c.removeEventListener("pointerdown", onPointerDown);
        c.removeEventListener("pointerup", onPointerUp);
        c.removeEventListener("contextmenu", onContextMenu);
        c.removeEventListener("mousemove", onMouseMove);
        c.style.cursor = "default";
      };
    };

    // Poll for the canvas element react-force-graph creates asynchronously.
    // Cap at 120 frames (~2s at 60fps) so we can't leak a recurring rAF if
    // the library fails to mount the canvas for some reason.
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
      if (attempts >= MAX_ATTEMPTS) {
        console.warn("[memory-mindmap] canvas element never appeared");
        return;
      }
      requestAnimationFrame(tryAttach);
    };
    tryAttach();

    return () => {
      cancelled = true;
      cleanup?.();
    };
  }, [size]);

  // --- canvas painters (stable refs — read state from stateRef) ---------
  const paintNode = useCallback(
    (node: NodeObject, ctx: CanvasRenderingContext2D, globalScale: number) => {
      const n = node as FgNode;
      if (n.x == null || n.y == null) return;
      const r = nodeRadius(n.degree);
      const dimmed = isDimmedForId(n.id);
      const alpha = dimmed ? DIMMED_ALPHA : 1;
      const selected = stateRef.current.selectedId === n.id;
      const kindColor = stateRef.current.kindColorFor(n.kindId);

      ctx.save();
      ctx.globalAlpha = alpha;

      // Ghost ring sits outside the node as a soft "focused" indicator —
      // replaces the old bloom/glow, which felt too loud in dark mode. The
      // ghost is painted first so the node circle overlaps its inner edge.
      if (selected) {
        ctx.beginPath();
        ctx.arc(n.x, n.y, r + 6, 0, 2 * Math.PI, false);
        ctx.lineWidth = 1;
        ctx.strokeStyle = SELECT_RING_GHOST;
        ctx.stroke();
      }

      // Main node disc.
      ctx.beginPath();
      ctx.arc(n.x, n.y, r, 0, 2 * Math.PI, false);
      ctx.fillStyle = kindColor;
      ctx.fill();

      // Strokes:
      //  - selected → crisp cool-accent ring hugging the disc
      //  - read-only → very subtle cool-white inner stroke
      //  - default → no stroke (the dark background already provides
      //    enough contrast, and the black outline was visually muddy).
      if (selected) {
        ctx.beginPath();
        ctx.arc(n.x, n.y, r + 1.75, 0, 2 * Math.PI, false);
        ctx.lineWidth = 1.75;
        ctx.strokeStyle = SELECT_RING_OUTER;
        ctx.stroke();
      } else if (n.readOnly) {
        ctx.beginPath();
        ctx.arc(n.x, n.y, r - 0.25, 0, 2 * Math.PI, false);
        ctx.lineWidth = 1;
        ctx.strokeStyle = "rgba(235, 244, 255, 0.35)";
        ctx.stroke();
      }

      // Seq number inside the node. Only when selected or the user has
      // zoomed in far enough that the seq is an explicit request — prevents
      // the default view from drowning in tiny numerals.
      const scaledR = r * globalScale;
      const showSeq = selected || scaledR > 14;
      if (showSeq) {
        const fontSize = Math.max(6, Math.min(r * 0.95, 12));
        ctx.font = `600 ${String(fontSize)}px ui-sans-serif, system-ui, sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillStyle = "rgba(12, 15, 22, 0.82)";
        ctx.fillText(String(n.seq), n.x, n.y);
      }

      // Truncated description label below the node — always rendered as a
      // dark pill with light text (same tooltip pattern used elsewhere), so
      // it stays readable over any background or theme.
      if (globalScale > 0.9 && !dimmed) {
        const label = formatNodeLabel(n.description);
        const fontSize = 11 / globalScale;
        ctx.font = `500 ${String(fontSize)}px ui-sans-serif, system-ui, sans-serif`;
        const labelY = n.y + r + fontSize * 1.1;
        const metrics = ctx.measureText(label);
        const padX = fontSize * 0.55;
        const padY = fontSize * 0.3;
        const bgW = metrics.width + padX * 2;
        const bgH = fontSize + padY * 2;
        const bgX = n.x - bgW / 2;
        const bgY = labelY - fontSize * 0.55 - padY;

        roundRectPath(ctx, bgX, bgY, bgW, bgH, fontSize * 0.45);
        ctx.fillStyle = LABEL_BG;
        ctx.fill();
        ctx.lineWidth = 0.75 / globalScale;
        ctx.strokeStyle = LABEL_BORDER;
        ctx.stroke();

        ctx.fillStyle = LABEL_FG;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(label, n.x, labelY);
      }

      ctx.restore();
    },
    [],
  );

  const paintNodePointerArea = useCallback(
    (node: NodeObject, color: string, ctx: CanvasRenderingContext2D) => {
      const n = node as FgNode;
      if (n.x == null || n.y == null) return;
      // Generous hit area — +4px slack over the visual radius.
      const r = nodeRadius(n.degree) + 4;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(n.x, n.y, r, 0, 2 * Math.PI, false);
      ctx.fill();
    },
    [],
  );

  const linkColor = useCallback((link: LinkObject) => {
    const l = link as LinkObject & FgLinkData;
    const srcNode = typeof l.source === "string" ? null : (l.source as FgNode);
    const tgtNode = typeof l.target === "string" ? null : (l.target as FgNode);
    const srcId = srcNode?.id ?? (l.source as string);
    const tgtId = tgtNode?.id ?? (l.target as string);
    if (isDimmedForId(srcId) || isDimmedForId(tgtId)) {
      return `rgba(148, 170, 210, ${String(DIMMED_LINK_ALPHA)})`;
    }
    const cf = stateRef.current.kindColorFor;
    const srcColor = srcNode ? cf(srcNode.kindId) : FALLBACK_KIND_COLOR;
    const tgtColor = tgtNode ? cf(tgtNode.kindId) : FALLBACK_KIND_COLOR;
    const baseAlpha = Math.min(0.38 + 0.16 * Math.log1p(l.count), 0.88);
    return blendRgba(srcColor, tgtColor, baseAlpha);
  }, []);

  const linkWidth = useCallback((link: LinkObject) => {
    const l = link as LinkObject & FgLinkData;
    const src = typeof l.source === "string" ? l.source : (l.source as FgNode).id;
    const tgt = typeof l.target === "string" ? l.target : (l.target as FgNode).id;
    if (isDimmedForId(src) || isDimmedForId(tgt)) return 1;
    return 1 + Math.log1p(l.count) * 1.2;
  }, []);

  const linkCurvature = useCallback(
    (link: LinkObject) => (link as LinkObject & FgLinkData).curvature,
    [],
  );

  const nodeValAccessor = useCallback((n: NodeObject) => Math.log1p((n as FgNode).degree) + 1, []);

  const emptyLabel = useCallback(() => "", []);
  const replaceMode = useCallback(() => "replace", []);

  // --- simulation tuning (run once on first engine tick) ----------------
  const configuredRef = useRef(false);
  const zoomedRef = useRef(false);

  const configureSimulation = useCallback(() => {
    if (configuredRef.current) return;
    const fg = fgRef.current;
    if (!fg) return;
    const charge = fg.d3Force("charge") as D3ChargeForce | undefined;
    charge?.strength(CHARGE_STRENGTH);
    const link = fg.d3Force("link") as D3LinkForce | undefined;
    // Longer links between hubs: leaves stay tight, high-degree nodes breathe.
    link?.distance((l) => {
      const sum = l.source.degree + l.target.degree;
      return LINK_DISTANCE_BASE + Math.log1p(sum) * LINK_DISTANCE_PER_LOG_DEGREE;
    });
    // Gentle pull toward origin so isolated nodes don't drift to infinity.
    fg.d3Force("recenter", makeRecenterForce(RECENTER_STRENGTH));
    // Non-overlap: push apart any nodes whose drawn circles collide. Padding
    // (+4) gives a small visual gap between touching nodes.
    fg.d3Force(
      "collide",
      makeCollideForce((n) => nodeRadius(n.degree) + 4),
    );
    fg.d3ReheatSimulation();
    configuredRef.current = true;
  }, []);

  const handleEngineStop = useCallback(() => {
    if (zoomedRef.current) return;
    zoomedRef.current = true;
    fgRef.current?.zoomToFit(500, 60);
  }, []);

  // --- view controls ----------------------------------------------------
  const refitView = useCallback(() => {
    fgRef.current?.zoomToFit(500, 60);
  }, []);

  const toggleKind = useCallback((kindId: string, additive: boolean) => {
    setKindFilter((prev) => {
      if (!prev) {
        // Starting a fresh filter — include only this kind.
        return new Set([kindId]);
      }
      const next = new Set(prev);
      if (additive) {
        if (next.has(kindId)) next.delete(kindId);
        else next.add(kindId);
      } else if (next.size === 1 && next.has(kindId)) {
        // Clicking the sole active kind clears the filter.
        return null;
      } else {
        next.clear();
        next.add(kindId);
      }
      return next.size === 0 ? null : next;
    });
  }, []);

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key === "Escape") {
        if (selectedId || kindFilter) {
          setSelectedId(null);
          setKindFilter(null);
          e.preventDefault();
        }
      } else if (e.key === "f" || e.key === "F") {
        refitView();
        e.preventDefault();
      }
    },
    [selectedId, kindFilter, refitView],
  );

  // --- selected detail card --------------------------------------------
  const activeNode = useMemo(() => {
    if (!selectedId) return null;
    return nodes.find((n) => n.id === selectedId) ?? null;
  }, [selectedId, nodes]);

  // --- render ------------------------------------------------------------
  return (
    <div
      ref={containerRef}
      tabIndex={0}
      onKeyDown={onKeyDown}
      className={cn(
        // Default to a sensible standalone size (24rem min), but prefer the
        // parent's flex allocation when it supplies `flex-1 min-h-0`. Both
        // paths render a proper bounded canvas host.
        "relative min-h-[24rem] w-full overflow-hidden rounded-md border border-line",
        "outline-none focus-visible:[outline:var(--focus-ring)] focus-visible:[outline-offset:-2px]",
        className,
      )}
      style={{
        // Layered atmosphere: a soft centered glow over a faint dot grid,
        // both driven by theme CSS vars so it tracks light/dark mode.
        backgroundColor: "var(--content)",
        backgroundImage: [
          "radial-gradient(ellipse at center, color-mix(in oklch, var(--muted) 55%, transparent) 0%, transparent 68%)",
          "radial-gradient(circle at 1px 1px, color-mix(in oklch, var(--muted-foreground) 18%, transparent) 1px, transparent 1.4px)",
        ].join(", "),
        backgroundSize: "auto, 26px 26px",
      }}
    >
      {size ? (
        <ForceGraphCanvas
          fgRef={fgRef}
          width={size.w}
          height={size.h}
          graphData={graphData}
          backgroundColor="transparent"
          nodeId="id"
          nodeVal={nodeValAccessor}
          nodeRelSize={NODE_REL_SIZE}
          nodeLabel={emptyLabel}
          nodeCanvasObject={paintNode}
          nodeCanvasObjectMode={replaceMode}
          nodePointerAreaPaint={paintNodePointerArea}
          linkColor={linkColor}
          linkWidth={linkWidth}
          linkCurvature={linkCurvature}
          linkDirectionalArrowLength={6}
          linkDirectionalArrowRelPos={1}
          linkDirectionalArrowColor={linkColor}
          cooldownTime={5000}
          enableNodeDrag={false}
          enablePointerInteraction={false}
          onEngineStop={handleEngineStop}
          onEngineTick={configureSimulation}
        />
      ) : null}

      {/* Kind legend — click to filter, shift-click to toggle in multi-select */}
      {kindLegend.length > 0 && (
        <div className="absolute top-3 left-3 max-w-[14rem] rounded-md border border-line bg-content/85 p-2 text-xs backdrop-blur-sm">
          <div className="mb-1 flex items-center justify-between gap-2">
            <div className="font-mono text-[0.6rem] uppercase tracking-widest text-t3">Kinds</div>
            {kindFilter && (
              <button
                type="button"
                onClick={() => {
                  setKindFilter(null);
                }}
                className="cursor-pointer font-mono text-[0.55rem] uppercase tracking-widest text-t3 hover:text-t1"
              >
                clear
              </button>
            )}
          </div>
          <div className="flex flex-col gap-0.5">
            {kindLegend.map((k) => {
              const active = kindFilter ? kindFilter.has(k.kindId) : true;
              return (
                <button
                  key={k.kindId}
                  type="button"
                  onClick={(e) => {
                    toggleKind(k.kindId, e.shiftKey);
                  }}
                  className={cn(
                    "flex cursor-pointer items-center gap-2 rounded-sm px-1 py-0.5 text-left transition-colors",
                    "hover:bg-bubble/60",
                    kindFilter && !active && "opacity-40",
                  )}
                  aria-pressed={active}
                >
                  <span
                    className="inline-block size-2.5 shrink-0 rounded-full"
                    style={{ backgroundColor: kindColorFor(k.kindId) }}
                  />
                  <span className="truncate">{k.kindName}</span>
                  <span className="ml-auto text-t3">{k.count}</span>
                </button>
              );
            })}
          </div>
          <div className="mt-1.5 border-t border-line/60 pt-1.5 font-mono text-[0.55rem] uppercase tracking-widest text-t3">
            shift = multi
          </div>
        </div>
      )}

      {/* Refit / recenter view button */}
      <button
        type="button"
        onClick={refitView}
        aria-label="Refit view"
        title="Refit view (F)"
        className={cn(
          "absolute bottom-3 right-3 inline-flex size-8 items-center justify-center",
          "rounded-md border border-line bg-content/85 text-t3",
          "backdrop-blur-sm transition-colors hover:text-t1 hover:bg-content",
        )}
      >
        <Maximize2 className="size-3.5" />
      </button>

      {/* Selected node info */}
      {activeNode && (
        <div className="pointer-events-none absolute top-3 right-3 max-w-[22rem] rounded-md border border-line bg-content/90 p-3 text-xs shadow-sm backdrop-blur-sm">
          <div className="mb-1 flex items-center gap-2">
            <span className="font-mono text-[0.6rem] text-t3">#{activeNode.seq}</span>
            <Badge variant="secondary" className="text-[10px]">
              {activeNode.kindName}
            </Badge>
            {activeNode.readOnly && (
              <Badge variant="outline" className="text-[10px]">
                read-only
              </Badge>
            )}
          </div>
          <div className="text-sm font-medium leading-snug text-t1">{activeNode.description}</div>
          <div className="mt-1.5 text-[0.65rem] text-t3">
            Right-click node to edit • Esc to clear • F to refit
          </div>
        </div>
      )}
    </div>
  );
}
