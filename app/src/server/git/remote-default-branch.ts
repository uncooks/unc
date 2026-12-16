import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import { normalizeBranchName } from "@/lib/git-ref";
import type { AppDb } from "@/server/db/client";
import { projectGitRemotes } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import { CoverageChangedError } from "./coverage-changed-error";
import { validateGitCredentialEnvelope } from "./credentials";
import { readGithubAppCredentialGeneration } from "./github-app/config";
import {
  finishRemoteFence,
  lockRemoteCoverage,
  remoteConnections,
  requireRemoteSelection,
  type RemoteRef,
} from "./remote-connection";
import { observeDefaultBranch, SETUP_PROOF_TTL_MS } from "./remote-credentials";
import { lockBranchTarget, stale } from "./remote-settings-lock";
import { lockRemoteActor, lockRemoteSetupDispatch } from "./setup-actor";

export async function saveRemoteDefaultBranch(
  db: AppDb,
  userId: string,
  input: RemoteRef & { version: string; defaultBranch: string },
) {
  const normalized = normalizeBranchName(input.defaultBranch);
  if (!normalized.ok || !normalized.value)
    throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid default branch." });
  const branch = normalized.value;
  const { accountId, projectId, remoteId, version } = input;
  const ref = { accountId, projectId, remoteId };
  const started = performance.now();

  try {
    const { anchor, actor } = await db.transaction(async (tx) => {
      const member = await lockRemoteActor(tx, accountId, userId);
      await lockBranchTarget(tx, ref, version);
      const { anchor, nowMs } = await requireRemoteSelection(tx, ref);
      const appGeneration =
        anchor.kind === "github_app" ? await readGithubAppCredentialGeneration(tx) : null;
      const branchEdit = {
        memberId: member.id,
        version,
        appGeneration,
        deadline: nowMs + SETUP_PROOF_TTL_MS,
      };
      return { anchor, actor: { userId, branchEdit } };
    });

    const { exists, credential } = await observeDefaultBranch(db, anchor, actor, branch);
    const deadline = Math.min(
      actor.branchEdit.deadline,
      credential.expiresAt?.getTime() ?? Infinity,
    );

    return await db.transaction(
      async (tx) => {
        await lockRemoteCoverage(tx, accountId, {
          sessionGate: () => lockRemoteSetupDispatch(tx, anchor, actor),
        });
        const row = await lockBranchTarget(tx, ref, version);
        await validateGitCredentialEnvelope(tx, {
          accountId,
          repoUrl: anchor.repoUrl,
          envelope: credential.envelope,
        });

        const confirm = async (defaultBranch: string | null) => {
          const now = await finishRemoteFence(tx, { ...anchor, defaultBranch });
          if (now >= deadline || performance.now() - started >= SETUP_PROOF_TTL_MS) stale();
        };
        await confirm(anchor.defaultBranch);
        if (!exists)
          throw new TRPCError({ code: "BAD_REQUEST", message: "Branch not found on this remote." });
        const changed = row.defaultBranch !== branch;
        if (changed)
          await tx
            .update(projectGitRemotes)
            .set({ defaultBranch: branch, updatedAt: dbNow() })
            .where(eq(projectGitRemotes.id, remoteId));
        const [connection] = await remoteConnections(tx, [ref]);
        if (!connection?.ready) stale();
        await confirm(branch);
        return changed;
      },
      { isolationLevel: "read committed" },
    );
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    if (error instanceof CoverageChangedError) stale();
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Could not verify the branch. Check repository access and runtime availability.",
    });
  }
}
