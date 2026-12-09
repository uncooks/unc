import { seedTaskOwners } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
/** Agent drawer previews share effective stage visibility across every search mode. */
import { describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  memories,
  memoryKinds,
  memoryStages,
  projects,
  roles,
  tasks,
  validations,
  MEMORY_VISIBILITY_ALL,
  MEMORY_VISIBILITY_COORDINATOR,
  MEMORY_VISIBILITY_MANAGER,
  MEMORY_VISIBILITY_VALIDATOR,
} from "@/server/db/schema";
import { validatorMemoryScope } from "@/server/engine/memory/stage-context";
import { memoryRouter } from "@/server/trpc/routers/memory";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";

function makeTestVector(text: string): number[] {
  const v: number[] = Array.from({ length: 384 }, () => 0);
  let hash = 0;
  for (let i = 0; i < text.length; i++) {
    hash = Math.imul(31, hash) + text.charCodeAt(i);
    hash = hash & hash;
  }
  let s = Math.abs(hash) >>> 0;
  for (let i = 0; i < 384; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    v[i] = (s / 2 ** 32 - 0.5) * 2;
  }
  let mag = 0;
  for (let i = 0; i < 384; i++) mag += (v[i] ?? 0) ** 2;
  mag = Math.sqrt(mag);
  if (mag > 0) for (let i = 0; i < 384; i++) v[i] = (v[i] ?? 0) / mag;
  return v;
}
vi.mock("@/server/engine/memory/embedding/embed", () => ({
  embed: vi.fn((texts: string[]) => Promise.resolve(texts.map(makeTestVector))),
  embedOne: vi.fn((text: string) => Promise.resolve(makeTestVector(text))),
  resetExtractor: vi.fn(),
}));

function makeCtx(scaffold: { userId: string; accountId: string }, db: TestDb) {
  return {
    db,
    session: {
      session: {
        id: "sess-test",
        userId: scaffold.userId,
        expiresAt: new Date(Date.now() + 86400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: scaffold.accountId,
      },
      user: {
        id: scaffold.userId,
        name: "test",
        email: "test@test.local",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

async function seedKind(db: TestDb, s: ScaffoldResult): Promise<string> {
  const id = ulid();
  await db
    .insert(memoryKinds)
    .values({ id, projectId: s.projectId, name: "entity", description: "Entity." });
  return id;
}

async function insertMemory(
  db: TestDb,
  s: ScaffoldResult,
  kindId: string,
  opts: { seq: number; description: string; content: string; taskId: string | null },
): Promise<void> {
  const now = new Date();
  if (opts.taskId !== null) {
    await db.insert(memoryStages).values({
      id: ulid(),
      projectId: s.projectId,
      ownerTaskId: opts.taskId,
      cycle: 1,
      seq: opts.seq,
      op: "create",
      baseKind: "none",
      kindId,
      description: opts.description,
      content: opts.content,
    });
    return;
  }
  await db.insert(memories).values({
    id: ulid(),
    projectId: s.projectId,
    seq: opts.seq,
    kindId,
    description: opts.description,
    content: opts.content,
    readOnly: false,
    visibility: MEMORY_VISIBILITY_ALL,
    createdByAgentId: null,
    createdAt: now,
    updatedAt: now,
  });
}

async function setSearchMode(
  db: TestDb,
  projectId: string,
  mode: "rrf" | "embedding" | "lexical",
): Promise<void> {
  await db
    .update(projects)
    .set({ memorySettings: { search_mode: mode } })
    .where(eq(projects.id, projectId));
}

/** Insert a bare goal task row. */
async function makeGoalTask(db: TestDb, s: ScaffoldResult, number: number): Promise<string> {
  const id = ulid();
  await db.insert(tasks).values(
    withTaskExecutionPolicy({
      id,
      projectId: s.projectId,
      number,
      workflowId: s.workflowId,
      slug: `goal-${String(number)}`,
      title: "goal",
      content: "goal",
      kind: "goal",
      createdBy: s.userId,
    }),
  );
  await seedTaskOwners(db);
  return id;
}

describe.each(["rrf", "embedding", "lexical"] as const)(
  "memory.searchAsAgent — goal-memory scope, mode=%s",
  (mode) => {
    it("agent on the goal task itself sees global + own goal, excludes another goal's", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const kindId = await seedKind(db, s);
        await setSearchMode(db, s.projectId, mode);
        const goalA = await makeGoalTask(db, s, 10);
        const goalB = await makeGoalTask(db, s, 11);
        await insertMemory(db, s, kindId, {
          seq: 1,
          description: "widget alpha global",
          content: "widget alpha global body",
          taskId: null,
        });
        await insertMemory(db, s, kindId, {
          seq: 2,
          description: "widget beta goalA scoped",
          content: "widget beta goalA body",
          taskId: goalA,
        });
        await insertMemory(db, s, kindId, {
          seq: 3,
          description: "widget gamma goalB scoped",
          content: "widget gamma goalB body",
          taskId: goalB,
        });

        // The goalA task's own coordinator agent — scopeTaskId resolves to
        // goalA (task.kind === "goal" branch of the router).
        const goalieAgentId = await insertCoordinatorAgent(db, s, goalA);

        const caller = memoryRouter.createCaller(makeCtx(s, db));
        const res = await caller.searchAsAgent({
          projectId: s.projectId,
          agentId: goalieAgentId,
          query: "widget",
        });
        const ids = res.memories.map((m) => m.id).sort((a, b) => a - b);
        expect(ids).toEqual([1, 2]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    }, 60_000);

    it("agent on a GOAL CHILD task scopes via goalTaskId; a plain regular task sees globals only", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const kindId = await seedKind(db, s);
        await setSearchMode(db, s.projectId, mode);
        const goalA = await makeGoalTask(db, s, 10);
        const goalB = await makeGoalTask(db, s, 11);
        await insertMemory(db, s, kindId, {
          seq: 1,
          description: "widget alpha global",
          content: "widget alpha global body",
          taskId: null,
        });
        await insertMemory(db, s, kindId, {
          seq: 2,
          description: "widget beta goalA scoped",
          content: "widget beta goalA body",
          taskId: goalA,
        });
        await insertMemory(db, s, kindId, {
          seq: 3,
          description: "widget gamma goalB scoped",
          content: "widget gamma goalB body",
          taskId: goalB,
        });

        // A goal CHILD: kind='regular', goalTaskId=goalA.
        const childTaskId = ulid();
        await db.insert(tasks).values(
          withTaskExecutionPolicy({
            id: childTaskId,
            projectId: s.projectId,
            number: 20,
            workflowId: s.workflowId,
            kind: "regular",
            goalTaskId: goalA,
            parentTaskId: goalA,
            slug: "goal-child",
            title: "child",
            content: "child",
            createdBy: s.userId,
          }),
        );
        await seedTaskOwners(db);
        const childAgentId = await insertCoordinatorAgent(db, s, childTaskId);

        const caller = memoryRouter.createCaller(makeCtx(s, db));
        const childRes = await caller.searchAsAgent({
          projectId: s.projectId,
          agentId: childAgentId,
          query: "widget",
        });
        expect(childRes.memories.map((m) => m.id).sort((a, b) => a - b)).toEqual([1, 2]);

        // A plain regular task (no goalTaskId): globals only.
        const regularAgentId = s.coordinator.id;
        const regRes = await caller.searchAsAgent({
          projectId: s.projectId,
          agentId: regularAgentId,
          query: "widget",
        });
        expect(regRes.memories.map((m) => m.id)).toEqual([1]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    }, 60_000);
  },
);

/** Insert a bare coordinator-role agent on the given task, returns its id. */
describe("memory.searchAsAgent — validator task audience", () => {
  it("previews the task audience and a goal-owned validator's live child pass", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      if (!s.worker) throw new Error("worker fixture missing");
      // The only non-coordinator role reviews: the workflow is solo.
      await db.update(roles).set({ isValidator: true }).where(eq(roles.id, s.workerRoleId));
      const kindId = await seedKind(db, s);
      await setSearchMode(db, s.projectId, "lexical");
      await insertMemory(db, s, kindId, {
        seq: 1,
        description: "widget coordinator fact",
        content: "widget coordinator body",
        taskId: null,
      });
      await insertMemory(db, s, kindId, {
        seq: 2,
        description: "widget manager fact",
        content: "widget manager body",
        taskId: null,
      });
      await db
        .update(memories)
        .set({ visibility: MEMORY_VISIBILITY_COORDINATOR | MEMORY_VISIBILITY_MANAGER })
        .where(and(eq(memories.projectId, s.projectId), eq(memories.seq, 1)));
      await db
        .update(memories)
        .set({ visibility: MEMORY_VISIBILITY_MANAGER })
        .where(and(eq(memories.projectId, s.projectId), eq(memories.seq, 2)));
      const caller = memoryRouter.createCaller(makeCtx(s, db));
      const search = async (agentId: number) =>
        (await caller.searchAsAgent({ projectId: s.projectId, agentId, query: "widget" })).memories
          .map((m) => m.id)
          .sort((a, b) => a - b);
      expect(await search(s.worker.id)).toEqual([1]);

      const goal = await makeGoalTask(db, s, 10);
      const child = ulid();
      await db.insert(tasks).values(
        withTaskExecutionPolicy({
          id: child,
          projectId: s.projectId,
          number: 20,
          workflowId: s.workflowId,
          kind: "regular",
          goalTaskId: goal,
          parentTaskId: goal,
          slug: "goal-child",
          title: "child",
          content: "child",
          createdBy: s.userId,
        }),
      );
      await seedTaskOwners(db);
      await insertMemory(db, s, kindId, {
        seq: 3,
        description: "widget child staged fact",
        content: "widget child staged body",
        taskId: child,
      });
      const [goalValidator] = await db
        .insert(agents)
        .values({
          taskId: goal,
          runtimeId: null,
          roleId: s.workerRoleId,
          state: "idle",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/w",
          branchName: "b",
          wireName: "reviewer",
          instanceIndex: 1,
        })
        .returning();
      if (!goalValidator) throw new Error("goal validator insert failed");
      expect(await search(goalValidator.id)).toEqual([1]);
      await db.insert(validations).values({
        id: ulid(),
        projectId: s.projectId,
        number: 900,
        taskId: child,
        kind: "result",
        status: "running",
        validatorAgentId: goalValidator.id,
      });
      expect(await search(goalValidator.id)).toEqual([1, 3]);
      // The MCP session reads (get, links, changelog) with the same scope.
      expect(
        await validatorMemoryScope(db, {
          projectId: s.projectId,
          agentId: goalValidator.id,
          taskId: goal,
        }),
      ).toEqual({
        ownerTaskIds: [child, goal],
        visibilityMask: MEMORY_VISIBILITY_VALIDATOR | MEMORY_VISIBILITY_COORDINATOR,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  }, 60_000);
});

async function insertCoordinatorAgent(
  db: TestDb,
  s: ScaffoldResult,
  taskId: string,
): Promise<number> {
  const [row] = await db
    .insert(agents)
    .values({
      taskId,
      runtimeId: null,
      roleId: s.coordinatorRoleId,
      state: "idle",
      agentConfig: { type: "claude", model: "opus" },
      worktreePath: "/w",
      branchName: "b",
      wireName: "coordinator",
      instanceIndex: 1,
    })
    .returning();
  if (!row) throw new Error("agent insert failed");
  return row.id;
}

describe.each(["rrf", "embedding", "lexical"] as const)(
  "memory.searchAsAgent / memory.getStage — staged hit provenance, mode=%s",
  (mode) => {
    it("returns each staged hit's stage id and previews that stage's content", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const kindId = await seedKind(db, s);
        await setSearchMode(db, s.projectId, mode);
        await insertMemory(db, s, kindId, {
          seq: 1,
          description: "widget shared fact",
          content: "widget shared body",
          taskId: null,
        });
        await insertMemory(db, s, kindId, {
          seq: 2,
          description: "widget edited fact",
          content: "widget edited shared body",
          taskId: null,
        });
        const [edited] = await db
          .select({ id: memories.id })
          .from(memories)
          .where(and(eq(memories.projectId, s.projectId), eq(memories.seq, 2)));
        const editStageId = ulid();
        await db.insert(memoryStages).values({
          id: editStageId,
          projectId: s.projectId,
          ownerTaskId: s.taskId,
          cycle: 1,
          memoryId: edited?.id,
          seq: 2,
          op: "update",
          baseKind: "shared",
          kindId,
          description: "widget edited fact staged",
          content: "widget edited staged body",
        });
        await insertMemory(db, s, kindId, {
          seq: 3,
          description: "widget new fact",
          content: "widget new staged body",
          taskId: s.taskId,
        });
        const [created] = await db
          .select({ id: memoryStages.id })
          .from(memoryStages)
          .where(and(eq(memoryStages.projectId, s.projectId), eq(memoryStages.seq, 3)));
        const caller = memoryRouter.createCaller(makeCtx(s, db));

        for (const query of ["widget", undefined]) {
          const res = await caller.searchAsAgent({
            projectId: s.projectId,
            agentId: s.coordinator.id,
            query,
          });
          const hits = res.memories
            .map((m) => ({ id: m.id, staged: m.staged, stageId: m.stageId }))
            .sort((a, b) => a.id - b.id);
          expect(hits).toEqual([
            { id: 1, staged: false, stageId: null },
            { id: 2, staged: true, stageId: editStageId },
            { id: 3, staged: true, stageId: created?.id },
          ]);
        }

        expect(
          await caller.getStage({ projectId: s.projectId, stageId: created?.id ?? "" }),
        ).toMatchObject({
          seq: 3,
          op: "create",
          status: "pending",
          description: "widget new fact",
          content: "widget new staged body",
          kindId,
        });
        expect(
          await caller.getStage({ projectId: s.projectId, stageId: editStageId }),
        ).toMatchObject({
          seq: 2,
          op: "update",
          description: "widget edited fact staged",
          content: "widget edited staged body",
        });

        const foreignStageId = ulid();
        await db.insert(memoryStages).values({
          id: foreignStageId,
          projectId: "another-project",
          ownerTaskId: s.taskId,
          cycle: 1,
          seq: 9,
          op: "create",
          baseKind: "none",
          kindId,
          description: "foreign",
          content: "foreign body",
        });
        expect(
          await caller.getStage({ projectId: s.projectId, stageId: foreignStageId }),
        ).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    }, 60_000);
  },
);
