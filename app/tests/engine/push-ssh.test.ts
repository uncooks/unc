import { installTestCodeTarget } from "../helpers/code-target";
import { sealTestSecret } from "../helpers/secrets";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { agents, artifacts, secrets, tasks, projects } from "@/server/db/schema";
import { installFakeProjectProblem, uninstallFakeCoverage } from "../helpers/fake-coverage";
import { pushCoordinatorWithSshKey } from "@/server/engine/push";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask as scaffoldTaskFixture } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { acceptRuntimeCommand, checkedRuntimeCommandMock } from "../helpers/runtime-command-mocks";

const scaffoldTask: typeof scaffoldTaskFixture = async (db, input) => {
  const result = await scaffoldTaskFixture(db, input);
  await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, result.projectId));
  return result;
};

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
      const s = await scaffoldTask(db, { coordinatorState: "idle" });
      const rt = await createTestRuntime(db, { accountId: s.accountId });
      const schema = await import("@/server/db/schema");
      await db
        .update(schema.agents)
        .set({ runtimeId: rt.runtimeId })
        .where(eq(schema.agents.id, s.coordinator.id));
      await db.execute(sql`alter table agents add column if not exists execution_repo jsonb`);
      await db.execute(sql`alter table agents add column if not exists execution_project_id text`);
      await db.execute(sql`
        update agents set execution_repo = ${JSON.stringify({
          kind: "git",
          projectId: s.projectId,
          repoUrl: "https://github.com/target/read-only",
          defaultBranch: "main",
          gitProvider: "github",
          readOnly: true,
        })}::jsonb, execution_project_id = ${s.projectId}
        where id = ${s.coordinator.id}
      `);

      await expect(
        pushCoordinatorWithSshKey(
          db,
          s.taskId,
          (await sealTestSecret(db, s.accountId, "SECRET-ADVISORY-SSH")).envelope,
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
        // Owner account + user for the runtime owner.
        const s = await scaffoldTask(db, { coordinatorState: "idle" });
        const rt = await createTestRuntime(db, {
          accountId: s.accountId,
        });
        // Pin coordinator to the runtime so the precondition check passes.
        await db
          .update((await import("@/server/db/schema")).agents)
          .set({ runtimeId: rt.runtimeId })
          .where(eq((await import("@/server/db/schema")).agents.id, s.coordinator.id));
        const SECRET =
          "-----BEGIN OPENSSH PRIVATE KEY-----\nMOCK-FAKE-KEY\n-----END OPENSSH PRIVATE KEY-----\n";

        if (target) await installTestCodeTarget(db, s.taskId);
        const sealedSecret = await sealTestSecret(db, s.accountId, SECRET);
        await pushCoordinatorWithSshKey(db, s.taskId, sealedSecret.envelope);

        // Runtime command was sent with the GitPushSsh variant.
        const sendMock = vi.mocked(sendRuntimeCommand);
        expect(sendMock).toHaveBeenCalledTimes(1);
        const firstCall = sendMock.mock.calls[0];
        expect(firstCall).toBeDefined();
        const [runtimeIdArg, commandArg] = firstCall ?? [];
        expect(runtimeIdArg).toBe(rt.runtimeId);
        expect(commandArg).toMatchObject({
          type: "GitPushSsh",
          agentId: String(s.coordinator.id),
          repoUrl: "https://github.com/o/r",
          sshPrivateKey: sealedSecret.envelope,
          branch: "b1",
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
      const s = await scaffoldTask(db, { coordinatorState: "idle" });
      const rt = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      const schema = await import("@/server/db/schema");
      await db
        .update(schema.agents)
        .set({ runtimeId: rt.runtimeId })
        .where(eq(schema.agents.id, s.coordinator.id));

      // Explicitly mark dirty=false (the auto-push path would short-circuit
      // here; the SSH path must still proceed).
      await db.update(tasks).set({ dirty: false }).where(eq(tasks.id, s.taskId));

      await pushCoordinatorWithSshKey(
        db,
        s.taskId,
        (await sealTestSecret(db, s.accountId, "key-bytes")).envelope,
      );

      expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalledTimes(1);
      const taskAfter = await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1);
      // dirty should remain (or become) false.
      expect(taskAfter[0]?.dirty).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  describe("connection readiness", () => {
    async function sshReadyTask(db: Awaited<ReturnType<typeof createTestDatabase>>["db"]) {
      const s = await scaffoldTask(db, { coordinatorState: "idle" });
      const rt = await createTestRuntime(db, { accountId: s.accountId });
      await db
        .update(agents)
        .set({ runtimeId: rt.runtimeId })
        .where(eq(agents.id, s.coordinator.id));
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
          (await sealTestSecret(db, s.accountId, "key-bytes")).envelope,
        );
        expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, c]) => c.type)).toEqual([
          "GitPushSsh",
        ]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("refuses the push on any other blocking problem", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await sshReadyTask(db);
        installFakeProjectProblem(s.projectId, {
          code: "unsigned_commits",
          message: "This repository only accepts signed commits.",
        });
        await expect(
          pushCoordinatorWithSshKey(
            db,
            s.taskId,
            (await sealTestSecret(db, s.accountId, "key-bytes")).envelope,
          ),
        ).rejects.toThrow("This repository only accepts signed commits.");
        expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
      } finally {
        uninstallFakeCoverage();
        await destroyTestDatabase(pglite);
      }
    });
  });

  it("throws a meaningful error when coordinator has no runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle" });
      // coordinator.runtimeId left null
      await expect(
        pushCoordinatorWithSshKey(
          db,
          s.taskId,
          (await sealTestSecret(db, s.accountId, "key")).envelope,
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
      const s = await scaffoldTask(db, { coordinatorState: "idle" });
      const rt = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      const schema = await import("@/server/db/schema");
      await db
        .update(schema.agents)
        .set({ runtimeId: rt.runtimeId })
        .where(eq(schema.agents.id, s.coordinator.id));

      const KEY = "SECRET-SSH-KEY-SENTINEL-XYZ";
      const sealedKey = await sealTestSecret(db, s.accountId, KEY);
      await pushCoordinatorWithSshKey(db, s.taskId, sealedKey.envelope);
      const stored = await db.select().from(secrets).where(eq(secrets.accountId, s.accountId));
      expect(stored.map((row) => row.name)).toEqual(["git_token"]);
      expect(JSON.stringify(stored)).not.toContain(sealedKey.envelope.ct);
      expect(JSON.stringify(stored)).not.toContain(KEY);

      const eventRows = await db
        .select()
        .from(schema.events)
        .where(eq(schema.events.taskId, s.taskId));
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
