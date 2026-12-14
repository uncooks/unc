import { eq } from "drizzle-orm";
import type { Tx } from "@/server/task-state/tx";
import { integrationInboxDeliveries, integrationOutbox } from "@/server/db/schema";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import type { InboxDelivery } from "./registry";

/** The provider operation is checkpointed before input can cross the activation boundary. */
export async function releaseActivationGate(tx: Tx, root: InboxDelivery): Promise<boolean> {
  const gate = root.activationGate;
  if (!gate || gate.released) return true;
  const [op] = await tx
    .select()
    .from(integrationOutbox)
    .where(eq(integrationOutbox.id, gate.outboxId));
  const now = await dueWorkTime(tx);
  const released =
    op?.status === "sent"
      ? "sent"
      : op?.status === "failed"
        ? "failed"
        : new Date(gate.deadline) <= now
          ? "timeout"
          : null;
  if (!released) return false;
  await tx
    .update(integrationInboxDeliveries)
    .set({
      activationGate: { ...gate, released },
      routingTrace:
        released === "sent"
          ? root.routingTrace
          : [
              ...root.routingTrace.slice(-63),
              { step: "activation_gate", reason: `quote_${released}` },
            ],
    })
    .where(eq(integrationInboxDeliveries.id, root.id));
  return true;
}
