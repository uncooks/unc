import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { clearChannelContext } from "../routing/channel-context";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, eq, gte, inArray, ne, sql } from "drizzle-orm";
import {
  integrationInbox,
  integrationInboxDeliveries,
  integrationOutbox,
  taskChannels,
  taskSubscriptions,
} from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { OUTBOX_RETENTION_MS } from "./retention";
import type { Tx } from "@/server/task-state/tx";
import { lockTaskRoutingKeys } from "../routing/claim-lifecycle";
import { channelRoutingKey } from "../routing/channels";
import { notifyTaskChannelLifecycle, scopedKey, type OutboxRow } from "../routing/registry";
import { OutboxError } from "./errors";

export const DISCLOSURE_ROOT_REDACTION = "Shared content removed.";

/** Caller owns the task. All grant-owned roots' business keys precede channel/outbox locks. */
export async function prelockDisclosureRoots(
  tx: Tx,
  taskId: string,
  roots: OutboxRow[],
): Promise<void> {
  if (!roots.length) return;
  await lockTaskRoutingKeys(
    tx,
    taskId,
    roots.flatMap((root) =>
      root.marker
        ? [
            {
              scope: scopedKey(root.destination.connection, "pending-root", root.marker),
              key: root.marker,
            },
          ]
        : [],
    ),
  );
}

async function retireRoot(tx: Tx, root: OutboxRow): Promise<number | null> {
  if (!root.channelId) return null;
  const [channel] = await tx
    .select()
    .from(taskChannels)
    .where(eq(taskChannels.id, root.channelId))
    .for("update");
  if (!channel || channel.rootGeneration !== root.rootGeneration) return null;
  if (root.rootClaimId)
    await tx
      .update(taskSubscriptions)
      .set({
        status: "closed",
        closureReason: "disclosure_revoked",
        closedAt: dbNow(),
        expiresAt: null,
      })
      .where(eq(taskSubscriptions.id, root.rootClaimId));
  await clearChannelContext(tx, { taskId: channel.taskId, channelId: channel.id });
  const generation = channel.rootGeneration + 1;
  const [retired] = await tx
    .update(taskChannels)
    .set({
      rootGeneration: generation,
      coordinates: root.destination.coordinates,
      status: channel.status === "closed" ? "closed" : "pending",
    })
    .where(eq(taskChannels.id, channel.id))
    .returning();
  if (retired)
    await notifyTaskChannelLifecycle(tx, {
      reason: "root_retired",
      taskId: channel.taskId,
      before: channel,
      after: retired,
    });
  return generation;
}

/** Cancel only definitely unsent grant roots. Other pending content gets a neutral replacement root. */
export async function cancelRevokedDisclosureRoots(tx: Tx, roots: OutboxRow[]): Promise<void> {
  for (const root of [...roots].sort((a, b) =>
    (a.channelId ?? "").localeCompare(b.channelId ?? ""),
  )) {
    const generation = await retireRoot(tx, root);
    const [live] = await tx
      .select()
      .from(integrationOutbox)
      .where(eq(integrationOutbox.id, root.id))
      .for("update");
    if (!live || !["pending", "failed"].includes(live.status))
      throw new OutboxError("stale_resolution");
    await tx
      .update(integrationOutbox)
      .set({
        status: "superseded",
        dueAt: null,
        claimToken: null,
        claimExpiresAt: null,
        lastErrorCode: "disclosure_revoked",
        updatedAt: dbNow(),
      })
      .where(eq(integrationOutbox.id, root.id));
    if (generation === null) continue;
    const dependents = (
      await tx
        .select()
        .from(integrationOutbox)
        .where(
          and(
            eq(integrationOutbox.dependsOnOpId, root.id),
            inArray(integrationOutbox.status, ["pending", "failed"]),
          ),
        )
    ).filter(
      (row) => row.disclosureGrantId !== root.disclosureGrantId && row.resolution !== "dismissed",
    );
    if (!dependents.length) continue;
    const id = randomUUID();
    const [replacement] = await tx
      .insert(integrationOutbox)
      .values({
        id,
        accountId: root.accountId,
        projectId: root.projectId,
        taskId: root.taskId,
        channelId: root.channelId,
        subjectKind: "task_channel",
        destination: root.destination,
        op: "create_root",
        payload: { op: "create_root", text: DISCLOSURE_ROOT_REDACTION },
        actor: { kind: "system" },
        idempotencyKey: `root:${root.channelId}:${generation}`,
        marker: `unc-root:${id}`,
        rootGeneration: generation,
        accessRevision: root.accessRevision,
        bindingRevision: root.bindingRevision,
        dueAt: dbNow(),
      })
      .returning();
    if (!replacement) throw new OutboxError("outbox_failed");
    wakeDueWorkJobs(["integration-outbox-dispatch"]);
    await tx
      .update(integrationOutbox)
      .set({ dependsOnOpId: replacement.id, rootGeneration: generation, updatedAt: dbNow() })
      .where(
        inArray(
          integrationOutbox.id,
          dependents.map((row) => row.id),
        ),
      );
  }
}

async function cleanupRoot(tx: Tx, op: OutboxRow): Promise<OutboxRow | null> {
  if (
    !op.disclosureGrantId ||
    op.op !== "delete" ||
    !op.taskId ||
    !op.channelId ||
    !("op" in op.payload) ||
    op.payload.op !== "delete"
  )
    return null;
  const rows = await tx
    .select()
    .from(integrationOutbox)
    .where(
      and(
        eq(integrationOutbox.channelId, op.channelId),
        eq(integrationOutbox.op, "create_root"),
        eq(integrationOutbox.providerMessageId, op.payload.providerMessageId),
      ),
    );
  return (
    rows.find(
      (root) =>
        root.destination.connection.connectionKey === op.destination.connection.connectionKey &&
        isDeepStrictEqual(root.receipt?.coordinates, op.destination.coordinates),
    ) ?? null
  );
}

/** Call after the task lock, before the channel/outbox locks. */
export async function prelockDisclosureCleanup(tx: Tx, op: OutboxRow): Promise<void> {
  const root = await cleanupRoot(tx, op);
  if (root?.taskId) await prelockDisclosureRoots(tx, root.taskId, [root]);
}

/** Later traffic includes retained outbound content intents and admitted inbound replies in this root. */
async function hasLaterTraffic(tx: Tx, root: OutboxRow): Promise<boolean> {
  if (!root.channelId || !root.taskId) return true;
  // Past payload retention, absence of later traffic cannot be proven: preserve the thread.
  if (root.createdAt.getTime() <= (await dueWorkTime(tx)).getTime() - OUTBOX_RETENTION_MS)
    return true;
  const outbound = await tx
    .select()
    .from(integrationOutbox)
    .where(
      and(
        eq(integrationOutbox.channelId, root.channelId),
        ne(integrationOutbox.id, root.id),
        gte(integrationOutbox.createdAt, root.createdAt),
        ne(integrationOutbox.status, "superseded"),
        sql`${integrationOutbox.resolution} IS DISTINCT FROM 'dismissed'`,
        inArray(integrationOutbox.op, [
          "post",
          "upload",
          "result_card",
          "update",
          "status",
          "callback",
        ]),
      ),
    );
  if (outbound.some((row) => row.disclosureGrantId !== root.disclosureGrantId)) return true;
  const coordinates = root.receipt?.coordinates;
  if (!coordinates) return true;
  const key = channelRoutingKey(root.accountId, {
    provider: root.destination.provider,
    kind: root.destination.kind,
    destination: coordinates,
    result: false,
    triggerOrigin: false,
  });
  if (!key) return true;
  const inbound = await tx
    .select({ inbox: integrationInbox })
    .from(integrationInboxDeliveries)
    .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
    .where(
      and(
        eq(integrationInboxDeliveries.taskId, root.taskId),
        eq(integrationInbox.provider, root.destination.provider),
        eq(integrationInbox.connectionKey, root.destination.connection.connectionKey),
        gte(integrationInbox.createdAt, root.createdAt),
      ),
    );
  return inbound.some(({ inbox }) =>
    inbox.routingKeys.some((item) => item.scope === key.scope && item.key === key.key),
  );
}

/** Caller holds task → routing keys → channel → cleanup outbox; no provider I/O or send re-gate. */
export async function prepareDisclosureCleanup(tx: Tx, op: OutboxRow): Promise<OutboxRow> {
  const root = await cleanupRoot(tx, op);
  if (!root || !("op" in op.payload) || op.payload.op !== "delete") return op;
  if (op.payload.redactText) return op;
  const [channel] = await tx
    .select()
    .from(taskChannels)
    .where(eq(taskChannels.id, root.channelId ?? ""));
  const foreignRoot = root.disclosureGrantId !== op.disclosureGrantId;
  if (!foreignRoot && (!channel || channel.rootGeneration !== root.rootGeneration)) return op;
  if (foreignRoot || (await hasLaterTraffic(tx, root))) {
    const [redacted] = await tx
      .update(integrationOutbox)
      .set({
        payload: { ...op.payload, redactText: DISCLOSURE_ROOT_REDACTION },
        updatedAt: dbNow(),
      })
      .where(eq(integrationOutbox.id, op.id))
      .returning();
    if (!redacted) throw new OutboxError("outbox_failed");
    return redacted;
  }
  await retireRoot(tx, root);
  return op;
}
