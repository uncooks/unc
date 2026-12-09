import { isLoopCreationScope } from "@/server/db/loop-history";
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import { tasks, projectLoopRevisions } from "@/server/db/schema";

/** Canonical routing stores the admitted human or machine member in createdBy.
 * The immutable revision validates provenance; its Run-as identifies only machine admission.
 */
export async function resolveHandoffAdmission(
  db: AppDb | Tx,
  source: typeof tasks.$inferSelect,
): Promise<string | null> {
  // A historical creator without a canonical creation receipt is not admission provenance.
  if (
    !source.creationCommandId ||
    !source.creationRequestHash ||
    !source.creationCommandScope ||
    !source.creationCommandScopeId
  )
    return null;
  if (source.loopRevisionId) {
    const [revision] = await db
      .select({ loopId: projectLoopRevisions.loopId })
      .from(projectLoopRevisions)
      .where(
        and(
          eq(projectLoopRevisions.id, source.loopRevisionId),
          eq(projectLoopRevisions.projectId, source.projectId),
        ),
      );
    if (
      !revision ||
      (source.creationCommandScope === "provider" &&
        !isLoopCreationScope(source.creationCommandScopeId, revision.loopId))
    )
      return null;
  }
  return source.createdBy;
}
