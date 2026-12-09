import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ulid } from "ulid";
import { agents, events } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import { taskRouter } from "@/server/trpc/routers/task";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";

// `events.before` (loadPreviousSession) pages `ORDER BY id ASC LIMIT 2000`.
// Internal document journal rows must be excluded in SQL, before that LIMIT:
// mapped away afterwards they would both log as unrenderable and spend the
// page cap on rows the client never gets.
describe("events.before skips internal document journal rows", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let scaffold: ScaffoldResult;
  const base = Date.now() + 60_000;
  let seq = 0;
  const nextId = () => ulid(base + seq++);

  const renderable: string[] = [];
  const internal: string[] = [];

  async function insertChat(text: string): Promise<string> {
    const id = nextId();
    await db.insert(events).values({
      id,
      taskId: scaffold.taskId,
      agentId: null,
      eventType: "UserChat",
      source: "system",
      payload: { type: "UserChat", userId: scaffold.userId, text },
    });
    renderable.push(id);
    return id;
  }

  async function insertOutcomes(count: number): Promise<string[]> {
    const rows = Array.from({ length: count }, () => {
      const id = nextId();
      return {
        id,
        taskId: scaffold.taskId,
        agentId: null,
        eventType: "DocumentMutationOutcome",
        source: "agent" as const,
        payload: {
          type: "DocumentMutationOutcome" as const,
          commandId: `command-${id}`,
          requestHash: "a".repeat(64),
          operation: "update" as const,
          resultRef: "unc://p/document/1-2",
        },
      };
    });
    await db.insert(events).values(rows);
    const ids = rows.map((row) => row.id);
    internal.push(...ids);
    return ids;
  }

  function page(beforeEventId: string) {
    const caller = taskRouter.createCaller({
      db,
      session: { user: { id: scaffold.userId }, session: {} },
    } as never);
    return caller.loadPreviousSession({
      projectId: scaffold.projectId,
      taskId: scaffold.taskId,
      beforeEventId,
      verbose: true,
    });
  }

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
    scaffold = await scaffoldTask(db, { taskNumber: 995, taskSlug: "internal-doc-replay" });
    // A full page cap of internal rows sits right above the first chat: if
    // they reached the LIMIT, nothing after them would replay.
    await insertChat("first");
    await insertOutcomes(2000);
    await insertChat("second");
    await insertOutcomes(1);
    await insertChat("third");
    await insertOutcomes(1);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });

  it("replays every renderable row in order without logging", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const replay = await page("ZZZZZZZZZZZZZZZZZZZZZZZZZZ");
    const ids = replay.map((event) => event.id);
    expect(ids.filter((id) => renderable.includes(id))).toEqual(renderable);
    expect(ids.some((id) => internal.includes(id))).toBe(false);
    expect(errors).not.toHaveBeenCalled();
  });

  it("keeps the page boundary exact when the cursor sits next to an internal row", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const [first, second, third] = renderable;
    const lastInternal = internal.at(-1);
    if (!first || !second || !third || !lastInternal) throw new Error("fixture missing");

    // Cursor on the newest internal row: everything renderable below it.
    expect((await page(lastInternal)).map((event) => event.id)).toEqual([first, second, third]);
    // Cursor on a renderable row with an internal row right below it.
    expect((await page(third)).map((event) => event.id)).toEqual([first, second]);
    expect((await page(second)).map((event) => event.id)).toEqual([first]);
    expect(errors).not.toHaveBeenCalled();
  });
});

describe("events.before skips a personal-access-token agent's rows on its own task", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
  });

  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });

  it("pages journal rows independently of agent source", async () => {
    const scaffold = await scaffoldTask(db, {
      taskNumber: 996,
      taskSlug: "client-mcp-replay",
      withWorker: true,
    });
    if (!scaffold.worker) throw new Error("worker missing");
    await db.update(agents).set({ source: "client_mcp" }).where(eq(agents.id, scaffold.worker.id));
    const base = Date.now() + 60_000;
    const toolCall = (id: string, agentId: number) => ({
      id,
      taskId: scaffold.taskId,
      agentId,
      eventType: "McpToolCall",
      source: "agent" as const,
      payload: { type: "McpToolCall" as const, tool: "list_tasks", args: "{}" },
    });
    const managerCall = ulid(base);
    const patCall = ulid(base + 1);
    await db
      .insert(events)
      .values([
        toolCall(managerCall, scaffold.coordinator.id),
        toolCall(patCall, scaffold.worker.id),
      ]);

    const caller = taskRouter.createCaller({
      db,
      session: { user: { id: scaffold.userId }, session: {} },
    } as never);
    const replay = await caller.loadPreviousSession({
      projectId: scaffold.projectId,
      taskId: scaffold.taskId,
      beforeEventId: "ZZZZZZZZZZZZZZZZZZZZZZZZZZ",
      verbose: true,
    });
    const ids = replay.map((event) => event.id);
    expect(ids).toContain(managerCall);
    expect(ids).toContain(patCall);
  });
});

// Catch-up keeps extra `working` rows for the live status fold; a previous
// session never feeds that fold, so its page keeps only the newest per agent
// and the 2000-row cap stays spent on the transcript.
describe("events.before keeps only the newest working state per agent", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
  });

  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });

  it("collapses tool and bare working rows to the newest", async () => {
    const scaffold = await scaffoldTask(db, { taskNumber: 997, taskSlug: "working-replay" });
    const agentId = scaffold.coordinator.id;
    const base = Date.now() + 60_000;
    const working = (seq: number, activity?: { type: "tool_call"; detail: string }) => ({
      id: ulid(base + seq),
      taskId: scaffold.taskId,
      agentId,
      eventType: "AgentStateChanged",
      source: "runtime" as const,
      payload: {
        type: "AgentStateChanged" as const,
        agentId: String(agentId),
        executionGeneration: 0,
        state: { newState: "working" as const, ...(activity ? { activity } : {}) },
      },
    });
    const rows = [
      working(0, { type: "tool_call", detail: "Bash" }),
      working(1),
      working(2, { type: "tool_call", detail: "Read" }),
      working(3),
      working(4),
    ];
    await db.insert(events).values(rows);

    const caller = taskRouter.createCaller({
      db,
      session: { user: { id: scaffold.userId }, session: {} },
    } as never);
    const replay = await caller.loadPreviousSession({
      projectId: scaffold.projectId,
      taskId: scaffold.taskId,
      beforeEventId: "ZZZZZZZZZZZZZZZZZZZZZZZZZZ",
      verbose: true,
    });
    const ids = replay.filter((e) => e.eventType === "AgentStateChanged").map((e) => e.id);
    expect(ids).toEqual([rows[4]?.id]);
  });
});
