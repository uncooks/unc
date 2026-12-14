import { and, eq, isNull } from "drizzle-orm";
import { gitTokenBinding, sealSecret } from "@/lib/sealed-secret";
import type { AppDb } from "@/server/db/client";
import { accountIntegrations } from "@/server/db/schema";
import { brokerFor } from "@/server/kbs/key-broker";
import { getEnvelopeWithIdentity, SECRET_NAMES } from "@/server/kbs/secrets-store";
import type { ResolvedGitCredential } from "./credentials";
import { GitProviderError } from "./errors";
import { getForgeTokenMinter } from "./forge-token-minter";
import { parseGitlabBotConfig } from "./gitlab-bot/config";
import { createForgeUserLookupProvider } from "./provider";

/** Resolve a provider login under one installation's fenced, origin-bound credential. */
export interface IntegrationUserLookupFence {
  id: string;
  accountId: string;
  lifecycleRevision: number;
  accessRevision: number;
}

export async function resolveIntegrationUser(
  db: AppDb,
  expected: IntegrationUserLookupFence,
  login: string,
) {
  const [integration] = await db
    .select()
    .from(accountIntegrations)
    .where(
      and(
        eq(accountIntegrations.id, expected.id),
        eq(accountIntegrations.accountId, expected.accountId),
        eq(accountIntegrations.lifecycleRevision, expected.lifecycleRevision),
        eq(accountIntegrations.accessRevision, expected.accessRevision),
        isNull(accountIntegrations.disabledAt),
      ),
    )
    .limit(1);
  if (
    !integration ||
    (integration.provider !== "github_app" && integration.provider !== "gitlab_bot")
  )
    throw new GitProviderError(
      "Bot lookup requires an active Forge integration",
      null,
      "forbidden",
    );
  const fence = {
    integrationId: integration.id,
    lifecycleRevision: integration.lifecycleRevision,
    accessRevision: integration.accessRevision,
  };
  let host: string;
  let credential: ResolvedGitCredential;
  if (integration.provider === "github_app") {
    if (
      !integration.externalId ||
      !/^[1-9][0-9]*$/.test(integration.externalId) ||
      !Number.isSafeInteger(Number(integration.externalId))
    )
      throw new GitProviderError("GitHub installation identity is invalid", null, "invalid");
    host = "github.com";
    const token = await getForgeTokenMinter().mintInstallationToken(
      Number(integration.externalId),
      { permissions: { metadata: "read" } },
    );
    const key = await (await brokerFor(db, integration.accountId)).publicKey(integration.accountId);
    credential = {
      envelope: await sealSecret(
        key.publicKey,
        key.kid,
        token.token,
        gitTokenBinding(`https://${host}`),
      ),
      authScheme: "github_token",
      principal: "github_app",
      expiresAt: token.expiresAt,
      coverageFence: fence,
      authority: { kind: "app", integrationId: integration.id, coverageFence: fence },
    };
  } else {
    const config = parseGitlabBotConfig(integration.config);
    const stored = await getEnvelopeWithIdentity(db, {
      scope: "account",
      scopeId: integration.id,
      name: SECRET_NAMES.gitlabBotToken,
    });
    if (!config || !stored)
      throw new GitProviderError("GitLab bot credential unavailable", null, "invalid");
    host = config.host;
    credential = {
      envelope: stored.envelope,
      authScheme: "gitlab_private_token",
      principal: "gitlab_bot",
      expiresAt: config.tokenExpiresAt ? new Date(config.tokenExpiresAt) : null,
      coverageFence: fence,
      authority: {
        kind: "bot",
        integrationId: integration.id,
        coverageFence: fence,
        secretId: stored.secretId,
        secretUpdatedAt: stored.secretUpdatedAt,
      },
    };
  }
  return createForgeUserLookupProvider(db, {
    accountId: integration.accountId,
    provider: integration.provider === "github_app" ? "github" : "gitlab",
    host,
    credential,
  }).resolveUser(login);
}
