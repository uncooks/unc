import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { TRPCError } from "@trpc/server";
import { and, eq, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  externalIdentities,
  integrationInbox,
  integrationInboxDeliveries,
  integrationDeliveryAttachments,
} from "@/server/db/schema";
import { loadSlackBindingContext } from "@/server/integrations/slack/access";
import {
  controlEnvGatedSlackHumanFile,
  registerEnvGatedSlackFakeBinding,
  seedEnvGatedSlackHumanFile,
  slackHumanFileFixtureSchema,
} from "@/server/integrations/slack/client";
import { assertAdminOfAccount, getProjectForUser } from "@/server/trpc/access";
import { protectedProcedure } from "@/server/trpc/init";
import type { AppDb } from "@/server/db/client";

const identity = z.strictObject({
  projectId: z.string().min(1),
  integrationId: z.string().min(1),
  ownerProviderUserId: z.string().regex(/^U[A-Z0-9]{8,12}$/),
});
const fileScope = identity.extend({
  namespace: slackHumanFileFixtureSchema.shape.namespace,
  fileId: slackHumanFileFixtureSchema.shape.fileId,
});
async function scope(db: AppDb, userId: string, input: z.infer<typeof identity>) {
  if (!e2eFixturesEnabled() || process.env.UNC_SLACK_FAKE !== "1")
    throw new TRPCError({ code: "FORBIDDEN", message: "Slack E2E-only fixture" });
  const project = await getProjectForUser(db, userId, input.projectId);
  await assertAdminOfAccount(db, userId, project.accountId);
  const context = await loadSlackBindingContext(db, {
    projectId: project.id,
    bindingId: input.integrationId,
  });
  if (
    !context ||
    context.integration.disabledAt ||
    context.binding.disabledAt ||
    context.integration.teardownPendingAt ||
    context.binding.teardownPendingAt
  )
    throw new TRPCError({ code: "NOT_FOUND", message: "Fixture binding not found" });
  const [mapped] = await db
    .select({ id: externalIdentities.id })
    .from(externalIdentities)
    .where(
      and(
        eq(externalIdentities.accountId, project.accountId),
        eq(externalIdentities.provider, "slack"),
        eq(externalIdentities.externalWorkspaceId, context.integration.externalWorkspaceId),
        eq(externalIdentities.externalUserId, input.ownerProviderUserId),
        eq(externalIdentities.userId, userId),
      ),
    );
  if (!mapped || input.ownerProviderUserId === context.integration.botUserId)
    throw new TRPCError({ code: "NOT_FOUND", message: "Fixture human not found" });
  registerEnvGatedSlackFakeBinding(context.binding.id, context.integration.id);
  return { project, context };
}
export const slackFileE2eProcedures = {
  seedSlackHumanFile: protectedProcedure
    .input(
      fileScope.extend({
        filename: slackHumanFileFixtureSchema.shape.filename,
        text: slackHumanFileFixtureSchema.shape.text,
        hold: z.boolean().default(false),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { context } = await scope(ctx.db, ctx.session.user.id, input);
      try {
        return seedEnvGatedSlackHumanFile(context.integration.id, {
          projectId: input.projectId,
          bindingId: context.binding.id,
          ownerUserId: ctx.session.user.id,
          ownerProviderUserId: input.ownerProviderUserId,
          namespace: input.namespace,
          fileId: input.fileId,
          filename: input.filename,
          text: input.text,
          hold: input.hold,
        });
      } catch {
        throw new TRPCError({ code: "CONFLICT", message: "Human file fixture identity conflict" });
      }
    }),
  slackHumanFileState: protectedProcedure
    .input(
      fileScope.extend({
        release: z.boolean().default(false),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { context } = await scope(ctx.db, ctx.session.user.id, input);
      try {
        return controlEnvGatedSlackHumanFile(
          context.integration.id,
          {
            projectId: input.projectId,
            bindingId: context.binding.id,
            ownerUserId: ctx.session.user.id,
            ownerProviderUserId: input.ownerProviderUserId,
            namespace: input.namespace,
            fileId: input.fileId,
          },
          input.release,
        );
      } catch {
        throw new TRPCError({ code: "NOT_FOUND", message: "Human file fixture not found" });
      }
    }),
  getSlackFilePreparation: protectedProcedure
    .input(
      identity.extend({
        channel: z.string().min(1).max(128),
        messageTs: z.string().min(1).max(64),
      }),
    )
    .query(async ({ ctx, input }) => {
      const { project, context } = await scope(ctx.db, ctx.session.user.id, input);
      const deliveries = await ctx.db
        .select({
          id: integrationInboxDeliveries.id,
          status: integrationInboxDeliveries.status,
          decision: integrationInboxDeliveries.decision,
          taskId: integrationInboxDeliveries.taskId,
        })
        .from(integrationInboxDeliveries)
        .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
        .where(
          and(
            eq(integrationInbox.accountId, project.accountId),
            eq(integrationInbox.provider, "slack"),
            eq(integrationInbox.connectionKey, context.integration.id),
            eq(integrationInbox.subjectKey, `${input.channel}:${input.messageTs}`),
            sql`${integrationInbox.actor}->>'providerUserId' = ${input.ownerProviderUserId}`,
            or(
              eq(integrationInboxDeliveries.createProjectId, project.id),
              eq(integrationInboxDeliveries.destinationProjectId, project.id),
            ),
          ),
        )
        .limit(8);
      const attachments = [];
      for (const delivery of deliveries) {
        const rows = await ctx.db
          .select({
            deliveryId: integrationDeliveryAttachments.deliveryId,
            index: integrationDeliveryAttachments.index,
            status: integrationDeliveryAttachments.status,
            attempts: integrationDeliveryAttachments.attempts,
            attachmentId: integrationDeliveryAttachments.attachmentId,
            lastError: integrationDeliveryAttachments.lastError,
          })
          .from(integrationDeliveryAttachments)
          .where(eq(integrationDeliveryAttachments.deliveryId, delivery.id))
          .limit(10);
        attachments.push(
          ...rows.map((row) => ({
            ...row,
            lastError:
              row.lastError && /^[a-z][a-z0-9_]{0,95}$/.test(row.lastError) ? row.lastError : null,
          })),
        );
      }
      return { deliveries, attachments };
    }),
};
