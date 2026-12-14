/* eslint-disable @typescript-eslint/no-restricted-types -- tests parse JSON-RPC responses and assert on loose shapes */
import { describe, expect, it } from "vitest";
import { ulid } from "ulid";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { JsonObject, JsonValue } from "@/lib/json-value";
import { agents, memories, memoryKinds, memoryStages } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import { agentSaveReflectionGate } from "@/server/engine/memory/agent-guards";
import { registerMemoryTools } from "@/server/mcp/tools/memory";
import { okJson, errText, registerMcpTools } from "@/server/mcp/register-tools";
import { McpToolError } from "@/server/engine/delivery";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  buildMcpSession,
  scaffoldTask,
  updateTaskPolicy,
  type ScaffoldResult,
} from "../helpers/fixtures";

type ToolInput = Record<string, JsonValue>;
interface ToolResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}
type ToolHandler = (input: ToolInput) => Promise<ToolResult>;

function makeMockServer(): { handlers: Map<string, ToolHandler>; server: McpServer } {
  const handlers = new Map<string, ToolHandler>();
  const fake = {
    registerTool(name: string, _config: object, handler: ToolHandler) {
      handlers.set(name, handler);
      return {
        enable() {
          /* noop */
        },
        disable() {
          /* noop */
        },
      };
    },
  };
  return { handlers, server: fake as unknown as McpServer };
}

function call(
  handlers: Map<string, ToolHandler>,
  name: string,
  input: ToolInput,
): Promise<ToolResult> {
  return must(handlers.get(name), `handler ${name}`)(input);
}

function makeRunTool() {
  return async <T>(_name: string, _input: object, fn: () => Promise<T>) => {
    try {
      const data = await fn();
      const isObj = typeof data === "object" && data !== null;
      const brand = isObj ? (data as { _brand?: string })._brand : undefined;
      const wire: JsonValue =
        brand === "__unc_with_meta__" ? (data as { data: JsonValue }).data : (data as JsonValue);
      return okJson(wire);
    } catch (e) {
      return errText(
        e instanceof McpToolError ? e.message : e instanceof Error ? e.message : "error",
      );
    }
  };
}

function parseJson(result: ToolResult): JsonObject {
  const parsed = JSON.parse(result.content[0]?.text ?? "{}") as JsonValue;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("expected JSON object");
  }
  return parsed;
}

async function seedKind(db: TestDb, s: ScaffoldResult): Promise<void> {
  await db.insert(memoryKinds).values({
    id: ulid(),
    projectId: s.projectId,
    name: "entity",
    description: "Entity-type memories for tests.",
  });
}

async function reflectedAt(db: TestDb, agentId: number): Promise<Date | null> {
  const [row] = await db
    .select({ at: agents.memorySaveReflectedAt })
    .from(agents)
    .where(eq(agents.id, agentId));
  return must(row, "agent").at;
}

const SAVE_INPUT: ToolInput = {
  description: "a reusable fact worth keeping",
  kind: "entity",
  content: "some timeless knowledge body",
};

describe("save_memory first-write reflection gate", () => {
  it("rejects a runtime worker's first save, then accepts the retry", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      await seedKind(db, s);

      const session = buildMcpSession(s, "worker");
      const gate = new Set<number>();
      const m = makeMockServer();
      registerMemoryTools(
        m.server,
        db,
        session,
        makeRunTool(),
        new Set<string>(),
        agentSaveReflectionGate(gate),
      );

      const first = await call(m.handlers, "save_memory", SAVE_INPUT);
      expect(first.isError ?? false).toBe(true);
      expect(first.content[0]?.text ?? "").toContain("reflection");
      expect(await reflectedAt(db, session.agentId)).not.toBeNull();

      const second = parseJson(await call(m.handlers, "save_memory", SAVE_INPUT));
      expect(typeof second.id).toBe("number");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not gate when no gate set is injected (default inert)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      await seedKind(db, s);

      const session = buildMcpSession(s, "worker");
      const m = makeMockServer();
      registerMemoryTools(m.server, db, session, makeRunTool());

      const saved = parseJson(await call(m.handlers, "save_memory", SAVE_INPUT));
      expect(typeof saved.id).toBe("number");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("exempts manager sessions from the gate", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      await seedKind(db, s);

      const session = buildMcpSession(s, "coordinator", { taskKind: "manager" });
      const gate = new Set<number>();
      const m = makeMockServer();
      registerMemoryTools(
        m.server,
        db,
        session,
        makeRunTool(),
        new Set<string>(),
        agentSaveReflectionGate(gate),
      );

      const saved = parseJson(await call(m.handlers, "save_memory", SAVE_INPUT));
      expect(typeof saved.id).toBe("number");
      expect(await reflectedAt(db, session.agentId)).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("exempts client_mcp (PAT) sessions from the gate", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      await seedKind(db, s);

      const session = buildMcpSession(s, "worker", { source: "client_mcp" });
      const gate = new Set<number>();
      const m = makeMockServer();
      registerMemoryTools(
        m.server,
        db,
        session,
        makeRunTool(),
        new Set<string>(),
        agentSaveReflectionGate(gate),
      );

      const saved = parseJson(await call(m.handlers, "save_memory", SAVE_INPUT));
      expect(typeof saved.id).toBe("number");
      expect(await reflectedAt(db, session.agentId)).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

/**
 * Each `mem` call is its own POST behind a round-robin balancer, so a worker's
 * read and its write can land on different replicas. Every registration here
 * gets fresh process caches, as a separate replica would, over one shared DB.
 */
describe("worker memory guards across replicas", () => {
  type ReplicaHandler = (input: ToolInput, extra: { requestId: string }) => Promise<ToolResult>;
  let requestSeq = 0;

  async function replica(db: TestDb, session: ReturnType<typeof buildMcpSession>) {
    const handlers = new Map<string, ReplicaHandler>();
    const server = {
      registerTool(name: string, _config: object, handler: ReplicaHandler) {
        handlers.set(name, handler);
        return {};
      },
    } as unknown as McpServer;
    await registerMcpTools(server, db, session, new Set<string>(), {
      client: "mem",
      presentation: "machine",
      saveReflected: new Set<number>(),
    });
    return (name: string, input: ToolInput) => {
      requestSeq += 1;
      return must(handlers.get(name), name)(input, { requestId: `replica-${String(requestSeq)}` });
    };
  }

  async function seedShared(db: TestDb, s: ScaffoldResult, seq: number): Promise<string> {
    const [kind] = await db
      .select({ id: memoryKinds.id })
      .from(memoryKinds)
      .where(eq(memoryKinds.projectId, s.projectId));
    const id = ulid();
    await db.insert(memories).values({
      id,
      projectId: s.projectId,
      seq,
      description: `shared fact ${String(seq)}`,
      content: "Reusable shared knowledge.",
      kindId: must(kind, "kind").id,
    });
    return id;
  }

  async function secondWorker(db: TestDb, s: ScaffoldResult) {
    const [row] = await db
      .insert(agents)
      .values({
        taskId: s.taskId,
        roleId: s.workerRoleId,
        state: "working",
        agentConfig: { type: "claude", model: "opus" },
        worktreePath: "/w3",
        branchName: "b3",
        wireName: "worker-2",
        instanceIndex: 2,
      })
      .returning();
    const agent = must(row, "second worker");
    return buildMcpSession(s, "worker", {
      agent: { id: agent.id, wireName: agent.wireName, roleId: agent.roleId },
    });
  }

  const UPDATE = { id: 7, content: "Updated shared knowledge.", rationale: "replica test" };
  const READ_FIRST = "you must call get_memory first";

  it("accepts a direct write on B after the read on A, scoped to the reading agent", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      await seedKind(db, s);
      await updateTaskPolicy(db, s.taskId, { resultRequirement: "optional" });
      await seedShared(db, s, 7);
      const worker = buildMcpSession(s, "worker");

      const other = await secondWorker(db, s);
      const refused = await (await replica(db, other))("update_memory", UPDATE);
      expect(refused.isError).toBe(true);
      expect(refused.content[0]?.text).toContain(READ_FIRST);

      expect((await (await replica(db, worker))("get_memory", { id: 7 })).isError).toBeUndefined();
      const written = await (await replica(db, worker))("update_memory", UPDATE);
      expect(written.isError).toBeUndefined();
      const [shared] = await db.select().from(memories).where(eq(memories.seq, 7));
      expect(must(shared, "memory").content).toBe(UPDATE.content);

      const stillRefused = await (await replica(db, other))("update_memory", UPDATE);
      expect(stillRefused.content[0]?.text).toContain(READ_FIRST);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("requires a fresh read when the memory row behind the seq changes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      await seedKind(db, s);
      await updateTaskPolicy(db, s.taskId, { resultRequirement: "optional" });
      const original = await seedShared(db, s, 7);
      const worker = buildMcpSession(s, "worker");
      expect((await (await replica(db, worker))("get_memory", { id: 7 })).isError).toBeUndefined();

      await db.delete(memories).where(eq(memories.id, original));
      await seedShared(db, s, 7);
      const refused = await (await replica(db, worker))("update_memory", UPDATE);
      expect(refused.content[0]?.text).toContain(READ_FIRST);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("accepts a staged write on B after the read on A", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      await seedKind(db, s);
      await seedShared(db, s, 7);
      const worker = buildMcpSession(s, "worker");

      expect((await (await replica(db, worker))("get_memory", { id: 7 })).isError).toBeUndefined();
      const staged = await (await replica(db, worker))("update_memory", UPDATE);
      expect(staged.isError).toBeUndefined();
      const stages = await db
        .select({ content: memoryStages.content })
        .from(memoryStages)
        .where(eq(memoryStages.ownerTaskId, s.taskId));
      expect(stages).toEqual([{ content: UPDATE.content }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("follows a staged create across replicas until promotion needs a fresh read", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      await seedKind(db, s);
      const worker = buildMcpSession(s, "worker");
      await db
        .update(agents)
        .set({ memorySaveReflectedAt: new Date() })
        .where(eq(agents.id, worker.agentId));

      const created = await (await replica(db, worker))("save_memory", SAVE_INPUT);
      expect(created.isError, created.content[0]?.text).toBeUndefined();
      const [stage] = await db
        .select({ id: memoryStages.id, seq: memoryStages.seq, memoryId: memoryStages.memoryId })
        .from(memoryStages)
        .where(eq(memoryStages.ownerTaskId, s.taskId));
      const { seq, memoryId } = must(stage, "staged create");
      expect(memoryId).toBeNull();
      const update = { id: seq, content: "Staged knowledge, revised.", rationale: "replica test" };

      expect(
        (await (await replica(db, worker))("get_memory", { id: seq })).isError,
      ).toBeUndefined();
      const whileStaged = await (await replica(db, worker))("update_memory", update);
      expect(whileStaged.isError, whileStaged.content[0]?.text).toBeUndefined();

      // Publication settles the stage and inserts the shared row under a new id.
      await db
        .update(memoryStages)
        .set({ status: "applied" })
        .where(eq(memoryStages.ownerTaskId, s.taskId));
      await seedShared(db, s, seq);
      const promoted = await (await replica(db, worker))("update_memory", update);
      expect(promoted.content[0]?.text).toContain(READ_FIRST);

      expect(
        (await (await replica(db, worker))("get_memory", { id: seq })).isError,
      ).toBeUndefined();
      const reread = await (await replica(db, worker))("update_memory", update);
      expect(reread.isError, reread.content[0]?.text).toBeUndefined();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("prompts for reflection once across replicas, including overlapping first saves", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      await seedKind(db, s);
      const worker = buildMcpSession(s, "worker");

      const first = await (await replica(db, worker))("save_memory", SAVE_INPUT);
      expect(first.isError).toBe(true);
      expect(first.content[0]?.text).toContain("reflection");
      expect(
        (await (await replica(db, worker))("save_memory", SAVE_INPUT)).isError,
      ).toBeUndefined();
      const third = await (
        await replica(db, worker)
      )("save_memory", {
        ...SAVE_INPUT,
        description: "another reusable fact",
      });
      expect(third.isError).toBeUndefined();

      const other = await secondWorker(db, s);
      const [a, b] = await Promise.all([replica(db, other), replica(db, other)]);
      const overlapping = await Promise.all([
        a("save_memory", { ...SAVE_INPUT, description: "overlap a" }),
        b("save_memory", { ...SAVE_INPUT, description: "overlap b" }),
      ]);
      expect(overlapping.filter((result) => result.isError === true)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
