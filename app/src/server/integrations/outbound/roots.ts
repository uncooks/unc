import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { clearChannelContext } from "../routing/channel-context";
import { and, eq, inArray, or } from "drizzle-orm";
import type {
  ConnectionIdentity,
  DispatchOutcome,
  OutboxRow,
  ParentRootResolution,
  RoutingTask,
  SendAuthorityProof,
} from "../routing/registry";
import {
  assertSendAuthorityProof,
  getIntegrationProvider,
  notifyTaskChannelLifecycle,
  readSendAuthorityProof,
  scopedKey,
} from "../routing/registry";
import {
  integrationOutbox,
  taskChannels,
  taskStates,
  taskSubscriptions,
  tasks,
  projectLoopRevisions,
} from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { dbNow } from "@/server/db/sql-clock";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import type { Tx } from "@/server/task-state/tx";
import { applyTerminalClosureToClaim, lockTaskRoutingKeys } from "../routing/claim-lifecycle";
import {
  installPendingRootClaimWithSendAuthority,
  confirmPendingRoot,
} from "../routing/pending-root";
import { channelRoutingKey } from "../routing/channels";
import { OutboxError } from "./errors";

/** Called after authority, before channel/outbox locks. Retried preparations reuse the claim. */
export async function prepareOutboxRootClaim(
  tx: Tx,
  proof: SendAuthorityProof,
  op: OutboxRow,
  task: RoutingTask,
): Promise<string> {
  const kind = getIntegrationProvider(op.destination.provider).channelKinds?.[op.destination.kind];
  if (!op.marker || !op.channelId || !kind) throw new OutboxError("invalid_payload");
  if (op.rootClaimId) return op.rootClaimId;
  const claim = await installPendingRootClaimWithSendAuthority(tx, proof, task, {
    connection: op.destination.connection,
    marker: op.marker,
    eventTypes: kind.replyEventTypes,
    channelId: op.channelId,
  });
  const [state] = await tx.select().from(taskStates).where(eq(taskStates.taskId, task.id));
  if (state?.outcome && !claim.closedAt) {
    const [revision] = await tx
      .select()
      .from(projectLoopRevisions)
      .where(eq(projectLoopRevisions.id, claim.loopRevisionId));
    if (revision)
      await applyTerminalClosureToClaim(
        tx,
        claim,
        revision.config,
        { outcome: state.outcome, transitionId: state.lastLifecycleEventId },
        state.finishedAt ?? state.phaseChangedAt,
      );
  }
  return claim.id;
}

export async function resolveOutboxRootByProviderMessage(
  tx: Tx,
  identity: ConnectionIdentity,
  providerMessageId: string,
): Promise<ParentRootResolution> {
  const rows = await tx
    .select()
    .from(integrationOutbox)
    .where(
      and(
        eq(integrationOutbox.accountId, identity.accountId),
        eq(integrationOutbox.op, "create_root"),
        or(
          eq(integrationOutbox.providerMessageId, providerMessageId),
          eq(integrationOutbox.marker, providerMessageId),
        ),
      ),
    );
  const op = rows.find(
    (row) =>
      row.destination.connection.provider === identity.provider &&
      row.destination.connection.connectionKey === identity.connectionKey &&
      row.resolution !== "dismissed",
  );
  if (!op) return { unknown: true };
  if (op.rootClaimId) {
    const [claim] = await tx
      .select()
      .from(taskSubscriptions)
      .where(eq(taskSubscriptions.id, op.rootClaimId));
    if (claim && claim.keyScope !== scopedKey(identity, "pending-root", op.marker ?? ""))
      return { resolved: claim.key };
  }
  return { pending: true };
}

/** Record a prepared send: task → all existing/resulting keys → channel → outbox; no renewed send grant. */
export async function settleOutboxRoot(
  tx: Tx,
  proof: SendAuthorityProof | null,
  op: OutboxRow,
  outcome: Extract<DispatchOutcome, { sent: true }>,
): Promise<void> {
  if (!op.projectId || op.subjectKind === "connection_user")
    throw new OutboxError("invalid_payload");
  const [snapshot] = op.channelId
    ? await tx.select().from(taskChannels).where(eq(taskChannels.id, op.channelId))
    : [];
  const scope = proof
    ? readSendAuthorityProof(tx, proof)
    : snapshot
      ? {
          subject: "task_channel" as const,
          accountId: op.accountId,
          projectId: op.projectId,
          outboxRow: op,
          channelRow: snapshot,
        }
      : null;
  if (
    scope?.subject !== "task_channel" ||
    scope.outboxRow.id !== op.id ||
    !op.taskId ||
    !op.channelId
  )
    throw new OutboxError("invalid_payload");
  if (proof) assertSendAuthorityProof(tx, scope, proof);
  await tx.select().from(tasks).where(eq(tasks.id, op.taskId)).for(TASK_ROW_LOCK);
  const kind = getIntegrationProvider(op.destination.provider).channelKinds?.[op.destination.kind];
  const receipt = outcome.receipt;
  const coordinates =
    receipt && kind?.outbound?.threadCoordinates?.(scope.channelRow.coordinates, receipt);
  const key =
    coordinates &&
    channelRoutingKey(op.accountId, {
      provider: op.destination.provider,
      kind: op.destination.kind,
      destination: coordinates,
      result: false,
      triggerOrigin: false,
    });
  await lockTaskRoutingKeys(tx, op.taskId, [
    ...(op.marker
      ? [{ scope: scopedKey(op.destination.connection, "pending-root", op.marker), key: op.marker }]
      : []),
    ...(key ? [key] : []),
  ]);
  const [channel] = await tx
    .select()
    .from(taskChannels)
    .where(eq(taskChannels.id, op.channelId))
    .for("update");
  const [live] = await tx
    .select()
    .from(integrationOutbox)
    .where(eq(integrationOutbox.id, op.id))
    .for("update");
  if (!channel || !live) return;
  const now = await dueWorkTime(tx);
  const dispatchOwned = Boolean(
    op.claimToken &&
    live.claimToken === op.claimToken &&
    live.claimExpiresAt &&
    live.claimExpiresAt > now,
  );
  const reconcileOwned = Boolean(
    op.reconcileClaimToken &&
    live.reconcileClaimToken === op.reconcileClaimToken &&
    live.reconcileClaimExpiresAt &&
    live.reconcileClaimExpiresAt > now,
  );
  if (!dispatchOwned && !reconcileOwned) return;
  if (live.resolution === "dismissed" || channel.rootGeneration !== live.rootGeneration) return;
  if (!coordinates || !key || !live.rootClaimId) throw new OutboxError("invalid_payload");
  if (proof) assertSendAuthorityProof(tx, { ...scope, channelRow: channel }, proof);
  await confirmPendingRoot(tx, live.rootClaimId, key);
  const [materialized] = await tx
    .update(taskChannels)
    .set({ coordinates, status: channel.status === "pending" ? "active" : channel.status })
    .where(eq(taskChannels.id, channel.id))
    .returning();
  if (materialized)
    await notifyTaskChannelLifecycle(tx, {
      reason: "root_materialized",
      taskId: channel.taskId,
      before: channel,
      after: materialized,
    });
  if (channel.status !== "closed") {
    await tx
      .update(integrationOutbox)
      .set({ dueAt: dbNow(), updatedAt: dbNow() })
      .where(
        and(eq(integrationOutbox.dependsOnOpId, op.id), eq(integrationOutbox.status, "pending")),
      );
    wakeDueWorkJobs(["integration-outbox-dispatch"]);
  }
}

/** Administrative root abandonment takes task → routing keys → channel → outbox locks. */
export async function dismissOutboxRoot(tx: Tx, op: OutboxRow): Promise<"dismissed" | "stale"> {
  if (!op.taskId || !op.channelId) throw new OutboxError("invalid_payload");
  await tx.select().from(tasks).where(eq(tasks.id, op.taskId)).for(TASK_ROW_LOCK);
  await lockTaskRoutingKeys(
    tx,
    op.taskId,
    op.marker
      ? [{ scope: scopedKey(op.destination.connection, "pending-root", op.marker), key: op.marker }]
      : [],
  );
  const [channel] = await tx
    .select()
    .from(taskChannels)
    .where(eq(taskChannels.id, op.channelId))
    .for("update");
  const [live] = await tx
    .select()
    .from(integrationOutbox)
    .where(eq(integrationOutbox.id, op.id))
    .for("update");
  if (
    !channel ||
    !live ||
    live.resolution === "dismissed" ||
    !["failed", "unconfirmed"].includes(live.status) ||
    live.rootGeneration !== channel.rootGeneration
  )
    return "stale";
  if (live.rootClaimId)
    await tx
      .update(taskSubscriptions)
      .set({
        status: "closed",
        closureReason: "root_dismissed",
        closedAt: dbNow(),
        expiresAt: null,
      })
      .where(eq(taskSubscriptions.id, live.rootClaimId));
  await tx
    .update(integrationOutbox)
    .set({
      resolution: "dismissed",
      resolvedAt: dbNow(),
      dueAt: null,
      reconcileDueAt: null,
      claimToken: null,
      claimExpiresAt: null,
      reconcileClaimToken: null,
      reconcileClaimExpiresAt: null,
      updatedAt: dbNow(),
    })
    .where(eq(integrationOutbox.id, live.id));
  await tx
    .update(integrationOutbox)
    .set({
      status: "failed",
      lastErrorCode: "root_dismissed",
      dueAt: null,
      claimToken: null,
      claimExpiresAt: null,
      updatedAt: dbNow(),
    })
    .where(
      and(
        eq(integrationOutbox.dependsOnOpId, live.id),
        inArray(integrationOutbox.status, ["pending", "failed"]),
      ),
    );
  await clearChannelContext(tx, { taskId: channel.taskId, channelId: channel.id });
  // Dependents belong to the root's task.
  const [dismissed] = await tx
    .update(taskChannels)
    .set({ rootGeneration: channel.rootGeneration + 1 })
    .where(eq(taskChannels.id, channel.id))
    .returning();
  if (dismissed)
    await notifyTaskChannelLifecycle(tx, {
      reason: "root_dismissed",
      taskId: channel.taskId,
      before: channel,
      after: dismissed,
    });
  return "dismissed";
}
