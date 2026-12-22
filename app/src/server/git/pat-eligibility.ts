import { and, asc, eq, exists, isNull, or, sql } from "drizzle-orm";
import { sealedEnvelopeSchema, type SealedEnvelope } from "@/lib/sealed-secret";
import type { CoverageFence } from "@/lib/connection-label";
import {
  accountIntegrationProjects as grants,
  accountIntegrations as integrations,
  accountKeys,
  accounts,
  projects,
  secrets,
  type GitProvider,
} from "@/server/db/schema";
import { SECRET_NAMES } from "@/server/kbs/secret-names";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { parsePatConfig, parseVerifiedPatCoverage, patSecretTimestamp } from "./pat-storage";

interface PatRowsInput {
  accountId: string;
  integrationId?: string;
  /** Undefined for account inventory, null for pre-project setup. */
  projectId?: string | null;
  includeEnvelope?: true;
  repository?: CandidateTarget;
}

/** One SQL snapshot of owners, slots and project admission. Ciphertext is opt-in. */
export function readPatRows(db: AppDbOrTx, input: PatRowsInput) {
  const { accountId, projectId } = input;
  const liveProject =
    typeof projectId === "string"
      ? exists(
          db
            .select({ id: projects.id })
            .from(projects)
            .where(
              and(
                eq(projects.id, projectId),
                eq(projects.accountId, accountId),
                isNull(projects.canvasDeletionStartedAt),
              ),
            ),
        )
      : undefined;
  const allProjects = eq(integrations.accessMode, "all_projects");
  const projectGrant =
    projectId === undefined
      ? undefined
      : projectId === null
        ? allProjects
        : or(
            allProjects,
            and(
              eq(integrations.accessMode, "selected_projects"),
              exists(
                db
                  .select({ projectId: grants.projectId })
                  .from(grants)
                  .where(
                    and(
                      eq(grants.accountId, accountId),
                      eq(grants.accountIntegrationId, integrations.id),
                      eq(grants.projectId, projectId),
                    ),
                  ),
              ),
            ),
          );
  const repository = input.repository;
  const repositoryMatch =
    repository === undefined
      ? undefined
      : sql`${integrations.config}->>'provider' = ${repository.provider}
          AND ${integrations.config}->>'origin' = ${repository.origin}
          AND ${integrations.coverage} @> ${JSON.stringify([
            repository.forgeRepoId !== undefined
              ? { forgeRepoId: repository.forgeRepoId }
              : { repoUrlKey: repository.repoUrlKey },
          ])}::jsonb`;
  return db
    .select({
      id: integrations.id,
      config: integrations.config,
      coverage: integrations.coverage,
      disabledAt: integrations.disabledAt,
      teardownPendingAt: integrations.teardownPendingAt,
      healthCheckedAt: integrations.healthCheckedAt,
      unhealthy: sql<boolean>`${integrations.healthError} IS NOT NULL`,
      accessMode: integrations.accessMode,
      accessRevision: integrations.accessRevision,
      lifecycleRevision: integrations.lifecycleRevision,
      secretId: secrets.id,
      updatedAt: patSecretTimestamp(),
      target: secrets.bindTarget,
      kid: secrets.kid,
      secretLast4: secrets.last4,
      keyStatus: accountKeys.status,
      retireRequestedAt: accountKeys.retireRequestedAt,
      ciphertext: input.includeEnvelope ? secrets.ciphertext : sql<string | null>`NULL::text`,
      nowMs: sql<number>`extract(epoch from statement_timestamp()) * 1000`.mapWith(Number),
    })
    .from(integrations)
    .innerJoin(accounts, eq(accounts.id, integrations.accountId))
    .leftJoin(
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
    .leftJoin(
      accountKeys,
      and(eq(accountKeys.accountId, integrations.accountId), eq(accountKeys.id, secrets.kid)),
    )
    .where(
      and(
        eq(integrations.accountId, accountId),
        eq(integrations.provider, "git_pat"),
        input.integrationId === undefined ? undefined : eq(integrations.id, input.integrationId),
        isNull(accounts.deletionStartedAt),
        liveProject,
        projectGrant,
        repositoryMatch,
      ),
    )
    .orderBy(asc(integrations.createdAt), asc(integrations.id));
}

type PatRow = Awaited<ReturnType<typeof readPatRows>>[number];
type PatCoverageEntry = ReturnType<typeof parseVerifiedPatCoverage>[number];

export function patMembershipExpired(entry: PatCoverageEntry, nowMs: number): boolean {
  const expiry = entry.membershipExpiresAt;
  return expiry != null && Date.parse(expiry) <= nowMs;
}

function effectiveExpiry(tokenExpiresAt: string | null, entry: PatCoverageEntry): string | null {
  const membershipExpiresAt = entry.membershipExpiresAt ?? null;
  if (tokenExpiresAt === null) return membershipExpiresAt;
  if (membershipExpiresAt === null) return tokenExpiresAt;
  return Date.parse(tokenExpiresAt) <= Date.parse(membershipExpiresAt)
    ? tokenExpiresAt
    : membershipExpiresAt;
}

export type PatSnapshotRow = Pick<
  PatRow,
  | "config"
  | "coverage"
  | "secretId"
  | "updatedAt"
  | "target"
  | "nowMs"
  | "disabledAt"
  | "teardownPendingAt"
  | "keyStatus"
  | "retireRequestedAt"
  | "unhealthy"
>;
export function readPatSnapshot(row: PatSnapshotRow) {
  const config = parsePatConfig(row.config);
  const coverage = parseVerifiedPatCoverage(row);
  const currentMemberships = coverage.filter((entry) => !patMembershipExpired(entry, row.nowMs));
  const membershipStatus = !currentMemberships.length
    ? "membership_expired"
    : currentMemberships.length < coverage.length
      ? "partially_verified"
      : "verified";
  const expiryMs = config?.expiresAt == null ? null : Date.parse(config.expiresAt);
  const validKey =
    !row.retireRequestedAt && (row.keyStatus === "active" || row.keyStatus === "retiring");
  const status =
    row.disabledAt || row.teardownPendingAt
      ? "disabled"
      : expiryMs !== null && expiryMs <= row.nowMs
        ? "expired"
        : row.unhealthy
          ? "unhealthy"
          : !coverage.length || !config?.origin.startsWith("https://") || !validKey
            ? "unverified"
            : membershipStatus;
  const eligibleCoverage =
    status === "verified" || status === "partially_verified" ? currentMemberships : [];
  const undated = coverage.some((e) => e.verifiedAt === null);
  return {
    config,
    coverage,
    eligibleCoverage: undated ? [] : eligibleCoverage,
    originalCoverage: undated ? eligibleCoverage : [],
    status: undated && status === "verified" ? "unverified" : status,
  } as const;
}

interface CandidateScope {
  accountId: string;
  projectId: string | null;
  provider: GitProvider;
  origin: string;
}

type CandidateTarget =
  | (CandidateScope & { forgeRepoId: string; repoUrlKey?: never })
  /** URL discovery is for pre-project setup; pinned remotes require the immutable id. */
  | (Omit<CandidateScope, "projectId"> & {
      projectId: null;
      forgeRepoId?: never;
      repoUrlKey: string;
    });

interface AccountPatCandidate {
  integrationId: string;
  coverage: PatCoverageEntry;
  coverageFence: CoverageFence;
  envelope: SealedEnvelope;
  secretId: string;
  secretUpdatedAt: string;
  expiresAt: string | null;
}

/**
 * @public Internal reader for repository setup and account PAT credential policy.
 * Does not choose a winner or authorize dispatch.
 */
export async function readEligibleAccountPats(db: AppDbOrTx, input: CandidateTarget) {
  if (
    input.projectId !== null &&
    (typeof input.projectId !== "string" ||
      !input.projectId ||
      !/^[1-9][0-9]{0,19}$/.test(input.forgeRepoId))
  )
    return [];
  const rows = await readPatRows(db, {
    accountId: input.accountId,
    projectId: input.projectId,
    includeEnvelope: true,
    repository: input,
  });
  const result: AccountPatCandidate[] = [];
  for (const row of rows) {
    const { config, eligibleCoverage } = readPatSnapshot(row);
    if (
      !config ||
      config.provider !== input.provider ||
      config.origin !== input.origin ||
      !row.ciphertext ||
      !row.target ||
      !row.kid ||
      !row.secretId ||
      !row.updatedAt
    )
      continue;
    const match = eligibleCoverage.find((entry) =>
      input.forgeRepoId !== undefined
        ? entry.forgeRepoId === input.forgeRepoId
        : entry.repoUrlKey === input.repoUrlKey,
    );
    if (!match) continue;
    const [enc, ct, extra] = row.ciphertext.split(".");
    if (extra !== undefined) continue;
    const envelope = sealedEnvelopeSchema.safeParse({
      v: 2,
      kid: row.kid,
      enc,
      ct,
      bind: { purpose: "git-token", target: row.target, label: "" },
    });
    if (!envelope.success) continue;
    result.push({
      integrationId: row.id,
      coverage: match,
      coverageFence: {
        integrationId: row.id,
        lifecycleRevision: row.lifecycleRevision,
        accessRevision: row.accessRevision,
      },
      envelope: envelope.data,
      secretId: row.secretId,
      secretUpdatedAt: row.updatedAt,
      expiresAt: effectiveExpiry(config.expiresAt, match),
    });
  }
  return result;
}
