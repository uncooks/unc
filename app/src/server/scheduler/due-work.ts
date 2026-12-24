import { runtimePlanCases } from "./runtime-plan-cases";
import type { Tx } from "@/server/task-state/tx";
import {
  dispatchIdleProbeTurn,
  idleClaimProbe,
  idleProbeScope,
  readIdleCandidate,
  sharesIdleProbeTurn,
  type IdleProbeScope,
  type IdleProbeTurn,
} from "./idle-claim-probe";
import { AsyncResource } from "node:async_hooks";
import { context, ROOT_CONTEXT } from "@opentelemetry/api";
import { runWithTickWatchdog } from "@/server/lib/tick-watchdog";
import { registerDueWorkColumn, registerDueWorkPoll, wakeDueWorkJobs } from "./due-work-poke";
import { claimGate, reportClaimError } from "./claim-gate";
import { externalMutationTransaction } from "@/server/external-failure/mutation-fence";
import {
  dueExternalClaimStateSql,
  dueExternalPolicySql,
  dueExternalSettlement,
} from "./due-external-policy";
import { compiledSql, type SqlArgs } from "@/server/db/compiled-sql";
import {
  externalFailureFromError,
  recordExternalFailure,
  externalRetryDecision,
  clearExternalFailureCause,
  type ExternalAdmission,
  type ExternalFailureReport,
} from "@/server/external-failure";
import { publicErrorMessage } from "@/server/public-error";
import { recordSpanError, withSpan } from "@/server/tracing";
import {
  getColumns,
  getTableName,
  sql,
  type InferSelectModel,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import { dbNow } from "@/server/db/sql-clock";
import { effectiveDueAtSql } from "@/server/db/effective-due";
import { retryAfterFailure, RETRY_GIVE_UP_MS } from "@/server/retry-policy";
import { dueWorkTime } from "./due-work-time";
import { withoutJit } from "@/server/db/jit";
import { dueOwnersClosedSql } from "./due-owner-liveness";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

export const DUE_WORK_CLAIM_WATCHDOG_MS = 30_000;
export const DUE_WORK_RUN_WATCHDOG_MS = 600_000;
const DUE_WORK_IDLE_POLL_CAP_MS = 8_000;

export const DUE_WORK_LEASE_MS = 60_000;

export interface DueLeaseColumns<T extends PgTable = PgTable> {
  table: T;
  idColumn: PgColumn;
  dueColumn: PgColumn;
  claimTokenColumn: PgColumn;
  claimUntilColumn: PgColumn;
  /**
   * Row lock for claim and completion. `tasks` descriptors use `TASK_ROW_LOCK`;
   * only retention, which deletes task data, locks a task row FOR UPDATE.
   */
  rowLock: DueRowLock;
}

export type DueRowLock = "update" | "no key update";

const dueRowLockSql = (lock: DueRowLock): SQL =>
  lock === "no key update" ? sql`FOR NO KEY UPDATE` : sql`FOR UPDATE`;

export interface DueRetryAssignment {
  column: PgColumn;
  value: SQL;
}

/** A due-row table's property keys, as `InferSelectModel` spells them. */
export type DueRowKey<T extends PgTable> = keyof InferSelectModel<T> & string;
/** The row a claim returns: the descriptor's `fields`, or every column. */
export type DueRow<T extends PgTable, K extends DueRowKey<T> = DueRowKey<T>> = Pick<
  InferSelectModel<T>,
  K
>;

export interface DueRowColumns<
  T extends PgTable = PgTable,
  K extends DueRowKey<T> = DueRowKey<T>,
> extends DueLeaseColumns<T> {
  /**
   * Columns the claim reloads for its job, by table property key. The lease
   * protocol's own columns (id, due, token, expiry, retry) are always added.
   * Without it the claim reloads the full row.
   */
  fields?: readonly K[];
  retryBaseMs?: number;
  retryCapMs?: number;
  retryAttemptsColumn: PgColumn;
  retryNotBeforeColumn: PgColumn;
  retryLastErrorColumn: PgColumn;
  retryFirstFailedAtColumn?: PgColumn;
  retryGaveUpAtColumn?: PgColumn;
  retryExhaustedAssignments?: (
    now: Date,
    options: { externalCauseBlocked: boolean },
  ) => readonly DueRetryAssignment[];
  /**
   * Exhaustion parks the row for this long and starts a fresh retry episode
   * instead of giving up, for work whose blockers can clear without new demand.
   */
  retryExhaustedRecheckMs?: number;
  /** Folded observations are not fresh pre-I/O admissions and never seed an attempt cache. */
  externalObservation?: SQL<boolean>;
  externalSuppressed?: SQL<boolean>;
  externalSettlement?: (db: AppDbOrTx, row: DueRow<T, K>, options: { now: Date }) => Promise<void>;
  externalAdmission?: (
    db: AppDbOrTx,
    row: DueRow<T, K>,
    options: { firstFailedAt: Date | null; now: Date },
  ) => Promise<ExternalAdmission | null>;
}

/** All producer demand respects the current retry episode. */
export function mergeDueDemandSql(
  due: SQL | PgColumn,
  demand: SQL,
  notBefore: SQL | PgColumn,
  gaveUpAt?: SQL | PgColumn,
): SQL {
  return sql`CASE WHEN ${gaveUpAt ?? sql`NULL::timestamptz`} IS NOT NULL
    THEN NULL::timestamptz ELSE greatest(least(${due}, ${demand}), ${notBefore}) END`;
}

export interface DueWorkClaimOptions {
  limit: number;
  now?: Date;
  onPartialError?: (error: Error) => void;
}

export interface ClaimDueRowsOptions<T extends PgTable, K extends DueRowKey<T> = DueRowKey<T>>
  extends DueRowColumns<T, K>, DueWorkClaimOptions {
  leaseMs?: number;
  extraPredicate?: SQL;
  lockedOwnersChecked?: true;
  signal?: AbortSignal;
}

const clockSql = (now?: Date): SQL => (now ? sql`${now}::timestamptz` : dbNow());

/** Today's claim input checks, at every entry point before a statement is looked up. */
function assertClaimInputs(limit: number, leaseMs: number | undefined): number {
  if (!Number.isInteger(limit) || limit <= 0) throw new RangeError("invalid due row claim limit");
  const lease = leaseMs ?? DUE_WORK_LEASE_MS;
  if (!Number.isFinite(lease) || lease <= 0) throw new RangeError("invalid due row lease");
  return lease;
}

/** The clock claim predicates and policy see: a poll's injected `now`, or the bound claim instant. */
export type DueClaimClock = Date | SQL | undefined;
/** Claim SQL: fixed, or built from the clock and the claim's variant. */
export type DueClaimSql = SQL | ((clock: DueClaimClock, variant: string) => SQL);

type ClaimShape = Pick<
  DueRowColumns,
  | "table"
  | "idColumn"
  | "dueColumn"
  | "claimTokenColumn"
  | "claimUntilColumn"
  | "retryNotBeforeColumn"
  | "retryGaveUpAtColumn"
  | "rowLock"
> & {
  extraPredicate?: DueClaimSql;
  lockedOwnersChecked?: true;
  externalObservation?: DueClaimSql;
  externalSuppressed?: DueClaimSql;
  limitOrderedRanges?: boolean;
  /** Filter selective due/expiry ranges directly; fence local settlements separately from locked work. */
  directRangeClaim?: boolean;
};

interface ClaimInputs {
  /** The claim instant as a `timestamptz` expression. */
  now: SQL;
  token: string | SQL;
  limit: number | SQL;
  leaseSecs: number | SQL;
  clock: DueClaimClock;
}

interface ClaimVariant {
  name: string;
  /** A settlement callback exists, so suppressed rows are returned for settling. */
  slow: boolean;
}

function hasOwnPart(shape: ClaimShape, key: keyof ClaimShape): boolean {
  return Object.hasOwn(shape, key);
}

/** Unclaimed work's due arm; keep its predicates implied by the expression index. */
export function effectiveDueReadySql(
  columns: {
    due: SQLWrapper;
    claimToken: SQLWrapper;
    retryNotBefore?: SQLWrapper;
    retryGaveUpAt?: SQLWrapper;
  },
  now: SQL,
): SQL {
  const { due, claimToken, retryNotBefore, retryGaveUpAt } = columns;
  // The redundant base ranges supply column statistics even when only one arm
  // of an OR implies the partial index predicate. Either clock can be selective.
  return sql`(${due} IS NOT NULL AND ${due} <= ${now}
    ${
      retryNotBefore
        ? sql`AND ${effectiveDueAtSql(due, retryNotBefore)} <= ${now}
              AND (${retryNotBefore} IS NULL OR ${retryNotBefore} <= ${now})`
        : sql``
    }
    AND ${claimToken} IS NULL
    ${retryGaveUpAt ? sql`AND ${retryGaveUpAt} IS NULL` : sql``})`;
}

/** Cheap negative witness. Admission, owner policy and lease fencing belong to the locked claim. */
export function dueRowCandidateQuery(
  columns: Pick<
    DueRowColumns,
    | "table"
    | "idColumn"
    | "dueColumn"
    | "claimTokenColumn"
    | "claimUntilColumn"
    | "retryNotBeforeColumn"
    | "retryGaveUpAtColumn"
  >,
  at?: Date,
  predicate?: SQL,
): SQL {
  const now = clockSql(at);
  const closed = predicate && dueOwnersClosedSql(getTableName(columns.table));
  const filter = predicate ? sql`AND (${predicate} ${closed ? sql`OR ${closed}` : sql``})` : sql``;
  const due = effectiveDueReadySql(
    {
      due: columns.dueColumn,
      claimToken: columns.claimTokenColumn,
      retryNotBefore: columns.retryNotBeforeColumn,
      retryGaveUpAt: columns.retryGaveUpAtColumn,
    },
    now,
  );
  // Order each LIMIT by its claim index: without column statistics an unordered
  // LIMIT can favor a heap scan that reads the entire history on a miss.
  return sql`SELECT 1 FROM (
    (SELECT 1 FROM ${columns.table} WHERE ${due} ${filter}
      ORDER BY ${effectiveDueAtSql(columns.dueColumn, columns.retryNotBeforeColumn)}, ${columns.idColumn} LIMIT 1)
    UNION ALL
    (SELECT 1 FROM ${columns.table} WHERE ${columns.claimUntilColumn} < ${now} ${filter}
      ORDER BY ${columns.claimUntilColumn} LIMIT 1)
  ) AS due_candidate LIMIT 1`;
}

/**
 * Shared claim builder. Parts the shape does not own come from the registered
 * external policy, built with `inputs.clock`; an owned part wins, as a spread did.
 */
function claimSql(shape: ClaimShape, inputs: ClaimInputs, variant: ClaimVariant): SQL {
  const part = (value: DueClaimSql | undefined) =>
    typeof value === "function" ? value(inputs.clock, variant.name) : value;
  const ownsObservation = hasOwnPart(shape, "externalObservation");
  const ownsSuppressed = hasOwnPart(shape, "externalSuppressed");
  const table = getTableName(shape.table);
  const state =
    !ownsObservation && !ownsSuppressed
      ? dueExternalClaimStateSql(table, shape.dueColumn.name, inputs.clock)
      : undefined;
  const registry =
    state || (ownsObservation && ownsSuppressed)
      ? undefined
      : dueExternalPolicySql(table, shape.dueColumn.name, inputs.clock);
  const statePolicy = state
    ? sql`CROSS JOIN LATERAL (SELECT ${state} AS state OFFSET 0) external_policy`
    : sql``;
  const observation = ownsObservation
    ? part(shape.externalObservation)
    : state
      ? sql`external_policy.state > 0`
      : registry?.externalObservation;
  const suppressed = ownsSuppressed
    ? part(shape.externalSuppressed)
    : state
      ? sql`external_policy.state = 2`
      : registry?.externalSuppressed;
  const extraPredicate = part(shape.extraPredicate);
  const { now, token, limit, leaseSecs } = inputs;
  // Rows whose owners all closed are claimed past any hold, then retired unrun.
  const ownersClosed = shape.lockedOwnersChecked
    ? null
    : dueOwnersClosedSql(getTableName(shape.table));
  const extra = extraPredicate
    ? ownersClosed
      ? sql`AND (owner_policy.closed OR (${extraPredicate}))`
      : sql`AND (${extraPredicate})`
    : sql``;
  const ownerPolicy = ownersClosed
    ? sql`CROSS JOIN LATERAL (SELECT ${ownersClosed} AS closed OFFSET 0) owner_policy`
    : sql``;
  const closed = ownersClosed ? sql`owner_policy.closed` : sql`false`;
  const due = effectiveDueReadySql(
    {
      due: shape.dueColumn,
      claimToken: shape.claimTokenColumn,
      retryNotBefore: shape.retryNotBeforeColumn,
      retryGaveUpAt: shape.retryGaveUpAtColumn,
    },
    now,
  );
  const expired = sql`(${shape.claimUntilColumn} IS NOT NULL AND ${shape.claimUntilColumn} < ${now})`;
  const ready = sql`(${due} OR ${expired})`;
  if (shape.directRangeClaim) {
    if (observation || ownersClosed || Boolean(suppressed) !== variant.slow)
      throw new Error("Unsupported direct range claim policy");
    const rows = sql`SELECT ${shape.table}.ctid AS tid, ${shape.idColumn} AS id, ${shape.dueColumn} AS original_due,
        ${expired} AS expired ${suppressed ? sql`, ${suppressed} AS suppressed` : sql``} FROM ${shape.table}
      WHERE ${ready} ${extra} ORDER BY original_due NULLS FIRST, id`;
    const lock = sql`${dueRowLockSql(shape.rowLock)} SKIP LOCKED`;
    return sql`WITH ${
      suppressed
        ? sql`eligible AS MATERIALIZED (${rows}), external_slow AS MATERIALIZED (
        SELECT id, original_due FROM eligible WHERE suppressed IS TRUE ORDER BY original_due NULLS FIRST, id LIMIT ${limit}),`
        : sql``
    }
      candidates AS MATERIALIZED (
      ${
        suppressed
          ? sql`SELECT e.* FROM eligible e CROSS JOIN LATERAL (
          SELECT ctid FROM ${shape.table} AS locked_owner WHERE locked_owner.${sql.identifier(shape.idColumn.name)} = e.id LIMIT 1 ${lock}
        ) locked WHERE e.suppressed IS FALSE AND locked.ctid = e.tid ORDER BY e.original_due NULLS FIRST, e.id LIMIT ${limit}`
          : sql`${rows} LIMIT ${limit} ${lock}`
      }
    ), claimed AS (
      UPDATE ${shape.table} SET ${sql.identifier(shape.claimTokenColumn.name)} = ${token},
        ${sql.identifier(shape.claimUntilColumn.name)} = ${now} + make_interval(secs => ${leaseSecs}),
        ${sql.identifier(shape.dueColumn.name)} = NULL
      WHERE ${shape.table}.ctid = ANY(ARRAY(SELECT tid FROM candidates))
      RETURNING ${shape.idColumn} AS id
    ) SELECT candidates.id, candidates.expired, true AS external_observation,
      false AS external_settlement, false AS owners_closed, original_due FROM candidates JOIN claimed USING(id)
      ${suppressed ? sql`UNION ALL SELECT id, false, true, true, false, original_due FROM external_slow` : sql``}
      ORDER BY original_due NULLS FIRST, id`;
  }
  const eligible = sql`${ready} ${extra}`;
  const unsuppressed = suppressed ? sql`AND NOT (${suppressed})` : sql``;
  const slow = suppressed && variant.slow;
  const limitOrderedRanges =
    shape.limitOrderedRanges && !suppressed && !observation && !ownersClosed;
  const effectiveDue = effectiveDueAtSql(shape.dueColumn, shape.retryNotBeforeColumn);
  // In the bounded arm the indexed clock already implies the component ranges.
  // Re-estimating the same range on every component can cost out the ordered seek.
  const discoveryDue = limitOrderedRanges
    ? sql`${shape.dueColumn} IS NOT NULL AND ${effectiveDue} <= ${now}
      AND ${shape.claimTokenColumn} IS NULL
      ${shape.retryGaveUpAtColumn ? sql`AND ${shape.retryGaveUpAtColumn} IS NULL` : sql``}`
    : due;
  const rangeFilter = limitOrderedRanges ? extra : sql``;
  const rangeLimit = limitOrderedRanges
    ? sql`LIMIT ${limit} ${dueRowLockSql(shape.rowLock)} SKIP LOCKED`
    : sql``;
  const witness = sql`${shape.table}.ctid AS row_tid,
    ${shape.dueColumn} AS original_due, ${shape.idColumn} AS id`;
  const freshRange = sql`SELECT ${witness} FROM ${shape.table}
    WHERE ${discoveryDue} AND ${expired} IS NOT TRUE ${rangeFilter}
    ORDER BY ${effectiveDue}, ${shape.idColumn}
    ${rangeLimit}`;
  const expiredRange = sql`SELECT ${witness} FROM ${shape.table}
    WHERE ${expired} ${rangeFilter}
    ORDER BY ${shape.claimUntilColumn}
    ${rangeLimit}`;
  // An overlapping row belongs only to the expired arm. The independent path
  // carries the lease state from its locked arm; other jobs recheck after sorting.
  const work = sql`(
    SELECT row_tid, original_due, id${limitOrderedRanges ? sql`, expired` : sql``} FROM (
      ${limitOrderedRanges ? sql`SELECT row_tid, original_due, id, false AS expired FROM fresh_range` : sql`(${freshRange})`}
      UNION ALL
      ${limitOrderedRanges ? sql`SELECT row_tid, original_due, id, true AS expired FROM expired_range` : sql`(${expiredRange})`}
    ) AS ranges
    ORDER BY original_due ASC NULLS FIRST, id
    OFFSET 0
  ) AS work`;
  // A policy decision belongs to an exact MVCC tuple. The ordered CTE can be
  // consumed by both limits without repeating eligibility and suppression
  // SQL. The fast arm still locks and rechecks that tuple, never its successor.
  const classify = slow
    ? sql`eligible_work AS MATERIALIZED (
      SELECT work.row_tid, work.original_due, work.id,
        exact.suppressed, exact.owners_closed${state ? sql`, exact.external_observation` : sql``}
      FROM ${work}
      CROSS JOIN LATERAL (
        SELECT ${suppressed} AS suppressed, ${closed} AS owners_closed
          ${state ? sql`, ${observation} AS external_observation` : sql``}
        FROM ${shape.table}
        ${ownerPolicy}
        ${statePolicy}
        WHERE ${shape.table}.ctid = work.row_tid AND (SELECT (${eligible})) IS TRUE
        LIMIT 1
      ) exact
      ORDER BY work.original_due ASC NULLS FIRST, work.id
    ),`
    : sql``;
  // SKIP LOCKED may pass any number of held rows, but each locking read has a
  // limit. Keep the scalar recheck separate from TID selection for the write.
  return sql`
      WITH ${
        limitOrderedRanges
          ? sql`fresh_range AS MATERIALIZED (${freshRange}), expired_range AS MATERIALIZED (${expiredRange}),`
          : sql``
      } ${classify} candidates AS MATERIALIZED (${
        limitOrderedRanges
          ? sql`SELECT row_tid AS candidate_ctid, id, original_due, expired,
            true AS external_observation, false AS owners_closed
            FROM ${work} ORDER BY original_due ASC NULLS FIRST, id LIMIT ${limit}`
          : sql`
        SELECT candidate.*
        FROM ${slow ? sql`eligible_work AS work` : work}
        CROSS JOIN LATERAL (
          SELECT ${shape.table}.ctid AS candidate_ctid,
            ${shape.idColumn} AS id, ${shape.dueColumn} AS original_due,
            (${shape.claimUntilColumn} < ${now}) AS expired,
            ${slow && state ? sql`work.external_observation` : (observation ?? sql`true`)} AS external_observation,
            ${slow ? sql`work.owners_closed` : closed} AS owners_closed
          FROM ${shape.table}
          ${slow ? sql`` : sql`${ownerPolicy} ${statePolicy}`}
          WHERE ${shape.table}.ctid = work.row_tid
            AND (SELECT (${slow ? sql`${ready} AND work.suppressed IS FALSE` : sql`${eligible} ${unsuppressed}`})) IS TRUE
          LIMIT 1 ${dueRowLockSql(shape.rowLock)} OF ${shape.table} SKIP LOCKED
        ) AS candidate
        WHERE candidate.candidate_ctid = work.row_tid
        ORDER BY work.original_due ASC NULLS FIRST, work.id
        LIMIT ${limit}`
      }), claimed AS (
        UPDATE ${shape.table}
        SET ${sql.identifier(shape.claimTokenColumn.name)} = ${token},
            ${sql.identifier(shape.claimUntilColumn.name)} = ${now} + make_interval(secs => ${leaseSecs}),
            ${sql.identifier(shape.dueColumn.name)} = NULL
        WHERE ${shape.table}.ctid = ANY(ARRAY(SELECT candidate_ctid FROM candidates))
          AND (SELECT (${ready})) IS TRUE
        RETURNING ${shape.idColumn} AS id
      ) ${
        slow
          ? sql`, external_slow AS MATERIALIZED (
        SELECT work.id, work.original_due
        FROM eligible_work AS work
        WHERE work.suppressed IS TRUE
        ORDER BY work.original_due ASC NULLS FIRST, work.id
        LIMIT ${limit}
      )`
          : sql``
      }
      SELECT claimed.id, candidates.expired, candidates.external_observation,
        false AS external_settlement, candidates.owners_closed, candidates.original_due
      FROM claimed INNER JOIN candidates ON candidates.id = claimed.id
      ${slow ? sql`UNION ALL SELECT id, false, true, true, false, original_due FROM external_slow` : sql``}
      ORDER BY original_due ASC NULLS FIRST, id
    `;
}

function settlementOf<T extends PgTable, K extends DueRowKey<T>>(
  shape: Pick<DueRowColumns<T, K>, "table" | "dueColumn" | "externalSettlement">,
): DueRowColumns<T, K>["externalSettlement"] {
  return Object.hasOwn(shape, "externalSettlement")
    ? shape.externalSettlement
    : dueExternalSettlement(getTableName(shape.table), shape.dueColumn.name);
}

/** Full modifying claim statement, shared by execution and PostgreSQL plan checks. */
export function claimDueRowsQuery<T extends PgTable, K extends DueRowKey<T>>(
  options: ClaimDueRowsOptions<T, K>,
  at: Date | undefined = options.now,
): SQL {
  const leaseMs = assertClaimInputs(options.limit, options.leaseMs);
  return claimSql(
    options,
    {
      now: clockSql(at),
      token: ulid(),
      limit: options.limit,
      leaseSecs: leaseMs / 1000,
      clock: options.now,
    },
    { name: "", slow: settlementOf(options) !== undefined },
  );
}

export interface DueClaimDefinition<
  T extends PgTable = PgTable,
  K extends DueRowKey<T> = DueRowKey<T>,
> extends Omit<DueRowColumns<T, K>, "externalObservation" | "externalSuppressed"> {
  /** Names the compiled statement in verification errors. */
  name: string;
  extraPredicate?: DueClaimSql;
  externalObservation?: DueClaimSql;
  externalSuppressed?: DueClaimSql;
  /** Include the extra predicate in idle range discovery when it has a verified selective plan. */
  probeExtraPredicate?: boolean;
  /** Independent rows may lock up to one poll's limit from each index range. */
  limitOrderedRanges?: boolean;
  /** Filter selective due/expiry ranges directly; fence local settlements separately from locked work. */
  directRangeClaim?: boolean;
  /** Process state that changes the statement's structure, read once per poll. */
  variant?: () => string;
  /**
   * What predicates and policy see as their clock. `"poll"`: the poll's
   * `now`, undefined in production, so their SQL is constant. `"claim"`: the
   * claim instant, bound like the statement's own clock.
   */
  clockBinding?: "poll" | "claim";
}

export interface DueClaimPollOptions extends DueWorkClaimOptions {
  signal?: AbortSignal;
  /** A job can coalesce unleased, recheckable settlement batches across polls. */
  handleSettlements?: (settle: (root: AppDb) => Promise<void>, hasLeases: boolean) => Promise<void>;
  leaseMs?: number;
}

/** A job's claim statement, compiled once per variant and dialect. */
export class DueClaim<T extends PgTable = PgTable, K extends DueRowKey<T> = DueRowKey<T>> {
  readonly columns: DueRowColumns<T, K>;
  private readonly binding: "poll" | "claim";
  private readonly compiled: (
    db: AppDbOrTx,
    variant: ClaimVariant,
    values: Partial<{ at: Date; token: string; limit: number; leaseSecs: number }>,
  ) => SQL;

  constructor(readonly definition: DueClaimDefinition<T, K>) {
    registerDueWorkColumn(definition.dueColumn, definition.name);
    const columns: Partial<DueClaimDefinition<T, K>> = { ...definition };
    delete columns.name;
    delete columns.extraPredicate;
    delete columns.externalObservation;
    delete columns.externalSuppressed;
    delete columns.limitOrderedRanges;
    delete columns.directRangeClaim;
    delete columns.probeExtraPredicate;
    delete columns.variant;
    delete columns.clockBinding;
    // Only the claim parts were removed; the rest is the definition's columns.
    this.columns = columns as DueRowColumns<T, K>;
    this.binding = definition.clockBinding ?? "poll";
    const binding = this.binding;
    this.compiled = compiledSql(
      `due claim ${definition.name}`,
      (
        variant: ClaimVariant,
        args: SqlArgs<{ at: Date; token: string; limit: number; leaseSecs: number }>,
      ) => {
        const now = sql`${args.at}::timestamptz`;
        return claimSql(
          definition,
          {
            now,
            token: args.token,
            limit: args.limit,
            leaseSecs: args.leaseSecs,
            clock: binding === "claim" ? now : undefined,
          },
          variant,
        );
      },
      (variant) => `${variant.name}|${variant.slow ? "slow" : "plain"}`,
    );
  }

  /**
   * The claim statement for the claim instant `at`. Compiled unless a `"poll"`
   * claim runs with an injected `now`, which predicates and policy then see.
   */
  query(db: AppDbOrTx, options: DueClaimPollOptions & { at: Date }): SQL {
    return this.queryForVariant(db, options, this.definition.variant?.() ?? "");
  }

  private queryForVariant(
    db: AppDbOrTx,
    options: DueClaimPollOptions & { at: Date },
    name: string,
  ): SQL {
    const leaseSecs = assertClaimInputs(options.limit, options.leaseMs) / 1000;
    const variant: ClaimVariant = {
      name,
      slow: settlementOf(this.definition) !== undefined,
    };
    if (this.binding === "claim" || options.now === undefined)
      return this.compiled(db, variant, {
        at: options.at,
        token: ulid(),
        limit: options.limit,
        leaseSecs,
      });
    return claimSql(
      this.definition,
      {
        now: sql`${options.at}::timestamptz`,
        token: ulid(),
        limit: options.limit,
        leaseSecs,
        clock: options.now,
      },
      variant,
    );
  }

  async idleMiss(db: AppDbOrTx, now?: Date) {
    if (!idleClaimProbe(db)) return false;
    return !(await hasDueRowCandidate(db, this.candidate(now)));
  }

  private candidate(now?: Date) {
    const predicate = this.definition.probeExtraPredicate
      ? this.definition.extraPredicate
      : undefined;
    return dueRowCandidateQuery(
      this.columns,
      now,
      typeof predicate === "function"
        ? predicate(now, this.definition.variant?.() ?? "")
        : predicate,
    );
  }

  planCases(
    options: { limit?: number; leaseMs?: number; variants?: readonly string[] } = {},
  ): PlanCase[] {
    const { table, dueColumn, claimUntilColumn } = this.definition;
    const relation = getTableName(table);
    return [
      ...(options.variants ?? [this.definition.variant?.() ?? ""]).map((variant): PlanCase => ({
        key: `${this.definition.name}:claim${variant ? `:${variant}` : ""}`,
        selectiveOn: [
          `${relation}.${dueColumn.name}`,
          `${relation}.${claimUntilColumn.name}`,
          ...(this.definition.directRangeClaim && settlementOf(this.definition)
            ? [`${relation}@locked_owner.${this.definition.idColumn.name}`]
            : []),
        ],
        build: (db) =>
          this.queryForVariant(
            db,
            { at: new Date(), limit: options.limit ?? 4, leaseMs: options.leaseMs },
            variant,
          ),
      })),
      {
        key: `${this.definition.name}:candidate`,
        selectiveOn: [`${relation}.${dueColumn.name}`, `${relation}.${claimUntilColumn.name}`],
        build: () => this.candidate(),
      },
    ];
  }
}

function hasDueRowCandidate(db: AppDbOrTx, candidate: SQL): Promise<boolean> {
  return readIdleCandidate(db, candidate, async () => {
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- candidate only reads the two due ranges.
    return (await db.execute(candidate)).rows.length > 0;
  });
}

/** Created once per job: the compiled statement cache lives on the claim. */
export function defineDueClaim<T extends PgTable, K extends DueRowKey<T> = DueRowKey<T>>(
  definition: DueClaimDefinition<T, K>,
): DueClaim<T, K> {
  return new DueClaim(definition);
}

/** Claim independent rows in one statement; a producer may set due again while they run. */
export async function claimDueRows<T extends PgTable, K extends DueRowKey<T> = DueRowKey<T>>(
  db: AppDbOrTx,
  options: ClaimDueRowsOptions<T, K>,
): Promise<DueRow<T, K>[]>;
/** Claim through a job's compiled `DueClaim`. */
export async function claimDueRows<T extends PgTable, K extends DueRowKey<T> = DueRowKey<T>>(
  db: AppDbOrTx,
  claim: DueClaim<T, K>,
  options: DueClaimPollOptions,
): Promise<DueRow<T, K>[]>;
export async function claimDueRows<T extends PgTable, K extends DueRowKey<T>>(
  db: AppDbOrTx,
  source: ClaimDueRowsOptions<T, K> | DueClaim<T, K>,
  poll?: DueClaimPollOptions,
): Promise<DueRow<T, K>[]> {
  if (source instanceof DueClaim) {
    if (!poll) throw new TypeError("due claim poll options missing");
    poll.signal?.throwIfAborted();
    assertClaimInputs(poll.limit, poll.leaseMs);
    if (await source.idleMiss(db, poll.now)) return [];
    return claimRows(
      db,
      source.columns,
      poll.now,
      (tx, at) => source.query(tx, { ...poll, at }),
      poll.handleSettlements,
      poll.signal,
      poll.onPartialError,
    );
  }
  source.signal?.throwIfAborted();
  assertClaimInputs(source.limit, source.leaseMs);
  if (
    idleClaimProbe(db) &&
    !(await hasDueRowCandidate(db, dueRowCandidateQuery(source, source.now)))
  )
    return [];
  return claimRows(
    db,
    source,
    source.now,
    (_tx, at) => claimDueRowsQuery(source, at),
    undefined,
    source.signal,
    source.onPartialError,
  );
}

/** Property key of `column` in `table`. */
function columnKey(table: PgTable, column: PgColumn): string {
  const key = Object.entries(getColumns(table)).find(([, col]) => col === column)?.[0];
  if (key === undefined) throw new Error("due-work column does not belong to table");
  return key;
}

interface ReloadSelection {
  protocol: readonly (PgColumn | undefined)[];
  selection: Record<string, PgColumn>;
}
const reloadSelections = new WeakMap<readonly string[], ReloadSelection[]>();

/**
 * The claim reload's select map: the descriptor's `fields` plus every lease
 * protocol column, or `undefined` for the full row. Cached per `fields` array
 * and protocol column set, since descriptors may share one field list.
 */
function reloadSelection(
  options: DueRowColumns<PgTable, string>,
): Record<string, PgColumn> | undefined {
  const fields = options.fields;
  if (fields === undefined) return undefined;
  const protocol = [
    options.idColumn,
    options.dueColumn,
    options.claimTokenColumn,
    options.claimUntilColumn,
    options.retryAttemptsColumn,
    options.retryNotBeforeColumn,
    options.retryLastErrorColumn,
    options.retryFirstFailedAtColumn,
    options.retryGaveUpAtColumn,
  ];
  const entries = reloadSelections.get(fields) ?? [];
  const cached = entries.find((entry) =>
    entry.protocol.every((column, index) => column === protocol[index]),
  );
  if (cached) return cached.selection;
  const columns = getColumns(options.table) as Record<string, PgColumn>;
  const selection: Record<string, PgColumn> = {};
  for (const key of [
    ...protocol.flatMap((column) => (column ? [columnKey(options.table, column)] : [])),
    ...fields,
  ]) {
    const column = columns[key];
    if (!column) throw new Error(`due-work field "${key}" does not belong to table`);
    selection[key] = column;
  }
  reloadSelections.set(fields, [...entries, { protocol, selection }]);
  return selection;
}

async function claimRows<T extends PgTable, K extends DueRowKey<T>>(
  db: AppDbOrTx,
  options: DueRowColumns<T, K>,
  now: Date | undefined,
  statement: (tx: AppDbOrTx, at: Date) => SQL,
  handleSettlements?: DueClaimPollOptions["handleSettlements"],
  signal?: AbortSignal,
  onPartialError?: DueWorkClaimOptions["onPartialError"],
): Promise<DueRow<T, K>[]> {
  signal?.throwIfAborted();
  const settlement = settlementOf(options);
  const claimedBatch = await withoutJit(db, async (tx) => {
    const at = await dueWorkTime(tx, now);
    signal?.throwIfAborted();
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Generic claims write only scheduler due/token/expiry metadata supplied by the job descriptor.
    const result = await tx.execute(statement(tx, at));
    signal?.throwIfAborted();
    const claims = result.rows as {
      id: string | number;
      expired: boolean;
      external_observation: boolean;
      external_settlement: boolean;
      owners_closed: boolean;
    }[];
    const ids = claims.map((row) => row.id);
    if (ids.length === 0) return { runnable: [], settlements: [], at };
    const table: PgTable = options.table;
    const selection = reloadSelection(options as DueRowColumns<PgTable, string>);
    const claimed = sql`${options.idColumn} IN (${sql.join(
      ids.map((id) => sql`${id}`),
      sql`, `,
    )})`;
    const rows: InferSelectModel<PgTable>[] = selection
      ? await tx.select(selection).from(table).where(claimed)
      : await tx.select().from(table).where(claimed);
    const idKey = columnKey(table, options.idColumn);
    const byId = new Map(rows.map((row) => [String(row[idKey]), row]));
    const runnable: DueRow<T, K>[] = [];
    const settlements: DueRow<T, K>[] = [];
    for (const {
      id,
      expired,
      external_observation,
      external_settlement,
      owners_closed,
    } of claims) {
      const row = byId.get(String(id));
      if (row === undefined) throw new Error("claimed due-work row disappeared in its transaction");
      if (external_settlement) {
        settlements.push(row as DueRow<T, K>);
        continue;
      }
      const value = (column: PgColumn) => row[columnKey(table, column)];
      if (owners_closed) {
        // Demand that outlived every owner task ends here: no run, no re-arm. Only the
        // claim is released; retry metadata stays, so an exhaustion fence survives re-arming.
        // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Token-fenced release of a scheduler claim.
        await tx.execute(sql`UPDATE ${options.table}
          SET ${sql.identifier(options.claimTokenColumn.name)} = NULL,
            ${sql.identifier(options.claimUntilColumn.name)} = NULL
          WHERE ${options.idColumn} = ${id}
            AND ${options.claimTokenColumn} = ${String(value(options.claimTokenColumn))}`);
        continue;
      }
      const first = options.retryFirstFailedAtColumn
        ? (value(options.retryFirstFailedAtColumn) as Date | null)
        : null;
      const admission = external_observation
        ? await options.externalAdmission?.(tx, row as DueRow<T, K>, {
            firstFailedAt: first,
            now: at,
          })
        : null;
      if (
        admission?.blocked ||
        expired ||
        (first && at.getTime() >= first.getTime() + RETRY_GIVE_UP_MS)
      ) {
        await completeDueRow(tx, {
          ...options,
          id,
          token: String(value(options.claimTokenColumn)),
          now: at,
          outcome: {
            retryable: expired ? "lease_expired" : "retry_exhausted_24h",
            ...(admission?.blocked
              ? {
                  external: {
                    admission,
                    failure: {
                      disposition: "access" as const,
                      errorClass: "retry_exhausted_24h",
                      httpStatus: null,
                      message: "External retries exhausted",
                      hint: null,
                    },
                  },
                }
              : {}),
          },
        });
      } else runnable.push(row as DueRow<T, K>);
    }
    signal?.throwIfAborted();
    return { runnable, settlements, at };
  });
  // No lease is assigned to filtered candidates; their owner-prefix settler rechecks current state.
  if (settlement && claimedBatch.settlements.length) {
    const settle = async (owner: AppDbOrTx) => {
      for (const row of claimedBatch.settlements) {
        if (signal?.aborted) return;
        await settlement(owner, row, { now: claimedBatch.at });
      }
    };
    try {
      if (handleSettlements) await handleSettlements(settle, claimedBatch.runnable.length > 0);
      else await settle(db);
      // oxlint-disable-next-line unc/no-swallowed-tx-catch -- Only return partial rows when the root claim transaction has committed.
    } catch (error) {
      if (!("$client" in db) || !claimedBatch.runnable.length) throw error;
      reportClaimError(
        onPartialError ??
          ((cause) => {
            console.error("[due-work] partial claim:", cause);
          }),
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }
  return claimedBatch.runnable;
}

/** Extend only a live claim; expiry or a replaced token cannot regain ownership. */
export async function renewDueRowLease<T extends PgTable>(
  db: AppDbOrTx,
  columns: DueLeaseColumns<T>,
  id: string | number,
  token: string,
  leaseMs = DUE_WORK_LEASE_MS,
  now?: Date,
): Promise<boolean> {
  if (!Number.isFinite(leaseMs) || leaseMs <= 0) throw new RangeError("invalid due row lease");
  const clock = clockSql(now);
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Renewal changes only the current live job lease expiry.
  const result = await db.execute(sql`
    UPDATE ${columns.table}
    SET ${sql.identifier(columns.claimUntilColumn.name)} = greatest(${columns.claimUntilColumn}, ${clock} + make_interval(secs => ${leaseMs / 1000}))
    WHERE ${columns.idColumn} = ${id} AND ${columns.claimTokenColumn} = ${token}
      AND ${columns.claimUntilColumn} > ${clock}
    RETURNING ${columns.idColumn} AS id
  `);
  return result.rows.length > 0;
}

/** Token-fenced completion reads state and the DB clock under the owner lock. */
export async function completeDueRow<T extends PgTable>(
  db: AppDbOrTx,
  options: DueRowColumns<T> & {
    id: string | number;
    token: string;
    /** If the owner is busy, leave the claim untouched for lease-expiry retry. */
    ownerLock?: "skip";
    outcome?: DueWorkOutcome;
    nextDueAt?: Date | null;
    failed?: boolean;
    error?: Error;
    now?: Date;
  },
): Promise<boolean> {
  const run = async (tx: AppDbOrTx): Promise<boolean> => {
    const offered: DueWorkOutcome =
      options.outcome ??
      (options.failed
        ? { retryable: options.error ? publicErrorMessage(options.error) : "execution_failed" }
        : { next: options.nextDueAt ?? null });
    let replacement: DueWorkOutcome | null = null;
    if (offered.fenceExternal) {
      if ("$client" in tx) throw new Error("Expected completion transaction");
      replacement = await offered.fenceExternal(tx);
    }
    const outcome = replacement ?? offered;
    const locked = await tx.execute<{
      attempts: number;
      first: string | null;
      gave_up: string | null;
    }>(sql`SELECT ${options.retryAttemptsColumn} AS attempts,
      ${options.retryFirstFailedAtColumn ?? sql`NULL::timestamptz`} AS first,
      ${options.retryGaveUpAtColumn ?? sql`NULL::timestamptz`} AS gave_up
      FROM ${options.table} WHERE ${options.idColumn} = ${options.id}
      AND ${options.claimTokenColumn} = ${options.token} ${dueRowLockSql(options.rowLock)}
      ${options.ownerLock === "skip" ? sql`SKIP LOCKED` : sql``}`);
    const state = locked.rows[0];
    if (!state) return false;
    const now = await dueWorkTime(tx, options.now);
    const failed = "retryable" in outcome;
    if (failed && outcome.recheckAfterMs !== undefined) {
      // Local refusal delays pending demand while preserving the owner's retry episode.
      const gate = sql`greatest(${options.retryNotBeforeColumn}, ${new Date(now.getTime() + outcome.recheckAfterMs)}::timestamptz)`;
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Token-fenced recheck of pending scheduler work.
      const released = await tx.execute(sql`UPDATE ${options.table} SET
        ${sql.identifier(options.claimTokenColumn.name)} = NULL,
        ${sql.identifier(options.claimUntilColumn.name)} = NULL,
        ${sql.identifier(options.retryLastErrorColumn.name)} = ${outcome.retryable},
        ${sql.identifier(options.retryNotBeforeColumn.name)} = ${gate},
        ${sql.identifier(options.dueColumn.name)} = CASE WHEN ${options.dueColumn} IS NOT NULL THEN greatest(${options.dueColumn}, ${gate}) END
        WHERE ${options.idColumn} = ${options.id} AND ${options.claimTokenColumn} = ${options.token}
        RETURNING ${options.idColumn} AS id`);
      return released.rows.length > 0;
    }
    const cause =
      failed && outcome.external
        ? await recordExternalFailure(tx, outcome.external, {
            now,
            firstFailedAt: outcome.external.admission.firstFailedAt,
          })
        : null;
    if (!failed && outcome.externalSuccess?.observedFailure)
      await clearExternalFailureCause(tx, outcome.externalSuccess, now);
    for (const success of outcome.externalSuccesses ?? [])
      if (success.observedFailure) await clearExternalFailureCause(tx, success, now);
    const attempt =
      failed && outcome.external && outcome.external.failure.disposition !== "unknown"
        ? externalRetryDecision(
            {
              attempts: state.attempts,
              firstFailedAt: ["access", "transient"].includes(outcome.external.failure.disposition)
                ? outcome.external.admission.firstFailedAt
                : state.first
                  ? new Date(state.first)
                  : null,
            },
            outcome.external,
            cause,
            now,
          )
        : failed
          ? retryAfterFailure(
              {
                attempts: state.attempts,
                firstFailedAt: state.first ? new Date(state.first) : null,
              },
              now,
              {
                giveUp: Boolean(options.retryGaveUpAtColumn),
                retryBaseMs: options.retryBaseMs,
                retryCapMs: options.retryCapMs,
              },
            )
          : null;
    const exhausted = Boolean(attempt?.gaveUpAt);
    const recheckMs =
      exhausted && !(failed && outcome.external) ? options.retryExhaustedRecheckMs : undefined;
    const retry =
      attempt && recheckMs !== undefined
        ? {
            attempts: 0,
            firstFailedAt: null,
            notBefore: new Date(now.getTime() + recheckMs),
            gaveUpAt: null,
          }
        : attempt;
    const externalCauseBlocked =
      Boolean(cause?.blockedAt) || (failed && outcome.external?.admission.blocked === true);
    const lastError = failed
      ? recheckMs !== undefined
        ? "retry_exhausted_24h"
        : externalCauseBlocked
          ? "external_cause_blocked"
          : outcome.retryable
      : null;
    const next = retry?.notBefore ?? (!failed && outcome.next ? outcome.next : null);
    const stamp = (date: Date | null): SQL =>
      date ? sql`${date}::timestamptz` : sql`NULL::timestamptz`;
    const preserve = !failed && outcome.preserveRetry;
    const assignments = [
      sql`${sql.identifier(options.dueColumn.name)} = ${
        retry?.gaveUpAt
          ? sql`NULL::timestamptz`
          : failed
            ? mergeDueDemandSql(options.dueColumn, stamp(next), stamp(retry?.notBefore ?? null))
            : preserve
              ? mergeDueDemandSql(
                  options.dueColumn,
                  stamp(next),
                  options.retryNotBeforeColumn,
                  options.retryGaveUpAtColumn,
                )
              : sql`least(${options.dueColumn}, ${stamp(next)})`
      }`,
      sql`${sql.identifier(options.claimTokenColumn.name)} = NULL`,
      sql`${sql.identifier(options.claimUntilColumn.name)} = NULL`,
      sql`${sql.identifier(options.retryAttemptsColumn.name)} = ${preserve ? options.retryAttemptsColumn : sql`${retry?.attempts ?? 0}`}`,
      sql`${sql.identifier(options.retryNotBeforeColumn.name)} = ${preserve ? options.retryNotBeforeColumn : stamp(retry?.notBefore ?? null)}`,
      sql`${sql.identifier(options.retryLastErrorColumn.name)} = ${preserve ? options.retryLastErrorColumn : sql`${lastError}`}`,
    ];
    if (options.retryFirstFailedAtColumn)
      assignments.push(
        sql`${sql.identifier(options.retryFirstFailedAtColumn.name)} = ${preserve ? options.retryFirstFailedAtColumn : stamp(retry?.firstFailedAt ?? null)}`,
      );
    if (options.retryGaveUpAtColumn)
      assignments.push(
        sql`${sql.identifier(options.retryGaveUpAtColumn.name)} = ${preserve ? options.retryGaveUpAtColumn : stamp(retry?.gaveUpAt ?? null)}`,
      );
    if (exhausted) {
      for (const extra of options.retryExhaustedAssignments?.(now, {
        externalCauseBlocked,
      }) ?? [])
        assignments.push(sql`${sql.identifier(extra.column.name)} = ${extra.value}`);
    }
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Completion writes token-fenced scheduler retry metadata and descriptor exhaustion settlements.
    const result = await tx.execute(sql`UPDATE ${options.table}
      SET ${sql.join(assignments, sql`, `)}
      WHERE ${options.idColumn} = ${options.id} AND ${options.claimTokenColumn} = ${options.token}
      RETURNING ${options.idColumn} AS id`);
    if (result.rows.length && exhausted && !state.gave_up)
      console.warn("[due-work]", {
        job: options.dueColumn.name,
        ownerId: options.id,
        reason: "retry_exhausted_24h",
      });
    return result.rows.length > 0;
  };
  return "$client" in db ? externalMutationTransaction(db, run) : run(db);
}

export type DueWorkOutcome = {
  /** Lock external authority before the owner. A replacement discards stale evidence. */
  fenceExternal?: (tx: Tx) => Promise<DueWorkOutcome | null>;
} & (
  | {
      next: Date | null;
      preserveRetry?: boolean;
      externalSuccess?: ExternalAdmission;
      externalSuccesses?: ExternalAdmission[];
    }
  | {
      retryable: string;
      recheckAfterMs?: number;
      error?: Error;
      external?: ExternalFailureReport;
      externalSuccesses?: ExternalAdmission[];
    }
);

/** Adapts successful policy deadlines at the registration boundary. */
export function dueWorkOutcome(value: DueWorkOutcome | Date | null | undefined): DueWorkOutcome {
  return value instanceof Date || value == null ? { next: value ?? null } : value;
}

function dueWorkOwnerId(item: object): string | number | undefined {
  if ("id" in item && (typeof item.id === "string" || typeof item.id === "number")) return item.id;
  if ("documentId" in item && typeof item.documentId === "string") return item.documentId;
  if ("bindingId" in item && typeof item.bindingId === "string") return item.bindingId;
  if ("binding" in item && item.binding !== null && typeof item.binding === "object")
    return dueWorkOwnerId(item.binding);
  if ("row" in item && item.row !== null && typeof item.row === "object")
    return dueWorkOwnerId(item.row);
  if ("effect" in item && item.effect !== null && typeof item.effect === "object")
    return dueWorkOwnerId(item.effect);
  if ("intent" in item && item.intent !== null && typeof item.intent === "object")
    return dueWorkOwnerId(item.intent);
  if ("taskId" in item && typeof item.taskId === "string") return item.taskId;
  return undefined;
}

/** Batch, timers and fixture drivers use the same run-plus-complete protocol. */
export async function executeDueWorkItem<T>(
  job: DueWorkJob<T>,
  item: T,
  onFailure?: (error: Error) => void,
): Promise<DueWorkOutcome> {
  return runWithTickWatchdog(
    { name: `due-work run ${job.name}`, deadlineMs: job.runWatchdogMs ?? DUE_WORK_RUN_WATCHDOG_MS },
    (signal) =>
      withSpan(
        "scheduler.due_work.execute",
        {
          "job.name": job.name,
          "owner.id":
            typeof item === "string" || typeof item === "number"
              ? item
              : item !== null && typeof item === "object"
                ? (dueWorkOwnerId(item) ?? job.name)
                : job.name,
        },
        async (span) => {
          let outcome: DueWorkOutcome;
          try {
            outcome = await job.run(item, signal);
          } catch (error) {
            const cause = error instanceof Error ? error : new Error(String(error));
            outcome = {
              retryable: publicErrorMessage(cause),
              error: cause,
              external: externalFailureFromError(cause),
            };
          }
          signal.throwIfAborted();
          if ("retryable" in outcome) {
            span.setAttribute("retryable", true);
            recordSpanError(span, outcome.error ?? new Error(outcome.retryable));
            if (outcome.error) onFailure?.(outcome.error);
          }
          await job.complete(item, outcome);
          return outcome;
        },
      ),
  );
}

export interface PlanCase {
  key: string;
  build: (db: AppDb) => SQL;
  /** Columns that must drive a range or point lookup in the discovery scan. */
  selectiveOn?: string[];
  exactEligibilityIndex?: string;
  orderedWorklistIndex?: string;
}

export type LateRelease = (tx: Tx) => Promise<void>;

/** Return a claim that never ran, even if its lease expired with the token unchanged. */
export function releaseDueRow<T extends PgTable, K extends DueRowKey<T>>(
  columns: DueRowColumns<T, K>,
  id: string | number,
  token: string | null,
  now?: Date,
): LateRelease[] {
  if (!token) throw new Error("due-work late release token missing");
  return [
    async (tx) => {
      const at = await dueWorkTime(tx, now);
      await completeDueRow(tx, {
        ...columns,
        id,
        token,
        now: at,
        outcome: { next: at, preserveRetry: true },
      });
    },
  ];
}

export interface DueWorkJob<T> {
  name: string;
  pollMs: number;
  concurrency: number;
  planCases: () => PlanCase[];
  drainBacklog?: boolean;
  /** Reset a poll's local budget on the interval, not on backlog refills. */
  onScheduledPoll?: () => void;
  /** Explicit batches may use a fresh standalone negative witness before taking locks. */
  probeExplicitBatch?: true;
  claim: (db: AppDb, options: DueWorkClaimOptions, signal?: AbortSignal) => Promise<T[]>;
  release?: (item: T) => LateRelease[];
  runWatchdogMs?: number;
  run: (item: T, signal?: AbortSignal) => Promise<DueWorkOutcome>;
  complete: (item: T, outcome: DueWorkOutcome) => Promise<void>;
}

/**
 * What a claim that does its work inside the claim reports instead of items.
 * `worked: false` lets the scheduled cadence back off like an empty claim;
 * `nextDueInMs`, measured from a clock read during the claim, arms the next
 * scheduled claim no later than the next known due time.
 */
export interface DueWorkClaimPass {
  worked: boolean;
  nextDueInMs?: number;
}

/** A job whose bounded work happens inside its claim; it returns no items to run. */
export interface DueWorkPassJob extends Omit<
  DueWorkJob<never>,
  "claim" | "release" | "run" | "complete" | "runWatchdogMs"
> {
  claim: (
    db: AppDb,
    options: DueWorkClaimOptions,
    signal?: AbortSignal,
  ) => Promise<DueWorkClaimPass>;
}

export interface DueWorkBatchResult {
  claimed: number;
  failed: number;
  errors: Error[];
  gated?: true;
}

interface RegisteredJob {
  name: string;
  planCases: () => PlanCase[];
  start: (db: AppDb, options: DueWorkRunnerOptions, broker?: DueTimerBroker) => RunningJob;
  idleClaim: (db: AppDb, now: Date, turn?: IdleProbeTurn) => Promise<boolean>;
  batch: (db: AppDb, options: { limit?: number; now?: Date }) => Promise<DueWorkBatchResult>;
}
interface RunningJob {
  poll: () => Promise<void>;
  stop: () => void;
  drain: () => Promise<void>;
}
export interface DueWorkRunnerOptions {
  lateReleaseLockMs?: number;
  now?: () => Date;
  onError?: (jobName: string, error: Error) => void;
  onRetry?: (jobName: string, error: Error) => void;
}

const jobs = new Map<string, RegisteredJob>();

type ClaimTrigger = "scheduled" | "startup" | "refill" | "poke" | "batch" | "follow-up";

interface ClaimedDueWork<T> {
  items: T[];
  worked: boolean;
  nextDueInMs?: number;
  candidateMiss: boolean;
  errors: Error[];
}

function claimDueWork<T>(
  db: AppDb,
  job: DueWorkJob<T> | DueWorkPassJob,
  options: { limit: number; now?: Date },
  trigger: ClaimTrigger,
  signal?: AbortSignal,
  idleStreak = 0,
  previousEmpty = idleStreak > 0,
  turn?: IdleProbeTurn,
  current = () => true,
): Promise<ClaimedDueWork<T>> {
  return withSpan("scheduler.due_work.claim", { "job.name": job.name, trigger }, async (span) => {
    const probe =
      trigger === "scheduled" && idleStreak > 0 && job.pollMs < DUE_WORK_IDLE_POLL_CAP_MS;
    span.setAttribute("backed_off", probe);
    const scope: IdleProbeScope | undefined =
      trigger === "scheduled" && previousEmpty
        ? (turn?.scope(db, { name: job.name, current, signal }) ?? { database: db })
        : trigger === "batch" && job.probeExplicitBatch
          ? { database: db, explicitBatch: true }
          : undefined;
    const errors: Error[] = [];
    const result = await idleProbeScope.run(scope, async () => {
      try {
        return await job.claim(
          db,
          { ...options, onPartialError: (error) => errors.push(error) },
          signal,
        );
      } finally {
        if (scope) {
          delete scope.database;
          delete scope.submit;
        }
      }
    });
    if (errors[0] && (!Array.isArray(result) || !result.length)) throw errors[0];
    if (Array.isArray(result)) {
      span.setAttribute("claimed", result.length);
      return {
        items: result,
        worked: result.length > 0,
        candidateMiss: scope?.candidateMiss === true,
        errors,
      };
    }
    span.setAttribute("claimed", 0);
    span.setAttribute("worked", result.worked);
    return {
      items: [],
      worked: result.worked,
      nextDueInMs: result.nextDueInMs,
      errors,
      candidateMiss: scope?.candidateMiss === true,
    };
  });
}

function dueWorkReport(jobName: string, handler?: DueWorkRunnerOptions["onError"]) {
  return (error: Error) => {
    reportClaimError((cause) => {
      if (handler) handler(jobName, cause);
      else console.error(`[due-work] ${jobName}:`, cause);
    }, error);
  };
}

function releaseDueWork<T>(
  job: DueWorkJob<T> | DueWorkPassJob,
  items: T[],
  report: (error: Error) => void,
): LateRelease[] {
  const releaseItem = "run" in job ? job.release : undefined;
  if (!releaseItem) return [];
  return items.flatMap((item) => {
    try {
      return releaseItem(item).map((release): LateRelease => async (tx) => {
        await release(tx);
        wakeDueWorkJobs([job.name]);
      });
    } catch (error) {
      report(error instanceof Error ? error : new Error(String(error)));
      return [];
    }
  });
}

/** Registration captures each job's item type without casting an erased work item. */
export function registerDueWorkJob<T>(job: DueWorkJob<T>): () => void {
  return registerJob(job);
}

/** Registers a job whose bounded work happens inside its claim. */
export function registerDueWorkPassJob(job: DueWorkPassJob): () => void {
  return registerJob(job);
}

function registerJob<T>(job: DueWorkJob<T> | DueWorkPassJob): () => void {
  if (jobs.has(job.name)) throw new Error(`Duplicate due-work job: ${job.name}`);
  if (
    !Number.isInteger(job.concurrency) ||
    job.concurrency <= 0 ||
    !Number.isFinite(job.pollMs) ||
    job.pollMs <= 0
  ) {
    throw new RangeError("invalid due-work job limits");
  }
  const active = new Set<RunningJob>();
  const registered: RegisteredJob = {
    name: job.name,
    planCases: job.planCases,
    start: (db, options, broker) => {
      const running = startJob(db, job, options, broker);
      active.add(running);
      return {
        ...running,
        stop: () => {
          running.stop();
          active.delete(running);
        },
      };
    },
    idleClaim: async (db, now, turn) =>
      (
        await claimDueWork(
          db,
          job,
          { limit: job.concurrency, now },
          "scheduled",
          undefined,
          1,
          true,
          turn,
        )
      ).worked,
    batch: async (db, options) => {
      const gate = claimGate(db, job.name);
      const releaseOptions = gate.releaseOptions({ onError: dueWorkReport(job.name) });
      const claim = gate.start(
        {
          ...releaseOptions,
          label: `due-work claim ${job.name}`,
          deadlineMs: DUE_WORK_CLAIM_WATCHDOG_MS,
          batch: true,
        },
        async (signal, release) => {
          const result = await claimDueWork(
            db,
            job,
            { limit: options.limit ?? job.concurrency, now: options.now },
            "batch",
            signal,
          );
          if (signal.aborted) {
            release(
              () => releaseDueWork(job, result.items, releaseOptions.onError),
              () => {
                for (const error of result.errors) releaseOptions.onError(error);
              },
            );
          }
          return result;
        },
      );
      if (!claim) return { claimed: 0, failed: 0, errors: [], gated: true };
      const { items, errors } = await claim;
      let failed = 0;
      if ("run" in job)
        for (const item of items) {
          const outcome = await executeDueWorkItem(job, item);
          if ("retryable" in outcome) {
            failed++;
            errors.push(outcome.error ?? new Error(outcome.retryable));
          }
        }
      return { claimed: items.length, failed, errors };
    },
  };
  jobs.set(job.name, registered);
  return () => {
    if (jobs.get(job.name) !== registered) return;
    jobs.delete(job.name);
    for (const runner of active) runner.stop();
    active.clear();
  };
}

export function registeredDueWorkJobs(): string[] {
  return [...jobs.keys()];
}

export function registeredDueWorkPlanCases(): PlanCase[] {
  return [...[...jobs.values()].flatMap((job) => job.planCases()), ...runtimePlanCases];
}

/** Drive the steady scheduled claim once on an empty SQL-budget fixture, without wall-clock timers. */
export function idleDueWorkPollForTests(db: AppDb, name: string, now: Date): Promise<boolean> {
  if (process.env.VITEST !== "true") throw new Error("test hook is unavailable");
  const job = jobs.get(name);
  if (!job) throw new Error(`due-work job is not registered: ${name}`);
  return job.idleClaim(db, now);
}

/** Measure a co-due steady turn without wall-clock timers or synthetic driver records. */
export async function idleDueWorkTurnForTests(
  db: AppDb,
  now: Date,
  run: (name: string, poll: () => Promise<boolean>) => Promise<boolean>,
): Promise<{ worked: Map<string, boolean>; verdicts: ReadonlyMap<string, boolean> }> {
  if (process.env.VITEST !== "true") throw new Error("test hook is unavailable");
  let verdicts: ReadonlyMap<string, boolean> = new Map();
  const worked = await dispatchIdleProbeTurn(
    db,
    (turn) =>
      Promise.all(
        [...jobs.values()]
          .filter((job) => sharesIdleProbeTurn(job.name))
          .map(
            async (job) =>
              [job.name, await run(job.name, () => job.idleClaim(db, now, turn))] as const,
          ),
      ),
    (rows) => {
      verdicts = rows;
    },
  );
  return { worked: new Map(worked), verdicts };
}

/** Execute a bounded batch through a registered job's claim, run and completion protocol. */
export async function runDueWorkJobBatch(
  db: AppDb,
  jobName: string,
  options: { limit?: number; now?: Date } = {},
): Promise<DueWorkBatchResult> {
  const job = jobs.get(jobName);
  if (!job) throw new Error(`due-work job is not registered: ${jobName}`);
  return job.batch(db, options);
}

/** One timer, independent deadlines. Only callbacks due at this turn's start participate. */
class DueTimerBroker {
  readonly startedAt = Date.now();
  private readonly scope = new AsyncResource("due-work-shared-timer");
  private readonly entries = new Set<{
    at: number;
    fire: (at: number, turn: IdleProbeTurn) => void;
  }>();
  private timer: { handle: NodeJS.Timeout; at: number } | undefined;

  constructor(private readonly db: AppDb) {}

  quietDeadline(earliest: number, deadline: number): number {
    // At 1s base cadence the capped sequence starts after 1s, 2s and 4s gaps.
    const origin = this.startedAt + 7_000;
    const point =
      origin +
      Math.max(0, Math.ceil((earliest - origin) / DUE_WORK_IDLE_POLL_CAP_MS)) *
        DUE_WORK_IDLE_POLL_CAP_MS;
    if (point <= deadline) return point;
    // A late tick can leave the preceding grid point inside the minimum gap.
    // Leave slack to recheck quiet before the next point without delaying this poll.
    const intermediate = point - DUE_WORK_IDLE_POLL_CAP_MS / 2;
    return intermediate >= earliest && intermediate < deadline ? intermediate : deadline;
  }

  schedule(at: number, fire: (at: number, turn: IdleProbeTurn) => void): () => void {
    const entry = { at, fire };
    this.entries.add(entry);
    this.arm();
    return () => {
      if (this.entries.delete(entry)) this.arm();
    };
  }

  private arm(): void {
    const at = Math.min(...[...this.entries].map((entry) => entry.at));
    if (this.timer?.at === at) return;
    if (this.timer) clearTimeout(this.timer.handle);
    this.timer = undefined;
    if (at === Infinity) return;
    const handle = this.scope.runInAsyncScope(() =>
      context.with(ROOT_CONTEXT, () =>
        setTimeout(
          () => {
            this.dispatch();
          },
          Math.max(0, at - Date.now()),
        ),
      ),
    );
    handle.unref();
    this.timer = { handle, at };
  }

  private dispatch(): void {
    this.timer = undefined;
    const now = Date.now();
    const due = [...this.entries].filter((entry) => entry.at <= now);
    for (const entry of due) this.entries.delete(entry);
    dispatchIdleProbeTurn(this.db, (turn) => {
      for (const entry of due) entry.fire(now, turn);
    });
    this.arm();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer.handle);
    this.timer = undefined;
    this.entries.clear();
    this.scope.emitDestroy();
  }
}

function startJob<T>(
  db: AppDb,
  job: DueWorkJob<T> | DueWorkPassJob,
  options: DueWorkRunnerOptions,
  broker?: DueTimerBroker,
): RunningJob {
  const inFlight = new Set<Promise<void>>();
  const runnerScope = new AsyncResource("due-work-runner");
  const gate = claimGate(db, job.name);
  const claims = new Set<Promise<void>>();
  const report = dueWorkReport(job.name, options.onError);
  const releaseOptions = { onError: report, lockMs: options.lateReleaseLockMs };
  const pollCap = Math.max(job.pollMs, DUE_WORK_IDLE_POLL_CAP_MS);
  let claiming: Promise<void> | null = null;
  let stopped = false;
  let backlogMayRemain = false;
  let idleStreak = 0;
  let previousEmpty = false;
  let wakeGeneration = 0;
  let lastScheduledStart = broker?.startedAt ?? Date.now();
  let scheduledClaim = false;
  let alignQuiet = false;
  // Local time of the next known due time a claim reported. A failed claim keeps it,
  // so a missed due time retries at base cadence instead of the idle gap.
  let nextDueAt: number | undefined;
  let timer: { cancel: () => void; at: number } | undefined;

  const hasSlots = () => !stopped && inFlight.size < job.concurrency;

  const armTimer = () => {
    if (stopped || scheduledClaim) return;
    const idleGap = Math.min(job.pollMs * 2 ** idleStreak, pollCap);
    const normalIdleAt = lastScheduledStart + idleGap;
    const idleAt =
      alignQuiet && broker && job.pollMs === 1_000 && idleGap === DUE_WORK_IDLE_POLL_CAP_MS
        ? broker.quietDeadline(Math.max(Date.now(), lastScheduledStart + job.pollMs), normalIdleAt)
        : normalIdleAt;
    alignQuiet = false;
    const at =
      nextDueAt === undefined
        ? idleAt
        : Math.min(idleAt, Math.max(lastScheduledStart + job.pollMs, nextDueAt));
    if (timer && timer.at <= at) return;
    timer?.cancel();
    if (!broker) {
      // A producer can shorten this timeout from a transaction, provider lease or span.
      // Its async context must not become the scheduled worker's authority.
      const handle = runnerScope.runInAsyncScope(() =>
        context.with(ROOT_CONTEXT, () =>
          setTimeout(
            () => {
              scheduledPoll(Date.now());
            },
            Math.max(0, at - Date.now()),
          ),
        ),
      );
      handle.unref();
      timer = {
        cancel: () => {
          clearTimeout(handle);
        },
        at,
      };
    } else {
      timer = { cancel: broker.schedule(at, scheduledPoll), at };
    }
  };
  const resume = () => {
    if (stopped) return;
    wakeGeneration++;
    alignQuiet = false;
    previousEmpty = false;
    idleStreak = 0;
    armTimer();
  };
  const refill = () => {
    if (job.drainBacklog && backlogMayRemain) void poll("refill");
  };
  const poll = (trigger: ClaimTrigger, turn?: IdleProbeTurn): Promise<void> => {
    if (!hasSlots()) return Promise.resolve();
    const generation = wakeGeneration;
    const limit = job.concurrency - inFlight.size;
    const claim = gate.start(
      {
        ...releaseOptions,
        label: `due-work claim ${job.name}`,
        deadlineMs: DUE_WORK_CLAIM_WATCHDOG_MS,
      },
      async (signal, release) => {
        // The claim reads its clock after this sample, so a hint anchored here never arms late.
        const claimStartedAt = Date.now();
        const hadDueHint = nextDueAt !== undefined;
        let result: ClaimedDueWork<T>;
        try {
          result = await claimDueWork(
            db,
            job,
            { limit, now: options.now?.() },
            trigger,
            signal,
            idleStreak,
            previousEmpty,
            turn,
            () => !stopped && !signal.aborted && generation === wakeGeneration,
          );
        } catch (error) {
          if (signal.aborted) {
            if (error !== signal.reason)
              report(error instanceof Error ? error : new Error(String(error)));
            return;
          }
          throw error;
        }
        const { items, worked, nextDueInMs, candidateMiss, errors } = result;
        if (signal.aborted) {
          release(
            () => releaseDueWork(job, items, report),
            () => {
              for (const error of errors) report(error);
            },
          );
          return;
        }
        nextDueAt = nextDueInMs === undefined ? undefined : claimStartedAt + nextDueInMs;
        if (worked) resume();
        else if (trigger === "scheduled" && generation === wakeGeneration) {
          previousEmpty = true;
          if (job.pollMs * 2 ** idleStreak < pollCap) idleStreak++;
          alignQuiet =
            candidateMiss && !hadDueHint && nextDueInMs === undefined && inFlight.size === 0;
        }
        armTimer();
        backlogMayRemain = !errors.length && items.length === limit;
        if ("run" in job) {
          for (const item of items) {
            const work = (async () => {
              await executeDueWorkItem(job, item, (error) => {
                if (options.onRetry) options.onRetry(job.name, error);
                else console.warn(`[due-work] ${job.name}:`, error);
              });
            })().catch(report);
            inFlight.add(work);
            void work.finally(() => {
              inFlight.delete(work);
              gate.slotFreed();
              refill();
            });
          }
        }
        for (const error of errors) report(error);
      },
    );
    if (!claim) return trigger === "poke" ? (claiming ?? Promise.resolve()) : Promise.resolve();
    backlogMayRemain = false;
    const thisClaim = claim.then(refill, report).finally(() => {
      claims.delete(thisClaim);
      if (claiming === thisClaim) claiming = null;
    });
    claims.add(thisClaim);
    claiming = thisClaim;
    return thisClaim;
  };
  function scheduledPoll(startedAt: number, turn?: IdleProbeTurn): void {
    timer = undefined;
    if (stopped) return;
    lastScheduledStart = startedAt;
    alignQuiet = false;
    scheduledClaim = true;
    const finish = () => {
      scheduledClaim = false;
      armTimer();
    };
    try {
      job.onScheduledPoll?.();
    } catch (error) {
      finish();
      report(error as Error);
      return;
    }
    void poll("scheduled", turn).finally(finish);
  }
  const detach = gate.attach({
    ...releaseOptions,
    followUp: () => {
      runnerScope.runInAsyncScope(() => {
        context.with(ROOT_CONTEXT, () => {
          void poll("follow-up");
        });
      });
    },
  });
  const stopPoking = registerDueWorkPoll(job.name, () => poll("poke"), resume);
  armTimer();
  void poll("startup");
  return {
    poll: () => poll("poke"),
    stop: () => {
      if (stopped) return;
      stopped = true;
      stopPoking();
      detach();
      timer?.cancel();
      timer = undefined;
      runnerScope.emitDestroy();
    },
    drain: async () => {
      await Promise.all([...claims]);
      await Promise.all([...inFlight]);
    },
  };
}

/** Starts only registered jobs. There are no business jobs or startup side effects in this module. */
export function startDueWorkRunner(
  db: AppDb,
  options: DueWorkRunnerOptions = {},
): {
  poll: () => Promise<void>;
  stop: () => Promise<void>;
} {
  const broker = new DueTimerBroker(db);
  const running = [...jobs.values()].map((job) =>
    job.start(db, options, sharesIdleProbeTurn(job.name) ? broker : undefined),
  );
  return {
    poll: async () => {
      await Promise.all(running.map((job) => job.poll()));
    },
    stop: async () => {
      for (const job of running) job.stop();
      broker.stop();
      await Promise.all(running.map((job) => job.drain()));
    },
  };
}
