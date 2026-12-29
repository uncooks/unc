import type { AppDb } from "@/server/db/client";
import { createResultCardProjectionRefreshJob } from "@/server/integrations/slack/due-work/publication";
import { dueWorkOutcome } from "@/server/scheduler/due-work";

export async function runResultCardProjectionRefreshBatch(db: AppDb): Promise<void> {
  const job = createResultCardProjectionRefreshJob(db);
  for (const row of await job.claim(db, { limit: 20 })) {
    await job.complete(row, dueWorkOutcome(await job.run(row)));
  }
}
