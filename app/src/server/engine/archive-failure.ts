import { armPrCleanup } from "@/server/engine/results/pr-cleanup";
import { recordHumanTaskAction } from "@/server/engine/task-participants";
import { acquireGoalChildEntry, assertGoalChildEntry } from "./goal-child-entry";
import { goalChildInputPresence, settleGoalChildInputs } from "./goal-child-input-settlement";
import { discardGoalDocumentsOnTerminal } from "./goal-document-terminal";
import { armMemoryStageDiscard } from "./memory/stage-effects";
// Retiring a failed task and the teardown that has to happen with it.
//
// The browser Archive action stamps `tasks.error_archived_at`, retires every
// agent the failure left live in that same transaction, and hands the
// worktrees to `cleanupTaskWorktrees`.
import { and, asc, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, tasks } from "@/server/db/schema";
import { cleanupTaskWorktrees } from "@/server/engine/worktree-cleanup";
import { publishCommittedTaskMutationWithoutPreImage } from "@/server/engine/user-signals";
import type { TaskOwnerMutation } from "@/server/task-state/owner-mutations";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import { mutateTaskPresentation } from "@/server/task-state/presentation-mutation";
import { serializeProjectionMutationInput } from "@/server/task-state/transition-input";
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
    repoUrl: string | null;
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

  /**
   * Post-commit work, identical on a fresh command and a replayed one.
   *
   * `knownLiveAgentIds` is read back from `stop_reason` rather than carried in
   * memory: the marker and the agent retirement commit together, so
   * `archive_failure` on an agent row IS the durable record that this command
   * found that agent live and that its process may still be up. A replay after
   * a crashed first attempt therefore reconstructs the exact set the first
   * attempt would have stopped, which is the whole reason the retry repairs
   * anything.
   */
  const finishArchive = async (): Promise<void> => {
    const retired = await db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.taskId, input.taskId), eq(agents.stopReason, "archive_failure")));
    await cleanupTaskWorktrees(db, input.taskId, input.repoUrl, {
      knownLiveAgentIds: new Set(retired.map((row) => row.id)),
    });
    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId: input.taskId,
      projectId: input.projectId,
      signals: [{ tag: "taskChanged" }, { tag: "taskListChanged" }],
    });
  };

  const state = await readTaskLifecycleState(db, input.taskId);
  if (state === null) return { outcome: "refused", reason: "task state is missing" };
  if (state.phase !== "closed" || state.outcome !== "error") {
    return { outcome: "refused", reason: `task is ${state.phase}, not a failure` };
  }
  const now = new Date();
  const agentRows = await db
    .select()
    .from(agents)
    .where(eq(agents.taskId, input.taskId))
    .orderBy(asc(agents.id));
  const ownerMutations: TaskOwnerMutation[] = [
    {
      ownerKind: "task",
      ownerId: null,
      expected: { errorArchivedAt: null },
      changes: { errorArchivedAt: now },
    },
    // Retire whatever the failure left behind. `expected` is the exact row we
    // read, so a concurrent live transition makes this command lose rather than
    // clobber it.
    ...agentRows
      .filter((agent) => agent.state !== "unknown" || agent.pid !== null)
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
      })),
  ];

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
    serializeProjectionMutationInput({ ownerMutations }),
  );
  await finishArchive();
  return { outcome: mutation.replayed ? "replayed" : "archived" };
}
