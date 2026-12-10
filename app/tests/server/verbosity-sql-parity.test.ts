import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { and, asc, eq, inArray } from "drizzle-orm";
import { ulid } from "ulid";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { events } from "@/server/db/schema";
import { verbosityWhere } from "@/server/ui/verbosity-sql";
import {
  EVENT_VERBOSITY,
  isVisibleAtVerbosity,
  CONCISE_KEPT_MCP_TOOLS,
  type ChatVerbosity,
} from "@/lib/transcript-verbosity";
import { SYSTEM_INPUT_CLASS } from "@/lib/system-input-kinds";

import { systemInputKindEnum } from "@/lib/ui-event-wire";

/**
 * The anti-drift test.
 *
 * The concise filter exists twice — once as JS (`isVisibleAtVerbosity`, for the
 * live hub fan-out) and once as SQL (`verbosityWhere`, for catch-up and
 * replay). Both derive from the same constants, but "derive from the same
 * constants" is a claim about code, not about Postgres: `NOT IN` over a NULL
 * jsonb extraction, a type mismatch, an operator-precedence slip — any of those
 * makes the two disagree while both still compile.
 *
 * So: seed one row per event type, per `SystemInputKind` and per allowlisted
 * tool, then assert the SQL result set equals the JS-kept set exactly, in both
 * modes. Any divergence shows up as a named row in the diff.
 */

interface SeedRow {
  id: string;
  eventType: string;
  payloadKind: string | null | undefined;
  tool: string | null;
}

describe("verbosityWhere ⟷ isVisibleAtVerbosity parity", () => {
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let db: TestDb;
  let taskId: string;
  let seeded: SeedRow[];

  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
    const s = await scaffoldTask(db);
    taskId = s.taskId;

    const rows: SeedRow[] = [];
    let seq = 1;
    const push = (eventType: string, payload: Record<string, string | null>) => {
      rows.push({
        id: ulid(seq++),
        eventType,
        payloadKind: payload.kind,
        tool: payload.tool ?? null,
      });
    };

    // One row per event type. `SystemInput` and `McpToolCall` get a payload
    // that would NOT be kept, so the per-row cases below carry the keep side.
    for (const eventType of Object.keys(EVENT_VERBOSITY)) {
      if (eventType === "SystemInput") {
        push(eventType, { kind: "worker_exited" });
      } else if (eventType === "McpToolCall") {
        push(eventType, { tool: "get_memory" });
      } else {
        push(eventType, {});
      }
    }
    // Every SystemInput kind, keep side and drop side alike.
    for (const kind of Object.keys(SYSTEM_INPUT_CLASS)) {
      push("SystemInput", { kind });
    }
    // A SystemInput with no kind at all — the shape the schema says cannot
    // exist, where a naive `NOT IN` silently drops the row.
    push("SystemInput", {});
    push("SystemInput", { kind: null });
    push("SystemInput", { kind: "unknown_retired_kind" });
    // Every allowlisted tool, plus a few that must not survive.
    for (const tool of CONCISE_KEPT_MCP_TOOLS) {
      push("McpToolCall", { tool });
    }
    for (const tool of ["get_memory", "memory_search", "list_tasks", "get_todo"]) {
      push("McpToolCall", { tool });
    }
    // An McpToolCall with no tool key — `payload->>'tool'` is NULL.
    push("McpToolCall", {});
    // An event type this build does not know about (rollback / future row).
    push("SomeFutureEventType", {});

    await db.insert(events).values(
      rows.map((r) => ({
        id: r.id,
        taskId,
        agentId: null,
        eventType: r.eventType,
        source: "system" as const,
        payload: {
          type: r.eventType,
          ...(r.payloadKind !== undefined ? { kind: r.payloadKind } : {}),
          ...(r.tool !== null ? { tool: r.tool } : {}),
        } as never,
      })),
    );
    seeded = rows;
  });

  afterEach(async () => {
    await destroyTestDatabase(pglite);
  });

  async function sqlKept(verbosity: ChatVerbosity): Promise<Set<string>> {
    const visible = verbosityWhere(verbosity);
    const rows = await db
      .select({ id: events.id })
      .from(events)
      .where(
        and(
          eq(events.taskId, taskId),
          inArray(
            events.id,
            seeded.map((row) => row.id),
          ),
          ...(visible ? [visible] : []),
        ),
      )
      .orderBy(asc(events.id));
    return new Set(rows.map((r) => r.id));
  }

  function jsKept(verbosity: ChatVerbosity): Set<string> {
    return new Set(seeded.filter((r) => isVisibleAtVerbosity(r, verbosity)).map((r) => r.id));
  }

  /** Ids back to a human-readable identity, so a failure names the row. */
  function describeIds(ids: Set<string>): string[] {
    return seeded
      .filter((r) => ids.has(r.id))
      .map(
        (r) =>
          `${r.eventType}${r.payloadKind ? `:${r.payloadKind}` : ""}${r.tool ? `:${r.tool}` : ""}`,
      )
      .sort();
  }

  for (const verbosity of ["verbose", "concise"] as const) {
    it(`agrees row for row in ${verbosity} mode`, async () => {
      const fromSql = await sqlKept(verbosity);
      const fromJs = jsKept(verbosity);
      expect(describeIds(fromSql)).toEqual(describeIds(fromJs));
    });
  }

  it.each(["verbose", "concise"] as const)(
    "hides missing, null and unknown input kinds in %s",
    async (verbosity) => {
      const fromSql = await sqlKept(verbosity);
      const invalid = seeded.filter(
        (r) =>
          r.eventType === "SystemInput" &&
          (r.payloadKind == null || r.payloadKind === "unknown_retired_kind"),
      );
      expect(invalid.map((r) => r.payloadKind)).toEqual([undefined, null, "unknown_retired_kind"]);
      for (const row of invalid) {
        expect(fromSql.has(row.id)).toBe(false);
        expect(isVisibleAtVerbosity(row, verbosity)).toBe(false);
      }
      if (verbosity === "verbose") expect(fromSql.size).toBe(seeded.length - invalid.length);
    },
  );

  it.each(["concise", "verbose"] as const)(
    "keeps stdio exit diagnostics in %s live and replay filters",
    async (verbosity) => {
      expect(EVENT_VERBOSITY.McpStdioExited).toBe("always");
      const row = seeded.find((r) => r.eventType === "McpStdioExited");
      expect(row).toBeDefined();
      if (!row) throw new Error("missing stdio exit seed");
      expect((await sqlKept(verbosity)).has(row.id)).toBe(true);
      expect(isVisibleAtVerbosity(row, verbosity)).toBe(true);
    },
  );

  it("drops strictly fewer rows in verbose than in concise", async () => {
    const verbose = await sqlKept("verbose");
    const concise = await sqlKept("concise");
    expect(concise.size).toBeLessThan(verbose.size);
    for (const id of concise) expect(verbose.has(id)).toBe(true);
  });

  it("keeps an unknown event type rather than silently hiding it", async () => {
    const concise = await sqlKept("concise");
    const unknown = seeded.find((r) => r.eventType === "SomeFutureEventType");
    expect(unknown && concise.has(unknown.id)).toBe(true);
  });

  it("keeps the SubagentMessage drawer trigger in concise live and replay filters", async () => {
    const concise = await sqlKept("concise");
    const subagent = seeded.find((r) => r.eventType === "SubagentMessage");
    expect(subagent, "no SubagentMessage seed row").toBeDefined();
    expect(subagent && concise.has(subagent.id)).toBe(true);
    expect(isVisibleAtVerbosity({ eventType: "SubagentMessage" }, "concise")).toBe(true);
  });

  it("keeps exactly the comms SystemInput kinds in concise", async () => {
    const concise = await sqlKept("concise");
    for (const [kind, klass] of Object.entries(SYSTEM_INPUT_CLASS)) {
      const row = seeded.find((r) => r.eventType === "SystemInput" && r.payloadKind === kind);
      expect(row, `no seed row for ${kind}`).toBeDefined();
      expect(concise.has(row?.id ?? ""), `${kind} (${klass})`).toBe(klass === "comms");
    }
  });

  it.each([
    ["a routed integration delivery", "SystemInput", "integration_delivery", true],
    ["the pre-push hook notice", "PrePushHookStarted", undefined, false],
  ] as const)(
    "applies concise visibility to %s and keeps it in verbose",
    async (_label, eventType, kind, visible) => {
      const row = seeded.find((r) => r.eventType === eventType && r.payloadKind === kind);
      expect(row, `no seed row for ${eventType}`).toBeDefined();
      if (!row) throw new Error("missing seed");
      expect((await sqlKept("concise")).has(row.id)).toBe(visible);
      expect((await sqlKept("verbose")).has(row.id)).toBe(true);
      expect(isVisibleAtVerbosity(row, "concise")).toBe(visible);
      expect(isVisibleAtVerbosity(row, "verbose")).toBe(true);
    },
  );

  it("keeps exactly the allowlisted MCP tools in concise", async () => {
    const concise = await sqlKept("concise");
    for (const row of seeded) {
      if (row.eventType !== "McpToolCall") continue;
      const expected = row.tool != null && CONCISE_KEPT_MCP_TOOLS.has(row.tool);
      expect(concise.has(row.id), `tool=${row.tool ?? "(none)"}`).toBe(expected);
    }
  });

  it("classifies review_notice as lifecycle, not noise, and keeps it in verbose", async () => {
    const verbose = await sqlKept("verbose");
    const row = seeded.find(
      (r) => r.eventType === "SystemInput" && r.payloadKind === "review_notice",
    );
    expect(row && verbose.has(row.id)).toBe(true);
    expect(SYSTEM_INPUT_CLASS.review_notice satisfies string).toBe("lifecycle");
  });
});

describe("SystemInput classification is exhaustive", () => {
  it("classifies every kind the wire accepts", () => {
    // The `satisfies Record<SystemInputKind, …>` in `system-input-kinds.ts`
    // enforces this at compile time; asserted here so the intent survives a
    // refactor that loosens the type.
    const classified = Object.keys(SYSTEM_INPUT_CLASS) as (keyof typeof SYSTEM_INPUT_CLASS)[];
    expect([...classified].sort()).toEqual([...systemInputKindEnum.options].sort());
    expect(classified.length).toBeGreaterThan(20);
    for (const kind of classified) {
      expect(["comms", "lifecycle", "noise"]).toContain(SYSTEM_INPUT_CLASS[kind]);
    }
  });
});
