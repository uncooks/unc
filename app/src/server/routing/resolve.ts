import { projectAccessSql } from "@/server/db/normal-work-authority";
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { accounts, documents, members, projects, tasks } from "@/server/db/schema";

/**
 * Slug/number → internal row resolvers for the human-readable URL scheme. Each
 * enforces that `userId` is a member of the owning account and returns `null`
 * (never throws) when the slug/number is unknown or the caller lacks access, so
 * route pages can uniformly `notFound()`.
 */

export interface ResolvedAccount {
  id: string;
  slug: string;
}

/** Resolve `/<accountSlug>` → account, membership-checked. */
export async function resolveAccountRoute(
  db: AppDb,
  userId: string,
  accountSlug: string,
): Promise<ResolvedAccount | null> {
  const [row] = await db
    .select({ id: accounts.id, slug: accounts.slug, memberUserId: members.userId })
    .from(accounts)
    .leftJoin(members, and(eq(members.organizationId, accounts.id), eq(members.userId, userId)))
    .where(eq(accounts.slug, accountSlug))
    .limit(1);
  if (row?.memberUserId == null) return null;
  return { id: row.id, slug: row.slug };
}

/** Resolve `/<accountSlug>/<projectSlug>` → project row, membership-checked. */
export async function resolveProjectRoute(
  db: AppDb,
  userId: string,
  accountSlug: string,
  projectSlug: string,
): Promise<typeof projects.$inferSelect | null> {
  const [row] = await db
    .select({ project: projects, memberUserId: members.userId })
    .from(projects)
    .innerJoin(accounts, eq(accounts.id, projects.accountId))
    .leftJoin(
      members,
      and(eq(members.organizationId, projects.accountId), eq(members.userId, userId)),
    )
    .where(
      and(
        eq(accounts.slug, accountSlug),
        eq(projects.slug, projectSlug),
        projectAccessSql(projects.id),
      ),
    )
    .limit(1);
  if (row?.memberUserId == null) return null;
  return row.project;
}

/**
 * Resolve a project-scoped task `number` → task row. No membership check here —
 * callers resolve (and thereby authorize) the project first, then pass its id.
 */
export async function resolveTaskRoute(
  db: AppDb,
  projectId: string,
  taskNumber: number,
): Promise<typeof tasks.$inferSelect | null> {
  const [row] = await db
    .select()
    .from(tasks)
    .where(and(eq(tasks.projectId, projectId), eq(tasks.number, taskNumber)))
    .limit(1);
  return row ?? null;
}

/** Resolve a project-scoped document sequence after the project was authorized. */
export async function resolveDocumentRoute(
  db: AppDb,
  projectId: string,
  documentSeq: number,
): Promise<typeof documents.$inferSelect | null> {
  const [row] = await db
    .select()
    .from(documents)
    .where(
      and(
        eq(documents.projectId, projectId),
        eq(documents.seq, documentSeq),
        eq(documents.state, "live"),
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * The two segment parsers live in `lib/entity-urls.ts`, beside the builders
 * they invert, so the route pages, `wire-names.ts` and the Slack unfurl
 * resolver share one length rule. They are re-exported here for the route
 * pages.
 */
export { parseDocumentWireSegment, parseTaskNumber } from "@/lib/entity-urls";
