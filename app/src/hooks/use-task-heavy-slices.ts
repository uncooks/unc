"use client";

import { currentTaskRepository } from "@/lib/repo-blob-url";
import { useEffect, useId, useMemo, useState, useSyncExternalStore } from "react";
import type { inferRouterOutputs } from "@trpc/server";
import { trpc } from "@/components/providers";
import { useTaskEntityCache } from "@/contexts/task-entity-cache";
import { resultPublishPollInterval } from "@/lib/result-status";
import { useTaskSliceFreshness } from "@/hooks/use-task-slice-freshness";
import { TASK_HEAVY_SLICE_PATHS, type TaskHeavySliceName } from "@/lib/task-page-slices";
import type { AppRouter } from "@/server/trpc/router";

type TaskSnapshot = NonNullable<inferRouterOutputs<AppRouter>["task"]["snapshot"]>;
type TaskActionsEnvelope = NonNullable<inferRouterOutputs<AppRouter>["task"]["actions"]>;
type ChildProjects = inferRouterOutputs<AppRouter>["task"]["childrenSlice"]["childProjects"];

const NO_CHILD_PROJECTS: ChildProjects = [];

function bindPendingQuestion(
  envelope: TaskActionsEnvelope,
  question:
    | NonNullable<inferRouterOutputs<AppRouter>["task"]["todoSlice"]>["pendingUserQuestion"]
    | null,
) {
  if (!question) return null;
  const answerAction = envelope.availableActions.find(
    (action) => action.kind === "answer_question" && action.ownerId === question.id,
  );
  const dismissAction = envelope.availableActions.find(
    (action) => action.kind === "dismiss_question" && action.ownerId === question.id,
  );
  if (!answerAction || !dismissAction) return null;
  return {
    ...question,
    answerAction: {
      kind: answerAction.kind,
      ownerKind: answerAction.ownerKind,
      ownerId: answerAction.ownerId,
    },
    dismissAction: {
      kind: dismissAction.kind,
      ownerKind: dismissAction.ownerKind,
      ownerId: dismissAction.ownerId,
    },
  };
}

/** A pending `ask_user` question bound to its exact answer and dismiss actions. */
export type BoundPendingQuestion = NonNullable<ReturnType<typeof bindPendingQuestion>>;

export function bindResultReviewTarget(
  currentResult: { id: string; currentAttemptId: string | null } | null | undefined,
  envelope: TaskActionsEnvelope,
) {
  const attemptId = currentResult?.currentAttemptId;
  if (!currentResult || !attemptId) return null;
  const action = envelope.availableActions.find(
    (candidate) =>
      candidate.kind === "reject_deliverable" &&
      candidate.ownerKind === "result" &&
      candidate.ownerId === attemptId,
  );
  if (action === undefined) return null;
  const acceptAction =
    envelope.availableActions.find(
      (candidate) =>
        (candidate.kind === "accept_deliverable" || candidate.kind === "approve_deliverable") &&
        candidate.ownerKind === "result" &&
        candidate.ownerId === attemptId,
    ) ?? null;
  return { resultId: currentResult.id, attemptId, action, acceptAction };
}

/**
 * The slice read to show beside the resident task entity. A read carries the
 * task version it was taken at and reaches the browser apart from the entity
 * frame of the same commit. One ahead of the entity keeps the read already
 * shown, so that commit paints this view in the same frame as every entity
 * reader, such as the sidebar task dot. With nothing shown yet, or no entity
 * version to compare, the read shows as it arrives.
 */
export function entityPacedRead<T extends { viewVersion: number }>(
  read: T | undefined,
  shown: T | undefined,
  entityVersion: number | null | undefined,
): T | undefined {
  if (read === undefined || shown === undefined || entityVersion == null) return read;
  return read.viewVersion <= entityVersion ? read : shown;
}

function useEntityPacedRead<T extends { viewVersion: number }>(
  read: T | undefined,
  entityVersion: number | null | undefined,
): T | undefined {
  const [shown, setShown] = useState(read);
  const next = entityPacedRead(read, shown, entityVersion);
  if (next !== shown) setShown(next);
  return next;
}

export function materializeTaskEntityReferences<T extends { id: string }>(
  references: readonly { id: string }[],
  fetchedEntities: readonly T[],
  getResident: (id: string) => T | undefined,
): T[] {
  const fetchedById = new Map(fetchedEntities.map((entity) => [entity.id, entity]));
  return references.flatMap(({ id }) => {
    const entity = getResident(id) ?? fetchedById.get(id);
    return entity ? [entity] : [];
  });
}

export function useTaskHeavySlices({
  projectId,
  taskId,
  snapshot,
  slices,
}: {
  projectId: string;
  taskId: string;
  snapshot: TaskSnapshot | null | undefined;
  slices: readonly TaskHeavySliceName[];
}) {
  const entityCache = useTaskEntityCache();
  const entityRetentionKey = useId();
  const entityRevision = useSyncExternalStore(
    entityCache.subscribe,
    entityCache.getRevision,
    entityCache.getRevision,
  );
  const requested = useMemo(() => new Set(slices), [slices]);
  const paths = useMemo(
    () =>
      [
        "task.snapshot",
        "task.actions",
        ...slices.map((name) => TASK_HEAVY_SLICE_PATHS[name]),
      ] as const,
    [slices],
  );
  const freshness = useTaskSliceFreshness({ projectId, taskId, paths });
  // The task version is deliberately not part of the query key. A slice
  // refetches when a change frame names it, which is what
  // `TaskEntityChangeFrame.lazySlices` is for; keying by version instead
  // refetches every detail slice on each bump, including slices the mutation
  // cannot affect.
  const input = useMemo(() => ({ projectId, taskId }), [projectId, taskId]);
  const baseEnabled = snapshot !== null && snapshot !== undefined;
  const planQuery = trpc.task.planSlice.useQuery(input, {
    enabled: baseEnabled && requested.has("plans"),
  });
  const todoQuery = trpc.task.todoSlice.useQuery(input, {
    enabled: baseEnabled && requested.has("todos"),
  });
  const resultQuery = trpc.task.resultSlice.useQuery(input, {
    enabled: baseEnabled && requested.has("results"),
    refetchInterval: (query) =>
      resultPublishPollInterval([
        query.state.data?.currentResult,
        query.state.data?.winningAcceptedResult,
      ]),
  });
  const artifactQuery = trpc.task.artifactSlice.useQuery(input, {
    enabled: baseEnabled && requested.has("artifacts"),
  });
  const agentQuery = trpc.task.agentSlice.useQuery(input, {
    enabled: baseEnabled && requested.has("agents"),
  });
  const validationQuery = trpc.task.validationSlice.useQuery(input, {
    enabled: baseEnabled && requested.has("validation"),
  });
  const taskMetaQuery = trpc.task.taskMetaSlice.useQuery(input, {
    enabled: baseEnabled && requested.has("taskMeta"),
  });
  const runtimeQuery = trpc.task.runtimeSlice.useQuery(input, {
    enabled: baseEnabled && requested.has("runtime"),
  });
  const goalQuery = trpc.task.goalSlice.useQuery(input, {
    enabled: baseEnabled && requested.has("goal"),
  });
  const documentsQuery = trpc.task.documentsSlice.useQuery(input, {
    enabled: baseEnabled && requested.has("documents"),
  });
  const uncoverQuery = trpc.task.uncoverSlice.useQuery(input, {
    enabled: baseEnabled && requested.has("uncover"),
  });
  const projectSetupQuery = trpc.task.projectSetupSlice.useQuery(input, {
    enabled: baseEnabled && requested.has("projectSetup"),
  });
  const childrenQuery = trpc.task.childrenSlice.useQuery(input, {
    enabled: baseEnabled && requested.has("children"),
  });
  const actionsQuery = trpc.task.actions.useQuery(input, { enabled: baseEnabled });
  const utils = trpc.useUtils();

  const queries = useMemo(
    () =>
      [
        ["plans", planQuery],
        ["todos", todoQuery],
        ["results", resultQuery],
        ["artifacts", artifactQuery],
        ["agents", agentQuery],
        ["validation", validationQuery],
        ["taskMeta", taskMetaQuery],
        ["runtime", runtimeQuery],
        ["goal", goalQuery],
        ["documents", documentsQuery],
        ["uncover", uncoverQuery],
        ["projectSetup", projectSetupQuery],
        ["children", childrenQuery],
      ] as const,
    [
      planQuery,
      todoQuery,
      resultQuery,
      artifactQuery,
      agentQuery,
      validationQuery,
      taskMetaQuery,
      runtimeQuery,
      goalQuery,
      documentsQuery,
      uncoverQuery,
      projectSetupQuery,
      childrenQuery,
    ],
  );

  // Slices are read as they arrive. Cross-slice coherence is enforced where it
  // matters instead: `bindResultReviewTarget` and `bindPendingQuestion` bind a
  // control only when `task.actions` carries an action for that exact owner id,
  // so a slice one frame behind hides a button rather than firing a stale one.
  // The PR badges and the entity's CI handoff (both sidebar dots) move
  // together, so an artifact read waits for the entity frame of its commit.
  const plan = planQuery.data;
  const todo = todoQuery.data;
  const result = resultQuery.data;
  const artifact = useEntityPacedRead(artifactQuery.data, snapshot?.task.version);
  const agent = agentQuery.data;
  const validation = validationQuery.data;
  const taskMeta = taskMetaQuery.data;
  const runtime = runtimeQuery.data;
  const goal = goalQuery.data;
  const documents = documentsQuery.data;
  const uncover = uncoverQuery.data;
  const projectSetup = projectSetupQuery.data;
  const taskChildren = childrenQuery.data;
  const actionEnvelope = actionsQuery.data ?? undefined;

  useEffect(() => {
    if (taskChildren === undefined) return;
    entityCache.retainEntities(entityRetentionKey, taskChildren.taskEntities);
    return () => {
      entityCache.releaseEntities(entityRetentionKey);
    };
  }, [entityCache, entityRetentionKey, taskChildren]);

  // Membership and order come from the slice, which returns the complete child
  // list ordered by task number. The resident entity wins per id so live field
  // updates show without refetching the slice.
  const referencedChildren = useMemo(() => {
    void entityRevision;
    if (taskChildren === undefined) return [];
    return materializeTaskEntityReferences(
      taskChildren.taskEntities,
      taskChildren.taskEntities,
      (id) => entityCache.get(id),
    );
  }, [entityCache, entityRevision, taskChildren]);

  const accepted = {
    plan,
    todo,
    result,
    artifact,
    agent,
    validation,
    taskMeta,
    runtime,
    goal,
    documents,
    uncover,
    projectSetup,
    taskChildren,
  };
  const ready =
    actionEnvelope !== undefined &&
    queries.every(([name, query]) => !requested.has(name) || query.data !== undefined);
  const error =
    actionsQuery.error ??
    queries.find(([name, query]) => requested.has(name) && query.error)?.[1].error;

  const readyData = useMemo(
    () =>
      snapshot
        ? {
            ...snapshot,
            task: {
              ...snapshot.task,
              brief: snapshot.task.briefExcerpt ?? "",
              content: "",
              workflowId: null,
              runtimeId: null,
              requirePlanApproval: false,
              runDevServer: false,
              validationEffort: "off" as const,
              goalChildValidationEffort: null,
              baseBranch: null,
              workerAgentOverrides: null,
              eventsVisibleAfterId: null,
              ...taskMeta?.task,
            },
            workflow: taskMeta?.workflow ?? null,
            goalChildCoordinatorConfig: taskMeta?.goalChildCoordinatorConfig ?? null,
            replacementStart: taskMeta?.replacementStart ?? null,
            slackChannelName: taskMeta?.slackChannelName ?? null,
            hasExternalThreads: taskMeta?.hasExternalThreads ?? false,
            taskState: {
              ...snapshot.taskState,
              availableActions: actionEnvelope?.availableActions ?? [],
            },
            resultReviewTarget: actionEnvelope
              ? bindResultReviewTarget(result?.currentResult, actionEnvelope)
              : null,
            plans: plan?.plans ?? [],
            pendingPlan: plan?.pendingPlan ?? null,
            previousPlan: plan?.previousPlan ?? null,
            todos: todo?.todos ?? [],
            pendingUserQuestion: actionEnvelope
              ? bindPendingQuestion(actionEnvelope, todo?.pendingUserQuestion ?? null)
              : null,
            currentResult: result?.currentResult ?? null,
            winningAcceptedResult: result?.winningAcceptedResult ?? null,
            artifacts: artifact?.artifacts ?? [],
            prEventStatuses: artifact?.prEventStatuses ?? {},
            agents: agent?.agents ?? [],
            goalChildExecution: agent?.goalChildExecution ?? { runningMs: 0, openSince: [] },
            tokenUsage: agent?.tokenUsage ?? [],
            subagentUsage: agent?.subagentUsage ?? [],
            contextLength: agent?.contextLength ?? [],
            workflowList: projectSetup?.workflowList ?? [],
            roles: projectSetup?.roles ?? [],
            hasValidator: validation?.hasValidator ?? false,
            defaultValidatorRoleId: validation?.defaultValidatorRoleId ?? null,
            goalPlanValidatorRoleId: validation?.goalPlanValidatorRoleId ?? null,
            validations: validation?.validations ?? [],
            codeReviewing: validation?.codeReviewing ?? false,
            codeReviewStale: validation?.codeReviewStale ?? false,
            planValidationUnavailable: validation?.planValidationUnavailable ?? null,
            planAttempts: validation?.planAttempts ?? 0,
            codeAttempts: validation?.codeAttempts ?? 0,
            validationOutlook: validation?.validationOutlook ?? { plan: null, result: null },
            browserValidationGates: validation?.browserValidationGates ?? null,
            runtime: runtime?.runtime ?? null,
            documentSidebar: documents?.documentSidebar ?? [],
            documentAttachments: documents?.attachments ?? [],
            taskChildren: referencedChildren,
            taskChildProjects: taskChildren?.childProjects ?? NO_CHILD_PROJECTS,
          }
        : null,
    [
      actionEnvelope,
      agent,
      artifact,
      documents,
      plan,
      projectSetup,
      runtime,
      taskMeta,
      validation,
      referencedChildren,
      taskChildren,
      result,
      snapshot,
      todo,
    ],
  );
  const data = readyData;
  const sliceStates = {
    plan: { data: plan, isConfirmed: freshness.isConfirmed("task.planSlice") },
    todo: { data: todo, isConfirmed: freshness.isConfirmed("task.todoSlice") },
    result: { data: result, isConfirmed: freshness.isConfirmed("task.resultSlice") },
    artifact: { data: artifact, isConfirmed: freshness.isConfirmed("task.artifactSlice") },
    agent: {
      data: agent,
      isConfirmed: freshness.isConfirmed("task.agentSlice"),
      // A focus request stops waiting for the default agent filter once this fails.
      error: agentQuery.error,
    },
    validation: { data: validation, isConfirmed: freshness.isConfirmed("task.validationSlice") },
    taskMeta: { data: taskMeta, isConfirmed: freshness.isConfirmed("task.taskMetaSlice") },
    runtime: { data: runtime, isConfirmed: freshness.isConfirmed("task.runtimeSlice") },
    goal: { data: goal, isConfirmed: freshness.isConfirmed("task.goalSlice") },
    documents: { data: documents, isConfirmed: freshness.isConfirmed("task.documentsSlice") },
    uncover: { data: uncover, isConfirmed: freshness.isConfirmed("task.uncoverSlice") },
    projectSetup: {
      data: projectSetup,
      isConfirmed: freshness.isConfirmed("task.projectSetupSlice"),
    },
    taskChildren: {
      data: taskChildren,
      isConfirmed: freshness.isConfirmed("task.childrenSlice"),
    },
    actions: { data: actionEnvelope, isConfirmed: freshness.isConfirmed("task.actions") },
  };

  return {
    data,
    slices: accepted,
    repository: accepted.taskMeta ? currentTaskRepository(taskMetaQuery) : null,
    sliceStates,
    ready,
    entityConfirmed: freshness.entityConfirmed,
    isPending: baseEnabled && !ready && !error,
    error,
    // A RESET, not a refetch. TanStack only replaces an in-flight fetch when
    // the query already holds data, so on a first request that never settles
    // `refetch()` hands back the same pending promise and asks the server
    // nothing — which is exactly the state a Retry button is pressed in.
    // Resetting cancels the retryer, clears the state and refetches the active
    // observer.
    refetch: async () => {
      const resets = [utils.task.actions.reset(input)];
      if (requested.has("plans")) resets.push(utils.task.planSlice.reset(input));
      if (requested.has("todos")) resets.push(utils.task.todoSlice.reset(input));
      if (requested.has("results")) resets.push(utils.task.resultSlice.reset(input));
      if (requested.has("artifacts")) resets.push(utils.task.artifactSlice.reset(input));
      if (requested.has("agents")) resets.push(utils.task.agentSlice.reset(input));
      if (requested.has("validation")) resets.push(utils.task.validationSlice.reset(input));
      if (requested.has("taskMeta")) resets.push(utils.task.taskMetaSlice.reset(input));
      if (requested.has("runtime")) resets.push(utils.task.runtimeSlice.reset(input));
      if (requested.has("goal")) resets.push(utils.task.goalSlice.reset(input));
      if (requested.has("documents")) resets.push(utils.task.documentsSlice.reset(input));
      if (requested.has("uncover")) resets.push(utils.task.uncoverSlice.reset(input));
      if (requested.has("projectSetup")) resets.push(utils.task.projectSetupSlice.reset(input));
      if (requested.has("children")) resets.push(utils.task.childrenSlice.reset(input));
      await Promise.all(resets);
    },
  };
}
