"use client";

import { useCallback } from "react";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import {
  confirmValidationSlice,
  useValidationRequestPending,
} from "@/hooks/use-validation-request-pending";
import { onClientCacheReset } from "@/lib/client-cache/generation";
import {
  goalPlanValidationRequestFromSnapshot,
  sameValidationRequest,
  validationOwnersRefusal,
  validationRequestFromSnapshot,
  type ManualValidationRequest,
} from "@/lib/task-state/validation-request";

interface PlanValidationSnapshot {
  taskState: object | null | undefined;
  workflow?: { coordinatorRoleId: string | null } | null;
  defaultValidatorRoleId: string | null;
  goalPlanValidatorRoleId: string | null;
  agents: readonly { id: number; roleId: string; wireName: string; executionGeneration: number }[];
}

/**
 * Starts a manual validation pass on one pending Plan. Shared by the plan
 * panel and the chat status line so both send the same request under the same
 * command identity rules: an ambiguous failure (no data, no shape) keeps the
 * command id, so a second click — from either surface, after either remounts —
 * is the SAME command rather than a second pass.
 *
 * `isPending` covers the click through `onSettled`, which must refetch
 * `task.validationSlice`, so a host's spinner hands straight over to the
 * pass's own validating state. It is shared per Plan across surfaces
 * (`useValidationRequestPending`): a request sent from the status line spins
 * the approval view's control too.
 *
 * Manual passes ignore `validationEffort`: the dial bounds the automatic gates
 * only, so callers offer this past the budget and with effort `off`.
 */
interface PlanValidationAttempt {
  request: ManualValidationRequest;
  commandId: string;
  /** The Plan's pass ids the validation slice showed when the id was minted. */
  knownPassIds: ReadonlySet<string>;
}

/**
 * The open request identity per task and Plan, held only while its outcome is
 * unknown to the client. It outlives the controls: the status line's button
 * unmounts when the approval view opens and the approval view unmounts when
 * it closes, and a retry after a lost response from either surface must reuse
 * the command id the server may already have admitted. It does not outlive
 * the signed-in principal: the client-cache reset on sign-in and sign-out
 * clears it.
 */
const openAttempts = new Map<string, PlanValidationAttempt>();
const attemptKey = (taskId: string, planId: string) => `${taskId}\u0000${planId}`;
onClientCacheReset(() => {
  openAttempts.clear();
});

/**
 * The attempt to send: the open one while nothing settled it, else a fresh id.
 * A pass on this Plan the slice did not show at mint time is the authoritative
 * outcome (ours, or one that replaced it), so a later click is a new request.
 */
function attemptFor(
  key: string,
  request: ManualValidationRequest,
  passIds: readonly string[],
): PlanValidationAttempt {
  const open = openAttempts.get(key);
  if (
    open &&
    sameValidationRequest(open.request, request) &&
    passIds.every((id) => open.knownPassIds.has(id))
  ) {
    return open;
  }
  const attempt = { request, commandId: crypto.randomUUID(), knownPassIds: new Set(passIds) };
  openAttempts.set(key, attempt);
  return attempt;
}

/** Forgets the attempt once its outcome is known, unless a newer one replaced it. */
function settleAttempt(variables: {
  taskId: string;
  commandId: string;
  request: ManualValidationRequest;
}) {
  const target = variables.request.target;
  if (target.kind !== "plan") return;
  const key = attemptKey(variables.taskId, target.planId);
  if (openAttempts.get(key)?.commandId === variables.commandId) openAttempts.delete(key);
}

export function usePlanValidationRequest({
  projectId,
  taskId,
  planId,
  isGoal,
  allowed,
  canDecide,
  snapshot,
  passIds,
  onSettled,
}: {
  projectId: string;
  taskId: string;
  planId: string | null;
  isGoal: boolean;
  /** A goal Plan admits a pass only while pending with a goal validator role. */
  allowed: boolean;
  canDecide: boolean;
  snapshot: PlanValidationSnapshot | null | undefined;
  /** Ids of this Plan's passes in the validation slice, any status. */
  passIds: readonly string[];
  /** Refetches the host's projections, `task.validationSlice` included. */
  onSettled: () => Promise<void>;
}): { request: () => void; isPending: boolean } {
  const utils = trpc.useUtils();
  const pending = useValidationRequestPending(taskId, { kind: "plan", planId });
  const mutation = trpc.task.requestValidation.useMutation({
    // Awaited, so the request stays pending until `onSettled` has refetched
    // the validation slice that shows the admitted pass (queued or running).
    onSuccess: async (_data, variables) => {
      const admittedAt = Date.now();
      settleAttempt(variables);
      toast.success("Validation requested");
      await onSettled();
      await confirmValidationSlice(utils, { projectId, taskId }, admittedAt);
    },
    onError: (e, variables) => {
      if (e.data != null || e.shape != null) {
        settleAttempt(variables);
        void onSettled();
      }
      toast.error(e.message);
    },
  });
  const request = useCallback(() => {
    if (!allowed || planId === null) return;
    const coordinatorRoleId = snapshot?.workflow?.coordinatorRoleId;
    if (!snapshot?.taskState || !coordinatorRoleId) {
      toast.error(
        `Plan validation can't start: ${!snapshot?.taskState ? "task state hasn't loaded yet" : "this task's workflow has no coordinator role"}`,
      );
      return;
    }
    const validatorRoleId = isGoal
      ? snapshot.goalPlanValidatorRoleId
      : snapshot.defaultValidatorRoleId;
    const next = isGoal
      ? goalPlanValidationRequestFromSnapshot({
          planId,
          coordinatorRoleId,
          validatorRoleId,
          agents: snapshot.agents,
        })
      : validationRequestFromSnapshot({
          target: { kind: "plan", planId },
          coordinatorRoleId,
          validatorRoleId,
          agents: snapshot.agents,
        });
    if (!next) {
      toast.error(
        `Plan validation can't start: ${
          validationOwnersRefusal({
            coordinatorRoleId,
            validatorRoleId,
            agents: snapshot.agents,
          }) ?? "validation owners are missing"
        }`,
      );
      return;
    }
    const attempt = attemptFor(attemptKey(taskId, planId), next, passIds);
    if (!canDecide) return;
    mutation.mutate({
      projectId,
      taskId,
      kind: "plan",
      request: attempt.request,
      commandId: attempt.commandId,
    });
  }, [allowed, planId, snapshot, passIds, isGoal, canDecide, mutation, projectId, taskId]);
  return { request, isPending: mutation.isPending || pending };
}
