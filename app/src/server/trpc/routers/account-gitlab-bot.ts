import { forgeFailureDetail, forgeFailureReason } from "@/server/engine/chat-failure-copy";
import { and, eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { GITLAB_BOT_NOT_A_BOT_MESSAGE } from "@/lib/gitlab-bot";
import { sealedSecretInputSchema } from "@/lib/sealed-secret";
import type { AppDb } from "@/server/db/client";
import { gitlabBotCoverageEntries } from "@/server/db/json-types";
import { accountIntegrations } from "@/server/db/schema";
import { GitProviderError } from "@/server/git/errors";
import { canonicalGitlabBotHost, parseGitlabBotConfig } from "@/server/git/gitlab-bot/config";
import { loadGitlabBotEnvelope } from "@/server/git/gitlab-bot/coverage";
import { GitlabBotDiagnosticError } from "@/server/git/gitlab-bot/diagnostic-error";
import {
  GitlabNotABotError,
  gitlabHostOps,
  isGitlabTokenRejected,
  unsavedBotCredential,
} from "@/server/git/gitlab-bot/host-ops";
import {
  createGitlabBot,
  GitlabBotError,
  probeUnsavedGitlabBot,
  refreshGitlabBot,
  removeGitlabBot,
} from "@/server/git/gitlab-bot/lifecycle";
import { isRuntimeRequiredError } from "@/server/git/runtime-required";
import { gitlabProjectsCursorSchema } from "@/server/runtime/protocol";
import { assertAdminOfAccount } from "@/server/trpc/access";
import { protectedProcedure, router } from "@/server/trpc/init";

const integrationInput = z.object({ integrationId: z.string().min(1) });
const unsavedInput = z.object({
  accountId: z.string().min(1),
  hostUrl: z.string().min(1).max(2048),
  token: sealedSecretInputSchema,
});

function hostOf(hostUrl: string): string {
  try {
    return canonicalGitlabBotHost(hostUrl);
  } catch {
    throw new TRPCError({ code: "BAD_REQUEST", message: "invalid_gitlab_host" });
  }
}

const BOT_ERRORS = {
  exists: { code: "CONFLICT", message: "gitlab_bot_exists" },
  not_found: { code: "NOT_FOUND", message: "integration_not_found" },
  project_not_in_account: { code: "BAD_REQUEST", message: "project_not_in_account" },
  bot_identity_changed: { code: "PRECONDITION_FAILED", message: "bot_identity_changed" },
  conflict: { code: "CONFLICT", message: "coverage_changed" },
  no_push_access: { code: "BAD_REQUEST", message: "gitlab_bot_no_push_access" },
} as const;

/** One TRPC error per bot failure. GitLab error bodies never reach the browser. */
function toTrpcError(error: Error): Error {
  if (error instanceof TRPCError) return error;
  if (error instanceof GitlabBotError) return new TRPCError(BOT_ERRORS[error.reason]);
  if (error instanceof GitlabNotABotError)
    return new TRPCError({ code: "BAD_REQUEST", message: GITLAB_BOT_NOT_A_BOT_MESSAGE });
  if (isRuntimeRequiredError(error))
    return new TRPCError({ code: "PRECONDITION_FAILED", message: error.message });
  if (error instanceof GitProviderError) {
    const tokenRejected = isGitlabTokenRejected(error);
    const detail = forgeFailureDetail(error);
    const diagnostic =
      detail && (detail.httpStatus !== undefined || detail.providerMessage)
        ? forgeFailureReason({
            ...detail,
            provider: "gitlab",
            cause: "unknown",
            operation: "verify GitLab bot access",
          })
        : undefined;
    return new TRPCError({
      code: tokenRejected ? "BAD_REQUEST" : "PRECONDITION_FAILED",
      message: tokenRejected ? "token_invalid" : "gitlab_unreachable",
      ...(diagnostic ? { cause: new GitlabBotDiagnosticError(diagnostic) } : {}),
    });
  }
  return error;
}

async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw error instanceof Error ? toTrpcError(error) : error;
  }
}

/** The bot row after the caller passes the admin check for its account. */
async function botForAdmin(db: AppDb, userId: string, integrationId: string) {
  const [row] = await db
    .select({
      id: accountIntegrations.id,
      accountId: accountIntegrations.accountId,
      config: accountIntegrations.config,
      coverage: accountIntegrations.coverage,
      lifecycleRevision: accountIntegrations.lifecycleRevision,
      accessRevision: accountIntegrations.accessRevision,
    })
    .from(accountIntegrations)
    .where(
      and(
        eq(accountIntegrations.id, integrationId),
        eq(accountIntegrations.provider, "gitlab_bot"),
      ),
    )
    .limit(1);
  const config = parseGitlabBotConfig(row?.config);
  if (!row || !config) throw new TRPCError({ code: "NOT_FOUND", message: "integration_not_found" });
  await assertAdminOfAccount(db, userId, row.accountId);
  return { ...row, config };
}

export const accountGitlabBotRouter = router({
  /** Identity and direct memberships of an unsaved token. Nothing is stored. */
  probe: protectedProcedure.input(unsavedInput).mutation(async ({ ctx, input }) => {
    await assertAdminOfAccount(ctx.db, ctx.session.user.id, input.accountId);
    const host = hostOf(input.hostUrl);
    const probe = await guarded(() =>
      probeUnsavedGitlabBot(ctx.db, { accountId: input.accountId, host, token: input.token }),
    );
    return { host, ...probe };
  }),

  create: protectedProcedure
    .input(
      unsavedInput.extend({
        access: z.object({
          mode: z.enum(["all_projects", "selected_projects"]),
          projectIds: z.array(z.string().min(1)).max(1000),
        }),
        requirePush: z.boolean().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      const host = hostOf(input.hostUrl);
      const created = await guarded(() =>
        createGitlabBot(ctx.db, {
          accountId: input.accountId,
          userId: ctx.session.user.id,
          host,
          token: input.token,
          access: input.access,
          requirePush: input.requirePush,
        }),
      );
      return { integrationId: created.integrationId };
    }),

  /** Re-reads identity and direct memberships from GitLab. */
  refresh: protectedProcedure.input(integrationInput).mutation(async ({ ctx, input }) => {
    await botForAdmin(ctx.db, ctx.session.user.id, input.integrationId);
    const outcome = await guarded(() =>
      refreshGitlabBot(ctx.db, { integrationId: input.integrationId }),
    );
    if (outcome.kind === "token_invalid")
      throw new TRPCError({ code: "BAD_REQUEST", message: "token_invalid" });
    return { changed: outcome.changed, namespaces: outcome.namespaces };
  }),

  /** Unbinds the bot from unc. Nothing changes on GitLab. */
  remove: protectedProcedure.input(integrationInput).mutation(async ({ ctx, input }) => {
    await botForAdmin(ctx.db, ctx.session.user.id, input.integrationId);
    await guarded(() => removeGitlabBot(ctx.db, input.integrationId));
    return { removed: true };
  }),

  /** Developer+ projects inside the stored coverage, one page per call. */
  listProjects: protectedProcedure
    .input(
      integrationInput.extend({
        cursor: gitlabProjectsCursorSchema.nullish(),
        pageSize: z.number().int().min(1).max(100).nullish(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const row = await botForAdmin(ctx.db, ctx.session.user.id, input.integrationId);
      const coverage = gitlabBotCoverageEntries(row.coverage).map(({ kind, path }) => ({
        kind,
        path,
      }));
      if (coverage.length === 0) return { projects: [], nextCursor: null };
      const envelope = await loadGitlabBotEnvelope(ctx.db, row.id);
      if (!envelope) throw new TRPCError({ code: "NOT_FOUND", message: "integration_not_found" });
      return guarded(() =>
        gitlabHostOps(ctx.db, {
          accountId: row.accountId,
          host: row.config.host,
          credential: {
            ...unsavedBotCredential(envelope),
            coverageFence: {
              integrationId: row.id,
              lifecycleRevision: row.lifecycleRevision,
              accessRevision: row.accessRevision,
            },
          },
        }).projects({ coverage, cursor: input.cursor, pageSize: input.pageSize }),
      );
    }),
});
