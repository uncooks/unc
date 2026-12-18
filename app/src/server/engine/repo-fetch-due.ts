import { z } from "zod";
import { defineDispatchOwnerPolicy } from "@/server/runtime/dispatch-policy";
import { eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, projects, roles, tasks, taskStates } from "@/server/db/schema";
import type { AppDbOrTx, SessionAuthority } from "@/server/runtime/session-authority";
import type { RuntimeSignal } from "@/server/runtime/protocol";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { prepareExecutionFetchCredential } from "@/server/git/remote-credentials";
import {
  pinnedRepositoryMatchesSnapshot,
  readTaskExecutionRepository,
  TaskRepositoryExecutionHeld,
  TaskRepositoryUnavailable,
} from "@/server/git/task-repository";
import { currentCredentialAuthority, resolveGitCredential } from "@/server/git/credentials";
import {
  executionGitRepository,
  sameVerifiedGitRepository,
  verifiedGitRepositorySchema,
} from "@/server/git/verified-repository-owner";
import { EXECUTION_REPO_INVALIDATED } from "@/server/engine/agent-execution-repo";
import { projectRepoSelection, hasRepo } from "@/server/engine/repo";
import { fetchRepoCommand } from "@/server/runtime/commands";
import { resolveRepoRuntimeTarget, sendRepoRuntimeCommand } from "@/server/engine/repo-runtime";
import { withRepoFetchThrottle } from "@/server/engine/repo-fetch-throttle";
import { verifyFetchRepository } from "@/server/engine/repo-fetch";

const FETCH_INTERVAL_MS = 55_000;
/** A supervisor fetch is a hint: bounded, so it runs on the runtime's bounded-fetch lane and a busy repo refuses it at once. */
export const REPO_FETCH_DUE_DEADLINE_MS = 15_000;
type FetchHint = Extract<RuntimeSignal, { type: "RepoFetchDue" }>;

async function eligibleExecution(db: AppDbOrTx, runtimeId: string, hint: FetchHint, lock: boolean) {
  const query = db
    .select()
    .from(agents)
    .where(eq(agents.id, Number(hint.agentId)))
    .limit(1);
  const [agent] = lock ? await query.for("share") : await query;
  if (
    agent?.source !== "runtime" ||
    agent.runtimeId !== runtimeId ||
    agent.executionGeneration !== hint.executionGeneration ||
    agent.turnIncarnationId !== hint.spawnIncarnationId ||
    agent.pid === null ||
    agent.stoppedAt !== null ||
    agent.state === "unknown" ||
    agent.state === "errored" ||
    agent.shutdownRequestedAt !== null ||
    agent.intentionalStopAt !== null ||
    agent.errorType === EXECUTION_REPO_INVALIDATED ||
    !agent.branchName.trim() ||
    agent.executionRepo?.kind !== "git" ||
    agent.executionRepo.readOnly
  )
    return null;
  const roleQuery = db
    .select({ isValidator: roles.isValidator })
    .from(roles)
    .where(eq(roles.id, agent.roleId))
    .limit(1);
  const [role] = lock ? await roleQuery.for("share") : await roleQuery;
  if (!role || role.isValidator) return null;
  const snapshot = agent.executionRepo;
  const repository = executionGitRepository(snapshot);
  if (!repository || agent.executionProjectId !== snapshot.projectId) return null;
  const taskQuery = db
    .select({ task: tasks, phase: taskStates.phase, pausedAt: taskStates.pausedAt })
    .from(tasks)
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(eq(tasks.id, agent.taskId))
    .limit(1);
  const [owner] = lock ? await taskQuery.for("share", { of: taskStates }) : await taskQuery;
  if (
    !owner ||
    owner.phase === "closed" ||
    owner.phase === "setup" ||
    owner.pausedAt ||
    owner.task.projectId !== snapshot.projectId
  )
    return null;
  const { task } = owner;
  const selected = await readTaskExecutionRepository(db, task);
  if (selected.kind === "scratch") return null;
  if (selected.kind === "pinned") {
    if (!pinnedRepositoryMatchesSnapshot(selected, snapshot)) return null;
    return { agent, task, repository, pinned: selected };
  }
  const [project] = await db
    .select(projectRepoSelection())
    .from(projects)
    .where(eq(projects.id, task.projectId))
    .limit(1);
  if (
    !project ||
    !hasRepo(project) ||
    !project.connectionReady ||
    project.repoUrl !== snapshot.repoUrl ||
    project.gitProvider !== snapshot.gitProvider ||
    !(task.baseBranch ?? project.defaultBranch)
  )
    return null;
  return { agent, task, repository, pinned: null };
}

/** Best-effort supervisor fetch with no task publication or reconcile side effects. */
export async function handleRepoFetchDue(
  db: AppDb,
  source: SessionAuthority,
  hint: FetchHint,
): Promise<void> {
  const { runtimeId } = source;
  const owner = await eligibleExecution(db, runtimeId, hint, false).catch((error: Error) => {
    if (error instanceof TaskRepositoryUnavailable || error instanceof TaskRepositoryExecutionHeld)
      return null;
    throw error;
  });
  if (!owner) return;
  const target = await resolveRepoRuntimeTarget(db, owner.task, owner.agent);
  if (
    target.outcome !== "available" ||
    target.target.runtimeId !== runtimeId ||
    target.target.authority.connectionId !== source.connectionId ||
    target.target.authority.activeConnectionSeq !== source.activeConnectionSeq
  )
    return;
  const { projectId } = owner.task;
  const remoteId = owner.pinned?.ref.remoteId ?? null;
  const { verifiedOwner, repoUrl } = owner.repository;
  const key = JSON.stringify([
    "supervisor",
    runtimeId,
    projectId,
    remoteId,
    repoUrl,
    verifiedOwner.provider,
    verifiedOwner.forgeOrigin,
    verifiedOwner.repositoryId,
  ]);
  await withRepoFetchThrottle(key, FETCH_INTERVAL_MS, async () => {
    const credential = owner.pinned
      ? await prepareExecutionFetchCredential(db, owner.pinned, null, repoUrl)
      : await resolveGitCredential(db, { projectId, op: "fetch", actor: null });
    if (!("witness" in credential))
      await verifyFetchRepository(db, target.target, owner.repository, credential);
    const lockOwners = repoFetchOwnerPolicy.bind({
      runtimeId,
      hint,
      projectId,
      remoteId,
      repository: owner.repository,
      credentialAuthorityHash:
        "witness" in credential ? null : hashTaskStatePayload(credential.authority),
    });
    // The socket retains the physical fetch until ACK or disconnect. Only the
    // supervisor's wait (and therefore its throttle slot) expires here.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        sendRepoRuntimeCommand(
          db,
          target.target,
          fetchRepoCommand(
            hint.agentId,
            owner.repository,
            credential,
            undefined,
            Date.now() + REPO_FETCH_DUE_DEADLINE_MS,
          ),
          {
            timeoutMs: REPO_FETCH_DUE_DEADLINE_MS,
            lockOwners,
            ...("witness" in credential
              ? {
                  pinnedRepository: owner.pinned ?? undefined,
                  executionFetchCredential: credential,
                }
              : { coverageFence: credential.coverageFence }),
          },
        ),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error("Supervisor fetch timed out"));
          }, REPO_FETCH_DUE_DEADLINE_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  });
}

const repoFetchOwnerPolicy = defineDispatchOwnerPolicy(
  "repo-fetch-owner",
  z.object({
    runtimeId: z.string(),
    projectId: z.string(),
    remoteId: z.string().nullable(),
    credentialAuthorityHash: z.string().nullable(),
    repository: verifiedGitRepositorySchema,
    hint: z.object({
      type: z.literal("RepoFetchDue"),
      agentId: z.string(),
      executionGeneration: z.number().int(),
      spawnIncarnationId: z.uuid(),
    }),
  }),
  async (tx, { runtimeId, hint, projectId, remoteId, credentialAuthorityHash, repository }) => {
    // Repository dispatch holds reachability, project, task and agent locks.
    const current = await eligibleExecution(tx, runtimeId, hint, true);
    if (
      !current ||
      current.task.projectId !== projectId ||
      (current.pinned?.ref.remoteId ?? null) !== remoteId ||
      !sameVerifiedGitRepository(repository, current.repository)
    )
      throw new Error("Repository fetch execution changed before dispatch");
    if (
      !current.pinned &&
      hashTaskStatePayload(await currentCredentialAuthority(tx, projectId)) !==
        credentialAuthorityHash
    )
      throw new Error("Repository fetch credential changed before dispatch");
  },
);
