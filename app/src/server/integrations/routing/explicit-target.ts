import { recordHumanTaskActionInEntityMutation } from "@/server/engine/human-task-action-boundary";
import { renderDeliveryMessage } from "./message-render";
import {
  authorizeResolvedRoutingSource,
  resolveRoutingSourceAuthorization,
} from "./source-channel";
import { lockOriginalSubject, handoffOriginalSubject, lockOriginalDestination } from "./mutations";
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { projects, tasks } from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import { ensurePendingInputsDrainableForTask } from "@/server/engine/delivery";
import { authorizedMemberText, authorizeRoutingActor } from "./eligibility";
import { deliverIntegrationFollowUp } from "./followup";
import { getIntegrationProvider } from "./registry";
import type { RoutingStageContext } from "./processor";
import {
  prepareTaskChannelDestinations,
  resolveTaskChannelDestinations,
} from "./channel-destinations";
import { lockRoutingDelivery, RoutingRefusal, settleRoutingDelivery } from "./settlement";
import { formatForAgent } from "./template-language/render";

export async function deliverExplicitTarget(
  db: AppDb,
  context: RoutingStageContext,
): Promise<void> {
  const { inbox, delivery, witness } = context;
  const id = inbox.explicitTarget?.taskId;
  if (!id) throw new RoutingRefusal("target_unauthorized");
  const [owner] = await db
    .select({ task: tasks })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(and(eq(tasks.id, id), eq(projects.accountId, inbox.accountId)))
    .limit(1);
  if (!owner) throw new RoutingRefusal("target_unauthorized");
  delivery.destinationProjectId = owner.task.projectId;
  const origin = getIntegrationProvider(inbox.provider).deriveTriggerChannel?.(inbox);
  const prepared = prepareTaskChannelDestinations(
    origin
      ? [
          {
            accountId: inbox.accountId,
            projectId: owner.task.projectId,
            channel: origin,
            actor: inbox.actor,
            inbox,
            stage: "followup",
          },
        ]
      : [],
  );
  const result = await db.transaction(async (tx) => {
    const access = await lockOriginalDestination(tx, {
      machineUserId: owner.task.createdBy,
      inbox,
      projectId: owner.task.projectId,
      stage: "explicit_target",
      additionalFences: prepared.fences,
    });
    if ("refused" in access) throw new RoutingRefusal(access.refused);
    await authorizeResolvedRoutingSource(
      tx,
      { inbox, delivery, witness },
      owner.task,
      resolveTaskChannelDestinations(tx, prepared),
    );
    const principal = await authorizeRoutingActor(
      tx,
      inbox,
      owner.task.projectId,
      owner.task.createdBy,
      witness,
    );
    if ("refused" in principal) throw new RoutingRefusal(principal.refused);
    const [task] = await tx
      .select()
      .from(tasks)
      .where(eq(tasks.id, id))
      .limit(1)
      .for(TASK_ROW_LOCK);
    if (!task || task.projectId !== owner.task.projectId)
      throw new RoutingRefusal("target_unauthorized");
    const live = await lockRoutingDelivery(tx, delivery);
    const type = getIntegrationProvider(inbox.provider).eventTypes[inbox.eventType];
    if (
      !type?.authorizeExplicitTarget ||
      "refused" in (await type.authorizeExplicitTarget(tx, inbox, task))
    )
      throw new RoutingRefusal("target_unauthorized");
    context.latestFailureOwner = task.id;
    const sourceAuthorization = await resolveRoutingSourceAuthorization(
      tx,
      { inbox, witness, delivery },
      task,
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
      { mode: "markdown", trustedEventText: authorizedMemberText(inbox, principal.userId) },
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
      sender: { userId: principal.userId },
      origin: { inbox, authorizedMember: authorizedMemberText(inbox, principal.userId) },
    });
    await handoffOriginalSubject(tx, inbox, {
      taskId: task.id,
      delivery: live,
      revisionId: null,
      ...input,
    });
    await settleRoutingDelivery(tx, live, "followup", null, {
      taskId: task.id,
      appliedRevision: inbox.subjectRevision,
      canonicalDeliveryId: inbox.subjectKey ? live.id : null,
      destinationProjectId: task.projectId,
      pendingInputId: input.pendingInputId,
      renderedIntent: { message },
    });
    if (
      (input.pendingInputId || input.mailboxId) &&
      principal.userId &&
      authorizedMemberText(inbox, principal.userId)
    )
      await recordHumanTaskActionInEntityMutation(tx, {
        taskId: task.id,
        userId: principal.userId,
        mentionSource: { markdown: [inbox.envelope.text ?? ""] },
      });
    return input;
  });
  if (result.event) await publishInsertedTaskEvent(db, result.event);
  await ensurePendingInputsDrainableForTask(db, id);
}
