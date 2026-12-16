import { projectRepoSelection } from "@/server/engine/repo";
/**
 * `recordBranchPushArtifact` — the one writer of a `branch-pushed` row.
 *
 * Publication calls it for a head it froze earlier, which is why it can pass
 * both `repositoryHeadAdvance: false` (the frozen head is not news about where
 * the branch points now) and a `stillOwned` re-read (the attempt may have been
 * replaced while the push was in flight).
 */
import { describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { artifacts, events, projects, todos, validations } from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { recordBranchPushArtifact } from "@/server/engine/push";

const publishFails = vi.hoisted(() => ({ value: false }));
vi.mock("@/server/ui/hub", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/ui/hub")>();
  return {
    ...actual,
    publishUiTaskEvent: vi.fn(async (...args: Parameters<typeof actual.publishUiTaskEvent>) => {
      if (publishFails.value) throw new Error("ui hub down");
      return actual.publishUiTaskEvent(...args);
    }),
  };
});

const historical = vi.hoisted(() => ({
  frozen: [] as object[],
  pinned: [] as ({ id: string } | null)[],
  selections: [] as boolean[],
}));
vi.mock("@/server/git/remote-credentials", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/git/remote-credentials")>();
  return {
    ...actual,
    currentHistoricalRepositorySource: vi.fn(
      (...args: Parameters<typeof actual.currentHistoricalRepositorySource>) => {
        historical.frozen.push(args[2]);
        return actual.currentHistoricalRepositorySource(...args);
      },
    ),
  };
});
vi.mock("@/server/git/repository-conflict", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/git/repository-conflict")>();
  return {
    ...actual,
    readTaskPinnedRepository: vi.fn(
      async (...args: Parameters<typeof actual.readTaskPinnedRepository>) => {
        const pinned = await actual.readTaskPinnedRepository(...args);
        historical.pinned.push(pinned && { id: pinned.id });
        return pinned;
      },
    ),
  };
});
vi.mock("@/server/git/remote-connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/git/remote-connection")>();
  return {
    ...actual,
    requireRemoteSelection: vi.fn(
      async (...args: Parameters<typeof actual.requireRemoteSelection>) => {
        try {
          const selection = await actual.requireRemoteSelection(...args);
          historical.selections.push(true);
          return selection;
        } catch (error) {
          historical.selections.push(false);
          throw error;
        }
      },
    ),
  };
});

const BRANCH = "unc/frozen";
const RUNNING_HEAD = "b".repeat(40);
const STALE_HEAD = "a".repeat(40);

async function projectRow(db: TestDb, projectId: string) {
  await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, projectId));
  const [row] = await db
    .select(projectRepoSelection())
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  if (!row) throw new Error("project missing");
  return row;
}

/** A repository-head validation running against `RUNNING_HEAD`. */
async function seedRunningRepositoryValidation(
  db: TestDb,
  s: Awaited<ReturnType<typeof scaffoldTask>>,
) {
  const worker = s.worker;
  if (!worker) throw new Error("worker fixture missing");
  const todoId = ulid();
  await db.insert(todos).values({
    id: todoId,
    taskId: s.taskId,
    seq: 1,
    kind: "assignment",
    content: "validate the repository head",
    targetType: "agent",
    targetAgentId: worker.id,
    createdByAgentId: s.coordinator.id,
  });
  const validationId = ulid();
  await db.insert(validations).values({
    id: validationId,
    projectId: s.projectId,
    number: 1,
    taskId: s.taskId,
    kind: "result",
    status: "running",
    commitSha: RUNNING_HEAD,
    validatorAgentId: worker.id,
    assignmentTodoId: todoId,
  });
  return validationId;
}

function cancellations(db: TestDb, taskId: string) {
  return db
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.taskId, taskId), eq(events.eventType, "ResultValidationCancelled")));
}

function pushedArtifacts(db: TestDb, taskId: string) {
  return db
    .select()
    .from(artifacts)
    .where(and(eq(artifacts.taskId, taskId), eq(artifacts.type, "branch-pushed")));
}

describe("recordBranchPushArtifact", () => {
  it("writes nothing when the attempt that owned the push is gone", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: true });
      const validationId = await seedRunningRepositoryValidation(db, s);

      await recordBranchPushArtifact(db, {
        taskId: s.taskId,
        project: await projectRow(db, s.projectId),
        repository: { provider: "github", repoUrl: "https://github.com/o/r", forgeRepoId: "7" },
        agentId: s.coordinator.id,
        branch: BRANCH,
        headSha: STALE_HEAD,
        repositoryHeadAdvance: false,
        stillOwned: () => Promise.resolve(false),
      });

      expect(await pushedArtifacts(db, s.taskId)).toHaveLength(0);
      const [validation] = await db
        .select({ status: validations.status })
        .from(validations)
        .where(eq(validations.id, validationId));
      expect(validation?.status).toBe("running");
      expect(await cancellations(db, s.taskId)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves a newer head's validation alone when it records an older frozen head", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: true });
      const validationId = await seedRunningRepositoryValidation(db, s);

      await recordBranchPushArtifact(db, {
        taskId: s.taskId,
        project: await projectRow(db, s.projectId),
        repository: { provider: "github", repoUrl: "https://github.com/o/r", forgeRepoId: "7" },
        agentId: s.coordinator.id,
        branch: BRANCH,
        headSha: STALE_HEAD,
        repositoryHeadAdvance: false,
        stillOwned: () => Promise.resolve(true),
      });

      expect(await pushedArtifacts(db, s.taskId)).toHaveLength(1);
      const [validation] = await db
        .select({ status: validations.status })
        .from(validations)
        .where(eq(validations.id, validationId));
      expect(validation?.status).toBe("running");
      expect(await cancellations(db, s.taskId)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("records the same branch and sha once", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const project = await projectRow(db, s.projectId);
      const input = {
        taskId: s.taskId,
        project,
        repository: {
          provider: "github" as const,
          repoUrl: "https://github.com/o/r",
          forgeRepoId: "7",
        },
        agentId: s.coordinator.id,
        branch: BRANCH,
        headSha: STALE_HEAD,
        repositoryHeadAdvance: false,
      };

      await recordBranchPushArtifact(db, input);
      await recordBranchPushArtifact(db, input);
      // Same sha in the casing a provider echoes back rather than the one we sent.
      await recordBranchPushArtifact(db, { ...input, headSha: STALE_HEAD.toUpperCase() });

      expect(await pushedArtifacts(db, s.taskId)).toHaveLength(1);
      expect(
        await db
          .select({ id: events.id })
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "ArtifactCreated"))),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps the transcript row when the post-commit publish blows up", async () => {
    const { db, pglite } = await createTestDatabase();
    publishFails.value = true;
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const project = await projectRow(db, s.projectId);
      const input = {
        taskId: s.taskId,
        project,
        repository: {
          provider: "github" as const,
          repoUrl: "https://github.com/o/r",
          forgeRepoId: "7",
        },
        agentId: s.coordinator.id,
        branch: BRANCH,
        headSha: STALE_HEAD,
      };

      await expect(recordBranchPushArtifact(db, input)).rejects.toThrow("ui hub down");

      // Both rows committed together, so the retry's dedupe below is honest:
      // it skips a push that already has its artifact AND its transcript row.
      expect(await pushedArtifacts(db, s.taskId)).toHaveLength(1);
      expect(
        await db
          .select({ id: events.id })
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "ArtifactCreated"))),
      ).toHaveLength(1);

      publishFails.value = false;
      await recordBranchPushArtifact(db, input);
      expect(await pushedArtifacts(db, s.taskId)).toHaveLength(1);
    } finally {
      publishFails.value = false;
      await destroyTestDatabase(pglite);
    }
  });
});

it.each(["pr", "branch-pushed"] as const)(
  "generic creation refuses %s without immutable repository identity",
  async (type) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const { insertArtifact } = await import("@/server/engine/artifacts");
      await expect(
        insertArtifact(db, { id: ulid(), taskId: s.taskId, type, refData: {}, title: "unbound" }),
      ).rejects.toThrow();
      expect(await db.select().from(artifacts).where(eq(artifacts.taskId, s.taskId))).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);

it.each(["explicit", "known", "missing", "mismatch"] as const)(
  "UI PR fixture creation requires a nonconflicting explicit source: %s",
  async (mode) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const forgeRepoId = mode === "known" ? "7" : mode === "mismatch" ? "8" : null;
      await db.update(projects).set({ forgeRepoId }).where(eq(projects.id, s.projectId));
      const { e2eRouter } = await import("@/server/trpc/routers/e2e");
      const now = new Date();
      const caller = e2eRouter.createCaller({
        db,
        session: {
          session: {
            id: "fixture-session",
            userId: s.userId,
            token: "fixture-session",
            expiresAt: new Date(now.getTime() + 86400000),
            createdAt: now,
            updatedAt: now,
            activeOrganizationId: s.accountId,
          },
          user: {
            id: s.userId,
            name: "Fixture owner",
            email: "fixture@example.test",
            emailVerified: true,
            image: null,
            createdAt: now,
            updatedAt: now,
          },
        },
      });
      vi.stubEnv("E2E_DB", "pglite");
      const creation = caller.injectPrArtifact({
        projectId: s.projectId,
        taskId: s.taskId,
        prNumber: 42,
        prUrl: "https://github.com/o/r/pull/42",
        providerId: "123",
        ...(mode === "missing" ? {} : { forgeRepoId: "7" }),
      });
      if (mode === "missing" || mode === "mismatch") {
        await expect(creation).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
        expect(await db.select().from(artifacts)).toEqual([]);
      } else {
        await creation;
        expect((await db.select().from(artifacts))[0]?.refData.repository).toEqual({
          provider: "github",
          host: "github.com",
          forgeRepoId: "7",
        });
      }
      expect(
        (await db.select().from(projects).where(eq(projects.id, s.projectId)))[0]?.forgeRepoId,
      ).toBe(forgeRepoId);
    } finally {
      vi.unstubAllEnvs();
      await destroyTestDatabase(pglite);
    }
  },
);

describe("historical branch e2e fixture evidence", () => {
  it("reaches the real resolver's repository check with A's coordinates, and each transition denies at its stage", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const [{ e2eRouter }, { taskRouter }] = await Promise.all([
        import("@/server/trpc/routers/e2e"),
        import("@/server/trpc/routers/task"),
      ]);
      const now = new Date();
      const ctx = {
        db,
        session: {
          session: {
            id: "fixture-session",
            userId: s.userId,
            token: "fixture-session",
            expiresAt: new Date(now.getTime() + 86400000),
            createdAt: now,
            updatedAt: now,
            activeOrganizationId: s.accountId,
          },
          user: {
            id: s.userId,
            name: "Fixture owner",
            email: "fixture@example.test",
            emailVerified: true,
            image: null,
            createdAt: now,
            updatedAt: now,
          },
        },
      };
      vi.stubEnv("E2E_DB", "pglite");
      const fixture = e2eRouter.createCaller(ctx).historicalBranchFixture;
      const resolve = taskRouter.createCaller(ctx).resolveHistoricalBranchLink;
      const A = { repoUrl: "https://github.com/acme/api", forgeRepoId: "101" };
      const { remoteId: pinnedId } = await fixture({
        kind: "pin",
        projectId: s.projectId,
        taskId: s.taskId,
        repoUrl: A.repoUrl,
        gitProvider: "github",
        forgeRepoId: A.forgeRepoId,
      });
      if (pinnedId === undefined) throw new Error("pin fixture returned no remote");
      const remoteId = pinnedId;
      const push = async (event: "none" | "v35" | "ssh" | "legacy", sha: string) => {
        const { artifactId, eventId } = await fixture({
          kind: "push",
          projectId: s.projectId,
          taskId: s.taskId,
          branch: "fix/retry+metrics",
          sha: sha.repeat(40),
          origin: event === "ssh" ? "ssh" : "manual",
          event,
        });
        if (artifactId === undefined) throw new Error("push fixture wrote no artifact");
        return { artifactId, eventId: eventId ?? null };
      };
      const sidebar = await push("none", "a");
      const v35 = await push("v35", "b");
      const ssh = await push("ssh", "c");
      const legacy = await push("legacy", "d");
      const [v35Event] = await db
        .select()
        .from(events)
        .where(eq(events.id, v35.eventId ?? ""));
      const [sshEvent] = await db
        .select()
        .from(events)
        .where(eq(events.id, ssh.eventId ?? ""));
      expect(v35Event?.payload).toMatchObject({
        url: "https://github.com/acme/api/tree/fix/retry%2Bmetrics",
        artifactId: v35.artifactId,
      });
      expect(sshEvent?.payload).not.toHaveProperty("url");
      expect(sshEvent?.payload).toMatchObject({ artifactId: ssh.artifactId });

      const frozenA = { gitProvider: "github", repoId: A.forgeRepoId, repoUrl: A.repoUrl };
      for (const item of [
        { taskId: s.taskId, artifactId: sidebar.artifactId },
        { taskId: s.taskId, eventId: v35.eventId ?? "" },
        { taskId: s.taskId, eventId: ssh.eventId ?? "" },
      ]) {
        historical.frozen.length = 0;
        historical.pinned.length = 0;
        historical.selections.length = 0;
        // No forge proof exists in this lane: the check stops at coverage.
        await expect(resolve(item)).resolves.toBeNull();
        expect(historical.frozen).toEqual([frozenA]);
        expect(historical.pinned).toEqual([{ id: remoteId }]);
        expect(historical.selections).toEqual([false]);
      }
      historical.frozen.length = 0;
      await expect(
        resolve({ taskId: s.taskId, eventId: legacy.eventId ?? "" }),
      ).resolves.toBeNull();
      expect(historical.frozen).toEqual([]);

      // A sibling default leaves A pinned: denied at coverage, never by the sibling.
      await fixture({
        kind: "sibling-default",
        projectId: s.projectId,
        repoUrl: "https://github.com/acme/api-next",
        forgeRepoId: "202",
      });
      historical.pinned.length = 0;
      historical.selections.length = 0;
      await expect(
        resolve({ taskId: s.taskId, artifactId: sidebar.artifactId }),
      ).resolves.toBeNull();
      expect(historical.pinned).toEqual([{ id: remoteId }]);
      expect(historical.selections).toEqual([false]);

      // B replaces A at the same path: the pin check refuses before any probe.
      await fixture({ kind: "replace", projectId: s.projectId, remoteId, forgeRepoId: "303" });
      historical.pinned.length = 0;
      historical.selections.length = 0;
      await expect(
        resolve({ taskId: s.taskId, artifactId: sidebar.artifactId }),
      ).resolves.toBeNull();
      expect(historical.pinned).toEqual([null]);
      expect(historical.selections).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      await destroyTestDatabase(pglite);
    }
  });
});
