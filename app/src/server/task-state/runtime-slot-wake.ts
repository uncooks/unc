import { disableTransactionJit } from "@/server/db/jit";
import { runtimes, taskStates } from "@/server/db/schema";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import { pokeDueWorkJob } from "@/server/scheduler/due-work-poke";
import { requestDispatch } from "@/server/scheduler/wakeups";
import { effectiveRuntimeMaxAgents } from "@/lib/runtime-limits";
import type { Tx } from "@/server/task-state/tx";
import { eq, sql } from "drizzle-orm";
import { readRuntimeOccupancyUpperBound, runtimeReservationCountSql } from "./runtime-capacity";
import { runtimeCommittedAgentIdsSql } from "./runtime-occupancy-sql";
import { eligibleRuntimeStartDemandSql, weightedRuntimeDemandSql } from "./runtime-start-demand";

/** Ordered, bounded FIFO wake selection, shared with PostgreSQL plan regression tests. */
export function runtimeSlotWakeCandidatesSql(input: {
  runtimeId: string;
  now: Date;
  limit: number;
  free: number;
}) {
  const { runtimeId, now, free } = input;
  const demand = eligibleRuntimeStartDemandSql({
    runtimeId,
    now,
    limit: input.limit,
    includeCommittedReplacements: true,
    includeProcessReservation: true,
    // Unconfirmed owners can need zero additional slots, including when free is zero.
    prefixLimit: 64,
  });
  // Fence the 64 eligible rows so the windows plan against the bounded prefix,
  // not repeatedly against the three correlated discovery arms.
  return sql`WITH wake_fifo AS MATERIALIZED (${demand}), demand AS (
    SELECT d.*, greatest(0, d."weightedSlots" - d."processUnconfirmed"::integer) AS wake_slots
    FROM (${weightedRuntimeDemandSql(sql`SELECT * FROM wake_fifo`)}) d
  ), candidates AS (
    SELECT demand.*,sum(wake_slots) OVER (ORDER BY "demandAt","demandOrderId") AS weighted FROM demand
  ) SELECT "effectId",kind,weighted::integer AS weighted FROM candidates WHERE weighted <= ${free}
    ORDER BY "demandAt","demandOrderId" LIMIT 64`;
}

async function readSlotWakeStart(tx: Tx, runtimeId: string, maintenanceProbe = false) {
  const [runtime] = await tx
    .select({
      limit: runtimes.maxAgents,
      now: sql`now()`.mapWith(taskStates.phaseChangedAt),
      // Scope JIT off to this transaction before planning the maintenance probe.
      ...(maintenanceProbe ? { jit: sql`set_config('jit', 'off', true)` } : {}),
    })
    .from(runtimes)
    .where(eq(runtimes.id, runtimeId));
  return runtime;
}

/** Share the slot-wake transaction with its maintenance probe, before any wake write. */
export async function probeBeforeRuntimeSlotWake<T>(
  tx: Tx,
  runtimeId: string,
  probe: (tx: Tx) => Promise<T>,
): Promise<T> {
  const runtime = await readSlotWakeStart(tx, runtimeId, true);
  if (!runtime) await disableTransactionJit(tx);
  const result = await probe(tx);
  if (runtime) await wakeSlotWaiters(tx, runtimeId, runtime);
  return result;
}

/** Advisory wake only: admission rechecks under the runtime lock before any send. */
export async function wakeRuntimeSlotWaiters(tx: Tx, runtimeId: string): Promise<void> {
  const runtime = await readSlotWakeStart(tx, runtimeId);
  if (runtime) await wakeSlotWaiters(tx, runtimeId, runtime);
}

async function wakeSlotWaiters(
  tx: Tx,
  runtimeId: string,
  runtime: NonNullable<Awaited<ReturnType<typeof readSlotWakeStart>>>,
): Promise<void> {
  const { now } = runtime;
  const limit = effectiveRuntimeMaxAgents(runtime.limit);
  const exactFree = async (): Promise<number | null> => {
    const [row] = (
      await tx.execute<{ occupied: number }>(sql`SELECT
      (SELECT count(*)::integer FROM (${runtimeCommittedAgentIdsSql({ runtimeId, limit: limit + 1 })}) committed_agents) +
      ${runtimeReservationCountSql({ runtimeId, dbNow: now, capacity: limit, committedOnly: true })} AS occupied`)
    ).rows;
    if (!row) throw new Error("runtime free-slot read failed");
    return row.occupied > limit ? null : limit - row.occupied;
  };
  const candidates = (free: number) =>
    tx.execute<{ effectId: string; kind: string; weighted: number }>(
      runtimeSlotWakeCandidatesSql({ runtimeId, now, limit, free }),
    );
  let selected: { effectId: string; kind: string; weighted: number }[];
  const bound = await readRuntimeOccupancyUpperBound(tx, {
    runtime: { id: runtimeId, maxAgents: runtime.limit },
    committedOnly: true,
  });
  if (bound === null) {
    const free = await exactFree();
    if (free === null) return;
    selected = (await candidates(free)).rows;
  } else {
    // `weighted` is a running sum of non-negative slots, so every exact selection is a
    // prefix of the rows that fit the whole limit. The bound's free is never above the
    // exact free: when the whole prefix fits it, the prefix is the exact selection.
    const widest = (await candidates(limit)).rows;
    if (widest.every((row) => row.weighted <= limit - bound)) selected = widest;
    else {
      const free = await exactFree();
      if (free === null) return;
      selected = widest.filter((row) => row.weighted <= free);
    }
  }
  if (selected.length === 0) return;
  const ids = sql.join(
    selected.map((row) => sql`${row.effectId}`),
    sql`, `,
  );
  // Availability-only wake preserves start-owner projection fields and uses SKIP LOCKED below task owners.
  const effects =
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- availability metadata only; no start-owner state changes.
    await tx.execute(sql`UPDATE task_effects SET available_at=greatest(${now}::timestamptz,retry_not_before),updated_at=${now}::timestamptz
    WHERE id IN (SELECT e.id FROM task_effects e WHERE e.id IN (${ids})
      AND e.state='pending' AND e.capacity_waiting_since IS NOT NULL AND e.available_at > ${now}::timestamptz
      FOR UPDATE OF e SKIP LOCKED) RETURNING id`);
  const forks =
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- due_at-only scheduling availability preserves every fork presentation/occupancy owner field; SKIP LOCKED avoids taking task owners under the runtime wake.
    await tx.execute(sql`UPDATE fork_spawn_attempts SET due_at=greatest(${now}::timestamptz,retry_not_before)
    WHERE attempt_id IN (SELECT f.attempt_id FROM fork_spawn_attempts f
      WHERE f.attempt_id IN (${ids}) AND f.runtime_id=${runtimeId} AND f.state='waiting_slot'
      AND (f.due_at IS NULL OR f.due_at > ${now}::timestamptz) FOR UPDATE SKIP LOCKED) RETURNING attempt_id`);
  if (effects.rows.length > 0 || forks.rows.length > 0) await requestDispatch(tx, runtimeId);
  if (
    forks.rows.length > 0 &&
    !collectPostcommitPublication(tx, `fork-admission:${runtimeId}`, () => {
      pokeDueWorkJob("fork-slot-admission");
      return Promise.resolve();
    })
  )
    pokeDueWorkJob("fork-slot-admission");
}

/** Register post-commit slot-release work, with a durable wake in every transaction. */
export async function requestRuntimeSlotWake(tx: Tx, runtimeId: string): Promise<void> {
  await requestDispatch(tx, runtimeId);
  if (
    !collectPostcommitPublication(tx, `runtime-slots:${runtimeId}`, async (db) => {
      await db.transaction((inner) => wakeRuntimeSlotWaiters(inner, runtimeId));
      pokeDueWorkJob("fork-slot-admission");
    })
  ) {
    await wakeRuntimeSlotWaiters(tx, runtimeId);
  }
}
