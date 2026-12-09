import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { resultItems, taskChannels, tasks } from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
import type { TaskCodeTarget } from "@/server/db/json-types";
import type { ClientTaskRow } from "@/server/engine/task-views";
import { resolveWorkflow } from "@/server/engine/task-views";
import {
  resolveCollabChildCoordinatorConfig,
  resolveGoalChildCoordinatorConfig,
} from "@/server/engine/goal-child-workflows";
import type { AgentConfig } from "@/server/db/json-types";
import { readEntityName } from "@/server/integrations/entity-names";
import { loadSlackTaskContext } from "@/server/integrations/slack/participants";

type ReadDb = AppDb | Parameters<Parameters<AppDb["transaction"]>[0]>[0];

export async function resolveSlackChannelName(
  db: ReadDb,
  task: Pick<ClientTaskRow, "id">,
): Promise<string | null> {
  const context = await loadSlackTaskContext(db as AppDb, task.id);
  if (!context) return null;
  return readEntityName(db, {
    accountIntegrationId: context.context.integration.id,
    kind: "channel",
    externalId: context.channel,
  });
}

/**
 * A goal replacement child's first start checks out its source Result's frozen
 * snapshot instead of the goal branch (see `resolveReplacementFirstStartSource`).
 */
export async function resolveReplacementStart(
  db: ReadDb,
  taskId: string,
): Promise<{ branch: string; headSha: string } | null> {
  const [snapshot] = await db
    .select({ branch: resultItems.snapshotBranch, headSha: resultItems.snapshotHeadSha })
    .from(tasks)
    .innerJoin(resultItems, eq(resultItems.attemptId, tasks.replacementSourceAttemptId))
    .where(
      and(
        eq(tasks.id, taskId),
        isNotNull(tasks.goalTaskId),
        eq(resultItems.registeredType, "goal_child_snapshot"),
        eq(resultItems.role, "primary"),
        eq(resultItems.position, 0),
        isNotNull(resultItems.snapshotBranch),
        isNotNull(resultItems.snapshotHeadSha),
      ),
    )
    .limit(1);
  return snapshot?.branch && snapshot.headSha
    ? { branch: snapshot.branch, headSha: snapshot.headSha }
    : null;
}

export async function resolveTaskMetaSlice(
  db: ReadDb,
  task: ClientTaskRow & { codeTarget: TaskCodeTarget | null },
  /** Read privately by the meta owner; never part of the client task row. */
  coordinatorAgentOverride: AgentConfig | null = null,
) {
  const workflow = await resolveWorkflow(db as AppDb, task.workflowId);
  // The coordinator config the setup view seeds its picker with: a goal
  // child's live parent pin, or the copy a collab pinned onto its child.
  const goalChildCoordinatorConfig =
    (await resolveGoalChildCoordinatorConfig(db as AppDb, task)) ??
    (await resolveCollabChildCoordinatorConfig(db as AppDb, {
      ...task,
      coordinatorAgentOverride,
    }));
  const slackChannelName = await resolveSlackChannelName(db, task);
  const replacementStart = await resolveReplacementStart(db, task.id);
  const [externalThread] = await db
    .select({ id: taskChannels.id })
    .from(taskChannels)
    .where(
      and(
        eq(taskChannels.taskId, task.id),
        inArray(taskChannels.provider, ["slack", "github", "gitlab"]),
      ),
    )
    .limit(1);
  return {
    task: {
      brief: task.brief,
      content: task.content,
      // Identity read back as one tuple by the setup view (kind, product, workflow).
      kind: task.kind,
      workflowId: task.workflowId,
      // A PR-following task keeps its Code identity.
      hasCodeTarget: task.codeTarget !== null,
      runtimeId: task.runtimeId,
      requirePlanApproval: task.requirePlanApproval,
      runDevServer: task.runDevServer,
      validationEffort: task.validationEffort,
      // `direct` tasks (Collab) never submit a Plan: validation covers the Result only.
      startMode: task.executionPolicy.startMode,
      deliveryCode: task.deliveryCode,
      goalChildValidationEffort: task.goalChildValidationEffort,
      baseBranch: task.baseBranch,
      workerAgentOverrides: task.workerAgentOverrides,
      eventsVisibleAfterId: task.eventsVisibleAfterId,
    },
    workflow,
    goalChildCoordinatorConfig,
    replacementStart,
    slackChannelName,
    hasExternalThreads: externalThread !== undefined,
  };
}
