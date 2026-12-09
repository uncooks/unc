import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { documentChangelog } from "@/server/db/schema";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

/**
 * The one rule deciding whether a task wrote an exact revision, shared by the
 * revision diff read and its comment submit (and matching the rows the task
 * sidebar lists as the task's changes). The change history credits the task:
 * agent and proposal writes carry the acting task, and a human save of a
 * task-owned document carries the owning task. A `create` is revision 1 with
 * no base; an `update` or `patch` is diffed from the revision right before it.
 *
 * Returns why the pair is refused, or null when the task wrote it.
 */
export async function taskRevisionWriteRefusal(
  tx: Tx,
  input: {
    taskId: string;
    documentProjectId: string;
    documentId: string;
    toRevision: number;
    fromRevision: number | null;
    toRef: string;
  },
): Promise<string | null> {
  const [history] = await tx
    .select({ action: documentChangelog.action })
    .from(documentChangelog)
    .where(
      and(
        eq(documentChangelog.projectId, input.documentProjectId),
        eq(documentChangelog.documentIdSnapshot, input.documentId),
        eq(documentChangelog.documentVersion, input.toRevision),
        eq(documentChangelog.taskId, input.taskId),
      ),
    )
    .limit(1);
  if (!history) return `Task ${input.taskId} did not write ${input.toRef}`;
  if (history.action === "create") {
    return input.fromRevision === null && input.toRevision === 1
      ? null
      : `${input.toRef} created the document; it has no earlier revision to diff from`;
  }
  if (history.action === "update" || history.action === "patch") {
    return input.fromRevision === input.toRevision - 1
      ? null
      : `${input.toRef} must be diffed from revision ${String(input.toRevision - 1)} (got ${input.fromRevision === null ? "none" : String(input.fromRevision)})`;
  }
  return `${input.toRef} was written by a ${history.action}, not a create, update or patch`;
}
