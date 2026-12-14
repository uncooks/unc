import { and, eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { accountIntegrations, accounts } from "@/server/db/schema";
import { canonicalizeGitlabHost } from "@/server/integrations/gitlab-instance/host";
import { publicProcedure, router } from "@/server/trpc/init";
import { consumeSharedRateLimit } from "@/server/auth/rate-limit-storage";

const SELF_HOSTED_NOT_FOUND = "No self-hosted GitLab is registered for this organization and host";
/** Per client address: enough for a person retrying typos, too few to enumerate (org, host) pairs. */
const SELF_HOSTED_LOOKUP_WINDOW_MS = 60_000;
const SELF_HOSTED_LOOKUP_MAX = 10;

export const authRouter = router({
  resolveSelfHostedGitlab: publicProcedure
    .input(
      z.object({ orgSlug: z.string().trim().min(1).max(256), host: z.string().min(1).max(2048) }),
    )
    .query(async ({ ctx, input }) => {
      // The custom server stamps the socket-derived client address on every request.
      const source = ctx.requestHeaders?.get("x-unc-peer-source") ?? "unknown";
      const limit = await consumeSharedRateLimit(
        `trpc:auth.resolveSelfHostedGitlab|${source}`,
        SELF_HOSTED_LOOKUP_WINDOW_MS,
        SELF_HOSTED_LOOKUP_MAX,
      );
      if (!limit.allowed)
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: `Too many self-hosted GitLab lookups; try again in ${String(Math.max(1, Math.ceil(limit.retryAfterMs / 1000)))} s`,
        });
      let host: string;
      try {
        host = canonicalizeGitlabHost(input.host);
      } catch {
        throw new TRPCError({ code: "NOT_FOUND", message: SELF_HOSTED_NOT_FOUND });
      }
      const [row] = await ctx.db
        .select({ id: accountIntegrations.id })
        .from(accountIntegrations)
        .innerJoin(accounts, eq(accounts.id, accountIntegrations.accountId))
        .where(
          and(
            eq(accounts.slug, input.orgSlug),
            eq(accountIntegrations.provider, "gitlab_instance"),
            eq(accountIntegrations.externalId, host),
          ),
        )
        .limit(1);
      if (!row) throw new TRPCError({ code: "NOT_FOUND", message: SELF_HOSTED_NOT_FOUND });
      return { providerId: `gitlab:${row.id}` };
    }),
});
