"use client";

import { useCallback, useLayoutEffect, useRef } from "react";
import { History } from "lucide-react";
import { TranscriptMetaRow } from "@/components/chat/transcript-meta-row";
import { Spinner } from "@/components/ui/spinner";

export function getScrollViewport(el: HTMLElement): HTMLElement | null {
  let node: HTMLElement | null = el;
  while (node) {
    if (node.dataset.slot === "scroll-area-viewport") return node;
    node = node.parentElement;
  }
  return null;
}

/**
 * The "Session cleared" rule and its history toggle.
 *
 * `ChatTranscript` owns the history: it loads the rows, merges them into the
 * transcript above this divider and dims them. The divider only keeps its own
 * position on screen while rows appear or vanish above it. `onToggle` calls
 * `beforeChange` right before it flips `expanded`, including after a load
 * resolves, so the snapshot is taken against the layout the change replaces.
 */
export function SessionDivider({
  expanded,
  loading,
  onToggle,
  captureAnchor,
}: {
  expanded: boolean;
  loading: boolean;
  onToggle?: (beforeChange: () => void) => void;
  captureAnchor?: () => void;
}) {
  const btnRef = useRef<HTMLButtonElement>(null);
  const scrollSnapshotRef = useRef<{ viewport: HTMLElement; offsetBefore: number } | null>(null);

  const snapshotScroll = useCallback(() => {
    if (captureAnchor) {
      captureAnchor();
      return;
    }
    const btn = btnRef.current;
    const viewport = btn ? getScrollViewport(btn) : null;
    if (btn && viewport) {
      scrollSnapshotRef.current = {
        viewport,
        offsetBefore: btn.getBoundingClientRect().top - viewport.getBoundingClientRect().top,
      };
    }
  }, [captureAnchor]);

  useLayoutEffect(() => {
    const snap = scrollSnapshotRef.current;
    if (!snap) return;
    scrollSnapshotRef.current = null;
    const btn = btnRef.current;
    if (!btn) return;
    const offsetAfter = btn.getBoundingClientRect().top - snap.viewport.getBoundingClientRect().top;
    snap.viewport.scrollTop += offsetAfter - snap.offsetBefore;
  }, [expanded]);

  return (
    <div className="flex w-full items-center gap-2">
      <div className="h-px flex-1 bg-border/60" />
      <TranscriptMetaRow
        buttonRef={btnRef}
        icon={loading ? <Spinner className="size-3" /> : <History className="size-3" />}
        label="Session cleared"
        expanded={expanded}
        expandable={onToggle !== undefined}
        onClick={
          onToggle
            ? () => {
                onToggle(snapshotScroll);
              }
            : undefined
        }
        disabled={loading}
        className="shrink-0"
      />
      <div className="h-px flex-1 bg-border/60" />
    </div>
  );
}
