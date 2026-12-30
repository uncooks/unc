import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { members, projectBranchRules, users } from "@/server/db/schema";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import { SignedCommitsRequiredError } from "@/server/git/errors";
import {
  admitSettingsRefresh,
  assertSelectedRemoteBranchRules,
  refreshSettingsBranchRules,
} from "@/server/git/remote-branch-rules";
import { remoteBranchRuleSelection, type RemoteRef } from "@/server/git/remote-connection";
import { createSelectedBranchProvider } from "@/server/git/remote-credentials";
import { readProjectRemote } from "@/server/git/project-remotes";
import { pinnedRepository } from "@/server/git/task-repository";

export async function assertSelectedSigningRule(db: AppDb, ref: RemoteRef, branch: string) {
  const remote = await readProjectRemote(db, { ...ref, id: ref.remoteId });
  if (!remote) throw new CoverageChangedError();
  const provider = await createSelectedBranchProvider(db, pinnedRepository(remote, branch));
  await assertSelectedRemoteBranchRules(db, provider, branch);
}

/** A Settings refresh by a member of the remote's account, seeded when it has none. */
export async function refreshAsMember(db: AppDb, ref: RemoteRef) {
  const [member] = await db
    .select({ userId: members.userId })
    .from(members)
    .where(eq(members.organizationId, ref.accountId))
    .limit(1);
  const userId = member?.userId ?? `refresher-${ref.accountId}`;
  if (!member) {
    await db.insert(users).values({
      id: userId,
      name: "Refresher",
      email: `${userId}@example.com`,
      emailVerified: true,
    });
    await db.insert(members).values({
      id: userId,
      organizationId: ref.accountId,
      userId,
      role: "member",
      createdAt: new Date(),
    });
  }
  return refreshSettingsBranchRules(db, await admitSettingsRefresh(db, ref, userId));
}

export async function observeDefaultSigningRule(db: AppDb, ref: RemoteRef) {
  const { defaultBranch } = await remoteBranchRuleSelection(db, ref);
  const { stopped } = await refreshAsMember(db, ref);
  if (stopped === "changed") throw new CoverageChangedError();
  if (stopped) throw new Error(`Refresh stopped: ${stopped}`);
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
