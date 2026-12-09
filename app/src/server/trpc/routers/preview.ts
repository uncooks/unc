import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { ulid } from "ulid";
import { withPreviewAgentForUser } from "@/server/preview/access";
import { protectedProcedure, router } from "@/server/trpc/init";
import { resolvePreviewBaseHost, buildPreviewOrigin } from "@/server/preview/host";
import { signPreviewToken, PREVIEW_TOKEN_PARAM } from "@/server/preview/token";
import { previewCoordinator } from "@/server/preview";
import type { PreviewService } from "@/server/preview/host";

const serviceSchema = z.enum(["dev-server", "playwright"]).default("dev-server");

export const previewRouter = router({
  /**
   * Open (or reuse) a preview tunnel for an agent's dev server or playwright
   * dashboard and return a signed one-time URL that the browser can use to
   * open the preview iframe.
   *
   * Steps:
   *  1. Verify the caller is a member of the project owning the agent.
   *  2. Ensure PREVIEW_BASE_HOST is configured.
   *  3. Start the tunnel (or reuse an existing one — idempotent).
   *  4. Mint a short-lived preview session token (bound to agentId + service).
   *  5. Return `{ url: "https://<agentId>[(-playwright)].<base>/?preview_token=<jwt>" }`.
   */
  createSession: protectedProcedure
    .input(
      z.object({
        agentId: z.number().int().positive(),
        service: serviceSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const agentIdStr = String(input.agentId);
      const service: PreviewService = input.service;

      const row = await withPreviewAgentForUser(
        ctx.db,
        input.agentId,
        ctx.session.user.id,
        (_tx, agent) => Promise.resolve(agent),
      );
      if (!resolvePreviewBaseHost())
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Preview not configured — set PREVIEW_BASE_HOST on the control plane",
        });
      if (!row.runtimeId)
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Agent is not assigned to a runtime",
        });
      const sessionId = ulid();
      await previewCoordinator().createViewer(
        agentIdStr,
        service,
        row.runtimeId,
        ctx.session.user.id,
        sessionId,
        (register) =>
          withPreviewAgentForUser(ctx.db, input.agentId, ctx.session.user.id, async () =>
            register(),
          ),
      );
      const previewToken = await signPreviewToken(
        { agentId: agentIdStr, userId: ctx.session.user.id, service },
        "5m",
      );
      return {
        url: `${buildPreviewOrigin(agentIdStr, service)}/?${PREVIEW_TOKEN_PARAM}=${encodeURIComponent(previewToken)}`,
        sessionId,
      };
    }),

  /**
   * Tear down the preview tunnel for an agent+service.
   * No-op if no tunnel is active or the sessionId was already removed.
   */
  closeSession: protectedProcedure
    .input(
      z.object({
        agentId: z.number().int().positive(),
        sessionId: z.string(),
        service: serviceSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const agentIdStr = String(input.agentId);
      const service: PreviewService = input.service;

      await withPreviewAgentForUser(ctx.db, input.agentId, ctx.session.user.id, () =>
        Promise.resolve(),
      );
      await previewCoordinator().closeViewer(
        agentIdStr,
        service,
        input.sessionId,
        ctx.session.user.id,
      );
      return { ok: true };
    }),
});
