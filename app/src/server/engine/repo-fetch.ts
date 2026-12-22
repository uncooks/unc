import type { ExecutionFetchCredential } from "@/server/git/remote-credentials";
import type { PinnedExecutionRepository } from "@/server/git/task-repository";
import { DEFAULT_COMMAND_TIMEOUT_MS } from "@/server/runtime/connection";
import type { VerifiedGitRepository } from "@/server/git/verified-repository-owner";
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
import { fetchRepoCommand } from "@/server/runtime/commands";
import { rearmPartialCommitArtifactReconciles } from "@/server/task-state/effects/commit-artifact-reconcile";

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
