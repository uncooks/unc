import { setInboxRetentionOwner, waitsForRemoval } from "./delivery-owner";
import { recordHumanTaskActionInEntityMutation } from "@/server/engine/human-task-action-boundary";
import { integrationActorSchema } from "./actor-schema";
import { renderDeliveryMessage } from "./message-render";
import { lockDecisionGroup } from "./decision-lock";
import { isStagedForgeDelivery } from "./delivery-lane";
import {
  prepareTaskChannelDestinations,
  resolveTaskChannelDestinations,
} from "./channel-destinations";
import {
  authorizeResolvedRoutingSource,
  resolveRoutingSourceAuthorization,
} from "./source-channel";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { type AppDb } from "@/server/db/client";
import type { IntegrationActor } from "@/server/db/json-types";
import {
  integrationInboxDeliveries,
  integrationReceipts,
  tasks,
  integrationSubjects,
} from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { dbNow } from "@/server/db/sql-clock";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import { ensurePendingInputsDrainableForTask } from "@/server/engine/delivery";
import {
  authorizedMemberText,
  authorizeRoutingActor,
  prepareRoutingWitness,
  withEffectiveActor,
} from "./eligibility";
import { getIntegrationProvider, scopedKey, type InboxDelivery } from "./registry";
import {
  lockRoutingDelivery,
  RoutingDeferred,
  RoutingRefusal,
  settleRoutingDelivery,
} from "./settlement";
import {
  applyRouting,
  planRouting,
  type RoutingStageContext,
  type RoutingStageHook,
} from "./processor";
import { deliverIntegrationFollowUp } from "./followup";
import {
  handoffOriginalSubject,
  lockOriginalSubject,
  subjectWhere,
  lockOriginalDestination,
  authorizeUnroutedActor,
} from "./mutations";
import { formatForAgent } from "./template-language/render";

const selectionSchema = z.union([
  z.object({ taskId: z.string().min(1) }),
  z.object({ newFromLoopId: z.uuid() }),
]);
const activationSchema = z.object({
  selection: selectionSchema,
  leaderId: z.uuid(),
  actor: integrationActorSchema,
});
const decisionKeyLock = lockDecisionGroup;
function activation(delivery: InboxDelivery) {
  const parsed = activationSchema.safeParse(delivery.decisionActivation);
  if (!parsed.success) throw new RoutingRefusal("decision_selection_invalid");
  return parsed.data;
}

async function deliverSelectedOwner(
  db: AppDb,
  context: RoutingStageContext,
  taskId: string,
  actor: IntegrationActor,
) {
  const { inbox, delivery } = context;
  const [owner] = await db.select().from(tasks).where(eq(tasks.id, taskId));
  if (!owner) throw new RoutingRefusal("target_missing");
  delivery.destinationProjectId = owner.projectId;
  const selectorWitness = await prepareRoutingWitness(db, withEffectiveActor(inbox, actor));
  const origin = getIntegrationProvider(inbox.provider).deriveTriggerChannel?.(inbox);
  const prepared = prepareTaskChannelDestinations(
    origin
      ? [
          {
            accountId: inbox.accountId,
            projectId: owner.projectId,
            channel: origin,
            actor: inbox.actor,
            inbox,
            stage: "followup",
          },
        ]
      : [],
  );
  const result = await db.transaction(async (tx) => {
    const fence = await lockOriginalDestination(tx, {
      machineUserId: owner.createdBy,
      inbox,
      projectId: owner.projectId,
      stage: "decision_activation",
      additionalFences: prepared.fences,
    });
    if ("refused" in fence) throw new RoutingRefusal(fence.refused);
    await authorizeResolvedRoutingSource(
      tx,
      { ...context, selectionActor: actor, selectionWitness: selectorWitness },
      owner,
      resolveTaskChannelDestinations(tx, prepared),
    );
    const selector = await authorizeRoutingActor(
      tx,
      withEffectiveActor(inbox, actor),
      owner.projectId,
      owner.createdBy,
      selectorWitness,
    );
    if ("refused" in selector) throw new RoutingRefusal(selector.refused);
    const sender = await authorizeRoutingActor(
      tx,
      inbox,
      owner.projectId,
      owner.createdBy,
      context.witness,
    );
    if ("refused" in sender) throw new RoutingRefusal(sender.refused);
    const [task] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, owner.id), eq(tasks.projectId, owner.projectId)))
      .for(TASK_ROW_LOCK);
    if (!task) throw new RoutingRefusal("target_missing");
    const live = await lockRoutingDelivery(tx, delivery);
    const sourceAuthorization = await resolveRoutingSourceAuthorization(
      tx,
      context,
      task,
      { inbox },
      [{ inbox: withEffectiveActor(inbox, actor), witness: selectorWitness }],
    );
    if (!(await lockOriginalSubject(tx, inbox, live))) {
      await settleRoutingDelivery(tx, live, "ignored", "tombstoned");
      return { event: undefined };
    }
    const message = await renderDeliveryMessage(
      tx,
      delivery.id,
      "{event.text}",
      { event: inbox.envelope, payload: inbox.payload },
      { mode: "markdown", trustedEventText: authorizedMemberText(inbox, sender.userId) },
    );
    if (!message.text.trim() && !inbox.attachments?.length) {
      await settleRoutingDelivery(tx, live, "deduped", "empty_message");
      return { event: undefined };
    }
    const input = await deliverIntegrationFollowUp(tx, {
      sourceAuthorization,
      task,
      delivery: live,
      payload: formatForAgent(message.segments),
      displayBody: message.text,
      sender: { userId: sender.userId },
      origin: { inbox, authorizedMember: authorizedMemberText(inbox, sender.userId) },
    });
    await handoffOriginalSubject(tx, inbox, {
      taskId,
      delivery: live,
      revisionId: null,
      ...input,
    });
    await settleRoutingDelivery(tx, live, "followup", null, {
      taskId,
      appliedRevision: inbox.subjectRevision,
      canonicalDeliveryId: inbox.subjectKey ? live.id : null,
      destinationProjectId: task.projectId,
      pendingInputId: input.pendingInputId,
      renderedIntent: { message },
    });
    if (
      (input.pendingInputId || input.mailboxId) &&
      sender.userId &&
      authorizedMemberText(inbox, sender.userId)
    )
      await recordHumanTaskActionInEntityMutation(tx, {
        taskId,
        userId: sender.userId,
        mentionSource: { markdown: [inbox.envelope.text ?? ""] },
      });
    return input;
  });
  if (result.event) await publishInsertedTaskEvent(db, result.event);
  await ensurePendingInputsDrainableForTask(db, taskId);
}

/** Called after claim routing, so a frozen conversation owner always wins over the chooser. */
export const routeAwaitingDecision: RoutingStageHook = async (db, context) => {
  const { inbox, delivery } = context;
  if (isStagedForgeDelivery(inbox)) {
    if (delivery.status === "awaiting_decision" || delivery.decisionActivation)
      throw new RoutingRefusal("remote_forge_decision_unsupported");
    return false;
  }
  if (delivery.status === "awaiting_decision" && !delivery.decisionActivatedAt) {
    await db.transaction(async (tx) => {
      if (delivery.decisionKey) await decisionKeyLock(tx, delivery.decisionKey);
      const live = await lockRoutingDelivery(tx, delivery);
      if (live.decisionExpiresAt && live.decisionExpiresAt <= (await dueWorkTime(tx)))
        await settleRoutingDelivery(
          tx,
          live,
          live.reason === "deleted_before_decision" ? "ignored" : "refused",
          live.reason === "deleted_before_decision"
            ? "deleted_before_decision"
            : "decision_expired",
        );
      else throw new RoutingDeferred("decision_not_due");
    });
    return true;
  }
  if (delivery.decisionActivatedAt) {
    const selected = activation(delivery);
    if ("taskId" in selected.selection)
      await deliverSelectedOwner(db, context, selected.selection.taskId, selected.actor);
    else if (delivery.id === selected.leaderId) {
      const loopId = selected.selection.newFromLoopId;
      const plan = await db.transaction((tx) =>
        planRouting(tx, delivery, {
          dryRun: false,
          onlyLoopId: loopId,
          inbox,
        }),
      );
      context.selectionActor = selected.actor;
      context.selectionWitness = await prepareRoutingWitness(
        db,
        withEffectiveActor(inbox, selected.actor),
      );
      await applyRouting(db, context, plan);
    } else {
      const [leader] = await db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, selected.leaderId));
      if (leader?.status !== "settled") throw new RoutingDeferred("decision_leader_pending");
      if (!leader.taskId) throw new RoutingRefusal("decision_leader_refused");
      await deliverSelectedOwner(db, context, leader.taskId, selected.actor);
    }
    return true;
  }
  const type = getIntegrationProvider(inbox.provider).eventTypes[inbox.eventType];
  const candidates = await db.transaction(
    async (tx) => (await type?.needsDecision?.(tx, inbox)) ?? null,
  );
  if (!candidates?.length) return false;
  await db.transaction(async (tx) => {
    await authorizeUnroutedActor(tx, context);
    const key = scopedKey(
      inbox,
      "decision",
      JSON.stringify([
        inbox.conversationKey ?? inbox.occurrenceId,
        inbox.actor.uncUserId ?? inbox.actor.providerUserId,
      ]),
    );
    await decisionKeyLock(tx, key);
    const live = await lockRoutingDelivery(tx, delivery);
    const [root] = await tx
      .select()
      .from(integrationInboxDeliveries)
      .where(
        and(
          eq(integrationInboxDeliveries.decisionKey, key),
          eq(integrationInboxDeliveries.status, "awaiting_decision"),
          isNull(integrationInboxDeliveries.decisionGroupId),
        ),
      );
    if (root?.decisionExpiresAt && root.decisionExpiresAt <= (await dueWorkTime(tx)))
      throw new RoutingDeferred("decision_expiry_pending");
    const expiresAt =
      root?.decisionExpiresAt ?? new Date((await dueWorkTime(tx)).getTime() + 24 * 60 * 60 * 1000);
    await lockOriginalSubject(tx, inbox, live);
    await tx
      .update(integrationInboxDeliveries)
      .set({
        status: "awaiting_decision",
        ...(waitsForRemoval(live) ? { failureOwnerTaskId: null } : {}),
        decision: "awaiting_decision",
        decisionKey: key,
        decisionGroupId: root?.id ?? null,
        decisionGeneration: root?.decisionGeneration ?? 1,
        decisionExpiresAt: expiresAt,
        dueAt: expiresAt,
      })
      .where(eq(integrationInboxDeliveries.id, live.id));
    if (waitsForRemoval(live)) await setInboxRetentionOwner(tx, live.inboxId, live.taskId);
    if (live.receiptId)
      await tx
        .update(integrationReceipts)
        .set({ decision: "awaiting_decision" })
        .where(eq(integrationReceipts.id, live.receiptId));
    if (inbox.subjectKey)
      await tx
        .update(integrationSubjects)
        .set({ handoff: "awaiting_decision", updatedAt: dbNow() })
        .where(subjectWhere(inbox));
  });
  return true;
};
