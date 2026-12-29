import { seedClientMcpAgent } from "../helpers/client-mcp-agent-fixture";
/* eslint-disable @typescript-eslint/no-restricted-types -- tests parse JSON-RPC responses on loose shapes, and the fenced runners below hand the handler a Drizzle transaction exactly as production does */
import { describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { JsonObject, JsonValue } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import {
  artifacts,
  memories,
  memoryChangelog,
  memoryKinds,
  resultAttempts,
} from "@/server/db/schema";
import { registerReadTool } from "@/server/mcp/tools/read";
import { registerMemoryChangelogTool } from "@/server/mcp/tools/memory";
import { updateTaskPolicy } from "../helpers/fixtures";
import { registerMemoryTools } from "@/server/mcp/tools/memory";
import {
  errText,
  okJson,
  type RunMemoryMutationTool,
  type RunMutationTool,
  type RunTool,
} from "@/server/mcp/register-tools";
import { McpToolError } from "@/server/engine/delivery";
import { must } from "../helpers/assert";
import {
  createTestDatabase,
  destroyTestDatabase,
  observeTestDatabase,
  type TestDb,
} from "../helpers/db";
import { buildMcpSession, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { seedSubmittedResult } from "../helpers/result-fixtures";

// Memory writes re-chunk + re-embed, same as the patch_memory suite.
const run = process.env.SKIP_EMBED_TESTS ? describe.skip : describe;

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

function expectOk(result: ToolResult): JsonObject {
  expect(result.isError ?? false).toBe(false);
  const parsed = JSON.parse(result.content[0]?.text ?? "{}") as JsonValue;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("expected JSON object");
  }
  return parsed;
}

/** Mirrors register-tools.ts runTool: unwraps withMcpMeta, swallows McpToolError. */
function makeRunTool(): RunTool {
  return async <T>(_name: string, _input: object, fn: () => Promise<T>) => {
    try {
      const data = await fn();
      const isObj = typeof data === "object" && data !== null;
      const brand = isObj ? (data as { _brand?: string })._brand : undefined;
      if (brand === "__unc_plain_text__")
        return { content: [{ type: "text", text: (data as { text: string }).text }] };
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

/**
 * The production runners for a runtime-authenticated session: both mutation
 * fences run the handler inside `db.transaction`, so the handler's `db` is a
 * transaction with no `$client` marker. That is the shape every agent memory
 * write actually takes, and the one the unfenced default runners never produce.
 */
function makeFencedRunners(db: AppDb): {
  runMutationTool: RunMutationTool;
  runMemoryMutationTool: RunMemoryMutationTool;
} {
  const runTool = makeRunTool();
  return {
    runMutationTool: (toolName, input, fn) =>
      runTool(toolName, input, () => db.transaction((tx) => fn(tx as unknown as AppDb))),
    runMemoryMutationTool: (toolName, input, prepare, commit, postCommit) =>
      runTool(toolName, input, async () => {
        const prepared = await prepare(db);
        const committed = await db.transaction((tx) =>
          commit(tx as unknown as AppDb, prepared.value),
        );
        const advice = await postCommit.advise(db, committed);
        return postCommit.present(committed, advice);
      }),
  };
}

async function seedKind(db: TestDb, scaffold: ScaffoldResult): Promise<void> {
  await db.insert(memoryKinds).values({
    id: crypto.randomUUID(),
    projectId: scaffold.projectId,
    name: "entity",
    description: "Entity-type memories for tests.",
  });
}

function registerFenced(db: TestDb, scaffold: ScaffoldResult) {
  const session = buildMcpSession(scaffold, "coordinator");
  const mock = makeMockServer();
  const runTool = makeRunTool();
  const fenced = makeFencedRunners(db);
  registerMemoryTools(
    mock.server,
    db,
    session,
    runTool,
    new Set<string>(),
    undefined,
    false,
    fenced.runMutationTool,
    fenced.runMemoryMutationTool,
  );
  return mock.handlers;
}

function artifactTypesOf(db: TestDb, taskId: string) {
  return db
    .select({ type: artifacts.type, seq: artifacts.seq })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.taskId, taskId),
        inArray(artifacts.type, ["memory-created", "memory-updated", "memory-deleted"]),
      ),
    );
}

run("memory writes inside the mutation fence", () => {
  it("saves, updates, patches and deletes when the handler owns the transaction", async () => {
    const { pglite } = await createTestDatabase();
    const { db, queries } = observeTestDatabase(pglite);
    try {
      const scaffold = await scaffoldTask(db, { taskStatus: "completed" });
      await seedKind(db, scaffold);
      const handlers = registerFenced(db, scaffold);

      const created = expectOk(
        await call(handlers, "save_memory", {
          description: "fenced write target",
          kind: "entity",
          content: "The staging ledger reconciles drift against the runtime cache every cycle.",
        }),
      );
      const seq = created.id;
      if (typeof seq !== "number") throw new Error("expected a memory seq");

      expectOk(
        await call(handlers, "update_memory", {
          id: seq,
          description: "fenced write target, revised",
          rationale: "test rationale",
        }),
      );
      expectOk(
        await call(handlers, "patch_memory", {
          id: seq,
          old_string: "runtime cache",
          new_string: "distributed runtime cache",
          rationale: "test rationale",
        }),
      );
      queries.length = 0;
      expectOk(await call(handlers, "delete_memory", { id: seq }));
      let transactionDepth = 0;
      let armed = 0;
      for (const query of queries) {
        if (query.sql === "begin" || query.sql.startsWith("savepoint ")) transactionDepth += 1;
        if (query.sql === "commit" || query.sql.startsWith("release savepoint "))
          transactionDepth -= 1;
        if (query.sql.startsWith('insert into "memory_graph_work"')) {
          expect(transactionDepth).toBe(0);
          armed += 1;
        }
      }
      expect(armed).toBe(1);

      const written = await artifactTypesOf(db, scaffold.taskId);
      expect(written.map((row) => row.type).sort()).toEqual([
        "memory-created",
        "memory-deleted",
        "memory-updated",
        "memory-updated",
      ]);
      // A project serial on every row proves the reservation, not a silent skip.
      expect(written.every((row) => typeof row.seq === "number")).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  }, 120_000);

  it("keeps restricted direct update/patch artifacts reference-only while authorized history retains diffs", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      await updateTaskPolicy(db, scaffold.taskId, { resultRequirement: "optional" });
      await seedKind(db, scaffold);
      const [kind] = await db
        .select()
        .from(memoryKinds)
        .where(eq(memoryKinds.projectId, scaffold.projectId));
      if (!kind) throw new Error("Kind missing");
      const memoryId = crypto.randomUUID();
      await db.insert(memories).values({
        id: memoryId,
        projectId: scaffold.projectId,
        seq: 1,
        kindId: kind.id,
        visibility: 6,
        description: "Restricted knowledge",
        content: "SECRET_ORIGINAL_BODY",
      });
      const handlers = registerFenced(db, scaffold);
      expectOk(
        await call(handlers, "update_memory", {
          id: 1,
          content: "SECRET_REPLACEMENT_BODY",
          rationale: "Refresh knowledge",
        }),
      );
      expectOk(
        await call(handlers, "patch_memory", {
          id: 1,
          old_string: "REPLACEMENT",
          new_string: "PATCHED",
          rationale: "Refine knowledge",
        }),
      );
      const changes = await db
        .select()
        .from(memoryChangelog)
        .where(eq(memoryChangelog.taskId, scaffold.taskId));
      const written = await db
        .select()
        .from(artifacts)
        .where(eq(artifacts.taskId, scaffold.taskId));
      expect(written).toHaveLength(2);
      const worker = makeMockServer();
      const workerSession = buildMcpSession(scaffold, "worker");
      registerMemoryTools(
        worker.server,
        db,
        workerSession,
        makeRunTool(),
        new Set(),
        undefined,
        true,
      );
      registerReadTool(worker.server, db, workerSession, makeRunTool());
      expect((await call(worker.handlers, "get_memory", { id: 1 })).isError).toBe(true);
      for (const artifact of written) {
        expect(Object.keys(artifact.refData).sort()).toEqual(["changelog_id", "memory_seq"]);
        expect(artifact.refData.memory_seq).toBe(1);
        expect(typeof artifact.refData.changelog_id).toBe("string");
        expect(changes.some((change) => change.id === artifact.refData.changelog_id)).toBe(true);
        const read = await call(worker.handlers, "read", {
          ref: `unc://${scaffold.projectSlug}/artifact/${String(artifact.seq)}`,
        });
        expect(read.isError).not.toBe(true);
        expect(JSON.stringify(read)).not.toContain("SECRET_");
        expect(JSON.stringify(read)).toContain("changelog_id");
      }
      // Retained snapshot rows also project identities only, for every audience.
      const artifact = written[0];
      if (!artifact) throw new Error("Artifact missing");
      await db
        .update(artifacts)
        .set({
          refData: {
            memory_seq: 1,
            old_content: "SECRET_ORIGINAL_BODY",
            new_content: "SECRET_REPLACEMENT_BODY",
            nested: { content: "SECRET_NESTED_BODY" },
          },
        })
        .where(eq(artifacts.id, artifact.id));
      const historical = await call(worker.handlers, "read", {
        ref: `unc://${scaffold.projectSlug}/artifact/${String(artifact.seq)}`,
      });
      expect(historical.isError).not.toBe(true);
      expect(JSON.stringify(historical)).not.toContain("SECRET_");
      const coordinator = makeMockServer();
      registerMemoryChangelogTool(
        coordinator.server,
        db,
        buildMcpSession(scaffold, "coordinator"),
        makeRunTool(),
      );
      const history = await call(coordinator.handlers, "memory_changelog", {
        memoryId: 1,
        limit: 20,
      });
      expect(history.isError).not.toBe(true);
      for (const body of ["SECRET_ORIGINAL_BODY", "SECRET_REPLACEMENT_BODY", "SECRET_PATCHED_BODY"])
        expect(JSON.stringify(history)).toContain(body);
      const restrictedCoordinator = makeMockServer();
      await db.update(memories).set({ visibility: 4 }).where(eq(memories.id, memoryId));
      registerMemoryChangelogTool(
        restrictedCoordinator.server,
        db,
        buildMcpSession(scaffold, "coordinator"),
        makeRunTool(),
      );
      expect(
        (await call(restrictedCoordinator.handlers, "memory_changelog", { memoryId: 1, limit: 20 }))
          .isError,
      ).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  }, 120_000);

  it("refuses optional-task direct update, patch and delete of readOnly memories but permits manager edits", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      await updateTaskPolicy(db, scaffold.taskId, { resultRequirement: "optional" });
      await seedKind(db, scaffold);
      const [kind] = await db
        .select()
        .from(memoryKinds)
        .where(eq(memoryKinds.projectId, scaffold.projectId));
      if (!kind) throw new Error("Kind missing");
      const id = crypto.randomUUID();
      await db.insert(memories).values({
        id,
        projectId: scaffold.projectId,
        seq: 1,
        kindId: kind.id,
        description: "Protected knowledge",
        content: "Protected body",
        readOnly: true,
      });
      const handlers = registerFenced(db, scaffold);
      for (const [tool, input] of [
        [
          "update_memory",
          { id: 1, version: "1", content: "Replacement body", rationale: "Refresh knowledge" },
        ],
        [
          "update_memory",
          { id: 1, version: "1", description: "Replacement title", rationale: "Refresh knowledge" },
        ],
        [
          "patch_memory",
          {
            id: 1,
            version: "1",
            old_string: "Protected",
            new_string: "Replacement",
            rationale: "Refresh knowledge",
          },
        ],
        ["delete_memory", { id: 1, version: "1" }],
      ] as const) {
        const response = await call(handlers, tool, input);
        expect(response.isError, tool).toBe(true);
        expect(JSON.stringify(response)).toContain("immutable");
      }
      expect((await db.select().from(memories).where(eq(memories.id, id)))[0]).toMatchObject({
        content: "Protected body",
        version: 1,
        readOnly: true,
      });
      expect(await artifactTypesOf(db, scaffold.taskId)).toEqual([]);
      expect(
        await db.select().from(memoryChangelog).where(eq(memoryChangelog.taskId, scaffold.taskId)),
      ).toEqual([]);
      const { ensureManagerTask } = await import("@/server/engine/manager-provisioning");
      const task = await ensureManagerTask(db, {
        userId: scaffold.userId,
        projectId: scaffold.projectId,
      });
      const agent = await seedClientMcpAgent(db, {
        taskId: task.id,
        roleId: scaffold.coordinatorRoleId,
        agentConfig: { type: "claude", model: "opus" },
      });
      const manager = makeMockServer();
      registerMemoryTools(
        manager.server,
        db,
        {
          ...buildMcpSession(scaffold, "coordinator"),
          taskId: task.id,
          agentId: agent.id,
          taskKind: "manager",
          role: "manager",
          source: "client_mcp",
        },
        makeRunTool(),
      );
      expectOk(
        await call(manager.handlers, "update_memory", {
          id: 1,
          content: "Manager body",
          rationale: "Refresh knowledge",
        }),
      );
      expectOk(
        await call(manager.handlers, "patch_memory", {
          id: 1,
          old_string: "Manager",
          new_string: "Managed",
          rationale: "Refine knowledge",
        }),
      );
      expectOk(await call(manager.handlers, "delete_memory", { id: 1 }));
      expect(await db.select().from(memories).where(eq(memories.id, id))).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  }, 120_000);

  it("leaves a submitted Result attempt alone", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      await seedKind(db, scaffold);
      const { attemptId } = await seedSubmittedResult(db, scaffold.taskId, "Frozen attempt");
      const handlers = registerFenced(db, scaffold);

      const created = expectOk(
        await call(handlers, "save_memory", {
          description: "gardening during review",
          kind: "entity",
          content: "The staging ledger reconciles drift against the runtime cache every cycle.",
        }),
      );
      const seq = created.id;
      if (typeof seq !== "number") throw new Error("expected a memory seq");
      expectOk(
        await call(handlers, "patch_memory", {
          id: seq,
          old_string: "runtime cache",
          new_string: "distributed runtime cache",
          rationale: "test rationale",
        }),
      );

      const [attempt] = await db
        .select({ state: resultAttempts.state })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, attemptId));
      expect(attempt?.state).toBe("submitted");
      expect(await artifactTypesOf(db, scaffold.taskId)).toHaveLength(2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  }, 120_000);
});
