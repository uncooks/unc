import { getUrlPolicy } from "@/server/routing/url-policy";
import { externalUrlFor } from "@/lib/tenant-host";
import {
  isResultProjectionDisclosureLive,
  resultDisclosureControl,
  revokeResultDisclosureForAttempt,
} from "./result-card-disclosure";
import { armSlackHandoffResultNotice } from "./handoff-cards";
import { loadSlackAccountIntegration } from "./provider-storage";
import { and, asc, desc, eq, isNotNull, ne, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  resultItems,
  integrationDisclosureGrants,
  resultReviews,
  integrationOutbox,
  resultAttempts,
  slackResultCardProjections,
  slackResultCardRenders,
  slackHandoffCards,
  taskChannels,
  taskHandoffs,
  tasks,
} from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { dbNow } from "@/server/db/sql-clock";
import type { SlackWriteWarningCode } from "@/lib/slack-write-warnings";
import type { Tx } from "@/server/task-state/tx";
import { resultDeliveryChannels } from "../outbound/channels";
import { readResultAudienceContext, resultConsentRequired } from "../outbound/result-audience";
import { enqueueOutboxOp, type EnqueueOutboxInput } from "../outbound/enqueue";
import { markOutboxBearingTx, OutboxError } from "../outbound/errors";
import { enqueueDisclosureOutbox, type DisclosureGrant } from "../outbound/disclosure-grants";
import { buildTaskTarget } from "@/server/routing/task-url";
import { requiresGoalChildMemberApproval } from "@/server/engine/child-routing";
import { loadResultAcceptor } from "@/server/engine/results/acceptor";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { slackPersonFor } from "./attribution";
import { resultPublicOrigin } from "./result-destinations";
import {
  loadCardDocuments,
  loadResultCardStatus,
  resultCardMemberDecisions,
} from "./result-card-view";
import { renderSlackResultCard } from "./result-card-render";
import { resultCardActions } from "./result-card-action-registry";
import type { ResultCardView } from "./result-card-types";

type Projection = typeof slackResultCardProjections.$inferSelect;

/** A root caller owns a new transaction; a lifecycle caller retains its exact transaction. */
export function withResultCardTransaction<T>(
  db: AppDb | Tx,
  run: (tx: Tx) => Promise<T>,
): Promise<T> {
  return "rollback" in db ? run(db) : db.transaction(run);
}

export async function loadResultCardProjectionView(
  db: AppDb | Tx,
  projection: Projection,
): Promise<ResultCardView | null> {
  const [attempt] = await db
    .select()
    .from(resultAttempts)
    .where(
      and(
        eq(resultAttempts.id, projection.attemptId),
        eq(resultAttempts.taskId, projection.taskId),
      ),
    );
  const [task] = await db
    .select({
      id: tasks.id,
      number: tasks.number,
      parentTaskId: tasks.parentTaskId,
      goalTaskId: tasks.goalTaskId,
      userManaged: tasks.userManaged,
    })
    .from(tasks)
    .where(eq(tasks.id, projection.taskId));
  const [channel] = await db
    .select()
    .from(taskChannels)
    .where(eq(taskChannels.id, projection.channelId));
  if (!attempt || !task || !channel || projection.desiredDeleted) return null;
  if (!(await isResultProjectionDisclosureLive(db, projection))) return null;
  const [grant] =
    projection.purpose === "disclosure" && projection.disclosureGrantId
      ? await db
          .select()
          .from(integrationDisclosureGrants)
          .where(
            and(
              eq(integrationDisclosureGrants.id, projection.disclosureGrantId),
              eq(integrationDisclosureGrants.taskId, projection.taskId),
            ),
          )
      : [];
  const frozen = grant?.consentSnapshot;
  const [currentTask] =
    projection.purpose === "automatic"
      ? await db.select({ title: tasks.title }).from(tasks).where(eq(tasks.id, projection.taskId))
      : [];
  const documents =
    projection.purpose === "disclosure"
      ? {
          hasDocumentProposals: frozen?.hasDocumentProposals ?? false,
          documents:
            frozen?.documents.map((document) => ({ ...document, publishStatus: null })) ?? [],
        }
      : await loadCardDocuments(db, attempt.id);
  const status = await loadResultCardStatus(db, {
    taskId: task.id,
    attemptId: attempt.id,
    attemptState: attempt.state,
    validationStanding: attempt.validationStanding,
    validationRequired: attempt.validationRequired,
  });
  if (!status) return null;
  const target = await buildTaskTarget(db, task.id);
  const origin = resultPublicOrigin();
  if (!target || !origin) return null;
  const installationId = channel.coordinates.installationId;
  const acceptor = status === "accepted" ? await loadResultAcceptor(db, attempt.id) : null;
  const installation =
    acceptor && typeof installationId === "string"
      ? await loadSlackAccountIntegration(db, installationId)
      : null;
  const disclosure =
    projection.purpose === "automatic" ? await resultDisclosureControl(db, projection.id) : null;
  const canMemberApprove = requiresGoalChildMemberApproval(task);
  const memberDecisions = await resultCardMemberDecisions(db, {
    taskId: task.id,
    attemptId: attempt.id,
    status,
    canMemberApprove,
    hasDocumentProposals: documents.hasDocumentProposals,
  });
  return {
    ...(disclosure ? { disclosure } : {}),
    cardId: projection.id,
    attemptId: attempt.id,
    attemptNumber: attempt.attemptNumber,
    taskRef: `#${String(task.number)}`,
    taskTitle:
      projection.purpose === "disclosure"
        ? (frozen?.taskTitle ?? "Shared Result")
        : (currentTask?.title ?? "Result"),
    taskUrl: `${externalUrlFor(target, getUrlPolicy(), origin)}?result=1`,
    status,
    canMemberApprove,
    ...memberDecisions,
    ...documents,
    refId: channel.id,
    summary:
      projection.purpose === "disclosure"
        ? (frozen?.resultSummary ?? "Result details unavailable.")
        : attempt.summary,
    acceptedBy:
      acceptor && installation
        ? await slackPersonFor(db, {
            accountId: installation.accountId,
            externalWorkspaceId: installation.externalWorkspaceId,
            userId: acceptor,
          })
        : null,
  };
}

/** Caller holds task, channel, then projection. A create waits for evidence before any update. */
async function queueDesiredGeneration(tx: Tx, projection: Projection): Promise<void> {
  if (projection.queuedGeneration >= projection.generation) return;
  if (projection.createOpId && !projection.messageTs) return;
  if (!projection.createOpId && projection.desiredDeleted) return;
  const content = projection.desiredRender;
  const messageTs = projection.messageTs;
  if (projection.desiredDeleted && !messageTs) return;
  if (!projection.desiredDeleted && !content) return;
  const payload =
    projection.desiredDeleted && messageTs
      ? { op: "delete" as const, providerMessageId: messageTs }
      : messageTs && content
        ? {
            op: "update" as const,
            providerMessageId: messageTs,
            // The card's own text is empty; a write without its render falls back to the title.
            text: content.entity.entity_payload.attributes.title.text,
            attemptId: projection.attemptId,
          }
        : content
          ? {
              op: "result_card" as const,
              phase: "review" as const,
              attemptId: projection.attemptId,
              // A bootstrap root takes this raw title as its text; the card posts its render.
              text: content.entity.entity_payload.attributes.title.text,
            }
          : null;
  if (!payload) return;
  const input: EnqueueOutboxInput = {
    subject: { taskId: projection.taskId, channelId: projection.channelId },
    op: payload.op,
    payload: { ...payload, automaticResult: true },
    actor: { kind: "system" },
    idempotencyKey: `slack-result-card:${projection.id}:${String(projection.generation)}`,
    ...(projection.lastOpId ? { dependsOnOpId: projection.lastOpId } : {}),
  };
  let op;
  if (projection.purpose === "disclosure") {
    if (!projection.disclosureGrantId || projection.disclosureGeneration === null)
      throw new OutboxError("invalid_payload");
    // Proven cleanup belongs to the core grant, including late provider outcomes.
    if (payload.op === "delete") return;
    op = await enqueueDisclosureOutbox(
      tx,
      {
        ...input,
        disclosure: {
          grantId: projection.disclosureGrantId,
          generation: projection.disclosureGeneration,
        },
      },
      { skipRevoked: true },
    );
    if (!op) return;
  } else op = await enqueueOutboxOp(tx, input);
  await tx.insert(slackResultCardRenders).values({
    opId: op.id,
    projectionId: projection.id,
    generation: projection.generation,
    content: projection.desiredDeleted ? null : projection.desiredRender,
  });
  await tx
    .update(slackResultCardProjections)
    .set({
      createOpId: projection.createOpId ?? op.id,
      lastOpId: op.id,
      queuedGeneration: projection.generation,
      updatedAt: dbNow(),
    })
    .where(eq(slackResultCardProjections.id, projection.id));
}

/** Retained terminal cards and rich projections share the provider's lifecycle demand. */
export async function armSlackResultNotice(
  db: AppDb | Tx,
  input: { attemptId: string; deleted?: boolean },
): Promise<void> {
  // One probe: a task with no Slack channel, card projection or retained
  // handoff card has nothing to refresh, and only a revocation needs the
  // projection pass without one.
  const [probe] = await db
    .select({
      state: resultAttempts.state,
      channels: sql<boolean>`exists (${db
        .select({ id: taskChannels.id })
        .from(taskChannels)
        .where(
          and(
            eq(taskChannels.taskId, resultAttempts.taskId),
            eq(taskChannels.provider, "slack"),
            ne(taskChannels.status, "closed"),
          ),
        )})`,
      projections: sql<boolean>`exists (${db
        .select({ id: slackResultCardProjections.id })
        .from(slackResultCardProjections)
        .where(eq(slackResultCardProjections.attemptId, resultAttempts.id))})`,
      handoffCards: sql<boolean>`exists (${db
        .select({ id: slackHandoffCards.id })
        .from(slackHandoffCards)
        .innerJoin(taskHandoffs, eq(taskHandoffs.id, slackHandoffCards.handoffId))
        .where(
          and(
            eq(taskHandoffs.targetTaskIdentity, resultAttempts.taskId),
            eq(slackHandoffCards.purpose, "terminal"),
          ),
        )})`,
    })
    .from(resultAttempts)
    .where(eq(resultAttempts.id, input.attemptId))
    .limit(1);
  if (!probe) return;
  if (probe.handoffCards) await armSlackHandoffResultNotice(db, input);
  if (
    probe.channels ||
    probe.projections ||
    input.deleted === true ||
    probe.state === "invalidated"
  )
    await bumpResultCardProjections(db, input.attemptId, input.deleted);
}

/** Refresh all automatic destinations and every already-disclosed projection in the owner's transaction. */
export async function bumpResultCardProjections(
  db: AppDb | Tx,
  attemptId: string,
  deleted = false,
): Promise<void> {
  await withResultCardTransaction(db, async (tx) => {
    const [attempt] = await tx
      .select()
      .from(resultAttempts)
      .where(eq(resultAttempts.id, attemptId));
    if (!attempt) return;
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, attempt.taskId))
      .for(TASK_ROW_LOCK);
    if (deleted || attempt.state === "invalidated") {
      await revokeResultDisclosureForAttempt(tx, attempt.taskId, attemptId);
    }
    const channels = await tx
      .select()
      .from(taskChannels)
      .where(
        and(
          eq(taskChannels.taskId, attempt.taskId),
          eq(taskChannels.provider, "slack"),
          ne(taskChannels.status, "closed"),
        ),
      )
      .orderBy(asc(taskChannels.id))
      .for("update");
    if (!deleted && attempt.state !== "invalidated") {
      for (const channel of await resultDeliveryChannels(tx, attempt.taskId, channels)) {
        await tx
          .insert(slackResultCardProjections)
          .values({ taskId: attempt.taskId, attemptId, channelId: channel.id })
          .onConflictDoNothing();
      }
    }
    const allowedChannelIds = new Set(channels.map((channel) => channel.id));
    const resultChannelIds = new Set(
      (await resultDeliveryChannels(tx, attempt.taskId, channels)).map((channel) => channel.id),
    );
    const projections = await tx
      .select()
      .from(slackResultCardProjections)
      .where(eq(slackResultCardProjections.attemptId, attemptId))
      .orderBy(asc(slackResultCardProjections.id))
      .for("update");
    for (const projection of projections) {
      if (!allowedChannelIds.has(projection.channelId) || projection.desiredDeleted) continue;
      if (projection.purpose === "automatic" && !resultChannelIds.has(projection.channelId))
        continue;
      const generation =
        projection.desiredRender || projection.queuedGeneration
          ? projection.generation + 1
          : projection.generation;
      const view = deleted ? null : await loadResultCardProjectionView(tx, projection);
      if (!view && !deleted && attempt.state !== "invalidated") continue;
      const now = await dueWorkTime(tx);
      const desiredRender = view
        ? renderSlackResultCard(view, {
            actions: resultCardActions({
              view,
              taskId: attempt.taskId,
              generation,
              expiresAt: new Date(now.getTime() + 7 * 86_400_000),
            }),
          })
        : null;
      const next = { ...projection, generation, desiredDeleted: deleted || !view, desiredRender };
      markOutboxBearingTx(tx);
      await tx
        .update(slackResultCardProjections)
        .set({
          generation,
          desiredRender,
          desiredDeleted: next.desiredDeleted,
          refreshRequested: false,
          updatedAt: dbNow(),
        })
        .where(eq(slackResultCardProjections.id, projection.id));
      if (next.desiredDeleted && next.createOpId && !next.messageTs) {
        // Pending proves no provider write began. Sending/ambiguous creates retain reconciliation.
        await tx
          .update(integrationOutbox)
          .set({
            status: "superseded",
            dueAt: null,
            claimToken: null,
            claimExpiresAt: null,
            updatedAt: dbNow(),
          })
          .where(
            and(eq(integrationOutbox.id, next.createOpId), eq(integrationOutbox.status, "pending")),
          );
      }
      await queueDesiredGeneration(tx, next);
    }
  });
}

/** Provider evidence addresses the original create, including after a lost response or a crash. */
export async function confirmResultCardProjection(
  db: AppDb,
  opId: string,
  messageTs: string,
): Promise<void> {
  const [render] = await db
    .select()
    .from(slackResultCardRenders)
    .where(eq(slackResultCardRenders.opId, opId));
  if (!render) return;
  const [snapshot] = await db
    .select()
    .from(slackResultCardProjections)
    .where(eq(slackResultCardProjections.id, render.projectionId));
  if (!snapshot) return;
  await db.transaction(async (tx) => {
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, snapshot.taskId))
      .for(TASK_ROW_LOCK);
    const [channel] = await tx
      .select()
      .from(taskChannels)
      .where(eq(taskChannels.id, snapshot.channelId))
      .for("update");
    const [projection] = await tx
      .select()
      .from(slackResultCardProjections)
      .where(eq(slackResultCardProjections.id, snapshot.id))
      .for("update");
    if (
      !projection ||
      projection.createOpId !== opId ||
      (projection.messageTs && projection.messageTs !== messageTs)
    )
      return;
    await tx
      .update(slackResultCardProjections)
      .set({ messageTs, updatedAt: dbNow() })
      .where(eq(slackResultCardProjections.id, projection.id));
    if (channel && channel.status !== "closed")
      await queueDesiredGeneration(tx, { ...projection, messageTs });
  });
}

/**
 * Stores what Slack said about one accepted card write: always on that write's
 * render row, and on the projection only when no newer generation has been
 * observed, so a late older write never overwrites a newer observation. It
 * locks the projection row alone, never the task, so it can run inside the
 * provider deadline without waiting on task work.
 */
export async function recordResultCardObservation(
  db: AppDb,
  write: { opId: string; projectionId: string; generation: number },
  codes: SlackWriteWarningCode[],
): Promise<{ taskId: string; changed: boolean } | null> {
  return db.transaction(async (tx) => {
    await tx
      .update(slackResultCardRenders)
      .set({ providerWarnings: codes })
      .where(eq(slackResultCardRenders.opId, write.opId));
    const [projection] = await tx
      .select({
        taskId: slackResultCardProjections.taskId,
        providerWarnings: slackResultCardProjections.providerWarnings,
        providerObservedGeneration: slackResultCardProjections.providerObservedGeneration,
      })
      .from(slackResultCardProjections)
      .where(eq(slackResultCardProjections.id, write.projectionId))
      .for("update");
    if (!projection) return null;
    if (
      projection.providerObservedGeneration !== null &&
      projection.providerObservedGeneration > write.generation
    )
      return { taskId: projection.taskId, changed: false };
    await tx
      .update(slackResultCardProjections)
      .set({
        providerWarnings: codes,
        providerObservedAt: dbNow(),
        providerObservedGeneration: write.generation,
      })
      .where(eq(slackResultCardProjections.id, write.projectionId));
    const before = projection.providerWarnings ?? [];
    return {
      taskId: projection.taskId,
      changed: before.length !== codes.length || before.some((code, i) => code !== codes[i]),
    };
  });
}

export type SlackResultCardsObservation =
  | { status: "none_observed" }
  | { status: "clean"; at: Date }
  | { status: "warned"; at: Date; warnings: SlackWriteWarningCode[] };

/** The installation's most recently observed Result card write, for Slack settings. */
export async function latestResultCardObservation(
  db: AppDb,
  installationId: string,
): Promise<SlackResultCardsObservation> {
  const [latest] = await db
    .select({
      at: slackResultCardProjections.providerObservedAt,
      warnings: slackResultCardProjections.providerWarnings,
    })
    .from(slackResultCardProjections)
    .innerJoin(taskChannels, eq(taskChannels.id, slackResultCardProjections.channelId))
    .where(
      and(
        sql`${taskChannels.coordinates}->>'installationId' = ${installationId}`,
        isNotNull(slackResultCardProjections.providerObservedAt),
      ),
    )
    .orderBy(desc(slackResultCardProjections.providerObservedAt))
    .limit(1);
  if (!latest?.at) return { status: "none_observed" };
  const warnings = latest.warnings ?? [];
  return warnings.length > 0
    ? { status: "warned", at: latest.at, warnings }
    : { status: "clean", at: latest.at };
}

export async function resultCardRenderForOp(db: AppDb, opId: string) {
  const [row] = await db
    .select({
      render: slackResultCardRenders,
      projection: slackResultCardProjections,
      createMarker: integrationOutbox.marker,
      createKey: integrationOutbox.idempotencyKey,
    })
    .from(slackResultCardRenders)
    .innerJoin(
      slackResultCardProjections,
      eq(slackResultCardProjections.id, slackResultCardRenders.projectionId),
    )
    .innerJoin(integrationOutbox, eq(integrationOutbox.id, slackResultCardProjections.createOpId))
    .where(eq(slackResultCardRenders.opId, opId));
  return row;
}

/** Durable demand discovery uses no leases; task serialization coalesces competing sweeps. */
export function pendingResultCardProjectionRefreshes(db: AppDb, limit = 20) {
  return db
    .select({ id: slackResultCardProjections.id })
    .from(slackResultCardProjections)
    .where(sql`${slackResultCardProjections.refreshRequested}`)
    .orderBy(asc(slackResultCardProjections.updatedAt), asc(slackResultCardProjections.id))
    .limit(limit);
}

export async function materializeResultCardProjectionRefresh(
  db: AppDb,
  projectionId: string,
): Promise<void> {
  const [snapshot] = await db
    .select()
    .from(slackResultCardProjections)
    .where(eq(slackResultCardProjections.id, projectionId));
  if (!snapshot) return;
  await db.transaction(async (tx) => {
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, snapshot.taskId))
      .for(TASK_ROW_LOCK);
    // Read the mark only after the task lock. bump takes channel locks before projection locks.
    const [current] = await tx
      .select()
      .from(slackResultCardProjections)
      .where(eq(slackResultCardProjections.id, projectionId));
    if (!current?.refreshRequested) return;
    if (current.desiredDeleted) {
      await tx
        .update(slackResultCardProjections)
        .set({ refreshRequested: false })
        .where(eq(slackResultCardProjections.id, current.id));
      return;
    }
    await bumpResultCardProjections(tx, current.attemptId);
  });
}

export async function runResultCardProjectionRefreshSweep(db: AppDb, limit = 20): Promise<void> {
  for (const row of await pendingResultCardProjectionRefreshes(db, limit))
    await materializeResultCardProjectionRefresh(db, row.id);
}

/** Leaf demand only: Canvas callers retain their existing binding/work lock prefix. */
export async function requestPublishedResultCardProjectionRefresh(
  tx: AppDb | Tx,
  documentId: string,
): Promise<void> {
  await tx
    .update(slackResultCardProjections)
    .set({ refreshRequested: true, updatedAt: dbNow() })
    .where(
      and(
        eq(slackResultCardProjections.desiredDeleted, false),
        sql`${slackResultCardProjections.attemptId} IN (
      SELECT ${resultItems.attemptId} FROM ${resultItems}
      JOIN ${resultReviews} ON ${resultReviews.attemptId} = ${resultItems.attemptId}
      WHERE ${resultItems.documentId} = ${documentId}
        AND ${resultItems.registeredType} = 'document_proposal'
        AND ${resultReviews.documentPublication} IS NOT NULL
        AND ${resultReviews.state} = 'committed'
    )`,
      ),
    );
}

/** The grant owns the frozen destination set; each destination gets a fresh message identity. */
export async function createDisclosedResultCardProjections(
  tx: Tx,
  grant: DisclosureGrant,
): Promise<void> {
  markOutboxBearingTx(tx);
  if (grant.target.kind !== "result_attempt") throw new OutboxError("invalid_payload");
  const destinations = await tx
    .select()
    .from(taskChannels)
    .where(and(eq(taskChannels.taskId, grant.taskId), eq(taskChannels.provider, "slack")));
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, grant.taskId));
  if (!task) throw new OutboxError("channel_not_found");
  const audience = await readResultAudienceContext(tx, task, destinations);
  for (const channel of destinations.filter((row) =>
    grant.destinationChannelIds.includes(row.id),
  )) {
    if (!resultConsentRequired(audience, channel))
      throw new OutboxError("destination_unauthorized");
    // A proven or uncertain automatic send cannot acquire a second grant-owned card.
    const [automatic] = await tx
      .select({ id: slackResultCardProjections.id })
      .from(slackResultCardProjections)
      .leftJoin(integrationOutbox, eq(integrationOutbox.id, slackResultCardProjections.createOpId))
      .where(
        and(
          eq(slackResultCardProjections.attemptId, grant.target.id),
          eq(slackResultCardProjections.channelId, channel.id),
          eq(slackResultCardProjections.purpose, "automatic"),
          sql`(${slackResultCardProjections.messageTs} IS NOT NULL OR ${integrationOutbox.status} IN ('sending', 'unconfirmed', 'sent'))`,
        ),
      )
      .limit(1);
    if (automatic) throw new OutboxError("destination_unauthorized");
    await tx
      .insert(slackResultCardProjections)
      .values({
        taskId: grant.taskId,
        attemptId: grant.target.id,
        channelId: channel.id,
        purpose: "disclosure",
        disclosureGrantId: grant.id,
        disclosureGeneration: grant.generation,
      })
      .onConflictDoNothing();
    const [projection] = await tx
      .select()
      .from(slackResultCardProjections)
      .where(
        and(
          eq(slackResultCardProjections.attemptId, grant.target.id),
          eq(slackResultCardProjections.channelId, channel.id),
          eq(slackResultCardProjections.purpose, "disclosure"),
        ),
      );
    if (
      !projection ||
      projection.disclosureGrantId !== grant.id ||
      projection.disclosureGeneration !== grant.generation ||
      projection.desiredDeleted
    )
      throw new OutboxError("disclosure_revoked");
  }
}
