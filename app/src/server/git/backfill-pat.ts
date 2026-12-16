import { bindingMatches, gitTokenBinding } from "@/lib/sealed-secret";
import { repositoryCoordinates } from "./repo-url";
import { isDeepStrictEqual } from "node:util";
import { and, eq, sql } from "drizzle-orm";
import {
  accountIntegrations,
  accountIntegrationProjects,
  accountKeys,
  secrets,
} from "@/server/db/schema";
import { gitPatConfigSchema, gitPatCoverageSchema } from "@/server/db/json-types";
import { getEnvelopeWithIdentity, SECRET_NAMES } from "@/server/kbs/secrets-store";
import { digest, legacyPatId, originalPatAuthority } from "./legacy-authority";
import { patSecretTimestamp, verifiedPatCoverage } from "./pat-storage";
import { requireEvidence, type Evidence, type Tx } from "./backfill-evidence";
import type { RemoteHookCredentialWitness } from "./remote-hook-contracts";

export function patProofExpired(
  proof: NonNullable<NonNullable<Evidence["current"]>["pat"]>,
  now: number,
) {
  return [proof.expiresAt, proof.membershipExpiresAt].some(
    (expiry) => expiry != null && Date.parse(expiry) <= now,
  );
}

export async function planPat(
  tx: Tx,
  evidence: Evidence,
  moved: boolean,
  login: string | null,
  email: string | null,
) {
  const { accountId, projectId, current } = evidence;
  const proof = current?.pat;
  if (!current || !proof) {
    requireEvidence(login === null && email === null, "PAT owner without proof", projectId);
    return null;
  }
  const witness = {
    accountId,
    projectId,
    secretId: proof.secretId,
    secretUpdatedAt: new Date(proof.updatedAt).toISOString(),
    provider: current.gitProvider,
    forgeRepoId: current.forgeRepoId,
    repoUrl: current.repoUrl,
  };
  const id = legacyPatId(evidence, witness);
  const source = { scope: "project" as const, scopeId: projectId, name: SECRET_NAMES.gitToken };
  const destination = { scope: "account" as const, scopeId: id, name: SECRET_NAMES.gitPatToken };
  const slot = moved ? destination : source;
  const [row] = await tx
    .select({
      secret: secrets,
      stamp: patSecretTimestamp(),
      created: sql<string>`${secrets.createdAt}::text`,
      keyOwner: accountKeys.accountId,
      status: accountKeys.status,
      retiring: accountKeys.retireRequestedAt,
    })
    .from(secrets)
    .innerJoin(accountKeys, eq(secrets.kid, accountKeys.id))
    .where(
      and(
        eq(secrets.id, proof.secretId),
        eq(secrets.scope, slot.scope),
        eq(secrets.scopeId, slot.scopeId),
        eq(secrets.name, slot.name),
      ),
    );
  requireEvidence(
    row?.secret.accountId === accountId &&
      row.keyOwner === accountId &&
      !row.retiring &&
      (row.status === "active" || row.status === "retiring") &&
      row.stamp === proof.updatedAt,
    "PAT slot, account or generation",
    projectId,
  );
  const { kid, bindPurpose, bindTarget, bindLabel, ciphertext, last4 } = row.secret;
  const sealedDigest = digest([kid, bindPurpose, bindTarget, bindLabel, ciphertext, last4]);
  const stored = await getEnvelopeWithIdentity(tx, slot);
  requireEvidence(
    current.repoUrl.startsWith("https://") &&
      sealedDigest === proof.sealedDigest &&
      stored &&
      bindingMatches(stored.envelope.bind, gitTokenBinding(current.origin)) &&
      (login === null || proof.owner.login === login) &&
      (email === null || proof.owner.email === email) &&
      Date.parse(current.verifiedAt) >= Date.parse(row.stamp) &&
      !patProofExpired(proof, Date.parse(current.verifiedAt)),
    "PAT proof mismatch or expired",
    projectId,
  );
  const config = gitPatConfigSchema.parse({
    provider: current.gitProvider,
    origin: current.origin,
    owner: proof.owner,
    expiresAt: proof.expiresAt,
    refreshSeq: 0,
    verifiedSecret: { id: proof.secretId, updatedAt: row.stamp },
  });
  const grant = { accountId, projectId, accountIntegrationId: id };
  const coverage = gitPatCoverageSchema.parse([
    {
      forgeRepoId: current.forgeRepoId,
      repoUrl: current.repoUrl,
      repoUrlKey: repositoryCoordinates(current.repoUrl).repoUrlKey,
      verifiedAt: current.verifiedAt,
      ...(proof.membershipExpiresAt !== undefined && {
        membershipExpiresAt: proof.membershipExpiresAt,
      }),
    },
  ]);
  const integration = {
    id,
    accountId,
    provider: "git_pat" as const,
    accessMode: "selected_projects" as const,
    displayName: "Migrated project PAT",
    config,
    coverage,
  };
  const [existing] = await tx
    .select()
    .from(accountIntegrations)
    .where(eq(accountIntegrations.id, id));
  if (moved) {
    const grants = await tx
      .select()
      .from(accountIntegrationProjects)
      .where(eq(accountIntegrationProjects.accountIntegrationId, id));
    requireEvidence(
      existing?.accountId === accountId &&
        existing.provider === integration.provider &&
        existing.accessMode === integration.accessMode &&
        existing.displayName === integration.displayName &&
        !existing.disabledAt &&
        !existing.teardownPendingAt &&
        !existing.healthError &&
        existing.lifecycleRevision === 0 &&
        existing.accessRevision === 0 &&
        isDeepStrictEqual(existing.config, config) &&
        isDeepStrictEqual(existing.coverage, coverage) &&
        isDeepStrictEqual(grants, [grant]) &&
        isDeepStrictEqual(await verifiedPatCoverage(tx, accountId, id), coverage) &&
        (await originalPatAuthority(tx, witness)),
      "PAT checkpoint mismatch",
      projectId,
    );
  } else requireEvidence(!existing, "integration collision", projectId);
  const hookWitness: RemoteHookCredentialWitness = {
    kind: "git_pat",
    integrationId: id,
    lifecycleRevision: 0,
    accessRevision: 0,
    slot: { secretId: proof.secretId, updatedAt: row.stamp, kid },
  };
  return {
    hookWitness,
    inventory: digest([integration, grant, sealedDigest, row.created]),
    async write() {
      requireEvidence(!patProofExpired(proof, Date.now()), "PAT expired", projectId);
      await tx.insert(accountIntegrations).values(integration);
      await tx.insert(accountIntegrationProjects).values(grant);
      const [updated] = await tx
        .update(secrets)
        .set(destination)
        .where(
          and(
            eq(secrets.id, proof.secretId),
            eq(secrets.accountId, accountId),
            eq(secrets.scope, source.scope),
            eq(secrets.scopeId, source.scopeId),
            eq(secrets.name, source.name),
            eq(secrets.kid, kid),
            eq(secrets.ciphertext, ciphertext),
            sql`${patSecretTimestamp()}=${row.stamp}`,
          ),
        )
        .returning({ id: secrets.id });
      requireEvidence(updated, "PAT source changed", projectId);
    },
  };
}
