"use client";

import { useLayoutEffect, useRef, type RefObject } from "react";
import { createPortal } from "react-dom";
import { autoUpdate } from "@floating-ui/dom";
import { FocusScope } from "@radix-ui/react-focus-scope";
import { CommentCard, type CommentCardProps } from "./comment-card";
import type { CommentEditorHandle } from "@/components/inline-comment";
import { useEscapeWithin } from "@/hooks/use-escape-within";
import { useOutsidePress } from "./use-outside-press";
import { unionPath } from "./anchor-geometry";
import {
  clientRectToContentRect,
  contentRectToClientRect,
  contentRectToHostRect,
} from "./use-text-comment-anchors";
import { commentRevealDelta, placeCommentBody } from "./popover-layout";
import { acquirePositionedRoot } from "./positioned-root";
import type { Rect, TextAnchorMeasurement } from "./types";

export interface AnchoredCommentPopoverProps {
  /** Null closes the popover. Measurements use the scroll root's content coordinates. */
  anchor: TextAnchorMeasurement | null;
  scrollRoot: HTMLElement | null;
  /** The prose container holds the union fill behind its native text. */
  contentRoot: HTMLElement | null;
  /**
   * Narrow sheets portal here: a positioned modal (absolute coordinates) or
   * document.body (fixed coordinates). Wide cards live in the scroll root's
   * content instead, so they scroll with their anchor natively.
   */
  host: HTMLElement | null;
  mode: "read" | "edit";
  /** Point anchors keep their own dot; only text selections paint a union silhouette. */
  anchorKind?: "selection" | "point";
  editorRef?: RefObject<CommentEditorHandle | null>;
  narrow: boolean;
  keyboardInset?: number;
  card: Omit<CommentCardProps, "autoFocus" | "onClose" | "editorRef">;
  onClose: () => void;
  /** Presses the host's own toggle handles (e.g. its highlight or dot), exempt from outside dismissal. */
  ignoreOutsidePress?: (event: PointerEvent) => boolean;
  returnFocus?: HTMLElement | null;
  /**
   * False when the scroll root is not a scroll container the popover may
   * move (a zoom/pan surface owns its own transform): the anchor is never
   * scrolled into view and a wide card flips above it when it does not fit
   * below.
   */
  scrollReveal?: boolean;
}

export function AnchoredCommentPopover(props: AnchoredCommentPopoverProps) {
  const { anchor, scrollRoot, contentRoot, host } = props;
  if (!anchor || !scrollRoot || !contentRoot || !host) return null;
  return (
    <OpenCommentPopover
      key={anchor.id}
      {...props}
      anchor={anchor}
      scrollRoot={scrollRoot}
      contentRoot={contentRoot}
      host={host}
    />
  );
}

interface OpenPopoverProps extends AnchoredCommentPopoverProps {
  anchor: TextAnchorMeasurement;
  scrollRoot: HTMLElement;
  contentRoot: HTMLElement;
  host: HTMLElement;
}

function OpenCommentPopover({
  anchor,
  scrollRoot,
  contentRoot,
  host,
  mode,
  anchorKind = "selection",
  editorRef: externalEditorRef,
  narrow,
  keyboardInset = 0,
  card,
  onClose,
  ignoreOutsidePress,
  scrollReveal = true,
  returnFocus,
}: OpenPopoverProps) {
  const popupRef = useRef<HTMLDivElement>(null);
  const shapeRef = useRef<SVGSVGElement>(null);
  const pathRef = useRef<SVGPathElement>(null);
  const ownEditorRef = useRef<CommentEditorHandle | null>(null);
  const editorRef = externalEditorRef ?? ownEditorRef;
  const latestAnchor = useRef(anchor);
  const reposition = useRef<(() => void) | null>(null);
  const target = narrow ? host : scrollRoot;
  useLayoutEffect(() => {
    latestAnchor.current = anchor;
    reposition.current?.();
  }, [anchor]);
  // Escape and an outside press both save through the editor before closing.
  const dismiss = () => {
    const editor = editorRef.current;
    if (editor) editor.close();
    else onClose();
  };
  useEscapeWithin(popupRef, dismiss);
  useOutsidePress(popupRef, dismiss, ignoreOutsidePress);

  useLayoutEffect(() => {
    const popup = popupRef.current;
    const shape = shapeRef.current;
    const path = pathRef.current;
    if (!popup || !shape || !path) return;
    const hadClass = contentRoot.classList.contains("comment-anchor-content");
    contentRoot.classList.add("comment-anchor-content");
    const releaseRoot = narrow ? null : acquirePositionedRoot(scrollRoot);
    const toViewport = (rect: Rect) => contentRectToClientRect(rect, scrollRoot);
    const toContent = (rect: Rect) => clientRectToContentRect(rect, scrollRoot);
    const update = (reveal = false) => {
      const measurement = latestAnchor.current;
      const vv = window.visualViewport;
      const viewport: Rect = {
        left: vv?.offsetLeft ?? 0,
        top: vv?.offsetTop ?? 0,
        right: (vv?.offsetLeft ?? 0) + (vv?.width ?? window.innerWidth),
        bottom: (vv?.offsetTop ?? 0) + (vv?.height ?? window.innerHeight),
      };
      const hostBounds = host === document.body ? viewport : host.getBoundingClientRect();
      const rootBounds = scrollRoot.getBoundingClientRect();
      const frame = narrow
        ? hostBounds
        : {
            left: Math.max(hostBounds.left, rootBounds.left),
            top: Math.max(hostBounds.top, rootBounds.top),
            right: Math.min(hostBounds.right, rootBounds.right),
            bottom: Math.min(hostBounds.bottom, rootBounds.bottom),
          };
      const bounds = {
        left: Math.max(viewport.left, frame.left) + 8,
        right: Math.min(viewport.right, frame.right) - 8,
        top: Math.max(viewport.top, frame.top) + 8,
        bottom: Math.min(viewport.bottom, frame.bottom) - (narrow && keyboardInset === 0 ? 64 : 8),
      };
      const localBounds = contentRectToHostRect(toContent(bounds), scrollRoot, target);
      popup.style.position = target === document.body ? "fixed" : "absolute";
      popup.style.maxWidth = `${String(Math.max(0, localBounds.right - localBounds.left))}px`;
      popup.style.maxHeight = `${String(Math.max(44, (localBounds.bottom - localBounds.top) * (narrow ? 0.6 : 0.75)))}px`;
      const measured = popup.getBoundingClientRect();
      const last = toViewport(measurement.last);
      const padding = toViewport({ left: 0, top: 0, right: 4, bottom: 3.5 });
      // Half a content pixel overlaps the padded fragment, avoiding fractional seams under scaling.
      const body = placeCommentBody(
        last,
        bounds,
        measured,
        narrow,
        { x: padding.right - padding.left, y: padding.bottom - padding.top },
        !scrollReveal,
      );
      const localBody = contentRectToHostRect(toContent(body), scrollRoot, target);
      popup.style.left = `${String(localBody.left)}px`;
      popup.style.top = `${String(localBody.top)}px`;
      popup.style.visibility = "visible";
      // The silhouette is portaled into `contentRoot`, so it is drawn in that
      // element's own CSS pixels. Converting from client coordinates through
      // `contentRoot` divides out any transform on it (a zoomed diagram), where
      // scroll-root units would be scaled a second time.
      const local = (client: Rect) => clientRectToContentRect(client, contentRoot);
      const shapeBody = narrow ? null : local(body);
      const localBottom = local(
        toViewport({ ...measurement.last, top: measurement.bottom, bottom: measurement.bottom }),
      ).bottom;
      path.setAttribute(
        "d",
        unionPath(
          measurement.fragments.map((fragment) => local(toViewport(fragment))),
          shapeBody,
          { pad: 4, radius: 8 },
        ),
      );
      const visible = {
        left: Math.max(bounds.left, rootBounds.left) + 8,
        right: Math.min(bounds.right, rootBounds.right) - 8,
        top: Math.max(bounds.top, rootBounds.top) + 8,
        bottom: Math.min(
          narrow ? body.top - 12 : bounds.bottom - measured.height - 8,
          rootBounds.bottom - 8,
        ),
      };
      shape.style.width = `${String(contentRoot.clientWidth)}px`;
      // Extend scrollable overflow so a final-line anchor can clear the sheet.
      const reserve = Math.max(
        0,
        scrollRoot.clientHeight - (toContent(visible).bottom - scrollRoot.scrollTop),
      );
      shape.style.height = `${String(
        Math.max(
          contentRoot.clientHeight,
          (shapeBody?.bottom ?? localBottom) + 8,
          localBottom + reserve + 8,
        ),
      )}px`;
      if (reveal && scrollReveal) {
        const delta = commentRevealDelta(last, visible);
        const localVisible = toContent(visible);
        const localMoved = toContent({
          ...visible,
          left: visible.left + delta.x,
          top: visible.top + delta.y,
        });
        scrollRoot.scrollLeft += localMoved.left - localVisible.left;
        scrollRoot.scrollTop += localMoved.top - localVisible.top;
      }
    };
    const virtualAnchor = {
      contextElement: scrollRoot,
      getBoundingClientRect: () => {
        const rect = toViewport(latestAnchor.current.last);
        return new DOMRect(rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top);
      },
    };
    // Event-driven only: a per-frame rect poll forces a style/layout flush
    // every frame. A wide card sits in the scroll content in content
    // coordinates, so scrolling never moves it relative to its anchor and needs
    // no update. The narrow sheet is fixed to the viewport and its silhouette
    // follows scrolling; floating-ui's ancestor scroll list starts above the
    // context element, so the scroll root itself is listened to here.
    const cleanup = autoUpdate(
      virtualAnchor,
      popup,
      () => {
        update();
      },
      { ancestorScroll: narrow },
    );
    const onScroll = () => {
      update();
    };
    if (narrow) scrollRoot.addEventListener("scroll", onScroll, { passive: true });
    // The narrow sheet is portaled outside the scroll root: wheel it doesn't
    // consume itself scrolls the content it is attached to. A wide card's
    // wheel chains to the scroll root natively.
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || wheelConsumedWithin(event, popup)) return;
      const unit =
        event.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? 16
          : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? scrollRoot.clientHeight
            : 1;
      event.preventDefault();
      scrollRoot.scrollBy({ left: event.deltaX * unit, top: event.deltaY * unit });
    };
    if (narrow) popup.addEventListener("wheel", onWheel, { passive: false });
    reposition.current = () => {
      update();
    };
    const reveal = () => {
      update(true);
    };
    let width = popup.offsetWidth;
    let height = popup.offsetHeight;
    const resize = new ResizeObserver(() => {
      if (width === popup.offsetWidth && height === popup.offsetHeight) return;
      width = popup.offsetWidth;
      height = popup.offsetHeight;
      reveal();
    });
    resize.observe(popup);
    window.addEventListener("resize", reveal);
    window.visualViewport?.addEventListener("resize", reveal);
    window.visualViewport?.addEventListener("scroll", reveal);
    reveal();
    return () => {
      cleanup();
      scrollRoot.removeEventListener("scroll", onScroll);
      popup.removeEventListener("wheel", onWheel);
      reposition.current = null;
      resize.disconnect();
      window.removeEventListener("resize", reveal);
      window.visualViewport?.removeEventListener("resize", reveal);
      window.visualViewport?.removeEventListener("scroll", reveal);
      if (!hadClass) contentRoot.classList.remove("comment-anchor-content");
      releaseRoot?.();
    };
  }, [anchor.id, scrollRoot, contentRoot, host, target, narrow, keyboardInset, scrollReveal]);

  useLayoutEffect(() => {
    const popup = popupRef.current;
    if (!popup) return;
    const previous = returnFocus ?? document.activeElement;
    // Position before focusing: hidden fields cannot accept autofocus.
    // Read navigation focuses the surface, never the typing field.
    const target =
      mode === "edit"
        ? (popup.querySelector<HTMLElement>('textarea, [contenteditable="true"]') ?? popup)
        : popup;
    target.focus({ preventScroll: true });
    return () => {
      const active = document.activeElement;
      if (
        previous instanceof HTMLElement &&
        previous.isConnected &&
        (active === document.body || active === null || popup.contains(active))
      ) {
        previous.focus({ preventScroll: true });
      }
    };
  }, [anchor.id, mode, returnFocus]);

  return (
    <>
      {createPortal(
        <svg
          ref={shapeRef}
          className="comment-union-layer"
          style={anchorKind === "point" ? { visibility: "hidden" } : undefined}
          aria-hidden
        >
          <path ref={pathRef} className="comment-union-shape" />
        </svg>,
        contentRoot,
      )}
      {createPortal(
        <FocusScope
          asChild
          trapped={false}
          onMountAutoFocus={(event) => {
            event.preventDefault();
          }}
          onUnmountAutoFocus={(event) => {
            event.preventDefault();
          }}
        >
          <div
            ref={popupRef}
            role="dialog"
            aria-label="Comment"
            tabIndex={-1}
            data-testid="anchored-comment-popover"
            data-mode={mode}
            data-anchor-kind={anchorKind}
            data-narrow={narrow}
            className="comment-anchored-popover"
            style={{ left: 0, top: 0, visibility: "hidden" }}
          >
            <CommentCard
              {...card}
              autoFocus={mode === "edit"}
              editorRef={editorRef}
              onClose={onClose}
            />
          </div>
        </FocusScope>,
        target,
      )}
    </>
  );
}

/** True when an element between the wheel target and the popup can still scroll that way. */
function wheelConsumedWithin(event: WheelEvent, popup: HTMLElement): boolean {
  let node = event.target instanceof Element ? event.target : null;
  while (node && node !== popup) {
    if (node instanceof HTMLElement) {
      const style = getComputedStyle(node);
      const canY = /(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight;
      const canX = /(auto|scroll)/.test(style.overflowX) && node.scrollWidth > node.clientWidth;
      if (
        (canY &&
          ((event.deltaY < 0 && node.scrollTop > 0) ||
            (event.deltaY > 0 && node.scrollTop + node.clientHeight < node.scrollHeight - 1))) ||
        (canX &&
          ((event.deltaX < 0 && node.scrollLeft > 0) ||
            (event.deltaX > 0 && node.scrollLeft + node.clientWidth < node.scrollWidth - 1)))
      )
        return true;
    }
    node = node.parentElement;
  }
  return false;
}
