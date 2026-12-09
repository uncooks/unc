import { sql } from "drizzle-orm";
import type { Tx } from "@/server/task-state/tx";

const held = new WeakMap<object, Set<string>>();

/** Decision serialization is distinct from task_subscription key locking. */
export async function lockDecisionGroup(tx: Tx, key: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 1145524816))`);
  const keys = held.get(tx) ?? new Set<string>();
  keys.add(key);
  held.set(tx, keys);
}

/** Delivery helpers cannot acquire this gate after task/delivery locks. */
export function assertDecisionGroupLocked(tx: Tx, key: string): void {
  if (!held.get(tx)?.has(key)) throw new Error("decision_gate_required");
}
