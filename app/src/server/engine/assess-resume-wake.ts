import { automaticRestartBudget } from "@/server/engine/idle-agent-rest";
import { and, eq } from "drizzle-orm";
import { isSpawnFailureFence } from "@/lib/agent-error-kind";
import { lockLifecycleTaskPrefix } from "@/server/lifecycle/owner-locks";
import { createHash } from "node:crypto";
import { agents, type tasks } from "@/server/db/schema";
import { CLEARED_RETRY_MARKER } from "@/server/db/lifecycle";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { lockRuntimeEligibilityForTask } from "@/server/engine/runtime-pinning";
import type { TaskEffectIntent } from "@/server/task-state/effects/intents";
import type { TaskOwnerMutation } from "@/server/task-state/owner-mutations";
import type { Tx } from "@/server/task-state/tx";

export interface AssessResumeWakePlan {
  /** The runtime the task must be pinned to when the edge commits. */
  runtimeId: string | null;
  /** Empty when the coordinator is still live — that edge needs no wake. */
  mutations: readonly TaskOwnerMutation[];
  effects: readonly TaskEffectIntent[];
}

/**
 * Plan the coordinator wake that `assess_to_execute_resume` demands.
 *
 * Dormancy can stop a coordinator during assessment. Resume therefore carries
 * a runtime_wake effect for the exact agent and an owner mutation that advances
 * its incarnation, both agreeing with the task's runtime pin. Every writer of
 * the edge owes the same pair, so it is built once here.
 *
 * `null` means the stopped coordinator cannot legally be woken: it holds no
 * runtime, its runtime is not the one the task is pinned to, or the project may
 * not reach that runtime. Callers turn that into their own refusal.
 */
export async function planAssessResumeWake(
  db: Tx,
  task: typeof tasks.$inferSelect,
  commandId: string,
): Promise<AssessResumeWakePlan | null> {
  await lockLifecycleTaskPrefix(db, task.id);
  const coordinatorOwner = await getCoordinatorAgentForTask(db, task.id);
  const [coordinator] = coordinatorOwner
    ? await db
        .select()
        .from(agents)
        .where(and(eq(agents.id, coordinatorOwner.id), eq(agents.taskId, task.id)))
        .for("update")
        .limit(1)
    : [];
  if (coordinator && isSpawnFailureFence(coordinator.errorType))
    return { runtimeId: task.runtimeId, mutations: [], effects: [] };
  const stopped =
    coordinator?.pid === null &&
    (coordinator.state === "unknown" || coordinator.state === "errored")
      ? coordinator
      : null;
  if (stopped === null) {
    return { runtimeId: task.runtimeId, mutations: [], effects: [] };
  }
  if (stopped.runtimeId === null) return null;
  if (task.runtimeId !== null && task.runtimeId !== stopped.runtimeId) return null;
  if (!(await lockRuntimeEligibilityForTask(db, stopped.runtimeId, task.id))) {
    return null;
  }

  // Derived from the command id, so a replay of the same command plans the same
  // incarnation and the kernel's replay identity hash still matches.
  const digest = createHash("sha256")
    .update(`${commandId}:agent:${String(stopped.id)}`)
    .digest("hex");
  const incarnation = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
  return {
    runtimeId: stopped.runtimeId,
    mutations: [
      {
        ownerKind: "agent",
        ownerId: stopped.id,
        expected: {
          runtimeId: stopped.runtimeId,
          executionGeneration: stopped.executionGeneration,
          turnIncarnationId: stopped.turnIncarnationId,
          intentionalStopAt: stopped.intentionalStopAt,
          stopReason: stopped.stopReason,
          goalAcceptanceFreezeToken: stopped.goalAcceptanceFreezeToken,
          goalAcceptanceFreezeStopConfirmedAt: stopped.goalAcceptanceFreezeStopConfirmedAt,
          retryNotBefore: stopped.retryNotBefore,
          retryReason: stopped.retryReason,
        },
        changes: {
          runtimeId: stopped.runtimeId,
          executionGeneration: stopped.executionGeneration,
          turnIncarnationId: incarnation,
          intentionalStopAt: null,
          stopReason: null,
          goalAcceptanceFreezeToken: null,
          goalAcceptanceFreezeStopConfirmedAt: null,
          ...CLEARED_RETRY_MARKER,
        },
      },
    ],
    effects: [
      {
        kind: "runtime_wake",
        target: String(stopped.id),
        payload: { reason: "assessment resumed", restartBudget: automaticRestartBudget(stopped) },
        runtimeOwner: {
          runtimeId: stopped.runtimeId,
          agentId: String(stopped.id),
          executionGeneration: stopped.executionGeneration,
          spawnIncarnationId: incarnation,
        },
      },
    ],
  };
}
