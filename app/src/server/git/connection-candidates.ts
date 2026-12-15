import { sql, type SQL } from "drizzle-orm";
import { accountIntegrations } from "@/server/db/schema";
import type { CoverageSourceKind } from "@/lib/connection-label";
import { coverageIntegrationEligibleSql, type ConnectionTargetSql } from "./connection-target";

interface CandidateSource {
  kind: CoverageSourceKind;
  candidatesSql(target: ConnectionTargetSql): SQL;
}
let candidateSourcesForTests: readonly CandidateSource[] | null = null;
export function setCandidateSourcesForTests(sources: readonly CandidateSource[] | null): void {
  if (process.env.NODE_ENV !== "test") throw new Error("Coverage source override is test-only");
  candidateSourcesForTests = sources;
}
/** Installed, not suspended and last sync succeeded. Anything else covers nothing. */
export function githubAppCoverageEligibleSql(): SQL {
  return sql`${accountIntegrations.provider} = 'github_app'
    AND ${accountIntegrations.disabledAt} IS NULL
    AND ${accountIntegrations.config}->>'suspendedAt' IS NULL
    AND ${accountIntegrations.healthError} IS NULL`;
}

/** Rank of a project-level match. Group matches rank by their depth, always lower. */
export const GITLAB_BOT_PROJECT_SPECIFICITY = 10_000;

/** `healthError` of a bot whose token GitLab rejected. It covers nothing until a refresh succeeds. */
export const GITLAB_BOT_TOKEN_INVALID = "token_invalid";

/**
 * Lowercase host of an https repository URL, as the bot config stores it:
 * the authority with an explicit default `:443` dropped. Matches
 * `canonicalizeGitlabHost` and `canonicalRepoUrl` for every stored row.
 */
function repoHostSql(repoUrl: SQL): SQL {
  return sql`regexp_replace(lower(substring(${repoUrl} from '^https?://([^/?#@]+)/')), ':443$', '')`;
}

/** Lowercase project path of a repository URL: no leading slash, `.git` or trailing slash. */
function repoPathSql(repoUrl: SQL): SQL {
  return sql`lower(regexp_replace(regexp_replace(${repoUrl}, '^https?://[^/]+/+', ''), '(\\.git)?/*$', '', 'i'))`;
}

/**
 * A path only GitLab path characters spell, with no `.` or `..` segment. Any
 * other stored URL (a dot segment, percent-encoding, query, empty segment)
 * would be rewritten by the runtime's URL parser into a different repository,
 * so it gets no bot candidate. `canonicalRepoUrl` refuses those on input.
 */
const CANONICAL_PATH = "^[a-z0-9_.][a-z0-9_.-]*(/[a-z0-9_.][a-z0-9_.-]*)*$";
const DOT_SEGMENT = "(^|/)[.]{1,2}(/|$)";

/**
 * The repository's own path and every ancestor group path, one row each:
 * `kind`, `path`, `rank`. A project path ranks above any group; groups rank by
 * depth. At most the path depth rows.
 */
export function gitlabBotMatchPathsSql(repoUrl: SQL): SQL {
  return sql`SELECT m.kind, m.path, m.rank
      FROM (SELECT ${repoPathSql(repoUrl)} AS path) rp
      CROSS JOIN LATERAL (
        SELECT 'project'::text AS kind, rp.path AS path, ${GITLAB_BOT_PROJECT_SPECIFICITY}::int AS rank
        UNION ALL
        SELECT 'group'::text, array_to_string((string_to_array(rp.path, '/'))[1:n], '/'), n
          FROM generate_series(1, cardinality(string_to_array(rp.path, '/')) - 1) n
      ) m
      WHERE rp.path ~ ${CANONICAL_PATH} AND rp.path !~ ${DOT_SEGMENT}`;
}

/** Not disabled, token accepted at the last check, and not past its expiry. */
export function gitlabBotCoverageEligibleSql(alias = sql.raw("ai")): SQL {
  return sql`${alias}.provider = 'gitlab_bot'
    AND ${alias}.disabled_at IS NULL
    AND ${alias}.health_error IS NULL
    AND (${alias}.config->>'tokenExpiresAt' IS NULL
      OR (${alias}.config->>'tokenExpiresAt')::date > current_date)`;
}

/**
 * One exact-containment probe of `coverage` per match path, each served by
 * `account_integrations_coverage_gin`; the stored coverage arrays are never
 * expanded. The deepest match per bot is its candidate.
 */
export function gitlabBotCandidatesSql(target: ConnectionTargetSql, allMatches = false): SQL {
  return sql`SELECT ${allMatches ? sql`` : sql`DISTINCT ON (bot.id)`} bot.id AS integration_id, m.rank AS specificity,
      NULL::text AS forge_repo_id,
      jsonb_build_object('kind', 'gitlab_bot', 'login', bot.config->>'botLogin',
        'namespaceKind', m.kind, 'path', m.path) AS label_parts,
      bot.lifecycle_revision, bot.access_revision
    FROM (${gitlabBotMatchPathsSql(target.repoUrl)}) m
    JOIN account_integrations bot
      ON bot.coverage @> jsonb_build_array(jsonb_build_object('kind', m.kind, 'path', m.path))
    WHERE ${target.provider} = 'gitlab'
      AND bot.config->>'host' = ${repoHostSql(target.repoUrl)}
      AND ${gitlabBotCoverageEligibleSql(sql.raw("bot"))}
      AND ${coverageIntegrationEligibleSql(
        {
          id: sql`bot.id`,
          accountId: sql`bot.account_id`,
          disabledAt: sql`bot.disabled_at`,
          accessMode: sql`bot.access_mode`,
        },
        target,
      )}
    ORDER BY bot.id, m.rank DESC`;
}

export function githubAppCandidatesSql(target: ConnectionTargetSql): SQL {
  // Containment uses the GIN index before extracting the single matched entry.
  const repoKey = sql`lower(regexp_replace(regexp_replace(
      ${target.repoUrl}, '^https?://(www[.])?github[.]com(:443)?/', '', 'i'), '[.]git/?$|/$', '', 'i'))`;
  const match = sql`(
      (${target.forgeRepoId} IS NOT NULL AND ${accountIntegrations.coverage} @> jsonb_build_array(jsonb_build_object('repoId', ${target.forgeRepoId})))
      OR (${target.forgeRepoId} IS NULL AND ${accountIntegrations.coverage} @> jsonb_build_array(jsonb_build_object('key', ${repoKey})))
    )`;
  return sql`SELECT ${accountIntegrations.id} AS integration_id, 1 AS specificity,
      (SELECT entry->>'repoId' FROM jsonb_array_elements(${accountIntegrations.coverage}) entry
        WHERE CASE WHEN ${target.forgeRepoId} IS NOT NULL
          THEN entry->>'repoId' = ${target.forgeRepoId}
          ELSE entry->>'key' = ${repoKey} END
        ORDER BY entry->>'repoId' LIMIT 1) AS forge_repo_id,
      jsonb_build_object('kind', 'github_app', 'account', ${accountIntegrations.config}->>'targetLogin') AS label_parts,
      ${accountIntegrations.lifecycleRevision} AS lifecycle_revision,
      ${accountIntegrations.accessRevision} AS access_revision
      FROM ${accountIntegrations}
      WHERE ${target.provider} = 'github'
        AND ${target.repoUrl} ~* '^https?://(www[.])?github[.]com(:443)?/[a-z0-9_.-]+/[a-z0-9_.-]+/?$'
        AND ${githubAppCoverageEligibleSql()}
        AND ${coverageIntegrationEligibleSql(accountIntegrations, target)}
        AND ${match}`;
}

const defaultCandidateSources: readonly CandidateSource[] = [
  { kind: "github_app", candidatesSql: githubAppCandidatesSql },
  { kind: "gitlab_bot", candidatesSql: gitlabBotCandidatesSql },
];

const EMPTY_CANDIDATES = sql`SELECT NULL::text AS kind, NULL::text AS integration_id,
  NULL::int AS specificity, NULL::text AS forge_repo_id, NULL::jsonb AS label_parts,
  NULL::int AS lifecycle_revision, NULL::int AS access_revision WHERE false`;

/** UNION ALL of every source's candidates, tagged with the source kind. */
export function candidatesRelation(target: ConnectionTargetSql): SQL {
  const sources = candidateSourcesForTests ?? defaultCandidateSources;
  if (sources.length === 0) return EMPTY_CANDIDATES;
  return sql.join(
    sources.map(
      (source) => sql`SELECT ${source.kind}::text AS kind, c.integration_id::text AS integration_id,
        c.specificity::int AS specificity, c.forge_repo_id::text AS forge_repo_id,
        c.label_parts::jsonb AS label_parts, c.lifecycle_revision::int AS lifecycle_revision,
        c.access_revision::int AS access_revision
        FROM (${source.candidatesSql(target)}) c`,
    ),
    sql` UNION ALL `,
  );
}

/** @public DB-only identity selection; ambiguity never falls back to a PAT. */
export function selectedCredentialRelation(
  target: ConnectionTargetSql,
  options: { forcePat?: boolean | SQL; preferPat?: boolean | SQL; identityOnly?: boolean } = {},
): SQL {
  if (options.identityOnly)
    return sql`WITH candidates AS (SELECT kind,integration_id,specificity FROM (${candidatesRelation(target)}) source),
    ranked AS (SELECT *, rank() OVER (ORDER BY specificity DESC) AS rank FROM candidates),
    selected AS (SELECT kind,integration_id FROM ranked WHERE rank = 1 AND (SELECT count(*) FROM ranked WHERE rank = 1) = 1),
    pat AS (SELECT id::text AS secret_id FROM secrets WHERE account_id = ${target.accountId}
      AND scope = 'project' AND scope_id = ${target.projectId} AND name = 'git_token' LIMIT 1),
    choice AS (SELECT CASE WHEN ${options.forcePat ?? false} OR (${options.preferPat ?? false} AND pat.secret_id IS NOT NULL) THEN 'pat'
      WHEN selected.kind IS NOT NULL THEN selected.kind WHEN NOT EXISTS(SELECT 1 FROM candidates) AND pat.secret_id IS NOT NULL THEN 'pat' ELSE 'none' END AS kind,
      selected.integration_id,pat.secret_id FROM (SELECT 1) singleton LEFT JOIN selected ON true LEFT JOIN pat ON true)
    SELECT kind, CASE WHEN kind = 'pat' THEN coalesce('pat:' || secret_id,'none') WHEN kind = 'github_app' THEN 'app:' || integration_id
      WHEN kind = 'gitlab_bot' THEN 'gitlab_bot:' || integration_id ELSE 'none' END AS credential_key FROM choice OFFSET 0`;
  return sql`WITH candidates AS (${candidatesRelation(target)}),
    ranked AS (SELECT *, rank() OVER (ORDER BY specificity DESC) AS rank FROM candidates),
    selected AS (SELECT * FROM ranked WHERE rank = 1
      AND (SELECT count(*) FROM ranked WHERE rank = 1) = 1),
    pat AS (SELECT id::text AS secret_id, updated_at FROM secrets
      WHERE account_id = ${target.accountId} AND scope = 'project'
        AND scope_id = ${target.projectId} AND name = 'git_token' LIMIT 1),
    choice AS (SELECT CASE
        WHEN ${options.forcePat ?? false} OR (${options.preferPat ?? false} AND pat.secret_id IS NOT NULL)
          THEN 'pat'
        WHEN selected.kind IS NOT NULL THEN selected.kind
        WHEN NOT EXISTS (SELECT 1 FROM candidates) AND pat.secret_id IS NOT NULL THEN 'pat'
        ELSE 'none' END AS kind,
      selected.integration_id, selected.lifecycle_revision, selected.access_revision,
      pat.secret_id AS pat_secret_id, pat.updated_at AS pat_updated_at
      FROM (SELECT 1) singleton LEFT JOIN selected ON true LEFT JOIN pat ON true)
    SELECT CASE WHEN choice.kind = 'pat' THEN coalesce('pat:' || choice.pat_secret_id, 'none')
      WHEN choice.kind = 'github_app' THEN 'app:' || choice.integration_id
      WHEN choice.kind = 'gitlab_bot' THEN 'gitlab_bot:' || choice.integration_id
      ELSE 'none' END AS credential_key,
      CASE WHEN choice.kind IN ('github_app', 'gitlab_bot') THEN choice.integration_id END AS integration_id,
      choice.kind, CASE WHEN choice.kind IN ('github_app', 'gitlab_bot') THEN choice.lifecycle_revision END AS lifecycle_revision,
      CASE WHEN choice.kind IN ('github_app', 'gitlab_bot') THEN choice.access_revision END AS access_revision,
      CASE WHEN choice.kind = 'pat' THEN choice.pat_secret_id ELSE bot_secret.id::text END AS secret_id,
      CASE WHEN choice.kind = 'pat' THEN choice.pat_updated_at ELSE bot_secret.updated_at END AS secret_updated_at,
      jsonb_build_array(choice.kind,
        CASE WHEN choice.kind IN ('github_app', 'gitlab_bot') THEN choice.integration_id END,
        CASE WHEN choice.kind IN ('github_app', 'gitlab_bot') THEN choice.lifecycle_revision END,
        CASE WHEN choice.kind IN ('github_app', 'gitlab_bot') THEN choice.access_revision END,
        CASE WHEN choice.kind = 'pat' THEN choice.pat_secret_id ELSE bot_secret.id::text END,
        to_char((CASE WHEN choice.kind = 'pat' THEN choice.pat_updated_at ELSE bot_secret.updated_at END) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
        AS credential_fingerprint
    FROM choice LEFT JOIN secrets bot_secret ON choice.kind = 'gitlab_bot'
      AND bot_secret.account_id = ${target.accountId} AND bot_secret.scope = 'account'
      AND bot_secret.scope_id = choice.integration_id AND bot_secret.name = 'gitlab_bot_token' OFFSET 0`;
}
