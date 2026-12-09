"use client";

import { useState } from "react";
import { PendingPingDot } from "@/components/status-dot";
import { Check, GitMerge, ShieldCheck, ShieldX } from "lucide-react";
import {
  SplitButton,
  type SplitButtonAction,
  type SplitButtonItem,
} from "@/components/ui/split-button";
import { useCancelValidation } from "@/hooks/use-cancel-validation";
import { useResultReview, type ResultReviewTarget } from "@/hooks/use-result-review";
import { useTaskDetailReadiness } from "@/hooks/use-task-detail-readiness";
import { useValidationRequestPending } from "@/hooks/use-validation-request-pending";
import type { ResultTaskView } from "@/server/engine/results/task-view";

/**
 * The status line's Result control. The primary opens the Result drawer; the
 * upward menu takes the decision in place (Approve, Accept, Accept and merge)
 * and holds the code validation pass. From the click, the same button names
 * the decision ("Accepting the Result", "Merging the Result") with a spinner,
 * in the same amber, until the Result leaves review and the button goes away:
 * a local mark covers the outbox write, then the queued command carries it.
 * A Validate click spins the primary at once: the request's pending state is
 * shared per task (`useValidationRequestPending`) until the refetched
 * validation slice shows the pass, then `codeReviewing` takes over. While the
 * pass runs, the menu also cancels its round; Accept stays hidden meanwhile
 * for a Result that owes a pull request (`memberAcceptBlock`).
 */
type Decision = "approve" | "accept" | "accept_and_merge";

export function ResultReviewStatusButton({
  projectId,
  taskId,
  result,
  reviewTarget,
  codeValidateItem,
  codeReviewing,
  onSettled,
  onOpen,
}: {
  projectId: string;
  taskId: string;
  result: ResultTaskView;
  reviewTarget: ResultReviewTarget;
  /** The validation pass for this Result; null when no validator or repo. */
  codeValidateItem: SplitButtonAction | null;
  /** A Result pass is queued or running. */
  codeReviewing: boolean;
  /** Refetches the task detail after a validation cancel. */
  onSettled: () => Promise<void>;
  onOpen: () => void;
}) {
  const readiness = useTaskDetailReadiness(projectId, taskId);
  const validationRequested = useValidationRequestPending(taskId, { kind: "result" });
  const validating = codeReviewing || validationRequested;
  const attempt = result.attempts.find((candidate) => candidate.id === reviewTarget.attemptId);
  const { review, submitDecision, pendingCommand } = useResultReview({
    projectId,
    taskId,
    result,
    attempt,
    reviewTarget,
    // Accept and merge read no roster; only the validation retry does.
    context: null,
  });

  // The decision clicked whose command is still being written to the outbox.
  const [sending, setSending] = useState<Decision | null>(null);
  const queued =
    pendingCommand?.kind === "reviewResult" ? pendingCommand.payload.decision : sending;
  const merging =
    result.mergePending || queued === "accept_and_merge" || queued === "accept_merge_and_publish";
  const accepting = !merging && (queued !== null || (attempt?.documentApplicationPending ?? false));
  const inFlight = merging || accepting;

  const decisionsAvailable =
    !inFlight &&
    readiness.actionsConfirmed &&
    !review.isPending &&
    attempt !== undefined &&
    reviewTarget.acceptAction !== null;
  const cancelValidation = useCancelValidation({ projectId, taskId, onSettled });
  // The running pass's round on the attempt under review: what a cancel names.
  const cancelRoundId =
    codeReviewing &&
    (attempt?.validation.status === "running" || attempt?.validation.status === "pending")
      ? attempt.validation.roundId
      : null;
  const canMerge = result.canMemberAcceptAndMerge && attempt?.publication.state === "designated";
  const decide = (decision: Decision) => () => {
    setSending(decision);
    void submitDecision(decision).finally(() => {
      setSending(null);
    });
  };
  const items: SplitButtonItem[] = inFlight
    ? []
    : [
        ...(decisionsAvailable && result.canMemberApprove
          ? [
              {
                key: "approve",
                label: "Approve",
                icon: Check,
                onSelect: decide("approve"),
                testId: "status-result-approve",
              },
            ]
          : []),
        ...(decisionsAvailable && result.canMemberAccept
          ? [
              {
                key: "accept",
                // Publishing to Canvas needs the drawer's destination picker.
                label: result.canMemberAcceptAndPublish ? "Accept, skip Canvas" : "Accept",
                icon: Check,
                onSelect: decide("accept"),
                testId: "status-result-accept",
              },
            ]
          : []),
        ...(decisionsAvailable && canMerge
          ? [
              {
                key: "accept_and_merge",
                label: "Accept and merge",
                icon: GitMerge,
                onSelect: decide("accept_and_merge"),
                testId: "status-result-accept-and-merge",
              },
            ]
          : []),
        ...(codeValidateItem ? [{ ...codeValidateItem, icon: ShieldCheck }] : []),
        ...(cancelRoundId !== null
          ? [
              {
                key: "cancel-result-validation",
                label: "Cancel validation",
                icon: ShieldX,
                onSelect: () => {
                  cancelValidation.cancel(cancelRoundId, {
                    targetKind: "result",
                    resultId: result.id,
                    attemptId: reviewTarget.attemptId,
                  });
                },
                disabled: !readiness.actionsConfirmed || cancelValidation.isPending,
                testId: "status-cancel-result-validation",
              },
            ]
          : []),
      ];

  // A running code pass leaves the next move with the validator: neutral.
  const attention = !validating || inFlight;
  return (
    <SplitButton
      size="sm"
      variant="outline"
      tone={attention ? "attention" : undefined}
      primaryLabel={
        <>
          {attention && !inFlight && <PendingPingDot />}
          {merging ? "Merging the Result" : accepting ? "Accepting the Result" : "Review result"}
        </>
      }
      primaryPending={inFlight || validating}
      onPrimary={onOpen}
      items={items}
      testIdPrefix="result-review-open"
    />
  );
}
