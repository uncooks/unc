import { dependencyOwnsRetry, effectRetryReset } from "./retry-state";
import type { PlanCase } from "@/server/scheduler/due-work";
import { emitEffectFailureNotice } from "@/server/engine/chat-failure-events";
import { EFFECT_SEMANTICS } from "@/lib/task-state/effects";
import {
  externalEffectKinds,
  externalEffectCoarseObservationSql,
  externalEffectObservationSql,
  externalEffectSuppressedSql,
} from "./external-selection";
import { settleExternalEffectDomain, ensureExternalEffectsRegistered } from "./external";
import {
  prepareExternalEffectAdmission,
  hasExternalEffectAdmission,
} from "@/server/external-failure/effects";
import { effectRetryExhaustedSql } from "./runtime-retry";
import { runtimeLeaseFreshSql } from "@/server/runtime/connection-lease";
import { heldResultPublishTasksForE2e } from "@/server/engine/results/publication-e2e-hold";
import { heldChatRoutingTasks } from "@/server/engine/chat-routing-e2e";
/** Atomic, database-clock claim for the generic task-effect outbox. */
import { and, eq, sql, type SQL } from "drizzle-orm";
import { ulid } from "ulid";
import type { TaskEffectKind } from "@/lib/task-state/effects";
import type { AppDb } from "@/server/db/client";
import { taskEffects } from "@/server/db/schema";
import { dbNow, dbNowPlus } from "@/server/db/sql-clock";
import { isSchedulerAdmitted } from "@/server/scheduler/admission-roots";
import type { Tx } from "@/server/task-state/tx";

export const EFFECT_LEASE_TTL_SECONDS = 30;

export type TaskEffectRow = typeof taskEffects.$inferSelect;
export type ClaimedTaskEffect = TaskEffectRow & {
  state: "leased";
  leaseToken: string;
  leaseExpiresAt: Date;
  attemptState: "claimed";
};

import { localReadySessions, type LocalReadySession } from "@/server/runtime/connection";
import { effectRouteSql } from "./lanes";
import {
  REPOSITORY_REACH_EFFECT_KINDS,
  repositoryEffectNotHeldSql,
} from "@/server/runtime/repository-reach";
import { retryAfterFailure } from "@/server/retry-policy";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { effectiveEffectDueSql } from "./eligibility";
import { settleEffectOwnerMutations } from "./settlement";
import { rearmEffect, wakeEffectRecipients } from "./rearm";
import { armDeadEffectRepair } from "./lease";
import { ExternalCauseBusyError } from "@/server/external-failure/mutation-busy";

export interface ClaimEffectsOptions {
  signal?: AbortSignal;
  lane?: "db" | "runtime";
  runtimeId?: string;
  localSessions?: readonly LocalReadySession[];
  now?: Date;
  kinds?: readonly TaskEffectKind[];
  effectIds?: readonly string[];
  /** Effects this caller already ran in the current sweep; never leased again by it. */
  excludeEffectIds?: readonly string[];
  limit: number;
}

/** Return a socket-free lease whose handler never started, even after expiry. */
export async function releaseUnsentEffectClaim(tx: Tx, effect: ClaimedTaskEffect): Promise<void> {
  // rearmEffect retains retry gates and wakes both the socket-free job and any runtime recipients.
  await rearmEffect(tx, effect.id, {
    predicate: and(
      eq(taskEffects.state, "leased"),
      eq(taskEffects.leaseToken, effect.leaseToken),
      eq(taskEffects.attemptState, "claimed"),
    ),
    changes: { attempts: sql`greatest(0, ${taskEffects.attempts} - 1)` },
  });
}

function isClaimedEffect(row: TaskEffectRow): row is ClaimedTaskEffect {
  return (
    row.state === "leased" &&
    row.leaseToken !== null &&
    row.leaseExpiresAt !== null &&
    row.attemptState === "claimed"
  );
}

function clockSql(now?: Date): SQL {
  return now ? sql`${now}::timestamptz` : sql`now()`;
}

/** Exact ready session and fresh durable lease on the `owned_runtime` row. */
function localRuntimeSql(sessions: readonly LocalReadySession[], now?: Date): SQL {
  if (sessions.length === 0) return sql`false`;
  return sql`owned_runtime.status = 'connected' AND ${runtimeLeaseFreshSql({ alias: "owned_runtime", now })}
    AND (${sql.join(
      sessions.map(
        (session) =>
          sql`(owned_runtime.id = ${session.runtimeId} AND owned_runtime.active_connection_id = ${session.connectionId} AND owned_runtime.active_connection_seq = ${session.activeConnectionSeq})`,
      ),
      sql` OR `,
    )})`;
}

/**
 * The recipient exists exactly when the route names a `runtimes` row. Every
 * lane predicate reads the route through this one lookup, so it is planned once.
 */
function recipientRowSql(route: SQL, condition: SQL): SQL {
  return sql`coalesce((SELECT (${condition}) FROM runtimes owned_runtime
    WHERE owned_runtime.id = ${route} LIMIT 1), false)`;
}

/** Exact ready session and fresh durable lease required for runtime transport claims. */
export function effectOwnedLocallySql(sessions: readonly LocalReadySession[], now?: Date) {
  return sessions.length === 0
    ? sql`false`
    : sql`(NOT ${externalEffectSuppressedSql()} AND ${recipientRowSql(effectRouteSql({ now }), localRuntimeSql(sessions, now))})`;
}

function inListSql(column: SQL, values: readonly string[]): SQL {
  return sql`AND ${column} IN (${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )})`;
}

/**
 * Filters for one routed statement. `routedKinds` limits both the routing arms
 * and `effect_kind`, so a statement plans routes only for kinds its probe saw.
 */
function claimFilters(
  options: ClaimEffectsOptions,
  routedKinds: readonly TaskEffectKind[] = [],
  externalChecked = false,
) {
  const heldTasks = heldChatRoutingTasks();
  const chatHoldFilter =
    heldTasks.length === 0
      ? sql``
      : sql`AND NOT (effect_kind = 'chat_mention_route' AND task_id IN (${sql.join(
          heldTasks.map((id) => sql`${id}`),
          sql`, `,
        )}))`;
  const publicationHeldTasks = heldResultPublishTasksForE2e();
  const publicationHoldFilter =
    publicationHeldTasks.length === 0
      ? sql``
      : sql`AND NOT (effect_kind = 'result_publish' AND task_id IN (${sql.join(
          publicationHeldTasks.map((id) => sql`${id}`),
          sql`, `,
        )}))`;
  const clock = clockSql(options.now);
  const stamp = options.now ? clock : dbNow();
  const route = effectRouteSql({ now: options.now, kinds: routedKinds });
  const local = localRuntimeSql(options.localSessions ?? localReadySessions(), options.now);
  const pinned = options.runtimeId ? sql` AND owned_runtime.id = ${options.runtimeId}` : sql``;
  // Repository work waits unclaimed while its account's runtimes are all asleep.
  const repositoryHold = routedKinds.some((kind) =>
    (REPOSITORY_REACH_EFFECT_KINDS as readonly TaskEffectKind[]).includes(kind),
  )
    ? sql` AND ${repositoryEffectNotHeldSql(options.now, externalChecked)}`
    : sql``;
  const lane =
    options.lane === "db"
      ? options.runtimeId
        ? sql`false`
        : sql`NOT ${recipientRowSql(route, sql`true`)}${repositoryHold}`
      : options.lane === "runtime" || options.runtimeId
        ? recipientRowSql(route, sql`(${local})${pinned}`)
        : sql`NOT ${recipientRowSql(route, sql`(${local}) IS NOT TRUE`)}${repositoryHold}`;
  const foreign = recipientRowSql(route, sql`(${local}) IS NOT TRUE${pinned}`);
  return {
    clock,
    stamp,
    lane,
    foreign,
    externalAllowed: routedKinds.some((kind) => externalEffectKinds[kind])
      ? sql`NOT ${externalEffectSuppressedSql()}`
      : sql`true`,
    chatHoldFilter,
    publicationHoldFilter,
    routedKindFilter: inListSql(sql`effect_kind`, routedKinds),
    kindFilter: options.kinds ? inListSql(sql`effect_kind`, options.kinds) : sql``,
    idFilter: options.effectIds ? inListSql(sql`id`, options.effectIds) : sql``,
    excludeFilter: options.excludeEffectIds?.length
      ? sql`AND id NOT IN (${sql.join(
          options.excludeEffectIds.map((id) => sql`${id}`),
          sql`, `,
        )})`
      : sql``,
  };
}

function claimable(options: ClaimEffectsOptions): boolean {
  if (!Number.isInteger(options.limit) || options.limit <= 0) {
    throw new RangeError("effect claim limit must be a positive integer");
  }
  return options.kinds?.length !== 0 && options.effectIds?.length !== 0;
}

function claimExternalObservationSql(coarse = false): SQL<boolean> {
  const observation = coarse
    ? externalEffectCoarseObservationSql()
    : externalEffectObservationSql();
  ensureExternalEffectsRegistered();
  const extensionKinds = (Object.keys(EFFECT_SEMANTICS) as TaskEffectKind[]).filter(
    (kind) => !externalEffectKinds[kind] && hasExternalEffectAdmission(kind),
  );
  return extensionKinds.length
    ? sql<boolean>`(${observation} OR task_effects.effect_kind IN (
    ${sql.join(
      extensionKinds.map((kind) => sql`${kind}`),
      sql`, `,
    )}))`
    : observation;
}

interface ClaimProbeRow {
  kind: TaskEffectKind;
  failed: boolean;
  dueNow: boolean;
  externalSlow: boolean;
}

function effectClaimProbeSql(
  options: ClaimEffectsOptions,
  probe: { futureInclusive: boolean; exclude: boolean },
) {
  const { clock, kindFilter, idFilter, excludeFilter } = claimFilters(options);
  const dueNow = sql`available_at <= ${clock} AND ${effectiveEffectDueSql()} <= ${clock}`;
  return sql`SELECT DISTINCT effect_kind AS kind,
      retry_first_failed_at IS NOT NULL AS failed, coalesce(${dueNow}, false) AS due_now, ${claimExternalObservationSql(true)} AS external_slow
    FROM task_effects
    WHERE state = 'pending' AND ${probe.futureInclusive ? sql`${effectiveEffectDueSql()} IS NOT NULL` : dueNow}
    ${kindFilter} ${idFilter} ${probe.exclude ? excludeFilter : sql``}`;
}

/**
 * Cheap read of the pending kinds a routed statement could touch. A kind armed
 * after the probe waits for the next call. E2E holds are left to the routed
 * statements, so the probe is a superset of what they select.
 */
async function probeEffectClaims(
  db: AppDb,
  options: ClaimEffectsOptions,
  probe: { futureInclusive: boolean; exclude: boolean },
): Promise<ClaimProbeRow[]> {
  const result = await db.execute(effectClaimProbeSql(options, probe));
  return (
    result.rows as {
      kind: TaskEffectKind;
      failed: boolean;
      due_now: boolean;
      external_slow: boolean;
    }[]
  ).map((row) => ({
    kind: row.kind,
    failed: row.failed,
    dueNow: row.due_now,
    externalSlow: row.external_slow,
  }));
}

function probedKinds(rows: readonly ClaimProbeRow[]): TaskEffectKind[] {
  return [...new Set(rows.map((row) => row.kind))].sort();
}

/**
 * The probe `prepareEffectClaims` read, reusable by the next `leaseEffects`
 * call with the same options: it is a superset of what the lease selects, and
 * a row dead-settled by exhaustion in between fails the lease predicate.
 */
export interface PreparedEffectClaims {
  probed: readonly ClaimProbeRow[] | null;
  /** Effects whose account cause fence was busy; the lease of this pass skips them. */
  deferred: ReadonlySet<string>;
}

/**
 * Settle each candidate in its own transaction. A busy cause fence rolls back
 * only its own candidate, which stays pending and joins `deferred`; every
 * other error fails the pass.
 */
async function settleCandidates(
  db: AppDb,
  candidates: readonly TaskEffectRow[],
  deferred: Set<string>,
  site: string,
  settle: Parameters<typeof settleEffectOwnerMutations>[2],
  signal?: AbortSignal,
): Promise<void> {
  for (const candidate of candidates) {
    signal?.throwIfAborted();
    try {
      await settleEffectOwnerMutations(db, [candidate], settle);
    } catch (error) {
      if (!(error instanceof ExternalCauseBusyError)) throw error;
      deferred.add(candidate.id);
      console.warn("[task-effect] contention_waiting", {
        effectId: candidate.id,
        effectKind: candidate.effectKind,
        site,
      });
    }
  }
}

/** Settle exhausted candidates, wake foreign recipients, then lease up to `limit` due effects. */
export async function claimEffects(
  db: AppDb,
  options: ClaimEffectsOptions,
): Promise<ClaimedTaskEffect[]> {
  if (!claimable(options)) return [];
  const prepared = await prepareEffectClaims(db, options);
  return leaseEffects(db, options, prepared);
}

/**
 * Settle 24h-exhausted candidates and wake foreign runtime recipients, both
 * bounded by `limit`. Neither leases anything.
 */
function externalEffectCandidatesQuery(
  db: AppDb,
  options: ClaimEffectsOptions,
  externalKinds: readonly TaskEffectKind[],
) {
  const clock = clockSql(options.now);
  return db
    .select()
    .from(taskEffects)
    .where(
      and(
        sql`${taskEffects.state} = 'pending'`,
        claimExternalObservationSql(),
        sql`${taskEffects.effectKind} IN (${sql.join(
          externalKinds.map((kind) => sql`${kind}`),
          sql`, `,
        )})`,
        options.effectIds
          ? sql`${taskEffects.id} IN (${sql.join(
              options.effectIds.map((id) => sql`${id}`),
              sql`, `,
            )})`
          : sql`${taskEffects.retryGaveUpAt} IS NULL AND
            greatest(${taskEffects.availableAt}, ${taskEffects.retryNotBefore}) <= ${clock}`,
      ),
    )
    .limit(options.limit);
}

export async function prepareEffectClaims(
  db: AppDb,
  options: ClaimEffectsOptions,
): Promise<PreparedEffectClaims> {
  options.signal?.throwIfAborted();
  const deferred = new Set<string>();
  if (!claimable(options)) return { probed: null, deferred };
  // The foreign wake for explicit ids keeps future deadlines, so its probe does too.
  const futureInclusive = options.effectIds !== undefined;
  const probed = await probeEffectClaims(db, options, { futureInclusive, exclude: false });
  options.signal?.throwIfAborted();
  const prepared = {
    probed: futureInclusive || options.excludeEffectIds?.length ? null : probed,
    deferred,
  };
  ensureExternalEffectsRegistered();
  const externalKinds = probedKinds(probed.filter((row) => row.externalSlow)).filter(
    hasExternalEffectAdmission,
  );
  if (externalKinds.length) {
    const candidates = await externalEffectCandidatesQuery(db, options, externalKinds);
    options.signal?.throwIfAborted();
    const settleBlocked = async (tx: Tx, candidate: TaskEffectRow) => {
      const [row] = await tx
        .select()
        .from(taskEffects)
        .where(and(eq(taskEffects.id, candidate.id), eq(taskEffects.state, "pending")))
        .for("update");
      if (!row) return { outcome: "lost_lease" };
      const now = await dueWorkTime(tx, options.now);
      const admission = await prepareExternalEffectAdmission(tx, row, now);
      if (!admission?.blocked) return { outcome: "lost_lease" };
      await settleExternalEffectDomain(tx, row, admission);
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- The owner mutation boundary above fences this pending effect's blocked settlement.
      const [settled] = await tx
        .update(taskEffects)
        .set({
          state: "dead",
          retryGaveUpAt: now,
          retryLastError: "external_cause_blocked",
          lastError: "external_cause_blocked",
          leaseToken: null,
          leaseExpiresAt: null,
          updatedAt: now,
        })
        .where(and(eq(taskEffects.id, row.id), eq(taskEffects.state, "pending")))
        .returning();
      if (settled) {
        await armDeadEffectRepair(tx, settled, now);
        await emitEffectFailureNotice(tx, settled, admission);
      }
      return settled ? { outcome: "applied", effect: settled } : { outcome: "lost_lease" };
    };
    await settleCandidates(
      db,
      candidates,
      deferred,
      "external_admission",
      settleBlocked,
      options.signal,
    );
  }
  options.signal?.throwIfAborted();
  const exhaustible = probedKinds(probed.filter((row) => row.dueNow && row.failed));
  if (exhaustible.length > 0) await settleExhaustedEffects(db, options, exhaustible, deferred);

  if (options.lane === "db") return prepared;
  options.signal?.throwIfAborted();
  const foreignKinds = probedKinds(options.effectIds ? probed : probed.filter((row) => row.dueNow));
  if (foreignKinds.length === 0) return prepared;
  const { clock, foreign, externalAllowed, routedKindFilter, kindFilter, idFilter } = claimFilters(
    options,
    foreignKinds,
    true,
  );
  const dueFilter = options.effectIds
    ? sql`AND ${effectiveEffectDueSql()} IS NOT NULL`
    : sql`AND available_at <= ${clock} AND ${effectiveEffectDueSql()} <= ${clock}`;
  const foreignRows = await db.execute(sql`SELECT id FROM task_effects
    WHERE state = 'pending' ${dueFilter} ${kindFilter} ${idFilter} ${routedKindFilter}
    AND ${externalAllowed} AND ${foreign} ORDER BY available_at, id LIMIT ${options.limit}`);
  options.signal?.throwIfAborted();
  await wakeEffectRecipients(
    db,
    (foreignRows.rows as { id: string }[]).map((row) => row.id),
    options.now,
  );
  return prepared;
}

function effectExhaustionFilter(options: ClaimEffectsOptions, kinds: readonly TaskEffectKind[]) {
  const {
    clock,
    lane,
    kindFilter,
    chatHoldFilter,
    publicationHoldFilter,
    idFilter,
    routedKindFilter,
  } = claimFilters(options, kinds);
  return sql`
    state = 'pending' AND available_at <= ${clock} AND ${effectiveEffectDueSql()} <= ${clock}
    AND retry_first_failed_at IS NOT NULL AND ${effectRetryExhaustedSql(options.now, kinds)}
    AND (${lane}) ${kindFilter} ${chatHoldFilter} ${publicationHoldFilter} ${idFilter} ${routedKindFilter}
  `;
}

function exhaustedEffectCandidatesQuery(
  db: AppDb | Tx,
  options: ClaimEffectsOptions,
  kinds: readonly TaskEffectKind[],
  id?: string,
  deferred: ReadonlySet<string> = new Set(),
) {
  const { excludeFilter } = claimFilters({ ...options, excludeEffectIds: [...deferred] });
  const exhaustionFilter = sql`${effectExhaustionFilter(options, kinds)} ${excludeFilter}`;
  const query = db
    .select()
    .from(taskEffects)
    .where(id === undefined ? exhaustionFilter : and(eq(taskEffects.id, id), exhaustionFilter))
    .orderBy(taskEffects.availableAt, taskEffects.id);
  return id === undefined ? query.limit(options.limit) : query.for("update", { skipLocked: true });
}

/** Dead-settle due effects whose 24h retry episode is exhausted, bounded by `limit`. */
async function settleExhaustedEffects(
  db: AppDb,
  options: ClaimEffectsOptions,
  kinds: readonly TaskEffectKind[],
  deferred: Set<string>,
): Promise<void> {
  const { stamp } = claimFilters(options, kinds);
  const exhausted = await exhaustedEffectCandidatesQuery(db, options, kinds, undefined, deferred);
  options.signal?.throwIfAborted();
  const settleExhausted = async (tx: Tx, candidate: TaskEffectRow) => {
    const [row] = await exhaustedEffectCandidatesQuery(tx, options, kinds, candidate.id);
    if (!row) return { outcome: "lost_lease" };
    const exhaustedAt = await dueWorkTime(tx, options.now);
    if (await dependencyOwnsRetry(tx, row)) {
      await rearmEffect(tx, row.id, {
        now: exhaustedAt,
        clearRetryGate: true,
        changes: effectRetryReset,
      });
      return { outcome: "applied" };
    }
    const external = await prepareExternalEffectAdmission(tx, row, exhaustedAt);
    if (external?.blocked) await settleExternalEffectDomain(tx, row, external);
    const retry = retryAfterFailure(
      { attempts: row.retryAttempts, firstFailedAt: row.retryFirstFailedAt },
      exhaustedAt,
    );
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- settleEffectOwnerMutations locks task owners and declares settlement sources in settlement.ts.
    const [settled] = await tx
      .update(taskEffects)
      .set({
        state: "dead",
        retryGaveUpAt: retry.gaveUpAt,
        retryNotBefore: retry.notBefore,
        retryAttempts: retry.attempts,
        retryFirstFailedAt: retry.firstFailedAt,
        retryLastError: external?.blocked
          ? "external_cause_blocked"
          : (row.retryLastError ?? "retry_exhausted_24h"),
        lastError: row.lastError ?? "retry_exhausted_24h",
        leaseToken: null,
        leaseExpiresAt: null,
        updatedAt: stamp,
      })
      .where(
        and(
          eq(taskEffects.id, row.id),
          // Admission may drop a push-marked clock that no shared cause still carries.
          !external?.blocked && row.effectKind === "result_publish"
            ? effectExhaustionFilter(options, kinds)
            : eq(taskEffects.state, "pending"),
        ),
      )
      .returning();
    if (!settled) return { outcome: "lost_lease" };
    console.warn("[task-effect] retry_exhausted_24h", { ownerId: settled.id });
    await armDeadEffectRepair(tx, settled, options.now);
    await emitEffectFailureNotice(tx, settled, external?.blocked ? external : undefined);
    return { outcome: "applied" };
  };
  await settleCandidates(
    db,
    exhausted,
    deferred,
    "retry_exhaustion",
    settleExhausted,
    options.signal,
  );
}

function leaseEffectCandidatesQuery(
  db: AppDb | Tx,
  options: ClaimEffectsOptions,
  kinds: readonly TaskEffectKind[],
  failed: boolean,
  token: string,
) {
  const {
    clock,
    stamp,
    lane,
    externalAllowed,
    kindFilter,
    chatHoldFilter,
    publicationHoldFilter,
    idFilter,
    excludeFilter,
    routedKindFilter,
  } = claimFilters(options, kinds, true);
  // Without a probed failure the exhaustion fence reduces to "never failed"; a
  // row failing after the probe waits for the next call.
  const notExhausted = failed
    ? sql`NOT (${effectRetryExhaustedSql(options.now, kinds)})`
    : sql`retry_first_failed_at IS NULL`;
  const expiry = options.now
    ? sql`${clock} + (${EFFECT_LEASE_TTL_SECONDS} * interval '1 second')`
    : dbNowPlus(sql`(${EFFECT_LEASE_TTL_SECONDS} * interval '1 second')`);
  return db
    .update(taskEffects)
    .set({
      state: "leased",
      leaseToken: token,
      leaseExpiresAt: expiry,
      attempts: sql`${taskEffects.attempts} + 1`,
      attemptState: "claimed",
      dispatchedAt: null,
      updatedAt: stamp,
    })
    .where(
      sql`${taskEffects}.ctid = ANY(ARRAY(
      SELECT ctid
      FROM task_effects
      WHERE state = 'pending'
        AND available_at <= ${clock}
        AND ${effectiveEffectDueSql()} <= ${clock}
        AND ${notExhausted}
        AND ${externalAllowed}
        AND (${lane})
        ${kindFilter}
        ${routedKindFilter}
        ${chatHoldFilter}
        ${publicationHoldFilter}
        ${idFilter}
        ${excludeFilter}
      ORDER BY available_at, id
      FOR UPDATE SKIP LOCKED
      LIMIT ${options.limit}
    ))`,
    )
    .returning();
}

export function socketFreeEffectPlanCases(): PlanCase[] {
  const options = { lane: "db" as const, limit: 4, now: new Date() };
  const kinds = ["chat_mention_route", "result_document_apply"] as const;
  const selectiveOn = ["task_effects.available_at", "task_effects.retry_not_before"];
  return [
    {
      key: "socket-free-effects:probe",
      selectiveOn,
      build: () => effectClaimProbeSql(options, { futureInclusive: false, exclude: false }),
    },
    {
      key: "socket-free-effects:probe-exclude",
      selectiveOn,
      build: () =>
        effectClaimProbeSql(
          { ...options, excludeEffectIds: ["plan-effect"] },
          { futureInclusive: false, exclude: true },
        ),
    },
    {
      key: "socket-free-effects:external",
      selectiveOn,
      build: (db) => externalEffectCandidatesQuery(db, options, ["result_publish"]).getSQL(),
    },
    {
      key: "socket-free-effects:exhausted",
      selectiveOn,
      build: (db) => exhaustedEffectCandidatesQuery(db, options, kinds).getSQL(),
    },
    {
      key: "socket-free-effects:exhausted-recheck",
      selectiveOn: ["task_effects.id"],
      build: (db) => exhaustedEffectCandidatesQuery(db, options, kinds, "plan-effect").getSQL(),
    },
    ...[false, true].map((failed) => ({
      key: `socket-free-effects:lease:${failed ? "failed" : "fresh"}`,
      selectiveOn,
      build: (db: AppDb) =>
        leaseEffectCandidatesQuery(db, options, kinds, failed, "plan-token").getSQL(),
    })),
  ];
}

/**
 * Lease up to `limit` due effects in one atomic statement. The deadline fence
 * also covers effects beyond the bounded exhaustion settlement batch. Every
 * returned effect shares one expiry, so a caller that runs handlers one after
 * another leases one effect at a time (see `runEffectSweep`).
 */
export async function leaseEffects(
  db: AppDb,
  options: ClaimEffectsOptions,
  prepared?: PreparedEffectClaims,
): Promise<ClaimedTaskEffect[]> {
  options.signal?.throwIfAborted();
  if (!claimable(options)) return [];
  const claim: ClaimEffectsOptions = prepared?.deferred.size
    ? {
        ...options,
        excludeEffectIds: [...(options.excludeEffectIds ?? []), ...prepared.deferred],
      }
    : options;
  const probed =
    prepared?.probed && !options.excludeEffectIds?.length
      ? prepared.probed
      : await probeEffectClaims(db, claim, { futureInclusive: false, exclude: true });
  options.signal?.throwIfAborted();
  const kinds = probedKinds(probed);
  if (kinds.length === 0) return [];
  const token = ulid();
  const failed = probed.some((row) => row.failed);
  const lease = async (writer: AppDb | Tx): Promise<ClaimedTaskEffect[]> => {
    options.signal?.throwIfAborted();
    // Once the write starts, report every committed lease even if the caller times out.
    const rows = await leaseEffectCandidatesQuery(writer, claim, kinds, failed, token);
    return rows.filter(
      (row): row is ClaimedTaskEffect => row.leaseToken === token && isClaimedEffect(row),
    );
  };
  // One UPDATE is atomic on its own. Scheduler admission hooks lock the runtime
  // gates and re-assert the wakeup lease around it, so an admitted claim keeps
  // its transaction.
  return isSchedulerAdmitted(db) ? db.transaction((tx) => lease(tx)) : lease(db);
}

/**
 * Lease an effect armed earlier in the same transaction, so no other claimer
 * can take it between commit and its creator's inline run. The predicates
 * match `leaseEffects` for the `db` lane on a never-failed row; a row they
 * reject (not yet due, routed to a runtime, held, or awaiting external
 * admission) returns null and stays pending for an ordinary sweep.
 */
export async function leaseArmedEffectInTransaction(
  tx: Tx,
  effectId: string,
  knownKind?: TaskEffectKind,
): Promise<ClaimedTaskEffect | null> {
  const kind =
    knownKind ??
    (
      await tx
        .select({ kind: taskEffects.effectKind })
        .from(taskEffects)
        .where(and(eq(taskEffects.id, effectId), eq(taskEffects.state, "pending")))
        .limit(1)
    )[0]?.kind;
  if (!kind) return null;
  const { clock, stamp, lane, externalAllowed, chatHoldFilter, publicationHoldFilter } =
    claimFilters({ lane: "db", effectIds: [effectId], limit: 1 }, [kind], true);
  const token = ulid();
  const [row] = await tx
    .update(taskEffects)
    .set({
      state: "leased",
      leaseToken: token,
      leaseExpiresAt: dbNowPlus(sql`(${EFFECT_LEASE_TTL_SECONDS} * interval '1 second')`),
      attempts: sql`${taskEffects.attempts} + 1`,
      attemptState: "claimed",
      dispatchedAt: null,
      updatedAt: stamp,
    })
    .where(
      sql`${taskEffects.id} IN (
      SELECT id
      FROM task_effects
      WHERE id = ${effectId}
        ${knownKind ? sql`AND effect_kind = ${knownKind}` : sql``}
        AND state = 'pending'
        AND available_at <= ${clock}
        AND ${effectiveEffectDueSql()} <= ${clock}
        AND retry_first_failed_at IS NULL
        AND NOT ${claimExternalObservationSql()}
        AND ${externalAllowed}
        AND (${lane})
        ${chatHoldFilter}
        ${publicationHoldFilter}
      FOR UPDATE
    )`,
    )
    .returning();
  return row?.leaseToken === token && isClaimedEffect(row) ? row : null;
}
