import { and, eq, sql } from "drizzle-orm";
import { bindingMatches, gitTokenBinding } from "@/lib/sealed-secret";
import { accountIntegrations, accountKeys, projects, secrets } from "@/server/db/schema";
import { gitlabBotConfigSchema, gitlabBotMembershipSchema } from "@/server/db/json-types";
import { getEnvelopeWithIdentity, SECRET_NAMES } from "@/server/kbs/secrets-store";
import { requireEvidence, type Evidence, type Root, type Tx } from "./backfill-evidence";
import { gitlabBotMatchPathsSql } from "./connection-candidates";
import { coverageIntegrationEligibleSql } from "./connection-target";
import { digest, legacyOriginId } from "./legacy-authority";
import {
  type RemoteHookCredentialWitness,
  remoteHookCredentialWitnessSchema,
} from "./remote-hook-contracts";

type Current = NonNullable<Evidence["current"]>;
type BotExpiryCheck = (now: number) => string | null;

function generation(parts: readonly string[]) {
  // A digest-derived UUID keeps independent checkpoints reproducible without storing another mapping.
  const hash = digest(parts);
  const variant = ((Number.parseInt(hash.slice(16, 17), 16) & 3) | 8).toString(16);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-${variant}${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

async function verifyBotRegistrar(
  tx: Tx,
  owner: Pick<Evidence, "accountId" | "projectId">,
  root: Root,
  verifiedAt: string,
  witness: RemoteHookCredentialWitness,
): Promise<BotExpiryCheck> {
  const { integrationId, lifecycleRevision, accessRevision, slot } = witness;
  const { accountId, projectId } = owner;
  const identity = {
    scope: "account" as const,
    scopeId: integrationId,
    name: SECRET_NAMES.gitlabBotToken,
  };
  const [row] = await tx
    .select({
      integration: accountIntegrations,
      keyStatus: accountKeys.status,
      retireRequestedAt: accountKeys.retireRequestedAt,
    })
    .from(accountIntegrations)
    .innerJoin(secrets, and(eq(secrets.id, slot.secretId), eq(secrets.accountId, accountId)))
    .innerJoin(
      accountKeys,
      and(eq(accountKeys.id, secrets.kid), eq(accountKeys.accountId, accountId)),
    )
    .where(
      and(
        eq(accountIntegrations.id, integrationId),
        eq(accountIntegrations.provider, "gitlab_bot"),
        eq(accountIntegrations.lifecycleRevision, lifecycleRevision),
        eq(accountIntegrations.accessRevision, accessRevision),
        eq(secrets.scope, identity.scope),
        eq(secrets.scopeId, identity.scopeId),
        eq(secrets.name, identity.name),
        coverageIntegrationEligibleSql(accountIntegrations, {
          accountId: sql`${accountId}`,
          projectId: sql`${projectId}`,
          provider: sql`${root.gitProvider}`,
          repoUrl: sql`${root.repoUrl}`,
          forgeRepoId: sql`${root.forgeRepoId}`,
        }),
      ),
    );
  requireEvidence(
    row &&
      !row.integration.healthError &&
      !row.integration.teardownPendingAt &&
      !row.retireRequestedAt &&
      (row.keyStatus === "active" || row.keyStatus === "retiring"),
    "unproven hook bot registrar",
    projectId,
  );
  const config = gitlabBotConfigSchema.safeParse(row.integration.config);
  const proofTime = Date.parse(verifiedAt);
  const deadline = (expiry: string | null | undefined) =>
    expiry == null ? Infinity : Date.parse(expiry);
  requireEvidence(
    config.success &&
      config.data.host === new URL(root.origin).host &&
      deadline(config.data.tokenExpiresAt) > proofTime,
    "hook bot registrar host or expiry",
    projectId,
  );
  const paths = await tx.execute<{ kind: string; path: string }>(
    sql`SELECT * FROM (${gitlabBotMatchPathsSql(sql`${root.repoUrl}`)}) hook_match`,
  );
  let membershipDeadline = -Infinity;
  for (const entry of row.integration.coverage ?? []) {
    const membership = gitlabBotMembershipSchema.safeParse(entry);
    if (!membership.success) continue;
    const { kind, path, accessLevel, membershipExpiresAt, projectId: repoId } = membership.data;
    const expiresAt = deadline(membershipExpiresAt);
    if (
      accessLevel >= 40 &&
      expiresAt > proofTime &&
      (kind !== "project" || repoId === root.forgeRepoId) &&
      paths.rows.some((candidate) => candidate.kind === kind && candidate.path === path)
    )
      membershipDeadline = Math.max(membershipDeadline, expiresAt);
  }
  requireEvidence(
    membershipDeadline > proofTime,
    "hook bot registrar does not cover repository",
    projectId,
  );
  const stored = await getEnvelopeWithIdentity(tx, identity, { exactTimestamp: true });
  requireEvidence(
    stored?.secretId === slot.secretId &&
      stored.secretUpdatedAt === slot.updatedAt &&
      stored.envelope.kid === slot.kid &&
      Date.parse(slot.updatedAt) <= Date.parse(verifiedAt) &&
      bindingMatches(stored.envelope.bind, gitTokenBinding(root.repoUrl)),
    "hook bot registrar credential generation",
    projectId,
  );
  const tokenDeadline = deadline(config.data.tokenExpiresAt);
  return (now) => {
    if (now >= tokenDeadline) return "hook bot registrar token expired";
    if (now >= membershipDeadline) return "hook bot registrar membership expired";
    return null;
  };
}

/** Produces the exact installed metadata; never select a replacement hook-admin credential. */
export async function planLegacyHook(
  tx: Tx,
  owner: Pick<Evidence, "accountId" | "projectId">,
  root: Root | null,
  current: Current | null,
  project: Pick<
    typeof projects.$inferSelect,
    "webhookId" | "webhookSecret" | "webhookIntegrationId"
  >,
  pat: RemoteHookCredentialWitness | null,
) {
  const proof = current?.webhook;
  const { projectId } = owner;
  if (project.webhookId === null) {
    requireEvidence(
      !proof && project.webhookSecret === null && project.webhookIntegrationId === null,
      "hook metadata without installed ownership",
      projectId,
    );
    return {
      getBotExpiryBlocker: null,
      metadata: {
        webhookCallbackUrl: null,
        webhookRegistrarKind: null,
        webhookIntegrationId: null,
        webhookCredentialWitness: null,
        webhookInstalledGeneration: null,
      },
    };
  }
  requireEvidence(
    proof && root && root.repoUrl.startsWith("https://") && project.webhookSecret,
    "missing installed hook callback or registrar proof",
    projectId,
  );
  const url = new URL(proof.callback.url);
  // Preserve the registered URL verbatim. It must name this exact legacy route, not a sibling or today's configured host.
  requireEvidence(
    !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      proof.callback.url === `${url.origin}/api/webhooks/${encodeURIComponent(projectId)}`,
    "legacy hook callback mismatch",
    projectId,
  );
  let witness: RemoteHookCredentialWitness;
  let getBotExpiryBlocker: BotExpiryCheck | null = null;
  if (proof.registrar.kind === "git_pat") {
    requireEvidence(
      project.webhookIntegrationId === null && pat,
      "unproven hook PAT registrar",
      projectId,
    );
    witness = pat;
  } else {
    requireEvidence(
      root.gitProvider === "gitlab" &&
        project.webhookIntegrationId === proof.registrar.integrationId,
      "hook bot registrar mismatch",
      projectId,
    );
    getBotExpiryBlocker = await verifyBotRegistrar(
      tx,
      owner,
      root,
      current.verifiedAt,
      proof.registrar,
    );
    witness = proof.registrar;
  }
  return {
    getBotExpiryBlocker,
    metadata: {
      webhookCallbackUrl: proof.callback.url,
      webhookRegistrarKind: witness.kind,
      webhookIntegrationId: witness.integrationId,
      webhookCredentialWitness: remoteHookCredentialWitnessSchema.parse(witness),
      webhookInstalledGeneration: generation([
        "legacy-hook-installed-v1",
        legacyOriginId(owner),
        root.forgeRepoId,
        project.webhookId,
        proof.callback.url,
      ]),
    },
  };
}
