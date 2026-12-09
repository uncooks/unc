"use client";

import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type Ref,
} from "react";
import { createPortal } from "react-dom";
import { AnchorRail, RAIL_GUTTER_INSET } from "@/components/comments/anchor-rail";
import { AnchoredCommentPopover } from "@/components/comments/anchored-comment-popover";
import { useEscapeWithin } from "@/hooks/use-escape-within";
import { CommentCard } from "@/components/comments/comment-card";
import { useOutsidePress } from "@/components/comments/use-outside-press";
import { Button } from "@/components/ui/button";
import {
  clientRectToContentRect,
  useTextCommentAnchors,
} from "@/components/comments/use-text-comment-anchors";
import {
  CommentProseProvider,
  useCommentUploadGate,
  CommentUploadsProvider,
  type CommentEditorHandle,
  type CommentUploadGate,
} from "@/components/inline-comment";
import { MarkdownView } from "@/components/markdown-view";
import { acquirePositionedRoot } from "@/components/comments/positioned-root";
import { useKeyboardInset } from "@/hooks/use-keyboard-inset";
import { useIsNarrow } from "@/hooks/use-mobile";
import { selectionSourceLines, type SourceLines } from "@/lib/comment-source-line";
import { cn } from "@/lib/utils";
import type { PlanComment } from "@/lib/plan-comments";

export type { PlanComment } from "@/lib/plan-comments";

export interface PlanReviewHandle {
  reveal: (id: string) => void;
  close: () => void;
}

/** Read-only prose with instance-owned live Ranges; repeated quotes keep distinct anchors. */
export function PlanReview({
  content,
  projectId,
  taskId,
  repoUrl,
  defaultBranch,
  comments,
  onAddComment,
  onEditComment,
  onRemoveComment,
  onUploaded,
  holdText,
  attachesDocuments,
  className,
  ref,
  uploadGate,
  selectionLines,
  returnFocus,
  pending = false,
}: {
  content: string;
  projectId: string;
  taskId?: string;
  repoUrl?: string | null;
  defaultBranch?: string | null;
  comments: PlanComment[];
  onAddComment?: (comment: PlanComment) => void;
  onEditComment?: (id: string, body: string) => void;
  onRemoveComment?: (id: string) => void;
  onUploaded?: (ids: string[]) => void;
  holdText?: (read: () => string) => () => void;
  attachesDocuments?: boolean;
  className?: string;
  ref?: Ref<PlanReviewHandle>;
  uploadGate?: CommentUploadGate;
  /** Source lines of a committed selection; defaults to locating it in `content`'s Markdown blocks. */
  selectionLines?: (range: Range, quote: string) => SourceLines | null;
  /** The host's review root: focus returns there when a comment closes. */
  returnFocus?: HTMLElement | null;
  /** The host's batch is sending: cards are read-only and Save waits. */
  pending?: boolean;
}) {
  const [contentRoot, setContentRoot] = useState<HTMLDivElement | null>(null);
  const [scrollRoot, setScrollRoot] = useState<HTMLElement | null>(null);
  const [active, setActive] = useState<{
    id: string;
    mode: "read" | "edit";
    anchored: boolean;
  } | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const localGate = useCommentUploadGate();
  const gate = uploadGate ?? localGate;
  const narrow = useIsNarrow();
  const keyboardInset = useKeyboardInset();
  const liveText = useRef("");
  const { anchors, register, remove, hitTest } = useTextCommentAnchors({
    scrollRoot,
    contentRoot,
    activeId: active?.id,
    hoveredId,
    enabled: !!onAddComment,
  });
  const registered = useRef(new Set<string>());
  useEffect(() => {
    const ids = new Set(comments.map((comment) => comment.id));
    for (const id of registered.current) {
      if (!ids.has(id)) {
        remove(id);
        registered.current.delete(id);
      }
    }
  }, [comments, remove]);
  useEffect(() => holdText?.(() => liveText.current), [holdText]);
  const mountContent = useCallback((node: HTMLDivElement | null) => {
    setContentRoot(node);
    setScrollRoot(
      node?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]') ??
        node?.parentElement ??
        null,
    );
  }, []);
  const navigatorCard = useRef<HTMLDivElement | null>(null);
  const navigatorEditor = useRef<CommentEditorHandle | null>(null);
  const focusNavigatorDialog = useCallback((node: HTMLDivElement | null) => {
    navigatorCard.current = node;
    node?.focus({ preventScroll: true });
  }, []);
  const close = useCallback(() => {
    liveText.current = "";
    setActive(null);
    if (!returnFocus) return;
    // The card is gone by the next frame. Focus that fell to the page, or to a
    // container around the root (a drawer's focus trap takes it when the
    // focused card unmounts), goes back to the root so the next Cmd/Ctrl+Enter
    // reaches it. Focus a press moved elsewhere stays there.
    requestAnimationFrame(() => {
      const focused = document.activeElement;
      if (!returnFocus.isConnected) return;
      if (focused && focused !== document.body && !focused.contains(returnFocus)) return;
      returnFocus.focus({ preventScroll: true });
    });
  }, [returnFocus]);
  const reveal = useCallback(
    (id: string) => {
      if (gate.holdSwitch()) return;
      const anchor = anchors.get(id);
      if (anchor && scrollRoot) {
        scrollRoot.scrollTo({
          top: Math.max(0, anchor.top - scrollRoot.clientHeight / 3),
          behavior: "instant",
        });
      }
      setActive({ id, mode: "read", anchored: registered.current.has(id) });
    },
    [anchors, scrollRoot, gate],
  );
  useImperativeHandle(ref, () => ({ reveal, close }), [reveal, close]);
  const activeComment = comments.find((comment) => comment.id === active?.id);
  useEffect(() => {
    if (!activeComment) liveText.current = "";
  }, [activeComment]);
  const [chip, setChip] = useState<{
    left: number;
    top: number;
    height: number;
    above: boolean;
  } | null>(null);
  const chipRange = useRef<Range | null>(null);
  const host =
    // A drawer, or a modal that opts in, hosts the narrow sheet so its focus
    // trap keeps the card inside.
    contentRoot?.closest<HTMLElement>('[data-slot="drawer-content"], [data-comment-host]') ??
    contentRoot?.ownerDocument.body ??
    null;
  useEffect(() => (scrollRoot ? acquirePositionedRoot(scrollRoot) : undefined), [scrollRoot]);
  /** The current selection when it lies within this instance's prose. */
  const proseSelection = useCallback((): { range: Range; quote: string } | null => {
    if (!contentRoot) return null;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
    const range = selection.getRangeAt(0);
    if (!contentRoot.contains(range.startContainer) || !contentRoot.contains(range.endContainer))
      return null;
    const quote = selection.toString().trim();
    if (!quote || range.getBoundingClientRect().height === 0) return null;
    return { range, quote };
  }, [contentRoot]);
  const commitSelection = useCallback(
    (picked: { range: Range; quote: string } | null) => {
      if (!picked || !onAddComment || gate.holdSwitch()) return;
      const { range, quote } = picked;
      const id = crypto.randomUUID();
      register(id, range);
      registered.current.add(id);
      const source = selectionLines
        ? selectionLines(range, quote)
        : selectionSourceLines(range, quote, content);
      onAddComment({ id, quote, body: "", ...source });
      window.getSelection()?.removeAllRanges();
      chipRange.current = null;
      setChip(null);
      setActive({ id, mode: "edit", anchored: true });
    },
    [content, onAddComment, register, gate, selectionLines],
  );
  /**
   * Selecting never creates a comment by itself: copy and browser find-in-page
   * (which moves the document selection per typed letter) must leave the
   * prose alone. The native selection stays adjustable and a chip beside it
   * commits on press.
   *
   * The chip lives in the scroll content, so it scrolls with its selection
   * natively. It is sticky within a track spanning the selection plus one chip
   * above and below: it sits below the selection (above it when the visible
   * space below runs out), rides the visible edge while any of the track is in
   * view, and leaves with the selection once scrolled past it.
   */
  const placeChip = useCallback(() => {
    const range = chipRange.current;
    const rects = range ? Array.from(range.getClientRects()) : [];
    const first = rects[0];
    const last = rects.at(-1);
    if (!first || !last || !scrollRoot) {
      setChip(null);
      return;
    }
    const bounds = visibleChipBounds(contentRoot ?? scrollRoot);
    const toContent = (rect: { left: number; top: number; right: number; bottom: number }) =>
      clientRectToContentRect(rect, scrollRoot);
    const visible = toContent(bounds);
    const top = toContent(first).top - CHIP_GAP - CHIP_HEIGHT;
    const bottom = toContent(last).bottom + CHIP_GAP + CHIP_HEIGHT;
    setChip({
      left: clamp(toContent(last).left, visible.left, visible.right - CHIP_WIDTH),
      top,
      height: bottom - top,
      above: bottom > visible.bottom,
    });
  }, [scrollRoot, contentRoot]);
  /** Commits the live selection, or the chip's clone once the press collapsed it. */
  const commitChip = useCallback(() => {
    const picked = proseSelection();
    const range = picked?.range ?? chipRange.current;
    if (!range) return;
    commitSelection({ range, quote: picked?.quote ?? range.toString().trim() });
  }, [proseSelection, commitSelection]);
  useEffect(() => {
    if (!onAddComment || !contentRoot) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A held mouse is still choosing: the chip appears on release.
    let held = false;
    let touch = false;
    const syncChip = () => {
      const picked = proseSelection();
      chipRange.current = picked ? picked.range.cloneRange() : null;
      placeChip();
    };
    const selectionChanged = () => {
      clearTimeout(timer);
      if (held) return;
      if (touch) {
        syncChip();
        return;
      }
      timer = setTimeout(syncChip, 200);
    };
    const pointerDown = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest("[data-plan-selection-chip]"))
        return;
      touch = event.pointerType === "touch";
      held = !touch && event.button === 0;
      if (held) {
        clearTimeout(timer);
        chipRange.current = null;
        setChip(null);
      }
    };
    const pointerUp = () => {
      if (!held) return;
      held = false;
      clearTimeout(timer);
      // After the browser finalizes the selection for this release.
      timer = setTimeout(syncChip, 0);
    };
    const resized = () => {
      if (chipRange.current) placeChip();
    };
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(resized) : null;
    observer?.observe(contentRoot);
    if (scrollRoot) observer?.observe(scrollRoot);
    window.visualViewport?.addEventListener("resize", resized);
    document.addEventListener("selectionchange", selectionChanged);
    document.addEventListener("pointerdown", pointerDown, true);
    document.addEventListener("pointerup", pointerUp, true);
    document.addEventListener("pointercancel", pointerUp, true);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("selectionchange", selectionChanged);
      document.removeEventListener("pointerdown", pointerDown, true);
      document.removeEventListener("pointerup", pointerUp, true);
      document.removeEventListener("pointercancel", pointerUp, true);
      observer?.disconnect();
      window.visualViewport?.removeEventListener("resize", resized);
    };
  }, [contentRoot, scrollRoot, onAddComment, proseSelection, placeChip]);
  const hitAt = useCallback(
    (clientX: number, clientY: number) => {
      if (!scrollRoot) return null;
      const point = clientRectToContentRect(
        { left: clientX, right: clientX, top: clientY, bottom: clientY },
        scrollRoot,
      );
      return hitTest({ x: point.left, y: point.top });
    },
    [scrollRoot, hitTest],
  );
  // The centred card dismisses like the anchored popover: Escape and an
  // outside press save through its editor, and Escape stops at the card
  // rather than closing the drawer under it.
  const dismissNavigatorCard =
    active && !active.anchored
      ? () => {
          const editor = navigatorEditor.current;
          if (editor) editor.close();
          else close();
        }
      : undefined;
  // An outside press keeps the editor mounted while its upload is pending.
  useOutsidePress(navigatorCard, dismissNavigatorCard, () => gate.holdSwitch());
  useEscapeWithin(navigatorCard, dismissNavigatorCard);
  const prose = useMemo(
    () => ({ projectId, taskId, repoUrl, defaultBranch, onUploaded, attachesDocuments }),
    [projectId, taskId, repoUrl, defaultBranch, onUploaded, attachesDocuments],
  );
  const card = {
    body: activeComment?.body ?? "",
    // Any upload on the surface, the general note's included, holds Save, and
    // so does the host's batch while it sends.
    uploading: gate.uploading,
    pending,
    onSave: (body: string) => {
      if (activeComment) onEditComment?.(activeComment.id, body);
    },
    onRemove: () => {
      if (activeComment) onRemoveComment?.(activeComment.id);
      close();
    },
    onDraftChange: (body: string) => {
      liveText.current = body;
      if (activeComment) onEditComment?.(activeComment.id, body);
    },
  };
  const railHost = scrollRoot?.parentElement;
  return (
    <CommentUploadsProvider value={gate.report}>
      <CommentProseProvider value={prose}>
        <div
          ref={mountContent}
          data-testid="plan-comment-content"
          onPointerMove={(event) => {
            if (!onAddComment) return;
            setHoveredId(hitAt(event.clientX, event.clientY));
          }}
          onPointerLeave={() => {
            setHoveredId(null);
          }}
          onClickCapture={(event) => {
            if (!onAddComment || window.getSelection()?.toString().trim()) return;
            const id = hitAt(event.clientX, event.clientY);
            if (!id) return;
            event.preventDefault();
            event.stopPropagation();
            if (gate.holdSwitch()) return;
            if (active?.id === id) close();
            else setActive({ id, mode: "read", anchored: registered.current.has(id) });
          }}
        >
          <MarkdownView
            projectId={projectId}
            taskId={taskId}
            repoUrl={repoUrl}
            defaultBranch={defaultBranch}
            className={cn("text-sm text-t1", hoveredId && "cursor-pointer", className)}
            value={content}
          />
        </div>
        {railHost &&
          createPortal(
            <AnchorRail
              anchors={[...comments]
                .sort((a, b) => (a.line ?? Infinity) - (b.line ?? Infinity))
                .flatMap((comment, index) => {
                  const anchor = anchors.get(comment.id);
                  return anchor ? [{ ...anchor, face: String(index + 1) }] : [];
                })}
              scrollRoot={scrollRoot}
              lane="left"
              label="Plan comments"
              activeId={active?.id}
              onActivate={reveal}
              style={{ left: RAIL_GUTTER_INSET }}
            />,
            railHost,
          )}
        {activeComment && active && (
          <AnchoredCommentPopover
            anchor={anchors.get(active.id) ?? null}
            scrollRoot={scrollRoot}
            contentRoot={contentRoot}
            host={host}
            mode={active.mode}
            narrow={narrow}
            keyboardInset={keyboardInset}
            card={card}
            onClose={close}
            returnFocus={returnFocus}
            ignoreOutsidePress={(event) =>
              hitAt(event.clientX, event.clientY) !== null || gate.holdSwitch()
            }
          />
        )}
        {activeComment &&
          active &&
          !active.anchored &&
          host &&
          createPortal(
            <div
              key={activeComment.id}
              role="dialog"
              aria-label="Comment"
              tabIndex={-1}
              ref={focusNavigatorDialog}
              className="fixed left-1/2 top-1/2 z-50 w-80 -translate-x-1/2 -translate-y-1/2"
            >
              <CommentCard
                key={activeComment.id}
                {...card}
                editorRef={navigatorEditor}
                onClose={close}
              />
            </div>,
            host,
          )}
        {chip &&
          scrollRoot &&
          createPortal(
            <div
              className={cn(
                "pointer-events-none absolute z-40 flex flex-col",
                chip.above ? "justify-start" : "justify-end",
              )}
              data-plan-selection-track=""
              style={{ left: chip.left, top: chip.top, height: chip.height, width: CHIP_WIDTH }}
            >
              <Button
                type="button"
                size="sm"
                data-testid="plan-selection-comment"
                className="pointer-events-auto sticky top-2 bottom-2 w-fit shadow-md"
                data-plan-selection-chip=""
                onPointerDown={(event) => {
                  // Commit before the press can collapse the selection.
                  event.preventDefault();
                  commitChip();
                }}
                onClick={commitChip}
              >
                Comment
              </Button>
            </div>,
            scrollRoot,
          )}
      </CommentProseProvider>
    </CommentUploadsProvider>
  );
}

/** The chip's box, with room for its "Comment" label at button size sm. */
const CHIP_WIDTH = 96;
const CHIP_HEIGHT = 32;
const CHIP_GAP = 8;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, Math.max(min, max)));
}

/**
 * The part of `element` left visible by its clipping ancestors and the visual
 * viewport, inset by the chip gap.
 */
function visibleChipBounds(element: HTMLElement) {
  const vv = window.visualViewport;
  const viewLeft = vv?.offsetLeft ?? 0;
  const viewTop = vv?.offsetTop ?? 0;
  let left = viewLeft;
  let top = viewTop;
  let right = viewLeft + (vv?.width ?? window.innerWidth);
  let bottom = viewTop + (vv?.height ?? window.innerHeight);
  for (let node = element.parentElement; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.overflowX === "visible" && style.overflowY === "visible") continue;
    const box = node.getBoundingClientRect();
    left = Math.max(left, box.left);
    top = Math.max(top, box.top);
    right = Math.min(right, box.right);
    bottom = Math.min(bottom, box.bottom);
  }
  return {
    left: left + CHIP_GAP,
    right: right - CHIP_GAP,
    top: top + CHIP_GAP,
    bottom: bottom - CHIP_GAP,
  };
}
