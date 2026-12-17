import { guardReplacement, replacementOpen } from "../routing/decision-group-state";
import { jsonValueSchema } from "@/lib/json-value";
import { sameLoopHistory } from "@/server/db/loop-history";
import { decisionRoutingOutcome } from "../routing/decision-group-state";
import { resolveSlackSender } from "./sender";
import { isEligibleUncUser } from "../routing/eligibility";
import { loadSlackAccountIntegration } from "./provider-storage";
import { ulid } from "ulid";
import { and, asc, desc, eq, ne, sql } from "drizzle-orm";
import { isJsonObject } from "@/lib/json-value";
import type { DecisionGroupOutcome, OutboxDestinationSnapshot } from "@/server/db/json-types";
import type { AppDb } from "@/server/db/client";
import {
  integrationInboxDeliveries,
  integrationOutbox,
  slackDmChooserProjections,
  slackDmChooserChoices,
  taskChannels,
  tasks,
  taskStates,
  externalIdentities,
} from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { Tx } from "@/server/task-state/tx";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { enqueueOutboxOp } from "../outbound/enqueue";
import { markOutboxBearingTx } from "../outbound/errors";
import {
  getCapabilityHandler,
  registerCapabilityHandler,
  scopedKey,
  type DecisionGroupSpec,
  type InboxOccurrence,
  type InboxDelivery,
  type CapabilityAuthorizationContext,
} from "../routing/registry";
import { lockDecisionGroup } from "../routing/decision-lock";
import { processDecisionGroup, selectDecisionGroup } from "../routing/decision-groups";
import { planCreateCandidates } from "../routing/decision";
import { loadEffectiveInboxByDeliveryId } from "../routing/occurrence-preparation";
import { readOriginalSubjectProjection, readSubject } from "../routing/mutations";
import { RoutingRefusal } from "../routing/settlement";
import { destinationAuthorityIdentity, lockDestinationAccess } from "../routing/access-fence";
import { readSlackRoutingBinding } from "./routing-authority";
import { slackRoutingPayloadSchema, deriveSlackTriggerChannel } from "./routing-types";
import {
  buildSlackDmQuoteBody,
  SLACK_DM_QUOTE_WITHDRAWN_ALL,
  SLACK_DM_QUOTE_WITHDRAWN_QUOTED,
} from "./dm-quote";

export function slackDmGroupKey(inbox: InboxOccurrence): string | null {
  if (inbox.actor.isBot && !inbox.actor.machine) return null;
  const data = slackRoutingPayloadSchema.safeParse(inbox.payload);
  if (
    inbox.eventType !== "slack.dm_message" ||
    !data.success ||
    !data.data.channelId ||
    !data.data.ts ||
    inbox.parentSubjectKey ||
    (data.data.threadTs && data.data.threadTs !== data.data.ts)
  )
    return null;
  return scopedKey(
    inbox,
    "dm-group",
    JSON.stringify([data.data.channelId, inbox.actor.providerUserId]),
  );
}
async function mappedSender(db: AppDb | Tx, inbox: InboxOccurrence) {
  const installation = await loadSlackAccountIntegration(db, inbox.connectionKey);
  if (!installation || installation.accountId !== inbox.accountId) return null;
  const [row] = await db
    .select({ userId: externalIdentities.userId })
    .from(externalIdentities)
    .where(
      and(
        eq(externalIdentities.accountId, inbox.accountId),
        eq(externalIdentities.provider, "slack"),
        eq(externalIdentities.externalWorkspaceId, installation.externalWorkspaceId),
        eq(externalIdentities.externalUserId, inbox.actor.providerUserId),
      ),
    );
  return row?.userId ?? null;
}
export async function slackDmCandidates(
  db: AppDb | Tx,
  inbox: InboxOccurrence,
  projectId: string,
  holder?: { taskId: string; channelId: string },
) {
  const userId = await mappedSender(db, inbox);
  if (!userId) return [];
  const context = await readSlackRoutingBinding(
    db,
    inbox.accountId,
    inbox.connectionKey,
    projectId,
  );
  if (!context) return [];
  const activity = sql`greatest(${taskChannels.createdAt}, coalesce((select max(i.settled_at) from integration_inbox_deliveries i where i.task_id = ${tasks.id}), 'epoch'::timestamptz), coalesce((select max(o.sent_at) from integration_outbox o where o.channel_id = ${taskChannels.id}), 'epoch'::timestamptz))`;
  const rows = await db
    .select({ task: tasks, channel: taskChannels })
    .from(taskChannels)
    .innerJoin(tasks, eq(tasks.id, taskChannels.taskId))
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(
      and(
        eq(tasks.projectId, projectId),
        holder ? eq(tasks.id, holder.taskId) : ne(taskStates.phase, "closed"),
        holder ? eq(taskChannels.id, holder.channelId) : undefined,
        eq(taskChannels.provider, "slack"),
        eq(taskChannels.kind, "dm"),
        eq(taskChannels.privacy, "private"),
        eq(taskChannels.status, "active"),
        eq(taskChannels.ownerUserId, userId),
        holder
          ? sql`${taskChannels.coordinates}->>'ownerProviderUserId' = ${inbox.actor.providerUserId}`
          : undefined,
        eq(taskChannels.accessRevision, context.integration.accessRevision),
        eq(taskChannels.bindingRevision, context.binding.bindingRevision),
        sql`${taskChannels.coordinates}->>'installationId' = ${inbox.connectionKey}`,
      ),
    )
    .orderBy(desc(activity), desc(taskChannels.id))
    .limit(holder ? 1 : 105);
  return rows.filter(
    (row, index) => rows.findIndex((other) => other.task.id === row.task.id) === index,
  );
}
export const slackDmDecisionPolicy: DecisionGroupSpec = {
  key: slackDmGroupKey,
  policy: { durationMs: 2 * 60 * 60 * 1000, expiry: "sliding", maxMessages: 10, maxBytes: 40_000 },
  continuationMs: 90_000,
  async candidates(tx, inbox, projectId) {
    return (await slackDmCandidates(tx, inbox, projectId)).map(({ task }) => ({
      taskId: task.id,
      label: task.title,
    }));
  },
  authorizeSelection: authorizeSlackDmSelection,
  notify: notifySlackDmDecision,
  activationGate: gateSlackDmQuote,
};
export async function authorizeSlackDmSelection(
  db: AppDb | Tx,
  { root, inbox, actor, outcome, mode }: Parameters<DecisionGroupSpec["authorizeSelection"]>[1],
) {
  const userId = await mappedSender(db, inbox);
  if (
    !userId ||
    actor.isBot ||
    actor.machine ||
    actor.providerUserId !== inbox.actor.providerUserId ||
    (actor.uncUserId && actor.uncUserId !== userId)
  )
    return { refused: "target_unauthorized" as const };
  if (outcome.kind === "new") {
    if (root.decisionState?.phase === "active") {
      const [channel] = await db
        .select({ id: taskChannels.id })
        .from(taskChannels)
        .where(
          and(
            eq(
              taskChannels.taskId,
              decisionRoutingOutcome(root.decisionState)?.taskId ?? outcome.taskId,
            ),
            eq(taskChannels.ownerUserId, userId),
            eq(taskChannels.privacy, "private"),
            eq(taskChannels.provider, "slack"),
            sql`${taskChannels.coordinates}->>'installationId' = ${inbox.connectionKey}`,
          ),
        );
      return channel ? { ok: true as const } : { refused: "target_stale" as const };
    }
    const candidate = root.candidates.find(
      (item) =>
        item.enabled &&
        item.action === "create" &&
        item.loopId === outcome.loopId &&
        item.revisionId === outcome.revisionId &&
        item.subscriptionId === outcome.subscriptionId,
    );
    return candidate ? { ok: true as const } : { refused: "target_stale" as const };
  }
  const rows = await slackDmCandidates(
    db,
    inbox,
    root.createProjectId ?? "",
    mode === "holder" ? outcome : undefined,
  );
  return rows.some(
    ({ task, channel }) => task.id === outcome.taskId && channel.id === outcome.channelId,
  )
    ? { ok: true as const }
    : { refused: "target_stale" as const };
}
export async function readSlackDmProjection(db: AppDb | Tx, id: string) {
  const [row] = await db
    .select()
    .from(slackDmChooserProjections)
    .where(eq(slackDmChooserProjections.id, id));
  return row ?? null;
}
async function lockProjection(tx: Tx, root: InboxDelivery) {
  const [saved] = await tx
    .select()
    .from(slackDmChooserProjections)
    .where(
      and(
        eq(slackDmChooserProjections.rootDeliveryId, root.id),
        eq(slackDmChooserProjections.generation, root.decisionGeneration),
      ),
    )
    .for("no key update");
  return saved;
}
async function projection(tx: Tx, root: InboxDelivery, inbox: InboxOccurrence) {
  const data = slackRoutingPayloadSchema.parse(inbox.payload);
  const saved = await lockProjection(tx, root);
  if (saved) return saved;
  if (!data.channelId || !root.createProjectId) throw new RoutingRefusal("decision_missing");
  const [created] = await tx
    .insert(slackDmChooserProjections)
    .values({
      rootDeliveryId: root.id,
      accountId: inbox.accountId,
      installationId: inbox.connectionKey,
      projectId: root.createProjectId,
      channelId: data.channelId,
      providerUserId: inbox.actor.providerUserId,
      generation: Math.max(1, root.decisionGeneration),
    })
    .returning();
  if (!created) throw new Error("decision_projection_missing");
  return created;
}
function destination(
  row: typeof slackDmChooserProjections.$inferSelect,
  coordinates = {
    installationId: row.installationId,
    channel: row.channelId,
    ownerProviderUserId: row.providerUserId,
  },
): OutboxDestinationSnapshot {
  return {
    provider: "slack",
    kind: "dm",
    coordinates,
    logicalKey: `slack-dm-decision:${row.id}`,
    connection: { accountId: row.accountId, provider: "slack", connectionKey: row.installationId },
  };
}
async function refreshChoices(
  tx: Tx,
  row: typeof slackDmChooserProjections.$inferSelect,
  root: InboxDelivery,
  inbox: InboxOccurrence,
) {
  const plan = await planCreateCandidates(tx, root, inbox);
  if (plan.decision === "created" && plan.candidate && plan.revision)
    await tx
      .insert(slackDmChooserChoices)
      .values({
        projectionId: row.id,
        choiceKey: "new",
        label: "Start a new conversation",
        position: 0,
        outcome: {
          kind: "new",
          taskId: ulid(),
          loopId: plan.candidate.loopId,
          revisionId: plan.revision.id,
          subscriptionId: plan.candidate.subscriptionId,
        },
      })
      .onConflictDoNothing();
  const candidates = await slackDmCandidates(tx, inbox, row.projectId);
  for (const [index, { task, channel }] of candidates.slice(0, 103).entries())
    await tx
      .insert(slackDmChooserChoices)
      .values({
        projectionId: row.id,
        choiceKey: `${task.id}:${channel.id}`,
        label: task.title,
        position: index + 1,
        outcome: { kind: "existing", taskId: task.id, channelId: channel.id },
      })
      .onConflictDoUpdate({
        target: [slackDmChooserChoices.projectionId, slackDmChooserChoices.choiceKey],
        set: { label: task.title, position: index + 1 },
      });
  await tx
    .update(slackDmChooserProjections)
    .set({ overflowed: candidates.length > 103 })
    .where(eq(slackDmChooserProjections.id, row.id));
}
export async function notifySlackDmDecision(
  tx: Tx,
  input: { root: InboxDelivery; inbox: InboxOccurrence; reason: string },
) {
  markOutboxBearingTx(tx);
  const [root] = await tx
    .select()
    .from(integrationInboxDeliveries)
    .where(eq(integrationInboxDeliveries.id, input.root.id));
  const inbox = await loadEffectiveInboxByDeliveryId(tx, input.root.id);
  if (!root || !inbox) return;
  if (input.reason === "overflow") {
    await guardReplacement(tx, root);
    const row = await projection(tx, root, inbox);
    await enqueueOutboxOp(tx, {
      subject: { deliveryId: root.id, projectId: row.projectId, destination: destination(row) },
      op: "post",
      payload: {
        op: "post",
        text: "I'm holding your earlier messages until you choose. This message exceeds the 10-message / 40,000-byte limit; answer the chooser and resend it.",
      },
      actor: { kind: "system" },
      idempotencyKey: `dm-overflow:${input.inbox.id}`,
    });
    return;
  }
  const state = root.decisionState;
  if (!state) return;
  // A replan can reach its deadline before installing a chooser.
  const row =
    input.reason === "expired" ? await lockProjection(tx, root) : await projection(tx, root, inbox);
  if (!row) return;
  if (state.phase === "awaiting") {
    await refreshChoices(tx, row, root, inbox);
    await guardReplacement(tx, root);
  }
  if (state.phase === "awaiting" || row.createOpId || row.createTs) {
    const initial = !row.createOpId && !row.createTs;
    const op = await enqueueOutboxOp(tx, {
      subject: { deliveryId: root.id, projectId: row.projectId, destination: destination(row) },
      op: initial ? "post" : "update",
      payload: initial
        ? { op: "post", text: "Where does this message belong?" }
        : { op: "update", providerMessageId: `dm:${row.id}`, text: "DM decision updated." },
      actor: { kind: "system" },
      dependsOnOpId: row.lastOpId ?? undefined,
      idempotencyKey: `dm-chooser:${row.id}:${state.renderRevision}:${state.phase}:${input.reason}`,
    });
    await tx
      .update(slackDmChooserProjections)
      .set({ createOpId: initial ? op.id : row.createOpId, lastOpId: op.id })
      .where(eq(slackDmChooserProjections.id, row.id));
  }
  if (state.phase === "awaiting") await guardReplacement(tx, root);
  if (input.reason === "mutation" || input.reason === "deleted") {
    if ((row.quoteCreateOpId || row.quoteCreateTs) && state.outcome) {
      const inboxes = await currentGroupInboxes(tx, root);
      await gateSlackDmQuote(tx, {
        root,
        inboxes,
        outcome: decisionRoutingOutcome(state) ?? state.outcome,
      });
    }
  }
}
export async function currentGroupInboxes(db: AppDb | Tx, root: InboxDelivery) {
  const members = await db
    .select()
    .from(integrationInboxDeliveries)
    .where(
      sql`${integrationInboxDeliveries.id} = ${root.id} OR ${integrationInboxDeliveries.decisionGroupId} = ${root.id}`,
    )
    .orderBy(asc(integrationInboxDeliveries.decisionSequence));
  const inboxes: InboxOccurrence[] = [];
  for (const member of members) {
    const inbox = await loadEffectiveInboxByDeliveryId(db, member.id);
    if (!inbox || member.reason === "deleted_before_decision") continue;
    const subject = inbox.subjectKey ? await readSubject(db as Tx, inbox) : null;
    const projected = subject
      ? await readOriginalSubjectProjection(db as Tx, inbox, member.id, subject)
      : null;
    if (projected?.slot.tombstone) continue;
    inboxes.push(projected?.inbox ?? inbox);
  }
  return inboxes;
}
export async function gateSlackDmQuote(
  tx: Tx,
  {
    root,
    inboxes,
    outcome,
  }: { root: InboxDelivery; inboxes: InboxOccurrence[]; outcome: DecisionGroupOutcome },
) {
  const origin = await loadEffectiveInboxByDeliveryId(tx, root.id);
  if (!origin) throw new RoutingRefusal("decision_missing");
  const row = await projection(tx, root, origin);
  const [createdTask] =
    outcome.kind === "new" ? await tx.select().from(tasks).where(eq(tasks.id, outcome.taskId)) : [];
  const leader = createdTask?.inboxDeliveryId
    ? await loadEffectiveInboxByDeliveryId(tx, createdTask.inboxDeliveryId)
    : inboxes[0];
  const quoted =
    outcome.kind === "new" ? inboxes.filter((inbox) => inbox.id !== leader?.id) : inboxes;
  if (!quoted.length && !row.quoteCreateOpId && !row.quoteCreateTs) return null;
  if (
    row.quoteLastOpId &&
    row.quoteDeadline &&
    row.quoteRevision === root.decisionState?.renderRevision
  )
    return {
      outboxId: row.quoteLastOpId,
      deadline: row.quoteDeadline.toISOString(),
      released: null,
    };
  const channel =
    outcome.kind === "existing"
      ? (await tx.select().from(taskChannels).where(eq(taskChannels.id, outcome.channelId)))[0]
      : null;
  const [createdChannel] = createdTask
    ? await tx
        .select()
        .from(taskChannels)
        .where(
          and(
            eq(taskChannels.taskId, createdTask.id),
            eq(taskChannels.logicalKey, createdTask.integrationOriginChannelKey ?? ""),
          ),
        )
    : [];
  const trigger = leader ? deriveSlackTriggerChannel(leader) : null;
  // A withdrawal still targets the checkpointed quote after every source is deleted.
  const [previousQuote] =
    !row.quoteChannelId && !leader && row.quoteCreateOpId
      ? await tx
          .select()
          .from(integrationOutbox)
          .where(
            and(
              eq(integrationOutbox.id, row.quoteCreateOpId),
              eq(integrationOutbox.deliveryId, root.id),
              eq(integrationOutbox.accountId, row.accountId),
              eq(integrationOutbox.projectId, row.projectId),
            ),
          )
      : [];
  const previousCoordinates = row.quoteChannelId
    ? {
        installationId: row.installationId,
        channel: row.quoteChannelId,
        ownerProviderUserId: row.providerUserId,
        ...(row.quoteThreadTs ? { thread_ts: row.quoteThreadTs } : {}),
      }
    : previousQuote?.destination.coordinates;
  const coordinates =
    previousCoordinates ??
    (outcome.kind === "existing"
      ? channel?.coordinates
      : (createdChannel?.coordinates ?? trigger?.destination ?? previousCoordinates));
  if (!coordinates || !isJsonObject(coordinates)) throw new RoutingRefusal("target_channel_closed");
  const initial = !row.quoteCreateOpId && !row.quoteCreateTs;
  const text =
    buildSlackDmQuoteBody({
      mode: outcome.kind === "new" ? "new" : "continue",
      messages: quoted.map((inbox) => ({ text: inbox.envelope.text ?? "", textTruncated: false })),
    }) ?? (inboxes.length ? SLACK_DM_QUOTE_WITHDRAWN_QUOTED : SLACK_DM_QUOTE_WITHDRAWN_ALL);
  const op = await enqueueOutboxOp(tx, {
    subject: {
      deliveryId: root.id,
      projectId: row.projectId,
      destination: { ...destination(row), coordinates },
    },
    op: initial ? "post" : "update",
    payload: initial
      ? { op: "post", text }
      : { op: "update", providerMessageId: `dm-quote:${row.id}`, text },
    actor: { kind: "system" },
    dependsOnOpId: row.quoteLastOpId ?? undefined,
    idempotencyKey: `dm-quote:${row.id}:${root.decisionState?.renderRevision ?? 1}`,
  });
  const deadline =
    root.decisionState?.phase === "active"
      ? new Date((await dueWorkTime(tx)).getTime() + 60_000)
      : (row.quoteDeadline ?? new Date((await dueWorkTime(tx)).getTime() + 60_000));
  await tx
    .update(slackDmChooserProjections)
    .set({
      quoteCreateOpId: initial ? op.id : row.quoteCreateOpId,
      quoteLastOpId: op.id,
      quoteRevision: root.decisionState?.renderRevision ?? 1,
      quoteDeadline: deadline,
    })
    .where(eq(slackDmChooserProjections.id, row.id));
  return { outboxId: op.id, deadline: deadline.toISOString(), released: null };
}
async function readChoice(tx: Tx, context: CapabilityAuthorizationContext) {
  const [choice] = await tx
    .select()
    .from(slackDmChooserChoices)
    .where(eq(slackDmChooserChoices.id, context.target.targetId));
  const row = choice ? await readSlackDmProjection(tx, choice.projectionId) : null;
  const root = row
    ? (
        await tx
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, row.rootDeliveryId))
      )[0]
    : null;
  const inbox = row ? await loadEffectiveInboxByDeliveryId(tx, row.rootDeliveryId) : null;
  if (!choice || !row || !root || !inbox) throw new RoutingRefusal("target_missing");
  return { choice, row, root, inbox };
}
export function registerSlackDmChooserCapabilities() {
  if (getCapabilityHandler("dm.choose")) return;
  registerCapabilityHandler("dm.choose", {
    actorScoped: true,
    async prepare(tx, context) {
      const { root, inbox, choice } = await readChoice(tx, context);
      const projectId = root.createProjectId ?? "";
      return {
        fences: [
          {
            identity: destinationAuthorityIdentity({ inbox, projectId, stage: "dm_choose" }),
            async acquire(ownerTx) {
              const access = await lockDestinationAccess(ownerTx, {
                inbox,
                projectId,
                stage: "dm_choose",
              });
              if ("refused" in access) throw new RoutingRefusal(access.refused);
            },
          },
        ],
        async prelock(ownerTx) {
          if (!root.decisionKey) throw new RoutingRefusal("decision_missing");
          await lockDecisionGroup(ownerTx, root.decisionKey);
          const sender = await resolveSlackSender(ownerTx, inbox, { lock: true });
          if (
            typeof sender !== "string" ||
            sender !== context.actor.uncUserId ||
            !(await isEligibleUncUser(ownerTx, {
              accountId: inbox.accountId,
              projectId,
              userId: sender,
            }))
          )
            throw new RoutingRefusal("context_only");
          if (choice.outcome.kind === "existing")
            await ownerTx
              .select()
              .from(tasks)
              .where(eq(tasks.id, choice.outcome.taskId))
              .for(TASK_ROW_LOCK);
        },
      };
    },
    async authorize(tx, context) {
      const { root, row, inbox, choice } = await readChoice(tx, context);
      const payload = context.occurrence.payload;
      if (
        row.accountId !== context.occurrence.accountId ||
        row.installationId !== context.occurrence.connectionKey ||
        row.providerUserId !== context.actor.providerUserId ||
        row.generation !== context.target.generation ||
        !isJsonObject(payload) ||
        payload.channelId !== row.channelId
      )
        return { refused: "target_unauthorized" };
      if (
        root.decisionState?.outcome &&
        sameLoopHistory(
          jsonValueSchema.parse(root.decisionState.outcome),
          jsonValueSchema.parse(choice.outcome),
          "outcome",
        )
      )
        return { ok: true };
      if (
        root.decisionState?.phase !== "awaiting" ||
        !root.decisionExpiresAt ||
        (root.decisionState.replacementCutoff
          ? !(await replacementOpen(tx, root, true))
          : root.decisionExpiresAt <= (await dueWorkTime(tx)))
      )
        return { refused: "target_stale" };
      const permission = await slackDmDecisionPolicy.authorizeSelection(tx, {
        root,
        inbox,
        actor: context.actor,
        outcome: choice.outcome,
      });
      if (!(await replacementOpen(tx, root, true))) return { refused: "target_stale" };
      return permission;
    },
    async execute(tx, context) {
      const { root, inbox, choice } = await readChoice(tx, context);
      await selectDecisionGroup(
        tx,
        root,
        context.target.generation,
        choice.outcome,
        context.actor,
        inbox,
      );
      context.afterCommit((db) => processDecisionGroup(db, root.id));
      return { ui: "feedback", text: "Choice recorded. Picking up your messages…" };
    },
  });
}
