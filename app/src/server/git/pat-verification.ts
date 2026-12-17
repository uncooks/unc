import { maintenanceRead } from "../runtime/maintenance";
import type { SetupActor } from "./setup-actor";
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
import type { RepositoryObservation } from "@/server/runtime/protocol";
import type { z } from "zod";

export const MAX_GIT_PAT_REPOSITORIES = 50;
const PROBE_CONCURRENCY = 4;
export const GIT_PAT_PROOF_TTL_MS = 120_000;
// Leave room for a final ProviderOp batch (20s provider + 5s ACK) and
// settlement under the existing proof lifetime.
const REFRESH_BATCH_CUTOFF_MS = GIT_PAT_PROOF_TTL_MS - 30_000;

type Repository = ReturnType<typeof repositoryCoordinates>;
type Coverage = z.infer<typeof gitPatCoverageSchema>;
type MembershipObservation = Pick<
  Coverage[number],
  "forgeRepoId" | "repoUrlKey" | "membershipExpiresAt"
>;
type Verification = Extract<
  z.infer<typeof providerOpResultSchemas.verifyGitPatRepository>,
  { ok: true }
>["value"];
type Denial = Exclude<Extract<Verification, { denied: string }>["denied"], "membership_expired">;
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

export function patMembershipExpired(coverage: readonly MembershipObservation[], now: Date) {
  return coverage.some((entry) => patExpired(entry.membershipExpiresAt ?? null, now));
}

export function narrowsPatMembership(stored: string | null | undefined, observed: string): boolean {
  return stored == null || Date.parse(observed) < Date.parse(stored);
}

/** Incomplete proof may narrow retained deadlines but cannot grant or renew coverage. */
export function narrowPatMembershipDeadlines(
  prior: Coverage,
  observed: readonly MembershipObservation[],
): Coverage | null {
  const observedByKey = new Map(observed.map((entry) => [entry.repoUrlKey, entry]));
  const coverage = prior.map((entry) => {
    const observation = observedByKey.get(entry.repoUrlKey);
    const deadline = observation?.membershipExpiresAt;
    if (
      observation?.forgeRepoId !== entry.forgeRepoId ||
      deadline == null ||
      !narrowsPatMembership(entry.membershipExpiresAt, deadline)
    )
      return entry;
    return { ...entry, membershipExpiresAt: deadline };
  });
  return coverage.some((entry, index) => entry !== prior[index]) ? coverage : null;
}

function attestationDenial(repo: Repository, value: RepositoryObservation): Denial | null {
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
    !sameRepositoryUrl(repo.repoUrl, attested.repoUrl, repo.gitProvider)
  )
    return "repository_identity_mismatch";
  return null;
}

type Admission = <T>(read: () => Promise<T>) => Promise<T>;

async function verifyRepository(
  db: AppDb,
  input: {
    accountId: string;
    token: SealedSecretInput;
    setupActor?: SetupActor;
    held?: HeldPath[];
    admit?: Admission;
  },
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
      setupActor: input.setupActor,
    });
    const read = () => provider.verifyGitPatRepository(expectedRepositoryId, !!input.held);
    const result = await (input.admit ? input.admit(read) : read());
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
    if (maintenanceRead()?.kind === "upgrade") throw error;
    return {
      denied:
        error instanceof Error && isRuntimeRequiredError(error)
          ? ("git_pat_runtime_required" as const)
          : ("transient" as const),
    };
  }
}

export interface HeldPath {
  route: string;
  id: string;
  outcome: "success" | "write_denied" | "repository_identity_mismatch";
  deadline: string | null;
}

/** No database transaction spans ProviderOp I/O. Only complete lists produce a proof. */
export async function verifyPatRepositories(
  db: AppDb,
  input: {
    accountId: string;
    token: SealedSecretInput;
    setupActor?: SetupActor;
    gitProvider: GitProvider;
    origin: string;
    repositories: readonly Repository[];
    held?: HeldPath[];
    admit?: Admission;
    retained?: Coverage;
    expected?: { repoUrlKey: string; forgeRepoId: string };
    refresh?: { knownTokenExpiry: string | null };
    start: number;
    verifiedAt: Date;
  },
): Promise<
  | { proof: PatProof; repositoryObservations: RepositoryObservation[] }
  | {
      denied: PatVerificationFailure;
      expiresAt: string | null;
      observedCoverage: MembershipObservation[];
      repositoryObservations: RepositoryObservation[];
    }
> {
  assertRuntimeIoOutsideTransaction("ProviderOp");
  const expectedIds = new Map(input.retained?.map((row) => [row.repoUrlKey, row.forgeRepoId]));
  if (input.expected) expectedIds.set(input.expected.repoUrlKey, input.expected.forgeRepoId);
  const ids = new Set<string>();
  const coverage: Coverage = [];
  const observedCoverage: MembershipObservation[] = [];
  const repositoryObservations: RepositoryObservation[] = [];
  const denials: PatVerificationFailure[] = [];
  let owner: { userId: string; login: string; email: string | null } | undefined;
  let expiresAt: string | null = null;
  const batchCutoffMs = input.refresh ? REFRESH_BATCH_CUTOFF_MS : GIT_PAT_PROOF_TTL_MS;
  for (let offset = 0; offset < input.repositories.length; offset += PROBE_CONCURRENCY) {
    if (performance.now() - input.start >= batchCutoffMs) {
      denials.push("transient");
      break;
    }
    const batch = await Promise.all(
      input.repositories.slice(offset, offset + PROBE_CONCURRENCY).map(async (repo) => ({
        repo,
        result: await verifyRepository(db, input, repo, expectedIds.get(repo.repoUrlKey)),
      })),
    );
    for (const { repo, result } of batch) {
      const expectedId = expectedIds.get(repo.repoUrlKey);
      const observed =
        "denied" in result
          ? "repositoryObservation" in result
            ? result.repositoryObservation
            : undefined
          : result;
      if (observed && !attestationDenial(repo, observed)) {
        const { gitProvider, repoUrl, repoId } = observed;
        repositoryObservations.push({ gitProvider, repoUrl, repoId });
        if (input.held && expectedId) {
          if (
            "denied" in result &&
            gitProvider === "github" &&
            "cutoverExpiresAt" in result &&
            result.cutoverExpiresAt !== undefined &&
            ((result.denied === "write_denied" && repoId === expectedId) ||
              (result.denied === "repository_identity_mismatch" && repoId !== expectedId))
          ) {
            input.held.push({
              route: repo.repoUrl,
              id: repoId,
              outcome: result.denied,
              deadline: result.cutoverExpiresAt,
            });
          }
        }
      }
      if ("denied" in result) {
        if (result.denied !== "membership_expired") {
          denials.push(result.denied);
        } else if (
          repo.gitProvider !== "gitlab" ||
          (expectedId !== undefined && result.repoId !== expectedId)
        ) {
          // A scoped denial cannot supply identity or expiry evidence for another repository.
          denials.push("unverified");
        } else {
          denials.push("git_pat_membership_expired");
          observedCoverage.push({
            forgeRepoId: result.repoId,
            repoUrlKey: repo.repoUrlKey,
            membershipExpiresAt: result.membershipExpiresAt,
          });
        }
        continue;
      }
      const denied =
        attestationDenial(repo, result) ??
        (expectedId !== undefined && result.repoId !== expectedId
          ? "repository_identity_mismatch"
          : null);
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
      if (expectedId === result.repoId)
        input.held?.push({
          route: repo.repoUrl,
          id: result.repoId,
          outcome: "success",
          deadline: earliestPatExpiry(result.expiresAt, result.membershipExpiresAt),
        });
      const observation = {
        forgeRepoId: result.repoId,
        repoUrlKey: repo.repoUrlKey,
        membershipExpiresAt: result.membershipExpiresAt,
      };
      observedCoverage.push(observation);
      coverage.push({
        ...observation,
        repoUrl: repo.repoUrl,
        verifiedAt: input.verifiedAt.toISOString(),
      });
    }
    const tokenExpiredAtSnapshot = patExpired(expiresAt, input.verifiedAt);
    if (tokenExpiredAtSnapshot) denials.push("git_pat_expired");
    // Neither another repository nor a fresh path can repair this token.
    // Keep every observation from the batch that is already in flight.
    if (tokenExpiredAtSnapshot || denials.includes("credential_rejected")) break;
    // A refresh may learn independent losses from later repositories. Only
    // an entirely successful scan can publish or renew coverage.
    if (!input.refresh && denials.length > 0) break;
    if (input.refresh && offset + PROBE_CONCURRENCY < input.repositories.length) {
      const expiry = earliestPatExpiry(input.refresh.knownTokenExpiry, expiresAt);
      // The monotonic estimate only limits scheduling. At settlement the
      // locked database wall clock decides whether the token really expired.
      const estimatedNow = new Date(input.verifiedAt.getTime() + performance.now() - input.start);
      if (patExpired(expiry, estimatedNow)) {
        denials.push("transient");
        break;
      }
    }
  }
  const [denied] = denials.sort((a, b) => denialPriority[b] - denialPriority[a]);
  if (denied) return { denied, expiresAt, observedCoverage, repositoryObservations };
  if (!owner) return { denied: "unverified", expiresAt, observedCoverage, repositoryObservations };
  return {
    repositoryObservations,
    proof: {
      gitProvider: input.gitProvider,
      origin: input.origin,
      owner: { login: owner.login, email: owner.email },
      expiresAt,
      coverage,
    },
  };
}
