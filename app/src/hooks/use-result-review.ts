"use client";

import { errorDetail } from "@/lib/error-text";
import { isBlankMarkdown } from "@/lib/blank-markdown";
import type { ComposerUploadOwnership } from "@/lib/composer-upload-ownership";
import type { ResultDocumentPublicationRef } from "@/server/db/json-types";
import { useTaskDetailReadiness } from "@/hooks/use-task-detail-readiness";
import { useRef } from "react";
import { useCommandDraftStore } from "@/components/command-draft-provider";
import { useTaskCommand } from "@/hooks/use-task-command";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import type { ResultTaskAttemptView, ResultTaskView } from "@/server/engine/results/task-view";
import type { TaskAvailableAction } from "@/lib/task-state/presentation-dto";
import {
  sameValidationRequest,
  validationRequestFromSnapshot,
  type ValidationRequest,
} from "@/lib/task-state/validation-request";
import { confirmValidationSlice } from "@/hooks/use-validation-request-pending";

export type ResultReviewDecision =
  | "accept"
  | "approve"
  | "accept_and_merge"
  | "accept_and_publish"
  | "accept_merge_and_publish";

export interface ResultDecisionOptions {
  /** Immutable selection returned by the authenticated confirmation flow. */
  documentPublication: ResultDocumentPublicationRef;
}

/** Accept and close: a plain accept that also closes a conversation-checkpoint task. */
export interface ResultAcceptAndCloseOptions {
  closeTask: true;
}

export interface ResultReviewTarget {
  resultId: string;
  attemptId: string;
  action: TaskAvailableAction;
  acceptAction: TaskAvailableAction | null;
}

/**
 * The snapshot fields a Result decision reads: the assess mode that gates a
 * validation retry, and the roster and default validator role that name a
 * manual validation round's coordinator and validator. Structural on purpose (the same shape
 * `validationRequestFromSnapshot` consumes) — every host already holds a
 * snapshot or `useTaskHeavySlices` data whose shape satisfies it.
 */
export interface ResultReviewContextSlice {
  taskState: { assessMode: string };
  workflow: { coordinatorRoleId: string } | null;
  defaultValidatorRoleId: string | null;
  agents: readonly {
    id: number;
    roleId: string;
    wireName: string;
    executionGeneration: number;
    instanceIndex?: number;
  }[];
}

/**
 * The Result decision brain, shared by every surface that can act on an
 * attempt: the drawer's `ResultPanel` and the transcript's submission card.
 *
 * Decisions enqueue exact-owner commands. Slice evidence settles the local
 * status; validation and publication retries keep their own mutations.
 */
export function useResultReview({
  projectId,
  taskId,
  result,
  attempt,
  reviewTarget,
  context,
  onAccepted,
  onChangesRequested,
  uploadOwnership,
  reopenOnRefusal = false,
}: {
  projectId: string;
  taskId: string;
  result: ResultTaskView;
  /** The attempt every decision targets. Undefined only in the degenerate
   *  no-attempt render, where every control is inert. */
  attempt: ResultTaskAttemptView | undefined;
  reviewTarget: ResultReviewTarget | null | undefined;
  /** `useTaskHeavySlices` data or an equivalent snapshot slice; null while loading. */
  context: ResultReviewContextSlice | null | undefined;
  /** Fired when an Accept decision is persisted on this device. */
  onAccepted?: () => void;
  reopenOnRefusal?: boolean;
  onChangesRequested?: () => void;
  uploadOwnership?: ComposerUploadOwnership | null;
}) {
  const readiness = useTaskDetailReadiness(projectId, taskId);
  const utils = trpc.useUtils();
  const invalidateResult = async (): Promise<void> => {
    await Promise.all([
      utils.task.snapshot.invalidate({ projectId, taskId }),
      utils.task.resultSlice.invalidate({ projectId, taskId }),
      utils.project.getResultView.invalidate({ projectId, resultId: result.id }),
    ]);
  };
  const owner = `result:${result.id}:${attempt?.id ?? "none"}`;
  const command = useTaskCommand(projectId, taskId, "result", owner);
  const drafts = useCommandDraftStore();
  const validationRequestRef = useRef<{ request: ValidationRequest; commandId: string } | null>(
    null,
  );

  // A parked review keeps its decisions; another validation pass needs the
  // coordinator awake, so the retry control waits for the review to resume.
  const reviewLive = context?.taskState.assessMode === "deliverable";

  const review = {
    isPending: command.persisting || command.entries.some((entry) => entry.kind === "reviewResult"),
  };
  const changes = {
    isPending:
      command.persisting || command.entries.some((entry) => entry.kind === "submitReviewComments"),
  };
  // Awaited after a validation retry, so the retry's `isPending` lasts until
  // the attempt's refreshed status and review show the admitted pass.
  const invalidateValidation = async (): Promise<void> => {
    const admittedAt = Date.now();
    await Promise.all([
      invalidateResult(),
      utils.task.validationSlice.invalidate({ projectId, taskId }),
      utils.task.getValidationTarget.invalidate({ projectId, taskId }),
    ]);
    await confirmValidationSlice(utils, { projectId, taskId }, admittedAt);
  };
  const retryValidation = trpc.task.requestValidation.useMutation({
    onSuccess: async () => {
      validationRequestRef.current = null;
      toast.success("Validation started");
      await invalidateValidation();
    },
    onError: (error) => {
      void invalidateResult();
      toast.error(error.message);
    },
  });
  const retryUnavailableValidation = trpc.task.retryResultValidation.useMutation({
    onSuccess: async (response) => {
      toast.success(
        response.status === "started" ? "Validation started" : "Validation unavailable",
      );
      await invalidateValidation();
    },
    onError: (error) => {
      void invalidateResult();
      toast.error(error.message);
    },
  });

  const retryCurrentValidation = () => {
    if (!readiness.canRetryResult) return;
    const coordinatorRoleId = context?.workflow?.coordinatorRoleId;
    if (!attempt || !context || !coordinatorRoleId || attempt.id !== result.currentAttemptId) {
      toast.error(
        `Validation can't be retried: ${
          !attempt
            ? `Result ${result.id} has no attempt to validate`
            : !context
              ? "task state hasn't loaded yet"
              : !coordinatorRoleId
                ? "this task's workflow has no coordinator role"
                : `attempt ${attempt.id} is no longer current (current: ${result.currentAttemptId ?? "none"})`
        }`,
      );
      return;
    }
    const request = validationRequestFromSnapshot({
      target: { kind: "result_attempt", resultId: result.id, attemptId: attempt.id },
      coordinatorRoleId,
      validatorRoleId: context.defaultValidatorRoleId,
      agents: context.agents,
    });
    if (!request) {
      retryUnavailableValidation.mutate({
        projectId,
        taskId,
        resultId: result.id,
        attemptId: attempt.id,
        commandId: crypto.randomUUID(),
      });
      return;
    }
    if (
      !validationRequestRef.current ||
      !sameValidationRequest(validationRequestRef.current.request, request)
    ) {
      validationRequestRef.current = { request, commandId: crypto.randomUUID() };
    }
    retryValidation.mutate({
      projectId,
      taskId,
      kind: "result",
      request: validationRequestRef.current.request,
      commandId: validationRequestRef.current.commandId,
    });
  };

  function submitDecision(decision: "approve" | "accept" | "accept_and_merge"): Promise<boolean>;
  function submitDecision(
    decision: "accept_and_publish" | "accept_merge_and_publish",
    options: ResultDecisionOptions,
  ): Promise<boolean>;
  function submitDecision(
    decision: "accept",
    options: ResultAcceptAndCloseOptions,
  ): Promise<boolean>;
  function submitDecision(
    decision: ResultReviewDecision,
    rawOptions?: ResultDecisionOptions | ResultAcceptAndCloseOptions,
  ): Promise<boolean> {
    const closeTask = rawOptions !== undefined && "closeTask" in rawOptions;
    const options =
      rawOptions !== undefined && !("closeTask" in rawOptions) ? rawOptions : undefined;
    const blocked = !readiness.actionsConfirmed
      ? readiness.unconfirmed(["task.actions"])
      : !attempt
        ? `Result ${result.id} has no attempt to decide on`
        : !reviewTarget?.acceptAction
          ? `accept is not offered for attempt ${attempt.id}`
          : null;
    if (blocked !== null || !attempt || !reviewTarget?.acceptAction) {
      toast.error(`Result decision not sent: ${blocked ?? "no review target"}`);
      return Promise.resolve(false);
    }
    const publishing = decision === "accept_and_publish" || decision === "accept_merge_and_publish";
    const merging = decision === "accept_and_merge" || decision === "accept_merge_and_publish";
    if (closeTask && decision !== "accept") {
      toast.error("Accept and close takes a plain accept.");
      return Promise.resolve(false);
    }
    if (
      (options && "publishToCanvas" in options) ||
      (publishing ? !options?.documentPublication : options !== undefined)
    ) {
      toast.error("Publishing requires an explicit confirmed destination.");
      return Promise.resolve(false);
    }
    if (command.pending) {
      toast.error("Result decision not sent: a previous decision is still being sent");
      return Promise.resolve(false);
    }
    return command
      .enqueue(
        "reviewResult",
        {
          projectId,
          taskId,
          resultId: result.id,
          attemptId: attempt.id,
          decision,
          ...(options?.documentPublication
            ? {
                documentPublication: {
                  provider: options.documentPublication.provider,
                  requestId: options.documentPublication.requestId,
                },
              }
            : {}),
          ...(merging && attempt.publication.state === "designated"
            ? { resultPublicationId: attempt.publication.designation.id }
            : {}),
          ...(closeTask ? { closeTask: true as const } : {}),
          action: reviewTarget.acceptAction,
        },
        merging ? "Merging…" : closeTask ? "Accepted and closed" : "Accepted",
        undefined,
        reopenOnRefusal ? { reopen: attempt.ref } : undefined,
        { draftFields: [] },
      )
      .then((saved) => {
        if (saved.ok) onAccepted?.();
        return saved.ok;
      })
      .catch((error) => {
        toast.error(`Could not queue this Result decision: ${errorDetail(error)}`);
        return false;
      });
  }

  /** Resolves true once the change request is persisted on this device. */
  const submitChanges = (feedback: string): Promise<boolean> => {
    const trimmed = feedback.trim();
    if (
      !readiness.actionsConfirmed ||
      isBlankMarkdown(trimmed) ||
      trimmed.length > 8192 ||
      reviewTarget?.attemptId !== attempt?.id ||
      !reviewTarget ||
      !attempt
    ) {
      return Promise.resolve(false);
    }
    if (command.pending || drafts.trayNotes.isUploading(owner)) return Promise.resolve(false);
    drafts.set(owner, "feedback", feedback);
    const send = async () => {
      const saved = await command.enqueue(
        "submitReviewComments",
        {
          projectId,
          taskId,
          resultReview: {
            resultId: reviewTarget.resultId,
            attemptId: reviewTarget.attemptId,
            action: reviewTarget.action,
          },
          scope: "task",
          comments: [],
          feedback: trimmed,
        },
        "Changes requested",
        undefined,
        reopenOnRefusal ? { reopen: attempt.ref } : undefined,
        { draftFields: ["feedback"] },
      );
      return saved.ok;
    };
    const persist = uploadOwnership
      ? uploadOwnership.track(trimmed, send, () => drafts.trayNotes.readLive(owner, "feedback"))
      : send();
    return persist.then((saved) => {
      if (saved) onChangesRequested?.();
      return saved;
    });
  };

  return {
    reviewLive,
    pendingCommand: command.entries.at(-1),
    discardCommand: command.discard,
    review,
    changes,
    retryValidation,
    retryUnavailableValidation,
    retryCurrentValidation,
    submitDecision,
    submitChanges,
    invalidateResult,
  };
}
