import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { createHash, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { JsonValue } from "@/lib/json-value";
import { integrationOutbox } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import type { Tx } from "@/server/task-state/tx";
import { authorizeOutboundNoticeHistoricalOutcome, readOutboundNotice } from "./notice-kinds";
import { OutboxError, markOutboxBearingTx } from "./errors";

export function registeredNoticeCleanupKey(kind: string, sourceOutboxId: string): string {
  return `notice-cleanup:${createHash("sha256")
    .update(JSON.stringify([kind, sourceOutboxId]))
    .digest("hex")}`;
}

/** Exact original post identity owns withdrawal; no caller supplies a destination or message target. */
export async function enqueueRegisteredNoticeCleanup(
  tx: Tx,
  input: { sourceOutboxId: string; notice: { kind: string; data: JsonValue } },
) {
  const [source] = await tx
    .select()
    .from(integrationOutbox)
    .where(eq(integrationOutbox.id, input.sourceOutboxId));
  const original = source ? readOutboundNotice(source) : null;
  const payload = {
    op: "delete" as const,
    providerMessageId: source?.providerMessageId ?? "",
    notice: input.notice,
  };
  const cleanup = readOutboundNotice({ payload });
  if (
    source?.status !== "sent" ||
    !source.providerMessageId ||
    !source.taskId ||
    !source.channelId ||
    !source.projectId ||
    !original ||
    cleanup?.kind.cleanupOf !== original.kind.kind ||
    source.destination.connection.accountId !== source.accountId ||
    source.destination.provider !== source.destination.connection.provider
  )
    throw new OutboxError("destination_unauthorized");
  const idempotencyKey = registeredNoticeCleanupKey(input.notice.kind, source.id);
  markOutboxBearingTx(tx);
  const [inserted] = await tx
    .insert(integrationOutbox)
    .values({
      id: randomUUID(),
      accountId: source.accountId,
      projectId: source.projectId,
      taskId: source.taskId,
      channelId: source.channelId,
      subjectKind: "task_channel",
      op: "delete",
      payload,
      destination: {
        ...source.destination,
        coordinates: source.receipt?.coordinates ?? source.destination.coordinates,
      },
      actor: { kind: "system" },
      idempotencyKey,
      accessRevision: source.accessRevision,
      bindingRevision: source.bindingRevision,
      dueAt: dbNow(),
    })
    .onConflictDoNothing()
    .returning();
  const [op] = inserted
    ? [inserted]
    : await tx
        .select()
        .from(integrationOutbox)
        .where(
          and(
            eq(integrationOutbox.accountId, source.accountId),
            eq(integrationOutbox.idempotencyKey, idempotencyKey),
          ),
        );
  if (!op || !(await authorizeOutboundNoticeHistoricalOutcome(tx, op, "delete")))
    throw new OutboxError("destination_unauthorized");
  if (inserted) wakeDueWorkJobs(["integration-outbox-dispatch"]);
  return op;
}
