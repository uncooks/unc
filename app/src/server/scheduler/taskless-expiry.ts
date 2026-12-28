import { routingTasklessExpiryEntries } from "@/server/integrations/routing/taskless-expiry";
import { trace } from "@opentelemetry/api";
import { getTableName, sql, type SQL } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { forgeCiHeadStates } from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import type { DueWorkJob, PlanCase } from "./due-work";
import { REMAINING_TASKLESS_EXPIRY_ENTRIES } from "./taskless-expiry-entries";

export const TASKLESS_EXPIRY_START_DELAY_MS = 15 * 60_000;
export const TASKLESS_EXPIRY_CUTOFF = sql`interval '23 hours'`;
const OVERDUE_AGE = sql`interval '24 hours'`;
const POLL_MS = 60_000;
const PAGE_SIZE = 500;
const PAGES_PER_POLL = 5;

export interface TasklessExpiryCandidate extends Record<
  string,
  string | number | boolean | readonly string[] | null | undefined
> {
  /** SQL text, not a JS Date: cursor comparison preserves microseconds. */
  created: string;
  keys: readonly string[];
}

/** True: deleted. "retained": kept on purpose. "gone": already deleted elsewhere. False: could not be deleted now. */
export type TasklessExpiryOutcome = boolean | "retained" | "gone";

export interface TasklessExpiryGuards {
  now: SQL;
  /** Acquire after the handler's lock prefix. Revalidate after locking leased dependents. */
  lock: () => Promise<boolean>;
  /** Requires a successful lock; checks ownership, age and lease eligibility again. */
  delete: () => Promise<boolean>;
}

export interface TasklessExpiryEntry {
  table: PgTable;
  keyColumns: readonly [PgColumn, ...PgColumn[]];
  createdColumn: PgColumn;
  /** Distinguish separately owned worklists that share a table. */
  planQualifier?: string;
  /** Exactly the column-only predicate of the expiry index. */
  ownerFree: SQL;
  /** Exactly the predicate of a time-leading index over rows kept on purpose: never expired
   * or warned about here. Only the oldest age is reported, on the claim span. */
  retained?: SQL;
  /** Only the handler can tell a row kept on purpose from a stuck one, so the ages come from its
   * outcomes. Leased rows are not inspected, and so not reported, until their lease ends. */
  agedByHandler?: true;
  /** Smaller ordered pages keep dense, small expiry worklists on their index. */
  pageSize?: number;
  /** A single-column key gives dense heaps a bounded B-tree delete path. */
  deleteByKey?: boolean;
  leaseColumns?: readonly PgColumn[];
  /** Persisted eligibility beyond column-local ownership and lease checks. */
  discoveryPredicate?: (now: SQL) => SQL;
  /** Check a dependency after limiting the page, and again under the victim lock. Use only candidate key columns. */
  afterPagePredicate?: (now: SQL) => SQL;
  /** Lock every leased descendant in the entry's lock order. False means a live lease or contention. */
  lockDependents?: (tx: Tx, candidate: TasklessExpiryCandidate, now: SQL) => Promise<boolean>;
  /** Repair mirrored ownership while the candidate and any required dependents are locked. */
  rederiveOwnership?: (tx: Tx, candidate: TasklessExpiryCandidate) => Promise<void>;
  /** Runs before framework locks. Return true only on deletion. On contention return false, or
   * "retained" if the row is known to be kept on purpose: with agedByHandler, false warns. */
  handler?: (
    tx: Tx,
    candidate: TasklessExpiryCandidate,
    guards: TasklessExpiryGuards,
  ) => Promise<TasklessExpiryOutcome>;
  planCases?: () => PlanCase[];
}

export const TASKLESS_EXPIRY_TABLES: readonly TasklessExpiryEntry[] = [
  ...routingTasklessExpiryEntries,
  ...REMAINING_TASKLESS_EXPIRY_ENTRIES,
];

interface Page {
  after?: TasklessExpiryCandidate;
  pages: number;
  stalled: boolean;
  checkedOverdue: boolean;
  /** Ages from handler outcomes, reported once per poll. */
  reported: { overdue?: true; retained?: true };
}

interface ExpiryItem {
  table: TasklessExpiryEntry;
  page: Page;
  now?: Date;
}

const expiryClock = (now?: Date) => (now ? sql`${now}::timestamptz` : sql`now()`);
const comma = (expressions: SQL[]) => sql.join(expressions, sql`, `);
const pageSize = (entry: TasklessExpiryEntry) => entry.pageSize ?? PAGE_SIZE;

function ageRange(entry: TasklessExpiryEntry, now: SQL): SQL {
  return sql`${entry.createdColumn} <= ${now} - ${TASKLESS_EXPIRY_CUTOFF} AND (${entry.ownerFree})`;
}

function discoverable(entry: TasklessExpiryEntry, now: SQL): SQL {
  return sql`${ageRange(entry, now)}
    ${sql.join(
      (entry.leaseColumns ?? []).map((lease) => sql` AND (${lease} IS NULL OR ${lease} < ${now})`),
    )}
    ${entry.discoveryPredicate ? sql` AND (${entry.discoveryPredicate(now)})` : sql``}`;
}

function eligible(entry: TasklessExpiryEntry, now: SQL): SQL {
  return sql`${discoverable(entry, now)}
    ${entry.afterPagePredicate ? sql`AND (${entry.afterPagePredicate(now)})` : sql``}`;
}

function keyset(entry: TasklessExpiryEntry, after?: TasklessExpiryCandidate): SQL {
  if (!after) return sql``;
  return sql` AND (
      ${entry.createdColumn}, ${comma(entry.keyColumns.map((key) => sql`${key}`))}
    ) > (
      ${after.created}::timestamptz, ${comma(after.keys.map((key) => sql`${key}`))}
    )`;
}

function columnOrder(entry: TasklessExpiryEntry): SQL {
  return comma([entry.createdColumn, ...entry.keyColumns].map((column) => sql`${column}`));
}

/** Null until the row is past the overdue age. */
function overdueAge(entry: TasklessExpiryEntry, now: SQL): SQL {
  return sql`CASE WHEN ${entry.createdColumn} <= ${now} - ${OVERDUE_AGE}
    THEN extract(epoch FROM (${now} - ${entry.createdColumn}))::double precision END`;
}

function probeSql(
  entry: TasklessExpiryEntry,
  now: SQL,
  page: Pick<Page, "after" | "checkedOverdue">,
) {
  const match = sql`FROM ${entry.table} WHERE ${discoverable(entry, now)}${keyset(entry, page.after)}`;
  // Probe in page order: EXISTS would discard the order and can scan the heap.
  const ready = sql`coalesce((SELECT true ${match} ORDER BY ${columnOrder(entry)} LIMIT 1), false)`;
  const oldestAge = (rows?: SQL) =>
    page.checkedOverdue || !rows
      ? sql`NULL::double precision`
      : sql`(SELECT extract(epoch FROM (${now} - ${entry.createdColumn}))::double precision
          FROM ${entry.table} WHERE ${entry.createdColumn} <= ${now} - ${OVERDUE_AGE} AND (${rows})
          ORDER BY ${columnOrder(entry)} LIMIT 1)`;
  return sql`SELECT ${ready} AS ready,
    ${oldestAge(entry.agedByHandler ? undefined : entry.ownerFree)} AS overdue_seconds,
    ${oldestAge(entry.retained)} AS retained_seconds`;
}

function keysProjection(keys: readonly SQL[]) {
  return sql`jsonb_build_array(${comma(keys.map((key) => sql`${key}::text`))}) AS keys`;
}

function candidatesSql(entry: TasklessExpiryEntry, now: SQL, after?: TasklessExpiryCandidate) {
  const keyColumns = entry.keyColumns.map((key) => sql`${key}`);
  const projection = sql`${entry.createdColumn}::text AS created, ${keysProjection(keyColumns)}${
    entry.agedByHandler ? sql`, ${overdueAge(entry, now)} AS age_seconds` : sql``
  }`;
  const page = sql`FROM ${entry.table} WHERE ${discoverable(entry, now)}${keyset(entry, after)}
    ORDER BY ${columnOrder(entry)} LIMIT ${pageSize(entry)}`;
  if (!entry.afterPagePredicate) return sql`SELECT ${projection} ${page}`;

  // Project the dependency result instead of filtering away pinned rows. The
  // page's full keyset advances the cursor, including past referenced rows.
  return sql`SELECT ${projection}, (${entry.afterPagePredicate(now)}) AS dependency_free
    FROM (SELECT ${entry.createdColumn}, ${comma(keyColumns)} ${page})
      AS ${sql.identifier(getTableName(entry.table))}
    ORDER BY ${columnOrder(entry)}`;
}

function defaultDeleteSql(entry: TasklessExpiryEntry, now: SQL, after?: TasklessExpiryCandidate) {
  const aliases = entry.keyColumns.map((_, index) => sql.identifier(`expiry_key_${index}`));
  const candidateKeys = aliases.map((alias) => sql`c.${alias}`);
  const address =
    entry.deleteByKey && entry.keyColumns.length === 1
      ? sql`${entry.keyColumns[0]} = ANY(ARRAY(SELECT ${aliases[0]} FROM expiry_candidates))`
      : sql`${entry.table}.ctid = ANY(ARRAY(SELECT expiry_tid FROM expiry_candidates))`;
  // Keep the eligibility recheck separate from the bounded delete lookup.
  return sql`WITH expiry_candidates AS MATERIALIZED (
      SELECT ${entry.table}.ctid AS expiry_tid, ${entry.createdColumn} AS expiry_created,
        ${comma(entry.keyColumns.map((key, i) => sql`${key} AS ${aliases[i]}`))}
      FROM ${entry.table} WHERE ${eligible(entry, now)}${keyset(entry, after)}
      ORDER BY ${columnOrder(entry)} LIMIT ${pageSize(entry)} FOR UPDATE SKIP LOCKED
    ), deleted AS (
      DELETE FROM ${entry.table}
      WHERE ${address}
        AND (SELECT (${eligible(entry, now)})) IS TRUE
      RETURNING ${entry.table}.ctid AS expiry_tid
    )
    SELECT c.expiry_created::text AS created, ${keysProjection(candidateKeys)},
      d.expiry_tid IS NOT NULL AS deleted
    FROM expiry_candidates c LEFT JOIN deleted d USING (expiry_tid)
    ORDER BY c.expiry_created, ${comma(candidateKeys)}`;
}

function victimWhere(
  entry: TasklessExpiryEntry,
  now: SQL,
  candidate: TasklessExpiryCandidate,
): SQL {
  return sql`${sql.join(
    entry.keyColumns.map((key, index) => sql`${key} = ${candidate.keys[index]}`),
    sql` AND `,
  )} AND ${eligible(entry, now)}`;
}

function lockVictimSql(entry: TasklessExpiryEntry, now: SQL, candidate: TasklessExpiryCandidate) {
  return sql`SELECT 1 FROM ${entry.table} WHERE ${victimWhere(entry, now, candidate)}
    FOR UPDATE SKIP LOCKED`;
}

function deleteVictimSql(entry: TasklessExpiryEntry, now: SQL, candidate: TasklessExpiryCandidate) {
  return sql`DELETE FROM ${entry.table} WHERE ${victimWhere(entry, now, candidate)} RETURNING 1`;
}

function needsVictimTransaction(entry: TasklessExpiryEntry): boolean {
  return Boolean(
    entry.handler ?? entry.lockDependents ?? entry.rederiveOwnership ?? entry.afterPagePredicate,
  );
}

async function expireVictim(
  tx: Tx,
  entry: TasklessExpiryEntry,
  candidate: TasklessExpiryCandidate,
  now: SQL,
): Promise<TasklessExpiryOutcome> {
  let locking: Promise<boolean> | undefined;
  const lockVictim = async () => {
    if ((await tx.execute(lockVictimSql(entry, now, candidate))).rows.length === 0) return false;
    if (entry.lockDependents && !(await entry.lockDependents(tx, candidate, now))) return false;
    if (entry.rederiveOwnership) {
      await entry.rederiveOwnership(tx, candidate);
      if ((await tx.execute(lockVictimSql(entry, now, candidate))).rows.length === 0) return false;
    }
    return true;
  };
  const guards: TasklessExpiryGuards = {
    now,
    lock: () => (locking ??= lockVictim()),
    delete: async () => {
      if (!(await locking)) throw new Error("Expiry delete requires a locked victim");
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- An explicit expiry entry and its locked taskless identity authorize this bounded delete.
      return (await tx.execute(deleteVictimSql(entry, now, candidate))).rows.length > 0;
    },
  };
  if (entry.handler) return entry.handler(tx, candidate, guards);
  return (await guards.lock()) && guards.delete();
}

function reportOverdue(entry: TasklessExpiryEntry, oldestAgeSeconds: number) {
  console.warn("taskless_expiry_overdue", { table: getTableName(entry.table), oldestAgeSeconds });
}

function reportRetained(entry: TasklessExpiryEntry, ageSeconds: number) {
  trace
    .getActiveSpan()
    ?.setAttribute(`expiry.retained_age_seconds.${getTableName(entry.table)}`, ageSeconds);
}

/** Candidates arrive oldest first, so the first of each kind has the oldest inspected age. */
function reportOutcome(
  entry: TasklessExpiryEntry,
  { reported }: Page,
  ageSeconds: number,
  outcome: TasklessExpiryOutcome,
) {
  if (outcome === "retained" && !reported.retained) {
    reported.retained = true;
    reportRetained(entry, ageSeconds);
  } else if (outcome === false && !reported.overdue) {
    reported.overdue = true;
    reportOverdue(entry, ageSeconds);
  }
}

async function expirePage(
  db: AppDb,
  { table, page, now }: ExpiryItem,
  signal?: AbortSignal,
): Promise<number> {
  const clock = expiryClock(now);
  let candidates: TasklessExpiryCandidate[];
  let deleted = 0;
  page.pages++;
  try {
    if (needsVictimTransaction(table)) {
      const inspected = (
        await db.execute<
          TasklessExpiryCandidate & { dependency_free?: boolean; age_seconds?: number | null }
        >(candidatesSql(table, clock, page.after))
      ).rows;
      candidates = inspected;
      for (const candidate of inspected) {
        signal?.throwIfAborted();
        if (candidate.dependency_free === false) continue;
        let outcome: TasklessExpiryOutcome = false;
        try {
          outcome = await db.transaction((tx) => expireVictim(tx, table, candidate, clock));
        } finally {
          if (candidate.age_seconds != null)
            reportOutcome(table, page, candidate.age_seconds, outcome);
        }
        if (outcome === true) deleted++;
      }
    } else {
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Only locked, owner-free victims in an explicit expiry entry can be deleted.
      const result = await db.execute<TasklessExpiryCandidate & { deleted: boolean }>(
        defaultDeleteSql(table, clock, page.after),
      );
      candidates = result.rows;
      deleted = result.rows.filter((row) => row.deleted).length;
    }
  } catch (error) {
    page.stalled = true;
    throw error;
  }
  const wrapped = candidates.length < pageSize(table);
  page.after = wrapped ? undefined : candidates.at(-1);
  page.stalled = wrapped || page.pages >= PAGES_PER_POLL;
  return deleted;
}

export function tasklessExpiryPlanCases(
  entry: TasklessExpiryEntry,
  job = "taskless-expiry",
): PlanCase[] {
  const table = getTableName(entry.table);
  const now = expiryClock();
  const cursor = {
    created: "1970-01-01T00:00:00Z",
    keys: entry.keyColumns.map((key) =>
      key.getSQLType() === "uuid"
        ? "00000000-0000-0000-0000-000000000000"
        : (key.enumValues?.[0] ?? "0"),
    ),
  };
  const candidate = needsVictimTransaction(entry);
  const pageSql = candidate ? candidatesSql : defaultDeleteSql;
  const discovery = [`${table}.${entry.createdColumn.name}`];
  const lookup = entry.keyColumns.map((key) => `${table}.${key.name}`);
  const key = (name: string) =>
    `${job}:${table}:${entry.planQualifier ? `${entry.planQualifier}:` : ""}${name}`;
  return [
    {
      key: key("discover"),
      build: () => probeSql(entry, now, { checkedOverdue: false }),
      selectiveOn: discovery,
    },
    {
      key: key("probe-resume"),
      build: () => probeSql(entry, now, { checkedOverdue: true, after: cursor }),
      selectiveOn: discovery,
    },
    {
      key: key("discover-resume"),
      build: () => probeSql(entry, now, { checkedOverdue: false, after: cursor }),
      selectiveOn: discovery,
    },
    { key: key("batch"), build: () => pageSql(entry, now), selectiveOn: discovery },
    { key: key("batch-resume"), build: () => pageSql(entry, now, cursor), selectiveOn: discovery },
    ...(candidate
      ? [
          { key: key("lock"), build: () => lockVictimSql(entry, now, cursor), selectiveOn: lookup },
          {
            key: key("delete"),
            build: () => deleteVictimSql(entry, now, cursor),
            selectiveOn: lookup,
          },
        ]
      : []),
    ...(entry.planCases?.() ?? []),
  ];
}

function expiryPoll(tables: readonly TasklessExpiryEntry[]) {
  let cursor = 0;
  let resetOnClaim = false;
  const pages = new Map<TasklessExpiryEntry, Page>();
  const claim = async (db: AppDb, now?: Date, signal?: AbortSignal): Promise<ExpiryItem[]> => {
    if (resetOnClaim) {
      // Replenish the per-table budget without restarting behind pinned rows.
      for (const page of pages.values()) {
        page.pages = 0;
        page.stalled = false;
        page.checkedOverdue = false;
        page.reported = {};
      }
      resetOnClaim = false;
    }
    for (let offset = 0; offset < tables.length; offset++) {
      signal?.throwIfAborted();
      const index = (cursor + offset) % tables.length;
      const table = tables[index];
      if (!table) continue;
      let page = pages.get(table);
      if (!page) {
        page = { pages: 0, stalled: false, checkedOverdue: false, reported: {} };
        pages.set(table, page);
      }
      if (page.stalled) continue;
      const { rows } = await db.execute<{
        ready: boolean;
        overdue_seconds: number | null;
        retained_seconds: number | null;
      }>(probeSql(table, expiryClock(now), page));
      signal?.throwIfAborted();
      const probe = rows[0];
      if (probe?.overdue_seconds != null) reportOverdue(table, probe.overdue_seconds);
      if (probe?.retained_seconds != null) reportRetained(table, probe.retained_seconds);
      page.checkedOverdue = true;
      if (probe?.ready) {
        cursor = (index + 1) % tables.length;
        return [{ table, page, now }];
      }
      page.stalled = true;
      page.after = undefined;
    }
    return [];
  };
  return {
    claim,
    startPoll: () => {
      resetOnClaim = true;
    },
  };
}

export function tasklessExpiryEnabled({
  includeRetention,
  includePlanCatalog,
}: {
  includeRetention?: boolean;
  includePlanCatalog?: boolean;
}): boolean {
  if (includeRetention === true || includePlanCatalog === true) return true;
  return process.env.NODE_ENV !== "test" && !e2eFixturesEnabled();
}

export function createTasklessExpiryJob(
  db: AppDb,
  { includePlanCatalog = false } = {},
  expireHead?: NonNullable<TasklessExpiryEntry["handler"]>,
): DueWorkJob<ExpiryItem> {
  const tables = expireHead
    ? TASKLESS_EXPIRY_TABLES.map((entry) =>
        entry.table === forgeCiHeadStates ? { ...entry, handler: expireHead } : entry,
      )
    : TASKLESS_EXPIRY_TABLES;
  const poll = expiryPoll(tables);
  return {
    name: "taskless-expiry",
    pollMs: POLL_MS,
    concurrency: 1,
    drainBacklog: true,
    onScheduledPoll: poll.startPoll,
    planCases: () => tables.flatMap((entry) => tasklessExpiryPlanCases(entry)),
    claim: (connection, { now }, signal) =>
      includePlanCatalog || process.uptime() * 1000 >= TASKLESS_EXPIRY_START_DELAY_MS
        ? poll.claim(connection, now, signal)
        : Promise.resolve([]),
    run: async (item, signal) => {
      const deleted = await expirePage(db, item, signal);
      trace.getActiveSpan()?.setAttributes({
        "expiry.table": getTableName(item.table.table),
        "expiry.deleted": deleted,
      });
      return { next: null };
    },
    complete: () => Promise.resolve(),
  };
}

/** Run one bounded poll with an explicit clock, without rollout/env gates. */
export async function runTasklessExpiry(
  db: AppDb,
  options: {
    tables?: readonly (TasklessExpiryEntry | string)[];
    now?: Date;
    signal?: AbortSignal;
  } = {},
): Promise<{ deleted: number; byTable: Record<string, number> }> {
  const tables =
    options.tables?.flatMap((entry) => {
      if (typeof entry !== "string") return [entry];
      const found = TASKLESS_EXPIRY_TABLES.filter(
        (candidate) => getTableName(candidate.table) === entry,
      );
      if (!found.length) throw new Error(`Unknown taskless expiry table: ${entry}`);
      return found;
    }) ?? TASKLESS_EXPIRY_TABLES;
  const byTable: Record<string, number> = Object.fromEntries(
    tables.map((table) => [getTableName(table.table), 0]),
  );
  const poll = expiryPoll(tables);
  let deleted = 0;
  for (;;) {
    const [item] = await poll.claim(db, options.now, options.signal);
    if (!item) return { deleted, byTable };
    const count = await expirePage(db, item, options.signal);
    deleted += count;
    const name = getTableName(item.table.table);
    byTable[name] = (byTable[name] ?? 0) + count;
  }
}
