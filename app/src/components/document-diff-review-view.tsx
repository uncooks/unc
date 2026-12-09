"use client";

import {
  FieldDiffSection,
  RenderedFieldDiffSection,
} from "@/components/diff-review/field-diff-section";

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";

import { CommentBar } from "@/components/comments/comment-bar";
import { SurfaceNoteField } from "@/components/comments/surface-note-field";
import type { MilkdownComposerHandle } from "@/components/milkdown-editor";
import { isBlankMarkdown } from "@/lib/blank-markdown";
import { ChangeRail } from "@/components/diff-review/change-rail";
import { DocumentScalarChanges } from "@/components/document-scalar-changes";
import { DocumentSectionStrip } from "@/components/document-section-strip";
import { CommentCard } from "@/components/comments/comment-card";
import {
  getChangeKey,
  type ChangeData,
  type DiffRevealRequest,
  type DiffPaneComment,
} from "@/components/diff-review/diff-pane";
import {
  CommentUploadsProvider,
  useCommentProse,
  useCommentUploadGate,
  type CommentSaveOptions,
} from "@/components/inline-comment";
import type { PlanComment, PlanReviewHandle } from "@/components/plan-review";
import { ScrollArea } from "@/components/ui/scroll-area";
import { useKeyboardInset } from "@/hooks/use-keyboard-inset";
import { useIsNarrow } from "@/hooks/use-mobile";
import { useCommentActionModEnter, useReviewRoot } from "@/hooks/use-review-root";
import { CommentLayerProvider, useCommentLayerScope } from "@/components/comments/comment-layers";
import {
  boundedCommentQuote,
  documentBodyCommentAnchor,
  filledDocumentDiffComments,
  type DocumentDiffCommentDraft,
} from "@/lib/document-diff-client";
import type { BrowserDocumentDiffRead } from "@/server/engine/document-diff-reads";
import type { ContentMode } from "@/components/content-mode-switcher";

export type DocumentDiff = BrowserDocumentDiffRead;

/**
 * Where the drafted comments go. The view owns drafting; the host decides.
 * `submit` resolves true when the comments were accepted, and the view drops
 * exactly those drafts. `held` reads the drafts as they stand when the host
 * settles its uploads.
 */
export interface DocumentDiffReviewSubmitter {
  pending: boolean;
  note: string;
  feedback: DocumentDiffFeedbackDraft;
  submit: (
    comments: DocumentDiffCommentDraft[],
    feedback: string,
    held: () => readonly DocumentDiffCommentDraft[],
  ) => Promise<boolean>;
}

interface DocumentDiffFeedbackDraft {
  value: string;
  onChange: Dispatch<SetStateAction<string>>;
  composerRef: RefObject<MilkdownComposerHandle | null>;
}

/** Preserve the editor's live text when switching to a body without comments. */
function DocumentDiffFeedbackField({
  draft,
  onSubmit,
  disabled,
}: {
  draft: DocumentDiffFeedbackDraft;
  onSubmit: (text: string) => void;
  disabled: boolean;
}) {
  const latest = useRef(draft);
  useLayoutEffect(() => {
    latest.current = draft;
  });
  useLayoutEffect(
    () => () => {
      const { value, onChange, composerRef } = latest.current;
      const live = composerRef.current?.getMarkdown();
      if (live !== undefined && live !== value) onChange(live);
    },
    [],
  );
  return (
    <SurfaceNoteField {...draft} onBlur={draft.onChange} onSubmit={onSubmit} disabled={disabled} />
  );
}

export { DOCUMENT_DIFF_NO_CHANGES_COPY } from "@/lib/document-diff-copy";

/**
 * The web drawer has something to compare: an earlier snapshot and at least
 * one changed field. Only then does it offer the changes | old | new switcher
 * and the expanded line diff; otherwise the body is the new snapshot alone.
 */
export function documentDiffComparable(diff: Pick<DocumentDiff, "from" | "fields">): boolean {
  return diff.from !== null && diff.fields.length > 0;
}

/** What the web drawer asks its host to show so a navigated comment can mount. */
export interface DocumentDiffViewRequest {
  expanded: boolean;
  mode?: ContentMode;
}

/**
 * The view's upload gate, published to the host: true means an editor still
 * holds an upload and the host must not unmount it (mode switch, expand).
 */
export interface DocumentDiffSwitchGuard {
  current: (() => boolean) | null;
}

/** The body a view draws. `lines` is the expanded line diff. */
type BodyView = "lines" | "diff" | ContentMode;

type CommentEdit = { id: string; where: "anchor"; focus?: boolean } | null;

function commentContext(comment: DocumentDiffCommentDraft): string {
  const quote = comment.quote.trim() ? comment.quote : "blank line";
  return `${comment.field}: ${quote}`;
}

/**
 * DOM id of a comment's anchor. `scope` is the view's own id, so two documents
 * on one page with a draft at the same line or field keep separate anchors.
 */
function commentAnchorId(scope: string, commentId: string): string {
  return `document-diff-${scope}-comment-${commentId}`;
}

/**
 * One document diff with inline comment drafting in the web drawer;
 * `submitter` decides where comments go.
 */
export function DocumentDiffReviewView({
  diff,
  expanded,
  mode = "new",
  onRequestView,
  switchGuardRef,
  submitter,
  onSubmitted,
  projectId,
  taskId,
  holdText,
  onCleared,
}: {
  diff: DocumentDiff;
  /** Collapsed renders the body as marked-up markdown; line comments need the expanded diff. */
  expanded: boolean;
  /** The web drawer's collapsed body: the rendered diff, the old or the new snapshot. */
  mode?: ContentMode;
  /**
   * The host switches expansion and mode when navigation targets a comment the
   * current body does not render (line comments live in the expanded diff,
   * selection comments in New).
   */
  onRequestView?: (view: DocumentDiffViewRequest) => void;
  /** Receives the view's upload gate; hosts consult it before unmounting the body. */
  switchGuardRef?: DocumentDiffSwitchGuard;
  /** Scope for links inside the rendered body. */
  projectId?: string;
  taskId?: string;
  submitter: DocumentDiffReviewSubmitter;
  /** A submit was accepted. A drawer host closes itself here. */
  onSubmitted?: () => void;
  /** Holds an open selection comment's live text for the host's upload ownership. */
  holdText?: (read: () => string) => () => void;
  /** Clear emptied the batch; runs after the editors that held its text close. */
  onCleared?: () => void;
}) {
  const scope = useId();
  // The focusable root: the keyboard lands here when a comment closes, and a
  // Cmd/Ctrl+Enter no field consumed sends the batch. Only a `send` view
  // submits from the root.
  const { root, rootRef, refocusRoot } = useReviewRoot();
  const onSubmittedRef = useRef(onSubmitted);
  const onClearedRef = useRef(onCleared);
  useEffect(() => {
    onSubmittedRef.current = onSubmitted;
    onClearedRef.current = onCleared;
  });
  // Counts Clear presses; the effect it drives runs after the child editors'
  // effects, so their held text is already empty.
  const [clears, setClears] = useState(0);
  useEffect(() => {
    if (clears > 0) onClearedRef.current?.();
  }, [clears]);
  const isNarrow = useIsNarrow();
  const kbInset = useKeyboardInset();
  const [comments, setComments] = useState<DocumentDiffCommentDraft[]>([]);
  const commentsRef = useRef(comments);
  useEffect(() => {
    commentsRef.current = comments;
  });
  const [editing, setEditing] = useState<CommentEdit>(null);
  const [revealRequest, setRevealRequest] = useState<
    (DiffRevealRequest & { commentId: string }) | null
  >(null);
  const revealCounter = useRef(0);
  const [navigatorOnlyId, setNavigatorOnlyId] = useState<string | null>(null);
  const [sendPending, setSendPending] = useState(false);
  // Uploads into any comment field. Send waits for them.
  // `holdSwitch` keeps an editor with an upload in flight open until it saves.
  const uploadGate = useCommentUploadGate();
  const { uploading, report: reportUpload, holdSwitch } = uploadGate;
  // While the batch sends, every card is read-only and its Save waits: a send
  // that lands closes the view, and an edit made meanwhile was not in it.
  const pending = submitter.pending || sendPending;
  const prose = useCommentProse();
  const reviewRef = useRef<PlanReviewHandle | null>(null);
  const [fieldsRoot, setFieldsRoot] = useState<HTMLDivElement | null>(null);
  /** Where the body field renders, for the section strip. */
  const [bodyRoot, setBodyRoot] = useState<HTMLDivElement | null>(null);
  // The new snapshot unless there is something to compare, then the line
  // diff when expanded and the host's mode when collapsed.
  const comparable = documentDiffComparable(diff);
  const view: BodyView = !comparable
    ? "new"
    : expanded
      ? "lines"
      : mode === "changes"
        ? "diff"
        : mode;
  const bodyRendered = view !== "lines";
  // Comments are taken in New and in the expanded review; the diff and the old
  // snapshot are for reading.
  const commentUi = view === "new" || view === "lines";
  useEffect(() => {
    if (!switchGuardRef) return;
    switchGuardRef.current = holdSwitch;
    return () => {
      switchGuardRef.current = null;
    };
  }, [holdSwitch, switchGuardRef]);
  const removeComment = useCallback((id: string) => {
    setComments((current) => current.filter((comment) => comment.id !== id));
    setEditing((current) => (current?.id === id ? null : current));
  }, []);

  /** Blank removes the comment, unless a file is still landing into it. */
  const updateComment = useCallback(
    (id: string, body: string, options?: CommentSaveOptions) => {
      const trimmed = body.trim();
      refocusRoot();
      if (!trimmed && !options?.uploading) {
        removeComment(id);
        return;
      }
      setComments((current) =>
        current.map((comment) => (comment.id === id ? { ...comment, body: trimmed } : comment)),
      );
    },
    [removeComment, refocusRoot],
  );

  const addSelectionComment = useCallback((comment: PlanComment) => {
    setComments((current) => [
      ...current,
      {
        id: comment.id,
        field: "body",
        side: "after",
        ...(comment.line === undefined ? {} : { line: comment.line }),
        quote: boundedCommentQuote(comment.quote),
        body: comment.body,
        anchor: "selection",
      },
    ]);
  }, []);
  // The anchored editor reports every keystroke; a blank draft stays until its trash or Clear.
  const editSelectionComment = useCallback((id: string, body: string) => {
    setComments((current) =>
      current.map((comment) => (comment.id === id ? { ...comment, body } : comment)),
    );
  }, []);

  const bodyField = diff.fields.find(
    (field): field is Extract<DocumentDiff["fields"][number], { field: "body" }> =>
      field.field === "body",
  );

  const addBodyComment = useCallback(
    (change: ChangeData) => {
      const anchor = documentBodyCommentAnchor(change);
      if (!anchor || holdSwitch()) return;
      const changeKey = getChangeKey(change);
      const id = `body:${anchor.side}:${String(anchor.line)}:${changeKey}`;
      setComments((current) =>
        current.some((comment) => comment.id === id)
          ? current
          : [
              ...current,
              {
                id,
                field: "body",
                side: anchor.side,
                line: anchor.line,
                quote: change.content === "" ? " " : change.content,
                body: "",
                changeKey,
              },
            ],
      );
      setEditing({ id, where: "anchor", focus: true });
    },
    [holdSwitch],
  );

  /** Opens a saved comment's editor, unless another one is still uploading. */
  const startEditing = useCallback(
    (edit: CommentEdit) => {
      if (holdSwitch()) return;
      setEditing(edit);
    },
    [holdSwitch],
  );

  const orderedComments = useMemo(() => {
    return [...comments].sort((left, right) => (left.line ?? 0) - (right.line ?? 0));
  }, [comments]);

  const bodyComments = useMemo<DiffPaneComment[]>(
    () =>
      orderedComments.flatMap((comment, index) => {
        // A selection draft keeps its source line for the message but is
        // anchored in New, never as a line-diff pin.
        if (comment.line === undefined || comment.anchor === "selection") return [];
        return [
          {
            id: comment.id,
            face: String(index + 1),
            side: "new",
            line: comment.line,
            changeKey: comment.changeKey,
            body: comment.body,
            autoFocus: editing?.id === comment.id && editing.focus === true,
            pending,
            uploading,
            onSave: (body, options) => {
              updateComment(comment.id, body, options);
            },
            onRemove: () => {
              removeComment(comment.id);
            },
            onClose: () => {
              setEditing(null);
              refocusRoot();
            },
          },
        ];
      }),
    [orderedComments, editing, pending, uploading, removeComment, updateComment, refocusRoot],
  );

  // Prev/next change navigation: the diff bodies only.
  const changeRail = comparable && (view === "diff" || view === "lines");
  const filledComments = filledDocumentDiffComments(comments);
  const selectionComments = useMemo<PlanComment[]>(
    () =>
      comments.flatMap((comment) =>
        comment.anchor === "selection"
          ? [
              {
                id: comment.id,
                quote: comment.quote,
                body: comment.body,
                side: comment.side,
                ...(comment.line === undefined ? {} : { line: comment.line }),
              },
            ]
          : [],
      ),
    [comments],
  );
  const submit = (typed?: string) => {
    if (pending || uploading) return;
    const feedback =
      typed ?? submitter.feedback.composerRef.current?.getMarkdown() ?? submitter.feedback.value;
    if (filledComments.length === 0 && isBlankMarkdown(feedback)) return;
    const sent = comments.filter((comment) => comment.body.trim());
    const sentIds = new Set(sent.map((comment) => comment.id));
    setSendPending(true);
    void submitter
      .submit(comments, feedback, () => commentsRef.current)
      .then((accepted) => {
        setSendPending(false);
        if (!accepted) return;
        setComments((current) => current.filter((comment) => !sentIds.has(comment.id)));
        setEditing(null);
        onSubmittedRef.current?.();
      });
  };
  // A line comment, the comment list or a picker open holds the batch.
  const layers = useCommentLayerScope();
  const { runPrimary, onRootKeyDown } = useCommentActionModEnter(
    root,
    layers.isOpen,
    commentUi ? { run: submit, blocked: pending || uploading } : null,
  );

  // Navigation to a comment the current body does not render: the host
  // switches, then the effect below reveals it once that body has mounted.
  const pendingRevealRef = useRef<{ id: string; view: BodyView } | null>(null);
  const requestView = (id: string, target: BodyView): boolean => {
    if (!onRequestView) return false;
    pendingRevealRef.current = { id, view: target };
    onRequestView(target === "lines" ? { expanded: true } : { expanded: false, mode: "new" });
    return true;
  };

  const revealComment = (id: string) => {
    if (holdSwitch()) return;
    const comment = comments.find((candidate) => candidate.id === id);
    if (comment?.anchor === "selection") {
      setRevealRequest(null);
      if (view === "new") {
        setNavigatorOnlyId(null);
        reviewRef.current?.reveal(id);
      } else if (requestView(id, "new")) {
        setNavigatorOnlyId(null);
      } else {
        setNavigatorOnlyId(id);
      }
      return;
    }
    if (comment?.line !== undefined) {
      if (view !== "lines" && !onRequestView) {
        setRevealRequest(null);
        setNavigatorOnlyId(id);
        return;
      }
      setNavigatorOnlyId(null);
      if (view !== "lines") onRequestView?.({ expanded: true });
      setRevealRequest({
        key: `${scope}:body:${String(++revealCounter.current)}`,
        commentId: id,
        side: "new",
        line: comment.line,
      });
      return;
    }
    setNavigatorOnlyId(id);
  };
  const revealCommentRef = useRef(revealComment);
  useEffect(() => {
    revealCommentRef.current = revealComment;
  });
  useEffect(() => {
    const pendingReveal = pendingRevealRef.current;
    if (pendingReveal === null || pendingReveal.view !== view) return;
    pendingRevealRef.current = null;
    revealCommentRef.current(pendingReveal.id);
  }, [view]);

  const batch = commentUi ? (
    <CommentBar
      items={orderedComments.map((comment) => ({
        id: comment.id,
        label: commentContext(comment),
        detail: comment.body,
      }))}
      onClear={() => {
        if (pending || uploading) return;
        setComments([]);
        setEditing(null);
        reviewRef.current?.close();
        setClears((count) => count + 1);
      }}
      onReveal={revealComment}
      disabled={pending}
      uploading={uploading}
      keyboardInset={kbInset}
      surfaceNote={
        <DocumentDiffFeedbackField
          draft={submitter.feedback}
          onSubmit={runPrimary}
          disabled={pending}
        />
      }
      action={{
        label: "Send",
        count: filledComments.length,
        size: "sm",
        disabled:
          pending ||
          uploading ||
          (filledComments.length === 0 && isBlankMarkdown(submitter.feedback.value)),
        onClick: () => {
          submit();
        },
        "data-testid": "document-diff-comments-submit",
      }}
    />
  ) : null;
  const navigatorOnlyComment = comments.find((comment) => comment.id === navigatorOnlyId);
  useEffect(() => {
    if (navigatorOnlyId)
      document
        .getElementById(commentAnchorId(scope, `navigator:${navigatorOnlyId}`))
        ?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [navigatorOnlyId, scope]);

  const content = (
    <div
      ref={rootRef}
      tabIndex={-1}
      data-testid="document-diff-review-root"
      className="relative flex min-h-0 flex-1 flex-col border-t border-line outline-none"
      onKeyDown={onRootKeyDown}
    >
      {/* The body's sections, standing on the divider under the drawer header.
          The line diff renders no headings, so it has none. The translate
          makes the strip a stacking context, so it carries the z-index its
          hover card needs to paint over the scroller below. */}
      <DocumentSectionStrip
        content={bodyRendered ? bodyRoot : null}
        className="absolute -top-px left-3 z-30 -translate-y-full"
      />
      <ScrollArea className="min-h-0 flex-1">
        <div ref={setFieldsRoot} className="space-y-5 p-4">
          {view === "diff" || view === "lines" ? (
            <DocumentScalarChanges fields={diff.fields} />
          ) : null}
          <div ref={setBodyRoot}>
            {view === "old" ? (
              <RenderedFieldDiffSection
                bare
                testId="document-diff-field-body"
                before={diff.from?.body ?? ""}
                after={diff.to.body}
                projectId={projectId}
                taskId={taskId}
                view="before"
              />
            ) : view === "new" ? (
              <RenderedFieldDiffSection
                bare
                testId="document-diff-field-body"
                before={diff.from?.body ?? ""}
                after={diff.to.body}
                projectId={projectId}
                taskId={taskId}
                view="after"
                review={
                  commentUi
                    ? {
                        comments: selectionComments,
                        onAddComment: addSelectionComment,
                        onEditComment: editSelectionComment,
                        onRemoveComment: removeComment,
                        uploadGate,
                        reviewRef,
                        prose,
                        holdText,
                        returnFocus: root,
                        pending,
                      }
                    : undefined
                }
              />
            ) : bodyField && bodyRendered ? (
              <RenderedFieldDiffSection
                bare
                testId="document-diff-field-body"
                before={bodyField.before}
                after={bodyField.after}
                projectId={projectId}
                taskId={taskId}
              />
            ) : bodyField ? (
              <FieldDiffSection
                testId="document-diff-field-body"
                file={{
                  path: "document.md",
                  kind: diff.from === null ? "added" : "modified",
                  diff: bodyField.patch,
                  binary: false,
                  truncated: false,
                }}
                oldSource={bodyField.before}
                viewType={isNarrow ? "unified" : "split"}
                onNeedOldSource={() => undefined}
                comments={commentUi ? bodyComments : []}
                activeCommentId={editing?.id ?? null}
                onCommentActivate={(id) => {
                  startEditing({ id, where: "anchor" });
                }}
                revealRequest={revealRequest}
                onRevealResult={(result) => {
                  if (result.key !== revealRequest?.key) return;
                  if (result.status === "revealed")
                    startEditing({ id: revealRequest.commentId, where: "anchor" });
                  else setNavigatorOnlyId(revealRequest.commentId);
                  setRevealRequest(null);
                }}
                onLineClick={commentUi ? addBodyComment : undefined}
              />
            ) : null}
          </div>
          {commentUi && navigatorOnlyComment ? (
            <div
              key={navigatorOnlyComment.id}
              id={commentAnchorId(scope, `navigator:${navigatorOnlyComment.id}`)}
              data-testid="document-diff-navigator-card"
            >
              <CommentCard
                body={navigatorOnlyComment.body}
                pending={pending}
                uploading={uploading}
                onSave={(body, options) => {
                  updateComment(navigatorOnlyComment.id, body, options);
                }}
                onRemove={() => {
                  removeComment(navigatorOnlyComment.id);
                  setNavigatorOnlyId(null);
                }}
                onClose={() => {
                  setNavigatorOnlyId(null);
                  refocusRoot();
                }}
              />
            </div>
          ) : null}
        </div>
      </ScrollArea>
      {changeRail ? (
        <ChangeRail
          key={bodyRendered ? "rendered" : "lines"}
          content={fieldsRoot}
          mode={bodyRendered ? "rendered" : "lines"}
        />
      ) : null}

      {commentUi ? <p className="shrink-0 px-3 py-2 text-12 text-t3">{submitter.note}</p> : null}
      {batch}
    </div>
  );
  return (
    <CommentUploadsProvider value={reportUpload}>
      <CommentLayerProvider value={layers}>{content}</CommentLayerProvider>
    </CommentUploadsProvider>
  );
}
