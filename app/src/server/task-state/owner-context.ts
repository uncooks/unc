import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { parentFirstTaskOrder } from "./task-batch-locks";
import { markTaskOwnerAcquisition } from "./entry-lock-order";
/**
 * Owner context: read once, pass down.
 *
 * A flow that locks task / task_states / agent / runtime owner rows opens one
 * context per transaction attempt and passes it to the writers it calls. Only
 * this module's lock, read and insert functions create entries: each runs its own
 * statement and stores the returned narrow row with that statement's exact lock
 * mode and the exact transaction handle. Callers never assert authority.
 *
 * `held` exposes only the requested fields, and only when the held mode covers
 * the requested lock and none of those fields is stale. Writers `patch` fields
 * from their own RETURNING or `invalidate` what they changed. A savepoint exit
 * (commit or rollback) makes every cached field of the parent stale, revokes
 * contexts opened on the savepoint handle, and the next read re-queries.
 *
 * Per-commit registrations (covering events, channel status, card demand) live
 * in the dispatch collection, whose savepoint snapshots discard them on
 * rollback; the context holds row snapshots only.
 */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, eq, getColumns, inArray, sql } from "drizzle-orm";
import {
  agents,
  runtimes,
  taskStates,
  tasks,
  workflows,
  projects,
  events,
  taskDormantEpisodeOwners,
} from "@/server/db/schema";
import {
  collectPrecommitPreparation,
  hasDispatchCollection,
  hasPrecommitPreparation,
} from "@/server/scheduler/dispatch-collection";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { Tx } from "./tx";

export type OwnerLockMode = "none" | "share" | "no_key_update" | "update";
const MODE_RANK: Record<OwnerLockMode, number> = {
  none: 0,
  share: 1,
  no_key_update: 2,
  update: 3,
};

export class OwnerContextMisuseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OwnerContextMisuseError";
  }
}

export const TASK_PARENT_IDENTITY_COLUMNS = {
  id: tasks.id,
  projectId: tasks.projectId,
  goalTaskId: tasks.goalTaskId,
  parentTaskId: tasks.parentTaskId,
};
export type TaskParentIdentity = Pick<
  typeof tasks.$inferSelect,
  keyof typeof TASK_PARENT_IDENTITY_COLUMNS
>;

export const TASK_OWNER_COLUMNS = {
  id: tasks.id,
  projectId: tasks.projectId,
  createdBy: tasks.createdBy,
  kind: tasks.kind,
  workflowId: tasks.workflowId,
  errorArchivedAt: tasks.errorArchivedAt,
  dormantReleasedAt: tasks.dormantReleasedAt,
  ciGreenNotifiedAt: tasks.ciGreenNotifiedAt,
  automaticResultChannelKey: tasks.automaticResultChannelKey,
  inboxDeliveryId: tasks.inboxDeliveryId,
  initialAssignmentHandedOffAt: tasks.initialAssignmentHandedOffAt,
  cardChangeSeq: tasks.cardChangeSeq,
  goalTaskId: tasks.goalTaskId,
  parentTaskId: tasks.parentTaskId,
};
export const AGENT_OWNER_COLUMNS = {
  id: agents.id,
  taskId: agents.taskId,
  roleId: agents.roleId,
  wireName: agents.wireName,
  state: agents.state,
  errorType: agents.errorType,
  lastErrorKind: agents.lastErrorKind,
  stopReason: agents.stopReason,
  intentionalStopAt: agents.intentionalStopAt,
  runtimeId: agents.runtimeId,
  executionGeneration: agents.executionGeneration,
  turnIncarnationId: agents.turnIncarnationId,
  lastLifecycleEventId: agents.lastLifecycleEventId,
  systemInputCount: agents.systemInputCount,
  pid: agents.pid,
  turnEpoch: agents.turnEpoch,
  shutdownRequestedAt: agents.shutdownRequestedAt,
  dreamingRequestedAt: agents.dreamingRequestedAt,
  validatorRecycleToken: agents.validatorRecycleToken,
  validatorRecycleStopConfirmedAt: agents.validatorRecycleStopConfirmedAt,
  retryNotBefore: agents.retryNotBefore,
  retryReason: agents.retryReason,
  goalAcceptanceFreezeToken: agents.goalAcceptanceFreezeToken,
  runtimeSpawnAcceptedIncarnationId: agents.runtimeSpawnAcceptedIncarnationId,
  runtimeSpawnAcceptedConnectionSeq: agents.runtimeSpawnAcceptedConnectionSeq,
  runtimeSpawnTerminalIncarnationId: agents.runtimeSpawnTerminalIncarnationId,
};
export const RUNTIME_OWNER_COLUMNS = {
  id: runtimes.id,
  accountId: runtimes.accountId,
  assigneeUserId: runtimes.assigneeUserId,
  status: runtimes.status,
  activeConnectionId: runtimes.activeConnectionId,
  activeConnectionSeq: runtimes.activeConnectionSeq,
};

export type TaskOwner = Pick<typeof tasks.$inferSelect, keyof typeof TASK_OWNER_COLUMNS>;
export type TaskStateOwner = typeof taskStates.$inferSelect;
export type AgentOwner = Pick<typeof agents.$inferSelect, keyof typeof AGENT_OWNER_COLUMNS>;
export type RuntimeOwner = Pick<typeof runtimes.$inferSelect, keyof typeof RUNTIME_OWNER_COLUMNS>;
/** Unlocked facts read in one fresh statement after the task lock was granted. */
export interface TaskOwnerFacts {
  taskId: string;
  userId: string;
  memberExists: boolean;
  coordinatorId: number | null;
  repairPending: boolean;
  attachmentClaimed: boolean;
  attachmentHostChanged: boolean;
}
/**
 * A cached owner field. The cache stores heterogeneous rows; `held` and
 * `patch` re-type them by kind.
 */
// eslint-disable-next-line @typescript-eslint/no-restricted-types -- see above.
type OwnerValue = unknown;
/** Derived values a flow computes once from owner rows; same staleness rules. */
export interface OwnerMemo {
  key: string;
  value: OwnerValue;
}

interface OwnerKinds {
  task: TaskOwner;
  taskState: TaskStateOwner;
  agent: AgentOwner;
  runtime: RuntimeOwner;
  taskFacts: TaskOwnerFacts;
  memo: OwnerMemo;
}
export type OwnerKind = keyof OwnerKinds;

interface Entry {
  mode: OwnerLockMode;
  row: Record<string, OwnerValue>;
  stale: Set<string>;
}

const wholeTaskFields = Object.keys(getColumns(tasks));
const contextsByHandle = new WeakMap<object, OwnerContext>();
/** Module-private method keys: only this module can create entries or drive savepoints. */
const recordEntry = Symbol("owner-context.record");
const enterSavepoint = Symbol("owner-context.enter-savepoint");
const exitSavepoint = Symbol("owner-context.exit-savepoint");
const revokeContext = Symbol("owner-context.revoke");
const wrappedHandles = new WeakSet<object>();

export class OwnerContext {
  private readonly entries = new Map<string, Entry>();
  private openSavepoints = 0;
  private revoked = false;

  private constructor(readonly tx: Tx) {}

  /**
   * Open (or return) the context bound to this exact transaction handle.
   * Call inside the transaction callback so each attempt gets a fresh one.
   */
  static open(tx: Tx): OwnerContext {
    const existing = contextsByHandle.get(tx);
    if (existing && !existing.revoked) return existing;
    if (!hasDispatchCollection(tx))
      throw new OwnerContextMisuseError("owner context requires a collecting transaction");
    const context = new OwnerContext(tx);
    contextsByHandle.set(tx, context);
    installSavepointHook(tx);
    return context;
  }

  /** The live context bound to this handle, if any. */
  static bound(tx: AppDbOrTx): OwnerContext | undefined {
    const context = contextsByHandle.get(tx);
    return context?.live() ? context : undefined;
  }

  private live(): boolean {
    return !this.revoked && hasDispatchCollection(this.tx);
  }

  private assertUsable(tx: AppDbOrTx): void {
    if (tx !== this.tx)
      throw new OwnerContextMisuseError("owner context used with another transaction handle");
    if (!this.live()) throw new OwnerContextMisuseError("owner context used after its transaction");
    if (this.openSavepoints > 0)
      throw new OwnerContextMisuseError("owner context used while a savepoint is open");
  }

  /** Savepoint exit: every cached field is stale; the next read re-queries. */
  private staleAll(): void {
    for (const entry of this.entries.values())
      for (const field of Object.keys(entry.row)) entry.stale.add(field);
  }

  [revokeContext](): void {
    this.revoked = true;
    this.entries.clear();
  }

  [recordEntry](
    tx: AppDbOrTx,
    kind: OwnerKind,
    key: string,
    row: Record<string, OwnerValue>,
    mode: OwnerLockMode,
  ): void {
    this.assertUsable(tx);
    const id = `${kind}:${key}`;
    const previous = this.entries.get(id);
    const held = previous && MODE_RANK[previous.mode] > MODE_RANK[mode] ? previous.mode : mode;
    this.entries.set(id, { mode: held, row: { ...row }, stale: new Set() });
  }

  /**
   * The requested fields of a held owner row, or null when the row is not held
   * at `lock`, or any requested field is stale. Omitted fields are not exposed.
   */
  held<K extends OwnerKind, F extends keyof OwnerKinds[K]>(
    tx: AppDbOrTx,
    kind: K,
    key: string | number,
    options: { lock: OwnerLockMode; fields: readonly F[] },
  ): Readonly<Pick<OwnerKinds[K], F>> | null {
    return this.pickHeld(
      tx,
      kind,
      key,
      options.lock,
      options.fields as readonly string[],
    ) as Readonly<Pick<OwnerKinds[K], F>> | null;
  }

  /** Requires every column from the exact task owner lock, not a narrow projection. */
  heldTaskRow(tx: Tx, taskId: string, lock: "share" | "no_key_update") {
    return this.pickHeld(tx, "task", taskId, lock, wholeTaskFields) as Readonly<
      typeof tasks.$inferSelect
    > | null;
  }

  private pickHeld(
    tx: AppDbOrTx,
    kind: OwnerKind,
    key: string | number,
    lock: OwnerLockMode,
    fields: readonly string[],
  ): Readonly<Record<string, OwnerValue>> | null {
    this.assertUsable(tx);
    const entry = this.entries.get(`${kind}:${key}`);
    if (!entry || MODE_RANK[entry.mode] < MODE_RANK[lock]) return null;
    const picked: Record<string, OwnerValue> = {};
    for (const field of fields) {
      if (entry.stale.has(field) || !(field in entry.row)) return null;
      picked[field] = entry.row[field];
    }
    return Object.freeze(picked);
  }

  /** Update fields of an existing entry from the writer's own RETURNING. */
  patch<K extends OwnerKind>(
    tx: AppDbOrTx,
    kind: K,
    key: string | number,
    values: Partial<OwnerKinds[K]>,
  ): void {
    this.assertUsable(tx);
    const entry = this.entries.get(`${kind}:${key}`);
    if (!entry) return;
    for (const [field, value] of Object.entries(values)) {
      if (!(field in entry.row)) continue;
      entry.row[field] = value;
      entry.stale.delete(field);
    }
  }

  /** Mark fields stale after a mutation the writer does not return. */
  invalidate<K extends OwnerKind>(
    tx: AppDbOrTx,
    kind: K,
    key: string | number,
    fields: readonly (keyof OwnerKinds[K])[] | "all",
  ): void {
    this.assertUsable(tx);
    const entry = this.entries.get(`${kind}:${key}`);
    if (!entry) return;
    for (const field of fields === "all" ? Object.keys(entry.row) : (fields as readonly string[]))
      entry.stale.add(field);
  }

  /** Invalidate every entry of a kind, or all entries. */
  invalidateKind(tx: AppDbOrTx, kind?: OwnerKind): void {
    this.assertUsable(tx);
    for (const [id, entry] of this.entries) {
      if (kind && !id.startsWith(`${kind}:`)) continue;
      for (const field of Object.keys(entry.row)) entry.stale.add(field);
    }
  }

  [enterSavepoint](): void {
    this.openSavepoints += 1;
  }

  [exitSavepoint](): void {
    this.openSavepoints = Math.max(0, this.openSavepoints - 1);
    this.staleAll();
  }
}

function record(
  owners: OwnerContext | undefined,
  tx: AppDbOrTx,
  kind: OwnerKind,
  key: string | number,
  row: Record<string, OwnerValue>,
  mode: OwnerLockMode,
): void {
  owners?.[recordEntry](tx, kind, String(key), row, mode);
}

function installSavepointHook(tx: Tx): void {
  if (wrappedHandles.has(tx)) return;
  wrappedHandles.add(tx);
  const inner = tx.transaction.bind(tx) as (
    callback: (child: Tx) => Promise<OwnerValue>,
    config?: OwnerValue,
  ) => Promise<OwnerValue>;
  const wrapped = (callback: (child: Tx) => Promise<OwnerValue>, config?: OwnerValue) => {
    let child: object | undefined;
    contextsByHandle.get(tx)?.[enterSavepoint]();
    return inner(async (savepoint: Tx) => {
      child = savepoint;
      return callback(savepoint);
    }, config).finally(() => {
      if (child) contextsByHandle.get(child)?.[revokeContext]();
      contextsByHandle.get(tx)?.[exitSavepoint]();
    });
  };
  Reflect.set(tx, "transaction", wrapped);
}

const SQL_LOCK = { share: "share", no_key_update: "no key update", update: "update" } as const;

/** Task owner row under FOR SHARE or FOR NO KEY UPDATE (tasks never take FOR UPDATE here). */
export async function lockTaskOwner(
  tx: Tx,
  owners: OwnerContext | undefined,
  taskId: string,
  mode: "share" | "no_key_update",
): Promise<TaskOwner | null> {
  markTaskOwnerAcquisition(tx, taskId);
  const [row] = await tx
    .select(TASK_OWNER_COLUMNS)
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .for(SQL_LOCK[mode])
    .limit(1);
  if (row) record(owners, tx, "task", taskId, row, mode);
  return row ?? null;
}

/** Joined policy admission locks and records both exact owner rows in one statement. */
export async function lockTaskPolicyOwners(
  tx: Tx,
  owners: OwnerContext,
  taskId: string,
  projectId: string,
) {
  markTaskOwnerAcquisition(tx, taskId);
  const [row] = await tx
    .select({ task: tasks, state: taskStates })
    .from(tasks)
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId)))
    .for("no key update")
    .limit(1);
  if (!row) return null;
  record(owners, tx, "task", taskId, row.task, "no_key_update");
  record(owners, tx, "taskState", taskId, row.state, "no_key_update");
  return row;
}

/**
 * The whole task row under the task lock, for flows that need more than the
 * owner columns. Records it like `lockTaskOwner`.
 */
export async function lockTaskOwnerRow(
  tx: Tx,
  owners: OwnerContext | undefined,
  taskId: string,
  mode: "share" | "no_key_update",
  projectId?: string,
): Promise<typeof tasks.$inferSelect | null> {
  markTaskOwnerAcquisition(tx, taskId);
  const [row] = await tx
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.id, taskId),
        projectId === undefined ? undefined : eq(tasks.projectId, projectId),
      ),
    )
    .for(SQL_LOCK[mode])
    .limit(1);
  if (row) record(owners, tx, "task", taskId, row, mode);
  return row ?? null;
}

export async function lockTaskStateOwner(
  tx: Tx,
  owners: OwnerContext | undefined,
  taskId: string,
  mode: "share" | "update",
): Promise<TaskStateOwner | null> {
  const [row] = await tx
    .select()
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId))
    .for(SQL_LOCK[mode])
    .limit(1);
  if (row) record(owners, tx, "taskState", taskId, row, mode);
  return row ?? null;
}

interface TaskAppendOwnerFacts {
  child: TaskParentIdentity;
  state: TaskStateOwner;
  recorded: typeof events.$inferSelect | null;
  now: Date;
  allocatedAgentId: number | null;
  duplicate: boolean;
  predecessorExists: boolean;
  dormant: typeof taskDormantEpisodeOwners.$inferSelect | null;
}

/** One-use preparation of a task append under the exact task/state prefix. */
export interface TaskAppendOwner {
  readonly state: TaskStateOwner;
  readonly workflow: typeof workflows.$inferSelect | null;
  readonly accountId: string;
}
const appendOwners = new WeakMap<
  TaskAppendOwner,
  { tx: Tx; taskId: string; dedupeKey: string; facts: TaskAppendOwnerFacts }
>();

/** Lock task-state and read collision, predecessor and dormant-owner predicates together. */
export async function lockTaskAppendOwner(
  tx: Tx,
  owners: OwnerContext,
  taskId: string,
  dedupeKey: string,
  options: { allocateAgentId?: boolean } = {},
): Promise<TaskAppendOwner | null> {
  if (!owners.held(tx, "task", taskId, { lock: "no_key_update", fields: ["id"] }))
    throw new OwnerContextMisuseError("task append preparation requires the task lock");
  const [facts] = await tx
    .select({
      state: taskStates,
      recorded: events,
      now: sql`now()`.mapWith(taskStates.phaseChangedAt),
      allocatedAgentId: options.allocateAgentId
        ? sql<number | null>`CASE WHEN task_states.phase = 'setup' AND events.id IS NULL
            THEN nextval(pg_get_serial_sequence('agents', 'id'))::integer ELSE NULL END`
        : sql<null>`NULL`,
      duplicate: sql<boolean>`events.id IS NOT NULL`,
      predecessorExists: sql<boolean>`(${taskStates.lastLifecycleEventId} IS NULL OR EXISTS (SELECT 1 FROM ${events}
      WHERE ${events.id} = ${taskStates.lastLifecycleEventId} AND ${events.lifecycleSubjectKind} = 'task' AND ${events.lifecycleTaskId} = ${taskId}))`,
      dormant: taskDormantEpisodeOwners,
      workflow: workflows,
      accountId: projects.accountId,
      child: TASK_PARENT_IDENTITY_COLUMNS,
    })
    .from(taskStates)
    .innerJoin(tasks, eq(tasks.id, taskStates.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .leftJoin(workflows, eq(workflows.id, tasks.workflowId))
    .leftJoin(events, and(eq(events.taskId, taskStates.taskId), eq(events.dedupeKey, dedupeKey)))
    .leftJoin(taskDormantEpisodeOwners, eq(taskDormantEpisodeOwners.taskId, taskStates.taskId))
    .where(eq(taskStates.taskId, taskId))
    .for("update", { of: taskStates })
    .limit(1);
  if (!facts) return null;
  record(owners, tx, "taskState", taskId, facts.state, "update");
  const token = {
    state: structuredClone(facts.state),
    workflow: facts.workflow,
    accountId: facts.accountId,
  };
  appendOwners.set(token, { tx, taskId, dedupeKey, facts });
  return token;
}

function liveTaskAppendFacts(
  tx: Tx,
  owners: OwnerContext,
  taskId: string,
  dedupeKey: string,
  token: TaskAppendOwner | undefined,
): TaskAppendOwnerFacts | undefined {
  if (!token) return undefined;
  const prepared = appendOwners.get(token);
  if (
    !prepared ||
    prepared.tx !== tx ||
    prepared.taskId !== taskId ||
    prepared.dedupeKey !== dedupeKey
  )
    return undefined;
  const current = heldTaskStateOwner(tx, owners, taskId, "update");
  return current && isDeepStrictEqual(current, prepared.facts.state) ? prepared.facts : undefined;
}

/** Read replay identity, the transaction clock and a reserved id only while preparation is live. */
export function readTaskAppendPreparation(
  tx: Tx,
  owners: OwnerContext,
  taskId: string,
  dedupeKey: string,
  token: TaskAppendOwner | undefined,
) {
  const facts = liveTaskAppendFacts(tx, owners, taskId, dedupeKey, token);
  return facts
    ? { recorded: facts.recorded, now: facts.now, allocatedAgentId: facts.allocatedAgentId }
    : undefined;
}

/** Consume only a live, unchanged exact-Tx append preparation; stale tokens force a fresh read. */
export function takeTaskAppendOwner(
  tx: Tx,
  owners: OwnerContext,
  taskId: string,
  dedupeKey: string,
  token: TaskAppendOwner | undefined,
): TaskAppendOwnerFacts | undefined {
  const facts = liveTaskAppendFacts(tx, owners, taskId, dedupeKey, token);
  if (token) appendOwners.delete(token);
  return facts;
}

/** Unlocked current task-state projection. */
export async function readTaskStateOwner(
  tx: Tx,
  owners: OwnerContext | undefined,
  taskId: string,
): Promise<TaskStateOwner | null> {
  const [row] = await tx.select().from(taskStates).where(eq(taskStates.taskId, taskId)).limit(1);
  if (row) record(owners, tx, "taskState", taskId, row, "none");
  return row ?? null;
}

/** The inserting writer holds the returned agent owner until this transaction ends. */
export async function insertAgentOwner(tx: Tx, values: typeof agents.$inferInsert) {
  // eslint-disable-next-line unc/no-owner-write-outside-task-boundary -- The owner mutation kernel supplies its validated agent_create values; this writer records only its own exact-Tx INSERT RETURNING.
  const [row] = await tx.insert(agents).values(values).onConflictDoNothing().returning();
  if (row) record(OwnerContext.bound(tx), tx, "agent", row.id, row, "update");
  return row;
}

/** First-start's exact agent lock with its writer-current workflow configuration. */
export async function lockAgentWorkflowOwner(
  tx: Tx,
  owners: OwnerContext | undefined,
  input: { taskId: string; agentId: number; workflowId: string | null },
) {
  const [row] = await tx
    .select({ agent: agents, workflow: workflows, accountId: projects.accountId })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .leftJoin(
      workflows,
      input.workflowId === null ? sql`false` : eq(workflows.id, input.workflowId),
    )
    .where(and(eq(agents.id, input.agentId), eq(agents.taskId, input.taskId)))
    .for("update", { of: agents })
    .limit(1);
  if (row) record(owners, tx, "agent", input.agentId, row.agent, "update");
  return row ?? null;
}

export async function lockAgentOwner(
  tx: Tx,
  owners: OwnerContext | undefined,
  agentId: number,
  mode: "share" | "update",
): Promise<AgentOwner | null> {
  const [row] = await tx
    .select(AGENT_OWNER_COLUMNS)
    .from(agents)
    .where(eq(agents.id, agentId))
    .for(SQL_LOCK[mode])
    .limit(1);
  if (row) record(owners, tx, "agent", agentId, row, mode);
  return row ?? null;
}

/**
 * The input recipient under FOR UPDATE OF agents with its runtime joined
 * (unlocked) in the same statement. Records the agent at `update` and the
 * runtime at `none`.
 */
export async function lockAgentInputOwner(
  tx: Tx,
  owners: OwnerContext | undefined,
  agentId: number,
): Promise<{ agent: AgentOwner; runtime: RuntimeOwner | null } | null> {
  const [row] = await tx
    .select({ agent: AGENT_OWNER_COLUMNS, runtime: RUNTIME_OWNER_COLUMNS })
    .from(agents)
    .leftJoin(runtimes, eq(runtimes.id, agents.runtimeId))
    .where(eq(agents.id, agentId))
    .for(SQL_LOCK.update, { of: agents })
    .limit(1);
  if (!row) return null;
  record(owners, tx, "agent", agentId, row.agent, "update");
  if (row.runtime) record(owners, tx, "runtime", row.runtime.id, row.runtime, "none");
  return { agent: row.agent, runtime: row.runtime ?? null };
}

const TASK_STATE_FIELDS = Object.keys(getColumns(taskStates)) as (keyof TaskStateOwner)[];

/** The whole task-state row when it is held at `lock` with no stale field. */
export function heldTaskStateOwner(
  tx: Tx,
  owners: OwnerContext | undefined,
  taskId: string,
  lock: "share" | "update",
): TaskStateOwner | null {
  const held = owners?.held(tx, "taskState", taskId, { lock, fields: TASK_STATE_FIELDS });
  return held ? { ...held } : null;
}

/**
 * One fresh unlocked statement after the task lock was granted: the current
 * task-state projection plus the chat facts. Runs in a new READ COMMITTED
 * snapshot, so it observes everything committed while the caller waited.
 */
export async function readTaskOwnerFacts(
  tx: Tx,
  owners: OwnerContext | undefined,
  input: { taskId: string; userId: string; checkAttachmentClaim?: boolean },
): Promise<{ state: TaskStateOwner | null; facts: TaskOwnerFacts }> {
  const [row] = await tx
    .select({
      state: taskStates,
      memberExists: sql<boolean>`exists (
        select 1 from tasks ft
        join projects fp on fp.id = ft.project_id
        join members fm on fm.organization_id = fp.account_id and fm.user_id = ${input.userId}
        where ft.id = ${input.taskId})`,
      coordinatorId: sql<number | null>`(
        select fa.id from agents fa
        join tasks ft on ft.id = fa.task_id
        where fa.task_id = ${input.taskId} and fa.wire_name = 'coordinator'
          and ft.workflow_id is not null
        limit 1)`,
      attachmentHostChanged: input.checkAttachmentClaim
        ? sql<boolean>`${tasks.relatedTaskId} is not null`
        : sql<boolean>`false`,
      attachmentClaimed: input.checkAttachmentClaim
        ? sql<boolean>`exists (
            select 1 from task_retention_claims c
            join tasks claim_owner on claim_owner.id = coalesce(c.lease_owner_task_id, c.task_id)
            where c.task_id = ${input.taskId} and c.token = claim_owner.task_data_retention_claim_token
              and claim_owner.task_data_retention_claim_until > clock_timestamp())`
        : sql<boolean>`false`,
      repairPending: sql<boolean>`exists (
        select 1 from task_effects fe
        where fe.task_id = ${input.taskId} and fe.effect_kind = 'terminal_memory_repair'
          and fe.state in ('pending', 'leased', 'ambiguous')
          and fe.payload->>'repairOnly' = 'true')`,
    })
    .from(tasks)
    .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(eq(tasks.id, input.taskId))
    .limit(1);
  const facts: TaskOwnerFacts = {
    taskId: input.taskId,
    userId: input.userId,
    memberExists: row?.memberExists === true,
    coordinatorId: row?.coordinatorId ?? null,
    repairPending: row?.repairPending === true,
    attachmentClaimed: row?.attachmentClaimed === true,
    attachmentHostChanged: row?.attachmentHostChanged === true,
  };
  const state = row?.state ?? null;
  if (state) record(owners, tx, "taskState", input.taskId, state, "none");
  record(owners, tx, "taskFacts", input.taskId, { ...facts }, "none");
  return { state, facts };
}

/** A derived value computed once per context from owner rows. */
export async function memoizeOwnerValue<T>(
  tx: Tx,
  owners: OwnerContext | undefined,
  key: string,
  load: () => Promise<T>,
): Promise<T> {
  const held = owners?.held(tx, "memo", key, { lock: "none", fields: ["value"] });
  if (held) return held.value as T;
  const value = await load();
  record(owners, tx, "memo", key, { key, value }, "none");
  return value;
}

/** Register an event row this transaction inserted (savepoint-safe, dispatch collection). */
export function registerOwnerEvent(
  tx: AppDbOrTx,
  eventId: string,
  taskId: string,
  eventType: string,
): void {
  collectPrecommitPreparation(tx, `owner-event:${eventId}:${taskId}:${eventType}`, () =>
    Promise.resolve(),
  );
}

function ownerEventTextKey(eventId: string, text: string): string {
  return `owner-event-text:${eventId}:${createHash("sha256").update(text).digest("hex")}`;
}

/** Register the `text` of an event this transaction inserted. */
export function registerOwnerEventText(tx: AppDbOrTx, eventId: string, text: string): void {
  collectPrecommitPreparation(tx, ownerEventTextKey(eventId, text), () => Promise.resolve());
}

/** Whether an event this transaction inserted was registered with exactly `text`. */
export function ownerEventHasText(tx: AppDbOrTx, eventId: string, text: string): boolean {
  return hasPrecommitPreparation(tx, ownerEventTextKey(eventId, text));
}

/** The registered type of an event this transaction inserted, among `eventTypes`. */
export function ownerEventType(
  tx: AppDbOrTx,
  eventId: string,
  taskId: string,
  eventTypes: Iterable<string>,
): string | null {
  for (const type of eventTypes)
    if (hasPrecommitPreparation(tx, `owner-event:${eventId}:${taskId}:${type}`)) return type;
  return null;
}

/** Keep the agent's FOR UPDATE lock-step with the task lock for one input owner. */
export async function heldOrLockAgentForInput(
  tx: Tx,
  owners: OwnerContext | undefined,
  agentId: number,
): Promise<AgentOwner | null> {
  const held = owners?.held(tx, "agent", agentId, {
    lock: "update",
    fields: Object.keys(AGENT_OWNER_COLUMNS) as (keyof AgentOwner)[],
  });
  if (held) return { ...held };
  return lockAgentOwner(tx, owners, agentId, "update");
}

/** Exact sorted batch acquisition; authority is recorded only from this locking statement. */
export async function lockAgentOwnersBatch(
  tx: Tx,
  owners: OwnerContext,
  ids: readonly number[],
  taskIds: readonly string[],
) {
  if (!ids.length) return [];
  for (const taskId of taskIds) {
    if (
      !owners.held(tx, "task", taskId, { lock: "no_key_update", fields: ["id"] }) ||
      !owners.held(tx, "taskState", taskId, { lock: "update", fields: ["taskId"] })
    )
      throw new OwnerContextMisuseError("agent batch requires acquired task prefixes");
  }
  const rows = await tx
    .select()
    .from(agents)
    .where(and(inArray(agents.id, [...ids]), inArray(agents.taskId, [...taskIds])))
    .orderBy(agents.id)
    .for("update");
  for (const row of rows) record(owners, tx, "agent", row.id, row, "update");
  return rows;
}

/** Full, parent-first command prefix acquisition recorded by its actual locking statements. */
export async function lockTaskOwnersBatch(
  tx: Tx,
  owners: OwnerContext,
  taskIds: readonly string[],
) {
  for (const id of taskIds) markTaskOwnerAcquisition(tx, id);
  const taskRows = await tx
    .select()
    .from(tasks)
    .where(inArray(tasks.id, [...taskIds]))
    .orderBy(...parentFirstTaskOrder)
    .for(TASK_ROW_LOCK);
  for (const row of taskRows) record(owners, tx, "task", row.id, row, "no_key_update");
  const states = await tx
    .select()
    .from(taskStates)
    .where(inArray(taskStates.taskId, [...taskIds]))
    .orderBy(taskStates.taskId)
    .for("update");
  for (const row of states) record(owners, tx, "taskState", row.taskId, row, "update");
  return { taskRows, states };
}
