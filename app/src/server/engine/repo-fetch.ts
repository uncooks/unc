import { eq } from "drizzle-orm";
import { agents, projects } from "@/server/db/schema";
import { DEFAULT_COMMAND_TIMEOUT_MS } from "@/server/runtime/connection";
import { credentialRepoIdentity } from "@/server/engine/credential-expiry";
import { resolveGitCredential, type ResolvedGitCredential } from "@/server/git/credentials";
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
    repoUrl: string;
    credential: ResolvedGitCredential;
    branch?: string;
    deadlineMs?: number;
  },
  options: RepoRuntimeDispatchOptions = {},
) {
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS);
  let credential = input.credential;
  let ack;
  for (let attempt = 0; ; attempt += 1) {
    if (attempt > 0 && Date.now() >= Math.min(deadline, input.deadlineMs ?? deadline))
      throw new Error("FetchRepo reissue deadline elapsed");
    try {
      ack = await sendRepoRuntimeCommand(
        db,
        target,
        fetchRepoCommand(input.agentId, input.repoUrl, credential, input.branch, input.deadlineMs),
        {
          ...options,
          timeoutMs: Math.max(1, deadline - Date.now()),
          ...(attempt === 0 ? {} : { commandId: derivedWireCommandId(crypto.randomUUID()) }),
          coverageFence: credential.coverageFence,
        },
      );
      break;
    } catch (error) {
      if (
        attempt !== 0 ||
        !(error instanceof CommandAckRejectedError) ||
        error.errorClass !== "auth_rejected" ||
        !attributedCredentialExpired(
          [{ repoUrl: input.repoUrl, expiresAt: credential.expiresAt?.toISOString() ?? null }],
          input.repoUrl,
        ) ||
        Date.now() >= Math.min(deadline, input.deadlineMs ?? deadline)
      )
        throw error;
      const agentId = Number(input.agentId);
      const [agent] =
        Number.isSafeInteger(agentId) && agentId > 0
          ? await db
              .select({ projectId: agents.executionProjectId })
              .from(agents)
              .where(eq(agents.id, agentId))
              .limit(1)
          : [];
      const projectId = agent?.projectId ?? target.projectId;
      const [project] = await db
        .select({ repoUrl: projects.repoUrl })
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1);
      if (
        !project?.repoUrl ||
        credentialRepoIdentity(project.repoUrl) !== credentialRepoIdentity(input.repoUrl)
      )
        throw error;
      credential = await resolveGitCredential(db, {
        projectId,
        op: "fetch",
        actor: null,
        fresh: true,
      });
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
