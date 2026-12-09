import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import { externalIdentities, taskChannels, tasks } from "@/server/db/schema";
import { assertAdminOfAccount, getProjectForUser } from "@/server/trpc/access";
import { loadSlackBindingContext } from "@/server/integrations/slack/access";
import { canViewerSeeTaskChannel } from "@/server/integrations/outbound/channel-read";
import {
  envGatedSlackHumanCanvasFixtureSchema,
  seedEnvGatedSlackHumanCanvas,
  inspectEnvGatedSlackHumanCanvas,
  registerEnvGatedSlackFakeBinding,
} from "@/server/integrations/slack/client";

export const slackHumanCanvasSeedInputSchema = envGatedSlackHumanCanvasFixtureSchema
  .pick({
    projectId: true,
    namespace: true,
    workspaceId: true,
    canvasId: true,
    requesterExternalUserId: true,
    title: true,
    bodyHtml: true,
  })
  .extend({ integrationId: z.string().min(1) })
  .strict();
export const slackHumanCanvasInspectionInputSchema = slackHumanCanvasSeedInputSchema
  .pick({
    projectId: true,
    integrationId: true,
    workspaceId: true,
    canvasId: true,
    namespace: true,
  })
  .strict();
function gate(): void {
  if (!e2eFixturesEnabled() || process.env.UNC_SLACK_FAKE !== "1")
    throw new TRPCError({ code: "FORBIDDEN", message: "Capstone E2E-only endpoint" });
}
async function scope(
  db: AppDb,
  input: z.infer<typeof slackHumanCanvasInspectionInputSchema>,
  userId: string,
) {
  gate();
  const project = await getProjectForUser(db, userId, input.projectId);
  await assertAdminOfAccount(db, userId, project.accountId);
  const context = await loadSlackBindingContext(db, {
    bindingId: input.integrationId,
    projectId: input.projectId,
  });
  if (
    !context ||
    context.project.accountId !== project.accountId ||
    context.integration.externalWorkspaceId !== input.workspaceId ||
    context.integration.teardownPendingAt !== null ||
    context.binding.teardownPendingAt !== null ||
    !/^U[A-Z0-9]{8,12}$/.test(context.integration.botUserId)
  )
    throw new TRPCError({ code: "NOT_FOUND", message: "Fixture integration not found" });
  return { project, context };
}
/** External human object only: production signed ingress must create every app-side row. */
export async function seedSlackHumanCanvasForE2e(
  db: AppDb,
  raw: z.infer<typeof slackHumanCanvasSeedInputSchema>,
  userId: string,
) {
  gate();
  const input = slackHumanCanvasSeedInputSchema.parse(raw);
  const { project, context } = await scope(db, input, userId);
  const [identity] = await db
    .select({ userId: externalIdentities.userId })
    .from(externalIdentities)
    .where(
      and(
        eq(externalIdentities.accountId, project.accountId),
        eq(externalIdentities.provider, "slack"),
        eq(externalIdentities.externalWorkspaceId, input.workspaceId),
        eq(externalIdentities.externalUserId, input.requesterExternalUserId),
        eq(externalIdentities.userId, userId),
      ),
    );
  if (!identity || input.requesterExternalUserId === context.integration.botUserId)
    throw new TRPCError({ code: "NOT_FOUND", message: "Fixture human not found" });
  // No fake access occurs before environment, admin, project/binding/workspace and human identity checks.
  registerEnvGatedSlackFakeBinding(context.binding.id, context.integration.id);
  try {
    return seedEnvGatedSlackHumanCanvas(context.integration.id, {
      accountId: project.accountId,
      projectId: input.projectId,
      bindingId: input.integrationId,
      namespace: input.namespace,
      workspaceId: input.workspaceId,
      canvasId: input.canvasId,
      requesterUserId: userId,
      requesterExternalUserId: input.requesterExternalUserId,
      botUserId: context.integration.botUserId,
      title: input.title,
      bodyHtml: input.bodyHtml,
    });
  } catch {
    throw new TRPCError({ code: "CONFLICT", message: "Human Canvas fixture identity conflicts" });
  }
}
/** Per-object remote evidence, filtered to project channels/current owner and this mapped human. */
export async function inspectSlackHumanCanvasForE2e(
  db: AppDb,
  raw: z.infer<typeof slackHumanCanvasInspectionInputSchema>,
  userId: string,
) {
  gate();
  const input = slackHumanCanvasInspectionInputSchema.parse(raw);
  const { project, context } = await scope(db, input, userId);
  const visibleChannelIds = await db.transaction(async (tx) => {
    const channels = await tx
      .select({ channel: taskChannels })
      .from(taskChannels)
      .innerJoin(tasks, eq(tasks.id, taskChannels.taskId))
      .where(and(eq(tasks.projectId, project.id), eq(taskChannels.provider, "slack")));
    const visible = new Set<string>();
    for (const { channel } of channels) {
      if (
        channel.coordinates.installationId === context.integration.id &&
        typeof channel.coordinates.channel === "string" &&
        (await canViewerSeeTaskChannel(
          tx,
          { accountId: project.accountId, projectId: project.id, userId },
          channel,
        ))
      )
        visible.add(channel.coordinates.channel);
    }
    return visible;
  });
  const identities = await db
    .select({ externalUserId: externalIdentities.externalUserId })
    .from(externalIdentities)
    .where(
      and(
        eq(externalIdentities.accountId, project.accountId),
        eq(externalIdentities.provider, "slack"),
        eq(externalIdentities.externalWorkspaceId, input.workspaceId),
        eq(externalIdentities.userId, userId),
      ),
    );
  const visibleUserIds = new Set(identities.map((identity) => identity.externalUserId));
  registerEnvGatedSlackFakeBinding(context.binding.id, context.integration.id);
  try {
    const evidence = inspectEnvGatedSlackHumanCanvas(context.integration.id, {
      accountId: project.accountId,
      projectId: project.id,
      bindingId: context.binding.id,
      canvasId: input.canvasId,
      namespace: input.namespace,
      requesterUserId: userId,
    });
    if (!evidence) throw new Error("missing");
    const visible = (principal: { kind: "channel" | "user"; id: string }) =>
      principal.kind === "channel"
        ? visibleChannelIds.has(principal.id)
        : visibleUserIds.has(principal.id);
    return {
      ...evidence,
      canvasId: input.canvasId,
      accessCalls: evidence.accessCalls.filter((call) => visible(call.principal)),
      grantedPrincipals: evidence.grantedPrincipals.filter((grant) => visible(grant.principal)),
    };
  } catch {
    throw new TRPCError({ code: "NOT_FOUND", message: "Human Canvas fixture not found" });
  }
}
