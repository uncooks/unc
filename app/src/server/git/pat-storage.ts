import { and, eq, sql } from "drizzle-orm";
import { bindingMatches, gitTokenBinding, type SecretBinding } from "@/lib/sealed-secret";
import { gitPatConfigSchema, gitPatCoverageSchema } from "@/server/db/json-types";
import { accountIntegrations as integrations, secrets } from "@/server/db/schema";
import { SECRET_NAMES } from "@/server/kbs/secret-names";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { repositoryCoordinates } from "./repo-url";

function patOwner(accountId: string, id: string) {
  return and(
    eq(integrations.id, id),
    eq(integrations.accountId, accountId),
    eq(integrations.provider, "git_pat"),
  );
}

export function parsePatConfig(raw: (typeof integrations.$inferSelect)["config"] | undefined) {
  const result = gitPatConfigSchema.safeParse(raw);
  if (!result.success) return null;
  const { provider, origin } = result.data;
  try {
    if (
      gitTokenBinding(origin).target !== origin ||
      (provider === "github"
        ? origin !== "https://github.com"
        : /^(www\.)?github\.com$/.test(new URL(origin).hostname))
    )
      return null;
  } catch {
    return null;
  }
  return result.data;
}

export async function lockPatSlot(
  tx: AppDbOrTx,
  accountId: string,
  id: string,
  bind: SecretBinding,
) {
  const [owner] = await tx
    .select({ config: integrations.config })
    .from(integrations)
    .where(patOwner(accountId, id))
    .for("update");
  const config = parsePatConfig(owner?.config);
  return !!config && bindingMatches(bind, gitTokenBinding(config.origin));
}

/** Keep PostgreSQL microseconds even for secrets transferred from other slots. */
export function patSecretTimestamp() {
  return sql<string>`to_char(${secrets.updatedAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

/** Validates the whole snapshot; not a grant or an operational credential selector. */
export async function verifiedPatCoverage(
  db: AppDbOrTx,
  accountId: string,
  id: string,
  legacyWitness?: { secretId: string; secretUpdatedAt: string },
  slot?: { secretId: string; updatedAt: string; kid: string },
) {
  const [row] = await db
    .select({
      config: integrations.config,
      coverage: integrations.coverage,
      secretId: secrets.id,
      updatedAt: patSecretTimestamp(),
      kid: secrets.kid,
      target: secrets.bindTarget,
    })
    .from(integrations)
    .innerJoin(
      secrets,
      and(
        eq(secrets.accountId, integrations.accountId),
        eq(secrets.scope, "account"),
        eq(secrets.scopeId, integrations.id),
        eq(secrets.name, SECRET_NAMES.gitPatToken),
        eq(secrets.bindPurpose, "git-token"),
        eq(secrets.bindLabel, ""),
      ),
    )
    .where(patOwner(accountId, id));
  if (!row) return [];
  if (
    slot &&
    (slot.secretId !== row.secretId || slot.updatedAt !== row.updatedAt || slot.kid !== row.kid)
  )
    return [];
  // putSealedSecret advances replacements beyond the previous millisecond.
  // Compare the historical millisecond identity and the exact selected slot in one read.
  if (
    legacyWitness &&
    (legacyWitness.secretId !== row.secretId ||
      legacyWitness.secretUpdatedAt !== new Date(row.updatedAt).toISOString())
  )
    return [];
  return parseVerifiedPatCoverage(row);
}

/** Pure validation for readers that obtain the slot and its owner in one snapshot. */
export function parseVerifiedPatCoverage(row: {
  config: (typeof integrations.$inferSelect)["config"];
  coverage: (typeof integrations.$inferSelect)["coverage"];
  secretId: string | null;
  updatedAt: string | null;
  target: string | null;
}) {
  const config = parsePatConfig(row.config);
  if (
    !config?.verifiedSecret ||
    !row.target ||
    config.verifiedSecret.id !== row.secretId ||
    config.verifiedSecret.updatedAt !== row.updatedAt ||
    !bindingMatches(
      { purpose: "git-token", target: row.target, label: "" },
      gitTokenBinding(config.origin),
    )
  )
    return [];
  const coverage = gitPatCoverageSchema.safeParse(row.coverage);
  if (
    !coverage.success ||
    (coverage.data.length !== 1 && coverage.data.some((e) => e.verifiedAt === null))
  )
    return [];
  const ids = new Set<string>(),
    keys = new Set<string>();
  for (const entry of coverage.data) {
    try {
      const repo = repositoryCoordinates(entry.repoUrl);
      if (
        repo.repoUrl !== entry.repoUrl ||
        repo.gitProvider !== config.provider ||
        repo.origin !== config.origin ||
        repo.repoUrlKey !== entry.repoUrlKey ||
        ids.has(entry.forgeRepoId) ||
        keys.has(entry.repoUrlKey)
      )
        return [];
    } catch {
      return [];
    }
    ids.add(entry.forgeRepoId);
    keys.add(entry.repoUrlKey);
  }
  return coverage.data;
}
