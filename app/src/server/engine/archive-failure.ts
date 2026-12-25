import { armPrCleanup } from "@/server/engine/results/pr-cleanup";
import { recordHumanTaskAction } from "@/server/engine/task-participants";
import { acquireGoalChildEntry, assertGoalChildEntry } from "./goal-child-entry";
import { goalChildInputPresence, settleGoalChildInputs } from "./goal-child-input-settlement";
import { discardGoalDocumentsOnTerminal } from "./goal-document-terminal";
import { armMemoryStageDiscard } from "./memory/stage-effects";
import { asc, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, tasks } from "@/server/db/schema";
import { requestTerminalAgentDataRemoval } from "@/server/engine/agent-data-removal-settlement";
import { publishCommittedTaskMutationWithoutPreImage } from "@/server/engine/user-signals";
import {
  applyTaskOwnerMutations,
  type TaskOwnerMutation,
} from "@/server/task-state/owner-mutations";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import { mutateTaskPresentation } from "@/server/task-state/presentation-mutation";
import { serializeProjectionMutationInput } from "@/server/task-state/transition-input";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";

/** Explicit member or parent-coordinator failure retirement ingress. */
export type ArchiveFailureIngress = "browser" | "mcp_agent";

export type ArchiveFailureResult =
  | { outcome: "archived" }
  | { outcome: "replayed" }
  /** The caller's owner identity no longer describes the task. */
  | { outcome: "stale"; reason: string }
  /** The task is not a failure anyone can retire right now. */
  | { outcome: "refused"; reason: string };

/**
 * Retire a failed task and reclaim what it left on disk.
 *
 * The marker and exact agent retirements commit as one owner mutation.
 */
export async function archiveFailedTaskClosure(
  db: AppDb,
  input: {
    beforeTaskLock?: (tx: import("@/server/task-state/tx").Tx) => Promise<void>;
    taskId: string;
    projectId: string;
    commandId: string;
    ingress: ArchiveFailureIngress;
    actorUserId?: string;
    actionOwner: { ownerKind: "task"; ownerId: null };
  },
): Promise<ArchiveFailureResult> {
  const [task] = await db
    .select({ id: tasks.id, kind: tasks.kind, parentTaskId: tasks.parentTaskId })
    .from(tasks)
    .where(eq(tasks.id, input.taskId))
    .limit(1);
  if (task === undefined) return { outcome: "refused", reason: "task is missing" };

  const state = await readTaskLifecycleState(db, input.taskId);
  if (state === null) return { outcome: "refused", reason: "task state is missing" };
  if (state.phase !== "closed" || state.outcome !== "error") {
    return { outcome: "refused", reason: `task is ${state.phase}, not a failure` };
  }
  const now = new Date();
  const mutation = await mutateTaskPresentation(
    db,
    {
      taskId: input.taskId,
      commandId: `archive-failure:${input.commandId}`,
      kind: "recompute_projections",
      ingress: input.ingress,
      beforeTaskLock: async (tx) => {
        await input.beforeTaskLock?.(tx);
        await acquireGoalChildEntry(tx, input.taskId, task.parentTaskId);
      },
      onApplied: async (tx) => {
        const state = await readTaskLifecycleState(tx, input.taskId);
        if (state?.phase !== "closed" || state.outcome !== "error")
          throw new Error("archive failure owner is no longer closed with an error");
        const [lockedTask] = await tx.select().from(tasks).where(eq(tasks.id, input.taskId));
        if (!lockedTask) throw new Error("archive failure owner is missing");
        const agentRows = await tx
          .select()
          .from(agents)
          .where(eq(agents.taskId, input.taskId))
          .orderBy(asc(agents.id))
          .for("update");
        await requestTerminalAgentDataRemoval(tx, input.taskId, "checkout", agentRows);
        const retirements = agentRows
          .filter(
            (agent) =>
              agent.runtimeId !== null && (agent.state !== "unknown" || agent.pid !== null),
          )
          .map((agent): TaskOwnerMutation => ({
            ownerKind: "agent",
            ownerId: agent.id,
            expected: {
              state: agent.state,
              pid: agent.pid,
              stoppedAt: agent.stoppedAt,
              runningMs: agent.runningMs,
              runningSince: agent.runningSince,
              intentionalStopAt: agent.intentionalStopAt,
              stopReason: agent.stopReason,
            },
            changes: {
              state: "unknown",
              pid: null,
              stoppedAt: now,
              // The declarative grammar takes values, not the SQL spreads the raw
              // update sites use, so fold the open interval here.
              runningMs:
                agent.runningSince === null
                  ? agent.runningMs
                  : agent.runningMs + Math.max(0, now.getTime() - agent.runningSince.getTime()),
              runningSince: null,
              intentionalStopAt: now,
              stopReason: "archive_failure",
            },
          }));
        await applyTaskOwnerMutations(tx, lockedTask, retirements);
        if (retirements.length > 0) await declareTaskEntitySources(tx, input.taskId, ["agents"]);

        if (input.actorUserId)
          await recordHumanTaskAction(tx, { taskId: input.taskId, userId: input.actorUserId });

        if (task.parentTaskId !== null) {
          assertGoalChildEntry(tx, input.taskId, task.parentTaskId);
          const [presence] = await tx
            .select({
              parentTaskId: tasks.parentTaskId,
              ...goalChildInputPresence(tx, input.taskId, task.parentTaskId),
            })
            .from(tasks)
            .where(eq(tasks.id, input.taskId));
          if (!presence || presence.parentTaskId !== task.parentTaskId)
            throw new Error("archive parent relation changed");
          await settleGoalChildInputs(tx, {
            childTaskId: input.taskId,
            parentTaskId: task.parentTaskId,
            projectId: input.projectId,
            hasPendingInputs: presence.hasPendingInputs,
            hasQuestions: presence.hasQuestions,
          });
        }
        if (task.kind === "goal") await discardGoalDocumentsOnTerminal(tx, input.taskId);
        await armPrCleanup(tx, input.taskId);
        await armMemoryStageDiscard(tx, {
          taskId: input.taskId,
          stamp: { kind: "error_archived", stamp: now.toISOString() },
        });
      },
      actionOwner: input.actionOwner,
      payloadHash: hashTaskStatePayload({
        kind: "archive_failure",
        taskId: input.taskId,
        ingress: input.ingress,
        actionOwner: input.actionOwner,
      }),
    },
    serializeProjectionMutationInput({
      ownerMutations: [
        {
          ownerKind: "task",
          ownerId: null,
          expected: { errorArchivedAt: null },
          changes: { errorArchivedAt: now },
        },
      ],
    }),
  );
  await publishCommittedTaskMutationWithoutPreImage(db, {
    taskId: input.taskId,
    projectId: input.projectId,
    signals: [{ tag: "taskChanged" }, { tag: "taskListChanged" }],
  });
  return { outcome: mutation.replayed ? "replayed" : "archived" };
}
