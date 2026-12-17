import { eq, sql, type SQL } from "drizzle-orm";
import { runtimes } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { withoutJit } from "@/server/db/jit";
import { compiledSql, type SqlArgs } from "@/server/db/compiled-sql";
import { compiledClockArg } from "@/server/db/clock-arg";
import { ACTIVE_GIT_PUSH_STATES } from "@/server/engine/git-push-requests";
import { taskRepositoryExecutionEnabled } from "@/server/git/task-repository";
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

/** `"statement"` reads the statement clock; `"bound"` binds the caller's `now`. */
const hasDueWorkStatement = compiledSql(
  "hasRuntimeDueWork",
  (variant: "statement" | "bound", args: SqlArgs<{ runtimeId: string; now: Date }>) =>
    sql`SELECT 1 FROM ${runtimes} WHERE ${runtimes.id} = ${args.runtimeId}
        AND ${runtimeHasDueWorkSql(args.runtimeId, variant === "bound" ? compiledClockArg(args.now) : undefined)} LIMIT 1`,
  (variant) => `${variant}:${String(taskRepositoryExecutionEnabled())}`,
);

/**
 * NULL requests an authoritative recheck. Every non-NULL answer is proved by
 * this statement alone, including decisions made inside a sleep transaction.
 */
function pollScreenSql(mode: "wake" | "quiet", runtimeId: string | SQL, now?: Date | SQL) {
  const quiet = mode === "quiet";
  return sql`SELECT CASE
    ${quiet ? sql`WHEN ${liveRuntimeAgentSql(runtimeId)} OR ${activePushSql(runtimeId)} THEN false` : sql``}
    WHEN ${runtimeDueWorkArmsSql(runtimeId, now, !quiet)} THEN ${quiet ? sql`false` : sql`true`}
    WHEN ${runtimeRepositoryDemandSql(runtimeId, now, "candidate")} THEN NULL
    ${
      quiet
        ? sql`WHEN ${runtimeReservationCandidateSql(runtimeId)}
      OR EXISTS (SELECT 1 FROM task_effects WHERE state = 'leased') THEN NULL
      WHEN ${runtimeRepositoryInFlightSql(runtimeId, now, "scalar", "none-leased")} THEN false`
        : sql``
    }
    ELSE ${quiet ? sql`true` : sql`false`} END AS decision
    ${quiet ? sql`` : sql`FROM ${runtimes} WHERE ${runtimes.id} = ${runtimeId}`}`;
}

const pollScreen = compiledSql(
  "runtimePollScreen",
  (variant: "wake" | "wake-bound" | "quiet", args: SqlArgs<{ runtimeId: string; now: Date }>) =>
    pollScreenSql(
      variant === "quiet" ? "quiet" : "wake",
      args.runtimeId,
      variant === "wake" ? undefined : compiledClockArg(args.now),
    ),
  (variant) => `${variant}:${String(taskRepositoryExecutionEnabled())}`,
);

export async function hasRuntimeDueWork(
  db: AppDbOrTx,
  runtimeId: string,
  now?: Date,
): Promise<boolean> {
  return withoutJit(db, async (tx) => {
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- A compiled read-only SELECT.
    const screen = await tx.execute<{ decision: boolean | null }>(
      now === undefined
        ? pollScreen(tx, "wake", { runtimeId })
        : pollScreen(tx, "wake-bound", { runtimeId, now }),
    );
    const decision = screen.rows[0]?.decision;
    if (decision !== null) return decision === true;
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- A compiled read-only SELECT.
    const result = await tx.execute(
      now === undefined
        ? hasDueWorkStatement(tx, "statement", { runtimeId })
        : hasDueWorkStatement(tx, "bound", { runtimeId, now }),
    );
    return result.rows.length > 0;
  });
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
export function runtimeInFlightOperationSql(
  runtimeId: string | SQL,
  now?: Date | SQL,
  hooks: "scalar" | "external" = "scalar",
): SQL {
  return sql`(
    ${activePushSql(runtimeId)}
    OR EXISTS (
      SELECT 1 FROM task_effects WHERE state = 'leased'
        AND ${effectRoutingSql()} = ${runtimeId}
    )
    OR ${runtimeRepositoryInFlightSql(runtimeId, now, hooks)}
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

const quietStatement = compiledSql(
  "isRuntimeQuiet",
  (_variant: null, args: SqlArgs<{ runtimeId: string; now: Date }>) =>
    sql`SELECT ${runtimeQuietSql(args.runtimeId, compiledClockArg(args.now))} AS "quiet"`,
  () => String(taskRepositoryExecutionEnabled()),
);

export async function isRuntimeQuiet(
  db: AppDbOrTx,
  runtimeId: string,
  now: Date = new Date(),
): Promise<boolean> {
  return withoutJit(db, async (tx) => {
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- A compiled read-only SELECT.
    const screen = await tx.execute<{ decision: boolean | null }>(
      pollScreen(tx, "quiet", { runtimeId, now }),
    );
    if (screen.rows[0]?.decision != null) return screen.rows[0].decision;
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- A compiled read-only SELECT.
    const result = await tx.execute(quietStatement(tx, null, { runtimeId, now }));
    return (result.rows[0] as { quiet?: boolean } | undefined)?.quiet === true;
  });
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
  quiet = isRuntimeQuiet,
): Promise<boolean> {
  const runtime = await lockRuntimeCapacity(tx, runtimeId);
  if (runtime === null || runtime.status === "queued") return false;
  if (!(await quiet(tx, runtimeId, now ?? (await taskStateDbNow(tx))))) return false;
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

/** Isolated hosted poll: use remote hook recovery and pinned CI demand. */
export function repositoryIdlePoll(
  hookDemand: (tx: Tx, id: string, now: Date, quiet: boolean) => Promise<boolean>,
) {
  function needed(db: AppDbOrTx, id: string, now: Date, quiet: boolean) {
    return withoutJit(db, async (tx) => {
      const base = quiet
        ? sql`${liveRuntimeAgentSql(id)} OR ${runtimeReservationCountSql({ runtimeId: id, dbNow: now })}>0 OR ${runtimeInFlightOperationSql(id, now, "external")}`
        : sql`false`;
      const screen = await tx.execute<{ busy: boolean; candidate: boolean }>(sql`select
        (${base} OR ${runtimeDueWorkArmsSql(id, now)}) busy,
        ${runtimeRepositoryDemandSql(id, now, "candidate", { hooks: "external", pinnedCi: true })} candidate
        from runtimes where id=${id}`);
      const row = screen.rows[0];
      if (!row) return quiet;
      if (row.busy || (await hookDemand(tx, id, now, quiet))) return true;
      if (!row.candidate) return false;
      const check = await tx.execute(
        sql`select 1 where ${runtimeRepositoryDemandSql(id, now, "exact", { hooks: "external", pinnedCi: true })}`,
      );
      return check.rows.length > 0;
    });
  }
  const quiet = async (db: AppDbOrTx, id: string, now = new Date()) =>
    !(await needed(db, id, now, true));
  return {
    hasRuntimeDueWork: (db: AppDbOrTx, id: string, now = new Date()) => needed(db, id, now, false),
    isRuntimeQuiet: quiet,
    markRuntimeIdleIfQuiet: (tx: Tx, id: string, now?: Date) =>
      markRuntimeIdleIfQuiet(tx, id, now, quiet),
  };
}
