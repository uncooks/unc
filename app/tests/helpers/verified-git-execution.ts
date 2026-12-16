import { gitTokenBinding } from "@/lib/sealed-secret";
import { and, eq, inArray } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { accountIntegrations, agents, projects, secrets } from "@/server/db/schema";
import { patSecretTimestamp } from "@/server/git/pat-storage";
import type { VerifiedRepositoryOwner } from "@/server/git/verified-repository-owner";
import { putSealedSecret, SECRET_NAMES } from "@/server/kbs/secrets-store";
import { scaffoldTask, type ScaffoldOpts, type ScaffoldResult } from "./fixtures";
import { sealTestSecret } from "./secrets";

export const FIXTURE_GIT_ROUTE = {
  repoUrl: "https://github.com/o/r",
  verifiedOwner: {
    provider: "github",
    forgeOrigin: "https://github.com",
    repositoryId: "123",
  },
} as const;

/** Give an existing fixture coordinator explicit, frozen Git execution authority. */
export async function seedVerifiedGitCoordinator(
  db: AppDb,
  scaffold: ScaffoldResult,
  binding: { repoUrl: string; verifiedOwner: VerifiedRepositoryOwner } = FIXTURE_GIT_ROUTE,
): Promise<void> {
  await seedVerifiedGitAgents(db, scaffold, [scaffold.coordinator.id], binding);
}

/** Give session-bearing fork fixtures a verified host checkout for each agent. */
export async function seedVerifiedGitTaskAgents(db: AppDb, scaffold: ScaffoldResult) {
  const agentIds = [scaffold.coordinator.id];
  if (scaffold.worker) agentIds.push(scaffold.worker.id);
  await seedVerifiedGitAgents(db, scaffold, agentIds, FIXTURE_GIT_ROUTE);
}

async function seedVerifiedGitAgents(
  db: AppDb,
  scaffold: ScaffoldResult,
  agentIds: number[],
  binding: { repoUrl: string; verifiedOwner: VerifiedRepositoryOwner },
): Promise<void> {
  const { repoUrl, verifiedOwner } = binding;
  await db
    .update(projects)
    .set({ repoUrl, gitProvider: verifiedOwner.provider, forgeRepoId: verifiedOwner.repositoryId })
    .where(eq(projects.id, scaffold.projectId));
  await db
    .update(agents)
    .set({
      executionProjectId: scaffold.projectId,
      executionRepo: {
        kind: "git",
        projectId: scaffold.projectId,
        repoUrl,
        effectiveRepoUrl: repoUrl,
        gitProvider: verifiedOwner.provider,
        verifiedOwner,
        defaultBranch: "main",
        readOnly: false,
      },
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
  const id = crypto.randomUUID();
  const origin = "https://github.com";
  const sealed = await sealTestSecret(db, accountId, "fixture-repo-token", gitTokenBinding(origin));
  const initialConfig = {
    provider: "github",
    origin,
    owner: { login: "fixture", email: null },
    expiresAt: null,
    refreshSeq: 0,
    verifiedSecret: null,
  } as const;
  await db.transaction(async (tx) => {
    await tx.insert(accountIntegrations).values({
      id,
      accountId,
      provider: "git_pat",
      displayName: "Fixture GitHub PAT",
      accessMode: "all_projects",
      config: initialConfig,
      coverage: [],
    });
    await putSealedSecret(tx, {
      ...sealed,
      accountId,
      scope: "account",
      scopeId: id,
      name: SECRET_NAMES.gitPatToken,
    });
    const [verifiedSecret] = await tx
      .select({
        id: secrets.id,
        updatedAt: patSecretTimestamp(),
      })
      .from(secrets)
      .where(and(eq(secrets.scopeId, id), eq(secrets.name, SECRET_NAMES.gitPatToken)));
    if (!verifiedSecret) throw new Error("Missing fixture PAT slot");
    const verifiedAt = new Date().toISOString();
    await tx
      .update(accountIntegrations)
      .set({
        config: { ...initialConfig, verifiedSecret },
        coverage: remotes.map(({ repoUrl, repoUrlKey, forgeRepoId }) => {
          if (!forgeRepoId) throw new Error("Missing fixture repository ID");
          return { repoUrl, repoUrlKey, forgeRepoId, verifiedAt };
        }),
      })
      .where(eq(accountIntegrations.id, id));
  });
  return id;
}
