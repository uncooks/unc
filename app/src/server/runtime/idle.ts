import { eq, sql, type SQL } from "drizzle-orm";
import { runtimes } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { withoutJit } from "@/server/db/jit";
import { remoteHookDemand } from "@/server/git/remote-hook-runtime";
import { ACTIVE_GIT_PUSH_STATES } from "@/server/engine/git-push-requests";
import { runtimeDueWorkArmsSql } from "@/server/scheduler/due-work-jobs";
import { effectRoutingSql } from "@/server/task-state/effects/lanes";
import {
  runtimeRepositoryDemandSql,
  runtimeRepositoryInFlightSql,
} from "@/server/runtime/repository-reach";
import {
  LIVE_AGENT_STATES,
  lockRuntimeCapacity,
  runtimeReservationCountSql,
  runtimeReservationCandidateSql,
} from "@/server/task-state/runtime-capacity";
import { taskStateDbNow } from "@/server/task-state/time";
import type { Tx } from "@/server/task-state/tx";

/**
 * Predicates for the `idle` runtime status: a stopped runtime that still takes
 * placements. Demand placed on it waits durably, and the hosting layer's waker
 * starts the process when {@link hasRuntimeDueWork} turns true.
 */

function sqlList(values: readonly string[]): SQL {
  return sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  );
}

/**
 * Durable work routed to the runtime that needs its process: the same arms the
 * scheduler safety sweep reads, so a runtime with due work is never quiet, plus
 * socket-free repository work the runtime would serve (`runtimeRepositoryDemandSql`).
 */
export function runtimeHasDueWorkSql(runtimeId: string | SQL, now?: Date | SQL): SQL {
  return sql`(${runtimeDueWorkArmsSql(runtimeId, now)}
    OR ${runtimeRepositoryDemandSql(runtimeId, now)})`;
}

function liveRuntimeAgentSql(runtimeId: string | SQL) {
  return sql`EXISTS (SELECT 1 FROM agents a WHERE a.runtime_id = ${runtimeId}
    AND a.state IN (${sqlList(LIVE_AGENT_STATES)}))`;
}

function activePushSql(runtimeId: string | SQL) {
  return sql`EXISTS (SELECT 1 FROM git_push_requests push WHERE push.runtime_id = ${runtimeId}
    AND push.state IN (${sqlList(ACTIVE_GIT_PUSH_STATES)}))`;
}

/**
 * Durable operations currently executing on the runtime: an active git push, a
 * leased effect routed to it, or claimed repository work it serves
 * (`runtimeRepositoryInFlightSql`).
 *
 * Non-durable request/response commands (dev server, wireframes, auth flows)
 * are not tracked here.
 */
export function runtimeInFlightOperationSql(runtimeId: string | SQL, now?: Date | SQL): SQL {
  return sql`(
    ${activePushSql(runtimeId)}
    OR EXISTS (
      SELECT 1 FROM task_effects WHERE state = 'leased'
        AND ${effectRoutingSql()} = ${runtimeId}
    )
    OR ${runtimeRepositoryInFlightSql(runtimeId, now)}
  )`;
}

/**
 * Nothing on the runtime needs its process: no live agent, no capacity
 * reservation, no due work and no durable operation in flight.
 */
export function runtimeQuietSql(runtimeId: string | SQL, now: Date | SQL): SQL {
  return sql`(
    NOT ${liveRuntimeAgentSql(runtimeId)}
    AND ${runtimeReservationCountSql({ runtimeId, dbNow: now })} = 0
    AND NOT ${runtimeHasDueWorkSql(runtimeId, now)}
    AND NOT ${runtimeInFlightOperationSql(runtimeId, now)}
  )`;
}

/**
 * Marks the runtime idle when it is quiet, under the runtime capacity lock
 * that claim allocation and spawn dispatch also hold, so neither can admit
 * work between the quiet check and the status write.
 *
 * Returns whether the row is now idle. The caller publishes the runtime change
 * (`publishForRuntime`) after commit, then stops the process. A `queued` row is
 * left alone: its host holds it, and only {@link clearRuntimeQueued} ends that.
 */
export async function markRuntimeIdleIfQuiet(
  tx: Tx,
  runtimeId: string,
  now?: Date,
): Promise<boolean> {
  const runtime = await lockRuntimeCapacity(tx, runtimeId);
  if (runtime === null || runtime.status === "queued") return false;
  if (!(await isRuntimeQuiet(tx, runtimeId, now ?? (await taskStateDbNow(tx))))) return false;
  await tx.update(runtimes).set({ status: "idle" }).where(eq(runtimes.id, runtimeId));
  return true;
}

/**
 * Marks a runtime that is not connected `queued`: its host is holding its start
 * until it has capacity. Like `idle` it stays placeable and its demand waits
 * durably; the next accepted handshake replaces it with `connected`. Taken under
 * the runtime capacity lock, like every other status change that placement reads.
 *
 * Returns whether the row is now queued. False means the row is `connected`: its
 * session owns the status (a dead socket is turned `disconnected` by the close
 * handler or the `runtime-connection-lease-expiry` job), so the caller retries
 * on its next pass.
 */
export async function markRuntimeQueued(tx: Tx, runtimeId: string): Promise<boolean> {
  const runtime = await lockRuntimeCapacity(tx, runtimeId);
  if (runtime === null || runtime.status === "connected") return false;
  if (runtime.status !== "queued") {
    await tx.update(runtimes).set({ status: "queued" }).where(eq(runtimes.id, runtimeId));
  }
  return true;
}

/**
 * Ends a `queued` hold: back to `idle` when the start is still wanted (it stays a
 * wakeable target), or `disconnected` when it is not. A runtime that already
 * handshook (`connected`) or changed otherwise is left alone.
 *
 * Returns whether the status changed.
 */
export async function clearRuntimeQueued(
  tx: Tx,
  runtimeId: string,
  to: "idle" | "disconnected",
): Promise<boolean> {
  if ((await lockRuntimeCapacity(tx, runtimeId))?.status !== "queued") return false;
  await tx.update(runtimes).set({ status: to }).where(eq(runtimes.id, runtimeId));
  return true;
}

/** Hosted poll with remote hook recovery and pinned CI demand. */
function repositoryIdlePoll(
  hookDemand: (tx: Tx, id: string, now: Date, quiet: boolean) => Promise<boolean>,
) {
  function needed(db: AppDbOrTx, id: string, now: Date, quiet: boolean) {
    return withoutJit(db, async (tx) => {
      const base = quiet
        ? sql`${liveRuntimeAgentSql(id)} OR ${runtimeReservationCountSql({ runtimeId: id, dbNow: now })}>0 OR ${runtimeInFlightOperationSql(id, now)}`
        : sql`false`;
      const screen = await tx.execute<{ busy: boolean; candidate: boolean }>(sql`select
        (${base} OR ${runtimeDueWorkArmsSql(id, now)}) busy,
        ${runtimeRepositoryDemandSql(id, now, "candidate")} candidate
        from runtimes where id=${id}`);
      const row = screen.rows[0];
      if (!row) return quiet;
      if (row.busy || (await hookDemand(tx, id, now, quiet))) return true;
      if (!row.candidate) return false;
      const check = await tx.execute(
        sql`select 1 where ${runtimeRepositoryDemandSql(id, now, "exact")}`,
      );
      return check.rows.length > 0;
    });
  }
  const quiet = async (db: AppDbOrTx, id: string, now = new Date()) =>
    !(await needed(db, id, now, true));
  return {
    hasRuntimeDueWork: (db: AppDbOrTx, id: string, now = new Date()) => needed(db, id, now, false),
    isRuntimeQuiet: quiet,
    markRuntimeIdleIfQuiet,
  };
}

export const repositoryIdle = repositoryIdlePoll(remoteHookDemand);
export const { hasRuntimeDueWork, isRuntimeQuiet } = repositoryIdle;
