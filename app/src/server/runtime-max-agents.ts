import { requestRuntimeSlotWake } from "@/server/task-state/runtime-slot-wake";
import { eq } from "drizzle-orm";
import { runtimes } from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
import { publishForRuntime } from "@/server/engine/user-signals";
import type { Tx } from "@/server/task-state/tx";

/** Persist the runtime limit and wake waiters atomically; null means the default MAX_RUNTIME_AGENTS. */
export async function applyRuntimeMaxAgentsInTx(
  tx: Tx,
  runtimeId: string,
  maxAgents: number | null,
  agentIdleTimeoutSeconds?: number,
): Promise<void> {
  await tx
    .update(runtimes)
    .set({ maxAgents, agentIdleTimeoutSeconds })
    .where(eq(runtimes.id, runtimeId));
  await requestRuntimeSlotWake(tx, runtimeId);
}

export async function setRuntimeMaxAgents(
  db: AppDb,
  runtimeId: string,
  value: number | null,
): Promise<void> {
  await db.transaction((tx) => applyRuntimeMaxAgentsInTx(tx, runtimeId, value));
  await publishForRuntime(db, runtimeId);
}
