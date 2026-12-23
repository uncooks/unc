import { normalWorkProjectAccount } from "@/server/db/normal-work-authority";
import type { AppDb } from "@/server/db/client";
import { describeDbError } from "@/server/db/error";
import { selectedGrantSql } from "./connection-target";
import { lockGitCoverageRead, tryGitCoverageReadSql } from "./coverage-gates";
import { originalPat, matchesOriginalPatAttachment } from "./legacy-authority";
import { accounts, projectGitRemotes } from "@/server/db/schema";
import { restarting } from "@/server/git/forge-recovery";
import type { RemoteAnchor } from "./remote-credential-contract";
export type { RemoteAnchor } from "./remote-credential-contract";
import { recoveryVersion } from "./repository-conflict";
import { readProjectRemote } from "./project-remotes";
import { isDeepStrictEqual } from "node:util";
import { Pool } from "pg";
import { sql, eq, and, isNull, type SQL } from "drizzle-orm";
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
import {
  remoteCandidateJoins,
  matchesAutomationWinnerSql,
  startPatDisjointSql,
} from "./remote-automation-winner";
import { CoverageChangedError } from "./coverage-changed-error";
import { freshInstallationPermissions } from "./github-app/capabilities";
import { missingPushPermissions } from "./github-app/operation-permissions";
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
type TupleVersion = readonly [ctid: string, xmin: string];
type GitDefinitionInventory = readonly (readonly [
  id: string,
  provider: string,
  version: TupleVersion,
])[];
interface TargetVersions {
  account: TupleVersion;
  project: TupleVersion;
  remote: TupleVersion;
}
interface CredentialVersions {
  integration: TupleVersion;
  secret: TupleVersion;
  key: TupleVersion;
}

/** Snapshot of one positively resolved nonexpiring PAT, not send authority. */
export type StartPatVersions = TargetVersions &
  CredentialVersions & { definitions: GitDefinitionInventory } & (
    | { mode: "all_projects" }
    | { mode: "selected_projects"; grant: TupleVersion }
  );

function tupleVersion(alias: string) {
  const row = sql.identifier(alias);
  return sql`jsonb_build_array(${row}.ctid::text,${row}.xmin::text)`;
}

const gitDefinitionKinds = sql`('github_app','gitlab_bot','git_pat')`;

function gitDefinitionInventorySql(rows: SQL) {
  return sql`(SELECT coalesce(jsonb_agg(jsonb_build_array(d.id,d.provider,d.version) ORDER BY d.id), '[]'::jsonb)
    FROM ${rows} d)`;
}

/** Match the root and post-reply CAS lock stages. Consume the entire materialized
 * inventory via the aggregate before any dependent credential locks. */
export function startPatDefinitionLockStages(account: SQL) {
  return sql`start_pat_definitions AS MATERIALIZED (
      SELECT i.id,i.provider,i.access_mode,i.access_revision,${tupleVersion("i")} AS version
      FROM account_integrations i WHERE i.account_id=${account}
        AND i.provider IN ${gitDefinitionKinds}
      ORDER BY i.id FOR SHARE NOWAIT
    ), start_pat_inventory AS MATERIALIZED (
      SELECT ${gitDefinitionInventorySql(sql`start_pat_definitions`)} AS definitions
    )`;
}

type Row = PatSnapshotRow &
  Target & {
    idx: number;
    selectedGrant: boolean;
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
    targetVersions?: TargetVersions;
    credentialVersions?: CredentialVersions;
    accessMode?: string;
    grantVersion?: TupleVersion | null;
    gitDefinitions?: GitDefinitionInventory;
    disjointGitDefinitions?: boolean;
  };
export interface RemoteSelection {
  anchor: RemoteAnchor;
  candidate: CoverageCandidate | null;
  envelope: SealedEnvelope | null;
  startPatVersions?: StartPatVersions;
}
interface Result {
  deniedApp?: { integrationId: string; permissions: string[] };
  view: ProjectConnectionView;
  selection: RemoteSelection | null;
  patOwnerEmail: string | null;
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
  requests: readonly Request[] | { batch: readonly RemoteRef[] },
  withDefaultRules: boolean,
  frozen?: { integrationId: string; deletionOwned: boolean },
  expected?: RemoteAnchor,
  requireIdentity = false,
  captureStartPat = false,
) {
  // Large discovery batches have one bind, independent of participant
  // count. Use the same candidate joins and ranking as individual reads.
  const values =
    "batch" in requests
      ? sql`select (ord-1)::int,ref->>'accountId',ref->>'projectId',ref->>'remoteId',
    null::text,null::text,null::text,null::text,null::text
    from jsonb_array_elements(${JSON.stringify(requests.batch)}::jsonb) with ordinality as refs(ref,ord)`
      : sql`VALUES ${sql.join(
          requests.map((r, i) => {
            const setup = "remoteId" in r ? null : repositoryCoordinates(r.repoUrl);
            return sql`(${i}::int,${r.accountId}::text,${r.projectId}::text,${"remoteId" in r ? r.remoteId : null}::text,
 ${setup?.repoUrl ?? null}::text,${setup?.gitProvider ?? null}::text,${setup?.origin ?? null}::text,${setup?.repoUrlKey ?? null}::text,${"forgeRepoId" in r ? (r.forgeRepoId ?? null) : null}::text)`;
          }),
          sql`,`,
        )}`;
  return (
    await db.execute<Row>(sql`
 WITH targets AS (
 SELECT v.idx,v.account_id,v.project_id,v.remote_id,coalesce(r.repo_url,v.url) repo_url,
 coalesce(r.git_provider,v.provider) provider,coalesce(r.origin,v.origin) origin,
 coalesce(r.repo_url_key,v.url_key) url_key,coalesce(r.forge_repo_id,v.pin) forge_repo_id,
 r.default_branch,r.webhook_bot_denied
 ${captureStartPat ? sql`,jsonb_build_object('account',${tupleVersion("a")},'project',${tupleVersion("owner")},'remote',${tupleVersion("r")}) target_versions` : sql.empty()}
 FROM (${values}) v(idx,account_id,project_id,remote_id,url,provider,origin,url_key,pin)
 JOIN accounts a ON a.id=v.account_id AND (${frozen?.deletionOwned === true} OR a.deletion_started_at IS NULL)
 LEFT JOIN projects owner ON owner.id=v.project_id AND owner.account_id=v.account_id AND (${frozen?.deletionOwned === true} OR owner.canvas_deletion_started_at IS NULL)
 LEFT JOIN project_git_remotes r ON r.id=v.remote_id AND r.account_id=v.account_id AND r.project_id=owner.id AND r.state='attached' AND r.forge_repo_id IS NOT NULL ${requireIdentity ? sql`AND r.repository_conflict_revision IS NULL` : sql.empty()}
 WHERE (v.project_id IS NULL OR owner.id IS NOT NULL) AND (v.remote_id IS NULL OR r.id IS NOT NULL))
 SELECT t.idx,t.account_id "accountId",t.project_id "projectId",t.remote_id "remoteId",t.repo_url "repoUrl",
 t.url_key "repoUrlKey",t.provider,t.origin,t.forge_repo_id "forgeRepoId",t.default_branch "defaultBranch",t.webhook_bot_denied denied,
 c.kind,c.specificity,c.label_parts "labelParts",c.forge_repo_id "matchedId",
 (i.access_mode='selected_projects' and coalesce((${selectedGrantSql(sql`i.id`, sql`t.project_id`)}),false)) "selectedGrant",
 i.id "integrationId",i.external_id "externalId",i.lifecycle_revision "lifecycleRevision",i.access_revision "accessRevision",
 i.config,i.coverage,i.disabled_at "disabledAt",i.teardown_pending_at "teardownPendingAt",i.health_error IS NOT NULL unhealthy,
 s.id "secretId",s.kid,s.ciphertext,s.bind_target target,
 to_char(s.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') "updatedAt",
 k.status "keyStatus",k.retire_requested_at "retireRequestedAt",
 (extract(epoch from statement_timestamp())*1000)::float8 "nowMs",
 ${
   captureStartPat
     ? sql`t.target_versions "targetVersions",i.access_mode "accessMode",
       jsonb_build_object('integration',${tupleVersion("i")},'secret',${tupleVersion("s")},'key',${tupleVersion("k")}) "credentialVersions",
       ${gitDefinitionInventorySql(sql`(SELECT d.id,d.provider,${tupleVersion("d")} AS version
          FROM account_integrations d WHERE d.account_id=t.account_id
            AND d.provider IN ${gitDefinitionKinds})`)} "gitDefinitions",
       ${startPatDisjointSql(sql`i.id`)} "disjointGitDefinitions",
       (SELECT ${tupleVersion("g")} FROM account_integration_projects g
         WHERE g.account_integration_id=i.id AND g.project_id=t.project_id
           AND g.account_id=t.account_id AND i.access_mode='selected_projects') "grantVersion",`
     : sql.empty()
 }
 ${
   withDefaultRules
     ? sql`b.remote_id IS NOT NULL "branchRulesObserved",b.requires_signed_commits "requiresSignedCommits",b.read_error "branchRulesReadError"`
     : sql`false "branchRulesObserved",NULL::boolean "requiresSignedCommits",NULL::text "branchRulesReadError"`
 }
 FROM targets t ${remoteCandidateJoins(frozen?.integrationId)}
 ${
   withDefaultRules
     ? sql`LEFT JOIN project_branch_rules b ON b.project_id=t.project_id AND b.remote_id=t.remote_id
     AND b.git_provider=t.provider AND b.branch=t.default_branch`
     : sql``
 }
 ${expected ? sql`WHERE ${matchesAutomationWinnerSql(sql`${JSON.stringify(expected)}::jsonb`)}` : sql.empty()}
 `)
  ).rows;
}

function eligible(
  row: Row,
  target: Target,
  purpose: RemoteAnchor["purpose"],
  reportMissing?: (app: NonNullable<Result["deniedApp"]>) => void,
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
  let startPatVersions: StartPatVersions | undefined;
  if (kind === "github_app") {
    const config = githubAppInstallationConfigSchema.safeParse(row.config);
    if (!config.success) return null;
    const permissions = freshInstallationPermissions(config.data.capabilities, row.nowMs);
    if (
      permissions === null ||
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
    const missing = missingPushPermissions(permissions);
    if (missing.length) {
      reportMissing?.({ integrationId, permissions: missing });
      return null;
    }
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
      const { config, eligibleCoverage: dated, originalCoverage } = readPatSnapshot(row);
      const eligibleCoverage =
        row.selectedGrant &&
        matchesOriginalPatAttachment(anchor, originalCoverage[0]) &&
        config?.provider === row.provider
          ? originalCoverage
          : dated;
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
      if (
        anchor.purpose === "automation" &&
        anchor.projectId &&
        anchor.remoteId &&
        entry.verifiedAt !== null &&
        anchor.expiresAt === null &&
        row.disjointGitDefinitions &&
        row.gitDefinitions?.length &&
        row.targetVersions &&
        row.credentialVersions
      ) {
        const versions = {
          ...row.targetVersions,
          ...row.credentialVersions,
          definitions: row.gitDefinitions,
        };
        if (row.accessMode === "all_projects")
          startPatVersions = { ...versions, mode: row.accessMode };
        else if (row.accessMode === "selected_projects" && row.grantVersion)
          startPatVersions = { ...versions, mode: row.accessMode, grant: row.grantVersion };
      }
    } else {
      const config = gitlabBotConfigSchema.safeParse(row.config);
      if (!config.success || labelParts.kind !== "gitlab_bot") return null;
      const { writeEvidence, tokenExpiresAt, botUserId } = config.data;
      if (
        writeEvidence
          ? !writeEvidence.canPush ||
            writeEvidence.secretId !== secretId ||
            writeEvidence.updatedAt !== updatedAt
          : true
      )
        return null;
      const entry = row.coverage?.find(
        (e) => "kind" in e && e.path === labelParts.path && e.kind === labelParts.namespaceKind,
      );
      if (
        !entry ||
        !("kind" in entry) ||
        entry.accessLevel < 30 ||
        entry.membershipExpiresAt === undefined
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
    ...(startPatVersions ? { startPatVersions } : {}),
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

function earliest(a: string | null, b: string | null) {
  if (a === null) return b;
  return b === null || Date.parse(a) <= Date.parse(b) ? a : b;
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
  const legacy = remoteId && provider === "gitlab" && savedUrl.startsWith("http://");
  const repoUrl = legacy ? effectiveGitRepoUrl(savedUrl) : savedUrl;
  if (!repoUrl.startsWith("https://")) return null;
  const target = { accountId, projectId, remoteId, repoUrl, provider, forgeRepoId, defaultBranch };
  const repoOrigin = legacy ? repositoryCoordinates(repoUrl).origin : first.origin;
  const native = new Map<string, RemoteSelection>();
  const pats: RemoteSelection[] = [];
  const deniedApps: NonNullable<Result["deniedApp"]>[] = [];
  for (const row of rows) {
    const match = eligible(
      legacy ? { ...row, repoUrl, origin: repoOrigin } : row,
      target,
      purpose,
      (missing) => deniedApps.push(missing),
    );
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
  let connection = decideConnection(candidates, pats.length > 0);
  if (
    purpose === "webhook_admin" &&
    denied &&
    connection.candidate?.kind === "gitlab_bot" &&
    denied.integrationId === connection.integrationId &&
    denied.lifecycleRevision === connection.candidate.lifecycleRevision
  )
    connection = decideConnection([], pats.length > 0);
  const originals = pats.filter(
    ({ anchor }) =>
      originalPat(anchor) &&
      rows.some((r) => r.integrationId === anchor.integrationId && r.selectedGrant),
  );
  const preferred = originals.length === 1 ? originals[0] : undefined;
  const ambiguousPat = connection.kind === "pat" && pats.length > 1 && !preferred;
  const selection = ambiguousPat
    ? null
    : connection.integrationId
      ? (native.get(connection.integrationId) ?? null)
      : connection.kind === "pat"
        ? (preferred ?? pats[0] ?? null)
        : null;
  const problems = ambiguousPat
    ? [{ code: AMBIGUOUS_COVERAGE_PROBLEM, message: AMBIGUOUS_COVERAGE_MESSAGE }]
    : connection.problems.map((p) =>
        p.code === NO_CREDENTIAL_PROBLEM
          ? { ...p, message: "No eligible credential. Check repository coverage in Integrations." }
          : p,
      );
  const patRow =
    selection?.anchor.kind === "pat"
      ? rows.find((row) => row.integrationId === selection.anchor.integrationId)
      : undefined;
  return {
    target,
    deniedApp:
      !remoteId && !projectId && native.size === 0 && deniedApps.length === 1
        ? deniedApps[0]
        : undefined,
    selection,
    patOwnerEmail: patRow ? (readPatSnapshot(patRow).config?.owner.email ?? null) : null,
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
  expected?: RemoteAnchor,
  requireIdentity = false,
  captureStartPat = false,
) {
  if (!requests.length) return [];
  const groups = requests.map((): Row[] => []);
  for (const row of await readRows(
    db,
    requests,
    withDefaultRules,
    undefined,
    expected,
    requireIdentity,
    captureStartPat,
  ))
    groups[row.idx]?.push(row);
  return groups.map((rows) => decide(rows, purpose));
}

/** Credential diagnostics for the exact attached remote, independent of branch policy. */
export async function readRemoteCredentialConnection(
  db: AppDbOrTx,
  ref: RemoteRef,
): Promise<ProjectConnectionView | null> {
  return (await readRemoteCredentialConnectionAndAnchor(db, ref))?.connection ?? null;
}

/** Advisory view and matching anchor, from one complete resolver snapshot. */
export async function readRemoteCredentialConnectionAndAnchor(
  db: AppDbOrTx,
  ref: RemoteRef,
  captureStartPat = false,
) {
  const [result] = await resolve(db, [ref], "automation", false, undefined, false, captureStartPat);
  return result
    ? {
        connection: result.view,
        anchor: result.selection?.anchor ?? null,
        tryStaticStartPat: result.selection?.startPatVersions !== undefined,
      }
    : null;
}

/** Known owner emails of selected PATs, in request order. No token is issued. */
export async function remotePatOwnerEmails(db: AppDbOrTx, refs: readonly RemoteRef[]) {
  return (await resolve(db, refs, "automation")).map((result) => result?.patOwnerEmail ?? null);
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
      ...(r.deniedApp
        ? {
            missingAppPermissions: r.deniedApp.permissions,
            appRefreshIntegrationId: r.deniedApp.integrationId,
          }
        : {}),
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

/** Read-only discovery. Keep the selected installation permission snapshot
 * in the same statement; dispatch still checks the locked authority. */
export async function automationReaderBatch(
  db: AppDbOrTx,
  refs: readonly RemoteRef[],
  purpose: "automation" | "publication" = "automation",
) {
  if (!refs.length) return [];
  const groups = refs.map((): Row[] => []);
  for (const row of await readRows(db, { batch: refs }, false)) groups[row.idx]?.push(row);
  return groups.map((rows) => {
    const result = decide(rows, purpose);
    const anchor = result?.selection?.anchor;
    if (!anchor) return null;
    return {
      anchor,
      nowMs: result.nowMs,
      installation:
        anchor.kind === "github_app"
          ? rows.find((r) => r.integrationId === anchor.integrationId)?.config
          : null,
    };
  });
}

export async function requireRemoteSelection(
  db: AppDbOrTx,
  ref: Request,
  purpose: RemoteAnchor["purpose"] = "automation",
  options?: { requireIdentity: true },
) {
  const [result] = await resolve(db, [ref], purpose, false, undefined, options?.requireIdentity);
  if (!result?.selection) throw new CoverageChangedError();
  return { ...result.selection, nowMs: result.nowMs };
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
  purpose = "automation" as const,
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
  const rows = await readRows(db, [requestFor(anchor)], false, {
    integrationId: anchor.integrationId,
    deletionOwned: true,
  });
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
  options?: { branchIndependent?: true; captureStartPat?: true },
) {
  const request = requestFor(anchor);
  // A branch-independent automation read must pass the same winner fence as
  // its SQL wake/claim, in the same snapshot as full credential validation.
  const fence =
    options?.branchIndependent && anchor.purpose === "automation" && anchor.remoteId
      ? anchor
      : undefined;
  const [current] = await resolve(
    db,
    [request],
    anchor.purpose,
    false,
    fence,
    false,
    options?.captureStartPat === true,
  );
  if (!current?.selection) throw new CoverageChangedError();
  const expected = options?.branchIndependent
    ? { ...anchor, defaultBranch: current.selection.anchor.defaultBranch }
    : anchor;
  if (!isDeepStrictEqual(current.selection.anchor, expected)) throw new CoverageChangedError();
  return { ...current.selection, nowMs: current.nowMs };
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

interface CoverageOptions {
  sessionGate?: () => Promise<void>;
  deletionOwned?: boolean;
  nonWaiting?: true;
  batchSpawnCredentialLocks?: true;
}

interface ProjectCoverage {
  account: Awaited<ReturnType<typeof lockAccountDeletionAuthority>>;
  projects: Set<string>;
  revisions: Map<string, number>;
}
const projectCoverage = new WeakMap<Tx, Map<string, ProjectCoverage>>();

class StartPatBatchUnproved extends Error {}

export function staticStartPatCandidate(anchor: RemoteAnchor) {
  return (
    anchor.kind === "pat" &&
    anchor.purpose === "automation" &&
    anchor.expiresAt === null &&
    anchor.patMembershipExpiresAt === null &&
    !!anchor.slot &&
    !!anchor.projectId &&
    !!anchor.remoteId
  );
}

/** Re-enter the original transaction only when lock discovery could not prove
 * the shortcut, before the callback can make a write or send. */
export async function withStartPatFence<T>(
  db: AppDb,
  anchor: RemoteAnchor,
  enable: boolean,
  run: (tx: Tx, staticPat: boolean) => Promise<T>,
): Promise<T> {
  if (enable && db.$client instanceof Pool && staticStartPatCandidate(anchor)) {
    try {
      return await db.transaction((tx) => run(tx, true));
    } catch (error) {
      if (!(error instanceof StartPatBatchUnproved)) throw error;
    }
  }
  return db.transaction((tx) => run(tx, false));
}

async function proveStartPatLock<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (describeDbError(error)?.code === "55P03") throw new StartPatBatchUnproved();
    throw error;
  }
}

/**
 * Ordered lock-only acquisition for the positively proved static Start lane.
 * The statement snapshot predates the account key, so its outputs are only
 * locked identities; neither inventory nor eligibility is accepted from it.
 * The returned closure confirms both in a fresh read on this exact transaction.
 */
export async function lockStartPatCoverage(
  tx: Tx,
  anchor: RemoteAnchor,
  options: Pick<CoverageOptions, "sessionGate" | "nonWaiting"> = {},
) {
  const { accountId, projectId, remoteId, integrationId, slot } = anchor;
  if (!projectId || !remoteId || !slot) throw new StartPatBatchUnproved();
  const account = await lockAccountDeletionAuthority(tx, accountId, "share", {
    noWait: options.nonWaiting ?? (restarting() ? true : undefined),
  });
  assertAccountNotDeleting(account);
  await options.sessionGate?.();
  const { rows } = await proveStartPatLock(async () =>
    tx.execute<{
      integration: TupleVersion | null;
      secret: TupleVersion | null;
      key: TupleVersion | null;
      grant: TupleVersion | null;
      mode: string | null;
      definitions: GitDefinitionInventory;
    }>(sql`WITH start_pat_competitors AS MATERIALIZED (
      SELECT ${tryGitCoverageReadSql(accountId)} AS locked
    ), ${startPatDefinitionLockStages(sql`(SELECT ${accountId}::text FROM start_pat_competitors WHERE locked)`)},
    start_pat_definition AS MATERIALIZED (
      SELECT d.id,d.access_mode,d.version FROM start_pat_definitions d
      WHERE d.id=${integrationId} AND d.provider='git_pat'
        AND (SELECT jsonb_array_length(definitions) FROM start_pat_inventory)>0
    ), start_pat_secret AS MATERIALIZED (
      SELECT s.kid,${tupleVersion("s")} AS version FROM secrets s
      WHERE s.scope_id=(SELECT id FROM start_pat_definition)
        AND s.account_id=${accountId} AND s.scope='account' AND s.name=${SECRET_NAMES.gitPatToken}
        AND s.id=${slot.secretId}
      FOR SHARE NOWAIT
    ), start_pat_key AS MATERIALIZED (
      SELECT ${tupleVersion("k")} AS version FROM account_keys k
      WHERE k.id=(SELECT kid FROM start_pat_secret) AND k.id=${slot.kid} AND k.account_id=${accountId}
      FOR SHARE NOWAIT
    ), start_pat_project_gate AS MATERIALIZED (
      SELECT ${tryGitCoverageReadSql(accountId, projectId)} AS locked FROM start_pat_key
    ), start_pat_access AS MATERIALIZED (
      SELECT ${tupleVersion("g")} AS version FROM account_integration_projects g
      WHERE g.project_id=(SELECT ${projectId}::text FROM start_pat_project_gate WHERE locked)
        AND g.account_integration_id=(SELECT id FROM start_pat_definition WHERE access_mode='selected_projects')
        AND g.account_id=${accountId}
      FOR SHARE NOWAIT
    )
    SELECT (SELECT version FROM start_pat_definition) integration,
      (SELECT version FROM start_pat_secret) secret,(SELECT version FROM start_pat_key) key,
      (SELECT version FROM start_pat_access) AS "grant",
      (SELECT access_mode FROM start_pat_definition WHERE (SELECT locked FROM start_pat_project_gate)) mode,
      (SELECT definitions FROM start_pat_inventory) definitions`),
  );
  const held = rows[0];
  if (
    !held?.integration ||
    !held.secret ||
    !held.key ||
    (held.mode !== "all_projects" && (held.mode !== "selected_projects" || !held.grant))
  )
    throw new StartPatBatchUnproved();

  return async () => {
    const { rows: owners } = await proveStartPatLock(async () =>
      tx.execute<{ project: TupleVersion }>(sql`
        SELECT ${tupleVersion("p")} AS project FROM projects p
        WHERE p.account_id=${accountId} AND p.id=${projectId} FOR SHARE NOWAIT`),
    );
    const owner = owners[0];
    if (!owner) throw new StartPatBatchUnproved();
    const current = await currentRemoteSelection(tx, anchor, {
      branchIndependent: true,
      captureStartPat: true,
    }).catch((error) => {
      if (error instanceof CoverageChangedError) throw new StartPatBatchUnproved();
      throw error;
    });
    const versions = current.startPatVersions;
    if (
      !versions ||
      versions.mode !== held.mode ||
      !isDeepStrictEqual(versions.definitions, held.definitions) ||
      !isDeepStrictEqual(versions.integration, held.integration) ||
      !isDeepStrictEqual(versions.secret, held.secret) ||
      !isDeepStrictEqual(versions.key, held.key) ||
      !isDeepStrictEqual(versions.project, owner.project) ||
      (versions.mode === "selected_projects" && !isDeepStrictEqual(versions.grant, held.grant))
    )
      throw new StartPatBatchUnproved();
    return current;
  };
}

export function assertCoveragePrefix(tx: Tx, accountId: string) {
  if (!hasRemoteCoverageHeld(tx, accountId) && !projectCoverage.get(tx)?.has(accountId))
    throw Error("Remote coverage is not held");
}

export function assertProjectCoverage(tx: Tx, accountId: string, projectId: string) {
  if (
    !hasRemoteCoverageHeld(tx, accountId) &&
    !projectCoverage.get(tx)?.get(accountId)?.projects.has(projectId)
  )
    throw Error("Git project coverage is not held");
}

async function lockCredentialRows(tx: Tx, accountId: string) {
  await tx.execute(sql`SELECT id FROM secrets WHERE account_id=${accountId} AND scope='account'
 AND name IN (${SECRET_NAMES.gitPatToken},${SECRET_NAMES.gitlabBotToken}) FOR SHARE NOWAIT`);
  await tx.execute(sql`SELECT id FROM account_keys WHERE account_id=${accountId} FOR SHARE NOWAIT`);
}

/**
 * One statement for the credential owners a spawn needs. Each stage completes
 * before the next acquires, including empty inventories. The held access gates
 * or account UPDATE exclude inserts. This acquires owners only: spawn
 * separately reads the current key and credential winner.
 */
async function lockSpawnCredentialRows(
  tx: Tx,
  accountId: string,
  projectIds: readonly string[] | null,
) {
  const grants = projectIds
    ? sql`SELECT p.id FROM locked_integrations i
        CROSS JOIN jsonb_array_elements_text(${JSON.stringify(projectIds)}::jsonb) p(id)
        CROSS JOIN LATERAL (${selectedGrantSql(sql`i.id`, sql`p.id`, true)}) g
        WHERE i.access_mode='selected_projects'
          AND (SELECT count(*) FROM locked_integrations) >= 0`
    : sql`SELECT g.project_id FROM account_integration_projects g
        JOIN locked_integrations i ON i.id=g.account_integration_id
        WHERE (SELECT count(*) FROM locked_integrations) >= 0
        FOR SHARE OF g NOWAIT`;
  await tx.execute(sql`
    WITH locked_integrations AS MATERIALIZED (
      SELECT id,access_mode FROM account_integrations WHERE account_id=${accountId}
        AND provider IN ('github_app','gitlab_bot','git_pat') ORDER BY id
        ${projectIds ? sql`FOR KEY SHARE` : sql`FOR UPDATE`} NOWAIT
    ), locked_grants AS MATERIALIZED (
      ${grants}
    ), locked_secrets AS MATERIALIZED (
      SELECT id FROM secrets WHERE account_id=${accountId} AND scope='account'
        AND name IN (${SECRET_NAMES.gitPatToken},${SECRET_NAMES.gitlabBotToken})
        AND (SELECT count(*) FROM locked_grants) >= 0 FOR SHARE NOWAIT
    ), locked_keys AS MATERIALIZED (
      SELECT id FROM account_keys WHERE account_id=${accountId}
        AND (SELECT count(*) FROM locked_secrets) >= 0 FOR SHARE NOWAIT
    )
    SELECT (SELECT count(*) FROM locked_integrations), (SELECT count(*) FROM locked_grants),
      (SELECT count(*) FROM locked_secrets), (SELECT count(*) FROM locked_keys)
  `);
}

// Definition writers lock the integration FOR UPDATE. Single Selected changes
// take NO KEY UPDATE plus the exclusive project key, so revision comparisons
// belong after owner waits, never in the cached lock proof.
export async function lockProjectCoverage(
  tx: Tx,
  accountId: string,
  projectIds: readonly string[],
  options: CoverageOptions = {},
) {
  const scopes = projectCoverage.get(tx) ?? new Map<string, ProjectCoverage>();
  let scope = scopes.get(accountId);
  const account =
    scope?.account ??
    (await lockAccountDeletionAuthority(tx, accountId, "share", {
      noWait: options.nonWaiting ?? (restarting() ? true : undefined),
    }));
  if (!options.deletionOwned) assertAccountNotDeleting(account);
  await options.sessionGate?.();
  if (hasRemoteCoverageHeld(tx, accountId)) return account;
  if (!scope && options.batchSpawnCredentialLocks) {
    const ids = [...new Set(projectIds)].sort();
    await lockGitCoverageRead(tx, accountId, ids, { account: true });
    await lockSpawnCredentialRows(tx, accountId, ids);
    scopes.set(accountId, { account, projects: new Set(ids), revisions: new Map() });
    projectCoverage.set(tx, scopes);
    return account;
  }
  if (!scope) {
    await lockGitCoverageRead(tx, accountId);
    await tx.execute(sql`SELECT id FROM account_integrations WHERE account_id=${accountId}
 AND provider IN ('github_app','gitlab_bot','git_pat') ORDER BY id FOR KEY SHARE NOWAIT`);
    await lockCredentialRows(tx, accountId);
    scope = { account, projects: new Set(), revisions: new Map() };
    scopes.set(accountId, scope);
    projectCoverage.set(tx, scopes);
  }
  const ids = [...new Set(projectIds)].filter((id) => !scope.projects.has(id)).sort();
  if (ids.length) {
    await lockGitCoverageRead(tx, accountId, ids);
    await tx.execute(sql`SELECT p.id FROM account_integrations i
      CROSS JOIN jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb) p(id)
      CROSS JOIN LATERAL (${selectedGrantSql(sql`i.id`, sql`p.id`, true)}) g
      WHERE i.account_id=${accountId} AND i.provider IN ('github_app','gitlab_bot','git_pat')
      AND i.access_mode='selected_projects'`);
    for (const id of ids) scope.projects.add(id);
  }
  return account;
}

// Retain only successfully validated frozen grants. Machine inputs have a
// separate epoch/current-winner rule, not frozen access revision semantics.
export function retainAccessRevision(tx: Tx, anchor: RemoteAnchor) {
  const scope = projectCoverage.get(tx)?.get(anchor.accountId);
  if (!scope) return;
  const previous = scope.revisions.get(anchor.integrationId);
  if (previous !== undefined && previous !== anchor.accessRevision)
    throw new CoverageChangedError();
  scope.revisions.set(anchor.integrationId, anchor.accessRevision);
}

type AccessRevision = Pick<RemoteAnchor, "integrationId" | "accessRevision">;

// Read every participant in one post-wait snapshot, including any linked checkout.
export async function checkRetainedAccess(tx: Tx, additional: readonly AccessRevision[] = []) {
  const anchors = [...additional];
  for (const scope of projectCoverage.get(tx)?.values() ?? []) {
    for (const [integrationId, accessRevision] of scope.revisions)
      anchors.push({ integrationId, accessRevision });
  }
  await assertAccessRevisions(tx, anchors);
}

export async function assertAccessRevisions(tx: Tx, anchors: readonly AccessRevision[]) {
  if (!anchors.length) return;
  const expected = anchors.map((a) => [a.integrationId, a.accessRevision]);
  const { rows } =
    await tx.execute(sql`SELECT 1 FROM jsonb_array_elements(${JSON.stringify(expected)}::jsonb) a
    LEFT JOIN account_integrations i ON i.id=a->>0
    WHERE i.access_revision IS DISTINCT FROM (a->>1)::integer LIMIT 1`);
  if (rows.length) throw new CoverageChangedError();
}

/** Delivery and replay leave pending work to deletion once the account fence closes. */
export async function lockLiveRemoteCoverage(tx: Tx, accountId: string, projectId: string) {
  const rows = await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(and(eq(accounts.id, accountId), isNull(accounts.deletionStartedAt)))
    .for("share", restarting() ? { noWait: true } : undefined);
  if (!rows.length) return false;
  await lockProjectCoverage(tx, accountId, [projectId]);
  return true;
}

export async function lockRemoteCoverage(tx: Tx, accountId: string, options: CoverageOptions = {}) {
  const account = await lockAccountDeletionAuthority(tx, accountId, "update", {
    noWait: options.nonWaiting ?? (restarting() ? true : undefined),
  });
  if (!options.deletionOwned) assertAccountNotDeleting(account);
  await options.sessionGate?.();
  if (options.batchSpawnCredentialLocks) {
    await lockSpawnCredentialRows(tx, accountId, null);
  } else {
    await tx.execute(sql`SELECT id FROM account_integrations WHERE account_id=${accountId}
 AND provider IN ('github_app','gitlab_bot','git_pat') ORDER BY id FOR UPDATE NOWAIT`);
    await tx.execute(sql`SELECT g.project_id FROM account_integration_projects g JOIN account_integrations i ON i.id=g.account_integration_id
 WHERE i.account_id=${accountId} AND i.provider IN ('github_app','gitlab_bot','git_pat') FOR SHARE OF g NOWAIT`);
    await lockCredentialRows(tx, accountId);
  }
  const held = coverageLocks.get(tx) ?? new Set<string>();
  held.add(accountId);
  coverageLocks.set(tx, held);
  return account;
}

/**
 * Every change to a remote's identity, state, default branch or automation holds
 * its project row, so this lock fences a remote that is read afterwards.
 */
export async function lockRemoteFenceProject(
  tx: Tx,
  { accountId, projectId }: Pick<RemoteAnchor, "accountId" | "projectId">,
  mode: "read" | "attach" = "read",
  options?: { useHeldNormalProject?: true },
) {
  if (
    projectId === null ||
    (mode === "read" &&
      options?.useHeldNormalProject &&
      normalWorkProjectAccount(tx, projectId) === accountId)
  )
    return;
  // Match insertProjectRemote up front: a later SHARE → UPDATE upgrade can wait past expiry.
  const lock = mode === "attach" ? sql`FOR UPDATE` : sql`FOR SHARE`;
  await tx.execute(
    sql`SELECT id FROM projects WHERE account_id=${accountId} AND id=${projectId} ${lock} NOWAIT`,
  );
}

/** Also exclude the writers that change only the remote row: hook state and the conflict marker. */
export async function lockRemoteFenceTarget(
  tx: Tx,
  target: Pick<RemoteAnchor, "accountId" | "projectId" | "remoteId">,
  mode: "read" | "attach" = "read",
  options?: { useHeldNormalProject?: true },
) {
  const { accountId, projectId, remoteId } = target;
  await lockRemoteFenceProject(tx, target, mode, options);
  if (remoteId !== null)
    await tx.execute(
      sql`SELECT id FROM project_git_remotes WHERE account_id=${accountId} AND project_id=${projectId} AND id=${remoteId} FOR SHARE NOWAIT`,
    );
}

/** The normal provider fence already holds this exact project FOR SHARE or stronger. */
export async function lockMemberPublicationRemote(
  tx: Tx,
  target: { accountId: string; projectId: string; remoteId: string },
) {
  const { accountId, projectId, remoteId } = target;
  await lockRemoteFenceProject(tx, target, "read", { useHeldNormalProject: true });
  const [remote] = await tx
    .select()
    .from(projectGitRemotes)
    .where(
      and(
        eq(projectGitRemotes.accountId, accountId),
        eq(projectGitRemotes.projectId, projectId),
        eq(projectGitRemotes.id, remoteId),
      ),
    )
    .for("share", { noWait: true });
  return remote;
}

/** Call under full or exact project coverage, immediately before the synchronous send or commit. */
export async function finishRemoteFence(
  tx: Tx,
  anchor: RemoteAnchor,
  pinnedId?: string,
  mode: "read" | "attach" = "read",
  options?: {
    branchIndependent?: true;
    expectedRecoveryVersion?: string;
    useHeldNormalProject?: true;
  },
) {
  const expectedRecoveryVersion = options?.expectedRecoveryVersion;
  if (expectedRecoveryVersion === undefined) {
    await lockRemoteFenceProject(tx, anchor, mode, options);
  } else {
    await lockRemoteFenceTarget(tx, anchor, mode, options);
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
