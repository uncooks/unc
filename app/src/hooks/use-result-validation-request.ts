"use client";

import { useCallback, useRef } from "react";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import { useTaskDetailReadiness } from "@/hooks/use-task-detail-readiness";
import {
  confirmValidationSlice,
  useValidationRequestPending,
} from "@/hooks/use-validation-request-pending";
import {
  sameValidationRequest,
  validationOwnersRefusal,
  validationRequestFromSnapshot,
  type ValidationRequest,
} from "@/lib/task-state/validation-request";

interface ResultValidationSnapshot {
  taskState: object | null | undefined;
  workflow?: { coordinatorRoleId: string | null } | null;
  defaultValidatorRoleId: string | null;
  agents: readonly { id: number; roleId: string; wireName: string; executionGeneration: number }[];
}

/**
 * Starts a manual validation pass on the current Result attempt from the chat
 * status line ("Validate code" / "Validate result"). An ambiguous failure (no
 * data, no shape) keeps the command id, so a second click is the SAME command.
 *
 * `isPending` covers the click through `onSettled` (which must refetch
 * `task.validationSlice`), the Result drawer's view of the attempt, and a
 * post-admission slice read (`confirmValidationSlice`). It is shared per task
 * with the drawer's retries (`useValidationRequestPending`), so the spinner
 * hands straight over to `codeReviewing`.
 */
export function useResultValidationRequest({
  projectId,
  taskId,
  snapshot,
  currentResult,
  noun,
  onSettled,
}: {
  projectId: string;
  taskId: string;
  snapshot: ResultValidationSnapshot | null | undefined;
  currentResult: { id: string; currentAttemptId: string | null } | null;
  /** "Code" or "Result", for the refusal toasts. */
  noun: string;
  /** Refetches the host's projections, `task.validationSlice` included. */
  onSettled: () => Promise<void>;
}): { request: () => void; isPending: boolean } {
  const readiness = useTaskDetailReadiness(projectId, taskId);
  const attemptRef = useRef<{ request: ValidationRequest; commandId: string } | null>(null);
  const utils = trpc.useUtils();
  const pending = useValidationRequestPending(taskId, { kind: "result" });
  const mutation = trpc.task.requestValidation.useMutation({
    onSuccess: async (_data, variables) => {
      const admittedAt = Date.now();
      attemptRef.current = null;
      toast.success("Validation requested");
      const target = variables.request.target;
      await Promise.all([
        onSettled(),
        // The Result drawer reads this attempt's validation from its own view.
        target.kind === "result_attempt"
          ? utils.project.getResultView.invalidate({ projectId, resultId: target.resultId })
          : undefined,
      ]);
      await confirmValidationSlice(utils, { projectId, taskId }, admittedAt);
    },
    onError: (e) => {
      if (e.data != null || e.shape != null) {
        attemptRef.current = null;
        void onSettled();
      }
      toast.error(e.message);
    },
  });
  const request = useCallback(() => {
    if (
      !readiness.canRetryResult ||
      !readiness.canControlAgents ||
      !readiness.isSliceConfirmed("task.validationSlice")
    )
      return;
    const state = snapshot?.taskState;
    const coordinatorRoleId = snapshot?.workflow?.coordinatorRoleId;
    if (!state || !coordinatorRoleId) {
      toast.error(
        `${noun} validation can't start: ${!state ? "task state hasn't loaded yet" : "this task's workflow has no coordinator role"}`,
      );
      return;
    }
    const target = currentResult?.currentAttemptId
      ? {
          kind: "result_attempt" as const,
          resultId: currentResult.id,
          attemptId: currentResult.currentAttemptId,
        }
      : null;
    if (!target) {
      toast.error(
        `${noun} validation can't start: ${currentResult ? `Result ${currentResult.id} has no current attempt` : "no Result has been submitted yet"}`,
      );
      return;
    }
    const next = validationRequestFromSnapshot({
      target,
      coordinatorRoleId,
      validatorRoleId: snapshot.defaultValidatorRoleId,
      agents: snapshot.agents,
    });
    if (!next) {
      toast.error(
        `${noun} validation can't start: ${
          validationOwnersRefusal({
            coordinatorRoleId,
            validatorRoleId: snapshot.defaultValidatorRoleId,
            agents: snapshot.agents,
          }) ?? "validation owners are missing"
        }`,
      );
      return;
    }
    if (!attemptRef.current || !sameValidationRequest(attemptRef.current.request, next)) {
      attemptRef.current = { request: next, commandId: crypto.randomUUID() };
    }
    const attempt = attemptRef.current;
    mutation.mutate({
      projectId,
      taskId,
      kind: "result",
      request: attempt.request,
      commandId: attempt.commandId,
    });
  }, [mutation, projectId, snapshot, taskId, currentResult, readiness, noun]);
  return { request, isPending: mutation.isPending || pending };
}
