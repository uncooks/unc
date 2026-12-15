import { visibleIntegrationProvider } from "@/server/integrations/visible-provider";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  COVERAGE_SOURCE_KINDS,
  connectionProblemText,
  UNCOVERED_REPOSITORY_MESSAGE,
  type ConnectionKind,
  type CoverageFence,
} from "@/lib/connection-label";
import type { SealedEnvelope } from "@/lib/sealed-secret";
import { accountIntegrations } from "@/server/db/schema";
import {
  candidateFence,
  coverageSource,
  decideConnection,
  resolveTargetConnection,
  type CoverageCandidate,
  type ProjectConnection,
} from "@/server/git/connection";
import type { GitActor, ResolvedGitCredential } from "@/server/git/credentials";
import { GitProviderError, ProjectRepositoryMismatchError } from "@/server/git/errors";
import { GITLAB_BOT_REPOSITORY_UNRESOLVED, repoUrlHost } from "@/server/git/gitlab-bot/coverage";
import { gitlabHostOps } from "@/server/git/gitlab-bot/host-ops";
import { effectiveGitRepoUrl, parseGitLabRepoUrl } from "@/server/git/repo-url";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

/**
 * The optional `connection` input of probe, create and update. An assertion
 * only: it decides which credential validates the repository and is never
 * persisted. Omitted means the readiness policy decides.
 */
export const connectionInputSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("pat") }),
  z.object({ kind: z.enum(COVERAGE_SOURCE_KINDS), integrationId: z.string().min(1) }),
]);
export type ConnectionInput = z.infer<typeof connectionInputSchema>;

export interface ValidationTarget {
  accountId: string;
  /** NULL before the project exists. */
  projectId: string | null;
  repoUrl: string;
  gitProvider: "github" | "gitlab";
  /** The id already stored for this same repository; kept when nothing names a newer one. */
  forgeRepoId?: string | null;
}

/** The credential one validation attempt runs with: a PAT or an issued credential. */
export type ValidationCredential =
  | { gitToken: SealedEnvelope; credential?: undefined }
  | { gitToken?: undefined; credential: ResolvedGitCredential };

export interface ValidationSelection<T> {
  /** Result of validating a PAT (the new one, else the stored one when it was used). */
  patResult: T | null;
  /** Result of validating the selected credential. */
  result: T;
  automation: { kind: ConnectionKind; integrationId: string | null; fence: CoverageFence | null };
  /**
   * The candidate's id, else the stored id, else the host lookup when a
   * GitLab bot is the target's connection, whichever credential validated.
   */
  forgeRepoId: string | null;
  /** The policy outcome the target gets with this selection's PAT state. */
  connection: ProjectConnection;
}

/**
 * Pick and validate the credential for a repository before any write.
 *
 * - A new PAT is always validated as a PAT first; its result is `patResult`.
 * - `{kind: "pat"}`: the new PAT, else the stored PAT (validated again), else
 *   reject. Sources are never consulted.
 * - `{kind, integrationId}`: that integration's candidate for the target. It
 *   must be a candidate; top specificity is not required.
 * - Omitted: the policy's selected candidate, else the new PAT (its validation
 *   is reused), else the stored PAT, else the both-ways-out error.
 *
 * Every failure throws `GitProviderError`, which callers map to BAD_REQUEST.
 */
export async function selectValidationCredential<T>(
  db: AppDbOrTx,
  target: ValidationTarget,
  input: {
    connection?: ConnectionInput;
    newPat?: SealedEnvelope | null;
    storedPat?: SealedEnvelope | null;
    actor: GitActor;
    operation?: "probe" | "validateCredentials" | "branch_rules";
    fresh?: boolean;
  },
  attempt: (credential: ValidationCredential) => Promise<T>,
): Promise<ValidationSelection<T>> {
  const newPatResult = input.newPat ? await attempt({ gitToken: input.newPat }) : null;
  const {
    connection: coverage,
    candidates,
    problems,
  } = await resolveTargetConnection(
    db,
    { ...target, provider: target.gitProvider, forgeRepoId: target.forgeRepoId ?? null },
    { hasPat: false },
  );
  const known = target.forgeRepoId ?? null;
  const validationRepoId = (result: T): string | null => {
    const parsed = z
      .object({
        repoId: z
          .string()
          .regex(/^[1-9][0-9]*$/)
          .nullish(),
      })
      .safeParse(result);
    return parsed.success ? (parsed.data.repoId ?? null) : null;
  };
  const checkedRepoId = (result: T, expected: string | null): string | null => {
    const observed = validationRepoId(result);
    if (expected !== null && observed !== null && expected !== observed)
      throw new ProjectRepositoryMismatchError();
    return observed;
  };
  const issue = async (candidate: CoverageCandidate): Promise<ResolvedGitCredential> => {
    const issued = await coverageSource(candidate.kind).issueCredential(db, candidate, {
      op: "provider_read",
      actor: input.actor,
      operation: input.operation ?? "validateCredentials",
      fresh: input.fresh,
    });
    return { ...issued, principal: candidate.kind, coverageFence: candidateFence(candidate) };
  };
  /** The id the saved row gets when `selected` is its connection afterwards. */
  const forgeRepoIdFor = async (
    selected: CoverageCandidate | null,
    credential?: ResolvedGitCredential,
  ): Promise<string | null> => {
    if (selected?.forgeRepoId) return selected.forgeRepoId;
    if (known !== null || selected?.kind !== "gitlab_bot") return known;
    return gitlabProjectId(db, target, credential ?? (await issue(selected)));
  };
  const viaPat = async (): Promise<ValidationSelection<T> | null> => {
    const pat = { kind: "pat" as const, integrationId: null, fence: null };
    const decided = decideConnection(candidates, problems, { hasPat: true });
    if (input.newPat && newPatResult !== null) {
      const forgeRepoId =
        validationRepoId(newPatResult) ?? (await forgeRepoIdFor(decided.candidate));
      return {
        patResult: newPatResult,
        result: newPatResult,
        automation: pat,
        forgeRepoId,
        connection: resolvedConnection(decided, forgeRepoId),
      };
    }
    if (!input.storedPat) return null;
    const stored = await attempt({ gitToken: input.storedPat });
    const forgeRepoId = validationRepoId(stored) ?? (await forgeRepoIdFor(decided.candidate));
    return {
      patResult: stored,
      result: stored,
      automation: pat,
      forgeRepoId,
      connection: resolvedConnection(decided, forgeRepoId),
    };
  };
  const viaSource = async (candidate: CoverageCandidate): Promise<ValidationSelection<T>> => {
    const credential = await issue(candidate);
    const fence = candidateFence(candidate);
    const result = await attempt({ credential });
    const expected =
      candidate.forgeRepoId ?? (newPatResult === null ? null : validationRepoId(newPatResult));
    const forgeRepoId =
      checkedRepoId(result, expected) ?? (await forgeRepoIdFor(candidate, credential));
    if (newPatResult !== null) checkedRepoId(newPatResult, forgeRepoId);
    return {
      patResult: newPatResult,
      result,
      automation: { kind: candidate.kind, integrationId: candidate.integrationId, fence },
      forgeRepoId,
      connection: resolvedConnection(coverage, forgeRepoId),
    };
  };

  if (input.connection?.kind === "pat") {
    const selected = await viaPat();
    if (!selected) throw new GitProviderError("Enter a personal access token for this repository.");
    return selected;
  }
  if (input.connection) {
    const asserted = input.connection;
    const candidate = candidates.find(
      (row) => row.kind === asserted.kind && row.integrationId === asserted.integrationId,
    );
    if (!candidate)
      throw new GitProviderError(
        `${await integrationName(db, target.accountId, asserted.integrationId)} does not cover this repository.`,
      );
    return viaSource(candidate);
  }
  if (coverage.candidate) return viaSource(coverage.candidate);
  // Candidates without a selection: ambiguous coverage blocks the repository.
  if (candidates.length > 0) throw new GitProviderError(connectionProblemText(coverage.problems));
  const selected = await viaPat();
  if (!selected) throw new GitProviderError(UNCOVERED_REPOSITORY_MESSAGE);
  return selected;
}

/** The outcome once `forgeRepoId` is saved: the unresolved-repository problem no longer holds. */
function resolvedConnection(
  connection: ProjectConnection,
  forgeRepoId: string | null,
): ProjectConnection {
  if (forgeRepoId === null) return connection;
  const problems = connection.problems.filter(
    (problem) => problem.code !== GITLAB_BOT_REPOSITORY_UNRESOLVED,
  );
  return { ...connection, problems, ready: problems.length === 0 };
}

/**
 * A bot candidate names no repository id. A host lookup on a connected runtime
 * supplies it before any write; without a serving runtime it throws
 * `RuntimeRequiredError` and the caller writes nothing.
 */
export async function gitlabProjectId(
  db: AppDbOrTx,
  target: { accountId: string; repoUrl: string },
  credential: ResolvedGitCredential,
): Promise<string> {
  const repoUrl = effectiveGitRepoUrl(target.repoUrl);
  const { projectPath } = parseGitLabRepoUrl(repoUrl);
  const project = await gitlabHostOps(db, {
    accountId: target.accountId,
    host: repoUrlHost(repoUrl) ?? "",
    credential,
  }).lookup(projectPath);
  return project.id;
}

async function integrationName(
  db: AppDbOrTx,
  accountId: string,
  integrationId: string,
): Promise<string> {
  const [row] = await db
    .select({ displayName: accountIntegrations.displayName })
    .from(accountIntegrations)
    .where(
      and(
        visibleIntegrationProvider(),
        eq(accountIntegrations.id, integrationId),
        eq(accountIntegrations.accountId, accountId),
      ),
    )
    .limit(1);
  return row ? `"${row.displayName}"` : "The selected integration";
}
