import { z } from "zod";
import { defineDispatchOwnerPolicy } from "@/server/runtime/dispatch-policy";
import { eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, projects, roles, tasks } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { RuntimeSignal } from "@/server/runtime/protocol";
import { resolveGitCredential } from "@/server/git/credentials";
import {
  executionGitRepository,
  sameVerifiedGitRepository,
  verifiedGitRepositorySchema,
} from "@/server/git/verified-repository-owner";
import { EXECUTION_REPO_INVALIDATED } from "@/server/engine/agent-execution-repo";
import { projectRepoSelection, hasRepo } from "@/server/engine/repo";
import { lockRuntimeReachabilityForProject } from "@/server/engine/runtime-pinning";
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
  const projectQuery = db
    .select(projectRepoSelection())
    .from(projects)
    .where(eq(projects.id, agent.executionRepo.projectId))
    .limit(1);
  const [project] = lock ? await projectQuery.for("share") : await projectQuery;
  const snapshot = agent.executionRepo;
  const repository = executionGitRepository(snapshot);
  if (
    !repository ||
    !project ||
    !hasRepo(project) ||
    !project.connectionReady ||
    project.repoUrl !== snapshot.repoUrl ||
    project.gitProvider !== snapshot.gitProvider ||
    agent.executionProjectId !== project.id
  )
    return null;
  const [task] = await db.select().from(tasks).where(eq(tasks.id, agent.taskId)).limit(1);
  if (!task || !(task.baseBranch ?? project.defaultBranch)) return null;
  return { agent, project, task, repository };
}

/** Best-effort supervisor fetch with no task publication or reconcile side effects. */
export async function handleRepoFetchDue(
  db: AppDb,
  runtimeId: string,
  hint: FetchHint,
): Promise<void> {
  const owner = await eligibleExecution(db, runtimeId, hint, false);
  if (!owner) return;
  const target = await resolveRepoRuntimeTarget(db, owner.task, owner.agent);
  if (target.outcome !== "available" || target.target.runtimeId !== runtimeId) return;
  const { verifiedOwner, repoUrl } = owner.repository;
  const key = JSON.stringify([
    "supervisor",
    runtimeId,
    owner.project.id,
    repoUrl,
    verifiedOwner.provider,
    verifiedOwner.forgeOrigin,
    verifiedOwner.repositoryId,
  ]);
  await withRepoFetchThrottle(key, FETCH_INTERVAL_MS, async () => {
    const credential = await resolveGitCredential(db, {
      projectId: owner.project.id,
      op: "fetch",
      actor: null,
    });
    await verifyFetchRepository(db, target.target, owner.repository, credential);
    await sendRepoRuntimeCommand(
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
        coverageFence: credential.coverageFence,
        lockOwners: repoFetchOwnerPolicy.bind({
          runtimeId,
          hint,
          projectId: owner.project.id,
          repository: owner.repository,
        }),
      },
    );
  });
}

const repoFetchOwnerPolicy = defineDispatchOwnerPolicy(
  "repo-fetch-owner",
  z.object({
    runtimeId: z.string(),
    projectId: z.string(),
    repository: verifiedGitRepositorySchema,
    hint: z.object({
      type: z.literal("RepoFetchDue"),
      agentId: z.string(),
      executionGeneration: z.number().int(),
      spawnIncarnationId: z.uuid(),
    }),
  }),
  async (tx, { runtimeId, hint, projectId, repository }) => {
    if (!(await lockRuntimeReachabilityForProject(tx, runtimeId, projectId)))
      throw new Error("Repository fetch project is no longer reachable");
    const current = await eligibleExecution(tx, runtimeId, hint, true);
    if (
      !current ||
      current.project.id !== projectId ||
      !sameVerifiedGitRepository(repository, current.repository)
    )
      throw new Error("Repository fetch execution changed before dispatch");
  },
);
