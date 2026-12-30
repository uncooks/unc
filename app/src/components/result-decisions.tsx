"use client";

import { errorDetail } from "@/lib/error-text";
import { useTaskDetailReadiness } from "@/hooks/use-task-detail-readiness";

import { useComposerUploadOwnership } from "@/hooks/use-composer-upload-ownership";
import { useRetainTranscriptRow } from "@/contexts/transcript-row-state";
import { useRef, useState, type ReactNode } from "react";
import { trpc } from "@/components/providers";
import { Button } from "@/components/ui/button";
import { ControlHint } from "@/components/ui/control-hint";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  ResultPublicationConfirmation,
  publicationChoiceKey,
  publicationChoiceExpiresAt,
  type PublicationChoice,
} from "@/components/result-publication-confirmation";
import { Check, CheckCheck, GitMerge, Upload } from "lucide-react";
import { CommentBar } from "@/components/comments/comment-bar";
import {
  CommentLayerProvider,
  useCommentLayer,
  useCommentLayerScope,
} from "@/components/comments/comment-layers";
import { useTrayNote } from "@/components/comments/use-tray-note";
import { useReviewRoot } from "@/hooks/use-review-root";
import { SurfaceNoteField } from "@/components/comments/surface-note-field";
import { SplitButton, type SplitButtonItem } from "@/components/ui/split-button";
import { useResultReview, type ResultReviewContextSlice } from "@/hooks/use-result-review";
import type { ResultReviewTarget } from "@/hooks/use-result-review";
import type {
  ResultMergeIssue,
  ResultTaskAttemptView,
  ResultTaskView,
} from "@/server/engine/results/task-view";
import { RESULT_CARD_STATUS_LABELS } from "@/lib/result-card-labels";
import { isBlankMarkdown } from "@/lib/blank-markdown";
import { cn } from "@/lib/utils";

/** A merge issue's message; backticked spans render as code. */
/** Why plain Accept is hidden for a Result that owes a pull request. */
const ACCEPT_AWAITS_COPY: Record<
  NonNullable<ResultTaskView["memberAcceptBlock"]>,
  string | null
> = {
  validation_running: null,
  publication_pending: "Accept becomes available once this Result's pull request is published.",
  publication_failed:
    "Accept needs this Result's pull request; it becomes available once publication succeeds.",
  publication_unavailable:
    "This Result's pull request can't be published from the current repository setup. Request changes so the coordinator resubmits.",
};

export function ResultMergeIssueText({ issue }: { issue: ResultMergeIssue }) {
  return issue.message.split("`").map((part, index) =>
    index % 2 === 1 ? (
      <code key={index} className="font-mono">
        {part}
      </code>
    ) : (
      part
    ),
  );
}

/**
 * The decisions on a Result attempt, in both surfaces that show one: the
 * transcript's submission card and the drawer's panel.
 *
 * Trailing edge, dialog order — the way out first, the affirmative last.
 * Accept and merge is the primary wherever it is offered, carrying its own
 * spinner; the plain decision (Publish, Approve or Accept) then leads its menu,
 * whose spinner follows that review. Without a merge, Publish is the primary
 * document action and library acceptance its menu variant. Request changes
 * sends the feedback from the comment tray.
 */
export function ResultDecisions({
  projectId,
  taskId,
  result,
  attempt,
  reviewTarget,
  context,
  readOnly = false,
  className,
  actionsNotice,
  onClose,
}: {
  projectId: string;
  taskId: string;
  result: ResultTaskView;
  attempt: ResultTaskAttemptView;
  reviewTarget: ResultReviewTarget | null | undefined;
  /** The roster slice the retry controls need; null where the host has none.
   *  Accept and Request changes read no roster. */
  context: ResultReviewContextSlice | null | undefined;
  /** Preserve an open confirmation when the host transitions to history. */
  readOnly?: boolean;
  className?: string;
  /** The host failed to load the actions these buttons depend on: a line of the
   *  decision row, and all that renders where there is no decision to take. */
  actionsNotice?: ReactNode;
  /** Closes the drawer after a review command is persisted on this device. Absent inline. */
  onClose?: () => void;
}) {
  const readiness = useTaskDetailReadiness(projectId, taskId);
  const owner = `result:${result.id}:${attempt.id}`;
  const { root, rootRef } = useReviewRoot();
  const layers = useCommentLayerScope();
  // The feedback lives in the command draft store under `owner`, so its
  // uploads belong to that owner for as long as the page keeps the draft.
  const uploadOwnership = useComposerUploadOwnership(owner, { storage: "page" });
  const preparePublication = trpc.task.prepareResultDocumentPublication.useMutation();
  const [publicationOpening, setPublicationOpening] = useState<{
    nonce: string;
    resultId: string;
    attemptId: string;
    intent: "accept_and_publish" | "accept_merge_and_publish";
    choices: PublicationChoice[];
    selectedKey: string | null;
    preparing: boolean;
    submitting: boolean;
    error: string | null;
  } | null>(null);
  const publicationNonceRef = useRef<string | null>(null);
  // A merge clicked whose command is still being written to the outbox: the
  // queued command, and with it `merging`, lands only after that write.
  const [sendingMerge, setSendingMerge] = useState(false);
  const {
    review,
    changes,
    submitDecision,
    submitChanges: enqueueChanges,
    pendingCommand,
    invalidateResult,
  } = useResultReview({
    projectId,
    taskId,
    result,
    attempt,
    reviewTarget,
    context,
    onAccepted: onClose,
    onChangesRequested: onClose,
    uploadOwnership,
    reopenOnRefusal: onClose !== undefined,
  });

  // A queued decision or a server-side merge keeps the row mounted and inert,
  // so the buttons hold their place while the outcome is still open.
  const merging =
    result.mergePending ||
    sendingMerge ||
    (publicationOpening?.submitting === true &&
      publicationOpening.intent === "accept_merge_and_publish") ||
    (pendingCommand?.kind === "reviewResult" &&
      (pendingCommand.payload.decision === "accept_and_merge" ||
        pendingCommand.payload.decision === "accept_merge_and_publish"));
  // An accepted admission still applying its documents takes no further decision.
  const applyingDocuments = attempt.documentApplicationPending;
  const busy = pendingCommand !== undefined || result.mergePending || applyingDocuments;

  const hasReview = !readOnly && reviewTarget?.attemptId === attempt.id;
  const changesBlocked = !hasReview || !readiness.actionsConfirmed || busy || changes.isPending;
  useCommentLayer(publicationOpening !== null, layers);
  const note = useTrayNote<string>({
    owner,
    field: "feedback",
    root,
    layers,
    blocked: changesBlocked,
    prose: {
      projectId,
      taskId,
      attachesDocuments: true,
      onUploaded: (ids) => {
        uploadOwnership?.add(ids);
      },
    },
    discardUploads: (ids) => {
      void uploadOwnership?.discardUploaded(ids);
    },
    prepare: (markdown) =>
      isBlankMarkdown(markdown) ? { kind: "empty" } : { kind: "submit", payload: markdown },
    limits: (markdown) =>
      markdown.trim().length > 8192 ? "Feedback must be 8,192 characters or fewer." : null,
    submit: (markdown) => {
      void enqueueChanges(markdown).catch(() => undefined);
    },
  });
  useRetainTranscriptRow(note.focused || note.uploading);

  // Validation never disables Accept: accepting cancels a running round.
  const acceptDisabled =
    readOnly ||
    !readiness.actionsConfirmed ||
    busy ||
    review.isPending ||
    !reviewTarget?.acceptAction;
  const canMerge = result.canMemberAcceptAndMerge && attempt.publication.state === "designated";
  const canPublish =
    !readOnly && result.canMemberAcceptAndPublish && attempt.id === result.currentAttemptId;
  const publicationUnavailable =
    acceptDisabled ||
    !canPublish ||
    (publicationOpening !== null &&
      (publicationOpening.resultId !== result.id || publicationOpening.attemptId !== attempt.id));
  const closePublication = () => {
    publicationNonceRef.current = null;
    setPublicationOpening(null);
  };
  const loadPublication = async (nonce: string, resultId: string, attemptId: string) => {
    setPublicationOpening((current) =>
      current?.nonce === nonce ? { ...current, preparing: true, error: null } : current,
    );
    try {
      const choices = await preparePublication.mutateAsync({
        projectId,
        taskId,
        resultId,
        attemptId,
        provider: "slack",
        requestNonce: nonce,
      });
      if (publicationNonceRef.current !== nonce) return;
      setPublicationOpening((current) =>
        current?.nonce === nonce
          ? {
              ...current,
              choices,
              preparing: false,
              selectedKey:
                current.selectedKey &&
                choices.some((choice) => publicationChoiceKey(choice) === current.selectedKey)
                  ? current.selectedKey
                  : choices.length === 1 && choices[0]
                    ? publicationChoiceKey(choices[0])
                    : null,
              error: choices.length ? null : "No destinations are available. Try again.",
            }
          : current,
      );
    } catch (error) {
      if (publicationNonceRef.current !== nonce) return;
      setPublicationOpening((current) =>
        current?.nonce === nonce
          ? {
              ...current,
              preparing: false,
              error: `Couldn't load destinations: ${errorDetail(error)}`,
            }
          : current,
      );
    }
  };
  const openPublication = (intent: "accept_and_publish" | "accept_merge_and_publish") => {
    if (acceptDisabled || !canPublish || publicationNonceRef.current !== null) return;
    const nonce = crypto.randomUUID();
    publicationNonceRef.current = nonce;
    setPublicationOpening({
      nonce,
      resultId: result.id,
      attemptId: attempt.id,
      intent,
      choices: [],
      selectedKey: null,
      preparing: true,
      submitting: false,
      error: null,
    });
    void loadPublication(nonce, result.id, attempt.id);
  };
  const confirmPublication = async () => {
    const opening = publicationOpening;
    const choice = opening?.choices.find(
      (candidate) => publicationChoiceKey(candidate) === opening.selectedKey,
    );
    if (
      !opening ||
      !choice ||
      opening.resultId !== result.id ||
      opening.attemptId !== attempt.id ||
      opening.preparing ||
      opening.submitting ||
      acceptDisabled ||
      !canPublish ||
      !Number.isFinite(publicationChoiceExpiresAt(choice)) ||
      publicationChoiceExpiresAt(choice) <= Date.now()
    )
      return;
    setPublicationOpening({ ...opening, submitting: true, error: null });
    const saved = await submitDecision(opening.intent, {
      documentPublication: choice.documentPublication,
    });
    if (publicationNonceRef.current !== opening.nonce) return;
    if (saved) closePublication();
    else
      setPublicationOpening((current) =>
        current?.nonce === opening.nonce
          ? {
              ...current,
              submitting: false,
              error: "Not published. The notification shows why the decision was not sent.",
            }
          : current,
      );
  };
  // A plain accept is withheld while the Result's documents wait on its merge;
  // Publish is a plain accept too, so it needs the same allowance.
  const canAccept = result.canMemberAccept;
  const canPublishOnAccept = canPublish && canAccept;
  // The decision without the merge: Publish, then a goal child's Approve, then
  // plain Accept.
  const plain: "publish" | "approve" | "accept" | null = canPublishOnAccept
    ? "publish"
    : result.canMemberApprove
      ? "approve"
      : canAccept
        ? "accept"
        : null;
  // Accept and merge is the primary wherever it is offered; the plain decision
  // then leads its menu. Null leaves Request changes alone.
  const primary: "publish" | "approve" | "accept" | "accept_and_merge" | null = canMerge
    ? "accept_and_merge"
    : plain;
  const acceptMenu: SplitButtonItem[] = [
    // The plain decision the merge displaced.
    ...(primary === "accept_and_merge" && plain === "publish"
      ? [
          {
            key: "publish",
            label: "Publish",
            icon: Upload,
            onSelect: () => {
              openPublication("accept_and_publish");
            },
            testId: "result-publish",
          },
        ]
      : []),
    ...(primary === "accept_and_merge" && plain === "approve"
      ? [
          {
            key: "approve",
            label: "Approve",
            icon: Check,
            onSelect: () => {
              void submitDecision("approve");
            },
            testId: "result-approve",
          },
        ]
      : []),
    ...(primary === "accept_and_merge" && plain === "accept"
      ? [
          {
            key: "accept",
            label: "Accept",
            icon: Check,
            onSelect: () => {
              void submitDecision("accept");
            },
            testId: "result-accept",
          },
        ]
      : []),
    // Accepts a conversation checkpoint and closes the task on it.
    ...(plain === "accept" && result.canMemberAcceptAndClose
      ? [
          {
            key: "accept_and_close",
            label: "Accept and close task",
            icon: CheckCheck,
            onSelect: () => {
              void submitDecision("accept", { closeTask: true });
            },
            testId: "result-accept-and-close",
          },
        ]
      : []),
    ...(plain === "publish"
      ? [
          {
            key: "accept",
            label: "Accept, skip Canvas",
            icon: Check,
            onSelect: () => {
              void submitDecision("accept");
            },
            testId: "result-accept-skip-canvas",
          },
        ]
      : []),
    // Its own guard: a merge-only Result (no plain Accept) can still publish.
    ...(canMerge && canPublish
      ? [
          {
            key: "accept_merge_and_publish",
            label: "Accept, merge and publish to Canvas",
            icon: Upload,
            onSelect: () => {
              openPublication("accept_merge_and_publish");
            },
            testId: "result-accept-merge-publish",
          },
        ]
      : []),
  ];

  // No decision to take here: only a notice can still render.
  const noDecision =
    !publicationOpening &&
    (readOnly || (reviewTarget?.attemptId !== attempt.id && !result.mergeIssue));
  // A running validation already shows its spinner, so it adds no line here.
  const acceptAwaits =
    result.memberAcceptBlock === null ? null : ACCEPT_AWAITS_COPY[result.memberAcceptBlock];
  // The decision this Result withholds until its pull request exists: its
  // button, disabled, with the reason on it. The split button lists only what
  // can run now, so this one stands beside it.
  const withheld =
    noDecision || readOnly || attempt.id !== result.currentAttemptId
      ? null
      : acceptAwaits !== null
        ? {
            label: "Accept",
            icon: Check,
            reason: acceptAwaits,
            testId: "result-accept-blocked",
            reasonTestId: "result-accept-awaits-publication",
          }
        : result.memberAcceptBlock === null && result.memberMergeAwaitsPublication
          ? {
              label: "Accept and merge",
              icon: GitMerge,
              reason:
                result.memberMergeAwaitsPublication === "failed"
                  ? "Accept and merge needs this Result's pull request; it becomes available once publication succeeds."
                  : "Accept and merge becomes available once this Result's pull request is published.",
              testId: "result-accept-and-merge-blocked",
              reasonTestId: "result-merge-awaits-publication",
            }
          : null;
  const decisionButtons =
    noDecision || readOnly || primary === null ? null : (
      <SplitButton
        // A new primary decision is a new control: a designation landing
        // while Accept holds focus must not let Enter send a merge.
        key={primary}
        // The decision awaits the member: the attention tone, as on the
        // status line's Review result.
        variant="outline"
        tone="attention"
        primaryLabel={
          primary === "publish"
            ? "Publish"
            : primary === "approve"
              ? "Approve"
              : primary === "accept"
                ? "Accept"
                : "Accept and merge"
        }
        primaryIcon={
          primary === "publish" ? Upload : primary === "accept_and_merge" ? GitMerge : Check
        }
        onPrimary={() => {
          if (primary === "publish") openPublication("accept_and_publish");
          else if (primary === "accept_and_merge") {
            setSendingMerge(true);
            void submitDecision(primary).finally(() => {
              setSendingMerge(false);
            });
          } else void submitDecision(primary);
        }}
        items={acceptMenu}
        primaryPending={primary === "accept_and_merge" ? merging : review.isPending && !merging}
        primaryDisabled={acceptDisabled}
        menuPending={primary === "accept_and_merge" ? review.isPending && !merging : merging}
        testIdPrefix={
          primary === "publish"
            ? "result-publish"
            : primary === "approve"
              ? "result-approve"
              : primary === "accept"
                ? "result-accept"
                : "result-accept-and-merge"
        }
      />
    );
  const applicationIssue =
    readOnly || attempt.id !== result.currentAttemptId ? null : attempt.documentApplicationIssue;
  const mergeRejection =
    !readOnly && result.mergeIssue?.kind === "rejected" ? result.mergeIssue : null;
  const hasNotices = Boolean(applicationIssue) || mergeRejection !== null;
  const hasButtons = withheld !== null || decisionButtons !== null;
  // One row: what went wrong with the last decision on the left, the decisions
  // on the right. A notice takes the row alone where there is no decision.
  const decisionRow =
    actionsNotice || hasNotices || hasButtons ? (
      <>
        {actionsNotice}
        {hasNotices ? (
          <div className="flex min-w-0 grow flex-col gap-1 text-13 @min-[360px]:basis-64">
            {applicationIssue ? (
              <p role="status" className="text-t2" data-testid="result-document-application-issue">
                {applicationIssue}
              </p>
            ) : null}
            {mergeRejection ? (
              <p role="alert" className="text-destructive" data-testid="result-merge-rejected">
                <ResultMergeIssueText issue={mergeRejection} />
              </p>
            ) : null}
          </div>
        ) : null}
        {hasButtons ? (
          <div className="flex max-w-full flex-wrap items-center justify-end gap-2">
            {withheld ? (
              <ControlHint
                hint={withheld.reason}
                role="status"
                testId={withheld.reasonTestId}
                focusLabel={withheld.label}
              >
                {(describedBy) => (
                  <Button
                    variant="outline"
                    disabled
                    aria-describedby={describedBy}
                    data-testid={withheld.testId}
                  >
                    <withheld.icon aria-hidden />
                    {withheld.label}
                  </Button>
                )}
              </ControlHint>
            ) : null}
            {decisionButtons}
          </div>
        ) : null}
      </>
    ) : null;
  if (noDecision)
    return decisionRow ? (
      <div className={cn("flex flex-wrap items-center justify-end gap-2", className)}>
        {decisionRow}
      </div>
    ) : null;
  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      onKeyDown={note.onRootKeyDown}
      className={cn("flex flex-col gap-2", className)}
      data-testid="result-decisions"
    >
      {hasReview ? (
        <CommentLayerProvider value={layers}>
          <CommentBar
            verb="request-changes"
            disabledReason={note.disabledReason}
            surfaceNote={
              <SurfaceNoteField
                {...note.fieldProps}
                ariaLabel="Requested changes"
                placeholder="What needs to change?"
                required
                disabled={changesBlocked}
                offerJoinableRoles
              />
            }
            action={{
              disabled: changesBlocked || note.empty || note.uploading,
              pending: changes.isPending,
              "data-testid": "result-request-changes-submit",
              "data-uploading": note.uploading ? "true" : undefined,
              onClick: note.runPrimary,
            }}
            decisions={decisionRow}
          />
        </CommentLayerProvider>
      ) : decisionRow ? (
        <div className="flex flex-wrap items-center justify-end gap-2">{decisionRow}</div>
      ) : null}
      <Dialog
        open={publicationOpening !== null}
        onOpenChange={(open) => {
          if (!open && !publicationOpening?.submitting) closePublication();
        }}
      >
        <DialogContent
          className="max-h-[85dvh] min-w-0 overflow-y-auto sm:max-w-lg"
          showCloseButton={!publicationOpening?.submitting}
          aria-describedby={undefined}
        >
          <DialogHeader>
            <DialogTitle data-testid="result-publication-title">
              {publicationOpening?.intent === "accept_merge_and_publish"
                ? "Merge and publish to Canvas"
                : "Publish to Canvas"}
            </DialogTitle>
          </DialogHeader>
          {publicationOpening ? (
            <ResultPublicationConfirmation
              choices={publicationOpening.choices}
              selectedKey={publicationOpening.selectedKey}
              preparing={publicationOpening.preparing}
              submitting={publicationOpening.submitting}
              disabled={publicationUnavailable}
              error={publicationOpening.error}
              merging={publicationOpening.intent === "accept_merge_and_publish"}
              onSelect={(key) => {
                setPublicationOpening((current) =>
                  current ? { ...current, selectedKey: key, error: null } : current,
                );
              }}
              onRetryPreparation={(fresh = false) => {
                if (publicationUnavailable) {
                  closePublication();
                  void invalidateResult();
                  return;
                }
                void invalidateResult().then(() => {
                  const nonce = fresh ? crypto.randomUUID() : publicationOpening.nonce;
                  publicationNonceRef.current = nonce;
                  setPublicationOpening((current) =>
                    current
                      ? { ...current, nonce, choices: [], selectedKey: null, error: null }
                      : current,
                  );
                  void loadPublication(
                    nonce,
                    publicationOpening.resultId,
                    publicationOpening.attemptId,
                  );
                });
              }}
              onCancel={closePublication}
              onConfirm={() => {
                void confirmPublication();
              }}
            />
          ) : null}
        </DialogContent>
      </Dialog>
      <div className="sr-only" aria-live="polite">
        {merging
          ? "Merging"
          : applyingDocuments
            ? RESULT_CARD_STATUS_LABELS.document_application_pending
            : busy || review.isPending || changes.isPending
              ? "Result action in progress"
              : ""}
      </div>
    </div>
  );
}
