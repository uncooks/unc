import { assertGitTransportProvider, effectiveGitRepoUrl } from "./repo-url";
import { assertBranchRules } from "./branch-rules";
import type { SealedEnvelope } from "@/lib/sealed-secret";
import { getDb, type AppDb } from "@/server/db/client";
import {
  GitProviderError,
  ProjectRepositoryMismatchError,
  RepositoryIdLookupUnavailableError,
} from "@/server/git/errors";
import type { GitActor, ResolvedGitCredential } from "@/server/git/credentials";
import { createGitProviderForProject, createGitProviderForSnapshot } from "@/server/git/provider";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { skipE2EBranchOperations } from "@/server/git/e2e-branch-operations";

export interface GitTokenOwner {
  repoId?: string | null;
  login: string | null;
  email: string | null;
}
interface CredentialSnapshot {
  gitProvider: "github" | "gitlab";
  repoUrl: string;
  accountId: string;
  /** A PAT, or `credential` for a coverage-issued one. */
  gitToken?: SealedEnvelope;
  credential?: ResolvedGitCredential;
  taskId?: string;
  actor?: GitActor;
}

/** Validate repository access, branch and token identity before saving credentials. */
export async function validateProjectGitCredentials(
  input: CredentialSnapshot & { defaultBranch: string },
  db: AppDbOrTx = getDb(),
): Promise<GitTokenOwner> {
  if (skipE2EBranchOperations()) return { login: null, email: null };
  const branch = input.defaultBranch.trim();
  if (!branch) throw new GitProviderError("Default branch is required.");
  assertGitTransportProvider(effectiveGitRepoUrl(input.repoUrl), input.gitProvider);
  const provider = await createGitProviderForSnapshot(db, {
    ...input,
    provider: input.gitProvider,
    envelope: input.gitToken,
    actor: input.actor ?? null,
  });
  const validated = await provider.validateCredentials(branch);
  if (validated.repoId) return validated;
  const probe = await provider.probe();
  if (probe.gitProvider !== input.gitProvider) throw new ProjectRepositoryMismatchError();
  if (!probe.repoId) throw new RepositoryIdLookupUnavailableError();
  return { ...validated, repoId: probe.repoId };
}

export interface BranchExistsResult {
  exists: boolean;
}

/** A missing branch is distinct from an auth, transport or runtime failure. */
export async function checkBranchExists(
  input: (CredentialSnapshot | { projectId: string; taskId?: string; actor?: GitActor }) & {
    branch: string;
  },
  db: AppDb = getDb(),
): Promise<BranchExistsResult> {
  if (skipE2EBranchOperations()) return { exists: true };
  const branch = input.branch.trim();
  if (!branch) throw new GitProviderError("Branch is required.");
  if ("projectId" in input)
    await assertBranchRules(db, input.projectId, branch, input.actor ?? null);
  const provider =
    "projectId" in input
      ? await createGitProviderForProject(db, {
          projectId: input.projectId,
          taskId: input.taskId,
          actor: input.actor ?? null,
        })
      : await createGitProviderForSnapshot(db, {
          ...input,
          provider: input.gitProvider,
          envelope: input.gitToken,
          actor: input.actor ?? null,
        });
  return provider.checkBranch(branch);
}
