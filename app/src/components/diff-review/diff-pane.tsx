"use client";
import { PendingIcon } from "@/components/ui/pending-icon";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { AnchorRail } from "@/components/comments/anchor-rail";
import { CommentCard, type CommentCardProps } from "@/components/comments/comment-card";
import { clientRectToContentRect } from "@/components/comments/use-text-comment-anchors";
import { acquirePositionedRoot } from "@/components/comments/positioned-root";
import type { RailAnchor } from "@/components/comments/types";
import { ChevronsUpDown, FoldVertical } from "lucide-react";
import {
  Decoration,
  Diff,
  Hunk,
  getChangeKey,
  findChangeByNewLineNumber,
  getCollapsedLinesCountBetween,
  useMinCollapsedLines,
  useSourceExpansion,
  type GutterOptions,
  type ChangeData,
  type HunkData,
} from "react-diff-view";
import "react-diff-view/style/index.css";
import "prism-color-variables/variables.css";
import "@/components/unified-diff-view.css";

import { ErrorBoundary } from "@/components/error-boundary";
import { parseDiffFiles } from "@/lib/diff-tokenize";
import { useDiffTokens } from "@/lib/use-diff-tokens";
import type { DiffFileKind } from "@/lib/diff-tokenize";

/** One file as the review pane needs it. */
export interface DiffPaneFile {
  path: string;
  oldPath?: string;
  kind: DiffFileKind;
  diff: string;
  binary: boolean;
  /** The provider listed the file but withheld its diff body — not binary. */
  bodyUnavailable?: boolean;
  truncated: boolean;
}

/** How many lines one arrow click reveals. */
const EXPAND_STEP = 20;
/** Gaps at or under this are not worth a click — render them inline. */
const MIN_COLLAPSED_LINES = 10;

/** A line of the new text: comments and reveals anchor to the new side only. */
export interface DiffLineTarget {
  side: "new";
  line: number;
}

export interface DiffPaneComment extends DiffLineTarget, CommentCardProps {
  id: string;
  face: string;
  /** Captured change identity for persisted context-line comments. */
  changeKey?: string;
}

export interface DiffRevealRequest extends DiffLineTarget {
  /** Opaque attempt identity. May include a document field key; no file-path coupling. */
  key: string;
}
export interface DiffRevealResult {
  key: string;
  status: "revealed" | "unavailable";
}

export interface DiffPaneProps {
  file: DiffPaneFile;
  /** Full text of the OLD file, or null when it is not (yet) available. */
  oldSource: string | null;
  viewType: "split" | "unified";
  /** Fired when the reviewer asks to expand and `oldSource` is still null. */
  onNeedOldSource: () => void;
  /**
   * State of the fetch behind `oldSource`.
   *
   * `"unavailable"` is the one that matters: the snapshot has no usable old contents, so
   * expansion is impossible and the control must say so. Left as a live button
   * it is a dead end that answers every click with nothing.
   */
  oldSourceState?: "idle" | "loading" | "unavailable";
  /** A comment thread rendered under one line, keyed by react-diff-view change key. */
  widgets?: Record<string, ReactNode>;
  comments?: readonly DiffPaneComment[];
  activeCommentId?: string | null;
  onCommentActivate?: (id: string) => void;
  /** Persistent request: completed once per key; superseding it cancels pending source waits. */
  revealRequest?: DiffRevealRequest | null;
  onRevealResult?: (result: DiffRevealResult) => void;
  /** Defaults to the nearest review scroll viewport; field embeds may provide their own. */
  scrollRoot?: HTMLElement | null;
  /**
   * Clicking a new-side line number: an added or unchanged line. Old numbers and
   * deleted lines are not comment targets.
   */
  onLineClick?: (change: ChangeData) => void;
}

/**
 * A single file's diff, split view, with context expansion.
 *
 * Expansion is fed by the OLD file's text alone: new-side line numbers come out
 * of the hunk mapping, so there is never a reason to ship the new document.
 */
export function DiffPane({
  file,
  oldSource,
  viewType,
  onNeedOldSource,
  oldSourceState = "idle",
  widgets,
  onLineClick,
  comments = EMPTY_COMMENTS,
  activeCommentId = null,
  onCommentActivate,
  revealRequest,
  onRevealResult,
  scrollRoot: providedScrollRoot,
}: DiffPaneProps) {
  const parsed = useMemo(() => parseDiffFiles([file])[0] ?? null, [file]);

  // Memoized by the PATCH TEXT, not by the render's object identity.
  // `useSourceExpansion` clears every expansion on a new `hunks` identity, and a
  // react-query background refetch hands down a structurally identical array
  // with a fresh identity, which silently collapsed everything the reviewer had
  // opened, mid-read.
  //
  // The key has to be the whole patch. Keying it on the hunk headers alone
  // (`h.content` is just `@@ -1,3 +1,3 @@`) holds the memo across every edit
  // that changes lines in place without moving them: the reviewer re-reads a
  // dirty file, gets a fresh body over the wire, and the pane keeps painting
  // the previous one.
  const baseHunks = useMemo(
    () => parsed?.file?.hunks ?? EMPTY_HUNKS,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- patch text, not identity; see above
    [file.diff],
  );

  // A truncated patch cannot reconstruct the new document, so `applyDiff` inside
  // `toTokenTrees` would produce the wrong new side. Withhold `oldSource` from
  // the tokenizer there (expansion itself still works — it only splices old-side
  // lines into the hunk list).
  const tokenSource = file.truncated ? null : oldSource;

  const safeSource = baseHunks.length ? oldSource : null;
  const [expandedHunks, expandRange] = useSourceExpansion(baseHunks, safeSource);
  const hunks = useMinCollapsedLines(MIN_COLLAPSED_LINES, expandedHunks, safeSource);
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const completedReveal = useRef<string | null>(null);
  const requestedSource = useRef<string | null>(null);
  const expandedReveal = useRef<{ key: string; source: string } | null>(null);
  const scrollTo = useCallback(
    (target: DiffLineTarget): boolean => {
      const marker = findLineElement(container, target);
      if (!marker) return false;
      marker.scrollIntoView({
        block: "center",
        inline: "nearest",
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "instant"
          : "smooth",
      });
      return true;
    },
    [container],
  );
  useEffect(() => {
    if (!revealRequest || completedReveal.current === revealRequest.key) return;
    const result = resolveDiffReveal(hunks, revealRequest, oldSource);
    const complete = (status: DiffRevealResult["status"]) => {
      completedReveal.current = revealRequest.key;
      onRevealResult?.({ key: revealRequest.key, status });
    };
    if (file.binary || file.bodyUnavailable || !baseHunks.length) complete("unavailable");
    else if (result.status === "visible") {
      if (scrollTo(revealRequest)) complete("revealed");
    } else if (result.status === "needs-source") {
      if (oldSourceState === "unavailable") complete("unavailable");
      else if (requestedSource.current !== revealRequest.key) {
        requestedSource.current = revealRequest.key;
        onNeedOldSource();
      }
    } else if (result.status === "expand") {
      if (
        expandedReveal.current?.key === revealRequest.key &&
        expandedReveal.current.source === oldSource
      ) {
        complete("unavailable");
      } else if (oldSource !== null) {
        expandedReveal.current = { key: revealRequest.key, source: oldSource };
        expandRange(result.start, result.end);
      }
    } else complete("unavailable");
  }, [
    revealRequest,
    hunks,
    oldSource,
    oldSourceState,
    onNeedOldSource,
    onRevealResult,
    expandRange,
    container,
    file.binary,
    file.bodyUnavailable,
    baseHunks.length,
    scrollTo,
  ]);

  const commentWidgets = useMemo(() => {
    const out: Record<string, ReactNode> = { ...widgets };
    const active = comments.find((comment) => comment.id === activeCommentId);
    if (!active) return out;
    const change = findLineChange(hunks, active);
    if (!change) return out;
    const key = getChangeKey(change);
    out[key] = (
      <div
        key={active.id}
        className="diff-comment-widget"
        data-shared-row={(viewType === "split" && change.type === "normal") || undefined}
        data-diff-comment-id={active.id}
      >
        <CommentCard {...active} />
      </div>
    );
    return out;
  }, [widgets, comments, activeCommentId, hunks, viewType]);
  const renderGutter = useCallback(({ change, side, renderDefault }: GutterOptions) => {
    const line = side === "old" ? oldLine(change) : newLine(change);
    return (
      <span data-diff-line={line > 0 ? line : undefined} data-diff-side={side}>
        {renderDefault()}
      </span>
    );
  }, []);

  // Tokens are indexed by line number and padded from line 1, so they MUST be
  // computed from the hunk list actually being rendered. Re-tokenizing the
  // original patch left every line revealed *above* a hunk mapped onto an
  // empty-string token: correct line numbers, no code, and upward expansion is
  // the common direction. A big file's tokens arrive from a worker; until then
  // the hunks render as plain text.
  const tokens = useDiffTokens(hunks, { path: file.path, oldSource: tokenSource });

  /**
   * The whole new-side gutter cell is the comment target. `gutterEvents` is
   * applied to the `<td>` itself by the library, so the number and its padding
   * are all one click area. Unified rows report no side, so the clicked cell's
   * own marker names it.
   */
  const gutterEvents = useMemo(
    () =>
      onLineClick
        ? {
            onClick: (
              { change, side }: { change: ChangeData | null; side?: "old" | "new" },
              event: MouseEvent<HTMLElement>,
            ) => {
              if (!change || change.type === "delete") return;
              const clicked =
                side ??
                event.currentTarget.querySelector<HTMLElement>("[data-diff-side]")?.dataset
                  .diffSide;
              if (clicked === "new") onLineClick(change);
            },
          }
        : undefined,
    [onLineClick],
  );

  const renderGap = useCallback(
    (previous: HunkData | null, current: HunkData | null) => {
      // `current === null` is the tail: everything after the last hunk. Without
      // it a hunk 30 lines into a 900-line file leaves 870 lines unreachable.
      const collapsed = current
        ? previous
          ? getCollapsedLinesCountBetween(previous, current)
          : current.oldStart - 1
        : oldSource
          ? oldSource.split("\n").length - (previous ? previous.oldStart + previous.oldLines : 1)
          : 0;
      if (collapsed <= 0) return null;

      const key = `gap-${String(previous?.oldStart ?? 0)}-${String(current?.oldStart ?? -1)}`;

      // Without the old file there is nothing to fill the gap with.
      if (!oldSource) {
        if (oldSourceState === "unavailable") {
          // An omitted or unavailable old member cannot expand context.
          return (
            <Decoration key={key}>
              <div
                className="flex min-h-11 w-full items-center gap-2 bg-tint px-3 font-mono text-12 text-t3"
                data-testid="diff-expand-unavailable"
              >
                <ChevronsUpDown className="size-3 opacity-50" />
                {collapsed} hidden lines — snapshot contents unavailable
              </div>
            </Decoration>
          );
        }
        return (
          <Decoration key={key}>
            <button
              type="button"
              onClick={onNeedOldSource}
              disabled={oldSourceState === "loading"}
              data-testid="diff-load-file"
              className="flex min-h-11 w-full items-center gap-2 bg-tint px-3 text-left font-mono text-12 text-t3 transition-colors hover:bg-bubble hover:text-t1 disabled:cursor-default disabled:hover:bg-tint"
            >
              <PendingIcon
                pending={oldSourceState === "loading"}
                icon={ChevronsUpDown}
                className="size-3"
              />
              {`Load file to expand ${String(collapsed)} hidden lines`}
            </button>
          </Decoration>
        );
      }

      const start = previous ? previous.oldStart + previous.oldLines : 1;
      const end = current ? current.oldStart : start + collapsed;
      return (
        <Decoration key={key}>
          <div className="flex w-full items-stretch bg-tint font-mono text-12 text-t3">
            {/* Both directions, always: the reviewer usually wants the few
                lines nearest the change, and which end that is depends on
                whether they are reading up or down. 44px tall for touch. */}
            <button
              type="button"
              onClick={() => {
                expandRange(Math.max(end - EXPAND_STEP, start), end);
              }}
              data-testid="diff-expand-up"
              className="min-h-11 px-3 transition-colors hover:bg-bubble hover:text-t1"
              title={`Expand ${String(EXPAND_STEP)} lines up`}
            >
              ↑ {EXPAND_STEP}
            </button>
            <button
              type="button"
              onClick={() => {
                expandRange(start, Math.min(start + EXPAND_STEP, end));
              }}
              data-testid="diff-expand-down"
              className="min-h-11 border-l border-line px-3 transition-colors hover:bg-bubble hover:text-t1"
              title={`Expand ${String(EXPAND_STEP)} lines down`}
            >
              ↓ {EXPAND_STEP}
            </button>
            <button
              type="button"
              onClick={() => {
                expandRange(start, end);
              }}
              data-testid="diff-expand-all"
              className="flex min-h-11 flex-1 items-center gap-2 border-l border-line px-3 text-left transition-colors hover:bg-bubble hover:text-t1"
            >
              <FoldVertical className="size-3" />
              Expand all {collapsed} lines
            </button>
          </div>
        </Decoration>
      );
    },
    [oldSource, oldSourceState, expandRange, onNeedOldSource],
  );

  // GUARDS BEFORE THE HOOKS' RESULTS ARE USED, never before the hooks
  // themselves. `useMinCollapsedLines` → `expandCollapsedBlockBy` does
  // `first(hunks).oldStart` with no empty guard, so a binary file, an empty
  // add/delete, or a parse degradation combined with an auto-fetched blob is a
  // white screen. The hooks above are called unconditionally (rules of hooks)
  // but are handed `EMPTY_HUNKS`, and `useMinCollapsedLines` returns early on a
  // null `oldSource`; everything below simply stops here.
  if (file.bodyUnavailable) {
    return <Empty>Diff body unavailable from provider.</Empty>;
  }
  if (file.binary) {
    return <Empty>Binary file — no diff to show.</Empty>;
  }
  if (!parsed?.file || baseHunks.length === 0) {
    return <Empty>No textual changes.</Empty>;
  }

  return (
    <ErrorBoundary fallback={<Empty>Diff could not be rendered.</Empty>}>
      <div
        ref={setContainer}
        className="diff-review-pane overflow-x-auto"
        data-commentable={onLineClick ? "" : undefined}
        data-diff-type={parsed.file.type}
      >
        <DiffPaneRails
          container={container}
          scrollRoot={providedScrollRoot}
          comments={comments}
          activeId={activeCommentId}
          onActivate={(id) => {
            const comment = comments.find((candidate) => candidate.id === id);
            if (comment) scrollTo(comment);
            onCommentActivate?.(id);
          }}
        />
        <Diff
          viewType={viewType}
          diffType={parsed.file.type}
          hunks={hunks}
          tokens={tokens ?? undefined}
          widgets={commentWidgets}
          renderGutter={renderGutter}
          gutterEvents={gutterEvents}
        >
          {(rendered: HunkData[]) => {
            const out: ReactNode[] = [];
            rendered.forEach((hunk, i) => {
              const gap = renderGap(i === 0 ? null : (rendered[i - 1] ?? null), hunk);
              if (gap) out.push(gap);
              out.push(<Hunk key={hunk.content} hunk={hunk} />);
            });
            const tail = renderGap(rendered[rendered.length - 1] ?? null, null);
            if (tail) out.push(tail);
            return out as never;
          }}
        </Diff>
      </div>
    </ErrorBoundary>
  );
}

/** Stable identity, so the expansion hooks do not clear on every render. */
const EMPTY_HUNKS: HunkData[] = [];
const EMPTY_COMMENTS: readonly DiffPaneComment[] = [];

function Empty({ children }: { children: ReactNode }) {
  return <div className="px-3 py-6 text-center text-13 text-t3">{children}</div>;
}

/**
 * react-diff-view's key for one change — what a widget map is keyed by.
 * Re-exported so callers building comment widgets need not import the library.
 */
export { getChangeKey };
export type { ChangeData };

/**
 * The new-side line a comment on `change` anchors to. Only the new side takes
 * comments: an added line and an unchanged line have a new number, a deleted
 * line has none.
 */
export function newLineLocation(change: ChangeData): { side: "new"; line: number } | null {
  if (change.type === "delete") return null;
  return {
    side: "new",
    line: change.type === "insert" ? change.lineNumber : change.newLineNumber,
  };
}

const oldLine = (change: ChangeData) =>
  change.type === "insert"
    ? -1
    : change.type === "normal"
      ? change.oldLineNumber
      : change.lineNumber;
const newLine = (change: ChangeData) =>
  change.type === "delete"
    ? -1
    : change.type === "normal"
      ? change.newLineNumber
      : change.lineNumber;

function findLineChange(hunks: HunkData[], target: DiffLineTarget): ChangeData | undefined {
  return findChangeByNewLineNumber(hunks, target.line);
}

/** Pure expansion decision, shared by file and field-keyed document body reviews. */
export function resolveDiffReveal(
  hunks: HunkData[],
  target: DiffLineTarget,
  oldSource: string | null,
):
  | { status: "visible" }
  | { status: "needs-source" }
  | { status: "unavailable" }
  | { status: "expand"; start: number; end: number } {
  if (!Number.isInteger(target.line) || target.line < 1 || !hunks.length)
    return { status: "unavailable" };
  if (findLineChange(hunks, target)) return { status: "visible" };
  // Lines missing inside a retained hunk are unavailable.
  if (
    hunks.some(
      (hunk) => target.line >= hunk.newStart && target.line < hunk.newStart + hunk.newLines,
    )
  )
    return { status: "unavailable" };
  if (oldSource === null) return { status: "needs-source" };
  // Unchanged context is expanded from the old source: map the new line onto it.
  const first = hunks[0];
  let offset = first ? first.oldStart - first.newStart : 0;
  for (const hunk of hunks) {
    if (target.line < hunk.newStart) break;
    offset = hunk.oldStart + hunk.oldLines - hunk.newStart - hunk.newLines;
  }
  const line = target.line + offset;
  if (line < 1 || line > oldSource.split("\n").length) return { status: "unavailable" };
  return { status: "expand", start: line, end: line + 1 };
}

function findLineElement(
  container: HTMLElement | null,
  target: DiffLineTarget,
): HTMLElement | undefined {
  return [...(container?.querySelectorAll<HTMLElement>("[data-diff-line]") ?? [])].find(
    (element) =>
      element.dataset.diffSide === target.side && Number(element.dataset.diffLine) === target.line,
  );
}

function findScrollRoot(container: HTMLElement): HTMLElement | null {
  let parent = container.parentElement;
  while (parent) {
    if (
      parent.dataset.slot === "scroll-area-viewport" ||
      /auto|scroll/.test(getComputedStyle(parent).overflowY)
    )
      return parent;
    parent = parent.parentElement;
  }
  return null;
}

interface PaneRailMeasurement {
  root: HTMLElement;
  host: HTMLElement;
  top: number;
  left: number;
  width: number;
  height: number;
  /** Badge column x in the docks overlay (scroll-root viewport coordinates). */
  laneX: number;
  /** Badge column x in the horizontal scroller's content coordinates: pins scroll with it natively. */
  pinX: number;
  /** Badge width: fits the widest commented line number. */
  badgeWidth: number;
  anchors: RailAnchor[];
}

/**
 * Diff badges are one row tall: a 12px mono row at line-height 1.6 is ~19px, so
 * an 18px badge at an 18px pitch keeps comments on adjacent lines on their own rows.
 */
const DIFF_PIN_SIZE = 18;
/** A badge covers its line number with this much room on either side of the digits. */
const DIFF_BADGE_PAD = 3;

/** Overlay portal keeps docks attached to the scroll viewport. */
function DiffPaneRails({
  container,
  scrollRoot,
  comments,
  activeId,
  onActivate,
}: {
  container: HTMLElement | null;
  scrollRoot?: HTMLElement | null;
  comments: readonly DiffPaneComment[];
  activeId: string | null;
  onActivate: (id: string) => void;
}) {
  const [measurement, setMeasurement] = useState<PaneRailMeasurement | null>(null);
  useEffect(() => {
    if (!container) return;
    const root = scrollRoot ?? findScrollRoot(container);
    const host = root?.parentElement;
    if (!root || !host) return;
    const releaseHost = acquirePositionedRoot(host);
    let frame: number | null = null;
    const measure = () => {
      frame = null;
      const rootBox = root.getBoundingClientRect();
      const hostBox = host.getBoundingClientRect();
      const anchors: RailAnchor[] = [];
      const containerBox = container.getBoundingClientRect();
      // Only the new side takes comments. A badge covers the commented line
      // number: numbers are right-aligned in equal-width cells, so every badge
      // shares the numbers' right edge and widens leftwards to the widest one.
      let numberRight = 0,
        numberWidth = 0;
      for (const comment of comments) {
        const marker = findLineElement(container, comment);
        if (!marker) continue;
        // Centred on the number's text, not the cell: a wrapped or widget-padded
        // row is taller than the line it numbers.
        const markerBox = marker.getBoundingClientRect();
        const box = clientRectToContentRect(markerBox, root);
        const middle = (box.top + box.bottom) / 2;
        anchors.push({
          id: comment.id,
          face: comment.face,
          top: middle - DIFF_PIN_SIZE / 2,
          bottom: middle + DIFF_PIN_SIZE / 2,
        });
        numberRight = markerBox.right;
        numberWidth = Math.max(numberWidth, markerBox.width);
      }
      const badgeWidth = Math.max(DIFF_PIN_SIZE, Math.ceil(numberWidth) + 2 * DIFF_BADGE_PAD);
      const badgeLeft = numberRight + DIFF_BADGE_PAD - badgeWidth;
      const laneX = badgeLeft - rootBox.left - root.clientLeft;
      const pinX = badgeLeft - containerBox.left - container.clientLeft + container.scrollLeft;
      const result = {
        root,
        host,
        top: rootBox.top - hostBox.top - host.clientTop + host.scrollTop + root.clientTop,
        left: rootBox.left - hostBox.left - host.clientLeft + host.scrollLeft + root.clientLeft,
        width: root.clientWidth,
        height: root.clientHeight,
        laneX,
        pinX,
        badgeWidth,
        anchors,
      };
      setMeasurement((previous) =>
        previous &&
        previous.root === result.root &&
        previous.host === result.host &&
        previous.top === result.top &&
        previous.left === result.left &&
        previous.width === result.width &&
        previous.height === result.height &&
        previous.laneX === result.laneX &&
        previous.pinX === result.pinX &&
        previous.badgeWidth === result.badgeWidth &&
        JSON.stringify(previous.anchors) === JSON.stringify(anchors)
          ? previous
          : result,
      );
    };
    const schedule = () => {
      frame ??= requestAnimationFrame(measure);
    };
    schedule();
    root.addEventListener("scroll", schedule, { passive: true });
    container.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    const resize = new ResizeObserver(schedule);
    resize.observe(container);
    resize.observe(root);
    const mutation = new MutationObserver(schedule);
    mutation.observe(container, { childList: true, subtree: true });
    return () => {
      root.removeEventListener("scroll", schedule);
      container.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      resize.disconnect();
      mutation.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
      releaseHost();
    };
  }, [container, scrollRoot, comments]);
  if (!measurement || measurement.anchors.length === 0) return null;
  return createPortal(
    <div
      className="diff-comment-rail-overlay"
      style={{
        top: measurement.top,
        left: measurement.left,
        width: measurement.width,
        height: measurement.height,
      }}
    >
      <AnchorRail
        anchors={measurement.anchors}
        scrollRoot={measurement.root}
        lane="new"
        activeId={activeId}
        label="Line comments"
        onActivate={onActivate}
        style={{ left: measurement.laneX }}
        pinRoot={container}
        pinLeft={measurement.pinX}
        pinSize={DIFF_PIN_SIZE}
        pinShape="badge"
        pinWidth={measurement.badgeWidth}
        pitch={DIFF_PIN_SIZE}
      />
    </div>,
    measurement.host,
  );
}
