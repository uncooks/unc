"use client";

import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";

import { hitTest as hitTestFragments } from "./anchor-geometry";
import type {
  Point,
  Rect,
  TextAnchorMeasurement,
  TextCommentAnchors,
  TextCommentAnchorsOptions,
} from "./types";

function rootScale(root: HTMLElement): { x: number; y: number } {
  const box = root.getBoundingClientRect();
  return {
    x: root.offsetWidth > 0 && box.width > 0 ? box.width / root.offsetWidth : 1,
    y: root.offsetHeight > 0 && box.height > 0 ? box.height / root.offsetHeight : 1,
  };
}

/** Browser coordinates to unscaled CSS pixels of a scroll root's content. */
export function clientRectToContentRect(rect: Rect, scrollRoot: HTMLElement): Rect {
  const box = scrollRoot.getBoundingClientRect(),
    scale = rootScale(scrollRoot);
  const x = (value: number) =>
    (value - box.left) / scale.x - scrollRoot.clientLeft + scrollRoot.scrollLeft;
  const y = (value: number) =>
    (value - box.top) / scale.y - scrollRoot.clientTop + scrollRoot.scrollTop;
  return { left: x(rect.left), top: y(rect.top), right: x(rect.right), bottom: y(rect.bottom) };
}

export function contentRectToClientRect(rect: Rect, scrollRoot: HTMLElement): Rect {
  const box = scrollRoot.getBoundingClientRect(),
    scale = rootScale(scrollRoot);
  const x = (value: number) =>
    (value - scrollRoot.scrollLeft + scrollRoot.clientLeft) * scale.x + box.left;
  const y = (value: number) =>
    (value - scrollRoot.scrollTop + scrollRoot.clientTop) * scale.y + box.top;
  return { left: x(rect.left), top: y(rect.top), right: x(rect.right), bottom: y(rect.bottom) };
}

/** Body portals use fixed client coordinates; modal hosts use absolute content coordinates. */
export function contentRectToHostRect(
  rect: Rect,
  scrollRoot: HTMLElement,
  host: HTMLElement,
): Rect {
  const client = contentRectToClientRect(rect, scrollRoot);
  return host === host.ownerDocument.body || host === host.ownerDocument.documentElement
    ? client
    : clientRectToContentRect(client, host);
}

function rangeFragments(range: Range, root: HTMLElement): Rect[] {
  const common = range.commonAncestorContainer,
    nodes: Text[] = [];
  if (common.nodeType === Node.TEXT_NODE) nodes.push(common as Text);
  else {
    const walker = common.ownerDocument?.createTreeWalker(common, NodeFilter.SHOW_TEXT);
    let node = walker?.nextNode();
    while (node) {
      if (range.intersectsNode(node)) nodes.push(node as Text);
      node = walker?.nextNode();
    }
  }
  const fragments: Rect[] = [];
  for (const node of nodes) {
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : node.length;
    if (end <= start) continue;
    const part = node.ownerDocument.createRange();
    part.setStart(node, start);
    part.setEnd(node, end);
    for (const box of part.getClientRects()) {
      if (box.width > 0 && box.height > 0) fragments.push(clientRectToContentRect(box, root));
    }
  }
  fragments.sort((a, b) => a.top - b.top || a.left - b.left);
  const merged: Rect[] = [];
  for (const fragment of fragments) {
    const previous = merged.at(-1);
    if (
      previous &&
      Math.abs(previous.top - fragment.top) < 1 &&
      Math.abs(previous.bottom - fragment.bottom) < 1 &&
      fragment.left <= previous.right + 1
    ) {
      previous.right = Math.max(previous.right, fragment.right);
    } else merged.push({ ...fragment });
  }
  return merged;
}

function sameMeasurements(
  left: ReadonlyMap<string, TextAnchorMeasurement>,
  right: ReadonlyMap<string, TextAnchorMeasurement>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [id, next] of right) {
    const previous = left.get(id);
    if (!previous || previous.fragments.length !== next.fragments.length) return false;
    if (
      next.fragments.some((r, i) => {
        const p = previous.fragments[i];
        if (!p) return true;
        return r.left !== p.left || r.top !== p.top || r.right !== p.right || r.bottom !== p.bottom;
      })
    )
      return false;
  }
  return true;
}

function highlightApiAvailable(): boolean {
  return typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight === "function";
}

const subscribeHighlightApi = () => () => undefined;
const serverHighlightApi = () => false;

/** Live Range ownership is local to one mounted review, including duplicate quotes. */
export function useTextCommentAnchors({
  scrollRoot,
  contentRoot,
  hoveredId = null,
  activeId = null,
  enabled = true,
}: TextCommentAnchorsOptions): TextCommentAnchors {
  const instance = useId(),
    name = `comment-anchor-${instance.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const registry = useRef(new Map<string, Range>()),
    frame = useRef<number | null>(null);
  const [revision, setRevision] = useState(0);
  const [anchors, setAnchors] = useState<ReadonlyMap<string, TextAnchorMeasurement>>(new Map());
  const highlightSupported = useSyncExternalStore(
    subscribeHighlightApi,
    highlightApiAvailable,
    serverHighlightApi,
  );
  const measure = useCallback(() => {
    const next = new Map<string, TextAnchorMeasurement>();
    if (enabled && scrollRoot) {
      const prose = contentRoot ?? scrollRoot;
      for (const [id, range] of registry.current) {
        if (
          range.collapsed ||
          !range.startContainer.isConnected ||
          !range.endContainer.isConnected ||
          !prose.contains(range.startContainer) ||
          !prose.contains(range.endContainer)
        )
          continue;
        const fragments = rangeFragments(range, scrollRoot),
          last = fragments.at(-1);
        if (last)
          next.set(id, {
            id,
            fragments,
            last,
            top: Math.min(...fragments.map((r) => r.top)),
            bottom: Math.max(...fragments.map((r) => r.bottom)),
          });
      }
    }
    setAnchors((previous) => (sameMeasurements(previous, next) ? previous : next));
  }, [enabled, scrollRoot, contentRoot]);
  const invalidate = useCallback(() => {
    if (frame.current !== null) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      measure();
    });
  }, [measure]);
  const register = useCallback((id: string, range: Range) => {
    registry.current.set(id, range.cloneRange());
    setRevision((value) => value + 1);
  }, []);
  const remove = useCallback((id: string) => {
    if (registry.current.delete(id)) setRevision((value) => value + 1);
  }, []);
  const rangeOf = useCallback((id: string) => registry.current.get(id) ?? null, []);
  const clear = useCallback(() => {
    if (registry.current.size === 0) return;
    registry.current.clear();
    setRevision((value) => value + 1);
  }, []);
  useEffect(() => {
    invalidate();
    scrollRoot?.addEventListener("scroll", invalidate, { passive: true });
    window.addEventListener("scroll", invalidate, true);
    window.addEventListener("resize", invalidate);
    window.visualViewport?.addEventListener("resize", invalidate);
    window.visualViewport?.addEventListener("scroll", invalidate);
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(invalidate) : null;
    if (scrollRoot) observer?.observe(scrollRoot);
    if (contentRoot && contentRoot !== scrollRoot) observer?.observe(contentRoot);
    const mutations =
      typeof MutationObserver === "function" ? new MutationObserver(invalidate) : null;
    const prose = contentRoot ?? scrollRoot;
    if (prose) {
      mutations?.observe(prose, { childList: true, subtree: true, characterData: true });
      prose.addEventListener("load", invalidate, true);
    }
    document.fonts.addEventListener("loadingdone", invalidate);
    return () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = null;
      observer?.disconnect();
      mutations?.disconnect();
      scrollRoot?.removeEventListener("scroll", invalidate);
      window.removeEventListener("scroll", invalidate, true);
      window.removeEventListener("resize", invalidate);
      window.visualViewport?.removeEventListener("resize", invalidate);
      window.visualViewport?.removeEventListener("scroll", invalidate);
      prose?.removeEventListener("load", invalidate, true);
      document.fonts.removeEventListener("loadingdone", invalidate);
    };
  }, [measure, invalidate, scrollRoot, contentRoot, revision]);
  useEffect(() => {
    const supported = highlightApiAvailable();
    if (!supported) return;
    const names = [name, `${name}-hover`, `${name}-active`] as const;
    // Runtime injection keeps ::highlight() out of the build-time CSS parser.
    const style = document.createElement("style");
    style.dataset.commentHighlight = name;
    style.textContent = `
      ::highlight(${name}) { background-color:var(--tone-attention-soft);text-decoration:underline 2px var(--tone-attention);color:inherit }
      ::highlight(${name}-hover) { background-color:color-mix(in srgb,var(--tone-attention) 30%,transparent);color:inherit }
      ::highlight(${name}-active) { background-color:var(--content);color:inherit }
    `;
    document.head.append(style);
    if (enabled) {
      const entries = [...registry.current].filter(([id]) => anchors.has(id));
      const base = new Highlight(...entries.map(([, range]) => range));
      const hover = new Highlight(...entries.filter(([id]) => id === hoveredId).map(([, r]) => r));
      const active = new Highlight(...entries.filter(([id]) => id === activeId).map(([, r]) => r));
      hover.priority = 1;
      active.priority = 2;
      CSS.highlights.set(names[0], base);
      CSS.highlights.set(names[1], hover);
      CSS.highlights.set(names[2], active);
    }
    return () => {
      for (const key of names) CSS.highlights.delete(key);
      style.remove();
    };
  }, [name, hoveredId, activeId, enabled, anchors, revision]);
  const testPoint = useCallback(
    (point: Point) => {
      const candidates = [...anchors.values()],
        current = activeId ? anchors.get(activeId) : undefined;
      return hitTestFragments(
        current ? [current, ...candidates.filter((a) => a !== current)] : candidates,
        point,
      );
    },
    [anchors, activeId],
  );
  return {
    anchors,
    register,
    remove,
    rangeOf,
    clear,
    invalidate,
    hitTest: testPoint,
    highlightSupported,
  };
}
