import { sql } from "drizzle-orm";
import {
  GITHUB_APP_ADMINISTRATION_READ_REQUIRED,
  GITHUB_APP_ADMINISTRATION_READ_MESSAGE,
  SIGNED_COMMITS_SETTINGS_SUFFIX,
  SIGNED_COMMITS_REQUIRED,
  BRANCH_RULES_UNCHECKED,
  BRANCH_RULES_UNCHECKED_SUFFIX,
} from "@/lib/connection-label";
import type { ProjectProblemSource } from "./connection";

export const signedCommitProblemSource: ProjectProblemSource = {
  code: SIGNED_COMMITS_REQUIRED,
  problemsSql(target) {
    return sql`SELECT ${SIGNED_COMMITS_REQUIRED}::text AS code,
        concat('Branch ', owner.default_branch, ${SIGNED_COMMITS_SETTINGS_SUFFIX}::text) AS message
      FROM project_branch_rules rules
      JOIN projects owner ON owner.id = rules.project_id
      WHERE rules.project_id = ${target.projectId}
        AND rules.repo_url = ${target.repoUrl}
        AND rules.git_provider = ${target.provider}
        AND rules.branch = owner.default_branch
        AND rules.requires_signed_commits = true`;
  },
  warningsSql(target) {
    return sql`SELECT ${BRANCH_RULES_UNCHECKED}::text AS code,
        CASE WHEN rules.read_error = ${GITHUB_APP_ADMINISTRATION_READ_REQUIRED}::text
          THEN ${GITHUB_APP_ADMINISTRATION_READ_MESSAGE}::text
          ELSE concat('Couldn''t read branch rules for ', owner.default_branch, ${BRANCH_RULES_UNCHECKED_SUFFIX}::text)
        END AS message
      FROM project_branch_rules rules
      JOIN projects owner ON owner.id = rules.project_id
      WHERE rules.project_id = ${target.projectId}
        AND rules.repo_url = ${target.repoUrl}
        AND rules.git_provider = ${target.provider}
        AND rules.branch = owner.default_branch
        AND rules.requires_signed_commits IS NULL`;
  },
};
