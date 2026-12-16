"use client";

import { errorText } from "@/lib/error-text";
import { useCallback, useEffect, useId, useMemo, useRef } from "react";
import { toast } from "sonner";

import {
  DocumentDiffReviewView,
  type DocumentDiff,
  type DocumentDiffSwitchGuard,
  type DocumentDiffViewRequest,
} from "@/components/document-diff-review-view";
import type { ContentMode } from "@/components/content-mode-switcher";
import { CommentProseProvider } from "@/components/inline-comment";
import { useCommandDraftState, useCommandDraftStore } from "@/components/command-draft-provider";
import {
  documentDiffCommentsRequest,
  resolveDocumentDiffCommentAttempt,
  type DocumentDiffCommentDraft,
} from "@/lib/document-diff-client";
import type { ResultCommandAttempt } from "@/lib/result-command-attempt";
import { trpc } from "@/components/providers";
import { useComposerUploadOwnership } from "@/hooks/use-composer-upload-ownership";
import type { MilkdownComposerHandle } from "@/components/milkdown-editor";

export { DOCUMENT_DIFF_NO_CHANGES_COPY } from "@/components/document-diff-review-view";

/** The web drawer's document diff: comments go to the coordinator through tRPC. */
export function DocumentDiffReview({
  projectId,
  taskId,
  diff,
  expanded,
  mode,
  onRequestView,
  switchGuardRef,
  onSubmitted,
}: {
  projectId: string;
  taskId: string;
  diff: DocumentDiff;
  expanded: boolean;
  /** The drawer's collapsed body; New when the host has no switcher. */
  mode?: ContentMode;
  onRequestView?: (view: DocumentDiffViewRequest) => void;
  switchGuardRef?: DocumentDiffSwitchGuard;
  /** The comments reached the coordinator. A drawer host closes itself here. */
  onSubmitted?: () => void;
}) {
  // The drafts are the view's state, so their uploads belong to this instance.
  const instanceId = useId();
  const owner = `document-diff:${taskId}:${instanceId}`;
  const drafts = useCommandDraftStore();
  const uploadOwnership = useComposerUploadOwnership(owner, {
    storage: "page",
  });
  const proseScope = useMemo(
    () => ({
      projectId,
      taskId,
      onUploaded: (ids: string[]) => {
        uploadOwnership?.add(ids);
      },
      attachesDocuments: true,
    }),
    [projectId, taskId, uploadOwnership],
  );
  const holdText = useCallback(
    (read: () => string) => uploadOwnership?.holdText(read) ?? (() => undefined),
    [uploadOwnership],
  );
  const [feedback, setFeedback] = useCommandDraftState(owner, "feedback", "");
  const feedbackRef = useRef<MilkdownComposerHandle | null>(null);
  const feedbackValue = useRef(feedback);
  useEffect(() => {
    feedbackValue.current = feedback;
  }, [feedback]);
  const liveFeedback = useCallback(
    () => feedbackRef.current?.getMarkdown() ?? feedbackValue.current,
    [],
  );
  useEffect(() => holdText(liveFeedback), [holdText, liveFeedback]);
  const discardUploads = useCallback(() => {
    void uploadOwnership?.discardAll();
  }, [uploadOwnership]);
  // Closing the drawer drops the drafts, so their uploads go too. The microtask
  // runs after every editor in the closing tree has unregistered its held text;
  // a send still in flight keeps its reservation.
  useEffect(
    () => () => {
      drafts.discard(owner);
      queueMicrotask(() => void uploadOwnership?.discardAll());
    },
    [drafts, owner, uploadOwnership],
  );
  const commandRef = useRef<ResultCommandAttempt | null>(null);
  const mutation = trpc.document.submitDiffComments.useMutation();
  const { mutateAsync } = mutation;

  const submit = useCallback(
    async (
      comments: DocumentDiffCommentDraft[],
      feedback: string,
      held: () => readonly DocumentDiffCommentDraft[],
    ): Promise<boolean> => {
      const context = {
        projectId,
        taskId,
        target: diff.target,
        ...(diff.resultAttemptRef === undefined ? {} : { resultAttemptRef: diff.resultAttemptRef }),
      };
      commandRef.current = resolveDocumentDiffCommentAttempt(
        commandRef.current,
        context,
        comments,
        () => crypto.randomUUID(),
        feedback,
      );
      const request = documentDiffCommentsRequest(
        context,
        comments,
        commandRef.current.commandId,
        feedback,
      );
      const commandId = request.commandId;
      drafts.set(owner, "feedback", feedback);
      const captured = drafts.capture(
        owner,
        commandId,
        {},
        request.feedback === undefined ? [] : ["feedback"],
      );
      const outcome = { undelivered: false };
      const send = async () => {
        const result = await mutateAsync(request);
        outcome.undelivered = result.undelivered === "task_closed";
        return true;
      };
      const bodies = (drafts: readonly DocumentDiffCommentDraft[], note: string) =>
        [...drafts.map((draft) => draft.body), note].join("\n\n");
      try {
        await (uploadOwnership
          ? uploadOwnership.track(bodies(comments, feedback), send, () =>
              bodies(held(), liveFeedback()),
            )
          : send());
      } catch (error) {
        // Keep the command identity. A timeout can happen after the durable event
        // commits, and the server deduplicates the retry by this exact id/hash.
        drafts.forget(commandId);
        toast.error(errorText(error, "Comments were not sent"));
        return false;
      }
      commandRef.current = null;
      drafts.settle(commandId, captured);
      if (outcome.undelivered)
        toast.info(
          "Comments recorded. The task is closed, so the coordinator will not receive them",
        );
      else toast.success("Comments sent to the coordinator");
      return true;
    },
    [
      diff.resultAttemptRef,
      diff.target,
      drafts,
      owner,
      mutateAsync,
      projectId,
      taskId,
      uploadOwnership,
      liveFeedback,
    ],
  );

  const note = diff.resultAttemptRef
    ? "Review feedback only. The Result remains pending and is not rejected."
    : "Review feedback only. Sending comments does not change document or Result state.";

  return (
    <CommentProseProvider value={proseScope}>
      <DocumentDiffReviewView
        diff={diff}
        expanded={expanded}
        mode={mode}
        onRequestView={onRequestView}
        switchGuardRef={switchGuardRef}
        projectId={projectId}
        taskId={taskId}
        submitter={{
          pending: mutation.isPending,
          note,
          feedback: { value: feedback, onChange: setFeedback, composerRef: feedbackRef },
          submit,
        }}
        onSubmitted={onSubmitted}
        holdText={holdText}
        onCleared={discardUploads}
      />
    </CommentProseProvider>
  );
}
