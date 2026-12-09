import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  integrationInbox,
  integrationInboxDeliveries,
  integrationReceipts,
  integrationOutbox,
  projectSubscriptions,
  projectLoops,
  projectLoopRevisions,
  taskChannels,
  taskInputMailbox,
  taskSubscriptions,
  tasks,
} from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
import { runTasklessExpiry, TASKLESS_EXPIRY_TABLES } from "@/server/scheduler/taskless-expiry";
import { canViewerSeeTaskChannel } from "@/server/integrations/outbound/channel-read";
import { assertAdminOfAccount, getProjectForUser } from "@/server/trpc/access";
import { protectedProcedure } from "@/server/trpc/init";

const scopeInput = z.strictObject({ projectId: z.string().min(1), loopId: z.uuid() });
async function authorize(
  db: AppDb,
  userId: string,
  input: z.infer<typeof scopeInput>,
  retention = false,
) {
  if (!e2eFixturesEnabled())
    throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only fixture" });
  const project = await getProjectForUser(db, userId, input.projectId);
  await assertAdminOfAccount(db, userId, project.accountId);
  const [row] = await db
    .select({ subscription: projectSubscriptions })
    .from(projectSubscriptions)
    .innerJoin(projectLoops, eq(projectLoops.id, projectSubscriptions.loopId))
    .where(
      and(
        eq(projectLoops.id, input.loopId),
        eq(projectLoops.projectId, project.id),
        eq(projectLoops.accountId, project.accountId),
        eq(projectSubscriptions.projectId, project.id),
        eq(projectSubscriptions.accountId, project.accountId),
      ),
    );
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Inbox flow fixture not found" });
  const provider = row.subscription.provider;
  const direct = ["webhook", "schedule"].includes(provider);
  const forge = ["github", "gitlab"].includes(provider);
  if (!direct && (retention || !forge))
    throw new TRPCError({ code: "NOT_FOUND", message: "Inbox flow fixture not found" });
  if (forge && process.env.UNC_FORGE_FAKE !== "1")
    throw new TRPCError({ code: "FORBIDDEN", message: "Forge E2E-only fixture" });
  return { project, subscription: row.subscription };
}

export const inboxFlowE2eProcedures = {
  getInboxFlowState: protectedProcedure.input(scopeInput).query(async ({ ctx, input }) => {
    const userId = ctx.session.user.id;
    const { project, subscription } = await authorize(ctx.db, userId, input);
    const receipts = await ctx.db
      .select({
        id: integrationReceipts.id,
        occurrenceId: integrationReceipts.occurrenceId,
        decision: integrationReceipts.decision,
        reason: integrationReceipts.reason,
        taskId: integrationReceipts.taskId,
      })
      .from(integrationReceipts)
      .where(
        and(
          eq(integrationReceipts.accountId, project.accountId),
          eq(integrationReceipts.provider, subscription.provider),
          eq(integrationReceipts.connectionKey, subscription.connectionKey),
        ),
      )
      .orderBy(asc(integrationReceipts.createdAt), asc(integrationReceipts.id));
    const inbox = await ctx.db
      .select({ id: integrationInbox.id, occurrenceId: integrationInbox.occurrenceId })
      .from(integrationInbox)
      .where(
        and(
          eq(integrationInbox.accountId, project.accountId),
          eq(integrationInbox.provider, subscription.provider),
          eq(integrationInbox.connectionKey, subscription.connectionKey),
        ),
      );
    const deliveries = inbox.length
      ? await ctx.db
          .select({
            id: integrationInboxDeliveries.id,
            inboxId: integrationInboxDeliveries.inboxId,
            receiptId: integrationInboxDeliveries.receiptId,
            decision: integrationInboxDeliveries.decision,
            status: integrationInboxDeliveries.status,
            reason: integrationInboxDeliveries.reason,
            taskId: integrationInboxDeliveries.taskId,
            revisionId: integrationInboxDeliveries.selectedRevisionId,
            admittedAt: integrationInboxDeliveries.admittedAt,
            settledAt: integrationInboxDeliveries.settledAt,
          })
          .from(integrationInboxDeliveries)
          .where(
            inArray(
              integrationInboxDeliveries.inboxId,
              inbox.map((row) => row.id),
            ),
          )
      : [];
    const ownedTasks = await ctx.db
      .select({
        id: tasks.id,
        number: tasks.number,
        slug: tasks.slug,
        title: tasks.title,
        source: tasks.source,
        createdBy: tasks.createdBy,
        loopRevisionId: tasks.loopRevisionId,
        executionPolicy: tasks.executionPolicy,
        codeTarget: tasks.codeTarget,
        kind: tasks.kind,
        createdAt: tasks.createdAt,
      })
      .from(tasks)
      .innerJoin(projectLoopRevisions, eq(projectLoopRevisions.id, tasks.loopRevisionId))
      .where(and(eq(tasks.projectId, project.id), eq(projectLoopRevisions.loopId, input.loopId)))
      .orderBy(asc(tasks.createdAt), asc(tasks.id));
    const taskIds = ownedTasks.map((task) => task.id);
    const channels = await ctx.db.transaction(async (tx) => {
      const visible = [];
      for (const channel of taskIds.length
        ? await tx.select().from(taskChannels).where(inArray(taskChannels.taskId, taskIds))
        : []) {
        if (
          await canViewerSeeTaskChannel(
            tx,
            { accountId: project.accountId, projectId: project.id, userId },
            channel,
          )
        )
          visible.push({
            id: channel.id,
            taskId: channel.taskId,
            provider: channel.provider,
            kind: channel.kind,
            coordinates: channel.coordinates,
            result: channel.result,
            status: channel.status,
            logicalKey: channel.logicalKey,
          });
      }
      return visible;
    });
    const channelIds = channels.map((channel) => channel.id);
    const outbox = channelIds.length
      ? await ctx.db
          .select({
            id: integrationOutbox.id,
            taskId: integrationOutbox.taskId,
            channelId: integrationOutbox.channelId,
            op: integrationOutbox.op,
            idempotencyKey: integrationOutbox.idempotencyKey,
            attempts: integrationOutbox.attempts,
            lifecycleSeq: integrationOutbox.lifecycleSeq,
            status: integrationOutbox.status,
            marker: integrationOutbox.marker,
            providerMessageId: integrationOutbox.providerMessageId,
            failureCode: integrationOutbox.lastErrorCode,
          })
          .from(integrationOutbox)
          .where(
            and(
              eq(integrationOutbox.projectId, project.id),
              inArray(integrationOutbox.channelId, channelIds),
            ),
          )
      : [];
    const claims = taskIds.length
      ? await ctx.db
          .select({
            id: taskSubscriptions.id,
            taskId: taskSubscriptions.taskId,
            keyScope: taskSubscriptions.keyScope,
            status: taskSubscriptions.status,
            channelId: taskSubscriptions.channelId,
            loopRevisionId: taskSubscriptions.loopRevisionId,
            expiresAt: taskSubscriptions.expiresAt,
          })
          .from(taskSubscriptions)
          .where(
            and(
              eq(taskSubscriptions.accountId, project.accountId),
              inArray(taskSubscriptions.taskId, taskIds),
            ),
          )
      : [];
    const mailbox = taskIds.length
      ? await ctx.db
          .select({
            id: taskInputMailbox.id,
            taskId: taskInputMailbox.taskId,
            deliveryId: taskInputMailbox.deliveryId,
            sequence: taskInputMailbox.sequence,
            drained: sql<boolean>`${taskInputMailbox.drainedAt} IS NOT NULL`,
          })
          .from(taskInputMailbox)
          .where(inArray(taskInputMailbox.taskId, taskIds))
      : [];
    return {
      subscription: {
        id: subscription.id,
        provider: subscription.provider,
        nextFireAt: subscription.nextFireAt,
        generation: subscription.scheduleGeneration,
      },
      receipts,
      inbox,
      deliveries,
      tasks: ownedTasks,
      channels,
      outbox,
      claims,
      mailbox,
    };
  }),
  pruneInboxFlow: protectedProcedure
    .input(scopeInput.extend({ now: z.iso.datetime() }))
    .mutation(async ({ ctx, input }) => {
      const { project, subscription } = await authorize(ctx.db, ctx.session.user.id, input, true);
      const entry = TASKLESS_EXPIRY_TABLES.find(({ table }) => table === integrationInbox);
      if (!entry) throw new Error("Inbox expiry entry is missing");
      await runTasklessExpiry(ctx.db, {
        now: new Date(input.now),
        tables: [
          {
            ...entry,
            discoveryPredicate: (now) => sql`
              (${entry.discoveryPredicate?.(now) ?? sql`true`})
              AND ${integrationInbox.accountId} = ${project.accountId}
              AND ${integrationInbox.provider} = ${subscription.provider}
              AND ${integrationInbox.connectionKey} = ${subscription.connectionKey}
            `,
          },
        ],
      });
      return { ok: true };
    }),
};
