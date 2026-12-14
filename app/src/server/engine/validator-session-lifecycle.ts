import { readTaskExecutionPaused } from "@/server/task-state/pause-policy";
import { withAgentLifecycleOwner } from "@/server/lifecycle/owner-locks";
import { strandedRepairEpisodeValues } from "@/server/scheduler/stranded-retry";
import { requestTaskDispatch } from "@/server/engine/scheduler-dispatch";
import { and, count, eq, inArray } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, projects, roles, tasks, todos, validations } from "@/server/db/schema";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import { publishCommittedTaskMutationWithoutPreImage } from "@/server/engine/user-signals";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { logStateDecision } from "@/server/logging/state-decisions";
import {
  readActiveValidationOwnerIds,
  readCurrentPlanOwnerId,
} from "@/server/engine/task-owner-state";
import { recordTaskCardUpsert } from "@/server/task-state/card-publication";
import { armLifecycleEffects, preallocateEffectIntents } from "@/server/task-state/effects/arm";
import type { Tx } from "@/server/task-state/tx";

async function readRecycleState(db: AppDb | Tx, taskId: string) {
  const state = await readTaskLifecycleState(db, taskId);
  const currentPlanId = await readCurrentPlanOwnerId(db, taskId);
  const activeValidations = await readActiveValidationOwnerIds(db, taskId);
  return state === null
    ? null
    : {
        ...state,
        currentPlanId,
        activePlanValidationRoundId: activeValidations.plan,
        activeResultValidationRoundId: activeValidations.result,
      };
}

/**
 * On the root, housekeeping cannot fail the work it follows. A caller-owned
 * transaction keeps the recycle decision atomic with the work it follows.
 */
export async function maybeRecycleValidator(
  db: AppDb,
  agentId: string,
  force = false,
): Promise<void> {
  try {
    await recycleValidatorIfOverBudget(db, agentId, force);
  } catch (error) {
    if (!("$client" in db)) throw error;
    logStateDecision({
      subject: "agent",
      subjectId: agentId,
      decision: "obsolete",
      reason: "validator_recycle_failed",
      site: "validation.recycle",
      agentId,
      detail: { error: error instanceof Error ? error.message : String(error) },
    });
  }
}

async function recycleValidatorIfOverBudget(
  db: AppDb,
  agentId: string,
  force: boolean,
): Promise<void> {
  const id = Number.parseInt(agentId, 10);
  if (Number.isNaN(id)) return;
  const recycled = await withAgentLifecycleOwner(db, id, async (tx, freshAgent) => {
    if (await readTaskExecutionPaused(tx, { taskId: freshAgent.taskId, agentId: freshAgent.id }))
      return null;
    if (!freshAgent.roleId) return null;
    const [role] = await tx
      .select({ isValidator: roles.isValidator })
      .from(roles)
      .where(eq(roles.id, freshAgent.roleId))
      .limit(1);
    if (role?.isValidator !== true) return null;
    const [project] = await tx
      .select({ validatorMaxTodos: projects.validatorMaxTodos, projectId: projects.id })
      .from(projects)
      .innerJoin(tasks, eq(tasks.projectId, projects.id))
      .where(eq(tasks.id, freshAgent.taskId))
      .limit(1);
    if (!project) return null;
    const maxTodos = project.validatorMaxTodos;
    // An armed, unconfirmed recycle already owns a stop for this process.
    if (
      freshAgent.validatorRecycleToken !== null &&
      freshAgent.validatorRecycleStopConfirmedAt === null
    ) {
      return null;
    }

    const [completed] = await tx
      .select({ count: count() })
      .from(todos)
      .where(and(eq(todos.targetAgentId, id), eq(todos.completed, true)));
    const completedCount = completed?.count ?? 0;
    const completedSinceRecycle = Math.max(
      0,
      completedCount - (freshAgent.recycleCompletedTodoAnchor ?? 0),
    );
    if (!force && completedSinceRecycle < Math.max(1, maxTodos)) return null;

    const [openTodo] = await tx
      .select({ id: todos.id })
      .from(todos)
      .where(and(eq(todos.targetAgentId, id), eq(todos.completed, false)))
      .limit(1);
    if (openTodo) return null;
    const [runningValidation] = await tx
      .select({ id: validations.id })
      .from(validations)
      .where(
        and(
          eq(validations.validatorAgentId, id),
          inArray(validations.status, ["queued", "running"]),
        ),
      )
      .limit(1);
    if (runningValidation) return null;

    if (freshAgent.runtimeId === null || freshAgent.turnIncarnationId === null) return null;
    const state = await readRecycleState(tx, freshAgent.taskId);
    // Terminal teardown retains the exact owner captured by the close. A
    // child's postcommit recycle must not advance that owner's generation.
    if (state === null || state.phase === "closed") return null;
    const recycleToken = `validator:${String(freshAgent.id)}:recycle:${String(freshAgent.executionGeneration)}`;
    const effectIntents = preallocateEffectIntents([
      {
        kind: "runtime_stop",
        target: String(freshAgent.id),
        payload: { reason: "validator recycle", validatorRecycleToken: recycleToken },
        runtimeOwner: {
          runtimeId: freshAgent.runtimeId,
          agentId: String(freshAgent.id),
          executionGeneration: freshAgent.executionGeneration,
          spawnIncarnationId: freshAgent.turnIncarnationId,
        },
      },
    ]);
    const lifecycle = await appendAndProjectAgentLifecycle(tx, {
      taskId: freshAgent.taskId,
      agentId: freshAgent.id,
      dedupeKey: `validator-recycle:${String(freshAgent.id)}:${String(freshAgent.executionGeneration)}`,
      previousLifecycleEventId: freshAgent.lastLifecycleEventId,
      source: "system",
      subjectAlreadyLocked: true,
      payload: {
        type: "AgentLifecycleStopRequested",
        agentId: freshAgent.id,
        runtimeId: freshAgent.runtimeId,
        executionGeneration: freshAgent.executionGeneration,
        spawnIncarnationId: freshAgent.turnIncarnationId,
        reason: "validator recycle",
        state: "unknown",
      },
      lockOwners: () => Promise.resolve(undefined),
      onApplied: async (ownerTx, event) => {
        await ownerTx
          .update(agents)
          .set({
            validatorRecycleToken: recycleToken,
            validatorRecycleStopConfirmedAt: null,
            ...strandedRepairEpisodeValues({
              validatorRecycleToken: recycleToken,
              validatorRecycleStopConfirmedAt: null,
            }),
            recycleCompletedTodoAnchor: completedCount,
          })
          .where(
            and(
              eq(agents.id, freshAgent.id),
              eq(agents.executionGeneration, freshAgent.executionGeneration),
            ),
          );
        await armLifecycleEffects(
          ownerTx,
          { taskId: freshAgent.taskId, lifecycleEventId: event.id, originCycle: state.cycle },
          effectIntents,
        );
        await recordTaskCardUpsert(ownerTx, {
          projectId: project.projectId,
          taskId: freshAgent.taskId,
          writerKind: "agent",
        });
        return { value: undefined, taskViewsChanged: true };
      },
    });
    if (lifecycle.applied) await requestTaskDispatch(tx, freshAgent.taskId);
    return { taskId: freshAgent.taskId, lifecycle };
  });
  if (recycled) {
    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId: recycled.taskId,
      signals: [{ tag: "agentChanged" }],
    });
  }
}
