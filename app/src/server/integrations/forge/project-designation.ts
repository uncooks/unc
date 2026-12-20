import { and, eq, sql } from "drizzle-orm";
import type { Tx } from "@/server/task-state/tx";
import type { NormalizedOccurrence } from "../routing/registry";
import { projects } from "@/server/db/schema";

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
