import { setCandidateSourcesForTests } from "./connection-candidates";
export { candidatesRelation } from "./connection-candidates";
import { CoverageChangedError } from "./coverage-changed-error";
export { CONNECTION_CHANGED_MESSAGE, CoverageChangedError } from "./coverage-changed-error";
import { githubAppCoverageSource } from "./github-app/coverage-source";
import { sql, type SQL } from "drizzle-orm";
import {
  AMBIGUOUS_COVERAGE_MESSAGE,
  AMBIGUOUS_COVERAGE_PROBLEM,
  formatConnectionLabel,
  NO_CREDENTIAL_MESSAGE,
  NO_CREDENTIAL_PROBLEM,
  type ConnectionLabelParts,
  type CoverageFence,
  type CoverageSourceKind,
} from "@/lib/connection-label";
import { GitProviderError } from "./errors";
import type { GitCredentialIssueInput, ResolvedGitCredential } from "@/server/git/credentials";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { ConnectionTargetSql } from "@/server/git/connection-target";
import { gitlabBotCoverageSource } from "./gitlab-bot/coverage";

export type { ConnectionTargetSql } from "@/server/git/connection-target";
export { coverageIntegrationEligibleSql } from "@/server/git/connection-target";

export interface CoverageCandidate {
  kind: CoverageSourceKind;
  integrationId: string;
  /** Higher wins. Equal top specificity across rows is ambiguous. */
  specificity: number;
  forgeRepoId: string | null;
  labelParts: ConnectionLabelParts;
  lifecycleRevision: number;
  accessRevision: number;
}

export interface CoverageSource {
  kind: CoverageSourceKind;
  /**
   * Correlated subquery returning candidate rows with exactly the columns
   * `integration_id, specificity, forge_repo_id, label_parts, lifecycle_revision,
   * access_revision`. The source applies its own repository match and must
   * apply `coverageIntegrationEligibleSql` to the integration it names.
   */
  candidatesSql(target: ConnectionTargetSql): SQL;
  issueCredential(
    db: AppDbOrTx,
    candidate: CoverageCandidate,
    input: GitCredentialIssueInput,
  ): Promise<ResolvedGitCredential>;
}

const COVERAGE_SOURCES = [
  githubAppCoverageSource,
  gitlabBotCoverageSource,
] satisfies CoverageSource[];
let coverageSourcesForTests: CoverageSource[] | null = null;

export function setCoverageSourcesForTests(sources: CoverageSource[] | null): void {
  if (process.env.NODE_ENV !== "test") throw new Error("Coverage source override is test-only");
  coverageSourcesForTests = sources;
  setCandidateSourcesForTests(sources);
}

export function coverageSource(kind: CoverageSourceKind): CoverageSource {
  const source = (coverageSourcesForTests ?? COVERAGE_SOURCES).find(
    (candidate) => candidate.kind === kind,
  );
  if (!source) throw new GitProviderError(`No ${kind} coverage source is registered`);
  return source;
}

/** Decide native precedence for one attachment. A tie must not fall through to a PAT. */
export function decideConnection(candidates: readonly CoverageCandidate[], hasPat: boolean) {
  const best = Math.max(...candidates.map(({ specificity }) => specificity));
  const top = candidates.filter(({ specificity }) => specificity === best);
  const candidate = top.length === 1 ? (top[0] ?? null) : null;
  const pat = top.length === 0 && hasPat;
  const labelParts: ConnectionLabelParts | null =
    candidate?.labelParts ?? (pat ? { kind: "pat" } : null);
  const problems =
    top.length > 1
      ? [{ code: AMBIGUOUS_COVERAGE_PROBLEM, message: AMBIGUOUS_COVERAGE_MESSAGE }]
      : candidate || pat
        ? []
        : [{ code: NO_CREDENTIAL_PROBLEM, message: NO_CREDENTIAL_MESSAGE }];
  return {
    kind: candidate?.kind ?? (pat ? ("pat" as const) : null),
    integrationId: candidate?.integrationId ?? null,
    label: formatConnectionLabel(labelParts),
    candidate,
    problems,
  };
}

export function candidateFence(candidate: CoverageCandidate): CoverageFence {
  return {
    integrationId: candidate.integrationId,
    lifecycleRevision: candidate.lifecycleRevision,
    accessRevision: candidate.accessRevision,
  };
}

/**
 * Lock the integration a coverage credential came from and require the
 * revisions it was issued under. Callers run it before any `projects` lock in
 * the same transaction: integration, then project, on every path. A null fence
 * (PAT credential, legacy row) skips the check.
 */
export async function assertCoverageFence(
  tx: AppDbOrTx,
  fence: CoverageFence | null | undefined,
): Promise<void> {
  if (!fence) return;
  const result = await tx.execute<{
    lifecycle_revision: number;
    access_revision: number;
    disabled: boolean;
  }>(sql`
    SELECT lifecycle_revision, access_revision, disabled_at IS NOT NULL AS disabled
    FROM account_integrations
    WHERE id = ${fence.integrationId}
    FOR SHARE
  `);
  const row = result.rows[0];
  if (
    !row ||
    row.disabled ||
    row.lifecycle_revision !== fence.lifecycleRevision ||
    row.access_revision !== fence.accessRevision
  )
    throw new CoverageChangedError();
}

/**
 * `assertCoverageFence` over every credential one dispatch carries, ordered by
 * integration id and deduplicated so two dispatches never take the same
 * integration locks in opposite orders. Same placement rule: before any owner
 * or `projects` lock.
 */
export async function assertCoverageFences(
  tx: AppDbOrTx,
  fences: readonly CoverageFence[],
): Promise<void> {
  const ordered = [...fences].sort((a, b) =>
    a.integrationId < b.integrationId ? -1 : a.integrationId > b.integrationId ? 1 : 0,
  );
  for (const [index, fence] of ordered.entries()) {
    const previous = ordered[index - 1];
    if (
      previous?.integrationId === fence.integrationId &&
      previous.lifecycleRevision === fence.lifecycleRevision &&
      previous.accessRevision === fence.accessRevision
    )
      continue;
    await assertCoverageFence(tx, fence);
  }
}
