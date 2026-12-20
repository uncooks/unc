import { NORMAL_RUNTIME_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import { publishProviderTerminalResult } from "@/server/engine/results/provider-terminal";
import {
  publishCommittedTaskMutation,
  productionTaskEntityMutationBoundary,
} from "@/server/engine/user-signals";
import type { CoverageFence } from "@/lib/connection-label";
import type { JsonObject } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import type { WebhookRetryRepoSnapshot, WebhookRetryRoute } from "@/server/db/json-types";
import type { GitProvider } from "@/server/db/schema";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import type { WebhookCoreResult } from "@/server/integrations/forge/state-result";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";

export interface ProjectWebhookSnapshot extends WebhookRetryRepoSnapshot {
  id: string;
  accountId: string;
  gitProvider: GitProvider;
}
export interface ProjectWebhookIngestInput {
  project: ProjectWebhookSnapshot;
  route: WebhookRetryRoute;
  fence?: CoverageFence | null;
  event: string;
  payload: JsonObject;
  deliveryId: string;
  payloadHash: string;
  appSlug?: string;
}
export async function publishProjectWebhookResult(
  db: AppDb,
  result: WebhookCoreResult,
): Promise<void> {
  for (const terminal of result.publications.terminalResults) {
    await publishProviderTerminalResult(db, terminal.input, terminal.result);
  }
  for (const event of result.publications.events) await publishInsertedTaskEvent(db, event);
  // Per-check settlements list their task once each; one refresh per task observes them all.
  for (const taskId of new Set(result.publications.taskIds)) {
    const boundary = productionTaskEntityMutationBoundary(db);
    const settlement = await boundary.settleForPublication(
      db.transaction((tx) =>
        boundary.captureCommittedBatchInTransaction(tx, [
          { taskId, sources: ["tasks", "reducer"] },
        ]),
      ),
      [taskId],
    );
    // Artifact (PR/CI) state changes only the task card: list
    // membership moves through the task's own lifecycle publications.
    await publishCommittedTaskMutation(db, {
      taskId,
      settlement,
      signals: [{ tag: "taskChanged" }],
    });
  }
  if (result.effectIds.length)
    await runEffectSweep(db, { kinds: NORMAL_RUNTIME_EFFECT_KINDS, effectIds: result.effectIds });
}
