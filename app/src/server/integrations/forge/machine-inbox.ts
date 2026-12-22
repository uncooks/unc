import { restarting } from "@/server/git/forge-recovery";
import { and, eq } from "drizzle-orm";
import type { JsonValue } from "@/lib/json-value";
import {
  integrationInbox as inbox,
  integrationInboxDeliveries as deliveries,
} from "@/server/db/schema";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import type { Tx } from "@/server/task-state/tx";

export const MACHINE_MODE = "pinned_machine";
export const REQUEST_KEY = "forge_machine:request:v1";
export const CI_KEY = "forge_machine:ci:v1";

export async function insertMachineWork(
  tx: Tx,
  input: {
    accountId: string;
    provider: "github" | "gitlab";
    taskId?: string;
    receivedAt?: Date;
    connectionKey: string;
    occurrenceId: string;
    payload: JsonValue;
    evidence: Record<string, JsonValue>;
  },
) {
  const { accountId, provider, taskId, connectionKey, occurrenceId, payload } = input;
  if (connectionKey !== REQUEST_KEY && connectionKey !== CI_KEY) throw Error("Unknown machine key");
  const receivedAt = input.receivedAt ?? (await dueWorkTime(tx));
  const actor = { providerUserId: "", isBot: true, machine: true };
  const payloadHash = hashTaskStatePayload(payload);
  const [created] = await tx
    .insert(inbox)
    .values({
      accountId,
      provider,
      taskId,
      connectionKey,
      occurrenceId,
      payload,
      payloadHash,
      receivedAt,
      actor,
      eventClass: "provider_state_fact",
      eventType: connectionKey,
      reopenAuthority: false,
      envelope: {
        provider,
        type: connectionKey,
        actor,
        subject: {},
        receivedAt: receivedAt.toISOString(),
      },
      accessTarget: { kind: connectionKey, frozen: { ...input.evidence, mode: MACHINE_MODE } },
    })
    .onConflictDoNothing()
    .returning();
  if (created) {
    const [delivery] = await tx
      .insert(deliveries)
      .values({
        inboxId: created.id,
        accountId,
        taskId,
        dueAt: receivedAt,
        machineKind: connectionKey === REQUEST_KEY ? "request" : "ci",
      })
      .returning();
    if (!delivery) throw Error("Missing machine delivery");
    return { delivery, created: true };
  }
  const [old] = await tx
    .select({
      delivery: deliveries,
      hash: inbox.payloadHash,
    })
    .from(inbox)
    .innerJoin(deliveries, eq(deliveries.inboxId, inbox.id))
    .where(
      and(
        eq(inbox.accountId, accountId),
        eq(inbox.provider, provider),
        eq(inbox.connectionKey, connectionKey),
        eq(inbox.occurrenceId, occurrenceId),
      ),
    )
    .for("update", restarting() ? { noWait: true } : undefined);
  if (!old || old.hash !== payloadHash) throw Error("Machine occurrence conflict");
  return { delivery: old.delivery, created: false };
}
