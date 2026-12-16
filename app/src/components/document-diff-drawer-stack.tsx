"use client";

import { useRef, useState, type ReactNode } from "react";
import { Drawer } from "@/components/ui/drawer";
import { RefDrawerContent } from "@/components/ref-header/ref-drawer-content";
import { RefHeader } from "@/components/ref-header/ref-header";
import { RequestedRefContext } from "@/components/ref-header/ref-contexts";
import { DocumentSectionStrip } from "@/components/document-section-strip";
import { DiffSkeleton } from "@/components/diff-review/diff-skeleton";
import { DocumentDiffReview } from "@/components/document-diff-review";
import {
  useDocumentDiffDrawer,
  type DocumentDiffDrawerEntry,
  type MemoryDiffDrawerEntry,
} from "@/contexts/document-diff-drawer";
import { useIsNarrow } from "@/hooks/use-mobile";
import { trpc } from "@/components/providers";
import { MemoryChangeReview } from "@/components/memory-change-review";
import { ContentModeSwitcher, type ContentMode } from "@/components/content-mode-switcher";
import { documentDiffComparable } from "@/components/document-diff-review-view";
import { UNC_REF_DRAWER_COPY, useRefQueryState } from "@/components/unc-ref-state";
import type { DocumentDiffTarget } from "@/contexts/document-diff-drawer";

const drawerContentClass =
  "flex h-[100dvh] max-h-[100dvh] min-h-0 flex-col gap-0 rounded-none border-0 border-l border-line bg-content p-0 shadow-lg outline-none";

const REVIEW_MAX_WIDTH = "min(96vw, 1500px)";

export const DOCUMENT_DIFF_UNAVAILABLE_COPY =
  "This exact document source cannot be read. It may have been deleted, or task access may have been revoked.";

function entryKey(entry: DocumentDiffDrawerEntry, index: number): string {
  if (isMemoryEntry(entry)) return `memory:${String(entry.target.seq)}:${String(index)}`;
  return entry.target.kind === "proposal_diff"
    ? `proposal:${entry.target.proposalRef}:${String(index)}`
    : `revision:${entry.target.fromRef ?? "empty"}:${entry.target.toRef}:${String(index)}`;
}

function isMemoryEntry(entry: DocumentDiffDrawerEntry): entry is MemoryDiffDrawerEntry {
  return entry.target.kind === "memory_diff";
}

export function DocumentDiffDrawerStack() {
  const context = useDocumentDiffDrawer();
  if (!context || context.stack.length === 0) return null;
  return (
    <>
      {context.stack.map((entry, index) => (
        <DocumentDiffDrawer
          key={entryKey(entry, index)}
          entry={entry}
          onClose={() => {
            context.closeAt(index);
          }}
          onExpandedChange={(expanded) => {
            context.setExpandedAt(index, expanded);
          }}
        />
      ))}
    </>
  );
}

function DocumentDiffDrawer({
  entry,
  onClose,
  onExpandedChange,
}: {
  entry: DocumentDiffDrawerEntry;
  onClose: () => void;
  onExpandedChange: (expanded: boolean) => void;
}) {
  const [memoryMode, setMemoryMode] = useState<ContentMode>("changes");
  return (
    <Drawer
      direction="right"
      shouldScaleBackground={false}
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      {isMemoryEntry(entry) ? (
        <ReviewDrawerContent
          expanded={entry.expanded}
          onExpandedChange={onExpandedChange}
          testId="memory-change-drawer"
        >
          <MemoryChangeReview entry={entry} mode={memoryMode} onModeChange={setMemoryMode} />
        </ReviewDrawerContent>
      ) : (
        // The review was opened for one exact proposal or revision, so its
        // header names that ref until the diff loads, and when it cannot.
        <RequestedRefContext.Provider value={documentDiffRequestedRef(entry.target)}>
          <DocumentDiffDrawerContent
            projectId={entry.projectId}
            taskId={entry.taskId}
            target={entry.target}
            resultAttemptRef={entry.resultAttemptRef}
            expanded={entry.expanded}
            onClose={onClose}
            onExpandedChange={onExpandedChange}
          />
        </RequestedRefContext.Provider>
      )}
    </Drawer>
  );
}

function ReviewDrawerContent({
  expanded,
  onExpandedChange,
  testId,
  expandable,
  header,
  children,
}: {
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  testId?: string;
  expandable?: boolean;
  /** Omitted when the body renders its own `RefHeader` (the memory review). */
  header?: ReactNode;
  children: ReactNode;
}) {
  const isNarrow = useIsNarrow();
  return (
    <RefDrawerContent
      className={drawerContentClass}
      data-testid={testId}
      expanded={expanded}
      onExpandedChange={onExpandedChange}
      expandLabel={expanded ? "Collapse" : "Expand"}
      expandable={expandable}
      style={expanded ? { maxWidth: isNarrow ? "100vw" : REVIEW_MAX_WIDTH } : undefined}
      header={header}
    >
      {children}
    </RefDrawerContent>
  );
}

/** The exact ref a document review was opened for: the proposal, or the revision it reviews. */
export function documentDiffRequestedRef(target: DocumentDiffTarget): string {
  return target.kind === "proposal_diff" ? target.proposalRef : target.toRef;
}

/**
 * The side a document review's header names. Old shows the side the change
 * came from; every other view the side it went to, a revision or a proposal.
 * Never the bare document ref: the review is of one exact change.
 */
export function documentDiffShownSide(
  diff: {
    from: { title: string } | null;
    to: { title: string };
    fromRef: string | null;
    toRef: string;
  },
  { comparable, expanded, mode }: { comparable: boolean; expanded: boolean; mode: ContentMode },
): { title: string; ref: string } {
  return comparable && !expanded && mode === "old" && diff.from && diff.fromRef
    ? { title: diff.from.title, ref: diff.fromRef }
    : { title: diff.to.title, ref: diff.toRef };
}

export function DocumentDiffDrawerContent({
  projectId,
  taskId,
  target,
  resultAttemptRef,
  expanded,
  onExpandedChange,
  onClose,
  onUnavailable,
}: {
  projectId: string;
  taskId: string;
  target: DocumentDiffTarget;
  resultAttemptRef?: string;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  onClose: () => void;
  /** Rendered instead of the drawer when the read answers `NOT_FOUND`. */
  onUnavailable?: ReactNode;
}) {
  const input = {
    projectId,
    taskId,
    target,
    ...(resultAttemptRef === undefined ? {} : { resultAttemptRef }),
  };
  const query = trpc.document.diff.useQuery(input, {
    retry: (failureCount, error) => error.data?.code !== "NOT_FOUND" && failureCount < 3,
  });
  const utils = trpc.useUtils();
  const notFound = query.error?.data?.code === "NOT_FOUND";
  const { state, retry } = useRefQueryState(
    {
      isPending: query.isPending,
      isError: query.isError,
      data: query.data,
      isMissing: notFound,
    },
    {
      reset: () => {
        void utils.document.diff.reset(input);
      },
    },
  );
  const [mode, setMode] = useState<ContentMode>("new");
  // The body's upload gate: a mode switch or expand/collapse that would
  // unmount an editor still receiving a file waits for it.
  const switchGuardRef = useRef<(() => boolean) | null>(null);
  const held = () => switchGuardRef.current?.() === true;
  const changeMode = (next: ContentMode) => {
    if (!held()) setMode(next);
  };
  const changeExpanded = (next: boolean) => {
    if (!held()) onExpandedChange(next);
  };

  const [sectionsRoot, setSectionsRoot] = useState<HTMLElement | null>(null);

  if (state === "missing" && onUnavailable !== undefined) return onUnavailable;

  const diff = state === "ready" ? query.data : undefined;
  const comparable = diff ? documentDiffComparable(diff) : false;
  const shown = diff ? documentDiffShownSide(diff, { comparable, expanded, mode }) : undefined;
  const header = (
    <RefHeader
      surface="drawer"
      kind="document"
      kindLabel="Document"
      title={shown?.title}
      refValue={shown?.ref}
      description={
        diff
          ? diff.target.kind === "proposal_diff"
            ? "Proposed document changes"
            : "Document revision changes"
          : state === "loading"
            ? undefined
            : state === "missing"
              ? DOCUMENT_DIFF_UNAVAILABLE_COPY
              : UNC_REF_DRAWER_COPY.error
      }
      viewControls={
        comparable && !expanded ? (
          <ContentModeSwitcher mode={mode} onModeChange={changeMode} />
        ) : undefined
      }
    >
      {/* The body's sections, standing on the header's bottom rule. The line
          diff renders no headings, so it has none. */}
      {diff ? (
        <DocumentSectionStrip content={sectionsRoot} className="absolute bottom-0 left-4 z-30" />
      ) : null}
    </RefHeader>
  );
  return (
    <ReviewDrawerContent
      expanded={expanded && comparable}
      onExpandedChange={changeExpanded}
      expandable={comparable}
      header={header}
    >
      {state === "loading" ? (
        <DiffSkeleton />
      ) : !diff ? (
        <div className="flex flex-1 items-center justify-center px-6 text-center">
          <button
            type="button"
            className="btn btn-ghost"
            onClick={retry}
            data-testid="document-diff-retry"
          >
            Retry
          </button>
        </div>
      ) : (
        <DocumentDiffReview
          projectId={projectId}
          taskId={taskId}
          diff={diff}
          expanded={expanded && comparable}
          mode={mode}
          switchGuardRef={switchGuardRef}
          onSectionsRoot={setSectionsRoot}
          onRequestView={(view) => {
            if (view.mode !== undefined) setMode(view.mode);
            onExpandedChange(view.expanded);
          }}
          onSubmitted={onClose}
        />
      )}
    </ReviewDrawerContent>
  );
}
