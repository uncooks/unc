import { sql } from "drizzle-orm";
import { runtimeSignalRejections } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import type { AppDbOrTx } from "./session-authority";

/** The caller owns runtime authority; the evidence shares its transaction. */
export async function upsertRuntimeSignalRejection(
  tx: AppDbOrTx,
  record: Pick<
    typeof runtimeSignalRejections.$inferInsert,
    | "runtimeId"
    | "signalId"
    | "signalType"
    | "code"
    | "detail"
    | "agentId"
    | "outboxOrdinal"
    | "payloadHash"
    | "streamEpoch"
    | "stateSequence"
    | "envelope"
  >,
): Promise<void> {
  const { runtimeId, signalId, ...row } = record;
  void runtimeId;
  void signalId;
  await tx
    .insert(runtimeSignalRejections)
    .values(record)
    .onConflictDoUpdate({
      target: [runtimeSignalRejections.runtimeId, runtimeSignalRejections.signalId],
      set: {
        ...row,
        rejectionCount: sql`${runtimeSignalRejections.rejectionCount} + 1`,
        lastRejectedAt: dbNow(),
      },
    });
}
