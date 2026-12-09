import { getUrlPolicy } from "@/server/routing/url-policy";
import { externalUrlFor } from "@/lib/tenant-host";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { and, eq, lte, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  integrationOutbox,
  resultAttempts,
  slackHandoffCards,
  slackHandoffCardRenders,
  taskHandoffs,
  taskChannels,
  tasks,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import {
  HANDOFF_NOTICE_KINDS,
  handoffRuntimeName,
  handoffNoticeSchema,
  readHandoffNotice,
  renderHandoffNotice,
} from "@/server/engine/handoff-notices";
import {
  authorizeRecordedHandoff,
  lockRecordedHandoffAuthority,
  HandoffRefusal,
} from "@/server/engine/handoff-authority";
import { loadHandoffResult } from "@/server/engine/handoff-result";
import { loadResultAcceptor } from "@/server/engine/results/acceptor";
import { registerOutboundNoticeRenderer } from "../outbound/lifecycle";
import { enqueueOutboxOp } from "../outbound/enqueue";
import type { NoticeContext } from "../outbound/notice-kinds";
import { buildTaskTarget } from "@/server/routing/task-url";
import { resolveUsableExternalPublicOrigin } from "@/server/lib/external-origin";
import { slackPersonFor } from "./attribution";
import { readSlackRoutingBinding } from "./routing-authority";
import { renderSlackHandoffCard } from "./handoff-render";
import type { DueWorkJob } from "@/server/scheduler/due-work";

export async function handoffCardContent(
  tx: Tx,
  row: typeof taskHandoffs.$inferSelect,
  channel: typeof taskChannels.$inferSelect,
) {
  const outcome = row.terminalTransitionId ? await loadHandoffResult(tx, row) : null;
  const origin = resolveUsableExternalPublicOrigin();
  const target = origin ? await buildTaskTarget(tx, row.targetTaskIdentity) : null;
  const binding =
    typeof channel.coordinates.installationId === "string"
      ? await readSlackRoutingBinding(
          tx,
          row.accountId,
          channel.coordinates.installationId,
          row.sourceProjectIdentity,
        )
      : null;
  const acceptorId =
    row.terminalStatus === "completed" && outcome?.result?.attemptId
      ? await loadResultAcceptor(tx, outcome.result.attemptId)
      : null;
  const person = acceptorId
    ? await slackPersonFor(tx, {
        accountId: row.accountId,
        externalWorkspaceId: binding?.integration.externalWorkspaceId ?? null,
        userId: acceptorId,
      })
    : null;
  return {
    attemptId: outcome?.result?.attemptId ?? null,
    content: renderSlackHandoffCard({
      targetTaskId: row.targetTaskIdentity,
      number: row.targetNumber,
      title: row.targetTitle,
      url: origin && target ? externalUrlFor(target, getUrlPolicy(), origin) : null,
      status: row.terminalStatus ?? (row.progressPhase === "started" ? "started" : "starting"),
      runtimeName: await handoffRuntimeName(tx, row),
      summary: outcome?.result?.summary,
      // Attribution is server-resolved; the outbound prose renderer safely renders its display name.
      acceptor: person?.name.replaceAll("@", ""),
    }),
  };
}
async function renderNotice(tx: Tx, input: NoticeContext) {
  const data = handoffNoticeSchema.parse(input.data);
  if (
    data.reason ||
    input.op.payload.notice?.kind === "handoff_source_closed_again" ||
    !input.op.channelId
  )
    return renderHandoffNotice(tx, input);
  const row = await readHandoffNotice(tx, input);
  const [channel] = await tx
    .select()
    .from(taskChannels)
    .where(eq(taskChannels.id, input.op.channelId));
  if (!row || !channel) throw new Error("handoff_card_source_missing");
  const purpose = data.phase === "terminal" ? "terminal" : "progress";
  await tx
    .insert(slackHandoffCards)
    .values({
      handoffId: row.id,
      channelId: channel.id,
      purpose,
      repairUntil: new Date(Date.now() + 7 * 86400_000),
    })
    .onConflictDoNothing();
  const [card] = await tx
    .select()
    .from(slackHandoffCards)
    .where(
      and(
        eq(slackHandoffCards.handoffId, row.id),
        eq(slackHandoffCards.channelId, channel.id),
        eq(slackHandoffCards.purpose, purpose),
      ),
    )
    .for("update");
  if (!card) throw new Error("handoff_card_missing");
  const [saved] = await tx
    .select()
    .from(slackHandoffCardRenders)
    .where(eq(slackHandoffCardRenders.opId, input.op.id));
  if (saved) return { text: saved.content.text };
  const rendered = await handoffCardContent(tx, row, channel);
  const generation = card.generation + 1;
  await tx
    .insert(slackHandoffCardRenders)
    .values({ opId: input.op.id, cardId: card.id, generation, content: rendered.content });
  await tx
    .update(slackHandoffCards)
    .set({
      generation,
      lastAttemptId: rendered.attemptId,
      repairDueAt: new Date(Date.now() + 10_000),
    })
    .where(eq(slackHandoffCards.id, card.id));
  return { text: rendered.content.text };
}
let registered = false;
export function registerSlackHandoffRenderers() {
  if (registered) return;
  registered = true;
  for (const kind of HANDOFF_NOTICE_KINDS)
    registerOutboundNoticeRenderer(kind, "slack", renderNotice);
}

/** Confirmed cards can be repaired; unconfirmed creates never authorize a second post. */
export async function repairSlackHandoffCard(db: AppDb, id: string) {
  await db.transaction(async (tx) => {
    const [candidate] = await tx
      .select({ card: slackHandoffCards, row: taskHandoffs, channel: taskChannels })
      .from(slackHandoffCards)
      .innerJoin(taskHandoffs, eq(taskHandoffs.id, slackHandoffCards.handoffId))
      .innerJoin(taskChannels, eq(taskChannels.id, slackHandoffCards.channelId))
      .where(eq(slackHandoffCards.id, id));
    if (!candidate) return;
    let revoked = false;
    try {
      await lockRecordedHandoffAuthority(tx, candidate.row);
      await authorizeRecordedHandoff(tx, candidate.row);
    } catch (error) {
      if (!(error instanceof HandoffRefusal)) throw error;
      revoked = true;
    }
    if (candidate.row.sourceTaskId)
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, candidate.row.sourceTaskId))
        .for(TASK_ROW_LOCK);
    const [card] = await tx
      .select()
      .from(slackHandoffCards)
      .where(eq(slackHandoffCards.id, id))
      .for("update");
    if (!card?.repairDueAt) return;
    const confirmed = await tx
      .select({ op: integrationOutbox })
      .from(slackHandoffCardRenders)
      .innerJoin(integrationOutbox, eq(integrationOutbox.id, slackHandoffCardRenders.opId))
      .where(and(eq(slackHandoffCardRenders.cardId, id), eq(integrationOutbox.status, "sent")))
      .orderBy(sql`${slackHandoffCardRenders.generation} desc`)
      .limit(1);
    const ts = confirmed[0]?.op.providerMessageId ?? card.messageTs;
    const sourceTaskId = candidate.row.sourceTaskId;
    const deleting =
      revoked || (card.purpose === "progress" && candidate.row.terminalTransitionId !== null);
    let terminalConfirmed = revoked;
    if (deleting && !revoked) {
      const [terminal] = await tx
        .select({ providerMessageId: integrationOutbox.providerMessageId })
        .from(slackHandoffCards)
        .innerJoin(
          slackHandoffCardRenders,
          eq(slackHandoffCardRenders.cardId, slackHandoffCards.id),
        )
        .innerJoin(integrationOutbox, eq(integrationOutbox.id, slackHandoffCardRenders.opId))
        .where(
          and(
            eq(slackHandoffCards.handoffId, card.handoffId),
            eq(slackHandoffCards.channelId, card.channelId),
            eq(slackHandoffCards.purpose, "terminal"),
            eq(integrationOutbox.status, "sent"),
          ),
        )
        .limit(1);
      terminalConfirmed = Boolean(terminal?.providerMessageId);
    }
    if (
      deleting &&
      terminalConfirmed &&
      ts &&
      sourceTaskId &&
      candidate.channel.status !== "closed"
    ) {
      await enqueueOutboxOp(tx, {
        subject: { taskId: sourceTaskId, channelId: card.channelId },
        op: "delete",
        payload: { op: "delete", providerMessageId: ts },
        actor: { kind: "system" },
        idempotencyKey: `handoff-card-delete:${id}:${ts}`,
      });
      await tx
        .update(slackHandoffCards)
        .set({ messageTs: ts, repairDueAt: null })
        .where(eq(slackHandoffCards.id, id));
      return;
    }
    if (revoked || card.repairUntil <= new Date() || candidate.channel.status === "closed") {
      await tx
        .update(slackHandoffCards)
        .set({ repairDueAt: null })
        .where(eq(slackHandoffCards.id, id));
      return;
    }
    if (card.purpose === "terminal" && ts && sourceTaskId) {
      const result = await loadHandoffResult(tx, candidate.row);
      if (result.result?.attemptId && result.result.attemptId !== card.lastAttemptId) {
        await enqueueOutboxOp(tx, {
          subject: { taskId: sourceTaskId, channelId: card.channelId },
          op: "update",
          payload: {
            op: "update",
            providerMessageId: ts,
            text: "Development task update.",
            notice: {
              kind: "handoff_result_returned",
              data: { handoffId: card.handoffId, phase: "terminal" },
            },
          },
          actor: { kind: "system" },
          idempotencyKey: `handoff-card-repair:${id}:${result.result.attemptId}`,
        });
      }
    }
    await tx
      .update(slackHandoffCards)
      .set({ messageTs: ts, repairDueAt: new Date(Date.now() + 30_000) })
      .where(eq(slackHandoffCards.id, id));
  });
}
function handoffCardRepairCandidatesQuery(db: AppDb, limit: number, now: Date) {
  return db
    .select({ id: slackHandoffCards.id })
    .from(slackHandoffCards)
    .where(lte(slackHandoffCards.repairDueAt, now))
    .orderBy(slackHandoffCards.repairDueAt, slackHandoffCards.id)
    .limit(limit);
}

export function createSlackHandoffRepairJob(db: AppDb): DueWorkJob<{ id: string }> {
  return {
    planCases: () => [
      {
        key: "slack-handoff-card-repair:claim",
        selectiveOn: ["repair_due_at"],
        build: (db) => handoffCardRepairCandidatesQuery(db, 4, new Date()).getSQL(),
      },
    ],
    name: "slack-handoff-card-repair",
    pollMs: 1000,
    concurrency: 1,
    claim: (_db, { limit }) => handoffCardRepairCandidatesQuery(db, limit, new Date()),
    run: async ({ id }) => {
      await repairSlackHandoffCard(db, id);
      return { next: null };
    },
    complete: async () => {
      /* Projection transactions settle their own repair demand. */
    },
  };
}

/** Result changes re-arm only retained, bounded handoff projections. */
export async function armSlackHandoffResultNotice(
  db: AppDb | Tx,
  input: { attemptId: string; deleted?: boolean },
): Promise<void> {
  if (input.deleted) return;
  await db
    .update(slackHandoffCards)
    .set({ repairDueAt: new Date() })
    .where(
      and(
        eq(slackHandoffCards.purpose, "terminal"),
        sql`${slackHandoffCards.repairUntil} > now()`,
        sql`${slackHandoffCards.handoffId} IN (SELECT ${taskHandoffs.id} FROM ${taskHandoffs} INNER JOIN ${resultAttempts} ON ${resultAttempts.taskId} = ${taskHandoffs.targetTaskIdentity} WHERE ${resultAttempts.id} = ${input.attemptId} AND ${taskHandoffs.terminalStatus} = 'completed')`,
      ),
    );
}
