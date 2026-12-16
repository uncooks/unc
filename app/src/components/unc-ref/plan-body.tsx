"use client";

import { trpc } from "@/components/providers";
import {
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui/drawer";
import { useRef, useState } from "react";
import { ContentModeSwitcher, type ContentMode } from "@/components/content-mode-switcher";
import {
  PlanApprovalView,
  planBodyModeAvailable,
  type PlanSwitchGuard,
} from "@/components/plan-approval-view";
import { StatusChipButton } from "@/components/status-chip-button";
import {
  RefDrawerState,
  UNC_REF_DRAWER_CONTENT_CLASS,
  useRefQueryState,
} from "@/components/unc-ref-state";
import { useUncLink } from "@/contexts/unc-link";
import { useNormalizedTaskSnapshot } from "@/hooks/use-task-entity-cache";
import { useTaskHeavySlices } from "@/hooks/use-task-heavy-slices";
import {
  planDotState,
  planValidationsFor,
  validationChipLabel,
  validationDotState,
} from "@/lib/validation-dot";

const PLAN_DRAWER_SLICES = ["plans", "validation", "taskMeta"] as const;

/**
 * The plan body.
 *
 * It owns no scroller. `PlanApprovalView` is `flex min-h-0 flex-1 flex-col
 * overflow-hidden` on a bounded flex parent, holds its own content
 * `ScrollArea` and pins an action row below it. Wrapping it in another scroller
 * either nests two of them or lets Approve/Reject scroll off the bottom of a
 * long plan.
 */
export function PlanBody({
  projectId,
  taskId,
  planId,
  onClose,
}: {
  projectId: string;
  taskId: string;
  planId: string;
  onClose: () => void;
}) {
  const uncLink = useUncLink();
  const snapshotQuery = useNormalizedTaskSnapshot({ projectId, taskId });
  const heavySlices = useTaskHeavySlices({
    projectId,
    taskId,
    snapshot: snapshotQuery.data,
    slices: PLAN_DRAWER_SLICES,
  });
  const data = heavySlices.data;
  const { data: project } = trpc.project.get.useQuery({ id: projectId });
  const { state, retry } = useRefQueryState(
    {
      isPending: heavySlices.isPending,
      isError: heavySlices.error != null,
      data,
    },
    {
      reset: () => {
        void heavySlices.refetch();
      },
    },
  );

  const plan = data?.plans.find((candidate) => candidate.id === planId) ?? null;
  // A revision compares only with the revision immediately before it on the
  // same cycle claim. Revision 1 has no diff, even when an older cycle exists.
  const previous = plan
    ? ((data?.plans ?? []).find(
        (candidate) => candidate.number === plan.number && candidate.revision === plan.revision - 1,
      ) ?? null)
    : null;
  const dotState = plan ? planDotState(plan, data?.validations ?? []) : null;
  // The drawer's own switcher state: this plan opened here starts on New.
  const [bodyMode, setBodyMode] = useState<ContentMode>("new");
  const switchGuardRef = useRef<PlanSwitchGuard["current"]>(null);
  const planValidations = planValidationsFor(data?.validations ?? [], plan?.id ?? null);
  const openValidation = (validationId: string) => {
    uncLink?.open(
      { kind: "validation", taskId, selection: { validationId }, findingRef: null },
      { projectId },
    );
  };

  if (state !== "ready" || !plan) {
    return (
      <DrawerContent className={UNC_REF_DRAWER_CONTENT_CLASS}>
        <DrawerHeader>
          <DrawerTitle>Plan</DrawerTitle>
        </DrawerHeader>
        <RefDrawerState
          state={state === "ready" ? "missing" : state}
          label="This plan"
          missingText="Plan not found"
          onRetry={retry}
        />
      </DrawerContent>
    );
  }

  const switchable = planBodyModeAvailable(previous?.content ?? null, plan.content);
  return (
    <DrawerContent
      className={UNC_REF_DRAWER_CONTENT_CLASS}
      expandControls={
        switchable ? (
          <ContentModeSwitcher
            mode={bodyMode}
            onModeChange={(next) => {
              if (switchGuardRef.current?.() !== true) setBodyMode(next);
            }}
          />
        ) : undefined
      }
    >
      <DrawerHeader className={switchable ? "@2xl/drawer:pr-72" : undefined}>
        <DrawerTitle>
          Plan {String(plan.number)}-{String(plan.revision)}
        </DrawerTitle>
        <DrawerDescription className="flex flex-wrap items-center gap-2">
          <span>{dotState?.label}</span>
          {/* Every route to this plan's validation results, in both modes — the
              approve footer's "View findings" only ever offers the newest
              completed pass, and a read-only plan has no footer at all. */}
          {planValidations.length > 0 && (
            <span className="flex flex-wrap items-center gap-1">
              {/* Oldest pass first: `planValidationsFor` hands them over
                  newest-first, and a header that reads 2 then 1 fights the
                  numbers printed on the chips. */}
              {[...planValidations].reverse().map((validation) => (
                <StatusChipButton
                  key={validation.id}
                  state={validationDotState(validation)}
                  label={validationChipLabel(validation)}
                  testId={`plan-drawer-validation-chip-${String(validation.attempt)}`}
                  onClick={() => {
                    openValidation(validation.id);
                  }}
                />
              ))}
            </span>
          )}
        </DrawerDescription>
      </DrawerHeader>
      <PlanApprovalView
        key={plan.id}
        projectId={projectId}
        taskId={taskId}
        plan={plan}
        draftReopen
        compareWith={previous?.content ?? null}
        bodyMode={bodyMode}
        onBodyModeChange={setBodyMode}
        switchGuardRef={switchGuardRef}
        // Approve/Reject/Send only exist while a plan is pending — the
        // server refuses them otherwise, so offering them on an already-decided
        // plan would be a button that only ever errors.
        mode={plan.id === data?.pendingPlan?.id ? "approve" : "readonly"}
        validations={data?.validations ?? []}
        hasValidator={data?.hasValidator ?? false}
        planAttempts={data?.planAttempts ?? 0}
        validationEffort={data?.task.validationEffort ?? "off"}
        isGoal={data?.task.kind === "goal"}
        repoUrl={project?.repoUrl}
        defaultBranch={data?.task.baseBranch ?? project?.defaultBranch}
        onOpenValidation={openValidation}
        onDiscuss={onClose}
        onDecide={onClose}
        onCommentsSent={onClose}
        approveTestIdPrefix="plan-approve-drawer"
      />
    </DrawerContent>
  );
}
