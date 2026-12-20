import { isHeldRoute } from "../forge/held-route";
import { isDeepStrictEqual } from "node:util";
import { forgeConnectionKey } from "../forge/contracts";
import {
  ForgeSemanticDuplicate,
  checkFrozenForgeDestination,
  frozenForgeDestination,
  lockRemoteRouting,
  prepareForgeRoutingWinner,
  readFrozenForgeOwner,
  remoteRoutingEvidence,
  routingSubjectNamespace,
} from "../forge/remote-routing";
import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { recordHumanTaskActionInEntityMutation } from "@/server/engine/human-task-action-boundary";
import { readWakeBotPrincipal, withWakeBotDelivery, claimWakeBotDelivery } from "./wake-bots";
import { integrationActorSchema } from "./actor-schema";
import { routePassiveContextMutation } from "./passive-context";
import {
  canRetractHeldOriginal,
  readMutationOrigin,
  semanticOriginal,
  saveRetiredOriginal,
  verifiedPendingCopies,
  heldDisposition,
} from "./mutation-origin";
import { readForgeRoutingSubject } from "../forge/remote-routing-owner";
import {
  forgeMutationDestinationSchema,
  type ForgeMutationDestination,
} from "../forge/remote-ingress-contracts";
import { completeDeliveryMessage } from "./message-render";
import { lockRoutingAccountPrefix } from "./access-fence";
import { lockDecisionGroup } from "./decision-lock";
import { resetDecisionRuntimeInput, settleDecisionRuntimeInput } from "./decision-runtime-order";
import {
  attachRoutingHumanDocumentRefs,
  prepareRoutingHumanDocumentRefParticipants,
  lockRoutingHumanTaskRefAuthorities,
  lockRoutingHumanTaskRefOwners,
} from "./human-document-refs";
import {
  emptyHumanTextAttachments,
  publishHumanTextAttachments,
} from "@/server/engine/human-text-attachments";
import { inheritPrivateAccessPreparation } from "./private-access";
import { exactTuple, remoteInbox } from "./staged-repair";
import {
  lockIdentityHoldGroup,
  lockIdentityHoldKey,
  settleIdentityHeldDelivery,
  settleStagedHold,
} from "./identity-holds";
import { loadEffectiveInboxByDeliveryId } from "./occurrence-preparation";
import { narrowSenderResolution } from "./registry";
import { lockTaskRoutingKeys } from "./claim-lifecycle";
import {
  resolveRoutingSourceAuthorization,
  routingSourceChannelIds,
  lockRoutingSourceChannel,
  rememberStagedRoutingSource,
  stagedRoutingSource,
  StagedSenderIneligible,
  type RoutingSourceAuthorization,
} from "./source-channel";
export { StagedSenderIneligible } from "./source-channel";
import {
  subjectChannelContext,
  subjectPreviousChannelContext,
  subjectRoutingBasis,
} from "./subject-basis";
import { routeRearmedMutation } from "./rearmed-mutation";
import { decorateDeliveryAttachmentInput, linkDeliveryAttachments } from "./attachments";
import { z } from "zod";
import { and, eq, isNull, isNotNull, or, sql, asc } from "drizzle-orm";
import type { JsonObject, JsonValue } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { dbNow } from "@/server/db/sql-clock";
import {
  integrationSubjects,
  integrationInbox,
  integrationInboxDeliveries,
  integrationReceipts,
  pendingAgentInputs,
  taskInputMailbox,
  tasks,
  taskStates,
  members,
  agents,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { terminallyRemovePendingInput } from "@/server/engine/pending-input-outbox";
import {
  liveCoveredAttachmentNoticeTriggers,
  reserveDocumentAttachmentNoticesInTransaction,
} from "@/server/engine/document-attachments";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import { ensurePendingInputsDrainableForTask } from "@/server/engine/delivery";
import {
  destinationAuthorityIdentity,
  lockDestinationAccess,
  lockRoutingAuthorityFences,
  withRoutingAuthorityPrefix,
  type RoutingAuthorityFence,
} from "./access-fence";
import {
  authorizedMemberText,
  authorizeRoutingActor,
  prepareRoutingWitness,
  withEffectiveActor,
} from "./eligibility";
import {
  getIntegrationProvider,
  type InboxOccurrence,
  type InboxDelivery,
  type DestinationAuthorityCheck,
} from "./registry";
import type { RoutingStageContext, RoutingStageHook } from "./processor";
import { lockRoutingDelivery, settleRoutingDelivery } from "./settlement";
import { RoutingRefusal, RoutingRetry } from "./settlement-errors";
import { lockIntegrationSubject } from "./subject-lock";
import { deliverIntegrationFollowUp } from "./followup";
import { composeIntegrationInputPayload } from "./mailbox";
import { formatForAgent, render } from "./template-language/render";
import { withUntrustedNotice } from "@/server/engine/messages/untrusted-input";

type Subject = typeof integrationSubjects.$inferSelect;
const provisionalMutationSchema = z.strictObject({
  winningRevision: z.string(),
  winningContent: z.record(z.string(), z.json()),
  reopenAuthority: z.boolean(),
  tombstone: z.boolean(),
});
type ProvisionalMutation = z.infer<typeof provisionalMutationSchema>;

/** The current and alternate candidates share one canonical repository subject row. */
function provisionalMutations(slot: Subject | undefined): ProvisionalMutation[] {
  const { otherForgeMutations, ...winningContent } = slot?.winningContent ?? {};
  const current = provisionalMutationSchema.safeParse({
    winningContent,
    winningRevision: slot?.winningRevision,
    reopenAuthority: slot?.reopenAuthority,
    tombstone: slot?.tombstone,
  }).data;
  const others = Array.isArray(otherForgeMutations)
    ? otherForgeMutations.flatMap((entry) => {
        const parsed = provisionalMutationSchema.safeParse(entry).data;
        return parsed ? [parsed] : [];
      })
    : [];
  return (current ? [current, ...others] : others).filter(
    (candidate) =>
      forgeMutationDestinationSchema.safeParse(candidate.winningContent.stagingAuthority).success,
  );
}

/** Remove only the pre-original candidates belonging to this project. A different
 * destination can still win the original on the same repository subject. */
export function survivingForgeMutations(slot: Subject, projectId: string) {
  const all = provisionalMutations(slot);
  const others = slot.winningContent?.otherForgeMutations;
  if (all.length !== 1 + (Array.isArray(others) ? others.length : 0)) return undefined;
  const [head, ...rest] = all.filter(({ winningContent: content }) => {
    const destination = forgeMutationDestinationSchema.parse(content.stagingAuthority);
    const source = z
      .object({
        frozen: z.object({ authority: z.object({ anchor: z.object({ projectId: z.string() }) }) }),
      })
      .safeParse(content.stagedAccessTarget).data;
    return (
      destination.projectId !== projectId && source?.frozen.authority.anchor.projectId !== projectId
    );
  });
  return head
    ? {
        ...head,
        winningContent: {
          ...head.winningContent,
          ...(rest.length ? { otherForgeMutations: rest } : {}),
        },
      }
    : null;
}

function sameMutationDestination(
  candidate: ProvisionalMutation,
  destination: ForgeMutationDestination,
) {
  const marker = forgeMutationDestinationSchema.safeParse(
    candidate.winningContent.stagingAuthority,
  ).data;
  return (
    marker?.projectId === destination.projectId &&
    marker.remoteId === destination.remoteId &&
    marker.activationEpoch === destination.activationEpoch
  );
}

function retainOtherForgeMutations(
  slot: Subject,
  destination: ForgeMutationDestination,
): JsonObject {
  const otherForgeMutations = provisionalMutations(slot).filter(
    (candidate) => !sameMutationDestination(candidate, destination),
  );
  return otherForgeMutations.length ? { otherForgeMutations } : {};
}

const stagedSenderSchema = integrationActorSchema;
const stagedSourceSchema = z.object({
  stagedSender: stagedSenderSchema,
  stagedAccessTarget: z.object({ kind: z.string(), frozen: z.json() }),
  stagedType: z.string(),
});
export function stagedInbox(inbox: InboxOccurrence, slot: Subject): InboxOccurrence | null {
  const parsed = stagedSourceSchema.safeParse(slot.winningContent);
  if (!parsed.success) return null;
  return withEffectiveActor(
    {
      ...withWinningContent(inbox, slot),
      eventType: parsed.data.stagedType,
      accessTarget: parsed.data.stagedAccessTarget,
      envelope: { ...inbox.envelope, type: parsed.data.stagedType },
    },
    parsed.data.stagedSender,
  );
}

/** Both frozen source fences precede any task lock, in deterministic authority order. */
export async function lockOriginalDestination(
  tx: Tx,
  input: {
    inbox: InboxOccurrence;
    projectId: string;
    stage: string;
    machineUserId: string;
    subscriptionId?: string;
    deferPrincipal?: boolean;
    additionalFences?: readonly RoutingAuthorityFence[];
  },
): Promise<DestinationAuthorityCheck> {
  await lockRemoteRouting(tx, input.inbox);
  await lockRoutingAccountPrefix(tx, [input.inbox.accountId]);
  const staged = stagedRoutingSource(input.inbox);
  let refreshedFrozen: JsonValue | undefined;
  let refusal: DestinationAuthorityCheck | undefined;
  const fences: RoutingAuthorityFence[] = [input.inbox, ...(staged ? [staged.inbox] : [])].map(
    (inbox) => ({
      identity: destinationAuthorityIdentity({ ...input, inbox }),
      acquire: async (ownerTx) => {
        const result = await lockDestinationAccess(ownerTx, { ...input, inbox });
        if ("refused" in result) {
          if (inbox === staged?.inbox) throw new StagedSenderIneligible("staged_sender_ineligible");
          refusal = result;
        } else if (inbox === input.inbox) refreshedFrozen = result.refreshedFrozen;
      },
    }),
  );
  await lockRoutingAuthorityFences(tx, [...fences, ...(input.additionalFences ?? [])]);
  if (refusal) return refusal;
  // Root-owned provider prefixes may batch project locks until all fences return.
  if (
    staged?.stagingAuthority !== undefined &&
    !(await checkStagedOriginalDestination(
      tx,
      input.inbox,
      staged.inbox,
      staged.stagingAuthority,
      input.projectId,
    ))
  )
    throw new StagedSenderIneligible("staged_sender_ineligible");
  if (!input.deferPrincipal) await authorizeStagedRoutingSource(tx, input);
  return { ok: true, ...(refreshedFrozen !== undefined ? { refreshedFrozen } : {}) };
}
export async function authorizeStagedRoutingSource(
  tx: Tx,
  input: { inbox: InboxOccurrence; projectId: string; machineUserId: string },
): Promise<void> {
  const staged = stagedRoutingSource(input.inbox);
  if (!staged) return;
  const result = await authorizeRoutingActor(
    tx,
    staged.inbox,
    input.projectId,
    input.machineUserId,
    staged.witness,
  );
  if ("refused" in result) throw new StagedSenderIneligible("staged_sender_ineligible");
}

export async function discardStagedSubject(db: AppDb, context: RoutingStageContext) {
  await db.transaction(async (tx) => {
    const live = await lockRoutingDelivery(tx, context.delivery);
    await subjectLock(tx, context.inbox);
    const slot = await readSubject(tx, context.inbox);
    const original = await loadEffectiveInboxByDeliveryId(tx, context.delivery.id);
    if (!original || slot?.winningRevision !== context.inbox.subjectRevision)
      throw new RoutingRetry("subject_changed");
    await tx
      .update(integrationSubjects)
      .set({
        winningRevision: original.subjectRevision,
        winningContent: content(original),
        reopenAuthority: original.reopenAuthority,
        tombstone: false,
        updatedAt: dbNow(),
      })
      .where(subjectWhere(original, slot));
    context.delivery.routingTrace = [
      ...live.routingTrace.slice(-63),
      { step: "subject", reason: "staged_sender_ineligible" },
    ];
    await tx
      .update(integrationInboxDeliveries)
      .set({ routingTrace: context.delivery.routingTrace })
      .where(eq(integrationInboxDeliveries.id, live.id));
    inheritPrivateAccessPreparation(context.inbox, original);
    context.inbox = original;
  });
}
export const subjectWhere = (inbox: InboxOccurrence, slot?: Pick<Subject, "connectionKey">) =>
  and(
    eq(integrationSubjects.accountId, inbox.accountId),
    eq(integrationSubjects.provider, inbox.provider),
    eq(integrationSubjects.connectionKey, slot?.connectionKey ?? routingSubjectNamespace(inbox)),
    eq(integrationSubjects.subjectKey, inbox.subjectKey ?? ""),
  );
const content = (inbox: InboxOccurrence): JsonObject => ({
  text: inbox.envelope.text ?? "",
  payload: inbox.payload,
  envelope: inbox.envelope,
  attachments: inbox.attachments?.map((attachment) => ({ ...attachment })) ?? [],
  parentRootMarker: inbox.parentRootMarker ?? null,
});
const winningAttachmentsSchema = z.array(
  z.object({
    ref: z.string(),
    name: z.string(),
    size: z.number(),
    mime: z.string(),
  }),
);
export function withWinningContent(inbox: InboxOccurrence, slot: Subject): InboxOccurrence {
  const attachments = winningAttachmentsSchema.safeParse(slot.winningContent?.attachments);
  return slot.winningContent
    ? {
        ...inbox,
        reopenAuthority: inbox.reopenAuthority && slot.reopenAuthority,
        subjectRevision: slot.winningRevision,
        attachments: attachments.success ? attachments.data : inbox.attachments,
        parentRootMarker:
          typeof slot.winningContent.parentRootMarker === "string"
            ? slot.winningContent.parentRootMarker
            : inbox.parentRootMarker,
        envelope: {
          ...inbox.envelope,
          ...(typeof slot.winningContent.envelope === "object" &&
          slot.winningContent.envelope !== null &&
          !Array.isArray(slot.winningContent.envelope)
            ? {
                url:
                  typeof slot.winningContent.envelope.url === "string"
                    ? slot.winningContent.envelope.url
                    : undefined,
                command: slot.winningContent.envelope
                  .command as InboxOccurrence["envelope"]["command"],
              }
            : {}),
          text: typeof slot.winningContent.text === "string" ? slot.winningContent.text : "",
        },
        payload: slot.winningContent.payload ?? null,
      }
    : inbox;
}
export async function readSubject(tx: Tx, inbox: InboxOccurrence) {
  const remote = remoteRoutingEvidence(inbox);
  if (remote) {
    const resolved = await readForgeRoutingSubject(tx, remote.authority, inbox.subjectKey);
    if (resolved && "refused" in resolved) throw new RoutingRefusal(resolved.refused);
    return resolved?.subject;
  }
  return (await tx.select().from(integrationSubjects).where(subjectWhere(inbox)))[0];
}
export async function checkStagedMutationAuthority(
  tx: Tx,
  inbox: InboxOccurrence,
  authority: JsonValue | null,
  projectId?: string,
): Promise<boolean> {
  return (
    getIntegrationProvider(inbox.provider).mutationStaging?.check(tx, {
      inbox,
      authority,
      projectId,
    }) ?? true
  );
}

/** Resolve the actual owner before falling back to the frozen creation project. */
async function readOriginalForgeDestination(tx: Tx, original: InboxOccurrence, projectId?: string) {
  const remote = remoteRoutingEvidence(original);
  if (!remote) return undefined;
  if (projectId === undefined) {
    const owner = await readFrozenForgeOwner(tx, original);
    if (owner && "refused" in owner) return undefined;
    projectId = owner?.task.projectId ?? remote.routing.createProjectId ?? undefined;
  }
  return projectId ? frozenForgeDestination(remote, projectId) : undefined;
}

async function checkStagedOriginalDestination(
  tx: Tx,
  original: InboxOccurrence,
  staged: InboxOccurrence,
  authority: JsonValue | null,
  projectId?: string,
): Promise<boolean> {
  const remote = remoteRoutingEvidence(original);
  if (remote) {
    const destination = await readOriginalForgeDestination(tx, original, projectId);
    if (!destination) return false;
    projectId = destination.anchor.projectId;
    const stagedRemote = remoteRoutingEvidence(staged);
    const stagedDestination = stagedRemote && frozenForgeDestination(stagedRemote, projectId);
    const marker = forgeMutationDestinationSchema.safeParse(authority).data;
    if (
      !marker ||
      !stagedRemote ||
      !stagedDestination ||
      stagedRemote.authority.anchor.integrationId !== remote.authority.anchor.integrationId ||
      forgeConnectionKey(stagedRemote.authority.provider, stagedRemote.authority.config) !==
        forgeConnectionKey(remote.authority.provider, remote.authority.config) ||
      stagedDestination.anchor.remoteId !== destination.anchor.remoteId ||
      stagedDestination.activationEpoch !== destination.activationEpoch
    )
      return false;
    if (stagedRemote.routing.owner) {
      // A replacement task can own the same attachment and activation epoch.
      const owner = await readFrozenForgeOwner(tx, original);
      if (
        !owner ||
        "refused" in owner ||
        owner.taskId !== stagedRemote.routing.owner.taskId ||
        owner.task.projectId !== projectId
      )
        return false;
    }
    if (marker.projectId !== projectId) {
      // A late owner changes the route, not the grant or the accepted mutation's epoch.
      // Both attempts must cover both attachments. Never rebind the marker to the owner.
      const selected = frozenForgeDestination(remote, marker.projectId);
      if (
        !selected ||
        selected.anchor.remoteId !== marker.remoteId ||
        selected.activationEpoch !== marker.activationEpoch
      )
        return false;
      const owner = await readFrozenForgeOwner(tx, original);
      if (
        !owner ||
        "refused" in owner ||
        owner.task.projectId !== projectId ||
        "refused" in (await checkFrozenForgeDestination(tx, stagedRemote, { projectId }))
      )
        return false;
      projectId = marker.projectId;
    }
  }
  return checkStagedMutationAuthority(tx, staged, authority, projectId);
}

async function subjectLock(tx: Tx, inbox: InboxOccurrence) {
  if (!inbox.subjectKey) return;
  await lockRemoteRouting(tx, inbox);
  const slot = remoteRoutingEvidence(inbox) ? await readSubject(tx, inbox) : undefined;
  await lockIntegrationSubject(tx, {
    ...inbox,
    connectionKey: slot?.connectionKey ?? routingSubjectNamespace(inbox),
    subjectKey: inbox.subjectKey,
  });
}

function provisionalForgeSubject(inbox: InboxOccurrence, subject: Subject) {
  return (
    !!remoteRoutingEvidence(inbox) &&
    subject.connectionKey === routingSubjectNamespace(inbox) &&
    subject.taskId === null
  );
}

/** Local original/subject arbitration shared by preview and the locked writer. */
export async function readOriginalSubjectProjection(
  tx: Tx,
  original: InboxOccurrence,
  deliveryId: string,
  subject: Subject,
  projectId?: string,
  pendingForgeHuman = false,
) {
  const stored = await loadEffectiveInboxByDeliveryId(tx, deliveryId);
  if (stored)
    original = {
      ...original,
      envelope: stored.envelope,
      payload: stored.payload,
      attachments: stored.attachments,
      parentRootMarker: stored.parentRootMarker,
      ...(remoteRoutingEvidence(original)
        ? { subjectRevision: stored.subjectRevision, reopenAuthority: stored.reopenAuthority }
        : {}),
    };
  const comparator = getIntegrationProvider(original.provider).eventTypes[original.eventType];
  const provisional = provisionalForgeSubject(original, subject);
  let discardedStaged = false;
  let slot = { ...subject, reopenAuthority: subject.reopenAuthority && original.reopenAuthority };
  if (provisional) {
    if (
      subject.tombstone &&
      subject.winningContent?.retractedOriginal &&
      isDeepStrictEqual(subject.winningContent.retractedOriginal, semanticOriginal(original))
    )
      return { slot, inbox: original, staged: null, discardedStaged: false, alreadyRouted: false };
    const disposition = await heldDisposition(
      tx,
      original,
      deliveryId,
      subject.canonicalDeliveryId,
    );
    if (disposition)
      return {
        slot: disposition === "deleted" ? { ...slot, tombstone: true } : slot,
        inbox: original,
        staged: null,
        discardedStaged: false,
        alreadyRouted: disposition === "duplicate",
        heldDuplicate: disposition === "duplicate",
      };
    const candidates = provisionalMutations(subject);
    const destination = candidates.length
      ? await readOriginalForgeDestination(tx, original, projectId)
      : undefined;
    let selected: ProvisionalMutation | undefined;
    if (destination) {
      projectId = destination.anchor.projectId;
      // Check newest first across the owner's grant. In particular, never
      // let another grant's newer revision hide an eligible mutation.
      candidates.sort(
        (a, b) => comparator?.compareSubjectRevision?.(b.winningRevision, a.winningRevision) ?? 0,
      );
      for (const candidate of candidates) {
        const staged = stagedInbox(original, { ...subject, ...candidate });
        if (
          staged &&
          (await checkStagedOriginalDestination(
            tx,
            original,
            staged,
            candidate.winningContent.stagingAuthority ?? null,
            projectId,
          ))
        ) {
          selected = candidate;
          discardedStaged = false;
          break;
        }
        if (
          sameMutationDestination(candidate, {
            ...destination.anchor,
            activationEpoch: destination.activationEpoch,
          })
        )
          discardedStaged = true;
      }
    }
    const retainedIdentityRetraction =
      subject.tombstone &&
      subject.handoff === "awaiting_identity" &&
      subject.canonicalDeliveryId === deliveryId &&
      subject.winningContent?.stagedSender === undefined;
    if (selected) {
      slot = {
        ...slot,
        ...selected,
        reopenAuthority: selected.reopenAuthority && original.reopenAuthority,
      };
    } else if (!retainedIdentityRetraction) {
      slot = {
        ...slot,
        winningRevision: original.subjectRevision,
        winningContent: content(original),
        reopenAuthority: original.reopenAuthority,
        tombstone: false,
      };
    }
    slot.canonicalDeliveryId = null;
  }
  const passive = subjectChannelContext(subject);
  if (
    passive &&
    passive.originalActorId === original.actor.providerUserId &&
    passive.originalEventType === original.eventType
  ) {
    return {
      slot,
      inbox: {
        ...original,
        subjectRevision: slot.winningRevision,
        envelope: {
          ...original.envelope,
          text: typeof slot.winningContent?.text === "string" ? slot.winningContent.text : "",
        },
      },
      staged: null,
      discardedStaged: false,
      alreadyRouted: Boolean(slot.canonicalDeliveryId && slot.canonicalDeliveryId !== deliveryId),
    };
  }

  if (
    slot.canonicalDeliveryId !== deliveryId &&
    (slot.canonicalDeliveryId || (remoteRoutingEvidence(original) && slot.taskId))
  )
    return { slot, inbox: original, staged: null, discardedStaged: false, alreadyRouted: true };
  if (slot.winningContent === null && !slot.tombstone)
    slot = {
      ...slot,
      winningRevision: original.subjectRevision,
      winningContent: content(original),
    };
  if (
    slot.canonicalDeliveryId === null &&
    original.subjectRevision !== null &&
    slot.winningRevision !== null &&
    comparator?.compareSubjectRevision &&
    comparator.compareSubjectRevision(original.subjectRevision, slot.winningRevision) > 0
  )
    slot = {
      ...slot,
      winningRevision: original.subjectRevision,
      winningContent: content(original),
      tombstone: false,
    };
  let staged = stagedInbox(original, slot);
  const stagingAuthority = slot.taskId
    ? undefined
    : (slot.winningContent?.stagingAuthority ?? null);
  // Unmarked provider staging cannot carry authority across an activation cycle.
  if (
    !staged &&
    !slot.taskId &&
    // The identity hold accepts a matching native author retraction without an actor link.
    !(provisional && slot.tombstone && slot.handoff === "awaiting_identity") &&
    getIntegrationProvider(original.provider).mutationStaging &&
    (slot.winningRevision !== original.subjectRevision || slot.tombstone)
  ) {
    slot = {
      ...slot,
      winningRevision: original.subjectRevision,
      winningContent: content(original),
      tombstone: false,
    };
    discardedStaged = true;
  }
  if (staged) {
    try {
      if (
        !provisional &&
        stagingAuthority !== undefined &&
        !(await checkStagedOriginalDestination(tx, original, staged, stagingAuthority, projectId))
      )
        throw new RoutingRefusal("staged_sender_ineligible");
      // The held writer can withdraw the address before linking. Only the
      // hold planner sees this projection without a mapped local principal.
      const pendingAuthor =
        pendingForgeHuman &&
        provisional &&
        subject.handoff === "awaiting_identity" &&
        !staged.actor.isBot &&
        !staged.actor.machine &&
        staged.actor.providerUserId === original.actor.providerUserId;
      if (!pendingAuthor) await authorizeUnroutedActor(tx, { inbox: staged }, false);
    } catch (error) {
      if (!(error instanceof RoutingRefusal)) throw error;
      slot = {
        ...slot,
        winningRevision: original.subjectRevision,
        winningContent: content(original),
        ...(provisional ? { reopenAuthority: original.reopenAuthority } : {}),
        tombstone: false,
      };
      staged = null;
      discardedStaged = true;
    }
  }
  return {
    slot,
    inbox: withWinningContent(original, slot),
    staged,
    stagingAuthority,
    discardedStaged,
    alreadyRouted: false,
  };
}

/** Reserve originals before routing, then recheck the content under their committing transaction. */
export async function prepareOriginalSubject(
  db: AppDb,
  context: RoutingStageContext,
): Promise<boolean> {
  if (!context.inbox.subjectKey) return false;
  if (context.inbox.eventClass === "capability_press") {
    await db.transaction(async (tx) => {
      await lockRoutingDelivery(tx, context.delivery);
      await subjectLock(tx, context.inbox);
      await tx
        .insert(integrationSubjects)
        .values({
          accountId: context.inbox.accountId,
          provider: context.inbox.provider,
          connectionKey: routingSubjectNamespace(context.inbox),
          subjectKey: context.inbox.subjectKey ?? "",
          handoff: "awaiting_original",
        })
        .onConflictDoNothing();
    });
    return false;
  }
  if (context.inbox.eventClass !== "fresh" && context.inbox.eventClass !== "state_fact")
    return false;
  const prepared = await db.transaction(async (tx) => {
    await prepareForgeRoutingWinner(tx, context.inbox, context.delivery);
    const live = await lockRoutingDelivery(tx, context.delivery);
    const original = await loadEffectiveInboxByDeliveryId(tx, context.delivery.id);
    if (!original) throw new RoutingRetry("subject_changed");
    await subjectLock(tx, original);
    const remote = remoteRoutingEvidence(original);
    let slot = await readSubject(tx, original);
    if (!slot)
      [slot] = await tx
        .insert(integrationSubjects)
        .values({
          accountId: original.accountId,
          provider: original.provider,
          connectionKey: routingSubjectNamespace(original),
          subjectKey: original.subjectKey ?? "",
          ...(remote
            ? { handoff: "awaiting_original" as const }
            : {
                canonicalDeliveryId: live.id,
                reopenAuthority: original.reopenAuthority,
                winningRevision: original.subjectRevision,
                winningContent: content(original),
              }),
        })
        .returning();
    if (!slot) throw new RoutingRetry("subject_changed");
    const projection = await readOriginalSubjectProjection(tx, original, live.id, slot);
    if (projection.heldDuplicate) throw new ForgeSemanticDuplicate();
    if (projection.alreadyRouted) {
      await settleRoutingDelivery(tx, live, "ignored", "subject_already_routed", {
        taskId: slot.taskId,
      });
      return { handled: true, original, slot };
    }
    slot = projection.slot;
    if (projection.discardedStaged) {
      context.delivery.routingTrace = [
        ...live.routingTrace.slice(-63),
        { step: "subject", reason: "staged_sender_ineligible" },
      ];
      await tx
        .update(integrationInboxDeliveries)
        .set({ routingTrace: context.delivery.routingTrace })
        .where(eq(integrationInboxDeliveries.id, live.id));
    }
    if (!remote)
      await tx
        .update(integrationSubjects)
        .set({
          canonicalDeliveryId: live.id,
          reopenAuthority: slot.reopenAuthority,
          winningRevision: slot.winningRevision,
          winningContent: slot.winningContent,
          tombstone: slot.tombstone,
          updatedAt: dbNow(),
        })
        .where(subjectWhere(original, slot));
    return { handled: false, original, slot };
  });
  if (prepared.handled) return true;
  const effective = withWinningContent(prepared.original, prepared.slot);
  const staged = stagedInbox(prepared.original, prepared.slot);
  if (staged)
    rememberStagedRoutingSource(effective, {
      inbox: staged,
      witness: await prepareRoutingWitness(db, staged),
      stagingAuthority: prepared.slot.taskId
        ? undefined
        : (prepared.slot.winningContent?.stagingAuthority ?? null),
    });
  inheritPrivateAccessPreparation(context.inbox, effective);
  context.inbox = effective;
  return false;
}

const originalReopenPolicies = new WeakMap<InboxOccurrence, boolean>();

/** Bot address policy is a routing decision, not a change to the signed subject. */
export function withOwnerReopenAuthority(inbox: InboxOccurrence, reopenAuthority: boolean) {
  const routed = { ...inbox, reopenAuthority };
  if (remoteRoutingEvidence(inbox)) {
    originalReopenPolicies.set(routed, originalReopenPolicies.get(inbox) ?? inbox.reopenAuthority);
    const staged = stagedRoutingSource(inbox);
    if (staged) rememberStagedRoutingSource(routed, staged);
    inheritPrivateAccessPreparation(inbox, routed);
  }
  return routed;
}

const preparedOriginalSubjects = new WeakMap<Tx, Map<string, Subject>>();

/** Caller holds routing keys, before acquiring any pending-input owner lock. */
export async function lockOriginalSubject(
  tx: Tx,
  inbox: InboxOccurrence,
  delivery: InboxDelivery,
  projectId?: string,
) {
  if (!inbox.subjectKey || (inbox.eventClass !== "fresh" && inbox.eventClass !== "state_fact"))
    return true;
  await subjectLock(tx, inbox);
  const slot = await readSubject(tx, inbox);
  if (slot && provisionalForgeSubject(inbox, slot)) {
    const projection = await readOriginalSubjectProjection(tx, inbox, delivery.id, slot, projectId);
    if (projection.heldDuplicate) throw new ForgeSemanticDuplicate();
    if (projection.slot.tombstone) return false;
    const staged = stagedRoutingSource(inbox);
    if (
      projection.alreadyRouted ||
      projection.inbox.subjectRevision !== inbox.subjectRevision ||
      projection.inbox.reopenAuthority !==
        (originalReopenPolicies.get(inbox) ?? inbox.reopenAuthority) ||
      !isDeepStrictEqual(content(projection.inbox), content(inbox)) ||
      !isDeepStrictEqual(projection.staged?.accessTarget, staged?.inbox.accessTarget) ||
      !isDeepStrictEqual(projection.staged?.actor, staged?.inbox.actor) ||
      projection.staged?.eventType !== staged?.inbox.eventType ||
      (staged && !isDeepStrictEqual(projection.stagingAuthority, staged.stagingAuthority))
    )
      throw new RoutingRetry("subject_changed");
    const subjects = preparedOriginalSubjects.get(tx) ?? new Map<string, Subject>();
    subjects.set(delivery.id, projection.slot);
    preparedOriginalSubjects.set(tx, subjects);
    return true;
  }
  if (
    !slot ||
    slot.canonicalDeliveryId !== delivery.id ||
    (inbox.provider === "slack" && slot.winningRevision !== inbox.subjectRevision) ||
    JSON.stringify(content(withWinningContent(inbox, slot))) !== JSON.stringify(content(inbox))
  )
    throw new RoutingRetry("subject_changed");
  return !slot.tombstone;
}
export async function handoffOriginalSubject(
  tx: Tx,
  inbox: InboxOccurrence,
  input: {
    taskId: string;
    delivery: InboxDelivery;
    revisionId: string | null;
    sourceChannelId?: string;
    pendingInputId?: string | null;
    mailboxId?: string | null;
    materialized?: boolean;
    resolverEpoch?: number;
    originalUserId?: string;
    claimId?: string | null;
  },
) {
  if (!inbox.subjectKey || (inbox.eventClass !== "fresh" && inbox.eventClass !== "state_fact"))
    return;
  const prepared = preparedOriginalSubjects.get(tx)?.get(input.delivery.id);
  if (remoteRoutingEvidence(inbox) && !prepared) throw new RoutingRetry("subject_changed");
  const channel = await lockRoutingSourceChannel(tx, input.taskId, {
    channelId: input.sourceChannelId,
    inbox,
  });
  const basis = {
    revisionId: input.revisionId,
    ...(prepared
      ? {
          originalId: input.delivery.id,
          ...(input.resolverEpoch !== undefined && input.mailboxId
            ? { resolverEpoch: input.resolverEpoch }
            : {}),
          ...(input.originalUserId ? { originalUserId: input.originalUserId } : {}),
          reopen: inbox.reopenAuthority,
          claimId: input.claimId ?? null,
        }
      : {}),
    admittedAt: input.delivery.admittedAt.toISOString(),
    sourceChannelId: channel?.id ?? null,
  };
  if (prepared && input.mailboxId && input.revisionId) {
    const { retainMailAdmission } = await import("./owed-input");
    await retainMailAdmission(
      tx,
      { ...input, mailboxId: input.mailboxId, revisionId: input.revisionId },
      inbox,
      stagedRoutingSource(inbox)?.inbox,
    );
  }
  const handoffContent = {
    routingBasis: basis,
    ...(inbox.actor.isBot && !inbox.actor.machine ? { wakeBotInput: true } : {}),
    ...(input.materialized ? { materializedOriginal: true } : {}),
  };
  await tx
    .update(integrationSubjects)
    .set({
      ...(prepared
        ? {
            canonicalDeliveryId: input.delivery.id,
            winningRevision: prepared.winningRevision,
            reopenAuthority: prepared.reopenAuthority,
            tombstone: prepared.tombstone,
          }
        : {}),
      taskId: input.taskId,
      pendingInputId: input.pendingInputId ?? null,
      mailboxEntryId: input.mailboxId ?? null,
      handoff: input.materialized || input.mailboxId ? "awaiting_first_start" : "routed",
      winningContent: prepared
        ? { ...prepared.winningContent, ...handoffContent }
        : sql`coalesce(${integrationSubjects.winningContent}, '{}'::jsonb) || ${JSON.stringify(handoffContent)}::jsonb`,
      updatedAt: dbNow(),
    })
    .where(subjectWhere(inbox, prepared));
}

export async function authorizeUnroutedActor(
  tx: Tx,
  context: Pick<RoutingStageContext, "inbox">,
  lock = true,
) {
  const { inbox } = context;
  if (inbox.actor.isBot && !inbox.actor.machine) {
    const authority = inbox.wakeBotAuthority;
    const principal = authority?.projectId
      ? await readWakeBotPrincipal(
          tx,
          authority.projectId,
          inbox,
          authority.sponsorUserId ?? "",
          lock,
        )
      : null;
    if (!principal) throw new RoutingRefusal("context_only");
    return { userId: principal.sponsorUserId };
  }
  if (inbox.actor.machine) return { userId: undefined };
  const provider = getIntegrationProvider(inbox.provider);
  const userId =
    inbox.actor.uncUserId ?? narrowSenderResolution(await provider.resolveSender?.(tx, inbox));
  if (!userId) throw new RoutingRefusal("context_only");
  const query = tx
    .select()
    .from(members)
    .where(and(eq(members.organizationId, inbox.accountId), eq(members.userId, userId)));
  const [member] = await (lock ? query.for("share") : query);
  if (!member) throw new RoutingRefusal("context_only");
  return { userId };
}

export function renderMutationMessage(
  inbox: Pick<InboxOccurrence, "actor" | "envelope" | "payload" | "isDelete">,
  correction: boolean,
  userId: string | undefined,
) {
  // Server wording stays template literal; only the source text is a value.
  if (inbox.isDelete)
    return render(
      "source message deleted",
      { event: inbox.envelope, payload: inbox.payload },
      {
        mode: "markdown",
      },
    );
  const text = inbox.envelope.text ?? JSON.stringify(inbox.payload);
  return render(
    correction ? "source message edited: {event.text}" : "{event.text}",
    { event: { ...inbox.envelope, text }, payload: inbox.payload },
    {
      mode: "markdown",
      trustedEventText: inbox.envelope.text !== undefined && authorizedMemberText(inbox, userId),
    },
  );
}

/** Retraction is a provider fact, not destination-activated work. */
export async function routeIdentityHeldDeletion(db: AppDb, context: RoutingStageContext) {
  if (!context.inbox.isDelete || context.inbox.eventClass !== "input_mutation") return false;
  if (!context.inbox.subjectKey || context.inbox.subjectRevision === null)
    throw new RoutingRefusal("invalid_subject");
  const { inbox, delivery } = context;
  const pair = remoteRoutingEvidence(inbox)?.routing.pendingOriginal;
  if (pair)
    return db.transaction(async (tx) => {
      await lockRemoteRouting(tx, inbox);
      await subjectLock(tx, inbox);
      const slot = await readSubject(tx, inbox);
      if (slot?.taskId) return false;
      const [row] = await tx
        .select({ d: integrationInboxDeliveries, i: integrationInbox, r: integrationReceipts })
        .from(integrationInboxDeliveries)
        .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
        .innerJoin(
          integrationReceipts,
          eq(integrationReceipts.id, integrationInboxDeliveries.receiptId),
        )
        .where(
          and(
            eq(integrationInboxDeliveries.id, pair.deliveryId),
            eq(integrationReceipts.id, pair.receiptId),
          ),
        )
        .for("update", { of: [integrationInboxDeliveries, integrationReceipts] });
      if (!row) throw new RoutingRefusal("subject_changed");
      const { d, i, r } = row;
      const proof = semanticOriginal(i);
      if (
        !proof ||
        d.taskId ||
        r.taskId ||
        i.provider !== "github" ||
        i.accountId !== inbox.accountId ||
        proof.repository !== routingSubjectNamespace(inbox) ||
        i.connectionKey !== inbox.connectionKey ||
        i.actor.providerUserId !== inbox.actor.providerUserId ||
        i.subjectKey !== inbox.subjectKey ||
        i.conversationKey !== inbox.conversationKey ||
        !d.createProjectId ||
        d.createProjectId !== delivery.createProjectId ||
        (slot &&
          (slot.connectionKey !== proof.repository ||
            (slot.canonicalDeliveryId && slot.canonicalDeliveryId !== d.id)))
      )
        throw new RoutingRefusal("subject_changed");
      const live = await lockRoutingDelivery(tx, delivery);
      if (!d.identityKey) {
        await saveRetiredOriginal(tx, i, d, true);
      } else {
        const tombstone = {
          winningRevision: inbox.subjectRevision,
          winningContent: { ...content(inbox), retractedOriginal: proof },
          tombstone: true,
          reopenAuthority: false,
        };
        if (slot)
          await tx
            .update(integrationSubjects)
            .set({ ...tombstone, updatedAt: dbNow() })
            .where(subjectWhere(inbox, slot));
        else
          await tx.insert(integrationSubjects).values({
            ...tombstone,
            accountId: i.accountId,
            provider: i.provider,
            connectionKey: proof.repository,
            subjectKey: i.subjectKey ?? "",
            handoff: "awaiting_original",
          });
      }
      if (d.status !== "settled") await settleStagedHold(tx, d, "deleted_before_identity");
      await settleRoutingDelivery(tx, live, "ignored", "deleted_before_identity", {
        canonicalDeliveryId: d.id,
        destinationProjectId: d.createProjectId,
      });
      return true;
    });
  return routeIdentityHeldMutation(db, context);
}
async function routeIdentityHeldMutation(db: AppDb, context: RoutingStageContext) {
  const { inbox, delivery } = context;
  const snapshot = await db.transaction(async (tx) => {
    await lockRemoteRouting(tx, inbox);
    return readSubject(tx, inbox);
  });
  if (snapshot?.handoff === "awaiting_identity" && snapshot.canonicalDeliveryId) {
    const originalId = snapshot.canonicalDeliveryId;
    const [originalSnapshot] = await db
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.id, originalId));
    if (originalSnapshot?.identityKey) {
      const selected = originalSnapshot.destinationProjectId ?? originalSnapshot.createProjectId;
      if (remoteRoutingEvidence(inbox) && inbox.isDelete && inbox.envelope.text === undefined)
        throw new RoutingRefusal("context_only");
      if (remoteRoutingEvidence(inbox) && selected !== delivery.createProjectId) return false;
      await db.transaction(async (tx) => {
        await lockRemoteRouting(tx, inbox);
        await prepareForgeRoutingWinner(tx, inbox, delivery);
        const staging = inbox.isDelete
          ? undefined
          : getIntegrationProvider(inbox.provider).mutationStaging;
        if (staging) await lockRoutingAccountPrefix(tx, [inbox.accountId]);
        const stagingAuthority = await staging?.lock(tx, {
          inbox,
          delivery,
          authority: context.mutationStagingAuthority ?? null,
        });
        const singleton = remoteRoutingEvidence(inbox) && isHeldRoute(originalSnapshot);
        const key = originalSnapshot.identityKey ?? "";
        if (singleton) await lockIdentityHoldKey(tx, key);
        const d = integrationInboxDeliveries;
        const original = singleton
          ? (
              await tx
                .select()
                .from(d)
                .where(
                  and(
                    exactTuple(sql`integration_inbox_deliveries`, originalId),
                    eq(d.identityKey, key),
                    eq(d.inboxId, originalSnapshot.inboxId),
                    remoteInbox(sql`${d.inboxId}`),
                  ),
                )
                .for("update")
            )[0]
          : (await lockIdentityHoldGroup(tx, key)).find((row) => row.id === originalId);
        if (!original) throw new RoutingRetry("subject_changed");
        const retired =
          original.status === "settled" && original.reason === "deleted_before_identity";
        const retained = remoteRoutingEvidence(inbox)?.routing.retraction;
        if (retained) {
          if (
            !inbox.isDelete ||
            retained.deliveryId !== originalId ||
            retained.receiptId !== original.receiptId
          )
            throw new RoutingRefusal("subject_changed");
          if (!canRetractHeldOriginal(original)) throw new RoutingRetry("subject_changed");
        } else if (
          original.status !== "awaiting_identity" &&
          !retired &&
          !(isHeldRoute(original) && original.status === "pending" && !original.taskId)
        )
          throw new RoutingRetry("subject_changed");
        const origin = original.destinationProjectId ?? original.createProjectId;
        if (origin && delivery.createProjectId !== origin)
          throw new RoutingRetry("subject_changed");
        const source = await loadEffectiveInboxByDeliveryId(tx, originalId);
        if (
          !source ||
          source.actor.providerUserId !== inbox.actor.providerUserId ||
          inbox.actor.machine ||
          inbox.actor.isBot ||
          source.accountId !== inbox.accountId ||
          source.connectionKey !== inbox.connectionKey ||
          source.provider !== inbox.provider
        )
          throw new RoutingRefusal("context_only");
        const live = await lockRoutingDelivery(tx, delivery);
        await subjectLock(tx, inbox);
        const slot = await readSubject(tx, inbox);
        if (
          slot?.canonicalDeliveryId !== originalId ||
          slot.handoff !== "awaiting_identity" ||
          (retained && slot.taskId)
        )
          throw new RoutingRetry("subject_changed");
        const heldDestination =
          origin && remoteRoutingEvidence(inbox)
            ? await readOriginalForgeDestination(tx, source, origin)
            : undefined;
        const marker = heldDestination && {
          projectId: heldDestination.anchor.projectId,
          remoteId: heldDestination.anchor.remoteId,
          activationEpoch: heldDestination.activationEpoch,
        };
        const prior = marker
          ? provisionalMutations(slot).find((candidate) =>
              sameMutationDestination(candidate, marker),
            )
          : slot;
        if (retired) {
          if (!prior?.tombstone) throw new RoutingRetry("subject_changed");
          await settleRoutingDelivery(tx, live, "ignored", "deleted_before_identity", {
            destinationProjectId: origin,
            canonicalDeliveryId: originalId,
          });
          return;
        }
        const type = getIntegrationProvider(inbox.provider).eventTypes[inbox.eventType];
        if (!type?.compareSubjectRevision) throw new RoutingRefusal("revision_comparator_missing");
        if (
          prior?.winningRevision !== null &&
          prior?.winningRevision !== undefined &&
          type.compareSubjectRevision(inbox.subjectRevision ?? "", prior.winningRevision) <= 0
        ) {
          await settleRoutingDelivery(tx, live, "ignored", "stale_revision");
          return;
        }
        await tx
          .update(integrationSubjects)
          .set({
            winningRevision: inbox.subjectRevision,
            winningContent: {
              ...content(inbox),
              ...(inbox.isDelete && isHeldRoute(original)
                ? { retractedOriginal: semanticOriginal(source) }
                : {}),
              ...(stagingAuthority
                ? {
                    stagingAuthority,
                    stagedSender: { ...inbox.actor },
                    stagedAccessTarget: { ...inbox.accessTarget },
                    stagedType: inbox.eventType,
                  }
                : {}),
              ...(marker
                ? {
                    ...(inbox.isDelete ? { stagingAuthority: marker } : {}),
                    ...retainOtherForgeMutations(slot, marker),
                  }
                : {}),
            },
            tombstone: inbox.isDelete,
            reopenAuthority: (prior?.reopenAuthority ?? true) && inbox.reopenAuthority,
            updatedAt: dbNow(),
          })
          .where(subjectWhere(inbox, slot));
        if (inbox.isDelete) {
          if (original.status !== "settled")
            await (singleton ? settleStagedHold : settleIdentityHeldDelivery)(
              tx,
              original,
              "deleted_before_identity",
            );
          if (isHeldRoute(original)) {
            for (const copy of await verifiedPendingCopies(tx, source, true))
              await settleStagedHold(tx, copy, "deleted_before_identity");
          }
        }
        await settleRoutingDelivery(
          tx,
          live,
          inbox.isDelete ? "ignored" : "followup",
          inbox.isDelete ? "deleted_before_identity" : "edited",
          {
            destinationProjectId: original.destinationProjectId ?? original.createProjectId,
            canonicalDeliveryId: originalId,
            appliedRevision: inbox.subjectRevision,
          },
        );
      });
      return true;
    }
  }
  return false;
}

export const routeInputMutation: RoutingStageHook = async (db, context) => {
  let { inbox } = context;
  const { delivery } = context;
  if (delivery.inputRearmedAt) return routeRearmedMutation(db, context);
  if (!inbox.subjectKey || inbox.subjectRevision === null)
    throw new RoutingRefusal("invalid_subject");
  if (await routeIdentityHeldMutation(db, context)) return true;
  const retraction = remoteRoutingEvidence(inbox)?.routing.retraction;
  if (!retraction && (await routePassiveContextMutation(db, context))) return true;
  const snapshot = await db.transaction(async (tx) => {
    await lockRemoteRouting(tx, inbox);
    return readSubject(tx, inbox);
  });
  // A delete frozen during a hold can only follow that exact input into correction.
  if (
    retraction &&
    (!inbox.isDelete || !snapshot?.taskId || snapshot.canonicalDeliveryId !== retraction.deliveryId)
  )
    throw new RoutingRefusal("subject_changed");
  const [decisionOriginal] = snapshot?.canonicalDeliveryId
    ? await db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, snapshot.canonicalDeliveryId))
    : [];
  if (decisionOriginal && inbox.actor.isBot && !inbox.actor.machine) {
    inbox = withWakeBotDelivery(inbox, decisionOriginal);
    context.inbox = inbox;
  }
  const [decisionRoot] = decisionOriginal?.decisionKey
    ? await db
        .select()
        .from(integrationInboxDeliveries)
        .where(
          eq(
            integrationInboxDeliveries.id,
            decisionOriginal.decisionGroupId ?? decisionOriginal.id,
          ),
        )
    : [];
  const lockDecision = async (tx: Tx) => {
    if (decisionOriginal?.decisionKey) await lockDecisionGroup(tx, decisionOriginal.decisionKey);
  };
  const [owner] = snapshot?.taskId
    ? await db.select().from(tasks).where(eq(tasks.id, snapshot.taskId))
    : [];
  if (snapshot?.taskId && !owner) {
    await db.transaction(async (tx) => {
      const live = await lockRoutingDelivery(tx, delivery);

      await settleRoutingDelivery(tx, live, "ignored", "task_terminal");
    });
    return true;
  }
  const admission = snapshot && subjectRoutingBasis(snapshot);
  const correctionSource =
    owner?.codeTarget &&
    remoteRoutingEvidence(inbox) &&
    !admission?.claimId &&
    decisionOriginal &&
    admission?.originalId === decisionOriginal.id
      ? await loadEffectiveInboxByDeliveryId(db, decisionOriginal.id)
      : undefined;
  const sourceWitness = correctionSource ? await prepareRoutingWitness(db, correctionSource) : null;
  let documentAttachments = emptyHumanTextAttachments();
  const sameSlot = (slot?: Subject) =>
    slot?.connectionKey === snapshot?.connectionKey &&
    slot?.taskId === snapshot?.taskId &&
    slot?.canonicalDeliveryId === snapshot?.canonicalDeliveryId;
  const result = await db.transaction(async (tx) => {
    await prepareForgeRoutingWinner(tx, inbox, delivery);
    const remote = remoteRoutingEvidence(inbox);
    const expectedOrigin = remote && owner ? owner.projectId : delivery.createProjectId;
    if (remote) {
      if (!sameSlot(await readSubject(tx, inbox))) throw new RoutingRetry("subject_changed");
      const origin = await readMutationOrigin(tx, inbox);
      if (origin && origin !== expectedOrigin) throw new RoutingRefusal("owner_changed");
      const canonical = await readFrozenForgeOwner(tx, inbox);
      if (canonical && "refused" in canonical) throw new RoutingRefusal(canonical.refused);
      if (owner) {
        if (canonical?.taskId !== owner.id || canonical.task.projectId !== owner.projectId)
          throw new RoutingRefusal("owner_changed");
      } else if (canonical && canonical.task.projectId !== delivery.createProjectId) {
        // A conversation can acquire an owner while the mutation waits. Recheck
        // that owner, but stage at the frozen attachment until the comment routes.
        const access = await checkFrozenForgeDestination(tx, remote, {
          projectId: canonical.task.projectId,
        });
        if ("refused" in access) throw new RoutingRefusal(access.refused);
      }
    }
    if (owner && !inbox.isDelete)
      await prepareRoutingHumanDocumentRefParticipants(tx, [
        {
          inbox,
          delivery,
          taskId: owner.id,
          projectId: owner.projectId,
          machineUserId: owner.createdBy,
        },
      ]);
    await lockRoutingAccountPrefix(tx, [inbox.accountId]);
    documentAttachments = emptyHumanTextAttachments();
    let userId: string | undefined;
    let sourceAuthorization: RoutingSourceAuthorization | undefined;
    let stagingAuthority: JsonObject | undefined;
    let originalUserId: string | undefined;
    if (owner) {
      if (correctionSource) {
        const access = await lockOriginalDestination(tx, {
          inbox: correctionSource,
          projectId: owner.projectId,
          stage: "mutation",
          machineUserId: owner.createdBy,
          subscriptionId: decisionOriginal?.selectedSubscriptionId ?? undefined,
        });
        if (!("refused" in access)) {
          const author = await authorizeRoutingActor(
            tx,
            correctionSource,
            owner.projectId,
            owner.createdBy,
            sourceWitness,
          );
          if (!("refused" in author)) originalUserId = author.userId;
        }
      }
      delivery.destinationProjectId = owner.projectId;
      const destination = { inbox, projectId: owner.projectId, stage: "mutation" };
      await withRoutingAuthorityPrefix(tx, async () => {
        await lockRoutingAuthorityFences(tx, [
          {
            identity: destinationAuthorityIdentity(destination),
            acquire: async (prefix) => {
              const access = await lockDestinationAccess(prefix, destination);
              if ("refused" in access) throw new RoutingRefusal(access.refused);
            },
          },
        ]);
        await lockRoutingHumanTaskRefAuthorities(tx);
      });
      await lockDecision(tx);
      const actor = await authorizeRoutingActor(
        tx,
        inbox,
        owner.projectId,
        owner.createdBy,
        context.witness,
      );
      if ("refused" in actor) throw new RoutingRefusal("context_only");
      userId = actor.userId;
      await lockRoutingHumanTaskRefOwners(tx);
      const [locked] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, owner.id), eq(tasks.projectId, owner.projectId)))
        .for(TASK_ROW_LOCK);
      if (!locked) throw new RoutingRetry("subject_changed");
    } else {
      stagingAuthority = await getIntegrationProvider(inbox.provider).mutationStaging?.lock(tx, {
        inbox,
        delivery,
        authority: context.mutationStagingAuthority ?? null,
      });
      if (decisionOriginal?.decisionKey && decisionRoot?.createProjectId) {
        const access = await lockDestinationAccess(tx, {
          inbox,
          projectId: decisionRoot.createProjectId,
          stage: "decision_mutation",
        });
        if ("refused" in access) throw new RoutingRefusal(access.refused);
      }
      await lockDecision(tx);
      userId = (await authorizeUnroutedActor(tx, context)).userId;
    }
    if (snapshot?.canonicalDeliveryId) {
      const rootId = decisionOriginal?.decisionGroupId ?? decisionOriginal?.id;
      const rows = await tx
        .select()
        .from(integrationInboxDeliveries)
        .where(
          or(
            eq(integrationInboxDeliveries.id, delivery.id),
            eq(integrationInboxDeliveries.id, snapshot.canonicalDeliveryId),
            ...(decisionOriginal?.decisionKey && rootId
              ? [
                  eq(integrationInboxDeliveries.id, rootId),
                  eq(integrationInboxDeliveries.decisionGroupId, rootId),
                ]
              : []),
          ),
        )
        .orderBy(asc(integrationInboxDeliveries.id))
        .for("update");
      const original = rows.find((row) => row.id === snapshot.canonicalDeliveryId);
      if (retraction) {
        if (
          original?.status !== "settled" ||
          original.taskId !== owner?.id ||
          original.receiptId !== retraction.receiptId ||
          (original.decision !== "created" && original.decision !== "followup")
        )
          throw new RoutingRefusal("subject_changed");
        const [receipt] = await tx
          .select()
          .from(integrationReceipts)
          .where(eq(integrationReceipts.id, retraction.receiptId))
          .for("share");
        if (
          !receipt ||
          receipt.taskId !== original.taskId ||
          receipt.decision !== original.decision
        )
          throw new RoutingRefusal("subject_changed");
      }
      if (
        (original?.decisionKey ?? null) !== (decisionOriginal?.decisionKey ?? null) ||
        (original?.decisionGroupId ?? null) !== (decisionOriginal?.decisionGroupId ?? null) ||
        original?.decisionGeneration !== decisionOriginal?.decisionGeneration ||
        original?.decisionActivatedAt?.getTime() !==
          decisionOriginal?.decisionActivatedAt?.getTime()
      )
        throw new RoutingRetry("decision_group_changed");
    }
    const live = await lockRoutingDelivery(tx, delivery);

    if (owner) {
      await lockTaskRoutingKeys(tx, owner.id);
      const basis = snapshot ? subjectRoutingBasis(snapshot) : null;
      const original = snapshot?.canonicalDeliveryId
        ? await loadEffectiveInboxByDeliveryId(tx, snapshot.canonicalDeliveryId)
        : undefined;
      sourceAuthorization = await resolveRoutingSourceAuthorization(tx, context, owner, {
        ...(basis ? { channelId: basis.sourceChannelId } : {}),
        inbox: original,
      });
    }
    await subjectLock(tx, inbox);
    let slot = await readSubject(tx, inbox);
    const origin = await readMutationOrigin(tx, inbox);
    if (origin && origin !== expectedOrigin) {
      if (remote) throw new RoutingRefusal("owner_changed");
      throw new RoutingRetry("subject_changed");
    }
    if (!sameSlot(slot)) throw new RoutingRetry("subject_changed");
    // A verified original's deletion is final across attachment-local histories.
    if (remote && !owner && slot?.tombstone && slot.winningContent?.retractedOriginal) {
      await settleRoutingDelivery(tx, live, "ignored", "stale_revision");
      return;
    }
    const type = getIntegrationProvider(inbox.provider).eventTypes[inbox.eventType];
    if (!type?.compareSubjectRevision) throw new RoutingRefusal("revision_comparator_missing");
    const stagedDestination =
      remote && !owner
        ? forgeMutationDestinationSchema.safeParse(stagingAuthority).data
        : undefined;
    const priorMutation = stagedDestination
      ? provisionalMutations(slot).find((candidate) =>
          sameMutationDestination(candidate, stagedDestination),
        )
      : slot;
    if (
      priorMutation?.winningRevision !== null &&
      priorMutation?.winningRevision !== undefined &&
      type.compareSubjectRevision(inbox.subjectRevision ?? "", priorMutation.winningRevision) <= 0
    ) {
      await settleRoutingDelivery(tx, live, "ignored", "stale_revision", { taskId: slot?.taskId });
      return;
    }
    if (owner) {
      const [state] = await tx.select().from(taskStates).where(eq(taskStates.taskId, owner.id));
      if (!state || state.phase === "closed") {
        await settleRoutingDelivery(tx, live, "ignored", "task_terminal", { taskId: owner.id });
        return;
      }
    }
    if (owner)
      await claimWakeBotDelivery(
        tx,
        owner.id,
        inbox,
        live,
        owner.projectId,
        inbox.wakeBotAuthority?.sponsorUserId ?? owner.createdBy,
      );

    if (!slot) {
      [slot] = await tx
        .insert(integrationSubjects)
        .values({
          accountId: inbox.accountId,
          provider: inbox.provider,
          connectionKey: routingSubjectNamespace(inbox),
          subjectKey: inbox.subjectKey ?? "",
          handoff: "awaiting_original",
          reopenAuthority: inbox.reopenAuthority,
        })
        .returning();
    }
    if (!slot) throw new RoutingRetry("subject_changed");
    if (owner && !sourceAuthorization) throw new RoutingRetry("subject_changed");
    const previousChannelContext = stagedDestination ? null : subjectPreviousChannelContext(slot);
    await tx
      .update(integrationSubjects)
      .set({
        reopenAuthority: (priorMutation?.reopenAuthority ?? true) && inbox.reopenAuthority,
        winningRevision: inbox.subjectRevision,
        winningContent: {
          ...content(inbox),
          ...(!inbox.isDelete && previousChannelContext
            ? { previousChannelContext: { ...previousChannelContext } }
            : {}),
          ...(priorMutation?.winningContent?.wakeBotInput === true ? { wakeBotInput: true } : {}),
          ...(priorMutation?.winningContent?.routingBasis
            ? { routingBasis: priorMutation.winningContent.routingBasis }
            : {}),
          stagedSender: {
            ...inbox.actor,
            ...(userId && !inbox.actor.isBot ? { uncUserId: userId } : {}),
          },
          stagedAccessTarget: { ...inbox.accessTarget },
          stagedType: inbox.eventType,
          ...(stagingAuthority ? { stagingAuthority } : {}),
          materializedOriginal: priorMutation?.winningContent?.materializedOriginal === true,
          correction: priorMutation?.winningContent?.correction === true,
          ...(stagedDestination ? retainOtherForgeMutations(slot, stagedDestination) : {}),
        },
        tombstone: inbox.isDelete,
        updatedAt: dbNow(),
      })
      .where(subjectWhere(inbox, slot));
    live.appliedRevision = inbox.subjectRevision;
    live.canonicalDeliveryId = slot.canonicalDeliveryId;
    if (!owner) {
      if (slot.canonicalDeliveryId && slot.handoff === "awaiting_decision" && inbox.isDelete) {
        const [original] = await tx
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, slot.canonicalDeliveryId));
        if (original) {
          const members = await tx
            .select()
            .from(integrationInboxDeliveries)
            .where(
              and(
                or(
                  eq(integrationInboxDeliveries.id, original.decisionGroupId ?? original.id),
                  eq(
                    integrationInboxDeliveries.decisionGroupId,
                    original.decisionGroupId ?? original.id,
                  ),
                ),
                eq(integrationInboxDeliveries.status, "awaiting_decision"),
              ),
            );
          const keepAnchor =
            original.decisionGroupId === null &&
            members.some(
              (row) => row.id !== original.id && row.reason !== "deleted_before_decision",
            );
          await tx
            .update(integrationInboxDeliveries)
            .set({
              status: keepAnchor ? "awaiting_decision" : "settled",
              decision: "ignored",
              reason: "deleted_before_decision",
              settledAt: dbNow(),
              dueAt: keepAnchor ? original.decisionExpiresAt : null,
            })
            .where(eq(integrationInboxDeliveries.id, original.id));
          if (original.receiptId)
            await tx
              .update(integrationReceipts)
              .set({ decision: "ignored", reason: "deleted_before_decision" })
              .where(eq(integrationReceipts.id, original.receiptId));
          if (
            original.decisionGroupId &&
            !members.some(
              (row) => row.id !== original.id && row.reason !== "deleted_before_decision",
            )
          ) {
            const [anchor] = await tx
              .update(integrationInboxDeliveries)
              .set({
                status: "settled",
                decision: "ignored",
                reason: "deleted_before_decision",
                settledAt: dbNow(),
                dueAt: null,
              })
              .where(eq(integrationInboxDeliveries.id, original.decisionGroupId))
              .returning();
            if (anchor?.receiptId)
              await tx
                .update(integrationReceipts)
                .set({ decision: "ignored", reason: "deleted_before_decision" })
                .where(eq(integrationReceipts.id, anchor.receiptId));
          }
        }
      }
      await settleRoutingDelivery(
        tx,
        live,
        "followup",
        slot.handoff === "awaiting_decision"
          ? inbox.isDelete
            ? "deleted"
            : "edited"
          : "staged_awaiting_original",
      );
      return;
    }
    const documents = inbox.isDelete
      ? { attachments: emptyHumanTextAttachments(), note: "" }
      : await attachRoutingHumanDocumentRefs(tx, {
          inbox,
          delivery: live,
          mode: "mutation",
          sourceChannelIds: [],
          taskId: owner.id,
          userId,
          deferNotices: true,
        });
    documentAttachments = documents.attachments;
    const mutationMessage = (correction: boolean) =>
      completeDeliveryMessage(tx, live.id, renderMutationMessage(inbox, correction, userId));
    const payloadForMutation = (correction: boolean, rendered: string) =>
      withUntrustedNotice(
        [!correction ? previousChannelContext?.text : undefined, documents.note, rendered]
          .filter(Boolean)
          .join("\n\n"),
      );
    const [mailbox] = slot.mailboxEntryId
      ? await tx
          .select()
          .from(taskInputMailbox)
          .where(
            and(eq(taskInputMailbox.id, slot.mailboxEntryId), isNull(taskInputMailbox.drainedAt)),
          )
          .for("update")
      : [];
    if (mailbox) {
      const [canonical] = slot.canonicalDeliveryId
        ? await tx
            .select()
            .from(integrationInboxDeliveries)
            .where(eq(integrationInboxDeliveries.id, slot.canonicalDeliveryId))
        : [];
      const correction =
        slot.winningContent?.materializedOriginal === true ||
        slot.winningContent?.correction === true ||
        canonical?.decision === "created";
      if (inbox.isDelete && !correction) {
        if (canonical?.decisionSequence)
          await settleDecisionRuntimeInput(tx, {
            id: mailbox.id,
            taskId: owner.id,
            integrationDeliveryId: canonical.id,
            notificationId: null,
          });
        await tx.delete(taskInputMailbox).where(eq(taskInputMailbox.id, mailbox.id));
        wakeDueWorkJobs([
          "integration-mailbox-drain",
          "staged-forge-mailbox",
          "staged-forge-inbox-delivery",
          "integration-inbox-delivery",
        ]);
        await tx
          .update(integrationSubjects)
          .set({ mailboxEntryId: null })
          .where(subjectWhere(inbox, slot));
      } else {
        if (!sourceAuthorization) throw new RoutingRetry("subject_changed");
        const message = await mutationMessage(correction);
        const composed = await composeIntegrationInputPayload(tx, {
          taskId: owner.id,
          deliveryId: live.id,
          sourceAuthorization,
          sender: { userId },
          origin: { inbox, authorizedMember: authorizedMemberText(inbox, userId) },
          payload: payloadForMutation(correction, formatForAgent(message.segments)),
          displayBody: message.text,
        });
        const payload = await decorateDeliveryAttachmentInput(tx, live.id, composed.payload);
        await tx
          .update(taskInputMailbox)
          .set({
            deliveryId: live.id,
            payload,
            presentation: mailbox.presentation?.obligation
              ? {
                  ...composed.presentation,
                  obligation: {
                    ...mailbox.presentation.obligation,
                    subjectRevision: inbox.subjectRevision,
                    stagedSource: inbox.accessTarget,
                    stagedActor: inbox.actor,
                  },
                }
              : composed.presentation,
            claimToken: null,
            claimUntil: null,
            retryAttempts: 0,
            retryNotBefore: null,
            retryGaveUpAt: null,
            dueAt: dbNow(),
            sender: { userId },
            sourceChannelIds: routingSourceChannelIds(tx, owner.id, live.id, sourceAuthorization),
          })
          .where(eq(taskInputMailbox.id, mailbox.id));
        await linkDeliveryAttachments(tx, live.id, { mailboxEntryId: mailbox.id });
      }
      // A mailbox entry stands in for no notice.
      await reserveDocumentAttachmentNoticesInTransaction(
        tx,
        documents.attachments.notices,
        documents.attachments.emitted,
      );
      await settleRoutingDelivery(tx, live, "followup", inbox.isDelete ? "deleted" : "edited", {
        taskId: owner.id,
        destinationProjectId: owner.projectId,
      });
      if (userId && authorizedMemberText(inbox, userId))
        await recordHumanTaskActionInEntityMutation(tx, { taskId: owner.id, userId });
      return;
    }
    const [pending] = slot.pendingInputId
      ? await tx
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.id, slot.pendingInputId))
      : [];
    let removed = false;
    // A delete without a correction withdraws the input for good; otherwise
    // the replacement input below takes over the notices it stood in for.
    const replacementFollows =
      !inbox.isDelete ||
      slot.winningContent?.correction === true ||
      slot.winningContent?.materializedOriginal === true;
    if (pending?.dispatchClaimedAt === null) {
      await tx.select().from(taskStates).where(eq(taskStates.taskId, owner.id)).for("update");
      await tx
        .select()
        .from(agents)
        .where(and(eq(agents.id, pending.targetAgentId), eq(agents.taskId, owner.id)))
        .for("update");
      removed = (
        await terminallyRemovePendingInput(tx, {
          identity: { id: pending.id, deliveryAttemptId: null, sentSpawnIncarnationId: null },
          reason: "dropped",
          ...(replacementFollows ? {} : { restoreCoveredNotices: documents.attachments.emitted }),
        })
      ).removed;
    }
    const withdrawnNotices =
      removed && replacementFollows
        ? await liveCoveredAttachmentNoticeTriggers(tx, pending?.coveredAttachmentNotices)
        : [];
    const correctionRequired =
      !removed ||
      slot.winningContent?.correction === true ||
      slot.winningContent?.materializedOriginal === true;
    if (removed && !inbox.isDelete && !correctionRequired && pending)
      await resetDecisionRuntimeInput(tx, pending);
    let input: Awaited<ReturnType<typeof deliverIntegrationFollowUp>> | undefined;
    if (!sourceAuthorization) throw new RoutingRetry("subject_changed");
    const message =
      !inbox.isDelete || correctionRequired ? await mutationMessage(correctionRequired) : undefined;
    const mail = remote && message ? await import("./owed-input") : undefined;
    const replacementSlot =
      mail && slot.canonicalDeliveryId && removed && pending
        ? await mail.lockReplacementSlot(tx, owner.id, pending.dispatchGuard)
        : undefined;
    if (message !== undefined) {
      if (remote) context.latestFailureOwner = owner.id;
      const rendered = formatForAgent(message.segments);
      input = await deliverIntegrationFollowUp(tx, {
        task: owner,
        delivery: live,
        replacementSlot,
        replacesScalarRequeue:
          removed &&
          pending?.dispatchGuard?.kind === "integration_input" &&
          pending.dispatchGuard.scalarRequeue,
        sourceAuthorization,
        payload: payloadForMutation(correctionRequired, rendered),
        displayBody: message.text,
        sender: { userId },
        origin: { inbox, authorizedMember: authorizedMemberText(inbox, userId) },
        attachmentNotices: {
          triggers: [
            ...documents.attachments.notices,
            ...withdrawnNotices.filter(
              (withdrawn) =>
                !documents.attachments.notices.some(
                  (trigger) => trigger.notificationId === withdrawn.notificationId,
                ),
            ),
          ],
          emitted: documents.attachments.emitted,
          authoredText: documents.attachments.authoredText,
          deliveredText: rendered,
        },
      });
    }
    if (mail && input?.mailboxId && slot.canonicalDeliveryId) {
      const basis = subjectRoutingBasis(slot);
      if (!basis?.revisionId) throw new RoutingRefusal("owner_unauthorized");
      if (correctionSource && (!originalUserId || originalUserId !== basis.originalUserId))
        throw new RoutingRefusal("context_only");
      input.mailboxId = await mail.retainMailAdmission(
        tx,
        {
          taskId: owner.id,
          mailboxId: input.mailboxId,
          revisionId: basis.revisionId,
          claimId: basis.claimId,
          delivery: live,
          originalId: slot.canonicalDeliveryId,
          correctionSource,
          targetAdoption: basis.targetAdoption,
          originalUserId: basis.originalUserId,
          reopen: basis.reopen,
          replacementSlot,
        },
        inbox,
        inbox,
      );
    }
    if (removed && !correctionRequired && slot.canonicalDeliveryId)
      await tx
        .update(integrationInboxDeliveries)
        .set({ pendingInputId: input?.pendingInputId ?? null })
        .where(
          and(
            eq(integrationInboxDeliveries.id, slot.canonicalDeliveryId),
            isNotNull(integrationInboxDeliveries.decisionSequence),
          ),
        );
    await tx
      .update(integrationSubjects)
      .set({
        pendingInputId: input?.pendingInputId ?? null,
        mailboxEntryId: input?.mailboxId ?? null,
        reopenAuthority: slot.reopenAuthority && inbox.reopenAuthority,
        winningContent: {
          ...content(inbox),
          ...(!inbox.isDelete && previousChannelContext
            ? { previousChannelContext: { ...previousChannelContext } }
            : {}),
          ...(slot.winningContent?.routingBasis
            ? { routingBasis: slot.winningContent.routingBasis }
            : {}),
          stagedSender: {
            ...inbox.actor,
            ...(userId && !inbox.actor.isBot ? { uncUserId: userId } : {}),
          },
          stagedAccessTarget: { ...inbox.accessTarget },
          stagedType: inbox.eventType,
          correction: correctionRequired,
          materializedOriginal: slot.winningContent?.materializedOriginal === true,
        },
      })
      .where(subjectWhere(inbox, slot));
    await settleRoutingDelivery(tx, live, "followup", inbox.isDelete ? "deleted" : "edited", {
      taskId: owner.id,
      destinationProjectId: owner.projectId,
      pendingInputId: input?.pendingInputId ?? null,
    });
    if (userId && authorizedMemberText(inbox, userId))
      await recordHumanTaskActionInEntityMutation(tx, { taskId: owner.id, userId });
    return input;
  });
  await publishHumanTextAttachments(db, documentAttachments);
  if (result?.event) await publishInsertedTaskEvent(db, result.event);
  if (owner && !remoteRoutingEvidence(inbox))
    await ensurePendingInputsDrainableForTask(db, owner.id);
  return true;
};
