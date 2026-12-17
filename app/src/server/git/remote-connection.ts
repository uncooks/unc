import type { RemoteAnchor } from "./remote-credential-contract";
export type { RemoteAnchor } from "./remote-credential-contract";
import { recoveryVersion } from "./repository-conflict";
import { readProjectRemote } from "./project-remotes";
import { isDeepStrictEqual } from "node:util";
import { sql } from "drizzle-orm";
import {
  AMBIGUOUS_COVERAGE_MESSAGE,
  AMBIGUOUS_COVERAGE_PROBLEM,
  BRANCH_RULES_UNCHECKED,
  BRANCH_RULES_UNCHECKED_SUFFIX,
  GITHUB_APP_ADMINISTRATION_READ_MESSAGE,
  GITHUB_APP_ADMINISTRATION_READ_REQUIRED,
  NO_CREDENTIAL_PROBLEM,
  SIGNED_COMMITS_REQUIRED,
  SIGNED_COMMITS_SETTINGS_SUFFIX,
  type ConnectionLabelParts,
  type ProjectConnectionView,
} from "@/lib/connection-label";
import {
  bindingMatches,
  gitTokenBinding,
  sealedEnvelopeSchema,
  type SealedEnvelope,
} from "@/lib/sealed-secret";
import {
  lockAccountDeletionAuthority,
  assertAccountNotDeleting,
} from "@/server/db/account-deletion-authority";
import {
  gitlabBotConfigSchema,
  githubAppInstallationConfigSchema,
  type WebhookBotDenied,
} from "@/server/db/json-types";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { Tx } from "@/server/task-state/tx";
import { decideConnection, type CoverageCandidate } from "./connection";
import { githubAppCandidatesSql, gitlabBotCandidatesSql } from "./connection-candidates";
import { coverageIntegrationEligibleSql } from "./connection-target";
import { CoverageChangedError } from "./coverage-changed-error";
import { freshInstallationPermissions } from "./github-app/capabilities";
import { hasPushPermissions } from "./github-app/operation-permissions";
import { readPatSnapshot, type PatSnapshotRow } from "./pat-eligibility";
import { effectiveGitRepoUrl, repositoryCoordinates, sameRepositoryUrl } from "./repo-url";
import { forgeWireIdSchema } from "./schemas";
import { SECRET_NAMES } from "@/server/kbs/secret-names";

import type { RemoteHookRegistrar, RemoteHookTarget } from "./remote-hook-contracts";

export interface RemoteRef {
  accountId: string;
  projectId: string;
  remoteId: string;
}
export interface SetupRequest {
  accountId: string;
  projectId: string | null;
  repoUrl: string;
}
type Request = RemoteRef | (SetupRequest & { forgeRepoId?: string });

type Target = Pick<
  RemoteAnchor,
  "accountId" | "projectId" | "remoteId" | "repoUrl" | "provider" | "forgeRepoId" | "defaultBranch"
>;
type Row = PatSnapshotRow &
  Target & {
    idx: number;
    origin: string;
    repoUrlKey: string;
    denied: WebhookBotDenied | null;
    integrationId: string | null;
    kind: RemoteAnchor["kind"] | null;
    externalId: string | null;
    lifecycleRevision: number;
    accessRevision: number;
    matchedId: string | null;
    labelParts: ConnectionLabelParts;
    specificity: number;
    kid: string | null;
    ciphertext: string | null;
    branchRulesObserved: boolean;
    requiresSignedCommits: boolean | null;
    branchRulesReadError: typeof GITHUB_APP_ADMINISTRATION_READ_REQUIRED | null;
  };
export interface RemoteSelection {
  anchor: RemoteAnchor;
  candidate: CoverageCandidate | null;
  envelope: SealedEnvelope | null;
}
interface Result {
  view: ProjectConnectionView;
  selection: RemoteSelection | null;
  target: Target;
  nowMs: number;
  defaultRules: {
    requiresSignedCommits: boolean | null;
    readError: Row["branchRulesReadError"];
  } | null;
}

// Owner admission, candidates and sealed generations share a statement snapshot.
// Retain every bot match until the matched membership and immutable ID are checked.
async function readRows(
  db: AppDbOrTx,
  requests: readonly Request[],
  withDefaultRules: boolean,
  frozen?: { integrationId: string; deletionOwned: boolean },
  allowLogicalHttp = false,
) {
  const values = sql.join(
    requests.map((r, i) => {
      const setup = "remoteId" in r ? null : repositoryCoordinates(r.repoUrl);
      return sql`(${i}::int,${r.accountId}::text,${r.projectId}::text,${"remoteId" in r ? r.remoteId : null}::text,
 ${setup?.repoUrl ?? null}::text,${setup?.gitProvider ?? null}::text,${setup?.origin ?? null}::text,${setup?.repoUrlKey ?? null}::text,${"forgeRepoId" in r ? (r.forgeRepoId ?? null) : null}::text)`;
    }),
    sql`,`,
  );
  const t = {
    projectId: sql`t.project_id`,
    accountId: sql`t.account_id`,
    repoUrl: sql`t.repo_url`,
    provider: sql`t.provider`,
    forgeRepoId: sql`t.forge_repo_id`,
  };
  const patGranted = coverageIntegrationEligibleSql(
    {
      id: sql`p.id`,
      accountId: sql`p.account_id`,
      disabledAt: sql`p.disabled_at`,
      accessMode: sql`p.access_mode`,
    },
    t,
  );
  return (
    await db.execute<Row>(sql`
 WITH targets AS (
 SELECT v.idx,v.account_id,v.project_id,v.remote_id,coalesce(r.repo_url,v.url) repo_url,
 coalesce(r.git_provider,v.provider) provider,coalesce(r.origin,v.origin) origin,
 coalesce(r.repo_url_key,v.url_key) url_key,coalesce(r.forge_repo_id,v.pin) forge_repo_id,
 r.default_branch,r.webhook_bot_denied
 FROM (VALUES ${values}) v(idx,account_id,project_id,remote_id,url,provider,origin,url_key,pin)
 JOIN accounts a ON a.id=v.account_id AND (${frozen?.deletionOwned === true} OR a.deletion_started_at IS NULL)
 LEFT JOIN projects owner ON owner.id=v.project_id AND owner.account_id=v.account_id AND (${frozen?.deletionOwned === true} OR owner.canvas_deletion_started_at IS NULL)
 LEFT JOIN project_git_remotes r ON r.id=v.remote_id AND r.account_id=v.account_id AND r.project_id=owner.id AND r.state='attached' AND owner.git_upgrade is null AND r.forge_repo_id IS NOT NULL
 WHERE (v.project_id IS NULL OR owner.id IS NOT NULL) AND (v.remote_id IS NULL OR r.id IS NOT NULL))
 SELECT t.idx,t.account_id "accountId",t.project_id "projectId",t.remote_id "remoteId",t.repo_url "repoUrl",
 t.url_key "repoUrlKey",t.provider,t.origin,t.forge_repo_id "forgeRepoId",t.default_branch "defaultBranch",t.webhook_bot_denied denied,
 c.kind,c.specificity,c.label_parts "labelParts",c.forge_repo_id "matchedId",
 i.id "integrationId",i.external_id "externalId",i.lifecycle_revision "lifecycleRevision",i.access_revision "accessRevision",
 i.config,i.coverage,i.disabled_at "disabledAt",i.teardown_pending_at "teardownPendingAt",i.health_error IS NOT NULL unhealthy,
 s.id "secretId",s.kid,s.ciphertext,s.bind_target target,
 to_char(s.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') "updatedAt",
 k.status "keyStatus",k.retire_requested_at "retireRequestedAt",
 (extract(epoch from statement_timestamp())*1000)::float8 "nowMs",
 ${
   withDefaultRules
     ? sql`b.remote_id IS NOT NULL "branchRulesObserved",b.requires_signed_commits "requiresSignedCommits",b.read_error "branchRulesReadError"`
     : sql`false "branchRulesObserved",NULL::boolean "requiresSignedCommits",NULL::text "branchRulesReadError"`
 }
 FROM targets t LEFT JOIN LATERAL (
 SELECT 'github_app' kind,h.* FROM (${githubAppCandidatesSql(t)}) h
 UNION ALL SELECT 'gitlab_bot',b.* FROM (${gitlabBotCandidatesSql(t, true)}) b
 UNION ALL SELECT 'pat',p.id,0,NULL,NULL,p.lifecycle_revision,p.access_revision FROM account_integrations p
 WHERE p.provider='git_pat' AND ${patGranted} AND p.config->>'provider'=t.provider AND ${allowLogicalHttp ? sql`(p.config->>'origin'=t.origin OR t.repo_url LIKE 'http://%')` : sql`p.config->>'origin'=t.origin`}
 AND p.coverage @> jsonb_build_array(jsonb_build_object('repoUrlKey',t.url_key))
 ) c ON (${frozen?.integrationId ?? null}::text IS NULL OR c.integration_id=${frozen?.integrationId ?? null})
 LEFT JOIN account_integrations i ON i.id=c.integration_id AND i.account_id=t.account_id
 LEFT JOIN secrets s ON s.account_id=t.account_id AND s.scope='account' AND s.scope_id=i.id
 AND s.name=CASE c.kind WHEN 'pat' THEN ${SECRET_NAMES.gitPatToken} WHEN 'gitlab_bot' THEN ${SECRET_NAMES.gitlabBotToken} END
 AND s.bind_purpose='git-token' AND s.bind_label=''
 LEFT JOIN account_keys k ON k.id=s.kid AND k.account_id=t.account_id
 ${
   withDefaultRules
     ? sql`LEFT JOIN remote_branch_rules b ON b.project_id=t.project_id AND b.remote_id=t.remote_id
     AND b.forge_repo_id=t.forge_repo_id AND b.branch=t.default_branch`
     : sql``
 }
 `)
  ).rows;
}

function eligible(
  row: Row,
  target: Target,
  purpose: RemoteAnchor["purpose"],
  upgradeRead = false,
): RemoteSelection | null {
  const {
    integrationId,
    kind,
    accessRevision,
    lifecycleRevision,
    labelParts,
    specificity,
    secretId,
    updatedAt,
    kid,
  } = row;
  if (!integrationId || !kind || row.teardownPendingAt || row.disabledAt || row.unhealthy)
    return null;
  const anchor: RemoteAnchor = {
    ...target,
    purpose,
    integrationId,
    kind,
    accessRevision,
    lifecycleRevision,
    installationId: null,
    grant: null,
    slot: null,
    patMembershipExpiresAt: null,
    expiresAt: null,
  };
  let envelope: SealedEnvelope | null = null;
  if (kind === "github_app") {
    const config = githubAppInstallationConfigSchema.safeParse(row.config);
    if (!config.success) return null;
    const permissions = freshInstallationPermissions(config.data.capabilities, row.nowMs);
    if (
      (permissions === null ? !upgradeRead : !hasPushPermissions(permissions)) ||
      !forgeWireIdSchema.safeParse(row.externalId).success ||
      !Number.isSafeInteger(Number(row.externalId)) ||
      !row.matchedId ||
      !forgeWireIdSchema.safeParse(row.matchedId).success ||
      !Number.isSafeInteger(Number(row.matchedId)) ||
      !row.coverage?.some(
        (entry) =>
          "repoId" in entry &&
          entry.repoId === row.matchedId &&
          entry.key === row.repoUrlKey.slice("github.com/".length) &&
          entry.fullName.toLowerCase() === entry.key,
      )
    )
      return null;
    anchor.installationId = row.externalId;
    anchor.forgeRepoId = row.matchedId;
  } else {
    if (
      !secretId ||
      !updatedAt ||
      !kid ||
      !row.ciphertext ||
      row.retireRequestedAt ||
      !["active", "retiring"].includes(row.keyStatus ?? "")
    )
      return null;
    const [enc, ct, extra] = row.ciphertext.split(".");
    const parsed = sealedEnvelopeSchema.safeParse({
      v: 2,
      kid,
      enc,
      ct,
      bind: { purpose: "git-token", target: row.target, label: "" },
    });
    if (
      extra !== undefined ||
      !parsed.success ||
      !bindingMatches(parsed.data.bind, gitTokenBinding(row.repoUrl))
    )
      return null;
    envelope = parsed.data;
    anchor.slot = { secretId, updatedAt, kid };
    if (kind === "pat") {
      const { config, eligibleCoverage } = readPatSnapshot(row);
      const entry = eligibleCoverage.find(
        (e) =>
          e.repoUrlKey === row.repoUrlKey &&
          sameRepositoryUrl(e.repoUrl, row.repoUrl, row.provider) &&
          (!row.forgeRepoId || row.forgeRepoId === e.forgeRepoId),
      );
      if (!config || config.origin !== row.origin || !entry) return null;
      anchor.forgeRepoId = entry.forgeRepoId;
      anchor.patMembershipExpiresAt = entry.membershipExpiresAt ?? null;
      anchor.expiresAt = earliest(config.expiresAt, anchor.patMembershipExpiresAt);
    } else {
      const config = gitlabBotConfigSchema.safeParse(row.config);
      if (!config.success || labelParts.kind !== "gitlab_bot") return null;
      const { writeEvidence, tokenExpiresAt, botUserId } = config.data;
      if (
        writeEvidence
          ? !writeEvidence.canPush ||
            writeEvidence.secretId !== secretId ||
            writeEvidence.updatedAt !== updatedAt
          : !upgradeRead
      )
        return null;
      const entry = row.coverage?.find(
        (e) => "kind" in e && e.path === labelParts.path && e.kind === labelParts.namespaceKind,
      );
      if (
        !entry ||
        !("kind" in entry) ||
        entry.accessLevel < 30 ||
        (!upgradeRead && entry.membershipExpiresAt === undefined)
      )
        return null;
      if (entry.kind === "project") {
        if (
          !entry.projectId ||
          !forgeWireIdSchema.safeParse(entry.projectId).success ||
          (target.forgeRepoId && entry.projectId !== target.forgeRepoId)
        )
          return null;
        anchor.forgeRepoId = entry.projectId;
      }
      anchor.grant = {
        kind: entry.kind,
        path: entry.path,
        userId: botUserId,
        expiry: entry.membershipExpiresAt ?? null,
      };
      anchor.expiresAt = earliest(tokenExpiresAt, entry.membershipExpiresAt ?? null);
      if (anchor.expiresAt !== null && !(Date.parse(anchor.expiresAt) > row.nowMs)) return null;
    }
  }
  return {
    anchor,
    envelope,
    candidate:
      kind === "pat"
        ? null
        : {
            kind,
            integrationId,
            accessRevision,
            lifecycleRevision,
            forgeRepoId: anchor.forgeRepoId,
            specificity,
            labelParts,
          },
  };
}

/** Candidate for a fenced read only; missing capabilities cannot authorize ordinary use. */
export async function savedUpgradeCandidate(
  db: AppDbOrTx,
  request: SetupRequest & { forgeRepoId: string },
) {
  const rows = await readRows(db, [request], false);
  const candidates = rows
    .filter((r) => r.kind === "github_app" || r.kind === "gitlab_bot")
    .sort((a, b) => b.specificity - a.specificity);
  const first = candidates[0];
  if (
    !first ||
    candidates.some(
      (r) => r.specificity === first.specificity && r.integrationId !== first.integrationId,
    )
  )
    return null;
  const { accountId, projectId, provider, repoUrl, forgeRepoId } = first;
  const candidate = eligible(
    first,
    { accountId, projectId, provider, repoUrl, forgeRepoId, remoteId: null, defaultBranch: null },
    "automation",
    true,
  );
  if (!candidate || candidate.anchor.forgeRepoId !== request.forgeRepoId) return null;
  return { ...candidate, config: first.config };
}

function earliest(a: string | null, b: string | null) {
  if (a === null) return b;
  return b === null || Date.parse(a) <= Date.parse(b) ? a : b;
}

function allowsLogicalHttp(purpose: RemoteAnchor["purpose"]) {
  return purpose === "recovery" || purpose === "publication" || purpose === "held_signing";
}

function decide(rows: Row[], purpose: RemoteAnchor["purpose"]): Result | null {
  const first = rows[0];
  if (!first) return null;
  const {
    accountId,
    projectId,
    remoteId,
    repoUrl: savedUrl,
    provider,
    forgeRepoId,
    defaultBranch,
    nowMs,
    denied,
  } = first;
  const repo = repositoryCoordinates(savedUrl);
  if (
    repo.repoUrl !== savedUrl ||
    repo.gitProvider !== provider ||
    repo.origin !== first.origin ||
    repo.repoUrlKey !== first.repoUrlKey ||
    (forgeRepoId !== null && !forgeWireIdSchema.safeParse(forgeRepoId).success)
  )
    return null;
  // Legacy GitLab pins retain their logical HTTP spelling. Rank credentials
  // only for the actual HTTPS endpoint, preserving even an explicit :80.
  const legacy =
    allowsLogicalHttp(purpose) &&
    remoteId &&
    provider === "gitlab" &&
    savedUrl.startsWith("http://");
  const repoUrl = legacy ? effectiveGitRepoUrl(savedUrl) : savedUrl;
  if (!repoUrl.startsWith("https://")) return null;
  const target = { accountId, projectId, remoteId, repoUrl, provider, forgeRepoId, defaultBranch };
  const repoOrigin = legacy ? repositoryCoordinates(repoUrl).origin : first.origin;
  const native = new Map<string, RemoteSelection>();
  const pats: RemoteSelection[] = [];
  for (const row of rows) {
    const match = eligible(legacy ? { ...row, repoUrl, origin: repoOrigin } : row, target, purpose);
    if (!match) continue;
    if (!match.candidate) {
      pats.push(match);
      continue;
    }
    if (purpose === "webhook_admin" && provider === "github") continue;
    const old = native.get(match.anchor.integrationId);
    if ((old?.candidate?.specificity ?? -1) < match.candidate.specificity)
      native.set(match.anchor.integrationId, match);
  }
  const candidates = Array.from(native.values()).flatMap((m) => (m.candidate ? [m.candidate] : []));
  let connection = decideConnection(candidates, [], { hasPat: pats.length > 0 });
  if (
    purpose === "webhook_admin" &&
    denied &&
    connection.candidate?.kind === "gitlab_bot" &&
    denied.integrationId === connection.integrationId &&
    denied.lifecycleRevision === connection.candidate.lifecycleRevision
  )
    connection = decideConnection([], [], { hasPat: pats.length > 0 });
  const ambiguousPat = connection.kind === "pat" && pats.length > 1;
  const selection = ambiguousPat
    ? null
    : connection.integrationId
      ? (native.get(connection.integrationId) ?? null)
      : connection.kind === "pat"
        ? (pats[0] ?? null)
        : null;
  const problems = ambiguousPat
    ? [{ code: AMBIGUOUS_COVERAGE_PROBLEM, message: AMBIGUOUS_COVERAGE_MESSAGE }]
    : connection.problems.map((p) =>
        p.code === NO_CREDENTIAL_PROBLEM
          ? { ...p, message: "No eligible credential. Check repository coverage in Integrations." }
          : p,
      );
  return {
    target,
    selection,
    nowMs,
    defaultRules: first.branchRulesObserved
      ? {
          requiresSignedCommits: first.requiresSignedCommits,
          readError: first.branchRulesReadError,
        }
      : null,
    view: {
      kind: selection?.anchor.kind ?? null,
      integrationId: selection?.anchor.integrationId ?? null,
      label: selection ? connection.label : "Not connected",
      ready: !!selection,
      problems,
      warnings: [],
    },
  };
}

async function resolve(
  db: AppDbOrTx,
  requests: readonly Request[],
  purpose: RemoteAnchor["purpose"],
  withDefaultRules = false,
) {
  if (!requests.length) return [];
  const groups = requests.map((): Row[] => []);
  for (const row of await readRows(
    db,
    requests,
    withDefaultRules,
    undefined,
    allowsLogicalHttp(purpose),
  ))
    groups[row.idx]?.push(row);
  return groups.map((rows) => decide(rows, purpose));
}

/** Credential diagnostics for the exact attached remote, independent of branch policy. */
export async function readRemoteCredentialConnection(
  db: AppDbOrTx,
  ref: RemoteRef,
): Promise<ProjectConnectionView | null> {
  const [result] = await resolve(db, [ref], "automation");
  return result?.view ?? null;
}

/**
 * Credential readiness of exact attached remotes, in request order: whether
 * automation can authenticate to each, and what stops it. No branch rule is
 * read; the exact branch check owns branch policy.
 */
export async function remoteCredentialReadiness(db: AppDbOrTx, refs: readonly Request[]) {
  return (await resolve(db, refs, "automation")).map((r) =>
    r ? { ready: r.view.ready, problems: r.view.problems } : null,
  );
}

/** @public Repository status includes the signing observation for its default branch. */
export async function remoteConnections(
  db: AppDbOrTx,
  refs: readonly Request[],
  observations: readonly (RemoteRef & {
    branch: string;
    forgeRepoId: string | null;
    requiresSignedCommits: boolean | null;
  })[] = [],
) {
  return (await resolve(db, refs, "automation", true)).map((r) => {
    if (!r) return null;
    const t = r.target;
    const rules =
      r.defaultRules ??
      observations.find(
        (o) =>
          o.accountId === t.accountId &&
          o.projectId === t.projectId &&
          o.remoteId === t.remoteId &&
          o.forgeRepoId === t.forgeRepoId &&
          o.branch === t.defaultBranch,
      );
    const blocked = rules?.requiresSignedCommits === true;
    const problems = blocked
      ? [
          ...r.view.problems,
          {
            code: SIGNED_COMMITS_REQUIRED,
            message: `Branch ${t.defaultBranch ?? ""}${SIGNED_COMMITS_SETTINGS_SUFFIX}`,
          },
        ]
      : r.view.problems;
    const missingAdministrationRead =
      r.defaultRules?.readError === GITHUB_APP_ADMINISTRATION_READ_REQUIRED;
    const warnings =
      rules?.requiresSignedCommits === null || missingAdministrationRead
        ? [
            ...r.view.warnings,
            {
              code: BRANCH_RULES_UNCHECKED,
              message: missingAdministrationRead
                ? GITHUB_APP_ADMINISTRATION_READ_MESSAGE
                : `Couldn't read branch rules for ${t.defaultBranch ?? ""}${BRANCH_RULES_UNCHECKED_SUFFIX}`,
            },
          ]
        : r.view.warnings;
    return {
      ...r.view,
      problems,
      warnings,
      ready: r.view.ready && !blocked,
      branchRules: rules?.requiresSignedCommits ?? "unchecked",
      sshReady:
        !!t.remoteId && !!t.forgeRepoId && problems.every((p) => p.code === NO_CREDENTIAL_PROBLEM),
    };
  });
}

/** Local repository operations can observe credential identity without issuing a token. */
export async function observeRemoteAutomationAnchor(
  db: AppDbOrTx,
  ref: RemoteRef,
  purpose: "automation" | "publication" = "automation",
): Promise<RemoteAnchor | null> {
  const [result] = await resolve(db, [ref], purpose);
  return result?.selection?.anchor ?? null;
}

export async function automationAnchors(tx: Tx, refs: readonly RemoteRef[]) {
  return (await resolve(tx, refs, "automation")).map((r) => r?.selection?.anchor ?? null);
}

export async function requireRemoteSelection(
  db: AppDbOrTx,
  ref: Request,
  purpose: RemoteAnchor["purpose"] = "automation",
) {
  const [result] = await resolve(db, [ref], purpose);
  if (!result?.selection) throw new CoverageChangedError();
  return { ...result.selection, nowMs: result.nowMs };
}

/** Offline inventory derivation only; this read does not authorize live work. */
export async function readBackfillAutomationAnchor(
  tx: Tx,
  ref: RemoteRef,
  verifiedAt: string,
): Promise<RemoteAnchor | null> {
  const nowMs = Date.parse(verifiedAt);
  const rows = await readRows(tx, [ref], false);
  return (
    decide(
      rows.map((row) => ({ ...row, nowMs })),
      "automation",
    )?.selection?.anchor ?? null
  );
}

/** Native delivery forbids creating or modifying a direct GitHub hook. */
export async function remoteHasAppDelivery(db: AppDbOrTx, ref: RemoteRef) {
  const [result] = await resolve(db, [ref], "automation");
  return result?.selection?.anchor.kind === "github_app";
}

/**
 * Validate only the journal's original registrar, even if another integration
 * would now win. A frozen cleanup may outlive its remote or live project FK.
 * The caller must lock and validate the owner and any deletion request first.
 */
export async function frozenRemoteHookSelection(
  tx: AppDbOrTx,
  target: RemoteHookTarget,
  registrar: RemoteHookRegistrar,
  liveProjectId: string | null,
  deletionOwned: boolean,
) {
  const repo = repositoryCoordinates(target.repoUrl);
  if (
    repo.repoUrl !== target.repoUrl ||
    repo.origin !== target.origin ||
    repo.gitProvider !== target.provider ||
    (liveProjectId !== null && liveProjectId !== target.projectId)
  )
    return null;
  const rows = await readRows(
    tx,
    [
      {
        accountId: target.accountId,
        projectId: liveProjectId,
        repoUrl: target.repoUrl,
        forgeRepoId: target.forgeRepoId,
      },
    ],
    false,
    { integrationId: registrar.integrationId, deletionOwned },
  );
  let best: ReturnType<typeof eligible> = null;
  for (const row of rows) {
    if (
      row.integrationId !== registrar.integrationId ||
      row.kind !== (registrar.kind === "git_pat" ? "pat" : "gitlab_bot")
    )
      continue;
    const selection = eligible(
      row,
      {
        accountId: target.accountId,
        projectId: liveProjectId,
        remoteId: target.remoteId,
        repoUrl: target.repoUrl,
        provider: target.provider,
        forgeRepoId: target.forgeRepoId,
        defaultBranch: null,
      },
      "webhook_admin",
    );
    if (!selection || selection.anchor.forgeRepoId !== target.forgeRepoId) continue;
    if (!best || (selection.candidate?.specificity ?? 0) > (best.candidate?.specificity ?? 0))
      best = selection;
  }
  return best;
}

/** An absent API credential is distinct from an absent target or ambiguous authority. */
export async function remoteBranchRuleSelection(
  db: AppDbOrTx,
  ref: RemoteRef,
  purpose: "automation" | "held_signing" = "automation",
) {
  const [result] = await resolve(db, [ref], purpose);
  if (!result?.target.forgeRepoId || !result.target.defaultBranch) throw new CoverageChangedError();
  return {
    forgeRepoId: result.target.forgeRepoId,
    defaultBranch: result.target.defaultBranch,
    anchor: result.selection?.anchor ?? null,
    missingCredential:
      result.view.problems.length === 1 && result.view.problems[0]?.code === NO_CREDENTIAL_PROBLEM,
  };
}

export function requestFor(anchor: RemoteAnchor): Request {
  const { accountId, projectId, remoteId, repoUrl } = anchor;
  if (remoteId === null) return { accountId, projectId, repoUrl };
  if (!projectId) throw new CoverageChangedError();
  return { accountId, projectId, remoteId };
}

/** Reconciliation only. The deletion socket fence owns the request and both anchors.
 * A restored grant may advance accessRevision but cannot substitute a credential. */
export async function originalReplySelection(db: AppDbOrTx, anchor: RemoteAnchor) {
  if (anchor.purpose !== "automation" || !anchor.remoteId || !anchor.projectId)
    throw new CoverageChangedError();
  const rows = await readRows(
    db,
    [requestFor(anchor)],
    false,
    { integrationId: anchor.integrationId, deletionOwned: true },
    allowsLogicalHttp(anchor.purpose),
  );
  const result = decide(rows, anchor.purpose);
  if (!result) throw new CoverageChangedError();
  const { selection, nowMs } = result;
  if (
    !selection ||
    !isDeepStrictEqual(selection.anchor, {
      ...anchor,
      defaultBranch: selection.anchor.defaultBranch,
      accessRevision: selection.anchor.accessRevision,
    })
  )
    throw new CoverageChangedError();
  return { ...selection, nowMs };
}

export async function currentRemoteSelection(
  db: AppDbOrTx,
  anchor: RemoteAnchor,
  options?: { branchIndependent?: true },
) {
  const current = await requireRemoteSelection(db, requestFor(anchor), anchor.purpose);
  const expected = options?.branchIndependent
    ? { ...anchor, defaultBranch: current.anchor.defaultBranch }
    : anchor;
  if (!isDeepStrictEqual(current.anchor, expected)) throw new CoverageChangedError();
  return current;
}

// Account UPDATE excludes FK inserts. A refresh can own any integration and need
// the account FK for its event; never wait on those rows while holding the account.
const coverageLocks = new WeakMap<Tx, Set<string>>();

export function hasRemoteCoverageHeld(tx: Tx, accountId: string): boolean {
  return coverageLocks.get(tx)?.has(accountId) === true;
}

/** A composed caller can reuse the complete coverage prefix on this exact transaction. */
export function assertRemoteCoverageHeld(tx: Tx, accountId: string): void {
  if (!hasRemoteCoverageHeld(tx, accountId)) throw new Error("Remote coverage is not held");
}

export async function lockRemoteCoverage(
  tx: Tx,
  accountId: string,
  options: {
    sessionGate?: () => Promise<void>;
    deletionOwned?: boolean;
    nonWaiting?: true;
  } = {},
) {
  const account = await lockAccountDeletionAuthority(tx, accountId, "update", {
    noWait: options.nonWaiting,
  });
  if (!options.deletionOwned) assertAccountNotDeleting(account);
  await options.sessionGate?.();
  await tx.execute(sql`SELECT id FROM account_integrations WHERE account_id=${accountId}
 AND provider IN ('github_app','gitlab_bot','git_pat') ORDER BY id FOR UPDATE NOWAIT`);
  await tx.execute(sql`SELECT g.project_id FROM account_integration_projects g JOIN account_integrations i ON i.id=g.account_integration_id
 WHERE i.account_id=${accountId} AND i.provider IN ('github_app','gitlab_bot','git_pat') FOR SHARE OF g NOWAIT`);
  await tx.execute(sql`SELECT id FROM secrets WHERE account_id=${accountId} AND scope='account'
 AND name IN (${SECRET_NAMES.gitPatToken},${SECRET_NAMES.gitlabBotToken}) FOR SHARE NOWAIT`);
  await tx.execute(sql`SELECT id FROM account_keys WHERE account_id=${accountId} FOR SHARE NOWAIT`);
  const held = coverageLocks.get(tx) ?? new Set<string>();
  held.add(accountId);
  coverageLocks.set(tx, held);
  return account;
}

/** Take owner locks before rechecking read or attachment authority. */
export async function lockRemoteFenceTarget(
  tx: Tx,
  { accountId, projectId, remoteId }: Pick<RemoteAnchor, "accountId" | "projectId" | "remoteId">,
  mode: "read" | "attach" = "read",
) {
  if (projectId !== null) {
    // Match insertProjectRemote up front: a later SHARE → UPDATE upgrade can wait past expiry.
    const lock = mode === "attach" ? sql`FOR UPDATE` : sql`FOR SHARE`;
    await tx.execute(
      sql`SELECT id FROM projects WHERE account_id=${accountId} AND id=${projectId} ${lock} NOWAIT`,
    );
  }
  if (remoteId !== null)
    await tx.execute(
      sql`SELECT id FROM project_git_remotes WHERE account_id=${accountId} AND project_id=${projectId} AND id=${remoteId} FOR SHARE NOWAIT`,
    );
}

/** Call after lockRemoteCoverage, immediately before the synchronous send or commit. */
export async function finishRemoteFence(
  tx: Tx,
  anchor: RemoteAnchor,
  pinnedId?: string,
  mode: "read" | "attach" = "read",
  options?: { branchIndependent?: true; expectedRecoveryVersion?: string },
) {
  await lockRemoteFenceTarget(tx, anchor, mode);
  const expectedRecoveryVersion = options?.expectedRecoveryVersion;
  if (expectedRecoveryVersion !== undefined) {
    if (!anchor.projectId || !anchor.remoteId) throw new CoverageChangedError();
    const remote = await readProjectRemote(tx, {
      accountId: anchor.accountId,
      projectId: anchor.projectId,
      id: anchor.remoteId,
    });
    if (!remote || recoveryVersion(remote) !== expectedRecoveryVersion)
      throw new CoverageChangedError();
  }
  const current = await currentRemoteSelection(tx, anchor, options);
  if (pinnedId === undefined) return current.nowMs;
  const { accountId, projectId, repoUrl } = anchor;
  const pinned = await requireRemoteSelection(tx, {
    accountId,
    projectId,
    repoUrl,
    forgeRepoId: pinnedId,
  });
  if (!isDeepStrictEqual(pinned.anchor, { ...anchor, forgeRepoId: pinnedId }))
    throw new CoverageChangedError();
  return pinned.nowMs;
}

/** Setup-shaped reads do not depend on the held project's online visibility.
 * Only the upgrade checkpoint can authorize use of these candidates. */
export async function upgradeCandidates(
  db: AppDbOrTx,
  routes: readonly (SetupRequest & { forgeRepoId: string | null })[],
) {
  if (!routes.length) return [];
  const rows = await readRows(
    db,
    routes.map((r) => ({
      accountId: r.accountId,
      projectId: r.projectId,
      forgeRepoId: r.forgeRepoId ?? undefined,
      repoUrl: effectiveGitRepoUrl(r.repoUrl),
    })),
    false,
  );
  return routes.map((route, idx) => {
    const matches = rows
      .filter((r) => r.idx === idx && r.integrationId)
      .sort((a, b) => b.specificity - a.specificity);
    const candidates = matches.map((row) => {
      const { accountId, projectId, provider, repoUrl, forgeRepoId } = row;
      const selection = eligible(
        row,
        {
          accountId,
          projectId,
          provider,
          repoUrl,
          forgeRepoId,
          remoteId: null,
          defaultBranch: null,
        },
        "held_signing",
        true,
      );
      return {
        id: row.integrationId,
        native: row.kind !== "pat",
        rank: row.specificity,
        selection: selection?.anchor.forgeRepoId === route.forgeRepoId ? selection : null,
      };
    });
    const native = candidates.filter((c) => c.native);
    const top = native.length ? native.filter((c) => c.rank === native[0]?.rank) : candidates;
    return { candidates, selected: top.length === 1 ? top[0]?.selection : null };
  });
}
