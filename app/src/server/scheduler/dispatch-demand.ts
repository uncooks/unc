import { eq, sql, type SQL } from "drizzle-orm";
import { dbNow } from "@/server/db/sql-clock";
import { runtimes, schedulerWakeups, schedulerServiceWakeups } from "@/server/db/schema";
import { assertCardRegistrationOpen } from "@/server/task-state/card-cursor-intents";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

export type SchedulerWakeupLane = "normal" | "service";
export const wakeupTable = (lane: SchedulerWakeupLane) =>
  lane === "service" ? schedulerServiceWakeups : schedulerWakeups;

export interface DispatchDemand {
  lane?: SchedulerWakeupLane;
  runtimeId: string;
  seq: number;
  dueAt: SQL;
  /** The producer asked to run the runtime at or before its own clock. */
  immediate: boolean;
  createdAt: SQL;
  updatedAt: SQL;
}
interface DispatchDemandCollection {
  demands: Map<string, DispatchDemand>;
  sealed: boolean;
}

export const dispatchCollectionKey = Symbol.for("unc.scheduler.dispatch-collection.state");
export const dispatchKey = (runtimeId: string, lane: SchedulerWakeupLane = "normal") =>
  `${runtimeId}:${lane}`;

function collectDispatch(tx: AppDbOrTx, demands: readonly DispatchDemand[]): boolean {
  assertCardRegistrationOpen(tx);
  const collection = Reflect.get(tx, dispatchCollectionKey) as DispatchDemandCollection | undefined;
  if (!collection) return false;
  if (collection.sealed) throw new Error("Dispatch requested after final wakeup lock");
  for (const demand of demands) {
    const previous = collection.demands.get(dispatchKey(demand.runtimeId, demand.lane));
    collection.demands.set(
      dispatchKey(demand.runtimeId, demand.lane),
      previous
        ? {
            ...demand,
            seq: previous.seq + demand.seq,
            dueAt: sql`least(${previous.dueAt}, ${demand.dueAt})`,
            immediate: previous.immediate || demand.immediate,
            createdAt: previous.createdAt,
          }
        : demand,
    );
  }
  return true;
}

export const clockSql = (now?: Date): SQL => (now ? sql`${now}::timestamptz` : dbNow());

/** Call with the producer's transaction; all wakeup row locks use ascending ids. */
export async function requestDispatch(
  tx: AppDbOrTx,
  runtimeIds: string | null | undefined | readonly (string | null | undefined)[],
  options: { lane?: SchedulerWakeupLane; dueAt?: Date; now?: Date } = {},
): Promise<void> {
  const ids = [
    ...new Set(
      (typeof runtimeIds === "string" || runtimeIds == null ? [runtimeIds] : runtimeIds).filter(
        (id): id is string => id != null,
      ),
    ),
  ].sort();
  const now = clockSql(options.now);
  const due = options.dueAt ? sql`${options.dueAt}::timestamptz` : now;
  const immediate = !options.dueAt || options.dueAt <= (options.now ?? new Date());
  const demands = ids.map((runtimeId) => ({
    runtimeId,
    lane: options.lane ?? "normal",
    seq: 1,
    dueAt: due,
    immediate,
    createdAt: now,
    updatedAt: now,
  }));
  if (!collectDispatch(tx, demands)) await writeDispatchBatch(tx, demands);
}

/** Missing rows and conflict updates acquire locks in runtime-id, then lane order. */
export async function writeDispatchBatch(
  tx: AppDbOrTx,
  demands: readonly DispatchDemand[],
  options: { existingRuntimeOnly?: boolean } = {},
): Promise<void> {
  // A sole lease identity is locked by the assertion immediately after this flush.
  if (demands.length === 1 && demands[0]?.seq === 0) return;
  const sorted = [...demands].sort((a, b) =>
    a.runtimeId < b.runtimeId
      ? -1
      : a.runtimeId > b.runtimeId
        ? 1
        : (a.lane ?? "normal") === (b.lane ?? "normal")
          ? 0
          : (a.lane ?? "normal") === "normal"
            ? -1
            : 1,
  );
  // Only adjacent same-lane identities can share an INSERT without crossing
  // another lane's row in the global runtime-id, then lane lock order.
  const groups: DispatchDemand[][] = [];
  for (const demand of sorted) {
    const last = groups.at(-1);
    if (last && (last[0]?.lane ?? "normal") === (demand.lane ?? "normal")) last.push(demand);
    else groups.push([demand]);
  }
  for (const group of groups)
    await writeLaneDispatchBatch(tx, group, group[0]?.lane ?? "normal", options);
}

async function writeLaneDispatchBatch(
  tx: AppDbOrTx,
  demands: readonly DispatchDemand[],
  lane: SchedulerWakeupLane,
  options: { existingRuntimeOnly?: boolean },
): Promise<void> {
  if (demands.every((demand) => demand.seq === 0)) {
    const table = wakeupTable(lane);
    for (const demand of demands)
      await tx
        .select({ runtimeId: table.runtimeId })
        .from(table)
        .where(eq(table.runtimeId, demand.runtimeId))
        .for("share");
    return;
  }
  const schedulerWakeups = wakeupTable(lane);
  // Runtime deletion cascades its wakeups in the same owner transaction.
  const existing = options.existingRuntimeOnly
    ? sql`INNER JOIN ${runtimes} ON ${runtimes.id} = demand.runtime_id`
    : sql``;
  await tx.execute(sql`insert into ${schedulerWakeups} (runtime_id, seq, due_at, created_at, updated_at)
    SELECT demand.runtime_id, demand.seq, demand.due_at, demand.created_at, demand.updated_at
    FROM (VALUES ${sql.join(
      demands.map(
        (demand) =>
          sql`(${demand.runtimeId}::text, ${demand.seq}::integer, ${demand.dueAt}, ${demand.createdAt}, ${demand.updatedAt})`,
      ),
      sql`, `,
    )})
      AS demand(runtime_id, seq, due_at, created_at, updated_at)
    ${existing}
    ORDER BY demand.runtime_id
    ON CONFLICT (runtime_id) DO UPDATE SET
      seq = ${schedulerWakeups.seq} + excluded.seq,
      due_at = CASE WHEN least(${schedulerWakeups.dueAt}, excluded.due_at) IS NULL THEN NULL ELSE greatest(least(${schedulerWakeups.dueAt}, excluded.due_at), ${schedulerWakeups.retryNotBefore}) END,
      updated_at = excluded.updated_at
    WHERE excluded.seq > 0
  `);
}
