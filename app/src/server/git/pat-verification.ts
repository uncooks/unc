import { TRPCError } from "@trpc/server";
import {
  bindingMatches,
  gitTokenBinding,
  sealedSecretInputSchema,
  type SealedSecretInput,
} from "@/lib/sealed-secret";
import type { AppDb } from "@/server/db/client";
import { gitPatCoverageSchema } from "@/server/db/json-types";
import type { GitProvider } from "@/server/db/schema";
import { assertRuntimeIoOutsideTransaction } from "@/server/db/transaction-scope";
import { providerOpResultSchemas } from "@/server/runtime/protocol";
import { createGitProviderForSnapshot } from "./provider";
import { repositoryCoordinates, sameRepositoryUrl } from "./repo-url";
import { isRuntimeRequiredError } from "./runtime-required";
import type { z } from "zod";

export const MAX_GIT_PAT_REPOSITORIES = 50;
const PROBE_CONCURRENCY = 4;
export const GIT_PAT_PROOF_TTL_MS = 120_000;

type Repository = ReturnType<typeof repositoryCoordinates>;
type Coverage = z.infer<typeof gitPatCoverageSchema>;
type Verification = Extract<
  z.infer<typeof providerOpResultSchemas.verifyGitPatRepository>,
  { ok: true }
>["value"];
type Denial = Extract<Verification, { denied: string }>["denied"];
export type PatVerificationFailure =
  | Denial
  | "git_pat_runtime_required"
  | "git_pat_expired"
  | "git_pat_membership_expired";

const denialPriority = {
  transient: 0,
  git_pat_runtime_required: 1,
  unverified: 2,
  git_pat_membership_expired: 3,
  public_write_unverified: 4,
  write_denied: 5,
  repository_identity_mismatch: 6,
  credential_rejected: 7,
  git_pat_expired: 8,
} satisfies Record<PatVerificationFailure, number>;

export function patVerificationAffectsHealth(denied: PatVerificationFailure) {
  return denialPriority[denied] >= denialPriority.public_write_unverified;
}

export interface PatProof {
  gitProvider: GitProvider;
  origin: string;
  owner: { login: string; email: string | null };
  expiresAt: string | null;
  coverage: Coverage;
}

export function requirePatRepositories(
  gitProvider: GitProvider,
  repoUrls: readonly string[],
  origin?: string,
): { repositories: Repository[]; origin: string } {
  const invalid = () =>
    new TRPCError({ code: "BAD_REQUEST", message: "git_pat_invalid_repositories" });
  if (!repoUrls.length || repoUrls.length > MAX_GIT_PAT_REPOSITORIES) throw invalid();
  const keys = new Set<string>();
  const repositories = repoUrls.map((url) => {
    let repo: Repository;
    try {
      repo = repositoryCoordinates(url);
    } catch {
      throw invalid();
    }
    origin ??= repo.origin;
    if (
      !repo.repoUrl.startsWith("https://") ||
      repo.gitProvider !== gitProvider ||
      repo.origin !== origin ||
      keys.has(repo.repoUrlKey)
    )
      throw invalid();
    keys.add(repo.repoUrlKey);
    return repo;
  });
  if (origin === undefined) throw invalid();
  return { repositories, origin };
}

export function requirePatToken(input: SealedSecretInput, origin: string): SealedSecretInput {
  const token = sealedSecretInputSchema.safeParse(input);
  if (!token.success || !bindingMatches(token.data.envelope.bind, gitTokenBinding(origin)))
    throw new TRPCError({ code: "BAD_REQUEST", message: "git_pat_invalid_token" });
  return token.data;
}

export function earliestPatExpiry(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return Date.parse(a) <= Date.parse(b) ? a : b;
}

export function patExpired(expiry: string | null, now: Date): boolean {
  return expiry !== null && Date.parse(expiry) <= now.getTime();
}

export function patMembershipExpired(coverage: Coverage, now: Date) {
  return coverage.some((entry) => patExpired(entry.membershipExpiresAt ?? null, now));
}

/** Incomplete proof may narrow retained deadlines but cannot grant or renew coverage. */
export function narrowPatMembershipDeadlines(prior: Coverage, observed: Coverage): Coverage | null {
  const observedByKey = new Map(observed.map((entry) => [entry.repoUrlKey, entry]));
  const coverage = prior.map((entry) => {
    const observation = observedByKey.get(entry.repoUrlKey);
    const deadline = observation?.membershipExpiresAt;
    if (
      observation?.forgeRepoId !== entry.forgeRepoId ||
      deadline == null ||
      (entry.membershipExpiresAt != null &&
        Date.parse(deadline) >= Date.parse(entry.membershipExpiresAt))
    )
      return entry;
    return { ...entry, membershipExpiresAt: deadline };
  });
  return coverage.some((entry, index) => entry !== prior[index]) ? coverage : null;
}

function attestationDenial(
  repo: Repository,
  value: Exclude<Verification, { denied: string }>,
  expected: string | undefined,
): Denial | null {
  let attested: Repository;
  try {
    attested = repositoryCoordinates(value.repoUrl);
  } catch {
    return "unverified";
  }
  if (
    value.gitProvider !== repo.gitProvider ||
    attested.gitProvider !== repo.gitProvider ||
    attested.origin !== repo.origin ||
    attested.repoUrlKey !== repo.repoUrlKey ||
    !sameRepositoryUrl(repo.repoUrl, attested.repoUrl, repo.gitProvider) ||
    (expected !== undefined && expected !== value.repoId)
  )
    return "repository_identity_mismatch";
  return null;
}

async function verifyRepository(
  db: AppDb,
  input: { accountId: string; token: SealedSecretInput },
  repo: Repository,
  expectedRepositoryId: string | undefined,
) {
  try {
    const provider = await createGitProviderForSnapshot(db, {
      accountId: input.accountId,
      provider: repo.gitProvider,
      repoUrl: repo.repoUrl,
      envelope: input.token.envelope,
      actor: null,
    });
    const result = await provider.verifyGitPatRepository(expectedRepositoryId);
    // Do not turn malformed replies or outer command failures into evidence
    // of permission loss.
    const decoded = providerOpResultSchemas.verifyGitPatRepository.safeParse({
      ok: true,
      value: result,
    });
    return decoded.success && decoded.data.ok
      ? decoded.data.value
      : ({ denied: "unverified" } as const);
  } catch (error) {
    return {
      denied:
        error instanceof Error && isRuntimeRequiredError(error)
          ? ("git_pat_runtime_required" as const)
          : ("transient" as const),
    };
  }
}

/** No database transaction spans ProviderOp I/O. Only complete lists produce a proof. */
export async function verifyPatRepositories(
  db: AppDb,
  input: {
    accountId: string;
    token: SealedSecretInput;
    gitProvider: GitProvider;
    origin: string;
    repositories: readonly Repository[];
    retained?: Coverage;
    start: number;
    verifiedAt: Date;
  },
): Promise<
  | { proof: PatProof }
  | {
      denied: PatVerificationFailure;
      expiresAt: string | null;
      observedCoverage: Coverage;
    }
> {
  assertRuntimeIoOutsideTransaction("ProviderOp");
  const expectedIds = new Map(input.retained?.map((row) => [row.repoUrlKey, row.forgeRepoId]));
  const ids = new Set<string>();
  const coverage: Coverage = [];
  let owner: { userId: string; login: string; email: string | null } | undefined;
  let expiresAt: string | null = null;
  for (let offset = 0; offset < input.repositories.length; offset += PROBE_CONCURRENCY) {
    if (performance.now() - input.start >= GIT_PAT_PROOF_TTL_MS)
      return { denied: "transient", expiresAt, observedCoverage: coverage };
    const batch = await Promise.all(
      input.repositories.slice(offset, offset + PROBE_CONCURRENCY).map(async (repo) => ({
        repo,
        result: await verifyRepository(db, input, repo, expectedIds.get(repo.repoUrlKey)),
      })),
    );
    // A completed batch can observe a definitive loss and an inconclusive
    // response together. Only the strongest evidence may drive settlement.
    const denials: PatVerificationFailure[] = [];
    for (const { repo, result } of batch) {
      if ("denied" in result) {
        denials.push(result.denied);
        continue;
      }
      const denied = attestationDenial(repo, result, expectedIds.get(repo.repoUrlKey));
      if (denied) {
        denials.push(denied);
        continue;
      }
      if (owner !== undefined && owner.userId !== result.owner.userId) {
        denials.push("unverified");
        continue;
      }
      owner ??= result.owner;
      expiresAt = earliestPatExpiry(expiresAt, result.expiresAt);
      if (ids.has(result.repoId)) {
        denials.push("unverified");
        continue;
      }
      ids.add(result.repoId);
      coverage.push({
        forgeRepoId: result.repoId,
        repoUrl: repo.repoUrl,
        repoUrlKey: repo.repoUrlKey,
        verifiedAt: input.verifiedAt.toISOString(),
        membershipExpiresAt: result.membershipExpiresAt,
      });
    }
    if (patExpired(expiresAt, input.verifiedAt))
      return { denied: "git_pat_expired", expiresAt, observedCoverage: coverage };
    const [denied] = denials.sort((a, b) => denialPriority[b] - denialPriority[a]);
    if (denied) return { denied, expiresAt, observedCoverage: coverage };
  }
  if (!owner) return { denied: "unverified", expiresAt, observedCoverage: coverage };
  return {
    proof: {
      gitProvider: input.gitProvider,
      origin: input.origin,
      owner: { login: owner.login, email: owner.email },
      expiresAt,
      coverage,
    },
  };
}
