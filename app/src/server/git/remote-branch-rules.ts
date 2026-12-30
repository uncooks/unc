import { TRPCError } from "@trpc/server";
import { and, eq, inArray, sql } from "drizzle-orm";
import { GITHUB_APP_ADMINISTRATION_READ_REQUIRED } from "@/lib/connection-label";
import { AccountDeletionStartedError } from "@/server/db/account-deletion-authority";
import type { AppDb } from "@/server/db/client";
import { withLockSite } from "@/server/db/error";
import { withDbRetry } from "@/server/db/retry";
import { projectBranchRules, type GitProvider } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import { assertRuntimeIoOutsideTransaction } from "@/server/db/transaction-scope";
import { CoverageChangedError } from "./coverage-changed-error";
import { readGithubAppCredentialGeneration } from "./github-app/config";
import {
  GithubAppAdministrationReadRequiredError,
  GitProviderError,
  SignedCommitsRequiredError,
} from "./errors";
import {
  assertAccessRevisions,
  finishRemoteFence,
  lockProjectCoverage,
  remoteBranchRuleSelection,
  type RemoteAnchor,
  type RemoteRef,
} from "./remote-connection";
import type { RuntimeGitProvider } from "./provider";
import {
  createRemoteProvider,
  createSettingsRuleProvider,
  SETUP_PROOF_TTL_MS,
  type RemoteSettingsActor,
  type SelectedBranchProvider,
} from "./remote-credentials";
import { lockBranchTarget, lockRemoteSettings } from "./remote-settings-lock";
import { isRuntimeAbsentError, RuntimeRequiredError } from "./runtime-required";
import { lockRemoteActor, lockRemoteSetupDispatch } from "./setup-actor";
import { CommandNotDispatchedError } from "@/server/runtime/command-errors";
import { GITHUB_BRANCH_POLICY_EVIDENCE_CAPABILITY } from "@/server/runtime/protocol";
import { limitLockWaits, withLimitedLockWaits } from "@/server/runtime/authority-gate";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  isLockContention,
  withUnsentDispatchContention,
} from "@/server/task-state/effects/lock-contention";
import type { Tx } from "@/server/task-state/tx";

/**
 * Hold the signing rules of `branches` until this transaction ends, and return
 * their rows. Every rule writer inserts or updates the branch's row before it
 * commits, so a rule cannot start to apply between this check and the send.
 * A branch without a row is held by an uncommitted one: the inserted and
 * deleted key still blocks other inserts, and nothing of it is ever stored.
 * Callers hold coverage of the project and its remote.
 */
export async function holdSigningRules(
  tx: AppDbOrTx,
  input: {
    anchor: { projectId: string; remoteId: string; repoUrl: string; provider: GitProvider };
    branches: readonly string[];
    nonWaiting?: true;
  },
): Promise<(typeof projectBranchRules.$inferSelect)[]> {
  const { anchor, nonWaiting } = input;
  const branches = [...new Set(input.branches)].sort();
  const of = (names: readonly string[]) =>
    and(
      eq(projectBranchRules.remoteId, anchor.remoteId),
      inArray(projectBranchRules.branch, names),
    );
  const hold = (names: readonly string[]) =>
    tx
      .select()
      .from(projectBranchRules)
      .where(of(names))
      .orderBy(projectBranchRules.branch)
      .for("share", nonWaiting ? { noWait: true } : undefined);
  return withLockSite("branch signing rule", async () => {
    if (!nonWaiting) await limitLockWaits(tx);
    const rows = await hold(branches);
    const missing = branches.filter((branch) => !rows.some((row) => row.branch === branch));
    if (!missing.length) return rows;
    if (nonWaiting) await limitLockWaits(tx);
    const placed = (
      await tx
        .insert(projectBranchRules)
        .values(
          missing.map((branch) => ({
            remoteId: anchor.remoteId,
            projectId: anchor.projectId,
            repoUrl: anchor.repoUrl,
            gitProvider: anchor.provider,
            branch,
            checkedAt: dbNow(),
          })),
        )
        .onConflictDoNothing()
        .returning()
    ).map(({ branch }) => branch);
    if (placed.length) await tx.delete(projectBranchRules).where(of(placed));
    const committed = missing.filter((branch) => !placed.includes(branch));
    return committed.length ? [...rows, ...(await hold(committed))] : rows;
  });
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
): Promise<{
  required: boolean | null;
  readError: RuleReadError;
  /** One endpoint requires signatures, the other rejected the credential. */
  refusal?: GitProviderError;
}> {
  try {
    const { requiresSignedCommits: required, credentialRejected } =
      await provider.branchRules(branch);
    if (credentialRejected) {
      const refusal = new GitProviderError(
        "GitHub rejected the signing policy credential.",
        401,
        "unauthorized",
      );
      if (required) return { required, readError: null, refusal };
      throw refusal;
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

/** An ordinary rule read, else the evidence, which also decides an unprotected GitHub branch. */
async function observeSigningPolicy(
  provider: Pick<RuntimeGitProvider, "branchRules" | "branchPolicyEvidence">,
  branch: string,
) {
  const ordinary = await observeSigningRule(provider, branch);
  if (ordinary.required !== null) return { ...ordinary, runtimeAbsent: false };
  const { policy, runtimeAbsent } = await observeBranchPolicyEvidence(provider, branch);
  return { required: policy, readError: ordinary.readError, runtimeAbsent };
}

interface SettlementOptions {
  branchIndependent?: true;
  /**
   * Creating a first start's missing base: cap lock waits and report contention
   * as unsent, so its owner retries.
   */
  firstStart?: true;
  /** A Settings refresh: its member, settings version and issuer must still hold. */
  actor?: RemoteSettingsActor;
  /** An inconclusive read still stores why, while its reservation is current. */
  recordReadError?: true;
}

/** Lock what a rule transaction depends on, before it reserves or settles. */
async function lockSettlement(tx: Tx, anchor: RemoteAnchor, options?: SettlementOptions) {
  const { accountId, projectId } = settlementTarget(anchor);
  const actor = options?.actor;
  if (options?.firstStart) await limitLockWaits(tx);
  await lockProjectCoverage(tx, accountId, [projectId], {
    sessionGate: actor ? () => lockRemoteSetupDispatch(tx, anchor, actor) : undefined,
  });
  if (actor) await lockBranchTarget(tx, anchor, actor.branchEdit.version, true);
  await finishRemoteFence(tx, anchor, undefined, "read", options);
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
  const { projectId, remoteId } = settlementTarget(anchor);
  const reserve = async (tx: Tx) => {
    await lockSettlement(tx, anchor, options);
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
    return row;
  };
  const reservation = await reportRuleContention(options, () => db.transaction(reserve));
  if (!reservation) throw new CoverageChangedError();
  return reservation;
}

/**
 * The guarded settlement for online callers: creating a missing base branch,
 * Git sync and goal base amendment, a publication's reread of a recorded
 * rule, and a Settings refresh. `observed` is this caller's own observation (`null` when it
 * read nothing definitive); `stored` is the durable rule after it, and
 * `committed` says whether this caller's observation is what it holds. A definitive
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
): Promise<{
  observed: boolean | null;
  stored: boolean | null;
  committed: boolean;
  contended: boolean;
}> {
  assertRuntimeIoOutsideTransaction("ProviderOp");
  const { projectId, remoteId } = settlementTarget(anchor);
  const current = and(
    eq(projectBranchRules.projectId, projectId),
    eq(projectBranchRules.remoteId, remoteId),
    eq(projectBranchRules.branch, branch),
  );
  for (let attempt = 1; ; attempt++) {
    const reservation = await reserveSigningObservation(db, anchor, branch, options);
    // Provider I/O is outside the reservation and settlement transactions.
    const { required, readError, refusal } = await read();
    const settled = await reportRuleContention(options, () =>
      db.transaction(async (tx) => {
        await lockSettlement(tx, anchor, options);
        const [applied] =
          required === null && !options?.recordReadError
            ? []
            : await tx
                .update(projectBranchRules)
                .set({
                  readError,
                  ...(required === null ? {} : { requiresSignedCommits: required }),
                })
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
    );
    // Preserve a mixed reply's veto before refusing access, outside the transaction.
    if (refusal) throw refusal;
    if (settled.applied || required)
      return {
        observed: required,
        stored: settled.stored,
        committed: required !== null && settled.applied === true,
        contended: false,
      };
    if (attempt >= SIGNING_SETTLEMENT_ATTEMPTS)
      return { observed: null, stored: settled.stored, committed: false, contended: true };
  }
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
      const read = await observeSigningPolicy(provider, branch);
      evidence.runtimeAbsent = read.runtimeAbsent;
      return read;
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
 * The rule check of Git sync and goal base amendment, before they look the
 * branch up: a fresh read settled by this caller alone, deciding from its own
 * observation, else the stored rule. Still contended → a transient error,
 * never lost access. A rule that allows the branch says nothing about whether
 * it exists.
 */
export async function assertSelectedRemoteBranchRules(
  db: AppDb,
  { anchor, provider }: SelectedBranchProvider,
  branch: string,
): Promise<void> {
  const { observed, stored, contended } = await settleOnlineSigningObservation(
    db,
    anchor,
    branch,
    () => observeSigningRule(provider, branch),
    { branchIndependent: true },
  );
  if (contended)
    throw new GitProviderError(
      "The branch's signing policy could not be confirmed yet.",
      503,
      "transient",
    );
  if (observed ?? stored) throw new SignedCommitsRequiredError(branch);
}

/** What a publication may do about the signing rules recorded for its branches. */
export type RecordedSigningRules =
  | { outcome: "clear" }
  | { outcome: "required"; branch: string }
  | { outcome: "no_runtime" };

/**
 * Before a publication: read each recorded signing rule of `branches` again;
 * without one, nothing is sent. `clear` once every rule reads as lifted, which
 * also updates the record. `required` names a branch whose rule is in force or
 * could not be read, and `no_runtime` waits for one; both keep the record.
 * Stale repository identity and contention throw.
 */
export async function recheckRecordedSigningRules(
  db: AppDb,
  ref: RemoteRef,
  branches: readonly string[],
): Promise<RecordedSigningRules> {
  assertRuntimeIoOutsideTransaction("ProviderOp");
  const recorded = await db
    .select({ branch: projectBranchRules.branch })
    .from(projectBranchRules)
    .where(
      and(
        eq(projectBranchRules.projectId, ref.projectId),
        eq(projectBranchRules.remoteId, ref.remoteId),
        inArray(projectBranchRules.branch, [...branches]),
        eq(projectBranchRules.requiresSignedCommits, true),
      ),
    )
    .orderBy(projectBranchRules.branch);
  const [first] = recorded;
  if (!first) return { outcome: "clear" };
  const { anchor } = await remoteBranchRuleSelection(db, ref);
  if (!anchor) return { outcome: "required", branch: first.branch };
  const provider = await createRemoteProvider(db, ref, anchor, { branchIndependent: true });
  for (const { branch } of recorded) {
    const lifted = await rereadSigningRule(db, anchor, provider, branch);
    if (lifted !== true)
      return lifted === null ? { outcome: "no_runtime" } : { outcome: "required", branch };
  }
  return { outcome: "clear" };
}

/** Whether the rule now reads as lifted; `null` when no runtime could read it. */
async function rereadSigningRule(
  db: AppDb,
  anchor: RemoteAnchor,
  provider: Pick<RuntimeGitProvider, "branchRules">,
  branch: string,
): Promise<boolean | null> {
  const read = { runtimeAbsent: false };
  const watched: typeof provider = {
    branchRules: async (name) => {
      try {
        return await provider.branchRules(name);
      } catch (error) {
        read.runtimeAbsent = isRuntimeAbsentError(error as Error);
        throw error;
      }
    },
  };
  const settled = await settleOnlineSigningObservation(
    db,
    anchor,
    branch,
    () => {
      read.runtimeAbsent = false;
      return observeSigningRule(watched, branch);
    },
    { branchIndependent: true },
  ).catch((error: Error) => {
    // The forge refused the read, so the recorded rule stands.
    if (error instanceof GitProviderError && !(error instanceof CoverageChangedError)) return null;
    throw error;
  });
  if (!settled) return false;
  if (settled.contended)
    throw new GitProviderError(
      "The branch's signing policy could not be confirmed yet.",
      503,
      "transient",
    );
  if (!(settled.observed ?? settled.stored)) return true;
  return read.runtimeAbsent ? null : false;
}

/** What a Settings refresh was admitted with. Every branch must still find it unchanged. */
interface SettingsRefresh {
  anchor: RemoteAnchor;
  branches: string[];
  actor: Omit<RemoteSettingsActor, "branchEdit"> & {
    branchEdit: Omit<RemoteSettingsActor["branchEdit"], "deadline">;
  };
}

export interface SettingsRefreshResult {
  /** Branches whose saved rule could not be read again and was kept. */
  unread: string[];
  /** Why the refresh ended before its last branch; branches settled earlier stay saved. */
  stopped: "access" | "changed" | "member" | null;
}

/**
 * Admit a member's refresh of the remote's default branch and its other
 * recorded bases. Setup held by another writer refuses as busy; nothing is saved.
 */
export async function admitSettingsRefresh(
  db: AppDb,
  ref: RemoteRef,
  userId: string,
): Promise<SettingsRefresh> {
  const admit = async (tx: Tx): Promise<SettingsRefresh> => {
    const member = await lockRemoteActor(tx, ref.accountId, userId);
    const { version } = await lockRemoteSettings(tx, ref);
    await lockBranchTarget(tx, ref, version);
    const { anchor, defaultBranch } = await remoteBranchRuleSelection(tx, ref);
    if (!anchor) throw new CoverageChangedError();
    const known = await tx
      .select({ branch: projectBranchRules.branch })
      .from(projectBranchRules)
      .where(
        and(
          eq(projectBranchRules.projectId, ref.projectId),
          eq(projectBranchRules.remoteId, ref.remoteId),
        ),
      )
      .orderBy(projectBranchRules.branch);
    const appGeneration =
      anchor.kind === "github_app" ? await readGithubAppCredentialGeneration(tx) : null;
    return {
      anchor,
      branches: [...new Set([defaultBranch, ...known.map(({ branch }) => branch)])],
      actor: { userId, branchEdit: { memberId: member.id, version, appGeneration } },
    };
  };
  return withDbRetry(() => withLimitedLockWaits(db).transaction(admit), {
    extraRetryableCodes: new Set(["55P03"]),
  });
}

/** The admitted actor for one branch: only its deadline is new. */
async function branchActor(db: AppDb, { actor }: SettingsRefresh): Promise<RemoteSettingsActor> {
  const {
    rows: [clock],
  } = await db.execute<{ nowMs: number }>(
    sql`select (extract(epoch from clock_timestamp()) * 1000)::float8 "nowMs"`,
  );
  if (!clock) throw new Error("Database clock is unavailable");
  const deadline = clock.nowMs + SETUP_PROOF_TTL_MS;
  return { ...actor, branchEdit: { ...actor.branchEdit, deadline } };
}

/**
 * Why a branch failed, read again from the admitted authority. The error of a
 * relayed or sanitized refusal does not say which part of it was lost.
 */
async function refreshStopReason(
  db: AppDb,
  { anchor, actor }: SettingsRefresh,
  error: Error,
): Promise<NonNullable<SettingsRefreshResult["stopped"]>> {
  try {
    await db.transaction(async (tx) => {
      await lockRemoteSetupDispatch(tx, anchor, {
        ...actor,
        branchEdit: { ...actor.branchEdit, deadline: 0 },
      });
      await lockBranchTarget(tx, anchor, actor.branchEdit.version, true);
    });
  } catch (lost) {
    if (lost instanceof TRPCError && lost.code === "FORBIDDEN") return "member";
    if (
      lost instanceof TRPCError ||
      lost instanceof CoverageChangedError ||
      lost instanceof AccountDeletionStartedError
    )
      return "changed";
    if (!isLockContention(lost as Error)) throw lost;
  }
  if (error instanceof CoverageChangedError) return "changed";
  if (error instanceof GitProviderError) return "access";
  // Wrapped, so no typed refusal claims that nothing was saved.
  throw new Error("Branch rule refresh failed", { cause: error });
}

/**
 * Read an admitted remote's rules again, one branch at a time. A branch that
 * could not be read, was superseded or is locked keeps its rule and does not
 * stop the others. Losing access, membership or the admitted setup does.
 */
export async function refreshSettingsBranchRules(
  root: AppDb,
  admitted: SettingsRefresh,
): Promise<SettingsRefreshResult> {
  assertRuntimeIoOutsideTransaction("ProviderOp");
  // The provider passes this bound on to the send, also on another replica.
  const db = withLimitedLockWaits(root);
  const { anchor, branches } = admitted;
  const unread: string[] = [];
  for (const branch of branches) {
    try {
      const actor = await branchActor(db, admitted);
      const provider = createSettingsRuleProvider(db, anchor, actor);
      const { committed } = await settleOnlineSigningObservation(
        db,
        anchor,
        branch,
        () => observeSigningPolicy(provider, branch),
        { actor, recordReadError: true },
      );
      if (!committed) unread.push(branch);
    } catch (error) {
      if (!isLockContention(error as Error))
        return { unread, stopped: await refreshStopReason(db, admitted, error as Error) };
      unread.push(branch);
    }
  }
  return { unread, stopped: null };
}
