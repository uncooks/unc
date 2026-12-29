import { attachFixtureRepository } from "../helpers/fixtures";
import { updateTaskPolicy } from "../helpers/fixtures";
import { seedProjectGitToken } from "../helpers/secrets";
/* eslint-disable @typescript-eslint/no-restricted-types */
import { describe, expect, it } from "vitest";
import { and, desc, eq } from "drizzle-orm";
import { ulid } from "ulid";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  events,
  memories,
  memoryCalls,
  memoryChangelog,
  memoryStages,
  memoryKinds,
  projectLinks,
  projects,
  tasks,
  taskStates,
  MEMORY_VISIBILITY_ALL,
} from "@/server/db/schema";
import { registerMemoryChangelogTool, registerMemoryTools } from "@/server/mcp/tools/memory";
import { okJson, errText, registerMcpTools } from "@/server/mcp/register-tools";
import { McpToolError } from "@/server/engine/delivery";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { must } from "../helpers/assert";
import { z } from "zod";
import { uiEventWireFromRow } from "@/server/ui/event-wire";
import { analyzeTaskMemoryHeads, publishTaskMemoryHeads } from "@/server/engine/memory/stage-apply";

interface Result {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}
type Handler = (input: Record<string, unknown>) => Promise<Result>;
function mockServer() {
  const handlers = new Map<string, Handler>();
  const server = {
    registerTool(name: string, _config: object, handler: Handler) {
      handlers.set(name, handler);
      return {};
    },
  } as unknown as McpServer;
  return { handlers, server };
}
function runTool() {
  return async <T>(_name: string, _input: object, fn: () => Promise<T>) => {
    try {
      const value = await fn();
      if (
        typeof value === "object" &&
        value !== null &&
        (value as { _brand?: string })._brand === "__unc_plain_text__"
      ) {
        return {
          content: [{ type: "text" as const, text: (value as unknown as { text: string }).text }],
        };
      }
      if (
        typeof value === "object" &&
        value !== null &&
        (value as { _brand?: string })._brand === "__unc_with_meta__"
      ) {
        return okJson((value as unknown as { data: never }).data);
      }
      return okJson(value as never);
    } catch (e) {
      return errText(
        e instanceof McpToolError ? e.message : e instanceof Error ? e.message : "error",
      );
    }
  };
}
function json(r: Result): Record<string, unknown> {
  return JSON.parse(r.content[0]?.text ?? "{}") as Record<string, unknown>;
}

it("projects every memory read and changelog while writes remain host-scoped", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const s = await scaffoldTask(db, { withWorker: false });
    const targetId = ulid();
    await db.insert(projects).values({
      id: targetId,
      accountId: s.accountId,
      slug: "be",
    });
    await attachFixtureRepository(
      db,
      { accountId: s.accountId, projectId: targetId },
      { repoUrl: "https://github.com/x/be", defaultBranch: "main", forgeRepoId: "123" },
    );
    await seedProjectGitToken(db, { accountId: s.accountId, projectId: targetId, plaintext: "t" });
    await db.insert(projectLinks).values({
      id: ulid(),
      accountId: s.accountId,
      sourceProjectId: s.projectId,
      targetProjectId: targetId,
    });
    const hostKind = ulid(),
      targetKind = ulid();
    await db.insert(memoryKinds).values([
      { id: hostKind, projectId: s.projectId, name: "entity", description: "host kind" },
      { id: targetKind, projectId: targetId, name: "entity", description: "target kind" },
    ]);
    const hostMemory = ulid(),
      hostOnlyMemory = ulid(),
      targetMemory = ulid(),
      targetScoped = ulid();
    await db.insert(memories).values([
      {
        id: hostMemory,
        projectId: s.projectId,
        seq: 1,
        kindId: hostKind,
        description: "shared host secret",
        content: "host body",
        visibility: MEMORY_VISIBILITY_ALL,
      },

      {
        id: targetMemory,
        projectId: targetId,
        seq: 1,
        kindId: targetKind,
        description: "shared target public",
        content: "target body",
        visibility: MEMORY_VISIBILITY_ALL,
      },
    ]);
    await db.insert(memoryStages).values([
      {
        id: hostOnlyMemory,
        ownerTaskId: s.taskId,
        cycle: 1,
        op: "create",
        baseKind: "none",
        projectId: s.projectId,
        seq: 3,
        kindId: hostKind,
        description: "host-only working memory",
        content: "host-only body",
        visibility: MEMORY_VISIBILITY_ALL,
      },
      {
        id: targetScoped,
        ownerTaskId: s.taskId,
        cycle: 1,
        op: "create",
        baseKind: "none",
        projectId: targetId,
        seq: 2,
        kindId: targetKind,
        description: "target task private",
        content: "private",
        visibility: MEMORY_VISIBILITY_ALL,
      },
    ]);
    await db.insert(memoryChangelog).values([
      {
        id: ulid(),
        memoryId: hostMemory,
        taskId: s.taskId,
        action: "memory-updated",
        diff: null,
        rationale: "host",
        createdAt: new Date(),
      },
      {
        id: ulid(),
        memoryId: null,
        stageId: hostOnlyMemory,
        projectId: s.projectId,
        seq: 3,
        status: "pending",
        taskId: s.taskId,
        action: "memory-updated",
        diff: null,
        rationale: "host-only",
        createdAt: new Date(),
      },
      {
        id: ulid(),
        memoryId: targetMemory,
        taskId: null,
        action: "memory-updated",
        diff: null,
        rationale: "target",
        createdAt: new Date(),
      },
    ]);
    await updateTaskPolicy(db, s.taskId, { kind: "goal" });
    const session = buildMcpSession(s, "coordinator", {
      taskKind: "goal",
      isGoalie: true,
      scopeTaskId: s.taskId,
      scopeProjectId: targetId,
      goalEscalationTaskId: s.taskId,
    });
    const m = mockServer();
    registerMemoryTools(m.server, db, session, runTool());
    registerMemoryChangelogTool(m.server, db, session, runTool());

    const search = json(
      await must(
        m.handlers.get("memory_search"),
        "memory_search",
      )({ query: "shared", limit: 20, skip: 0 }),
    );
    expect((search.memories as { ref: string }[]).map((x) => x.ref)).toEqual([
      "be#1",
      `${s.projectSlug}#1`,
    ]);
    expect(
      (
        json(await must(m.handlers.get("list_memory_kinds"), "list_memory_kinds")({})).kinds as {
          project: string;
        }[]
      ).map((k) => k.project),
    ).toEqual(["be", s.projectSlug]);
    expect((await must(m.handlers.get("get_memory"), "get_memory")({ id: 1 })).isError).toBe(true);
    expect(
      (await must(m.handlers.get("get_memory"), "get_memory")({ id: 1, project: "" })).isError,
    ).toBe(true);
    expect(
      (
        await must(
          m.handlers.get("memory_search"),
          "memory_search",
        )({ project: "", limit: 20, skip: 0 })
      ).isError,
    ).toBe(true);
    expect(
      (await must(m.handlers.get("get_memory"), "get_memory")({ id: 1, project: "be" })).content[0]
        ?.text,
    ).toContain("target body");
    expect(
      (await must(m.handlers.get("get_memory"), "get_memory")({ id: 3, project: s.projectSlug }))
        .content[0]?.text,
    ).toContain("host-only body");
    expect(
      (await must(m.handlers.get("get_memory"), "get_memory")({ id: 2, project: "be" })).isError,
    ).toBe(true);
    expect(
      (await must(m.handlers.get("memory_changelog"), "memory_changelog")({ limit: 20 })).content[0]
        ?.text,
    ).toContain(`project: ${s.projectSlug}`);
    expect(
      (
        await must(
          m.handlers.get("memory_changelog"),
          "memory_changelog",
        )({ memoryId: 1, limit: 20 })
      ).isError,
    ).toBe(true);
    expect(
      (
        await must(
          m.handlers.get("memory_changelog"),
          "memory_changelog",
        )({ memoryId: 1, project: "", limit: 20 })
      ).isError,
    ).toBe(true);
    expect(
      (
        await must(
          m.handlers.get("memory_changelog"),
          "memory_changelog",
        )({ memoryId: 1, project: "be", limit: 20 })
      ).content[0]?.text,
    ).toContain("target");
    expect(
      (
        await must(
          m.handlers.get("memory_changelog"),
          "memory_changelog",
        )({ memoryId: 3, project: s.projectSlug, limit: 20 })
      ).content[0]?.text,
    ).toContain("host-only");

    // Mutation schemas have no selector and handlers remain pinned to session.projectId.
    const saveResult = json(
      await must(
        m.handlers.get("save_memory"),
        "save_memory",
      )({ kind: "entity", description: "host working note", content: "durable host note" }),
    );
    const saved = await db
      .select()
      .from(memoryStages)
      .where(eq(memoryStages.description, "host working note"));
    expect(saved[0]).toMatchObject({ projectId: s.projectId, ownerTaskId: s.taskId });
    expect(saveResult.ref).toBe(`${s.projectSlug}#${String(saveResult.id)}`);
    expect(
      (
        await must(
          m.handlers.get("get_memory"),
          "get_memory",
        )({ id: saveResult.id, project: s.projectSlug })
      ).content[0]?.text,
    ).toContain("durable host note");

    // The foreign-project head deliberately tests read isolation with a forged
    // owner/project pair. It is not a publishable host-task head.
    await db.delete(memoryStages).where(eq(memoryStages.id, targetScoped));
    // Settle private heads before a successful closure. This fixture exercises
    // project projection; repository authority for goal acceptance has its own lane.
    const lease = { renew: () => Promise.resolve() };
    const analysis = await analyzeTaskMemoryHeads(db, {
      ownerTaskId: s.taskId,
      destination: "shared",
      lease,
    });
    expect(analysis.conflicts).toEqual([]);
    expect(
      await publishTaskMemoryHeads(db, {
        ownerTaskId: s.taskId,
        destination: "shared",
        ...analysis,
        lease,
        assertOwner: () => Promise.resolve(),
      }),
    ).toEqual({ status: "applied" });
    await claimTaskCloseTransition(db, s.taskId, {
      status: "completed",
      cause: "agent",
      commandId: `complete-memory-scope:${s.taskId}`,
      ingress: "scheduler",
    });
    expect(
      (await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0],
    ).toMatchObject({ phase: "closed", outcome: "success" });
    expect((await db.select().from(memoryStages)).every((head) => head.status === "applied")).toBe(
      true,
    );
    expect(
      await db.select().from(memories).where(eq(memories.description, "host working note")),
    ).toEqual([expect.objectContaining({ projectId: s.projectId })]);
    // A successful task without an open owning goal writes directly to shared memory.
    const late = await must(
      m.handlers.get("save_memory"),
      "save_memory",
    )({
      kind: "entity",
      description: "late scoped note",
      content: "written after close",
    });
    expect(late.isError).toBeFalsy();
    expect(
      await db.select().from(memories).where(eq(memories.description, "late scoped note")),
    ).toEqual([expect.objectContaining({ projectId: s.projectId })]);
  } finally {
    await destroyTestDatabase(pglite);
  }
}, 60_000);

it("refuses a scoped memory create once the owner task is cancelled", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const s = await scaffoldTask(db, { withWorker: false });
    await updateTaskPolicy(db, s.taskId, { kind: "collab" });
    const session = buildMcpSession(s, "coordinator", {
      taskKind: "collab",
      scopeTaskId: s.taskId,
    });
    const m = mockServer();
    registerMemoryTools(m.server, db, session, runTool());
    await claimTaskCloseTransition(db, s.taskId, {
      status: "cancelled",
      cause: "user",
      commandId: `cancel-memory-scope:${s.taskId}`,
      ingress: "scheduler",
    });
    expect(
      (
        await must(
          m.handlers.get("save_memory"),
          "save_memory",
        )({ kind: "entity", description: "cancelled scoped note", content: "must not strand" })
      ).isError,
    ).toBe(true);
    expect(
      await db.select().from(memories).where(eq(memories.description, "cancelled scoped note")),
    ).toHaveLength(0);
  } finally {
    await destroyTestDatabase(pglite);
  }
}, 60_000);

it("keeps projected target task memory hidden from managers and inbound-link metadata", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const s = await scaffoldTask(db, { withWorker: false });
    const targetId = ulid();
    await db.insert(projects).values({
      id: targetId,
      accountId: s.accountId,
      slug: "be",
    });
    await attachFixtureRepository(
      db,
      { accountId: s.accountId, projectId: targetId },
      { repoUrl: "https://github.com/x/be", defaultBranch: "main", forgeRepoId: "123" },
    );
    await seedProjectGitToken(db, { accountId: s.accountId, projectId: targetId, plaintext: "t" });
    await db.insert(projectLinks).values({
      id: ulid(),
      accountId: s.accountId,
      sourceProjectId: s.projectId,
      targetProjectId: targetId,
    });
    const kindId = ulid(),
      globalId = ulid(),
      scopedId = ulid();
    await db
      .insert(memoryKinds)
      .values({ id: kindId, projectId: targetId, name: "entity", description: "entity" });
    await db.insert(memories).values([
      {
        id: globalId,
        projectId: targetId,
        seq: 1,
        kindId,
        description: "target global",
        content: "global",
      },
    ]);
    await db.insert(memoryStages).values([
      {
        id: scopedId,
        ownerTaskId: s.taskId,
        cycle: 1,
        op: "create",
        baseKind: "none",
        references: [{ seq: 1, label: null, position: 0 }],
        projectId: targetId,
        seq: 2,
        kindId,
        description: "target scoped",
        content: "memory://1",
      },
    ]);
    await db.insert(memoryChangelog).values({
      id: ulid(),
      memoryId: null,
      stageId: scopedId,
      projectId: targetId,
      seq: 2,
      status: "pending",
      taskId: s.taskId,
      action: "memory-created",
      diff: null,
      rationale: "private working memory",
      createdAt: new Date(),
    });
    const manager = buildMcpSession(s, "coordinator", {
      taskKind: "manager",
      scopeTaskId: null,
      scopeProjectId: targetId,
    });
    const m = mockServer();
    registerMemoryTools(m.server, db, manager, runTool());
    registerMemoryChangelogTool(m.server, db, manager, runTool());

    const global = await must(m.handlers.get("get_memory"), "get_memory")({ id: 1, project: "be" });
    expect(global.content[0]?.text).toContain("linked_by: NONE");
    expect(
      (await must(m.handlers.get("get_memory"), "get_memory")({ id: 2, project: "be" })).isError,
    ).toBe(true);
    expect(
      (
        await must(
          m.handlers.get("memory_changelog"),
          "memory_changelog",
        )({ memoryId: 2, project: "be", limit: 20 })
      ).isError,
    ).toBe(true);
  } finally {
    await destroyTestDatabase(pglite);
  }
}, 60_000);

it("pages a projected target-then-host union by the host default without gaps or duplicates", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const s = await scaffoldTask(db, { withWorker: false });
    const targetId = ulid();
    await db.insert(projects).values({
      id: targetId,
      accountId: s.accountId,
      slug: "be",
      // The linked target's own default must not size the host-owned agent's page.
      memorySettings: { search_maxResults: 2 },
    });
    await attachFixtureRepository(
      db,
      { accountId: s.accountId, projectId: targetId },
      {
        repoUrl: "https://github.com/x/be",
        defaultBranch: "main",
        forgeRepoId: "123",
      },
    );
    await seedProjectGitToken(db, { accountId: s.accountId, projectId: targetId, plaintext: "t" });
    await db
      .update(projects)
      .set({ memorySettings: { search_maxResults: 5 } })
      .where(eq(projects.id, s.projectId));
    await db.insert(projectLinks).values({
      id: ulid(),
      accountId: s.accountId,
      sourceProjectId: s.projectId,
      targetProjectId: targetId,
    });
    const hostKind = ulid(),
      targetKind = ulid();
    await db.insert(memoryKinds).values([
      { id: hostKind, projectId: s.projectId, name: "entity", description: "host kind" },
      { id: targetKind, projectId: targetId, name: "entity", description: "target kind" },
    ]);
    await db.insert(memories).values([
      ...Array.from({ length: 30 }, (_, index) => ({
        id: ulid(),
        projectId: targetId,
        seq: index + 1,
        kindId: targetKind,
        description: `target page row ${String(index + 1)}`,
        content: "target",
      })),
      ...Array.from({ length: 30 }, (_, index) => ({
        id: ulid(),
        projectId: s.projectId,
        seq: index + 1,
        kindId: hostKind,
        description: `host page row ${String(index + 1)}`,
        content: "host",
      })),
    ]);
    const session = buildMcpSession(s, "coordinator", {
      taskKind: "collab",
      scopeTaskId: s.taskId,
      scopeProjectId: targetId,
      goalEscalationTaskId: null,
    });
    const m = mockServer();
    registerMemoryTools(m.server, db, session, runTool());
    const search = async (input: { skip: number; limit?: number }) =>
      (
        json(await must(m.handlers.get("memory_search"), "memory_search")(input)).memories as {
          ref: string;
        }[]
      ).map((memory) => memory.ref);

    // No limit → the host's search_maxResults (5) sizes each page.
    const page1 = await search({ skip: 0 });
    const page2 = await search({ skip: 5 });
    expect(page1).toHaveLength(5);
    expect(page2).toHaveLength(5);
    const refs = [...page1, ...page2];
    expect(refs).toEqual(Array.from({ length: 10 }, (_, index) => `be#${String(index + 1)}`));
    expect(new Set(refs).size).toBe(refs.length);

    // An explicit limit is respected and the page straddles the target→host seam.
    const seam = await search({ skip: 25, limit: 10 });
    expect(seam).toEqual([
      ...Array.from({ length: 5 }, (_, index) => `be#${String(index + 26)}`),
      ...Array.from({ length: 5 }, (_, index) => `${s.projectSlug}#${String(index + 1)}`),
    ]);
  } finally {
    await destroyTestDatabase(pglite);
  }
}, 60_000);

describe("project selector validation", () => {
  it("refuses unlinked targets but permits host and every directly linked target", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const targetId = ulid(),
        thirdId = ulid();
      await db.insert(projects).values([
        {
          id: targetId,
          accountId: s.accountId,
          slug: "be",
        },
        {
          id: thirdId,
          accountId: s.accountId,
          slug: "billing",
        },
      ]);
      await attachFixtureRepository(
        db,
        { accountId: s.accountId, projectId: targetId },
        { repoUrl: "https://github.com/x/be", defaultBranch: "main", forgeRepoId: "123" },
      );
      await attachFixtureRepository(
        db,
        { accountId: s.accountId, projectId: thirdId },
        { repoUrl: "https://github.com/x/billing", defaultBranch: "main", forgeRepoId: "123" },
      );
      await seedProjectGitToken(db, {
        accountId: s.accountId,
        projectId: targetId,
        plaintext: "t",
      });
      await seedProjectGitToken(db, { accountId: s.accountId, projectId: thirdId, plaintext: "t" });
      const session = buildMcpSession(s, "coordinator");
      const m = mockServer();
      registerMemoryTools(m.server, db, session, runTool());
      const unknown = await must(
        m.handlers.get("memory_search"),
        "memory_search",
      )({ project: "missing", limit: 20, skip: 0 });
      const unlinked = await must(
        m.handlers.get("memory_search"),
        "memory_search",
      )({ project: "be", limit: 20, skip: 0 });
      expect(unknown.isError).toBe(true);
      expect(unlinked.content[0]?.text).toBe(unknown.content[0]?.text);
      await db.insert(projectLinks).values([
        {
          id: ulid(),
          accountId: s.accountId,
          sourceProjectId: s.projectId,
          targetProjectId: targetId,
        },
        {
          id: ulid(),
          accountId: s.accountId,
          sourceProjectId: s.projectId,
          targetProjectId: thirdId,
        },
      ]);
      const projected = buildMcpSession(s, "coordinator", { scopeProjectId: targetId });
      const p = mockServer();
      registerMemoryTools(p.server, db, projected, runTool());
      expect(
        (
          await must(
            p.handlers.get("memory_search"),
            "memory_search",
          )({ project: s.projectSlug, limit: 20, skip: 0 })
        ).isError,
      ).not.toBe(true);
      expect(
        (
          await must(
            p.handlers.get("memory_search"),
            "memory_search",
          )({ project: "be", limit: 20, skip: 0 })
        ).isError,
      ).not.toBe(true);
      // The old expectation rejected billing because this role defaults to be.
      // That treated an additive projection default as a sandbox: both targets
      // have direct host grants, so scoped and unscoped host sessions must have
      // the same explicit --project reach.
      const outsidePair = await must(
        p.handlers.get("memory_search"),
        "memory_search",
      )({ project: "billing", limit: 20, skip: 0 });
      expect(outsidePair.isError).not.toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

it("manager maintains shared memory while a regular runtime task writes its private head", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const s = await scaffoldTask(db, { withWorker: false });
    const [owner] = await db.select({ kind: tasks.kind }).from(tasks).where(eq(tasks.id, s.taskId));
    expect(owner?.kind).toBe("regular");
    const kindId = ulid(),
      memoryId = ulid();
    await db
      .insert(memoryKinds)
      .values({ id: kindId, projectId: s.projectId, name: "entity", description: "entity" });
    await db.insert(memories).values({
      id: memoryId,
      projectId: s.projectId,
      seq: 77,
      kindId,
      description: "scoped repair",
      content: "before",
    });
    const manager = buildMcpSession(s, "coordinator", {
      taskKind: "manager",
      scopeTaskId: null,
      scopeProjectId: null,
    });
    const m = mockServer();
    registerMemoryTools(m.server, db, manager, runTool());
    const regular = buildMcpSession(s, "coordinator", {
      taskKind: "regular",
      scopeTaskId: null,
      scopeProjectId: null,
    });
    const r = mockServer();
    registerMemoryTools(r.server, db, regular, runTool());

    expect(
      (
        await must(
          m.handlers.get("save_memory"),
          "save_memory",
        )({
          kind: "entity",
          description: "forged\nheading",
          content: "body",
        })
      ).isError,
    ).toBe(true);
    expect((await must(r.handlers.get("get_memory"), "get_memory")({ id: 77 })).isError).not.toBe(
      true,
    );
    expect(
      (
        await must(
          r.handlers.get("patch_memory"),
          "patch_memory",
        )({
          id: 77,
          version: "1",
          old_string: "before",
          new_string: "task-only",
          rationale: "private revision",
        })
      ).isError,
    ).not.toBe(true);
    expect((await db.select().from(memoryStages))[0]).toMatchObject({
      ownerTaskId: s.taskId,
      content: "task-only",
    });
    expect((await db.select().from(memories).where(eq(memories.id, memoryId)))[0]?.content).toBe(
      "before",
    );

    expect(
      (await must(m.handlers.get("get_memory"), "get_memory")({ id: 77 })).content[0]?.text,
    ).toContain("before");
    expect(
      (
        await must(
          m.handlers.get("update_memory"),
          "update_memory",
        )({ id: 77, version: "1", description: "forged\rheading", rationale: "reject injection" })
      ).isError,
    ).toBe(true);
    expect(
      (
        await must(
          m.handlers.get("update_memory"),
          "update_memory",
        )({ id: 77, version: "1", content: "after", rationale: "repair" })
      ).isError,
    ).not.toBe(true);
    expect((await db.select().from(memories).where(eq(memories.id, memoryId)))[0]?.content).toBe(
      "after",
    );
    expect(
      (
        await must(
          m.handlers.get("patch_memory"),
          "patch_memory",
        )({
          id: 77,
          version: "2",
          old_string: "after",
          new_string: "patched",
          rationale: "repair precisely",
        })
      ).isError,
    ).not.toBe(true);
    expect((await db.select().from(memories).where(eq(memories.id, memoryId)))[0]?.content).toBe(
      "patched",
    );
    expect(
      (await must(m.handlers.get("delete_memory"), "delete_memory")({ id: 77, version: "3" }))
        .isError,
    ).not.toBe(true);
    expect(await db.select().from(memories).where(eq(memories.id, memoryId))).toHaveLength(0);
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it("journals linked memory provenance on the real MCP tool journal", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const s = await scaffoldTask(db, { withWorker: false });
    const targetId = ulid();
    await db.insert(projects).values({
      id: targetId,
      accountId: s.accountId,
      slug: "be",
    });
    await attachFixtureRepository(
      db,
      { accountId: s.accountId, projectId: targetId },
      { repoUrl: "https://github.com/x/be", defaultBranch: "main", forgeRepoId: "123" },
    );
    await seedProjectGitToken(db, { accountId: s.accountId, projectId: targetId, plaintext: "t" });
    await db.insert(projectLinks).values({
      id: ulid(),
      accountId: s.accountId,
      sourceProjectId: s.projectId,
      targetProjectId: targetId,
    });
    const hostKind = ulid(),
      targetKind = ulid();
    await db.insert(memoryKinds).values([
      { id: hostKind, projectId: s.projectId, name: "entity", description: "host kind" },
      { id: targetKind, projectId: targetId, name: "entity", description: "target kind" },
    ]);
    const hostTwoId = ulid();
    await db.insert(memories).values([
      {
        id: ulid(),
        projectId: targetId,
        seq: 1,
        kindId: targetKind,
        description: "alpha target one",
        content: "target",
      },
      {
        id: ulid(),
        projectId: targetId,
        seq: 2,
        kindId: targetKind,
        description: "alpha target two",
        content: "target",
      },
      {
        id: ulid(),
        projectId: s.projectId,
        seq: 1,
        kindId: hostKind,
        description: "alpha host one",
        content: "host",
      },
      {
        id: hostTwoId,
        projectId: s.projectId,
        seq: 2,
        kindId: hostKind,
        description: "alpha host two",
        content: "host",
      },
    ]);
    // The task's staged edit of a shared memory: its hit carries the staged
    // description, and the same read marks it staged.
    const editStageId = ulid();
    const createStageId = ulid();
    await db.insert(memoryStages).values({
      id: editStageId,
      ownerTaskId: s.taskId,
      cycle: 1,
      op: "update",
      baseKind: "shared",
      baseVersion: 1,
      baseDescription: "alpha host two",
      baseContent: "host",
      baseKindId: hostKind,
      baseVisibility: MEMORY_VISIBILITY_ALL,
      projectId: s.projectId,
      seq: 2,
      memoryId: hostTwoId,
      kindId: hostKind,
      description: "alpha host two revised",
      content: "revised",
      visibility: MEMORY_VISIBILITY_ALL,
    });
    await db.insert(memoryStages).values({
      id: createStageId,
      ownerTaskId: s.taskId,
      cycle: 1,
      op: "create",
      baseKind: "none",
      projectId: s.projectId,
      seq: 5,
      kindId: hostKind,
      description: "alpha host staged",
      content: "staged",
      visibility: MEMORY_VISIBILITY_ALL,
    });

    type Handler = (
      input: Record<string, unknown>,
      extra: { requestId: string },
    ) => Promise<Result>;
    const register = async (
      session: ReturnType<typeof buildMcpSession>,
      dialect: "mem" | "todos" = "mem",
    ) => {
      const handlers = new Map<string, Handler>();
      const server = {
        registerTool(name: string, _config: object, handler: Handler) {
          handlers.set(name, handler);
          return {};
        },
      } as unknown as McpServer;
      await registerMcpTools(
        server,
        db,
        session,
        undefined,
        dialect === "mem" ? { client: "mem" } : { coordinationClient: "todos" },
      );
      let request = 0;
      return async (name: string, input: Record<string, unknown>) => {
        request += 1;
        const result = await must(handlers.get(name), name)(input, {
          requestId: `${name}-${String(request)}`,
        });
        expect(result.isError).toBeUndefined();
        lastText = result.content[0]?.text ?? "";
        const [row] = await db
          .select({ id: events.id, payload: events.payload })
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "McpToolCall")))
          .orderBy(desc(events.createdAt), desc(events.id))
          .limit(1);
        lastEventId = must(row, "journal row").id;
        return row?.payload as Record<string, unknown>;
      };
    };
    let lastEventId = "";
    let lastText = "";
    // The memory_calls rows of the latest journaled call, by project.
    const calls = async () =>
      (
        await db
          .select({
            projectId: memoryCalls.projectId,
            tool: memoryCalls.tool,
            memorySeq: memoryCalls.memorySeq,
            resultSeqs: memoryCalls.resultSeqs,
          })
          .from(memoryCalls)
          .where(eq(memoryCalls.eventId, lastEventId))
      ).sort((a, b) => (a.projectId === s.projectId ? -1 : b.projectId === s.projectId ? 1 : 0));

    const host = await register(buildMcpSession(s, "coordinator"));
    const read = (projectId: string, memorySeq: number, tool = "get_memory") => ({
      projectId,
      tool,
      memorySeq,
      resultSeqs: null,
    });
    const search = (projectId: string, resultSeqs: number[]) => ({
      projectId,
      tool: "memory_search",
      memorySeq: null,
      resultSeqs,
    });
    expect(await host("get_memory", { id: 1, project: "be" })).toMatchObject({
      entityRef: { kind: "memory", memoryId: 1, projectId: targetId },
    });
    expect(await calls()).toEqual([read(targetId, 1)]);
    const hostGet = await host("get_memory", { id: 1 });
    expect(hostGet.entityRef).toEqual({ kind: "memory", memoryId: 1 });
    expect(await calls()).toEqual([read(s.projectId, 1)]);
    const emptyLinked = await host("memory_search", { project: "be", query: "zzzunmatched" });
    expect(emptyLinked).toMatchObject({ resultSeqs: [], resultHits: [] });
    expect(await calls()).toEqual([search(targetId, [])]);
    expect(await host("memory_search", { project: "be", query: "alpha", limit: 20 })).toMatchObject(
      { resultSeqs: [1, 2] },
    );
    expect(await calls()).toEqual([search(targetId, [1, 2])]);
    const hostSearch = await host("memory_search", { query: "alpha", limit: 20 });
    expect(hostSearch.resultSeqs).toEqual(expect.arrayContaining([1, 5]));
    expect(hostSearch).not.toHaveProperty("resultHits");
    expect(hostSearch).not.toHaveProperty("targetProjectId");
    expect(await calls()).toEqual([search(s.projectId, hostSearch.resultSeqs as number[])]);
    expect(await host("memory_search", { query: "zzzunmatched" })).toMatchObject({
      resultSeqs: [],
    });
    expect(await calls()).toEqual([search(s.projectId, [])]);
    // The task-wide changelog lists the host task's entries whatever the
    // selector; a memory-specific one reads the project it found the memory in.
    await host("memory_changelog", { project: "be" });
    expect(await calls()).toEqual([
      { projectId: s.projectId, tool: "memory_changelog", memorySeq: null, resultSeqs: null },
    ]);
    await host("memory_changelog", { project: "be", memoryId: 1 });
    expect(await calls()).toEqual([
      { projectId: targetId, tool: "memory_changelog", memorySeq: null, resultSeqs: null },
    ]);

    const scoped = await register(
      buildMcpSession(s, "coordinator", {
        taskKind: "collab",
        scopeTaskId: s.taskId,
        scopeProjectId: targetId,
        goalEscalationTaskId: null,
      }),
    );
    const union = await scoped("memory_search", { query: "alpha", limit: 20 });
    const unionHits = union.resultHits as {
      projectId: string;
      seq: number;
      description: string;
      staged: boolean;
    }[];
    expect(unionHits.map((hit) => [hit.projectId, hit.seq])).toEqual(
      (union.resultSeqs as number[]).map((seq, index) => [unionHits[index]?.projectId, seq]),
    );
    expect(unionHits).toEqual(
      expect.arrayContaining([
        { projectId: targetId, seq: 1, description: "alpha target one", staged: false },
        { projectId: s.projectId, seq: 1, description: "alpha host one", staged: false },
        { projectId: s.projectId, seq: 5, description: "alpha host staged", staged: true },
        { projectId: s.projectId, seq: 2, description: "alpha host two revised", staged: true },
      ]),
    );
    // Persisted hits keep the previous build's strict shape, so an older
    // replica still projects the row; stage provenance rides beside them.
    const previousBuildHitSchema = z
      .object({
        projectId: z.string().min(1),
        seq: z.number().int().positive(),
        description: z.string(),
        staged: z.boolean(),
      })
      .strict();
    for (const hit of unionHits) expect(previousBuildHitSchema.safeParse(hit).success).toBe(true);
    const stageIds = union.resultHitStageIds as (string | null)[];
    expect(stageIds).toHaveLength(unionHits.length);
    const stageBySeq = new Map(
      unionHits.map((hit, index) => [`${hit.projectId}:${String(hit.seq)}`, stageIds[index]]),
    );
    expect(stageBySeq.get(`${s.projectId}:5`)).toBe(createStageId);
    expect(stageBySeq.get(`${s.projectId}:2`)).toBe(editStageId);
    expect(stageBySeq.get(`${s.projectId}:1`)).toBeNull();
    expect(stageBySeq.get(`${targetId}:1`)).toBeNull();
    // This build projects each staged hit's stage id onto the UI wire.
    const [unionRow] = await db
      .select()
      .from(events)
      .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "McpToolCall")))
      .orderBy(desc(events.createdAt), desc(events.id))
      .limit(1);
    const projected = uiEventWireFromRow(must(unionRow, "union row")).payload;
    if (projected.type !== "McpToolCall") throw new Error("expected McpToolCall");
    expect(projected).not.toHaveProperty("resultHitStageIds");
    expect(projected.resultHits).toEqual(
      expect.arrayContaining([
        { projectId: targetId, seq: 1, description: "alpha target one", staged: false },
        {
          projectId: s.projectId,
          seq: 5,
          description: "alpha host staged",
          staged: true,
          stageId: createStageId,
        },
        {
          projectId: s.projectId,
          seq: 2,
          description: "alpha host two revised",
          staged: true,
          stageId: editStageId,
        },
      ]),
    );
    // One row per searched project with that project's page seqs in rank order.
    const seqsOf = (projectId: string) =>
      unionHits.filter((hit) => hit.projectId === projectId).map((hit) => hit.seq);
    expect(await calls()).toEqual([
      search(s.projectId, seqsOf(s.projectId)),
      search(targetId, seqsOf(targetId)),
    ]);
    const hostPage = await scoped("memory_search", { query: "alpha", limit: 20, skip: 2 });
    const hostPageHits = hostPage.resultHits as { projectId: string; seq: number }[];
    expect(hostPageHits.length).toBeGreaterThan(0);
    expect(hostPageHits.every((hit) => hit.projectId === s.projectId)).toBe(true);
    expect(await calls()).toEqual([
      search(
        s.projectId,
        hostPageHits.map((hit) => hit.seq),
      ),
      search(targetId, []),
    ]);
    await scoped("memory_search", { query: "zzzunmatched", limit: 20 });
    expect(await calls()).toEqual([search(s.projectId, []), search(targetId, [])]);
    // Host writes, attributed to the host. They stage this task's private
    // head, so they run after the staged-hit assertions above.
    await host("get_memory", { id: 1 });
    const versionOf = () => must(/^version: (\S+)$/m.exec(lastText)?.[1], "version line");
    await host("update_memory", {
      id: 1,
      version: versionOf(),
      content: "host updated",
      rationale: "capture",
    });
    expect(await calls()).toEqual([read(s.projectId, 1, "update_memory")]);
    await host("get_memory", { id: 1 });
    await host("patch_memory", {
      id: 1,
      version: versionOf(),
      old_string: "host updated",
      new_string: "host patched",
      rationale: "capture",
    });
    expect(await calls()).toEqual([read(s.projectId, 1, "patch_memory")]);
    // A non-memory tool writes no memory_calls rows.
    const hostTodos = await register(buildMcpSession(s, "coordinator"), "todos");
    await hostTodos("list_todos", {});
    expect(await calls()).toEqual([]);
  } finally {
    await destroyTestDatabase(pglite);
  }
}, 60_000);
