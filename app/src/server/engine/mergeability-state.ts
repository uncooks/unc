import { eq } from "drizzle-orm";
import { projects, tasks } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { JsonValue } from "@/lib/json-value";
import { z } from "zod";
import { ulid } from "ulid";
import type { ArtifactRefData } from "@/server/db/json-types";

const episodeSchema = z.object({
  generation: z.string(),
  headSha: z.string().nullable(),
  targetBranch: z.string().nullable(),
  checkingObserved: z.boolean(),
  observation: z.string(),
  probeId: z.string().optional(),
  /** Database time the latest Git probe was queued; a push to the target branch removes it. */
  probedAt: z.iso.datetime().optional(),
  verifiedConflict: z.boolean().optional(),
});
export type MergeabilityEpisode = z.infer<typeof episodeSchema>;
export function mergeabilityEpisode(data: ArtifactRefData): MergeabilityEpisode | null {
  const result = episodeSchema.safeParse(data.mergeabilityEpisode);
  return result.success ? result.data : null;
}
/** A forge that keeps repeating its answer asks Git again only this often. */
export const MERGEABILITY_PROBE_INTERVAL_MS = 15 * 60_000;
export function recentlyProbed(episode: MergeabilityEpisode, now: Date): boolean {
  return (
    episode.probedAt !== undefined &&
    now.getTime() - Date.parse(episode.probedAt) < MERGEABILITY_PROBE_INTERVAL_MS
  );
}
/** A target push can change the verdict, so the next read may probe again. */
export function withoutProbeLimit(data: ArtifactRefData): ArtifactRefData | null {
  const episode = mergeabilityEpisode(data);
  if (!episode?.probedAt) return null;
  const next = { ...episode };
  delete next.probedAt;
  return { ...data, mergeabilityEpisode: next };
}
export function sameHead(a: JsonValue | undefined, b: JsonValue | undefined): boolean {
  return typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
}
export function newMergeabilityEpisode(
  data: ArtifactRefData,
  targetBranch?: string,
): ArtifactRefData {
  const next = { ...data };
  delete next.merge_conflict_err;
  return {
    ...next,
    merge_conflict: "checking",
    mergeabilityEpisode: {
      generation: ulid(),
      headSha: typeof data.headSha === "string" ? data.headSha.toLowerCase() : null,
      targetBranch: targetBranch ?? mergeabilityEpisode(data)?.targetBranch ?? null,
      checkingObserved: false,
      observation: ulid(),
    },
  };
}
/** Every PR head writer invalidates mergeability in its own head transaction. */
export function withMergeabilityHead(
  current: ArtifactRefData,
  next: ArtifactRefData,
  targetBranch?: string,
): ArtifactRefData {
  if (
    sameHead(current.headSha, next.headSha) ||
    (current.headSha === undefined && next.headSha === undefined)
  )
    return next;
  return newMergeabilityEpisode(next, targetBranch);
}
export function sameMergeabilityEpisode(a: ArtifactRefData, b: ArtifactRefData): boolean {
  return mergeabilityEpisode(a)?.generation === mergeabilityEpisode(b)?.generation;
}

/** Only a GET with a pre-read checking witness can confirm provider conflict. */
export function hasPriorMergeabilityChecking(
  sampled: ArtifactRefData,
  current: ArtifactRefData,
): boolean {
  return (
    sameMergeabilityEpisode(sampled, current) &&
    mergeabilityEpisode(sampled)?.checkingObserved === true &&
    mergeabilityEpisode(current)?.checkingObserved === true
  );
}

/** Invalidated evidence stays quarantined even when the project hides conflict projection. */
export async function withTaskMergeabilityHead(
  db: AppDbOrTx,
  taskId: string,
  current: ArtifactRefData,
  next: ArtifactRefData,
  targetBranch?: string,
): Promise<ArtifactRefData> {
  const invalidated = { ...withMergeabilityHead(current, next, targetBranch) };
  if (sameMergeabilityEpisode(current, invalidated)) return invalidated;
  const [project] = await db
    .select({ enabled: projects.nudgeOnMergeConflict })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, taskId));
  if (project?.enabled === false) {
    delete invalidated.merge_conflict;
    delete invalidated.merge_conflict_err;
  }
  return invalidated;
}
