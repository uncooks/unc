import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { projectBranchRules } from "@/server/db/schema";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import { SignedCommitsRequiredError } from "@/server/git/errors";
import {
  assertSelectedRemoteBranchRules,
  refreshRemoteSettingsBranchRules,
} from "@/server/git/remote-branch-rules";
import { remoteBranchRuleSelection, type RemoteRef } from "@/server/git/remote-connection";
import { createRemoteProvider } from "@/server/git/remote-credentials";

export async function assertSelectedSigningRule(db: AppDb, ref: RemoteRef, branch: string) {
  const { anchor } = await remoteBranchRuleSelection(db, ref);
  if (!anchor) throw new CoverageChangedError();
  const provider = await createRemoteProvider(db, ref, anchor, { branchIndependent: true });
  await assertSelectedRemoteBranchRules(db, { anchor, provider }, branch);
}

export async function observeDefaultSigningRule(db: AppDb, ref: RemoteRef) {
  const { defaultBranch } = await remoteBranchRuleSelection(db, ref);
  await refreshRemoteSettingsBranchRules(db, ref);
  return storedSigningRule(db, ref, defaultBranch);
}

export async function observeSelectedSigningRule(db: AppDb, ref: RemoteRef, branch: string) {
  try {
    await assertSelectedSigningRule(db, ref, branch);
  } catch (error) {
    if (!(error instanceof SignedCommitsRequiredError)) throw error;
  }
  return storedSigningRule(db, ref, branch);
}

async function storedSigningRule(db: AppDb, ref: RemoteRef, branch: string) {
  const [row] = await db
    .select({ required: projectBranchRules.requiresSignedCommits })
    .from(projectBranchRules)
    .where(
      and(
        eq(projectBranchRules.projectId, ref.projectId),
        eq(projectBranchRules.remoteId, ref.remoteId),
        eq(projectBranchRules.branch, branch),
      ),
    );
  return row?.required ?? null;
}
