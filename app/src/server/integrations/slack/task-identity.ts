import { hasSlackOriginTaskChannel } from "./provider-storage";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";

/** Frozen core origin determines document policy, independently of channel closure. */
export function isSlackTask(db: AppDb | Tx, taskId: string): Promise<boolean> {
  return hasSlackOriginTaskChannel(db, taskId);
}
