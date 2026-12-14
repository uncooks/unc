import { candidatesRelation, setCandidateSourcesForTests } from "./connection-candidates";
export { candidatesRelation } from "./connection-candidates";
import { CoverageChangedError } from "./coverage-changed-error";
export { CONNECTION_CHANGED_MESSAGE, CoverageChangedError } from "./coverage-changed-error";
import { signedCommitProblemSource } from "./branch-rule-problems";
import { githubAppCoverageSource } from "./github-app/coverage-source";
import {
  GITLAB_BOT_WEBHOOK_DENIED_MESSAGE,
  GITLAB_BOT_WEBHOOK_DENIED_WARNING,
} from "@/lib/gitlab-bot";
import type { WebhookBotDenied } from "@/server/db/json-types";
import { sql, type SQL } from "drizzle-orm";
import {
  AMBIGUOUS_COVERAGE_MESSAGE,
  AMBIGUOUS_COVERAGE_PROBLEM,
  formatConnectionLabel,
  NO_CREDENTIAL_MESSAGE,
  NO_CREDENTIAL_PROBLEM,
  type ConnectionKind,
  type ConnectionLabelParts,
  type ConnectionProblem,
  type CoverageFence,
  type CoverageSourceKind,
  type ProjectConnectionView,
} from "@/lib/connection-label";
import type { GitProvider } from "@/server/db/schema";
import { GitProviderError } from "@/server/git/errors";
import type { GitCredentialIssueInput, ResolvedGitCredential } from "@/server/git/credentials";
import { SECRET_NAMES, secretExistsSql } from "@/server/kbs/secrets-store";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { ConnectionTargetSql } from "@/server/git/connection-target";
import {
  gitlabBotCoverageSource,
  gitlabBotUnresolvedProblemSource,
} from "@/server/git/gitlab-bot/coverage";

export type { ConnectionTargetSql } from "@/server/git/connection-target";
export { coverageIntegrationEligibleSql } from "@/server/git/connection-target";

/**
 * Repository readiness for projects and repository snapshots.
 *
 * Coverage sources (GitHub App installations, GitLab bots) contribute candidate
 * rows through one SQL relation. One policy picks the credential and lists the
 * blocking problems. It exists twice over the same rows: `connectionReadySql()`
 * for projections and filters, `decideConnection()` for full outcomes. Parity
 * tests in `tests/git/connection.test.ts` keep them equal.
 */

/** Value form of a target, used by the batched loader. */
export interface ConnectionTarget {
  projectId: string | null;
  accountId: string;
  provider: GitProvider;
  repoUrl: string;
  forgeRepoId: string | null;
}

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

/** Blocking project problems that hold regardless of the credential. */
export interface ProjectProblemSource {
  code: string;
  /** Correlated subquery returning rows `code text, message text`. */
  problemsSql(target: ConnectionTargetSql): SQL;
  /** Non-blocking facts projected to the browser alongside readiness problems. */
  warningsSql?(target: ConnectionTargetSql): SQL;
}

const COVERAGE_SOURCES: CoverageSource[] = [githubAppCoverageSource, gitlabBotCoverageSource];
const PROJECT_PROBLEM_SOURCES: ProjectProblemSource[] = [
  gitlabBotUnresolvedProblemSource,
  signedCommitProblemSource,
];
let coverageSourcesForTests: CoverageSource[] | null = null;
let problemSourcesForTests: ProjectProblemSource[] | null = null;

export function setCoverageSourcesForTests(sources: CoverageSource[] | null): void {
  if (process.env.NODE_ENV !== "test") throw new Error("Coverage source override is test-only");
  coverageSourcesForTests = sources;
  setCandidateSourcesForTests(sources);
}

export function setProjectProblemSourcesForTests(sources: ProjectProblemSource[] | null): void {
  if (process.env.NODE_ENV !== "test") throw new Error("Problem source override is test-only");
  problemSourcesForTests = sources;
}

function coverageSources(): readonly CoverageSource[] {
  return coverageSourcesForTests ?? COVERAGE_SOURCES;
}

function problemSources(): readonly ProjectProblemSource[] {
  return problemSourcesForTests ?? PROJECT_PROBLEM_SOURCES;
}

export function coverageSource(kind: CoverageSourceKind): CoverageSource {
  const source = coverageSources().find((candidate) => candidate.kind === kind);
  if (!source) throw new GitProviderError(`No ${kind} coverage source is registered`);
  return source;
}

/** Target expressions for the outer `projects` row of a query. */
export function projectConnectionTargetSql(): ConnectionTargetSql {
  return {
    projectId: sql`projects.id`,
    accountId: sql`projects.account_id`,
    provider: sql`projects.git_provider`,
    repoUrl: sql`projects.repo_url`,
    forgeRepoId: sql`projects.forge_repo_id`,
  };
}

function problemsRelation(target: ConnectionTargetSql): SQL | null {
  const sources = problemSources();
  if (sources.length === 0) return null;
  return sql.join(
    sources.map(
      (source) =>
        sql`SELECT p.code::text AS code, p.message::text AS message FROM (${source.problemsSql(target)}) p`,
    ),
    sql` UNION ALL `,
  );
}

function warningsRelation(target: ConnectionTargetSql): SQL | null {
  const queries = problemSources().flatMap((source) => {
    const warnings = source.warningsSql?.(target);
    return warnings ? [warnings] : [];
  });
  return queries.length > 0 ? sql.join(queries, sql` UNION ALL `) : null;
}

/**
 * The policy in SQL over the outer `projects` row: repository metadata, a
 * selected credential (one top candidate, else the PAT when no candidate
 * exists), and no blocking problem.
 */
export function connectionReadySql() {
  const target = projectConnectionTargetSql();
  const problems = problemsRelation(target);
  const hasPat = secretExistsSql("project", target.projectId, SECRET_NAMES.gitToken);
  const credentialSelected = sql`(SELECT CASE
      WHEN count(*) = 0 THEN ${hasPat}
      ELSE count(*) FILTER (WHERE ranked.rk = 1) = 1
    END
    FROM (
      SELECT rank() OVER (ORDER BY cand.specificity DESC) AS rk
      FROM (${candidatesRelation(target)}) cand
    ) ranked)`;
  return sql<boolean>`(projects.repo_url IS NOT NULL
    AND projects.default_branch IS NOT NULL
    AND projects.git_provider IS NOT NULL
    AND ${credentialSelected}
    ${problems ? sql`AND NOT EXISTS (${problems})` : sql``})`;
}

/** Effective repository identity for the outer project row, from metadata or uniquely selected coverage. */
export function effectiveForgeRepoIdSql() {
  const target = { ...projectConnectionTargetSql(), forgeRepoId: sql`NULL::text` };
  return sql<string | null>`coalesce(nullif(btrim(projects.forge_repo_id), ''), (
    SELECT CASE WHEN count(*) = 1 THEN min(ranked.forge_repo_id) END
    FROM (
      SELECT candidate.forge_repo_id, rank() OVER (ORDER BY candidate.specificity DESC) AS rk
      FROM (${candidatesRelation(target)}) candidate
    ) ranked WHERE ranked.rk = 1
  ))`;
}

export interface ProjectConnection {
  kind: ConnectionKind | null;
  integrationId: string | null;
  labelParts: ConnectionLabelParts | null;
  label: string;
  forgeRepoId: string | null;
  ready: boolean;
  problems: ConnectionProblem[];
  warnings: ConnectionProblem[];
  fence: CoverageFence | null;
  /** The selected source candidate; null for PAT or none. */
  candidate: CoverageCandidate | null;
}

/** The policy in TS over rows produced by `candidatesRelation` and problem sources. */
export function decideConnection(
  candidates: readonly CoverageCandidate[],
  problems: readonly ConnectionProblem[],
  input: { hasPat: boolean; warnings?: ConnectionProblem[] },
): ProjectConnection {
  const top = topCandidates(candidates);
  const ambiguous = top.length >= 2;
  const candidate = top.length === 1 ? (top[0] ?? null) : null;
  const pat = candidates.length === 0 && input.hasPat;
  const blocking: ConnectionProblem[] = [];
  if (ambiguous)
    blocking.push({ code: AMBIGUOUS_COVERAGE_PROBLEM, message: AMBIGUOUS_COVERAGE_MESSAGE });
  else if (!candidate && !pat)
    blocking.push({ code: NO_CREDENTIAL_PROBLEM, message: NO_CREDENTIAL_MESSAGE });
  blocking.push(...problems);
  const labelParts: ConnectionLabelParts | null = candidate
    ? candidate.labelParts
    : pat
      ? { kind: "pat" }
      : null;
  return {
    kind: candidate ? candidate.kind : pat ? "pat" : null,
    integrationId: candidate?.integrationId ?? null,
    labelParts,
    label: formatConnectionLabel(labelParts),
    forgeRepoId: candidate?.forgeRepoId ?? null,
    ready: blocking.length === 0,
    problems: blocking,
    warnings: input.warnings ?? [],
    fence: candidate ? candidateFence(candidate) : null,
    candidate,
  };
}

function topCandidates(candidates: readonly CoverageCandidate[]): CoverageCandidate[] {
  if (candidates.length === 0) return [];
  const max = Math.max(...candidates.map((candidate) => candidate.specificity));
  return candidates.filter((candidate) => candidate.specificity === max);
}

export function candidateFence(candidate: CoverageCandidate): CoverageFence {
  return {
    integrationId: candidate.integrationId,
    lifecycleRevision: candidate.lifecycleRevision,
    accessRevision: candidate.accessRevision,
  };
}

/** The project's hook state that decides connection warnings. */
export interface ConnectionHookState {
  webhookId: string | null;
  webhookBotDenied: WebhookBotDenied | null;
}

/**
 * Browser projection of an outcome: no fence, no candidate internals. A
 * hookless project whose selected bot is denied hook admin at its current
 * revision gets the Maintainer warning.
 */
export function toConnectionView(
  connection: ProjectConnection,
  hook: ConnectionHookState | null = null,
): ProjectConnectionView {
  const fence = connection.kind === "gitlab_bot" ? connection.fence : null;
  const deniedAt = hook?.webhookId === null ? hook.webhookBotDenied : null;
  const denied =
    fence !== null &&
    deniedAt?.integrationId === fence.integrationId &&
    deniedAt.lifecycleRevision === fence.lifecycleRevision;
  return {
    kind: connection.kind,
    integrationId: connection.integrationId,
    label: connection.label,
    ready: connection.ready,
    problems: connection.problems,
    warnings: [
      ...connection.warnings,
      ...(denied
        ? [{ code: GITLAB_BOT_WEBHOOK_DENIED_WARNING, message: GITLAB_BOT_WEBHOOK_DENIED_MESSAGE }]
        : []),
    ],
  };
}

export interface ConnectionInputs {
  candidates: CoverageCandidate[];
  problems: ConnectionProblem[];
  warnings: ConnectionProblem[];
}

/**
 * Candidates and problems for many targets in one query; none when no source is registered.
 * `candidatesOnly` leaves out the problem and warning arms for callers that only need the
 * selected connection.
 */
export async function loadConnectionInputs(
  db: AppDbOrTx,
  targets: readonly ConnectionTarget[],
  options: Readonly<{ candidatesOnly?: boolean }> = {},
): Promise<ConnectionInputs[]> {
  const inputs = targets.map((): ConnectionInputs => ({
    candidates: [],
    problems: [],
    warnings: [],
  }));
  if (targets.length === 0) return inputs;
  const candidatesOnly = options.candidatesOnly === true;
  if (coverageSources().length === 0 && (candidatesOnly || problemSources().length === 0))
    return inputs;
  const values = sql.join(
    targets.map(
      (target, index) =>
        sql`(${index}::int, ${target.projectId}::text, ${target.accountId}::text, ${target.provider}::text, ${target.repoUrl}::text, ${target.forgeRepoId}::text)`,
    ),
    sql`, `,
  );
  const lateral: ConnectionTargetSql = {
    projectId: sql`tg.project_id`,
    accountId: sql`tg.account_id`,
    provider: sql`tg.provider`,
    repoUrl: sql`tg.repo_url`,
    forgeRepoId: sql`tg.forge_repo_id`,
  };
  const problems = candidatesOnly ? null : problemsRelation(lateral);
  const warnings = candidatesOnly ? null : warningsRelation(lateral);
  const result = await db.execute<{
    idx: number;
    row_kind: "candidate" | "problem" | "warning";
    kind: CoverageSourceKind | null;
    integration_id: string | null;
    specificity: number | null;
    forge_repo_id: string | null;
    label_parts: ConnectionLabelParts | string | null;
    lifecycle_revision: number | null;
    access_revision: number | null;
    code: string | null;
    message: string | null;
  }>(sql`
    SELECT tg.idx, x.*
    FROM (VALUES ${values}) AS tg(idx, project_id, account_id, provider, repo_url, forge_repo_id)
    CROSS JOIN LATERAL (
      SELECT 'candidate'::text AS row_kind, cand.kind, cand.integration_id, cand.specificity,
        cand.forge_repo_id, cand.label_parts, cand.lifecycle_revision, cand.access_revision,
        NULL::text AS code, NULL::text AS message
      FROM (${candidatesRelation(lateral)}) cand
      ${
        problems
          ? sql`UNION ALL
      SELECT 'problem'::text, NULL::text, NULL::text, NULL::int, NULL::text, NULL::jsonb,
        NULL::int, NULL::int, prob.code, prob.message
      FROM (${problems}) prob`
          : sql``
      }
      ${
        warnings
          ? sql`UNION ALL
      SELECT 'warning'::text, NULL::text, NULL::text, NULL::int, NULL::text, NULL::jsonb,
        NULL::int, NULL::int, warn.code, warn.message
      FROM (${warnings}) warn`
          : sql``
      }
    ) x
    ORDER BY tg.idx, x.integration_id, x.code
  `);
  for (const row of result.rows) {
    const entry = inputs[row.idx];
    if (!entry) continue;
    if (row.row_kind === "problem" || row.row_kind === "warning") {
      if (row.code && row.message) {
        const list = row.row_kind === "warning" ? entry.warnings : entry.problems;
        list.push({ code: row.code, message: row.message });
      }
      continue;
    }
    if (!row.kind || !row.integration_id || !row.label_parts) continue;
    entry.candidates.push({
      kind: row.kind,
      integrationId: row.integration_id,
      specificity: Number(row.specificity),
      forgeRepoId: row.forge_repo_id,
      labelParts: parseLabelParts(row.label_parts),
      lifecycleRevision: Number(row.lifecycle_revision),
      accessRevision: Number(row.access_revision),
    });
  }
  return inputs;
}

function parseLabelParts(value: ConnectionLabelParts | string): ConnectionLabelParts {
  return (typeof value === "string" ? JSON.parse(value) : value) as ConnectionLabelParts;
}

export interface ConnectionProjectInput {
  id: string;
  accountId: string;
  repoUrl: string | null;
  defaultBranch: string | null;
  gitProvider: GitProvider | null;
  forgeRepoId: string | null;
  hasGitToken: boolean;
}

/** Immutable project metadata takes precedence over the selected connection's coverage identity. */
export async function resolveProjectRepositoryId(
  db: AppDbOrTx,
  project: ConnectionProjectInput,
): Promise<string | null> {
  if (project.forgeRepoId?.trim()) return project.forgeRepoId;
  const [connection] = await selectProjectConnections(db, [{ ...project, forgeRepoId: null }]);
  return connection?.forgeRepoId ?? null;
}

/** One outcome per repository project (null for repo-less ones), in one query. */
export function resolveProjectConnections(
  db: AppDbOrTx,
  projects: readonly ConnectionProjectInput[],
): Promise<(ProjectConnection | null)[]> {
  return decideProjectConnections(db, projects, false);
}

/** The selected connection without readiness problems or warnings. */
export type ProjectConnectionSelection = Omit<ProjectConnection, "ready" | "problems" | "warnings">;

/**
 * The connection `resolveProjectConnections` selects, read without the problem and warning
 * sources: for authority checks that never look at readiness.
 */
export async function selectProjectConnections(
  db: AppDbOrTx,
  projects: readonly ConnectionProjectInput[],
): Promise<(ProjectConnectionSelection | null)[]> {
  return (await decideProjectConnections(db, projects, true)).map(
    (connection): ProjectConnectionSelection | null =>
      connection && {
        kind: connection.kind,
        integrationId: connection.integrationId,
        labelParts: connection.labelParts,
        label: connection.label,
        forgeRepoId: connection.forgeRepoId,
        fence: connection.fence,
        candidate: connection.candidate,
      },
  );
}

async function decideProjectConnections(
  db: AppDbOrTx,
  projects: readonly ConnectionProjectInput[],
  candidatesOnly: boolean,
): Promise<(ProjectConnection | null)[]> {
  const repoProjects = projects.flatMap((project, index) =>
    project.repoUrl && project.defaultBranch && project.gitProvider
      ? [
          {
            index,
            project,
            target: {
              projectId: project.id,
              accountId: project.accountId,
              provider: project.gitProvider,
              repoUrl: project.repoUrl,
              forgeRepoId: project.forgeRepoId,
            },
          },
        ]
      : [],
  );
  const inputs = await loadConnectionInputs(
    db,
    repoProjects.map((entry) => entry.target),
    { candidatesOnly },
  );
  const outcomes: (ProjectConnection | null)[] = projects.map(() => null);
  repoProjects.forEach((entry, position) => {
    const loaded = inputs[position];
    if (!loaded) return;
    outcomes[entry.index] = decideConnection(loaded.candidates, loaded.problems, {
      hasPat: entry.project.hasGitToken,
      warnings: loaded.warnings,
    });
  });
  return outcomes;
}

/** Outcome plus raw candidates for one repository snapshot. */
export async function resolveTargetConnection(
  db: AppDbOrTx,
  target: ConnectionTarget,
  input: { hasPat: boolean },
): Promise<{
  connection: ProjectConnection;
  candidates: CoverageCandidate[];
  problems: ConnectionProblem[];
}> {
  const [loaded = { candidates: [], problems: [], warnings: [] }] = await loadConnectionInputs(db, [
    target,
  ]);
  return {
    connection: decideConnection(loaded.candidates, loaded.problems, {
      ...input,
      warnings: loaded.warnings,
    }),
    candidates: loaded.candidates,
    problems: loaded.problems,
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
