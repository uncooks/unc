import { createSlackHandoffRepairJob } from "../handoff-cards";
import {
  pendingResultCardProjectionRefreshes,
  materializeResultCardProjectionRefresh,
} from "../result-card-projections";
import type { AppDb } from "@/server/db/client";
import { registerDueWorkJob, type DueWorkJob } from "@/server/scheduler/due-work";

export function createResultCardProjectionRefreshJob(db: AppDb): DueWorkJob<{ id: string }> {
  return {
    planCases: () => [
      {
        key: "slack-result-card-projection-refresh:claim",
        selectiveOn: ["refresh_requested"],
        exactEligibilityIndex: "slack_result_card_projection_refresh_idx",
        build: (db) => pendingResultCardProjectionRefreshes(db, 4).getSQL(),
      },
    ],
    name: "slack-result-card-projection-refresh",
    pollMs: 1000,
    concurrency: 1,
    claim: (_db, { limit }) => pendingResultCardProjectionRefreshes(db, limit),
    run: async ({ id }) => {
      await materializeResultCardProjectionRefresh(db, id);
      return { next: null };
    },
    complete: async () => {
      /* The owner transaction clears its durable demand. */
    },
  };
}

export function registerPublicationJobs(db: AppDb, register = registerDueWorkJob): () => void {
  const unregister = [
    register(createSlackHandoffRepairJob(db)),
    register(createResultCardProjectionRefreshJob(db)),
  ];
  return () => {
    for (const stop of unregister) stop();
  };
}
