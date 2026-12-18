import type { DispatchPolicy } from "@/server/runtime/dispatch-policy";
import type { ExecutionFetchCredential } from "@/server/git/remote-credentials";
import type { PinnedExecutionRepository } from "@/server/git/task-repository";
import { eq } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import { projects } from "@/server/db/schema";
import { DEFAULT_COMMAND_TIMEOUT_MS } from "@/server/runtime/connection";
import {
  resolveGitCredential,
  verifyGitTransportOwner,
  type ResolvedGitCredential,
} from "@/server/git/credentials";
import { GitProviderError, ProjectRepositoryMismatchError } from "@/server/git/errors";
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
  probeOwner?: DispatchPolicy,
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
    probeOwner,
  });
  if (!sameVerifiedGitRepository(repository, { repoUrl: repository.repoUrl, verifiedOwner }))
    throw new ProjectRepositoryMismatchError();
}

/**
 * A selected task fetch uses only its selected remote's credential. The
 * command reads the frozen checkout URL (including a supported alias), while
 * the dispatch fence rechecks the credential winner and pinned owner.
 */
export async function sendPinnedTaskFetchRepo(
  db: AppDb,
  target: RepoRuntimeTarget,
  input: {
    agentId: string;
    selected: PinnedExecutionRepository;
    repository: VerifiedGitRepository;
    credential: ExecutionFetchCredential;
    requestHead?: { number: number; sha: string };
    branch?: string;
    deferReconcile?: boolean;
  },
  options: Pick<RepoRuntimeDispatchOptions, "lockOwners" | "timeoutMs" | "nonWaiting">,
) {
  const { credential } = input;
  const ack = await sendRepoRuntimeCommand(
    db,
    target,
    {
      ...fetchRepoCommand(input.agentId, input.repository, credential, input.branch),
      ...(input.requestHead
        ? {
            requestHead: input.requestHead,
            deadlineMs: Date.now() + (options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS),
          }
        : {}),
    },
    {
      ...options,
      pinnedRepository: input.selected,
      executionFetchCredential: credential,
    },
  );
  if (!input.deferReconcile) await rearmFetchedTaskReconciles(db, target.taskId);
  return ack;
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
    deferReconcile?: boolean;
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
  let commandId = options.commandId;
  let ack;
  for (let attempt = 0; ; attempt += 1) {
    let ownerVerified = false;
    try {
      assertBeforeDeadline();
      await verifyFetchRepository(db, target, repository, credential);
      ownerVerified = true;
      assertBeforeDeadline();
      ack = await sendRepoRuntimeCommand(
        db,
        target,
        fetchRepoCommand(input.agentId, repository, credential, input.branch, input.deadlineMs),
        {
          ...options,
          timeoutMs: Math.max(1, deadline - Date.now()),
          commandId,
          coverageFence: credential.coverageFence,
          userCredential: { principal: credential.principal, fence: credential.userFence ?? null },
        },
      );
      break;
    } catch (error) {
      // Only a definitive refusal of the probed installation token shares the
      // FetchRepo retry budget. Owner, admission and uncertain transport errors
      // must not authorize minting a replacement.
      const credentialRefused = ownerVerified
        ? error instanceof CommandAckRejectedError && error.errorClass === "auth_rejected"
        : credential.principal === "github_app" &&
          credential.authority?.kind === "app" &&
          error instanceof GitProviderError &&
          error.wireProvider === repository.verifiedOwner.provider &&
          error.wireDetail?.providerClass === "unauthorized" &&
          error.errorClass === "unauthorized" &&
          error.statusCode === 401;
      if (
        attempt !== 0 ||
        !credentialRefused ||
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
        credential.authScheme !== reissued.authScheme ||
        !isDeepStrictEqual(credential.authority, reissued.authority) ||
        !isDeepStrictEqual(credential.coverageFence, reissued.coverageFence) ||
        !isDeepStrictEqual(credential.userFence ?? null, reissued.userFence ?? null)
      )
        throw error;
      credential = reissued;
      // A refused FetchRepo already used its command id. A refused proof did
      // not dispatch until the repository owner could be verified.
      if (ownerVerified) commandId = derivedWireCommandId(crypto.randomUUID());
    }
  }
  if (!input.deferReconcile) await rearmFetchedTaskReconciles(db, target.taskId);
  return ack;
}

async function rearmFetchedTaskReconciles(db: AppDb, taskId: string): Promise<void> {
  try {
    await rearmPartialCommitArtifactReconciles(db, taskId);
  } catch (error) {
    console.warn(
      `[repo-fetch] re-arming commit artifact reconciles for task ${taskId} failed:`,
      error,
    );
  }
}
