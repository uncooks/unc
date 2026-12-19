import { artifacts, events, projects } from "@/server/db/schema";
import { projectRepoSelection } from "@/server/engine/repo";
import { handleCheckCompleted, handleMergeConflictEvent } from "../helpers/forge-state";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { beforeEach, describe, expect, it } from "vitest";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";

beforeEach(() => {
  process.env.VITEST = "true";
});

describe("SystemInput event emission from webhooks", () => {
  describe("handleCheckCompleted", () => {
    it("records CI failure without an out-of-loop SystemInput", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: false });
        await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, s.projectId));

        // Create an artifact for a PR associated with this task
        const prNumber = 42;
        await db.insert(artifacts).values({
          seq: 1,
          id: ulid(),
          taskId: s.taskId,
          agentId: s.coordinator.id,
          type: "pr",
          title: "Test PR",
          refData: { repository: { provider: "github", host: "github.com", forgeRepoId: "7" } },
          prNumber,
          prUrl: "https://github.com/o/r/pull/42",
          createdAt: new Date(),
        });

        // Get the project info
        const projectRow = (
          await db
            .select(projectRepoSelection())
            .from(projects)
            .where(eq(projects.id, s.projectId))
            .limit(1)
        )[0];
        if (!projectRow) throw new Error("project not found");
        const project = projectRow;

        // Call handleCheckCompleted with a CI failure
        await handleCheckCompleted(project, {
          prNumber,
          succeeded: [],
          failed: ["Tests"],
          errorByCheck: { Tests: "Build failed" },
          failedJobs: [{ name: "Tests", id: "123" }],
          outputSummary: "Some tests failed",
        });

        const systemInputEvents = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemInput")));
        expect(systemInputEvents).toHaveLength(0);
        // A GitHub check run settles its gate only; the head's chat settle
        // event comes from the settled commit-check inventory.
        expect(
          await db
            .select()
            .from(events)
            .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "WebhookCheckCompleted"))),
        ).toHaveLength(0);
        expect(
          (await db.select().from(artifacts).where(eq(artifacts.taskId, s.taskId)))[0]?.refData,
        ).toMatchObject({ ci_tests: "failure", ci_tests_err: "Build failed" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("does not nudge the coordinator on pure-success deliveries", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: false });
        await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, s.projectId));

        const prNumber = 43;
        await db.insert(artifacts).values({
          seq: 2,
          id: ulid(),
          taskId: s.taskId,
          agentId: s.coordinator.id,
          type: "pr",
          title: "Test PR",
          refData: { repository: { provider: "github", host: "github.com", forgeRepoId: "7" } },
          prNumber,
          prUrl: "https://github.com/o/r/pull/43",
          createdAt: new Date(),
        });

        const project = (
          await db
            .select(projectRepoSelection())
            .from(projects)
            .where(eq(projects.id, s.projectId))
            .limit(1)
        )[0];
        if (!project) throw new Error("project not found");

        await handleCheckCompleted(project, {
          prNumber,
          succeeded: ["Tests"],
          failed: [],
        });

        // No SystemInput nudge for a pure-success transition.
        const systemInputEvents = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemInput")));
        expect(systemInputEvents).toHaveLength(0);

        // The gate settles; the chat settle event waits for the settled inventory.
        const checkEvents = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "WebhookCheckCompleted")));
        expect(checkEvents).toHaveLength(0);
        expect(
          (await db.select().from(artifacts).where(eq(artifacts.taskId, s.taskId)))[0]?.refData,
        ).toMatchObject({ ci_tests: "success" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("handleMergeConflictEvent", () => {
    it("emits SystemInput event with merge_conflict_notice kind on merge conflict", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: false });
        await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, s.projectId));

        // Create an artifact for a PR associated with this task
        const prNumber = 42;
        await db.insert(artifacts).values({
          seq: 3,
          id: ulid(),
          taskId: s.taskId,
          agentId: s.coordinator.id,
          type: "pr",
          title: "Test PR",
          refData: { repository: { provider: "github", host: "github.com", forgeRepoId: "7" } },
          prNumber,
          prUrl: "https://github.com/o/r/pull/42",
          createdAt: new Date(),
        });

        // Get the project info
        const projectRow = (
          await db
            .select(projectRepoSelection())
            .from(projects)
            .where(eq(projects.id, s.projectId))
            .limit(1)
        )[0];
        if (!projectRow) throw new Error("project not found");
        const project = projectRow;

        // Call handleMergeConflictEvent
        await handleMergeConflictEvent(project, {
          evidence: "git",
          prNumber,
          targetBranch: "main",
        });

        // Verify SystemInput event was created
        const systemInputEvents = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemInput")));

        expect(systemInputEvents.length).toBeGreaterThan(0);
        const ev = systemInputEvents[0];
        if (!ev) throw new Error("expected SystemInput event");
        expect(ev.source).toBe("system");
        const payload = ev.payload;
        if (payload.type !== "SystemInput")
          throw new Error(`expected SystemInput payload, got ${payload.type}`);
        expect(payload.kind).toBe("merge_conflict_notice");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});
