import { routingSubjectNamespace } from "../forge/remote-routing";
import { isJsonObject } from "@/lib/json-value";
import { and, asc, desc, eq, gt, inArray, lte, sql } from "drizzle-orm";
import {
  integrationChannelContext,
  integrationInbox,
  integrationSubjects,
  taskChannels,
} from "@/server/db/schema";
import type { PreviousChannelContext, PassiveChannelContextSubject } from "@/server/db/json-types";
import type { Tx } from "@/server/task-state/tx";
import { formatChannelContextBundle } from "@/server/engine/messages";
import { getIntegrationProvider, type InboxOccurrence, type RoutingTask } from "./registry";
import { lockIntegrationSubject } from "./subject-lock";
import { subjectChannelContext } from "./subject-basis";
import { readSubject, subjectWhere } from "./mutations";
import { isDetachedManualChannel, matchesTaskChannel } from "./channel-identity";
import { RoutingRetry } from "./settlement-errors";
import type { RoutingStageContext } from "./processor";

export const CHANNEL_CONTEXT_MAX_ROWS = 200;
export const CHANNEL_CONTEXT_MAX_TEXT_BYTES = 4096;
export const CHANNEL_CONTEXT_BUNDLE_ROWS = 30;
export const CHANNEL_CONTEXT_BUNDLE_BYTES = 16 * 1024;

export function boundedChannelContextText(text: string) {
  const originalBytes = Buffer.byteLength(text, "utf8");
  let bounded = text;
  if (originalBytes > CHANNEL_CONTEXT_MAX_TEXT_BYTES) {
    // Iterate code points so a clipped excerpt never contains a partial UTF-8 character.
    let bytes = 0;
    bounded = "";
    for (const char of text) {
      bytes += Buffer.byteLength(char, "utf8");
      if (bytes > CHANNEL_CONTEXT_MAX_TEXT_BYTES) break;
      bounded += char;
    }
  }
  return {
    text: bounded,
    originalBytes,
    textTruncated: originalBytes > CHANNEL_CONTEXT_MAX_TEXT_BYTES,
  };
}

/** Match the provider's exact trigger or conversation surface. */
export function matchesChannelContextSource(
  channel: typeof taskChannels.$inferSelect,
  inbox: InboxOccurrence,
  trigger = getIntegrationProvider(inbox.provider).deriveTriggerChannel?.(inbox),
): boolean {
  if (channel.provider !== inbox.provider || isDetachedManualChannel(channel)) return false;
  const kind = getIntegrationProvider(channel.provider).channelKinds?.[channel.kind];
  if (trigger && matchesTaskChannel(channel, trigger)) return true;
  return Boolean(
    inbox.conversationKey &&
    kind?.connectionKey(channel.coordinates) === inbox.connectionKey &&
    kind.conversationKey(channel.coordinates) === inbox.conversationKey,
  );
}

/** Read-only source selection; a business key alone never grants channel context access. */
export async function readChannelContextSource(
  tx: Tx,
  taskId: string,
  inbox: InboxOccurrence,
  channelId?: string | null,
) {
  const trigger = getIntegrationProvider(inbox.provider).deriveTriggerChannel?.(inbox);
  const channels = await tx
    .select()
    .from(taskChannels)
    .where(and(eq(taskChannels.taskId, taskId), eq(taskChannels.status, "active")));
  const matching = channels.filter(
    (channel) =>
      (!channelId || channel.id === channelId) &&
      matchesChannelContextSource(channel, inbox, trigger),
  );
  return matching.length === 1 ? matching[0] : undefined;
}

/** The caller holds authority, task, delivery and routing-key locks. */
export async function appendChannelContext(
  tx: Tx,
  context: RoutingStageContext,
  task: RoutingTask,
  channelId: string,
  revisionId: string,
) {
  const { inbox, delivery } = context;
  if (inbox.subjectKey)
    await lockIntegrationSubject(tx, {
      ...inbox,
      connectionKey: routingSubjectNamespace(inbox),
      subjectKey: inbox.subjectKey,
    });
  const retiring = await tx
    .select()
    .from(integrationChannelContext)
    .where(eq(integrationChannelContext.taskChannelId, channelId))
    .orderBy(desc(integrationChannelContext.seq))
    .offset(CHANNEL_CONTEXT_MAX_ROWS - 1);
  for (const row of retiring)
    if (row.subjectKey) {
      const connectionKey = await channelContextSubjectNamespace(tx, row);
      await lockIntegrationSubject(tx, { ...row, connectionKey, subjectKey: row.subjectKey });
    }
  const [channel] = await tx
    .select()
    .from(taskChannels)
    .where(
      and(
        eq(taskChannels.id, channelId),
        eq(taskChannels.taskId, task.id),
        eq(taskChannels.status, "active"),
      ),
    )
    .for("update");
  if (!channel) throw new RoutingRetry("source_channel_changed");
  let text = inbox.envelope.text ?? "";
  let revision = inbox.subjectRevision;
  let bounded = boundedChannelContextText(text);
  if (inbox.subjectKey) {
    const slot = await readSubject(tx, inbox);
    const passive = slot && subjectChannelContext(slot);
    if (
      slot?.handoff === "awaiting_identity" ||
      (slot?.canonicalDeliveryId && slot.canonicalDeliveryId !== delivery.id) ||
      (slot?.taskId && !passive)
    )
      return;

    if (slot?.taskId && slot.taskId !== task.id) throw new RoutingRetry("subject_changed");
    if (
      passive &&
      (passive.taskChannelId !== channelId ||
        passive.originalActorId !== inbox.actor.providerUserId)
    )
      throw new RoutingRetry("subject_changed");
    if (slot?.tombstone || passive?.state === "consumed") return;
    if (slot?.winningRevision && slot.winningRevision !== inbox.subjectRevision) {
      if (!passive) throw new RoutingRetry("subject_changed");
      text = typeof slot.winningContent?.text === "string" ? slot.winningContent.text : "";
      revision = slot.winningRevision;
    }
    bounded = boundedChannelContextText(text);
    const stagedText = slot?.winningContent?.channelContextText ?? null;
    if (passive && isJsonObject(stagedText) && typeof stagedText.originalBytes === "number") {
      bounded.originalBytes = Math.max(bounded.originalBytes, stagedText.originalBytes);
      bounded.textTruncated ||= stagedText.textTruncated === true;
    }
    const marker: PassiveChannelContextSubject = {
      taskChannelId: channelId,
      originalActorId: inbox.actor.providerUserId,
      originalEventType: inbox.eventType,
      state: "pending",
    };
    const content = {
      text: bounded.text,
      channelContextText: {
        originalBytes: bounded.originalBytes,
        textTruncated: bounded.textTruncated,
      },
      channelContext: { ...marker },
      routingBasis: {
        revisionId,
        admittedAt: delivery.admittedAt.toISOString(),
        sourceChannelId: channelId,
      },
    };
    await tx
      .insert(integrationSubjects)
      .values({
        accountId: inbox.accountId,
        provider: inbox.provider,
        connectionKey: routingSubjectNamespace(inbox),
        subjectKey: inbox.subjectKey,
        canonicalDeliveryId: delivery.id,
        taskId: task.id,
        handoff: "routed",
        reopenAuthority: false,
        winningRevision: revision,
        winningContent: content,
      })
      .onConflictDoUpdate({
        target: [
          integrationSubjects.accountId,
          integrationSubjects.provider,
          integrationSubjects.connectionKey,
          integrationSubjects.subjectKey,
        ],
        set: {
          canonicalDeliveryId: delivery.id,
          taskId: task.id,
          handoff: "routed",
          reopenAuthority: false,
          winningRevision: revision,
          winningContent: content,
          pendingInputId: null,
          mailboxEntryId: null,
        },
      });
  }
  await tx
    .insert(integrationChannelContext)
    .values({
      accountId: inbox.accountId,
      projectId: task.projectId,
      taskId: task.id,
      taskChannelId: channelId,
      sourceInboxId: delivery.inboxId,
      occurrenceKey: inbox.occurrenceId,
      provider: inbox.provider,
      connectionKey: inbox.connectionKey,
      subjectKey: inbox.subjectKey,
      subjectRevision: revision,
      eventType: inbox.eventType,
      actor: { providerUserId: inbox.actor.providerUserId, isBot: inbox.actor.isBot },
      ...bounded,
      receivedAt: inbox.receivedAt,
    })
    .onConflictDoNothing();
  const overflow = await tx
    .select()
    .from(integrationChannelContext)
    .where(eq(integrationChannelContext.taskChannelId, channelId))
    .orderBy(desc(integrationChannelContext.seq))
    .offset(CHANNEL_CONTEXT_MAX_ROWS);
  if (overflow.length) {
    for (const row of overflow) await retireContextSubject(tx, row);
    await tx.delete(integrationChannelContext).where(
      inArray(
        integrationChannelContext.seq,
        overflow.map((row) => row.seq),
      ),
    );
    await tx
      .update(taskChannels)
      .set({ contextOmittedCount: sql`${taskChannels.contextOmittedCount} + ${overflow.length}` })
      .where(eq(taskChannels.id, channelId));
  }
}

async function channelContextSubjectNamespace(
  tx: Tx,
  row: typeof integrationChannelContext.$inferSelect,
) {
  if (!row.sourceInboxId) return row.connectionKey;
  const [origin] = await tx
    .select({ accessTarget: integrationInbox.accessTarget })
    .from(integrationInbox)
    .where(eq(integrationInbox.id, row.sourceInboxId));
  return routingSubjectNamespace({ connectionKey: row.connectionKey, ...origin });
}

/** Passive metadata survives mutations; discarded prose must not escape the ledger's bound. */
async function retireContextSubject(tx: Tx, row: typeof integrationChannelContext.$inferSelect) {
  if (!row.subjectKey) return;
  await tx
    .update(integrationSubjects)
    .set({
      winningContent: sql`jsonb_set(${integrationSubjects.winningContent}, '{channelContext,state}', '"consumed"'::jsonb) - 'text' - 'payload' - 'envelope' - 'attachments' - 'parentRootMarker' - 'channelContextText'`,
    })
    .where(
      and(
        eq(integrationSubjects.accountId, row.accountId),
        eq(integrationSubjects.provider, row.provider),
        eq(integrationSubjects.connectionKey, await channelContextSubjectNamespace(tx, row)),
        eq(integrationSubjects.subjectKey, row.subjectKey),
      ),
    );
}

/** Pure projection shared by preview and committing member delivery. */
export async function readPreviousChannelContext(
  tx: Tx,
  taskId: string,
  channelId: string,
): Promise<PreviousChannelContext | undefined> {
  const [channel] = await tx
    .select()
    .from(taskChannels)
    .where(
      and(
        eq(taskChannels.id, channelId),
        eq(taskChannels.taskId, taskId),
        eq(taskChannels.status, "active"),
      ),
    );
  if (!channel) return;
  const rows = await tx
    .select()
    .from(integrationChannelContext)
    .where(
      and(
        eq(integrationChannelContext.taskChannelId, channelId),
        gt(integrationChannelContext.seq, channel.contextConsumedSeq),
      ),
    )
    .orderBy(asc(integrationChannelContext.seq));
  if (!rows.length && !channel.contextOmittedCount) return;
  let omittedCount =
    channel.contextOmittedCount + Math.max(0, rows.length - CHANNEL_CONTEXT_BUNDLE_ROWS);
  let truncated = omittedCount > 0;
  let bytes = 0;
  const lines: string[] = [];
  // Retain the newest entries when the byte budget is smaller than the row window.
  for (const row of rows.slice(-CHANNEL_CONTEXT_BUNDLE_ROWS).reverse()) {
    const line = `${row.actor.providerUserId}: ${row.text}`;
    const size = Buffer.byteLength(line, "utf8");
    if (bytes + size > CHANNEL_CONTEXT_BUNDLE_BYTES) {
      omittedCount++;
      truncated = true;
      continue;
    }
    bytes += size;
    truncated ||= row.textTruncated;
    lines.unshift(line);
  }
  return {
    channelId,
    omittedCount,
    truncated,
    text: formatChannelContextBundle({ lines, omittedCount, truncated }),
  };
}

/** Acquire subject/channel locks before the pending-input recipient owner is locked. */
export async function lockChannelContextForDelivery(tx: Tx, taskId: string, channelId: string) {
  const rows = await tx
    .select()
    .from(integrationChannelContext)
    .where(
      and(
        eq(integrationChannelContext.taskId, taskId),
        eq(integrationChannelContext.taskChannelId, channelId),
      ),
    )
    .orderBy(asc(integrationChannelContext.subjectKey), asc(integrationChannelContext.seq));
  for (const row of rows)
    if (row.subjectKey) await lockIntegrationSubject(tx, { ...row, subjectKey: row.subjectKey });
  await tx
    .select({ id: taskChannels.id })
    .from(taskChannels)
    .where(and(eq(taskChannels.id, channelId), eq(taskChannels.taskId, taskId)))
    .for("update");
}

/** Task ownership serializes append/mutation/consume; subjects precede channel write locks. */
export async function consumePreviousChannelContext(tx: Tx, taskId: string, channelId: string) {
  const rows = await tx
    .select()
    .from(integrationChannelContext)
    .where(
      and(
        eq(integrationChannelContext.taskId, taskId),
        eq(integrationChannelContext.taskChannelId, channelId),
      ),
    )
    .orderBy(asc(integrationChannelContext.subjectKey), asc(integrationChannelContext.seq));
  for (const row of rows)
    if (row.subjectKey) await lockIntegrationSubject(tx, { ...row, subjectKey: row.subjectKey });
  const [channel] = await tx
    .select()
    .from(taskChannels)
    .where(and(eq(taskChannels.id, channelId), eq(taskChannels.taskId, taskId)))
    .for("update");
  if (!channel) throw new RoutingRetry("source_channel_changed");
  const throughSeq = rows.reduce((max, row) => Math.max(max, row.seq), channel.contextConsumedSeq);
  for (const row of rows) await retireContextSubject(tx, row);
  await tx
    .update(taskChannels)
    .set({ contextConsumedSeq: throughSeq, contextOmittedCount: 0 })
    .where(eq(taskChannels.id, channelId));
  await tx
    .delete(integrationChannelContext)
    .where(
      and(
        eq(integrationChannelContext.taskChannelId, channelId),
        lte(integrationChannelContext.seq, throughSeq),
      ),
    );
}

/** Freeze the quoted aggregate with the member carrier, independently of its live input pointer. */
export async function retainCarrierChannelContext(
  tx: Tx,
  inbox: InboxOccurrence,
  context: PreviousChannelContext,
) {
  if (!inbox.subjectKey) return;
  await tx
    .update(integrationSubjects)
    .set({
      winningContent: sql`coalesce(${integrationSubjects.winningContent}, '{}'::jsonb) || ${JSON.stringify({ previousChannelContext: context })}::jsonb`,
    })
    .where(subjectWhere(inbox));
}

/** Combined terminal-hook applicability probe; no separate channel scan is needed. */
export function channelContextExistsSql(tx: Tx, taskId: string) {
  return sql<boolean>`(exists (${tx.select({ seq: integrationChannelContext.seq }).from(integrationChannelContext).where(eq(integrationChannelContext.taskId, taskId))}) or exists (${tx
    .select({ id: taskChannels.id })
    .from(taskChannels)
    .where(and(eq(taskChannels.taskId, taskId), gt(taskChannels.contextOmittedCount, 0)))}))`;
}

/** Terminal cleanup is independent of remaining routing claims. */
export async function clearChannelContext(tx: Tx, scope: { taskId: string; channelId?: string }) {
  await tx
    .delete(integrationChannelContext)
    .where(
      and(
        eq(integrationChannelContext.taskId, scope.taskId),
        scope.channelId ? eq(integrationChannelContext.taskChannelId, scope.channelId) : undefined,
      ),
    );
  await tx
    .update(taskChannels)
    .set({ contextOmittedCount: 0 })
    .where(
      and(
        eq(taskChannels.taskId, scope.taskId),
        scope.channelId ? eq(taskChannels.id, scope.channelId) : undefined,
      ),
    );
}
