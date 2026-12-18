import { mountedMetadataMode } from "@/server/git/project-repository-metadata";
import { AsyncLocalStorage } from "node:async_hooks";
import { runtimeActorEligibleSql } from "@/server/runtime/ownership";
import { isTaskVisibleToUser } from "@/lib/manager-task";
import { taskVisibleToUserSql } from "@/server/db/task-visibility";
import type { Tx } from "@/server/task-state/tx";
import { lockNormalTaskCreation, projectAccessSql } from "@/server/db/normal-work-authority";
import { connectionReadySql } from "@/server/git/connection";
import { and, eq, getColumns, inArray, isNotNull, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { accounts, members, projects, runtimes, tasks } from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

export async function assertMemberOfAccount(
  db: AppDbOrTx,
  userId: string,
  accountId: string,
): Promise<{ role: string }> {
  const rows = await db
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.userId, userId), eq(members.organizationId, accountId)))
    .limit(1);
  const row = rows[0];
  if (!row) {
    throw new TRPCError({ code: "FORBIDDEN", message: "Not a member of this account" });
  }
  return { role: row.role };
}

export async function assertAdminOfAccount(
  db: AppDb,
  userId: string,
  accountId: string,
): Promise<void> {
  const { role } = await assertMemberOfAccount(db, userId, accountId);
  if (role !== "admin" && role !== "owner") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: `Admin role required in organization ${accountId}; you are ${role}`,
    });
  }
}

export async function assertOwnerOfAccount(
  db: AppDb,
  userId: string,
  accountId: string,
): Promise<void> {
  const { role } = await assertMemberOfAccount(db, userId, accountId);
  if (role !== "owner") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: `Owner role required in organization ${accountId}; you are ${role}`,
    });
  }
}

export async function getProjectForAccount(db: AppDbOrTx, projectId: string, accountId: string) {
  const rows = await db
    .select()
    .from(projects)
    .where(
      and(
        eq(projects.id, projectId),
        eq(projects.accountId, accountId),
        projectAccessSql(projects.id),
      ),
    )
    .limit(1);
  const project = rows[0];
  if (!project) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
  }
  return project;
}
/** Deletion continuation retains membership authority without reopening normal project access. */
export async function getProjectForAccountDeletion(
  db: AppDb,
  userId: string,
  projectId: string,
  accountId: string,
) {
  await assertMemberOfAccount(db, userId, accountId);
  const [project] = await db
    .select()
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.accountId, accountId)))
    .limit(1);
  if (!project) throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
  return project;
}

/**
 * Load a project and verify the user is a member of its account, regardless of
 * which org is currently "active" on the session. Returns NOT_FOUND for both
 * missing projects and non-membership so the two cases are indistinguishable
 * to callers.
 *
 * Use this for any procedure that already has a `projectId` in its input —
 * gating those on `session.activeOrganizationId` causes 404s when the user
 * has multiple orgs and is viewing one that isn't the active one.
 */
export async function getProjectForUser(db: AppDbOrTx, userId: string, projectId: string) {
  return (await getProjectMembershipForUser(db, userId, projectId)).project;
}

/** Task deliverable decisions also need the current repository readiness. */
export async function getProjectForDeliverable(db: AppDbOrTx, userId: string, projectId: string) {
  const { accountId } = await getProjectForUser(db, userId, projectId);
  const [project] = await db
    .select({ ...getColumns(projects), connectionReady: connectionReadySql() })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.accountId, accountId)))
    .limit(1);
  if (!project) throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
  return project;
}

/** Capture the exact membership witness in the project access read. */
export async function getProjectMembershipForUser(
  db: AppDbOrTx,
  userId: string,
  projectId: string,
) {
  const batch = queryBatch.getStore();
  return cachedProjectAccess(batch?.db === db ? batch.lookups : undefined, userId, projectId, () =>
    readProjectMembership(db, userId, projectId),
  );
}

function cachedProjectAccess<T>(
  cache: Map<string, Promise<T>> | undefined,
  userId: string,
  projectId: string,
  load: () => Promise<T>,
) {
  if (!cache) return load();
  const key = JSON.stringify([userId, projectId]);
  let pending = cache.get(key);
  if (!pending) {
    pending = load().catch((error: Error) => {
      if (!(error instanceof TRPCError && error.code === "NOT_FOUND")) cache.delete(key);
      throw error;
    });
    cache.set(key, pending);
  }
  return pending;
}

type MembershipLookup = ReturnType<typeof readProjectMembership>;
export function createProjectAccessBatch(db: AppDb) {
  return {
    db,
    lookups: new Map<string, MembershipLookup>(),
    metadata: new Map<string, ReturnType<typeof readMetadataProject>>(),
  };
}
export const queryBatch = new AsyncLocalStorage<ReturnType<typeof createProjectAccessBatch>>();

/** Metadata readers need membership and liveness, not repository setup or credentials. */
export async function getMetadataProject(db: AppDbOrTx, userId: string, projectId: string) {
  if (mountedMetadataMode === "pre-cutover") return getProjectForUser(db, userId, projectId);
  const batch = queryBatch.getStore();
  return cachedProjectAccess(batch?.db === db ? batch.metadata : undefined, userId, projectId, () =>
    readMetadataProject(db, userId, projectId),
  );
}

async function readMetadataProject(db: AppDbOrTx, userId: string, projectId: string) {
  const [project] = await db
    .select({ id: projects.id, accountId: projects.accountId })
    .from(projects)
    .innerJoin(
      members,
      and(eq(members.organizationId, projects.accountId), eq(members.userId, userId)),
    )
    .where(and(eq(projects.id, projectId), projectAccessSql(projects.id)))
    .limit(1);
  if (!project) throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
  return project;
}

/** An HTTP batch authorizes at first lookup. Other callers authorize in their data snapshot. */
export async function withProjectReadSnapshot<T>(
  db: AppDb,
  userId: string,
  projectId: string,
  read: (tx: Tx) => Promise<T>,
): Promise<T> {
  const batch = queryBatch.getStore()?.db === db;
  if (batch) await getMetadataProject(db, userId, projectId);
  return db.transaction(
    async (tx) => {
      if (!batch) await getMetadataProject(tx, userId, projectId);
      return read(tx);
    },
    { isolationLevel: "repeatable read" },
  );
}

async function readProjectMembership(db: AppDbOrTx, userId: string, projectId: string) {
  const [row] = await db
    .select({ project: projects, membershipId: members.id })
    .from(projects)
    .innerJoin(
      members,
      and(eq(members.organizationId, projects.accountId), eq(members.userId, userId)),
    )
    .where(and(eq(projects.id, projectId), projectAccessSql(projects.id)))
    .limit(1);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
  return row;
}

/**
 * Load a task and verify the user is a member of its project's account.
 * Mirrors `getProjectForUser` for task-id-only contexts (e.g. UI WebSocket).
 */
export async function getTaskForUser(
  db: AppDbOrTx,
  userId: string,
  taskId: string,
): Promise<{ task: typeof tasks.$inferSelect; accountId: string; membershipId: string }> {
  const rows = await db
    .select({
      task: tasks,
      accountId: projects.accountId,
      membershipId: members.id,
      memberUserId: members.userId,
    })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .leftJoin(
      members,
      and(eq(members.organizationId, projects.accountId), eq(members.userId, userId)),
    )
    .where(
      and(eq(tasks.id, taskId), projectAccessSql(tasks.projectId), taskVisibleToUserSql(userId)),
    )
    .limit(1);
  const row = rows[0];
  if (row?.memberUserId == null || row.membershipId == null) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
  }
  return { task: row.task, accountId: row.accountId, membershipId: row.membershipId };
}

/** The subset of `taskIds` that `getTaskForUser` would return for this user, without throwing. */
export async function filterTasksForUser(
  db: AppDbOrTx,
  userId: string,
  taskIds: readonly string[],
): Promise<string[]> {
  if (taskIds.length === 0) return [];
  const rows = await db
    .select({ id: tasks.id })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .innerJoin(
      members,
      and(eq(members.organizationId, projects.accountId), eq(members.userId, userId)),
    )
    .where(
      and(
        inArray(tasks.id, [...taskIds]),
        isNotNull(members.id),
        projectAccessSql(tasks.projectId),
        taskVisibleToUserSql(userId),
      ),
    );
  return rows.map(({ id }) => id);
}

export async function assertAccountExists(db: AppDb, accountId: string): Promise<void> {
  const rows = await db
    .select({ id: accounts.id })
    .from(accounts)
    .where(eq(accounts.id, accountId))
    .limit(1);
  if (!rows[0]) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Account not found" });
  }
}

export async function isRuntimeActorEligible(
  db: AppDbOrTx,
  runtimeId: string,
  accountId: string,
  userId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ id: runtimes.id })
    .from(runtimes)
    .where(
      and(
        eq(runtimes.id, runtimeId),
        runtimeActorEligibleSql("runtimes", sql`${accountId}`, sql`${userId}`),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** Advisory actor eligibility; writes must repeat admission under their own locks. */
export async function assertRuntimeEligible(
  db: AppDbOrTx,
  rt: { id: string },
  accountId: string,
  userId: string,
): Promise<void> {
  assertRuntimeActorEligible(await isRuntimeActorEligible(db, rt.id, accountId, userId));
}

export function assertRuntimeActorEligible(eligible: boolean): void {
  if (!eligible)
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Runtime is not available to this user in this organization",
    });
}

/** Refuse an incompatible resolved assignment before starting runtime or provider work. */
export function assertRuntimeActorAssignment(
  runtime: Pick<typeof runtimes.$inferSelect, "accountId" | "assigneeUserId">,
  accountId: string,
  userId: string,
): void {
  assertRuntimeActorEligible(
    runtime.accountId === accountId &&
      (runtime.assigneeUserId === null || runtime.assigneeUserId === userId),
  );
}

/** Explicit requests report existence and eligibility before checking connection state. */
export async function assertExplicitRuntimeEligible(
  db: AppDbOrTx,
  runtimeId: string,
  accountId: string,
  userId: string,
): Promise<void> {
  const [row] = await db
    .select({
      eligible: runtimeActorEligibleSql("runtimes", sql`${accountId}`, sql`${userId}`),
    })
    .from(runtimes)
    .where(eq(runtimes.id, runtimeId))
    .limit(1);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Runtime not found" });
  assertRuntimeActorEligible(row.eligible);
}

/** Ordinary roots hold shared deletion authority through their own read/write transaction. */
export async function withProjectForUser<T>(
  db: AppDb,
  userId: string,
  projectId: string,
  run: (tx: Tx) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await getProjectForUser(tx, userId, projectId);
    await lockNormalTaskCreation(tx, projectId);
    return run(tx);
  });
}

export type TaskIngress = Pick<
  typeof tasks.$inferSelect,
  "id" | "kind" | "workflowId" | "createdBy"
>;

/** Task-router privacy fence; project membership is authorized by the procedure. */
export async function readTaskIngress(db: AppDb, userId: string, taskId: string) {
  const [task] = await db
    .select({
      id: tasks.id,
      kind: tasks.kind,
      workflowId: tasks.workflowId,
      createdBy: tasks.createdBy,
    })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .limit(1);
  if (task && !isTaskVisibleToUser(task, userId))
    throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
  return task ?? null;
}
