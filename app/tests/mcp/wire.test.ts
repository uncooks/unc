import { describe, expect, it, beforeEach } from "vitest";
import {
  formatAgentWire,
  formatProjectWire,
  formatUserWire,
  nextFreeRoleWire,
  parseAgentWire,
  parseProjectWire,
  parseUserWire,
  roleAgentWireName,
  roleSlug,
} from "@/server/ids/wire";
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

  describe("role agent wire names", () => {
    it("names a role's first agent by the bare slug and later ones <slug>_<n>", () => {
      expect(roleSlug("Code Review")).toBe("code_review");
      expect(roleSlug("-Backend-Dev-")).toBe("backend_dev");
      expect(roleAgentWireName("dev", 1)).toBe("dev");
      expect(roleAgentWireName("dev", 2)).toBe("dev_2");
      expect(nextFreeRoleWire("dev", [])).toBe("dev");
      expect(nextFreeRoleWire("dev", ["coordinator", "dev", "dev_2"])).toBe("dev_3");
    });
  });
});

describe("agent-handle-resolution", () => {
  /**
   * `resolveTaskAgentIdFromHandle` — what an agent is allowed to type as
   * `agent_id`: a wire name on the task, optionally `@`-prefixed. Role names
   * are not handles.
   */

  beforeEach(() => {
    process.env.VITEST = "true";
  });

  describe("resolveTaskAgentIdFromHandle", () => {
    it("accepts the wire name and an @-prefixed wire name", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const workerId = s.worker?.id;
        if (workerId === undefined) throw new Error("scaffold worker missing");

        for (const handle of ["worker", "@worker", " worker "]) {
          await expect(resolveTaskAgentIdFromHandle(db, s.taskId, handle)).resolves.toBe(workerId);
        }
        await expect(resolveTaskAgentIdFromHandle(db, s.taskId, "@coordinator")).resolves.toBe(
          s.coordinator.id,
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("refuses a role name, listing the task's wires", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        // `worker` is the wire name; `dev` is its role name.
        for (const handle of ["dev", "@dev"]) {
          await expect(resolveTaskAgentIdFromHandle(db, s.taskId, handle)).rejects.toThrow(
            /no agent "dev" on this task — valid agent_id values are: coordinator, worker/,
          );
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("names the task's valid wires when nothing resolves", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        // Not a legal wire name: the error has to teach.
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
