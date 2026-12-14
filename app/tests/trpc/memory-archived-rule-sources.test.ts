import { seedMemoryStageFixtures } from "@/server/db/dev-seed/memory-stages";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  memories,
  memoryConnections,
  memoryChunks,
  memoryKinds,
  memoryStages,
  memoryChangelog,
  memoryStageContributions,
  pendingAgentInputs,
  taskEffects,
  projects,
  tasks,
  MEMORY_VISIBILITY_ALL,
} from "@/server/db/schema";
import {
  ARCHIVED_RULE_SOURCE_DELETE_ERROR,
  ARCHIVED_RULE_SOURCE_MODIFY_ERROR,
} from "@/lib/agent-rules";
import { memoryRouter } from "@/server/trpc/routers/memory";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";

function callerFor(db: TestDb, scaffold: ScaffoldResult) {
  return memoryRouter.createCaller({
    db,
    session: {
      session: {
        id: "archived-memory-session",
        userId: scaffold.userId,
        expiresAt: new Date(Date.now() + 86_400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: scaffold.accountId,
      },
      user: {
        id: scaffold.userId,
        name: "test",
        email: "archived-memory@example.test",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  });
}

async function seedArchivedFixture(db: TestDb) {
  const scaffold = await scaffoldTask(db);
  await db
    .update(projects)
    .set({ memorySettings: { search_mode: "lexical" } })
    .where(eq(projects.id, scaffold.projectId));

  const kindId = ulid();
  await db.insert(memoryKinds).values({
    id: kindId,
    projectId: scaffold.projectId,
    name: "entity",
    description: "Entity memories",
  });

  const liveId = ulid();
  const archivedId = ulid();
  const referencerId = ulid();
  const now = new Date();
  await db.insert(memories).values([
    {
      id: liveId,
      projectId: scaffold.projectId,
      seq: 1,
      description: "visible deploy note",
      kindId,
      content: "Visible searchable deploy guidance.",
      readOnly: false,
      visibility: MEMORY_VISIBILITY_ALL,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: archivedId,
      projectId: scaffold.projectId,
      seq: 2,
      description: "archived sentinel rule source",
      kindId,
      content: "ARCHIVED_SENTINEL_BODY",
      // Deliberately malformed legacy state. The archive marker, not readOnly,
      // is the durable source of truth for every exclusion predicate.
      readOnly: false,
      visibility: MEMORY_VISIBILITY_ALL,
      migratedToRuleAt: now,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: referencerId,
      projectId: scaffold.projectId,
      seq: 3,
      description: "visible archived reference",
      kindId,
      content: "Keeps the durable identity via [old rule](memory://2).",
      readOnly: false,
      visibility: MEMORY_VISIBILITY_ALL,
      createdAt: now,
      updatedAt: now,
    },
  ]);
  await db.insert(memoryConnections).values({
    id: ulid(),
    fromMemory: referencerId,
    toMemory: archivedId,
    label: "old rule",
    position: 39,
  });
  const staleVector = Array.from({ length: 384 }, (_, index) => (index === 0 ? 1 : 0));
  await db.insert(memoryChunks).values({
    id: ulid(),
    memoryId: archivedId,
    chunkIndex: 0,
    kind: "entity",
    text: "stale archived concept",
    charStart: 0,
    charEnd: 20,
    vector: staleVector,
  });

  return {
    scaffold,
    caller: callerFor(db, scaffold),
    kindId,
    liveId,
    archivedId,
    referencerId,
  };
}

describe("archived migrated memory lifecycle — tRPC", () => {
  it("retains human update and deletion authority for ordinary readOnly memories", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { scaffold, caller, liveId } = await seedArchivedFixture(db);
      await db.update(memories).set({ readOnly: true }).where(eq(memories.id, liveId));
      await caller.update({
        projectId: scaffold.projectId,
        id: liveId,
        content: "Human-managed protected knowledge",
      });
      expect((await db.select().from(memories).where(eq(memories.id, liveId)))[0]).toMatchObject({
        readOnly: true,
        content: "Human-managed protected knowledge",
      });
      await caller.delete({ projectId: scaffold.projectId, id: liveId });
      expect(await db.select().from(memories).where(eq(memories.id, liveId))).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("hides archives from list totals, search, and graph while exact reads still resolve", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { scaffold, caller, archivedId, kindId } = await seedArchivedFixture(db);

      const listed = await caller.list({ projectId: scaffold.projectId, limit: 1 });
      expect(listed.items.map((item) => item.seq)).toEqual([1]);
      expect(listed.total).toBe(2);
      const kindListed = await caller.list({ projectId: scaffold.projectId, kindId });
      expect(kindListed.items.map((item) => item.seq)).toEqual([1, 3]);
      expect(kindListed.total).toBe(2);

      const queried = await caller.list({
        projectId: scaffold.projectId,
        query: "sentinel",
      });
      expect(queried.items).toEqual([]);
      expect(queried.total).toBe(0);

      const searched = await caller.searchAsAgent({
        projectId: scaffold.projectId,
        agentId: scaffold.coordinator.id,
        query: "sentinel",
        embeddingSearch: false,
      });
      expect(searched.memories).toEqual([]);

      const graph = await caller.graph({ projectId: scaffold.projectId });
      expect(graph.nodes.map((node) => node.seq)).toEqual([1, 3]);
      expect(graph.edges).toEqual([]);

      const concepts = await caller.concepts({ projectId: scaffold.projectId });
      expect(concepts.nodes).toEqual([]);
      expect(concepts.total).toBe(0);
      expect(concepts.descriptionBySeq).toEqual({});
      await expect(caller.embeddingStats({ projectId: scaffold.projectId })).resolves.toBeNull();
      // Coverage counts the two live memories and ignores the archived one, so an
      // archived row can never make the index look short of what agents can find.
      await expect(caller.embeddingStatus({ projectId: scaffold.projectId })).resolves.toEqual({
        lastEmbeddedAt: null,
        chunkCount: 0,
        indexedMemoryCount: 0,
        indexableMemoryCount: 2,
        unindexedMemoryCount: 2,
      });

      await expect(
        caller.get({ projectId: scaffold.projectId, id: archivedId }),
      ).resolves.toMatchObject({
        id: archivedId,
        seq: 2,
        content: "ARCHIVED_SENTINEL_BODY",
      });
      await expect(
        caller.getBySeq({ projectId: scaffold.projectId, seq: 2 }),
      ).resolves.toMatchObject({
        id: archivedId,
        description: "archived sentinel rule source",
      });
      await expect(
        caller.descriptionsBySeqs({ projectId: scaffold.projectId, seqs: [2] }),
      ).resolves.toEqual([{ seq: 2, description: "archived sentinel rule source" }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps archived targets reference-resolvable but rejects every archive mutation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { scaffold, caller, archivedId, referencerId } = await seedArchivedFixture(db);

      await caller.update({
        projectId: scaffold.projectId,
        id: referencerId,
        content: "The archived identity remains usable at memory://2.",
      });
      const connections = await db
        .select()
        .from(memoryConnections)
        .where(eq(memoryConnections.fromMemory, referencerId));
      expect(connections).toHaveLength(1);
      expect(connections[0]?.toMemory).toBe(archivedId);

      await expect(
        caller.update({
          projectId: scaffold.projectId,
          id: archivedId,
          content: "attempted rewrite",
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST", message: ARCHIVED_RULE_SOURCE_MODIFY_ERROR });
      await expect(
        caller.delete({ projectId: scaffold.projectId, id: archivedId }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST", message: ARCHIVED_RULE_SOURCE_DELETE_ERROR });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects new global read-only memories because Rules is the canonical authoring surface", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { scaffold, caller, kindId, liveId } = await seedArchivedFixture(db);

      await expect(
        caller.create({
          projectId: scaffold.projectId,
          description: "new legacy prompt",
          kindId,
          content: "This belongs in Rules.",
          readOnly: true,
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });

      await expect(
        caller.update({
          projectId: scaffold.projectId,
          id: liveId,
          readOnly: true,
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("task memory-change history authorization", () => {
  it("seeds exact kind-owned history in sequence order without touching unrelated memories", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const kindId = ulid(),
        otherKindId = ulid();
      await db.insert(memoryKinds).values([
        {
          id: otherKindId,
          projectId: s.projectId,
          name: "unrelated",
          description: "Other memories",
        },
        { id: kindId, projectId: s.projectId, name: "fixture", description: "Owned fixture" },
      ]);
      const unrelated = ulid();
      // One owned memory per seeded state, in the order the fixture assigns them.
      const owned = [
        "Deployment cache",
        "Runtime credentials",
        "Release notes",
        "Build targets",
      ].map((description, index) => ({
        id: ulid(),
        seq: index + 2,
        description,
        content: `${description} are maintained in the shared runtime configuration.`,
      }));
      // Insert the owned memories in reverse sequence order to prove deterministic ownership.
      await db.insert(memories).values([
        {
          id: unrelated,
          projectId: s.projectId,
          seq: 1,
          kindId: otherKindId,
          description: "Link scope fixture",
          content: "Unrelated link content.",
        },
        ...owned.toReversed().map((memory) => ({ ...memory, projectId: s.projectId, kindId })),
      ]);
      const unrelatedStage = ulid();
      await db.insert(memoryStages).values({
        id: unrelatedStage,
        projectId: s.projectId,
        ownerTaskId: s.taskId,
        cycle: 1,
        memoryId: unrelated,
        seq: 1,
        op: "update",
        status: "pending",
        baseKind: "shared",
        baseVersion: 1,
        description: "Unrelated proposal",
        content: "Untouched proposal.",
        kindId: otherKindId,
      });
      await db.insert(memoryChangelog).values({
        id: ulid(),
        memoryId: unrelated,
        projectId: s.projectId,
        seq: 1,
        taskId: s.taskId,
        stageId: unrelatedStage,
        status: "pending",
        action: "memory-updated",
        rationale: "Unrelated history",
        diff: {
          type: "memory",
          content: { old: "Unrelated link content.", new: "Untouched proposal." },
        },
      });
      const unrelatedRows = () =>
        Promise.all([
          db.select().from(memories).where(eq(memories.id, unrelated)),
          db.select().from(memoryStages).where(eq(memoryStages.memoryId, unrelated)),
          db.select().from(memoryChangelog).where(eq(memoryChangelog.memoryId, unrelated)),
        ]);
      const before = await unrelatedRows();
      await seedMemoryStageFixtures(db, s.projectId, s.taskId, { kindId });
      const staged = (await db.select().from(memoryStages)).filter(
        (row) => row.id !== unrelatedStage,
      );
      expect(staged).toHaveLength(4);
      expect(staged.every((row) => row.projectId === s.projectId && row.kindId === kindId)).toBe(
        true,
      );
      const proposed = (index: number) => {
        const memory = owned[index];
        const next = owned[(index + 1) % owned.length];
        if (!memory || !next) throw new Error("owned memory missing");
        return `${memory.content}\n\nKeep deployment credentials in the runtime secret store. See [related memory](memory://${String(next.seq)}).`;
      };
      for (const [index, status] of (
        ["pending", "conflict", "applied", "discarded"] as const
      ).entries()) {
        const memory = owned[index];
        expect(staged.find((row) => row.status === status)).toMatchObject({
          memoryId: memory?.id,
          seq: memory?.seq,
          baseContent: memory?.content,
          content: proposed(index),
        });
      }
      const [, credentials, released] = owned;
      expect(staged.find((row) => row.status === "applied")).toMatchObject({
        appliedBaseContent: "Deployment credentials belong in source configuration.",
        appliedContent: released?.content,
      });
      expect(staged.find((row) => row.status === "conflict")).toMatchObject({
        conflict: {
          base: { content: credentials?.content },
          current: { content: `${credentials?.content ?? ""}\nCurrent destination notes.` },
          proposed: { content: proposed(1) },
          markerContent: `<<<<<<< current\n${credentials?.content ?? ""}\nCurrent destination notes.\n=======\n${proposed(1)}\n>>>>>>> proposed`,
        },
      });
      const changelog = (await db.select().from(memoryChangelog)).filter(
        (row) => row.memoryId !== unrelated,
      );
      expect(changelog.map((row) => row.memoryId).sort()).toEqual(
        owned.map((memory) => memory.id).sort(),
      );
      expect(await unrelatedRows()).toEqual(before);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns every status with contributions, preserves deleted history and rejects mismatched projects/tasks", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const other = await scaffoldTask(db, { accountId: s.accountId, userId: s.userId });
      const foreign = await scaffoldTask(db);
      const caller = callerFor(db, s);
      const kindId = ulid();
      await db
        .insert(memoryKinds)
        .values({ id: kindId, projectId: s.projectId, name: "entity", description: "Entities" });
      const memoryId = ulid();
      await db.insert(memories).values({
        id: memoryId,
        projectId: s.projectId,
        seq: 1,
        kindId,
        description: "Build cache",
        content: "Shared cache knowledge.",
      });
      const ids = [ulid(), ulid(), ulid(), ulid()];
      for (const [index, status] of (
        ["pending", "conflict", "applied", "discarded"] as const
      ).entries()) {
        const id = ids[index] ?? "";
        await db.insert(memoryStages).values({
          id,
          projectId: s.projectId,
          ownerTaskId: s.taskId,
          cycle: 1,
          memoryId,
          seq: index + 1,
          op: "update",
          status,
          baseKind: "shared",
          baseVersion: 1,
          baseDescription: "Build cache",
          baseContent: "Shared cache knowledge.",
          baseKindId: kindId,
          baseVisibility: 15,
          description: "Build cache",
          content: "Proposed cache knowledge.",
          kindId,
          appliedBaseContent: status === "applied" ? "Shared cache knowledge." : null,
          appliedContent: status === "applied" ? "Applied cache knowledge." : null,
        });
        await db.insert(memoryChangelog).values({
          id: ulid(),
          memoryId,
          projectId: s.projectId,
          seq: index + 1,
          taskId: s.taskId,
          stageId: id,
          status: status === "conflict" ? "pending" : status,
          action: "memory-updated",
          rationale: "Preserve history",
          diff: {
            type: "memory",
            content: { old: "Shared cache knowledge.", new: "Proposed cache knowledge." },
          },
        });
      }
      await db
        .insert(memoryStageContributions)
        .values({ goalStageId: ids[0] ?? "", originStageId: ids[2] ?? "", originTaskId: s.taskId });
      await db.insert(taskEffects).values({
        id: ulid(),
        taskId: s.taskId,
        effectKind: "result_document_apply",
        payload: {
          memory: { ownerTaskId: s.taskId, manifest: [{ stageId: ids[0], revision: 1 }] },
        },
        target: "task-owner",
        state: "leased",
        leaseToken: "memory-history-fixture",
        leaseExpiresAt: new Date(Date.now() + 60_000),
        originCycle: 1,
      });
      const history = await caller.taskChanges({ projectId: s.projectId, taskId: s.taskId });
      await expectSummariesMatch(caller, { projectId: s.projectId, taskId: s.taskId });
      await expect(
        caller.taskChangeSummaries({ projectId: foreign.projectId, taskId: foreign.taskId }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(history.changes.map((change) => change.status).sort()).toEqual([
        "applied",
        "conflict",
        "discarded",
        "pending",
      ]);
      expect(history.applying).toBe(true);
      await db
        .update(taskEffects)
        .set({ payload: { proposalIds: ["document-only"] } })
        .where(eq(taskEffects.target, "task-owner"));
      expect(
        (await caller.taskChanges({ projectId: s.projectId, taskId: s.taskId })).applying,
      ).toBe(false);
      await db
        .update(taskEffects)
        .set({ payload: { memory: { ownerTaskId: s.taskId, manifest: [] } } })
        .where(eq(taskEffects.target, "task-owner"));
      expect(
        (await caller.taskChanges({ projectId: s.projectId, taskId: s.taskId })).applying,
      ).toBe(false);
      expect(history).not.toHaveProperty("needsHumanResolution");
      await db.insert(taskEffects).values({
        id: ulid(),
        taskId: s.taskId,
        effectKind: "memory_repair_coordinator",
        target: "fallback-attempt",
        state: "dead",
        originCycle: 1,
        lastError: "needs human resolution: No eligible runtime",
        payload: {
          projectId: s.projectId,
          notice: {
            variant: "completion",
            resultAttemptId: "fallback-attempt",
            seqs: [{ seq: 2, categories: ["content"], path: "memory/2.md" }],
            heads: [{ stageId: ids[1] ?? "", revision: 1, seq: 2 }],
          },
        },
      });
      expect(
        (await caller.taskChanges({ projectId: s.projectId, taskId: s.taskId })).waitingForRuntime,
      ).toBe(false);
      const prerequisiteId = ulid();
      await db.insert(pendingAgentInputs).values({
        id: prerequisiteId,
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        kind: "review_notice",
        payload: "Conflict notice",
        contentHash: "memory-history",
        materialization: {
          heads: [{ stageId: ids[1] ?? "", revision: 1, seq: 2 }],
          incarnationId: null,
          executionGeneration: 0,
          status: "materializing",
          attempts: 0,
          ackedBatches: [],
        },
      });
      expect(
        (await caller.taskChanges({ projectId: s.projectId, taskId: s.taskId })).waitingForRuntime,
      ).toBe(true);
      await db
        .update(pendingAgentInputs)
        .set({ materialization: null })
        .where(eq(pendingAgentInputs.id, prerequisiteId));
      expect(
        (await caller.taskChanges({ projectId: s.projectId, taskId: s.taskId })).waitingForRuntime,
      ).toBe(false);
      await db
        .update(taskEffects)
        .set({ state: "pending" })
        .where(eq(taskEffects.target, "fallback-attempt"));
      expect(
        (await caller.taskChanges({ projectId: s.projectId, taskId: s.taskId })).waitingForRuntime,
      ).toBe(true);
      await db
        .update(memoryStages)
        .set({ revision: 2 })
        .where(eq(memoryStages.id, ids[1] ?? ""));
      expect(
        (await caller.taskChanges({ projectId: s.projectId, taskId: s.taskId })).waitingForRuntime,
      ).toBe(false);
      expect(
        (await caller.taskChanges({ projectId: s.projectId, taskId: s.taskId })).waitingForRuntime,
      ).toBe(false);

      expect(
        history.changes
          .filter((change) => change.source === "stage")
          .find((change) => change.stageId === ids[0])?.origins[0]?.taskId,
      ).toBe(s.taskId);
      expect(
        history.changes
          .filter((change) => change.source === "stage")
          .find((change) => change.status === "applied")?.appliedContent,
      ).toBe("Applied cache knowledge.");
      await expect(
        caller.taskChanges({ projectId: s.projectId, taskId: other.taskId }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        caller.taskChanges({ projectId: foreign.projectId, taskId: foreign.taskId }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await caller.changelog({ projectId: other.projectId, memoryId })).toEqual([]);
      await expect(
        caller.changelog({ projectId: foreign.projectId, memoryId }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await db.delete(memories).where(eq(memories.id, memoryId));
      const deleted = await caller.changelog({ projectId: s.projectId, seq: 1 });
      expect(deleted).toHaveLength(1);
      expect(deleted[0]).toMatchObject({
        memoryId: null,
        status: "pending",
        diff: { content: { old: "Shared cache knowledge.", new: "Proposed cache knowledge." } },
      });
      expect(
        (await caller.taskChanges({ projectId: s.projectId, taskId: s.taskId })).changes,
      ).toHaveLength(4);
      await expect(caller.changelog({ projectId: s.projectId })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("goal-private memory changelog — tRPC", () => {
  it("hides staged goal diffs from project settings and detached tasks until shared publication", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "created" });
      const goal = ulid();
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          id: goal,
          projectId: s.projectId,
          number: 2,
          slug: "goal",
          title: "goal",
          content: "goal",
          createdBy: s.userId,
          workflowId: s.workflowId,
          kind: "goal",
          deliveryCode: "required",
          resultRequirement: "required",
        }),
        commandId: ulid(),
        ingress: "browser",
        receipt: { scope: "project", scopeId: s.projectId },
      });
      await db
        .update(tasks)
        .set({ relatedTaskId: goal, goalTaskId: goal, parentTaskId: goal })
        .where(eq(tasks.id, s.taskId));
      const kindId = ulid(),
        memoryId = ulid();
      await db
        .insert(memoryKinds)
        .values({ id: kindId, projectId: s.projectId, name: "entity", description: "knowledge" });
      await db.insert(memories).values({
        id: memoryId,
        projectId: s.projectId,
        seq: 1,
        kindId,
        description: "public",
        content: "Public fact",
      });
      await db.insert(memoryChangelog).values({
        id: ulid(),
        projectId: s.projectId,
        seq: 1,
        memoryId,
        taskId: s.taskId,
        stagedGoalTaskId: goal,
        status: "applied",
        action: "memory-updated",
        rationale: "clarify",
        diff: {
          type: "memory",
          content: { old: "Public fact", new: "Unpublished goal-private fact" },
        },
      });
      const caller = callerFor(db, s);
      const input = { projectId: s.projectId, seq: 1 };
      expect(await caller.changelog(input)).toEqual([]);
      expect(await caller.changelog({ ...input, taskId: goal })).toHaveLength(1);
      expect(await caller.changelog({ ...input, taskId: s.taskId })).toHaveLength(1);
      await db.update(tasks).set({ promotedToBacklogAt: new Date() }).where(eq(tasks.id, s.taskId));
      expect(await caller.changelog({ ...input, taskId: s.taskId })).toEqual([]);
      await expect(caller.changelog({ ...input, taskId: ulid() })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await db.update(memoryChangelog).set({ stagedGoalTaskId: null });
      expect(await caller.changelog(input)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

it("exposes no human conflict-resolution mutation", () => {
  expect(memoryRouter._def.procedures).not.toHaveProperty("resolveStageConflict");
});

/** The sidebar summaries are the full history's rows, titles and order without bodies. */
async function expectSummariesMatch(
  caller: Pick<ReturnType<typeof memoryRouter.createCaller>, "taskChanges" | "taskChangeSummaries">,
  input: { projectId: string; taskId: string },
) {
  const full = await caller.taskChanges(input);
  const summaries = await caller.taskChangeSummaries(input);
  expect(summaries).toEqual({
    managerRepairRequired: full.managerRepairRequired,
    changes: full.changes.map(({ source, id, seq, op, status, title, updatedAt }) => ({
      source,
      id,
      seq,
      op,
      status,
      title,
      updatedAt,
    })),
  });
}

describe("task direct memory history", () => {
  it("unions recorded direct pairs without deduping by seq or filling omitted fields", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const ids = [ulid(), ulid(), ulid(), ulid()];
      for (const [index, id] of ids.entries()) {
        await db.insert(memoryChangelog).values({
          id,
          projectId: s.projectId,
          taskId: s.taskId,
          seq: 17,
          action: "memory-updated",
          rationale: "Recorded change",
          status: "applied",
          stagedGoalTaskId: index === 3 ? "private-other-goal" : null,
          createdAt: new Date(1000 + index),
          diff:
            index === 0
              ? { type: "memory", description: { old: "Old title", new: "Recorded title" } }
              : { type: "memory", content: { old: "Old content", new: "Recorded content" } },
        });
      }
      const history = await callerFor(db, s).taskChanges({
        projectId: s.projectId,
        taskId: s.taskId,
      });
      expect(history.changes).toHaveLength(3);
      expect(history.changes.map((entry) => entry.id)).toEqual(
        ids
          .slice(0, 3)
          .reverse()
          .map((id) => `changelog:${id}`),
      );
      expect(history.changes[0]).toMatchObject({
        source: "changelog",
        seq: 17,
        op: "update",
        status: "applied",
        // Titled from the description-bearing history row; diff fields stay as recorded.
        title: "Recorded title",
        before: { content: "Old content" },
        after: { content: "Recorded content" },
      });
      expect(history.changes[0]).not.toHaveProperty("after.description");
      expect(history.changes[0]).not.toHaveProperty("before.description");
      expect(history.changes[2]).toMatchObject({
        title: "Recorded title",
        before: { description: "Old title" },
        after: { description: "Recorded title" },
      });
      await expectSummariesMatch(callerFor(db, s), { projectId: s.projectId, taskId: s.taskId });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("titles content-only rows from the live row, then visible history after deletion", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const other = await scaffoldTask(db, { accountId: s.accountId, userId: s.userId });
      const kindId = ulid();
      await db
        .insert(memoryKinds)
        .values({ id: kindId, projectId: s.projectId, name: "entity", description: "Entities" });
      await db.insert(memories).values({
        id: ulid(),
        projectId: s.projectId,
        seq: 19,
        kindId,
        description: "Live title",
        content: "Live content.",
      });
      const row = (
        seq: number,
        createdAt: number,
        diff: NonNullable<typeof memoryChangelog.$inferInsert.diff>,
        extra: Partial<typeof memoryChangelog.$inferInsert> = {},
      ) => ({
        id: ulid(),
        projectId: s.projectId,
        taskId: s.taskId,
        seq,
        action: "memory-updated" as const,
        rationale: "Recorded change",
        status: "applied" as const,
        createdAt: new Date(createdAt),
        diff,
        ...extra,
      });
      const contentOnly = { type: "memory" as const, content: { old: "a", new: "b" } };
      await db.insert(memoryChangelog).values([
        row(18, 1000, contentOnly),
        row(19, 1001, contentOnly),
        // Seq 18's shared row is gone; another task's visible history still names it.
        row(
          18,
          900,
          { type: "memory", description: { old: null, new: "Deleted title" } },
          { taskId: other.taskId, action: "memory-created" },
        ),
        // A newer goal-private description must not leak into the title.
        row(
          18,
          950,
          { type: "memory", description: { old: "Deleted title", new: "Private title" } },
          { taskId: other.taskId, stagedGoalTaskId: "private-other-goal" },
        ),
      ]);
      const history = await callerFor(db, s).taskChanges({
        projectId: s.projectId,
        taskId: s.taskId,
      });
      expect(history.changes.map((entry) => [entry.seq, entry.title])).toEqual([
        [19, "Live title"],
        [18, "Deleted title"],
      ]);
      await expectSummariesMatch(callerFor(db, s), { projectId: s.projectId, taskId: s.taskId });
      for (const entry of history.changes) {
        expect(entry).toMatchObject({ before: { content: "a" }, after: { content: "b" } });
        expect(entry).not.toHaveProperty("after.description");
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
