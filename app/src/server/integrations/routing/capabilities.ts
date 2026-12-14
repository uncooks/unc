import { markTaskOwnerAcquisition } from "@/server/task-state/entry-lock-order";
import { NormalWorkPreparationChangedError } from "@/server/db/normal-work-authority";
import { assertAccountDeletionAuthorityHeld } from "@/server/db/account-deletion-authority";
import { lockRoutingAccountPrefix } from "./access-fence";
import { narrowSenderResolution } from "./registry";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { serverEnv } from "@/env/server";
import { jsonValueSchema, type JsonValue } from "@/lib/json-value";
import type { IntegrationAccessTarget, IntegrationCapabilityTarget } from "@/server/db/json-types";
import { integrationReceipts, members, tasks, taskStates } from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import {
  lockDestinationAccess,
  lockRoutingAuthorityFences,
  destinationAuthorityIdentity,
} from "./access-fence";
import { taskChannels } from "@/server/db/schema";
import {
  prepareTaskChannelDestinations,
  readTaskChannelDestination,
  resolveTaskChannelDestinations,
  type TaskChannelDestinationProof,
} from "./channel-destinations";
import {
  announceChannelAttached,
  attachTaskChannel,
  createTaskChannelAttachmentProof,
} from "./channels";
import {
  resolveRoutingSourceAuthorization,
  lockRoutingSourceChannel,
  type RoutingSourceAuthorization,
} from "./source-channel";
import { closeTaskChannel } from "../outbound/channels";
import { channelLogicalKey } from "./channel-identity";
import { withEffectiveActor } from "./eligibility";
import { authorizeRoutingActor, isEligibleUncUser } from "./eligibility";
import {
  getCapabilityHandler,
  getIntegrationProvider,
  scopedKey,
  type CapabilityAuthorizationContext,
  type CapabilityHandler,
  type CapabilityPreparation,
  type InboxChannelDestinationInput,
  type RoutingTask,
  type InboxDelivery,
  type AuthorityCheck,
  type InboxOccurrence,
  type NormalizedOccurrence,
} from "./registry";
import type { IntegrationActor } from "@/server/db/json-types";
import type { Tx } from "@/server/task-state/tx";
import type { RoutingStageHook } from "./processor";
import { lockRoutingDelivery, settleRoutingDelivery } from "./settlement";
import { RoutingRefusal, RoutingRetry } from "./settlement-errors";

type UnsignedTarget = Omit<IntegrationCapabilityTarget, "signature">;
const canonicalTarget = (target: UnsignedTarget) =>
  JSON.stringify([
    target.kind,
    target.targetId,
    target.taskId ?? null,
    target.generation,
    target.exp,
  ]);
const signature = (target: UnsignedTarget) =>
  `v1.${createHmac(
    "sha256",
    createHmac("sha256", serverEnv().BETTER_AUTH_SECRET)
      .update("unc:integration-capability:v1")
      .digest(),
  )
    .update(canonicalTarget(target))
    .digest("base64url")}`;

export function signCapabilityTarget(target: UnsignedTarget): IntegrationCapabilityTarget {
  if (
    !target.kind ||
    !target.targetId ||
    !Number.isSafeInteger(target.generation) ||
    !Number.isSafeInteger(target.exp)
  )
    throw new Error("Invalid capability target");
  return { ...target, signature: signature(target) };
}

function verifyCapabilitySignature(target: IntegrationCapabilityTarget): boolean {
  if (
    !target.kind ||
    !target.targetId ||
    !Number.isSafeInteger(target.generation) ||
    !Number.isSafeInteger(target.exp) ||
    typeof target.signature !== "string"
  )
    return false;
  const expected = Buffer.from(signature(target));
  const provided = Buffer.from(target.signature);
  return expected.length === provided.length && timingSafeEqual(expected, provided);
}

/** Expiry uses Unix seconds; the MAC is independent of object property order. */
export function verifyCapabilityTarget(
  target: IntegrationCapabilityTarget,
  now = new Date(),
): boolean {
  return target.exp > Math.floor(now.getTime() / 1000) && verifyCapabilitySignature(target);
}

/** An expired press can only discover a completed action, never enter execution. */
async function authorizePressDeadline(
  tx: Tx,
  handler: CapabilityHandler,
  context: CapabilityAuthorizationContext,
): Promise<boolean> {
  if (verifyCapabilityTarget(context.target, await dueWorkTime(tx))) return false;
  if (
    !verifyCapabilitySignature(context.target) ||
    handler.opensModal ||
    !handler.authorizeExpiredReplay
  )
    throw new RoutingRefusal("invalid_capability");
  const authority = await handler.authorizeExpiredReplay(tx, context);
  if ("refused" in authority) throw new RoutingRefusal(authority.refused);
  return true;
}

export function capabilityActionKey(
  occurrence: Pick<NormalizedOccurrence, "accountId" | "provider" | "connectionKey">,
  target: IntegrationCapabilityTarget,
  actorUserId?: string,
): string {
  return createHash("sha256")
    .update(
      scopedKey(
        occurrence,
        actorUserId === undefined ? "action" : "action:actor:v1",
        JSON.stringify([
          target.kind,
          target.targetId,
          target.taskId ?? null,
          target.generation,
          ...(actorUserId === undefined ? [] : [actorUserId]),
        ]),
      ),
    )
    .digest("hex");
}

/** Retention-safe incoming occurrence: no stored sender is substituted on replay. */
function currentInbox(
  occurrence: NormalizedOccurrence,
  accessTarget: IntegrationAccessTarget,
  id: string,
  createdAt: Date,
): InboxOccurrence {
  return {
    ...occurrence,
    id,
    createdAt,
    accessTarget,
    eventType: occurrence.envelope.type,
    eventSubtype: occurrence.envelope.subtype ?? null,
    subjectKey: occurrence.subjectKey ?? null,
    conversationKey: occurrence.conversationKey ?? null,
    parentSubjectKey: occurrence.parentSubjectKey ?? null,
    subjectRevision: occurrence.subjectRevision ?? null,
    isDelete: occurrence.isDelete ?? false,
    reopenAuthority: occurrence.reopenAuthority ?? true,
    actor: occurrence.envelope.actor,
    capabilityTarget: occurrence.capabilityTarget ?? null,
    explicitTarget: occurrence.explicitTarget ?? null,
    attachments: occurrence.attachments ?? null,
    targetSubscriptionId: occurrence.targetSubscriptionId ?? null,
  };
}
function occurrenceFromInbox(inbox: InboxOccurrence): NormalizedOccurrence {
  return {
    ...inbox,
    subjectKey: inbox.subjectKey ?? undefined,
    conversationKey: inbox.conversationKey ?? undefined,
    parentSubjectKey: inbox.parentSubjectKey ?? undefined,
    subjectRevision: inbox.subjectRevision ?? undefined,
    capabilityTarget: inbox.capabilityTarget ?? undefined,
    explicitTarget: inbox.explicitTarget ?? undefined,
    attachments: inbox.attachments ?? undefined,
    targetSubscriptionId: inbox.targetSubscriptionId ?? undefined,
  };
}

/** Resolve current identity without treating retained uncUserId attribution as authority. */
async function effectiveActor(
  tx: Tx,
  inbox: InboxOccurrence,
  machineUserId?: string,
  lock = false,
): Promise<Readonly<IntegrationActor>> {
  const actor = inbox.actor;
  if (actor.isBot && !actor.machine) throw new RoutingRefusal("context_only");
  const provider = getIntegrationProvider(inbox.provider);
  const userId = actor.machine
    ? machineUserId
    : provider.resolveSender
      ? (narrowSenderResolution(await provider.resolveSender(tx, inbox, { lock })) ?? undefined)
      : actor.uncUserId;
  if (!actor.machine && (!userId || (actor.uncUserId && actor.uncUserId !== userId)))
    throw new RoutingRefusal("context_only");
  return Object.freeze({ ...actor, ...(userId ? { uncUserId: userId } : {}) });
}

/** Both live execution and duplicate reads discover and fence the same signed target. */
async function preparePress(tx: Tx, inbox: InboxOccurrence) {
  const target = inbox.capabilityTarget ? Object.freeze({ ...inbox.capabilityTarget }) : null;
  if (!target || !verifyCapabilitySignature(target)) throw new RoutingRefusal("invalid_capability");
  const handler = getCapabilityHandler(target.kind);
  if (!handler) throw new RoutingRefusal("unknown_capability");
  if (!verifyCapabilityTarget(target, await dueWorkTime(tx)) && !handler.authorizeExpiredReplay)
    throw new RoutingRefusal("invalid_capability");
  const [task] = target.taskId
    ? await tx.select().from(tasks).where(eq(tasks.id, target.taskId)).limit(1)
    : [];
  if (target.taskId && !task) throw new RoutingRefusal("target_missing");
  let lockedTask = task;
  const actor = await effectiveActor(tx, inbox, task?.createdBy);
  const effectiveInbox = { ...withEffectiveActor(inbox, actor), capabilityTarget: target };
  const occurrence = occurrenceFromInbox(effectiveInbox);
  const context: CapabilityAuthorizationContext = {
    occurrence,
    target,
    actor,
    taskGoalTaskId: task?.goalTaskId ?? null,
  };
  await authorizePressDeadline(tx, handler, context);
  const preparation = (await handler.prepare?.(tx, context)) ?? {};
  try {
    await preparation.beforeAuthority?.(tx);
  } catch (error) {
    if (error instanceof NormalWorkPreparationChangedError)
      throw new RoutingRetry("publication_participants_changed");
    throw error;
  }
  await lockRoutingAccountPrefix(tx, [inbox.accountId]);
  if ((await assertAccountDeletionAuthorityHeld(tx, inbox.accountId)).deletionStartedAt !== null)
    throw new RoutingRefusal("account_is_being_deleted");
  const channels = prepareCapabilityChannels(
    tx,
    context,
    preparation,
    effectiveInbox,
    task ?? null,
  );
  await lockRoutingAuthorityFences(tx, [
    ...(task
      ? [
          {
            identity: destinationAuthorityIdentity({
              inbox: effectiveInbox,
              projectId: task.projectId,
              stage: "capability",
            }),
            async acquire(fenceTx: Tx) {
              const access = await lockDestinationAccess(fenceTx, {
                inbox: effectiveInbox,
                projectId: task.projectId,
                stage: "capability",
              });
              if ("refused" in access) throw new RoutingRefusal(access.refused);
            },
          },
        ]
      : []),
    ...(preparation.fences ?? []),
    ...channels.fences,
  ]);
  try {
    await preparation.prelock?.(tx);
  } catch (error) {
    if (error instanceof NormalWorkPreparationChangedError)
      throw new RoutingRetry("publication_participants_changed");
    throw error;
  }
  // Mapping/member locks follow provider authority, and remain held through execution.
  const current = await effectiveActor(tx, inbox, task?.createdBy, true);
  if (current.uncUserId !== actor.uncUserId) throw new RoutingRefusal("context_only");
  if (task) {
    if (
      !actor.uncUserId ||
      !(await isEligibleUncUser(tx, {
        accountId: inbox.accountId,
        projectId: task.projectId,
        userId: actor.uncUserId,
      }))
    )
      throw new RoutingRefusal(actor.machine ? "principal_ineligible" : "context_only");
    markTaskOwnerAcquisition(tx, task.id);
    const [locked] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, task.id), eq(tasks.projectId, task.projectId)))
      .for(TASK_ROW_LOCK);
    if (!locked) throw new RoutingRefusal("target_missing");
    if (locked.createdBy !== task.createdBy) throw new RoutingRefusal("context_only");
    if (preparation.closeChannelIds?.length)
      await tx.select().from(taskStates).where(eq(taskStates.taskId, locked.id)).for("update");
    lockedTask = locked;
  } else if (!actor.machine) {
    const [member] = actor.uncUserId
      ? await tx
          .select({ id: members.id })
          .from(members)
          .where(
            and(eq(members.organizationId, inbox.accountId), eq(members.userId, actor.uncUserId)),
          )
          .for("share")
      : [];
    if (!member) throw new RoutingRefusal("context_only");
  }
  if (handler.actorScoped && !actor.uncUserId) throw new RoutingRefusal("context_only");
  const actionKey = capabilityActionKey(
    inbox,
    target,
    handler.actorScoped ? actor.uncUserId : undefined,
  );
  await channels.checkTargets();
  return { handler, context, channels, inbox: effectiveInbox, actionKey, task: lockedTask };
}

async function replayResult(
  tx: Tx,
  handler: CapabilityHandler,
  context: CapabilityAuthorizationContext,
  result: JsonValue | null,
): Promise<JsonValue> {
  return handler.opensModal && handler.replayResult
    ? jsonValueSchema.parse(await handler.replayResult(tx, context, result))
    : result;
}

/** Replay authority belongs to the incoming presser, including after payload retention. */
export async function authorizeCapabilityReplay(
  tx: Tx,
  input: {
    occurrence: NormalizedOccurrence;
    receipt: typeof integrationReceipts.$inferSelect;
    inbox: InboxOccurrence | null;
    accessTarget: IntegrationAccessTarget;
  },
): Promise<AuthorityCheck & { actionResult?: JsonValue }> {
  try {
    const incoming = currentInbox(
      input.occurrence,
      input.accessTarget,
      input.inbox?.id ?? input.receipt.id,
      input.receipt.createdAt,
    );
    // For the same provider sender a retained mapping snapshot detects remapping.
    if (
      input.inbox?.actor.providerUserId === incoming.actor.providerUserId &&
      input.inbox.actor.uncUserId
    )
      incoming.actor = { ...incoming.actor, uncUserId: input.inbox.actor.uncUserId };
    const prepared = await preparePress(tx, incoming);
    const { handler, context, actionKey } = prepared;
    const retainedTarget = input.inbox?.capabilityTarget;
    const expectedKey =
      input.receipt.actionKey ??
      (retainedTarget
        ? capabilityActionKey(
            input.inbox ?? incoming,
            retainedTarget,
            handler.actorScoped ? input.inbox?.actor.uncUserId : undefined,
          )
        : null);
    if (expectedKey !== actionKey) return { refused: "invalid_capability" };
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${actionKey}, 0))`);
    const expired = await authorizePressDeadline(tx, handler, context);
    const [applied] = await tx
      .select()
      .from(integrationReceipts)
      .where(eq(integrationReceipts.actionKey, actionKey))
      .limit(1);
    if (
      (expired && applied?.decision !== "action") ||
      (input.receipt.decision === "action" && !applied)
    )
      return { refused: "invalid_capability" };
    const authority = await handler.authorize(tx, context, {
      mode: applied ? "replay" : "execute",
    });
    if ("refused" in authority || !applied) return authority;
    return {
      ...authority,
      actionResult: await replayResult(tx, handler, context, applied.actionResult),
    };
  } catch (error) {
    if (error instanceof RoutingRefusal) return { refused: error.reason };
    throw error;
  }
}

export const routeCapabilityPress: RoutingStageHook = async (db, routing) => {
  const publishers: (() => Promise<void>)[] = [];
  let rollback: ((error: Error) => Promise<AuthorityCheck | undefined>) | undefined;
  try {
    await db.transaction(async (tx) => {
      const prepared = await preparePress(tx, routing.inbox);
      const { handler, context, inbox, actionKey, task } = prepared;
      if (task) {
        routing.delivery.destinationProjectId = task.projectId;
        const actor = await authorizeRoutingActor(
          tx,
          inbox,
          task.projectId,
          task.createdBy,
          routing.witness,
        );
        if ("refused" in actor) throw new RoutingRefusal(actor.refused);
      }
      const live = await lockRoutingDelivery(tx, routing.delivery);
      const { receiptId } = live;
      if (!receiptId) throw new RoutingRefusal("receipt_expired");
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${actionKey}, 0))`);
      const expired = await authorizePressDeadline(tx, handler, context);
      const [applied] = await tx
        .select()
        .from(integrationReceipts)
        .where(eq(integrationReceipts.actionKey, actionKey));
      if (expired && applied?.decision !== "action") throw new RoutingRefusal("invalid_capability");
      const authority = await handler.authorize(tx, context, {
        mode: applied ? "replay" : "execute",
      });
      if ("refused" in authority) throw new RoutingRefusal(authority.refused);
      if (applied) {
        await settleRoutingDelivery(tx, live, "action", "already_applied", {
          taskId: applied.taskId,
        });
        await tx
          .update(integrationReceipts)
          .set({ actionResult: await replayResult(tx, handler, context, applied.actionResult) })
          .where(eq(integrationReceipts.id, receiptId));
        return;
      }
      const channelAuthorization = await prepared.channels.authorize(live, routing.witness);
      await tx
        .update(integrationReceipts)
        .set({ actionKey })
        .where(eq(integrationReceipts.id, receiptId));
      const active = { value: true };
      let result: JsonValue;
      try {
        result = jsonValueSchema.parse(
          await handler.execute(tx, {
            ...context,
            inbox,
            deliveryId: live.id,
            channels: prepared.channels.operations(live, channelAuthorization, active),
            review: prepared.channels.review(active),
            afterCommit(publish) {
              if (!active.value) throw new Error("capability_execution_inactive");
              publishers.push(() => publish(db));
            },
          }),
        );
      } catch (error) {
        if (handler.afterRollback)
          rollback = (failure) =>
            handler.afterRollback?.(db, context, failure) ?? Promise.resolve(undefined);
        throw error;
      } finally {
        active.value = false;
      }
      await settleRoutingDelivery(tx, live, "action", null, {
        taskId: context.target.taskId ?? null,
      });
      await tx
        .update(integrationReceipts)
        .set({ actionResult: result })
        .where(eq(integrationReceipts.id, receiptId));
      if (handler.postcommit)
        publishers.push(() => handler.postcommit?.(db, context, result) ?? Promise.resolve());
    });
  } catch (error) {
    if (rollback && error instanceof Error) {
      const resolution = await rollback(error);
      if (resolution && "refused" in resolution) throw new RoutingRefusal(resolution.refused);
    }
    throw error;
  }
  for (const publish of publishers) {
    try {
      await publish();
    } catch (error) {
      console.warn("Capability postcommit publication failed", {
        errorClass: error instanceof Error ? "Error" : "NonError",
      });
    }
  }
  return true;
};

const reviewBrand: unique symbol = Symbol("capability-review");
export interface CapabilityReviewAuthority {
  readonly [reviewBrand]: true;
}
const reviews = new WeakMap<
  CapabilityReviewAuthority,
  { tx: Tx; context: CapabilityAuthorizationContext; active: { value: boolean } }
>();

export function assertCapabilityReviewAuthority(
  tx: Tx,
  proof: CapabilityReviewAuthority,
  expected: { taskId: string; targetId: string; generation: number; userId: string },
): void {
  const held = reviews.get(proof);
  if (
    !held ||
    !held.active.value ||
    held.tx !== tx ||
    held.context.target.taskId !== expected.taskId ||
    held.context.target.targetId !== expected.targetId ||
    held.context.target.generation !== expected.generation ||
    held.context.actor.uncUserId !== expected.userId
  )
    throw new Error("capability_review_authority_missing");
}

interface PreparedHumanDestinations {
  projectId: string;
  userId: string;
  providerUserId: string;
  logicalKeys: ReadonlySet<string>;
}
const preparedHumans = new WeakMap<Tx, WeakMap<InboxOccurrence, PreparedHumanDestinations>>();
/** Only dispatcher-prepared, same-transaction presses may attach an owner DM away from their origin. */
export function isPreparedHumanCapabilityDestination(
  tx: Tx,
  input: InboxChannelDestinationInput,
): boolean {
  const scope = preparedHumans.get(tx)?.get(input.inbox);
  return Boolean(
    scope &&
    input.stage === "human_breakout" &&
    !input.actor.machine &&
    input.inbox.eventClass === "capability_press" &&
    input.accountId === input.inbox.accountId &&
    input.projectId === scope.projectId &&
    input.actor.uncUserId === scope.userId &&
    input.actor.providerUserId === scope.providerUserId &&
    scope.logicalKeys.has(channelLogicalKey(input.channel)),
  );
}

interface AuthorizedChannels {
  source: RoutingSourceAuthorization | null;
  destinations: readonly TaskChannelDestinationProof[];
}

export interface CapabilityChannelOperations {
  /** Index names a destination declared by this handler's read-only preparation. */
  attach(index: number): ReturnType<typeof attachTaskChannel>;
  close(channelId: string, reason: string, successorChannelId?: string): Promise<void>;
}

/** Prepared destination proofs remain local to this transaction and signed action. */
function prepareCapabilityChannels(
  tx: Tx,
  context: CapabilityAuthorizationContext,
  preparation: CapabilityPreparation,
  inbox: InboxOccurrence,
  task: RoutingTask | null,
) {
  if (
    !task &&
    (preparation.attachments?.length || preparation.closeChannelIds?.length || preparation.review)
  )
    throw new RoutingRefusal("target_missing");
  if (!context.actor.machine && context.actor.uncUserId && task) {
    const inboxes =
      preparedHumans.get(tx) ?? new WeakMap<InboxOccurrence, PreparedHumanDestinations>();
    inboxes.set(inbox, {
      projectId: task.projectId,
      userId: context.actor.uncUserId,
      providerUserId: context.actor.providerUserId,
      logicalKeys: new Set(
        (preparation.attachments ?? []).map(({ channel }) => channelLogicalKey(channel)),
      ),
    });
    preparedHumans.set(tx, inboxes);
  }
  const destinations = prepareTaskChannelDestinations(
    (preparation.attachments ?? []).map(({ channel }) => ({
      accountId: inbox.accountId,
      projectId: task?.projectId ?? "",
      channel,
      inbox,
      actor: context.actor,
      stage: "human_breakout" as const,
    })),
  );
  return {
    fences: destinations.fences,
    async checkTargets() {
      if (!task) return [];
      const proofs = resolveTaskChannelDestinations(tx, destinations);
      for (const proof of proofs) {
        const destination = readTaskChannelDestination(tx, task.projectId, proof);
        if (
          destination.destination.privacy !== "private" ||
          destination.destination.ownerUserId !== context.actor.uncUserId
        )
          throw new RoutingRefusal("target_unauthorized");
      }
      for (const channelId of preparation.closeChannelIds ?? []) {
        const [channel] = await tx
          .select()
          .from(taskChannels)
          .where(and(eq(taskChannels.id, channelId), eq(taskChannels.taskId, task.id)))
          .for("share");
        if (
          !channel ||
          !channel.side ||
          channel.privacy !== "private" ||
          channel.ownerUserId !== context.actor.uncUserId
        )
          throw new RoutingRefusal("target_unauthorized");
      }
      const origin = await lockRoutingSourceChannel(tx, task.id, { inbox });
      if (
        origin?.status === "closed" ||
        (origin?.privacy === "private" && origin.ownerUserId !== context.actor.uncUserId)
      )
        throw new RoutingRefusal("target_unauthorized");
      return proofs;
    },
    async authorize(
      delivery: InboxDelivery,
      witness: JsonValue | null,
    ): Promise<AuthorizedChannels> {
      if (!task) return { source: null, destinations: [] };
      const proofs = await this.checkTargets();
      const source = await resolveRoutingSourceAuthorization(
        tx,
        { inbox, delivery, witness },
        task,
      );
      return { source, destinations: proofs };
    },
    operations(
      delivery: InboxDelivery,
      authorization: AuthorizedChannels,
      active: { value: boolean },
    ): CapabilityChannelOperations {
      const assertActive = async () => {
        if (!active.value || !verifyCapabilityTarget(context.target, await dueWorkTime(tx)))
          throw new RoutingRefusal("invalid_capability");
      };
      const attachedIds = new Set<string>();
      return Object.freeze({
        async attach(index: number) {
          await assertActive();
          const input = preparation.attachments?.[index];
          const destination =
            task && input
              ? authorization.destinations.find(
                  (proof) =>
                    readTaskChannelDestination(tx, task.projectId, proof).logicalKey ===
                    channelLogicalKey(input.channel),
                )
              : undefined;
          if (!task || !authorization.source || !destination || !input)
            throw new RoutingRefusal("target_unauthorized");
          const attached = await attachTaskChannel(
            tx,
            createTaskChannelAttachmentProof(tx, {
              task,
              inbox,
              loopRevisionId: input.loopRevisionId,
              authorization: { proof: authorization.source, deliveryId: delivery.id },
              destination,
            }),
            { side: true, recipientAgentId: input.recipientAgentId },
          );
          if (attached.created) await announceChannelAttached(tx, task, attached.channelId);
          attachedIds.add(attached.channelId);
          return attached;
        },
        async close(channelId: string, reason: string, successorChannelId?: string) {
          await assertActive();
          if (!task || !preparation.closeChannelIds?.includes(channelId))
            throw new RoutingRefusal("target_unauthorized");
          if (successorChannelId && !attachedIds.has(successorChannelId))
            throw new RoutingRefusal("target_unauthorized");
          await closeTaskChannel(tx, channelId, reason, successorChannelId);
        },
      });
    },
    review(active: { value: boolean }): CapabilityReviewAuthority | null {
      if (!preparation.review || !task || !active.value) return null;
      const proof: CapabilityReviewAuthority = Object.freeze({ [reviewBrand]: true as const });
      reviews.set(proof, { tx, context, active });
      return proof;
    },
  };
}
