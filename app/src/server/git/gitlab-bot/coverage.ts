import { gitlabBotCandidatesSql as candidatesSql } from "../connection-candidates";
export {
  GITLAB_BOT_PROJECT_SPECIFICITY,
  GITLAB_BOT_TOKEN_INVALID,
  gitlabBotMatchPathsSql,
  gitlabBotCoverageEligibleSql,
} from "../connection-candidates";
import { sql } from "drizzle-orm";
import type { SealedEnvelope } from "@/lib/sealed-secret";
import { gitlabBotConfigSchema } from "@/server/db/json-types";
import { accountIntegrations } from "@/server/db/schema";
import type { CoverageSource, ProjectProblemSource } from "@/server/git/connection";
import { effectiveGitRepoUrl } from "@/server/git/repo-url";
import { GitProviderError } from "@/server/git/errors";
import { getEnvelope, getEnvelopeWithIdentity, SECRET_NAMES } from "@/server/kbs/secrets-store";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

/** The bot's sealed token. Only the resolver and the bot writers read it. */
export async function loadGitlabBotEnvelope(
  db: AppDbOrTx,
  integrationId: string,
): Promise<SealedEnvelope | null> {
  return getEnvelope(db, {
    scope: "account",
    scopeId: integrationId,
    name: SECRET_NAMES.gitlabBotToken,
  });
}

export const gitlabBotCoverageSource: CoverageSource = {
  kind: "gitlab_bot",
  candidatesSql,
  async issueCredential(db, candidate) {
    const [row] = await db
      .select({ config: accountIntegrations.config })
      .from(accountIntegrations)
      .where(sql`${accountIntegrations.id} = ${candidate.integrationId}`)
      .limit(1);
    const config = gitlabBotConfigSchema.safeParse(row?.config);
    const stored = await getEnvelopeWithIdentity(db, {
      scope: "account",
      scopeId: candidate.integrationId,
      name: SECRET_NAMES.gitlabBotToken,
    });
    if (!config.success || !stored)
      throw new GitProviderError("GitLab bot credential unavailable", null, "invalid");
    return {
      envelope: stored.envelope,
      authority: {
        kind: "bot",
        integrationId: candidate.integrationId,
        coverageFence: {
          integrationId: candidate.integrationId,
          lifecycleRevision: candidate.lifecycleRevision,
          accessRevision: candidate.accessRevision,
        },
        secretId: stored.secretId,
        secretUpdatedAt: stored.secretUpdatedAt,
      },
      authScheme: "gitlab_private_token",
      principal: "gitlab_bot",
      expiresAt: config.data.tokenExpiresAt ? new Date(config.data.tokenExpiresAt) : null,
      coverageFence: null,
    };
  },
};

/**
 * Canonical host of an effective HTTPS endpoint, as the bot config stores it
 * (lowercase, default port dropped, IPv6 compressed); null for any other form.
 */
export function repoUrlHost(repoUrl: string): string | null {
  try {
    const url = new URL(effectiveGitRepoUrl(repoUrl));
    return url.protocol === "https:" && url.host ? url.host.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Whether a GitLab user id is a bot of the project's account on the repo host,
 * whatever the bot's grants or health. Notes by those users are unc's own.
 */
export async function isAccountGitlabBotUser(
  db: AppDbOrTx,
  input: { accountId: string; host: string; userId: string },
): Promise<boolean> {
  const result = await db.execute<{ found: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM account_integrations
      WHERE provider = 'gitlab_bot'
        AND account_id = ${input.accountId}
        AND config->>'host' = ${input.host}
        AND config->>'botUserId' = ${input.userId}
    ) AS found
  `);
  return result.rows[0]?.found === true;
}

/** Problem code of a stored project a bot covers before its GitLab project id is known. */
export const GITLAB_BOT_REPOSITORY_UNRESOLVED = "gitlab_bot_repository_unresolved";
export const GITLAB_BOT_REPOSITORY_UNRESOLVED_MESSAGE =
  "A GitLab bot covers this repository, but its GitLab project id is not resolved yet.";

/**
 * A stored GitLab project with a bot candidate and no `forgeRepoId` is not
 * ready. The hook reconcile resolves the id through a host lookup on a
 * connected runtime; validation of create, probe and repoint resolves it before the
 * write. Pre-project targets (no project id) never get this problem.
 */
export const gitlabBotUnresolvedProblemSource: ProjectProblemSource = {
  code: GITLAB_BOT_REPOSITORY_UNRESOLVED,
  problemsSql: (target) => sql`SELECT ${GITLAB_BOT_REPOSITORY_UNRESOLVED}::text AS code,
      ${GITLAB_BOT_REPOSITORY_UNRESOLVED_MESSAGE}::text AS message
    WHERE ${target.projectId} IS NOT NULL
      AND ${target.forgeRepoId} IS NULL
      AND ${target.provider} = 'gitlab'
      AND EXISTS (${candidatesSql(target)})`,
};
