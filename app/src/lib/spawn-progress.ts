import { z } from "zod";
import type { JsonObject } from "@/lib/json-value";

const spawnProgressSchema = z.object({
  type: z.literal("spawnProgress"),
  agentId: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().positive()),
  executionGeneration: z.number().int(),
  spawnIncarnationId: z.string(),
  phase: z.enum(["cloning", "fetching", "launching"]),
  percent: z.number().min(0).max(100).optional(),
});

/** Local receipt time is not part of the runtime protocol. */
export interface SpawnProgress extends z.infer<typeof spawnProgressSchema> {
  receivedAt: number;
}

const SPAWN_PROGRESS_TTL_MS = 12_000;

function isFresh(progress: SpawnProgress, now: number): boolean {
  return now - progress.receivedAt < SPAWN_PROGRESS_TTL_MS;
}

export function expireSpawnProgress(frames: SpawnProgressMap, now: number): SpawnProgressMap {
  const fresh = [...frames].filter(([, progress]) => isFresh(progress, now));
  return fresh.length === frames.size ? frames : new Map(fresh);
}

export function spawnProgressExpiresAt(progress: SpawnProgress): number {
  return progress.receivedAt + SPAWN_PROGRESS_TTL_MS;
}
export type SpawnProgressMap = ReadonlyMap<number, SpawnProgress>;

export interface SpawnProgressAgent {
  id: number;
  hasProcess: boolean;
  executionGeneration: number;
  spawnIncarnationId: string | null;
  spawnTerminal: boolean;
  startRequestedAt: Date | string | null;
}

export interface StartingDetail {
  text: string | null;
  since: string | null;
  waitingForToolchains?: boolean;
}

export function parseSpawnProgress(frame: JsonObject, now = Date.now()): SpawnProgress | null {
  const result = spawnProgressSchema.safeParse(frame);
  return result.success ? { ...result.data, receivedAt: now } : null;
}

export function currentSpawnProgress(
  agent: SpawnProgressAgent,
  progress: SpawnProgress | undefined,
  now = Date.now(),
): SpawnProgress | null {
  return progress &&
    isFresh(progress, now) &&
    agent.id === progress.agentId &&
    !agent.hasProcess &&
    !agent.spawnTerminal &&
    agent.executionGeneration === progress.executionGeneration &&
    agent.spawnIncarnationId === progress.spawnIncarnationId
    ? progress
    : null;
}

/** Drop obsolete telemetry without replacing an unchanged map. */
export function reconcileSpawnProgress(
  frames: SpawnProgressMap,
  agents: readonly SpawnProgressAgent[],
  now = Date.now(),
): SpawnProgressMap {
  let next: Map<number, SpawnProgress> | undefined;
  for (const [id, frame] of frames) {
    const agent = agents.find((row) => row.id === id);
    if (!agent || !currentSpawnProgress(agent, frame, now)) {
      next ??= new Map(frames);
      next.delete(id);
    }
  }
  return next ?? frames;
}

export function startingDetail(
  agent: SpawnProgressAgent,
  frame: SpawnProgress | undefined,
  now = Date.now(),
): StartingDetail {
  const progress = currentSpawnProgress(agent, frame, now);
  const percent = progress?.percent;
  const suffix = percent === undefined ? "" : ` ${String(Math.round(percent))}%`;
  return {
    text: !progress
      ? null
      : progress.phase === "launching"
        ? "Launching"
        : `${progress.phase === "cloning" ? "Cloning" : "Fetching"}${suffix}`,
    since:
      agent.startRequestedAt instanceof Date
        ? agent.startRequestedAt.toISOString()
        : agent.startRequestedAt,
  };
}
