import { lockRuntimeAuthorityGates } from "@/server/runtime/authority-gate";
import { stoppedRuntimeEvidenceSql } from "@/server/task-state/effects/stop-journal";
import { settleLockedStopFromExit } from "@/server/task-state/effects/settle-runtime-stop-exit";
import { isTaskPauseStopPayload } from "@/server/runtime/task-pause";
import {
  findTaskPauseStop,
  projectTaskPauseProcessAbsence,
  runTaskPauseEffectTransaction,
} from "@/server/runtime/task-pause";
import { confirmValidatorRecycleStop } from "@/server/task-state/effects/validator-recycle-confirmation";
import { effectAgentIdIntegerSql } from "@/server/task-state/runtime-capacity";
import { effectRetryReset } from "@/server/task-state/effects/retry-state";
import { lockLifecycleTaskPrefix } from "@/server/lifecycle/owner-locks";
/**
 * Settle runtime command effects whose target process the runtime no longer has.
 *
 * A runtime command effect `E` is lost when all of these hold on its own row:
 *
 * 1. `E` is a dispatched, open runtime command with an exact incarnation.
 * 2. `process_absent_at_seq > dispatch_connection_seq`: an ActiveAgents
 *    snapshot from a later connection than `E`'s send omitted `E`'s exact
 *    `(agent, generation, incarnation)`. The snapshot transaction stamps it.
 * 3. One of:
 *    - (a) `E` is a `runtime_spawn`/`runtime_wake` the runtime acked
 *      (`spawn_ack_without_evidence`). The runtime inserts its spawn
 *      reservation before it acks, on the dispatch socket, and opens the next
 *      connection only after that socket closes. So the stamping snapshot was
 *      taken after admission, and a process it does not report has ended.
 *    - (b) `dispatch_instance_id` and `process_absent_instance_id` are both
 *      set and differ: the process that held the command is gone. The runtime
 *      command worker outlives reconnects of one process, so a same-process
 *      snapshot proves nothing for a command it has not admitted.
 *
 * Each new dispatch and each in-place first-start re-arm clears the stamp.
 *
 * A dispatched `runtime_input` is also settled on the runtime's own proof that
 * it never enqueued the input: the exact `unknown agent: <its agent>` refusal.
 * The runtime raises it before enqueueing anything, and its command replay
 * cache returns that first ACK for any identical retry. `handleRuntimeInput`
 * records the refusal as ambiguity kind `runtime_input_unknown_agent`, so the
 * proof survives a lost lease or a failed settlement for the backstop.
 *
 * A successful or cancelled close retires the task's ambiguous inputs in its
 * own transaction (`retireAmbiguousRuntimeInputsOnClose`); later ambiguity on
 * such a task is written dead by `markAmbiguous`/`failEffect`.
 */
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  ne,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { ulid } from "ulid";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  pendingAgentInputs,
  runtimes,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { IDLE_TTL_STOP_REASON } from "@/server/engine/idle-agent-rest";
import { confirmManualAgentReplacementStopInTransaction } from "@/server/engine/manual-agent-replacement";
import { ensureQueuedInputOwner } from "@/server/engine/spawn-repair";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import { dispatchedStopLeaseDeadlineSql } from "@/server/db/effective-due";
import { dbNow } from "@/server/db/sql-clock";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import { RESUME_CONTINUE_NUDGE } from "@/server/engine/messages/nudges";
import {
  continueInputTranscript,
  insertPendingAgentInput,
} from "@/server/engine/pending-input-insert";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { isRuntimeSessionLiveTx, runtimeSessionLiveSql } from "@/server/runtime/connection-lease";
import { requestDispatch } from "@/server/scheduler/wakeups";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import {
  buildEffectAmbiguityDetail,
  sanitizeEffectDiagnostic,
} from "@/server/task-state/effects/sanitize";
import { settleEffectOwnerMutation } from "@/server/task-state/effects/settlement";
import {
  CLOSED_TASK_INPUT_ERROR,
  REJECTED_INPUT_ERROR,
  RUNTIME_INPUT_UNKNOWN_AGENT,
  runtimeInputClosedTaskSql,
} from "@/server/task-state/effects/lease";
import type { TaskEntityDependencySource } from "@/server/task-state/entity-dependencies";
import type { Tx } from "@/server/task-state/tx";
import { settleLostRuntimeStart } from "@/server/runtime/signals";
import { unclaimPendingInputsForIncarnation } from "@/server/engine/pending-input-outbox";
import { killFailedRuntimeStartEffect } from "@/server/task-state/effects/runtime-spawn-settlement";
import { recordDreamWakeNoSend } from "@/server/engine/dream-wake";
import {
  confirmGoalAcceptanceFreezeFromLoss,
  projectFrozenOwnerProcessLoss,
} from "@/server/task-state/effects/runtime-stop";
export const LOST_RUNTIME_COMMAND_KINDS = [
  "runtime_spawn",
  "runtime_wake",
  "runtime_input",
  "runtime_stop",
  "input_interrupt",
  "replanning_interrupt",
] as const;

const ACKED_START_AMBIGUITY = "spawn_ack_without_evidence";
const LOST_TARGET_ERROR = "runtime lost the target process";
export { CLOSED_TASK_INPUT_ERROR, REJECTED_INPUT_ERROR, RUNTIME_INPUT_UNKNOWN_AGENT };

function openDispatchedRuntimeCommand(): SQL | undefined {
  return and(
    inArray(taskEffects.effectKind, [...LOST_RUNTIME_COMMAND_KINDS]),
    sql`${taskEffects.state} IN ('leased', 'ambiguous')`,
    sql`${taskEffects.attemptState} = 'dispatched'`,
    isNotNull(taskEffects.spawnIncarnationId),
    isNotNull(taskEffects.runtimeId),
    isNotNull(taskEffects.agentId),
    isNotNull(taskEffects.executionGeneration),
  );
}

/** The loss predicate on `task_effects` columns alone. */
function lostRuntimeCommandPredicate(): SQL | undefined {
  return and(
    openDispatchedRuntimeCommand(),
    isNotNull(taskEffects.processAbsentAtSeq),
    sql`${taskEffects.processAbsentAtSeq} > ${taskEffects.dispatchConnectionSeq}`,
    or(
      and(
        inArray(taskEffects.effectKind, ["runtime_spawn", "runtime_wake"]),
        sql`${taskEffects.ambiguityDetail}->>'kind' = ${ACKED_START_AMBIGUITY}`,
      ),
      and(
        isNotNull(taskEffects.dispatchInstanceId),
        isNotNull(taskEffects.processAbsentInstanceId),
        ne(taskEffects.dispatchInstanceId, taskEffects.processAbsentInstanceId),
      ),
    ),
  );
}

/** A dispatched `runtime_input` its runtime refused with `unknown agent: <its agent>`. */
function runtimeInputRefusalPredicate(): SQL | undefined {
  return and(
    openDispatchedRuntimeCommand(),
    sql`${taskEffects.effectKind} = 'runtime_input'`,
    sql`${taskEffects.state} = 'ambiguous'`,
    // A literal, so a generic plan can prove `task_effects_runtime_input_refusal_idx`.
    sql`(${taskEffects.ambiguityDetail}->>'kind') = ${sql.raw(`'${RUNTIME_INPUT_UNKNOWN_AGENT}'`)}`,
  );
}

/** Either settlement proof, for point lookups of one effect. */
function settleableRuntimeCommandPredicate(): SQL | undefined {
  return or(lostRuntimeCommandPredicate(), runtimeInputRefusalPredicate());
}

const ambiguousRecycle = sql`${taskEffects.effectKind} = 'runtime_stop'
  AND ${taskEffects.attemptState} = 'dispatched' AND ${taskEffects.state} = 'ambiguous'`;
const expiredRecycle = sql`${dispatchedStopLeaseDeadlineSql(taskEffects)} <= statement_timestamp()`;

/** Confirmed exact recycle stops retain continuation ownership even without a command ACK. */
function confirmedRecycleContinuation(
  eligible = or(ambiguousRecycle, expiredRecycle),
): SQL | undefined {
  return and(
    eligible,
    isNotNull(taskEffects.spawnIncarnationId),
    // Resolve the exact agent before comparing the rest of its owner tuple.
    sql`(SELECT true FROM LATERAL (
      SELECT * FROM ${agents}
      WHERE ${agents.id} = ${effectAgentIdIntegerSql(taskEffects.agentId)}
      LIMIT 1
    ) recycle_agent
    WHERE recycle_agent.task_id = ${taskEffects.taskId}
      AND recycle_agent.runtime_id = ${taskEffects.runtimeId}
      AND recycle_agent.turn_incarnation_id IS NOT DISTINCT FROM ${taskEffects.spawnIncarnationId}
      AND recycle_agent.validator_recycle_token = ${taskEffects.payload}->>'validatorRecycleToken'
      AND recycle_agent.validator_recycle_stop_confirmed_at IS NOT NULL
      AND recycle_agent.execution_generation = ${taskEffects.executionGeneration} + 1) IS TRUE`,
  );
}

/** An execution an ActiveAgents snapshot reported. A null incarnation matches any. */
export interface ReportedExecution {
  agentId: string;
  executionGeneration: number;
  spawnIncarnationId: string | null;
}

/**
 * Stamp process absence on this runtime's open dispatched commands that an
 * ActiveAgents snapshot did not report. Runs in the snapshot transaction while
 * it holds the runtime row and the agent locks; effect rows are locked last.
 *
 * A stamp is written when the effect has none. An inconclusive stamp (no
 * instance, or the dispatch instance) is replaced when this snapshot comes
 * from a different process, so a later restart can still prove the loss. A
 * conclusive stamp is kept.
 */
export async function stampRuntimeCommandProcessAbsence(
  tx: Tx,
  input: {
    runtimeId: string;
    connectionSeq: number;
    instanceId: string | null;
    reported: readonly ReportedExecution[];
    excludedTaskIds?: ReadonlySet<string>;
  },
): Promise<string[]> {
  const candidates = await tx
    .select({
      id: taskEffects.id,
      agentId: taskEffects.agentId,
      executionGeneration: taskEffects.executionGeneration,
      spawnIncarnationId: taskEffects.spawnIncarnationId,
      dispatchInstanceId: taskEffects.dispatchInstanceId,
      processAbsentAtSeq: taskEffects.processAbsentAtSeq,
      processAbsentInstanceId: taskEffects.processAbsentInstanceId,
    })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.runtimeId, input.runtimeId),
        input.excludedTaskIds?.size
          ? notInArray(taskEffects.taskId, [...input.excludedTaskIds])
          : undefined,
        openDispatchedRuntimeCommand(),
        sql`${taskEffects.dispatchConnectionSeq} < ${input.connectionSeq}`,
      ),
    )
    .orderBy(asc(taskEffects.id))
    .for("update");
  const stamped: string[] = [];
  for (const effect of candidates) {
    const reported = input.reported.some(
      (execution) =>
        execution.agentId === effect.agentId &&
        execution.executionGeneration === effect.executionGeneration &&
        (execution.spawnIncarnationId === null ||
          execution.spawnIncarnationId === effect.spawnIncarnationId),
    );
    if (reported) continue;
    const inconclusive =
      effect.processAbsentInstanceId === null ||
      effect.processAbsentInstanceId === effect.dispatchInstanceId;
    const strengthens =
      inconclusive &&
      input.instanceId !== null &&
      effect.dispatchInstanceId !== null &&
      input.instanceId !== effect.dispatchInstanceId;
    if (effect.processAbsentAtSeq !== null && !strengthens) continue;
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- process-absence stamp columns only; no task entity field reads them.
    await tx
      .update(taskEffects)
      .set({
        processAbsentAtSeq: input.connectionSeq,
        processAbsentInstanceId: input.instanceId,
      })
      .where(eq(taskEffects.id, effect.id));
    stamped.push(effect.id);
  }
  return stamped;
}

/** Lock the effect row and re-check the loss predicate for its exact incarnation. */
async function lockLostEffect(
  tx: Tx,
  effectId: string,
  spawnIncarnationId: string,
): Promise<TaskEffectRow | undefined> {
  const [effect] = await tx
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.id, effectId),
        eq(taskEffects.spawnIncarnationId, spawnIncarnationId),
        settleableRuntimeCommandPredicate(),
      ),
    )
    .for("update")
    .limit(1);
  return effect;
}

async function lockAgent(tx: Tx, effect: TaskEffectRow): Promise<void> {
  await lockLifecycleTaskPrefix(tx, effect.taskId);
  await tx
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.id, Number(effect.agentId)), eq(agents.taskId, effect.taskId)))
    .for("update")
    .limit(1);
}

async function killLockedLostEffect(
  tx: Tx,
  effect: TaskEffectRow,
  error: string,
): Promise<{ outcome: "applied" | "not_lost" }> {
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- callers lock task owners and declare due-work demand and any settlement sources at the task entity boundary.
  const [killed] = await tx
    .update(taskEffects)
    .set({
      state: "dead",
      leaseToken: null,
      leaseExpiresAt: null,
      lastError: sanitizeEffectDiagnostic(error),
      updatedAt: dbNow(),
    })
    .where(
      and(
        eq(taskEffects.id, effect.id),
        eq(taskEffects.state, effect.state),
        sql`${taskEffects.spawnIncarnationId} IS NOT DISTINCT FROM ${effect.spawnIncarnationId}`,
      ),
    )
    .returning({ id: taskEffects.id });
  return { outcome: killed === undefined ? "not_lost" : "applied" };
}

export type LostRuntimeCommandOutcome = "settled" | "skipped";

/** Commands the durable backstop inspects per poll. */
export const LOST_RUNTIME_COMMANDS_PER_POLL = 50;

/** Keyset position of the last command a backstop poll inspected; null restarts the scan. */
export interface LostRuntimeCommandCursor {
  afterId: string | null;
}

const backstopCursor: LostRuntimeCommandCursor = { afterId: null };

/**
 * The due-job backstop. Each poll resumes after the last command the previous
 * poll inspected and wraps at the end, so a command that keeps failing cannot
 * hold every poll.
 */
export async function settleLostRuntimeCommandsBackstop(
  db: AppDb,
  signal?: AbortSignal,
): Promise<number> {
  return settleLostRuntimeCommands(db, {
    limit: LOST_RUNTIME_COMMANDS_PER_POLL,
    cursor: backstopCursor,
    signal,
  });
}

/**
 * A start settles through the SpawnFailed cascade under runtime authority, so
 * it is processable only while its runtime holds a live connection.
 */
function processableLostCommand(): SQL | undefined {
  return or(
    sql`${taskEffects.effectKind} NOT IN ('runtime_spawn', 'runtime_wake')`,
    sql`(SELECT true FROM ${runtimes} WHERE ${runtimes.id} = ${taskEffects.runtimeId} AND ${runtimeSessionLiveSql()} LIMIT 1) IS TRUE`,
  );
}

/**
 * Settle every lost runtime command (optionally one runtime's, or one effect),
 * each in its own transaction that re-checks the predicate on locked rows in
 * the order runtime, task, agent, effect.
 */
export function lostRuntimeCommandCandidatesQuery(
  db: AppDb,
  options: {
    runtimeId?: string;
    effectId?: string;
    limit: number;
    excludedTaskIds?: ReadonlySet<string>;
  },
  afterId: string | null,
) {
  const runtimeScope = and(
    options.runtimeId === undefined ? undefined : eq(taskEffects.runtimeId, options.runtimeId),
    options.excludedTaskIds?.size
      ? notInArray(taskEffects.taskId, [...options.excludedTaskIds])
      : undefined,
  );
  const loss = lostRuntimeCommandPredicate();
  if (options.effectId !== undefined) {
    return db
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.id, options.effectId),
          afterId === null ? undefined : gt(taskEffects.id, afterId),
          runtimeScope,
          or(
            loss,
            runtimeInputRefusalPredicate(),
            confirmedRecycleContinuation(),
            and(ambiguousRecycle, stoppedRuntimeEvidenceSql()),
          ),
          processableLostCommand(),
        ),
      )
      .orderBy(asc(taskEffects.id))
      .limit(options.limit);
  }

  // Discover independently by positive process-loss evidence and by
  // confirmed recycle state/deadline; only merge creation order afterward.
  const evidence = db
    .select()
    .from(taskEffects)
    .where(and(runtimeScope, loss, processableLostCommand()))
    .unionAll(
      db
        .select()
        .from(taskEffects)
        .where(and(runtimeScope, runtimeInputRefusalPredicate(), sql`(${loss}) IS NOT TRUE`)),
    )
    .unionAll(
      db
        .select()
        .from(taskEffects)
        .where(
          and(
            runtimeScope,
            confirmedRecycleContinuation(ambiguousRecycle),
            sql`(${loss}) IS NOT TRUE`,
          ),
        ),
    )
    .unionAll(
      db
        .select()
        .from(taskEffects)
        .where(
          and(
            runtimeScope,
            confirmedRecycleContinuation(expiredRecycle),
            sql`(${loss}) IS NOT TRUE`,
          ),
        ),
    )
    .unionAll(
      db
        .select()
        .from(taskEffects)
        .where(
          and(
            runtimeScope,
            ambiguousRecycle,
            sql`(${loss}) IS NOT TRUE`,
            stoppedRuntimeEvidenceSql(),
          ),
        ),
    )
    .as("lost_runtime_command_evidence");
  return (
    db
      .select()
      .from(evidence)
      // The cursor filters evidence; it cannot replace an evidence range with
      // an ID-ordered scan of task effect history.
      .where(
        afterId === null ? undefined : sql`(SELECT ${evidence.id} > ${afterId} OFFSET 0) IS TRUE`,
      )
      .orderBy(asc(evidence.id))
      .limit(options.limit)
  );
}

export async function settleLostRuntimeCommands(
  db: AppDb,
  options: {
    runtimeId?: string;
    effectId?: string;
    limit: number;
    excludedTaskIds?: ReadonlySet<string>;
    cursor?: LostRuntimeCommandCursor;
    signal?: AbortSignal;
  },
): Promise<number> {
  const afterId = options.cursor?.afterId ?? null;
  const candidates = await lostRuntimeCommandCandidatesQuery(db, options, afterId);
  let settled = 0;
  for (const effect of candidates) {
    options.signal?.throwIfAborted();
    try {
      if ((await settleLostRuntimeCommand(db, effect, options.signal)) === "settled") settled += 1;
    } catch (error) {
      if (options.signal?.aborted && error === options.signal.reason) throw error;
      console.error(
        `[lost-runtime-commands] settlement failed for ${effect.effectKind} effect ${effect.id}:`,
        error,
      );
    }
    if (options.cursor) options.cursor.afterId = effect.id;
  }
  options.signal?.throwIfAborted();
  if (options.cursor && candidates.length < options.limit) options.cursor.afterId = null;
  return settled;
}

async function settleLostRuntimeCommand(
  db: AppDb,
  effect: TaskEffectRow,
  signal?: AbortSignal,
): Promise<LostRuntimeCommandOutcome> {
  const runtimeId = effect.runtimeId;
  const spawnIncarnationId = effect.spawnIncarnationId;
  if (runtimeId === null || spawnIncarnationId === null) return "skipped";
  let outcome: LostRuntimeCommandOutcome;
  switch (effect.effectKind) {
    case "runtime_spawn":
    case "runtime_wake":
      outcome = await settleLostStart(db, effect, runtimeId, spawnIncarnationId, signal);
      break;
    case "runtime_input":
      outcome = await settleLostInput(db, effect, spawnIncarnationId, signal);
      break;
    case "runtime_stop":
      outcome = await settleLostStop(db, effect, runtimeId, spawnIncarnationId, signal);
      break;
    default:
      outcome = await settleLostDead(db, effect, spawnIncarnationId, signal);
  }
  if (outcome === "settled") await requestDispatch(db, runtimeId);
  return outcome;
}

async function settleLostStart(
  db: AppDb,
  effect: TaskEffectRow,
  runtimeId: string,
  spawnIncarnationId: string,
  signal?: AbortSignal,
): Promise<LostRuntimeCommandOutcome> {
  if (effect.agentId === null || effect.executionGeneration === null) return "skipped";
  const [runtime] = await db
    .select({
      activeConnectionId: runtimes.activeConnectionId,
      activeConnectionSeq: runtimes.activeConnectionSeq,
      drainingInstanceId: runtimes.drainingInstanceId,
    })
    .from(runtimes)
    .where(and(eq(runtimes.id, runtimeId), runtimeSessionLiveSql()))
    .limit(1);
  signal?.throwIfAborted();
  // The SpawnFailed cascade runs under runtime authority. A runtime that
  // disconnected or whose lease expired after selection keeps the effect for
  // its next snapshot.
  if (runtime?.activeConnectionId == null || runtime.activeConnectionSeq === null) {
    return "skipped";
  }
  // The instance that acknowledged the start announced terminal shutdown, so
  // its shutdown cancelled the spawn; the retry is immediate and uncharged.
  const shutdownCancelled =
    effect.dispatchInstanceId !== null && effect.dispatchInstanceId === runtime.drainingInstanceId;

  const result = await settleLostRuntimeStart(db, {
    authority: sessionAuthority(runtimeId, runtime.activeConnectionId, runtime.activeConnectionSeq),
    agentId: Number(effect.agentId),
    executionGeneration: effect.executionGeneration,
    spawnIncarnationId,
    signalId: `lost-start:${effect.id}:${spawnIncarnationId}`,
    error: shutdownCancelled
      ? `runtime ${runtimeId} shutdown cancelled the acknowledged spawn`
      : `runtime ${runtimeId} lost the acknowledged spawn`,
    errorClass: shutdownCancelled ? "shutdown_cancelled" : "transient",
    signal,
    stillLost: async (tx) =>
      (await lockLostEffect(tx, effect.id, spawnIncarnationId)) !== undefined,
  });
  if (result === "settled") return "settled";
  if (result === "not_lost" || result === "session_expired") return "skipped";
  if (result === "unsettled") {
    console.warn(
      `[lost-runtime-commands] ${effect.effectKind} effect ${effect.id} stayed open after its SpawnFailed cascade; rolled back`,
    );
    return "skipped";
  }
  return killStartWithMovedOwner(
    db,
    effect,
    { runtimeId, executionGeneration: effect.executionGeneration, spawnIncarnationId },
    signal,
  );
}

/**
 * The agent already runs another identity, so no SpawnFailed cascade belongs
 * to this effect. Kill it and return its claimed inputs to the queue.
 */
async function killStartWithMovedOwner(
  db: AppDb,
  effect: TaskEffectRow,
  identity: { runtimeId: string; executionGeneration: number; spawnIncarnationId: string },
  signal?: AbortSignal,
): Promise<LostRuntimeCommandOutcome> {
  const { runtimeId, executionGeneration, spawnIncarnationId } = identity;

  signal?.throwIfAborted();
  const killed = await db.transaction(async (tx) => {
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, effect.taskId))
      .for(TASK_ROW_LOCK);
    await lockAgent(tx, effect);
    const locked = await lockLostEffect(tx, effect.id, spawnIncarnationId);
    if (locked === undefined) return undefined;
    const [owner] = await tx
      .select({ id: agents.id })
      .from(agents)
      .where(
        and(
          eq(agents.id, Number(effect.agentId)),
          eq(agents.runtimeId, runtimeId),
          eq(agents.executionGeneration, executionGeneration),
          eq(agents.turnIncarnationId, spawnIncarnationId),
        ),
      )
      .limit(1);
    // The owner came back to this identity; the cascade path owns it.
    if (owner !== undefined) return undefined;

    if (!(await killFailedRuntimeStartEffect(tx, locked, `runtime ${runtimeId} lost the spawn`))) {
      return undefined;
    }
    await unclaimPendingInputsForIncarnation(tx, Number(effect.agentId), spawnIncarnationId);
    return locked;
  });
  if (killed === undefined) return "skipped";

  await recordDreamWakeNoSend(db, killed);
  return "settled";
}

const lostInputPayloadSchema = z.object({
  input: z.string().min(1),
  triggeringEventId: z.string().min(1).optional(),
});

function ambiguityKind(effect: TaskEffectRow): string | undefined {
  const detail = effect.ambiguityDetail;
  return typeof detail === "object" && detail !== null && "kind" in detail
    ? String(detail.kind)
    : undefined;
}

/**
 * Record the runtime's exact `unknown agent` refusal of a dispatched
 * `runtime_input`, then settle it. The proof is fenced on this exact attempt:
 * the row is still leased under the handler's token, or lease recovery made it
 * generically ambiguous first. Any other state means another settlement won.
 *
 * A row on a task closed with `success` or `abandoned` is written dead at
 * once, like every other unknown delivery there. Otherwise the settler kills
 * it in its own transaction; if that fails, the recorded proof leaves it to
 * the backstop.
 */
export async function settleRuntimeInputRefusal(
  db: AppDb,
  attempt: TaskEffectRow,
  leaseToken: string,
): Promise<"recorded" | "lost_lease"> {
  const dispatchedAt = attempt.dispatchedAt;
  if (dispatchedAt === null) return "lost_lease";
  const result = await settleEffectOwnerMutation(db, attempt, async (tx) => {
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- runs inside settleEffectOwnerMutation, which locks task owners and declares settlement sources.
    const [recorded] = await tx
      .update(taskEffects)
      .set({
        state: sql`CASE WHEN ${runtimeInputClosedTaskSql} THEN 'dead' ELSE 'ambiguous' END`,
        leaseToken: null,
        leaseExpiresAt: null,
        ambiguousAt: sql`coalesce(${taskEffects.ambiguousAt}, ${dbNow()})`,
        ambiguityDetail: buildEffectAmbiguityDetail({
          kind: RUNTIME_INPUT_UNKNOWN_AGENT,
          summary: REJECTED_INPUT_ERROR,
          context: { effectKind: "runtime_input" },
        }),
        lastError: REJECTED_INPUT_ERROR,
        updatedAt: dbNow(),
      })
      .where(
        and(
          eq(taskEffects.id, attempt.id),
          eq(taskEffects.effectKind, "runtime_input"),
          eq(taskEffects.attemptState, "dispatched"),
          eq(taskEffects.dispatchedAt, dispatchedAt),
          or(
            and(eq(taskEffects.state, "leased"), eq(taskEffects.leaseToken, leaseToken)),
            and(
              eq(taskEffects.state, "ambiguous"),
              sql`${taskEffects.ambiguityDetail}->>'kind' = 'dispatch_outcome_unresolved'`,
            ),
          ),
        ),
      )
      .returning();
    return recorded === undefined
      ? { outcome: "lost_lease" as const }
      : { outcome: "applied" as const, effect: recorded };
  });
  if (result.outcome !== "applied") return "lost_lease";
  if (result.effect.state === "ambiguous")
    await settleLostRuntimeCommands(db, { effectId: attempt.id, limit: 1 });
  return "recorded";
}

/**
 * The closing transaction of a successful or cancelled close: the task's
 * ambiguous inputs are owed to nobody once its queue is gone. No Continue is
 * queued. The caller holds the task row lock.
 */
export async function retireAmbiguousRuntimeInputsOnClose(
  tx: Tx,
  taskId: string,
): Promise<string[]> {
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- the terminal transaction holds the task owner lock and publishes the effect sources itself.
  const retired = await tx
    .update(taskEffects)
    .set({
      state: "dead",
      leaseToken: null,
      leaseExpiresAt: null,
      lastError: sql`CASE WHEN ${taskEffects.ambiguityDetail}->>'kind' = ${RUNTIME_INPUT_UNKNOWN_AGENT}
        THEN ${REJECTED_INPUT_ERROR}::text ELSE ${CLOSED_TASK_INPUT_ERROR}::text END`,
      updatedAt: dbNow(),
    })
    .where(
      and(
        eq(taskEffects.taskId, taskId),
        eq(taskEffects.effectKind, "runtime_input"),
        eq(taskEffects.state, "ambiguous"),
      ),
    )
    .returning({ id: taskEffects.id });
  return retired.map(({ id }) => id);
}

/**
 * Kill a lost or refused `runtime_input` and queue its Continue as a durable
 * pending input for whichever process owns the agent next. A duplicate
 * delivery is accepted after a lost process: the runtime may have consumed the
 * input before it lost the process.
 */
async function settleLostInput(
  db: AppDb,
  effect: TaskEffectRow,
  spawnIncarnationId: string,
  signal?: AbortSignal,
): Promise<LostRuntimeCommandOutcome> {
  const parsed = lostInputPayloadSchema.safeParse(effect.payload);
  const input = parsed.success ? parsed.data.input : RESUME_CONTINUE_NUDGE;
  const triggeringEventId = parsed.success ? parsed.data.triggeringEventId : undefined;
  const requeued: { event?: Awaited<ReturnType<typeof insertPendingAgentInput>>["event"] } = {};
  signal?.throwIfAborted();
  const result = await settleEffectOwnerMutation(db, effect, async (tx) => {
    requeued.event = undefined;
    await lockAgent(tx, effect);
    const locked = await lockLostEffect(tx, effect.id, spawnIncarnationId);
    if (locked === undefined) return { outcome: "not_lost" as const };
    const refused = ambiguityKind(locked) === RUNTIME_INPUT_UNKNOWN_AGENT;
    const killed = await killLockedLostEffect(
      tx,
      locked,
      refused ? REJECTED_INPUT_ERROR : LOST_TARGET_ERROR,
    );
    if (killed.outcome !== "applied") return killed;
    if (
      locked.runtimeId !== null &&
      locked.executionGeneration !== null &&
      (await findTaskPauseStop(tx, {
        agentId: Number(locked.agentId),
        runtimeId: locked.runtimeId,
        executionGeneration: locked.executionGeneration,
        spawnIncarnationId,
      }))
    )
      return killed;
    const [state] = await tx
      .select({ phase: taskStates.phase })
      .from(taskStates)
      .where(eq(taskStates.taskId, effect.taskId))
      .limit(1);
    if (state !== undefined && state.phase !== "closed") {
      const inserted = await insertPendingAgentInput(
        tx,
        {
          id: ulid(),
          taskId: effect.taskId,
          targetAgentId: Number(effect.agentId),
          payload: input,
          kind: "resume_continue_nudge",
          notificationId: `lost-input:${effect.id}`,
        },
        continueInputTranscript(input, triggeringEventId),
        { ignoreConflict: true },
      );
      requeued.event = inserted.event;
    }
    return killed;
  });
  if (result.outcome !== "applied") return "skipped";
  if (requeued.event !== undefined) await publishInsertedTaskEvent(db, requeued.event);
  return "settled";
}

async function settleLockedLostStopFromJournal(
  tx: Tx,
  effect: TaskEffectRow,
  spawnIncarnationId: string,
  idleRest: boolean,
): Promise<{ value: LostRuntimeCommandOutcome; sources: TaskEntityDependencySource[] }> {
  await lockAgent(tx, effect);
  const [locked] = await tx
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.id, effect.id),
        eq(taskEffects.spawnIncarnationId, spawnIncarnationId),
        or(lostRuntimeCommandPredicate(), ambiguousRecycle),
      ),
    )
    .for("update");
  if (!locked) return { value: "skipped", sources: [] };
  if (await settleLockedStopFromExit(tx, locked)) return { value: "settled", sources: [] };
  if (idleRest) return { value: "skipped", sources: [] };
  // The snapshot that lost this stop also journals its process as absent, which
  // is the proof a manual replacement waits for.
  if ((await confirmManualAgentReplacementStopInTransaction(tx, locked, "journal")) !== null)
    return { value: "settled", sources: ["task_effects"] };
  const lost = await lockLostEffect(tx, locked.id, spawnIncarnationId);
  if (!lost) return { value: "skipped", sources: [] };
  const result = await killLockedLostEffect(tx, lost, LOST_TARGET_ERROR);
  return { value: result.outcome === "applied" ? "settled" : "skipped", sources: [] };
}

async function settleLostStop(
  db: AppDb,
  effect: TaskEffectRow,
  runtimeId: string,
  spawnIncarnationId: string,
  signal?: AbortSignal,
): Promise<LostRuntimeCommandOutcome> {
  if (isTaskPauseStopPayload(effect.payload)) {
    signal?.throwIfAborted();
    return runTaskPauseEffectTransaction(db, effect, async (tx) => {
      await lockAgent(tx, effect);
      const locked = await lockLostEffect(tx, effect.id, spawnIncarnationId);
      if (!locked) return "skipped";
      await projectTaskPauseProcessAbsence(tx, locked, {
        kind: "absent",
        id: `lost-stop:${locked.id}:${String(locked.processAbsentAtSeq)}:${locked.processAbsentInstanceId ?? ""}`,
      });
      return "settled";
    });
  }
  if (
    typeof effect.payload === "object" &&
    effect.payload !== null &&
    "validatorRecycleToken" in effect.payload
  ) {
    const [runtime] = await db
      .select({ connectionId: runtimes.activeConnectionId, seq: runtimes.activeConnectionSeq })
      .from(runtimes)
      .where(and(eq(runtimes.id, runtimeId), runtimeSessionLiveSql()))
      .limit(1);
    signal?.throwIfAborted();
    if (!runtime?.connectionId || runtime.seq === null) return "skipped";
    const authority = sessionAuthority(runtimeId, runtime.connectionId, runtime.seq);
    const resumed = await authority.runFenced(db, async (connection) => {
      if ("$client" in connection) throw new Error("recycle recovery requires a transaction");
      // The gate is held: a lease that expired since the read above leaves the
      // stop for the session's next snapshot, as a disconnect would.
      if (!(await isRuntimeSessionLiveTx(connection, runtimeId))) return "session_expired";
      await lockAgent(connection, effect);
      const [locked] = await connection
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.id, effect.id),
            or(lostRuntimeCommandPredicate(), confirmedRecycleContinuation()),
          ),
        )
        .for("update")
        .limit(1);
      if (!locked) return false;
      const result = await confirmValidatorRecycleStop(connection, locked);
      if (result === "not_applicable") return false;
      // The durable stop alone resumes continuation; the loss sweep never runs it.
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- exact confirmed stop lease/retry metadata only; owner projection is through confirmValidatorRecycleStop.
      await connection
        .update(taskEffects)
        .set({
          state: "pending",
          leaseToken: null,
          leaseExpiresAt: null,
          availableAt: dbNow(),
          ...effectRetryReset,
          lastError: null,
          ambiguityDetail: null,
          ambiguousAt: null,
        })
        .where(eq(taskEffects.id, locked.id));
      return true;
    });
    // A moved owner cannot consume this continuation. The ordinary dead-stop
    // settlement independently rechecks conclusive process-loss proof; a mere
    // confirmed-continuation candidate is not enough to kill the stop.
    if (resumed === "session_expired") return "skipped";
    return resumed ? "settled" : settleLostDead(db, effect, spawnIncarnationId, signal);
  }
  const idleRest = z
    .object({ reason: z.literal(IDLE_TTL_STOP_REASON) })
    .safeParse(effect.payload).success;
  const freezeToken = z
    .object({ goalAcceptanceFreezeToken: z.string().min(1) })
    .safeParse(effect.payload);
  if (!freezeToken.success || effect.executionGeneration === null) {
    const boundary = productionTaskEntityMutationBoundary(db);
    const taskIds = [effect.taskId];
    signal?.throwIfAborted();
    const outcome = await boundary.settle(
      db.transaction(async (tx) => {
        if (!(await lockRuntimeAuthorityGates(tx, [runtimeId])).includes(runtimeId))
          return { value: "runtime_missing" as const, installs: [] };
        return boundary.mutateBatchInTransaction(tx, taskIds, async (ownerTx) => {
          const { value, sources } = await settleLockedLostStopFromJournal(
            ownerTx,
            effect,
            spawnIncarnationId,
            idleRest,
          );
          return {
            value,
            targets: [{ taskId: effect.taskId, armDueWork: value === "settled", sources }],
          };
        });
      }),
      taskIds,
    );
    if (idleRest && outcome !== "settled")
      return settleLostIdleRestStop(db, effect, runtimeId, spawnIncarnationId, signal);
    return outcome === "runtime_missing"
      ? settleLostDead(db, effect, spawnIncarnationId, signal)
      : outcome;
  }
  const executionGeneration = effect.executionGeneration;

  signal?.throwIfAborted();
  const result = await settleEffectOwnerMutation(db, effect, async (tx) => {
    await lockAgent(tx, effect);
    const locked = await lockLostEffect(tx, effect.id, spawnIncarnationId);
    if (locked === undefined) return { outcome: "not_lost" as const };
    const projected = await projectFrozenOwnerProcessLoss(tx, locked, {
      runtimeId,
      executionGeneration,
      spawnIncarnationId,
      freezeToken: freezeToken.data.goalAcceptanceFreezeToken,
    });
    const confirmed = await confirmGoalAcceptanceFreezeFromLoss(tx, {
      effectId: effect.id,
      taskId: effect.taskId,
      agentId: Number(effect.agentId),
      runtimeId,
      executionGeneration,
      spawnIncarnationId,
      freezeToken: freezeToken.data.goalAcceptanceFreezeToken,
    });
    // The loss projection and the confirmation stamp both change the agent part.
    const agentOwnerChanged = projected || confirmed;
    if (confirmed) return { outcome: "applied" as const, agentOwnerChanged };
    // The freeze or the stopped incarnation moved; this stop has nothing left to do.
    return { ...(await killLockedLostEffect(tx, locked, LOST_TARGET_ERROR)), agentOwnerChanged };
  });
  return result.outcome === "applied" ? "settled" : "skipped";
}

/**
 * The runtime lost the process an idle-TTL stop targeted: that is the rest's
 * exit. The stop settles `succeeded`, a row still holding the exact
 * incarnation is projected absent, that incarnation's unconsumed claims
 * return to the queue, and owed input gets its start owner.
 */
async function settleLostIdleRestStop(
  db: AppDb,
  effect: TaskEffectRow,
  runtimeId: string,
  spawnIncarnationId: string,
  signal?: AbortSignal,
): Promise<LostRuntimeCommandOutcome> {
  const agentId = Number(effect.agentId);
  const demand = { owed: false };
  signal?.throwIfAborted();
  const result = await settleEffectOwnerMutation(db, effect, async (tx) => {
    await lockAgent(tx, effect);
    const locked = await lockLostEffect(tx, effect.id, spawnIncarnationId);
    if (locked === undefined) return { outcome: "not_lost" as const };
    const [owner] = await tx
      .select()
      .from(agents)
      .where(and(eq(agents.id, agentId), eq(agents.taskId, effect.taskId)))
      .for("update")
      .limit(1);
    const exact =
      owner?.runtimeId === runtimeId &&
      owner.executionGeneration === effect.executionGeneration &&
      owner.turnIncarnationId === spawnIncarnationId;
    let agentOwnerChanged = false;
    if (exact && owner.pid !== null && owner.lastLifecycleEventId !== null) {
      await appendAndProjectAgentLifecycle<undefined>(tx, {
        taskId: effect.taskId,
        agentId,
        dedupeKey: `lost-idle-stop:${effect.id}:${spawnIncarnationId}`,
        previousLifecycleEventId: owner.lastLifecycleEventId,
        source: "agent",
        subjectAlreadyLocked: true,
        payload: {
          type: "AgentLifecycleDisconnected",
          agentId,
          runtimeId,
          executionGeneration: owner.executionGeneration,
          spawnIncarnationId,
          state: "unknown",
          runtimeObservedAt: new Date().toISOString(),
        },
        lockOwners: () => Promise.resolve(),
        onApplied: () => Promise.resolve({ value: undefined, taskViewsChanged: true }),
      });
      agentOwnerChanged = true;
    }
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- runs inside settleEffectOwnerMutation, which locks task owners and declares settlement sources.
    await tx
      .update(taskEffects)
      .set({
        state: "succeeded",
        ...effectRetryReset,
        attemptState: "acked",
        leaseToken: null,
        leaseExpiresAt: null,
        lastError: null,
        ambiguousAt: null,
        ambiguityDetail: null,
        updatedAt: dbNow(),
      })
      .where(eq(taskEffects.id, locked.id));
    if (exact) {
      await unclaimPendingInputsForIncarnation(tx, agentId, spawnIncarnationId);
      const [pending] = await tx
        .select({ id: pendingAgentInputs.id })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, agentId))
        .limit(1);
      demand.owed = pending !== undefined;
    }
    return { outcome: "applied" as const, agentOwnerChanged };
  });
  if (result.outcome !== "applied") return "skipped";
  if (demand.owed)
    await ensureQueuedInputOwner(db, {
      taskId: effect.taskId,
      agentId,
      dispatchInBackground: true,
    });
  return "settled";
}

async function settleLostDead(
  db: AppDb,
  effect: TaskEffectRow,
  spawnIncarnationId: string,
  signal?: AbortSignal,
): Promise<LostRuntimeCommandOutcome> {
  signal?.throwIfAborted();
  const result = await settleEffectOwnerMutation(db, effect, async (tx) => {
    await lockAgent(tx, effect);
    const locked = await lockLostEffect(tx, effect.id, spawnIncarnationId);
    if (locked === undefined) return { outcome: "not_lost" as const };
    return killLockedLostEffect(tx, locked, LOST_TARGET_ERROR);
  });
  return result.outcome === "applied" ? "settled" : "skipped";
}
