import type {
  AgentLifecycleEventPayload,
  LifecycleSubjectKind,
  TaskLifecycleEventPayload,
} from "@/lib/lifecycle-events";
import {
  agentLifecycleEventPayloadSchema,
  taskLifecycleEventPayloadSchema,
} from "@/lib/lifecycle-events";
import type { AppDb } from "@/server/db/client";
import type { EventPayloadJson } from "@/server/db/json-types";
import { markResultCardsForLifecycleFact } from "@/server/db/result-card-bumps";
import {
  agents,
  events,
  taskDormantEpisodeOwners,
  taskStates,
  tasks,
  type EventSource,
} from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import { stripNullBytes } from "@/server/engine/events";
import { taskEventIdSql } from "@/server/engine/event-id";
import {
  clearedSpawnReservationValues,
  endedSpawnReservationValues,
} from "@/server/engine/spawn-reservation";
import { requestChannelStatusRefresh } from "@/server/integrations/outbound/status-refresh";
import { asTaskLocalRuntimeProcessingError } from "@/server/runtime/task-local-processing-error";
import { signalExecution } from "@/server/runtime/signal-execution";
import {
  armGoalieOwnerIntents,
  armTaskDueWork,
  armTaskRowDeadlines,
  strandedRepairValues,
} from "@/server/scheduler/due-work-producers";
import { strandedRepairEpisodeValues } from "@/server/scheduler/stranded-retry";
import { wakeDueWorkColumns } from "@/server/scheduler/due-work-poke";
import { requestDispatch } from "@/server/scheduler/wakeups";
import { recordBrowserCommandAdmission } from "@/server/task-state/browser-command-context";
import {
  agentColumnSources,
  type TaskEntityDependencySource,
} from "@/server/task-state/entity-dependencies";
import {
  lockTaskOwner,
  OwnerContext,
  TASK_PARENT_IDENTITY_COLUMNS,
  takeTaskAppendOwner,
  type TaskAppendOwner,
  type TaskParentIdentity,
} from "@/server/task-state/owner-context";
import { requestRuntimeSlotWake } from "@/server/task-state/runtime-slot-wake";
import type { Tx } from "@/server/task-state/tx";
import { and, asc, eq, getColumns, inArray, or, sql, type SQL } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import { LifecycleDuplicateError } from "./duplicate-error";
import {
  lockLifecycleTaskPrefix,
  lockLifecycleTaskPrefixState,
  type LockedLifecycleTaskPrefix,
} from "./owner-locks";
import {
  agentLifecycleBaselineState,
  agentLifecycleProjectionsEqual,
  changedAgentProjectionFields,
  LifecycleCorruptionError,
  reduceAgentLifecycleEvent,
  reduceTaskLifecycleEvent,
  replayAgentLifecycleChain,
  replayTaskLifecycleChain,
  taskLifecycleProjectionOf,
  taskLifecycleProjectionsEqual,
  type AgentLifecycleProjection,
  type LifecycleReduction,
  type LifecycleEventRecord,
  type TaskLifecycleProjection,
  type TaskLifecycleReducerState,
} from "./reducer";
export { LifecycleDuplicateError } from "./duplicate-error";

/**
 * Every exported writer in this module requires the caller's transaction.
 * Agent writers acquire task → task-state → agent; a prelocked agent requires that same prefix.
 * Callers acquire runtime authority and the project card counter first when
 * those locks apply. `lockOwners` must lock the exact domain rows in stable id
 * order before the event insert. `onApplied` may then mutate only those locked
 * rows. A duplicate throws so the caller's root transaction must roll back;
 * load the winner only after that rollback.
 */
type EventRow = typeof events.$inferSelect;

export class LifecycleSubjectNotFoundError extends Error {
  constructor(subject: string) {
    super(`Lifecycle subject not found: ${subject}`);
    this.name = "LifecycleSubjectNotFoundError";
  }
}

export class LifecyclePredecessorConflictError extends Error {
  constructor(
    readonly subject: string,
    readonly expected: string | null,
    readonly actual: string | null,
  ) {
    super(
      `Lifecycle predecessor conflict for ${subject}: expected ${expected ?? "baseline"}, current ${actual ?? "baseline"}`,
    );
    this.name = "LifecyclePredecessorConflictError";
  }
}

export class LifecycleDedupeConflictError extends Error {
  constructor(readonly dedupeKey: string) {
    super(`Lifecycle dedupe key ${dedupeKey} belongs to a different fact`);
    this.name = "LifecycleDedupeConflictError";
  }
}

export class LifecycleProjectionMismatchError extends LifecycleCorruptionError {
  constructor(subject: string, detail: string) {
    super(subject, `stored projection mismatch: ${detail}`);
    this.name = "LifecycleProjectionMismatchError";
  }
}

export interface LifecyclePublicationIntent {
  readonly event: EventRow;
  readonly subjectKind: LifecycleSubjectKind;
  readonly taskId: string;
  readonly agentId: number | null;
  readonly taskViewsChanged: true;
  /**
   * Exactly what this append can invalidate, when the caller can say. Absent
   * means "unknown", and the publisher then falls back to its coarse declaration
   * for the whole task (the projector inverts sources into slice targets).
   * Present and empty never reaches a publisher: it yields no intent at all.
   */
  readonly sources?: readonly TaskEntityDependencySource[];
}

export interface LifecycleAppendResult<TApplied> {
  status: "inserted";
  event: EventRow;
  applied: boolean;
  projectionChanged: boolean;
  domainTaskViewsChanged: boolean;
  appliedResult: TApplied | undefined;
  publicationIntent: LifecyclePublicationIntent | null;
}

export interface LifecycleAppliedMutation<TApplied> {
  value: TApplied;
  taskViewsChanged: boolean;
  /** Owner mutations require a fresh channel snapshot even when lifecycle state stays unchanged. */
  channelStatusRefreshRequired?: boolean;
  /**
   * The dependency sources this mutation actually moved. Supplying it opts the
   * append into an exact publication: the union with the projection's own
   * sources decides both whether to publish and what the frame names, and an
   * empty union means no publication. Omitting it keeps `taskViewsChanged`
   * as the whole answer.
   */
  sources?: readonly TaskEntityDependencySource[];
}

export interface TaskLifecycleOwnerSnapshot {
  followupReopenedEventId?: string | null;
  currentPlanId: string | null;
  activePlanValidationRoundId: string | null;
  currentResultId: string | null;
  currentResultAttemptId: string | null;
  activeResultValidationRoundId: string | null;
  currentRepositoryHead: string | null;
}

interface AppendBase<TPayload> {
  taskId: string;
  dedupeKey: string;
  previousLifecycleEventId: string | null;
  source: EventSource;
  payload: TPayload;
  /**
   * The caller's owner context: held task / task-state rows skip their locks,
   * the appender patches what it writes, and `onApplied` receives it.
   */
  owners?: OwnerContext;
}

type TaskLifecycleOwnerHooks<TApplied> =
  | {
      /** Lock exact domain owners before the event row and return their current identities. */
      lockOwners: (tx: Tx) => Promise<TaskLifecycleOwnerSnapshot>;
      /** Mutate only rows already locked by lockOwners. */
      onApplied?: (
        tx: Tx,
        event: EventRow,
        projection: TaskLifecycleProjection,
        owners: OwnerContext | undefined,
      ) => Promise<LifecycleAppliedMutation<TApplied>>;
    }
  | { lockOwners?: undefined; onApplied?: undefined };

/**
 * A task append whose caller holds the task row names the locked task-state
 * head as its predecessor instead of reading it first: every task lifecycle
 * appender takes the task row before the task-state row, so the head cannot
 * move while the caller holds the task.
 */
export const LOCKED_TASK_LIFECYCLE_HEAD: unique symbol = Symbol("locked task lifecycle head");

export type AppendTaskLifecycleInput<TApplied = never> = Omit<
  AppendBase<TaskLifecycleEventPayload>,
  "previousLifecycleEventId"
> &
  TaskLifecycleOwnerHooks<TApplied> & {
    previousLifecycleEventId: string | null | typeof LOCKED_TASK_LIFECYCLE_HEAD;
    /** Same-transaction proof that the exact task row is held; the task-state row is re-read. */
    lockedTaskPrefix?: LockedLifecycleTaskPrefix;
    /** Member merge owns a fresh prefix in the close savepoint, including projection hooks. */
    useTerminalTaskPrefixForHooks?: true;
    /** One-use facts read with this transaction's locked task-state owner. */
    appendOwner?: TaskAppendOwner;
  };

type AgentLifecycleOwnerHooks<TApplied> =
  | {
      ownersAlreadyLocked?: false;
      /** Lock exact domain owners before the event row. */
      lockOwners: (tx: Tx) => Promise<void>;
      /** Mutate only rows already locked by lockOwners. */
      onApplied?: (
        tx: Tx,
        event: EventRow,
        projection: AgentLifecycleProjection,
        owners: OwnerContext | undefined,
      ) => Promise<LifecycleAppliedMutation<TApplied>>;
    }
  | {
      /** The exact subject and domain owners are locked before this call. */
      ownersAlreadyLocked: true;
      lockOwners?: undefined;
      onApplied?: (
        tx: Tx,
        event: EventRow,
        projection: AgentLifecycleProjection,
        owners: OwnerContext | undefined,
      ) => Promise<LifecycleAppliedMutation<TApplied>>;
    }
  | { ownersAlreadyLocked?: false; lockOwners?: undefined; onApplied?: undefined };

export type AppendAgentLifecycleInput<TApplied = never> = AppendBase<AgentLifecycleEventPayload> &
  AgentLifecycleOwnerHooks<TApplied> & {
    agentId: number;
    /** Same-transaction proof that the exact task and task-state prefix is held. */
    lockedTaskPrefix?: LockedLifecycleTaskPrefix;
    /** Final lifecycle-owned columns from a matching declarative agent mutation. */
    projectionOverride?: Partial<AgentLifecycleProjection>;
    /** Stream authority may classify a fact obsolete before it reaches this reducer. */
    preclassifiedObsoleteReason?: string;
    /** The caller already holds this exact agent row in the root transaction. */
    subjectAlreadyLocked?: boolean;
    /** Row returned by this transaction's exact subject lock. */
    lockedSubject?: typeof agents.$inferSelect;
    onSubjectUpdated?: (row: typeof agents.$inferSelect) => void;
    /**
     * The caller writes the task row in this transaction through a card cursor,
     * which merges `taskDueWorkValues`. The task row is then written once: a
     * second write would recheck its foreign keys and take KEY SHARE on the goal.
     */
    taskRowArmed?: boolean;
  };

function eventRecord(row: EventRow): LifecycleEventRecord {
  return row;
}

async function taskRows(tx: AppDb | Tx, taskId: string): Promise<EventRow[]> {
  return tx
    .select()
    .from(events)
    .where(and(eq(events.lifecycleSubjectKind, "task"), eq(events.lifecycleTaskId, taskId)))
    .orderBy(asc(events.id));
}

export async function loadTaskLifecycleReplay(db: AppDb | Tx, taskId: string) {
  const [state] = await db
    .select({ head: taskStates.lastLifecycleEventId })
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId))
    .limit(1);
  if (!state) throw new LifecycleSubjectNotFoundError(`task ${taskId}`);
  return replayTaskLifecycleChain(
    (await taskRows(db, taskId)).map(eventRecord),
    taskId,
    state.head,
  );
}

async function agentRows(tx: Tx, taskId: string, agentId: number): Promise<EventRow[]> {
  return tx
    .select()
    .from(events)
    .where(
      and(
        eq(events.lifecycleSubjectKind, "agent"),
        eq(events.lifecycleTaskId, taskId),
        eq(events.lifecycleAgentId, agentId),
      ),
    )
    .orderBy(asc(events.id));
}

function sameWinner(
  row: EventRow,
  subject: { kind: "task"; taskId: string } | { kind: "agent"; taskId: string; agentId: number },
  source: EventSource,
  payload: TaskLifecycleEventPayload | AgentLifecycleEventPayload,
): boolean {
  const safePayload = stripNullBytes(payload) as EventPayloadJson;
  const storedPayload =
    subject.kind === "task"
      ? taskLifecycleEventPayloadSchema.safeParse(row.payload)
      : agentLifecycleEventPayloadSchema.safeParse(row.payload);
  if (!storedPayload.success) return false;
  return (
    row.lifecycleSubjectKind === subject.kind &&
    row.lifecycleTaskId === subject.taskId &&
    row.lifecycleAgentId === (subject.kind === "agent" ? subject.agentId : null) &&
    row.taskId === subject.taskId &&
    row.agentId === (subject.kind === "agent" ? subject.agentId : null) &&
    row.source === source &&
    row.eventType === payload.type &&
    isDeepStrictEqual(storedPayload.data, safePayload)
  );
}

async function dedupeWinner(
  tx: AppDb | Tx,
  taskId: string,
  dedupeKey: string,
): Promise<EventRow | undefined> {
  const [row] = await tx
    .select()
    .from(events)
    .where(and(eq(events.taskId, taskId), eq(events.dedupeKey, dedupeKey)))
    .limit(1);
  return row;
}

/** The inserted fact proves its predecessor subject in the same statement. */
async function insertLockedAgentLifecycleEvent(
  tx: Tx,
  subject: typeof agents.$inferSelect,
  input: Pick<
    AppendAgentLifecycleInput,
    "taskId" | "dedupeKey" | "previousLifecycleEventId" | "source"
  >,
  payload: AgentLifecycleEventPayload,
): Promise<EventRow> {
  const columns = sql.join(
    Object.entries(getColumns(events)).map(
      ([key, column]) => sql`${sql.identifier(column.name)} AS ${sql.identifier(key)}`,
    ),
    sql`, `,
  );
  const inserted = await tx.execute<EventRow>(sql`
    INSERT INTO ${events} (id, task_id, agent_id, event_type, source, payload, dedupe_key,
      lifecycle_subject_kind, lifecycle_task_id, lifecycle_agent_id, previous_lifecycle_event_id)
    SELECT ${taskEventIdSql(subject.taskId)}, ${subject.taskId}, ${subject.id}, ${payload.type}, ${input.source},
      ${JSON.stringify(stripNullBytes(payload))}::jsonb, ${input.dedupeKey}, 'agent',
      ${subject.taskId}, ${subject.id}, ${input.previousLifecycleEventId}
    WHERE ${input.previousLifecycleEventId}::text IS NULL OR EXISTS (
      SELECT 1 FROM ${events} predecessor WHERE predecessor.id = ${input.previousLifecycleEventId}
        AND predecessor.lifecycle_subject_kind = 'agent'
        AND predecessor.lifecycle_task_id = ${subject.taskId}
        AND predecessor.lifecycle_agent_id = ${subject.id})
    ON CONFLICT (task_id, dedupe_key) DO NOTHING RETURNING ${columns}`);
  const event = inserted.rows[0];
  if (event) {
    for (const [key, column] of Object.entries(getColumns(events))) {
      const value = event[key as keyof EventRow];
      if (value !== null && !(value instanceof Date))
        Object.assign(event, {
          [key]:
            column.dataType === "object date" && typeof value === "string"
              ? new Date(value)
              : (column.mapFromDriverValue(value) as EventRow[keyof EventRow]),
        });
    }
    return event;
  }
  await assertNoDuplicate(tx, input.taskId, input.dedupeKey);
  await assertPredecessor(
    tx,
    { kind: "agent", taskId: subject.taskId, agentId: subject.id },
    input.previousLifecycleEventId,
  );
  throw new LifecycleCorruptionError(
    `agent ${String(subject.id)}`,
    "guarded lifecycle insert declined",
  );
}

async function insertLifecycleEvent(
  tx: Tx,
  args: {
    kind: LifecycleSubjectKind;
    taskId: string;
    agentId: number | null;
    previousLifecycleEventId: string | null;
    dedupeKey: string;
    source: EventSource;
    payload: TaskLifecycleEventPayload | AgentLifecycleEventPayload;
  },
): Promise<EventRow | undefined> {
  const [row] = await tx
    .insert(events)
    .values({
      id: taskEventIdSql(args.taskId),
      taskId: args.taskId,
      agentId: args.agentId,
      eventType: args.payload.type,
      source: args.source,
      payload: stripNullBytes(args.payload) as EventPayloadJson,
      dedupeKey: args.dedupeKey,
      lifecycleSubjectKind: args.kind,
      lifecycleTaskId: args.taskId,
      lifecycleAgentId: args.agentId,
      previousLifecycleEventId: args.previousLifecycleEventId,
    })
    .onConflictDoNothing({ target: [events.taskId, events.dedupeKey] })
    .returning();
  if (row && "command" in args.payload) recordBrowserCommandAdmission(args.payload.command);
  return row;
}

function taskProjectionFromRow(row: typeof taskStates.$inferSelect): TaskLifecycleProjection {
  return {
    cycle: row.cycle,
    phase: row.phase,
    outcome: row.outcome,
    closureCause: row.closureCause,
    planGate: row.planGate,
    assessMode: row.assessMode,
    phaseChangedAt: row.phaseChangedAt,
    finishedAt: row.finishedAt,
    pausedAt: row.pausedAt,
    pausedBy: row.pausedBy,
  };
}

function taskReducerStateFromRow(
  row: typeof taskStates.$inferSelect,
  owners: TaskLifecycleOwnerSnapshot,
  dormantEpisode: TaskLifecycleReducerState["dormantEpisode"] = null,
  terminalAuthorityAt: Date | null = null,
  terminalOwner: TaskLifecycleReducerState["terminalOwner"] = null,
): TaskLifecycleReducerState {
  return {
    ...taskProjectionFromRow(row),
    followupReopenedEventId: owners.followupReopenedEventId ?? null,
    currentPlanId: owners.currentPlanId,
    activePlanValidationRoundId: owners.activePlanValidationRoundId,
    currentResultId: owners.currentResultId,
    currentResultAttemptId: owners.currentResultAttemptId,
    activeResultValidationRoundId: owners.activeResultValidationRoundId,
    currentRepositoryHead: owners.currentRepositoryHead,
    dormantEpisode,
    terminalAuthorityAt,
    terminalOwner,
  };
}

async function loadTerminalLifecycleState(
  tx: Tx,
  row: typeof taskStates.$inferSelect,
): Promise<Pick<TaskLifecycleReducerState, "terminalAuthorityAt" | "terminalOwner">> {
  if (row.phase !== "closed") return { terminalAuthorityAt: null, terminalOwner: null };
  const replay = replayTaskLifecycleChain(
    (await taskRows(tx, row.taskId)).map(eventRecord),
    row.taskId,
    row.lastLifecycleEventId,
  );
  return {
    terminalAuthorityAt: replay.state.terminalAuthorityAt,
    terminalOwner: replay.state.terminalOwner,
  };
}

function dormantEpisodeFromOwner(
  owner: typeof taskDormantEpisodeOwners.$inferSelect | undefined,
): TaskLifecycleReducerState["dormantEpisode"] {
  return owner === undefined ? null : { eventId: owner.dormantEventId, phase: owner.returnPhase };
}

interface TaskAppendFacts {
  child: TaskParentIdentity;
  state: typeof taskStates.$inferSelect;
  duplicate: boolean;
  predecessorExists: boolean;
  dormant: typeof taskDormantEpisodeOwners.$inferSelect | null;
}

/**
 * The task-state row (locked FOR UPDATE when `lockState`), task relation,
 * collision and predecessor predicates, and dormant owner, in one statement.
 */
async function loadTaskAppendFacts(
  tx: Tx,
  input: Pick<AppendTaskLifecycleInput, "taskId" | "dedupeKey" | "previousLifecycleEventId">,
  lockState: boolean,
): Promise<TaskAppendFacts | undefined> {
  const duplicate = tx
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.taskId, input.taskId), eq(events.dedupeKey, input.dedupeKey)));
  const previous = input.previousLifecycleEventId;
  const predecessor =
    previous === null
      ? null
      : tx
          .select({ id: events.id })
          .from(events)
          .where(
            and(
              previous === LOCKED_TASK_LIFECYCLE_HEAD
                ? eq(events.id, taskStates.lastLifecycleEventId)
                : eq(events.id, previous),
              eq(events.lifecycleSubjectKind, "task"),
              eq(events.lifecycleTaskId, input.taskId),
            ),
          );
  const query = tx
    .select({
      state: taskStates,
      duplicate: sql<boolean>`exists (${duplicate})`,
      predecessorExists:
        previous === LOCKED_TASK_LIFECYCLE_HEAD
          ? sql<boolean>`(${taskStates.lastLifecycleEventId} IS NULL OR exists (${predecessor}))`
          : predecessor
            ? sql<boolean>`exists (${predecessor})`
            : sql<boolean>`true`,
      dormant: taskDormantEpisodeOwners,
      child: TASK_PARENT_IDENTITY_COLUMNS,
    })
    .from(taskStates)
    .innerJoin(tasks, eq(tasks.id, taskStates.taskId))
    .leftJoin(taskDormantEpisodeOwners, eq(taskDormantEpisodeOwners.taskId, taskStates.taskId))
    .where(eq(taskStates.taskId, input.taskId))
    .limit(1);
  const [row] = lockState ? await query.for("update", { of: taskStates }) : await query;
  return row;
}

async function loadDormantEpisodeOwner(
  tx: Tx,
  taskId: string,
): Promise<typeof taskDormantEpisodeOwners.$inferSelect | undefined> {
  const [owner] = await tx
    .select()
    .from(taskDormantEpisodeOwners)
    .where(eq(taskDormantEpisodeOwners.taskId, taskId))
    .limit(1);
  return owner;
}

async function projectDormantEpisodeOwner(
  tx: Tx,
  taskId: string,
  owner: typeof taskDormantEpisodeOwners.$inferSelect | undefined,
  reduction: ReturnType<typeof reduceTaskLifecycleEvent>,
): Promise<void> {
  if (!reduction.applied) return;
  const current = dormantEpisodeFromOwner(owner);
  const next = reduction.state.dormantEpisode;
  if (isDeepStrictEqual(current, next)) return;

  if (current === null && next !== null) {
    await tx.insert(taskDormantEpisodeOwners).values({
      taskId,
      dormantEventId: next.eventId,
      returnPhase: next.phase,
    });
    return;
  }

  if (current !== null && next === null) {
    const deleted = await tx
      .delete(taskDormantEpisodeOwners)
      .where(
        and(
          eq(taskDormantEpisodeOwners.taskId, taskId),
          eq(taskDormantEpisodeOwners.dormantEventId, current.eventId),
          eq(taskDormantEpisodeOwners.returnPhase, current.phase),
        ),
      )
      .returning();
    if (deleted.length !== 1) {
      throw new LifecycleCorruptionError(`task ${taskId}`, "exact dormant owner disappeared");
    }
    return;
  }

  throw new LifecycleCorruptionError(`task ${taskId}`, "dormant owner changed without ending");
}

function agentProjectionFromRow(row: typeof agents.$inferSelect): AgentLifecycleProjection {
  return {
    state: row.state,
    runtimeId: row.runtimeId,
    executionGeneration: row.executionGeneration,
    pid: row.pid,
    processUnconfirmedAt: row.processUnconfirmedAt,
    processUnconfirmedIncarnationId: row.processUnconfirmedIncarnationId,
    turnIncarnationId: row.turnIncarnationId,
    turnEpoch: row.turnEpoch,
    runtimeObservedState: row.runtimeObservedState,
    runtimeObservedAt: row.runtimeObservedAt,
    runtimeIdleSince: row.runtimeIdleSince,
    runtimeObservedSpawnIncarnationId: row.runtimeObservedSpawnIncarnationId,
    runtimeObservedTurnEpoch: row.runtimeObservedTurnEpoch,
    stoppedAt: row.stoppedAt,
    lastSpawnAt: row.lastSpawnAt,
    runningMs: row.runningMs,
    runningSince: row.runningSince,
  };
}

function taskProjectionDetail(
  stored: TaskLifecycleProjection,
  replayed: TaskLifecycleProjection,
): string {
  const fields = Object.keys(stored) as (keyof TaskLifecycleProjection)[];
  const different = fields.filter((field) => {
    const left = stored[field];
    const right = replayed[field];
    return left instanceof Date && right instanceof Date
      ? left.getTime() !== right.getTime()
      : left !== right;
  });
  return different.join(", ") || "unknown fields";
}

function agentProjectionDetail(
  stored: AgentLifecycleProjection,
  replayed: AgentLifecycleProjection,
): string {
  const fields = Object.keys(stored) as (keyof AgentLifecycleProjection)[];
  const different = fields.filter((field) => {
    const left = stored[field];
    const right = replayed[field];
    return left instanceof Date && right instanceof Date
      ? left.getTime() !== right.getTime()
      : left !== right;
  });
  return different.join(", ") || "unknown fields";
}

function throwDuplicate(taskId: string, dedupeKey: string): never {
  throw new LifecycleDuplicateError(taskId, dedupeKey);
}

async function assertNoDuplicate(tx: Tx, taskId: string, dedupeKey: string): Promise<void> {
  const [existing] = await tx
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.taskId, taskId), eq(events.dedupeKey, dedupeKey)))
    .limit(1);
  if (existing) throwDuplicate(taskId, dedupeKey);
}

async function assertPredecessor(
  tx: Tx,
  subject: { kind: "task"; taskId: string } | { kind: "agent"; taskId: string; agentId: number },
  predecessorId: string | null,
): Promise<EventRow | undefined> {
  if (predecessorId === null) return undefined;
  const predicate =
    subject.kind === "task"
      ? and(
          eq(events.id, predecessorId),
          eq(events.lifecycleSubjectKind, "task"),
          eq(events.lifecycleTaskId, subject.taskId),
        )
      : and(
          eq(events.id, predecessorId),
          eq(events.lifecycleSubjectKind, "agent"),
          eq(events.lifecycleTaskId, subject.taskId),
          eq(events.lifecycleAgentId, subject.agentId),
        );
  const [row] = await tx.select().from(events).where(predicate).limit(1);
  if (!row) {
    const label =
      subject.kind === "task"
        ? `task ${subject.taskId}`
        : `agent ${String(subject.agentId)} in task ${subject.taskId}`;
    throw new LifecycleCorruptionError(label, `missing predecessor ${predecessorId}`);
  }
  return row;
}

async function loadDedupeWinner(
  db: AppDb | Tx,
  subject: { kind: "task"; taskId: string } | { kind: "agent"; taskId: string; agentId: number },
  dedupeKey: string,
  source: EventSource,
  payload: TaskLifecycleEventPayload | AgentLifecycleEventPayload,
): Promise<EventRow> {
  const winner = await dedupeWinner(db, subject.taskId, dedupeKey);
  if (!winner) {
    throw new LifecycleDedupeConflictError(dedupeKey);
  }
  if (!sameWinner(winner, subject, source, payload)) {
    throw new LifecycleDedupeConflictError(dedupeKey);
  }
  return winner;
}

export function loadTaskLifecycleDedupeWinner(
  db: AppDb | Tx,
  input: Pick<AppendTaskLifecycleInput, "taskId" | "dedupeKey" | "source" | "payload">,
): Promise<EventRow> {
  return loadDedupeWinner(
    db,
    { kind: "task", taskId: input.taskId },
    input.dedupeKey,
    input.source,
    input.payload,
  );
}

export function loadAgentLifecycleDedupeWinner(
  db: AppDb | Tx,
  input: Pick<
    AppendAgentLifecycleInput,
    "taskId" | "agentId" | "dedupeKey" | "source" | "payload" | "preclassifiedObsoleteReason"
  >,
): Promise<EventRow> {
  const payload = input.preclassifiedObsoleteReason
    ? agentLifecycleEventPayloadSchema.parse({
        ...input.payload,
        streamObsoleteReason: input.preclassifiedObsoleteReason,
      })
    : input.payload;
  if (payload.agentId !== input.agentId) {
    throw new LifecycleCorruptionError(
      `agent ${String(input.agentId)} in task ${input.taskId}`,
      `payload names agent ${String(payload.agentId)}`,
    );
  }
  return loadDedupeWinner(
    db,
    { kind: "agent", taskId: input.taskId, agentId: input.agentId },
    input.dedupeKey,
    input.source,
    payload,
  );
}

export async function appendAndProjectTaskLifecycle<TApplied = never>(
  tx: Tx,
  input: AppendTaskLifecycleInput<TApplied>,
): Promise<LifecycleAppendResult<TApplied>> {
  let locked: typeof taskStates.$inferSelect | null | undefined;
  let facts: TaskAppendFacts | undefined;
  if (input.owners) {
    // Consume before refreshing a stale context: a refresh cannot renew the
    // collision and dormant-owner facts of an earlier preparation.
    facts = takeTaskAppendOwner(tx, input.owners, input.taskId, input.dedupeKey, input.appendOwner);
    locked =
      facts?.state ?? (await lockLifecycleTaskPrefixState(tx, input.taskId, input.owners))?.state;
    if (locked && !facts) facts = await loadTaskAppendFacts(tx, input, false);
  } else {
    const prefix = input.lockedTaskPrefix;
    if (
      (prefix?.taskId === input.taskId && prefix.transaction === tx) ||
      (await lockTaskOwner(tx, undefined, input.taskId, "no_key_update"))
    ) {
      // Task → task-state order: the state row locks in the facts statement.
      facts = await loadTaskAppendFacts(tx, input, true);
      locked = facts?.state;
    }
  }
  if (!locked || !facts) throw new LifecycleSubjectNotFoundError(`task ${input.taskId}`);

  if (facts.duplicate) throwDuplicate(input.taskId, input.dedupeKey);
  const previousLifecycleEventId =
    input.previousLifecycleEventId === LOCKED_TASK_LIFECYCLE_HEAD
      ? locked.lastLifecycleEventId
      : input.previousLifecycleEventId;
  if (locked.lastLifecycleEventId !== previousLifecycleEventId) {
    throw new LifecyclePredecessorConflictError(
      `task ${input.taskId}`,
      previousLifecycleEventId,
      locked.lastLifecycleEventId,
    );
  }
  if (!facts.predecessorExists) {
    throw new LifecycleCorruptionError(
      `task ${input.taskId}`,
      `missing predecessor ${previousLifecycleEventId}`,
    );
  }
  const dormantOwner = facts.dormant ?? undefined;
  // A dedupe winner committed meanwhile makes the insert below conflict.
  const owners = await input.lockOwners?.(tx);

  let reducerState: TaskLifecycleReducerState;
  if (owners) {
    const terminal = await loadTerminalLifecycleState(tx, locked);
    reducerState = taskReducerStateFromRow(
      locked,
      owners,
      dormantEpisodeFromOwner(dormantOwner),
      terminal.terminalAuthorityAt,
      terminal.terminalOwner,
    );
  } else {
    reducerState = replayTaskLifecycleChain(
      (await taskRows(tx, input.taskId)).map(eventRecord),
      input.taskId,
      locked.lastLifecycleEventId,
    ).state;
  }

  const inserted = await insertLifecycleEvent(tx, {
    kind: "task",
    taskId: input.taskId,
    agentId: null,
    previousLifecycleEventId,
    dedupeKey: input.dedupeKey,
    source: input.source,
    payload: input.payload,
  });
  if (!inserted) throwDuplicate(input.taskId, input.dedupeKey);

  const reduction = reduceTaskLifecycleEvent(reducerState, input.payload, inserted.createdAt, {
    source: input.source,
    eventId: inserted.id,
    ownerSnapshotAuthoritative: true,
  });
  await projectDormantEpisodeOwner(tx, input.taskId, dormantOwner, reduction);

  const projection = taskLifecycleProjectionOf(reduction.state);
  const stored = taskProjectionFromRow(locked);
  const projectionChanged = !taskLifecycleProjectionsEqual(stored, projection);
  const domainMutation = reduction.applied
    ? await input.onApplied?.(tx, inserted, projection, input.owners)
    : undefined;
  const domainTaskViewsChanged = domainMutation?.taskViewsChanged ?? false;

  // Lifecycle facts can outnumber command-level revisions, so the projector
  // leaves lifecycleVersion to the winning command transaction to advance once.
  const updated = await tx
    .update(taskStates)
    .set({
      ...(projectionChanged ? projection : {}),
      lastLifecycleSubjectKind: "task",
      lastLifecycleEventId: inserted.id,
      projectionUpdatedAt: inserted.createdAt,
    })
    .where(eq(taskStates.taskId, input.taskId))
    .returning();
  if (updated.length !== 1 || !updated[0])
    throw new LifecycleSubjectNotFoundError(`task ${input.taskId}`);
  // The full RETURNING row also carries whatever onApplied wrote to this row.
  input.owners?.patch(tx, "taskState", input.taskId, updated[0]);
  if (reduction.applied) {
    if (
      projectionChanged &&
      ((projection.phase === "closed" && stored.phase !== "closed") ||
        (projection.phase === "assess" &&
          projection.assessMode === "dormant" &&
          (stored.phase !== "assess" || stored.assessMode !== "dormant")))
    ) {
      const released = await tx.execute<{
        runtimeId: string;
      }>(sql`SELECT DISTINCT runtime_id AS "runtimeId" FROM (
      SELECT runtime_id FROM agents WHERE task_id=${input.taskId}
      UNION SELECT runtime_id FROM task_effects WHERE task_id=${input.taskId} AND effect_kind IN ('runtime_spawn','runtime_wake') AND state IN ('pending','leased','ambiguous')
      UNION SELECT reserved_runtime_id AS runtime_id FROM validations WHERE requester_task_id=${input.taskId} AND status='running'
    ) released WHERE runtime_id IS NOT NULL`);
      for (const row of released.rows) await requestRuntimeSlotWake(tx, row.runtimeId);
    }
    await armTaskRowDeadlines(
      tx,
      input.taskId,
      ["reviewNotify", "conditionCheck", "taskDataRetention", "conversationRetention"],
      { taskPrefix: input.useTerminalTaskPrefixForHooks ? input.lockedTaskPrefix : undefined },
    );
    await armTaskDueWork(tx, input.taskId, { taskRowArmed: true });
  }
  if (reduction.applied) await markResultCardsForLifecycleFact(tx, input.payload);
  if (projectionChanged || domainMutation?.channelStatusRefreshRequired)
    await requestChannelStatusRefresh(tx, input.taskId);
  const taskViewsChanged = projectionChanged || domainTaskViewsChanged;
  if (reduction.applied && projection.phase === "closed" && stored.phase !== "closed") {
    const { retirePinnedRequests } = await import("@/server/integrations/forge/ci-demand");
    await retirePinnedRequests(
      tx,
      input.taskId,
      input.useTerminalTaskPrefixForHooks ? input.lockedTaskPrefix : undefined,
    );
  }
  if (reduction.applied && input.payload.type === "TaskReopened") {
    const { reopenPinnedCi } = await import("@/server/integrations/forge/ci-demand");
    await reopenPinnedCi(tx, input.taskId);
  }
  return {
    status: "inserted",
    event: inserted,
    applied: reduction.applied,
    projectionChanged,
    domainTaskViewsChanged,
    appliedResult: domainMutation?.value,
    publicationIntent: taskViewsChanged
      ? {
          event: inserted,
          subjectKind: "task",
          taskId: input.taskId,
          agentId: null,
          taskViewsChanged: true,
        }
      : null,
  };
}

/** Fields read by task-wide due-work producers; observation and idle TTL have separate owners. */
const agentDueWorkDependencies = {
  state: true,
  runtimeId: true,
  executionGeneration: true,
  pid: true,
  processUnconfirmedAt: true,
  processUnconfirmedIncarnationId: true,
  turnIncarnationId: true,
  turnEpoch: true,
  runtimeObservedState: false,
  runtimeObservedAt: false,
  runtimeIdleSince: false,
  runtimeObservedSpawnIncarnationId: false,
  runtimeObservedTurnEpoch: false,
  stoppedAt: true,
  lastSpawnAt: true,
  runningMs: true,
  runningSince: true,
} satisfies Record<keyof AgentLifecycleProjection, boolean>;

/** Agent columns that describe services hosted by the agent process. */
const processServiceColumns = ["devServerId", "devServerUrl", "playwrightSessions"] as const;
const clearedProcessServiceValues = {
  devServerId: null,
  devServerUrl: null,
  playwrightSessions: null,
} as const satisfies Record<(typeof processServiceColumns)[number], null>;

/**
 * Whether a fact proves the process incarnation the locked row names is gone,
 * taking its dev server and Playwright sessions with it. The identity match
 * matters because the reducer also accepts a predecessor's death (to release
 * its slot), and that must leave the replacement's services alone. A stop
 * request that leaves the process live and a `working -> idle` report are not
 * loss.
 */
function provesCurrentProcessLoss(
  locked: typeof agents.$inferSelect,
  payload: AgentLifecycleEventPayload,
): boolean {
  if (!("spawnIncarnationId" in payload)) return false;
  const current =
    locked.executionGeneration === payload.executionGeneration &&
    locked.turnIncarnationId === payload.spawnIncarnationId &&
    (locked.runtimeId === payload.runtimeId ||
      (locked.runtimeId === null &&
        payload.executionGeneration === 0 &&
        payload.spawnIncarnationId === null));
  if (!current) return false;
  switch (payload.type) {
    case "AgentLifecycleExited":
    case "AgentLifecycleDisconnected":
    case "AgentLifecycleSpawnFailed":
    case "AgentLifecycleUserReset":
      return true;
    case "AgentLifecycleStateChanged":
    case "AgentLifecycleStopRequested":
      return payload.state === "unknown";
    case "AgentLifecycleReconciled":
      return payload.pid === null;
    default:
      return false;
  }
}

/** Reduce the exact fact once; the optional reduction is the append's already computed result. */
export function isObservationOnlyAgentReduction(
  subject: typeof agents.$inferSelect,
  payload: Extract<AgentLifecycleEventPayload, { type: "AgentLifecycleReconciled" }>,
  reduction?: LifecycleReduction<AgentLifecycleProjection>,
): boolean {
  const stored = agentProjectionFromRow(subject);
  const result =
    reduction ?? reduceAgentLifecycleEvent(stored, payload, new Date(payload.runtimeObservedAt));
  return (
    result.applied &&
    changedAgentProjectionFields(stored, result.state).every((field) =>
      [
        "runtimeObservedState",
        "runtimeObservedAt",
        "runtimeObservedSpawnIncarnationId",
        "runtimeObservedTurnEpoch",
        "runtimeIdleSince",
      ].includes(field),
    )
  );
}

function agentSubjectFailure(
  error: Error,
  prefix: LockedLifecycleTaskPrefix | undefined,
  subject: Pick<typeof agents.$inferSelect, "id" | "taskId">,
  stage: string,
): Error {
  if (prefix?.taskId !== subject.taskId || prefix.taskCycle === undefined) return error;
  return (
    asTaskLocalRuntimeProcessingError(error, {
      taskId: subject.taskId,
      agentId: subject.id,
      taskCycle: prefix.taskCycle,
      stage,
    }) ?? error
  );
}

/** Independent observation facts; callers hold each subject and its exact task/state prefix. */
export async function appendAndProjectAgentLifecycleObservations(
  tx: Tx,
  inputs: readonly {
    lockedTaskPrefix: LockedLifecycleTaskPrefix;
    lockedSubject: typeof agents.$inferSelect;
    dedupeKey: string;
    payload: Extract<AgentLifecycleEventPayload, { type: "AgentLifecycleReconciled" }>;
  }[],
): Promise<void> {
  if (inputs.length === 0) return;
  const ids = new Set<number>();
  for (const input of inputs) {
    const { lockedSubject: subject, lockedTaskPrefix: prefix, payload } = input;
    if (
      prefix.transaction !== tx ||
      prefix.taskId !== subject.taskId ||
      payload.agentId !== subject.id ||
      ids.has(subject.id)
    ) {
      throw new LifecycleCorruptionError("snapshot batch", "invalid or repeated locked subject");
    }
    ids.add(subject.id);
    if (subject.lastLifecycleEventId === null) {
      throw agentSubjectFailure(
        new LifecycleCorruptionError(`agent ${String(subject.id)}`, "missing baseline"),
        prefix,
        subject,
        "snapshot_baseline",
      );
    }
  }
  const evidence = await tx
    .select()
    .from(events)
    .where(
      or(
        inArray(
          events.id,
          inputs.flatMap(({ lockedSubject }) =>
            lockedSubject.lastLifecycleEventId ? [lockedSubject.lastLifecycleEventId] : [],
          ),
        ),
        ...inputs.map(({ lockedSubject, dedupeKey }) =>
          and(eq(events.taskId, lockedSubject.taskId), eq(events.dedupeKey, dedupeKey)),
        ),
      ),
    );
  const byId = new Map(evidence.map((event) => [event.id, event]));
  const dedupes = new Set(evidence.map((event) => `${event.taskId}:${event.dedupeKey}`));
  for (const { lockedSubject: subject, lockedTaskPrefix: prefix, dedupeKey } of inputs) {
    if (dedupes.has(`${subject.taskId}:${dedupeKey}`))
      throw new LifecycleDuplicateError(subject.taskId, dedupeKey);
    const previous = byId.get(subject.lastLifecycleEventId ?? "");
    if (
      previous?.lifecycleSubjectKind !== "agent" ||
      previous.lifecycleTaskId !== subject.taskId ||
      previous.lifecycleAgentId !== subject.id
    ) {
      throw agentSubjectFailure(
        new LifecycleCorruptionError(`agent ${String(subject.id)}`, "missing predecessor"),
        prefix,
        subject,
        "snapshot_predecessor",
      );
    }
  }
  const inserted = await tx
    .insert(events)
    .values(
      inputs.map(({ lockedSubject: subject, dedupeKey, payload }) => ({
        id: taskEventIdSql(subject.taskId),
        taskId: subject.taskId,
        agentId: subject.id,
        eventType: payload.type,
        source: "runtime" as const,
        payload: stripNullBytes(
          agentLifecycleEventPayloadSchema.parse(payload),
        ) as EventPayloadJson,
        dedupeKey,
        lifecycleSubjectKind: "agent" as const,
        lifecycleTaskId: subject.taskId,
        lifecycleAgentId: subject.id,
        previousLifecycleEventId: subject.lastLifecycleEventId,
      })),
    )
    .onConflictDoNothing({ target: [events.taskId, events.dedupeKey] })
    .returning();
  const first = inputs[0];
  if (inserted.length !== inputs.length && first)
    throw new LifecycleDuplicateError(first.lockedSubject.taskId, first.dedupeKey);
  const inputById = new Map(inputs.map((input) => [input.lockedSubject.id, input]));
  const rows = inserted.map((event) => {
    const input = inputById.get(event.agentId ?? -1);
    if (!input) throw new LifecycleCorruptionError("snapshot batch", "unexpected inserted subject");
    const subject = input.lockedSubject;
    const reduction = reduceAgentLifecycleEvent(
      agentProjectionFromRow(subject),
      input.payload,
      event.createdAt,
    );
    if (!isObservationOnlyAgentReduction(subject, input.payload, reduction)) {
      throw agentSubjectFailure(
        new LifecycleCorruptionError(
          `agent ${String(subject.id)}`,
          "batch requires an observation-only reduction",
        ),
        input.lockedTaskPrefix,
        subject,
        "snapshot_observation",
      );
    }
    const idleSince = reduction.state.runtimeIdleSince;
    return {
      id: subject.id,
      process_absent: input.payload.processAbsent === true,
      task_id: subject.taskId,
      previous: subject.lastLifecycleEventId,
      head: event.id,
      at: event.createdAt,
      state: reduction.state.runtimeObservedState,
      observed_at: reduction.state.runtimeObservedAt,
      idle_since: idleSince,
      schedule_idle:
        idleSince !== null && idleSince.getTime() !== subject.runtimeIdleSince?.getTime(),
      incarnation: reduction.state.runtimeObservedSpawnIncarnationId,
      turn: reduction.state.runtimeObservedTurnEpoch,
      terminal:
        subject.pid === null
          ? subject.turnIncarnationId
          : subject.runtimeSpawnTerminalIncarnationId,
    };
  });
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Exact locked prefixes and subjects are supplied by snapshot reconciliation; CAS preserves the chain head.
  const updated = await tx.execute<{
    id: number;
    runtime_id: string | null;
    idle_timeout_seconds: number | null;
  }>(sql`
    UPDATE ${agents} AS a SET
      last_lifecycle_event_id = batch.head, projection_updated_at = batch.at,
      runtime_observed_state = batch.state,
      runtime_observed_at = batch.observed_at,
      runtime_idle_since = batch.idle_since,
      runtime_observed_spawn_incarnation_id = batch.incarnation,
      runtime_observed_turn_epoch = batch.turn,
      runtime_spawn_accepted_incarnation_id = NULL,
      runtime_spawn_accepted_connection_seq = NULL,
      runtime_spawn_terminal_incarnation_id = batch.terminal
    FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS batch(
      id integer, task_id text, previous text, head text, at timestamptz,
      state text, observed_at timestamptz, idle_since timestamptz, schedule_idle boolean,
      incarnation text, turn integer, terminal text)
    WHERE a.id = batch.id AND a.task_id = batch.task_id AND a.last_lifecycle_event_id = batch.previous
    RETURNING a.id, a.runtime_id,
      CASE WHEN batch.schedule_idle THEN ${runtimeIdleTimeoutSecondsSql(sql`a.runtime_id`)}
      END AS idle_timeout_seconds`);
  if (updated.rows.length !== inputs.length)
    throw new LifecycleCorruptionError("snapshot batch", "locked predecessor moved");
  for (const row of rows) {
    const subject = inputById.get(row.id)?.lockedSubject;
    if (!subject) throw new LifecycleCorruptionError("snapshot batch", "updated subject missing");
    if (row.process_absent && subject.runtimeId)
      await requestRuntimeSlotWake(tx, subject.runtimeId);
    OwnerContext.bound(tx)?.patch(tx, "agent", row.id, {
      lastLifecycleEventId: row.head,
      ...clearedSpawnReservationValues,
      runtimeSpawnTerminalIncarnationId: row.terminal,
    });
  }
  const idleSinceByAgent = new Map(rows.map((row) => [row.id, row.idle_since]));
  const earliestByRuntime = new Map<string, Date>();
  for (const { id, runtime_id, idle_timeout_seconds } of updated.rows) {
    const idleSince = idleSinceByAgent.get(id);
    if (!runtime_id || !idleSince || idle_timeout_seconds === null) continue;
    const dueAt = new Date(idleSince.getTime() + idle_timeout_seconds * 1000);
    const prior = earliestByRuntime.get(runtime_id);
    if (!prior || prior > dueAt) earliestByRuntime.set(runtime_id, dueAt);
  }
  for (const runtimeId of [...earliestByRuntime.keys()].sort())
    await requestDispatch(tx, runtimeId, { dueAt: earliestByRuntime.get(runtimeId) });
}

/** Read the host setting in the projection write without taking a late runtime lock. */
function runtimeIdleTimeoutSecondsSql(runtimeId: SQL) {
  return sql<number | null>`(
    SELECT host.agent_idle_timeout_seconds FROM runtimes AS host WHERE host.id = ${runtimeId}
  )`;
}

export async function appendAndProjectAgentLifecycle<TApplied = never>(
  tx: Tx,
  input: AppendAgentLifecycleInput<TApplied>,
): Promise<LifecycleAppendResult<TApplied>> {
  const prefix = input.lockedTaskPrefix;
  if (
    !(prefix?.taskId === input.taskId && prefix.transaction === tx) &&
    !(await lockLifecycleTaskPrefix(tx, input.taskId, input.owners))
  )
    throw new LifecycleSubjectNotFoundError(`task ${input.taskId}`);
  const payload = input.preclassifiedObsoleteReason
    ? agentLifecycleEventPayloadSchema.parse({
        ...input.payload,
        streamObsoleteReason: input.preclassifiedObsoleteReason,
      })
    : input.payload;
  if (payload.agentId !== input.agentId) {
    throw new LifecycleCorruptionError(
      `agent ${String(input.agentId)} in task ${input.taskId}`,
      `payload names agent ${String(payload.agentId)}`,
    );
  }
  const subjectQuery = tx
    .select()
    .from(agents)
    .where(and(eq(agents.taskId, input.taskId), eq(agents.id, input.agentId)));
  const [locked] = input.lockedSubject
    ? [input.lockedSubject]
    : input.subjectAlreadyLocked
      ? await subjectQuery.limit(1)
      : await subjectQuery.for("update").limit(1);
  if (!locked || locked.id !== input.agentId || locked.taskId !== input.taskId) {
    throw new LifecycleSubjectNotFoundError(
      `agent ${String(input.agentId)} in task ${input.taskId}`,
    );
  }

  const guardedInsert = input.lockedSubject !== undefined && input.lockOwners === undefined;
  if (!guardedInsert) await assertNoDuplicate(tx, input.taskId, input.dedupeKey);
  if (locked.lastLifecycleEventId !== input.previousLifecycleEventId) {
    throw new LifecyclePredecessorConflictError(
      `agent ${String(input.agentId)} in task ${input.taskId}`,
      input.previousLifecycleEventId,
      locked.lastLifecycleEventId,
    );
  }
  const subject = { kind: "agent" as const, taskId: input.taskId, agentId: input.agentId };
  if (!guardedInsert) {
    try {
      await assertPredecessor(tx, subject, input.previousLifecycleEventId);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      throw agentSubjectFailure(
        error,
        input.source === "runtime" ? prefix : undefined,
        locked,
        "agent_predecessor",
      );
    }
  }

  await input.lockOwners?.(tx);
  if (!guardedInsert && !input.ownersAlreadyLocked)
    await assertNoDuplicate(tx, input.taskId, input.dedupeKey);

  if (input.previousLifecycleEventId === null && payload.type !== "AgentLifecycleCreated") {
    throw agentSubjectFailure(
      new LifecycleCorruptionError(
        `agent ${String(input.agentId)} in task ${input.taskId}`,
        "baseline is not AgentLifecycleCreated",
      ),
      input.source === "runtime" ? prefix : undefined,
      locked,
      "agent_baseline",
    );
  }
  const inserted = guardedInsert
    ? await insertLockedAgentLifecycleEvent(tx, locked, input, payload).catch((error: Error) => {
        throw agentSubjectFailure(
          error,
          input.source === "runtime" ? prefix : undefined,
          locked,
          "agent_predecessor",
        );
      })
    : await insertLifecycleEvent(tx, {
        kind: "agent",
        taskId: input.taskId,
        agentId: input.agentId,
        previousLifecycleEventId: input.previousLifecycleEventId,
        dedupeKey: input.dedupeKey,
        source: input.source,
        payload,
      });
  if (!inserted) throwDuplicate(input.taskId, input.dedupeKey);

  const baseline = agentLifecycleBaselineState(payload, inserted.createdAt);
  const reduction =
    input.previousLifecycleEventId === null
      ? baseline
        ? { applied: true as const, state: baseline }
        : null
      : reduceAgentLifecycleEvent(agentProjectionFromRow(locked), payload, inserted.createdAt, {
          preclassifiedObsoleteReason: input.preclassifiedObsoleteReason,
        });
  if (!reduction) {
    throw agentSubjectFailure(
      new LifecycleCorruptionError(
        `agent ${String(input.agentId)} in task ${input.taskId}`,
        "invalid baseline reduction",
      ),
      input.source === "runtime" ? prefix : undefined,
      locked,
      "agent_baseline",
    );
  }

  const projectedState = {
    ...reduction.state,
    ...(reduction.applied ? input.projectionOverride : {}),
  };
  const stored = agentProjectionFromRow(locked);
  const changedProjectionFields = changedAgentProjectionFields(stored, projectedState);
  const projectionChanged = changedProjectionFields.length > 0;
  const domainMutation = reduction.applied
    ? await input.onApplied?.(tx, inserted, projectedState, input.owners)
    : undefined;
  const domainTaskViewsChanged = domainMutation?.taskViewsChanged ?? false;
  const clearsProcessServices =
    reduction.applied &&
    provesCurrentProcessLoss(locked, payload) &&
    (locked.devServerId !== null ||
      locked.devServerUrl !== null ||
      locked.playwrightSessions !== null);

  const exactSources =
    domainMutation?.sources === undefined
      ? null
      : [
          ...new Set([
            ...agentColumnSources([
              ...changedProjectionFields,
              ...(clearsProcessServices ? processServiceColumns : []),
            ]),
            ...domainMutation.sources,
          ]),
        ];
  const dueWorkDemand =
    reduction.applied &&
    (payload.type === "AgentLifecycleCreated" ||
      changedProjectionFields.some((field) => agentDueWorkDependencies[field]) ||
      (domainMutation?.sources === undefined
        ? domainTaskViewsChanged
        : domainMutation.sources.length > 0));

  const orderedSignal = signalExecution.getStore()?.orderedSignal;

  const idleClockChanged = changedProjectionFields.includes("runtimeIdleSince");
  const [updated] = await tx
    .update(agents)
    .set({
      ...(projectionChanged ? projectedState : {}),
      ...(agentProcessChanged(stored, projectedState) ? { resourceUsage: null } : {}),
      ...(clearsProcessServices ? clearedProcessServiceValues : {}),
      // Process-evidence revocation also applies to observation-only facts.
      ...(reduction.applied &&
      (payload.type === "AgentLifecycleSpawnRequested" ||
        payload.type === "AgentLifecycleSpawned" ||
        (payload.type === "AgentLifecycleReconciled" && payload.pid !== null))
        ? clearedSpawnReservationValues
        : {}),
      ...(reduction.applied &&
      "spawnIncarnationId" in payload &&
      payload.spawnIncarnationId === locked.turnIncarnationId &&
      (payload.type === "AgentLifecycleExited" ||
        payload.type === "AgentLifecycleSpawnFailed" ||
        payload.type === "AgentLifecycleUserReset" ||
        payload.type === "AgentLifecycleDisconnected" ||
        (payload.type === "AgentLifecycleStopRequested" && payload.state === "unknown") ||
        (payload.type === "AgentLifecycleReconciled" && payload.pid === null))
        ? endedSpawnReservationValues(locked.turnIncarnationId)
        : {}),
      ...(dueWorkDemand ? strandedRepairValues() : {}),
      ...(reduction.applied && orderedSignal && Number(orderedSignal.agentId) === input.agentId
        ? {
            runtimeStreamEpoch: orderedSignal.streamEpoch,
            runtimeStreamSequence: orderedSignal.stateSequence,
          }
        : {}),
      ...(dueWorkDemand
        ? strandedRepairEpisodeValues({ executionGeneration: projectedState.executionGeneration })
        : {}),
      lastLifecycleEventId: inserted.id,
      projectionUpdatedAt: inserted.createdAt,
    })
    .where(and(eq(agents.taskId, input.taskId), eq(agents.id, input.agentId)))
    .returning({
      agent: getColumns(agents),
      idleTimeoutSeconds:
        idleClockChanged && projectedState.runtimeIdleSince && projectedState.runtimeId
          ? runtimeIdleTimeoutSecondsSql(sql`${projectedState.runtimeId}`)
          : sql<null>`NULL`,
    });
  if (!updated) {
    throw new LifecycleSubjectNotFoundError(
      `agent ${String(input.agentId)} in task ${input.taskId}`,
    );
  }

  if (
    reduction.applied &&
    locked.runtimeId &&
    (payload.type === "AgentLifecycleExited" ||
      payload.type === "AgentLifecycleSpawnFailed" ||
      (payload.type === "AgentLifecycleReconciled" && payload.processAbsent === true))
  ) {
    await requestRuntimeSlotWake(tx, locked.runtimeId);
  }

  input.onSubjectUpdated?.(updated.agent);
  input.owners?.patch(tx, "agent", input.agentId, updated.agent);
  if (dueWorkDemand) {
    wakeDueWorkColumns([agents.strandedRepairAt]);
    await armTaskDueWork(tx, input.taskId, { taskRowArmed: input.taskRowArmed === true });
    await armGoalieOwnerIntents(tx, input.taskId);
  }
  if (changedProjectionFields.includes("state") || domainMutation?.channelStatusRefreshRequired)
    await requestChannelStatusRefresh(tx, input.taskId);

  if (projectedState.runtimeId && idleClockChanged) {
    const { runtimeId, runtimeIdleSince } = projectedState;
    if (!runtimeIdleSince) await requestDispatch(tx, runtimeId);
    else if (updated.idleTimeoutSeconds !== null)
      await requestDispatch(tx, runtimeId, {
        dueAt: new Date(runtimeIdleSince.getTime() + updated.idleTimeoutSeconds * 1000),
      });
  }

  // A caller that reports its own sources gets an exact publication: the union
  // with what the projection moved decides both whether to publish and what the
  // frame names. An applied fact that restates the agent's working tuple, such
  // as a same-turn delivery start, lands here with nothing but
  // `runtimeObserved*` in `changedProjectionFields` and no owner column a task
  // view reads, so the union is empty and no frame ships. Callers that report
  // no sources keep the original boolean answer.
  const taskViewsChanged =
    exactSources === null
      ? projectionChanged || domainTaskViewsChanged || clearsProcessServices
      : exactSources.length > 0;
  return {
    status: "inserted",
    event: inserted,
    applied: reduction.applied,
    projectionChanged,
    domainTaskViewsChanged,
    appliedResult: domainMutation?.value,
    publicationIntent: taskViewsChanged
      ? {
          event: inserted,
          subjectKind: "agent",
          taskId: input.taskId,
          agentId: input.agentId,
          taskViewsChanged: true,
          ...(exactSources === null ? {} : { sources: exactSources }),
        }
      : null,
  };
}

/**
 * Append the `AgentLifecycleCreated` baseline every agent chain has to start with.
 *
 * A creation path that inserts an `agents` row directly must call this in the SAME
 * transaction as the insert. Without it the row is valid SQL but unusable: the
 * baseline check above refuses every later payload on an empty chain, and the
 * runtime socket handler treats that refusal as fatal to the whole connection —
 * so one baseline-less row disconnects its runtime on every reconnect, taking
 * every other agent on that runtime down with it.
 *
 * `first-start.ts` mints its baseline inline rather than calling this, because it
 * already holds the agent row locked and chains `SpawnRequested` onto the id it
 * gets back.
 */
export async function appendAgentCreatedBaseline(
  tx: Tx,
  input: { taskId: string; agentId: number; executionGeneration: number; source: EventSource },
): Promise<void> {
  await appendAndProjectAgentLifecycle(tx, {
    taskId: input.taskId,
    agentId: input.agentId,
    dedupeKey: `agent-created:${String(input.agentId)}`,
    previousLifecycleEventId: null,
    source: input.source,
    payload: {
      type: "AgentLifecycleCreated",
      agentId: input.agentId,
      executionGeneration: input.executionGeneration,
    },
  });
}

export async function verifyTaskLifecycleProjection(tx: Tx, taskId: string): Promise<void> {
  const [stored] = await tx
    .select()
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId))
    .for("update")
    .limit(1);
  if (!stored) throw new LifecycleSubjectNotFoundError(`task ${taskId}`);
  if (!stored.lastLifecycleEventId) {
    throw new LifecycleCorruptionError(`task ${taskId}`, "projection cursor is null");
  }
  const replay = replayTaskLifecycleChain(
    (await taskRows(tx, taskId)).map(eventRecord),
    taskId,
    stored.lastLifecycleEventId,
  );
  const expected = taskLifecycleProjectionOf(replay.state);
  const actual = taskProjectionFromRow(stored);
  if (!taskLifecycleProjectionsEqual(actual, expected)) {
    throw new LifecycleProjectionMismatchError(
      `task ${taskId}`,
      taskProjectionDetail(actual, expected),
    );
  }
  const owner = dormantEpisodeFromOwner(await loadDormantEpisodeOwner(tx, taskId));
  if (!isDeepStrictEqual(owner, replay.state.dormantEpisode)) {
    throw new LifecycleProjectionMismatchError(`task ${taskId}`, "dormant episode owner");
  }
}

export async function verifyAgentLifecycleProjection(
  tx: Tx,
  taskId: string,
  agentId: number,
): Promise<void> {
  const [stored] = await tx
    .select()
    .from(agents)
    .where(and(eq(agents.taskId, taskId), eq(agents.id, agentId)))
    .for("update")
    .limit(1);
  if (!stored) {
    throw new LifecycleSubjectNotFoundError(`agent ${String(agentId)} in task ${taskId}`);
  }
  if (!stored.lastLifecycleEventId) {
    throw new LifecycleCorruptionError(
      `agent ${String(agentId)} in task ${taskId}`,
      "projection cursor is null",
    );
  }
  const replay = replayAgentLifecycleChain(
    (await agentRows(tx, taskId, agentId)).map(eventRecord),
    taskId,
    agentId,
    stored.lastLifecycleEventId,
  );
  const actual = agentProjectionFromRow(stored);
  if (!agentLifecycleProjectionsEqual(actual, replay.state)) {
    throw new LifecycleProjectionMismatchError(
      `agent ${String(agentId)} in task ${taskId}`,
      agentProjectionDetail(actual, replay.state),
    );
  }
}

export async function rebuildTaskLifecycleProjection(
  tx: Tx,
  taskId: string,
): Promise<TaskLifecycleProjection> {
  const stored = (await lockLifecycleTaskPrefixState(tx, taskId))?.state;
  if (!stored) throw new LifecycleSubjectNotFoundError(`task ${taskId}`);
  const replay = replayTaskLifecycleChain(
    (await taskRows(tx, taskId)).map(eventRecord),
    taskId,
    stored.lastLifecycleEventId,
  );
  const projection = taskLifecycleProjectionOf(replay.state);
  await tx
    .update(taskStates)
    .set({
      ...projection,
      lastLifecycleSubjectKind: "task",
      lastLifecycleEventId: replay.head.id,
      projectionUpdatedAt: dbNow(),
    })
    .where(eq(taskStates.taskId, taskId));
  if (replay.state.dormantEpisode === null) {
    await tx.delete(taskDormantEpisodeOwners).where(eq(taskDormantEpisodeOwners.taskId, taskId));
  } else {
    await tx
      .insert(taskDormantEpisodeOwners)
      .values({
        taskId,
        dormantEventId: replay.state.dormantEpisode.eventId,
        returnPhase: replay.state.dormantEpisode.phase,
      })
      .onConflictDoUpdate({
        target: taskDormantEpisodeOwners.taskId,
        set: {
          dormantEventId: replay.state.dormantEpisode.eventId,
          returnPhase: replay.state.dormantEpisode.phase,
          createdAt: dbNow(),
        },
      });
  }
  await armTaskRowDeadlines(tx, taskId, ["taskDataRetention", "conversationRetention"]);
  await requestChannelStatusRefresh(tx, taskId);
  return projection;
}

export async function rebuildAgentLifecycleProjection(
  tx: Tx,
  taskId: string,
  agentId: number,
): Promise<AgentLifecycleProjection> {
  if (!(await lockLifecycleTaskPrefix(tx, taskId)))
    throw new LifecycleSubjectNotFoundError(`task ${taskId}`);
  const [stored] = await tx
    .select()
    .from(agents)
    .where(and(eq(agents.taskId, taskId), eq(agents.id, agentId)))
    .for("update")
    .limit(1);
  if (!stored) {
    throw new LifecycleSubjectNotFoundError(`agent ${String(agentId)} in task ${taskId}`);
  }
  const replay = replayAgentLifecycleChain(
    (await agentRows(tx, taskId, agentId)).map(eventRecord),
    taskId,
    agentId,
    stored.lastLifecycleEventId ?? undefined,
  );
  await tx
    .update(agents)
    .set({
      ...replay.state,
      ...(agentProcessChanged(stored, replay.state) ? { resourceUsage: null } : {}),
      lastLifecycleEventId: replay.head.id,
      projectionUpdatedAt: dbNow(),
    })
    .where(and(eq(agents.taskId, taskId), eq(agents.id, agentId)));
  if (stored.state !== replay.state.state) await requestChannelStatusRefresh(tx, taskId);
  return replay.state;
}

export interface AgentStopBatchInput {
  taskId: string;
  agentId: number;
  previousLifecycleEventId: string | null;
  dedupeKey: string;
  payload: Extract<AgentLifecycleEventPayload, { type: "AgentLifecycleStopRequested" }>;
  lockedTaskPrefix: LockedLifecycleTaskPrefix;
  stopReason: "task_paused" | "retired";
}

function agentProcessChanged(
  before: Pick<AgentLifecycleProjection, "pid" | "executionGeneration" | "turnIncarnationId">,
  after: Pick<AgentLifecycleProjection, "pid" | "executionGeneration" | "turnIncarnationId">,
): boolean {
  return (
    before.pid !== after.pid ||
    before.executionGeneration !== after.executionGeneration ||
    before.turnIncarnationId !== after.turnIncarnationId
  );
}

/** Narrow canonical stop batch. All exact agents were acquired after their task prefixes. */
export async function appendAndProjectAgentStopBatch(
  tx: Tx,
  owners: OwnerContext,
  inputs: readonly AgentStopBatchInput[],
): Promise<LifecycleAppendResult<never>[]> {
  if (!inputs.length) return [];
  const ids = new Set<number>();
  for (const input of inputs) {
    if (ids.has(input.agentId)) throw new Error("Duplicate stop batch agent");
    ids.add(input.agentId);
    if (
      input.lockedTaskPrefix.transaction !== tx ||
      input.lockedTaskPrefix.taskId !== input.taskId ||
      !owners.held(tx, "task", input.taskId, { lock: "no_key_update", fields: ["id"] }) ||
      !owners.held(tx, "taskState", input.taskId, { lock: "update", fields: ["taskId"] }) ||
      !owners.held(tx, "agent", input.agentId, { lock: "update", fields: ["id", "taskId"] })
    )
      throw new Error("Stop batch requires acquired exact owners");
    const parsed = agentLifecycleEventPayloadSchema.parse(input.payload);
    if (parsed.type !== "AgentLifecycleStopRequested" || parsed.agentId !== input.agentId)
      throw new Error("Invalid stop batch payload");
  }
  // Refresh after other canonical writers in this transaction (including fork cancellation).
  const locked = await tx
    .select()
    .from(agents)
    .where(inArray(agents.id, [...ids]));
  const rows = inputs.map((input) => {
    const subject = locked.find((row) => row.id === input.agentId && row.taskId === input.taskId);
    if (!subject) throw new LifecycleSubjectNotFoundError(`agent ${input.agentId}`);
    if (subject.lastLifecycleEventId !== input.previousLifecycleEventId)
      throw new LifecyclePredecessorConflictError(
        `agent ${input.agentId}`,
        input.previousLifecycleEventId,
        subject.lastLifecycleEventId,
      );
    if (input.previousLifecycleEventId === null)
      throw new LifecycleCorruptionError(
        `agent ${input.agentId}`,
        "stop requires lifecycle baseline",
      );
    return { input, subject };
  });
  const eventColumns = sql.join(
    Object.entries(getColumns(events)).map(
      ([key, col]) => sql`${sql.identifier(col.name)} AS ${sql.identifier(key)}`,
    ),
    sql`, `,
  );
  const values = rows.map(
    ({
      input,
    }) => sql`(${taskEventIdSql(input.taskId)}, ${input.taskId}::text, ${input.agentId}::integer,
    ${input.dedupeKey}::text, ${input.previousLifecycleEventId}::text, ${JSON.stringify(stripNullBytes(input.payload))}::jsonb)`,
  );
  const inserted = await tx.execute<EventRow>(sql`
    INSERT INTO ${events} (id,task_id,agent_id,event_type,source,payload,dedupe_key,
      lifecycle_subject_kind,lifecycle_task_id,lifecycle_agent_id,previous_lifecycle_event_id)
    SELECT v.id,v.task_id,v.agent_id,'AgentLifecycleStopRequested','user',v.payload,v.dedupe,
      'agent',v.task_id,v.agent_id,v.previous
    FROM (VALUES ${sql.join(values, sql`, `)}) v(id,task_id,agent_id,dedupe,previous,payload)
    JOIN ${agents} a ON a.id=v.agent_id AND a.task_id=v.task_id AND a.last_lifecycle_event_id=v.previous
    JOIN ${events} predecessor ON predecessor.id=v.previous AND predecessor.lifecycle_subject_kind='agent'
      AND predecessor.lifecycle_task_id=v.task_id AND predecessor.lifecycle_agent_id=v.agent_id
    ON CONFLICT (task_id,dedupe_key) DO NOTHING RETURNING ${eventColumns}`);
  // A duplicate/corrupt member invalidates the complete command, including successful insert members.
  if (inserted.rows.length !== rows.length) {
    for (const { input } of rows) {
      const recorded = inserted.rows.some(
        (row) => row.dedupeKey === input.dedupeKey && row.taskId === input.taskId,
      );
      if (!recorded) {
        await assertNoDuplicate(tx, input.taskId, input.dedupeKey);
        await assertPredecessor(
          tx,
          { kind: "agent", taskId: input.taskId, agentId: input.agentId },
          input.previousLifecycleEventId,
        );
      }
    }
    throw new LifecycleCorruptionError("stop batch", "incomplete event insertion");
  }
  for (const event of inserted.rows) {
    for (const [key, column] of Object.entries(getColumns(events))) {
      const value = event[key as keyof EventRow];
      if (value !== null && !(value instanceof Date))
        Object.assign(event, {
          [key]:
            column.dataType === "object date" && typeof value === "string"
              ? new Date(value)
              : (column.mapFromDriverValue(value) as EventRow[keyof EventRow]),
        });
    }
  }
  const prepared = rows.map(({ input, subject }) => {
    const event = inserted.rows.find(
      (event) => event.taskId === input.taskId && event.dedupeKey === input.dedupeKey,
    );
    if (!event) throw new LifecycleCorruptionError("stop batch", "event result missing");
    const stored = agentProjectionFromRow(subject);
    const reduction = reduceAgentLifecycleEvent(stored, input.payload, event.createdAt);
    const fields = changedAgentProjectionFields(stored, reduction.state);
    const due = reduction.applied && fields.some((field) => agentDueWorkDependencies[field]);
    const changes = {
      ...reduction.state,
      ...(agentProcessChanged(stored, reduction.state) ? { resourceUsage: null } : {}),
      ...(reduction.applied
        ? { intentionalStopAt: event.createdAt, stopReason: input.stopReason }
        : {}),
      ...(reduction.applied &&
      input.payload.spawnIncarnationId === subject.turnIncarnationId &&
      input.payload.state === "unknown"
        ? endedSpawnReservationValues(subject.turnIncarnationId)
        : {}),
      lastLifecycleEventId: event.id,
      projectionUpdatedAt: event.createdAt,
    };
    return { input, subject, event, reduction, fields, due, changes };
  });
  const columns = getColumns(agents);
  const keys = [
    ...new Set(prepared.flatMap((row) => Object.keys(row.changes))),
  ] as (keyof typeof agents.$inferSelect)[];
  const records = prepared.map(({ subject, changes }) =>
    Object.fromEntries(
      ["id", "taskId", ...keys].map((key) => {
        const k = key as keyof typeof agents.$inferSelect;
        return [columns[k].name, k in changes ? changes[k as keyof typeof changes] : subject[k]];
      }),
    ),
  );
  const dueIds = prepared.filter((row) => row.due).map((row) => row.input.agentId);
  const dueValues = {
    ...strandedRepairValues(),
    ...strandedRepairEpisodeValues({ executionGeneration: sql`batch.execution_generation` }),
  };
  const updates = Object.fromEntries(
    keys.map((key) => [key, sql`batch.${sql.identifier(columns[key].name)}`]),
  );
  if (dueIds.length)
    for (const [key, value] of Object.entries(dueValues)) {
      const column = columns[key as keyof typeof columns];
      updates[key] = sql`CASE WHEN ${inArray(agents.id, dueIds)} THEN ${value} ELSE ${column} END`;
    }
  const updated = await tx
    .update(agents)
    .set(updates)
    .from(sql`jsonb_populate_recordset(NULL::agents, ${JSON.stringify(records)}::jsonb) AS batch`)
    .where(and(eq(agents.id, sql`batch.id`), eq(agents.taskId, sql`batch.task_id`)))
    .returning(getColumns(agents));
  if (updated.length !== rows.length)
    throw new LifecycleCorruptionError("stop batch", "incomplete projection update");
  if (dueIds.length) wakeDueWorkColumns([agents.strandedRepairAt]);
  for (const row of updated) owners.patch(tx, "agent", row.id, row);
  for (const row of prepared) {
    if (row.due) {
      await armTaskDueWork(tx, row.input.taskId);
      await armGoalieOwnerIntents(tx, row.input.taskId);
    }
    if (row.fields.includes("state")) await requestChannelStatusRefresh(tx, row.input.taskId);
  }
  return prepared.map(({ event, input, reduction, fields }) => ({
    status: "inserted",
    event,
    applied: reduction.applied,
    projectionChanged: fields.length > 0,
    domainTaskViewsChanged: reduction.applied,
    appliedResult: undefined,
    publicationIntent:
      reduction.applied || fields.length
        ? {
            event,
            subjectKind: "agent",
            taskId: input.taskId,
            agentId: input.agentId,
            taskViewsChanged: true,
            sources: [...new Set([...agentColumnSources(fields), "agents" as const])],
          }
        : null,
  }));
}
