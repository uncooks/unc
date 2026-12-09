import { taskVisibleToUserSql } from "@/server/db/task-visibility";
import { AsyncLocalStorage } from "node:async_hooks";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import { and, eq, inArray, asc, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { members, projects, tasks, runtimes } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

export interface SocketMembershipIdentity {
  membershipId: string;
  accountId: string;
  userId: string;
}

export interface UiTaskSocketIdentity extends SocketMembershipIdentity {
  projectId: string;
}

export interface UiTaskFanoutCandidate {
  identity: UiTaskSocketIdentity;
  send: () => void;
  reject: () => void;
}

export type UserSignalScope =
  | { kind: "runtime"; runtimeId: string }
  | { kind: "account" }
  | { kind: "project"; projectId: string }
  | { kind: "task"; projectId: string; taskId: string };

export interface UserSignalFanoutCandidate {
  identity: SocketMembershipIdentity;
  send: () => void;
  reject: () => void;
}

let admissionOverrideForTests: ((identity: Readonly<UiTaskSocketIdentity>) => boolean) | undefined;

let userSignalAdmissionOverrideForTests:
  | ((identity: Readonly<SocketMembershipIdentity>, scope: Readonly<UserSignalScope>) => boolean)
  | undefined;

export function setUiFanoutAdmissionForTests(
  hook: ((identity: Readonly<UiTaskSocketIdentity>) => boolean) | undefined,
): void {
  if (process.env.VITEST !== "true") throw new Error("test hook is unavailable");
  admissionOverrideForTests = hook;
}

export function setUserSignalFanoutAdmissionForTests(
  hook:
    | ((identity: Readonly<SocketMembershipIdentity>, scope: Readonly<UserSignalScope>) => boolean)
    | undefined,
): void {
  if (process.env.VITEST !== "true") throw new Error("test hook is unavailable");
  userSignalAdmissionOverrideForTests = hook;
}

function identityKey(identity: UiTaskSocketIdentity): string {
  return [identity.membershipId, identity.accountId, identity.userId, identity.projectId].join(
    "\u0000",
  );
}

function membershipIdentityKey(identity: SocketMembershipIdentity): string {
  return [identity.membershipId, identity.accountId, identity.userId].join("\u0000");
}

/**
 * Authorization decisions of one fanout transaction, keyed by the exact target
 * and candidate identity set. The membership rows stay share-locked until the
 * transaction ends, so a repeated identical fanout reuses the first decision.
 */
type FanoutAuthorizationCache = Map<string, Promise<FanoutAuthorization>>;
interface FanoutAuthorization {
  authorized: Set<string>;
  stillMembers: Set<string>;
}

function cachedAuthorization(
  cache: FanoutAuthorizationCache | undefined,
  key: string,
  load: () => Promise<FanoutAuthorization>,
): Promise<FanoutAuthorization> {
  if (!cache) return load();
  const cached = cache.get(key);
  if (cached) return cached;
  const loaded = load();
  cache.set(key, loaded);
  return loaded;
}

function userAuthorizationKey(
  accountId: string,
  scope: UserSignalScope,
  candidates: readonly UserSignalFanoutCandidate[],
): string {
  return [
    "user",
    accountId,
    JSON.stringify(scope),
    ...[...new Set(candidates.map((c) => membershipIdentityKey(c.identity)))].sort(),
  ].join("\u0001");
}

function taskAuthorizationKey(
  taskId: string,
  candidates: readonly UiTaskFanoutCandidate[],
): string {
  return [
    "task",
    taskId,
    ...[...new Set(candidates.map((c) => identityKey(c.identity)))].sort(),
  ].join("\u0001");
}

async function fanOutUserSignalInTransaction(
  tx: AppDbOrTx,
  accountId: string,
  scope: UserSignalScope,
  candidates: readonly UserSignalFanoutCandidate[],
  cache?: FanoutAuthorizationCache,
): Promise<void> {
  if (candidates.length === 0) return;
  if (scope.kind === "runtime") {
    // Runtime first, then exact recipient membership, matching member.remove.
    const [runtime] = await tx
      .select({ accountId: runtimes.accountId })
      .from(runtimes)
      .where(eq(runtimes.id, scope.runtimeId))
      .for("share");
    const rows = await runtimeRecipientMemberships(tx, accountId, candidates);
    const reachable = runtime?.accountId === accountId;
    const authorized = new Set(rows.map(membershipIdentityKey));
    for (const candidate of candidates) {
      if (!authorized.has(membershipIdentityKey(candidate.identity))) candidate.reject();
      else if (reachable) candidate.send();
    }
    return;
  }
  const { authorized, stillMembers } = await cachedAuthorization(
    cache,
    userAuthorizationKey(accountId, scope, candidates),
    () => authorizeUserSignalCandidates(tx, accountId, scope, candidates),
  );

  // Queue bytes while the exact membership row remains share-locked. Member
  // deletion takes the conflicting lock, which puts every publication on one
  // side of the committed removal boundary. WebSocket.send itself is sync.
  for (const candidate of candidates) {
    const key = membershipIdentityKey(candidate.identity);
    if (authorized.has(key)) candidate.send();
    else if (!stillMembers.has(key)) candidate.reject();
  }
}

async function authorizeUserSignalCandidates(
  tx: AppDbOrTx,
  accountId: string,
  scope: Exclude<UserSignalScope, { kind: "runtime" }>,
  candidates: readonly UserSignalFanoutCandidate[],
): Promise<FanoutAuthorization> {
  const membershipIds = [
    ...new Set(candidates.map((candidate) => candidate.identity.membershipId)),
  ];
  const baseSelection = {
    membershipId: members.id,
    accountId: members.organizationId,
    userId: members.userId,
  };
  // `OF members` is load-bearing, not decoration. A PostgreSQL locking clause
  // with no `OF` locks a row from EVERY table in the FROM list, so the plain
  // form share-locks the task and project rows this join only reads. This
  // fan-out runs under `runFenced`, which already holds the runtime row FOR
  // SHARE, so a task row taken here would put it in the runtime-then-task
  // order every signal transaction uses while it waits on writers that hold the
  // task row FOR NO KEY UPDATE (the MCP mutation fence holds one across each tool
  // body). Name the one row the admission decision depends on and the fan-out
  // waits on nobody.
  const rows =
    scope.kind === "account"
      ? await tx
          .select(baseSelection)
          .from(members)
          .where(and(eq(members.organizationId, accountId), inArray(members.id, membershipIds)))
          .for("share", { of: members })
      : scope.kind === "project"
        ? await tx
            .select(baseSelection)
            .from(projects)
            .innerJoin(
              members,
              and(
                eq(members.organizationId, projects.accountId),
                inArray(members.id, membershipIds),
              ),
            )
            .where(
              and(
                eq(projects.id, scope.projectId),
                projectAccessSql(projects.id),
                eq(projects.accountId, accountId),
              ),
            )
            .for("share", { of: members })
        : await tx
            .select(baseSelection)
            .from(tasks)
            .innerJoin(
              projects,
              and(
                eq(projects.id, tasks.projectId),
                eq(projects.id, scope.projectId),
                eq(projects.accountId, accountId),
                projectAccessSql(projects.id),
              ),
            )
            .innerJoin(
              members,
              and(
                eq(members.organizationId, projects.accountId),
                inArray(members.id, membershipIds),
              ),
            )
            .where(and(eq(tasks.id, scope.taskId), taskVisibleToUserSql(members.userId)))
            .for("share", { of: members });
  const authorized = new Set(rows.map(membershipIdentityKey));
  // A project or task of this account the member cannot use now (one being
  // deleted, say) skips the send. The socket carries every one of the user's
  // organizations, so only a gone membership or a reference outside this
  // account closes it.
  const unseen = candidates
    .filter((candidate) => !authorized.has(membershipIdentityKey(candidate.identity)))
    .map((candidate) => candidate.identity.membershipId);
  const memberOf = and(eq(members.organizationId, projects.accountId), inArray(members.id, unseen));
  const stillMembers =
    scope.kind === "account" || unseen.length === 0
      ? new Set<string>()
      : new Set(
          (scope.kind === "project"
            ? await tx
                .select(baseSelection)
                .from(projects)
                .innerJoin(members, memberOf)
                .where(and(eq(projects.id, scope.projectId), eq(projects.accountId, accountId)))
                .for("share", { of: members })
            : await tx
                .select(baseSelection)
                .from(tasks)
                .innerJoin(
                  projects,
                  and(
                    eq(projects.id, tasks.projectId),
                    eq(projects.id, scope.projectId),
                    eq(projects.accountId, accountId),
                  ),
                )
                .innerJoin(members, memberOf)
                .where(eq(tasks.id, scope.taskId))
                .for("share", { of: members })
          ).map(membershipIdentityKey),
        );
  return { authorized, stillMembers };
}

async function fanOutInTransaction(
  tx: AppDbOrTx,
  taskId: string,
  candidates: readonly UiTaskFanoutCandidate[],
  cache?: FanoutAuthorizationCache,
): Promise<void> {
  if (candidates.length === 0) return;
  const { authorized } = await cachedAuthorization(
    cache,
    taskAuthorizationKey(taskId, candidates),
    () => authorizeTaskCandidates(tx, taskId, candidates),
  );

  // `WebSocket.send` queues bytes synchronously. Keep the membership row's
  // share lock through that exact queueing boundary, but never await socket IO
  // while a database lock is held. Member removal takes the conflicting delete
  // lock, so either this send wins before removal or it sends nothing.
  for (const candidate of candidates) {
    if (authorized.has(identityKey(candidate.identity))) candidate.send();
    else candidate.reject();
  }
}

async function authorizeTaskCandidates(
  tx: AppDbOrTx,
  taskId: string,
  candidates: readonly UiTaskFanoutCandidate[],
): Promise<FanoutAuthorization> {
  const membershipIds = [
    ...new Set(candidates.map((candidate) => candidate.identity.membershipId)),
  ];
  // Membership row only — see `fanOutUserSignalInTransaction` for why the bare
  // locking clause (which locks the task and project rows too) deadlocks.
  const rows = await tx
    .select({
      membershipId: members.id,
      accountId: members.organizationId,
      userId: members.userId,
      projectId: projects.id,
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(
      members,
      and(eq(members.organizationId, projects.accountId), inArray(members.id, membershipIds)),
    )
    .where(
      and(
        eq(tasks.id, taskId),
        projectAccessSql(tasks.projectId),
        taskVisibleToUserSql(members.userId),
      ),
    )
    .for("share", { of: members });
  return { authorized: new Set(rows.map(identityKey)), stillMembers: new Set() };
}

/**
 * Work a publication group owes after its queued sends: `statement` (or null
 * for none) is asked for at flush time and runs as the flush transaction's
 * last statement; `settled` learns whether that transaction committed.
 */
export interface MembershipFanoutFinal {
  statement: () => ((tx: AppDbOrTx) => Promise<void>) | null;
  settled: (flushed: boolean) => void;
}

interface FanoutAdmissionRequest {
  key: string;
  kind: "ui-task" | "account" | "project" | "task";
  accountId: string | null;
  projectId: string | null;
  taskId: string | null;
  membershipIds: readonly string[];
}

/** One statement reads scope predicates while locking only the exact memberships. */
async function authorizeFanoutBatch(
  tx: AppDbOrTx,
  requests: readonly FanoutAdmissionRequest[],
): Promise<FanoutAuthorizationCache> {
  const cache: FanoutAuthorizationCache = new Map();
  const authorizations = new Map<string, FanoutAuthorization>();
  for (const { key } of requests)
    authorizations.set(key, { authorized: new Set(), stillMembers: new Set() });
  const uniqueRequests = [...new Map(requests.map((r) => [r.key, r])).values()];
  const rows = await tx.execute<{
    ordinal: number;
    kind: FanoutAdmissionRequest["kind"];
    membershipId: string;
    accountId: string;
    userId: string;
    projectId: string | null;
    allowed: boolean;
    // oxlint-disable-next-line unc/parent-first-task-locks -- FOR SHARE OF members locks no task rows; membership IDs define the lock order.
  }>(sql`SELECT request.ordinal, request.kind, ${members.id} AS "membershipId",
      ${members.organizationId} AS "accountId", ${members.userId} AS "userId", ${projects.id} AS "projectId",
      (request.kind = 'account' OR (${projectAccessSql(projects.id)}
        AND (request.kind NOT IN ('ui-task', 'task') OR ${taskVisibleToUserSql(members.userId)}))) AS allowed
    FROM ${members}
    INNER JOIN jsonb_to_recordset(${JSON.stringify(uniqueRequests.map(({ key: _key, ...request }, ordinal) => ({ ...request, ordinal })))}::jsonb)
      AS request(ordinal integer, kind text, "accountId" text, "projectId" text, "taskId" text, "membershipIds" jsonb)
      ON ${members.id} IN (SELECT jsonb_array_elements_text(request."membershipIds"))
    LEFT JOIN ${tasks} ON ${tasks.id} = request."taskId"
    LEFT JOIN ${projects} ON ${projects.id} = CASE WHEN request.kind IN ('ui-task', 'task')
      THEN ${tasks.projectId} ELSE request."projectId" END
    WHERE (request.kind = 'ui-task' AND ${members.organizationId} = ${projects.accountId})
      OR (request.kind <> 'ui-task' AND ${members.organizationId} = request."accountId"
        AND (request.kind = 'account' OR (${projects.accountId} = request."accountId"
          AND ${projects.id} = request."projectId")))
    ORDER BY ${members.id}, request.ordinal for share of ${members}`);
  for (const row of rows.rows) {
    const key = uniqueRequests[row.ordinal]?.key;
    const authorization = key === undefined ? undefined : authorizations.get(key);
    if (!authorization) throw new Error("unrequested membership admission");
    const memberKey = membershipIdentityKey(row);
    if (row.kind !== "ui-task") authorization.stillMembers.add(memberKey);
    if (row.allowed)
      authorization.authorized.add(
        row.kind === "ui-task" && row.projectId !== null
          ? identityKey({ ...row, projectId: row.projectId })
          : memberKey,
      );
  }
  for (const [key, authorization] of authorizations) cache.set(key, Promise.resolve(authorization));
  return cache;
}

interface MembershipFanoutBatch {
  db: AppDb;
  jobs: {
    admission: FanoutAdmissionRequest;
    run: (tx: AppDbOrTx, cache: FanoutAuthorizationCache) => Promise<void>;
  }[];
  finals: MembershipFanoutFinal[];
  closed: boolean;
}

const membershipFanoutBatches = new AsyncLocalStorage<MembershipFanoutBatch>();

/**
 * One committed publication group authorizes its task and user-signal fanouts
 * in one transaction at the group's end, in queue order. The transaction
 * resolves every scope and share-locks its membership rows in one statement,
 * in id order so batches never take them in conflicting orders. It then runs
 * each synchronous send against that transaction's exact admission decision. Queued finals run last in the same
 * transaction, so they commit only with every send before them. A nested scope
 * joins the open batch, so only the outermost scope flushes, keeping queue
 * order across nested groups. A fanout queued after the batch closed runs on
 * its own.
 */
export async function withMembershipFanoutBatch<T>(db: AppDb, run: () => Promise<T>): Promise<T> {
  const open = membershipFanoutBatches.getStore();
  if (open) return run();
  const batch: MembershipFanoutBatch = { db, jobs: [], finals: [], closed: false };
  try {
    return await membershipFanoutBatches.run(batch, run);
  } finally {
    batch.closed = true;
    const finals = batch.finals.splice(0);
    let flushed = false;
    try {
      await flushMembershipFanouts(batch, finals);
      flushed = true;
    } finally {
      for (const final of finals) final.settled(flushed);
    }
  }
}

/**
 * Queue `final` on the open batch, from any nested scope: it runs at the
 * outermost flush, after every queued send. Without an open batch it runs now
 * on `db`.
 */
export async function appendMembershipFanoutFinal(
  db: AppDb,
  final: MembershipFanoutFinal,
): Promise<void> {
  const batch = membershipFanoutBatches.getStore();
  if (batch && !batch.closed) {
    batch.finals.push(final);
    return;
  }
  let flushed = false;
  try {
    await final.statement()?.(db);
    flushed = true;
  } finally {
    final.settled(flushed);
  }
}

async function flushMembershipFanouts(
  batch: MembershipFanoutBatch,
  finals: readonly MembershipFanoutFinal[],
): Promise<void> {
  const jobs = batch.jobs.splice(0);
  const statements = finals.flatMap((final) => final.statement() ?? []);
  if (jobs.length === 0) {
    // A lone statement autocommits; several commit together.
    if (statements.length === 1) await statements[0]?.(batch.db);
    else if (statements.length > 1)
      await batch.db.transaction(async (tx) => {
        for (const statement of statements) await statement(tx);
      });
    return;
  }
  await batch.db.transaction(async (tx) => {
    const cache = await authorizeFanoutBatch(
      tx,
      jobs.map((job) => job.admission),
    );
    for (const job of jobs) await job.run(tx, cache);
    for (const statement of statements) await statement(tx);
  });
}

function deferMembershipFanout(
  admission: FanoutAdmissionRequest,
  run: (tx: AppDbOrTx, cache: FanoutAuthorizationCache) => Promise<void>,
): boolean {
  const batch = membershipFanoutBatches.getStore();
  if (!batch || batch.closed) return false;
  batch.jobs.push({ admission, run });
  return true;
}

export async function runAuthorizedUiTaskFanout(
  db: AppDb,
  taskId: string,
  candidates: readonly UiTaskFanoutCandidate[],
): Promise<void> {
  if (admissionOverrideForTests) {
    for (const candidate of candidates) {
      if (admissionOverrideForTests(candidate.identity)) candidate.send();
      else candidate.reject();
    }
    return;
  }
  if (candidates.length === 0) return;
  if (
    deferMembershipFanout(
      {
        key: taskAuthorizationKey(taskId, candidates),
        kind: "ui-task",
        accountId: null,
        projectId: null,
        taskId,
        membershipIds: candidates.map((candidate) => candidate.identity.membershipId),
      },
      (tx, cache) => fanOutInTransaction(tx, taskId, candidates, cache),
    )
  )
    return;
  await db.transaction((tx) => fanOutInTransaction(tx, taskId, candidates));
}

export async function runAuthorizedUiTaskFanoutInTransaction(
  tx: AppDbOrTx,
  taskId: string,
  candidates: readonly UiTaskFanoutCandidate[],
): Promise<void> {
  if (admissionOverrideForTests) {
    for (const candidate of candidates) {
      if (admissionOverrideForTests(candidate.identity)) candidate.send();
      else candidate.reject();
    }
    return;
  }
  await fanOutInTransaction(tx, taskId, candidates);
}

export async function runAuthorizedUserSignalFanout(
  db: AppDb,
  accountId: string,
  scope: UserSignalScope,
  candidates: readonly UserSignalFanoutCandidate[],
): Promise<void> {
  if (userSignalAdmissionOverrideForTests) {
    for (const candidate of candidates) {
      if (userSignalAdmissionOverrideForTests(candidate.identity, scope)) candidate.send();
      else candidate.reject();
    }
    return;
  }
  if (candidates.length === 0) return;
  // A runtime scope keeps its runtime-first lock order in a transaction of its own.
  if (
    scope.kind !== "runtime" &&
    deferMembershipFanout(
      {
        key: userAuthorizationKey(accountId, scope, candidates),
        kind: scope.kind,
        accountId,
        projectId: scope.kind === "account" ? null : scope.projectId,
        taskId: scope.kind === "task" ? scope.taskId : null,
        membershipIds: candidates.map((candidate) => candidate.identity.membershipId),
      },
      (tx, cache) => fanOutUserSignalInTransaction(tx, accountId, scope, candidates, cache),
    )
  )
    return;
  await db.transaction((tx) => fanOutUserSignalInTransaction(tx, accountId, scope, candidates));
}

export async function runAuthorizedUserSignalFanoutInTransaction(
  tx: AppDbOrTx,
  accountId: string,
  scope: UserSignalScope,
  candidates: readonly UserSignalFanoutCandidate[],
): Promise<void> {
  if (userSignalAdmissionOverrideForTests) {
    for (const candidate of candidates) {
      if (userSignalAdmissionOverrideForTests(candidate.identity, scope)) candidate.send();
      else candidate.reject();
    }
    return;
  }
  await fanOutUserSignalInTransaction(tx, accountId, scope, candidates);
}

function runtimeRecipientMemberships(
  tx: AppDbOrTx,
  accountId: string,
  candidates: readonly UserSignalFanoutCandidate[],
) {
  return tx
    .select({
      membershipId: members.id,
      accountId: members.organizationId,
      userId: members.userId,
    })
    .from(members)
    .where(
      and(
        eq(members.organizationId, accountId),
        inArray(
          members.id,
          candidates.map(({ identity }) => identity.membershipId),
        ),
      ),
    )
    .orderBy(asc(members.id))
    .for("share", { of: members });
}

/** Authorize the owning account's recipients under the runtime-first lock order. */
export async function runAuthorizedRuntimeUsageFanout(
  db: AppDb,
  runtimeId: string,
  candidates: readonly UserSignalFanoutCandidate[],
): Promise<string[]> {
  return db.transaction(async (tx) => {
    const [runtime] = await tx
      .select({ accountId: runtimes.accountId })
      .from(runtimes)
      .where(eq(runtimes.id, runtimeId))
      .for("share");
    if (!runtime) return [];
    const scoped = candidates.filter(({ identity }) => identity.accountId === runtime.accountId);
    if (scoped.length > 0) {
      const rows = await runtimeRecipientMemberships(tx, runtime.accountId, scoped);
      const authorized = new Set(rows.map(membershipIdentityKey));
      for (const candidate of scoped) {
        const allowed = userSignalAdmissionOverrideForTests
          ? userSignalAdmissionOverrideForTests(candidate.identity, { kind: "runtime", runtimeId })
          : authorized.has(membershipIdentityKey(candidate.identity));
        if (allowed) candidate.send();
        else candidate.reject();
      }
    }
    return [runtime.accountId];
  });
}
