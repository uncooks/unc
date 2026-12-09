import { and, eq } from "drizzle-orm";
import { presentedArtifactFailures } from "@/server/db/schema";
import { McpToolError } from "@/server/engine/delivery";
import { setTimeout as delay } from "node:timers/promises";
import type { AppDb } from "@/server/db/client";
import { findPresentedArtifact, type PresentedArtifactOwner } from "@/server/engine/artifacts";

/** Total budget for one `present_file` call, measured from before the command is sent. */
export const PRESENT_FILE_TIMEOUT_MS = 45_000;
export function presentFileTimeoutMs(sizeBytes: number): number {
  return Math.min(
    660_000,
    PRESENT_FILE_TIMEOUT_MS + 1000 * Math.ceil((2 * sizeBytes) / (5 * 1024 * 1024)),
  );
}
const POLL_MS = 250;

/**
 * Poll durable success or failure for the exact owner until `deadline` (epoch ms)
 * passes. `hint` is the local signal handler's wake-up; the replica that
 * handled `AgentArtifact` may be another one, so the row decides.
 */
export async function waitForPresentedArtifact(
  db: AppDb,
  owner: PresentedArtifactOwner,
  hint: Promise<void>,
  deadline: number,
): Promise<{ id: string; seq: number } | null> {
  const hintState = { settled: false };
  const wake = hint.then(
    () => {
      hintState.settled = true;
    },
    () => {
      hintState.settled = true;
    },
  );
  for (;;) {
    const found = await findPresentedArtifact(db, owner);
    if (found) return found;
    const [failure] = await db
      .select({ error: presentedArtifactFailures.error })
      .from(presentedArtifactFailures)
      .where(
        and(
          eq(presentedArtifactFailures.presentId, owner.presentId),
          eq(presentedArtifactFailures.taskId, owner.taskId),
          eq(presentedArtifactFailures.agentId, owner.agentId),
        ),
      )
      .limit(1);
    if (failure) throw new McpToolError(failure.error);
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    const sleep = delay(Math.min(POLL_MS, remaining));
    // A settled hint wakes one extra read; after that the poll runs on its own clock.
    await (hintState.settled ? sleep : Promise.race([sleep, wake]));
  }
}
