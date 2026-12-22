import { z } from "zod";
import { defineDispatchPolicy } from "@/server/runtime/dispatch-policy";
import { registerRuntimePolicyError } from "@/server/replica/runtime-policy-errors";
import { reportPublicFailure } from "@/server/public-error";
import { and, asc, eq, gt, inArray, sql, type SQL } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import { agents, pendingInputCancellations } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import {
  cancelQueuedInputCommand,
  CommandAckRejectedError,
  sendRuntimeCommand,
} from "@/server/runtime/commands";
import { derivedWireCommandId } from "@/server/runtime/derived-command-id";
import { SessionSupersededError, type SessionAuthority } from "@/server/runtime/session-authority";
import { requestDispatch } from "@/server/scheduler/wakeups";
import type { RuntimeStageResult } from "@/server/scheduler/types";
import { deferAfterCommit } from "@/server/task-state/effects/deferred-dispatch";
import { sanitizeEffectDiagnostic } from "@/server/task-state/effects/sanitize";
import type { Tx } from "@/server/task-state/tx";
import type { ValidationRemovalLocks } from "./validation-rounds";

export const PENDING_INPUT_CANCELLATION_LEASE_MS = 60_000;

/** A cancellation of `runtimeId` that a claim at `now` takes. */
export function pendingInputCancellationDueSql(runtimeId: string | SQL, now: SQL): SQL {
  return sql`${pendingInputCancellations.runtimeId} = ${runtimeId} AND (
    (${pendingInputCancellations.claimToken} IS NULL AND ${pendingInputCancellations.nextAttemptAt} <= ${now})
    OR (${pendingInputCancellations.claimUntil} IS NOT NULL AND ${pendingInputCancellations.claimUntil} <= ${now}))`;
}

/** Both mutually exclusive claim shapes have their own ordered runtime index. */
export function pendingInputCancellationNextAtSql(runtimeId: string | SQL): SQL {
  const t = pendingInputCancellations;
  return sql`least(
    (SELECT ${t.nextAttemptAt} FROM ${t} WHERE ${t.runtimeId} = ${runtimeId}
      AND ${t.claimToken} IS NULL ORDER BY ${t.nextAttemptAt} LIMIT 1),
    (SELECT ${t.claimUntil} FROM ${t} WHERE ${t.runtimeId} = ${runtimeId}
      AND ${t.claimUntil} IS NOT NULL ORDER BY ${t.claimUntil} LIMIT 1)
  )`;
}

export function pendingInputCancellationDeadlineSql(runtimeId: string | SQL): SQL {
  return sql`SELECT ${pendingInputCancellationNextAtSql(runtimeId)}::text AS due`;
}

const CANCELLATION_BATCH_SIZE = 32;

interface CancellationIdentity {
  agentId: number;
  deliveryAttemptId: string;
  spawnIncarnationId: string;
}

/** The terminal input delete and its FK-free retraction obligation commit together. */
export async function reservePendingInputCancellation(
  tx: Tx,
  input: CancellationIdentity,
): Promise<void> {
  const [owner] = await tx
    .select({ runtimeId: agents.runtimeId })
    .from(agents)
    .where(eq(agents.id, input.agentId))
    .limit(1);
  if (!owner?.runtimeId) return;
  const [inserted] = await tx
    .insert(pendingInputCancellations)
    .values({ id: ulid(), runtimeId: owner.runtimeId, ...input })
    .onConflictDoNothing({ target: pendingInputCancellations.deliveryAttemptId })
    .returning();
  if (inserted) {
    deferAfterCommit("pending input cancellation dispatch", async (root) => {
      await root.transaction((writer) => requestDispatch(writer, inserted.runtimeId));
    });
  }
}

/** `reservePendingInputCancellation` for many terminal deletes: one owner read, one insert. */
export async function reservePendingInputCancellations(
  tx: Tx,
  inputs: readonly CancellationIdentity[],
  validationLocks?: ValidationRemovalLocks,
): Promise<void> {
  if (inputs.length === 0) return;
  if (validationLocks && inputs.every(({ agentId }) => validationLocks.holdsAgent(tx, agentId))) {
    const values = inputs.map(
      ({ agentId, deliveryAttemptId, spawnIncarnationId }, ordinal) =>
        sql`(${ordinal}::integer, ${ulid()}::text, ${agentId}::integer, ${deliveryAttemptId}::text, ${spawnIncarnationId}::text)`,
    );
    const inserted = await tx.execute<{ runtimeId: string }>(sql`
      INSERT INTO ${pendingInputCancellations}
        (id, agent_id, runtime_id, delivery_attempt_id, spawn_incarnation_id)
      SELECT requested.id, requested.agent_id, ${agents.runtimeId}, requested.delivery_attempt_id,
             requested.spawn_incarnation_id
      FROM (VALUES ${sql.join(values, sql`, `)})
        AS requested(ordinal, id, agent_id, delivery_attempt_id, spawn_incarnation_id)
      INNER JOIN ${agents} ON ${agents.id} = requested.agent_id
      WHERE ${agents.runtimeId} IS NOT NULL AND ${agents.runtimeId} <> ''
      ORDER BY requested.ordinal
      ON CONFLICT (delivery_attempt_id) DO NOTHING
      RETURNING runtime_id AS "runtimeId"`);
    deferPendingInputCancellationDispatch(inserted.rows);
    return;
  }
  const owners = await tx
    .select({ id: agents.id, runtimeId: agents.runtimeId })
    .from(agents)
    .where(inArray(agents.id, [...new Set(inputs.map((input) => input.agentId))]));
  const runtimeOf = new Map(owners.map((owner) => [owner.id, owner.runtimeId]));
  const values = inputs.flatMap((input) => {
    const runtimeId = runtimeOf.get(input.agentId);
    return runtimeId ? [{ id: ulid(), runtimeId, ...input }] : [];
  });
  if (values.length === 0) return;
  const inserted = await tx
    .insert(pendingInputCancellations)
    .values(values)
    .onConflictDoNothing({ target: pendingInputCancellations.deliveryAttemptId })
    .returning();
  deferPendingInputCancellationDispatch(inserted);
}

function deferPendingInputCancellationDispatch(inserted: readonly { runtimeId: string }[]) {
  const runtimeIds = [...new Set(inserted.map((row) => row.runtimeId))].sort();
  if (runtimeIds.length === 0) return;
  deferAfterCommit("pending input cancellation dispatch", async (root) => {
    for (const runtimeId of runtimeIds)
      await root.transaction((writer) => requestDispatch(writer, runtimeId));
  });
}

/** Reserve a bounded batch before runtime I/O; expired reservations are reclaimable. */
export async function claimPendingInputCancellations(
  db: AppDb,
  options: { runtimeId: string; now?: Date; limit?: number },
): Promise<(typeof pendingInputCancellations.$inferSelect)[]> {
  const limit = options.limit ?? CANCELLATION_BATCH_SIZE;
  if (!Number.isInteger(limit) || limit <= 0)
    throw new RangeError("invalid cancellation claim limit");
  return db.transaction(async (tx) => {
    const now = options.now ? sql`${options.now}::timestamptz` : dbNow();
    const candidates = await tx
      .select({ id: pendingInputCancellations.id })
      .from(pendingInputCancellations)
      .where(pendingInputCancellationDueSql(options.runtimeId, now))
      .orderBy(asc(pendingInputCancellations.nextAttemptAt), asc(pendingInputCancellations.id))
      .limit(limit)
      .for("update", { skipLocked: true });
    if (candidates.length === 0) return [];
    return tx
      .update(pendingInputCancellations)
      .set({
        claimToken: ulid(),
        claimUntil: sql`${now} + make_interval(secs => ${PENDING_INPUT_CANCELLATION_LEASE_MS / 1000})`,
        attemptCount: sql`${pendingInputCancellations.attemptCount} + 1`,
      })
      .where(
        inArray(
          pendingInputCancellations.id,
          candidates.map((row) => row.id),
        ),
      )
      .returning();
  });
}

/** A stale sender cannot remove or reschedule a newer claim. */
export async function settlePendingInputCancellation(
  db: AppDb,
  input: { id: string; claimToken: string; error?: string; now?: Date },
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const owned = and(
      eq(pendingInputCancellations.id, input.id),
      eq(pendingInputCancellations.claimToken, input.claimToken),
    );
    if (input.error === undefined) {
      const deleted = await tx.delete(pendingInputCancellations).where(owned).returning();
      return deleted.length === 1;
    }
    // Backoff starts at settlement, including a long ACK wait. A supplied clock can advance it.
    const now = input.now ? sql`greatest(${dbNow()}, ${input.now}::timestamptz)` : dbNow();
    const updated = await tx
      .update(pendingInputCancellations)
      .set({
        claimToken: null,
        claimUntil: null,
        nextAttemptAt: sql`${now} + make_interval(secs => least(60, power(2, least(greatest(${pendingInputCancellations.attemptCount} - 1, 0), 6))))`,
        lastError: sanitizeEffectDiagnostic(input.error),
      })
      .where(owned)
      .returning();
    return updated.length === 1;
  });
}

class CancellationClaimLostError extends Error {
  override readonly name = "CancellationClaimLostError";
  constructor() {
    super("Pending input cancellation claim was superseded");
  }
}

const cancellationDispatchPolicy = defineDispatchPolicy(
  "input-cancellation",
  z.object({ id: z.string(), claimToken: z.string(), now: z.date().optional() }),
  async ({ db, authority }, args, dispatch) => {
    const sent = await authority.runFenced(db, async (tx) => {
      const now = args.now ? sql`greatest(${dbNow()}, ${args.now}::timestamptz)` : dbNow();
      const [current] = await tx
        .select({ id: pendingInputCancellations.id })
        .from(pendingInputCancellations)
        .where(
          and(
            eq(pendingInputCancellations.id, args.id),
            eq(pendingInputCancellations.claimToken, args.claimToken),
            gt(pendingInputCancellations.claimUntil, now),
          ),
        )
        .for("update")
        .limit(1);
      if (!current) throw new CancellationClaimLostError();
      dispatch?.();
      return true;
    });
    if (sent !== true) throw new SessionSupersededError("Cancellation runtime session changed");
  },
);
registerRuntimePolicyError("CancellationClaimLostError", CancellationClaimLostError.prototype);

/** Retract frozen copies even after task closure, owner replacement or process-state changes. */
export async function sweepPendingInputCancellations(
  db: AppDb,
  options: { runtimeId: string; authority: SessionAuthority; now?: Date; limit?: number },
): Promise<RuntimeStageResult> {
  if (options.authority.runtimeId !== options.runtimeId) {
    throw new Error("Cancellation dispatch requires the frozen runtime's authority");
  }
  const claimed = await claimPendingInputCancellations(db, options);
  await Promise.all(
    claimed.map(async (row) => {
      const claimToken = row.claimToken;
      if (claimToken === null) throw new Error("Cancellation claim is missing its token");
      try {
        const ack = await sendRuntimeCommand(
          row.runtimeId,
          cancelQueuedInputCommand(
            String(row.agentId),
            row.deliveryAttemptId,
            row.spawnIncarnationId,
          ),
          undefined,
          options.authority,
          // The delivery id is a UUID, so it cannot be the ULID base of a wire
          // id. Deriving from it keeps every retry of this cancellation on one
          // id, which the runtime's completed-command cache replays.
          derivedWireCommandId(`input-cancel:${row.deliveryAttemptId}`),
          undefined,
          cancellationDispatchPolicy.fence(
            { db, authority: options.authority },
            { id: row.id, claimToken, now: options.now },
          ),
        );
        if (!ack.accepted)
          throw new CommandAckRejectedError(ack.commandId, ack.error ?? "unknown error");
        await settlePendingInputCancellation(db, { id: row.id, claimToken });
      } catch (error) {
        if (error instanceof CancellationClaimLostError) return;
        await settlePendingInputCancellation(db, {
          id: row.id,
          claimToken,
          error: reportPublicFailure(error, "pending-input-cancellations"),
          now: options.now,
        });
      }
    }),
  );
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Deadline read only.
  const deadline = await db.execute<{ due: string | null }>(
    pendingInputCancellationDeadlineSql(options.runtimeId),
  );
  const nextDueAt = deadline.rows[0]?.due ? new Date(deadline.rows[0].due) : null;
  return {
    more: nextDueAt !== null && nextDueAt <= (options.now ?? new Date()),
    nextDueAt,
  };
}
