import { and, desc, eq, sql } from "drizzle-orm";
import { ciCheckKey, failingCiCheckNames } from "@/lib/ci-status";
import type { ArtifactRefData } from "@/server/db/json-types";
import { events } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";

/**
 * Display names of a PR artifact's failing checks for the CI reminders, read
 * from its current refData rather than from the chat's settle events, which a
 * GitHub head only gets once its whole inventory settles. A gate without a
 * `ciRun` job is named from the newest failing `WebhookCheckCompleted` of the
 * same head (a payload without a head counts), else by its key.
 */
export async function failingCheckNames(
  tx: Tx,
  taskId: string,
  refData: ArtifactRefData,
): Promise<string[]> {
  const headSha = typeof refData.headSha === "string" ? refData.headSha : null;
  const recent = await tx
    .select({ payload: events.payload })
    .from(events)
    .where(
      and(
        eq(events.taskId, taskId),
        eq(events.eventType, "WebhookCheckCompleted"),
        sql`jsonb_array_length(coalesce(${events.payload}->'failed', '[]'::jsonb)) > 0`,
      ),
    )
    .orderBy(desc(events.createdAt), desc(events.id))
    .limit(50);
  const names = new Map<string, string>();
  for (const row of recent) {
    const payload = row.payload;
    if (payload.type !== "WebhookCheckCompleted") continue;
    if (headSha !== null && payload.headSha !== undefined && payload.headSha !== headSha) continue;
    for (const name of payload.failed) {
      const key = ciCheckKey(name);
      if (!names.has(key)) names.set(key, name);
    }
  }
  return failingCiCheckNames(refData, names);
}
