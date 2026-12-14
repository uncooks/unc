import { describe, expect, it } from "vitest";
import { ulid } from "ulid";
import type { ControlEvent } from "@/server/db/json-types";
import { events } from "@/server/db/schema";
import { loadZeroResultQueries } from "@/server/engine/memory/dream-metrics";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import type { TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";

async function insertMcpEvent(
  db: TestDb,
  opts: {
    taskId: string;
    agentId: number | null;
    createdAt: Date;
    payload: ControlEvent;
  },
): Promise<void> {
  await db.insert(events).values({
    id: ulid(),
    taskId: opts.taskId,
    agentId: opts.agentId,
    eventType: "McpToolCall",
    source: "agent",
    payload: opts.payload,
    createdAt: opts.createdAt,
  });
}

function searchPayload(query: string, resultSeqs: number[]): ControlEvent {
  return {
    type: "McpToolCall",
    tool: "memory_search",
    args: JSON.stringify({ query }),
    resultSeqs,
  };
}

describe("loadZeroResultQueries", () => {
  it("returns zero-result query strings for the worker scope (taskId, agentId)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      const workerId = scaffold.worker?.id;
      if (!workerId) throw new Error("scaffold did not produce a worker");
      const coordId = scaffold.coordinator.id;

      const t0 = new Date("2026-01-01T00:00:00Z");
      const t1 = new Date("2026-01-01T00:01:00Z");
      const t2 = new Date("2026-01-01T00:02:00Z");
      const cutoff = new Date("2026-01-01T00:05:00Z");

      // Worker zero-result — should be included.
      await insertMcpEvent(db, {
        taskId: scaffold.taskId,
        agentId: workerId,
        createdAt: t0,
        payload: searchPayload("worker missed term", []),
      });
      // Worker hit — should be excluded.
      await insertMcpEvent(db, {
        taskId: scaffold.taskId,
        agentId: workerId,
        createdAt: t1,
        payload: searchPayload("worker found term", [42]),
      });
      // Coordinator zero-result — should be excluded by the agentId filter.
      await insertMcpEvent(db, {
        taskId: scaffold.taskId,
        agentId: coordId,
        createdAt: t2,
        payload: searchPayload("coord missed term", []),
      });

      const queries = await loadZeroResultQueries(db, {
        taskId: scaffold.taskId,
        agentId: workerId,
        before: cutoff,
      });
      expect(queries).toEqual(["worker missed term"]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns task-wide zero-result queries when agentId is omitted (coordinator scope)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      const workerId = scaffold.worker?.id;
      if (!workerId) throw new Error("scaffold did not produce a worker");
      const coordId = scaffold.coordinator.id;
      const cutoff = new Date("2026-01-01T00:05:00Z");

      await insertMcpEvent(db, {
        taskId: scaffold.taskId,
        agentId: workerId,
        createdAt: new Date("2026-01-01T00:00:00Z"),
        payload: searchPayload("worker missed", []),
      });
      await insertMcpEvent(db, {
        taskId: scaffold.taskId,
        agentId: coordId,
        createdAt: new Date("2026-01-01T00:01:00Z"),
        payload: searchPayload("coord missed", []),
      });

      const queries = await loadZeroResultQueries(db, {
        taskId: scaffold.taskId,
        before: cutoff,
      });
      expect(queries).toEqual(["worker missed", "coord missed"]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("excludes events at or after the cutoff timestamp", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      const coordId = scaffold.coordinator.id;
      const cutoff = new Date("2026-01-01T00:05:00Z");

      await insertMcpEvent(db, {
        taskId: scaffold.taskId,
        agentId: coordId,
        createdAt: new Date("2026-01-01T00:04:59Z"),
        payload: searchPayload("before cutoff", []),
      });
      await insertMcpEvent(db, {
        taskId: scaffold.taskId,
        agentId: coordId,
        createdAt: cutoff, // at cutoff — excluded by `<`
        payload: searchPayload("at cutoff", []),
      });
      await insertMcpEvent(db, {
        taskId: scaffold.taskId,
        agentId: coordId,
        createdAt: new Date("2026-01-01T00:06:00Z"),
        payload: searchPayload("after cutoff", []),
      });

      const queries = await loadZeroResultQueries(db, {
        taskId: scaffold.taskId,
        before: cutoff,
      });
      expect(queries).toEqual(["before cutoff"]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("dedupes repeated queries preserving first-seen order", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      const coordId = scaffold.coordinator.id;
      const cutoff = new Date("2026-01-01T00:05:00Z");

      await insertMcpEvent(db, {
        taskId: scaffold.taskId,
        agentId: coordId,
        createdAt: new Date("2026-01-01T00:00:00Z"),
        payload: searchPayload("duplicate query", []),
      });
      await insertMcpEvent(db, {
        taskId: scaffold.taskId,
        agentId: coordId,
        createdAt: new Date("2026-01-01T00:01:00Z"),
        payload: searchPayload("unique query", []),
      });
      await insertMcpEvent(db, {
        taskId: scaffold.taskId,
        agentId: coordId,
        createdAt: new Date("2026-01-01T00:02:00Z"),
        payload: searchPayload("duplicate query", []),
      });

      const queries = await loadZeroResultQueries(db, {
        taskId: scaffold.taskId,
        before: cutoff,
      });
      expect(queries).toEqual(["duplicate query", "unique query"]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("drops kind-only searches that lack a query string", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      const coordId = scaffold.coordinator.id;
      const cutoff = new Date("2026-01-01T00:05:00Z");

      // kind-only memory_search with no `query` field — should be skipped.
      await insertMcpEvent(db, {
        taskId: scaffold.taskId,
        agentId: coordId,
        createdAt: new Date("2026-01-01T00:00:00Z"),
        payload: {
          type: "McpToolCall",
          tool: "memory_search",
          args: JSON.stringify({ kind: "entity" }),
          resultSeqs: [],
        },
      });
      await insertMcpEvent(db, {
        taskId: scaffold.taskId,
        agentId: coordId,
        createdAt: new Date("2026-01-01T00:01:00Z"),
        payload: searchPayload("real query", []),
      });

      const queries = await loadZeroResultQueries(db, {
        taskId: scaffold.taskId,
        before: cutoff,
      });
      expect(queries).toEqual(["real query"]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("ignores memory_search events that lack the resultSeqs field (pre-migration)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      const coordId = scaffold.coordinator.id;
      const cutoff = new Date("2026-01-01T00:05:00Z");

      // Pre-migration shape — `memory_search` event without `resultSeqs`. Must
      // not be retroactively counted as zero-result.
      await insertMcpEvent(db, {
        taskId: scaffold.taskId,
        agentId: coordId,
        createdAt: new Date("2026-01-01T00:00:00Z"),
        payload: {
          type: "McpToolCall",
          tool: "memory_search",
          args: JSON.stringify({ query: "legacy query" }),
        },
      });
      // A modern zero-result event so we know the loader is working.
      await insertMcpEvent(db, {
        taskId: scaffold.taskId,
        agentId: coordId,
        createdAt: new Date("2026-01-01T00:01:00Z"),
        payload: searchPayload("modern query", []),
      });

      const queries = await loadZeroResultQueries(db, {
        taskId: scaffold.taskId,
        before: cutoff,
      });
      expect(queries).toEqual(["modern query"]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("ignores non-memory_search McpToolCall events", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      const coordId = scaffold.coordinator.id;
      const cutoff = new Date("2026-01-01T00:05:00Z");

      await insertMcpEvent(db, {
        taskId: scaffold.taskId,
        agentId: coordId,
        createdAt: new Date("2026-01-01T00:00:00Z"),
        payload: {
          type: "McpToolCall",
          tool: "get_memory",
          args: JSON.stringify({ id: 1 }),
        },
      });

      const queries = await loadZeroResultQueries(db, {
        taskId: scaffold.taskId,
        before: cutoff,
      });
      expect(queries).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
