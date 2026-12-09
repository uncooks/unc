"use client";

import { PendingPingDot } from "@/components/status-dot";
import { ShieldCheck, ShieldX } from "lucide-react";
import { SplitButton } from "@/components/ui/split-button";
import { useCancelValidation } from "@/hooks/use-cancel-validation";
import { usePlanValidationRequest } from "@/hooks/use-plan-validation-request";
import { useTaskDetailReadiness } from "@/hooks/use-task-detail-readiness";
import { validationAttemptHint } from "@/lib/validation-effort";
import type { ValidationEffort } from "@/server/db/schema";

/**
 * The status line's pending-Plan control. The primary opens the Plan panel;
 * the upward menu holds the validation pass. A Validate click spins the
 * primary at once and keeps it spinning until the pass is visible: the
 * request's pending state is shared per Plan with the approval view
 * (`usePlanValidationRequest`), then `planValidating` (queued or running)
 * takes over. While a pass runs, the menu also cancels its round.
 */
export function PlanReviewStatusButton({
  projectId,
  taskId,
  planId,
  isGoal,
  validationAllowed,
  snapshot,
  planPassIds,
  onSettled,
  awaitingApproval,
  hasValidator,
  planValidating,
  validationFailed,
  planAttempts,
  validationEffort,
  cancelRoundId,
  onOpen,
}: {
  projectId: string;
  taskId: string;
  planId: string;
  isGoal: boolean;
  /** A goal Plan admits a pass only while pending with a goal validator role. */
  validationAllowed: boolean;
  snapshot: Parameters<typeof usePlanValidationRequest>[0]["snapshot"];
  /** Ids of this Plan's passes in the validation slice, any status. */
  planPassIds: readonly string[];
  /** Refetches the host's projections, `task.validationSlice` included. */
  onSettled: () => Promise<void>;
  awaitingApproval: boolean;
  hasValidator: boolean;
  /** A pass on this Plan is queued or running. */
  planValidating: boolean;
  /** The last pass errored or validation is unavailable: the item retries. */
  validationFailed: boolean;
  planAttempts: number;
  validationEffort: ValidationEffort;
  /** The running round on this Plan a member cancel names; null when none runs. */
  cancelRoundId: string | null;
  onOpen: () => void;
}) {
  const readiness = useTaskDetailReadiness(projectId, taskId);
  const validation = usePlanValidationRequest({
    projectId,
    taskId,
    planId,
    isGoal,
    allowed: validationAllowed,
    canDecide: readiness.canDecidePlan,
    snapshot,
    passIds: planPassIds,
    onSettled,
  });
  const cancelValidation = useCancelValidation({ projectId, taskId, onSettled });
  return (
    <SplitButton
      size="sm"
      variant="outline"
      tone={awaitingApproval ? "attention" : undefined}
      primaryLabel={
        <>
          {/* The same amber ping the left sidebar puts on a task blocked on
              the user — one attention vocabulary across nav and chat. */}
          {awaitingApproval && <PendingPingDot />}
          Review plan
        </>
      }
      primaryPending={planValidating || validation.isPending}
      onPrimary={onOpen}
      items={
        hasValidator
          ? [
              {
                key: "validate-plan",
                label: validationFailed
                  ? "Retry validation"
                  : `Validate plan (${validationAttemptHint(
                      planValidating ? Math.max(planAttempts, 1) : planAttempts + 1,
                      validationEffort,
                    )})`,
                icon: ShieldCheck,
                onSelect: validation.request,
                disabled: !readiness.canDecidePlan || validation.isPending || planValidating,
                testId: "status-validate-plan",
              },
              ...(planValidating && cancelRoundId !== null
                ? [
                    {
                      key: "cancel-plan-validation",
                      label: "Cancel validation",
                      icon: ShieldX,
                      onSelect: () => {
                        cancelValidation.cancel(cancelRoundId, { targetKind: "plan", planId });
                      },
                      disabled: !readiness.canDecidePlan || cancelValidation.isPending,
                      testId: "status-cancel-plan-validation",
                    },
                  ]
                : []),
            ]
          : []
      }
      testIdPrefix="plan-review-open"
    />
  );
}
