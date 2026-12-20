import { attachFixtureRepository } from "../helpers/fixtures";
/* eslint-disable @typescript-eslint/no-restricted-types -- The fake registrar erases per-tool Zod input types to store callable handlers. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { ulid } from "ulid";
import type { JsonObject } from "@/lib/json-value";
import {
  memories,
  memoryChunks,
  memoryGraphWork,
  memoryGraphDirty,
  memoryKinds,
  memoryStages,
  memoryStageChunks,
  memoryChangelog,
  memorySeqCounters,
  projects,
} from "@/server/db/schema";
import {
  clearChunkGraphRefresh,
  readChunkGraphClaim,
} from "@/server/engine/memory/embedding/graph-refresh";
import { stageWriteHooks } from "@/server/engine/memory/stage-store";
import { recordMemoryGraphChunkRemoval } from "@/server/scheduler/due-work-producers";
import { memoryRouter } from "@/server/trpc/routers/memory";
import { projectTransferRouter } from "@/server/trpc/routers/project-transfer";
import { registerMemoryTools } from "@/server/mcp/tools/memory";
import { publishUserSignal } from "@/server/ui/user-hub";
import type { RunTool, ToolRegistrar } from "@/server/mcp/register-tools";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { buildMcpSession, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { must } from "../helpers/assert";

vi.mock("@/server/engine/memory/embedding/embed", () => {
  const vector = () => Array.from({ length: 384 }, (_unused, index) => (index === 0 ? 1 : 0));
  return {
    embed: vi.fn((texts: string[]) => Promise.resolve(texts.map(vector))),
    embedOne: vi.fn(() => Promise.resolve(vector())),
    resetExtractor: vi.fn(),
  };
});
vi.mock("@/server/scheduler/due-work-producers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/scheduler/due-work-producers")>();
  return { ...actual, recordMemoryGraphChunkRemoval: vi.fn(actual.recordMemoryGraphChunkRemoval) };
});
vi.mock("@/server/ui/user-hub", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/ui/user-hub")>();
  return { ...actual, publishUserSignal: vi.fn(actual.publishUserSignal) };
});
const { recordMemoryGraphChunkRemoval: actualArm } = await vi.importActual<
  typeof import("@/server/scheduler/due-work-producers")
>("@/server/scheduler/due-work-producers");

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
let scaffold: ScaffoldResult;
let kindId: string;

beforeEach(async () => {
  vi.mocked(recordMemoryGraphChunkRemoval).mockReset().mockImplementation(actualArm);
  ({ db, pglite } = await createTestDatabase());
  scaffold = await scaffoldTask(db, { withWorker: false });
  kindId = ulid();
  await db.insert(memoryKinds).values({
    id: kindId,
    projectId: scaffold.projectId,
    name: "entity",
    description: "Entity memories",
  });
});
afterEach(async () => {
  delete stageWriteHooks.beforeCommit;
  await destroyTestDatabase(pglite);
});

function context() {
  return {
    db,
    session: {
      session: {
        id: "graph-test",
        userId: scaffold.userId,
        token: "graph-test",
        expiresAt: new Date(Date.now() + 86400000),
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: scaffold.accountId,
      },
      user: {
        id: scaffold.userId,
        name: "Graph test",
        email: "graph@test.local",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

const content = "The staging ledger reconciles drift against the runtime cache on every cycle.";
const failure = new Error("graph producer transaction rollback");

function failAfterArming() {
  vi.mocked(recordMemoryGraphChunkRemoval)
    .mockClear()
    .mockImplementationOnce(async (tx, projectId, options) => {
      await actualArm(tx, projectId, options);
      expect("$client" in tx).toBe(false);
      throw failure;
    });
}

async function clearDemand() {
  await clearChunkGraphRefresh(db, scaffold.projectId, {
    claim: await readChunkGraphClaim(db, scaffold.projectId),
  });
}

async function snapshot() {
  return {
    stages: await db.select().from(memoryStages).orderBy(memoryStages.id),
    stageChunks: await db.select().from(memoryStageChunks).orderBy(memoryStageChunks.id),
    changelog: await db.select().from(memoryChangelog).orderBy(memoryChangelog.id),
    counters: await db.select().from(memorySeqCounters).orderBy(memorySeqCounters.projectId),
    memories: await db
      .select()
      .from(memories)
      .where(eq(memories.projectId, scaffold.projectId))
      .orderBy(memories.id),
    chunks: await db.select().from(memoryChunks).orderBy(memoryChunks.id),
    dirty: await db.select().from(memoryGraphDirty).orderBy(memoryGraphDirty.memoryId),
    work: await db
      .select()
      .from(memoryGraphWork)
      .where(eq(memoryGraphWork.projectId, scaffold.projectId)),
  };
}

type ToolResult = Awaited<ReturnType<RunTool>>;
type ToolHandler = (input: JsonObject) => Promise<ToolResult>;

function mcpHandlers(taskKind: "regular" | "manager") {
  const handlers = new Map<string, ToolHandler>();
  const registrar = {
    registerTool(name: string, _config: object, handler: ToolHandler) {
      handlers.set(name, handler);
    },
  } as unknown as ToolRegistrar;
  const runTool: RunTool = async (_name, _input, fn) => ({
    content: [{ type: "text", text: JSON.stringify(await fn()) }],
  });
  registerMemoryTools(
    registrar,
    db,
    buildMcpSession(scaffold, "coordinator", { taskKind }),
    runTool,
    new Set<string>(),
  );
  return (name: string, input: JsonObject) => must(handlers.get(name), name)(input);
}

describe("direct MCP memory writes", () => {
  it.each(["save_memory", "update_memory", "patch_memory", "delete_memory"] as const)(
    "%s tells the task's memory panel after commit",
    async (operation) => {
      const call = mcpHandlers("manager");
      if (operation !== "save_memory")
        await call("save_memory", { description: "Original", kind: "entity", content });
      const [existing] = await db
        .select({ seq: memories.seq })
        .from(memories)
        .where(eq(memories.projectId, scaffold.projectId));
      vi.mocked(publishUserSignal).mockClear();
      if (operation === "save_memory")
        await call(operation, { description: "Created", kind: "entity", content });
      else if (operation === "update_memory")
        await call(operation, {
          id: must(existing, "original").seq,
          content: `${content} The ledger includes a new transaction.`,
          rationale: "Update fixture",
        });
      else if (operation === "patch_memory")
        await call(operation, {
          id: must(existing, "original").seq,
          old_string: "runtime cache",
          new_string: "distributed runtime cache",
          rationale: "Patch fixture",
        });
      else await call(operation, { id: must(existing, "original").seq });
      expect(vi.mocked(publishUserSignal).mock.calls.map(([, , signal]) => signal)).toContainEqual({
        type: "memoryChanged",
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
      });
    },
  );
});

describe("memory writers commit graph demand with chunk changes", () => {
  it.each(["create", "update", "delete"] as const)(
    "tRPC %s rolls back its chunks and demand together",
    async (operation) => {
      const caller = memoryRouter.createCaller(context());
      const initial =
        operation === "create"
          ? null
          : await caller.create({
              projectId: scaffold.projectId,
              kindId,
              description: "Original",
              content,
            });
      await clearDemand();
      const before = await snapshot();
      failAfterArming();
      const writing =
        operation === "create"
          ? caller.create({
              projectId: scaffold.projectId,
              kindId,
              description: "Rolled-back create",
              content,
            })
          : operation === "update"
            ? caller.update({
                projectId: scaffold.projectId,
                id: must(initial, "original").id,
                content: `${content} The ledger includes a new transaction.`,
              })
            : caller.delete({ projectId: scaffold.projectId, id: must(initial, "original").id });
      await expect(writing).rejects.toThrow(failure.message);
      expect(recordMemoryGraphChunkRemoval).toHaveBeenCalledTimes(1);
      expect(await snapshot()).toEqual(before);
    },
  );

  describe.each(["regular", "manager"] as const)("MCP %s writes", (taskKind) => {
    it.each(["save_memory", "update_memory", "patch_memory", "delete_memory"] as const)(
      "MCP %s rolls back its chunks and demand together on the direct runner",
      async (operation) => {
        const call = mcpHandlers(taskKind);
        if (operation !== "save_memory")
          await call("save_memory", { description: "Original", kind: "entity", content });
        await clearDemand();
        const before = await snapshot();
        const staged = taskKind === "regular";
        if (staged) {
          stageWriteHooks.beforeCommit = vi.fn(() => Promise.reject(failure));
        } else {
          failAfterArming();
        }
        const writing =
          operation === "save_memory"
            ? call(operation, { description: "Rolled-back create", kind: "entity", content })
            : operation === "update_memory"
              ? call(operation, {
                  id: must(staged ? before.stages[0] : before.memories[0], "original").seq,
                  content: `${content} The ledger includes a new transaction.`,
                  rationale: "Update fixture",
                })
              : operation === "patch_memory"
                ? call(operation, {
                    id: must(staged ? before.stages[0] : before.memories[0], "original").seq,
                    old_string: "runtime cache",
                    new_string: "distributed runtime cache",
                    rationale: "Patch fixture",
                  })
                : call(operation, {
                    id: must(staged ? before.stages[0] : before.memories[0], "original").seq,
                  });
        await expect(writing).rejects.toThrow(failure.message);
        if (staged) {
          expect(stageWriteHooks.beforeCommit).toHaveBeenCalledTimes(1);
          expect(recordMemoryGraphChunkRemoval).not.toHaveBeenCalled();
        } else {
          expect(recordMemoryGraphChunkRemoval).toHaveBeenCalledTimes(1);
        }
        expect(await snapshot()).toEqual(before);
      },
    );
  });

  it("project import keeps memory content but rolls back failed indexing and its demand", async () => {
    await memoryRouter
      .createCaller(context())
      .create({ projectId: scaffold.projectId, kindId, description: "Imported", content });
    const caller = projectTransferRouter.createCaller(context());
    const { zipBase64 } = await caller.export({ projectId: scaffold.projectId });
    const targetId = ulid();
    await db.insert(projects).values({
      id: targetId,
      accountId: scaffold.accountId,
      slug: "graph-import-target",
    });
    await attachFixtureRepository(
      db,
      { accountId: scaffold.accountId, projectId: targetId },
      { repoUrl: "https://github.com/o/r", defaultBranch: "main", forgeRepoId: "123" },
    );
    failAfterArming();
    const summary = await caller.import({ projectId: targetId, zipBase64 });
    expect(recordMemoryGraphChunkRemoval).toHaveBeenCalledTimes(1);
    expect(summary.memories).toMatchObject({ created: 1, indexed: 0, indexFailed: 1 });
    const imported = await db.select().from(memories).where(eq(memories.projectId, targetId));
    expect(imported).toHaveLength(1);
    expect(imported[0]).toMatchObject({ content, descriptionEmbedding: null });
    expect(
      await db
        .select()
        .from(memoryChunks)
        .where(
          inArray(
            memoryChunks.memoryId,
            imported.map((row) => row.id),
          ),
        ),
    ).toEqual([]);
    expect(
      await db.select().from(memoryGraphWork).where(eq(memoryGraphWork.projectId, targetId)),
    ).toEqual([]);
  });

  it("does not arm graph work when inference fails and no chunks are applied", async () => {
    const embed = await import("@/server/engine/memory/embedding/embed");
    vi.mocked(embed.embedOne).mockRejectedValueOnce(new Error("inference unavailable"));
    const created = await memoryRouter
      .createCaller(context())
      .create({ projectId: scaffold.projectId, kindId, description: "Unindexed", content });
    expect(created.content).toBe(content);
    expect(recordMemoryGraphChunkRemoval).not.toHaveBeenCalled();
    expect(await db.select().from(memoryGraphWork)).toEqual([]);
    expect(await db.select().from(memoryChunks)).toEqual([]);
  });
});
