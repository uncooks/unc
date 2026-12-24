import { RoutingRemovalDeferred } from "./settlement-errors";
import {
  checkMailPosition,
  prepareMailAuthority,
  fenceParkedMail,
  validateParkedMail,
  checkMailOwner,
  checkMailReopen,
  wakeMailHead,
} from "./owed-input";
import { taskInputMailbox } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import { lockRoutingDelivery } from "./settlement";
import { recordHumanTaskAction } from "@/server/engine/task-participants";
import { isStagedForgeDelivery } from "./delivery-lane";
import { recordHumanTaskActionInEntityMutation } from "@/server/engine/human-task-action-boundary";
import { withWakeBotDelivery, claimWakeBotDelivery, readWakeBotPrincipal } from "./wake-bots";
import { isAuthorizedAddress } from "./address";
import { completeDeliveryMessage, renderDeliveryMessage } from "./message-render";
import { withRoutingAuthorityPrefix } from "./access-fence";
import { lockRoutingAccountPrefix } from "./access-fence";
import { formatForAgent } from "./template-language/render";
import { withUntrustedNotice } from "@/server/engine/messages/untrusted-input";
import { routingMessageTemplate } from "./claim-profile";
import { usesTaskTemplate } from "./filter";
import { readRoutingTaskSnapshot } from "./task-snapshot";
import type { JsonObject } from "@/lib/json-value";
import {
  attachRoutingHumanDocumentRefs,
  prepareRoutingHumanDocumentRefParticipants,
} from "./human-document-refs";
import {
  publishHumanTextAttachments,
  emptyHumanTextAttachments,
} from "@/server/engine/human-text-attachments";
import { lockDecisionGroup } from "./decision-lock";
import { loadEffectiveInbox } from "./occurrence-preparation";
import { subjectPreviousChannelContext, subjectRoutingBasis } from "./subject-basis";
import { resolveRoutingSourceAuthorization } from "./source-channel";
import { eq } from "drizzle-orm";
import { hasConversationRetention } from "@/lib/task-policy";
import type { AppDb } from "@/server/db/client";
import { integrationInboxDeliveries, integrationSubjects, tasks } from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { ensurePendingInputsDrainableForTask } from "@/server/engine/delivery";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import {
  reopenCompletedTaskForAgent,
  reopenConversationalTaskForAgent,
} from "@/server/engine/review";
import { isRuntimeOfflineError } from "@/server/engine/runtime-pinning";
import type { Tx } from "@/server/task-state/tx";
import { destinationFenceSortKey, lockDestinationAccess } from "./access-fence";
import { authorizedMemberText, authorizeRoutingActor, prepareRoutingWitness } from "./eligibility";
import { routingCloseEligibility } from "./lifecycle-eligibility";
import {
  insertIntegrationInput,
  integrationInputIdentity,
  type IntegrationAttachmentNotices,
} from "./mailbox";
import { renderMutationMessage, readSubject, withWinningContent } from "./mutations";
import type { RoutingStageContext } from "./processor";
import type { IntegrationReopenOptions } from "./reopen-contract";
import { lockRearmedObligation } from "./rearmed-obligation";
import { RoutingDeferred, RoutingRefusal, RoutingRetry, settleRoutingDelivery } from "./settlement";
import type { InboxOccurrence } from "./registry";

/** Accepted obligations retain their destination and frozen profile through terminal recovery. */
export const routeRearmedMutation = routeRearmedIntegrationInput;

export async function routeRearmedIntegrationInput(
  db: AppDb,
  context: RoutingStageContext,
): Promise<boolean> {
  const { inbox, delivery } = context;
  if (isStagedForgeDelivery(inbox)) return routeParkedForgeInput(db, context);
  const snapshot = await db.transaction((tx) => readSubject(tx, inbox));
  const [task] = delivery.taskId
    ? await db.select().from(tasks).where(eq(tasks.id, delivery.taskId))
    : [];
  if (!task || snapshot?.taskId !== task.id) throw new RoutingRefusal("task_terminal");
  const [original] = snapshot.canonicalDeliveryId
    ? await db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, snapshot.canonicalDeliveryId))
    : [];
  if (
    !original &&
    !subjectRoutingBasis(snapshot) &&
    snapshot.winningContent?.materializedOriginal !== true
  )
    throw new RoutingRefusal("owner_unauthorized");
  let effective: InboxOccurrence = {
    ...withWinningContent(inbox, snapshot),
    reopenAuthority: inbox.reopenAuthority && snapshot.reopenAuthority,
    isDelete: snapshot.tombstone,
  };
  if (original && effective.actor.isBot && !effective.actor.machine) {
    effective = withWakeBotDelivery(effective, original);
    effective.reopenAuthority = await db.transaction(async (tx) => {
      const source = await loadEffectiveInbox(tx, original);
      return Boolean(
        source &&
        (await readWakeBotPrincipal(tx, task.projectId, source, task.createdBy)) &&
        (await isAuthorizedAddress(tx, task.projectId, source)),
      );
    });
  }
  const witness = await prepareRoutingWitness(db, effective);
  let userId: string | undefined;
  const fence = async (tx: Tx) => {
    if (inbox.eventClass === "fresh")
      await prepareRoutingHumanDocumentRefParticipants(tx, [
        {
          inbox: effective,
          delivery,
          taskId: task.id,
          projectId: task.projectId,
          machineUserId: task.createdBy,
        },
      ]);
    await lockRoutingAccountPrefix(tx, [inbox.accountId]);
    // The accepted edit and its original both retain their destination authority.
    const source = original ? await loadEffectiveInbox(tx, original) : undefined;
    if (original && !source) throw new RoutingRefusal("owner_unauthorized");
    const fences = [...(source ? [source] : []), effective].sort((a, b) =>
      destinationFenceSortKey({
        inbox: a,
        projectId: task.projectId,
        stage: "mutation_rearm",
      }).localeCompare(
        destinationFenceSortKey({ inbox: b, projectId: task.projectId, stage: "mutation_rearm" }),
      ),
    );
    await withRoutingAuthorityPrefix(tx, async () => {
      for (const candidate of fences) {
        const access = await lockDestinationAccess(tx, {
          inbox: candidate,
          projectId: task.projectId,
          stage: "mutation_rearm",
        });
        if ("refused" in access) throw new RoutingRefusal(access.refused);
      }
    });
    if (original?.decisionKey) await lockDecisionGroup(tx, original.decisionKey);
    const actor = await authorizeRoutingActor(
      tx,
      effective,
      task.projectId,
      task.createdBy,
      witness,
    );
    if ("refused" in actor) throw new RoutingRefusal(actor.refused);
    userId = actor.userId;
  };
  const lockObligation = async (tx: Tx) => {
    const obligation = await lockRearmedObligation(tx, inbox, delivery, task.id);
    const basis = subjectRoutingBasis(obligation.slot);
    const sourceAuthorization = await resolveRoutingSourceAuthorization(
      tx,
      { ...context, inbox: effective, witness },
      task,
      {
        ...(basis ? { channelId: basis.sourceChannelId } : {}),
        inbox: obligation.source,
      },
    );
    return { ...obligation, sourceAuthorization };
  };
  // A fresh re-arm retains its accepted target and reply template. Read the
  // current destination only for rendering, never to re-select the owner.
  const readFreshTaskSnapshot = async (
    tx: Tx,
    obligation: Awaited<ReturnType<typeof lockObligation>>,
  ): Promise<JsonObject | undefined> => {
    if (
      inbox.eventClass !== "fresh" ||
      !usesTaskTemplate(
        routingMessageTemplate(obligation.revision.config, effective.eventType, {
          followupRow: "replies",
        }),
      )
    )
      return undefined;
    const [current] = await tx.select().from(tasks).where(eq(tasks.id, task.id));
    if (!current || current.projectId !== task.projectId)
      throw new RoutingRefusal("owner_unauthorized");
    return readRoutingTaskSnapshot(tx, current);
  };
  let documentAttachments = emptyHumanTextAttachments();
  const commit = async (
    tx: Tx,
    coordinatorId: number | null,
    reopening: boolean,
    lifecycleOwner = false,
    taskSnapshot?: JsonObject,
  ) => {
    const obligation = await lockObligation(tx);
    if (obligation.slot.winningRevision !== snapshot.winningRevision)
      throw new RoutingRetry("subject_changed");
    if (obligation.slot.pendingInputId || obligation.slot.mailboxEntryId) {
      await settleRoutingDelivery(tx, obligation.live, "ignored", "obligation_superseded", {
        taskId: task.id,
      });
      return;
    }
    await claimWakeBotDelivery(
      tx,
      task.id,
      effective,
      obligation.live,
      task.projectId,
      effective.wakeBotAuthority?.sponsorUserId ?? task.createdBy,
    );
    const correction =
      obligation.slot.winningContent?.correction === true ||
      obligation.slot.winningContent?.materializedOriginal === true;
    const state = await readTaskLifecycleState(tx, task.id);
    let attachmentNotices: IntegrationAttachmentNotices | undefined;
    const mutationMessage = await completeDeliveryMessage(
      tx,
      delivery.id,
      renderMutationMessage(effective, correction, userId),
    );
    let payload = formatForAgent(mutationMessage.segments);
    let displayBody = mutationMessage.text;
    if (inbox.eventClass === "fresh") {
      const template = routingMessageTemplate(obligation.revision.config, effective.eventType, {
        followupRow: "replies",
      });
      if (usesTaskTemplate(template) && !taskSnapshot)
        throw new Error("rearmed message task snapshot missing");
      const message = await renderDeliveryMessage(
        tx,
        delivery.id,
        template,
        { event: effective.envelope, payload: effective.payload, task: taskSnapshot },
        { mode: "markdown", trustedEventText: authorizedMemberText(effective, userId) },
      );
      const documents = await attachRoutingHumanDocumentRefs(tx, {
        inbox: effective,
        delivery: obligation.live,
        mode: "mutation",
        sourceChannelIds: [],
        taskId: task.id,
        userId,
        deferNotices: true,
      });
      documentAttachments = documents.attachments;
      attachmentNotices = {
        triggers: documents.attachments.notices,
        emitted: documents.attachments.emitted,
        authoredText: documents.attachments.authoredText,
        deliveredText: formatForAgent(message.segments),
      };
      payload = [documents.note, formatForAgent(message.segments)].filter(Boolean).join("\n\n");
      displayBody = message.text;
    }
    if (!correction)
      payload = [subjectPreviousChannelContext(obligation.slot)?.text, payload]
        .filter(Boolean)
        .join("\n\n");
    payload = withUntrustedNotice(payload);
    const input = await insertIntegrationInput(tx, {
      sourceAuthorization: obligation.sourceAuthorization,
      taskId: task.id,
      ...integrationInputIdentity(effective, obligation.live),
      payload,
      displayBody,
      sender: { userId },
      origin: { inbox: effective, authorizedMember: authorizedMemberText(effective, userId) },
      attachmentNotices,
      coordinatorId,
      started: reopening || state?.phase !== "setup",
    });
    await tx
      .update(integrationSubjects)
      .set({ pendingInputId: input.pendingInputId, mailboxEntryId: input.mailboxId })
      .where(obligation.where);
    if (obligation.original)
      await tx
        .update(integrationInboxDeliveries)
        .set({ pendingInputId: input.pendingInputId })
        .where(eq(integrationInboxDeliveries.id, obligation.original.id));
    await settleRoutingDelivery(tx, obligation.live, "followup", "rearmed_input", {
      taskId: task.id,
      destinationProjectId: task.projectId,
      pendingInputId: input.pendingInputId,
      appliedRevision: obligation.slot.winningRevision,
    });
    if (
      (input.pendingInputId || input.mailboxId) &&
      userId &&
      authorizedMemberText(effective, userId)
    ) {
      if (lifecycleOwner) await recordHumanTaskAction(tx, { taskId: task.id, userId });
      else await recordHumanTaskActionInEntityMutation(tx, { taskId: task.id, userId });
    }
    return input;
  };
  const agent = await getCoordinatorAgentForTask(db, task.id);
  if (!delivery.claimToken || (!agent && inbox.eventClass === "input_mutation"))
    throw new RoutingRetry("reopen_owner_unavailable");
  const result = await db.transaction(async (tx) => {
    await fence(tx);
    await tx.select().from(tasks).where(eq(tasks.id, task.id)).for(TASK_ROW_LOCK);
    const obligation = await lockObligation(tx);
    const state = await readTaskLifecycleState(tx, task.id);
    if (!state) throw new RoutingRefusal("task_terminal");
    if (obligation.slot.pendingInputId || obligation.slot.mailboxEntryId) {
      await settleRoutingDelivery(tx, obligation.live, "ignored", "obligation_superseded", {
        taskId: task.id,
      });
      return {};
    }
    if (state.phase !== "closed")
      return {
        input: await commit(
          tx,
          agent?.id ?? null,
          false,
          false,
          await readFreshTaskSnapshot(tx, obligation),
        ),
      };
    const eligibility = await routingCloseEligibility(
      tx,
      task.id,
      obligation.live,
      obligation.revision.config.afterClose,
      undefined,
      effective.reopenAuthority && (effective.actor.isBot || obligation.slot.reopenAuthority),
    );
    if (!eligibility.eligible) {
      await settleRoutingDelivery(
        tx,
        obligation.live,
        "ignored",
        effective.reopenAuthority && (effective.actor.isBot || obligation.slot.reopenAuthority)
          ? "task_terminal"
          : "context_only",
        {
          taskId: task.id,
        },
      );
      return {};
    }
    return { close: eligibility };
  });
  if (result.input?.event) await publishInsertedTaskEvent(db, result.input.event);
  if (result.close) {
    if (!agent) throw new RoutingDeferred("reopen_owner_unavailable");
    const pinnedSnapshots = new WeakMap<Tx, JsonObject | undefined>();
    const options: IntegrationReopenOptions = {
      authenticatedIntegrationDelivery: {
        deliveryId: delivery.id,
        claimToken: delivery.claimToken,
        basis: { kind: "rearmed_input" },
      },
      beforeTaskLock: fence,
      reopenParticipants:
        inbox.eventClass === "fresh"
          ? [
              {
                key: "routing-task-snapshot",
                prelock: () => Promise.resolve(),
                applyPinned: async (tx) => {
                  const obligation = await lockObligation(tx);
                  if (obligation.slot.winningRevision !== snapshot.winningRevision)
                    throw new RoutingRetry("subject_changed");
                  pinnedSnapshots.set(tx, await readFreshTaskSnapshot(tx, obligation));
                },
              },
            ]
          : undefined,
      integrationSettlement: async (tx, owner) => {
        const state = await readTaskLifecycleState(tx, task.id);
        if (
          !state ||
          (owner.reopening
            ? state.phase !== "closed" || state.cycle !== result.close.cycle
            : state.phase === "closed")
        )
          throw new RoutingRetry("owner_close_changed");
        if (inbox.eventClass === "fresh" && !pinnedSnapshots.has(tx))
          throw new RoutingRetry("reopen_resources_unprepared");
        const input = await commit(
          tx,
          owner.agent.id,
          owner.reopening,
          true,
          pinnedSnapshots.get(tx),
        );
        if (input?.event) owner.emitted.add(input.event);
      },
    };
    let blocked = false;
    try {
      const opts = { ...options, source: "system" as const, userId: userId ?? task.createdBy };
      if (hasConversationRetention(task)) {
        const reopened = await reopenConversationalTaskForAgent(db, task.id, agent, opts);
        if (reopened.removalWait) throw new RoutingRemovalDeferred(task.id);
        blocked = !reopened.reopened && !reopened.respawned;
      } else {
        const reopened = await reopenCompletedTaskForAgent(db, task.id, agent, opts);
        if (reopened.outcome === "blocked_pending_disposition" && reopened.removalWait)
          throw new RoutingRemovalDeferred(task.id);
        blocked = reopened.outcome === "blocked_pending_disposition";
      }
    } catch (error) {
      if (error instanceof Error && isRuntimeOfflineError(error))
        throw new RoutingDeferred("runtime_offline");
      throw error;
    }
    const [live] = await db
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.id, delivery.id));
    if (live?.status !== "settled") {
      if (blocked) throw new RoutingDeferred("blocked_pending_disposition");
      throw new RoutingRetry("owner_changed_during_reopen");
    }
  }
  await publishHumanTextAttachments(db, documentAttachments);
  await ensurePendingInputsDrainableForTask(db, task.id);
  return true;
}

/** Re-admit the retained text in place, never re-render or re-select its task. */
async function routeParkedForgeInput(db: AppDb, context: RoutingStageContext) {
  const { delivery } = context;
  const taskId = delivery.taskId;
  const token = delivery.claimToken;
  if (!taskId || !token || !delivery.inputRearmedAt) throw new RoutingRefusal("owner_unauthorized");
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
  const entry = await db.transaction((tx) => checkMailPosition(tx, taskId, delivery.id));
  if (!task || !entry?.presentation?.obligation) throw new RoutingRefusal("owner_unauthorized");
  const prepare = await prepareMailAuthority(db, entry);
  const fence = (tx: Tx) => fenceParkedMail(tx, entry, token, prepare);
  const inspect = async (tx: Tx) => {
    const live = await lockRoutingDelivery(tx, delivery);
    const owner = await validateParkedMail(tx, taskId, live);
    await checkMailOwner(tx, taskId, owner);
    return { live, owner };
  };
  const restore = async (tx: Tx) => {
    const { live } = await inspect(tx);
    await tx
      .update(taskInputMailbox)
      .set({ dueAt: dbNow(), claimToken: null, claimUntil: null })
      .where(eq(taskInputMailbox.id, entry.id));
    await settleRoutingDelivery(tx, live, "followup", "rearmed_input", {
      taskId,
      destinationProjectId: task.projectId,
    });
    await wakeMailHead(tx, taskId);
  };
  const eligible = await db.transaction(async (tx) => {
    await fence(tx);
    await tx.select().from(tasks).where(eq(tasks.id, taskId)).for(TASK_ROW_LOCK);
    const { live, owner } = await inspect(tx);
    const state = await readTaskLifecycleState(tx, taskId);
    if (!state) throw new RoutingRefusal("task_terminal");
    if (state.phase !== "closed") {
      await restore(tx);
      return false;
    }
    const close = await checkMailReopen(tx, taskId, live, owner);
    if (!close.eligible) throw new RoutingRefusal("task_terminal");
    return true;
  });
  if (!eligible) return true;
  const agent = await getCoordinatorAgentForTask(db, taskId);
  if (!agent) throw new RoutingDeferred("reopen_owner_unavailable");
  const opts: IntegrationReopenOptions & { source: "system"; userId: string } = {
    authenticatedIntegrationDelivery: {
      deliveryId: delivery.id,
      claimToken: token,
      basis: { kind: "rearmed_input" },
    },
    beforeTaskLock: fence,
    integrationSettlement: restore,
    source: "system",
    userId: entry.sender.userId ?? task.createdBy,
  };
  try {
    if (hasConversationRetention(task)) {
      const reopened = await reopenConversationalTaskForAgent(db, taskId, agent, opts);
      if (reopened.removalWait) throw new RoutingRemovalDeferred(taskId);
    } else {
      const reopened = await reopenCompletedTaskForAgent(db, taskId, agent, opts);
      if (reopened.outcome === "blocked_pending_disposition" && reopened.removalWait)
        throw new RoutingRemovalDeferred(taskId);
    }
  } catch (error) {
    if (error instanceof Error && isRuntimeOfflineError(error))
      throw new RoutingDeferred("runtime_offline");
    throw error;
  }
  const [live] = await db
    .select()
    .from(integrationInboxDeliveries)
    .where(eq(integrationInboxDeliveries.id, delivery.id));
  if (live?.status !== "settled") throw new RoutingDeferred("blocked_pending_disposition");
  return true;
}
