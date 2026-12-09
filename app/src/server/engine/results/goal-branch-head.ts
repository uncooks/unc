import { NORMAL_RUNTIME_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { and, eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  goalChildBranchHeads,
  resultAttempts,
  taskEffects,
  taskResults,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { McpToolError } from "@/server/engine/delivery";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { confirmGoalAcceptanceFreezeStop } from "@/server/task-state/effects/runtime-stop";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { armLifecycleEffects, preallocateEffectIntents } from "@/server/task-state/effects/arm";
import { commitOptionalTaskCardMutation } from "@/server/task-state/card-publication";
import {
  assessModeAdmitsResultDecision,
  readDeliverableReviewOwnerId,
} from "@/server/engine/task-owner-state";
import { LIVE_AGENT_STATES } from "@/server/task-state/runtime-capacity";
import { lockGoalChildParentRows } from "@/server/engine/goal-child-locks";

export type GoalChildBranchHeadFence = typeof goalChildBranchHeads.$inferSelect;
export type GoalChildAcceptanceFence = GoalChildBranchHeadFence & { freezeToken: string };

export interface GoalChildWriterFreeze {
  coordinatorAgentId: number;
  executionGeneration: number;
  branch: string;
  freezeToken: string;
}

export interface GoalReviewAuthority {
  goalTaskId: string;
  goalieAgentId: number;
  executionGeneration: number;
  spawnIncarnationId: string | null;
  resultId: string;
  attemptId: string;
}

/**
 * How long the freeze waits for the stopped coordinator's exit to land. The
 * runtime ACKs StopAgent once the exit is in its outbox; ingestion trails the
 * ACK by about a second.
 */
const GOAL_CHILD_WRITER_EXIT_WAIT_MS = 10_000;
const GOAL_CHILD_WRITER_EXIT_POLL_MS = 200;

type CoordinatorRow = typeof agents.$inferSelect;

/**
 * Drive the freeze stop until exact exit evidence confirms it.
 *
 * The confirmation from exit runs on every pass whatever the effect state, so
 * a stop another sweeper claimed confirms as soon as its exit lands, and the
 * confirmation settles that stop in any live state, including a `pending` one
 * parked behind a retry gate. A due `pending` stop is swept again; a `dead`
 * one fails at once. A lease holder that stalls before dispatch sends no
 * stop, so it runs out the wait; lease expiry recovery re-arms that stop for
 * the next call.
 */
async function awaitGoalChildWriterStop(
  db: AppDb,
  input: {
    taskId: string;
    coordinatorAgentId: number;
    effectId: string;
    freezeToken: string;
    exitWaitMs: number;
  },
): Promise<CoordinatorRow> {
  const deadline = Date.now() + input.exitWaitMs;
  for (;;) {
    const [effect] = await db
      .select({
        state: taskEffects.state,
        lastError: taskEffects.lastError,
        runtimeId: taskEffects.runtimeId,
        executionGeneration: taskEffects.executionGeneration,
        spawnIncarnationId: taskEffects.spawnIncarnationId,
      })
      .from(taskEffects)
      .where(and(eq(taskEffects.id, input.effectId), eq(taskEffects.taskId, input.taskId)))
      .limit(1);
    if (!effect) throw new McpToolError("goal-child writer freeze effect is missing");
    if (effect.state === "dead") {
      throw new McpToolError(
        `goal-child writer stop failed: ${effect.lastError ?? "runtime stop was not delivered"}`,
      );
    }
    if (effect.state === "pending") {
      await runEffectSweep(db, {
        kinds: NORMAL_RUNTIME_EFFECT_KINDS,
        effectIds: [input.effectId],
        limit: 1,
      });
    }
    const [coordinator] = await db
      .select()
      .from(agents)
      .where(and(eq(agents.id, input.coordinatorAgentId), eq(agents.taskId, input.taskId)))
      .limit(1);
    if (!coordinator) throw new McpToolError("goal-child writer stop is not confirmed");
    // Acceptance may release the freeze only after its stop is durably settled.
    if (
      coordinator.goalAcceptanceFreezeToken === input.freezeToken &&
      coordinator.goalAcceptanceFreezeStopConfirmedAt !== null &&
      effect.state === "succeeded"
    ) {
      return coordinator;
    }
    if (
      coordinator.goalAcceptanceFreezeToken === input.freezeToken &&
      effect.runtimeId !== null &&
      effect.executionGeneration !== null &&
      (await confirmGoalAcceptanceFreezeStop(db, {
        effectId: input.effectId,
        taskId: input.taskId,
        agentId: input.coordinatorAgentId,
        runtimeId: effect.runtimeId,
        executionGeneration: effect.executionGeneration,
        spawnIncarnationId: effect.spawnIncarnationId,
        freezeToken: input.freezeToken,
      }))
    ) {
      const [confirmed] = await db
        .select()
        .from(agents)
        .where(and(eq(agents.id, input.coordinatorAgentId), eq(agents.taskId, input.taskId)))
        .limit(1);
      if (!confirmed) throw new McpToolError("goal-child writer stop is not confirmed");
      return confirmed;
    }
    if (Date.now() >= deadline) {
      throw new McpToolError("goal-child writer stop is not confirmed");
    }
    await new Promise((resolve) => setTimeout(resolve, GOAL_CHILD_WRITER_EXIT_POLL_MS));
  }
}

/** Stop the exact child writer and require exact exit evidence for its stop. */
export async function freezeGoalChildWriter(
  db: AppDb,
  input: {
    taskId: string;
    projectId: string;
    reviewOwner: { kind: "result_attempt"; id: string };
    goalReviewAuthority: GoalReviewAuthority;
  },
  hooks?: { afterPrepared?: () => Promise<void>; exitWaitMs?: number },
): Promise<GoalChildWriterFreeze> {
  const freezeToken = `goal-acceptance:${input.taskId}:${input.reviewOwner.kind}:${input.reviewOwner.id}`;
  let lockedGoalParent: Awaited<ReturnType<typeof lockGoalChildParentRows>> | undefined;
  const prepared = await commitOptionalTaskCardMutation<{
    coordinatorAgentId: number;
    effectId: string;
    created: boolean;
  }>(
    db,
    {
      taskId: input.taskId,
      projectId: input.projectId,
      writerKind: "agent",
      // The freeze stamps the coordinator row and arms its runtime_stop effect.
      entitySources: ["agents", "task_effects"],
      signals: [{ tag: "taskChanged" }, { tag: "agentChanged" }],
      beforeTaskLock: async (tx) => {
        lockedGoalParent = await lockGoalChildParentRows(tx, {
          goalTaskId: input.goalReviewAuthority.goalTaskId,
          goalieAgentId: input.goalReviewAuthority.goalieAgentId,
        });
      },
    },
    async (tx) => {
      const [task] = await tx
        .select({
          projectId: tasks.projectId,
          goalTaskId: tasks.goalTaskId,
          relatedTaskId: tasks.relatedTaskId,
        })
        .from(tasks)
        .where(eq(tasks.id, input.taskId))
        .for(TASK_ROW_LOCK)
        .limit(1);
      const [state] = await tx
        .select({
          cycle: taskStates.cycle,
          phase: taskStates.phase,
          assessMode: taskStates.assessMode,
        })
        .from(taskStates)
        .where(eq(taskStates.taskId, input.taskId))
        .for("update")
        .limit(1);
      const [result] = await tx
        .select({
          resultState: taskResults.state,
          currentAttemptId: taskResults.currentAttemptId,
          attemptState: resultAttempts.state,
        })
        .from(resultAttempts)
        .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
        .where(
          and(
            eq(resultAttempts.taskId, input.taskId),
            eq(resultAttempts.resultId, input.goalReviewAuthority.resultId),
            eq(resultAttempts.id, input.goalReviewAuthority.attemptId),
          ),
        )
        .for("update")
        .limit(1);
      const [coordinator] = await tx
        .select()
        .from(agents)
        .where(and(eq(agents.taskId, input.taskId), eq(agents.wireName, "coordinator")))
        .for("update")
        .limit(1);
      const goalie = lockedGoalParent?.goalie;
      if (
        task?.projectId !== input.projectId ||
        task.goalTaskId === null ||
        task.goalTaskId !== input.goalReviewAuthority.goalTaskId ||
        task.relatedTaskId !== task.goalTaskId ||
        state?.phase !== "assess" ||
        !(await assessModeAdmitsResultDecision(tx, input.taskId, state.assessMode)) ||
        result?.resultState !== "open" ||
        result.currentAttemptId !== input.goalReviewAuthority.attemptId ||
        result.attemptState !== "submitted"
      ) {
        throw new McpToolError("stale goal-child review owner before writer freeze");
      }
      if (
        !goalie ||
        goalie.taskId !== input.goalReviewAuthority.goalTaskId ||
        goalie.wireName !== "coordinator" ||
        goalie.executionGeneration !== input.goalReviewAuthority.executionGeneration ||
        goalie.turnIncarnationId !== input.goalReviewAuthority.spawnIncarnationId ||
        !LIVE_AGENT_STATES.includes(goalie.state as never)
      ) {
        throw new McpToolError("goal-child Result review authority is stale before writer freeze");
      }
      if (!coordinator) throw new McpToolError("goal-child coordinator not found");
      if (coordinator.goalAcceptanceFreezeToken === freezeToken) {
        const [effect] = await tx
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, input.taskId),
              eq(taskEffects.effectKind, "runtime_stop"),
              sql`${taskEffects.payload}->>'goalAcceptanceFreezeToken' = ${freezeToken}`,
            ),
          )
          .limit(1);
        if (!effect) throw new McpToolError("goal-child writer freeze effect is missing");
        return {
          changed: false,
          value: { coordinatorAgentId: coordinator.id, effectId: effect.id, created: false },
        };
      }
      if (
        !coordinator.runtimeId ||
        coordinator.turnIncarnationId === null ||
        coordinator.lastLifecycleEventId === null ||
        coordinator.goalAcceptanceFreezeToken !== null
      ) {
        throw new McpToolError("goal-child writer cannot be frozen exactly");
      }
      const spawnIncarnationId = coordinator.turnIncarnationId;
      const [intent] = preallocateEffectIntents([
        {
          kind: "runtime_stop",
          target: String(coordinator.id),
          payload: { reason: "goal acceptance freeze", goalAcceptanceFreezeToken: freezeToken },
          runtimeOwner: {
            runtimeId: coordinator.runtimeId,
            agentId: String(coordinator.id),
            executionGeneration: coordinator.executionGeneration,
            spawnIncarnationId,
          },
        },
      ]);
      if (!intent) throw new McpToolError("goal-child writer freeze effect is missing");
      const lifecycle = await appendAndProjectAgentLifecycle<string>(tx, {
        taskId: input.taskId,
        agentId: coordinator.id,
        dedupeKey: `goal-acceptance-freeze:${input.reviewOwner.id}`,
        previousLifecycleEventId: coordinator.lastLifecycleEventId,
        source: "agent",
        subjectAlreadyLocked: true,
        payload: {
          type: "AgentLifecycleStopRequested",
          agentId: coordinator.id,
          runtimeId: coordinator.runtimeId,
          executionGeneration: coordinator.executionGeneration,
          spawnIncarnationId,
          reason: "goal acceptance freeze",
        },
        lockOwners: () => Promise.resolve(),
        onApplied: async (ownerTx, event) => {
          const changed = await ownerTx
            .update(agents)
            .set({
              goalAcceptanceFreezeToken: freezeToken,
              goalAcceptanceFreezeStopConfirmedAt: null,
            })
            .where(
              and(
                eq(agents.id, coordinator.id),
                eq(agents.taskId, input.taskId),
                eq(agents.executionGeneration, coordinator.executionGeneration),
                eq(agents.turnIncarnationId, spawnIncarnationId),
                sql`${agents.goalAcceptanceFreezeToken} IS NULL`,
              ),
            )
            .returning({ id: agents.id });
          if (changed.length !== 1) {
            throw new McpToolError("goal-child writer cannot be frozen exactly");
          }
          await armLifecycleEffects(
            ownerTx,
            { taskId: input.taskId, lifecycleEventId: event.id, originCycle: state.cycle },
            [intent],
          );
          return { value: intent.id, taskViewsChanged: true };
        },
      });
      if (!lifecycle.applied || lifecycle.appliedResult === undefined) {
        throw new McpToolError("goal-child writer cannot be frozen exactly");
      }
      return {
        changed: true,
        value: {
          coordinatorAgentId: coordinator.id,
          effectId: lifecycle.appliedResult,
          created: true,
        },
      };
    },
  ).then((settled) => settled.value);
  await hooks?.afterPrepared?.();

  const coordinator = await awaitGoalChildWriterStop(db, {
    taskId: input.taskId,
    coordinatorAgentId: prepared.coordinatorAgentId,
    effectId: prepared.effectId,
    freezeToken,
    exitWaitMs: hooks?.exitWaitMs ?? GOAL_CHILD_WRITER_EXIT_WAIT_MS,
  });
  const [effect] = await db
    .select({
      executionGeneration: taskEffects.executionGeneration,
      spawnIncarnationId: taskEffects.spawnIncarnationId,
    })
    .from(taskEffects)
    .where(eq(taskEffects.id, prepared.effectId))
    .limit(1);
  if (!effect) throw new McpToolError("goal-child writer freeze effect is missing");

  const [state] = await db
    .select({
      phase: taskStates.phase,
      assessMode: taskStates.assessMode,
      cycle: taskStates.cycle,
    })
    .from(taskStates)
    .where(eq(taskStates.taskId, input.taskId))
    .limit(1);
  const reviewOwnerId =
    state === undefined ? null : await readDeliverableReviewOwnerId(db, input.taskId, state.cycle);
  if (
    coordinator.state !== "unknown" ||
    coordinator.goalAcceptanceFreezeToken !== freezeToken ||
    coordinator.goalAcceptanceFreezeStopConfirmedAt === null ||
    effect.executionGeneration === null ||
    coordinator.executionGeneration !== effect.executionGeneration ||
    coordinator.turnIncarnationId !== effect.spawnIncarnationId ||
    state?.phase !== "assess" ||
    !(await assessModeAdmitsResultDecision(db, input.taskId, state.assessMode)) ||
    reviewOwnerId !== input.reviewOwner.id
  ) {
    throw new McpToolError("goal-child writer stop is not confirmed");
  }
  return {
    coordinatorAgentId: coordinator.id,
    executionGeneration: coordinator.executionGeneration,
    branch: coordinator.branchName,
    freezeToken,
  };
}

/** Record one exact runtime observation under the task-first branch-writer lock. */
export async function recordGoalChildBranchHead(
  db: AppDb,
  input: {
    taskId: string;
    projectId: string;
    coordinatorAgentId: number;
    executionGeneration: number;
    branch: string;
    headSha: string;
    freezeToken: string;
    goalReviewAuthority: GoalReviewAuthority;
  },
): Promise<GoalChildAcceptanceFence> {
  const headSha = input.headSha.toLowerCase();
  if (!/^[0-9a-f]{7,64}$/.test(headSha)) {
    throw new McpToolError("goal-child branch head is invalid");
  }
  return db.transaction(async (tx) => {
    const { goalie } = await lockGoalChildParentRows(tx, {
      goalTaskId: input.goalReviewAuthority.goalTaskId,
      goalieAgentId: input.goalReviewAuthority.goalieAgentId,
    });
    const [task] = await tx
      .select({
        projectId: tasks.projectId,
        goalTaskId: tasks.goalTaskId,
        relatedTaskId: tasks.relatedTaskId,
        phase: taskStates.phase,
      })
      .from(tasks)
      .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
      .where(eq(tasks.id, input.taskId))
      .for(TASK_ROW_LOCK)
      .limit(1);
    if (
      task?.projectId !== input.projectId ||
      task.goalTaskId === null ||
      task.goalTaskId !== input.goalReviewAuthority.goalTaskId ||
      task.relatedTaskId !== task.goalTaskId ||
      task.phase === "closed"
    ) {
      throw new McpToolError("goal-child branch head writer is stale");
    }
    const [review] = await tx
      .select({
        resultState: taskResults.state,
        currentAttemptId: taskResults.currentAttemptId,
        attemptState: resultAttempts.state,
        phase: taskStates.phase,
        assessMode: taskStates.assessMode,
      })
      .from(resultAttempts)
      .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
      .innerJoin(taskStates, eq(taskStates.taskId, resultAttempts.taskId))
      .where(
        and(
          eq(resultAttempts.taskId, input.taskId),
          eq(resultAttempts.resultId, input.goalReviewAuthority.resultId),
          eq(resultAttempts.id, input.goalReviewAuthority.attemptId),
        ),
      )
      .for("update")
      .limit(1);
    if (
      review?.resultState !== "open" ||
      review.currentAttemptId !== input.goalReviewAuthority.attemptId ||
      review.attemptState !== "submitted" ||
      review.phase !== "assess" ||
      !(await assessModeAdmitsResultDecision(tx, input.taskId, review.assessMode))
    ) {
      throw new McpToolError("goal-child Result review authority is stale before branch fence");
    }
    if (
      !goalie ||
      goalie.taskId !== input.goalReviewAuthority.goalTaskId ||
      goalie.wireName !== "coordinator" ||
      goalie.executionGeneration !== input.goalReviewAuthority.executionGeneration ||
      goalie.turnIncarnationId !== input.goalReviewAuthority.spawnIncarnationId ||
      !LIVE_AGENT_STATES.includes(goalie.state as never)
    ) {
      throw new McpToolError("goal-child Result review authority is stale before branch fence");
    }
    const [coordinator] = await tx
      .select({
        id: agents.id,
        state: agents.state,
        freezeToken: agents.goalAcceptanceFreezeToken,
        freezeConfirmedAt: agents.goalAcceptanceFreezeStopConfirmedAt,
      })
      .from(agents)
      .where(
        and(
          eq(agents.id, input.coordinatorAgentId),
          eq(agents.taskId, input.taskId),
          eq(agents.wireName, "coordinator"),
          eq(agents.executionGeneration, input.executionGeneration),
          eq(agents.branchName, input.branch),
        ),
      )
      .for("update")
      .limit(1);
    if (!coordinator) {
      throw new McpToolError("goal-child coordinator branch is not frozen");
    }
    if (
      coordinator.state !== "unknown" ||
      coordinator.freezeToken !== input.freezeToken ||
      coordinator.freezeConfirmedAt === null
    ) {
      throw new McpToolError("goal-child coordinator branch is not frozen");
    }
    const [existing] = await tx
      .select()
      .from(goalChildBranchHeads)
      .where(eq(goalChildBranchHeads.taskId, input.taskId))
      .for("update")
      .limit(1);
    if (
      existing?.coordinatorAgentId === input.coordinatorAgentId &&
      existing.executionGeneration === input.executionGeneration &&
      existing.branch === input.branch &&
      existing.headSha === headSha
    ) {
      return { ...existing, freezeToken: input.freezeToken };
    }
    const [recorded] = existing
      ? await tx
          .update(goalChildBranchHeads)
          .set({
            coordinatorAgentId: input.coordinatorAgentId,
            executionGeneration: input.executionGeneration,
            branch: input.branch,
            headSha,
            revision: sql`${goalChildBranchHeads.revision} + 1`,
            observedAt: new Date(),
          })
          .where(eq(goalChildBranchHeads.taskId, input.taskId))
          .returning()
      : await tx
          .insert(goalChildBranchHeads)
          .values({
            taskId: input.taskId,
            projectId: input.projectId,
            coordinatorAgentId: input.coordinatorAgentId,
            executionGeneration: input.executionGeneration,
            branch: input.branch,
            headSha,
          })
          .returning();
    if (!recorded) throw new McpToolError("goal-child branch head write lost");
    return { ...recorded, freezeToken: input.freezeToken };
  });
}
