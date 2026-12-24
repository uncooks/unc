import { lockedFollowupRemovalRetryAt } from "@/server/engine/agent-data-removal";
import { lockProjectCoverage, checkRetainedAccess } from "@/server/git/remote-connection";
import { AccountDeletionStartedError } from "@/server/db/account-deletion-authority";
import {
  completeChild,
  exactTuple,
  remoteInbox,
  remoteInboxIds,
  repairCandidate,
  stagedMailRange,
  stagedRepairPage,
} from "./staged-repair";
import {
  deferUnresolvedScalarPrefix,
  retireParkedInput,
  canonicalSubjectTuple,
  checkMailPosition,
  prepareMailAuthority,
  checkMailOwner,
  wakeMailHead,
} from "./owed-input";
import { describeDbError } from "@/server/db/error";
import { lockRemoteRouting, routingSubjectNamespace } from "../forge/remote-routing";
import {
  discoveryLaneSql,
  isMachineDelivery,
  isStagedForgeDelivery,
  routingDeliveryLaneSql,
  scalarMailboxSql,
  type RoutingDeliveryLane,
} from "./delivery-lane";
import { timestamptzArg } from "@/server/db/clock-arg";
import { forgeRuntimeWaitCode, mailboxHeadSql, routingWaitSql } from "./runtime-wait";
import {
  routingRuntimeNotHeldSql,
  repositoryRuntimeNotHeldSql,
} from "@/server/runtime/repository-reach";
import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import {
  lockFailureRecipientCandidates,
  readReceiptTaskId,
  recordDeadLetterTaskEvents,
} from "./dead-letter-events";
import { routingExternalReport } from "./external-failure";
import { readSubject, stagedInbox } from "./mutations";
import {
  lockRoutingAccountPrefix,
  destinationFenceSortKey,
  lockDestinationAccess,
} from "./access-fence";
import { freezeDocumentAwareInput } from "@/server/engine/document-manifest";
import { settleDecisionRuntimeInput } from "./decision-runtime-order";
import { resolveChannelInputRecipient } from "./channel-recipient";
import { recordChannelInputStatus } from "../outbound/status-snapshot";
import { effectiveInbox, loadEffectiveInboxByDeliveryId } from "./occurrence-preparation";
import {
  assertRoutingSourceAuthorization,
  resolveRoutingSourceAuthorization,
  routingSourceChannelIds,
  rememberStagedRoutingSource,
  stagedRoutingSource,
  StagedSenderIneligible,
  type RoutingSourceAuthorization,
} from "./source-channel";
import { isDeepStrictEqual } from "node:util";
import { inheritPrivateAccessPreparation } from "./private-access";
import { and, asc, eq, inArray, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import { ulid } from "ulid";
import {
  pendingAgentInputs,
  agents,
  taskInputMailbox,
  tasks,
  taskStates,
  integrationInbox,
  integrationInboxDeliveries,
  integrationReceipts,
  integrationSubjects,
  taskChannels,
  users,
} from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import {
  insertPendingAgentInput,
  type EmittedSystemInputs,
  type EventRow,
} from "@/server/engine/pending-input-insert";
import {
  reserveDocumentAttachmentNoticesInTransaction,
  reserveUncitedDocumentAttachmentNoticesInTransaction,
  restoreCoveredAttachmentNoticesInTransaction,
  type DocumentAttachmentNoticeCoordinatorTarget,
  type DocumentAttachmentNoticeTrigger,
} from "@/server/engine/document-attachments";
import type { SystemInputSender } from "@/server/engine/system-input-payload";
import type { IntegrationInputPresentationJson } from "@/server/db/json-types";
import type { Tx } from "@/server/task-state/tx";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { getDb, type AppDb } from "@/server/db/client";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import { ensurePendingInputsDrainableForTask } from "@/server/engine/delivery";
import {
  claimDueRows,
  completeDueRow,
  releaseDueRow,
  type DueWorkClaimOptions,
  defineDueClaim,
  type DueClaim,
  registerDueWorkJob,
  registeredDueWorkJobs,
  runDueWorkJobBatch,
  type DueWorkJob,
} from "@/server/scheduler/due-work";
import { integrationMailboxColumns } from "@/server/scheduler/due-work-columns";
import { authorizeRoutingActor, prepareRoutingWitness, withEffectiveActor } from "./eligibility";
import { subjectRoutingBasis } from "./subject-basis";
import { logRoutingDiagnostic } from "./diagnostics";
import {
  RoutingDeferred,
  RoutingRefusal,
  RoutingRemovalDeferred,
  RoutingRetry,
} from "./settlement-errors";
import { lockIntegrationSubject } from "./subject-lock";
import {
  getIntegrationProvider,
  scopedKey,
  type InboxDelivery,
  type InboxOccurrence,
} from "./registry";
import { decorateDeliveryAttachmentInput, linkDeliveryAttachments } from "./attachments";

import { formatUserWire } from "@/server/ids/wire";
import { formatIntegrationInputSource } from "@/server/engine/messages/channels";
import { withUntrustedNotice } from "@/server/engine/messages/untrusted-input";
import { matchesChannelContextSource } from "./channel-context";
import { isDetachedManualChannel, matchesTaskChannel } from "./channel-identity";

type IntegrationPresentation = NonNullable<(typeof taskInputMailbox.$inferSelect)["presentation"]>;
const INTEGRATION_DISPLAY_BODY_MAX_CHARS = 16_000;

/** Template rendering may clip a UTF-16 string; keep the stored display facts JSONB-safe. */
function safePresentationText(text: string): string {
  return text.replaceAll("\u0000", "").toWellFormed();
}

function boundedPresentationBody(text: string): string {
  const safe = safePresentationText(text);
  if (safe.length <= INTEGRATION_DISPLAY_BODY_MAX_CHARS) return safe;
  let end = INTEGRATION_DISPLAY_BODY_MAX_CHARS - 1;
  const last = safe.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `${safe.slice(0, end)}…`;
}

interface IntegrationInput {
  scalarRequeue?: boolean;
  sourceAuthorization: RoutingSourceAuthorization;
  taskId: string;
  deliveryId: string;
  payload: string;
  sender: SystemInputSender;
  presentation?: IntegrationPresentation;
  createdAt?: Date;
  /** Deferred attachment notices of this delivery, reserved beside its input. */
  attachmentNotices?: IntegrationAttachmentNotices;
}

export type IntegrationAdmission = IntegrationInput & {
  replacementSlot?: typeof taskInputMailbox.$inferSelect;
  displayBody: string;
  origin: {
    inbox: InboxOccurrence;
    authorizedMember: boolean;
    extraSourceChannelIds?: string[];
  };
};

/** Compose once at admission from the transaction's authorized source metadata. */
export async function composeIntegrationInputPayload(
  tx: Tx,
  input: Pick<
    IntegrationAdmission,
    | "taskId"
    | "deliveryId"
    | "sourceAuthorization"
    | "sender"
    | "origin"
    | "payload"
    | "displayBody"
  >,
): Promise<{ payload: string; presentation: IntegrationPresentation }> {
  const { inbox, authorizedMember, extraSourceChannelIds = [] } = input.origin;
  const sourceIds = [
    ...new Set([
      ...routingSourceChannelIds(tx, input.taskId, input.deliveryId, input.sourceAuthorization),
      ...extraSourceChannelIds,
    ]),
  ];
  const sources = sourceIds.length
    ? await tx
        .select()
        .from(taskChannels)
        .where(and(eq(taskChannels.taskId, input.taskId), inArray(taskChannels.id, sourceIds)))
    : [];
  const eligible = sources.filter((channel) => !isDetachedManualChannel(channel));
  const trigger = getIntegrationProvider(inbox.provider).deriveTriggerChannel?.(inbox);
  const exact = trigger ? eligible.filter((channel) => matchesTaskChannel(channel, trigger)) : [];
  const matching =
    exact.length === 1
      ? exact
      : eligible.filter((channel) => matchesChannelContextSource(channel, inbox, trigger));
  const channel = matching.length === 1 ? matching[0] : undefined;
  const arrival =
    channel && (channel.status === "active" || channel.status === "closed")
      ? { channelId: channel.id, closed: channel.status === "closed" }
      : null;
  const [member] =
    authorizedMember && input.sender.userId
      ? await tx.select({ name: users.name }).from(users).where(eq(users.id, input.sender.userId))
      : [];
  const eventType = inbox.eventType.startsWith(`${inbox.provider}.`)
    ? inbox.eventType
    : `${inbox.provider}.${inbox.eventType}`;
  const line = formatIntegrationInputSource({
    sender: member
      ? { kind: "member", handle: formatUserWire(member.name) }
      : inbox.actor.isBot && !inbox.actor.machine
        ? { kind: "bot" }
        : { kind: "event", eventType },
    provider: inbox.provider,
    arrival,
    ownerOnly: sources.some((source) => source.privacy === "private"),
  });
  const providerUserId = safePresentationText(inbox.actor.providerUserId);
  const login =
    typeof inbox.envelope.subject.actorLogin === "string"
      ? { login: safePresentationText(inbox.envelope.subject.actorLogin) }
      : {};
  const author: IntegrationInputPresentationJson["author"] = inbox.actor.machine
    ? { kind: "machine" }
    : authorizedMember && input.sender.userId
      ? {
          kind: "member",
          userId: safePresentationText(input.sender.userId),
          providerUserId,
          ...login,
        }
      : inbox.actor.isBot
        ? { kind: "bot", providerUserId, ...login }
        : { kind: "external", providerUserId, ...login };
  return {
    payload: withUntrustedNotice([line, input.payload].join("\n\n")),
    presentation: {
      body: boundedPresentationBody(input.displayBody),
      integration: {
        provider: safePresentationText(inbox.provider),
        eventType: safePresentationText(eventType),
        author,
        ...(channel
          ? {
              channel: {
                id: safePresentationText(channel.id),
                provider: safePresentationText(channel.provider),
                kind: safePresentationText(channel.kind),
                ...(channel.status === "closed" ? { closed: true as const } : {}),
              },
            }
          : {}),
      },
    },
  };
}

/** The grants a delivery's text made, and that text as its input carries it. */
export interface IntegrationAttachmentNotices {
  triggers: readonly DocumentAttachmentNoticeTrigger[];
  emitted: EmittedSystemInputs;
  authoredText: string;
  /** The authored text as rendered into the input, before decorations and footers. */
  deliveredText: string;
  exactTarget?: DocumentAttachmentNoticeCoordinatorTarget;
}

/** Caller holds the task and delivery locks. FIFO timestamps follow the coordinator's tail. */
async function insertIntegrationPendingInput(
  tx: Tx,
  input: IntegrationInput & { coordinatorId: number; slotId?: string },
) {
  assertRoutingSourceAuthorization(tx, input.taskId, input.deliveryId, input.sourceAuthorization);
  const recipientId = await resolveChannelInputRecipient(tx, input);
  const [recipient] = await tx
    .select({ wireName: agents.wireName })
    .from(agents)
    .where(and(eq(agents.id, recipientId), eq(agents.taskId, input.taskId)));
  if (!recipient) throw new RoutingRetry("mailbox_coordinator_missing");
  const notices = input.attachmentNotices;
  // Reserved ahead of the tail read, so a notice still owed precedes this input.
  const coveredAttachmentNotices = notices
    ? await reserveUncitedDocumentAttachmentNoticesInTransaction(
        tx,
        notices.triggers,
        notices.emitted,
        {
          authoredText: notices.authoredText,
          delivered: { targetAgentId: recipientId, text: notices.deliveredText },
        },
        notices.exactTarget,
      )
    : [];
  const inserted = await appendIntegrationInput(
    tx,
    input,
    recipientId,
    recipient.wireName,
    `integration:${input.deliveryId}`,
    coveredAttachmentNotices,
    {
      kind: "integration_input",
      slotId: input.slotId ?? null,
      deliveryId: input.deliveryId,
      staged: !!input.presentation?.obligation,
      ...(input.scalarRequeue ? { scalarRequeue: true } : {}),
    },
  );
  if (inserted.row)
    await linkDeliveryAttachments(tx, input.deliveryId, { pendingInputId: inserted.row.id });
  else if (notices)
    await restoreCoveredAttachmentNoticesInTransaction(
      tx,
      coveredAttachmentNotices,
      notices.emitted,
    );
  return inserted;
}

/** Match the Slack predecessor probe. Only direct insertion copies the marker;
 * a parked delivery keeps its mailbox position instead. */
export function integrationInputIdentity(
  inbox: InboxOccurrence,
  delivery: InboxDelivery,
  replacesScalarRequeue = false,
) {
  return {
    deliveryId: delivery.id,
    scalarRequeue:
      inbox.provider === "slack" &&
      delivery.decisionSequence === null &&
      (delivery.inputRearmedAt !== null || replacesScalarRequeue),
  };
}

/** Backlog admission is serialized by the caller's task lock. */
export async function insertIntegrationInput(
  tx: Tx,
  input: IntegrationAdmission & { coordinatorId: number | null; started: boolean },
): Promise<{ pendingInputId: string | null; mailboxId: string | null; event?: EventRow }> {
  assertRoutingSourceAuthorization(tx, input.taskId, input.deliveryId, input.sourceAuthorization);
  const staged = isStagedForgeDelivery(input.origin.inbox);
  // A locked replacement slot preserves its position. Every new staged input
  // must wait for scalar recovery, including corrections on an open task.
  if (staged && !input.replacementSlot) await deferUnresolvedScalarPrefix(tx, input.taskId);
  if (!staged)
    await recordChannelInputStatus(
      tx,
      input.taskId,
      input.deliveryId,
      routingSourceChannelIds(tx, input.taskId, input.deliveryId, input.sourceAuthorization),
    );
  const composed = await composeIntegrationInputPayload(tx, input);
  input = {
    ...input,
    presentation: composed.presentation,
    payload: await decorateDeliveryAttachmentInput(tx, input.deliveryId, composed.payload),
  };
  if (!staged) {
    const [placeholder] = await tx
      .select()
      .from(taskInputMailbox)
      .where(and(undrained(input.taskId), eq(taskInputMailbox.deliveryId, input.deliveryId)));
    if (placeholder) {
      await checkMailPosition(tx, input.taskId, input.deliveryId);
      await tx
        .update(taskInputMailbox)
        .set({
          payload: input.payload,
          sender: input.sender,
          presentation: input.presentation,
          sourceChannelIds: routingSourceChannelIds(
            tx,
            input.taskId,
            input.deliveryId,
            input.sourceAuthorization,
          ),
          dueAt: input.started ? dbNow() : null,
        })
        .where(eq(taskInputMailbox.id, placeholder.id));
      return { mailboxId: placeholder.id, pendingInputId: null };
    }
  }
  const [backlog] = staged
    ? []
    : await tx
        .select({ id: taskInputMailbox.id })
        .from(taskInputMailbox)
        .where(undrained(input.taskId))
        .limit(1);
  if (staged || input.coordinatorId === null || !input.started || backlog) {
    const [entry] = await tx
      .insert(taskInputMailbox)
      .values({
        taskId: input.taskId,
        deliveryId: input.deliveryId,
        payload: input.payload,
        sender: input.sender,
        presentation: input.presentation,
        sourceChannelIds: routingSourceChannelIds(
          tx,
          input.taskId,
          input.deliveryId,
          input.sourceAuthorization,
        ),
        dueAt: input.coordinatorId !== null && input.started ? dbNow() : null,
      })
      .onConflictDoNothing()
      .returning();
    if (entry) await linkDeliveryAttachments(tx, input.deliveryId, { mailboxEntryId: entry.id });
    if (entry?.dueAt)
      wakeDueWorkJobs([staged ? "staged-forge-mailbox" : "integration-mailbox-drain"]);
    if (input.attachmentNotices)
      await reserveDocumentAttachmentNoticesInTransaction(
        tx,
        input.attachmentNotices.triggers,
        input.attachmentNotices.emitted,
        input.attachmentNotices.exactTarget,
      );
    return { pendingInputId: null, mailboxId: entry?.id ?? null };
  }
  const inserted = await insertIntegrationPendingInput(tx, {
    ...input,
    coordinatorId: input.coordinatorId,
  });
  return { pendingInputId: inserted.row?.id ?? null, mailboxId: null, event: inserted.event };
}

type MailboxEntry = typeof taskInputMailbox.$inferSelect;
interface MailboxClaim {
  id: string;
  claimToken: string;
}
const undrained = (taskId: string) =>
  and(eq(taskInputMailbox.taskId, taskId), isNull(taskInputMailbox.drainedAt));
const mailboxLane = (lane: RoutingDeliveryLane) =>
  lane === "scalar"
    ? scalarMailboxSql()
    : sql`${stagedMailMode(sql`task_input_mailbox.delivery_id`)}='remote_ingress'`;

const drainable = sql`not exists(select from pending_agent_inputs p where p.task_id=task_input_mailbox.task_id and p.integration_delivery_id=task_input_mailbox.delivery_id) and not exists(select from integration_inbox_deliveries parked where parked.id=task_input_mailbox.delivery_id and parked.status<>'settled')`;

/** Arm only after the initial assignment is durable, under the task lock. */
export async function armTaskInputMailbox(tx: Tx, taskId: string): Promise<void> {
  await tx
    .update(taskInputMailbox)
    .set({ dueAt: dbNow() })
    .where(and(undrained(taskId), isNull(taskInputMailbox.dueAt), drainable));
  wakeDueWorkJobs(["integration-mailbox-drain"]);
  if (registeredDueWorkJobs().includes("staged-forge-mailbox"))
    wakeDueWorkJobs(["staged-forge-mailbox"]);
}

const snapshotKey = (entries: MailboxEntry[]) =>
  JSON.stringify(
    entries.map(
      ({ id, deliveryId, sequence, payload, sender, presentation, sourceChannelIds }) => ({
        id,
        deliveryId,
        sequence,
        payload,
        sender,
        presentation,
        sourceChannelIds,
      }),
    ),
  );

export async function refuseMailboxDelivery(
  tx: Tx,
  entry: MailboxEntry,
  reason: string,
  stagedExhaustion = false,
) {
  const [delivery] = await tx
    .update(integrationInboxDeliveries)
    .set({
      status: "settled",
      decision: "refused",
      reason,
      settledAt: dbNow(),
      dueAt: null,
      pendingInputId: null,
      failureOwnerTaskId: null,
    })
    .where(
      and(
        eq(integrationInboxDeliveries.id, entry.deliveryId),
        stagedExhaustion
          ? exactTuple(sql`integration_inbox_deliveries`, entry.deliveryId)
          : undefined,
      ),
    )
    .returning();
  if (delivery?.canonicalDeliveryId) {
    const [slot] = await tx
      .select()
      .from(integrationSubjects)
      .where(
        and(
          eq(integrationSubjects.canonicalDeliveryId, delivery.canonicalDeliveryId),
          stagedExhaustion ? canonicalSubjectTuple(delivery.canonicalDeliveryId) : undefined,
          eq(integrationSubjects.taskId, entry.taskId),
          eq(integrationSubjects.mailboxEntryId, entry.id),
        ),
      );
    if (slot && slot.winningContent?.correction !== true)
      await settleDecisionRuntimeInput(
        tx,
        {
          id: entry.id,
          taskId: entry.taskId,
          integrationDeliveryId: delivery.canonicalDeliveryId,
          notificationId: null,
        },
        stagedExhaustion,
      );
  }
  if (delivery?.receiptId) {
    const update = tx
      .update(integrationReceipts)
      .set({ decision: "refused", reason, taskId: delivery.taskId });
    const id = eq(integrationReceipts.id, delivery.receiptId);
    if (!stagedExhaustion) await update.where(id);
    else if (
      !(
        await update
          .where(and(id, exactTuple(sql`integration_receipts`, delivery.receiptId)))
          .returning({ id: integrationReceipts.id })
      ).length
    )
      throw new RoutingRetry("mailbox_changed");
  }
  return delivery;
}

async function moveMailboxSubject(
  tx: Tx,
  inbox: InboxOccurrence,
  mailboxId: string,
  pendingInputId: string | null,
  stagedExhaustion = false,
) {
  if (!inbox.subjectKey) return;
  await tx
    .update(integrationSubjects)
    .set({ pendingInputId, mailboxEntryId: null, handoff: "routed", updatedAt: dbNow() })
    .where(
      and(
        stagedExhaustion
          ? sql`ctid=(select ctid from integration_subjects
          where (account_id,provider,connection_key,subject_key) >=
            (${inbox.accountId},${inbox.provider},${routingSubjectNamespace(inbox)},${inbox.subjectKey})
          order by account_id,provider,connection_key,subject_key limit 1)`
          : undefined,
        eq(integrationSubjects.accountId, inbox.accountId),
        eq(integrationSubjects.provider, inbox.provider),
        eq(integrationSubjects.connectionKey, routingSubjectNamespace(inbox)),
        eq(integrationSubjects.subjectKey, inbox.subjectKey),
        eq(integrationSubjects.mailboxEntryId, mailboxId),
      ),
    );
}

/** The lease owns the earliest entry; the task lock serializes the entire FIFO batch. */
// A single mixed-lane head owns its lease. Pure scalar queues retain batch drain.
const batchPredicate = (taskId: string, lane: RoutingDeliveryLane) =>
  and(
    undrained(taskId),
    mailboxLane(lane),
    drainable,
    lane === "staged-forge"
      ? mailboxHeadSql()
      : sql`(${mailboxHeadSql()} or not exists(select from task_input_mailbox m where m.task_id=${taskId} and m.drained_at is null and not (${scalarMailboxSql(sql`m.delivery_id`)})))`,
  );
/** Share provider reads within one staged snapshot, never the locked verdicts. */
function stagedMailWitnesses(): typeof prepareRoutingWitness {
  const reads: { inbox: InboxOccurrence; result: ReturnType<typeof prepareRoutingWitness> }[] = [];
  return async (db, inbox) => {
    const hit = reads.find(
      ({ inbox: other }) =>
        other.id === inbox.id &&
        // Projected actors can also carry a linked uncUserId. The provider
        // proves the numeric actor; locked revalidation checks the user link.
        other.actor.providerUserId === inbox.actor.providerUserId &&
        other.actor.isBot === inbox.actor.isBot &&
        other.actor.machine === inbox.actor.machine &&
        isDeepStrictEqual(other.accessTarget, inbox.accessTarget) &&
        isDeepStrictEqual(other.payload, inbox.payload) &&
        isDeepStrictEqual(other.envelope.subject, inbox.envelope.subject),
    );
    if (hit) {
      const witness = await hit.result;
      inheritPrivateAccessPreparation(hit.inbox, inbox);
      return witness;
    }
    const result = prepareRoutingWitness(db, inbox);
    reads.push({ inbox, result });
    return result;
  };
}

async function drainClaim(
  db: AppDb,
  taskId: string,
  claim: MailboxClaim,
  lane: RoutingDeliveryLane,
): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const snapshot = await db
      .select()
      .from(taskInputMailbox)
      .where(batchPredicate(taskId, lane))
      .orderBy(asc(taskInputMailbox.sequence));
    if (!snapshot.length) return;
    const firstEntry = snapshot[0];
    // A provider cannot supply a missing durable obligation. Keep the
    // refusal inside the same locked snapshot and lease checks as dispatch.
    const missingAuthority =
      lane === "staged-forge" && !firstEntry?.presentation?.obligation
        ? firstEntry?.deliveryId
        : undefined;
    const prepare = lane === "staged-forge" ? stagedMailWitnesses() : prepareRoutingWitness;
    const authority: Awaited<ReturnType<typeof prepareMailAuthority>> | null =
      lane === "staged-forge" && firstEntry
        ? await prepareMailAuthority(db, firstEntry, prepare).catch((error: Error) => {
            if (error instanceof RoutingRefusal) return () => Promise.reject(error);
            throw error;
          })
        : null;
    const origins = await db
      .select({ delivery: integrationInboxDeliveries, inbox: integrationInbox })
      .from(integrationInboxDeliveries)
      .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
      .where(
        inArray(
          integrationInboxDeliveries.id,
          snapshot.map((e) => e.deliveryId),
        ),
      )
      .then((rows) =>
        rows.map((row) => ({ ...row, inbox: effectiveInbox(row.inbox, row.delivery) })),
      );
    const sources = new Map(
      await Promise.all(
        origins.map(async ({ inbox, delivery }) => {
          const slot = inbox.subjectKey
            ? await db.transaction((tx) => readSubject(tx, inbox))
            : null;
          inbox = {
            ...inbox,
            reopenAuthority: inbox.reopenAuthority && (slot?.reopenAuthority ?? true),
          };
          const staged =
            slot?.mailboxEntryId && snapshot.some((e) => e.id === slot.mailboxEntryId)
              ? stagedInbox(inbox, slot)
              : null;
          const localRefusal = delivery.id === missingAuthority;
          const witness = localRefusal ? null : await prepare(db, inbox);
          if (staged && !localRefusal)
            rememberStagedRoutingSource(inbox, {
              inbox: staged,
              witness: await prepare(db, staged),
            });
          const selector =
            !localRefusal && delivery.decisionActivation
              ? withEffectiveActor(inbox, delivery.decisionActivation.actor)
              : null;
          const selectors = selector
            ? [{ inbox: selector, witness: await prepareRoutingWitness(db, selector) }]
            : [];
          let sourceInbox = inbox;
          if (slot?.canonicalDeliveryId) {
            const original = await loadEffectiveInboxByDeliveryId(db, slot.canonicalDeliveryId);
            if (original) sourceInbox = original;
          }
          return [
            delivery.id,
            { inbox, delivery, witness, slot, staged, selectors, sourceInbox },
          ] as const;
        }),
      ),
    );
    const byDelivery = new Map(origins.map((origin) => [origin.delivery.id, origin]));
    const fences = origins
      .flatMap((origin) => {
        const projectId = origin.delivery.destinationProjectId;
        if (!projectId) throw new RoutingRetry("mailbox_destination_missing");
        const staged = sources.get(origin.delivery.id)?.staged;
        return [origin.inbox, ...(staged ? [staged] : [])].map((inbox) => {
          const input = { inbox, projectId, stage: "mailbox_drain" };
          return { key: destinationFenceSortKey(input), input, deliveryId: origin.delivery.id };
        });
      })
      .sort((a, b) =>
        a.key < b.key ? -1 : a.key > b.key ? 1 : a.deliveryId.localeCompare(b.deliveryId),
      );
    try {
      const publications = await db.transaction(async (tx) => {
        let ownerProof;
        const refused = new Map<string, string>();
        try {
          ownerProof = await authority?.(tx);
        } catch (error) {
          if (!(error instanceof RoutingRefusal) || !firstEntry) throw error;
          refused.set(firstEntry.deliveryId, error.reason);
        }
        for (const { inbox } of origins) await lockRemoteRouting(tx, inbox);
        await lockRoutingAccountPrefix(
          tx,
          origins.map((origin) => origin.inbox.accountId),
        );

        // Same-identity locks are re-entrant; every occurrence still validates its own frozen authority.
        for (const { input, deliveryId } of fences) {
          if ("refused" in (await lockDestinationAccess(tx, input)))
            refused.set(deliveryId, "destination_access_revoked");
        }
        const [owner] = await tx.select().from(tasks).where(eq(tasks.id, taskId));
        if (!owner) return [];
        for (const [id, source] of sources) {
          if (id === missingAuthority && refused.has(id)) continue;
          const staged = stagedRoutingSource(source.inbox);
          for (const actor of [source, ...source.selectors, ...(staged ? [staged] : [])]) {
            const eligible = await authorizeRoutingActor(
              tx,
              actor.inbox,
              owner.projectId,
              actor.inbox.wakeBotAuthority?.sponsorUserId ?? owner.createdBy,
              actor.witness,
            );
            if ("refused" in eligible && !refused.has(id)) refused.set(id, eligible.refused);
          }
        }
        const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for(TASK_ROW_LOCK);
        if (!task) return [];
        if (ownerProof && firstEntry) {
          try {
            await checkMailOwner(tx, taskId, ownerProof);
          } catch (error) {
            if (!(error instanceof RoutingRefusal)) throw error;
            refused.set(firstEntry.deliveryId, error.reason);
          }
        }
        const current = await tx
          .select()
          .from(taskInputMailbox)
          .where(batchPredicate(taskId, lane))
          .orderBy(asc(taskInputMailbox.sequence));
        if (snapshotKey(current) !== snapshotKey(snapshot))
          throw new RoutingRetry("mailbox_changed");
        const [state] = await tx.select().from(taskStates).where(eq(taskStates.taskId, taskId));
        if (!state || state.phase === "closed") throw new RoutingRetry("mailbox_owner_closed");
        if (state.phase === "setup") return [];
        const coordinator = await getCoordinatorAgentForTask(tx, taskId);
        if (!coordinator) throw new RoutingRetry("mailbox_coordinator_missing");
        const lockedDeliveries = await tx
          .select()
          .from(integrationInboxDeliveries)
          .where(
            inArray(
              integrationInboxDeliveries.id,
              snapshot.map((e) => e.deliveryId),
            ),
          )
          .orderBy(asc(integrationInboxDeliveries.id))
          .for("update");
        const lockedById = new Map(lockedDeliveries.map((delivery) => [delivery.id, delivery]));
        for (const locked of lockedDeliveries) {
          if (!locked.receiptId) refused.set(locked.id, "receipt_expired");
          const original = byDelivery.get(locked.id)?.delivery;
          if (
            !original ||
            locked.status !== "settled" ||
            locked.taskId !== original.taskId ||
            locked.destinationProjectId !== original.destinationProjectId ||
            locked.wakeBotEntityId !== original.wakeBotEntityId ||
            locked.wakeBotSponsorUserId !== original.wakeBotSponsorUserId
          )
            throw new RoutingRetry("mailbox_destination_changed");
        }
        const subjects = new Map(
          origins.flatMap(({ inbox }) =>
            inbox.subjectKey
              ? [
                  [
                    scopedKey(inbox, "subject", inbox.subjectKey),
                    { ...inbox, subjectKey: inbox.subjectKey },
                  ] as const,
                ]
              : [],
          ),
        );
        for (const key of [...subjects.keys()].sort()) {
          const subject = subjects.get(key);
          if (subject) await lockIntegrationSubject(tx, subject);
        }
        const [head] = await tx
          .select()
          .from(taskInputMailbox)
          .where(
            and(
              eq(taskInputMailbox.id, claim.id),
              eq(taskInputMailbox.claimToken, claim.claimToken),
              sql`${taskInputMailbox.claimUntil} > ${dbNow()}`,
              isNull(taskInputMailbox.drainedAt),
            ),
          )
          .for("update");
        if (!head || head.id !== current[0]?.id) throw new RoutingRetry("mailbox_lease_lost");
        const events: EventRow[] = [];
        for (const entry of current) {
          const origin = byDelivery.get(entry.deliveryId);
          if (!origin || !lockedById.has(entry.deliveryId)) {
            await tx
              .update(taskInputMailbox)
              .set({ drainedAt: dbNow(), dueAt: null })
              .where(eq(taskInputMailbox.id, entry.id));
            continue;
          }
          if (
            origin.delivery.taskId !== taskId ||
            origin.delivery.destinationProjectId !== task.projectId
          )
            throw new RoutingRetry("mailbox_destination_changed");
          const source = sources.get(entry.deliveryId);
          if (!source) throw new RoutingRetry("mailbox_origin_missing");
          const slot = origin.inbox.subjectKey ? await readSubject(tx, origin.inbox) : null;
          if (JSON.stringify(slot) !== JSON.stringify(source.slot))
            throw new RoutingRetry("mailbox_changed");
          let sourceAuthorization: RoutingSourceAuthorization | undefined;
          let refusalReason = refused.get(entry.deliveryId) ?? "destination_access_revoked";
          if (!refused.has(entry.deliveryId)) {
            try {
              const basis = slot ? subjectRoutingBasis(slot) : null;
              sourceAuthorization = await resolveRoutingSourceAuthorization(
                tx,
                source,
                task,
                {
                  ...(basis?.sourceChannelId ? { channelId: basis.sourceChannelId } : {}),
                  inbox: source.sourceInbox,
                  channelIds: entry.sourceChannelIds,
                },
                source.selectors,
              );
            } catch (error) {
              if (!(error instanceof RoutingRefusal) && !(error instanceof StagedSenderIneligible))
                throw error;
              refused.set(entry.deliveryId, "context_only");
              refusalReason = error instanceof RoutingRefusal ? error.reason : "context_only";
            }
          }
          if (refused.has(entry.deliveryId)) {
            await refuseMailboxDelivery(tx, entry, refusalReason);
            await moveMailboxSubject(tx, origin.inbox, entry.id, null);
          } else {
            if (!sourceAuthorization) throw new RoutingRetry("mailbox_source_missing");
            const inserted = await insertIntegrationPendingInput(tx, {
              sourceAuthorization,
              taskId,
              deliveryId: entry.deliveryId,
              payload: entry.payload,
              sender: entry.sender,
              ...(entry.presentation ? { presentation: entry.presentation } : {}),
              coordinatorId: coordinator.id,
              slotId: entry.id,
            });
            const pendingInputId =
              inserted.row?.id ??
              (
                await tx
                  .select({ id: pendingAgentInputs.id })
                  .from(pendingAgentInputs)
                  .where(eq(pendingAgentInputs.notificationId, `integration:${entry.deliveryId}`))
              )[0]?.id;
            if (!pendingInputId) throw new RoutingRetry("mailbox_input_conflict");
            await tx
              .update(integrationInboxDeliveries)
              .set({ pendingInputId })
              .where(eq(integrationInboxDeliveries.id, entry.deliveryId));
            if (slot?.canonicalDeliveryId && slot.winningContent?.correction !== true)
              await tx
                .update(integrationInboxDeliveries)
                .set({ pendingInputId })
                .where(
                  and(
                    eq(integrationInboxDeliveries.id, slot.canonicalDeliveryId),
                    isNotNull(integrationInboxDeliveries.decisionSequence),
                  ),
                );
            await moveMailboxSubject(tx, origin.inbox, entry.id, pendingInputId);
            if (inserted.event) events.push(inserted.event);
          }
          await tx
            .update(taskInputMailbox)
            .set({ drainedAt: dbNow(), dueAt: null })
            .where(eq(taskInputMailbox.id, entry.id));
        }
        if (lane === "staged-forge") await wakeMailHead(tx, taskId);
        await checkRetainedAccess(tx);
        return events;
      });
      for (const event of publications) await publishInsertedTaskEvent(db, event);
      if (publications.length) await ensurePendingInputsDrainableForTask(db, taskId);
      return;
    } catch (error) {
      if (!(error instanceof RoutingRetry) || error.message !== "mailbox_changed" || attempt === 2)
        throw error;
    }
  }
}

// Page before checking ownership so a sparse lane never walks the other lane's backlog.
const mailboxPageSize = 32;
interface MailboxCursor {
  sequence: number;
  id: string;
}
const mailboxCursors = {
  scalar: new WeakMap<AppDb, MailboxCursor>(),
  "staged-forge": new WeakMap<AppDb, MailboxCursor>(),
};

function exhaustedMailboxCandidates(db: AppDb, lane: RoutingDeliveryLane, after?: MailboxCursor) {
  const fields = {
    id: taskInputMailbox.id,
    sequence: taskInputMailbox.sequence,
    taskId: taskInputMailbox.taskId,
    deliveryId: taskInputMailbox.deliveryId,
    retryGaveUpAt: taskInputMailbox.retryGaveUpAt,
  };
  const predicate = and(
    isNull(taskInputMailbox.drainedAt),
    isNotNull(taskInputMailbox.retryGaveUpAt),
    lane === "staged-forge"
      ? stagedMailRange(after)
      : after &&
          sql`(${taskInputMailbox.sequence}, ${taskInputMailbox.id}) > (${after.sequence}, ${after.id})`,
  );
  const order = [asc(taskInputMailbox.sequence), asc(taskInputMailbox.id)];
  if (lane === "scalar")
    return db
      .select({
        ...fields,
        lane: discoveryLaneSql(sql`(SELECT d.inbox_id FROM integration_inbox_deliveries d
        WHERE d.id = ${taskInputMailbox.deliveryId})`),
      })
      .from(taskInputMailbox)
      .where(predicate)
      .orderBy(...order)
      .limit(mailboxPageSize);
  // Cost a short ordered prefix even when the planner estimates that
  // all exhausted rows fit in the page.
  const page = db
    .select(fields)
    .from(taskInputMailbox)
    .where(predicate)
    .orderBy(...order);
  // Classify only the inspected page. Foreign entries still advance the cursor.
  return db.select({
    id: sql<string>`id`,
    sequence: sql`sequence`.mapWith(Number),
    taskId: sql<string>`task_id`,
    deliveryId: sql<string>`delivery_id`,
    retryGaveUpAt: sql`retry_gave_up_at`.mapWith(taskInputMailbox.retryGaveUpAt),
    lane: sql<RoutingDeliveryLane | null>`case when staged then 'staged-forge' end`,
  })
    .from(sql`(WITH page AS MATERIALIZED (${page} LIMIT (SELECT ${mailboxPageSize}::int)) ${mailOrigins(false)}
      SELECT page.*,delivery_id IN (SELECT delivery_id FROM originals
        WHERE (inbox_id IN (${remoteInboxIds(sql`originals`)})) IS TRUE) AS staged
      FROM page order by sequence,id) task_input_mailbox`);
}

async function exhaustionOrigin(tx: Tx, deliveryId: string, staged: boolean) {
  if (!staged) {
    const [origin] = await tx
      .select({ inbox: integrationInbox, receiptId: integrationInboxDeliveries.receiptId })
      .from(integrationInbox)
      .innerJoin(
        integrationInboxDeliveries,
        eq(integrationInboxDeliveries.inboxId, integrationInbox.id),
      )
      .where(eq(integrationInboxDeliveries.id, deliveryId));
    return origin;
  }
  const [delivery] = await tx
    .select({
      inboxId: integrationInboxDeliveries.inboxId,
      receiptId: integrationInboxDeliveries.receiptId,
    })
    .from(integrationInboxDeliveries)
    .where(exactTuple(sql`integration_inbox_deliveries`, deliveryId));
  if (!delivery) return;
  const [inbox] = await tx
    .select()
    .from(integrationInbox)
    .where(exactTuple(sql`integration_inbox`, delivery.inboxId));
  return inbox ? { inbox, receiptId: delivery.receiptId } : undefined;
}

/** Exhausted head entries must not strand later FIFO entries. No input is emitted on this path. */
async function reconcileExhaustedMailbox(
  db: AppDb,
  lane: RoutingDeliveryLane,
  signal?: AbortSignal,
): Promise<void> {
  const cursors = mailboxCursors[lane];
  const entries = await exhaustedMailboxCandidates(db, lane, cursors.get(db));
  signal?.throwIfAborted();
  for (const entry of entries) {
    signal?.throwIfAborted();
    if (entry.lane !== lane) {
      cursors.set(db, { sequence: entry.sequence, id: entry.id });
      continue;
    }
    const deliveryId = entry.deliveryId;
    try {
      await db.transaction(async (tx) => {
        // Bound secondary locks too (subject, receipt, orphan cleanup and event writes).
        await tx.execute(sql`SET LOCAL lock_timeout = '100ms'`);
        const staged = lane === "staged-forge";
        const origin = await exhaustionOrigin(tx, deliveryId, staged);
        const target = and(
          eq(integrationInboxDeliveries.id, deliveryId),
          staged ? exactTuple(sql`integration_inbox_deliveries`, deliveryId) : undefined,
        );
        if (
          origin &&
          (isMachineDelivery(origin.inbox) ||
            isStagedForgeDelivery(origin.inbox) !== (lane === "staged-forge"))
        )
          return;
        if (origin && !(await lockRemoteRouting(tx, origin.inbox, { nonWaiting: true }))) return;
        if (!origin) {
          if (lane !== "scalar") return;
          await tx
            .update(taskInputMailbox)
            .set({ drainedAt: dbNow(), dueAt: null })
            .where(
              and(
                eq(taskInputMailbox.id, entry.id),
                eq(taskInputMailbox.deliveryId, deliveryId),
                eq(taskInputMailbox.taskId, entry.taskId),
                isNull(taskInputMailbox.drainedAt),
                isNotNull(taskInputMailbox.retryGaveUpAt),
                scalarMailboxSql(),
              ),
            );
          return;
        }
        const recipients = await lockFailureRecipientCandidates(
          tx,
          [entry.taskId, await readReceiptTaskId(tx, origin.receiptId, staged)],
          { noWait: true },
        );
        const [delivery] = await tx
          .select({
            receiptId: integrationInboxDeliveries.receiptId,
            projectId: integrationInboxDeliveries.destinationProjectId,
            taskId: integrationInboxDeliveries.taskId,
          })
          .from(integrationInboxDeliveries)
          .where(
            and(
              target,
              staged
                ? and(
                    eq(integrationInboxDeliveries.inboxId, origin.inbox.id),
                    remoteInbox(sql`integration_inbox_deliveries.inbox_id`),
                  )
                : routingDeliveryLaneSql(lane),
            ),
          )
          .for("update", { skipLocked: true });
        if (!delivery) return;
        const owners = recipients.verify([
          entry.taskId,
          await readReceiptTaskId(tx, delivery.receiptId, staged),
        ]);
        if (!owners) return;
        if (staged) {
          const projectId = recipients.projects.get(entry.taskId);
          if (
            (delivery.taskId && delivery.taskId !== entry.taskId) ||
            (projectId && delivery.projectId && projectId !== delivery.projectId)
          )
            return;
          await lockProjectCoverage(
            tx,
            origin.inbox.accountId,
            [...recipients.projects.values(), ...(delivery.projectId ? [delivery.projectId] : [])],
            { nonWaiting: true },
          );
        }
        if (origin.inbox.subjectKey)
          await lockIntegrationSubject(tx, {
            ...origin.inbox,
            subjectKey: origin.inbox.subjectKey,
          });
        const [locked] = await tx
          .select()
          .from(taskInputMailbox)
          .where(
            and(
              staged ? exactTuple(sql`task_input_mailbox`, entry.id) : undefined,
              eq(taskInputMailbox.id, entry.id),
              isNull(taskInputMailbox.drainedAt),
              staged
                ? and(
                    eq(taskInputMailbox.deliveryId, deliveryId),
                    eq(taskInputMailbox.taskId, entry.taskId),
                    remoteInbox(sql`${origin.inbox.id}::uuid`),
                  )
                : mailboxLane(lane),
              isNotNull(taskInputMailbox.retryGaveUpAt),
            ),
          )
          .for("update", { skipLocked: true });
        if (!locked || locked.deliveryId !== deliveryId || locked.taskId !== entry.taskId) return;
        const refused = await refuseMailboxDelivery(tx, locked, "dead_letter", staged);
        await moveMailboxSubject(tx, origin.inbox, entry.id, null, staged);
        await recordDeadLetterTaskEvents(tx, {
          deliveryId,
          provider: origin.inbox.provider,
          eventType: origin.inbox.eventType,
          reason: "dead_letter",
          ownerTaskIds: owners,
        });
        await tx
          .update(integrationInboxDeliveries)
          .set({ retryGaveUpAt: entry.retryGaveUpAt })
          .where(target);
        await retireParkedInput(
          tx,
          entry.deliveryId,
          undefined,
          staged ? { entry: locked, canonical: refused?.canonicalDeliveryId } : undefined,
        );
      });
    } catch (error) {
      if (lane === "staged-forge" && error instanceof AccountDeletionStartedError) continue;
      // Retry the whole candidate on a later pass, only after rollback.
      if (describeDbError(error)?.code !== "55P03") throw error;
    } finally {
      cursors.set(db, { sequence: entry.sequence, id: entry.id });
    }
  }
  signal?.throwIfAborted();
  if (entries.length < mailboxPageSize) cursors.delete(db);
}

const stagedMailMode = (deliveryId: SQL) => sql`(SELECT i.access_target#>>'{frozen,mode}'
  FROM integration_inbox i WHERE i.id=(SELECT d.inbox_id FROM integration_inbox_deliveries d WHERE d.id=${deliveryId}))`;

const unarmed = sql`drained_at IS NULL AND due_at IS NULL AND retry_gave_up_at IS NULL`;
// Verify equality on the result, not before ordering: an exact filter
// can cost out the index even on a single locked recheck.
const readyTask = (task: SQL) => sql`(SELECT task_id=${task} AND phase NOT IN ('setup','closed')
  FROM task_states WHERE task_id>=${task} ORDER BY task_id LIMIT 1)`;
// Only skip another task's input for the same delivery. Stop at the
// first greater delivery key even when there is no matching input.
const pendingInput = (row: SQL) => sql`(SELECT integration_delivery_id=${row}.delivery_id
  FROM pending_agent_inputs
  WHERE integration_delivery_id>=${row}.delivery_id
    AND (integration_delivery_id IS DISTINCT FROM ${row}.delivery_id OR task_id=${row}.task_id)
  ORDER BY integration_delivery_id LIMIT 1) IS TRUE`;
function mailOrigins(settled: boolean) {
  const guard = settled ? sql` AND status='settled'` : sql.empty();
  return sql`,  deliveries AS MATERIALIZED (SELECT id,inbox_id,status FROM integration_inbox_deliveries
    WHERE id >= (SELECT delivery_id FROM page ORDER BY delivery_id LIMIT 1) ORDER BY id LIMIT (SELECT 100)),
  originals AS MATERIALIZED (
    SELECT id AS delivery_id,inbox_id FROM deliveries
    WHERE ${completeChild(sql`deliveries`)}${guard} AND id IN (SELECT delivery_id FROM page)
    UNION ALL
    SELECT delivery_id,(SELECT CASE WHEN id=page.delivery_id${guard} THEN inbox_id END
      FROM integration_inbox_deliveries WHERE id>=page.delivery_id ORDER BY id LIMIT 1)
    FROM page WHERE NOT (${completeChild(sql`deliveries`)}))`;
}
const deliveryPage = sql`,
  states AS MATERIALIZED (SELECT task_id,phase FROM task_states
    WHERE task_id >= (SELECT min(task_id) FROM page) ORDER BY task_id LIMIT (SELECT 100)),
  inputs AS MATERIALIZED (SELECT task_id,integration_delivery_id FROM pending_agent_inputs
    WHERE integration_delivery_id >= (SELECT delivery_id FROM page ORDER BY delivery_id LIMIT 1) ORDER BY integration_delivery_id LIMIT (SELECT 100))${mailOrigins(true)}`;
const eligibleMail = sql`page.claim_token IS NULL
  AND CASE WHEN ${completeChild(sql`states`)}
    THEN page.task_id IN (SELECT task_id FROM states WHERE phase NOT IN ('setup','closed'))
    ELSE ${readyTask(sql`page.task_id`)} END
  AND page.delivery_id IN (SELECT delivery_id FROM originals
    WHERE (inbox_id IN (${remoteInboxIds(sql`originals`)})) IS TRUE)
  AND NOT CASE WHEN ${completeChild(sql`inputs`)}
    THEN (page.task_id,page.delivery_id) IN (
      SELECT task_id,integration_delivery_id FROM inputs WHERE integration_delivery_id IS NOT NULL)
    ELSE ${pendingInput(sql`page`)} END`;

const mailPage = stagedRepairPage({
  table: sql`task_input_mailbox`,
  fields: sql`task_id, delivery_id, claim_token`,
  predicate: sql`presentation->'obligation' IS NOT NULL AND ${unarmed}`,
  key: "sequence",
  children: deliveryPage,
  eligible: eligibleMail,
});
const missingEvidencePage = stagedRepairPage({
  table: sql`task_input_mailbox`,
  fields: sql`task_id, delivery_id, claim_token, (${unarmed} AND presentation->'obligation' IS NULL) AS missing`,
  predicate: sql`true`,
  children: deliveryPage,
  eligible: sql`page.missing AND ${eligibleMail}`,
});

async function armStagedMail(db: AppDb, signal?: AbortSignal) {
  const ids = await mailPage(db, mailboxPageSize, signal);
  if (ids.length < mailboxPageSize)
    ids.push(...(await missingEvidencePage(db, mailboxPageSize - ids.length, signal)));
  for (const id of ids)
    await repairCandidate(db, signal, async (tx) => {
      // Skip a newly parked task before taking its mailbox lock. The
      // correlated guard also keeps a short heap scan from beating the TID
      // lookup. Repeat the check under lock with the other live evidence.
      const locked = await tx.execute<{ ctid: string }>(sql`SELECT ctid FROM task_input_mailbox m
        WHERE ${exactTuple(sql`task_input_mailbox`, id)}
        AND ${readyTask(sql`m.task_id`)} FOR UPDATE SKIP LOCKED`);
      const target = locked.rows[0];
      if (!target) return;
      await tx.execute(sql`UPDATE task_input_mailbox m SET due_at=${dbNow()}
        WHERE m.ctid=${target.ctid}::tid AND m.id=${id}
        AND ${unarmed} AND m.claim_token IS NULL
        AND ${readyTask(sql`m.task_id`)}
        AND (SELECT d.id=m.delivery_id AND d.status='settled' AND ${remoteInbox(sql`d.inbox_id`)}
          FROM integration_inbox_deliveries d WHERE d.id>=m.delivery_id ORDER BY d.id LIMIT 1)
        AND NOT (${pendingInput(sql`m`)})`);
    });
}

function mailboxClaimPredicate(lane: RoutingDeliveryLane, taskId?: string, now?: Date | SQL) {
  // Seek from due/lease ranges, then verify the candidate's live FIFO head.
  // Admission commits the staged obligation with the slot. Parked slots
  // have neither a due clock nor a lease; arming and locked drain check both
  // delivery and pending state before making a slot runnable.
  // Share the keyed delivery lookup with runtime eligibility. A missing
  // delivery remains claimable for ordinary orphan cleanup.
  const account = sql`owner.account_id`;
  const eligible =
    lane === "scalar"
      ? sql`task_input_mailbox.presentation->'obligation' IS NULL AND (SELECT
        (SELECT i.access_target#>>'{frozen,mode}' FROM integration_inbox i WHERE i.id=owner.inbox_id)
          IS DISTINCT FROM 'remote_ingress'
        AND (NOT ${routingWaitSql("task_input_mailbox", account, now ? timestamptzArg(now) : dbNow(), sql`task_input_mailbox.`)}
          OR ${repositoryRuntimeNotHeldSql(account, now, true)})
        FROM integration_inbox_deliveries owner WHERE owner.id=task_input_mailbox.delivery_id) IS NOT FALSE`
      : sql`${mailboxLane(lane)} AND ${drainable} AND ${routingRuntimeNotHeldSql("task_input_mailbox", now)}`;
  return sql`${eligible} AND ${mailboxHeadSql(lane === "scalar")}
    ${taskId ? sql`AND ${taskInputMailbox.taskId} = ${taskId}` : sql``}`;
}

/** The job polls through its compiled claim; a per-task drain claims that task's head. */
async function claimMailbox(
  db: AppDb,
  options: DueWorkClaimOptions,
  source: DueClaim<typeof taskInputMailbox> | { taskId: string },
  lane: RoutingDeliveryLane = "scalar",
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  await reconcileExhaustedMailbox(db, lane, signal);
  signal?.throwIfAborted();
  if (lane === "staged-forge") await armStagedMail(db, signal);
  signal?.throwIfAborted();
  if ("taskId" in source)
    return claimDueRows(db, {
      ...integrationMailboxColumns,
      ...options,
      signal,
      extraPredicate: mailboxClaimPredicate(lane, source.taskId, options.now),
    });
  return claimDueRows(db, source, { ...options, signal });
}

/** Contain retained payloads before any scheduler or direct caller records an exception. */
async function mailboxWorkerBoundary<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    logRoutingDiagnostic({
      stage: "mailbox",
      code: "retryable_failure",
      reason: "delivery_failed",
    });
    if (error instanceof RoutingRetry) {
      const reason = [
        "mailbox_changed",
        "mailbox_lease_lost",
        "mailbox_destination_changed",
        "mailbox_origin_missing",
        "mailbox_source_missing",
        "mailbox_input_conflict",
      ].includes(error.message)
        ? error.message
        : "mailbox_retry";
      throw new RoutingRetry(reason);
    }
    if (error instanceof RoutingRefusal && routingExternalReport(error.external))
      throw new RoutingRefusal("external_provider_refused", routingExternalReport(error.external));
    if (error instanceof RoutingDeferred) {
      const reason = ["runtime_offline", "blocked_pending_disposition"].includes(error.reason)
        ? error.reason
        : "mailbox_deferred";
      throw new RoutingDeferred(reason, routingExternalReport(error.external));
    }
    throw new Error("integration_mailbox_failed");
  }
}

/** @public Explicit converted worker; no registration on the scalar boot path. */
export function createStagedForgeMailboxJob(db: AppDb) {
  return mailboxJob(db, "staged-forge");
}
export function createIntegrationMailboxJob(db: AppDb) {
  return mailboxJob(db, "scalar");
}
function mailboxJob(db: AppDb, lane: RoutingDeliveryLane): DueWorkJob<MailboxEntry> {
  const name = lane === "scalar" ? "integration-mailbox-drain" : "staged-forge-mailbox";
  const claim = defineDueClaim({
    ...integrationMailboxColumns,
    directRangeClaim: true,
    name,
    extraPredicate: (now) => mailboxClaimPredicate(lane, undefined, now),
  });
  return {
    planCases: () => [
      ...claim.planCases().map((item) => ({
        ...item,
        selectiveOn: [...(item.selectiveOn ?? []), "task_input_mailbox.sequence"],
      })),
      {
        key: `${name}:exhausted`,
        build: (owner) => exhaustedMailboxCandidates(owner, lane).getSQL(),
        exactEligibilityIndex: "task_input_mailbox_exhausted_idx",
      },
    ],
    name,
    pollMs: 1000,
    concurrency: 4,
    claim: (owner, options, signal) =>
      mailboxWorkerBoundary(() =>
        claimMailbox(
          owner,
          {
            ...options,
            onPartialError: options.onPartialError
              ? () => options.onPartialError?.(new Error("integration_mailbox_failed"))
              : undefined,
          },
          claim,
          lane,
          signal,
        ),
      ),
    release: (entry) =>
      releaseDueRow(integrationMailboxColumns, entry.id, entry.claimToken).map(
        (release) => (tx) => mailboxWorkerBoundary(() => release(tx)),
      ),
    run: (entry) =>
      mailboxWorkerBoundary(async () => {
        try {
          await drainClaim(
            db,
            entry.taskId,
            { id: entry.id, claimToken: entry.claimToken ?? "" },
            lane,
          );
        } catch (error) {
          if (error instanceof RoutingRemovalDeferred)
            return {
              next: null,
              preserveRetry: true,
              fenceExternal: async (tx) => ({
                next: await lockedFollowupRemovalRetryAt(tx, error.taskId, false),
                preserveRetry: true,
              }),
            };
          const report =
            error instanceof RoutingDeferred ? routingExternalReport(error.external) : undefined;
          const wait = forgeRuntimeWaitCode(report);
          if (wait) return { retryable: wait, external: report };
          throw error;
        }
        return { next: null };
      }),
    complete: (entry, outcome) =>
      mailboxWorkerBoundary(async () => {
        await completeDueRow(db, {
          ...integrationMailboxColumns,
          id: entry.id,
          token: entry.claimToken ?? "",
          outcome,
        });
      }),
  };
}

export function registerIntegrationMailboxJob(db: AppDb): () => void {
  return registerDueWorkJob(createIntegrationMailboxJob(db));
}

/** First-start wakes this durable lane; the due scan recovers an interrupted postcommit. */
export function wakeIntegrationMailbox(db: AppDb): void {
  if (registeredDueWorkJobs().includes("integration-mailbox-drain"))
    void runDueWorkJobBatch(db, "integration-mailbox-drain").catch(() => {
      logRoutingDiagnostic({ stage: "mailbox", code: "unexpected_failure", reason: "wake_failed" });
    });
}

export async function drainTaskInputMailbox(taskId: string, db?: AppDb): Promise<void> {
  await mailboxWorkerBoundary(() => drainTaskInputMailboxInternal(taskId, db ?? getDb()));
}

async function drainTaskInputMailboxInternal(taskId: string, db: AppDb): Promise<void> {
  const [entry] = await claimMailbox(db, { limit: 1 }, { taskId });
  if (!entry) return;
  const job = createIntegrationMailboxJob(db);
  try {
    const outcome = await job.run(entry);
    await job.complete(entry, outcome);
  } catch (error) {
    await job.complete(entry, {
      retryable: "mailbox_drain_failed",
      error: error instanceof Error ? error : undefined,
    });
    throw error;
  }
}

async function appendIntegrationInput(
  tx: Tx,
  input: Omit<IntegrationInput, "sourceAuthorization">,
  recipientId: number,
  wireName: string,
  notificationId: string,
  coveredAttachmentNotices: Awaited<
    ReturnType<typeof reserveUncitedDocumentAttachmentNoticesInTransaction>
  > = [],
  dispatchGuard?: import("@/server/db/schema").PendingInputDispatchGuard,
) {
  // Admission pins consumed revisions; draining never grants again or reads a newer revision.
  const frozen = await freezeDocumentAwareInput(tx, {
    taskId: input.taskId,
    agentId: recipientId,
    agentWireName: wireName,
    payload: input.payload,
  });
  const [tailRow] = await tx
    .select({ tail: sql<Date | null>`max(${pendingAgentInputs.createdAt})` })
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.taskId, input.taskId),
        eq(pendingAgentInputs.targetAgentId, recipientId),
      ),
    );
  const now = await dueWorkTime(tx);
  const tail = tailRow?.tail;
  const createdAt = new Date(
    Math.max(
      now.getTime(),
      input.createdAt?.getTime() ?? 0,
      tail ? new Date(tail).getTime() + 1 : 0,
    ),
  );
  const inserted = await insertPendingAgentInput(
    tx,
    {
      kind: "integration_delivery",
      id: ulid(),
      taskId: input.taskId,
      targetAgentId: recipientId,
      ...frozen,
      notificationId,
      integrationDeliveryId: input.deliveryId,
      dispatchGuard,
      createdAt,
      coveredAttachmentNotices,
    },
    {
      emit: {
        kind: "integration_delivery",
        sender: input.sender,
        ...(input.presentation
          ? { body: input.presentation.body, integration: input.presentation.integration }
          : {}),
      },
    },
    { ignoreConflict: true },
  );
  return inserted;
}

/** Machine consumer holds the current task, head and delivery and checks the frozen recipient. */
export async function appendMachineInput(
  tx: Tx,
  input: Omit<IntegrationInput, "sourceAuthorization">,
  notificationId: string,
) {
  const [first] = await tx
    .select()
    .from(taskInputMailbox)
    .where(and(eq(taskInputMailbox.taskId, input.taskId), isNull(taskInputMailbox.drainedAt)))
    .orderBy(taskInputMailbox.sequence)
    .limit(1)
    .for("update");
  if (first) return null;
  const coordinator = await getCoordinatorAgentForTask(tx, input.taskId);
  if (!coordinator) return null;
  const inserted = await appendIntegrationInput(
    tx,
    input,
    coordinator.id,
    coordinator.wireName,
    notificationId,
    [],
    {
      kind: "integration_input",
      staged: true,
      deliveryId: input.deliveryId,
      slotId: null,
    },
  );
  if (!inserted.row) throw new RoutingRetry("mailbox_input_conflict");
  return { id: inserted.row.id, event: inserted.event };
}
