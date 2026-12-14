import { and, eq, inArray } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { memoryStageChunks, memoryStages, projects } from "@/server/db/schema";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import {
  memoryIndexGenerationMatchesSettings,
  memoryWriteSettingsDigest,
  resolveMemorySettings,
} from "./embedding/settings";
import { priorChunkTextSet } from "./embedding/incremental";
import { embeddingConfig } from "./embedding/config";
import { recaptureRelatedReadSet, suggestRelatedForWrite } from "./embedding/related";
import type { MemoryWriteDestination } from "./stage-context";
import { resolveMemoryWriteDestination, sameMemoryDestination } from "./stage-context";
import type { writeStagedMemory } from "./stage-store";

type StageWriteResult = Awaited<ReturnType<typeof writeStagedMemory>>;

/** Source and candidate revision drift suppresses advice without touching the committed write. */
export async function suggestStagedMemoryWrite(
  db: AppDb,
  session: ResolvedMcpSession,
  destination: MemoryWriteDestination,
  committed: StageWriteResult,
  visibilityBit: number,
) {
  if (committed.operation === "delete_memory") return [];
  const [head] = await db
    .select()
    .from(memoryStages)
    .where(
      and(
        eq(memoryStages.id, committed.stageId),
        eq(memoryStages.ownerTaskId, destination.ownerTaskId ?? ""),
        inArray(memoryStages.status, ["pending", "conflict"]),
      ),
    );
  const [project] = await db
    .select({ settings: projects.memorySettings, enabled: projects.memoryEnabled })
    .from(projects)
    .where(eq(projects.id, session.projectId));
  if (!head || !project?.enabled || committed.version !== `s${head.id}.${String(head.revision)}`)
    return [];
  const settings = resolveMemorySettings(project.settings);
  if (
    head.indexDigest !== memoryWriteSettingsDigest(settings) ||
    !memoryIndexGenerationMatchesSettings(settings)
  )
    return [];
  const chunks = await db
    .select()
    .from(memoryStageChunks)
    .where(eq(memoryStageChunks.stageId, head.id))
    .orderBy(memoryStageChunks.chunkIndex);
  const prior = priorChunkTextSet(committed.priorContent, {
    ...embeddingConfig.chunk,
    ...settings.chunk,
  });
  const queryVecs = chunks.filter((chunk) => !prior.has(chunk.text)).map((chunk) => chunk.vector);
  if (head.descriptionEmbedding) queryVecs.push(head.descriptionEmbedding);
  if (queryVecs.length === 0) return [];
  const input = {
    projectId: session.projectId,
    selfMemoryId: head.memoryId ?? head.id,
    querySeq: head.seq,
    queryVecs,
    ranker: settings.related.ranker ?? "cosine",
    threshold: settings.related.threshold,
    maxSuggestions: settings.related.maxSuggestions,
    knnK: settings.concepts.knnK,
    edgeMin: settings.concepts.edgeMin,
    visibilityBit,
    visibleStageOwnerIds: destination.visibleOwnerTaskIds,
    excludeSeqs: new Set(head.references.map((reference) => reference.seq)),
  };
  const ranked = await suggestRelatedForWrite(db, input);
  const recaptured = await recaptureRelatedReadSet(db, input, ranked.readSet);
  const [current] = await db.select().from(memoryStages).where(eq(memoryStages.id, head.id));
  const [currentProject] = await db
    .select({ settings: projects.memorySettings, enabled: projects.memoryEnabled })
    .from(projects)
    .where(eq(projects.id, session.projectId));
  const currentDestination = await resolveMemoryWriteDestination(db, session);
  if (
    !currentProject?.enabled ||
    memoryWriteSettingsDigest(resolveMemorySettings(currentProject.settings)) !==
      head.indexDigest ||
    !sameMemoryDestination(destination, currentDestination) ||
    JSON.stringify(current) !== JSON.stringify(head) ||
    JSON.stringify(recaptured) !== JSON.stringify(ranked.readSet)
  )
    return [];
  return ranked.suggestions.map((suggestion) => ({
    id: suggestion.memorySeq,
    region: suggestion.region,
  }));
}
