import { isDeepStrictEqual } from "node:util";
import { and, eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import type { AppDb } from "@/server/db/client";
import type { ForgeItemIntent } from "@/server/db/json-types";
import { members, taskChannels, tasks, taskStates } from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { lockAccountNotDeleting } from "@/server/db/account-deletion-authority";
import { lockNormalWorkProjects } from "@/server/db/normal-work-authority";
import { describeChannel, renderChannelAttachedBlock } from "@/server/engine/messages/channels";
import { getTaskForUser } from "@/server/trpc/access";
import { deferDispatchUntilCommit } from "@/server/scheduler/dispatch-collection";
import type { Tx } from "@/server/task-state/tx";
import { forgeChannelRevisions } from "../forge/authority";
import { lockForgeRemoteAuthority } from "../forge/remote-authority";
import { ForgeItemsError, readProjectForgeItem } from "../forge/items";
import { closeTaskChannel } from "../outbound/channels";
import { announceChannelDetached } from "./channels";
import { taskChannelIdentity } from "./channel-identity";
import { notifyTaskChannelLifecycle, type ChannelDestinationInput } from "./registry";

export function sameForgeItemIntent(a: ForgeItemIntent, b: ForgeItemIntent): boolean {
  return (
    a.host === b.host &&
    a.repoId === b.repoId &&
    a.targetKind === b.targetKind &&
    a.number === b.number
  );
}

export async function prepareForgeItemAttachment(
  db: AppDb,
  input: { projectId: string; taskId?: string; ref: string; expectedTarget?: ForgeItemIntent },
) {
  const result = await readProjectForgeItem(
    { db, projectId: input.projectId, taskId: input.taskId },
    { ref: input.ref, includeConversation: false, expectedTarget: input.expectedTarget },
  );
  return { ...result, projectId: input.projectId };
}
export type PreparedForgeItemAttachment = Awaited<ReturnType<typeof prepareForgeItemAttachment>>;

const manualBrand: unique symbol = Symbol("manual-human-attachment");
type ManualStage = Extract<ChannelDestinationInput, { stage: "human_manual" }>["stage"];
export interface ManualHumanAttachmentProof {
  readonly [manualBrand]: true;
  readonly stage: ManualStage;
}
const manualProofs = new WeakMap<
  ManualHumanAttachmentProof,
  {
    tx: Tx;
    original: PreparedForgeItemAttachment;
    prepared: PreparedForgeItemAttachment;
    actorUserId: string;
  }
>();

function mintAuthority(
  tx: Tx,
  original: PreparedForgeItemAttachment,
  prepared: PreparedForgeItemAttachment,
  actorUserId: string,
) {
  const proof: ManualHumanAttachmentProof = Object.freeze({
    [manualBrand]: true as const,
    stage: "human_manual",
  });
  manualProofs.set(proof, { tx, original, prepared, actorUserId });
  return proof;
}

async function lockManualAttachmentMembership(tx: Tx, accountId: string, actorUserId: string) {
  // Member removal locks membership before task owners. Recheck task visibility
  // under the owner lock with a plain read while this row remains pinned.
  const [member] = await tx
    .select({ id: members.id })
    .from(members)
    .where(and(eq(members.organizationId, accountId), eq(members.userId, actorUserId)))
    .for("share");
  if (!member) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
  deferDispatchUntilCommit(tx);
}

async function lockForgeAttachmentAuthority(
  tx: Tx,
  prepared: PreparedForgeItemAttachment,
  actorUserId: string,
) {
  await lockAccountNotDeleting(tx, prepared.frozen.accountId);
  if (!(await lockForgeRemoteAuthority(tx, prepared.frozen)))
    throw new ForgeItemsError("forge_connection_changed");
  await lockNormalWorkProjects(tx, [prepared.projectId]);
  await lockManualAttachmentMembership(tx, prepared.frozen.accountId, actorUserId);
}

/** Acquire before task/state/agent/question locks and keep this witness in the same transaction. */
async function acquireForgeAttachmentAuthority(
  tx: Tx,
  prepared: PreparedForgeItemAttachment,
  actorUserId: string,
): Promise<ManualHumanAttachmentProof> {
  const snapshot = structuredClone(prepared);
  await lockForgeAttachmentAuthority(tx, snapshot, actorUserId);
  return mintAuthority(tx, prepared, snapshot, actorUserId);
}

/** A batch must pin one forge connection; never acquire locks for a second installation. */
export async function acquireForgeAttachmentAuthorities(
  tx: Tx,
  prepared: readonly PreparedForgeItemAttachment[],
  actorUserId: string,
): Promise<ManualHumanAttachmentProof[]> {
  if (prepared.length === 1 && prepared[0])
    return [await acquireForgeAttachmentAuthority(tx, prepared[0], actorUserId)];
  const snapshots = prepared.map((original) => ({ original, snapshot: structuredClone(original) }));
  const first = snapshots[0]?.snapshot;
  if (!first) return [];
  if (
    snapshots.some(
      ({ snapshot }) =>
        snapshot.projectId !== first.projectId || !isDeepStrictEqual(snapshot.frozen, first.frozen),
    )
  )
    throw new ForgeItemsError("forge_connection_changed");
  await lockForgeAttachmentAuthority(tx, first, actorUserId);
  return snapshots.map(({ original, snapshot }) =>
    mintAuthority(tx, original, snapshot, actorUserId),
  );
}

export async function writeForgeItemAttachment(
  tx: Tx,
  original: PreparedForgeItemAttachment,
  authority: ManualHumanAttachmentProof,
  input: { taskId: string; via: "message" | "request" },
): Promise<{ channelId: string; created: boolean; notice: string }> {
  const scope = manualProofs.get(authority);
  if (!scope || scope.tx !== tx || scope.original !== original)
    throw new Error("manual_attachment_proof_missing");
  manualProofs.delete(authority);
  const { prepared, actorUserId } = scope;
  const { task, accountId } = await getTaskForUser(tx, actorUserId, input.taskId);
  if (task.projectId !== prepared.projectId || accountId !== prepared.frozen.accountId)
    throw new ForgeItemsError("channel_attachment_target_changed");
  if (input.via !== "message") {
    const [state] = await tx
      .select({ phase: taskStates.phase })
      .from(taskStates)
      .where(eq(taskStates.taskId, task.id))
      .for("share");
    if (!state || state.phase === "closed" || task.errorArchivedAt)
      throw new TRPCError({ code: "CONFLICT", message: "task_terminal" });
  }
  const channel = prepared.channel;
  const [existing] = await tx
    .select({ id: taskChannels.id, status: taskChannels.status })
    .from(taskChannels)
    .where(and(eq(taskChannels.taskId, task.id), taskChannelIdentity(channel)))
    .limit(1);
  if (existing) {
    if (existing.status !== "active")
      throw new TRPCError({
        code: "CONFLICT",
        message: existing.status === "closed" ? "channel_closed" : "channel_root_pending",
      });
    return { channelId: existing.id, created: false, notice: "" };
  }
  const [row] = await tx
    .insert(taskChannels)
    .values({
      taskId: task.id,
      provider: channel.provider,
      kind: channel.kind,
      coordinates: {
        ...prepared.coordinates,
        // The authorized manual item read authenticated both ends of this reply.
        sourceAuthority: prepared.frozen,
      },
      logicalKey: prepared.logicalKey,
      status: "active",
      privacy: "public",
      result: false,
      manual: true,
      attachedByUserId: actorUserId,
      ...forgeChannelRevisions(prepared.frozen),
    })
    .returning();
  if (!row) throw new Error("manual_attachment_insert_failed");
  await notifyTaskChannelLifecycle(tx, {
    reason: "attach",
    taskId: task.id,
    before: null,
    after: row,
  });
  return {
    channelId: row.id,
    created: true,
    notice: renderChannelAttachedBlock(describeChannel(row, null)),
  };
}

/** Browser boundary: forge refusals retain their stable code without exposing provider diagnostics. */
export async function channelAttachmentBoundary<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (!(error instanceof ForgeItemsError)) throw error;
    throw new TRPCError({
      code:
        error.code === "forge_item_not_found"
          ? "NOT_FOUND"
          : error.code === "channel_attachment_target_changed" ||
              error.code === "forge_connection_changed"
            ? "CONFLICT"
            : "PRECONDITION_FAILED",
      message: error.code,
      cause: error,
    });
  }
}

export async function detachTaskChannel(
  db: AppDb,
  input: { taskId: string; actorUserId: string; channelId: string },
) {
  const { task, accountId } = await getTaskForUser(db, input.actorUserId, input.taskId);
  return db.transaction(async (tx) => {
    await lockAccountNotDeleting(tx, accountId);
    await lockNormalWorkProjects(tx, [task.projectId]);
    await lockManualAttachmentMembership(tx, accountId, input.actorUserId);
    await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, task.id)).for(TASK_ROW_LOCK);
    const current = await getTaskForUser(tx, input.actorUserId, task.id);
    if (current.task.projectId !== task.projectId || current.accountId !== accountId)
      throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
    const [row] = await tx
      .select({ manual: taskChannels.manual, status: taskChannels.status })
      .from(taskChannels)
      .where(and(eq(taskChannels.id, input.channelId), eq(taskChannels.taskId, task.id)));
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "channel_not_found" });
    if (!row.manual || row.status !== "active")
      throw new TRPCError({
        code: "CONFLICT",
        message: row.status === "closed" ? "channel_closed" : "channel_not_manual",
      });
    await closeTaskChannel(tx, input.channelId, "detached", undefined, {
      closedReason: "detached",
    });
    await announceChannelDetached(tx, task.id, input.channelId);
    return { ok: true as const };
  });
}
