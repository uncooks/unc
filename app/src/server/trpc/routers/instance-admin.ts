import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { assertInstanceAdmin, isInstanceAdmin } from "@/server/auth/instance-admin";
import { bumpAuthConfigRevision } from "@/server/auth/auth-config-revision";
import { instanceSettings } from "@/server/db/schema";
import { githubAppEnvOverrideActive, readStoredGithubApp } from "@/server/git/github-app/config";
import {
  buildGithubAppManifest,
  githubAppManifestActionUrl,
  githubAppManifestInputSchema,
  signManifestState,
} from "@/server/git/github-app/manifest";
import { githubAppPublicView } from "@/server/git/github-app/view";
import {
  currentTelemetryEnv,
  telemetryEndpointDisplay,
  telemetryEnvState,
} from "@/server/telemetry/env";
import { readTelemetryState, setTelemetryEnabled } from "@/server/telemetry/settings";
import {
  readPrivateForgeHosts,
  privateForgeHostsInputSchema,
} from "@/server/network/private-forge-host-settings";
import { protectedProcedure, router } from "@/server/trpc/init";

const instanceAdminProcedure = protectedProcedure.use(async ({ ctx, next }) => {
  await assertInstanceAdmin(ctx.db, ctx.session.user);
  return next();
});

function refuseEnvOverride(): void {
  if (githubAppEnvOverrideActive()) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "The GitHub App comes from environment variables",
    });
  }
}

export const instanceAdminRouter = router({
  /** Every signed-in user may ask; the answer only gates navigation. */
  status: protectedProcedure.query(async ({ ctx }) => ({
    isInstanceAdmin: await isInstanceAdmin(ctx.db, ctx.session.user),
  })),

  telemetry: router({
    get: instanceAdminProcedure.query(async ({ ctx }) => {
      const env = currentTelemetryEnv();
      const gate = telemetryEnvState(env);
      const { enabled, lastSentAt } = await readTelemetryState(ctx.db);
      return {
        enabled,
        envDisabledReason: gate.enabled ? null : gate.reason,
        lastSentAt,
        endpoint: telemetryEndpointDisplay(env),
      };
    }),
    setEnabled: instanceAdminProcedure
      .input(z.object({ enabled: z.boolean() }).strict())
      .mutation(async ({ ctx, input }) => {
        await setTelemetryEnabled(ctx.db, input.enabled);
        return { enabled: input.enabled };
      }),
  }),

  privateForgeHosts: router({
    get: instanceAdminProcedure.query(({ ctx }) => readPrivateForgeHosts(ctx.db)),
    set: instanceAdminProcedure
      .input(privateForgeHostsInputSchema)
      .mutation(async ({ ctx, input }) => {
        await ctx.db.transaction(async (tx) => {
          await tx
            .insert(instanceSettings)
            .values({ key: "private_forge_hosts", value: input })
            .onConflictDoUpdate({
              target: instanceSettings.key,
              set: { value: input, updatedAt: new Date() },
            });
          await bumpAuthConfigRevision(tx);
        });
        return { ...input, source: "stored" as const };
      }),
  }),

  githubApp: router({
    get: instanceAdminProcedure.query(({ ctx }) => githubAppPublicView(ctx.db)),

    /** The browser POSTs `manifest` to `actionUrl`; GitHub returns to the manifest callback. */
    startManifest: instanceAdminProcedure
      .input(githubAppManifestInputSchema)
      .mutation(async ({ ctx, input }) => {
        refuseEnvOverride();
        if (await readStoredGithubApp(ctx.db)) {
          throw new TRPCError({ code: "CONFLICT", message: "A GitHub App is already configured" });
        }
        const state = signManifestState(
          { userId: ctx.session.user.id, sessionId: ctx.session.session.id },
          { public: input.public },
        );
        return {
          actionUrl: githubAppManifestActionUrl(input, state),
          manifest: JSON.stringify(buildGithubAppManifest(input)),
        };
      }),

    /** Forgets the stored App. The App itself stays on GitHub. */
    remove: instanceAdminProcedure.mutation(async ({ ctx }) => {
      refuseEnvOverride();
      return ctx.db.transaction(async (tx) => {
        const removed = await tx
          .delete(instanceSettings)
          .where(eq(instanceSettings.key, "github_app"))
          .returning();
        if (removed.length === 1) await bumpAuthConfigRevision(tx);
        return { removed: removed.length === 1 };
      });
    }),
  }),
});
