import { describe, expect, it, beforeEach } from "vitest";
import {
  formatAgentWire,
  formatProjectWire,
  formatUserWire,
  parseAgentWire,
  parseProjectWire,
  parseUserWire,
} from "@/server/ids/wire";
import { agents } from "@/server/db/schema";
import { resolveTaskAgentIdFromHandle } from "@/server/engine/agent-handles";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";

describe("wire", () => {
  describe("wire ids", () => {
    it("round-trips project slug", () => {
      const w = formatProjectWire("my-app");
      expect(w).toBe("project_my-app");
      expect(parseProjectWire(w)).toBe("my-app");
    });

    it("round-trips agent wire name (identity)", () => {
      const w = formatAgentWire("coordinator");
      expect(w).toBe("coordinator");
      expect(parseAgentWire(w)).toBe("coordinator");

      const w2 = formatAgentWire("ts");
      expect(w2).toBe("ts");
      expect(parseAgentWire(w2)).toBe("ts");

      const w3 = formatAgentWire("test_2");
      expect(w3).toBe("test_2");
      expect(parseAgentWire(w3)).toBe("test_2");
    });

    it("round-trips user handle", () => {
      const w = formatUserWire("alice");
      expect(w).toBe("user_alice");
      expect(parseUserWire(w)).toBe("alice");
    });

    it("rejects invalid agent wire names", () => {
      expect(parseAgentWire("")).toBeNull();
      expect(parseAgentWire("Agent")).toBeNull(); // uppercase
      expect(parseAgentWire("1agent")).toBeNull(); // starts with digit
      expect(parseAgentWire("a".repeat(65))).toBeNull(); // too long
      expect(parseAgentWire("code-review")).toBeNull(); // hyphens not allowed
      expect(parseAgentWire("agent_47")).toBeNull(); // old numeric agent_<n> format
      expect(parseAgentWire("agent_1")).toBeNull(); // old numeric agent_<n> format
    });

    it("accepts valid underscore wire names", () => {
      expect(parseAgentWire("ts_worker")).toBe("ts_worker"); // underscores OK
      expect(parseAgentWire("test_2")).toBe("test_2"); // digits after underscore OK
      expect(parseAgentWire("code_review")).toBe("code_review"); // multi-word underscore
    });

    it("rejects invalid wire", () => {
      expect(parseProjectWire("task_1")).toBeNull();
    });
  });
});

describe("wire-name-tools", () => {
  beforeEach(() => {
    process.env.VITEST = "true";
  });

  describe("MCP tools with wire_name inputs", () => {
    it("parseAgentWire accepts valid wire_names", () => {
      // Test that parseAgentWire accepts wire_name format
      expect(parseAgentWire("coordinator")).toBe("coordinator");
      expect(parseAgentWire("ts")).toBe("ts");
      expect(parseAgentWire("test_2")).toBe("test_2");
      expect(parseAgentWire("code_review_specialist")).toBe("code_review_specialist");
    });

    it("parseAgentWire rejects old agent_<n> format", () => {
      // Old format with agent_ prefix should be rejected
      expect(parseAgentWire("agent_47")).toBeNull();
      expect(parseAgentWire("agent_1")).toBeNull();
    });

    it("parseAgentWire rejects hyphens", () => {
      // Hyphens should be rejected - only underscores allowed
      expect(parseAgentWire("code-review")).toBeNull();
    });

    it("parseAgentWire rejects invalid characters", () => {
      // Invalid characters or patterns
      expect(parseAgentWire("")).toBeNull();
      expect(parseAgentWire("123start")).toBeNull(); // starts with digit
      expect(parseAgentWire("TestCase")).toBeNull(); // uppercase
      expect(parseAgentWire("test!special")).toBeNull(); // special chars
    });
  });
});

describe("agent-handle-resolution", () => {
  /**
   * `resolveTaskAgentIdFromHandle` — what an agent is allowed to type as
   * `agent_id`.
   *
   * The strict wire form is not the only handle an agent holds: prompts address
   * colleagues by ROLE name with an `@` (`@coordinator-solo`), and the wire name
   * (`coordinator`) only ever appears in brackets on the colleagues line. A
   * validator that reached for the handle its own prompt used got
   * `invalid agent_id` with no hint of what to write instead.
   */

  beforeEach(() => {
    process.env.VITEST = "true";
  });

  describe("resolveTaskAgentIdFromHandle", () => {
    it("accepts the wire name, an @-prefixed wire name, and the role name either way", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const workerId = s.worker?.id;
        if (workerId === undefined) throw new Error("scaffold worker missing");

        // `worker` is the wire name; `dev` is its role name.
        for (const handle of ["worker", "@worker", " worker ", "dev", "@dev"]) {
          await expect(resolveTaskAgentIdFromHandle(db, s.taskId, handle)).resolves.toBe(workerId);
        }
        await expect(resolveTaskAgentIdFromHandle(db, s.taskId, "@coordinator")).resolves.toBe(
          s.coordinator.id,
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("names the task's valid wires when nothing resolves", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        // A hyphen is exactly what killed `@coordinator-solo`: it is neither a
        // legal wire name nor a role on this task, so the error has to teach.
        await expect(
          resolveTaskAgentIdFromHandle(db, s.taskId, "coordinator-solo"),
        ).rejects.toThrow(/valid agent_id values are: coordinator, worker/);
        await expect(resolveTaskAgentIdFromHandle(db, s.taskId, "@")).rejects.toThrow(
          /agent_id is empty/,
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("refuses a role name held by more than one agent rather than picking one", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        await db.insert(agents).values({
          taskId: s.taskId,
          roleId: s.workerRoleId,
          state: "idle",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/w3",
          branchName: "b3",
          wireName: "worker_2",
          instanceIndex: 2,
        });

        await expect(resolveTaskAgentIdFromHandle(db, s.taskId, "dev")).rejects.toThrow(
          /role held by 2 agents/,
        );
        // The exact wire names still resolve — ambiguity is about the role only.
        await expect(resolveTaskAgentIdFromHandle(db, s.taskId, "worker_2")).resolves.toBeTypeOf(
          "number",
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("does not reach an agent on another task", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const mine = await scaffoldTask(db, { taskNumber: 1, taskSlug: "task-1" });
        const other = await scaffoldTask(db, { taskNumber: 2, taskSlug: "task-2" });
        const otherWire = other.worker?.wireName;
        if (otherWire === undefined) throw new Error("scaffold worker missing");

        // Same wire string, different task: it must resolve to MY agent, never
        // the other task's row.
        await expect(resolveTaskAgentIdFromHandle(db, mine.taskId, otherWire)).resolves.toBe(
          mine.worker?.id,
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});
