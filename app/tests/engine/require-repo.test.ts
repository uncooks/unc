import { repositoryRepairResetSelector } from "@/server/external-failure/cause";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { projectGitRemotes, projectLinks, projects, secrets } from "@/server/db/schema";
import { taskCodeTargetSchema } from "@/server/db/json-types";
import {
  resolveNewReadOnlyExecutionTarget,
  resolveStoredReadOnlyExecutionTarget,
} from "@/server/engine/agent-execution-repo";
import { legacyOriginId } from "@/server/git/legacy-authority";
import {
  insertProjectRemote,
  retireProjectRemote,
  setDefaultProjectRemote,
} from "@/server/git/project-remotes";
import {
  assertLockedTaskExecutionRepository,
  readPinnedRepositoryReadiness,
  readTaskExecutionRepository,
  TaskRepositoryExecutionHeld,
  TaskRepositoryUnavailable,
  type TaskExecutionRepositoryInput,
} from "@/server/git/task-repository";
import {
  isSameProjectRepository,
  buildSpawnGitConfig,
  hasRepo,
  projectRepoSelection,
  requireRepo,
  RepoNotReadyError,
  RepoRequiredError,
} from "@/server/engine/repo";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { seedAccount, seedProjectGitToken } from "../helpers/secrets";

const full = {
  id: "prj_1",
  slug: "acme",
  repoUrl: "https://github.com/o/r",
  hasGitToken: true,
  connectionReady: true,
  defaultBranch: "main",
  gitProvider: "github" as const,
};
const repoLess = {
  id: "prj_2",
  slug: "product",
  repoUrl: null,
  hasGitToken: false,
  connectionReady: false,
  defaultBranch: null,
  gitProvider: null,
};
const missingRepoFields = [{ repoUrl: null }, { defaultBranch: null }, { gitProvider: null }];

describe("pinned task execution repository", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  const project = { id: "pinned-project", accountId: "pinned-account", repoUrl: full.repoUrl };
  const owner = { accountId: project.accountId, projectId: project.id };
  const attempt = {
    id: "task",
    projectId: project.id,
    codeTarget: null,
    remoteId: null,
    baseBranch: "release/one",
    deliveryCode: "required",
  } satisfies TaskExecutionRepositoryInput;
  const remote = {
    ...owner,
    repoUrl: "https://github.com/o/pinned",
    origin: "https://github.com",
    forgeRepoId: "12",
    gitProvider: "github",
    defaultBranch: "main",
    state: "attached",
  } as const;
  const insertRemote = (name: string, forgeRepoId: string, repoUrl: string) =>
    db.transaction((tx) => insertProjectRemote(tx, { ...remote, name, forgeRepoId, repoUrl }));

  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
    await seedAccount(db, { id: project.accountId, slug: project.accountId });
    await db.insert(projects).values({ ...project, slug: project.id });
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await destroyTestDatabase(pglite);
  });

  it("holds converted Git while disabled but preserves legacy and ordinary scratch", async () => {
    vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "0");
    await expect(readTaskExecutionRepository(db, attempt, project)).resolves.toEqual({
      kind: "legacy",
    });
    const row = await insertRemote("origin", remote.forgeRepoId, remote.repoUrl);
    await expect(
      readTaskExecutionRepository(db, { ...attempt, remoteId: row.id }, project),
    ).rejects.toBeInstanceOf(TaskRepositoryExecutionHeld);
    await expect(readTaskExecutionRepository(db, attempt, project)).rejects.toBeInstanceOf(
      TaskRepositoryExecutionHeld,
    );
    await expect(
      readTaskExecutionRepository(db, { ...attempt, deliveryCode: "not_required" }, project),
    ).resolves.toEqual({ kind: "scratch" });
  });

  it("keeps the pin across a default switch, but rejects drift, retirement and a missing base", async () => {
    vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
    const a = await insertRemote("origin", remote.forgeRepoId, remote.repoUrl);
    const b = await insertRemote("other", "13", "https://github.com/o/another");
    const task = { ...attempt, remoteId: a.id };
    const prepared = await readTaskExecutionRepository(db, task, project);
    expect(prepared).toMatchObject({
      kind: "pinned",
      repoUrl: remote.repoUrl,
      baseBranch: "release/one",
    });
    if (prepared.kind !== "pinned") throw new Error("Missing pinned repository");
    await expect(readPinnedRepositoryReadiness(db, prepared)).resolves.toMatchObject({
      ready: false,
    });
    await db.transaction((tx) => setDefaultProjectRemote(tx, b));
    await expect(
      db.transaction((tx) => assertLockedTaskExecutionRepository(tx, task, prepared, project)),
    ).resolves.toEqual(prepared);
    await expect(
      db.transaction((tx) =>
        assertLockedTaskExecutionRepository(tx, { ...task, baseBranch: "main" }, prepared, project),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    for (const bad of [
      { ...task, baseBranch: null },
      { ...task, remoteId: null },
    ]) {
      await expect(readTaskExecutionRepository(db, bad, project)).rejects.toBeInstanceOf(
        TaskRepositoryUnavailable,
      );
    }
    await db.transaction((tx) => retireProjectRemote(tx, a, "retiring"));
    await expect(readTaskExecutionRepository(db, task, project)).rejects.toBeInstanceOf(
      TaskRepositoryUnavailable,
    );
  });

  it("admits a migrated absent-ID PR target including Other, not an explicit conflict", async () => {
    vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
    const remoteId = legacyOriginId(owner);
    await db.insert(projectGitRemotes).values({
      ...remote,
      id: remoteId,
      name: "origin",
      isDefault: true,
      repoUrlKey: "github.com/o/pinned",
    });
    const codeTarget = taskCodeTargetSchema.parse({
      kind: "trigger_pr_head",
      repository: {
        repoUrl: "https://www.github.com/o/pinned.git",
        provider: "github",
        forgeRepoId: null,
      },
      branch: "pr-head",
      baseBranch: "main",
      initialHeadSha: "1".repeat(40),
    });
    const task = {
      ...attempt,
      deliveryCode: "not_required",
      remoteId,
      baseBranch: "main",
      codeTarget,
    } as const;
    await expect(readTaskExecutionRepository(db, task, project)).resolves.toMatchObject({
      kind: "pinned",
      verifiedOwner: { repositoryId: "12" },
    });
    await expect(
      readTaskExecutionRepository(
        db,
        {
          ...task,
          codeTarget: {
            ...codeTarget,
            repository: { ...codeTarget.repository, forgeRepoId: "13" },
          },
        },
        project,
      ),
    ).rejects.toBeInstanceOf(TaskRepositoryUnavailable);
  });

  it("uses a linked default only at capture and requires the original direct link on resume", async () => {
    const a = await insertRemote("origin", remote.forgeRepoId, remote.repoUrl);
    const b = await insertRemote("other", "13", "https://github.com/o/another");
    const host = { id: "scratch-host", slug: "scratch-host", accountId: project.accountId };
    await db.insert(projects).values(host);
    await db.insert(projectLinks).values({
      id: "scratch-link",
      accountId: project.accountId,
      sourceProjectId: host.id,
      targetProjectId: project.id,
    });
    vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "0");
    await expect(resolveNewReadOnlyExecutionTarget(db, host.id, project.id)).rejects.toBeInstanceOf(
      TaskRepositoryExecutionHeld,
    );
    vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
    const first = await resolveNewReadOnlyExecutionTarget(db, host.id, project.id);
    await db.transaction((tx) => setDefaultProjectRemote(tx, b));
    const retained = await resolveStoredReadOnlyExecutionTarget(db, host.id, first.snapshot);
    expect(retained).toMatchObject({
      pinnedRepository: { ref: { remoteId: a.id } },
      snapshot: first.snapshot,
    });
    await expect(resolveNewReadOnlyExecutionTarget(db, host.id, project.id)).resolves.toMatchObject(
      { pinnedRepository: { ref: { remoteId: b.id } } },
    );
    await db.delete(projectLinks).where(eq(projectLinks.sourceProjectId, host.id));
    await expect(resolveStoredReadOnlyExecutionTarget(db, host.id, first.snapshot)).rejects.toThrow(
      "scope link",
    );
  });
});

describe("requireRepo", () => {
  it("returns repository metadata without a credential", () => {
    expect(requireRepo(full)).toEqual({
      repoUrl: "https://github.com/o/r",
      defaultBranch: "main",
      gitProvider: "github",
    });
  });

  it("rejects each missing metadata field", () => {
    for (const missing of missingRepoFields) {
      expect(() => requireRepo({ ...full, ...missing })).toThrow(RepoRequiredError);
    }
  });

  it("rejects blank repository metadata", () => {
    for (const field of ["repoUrl", "defaultBranch"] as const) {
      expect(() => requireRepo({ ...full, [field]: "" })).toThrow(RepoRequiredError);
    }
  });

  it("names the project with an id and placeholder fallback", () => {
    expect(() => requireRepo({ ...full, repoUrl: null })).toThrow(/acme/);
    expect(() => requireRepo({ ...repoLess, slug: undefined })).toThrow(/prj_2/);
    expect(() => requireRepo({ ...repoLess, slug: undefined, id: undefined })).toThrow(/unknown/);
  });
});

describe("hasRepo", () => {
  it("requires complete metadata only; credentials are readiness, not repository", () => {
    expect(hasRepo(full)).toBe(true);
    const unready = { ...full, hasGitToken: false, connectionReady: false };
    expect(hasRepo(unready)).toBe(true);
    expect(() => requireRepo(unready)).not.toThrow();
    for (const missing of missingRepoFields) {
      expect(hasRepo({ ...full, ...missing })).toBe(false);
    }
    expect(hasRepo(repoLess)).toBe(false);
  });
});

describe("buildSpawnGitConfig", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let envelope: Awaited<ReturnType<typeof seedProjectGitToken>>["envelope"];
  const user = { id: "spawn-user", name: "joe", email: "a@example.com", gitEmail: null };

  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
    await seedAccount(db, { id: "repo-account", slug: "repo-account" });
    await db.insert(projects).values({
      id: full.id,
      slug: full.slug,
      accountId: "repo-account",
      repoUrl: full.repoUrl,
      defaultBranch: full.defaultBranch,
      gitProvider: full.gitProvider,
    });
    ({ envelope } = await seedProjectGitToken(db, {
      accountId: "repo-account",
      projectId: full.id,
      plaintext: "synthetic-repo-token",
    }));
  });
  afterEach(async () => destroyTestDatabase(pglite));

  it("selects every project column together with credential presence and the effective forge repository id", async () => {
    const [project] = await db.select().from(projects).where(eq(projects.id, full.id));
    const [projection] = await db
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, full.id));
    expect(projection).toEqual({
      ...project,
      hasGitToken: true,
      connectionReady: true,
      effectiveForgeRepoId: null,
    });
    await db.delete(secrets).where(eq(secrets.scopeId, full.id));
    const [withoutCredential] = await db
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, full.id));
    expect(withoutCredential).toEqual({
      ...project,
      hasGitToken: false,
      connectionReady: false,
      effectiveForgeRepoId: null,
    });
  });

  it("forwards the persisted envelope and keeps plaintext out of storage and the command", async () => {
    const cfg = await buildSpawnGitConfig(db, full, {
      worktree: (repo) => ({ type: "Branch", parentBranch: repo.defaultBranch, branch: "b" }),
      user,
      wireName: "coordinator",
    });
    expect(cfg).toEqual({
      authScheme: "github_token",
      repoUrl: full.repoUrl,
      gitToken: envelope,
      coverageFence: null,
      worktree: { type: "Branch", parentBranch: "main", branch: "b" },
      userName: "joe [@coordinator]",
      userEmail: "a@example.com",
    });
    const rows = await db.select().from(secrets).where(eq(secrets.scopeId, full.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kid: envelope.kid,
      ciphertext: `${envelope.enc}.${envelope.ct}`,
    });
    expect(JSON.stringify({ cfg, rows })).not.toContain("synthetic-repo-token");
  });

  it("prefers the user's git email", async () => {
    const cfg = await buildSpawnGitConfig(db, full, {
      worktree: () => ({ type: "Detached", parentBranch: "main" }),
      user: { ...user, gitEmail: "git@example.com" },
      wireName: "manager",
    });
    expect(cfg?.userEmail).toBe("git@example.com");
  });

  it("omits identity when there is no user row", async () => {
    const cfg = await buildSpawnGitConfig(db, full, {
      worktree: () => ({ type: "Detached", parentBranch: "main" }),
      user: undefined,
      wireName: "manager",
    });
    expect(cfg?.userName).toBeUndefined();
    expect(cfg?.userEmail).toBeUndefined();
  });

  it("returns null for incomplete repositories without invoking the worktree callback", async () => {
    let called = 0;
    for (const project of [
      repoLess,
      ...missingRepoFields.map((missing) => ({ ...full, ...missing })),
    ]) {
      expect(
        await buildSpawnGitConfig(db, project, {
          worktree: () => {
            called += 1;
            return { type: "Detached", parentBranch: "main" };
          },
          user,
          wireName: "manager",
        }),
      ).toBeNull();
    }
    expect(called).toBe(0);
  });

  it("rejects a stale readiness projection after the secret is deleted", async () => {
    await db.delete(secrets).where(eq(secrets.scopeId, full.id));
    await expect(
      buildSpawnGitConfig(db, full, {
        worktree: () => ({ type: "Detached", parentBranch: "main" }),
        user,
        wireName: "manager",
      }),
    ).rejects.toThrow(RepoNotReadyError);
  });

  it("refuses a repository project whose connection is not ready, with the problem copy", async () => {
    await db.delete(secrets).where(eq(secrets.scopeId, full.id));
    await expect(
      buildSpawnGitConfig(
        db,
        { ...full, hasGitToken: false, connectionReady: false },
        {
          worktree: () => ({ type: "Detached", parentBranch: "main" }),
          user,
          wireName: "manager",
        },
      ),
    ).rejects.toThrow(/Nothing can clone or push to this repository/);
  });
});

it("compares frozen repository URLs canonically while retaining the immutable-id fence", () => {
  const project = {
    repoUrl: "https://github.com/org/repo.git",
    gitProvider: "github" as const,
    forgeRepoId: "7",
  };
  expect(
    isSameProjectRepository({ ...project, repoUrl: "https://github.com/org/repo" }, project),
  ).toBe(true);
  expect(isSameProjectRepository({ ...project, forgeRepoId: "8" }, project)).toBe(false);
});

it("narrows identity-repair resets to the exact scope, credential and tagged caller failure", () => {
  expect(
    repositoryRepairResetSelector("account", "repo:github:github.com:7", "pat:secret"),
  ).toEqual({
    accountId: "account",
    scopeKey: "repo:github:github.com:7",
    credentialKey: "pat:secret",
    errorClass: "repository_id_repair",
  });
});
