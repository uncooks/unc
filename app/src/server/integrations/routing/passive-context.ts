import {
  lockRemoteRouting,
  readFrozenForgeOwner,
  routingSubjectNamespace,
} from "../forge/remote-routing";
import { readWakeBotPrincipal, canWakeTask, hasWakeBotCandidate } from "./wake-bots";
import { ownerMachineUserId } from "./owner-principal";
import { readRoutingProfile } from "./claim-profile";
import { and, eq, inArray } from "drizzle-orm";
import {
  integrationSubjects,
  integrationChannelContext,
  integrationInbox,
  projects,
  tasks,
  taskChannels,
} from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import type { PassiveChannelContextSubject } from "@/server/db/json-types";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { OwnerRoutingProfile } from "./owner-delivery";
import { lockProfileClaim } from "./owner-delivery";
import { deriveHolderKeys, routingKeyRank } from "./holder-keys";
import { findRoutingHolder, readRoutingClaimProfile } from "./claims";
import { lockTaskRoutingKeys } from "./claim-lifecycle";
import { isPassiveRoutingActor } from "./eligibility";
import { isAddressed } from "./address";
import { lockOriginalDestination, readSubject } from "./mutations";
import { resolveRoutingSourceAuthorization, routingSourceChannelIds } from "./source-channel";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import { classifySelfActivity } from "./self-activity";
import {
  readConfirmedRootInbox,
  readPendingRootDisposition,
  isRoutingRootEcho,
  isUnconfirmedRootClaim,
} from "./pending-root";
import { checkAuthorityTaskReuse } from "./access-fence";
import {
  lockRoutingDelivery,
  settleRoutingDelivery,
  RoutingRefusal,
  RoutingRetry,
} from "./settlement";
import { evaluateOwnerDisposition } from "./decision";
import { getIntegrationProvider, type InboxOccurrence, type InboxDelivery } from "./registry";
import type { RoutingStageContext } from "./processor";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import {
  appendChannelContext,
  boundedChannelContextText,
  readChannelContextSource,
} from "./channel-context";
import { lockIntegrationSubject } from "./subject-lock";
import { subjectChannelContext, subjectRoutingBasis } from "./subject-basis";
import { loadEffectiveInboxByDeliveryId } from "./occurrence-preparation";
import { senderLinkUnavailableReason } from "./sender-linking";

/** Same ranked, accepted frozen profile as live claims; rejected fallback cannot grant context. */
export async function findOwnedChannelContextProfile(tx: Tx, inbox: InboxOccurrence) {
  const keys = await deriveHolderKeys(tx, inbox);
  const ranks = [...new Set(keys.map((key) => routingKeyRank(inbox, key.scope)))].sort(
    (a, b) => a - b,
  );
  for (const rank of ranks) {
    const claims = await findRoutingHolder(
      tx,
      keys.filter((key) => routingKeyRank(inbox, key.scope) === rank),
      inbox.accountId,
      inbox,
    );
    if (!claims.length) continue;
    const profile = await readRoutingClaimProfile(tx, inbox, claims, false);
    if (!profile || profile.rejectAcceptance || !profile.claim?.channelId) continue;
    return profile;
  }
  return null;
}

async function fencePassiveOwner(
  tx: Tx,
  context: RoutingStageContext,
  profile: OwnerRoutingProfile,
  passiveSubject = false,
) {
  const { inbox } = context;
  const access = await lockOriginalDestination(tx, {
    inbox,
    machineUserId: profile.task.createdBy,
    projectId: profile.task.projectId,
    subscriptionId: profile.claim?.projectSubscriptionId ?? profile.candidate?.subscriptionId,
    stage: "channel_context",
    deferPrincipal: true,
  });
  if ("refused" in access) throw new RoutingRefusal(access.refused);
  const reuse = await checkAuthorityTaskReuse(tx, inbox, profile.task);
  if ("refused" in reuse) throw new RoutingRefusal(reuse.refused);
  if (!passiveSubject && !(await isPassiveRoutingActor(tx, inbox, profile.task.projectId)))
    return null;
  const [owner] = await tx
    .select({ task: tasks })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(and(eq(tasks.id, profile.task.id), eq(projects.accountId, inbox.accountId)))
    .for(TASK_ROW_LOCK, { of: tasks });
  if (!owner || owner.task.projectId !== profile.task.projectId)
    throw new RoutingRefusal("owner_unauthorized");
  const delivery = await lockRoutingDelivery(tx, context.delivery);
  if (delivery.status === "settled") return null;
  await lockTaskRoutingKeys(tx, profile.task.id);
  const claim = await lockProfileClaim(tx, profile);
  const channelId = claim?.channelId ?? (passiveSubject ? profile.channelId : undefined);
  if (!channelId || profile.rejectAcceptance) return null;
  if (
    claim &&
    (claim.channelId !== profile.claim?.channelId ||
      !claim.acceptance.eventTypes.includes(inbox.eventType))
  )
    return null;
  if (!claim && !passiveSubject) return null;
  if (
    claim &&
    (isUnconfirmedRootClaim(claim) ||
      (claim.hardExpiresAt && claim.hardExpiresAt <= (await dueWorkTime(tx))))
  )
    return null;
  const state = await readTaskLifecycleState(tx, owner.task.id);
  if (!state || state.phase === "closed") return null;
  if (evaluateOwnerDisposition({ ...profile, claim }, state, false, false).kind !== "input")
    return null;
  const source = await resolveRoutingSourceAuthorization(tx, context, owner.task, {
    channelId,
    inbox,
  });
  const channel = await readChannelContextSource(tx, owner.task.id, inbox, channelId);
  if (
    !channel ||
    !routingSourceChannelIds(tx, owner.task.id, delivery.id, source).includes(channel.id)
  )
    return null;
  return { delivery, channel, task: owner.task };
}

/** Passive capture never invokes owner-input preparation, attachment, publication or dispatch. */
export async function tryRecordOwnedSourceContext(
  db: AppDb,
  context: RoutingStageContext,
  selected?: OwnerRoutingProfile,
) {
  const { inbox } = context;
  if (
    inbox.actor.machine ||
    (!inbox.actor.isBot && isAddressed(inbox)) ||
    inbox.envelope.ignoredReason
  )
    return false;
  return db.transaction(async (tx) => {
    await lockRemoteRouting(tx, inbox);
    const canonical = await readFrozenForgeOwner(tx, inbox);
    if (canonical && "refused" in canonical) throw new RoutingRefusal(canonical.refused);
    if (context.lateForgeOwnerTaskId && canonical?.taskId !== context.lateForgeOwnerTaskId)
      throw new RoutingRefusal("owner_changed");
    if ((await classifySelfActivity(tx, inbox)) || (await isRoutingRootEcho(tx, inbox)))
      return false;
    const profile = selected ?? (await findOwnedChannelContextProfile(tx, inbox));
    if (!profile?.claim?.channelId || profile.rejectAcceptance) return false;
    if (canonical && canonical.taskId !== profile.task.id)
      throw new RoutingRefusal("owner_changed");
    if (inbox.actor.isBot) {
      const active = await readWakeBotPrincipal(
        tx,
        profile.task.projectId,
        inbox,
        ownerMachineUserId(inbox, profile),
      );
      if (active && (await canWakeTask(tx, profile.task.id, inbox, active, context.delivery.id)))
        return false;
    }
    const owner = await fencePassiveOwner(tx, context, profile);
    if (!owner) return false;
    await appendChannelContext(tx, context, owner.task, owner.channel.id, profile.revision.id);
    await settleRoutingDelivery(tx, owner.delivery, "ignored", "context_only", {
      taskId: owner.task.id,
      destinationProjectId: owner.task.projectId,
      routingTrace: [
        ...owner.delivery.routingTrace,
        { step: "channel_context", reason: owner.channel.id },
      ],
    });
    return true;
  });
}

/** A mutation's original event type is adapter-authenticated, never a claim-acceptance guess. */
async function passiveMutationOriginal(tx: Tx, inbox: InboxOccurrence) {
  const slot = await readSubject(tx, inbox);
  const marker = slot && subjectChannelContext(slot);
  if (slot?.winningContent?.wakeBotInput === true) return null;
  if (marker)
    return {
      slot,
      marker,
      eventType: marker.originalEventType,
      actorId: marker.originalActorId,
      addressed: false,
    };
  const original = slot?.canonicalDeliveryId
    ? await loadEffectiveInboxByDeliveryId(tx, slot.canonicalDeliveryId)
    : undefined;
  if (original?.wakeBotAuthority) return null;
  if (original)
    return {
      slot,
      marker: null,
      eventType: original.eventType,
      actorId: original.actor.providerUserId,
      addressed: isAddressed(original),
    };
  const rows = await tx
    .select()
    .from(integrationInbox)
    .where(
      and(
        eq(integrationInbox.accountId, inbox.accountId),
        eq(integrationInbox.provider, inbox.provider),
        eq(integrationInbox.connectionKey, inbox.connectionKey),
        eq(integrationInbox.subjectKey, inbox.subjectKey ?? ""),
        inArray(integrationInbox.eventClass, ["fresh", "state_fact"]),
      ),
    )
    .limit(1);
  const eventType =
    rows[0]?.eventType ??
    getIntegrationProvider(inbox.provider).passiveContextOriginalEventType?.(inbox);
  return eventType
    ? {
        slot,
        marker: null,
        eventType,
        actorId: rows[0]?.actor.providerUserId ?? inbox.actor.providerUserId,
        addressed: rows[0] ? isAddressed(rows[0]) : false,
      }
    : null;
}

/** Reconcile passive subjects without replacing, removing or correcting a member's aggregate input. */
export async function routePassiveContextMutation(db: AppDb, context: RoutingStageContext) {
  const { inbox } = context;
  if (
    !inbox.subjectKey ||
    !inbox.subjectRevision ||
    inbox.actor.machine ||
    inbox.envelope.ignoredReason
  )
    return false;
  return db.transaction(async (tx) => {
    await lockRemoteRouting(tx, inbox);
    const canonical = await readFrozenForgeOwner(tx, inbox);
    if (canonical && "refused" in canonical) throw new RoutingRefusal(canonical.refused);
    const original = await passiveMutationOriginal(tx, inbox);
    if (!original || original.slot?.handoff === "awaiting_identity") return false;
    const effective: InboxOccurrence = {
      ...inbox,
      eventClass: "fresh",
      eventType: original.eventType,
      envelope: { ...inbox.envelope, type: original.eventType },
    };
    if (
      original.actorId !== inbox.actor.providerUserId ||
      (!original.marker && !inbox.actor.isBot && original.addressed)
    )
      return false;
    let profile: OwnerRoutingProfile | null = null;
    if (original.marker && original.slot.taskId) {
      const basis = subjectRoutingBasis(original.slot);
      const revision = await readRoutingProfile(tx, basis?.revisionId ?? null);
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, original.slot.taskId));
      if (revision && task)
        profile = {
          task,
          revision,
          channelId: original.marker.taskChannelId,
          followupRow: "replies",
        };
    } else profile = await findOwnedChannelContextProfile(tx, effective);
    if (!profile) {
      if (!original.marker) return false;
      const live = await lockRoutingDelivery(tx, context.delivery);
      await settleRoutingDelivery(tx, live, "ignored", "context_only", {
        taskId: original.slot.taskId ?? null,
      });
      return true;
    }
    if (
      original.marker &&
      original.marker.taskChannelId !== (profile.claim?.channelId ?? profile.channelId)
    )
      throw new RoutingRetry("subject_changed");
    if (canonical && canonical.taskId !== profile.task.id)
      throw new RoutingRefusal("owner_changed");
    const owner = await fencePassiveOwner(
      tx,
      { ...context, inbox: effective },
      profile,
      Boolean(original.marker),
    );
    if (!owner) {
      if (!original.marker) return false;
      const live = await lockRoutingDelivery(tx, context.delivery);
      await settleRoutingDelivery(tx, live, "ignored", "context_only", {
        taskId: original.slot.taskId ?? null,
      });
      return true;
    }
    await lockIntegrationSubject(tx, {
      ...inbox,
      connectionKey: routingSubjectNamespace(inbox),
      subjectKey: inbox.subjectKey ?? "",
    });
    await tx
      .select({ id: taskChannels.id })
      .from(taskChannels)
      .where(eq(taskChannels.id, owner.channel.id))
      .for("update");
    const slot = await readSubject(tx, inbox);
    if ((slot?.canonicalDeliveryId ?? null) !== (original.slot?.canonicalDeliveryId ?? null))
      throw new RoutingRetry("subject_changed");
    const marker = slot && subjectChannelContext(slot);
    if ((marker?.originalActorId ?? inbox.actor.providerUserId) !== inbox.actor.providerUserId)
      throw new RoutingRefusal("context_only");
    const event = getIntegrationProvider(inbox.provider).eventTypes[inbox.eventType];
    if (!event?.compareSubjectRevision) throw new RoutingRefusal("revision_comparator_missing");
    if (
      slot?.winningRevision &&
      event.compareSubjectRevision(inbox.subjectRevision ?? "", slot.winningRevision) <= 0
    ) {
      await settleRoutingDelivery(tx, owner.delivery, "ignored", "stale_revision", {
        taskId: owner.task.id,
      });
      return true;
    }
    const passive: PassiveChannelContextSubject = marker ?? {
      taskChannelId: owner.channel.id,
      originalActorId: inbox.actor.providerUserId,
      originalEventType: original.eventType,
      state: "pending",
    };
    const basis = slot && subjectRoutingBasis(slot);
    const bounded = boundedChannelContextText(inbox.envelope.text ?? "");
    const winningContent = {
      ...(passive.state === "pending" && !inbox.isDelete
        ? {
            text: bounded.text,
            channelContextText: {
              originalBytes: bounded.originalBytes,
              textTruncated: bounded.textTruncated,
            },
          }
        : {}),
      channelContext: { ...passive },
      routingBasis: basis
        ? { ...basis }
        : {
            revisionId: profile.revision.id,
            admittedAt: owner.delivery.admittedAt.toISOString(),
            sourceChannelId: owner.channel.id,
          },
    };
    await tx
      .insert(integrationSubjects)
      .values({
        accountId: inbox.accountId,
        provider: inbox.provider,
        connectionKey: routingSubjectNamespace(inbox),
        subjectKey: inbox.subjectKey ?? "",
        taskId: owner.task.id,
        winningRevision: inbox.subjectRevision,
        winningContent,
        tombstone: inbox.isDelete,
        reopenAuthority: false,
        handoff: "awaiting_original",
      })
      .onConflictDoUpdate({
        target: [
          integrationSubjects.accountId,
          integrationSubjects.provider,
          integrationSubjects.connectionKey,
          integrationSubjects.subjectKey,
        ],
        set: {
          winningRevision: inbox.subjectRevision,
          winningContent,
          tombstone: inbox.isDelete,
          reopenAuthority: false,
        },
      });
    if (passive.state === "pending") {
      const where = and(
        eq(integrationChannelContext.accountId, inbox.accountId),
        eq(integrationChannelContext.provider, inbox.provider),
        eq(integrationChannelContext.connectionKey, inbox.connectionKey),
        eq(integrationChannelContext.subjectKey, inbox.subjectKey ?? ""),
        eq(integrationChannelContext.taskChannelId, owner.channel.id),
      );
      if (inbox.isDelete) await tx.delete(integrationChannelContext).where(where);
      else
        await tx
          .update(integrationChannelContext)
          .set({
            ...bounded,
            subjectRevision: inbox.subjectRevision,
          })
          .where(where);
    }
    await settleRoutingDelivery(tx, owner.delivery, "ignored", "context_only", {
      taskId: owner.task.id,
      destinationProjectId: owner.task.projectId,
      appliedRevision: inbox.subjectRevision,
    });
    return true;
  });
}

/** Resolve bot parent provenance without opening a pending-root hold. */
export async function readPassiveBotInbox(
  tx: Tx,
  original: InboxOccurrence,
  delivery: InboxDelivery,
): Promise<InboxOccurrence | null> {
  const inbox = readConfirmedRootInbox(original, delivery);
  if (await isRoutingRootEcho(tx, inbox)) return inbox;
  const profile = await findOwnedChannelContextProfile(tx, inbox);
  if (profile && !isUnconfirmedRootClaim(profile.claim)) return inbox;
  if (!inbox.parentSubjectKey) return inbox;
  const parent = await readPendingRootDisposition(tx, inbox, delivery, profile?.claim?.key);
  return "resolved" in parent
    ? { ...inbox, parentSubjectKey: null, routingKeys: [parent.resolved] }
    : null;
}

/** Admit active project-scoped bot candidates before the terminal passive fallback. */
export async function routeExternalBot(db: AppDb, context: RoutingStageContext): Promise<boolean> {
  if (!context.inbox.actor.isBot || context.inbox.actor.machine) return false;
  let unsupportedMatch = false;
  if (context.inbox.eventClass === "input_mutation") {
    const canonical = await db.transaction(async (tx) => {
      const slot = await readSubject(tx, context.inbox);
      if (slot?.canonicalDeliveryId)
        return loadEffectiveInboxByDeliveryId(tx, slot.canonicalDeliveryId);
      return slot?.winningContent?.wakeBotInput === true
        ? {
            ...context.inbox,
            wakeBotAuthority: {
              entityId: null,
              sponsorUserId: null,
              projectId: null,
              deliveryId: context.delivery.id,
            },
          }
        : undefined;
    });
    if (canonical?.wakeBotAuthority) {
      context.inbox = { ...context.inbox, wakeBotAuthority: canonical.wakeBotAuthority };
      return false;
    }
    if (await routePassiveContextMutation(db, context)) return true;
  } else if (context.inbox.eventClass === "fresh" || context.inbox.eventClass === "state_fact") {
    const inbox = await db.transaction((tx) =>
      readPassiveBotInbox(tx, context.inbox, context.delivery),
    );
    if (inbox) {
      context.inbox = inbox;
      if (await db.transaction((tx) => isRoutingRootEcho(tx, inbox))) {
        await db.transaction(async (tx) => {
          const live = await lockRoutingDelivery(tx, context.delivery);
          await settleRoutingDelivery(tx, live, "ignored", "root_echo");
        });
        return true;
      }
      const eligibility = await db.transaction(async (tx) => {
        const profile = await findOwnedChannelContextProfile(tx, inbox);
        if (profile) {
          const principal = await readWakeBotPrincipal(
            tx,
            profile.task.projectId,
            inbox,
            ownerMachineUserId(inbox, profile),
          );
          return {
            active: Boolean(
              principal &&
              (await canWakeTask(tx, profile.task.id, inbox, principal, context.delivery.id)),
            ),
            unsupportedMatch: false,
          };
        }
        return hasWakeBotCandidate(
          tx,
          context.delivery,
          inbox,
          context.senderLinkingUnavailable ?? false,
        );
      });
      if (eligibility.active) return false;
      if (await tryRecordOwnedSourceContext(db, context)) return true;
      unsupportedMatch = eligibility.unsupportedMatch;
    }
  }
  await db.transaction(async (tx) => {
    const live = await lockRoutingDelivery(tx, context.delivery);
    await settleRoutingDelivery(
      tx,
      live,
      "ignored",
      unsupportedMatch ? senderLinkUnavailableReason : "bot_actor",
      {
        routingTrace: context.delivery.routingTrace,
      },
    );
  });
  return true;
}
