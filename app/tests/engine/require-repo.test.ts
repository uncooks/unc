import { eq } from "drizzle-orm";
import { repositoryRepairResetSelector } from "@/server/external-failure/cause";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { projectGitRemotes, projectLinks, projects } from "@/server/db/schema";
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
  TaskRepositoryUnavailable,
  type TaskExecutionRepositoryInput,
} from "@/server/git/task-repository";
import {
  isSameProjectRepository,
  hasRepo,
  requireRepo,
  RepoRequiredError,
} from "@/server/engine/repo";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { seedAccount } from "../helpers/secrets";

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
  const project = { id: "pinned-project", accountId: "pinned-account" };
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
    await destroyTestDatabase(pglite);
  });

  it("admits scratch without remote history and refuses missing pins without substituting defaults", async () => {
    await expect(readTaskExecutionRepository(db, attempt, project)).resolves.toEqual({
      kind: "scratch",
    });
    const row = await insertRemote("origin", remote.forgeRepoId, remote.repoUrl);
    await expect(readTaskExecutionRepository(db, attempt, project)).rejects.toBeInstanceOf(
      TaskRepositoryUnavailable,
    );
    await expect(
      readTaskExecutionRepository(db, { ...attempt, remoteId: row.id }, project),
    ).resolves.toMatchObject({
      kind: "pinned",
      ref: { remoteId: row.id },
    });
    await db.transaction((tx) => retireProjectRemote(tx, row, "retiring"));
    await expect(readTaskExecutionRepository(db, attempt, project)).rejects.toBeInstanceOf(
      TaskRepositoryUnavailable,
    );
    await expect(
      readTaskExecutionRepository(db, { ...attempt, deliveryCode: "not_required" }, project),
    ).resolves.toEqual({ kind: "scratch" });
  });

  it("keeps the pin across a default switch, but rejects drift, retirement and a missing base", async () => {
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
