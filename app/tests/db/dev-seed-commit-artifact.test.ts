import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, asc, eq, inArray } from "drizzle-orm";
import { parseCommitRefData } from "@/lib/commit-artifact";
import {
  agentRules,
  agents,
  artifacts,
  documentKinds,
  events,
  projectCommandGuardrails,
  projects,
  tasks,
  users,
} from "@/server/db/schema";
import { audienceMaskFromNames } from "@/lib/guardrails";
import { DEV_RUNTIME_ID, seedDevData } from "@/server/db/dev-seed";
import { verifyAgentLifecycleProjection } from "@/server/lifecycle/projector";
import { handleRuntimeSocketClosed } from "@/server/runtime/signals";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { readTaskStatus } from "../helpers/task-lifecycle";

describe("dev-seed commit artifact", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"] | undefined;

  beforeAll(async () => {
    const created = await createTestDatabase();
    db = created.db;
    pglite = created.pglite;
    const previousDevSeed = process.env.DEV_SEED;
    process.env.DEV_SEED = "1";
    try {
      await seedDevData(db);
    } finally {
      if (previousDevSeed === undefined) delete process.env.DEV_SEED;
      else process.env.DEV_SEED = previousDevSeed;
    }
  });

  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });

  it("seeds both reserved document kinds for every project", async () => {
    const rows = await db
      .select({ projectId: documentKinds.projectId, name: documentKinds.name })
      .from(documentKinds)
      .orderBy(asc(documentKinds.projectId), asc(documentKinds.name));
    const projectRows = await db.select({ id: projects.id }).from(projects);

    for (const project of projectRows) {
      expect(rows.filter((row) => row.projectId === project.id).map((row) => row.name)).toEqual([
        "canvas",
        "general",
      ]);
    }
  });

  it("links a commit chip to a real artifact with added, deleted, and renamed diffs", async () => {
    const commits = await db.select().from(artifacts).where(eq(artifacts.type, "commit"));
    expect(commits.length).toBeGreaterThan(0);

    const commit = commits[0];
    expect(commit).toBeDefined();
    if (!commit) return;

    const refData = parseCommitRefData(commit.refData);
    expect(refData).not.toBeNull();
    if (!refData) return;

    expect(refData.changedFiles?.map((file) => file.kind)).toEqual(["added", "deleted", "renamed"]);

    const linkedEvents = await db
      .select()
      .from(events)
      .where(and(eq(events.taskId, commit.taskId), eq(events.eventType, "ArtifactCreated")));
    const commitEvent = linkedEvents.find((event) => {
      const payload = event.payload as { artifactType?: string; artifactId?: string };
      return payload.artifactType === "commit" && payload.artifactId === commit.id;
    });
    expect(commitEvent?.payload).toMatchObject({
      type: "ArtifactCreated",
      artifactType: "commit",
      artifactId: commit.id,
    });
  });

  it("seeds five task owners for the sidebar avatar rail", async () => {
    const seededUsers = await db.select({ id: users.id, email: users.email }).from(users);
    expect(seededUsers.map((user) => user.email).sort()).toEqual([
      "alice@unc.dev",
      "bob@unc.dev",
      "charlie@unc.dev",
      "dana@unc.dev",
      "dev@unc.dev",
    ]);

    const seededTasks = await db.select({ createdBy: tasks.createdBy }).from(tasks);
    const taskOwners = new Set(seededTasks.map((task) => task.createdBy));
    for (const user of seededUsers) expect(taskOwners.has(user.id)).toBe(true);
  });

  it("seeds representative prompt rules and command denials for both projects", async () => {
    const projectRows = await db.select({ id: projects.id, slug: projects.slug }).from(projects);
    const bySlug = new Map(projectRows.map((project) => [project.slug, project.id]));
    const webAppId = bySlug.get("web-app");
    const apiServiceId = bySlug.get("api-service");
    expect(webAppId).toBeDefined();
    expect(apiServiceId).toBeDefined();
    if (!webAppId || !apiServiceId) return;

    const webRules = await db
      .select()
      .from(agentRules)
      .where(eq(agentRules.projectId, webAppId))
      .orderBy(asc(agentRules.position));
    expect(webRules).toMatchObject([
      { name: "Accessible UI by default", modelMatch: "", enabled: true, position: 0 },
      { name: "Sonnet review detail", modelMatch: "sonnet", enabled: true, position: 1 },
      { name: "Experimental concise updates", modelMatch: "", enabled: false, position: 2 },
    ]);
    expect(webRules[1]?.audienceMask).toBe(audienceMaskFromNames(["worker", "validator"]));

    const apiRules = await db
      .select()
      .from(agentRules)
      .where(eq(agentRules.projectId, apiServiceId))
      .orderBy(asc(agentRules.position));
    expect(apiRules.map((rule) => rule.name)).toEqual([
      "Preserve API compatibility",
      "GPT-5 verification notes",
    ]);
    expect(apiRules[1]).toMatchObject({ modelMatch: "gpt-5", enabled: true });

    const webDenials = await db
      .select()
      .from(projectCommandGuardrails)
      .where(eq(projectCommandGuardrails.projectId, webAppId))
      .orderBy(asc(projectCommandGuardrails.position));
    expect(webDenials).toMatchObject([
      { name: "No force push", commandPrefix: ["git", "push", "--force"], enabled: true },
      { name: "No unfiltered app test command", commandPrefix: ["pnpm", "test"], enabled: true },
      { name: "Experimental cleanup block", commandPrefix: ["rm", "-rf"], enabled: false },
    ]);

    const apiDenials = await db
      .select()
      .from(projectCommandGuardrails)
      .where(eq(projectCommandGuardrails.projectId, apiServiceId))
      .orderBy(asc(projectCommandGuardrails.position));
    expect(apiDenials).toMatchObject([
      { name: "No force push", commandPrefix: ["git", "push", "--force"], modelMatch: "" },
      { name: "No database reset", commandPrefix: ["pnpm", "db", "reset"], modelMatch: "gpt-5" },
    ]);
  });

  it("seeds long mixed and successful CI check transcript cases", async () => {
    const checkEvents = await db
      .select({ payload: events.payload })
      .from(events)
      .where(eq(events.eventType, "WebhookCheckCompleted"));
    const payloads = checkEvents.map(
      (event) =>
        event.payload as {
          failed?: string[];
          succeeded?: string[];
        },
    );

    expect(payloads).toContainEqual(
      expect.objectContaining({
        failed: [
          "test / browser compatibility / chromium integration suite",
          "quality / TypeScript and ESLint validation",
        ],
        succeeded: [
          "build / production bundle",
          "test / runtime unit suite",
          "security / dependency audit",
        ],
      }),
    );
    const successful = payloads.find((payload) => payload.failed?.length === 0);
    expect(successful?.succeeded).toEqual(
      expect.arrayContaining([
        "test / browser compatibility / chromium integration suite",
        "security / dependency audit",
      ]),
    );
  });

  it("seeds the linked nudge-loop goal failure and cancellation cascade", async () => {
    const scenarioTasks = await db
      .select()
      .from(tasks)
      .where(
        inArray(tasks.slug, [
          "goal-failed-by-child-nudge-loop",
          "nudge-loop-failed-goal-child",
          "goal-cascade-cancelled-sibling",
        ]),
      );
    const bySlug = new Map(scenarioTasks.map((task) => [task.slug, task]));
    const goal = bySlug.get("goal-failed-by-child-nudge-loop");
    const child = bySlug.get("nudge-loop-failed-goal-child");
    const sibling = bySlug.get("goal-cascade-cancelled-sibling");
    expect(goal).toMatchObject({ kind: "goal" });
    expect(child).toMatchObject({
      goalTaskId: goal?.id,
      relatedTaskId: goal?.id,
    });
    expect(sibling).toMatchObject({
      goalTaskId: goal?.id,
      relatedTaskId: goal?.id,
    });
    if (!goal || !child || !sibling) throw new Error("failure scenario tasks missing");
    await expect(readTaskStatus(db, goal.id)).resolves.toBe("failed");
    await expect(readTaskStatus(db, child.id)).resolves.toBe("failed");
    await expect(readTaskStatus(db, sibling.id)).resolves.toBe("cancelled");

    const scenarioEvents = await db
      .select()
      .from(events)
      .where(inArray(events.taskId, [goal.id, child.id, sibling.id]));
    const nudgeLoopError = scenarioEvents.find(
      (event) =>
        event.taskId === child.id &&
        event.eventType === "AgentStateChanged" &&
        event.payload.type === "AgentStateChanged" &&
        event.payload.state.newState === "errored",
    );
    expect(nudgeLoopError).toMatchObject({
      source: "system",
      payload: {
        state: { newState: "errored", errorType: "nudge_loop" },
      },
    });

    const statusPayload = (taskId: string) =>
      scenarioEvents.find(
        (event) => event.taskId === taskId && event.payload.type === "UserUpdateTaskStatus",
      )?.payload;
    expect(statusPayload(child.id)).toMatchObject({
      from: "running",
      to: "failed",
    });
    expect(statusPayload(goal.id)).toMatchObject({
      from: "running",
      to: "failed",
      reason: "goal_child_failed",
      originTaskId: child.id,
    });
    expect(statusPayload(sibling.id)).toMatchObject({
      from: "running",
      to: "cancelled",
      reason: "goal_failed",
      originTaskId: goal.id,
    });
  });

  async function seededAgentsBySlug() {
    const rows = await db
      .select({ agent: agents, slug: tasks.slug })
      .from(agents)
      .innerJoin(tasks, eq(tasks.id, agents.taskId));
    return new Map(rows.map((row) => [row.slug, row.agent]));
  }

  async function verifyAllAgentProjections(): Promise<void> {
    const rows = await db.select({ id: agents.id, taskId: agents.taskId }).from(agents);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      await db.transaction((tx) => verifyAgentLifecycleProjection(tx, row.taskId, row.id));
    }
  }

  it("seeds every coordinator through a replayable agent lifecycle chain", async () => {
    await verifyAllAgentProjections();
    const bySlug = await seededAgentsBySlug();
    const codex = bySlug.get("refactor-sidebar-grouping");
    expect(codex).toMatchObject({
      runtimeId: DEV_RUNTIME_ID,
      state: "working",
      pid: 4242,
      executionGeneration: 1,
    });
    expect(codex?.turnIncarnationId).toBeTruthy();
    const runtimeLess = {
      "add-terms-to-edit-memory-drawer": "idle",
      "fix-flaky-e2e-test": "errored",
      "add-report-export": "idle",
      "wire-up-metrics": "working",
      "goal-cascade-cancelled-sibling": "unknown",
    } as const;
    for (const [slug, state] of Object.entries(runtimeLess)) {
      expect(bySlug.get(slug), slug).toMatchObject({
        runtimeId: null,
        pid: null,
        state,
        executionGeneration: 0,
        turnIncarnationId: null,
      });
    }
  });

  // Mutates the seeded dataset: keep last.
  it("disconnects the seeded Dev Runtime the way shutdown does without lifecycle corruption", async () => {
    const before = await seededAgentsBySlug();
    await handleRuntimeSocketClosed(DEV_RUNTIME_ID);

    const after = await seededAgentsBySlug();
    const codex = after.get("refactor-sidebar-grouping");
    expect(codex).toMatchObject({ runtimeId: DEV_RUNTIME_ID, state: "unknown", pid: null });
    const [head] = await db
      .select({ payload: events.payload })
      .from(events)
      .where(eq(events.id, codex?.lastLifecycleEventId ?? ""));
    expect(head?.payload).toMatchObject({ type: "AgentLifecycleDisconnected" });
    for (const [slug, agent] of before) {
      if (slug === "refactor-sidebar-grouping") continue;
      expect(after.get(slug), slug).toEqual(agent);
    }
    await verifyAllAgentProjections();
  });
});
