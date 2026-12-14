import { exemptHandoffReturn, handoffRefusalExemption } from "./handoff-return";

import { and, eq } from "drizzle-orm";
import { pendingAgentInputs, taskHandoffs } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import {
  authorizeRecordedHandoff,
  HandoffRefusal,
  lockRecordedHandoffAuthority,
} from "./handoff-authority";
import { pendingHandoffId } from "./handoff-return-inputs";
import type { EmittedSystemInputs } from "./pending-input-insert";
import {
  pendingInputTerminalRemovalIdentity,
  terminallyRemovePendingInput,
} from "./pending-input-outbox";

type Pending = typeof pendingAgentInputs.$inferSelect;
type Permission = {
  handoff: typeof taskHandoffs.$inferSelect | undefined;
  refusal?: HandoffRefusal;
} | null;

/** The exact return input carries its history identity, never an authorization grant. */
export async function prelockPendingHandoffReturn(tx: Tx, pending: Pending): Promise<Permission> {
  const id = pendingHandoffId(pending);
  if (!id) return null;
  const [handoff] = await tx.select().from(taskHandoffs).where(eq(taskHandoffs.id, id));
  if (!handoff) return { handoff };
  try {
    await lockRecordedHandoffAuthority(tx, handoff);
    return { handoff };
  } catch (error) {
    if (!(error instanceof HandoffRefusal)) throw error;
    return { handoff, refusal: error };
  }
}

/** Under the source task lock: settle a winning revocation before any runtime dispatch. */
export async function authorizePendingHandoffReturn(
  tx: Tx,
  pending: Pending,
  permission: Permission,
  emitted: EmittedSystemInputs,
): Promise<boolean> {
  if (!permission) return true;
  const [handoff] = await tx
    .select()
    .from(taskHandoffs)
    .where(
      and(
        eq(taskHandoffs.id, permission.handoff?.id ?? ""),
        eq(taskHandoffs.pendingInputId, pending.id),
        eq(taskHandoffs.returnState, "enqueued"),
        eq(taskHandoffs.sourceTaskIdentity, pending.taskId),
      ),
    )
    .for("update");
  if (!handoff) {
    await terminallyRemovePendingInput(tx, {
      identity: pendingInputTerminalRemovalIdentity(pending),
      reason: "dropped",
      cause: "refused",
    });
    return false;
  }
  let refusal = permission.refusal;
  if (!refusal) {
    try {
      await authorizeRecordedHandoff(tx, handoff);
    } catch (error) {
      if (!(error instanceof HandoffRefusal)) throw error;
      refusal = error;
    }
  }
  if (!refusal) return true;

  await exemptHandoffReturn(tx, handoff, handoffRefusalExemption(refusal), emitted, true);
  return false;
}
