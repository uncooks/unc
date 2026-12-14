import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  integrationInbox,
  integrationInboxDeliveries,
  integrationOutbox,
  integrationSubjects,
} from "@/server/db/schema";
import { controlEnvGatedSlackRootPostFault } from "@/server/integrations/slack/client";
import { decisionRoutingOutcome } from "@/server/integrations/routing/decision-group-state";
import { assertAdminOfAccount, getProjectForUser } from "@/server/trpc/access";
import { protectedProcedure } from "@/server/trpc/init";
import { readCoreFixtureChannels } from "./core-channel-fixture";

/** Future quote holds bind to a genuine sending operation and its signed group's selected owner. */
export const slackDmEvidenceE2eProcedures = {
  getSlackDmSourceEvidence: protectedProcedure
    .input(
      z.strictObject({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        integrationId: z.string().min(1),
      }),
    )
    .query(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled() || process.env.UNC_SLACK_FAKE !== "1")
        throw new TRPCError({ code: "FORBIDDEN", message: "Slack E2E-only fixture" });
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      const owned = await readCoreFixtureChannels(ctx.db, {
        ...input,
        accountId: project.accountId,
        userId: ctx.session.user.id,
      });
      const channel = owned?.channels.find(
        (row) =>
          row.provider === "slack" &&
          row.kind === "dm" &&
          row.privacy === "private" &&
          row.ownerUserId === ctx.session.user.id &&
          row.status === "active",
      );
      if (
        !owned ||
        !channel ||
        typeof channel.coordinates.channel !== "string" ||
        typeof channel.coordinates.ownerProviderUserId !== "string"
      )
        throw new TRPCError({ code: "NOT_FOUND", message: "Owned DM channel not found" });
      const scope = and(
        eq(integrationInbox.accountId, project.accountId),
        eq(integrationInbox.provider, "slack"),
        eq(integrationInbox.connectionKey, owned.binding.accountIntegrationId),
        sql`${integrationInbox.actor}->>'providerUserId' = ${channel.coordinates.ownerProviderUserId}`,
        sql`${integrationInbox.payload}->>'channelId' = ${channel.coordinates.channel}`,
        sql`${integrationInbox.payload}->>'channelType' = 'im'`,
      );
      const subjects = await ctx.db
        .select({
          subjectKey: integrationSubjects.subjectKey,
          canonicalDeliveryId: integrationSubjects.canonicalDeliveryId,
          taskId: integrationSubjects.taskId,
          handoff: integrationSubjects.handoff,
          winningRevision: integrationSubjects.winningRevision,
          tombstone: integrationSubjects.tombstone,
        })
        .from(integrationSubjects)
        .innerJoin(
          integrationInboxDeliveries,
          eq(integrationInboxDeliveries.id, integrationSubjects.canonicalDeliveryId),
        )
        .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
        .where(
          and(
            scope,
            eq(integrationSubjects.accountId, project.accountId),
            eq(integrationSubjects.provider, "slack"),
            eq(integrationSubjects.connectionKey, owned.binding.accountIntegrationId),
            or(
              eq(integrationSubjects.taskId, input.taskId),
              eq(integrationInboxDeliveries.createProjectId, project.id),
              eq(integrationInboxDeliveries.destinationProjectId, project.id),
            ),
          ),
        )
        .limit(128);
      if (subjects.length === 0) return { subjects, receipts: [] };
      const receipts = await ctx.db
        .select({
          id: integrationInboxDeliveries.id,
          subjectKey: integrationInbox.subjectKey,
          status: integrationInboxDeliveries.status,
          decision: integrationInboxDeliveries.decision,
          reason: integrationInboxDeliveries.reason,
          canonicalDeliveryId: integrationInboxDeliveries.canonicalDeliveryId,
          appliedRevision: integrationInboxDeliveries.appliedRevision,
        })
        .from(integrationInboxDeliveries)
        .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
        .where(
          and(
            scope,
            eq(integrationInboxDeliveries.accountId, project.accountId),
            eq(integrationInbox.eventClass, "input_mutation"),
            inArray(
              integrationInbox.subjectKey,
              subjects.map((row) => row.subjectKey),
            ),
          ),
        )
        .limit(128);
      return { subjects, receipts };
    }),

  slackDmQuotePostFault: protectedProcedure
    .input(
      z.strictObject({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        integrationId: z.string().min(1),
        channelId: z.uuid(),
        mode: z.enum(["hold_response", "lose_response"]).nullable().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled() || process.env.UNC_SLACK_FAKE !== "1")
        throw new TRPCError({ code: "FORBIDDEN", message: "Slack E2E-only fixture" });
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      const owned = await readCoreFixtureChannels(ctx.db, {
        ...input,
        accountId: project.accountId,
        userId: ctx.session.user.id,
      });
      const channel = owned?.channels.find(
        (row) =>
          row.id === input.channelId &&
          row.provider === "slack" &&
          row.kind === "dm" &&
          row.privacy === "private" &&
          row.ownerUserId === ctx.session.user.id &&
          row.status === "active",
      );
      if (
        !owned ||
        !channel ||
        typeof channel.coordinates.channel !== "string" ||
        typeof channel.coordinates.thread_ts !== "string" ||
        typeof channel.coordinates.ownerProviderUserId !== "string"
      )
        throw new TRPCError({ code: "NOT_FOUND", message: "Owned DM channel not found" });
      return controlEnvGatedSlackRootPostFault(
        owned.binding.accountIntegrationId,
        `dm-quote:${channel.id}`,
        input.mode === undefined
          ? undefined
          : input.mode === null
            ? null
            : {
                channel: channel.coordinates.channel,
                mode: input.mode,
                matches: async (marker) => {
                  const [row] = await ctx.db
                    .select({
                      op: integrationOutbox,
                      root: integrationInboxDeliveries,
                      inbox: integrationInbox,
                    })
                    .from(integrationOutbox)
                    .innerJoin(
                      integrationInboxDeliveries,
                      eq(integrationInboxDeliveries.id, integrationOutbox.deliveryId),
                    )
                    .innerJoin(
                      integrationInbox,
                      eq(integrationInbox.id, integrationInboxDeliveries.inboxId),
                    )
                    .where(
                      and(
                        eq(integrationOutbox.accountId, project.accountId),
                        eq(integrationOutbox.projectId, project.id),
                        eq(integrationOutbox.idempotencyKey, marker),
                        eq(integrationOutbox.op, "post"),
                        eq(integrationOutbox.status, "sending"),
                        eq(integrationInbox.connectionKey, owned.binding.accountIntegrationId),
                      ),
                    );
                  return Boolean(
                    row &&
                    marker.startsWith("dm-quote:") &&
                    row.root.activationGate?.outboxId === row.op.id &&
                    decisionRoutingOutcome(row.root.decisionState)?.taskId === input.taskId &&
                    row.inbox.actor.providerUserId === channel.coordinates.ownerProviderUserId &&
                    row.op.destination.coordinates.installationId ===
                      owned.binding.accountIntegrationId &&
                    row.op.destination.coordinates.channel === channel.coordinates.channel &&
                    row.op.destination.coordinates.thread_ts === channel.coordinates.thread_ts,
                  );
                },
              },
      );
    }),
};
