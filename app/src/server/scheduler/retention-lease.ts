import { sql } from "drizzle-orm";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

export class RetentionLeaseExpiredError extends Error {
  constructor(jobName: string) {
    super(`${jobName} lease expired`);
    this.name = "RetentionLeaseExpiredError";
  }
}

/** Call after locking the owner and checking the incoming token. */
export async function assertRetentionLease(
  tx: AppDbOrTx,
  jobName: string,
  claimUntil: Date | null,
  now?: Date,
): Promise<void> {
  let at = now;
  if (!at) {
    const clock = await tx.execute<{ at: string }>(sql`SELECT clock_timestamp() AS at`);
    const current = clock.rows[0];
    if (!current) throw new Error("database clock returned no row");
    at = new Date(current.at);
  }
  if (!claimUntil || claimUntil <= at) throw new RetentionLeaseExpiredError(jobName);
}
