import { and, eq } from "drizzle-orm";
import { documentPath, projectPath, taskPath } from "@/lib/entity-urls";
import { externalUrlFor, type EntityTarget } from "@/lib/tenant-host";
import type { AppDb } from "@/server/db/client";
import { accounts, documents, projects, tasks } from "@/server/db/schema";
import { resolveUsableExternalPublicOrigin } from "@/server/lib/external-origin";
import { getUrlPolicy } from "./url-policy";

type RoutingDb = Pick<AppDb, "select">;

/**
 * Server-side path builders for the human-readable URL scheme. Callers that only
 * hold internal ULIDs (engine notifications, PR bodies, MCP tool output, OAuth
 * callbacks) use these to resolve `accountSlug`/`projectSlug`/`number` and build
 * the same paths as the client-side {@link import("@/lib/entity-urls")} helpers.
 *
 * Paths are root-relative and canonical. Targets also carry the account slug
 * so a caller can render the right URL for its destination origin.
 */

/** `/<accountSlug>/<projectSlug>` for a project id, or null if unknown. */
export async function buildProjectTarget(
  db: RoutingDb,
  projectId: string,
): Promise<EntityTarget | null> {
  const [row] = await db
    .select({ accountSlug: accounts.slug, projectSlug: projects.slug })
    .from(projects)
    .innerJoin(accounts, eq(accounts.id, projects.accountId))
    .where(eq(projects.id, projectId))
    .limit(1);
  if (!row) return null;
  return {
    accountSlug: row.accountSlug,
    canonicalPath: projectPath(row.accountSlug, row.projectSlug),
  };
}

/** `/<accountSlug>/<projectSlug>/<number>` for a task id, or null if unknown. */
export async function buildTaskTarget(db: RoutingDb, taskId: string): Promise<EntityTarget | null> {
  const [row] = await db
    .select({
      accountSlug: accounts.slug,
      projectSlug: projects.slug,
      number: tasks.number,
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(accounts, eq(accounts.id, projects.accountId))
    .where(eq(tasks.id, taskId))
    .limit(1);
  if (!row) return null;
  return {
    accountSlug: row.accountSlug,
    canonicalPath: taskPath(row.accountSlug, row.projectSlug, row.number),
  };
}

export async function buildProjectPath(db: RoutingDb, projectId: string): Promise<string | null> {
  return (await buildProjectTarget(db, projectId))?.canonicalPath ?? null;
}

export async function buildTaskPath(db: RoutingDb, taskId: string): Promise<string | null> {
  return (await buildTaskTarget(db, taskId))?.canonicalPath ?? null;
}

/** Canonical document path for an internal document id, or null if unknown. */
export async function buildDocumentPath(db: RoutingDb, documentId: string): Promise<string | null> {
  const [row] = await db
    .select({ accountSlug: accounts.slug, projectSlug: projects.slug, seq: documents.seq })
    .from(documents)
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .innerJoin(accounts, eq(accounts.id, projects.accountId))
    .where(and(eq(documents.id, documentId), eq(documents.state, "live")))
    .limit(1);
  return row ? documentPath(row.accountSlug, row.projectSlug, row.seq) : null;
}

/** Prefix a root-relative path with an origin (trailing slash trimmed). */
export function withOrigin(origin: string, path: string): string {
  return `${origin.replace(/\/$/, "")}${path}`;
}

/**
 * Absolute task URL for external receivers, or `null` when no
 * externally usable public origin is configured. Never returns a relative or
 * app-root fallback.
 */
export function externalTaskUrl(
  accountSlug: string,
  projectSlug: string,
  taskNumber: number,
): string | null {
  const origin = resolveUsableExternalPublicOrigin();
  if (!origin) return null;
  return externalUrlFor(
    { accountSlug, canonicalPath: taskPath(accountSlug, projectSlug, taskNumber) },
    getUrlPolicy(),
    origin,
  );
}
