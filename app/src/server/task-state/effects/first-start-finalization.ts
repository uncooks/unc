import {
  CATALOG_FIRST_START_RETRY_PREFIX,
  firstStartRecoveryOriginSql,
} from "./first-start-provision-recovery";
import { CLEARED_INTENTIONAL_STOP, CLEARED_RETRY_MARKER } from "@/server/db/lifecycle";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import type { Tx } from "@/server/task-state/tx";
import { rearmEffect } from "./rearm";
import { effectRetryReset } from "./retry-state";
import type { AppDb } from "@/server/db/client";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { agents, taskEffects, taskStates, tasks } from "@/server/db/schema";
import { lockRuntimeCapacity } from "@/server/task-state/runtime-capacity";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { TaskEffectRow } from "./claim";
import { killEffect } from "./lease";

const payloadSchema = z
  .object({
    firstStart: z.literal(true),
  })
  .loose();

export type FirstStartFinalizationResult = "settled" | "lost_owner";

export async function finalizeStaleFirstStart(
  db: AppDb,
  input: { effect: TaskEffectRow; leaseToken: string; error: string },
): Promise<FirstStartFinalizationResult> {
  const payload = payloadSchema.safeParse(input.effect.payload);
  const runtimeId = input.effect.runtimeId;
  const agentId = Number(input.effect.agentId);
  if (
    !payload.success ||
    runtimeId === null ||
    !Number.isSafeInteger(agentId) ||
    String(agentId) !== input.effect.agentId
  ) {
    return "lost_owner";
  }
  return db.transaction(async (tx) => {
    await lockRuntimeCapacity(tx, runtimeId);
    const finish = (result: FirstStartFinalizationResult) => Promise.resolve(result);
    const [task] = await tx
      .select({ id: tasks.id, projectId: tasks.projectId })
      .from(tasks)
      .where(eq(tasks.id, input.effect.taskId))
      .for(TASK_ROW_LOCK)
      .limit(1);
    const [state] = await tx
      .select({ cycle: taskStates.cycle, phase: taskStates.phase, outcome: taskStates.outcome })
      .from(taskStates)
      .where(eq(taskStates.taskId, input.effect.taskId))
      .for("update")
      .limit(1);
    const [agent] = await tx
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.taskId, input.effect.taskId), eq(agents.id, agentId)))
      .for("update")
      .limit(1);
    const [effect] = await tx
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.id, input.effect.id),
          eq(taskEffects.state, "leased"),
          eq(taskEffects.leaseToken, input.leaseToken),
        ),
      )
      .for("update")
      .limit(1);
    const currentPayload = payloadSchema.safeParse(effect?.payload);
    if (!task || !state || !agent || !effect) return finish("lost_owner");
    if (
      effect.effectKind !== "runtime_spawn" ||
      effect.taskId !== input.effect.taskId ||
      effect.runtimeId !== runtimeId ||
      effect.agentId !== input.effect.agentId ||
      effect.executionGeneration !== input.effect.executionGeneration ||
      effect.spawnIncarnationId !== input.effect.spawnIncarnationId ||
      effect.originKey !== input.effect.originKey ||
      effect.originCycle !== input.effect.originCycle ||
      !currentPayload.success ||
      (state.phase !== "closed" && state.outcome === null) ||
      state.cycle !== input.effect.originCycle
    ) {
      return finish("lost_owner");
    }
    const settled = await killEffect(
      tx,
      { id: effect.id, leaseToken: input.leaseToken },
      input.error,
    );
    if (settled.outcome !== "applied") throw new Error("first-start lease changed while locked");
    return finish("settled");
  });
}

/** Settle the rejected effect even when the terminal first-start finalizer has lost its owner. */
export async function settleRejectedFirstStart(
  db: AppDb,
  input: { effect: TaskEffectRow; leaseToken: string; error: string },
): Promise<FirstStartFinalizationResult> {
  const finalized = await finalizeStaleFirstStart(db, input);
  if (finalized === "settled") return finalized;
  const settled = await killEffect(
    db,
    { id: input.effect.id, leaseToken: input.leaseToken },
    input.error,
  );
  return settled.outcome === "applied" ? "settled" : "lost_owner";
}

/** A terminal catalog refusal carries socket-boundary proof, not a diagnostic match. */
export function catalogRefusedFirstStartSql() {
  return and(
    eq(taskEffects.state, "dead"),
    sql`${taskEffects.result}->'catalogRefusedBeforeSend' = 'true'::jsonb`,
  );
}

/** The original task head or a Manual Start's exact agent-lifecycle owner. */
export function recoverableCatalogFirstStartSql() {
  return and(
    catalogRefusedFirstStartSql(),
    sql`EXISTS (
      SELECT 1 FROM ${taskStates}
      WHERE ${taskStates.taskId} = ${taskEffects.taskId}
        AND ${taskStates.cycle} = ${taskEffects.originCycle}
        AND ${taskStates.phase} IN ('plan', 'execute') AND ${taskStates.outcome} IS NULL
        AND (
          ${taskEffects.originKey} = 'lifecycle:' || ${taskStates.lastLifecycleEventId}
          OR (
            jsonb_typeof(${taskEffects.payload}->'firstStartRecovery') = 'object'
            AND ${taskEffects.payload}->>'firstStart' = 'true'
            AND ${firstStartRecoveryOriginSql(taskEffects, "either")}
          )
        )
    )`,
  );
}

/** Recover the frozen launch only with the task/state/agent locked and no competing start. */
export async function rearmCatalogRefusedFirstStart(
  tx: Tx,
  agent: typeof agents.$inferSelect,
): Promise<string | null> {
  const { runtimeId, turnIncarnationId, executionGeneration } = agent;
  if (
    agent.pid !== null ||
    agent.processUnconfirmedAt !== null ||
    runtimeId === null ||
    turnIncarnationId === null ||
    agent.runtimeSpawnAcceptedIncarnationId === turnIncarnationId
  )
    return null;

  const [effect] = await tx
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, agent.taskId),
        eq(taskEffects.effectKind, "runtime_spawn"),
        eq(taskEffects.target, String(agent.id)),
        eq(taskEffects.agentId, String(agent.id)),
        eq(taskEffects.runtimeId, runtimeId),
        eq(taskEffects.executionGeneration, executionGeneration),
        eq(taskEffects.spawnIncarnationId, turnIncarnationId),
        recoverableCatalogFirstStartSql(),
      ),
    )
    .for("update")
    .limit(1);
  if (!effect) return null;

  const spawnIncarnationId = crypto.randomUUID();
  const requested = await appendAndProjectAgentLifecycle(tx, {
    taskId: agent.taskId,
    agentId: agent.id,
    dedupeKey: `${CATALOG_FIRST_START_RETRY_PREFIX}${effect.id}:${turnIncarnationId}`,
    previousLifecycleEventId: agent.lastLifecycleEventId,
    source: "system",
    subjectAlreadyLocked: true,
    payload: {
      type: "AgentLifecycleSpawnRequested",
      agentId: agent.id,
      runtimeId,
      executionGeneration,
      spawnIncarnationId,
      replacesStoppedIncarnationId: turnIncarnationId,
    },
  });
  if (!requested.applied) throw new Error("Catalog first-start retry owner changed");

  if (agent.intentionalStopAt !== null || agent.retryNotBefore !== null) {
    await productionTaskEntityMutationBoundary().mutateInTransaction(
      tx,
      agent.taskId,
      async (ownerTx) => {
        await ownerTx
          .update(agents)
          .set({ ...CLEARED_INTENTIONAL_STOP, ...CLEARED_RETRY_MARKER })
          .where(eq(agents.id, agent.id));
        return { value: undefined, sources: ["agents"] };
      },
    );
  }

  const [rearmed] = await rearmEffect(tx, effect.id, {
    reset: true,
    predicate: catalogRefusedFirstStartSql(),
    changes: {
      ...effectRetryReset,
      spawnIncarnationId,
      autoStartChargedAt: null,
      dispatchConnectionSeq: null,
      dispatchInstanceId: null,
      processAbsentAtSeq: null,
      processAbsentInstanceId: null,
      failureNotice: null,
      result: null,
      // Derive a fresh wire identity without changing the first-start receipt's request id.
      payload: sql`${taskEffects.payload} || jsonb_build_object(
        'restartBudget', 'manual_reset',
        'transientRetries', coalesce(${taskEffects.payload}->'transientRetries', '0'::jsonb)
      )`,
    },
  });
  if (!rearmed) throw new Error("Catalog first-start retry effect changed");
  return rearmed.id;
}
