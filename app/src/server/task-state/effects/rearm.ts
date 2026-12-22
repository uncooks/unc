import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { agentStartOwnerEffectRelevantSql } from "@/server/engine/spawn-owner-query";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import { startOwnerEffectChanged } from "./start-owner";
import { and, eq, isNull, inArray, sql, getColumns, type SQL } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { taskEffects } from "@/server/db/schema";
import type { TaskEffectKind } from "@/lib/task-state/effects";
import { dbNow } from "@/server/db/sql-clock";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { requestDispatch } from "@/server/scheduler/wakeups";
import { effectiveEffectDueSql } from "./eligibility";
import { effectRoutingSql, effectSchedulerLane } from "./lanes";

export interface RearmEffectOptions {
  availableAt?: Date | SQL;
  reset?: boolean;
  /** A user's explicit retry lifts the backoff gate; the retry episode and its give-up deadline stay. */
  clearRetryGate?: boolean;
  predicate?: SQL;
  changes?: Omit<PgUpdateSetSource<typeof taskEffects>, "availableAt" | "state">;
  now?: Date;
}

/** Resolve after the owner write so a changed pin or push sequence wakes its current host. */
export async function wakeEffectRecipients(
  tx: AppDbOrTx,
  effectIds: readonly string[],
  now?: Date,
  /** The kinds these ids carry, when the caller holds their rows. */
  knownKinds?: readonly TaskEffectKind[],
): Promise<void> {
  if (effectIds.length === 0) return;
  if ("$client" in tx) {
    await tx.transaction((writer) => wakeEffectRecipients(writer, effectIds, now, knownKinds));
    return;
  }
  // Route only the kinds these ids carry, so the read plans their arms alone.
  const kinds =
    knownKinds === undefined
      ? (
          await tx
            .selectDistinct({ kind: taskEffects.effectKind })
            .from(taskEffects)
            .where(inArray(taskEffects.id, [...effectIds]))
        ).map((row) => row.kind)
      : [...new Set(knownKinds)];
  if (kinds.length === 0) return;
  const rows = await tx
    .select({
      kind: taskEffects.effectKind,
      runtimeId: effectRoutingSql(undefined, { now, kinds }),
      dueAt: effectiveEffectDueSql().mapWith(taskEffects.availableAt),
    })
    .from(taskEffects)
    .where(
      and(
        inArray(taskEffects.id, [...effectIds]),
        inArray(taskEffects.effectKind, kinds),
        eq(taskEffects.state, "pending"),
        isNull(taskEffects.retryGaveUpAt),
      ),
    );
  const byRuntime = new Map<
    string,
    { runtimeId: string; lane: ReturnType<typeof effectSchedulerLane>; dueAt: Date }
  >();
  for (const row of rows) {
    if (row.runtimeId === null) continue;
    const lane = effectSchedulerLane(row.kind);
    const key = `${row.runtimeId}:${lane}`;
    const previous = byRuntime.get(key);
    if (!previous || row.dueAt < previous.dueAt)
      byRuntime.set(key, { runtimeId: row.runtimeId, lane, dueAt: row.dueAt });
  }
  for (const [, { runtimeId, lane, dueAt }] of [...byRuntime].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    await requestDispatch(tx, runtimeId, { lane, dueAt, now });
  }
}

/** Every re-arm and its recipient wakeup commit together under the caller's CAS. */
export async function rearmEffect(
  db: AppDbOrTx,
  effectId: string,
  options: RearmEffectOptions = {},
): Promise<(typeof taskEffects.$inferSelect)[]> {
  if ("$client" in db) return db.transaction((tx) => rearmEffect(tx, effectId, options));
  const previous = db.$with("rearm_previous").as(
    db
      .select({
        id: taskEffects.id,
        state: taskEffects.state,
        capacityWaitingSince: taskEffects.capacityWaitingSince,
      })
      .from(taskEffects)
      .where(eq(taskEffects.id, effectId))
      .for("update"),
  );
  // Effect lease metadata is shared by all owner transactions; changes cannot replace state or availability.
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- task_effects lease metadata only, with the caller CAS retained.
  const returned = await db
    .with(previous)
    .update(taskEffects)
    .set({
      state: "pending",
      availableAt: sql`greatest(${options.availableAt ?? (options.now ? sql`${options.now}::timestamptz` : dbNow())}, ${options.clearRetryGate ? sql`NULL::timestamptz` : taskEffects.retryNotBefore}, ${options.changes?.retryNotBefore ?? sql`NULL::timestamptz`})`,
      leaseToken: null,
      leaseExpiresAt: null,
      updatedAt: options.now ? sql`${options.now}::timestamptz` : dbNow(),
      ...(options.reset
        ? {
            attempts: 0,
            attemptState: null,
            dispatchedAt: null,
            ambiguousAt: null,
            ambiguityDetail: null,
            lastError: null,
          }
        : {}),
      ...(options.clearRetryGate ? { retryNotBefore: null } : {}),
      ...options.changes,
    })
    .from(previous)
    .where(
      and(eq(taskEffects.id, previous.id), isNull(taskEffects.retryGaveUpAt), options.predicate),
    )
    .returning({
      ...getColumns(taskEffects),
      previousState: previous.state,
      previousCapacityWaitingSince: previous.capacityWaitingSince,
      startOwnerRelevant: agentStartOwnerEffectRelevantSql(),
    });
  const rows = returned.map(
    ({
      previousState: _state,
      previousCapacityWaitingSince: _waiting,
      startOwnerRelevant: _relevant,
      ...row
    }) => row,
  );
  for (const taskId of new Set(
    returned
      .filter(
        ({ previousState, previousCapacityWaitingSince, startOwnerRelevant, ...row }) =>
          startOwnerRelevant &&
          startOwnerEffectChanged(
            { ...row, state: previousState, capacityWaitingSince: previousCapacityWaitingSince },
            row,
          ),
      )
      .map((row) => row.taskId),
  )) {
    await declareTaskEntitySources(db, taskId, ["task_effects.start_owner"]);
  }
  if (rows.length > 0) {
    wakeDueWorkJobs(["socket-free-effects"]);
    await wakeEffectRecipients(
      db,
      [effectId],
      options.now,
      rows.map((row) => row.effectKind),
    );
  }
  return rows;
}
