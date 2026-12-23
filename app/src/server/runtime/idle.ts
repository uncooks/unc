import { eq, is, sql, SQL, StringChunk } from "drizzle-orm";
import { runtimes } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { withoutJit } from "@/server/db/jit";
import { compiledSql, type SqlArgs } from "@/server/db/compiled-sql";
import { compiledClockArg } from "@/server/db/clock-arg";
import { remoteHookCandidateSql, remoteHookDemand } from "@/server/git/remote-hook-runtime";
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
  runtimeHasReservationSql,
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
    AND NOT ${runtimeHasReservationSql({ runtimeId, dbNow: now })}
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

type PollSlots = SqlArgs<{ runtimeId: string; now: Date }>;
type PollVariant = "wake" | "wake-bound" | "quiet";

const QUOTED_OR_INDENT = /('[^']*'|"[^"]*")|\n[ \t]+/g;

// Only drop indentation outside quotes from static poll fragments at compile time.
// Keep newlines as token separators and leave shared builders and binds intact.
// A fragment with an unpaired quote, or an unquoted dollar sign or comment marker, is left whole.
function compactPoll(query: SQL): SQL {
  return new SQL(
    query.queryChunks.map((part) => {
      if (is(part, SQL)) return compactPoll(part);
      if (!is(part, StringChunk)) return part;
      return new StringChunk(
        part.value.map((text) =>
          /['"$]|--|\/\*|\*\//.test(text.replace(QUOTED_OR_INDENT, "\n"))
            ? text
            : text.replace(QUOTED_OR_INDENT, (_match, quoted?: string) => quoted ?? "\n"),
        ),
      );
    }),
  );
}

const pollScreen = compiledSql(
  "runtimePollScreen",
  (variant: PollVariant, args: PollSlots) => {
    const quiet = variant === "quiet";
    const id = args.runtimeId;
    const now = variant === "wake" ? undefined : compiledClockArg(args.now);
    return compactPoll(sql`SELECT CASE
      ${quiet ? sql`WHEN ${liveRuntimeAgentSql(id)} OR ${activePushSql(id)} THEN true` : sql``}
      WHEN ${runtimeDueWorkArmsSql(id, now, !quiet)} THEN true
      WHEN ${runtimeRepositoryDemandSql(id, now, "candidate")} THEN NULL
      ${
        quiet
          ? sql`WHEN ${runtimeReservationCandidateSql(id)}
        OR EXISTS (SELECT 1 FROM task_effects WHERE state = 'leased') THEN NULL
        WHEN ${runtimeRepositoryInFlightSql(id, now, "none-leased")} THEN true`
          : sql``
      }
      ELSE false END AS busy, ${remoteHookCandidateSql(now, quiet)} AS "hookCandidate"
      FROM ${runtimes} WHERE ${runtimes.id} = ${id}`);
  },
  (variant) => variant,
);

const exactWake = compiledSql(
  "hasRuntimeDueWork",
  (variant: "wake" | "wake-bound", args: PollSlots) =>
    sql`SELECT 1 FROM ${runtimes} WHERE ${runtimes.id} = ${args.runtimeId}
      AND ${runtimeHasDueWorkSql(args.runtimeId, variant === "wake" ? undefined : compiledClockArg(args.now))} LIMIT 1`,
  (variant) => variant,
);

/** The whole exact read an inconclusive quiet screen falls back to. */
export function exactRuntimeQuietSql(runtimeId: string | SQL, now: Date | SQL): SQL {
  return compactPoll(sql`SELECT ${runtimeQuietSql(runtimeId, now)} AS "quiet"`);
}

const exactQuiet = compiledSql(
  "isRuntimeQuiet",
  (_variant: null, args: PollSlots) =>
    exactRuntimeQuietSql(args.runtimeId, compiledClockArg(args.now)),
  () => "quiet",
);

function runtimeNeeded(db: AppDbOrTx, runtimeId: string, now: Date | undefined, quiet: boolean) {
  return withoutJit(db, async (tx) => {
    const args = now === undefined ? { runtimeId } : { runtimeId, now };
    const wake = now === undefined ? "wake" : "wake-bound";
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- A compiled read-only SELECT.
    const screen = await tx.execute<{ busy: boolean | null; hookCandidate: boolean | null }>(
      pollScreen(tx, quiet ? "quiet" : wake, args),
    );
    const row = screen.rows[0];
    if (!row) return false;
    if (row.busy === true) return true;
    if (row.busy === null) {
      if (quiet) {
        // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- A compiled read-only SELECT.
        const check = await tx.execute<{ quiet: boolean }>(exactQuiet(tx, null, args));
        if (check.rows[0]?.quiet !== true) return true;
      } else {
        // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- A compiled read-only SELECT.
        const check = await tx.execute(exactWake(tx, wake, args));
        if (check.rows.length > 0) return true;
      }
    }
    return (
      row.hookCandidate === true &&
      remoteHookDemand(tx, runtimeId, now ?? (await taskStateDbNow(tx)), quiet)
    );
  });
}

export const hasRuntimeDueWork = (db: AppDbOrTx, id: string, now?: Date) =>
  runtimeNeeded(db, id, now, false);

export const isRuntimeQuiet = async (db: AppDbOrTx, id: string, now = new Date()) =>
  !(await runtimeNeeded(db, id, now, true));

export const repositoryIdle = { hasRuntimeDueWork, isRuntimeQuiet, markRuntimeIdleIfQuiet };
