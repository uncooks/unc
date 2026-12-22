import { isDeepStrictEqual } from "node:util";
import { and, asc, eq, inArray, or } from "drizzle-orm";
import { taskChannels, taskSubscriptions } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import {
  readTaskChannelDestination,
  type CheckedTaskChannelDestination,
  type TaskChannelDestinationProof,
} from "./channel-destinations";
import { channelLogicalKey, matchesTaskChannel, taskChannelIdentity } from "./channel-identity";
import { authorizeRoutingActor, withEffectiveActor } from "./eligibility";
import type { RoutingStageContext } from "./processor";
import type { JsonValue } from "@/lib/json-value";
import type { ChannelSpec } from "@/server/db/json-types";
import { notifyTaskChannelLifecycle } from "./registry";
import { getIntegrationProvider, type InboxOccurrence, type RoutingTask } from "./registry";
import { RoutingRefusal } from "./settlement";
import { RoutingRetry } from "./settlement-errors";
import { privateChannelAccessSpec } from "./private-access";
import type { PrivateChannelAccessTarget, ResolvedChannelDestination } from "./registry";
import { frozenForgeDestination, remoteRoutingEvidence } from "../forge/remote-routing";
import { verifyRetainedForgeRoutingOrigin } from "../forge/remote-routing-owner";

/** The source channel's current privacy and owner remain fenced through the input write. */
export async function lockRoutingSourceChannel(
  tx: Tx,
  taskId: string,
  source: { channelId?: string | null; inbox?: InboxOccurrence },
) {
  const trigger = source.inbox
    ? getIntegrationProvider(source.inbox.provider).deriveTriggerChannel?.(source.inbox)
    : null;
  const identity = source.channelId
    ? eq(taskChannels.id, source.channelId)
    : source.channelId === undefined && trigger
      ? taskChannelIdentity(trigger)
      : null;
  if (!identity) return null;
  const [channel] = await tx
    .select()
    .from(taskChannels)
    .where(and(eq(taskChannels.taskId, taskId), identity))
    .for("share");
  if (source.channelId && !channel) throw new RoutingRetry("holder_changed");
  return channel ?? null;
}

export interface RoutingSourceActor {
  inbox: InboxOccurrence;
  witness: JsonValue | null;
  stagingAuthority?: JsonValue | null;
}
const stagedSources = new WeakMap<InboxOccurrence, RoutingSourceActor>();
export class StagedSenderIneligible extends RoutingRetry {}
export function rememberStagedRoutingSource(inbox: InboxOccurrence, staged: RoutingSourceActor) {
  stagedSources.set(inbox, staged);
}
export function stagedRoutingSource(inbox: InboxOccurrence) {
  return stagedSources.get(inbox);
}

const sourceAuthorizationBrand: unique symbol = Symbol("routing-source-authorization");
/** Transaction-local capability: only the locked source resolver can mint one. */
export interface RoutingSourceAuthorization {
  readonly [sourceAuthorizationBrand]: true;
}
const proofs = new WeakMap<
  RoutingSourceAuthorization,
  { tx: Tx; taskId: string; deliveryId: string; channelIds: string[] }
>();
export function assertRoutingSourceAuthorization(
  tx: Tx,
  taskId: string,
  deliveryId: string,
  proof: RoutingSourceAuthorization,
): void {
  const scope = proofs.get(proof);
  if (scope?.tx !== tx || scope.taskId !== taskId || scope.deliveryId !== deliveryId)
    throw new Error("routing_source_authorization_missing");
}

export function routingSourceChannelIds(
  tx: Tx,
  taskId: string,
  deliveryId: string,
  proof: RoutingSourceAuthorization,
): string[] {
  assertRoutingSourceAuthorization(tx, taskId, deliveryId, proof);
  return [...(proofs.get(proof)?.channelIds ?? [])];
}

type RoutingSourceContext = Pick<
  RoutingStageContext,
  "inbox" | "witness" | "delivery" | "selectionActor" | "selectionWitness"
>;

async function authorizePrivateSourceOwners(
  tx: Tx,
  context: RoutingSourceContext,
  task: Pick<RoutingTask, "projectId" | "createdBy">,
  sources: readonly { ownerUserId: string | null; target: PrivateChannelAccessTarget }[],
  selectors: RoutingSourceActor[] = [],
  machineUserId = task.createdBy,
): Promise<void> {
  for (const { ownerUserId, target } of sources) {
    const staged = stagedSources.get(context.inbox);
    const selectorActor = context.delivery.decisionActivation?.actor ?? context.selectionActor;
    const selector = selectorActor
      ? {
          inbox: withEffectiveActor(context.inbox, selectorActor),
          witness: context.selectionWitness ?? selectors[0]?.witness ?? null,
        }
      : null;
    for (const actor of [
      context,
      ...selectors,
      ...(selector ? [selector] : []),
      ...(staged ? [staged] : []),
    ]) {
      const principal = await authorizeRoutingActor(
        tx,
        actor.inbox,
        task.projectId,
        machineUserId,
        actor.witness,
        ownerUserId,
        "origin" in target ? { ...target, inbox: actor.inbox } : target,
      );
      if ("refused" in principal) {
        if (actor === staged) throw new StagedSenderIneligible("staged_sender_ineligible");
        throw new RoutingRefusal(principal.refused);
      }
    }
  }
}

/** Owner-only private origins retain the default equality predicate in read-only previews. */
export function privateRoutingSourceOwners(
  inbox: InboxOccurrence,
  destinations: readonly CheckedTaskChannelDestination[],
): string[] {
  return privateRoutingSources(inbox, destinations)
    .filter((source) => !privateChannelAccessSpec(source.target))
    .map((source) => source.ownerUserId);
}
export function privateRoutingSources(
  inbox: InboxOccurrence,
  destinations: readonly CheckedTaskChannelDestination[],
): { ownerUserId: string; target: PrivateChannelAccessTarget }[] {
  const origin = getIntegrationProvider(inbox.provider).deriveTriggerChannel?.(inbox);
  if (!origin) return [];
  const logicalKey = channelLogicalKey(origin);
  return destinations.flatMap((scope) =>
    channelLogicalKey(scope.channel) === logicalKey && scope.destination.privacy === "private"
      ? [{ ownerUserId: scope.destination.ownerUserId, target: { origin, inbox } }]
      : [],
  );
}

/** Authorize a private origin before any task/channel/input write, including its first attachment. */
export async function authorizeResolvedRoutingSource(
  tx: Tx,
  context: RoutingSourceContext,
  task: Pick<RoutingTask, "projectId" | "createdBy">,
  proofs: readonly TaskChannelDestinationProof[],
  machineUserId = task.createdBy,
): Promise<void> {
  const sources = privateRoutingSources(
    context.inbox,
    proofs.map((proof) => readTaskChannelDestination(tx, task.projectId, proof)),
  );
  await authorizePrivateSourceOwners(tx, context, task, sources, [], machineUserId);
}

// A second source check in this transaction may see the just-reconciled row.
// Keep the proof tied to the exact write and occurrence, not merely its logical key.
const privateSourceTransitions = new WeakMap<
  Tx,
  Map<
    string,
    {
      channel: typeof taskChannels.$inferSelect;
      deliveryId: string;
      inbox: InboxOccurrence;
      origin: ChannelSpec;
    }
  >
>();

/** Resolves a locked private source, or explicitly proves that there is no private source. */
export async function resolveRoutingSourceAuthorization(
  tx: Tx,
  context: Pick<
    RoutingStageContext,
    "inbox" | "witness" | "delivery" | "selectionActor" | "selectionWitness"
  >,
  task: RoutingTask,
  source: { channelId?: string | null; channelIds?: string[]; inbox?: InboxOccurrence } = {
    inbox: context.inbox,
  },
  selectors: RoutingSourceActor[] = [],
  machineUserId = task.createdBy,
): Promise<RoutingSourceAuthorization> {
  const sourceInbox = source.inbox ?? context.inbox;
  const trigger = getIntegrationProvider(sourceInbox.provider).deriveTriggerChannel?.(sourceInbox);
  const channel = await lockRoutingSourceChannel(tx, task.id, source);
  const origin = await lockRoutingSourceChannel(tx, task.id, { inbox: sourceInbox });
  const claims = sourceInbox.routingKeys.length
    ? await tx
        .select({ channelId: taskSubscriptions.channelId })
        .from(taskSubscriptions)
        .where(
          and(
            eq(taskSubscriptions.taskId, task.id),
            eq(taskSubscriptions.accountId, sourceInbox.accountId),
            or(
              ...sourceInbox.routingKeys.map((key) =>
                and(eq(taskSubscriptions.keyScope, key.scope), eq(taskSubscriptions.key, key.key)),
              ),
            ),
          ),
        )
    : [];
  const ids = [
    ...new Set(
      [
        channel?.id,
        origin?.id,
        ...(source.channelIds ?? []),
        ...claims.map((c) => c.channelId),
      ].filter((id): id is string => Boolean(id)),
    ),
  ].sort();
  const channels = ids.length
    ? await tx
        .select()
        .from(taskChannels)
        .where(and(eq(taskChannels.taskId, task.id), inArray(taskChannels.id, ids)))
        .orderBy(asc(taskChannels.id))
        .for("share")
    : [];
  if (channels.length !== ids.length) throw new RoutingRefusal("context_only");
  const triggerKind =
    trigger && getIntegrationProvider(trigger.provider).channelKinds?.[trigger.kind];
  if (
    trigger &&
    sourceInbox.parentSubjectKey &&
    (sourceInbox.eventClass === "fresh" || sourceInbox.eventClass === "input_mutation") &&
    triggerKind?.requiresBoundContinuationSource &&
    (claims.length > 0 || task.integrationOriginChannelKey !== channelLogicalKey(trigger))
  ) {
    // Root confirmation can retain a creation key. Match only this occurrence's claimed surface.
    const bound = channels.find((candidate) => {
      const kind = getIntegrationProvider(candidate.provider).channelKinds?.[candidate.kind];
      return (
        candidate.provider === sourceInbox.provider &&
        sourceInbox.conversationKey &&
        kind?.connectionKey(candidate.coordinates) === sourceInbox.connectionKey &&
        kind.conversationKey(candidate.coordinates) === sourceInbox.conversationKey
      );
    });
    if (bound?.status !== "active") throw new RoutingRefusal("source_channel_unavailable");
  }

  let accessUpdate:
    | {
        channelId: string;
        before: typeof taskChannels.$inferSelect;
        origin: ChannelSpec;
        destination: Extract<ResolvedChannelDestination, { privacy: "private" }>;
      }
    | undefined;
  if (trigger && triggerKind?.privateAccess) {
    const existing = channels.find(
      (candidate) => candidate.privacy === "public" && matchesTaskChannel(candidate, trigger),
    );
    if (existing) {
      // A verified migrated origin retains its channel identity. Only its exact
      // incoming remote can prove current public access, not the scalar default.
      const remote = remoteRoutingEvidence(context.inbox);
      const migrated =
        remote &&
        context.inbox.eventClass === "input_mutation" &&
        !remoteRoutingEvidence(sourceInbox);
      const retainedRemote = migrated && frozenForgeDestination(remote, task.projectId);
      const destinationInbox = migrated ? context.inbox : sourceInbox;
      const destinationTrigger = migrated
        ? getIntegrationProvider(destinationInbox.provider).deriveTriggerChannel?.(destinationInbox)
        : trigger;
      if (
        !destinationTrigger ||
        (migrated &&
          (!retainedRemote ||
            !sourceInbox.subjectKey ||
            sourceInbox.subjectKey !== destinationInbox.subjectKey ||
            channelLogicalKey(destinationTrigger) !== channelLogicalKey(trigger) ||
            !(await verifyRetainedForgeRoutingOrigin(tx, remote.authority, {
              accessTarget: sourceInbox.accessTarget,
              connectionKey: sourceInbox.connectionKey,
              projectId: task.projectId,
              remoteId: retainedRemote.anchor.remoteId,
            }))))
      )
        throw new RoutingRefusal("source_channel_unavailable");
      const destination = await triggerKind.resolveDestination(tx, {
        accountId: sourceInbox.accountId,
        projectId: task.projectId,
        channel: destinationTrigger,
        actor: destinationInbox.actor,
        inbox: destinationInbox,
        stage: "followup",
      });
      if ("refused" in destination) throw new RoutingRefusal(destination.refused);
      if (destination.privacy === "private") {
        if (migrated || existing.status === "closed")
          throw new RoutingRefusal("source_channel_unavailable");
        if (
          !destination.ownerUserId ||
          channelLogicalKey({
            ...trigger,
            destination: destination.coordinates ?? trigger.destination,
          }) !== channelLogicalKey(trigger)
        )
          throw new RoutingRefusal("channel_destination_changed");
        accessUpdate = { channelId: existing.id, before: existing, origin: trigger, destination };
      }
    }
  }
  await authorizePrivateSourceOwners(
    tx,
    context,
    task,
    [
      ...channels
        .filter((channel) => channel.privacy === "private")
        .map((channel) => {
          const transition = privateSourceTransitions.get(tx)?.get(channel.id);
          const matchesTransition =
            transition &&
            transition.deliveryId === context.delivery.id &&
            transition.inbox === sourceInbox &&
            isDeepStrictEqual(channel, transition.channel) &&
            isDeepStrictEqual(trigger, transition.origin);
          return {
            ownerUserId: channel.ownerUserId,
            target:
              trigger &&
              channel.logicalKey === channelLogicalKey(trigger) &&
              (matchesTransition || isDeepStrictEqual(channel.coordinates, trigger.destination))
                ? { origin: trigger, inbox: sourceInbox }
                : { channel },
          };
        }),
      ...(accessUpdate
        ? [
            {
              ownerUserId: accessUpdate.destination.ownerUserId,
              target: { origin: accessUpdate.origin, inbox: sourceInbox },
            },
          ]
        : []),
    ],
    selectors,
    machineUserId,
  );
  if (accessUpdate) {
    // Channel access follows the authenticated source; task visibility and Result routes are independent.
    const [updated] = await tx
      .update(taskChannels)
      .set({
        privacy: accessUpdate.destination.privacy,
        ownerUserId: accessUpdate.destination.ownerUserId,
        coordinates: accessUpdate.destination.coordinates ?? accessUpdate.origin.destination,
        accessRevision: accessUpdate.destination.accessRevision,
        bindingRevision: accessUpdate.destination.bindingRevision,
      })
      .where(and(eq(taskChannels.id, accessUpdate.channelId), eq(taskChannels.privacy, "public")))
      .returning();
    if (!updated) throw new RoutingRefusal("channel_destination_changed");
    const transition = {
      channel: updated,
      deliveryId: context.delivery.id,
      inbox: sourceInbox,
      origin: accessUpdate.origin,
    };
    const transitions = privateSourceTransitions.get(tx);
    if (transitions) transitions.set(updated.id, transition);
    else privateSourceTransitions.set(tx, new Map([[updated.id, transition]]));
    await notifyTaskChannelLifecycle(tx, {
      reason: "rebind",
      taskId: task.id,
      before: accessUpdate.before,
      after: updated,
    });
  }
  const proof: RoutingSourceAuthorization = { [sourceAuthorizationBrand]: true };
  proofs.set(proof, { tx, taskId: task.id, deliveryId: context.delivery.id, channelIds: ids });
  return proof;
}
