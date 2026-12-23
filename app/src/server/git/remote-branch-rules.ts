import { and, eq, sql } from "drizzle-orm";
import {
  GITHUB_APP_ADMINISTRATION_READ_REQUIRED,
  signedCommitsBaseMessage,
} from "@/lib/connection-label";
import { normalizeBranchName } from "@/lib/git-ref";
import type { AppDb } from "@/server/db/client";
import { projectBranchRules } from "@/server/db/schema";
import { assertRuntimeIoOutsideTransaction } from "@/server/db/transaction-scope";
import { CoverageChangedError } from "./coverage-changed-error";
import { executeWithGitCompetitorBarrier, tryGitCoverageReadSql } from "./coverage-gates";
import {
  GithubAppAdministrationReadRequiredError,
  GitProviderError,
  SigningCredentialRefusal,
  SignedCommitsRequiredError,
} from "./errors";
import {
  assertAccessRevisions,
  finishRemoteFence,
  lockProjectCoverage,
  lockStartPatCoverage,
  lockRemoteFenceTarget,
  remoteBranchRuleSelection,
  startPatDefinitionLockStages,
  withStartPatFence,
  type RemoteAnchor,
  type RemoteRef,
  type StartPatVersions,
} from "./remote-connection";
import type { RuntimeGitProvider } from "./provider";
import { createRemoteProvider, type SelectedBranchProvider } from "./remote-credentials";
import type { RemoteHookTarget } from "./remote-hook-contracts";
import { RuntimeRequiredError } from "./runtime-required";
import { CommandNotDispatchedError } from "@/server/runtime/command-errors";
import { GITHUB_BRANCH_POLICY_EVIDENCE_CAPABILITY } from "@/server/runtime/protocol";
import { limitLockWaits } from "@/server/runtime/authority-gate";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { withUnsentDispatchContention } from "@/server/task-state/effects/lock-contention";
import type { Tx } from "@/server/task-state/tx";

interface RemoteBranchTarget extends Pick<RemoteHookTarget, "forgeRepoId"> {
  defaultBranch: string;
  anchor: RemoteAnchor;
}

function branchName(raw: string): string {
  const branch = normalizeBranchName(raw);
  if (!branch.ok || !branch.value) throw new GitProviderError("Invalid branch name.");
  return branch.value;
}

async function branchTarget(db: AppDb, ref: RemoteRef): Promise<RemoteBranchTarget> {
  const scope = await remoteBranchRuleSelection(db, ref);
  if (!scope.anchor) throw new CoverageChangedError();
  return { ...scope, anchor: scope.anchor };
}

type RuleReadError = typeof GITHUB_APP_ADMINISTRATION_READ_REQUIRED | null;

/**
 * Online settlements re-reserve and read again, at most this many times in
 * all, while another reservation supersedes theirs with the fence intact.
 */
export const SIGNING_SETTLEMENT_ATTEMPTS = 3;

/**
 * A rule read that observed nothing is inconclusive: no runtime, a timeout,
 * a transient or rate-limited reply, or a missing Administration read.
 * Repository binding and credential refusals are not rule observations and
 * rethrow.
 */
export function classifyRuleReadFailure(error: Error): { readError: RuleReadError } {
  if (error instanceof GithubAppAdministrationReadRequiredError)
    return { readError: GITHUB_APP_ADMINISTRATION_READ_REQUIRED };
  if (
    error instanceof RuntimeRequiredError ||
    (error instanceof GitProviderError &&
      (error.errorClass === "transient" ||
        error.errorClass === "rate_limited" ||
        error.errorClass === "deadline"))
  )
    return { readError: null };
  throw error;
}

async function observeSigningRule(
  provider: Pick<RuntimeGitProvider, "branchRules">,
  branch: string,
  scoped = true,
): Promise<{
  required: boolean | null;
  readError: RuleReadError;
  refusal?: SigningCredentialRefusal;
}> {
  try {
    const { requiresSignedCommits: required, credentialRejected } =
      await provider.branchRules(branch);
    if (scoped && credentialRejected) {
      if (required) return { required, readError: null, refusal: new SigningCredentialRefusal() };
      throw new GitProviderError(
        "GitHub rejected the signing policy credential.",
        401,
        "unauthorized",
      );
    }
    return { required, readError: null };
  } catch (error) {
    return { required: null, ...classifyRuleReadFailure(error as Error) };
  }
}

/** No runtime could take the evidence read: none, or only ones without its capability. */
function evidenceRuntimeAbsent(error: Error) {
  return (
    error instanceof RuntimeRequiredError ||
    (error instanceof CommandNotDispatchedError &&
      error.missingCapabilities?.includes(GITHUB_BRANCH_POLICY_EVIDENCE_CAPABILITY) === true)
  );
}

async function observeBranchPolicyEvidence(
  provider: Pick<RuntimeGitProvider, "branchPolicyEvidence">,
  branch: string,
): Promise<{ policy: boolean | null; runtimeAbsent: boolean }> {
  try {
    const policy = await provider.branchPolicyEvidence(branch);
    return { policy: policy?.requiresSignedCommits ?? null, runtimeAbsent: false };
  } catch (error) {
    if (evidenceRuntimeAbsent(error as Error)) return { policy: null, runtimeAbsent: true };
    classifyRuleReadFailure(error as Error);
    return { policy: null, runtimeAbsent: false };
  }
}

/**
 * The signing policy a branch would get, from the evidence read: `null` when
 * undecided or no runtime can read it. Binding, identity and credential
 * refusals rethrow.
 */
export async function readBranchPolicyEvidence(
  provider: Pick<RuntimeGitProvider, "branchPolicyEvidence">,
  branch: string,
): Promise<boolean | null> {
  return (await observeBranchPolicyEvidence(provider, branch)).policy;
}

/**
 * The editor's rule read for one exact branch: the provider's top-level rule
 * now (`null` when inconclusive) and the rule retained for that branch.
 * Writes nothing.
 */
export async function readEditorBranchSigningRule(
  db: AppDbOrTx,
  ref: RemoteRef,
  provider: Pick<RuntimeGitProvider, "branchRules">,
  forgeRepoId: string | null,
  branch: string,
): Promise<{ top: boolean | null; retained: boolean | null }> {
  const { required: top, refusal } = await observeSigningRule(provider, branch);
  if (refusal) throw refusal;
  const retained = forgeRepoId ? await readObservedSigningRule(db, ref, forgeRepoId, branch) : null;
  return { top, retained };
}

/**
 * The scoped check's verdict: an observed top-level rule decides; else the
 * evidence, with a retained signing rule still winning; else the retained
 * rule, not observed.
 */
export function combineEditorBranchRule(
  rule: { top: boolean | null; retained: boolean | null },
  branchPolicy: boolean | null,
): { requiresSignedCommits: boolean | null; signingRuleObserved: boolean } {
  if (rule.top !== null) return { requiresSignedCommits: rule.top, signingRuleObserved: true };
  if (branchPolicy !== null)
    return {
      requiresSignedCommits: branchPolicy || rule.retained === true,
      signingRuleObserved: true,
    };
  return { requiresSignedCommits: rule.retained, signingRuleObserved: false };
}

async function readObservedSigningRule(
  db: AppDbOrTx,
  ref: RemoteRef,
  forgeRepoId: string,
  branch: string,
) {
  const [existing] = await db
    .select({ required: projectBranchRules.requiresSignedCommits })
    .from(projectBranchRules)
    .where(
      and(
        eq(projectBranchRules.projectId, ref.projectId),
        eq(projectBranchRules.remoteId, ref.remoteId),
        sql`exists(select from project_git_remotes r where r.id=${projectBranchRules.remoteId} and r.forge_repo_id=${forgeRepoId})`,
        eq(projectBranchRules.branch, branch),
      ),
    );
  return existing?.required ?? null;
}

interface SettlementOptions {
  branchIndependent?: true;
  /** A first start: cap lock waits and report contention as unsent, so its owner retries. */
  firstStart?: true;
  singleRead?: true;
  tryStaticStartPat?: true;
}

/** The rule transactions contain no provider call, so contention in one never follows its send. */
function reportRuleContention<T>(options: SettlementOptions | undefined, run: () => Promise<T>) {
  return options?.firstStart ? withUnsentDispatchContention("branch signing rule", run) : run();
}

function settlementTarget(anchor: RemoteAnchor) {
  const { accountId, projectId, remoteId, forgeRepoId } = anchor;
  if (!projectId || !remoteId || !forgeRepoId) throw new CoverageChangedError();
  return { accountId, projectId, remoteId, forgeRepoId };
}

/** Reserve the branch's rule row under the coverage fence; a newer reservation supersedes it. */
async function reserveSigningObservation(
  db: AppDb,
  anchor: RemoteAnchor,
  branch: string,
  options?: SettlementOptions,
) {
  const { accountId, projectId, remoteId } = settlementTarget(anchor);
  const reserve = async (tx: Tx, staticPat: boolean) => {
    if (options?.firstStart) await limitLockWaits(tx);
    let startPatVersions: StartPatVersions | undefined;
    if (staticPat) {
      const finish = await lockStartPatCoverage(tx, anchor);
      ({ startPatVersions } = await finish());
    } else {
      await lockProjectCoverage(tx, accountId, [projectId]);
      await finishRemoteFence(tx, anchor, undefined, "read", options);
    }
    const {
      rows: [row],
    } = await tx.execute<{
      checkedAt: string;
      requiresSignedCommits: boolean | null;
    }>(sql`insert into ${projectBranchRules}
        ("remote_id","project_id","repo_url","git_provider","branch","checked_at")
        values (${remoteId},${projectId},${anchor.repoUrl},${anchor.provider},${branch},date_trunc('milliseconds', clock_timestamp()))
        on conflict ("remote_id","branch") do update set
          "repo_url"=excluded."repo_url","git_provider"=excluded."git_provider",
          "checked_at"=greatest(date_trunc('milliseconds', clock_timestamp()), ${projectBranchRules.checkedAt} + interval '1 millisecond')
        returning to_char("checked_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') "checkedAt",
          "requires_signed_commits" "requiresSignedCommits"`);
    await assertAccessRevisions(tx, [anchor]);
    return row && { ...row, startPatVersions };
  };
  const reservation = await reportRuleContention(options, () =>
    withStartPatFence(db, anchor, options?.tryStaticStartPat === true, reserve),
  );
  if (!reservation) throw new CoverageChangedError();
  return reservation;
}

function exactTuple(alias: string, [ctid, xmin]: readonly [string, string]) {
  const row = sql.identifier(alias);
  return sql`${row}.ctid=${ctid}::tid AND ${row}.xmin=${xmin}::xid`;
}

/** Reprove the exact static winner on locked current tuples, not snapshot join siblings. */
async function settleStaticStartPat(
  db: AppDb,
  anchor: RemoteAnchor,
  versions: StartPatVersions,
  branch: string,
  checkedAt: string,
  required: boolean,
  readError: RuleReadError,
) {
  const { accountId, projectId, remoteId } = settlementTarget(anchor);
  if (!anchor.slot) return null;
  const { slot, integrationId, accessRevision } = anchor;
  const grant =
    versions.mode === "selected_projects"
      ? sql`SELECT g.project_id FROM account_integration_projects g
          WHERE g.project_id=(SELECT ${projectId}::text FROM project_gate WHERE locked)
            AND g.account_integration_id=${integrationId} AND g.account_id=${accountId}
            AND ${exactTuple("g", versions.grant)} FOR SHARE NOWAIT`
      : sql`SELECT ${projectId}::text AS project_id FROM project_gate WHERE locked`;
  // The account session key excludes inserts (including disabled definitions).
  // Every owner lock depends on the preceding materialized result and is
  // NOWAIT. EPQ must recheck the tuple version when a row changed after the
  // snapshot. Identical definition versions preserve structural disjointness;
  // no competitor is excluded by a time-dependent input or absent grant.
  const result = await executeWithGitCompetitorBarrier<{ required: boolean }>(
    db,
    accountId,
    sql`WITH start_pat_account AS MATERIALIZED (
      SELECT a.id FROM accounts a
      WHERE a.id=${accountId} AND ${exactTuple("a", versions.account)} FOR SHARE NOWAIT
    ), ${startPatDefinitionLockStages(sql`(SELECT id FROM start_pat_account)`)},
    start_pat_integration AS MATERIALIZED (
      SELECT i.id FROM start_pat_definitions i
      WHERE i.id=${integrationId}
        AND i.provider='git_pat' AND i.access_mode=${versions.mode}
        AND i.access_revision=${accessRevision} AND i.version=${JSON.stringify(versions.integration)}::jsonb
        AND (SELECT definitions FROM start_pat_inventory)=${JSON.stringify(versions.definitions)}::jsonb
    ), start_pat_slot AS MATERIALIZED (
      SELECT s.kid FROM secrets s
      WHERE s.scope_id=(SELECT id FROM start_pat_integration)
        AND s.account_id=${accountId} AND s.id=${slot.secretId}
        AND ${exactTuple("s", versions.secret)} FOR SHARE NOWAIT
    ), start_pat_key AS MATERIALIZED (
      SELECT k.id FROM account_keys k
      WHERE k.id=(SELECT kid FROM start_pat_slot)
        AND k.account_id=${accountId} AND ${exactTuple("k", versions.key)} FOR SHARE NOWAIT
    ), project_gate AS MATERIALIZED (
      SELECT ${tryGitCoverageReadSql(accountId, projectId)} AS locked FROM start_pat_key
    ), start_pat_grant AS MATERIALIZED (
      ${grant}
    ), start_pat_project AS MATERIALIZED (
      SELECT p.id FROM projects p
      WHERE p.id=(SELECT project_id FROM start_pat_grant)
        AND p.account_id=${accountId} AND ${exactTuple("p", versions.project)} FOR SHARE NOWAIT
    ), start_pat_remote AS MATERIALIZED (
      SELECT r.id FROM project_git_remotes r
      WHERE r.project_id=(SELECT id FROM start_pat_project)
        AND r.account_id=${accountId} AND r.id=${remoteId} AND ${exactTuple("r", versions.remote)}
    ), start_pat_rule AS MATERIALIZED (
      SELECT b.remote_id FROM project_branch_rules b
      WHERE b.remote_id=(SELECT id FROM start_pat_remote) AND b.project_id=${projectId}
        AND b.branch=${branch} AND b.checked_at=${checkedAt}::timestamptz FOR NO KEY UPDATE NOWAIT
    )
    UPDATE project_branch_rules b SET requires_signed_commits=${required},read_error=${readError}
    WHERE b.remote_id=(SELECT remote_id FROM start_pat_rule) AND b.project_id=${projectId}
      AND b.branch=${branch} AND b.checked_at=${checkedAt}::timestamptz
    RETURNING b.requires_signed_commits AS required`,
  );
  const applied = result?.rows[0];
  return applied ? { applied: true, stored: applied.required } : null;
}

async function settleSigningObservation(
  db: AppDb,
  anchor: RemoteAnchor,
  branch: string,
  read: () => ReturnType<typeof observeSigningRule>,
  options?: SettlementOptions,
) {
  assertRuntimeIoOutsideTransaction("ProviderOp");
  const { accountId, projectId, remoteId, forgeRepoId } = settlementTarget(anchor);
  const reservation = await reserveSigningObservation(db, anchor, branch, options);

  // Provider I/O is outside the reservation and settlement transactions.
  const { required, readError } = await read();
  const effective = required ?? reservation.requiresSignedCommits;

  return db.transaction(async (tx) => {
    await lockProjectCoverage(tx, accountId, [projectId]);
    await finishRemoteFence(tx, anchor, undefined, "read", options);
    const [applied] = await tx
      .update(projectBranchRules)
      .set({ requiresSignedCommits: effective, readError })
      .where(
        and(
          eq(projectBranchRules.projectId, projectId),
          eq(projectBranchRules.remoteId, remoteId),
          eq(projectBranchRules.branch, branch),
          sql`${projectBranchRules.checkedAt} = ${reservation.checkedAt}::timestamptz`,
        ),
      )
      .returning({
        required: projectBranchRules.requiresSignedCommits,
        checkedAt: sql<string>`to_char(${projectBranchRules.checkedAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      });
    // Only the owner of the current reservation can commit its response.
    if (!applied) throw new CoverageChangedError();
    await assertAccessRevisions(tx, [anchor]);
    return {
      accountId,
      projectId,
      remoteId,
      forgeRepoId,
      branch,
      checkedAt: applied.checkedAt,
      requiresSignedCommits: applied.required,
    };
  });
}

/**
 * The guarded settlement for online callers (the Recheck and the pinned
 * start). `observed` is this caller's own observation (`null` when it read
 * nothing definitive); `stored` is the durable rule after it. A definitive
 * observation is stored only while this caller's reservation is current;
 * `null` stores nothing. A reservation superseded with the fence intact
 * re-reserves and reads again, at most `SIGNING_SETTLEMENT_ATTEMPTS` times:
 * an own `true` blocks even uncommitted, an own `false` counts only once
 * committed, and still contended with no own definitive one is `contended`,
 * no verdict. Only a fence failure (coverage removed or changed) fails, as
 * lost access.
 */
async function settleOnlineSigningObservation(
  db: AppDb,
  anchor: RemoteAnchor,
  branch: string,
  read: () => ReturnType<typeof observeSigningRule>,
  options?: SettlementOptions,
): Promise<{ observed: boolean | null; stored: boolean | null; contended: boolean }> {
  assertRuntimeIoOutsideTransaction("ProviderOp");
  const { accountId, projectId, remoteId } = settlementTarget(anchor);
  const current = and(
    eq(projectBranchRules.projectId, projectId),
    eq(projectBranchRules.remoteId, remoteId),
    eq(projectBranchRules.branch, branch),
  );
  for (let attempt = 1; ; attempt++) {
    const reservation = await reserveSigningObservation(db, anchor, branch, options);
    // Provider I/O is outside the reservation and settlement transactions.
    const { required, readError, refusal } = await read();
    const fast =
      required !== null && reservation.startPatVersions
        ? await settleStaticStartPat(
            db,
            anchor,
            reservation.startPatVersions,
            branch,
            reservation.checkedAt,
            required,
            readError,
          )
        : null;
    const settled =
      fast ??
      (await reportRuleContention(options, () =>
        db.transaction(async (tx) => {
          if (options?.firstStart) await limitLockWaits(tx);
          await lockProjectCoverage(tx, accountId, [projectId]);
          await finishRemoteFence(tx, anchor, undefined, "read", options);
          const [applied] =
            required === null
              ? []
              : await tx
                  .update(projectBranchRules)
                  .set({ requiresSignedCommits: required, readError })
                  .where(
                    and(
                      current,
                      sql`${projectBranchRules.checkedAt} = ${reservation.checkedAt}::timestamptz`,
                    ),
                  )
                  .returning({ required: projectBranchRules.requiresSignedCommits });
          await assertAccessRevisions(tx, [anchor]);
          if (applied) return { applied: true, stored: applied.required };
          const [row] = await tx
            .select({
              required: projectBranchRules.requiresSignedCommits,
              owned: sql<boolean>`${projectBranchRules.checkedAt} = ${reservation.checkedAt}::timestamptz`,
            })
            .from(projectBranchRules)
            .where(current);
          return { applied: required === null && row?.owned, stored: row?.required ?? null };
        }),
      ));
    // Preserve a mixed reply's veto before refusing access, outside the transaction.
    if (refusal) throw refusal;
    if (settled.applied || required)
      return { observed: required, stored: settled.stored, contended: false };
    if (options?.singleRead || attempt >= SIGNING_SETTLEMENT_ATTEMPTS)
      return { observed: null, stored: settled.stored, contended: true };
  }
}

/**
 * A Recheck of one exact branch: the ordinary rule read, else the evidence,
 * settled by this caller alone. Decisions use `observed ?? stored`; only an
 * observation answers `signingRuleObserved`, and contention answers nothing.
 */
export async function recheckEditorBranchSigningRule(
  db: AppDb,
  ref: RemoteRef,
  branch: string,
): Promise<{ requiresSignedCommits: boolean | null; signingRuleObserved: boolean }> {
  assertRuntimeIoOutsideTransaction("ProviderOp");
  const { anchor } = await branchTarget(db, ref);
  const provider = await createRemoteProvider(db, ref, anchor);
  const { observed, stored, contended } = await settleOnlineSigningObservation(
    db,
    anchor,
    branch,
    async () => {
      const ordinary = await observeSigningRule(provider, branch);
      if (ordinary.required !== null) return ordinary;
      return {
        required: await readBranchPolicyEvidence(provider, branch),
        readError: ordinary.readError,
      };
    },
  );
  if (contended)
    throw new GitProviderError(
      "The branch's signing policy could not be confirmed yet.",
      503,
      "transient",
    );
  return { requiresSignedCommits: observed ?? stored, signingRuleObserved: observed !== null };
}

/**
 * Before creating a missing selected branch: a fresh ordinary rule read,
 * else the evidence, settled by this caller alone. Returns only when its own
 * committed observation is `false`. Signing → the signing error; no runtime
 * able to read the evidence → `RuntimeRequiredError`; anything else
 * undecided, or contended, → a transient error. Refusals propagate.
 */
export async function settleSelectedMissingBranchPolicy(
  db: AppDb,
  { anchor, provider }: SelectedBranchProvider,
  branch: string,
): Promise<void> {
  const evidence = { runtimeAbsent: false };
  const { observed, contended } = await settleOnlineSigningObservation(
    db,
    anchor,
    branch,
    async () => {
      const ordinary = await observeSigningRule(provider, branch);
      if (ordinary.required !== null) return ordinary;
      const read = await observeBranchPolicyEvidence(provider, branch);
      evidence.runtimeAbsent = read.runtimeAbsent;
      return { required: read.policy, readError: ordinary.readError };
    },
    { branchIndependent: true, firstStart: true },
  );
  if (observed === true) throw new SignedCommitsRequiredError(branch);
  if (observed === false) return;
  if (!contended && evidence.runtimeAbsent)
    throw new RuntimeRequiredError("Connect a runtime that can read this branch's signing policy.");
  throw new GitProviderError(
    "The branch's signing policy could not be confirmed yet.",
    503,
    "transient",
  );
}

/**
 * The pinned start's check of an existing selected branch: a fresh rule read
 * settled by this caller alone, deciding from its own observation, else the
 * stored rule. Still contended → a transient error, never lost access.
 * Signing evidence can block, but cannot authorize a checkout or stand in for
 * branch lookup.
 */
export async function assertSelectedRemoteBranchRules(
  db: AppDb,
  { anchor, provider }: SelectedBranchProvider,
  branch: string,
  options?: Pick<SettlementOptions, "firstStart">,
): Promise<void> {
  const { observed, stored, contended } = await settleOnlineSigningObservation(
    db,
    anchor,
    branch,
    () => observeSigningRule(provider, branch),
    { branchIndependent: true, ...options },
  );
  if (contended)
    throw new GitProviderError(
      "The branch's signing policy could not be confirmed yet.",
      503,
      "transient",
    );
  if (observed ?? stored) throw new SignedCommitsRequiredError(branch);
}

/** Use one matched-runtime response without allowing existence to bypass signing settlement. */
export async function settleFirstStartBranch(
  db: AppDb,
  { anchor, provider, tryStaticStartPat }: SelectedBranchProvider,
  input: { branch: string; runtimeId: string; taskId: string },
): Promise<{ exists: boolean }> {
  let existence: () => { exists: boolean } = () => {
    throw new CoverageChangedError();
  };
  const { observed, stored, contended } = await settleOnlineSigningObservation(
    db,
    anchor,
    input.branch,
    () =>
      observeSigningRule(
        {
          async branchRules() {
            let result;
            try {
              result = await provider.checkStartBranch(
                tryStaticStartPat ? { ...input, tryStaticStartPat } : input,
                classifyRuleReadFailure,
              );
            } catch (error) {
              existence = () => {
                throw error;
              };
              throw error;
            }
            existence = () => {
              if (!result.existence.ok) throw result.existence.error;
              return result.existence.value;
            };
            if (!result.signing.ok) throw result.signing.error;
            return result.signing.value;
          },
        },
        input.branch,
      ),
    { branchIndependent: true, firstStart: true, singleRead: true, tryStaticStartPat },
  );
  if (contended)
    throw new GitProviderError(
      "The branch's signing policy could not be confirmed yet.",
      503,
      "transient",
    );
  if (observed ?? stored) throw new SignedCommitsRequiredError(input.branch);
  return existence();
}

function refresh(db: AppDb, ref: RemoteRef, { anchor }: RemoteBranchTarget, branch: string) {
  return settleSigningObservation(db, anchor, branch, async () => {
    const provider = await createRemoteProvider(db, ref, anchor);
    return observeSigningRule(provider, branch, false);
  });
}

/** Refresh only this attached remote; omitted branch means its own default branch. */
export async function refreshRemoteBranchRules(
  db: AppDb,
  ref: RemoteRef,
  branch?: string,
): Promise<boolean | null> {
  assertRuntimeIoOutsideTransaction("ProviderOp");
  const scope = await branchTarget(db, ref);
  return (await refresh(db, ref, scope, branchName(branch ?? scope.defaultBranch)))
    .requiresSignedCommits;
}

async function checkSshBranchRules(db: AppDb, ref: RemoteRef, branch: string) {
  const outcome = await db.transaction(async (tx) => {
    await lockProjectCoverage(tx, ref.accountId, [ref.projectId]);
    await lockRemoteFenceTarget(tx, ref);
    const scope = await remoteBranchRuleSelection(tx, ref);
    if (scope.anchor) return { scope: { ...scope, anchor: scope.anchor } };
    if (!scope.missingCredential) throw new CoverageChangedError();
    return { required: await readObservedSigningRule(tx, ref, scope.forgeRepoId, branch) };
  });
  // Only an initially credential-less SSH check can use the advisory cache path.
  return outcome.scope
    ? (await refresh(db, ref, outcome.scope, branch)).requiresSignedCommits
    : outcome.required;
}

/** Unknown is advisory. Stale identity or authority is not a successful check. */
export async function assertRemoteBranchRules(
  db: AppDb,
  ref: RemoteRef,
  branch: string,
  options: { transport?: "api" | "ssh" } = {},
): Promise<void> {
  assertRuntimeIoOutsideTransaction("ProviderOp");
  const normalized = branchName(branch);
  const required =
    options.transport === "ssh"
      ? await checkSshBranchRules(db, ref, normalized)
      : (await refresh(db, ref, await branchTarget(db, ref), normalized)).requiresSignedCommits;
  if (required) throw new GitProviderError(signedCommitsBaseMessage(normalized));
}

/** Recheck the remote's default and previously observed bases, never another remote's bases. */
export async function refreshRemoteSettingsBranchRules(db: AppDb, ref: RemoteRef): Promise<void> {
  assertRuntimeIoOutsideTransaction("ProviderOp");
  const scope = await branchTarget(db, ref);
  const known = await db
    .select({ branch: projectBranchRules.branch })
    .from(projectBranchRules)
    .where(
      and(
        eq(projectBranchRules.projectId, ref.projectId),
        eq(projectBranchRules.remoteId, ref.remoteId),
      ),
    );
  const branches = new Set([scope.defaultBranch, ...known.map(({ branch }) => branch)]);
  for (const branch of branches) await refresh(db, ref, scope, branchName(branch));
}
