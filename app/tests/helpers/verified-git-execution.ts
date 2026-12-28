import { and, eq, inArray } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, projectGitRemotes, projects, tasks } from "@/server/db/schema";
import type { RuntimeGitProvider } from "@/server/git/provider";
import type { VerifiedRepositoryOwner } from "@/server/git/verified-repository-owner";
import {
  attachFixtureRepository,
  scaffoldTask,
  type ScaffoldOpts,
  type ScaffoldResult,
} from "./fixtures";
import { repositoryCoordinates } from "@/server/git/repo-url";
import { seedTestGitPat } from "./secrets";

export const FIXTURE_GIT_ROUTE = {
  repoUrl: "https://github.com/o/r",
  verifiedOwner: {
    provider: "github",
    forgeOrigin: "https://github.com",
    repositoryId: "123",
  },
} as const;

/** Keep the forge probe separate from the agent command stream under test. */
export function fixtureGitProbe(this: RuntimeGitProvider) {
  const { provider, repoUrl, forgeRepoId } = this.repository;
  const { verifiedOwner } = FIXTURE_GIT_ROUTE;
  if (
    provider !== verifiedOwner.provider ||
    repoUrl !== FIXTURE_GIT_ROUTE.repoUrl ||
    forgeRepoId !== verifiedOwner.repositoryId
  )
    throw new Error("Unexpected repository in execution fixture");
  return Promise.resolve({
    gitProvider: verifiedOwner.provider,
    repoId: verifiedOwner.repositoryId,
    defaultBranch: "main",
  });
}

export async function mockFixtureGitProbe() {
  const { onTestFinished, vi } = await import("vitest");
  const { RuntimeGitProvider } = await import("@/server/git/provider");
  const probe = vi.spyOn(RuntimeGitProvider.prototype, "probe").mockImplementation(fixtureGitProbe);
  onTestFinished(() => {
    probe.mockRestore();
  });
}

interface GitBinding {
  repoUrl: string;
  verifiedOwner: VerifiedRepositoryOwner;
}

/** Give an existing fixture coordinator explicit, frozen Git execution authority. */
export async function seedVerifiedGitCoordinator(
  db: AppDb,
  scaffold: ScaffoldResult,
  binding: GitBinding = FIXTURE_GIT_ROUTE,
): Promise<void> {
  await seedVerifiedGitAgents(db, scaffold, [scaffold.coordinator.id], binding);
}

/** Bind the coordinator and any pre-created worker without starting a session. */
export async function seedVerifiedGitTaskAgents(db: AppDb, scaffold: ScaffoldResult) {
  const agentIds = [scaffold.coordinator.id];
  if (scaffold.worker) agentIds.push(scaffold.worker.id);
  await seedVerifiedGitAgents(db, scaffold, agentIds, FIXTURE_GIT_ROUTE);
}

export function verifiedGitExecution(projectId: string, binding: GitBinding = FIXTURE_GIT_ROUTE) {
  const { repoUrl, verifiedOwner } = binding;
  return {
    executionProjectId: projectId,
    executionRepo: {
      kind: "git" as const,
      projectId,
      repoUrl,
      effectiveRepoUrl: repoUrl,
      gitProvider: verifiedOwner.provider,
      verifiedOwner,
      defaultBranch: "main",
      readOnly: false,
    },
  };
}

/** Reproduce a stopped execution saved without its repository identity whose checkout is gone. */
export async function removeUnverifiedCheckout(
  db: AppDb,
  input: { agentId: number; projectId: string; sessionId: string; repoUrl?: string },
) {
  const { kind, projectId, repoUrl, gitProvider, defaultBranch, readOnly } = verifiedGitExecution(
    input.projectId,
  ).executionRepo;
  const saved = {
    kind,
    projectId,
    repoUrl: input.repoUrl ?? repoUrl,
    gitProvider,
    defaultBranch,
    readOnly,
  };
  await db
    .update(agents)
    .set({
      executionProjectId: input.projectId,
      executionRepo: saved,
      worktreePath: "",
      sessionId: input.sessionId,
    })
    .where(eq(agents.id, input.agentId));
  return saved;
}

export async function seedVerifiedGitAgents(
  db: AppDb,
  scaffold: Pick<ScaffoldResult, "projectId" | "taskId">,
  agentIds: number[],
  binding: GitBinding = FIXTURE_GIT_ROUTE,
): Promise<void> {
  const { repoUrl, verifiedOwner } = binding;
  const [project] = await db
    .select({ accountId: projects.accountId })
    .from(projects)
    .where(eq(projects.id, scaffold.projectId));
  if (!project) throw new Error("Missing Git fixture project");
  const owner = { accountId: project.accountId, projectId: scaffold.projectId };
  const [existing] = await db
    .select()
    .from(projectGitRemotes)
    .where(
      and(
        eq(projectGitRemotes.accountId, owner.accountId),
        eq(projectGitRemotes.projectId, owner.projectId),
        eq(projectGitRemotes.repoUrlKey, repositoryCoordinates(repoUrl).repoUrlKey),
        eq(projectGitRemotes.state, "attached"),
      ),
    );
  const remote =
    existing ??
    (await attachFixtureRepository(db, owner, {
      repoUrl,
      name: "execution",
      forgeRepoId: verifiedOwner.repositoryId,
      defaultBranch: "main",
    }));
  if (
    remote.repoUrl !== repoUrl ||
    remote.gitProvider !== verifiedOwner.provider ||
    remote.origin !== verifiedOwner.forgeOrigin ||
    remote.forgeRepoId !== verifiedOwner.repositoryId
  )
    throw new Error("The fixture attachment does not match the execution owner");
  if (!existing) {
    await seedTestGitPat(db, {
      accountId: owner.accountId,
      gitProvider: remote.gitProvider,
      origin: remote.origin,
      projectIds: [owner.projectId],
      repositories: [remote],
    });
  }
  const [task] = await db
    .select({ baseBranch: tasks.baseBranch })
    .from(tasks)
    .where(eq(tasks.id, scaffold.taskId));
  const baseBranch = task?.baseBranch ?? remote.defaultBranch;
  await db
    .update(tasks)
    .set({ deliveryCode: "required", remoteId: remote.id, baseBranch })
    .where(and(eq(tasks.id, scaffold.taskId), eq(tasks.projectId, scaffold.projectId)));
  const execution = verifiedGitExecution(scaffold.projectId, binding);
  await db
    .update(agents)
    .set({
      ...execution,
      executionRepo: { ...execution.executionRepo, defaultBranch: baseBranch },
    })
    .where(and(eq(agents.taskId, scaffold.taskId), inArray(agents.id, agentIds)));
}

export async function scaffoldVerifiedGitTask(db: AppDb, opts?: ScaffoldOpts) {
  const scaffold = await scaffoldTask(db, opts);
  await seedVerifiedGitCoordinator(db, scaffold);
  return scaffold;
}

/** Seed a verified GitHub PAT whose readiness and dispatch fences run against real rows. */
export async function seedPinnedGithubCredential(
  db: AppDb,
  accountId: string,
  remotes: readonly { repoUrl: string; repoUrlKey: string; forgeRepoId: string | null }[],
): Promise<string> {
  return seedTestGitPat(db, {
    accountId,
    gitProvider: "github",
    origin: "https://github.com",
    repositories: remotes,
  });
}
