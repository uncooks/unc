import type { SessionAuthority } from "@/server/runtime/session-authority";
import {
  installActiveAgentsSnapshotAfterRuntimeLock,
  type OrderedActiveAgentsSnapshot,
} from "@/server/runtime/state-stream-order";
import { lockRuntimeCapacityId } from "@/server/task-state/runtime-capacity";
import type { Tx } from "@/server/task-state/tx";

/** Seed the stream cursor without applying reconciliation to the fixture's agents. */
export async function seedRuntimeSnapshotCursor(
  tx: Tx,
  authority: SessionAuthority,
  signal: OrderedActiveAgentsSnapshot,
) {
  await authority.assertHeld(tx);
  if (!(await lockRuntimeCapacityId(tx, authority.runtimeId))) {
    throw new Error("Missing snapshot runtime");
  }
  return installActiveAgentsSnapshotAfterRuntimeLock(tx, authority, signal);
}
