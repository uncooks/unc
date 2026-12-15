import { assertCardRegistrationOpen } from "@/server/task-state/card-cursor-intents";
import { childFailedSubjectRef } from "@/lib/notifications";
import { pendingNotificationSubjectSql } from "@/server/db/notification-keys";
import {
  usableRuntimeSignalOwners,
  type RuntimeSignalLifecycleOwnerRows,
} from "@/server/runtime/signal-owner-rows";
import { mergeDueDemandForColumn } from "./retry-demand";
import { and, or, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { parentFirstTaskOrder } from "@/server/task-state/task-batch-locks";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import {
  agents,
  artifacts,
  events,
  ownerNotificationIntents,
  providerEventReceipts,
  tasks,
  userNotifications,
  validationRounds,
  memoryGraphWork,
  memories,
} from "@/server/db/schema";
import { type DueRowColumns } from "./due-work";
import { wakeDueWorkColumns } from "./due-work-poke";
import { dbNow } from "@/server/db/sql-clock";
import type { Tx } from "@/server/task-state/tx";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { OwnerContext } from "@/server/task-state/owner-context";

export interface DueProducerOptions {
  taskAlreadyLocked?: boolean;
  replace?: boolean;
  now?: Date;
  dueAt?: Date;
}
const clock = (now?: Date): SQL => (now ? sql`${now}::timestamptz` : dbNow());

/** A changed PR head starts a new retry episode and fences its predecessor. */
function mergeabilityEpisodeWrites(head: SQL, demand: SQL): DeadlineWrite[] {
  const changed = sql`${artifacts.mergeabilityRetryHeadSha} IS DISTINCT FROM ${head}`;
  return [
    { column: artifacts.mergeabilityNextCheckAt, next: demand },
    { column: artifacts.mergeabilityRetryHeadSha, next: head },
    { column: artifacts.mergeabilityRetryAttempts, next: sql`0` },
    { column: artifacts.mergeabilityRetryFirstFailedAt, next: sql`NULL::timestamptz` },
    { column: artifacts.mergeabilityRetryNotBefore, next: sql`NULL::timestamptz` },
    { column: artifacts.mergeabilityRetryGaveUpAt, next: sql`NULL::timestamptz` },
    { column: artifacts.mergeabilityRetryLastError, next: sql`NULL::text` },
    {
      column: artifacts.mergeabilityClaimToken,
      next: sql`CASE WHEN ${changed} THEN NULL::text ELSE ${artifacts.mergeabilityClaimToken} END`,
    },
    {
      column: artifacts.mergeabilityClaimUntil,
      next: sql`CASE WHEN ${changed} THEN NULL::timestamptz ELSE ${artifacts.mergeabilityClaimUntil} END`,
    },
    { column: artifacts.mergeabilityCheckAttempts, next: sql`0` },
  ];
}

/** Request a live CI snapshot for the PR head without disturbing its active lease. */
export async function armCiReconcile(
  tx: AppDbOrTx,
  artifactId: string,
  headSha: string,
  _now?: Date,
): Promise<void> {
  const { demandArtifactCi } = await import("@/server/integrations/forge/ci-demand");
  const run = async (ownerTx: Tx) => {
    const [artifact] = await ownerTx
      .select({ headSha: sql<string>`${artifacts.refData}->>'headSha'` })
      .from(artifacts)
      .where(eq(artifacts.id, artifactId));
    if (artifact?.headSha === headSha) await demandArtifactCi(ownerTx, artifactId);
  };
  if ("$client" in tx) await tx.transaction(run);
  else await run(tx);
}

export async function armMergeabilityRecheck(
  tx: AppDbOrTx,
  artifactId: string,
  now?: Date,
  headSha?: string | null,
): Promise<void> {
  if ("$client" in tx)
    return tx.transaction((ownerTx) => armMergeabilityRecheck(ownerTx, artifactId, now, headSha));
  const { forgeDueObservationSql, gateForgeDueDemand } = await import("@/server/git/forge-retry");
  const updated = await armLocked(
    tx,
    artifacts,
    eq(artifacts.id, artifactId),
    mergeabilityEpisodeWrites(
      headSha === undefined ? sql`${artifacts.refData}->>'headSha'` : sql`${headSha}::text`,
      sql`${clock(now)} + interval '3 seconds'`,
    ),
    false,
    {
      idColumn: artifacts.id,
      observation: forgeDueObservationSql("artifacts", sql`${artifacts.id}`, true),
    },
  );
  for (const row of updated)
    await gateForgeDueDemand(tx, "artifacts", row.id, undefined, row.external_observation);
}

export async function clearMergeabilityRecheck(tx: AppDbOrTx, artifactId: string) {
  await armLocked(tx, artifacts, eq(artifacts.id, artifactId), [
    { column: artifacts.mergeabilityNextCheckAt, next: sql`NULL::timestamptz` },
  ]);
}

/** Merge task deadlines into an owner UPDATE that already changes the task row. */
export function taskDueWorkValues(now?: Date) {
  const at = clock(now);
  return {
    reviewNotifyDueAt: mergeDueDemandForColumn(tasks.reviewNotifyDueAt, at),
    conditionCheckDueAt: mergeDueDemandForColumn(tasks.conditionCheckDueAt, at),
  };
}

export function strandedRepairValues(now?: Date) {
  return { strandedRepairAt: mergeDueDemandForColumn(agents.strandedRepairAt, clock(now)) };
}

/** Runtime deletion calls this after its ordered runtime, task and agent prelocks. */
export async function armStrandedRepairForRuntimes(
  tx: Tx,
  runtimeIds: readonly string[],
  now?: Date,
): Promise<void> {
  if (runtimeIds.length === 0) return;
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Deletion merges scheduler demand under the prelocked agent owners.
  await tx
    .update(agents)
    .set(strandedRepairValues(now))
    .where(inArray(agents.runtimeId, [...runtimeIds]));
  wakeDueWorkColumns([agents.strandedRepairAt]);
}

interface DeadlineWrite {
  column: PgColumn;
  next: SQL;
}

const merge = (column: PgColumn, at: SQL): DeadlineWrite => ({
  column,
  next: mergeDueDemandForColumn(column, at),
});

/** Multi-row task locks share every task locker's parent-first order. */
function lockOrder(table: PgTable, fallback: SQL = sql``): SQL {
  return table === tasks ? sql`ORDER BY ${sql.join([...parentFirstTaskOrder], sql`, `)}` : fallback;
}

/**
 * Lock the scoped rows, then write changed deadlines in a second statement.
 *
 * A READ COMMITTED UPDATE drops a row its snapshot filters out without waiting
 * on that row's lock. A claim that is clearing `due` but has not committed yet
 * would leave the guard false, and the claim's NULL would then erase this demand.
 * The lock waits for that claim, and the UPDATE's fresh snapshot sees its commit.
 * Unchanged rows stay locked but unwritten: a second same-transaction write to a
 * row rechecks its foreign keys and takes parent KEY SHARE locks.
 * Both statements share one transaction; a root handle gets its own.
 */
async function armLocked(
  db: AppDbOrTx,
  table: PgTable,
  scope: SQL | undefined,
  writes: readonly DeadlineWrite[],
  taskAlreadyLocked = false,
  external?: { idColumn: PgColumn; observation: SQL<boolean> },
): Promise<{ id: string; external_observation: boolean }[]> {
  const run = async (tx: AppDbOrTx): Promise<{ id: string; external_observation: boolean }[]> => {
    if (!taskAlreadyLocked)
      await tx.execute(
        sql`SELECT 1 FROM ${table} WHERE ${scope} ${lockOrder(table)} FOR NO KEY UPDATE`,
      );
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Producers change only scheduler due metadata in their owner's transaction.
    const updated = await tx.execute<{
      id: string;
      external_observation: boolean;
    }>(sql`UPDATE ${table}
      SET ${sql.join(
        writes.map((write) => sql`${sql.identifier(write.column.name)} = ${write.next}`),
        sql`, `,
      )}
      WHERE ${scope} AND (${sql.join(
        writes.map((write) => sql`${write.column} IS DISTINCT FROM ${write.next}`),
        sql` OR `,
      )}) ${external ? sql`RETURNING ${external.idColumn}::text AS id, ${external.observation} AS external_observation` : sql``}`);
    wakeDueWorkColumns(writes.map((write) => write.column));
    return external ? updated.rows : [];
  };
  return "$client" in db ? db.transaction(run) : run(db);
}

const TASK_DEADLINE_COLUMNS = {
  reviewNotify: tasks.reviewNotifyDueAt,
  quiescence: tasks.quiescenceDueAt,
  conditionCheck: tasks.conditionCheckDueAt,
  taskDataRetention: tasks.taskDataRetentionDueAt,
  conversationRetention: tasks.conversationRetentionDueAt,
} as const;
export type TaskRowDeadline = keyof typeof TASK_DEADLINE_COLUMNS;

/** Merge several task deadlines through one task-row write. */
export async function armTaskRowDeadlines(
  db: AppDbOrTx,
  taskId: string,
  deadlines: readonly TaskRowDeadline[],
  options: { now?: Date; owners?: RuntimeSignalLifecycleOwnerRows } = {},
): Promise<void> {
  const at = clock(options.now);
  const heldTask = OwnerContext.bound(db)?.held(db, "task", taskId, {
    lock: "no_key_update",
    fields: ["id"],
  });
  await armLocked(
    db,
    tasks,
    eq(tasks.id, taskId),
    deadlines.map((deadline) => merge(TASK_DEADLINE_COLUMNS[deadline], at)),
    (usableRuntimeSignalOwners(db as Tx, options.owners) && options.owners.task.id === taskId) ||
      heldTask != null,
  );
}

/** Durable task-scoped demand, committed atomically with the triggering owner mutation. */
export async function armTaskQuiescence(
  tx: AppDbOrTx,
  taskId: string,
  options: { now?: Date; owners?: RuntimeSignalLifecycleOwnerRows } = {},
): Promise<void> {
  await armTaskRowDeadlines(tx, taskId, ["quiescence"], options);
}

export async function armFollowupRepair(
  tx: AppDbOrTx,
  eventId: string,
  options: DueProducerOptions = {},
): Promise<void> {
  await armLocked(tx, events, eq(events.id, eventId), [
    merge(events.followupRepairAt, clock(options.dueAt ?? options.now)),
  ]);
}

export async function armProviderMergeRepair(
  tx: AppDbOrTx,
  target: { taskId: string } | { receiptId: string },
  options: { now?: Date } = {},
): Promise<void> {
  if ("$client" in tx)
    return tx.transaction((ownerTx) => armProviderMergeRepair(ownerTx, target, options));
  const { forgeDueObservationSql, gateForgeDueDemand } = await import("@/server/git/forge-retry");
  const updated = await armLocked(
    tx,
    providerEventReceipts,
    // An exact receipt arms whatever its kind; task-wide binding repair covers matched merges.
    "receiptId" in target
      ? eq(providerEventReceipts.id, target.receiptId)
      : and(
          eq(providerEventReceipts.eventKind, "pull_request_merged"),
          eq(providerEventReceipts.taskId, target.taskId),
          eq(providerEventReceipts.resolution, "matched"),
        ),
    [merge(providerEventReceipts.repairDueAt, clock(options.now))],
    false,
    {
      idColumn: providerEventReceipts.id,
      observation: forgeDueObservationSql(
        "provider_event_receipts",
        sql`${providerEventReceipts.id}`,
        true,
      ),
    },
  );
  for (const row of updated)
    await gateForgeDueDemand(
      tx,
      "provider_event_receipts",
      row.id,
      undefined,
      row.external_observation,
    );
}

/** Owner writers collect demand in their transaction; uncollected handles arm immediately. */
export async function armTaskDueWork(
  tx: AppDbOrTx,
  taskId: string,
  options: {
    now?: Date;
    /** Caller merges taskDueWorkValues into its task row write in this transaction. */
    taskRowArmed?: boolean;
    /** Entity publication must not duplicate an owner producer's completed batch. */
    skipIfArmed?: boolean;
  } = {},
): Promise<void> {
  const demand = {
    taskId,
    at: clock(options.now),
    task: true,
    goalie: false,
    taskRowArmed: options.taskRowArmed === true,
    quiescence: false,
  };
  if (collectTaskDueWork(tx, demand, options.skipIfArmed)) return;
  await armLockedBatch(tx, taskDueBatches(demand));
}

export async function armGoalieOwnerIntents(
  tx: AppDbOrTx,
  goalTaskId: string,
  options: { now?: Date } = {},
): Promise<void> {
  const demand = {
    taskId: goalTaskId,
    at: clock(options.now),
    task: false,
    goalie: true,
    taskRowArmed: false,
    quiescence: false,
  };
  if (collectTaskDueWork(tx, demand)) return;
  await armLockedBatch(tx, taskDueBatches(demand));
}

/**
 * Join the transaction's task due-work batch with quiescence demand, so a
 * writer arming many tasks pays one lock/update pair. False when no collection
 * is attached; the caller then arms through `armTaskQuiescence`.
 */
export function collectTaskQuiescence(
  tx: AppDbOrTx,
  taskId: string,
  options: { now?: Date } = {},
): boolean {
  return collectTaskDueWork(tx, {
    taskId,
    at: clock(options.now),
    task: false,
    goalie: false,
    taskRowArmed: false,
    quiescence: true,
  });
}

interface TaskDueDemand {
  taskId: string;
  at: SQL;
  task: boolean;
  goalie: boolean;
  taskRowArmed: boolean;
  quiescence: boolean;
}
export interface TaskDueWorkCollection {
  demands: Map<string, TaskDueDemand>;
  armed: Set<string>;
}
const registry = globalThis as typeof globalThis & {
  __unc_taskDueWorkCollections?: WeakMap<object, TaskDueWorkCollection>;
};
const taskDueCollections = (registry.__unc_taskDueWorkCollections ??= new WeakMap());

export function attachTaskDueWorkCollection(
  tx: AppDbOrTx,
  collection: TaskDueWorkCollection,
): void {
  taskDueCollections.set(tx, collection);
}
export function detachTaskDueWorkCollection(tx: AppDbOrTx): void {
  taskDueCollections.delete(tx);
}

function collectTaskDueWork(tx: AppDbOrTx, demand: TaskDueDemand, skipIfArmed = false): boolean {
  assertCardRegistrationOpen(tx);
  const collection = taskDueCollections.get(tx);
  if (!collection) return false;
  if (skipIfArmed && collection.armed.has(demand.taskId)) return true;
  const previous = collection.demands.get(demand.taskId);
  collection.demands.set(
    demand.taskId,
    previous
      ? {
          taskId: demand.taskId,
          at: sql`least(${previous.at}, ${demand.at})`,
          task: previous.task || demand.task,
          goalie: previous.goalie || demand.goalie,
          taskRowArmed: previous.taskRowArmed || demand.taskRowArmed,
          quiescence: previous.quiescence || demand.quiescence,
        }
      : demand,
  );
  return true;
}

interface DeadlineBatch {
  table: PgTable;
  scope: SQL | undefined;
  writes: readonly DeadlineWrite[];
}

/**
 * Keep cross-table lock order: tasks, artifacts, agents, validation rounds,
 * events, user notifications, dev terminal notifications, goalie intents.
 * Materialized lock CTEs depend on their predecessor via a one-time count
 * predicate, so each table's locks finish before the next table is scanned.
 * The UPDATE batch is a separate statement with a fresh READ COMMITTED snapshot.
 */
async function armLockedBatch(db: AppDbOrTx, batches: readonly DeadlineBatch[]): Promise<void> {
  if (batches.length === 0) return;
  const run = async (tx: AppDbOrTx): Promise<void> => {
    const locks = batches.map((batch, index) => {
      const previous =
        index === 0
          ? sql`true`
          : sql`(SELECT count(*) FROM ${sql.identifier(`due_work_lock_${index - 1}`)}) >= 0`;
      return sql`${sql.identifier(`due_work_lock_${index}`)} AS MATERIALIZED (
        SELECT 1 FROM ${batch.table} WHERE ${previous} AND (${batch.scope})
        ${lockOrder(batch.table, sql`ORDER BY ${sql.identifier("id")}`)} FOR NO KEY UPDATE
      )`;
    });
    await tx.execute(sql`WITH ${sql.join(locks, sql`, `)}
      SELECT count(*) FROM ${sql.identifier(`due_work_lock_${batches.length - 1}`)}`);
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Batched producers write only due metadata under the ordered owner locks above.
    await tx.execute(
      sql`WITH ${sql.join(
        batches.map(
          (batch, index) => sql`
      ${sql.identifier(`due_work_update_${index}`)} AS (
        UPDATE ${batch.table} SET ${sql.join(
          batch.writes.map((write) => sql`${sql.identifier(write.column.name)} = ${write.next}`),
          sql`, `,
        )}
        WHERE (${batch.scope}) AND (${sql.join(
          batch.writes.map((write) => sql`${write.column} IS DISTINCT FROM ${write.next}`),
          sql` OR `,
        )})
        RETURNING 1
      )`,
        ),
        sql`, `,
      )} SELECT 1`,
    );
    wakeDueWorkColumns(batches.flatMap((batch) => batch.writes.map((write) => write.column)));
  };
  if ("$client" in db) await db.transaction(run);
  else await run(db);
}

function taskDueBatches(demand: TaskDueDemand): DeadlineBatch[] {
  const { taskId, at } = demand;
  const batches: DeadlineBatch[] = [];
  const taskWrites = [
    ...(demand.task && !demand.taskRowArmed
      ? [merge(tasks.reviewNotifyDueAt, at), merge(tasks.conditionCheckDueAt, at)]
      : []),
    ...(demand.quiescence ? [merge(tasks.quiescenceDueAt, at)] : []),
  ];
  if (taskWrites.length > 0)
    batches.push({ table: tasks, scope: eq(tasks.id, taskId), writes: taskWrites });
  if (demand.task) {
    batches.push(
      {
        table: agents,
        scope: and(eq(agents.taskId, taskId), isNull(agents.runtimeId)),
        writes: [merge(agents.strandedRepairAt, at)],
      },
      {
        table: validationRounds,
        scope: and(eq(validationRounds.taskId, taskId), eq(validationRounds.status, "running")),
        writes: [merge(validationRounds.repairDueAt, at)],
      },
      {
        table: events,
        scope: and(
          eq(events.taskId, taskId),
          isNull(events.followupInputEnqueuedAt),
          sql`${events.payload}->'followupIntent'->>'kind' = 'closed_success_followup'`,
        ),
        writes: [merge(events.followupRepairAt, at)],
      },
      {
        table: userNotifications,
        scope: and(
          or(
            eq(userNotifications.taskId, taskId),
            eq(
              pendingNotificationSubjectSql(userNotifications.state, userNotifications.subjectRef),
              childFailedSubjectRef(taskId),
            ),
          ),
          eq(userNotifications.state, "pending"),
        ),
        writes: [merge(userNotifications.conditionCheckAt, at)],
      },
    );
  }
  if (demand.goalie)
    batches.push({
      table: ownerNotificationIntents,
      scope: and(
        isNull(ownerNotificationIntents.consumedAt),
        sql`${ownerNotificationIntents.taskId} IN (SELECT id FROM ${tasks} WHERE ${tasks.goalTaskId} = ${taskId})`,
      ),
      writes: [merge(ownerNotificationIntents.materializeAt, at)],
    });
  return batches;
}

/** Flush before receipt retention or project-card counter allocation, with root-commit fallback. */
export async function flushTaskDueWork(tx: AppDbOrTx): Promise<void> {
  const collection = taskDueCollections.get(tx);
  if (!collection || collection.demands.size === 0) return;
  const demands = [...collection.demands.values()].sort((a, b) => a.taskId.localeCompare(b.taskId));
  collection.demands.clear();
  const grouped = new Map<PgTable, DeadlineBatch[]>();
  for (const demand of demands)
    for (const batch of taskDueBatches(demand)) {
      const group = grouped.get(batch.table) ?? [];
      group.push(batch);
      grouped.set(batch.table, group);
    }
  const order = [
    tasks,
    artifacts,
    agents,
    validationRounds,
    events,
    userNotifications,
    ownerNotificationIntents,
  ];
  const batches = order.flatMap((table): DeadlineBatch[] => {
    const group = grouped.get(table);
    if (!group?.length) return [];
    // Demands may write different columns of one table (task quiescence
    // beside task due work); a batch without a column keeps that row's value.
    const columns = [
      ...new Set(group.flatMap((batch) => batch.writes.map((write) => write.column))),
    ];
    return [
      {
        table,
        scope: or(...group.map((batch) => batch.scope)),
        writes: columns.map((column) => {
          const candidates = group.map((batch) => ({
            scope: batch.scope,
            next:
              batch.writes.find((candidate) => candidate.column === column)?.next ?? sql`${column}`,
          }));
          return {
            column,
            next:
              table === artifacts
                ? sql`CASE ${sql.join(
                    candidates.map(({ scope, next }) => sql`WHEN ${scope} THEN ${next}`),
                    sql` `,
                  )} ELSE ${column} END`
                : sql`least(${sql.join(
                    candidates.map(
                      ({ scope, next }) => sql`CASE WHEN ${scope} THEN ${next} ELSE NULL END`,
                    ),
                    sql`, `,
                  )})`,
          };
        }),
      },
    ];
  });
  await armLockedBatch(tx, batches);
  for (const demand of demands) if (demand.task) collection.armed.add(demand.taskId);
}

/** Arm only the due column; active claims remain owned by their token. */
async function armRetentionRow(
  tx: AppDbOrTx,
  columns: Pick<DueRowColumns, "table" | "idColumn" | "dueColumn">,
  id: string,
  options: DueProducerOptions,
): Promise<void> {
  const at = clock(options.dueAt ?? options.now);
  await armLocked(
    tx,
    columns.table,
    eq(columns.idColumn, id),
    [
      options.replace
        ? { column: columns.dueColumn, next: mergeDueDemandForColumn(columns.dueColumn, at, true) }
        : merge(columns.dueColumn, at),
    ],
    options.taskAlreadyLocked,
  );
}

export async function armTaskDataRetention(
  tx: AppDbOrTx,
  id: string,
  options: DueProducerOptions = {},
): Promise<void> {
  await armRetentionRow(
    tx,
    { table: tasks, idColumn: tasks.id, dueColumn: tasks.taskDataRetentionDueAt },
    id,
    options,
  );
}

export async function armConversationRetention(
  tx: AppDbOrTx,
  id: string,
  options: DueProducerOptions = {},
): Promise<void> {
  await armRetentionRow(
    tx,
    { table: tasks, idColumn: tasks.id, dueColumn: tasks.conversationRetentionDueAt },
    id,
    options,
  );
}

/** Extend a still-live lease without reviving an expired or replaced owner. */
export async function renewRetentionLease(
  tx: AppDbOrTx,
  columns: DueRowColumns,
  options: { id: string; token: string; leaseMs: number; now?: Date },
): Promise<boolean> {
  if (!Number.isFinite(options.leaseMs) || options.leaseMs <= 0)
    throw new RangeError("invalid retention lease");
  const at = clock(options.now);
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Renewal changes only the live token's scheduler lease expiry.
  const result = await tx.execute(sql`UPDATE ${columns.table}
    SET ${sql.identifier(columns.claimUntilColumn.name)} = greatest(${columns.claimUntilColumn}, ${at} + make_interval(secs => ${options.leaseMs / 1000}))
    WHERE ${columns.idColumn} = ${options.id}
      AND ${columns.claimTokenColumn} = ${options.token}
      AND ${columns.claimUntilColumn} > ${at}
    RETURNING ${columns.idColumn}`);
  return result.rows.length > 0;
}

/** The project policy UPDATE and these child deadlines share one transaction. */
export async function armProjectRetentionPolicyChange(
  tx: AppDbOrTx,
  projectId: string,
  changes: { taskData: boolean; conversation: boolean },
  options: DueProducerOptions = {},
): Promise<void> {
  const at = clock(options.dueAt ?? options.now);
  if (changes.taskData) {
    await armLocked(
      tx,
      tasks,
      sql`project_id = ${projectId}
        AND EXISTS (SELECT 1 FROM task_states s WHERE s.task_id = tasks.id AND s.phase = 'closed')`,
      [merge(tasks.taskDataRetentionDueAt, at)],
    );
  }
  if (!changes.conversation) return;
  await armLocked(
    tx,
    tasks,
    sql`project_id = ${projectId} AND dormant_released_at IS NOT NULL
      AND kind <> 'goal' AND execution_policy->>'retention' = 'conversation'
      AND EXISTS (SELECT 1 FROM task_states s WHERE s.task_id = tasks.id AND s.phase = 'assess' AND s.assess_mode = 'dormant')
      AND EXISTS (SELECT 1 FROM task_dormant_episode_owners e WHERE e.task_id = tasks.id)`,
    [merge(tasks.conversationRetentionDueAt, at)],
  );
}

function graphRefreshMs(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const CHUNK_GRAPH_DEBOUNCE_MS = graphRefreshMs("MEMORY_GRAPH_REFRESH_DEBOUNCE_MS", 2000);
const CHUNK_GRAPH_MAX_WAIT_MS = graphRefreshMs("MEMORY_GRAPH_REFRESH_MAX_WAIT_MS", 10000);

/**
 * Writer-side invalidation touches only per-memory rows, never the project work
 * row. Sequence versions are exact dirty-row CAS identities. The ids bind as one
 * `jsonb` parameter, so any number of memories fits one statement, and upsert
 * in ascending id order.
 */
export async function recordMemoryGraphDirty(
  tx: AppDbOrTx,
  projectId: string,
  memoryIds: readonly string[],
): Promise<void> {
  const ids = [...new Set(memoryIds)];
  if (ids.length === 0) return;
  await tx.execute(sql`
    INSERT INTO memory_graph_dirty (project_id, memory_id)
    SELECT ${projectId}, t.id FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb) AS t(id)
    ORDER BY t.id
    ON CONFLICT (project_id, memory_id)
    DO UPDATE SET revision = nextval('memory_graph_dirty_revision_seq')
  `);
}

/**
 * Call before deleting these memories' chunks (re-chunk or memory delete), once
 * per transaction with every memory it re-chunks or deletes.
 *
 * Locks, in key order, the edges into or out of their chunks that this
 * statement sees: two writers whose memories are each other's neighbours both
 * cascade the edges between them, and without one lock order their deletes
 * deadlock. A second call in the same transaction would hold the first call's
 * locks while taking its own in a separate order. An edge a graph batch commits
 * after this statement is cascaded without the prelock. Then marks only these
 * memories dirty. Sources that lose edges to the cascade are not recorded: the
 * refresh finds every short chunk in the project itself.
 */
export async function recordMemoryGraphChunkRemoval(
  tx: AppDbOrTx,
  projectId: string,
  memoryIds: readonly string[],
): Promise<void> {
  const ids = [...new Set(memoryIds)];
  if (ids.length === 0) return;
  await tx.execute(sql`
    SELECT count(*) FROM (
      SELECT 1 FROM memory_chunk_neighbors n
      CROSS JOIN (
        SELECT coalesce(array_agg(c.id), '{}') AS ids FROM memory_chunks c
        WHERE c.memory_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))
      ) own
      WHERE n.chunk_id = ANY(own.ids) OR n.neighbor_chunk_id = ANY(own.ids)
      ORDER BY n.chunk_id, n.neighbor_chunk_id
      FOR UPDATE OF n
    ) locked
  `);
  await recordMemoryGraphDirty(tx, projectId, ids);
}

/**
 * Visit each dirty project with an ordered index seek rather than scanning all
 * projects or all dirty memories. Project ancestry is enforced by the dirty FK.
 */
export function recoverMemoryGraphWorkSql(): SQL {
  return sql`
    WITH RECURSIVE dirty_projects(project_id) AS (
      (SELECT project_id FROM memory_graph_dirty
       WHERE project_id IS NOT NULL ORDER BY project_id LIMIT 1)
      UNION ALL
      SELECT next.project_id FROM dirty_projects prev
      CROSS JOIN LATERAL (
        SELECT project_id FROM memory_graph_dirty WHERE project_id > prev.project_id
        ORDER BY project_id LIMIT 1
      ) next
    )
    SELECT d.project_id FROM dirty_projects d
    WHERE coalesce((SELECT w.available_at IS NULL AND w.claim_token IS NULL AND w.retry_gave_up_at IS NULL
      FROM memory_graph_work w WHERE w.project_id = d.project_id), true)
  `;
}

/** Dirty rows include late commits with lower sequence versions. */
export async function recoverMemoryGraphWork(db: AppDbOrTx, now?: Date): Promise<void> {
  const projectsToArm = await db.execute<{ project_id: string }>(recoverMemoryGraphWorkSql());
  for (const row of projectsToArm.rows) await armMemoryGraphWork(db, row.project_id, { now });
}

/** Durable repair marks the project corpus; ordinary writers record exact memory IDs. */
export async function recordProjectMemoryGraphDirty(
  tx: AppDbOrTx,
  projectId: string,
): Promise<void> {
  const rows = await tx
    .select({ id: memories.id })
    .from(memories)
    .where(eq(memories.projectId, projectId));
  await recordMemoryGraphDirty(
    tx,
    projectId,
    rows.map((row) => row.id),
  );
}

/** Reset the graph debounce while retaining the start of the dirty window and active claim. */
export async function armMemoryGraphWork(
  tx: AppDbOrTx,
  projectId: string,
  options: { now?: Date; debounceMs?: number; maxWaitMs?: number } = {},
): Promise<void> {
  const at = clock(options.now);
  const debounce = sql`make_interval(secs => ${(options.debounceMs ?? CHUNK_GRAPH_DEBOUNCE_MS) / 1000})`;
  const ceiling = sql`make_interval(secs => ${(options.maxWaitMs ?? CHUNK_GRAPH_MAX_WAIT_MS) / 1000})`;
  await tx
    .insert(memoryGraphWork)
    .values({
      projectId,
      dirtySince: at,
      writtenAt: at,
      revision: 1,
      availableAt: sql`least(${at} + ${debounce}, ${at} + ${ceiling})`,
    })
    .onConflictDoUpdate({
      target: memoryGraphWork.projectId,
      set: {
        dirtySince: sql`coalesce(${memoryGraphWork.dirtySince}, ${at})`,
        writtenAt: at,
        revision: sql`${memoryGraphWork.revision} + 1`,
        availableAt: mergeDueDemandForColumn(
          memoryGraphWork.availableAt,
          sql`least(${at} + ${debounce}, coalesce(${memoryGraphWork.dirtySince}, ${at}) + ${ceiling})`,
          true,
        ),
      },
    });
  wakeDueWorkColumns([memoryGraphWork.availableAt]);
}
