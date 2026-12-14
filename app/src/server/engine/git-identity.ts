import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, isNull, ne, sql, type SQLWrapper } from "drizzle-orm";
import { ulid } from "ulid";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import { accounts, members, projectMembers, projects, users } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { Tx } from "@/server/task-state/tx";

type GitIdentityUser = Pick<typeof users.$inferSelect, "id" | "email" | "gitEmail">;

/** Prefer an explicit project or global email over the login address. */
export function effectiveGitEmail(
  gitEmail: string | null,
  email: string,
  projectGitEmail?: string | null,
): string {
  const override = projectGitEmail?.trim();
  if (override) return override.toLowerCase();
  const globalEmail = gitEmail?.trim();
  if (globalEmail) return globalEmail.toLowerCase();
  return email.trim().toLowerCase();
}

interface ProjectGitOverride {
  projectId: string;
  gitEmail: string | null;
}

/** Project-email projection for a query that already reads the commit author. */
export function projectGitEmailSql(projectId: SQLWrapper, userId: SQLWrapper) {
  return sql<string | null>`(
    SELECT ${projectMembers.gitEmail} FROM ${projectMembers}
    WHERE ${projectMembers.projectId} = ${projectId} AND ${projectMembers.userId} = ${userId}
  )`;
}

/** Resolve the identity used to author commits in the execution project. */
export async function resolveCommitEmail(
  db: AppDbOrTx,
  {
    user,
    projectId,
    preloadedOverride,
  }: { user: GitIdentityUser; projectId: string; preloadedOverride?: ProjectGitOverride },
): Promise<string> {
  if (preloadedOverride?.projectId === projectId) {
    return effectiveGitEmail(user.gitEmail, user.email, preloadedOverride.gitEmail);
  }
  const [override] = await db
    .select({ gitEmail: projectMembers.gitEmail })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, user.id)));
  return effectiveGitEmail(user.gitEmail, user.email, override?.gitEmail);
}

/** Serialize the two git-email write paths, irrespective of the session's active account. */
export async function lockAccountsForGitEmail(
  tx: Tx,
  accountIds: readonly string[],
): Promise<void> {
  for (const accountId of [...new Set(accountIds)].sort()) {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`git-email:${accountId}`}, 0))`,
    );
  }
}

export async function listProjectGitEmails(db: AppDbOrTx, userId: string) {
  return db
    .select({
      accountId: accounts.id,
      accountSlug: accounts.slug,
      projectId: projects.id,
      projectSlug: projects.slug,
      gitEmail: projectMembers.gitEmail,
    })
    .from(members)
    .innerJoin(accounts, eq(accounts.id, members.organizationId))
    .innerJoin(projects, eq(projects.accountId, accounts.id))
    .leftJoin(
      projectMembers,
      and(eq(projectMembers.projectId, projects.id), eq(projectMembers.userId, members.userId)),
    )
    .where(and(eq(members.userId, userId), projectAccessSql(projects.id)))
    .orderBy(
      asc(members.position),
      asc(members.createdAt),
      asc(members.id),
      asc(projects.position),
      asc(projects.createdAt),
      asc(projects.id),
    );
}

/** The viewer's commit inputs on accessible projects in one account. */
export async function listAccountProjectGitIdentities(
  db: AppDbOrTx,
  { accountId, userId }: { accountId: string; userId: string },
) {
  return db
    .select({
      projectId: projects.id,
      projectSlug: projects.slug,
      tokenEmail: projects.gitTokenEmail,
      email: users.email,
      gitEmail: users.gitEmail,
      override: projectMembers.gitEmail,
    })
    .from(members)
    .innerJoin(users, eq(users.id, members.userId))
    .innerJoin(projects, eq(projects.accountId, members.organizationId))
    .leftJoin(
      projectMembers,
      and(eq(projectMembers.projectId, projects.id), eq(projectMembers.userId, members.userId)),
    )
    .where(
      and(
        eq(members.userId, userId),
        eq(members.organizationId, accountId),
        projectAccessSql(projects.id),
      ),
    );
}

/** Reads peer identities for project ids whose access the caller has checked. */
export async function listProjectGitEmailPeers(
  db: AppDbOrTx,
  { projectIds, userId }: { projectIds: string[]; userId: string },
) {
  if (projectIds.length === 0) return [];
  return db
    .select({
      projectId: projects.id,
      projectSlug: projects.slug,
      userId: users.id,
      name: users.name,
      gitEmail: users.gitEmail,
      email: users.email,
      override: projectMembers.gitEmail,
    })
    .from(projects)
    .innerJoin(members, eq(members.organizationId, projects.accountId))
    .innerJoin(users, eq(users.id, members.userId))
    .leftJoin(
      projectMembers,
      and(eq(projectMembers.projectId, projects.id), eq(projectMembers.userId, users.id)),
    )
    .where(
      and(inArray(projects.id, projectIds), ne(users.id, userId), projectAccessSql(projects.id)),
    );
}

async function findGitEmailCollision(
  db: AppDbOrTx,
  { projectIds, userId, email }: { projectIds: string[]; userId: string; email: string },
) {
  const peers = await listProjectGitEmailPeers(db, { projectIds, userId });
  return peers.find(
    (peer) => effectiveGitEmail(peer.gitEmail, peer.email, peer.override) === email,
  );
}

export function findProjectGitEmailCollision(
  tx: Tx,
  { projectId, userId, email }: { projectId: string; userId: string; email: string },
) {
  return findGitEmailCollision(tx, { projectIds: [projectId], userId, email });
}

export async function findGlobalGitEmailCollision(
  tx: Tx,
  {
    accountIds,
    user,
    gitEmail,
  }: {
    accountIds: readonly string[];
    user: GitIdentityUser;
    gitEmail: string | null;
  },
) {
  const email = effectiveGitEmail(gitEmail, user.email);
  if (accountIds.length === 0 || email === effectiveGitEmail(user.gitEmail, user.email)) {
    return undefined;
  }

  const lockedAccounts = new Set(accountIds);
  const accessibleProjects = await listProjectGitEmails(tx, user.id);
  const projectIds = accessibleProjects
    .filter((project) => lockedAccounts.has(project.accountId) && !project.gitEmail?.trim())
    .map((project) => project.projectId);
  return findGitEmailCollision(tx, { projectIds, userId: user.id, email });
}

/** Update only the override. The caller must verify project access and hold the account lock. */
export async function setProjectGitEmail(
  tx: Tx,
  {
    accountId,
    projectId,
    userId,
    gitEmail,
  }: {
    accountId: string;
    projectId: string;
    userId: string;
    gitEmail: string | null;
  },
): Promise<boolean> {
  const rowKey = and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, userId));
  const [current] = await tx
    .select({ gitEmail: projectMembers.gitEmail })
    .from(projectMembers)
    .where(rowKey)
    .for("update");
  const currentOverride = current?.gitEmail ?? null;
  if (currentOverride === gitEmail) return false;

  const [user] = await tx
    .select({ email: users.email, gitEmail: users.gitEmail })
    .from(users)
    .where(eq(users.id, userId));
  if (!user) throw new TRPCError({ code: "NOT_FOUND", message: "User not found" });

  const nextEmail = effectiveGitEmail(user.gitEmail, user.email, gitEmail);
  if (nextEmail !== effectiveGitEmail(user.gitEmail, user.email, currentOverride)) {
    const collision = await findProjectGitEmailCollision(tx, {
      projectId,
      userId,
      email: nextEmail,
    });
    if (collision) {
      throw new TRPCError({
        code: "CONFLICT",
        message: `That git email is already used by another member on project ${collision.projectSlug}.`,
      });
    }
  }

  const updatedAt = new Date();
  if (gitEmail !== null) {
    await tx
      .insert(projectMembers)
      .values({ id: ulid(), accountId, projectId, userId, gitEmail, inDirectory: false })
      .onConflictDoUpdate({
        target: [projectMembers.projectId, projectMembers.userId],
        set: { gitEmail, updatedAt },
      });
  } else {
    await tx.update(projectMembers).set({ gitEmail: null, updatedAt }).where(rowKey);
    await tx
      .delete(projectMembers)
      .where(and(rowKey, isNull(projectMembers.gitEmail), eq(projectMembers.inDirectory, false)));
  }
  return true;
}
