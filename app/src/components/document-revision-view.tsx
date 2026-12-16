"use client";

import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { History } from "lucide-react";
import { DocumentSkeleton } from "@/components/document-skeleton";
import {
  DocumentFallbackHeader,
  documentRefOfRevision,
  useDocumentHeaderSlot,
} from "@/components/document-header-slot";
import { RefHeader } from "@/components/ref-header/ref-header";
import { CreateTaskFromCommentsDialog } from "@/components/create-task-from-comments-dialog";
import { DocumentProviderDetailsView } from "@/components/document-provider-details";
import { DocumentSectionStrip } from "@/components/document-section-strip";
import { PlanReview, type PlanComment, type PlanReviewHandle } from "@/components/plan-review";
import { trpc } from "@/components/providers";
import { useRegionCommentActions } from "@/components/comments/use-region-comment-actions";
import { CommentBar } from "@/components/comments/comment-bar";
import { SurfaceNoteField } from "@/components/comments/surface-note-field";
import {
  CommentLayerProvider,
  useCommentLayer,
  useCommentLayerScope,
} from "@/components/comments/comment-layers";
import { useCommentActionModEnter, useReviewRoot } from "@/hooks/use-review-root";
import { isBlankMarkdown } from "@/lib/blank-markdown";
import { ScrollArea } from "@/components/ui/scroll-area";
import type { MilkdownComposerHandle } from "@/components/milkdown-editor";
import {
  CommentProseProvider,
  CommentUploadsProvider,
  useCommentUploadGate,
} from "@/components/inline-comment";
import { Badge } from "@/components/ui/badge";
import { useComposerUploadOwnership } from "@/hooks/use-composer-upload-ownership";
import type { AppRouter } from "@/server/trpc/router";
import type { inferRouterOutputs } from "@trpc/server";

type ExactRevision = inferRouterOutputs<AppRouter>["document"]["revision"];

/** What the view reads from a revision. `document.get`'s result satisfies it too. */
export type DocumentRevisionSnapshot = Pick<
  ExactRevision,
  "title" | "body" | "backing" | "access" | "retention" | "resultRef"
>;

export interface DocumentRevisionViewProps {
  projectId: string;
  documentId: string;
  revisionId: string;
  actingTaskId?: string;
  /**
   * The revision already loaded by the caller: the current one, which
   * `document.get` returned. Given, the view renders it without a fetch.
   */
  snapshot?: DocumentRevisionSnapshot;
  /** This is the document's current revision: no "Historical revision" badge. */
  current?: boolean;
  /** Rendered at the header's right end (the Edit button). */
  action?: ReactNode;
  /** Rendered under the header, above the body. */
  notice?: ReactNode;
  /**
   * Called when the first comment is added, so the host can hold this exact
   * revision: a live write must not swap the body out from under the comments.
   */
  onFirstComment?: () => void;
}

export function DocumentRevisionView({
  projectId,
  documentId,
  revisionId,
  actingTaskId,
  snapshot,
  current = false,
  action,
  notice,
  onFirstComment,
}: DocumentRevisionViewProps) {
  const revision = trpc.document.revision.useQuery(
    {
      projectId,
      documentId,
      revisionId,
      ...(actingTaskId ? { actingTaskId } : {}),
    },
    { enabled: snapshot === undefined },
  );
  const slot = useDocumentHeaderSlot();
  const data = snapshot ?? revision.data;
  // A revision picked inside a document that is already up, page or drawer:
  // the column loads as a skeleton of itself, not as a page that is absent.
  if (snapshot === undefined && revision.isLoading) {
    return (
      <>
        {slot ? <DocumentFallbackHeader slot={slot} /> : null}
        <DocumentSkeleton />
      </>
    );
  }
  if (!data) {
    return (
      <>
        {slot ? <DocumentFallbackHeader slot={slot} /> : null}
        <p role="alert" className="p-6 text-sm text-destructive">
          {revision.error?.message ?? "Revision not found"}
        </p>
      </>
    );
  }
  return (
    <LoadedRevision
      key={data.resultRef}
      projectId={projectId}
      actingTaskId={actingTaskId}
      snapshot={data}
      current={current}
      action={action}
      notice={notice}
      onFirstComment={onFirstComment}
    />
  );
}

function LoadedRevision({
  projectId,
  actingTaskId,
  snapshot,
  current,
  action,
  notice,
  onFirstComment,
}: {
  projectId: string;
  actingTaskId?: string;
  snapshot: DocumentRevisionSnapshot;
  current: boolean;
  action?: ReactNode;
  notice?: ReactNode;
  onFirstComment?: () => void;
}) {
  const [comments, setComments] = useState<PlanComment[]>([]);
  const [, setEditingId] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [note, setNote] = useState("");
  const [body, setBody] = useState<HTMLDivElement | null>(null);
  const noteEditorRef = useRef<MilkdownComposerHandle | null>(null);
  const noteRef = useRef(note);
  const reviewRef = useRef<PlanReviewHandle | null>(null);
  const uploads = useCommentUploadGate();
  const pinnedRef = useRef(false);
  const pinRevision = useCallback(() => {
    if (pinnedRef.current) return;
    pinnedRef.current = true;
    onFirstComment?.();
  }, [onFirstComment]);
  const changeNote = useCallback<typeof setNote>(
    (update) => {
      if (typeof update === "function" || update.trim()) pinRevision();
      setNote(update);
    },
    [pinRevision],
  );
  const commentActions = useRegionCommentActions(setComments, setEditingId);
  // The comments are this view's state, so their uploads belong to this instance.
  const instanceId = useId();
  const uploadOwnership = useComposerUploadOwnership(`document-revision:${instanceId}`, {
    storage: "page",
  });
  const addUploads = useCallback(
    (ids: string[]) => {
      uploadOwnership?.add(ids);
    },
    [uploadOwnership],
  );
  // An open selection comment holds its uploads until it is added or dropped.
  const holdText = useCallback(
    (read: () => string) => uploadOwnership?.holdText(read) ?? (() => undefined),
    [uploadOwnership],
  );
  const commentsRef = useRef(comments);
  useEffect(() => {
    commentsRef.current = comments;
    noteRef.current = note;
  });
  // The comments the open create dialog consumes. Their bodies still cite a
  // pill removed from the brief, so they do not hold uploads at settlement.
  const consumedRef = useRef<ReadonlySet<string>>(new Set());
  const consumedNoteRef = useRef<string | null>(null);
  const heldNoteText = useCallback(() => {
    const live = noteEditorRef.current?.getMarkdown() ?? noteRef.current;
    return live === consumedNoteRef.current ? "" : live;
  }, []);
  useEffect(() => holdText(heldNoteText), [holdText, heldNoteText]);
  const trackCreate = useCallback(
    async (brief: string, send: () => Promise<boolean>) => {
      if (!uploadOwnership) return send();
      return uploadOwnership.track(brief, send, () =>
        [
          ...commentsRef.current
            .filter((comment) => !consumedRef.current.has(comment.id))
            .map((comment) => comment.body),
          heldNoteText(),
        ].join("\n\n"),
      );
    },
    [uploadOwnership, heldNoteText],
  );
  const filledCount = comments.filter((comment) => comment.body.trim().length > 0).length;
  const addComment = useCallback(
    (comment: PlanComment) => {
      pinRevision();
      commentActions.add(comment);
    },
    [pinRevision, commentActions],
  );
  const setOpen = (open: boolean) => {
    if (!open) {
      consumedRef.current = new Set();
      consumedNoteRef.current = null;
    }
    setCreateOpen(open);
  };
  // `typed` is the note field's submitted Markdown, newer than `note`.
  const openCreate = (typed?: string) => {
    if (uploads.uploading) return;
    const liveNote = typed ?? noteEditorRef.current?.getMarkdown() ?? note;
    const filled = commentsRef.current.some((comment) => comment.body.trim().length > 0);
    if (!filled && isBlankMarkdown(liveNote)) return;
    setNote(liveNote);
    reviewRef.current?.close();
    consumedRef.current = new Set(comments.map((comment) => comment.id));
    consumedNoteRef.current = liveNote;
    setCreateOpen(true);
  };
  // Cmd/Ctrl+Enter on the revision, or the note's submit shortcut, opens
  // Create task once no comment, list, picker or the dialog is open.
  const { root: reviewRoot, rootRef: reviewRootRef } = useReviewRoot();
  const layers = useCommentLayerScope();
  const slot = useDocumentHeaderSlot();
  useCommentLayer(createOpen, layers);
  const { runPrimary, onRootKeyDown } = useCommentActionModEnter(reviewRoot, layers.isOpen, {
    run: openCreate,
    blocked: uploads.uploading || createOpen,
  });

  return (
    <CommentUploadsProvider value={uploads.report}>
      <CommentProseProvider value={{ projectId, taskId: actingTaskId, onUploaded: addUploads }}>
        <CommentLayerProvider value={layers}>
          <article
            ref={reviewRootRef}
            tabIndex={-1}
            onKeyDown={onRootKeyDown}
            className="flex min-h-0 min-w-0 flex-1 flex-col outline-none"
            data-testid="document-revision-view"
          >
            {slot ? (
              <>
                <RefHeader
                  surface="drawer"
                  kind="document"
                  kindLabel="Document"
                  title={
                    <span data-testid="document-view-title">
                      {snapshot.title || "Untitled document"}
                    </span>
                  }
                  lead={current ? undefined : <History className="size-4 text-t3" aria-hidden />}
                  badges={
                    current ? undefined : <Badge variant="secondary">Historical revision</Badge>
                  }
                  // A live drawer names the document while it shows the current
                  // revision, and the exact revision it holds otherwise.
                  refValue={
                    current && !slot.exactRevision
                      ? documentRefOfRevision(snapshot.resultRef)
                      : snapshot.resultRef
                  }
                  actions={action}
                >
                  {/* The body's sections, standing on the header's bottom rule. */}
                  <DocumentSectionStrip content={body} className="absolute bottom-0 left-4" />
                </RefHeader>
                {slot.belowHeader}
              </>
            ) : (
              // Same box as the editor's header, so switching to Edit moves nothing.
              <header className="relative flex items-center gap-2 border-b border-line px-5 py-4">
                {current ? null : <History className="size-4 shrink-0 text-t3" aria-hidden />}
                <h1
                  className="min-w-0 flex-1 truncate text-16 font-semibold text-t1"
                  data-testid="document-view-title"
                >
                  {snapshot.title}
                </h1>
                {current ? null : <Badge variant="secondary">Historical revision</Badge>}
                {action}
                {/* The body's sections, standing on the divider under the title. */}
                <DocumentSectionStrip content={body} className="absolute bottom-0 left-4" />
              </header>
            )}
            {notice}

            <ScrollArea className="min-h-0 flex-1">
              <div className="flex flex-col gap-4 py-5 pr-5 pl-8">
                {!current && snapshot.backing.kind === "provider" ? (
                  <div data-testid="document-provider-exact-details">
                    <DocumentProviderDetailsView
                      provider={snapshot.backing}
                      access={snapshot.access}
                      retention={snapshot.retention}
                    />
                  </div>
                ) : null}
                {/* The revision's body, rendered once as one document: a revision is
            the body verbatim, so there is nothing to split it into. */}
                {/* Unboxed, like the Plan view. The 32px left gutter leaves the
                  comment rail its own lane beside the text. */}
                <div ref={setBody} data-testid="document-revision-body">
                  <PlanReview
                    ref={reviewRef}
                    onEditComment={commentActions.edit}
                    onRemoveComment={commentActions.remove}
                    uploadGate={uploads}
                    content={snapshot.body}
                    projectId={projectId}
                    taskId={actingTaskId}
                    comments={comments}
                    onAddComment={addComment}
                    onUploaded={addUploads}
                    holdText={holdText}
                    returnFocus={reviewRoot}
                  />
                </div>
              </div>
            </ScrollArea>
            <CommentBar
              className="px-5"
              items={[...comments]
                .filter((comment) => comment.quote.trim())
                .sort((a, b) => (a.line ?? Infinity) - (b.line ?? Infinity))
                .map((comment, index) => ({
                  id: comment.id,
                  number: index + 1,
                  label: comment.body || "New comment",
                  detail: comment.quote,
                }))}
              onReveal={(id) => {
                reviewRef.current?.reveal(id);
              }}
              onClear={() => {
                reviewRef.current?.close();
                setComments([]);
                setEditingId(null);
              }}
              disabled={createOpen}
              uploading={uploads.uploading}
              surfaceNote={
                <div onInputCapture={pinRevision}>
                  <SurfaceNoteField
                    value={note}
                    onChange={changeNote}
                    composerRef={noteEditorRef}
                    onBlur={changeNote}
                    onSubmit={runPrimary}
                    disabled={createOpen}
                  />
                </div>
              }
              action={{
                label: "Create task",
                count: filledCount,
                "data-testid": "document-comments-create-task",
                disabled: uploads.uploading || createOpen || (filledCount === 0 && !note.trim()),
                onClick: () => {
                  openCreate();
                },
              }}
            />

            <CreateTaskFromCommentsDialog
              open={createOpen}
              onOpenChange={setOpen}
              projectId={projectId}
              documentTitle={snapshot.title}
              revisionRef={snapshot.resultRef}
              comments={[...comments, ...(note.trim() ? [{ quote: "", body: note }] : [])]}
              trackSubmit={trackCreate}
              onCreated={() => {
                setComments([]);
                setEditingId(null);
                setNote("");
              }}
            />
          </article>
        </CommentLayerProvider>
      </CommentProseProvider>
    </CommentUploadsProvider>
  );
}
