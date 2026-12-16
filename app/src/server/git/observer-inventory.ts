import { and, eq, inArray, sql } from "drizzle-orm";
import { members, accountIntegrations, projectGitRemotes } from "@/server/db/schema";
import {
  githubAppInstallationConfigSchema,
  gitlabBotConfigSchema,
  gitPatConfigSchema,
  gitPatCoverageSchema,
} from "@/server/db/json-types";
import { lockAccountNotDeleting } from "@/server/db/account-deletion-authority";
import { requireEvidence, type Tx } from "./backfill-evidence";
import { digest } from "./legacy-authority";
import { GITHUB_APP_CAPABILITY_TTL_MS } from "./github-app/capabilities";
import { readGithubAppCredentialGeneration } from "./github-app/config";
import { effectiveGitRepoUrl, repositoryCoordinates } from "./repo-url";
import { matchesRepositoryRoute } from "./repository-conflict";

export async function lockedObserverAdmin(tx: Tx, accountId: string, userId: string) {
  await lockAccountNotDeleting(tx, accountId);
  const [actor] = await tx
    .select({ id: members.id, role: members.role })
    .from(members)
    .where(
      and(
        eq(members.organizationId, accountId),
        eq(members.userId, userId),
        inArray(members.role, ["admin", "owner"]),
      ),
    )
    .for("share");
  requireEvidence(actor, "account admin required", "observer");
  return actor.id;
}

export function earliest(...values: (number | null)[]) {
  const deadlines = values.filter((v) => v !== null);
  const first = deadlines.length ? Math.min(...deadlines) : null;
  requireEvidence(first === null || Number.isFinite(first), "invalid deadline", "observer");
  return first;
}

function expiry(value: string | null | undefined) {
  return value == null ? null : Date.parse(value);
}

function source(row: typeof accountIntegrations.$inferSelect) {
  switch (row.provider) {
    case "github_app": {
      const parsed = githubAppInstallationConfigSchema.safeParse(row.config);
      const cap = parsed.data?.capabilities;
      const checked = expiry(cap?.permissionsCheckedAt ?? cap?.checkedAt);
      return {
        provider: row.provider,
        principal: null,
        origin: "https://github.com",
        paths: null,
        checked,
        expires: checked === null ? null : checked + GITHUB_APP_CAPABILITY_TTL_MS,
        size:
          parsed.data &&
          !parsed.data.suspendedAt &&
          parsed.data.coverageSyncedAt &&
          !row.healthError &&
          Array.isArray(row.coverage)
            ? row.coverage.length
            : null,
      };
    }
    case "git_pat": {
      const config = gitPatConfigSchema.parse(row.config);
      const coverage = gitPatCoverageSchema.parse(row.coverage);
      const paths = coverage.map(({ repoUrl, repoUrlKey, forgeRepoId }) => {
        const route = repositoryCoordinates(repoUrl);
        requireEvidence(
          route.origin === config.origin &&
            route.gitProvider === config.provider &&
            route.repoUrlKey === repoUrlKey,
          "invalid PAT path",
          row.id,
        );
        return { ...route, forgeRepoId };
      });
      return {
        provider: row.provider,
        principal: config.provider,
        origin: config.origin,
        paths,
        checked: null,
        expires: earliest(
          expiry(config.expiresAt),
          ...coverage.map((v) => expiry(v.membershipExpiresAt)),
        ),
        size: null,
      };
    }
    case "gitlab_bot": {
      const config = gitlabBotConfigSchema.parse(row.config);
      return {
        provider: row.provider,
        principal: config.botUserId,
        origin: new URL("https://" + config.host).origin,
        paths: null,
        checked: null,
        expires: earliest(
          expiry(config.tokenExpiresAt),
          ...config.namespaces.map((v) => expiry(v.membershipExpiresAt)),
        ),
        size: null,
      };
    }
    default:
      throw new Error("Invalid observer");
  }
}

export async function observerClock(tx: Tx) {
  const { rows } = await tx.execute<{ now: string }>(
    sql`SELECT floor(extract(epoch from clock_timestamp())*1000)::text AS now`,
  );
  const now = Number(rows[0]?.now);
  requireEvidence(Number.isFinite(now), "clock unavailable", "observer");
  return now;
}

/** Short DB-only boundaries. The activation app serializes scans, not provider I/O under SQL locks. */
export async function observerInventory(tx: Tx, includeQuarantine = false) {
  await tx.execute(sql`LOCK TABLE accounts, account_integrations, account_integration_projects,
     project_git_remotes, secrets, account_keys, instance_settings, github_app_installation_reconciles IN SHARE MODE NOWAIT`);
  await tx.execute(sql`SET LOCAL TIME ZONE 'UTC'`);
  const attachments = await tx
    .select({
      accountId: projectGitRemotes.accountId,
      projectId: projectGitRemotes.projectId,
      id: projectGitRemotes.id,
      repoUrl: projectGitRemotes.repoUrl,
      origin: projectGitRemotes.origin,
      gitProvider: projectGitRemotes.gitProvider,
      forgeRepoId: projectGitRemotes.forgeRepoId,
      marker: projectGitRemotes.repositoryConflictRevision,
    })
    .from(projectGitRemotes)
    .where(
      includeQuarantine
        ? inArray(projectGitRemotes.state, ["attached", "quarantined"])
        : eq(projectGitRemotes.state, "attached"),
    )
    .orderBy(projectGitRemotes.id);
  const routes = digest(attachments.map(({ marker: _marker, ...remote }) => remote));
  const integrations = await tx
    .select()
    .from(accountIntegrations)
    .where(
      and(
        inArray(accountIntegrations.provider, ["github_app", "gitlab_bot", "git_pat"]),
        sql`disabled_at IS NULL AND teardown_pending_at IS NULL`,
        includeQuarantine
          ? sql`exists(select from accounts ac where ac.id=${accountIntegrations.accountId} and ac.deletion_started_at is null)`
          : undefined,
      ),
    )
    .orderBy(accountIntegrations.id);
  const issuer = integrations.some((row) => row.provider === "github_app")
    ? await readGithubAppCredentialGeneration(tx)
    : null;
  const observers = [];
  for (const row of integrations) {
    const { id, accountId, externalId, accessRevision, lifecycleRevision } = row;
    const { provider, principal, origin, paths, expires, checked, size } = source(row);
    // Keep key material, ciphertext and provider payloads inside the DB boundary.
    const {
      rows: [state],
    } = await tx.execute<{ binding: string; generation: string }>(sql`
      SELECT encode(sha256(convert_to(jsonb_build_array(
        a.created_at,a.access_mode,a.access_revision,a.external_id,ac.kbs_url,ac.kbs_authority_type,ac.kbs_trust_anchor,
        (SELECT jsonb_agg(g ORDER BY project_id) FROM account_integration_projects g WHERE g.account_integration_id=a.id),
        (SELECT jsonb_agg(s ORDER BY id) FROM secrets s WHERE s.scope='account' AND s.scope_id=a.id),
        (SELECT jsonb_agg(jsonb_build_array(id,status,retire_requested_at,public_key) ORDER BY id)
          FROM account_keys WHERE account_id=a.account_id)
      )::text,'UTF8')),'hex') AS binding,
      encode(sha256(convert_to(jsonb_build_array(a,
        (SELECT jsonb_build_array(generation,reconciled_generation,reconcile_seq)
         FROM github_app_installation_reconciles WHERE a.provider='github_app' AND installation_id=a.external_id)
      )::text,'UTF8')),'hex') AS generation
      FROM account_integrations a JOIN accounts ac ON ac.id=a.account_id
      WHERE a.id=${id} AND ac.deletion_started_at IS NULL`);
    requireEvidence(state, "observer owner unavailable", id);
    const binding = digest([
      id,
      accountId,
      provider,
      state.binding,
      principal,
      origin,
      paths,
      provider === "github_app" ? issuer : null,
    ]);
    const candidates = attachments.filter(
      (r) =>
        r.accountId === accountId &&
        (paths
          ? paths.some((p) => matchesRepositoryRoute(r, p))
          : r.gitProvider === (provider === "github_app" ? "github" : "gitlab") &&
            new URL(effectiveGitRepoUrl(r.repoUrl)).origin === origin),
    );
    observers.push({
      id,
      accountId,
      provider,
      binding,
      externalId,
      accessRevision,
      lifecycleRevision,
      expires,
      checked,
      size,
      candidates,
      generation: state.generation,
      overflow:
        provider === "github_app" && Array.isArray(row.coverage) && row.coverage.length > 100,
    });
  }
  return { routes, attachments, observers };
}

export type Inventory = Awaited<ReturnType<typeof observerInventory>>;
export type Observer = Inventory["observers"][number];
