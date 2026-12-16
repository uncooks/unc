"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, Copy, Maximize2, Shrink, Workflow } from "lucide-react";
import { Button } from "@/components/ui/button";
import { drawnDiagramSvg, useCopyDiagramSource } from "@/components/diagram-controls";
import { useRetainTranscriptRow } from "@/contexts/transcript-row-state";
import { usePageScopedStack } from "@/hooks/use-page-scoped-stack";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ZoomPan } from "@/components/zoom-pan";
import { viewerDialogClass } from "@/components/viewer-dialog-size";
import {
  useDiagramCommentHost,
  type DiagramCommentHost,
} from "@/components/diagram-comment-context";
import { AnchoredCommentPopover } from "@/components/comments/anchored-comment-popover";
import {
  clientRectToContentRect,
  useTextCommentAnchors,
} from "@/components/comments/use-text-comment-anchors";
import { useSelectionCommentChip } from "@/components/comments/use-selection-comment-chip";
import { useIsNarrow } from "@/hooks/use-mobile";
import { useKeyboardInset } from "@/hooks/use-keyboard-inset";
import { cn } from "@/lib/utils";

/**
 * An expanded diagram: the image preview's dialog (size, maximize, zoom and
 * pan) around a structural clone of the drawn SVG.
 *
 * Inside a commentable `PlanReview` the clone takes comments the way the
 * inline diagram does — select label text, press Comment. The clone anchors
 * nothing of its own: a selection is mapped onto the same nodes of the inline
 * SVG and added through the host, so the comment lands in the host's list
 * with its source line and inline highlight. The host's comments on this
 * diagram are mapped back the other way and highlighted here.
 *
 * The SVG is the one drawn when the dialog opened. A re-render of the block
 * (a streamed reply replaces the prose under it) detaches that SVG but does
 * not reach the dialog, which keeps showing it. A transcript row keeps itself
 * mounted while the dialog is open, so scrolling cannot unmount it either.
 */
export function DiagramDialog({
  open,
  onOpenChange,
  svg,
  source,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The inline diagram's drawn SVG. */
  svg: SVGSVGElement | null;
  source: string;
}) {
  const host = useDiagramCommentHost();
  const [maximized, setMaximized] = useState(false);
  useRetainTranscriptRow(open);
  const changeOpen = (next: boolean) => {
    // An upload in a comment card has not saved its draft yet.
    if (!next && host?.holdSwitch()) return;
    if (!next) setMaximized(false);
    onOpenChange(next);
  };
  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent
        data-comment-host
        data-testid="diagram-dialog"
        className={cn("flex flex-col gap-3", viewerDialogClass(maximized))}
      >
        {/* Grouped with the built-in close button in the top-right corner. */}
        <div className="absolute top-2 right-10 flex items-center gap-1">
          <CopySourceButton source={source} />
          {/* Hidden on mobile, where the dialog already fills the screen. */}
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="hidden sm:inline-flex"
            onClick={() => {
              setMaximized((m) => !m);
            }}
            title={maximized ? "Restore" : "Maximize"}
            aria-label={maximized ? "Restore" : "Maximize"}
          >
            {maximized ? <Shrink /> : <Maximize2 />}
          </Button>
        </div>
        <DialogHeader>
          <DialogTitle className="flex min-w-0 items-center gap-2 pr-20 sm:pr-28">
            <Workflow className="size-4 shrink-0" />
            <span className="truncate">Diagram</span>
          </DialogTitle>
        </DialogHeader>
        {svg ? <DiagramViewer svg={svg} host={host} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function CopySourceButton({ source }: { source: string }) {
  const { copied, copy } = useCopyDiagramSource(source);
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      title="Copy diagram source"
      aria-label="Copy diagram source"
      onClick={copy}
    >
      {copied ? <Check /> : <Copy />}
    </Button>
  );
}

type ExpandDiagram = (el: HTMLElement, source: string) => void;

/**
 * A diagram surface's expanded view: `expand` opens the dialog on a block's
 * drawn SVG, and `dialog` renders it. The surface renders `dialog` outside the
 * blocks it re-renders, so the dialog outlives them.
 *
 * A `transient` surface is itself replaced: a streaming reply's preview row
 * gives way to the final message's row. Its diagrams expand into the app's
 * shared dialog (`DiagramDialogProvider`), which outlives the row.
 */
export function useExpandedDiagram(transient = false): {
  expand: ExpandDiagram;
  dialog: ReactNode;
} {
  const shared = useContext(SharedDiagramDialog);
  const { expand, dialog } = useDiagramDialogState();
  return transient && shared ? { expand: shared, dialog: null } : { expand, dialog };
}

const SharedDiagramDialog = createContext<ExpandDiagram | null>(null);

/**
 * The app's shared diagram dialog, for surfaces that do not outlive the
 * dialog (see `useExpandedDiagram`). View-only: no comment host reaches it.
 * `children` arrives as a stable element, so opening re-renders only this.
 *
 * It belongs to the page it opened on, like the layout's other overlays: a
 * navigation closes it, a row replaced on the same page does not.
 */
export function DiagramDialogProvider({ children }: { children: ReactNode }) {
  const { expand, reset, dialog } = useDiagramDialogState();
  usePageScopedStack(reset);
  return (
    <SharedDiagramDialog.Provider value={expand}>
      {children}
      {dialog}
    </SharedDiagramDialog.Provider>
  );
}

function useDiagramDialogState(): {
  expand: ExpandDiagram;
  /** Unmounts the dialog: the next expand starts at default size and zoom. */
  reset: () => void;
  dialog: ReactNode;
} {
  const [open, setOpen] = useState(false);
  // Kept after close, so the dialog animates out with its content.
  const [target, setTarget] = useState<{ svg: SVGSVGElement; source: string } | null>(null);
  const expand = useCallback((el: HTMLElement, source: string) => {
    const svg = drawnDiagramSvg(el);
    if (!svg) return;
    setTarget({ svg, source });
    setOpen(true);
  }, []);
  const reset = useCallback(() => {
    setOpen(false);
    setTarget(null);
  }, []);
  // Nothing until the first expand: a transcript holds many diagram surfaces.
  const dialog = target ? (
    <DiagramDialog open={open} onOpenChange={setOpen} svg={target.svg} source={target.source} />
  ) : null;
  return { expand, reset, dialog };
}

/** The chip's box, with room for its "Comment" label at button size sm. */
const CHIP_WIDTH = 96;
const CHIP_HEIGHT = 32;
const CHIP_GAP = 8;

function DiagramViewer({ svg, host }: { svg: SVGSVGElement; host: DiagramCommentHost | null }) {
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const [frame, setFrame] = useState<HTMLDivElement | null>(null);
  const [clone, setClone] = useState<SVGSVGElement | null>(null);
  const [active, setActive] = useState<{ id: string; mode: "read" | "edit" } | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [chip, setChip] = useState<{ left: number; top: number } | null>(null);
  const narrow = useIsNarrow();
  const keyboardInset = useKeyboardInset();
  const commentable = host !== null;

  // A structural copy, so a node path in one SVG names the same node in the
  // other. Label text is marked for `ZoomPan` to leave alone: a press there
  // selects instead of panning.
  const mountFrame = useCallback(
    (node: HTMLDivElement | null) => {
      setFrame(node);
      if (!node) {
        setClone(null);
        return;
      }
      const copy = svg.cloneNode(true) as SVGSVGElement;
      for (const label of copy.querySelectorAll("text, foreignObject"))
        label.setAttribute("data-zoom-pan-ignore", "");
      node.replaceChildren(copy);
      setClone(copy);
    },
    [svg],
  );

  const { anchors, register, remove, invalidate, hitTest } = useTextCommentAnchors({
    scrollRoot: root,
    contentRoot: frame,
    hoveredId,
    activeId: active?.id,
    enabled: commentable,
  });

  // The host's comments on this diagram, highlighted on the clone.
  const comments = host?.comments;
  const rangeOf = host?.rangeOf;
  const synced = useRef(new Set<string>());
  useEffect(() => {
    if (!comments || !rangeOf || !clone) return;
    const seen = new Set<string>();
    for (const comment of comments) {
      const inline = rangeOf(comment.id);
      if (!inline || !svg.contains(inline.startContainer) || !svg.contains(inline.endContainer))
        continue;
      const mapped = mapRange(inline, svg, clone);
      if (!mapped) continue;
      register(comment.id, mapped);
      seen.add(comment.id);
    }
    for (const id of synced.current) if (!seen.has(id)) remove(id);
    synced.current = seen;
  }, [comments, rangeOf, clone, svg, register, remove]);

  const placeChip = useCallback(
    (range: Range | null) => {
      const last = range ? Array.from(range.getClientRects()).at(-1) : undefined;
      if (!last || !root) {
        setChip(null);
        return;
      }
      const box = clientRectToContentRect(last, root);
      const below = box.bottom + CHIP_GAP;
      const top =
        below + CHIP_HEIGHT <= root.clientHeight - CHIP_GAP
          ? below
          : Math.max(CHIP_GAP, box.top - CHIP_GAP - CHIP_HEIGHT);
      setChip({
        left: clamp(box.left, CHIP_GAP, root.clientWidth - CHIP_WIDTH - CHIP_GAP),
        top,
      });
    },
    [root],
  );
  const { commitChip, reposition } = useSelectionCommentChip({
    enabled: commentable,
    contentRoot: frame,
    observe: root,
    place: placeChip,
    commit: ({ range, quote }) => {
      if (!host || !clone) return false;
      const inline = mapRange(range, clone, svg);
      if (!inline) return false;
      const id = host.add(inline, quote);
      if (id === null) return false;
      register(id, range);
      setActive({ id, mode: "edit" });
      return true;
    },
  });

  // Highlights and the chip follow the zoom: once on each change, and again
  // when the eased transform settles.
  const followTransform = useCallback(() => {
    invalidate();
    reposition();
  }, [invalidate, reposition]);
  useEffect(() => {
    if (!root) return;
    root.addEventListener("transitionend", followTransform);
    return () => {
      root.removeEventListener("transitionend", followTransform);
    };
  }, [root, followTransform]);

  const hitAt = useCallback(
    (clientX: number, clientY: number) => {
      if (!root) return null;
      const point = clientRectToContentRect(
        { left: clientX, right: clientX, top: clientY, bottom: clientY },
        root,
      );
      return hitTest({ x: point.left, y: point.top });
    },
    [root, hitTest],
  );

  const activeComment = host?.comments.find((comment) => comment.id === active?.id);
  const release = host?.release;
  const closeCard = useCallback(() => {
    setActive(null);
    release?.();
  }, [release]);
  const activeRef = useRef(active);
  useEffect(() => {
    activeRef.current = active;
  });

  // Native listeners on the frame: only presses on this clone's own nodes
  // reach them, never a React-portal bubble from elsewhere.
  useEffect(() => {
    if (!host || !frame) return;
    const move = (event: PointerEvent) => {
      setHoveredId(hitAt(event.clientX, event.clientY));
    };
    const leave = () => {
      setHoveredId(null);
    };
    const click = (event: MouseEvent) => {
      if (window.getSelection()?.toString().trim()) return;
      const id = hitAt(event.clientX, event.clientY);
      if (!id) return;
      event.preventDefault();
      event.stopPropagation();
      // Opening another card unmounts this one, and an upload in it has not
      // saved its draft yet.
      if (host.holdSwitch()) return;
      if (activeRef.current?.id === id) closeCard();
      else setActive({ id, mode: "read" });
    };
    frame.addEventListener("pointermove", move);
    frame.addEventListener("pointerleave", leave);
    frame.addEventListener("click", click, true);
    return () => {
      frame.removeEventListener("pointermove", move);
      frame.removeEventListener("pointerleave", leave);
      frame.removeEventListener("click", click, true);
    };
  }, [host, frame, hitAt, closeCard]);

  const dialogHost = root?.closest<HTMLElement>("[data-comment-host]") ?? null;

  return (
    <>
      <ZoomPan
        rootRef={setRoot}
        className="min-h-0 flex-1"
        selectable
        doubleClickZoom={false}
        onTransformChange={followTransform}
      >
        <div
          ref={mountFrame}
          // Positioned: an open card's silhouette is drawn in its coordinates.
          className="md-diagram md-diagram-zoomed relative"
          data-comment-hover={hoveredId ? "" : undefined}
          data-testid="diagram-dialog-canvas"
        />
      </ZoomPan>
      {chip && root
        ? createPortal(
            <Button
              type="button"
              size="sm"
              data-testid="diagram-selection-comment"
              data-selection-comment-chip=""
              data-zoom-pan-ignore=""
              className="absolute z-40 w-fit shadow-md"
              style={{ left: chip.left, top: chip.top }}
              onPointerDown={(event) => {
                // Commit before the press can collapse the selection.
                event.preventDefault();
                commitChip();
              }}
              onClick={commitChip}
            >
              Comment
            </Button>,
            root,
          )
        : null}
      {host && activeComment && active ? (
        <AnchoredCommentPopover
          anchor={anchors.get(active.id) ?? null}
          scrollRoot={root}
          contentRoot={frame}
          host={dialogHost}
          mode={active.mode}
          narrow={narrow}
          keyboardInset={keyboardInset}
          scrollReveal={false}
          onClose={closeCard}
          ignoreOutsidePress={(event) =>
            hitAt(event.clientX, event.clientY) !== null || host.holdSwitch()
          }
          card={{
            body: activeComment.body,
            uploading: host.uploading,
            pending: host.pending,
            onSave: (body) => {
              host.edit(activeComment.id, body);
            },
            onAppendUpload: host.appendUpload
              ? (markdown) => {
                  host.appendUpload?.(activeComment.id, markdown);
                }
              : undefined,
            onDraftChange: (body) => {
              host.draft(activeComment.id, body);
            },
            onRemove: () => {
              host.remove(activeComment.id);
              closeCard();
            },
          }}
        />
      ) : null}
    </>
  );
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, Math.max(min, max)));
}

/** Child indexes from `root` down to `node`, or null when `node` is outside it. */
function nodePath(node: Node, root: Node): number[] | null {
  const path: number[] = [];
  let current: Node = node;
  while (current !== root) {
    const parent = current.parentNode;
    if (!parent) return null;
    path.unshift(Array.prototype.indexOf.call(parent.childNodes, current));
    current = parent;
  }
  return path;
}

function nodeAt(path: readonly number[], root: Node): Node | null {
  let node: Node | undefined = root;
  for (const index of path) {
    node = node.childNodes[index];
    if (!node) return null;
  }
  return node;
}

/** The same Range in a structural copy of `from`, or null when it does not resolve. */
function mapRange(range: Range, from: Node, to: Node): Range | null {
  const startPath = nodePath(range.startContainer, from);
  const endPath = nodePath(range.endContainer, from);
  if (!startPath || !endPath) return null;
  const start = nodeAt(startPath, to);
  const end = nodeAt(endPath, to);
  if (!start || !end) return null;
  const mapped = document.createRange();
  try {
    mapped.setStart(start, range.startOffset);
    mapped.setEnd(end, range.endOffset);
  } catch {
    return null;
  }
  return mapped;
}
