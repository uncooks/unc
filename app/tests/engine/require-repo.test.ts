import { repositoryRepairResetSelector } from "@/server/external-failure/cause";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { projects, secrets } from "@/server/db/schema";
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
