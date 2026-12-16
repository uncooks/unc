import { and, eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import type { NormalizedOccurrence } from "../routing/registry";
import { projects } from "@/server/db/schema";
import { freezeForgeConnection } from "./authority";
import { parseForgeConnectionKey, type ForgeProvider, type ForgeRepository } from "./contracts";

/** Outside ingest; admission rechecks valid designations under the source fence.
 * Preserve invalid designations so existing-owner claims precede the visible refusal.
 */
export async function resolveForgeProjectDesignation(
  db: AppDb,
  input: {
    accountId: string;
    provider: ForgeProvider;
    connectionKey: string;
    repository: ForgeRepository;
    projectSlug: string;
  },
): Promise<{ explicitProject: NonNullable<NormalizedOccurrence["explicitProject"]> }> {
  const config = parseForgeConnectionKey(input.provider, input.connectionKey);
  if (!config) return { explicitProject: { status: "invalid", slug: input.projectSlug } };
  const rows = await db
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.accountId, input.accountId),
        sql`lower(${projects.slug}) = lower(${input.projectSlug})`,
      ),
    );
  if (rows.length > 1) return { explicitProject: { status: "ambiguous", slug: input.projectSlug } };
  const project = rows.length === 1 ? rows[0] : null;
  return project && (await freezeForgeConnection(db, { ...input, projectId: project.id, config }))
    ? { explicitProject: { status: "valid", projectId: project.id } }
    : { explicitProject: { status: "invalid", slug: input.projectSlug } };
}

/** Designations are never a request to discover another credential or repository. */
export async function resolveRemoteForgeProjectDesignation(
  tx: Tx,
  input: { accountId: string; projectSlug: string; eligibleProjectIds: ReadonlySet<string> },
): Promise<NonNullable<NormalizedOccurrence["explicitProject"]>> {
  const rows = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.accountId, input.accountId),
        sql`lower(${projects.slug}) = lower(${input.projectSlug})`,
      ),
    )
    .limit(2);
  if (rows.length > 1) return { status: "ambiguous", slug: input.projectSlug };
  const [project] = rows;
  return project && input.eligibleProjectIds.has(project.id)
    ? { status: "valid", projectId: project.id }
    : { status: "invalid", slug: input.projectSlug };
}
