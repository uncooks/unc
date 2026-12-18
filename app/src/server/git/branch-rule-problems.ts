import { and, eq, sql } from "drizzle-orm";
import { projectBranchRules, type GitProvider } from "@/server/db/schema";
import { sameRepositoryUrl } from "./repo-url";
import {
  GITHUB_APP_ADMINISTRATION_READ_REQUIRED,
  GITHUB_APP_ADMINISTRATION_READ_MESSAGE,
  SIGNED_COMMITS_SETTINGS_SUFFIX,
  SIGNED_COMMITS_REQUIRED,
  BRANCH_RULES_UNCHECKED,
  BRANCH_RULES_UNCHECKED_SUFFIX,
  type ConnectionProblem,
} from "@/lib/connection-label";
import type { ProjectProblemSource } from "./connection";
import type { ConnectionTargetSql } from "./connection-target";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

function signedCommitProblemsSql(
  target: Pick<ConnectionTargetSql, "projectId" | "repoUrl" | "provider">,
) {
  return sql`SELECT ${SIGNED_COMMITS_REQUIRED}::text AS code,
        concat('Branch ', owner.default_branch, ${SIGNED_COMMITS_SETTINGS_SUFFIX}::text) AS message
      FROM project_branch_rules rules
      JOIN projects owner ON owner.id = rules.project_id
      WHERE rules.remote_id IS NULL AND rules.project_id = ${target.projectId}
        AND rules.repo_url = ${target.repoUrl}
        AND rules.git_provider = ${target.provider}
        AND rules.branch = owner.default_branch
        AND rules.requires_signed_commits = true`;
}

/** Reads only a matching affirmative rule. The caller owns the project policy barrier. */
export async function readSshSignedCommitProblem(
  db: AppDbOrTx,
  target: { projectId: string; defaultBranch: string } & (
    | { remoteId: string; forgeRepoId: string }
    | { remoteId: null; repoUrl: string; gitProvider: GitProvider }
  ),
): Promise<ConnectionProblem | undefined> {
  const required =
    target.remoteId === null
      ? await hasScalarSignedCommitRule(db, target)
      : await hasRemoteSignedCommitRule(db, target);
  if (!required) return undefined;
  return {
    code: SIGNED_COMMITS_REQUIRED,
    message: `Branch ${target.defaultBranch}${SIGNED_COMMITS_SETTINGS_SUFFIX}`,
  };
}

async function hasRemoteSignedCommitRule(
  db: AppDbOrTx,
  target: { projectId: string; remoteId: string; forgeRepoId: string; defaultBranch: string },
) {
  const [rule] = await db
    .select({ remoteId: projectBranchRules.remoteId })
    .from(projectBranchRules)
    .where(
      and(
        eq(projectBranchRules.projectId, target.projectId),
        eq(projectBranchRules.remoteId, target.remoteId),
        sql`exists(select from project_git_remotes r where r.id=${projectBranchRules.remoteId} and r.forge_repo_id=${target.forgeRepoId})`,
        eq(projectBranchRules.branch, target.defaultBranch),
        eq(projectBranchRules.requiresSignedCommits, true),
      ),
    );
  return rule !== undefined;
}

async function hasScalarSignedCommitRule(
  db: AppDbOrTx,
  target: { projectId: string; repoUrl: string; gitProvider: GitProvider; defaultBranch: string },
) {
  const [rule] = await db
    .select({ repoUrl: projectBranchRules.repoUrl })
    .from(projectBranchRules)
    .where(
      and(
        eq(projectBranchRules.projectId, target.projectId),
        eq(projectBranchRules.gitProvider, target.gitProvider),
        eq(projectBranchRules.branch, target.defaultBranch),
        eq(projectBranchRules.requiresSignedCommits, true),
      ),
    );
  return !!rule && sameRepositoryUrl(rule.repoUrl, target.repoUrl, target.gitProvider);
}

export const signedCommitProblemSource: ProjectProblemSource = {
  code: SIGNED_COMMITS_REQUIRED,
  problemsSql: signedCommitProblemsSql,
  warningsSql(target) {
    return sql`SELECT ${BRANCH_RULES_UNCHECKED}::text AS code,
        CASE WHEN rules.read_error = ${GITHUB_APP_ADMINISTRATION_READ_REQUIRED}::text
          THEN ${GITHUB_APP_ADMINISTRATION_READ_MESSAGE}::text
          ELSE concat('Couldn''t read branch rules for ', owner.default_branch, ${BRANCH_RULES_UNCHECKED_SUFFIX}::text)
        END AS message
      FROM project_branch_rules rules
      JOIN projects owner ON owner.id = rules.project_id
      WHERE rules.remote_id IS NULL AND rules.project_id = ${target.projectId}
        AND rules.repo_url = ${target.repoUrl}
        AND rules.git_provider = ${target.provider}
        AND rules.branch = owner.default_branch
        AND rules.requires_signed_commits IS NULL`;
  },
};
