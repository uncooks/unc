import { z as proofSchema } from "zod";
import { checkHeldWriter, claimProof } from "../forge/held-route";
import { bindRetainedReply } from "../forge/reply-authority";
import { checkMailPosition, deferUnresolvedScalarPrefix } from "./owed-input";
import {
  checkFrozenForgeCandidateRoute,
  lockRemoteRouting,
  matchesFrozenForgeCandidate,
  prepareForgeRoutingWinner,
  readFrozenForgeOwner,
  remoteRoutingEvidence,
} from "../forge/remote-routing";
import { recordHumanTaskActionInEntityMutation } from "@/server/engine/human-task-action-boundary";
import { recordHumanTaskAction } from "@/server/engine/task-participants";
import {
  readWakeBotPrincipal,
  canWakeTask,
  claimWakeBotDelivery,
  WakeBotBudgetSpent,
} from "./wake-bots";
import { isAuthorizedAddress } from "./address";
import { tryRecordOwnedSourceContext } from "./passive-context";
import {
  readChannelContextSource,
  readPreviousChannelContext,
  consumePreviousChannelContext,
  lockChannelContextForDelivery,
  retainCarrierChannelContext,
} from "./channel-context";
import { renderDeliveryMessage } from "./message-render";
import { promoteIntegrationTaskTitle, publishIntegrationTaskTitles } from "./task-title";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import {
  attachRoutingHumanDocumentRefs,
  prepareRoutingHumanDocumentRefParticipants,
  lockRoutingHumanTaskRefAuthorities,
  lockRoutingHumanTaskRefOwners,
  type RoutingHumanDocumentRefs,
} from "./human-document-refs";
import { publishHumanTextAttachments } from "@/server/engine/human-text-attachments";
import { ownerMachineUserId } from "./owner-principal";
import { routingMessageTemplate } from "./claim-profile";
import { readRoutingTaskSnapshot } from "./task-snapshot";
import { hasTaskConditions, evaluateTaskConditions, usesTaskTemplate } from "./filter";
import type { JsonObject } from "@/lib/json-value";
import { routingSourceChannelIds } from "./source-channel";
import {
  listTaskChannelDescriptions,
  renderChannelAttachedBlock,
} from "@/server/engine/messages/channels";
import {
  evaluateOwnerDisposition,
  isChargedRepeat,
  readOwnerLifecycleEligibility,
} from "./decision";
import {
  authorizeResolvedRoutingSource,
  resolveRoutingSourceAuthorization,
} from "./source-channel";
import {
  lockOriginalSubject,
  withOwnerReopenAuthority,
  handoffOriginalSubject,
  lockOriginalDestination,
  readOriginalSubjectProjection,
  readSubject,
} from "./mutations";
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { type AppDb } from "@/server/db/client";
import { integrationInboxDeliveries, projects, tasks, taskSubscriptions } from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { CandidateSnapshot } from "@/server/db/json-types";
import type { Tx } from "@/server/task-state/tx";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import { ensurePendingInputsDrainableForTask } from "@/server/engine/delivery";
import {
  isContextCarrier,
  authorizedMemberText,
  authorizeRoutingActor,
  withEffectiveActor,
} from "./eligibility";
import { lockRoutingKeys, releaseRoutingClaim, runPendingRootHold } from "./claims";
import { reactivateRoutingClaimsOnReopen, lockTaskRoutingKeys } from "./claim-lifecycle";
import { attachTaskChannel, channelRoutingKey, createTaskChannelAttachmentProof } from "./channels";
import {
  prepareTaskChannelDestinations,
  resolveTaskChannelDestinations,
  type PreparedTaskChannelDestinations,
} from "./channel-destinations";
import { getIntegrationProvider, type InboxOccurrence, type RoutingTask } from "./registry";
import { insertIntegrationInput, integrationInputIdentity } from "./mailbox";
import { deliverIntegrationFollowUp } from "./followup";
import {
  lockRoutingDelivery,
  RoutingRefusal,
  RoutingRetry,
  settleRoutingDelivery,
} from "./settlement";
import { formatForAgent } from "./template-language/render";
import {
  reserveDocumentAttachmentNoticesInTransaction,
  type DocumentAttachmentNoticeCoordinatorTarget,
} from "@/server/engine/document-attachments";
import type { EmittedSystemInputs } from "@/server/engine/pending-input-insert";
import type { RoutingStageContext } from "./processor";
import type { RoutingRevision } from "./materialize";
import { reopenRoutingOwner } from "./reopen";
import { holdForgeInput, isUnconfirmedRootClaim } from "./pending-root";
import {
  checkAuthorityTaskReuse,
  withRoutingAuthorityPrefix,
  type RoutingAuthorityFence,
} from "./access-fence";
import { withUntrustedNotice } from "@/server/engine/messages/untrusted-input";
import { settleTagDelivery } from "../forge/tag-delivery";

export interface OwnerRoutingProfile {
  task: RoutingTask;
  revision: RoutingRevision;
  claim?: typeof taskSubscriptions.$inferSelect;
  channelId?: string;
  followupRow?: "replies" | "repeats";
  candidate?: CandidateSnapshot;
  holderFinal?: boolean;
  rejectAcceptance?: boolean;
}

function isResolverProfile(profile: OwnerRoutingProfile): boolean {
  return (
    !profile.claim &&
    !profile.channelId &&
    profile.followupRow !== "replies" &&
    profile.revision.config.action === "follow_up"
  );
}

function hasResolverTaskConditions(profile: OwnerRoutingProfile): boolean {
  return isResolverProfile(profile) && hasTaskConditions(profile.revision);
}

/** Call after the destination authorization and task owner lock. */
export async function readRoutingOwnerSnapshot(
  tx: Tx,
  profile: OwnerRoutingProfile,
  inbox: InboxOccurrence,
): Promise<JsonObject | undefined> {
  if (
    !hasResolverTaskConditions(profile) &&
    (profile.rejectAcceptance ||
      !usesTaskTemplate(
        routingMessageTemplate(
          profile.revision.config,
          inbox.eventType,
          profile.claim ?? (profile.followupRow ? { followupRow: profile.followupRow } : undefined),
        ),
      ))
  )
    return undefined;
  return readRoutingTaskSnapshot(tx, profile.task);
}

export function matchesRoutingOwnerTaskConditions(
  profile: OwnerRoutingProfile,
  inbox: InboxOccurrence,
  taskSnapshot?: JsonObject,
): boolean {
  if (!hasResolverTaskConditions(profile)) return true;
  if (!taskSnapshot) throw new Error("resolver task snapshot missing");
  return evaluateTaskConditions(profile.revision, inbox, taskSnapshot).matched;
}

const ownerDestinations = new WeakMap<Tx, Map<string, PreparedTaskChannelDestinations>>();
function ownerDestinationKey(context: RoutingStageContext, profile: OwnerRoutingProfile): string {
  return JSON.stringify([context.delivery.id, profile.task.id]);
}

/** Membership and authority locks must precede the task owner lock on every path. */
async function prepareRoutingOwner(
  tx: Tx,
  context: RoutingStageContext,
  profile: OwnerRoutingProfile,
  extraFences: readonly RoutingAuthorityFence[] = [],
  prefixOwned = false,
) {
  await lockRemoteRouting(tx, context.inbox);
  if (profile.candidate && !matchesFrozenForgeCandidate(context.inbox, profile.candidate))
    throw new RoutingRefusal("destination_access_revoked");
  if (remoteRoutingEvidence(context.inbox)) {
    await checkHeldWriter(tx, context, profile);
  }
  await prepareForgeRoutingWinner(tx, context.inbox, context.delivery);
  const canonicalOwner = await readFrozenForgeOwner(tx, context.inbox, {
    requirePreparedHead: true,
  });
  if (canonicalOwner && "refused" in canonicalOwner)
    throw new RoutingRefusal(canonicalOwner.refused);
  if (
    (canonicalOwner && canonicalOwner.taskId !== profile.task.id) ||
    (context.lateForgeOwnerTaskId && canonicalOwner?.taskId !== context.lateForgeOwnerTaskId)
  )
    throw new RoutingRefusal("owner_changed");
  const machineUserId = ownerMachineUserId(context.inbox, profile);
  if (context.inbox.actor.isBot)
    context.inbox.wakeBotDestinationSponsor = {
      projectId: profile.task.projectId,
      userId: machineUserId,
    };
  await prepareRoutingHumanDocumentRefParticipants(tx, [
    {
      inbox: context.inbox,
      delivery: context.delivery,
      taskId: profile.task.id,
      projectId: profile.task.projectId,
      machineUserId,
    },
  ]);
  const origin =
    profile.claim || profile.channelId
      ? null
      : getIntegrationProvider(context.inbox.provider).deriveTriggerChannel?.(context.inbox);
  const prepared = prepareTaskChannelDestinations(
    origin
      ? [
          {
            accountId: context.inbox.accountId,
            projectId: profile.task.projectId,
            channel: origin,
            actor: context.inbox.actor,
            inbox: context.inbox,
            stage: "followup",
          },
        ]
      : [],
  );
  const acquire = () =>
    lockOriginalDestination(tx, {
      machineUserId,
      inbox: context.inbox,
      projectId: profile.task.projectId,
      stage: "followup",
      subscriptionId: profile.claim?.projectSubscriptionId ?? profile.candidate?.subscriptionId,
      additionalFences: [...prepared.fences, ...extraFences],
    });
  const access = prefixOwned
    ? await acquire()
    : await withRoutingAuthorityPrefix(tx, async () => {
        const value = await acquire();
        if (!("refused" in value)) await lockRoutingHumanTaskRefAuthorities(tx);
        return value;
      });
  if ("refused" in access) throw new RoutingRefusal(access.refused);
  if (profile.candidate) {
    const route = await checkFrozenForgeCandidateRoute(tx, context.inbox, profile.candidate, true);
    if ("refused" in route) throw new RoutingRefusal(route.refused);
  }
  const reuse = await checkAuthorityTaskReuse(tx, context.inbox, profile.task);
  if ("refused" in reuse) throw new RoutingRefusal(reuse.refused);
  const destinations = resolveTaskChannelDestinations(tx, prepared);
  await authorizeResolvedRoutingSource(tx, context, profile.task, destinations, machineUserId);
  const scopes = ownerDestinations.get(tx) ?? new Map<string, PreparedTaskChannelDestinations>();
  scopes.set(ownerDestinationKey(context, profile), prepared);
  ownerDestinations.set(tx, scopes);
  if (context.selectionActor) {
    const selector = await authorizeRoutingActor(
      tx,
      withEffectiveActor(context.inbox, context.selectionActor),
      profile.task.projectId,
      profile.task.createdBy,
      context.selectionWitness ?? null,
    );
    if ("refused" in selector) throw new RoutingRefusal(selector.refused);
  }
  return authorizeRoutingActor(
    tx,
    context.inbox,
    profile.task.projectId,
    machineUserId,
    context.witness,
  );
}
export async function fenceRoutingOwner(
  tx: Tx,
  context: RoutingStageContext,
  profile: OwnerRoutingProfile,
  extraFences?: readonly RoutingAuthorityFence[],
  prefixOwned = false,
): Promise<string | undefined> {
  const principal = await prepareRoutingOwner(tx, context, profile, extraFences, prefixOwned);
  if ("refused" in principal) throw new RoutingRefusal(principal.refused);
  return principal.userId;
}

export async function lockProfileClaim(tx: Tx, profile: OwnerRoutingProfile) {
  if (!profile.claim) return;
  await lockTaskRoutingKeys(tx, profile.task.id);
  const [claim] = await tx
    .select()
    .from(taskSubscriptions)
    .where(
      and(
        eq(taskSubscriptions.id, profile.claim.id),
        eq(taskSubscriptions.generation, profile.claim.generation),
        inArray(taskSubscriptions.status, ["open", "reopenable", "pending_root"]),
      ),
    );
  if (!claim || claim.taskId !== profile.task.id) throw new RoutingRetry("holder_changed");
  return claim;
}

/** Recheck private channel authority under the task, delivery and routing-key fence. */
export async function authorizeRoutingOwnerChannel(
  tx: Tx,
  context: RoutingStageContext,
  profile: OwnerRoutingProfile,
  claim?: typeof taskSubscriptions.$inferSelect,
) {
  return resolveRoutingSourceAuthorization(
    tx,
    context,
    profile.task,
    {
      ...((claim?.channelId ?? profile.channelId)
        ? { channelId: claim?.channelId ?? profile.channelId }
        : {}),
      inbox: context.inbox,
    },
    context.selectionActor
      ? [
          {
            inbox: withEffectiveActor(context.inbox, context.selectionActor),
            witness: context.selectionWitness ?? null,
          },
        ]
      : [],
    ownerMachineUserId(context.inbox, profile),
  );
}

const preparedOwnerInputTransactions = new WeakSet<Tx>();
export async function prepareRoutingOwnerInput(
  tx: Tx,
  context: RoutingStageContext,
  profile: OwnerRoutingProfile,
) {
  if (remoteRoutingEvidence(context.inbox)) return null;
  const provider = getIntegrationProvider(context.inbox.provider);
  if (!provider.prepareOwnerInput) return null;
  const prepared = await provider.prepareOwnerInput(tx, {
    inbox: context.inbox,
    task: profile.task,
  });
  // An empty discovery still requires a new transaction if a review becomes eligible.
  preparedOwnerInputTransactions.add(tx);
  return prepared;
}

/** Called only with authority, task, delivery and claim-key locks held. */
export async function commitRoutingOwnerInput(
  db: AppDb,
  tx: Tx,
  context: RoutingStageContext,
  profile: OwnerRoutingProfile,
  userId?: string,
  reopenedOwner?: {
    coordinatorId: number;
    documents: RoutingHumanDocumentRefs;
    /** The reopened coordinator owed this delivery's attachment notices. */
    noticeTarget?: DocumentAttachmentNoticeCoordinatorTarget;
    emitted?: EmittedSystemInputs;
  },
  taskSnapshot?: JsonObject,
) {
  context.latestFailureOwner = profile.task.id;
  const headOwner = await readFrozenForgeOwner(tx, context.inbox, { requirePreparedHead: true });
  if (headOwner && ("refused" in headOwner || headOwner.taskId !== profile.task.id))
    throw new RoutingRefusal("refused" in headOwner ? headOwner.refused : "owner_changed");
  const live = await lockRoutingDelivery(tx, context.delivery);
  if (context.inbox.actor.machine) await settleTagDelivery(tx, context.inbox, context.delivery);
  const sourceAuthorization = await authorizeRoutingOwnerChannel(
    tx,
    context,
    profile,
    profile.claim,
  );
  if (!(await lockOriginalSubject(tx, context.inbox, live, profile.task.projectId))) {
    // The reopen already attached this delivery's documents; their notices stay owed.
    if (reopenedOwner)
      await reserveDocumentAttachmentNoticesInTransaction(
        tx,
        reopenedOwner.documents.attachments.notices,
        reopenedOwner.emitted ?? reopenedOwner.documents.attachments.emitted,
        reopenedOwner.noticeTarget,
      );
    await settleRoutingDelivery(tx, live, "ignored", "tombstoned");
    return { pendingInputId: null, mailboxId: null, event: undefined };
  }
  await chargeRoutingRepeat(tx, profile, live);
  await claimWakeBotDelivery(
    tx,
    profile.task.id,
    context.inbox,
    live,
    profile.task.projectId,
    ownerMachineUserId(context.inbox, profile),
  );
  await promoteIntegrationTaskTitle(db, tx, context, profile.task);
  const config = profile.revision.config;
  const messageTemplate = routingMessageTemplate(
    config,
    context.inbox.eventType,
    profile.claim ?? (profile.followupRow ? { followupRow: profile.followupRow } : undefined),
  );
  const taskMessage = usesTaskTemplate(messageTemplate);
  if (taskMessage && !taskSnapshot) throw new Error("owner message task snapshot missing");
  const message = await renderDeliveryMessage(
    tx,
    context.delivery.id,
    messageTemplate,
    { event: context.inbox.envelope, payload: context.inbox.payload, task: taskSnapshot },
    { mode: "markdown", trustedEventText: authorizedMemberText(context.inbox, userId) },
  );
  const trace = [
    ...live.routingTrace,
    ...context.delivery.routingTrace.filter(
      (item) =>
        !live.routingTrace.some(
          (existing) => existing.step === item.step && existing.reason === item.reason,
        ),
    ),
  ];
  const attachedChannelIds: string[] = [];
  if (
    !profile.claim &&
    !profile.channelId &&
    config.action === "follow_up" &&
    config.attachAsChannel &&
    (await isAuthorizedAddress(tx, profile.task.projectId, context.inbox, "channel_attachment"))
  ) {
    const prepared = ownerDestinations.get(tx)?.get(ownerDestinationKey(context, profile));
    if (!prepared) throw new Error("owner_channel_destinations_unfenced");
    for (const destination of resolveTaskChannelDestinations(tx, prepared)) {
      const attachmentProof = createTaskChannelAttachmentProof(tx, {
        task: profile.task,
        loopRevisionId: profile.revision.id,
        inbox: context.inbox,
        authorization: { proof: sourceAuthorization, deliveryId: live.id },
        destination,
      });
      const eventType = getIntegrationProvider(context.inbox.provider).eventTypes[
        context.inbox.eventType
      ];
      const attached = eventType?.attachOwnerChannel
        ? await eventType.attachOwnerChannel(tx, {
            task: profile.task,
            inbox: context.inbox,
            attachmentProof,
          })
        : await attachTaskChannel(tx, attachmentProof, { side: false });
      if (attached.created) attachedChannelIds.push(attached.channelId);
      if (attached.reason) trace.push({ step: "channel", reason: attached.reason });
    }
  }
  await bindRetainedReply(
    tx,
    context.inbox,
    profile.task,
    profile.claim?.channelId ?? profile.channelId,
  );
  const channels = await listTaskChannelDescriptions(tx, profile.task.id);
  const sourceChannelIds = routingSourceChannelIds(
    tx,
    profile.task.id,
    live.id,
    sourceAuthorization,
  );
  const documents =
    reopenedOwner?.documents ??
    (await attachRoutingHumanDocumentRefs(tx, {
      inbox: context.inbox,
      delivery: live,
      mode: "message",
      sourceChannelIds,
      taskId: profile.task.id,
      userId,
      deferNotices: true,
    }));
  const contextChannel = isContextCarrier(context.inbox, userId)
    ? await readChannelContextSource(
        tx,
        profile.task.id,
        context.inbox,
        profile.claim?.channelId ?? profile.channelId,
      )
    : undefined;
  if (contextChannel) await lockChannelContextForDelivery(tx, profile.task.id, contextChannel.id);
  const previousContext = contextChannel
    ? await readPreviousChannelContext(tx, profile.task.id, contextChannel.id)
    : undefined;
  const payload = withUntrustedNotice(
    [
      ...channels
        .filter((channel) => attachedChannelIds.includes(channel.id))
        .map(renderChannelAttachedBlock),
      previousContext?.text,
      documents.note,
      formatForAgent(message.segments),
    ]
      .filter(Boolean)
      .join("\n\n"),
  );
  const attachmentNotices = {
    triggers: documents.attachments.notices,
    emitted: reopenedOwner?.emitted ?? documents.attachments.emitted,
    authoredText: documents.attachments.authoredText,
    deliveredText: formatForAgent(message.segments),
    exactTarget: reopenedOwner?.noticeTarget,
  };
  const input = reopenedOwner
    ? await insertIntegrationInput(tx, {
        sourceAuthorization,
        taskId: profile.task.id,
        ...integrationInputIdentity(context.inbox, live),
        payload,
        displayBody: message.text,
        sender: { userId },
        origin: {
          inbox: context.inbox,
          authorizedMember: authorizedMemberText(context.inbox, userId),
          extraSourceChannelIds: attachedChannelIds,
        },
        attachmentNotices,
        coordinatorId: reopenedOwner.coordinatorId,
        started: true,
      })
    : await deliverIntegrationFollowUp(tx, {
        sourceAuthorization,
        task: profile.task,
        delivery: live,
        payload,
        displayBody: message.text,
        sender: { userId },
        origin: {
          inbox: context.inbox,
          authorizedMember: authorizedMemberText(context.inbox, userId),
          extraSourceChannelIds: attachedChannelIds,
        },
        attachmentNotices,
      });
  if (previousContext && contextChannel)
    await consumePreviousChannelContext(tx, profile.task.id, contextChannel.id);
  const postCommit = remoteRoutingEvidence(context.inbox)
    ? []
    : ((await getIntegrationProvider(context.inbox.provider).onOwnerInput?.(tx, {
        inbox: context.inbox,
        task: profile.task,
        requireHeldPrelock: preparedOwnerInputTransactions.has(tx),
      })) ?? []);
  await handoffOriginalSubject(tx, context.inbox, {
    originalUserId: userId,
    resolverEpoch:
      !profile.claim && profile.task.codeTarget ? profile.task.codeTargetEpoch : undefined,
    taskId: profile.task.id,
    delivery: live,
    revisionId: profile.revision.id,
    claimId: profile.claim?.id ?? null,
    sourceChannelId: profile.claim?.channelId ?? profile.channelId,
    ...input,
  });
  if (previousContext) await retainCarrierChannelContext(tx, context.inbox, previousContext);
  await settleRoutingDelivery(tx, live, "followup", null, {
    requireLiveClaim: !!remoteRoutingEvidence(context.inbox)?.routing.tagProof,
    taskId: profile.task.id,
    appliedRevision: context.inbox.subjectRevision,
    canonicalDeliveryId: context.inbox.subjectKey ? live.id : null,
    destinationProjectId: profile.task.projectId,
    pendingInputId: input.pendingInputId,
    renderedIntent: taskMessage ? { taskMessage: true } : { message },
    selectedLoopId: profile.revision.loopId,
    selectedRevisionId: profile.revision.id,
    selectedSubscriptionId:
      profile.candidate?.subscriptionId ?? profile.claim?.projectSubscriptionId ?? null,
    subscriptionSnapshot: config.trigger,
    routingTrace: trace,
  });
  if (
    (input.pendingInputId || input.mailboxId) &&
    userId &&
    authorizedMemberText(context.inbox, userId)
  ) {
    const action = {
      taskId: profile.task.id,
      userId,
      mentionSource: { markdown: [context.inbox.envelope.text ?? ""] },
    };
    if (reopenedOwner) await recordHumanTaskAction(tx, action);
    else await recordHumanTaskActionInEntityMutation(tx, action);
  }
  return { ...input, postCommit, documentAttachments: documents.attachments };
}

/**
 * Charge an accepted repeat to the task's lifetime Repeats allowance. The guarded increment is
 * authoritative for the open path and the canonical reopen transaction alike: losing the final
 * slot retries the whole transaction (including a reopen), whose re-evaluation dedupes. A
 * delivery already charged to this task (a re-arm) keeps its slot without a second charge.
 */
async function chargeRoutingRepeat(
  tx: Tx,
  profile: OwnerRoutingProfile,
  live: { id: string; repeatCountedTaskId: string | null },
) {
  const config = profile.revision.config;
  if (config.action !== "create" || !isChargedRepeat(profile)) return;
  if (live.repeatCountedTaskId === profile.task.id) return;
  const limit = config.followups.repeats.max;
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Routing-only Repeats counter under the caller's task row lock; no task entity field derives from it.
  const [charged] = await tx
    .update(tasks)
    .set({ loopRepeatCount: sql`${tasks.loopRepeatCount} + 1` })
    .where(
      and(
        eq(tasks.id, profile.task.id),
        limit === null ? undefined : lt(tasks.loopRepeatCount, limit),
      ),
    )
    .returning({ id: tasks.id });
  if (!charged) throw new RoutingRetry("max_repeats");
  await tx
    .update(integrationInboxDeliveries)
    .set({ repeatCountedTaskId: profile.task.id })
    .where(eq(integrationInboxDeliveries.id, live.id));
}

/** Shared owner disposition/writer. Caller fences authority before task/delivery/key locks. */
export async function applyRoutingOwnerInTransaction(
  db: AppDb,
  tx: Tx,
  context: RoutingStageContext,
  profile: OwnerRoutingProfile,
  principal: { userId?: string } | { userId?: string; refused: string },
  reopening?: { coordinatorId: number },
  probeOnly = false,
) {
  const userId = principal.userId;
  const [task] = await tx
    .select({ task: tasks })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(and(eq(tasks.id, profile.task.id), eq(projects.accountId, context.inbox.accountId)))
    .for(TASK_ROW_LOCK, { of: tasks })
    .limit(1);
  if (!task || task.task.projectId !== profile.task.projectId)
    throw new RoutingRefusal("owner_unauthorized");
  // The locked row carries the current Repeats count for the cap check.
  profile = { ...profile, task: task.task };
  if (remoteRoutingEvidence(context.inbox)) {
    const reuse = await checkAuthorityTaskReuse(tx, context.inbox, profile.task);
    if ("refused" in reuse) throw new RoutingRefusal(reuse.refused);
  }
  await revalidateResolverOwner(tx, context, profile);
  const delivery = await lockRoutingDelivery(tx, context.delivery);
  const channel =
    !profile.claim &&
    profile.revision.config.action === "follow_up" &&
    profile.revision.config.attachAsChannel
      ? getIntegrationProvider(context.inbox.provider).deriveTriggerChannel?.(context.inbox)
      : null;
  const key = channel ? channelRoutingKey(context.inbox.accountId, channel) : null;
  await lockTaskRoutingKeys(tx, profile.task.id, key ? [key] : []);
  const claim = await lockProfileClaim(tx, profile);
  if (remoteRoutingEvidence(context.inbox)) {
    const confirmation = delivery.routingTrace.find((t) => t.step === "pending_root_confirmed");
    if (confirmation) {
      const proof =
        confirmation.reason &&
        proofSchema
          .object({ claim: proofSchema.string() })
          .safeParse(JSON.parse(confirmation.reason)).data;
      if (!claim || !proof || proof.claim !== claimProof(claim))
        throw new RoutingRefusal("owner_changed");
    }
    if (
      context.delivery.identityKey &&
      profile.claim &&
      (!claim || claimProof(profile.claim) !== claimProof(claim))
    )
      throw new RoutingRefusal("owner_changed");
  }
  const sourceAuthorization = await authorizeRoutingOwnerChannel(tx, context, profile, claim);
  if (claim?.hardExpiresAt && claim.hardExpiresAt <= (await dueWorkTime(tx))) {
    await releaseRoutingClaim(tx, claim.id, "hard_expired");
    return { kind: "skip", reason: "hard_expired" } as const;
  }
  if (claim && isUnconfirmedRootClaim(claim)) {
    if (remoteRoutingEvidence(context.inbox)) {
      if (probeOnly) return { kind: "ready" } as const;
      await holdForgeInput(tx, delivery, "parent_unresolved");
      return { kind: "settled" } as const;
    }
    if (profile.rejectAcceptance) {
      if (probeOnly) return { kind: "ready" } as const;
      await settleRoutingDelivery(tx, delivery, "deduped", "holder_profile_rejects", {
        taskId: profile.task.id,
        destinationProjectId: profile.task.projectId,
      });
      return { kind: "settled" } as const;
    }
    if (probeOnly) return { kind: "ready" } as const;
    const disposition = await runPendingRootHold(tx, {
      inbox: context.inbox,
      delivery,
      claim,
      task: task.task,
    });
    if ("decision" in disposition)
      await settleRoutingDelivery(tx, delivery, disposition.decision, disposition.reason, {
        taskId: profile.task.id,
        destinationProjectId: profile.task.projectId,
      });
    return { kind: "settled" } as const;
  }
  const state = await readTaskLifecycleState(tx, profile.task.id);
  if (!state) throw new RoutingRetry("owner_missing");
  // Refusal and the commit-time tombstone keep their own reasons over an empty message.
  const emptyCheck =
    "refused" in principal || (await isTombstonedSubject(tx, context, profile.task.projectId))
      ? undefined
      : context.inbox;
  const taskSnapshot =
    "refused" in principal ? undefined : await readRoutingOwnerSnapshot(tx, profile, context.inbox);
  if (
    !("refused" in principal) &&
    !matchesRoutingOwnerTaskConditions(profile, context.inbox, taskSnapshot)
  )
    return { kind: "skip", reason: "task_condition_mismatch" } as const;
  if (state.phase === "closed") {
    if (remoteRoutingEvidence(context.inbox)) {
      context.latestFailureOwner = profile.task.id;
      await deferUnresolvedScalarPrefix(tx, profile.task.id);
    }
    await checkMailPosition(tx, profile.task.id, delivery.id);
    const terminalDisposition = evaluateOwnerDisposition(
      profile,
      state,
      false,
      context.inbox.reopenAuthority,
      emptyCheck,
      delivery.repeatCountedTaskId,
      taskSnapshot,
    );
    if (terminalDisposition.kind === "context") {
      if (probeOnly) return { kind: "ready" } as const;
      await settleRoutingDelivery(tx, delivery, "ignored", "context_only", {
        taskId: profile.task.id,
        destinationProjectId: profile.task.projectId,
      });
      return { kind: "settled" } as const;
    }
    if (terminalDisposition.kind === "deduped") {
      if (probeOnly) return { kind: "ready" } as const;
      await settleRoutingDelivery(tx, delivery, "deduped", terminalDisposition.reason, {
        taskId: profile.task.id,
        destinationProjectId: profile.task.projectId,
      });
      return { kind: "settled" } as const;
    }
    // Canonical reopen has validated eligibility under these owner locks. Its onApplied
    // callback runs before the appended lifecycle head is projected, so do not replay it here.
    const eligibility = await readOwnerLifecycleEligibility(
      tx,
      { ...profile, claim: claim ?? undefined },
      state,
      delivery,
      context.inbox.reopenAuthority,
      Boolean(reopening),
      emptyCheck,
      taskSnapshot,
    );
    const { disposition } = eligibility;
    if (disposition.kind === "skip") {
      if (claim) {
        // Both namespaces must release before a new owner can acquire the business key.
        const siblings = await tx
          .select()
          .from(taskSubscriptions)
          .where(
            and(
              eq(taskSubscriptions.taskId, profile.task.id),
              eq(taskSubscriptions.loopRevisionId, profile.revision.id),
              eq(taskSubscriptions.key, claim.key),
              inArray(taskSubscriptions.status, ["open", "reopenable"]),
            ),
          );
        await lockRoutingKeys(
          tx,
          siblings.map((row) => ({ scope: row.keyScope, key: row.key })),
        );
        for (const row of siblings)
          await releaseRoutingClaim(
            tx,
            row.id,
            state.outcome === "success" ? "expired" : (state.outcome ?? "closed"),
          );
      }
      return {
        kind: "skip",
        reason: disposition.reason,
      } as const;
    }
    if (disposition.kind === "deduped") {
      if (probeOnly) return { kind: "ready" } as const;
      await settleRoutingDelivery(tx, delivery, "deduped", disposition.reason, {
        taskId: profile.task.id,
        destinationProjectId: profile.task.projectId,
      });
      return { kind: "settled" } as const;
    }
    if ("refused" in principal) throw new RoutingRefusal(principal.refused);
    if (!reopening)
      return {
        kind: "reopen",
        userId,
        closedEventId: eligibility.closedEventId,
        cycle: eligibility.cycle,
      } as const;
    return {
      kind: "input",
      input: await commitRoutingOwnerInput(
        db,
        tx,
        context,
        profile,
        userId,
        {
          coordinatorId: reopening.coordinatorId,
          documents: await attachRoutingHumanDocumentRefs(tx, {
            inbox: context.inbox,
            delivery,
            mode: "message",
            sourceChannelIds: routingSourceChannelIds(
              tx,
              profile.task.id,
              context.delivery.id,
              sourceAuthorization,
            ),
            taskId: profile.task.id,
            userId,
            deferNotices: true,
          }),
        },
        taskSnapshot,
      ),
    } as const;
  }
  const disposition = evaluateOwnerDisposition(
    profile,
    state,
    false,
    context.inbox.reopenAuthority,
    emptyCheck,
    delivery.repeatCountedTaskId,
    taskSnapshot,
  );
  if (disposition.kind === "deduped") {
    if (probeOnly) return { kind: "ready" } as const;
    await settleRoutingDelivery(tx, delivery, "deduped", disposition.reason, {
      taskId: profile.task.id,
      destinationProjectId: profile.task.projectId,
    });
    return { kind: "settled" } as const;
  }
  if ("refused" in principal) throw new RoutingRefusal(principal.refused);
  if (probeOnly) return { kind: "ready" } as const;
  if (claim?.status === "reopenable") await reactivateRoutingClaimsOnReopen(tx, profile.task.id);
  return {
    kind: "input",
    input: await commitRoutingOwnerInput(db, tx, context, profile, userId, undefined, taskSnapshot),
  } as const;
}

/** Returns false only after releasing an ineligible terminal holder, or skipping a resolver owner. */
async function routeToOwnerInternal(
  db: AppDb,
  context: RoutingStageContext,
  profile: OwnerRoutingProfile,
): Promise<boolean> {
  if (context.inbox.actor.isBot && !context.inbox.actor.machine) {
    const active = await db.transaction(async (tx) => {
      const principal = await readWakeBotPrincipal(
        tx,
        profile.task.projectId,
        context.inbox,
        ownerMachineUserId(context.inbox, profile),
      );
      return (
        principal &&
        (await canWakeTask(tx, profile.task.id, context.inbox, principal, context.delivery.id))
      );
    });
    if (!active) {
      if (await tryRecordOwnedSourceContext(db, context, profile)) return true;
      await db.transaction(async (tx) => {
        const live = await lockRoutingDelivery(tx, context.delivery);
        await settleRoutingDelivery(tx, live, "ignored", "bot_actor");
      });
      return true;
    }
    context.inbox = withOwnerReopenAuthority(
      context.inbox,
      await db.transaction((tx) => isAuthorizedAddress(tx, profile.task.projectId, context.inbox)),
    );
  }
  if (await tryRecordOwnedSourceContext(db, context, profile)) return true;
  context.delivery.destinationProjectId = profile.task.projectId;
  const result = await db.transaction(async (tx) => {
    await lockRemoteRouting(tx, context.inbox);
    const prepared = await prepareRoutingOwnerInput(tx, context, profile);
    const principal = await prepareRoutingOwner(tx, context, profile, prepared?.fences);
    if ("refused" in principal && !context.inbox.actor.machine) {
      if (context.inbox.actor.isBot) throw new WakeBotBudgetSpent();
      throw new RoutingRefusal(principal.refused);
    }
    await prepared?.prelock(tx);
    await lockRoutingHumanTaskRefOwners(tx);
    return applyRoutingOwnerInTransaction(db, tx, context, profile, principal);
  });
  if (result.kind === "skip") {
    if (profile.revision.config.action === "follow_up")
      context.delivery.routingTrace.push({ step: "followup", reason: result.reason });
    context.latestFailureOwner = null;
    return false;
  }
  if (result.kind === "reopen") return reopenRoutingOwner(db, context, profile, result);
  if (result.kind === "input" && "documentAttachments" in result.input)
    await publishHumanTextAttachments(db, result.input.documentAttachments);
  if (result.kind === "input" && result.input.event)
    await publishInsertedTaskEvent(db, result.input.event);
  if (result.kind === "input") {
    if ("postCommit" in result.input)
      for (const publish of result.input.postCommit) await publish(db);
    await publishIntegrationTaskTitles(db, context, profile.task.id);
    if (!remoteRoutingEvidence(context.inbox))
      await ensurePendingInputsDrainableForTask(db, profile.task.id);
  }
  return true;
}

/** Read-only under the owner task lock, before any input, channel or reopen is committed. */
export async function revalidateResolverOwner(
  tx: Tx,
  context: RoutingStageContext,
  profile: OwnerRoutingProfile,
): Promise<void> {
  const frozen = remoteRoutingEvidence(context.inbox);
  if (
    frozen &&
    frozen.routing.owner?.taskId !== undefined &&
    frozen.routing.owner.taskId !== profile.task.id
  )
    throw new RoutingRefusal("owner_changed");
  if (frozen?.routing.owner?.headPending) {
    const type = getIntegrationProvider(context.inbox.provider).eventTypes[context.inbox.eventType];
    const verified = await type?.resolveFollowUpOwner?.(tx, context.inbox);
    if (!verified || "refused" in verified || verified.taskId !== profile.task.id)
      throw new RoutingRefusal(
        verified && "refused" in verified ? verified.refused : "owner_changed",
      );
    return;
  }
  if (profile.claim || profile.channelId || profile.revision.config.action !== "follow_up") return;
  const type = getIntegrationProvider(context.inbox.provider).eventTypes[context.inbox.eventType];
  if (!type?.resolveFollowUpOwner) throw new RoutingRefusal("owner_unauthorized");
  const live = await type.resolveFollowUpOwner(
    tx,
    context.inbox,
    profile.revision.config.ownerResolver,
  );
  if (live && "refused" in live) throw new RoutingRefusal(live.refused);
  if (!live || live.taskId !== profile.task.id) {
    context.latestFailureOwner = null;
    throw new RoutingRetry("owner_changed");
  }
}

/** A concurrent wake-budget loser must not commit a reopen or input before passive fallback. */
export async function routeToOwner(
  db: AppDb,
  context: RoutingStageContext,
  profile: OwnerRoutingProfile,
): Promise<boolean> {
  try {
    return await routeToOwnerInternal(db, context, profile);
  } catch (error) {
    if (!(error instanceof WakeBotBudgetSpent)) throw error;
    if (await tryRecordOwnedSourceContext(db, context, profile)) return true;
    await db.transaction(async (tx) => {
      const live = await lockRoutingDelivery(tx, context.delivery);
      await settleRoutingDelivery(tx, live, "ignored", "bot_actor");
    });
    return true;
  }
}

/** Unlocked hint only; `lockOriginalSubject` at commit stays authoritative. */
async function isTombstonedSubject(tx: Tx, context: RoutingStageContext, projectId: string) {
  const { inbox, delivery } = context;
  if (!inbox.subjectKey || (inbox.eventClass !== "fresh" && inbox.eventClass !== "state_fact"))
    return false;
  const slot = await readSubject(tx, inbox);
  if (!slot) return false;
  if (!remoteRoutingEvidence(inbox)) return slot.tombstone;
  return (await readOriginalSubjectProjection(tx, inbox, delivery.id, slot, projectId)).slot
    .tombstone;
}
