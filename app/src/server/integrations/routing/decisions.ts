import { setInboxRetentionOwner, waitsForRemoval } from "./delivery-owner";
import { recordHumanTaskActionInEntityMutation } from "@/server/engine/human-task-action-boundary";
import { integrationActorSchema } from "./actor-schema";
import { renderDeliveryMessage } from "./message-render";
import { lockRoutingAccountPrefix } from "./access-fence";
import { lockDecisionGroup } from "./decision-lock";
import { effectiveInbox } from "./occurrence-preparation";
import { isStagedForgeDelivery } from "./delivery-lane";
import {
  prepareTaskChannelDestinations,
  resolveTaskChannelDestinations,
} from "./channel-destinations";
import {
  authorizeResolvedRoutingSource,
  resolveRoutingSourceAuthorization,
} from "./source-channel";
import { deriveHolderKeys } from "./holder-keys";
import { findRoutingHolder } from "./claims";
import { and, asc, eq, isNull, or } from "drizzle-orm";
import { z } from "zod";
import { getDb, type AppDb } from "@/server/db/client";
import type { IntegrationActor } from "@/server/db/json-types";
import {
  integrationInbox,
  integrationInboxDeliveries,
  integrationReceipts,
  tasks,
  projectLoopRevisions,
  integrationSubjects,
} from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { dbNow } from "@/server/db/sql-clock";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import { ensurePendingInputsDrainableForTask } from "@/server/engine/delivery";
import { destinationFenceSortKey, lockDestinationAccess } from "./access-fence";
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
  RoutingRetry,
  settleRoutingDelivery,
} from "./settlement";
import {
  applyRouting,
  planRouting,
  processIntegrationDelivery,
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
export type DecisionSelection = z.infer<typeof selectionSchema>;
const groupWhere = (id: string) =>
  or(eq(integrationInboxDeliveries.id, id), eq(integrationInboxDeliveries.decisionGroupId, id));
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

/**
 * Owns its transactions and durable selection checkpoint before waking workers.
 * Call outside CapabilityHandler.execute's tx; a chooser press handler needs a tx-aware checkpoint seam.
 */
export async function resolveAwaitingDecision(
  groupId: string,
  generation: number,
  selection: DecisionSelection,
  actor: IntegrationActor,
  db: AppDb = getDb(),
): Promise<void> {
  selection = selectionSchema.parse(selection);
  for (let attempt = 0; attempt < 3; attempt++) {
    const snapshot = await db
      .select({ delivery: integrationInboxDeliveries, inbox: integrationInbox })
      .from(integrationInboxDeliveries)
      .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
      .where(groupWhere(groupId))
      .orderBy(asc(integrationInboxDeliveries.id))
      .then((rows) =>
        rows.map((row) => ({ ...row, inbox: effectiveInbox(row.inbox, row.delivery) })),
      );
    if (snapshot.some(({ inbox }) => isStagedForgeDelivery(inbox)))
      throw new RoutingRefusal("remote_forge_decision_unsupported");
    const selectorWitnesses = new Map(
      await Promise.all(
        snapshot.map(
          async (row) =>
            [
              row.delivery.id,
              await prepareRoutingWitness(db, withEffectiveActor(row.inbox, actor)),
            ] as const,
        ),
      ),
    );
    const root = snapshot.find((row) => row.delivery.id === groupId);
    if (!root) throw new RoutingRefusal("decision_missing");
    if (root.delivery.decisionGroupId !== null) throw new RoutingRefusal("decision_not_root");
    const holders = await db.transaction(async (tx) =>
      findRoutingHolder(
        tx,
        await deriveHolderKeys(tx, root.inbox),
        root.inbox.accountId,
        root.inbox,
      ),
    );
    if (new Set(holders.map((row) => row.taskId)).size > 1) throw new RoutingRefusal("ambiguous");
    if (holders[0]) selection = { taskId: holders[0].taskId };
    const [owner] =
      "taskId" in selection
        ? await db.select().from(tasks).where(eq(tasks.id, selection.taskId))
        : [];
    const selectedLoopId = "newFromLoopId" in selection ? selection.newFromLoopId : null;
    const [revision] =
      selectedLoopId !== null
        ? await db
            .select()
            .from(projectLoopRevisions)
            .where(
              eq(
                projectLoopRevisions.id,
                root.delivery.candidates.find(
                  (candidate) => candidate.loopId === selectedLoopId && candidate.enabled,
                )?.revisionId ?? "00000000-0000-0000-0000-000000000000",
              ),
            )
        : [];
    const projectId = owner?.projectId ?? revision?.projectId;
    const machineUserId = owner?.createdBy ?? revision?.runAsUserId;
    if (
      !projectId ||
      !machineUserId ||
      ("newFromLoopId" in selection && revision?.config.action !== "create")
    )
      throw new RoutingRefusal("decision_selection_invalid");
    try {
      const activationLeaderId = await db.transaction(async (tx) => {
        await lockRoutingAccountPrefix(
          tx,
          snapshot.map((row) => row.inbox.accountId),
        );
        for (const row of [...snapshot].sort((a, b) => {
          const left = destinationFenceSortKey({
            inbox: a.inbox,
            projectId,
            stage: "decision_activation",
          });
          const right = destinationFenceSortKey({
            inbox: b.inbox,
            projectId,
            stage: "decision_activation",
          });
          return left < right ? -1 : left > right ? 1 : 0;
        })) {
          const access = await lockDestinationAccess(tx, {
            inbox: row.inbox,
            projectId,
            stage: "decision_activation",
          });
          if ("refused" in access) throw new RoutingRefusal(access.refused);
          const eligible = await authorizeRoutingActor(
            tx,
            withEffectiveActor(row.inbox, actor),
            projectId,
            machineUserId,
            selectorWitnesses.get(row.delivery.id) ?? null,
          );
          if ("refused" in eligible) throw new RoutingRefusal(eligible.refused);
        }
        if (root.delivery.decisionKey) await decisionKeyLock(tx, root.delivery.decisionKey);
        if (owner) {
          const [locked] = await tx
            .select()
            .from(tasks)
            .where(and(eq(tasks.id, owner.id), eq(tasks.projectId, projectId)))
            .for(TASK_ROW_LOCK);
          if (!locked) throw new RoutingRefusal("target_missing");
        }
        const locked = await tx
          .select()
          .from(integrationInboxDeliveries)
          .where(groupWhere(groupId))
          .orderBy(asc(integrationInboxDeliveries.id))
          .for("update");
        const current = locked.find((row) => row.id === groupId);
        if (
          current?.status !== "awaiting_decision" ||
          current.decisionGeneration !== generation ||
          current.decisionActivatedAt
        )
          throw new RoutingRefusal("stale_generation");
        if (current.decisionExpiresAt && current.decisionExpiresAt <= (await dueWorkTime(tx)))
          throw new RoutingRefusal("decision_expired");

        const joined = await tx
          .select()
          .from(integrationInboxDeliveries)
          .where(groupWhere(groupId))
          .orderBy(asc(integrationInboxDeliveries.id));
        if (joined.map((row) => row.id).join() !== snapshot.map((row) => row.delivery.id).join())
          throw new RoutingRetry("decision_group_changed");
        const active = joined.filter(
          (row) => row.status === "awaiting_decision" && row.reason !== "deleted_before_decision",
        );
        const leaderId = active.find((row) => row.id === groupId)?.id ?? active[0]?.id;
        if (!leaderId) throw new RoutingRefusal("deleted_before_decision");
        for (const row of active)
          await tx
            .update(integrationInboxDeliveries)
            .set({
              status: "pending",
              decisionActivatedAt: dbNow(),
              decisionActivation: { selection, actor, leaderId },
              dueAt: dbNow(),
              claimToken: null,
              claimUntil: null,
              routingTrace: [
                ...row.routingTrace.slice(-63),
                {
                  step: "decision_activation",
                  reason: JSON.stringify({ selection, actor, leaderId }),
                },
              ],
            })
            .where(eq(integrationInboxDeliveries.id, row.id));
        if (!active.some((row) => row.id === groupId))
          await tx
            .update(integrationInboxDeliveries)
            .set({
              status: "settled",
              settledAt: dbNow(),
              dueAt: null,
              decisionActivatedAt: dbNow(),
              decisionActivation: { selection, actor, leaderId },
            })
            .where(eq(integrationInboxDeliveries.id, groupId));
        return leaderId;
      });
      const ids = [
        activationLeaderId,
        ...snapshot
          .sort((a, b) => a.delivery.admittedAt.getTime() - b.delivery.admittedAt.getTime())
          .map((row) => row.delivery.id)
          .filter((id) => id !== activationLeaderId),
      ];
      for (const id of ids) await processIntegrationDelivery(db, id);
      return;
    } catch (error) {
      if (
        error instanceof RoutingRefusal &&
        ["destination_access_revoked", "context_only", "principal_ineligible"].includes(
          error.reason,
        )
      ) {
        await db.transaction(async (tx) => {
          const rows = await tx
            .select()
            .from(integrationInboxDeliveries)
            .where(groupWhere(groupId))
            .orderBy(asc(integrationInboxDeliveries.id))
            .for("update");
          const current = rows.find((row) => row.id === groupId);
          if (current?.status !== "awaiting_decision" || current.decisionGeneration !== generation)
            return;
          for (const row of rows.filter((item) => item.status === "awaiting_decision")) {
            await tx
              .update(integrationInboxDeliveries)
              .set({
                status: "settled",
                decision: "refused",
                reason: error.reason,
                settledAt: dbNow(),
                dueAt: null,
              })
              .where(eq(integrationInboxDeliveries.id, row.id));
            if (row.receiptId)
              await tx
                .update(integrationReceipts)
                .set({ decision: "refused", reason: error.reason })
                .where(eq(integrationReceipts.id, row.receiptId));
          }
        });
      }
      if (!(error instanceof RoutingRetry) || attempt === 2) throw error;
    }
  }
}
