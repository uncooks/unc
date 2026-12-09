import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { and, eq, isNull } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { jsonObjectSchema } from "@/server/trpc/routers/loop-input";
import { projectWebhookDestinations } from "@/server/db/schema";
import { webhookReceiverForE2e } from "@/server/network/webhook-transport";
import { assertAdminOfAccount, getProjectForUser } from "@/server/trpc/access";
import { protectedProcedure } from "@/server/trpc/init";

const scope = z.strictObject({
  projectId: z.string().min(1),
  destinationId: z.uuid(),
  loseNextResult: z.boolean().optional(),
});
/** Observes actual transport arguments; no task, Result, outbox or receipt writes. */
export const webhookReceiverE2eProcedures = {
  webhookReceiver: protectedProcedure.input(scope).mutation(async ({ ctx, input }) => {
    if (!e2eFixturesEnabled())
      throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only fixture" });
    const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
    await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
    const [destination] = await ctx.db
      .select({ url: projectWebhookDestinations.url })
      .from(projectWebhookDestinations)
      .where(
        and(
          eq(projectWebhookDestinations.id, input.destinationId),
          eq(projectWebhookDestinations.projectId, project.id),
          eq(projectWebhookDestinations.accountId, project.accountId),
          isNull(projectWebhookDestinations.deletedAt),
        ),
      );
    if (
      !destination ||
      destination.url !==
        new URL(`https://${project.id}.webhook.e2e.test/${input.destinationId}`).href
    )
      throw new TRPCError({ code: "NOT_FOUND", message: "Fixture destination not found" });
    const evidence = webhookReceiverForE2e(new URL(destination.url), input.loseNextResult);
    return {
      ...evidence,
      calls: evidence.calls.map(({ body, idempotencyKey }) => ({
        idempotencyKey,
        body: jsonObjectSchema.parse(JSON.parse(body)),
      })),
    };
  }),
};
