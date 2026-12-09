import { readCoreFixtureChannels } from "@/server/e2e/core-channel-fixture";
/**
 * E2E-only read of one Slack task's Result cards: local card rows plus the
 * env-gated fake's record of the Work Object messages those cards posted.
 * Everything returned is allowlisted. No tokens, signed action values, blocks
 * or raw Slack bodies leave this module.
 */
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { JsonValue } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import {
  documentProposals,
  projectIntegrations,
  resultAttempts,
  resultItems,
  slackReviewCapabilities,
  slackResultCardProjections,
  slackResultCardRenders,
  integrationOutbox,
  taskChannels,
  taskResults,
  taskStates,
  tasks,
} from "@/server/db/schema";
import {
  inspectEnvGatedSlackFake,
  inspectEnvGatedSlackThread,
  inspectEnvGatedSlackWorkObjects,
} from "./client";

type JsonRecord = Record<string, JsonValue>;

function record(value: JsonValue | undefined): JsonRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
}

function text(value: JsonValue | undefined): string | null {
  return typeof value === "string" ? value : null;
}

function allowlistedActions(value: JsonValue | undefined) {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => {
    const action = record(entry);
    return {
      text: text(action?.text),
      actionId: text(action?.action_id),
      style: text(action?.style),
    };
  });
}

/** The first entity of a recorded message, reduced to the fields a card sets. */
function allowlistedEntity(entities: JsonValue) {
  const entity = Array.isArray(entities) ? record(entities[0]) : null;
  if (!entity) return null;
  const externalRef = record(entity.external_ref);
  const payload = record(entity.entity_payload);
  const attributes = record(payload?.attributes);
  const fields = record(payload?.fields);
  const status = record(fields?.status);
  const actions = record(payload?.actions);
  return {
    entityType: text(entity.entity_type),
    url: text(entity.url),
    externalRefId: text(externalRef?.id),
    externalRefType: text(externalRef?.type),
    title: text(record(attributes?.title)?.text),
    description: text(record(fields?.description)?.value),
    displayId: text(attributes?.display_id),
    displayType: text(attributes?.display_type),
    status: text(status?.value),
    statusColor: text(status?.tag_color),
    primaryActions: allowlistedActions(actions?.primary_actions),
    overflowActions: allowlistedActions(actions?.overflow_actions),
  };
}

/** One thread's messages as Slack shows them: text, edit count and allowlisted Work Object. */
export function inspectSlackThreadE2eMessages(
  integrationId: string,
  thread: { channel: string; ts: string },
) {
  return inspectEnvGatedSlackThread(integrationId, thread).map((post) => ({
    ts: post.ts,
    text: post.text,
    updates: post.updates,
    entity: post.entities === null ? null : allowlistedEntity(post.entities),
  }));
}

function allowlistedActionIds(value: JsonValue | undefined): (string | null)[] {
  return allowlistedActions(value).map((entry) => entry.actionId);
}

/**
 * The details-panel answers of this task's cards: an entity answer names its
 * card through `external_ref`; an error answer names nothing, so it belongs to
 * the task when its trigger id starts with `<taskId>:`, the form the spec sends.
 * The preview URL is reduced to its path, as the mint seam returns it.
 */
function allowlistedPresentedDetails(
  details: ReturnType<typeof inspectEnvGatedSlackWorkObjects>["presentedDetails"],
  input: { taskId: string; cardIds: ReadonlySet<string> },
) {
  return details.flatMap((entry) => {
    const metadata = entry.metadata === null ? null : record(entry.metadata);
    const externalRefId = text(record(metadata?.external_ref)?.id);
    const ownCard = externalRefId !== null && input.cardIds.has(externalRefId);
    if (!ownCard && !entry.triggerId.startsWith(`${input.taskId}:`)) return [];
    const preview = record(record(record(metadata?.entity_payload)?.attributes)?.full_size_preview);
    const previewUrl = text(preview?.preview_url);
    const error = entry.error === null ? null : record(entry.error);
    return [
      {
        triggerId: entry.triggerId,
        externalRefId,
        previewPath: previewUrl === null ? null : new URL(previewUrl).pathname,
        errorStatus: text(error?.status),
        errorTitle: text(error?.custom_title),
        errorActionIds: allowlistedActionIds(error?.actions),
      },
    ];
  });
}

/** Administrator-authorized callers receive only local state and allowlisted fake records. */
/** Safe scalar ledger for channels already admitted by the calling fixture's authorization. */
export function readSlackResultCardCompletionEvidence(
  db: AppDb,
  input: { projectId: string; taskId: string; channelIds: readonly string[] },
) {
  return db
    .select({
      projectId: tasks.projectId,
      taskId: slackResultCardProjections.taskId,
      attemptId: slackResultCardProjections.attemptId,
      projectionId: slackResultCardProjections.id,
      channelId: slackResultCardProjections.channelId,
      generation: slackResultCardProjections.generation,
      queuedGeneration: slackResultCardProjections.queuedGeneration,
      desiredDeleted: slackResultCardProjections.desiredDeleted,
      createOpId: slackResultCardProjections.createOpId,
      lastOpId: slackResultCardProjections.lastOpId,
      messageTs: slackResultCardProjections.messageTs,
      channel: sql<string | null>`${taskChannels.coordinates}->>'channel'`,
      thread: sql<string | null>`${taskChannels.coordinates}->>'thread_ts'`,
      sentRevision:
        sql<number>`coalesce((select max(r.generation) from ${slackResultCardRenders} r join ${integrationOutbox} o on o.id=r.op_id where r.projection_id=${slackResultCardProjections.id} and o.status='sent'),0)`.mapWith(
          Number,
        ),
      renderOpId: slackResultCardRenders.opId,
      renderProjectionId: slackResultCardRenders.projectionId,
      renderGeneration: slackResultCardRenders.generation,
      outboxId: integrationOutbox.id,
      outboxProjectId: integrationOutbox.projectId,
      outboxTaskId: integrationOutbox.taskId,
      outboxChannelId: integrationOutbox.channelId,
      op: integrationOutbox.op,
      status: integrationOutbox.status,
      providerMessageId: integrationOutbox.providerMessageId,
      claimPresent: sql<boolean>`${integrationOutbox.claimToken} is not null`,
      claimExpiresAt: integrationOutbox.claimExpiresAt,
      dueAt: integrationOutbox.dueAt,
      retryAfter: integrationOutbox.retryAfter,
      attempts: integrationOutbox.attempts,
      reconcileClaimPresent: sql<boolean>`${integrationOutbox.reconcileClaimToken} is not null`,
      reconcileClaimExpiresAt: integrationOutbox.reconcileClaimExpiresAt,
      reconcileDueAt: integrationOutbox.reconcileDueAt,
      reconcileRetryAfter: integrationOutbox.reconcileRetryAfter,
      reconcileAttempts: integrationOutbox.reconcileAttempts,
      dependsOnOpId: integrationOutbox.dependsOnOpId,
      lifecycleSeq: integrationOutbox.lifecycleSeq,
      failureCode: integrationOutbox.lastErrorCode,
      reconcileFailureCode: integrationOutbox.reconcileLastErrorCode,
      sentAt: integrationOutbox.sentAt,
    })
    .from(slackResultCardProjections)
    .innerJoin(tasks, eq(tasks.id, slackResultCardProjections.taskId))
    .innerJoin(taskChannels, eq(taskChannels.id, slackResultCardProjections.channelId))
    .leftJoin(
      slackResultCardRenders,
      and(
        eq(slackResultCardRenders.projectionId, slackResultCardProjections.id),
        eq(slackResultCardRenders.generation, slackResultCardProjections.generation),
      ),
    )
    .leftJoin(integrationOutbox, eq(integrationOutbox.id, slackResultCardRenders.opId))
    .where(
      and(
        eq(tasks.projectId, input.projectId),
        eq(slackResultCardProjections.taskId, input.taskId),
        inArray(slackResultCardProjections.channelId, [...input.channelIds]),
      ),
    );
}

export async function inspectSlackResultCardE2eState(
  db: AppDb,
  input: Readonly<{
    accountId: string;
    userId: string;
    projectId: string;
    taskId: string;
    integrationId: string;
  }>,
) {
  const [task, integration] = await Promise.all([
    db
      .select({
        id: tasks.id,
        number: tasks.number,
        projectId: tasks.projectId,
        phase: taskStates.phase,
        outcome: taskStates.outcome,
      })
      .from(tasks)
      .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
      .where(eq(tasks.id, input.taskId))
      .limit(1)
      .then((rows) => rows[0]),
    db
      .select({
        id: projectIntegrations.id,
        accountIntegrationId: projectIntegrations.accountIntegrationId,
      })
      .from(projectIntegrations)
      .where(
        and(
          eq(projectIntegrations.id, input.integrationId),
          eq(projectIntegrations.projectId, input.projectId),
          eq(projectIntegrations.accountId, input.accountId),
        ),
      )
      .limit(1)
      .then((rows) => rows[0]),
  ]);
  if (task?.projectId !== input.projectId || !integration) {
    return null;
  }

  const owned = await readCoreFixtureChannels(db, input);
  if (!owned) return null;

  const [attempts, items, cardRows] = await Promise.all([
    db
      .select({
        id: resultAttempts.id,
        resultId: resultAttempts.resultId,
        resultNumber: taskResults.number,
        attemptNumber: resultAttempts.attemptNumber,
        state: resultAttempts.state,
        resultState: taskResults.state,
      })
      .from(resultAttempts)
      .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
      .where(
        and(eq(resultAttempts.projectId, input.projectId), eq(resultAttempts.taskId, input.taskId)),
      )
      .orderBy(asc(taskResults.number), asc(resultAttempts.attemptNumber)),
    db
      .select({
        attemptId: resultItems.attemptId,
        position: resultItems.position,
        role: resultItems.role,
        registeredType: resultItems.registeredType,
        documentId: resultItems.documentId,
        documentRevisionId: resultItems.documentRevisionId,
        proposalState: documentProposals.state,
      })
      .from(resultItems)
      .innerJoin(resultAttempts, eq(resultAttempts.id, resultItems.attemptId))
      .leftJoin(documentProposals, eq(documentProposals.id, resultItems.documentProposalId))
      .where(
        and(eq(resultItems.projectId, input.projectId), eq(resultAttempts.taskId, input.taskId)),
      )
      .orderBy(asc(resultItems.position)),
    db
      .select({
        id: slackResultCardProjections.id,
        attemptId: slackResultCardProjections.attemptId,
        frozenTaskRefId: slackResultCardProjections.channelId,
        coordinates: taskChannels.coordinates,
        desiredDeleted: slackResultCardProjections.desiredDeleted,
        messageTs: slackResultCardProjections.messageTs,
        desiredRevision: slackResultCardProjections.generation,
        sentRevision:
          sql<number>`coalesce((select max(r.generation) from ${slackResultCardRenders} r join ${integrationOutbox} o on o.id = r.op_id where r.projection_id = ${slackResultCardProjections.id} and o.status = 'sent'), 0)`.mapWith(
            Number,
          ),
        op: integrationOutbox.op,
        status: integrationOutbox.status,
        failureCode: integrationOutbox.lastErrorCode,
      })
      .from(slackResultCardProjections)
      .innerJoin(taskChannels, eq(taskChannels.id, slackResultCardProjections.channelId))
      .leftJoin(integrationOutbox, eq(integrationOutbox.id, slackResultCardProjections.lastOpId))
      .where(
        and(
          eq(slackResultCardProjections.taskId, input.taskId),
          inArray(
            slackResultCardProjections.channelId,
            owned.channels.map((channel) => channel.id),
          ),
        ),
      )
      .orderBy(asc(slackResultCardProjections.createdAt), asc(slackResultCardProjections.id)),
  ]);

  const cardIds = new Set(cardRows.map((card) => card.id));
  const recorded = inspectEnvGatedSlackWorkObjects(integration.accountIntegrationId);
  const messages = recorded.cards
    .map((message) => ({
      channel: message.channel,
      ts: message.ts,
      threadTs: message.threadTs,
      op: message.deleted ? "delete" : message.updates > 0 ? "update" : "post",
      updates: message.updates,
      entity: allowlistedEntity(message.entities),
    }))
    .filter((message) => {
      const id = message.entity?.externalRefId;
      return id !== null && id !== undefined && cardIds.has(id);
    });
  const fake = inspectEnvGatedSlackFake(integration.accountIntegrationId);
  // The details panel answers with the installation's own client, so its
  // record lives in the account integration's fake state.
  const accountIntegrationIds = integration.accountIntegrationId
    ? [integration.accountIntegrationId]
    : [];
  const presentedDetails = accountIntegrationIds.flatMap((id) =>
    allowlistedPresentedDetails(inspectEnvGatedSlackWorkObjects(id).presentedDetails, {
      taskId: input.taskId,
      cardIds,
    }),
  );

  return {
    task: { id: task.id, number: task.number, phase: task.phase, outcome: task.outcome },
    attempts,
    items,
    cards: cardRows.map((card) => ({
      id: card.id,
      attemptId: card.attemptId,
      frozenTaskRefId: card.frozenTaskRefId,
      state:
        card.status === "failed"
          ? "failed"
          : card.desiredDeleted && card.status === "sent"
            ? "deleted"
            : card.messageTs
              ? "posted"
              : "pending",
      messageTs: card.messageTs,
      desiredRevision: card.desiredRevision,
      sentRevision: card.sentRevision,
      pendingOp:
        card.status && ["pending", "sending", "unconfirmed"].includes(card.status)
          ? card.op === "result_card"
            ? "post"
            : card.op
          : null,
      failureCode: card.failureCode,
      channel: text(card.coordinates.channel),
      thread: text(card.coordinates.thread_ts),
    })),
    messages,
    deliveryEvidence: await readSlackResultCardCompletionEvidence(db, {
      projectId: input.projectId,
      taskId: input.taskId,
      channelIds: owned.channels.map((channel) => channel.id),
    }),
    presentedDetails,
    fakeSlack: {
      postedMessages: fake.total.chatPostMessage,
      updates: fake.total.chatUpdate,
      deletes: fake.total.chatDelete,
      viewsOpened: fake.total.viewsOpen,
      canvasCreates: fake.total.canvasesCreate,
      noReactions: fake.total.reactionsAdd === 0 && fake.total.reactionsRemove === 0,
      noCanvasCalls:
        fake.total.canvasesCreate === 0 &&
        fake.total.canvasesEdit === 0 &&
        fake.total.canvasesAccessSet === 0,
    },
  };
}

/** Fixture storage stays behind the Slack adapter; callers own the admin/E2E gates. */
export async function findSlackResultCardForE2e(
  db: AppDb,
  input: {
    projectId: string;
    taskId: string;
    installationId: string;
  },
) {
  const [card] = await db
    .select({ id: slackResultCardProjections.id })
    .from(slackResultCardProjections)
    .innerJoin(resultAttempts, eq(resultAttempts.id, slackResultCardProjections.attemptId))
    .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
    .innerJoin(taskChannels, eq(taskChannels.id, slackResultCardProjections.channelId))
    .where(
      and(
        eq(resultAttempts.projectId, input.projectId),
        eq(resultAttempts.taskId, input.taskId),
        sql`${taskChannels.coordinates}->>'installationId' = ${input.installationId}`,
      ),
    )
    .orderBy(desc(taskResults.number), desc(resultAttempts.attemptNumber))
    .limit(1);
  return card ?? null;
}

export async function expireSlackReviewCapabilitiesForE2e(
  db: AppDb,
  input: {
    projectId: string;
    taskId: string;
  },
): Promise<number> {
  const expired = await db
    .update(slackReviewCapabilities)
    .set({ expiresAt: sql`${slackReviewCapabilities.createdAt}` })
    .where(
      and(
        eq(slackReviewCapabilities.projectId, input.projectId),
        eq(slackReviewCapabilities.taskId, input.taskId),
      ),
    )
    .returning({ id: slackReviewCapabilities.id });
  return expired.length;
}
