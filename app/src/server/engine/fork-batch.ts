import {
  readTaskExecutionPaused,
  TaskExecutionPausedError,
} from "@/server/task-state/pause-policy";
import { isIdleRestedAgent, IDLE_TTL_STOP_REASON } from "./idle-agent-rest";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  agents,
  events,
  forkSpawnAttempts,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import type { Tx } from "@/server/task-state/tx";
import { effectRetryReset } from "@/server/task-state/effects/retry-state";
import type { TaskEntityDependencySource } from "@/server/task-state/entity-dependencies";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import { dreamWakeSchema, armDreamWakeInTransaction } from "./dream-wake";
import { forkSourceOwnerSchema } from "./fork-source-owner";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";

const forkBatchContinuationSchema = z.object({
  batchId: z.string(),
  sourceAgentId: z.number().int(),
  sourceGeneration: z.number().int(),
  sourceRuntimeId: z.string().nullable(),
  sourceOwner: forkSourceOwnerSchema,
  assignerAgentId: z.number().int(),
  assignerWire: z.string(),
  sourceAssignment: z.string().optional(),
  memberRootAttemptIds: z.array(z.string()),
  cancelledRootAttemptIds: z.array(z.string()).optional(),
  sourceAssignmentCancelled: z.boolean().optional(),
  deferredCapture: z.boolean().default(true),
  preparing: z.boolean().default(false),
  callerMode: z.enum(["live_source", "deferred_source"]),
  demand: z.lazy(() => dreamWakeSchema).optional(),
  parentEffectId: z.string().optional(),
  sourceReserved: z.boolean().optional(),
  wakeEffectId: z.string().optional(),
  assignmentSession: z
    .custom<ResolvedMcpSession>(
      (v) => typeof v === "object" && v !== null && "taskId" in v && "agentId" in v,
    )
    .optional(),
  sourceAssignmentError: z.string().optional(),
  failures: z.array(z.object({ wireName: z.string(), error: z.string() })).default([]),
});
export type ForkBatchContinuation = z.infer<typeof forkBatchContinuationSchema>;
export async function readForkBatch(db: AppDbOrTx, batchId: string) {
  const [effect] = await db
    .select()
    .from(taskEffects)
    .where(
      and(
        sql`${taskEffects.effectKind} = 'db_repair'`,
        sql`${taskEffects.payload}->>'repairKey'=${`fork_batch:${batchId}`}`,
      ),
    )
    .limit(1);
  if (!effect) return undefined;
  return {
    effect,
    batch: z.object({ forkBatch: forkBatchContinuationSchema }).parse(effect.payload).forkBatch,
  };
}
export async function armForkBatch(
  db: AppDbOrTx,
  taskId: string,
  batch: ForkBatchContinuation,
): Promise<string> {
  if ("$client" in db)
    return db.transaction(async (tx) => {
      await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).for(TASK_ROW_LOCK);
      return armForkBatch(tx, taskId, batch);
    });
  if (await readTaskExecutionPaused(db, { taskId, agentId: batch.sourceAgentId }))
    throw new TaskExecutionPausedError();
  const [state] = await db
    .select({ cycle: taskStates.cycle })
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId));
  if (!state) throw new Error("fork task not found");
  const key = `fork_batch:${batch.batchId}`;
  const [effect] = await armOriginKeyEffects(
    db,
    { taskId, originKey: stableTaskEffectOriginKey("fork_batch", key), originCycle: state.cycle },
    preallocateEffectIntents([
      {
        kind: "db_repair",
        target: String(batch.sourceAgentId),
        payload: { repairKey: key, forkBatch: forkBatchJson(batch) },
      },
    ]),
  );
  if (!effect) throw new Error("fork continuation failed to arm");
  return effect.id;
}
function forkBatchJson(batch: ForkBatchContinuation) {
  return z.json().parse(JSON.parse(JSON.stringify(batch)));
}
export async function writeForkBatch(
  db: AppDbOrTx,
  effectId: string,
  batch: ForkBatchContinuation,
): Promise<void> {
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- The fork admission task owner holds the batch continuation.
  await db
    .update(taskEffects)
    .set({ payload: { repairKey: `fork_batch:${batch.batchId}`, forkBatch: forkBatchJson(batch) } })
    .where(
      and(
        eq(taskEffects.id, effectId),
        sql`coalesce(${taskEffects.payload}->'forkBatch'->>'sourceAssignmentCancelled', 'false') <> 'true'`,
        sql`coalesce(${taskEffects.payload}->'forkBatch'->>'cancelledRootAttemptIds','[]')='[]'`,
      ),
    );
}

type ForkPauseAttempt = Pick<
  typeof forkSpawnAttempts.$inferSelect,
  | "attemptId"
  | "rootAttemptId"
  | "batchId"
  | "taskId"
  | "agentId"
  | "runtimeId"
  | "generation"
  | "incarnation"
>;

export interface ForkBatchPauseCancellation {
  /** Caller publishes these sources in its task owner transaction. */
  sources: TaskEntityDependencySource[];
  cancelledBatchEffectIds: string[];
  cancelledWakeEffectIds: string[];
  /** Wake these attempt-correlated completion hints only after commit. */
  captureWaiters: { attemptId: string; agentId: number }[];
  sourceWakeChildren: {
    effectId: string;
    agentId: number;
    runtimeId: string;
    executionGeneration: number;
    spawnIncarnationId: string;
    disposition: "proved_unsent" | "sent_or_ambiguous";
  }[];
}

/**
 * DB-only pause seam. The caller holds runtime, task/state, ordered source and
 * destination agents and exact attempt owners, and owns attempt cancellation,
 * retirement, input removal and publication. No process evidence is cleared.
 */
export async function cancelForkBatchForPauseInTransaction(
  tx: Tx,
  input: {
    taskId: string;
    attempts: readonly ForkPauseAttempt[];
    heldSources: readonly (typeof agents.$inferSelect)[];
  },
): Promise<ForkBatchPauseCancellation> {
  if (input.attempts.some((attempt) => attempt.taskId !== input.taskId))
    throw new Error("Fork pause attempt belongs to another task");
  const result: ForkBatchPauseCancellation = {
    sources: [],
    cancelledBatchEffectIds: [],
    cancelledWakeEffectIds: [],
    captureWaiters: input.attempts.map(({ attemptId, agentId }) => ({ attemptId, agentId })),
    sourceWakeChildren: [],
  };
  const batchIds = [
    ...new Set(input.attempts.flatMap((attempt) => (attempt.batchId ? [attempt.batchId] : []))),
  ];
  if (batchIds.length === 0) return result;
  const batches = await tx
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, input.taskId),
        eq(taskEffects.effectKind, "db_repair"),
        inArray(
          sql<string>`${taskEffects.payload}->>'repairKey'`,
          batchIds.map((id) => `fork_batch:${id}`),
        ),
      ),
    )
    .orderBy(asc(taskEffects.id))
    .for("update");
  for (const effect of batches) {
    const batch = z
      .object({ forkBatch: forkBatchContinuationSchema })
      .parse(effect.payload).forkBatch;
    const source = input.heldSources.find(
      (agent) => agent.id === batch.sourceAgentId && agent.taskId === input.taskId,
    );
    if (!source) throw new Error("Fork pause requires the already-held source owner");
    const cancelled = new Set(batch.cancelledRootAttemptIds ?? []);
    for (const attempt of input.attempts)
      if (attempt.batchId === batch.batchId) cancelled.add(attempt.rootAttemptId);
    // A cancelled member abandons this capture fan-in and its source assignment;
    // surviving started members keep their own process and assignment evidence.
    const updated: ForkBatchContinuation = {
      ...batch,
      cancelledRootAttemptIds: [...cancelled].sort(),
      sourceAssignmentCancelled: true,
      sourceReserved: false,
      memberRootAttemptIds: batch.memberRootAttemptIds.filter((id) => !cancelled.has(id)),
      sourceAssignment: undefined,
      demand: batch.demand ? { ...batch.demand, sourceAssignment: undefined } : undefined,
    };
    const wakeIds = [
      ...new Set(
        [batch.wakeEffectId, batch.parentEffectId].filter((id): id is string => id !== undefined),
      ),
    ];
    if (wakeIds.length > 0) {
      const wakes = await tx
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, input.taskId),
            inArray(taskEffects.id, wakeIds),
            eq(taskEffects.effectKind, "db_repair"),
          ),
        )
        .orderBy(asc(taskEffects.id))
        .for("update");
      for (const wake of wakes) {
        const parsed = z.object({ dreamWake: dreamWakeSchema }).safeParse(wake.payload);
        if (
          !parsed.success ||
          parsed.data.dreamWake.mode !== "fork_source" ||
          parsed.data.dreamWake.batchId !== batch.batchId ||
          parsed.data.dreamWake.agentId !== source.id ||
          parsed.data.dreamWake.executionGeneration !== batch.sourceGeneration
        )
          continue;
        const children = await tx
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, input.taskId),
              eq(taskEffects.effectKind, "runtime_wake"),
              eq(taskEffects.agentId, String(source.id)),
              eq(taskEffects.executionGeneration, batch.sourceGeneration),
              sql`${taskEffects.payload}->>'reason' = ${`dream wake:${wake.id}`}`,
            ),
          )
          .orderBy(asc(taskEffects.id))
          .for("update");
        for (const child of children) {
          if (!child.runtimeId || !child.spawnIncarnationId)
            throw new Error("Fork source wake lacks exact identity");
          const provedUnsent =
            child.dispatchedAt === null &&
            (child.state === "pending" ||
              child.state === "leased" ||
              (child.state === "dead" && child.lastError === "cancelled: task paused"));
          result.sourceWakeChildren.push({
            effectId: child.id,
            agentId: source.id,
            runtimeId: child.runtimeId,
            executionGeneration: batch.sourceGeneration,
            spawnIncarnationId: child.spawnIncarnationId,
            disposition: provedUnsent ? "proved_unsent" : "sent_or_ambiguous",
          });
          if (provedUnsent) {
            // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Caller holds task and exact wake owners in the pause transaction.
            await tx
              .update(taskEffects)
              .set({
                state: "dead",
                ...effectRetryReset,
                leaseToken: null,
                leaseExpiresAt: null,
                lastError: "cancelled: task paused",
                updatedAt: dbNow(),
              })
              .where(eq(taskEffects.id, child.id));
            result.cancelledWakeEffectIds.push(child.id);
          }
        }
        // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Caller holds task and fork-source continuation owners in the pause transaction.
        await tx
          .update(taskEffects)
          .set({
            state: "succeeded",
            ...effectRetryReset,
            leaseToken: null,
            leaseExpiresAt: null,
            updatedAt: dbNow(),
            payload: {
              ...z.record(z.string(), z.json()).parse(wake.payload),
              taskPauseCancelled: true,
            },
          })
          .where(eq(taskEffects.id, wake.id));
        result.cancelledWakeEffectIds.push(wake.id);
      }
    }
    // This is the sole writer permitted to install the sticky cancellation.
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Caller holds task and batch owners; cancellation settles only nonphysical fan-in.
    await tx
      .update(taskEffects)
      .set({
        state: "succeeded",
        ...effectRetryReset,
        leaseToken: null,
        leaseExpiresAt: null,
        updatedAt: dbNow(),
        payload: { repairKey: `fork_batch:${batch.batchId}`, forkBatch: forkBatchJson(updated) },
      })
      .where(eq(taskEffects.id, effect.id));
    result.cancelledBatchEffectIds.push(effect.id);
  }
  if (batches.length > 0)
    result.sources = ["task_effects", "task_effects.start_owner", "fork_spawn_attempts"];
  return result;
}
/** Called under runtime/task ownership, in the same commit as the paired destination reservation. */
export async function reserveForkBatchSource(
  db: AppDbOrTx,
  batchId: string,
  attemptId: string,
): Promise<void> {
  const owner = await readForkBatch(db, batchId);
  if (owner?.batch.sourceAssignmentCancelled) throw new Error("cancelled: task paused");
  if (
    owner &&
    (await readTaskExecutionPaused(db, {
      taskId: owner.effect.taskId,
      agentId: owner.batch.sourceAgentId,
    }))
  )
    throw new TaskExecutionPausedError();
  if (!owner?.batch.demand) throw new Error("fork source wake owner absent");
  const wakeEffectId = await armDreamWakeInTransaction(db, owner.effect.taskId, owner.batch.demand);
  // Copy the database timestamp, including precision beyond JavaScript Date.
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Paired source wake and destination reservation share runtime/task ownership.
  await db
    .update(taskEffects)
    .set({
      demandAt: sql`(SELECT demand_at FROM fork_spawn_attempts WHERE attempt_id=${attemptId})`,
      demandOrderId: sql`(SELECT coalesce(demand_order_id,attempt_id) FROM fork_spawn_attempts WHERE attempt_id=${attemptId})`,
    })
    .where(eq(taskEffects.id, wakeEffectId));
  await writeForkBatch(db, owner.effect.id, { ...owner.batch, sourceReserved: true, wakeEffectId });
  await declareTaskEntitySources(db, owner.effect.taskId, [
    "fork_spawn_attempts",
    "task_effects.start_owner",
  ]);
}
/** A reissue remains part of its root's capture barrier. */
export async function forkBatchMembers(db: AppDbOrTx, batch: ForkBatchContinuation) {
  return db
    .select()
    .from(forkSpawnAttempts)
    .where(
      and(
        eq(forkSpawnAttempts.batchId, batch.batchId),
        inArray(forkSpawnAttempts.rootAttemptId, batch.memberRootAttemptIds),
        sql`${forkSpawnAttempts.state}<>'superseded'`,
      ),
    );
}
/** A normal idle rest may release the source process while its fork waits for capacity. */
export async function refreshForkBatchRestOwner(
  db: AppDbOrTx,
  effectId: string,
  batch: ForkBatchContinuation,
  source: typeof agents.$inferSelect,
): Promise<ForkBatchContinuation | null> {
  if (
    batch.sourceAssignmentCancelled ||
    (await readTaskExecutionPaused(db, { taskId: source.taskId, agentId: source.id }))
  )
    return null;
  const owner = batch.sourceOwner;
  if (
    !isIdleRestedAgent(source) ||
    source.executionGeneration !== batch.sourceGeneration ||
    source.sessionId !== owner.sessionId ||
    (source.turnIncarnationId !== owner.incarnationId &&
      source.turnIncarnationId !== owner.wakeIncarnationId)
  )
    return null;
  let head = source.lastLifecycleEventId;
  let rested = false;
  while (head !== owner.lifecycleEventId) {
    if (head === null) return null;
    const [event] = await db.select().from(events).where(eq(events.id, head));
    if (!event || event.lifecycleAgentId !== source.id) return null;
    const payload = event.payload;
    if (payload.type === "AgentLifecycleStopRequested") {
      if (payload.reason !== IDLE_TTL_STOP_REASON) return null;
      rested = true;
    }
    if (
      payload.type === "AgentLifecycleSpawnRequested" &&
      payload.spawnIncarnationId !== owner.wakeIncarnationId
    )
      return null;
    head = event.previousLifecycleEventId;
  }
  if (!rested) return null;
  const sourceOwner = {
    lifecycleEventId: source.lastLifecycleEventId,
    incarnationId: source.turnIncarnationId,
    sessionId: source.sessionId,
    wakeIncarnationId: crypto.randomUUID(),
  };
  const targets = await db
    .select({ agentId: forkSpawnAttempts.agentId, wireName: agents.wireName })
    .from(forkSpawnAttempts)
    .innerJoin(agents, eq(agents.id, forkSpawnAttempts.agentId))
    .where(
      and(
        eq(forkSpawnAttempts.batchId, batch.batchId),
        sql`${forkSpawnAttempts.state}<>'superseded'`,
      ),
    );
  const demand = {
    mode: "fork_source" as const,
    batchId: batch.batchId,
    sourceOwner,
    agentId: source.id,
    executionGeneration: source.executionGeneration,
    witness: new Date().toISOString(),
    assignerAgentId: batch.assignerAgentId,
    assignerWire: batch.assignerWire,
    batch: targets.map((target) => ({ ...target, assignment: "" })),
    ...(batch.sourceAssignment === undefined ? {} : { sourceAssignment: batch.sourceAssignment }),
  };
  const updated = { ...batch, sourceOwner, demand, sourceReserved: false, wakeEffectId: undefined };
  await writeForkBatch(db, effectId, updated);
  return updated;
}
