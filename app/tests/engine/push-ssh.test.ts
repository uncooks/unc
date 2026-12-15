import { sshKeyBinding } from "@/lib/sealed-secret";
import { installTestCodeTarget } from "../helpers/code-target";
import { sealTestSecret } from "../helpers/secrets";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  agents,
  artifacts,
  events,
  gitPushRequests,
  projectBranchRules,
  projects,
  remoteBranchRules,
  secrets,
  taskEffects,
  tasks,
} from "@/server/db/schema";
import { SIGNED_COMMITS_REQUIRED } from "@/lib/connection-label";
import { insertProjectRemote } from "@/server/git/project-remotes";
import { pushCoordinatorWithSshKey } from "@/server/engine/push";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask as scaffoldTaskFixture } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { FIXTURE_GIT_ROUTE, seedVerifiedGitCoordinator } from "../helpers/verified-git-execution";
import { acceptRuntimeCommand, checkedRuntimeCommandMock } from "../helpers/runtime-command-mocks";

const route = {
  ...FIXTURE_GIT_ROUTE,
  verifiedOwner: { ...FIXTURE_GIT_ROUTE.verifiedOwner, repositoryId: "7" },
};
const worktreePath = "/worktrees/verified/b1";
const spawnIncarnationId = "88b86144-db2e-4197-9e83-422f4b78339b";

async function scaffoldSshTask(db: Awaited<ReturnType<typeof createTestDatabase>>["db"]) {
  const task = await scaffoldTaskFixture(db, { coordinatorState: "idle" });
  await seedVerifiedGitCoordinator(db, task, route);
  const { runtimeId } = await createTestRuntime(db, { accountId: task.accountId });
  await db
    .update(agents)
    .set({ runtimeId, worktreePath, turnIncarnationId: spawnIncarnationId })
    .where(eq(agents.id, task.coordinator.id));
  return { ...task, runtimeId };
}

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  const mock = currentRuntimeConnectionMock(actual);
  return {
    ...mock,
    authorityForRuntime: vi
      .spyOn(actual, "authorityForRuntime")
      .mockImplementation(mock.authorityForRuntime),
    isRuntimeConnected: vi
      .spyOn(actual, "isRuntimeConnected")
      .mockImplementation(mock.isRuntimeConnected),
    runtimeHasCapability: vi
      .spyOn(actual, "runtimeHasCapability")
      .mockImplementation(mock.runtimeHasCapability),
  };
});

vi.mock("@/server/runtime/commands", async () => {
  const { acceptRuntimeCommand, checkedSpyOn } = await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  checkedSpyOn(actual, "sendRuntimeCommand").mockImplementation(acceptRuntimeCommand);
  return actual;
});

// Stub PR auto-creation network call so the happy path completes without
// touching GitHub / GitLab. The artifact-insert + ArtifactCreated event
// remain produced by the engine helper.
vi.mock("@/server/git/provider", () => ({
  prepareForgeRuntimeProvider: vi.fn(),
  createGitProviderForProject: vi.fn(() => ({
    findPullRequests: vi.fn(() => Promise.resolve([])),
    createPullRequest: vi.fn(() =>
      Promise.resolve({
        id: 1,
        number: 42,
        webUrl: "https://example.com/pr/42",
        sourceRepositoryId: "7",
        targetRepositoryId: "7",
        headSha: "b".repeat(40),
      }),
    ),
  })),
}));

import { sendRuntimeCommand } from "@/server/runtime/commands";

beforeEach(() => {
  process.env.VITEST = "true";
  vi.mocked(sendRuntimeCommand).mockReset();
  vi.mocked(sendRuntimeCommand).mockImplementation(checkedRuntimeCommandMock(acceptRuntimeCommand));
});

afterEach(() => {
  vi.mocked(sendRuntimeCommand).mockReset();
});

describe("pushCoordinatorWithSshKey", () => {
  it("refuses an advisory coordinator before forwarding the SSH secret or creating push/PR artifacts", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldSshTask(db);
      await db
        .update(agents)
        .set({
          executionRepo: {
            kind: "git",
            projectId: s.projectId,
            repoUrl: route.repoUrl,
            effectiveRepoUrl: route.repoUrl,
            verifiedOwner: route.verifiedOwner,
            defaultBranch: "main",
            gitProvider: "github",
            readOnly: true,
          },
        })
        .where(eq(agents.id, s.coordinator.id));

      await expect(
        pushCoordinatorWithSshKey(
          db,
          s.taskId,
          (
            await sealTestSecret(
              db,
              s.accountId,
              "SECRET-ADVISORY-SSH",
              sshKeyBinding("https://github.com/o/r"),
            )
          ).envelope,
        ),
      ).rejects.toThrow(/separate development task created by a project member/i);

      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
      expect(await db.select().from(artifacts).where(eq(artifacts.taskId, s.taskId))).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([false, true])(
    "forwards a GitPushSsh command with the supplied key and creates a branch-pushed artifact: target=%s",
    async (target) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldSshTask(db);
        const SECRET =
          "-----BEGIN OPENSSH PRIVATE KEY-----\nMOCK-FAKE-KEY\n-----END OPENSSH PRIVATE KEY-----\n";

        if (target) await installTestCodeTarget(db, s.taskId);
        const sealedSecret = await sealTestSecret(
          db,
          s.accountId,
          SECRET,
          sshKeyBinding("https://github.com/o/r"),
        );
        await pushCoordinatorWithSshKey(db, s.taskId, sealedSecret.envelope);

        // Runtime command was sent with the GitPushSsh variant.
        const sendMock = vi.mocked(sendRuntimeCommand);
        expect(sendMock).toHaveBeenCalledTimes(1);
        const firstCall = sendMock.mock.calls[0];
        expect(firstCall).toBeDefined();
        const [runtimeIdArg, commandArg] = firstCall ?? [];
        expect(runtimeIdArg).toBe(s.runtimeId);
        expect(commandArg).toMatchObject({
          type: "GitPushSsh",
          agentId: String(s.coordinator.id),
          repoUrl: "https://github.com/o/r",
          sshPrivateKey: sealedSecret.envelope,
          branch: "b1",
          worktreePath,
          expectedExecutionGeneration: 0,
          expectedSpawnIncarnationId: spawnIncarnationId,
          verifiedOwner: route.verifiedOwner,
        });

        if (target) expect(commandArg).toHaveProperty("expectedRemoteHeadSha", "a".repeat(40));
        else expect(commandArg).not.toHaveProperty("expectedRemoteHeadSha");

        // branch-pushed artifact created.
        const artRows = await db.select().from(artifacts).where(eq(artifacts.taskId, s.taskId));
        const branchArt = artRows.find((a) => a.type === "branch-pushed");
        expect(branchArt).toBeDefined();
        expect(branchArt?.title).toBe("b1");
        expect(branchArt?.refData).toMatchObject({ sha: "a".repeat(40), branch: "b1" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("does not require tasks.dirty=true on entry (works after a failed PAT push)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldSshTask(db);

      // Explicitly mark dirty=false (the auto-push path would short-circuit
      // here; the SSH path must still proceed).
      await db.update(tasks).set({ dirty: false }).where(eq(tasks.id, s.taskId));

      await pushCoordinatorWithSshKey(
        db,
        s.taskId,
        (
          await sealTestSecret(
            db,
            s.accountId,
            "key-bytes",
            sshKeyBinding("https://github.com/o/r"),
          )
        ).envelope,
      );

      expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalledTimes(1);
      const taskAfter = await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1);
      // dirty should remain (or become) false.
      expect(taskAfter[0]?.dirty).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    "exact",
    "sibling remote",
    "wrong forge ID",
    "other branch",
    "false",
    "absent",
  ] as const)("uses only the pinned route's affirmative signed policy: %s", async (policy) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldSshTask(db);
      const remote = await db.transaction((tx) =>
        insertProjectRemote(tx, {
          state: "attached",
          accountId: s.accountId,
          projectId: s.projectId,
          gitProvider: route.verifiedOwner.provider,
          repoUrl: route.repoUrl,
          origin: route.verifiedOwner.forgeOrigin,
          forgeRepoId: route.verifiedOwner.repositoryId,
          defaultBranch: "main",
        }),
      );
      await db
        .update(tasks)
        .set({ remoteId: remote.id, baseBranch: "main" })
        .where(eq(tasks.id, s.taskId));
      await db
        .update(projects)
        .set({ repoUrl: null, gitProvider: null, defaultBranch: null })
        .where(eq(projects.id, s.projectId));
      await db.delete(secrets).where(eq(secrets.scopeId, s.projectId));
      if (policy !== "absent") {
        const policyRemote =
          policy === "sibling remote"
            ? await db.transaction((tx) =>
                insertProjectRemote(tx, {
                  state: "attached",
                  accountId: s.accountId,
                  projectId: s.projectId,
                  gitProvider: route.verifiedOwner.provider,
                  name: "sibling",
                  repoUrl: "https://github.com/o/sibling",
                  origin: route.verifiedOwner.forgeOrigin,
                  forgeRepoId: "8",
                  defaultBranch: "main",
                }),
              )
            : remote;
        await db.insert(remoteBranchRules).values({
          projectId: s.projectId,
          remoteId: policyRemote.id,
          forgeRepoId:
            policy === "wrong forge ID"
              ? "99"
              : policy === "sibling remote"
                ? "8"
                : route.verifiedOwner.repositoryId,
          branch: policy === "other branch" ? "release" : "main",
          requiresSignedCommits: policy !== "false",
          checkedAt: new Date(),
        });
      }
      const { envelope } = await sealTestSecret(
        db,
        s.accountId,
        "key",
        sshKeyBinding(route.repoUrl),
      );
      const push = pushCoordinatorWithSshKey(db, s.taskId, envelope);
      if (policy === "exact") {
        await expect(push).rejects.toMatchObject({
          name: "RepoNotReadyError",
          problems: [{ code: SIGNED_COMMITS_REQUIRED }],
        });
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
      } else {
        await expect(push).resolves.toBeUndefined();
        expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command)).toEqual([
          expect.objectContaining({ type: "GitPushSsh", repoUrl: route.repoUrl }),
        ]);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  describe("connection readiness", () => {
    async function sshReadyTask(db: Awaited<ReturnType<typeof createTestDatabase>>["db"]) {
      const s = await scaffoldSshTask(db);
      // The project's only automation credential is gone.
      await db.delete(secrets).where(eq(secrets.scopeId, s.projectId));
      return s;
    }

    it("pushes with the user's key when the only problem is a missing credential", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await sshReadyTask(db);
        await pushCoordinatorWithSshKey(
          db,
          s.taskId,
          (
            await sealTestSecret(
              db,
              s.accountId,
              "key-bytes",
              sshKeyBinding("https://github.com/o/r"),
            )
          ).envelope,
        );
        expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, c]) => c.type)).toEqual([
          "GitPushSsh",
        ]);
        expect(
          await db
            .select()
            .from(projectBranchRules)
            .where(eq(projectBranchRules.projectId, s.projectId)),
        ).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("refuses confirmed signed-commit policy with no automation credential", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await sshReadyTask(db);
        await db.update(tasks).set({ dirty: true }).where(eq(tasks.id, s.taskId));
        await db.insert(projectBranchRules).values({
          projectId: s.projectId,
          repoUrl: route.repoUrl,
          gitProvider: "github",
          branch: "main",
          requiresSignedCommits: true,
          checkedAt: new Date(),
        });
        const push = pushCoordinatorWithSshKey(
          db,
          s.taskId,
          (
            await sealTestSecret(
              db,
              s.accountId,
              "key-bytes",
              sshKeyBinding("https://github.com/o/r"),
            )
          ).envelope,
        );
        await expect(push).rejects.toThrow("Branch main requires signed commits");
        await expect(push).rejects.toMatchObject({
          name: "RepoNotReadyError",
          problems: [{ code: SIGNED_COMMITS_REQUIRED }],
        });
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
        expect(
          await db.select().from(gitPushRequests).where(eq(gitPushRequests.taskId, s.taskId)),
        ).toEqual([]);
        expect(
          await db
            .select()
            .from(taskEffects)
            .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "git_push"))),
        ).toEqual([]);
        expect(await db.select().from(artifacts).where(eq(artifacts.taskId, s.taskId))).toEqual([]);
        const [task] = await db
          .select({ dirty: tasks.dirty })
          .from(tasks)
          .where(eq(tasks.id, s.taskId));
        expect(task?.dirty).toBe(true);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("does not apply affirmative rules for another repository or branch", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await sshReadyTask(db);
        await db.insert(projectBranchRules).values([
          {
            projectId: s.projectId,
            repoUrl: "https://github.com/o/old",
            gitProvider: "github",
            branch: "main",
            requiresSignedCommits: true,
            checkedAt: new Date(),
          },
          {
            projectId: s.projectId,
            repoUrl: route.repoUrl,
            gitProvider: "github",
            branch: "old-base",
            requiresSignedCommits: true,
            checkedAt: new Date(),
          },
        ]);
        await pushCoordinatorWithSshKey(
          db,
          s.taskId,
          (
            await sealTestSecret(
              db,
              s.accountId,
              "key-bytes",
              sshKeyBinding("https://github.com/o/r"),
            )
          ).envelope,
        );
        expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, c]) => c.type)).toEqual([
          "GitPushSsh",
        ]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("does not send from a checkout without a frozen incarnation", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await sshReadyTask(db);
        await db
          .update(agents)
          .set({ turnIncarnationId: null })
          .where(eq(agents.id, s.coordinator.id));
        await expect(
          pushCoordinatorWithSshKey(
            db,
            s.taskId,
            (
              await sealTestSecret(
                db,
                s.accountId,
                "key-bytes",
                sshKeyBinding("https://github.com/o/r"),
              )
            ).envelope,
          ),
        ).rejects.toThrow("code_target_repository_mismatch");
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  it("throws a meaningful error when coordinator has no runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTaskFixture(db, { coordinatorState: "idle" });
      // coordinator.runtimeId left null
      await expect(
        pushCoordinatorWithSshKey(
          db,
          s.taskId,
          (await sealTestSecret(db, s.accountId, "key", sshKeyBinding("https://github.com/o/r")))
            .envelope,
        ),
      ).rejects.toThrow(/runtime/i);
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not write the SSH key into any task event", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldSshTask(db);

      const KEY = "SECRET-SSH-KEY-SENTINEL-XYZ";
      const sealedKey = await sealTestSecret(
        db,
        s.accountId,
        KEY,
        sshKeyBinding("https://github.com/o/r"),
      );
      await pushCoordinatorWithSshKey(db, s.taskId, sealedKey.envelope);
      const stored = await db.select().from(secrets).where(eq(secrets.accountId, s.accountId));
      expect(stored.map((row) => row.name)).toEqual(["git_token"]);
      expect(JSON.stringify(stored)).not.toContain(sealedKey.envelope.ct);
      expect(JSON.stringify(stored)).not.toContain(KEY);

      const eventRows = await db.select().from(events).where(eq(events.taskId, s.taskId));
      for (const ev of eventRows) {
        const payloadJson = JSON.stringify(ev.payload);
        expect(payloadJson, `event ${ev.eventType} leaked key`).not.toContain(
          "SECRET-SSH-KEY-SENTINEL",
        );
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
