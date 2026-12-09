"use client";

import { useRef, useState, type ReactNode } from "react";
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui/drawer";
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
import { CopyRefButton } from "@/components/copyable-ref";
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
          expandControls={
            entry.expanded ? undefined : (
              <ContentModeSwitcher mode={memoryMode} onModeChange={setMemoryMode} />
            )
          }
        >
          <MemoryChangeReview entry={entry} mode={memoryMode} />
        </ReviewDrawerContent>
      ) : (
        <DocumentDiffDrawerContent
          projectId={entry.projectId}
          taskId={entry.taskId}
          target={entry.target}
          resultAttemptRef={entry.resultAttemptRef}
          expanded={entry.expanded}
          onClose={onClose}
          onExpandedChange={onExpandedChange}
        />
      )}
    </Drawer>
  );
}

function ReviewDrawerContent({
  expanded,
  onExpandedChange,
  testId,
  expandControls,
  expandable,
  children,
}: {
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  testId?: string;
  expandControls?: ReactNode;
  expandable?: boolean;
  children: ReactNode;
}) {
  const isNarrow = useIsNarrow();
  return (
    <DrawerContent
      className={drawerContentClass}
      data-testid={testId}
      expanded={expanded}
      onExpandedChange={onExpandedChange}
      expandLabel={expanded ? "Collapse" : "Expand"}
      expandControls={expandControls}
      expandable={expandable}
      style={expanded ? { maxWidth: isNarrow ? "100vw" : REVIEW_MAX_WIDTH } : undefined}
    >
      {children}
    </DrawerContent>
  );
}

/**
 * The document review drawer's content: the exact diff read, the
 * old | changes | new switcher beside the copy button, and the review body.
 * The header is the title alone: identity lives in that copy button.
 *
 * Shared by the change-review stack and the document revision ref drawer. The
 * read is bounded like every ref body: a request that never settles turns into
 * the neutral error with a Retry that resets the exact query. A `NOT_FOUND` is
 * an answer, not a failure: it renders `onUnavailable` when the host has a
 * fallback, and the unavailable copy otherwise.
 */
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

  if (state === "missing" && onUnavailable !== undefined) return onUnavailable;

  const diff = state === "ready" ? query.data : undefined;
  const comparable = diff ? documentDiffComparable(diff) : false;
  return (
    <ReviewDrawerContent
      expanded={expanded && comparable}
      onExpandedChange={changeExpanded}
      expandable={comparable}
      expandControls={
        diff ? (
          <>
            {comparable && !expanded ? (
              <ContentModeSwitcher mode={mode} onModeChange={changeMode} />
            ) : null}
            <CopyRefButton value={diff.documentRef} label="Copy document ref" />
          </>
        ) : undefined
      }
    >
      {state === "loading" ? (
        <>
          <DrawerHeader className="pr-28">
            <DrawerTitle>Loading document changes…</DrawerTitle>
            <DrawerDescription />
          </DrawerHeader>
          <DiffSkeleton />
        </>
      ) : !diff ? (
        <>
          <DrawerHeader className="pr-28">
            <DrawerTitle>Document change unavailable</DrawerTitle>
            <DrawerDescription>
              {state === "missing" ? DOCUMENT_DIFF_UNAVAILABLE_COPY : UNC_REF_DRAWER_COPY.error}
            </DrawerDescription>
          </DrawerHeader>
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
        </>
      ) : (
        <>
          {/* Right padding reserves the overlaid switcher, copy and Expand
              cluster where it is overlaid; below `@2xl` it is a row of its own. */}
          <DrawerHeader className="@2xl/drawer:pr-72">
            <DrawerTitle className="min-w-0 truncate text-14 font-medium text-t1">
              {comparable && !expanded && mode === "old" && diff.from
                ? diff.from.title
                : diff.to.title}
            </DrawerTitle>
            <DrawerDescription className="sr-only">
              {diff.target.kind === "proposal_diff"
                ? "Proposed document changes"
                : "Document revision changes"}
            </DrawerDescription>
          </DrawerHeader>
          <DocumentDiffReview
            projectId={projectId}
            taskId={taskId}
            diff={diff}
            expanded={expanded && comparable}
            mode={mode}
            switchGuardRef={switchGuardRef}
            onRequestView={(view) => {
              if (view.mode !== undefined) setMode(view.mode);
              onExpandedChange(view.expanded);
            }}
            onSubmitted={onClose}
          />
        </>
      )}
    </ReviewDrawerContent>
  );
}
