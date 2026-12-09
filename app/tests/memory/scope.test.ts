import { insertClientMcpManagerAgent } from "@/server/engine/manager-provisioning";
import { handleTerminalMemoryRepair } from "@/server/engine/memory/terminal-repair";
import { lockNormalTaskCreation } from "@/server/db/normal-work-authority";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { readFileSync } from "node:fs";
import path from "node:path";
import { effectiveMemoryReadDb } from "@/server/engine/memory/stage-read";
import { collectMemoryChangesPublication } from "@/server/engine/memory/stage-publication";
import {
  analyzeTaskMemoryHeads,
  publishTaskMemoryHeads,
  recordMemoryConflicts,
  discardTaskMemoryHeads,
  hasUnsettledHeads,
  memoryPublicationUnits,
  stageApplyHooks,
  setMemoryApplicationLeaseTimingForTests,
  LeaseLostError,
  StageDriftError,
} from "@/server/engine/memory/stage-apply";
import type {
  MemoryHeadAnalysis,
  MemoryApplicationDestination,
} from "@/server/engine/memory/stage-apply";
import {
  armMemoryStageDiscard,
  armMemoryStagePublishDirect,
  handleMemoryStageDiscard,
  handleMemoryStagePublishDirect,
} from "@/server/engine/memory/stage-effects";
import { hasWave1TaskRetentionPin } from "@/server/db/wave1-deletion";
import type { JsonValue } from "@/lib/json-value";
import type { RunTool } from "@/server/mcp/register-tools";
import { errText, okJson } from "@/server/mcp/register-tools";
import { registerMemoryTools, registerMemoryChangelogTool } from "@/server/mcp/tools/memory";
import { gateToolDiagrams } from "@/server/mcp/diagram-gate";
import { makeMockServer, call } from "../helpers/memory-tool-harness";
import { computeMemoryHealth } from "@/server/engine/memory/health";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ulid } from "ulid";
import type { PGlite } from "@electric-sql/pglite";
import {
  events,
  taskResults,
  memories,
  memoryChunks,
  memoryChangelog,
  memoryConnections,
  memoryGraphDirty,
  memoryKinds,
  memorySeqCounters,
  memoryStageChunks,
  memoryStageContributions,
  memoryStages,
  taskEffects,
  taskStates,
  tasks,
  MEMORY_VISIBILITY_ALL,
  MEMORY_VISIBILITY_WORKER,
  MEMORY_VISIBILITY_MANAGER,
} from "@/server/db/schema";
import {
  effectiveMemoryInbound,
  findEffectiveMemory,
  stageWriteHooks,
  writeStagedMemory,
} from "@/server/engine/memory/stage-store";
import {
  hasActiveTaskApplication,
  memoryVisibleOwnerTaskIds,
  resolveMemoryWriteDestination,
} from "@/server/engine/memory/stage-context";
import { hasMemoryConflictMarkers, memoryVersionSchema } from "@/server/engine/memory/write-guards";
import { allocateMemorySeq } from "@/server/engine/memory/seq";
import { memoryVisibilityMask, searchMemoriesForRole } from "@/server/engine/memory/search";
import {
  recaptureRelatedReadSet,
  suggestRelatedForWrite,
  WRITE_ADVICE_NEIGHBORS,
} from "@/server/engine/memory/embedding/related";
import {
  computeMemoryIndex,
  computeMemoryIndexSafe,
} from "@/server/engine/memory/embedding/incremental";
import type { MemoryIndexSource } from "@/server/engine/memory/embedding/incremental";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { buildMcpSession, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import {
  createTestDatabase,
  destroyTestDatabase,
  observeTestDatabase,
  type TestDb,
} from "../helpers/db";
import { must } from "../helpers/assert";

vi.mock("@/server/engine/memory/stage-publication", async (original) => {
  const actual = await original<typeof import("@/server/engine/memory/stage-publication")>();
  return {
    ...actual,
    collectMemoryChangesPublication: vi.fn(actual.collectMemoryChangesPublication),
  };
});

vi.mock("@/server/engine/memory/embedding/incremental", async (original) => {
  const actual = await original<typeof import("@/server/engine/memory/embedding/incremental")>();
  const index = (source: MemoryIndexSource) =>
    Promise.resolve({
      descriptionVector: Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0)),
      chunks: [
        {
          chunkIndex: 0,
          kind: source.kindName,
          text: source.content,
          charStart: 0,
          charEnd: source.content.length,
          vector: Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0)),
        },
      ],
    });
  return {
    ...actual,
    computeMemoryIndex: vi.fn(index),
    computeMemoryIndexSafe: vi.fn((source: MemoryIndexSource) =>
      Promise.resolve({
        descriptionVector: Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0)),
        chunks: [
          {
            chunkIndex: 0,
            kind: source.kindName,
            text: source.content,
            charStart: 0,
            charEnd: source.content.length,
            vector: Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0)),
          },
        ],
      }),
    ),
  };
});

// eslint-disable-next-line @typescript-eslint/no-restricted-types -- MCP test-double wire values are JSON
function wireResult(data: unknown): ReturnType<typeof okJson> {
  if (typeof data === "object" && data !== null && "_brand" in data) {
    if (data._brand === "__unc_plain_text__" && "text" in data && typeof data.text === "string")
      return { content: [{ type: "text", text: data.text }] };
    // Like production `runTool`: event metadata wraps the wire payload, plain text included.
    if (data._brand === "__unc_with_meta__" && "data" in data) return wireResult(data.data);
  }
  return okJson(data as JsonValue);
}

const wireRunner: RunTool = async (_name, _input, fn) => {
  try {
    return wireResult(await fn());
  } catch (error) {
    return errText(error instanceof Error ? error.message : "write failed");
  }
};

async function siblingTask(
  db: TestDb,
  s: ScaffoldResult,
  number: number,
  options: {
    kind?: "regular" | "goal";
    relatedTaskId?: string;
    goalTaskId?: string;
    status?: "created" | "running" | "completed" | "failed" | "cancelled";
  } = {},
) {
  const id = ulid();
  const { status = "running", ...taskOptions } = options;
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy({
      id,
      projectId: s.projectId,
      number,
      slug: `sibling-${String(number)}`,
      title: "memory writer",
      content: "knowledge",
      createdBy: s.userId,
      workflowId: s.workflowId,
      deliveryCode: "required",
      resultRequirement: "required",
      ...taskOptions,
    }),
    commandId: `memory-test-${id}`,
    ingress: "browser",
    receipt: { scope: "project", scopeId: s.projectId },
  });
  if (status !== "created") await installLegacyTaskStatusPreset(db, id, status);
  return id;
}
interface SeedRow {
  seq: number;
  description: string;
  content: string;
}

async function seedScoped(
  db: TestDb,
  s: ScaffoldResult,
  rows: SeedRow[],
): Promise<{ entityKindId: string }> {
  const entityKindId = ulid();
  await db.insert(memoryKinds).values({
    id: entityKindId,
    projectId: s.projectId,
    name: "entity",
    description: "Entity memories.",
  });
  const now = new Date();
  await db.insert(memories).values(
    rows.map((r) => ({
      id: ulid(),
      projectId: s.projectId,
      seq: r.seq,
      kindId: entityKindId,
      description: r.description,
      content: r.content,
      readOnly: false,
      visibility: MEMORY_VISIBILITY_ALL,
      createdByAgentId: null,
      createdAt: now,
      updatedAt: now,
    })),
  );
  return { entityKindId };
}

describe("task memory stages", () => {
  let db: TestDb;
  let pglite: PGlite;
  let s: ScaffoldResult;
  let kindId: string;
  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
    s = await scaffoldTask(db, { taskStatus: "created" });
    kindId = ulid();
    await db.insert(memoryKinds).values({
      id: kindId,
      projectId: s.projectId,
      name: "entity",
      description: "Timeless entities",
    });
    vi.clearAllMocks();
  });
  afterEach(async () => {
    delete stageWriteHooks.afterPrepare;
    delete stageWriteHooks.beforeCommit;
    delete stageApplyHooks.afterPhaseA;
    delete stageApplyHooks.afterPrepareBatch;
    delete stageApplyHooks.beforePhaseBCommit;
    delete stageApplyHooks.betweenUnits;
    await destroyTestDatabase(pglite);
  });
  const session = () => buildMcpSession(s, "coordinator");
  async function save(
    description = "unique stage knowledge",
    content = "Reusable knowledge about the deployment pipeline.",
  ) {
    const caller = session();
    return writeStagedMemory(
      db,
      caller,
      await resolveMemoryWriteDestination(db, caller),
      "save_memory",
      { description, content, kind: "entity" },
      2,
      new Set(),
    );
  }
  async function shared(
    seq: number,
    description = "shared original knowledge",
    content = "Reusable shared knowledge",
  ) {
    const id = ulid();
    await db
      .insert(memories)
      .values({ id, projectId: s.projectId, seq, description, content, kindId });
    return id;
  }

  it("hands restricted terminal conflicts to the real manager tool and settles the original head without a Result", async () => {
    const id = await shared(1, "Public convention", "base");
    const staged = await stageUpdate(1, "proposed convention");
    await db
      .update(memories)
      .set({
        content: "manager secret",
        description: "Restricted convention",
        visibility: MEMORY_VISIBILITY_MANAGER,
        version: 2,
      })
      .where(eq(memories.id, id));
    await installLegacyTaskStatusPreset(db, s.taskId, "completed");
    const closed = must(
      (await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0],
      "closed",
    );
    await db.transaction((tx) =>
      armMemoryStagePublishDirect(tx, {
        taskId: s.taskId,
        stamp: { kind: "success", stamp: closed.phaseChangedAt.toISOString() },
      }),
    );
    const claim = async (kind: "memory_stage_publish_direct" | "terminal_memory_repair") =>
      must(
        (
          await db
            .update(taskEffects)
            .set({
              state: "leased",
              leaseToken: ulid(),
              leaseExpiresAt: new Date(Date.now() + 300000),
            })
            .where(eq(taskEffects.effectKind, kind))
            .returning()
        )[0],
        "effect",
      );
    const publication = await claim("memory_stage_publish_direct");
    expect(await handleMemoryStagePublishDirect(db, publication)).toEqual({ outcome: "succeeded" });
    const repair = await claim("terminal_memory_repair");
    expect(await handleTerminalMemoryRepair(db, repair)).toEqual({ outcome: "retry_scheduled" });
    const notices = await db.select().from(events).where(eq(events.taskId, s.taskId));
    expect(JSON.stringify(notices)).toContain("Manager repair required");
    expect(JSON.stringify(notices)).not.toContain("manager secret");
    expect(
      (await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0],
    ).toMatchObject({ phase: "closed", cycle: closed.cycle });
    expect(await findEffectiveMemory(db, s.projectId, 1, [s.taskId], 2)).toBeUndefined();
    expect(
      await searchMemoriesForRole(db, {
        projectId: s.projectId,
        roleKind: "coordinator",
        query: "manager",
        limit: 10,
        skip: 0,
        mode: "lexical",
        visibleStageOwnerIds: [s.taskId],
      }),
    ).toEqual([]);
    const overlay = effectiveMemoryReadDb(db, s.projectId, [s.taskId]);
    expect((await overlay.select().from(memories))[0]?.visibility).toBe(MEMORY_VISIBILITY_MANAGER);
    const coordinator = makeMockServer();
    registerMemoryTools(coordinator.server, db, session(), wireRunner, new Set(), undefined, true);
    expect(coordinator.handlers.has("repair_memory_conflict")).toBe(false);
    expect(JSON.stringify(await call(coordinator.handlers, "get_memory", { id: 1 }))).not.toContain(
      "manager secret",
    );
    const managerTask = await siblingTask(db, s, 980);
    await db
      .update(tasks)
      .set({ kind: "manager", workflowId: null })
      .where(eq(tasks.id, managerTask));
    const managerAgent = await insertClientMcpManagerAgent(db, {
      taskId: managerTask,
      roleId: s.coordinatorRoleId,
      agentConfig: { type: "claude", model: "opus" },
    });
    const managerSession = {
      ...session(),
      agentId: managerAgent.id,
      taskId: managerTask,
      role: "manager" as const,
      taskKind: "manager" as const,
      source: "client_mcp" as const,
      workflowId: null,
    };
    const manager = makeMockServer();
    registerMemoryTools(
      gateToolDiagrams(manager.server),
      db,
      managerSession,
      wireRunner,
      new Set(),
      undefined,
      true,
    );
    const task = `unc://${s.projectSlug}/task/${String(s.taskNumber)}`;
    const invoke = (input: Record<string, JsonValue>) =>
      call(manager.handlers, "repair_memory_conflict", { task, ...input });
    expect(JSON.stringify(await invoke({ action: "list" }))).toContain("seq");
    const inspected = JSON.parse(
      (await invoke({ action: "get", memory: 1 })).content[0]?.text ?? "{}",
    ) as { stage_version: string; destination_version: string };
    expect(inspected).toMatchObject({
      stage_version: `s${staged.stageId}.2`,
      destination_version: "2",
    });
    expect(
      JSON.stringify(
        await invoke({
          action: "resolve",
          memory: 1,
          ...inspected,
          stage_version: `s${staged.stageId}.1`,
          content: "merged convention",
        }),
      ),
    ).toContain("changed");
    expect(
      JSON.stringify(await invoke({ action: "get", task: "unc://other/task/1", memory: 1 })),
    ).toContain("not found");
    expect(
      JSON.stringify(
        await invoke({
          action: "resolve",
          memory: 1,
          ...inspected,
          destination_version: "1",
          content: "stale repair",
        }),
      ),
    ).toContain("changed");
    expect(
      JSON.stringify(
        await invoke({
          action: "resolve",
          memory: 1,
          ...inspected,
          content: "<<<<<<< current\nmanager secret",
        }),
      ),
    ).toContain("markers");
    await expect(
      invoke({
        action: "resolve",
        memory: 1,
        ...inspected,
        content: "merged\n\n```mermaid\nflowchart TD\n  A -->\n```",
      }),
    ).rejects.toThrow("`content` has mermaid diagrams that do not parse");
    expect(
      JSON.stringify(
        await invoke({
          action: "resolve",
          memory: 1,
          ...inspected,
          content: "manager secret and proposed convention",
        }),
      ),
    ).not.toContain("error");
    expect(await handleTerminalMemoryRepair(db, await claim("terminal_memory_repair"))).toEqual({
      outcome: "settled",
    });
    expect((await db.select().from(memories).where(eq(memories.id, id)))[0]).toMatchObject({
      content: "manager secret and proposed convention",
      visibility: MEMORY_VISIBILITY_MANAGER,
    });
    expect(
      (await db.select().from(memoryStages).where(eq(memoryStages.id, staged.stageId)))[0]?.status,
    ).toBe("applied");
    expect(
      (
        await db.select().from(memoryChangelog).where(eq(memoryChangelog.stageId, staged.stageId))
      ).every((row) => row.status === "applied"),
    ).toBe(true);
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, repair.id)))[0]?.state,
    ).toBe("succeeded");
    expect(
      (await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0],
    ).toMatchObject({ phase: "closed", outcome: "success", cycle: closed.cycle });
    expect(await db.select().from(taskResults).where(eq(taskResults.taskId, s.taskId))).toEqual([]);
  });

  it("writes optional task memory directly with synchronous CAS and referenced-delete refusals", async () => {
    await db.update(tasks).set({ resultRequirement: "optional" }).where(eq(tasks.id, s.taskId));
    expect((await resolveMemoryWriteDestination(db, session())).kind).toBe("shared");
    const mock = makeMockServer();
    registerMemoryTools(mock.server, db, session(), wireRunner, new Set(), undefined, true);
    const saved = await call(mock.handlers, "save_memory", {
      description: "Direct reusable knowledge",
      content: "Direct original knowledge",
      kind: "entity",
      rationale: "Capture discovery",
    });
    expect(saved.isError).not.toBe(true);
    const [row] = await db.select().from(memories);
    expect(row?.content).toBe("Direct original knowledge");
    const id = row?.seq ?? 0;
    expect(
      (
        await call(mock.handlers, "update_memory", {
          id,
          version: "1",
          content: "Direct revised knowledge",
          rationale: "Clarify discovery",
        })
      ).isError,
    ).not.toBe(true);
    expect(
      (
        await call(mock.handlers, "patch_memory", {
          id,
          version: "2",
          old_string: "revised",
          new_string: "final",
          rationale: "Tighten wording",
        })
      ).isError,
    ).not.toBe(true);
    expect(
      (
        await call(mock.handlers, "update_memory", {
          id,
          version: "1",
          content: "Stale knowledge",
          rationale: "Stale attempt",
        })
      ).isError,
    ).toBe(true);
    const reference = await shared(
      id + 1,
      "Direct referrer",
      `See memory://${String(id)} for background.`,
    );
    await db
      .insert(memoryConnections)
      .values({ id: ulid(), fromMemory: reference, toMemory: row?.id ?? "", position: 0 });
    expect(
      (
        await call(mock.handlers, "delete_memory", {
          id,
          version: "3",
          rationale: "Referenced refusal",
        })
      ).isError,
    ).toBe(true);
    await db.delete(memoryConnections).where(eq(memoryConnections.fromMemory, reference));
    expect(
      (
        await call(mock.handlers, "delete_memory", {
          id,
          version: "3",
          rationale: "Remove obsolete knowledge",
        })
      ).isError,
    ).not.toBe(true);
    expect(await db.select().from(memoryStages)).toEqual([]);
    const history = await db.select().from(memoryChangelog);
    expect(history).toHaveLength(4);
    expect(
      history.every(
        (entry) =>
          entry.taskId === s.taskId && entry.status === "applied" && entry.stageId === null,
      ),
    ).toBe(true);
  });

  it("refuses a patch that breaks a mermaid diagram on the shared and the staged path", async () => {
    const valid = "Flow:\n\n```mermaid\nflowchart TD\n  A --> B\n```";
    const patch = { old_string: "A --> B", new_string: "A -->", rationale: "Break it" };
    const refusal = "`content` has mermaid diagrams that do not parse";

    const id = await shared(1, "Staged diagram knowledge", valid);
    const caller = session();
    const destination = await resolveMemoryWriteDestination(db, caller);
    expect(destination.kind).toBe("stage");
    await expect(
      writeStagedMemory(
        db,
        caller,
        destination,
        "patch_memory",
        { id: 1, version: "1", ...patch },
        2,
        new Set(),
      ),
    ).rejects.toThrow(refusal);
    expect(await db.select().from(memoryStages)).toEqual([]);
    expect((await findEffectiveMemory(db, s.projectId, 1, [s.taskId], 2))?.content).toBe(valid);

    await db.update(tasks).set({ resultRequirement: "optional" }).where(eq(tasks.id, s.taskId));
    const mock = makeMockServer();
    registerMemoryTools(mock.server, db, session(), wireRunner, new Set(), undefined, true);
    const direct = await call(mock.handlers, "patch_memory", { id: 1, version: "1", ...patch });
    expect(direct.isError).toBe(true);
    expect(direct.content[0]?.text).toContain(refusal);
    expect((await db.select().from(memories).where(eq(memories.id, id)))[0]?.content).toBe(valid);
    expect(await db.select().from(memoryChangelog)).toEqual([]);
  });

  const validatorTaskHistory = async () => {
    const mock = makeMockServer();
    registerMemoryChangelogTool(
      mock.server,
      db,
      { ...session(), role: "worker", isValidator: true },
      wireRunner,
    );
    return (await call(mock.handlers, "memory_changelog", { limit: 20 })).content[0]?.text ?? "";
  };

  it("shows a validator the content of a staged deletion in task history", async () => {
    await shared(1, "Staged obsolete fact", "Staged obsolete body");
    const caller = session();
    await writeStagedMemory(
      db,
      caller,
      await resolveMemoryWriteDestination(db, caller),
      "delete_memory",
      { id: 1 },
      2,
      new Set(),
    );
    const history = await validatorTaskHistory();
    expect(history).toContain("action: memory-deleted");
    expect(history).toContain("Staged obsolete body");
  });

  it("gives a validator its task's audience in history, not a manager-only one", async () => {
    const coordinatorAndManager = 6;
    const staged = await shared(1, "Coordinator staged fact", "Coordinator staged body");
    await db
      .update(memories)
      .set({ visibility: coordinatorAndManager })
      .where(eq(memories.id, staged));
    const caller = session();
    await writeStagedMemory(
      db,
      caller,
      await resolveMemoryWriteDestination(db, caller),
      "delete_memory",
      { id: 1 },
      2,
      new Set(),
    );
    await db.insert(memoryChangelog).values({
      id: ulid(),
      projectId: s.projectId,
      seq: 2,
      taskId: s.taskId,
      action: "memory-deleted",
      status: "applied",
      diff: {
        type: "memory",
        description: { old: "Restricted direct fact", new: null },
        content: { old: "Restricted direct body", new: null },
        visibility: MEMORY_VISIBILITY_MANAGER,
      },
      rationale: "Remove obsolete knowledge",
    });
    const history = await validatorTaskHistory();
    expect(history).toContain("Coordinator staged body");
    expect(history).not.toContain("Restricted");
    const coordinator = makeMockServer();
    registerMemoryChangelogTool(coordinator.server, db, session(), wireRunner);
    const coordinatorHistory =
      (await call(coordinator.handlers, "memory_changelog", { limit: 20 })).content[0]?.text ?? "";
    expect(coordinatorHistory).toContain("Coordinator staged body");
    expect(coordinatorHistory).not.toContain("Restricted direct body");
  });

  it("lets a validator get and search its task's audience, but not a manager-only memory", async () => {
    const coordinatorOnly = await shared(1, "Coordinator thermostat fact", "Coordinator body");
    const managerOnly = await shared(2, "Manager thermostat fact", "Manager body");
    await db.update(memories).set({ visibility: 6 }).where(eq(memories.id, coordinatorOnly));
    await db
      .update(memories)
      .set({ visibility: MEMORY_VISIBILITY_MANAGER })
      .where(eq(memories.id, managerOnly));
    const validator = { ...session(), role: "worker" as const, isValidator: true, solo: true };
    const mock = makeMockServer();
    registerMemoryTools(mock.server, db, validator, wireRunner, new Set(), undefined, true);
    const got = await call(mock.handlers, "get_memory", { id: 1 });
    expect(got.isError).not.toBe(true);
    expect(got.content[0]?.text).toContain("Coordinator body");
    const hidden = await call(mock.handlers, "get_memory", { id: 2 });
    expect(hidden.content[0]?.text).toContain("memory not found");
    const found = await searchMemoriesForRole(db, {
      projectId: s.projectId,
      roleKind: "validator",
      visibilityMask: memoryVisibilityMask("validator", true),
      limit: 20,
      skip: 0,
      mode: "lexical",
      visibleStageOwnerIds: await memoryVisibleOwnerTaskIds(db, s.projectId, s.taskId),
    });
    expect(found.map((row) => row.seq)).toEqual([1]);
  });

  it("keeps a directly applied deletion's audience in history after the row is gone", async () => {
    await db.update(tasks).set({ resultRequirement: "optional" }).where(eq(tasks.id, s.taskId));
    await shared(1, "Direct obsolete fact", "Direct obsolete body");
    const mock = makeMockServer();
    registerMemoryTools(mock.server, db, session(), wireRunner, new Set(), undefined, true);
    expect((await call(mock.handlers, "get_memory", { id: 1 })).isError).not.toBe(true);
    expect(
      (
        await call(mock.handlers, "delete_memory", {
          id: 1,
          version: "1",
          rationale: "Remove obsolete knowledge",
        })
      ).isError,
    ).not.toBe(true);
    expect(await db.select().from(memories)).toEqual([]);
    const [deleted] = await db.select().from(memoryChangelog);
    expect(deleted?.stageId).toBeNull();
    expect(deleted?.diff?.visibility).toBe(MEMORY_VISIBILITY_ALL);
    const history = await validatorTaskHistory();
    expect(history).toContain("action: memory-deleted");
    expect(history).toContain("Direct obsolete body");
    const coordinator = makeMockServer();
    registerMemoryChangelogTool(coordinator.server, db, session(), wireRunner);
    expect(
      (await call(coordinator.handlers, "memory_changelog", { limit: 20 })).content[0]?.text,
    ).toContain("Direct obsolete body");
  });

  it("keeps optional writes staged while any legacy own-cycle overlay remains", async () => {
    await save();
    await db.update(tasks).set({ resultRequirement: "optional" }).where(eq(tasks.id, s.taskId));
    await db.update(taskStates).set({ cycle: 2 }).where(eq(taskStates.taskId, s.taskId));
    expect(await resolveMemoryWriteDestination(db, session())).toMatchObject({
      kind: "stage",
      ownerTaskId: s.taskId,
      cycle: 2,
    });
  });

  it("keeps goal-owned optional descendants staged and preserves a closed goal overlay", async () => {
    const goal = await siblingTask(db, s, 2, { kind: "goal" });
    await db
      .update(tasks)
      .set({ resultRequirement: "optional", relatedTaskId: goal })
      .where(eq(tasks.id, s.taskId));
    expect(await resolveMemoryWriteDestination(db, session())).toMatchObject({
      kind: "stage",
      goalTaskId: goal,
    });
    const goalSession = buildMcpSession(s, "coordinator", { taskId: goal, taskKind: "goal" });
    await writeStagedMemory(
      db,
      goalSession,
      await resolveMemoryWriteDestination(db, goalSession),
      "save_memory",
      { description: "Private goal knowledge", content: "Reusable goal knowledge", kind: "entity" },
      2,
      new Set(),
    );
    await db
      .update(taskStates)
      .set({
        phase: "closed",
        outcome: "success",
        closureCause: "conversation",
        finishedAt: new Date(),
      })
      .where(eq(taskStates.taskId, goal));
    expect((await resolveMemoryWriteDestination(db, session())).kind).toBe("stage");
    await db
      .update(memoryStages)
      .set({ status: "applied" })
      .where(eq(memoryStages.ownerTaskId, goal));
    expect((await resolveMemoryWriteDestination(db, session())).kind).toBe("shared");
  });

  it("keeps stage creates/chunks/events task-local and allocates beyond explicit shared or stage seqs", async () => {
    await shared(7);
    const first = await save();
    expect(first.id).toBe(8);
    expect(first.version).toMatch(/^s[0-9A-Z]+\.1$/);
    expect(await db.select().from(memories)).toHaveLength(1);
    expect(await db.select().from(memoryChunks)).toEqual([]);
    expect(await db.select().from(memoryGraphDirty)).toEqual([]);
    expect(await db.select().from(memoryStageChunks)).toHaveLength(1);
    expect((await db.select().from(memoryChangelog))[0]).toMatchObject({
      status: "pending",
      projectId: s.projectId,
      seq: 8,
      stageId: first.stageId,
    });
    const effective = await findEffectiveMemory(db, s.projectId, first.id, [s.taskId], 2);
    expect(effective?.versionToken).toBe(first.version);
    expect(await findEffectiveMemory(db, s.projectId, first.id, [], 2)).toBeUndefined();
    await db.delete(memorySeqCounters).where(eq(memorySeqCounters.projectId, s.projectId));
    expect(await db.transaction((tx) => allocateMemorySeq(tx, s.projectId))).toBe(9);
  });

  it("CASes opaque stage tokens, shadows shared rows before lexical ranking/paging, and never exposes a tombstone", async () => {
    const sharedId = await shared(1, "legacy matching label");
    const caller = session();
    const destination = await resolveMemoryWriteDestination(db, caller);
    const changed = await writeStagedMemory(
      db,
      caller,
      destination,
      "update_memory",
      { id: 1, version: "1", description: "replacement searchable label", rationale: "clarify" },
      2,
      new Set(),
    );
    expect(
      (await db.select().from(memories).where(eq(memories.id, sharedId)))[0]?.description,
    ).toBe("legacy matching label");
    await expect(
      writeStagedMemory(
        db,
        caller,
        destination,
        "patch_memory",
        { id: 1, version: "1", old_string: "shared", new_string: "edited", rationale: "clarify" },
        2,
        new Set(),
      ),
    ).rejects.toThrow(/changed/i);
    const patched = await writeStagedMemory(
      db,
      caller,
      destination,
      "patch_memory",
      {
        id: 1,
        version: changed.version,
        old_string: "shared",
        new_string: "edited",
        rationale: "clarify",
      },
      2,
      new Set(),
    );
    expect(patched.version).toMatch(/\.2$/);
    const search = (query: string, owners: string[] = [s.taskId]) =>
      searchMemoriesForRole(db, {
        projectId: s.projectId,
        roleKind: "coordinator",
        mode: "lexical",
        query,
        visibleStageOwnerIds: owners,
        limit: 1,
        skip: 0,
      });
    expect(await search("legacy")).toEqual([]);
    expect((await search("replacement"))[0]?.seq).toBe(1);
    expect((await search("legacy", []))[0]?.seq).toBe(1);
    const deleted = await writeStagedMemory(
      db,
      caller,
      destination,
      "delete_memory",
      { id: 1, version: patched.version },
      2,
      new Set(),
    );
    expect(deleted.version).toMatch(/\.3$/);
    expect(await findEffectiveMemory(db, s.projectId, 1, [s.taskId], 2)).toBeUndefined();
    expect(await search("replacement")).toEqual([]);
    expect((await db.select().from(memories))[0]?.id).toBe(sharedId);
  });

  it("validates effective references and deletes against shared edges minus shadowed sources plus visible stage refs", async () => {
    const target = await shared(1);
    const from = await shared(2, "referrer", "See memory://1 for background.");
    await db
      .insert(memoryConnections)
      .values({ id: ulid(), fromMemory: from, toMemory: target, position: 4 });
    const caller = session();
    const destination = await resolveMemoryWriteDestination(db, caller);
    await expect(
      writeStagedMemory(db, caller, destination, "delete_memory", { id: 1 }, 2, new Set()),
    ).rejects.toThrow(/referenced/);
    await writeStagedMemory(
      db,
      caller,
      destination,
      "update_memory",
      { id: 2, content: "The dependency is independent now.", rationale: "unlink" },
      2,
      new Set(),
    );
    await writeStagedMemory(db, caller, destination, "delete_memory", { id: 1 }, 2, new Set());
    await expect(save("invalid dependency", "See memory://999 for background.")).rejects.toThrow(
      /does not exist/,
    );
    const created = await save();
    await save("new dependent", `See memory://${String(created.id)} for background.`);
    await expect(
      writeStagedMemory(db, caller, destination, "delete_memory", { id: created.id }, 2, new Set()),
    ).rejects.toThrow(/referenced/);
  });

  it("resolves goal ownership through grandchildren, detaches promoted subtrees, and routes late child contributions into the open goal", async () => {
    const goal = await siblingTask(db, s, 2, { kind: "goal" });
    const child = await siblingTask(db, s, 3, {
      goalTaskId: goal,
      relatedTaskId: goal,
      status: "completed",
    });
    const grandchild = await siblingTask(db, s, 4, { relatedTaskId: child });
    expect(await memoryVisibleOwnerTaskIds(db, s.projectId, grandchild)).toEqual([
      grandchild,
      goal,
    ]);
    const late = buildMcpSession(s, "coordinator", { taskId: child });
    const destination = await resolveMemoryWriteDestination(db, late);
    expect(destination.ownerTaskId).toBe(goal);
    const result = await writeStagedMemory(
      db,
      late,
      destination,
      "save_memory",
      {
        description: "Late reusable fact",
        content: "Durable knowledge from the completed child.",
        kind: "entity",
      },
      2,
      new Set(),
    );
    expect(
      (await db.select().from(memoryStages).where(eq(memoryStages.id, result.stageId)))[0]
        ?.ownerTaskId,
    ).toBe(goal);
    expect(await db.select().from(memoryStageContributions)).toHaveLength(1);
    await db.update(tasks).set({ promotedToBacklogAt: new Date() }).where(eq(tasks.id, child));
    expect(await memoryVisibleOwnerTaskIds(db, s.projectId, grandchild)).toEqual([grandchild]);
    expect((await resolveMemoryWriteDestination(db, late)).kind).toBe("shared");
  });

  it("keeps failed-task staging, refuses cancelled/archived task writes, and freezes any active task application owner", async () => {
    await installLegacyTaskStatusPreset(db, s.taskId, "failed");
    expect((await resolveMemoryWriteDestination(db, session())).kind).toBe("stage");
    await db.update(tasks).set({ errorArchivedAt: new Date() }).where(eq(tasks.id, s.taskId));
    await expect(resolveMemoryWriteDestination(db, session())).rejects.toThrow(/archived/);
    const cancelled = await siblingTask(db, s, 2, { status: "cancelled" });
    await expect(
      resolveMemoryWriteDestination(db, buildMcpSession(s, "coordinator", { taskId: cancelled })),
    ).rejects.toThrow(/cancelled/);
    const owner = await siblingTask(db, s, 3);
    const caller = buildMcpSession(s, "coordinator", { taskId: owner });
    const effectId = ulid();
    await db.insert(taskEffects).values({
      id: effectId,
      taskId: owner,
      effectKind: "result_document_apply",
      target: "task-owned-application",
      state: "pending",
      originCycle: 1,
    });
    expect(await hasActiveTaskApplication(db, owner)).toBe(true);
    await expect(
      writeStagedMemory(
        db,
        caller,
        await resolveMemoryWriteDestination(db, caller),
        "save_memory",
        { description: "new fact", content: "Durable background knowledge.", kind: "entity" },
        2,
        new Set(),
      ),
    ).rejects.toThrow(/application in progress/);
    await db.update(taskEffects).set({ state: "succeeded" }).where(eq(taskEffects.id, effectId));
    expect(await hasActiveTaskApplication(db, owner)).toBe(false);
  });

  it("rebases a marker-free conflict resolution onto the quoted current destination", async () => {
    const id = await shared(1);
    const caller = session();
    const destination = await resolveMemoryWriteDestination(db, caller);
    const first = await writeStagedMemory(
      db,
      caller,
      destination,
      "update_memory",
      {
        id: 1,
        content: "Proposed deployment knowledge.",
        rationale: "clarify",
      },
      2,
      new Set(),
    );
    const base = {
      description: "shared original knowledge",
      content: "Reusable shared knowledge",
      kindId,
      visibility: MEMORY_VISIBILITY_ALL,
      version: "1",
    };
    const current = { ...base, content: "Current deployment knowledge.", version: "3" };
    const markerContent =
      "<<<<<<< current\nCurrent deployment knowledge.\n=======\nProposed deployment knowledge.\n>>>>>>> proposed";
    await db
      .update(memories)
      .set({ content: current.content, version: 3 })
      .where(eq(memories.id, id));
    await db
      .update(memoryStages)
      .set({
        status: "conflict",
        revision: 2,
        conflict: {
          base,
          current,
          proposed: { ...base, content: "Proposed deployment knowledge.", version: first.version },
          markerContent,
          categories: ["content"],
        },
      })
      .where(eq(memoryStages.id, first.stageId));
    const conflicted = must(
      await findEffectiveMemory(db, s.projectId, 1, [s.taskId], 2),
      "conflict head",
    );
    expect(conflicted.content).toBe(markerContent);
    const resolved = await writeStagedMemory(
      db,
      caller,
      destination,
      "update_memory",
      {
        id: 1,
        version: conflicted.versionToken,
        content: "Combined deployment knowledge.",
        rationale: "resolve",
      },
      2,
      new Set(),
    );
    expect(resolved.version).toMatch(/\.3$/);
    expect(
      (await db.select().from(memoryStages).where(eq(memoryStages.id, first.stageId)))[0],
    ).toMatchObject({
      status: "pending",
      conflict: null,
      baseVersion: 3,
      baseContent: current.content,
      content: "Combined deployment knowledge.",
      op: "update",
    });
  });

  it("requires a worker read and rejects immutable targets before embedding", async () => {
    const id = await shared(1);
    const worker = buildMcpSession(s, "worker");
    const destination = await resolveMemoryWriteDestination(db, worker);
    const input = { id: 1, content: "Updated reusable knowledge.", rationale: "clarify" };
    await expect(
      writeStagedMemory(
        db,
        worker,
        destination,
        "update_memory",
        input,
        MEMORY_VISIBILITY_WORKER,
        new Set(),
      ),
    ).rejects.toThrow(/get_memory first/);
    await db.update(memories).set({ readOnly: true }).where(eq(memories.id, id));
    await expect(
      writeStagedMemory(
        db,
        worker,
        destination,
        "update_memory",
        input,
        MEMORY_VISIBILITY_WORKER,
        new Set([id]),
      ),
    ).rejects.toThrow(/immutable/);
    await db
      .update(memories)
      .set({ readOnly: false, migratedToRuleAt: new Date() })
      .where(eq(memories.id, id));
    await expect(
      writeStagedMemory(
        db,
        worker,
        destination,
        "update_memory",
        input,
        MEMORY_VISIBILITY_WORKER,
        new Set([id]),
      ),
    ).rejects.toThrow(/immutable/);
    expect(computeMemoryIndexSafe).not.toHaveBeenCalled();
  });

  it("aborts a stage transaction if closure changes its destination during preparation", async () => {
    const caller = session();
    const destination = await resolveMemoryWriteDestination(db, caller);
    stageWriteHooks.afterPrepare = async () => {
      await installLegacyTaskStatusPreset(db, s.taskId, "completed");
    };
    await expect(
      writeStagedMemory(
        db,
        caller,
        destination,
        "save_memory",
        {
          description: "Racing reusable fact",
          content: "Durable knowledge prepared before closure.",
          kind: "entity",
        },
        2,
        new Set(),
      ),
    ).rejects.toThrow(/destination changed/);
    expect((await resolveMemoryWriteDestination(db, caller)).kind).toBe("shared");
    expect(await db.select().from(memoryStages)).toEqual([]);
    expect(await db.select().from(memoryChangelog)).toEqual([]);
    expect(await db.select().from(memoryStageChunks)).toEqual([]);
  });

  it("filters inbound read metadata by visibility without weakening delete protection", async () => {
    const target = await shared(1);
    const hidden = await shared(2);
    await db
      .update(memories)
      .set({ visibility: MEMORY_VISIBILITY_WORKER | MEMORY_VISIBILITY_MANAGER })
      .where(eq(memories.id, hidden));
    await db
      .insert(memoryConnections)
      .values({ id: ulid(), fromMemory: hidden, toMemory: target, position: 0 });
    const staged = await save("Staged referrer", "See memory://1 for background.");
    await db
      .update(memoryStages)
      .set({ visibility: MEMORY_VISIBILITY_WORKER | MEMORY_VISIBILITY_MANAGER })
      .where(eq(memoryStages.id, staged.stageId));
    await db.transaction(async (tx) => {
      expect(await effectiveMemoryInbound(tx, s.projectId, 1, [s.taskId], 2)).toEqual([]);
      expect((await effectiveMemoryInbound(tx, s.projectId, 1, [s.taskId])).sort()).toEqual(
        [2, staged.id].sort(),
      );
    });
  });

  it("rejects marker lines before embedding, permits setext underlines, and validates version tokens", async () => {
    vi.clearAllMocks();
    await expect(
      save(
        "conflicted knowledge",
        "<<<<<<< current\r\nCurrent\r\n=======\r\nProposed\r\n>>>>>>> proposed\r\n",
      ),
    ).rejects.toThrow(/conflict markers/);
    expect(computeMemoryIndexSafe).not.toHaveBeenCalled();
    expect(hasMemoryConflictMarkers("<<<<<<< current\nunfinished")).toBe(true);
    expect(hasMemoryConflictMarkers("unfinished\n>>>>>>> proposed")).toBe(true);
    expect(hasMemoryConflictMarkers("Heading\n=======\nText")).toBe(false);
    expect(memoryVersionSchema.parse(4)).toBe("4");
    expect(memoryVersionSchema.parse("sABC123.4")).toBe("sABC123.4");
    expect(memoryVersionSchema.safeParse("sbad-id.4").success).toBe(false);
    await save("setext knowledge", "Heading\n=======\nDurable background knowledge.");
  });

  it("frames MCP writes/get with opaque versions, rejects stale rm, and shows pending tombstone history", async () => {
    const caller = session();
    const mock = makeMockServer();
    registerMemoryTools(mock.server, db, caller, wireRunner, new Set(), undefined, true);
    registerMemoryChangelogTool(mock.server, db, caller, wireRunner);
    const saved = await call(mock.handlers, "save_memory", {
      description: "MCP knowledge",
      content: "Reusable facts from the build pipeline.",
      kind: "entity",
    });
    expect(saved.isError).not.toBe(true);
    const text = saved.content[0]?.text ?? "";
    const token = must(/^version: (s[0-9A-Z]+\.1)\n\n/.exec(text)?.[1], text);
    const body = JSON.parse(text.slice(text.indexOf("\n\n") + 2)) as { id: number };
    const fetched = await call(mock.handlers, "get_memory", { id: body.id });
    expect(fetched.content[0]?.text).toContain(`version: ${token}\n`);
    expect(fetched.content[0]?.text).toContain("\n\nReusable facts from the build pipeline.");
    const changed = await call(mock.handlers, "update_memory", {
      id: body.id,
      content: "Reusable facts from the deployment pipeline.",
      version: token,
      rationale: "clarify",
    });
    const updatedToken = must(
      /^version: (s[0-9A-Z]+\.2)/.exec(changed.content[0]?.text ?? "")?.[1],
      changed.content[0]?.text ?? "missing update",
    );
    expect(
      (await call(mock.handlers, "delete_memory", { id: body.id, version: token })).isError,
    ).toBe(true);
    expect(
      (await call(mock.handlers, "delete_memory", { id: body.id, version: updatedToken })).isError,
    ).not.toBe(true);
    expect((await call(mock.handlers, "get_memory", { id: body.id })).isError).toBe(true);
    const history = await call(mock.handlers, "memory_changelog", { memoryId: body.id, limit: 20 });
    expect(history.content[0]?.text).toContain("status: pending");
    expect(history.content[0]?.text).toContain("action: memory-deleted");
  });

  it("overlays bounded stage advice, recaptures exact stage revisions, and computes effective health edges", async () => {
    const target = await save("target knowledge");
    const source = await save(
      "source knowledge",
      `See memory://${String(target.id)} for background knowledge.`,
    );
    const caller = session();
    const input = {
      projectId: s.projectId,
      selfMemoryId: source.stageId,
      querySeq: source.id,
      queryVecs: [Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0))],
      ranker: "pagerank" as const,
      threshold: 0.5,
      maxSuggestions: 4,
      knnK: 8,
      edgeMin: 0,
      visibilityBit: 2,
      visibleStageOwnerIds: [s.taskId],
    };
    const ranked = await suggestRelatedForWrite(db, input);
    expect(ranked.suggestions.map((suggestion) => suggestion.memorySeq)).toEqual([target.id]);
    expect(ranked.readSet.stages).toEqual([{ id: target.stageId, revision: 1 }]);
    expect(await recaptureRelatedReadSet(db, input, ranked.readSet)).toEqual(ranked.readSet);
    const health = await computeMemoryHealth(db, s.projectId, { visibleStageOwnerIds: [s.taskId] });
    expect(health.map((entry) => entry.degree)).toEqual([1, 1]);
    await db.update(memoryStages).set({ revision: 2 }).where(eq(memoryStages.id, target.stageId));
    expect(await recaptureRelatedReadSet(db, input, ranked.readSet)).not.toEqual(ranked.readSet);
    const unrelated = await siblingTask(db, s, 2, { relatedTaskId: s.taskId });
    expect(await findEffectiveMemory(db, s.projectId, target.id, [unrelated], 2)).toBeUndefined();
    await writeStagedMemory(
      db,
      caller,
      await resolveMemoryWriteDestination(db, caller),
      "update_memory",
      { id: source.id, content: "The knowledge is independent.", rationale: "unlink" },
      2,
      new Set(),
    );
    expect(
      (await computeMemoryHealth(db, s.projectId, { visibleStageOwnerIds: [s.taskId] })).map(
        (entry) => entry.degree,
      ),
    ).toEqual([0, 0]);
  });

  const lease = { renew: vi.fn(() => Promise.resolve()) };
  const assertOwner = () => Promise.resolve();
  async function analyze(
    destination: MemoryApplicationDestination = "shared",
    ownerTaskId = s.taskId,
    mode: "accept" | "direct" = "accept",
  ) {
    return analyzeTaskMemoryHeads(db, { ownerTaskId, destination, lease, mode });
  }
  async function publish(
    analysis: MemoryHeadAnalysis,
    destination: MemoryApplicationDestination = "shared",
    ownerTaskId = s.taskId,
  ) {
    expect(analysis.conflicts).toEqual([]);
    return publishTaskMemoryHeads(db, {
      ownerTaskId,
      destination,
      ...analysis,
      lease,
      assertOwner,
    });
  }
  async function stageUpdate(seq: number, content: string, version?: string) {
    const caller = session();
    return writeStagedMemory(
      db,
      caller,
      await resolveMemoryWriteDestination(db, caller),
      "update_memory",
      { id: seq, content, version, rationale: "Apply reusable knowledge" },
      2,
      new Set(),
    );
  }

  it("publishes reserved creates, indexes and graph facts without touching the seq counter, then replays idempotently", async () => {
    await save();
    const counter = (await db.select().from(memorySeqCounters))[0]?.nextSeq;
    expect(await hasUnsettledHeads(db, s.taskId)).toBe(true);
    const analysis = await analyze();
    expect(await publish(analysis)).toEqual({ status: "applied" });
    expect(await db.select().from(memories)).toHaveLength(1);
    expect(await db.select().from(memoryChunks)).toHaveLength(1);
    expect(await db.select().from(memoryGraphDirty)).toHaveLength(1);
    expect((await db.select().from(memorySeqCounters))[0]?.nextSeq).toBe(counter);
    expect((await db.select().from(memoryStages))[0]).toMatchObject({
      status: "applied",
      appliedVersion: "1",
      appliedContent: "Reusable knowledge about the deployment pipeline.",
    });
    expect((await db.select().from(memoryChangelog))[0]?.status).toBe("applied");
    expect(collectMemoryChangesPublication).toHaveBeenCalled();
    expect(await hasUnsettledHeads(db, s.taskId)).toBe(false);
    expect(await publish(await analyze())).toEqual({ status: "applied" });
    expect(await db.select().from(memories)).toHaveLength(1);
  });

  it("merges disjoint destination edits, caches prepared results and settles equality as a no-op", async () => {
    const id = await shared(1, "merge target", "first\nsecond");
    await stageUpdate(1, "proposed first\nsecond");
    await db
      .update(memories)
      .set({ content: "first\ncurrent second", version: 2 })
      .where(eq(memories.id, id));
    const analysis = await analyze();
    expect(analysis.accepted[0]?.proposal?.content).toBe("proposed first\ncurrent second");
    const embeds = vi.mocked(computeMemoryIndex).mock.calls.length;
    await analyze();
    expect(computeMemoryIndex).toHaveBeenCalledTimes(embeds);
    await publish(analysis);
    expect((await db.select().from(memories))[0]).toMatchObject({
      content: "proposed first\ncurrent second",
      version: 3,
    });
    const noop = await stageUpdate(1, "proposed first\ncurrent second");
    expect((await analyze()).noops).toHaveLength(1);
    await publish(await analyze());
    expect((await db.select().from(memories))[0]?.version).toBe(3);
    expect(
      (await db.select().from(memoryStages).where(eq(memoryStages.id, noop.stageId)))[0]?.status,
    ).toBe("applied");
  });

  it("backfills deleted-memory history project ownership from its surviving task", async () => {
    const id = ulid();
    await db.insert(memoryChangelog).values({
      id,
      taskId: s.taskId,
      memoryId: null,
      projectId: null,
      action: "memory-deleted",
      diff: { type: "memory", content: { old: "Historical deleted plaintext", new: null } },
      rationale: "Historical deletion",
    });
    const migration = readFileSync(
      path.resolve(
        process.cwd(),
        "drizzle/migrations/20261027170008_goal_data_repairs/migration.sql",
      ),
      "utf8",
    );
    await pglite.exec(migration);
    expect(
      (await db.select().from(memoryChangelog).where(eq(memoryChangelog.id, id)))[0],
    ).toMatchObject({ projectId: s.projectId, taskId: s.taskId, memoryId: null });
    await pglite.exec(migration);
    expect(
      (await db.select().from(memoryChangelog).where(eq(memoryChangelog.id, id)))[0]?.projectId,
    ).toBe(s.projectId);
  });

  it("classifies overlaps and size violations before publication and CAS-records conflict snapshots", async () => {
    const id = await shared(1, "conflict target", "base");
    await stageUpdate(1, "proposal");
    await save("independent create");
    await db
      .update(memories)
      .set({ content: "destination", version: 2 })
      .where(eq(memories.id, id));
    const analysis = await analyze();
    expect(analysis.conflicts[0]?.snapshot.categories).toContain("content");
    expect(await db.select().from(memories)).toHaveLength(1);
    const recorded = await db.transaction(async (tx) => {
      await lockNormalTaskCreation(tx, s.projectId);
      return recordMemoryConflicts(tx, { ownerTaskId: s.taskId, conflicts: analysis.conflicts });
    });
    expect(recorded.heads[0]?.revision).toBe(2);
    expect(
      (
        await db
          .select()
          .from(memoryStages)
          .where(eq(memoryStages.id, must(recorded.heads[0], "conflict").stageId))
      )[0]?.conflict?.markerContent,
    ).toContain("<<<<<<< current\ndestination");
    await expect(
      db.transaction(async (tx) => {
        await lockNormalTaskCreation(tx, s.projectId);
        return recordMemoryConflicts(tx, { ownerTaskId: s.taskId, conflicts: analysis.conflicts });
      }),
    ).rejects.toBeInstanceOf(StageDriftError);
    const big = await shared(20, "large target", "first\nlast");
    await stageUpdate(20, `first\n${"p".repeat(2200)}`);
    await db
      .update(memories)
      .set({ content: `${"c".repeat(2200)}\nlast`, version: 2 })
      .where(eq(memories.id, big));
    expect((await analyze()).conflicts.find((c) => c.seq === 20)?.snapshot.categories).toContain(
      "size_limit",
    );
  });

  it("keeps create SCCs indivisible and closes missing-reference dependencies to a fixpoint", async () => {
    const a = await save("cycle A"),
      b = await save("cycle B");
    await db
      .update(memoryStages)
      .set({
        content: `See memory://${String(b.id)}`,
        references: [{ seq: b.id, label: null, position: 4 }],
        indexDigest: null,
      })
      .where(eq(memoryStages.id, a.stageId));
    await db
      .update(memoryStages)
      .set({
        content: `See memory://${String(a.id)}`,
        references: [{ seq: a.id, label: null, position: 4 }],
        indexDigest: null,
      })
      .where(eq(memoryStages.id, b.stageId));
    const analysis = await analyze();
    expect(memoryPublicationUnits(analysis.accepted).map((unit) => unit.length)).toEqual([2]);
    await publish(analysis);
    expect(await db.select().from(memoryConnections)).toHaveLength(2);
    const missing = await save("missing reference");
    await db
      .update(memoryStages)
      .set({
        content: "See memory://999",
        references: [{ seq: 999, label: null, position: 4 }],
        indexDigest: null,
      })
      .where(eq(memoryStages.id, missing.stageId));
    const dependent = await save("dependent fact", `See memory://${String(missing.id)}`);
    const result = await analyze();
    expect(
      result.conflicts.find((c) => c.stageId === missing.stageId)?.snapshot.categories,
    ).toContain("missing_reference");
    expect(
      result.conflicts.find((c) => c.stageId === dependent.stageId)?.snapshot.categories,
    ).toContain("missing_reference");
  });

  it("publishes reference-removing updates before deletes and refuses live delete drift after earlier units", async () => {
    const target = await shared(1, "deletion target");
    const referrer = await shared(2, "referrer", "See memory://1");
    await db
      .insert(memoryConnections)
      .values({ id: ulid(), fromMemory: referrer, toMemory: target, position: 4 });
    await stageUpdate(2, "Independent knowledge");
    const caller = session();
    await writeStagedMemory(
      db,
      caller,
      await resolveMemoryWriteDestination(db, caller),
      "delete_memory",
      { id: 1 },
      2,
      new Set(),
    );
    const analysis = await analyze();
    expect(
      memoryPublicationUnits(analysis.accepted).map((unit) =>
        unit[0]?.proposal === null ? "delete" : "update",
      ),
    ).toEqual(["update", "delete"]);
    stageApplyHooks.betweenUnits = async (index) => {
      if (index !== 0) return;
      await db
        .insert(memoryConnections)
        .values({ id: ulid(), fromMemory: referrer, toMemory: target, position: 4 });
      delete stageApplyHooks.betweenUnits;
    };
    const result = await publish(analysis);
    expect(result.status).toBe("conflict");
    if (result.status === "conflict")
      expect(result.conflicts[0]?.snapshot.categories).toContain("delete_referenced");
    expect((await db.select().from(memories).where(eq(memories.id, referrer)))[0]?.content).toBe(
      "Independent knowledge",
    );
    expect(
      (await db.select().from(memoryStages)).filter((h) => h.status === "applied"),
    ).toHaveLength(1);
    expect(await db.select().from(memories).where(eq(memories.id, target))).toHaveLength(1);
  });

  it("reanalyzes destination drift and resumes the first unsettled publication unit after lease loss", async () => {
    for (let i = 0; i < 18; i++) await save(`unit fact ${String(i)}`);
    const analysis = await analyze();
    expect(memoryPublicationUnits(analysis.accepted).map((unit) => unit.length)).toEqual([16, 2]);
    stageApplyHooks.betweenUnits = () => {
      throw new LeaseLostError();
    };
    await expect(publish(analysis)).rejects.toBeInstanceOf(LeaseLostError);
    expect(await db.select().from(memories)).toHaveLength(16);
    delete stageApplyHooks.betweenUnits;
    expect((await analyze()).accepted).toHaveLength(2);
    await publish(await analyze());
    expect(await db.select().from(memories)).toHaveLength(18);
    const id = await shared(100, "drift target", "first\nlast");
    await stageUpdate(100, "proposed first\nlast");
    const before = await analyze();
    await db
      .update(memories)
      .set({ content: "first\ncurrent last", version: 2 })
      .where(eq(memories.id, id));
    await publish(before);
    expect((await db.select().from(memories).where(eq(memories.id, id)))[0]?.content).toBe(
      "proposed first\ncurrent last",
    );
  });

  it("publishes child heads into goal heads with provenance, then publishes the goal to shared", async () => {
    const goal = await siblingTask(db, s, 2, { kind: "goal" });
    await db
      .update(tasks)
      .set({ goalTaskId: goal, parentTaskId: goal, relatedTaskId: goal })
      .where(eq(tasks.id, s.taskId));
    await save("Child reusable fact");
    const destination = { goalTaskId: goal };
    await publish(await analyze(destination), destination);
    expect(await db.select().from(memories)).toEqual([]);
    expect(await db.select().from(memoryStageContributions)).toHaveLength(1);
    expect((await db.select().from(memoryStages)).map((h) => h.status).sort()).toEqual([
      "applied",
      "pending",
    ]);
    await publish(await analyze("shared", goal), "shared", goal);
    expect(await db.select().from(memories)).toHaveLength(1);
    expect((await db.select().from(memoryStages)).every((h) => h.status === "applied")).toBe(true);
  });

  it("keeps child-to-goal changelog diffs private until the goal publishes", async () => {
    const goal = await siblingTask(db, s, 2, { kind: "goal" });
    const sibling = await siblingTask(db, s, 3, { relatedTaskId: goal, goalTaskId: goal });
    const detached = await siblingTask(db, s, 4, { relatedTaskId: goal });
    const grandchild = await siblingTask(db, s, 5, { relatedTaskId: sibling });
    const unrelated = await siblingTask(db, s, 6);
    await db.update(tasks).set({ promotedToBacklogAt: new Date() }).where(eq(tasks.id, detached));
    await db
      .update(tasks)
      .set({ goalTaskId: goal, parentTaskId: goal, relatedTaskId: goal })
      .where(eq(tasks.id, s.taskId));
    await shared(1, "public fact", "Public fact");
    await stageUpdate(1, "Unpublished goal-private fact");
    expect((await db.select().from(memoryChangelog))[0]?.stagedGoalTaskId).toBe(goal);
    await publish(await analyze({ goalTaskId: goal }), { goalTaskId: goal });
    const history = async (taskId: string, direct = false) => {
      const mock = makeMockServer();
      registerMemoryChangelogTool(
        mock.server,
        db,
        {
          ...session(),
          taskId,
          taskKind: direct ? "manager" : taskId === goal ? "goal" : "regular",
          source: direct ? "client_mcp" : "runtime",
        },
        wireRunner,
      );
      return (
        (await call(mock.handlers, "memory_changelog", { memoryId: 1, limit: 20 })).content[0]
          ?.text ?? ""
      );
    };
    expect(await history(s.taskId, true)).not.toContain("Unpublished goal-private fact");
    expect(await history(detached)).not.toContain("Unpublished goal-private fact");
    expect(await history(goal)).toContain("Unpublished goal-private fact");
    expect(await history(sibling)).toContain("Unpublished goal-private fact");
    expect(await history(grandchild)).toContain("Unpublished goal-private fact");
    expect(await history(unrelated)).not.toContain("Unpublished goal-private fact");
    const [origin] = (await db.select().from(memoryChangelog)).filter(
      (row) => row.taskId === s.taskId,
    );
    expect(origin).toMatchObject({ status: "applied", stagedGoalTaskId: goal });
    // Retention may unlink the originating stage before the goal publishes.
    await db
      .update(memoryChangelog)
      .set({ stageId: null })
      .where(eq(memoryChangelog.taskId, s.taskId));
    expect(await history(s.taskId, true)).not.toContain("Unpublished goal-private fact");
    await publish(await analyze("shared", goal), "shared", goal);
    expect(await history(s.taskId, true)).toContain("Unpublished goal-private fact");
    expect(
      (await db.select().from(memoryChangelog)).every((row) => row.stagedGoalTaskId === null),
    ).toBe(true);
  });

  it("backfills private child history from contribution destinations", async () => {
    const goal = await siblingTask(db, s, 2, { kind: "goal" });
    await db
      .update(tasks)
      .set({ goalTaskId: goal, parentTaskId: goal, relatedTaskId: goal })
      .where(eq(tasks.id, s.taskId));
    await shared(1);
    await stageUpdate(1, "Unpublished goal-private fact");
    await publish(await analyze({ goalTaskId: goal }), { goalTaskId: goal });
    await db.update(memoryChangelog).set({ stagedGoalTaskId: null });
    const migration = readFileSync(
      path.resolve(
        process.cwd(),
        "drizzle/migrations/20261023212533_backfill-memory-history-goal-destination/migration.sql",
      ),
      "utf8",
    );
    await pglite.exec(migration);
    expect(
      (await db.select().from(memoryChangelog)).every((row) => row.stagedGoalTaskId === goal),
    ).toBe(true);
    await db
      .update(memoryStages)
      .set({ status: "discarded" })
      .where(eq(memoryStages.ownerTaskId, goal));
    await db.update(memoryChangelog).set({ stagedGoalTaskId: null });
    await pglite.exec(migration);
    expect(
      (await db.select().from(memoryChangelog)).find((row) => row.taskId === s.taskId),
    ).toMatchObject({ status: "discarded", stagedGoalTaskId: goal });
  });

  it("carries no-op child history through a goal head instead of leaking or stranding it", async () => {
    const goal = await siblingTask(db, s, 2, { kind: "goal" });
    await db
      .update(tasks)
      .set({ goalTaskId: goal, parentTaskId: goal, relatedTaskId: goal })
      .where(eq(tasks.id, s.taskId));
    await shared(1, "public fact", "Public fact");
    await stageUpdate(1, "Unpublished intermediate fact");
    await stageUpdate(1, "Public fact");
    const destination = { goalTaskId: goal };
    await publish(await analyze(destination), destination);
    expect(await hasUnsettledHeads(db, goal)).toBe(true);
    expect(
      (await db.select().from(memoryChangelog))
        .filter((row) => row.taskId === s.taskId)
        .every((row) => row.stagedGoalTaskId === goal && row.status === "applied"),
    ).toBe(true);
    const final = await analyze("shared", goal);
    expect(final.noops).toHaveLength(1);
    await publish(final, "shared", goal);
    expect(
      (await db.select().from(memoryChangelog)).every((row) => row.stagedGoalTaskId === null),
    ).toBe(true);
    expect((await db.select().from(memories))[0]?.version).toBe(1);
  });

  it.each(["abandoned", "error_archived"] as const)(
    "discards private child history when the goal closes with %s",
    async (kind) => {
      const goal = await siblingTask(db, s, 2, { kind: "goal", status: "created" });
      await db
        .update(tasks)
        .set({ goalTaskId: goal, parentTaskId: goal, relatedTaskId: goal })
        .where(eq(tasks.id, s.taskId));
      await shared(1);
      await stageUpdate(1, "Unpublished goal-private fact");
      await publish(await analyze({ goalTaskId: goal }), { goalTaskId: goal });
      await installLegacyTaskStatusPreset(db, goal, kind === "abandoned" ? "cancelled" : "failed");
      const archivedAt = new Date();
      if (kind === "error_archived")
        await db.update(tasks).set({ errorArchivedAt: archivedAt }).where(eq(tasks.id, goal));
      const state = must(
        (await db.select().from(taskStates).where(eq(taskStates.taskId, goal)))[0],
        "state",
      );
      await discardTaskMemoryHeads(db, {
        taskId: goal,
        closureStamp: {
          kind,
          stamp:
            kind === "abandoned" ? state.phaseChangedAt.toISOString() : archivedAt.toISOString(),
        },
      });
      expect((await db.select().from(memoryChangelog)).map((row) => row.status)).toEqual([
        "discarded",
        "discarded",
      ]);
      expect((await db.select().from(memories))[0]?.content).toBe("Reusable shared knowledge");
    },
  );

  it("uses proposal-wins direct merging, recreates a deleted destination, and retains immutable conflicts", async () => {
    const id = await shared(1, "direct target", "base");
    await stageUpdate(1, "proposal wins");
    await db
      .update(memories)
      .set({ content: "overlapping destination", version: 2 })
      .where(eq(memories.id, id));
    await publish(await analyze("shared", s.taskId, "direct"));
    expect((await db.select().from(memories))[0]?.content).toBe("proposal wins");
    const id2 = await shared(2, "removed target");
    await stageUpdate(2, "recreated knowledge");
    await db.delete(memories).where(eq(memories.id, id2));
    await publish(await analyze("shared", s.taskId, "direct"));
    expect((await db.select().from(memories)).find((m) => m.seq === 2)?.content).toBe(
      "recreated knowledge",
    );
    await stageUpdate(1, "cannot replace immutable destination");
    await db.update(memories).set({ readOnly: true, version: 3 }).where(eq(memories.id, id));
    expect(
      (await analyze("shared", s.taskId, "direct")).conflicts[0]?.snapshot.categories,
    ).toContain("destination_immutable");
  });

  it("discards only the exact cancellation/archive stamp, preserves failed heads, and replays in bounded batches", async () => {
    await save();
    await discardTaskMemoryHeads(db, {
      taskId: s.taskId,
      closureStamp: { kind: "abandoned", stamp: new Date().toISOString() },
    });
    expect(await hasUnsettledHeads(db, s.taskId)).toBe(true);
    await installLegacyTaskStatusPreset(db, s.taskId, "cancelled");
    const state = must(
      (await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0],
      "closed state",
    );
    const original = must((await db.select().from(memoryStages))[0], "pending head");
    await db
      .insert(memoryStages)
      .values(Array.from({ length: 505 }, (_, i) => ({ ...original, id: ulid(), seq: i + 10 })));
    const stamp = { kind: "abandoned" as const, stamp: state.phaseChangedAt.toISOString() };
    await discardTaskMemoryHeads(db, { taskId: s.taskId, closureStamp: stamp });
    expect((await db.select().from(memoryStages)).every((h) => h.status === "discarded")).toBe(
      true,
    );
    expect((await db.select().from(memoryChangelog))[0]?.status).toBe("discarded");
    const revisions = (await db.select().from(memoryStages)).map((h) => h.revision);
    await discardTaskMemoryHeads(db, { taskId: s.taskId, closureStamp: stamp });
    expect((await db.select().from(memoryStages)).map((h) => h.revision)).toEqual(revisions);
  });

  it("arms discard atomically with archive markers, retains unarchived failures and pins unsettled heads", async () => {
    await save();
    expect(await hasWave1TaskRetentionPin(db, s.taskId)).toBe(true);
    await installLegacyTaskStatusPreset(db, s.taskId, "failed");
    const stamp = { kind: "error_archived" as const, stamp: new Date().toISOString() };
    await discardTaskMemoryHeads(db, { taskId: s.taskId, closureStamp: stamp });
    expect(await hasUnsettledHeads(db, s.taskId)).toBe(true);
    await expect(
      db.transaction(async (tx) => {
        await tx
          .update(tasks)
          .set({ errorArchivedAt: new Date(stamp.stamp) })
          .where(eq(tasks.id, s.taskId));
        await armMemoryStageDiscard(tx, { taskId: s.taskId, stamp });
        throw new Error("abort archive transaction");
      }),
    ).rejects.toThrow("abort archive transaction");
    expect(
      (await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]?.errorArchivedAt,
    ).toBeNull();
    expect(
      (await db.select().from(taskEffects)).filter((e) => e.effectKind === "memory_stage_discard"),
    ).toEqual([]);
    await db.transaction(async (tx) => {
      await tx
        .update(tasks)
        .set({ errorArchivedAt: new Date(stamp.stamp) })
        .where(eq(tasks.id, s.taskId));
      await armMemoryStageDiscard(tx, { taskId: s.taskId, stamp });
    });
    const [effect] = await db
      .update(taskEffects)
      .set({
        state: "leased",
        leaseToken: "discard-token",
        leaseExpiresAt: new Date(Date.now() + 60_000),
      })
      .where(eq(taskEffects.effectKind, "memory_stage_discard"))
      .returning();
    expect(await handleMemoryStageDiscard(db, must(effect, "discard effect"))).toEqual({
      outcome: "succeeded",
    });
    expect(await hasUnsettledHeads(db, s.taskId)).toBe(false);
    expect(await hasWave1TaskRetentionPin(db, s.taskId)).toBe(false);
  });

  it("migration re-arms exact dead repair heads and owns orphaned closed-success conflicts idempotently", async () => {
    const orphan = await siblingTask(db, s, 903, { status: "completed" });
    const heads = await db
      .insert(memoryStages)
      .values(
        [s.taskId, orphan].map((ownerTaskId, i) => ({
          id: ulid(),
          projectId: s.projectId,
          ownerTaskId,
          cycle: 1,
          seq: 900 + i,
          op: "create" as const,
          status: "conflict" as const,
          baseKind: "none" as const,
          description: "Durable conflict",
          content: "Proposal knowledge",
          kindId,
        })),
      )
      .returning();
    const head = must(heads[0], "dead obligation head");
    const deadId = ulid();
    await db.insert(taskEffects).values({
      id: deadId,
      taskId: s.taskId,
      effectKind: "memory_repair_coordinator",
      target: "dead-memory-attempt",
      originCycle: 1,
      state: "dead",
      lastError: "needs human resolution: runtime unavailable",
      retryGaveUpAt: new Date(),
      payload: {
        projectId: s.projectId,
        notice: {
          variant: "completion",
          resultAttemptId: "dead-memory-attempt",
          seqs: [{ seq: head.seq, categories: ["content"], path: "memory.md" }],
          heads: [{ stageId: head.id, revision: head.revision, seq: head.seq }],
        },
      },
    });
    await db.insert(taskEffects).values({
      id: ulid(),
      taskId: orphan,
      effectKind: "memory_stage_publish_direct",
      target: "published-with-conflicts",
      originCycle: 1,
      state: "succeeded",
    });
    const migration = readFileSync(
      path.resolve(
        "drizzle/migrations/20261024110947_rearm-memory-repair-obligations/migration.sql",
      ),
      "utf8",
    );
    await pglite.exec(migration);
    await pglite.exec(migration);
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, deadId)))[0],
    ).toMatchObject({ state: "pending", retryGaveUpAt: null, lastError: null });
    const repairs = await db
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.effectKind, "terminal_memory_repair"));
    expect(repairs).toHaveLength(1);
    expect(repairs[0]).toMatchObject({
      taskId: orphan,
      state: "pending",
      payload: {
        repairCycle: null,
        repairOnly: false,
        heads: [{ stageId: heads[1]?.id, revision: 1, seq: 901 }],
      },
    });
    expect(await hasWave1TaskRetentionPin(db, orphan)).toBe(true);
  });

  it("direct effect publication is stamp-fenced, preserves closed state and refuses expired lease renewal", async () => {
    await save();
    await installLegacyTaskStatusPreset(db, s.taskId, "completed");
    const state = must(
      (await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0],
      "closed state",
    );
    const stamp = { kind: "success" as const, stamp: state.phaseChangedAt.toISOString() };
    await db.transaction((tx) => armMemoryStagePublishDirect(tx, { taskId: s.taskId, stamp }));
    const [effect] = await db
      .update(taskEffects)
      .set({
        state: "leased",
        leaseToken: "publish-token",
        leaseExpiresAt: new Date(Date.now() - 1000),
      })
      .where(eq(taskEffects.effectKind, "memory_stage_publish_direct"))
      .returning();
    const exactEffect = must(effect, "direct effect");
    expect(
      await handleMemoryStagePublishDirect(db, {
        ...exactEffect,
        originCycle: exactEffect.originCycle + 1,
      }),
    ).toEqual({ outcome: "succeeded" });
    expect(await handleMemoryStagePublishDirect(db, must(effect, "direct effect"))).toEqual({
      outcome: "lost_lease",
    });
    expect(await db.select().from(memories)).toEqual([]);
    const [renewed] = await db
      .update(taskEffects)
      .set({ leaseExpiresAt: new Date(Date.now() + 60_000) })
      .where(eq(taskEffects.id, must(effect, "direct effect").id))
      .returning();
    expect(
      await handleMemoryStagePublishDirect(db, must(renewed, "renewed direct effect")),
    ).toEqual({ outcome: "succeeded" });
    expect(
      (await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0]?.outcome,
    ).toBe("success");
    expect(await db.select().from(memories)).toHaveLength(1);
  });

  it("stops analysis at the first due renewal that finds the lease lost and rejects a stale manifest without writes", async () => {
    for (let i = 0; i < 17; i++) await save(`lease batch ${String(i)}`);
    let clock = 0;
    const leased = {
      renew: () => (clock >= 10 ? Promise.reject(new LeaseLostError()) : Promise.resolve()),
    };
    stageApplyHooks.afterPrepareBatch = () => {
      clock = 10;
      return Promise.resolve();
    };
    // A margin as long as the lease makes every renewal check due.
    setMemoryApplicationLeaseTimingForTests({ seconds: 300, marginMs: 300_000 });
    try {
      await expect(
        analyzeTaskMemoryHeads(db, { ownerTaskId: s.taskId, destination: "shared", lease: leased }),
      ).rejects.toBeInstanceOf(LeaseLostError);
    } finally {
      setMemoryApplicationLeaseTimingForTests(undefined);
    }
    expect(await db.select().from(memories)).toEqual([]);
    delete stageApplyHooks.afterPrepareBatch;
    const head = must((await db.select().from(memoryStages))[0], "pending head");
    await expect(
      analyzeTaskMemoryHeads(db, {
        ownerTaskId: s.taskId,
        destination: "shared",
        lease,
        manifest: [{ stageId: head.id, revision: head.revision + 1 }],
      }),
    ).rejects.toBeInstanceOf(StageDriftError);
    expect((await db.select().from(memoryStages)).every((h) => h.status === "pending")).toBe(true);
  });

  it("repairs conflicts through agent writes with CAS and marker validation before publication", async () => {
    const id = await shared(1, "Repair target", "base");
    const staged = await stageUpdate(1, "proposal");
    await db.update(memories).set({ content: "current", version: 2 }).where(eq(memories.id, id));
    const analysis = await analyze();
    const { heads } = await db.transaction(async (tx) => {
      await lockNormalTaskCreation(tx, s.projectId);
      return recordMemoryConflicts(tx, { ownerTaskId: s.taskId, conflicts: analysis.conflicts });
    });
    const conflict = must(heads[0], "conflict");
    const repair = async (content: string, revision = conflict.revision) => {
      const caller = session();
      return writeStagedMemory(
        db,
        caller,
        await resolveMemoryWriteDestination(db, caller),
        "update_memory",
        {
          id: 1,
          version: `s${staged.stageId}.${String(revision)}`,
          content,
          rationale: "Resolve reusable knowledge",
        },
        2,
        new Set(),
      );
    };
    await expect(repair("<<<<<<< current\nunresolved")).rejects.toThrow(/markers/);
    expect((await db.select().from(memories))[0]?.content).toBe("current");
    await repair("Resolved agent knowledge");
    await expect(repair("Stale repair")).rejects.toThrow(/Memory changed/);
    await publish(await analyze());
    expect((await db.select().from(memories))[0]).toMatchObject({
      content: "Resolved agent knowledge",
      version: 3,
    });
    expect((await db.select().from(memoryChunks))[0]?.text).toBe("Resolved agent knowledge");
    expect((await db.select().from(memoryStages))[0]?.appliedContent).toBe(
      "Resolved agent knowledge",
    );
  });

  it("preserves immutable current content as an agent no-op and refuses active application", async () => {
    const id = await shared(1, "Immutable target", "base");
    const staged = await stageUpdate(1, "proposal");
    await db
      .update(memories)
      .set({ content: "current immutable", readOnly: true, version: 2 })
      .where(eq(memories.id, id));
    const analysis = await analyze();
    await db.transaction(async (tx) => {
      await lockNormalTaskCreation(tx, s.projectId);
      return recordMemoryConflicts(tx, { ownerTaskId: s.taskId, conflicts: analysis.conflicts });
    });
    const effectId = ulid();
    await db.insert(taskEffects).values({
      id: effectId,
      taskId: s.taskId,
      effectKind: "result_document_apply",
      target: "active-owner",
      originCycle: 1,
    });
    await expect(stageUpdate(1, "current immutable", `s${staged.stageId}.2`)).rejects.toThrow(
      /application in progress/,
    );
    await db.update(taskEffects).set({ state: "succeeded" }).where(eq(taskEffects.id, effectId));
    await expect(stageUpdate(1, "replacement", `s${staged.stageId}.2`)).rejects.toThrow(
      /immutable/,
    );
    await stageUpdate(1, "current immutable", `s${staged.stageId}.2`);
    await publish(await analyze());
    expect((await db.select().from(memories))[0]).toMatchObject({
      content: "current immutable",
      version: 2,
      readOnly: true,
    });
    expect((await db.select().from(memoryStages))[0]).toMatchObject({
      status: "applied",
      appliedContent: "current immutable",
      appliedVersion: "2",
    });
  });

  it("waits for the goal application and reroutes a detached goal child into shared", async () => {
    const goal = await siblingTask(db, s, 2, { kind: "goal" });
    await db
      .update(tasks)
      .set({ goalTaskId: goal, parentTaskId: goal, relatedTaskId: goal })
      .where(eq(tasks.id, s.taskId));
    await save("Detached reusable fact");
    const id = ulid();
    await db.insert(taskEffects).values({
      id,
      taskId: goal,
      effectKind: "result_document_apply",
      target: "goal-application",
      originCycle: 1,
    });
    await expect(analyze({ goalTaskId: goal })).rejects.toThrow(/application in progress/);
    await db.update(taskEffects).set({ state: "succeeded" }).where(eq(taskEffects.id, id));
    const before = await analyze({ goalTaskId: goal });
    await db.update(tasks).set({ promotedToBacklogAt: new Date() }).where(eq(tasks.id, s.taskId));
    await publish(before, { goalTaskId: goal });
    expect(await db.select().from(memories)).toHaveLength(1);
    expect(await db.select().from(memoryStageContributions)).toEqual([]);
  });

  it("gets conflicted deletes without ranking them, then accepts update-to-keep or rm-to-confirm", async () => {
    const id = await shared(1, "Delete conflict knowledge", "Current knowledge remains available.");
    const staged = await stageUpdate(1, "Proposed temporary knowledge.");
    const current = {
      description: "Delete conflict knowledge",
      content: "Current knowledge remains available.",
      kindId,
      visibility: MEMORY_VISIBILITY_ALL,
      version: "1",
    };
    const snapshot = {
      base: current,
      current,
      proposed: null,
      markerContent:
        "<<<<<<< current\nCurrent knowledge remains available.\n=======\n\n>>>>>>> proposed",
      categories: ["delete_changed"],
    };
    await db
      .update(memoryStages)
      .set({ op: "delete", status: "conflict", revision: 2, conflict: snapshot })
      .where(eq(memoryStages.id, staged.stageId));
    const token = `s${staged.stageId}.2`;
    const conflicted = must(
      await findEffectiveMemory(db, s.projectId, 1, [s.taskId], 2),
      "conflicted delete",
    );
    expect(conflicted.versionToken).toBe(token);
    expect(conflicted.content).toBe(snapshot.markerContent);
    expect(
      await searchMemoriesForRole(db, {
        projectId: s.projectId,
        roleKind: "coordinator",
        visibleStageOwnerIds: [s.taskId],
        mode: "lexical",
        query: "knowledge",
        limit: 10,
        skip: 0,
      }),
    ).toEqual([]);
    expect(
      await effectiveMemoryReadDb(db, s.projectId, [s.taskId]).select().from(memories),
    ).toEqual([]);
    expect(
      (
        await effectiveMemoryReadDb(db, s.projectId, [s.taskId], { includeConflictedDeletes: true })
          .select()
          .from(memories)
      )[0]?.content,
    ).toBe(snapshot.markerContent);
    const mock = makeMockServer();
    registerMemoryTools(mock.server, db, session(), wireRunner, new Set(), undefined, true);
    const fetched = await call(mock.handlers, "get_memory", { id: 1 });
    expect(fetched.content[0]?.text).toContain(`version: ${token}`);
    expect(fetched.content[0]?.text).toContain(snapshot.markerContent);
    expect(
      (
        await call(mock.handlers, "update_memory", {
          id: 1,
          version: token,
          content: current.content,
          rationale: "Keep current knowledge",
        })
      ).isError,
    ).not.toBe(true);
    expect((await db.select().from(memoryStages))[0]).toMatchObject({
      op: "update",
      status: "pending",
      baseVersion: 1,
      revision: 3,
      conflict: null,
    });
    await db
      .update(memoryStages)
      .set({ op: "delete", status: "conflict", revision: 4, conflict: snapshot })
      .where(eq(memoryStages.id, staged.stageId));
    expect(
      (await call(mock.handlers, "delete_memory", { id: 1, version: `s${staged.stageId}.4` }))
        .isError,
    ).not.toBe(true);
    expect((await db.select().from(memoryStages))[0]).toMatchObject({
      op: "delete",
      status: "pending",
      baseVersion: 1,
      revision: 5,
      conflict: null,
    });
    expect(await findEffectiveMemory(db, s.projectId, 1, [s.taskId], 2)).toBeUndefined();
    expect((await db.select().from(memories))[0]?.id).toBe(id);
  });

  it("publishes a 17-head SCC indivisibly and settles large no-op manifests in leading bounded units", async () => {
    const created = [];
    for (let i = 0; i < 17; i++) created.push(await save(`Cycle fact ${String(i)}`));
    for (let i = 0; i < created.length; i++) {
      const item = must(created[i], "cycle source"),
        target = must(created[(i + 1) % created.length], "cycle target");
      await db
        .update(memoryStages)
        .set({
          content: `See memory://${String(target.id)}`,
          references: [{ seq: target.id, label: null, position: 4 }],
          indexDigest: null,
        })
        .where(eq(memoryStages.id, item.stageId));
    }
    const analysis = await analyze();
    expect(memoryPublicationUnits(analysis.accepted).map((unit) => unit.length)).toEqual([17]);
    await publish(analysis);
    expect(await db.select().from(memoryConnections)).toHaveLength(17);
    for (const item of created) {
      const sharedRow = must(
        (await db.select().from(memories).where(eq(memories.seq, item.id)))[0],
        "published memory",
      );
      await stageUpdate(item.id, sharedRow.content);
    }
    const noops = await analyze();
    expect(noops.noops).toHaveLength(17);
    const unsettled: number[] = [];
    stageApplyHooks.betweenUnits = async () => {
      unsettled.push(
        (await db.select().from(memoryStages)).filter((h) => h.status === "pending").length,
      );
    };
    await publish(noops);
    expect(unsettled).toEqual([1, 0]);
    expect((await db.select().from(memories)).every((row) => row.version === 1)).toBe(true);
  });

  it("rebases agent conflict resolution onto the presented current snapshot and requires an explicit conflicted description", async () => {
    const id = await shared(1, "base description", "base content");
    const staged = await stageUpdate(1, "proposed content");
    await db
      .update(memories)
      .set({ description: "destination description", content: "destination content", version: 2 })
      .where(eq(memories.id, id));
    const result = await analyze();
    const { heads } = await db.transaction(async (tx) => {
      await lockNormalTaskCreation(tx, s.projectId);
      return recordMemoryConflicts(tx, { ownerTaskId: s.taskId, conflicts: result.conflicts });
    });
    const head = must(heads[0], "conflicted head");
    const [row] = await db.select().from(memoryStages).where(eq(memoryStages.id, head.stageId));
    if (!row?.conflict) throw new Error("conflict missing");
    await db
      .update(memoryStages)
      .set({
        conflict: { ...row.conflict, categories: [...row.conflict.categories, "description"] },
      })
      .where(eq(memoryStages.id, head.stageId));
    const caller = session(),
      destination = await resolveMemoryWriteDestination(db, caller);
    const token = `s${staged.stageId}.${String(head.revision)}`;
    await expect(
      writeStagedMemory(
        db,
        caller,
        destination,
        "update_memory",
        { id: 1, version: token, content: "resolved body" },
        2,
        new Set(),
      ),
    ).rejects.toThrow("pass --desc");
    await expect(
      writeStagedMemory(
        db,
        caller,
        destination,
        "update_memory",
        {
          id: 1,
          version: token,
          description: "chosen description",
          content: "<<<<<<< current\nmarkers",
        },
        2,
        new Set(),
      ),
    ).rejects.toThrow("Resolve memory conflict markers");
    await writeStagedMemory(
      db,
      caller,
      destination,
      "update_memory",
      {
        id: 1,
        version: token,
        description: "chosen description",
        content: "resolved body",
        rationale: "resolve staged conflict",
      },
      2,
      new Set(),
    );
    expect((await db.select().from(memoryStages))[0]).toMatchObject({
      status: "pending",
      revision: head.revision + 1,
      baseDescription: "destination description",
      baseContent: "destination content",
      baseVersion: 2,
      description: "chosen description",
      content: "resolved body",
      conflict: null,
    });
    expect((await db.select().from(memories))[0]?.content).toBe("destination content");
  });

  it("settles an immutable destination through unchanged content while dropping all staged metadata edits", async () => {
    const id = await shared(1, "current label", "base content");
    const staged = await stageUpdate(1, "proposed content");
    await db
      .update(memories)
      .set({
        readOnly: true,
        description: "immutable label",
        content: "immutable current",
        visibility: 2 | MEMORY_VISIBILITY_MANAGER,
        version: 2,
      })
      .where(eq(memories.id, id));
    const result = await analyze();
    const { heads } = await db.transaction(async (tx) => {
      await lockNormalTaskCreation(tx, s.projectId);
      return recordMemoryConflicts(tx, { ownerTaskId: s.taskId, conflicts: result.conflicts });
    });
    const head = must(heads[0], "conflict");
    const caller = session(),
      destination = await resolveMemoryWriteDestination(db, caller);
    const token = `s${staged.stageId}.${String(head.revision)}`;
    await expect(
      writeStagedMemory(
        db,
        caller,
        destination,
        "update_memory",
        { id: 1, version: token, content: "different" },
        2,
        new Set(),
      ),
    ).rejects.toThrow("immutable");
    await writeStagedMemory(
      db,
      caller,
      destination,
      "update_memory",
      { id: 1, version: token, content: "immutable current", description: "discard this metadata" },
      2,
      new Set(),
    );
    expect((await db.select().from(memoryStages))[0]).toMatchObject({
      status: "pending",
      description: "immutable label",
      content: "immutable current",
      kindId,
      visibility: 2 | MEMORY_VISIBILITY_MANAGER,
      baseDescription: "immutable label",
      baseContent: "immutable current",
      baseVisibility: 2 | MEMORY_VISIBILITY_MANAGER,
    });
    expect((await db.select().from(memories))[0]?.readOnly).toBe(true);
  });

  it("performs no stage query for direct shared searches and one indexed probe for empty stage views", async () => {
    await shared(1, "searchable knowledge");
    const observed = observeTestDatabase(pglite);
    await searchMemoriesForRole(observed.db, {
      projectId: s.projectId,
      roleKind: "manager",
      mode: "lexical",
      query: "knowledge",
      limit: 10,
      skip: 0,
    });
    expect(observed.queries.some((query) => query.sql.includes("memory_stages"))).toBe(false);
    observed.queries.length = 0;
    await searchMemoriesForRole(observed.db, {
      projectId: s.projectId,
      roleKind: "coordinator",
      mode: "lexical",
      query: "knowledge",
      visibleStageOwnerIds: [s.taskId],
      limit: 10,
      skip: 0,
    });
    expect(observed.queries.filter((query) => query.sql.includes("memory_stages"))).toHaveLength(1);
    observed.queries.length = 0;
    await searchMemoriesForRole(observed.db, {
      projectId: s.projectId,
      roleKind: "coordinator",
      mode: "rrf",
      query: "knowledge",
      visibleStageOwnerIds: [s.taskId],
      limit: 10,
      skip: 0,
    });
    expect(observed.queries.filter((query) => query.sql.includes("memory_stages"))).toHaveLength(1);
  });
});
describe("bounded model-free write advice", () => {
  let db: TestDb;
  let pglite: PGlite;
  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
  });
  afterEach(async () => destroyTestDatabase(pglite));

  it("uses ANN top-k even with PPR selected and recaptures only exact facts", async () => {
    const s = await scaffoldTask(db);
    const rows = Array.from({ length: 70 }, (_, i) => ({
      seq: i + 1,
      description: `candidate ${String(i)}`,
      content: `body ${String(i)}`,
      taskId: null,
    }));
    await seedScoped(db, s, rows);
    const seeded = await db.select().from(memories).where(eq(memories.projectId, s.projectId));
    const vec = (axis: number) => Array.from({ length: 384 }, (_, i) => (i === axis ? 1 : 0));
    await db.insert(memoryChunks).values(
      seeded.map((row) => ({
        id: ulid(),
        memoryId: row.id,
        chunkIndex: 0,
        kind: "entity",
        text: row.content,
        charStart: 0,
        charEnd: row.content.length,
        vector: vec(0),
      })),
    );
    const self = must(seeded[0], "source");
    const input = {
      ranker: "pagerank",
      projectId: s.projectId,
      selfMemoryId: self.id,
      querySeq: self.seq,
      queryVecs: [vec(0)],
      threshold: 0.9,
      maxSuggestions: 4,
      knnK: 8,
      edgeMin: 0,
      visibilityBit: MEMORY_VISIBILITY_WORKER,
    } satisfies Parameters<typeof suggestRelatedForWrite>[1];
    const observed = observeTestDatabase(pglite);
    const ranking = await suggestRelatedForWrite(observed.db, input);
    expect(ranking.suggestions).toHaveLength(4);
    expect(ranking.readSet.eligibleChunks).toHaveLength(WRITE_ADVICE_NEIGHBORS);
    expect(ranking.readSet.candidates.length).toBeLessThanOrEqual(WRITE_ADVICE_NEIGHBORS);
    expect(ranking.readSet.edges).toEqual([]);
    expect(ranking.readSet.ann).toEqual([]);
    expect(observed.queries.some((q) => q.sql.includes("memory_chunk_neighbors"))).toBe(false);
    expect(
      observed.queries
        .filter((q) => q.sql.startsWith("select"))
        .every((q) => /limit| in \(/i.test(q.sql)),
    ).toBe(true);
    observed.queries.length = 0;
    const unrelated = must(
      seeded.find(
        (row) =>
          row.id !== self.id &&
          !ranking.readSet.candidates.some((candidate) => candidate.id === row.id),
      ),
      "unread candidate",
    );
    await db
      .update(memories)
      .set({ content: "irrelevant drift" })
      .where(eq(memories.id, unrelated.id));
    expect(await recaptureRelatedReadSet(observed.db, input, ranking.readSet)).toEqual(
      ranking.readSet,
    );
    expect(observed.queries.every((q) => !q.sql.includes("<=>"))).toBe(true);
    const candidate = must(ranking.readSet.candidates[0], "read candidate");
    await db.update(memories).set({ visibility: 4 }).where(eq(memories.id, candidate.id));
    expect(await recaptureRelatedReadSet(observed.db, input, ranking.readSet)).not.toEqual(
      ranking.readSet,
    );
  });
});
