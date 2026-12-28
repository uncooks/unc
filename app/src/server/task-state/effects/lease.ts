import { DEFAULT_COMMAND_TIMEOUT_MS } from "@/server/runtime/command-timeouts";
import { isLegacyFirstStartProvisionWait } from "./runtime-retry";
import {
  emitEffectFailureNotice,
  type ChatFailureNotice,
  type StoredFailureNotice,
} from "@/server/engine/chat-failure-events";
import { externalEffectRetryError } from "./external-retry";
import {
  recordExternalFailure,
  externalRetryDecision,
  type ExternalFailureReport,
} from "@/server/external-failure";
import { agentStartOwnerEffectRelevantSql } from "@/server/engine/spawn-owner-query";
import { lockTaskCardMutation } from "@/server/task-state/card-publication";
import { settleEffectOwnerMutation, settlementSources } from "./settlement";
import { readRuntimeRetryPolicy } from "./runtime-retry";
import { isRuntimeConnectedDb } from "@/server/runtime/presence";
import { RETRY_GIVE_UP_MS } from "@/server/retry-policy";
/**
 * Fenced lease mutations and retry classification.
 *
 * The real ActiveAgents/owner reconciler belongs to the Wave 2 runtime
 * reconciliation seam (`reconcileActiveAgents`) and its Wave 3 effect-routing
 * owner. Wave 1 deliberately exports only an unavailable provider: transport
 * acknowledgements are not owner truth and may not authorize a retry.
 */
import { and, eq, sql, getColumns, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  EFFECT_SEMANTICS,
  type TaskEffectKind,
  type TaskEffectResultByKind,
  type TaskEffectRuntimeOwner,
} from "@/lib/task-state/effects";
import type { AppDb } from "@/server/db/client";
import { agents, tasks, runtimes, taskEffects, taskStates } from "@/server/db/schema";
import { dbNow, dbNowPlus } from "@/server/db/sql-clock";
import { contentionDelayMs } from "./lock-contention";
import { armProviderMergeRepair } from "@/server/scheduler/due-work-producers";
import { retryAfterFailure } from "@/server/retry-policy";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { dependencyOwnsRetry, effectRetryReset } from "./retry-state";
import type { Tx } from "@/server/task-state/tx";
import { rearmEffect, type RearmEffectOptions } from "./rearm";
import type { TaskEffectRow } from "./claim";
import {
  buildEffectAmbiguityDetail,
  sanitizeEffectDiagnostic,
  type EffectAmbiguityDetailInput,
  type EffectDiagnostic,
} from "./sanitize";
import { repairDeadMemberMergeInTransaction } from "@/server/engine/results/member-merge";
import { recoverResultDocumentApplication } from "@/server/engine/results/document-application-owner";
import { releaseDeadTaskResumeLaunchInTransaction } from "@/server/engine/task-pause-terminal";
import { settleExternalEffectDomain } from "./external";

type EffectMutationDb = AppDb | Tx;

export interface EffectLeaseRef {
  id: string;
  leaseToken: string;
}

type EffectCommitRef = EffectLeaseRef & {
  attemptState?: NonNullable<TaskEffectRow["attemptState"]>;
};

function lockEffectForCommit(tx: Tx, ref: EffectCommitRef) {
  return tx
    .select()
    .from(taskEffects)
    .where(
      and(
        leasedFence(ref),
        ref.attemptState === undefined ? undefined : eq(taskEffects.attemptState, ref.attemptState),
      ),
    )
    .for("update")
    .limit(1);
}

function matchesCommitLease(
  effect: TaskEffectRow | undefined,
  ref: EffectCommitRef,
): effect is TaskEffectRow {
  return (
    !!effect &&
    effect.id === ref.id &&
    effect.state === "leased" &&
    effect.leaseToken === ref.leaseToken &&
    (ref.attemptState === undefined || effect.attemptState === ref.attemptState)
  );
}

function effectLeaseAt(effect: TaskEffectRow, now: Date | undefined): LeaseMutationResult {
  if (!(now instanceof Date)) throw new Error("database wall clock did not return a Date");
  return !effect.leaseExpiresAt || effect.leaseExpiresAt <= now
    ? { outcome: "lost_lease" }
    : { outcome: "applied", effect };
}

/** Project wall time only after the materialized lock emits the exact leased row. */
export async function lockActiveEffectLeaseAtGrant(
  tx: Tx,
  ref: EffectCommitRef,
): Promise<LeaseMutationResult> {
  const name = "effect_commit_owner";
  const locked = tx.$with(name).as(lockEffectForCommit(tx, ref));
  locked._.materialized = true;
  const [row] = await tx
    .with(locked)
    .select({
      effect: getColumns(alias(taskEffects, name)),
      now: sql`clock_timestamp()`.mapWith(taskEffects.leaseExpiresAt),
    })
    .from(locked);
  if (!row || !matchesCommitLease(row.effect, ref)) return { outcome: "lost_lease" };
  return effectLeaseAt(row.effect, row.now);
}

/**
 * Lock the exact live lease immediately before a handler's durable write.
 * The wall-clock read is deliberately a second statement: PostgreSQL `now()`
 * is fixed at transaction start, and this transaction may have waited on
 * domain locks before it reaches the effect row.
 */
export async function lockActiveEffectLeaseForCommit(
  tx: Tx,
  ref: EffectCommitRef,
  /** Must be read FOR UPDATE in this transaction, with no intervening lease/attempt mutation. */
  heldEffect?: TaskEffectRow,
): Promise<LeaseMutationResult> {
  const rows = heldEffect ? [heldEffect] : await lockEffectForCommit(tx, ref);
  const effect = rows[0];
  if (!matchesCommitLease(effect, ref)) return { outcome: "lost_lease" };

  const clockRows = await tx
    .select({ now: sql`clock_timestamp()`.mapWith(taskEffects.leaseExpiresAt) })
    .from(sql`(SELECT 1) AS effect_commit_clock`);
  return effectLeaseAt(effect, clockRows[0]?.now ?? undefined);
}

const EFFECT_ACK_LEASE_MARGIN_MS = 10_000;

/**
 * Hold a proved lease past the ACK deadline of the command about to be sent.
 * Omit ackTimeoutMs only for a send that uses the default command timeout.
 */
export async function lockEffectLeaseForSend(
  tx: Tx,
  ref: EffectCommitRef,
  options: {
    ackTimeoutMs?: number;
    /** Must be read FOR UPDATE in this transaction, with no intervening lease/attempt mutation. */
    heldEffect?: TaskEffectRow;
  } = {},
): Promise<LeaseMutationResult> {
  const locked = options.heldEffect
    ? await lockActiveEffectLeaseForCommit(tx, ref, options.heldEffect)
    : await lockActiveEffectLeaseAtGrant(tx, ref);
  if (locked.outcome === "lost_lease") return locked;

  const ttlMs = (options.ackTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS) + EFFECT_ACK_LEASE_MARGIN_MS;
  const rows = await tx
    .update(taskEffects)
    .set({
      leaseExpiresAt: sql`greatest(${taskEffects.leaseExpiresAt}, date_trunc('milliseconds', clock_timestamp() + (${ttlMs} * interval '1 millisecond')))`,
    })
    .where(leasedFence(ref))
    .returning();
  return mutationResult(rows);
}

export type RuntimeOwnerReconciliation =
  | { status: "unavailable" }
  | {
      status:
        | "confirmed_succeeded"
        | "confirmed_continuation"
        | "confirmed_not_applied"
        | "owner_changed";
      expected: TaskEffectRuntimeOwner;
      observed: TaskEffectRuntimeOwner | null;
      checkedAgainstPersistedOwner: true;
    };

export type RuntimeOwnerReconciliationProvider = (
  db: EffectMutationDb,
  effect: TaskEffectRow,
) => Promise<RuntimeOwnerReconciliation>;

/** Wave 1 safety default. Wave 2/3 must replace this with current owner truth. */
export const unavailableRuntimeOwnerReconciliation: RuntimeOwnerReconciliationProvider = () =>
  Promise.resolve({ status: "unavailable" });

export type LeaseMutationResult =
  | { outcome: "applied"; effect: TaskEffectRow; startOwnerRelevant?: boolean }
  | { outcome: "lost_lease" };

export type RetryClassification = "pending" | "succeeded" | "ambiguous" | "dead";
export type FailEffectResult =
  | {
      outcome: "applied";
      classification: RetryClassification;
      effect: TaskEffectRow;
      agentOwnerChanged?: boolean;
    }
  | { outcome: "lost_lease" };

export interface FailEffectInput {
  external?: ExternalFailureReport;
  now?: Date;
  effect: TaskEffectRow;
  leaseToken: string;
  error: EffectDiagnostic;
  chatFailure?: ChatFailureNotice;
  storedFailureNotice?: StoredFailureNotice;
  /** Availability deferrals can advance the retry clock without replacing failure provenance. */
  preserveFailureNotice?: true;
  /** Required for every call so a broad runtime row cannot erase the fence. */
  reconciliation: RuntimeOwnerReconciliation | null;
}

/** The sole source of truth for whether failure handling must re-read owner truth. */
export function requiresRuntimeOwnerReconciliation(kind: TaskEffectKind): boolean {
  return EFFECT_SEMANTICS[kind].retry === "after_owner_reconciliation";
}

export class RuntimeOwnerReconciliationRequiredError extends Error {
  constructor(readonly kind: TaskEffectKind) {
    super(`${kind} failure handling requires runtime owner reconciliation`);
    this.name = "RuntimeOwnerReconciliationRequiredError";
  }
}

function leasedFence(ref: EffectLeaseRef) {
  return and(
    eq(taskEffects.id, ref.id),
    eq(taskEffects.state, "leased"),
    eq(taskEffects.leaseToken, ref.leaseToken),
  );
}

function mutationResult(
  rows: (TaskEffectRow & { startOwnerRelevant?: boolean })[],
): LeaseMutationResult {
  const row = rows[0];
  if (!row) return { outcome: "lost_lease" };
  const { startOwnerRelevant, ...effect } = row;
  return { outcome: "applied", effect, startOwnerRelevant };
}

export async function renewLease(
  db: EffectMutationDb,
  ref: EffectLeaseRef,
  ttlSeconds = 30,
): Promise<LeaseMutationResult> {
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
    throw new RangeError("effect lease TTL must be positive");
  }
  const rows = await db
    .update(taskEffects)
    .set({
      leaseExpiresAt: sql`greatest(${taskEffects.leaseExpiresAt}, ${dbNowPlus(sql`(${ttlSeconds} * interval '1 second')`)})`,
      updatedAt: dbNow(),
    })
    .where(leasedFence(ref))
    .returning();
  return mutationResult(rows);
}

/** The runtime connection a runtime command send crosses. */
export interface RuntimeDispatchConnection {
  runtimeId: string;
  connectionSeq: number;
}

/**
 * Columns a runtime command send writes. The instance is the one holding
 * `connectionSeq`; it reads null when that connection was superseded, the send
 * then fails its own authority fence, and the missing instance proves nothing.
 */
export function runtimeDispatchStamp(connection: RuntimeDispatchConnection) {
  return {
    dispatchConnectionSeq: connection.connectionSeq,
    dispatchInstanceId: sql<
      string | null
    >`(SELECT ${runtimes.activeInstanceId} FROM ${runtimes} WHERE ${runtimes.id} = ${connection.runtimeId} AND ${runtimes.activeConnectionSeq} = ${connection.connectionSeq})`,
    processAbsentAtSeq: null,
    processAbsentInstanceId: null,
  };
}

/** Stamp a send that records its dispatch elsewhere, inside that send's fence. */
export async function stampRuntimeDispatch(
  db: EffectMutationDb,
  effectId: string,
  connection: RuntimeDispatchConnection,
): Promise<void> {
  await db
    .update(taskEffects)
    .set({ ...runtimeDispatchStamp(connection), updatedAt: dbNow() })
    .where(eq(taskEffects.id, effectId));
}

/**
 * Record that the network send boundary has been crossed. A runtime command
 * send also records its connection seq and that connection's process instance,
 * and clears any absence proof left by an earlier attempt: lost-command
 * settlement compares the two pairs (`engine/lost-runtime-commands.ts`).
 */
export async function markDispatched(
  db: EffectMutationDb,
  ref: EffectLeaseRef,
  connection?: RuntimeDispatchConnection,
  autoStartChargedAt?: SQL,
): Promise<LeaseMutationResult> {
  const rows = await db
    .update(taskEffects)
    .set({
      ...(connection === undefined ? {} : runtimeDispatchStamp(connection)),
      autoStartChargedAt,
      attemptState: "dispatched",
      capacityWaitedUntil: sql`CASE WHEN ${taskEffects.capacityWaitingSince} IS NOT NULL THEN date_trunc('milliseconds', now()) ELSE ${taskEffects.capacityWaitedUntil} END`,
      capacityWaitingSince: null,
      // Failure settlement carries this timestamp back through an exact CAS.
      // PostgreSQL timestamps must fit in a JavaScript Date without losing the
      // sub-millisecond precision needed by that comparison.
      dispatchedAt: sql`date_trunc('milliseconds', now())`,
      updatedAt: dbNow(),
    })
    .where(leasedFence(ref))
    .returning();
  return mutationResult(rows);
}

/** Columns every writer sets when it settles an effect `succeeded`; callers add their own row CAS. */
export function effectSuccessColumns(note?: EffectDiagnostic) {
  return {
    state: "succeeded" as const,
    capacityWaitedUntil: sql`CASE WHEN ${taskEffects.capacityWaitingSince} IS NOT NULL THEN date_trunc('milliseconds', now()) ELSE ${taskEffects.capacityWaitedUntil} END`,
    capacityWaitingSince: null,
    resultDocumentExecutionState: sql`CASE WHEN ${taskEffects.resultDocumentExecutionState} = 'started' THEN 'settled' ELSE ${taskEffects.resultDocumentExecutionState} END`,
    ...effectRetryReset,
    failureNotice: null,
    attemptState: "acked" as const,
    leaseToken: null,
    leaseExpiresAt: null,
    lastError: note === undefined ? null : sanitizeEffectDiagnostic(note),
    updatedAt: dbNow(),
  };
}

export async function completeEffect(
  db: EffectMutationDb,
  ref: EffectLeaseRef,
  /** Kept in `last_error` on a success that settled short of the whole job. */
  note?: EffectDiagnostic,
  result?: {
    kind: keyof TaskEffectResultByKind;
    value: TaskEffectResultByKind[keyof TaskEffectResultByKind];
  },
  /** A handler-owned fence stamps the send boundary with its completion. */
  options: { stampDispatch?: boolean } = {},
): Promise<LeaseMutationResult> {
  const rows = await db
    .update(taskEffects)
    .set({
      ...effectSuccessColumns(note),
      ...(options.stampDispatch
        ? {
            dispatchedAt: sql`coalesce(${taskEffects.dispatchedAt}, date_trunc('milliseconds', now()))`,
          }
        : {}),
      ...(result === undefined ? {} : { result: result.value }),
    })
    .where(
      and(
        leasedFence(ref),
        result === undefined ? undefined : eq(taskEffects.effectKind, result.kind),
      ),
    )
    .returning({
      ...getColumns(taskEffects),
      startOwnerRelevant: agentStartOwnerEffectRelevantSql(),
    });
  return mutationResult(rows);
}

/** Ambiguity kind of a `runtime_input` its runtime refused with `unknown agent: <its agent>`. */
export const RUNTIME_INPUT_UNKNOWN_AGENT = "runtime_input_unknown_agent";
export const REJECTED_INPUT_ERROR = "runtime rejected input: unknown agent";
export const CLOSED_TASK_INPUT_ERROR = "task closed before the input delivery was resolved";

/** Why closure kills an input: a recorded refusal outranks the closure itself. */
export function closedRuntimeInputError(ambiguityKind: string | null | undefined): string {
  return ambiguityKind === RUNTIME_INPUT_UNKNOWN_AGENT
    ? REJECTED_INPUT_ERROR
    : CLOSED_TASK_INPUT_ERROR;
}

/**
 * A successful or cancelled close drops the task's input queue for good, so a
 * `runtime_input` of that task whose delivery turns unknown is owed to nobody:
 * it is written dead instead of ambiguous. A failed close keeps its queue for
 * the retry reopen and leaves the input ambiguous.
 *
 * Every caller writes under the owner-mutation boundary, which holds the task
 * row lock the closing transaction takes too, and evaluates this in a later
 * statement. So the close either sees this row ambiguous and retires it, or
 * this check sees the task closed.
 */
export const runtimeInputClosedTaskSql = sql`(${taskEffects.effectKind} = 'runtime_input' AND EXISTS (
  SELECT 1 FROM ${taskStates}
  WHERE ${taskStates.taskId} = ${taskEffects.taskId}
    AND ${taskStates.phase} = 'closed'
    AND ${taskStates.outcome} IN ('success', 'abandoned')
))`;

export async function runtimeInputRetiredByClosure(
  db: EffectMutationDb,
  effectId: string,
): Promise<boolean> {
  const [retired] = await db
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(and(eq(taskEffects.id, effectId), runtimeInputClosedTaskSql))
    .limit(1);
  return retired !== undefined;
}

export async function markAmbiguous(
  db: EffectMutationDb,
  ref: EffectLeaseRef,
  detail: EffectAmbiguityDetailInput,
  lastError?: EffectDiagnostic,
): Promise<LeaseMutationResult> {
  const ambiguityDetail = buildEffectAmbiguityDetail(detail);
  const closedError = sanitizeEffectDiagnostic(closedRuntimeInputError(ambiguityDetail.kind));
  const rows = await db
    .update(taskEffects)
    .set({
      // The ambiguity stays on a retired row as the evidence it was killed on.
      state: sql`CASE WHEN ${runtimeInputClosedTaskSql} THEN 'dead' ELSE 'ambiguous' END`,
      leaseToken: null,
      leaseExpiresAt: null,
      ambiguousAt: dbNow(),
      ambiguityDetail,
      lastError: sql`CASE WHEN ${runtimeInputClosedTaskSql} THEN ${closedError}::text ELSE ${
        lastError === undefined
          ? taskEffects.lastError
          : sql`${sanitizeEffectDiagnostic(lastError)}::text`
      } END`,
      updatedAt: dbNow(),
    })
    .where(leasedFence(ref))
    .returning();
  return mutationResult(rows);
}

/**
 * A dead publish or receipt reconcile leaves provider evidence nobody settles:
 * arm its repair in the same transaction. A reconcile effect targets its receipt.
 */
export async function armDeadEffectRepair(
  db: EffectMutationDb,
  effect: TaskEffectRow,
  now?: Date,
): Promise<void> {
  if (effect.effectKind === "result_member_merge") {
    const [current] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
    if (current) await repairDeadMemberMergeInTransaction(db, current, now);
  } else if (effect.effectKind === "result_document_apply") {
    if ("$client" in db)
      throw new Error("Document application death requires the task settlement transaction");
    await recoverResultDocumentApplication(db, effect, await dueWorkTime(db, now));
  } else if (effect.effectKind === "result_publish")
    await armProviderMergeRepair(db, { taskId: effect.taskId }, { now });
  else if (effect.effectKind === "provider_merge_reconcile")
    await armProviderMergeRepair(db, { receiptId: effect.target }, { now });
  else if (effect.effectKind === "runtime_spawn" || effect.effectKind === "runtime_wake") {
    if ("$client" in db)
      throw new Error("Runtime start death requires the task settlement transaction");
    await releaseDeadTaskResumeLaunchInTransaction(db, effect);
  }
}

export async function killEffect(
  db: EffectMutationDb,
  ref: EffectLeaseRef,
  error: EffectDiagnostic,
  notice?: ChatFailureNotice | { storedFailureNotice: StoredFailureNotice },
): Promise<LeaseMutationResult> {
  const chatFailure = notice && "stage" in notice ? notice : undefined;
  const storedFailureNotice =
    notice && "storedFailureNotice" in notice ? notice.storedFailureNotice : undefined;
  if ("$client" in db) {
    const [effect] = await db.select().from(taskEffects).where(eq(taskEffects.id, ref.id));
    if (
      effect &&
      (chatFailure ||
        effect.effectKind === "result_member_merge" ||
        effect.effectKind === "result_document_apply" ||
        effect.effectKind === "runtime_spawn" ||
        effect.effectKind === "runtime_wake")
    )
      return settleEffectOwnerMutation(db, effect, (tx) => killEffect(tx, ref, error, notice));
    return db.transaction((tx) => killEffect(tx, ref, error, notice));
  }
  const rows = await db
    .update(taskEffects)
    .set({
      state: "dead",
      capacityWaitedUntil: sql`CASE WHEN ${taskEffects.capacityWaitingSince} IS NOT NULL THEN date_trunc('milliseconds', now()) ELSE ${taskEffects.capacityWaitedUntil} END`,
      capacityWaitingSince: null,
      leaseToken: null,
      leaseExpiresAt: null,
      lastError: sanitizeEffectDiagnostic(error),
      failureNotice: storedFailureNotice ?? chatFailure ?? null,
      updatedAt: dbNow(),
    })
    .where(leasedFence(ref))
    .returning({
      ...getColumns(taskEffects),
      startOwnerRelevant: agentStartOwnerEffectRelevantSql(),
    });
  const effect = rows[0];
  if (effect) {
    await armDeadEffectRepair(db, effect);
    if (chatFailure) await emitEffectFailureNotice(db, effect);
  }
  if (
    effect?.effectKind === "result_member_merge" ||
    effect?.effectKind === "result_document_apply"
  ) {
    const [final] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
    return final ? { outcome: "applied", effect: final } : { outcome: "lost_lease" };
  }
  return mutationResult(rows);
}

function classifyRetryableFailure(input: FailEffectInput): RetryClassification {
  if (input.effect.attemptState === "claimed") return "pending";

  const retry = EFFECT_SEMANTICS[input.effect.effectKind].retry;
  if (retry === "free") return "pending";
  if (retry === "manual_only") return "ambiguous";

  const reconciliation = input.reconciliation;
  if (!reconciliation) {
    throw new RuntimeOwnerReconciliationRequiredError(input.effect.effectKind);
  }
  // A SpawnAgent attempt crosses the ambiguity boundary when its send-boundary
  // marker remains dispatched. A typed pre-send refusal explicitly re-arms the
  // claimed snapshot instead; once bytes may have left, absence from one
  // reconciliation snapshot never authorizes an automatic resend. Later
  // matching AgentSpawned/ActiveAgents evidence settles ambiguity in place.
  if (
    reconciliation.status === "confirmed_not_applied" &&
    (input.effect.effectKind === "runtime_spawn" || input.effect.effectKind === "runtime_wake")
  ) {
    return "ambiguous";
  }
  if (reconciliation.status === "confirmed_not_applied") return "pending";
  // Process confirmation does not complete the recycle stop's durable continuation.
  if (
    input.effect.effectKind === "runtime_stop" &&
    reconciliation.status === "confirmed_continuation"
  )
    return "pending";
  if (reconciliation.status === "confirmed_succeeded") return "succeeded";
  return "ambiguous";
}

/** Record an unavailable dependency as a no-progress failure. */
export async function deferEffectWithoutAttempt(
  db: EffectMutationDb,
  input: { effect: TaskEffectRow; leaseToken: string; reason: string; now?: Date },
): Promise<FailEffectResult> {
  return failEffect(db, {
    ...input,
    effect: { ...input.effect, attemptState: "claimed" },
    error: input.reason,
    preserveFailureNotice: true,
    reconciliation: null,
  });
}

/** Proven no-send keeps demand and retry history without recording a failure. */
export async function deferEffectForRuntime(
  db: EffectMutationDb,
  input: {
    effect: TaskEffectRow;
    leaseToken: string;
    now?: Date;
    resetDependencyRetry?: boolean;
    capacityWaiting?: boolean;
    provisionWaitUntil?: Date | null;
    parkUnsent?: boolean;
    refundRestart?: boolean;
    refundAttempt?: boolean;
    waitUntil?: Date;
    contention?: { rearm: RearmEffectOptions };
  },
): Promise<FailEffectResult> {
  if ("$client" in db)
    return settleEffectOwnerMutation(db, input.effect, (tx) => deferEffectForRuntime(tx, input));
  const effect = input.effect;
  const isStart = effect.effectKind === "runtime_spawn" || effect.effectKind === "runtime_wake";
  const [task] = await db
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, effect.taskId))
    .limit(1);
  if (isStart && task)
    await lockTaskCardMutation(db, {
      taskId: effect.taskId,
      projectId: task.projectId,
      writerKind: "agent",
    });
  const [agent] =
    isStart && effect.agentId !== null && Number.isSafeInteger(Number(effect.agentId))
      ? await db
          .select()
          .from(agents)
          .where(eq(agents.id, Number(effect.agentId)))
          .for("update")
          .limit(1)
      : [];
  const [owned] = await db
    .select()
    .from(taskEffects)
    .where(
      and(
        leasedFence({ id: effect.id, leaseToken: input.leaseToken }),
        input.contention?.rearm.predicate,
      ),
    )
    .for("update")
    .limit(1);
  if (!owned) return { outcome: "lost_lease" };
  if (
    input.contention &&
    (
      await lockActiveEffectLeaseForCommit(
        db,
        { id: effect.id, leaseToken: input.leaseToken },
        owned,
      )
    ).outcome !== "applied"
  )
    return { outcome: "lost_lease" };
  let agentOwnerChanged = false;
  if (
    !input.capacityWaiting &&
    input.refundRestart !== false &&
    isStart &&
    agent?.taskId === effect.taskId &&
    owned.autoStartChargedAt !== null
  ) {
    // User resets clear outstanding charge records under these same locks.
    // Refunding the internal count does not change the public agent projection.
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Task, agent and effect locks fence one refund from the outstanding charge record.
    await db
      .update(agents)
      .set({ autoStartCount: sql`${agents.autoStartCount} - 1` })
      .where(and(eq(agents.id, agent.id), sql`${agents.autoStartCount} > 0`));
  }
  if (
    !input.capacityWaiting &&
    input.parkUnsent !== false &&
    agent &&
    agent.taskId === effect.taskId &&
    agent.runtimeId === effect.runtimeId &&
    agent.executionGeneration === effect.executionGeneration &&
    agent.turnIncarnationId === effect.spawnIncarnationId &&
    agent.pid === null &&
    agent.state === "working"
  ) {
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Exact spawn owner is locked under the task-card mutation above.
    await db
      .update(agents)
      .set({ state: "unknown", runningSince: null, stoppedAt: dbNow() })
      .where(eq(agents.id, agent.id));
    agentOwnerChanged = true;
  }
  const now = await dueWorkTime(db, input.now);
  const [pending] = await rearmEffect(db, effect.id, {
    availableAt:
      input.contention?.rearm.availableAt ??
      (input.waitUntil
        ? new Date(Math.max(now.getTime() + 1000, input.waitUntil.getTime()))
        : undefined) ??
      (input.provisionWaitUntil !== undefined
        ? new Date(
            Math.max(
              now.getTime() + 1000,
              Math.min(
                now.getTime() + 30_000,
                input.provisionWaitUntil?.getTime() ?? now.getTime() + 5000,
              ),
            ),
          )
        : new Date(now.getTime() + (input.capacityWaiting ? 60_000 : 1000))),
    now,
    predicate: and(
      leasedFence({ id: effect.id, leaseToken: input.leaseToken }),
      input.contention?.rearm.predicate,
    ),
    changes: {
      ...input.contention?.rearm.changes,
      ...(input.resetDependencyRetry ||
      (input.provisionWaitUntil !== undefined && isLegacyFirstStartProvisionWait(owned))
        ? effectRetryReset
        : {}),
      ...(input.contention || input.refundAttempt
        ? { attempts: sql`greatest(0, ${taskEffects.attempts} - 1)` }
        : {}),
      ...(input.capacityWaiting
        ? {
            capacityWaitingSince: sql`coalesce(${taskEffects.capacityWaitingSince}, ${now}::timestamptz)`,
          }
        : {}),
      ...(input.capacityWaiting || input.refundRestart === false
        ? {}
        : { autoStartChargedAt: null }),
      attemptState: "claimed",
      dispatchedAt: null,
      dispatchConnectionSeq: null,
      dispatchInstanceId: null,
      processAbsentAtSeq: null,
      processAbsentInstanceId: null,
    },
  });
  return pending
    ? {
        outcome: "applied",
        classification: "pending",
        effect: pending,
        ...(agentOwnerChanged ? { agentOwnerChanged } : {}),
      }
    : { outcome: "lost_lease" };
}

/** Classify dispatch evidence and persist the retry episode under the lease token. */
export async function failEffect(
  db: EffectMutationDb,
  input: FailEffectInput,
): Promise<FailEffectResult> {
  if ("$client" in db)
    return settleEffectOwnerMutation(db, input.effect, (tx) => failEffect(tx, input));
  const now = await dueWorkTime(db, input.now);
  // Unknown outcomes reconcile under the effect's retry policy; only charged
  // provider failures own an external clock or exact-operation retry marker.
  const external =
    input.external && ["access", "transient", "unit"].includes(input.external.failure.disposition)
      ? input.external
      : undefined;
  let classification = classifyRetryableFailure(input);
  const policy =
    classification === "pending" ? await readRuntimeRetryPolicy(db, input.effect.id, now) : null;
  if (
    !external &&
    policy?.waiting &&
    (input.effect.attemptState === "claimed" ||
      (input.effect.effectKind !== "runtime_spawn" && input.effect.effectKind !== "runtime_wake"))
  ) {
    const offline =
      input.effect.runtimeId !== null &&
      !(await isRuntimeConnectedDb(db, input.effect.runtimeId, { now }));
    return deferEffectForRuntime(db, {
      ...input,
      parkUnsent: offline,
      refundRestart: offline,
      capacityWaiting: input.effect.capacityWaitingSince !== null,
    });
  }
  const ref = { id: input.effect.id, leaseToken: input.leaseToken };
  const [current] = await db
    .select()
    .from(taskEffects)
    .where(leasedFence(ref))
    .for("update")
    .limit(1);
  if (!current) return { outcome: "lost_lease" };
  if (classification === "pending" && !external && (await dependencyOwnsRetry(db, current)))
    return deferEffectForRuntime(db, { ...input, resetDependencyRetry: true });
  const externalCause =
    external && classification === "pending"
      ? await recordExternalFailure(db, external, {
          now,
          firstFailedAt: external.admission.firstFailedAt,
          owner: { workKind: "task_effects", workId: current.id, taskId: current.taskId },
        })
      : null;
  if (externalCause?.blockedAt && current.effectKind === "result_member_merge") {
    await settleExternalEffectDomain(db, current, {
      causeId: externalCause.id,
      episode: externalCause.episode,
      attemptReason:
        external?.admission.blocked === false ? input.storedFailureNotice?.reason : undefined,
    });
  }
  const retry =
    classification === "pending" && external
      ? externalRetryDecision(
          {
            attempts: current.retryAttempts,
            firstFailedAt: external.admission.firstFailedAt,
          },
          external,
          externalCause,
          now,
        )
      : classification === "pending"
        ? retryAfterFailure(
            { attempts: current.retryAttempts, firstFailedAt: current.retryFirstFailedAt },
            now,
            { giveUp: false },
          )
        : null;
  if (retry && !external && policy && !policy.waiting) {
    const deadline = (policy.firstFailedAt ?? now).getTime() + RETRY_GIVE_UP_MS;
    if (now.getTime() >= deadline) {
      retry.gaveUpAt = now;
      retry.notBefore = null;
    } else if (retry.notBefore)
      retry.notBefore = new Date(Math.min(retry.notBefore.getTime(), deadline));
  }
  if (retry?.gaveUpAt) classification = "dead";
  const retiredByClosure =
    classification === "ambiguous" &&
    current.effectKind === "runtime_input" &&
    (await runtimeInputRetiredByClosure(db, current.id));
  if (retiredByClosure) classification = "dead";
  const isPending = classification === "pending";
  const isAmbiguous = classification === "ambiguous";
  const isSucceeded = classification === "succeeded";
  const failureNotice =
    isSucceeded || retiredByClosure
      ? null
      : input.preserveFailureNotice
        ? current.failureNotice
        : (input.storedFailureNotice ?? input.chatFailure ?? null);
  const sanitizedError = retiredByClosure
    ? CLOSED_TASK_INPUT_ERROR
    : externalCause?.blockedAt
      ? "external_cause_blocked"
      : sanitizeEffectDiagnostic(input.error);
  const retryError =
    external && !externalCause?.blockedAt
      ? externalEffectRetryError(external.admission.key.workKind)
      : sanitizedError;
  if (isPending && retry) {
    const rows = await rearmEffect(db, input.effect.id, {
      availableAt: sql`greatest(${taskEffects.availableAt}, ${retry.notBefore}::timestamptz)`,
      now,
      predicate: leasedFence({ id: input.effect.id, leaseToken: input.leaseToken }),
      changes: {
        retryAttempts: retry.attempts,
        retryFirstFailedAt: retry.firstFailedAt,
        retryNotBefore: retry.notBefore,
        retryLastError: retryError,
        lastError: sanitizedError,
        failureNotice,
        ambiguousAt: null,
        ambiguityDetail: null,
        attemptState: input.effect.attemptState,
        dispatchedAt: null,
      },
    });
    const effect = rows[0];
    return effect ? { outcome: "applied", classification, effect } : { outcome: "lost_lease" };
  }
  const rows = await db
    .update(taskEffects)
    .set({
      state: classification,
      capacityWaitedUntil: sql`CASE WHEN ${taskEffects.capacityWaitingSince} IS NOT NULL THEN ${now}::timestamptz ELSE ${taskEffects.capacityWaitedUntil} END`,
      capacityWaitingSince: null,
      ...(isSucceeded
        ? effectRetryReset
        : retry
          ? {
              retryAttempts: retry.attempts,
              retryFirstFailedAt: retry.firstFailedAt,
              retryNotBefore: retry.notBefore,
              retryGaveUpAt: retry.gaveUpAt,
              retryLastError: retryError,
            }
          : {}),
      leaseToken: null,
      leaseExpiresAt: null,
      lastError: isSucceeded ? null : sanitizedError,
      failureNotice,
      // A row retired by closure keeps the unresolved dispatch as its evidence.
      ambiguousAt: isAmbiguous || retiredByClosure ? now : null,
      ambiguityDetail:
        isAmbiguous || retiredByClosure
          ? buildEffectAmbiguityDetail({
              kind: "dispatch_outcome_unresolved",
              summary: input.error,
              context: { retryPolicy: EFFECT_SEMANTICS[input.effect.effectKind].retry },
            })
          : null,
      attemptState: isSucceeded ? "acked" : input.effect.attemptState,
      dispatchedAt: input.effect.dispatchedAt,
      updatedAt: now,
    })
    .where(leasedFence({ id: input.effect.id, leaseToken: input.leaseToken }))
    .returning();
  const effect = rows[0];
  if (effect && retry?.gaveUpAt)
    console.warn(
      externalCause?.blockedAt || external?.admission.blocked
        ? "[task-effect] external_cause_blocked"
        : external?.failure.disposition === "unit"
          ? "[task-effect] external_unit_refused"
          : "[task-effect] retry_exhausted_24h",
      { ownerId: effect.id },
    );
  if (effect?.state === "dead") {
    await armDeadEffectRepair(db, effect, input.now);
    const blocked = externalCause?.blockedAt
      ? {
          causeId: externalCause.id,
          episode: externalCause.episode,
          attemptDisposition:
            external?.admission.blocked === false &&
            (external.failure.disposition === "access" ||
              external.failure.disposition === "transient") &&
            input.chatFailure !== undefined &&
            !input.preserveFailureNotice
              ? external.failure.disposition
              : undefined,
        }
      : external?.admission.blocked
        ? external.admission
        : undefined;
    if (!retiredByClosure && !(failureNotice && "reason" in failureNotice))
      await emitEffectFailureNotice(db, effect, blocked);
  }
  if (
    effect?.state === "dead" &&
    (effect.effectKind === "result_member_merge" || effect.effectKind === "result_document_apply")
  ) {
    const [final] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
    if (final)
      return {
        outcome: "applied",
        classification: final.state === "pending" ? "pending" : "dead",
        effect: final,
      };
  }
  return effect ? { outcome: "applied", classification, effect } : { outcome: "lost_lease" };
}

/** Exact lease CAS refunds only this unsent claim; genuine failure episodes stay intact. */
export async function deferEffectForContention(
  db: EffectMutationDb,
  effect: TaskEffectRow,
  options: {
    site: string;
    now?: Date;
    random?: () => number;
    changes?: RearmEffectOptions["changes"];
    predicate?: RearmEffectOptions["predicate"];
  },
): Promise<FailEffectResult> {
  if (effect.leaseToken === null) return { outcome: "lost_lease" };
  if ("$client" in db) {
    const rearm = (tx: Tx) => deferEffectForContention(tx, effect, options);
    if (
      effect.effectKind !== "runtime_spawn" &&
      effect.effectKind !== "runtime_wake" &&
      settlementSources(effect).length === 0
    )
      return db.transaction(rearm);
    return settleEffectOwnerMutation(db, effect, rearm);
  }
  const now = await dueWorkTime(db, options.now);
  const result = await deferEffectForRuntime(db, {
    effect,
    leaseToken: effect.leaseToken,
    now,
    parkUnsent: false,
    contention: {
      rearm: {
        availableAt: new Date(now.getTime() + contentionDelayMs(options.random)),
        changes: options.changes,
        predicate: options.predicate,
      },
    },
  });
  if (result.outcome === "applied")
    console.warn("[task-effect] contention_waiting", {
      effectId: effect.id,
      effectKind: effect.effectKind,
      site: options.site,
    });
  return result;
}
