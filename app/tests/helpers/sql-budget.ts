/**
 * Flow-agnostic SQL round-trip budgets over `instrumentPostgresPool`.
 *
 * A budget spec installs the trace with `label: sqlPhaseLabel`, runs the flow
 * under `inSqlPhase(...)` scopes, and slices `trace.queries` at checkpoints.
 * Every recorded driver call counts, BEGIN/COMMIT/SAVEPOINT included. Statements
 * issued outside any phase scope (socket handlers, timers) carry
 * `UNSCOPED_SQL_PHASE`.
 *
 * Checkpoints are buckets of one measured run:
 * - `frame` / `response`: counts when the flow's first observable output is written;
 * - `settled`: post-commit and background work joined until quiet;
 * - `toSettled`: cumulative from request start to the settled point (frame+settled);
 * - `due`: deadline-driven work drained at advanced clocks;
 * - `idle`: due-job polls identical to the job's empty-database poll; excluded
 *   from every other bucket, `total` included;
 * - `periodic`: claimed runtime-safety heartbeat work, reported outside flow costs;
 *   `total` + `idle` + `periodic` covers every recorded driver call exactly once;
 * - `teardown`: flow-owned cleanup (empty for flows that own none);
 * - `total`: cumulative from request start to the proven-closed state.
 */
import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ObservedPostgresQuery, PostgresDriverObservation } from "./postgres";

export const UNSCOPED_SQL_PHASE = "runtime/other";

interface PhaseScope {
  phase: string;
}
const phaseScopes = new AsyncLocalStorage<PhaseScope>();

/** Pass as `instrumentPostgresPool(pool, { label: sqlPhaseLabel })`. */
export function sqlPhaseLabel(): string {
  return phaseScopes.getStore()?.phase ?? UNSCOPED_SQL_PHASE;
}

/** Run `fn` in a fresh scope; a nested scope reads `parent/name`. */
export function inSqlPhase<T>(name: string, fn: () => T, opts: { absolute?: boolean } = {}): T {
  const parent = phaseScopes.getStore()?.phase;
  const phase = parent && !opts.absolute ? `${parent}/${name}` : name;
  return phaseScopes.run({ phase }, fn);
}

/**
 * Rename the current scope in place. Work already started from this scope and
 * still sharing it (not wrapped in its own `inSqlPhase`) is renamed too, so use
 * it only for sequential stages of one async chain.
 */
export function setSqlPhase(name: string): void {
  const scope = phaseScopes.getStore();
  if (!scope) throw new Error("setSqlPhase outside an inSqlPhase scope");
  scope.phase = name;
}

export function currentSqlPhase(): string | undefined {
  return phaseScopes.getStore()?.phase;
}

export type SqlQuery = ObservedPostgresQuery;
export interface SqlCheckout {
  issuedAt: number;
  label?: string;
}

export interface SqlCounts {
  statements: number;
  transactions: number;
  commits: number;
  rollbacks: number;
  savepoints: number;
  releases: number;
  checkouts?: number;
}

export function sqlCounts(queries: readonly SqlQuery[], checkouts?: readonly SqlCheckout[]) {
  const counts: SqlCounts = {
    statements: queries.length,
    transactions: queries.filter((q) => q.kind === "begin").length,
    commits: queries.filter((q) => q.kind === "commit").length,
    rollbacks: queries.filter((q) => q.kind === "rollback").length,
    savepoints: queries.filter((q) => q.kind === "savepoint").length,
    releases: queries.filter((q) => q.kind === "release").length,
  };
  if (checkouts) counts.checkouts = checkouts.length;
  return counts;
}

/** Full serialized cause key and exact lease/credential generation; never put secrets in these tags. */
export interface SqlAttemptTag {
  key: string;
  lease: string;
}

/**
 * Shared boundary counter: `run(tag, fn)`, then `counts(tag)` / `queries`.
 * PGlite: attach `instrumentPgliteStatements(client, counter)` from helpers/db.
 * PG: pass `{ observe: counter.observe }` to instrumentPostgresPool and start its trace.
 * Every issued statement counts, including controls and zero-row DML; reset excludes setup.
 */
export function createSqlStatementCounter() {
  const scopes = new AsyncLocalStorage<SqlAttemptTag>();
  const queries: SqlQuery[] = [];
  const tag = () => {
    const identity = scopes.getStore();
    return identity ? JSON.stringify([identity.key, identity.lease]) : undefined;
  };
  return {
    queries,
    run<T>(identity: SqlAttemptTag, fn: () => T): T {
      return scopes.run(identity, fn);
    },
    reset() {
      queries.length = 0;
    },
    record(sql: string) {
      const command = sql.trimStart().split(/\s+/, 1)[0]?.toLowerCase();
      const kind =
        command === "begin" ||
        command === "commit" ||
        command === "rollback" ||
        command === "savepoint" ||
        command === "release"
          ? command
          : "statement";
      queries.push({
        sql,
        kind,
        client: 0,
        transaction: null,
        issuedAt: performance.now(),
        tag: tag(),
      });
    },
    observe: (event: PostgresDriverObservation) => {
      if (event.type !== "query-start" || !event.query) return;
      event.query.tag = tag() ?? event.query.tag;
      queries.push(event.query);
    },
    counts(identity?: SqlAttemptTag) {
      const selected = identity
        ? queries.filter((query) => query.tag === JSON.stringify([identity.key, identity.lease]))
        : queries;
      return {
        ...sqlCounts(selected),
        reads: selected.filter(
          (query) =>
            !sqlStatementWrites(query.sql) &&
            /^\s*(?:select\b|with\b[\s\S]*\bselect\b)/i.test(normalizeSql(query.sql)),
        ).length,
        writes: selected.filter((query) => sqlStatementWrites(query.sql)).length,
        locks: selected.filter((query) =>
          /\bfor\s+(?:(?:no\s+)?key\s+)?(?:update|share)\b|\bpg_(?:try_)?advisory_\w*lock\s*\(/i.test(
            query.sql,
          ),
        ).length,
      };
    },
  };
}
function sqlStatementWrites(statement: string): boolean {
  const normalized = normalizeSql(statement);
  return (
    /^(?:insert|update|delete)\b/i.test(normalized) ||
    (/^with\b/i.test(normalized) &&
      /\b(?:insert\s+into|update\s+\S+\s+set|delete\s+from)\b/i.test(normalized))
  );
}
export type SqlStatementCounter = ReturnType<typeof createSqlStatementCounter>;

/** Index-based cut points over one trace. */
export interface SqlMark {
  queries: number;
  checkouts: number;
}

export function sqlMark(trace: {
  queries: readonly SqlQuery[];
  checkouts: readonly SqlCheckout[];
}): SqlMark {
  return { queries: trace.queries.length, checkouts: trace.checkouts.length };
}

export interface SqlSlice {
  queries: SqlQuery[];
  checkouts: SqlCheckout[];
}

export function sqlSlice(
  trace: { queries: readonly SqlQuery[]; checkouts: readonly SqlCheckout[] },
  from: SqlMark,
  to: SqlMark = sqlMark(trace),
): SqlSlice {
  return {
    queries: trace.queries.slice(from.queries, to.queries),
    checkouts: trace.checkouts.slice(from.checkouts, to.checkouts),
  };
}

/** The exact membership authorization in an independent publication finalizer root. */
export const PUBLICATION_FINALIZER_AUTHORIZATION_SQL =
  'SELECT request.ordinal, request.kind, "members"."id" AS "membershipId", "members"."organization_id" AS "accountId", "members"."user_id" AS "userId", "projects"."id" AS "projectId", (request.kind = \'account\' OR (EXISTS ( SELECT 1 FROM projects AS access_project JOIN accounts AS access_account ON access_account.id = access_project.account_id WHERE access_project.id = "projects"."id" AND access_project.canvas_deletion_started_at IS NULL AND access_account.deletion_started_at IS NULL ) AND (request.kind NOT IN (\'ui-task\', \'task\') OR ("tasks"."kind" <> \'manager\' OR ("tasks"."workflow_id" IS NOT NULL AND "tasks"."created_by" = "members"."user_id"))))) AS allowed FROM "members" INNER JOIN jsonb_to_recordset($1::jsonb) AS request(ordinal integer, kind text, "accountId" text, "projectId" text, "taskId" text, "membershipIds" jsonb) ON "members"."id" IN (SELECT jsonb_array_elements_text(request."membershipIds")) LEFT JOIN "tasks" ON "tasks"."id" = request."taskId" LEFT JOIN "projects" ON "projects"."id" = CASE WHEN request.kind IN (\'ui-task\', \'task\') THEN "tasks"."project_id" ELSE request."projectId" END WHERE (request.kind = \'ui-task\' AND "members"."organization_id" = "projects"."account_id") OR (request.kind <> \'ui-task\' AND "members"."organization_id" = request."accountId" AND (request.kind = \'account\' OR ("projects"."account_id" = request."accountId" AND "projects"."id" = request."projectId"))) ORDER BY "members"."id", request.ordinal for share of "members"';
const PUBLICATION_MARKER_INSERT_SQL =
  'insert into "replica_publication_recoveries" ("id", "created_at", "deadline") values ($1, default, $2)';
const PUBLICATION_MARKER_DELETE_SQL =
  'delete from "replica_publication_recoveries" where "replica_publication_recoveries"."id" in ($1)';
const compactSql = (text: string) => text.replace(/\s+/g, " ").trim();

/** Scalar-only ownership witnesses recorded by the SQL-budget fixture. */
export interface SqlOwnedFrame {
  taskId: string;
  projectId: string;
  fromVersion: number | null;
  completeGap?: true;
  toVersion: number;
  agentInputPending: boolean;
  markerIds: string[];
  mark: SqlMark;
}
export interface SqlReceiptOwner {
  signalId: string;
  type: string;
  agentId: string;
  executionGeneration: number;
  spawnIncarnationId: string;
  stateSequence: number;
  state?: string;
}
export type SqlSpawnOwner = Pick<
  SqlReceiptOwner,
  "agentId" | "executionGeneration" | "spawnIncarnationId"
>;
const successfulSql = (q: SqlQuery) => q.completedAt !== undefined && !q.error && !q.errorCode;
const uuidMarker = (
  value: NonNullable<SqlQuery["parameters"]>[number] | undefined,
): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const sameSqlRoot = (a: SqlQuery, b: SqlQuery) =>
  a.transaction !== null &&
  a.transaction === b.transaction &&
  a.client === b.client &&
  a.backendPid === b.backendPid;
function completeSqlRoot(
  queries: readonly SqlQuery[],
  q: SqlQuery,
  receiptParent = false,
): SqlQuery[] | undefined {
  if (q.transaction === null) return;
  const root = queries.filter((entry) => entry.transaction === q.transaction);
  if (!root.every((entry) => sameSqlRoot(entry, q))) return;
  const first = root[0],
    last = root.at(-1);
  if (
    !first ||
    !last ||
    first.kind !== "begin" ||
    last.kind !== "commit" ||
    !root.every(successfulSql) ||
    root.some((entry) => entry.kind === "rollback") ||
    !(
      compactSql(first.sql) === "begin" ||
      (receiptParent && compactSql(first.sql) === "begin isolation level read committed")
    ) ||
    root.filter((q) => q.kind === "begin").length !== 1 ||
    root.filter((q) => q.kind === "commit").length !== 1 ||
    compactSql(last.sql) !== "commit"
  )
    return;
  return root;
}
function uniqueMarkerParent(queries: readonly SqlQuery[], marker: string) {
  const inserts = queries.filter(
    (q) =>
      /^insert into "replica_publication_recoveries"/i.test(q.sql) && q.parameters?.[0] === marker,
  );
  const deletes = queries.filter(
    (q) =>
      /^delete from "replica_publication_recoveries"/i.test(q.sql) &&
      q.parameters?.includes(marker),
  );
  if (inserts.length !== 1 || deletes.length !== 1) return;
  const insert = inserts[0];
  const deletion = deletes[0];
  if (!insert || !deletion) return;
  if (
    compactSql(insert.sql) !== PUBLICATION_MARKER_INSERT_SQL ||
    insert.parameters?.length !== 2 ||
    deletion.parameters?.length !== 1 ||
    compactSql(deletion.sql) !== PUBLICATION_MARKER_DELETE_SQL
  )
    return;
  const parent = completeSqlRoot(queries, insert, true);
  const finalizer = completeSqlRoot(queries, deletion);
  if (
    !parent ||
    !finalizer ||
    sameSqlRoot(insert, deletion) ||
    parent.filter((q) => /^insert into "replica_publication_recoveries"/i.test(q.sql)).length !==
      1 ||
    (parent.at(-1)?.completedAt ?? Infinity) > (finalizer[0]?.issuedAt ?? -Infinity) ||
    compactSql(finalizer[1]?.sql ?? "") !== PUBLICATION_FINALIZER_AUTHORIZATION_SQL ||
    !finalizer
      .slice(2, -1)
      .every(
        (q) =>
          q.kind === "statement" &&
          compactSql(q.sql) === PUBLICATION_MARKER_DELETE_SQL &&
          q.parameters?.length === 1 &&
          uuidMarker(q.parameters[0]),
      )
  )
    return;
  return { insert, deletion, parent, finalizer };
}

export const RECEIPT_OWNER_INSERT_SQL =
  'insert into "runtime_signal_receipts" ("runtime_id", "signal_id", "signal_type", "payload_hash", "stream_epoch", "state_sequence", "execution_generation", "spawn_incarnation_id", "turn_epoch", "result", "lease_token", "lease_expires_at", "completed_at", "created_at", "updated_at") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, default, default, date_trunc(\'milliseconds\', now()), default, default) on conflict do nothing returning "runtime_id", "signal_id", "signal_type", "payload_hash", "stream_epoch", "state_sequence", "execution_generation", "spawn_incarnation_id", "turn_epoch", "result", "lease_token", "lease_expires_at", "completed_at", "created_at", "updated_at"';

/** Both receipt finalizers stay charged, with exact successful parent and fixture-owner proof. */
export function ownedReceiptFinalizers(
  queries: readonly SqlQuery[],
  receipts: readonly SqlReceiptOwner[],
  spawns: readonly SqlSpawnOwner[],
) {
  const result: { owner: SqlReceiptOwner; parent: SqlQuery[]; finalizer: SqlQuery[] }[] = [];
  for (const deletion of queries.filter(
    (q) => compactSql(q.sql) === PUBLICATION_MARKER_DELETE_SQL,
  )) {
    const marker = deletion.parameters?.[0];
    if (!uuidMarker(marker)) continue;
    const proof = uniqueMarkerParent(queries, marker);
    if (proof?.finalizer.length !== 4) continue;
    const receiptQueries = proof.parent.filter(
      (q) => compactSql(q.sql) === RECEIPT_OWNER_INSERT_SQL,
    );
    if (receiptQueries.length !== 1) continue;
    const receipt = receiptQueries[0];
    if (!receipt) continue;
    const p = receipt.parameters;
    const owners = receipts.filter(
      (owner) =>
        owner.signalId === p?.[1] &&
        owner.type === p[2] &&
        owner.stateSequence === p[5] &&
        owner.executionGeneration === p[6] &&
        owner.spawnIncarnationId === p[7],
    );
    const owner = owners[0];
    if (
      owners.length !== 1 ||
      !owner ||
      receipt.rowCount !== 1 ||
      receipts.filter((entry) => entry.signalId === owner.signalId).length !== 1 ||
      spawns.filter(
        (spawn) =>
          spawn.agentId === owner.agentId &&
          spawn.executionGeneration === owner.executionGeneration &&
          spawn.spawnIncarnationId === owner.spawnIncarnationId,
      ).length !== 1 ||
      !(
        owner.type === "AgentSpawned" ||
        (owner.type === "AgentStateChanged" && owner.state === "idle")
      )
    )
      continue;
    result.push({ owner, parent: proof.parent, finalizer: proof.finalizer });
  }
  return result;
}
/** The four-entry Idle calibration is local to the complete post-cut settled bucket. */
export function ownedIdleFinalizerCredit(
  queries: readonly SqlQuery[],
  bucket: readonly SqlQuery[],
  cut: number,
  receipts: readonly SqlReceiptOwner[],
  spawns: readonly SqlSpawnOwner[],
): number {
  const candidates = ownedReceiptFinalizers(queries, receipts, spawns).filter(
    (proof) =>
      proof.owner.type === "AgentStateChanged" &&
      proof.owner.state === "idle" &&
      proof.parent.some((q, i) => i === 0 && queries.indexOf(q) >= cut) &&
      proof.finalizer.every((q) => bucket.includes(q)),
  );
  return candidates.length === 1 ? 4 : 0;
}

// The complete deferred-source root, pinned without changing SQL normalization.
// The images include unc_agent_execution_status; the pending image includes
// bounded fork occupancy. The deadline lock and write target stranded repair;
// notification statements use pending-subject keys.
const DEFERRED_SOURCE_SQL_HASHES = [
  "e6f07d43b5c21db0fbb9a31feac2dc599787763393dd5acbfad80e247eb02ad5",
  "108a476321a8126925f1077f1724a039be15736593394c7ecf3b0ca2a6ebbb87",
  "108a476321a8126925f1077f1724a039be15736593394c7ecf3b0ca2a6ebbb87",
  "3bc69bc6de7d94fd04df5972cfcaad0bf5cc523461a441a354e9bdc69d2b2d85",
  "9a70ab964c5c0e5fd9bb42f61d0c803bc070a2501f20986348c1a2b4bcd92d2c",
  "42fa957d6b4de4fb40ac3fdeeea7f61edca91e6780f677392c33d797c2f33e22",
  "165745be5e572a2ce41d9b55309d2c01c1e658fac6a6bf82709cdd45a54314a4",
  "07df3061b3189a011c27223927668647ee46e72415b29829f0dcca39c707b0d1",
  "020105bb35153c2a03fc5e86d0f53952494538b92fa3ccd667b8eb2f947cba33",
  "f5e6abfa012b000d5428fcf10a7ccf3801e4ec23041131c220e30facb6750d7a",
  "9505cacb7c710ed17125fcc6cb3669e8ddca6c8cd8af6a31f6b3cd64604c3098",
];
// A deferred gap reads the pending field without the incremental agent projection.
const DEFERRED_GAP_PENDING_SQL_HASH =
  "112e5ad8c373ea1b9b735cb7d077cf67305561023497a01d872c98903f0c6262";
const exactSqlHash = (sql: string) => createHash("sha256").update(compactSql(sql)).digest("hex");
/** Six source-owned additions and its unique DELETE; no roots, checkouts or lookup allowance. */
export function deferredSourceCredits(
  queries: readonly SqlQuery[],
  frames: readonly SqlOwnedFrame[],
  taskId: string,
  projectId: string,
): ReadonlySet<SqlQuery> {
  const candidates: SqlQuery[][] = [];
  for (const begin of queries.filter(
    (q) => q.kind === "begin" && q.label === "delivery:chat mention routing",
  )) {
    const root = completeSqlRoot(queries, begin);
    const hashes = root?.map((q) => exactSqlHash(q.sql));
    const gapPendingImage = hashes?.[4] === DEFERRED_GAP_PENDING_SQL_HASH;
    if (
      root?.length !== 11 ||
      !hashes?.every((hash, i) =>
        i === 4 && gapPendingImage
          ? hash === DEFERRED_GAP_PENDING_SQL_HASH
          : hash === DEFERRED_SOURCE_SQL_HASHES[i],
      ) ||
      !root.every((q) => q.label === begin.label) ||
      root.some((q, i) => q.kind !== (i === 0 ? "begin" : i === 10 ? "commit" : "statement"))
    )
      continue;
    const [
      ,
      lockA,
      lockB,
      fullImage,
      pendingImage,
      notice,
      dueLock,
      dueUpdate,
      markerInsert,
      cardIntent,
      commit,
    ] = root;
    if (
      !lockA ||
      !lockB ||
      !fullImage ||
      !pendingImage ||
      !notice ||
      !dueLock ||
      !dueUpdate ||
      !markerInsert ||
      !cardIntent ||
      !commit
    )
      continue;
    const a = lockA.fixtureOwnership,
      b = lockB.fixtureOwnership,
      image = fullImage.fixtureOwnership,
      pending = pendingImage.fixtureOwnership,
      cursor = cardIntent.fixtureOwnership;
    if (
      !a ||
      !b ||
      !image ||
      !pending ||
      !cursor ||
      a.taskId !== taskId ||
      b.taskId !== taskId ||
      image.taskId !== taskId ||
      pending.taskId !== taskId ||
      cursor.taskId !== taskId ||
      a.projectId !== projectId ||
      b.projectId !== projectId ||
      image.projectId !== projectId ||
      cursor.projectId !== projectId ||
      typeof a.version !== "number" ||
      !Number.isSafeInteger(a.version) ||
      a.version !== b.version ||
      a.version !== image.version ||
      cursor.version !== a.version + 1
    )
      continue;
    if ([lockA, lockB, fullImage, pendingImage, cardIntent].some((q) => q.rowCount !== 1)) continue;
    const sameBinding = [lockA, lockB, fullImage, pendingImage].every((q) => {
      const binding = [...q.sql.matchAll(/where "tasks"\."id" (?:= |in \()\$(\d+)/g)].at(-1);
      return binding && q.parameters?.[Number(binding[1]) - 1] === taskId;
    });
    if (
      !sameBinding ||
      cardIntent.parameters?.[1] !== projectId ||
      cardIntent.parameters[2] !== taskId
    )
      continue;
    const marker = markerInsert.parameters?.[0];
    if (!uuidMarker(marker)) continue;
    const proof = uniqueMarkerParent(queries, marker);
    if (!proof || proof.insert !== markerInsert) continue;
    const ownFrames = frames.filter((f) => f.markerIds.includes(marker));
    if (
      !ownFrames.length ||
      !ownFrames.every(
        (f) =>
          f.taskId === taskId &&
          f.projectId === projectId &&
          f.markerIds.length === 1 &&
          // A gap makes no wire predecessor claim. The exact lock reads and
          // cursor result above prove the step independently of the frame.
          (gapPendingImage
            ? f.fromVersion === null && f.completeGap === true
            : f.fromVersion === a.version) &&
          f.toVersion === cursor.version &&
          typeof f.agentInputPending === "boolean" &&
          f.mark.queries > queries.indexOf(commit) &&
          f.mark.queries <= queries.indexOf(proof.deletion),
      ) ||
      new Set(ownFrames.map((f) => f.agentInputPending)).size !== 1
    )
      continue;
    candidates.push([
      fullImage,
      notice,
      dueLock,
      dueUpdate,
      markerInsert,
      cardIntent,
      proof.deletion,
    ]);
  }
  return new Set(candidates.length === 1 ? candidates[0] : []);
}

/** A checkpoint receives six only with every root addition, and one only for its DELETE. */
export function deferredSourceBucketCredit(
  credits: ReadonlySet<SqlQuery>,
  bucket: readonly SqlQuery[],
): number {
  const root = [...credits].filter((q) => compactSql(q.sql) !== PUBLICATION_MARKER_DELETE_SQL);
  const deletions = [...credits].filter((q) => compactSql(q.sql) === PUBLICATION_MARKER_DELETE_SQL);
  if (root.length !== 6 || deletions.length !== 1) return 0;
  return (
    (root.every((q) => bucket.includes(q)) ? 6 : 0) +
    (deletions.some((q) => bucket.includes(q)) ? 1 : 0)
  );
}

/** Only complete exact-marker finalizers can inherit a pre-cut committed parent's origin. */
function priorPublicationFinalizers(queries: readonly SqlQuery[], cut: number): Set<number> {
  const roots = new Map<number, { index: number; query: SqlQuery }[]>();
  for (const [index, query] of queries.entries()) {
    if (query.transaction === null) continue;
    const root = roots.get(query.transaction) ?? [];
    root.push({ index, query });
    roots.set(query.transaction, root);
  }
  const successful = (query: SqlQuery) =>
    query.completedAt !== undefined && query.error === undefined && query.errorCode === undefined;
  const result = new Set<number>();
  for (const [transaction, root] of roots) {
    if (root.length !== 4) continue;
    const [begin, authorization, deletion, commit] = root;
    if (
      !begin ||
      !authorization ||
      !deletion ||
      !commit ||
      begin.index < cut ||
      begin.query.kind !== "begin" ||
      compactSql(begin.query.sql) !== "begin" ||
      authorization.query.kind !== "statement" ||
      compactSql(authorization.query.sql) !== PUBLICATION_FINALIZER_AUTHORIZATION_SQL ||
      deletion.query.kind !== "statement" ||
      compactSql(deletion.query.sql) !== PUBLICATION_MARKER_DELETE_SQL ||
      commit.query.kind !== "commit" ||
      compactSql(commit.query.sql) !== "commit" ||
      !root.every(({ query }) => successful(query))
    )
      continue;
    const marker = deletion.query.parameters?.[0];
    if (
      deletion.query.parameters?.length !== 1 ||
      typeof marker !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(marker)
    )
      continue;
    const inserts = queries.flatMap((query, index) =>
      /^insert into "replica_publication_recoveries"/i.test(query.sql) &&
      query.parameters?.[0] === marker
        ? [{ query, index }]
        : [],
    );
    const deletes = queries.filter(
      (query) =>
        /^delete from "replica_publication_recoveries"/i.test(query.sql) &&
        query.parameters?.includes(marker),
    );
    const parentInsert = inserts[0];
    if (
      inserts.length !== 1 ||
      deletes.length !== 1 ||
      !parentInsert ||
      parentInsert.index >= cut ||
      compactSql(parentInsert.query.sql) !== PUBLICATION_MARKER_INSERT_SQL ||
      parentInsert.query.parameters?.length !== 2 ||
      parentInsert.query.transaction === null ||
      parentInsert.query.transaction === transaction
    )
      continue;
    const parent = roots.get(parentInsert.query.transaction);
    const parentBegin = parent?.[0];
    const parentCommit = parent?.at(-1);
    if (
      !parent ||
      !parentBegin ||
      !parentCommit ||
      parentBegin.index >= cut ||
      parentBegin.query.kind !== "begin" ||
      parentCommit.query.kind !== "commit" ||
      parentCommit.index >= begin.index ||
      !parent.every(({ query }) => successful(query)) ||
      parent.some(({ query }) => query.kind === "rollback") ||
      parent.filter(({ query }) => /^insert into "replica_publication_recoveries"/i.test(query.sql))
        .length !== 1 ||
      parent.filter(({ query }) => query.kind === "begin").length !== 1 ||
      parent.filter(({ query }) => query.kind === "commit").length !== 1
    )
      continue;
    result.add(transaction);
  }
  return result;
}

/** Post-cut statements of transactions opened before the cut retain their opening phase. */
export function sqlSliceByTransactionOrigin(
  trace: { queries: readonly SqlQuery[]; checkouts: readonly SqlCheckout[] },
  from: SqlMark,
  to: SqlMark = sqlMark(trace),
  priorPhases: readonly string[] = [],
  options: { publicationMarkerOrigins?: boolean } = {},
): { settled: SqlSlice; priorTail: SqlSlice } {
  const priorFinalizers = options.publicationMarkerOrigins
    ? priorPublicationFinalizers(trace.queries.slice(0, to.queries), from.queries)
    : new Set<number>();
  const begins = new Map<number, number>();
  for (const [index, query] of trace.queries.slice(0, to.queries).entries())
    if (query.kind === "begin" && query.transaction !== null) begins.set(query.transaction, index);
  const settled: SqlQuery[] = [];
  const priorTail: SqlQuery[] = [];
  for (const query of trace.queries.slice(from.queries, to.queries)) {
    const begin = query.transaction === null ? undefined : begins.get(query.transaction);
    if (query.transaction !== null && begin === undefined)
      throw new Error("Measured transaction has no recorded BEGIN origin");
    const inherited = priorPhases.some(
      (phase) => query.label === phase || query.label?.startsWith(`${phase}/`),
    );
    (inherited ||
    (begin !== undefined && begin < from.queries) ||
    (query.transaction !== null && priorFinalizers.has(query.transaction))
      ? priorTail
      : settled
    ).push(query);
  }
  return {
    settled: {
      queries: settled,
      checkouts: trace.checkouts
        .slice(from.checkouts, to.checkouts)
        .filter(
          (checkout) =>
            !priorPhases.some(
              (phase) => checkout.label === phase || checkout.label?.startsWith(`${phase}/`),
            ),
        ),
    },
    priorTail: {
      queries: priorTail,
      checkouts: trace.checkouts
        .slice(from.checkouts, to.checkouts)
        .filter((checkout) =>
          priorPhases.some(
            (phase) => checkout.label === phase || checkout.label?.startsWith(`${phase}/`),
          ),
        ),
    },
  };
}

/** Collapse whitespace and literals so repeated statements group together. */
export function normalizeSql(sql: string): string {
  return sql
    .replace(/\s+/g, " ")
    .replace(/'(?:[^']|'')*'/g, "?")
    .replace(/\$\d+/g, "$n")
    .replace(/\b\d+(?:\.\d+)?\b/g, "N")
    .replace(/\(\s*\$n(?:\s*,\s*\$n)+\s*\)/g, "($n…)")
    .trim();
}

const CONTROL = new Set(["begin", "commit", "rollback", "savepoint", "release"]);

/** Statement kind plus the first target table, e.g. `select tasks`, `insert events`. */
export function sqlTarget(sql: string): string {
  const text = sql.replace(/\s+/g, " ").trim();
  const head = text.split(" ", 1)[0]?.toLowerCase() ?? "";
  if (CONTROL.has(head)) return head;
  const ident = String.raw`"?([a-zA-Z_][\w$]*)"?(?:\."?([a-zA-Z_][\w$]*)"?)?`;
  const pick = (re: RegExp): string | undefined => {
    const m = re.exec(text);
    return m ? (m[2] ?? m[1]) : undefined;
  };
  let kind = head;
  let table: string | undefined;
  if (head === "with") {
    // The statement after the CTE list decides the kind; report the CTE body's target.
    const main = /\)\s*(select|insert|update|delete)\b/i.exec(text);
    kind = `with ${main?.[1]?.toLowerCase() ?? "select"}`;
  }
  if (kind.endsWith("insert")) table = pick(new RegExp(String.raw`insert into ${ident}`, "i"));
  else if (kind.endsWith("update"))
    table = pick(new RegExp(String.raw`update (?:only )?${ident}`, "i"));
  else if (kind.endsWith("delete")) table = pick(new RegExp(String.raw`delete from ${ident}`, "i"));
  table ??= pick(new RegExp(String.raw`\bfrom ${ident}`, "i"));
  if (kind === "select" && /\bfor (?:no key )?update\b|\bfor (?:key )?share\b/i.test(text))
    kind = "select…lock";
  return table ? `${kind} ${table}` : kind;
}

export interface SqlDuplicate {
  sql: string;
  count: number;
}

export function sqlDuplicates(queries: readonly SqlQuery[]): SqlDuplicate[] {
  const counts = new Map<string, number>();
  for (const query of queries) {
    if (query.kind !== "statement") continue;
    const key = normalizeSql(query.sql);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts]
    .filter(([, count]) => count > 1)
    .map(([sql, count]) => ({ sql, count }))
    .sort((a, b) => b.count - a.count || a.sql.localeCompare(b.sql));
}

function histogram(keys: Iterable<string>): [string, number][] {
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Human-readable breakdown printed when a budget fails. */
export function formatSqlReport(
  title: string,
  queries: readonly SqlQuery[],
  opts: { duplicates?: number; sqlWidth?: number; checkouts?: readonly SqlCheckout[] } = {},
): string {
  const width = opts.sqlWidth ?? 160;
  const counts = sqlCounts(queries);
  const checkouts = opts.checkouts ? `, ${String(opts.checkouts.length)} checkouts` : "";
  const lines = [
    `── ${title}: ${String(counts.statements)} statements, ${String(counts.transactions)} transactions (commit ${String(counts.commits)}, rollback ${String(counts.rollbacks)}, savepoint ${String(counts.savepoints)})${checkouts}`,
    "by phase:",
  ];
  const phases = new Map<string, SqlQuery[]>();
  for (const query of queries) {
    const key = query.label ?? UNSCOPED_SQL_PHASE;
    phases.set(key, [...(phases.get(key) ?? []), query]);
  }
  const checkoutsByPhase = new Map<string, number>();
  for (const checkout of opts.checkouts ?? []) {
    const key = checkout.label ?? UNSCOPED_SQL_PHASE;
    checkoutsByPhase.set(key, (checkoutsByPhase.get(key) ?? 0) + 1);
  }
  for (const [phase, list] of [...phases].sort((a, b) => b[1].length - a[1].length)) {
    const c = sqlCounts(list);
    const phaseCheckouts = opts.checkouts
      ? `, checkouts ${String(checkoutsByPhase.get(phase) ?? 0)}`
      : "";
    lines.push(
      `  ${String(c.statements).padStart(5)}  ${phase}  (tx ${String(c.transactions)}${phaseCheckouts})`,
    );
  }
  lines.push("by transaction:");
  const transactions = new Map<string, SqlQuery[]>();
  for (const query of queries) {
    const key = query.transaction === null ? "(autocommit)" : `tx ${String(query.transaction)}`;
    transactions.set(key, [...(transactions.get(key) ?? []), query]);
  }
  for (const [key, list] of transactions) {
    const tables = histogram(
      list.filter((q) => q.kind === "statement").map((q) => sqlTarget(q.sql)),
    )
      .map(([target, n]) => (n > 1 ? `${target}×${String(n)}` : target))
      .join(", ");
    // Autocommit statements span phases; the phase table above attributes them.
    const phase = key === "(autocommit)" ? "" : ` [${list[0]?.label ?? UNSCOPED_SQL_PHASE}]`;
    lines.push(`  ${String(list.length).padStart(5)}  ${key}${phase} ${truncate(tables, width)}`);
  }
  lines.push("by table+kind:");
  for (const [target, n] of histogram(queries.map((q) => sqlTarget(q.sql))))
    lines.push(`  ${String(n).padStart(5)}  ${target}`);
  const duplicates = sqlDuplicates(queries).slice(0, opts.duplicates ?? 15);
  lines.push(duplicates.length ? "duplicates (same normalized SQL):" : "duplicates: none");
  for (const duplicate of duplicates)
    lines.push(`  ${String(duplicate.count).padStart(5)}× ${truncate(duplicate.sql, width)}`);
  return lines.join("\n");
}

export interface SqlBudget {
  statements: number;
  transactions: number;
  /** Rolled-back transactions tolerated (default 0); each must also pass the caller's classifier. */
  rollbacks?: number;
  /** Pool checkouts, gated when pinned and the caller passes the bucket's checkouts. */
  checkouts?: number;
}

/**
 * Throws with the full report when a measured bucket exceeds its pinned budget.
 * Budgets only go down: a lower measurement passes and is reported for ratcheting.
 * `null` marks a bucket reported but deliberately not gated; `undefined` is a
 * missing pin and fails.
 */
export function assertSqlBudget(
  label: string,
  queries: readonly SqlQuery[],
  budget: SqlBudget | null | undefined,
  checkouts?: readonly SqlCheckout[],
): void {
  if (budget === null) return;
  const report = () => formatSqlReport(label, queries, { checkouts });
  if (!budget) throw new Error(`${label}: no pinned SQL budget\n${report()}`);
  const counts = sqlCounts(queries);
  const rollbacks = budget.rollbacks ?? 0;
  if (
    counts.statements > budget.statements ||
    counts.transactions > budget.transactions ||
    counts.rollbacks > rollbacks
  ) {
    throw new Error(
      `${label}: ${String(counts.statements)} statements / ${String(counts.transactions)} transactions / ${String(counts.rollbacks)} rollbacks exceeds the pinned budget ${String(budget.statements)} / ${String(budget.transactions)} / ${String(rollbacks)}\n${report()}`,
    );
  }
  if (budget.checkouts !== undefined && checkouts && checkouts.length > budget.checkouts) {
    throw new Error(
      `${label}: ${String(checkouts.length)} checkouts exceeds the pinned ${String(budget.checkouts)}\n${report()}`,
    );
  }
}

/**
 * Every opened transaction finished, savepoints were released, and every
 * rolled-back transaction is one the caller classifies as expected (its
 * statements in issue order, ending with ROLLBACK). Budgets cap how many.
 */
export function assertCleanTransactions(
  label: string,
  queries: readonly SqlQuery[],
  expectedRollback: (transaction: readonly SqlQuery[]) => boolean = () => false,
): void {
  const counts = sqlCounts(queries);
  // `ROLLBACK TO SAVEPOINT` closes a savepoint, not the transaction.
  const savepointRollbacks = queries.filter(
    (q) => q.kind === "rollback" && /^rollback to savepoint\b/i.test(q.sql.trim()),
  ).length;
  const rolledBack = new Set(
    queries.filter((q) => q.kind === "rollback").map((q) => q.transaction),
  );
  const unexpected = [...rolledBack].filter(
    (tx) => !expectedRollback(queries.filter((q) => q.transaction === tx)),
  );
  if (
    counts.transactions !== counts.commits + counts.rollbacks - savepointRollbacks ||
    counts.savepoints !== counts.releases + savepointRollbacks ||
    unexpected.length > 0
  ) {
    const detail = queries
      .filter((q) => q.transaction !== null && unexpected.includes(q.transaction))
      .map(
        (q) =>
          `  tx ${String(q.transaction)} [${q.label ?? UNSCOPED_SQL_PHASE}] ${truncate(q.sql, 200)}`,
      )
      .join("\n");
    throw new Error(
      `${label}: unbalanced transactions or unexpected rollback ${JSON.stringify(counts)}\nunexpected rollbacks:\n${detail}\n${formatSqlReport(label, queries)}`,
    );
  }
}

/** `count× table+kind` summary of the top duplicated statements. */
export function topDuplicatesCell(queries: readonly SqlQuery[], top = 5): string {
  const duplicates = sqlDuplicates(queries).slice(0, top);
  if (!duplicates.length) return "—";
  return duplicates
    .map((duplicate) => `${String(duplicate.count)}× \`${truncate(sqlTarget(duplicate.sql), 60)}\``)
    .join("<br>");
}

/* ── baseline file (`SQL_BUDGETS.md`) ── */

const BASELINE_HEADER = [
  "# SQL round-trip baselines",
  "",
  "Each section is regenerated by its own spec with `UNC_SQL_BUDGET_BASELINE=<abs path to this file>`;",
  "runs accumulate in gitignored `*.runs.jsonl` sidecars. Pinned budgets live in `sql-budgets.ts`",
  "(runtime signals: `SOCKET_BASELINE_LIMITS` in `runtime-signal-receipts.postgres.test.ts`).",
  "",
].join("\n");

/**
 * Replace (or append) one spec's block, delimited by
 * `<!-- sql-budget:<id> -->` … `<!-- /sql-budget:<id> -->`, leaving other
 * sections untouched. The file is then run through oxfmt so a regenerated
 * baseline passes `format:check` as written.
 */
export function writeSqlBudgetSection(file: string, id: string, markdown: string): void {
  const open = `<!-- sql-budget:${id} -->`;
  const close = `<!-- /sql-budget:${id} -->`;
  const block = `${open}\n\n${markdown.trim()}\n\n${close}`;
  const current = existsSync(file) ? readFileSync(file, "utf8") : `${BASELINE_HEADER}\n`;
  const start = current.indexOf(open);
  const end = current.indexOf(close);
  const next =
    start >= 0 && end > start
      ? `${current.slice(0, start)}${block}${current.slice(end + close.length)}`
      : `${current.trimEnd()}\n\n${block}\n`;
  writeFileSync(file, next);
  // oxfmt refuses paths containing "..", so it runs from the file's directory;
  // it finds the repo config upward from there.
  const format = spawnSync(
    path.resolve(import.meta.dirname, "../../node_modules/.bin/oxfmt"),
    [path.basename(file)],
    { cwd: path.dirname(path.resolve(file)), encoding: "utf8" },
  );
  if (format.status !== 0) {
    throw new Error(`formatting ${file} failed: ${format.stderr || format.stdout}`);
  }
}

/** Append this run's rows to a JSONL sidecar and return every accumulated row. */
export function accumulateSqlBudgetRuns<T>(sidecar: string, rows: readonly T[]): T[] {
  if (rows.length) appendFileSync(sidecar, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  if (!existsSync(sidecar)) return [];
  return readFileSync(sidecar, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T);
}

/** `min–max` of a list, or the single value. */
export function valueRange(values: readonly number[]): string {
  if (!values.length) return "n/a";
  const min = Math.min(...values);
  const max = Math.max(...values);
  return min === max ? String(min) : `${String(min)}–${String(max)}`;
}

/** Empirical regression envelope; unstable samples cannot produce a usable pin. */
export function calibrateConcurrentBudget(samples: readonly number[], kind: "mean" | "p95") {
  if (samples.length < 3 || samples.some((value) => !Number.isFinite(value) || value < 0))
    throw new Error("Calibration requires at least three finite, non-negative independent samples");
  const baseline = samples[0] ?? 0;
  const mean =
    baseline + samples.reduce((sum, value) => sum + (value - baseline), 0) / samples.length;
  const max = Math.max(...samples);
  const sd = Math.sqrt(
    samples.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (samples.length - 1),
  );
  const tolerance = mean < 10 ? 1 : mean * 0.1;
  const stable = 3 * sd <= tolerance;
  const scale = kind === "mean" ? 10_000 : 1;
  return {
    samples: [...samples],
    n: samples.length,
    mean,
    max,
    sd,
    tolerance,
    stable,
    ceiling: stable ? Math.ceil((max + 3 * sd) * scale) / scale : null,
  };
}

export interface SqlOperationCounts {
  statements: number;
  transactions: number;
  checkouts: number;
}

/** A transaction keeps its opening owner/window through COMMIT, even across the resolved boundary. */
export function attributeSqlLoadWindow(
  queries: readonly SqlQuery[],
  checkouts: readonly SqlCheckout[],
  resolvedMark: number,
  resolvedCheckouts: number,
): {
  buckets: Map<string, SqlOperationCounts>;
  instances: Map<string, SqlOperationCounts>;
} {
  const buckets = new Map<string, SqlOperationCounts>();
  const instances = new Map<string, SqlOperationCounts>();
  const origins = new Map<number, { label: string; trailing: boolean }>();
  const entry = (map: Map<string, SqlOperationCounts>, key: string) => {
    let value = map.get(key);
    if (!value) {
      value = { statements: 0, transactions: 0, checkouts: 0 };
      map.set(key, value);
    }
    return value;
  };
  for (const [position, query] of queries.entries()) {
    let origin = {
      label: query.label ?? UNSCOPED_SQL_PHASE,
      trailing: position >= resolvedMark,
    };
    if (query.transaction !== null) {
      if (query.kind === "begin") origins.set(query.transaction, origin);
      const opened = origins.get(query.transaction);
      if (!opened) throw new Error("Measured transaction has no recorded BEGIN origin");
      origin = opened;
    }
    const bucket = entry(
      buckets,
      origin.trailing ? "trailing" : (origin.label.split("#")[0] ?? UNSCOPED_SQL_PHASE),
    );
    bucket.statements++;
    if (query.kind === "begin") bucket.transactions++;
    if (!origin.trailing && origin.label.includes("#")) {
      const instance = entry(instances, origin.label);
      instance.statements++;
      if (query.kind === "begin") instance.transactions++;
    }
  }
  for (const [position, checkout] of checkouts.entries()) {
    const trailing = position >= resolvedCheckouts;
    const label = checkout.label ?? UNSCOPED_SQL_PHASE;
    entry(buckets, trailing ? "trailing" : (label.split("#")[0] ?? UNSCOPED_SQL_PHASE)).checkouts++;
    if (!trailing && label.includes("#")) entry(instances, label).checkouts++;
  }
  return { buckets, instances };
}

/** Compact failure-only table; query families keep BEGIN ownership just like the mean gate. */
export function formatSqlFamilyDeltas(
  queries: readonly SqlQuery[],
  resolvedMark: number,
  baseline: readonly { sql: string; count: number }[],
  baselineOperations: number,
  operations: number,
  owner = "chat",
): string {
  const origins = new Map<number, { label: string; beforeResolution: boolean }>();
  const actual = new Map<string, number>();
  for (const [index, query] of queries.entries()) {
    let origin = {
      label: query.label ?? UNSCOPED_SQL_PHASE,
      beforeResolution: index < resolvedMark,
    };
    if (query.transaction !== null) {
      if (query.kind === "begin") origins.set(query.transaction, origin);
      const opening = origins.get(query.transaction);
      if (!opening) throw new Error("Measured transaction has no recorded BEGIN origin");
      origin = opening;
    }
    if (!origin.beforeResolution || origin.label.split("#")[0] !== owner) continue;
    const sql = normalizeSql(query.sql);
    actual.set(sql, (actual.get(sql) ?? 0) + 1);
  }
  const expected = new Map(
    baseline.map(({ sql, count }) => [normalizeSql(sql), count / baselineOperations]),
  );
  const rows = [...new Set([...expected.keys(), ...actual.keys()])]
    .map((sql) => {
      const before = expected.get(sql) ?? 0;
      const after = (actual.get(sql) ?? 0) / operations;
      return { sql, before, after, delta: after - before, fresh: !expected.has(sql) };
    })
    .filter((row) => Math.abs(row.delta) > 1e-9)
    .sort(
      (a, b) =>
        Number(b.fresh) - Number(a.fresh) ||
        Math.abs(b.delta) - Math.abs(a.delta) ||
        a.sql.localeCompare(b.sql),
    );
  const display = rows.slice(0, 12);
  const family = (sql: string) =>
    sql.includes('left join "pending_agent_inputs"') &&
    /SELECT c.id FROM pending_agent_inputs/i.test(sql)
      ? "readDrainPreflight"
      : sqlTarget(sql);
  const lines = [
    `SQL families per ${owner}: baseline | observed | delta | family (normalized SHA256)`,
    ...display.map(
      (r) =>
        `${r.before.toFixed(4)} | ${r.after.toFixed(4)} | ${r.delta.toFixed(4)} | ${r.fresh ? "NEW shape " : ""}${family(r.sql)} ${createHash("sha256").update(r.sql).digest("hex").slice(0, 12)}`,
    ),
  ];
  if (rows.length > display.length)
    lines.push(
      `${String(rows.length - display.length)} additional changed families; delta ${rows
        .slice(display.length)
        .reduce((n, r) => n + r.delta, 0)
        .toFixed(4)}`,
    );
  lines.push(
    `TOTAL ${(baseline.reduce((n, r) => n + r.count, 0) / baselineOperations).toFixed(4)} | ${([...actual.values()].reduce((n, v) => n + v, 0) / operations).toFixed(4)}`,
  );
  return lines.join("\n");
}
