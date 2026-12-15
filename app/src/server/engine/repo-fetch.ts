import { eq } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import { projects } from "@/server/db/schema";
import { DEFAULT_COMMAND_TIMEOUT_MS } from "@/server/runtime/connection";
import {
  resolveGitCredential,
  verifyGitTransportOwner,
  type ResolvedGitCredential,
} from "@/server/git/credentials";
import { ProjectRepositoryMismatchError } from "@/server/git/errors";
import { effectiveGitRepoUrl } from "@/server/git/repo-url";
import {
  sameVerifiedGitRepository,
  type VerifiedGitRepository,
} from "@/server/git/verified-repository-owner";
import { projectRepoSelection } from "@/server/engine/repo";
/**
 * `FetchRepo` for one task's repository host. Every task-scoped fetch goes
 * through here, so whatever a fetch can change on the app side happens after
 * each one.
 */
import type { AppDb } from "@/server/db/client";
import {
  sendRepoRuntimeCommand,
  type RepoRuntimeDispatchOptions,
  type RepoRuntimeTarget,
} from "@/server/engine/repo-runtime";
import { attributedCredentialExpired } from "@/server/engine/credential-expiry";
import { derivedWireCommandId } from "@/server/runtime/derived-command-id";
import { CommandAckRejectedError, fetchRepoCommand } from "@/server/runtime/commands";
import { rearmPartialCommitArtifactReconciles } from "@/server/task-state/effects/commit-artifact-reconcile";

export async function verifyFetchRepository(
  db: AppDb,
  target: RepoRuntimeTarget,
  repository: VerifiedGitRepository,
  credential: ResolvedGitCredential,
): Promise<void> {
  const [project] = await db
    .select(projectRepoSelection())
    .from(projects)
    .where(eq(projects.id, target.projectId))
    .limit(1);
  if (
    !project?.repoUrl ||
    project.gitProvider !== repository.verifiedOwner.provider ||
    (project.effectiveForgeRepoId !== null &&
      project.effectiveForgeRepoId !== repository.verifiedOwner.repositoryId) ||
    effectiveGitRepoUrl(project.repoUrl) !== repository.repoUrl
  )
    throw new ProjectRepositoryMismatchError();
  const verifiedOwner = await verifyGitTransportOwner(db, {
    accountId: project.accountId,
    provider: repository.verifiedOwner.provider,
    repoUrl: repository.repoUrl,
    forgeRepoId: repository.verifiedOwner.repositoryId,
    credential,
    taskId: target.taskId,
  });
  if (!sameVerifiedGitRepository(repository, { repoUrl: repository.repoUrl, verifiedOwner }))
    throw new ProjectRepositoryMismatchError();
}

/**
 * Send `FetchRepo` and, once the runtime acknowledges it, re-arm the task's
 * commit artifact reconciles that may hold a baseless answer: the fetch can
 * restore a base ref that was missing. A re-arm failure is logged and never
 * fails the fetch.
 */
export async function sendTaskFetchRepo(
  db: AppDb,
  target: RepoRuntimeTarget,
  input: {
    agentId: string;
    repository: VerifiedGitRepository;
    credential: ResolvedGitCredential;
    branch?: string;
    deadlineMs?: number;
  },
  options: RepoRuntimeDispatchOptions = {},
) {
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS);
  const assertBeforeDeadline = () => {
    if (Date.now() >= Math.min(deadline, input.deadlineMs ?? deadline))
      throw new Error("FetchRepo deadline elapsed");
  };
  const { repository } = input;
  let credential = input.credential;
  let ack;
  for (let attempt = 0; ; attempt += 1) {
    assertBeforeDeadline();
    await verifyFetchRepository(db, target, repository, credential);
    assertBeforeDeadline();
    try {
      ack = await sendRepoRuntimeCommand(
        db,
        target,
        fetchRepoCommand(input.agentId, repository, credential, input.branch, input.deadlineMs),
        {
          ...options,
          timeoutMs: Math.max(1, deadline - Date.now()),
          ...(attempt === 0 ? {} : { commandId: derivedWireCommandId(crypto.randomUUID()) }),
          coverageFence: credential.coverageFence,
          userCredential: { principal: credential.principal, fence: credential.userFence ?? null },
        },
      );
      break;
    } catch (error) {
      if (
        attempt !== 0 ||
        !(error instanceof CommandAckRejectedError) ||
        error.errorClass !== "auth_rejected" ||
        !attributedCredentialExpired(
          [{ repoUrl: repository.repoUrl, expiresAt: credential.expiresAt?.toISOString() ?? null }],
          repository.repoUrl,
        ) ||
        Date.now() >= Math.min(deadline, input.deadlineMs ?? deadline)
      )
        throw error;
      const reissued = await resolveGitCredential(db, {
        projectId: target.projectId,
        op: "fetch",
        actor: null,
        fresh: true,
      });
      if (
        credential.principal !== reissued.principal ||
        !isDeepStrictEqual(credential.authority, reissued.authority)
      )
        throw error;
      credential = reissued;
    }
  }
  try {
    await rearmPartialCommitArtifactReconciles(db, target.taskId);
  } catch (error) {
    console.warn(
      `[repo-fetch] re-arming commit artifact reconciles for task ${target.taskId} failed:`,
      error,
    );
  }
  return ack;
}
