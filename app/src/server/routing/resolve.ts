import { projectAccessSql } from "@/server/db/normal-work-authority";
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { accounts, documents, members, projects, tasks } from "@/server/db/schema";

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

/** Re-export the canonical document segment parser for route pages. */
export { parseDocumentWireSegment } from "@/lib/entity-urls";
