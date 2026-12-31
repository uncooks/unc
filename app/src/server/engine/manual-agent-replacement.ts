import { recordRecoveryContinue } from "@/server/engine/recovery-continue";
import { withUnsentDispatchContention } from "@/server/task-state/effects/lock-contention";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { NORMAL_RUNTIME_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import { activeConversationBranchRolloverSql } from "@/server/engine/results/conversation-branch-rollover-query";
import { reportPublicFailure } from "@/server/public-error";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { getColumns, and, eq, inArray, sql } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import { agents, taskEffects, tasks, taskStates, validations } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import {
  armLifecycleEffects,
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import { exactStoppedProcessEvidence } from "@/server/task-state/effects/stop-journal";
import type { EffectHandlerResult } from "@/server/task-state/effects/routing";
import {
  dbRepairPayloadSchema,
  runtimeStopPayloadSchema,
} from "@/server/task-state/effects/intents";
import { dbNow } from "@/server/db/sql-clock";
import { CLEARED_INTENTIONAL_STOP, CLEARED_RETRY_MARKER } from "@/server/db/lifecycle";
import { lockRuntimeCapacity } from "@/server/task-state/runtime-capacity";
import { lockRuntimeEligibilityForTask } from "./runtime-pinning";
import { productionTaskEntityMutationBoundary } from "./user-signals";
import { dispatchRuntimeSpawnEffectById } from "@/server/task-state/effects/runtime-spawn";
import { failRunningValidationsForAgent } from "@/server/engine/validation";
import type { ValidatorLossCode } from "@/server/engine/validator-loss-cause";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
export const MANUAL_REPLACEMENT_PREFIX = "manual_replacement:";
export const manualReplacementReason = (effectId: string): string =>
  `${MANUAL_REPLACEMENT_PREFIX}${effectId}`;
/** The replacement stop an agent's `stopReason` names, or null for any other reason. */
export const manualReplacementStopId = (stopReason: string | null): string | null =>
  stopReason?.startsWith(MANUAL_REPLACEMENT_PREFIX)
    ? stopReason.slice(MANUAL_REPLACEMENT_PREFIX.length)
    : null;

const VALIDATOR_RESTART_LOSS_PREFIX = "validator_restart_loss:";
export const validatorLossOriginKey = (ownerId: string) =>
  stableTaskEffectOriginKey("validator_restart_loss", ownerId);

interface RetirementWitness {
  runtimeId: string | null;
  spawnIncarnationId: string | null;
}

/**
 * Capture the exact passes whose validator process ownership ends. The caller
 * holds the owner task row lock, which every validation admission also takes.
 * Retirement can record its process identity even when no pass needs settlement.
 */
export async function armValidatorRestartLoss(
  tx: Tx,
  input: {
    taskId: string;
    originCycle: number;
    agentId: number;
    executionGeneration: number;
    ownerId: string;
    reason: string;
    unavailableCode?: ValidatorLossCode;
  } & (
    | { mode?: "exit"; witness?: never; witnessWhenEmpty?: never }
    | { mode: "retirement"; witness: RetirementWitness; witnessWhenEmpty: boolean }
  ),
): Promise<string | null> {
  const running = await tx
    .select({ id: validations.id })
    .from(validations)
    .where(
      and(
        eq(validations.validatorAgentId, input.agentId),
        eq(validations.validatorExecutionGeneration, input.executionGeneration),
        input.mode === "exit"
          ? inArray(validations.status, ["running", "errored"])
          : eq(validations.status, "running"),
      ),
    )
    .orderBy(validations.id);
  if (running.length === 0 && !(input.mode === "retirement" && input.witnessWhenEmpty)) return null;
  const [row] = await armOriginKeyEffects(
    tx,
    {
      taskId: input.taskId,
      originCycle: input.originCycle,
      originKey: validatorLossOriginKey(input.ownerId),
    },
    preallocateEffectIntents([
      {
        kind: "db_repair",
        target: String(input.agentId),
        payload: {
          repairKey: `${VALIDATOR_RESTART_LOSS_PREFIX}${String(input.agentId)}:${String(input.executionGeneration)}:${input.ownerId}`,
          validatorRestartLoss: {
            validationIds: running.map((pass) => pass.id),
            reason: input.reason,
            ...(input.unavailableCode === undefined
              ? {}
              : { unavailableCode: input.unavailableCode }),
            ...(input.mode !== undefined ? { mode: input.mode } : {}),
            ...(input.mode === "retirement" ? { witness: input.witness } : {}),
          },
        },
      },
    ]),
  );
  return row?.id ?? null;
}

/** A retirement's exact process identity remains a loss owner after the repair settles. */
export async function findRetirementLossWitness(
  tx: Tx,
  input: {
    taskId: string;
    agentId: number;
    executionGeneration: number;
  } & RetirementWitness,
): Promise<boolean> {
  const [row] = await tx
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, input.taskId),
        eq(taskEffects.effectKind, "db_repair"),
        eq(taskEffects.target, String(input.agentId)),
        sql`starts_with(${taskEffects.originKey}, ${validatorLossOriginKey("retire:")})`,
        sql`starts_with(${taskEffects.payload}->>'repairKey', ${`${VALIDATOR_RESTART_LOSS_PREFIX}${String(input.agentId)}:${String(input.executionGeneration)}:retire:`})`,
        sql`${taskEffects.payload}->'validatorRestartLoss'->>'mode' = 'retirement'`,
        sql`jsonb_typeof(${taskEffects.payload}->'validatorRestartLoss'->'witness') = 'object'`,
        sql`${taskEffects.payload}->'validatorRestartLoss'->'witness' ? 'runtimeId'`,
        sql`${taskEffects.payload}->'validatorRestartLoss'->'witness' ? 'spawnIncarnationId'`,
        sql`${taskEffects.payload}->'validatorRestartLoss'->'witness'->>'runtimeId' IS NOT DISTINCT FROM ${input.runtimeId}`,
        sql`${taskEffects.payload}->'validatorRestartLoss'->'witness'->>'spawnIncarnationId' IS NOT DISTINCT FROM ${input.spawnIncarnationId}`,
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** Settles exactly the captured passes; the loss writer rechecks each under its lock. */
export async function settleValidatorRestartLoss(
  db: AppDb,
  repair: TaskEffectRow,
): Promise<EffectHandlerResult> {
  const payload = dbRepairPayloadSchema.safeParse(repair.payload);
  const [agentText, generationText] = payload.success
    ? payload.data.repairKey.slice(VALIDATOR_RESTART_LOSS_PREFIX.length).split(":")
    : [];
  const agentId = Number(agentText);
  const generation = Number(generationText);
  const loss = payload.success ? payload.data.validatorRestartLoss : undefined;
  if (
    !loss ||
    !Number.isSafeInteger(agentId) ||
    !Number.isSafeInteger(generation) ||
    repair.target !== String(agentId)
  )
    return { outcome: "compensated", error: "Validator restart loss identity missing" };
  if (loss.validationIds.length === 0) return { outcome: "succeeded" };
  try {
    await failRunningValidationsForAgent(
      db,
      agentId,
      generation,
      undefined,
      false,
      undefined,
      undefined,
      {
        validationIds: loss.validationIds,
        reason: loss.reason,
        ...(loss.unavailableCode === undefined ? {} : { unavailableCode: loss.unavailableCode }),
        keepValidatorProcess: true,
      },
    );
    return { outcome: "succeeded" };
  } catch (error) {
    return { outcome: "retryable", error: reportPublicFailure(error, "validator-restart-loss") };
  }
}

/** The caller holds task, task-state and agent locks, including command replay admission. */
export async function armManualAgentReplacement(
  db: AppDb | Tx,
  tx: Tx,
  agent: typeof agents.$inferSelect,
  cycle: number,
  commandId: string,
  restartBudget: "manual_reset" | "charge" = "manual_reset",
  continueTurn?: true,
): Promise<string> {
  if (!agent.runtimeId || !agent.turnIncarnationId || !agent.lastLifecycleEventId)
    throw new Error("Manual replacement requires an exact process incarnation");
  if (agent.stopReason?.startsWith(MANUAL_REPLACEMENT_PREFIX))
    throw new Error("Manual replacement is already pending");
  const [intent] = preallocateEffectIntents([
    {
      kind: "runtime_stop",
      target: String(agent.id),
      payload: {
        reason: "manual replacement",
        manualReplacement: {
          commandId,
          restartBudget,
          ...(continueTurn ? { continueTurn } : {}),
        },
      },
      runtimeOwner: {
        runtimeId: agent.runtimeId,
        agentId: String(agent.id),
        executionGeneration: agent.executionGeneration,
        spawnIncarnationId: agent.turnIncarnationId,
      },
    },
  ]);
  if (!intent) throw new Error("Manual replacement stop was not allocated");
  const lifecycle = await appendAndProjectAgentLifecycle<null>(tx, {
    taskId: agent.taskId,
    agentId: agent.id,
    previousLifecycleEventId: agent.lastLifecycleEventId,
    dedupeKey: `manual-agent-replacement:${commandId}`,
    source: "user",
    subjectAlreadyLocked: true,
    payload: {
      type: "AgentLifecycleStopRequested",
      agentId: agent.id,
      runtimeId: agent.runtimeId,
      executionGeneration: agent.executionGeneration,
      spawnIncarnationId: agent.turnIncarnationId,
      reason: "manual replacement",
    },
    lockOwners: () => Promise.resolve(),
    onApplied: async (writer, event) => {
      await productionTaskEntityMutationBoundary(
        "$client" in db ? db : undefined,
      ).mutateInTransaction(writer, agent.taskId, async (ownerTx) => {
        await ownerTx
          .update(agents)
          .set({
            intentionalStopAt: new Date(),
            stopReason: manualReplacementReason(intent.id),
            ...CLEARED_RETRY_MARKER,
          })
          .where(eq(agents.id, agent.id));
        return { value: undefined, sources: ["agents"] as const };
      });
      await armLifecycleEffects(
        writer,
        {
          taskId: agent.taskId,
          lifecycleEventId: event.id,
          originCycle: cycle,
        },
        [intent],
      );
      return { value: null, taskViewsChanged: true };
    },
  });
  if (!lifecycle.applied) throw new Error("Manual replacement process owner changed");
  return intent.id;
}

/** The lease of a stop the runtime acknowledged, or exit and absence facts in the journal. */
type ManualReplacementStopProof = { leaseToken: string } | "journal";

/** Proof of the stopped process commits a database-only continuation before any replacement work. */
export async function confirmManualAgentReplacementStop(
  db: AppDb,
  stop: TaskEffectRow,
  proof: ManualReplacementStopProof,
): Promise<string | null> {
  const boundary = productionTaskEntityMutationBoundary(db);
  return boundary.settle(
    db.transaction((tx) =>
      boundary.mutateInTransaction(tx, stop.taskId, async (ownerTx) => {
        const value = await confirmManualAgentReplacementStopInTransaction(ownerTx, stop, proof);
        return { value, sources: value === null ? [] : ["task_effects"] };
      }),
    ),
    [stop.taskId],
  );
}

/**
 * Confirm one replacement stop inside the caller's entity boundary, which
 * declares `task_effects` when this returns the continuation id.
 */
export async function confirmManualAgentReplacementStopInTransaction(
  tx: Tx,
  stop: Pick<TaskEffectRow, "id" | "taskId" | "agentId">,
  proof: ManualReplacementStopProof,
): Promise<string | null> {
  await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, stop.taskId)).for(TASK_ROW_LOCK);
  const [state] = await tx
    .select()
    .from(taskStates)
    .where(eq(taskStates.taskId, stop.taskId))
    .for("update");
  const [agent] = await tx
    .select()
    .from(agents)
    .where(and(eq(agents.id, Number(stop.agentId)), eq(agents.taskId, stop.taskId)))
    .for("update");
  const [owned] = await tx
    .select()
    .from(taskEffects)
    .where(eq(taskEffects.id, stop.id))
    .for("update");
  if (
    !state ||
    !agent ||
    !owned ||
    owned.state === "dead" ||
    agent.runtimeId !== owned.runtimeId ||
    agent.executionGeneration !== owned.executionGeneration ||
    agent.turnIncarnationId !== owned.spawnIncarnationId ||
    agent.stopReason !== manualReplacementReason(stop.id)
  )
    return null;
  const proved =
    proof === "journal"
      ? await exactStoppedProcessEvidence(tx, agent, owned)
      : owned.state === "leased" && owned.leaseToken === proof.leaseToken;
  if (!proved) return null;
  const repairKey = manualReplacementReason(stop.id);
  const rows = await armOriginKeyEffects(
    tx,
    {
      taskId: stop.taskId,
      originCycle: state.cycle,
      originKey: stableTaskEffectOriginKey("manual_replacement", stop.id),
    },
    preallocateEffectIntents([
      {
        kind: "db_repair",
        target: String(agent.id),
        payload: { repairKey },
      },
    ]),
  );
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Every caller runs this inside an entity boundary that declares task_effects.
  await tx
    .update(taskEffects)
    .set({
      state: "succeeded",
      attemptState: "acked",
      leaseToken: null,
      leaseExpiresAt: null,
      ambiguousAt: null,
      ambiguityDetail: null,
      lastError: null,
      updatedAt: dbNow(),
    })
    .where(eq(taskEffects.id, stop.id));
  return rows[0]?.id ?? null;
}

class ConversationRolloverPendingError extends Error {}

/** Runtime capacity is locked ahead of task and agent owners, as for ordinary spawn admission. */
export async function recoverManualAgentReplacement(
  db: AppDb,
  repair: TaskEffectRow,
): Promise<EffectHandlerResult> {
  const payload = repair.payload;
  if (
    !payload ||
    typeof payload !== "object" ||
    !("repairKey" in payload) ||
    typeof payload.repairKey !== "string" ||
    !payload.repairKey.startsWith(MANUAL_REPLACEMENT_PREFIX)
  )
    return { outcome: "compensated", error: "Manual replacement repair identity missing" };
  const stopId = payload.repairKey.slice(MANUAL_REPLACEMENT_PREFIX.length);
  const [stop] = await db.select().from(taskEffects).where(eq(taskEffects.id, stopId));
  const parsed = runtimeStopPayloadSchema.safeParse(stop?.payload);
  if (
    !stop ||
    stop.taskId !== repair.taskId ||
    stop.agentId !== repair.target ||
    stop.effectKind !== "runtime_stop" ||
    stop.state !== "succeeded" ||
    !stop.runtimeId ||
    !parsed.success ||
    !("manualReplacement" in parsed.data) ||
    !parsed.data.manualReplacement
  )
    return { outcome: "compensated", error: "Manual replacement stop is unconfirmed" };
  const runtimeId = stop.runtimeId;
  const restartBudget = parsed.data.manualReplacement.restartBudget ?? "manual_reset";
  const continueTurn = parsed.data.manualReplacement.continueTurn === true;
  try {
    const boundary = productionTaskEntityMutationBoundary(db);
    const childId = await boundary.settle(
      withUnsentDispatchContention("manual replacement conversion", () =>
        db.transaction(async (tx) => {
          const runtime = await lockRuntimeCapacity(tx, runtimeId);
          if (!runtime || !(await lockRuntimeEligibilityForTask(tx, runtime.id, stop.taskId)))
            throw new Error("Manual replacement runtime is unavailable");
          return boundary.mutateInTransaction(tx, stop.taskId, async (ownerTx) => {
            const value = await convert(ownerTx, runtime, stop);
            return { value, sources: value === null ? [] : ["agents", "task_effects"] };
          });
        }),
      ),
      [stop.taskId],
    );
    async function convert(
      tx: Tx,
      runtime: { id: string },
      stop: TaskEffectRow,
    ): Promise<string | null> {
      const [task] = await tx
        .select()
        .from(tasks)
        .where(eq(tasks.id, stop.taskId))
        .for(TASK_ROW_LOCK);
      const [state] = await tx
        .select({
          ...getColumns(taskStates),
          rolloverActive: activeConversationBranchRolloverSql(taskStates.taskId),
        })
        .from(taskStates)
        .where(eq(taskStates.taskId, stop.taskId))
        .for("update");
      const [agent] = await tx
        .select()
        .from(agents)
        .where(and(eq(agents.id, Number(stop.agentId)), eq(agents.taskId, stop.taskId)))
        .for("update");
      const [lease] = await tx
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.id, repair.id),
            eq(taskEffects.state, "leased"),
            eq(taskEffects.leaseToken, repair.leaseToken ?? ""),
          ),
        )
        .for("update");
      if (!lease) return null;
      if (
        !task ||
        !state ||
        state.phase === "closed" ||
        task.errorArchivedAt !== null ||
        !agent ||
        agent.runtimeId !== stop.runtimeId ||
        agent.executionGeneration !== stop.executionGeneration ||
        agent.turnIncarnationId !== stop.spawnIncarnationId ||
        agent.stopReason !== manualReplacementReason(stop.id)
      )
        return null;
      if (state.rolloverActive) throw new ConversationRolloverPendingError();
      const spawnIncarnationId = crypto.randomUUID();
      const continueInput = continueTurn
        ? await recordRecoveryContinue(tx, {
            task,
            agent,
            runtimeId: runtime.id,
            dedupeKey: `api-key-recovery:${stop.id}:continue`,
          })
        : null;

      const [intent] = preallocateEffectIntents([
        {
          kind: "runtime_spawn",
          target: String(agent.id),
          payload: {
            requestId: ulid(),
            restartBudget,
            ...(continueInput === null ? {} : { continueInput }),
          },
          runtimeOwner: {
            runtimeId: runtime.id,
            agentId: String(agent.id),
            executionGeneration: agent.executionGeneration,
            spawnIncarnationId,
          },
        },
      ]);
      if (!intent) throw new Error("Manual replacement spawn was not allocated");
      await appendAndProjectAgentLifecycle<null>(tx, {
        taskId: agent.taskId,
        agentId: agent.id,
        previousLifecycleEventId: agent.lastLifecycleEventId,
        dedupeKey: `manual-agent-replacement-spawn:${stop.id}`,
        source: "system",
        subjectAlreadyLocked: true,
        payload: {
          type: "AgentLifecycleSpawnRequested",
          agentId: agent.id,
          runtimeId: runtime.id,
          executionGeneration: agent.executionGeneration,
          spawnIncarnationId,
          replacesStoppedIncarnationId: stop.spawnIncarnationId ?? undefined,
        },
        lockOwners: () => Promise.resolve(),
        onApplied: async (writer, event) => {
          await boundary.mutateInTransaction(writer, agent.taskId, async (ownerTx) => {
            await ownerTx
              .update(agents)
              .set({
                ...CLEARED_INTENTIONAL_STOP,
                ...CLEARED_RETRY_MARKER,
                errorType: null,
                errorCoordinatorNotifiedAt: null,
                lastErrorKind: null,
                lastErrorProviderCode: null,
                lastErrorMessage: null,
                lastErrorAt: null,
                systemInputCount: 0,
                resumeNudgePending: false,
                shutdownRequestedAt: null,
                dreamingRequestedAt: null,
                dreamingQueuedAt: null,
              })
              .where(eq(agents.id, agent.id));
            return { value: undefined, sources: ["agents"] as const };
          });
          await armLifecycleEffects(
            writer,
            { taskId: agent.taskId, lifecycleEventId: event.id, originCycle: state.cycle },
            [intent],
          );
          return { value: null, taskViewsChanged: true };
        },
      });
      // Child ownership and repair settlement share the lifecycle commit.
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- convert runs inside the inline entity boundary above with agents and task_effects declared.
      await tx
        .update(taskEffects)
        .set({
          state: "succeeded",
          attemptState: "acked",
          leaseToken: null,
          leaseExpiresAt: null,
          updatedAt: dbNow(),
        })
        .where(eq(taskEffects.id, repair.id));
      // The stop resolves as the Start the user asked for through this binding.
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- convert runs inside the inline entity boundary above with agents and task_effects declared.
      await tx
        .update(taskEffects)
        .set({
          result: {
            childEffectId: intent.id,
            spawnIncarnationId,
            executionGeneration: agent.executionGeneration,
          },
          updatedAt: dbNow(),
        })
        .where(eq(taskEffects.id, stop.id));
      return intent.id;
    }
    if (childId) {
      // The child remains durable if eager dispatch fails or the process restarts here.
      try {
        await dispatchRuntimeSpawnEffectById(db, childId);
      } catch (error) {
        console.warn("[manual-agent-replacement] spawn dispatch deferred", error);
      }
      return { outcome: "settled" };
    }
    return { outcome: "succeeded" };
  } catch (error) {
    if (error instanceof UnsentDispatchContentionError)
      return { outcome: "contention_waiting", site: error.site };
    if (error instanceof ConversationRolloverPendingError)
      return { outcome: "waiting", reason: "conversation branch rollover owns replacement" };
    return { outcome: "retryable", error: reportPublicFailure(error, "manual-agent-replacement") };
  }
}

/**
 * A rejected stop leaves the same process available for another deliberate
 * Start. Passes admitted for the replacement that will not come are settled
 * by the validator restart loss repair armed with the marker's clearing.
 */
export async function rejectManualAgentReplacementStop(
  db: AppDb,
  stop: TaskEffectRow,
): Promise<void> {
  const boundary = productionTaskEntityMutationBoundary(db);
  const lossRepairId = await boundary.settle(
    db.transaction((tx) =>
      boundary.mutateInTransaction(tx, stop.taskId, async (ownerTx) => {
        await ownerTx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, stop.taskId))
          .for(TASK_ROW_LOCK);
        const [state] = await ownerTx
          .select({ taskId: taskStates.taskId, cycle: taskStates.cycle })
          .from(taskStates)
          .where(eq(taskStates.taskId, stop.taskId))
          .for("update");
        const [agent] = await ownerTx
          .select()
          .from(agents)
          .where(and(eq(agents.id, Number(stop.agentId)), eq(agents.taskId, stop.taskId)))
          .for("update");
        if (
          !state ||
          !agent ||
          agent.runtimeId !== stop.runtimeId ||
          agent.executionGeneration !== stop.executionGeneration ||
          agent.turnIncarnationId !== stop.spawnIncarnationId ||
          agent.stopReason !== manualReplacementReason(stop.id)
        )
          return { value: null, sources: [] };
        await ownerTx
          .update(agents)
          .set({ intentionalStopAt: null, stopReason: null })
          .where(eq(agents.id, agent.id));
        const repairId = await armValidatorRestartLoss(ownerTx, {
          taskId: stop.taskId,
          originCycle: state.cycle,
          agentId: agent.id,
          executionGeneration: agent.executionGeneration,
          ownerId: `${stop.id}:rejected`,
          reason: "the validator restart was rejected by the runtime",
        });
        return {
          value: repairId,
          sources: repairId === null ? ["agents"] : ["agents", "task_effects"],
        };
      }),
    ),
    [stop.taskId],
  );
  if (lossRepairId !== null) await dispatchValidatorRestartLoss(db, lossRepairId);
}

/** Eager post-commit settlement; the ordinary effect sweep recovers a failure here. */
export async function dispatchValidatorRestartLoss(db: AppDb, repairId: string): Promise<void> {
  try {
    await runEffectSweep(db, {
      kinds: NORMAL_RUNTIME_EFFECT_KINDS,
      effectIds: [repairId],
      limit: 1,
    });
  } catch (error) {
    console.warn("[manual-agent-replacement] validator restart loss deferred", error);
  }
}
