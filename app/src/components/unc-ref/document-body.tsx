"use client";

import { useState, type ReactNode } from "react";
import { DocumentDiffDrawerContent } from "@/components/document-diff-drawer-stack";
import {
  formatDocumentRef,
  formatDocumentRevisionRef,
  type DocumentRevisionUncRef,
} from "@/lib/unc-ref";
import type { ReviewTask } from "@/lib/transcript-entity-navigation";
import type { DocumentDiffTarget } from "@/contexts/document-diff-drawer";

import {
  useProjectDirectory,
  useProjectSlugs,
  type ProjectDirectoryStatus,
  type ProjectSlugMap,
} from "@/contexts/project-slugs";
import {
  DocumentFallbackHeader,
  DocumentHeaderSlotContext,
  type DocumentHeaderSlot,
} from "@/components/document-header-slot";
import { RefDrawerContent } from "@/components/ref-header/ref-drawer-content";
import { DocumentSkeleton } from "@/components/document-skeleton";
import { DocumentEditor } from "@/components/document-editor";
import { DocumentMetaPanel } from "@/components/document-meta-panel";
import { Button } from "@/components/ui/button";
import { DocumentRevisionView } from "@/components/document-revision-view";
import { trpc } from "@/components/providers";
import {
  RefDrawerState,
  UNC_REF_DRAWER_CONTENT_CLASS,
  useRefQueryState,
} from "@/components/unc-ref-state";

export interface DocumentBodyTarget {
  documentId?: string;
  seq?: number;
  revisionId?: string | null;
  actingTaskId?: string;
  projectId?: string;
}

/** An exact revision's drawer has no Details panel, and names that revision even while current. */
const EXACT_REVISION_SLOT: DocumentHeaderSlot = { exactRevision: true };
const NO_SLOT: DocumentHeaderSlot = {};

/**
 * An exact revision in the drawer: the drawer's load, retry and absence states
 * around the same `DocumentRevisionView` the document page renders, comments
 * included. The view gets the loaded revision as its snapshot, so it does not
 * fetch it again.
 */
function ExactRevisionView({
  projectId,
  actingTaskId,
  documentId,
  revisionId,
}: {
  projectId: string;
  actingTaskId?: string;
  documentId: string;
  revisionId: string;
}) {
  const revisionInput = {
    projectId,
    documentId,
    revisionId,
    ...(actingTaskId ? { actingTaskId } : {}),
  };
  const revision = trpc.document.revision.useQuery(revisionInput, {
    // Same as the live document: an absence is settled on the first answer.
    retry: (failureCount, queryError) => queryError.data?.code !== "NOT_FOUND" && failureCount < 3,
  });
  const utils = trpc.useUtils();
  // Second hop, same contract as every other body: a failed read gets a Retry
  // and a hung one is bounded, rather than the raw error string with no way out.
  const { state, retry } = useRefQueryState(
    {
      isPending: revision.isPending,
      // A failed refresh of a loaded revision keeps it mounted with the
      // reader's drafts; only a first read that fails is the error state.
      isError: revision.isError && revision.data === undefined,
      data: revision.data,
      // A revision that is gone comes back as `NOT_FOUND`, which is an absence,
      // not a failure worth retrying.
      isMissing: revision.error?.data?.code === "NOT_FOUND",
    },
    {
      reset: () => {
        void utils.document.revision.reset(revisionInput);
      },
    },
  );
  if (state !== "ready" || !revision.data) {
    return (
      <>
        <DocumentFallbackHeader slot={EXACT_REVISION_SLOT} />
        <RefDrawerState
          state={state === "ready" ? "missing" : state}
          label={`Revision of document ${documentId}`}
          missingText="Document not found"
          onRetry={retry}
        />
      </>
    );
  }
  return (
    <DocumentRevisionView
      projectId={projectId}
      documentId={documentId}
      revisionId={revisionId}
      actingTaskId={actingTaskId}
      snapshot={revision.data}
      current={revision.data.current}
      notice={
        revision.isError ? (
          <div
            className="flex items-center gap-2 border-b border-line px-5 py-2 text-12 text-t3"
            data-testid="document-revision-refresh-error"
          >
            <span className="min-w-0 flex-1">Could not check for newer revisions.</span>
            <Button
              size="sm"
              variant="ghost"
              disabled={revision.isFetching}
              onClick={() => {
                void revision.refetch();
              }}
            >
              Retry
            </Button>
          </div>
        ) : undefined
      }
    />
  );
}

export type DocumentDrawerResolution =
  | { state: "ready"; projectId: string; accountSlug: string; projectSlug: string }
  /** An exact revision names its project and revision ids; it needs no slugs to render. */
  | { state: "revision"; projectId: string }
  | { state: "pending" }
  | { state: "error" }
  | { state: "unavailable" };

/**
 * The copy each unresolved state renders, kept out of the component so it can
 * be asserted directly. `error` must never say anything about access: the
 * request that would have decided access never completed, and telling a reader
 * they cannot open their own document also tells them not to retry, which is
 * the one thing that would have worked.
 */
export const DOCUMENT_DRAWER_COPY = {
  error: "Could not load your projects, so this document could not be opened. Try again.",
  unavailable: "Document not available. It belongs to a project you cannot open from here.",
} as const;

/**
 * Every resolution has to render something. Returning null here and rendering
 * null in the stack is a dead click: the drawer never appears and nothing says
 * why. Barely reachable while the only callers were the transcript row and the
 * right sidebar, both of which sit on a warm project page. A canonical document
 * ref in Markdown also reaches it through memories, plan bodies and other drawers.
 */
export function resolveDocumentDrawerTarget(
  target: DocumentBodyTarget,
  routeProjectId: string | undefined,
  slugs: ProjectSlugMap,
  directoryStatus: ProjectDirectoryStatus = "ready",
): DocumentDrawerResolution {
  const projectId = target.projectId ?? routeProjectId;
  if (!projectId) return { state: "unavailable" };
  const slugInfo = slugs.get(projectId);
  if (slugInfo) return { state: "ready", projectId, ...slugInfo };
  if (target.revisionId && target.documentId) return { state: "revision", projectId };
  // A miss against the directory means three different things. Only the last
  // one is about access, and only it may say so.
  if (directoryStatus === "loading") return { state: "pending" };
  if (directoryStatus === "error") return { state: "error" };
  return { state: "unavailable" };
}

export function inheritDocumentRouteTaskContext<T extends DocumentBodyTarget>(
  target: T,
  resolvedProjectId: string,
  routeProjectId: string | undefined,
  routeTaskId: string | undefined,
): T {
  if (
    target.actingTaskId !== undefined ||
    routeTaskId === undefined ||
    routeProjectId !== resolvedProjectId
  ) {
    return target;
  }
  return { ...target, actingTaskId: routeTaskId };
}

const UNRESOLVED_TESTID = {
  pending: "document-drawer-loading",
  error: "document-drawer-error",
  unavailable: "document-drawer-unavailable",
} as const;

/**
 * The document body.
 *
 * `document-drawer-unavailable` is about the PROJECT, not a missing seq: an
 * absent seq falls through to `DocumentEditor`, whose failed `document.get`
 * prints `Document not found`. Keeping those two distinct is what stops a
 * deleted document from reading as a permissions problem.
 */
export function DocumentBody({
  viewId,
  target,
  routeProjectId,
  routeTaskId,
  review,
  onClose,
}: {
  /** Per-drawer, so a stack of them publishes distinct metadata views. */
  viewId: string;
  target: DocumentBodyTarget;
  routeProjectId: string | undefined;
  routeTaskId: string | undefined;
  /**
   * An exact revision opened from a task's surface. When that task wrote it,
   * the drawer is the review drawer and comments go to the task's coordinator;
   * otherwise the shared revision view below.
   */
  review?: { task: ReviewTask; revision: DocumentRevisionUncRef };
  onClose: () => void;
}) {
  const slugs = useProjectSlugs();
  const { status: directoryStatus, retry } = useProjectDirectory();
  const resolved = resolveDocumentDrawerTarget(target, routeProjectId, slugs, directoryStatus);

  if (resolved.state !== "ready" && resolved.state !== "revision") {
    return (
      <RefDrawerContent
        className={UNC_REF_DRAWER_CONTENT_CLASS}
        data-testid="document-drawer"
        header={<DocumentFallbackHeader slot={NO_SLOT} />}
      >
        {/* Pending loads as the document it will be, top-aligned where the
            editor will land; the other states are centred messages. */}
        {resolved.state === "pending" ? (
          <DocumentSkeleton data-testid={UNRESOLVED_TESTID.pending} />
        ) : (
          <div
            className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-8 text-center text-13 text-t3"
            data-testid={UNRESOLVED_TESTID[resolved.state]}
          >
            {resolved.state === "error" ? (
              <>
                <p>{DOCUMENT_DRAWER_COPY.error}</p>
                <Button size="sm" variant="outline" onClick={retry}>
                  Retry
                </Button>
              </>
            ) : null}
            {resolved.state === "unavailable" ? <p>{DOCUMENT_DRAWER_COPY.unavailable}</p> : null}
          </div>
        )}
      </RefDrawerContent>
    );
  }

  const contextual = inheritDocumentRouteTaskContext(
    target,
    resolved.projectId,
    routeProjectId,
    routeTaskId,
  );

  // The drawer has no rail to put facts in, so the panel it shares with the
  // document page rides under the header as a collapsed disclosure. Same
  // component, so the two never drift.
  const liveSlot: DocumentHeaderSlot = {
    belowHeader: <DocumentMetaPanel viewId={viewId} variant="drawer" />,
  };
  const body = (
    <RefDrawerContent className={UNC_REF_DRAWER_CONTENT_CLASS} data-testid="document-drawer">
      {contextual.revisionId && contextual.documentId ? (
        // The view's body owns scrolling, so its header and comment bar stay in view.
        <DocumentHeaderSlotContext.Provider value={EXACT_REVISION_SLOT}>
          <div className="flex min-h-0 flex-1 flex-col">
            <ExactRevisionView
              projectId={resolved.projectId}
              actingTaskId={contextual.actingTaskId}
              documentId={contextual.documentId}
              revisionId={contextual.revisionId}
            />
          </div>
        </DocumentHeaderSlotContext.Provider>
      ) : resolved.state === "ready" ? (
        // A flex column, not a scroller: the editor's own body scrolls, so its
        // header and its bottom row (comment bar or Save row) stay in view.
        <DocumentHeaderSlotContext.Provider value={liveSlot}>
          <div className="flex min-h-0 flex-1 flex-col">
            <DocumentEditor
              viewId={viewId}
              projectId={resolved.projectId}
              accountSlug={resolved.accountSlug}
              projectSlug={resolved.projectSlug}
              documentId={contextual.documentId}
              seq={contextual.seq}
              actingTaskId={contextual.actingTaskId}
              onDeleted={onClose}
              onSaved={onClose}
            />
          </div>
        </DocumentHeaderSlotContext.Provider>
      ) : null}
    </RefDrawerContent>
  );
  if (review && contextual.revisionId && contextual.documentId) {
    return (
      <RevisionReviewBody
        task={review.task}
        revision={review.revision}
        fallback={body}
        onClose={onClose}
      />
    );
  }
  return body;
}

/** An exact revision against the one before it; revision 1 has nothing before it. */
export function revisionReviewTarget(revision: DocumentRevisionUncRef): DocumentDiffTarget {
  const { projectSlug, documentSequence } = revision;
  return {
    kind: "revision_diff",
    documentRef: formatDocumentRef(projectSlug, documentSequence),
    fromRef:
      revision.revision > 1
        ? formatDocumentRevisionRef(projectSlug, documentSequence, revision.revision - 1)
        : null,
    toRef: formatDocumentRevisionRef(projectSlug, documentSequence, revision.revision),
  };
}

/**
 * The review drawer for an exact revision, diffed from the revision before it
 * (a first revision stands alone). The server answers `NOT_FOUND` unless the
 * task wrote that revision, and then the read-only revision renders instead.
 */
function RevisionReviewBody({
  task,
  revision,
  fallback,
  onClose,
}: {
  task: ReviewTask;
  revision: DocumentRevisionUncRef;
  fallback: ReactNode;
  onClose: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <DocumentDiffDrawerContent
      projectId={task.projectId}
      taskId={task.taskId}
      target={revisionReviewTarget(revision)}
      expanded={expanded}
      onExpandedChange={setExpanded}
      onClose={onClose}
      onUnavailable={fallback}
    />
  );
}
