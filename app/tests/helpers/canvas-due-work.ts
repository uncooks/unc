import { dueWorkOutcome } from "@/server/scheduler/due-work";
import type { AppDb } from "@/server/db/client";
import type { DueWorkJob, DueWorkOutcome } from "@/server/scheduler/due-work";
import {
  canvasImportJob,
  canvasSyncDrainJob,
  canvasBindingWorkJob,
  canvasPullJob,
} from "@/server/integrations/slack/due-work/canvas";
import type { CanvasMirrorDeps } from "@/server/integrations/slack/canvas-mirror";
import type { CanvasImportDeps } from "@/server/integrations/slack/canvas-import";
import type { CanvasPullDeps } from "@/server/integrations/slack/canvas-round-trip-service";

async function poll<T>(db: AppDb, job: DueWorkJob<T>, limit: number, now?: Date): Promise<number> {
  const rows = await job.claim(db, { limit, now });
  for (const row of rows) {
    let outcome: DueWorkOutcome;
    try {
      outcome = dueWorkOutcome(await job.run(row));
    } catch (error) {
      outcome = {
        retryable: "execution_failed",
        error: error instanceof Error ? error : new Error(String(error)),
      };
    }
    await job.complete(row, outcome);
  }
  return rows.length;
}
export async function runCanvasImportLane(
  db: AppDb,
  deps: CanvasImportDeps = {},
  limit = 20,
): Promise<{ processed: number }> {
  return { processed: await poll(db, canvasImportJob(db, deps), limit) };
}
export async function runCanvasSyncDrainLane(db: AppDb, limit = 100, now?: Date): Promise<number> {
  return poll(db, canvasSyncDrainJob(db), limit, now);
}
export async function runCanvasBindingWorkLane(
  db: AppDb,
  deps: CanvasMirrorDeps = {},
  limit = 20,
): Promise<{ processed: number }> {
  return { processed: await poll(db, canvasBindingWorkJob(db, deps), limit, deps.now?.()) };
}
export async function runCanvasMirrorLanes(
  db: AppDb,
  deps: CanvasMirrorDeps = {},
): Promise<{ processed: number }> {
  await runCanvasImportLane(db, deps);
  await runCanvasSyncDrainLane(db, 100, deps.now?.());
  return runCanvasBindingWorkLane(db, deps);
}
export async function runCanvasPullLane(
  db: AppDb,
  at = new Date(),
  deps: CanvasPullDeps = {},
): Promise<{ processed: number }> {
  const job = canvasPullJob(db, deps);
  const rows = await job.claim(db, { limit: 20, now: at });
  const results = await Promise.allSettled(
    rows.map(async (row) => {
      await job.run(row);
      await job.complete(row, dueWorkOutcome(null));
    }),
  );
  return { processed: results.filter((result) => result.status === "fulfilled").length };
}
