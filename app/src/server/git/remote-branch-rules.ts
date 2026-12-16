import { and, eq, sql } from "drizzle-orm";
import {
  GITHUB_APP_ADMINISTRATION_READ_REQUIRED,
  signedCommitsBaseMessage,
} from "@/lib/connection-label";
import { normalizeBranchName } from "@/lib/git-ref";
import type { AppDb } from "@/server/db/client";
import { remoteBranchRules } from "@/server/db/schema";
import { assertRuntimeIoOutsideTransaction } from "@/server/db/transaction-scope";
import { CoverageChangedError } from "./coverage-changed-error";
import { GithubAppAdministrationReadRequiredError, GitProviderError } from "./errors";
import {
  finishRemoteFence,
  lockRemoteCoverage,
  lockRemoteFenceTarget,
  remoteBranchRuleSelection,
  type RemoteAnchor,
  type RemoteRef,
} from "./remote-connection";
import { createRemoteProvider } from "./remote-credentials";
import type { RemoteHookTarget } from "./remote-hook-contracts";
import { RuntimeRequiredError } from "./runtime-required";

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

async function refresh(
  db: AppDb,
  ref: RemoteRef,
  { forgeRepoId, anchor }: RemoteBranchTarget,
  branch: string,
) {
  const [reservation] = await db.transaction(async (tx) => {
    await lockRemoteCoverage(tx, ref.accountId);
    await finishRemoteFence(tx, anchor);
    await tx
      .insert(remoteBranchRules)
      .values({
        projectId: ref.projectId,
        remoteId: ref.remoteId,
        forgeRepoId,
        branch,
        checkedAt: sql`date_trunc('milliseconds', clock_timestamp())`,
      })
      .onConflictDoUpdate({
        target: [remoteBranchRules.remoteId, remoteBranchRules.branch],
        set: {
          forgeRepoId,
          requiresSignedCommits: sql`CASE WHEN ${remoteBranchRules.forgeRepoId} = ${forgeRepoId}
            THEN ${remoteBranchRules.requiresSignedCommits} ELSE NULL END`,
          readError: sql`CASE WHEN ${remoteBranchRules.forgeRepoId} = ${forgeRepoId}
            THEN ${remoteBranchRules.readError} ELSE NULL END`,
          checkedAt: sql`greatest(date_trunc('milliseconds', clock_timestamp()), ${remoteBranchRules.checkedAt} + interval '1 millisecond')`,
        },
      });
    return tx
      .select({
        checkedAt: sql<string>`to_char(${remoteBranchRules.checkedAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      })
      .from(remoteBranchRules)
      .where(
        and(eq(remoteBranchRules.remoteId, ref.remoteId), eq(remoteBranchRules.branch, branch)),
      );
  });
  if (!reservation) throw new CoverageChangedError();

  // Provider I/O is outside the reservation and settlement transactions.
  const provider = await createRemoteProvider(db, ref, anchor);
  let required: boolean | null = null;
  let readError: typeof GITHUB_APP_ADMINISTRATION_READ_REQUIRED | null = null;
  try {
    ({ requiresSignedCommits: required } = await provider.branchRules(branch));
  } catch (error) {
    if (error instanceof GithubAppAdministrationReadRequiredError) {
      readError = GITHUB_APP_ADMINISTRATION_READ_REQUIRED;
    } else if (
      !(error instanceof RuntimeRequiredError) &&
      !(
        error instanceof GitProviderError &&
        (error.errorClass === "transient" ||
          error.errorClass === "rate_limited" ||
          error.errorClass === "deadline")
      )
    ) {
      // Bound rule adapters return null for unreadable rules. A definitive failure
      // to bind the repository itself is not a rule observation.
      throw error;
    }
  }

  return db.transaction(async (tx) => {
    await lockRemoteCoverage(tx, ref.accountId);
    await finishRemoteFence(tx, anchor);
    const [applied] = await tx
      .update(remoteBranchRules)
      .set({ requiresSignedCommits: required, readError })
      .where(
        and(
          eq(remoteBranchRules.projectId, ref.projectId),
          eq(remoteBranchRules.remoteId, ref.remoteId),
          eq(remoteBranchRules.forgeRepoId, forgeRepoId),
          eq(remoteBranchRules.branch, branch),
          sql`${remoteBranchRules.checkedAt} = ${reservation.checkedAt}::timestamptz`,
        ),
      )
      .returning({
        required: remoteBranchRules.requiresSignedCommits,
        checkedAt: sql<string>`to_char(${remoteBranchRules.checkedAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      });
    // Only the owner of the current reservation can commit its response.
    if (!applied) throw new CoverageChangedError();
    return {
      accountId: ref.accountId,
      projectId: ref.projectId,
      remoteId: ref.remoteId,
      forgeRepoId,
      branch,
      checkedAt: applied.checkedAt,
      requiresSignedCommits: applied.required,
    };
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
    await lockRemoteCoverage(tx, ref.accountId);
    await lockRemoteFenceTarget(tx, ref);
    const scope = await remoteBranchRuleSelection(tx, ref);
    if (scope.anchor) return { scope: { ...scope, anchor: scope.anchor } };
    if (!scope.missingCredential) throw new CoverageChangedError();
    const [existing] = await tx
      .select({ required: remoteBranchRules.requiresSignedCommits })
      .from(remoteBranchRules)
      .where(
        and(
          eq(remoteBranchRules.projectId, ref.projectId),
          eq(remoteBranchRules.remoteId, ref.remoteId),
          eq(remoteBranchRules.forgeRepoId, scope.forgeRepoId),
          eq(remoteBranchRules.branch, branch),
        ),
      );
    return { required: existing?.required ?? null };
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
    .select({ branch: remoteBranchRules.branch })
    .from(remoteBranchRules)
    .where(
      and(
        eq(remoteBranchRules.projectId, ref.projectId),
        eq(remoteBranchRules.remoteId, ref.remoteId),
        eq(remoteBranchRules.forgeRepoId, scope.forgeRepoId),
      ),
    );
  const branches = new Set([scope.defaultBranch, ...known.map(({ branch }) => branch)]);
  for (const branch of branches) await refresh(db, ref, scope, branchName(branch));
}

/** Server-only activation receipt: returned only after the exact reservation settles. */
export async function refreshTransferredBranchRule(
  db: AppDb,
  ref: RemoteRef,
  expected: { forgeRepoId: string; branch: string },
) {
  assertRuntimeIoOutsideTransaction("ProviderOp");
  const scope = await branchTarget(db, ref);
  const branch = branchName(expected.branch);
  if (scope.forgeRepoId !== expected.forgeRepoId || branch !== expected.branch) {
    throw new CoverageChangedError();
  }
  return refresh(db, ref, scope, branch);
}
