import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import type { AppDb } from "@/server/db/client";
import {
  registerDueWorkJob,
  executeDueWorkItem,
  type DueWorkJob,
} from "@/server/scheduler/due-work";
import { registerPublicationJobs } from "./publication";
import { registerCanvasJobs } from "./canvas";
import { registerHousekeepingJobs } from "./housekeeping";

const noRegistration = () => {
  /* No registration to dispose. */
};

const areaRegistrations = [registerPublicationJobs, registerCanvasJobs, registerHousekeepingJobs];
export const SLACK_DUE_WORK_LANES = [
  "slack-result-card-projection-refresh",
  "slack-canvas-import",
  "slack-canvas-sync-drain",
  "slack-canvas-binding-work",
  "slack-canvas-pull",
  "slack-roster-scan",
  "slack-identity-claim-expiry",
  "slack-review-capability-expiry",
  "slack-binding-teardown",
  "slack-installation-teardown",
] as const;
export type SlackDueWorkLane = (typeof SLACK_DUE_WORK_LANES)[number];

export function registerSlackDueWorkJobs(
  db: AppDb,
  { ungated = false }: { ungated?: boolean } = {},
): () => void {
  // Browser fixtures own polling and the request-scoped Slack fake in these environments.
  if (!ungated && (e2eFixturesEnabled() || process.env.NODE_ENV === "test")) return noRegistration;
  const register = <T>(job: DueWorkJob<T>): (() => void) => {
    if (
      !ungated &&
      process.env.CANVAS_MIRROR_SWEEPER_DISABLED === "true" &&
      ["slack-canvas-sync-drain", "slack-canvas-binding-work", "slack-canvas-pull"].includes(
        job.name,
      )
    )
      return noRegistration;
    return registerDueWorkJob(job);
  };
  const unregister = areaRegistrations.map((area) => area(db, register));
  return () => {
    for (const stop of unregister) stop();
  };
}

/** Explicit bounded fixture polling bypasses automatic registration gates. */
export async function runSlackDueWorkOnce(
  db: AppDb,
  lane: SlackDueWorkLane,
  options: { limit?: number; now?: Date } = {},
): Promise<number> {
  let run: (() => Promise<number>) | undefined;
  const capture = <T>(job: DueWorkJob<T>): (() => void) => {
    if (job.name === lane)
      run = async () => {
        const items = await job.claim(db, {
          limit: Math.min(options.limit ?? job.concurrency, 32),
          now: options.now,
        });
        for (const item of items) {
          const outcome = await executeDueWorkItem(job, item);
          if ("retryable" in outcome && outcome.error) throw outcome.error;
        }
        return items.length;
      };
    return noRegistration;
  };
  for (const area of areaRegistrations) area(db, capture);
  if (!run) throw new Error(`Unknown Slack due-work lane: ${lane}`);
  return run();
}
