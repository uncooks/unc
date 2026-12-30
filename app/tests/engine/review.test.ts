import { applyDormancyPark } from "@/server/task-state/seams/dormancy";
import { seedClientMcpAgent } from "../helpers/client-mcp-agent-fixture";
import { acceptRuntimeCommand, checkedSpyOn } from "../helpers/runtime-command-mocks";
import { dbNow, dbNowPlus } from "@/server/db/sql-clock";
import { agentDataRemovals } from "@/server/db/schema";
import { requestAgentDataRemoval, removalPending } from "@/server/engine/agent-data-removal";
import { settleAgentDataRemoval } from "@/server/engine/agent-data-removal-settlement";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { updateTaskPolicy } from "../helpers/fixtures";
import { handleTerminalMemoryRepair } from "@/server/engine/memory/terminal-repair";
import { terminalMemoryRepairPayloadSchema } from "@/server/engine/memory/terminal-repair-contract";
import { isTerminalMemoryRepairOnly } from "@/server/engine/memory/terminal-repair-owner";
import {
  armMemoryStagePublishDirect,
  handleMemoryStagePublishDirect,
} from "@/server/engine/memory/stage-effects";
import { writeStagedMemory } from "@/server/engine/memory/stage-store";
import { resolveMemoryWriteDestination } from "@/server/engine/memory/stage-context";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { buildMcpSession } from "../helpers/fixtures";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
import { handleMcpRequest } from "@/server/mcp/handler";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import {
  provisionRepairCoordinator,
  armRepairCoordinatorObligation,
  handleRepairCoordinatorObligation,
  rearmResultMemoryRepairAfterManagerResolution,
} from "@/server/engine/memory/repair-coordinator";
import { armMemoryConflictMaterialize } from "@/server/engine/memory/conflict-materialization";
import { claimEffects } from "@/server/task-state/effects/claim";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { recheckEffectExecution } from "@/server/task-state/effects/pre-execution";
import { sweepExpiredLeases } from "@/server/task-state/effects/recovery";
import { mutateTaskPresentationInTransaction } from "@/server/task-state/presentation-mutation";
import { serializeProjectionMutationInput } from "@/server/task-state/transition-input";
import {
  backfillTerminalTeardownEffects,
  terminalTeardownBackfillKey,
  TERMINAL_STOP_REASON,
} from "@/server/engine/terminal-teardown-backfill";
import { runDueWorkJobBatch } from "@/server/scheduler/due-work";
import { registerSchedulerDueWorkJobs } from "@/server/scheduler/due-work-jobs";
import { must } from "../helpers/assert";
import { migrationStatements } from "../helpers/migration-sql";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  memories,
  memoryKinds,
  memoryStages,
  resultAttempts,
  taskResults,
} from "@/server/db/schema";
import type { RepairCoordinatorObligationInput } from "@/server/engine/memory/repair-coordinator-contract";
import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { confirmTestAgentDataRemoval, connectTestRuntime } from "../helpers/runtime-fixtures";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { describe, expect, it, beforeEach, vi, afterEach } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  events,
  pendingAgentInputs,
  projects,
  runtimes,
  taskEffects,
  taskFollowupCycleOwners,
  taskAttachments,
  taskEffectOrigins,
  taskStates,
  tasks,
  todos,
} from "@/server/db/schema";
import {
  handleTaskQuiescence,
  reopenCompletedTaskForAgent,
  reopenConversationalTaskForAgent,
  withReviewExitPrelockRetry,
} from "@/server/engine/review";
import { ValidationCancellationConflictError } from "@/server/engine/validation-cancellation-errors";
import { SHARED_POLICY_ATTEMPTS, useFakeContentionClock } from "../helpers/contention-clock";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import {
  scaffoldTask as scaffold,
  seedCoveringUserChat,
  type ScaffoldOpts,
} from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import {
  activeAgentsSignal,
  identifiedRuntimeSignal,
  testSignalContext,
} from "../helpers/runtime-signal";
import { resolveTaskState } from "@/server/task-state/resolve";
import { runGuardedReopenCommand } from "@/server/task-state/terminal-writers";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { lifecycleEffectOriginKey } from "@/server/task-state/effects/arm";
import {
  appendAndProjectAgentLifecycle,
  appendAndProjectTaskLifecycle,
} from "@/server/lifecycle/projector";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import { grantDocumentAttachmentAsHuman } from "@/server/engine/document-attachments";
import { createDocumentAsHuman, saveDocumentAsHuman } from "@/server/engine/documents";

vi.mock("@/server/engine/memory/conflict-materialization", { spy: true });

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const { acceptCommandWithAck, checkedCommandWithAckMock } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
    isRuntimeConnected: vi.fn(() => true),
    sendCommandWithAck: checkedCommandWithAckMock(acceptCommandWithAck),
    DEFAULT_COMMAND_TIMEOUT_MS: 5000,
  };
});

vi.mock("@/server/runtime/commands", { spy: true });

vi.mock("@/server/engine/lifecycle", { spy: true });

vi.mock("@/server/mcp/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/mcp/auth")>()),
  signMcpJwt: vi.fn(() => Promise.resolve("test-jwt-token")),
  getMcpJwtSecret: vi.fn(() => "test-secret"),
}));

/** Tool names the real MCP endpoint lists for one coordinator spawn. */
async function listedCoordinatorTools(
  s: { projectId: string; taskNumber: number },
  agent: { wireName: string; executionGeneration: number },
): Promise<string[]> {
  const { signMcpJwt: sign } =
    await vi.importActual<typeof import("@/server/mcp/auth")>("@/server/mcp/auth");
  const token = await sign(
    {
      sub: agent.wireName,
      task: formatTaskSessionClaimForTest(s.taskNumber),
      projectId: s.projectId,
      role: "coordinator",
      executionGeneration: agent.executionGeneration,
    },
    "test-secret",
  );
  const response = await handleMcpRequest(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "mcp-protocol-version": "2024-11-05",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }),
  );
  const body = (await response.json()) as { result?: { tools?: { name: string }[] } };
  if (!body.result?.tools) throw new Error(`tools/list failed: ${JSON.stringify(body)}`);
  return body.result.tools.map((tool) => tool.name);
}

import { sendRuntimeCommand, CommandAckRejectedError } from "@/server/runtime/commands";
import * as runtimeCommands from "@/server/runtime/commands";
import {
  authorityForRuntime,
  isRuntimeConnected,
  registerStubRuntimeSocket,
} from "@/server/runtime/connection";
import {
  buildInitialPrompt,
  buildCoordinatorInitialPrompt,
  executeSpawnWorker,
} from "@/server/engine/lifecycle";
import { readTaskStatus } from "../helpers/task-lifecycle";

afterEach(() => {
  vi.mocked(sendRuntimeCommand).mockReset();
  vi.mocked(executeSpawnWorker).mockReset();
  vi.mocked(executeSpawnWorker).mockResolvedValue(undefined);
  vi.mocked(buildCoordinatorInitialPrompt).mockReset();
  vi.mocked(buildCoordinatorInitialPrompt).mockResolvedValue("test-initial-prompt");
});

beforeEach(() => {
  checkedSpyOn(runtimeCommands, "sendRuntimeCommand").mockImplementation(acceptRuntimeCommand);
  vi.mocked(armMemoryConflictMaterialize).mockResolvedValue(undefined);
  vi.mocked(executeSpawnWorker).mockResolvedValue(undefined);
  vi.mocked(buildCoordinatorInitialPrompt).mockResolvedValue("test-initial-prompt");
  vi.mocked(buildInitialPrompt).mockResolvedValue("test-initial-prompt");
  process.env.VITEST = "true";
});

function scaffoldTask(db: Parameters<typeof scaffold>[0], opts?: ScaffoldOpts) {
  return scaffold(db, { freezeGitExecution: true, ...opts });
}

describe("quiescence without Result authority", () => {
  it("keeps ordinary work running when all agents are idle", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "idle" });

      await handleTaskQuiescence(db, s.taskId);

      const taskRows = await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1);
      expect(await readTaskStatus(db, taskRows[0]?.id)).toBe("running");

      const eventRows = await db.select().from(events).where(eq(events.taskId, s.taskId));
      const reviewEvent = eventRows.find((e) => e.eventType === "SystemAutoReview");
      expect(reviewEvent).toBeUndefined();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // The dead-worker wedge: an `errored` worker stays in the live set, so the
  // assignment todo is uncompletable, so retirement must still clear it. A
  // submitted Result remains the only way to enter deliverable assessment.
  it("retires an errored assignment owner without inventing Result review", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "errored" });
      const worker = s.worker;
      if (!worker) throw new Error("scaffold: expected worker");
      await db.insert(todos).values({
        id: ulid(),
        taskId: s.taskId,
        seq: 1,
        content: "do the thing",
        kind: "assignment",
        targetType: "agent",
        targetAgentId: worker.id,
        createdByAgentId: s.coordinator.id,
      });

      await handleTaskQuiescence(db, s.taskId);
      expect(
        await readTaskStatus(
          db,
          (await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0]?.id,
        ),
      ).toBe("running");

      const { retireAgent } = await import("@/server/engine/agent-retire");
      // Parked on a provider retry when it is retired: the deadline must not outlive it.
      await db
        .update(agents)
        .set({ retryNotBefore: new Date(Date.now() + 3_600_000), retryReason: "overloaded" })
        .where(eq(agents.id, worker.id));
      const [workerRow] = await db.select().from(agents).where(eq(agents.id, worker.id));
      if (!workerRow) throw new Error("worker row missing");
      await retireAgent(db, workerRow, {
        reason: "worker retired by coordinator",
        source: "agent",
      });
      expect((await db.select().from(agents).where(eq(agents.id, worker.id)))[0]).toMatchObject({
        retryNotBefore: null,
        retryReason: null,
      });
      // Retirement notifies the coordinator through the durable delivery queue.
      // Model that notice being consumed before the coordinator idles again.
      await db.delete(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId));

      await handleTaskQuiescence(db, s.taskId);
      expect(
        await readTaskStatus(
          db,
          (await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0]?.id,
        ),
      ).toBe("running");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("not running → no transition", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        coordinatorState: "idle",
        withWorker: false,
        taskStatus: "completed",
      });

      await handleTaskQuiescence(db, s.taskId);

      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "closed",
        outcome: "success",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("some working → no transition", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "working" });

      await handleTaskQuiescence(db, s.taskId);

      const taskRows = await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1);
      expect(await readTaskStatus(db, taskRows[0]?.id)).toBe("running");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps ordinary work running when one agent exited and the rest are idle", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "unknown" });

      await handleTaskQuiescence(db, s.taskId);

      const taskRows = await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1);
      expect(await readTaskStatus(db, taskRows[0]?.id)).toBe("running");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("worker with incomplete todos → no transition even if all agents idle", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "idle" });
      if (!s.worker) throw new Error("expected worker");
      await db.insert(todos).values({
        id: ulid(),
        taskId: s.taskId,
        seq: 1,
        content: "unfinished",
        completed: false,
        kind: "todo",
        targetType: "agent",
        targetAgentId: s.worker.id,
        createdByAgentId: s.worker.id,
      });

      await handleTaskQuiescence(db, s.taskId);

      const taskRows = await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1);
      expect(await readTaskStatus(db, taskRows[0]?.id)).toBe("running");

      const eventRows = await db.select().from(events).where(eq(events.taskId, s.taskId));
      const reviewEvents = eventRows.filter((e) => e.eventType === "SystemAutoReview");
      expect(reviewEvents).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("concurrent callers do not create a SystemAutoReview event", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "idle" });

      await Promise.all([
        handleTaskQuiescence(db, s.taskId),
        handleTaskQuiescence(db, s.taskId),
        handleTaskQuiescence(db, s.taskId),
      ]);

      const taskRows = await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1);
      expect(await readTaskStatus(db, taskRows[0]?.id)).toBe("running");

      const eventRows = await db.select().from(events).where(eq(events.taskId, s.taskId));
      const reviewEvents = eventRows.filter((e) => e.eventType === "SystemAutoReview");
      expect(reviewEvents).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// reopenCompletedTaskForAgent
// ─────────────────────────────────────────────────────────────────────────────

describe("reopenCompletedTaskForAgent", () => {
  async function closeTaskWithLifecycle(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    taskId: string,
    cause: "user" | "conversation" | "pr_merged" = "user",
    options: { confirmCoordinator?: boolean } = {},
  ): Promise<string> {
    const state = await resolveTaskState(db, taskId);
    if (!state) throw new Error("task state missing");
    await claimTaskCloseTransition(db, taskId, {
      status: "completed",
      cause,
      commandId: `test:review-lifecycle-close:${taskId}:${ulid()}`,
      ingress: "browser",
      expectedRevision: state.revision,
      eagerDevNotification: false,
    });
    const closed = await resolveTaskState(db, taskId);
    if (closed?.phase !== "closed") throw new Error("lifecycle close did not apply");
    const [closedProjection] = await db
      .select({ lifecycleEventId: taskStates.lastLifecycleEventId })
      .from(taskStates)
      .where(eq(taskStates.taskId, taskId));
    if (!closedProjection?.lifecycleEventId) throw new Error("lifecycle close owner is missing");
    if (options.confirmCoordinator !== false) {
      const [coord] = await db
        .select()
        .from(agents)
        .where(and(eq(agents.taskId, taskId), eq(agents.wireName, "coordinator")));
      if (coord?.runtimeId) await confirmTestAgentDataRemoval(db, coord.runtimeId, coord.id);
    }
    return closedProjection.lifecycleEventId;
  }

  beforeEach(() => {
    vi.mocked(isRuntimeConnected).mockReturnValue(true);
    vi.mocked(sendRuntimeCommand).mockResolvedValue({
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "commandAck",
      commandId: "test",
      accepted: true,
    });
  });

  async function setupWithRuntime(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    accountId: string,
    coordinatorId: number,
    taskId: string,
  ) {
    const { runtimeId } = await createTestRuntime(db, { accountId });
    // Must be "connected" for resolveTaskRuntime; also populate availableAdapters
    // so the adapter+model validation inside reopenCompletedTaskForAgent passes.
    const { runtimes } = await import("@/server/db/schema");
    await db
      .update(runtimes)
      .set({
        status: "connected",
        availableAdapters: [
          { id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
        ],
      })
      .where(eq(runtimes.id, runtimeId));
    await connectTestRuntime(db, runtimeId);
    await db
      .update(agents)
      .set({ runtimeId, agentConfig: { type: "claude", model: "sonnet" } })
      .where(eq(agents.id, coordinatorId));
    // Pin the task so resolveTaskRuntime finds the right runtime
    await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, taskId));
    return runtimeId;
  }

  it.each([
    { mode: "code", mutable: false, stranded: false },
    { mode: "conversation", mutable: false, stranded: false },
    { mode: "code", mutable: true, stranded: false },
    { mode: "conversation", mutable: true, stranded: false },
    { mode: "code", mutable: true, stranded: true },
    { mode: "conversation", mutable: true, stranded: true },
  ] as const)(
    "final manager repair retires an ACKed unclaimed notice and recloses $mode (mutable=$mutable, stranded=$stranded)",
    async ({ mode, mutable, stranded }) => {
      const priorArm =
        vi.mocked(armMemoryConflictMaterialize).getMockImplementation() ??
        (() => Promise.resolve());
      const { db, pglite } = await createTestDatabase();
      try {
        const real = await vi.importActual<
          typeof import("@/server/engine/memory/conflict-materialization")
        >("@/server/engine/memory/conflict-materialization");
        vi.mocked(armMemoryConflictMaterialize).mockImplementation(
          real.armMemoryConflictMaterialize,
        );
        const s = await scaffoldTask(db, {
          taskStatus: "running",
          coordinatorState: "unknown",
          withWorker: false,
          repository: mode === "conversation" ? false : undefined,
        });
        if (mode === "conversation")
          await db
            .update(tasks)
            .set({ kind: "collab", deliveryCode: "not_required", resultRequirement: "optional" })
            .where(eq(tasks.id, s.taskId));
        await setupWithRuntime(db, s.accountId, s.coordinator.id, s.taskId);
        await closeTaskWithLifecycle(
          db,
          s.taskId,
          mode === "conversation" ? "conversation" : "pr_merged",
        );
        const [closed] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
        if (!closed) throw new Error("Closed projection missing");
        const kindId = ulid(),
          memoryId = ulid(),
          stageId = ulid();
        await db
          .insert(memoryKinds)
          .values({ id: kindId, projectId: s.projectId, name: "entity", description: "Entities" });
        await db.insert(memories).values({
          id: memoryId,
          projectId: s.projectId,
          seq: 1,
          description: "Immutable knowledge",
          content: mutable
            ? "x".repeat(3000) + "\n\nMiddle\n\nOmega"
            : "Current immutable knowledge",
          readOnly: !mutable,
          kindId,
          version: 2,
          visibility: 15,
        });
        await db.insert(memoryStages).values({
          id: stageId,
          projectId: s.projectId,
          ownerTaskId: s.taskId,
          cycle: closed.cycle,
          seq: 1,
          memoryId,
          op: "update",
          baseKind: "shared",
          baseVersion: 1,
          baseContent: mutable ? "Alpha\n\nMiddle\n\nOmega" : "Original knowledge",
          baseDescription: "Immutable knowledge",
          baseKindId: kindId,
          baseVisibility: 15,
          content: mutable ? "Alpha\n\nMiddle\n\n" + "z".repeat(3000) : "Proposed knowledge",
          description: "Immutable knowledge",
          kindId,
        });
        const stamp = { kind: "success" as const, stamp: closed.phaseChangedAt.toISOString() };
        await db.transaction((tx) => armMemoryStagePublishDirect(tx, { taskId: s.taskId, stamp }));
        async function claim(kind: "memory_stage_publish_direct" | "terminal_memory_repair") {
          const [effect] = await db
            .update(taskEffects)
            .set({
              state: "leased",
              leaseToken: ulid(),
              leaseExpiresAt: new Date(Date.now() + 300000),
            })
            .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, kind)))
            .returning();
          if (!effect) throw new Error("Effect missing");
          return effect;
        }
        const direct = await claim("memory_stage_publish_direct");
        expect(await handleMemoryStagePublishDirect(db, direct)).toEqual({ outcome: "succeeded" });
        await db
          .update(taskEffects)
          .set({ state: "succeeded", leaseToken: null, leaseExpiresAt: null })
          .where(eq(taskEffects.id, direct.id));
        expect((await db.select().from(memoryStages))[0]).toMatchObject({
          status: "conflict",
          revision: 2,
        });
        if (mutable)
          expect((await db.select().from(memoryStages))[0]?.conflict?.categories).toContain(
            "size_limit",
          );

        const repair = await claim("terminal_memory_repair");
        expect(await handleTerminalMemoryRepair(db, repair)).toEqual({
          outcome: "retry_scheduled",
        });
        const [reopened] = await db
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, s.taskId));
        expect(reopened).toMatchObject({ phase: "execute", cycle: 2, outcome: null });
        expect(await isTerminalMemoryRepairOnly(db, s.taskId)).toBe(true);
        const [notice] = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, s.taskId));
        if (!notice?.materialization) throw new Error("Missing original terminal prerequisite");
        const [oldMaterializer] = await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, s.taskId),
              eq(taskEffects.effectKind, "memory_conflict_materialize"),
              sql`${taskEffects.payload}->>'pendingInputId' = ${notice.id}`,
            ),
          );
        if (!oldMaterializer) throw new Error("Missing original materializer");
        await db
          .update(taskEffects)
          .set({
            state: "succeeded",
            attemptState: "acked",
            leaseToken: null,
            leaseExpiresAt: null,
          })
          .where(eq(taskEffects.id, oldMaterializer.id));
        await db
          .update(pendingAgentInputs)
          .set({
            materialization: {
              ...notice.materialization,
              status: "materialized",
              ackedBatches: notice.materialization.heads.map(
                (h) => `${h.stageId}.${String(h.revision)}`,
              ),
            },
          })
          .where(eq(pendingAgentInputs.id, notice.id));
        expect(notice.dispatchClaimedAt).toBeNull();
        expect(notice.payload).toContain("memory-repair-only cycle");
        expect(notice.payload).toContain("do not call submit_result");
        expect(notice.payload).toContain(`$UNC_AGENT_DIR/${s.projectSlug}/mem/1.md`);
        expect(vi.mocked(armMemoryConflictMaterialize)).toHaveBeenCalled();
        expect(await handleTerminalMemoryRepair(db, repair)).toEqual({ outcome: "lost_lease" });
        await db
          .update(memories)
          .set({ visibility: 4, version: 3, content: "Private replacement" })
          .where(eq(memories.id, memoryId));
        const { ensureManagerTask } = await import("@/server/engine/manager-provisioning");
        const { registerMemoryTools } = await import("@/server/mcp/tools/memory");
        const { call, makeMockServer, makeRunTool } =
          await import("../helpers/memory-tool-harness");
        const managerTask = await ensureManagerTask(db, {
          userId: s.userId,
          projectId: s.projectId,
        });
        const managerAgent = await seedClientMcpAgent(db, {
          taskId: managerTask.id,
          roleId: s.coordinatorRoleId,
          agentConfig: { type: "claude", model: "opus" },
        });
        const manager = makeMockServer();
        registerMemoryTools(
          manager.server,
          db,
          {
            ...buildMcpSession(s, "coordinator"),
            taskId: managerTask.id,
            agentId: managerAgent.id,
            taskKind: "manager",
            role: "manager",
            source: "client_mcp",
          },
          makeRunTool(),
          new Set(),
          undefined,
          true,
        );
        const task = `unc://${s.projectSlug}/task/${String(s.taskNumber)}`;
        const get = await call(manager.handlers, "repair_memory_conflict", {
          task,
          memory: 1,
          action: "get",
        });
        expect(get.isError).not.toBe(true);
        const versions = JSON.parse(get.content[0]?.text ?? "{}") as {
          stage_version: string;
          destination_version: string;
        };
        const resolution = mutable ? "Manager merged knowledge" : "Private replacement";
        const resolved = await call(manager.handlers, "repair_memory_conflict", {
          task,
          memory: 1,
          action: "resolve",
          stage_version: versions.stage_version,
          destination_version: versions.destination_version,
          content: resolution,
        });
        expect(resolved.isError, resolved.content[0]?.text).not.toBe(true);
        if (stranded) {
          // Seed a retained notice whose referenced head has already settled.
          await db.transaction(async (tx) => {
            await tx
              .update(memoryStages)
              .set({ status: "applied", revision: 4, conflict: null })
              .where(eq(memoryStages.id, stageId));
            await tx
              .update(memories)
              .set({ content: resolution, version: 4 })
              .where(eq(memories.id, memoryId));
          });
        }

        expect(await handleTerminalMemoryRepair(db, await claim("terminal_memory_repair"))).toEqual(
          { outcome: "settled" },
        );
        expect(
          await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
        ).toHaveLength(0);
        expect(
          (await db.select().from(memoryStages).where(eq(memoryStages.id, stageId)))[0],
        ).toMatchObject({ status: "applied", revision: 4 });
        expect(
          (await db.select().from(memories).where(eq(memories.id, memoryId)))[0],
        ).toMatchObject({ content: resolution, visibility: 4 });
        expect(
          (await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0],
        ).toMatchObject({
          phase: "closed",
          outcome: "success",
          cycle: 2,
          closureCause: closed.closureCause,
        });
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, repair.id)))[0],
        ).toMatchObject({ state: "succeeded", leaseToken: null });
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, oldMaterializer.id)))[0],
        ).toMatchObject({ state: "succeeded", leaseToken: null });
        expect(
          await db.select().from(taskResults).where(eq(taskResults.taskId, s.taskId)),
        ).toHaveLength(0);
        expect(
          await db.select().from(resultAttempts).where(eq(resultAttempts.taskId, s.taskId)),
        ).toHaveLength(0);
      } finally {
        vi.mocked(armMemoryConflictMaterialize).mockImplementation(priorArm);
        await destroyTestDatabase(pglite);
      }
    },
  );
  it.each(["code", "conversation"] as const)(
    "terminal partial manager repair transfers prerequisites and recloses %s without a Result",
    async (mode) => {
      const priorArm =
        vi.mocked(armMemoryConflictMaterialize).getMockImplementation() ??
        (() => Promise.resolve());
      const { db, pglite } = await createTestDatabase();
      try {
        const real = await vi.importActual<
          typeof import("@/server/engine/memory/conflict-materialization")
        >("@/server/engine/memory/conflict-materialization");
        vi.mocked(armMemoryConflictMaterialize).mockImplementation(
          real.armMemoryConflictMaterialize,
        );
        const s = await scaffoldTask(db, {
          taskStatus: "running",
          coordinatorState: "unknown",
          withWorker: false,
          repository: mode === "conversation" ? false : undefined,
        });
        if (mode === "conversation")
          await db
            .update(tasks)
            .set({ kind: "collab", deliveryCode: "not_required", resultRequirement: "optional" })
            .where(eq(tasks.id, s.taskId));
        await setupWithRuntime(db, s.accountId, s.coordinator.id, s.taskId);
        await closeTaskWithLifecycle(
          db,
          s.taskId,
          mode === "conversation" ? "conversation" : "pr_merged",
        );
        const [closed] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
        if (!closed) throw new Error("Closed projection missing");
        const kindId = ulid(),
          memoryId = ulid(),
          stageId = ulid();
        await db
          .insert(memoryKinds)
          .values({ id: kindId, projectId: s.projectId, name: "entity", description: "Entities" });
        await db.insert(memories).values({
          id: memoryId,
          projectId: s.projectId,
          seq: 1,
          description: "Immutable knowledge",
          content: "Current immutable knowledge",
          readOnly: true,
          kindId,
          version: 2,
          visibility: 15,
        });
        await db.insert(memoryStages).values({
          id: stageId,
          projectId: s.projectId,
          ownerTaskId: s.taskId,
          cycle: closed.cycle,
          seq: 1,
          memoryId,
          op: "update",
          baseKind: "shared",
          baseVersion: 1,
          baseContent: "Original knowledge",
          baseDescription: "Immutable knowledge",
          baseKindId: kindId,
          baseVisibility: 15,
          content: "Proposed knowledge",
          description: "Immutable knowledge",
          kindId,
        });
        const memory2 = ulid(),
          stage2 = ulid();
        await db.insert(memories).values({
          id: memory2,
          projectId: s.projectId,
          seq: 2,
          description: "Public knowledge",
          content: "Current public knowledge",
          kindId,
          version: 2,
          visibility: 15,
          readOnly: true,
        });
        await db.insert(memoryStages).values({
          id: stage2,
          projectId: s.projectId,
          ownerTaskId: s.taskId,
          cycle: closed.cycle,
          seq: 2,
          memoryId: memory2,
          op: "update",
          baseKind: "shared",
          baseVersion: 1,
          baseContent: "Base public knowledge",
          baseDescription: "Public knowledge",
          baseKindId: kindId,
          baseVisibility: 15,
          description: "Public knowledge",
          content: "Proposed public knowledge",
          kindId,
          visibility: 15,
        });
        const stamp = { kind: "success" as const, stamp: closed.phaseChangedAt.toISOString() };
        await db.transaction((tx) => armMemoryStagePublishDirect(tx, { taskId: s.taskId, stamp }));
        async function claim(kind: "memory_stage_publish_direct" | "terminal_memory_repair") {
          const [effect] = await db
            .update(taskEffects)
            .set({
              state: "leased",
              leaseToken: ulid(),
              leaseExpiresAt: new Date(Date.now() + 300000),
            })
            .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, kind)))
            .returning();
          if (!effect) throw new Error("Effect missing");
          return effect;
        }
        const direct = await claim("memory_stage_publish_direct");
        expect(await handleMemoryStagePublishDirect(db, direct)).toEqual({ outcome: "succeeded" });
        await db
          .update(taskEffects)
          .set({ state: "succeeded", leaseToken: null, leaseExpiresAt: null })
          .where(eq(taskEffects.id, direct.id));
        expect((await db.select().from(memoryStages))[0]).toMatchObject({
          status: "conflict",
          revision: 2,
        });
        const repair = await claim("terminal_memory_repair");
        expect(await handleTerminalMemoryRepair(db, repair)).toEqual({
          outcome: "retry_scheduled",
        });
        const [reopened] = await db
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, s.taskId));
        expect(reopened).toMatchObject({ phase: "execute", cycle: 2, outcome: null });
        expect(await isTerminalMemoryRepairOnly(db, s.taskId)).toBe(true);
        const [notice] = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, s.taskId));
        if (!notice?.materialization) throw new Error("Missing original terminal prerequisite");
        const [oldMaterializer] = await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, s.taskId),
              eq(taskEffects.effectKind, "memory_conflict_materialize"),
              sql`${taskEffects.payload}->>'pendingInputId' = ${notice.id}`,
            ),
          );
        if (!oldMaterializer) throw new Error("Missing original materializer");
        await db
          .update(taskEffects)
          .set({
            state: "leased",
            leaseToken: ulid(),
            leaseExpiresAt: new Date(Date.now() + 300000),
          })
          .where(eq(taskEffects.id, oldMaterializer.id));
        expect(notice.payload).toContain("memory-repair-only cycle");
        expect(notice.payload).toContain("do not call submit_result");
        expect(notice.payload).toContain(`$UNC_AGENT_DIR/${s.projectSlug}/mem/1.md`);
        expect(vi.mocked(armMemoryConflictMaterialize)).toHaveBeenCalled();
        expect(await handleTerminalMemoryRepair(db, repair)).toEqual({ outcome: "lost_lease" });
        await db
          .update(memories)
          .set({ visibility: 4, version: 3, content: "Private replacement" })
          .where(eq(memories.id, memoryId));
        const { ensureManagerTask } = await import("@/server/engine/manager-provisioning");
        const { registerMemoryTools } = await import("@/server/mcp/tools/memory");
        const { call, makeMockServer, makeRunTool } =
          await import("../helpers/memory-tool-harness");
        const managerTask = await ensureManagerTask(db, {
          userId: s.userId,
          projectId: s.projectId,
        });
        const managerAgent = await seedClientMcpAgent(db, {
          taskId: managerTask.id,
          roleId: s.coordinatorRoleId,
          agentConfig: { type: "claude", model: "opus" },
        });
        const manager = makeMockServer();
        registerMemoryTools(
          manager.server,
          db,
          {
            ...buildMcpSession(s, "coordinator"),
            taskId: managerTask.id,
            agentId: managerAgent.id,
            taskKind: "manager",
            role: "manager",
            source: "client_mcp",
          },
          makeRunTool(),
          new Set(),
          undefined,
          true,
        );
        const task = `unc://${s.projectSlug}/task/${String(s.taskNumber)}`;
        const get = await call(manager.handlers, "repair_memory_conflict", {
          task,
          memory: 1,
          action: "get",
        });
        expect(get.isError).not.toBe(true);
        const versions = JSON.parse(get.content[0]?.text ?? "{}") as {
          stage_version: string;
          destination_version: string;
        };
        const resolved = await call(manager.handlers, "repair_memory_conflict", {
          task,
          memory: 1,
          action: "resolve",
          stage_version: versions.stage_version,
          destination_version: versions.destination_version,
          content: "Private replacement",
        });
        expect(resolved.isError, resolved.content[0]?.text).not.toBe(true);
        expect(await handleTerminalMemoryRepair(db, await claim("terminal_memory_repair"))).toEqual(
          {
            outcome: "retry_scheduled",
          },
        );
        const notices = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, s.taskId));
        const replacement = notices.find(
          (n) => n.materialization?.heads.length === 1 && n.materialization.heads[0]?.seq === 2,
        );
        if (!replacement?.materialization) throw new Error("No public continuation");
        expect(notices).toHaveLength(1);
        expect(replacement.id).not.toBe(notice.id);
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, oldMaterializer.id)))[0],
        ).toMatchObject({ state: "succeeded", leaseToken: null, leaseExpiresAt: null });
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, repair.id)))[0]?.payload,
        ).toMatchObject({ heads: [{ stageId: stage2, revision: 2, seq: 2 }] });
        await expect(real.assertMemoryConflictResolutionReady(db, stage2, 2)).rejects.toThrow(
          "conflict notification pending, retry",
        );
        // Replays adopt the same immutable replacement rather than adding another prerequisite.
        expect(await handleTerminalMemoryRepair(db, await claim("terminal_memory_repair"))).toEqual(
          { outcome: "retry_scheduled" },
        );
        expect(
          await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
        ).toHaveLength(1);

        const [freshAgent] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
        if (!freshAgent) throw new Error("Missing repair recipient");
        const recipientId = freshAgent.id;
        const generation = freshAgent.executionGeneration;
        async function materializeAndConsume(pendingInputId: string, incarnation: string) {
          await db
            .update(agents)
            .set({ state: "working", pid: 123, turnIncarnationId: incarnation })
            .where(eq(agents.id, s.coordinator.id));
          await real.ensureMemoryConflictMaterialized(
            db,
            pendingInputId,
            recipientId,
            incarnation,
            generation,
          );
          const { acceptRuntimeCommand } = await import("../helpers/runtime-command-mocks");
          vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
            const ack = await acceptRuntimeCommand(...args);
            const command = args[1];
            if (command.type !== "WriteAgentFiles")
              throw new Error("Expected public conflict files");
            expect(JSON.stringify(command.files)).not.toContain("Private replacement");
            expect(JSON.stringify(command.files)).not.toContain("Private replacement");
            return {
              ...ack,
              result: {
                files: command.files.map((file) => ({
                  relativePath: file.relativePath,
                  path: `/repos/agents/${command.agentId}/${file.relativePath}`,
                })),
              },
            };
          });
          const [fileEffect] = await db
            .update(taskEffects)
            .set({
              state: "leased",
              leaseToken: ulid(),
              leaseExpiresAt: new Date(Date.now() + 300000),
            })
            .where(
              and(
                eq(taskEffects.taskId, s.taskId),
                eq(taskEffects.effectKind, "memory_conflict_materialize"),
                sql`${taskEffects.payload}->>'pendingInputId' = ${pendingInputId}`,
                sql`${taskEffects.payload}->>'incarnationId' = ${incarnation}`,
              ),
            )
            .returning();
          if (!fileEffect) throw new Error("Missing replacement materializer");
          expect(await real.handleMemoryConflictMaterialize(db, fileEffect)).toEqual({
            outcome: "succeeded",
          });
          const { completeEffect } = await import("@/server/task-state/effects/lease");
          if (!fileEffect.leaseToken) throw new Error("Missing file lease");
          expect(
            (await completeEffect(db, { id: fileEffect.id, leaseToken: fileEffect.leaseToken }))
              .outcome,
          ).toBe("applied");
          await expect(real.assertMemoryConflictResolutionReady(db, stage2, 2)).rejects.toThrow(
            "conflict notification pending, retry",
          );
          const deliveryAttemptId = crypto.randomUUID();
          const { claimPendingInputDispatchRow } = await import("@/server/engine/delivery");
          expect(
            await claimPendingInputDispatchRow(db, {
              id: pendingInputId,
              deliveryAttemptId,
              spawnIncarnationId: incarnation,
              executionGeneration: generation,
            }),
          ).not.toBeNull();
          await expect(
            real.assertMemoryConflictResolutionReady(db, stage2, 2),
          ).resolves.toBeUndefined();
          const { consumeDeliveredInput } = await import("@/server/engine/pending-input-outbox");
          expect(
            await consumeDeliveredInput(db, {
              agentId: recipientId,
              executionGeneration: generation,
              spawnIncarnationId: incarnation,
              deliveryAttemptId,
            }),
          ).toBe(true);
        }
        await materializeAndConsume(replacement.id, crypto.randomUUID());
        expect(await handleTerminalMemoryRepair(db, await claim("terminal_memory_repair"))).toEqual(
          { outcome: "retry_scheduled" },
        );
        expect(
          await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
        ).toHaveLength(0);
        if (mode === "conversation") {
          const recoveredIncarnation = crypto.randomUUID();
          await db
            .update(agents)
            .set({ turnIncarnationId: recoveredIncarnation })
            .where(eq(agents.id, recipientId));
          expect(
            await handleTerminalMemoryRepair(db, await claim("terminal_memory_repair")),
          ).toEqual({ outcome: "retry_scheduled" });
          const [recovery] = await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.taskId, s.taskId));
          if (!recovery) throw new Error("Missing incarnation recovery prerequisite");
          expect(recovery.materialization).toMatchObject({
            incarnationId: recoveredIncarnation,
            heads: [{ stageId: stage2, revision: 2, seq: 2 }],
          });
          await materializeAndConsume(recovery.id, recoveredIncarnation);
          expect(
            await handleTerminalMemoryRepair(db, await claim("terminal_memory_repair")),
          ).toEqual({ outcome: "retry_scheduled" });
          expect(
            await db
              .select()
              .from(pendingAgentInputs)
              .where(eq(pendingAgentInputs.taskId, s.taskId)),
          ).toHaveLength(0);
        }
        const coordinator = makeMockServer();
        registerMemoryTools(
          coordinator.server,
          db,
          buildMcpSession(s, "coordinator", {
            agent: freshAgent,
          }),
          makeRunTool(),
          new Set(),
          undefined,
          true,
        );
        expect((await call(coordinator.handlers, "get_memory", { id: 1 })).isError).toBe(true);
        const publicResolution = await call(coordinator.handlers, "update_memory", {
          id: 2,
          version: `s${stage2}.2`,
          content: "Current public knowledge",
          rationale: "Merge reusable public knowledge",
        });
        expect(publicResolution.isError, publicResolution.content[0]?.text).not.toBe(true);
        expect(await handleTerminalMemoryRepair(db, await claim("terminal_memory_repair"))).toEqual(
          { outcome: "settled" },
        );
        expect(
          await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
        ).toHaveLength(0);
        expect(
          (await db.select().from(memories).where(eq(memories.id, memoryId)))[0],
        ).toMatchObject({ content: "Private replacement", visibility: 4 });
        expect((await db.select().from(memories).where(eq(memories.id, memory2)))[0]).toMatchObject(
          { content: "Current public knowledge", visibility: 15 },
        );
        expect(
          await db.select().from(memoryStages).where(eq(memoryStages.ownerTaskId, s.taskId)),
        ).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: stageId, status: "applied" }),
            expect.objectContaining({ id: stage2, status: "applied" }),
          ]),
        );
        expect(
          (await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0],
        ).toMatchObject({
          phase: "closed",
          outcome: "success",
          cycle: 2,
          closureCause: closed.closureCause,
        });
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, repair.id)))[0],
        ).toMatchObject({ state: "succeeded", leaseToken: null });
        expect(
          await db.select().from(taskResults).where(eq(taskResults.taskId, s.taskId)),
        ).toHaveLength(0);
        expect(
          await db.select().from(resultAttempts).where(eq(resultAttempts.taskId, s.taskId)),
        ).toHaveLength(0);
      } finally {
        vi.mocked(armMemoryConflictMaterialize).mockImplementation(priorArm);
        await destroyTestDatabase(pglite);
      }
    },
  );
  it.each([
    "code",
    "conversation",
    "queued-followup",
    "running-followup",
    "missing-coordinator",
    "obsolete-head",
  ] as const)(
    "terminal memory repair %s restores success without a Result, or yields to admitted work",
    async (mode) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          taskStatus: "running",
          coordinatorState: "unknown",
          withWorker: false,
          repository: mode === "conversation" ? false : undefined,
        });
        if (mode === "conversation")
          await db
            .update(tasks)
            .set({ kind: "collab", deliveryCode: "not_required", resultRequirement: "optional" })
            .where(eq(tasks.id, s.taskId));
        await setupWithRuntime(db, s.accountId, s.coordinator.id, s.taskId);
        await closeTaskWithLifecycle(
          db,
          s.taskId,
          mode === "conversation" ? "conversation" : "pr_merged",
        );
        const [closed] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
        if (!closed) throw new Error("Closed projection missing");
        if (mode === "missing-coordinator")
          await db
            .update(agents)
            .set({ wireName: "retired-coordinator" })
            .where(eq(agents.id, s.coordinator.id));
        const kindId = ulid(),
          memoryId = ulid(),
          stageId = ulid();
        await db
          .insert(memoryKinds)
          .values({ id: kindId, projectId: s.projectId, name: "entity", description: "Entities" });
        await db.insert(memories).values({
          id: memoryId,
          projectId: s.projectId,
          seq: 1,
          description: "Immutable knowledge",
          content: "Current immutable knowledge",
          readOnly: true,
          kindId,
          version: 2,
        });
        await db.insert(memoryStages).values({
          id: stageId,
          projectId: s.projectId,
          ownerTaskId: s.taskId,
          cycle: closed.cycle,
          seq: 1,
          memoryId,
          op: "update",
          baseKind: "shared",
          baseVersion: 1,
          baseContent: "Original knowledge",
          baseDescription: "Immutable knowledge",
          baseKindId: kindId,
          baseVisibility: 7,
          content: "Proposed knowledge",
          description: "Immutable knowledge",
          kindId,
        });
        const stamp = { kind: "success" as const, stamp: closed.phaseChangedAt.toISOString() };
        await db.transaction((tx) => armMemoryStagePublishDirect(tx, { taskId: s.taskId, stamp }));
        async function claim(kind: "memory_stage_publish_direct" | "terminal_memory_repair") {
          const [effect] = await db
            .update(taskEffects)
            .set({
              state: "leased",
              leaseToken: ulid(),
              leaseExpiresAt: new Date(Date.now() + 300000),
            })
            .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, kind)))
            .returning();
          if (!effect) throw new Error("Effect missing");
          return effect;
        }
        const direct = await claim("memory_stage_publish_direct");
        expect(await handleMemoryStagePublishDirect(db, direct)).toEqual({ outcome: "succeeded" });
        await db
          .update(taskEffects)
          .set({ state: "succeeded", leaseToken: null, leaseExpiresAt: null })
          .where(eq(taskEffects.id, direct.id));
        expect((await db.select().from(memoryStages))[0]).toMatchObject({
          status: "conflict",
          revision: 2,
        });
        const repair = await claim("terminal_memory_repair");
        if (mode === "obsolete-head") {
          await db
            .update(memoryStages)
            .set({ status: "applied", revision: 3, conflict: null })
            .where(eq(memoryStages.id, stageId));
          expect(await handleTerminalMemoryRepair(db, repair)).toEqual({ outcome: "settled" });
          expect(
            (await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0],
          ).toMatchObject({ phase: "closed", cycle: closed.cycle });
          expect(await db.select().from(pendingAgentInputs)).toEqual([]);
          return;
        }
        expect(await handleTerminalMemoryRepair(db, repair)).toEqual({
          outcome: "retry_scheduled",
        });
        const [reopened] = await db
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, s.taskId));
        expect(reopened).toMatchObject({ phase: "execute", cycle: 2, outcome: null });
        expect(await isTerminalMemoryRepairOnly(db, s.taskId)).toBe(true);
        const [notice] = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, s.taskId));
        expect(notice?.payload).toContain("memory-repair-only cycle");
        expect(notice?.payload).toContain("do not call submit_result");
        expect(notice?.payload).toContain(`$UNC_AGENT_DIR/${s.projectSlug}/mem/1.md`);
        expect(vi.mocked(armMemoryConflictMaterialize)).toHaveBeenCalled();
        expect(await handleTerminalMemoryRepair(db, repair)).toEqual({ outcome: "lost_lease" });
        const [agent] = await db
          .select()
          .from(agents)
          .where(and(eq(agents.taskId, s.taskId), eq(agents.wireName, "coordinator")));
        if (!agent) throw new Error("Reopened coordinator missing");
        expect(await isTerminalMemoryRepairOnly(db, s.taskId)).toBe(true);
        expect(await listedCoordinatorTools(s, agent)).not.toContain("submit_result");
        const session = buildMcpSession(s, "coordinator", { agent });
        await writeStagedMemory(
          db,
          session,
          await resolveMemoryWriteDestination(db, session),
          "update_memory",
          {
            id: 1,
            version: `s${stageId}.2`,
            content: "Current immutable knowledge",
            rationale: "Preserve immutable reusable knowledge",
          },
          2,
          new Set(),
        );
        // Model a consumed repair notice; every admitted follow-up goes through the real input writer.
        await db.delete(pendingAgentInputs).where(eq(pendingAgentInputs.id, notice?.id ?? ""));
        let followupId: string | null = null;
        if (mode === "queued-followup" || mode === "running-followup") {
          followupId = ulid();
          await db.transaction((tx) =>
            insertPendingAgentInput(
              tx,
              {
                id: followupId ?? "",
                taskId: s.taskId,
                targetAgentId: agent.id,
                kind: "review_notice",
                payload: "New user work",
                notificationId: `user-followup:${ulid()}`,
              },
              { emit: { kind: "review_notice" } },
            ),
          );
          expect(await isTerminalMemoryRepairOnly(db, s.taskId)).toBe(false);
          expect(await listedCoordinatorTools(s, agent)).toContain("submit_result");
          if (mode === "running-followup") {
            await db.delete(pendingAgentInputs).where(eq(pendingAgentInputs.id, followupId));
            await db
              .update(agents)
              .set({ state: "working", pid: 2345 })
              .where(eq(agents.id, agent.id));
          }
        }
        expect(await handleTerminalMemoryRepair(db, await claim("terminal_memory_repair"))).toEqual(
          { outcome: "settled" },
        );
        expect((await db.select().from(memoryStages))[0]).toMatchObject({
          status: "applied",
          appliedContent: "Current immutable knowledge",
        });
        expect((await db.select().from(memories))[0]?.version).toBe(2);
        const [final] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
        expect(final?.phase).toBe(followupId ? "execute" : "closed");
        if (!followupId)
          expect(final).toMatchObject({ outcome: "success", closureCause: closed.closureCause });
        if (mode === "queued-followup")
          expect((await db.select().from(pendingAgentInputs))[0]?.id).toBe(followupId);
        if (mode === "running-followup")
          expect((await db.select().from(agents).where(eq(agents.id, agent.id)))[0]).toMatchObject({
            state: "working",
            pid: 2345,
          });
        const [obligation] = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, repair.id));
        expect(terminalMemoryRepairPayloadSchema.parse(obligation?.payload).repairOnly).toBe(
          !followupId,
        );
        expect(await db.select().from(taskResults).where(eq(taskResults.taskId, s.taskId))).toEqual(
          [],
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("keeps the current follow-up after dormant wake and a planning round trip", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        taskStatus: "running",
        coordinatorState: "unknown",
        withWorker: false,
      });
      await setupWithRuntime(db, s.accountId, s.coordinator.id, s.taskId);
      await closeTaskWithLifecycle(db, s.taskId);
      const [coordinator] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      if (!coordinator) throw new Error("coordinator missing");
      expect(
        await reopenCompletedTaskForAgent(db, s.taskId, coordinator, {
          userId: "u1",
          source: "user",
        }),
      ).toMatchObject({ reopened: true });
      expect((await resolveTaskState(db, s.taskId))?.mode).toContain("followup");
      const [head] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
      if (!head) throw new Error("task state missing");
      const parked = await db.transaction((tx) =>
        appendAndProjectTaskLifecycle(tx, {
          taskId: s.taskId,
          dedupeKey: `followup-park:${s.taskId}`,
          previousLifecycleEventId: head.lastLifecycleEventId,
          source: "system",
          payload: { type: "TaskBecameDormant", cycle: 2, phase: "execute" },
        }),
      );
      expect(parked.applied).toBe(true);
      expect((await resolveTaskState(db, s.taskId))?.mode).not.toContain("followup");
      const resumed = await db.transaction((tx) =>
        appendAndProjectTaskLifecycle(tx, {
          taskId: s.taskId,
          dedupeKey: `followup-resume:${s.taskId}`,
          previousLifecycleEventId: parked.event.id,
          source: "user",
          payload: {
            type: "TaskResumed",
            cycle: 2,
            dormantEventId: parked.event.id,
            phase: "execute",
          },
        }),
      );
      expect(resumed.applied).toBe(true);
      expect((await resolveTaskState(db, s.taskId))?.mode).toContain("followup");
      await db
        .update(taskStates)
        .set({ phase: "plan", planGate: "authoring", phaseChangedAt: new Date() })
        .where(eq(taskStates.taskId, s.taskId));
      expect((await resolveTaskState(db, s.taskId))?.mode).not.toContain("followup");
      await db
        .update(taskStates)
        .set({ phase: "execute", planGate: "none", phaseChangedAt: new Date() })
        .where(eq(taskStates.taskId, s.taskId));
      expect((await resolveTaskState(db, s.taskId))?.mode).toContain("followup");
      await closeTaskWithLifecycle(db, s.taskId);
      expect((await resolveTaskState(db, s.taskId))?.mode).not.toContain("followup");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["system", "runtime"] as const)(
    "refuses %s identity without authenticated lifecycle ingress",
    async (source) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          taskStatus: "completed",
          coordinatorState: "unknown",
          withWorker: false,
        });
        const [coordinator] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
        if (!coordinator) throw new Error("coordinator missing");
        const snapshot = async () => ({
          state: await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)),
          events: await db.select().from(events).where(eq(events.taskId, s.taskId)),
          effects: await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId)),
          inputs: await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.taskId, s.taskId)),
          owners: await db
            .select()
            .from(taskFollowupCycleOwners)
            .where(eq(taskFollowupCycleOwners.taskId, s.taskId)),
        });
        const before = await snapshot();
        expect(
          await reopenCompletedTaskForAgent(db, s.taskId, coordinator, {
            userId: s.userId,
            source,
          }),
        ).toEqual({ outcome: "not_reopenable", reopened: false });
        expect(await snapshot()).toEqual(before);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("flips completed → running and returns reopened=true", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running", coordinatorState: "unknown" });
      await setupWithRuntime(db, s.accountId, s.coordinator.id, s.taskId);
      const closedEventId = await closeTaskWithLifecycle(db, s.taskId);
      const closedState = await resolveTaskState(db, s.taskId);
      const [closedTask] = await db
        .select({ cardChangeSeq: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, s.taskId));
      if (!closedState) throw new Error("closed state missing");

      const coordRows = await db
        .select()
        .from(agents)
        .where(eq(agents.id, s.coordinator.id))
        .limit(1);
      const coord = coordRows[0];
      if (!coord) throw new Error("no coordinator");

      const result = await reopenCompletedTaskForAgent(db, s.taskId, coord, {
        userId: "u1",
        source: "user",
      });

      expect(result.reopened).toBe(true);
      const taskRow = (await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0];
      expect(await readTaskStatus(db, taskRow?.id)).toBe("running");
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        revision: closedState.revision,
        cycle: 2,
        mode: ["followup"],
      });
      const [reopenedTask] = await db
        .select({ cardChangeSeq: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, s.taskId));
      expect(reopenedTask?.cardChangeSeq).toBe((closedTask?.cardChangeSeq ?? 0) + 1);
      const [reopenedAgent] = await db
        .select({ executionGeneration: agents.executionGeneration })
        .from(agents)
        .where(eq(agents.id, s.coordinator.id));
      expect(reopenedAgent?.executionGeneration).toBe(1);

      const flipEvents = (await db.select().from(events).where(eq(events.taskId, s.taskId))).filter(
        (event) => event.eventType === "TaskReopened" && event.payload.type === "TaskReopened",
      );
      expect(flipEvents).toHaveLength(1);
      const reopenedEventId = flipEvents[0]?.id;
      if (!reopenedEventId) throw new Error("reopen lifecycle event missing");
      const [cycleOwner] = await db
        .select()
        .from(taskFollowupCycleOwners)
        .where(eq(taskFollowupCycleOwners.taskId, s.taskId));
      expect(cycleOwner).toMatchObject({
        cycle: 2,
        agentId: coord.id,
        closedEventId,
        reopenedEventId,
      });
      const [wake] = await db
        .select()
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_wake")));
      expect(wake).toMatchObject({
        originKey: lifecycleEffectOriginKey(reopenedEventId),
        originCycle: 2,
        payload: { reason: "successful follow-up", freshBranch: true },
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([true, false])(
    "reopens a user follow-up only if the unverified checkout matches its pin: %s",
    async (matches) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixture = await scaffoldTask(db, {
          withWorker: false,
          taskStatus: "running",
          coordinatorState: "unknown",
        });
        await setupWithRuntime(db, fixture.accountId, fixture.coordinator.id, fixture.taskId);
        await closeTaskWithLifecycle(db, fixture.taskId);
        const projectId = fixture.projectId;
        const executionRepo = {
          kind: "git",
          projectId,
          gitProvider: "github",
          repoUrl: matches ? "https://github.com/o/r" : "https://github.com/o/elsewhere",
          readOnly: false,
          defaultBranch: "main",
        } as const;
        const [coordinator] = await db
          .update(agents)
          .set({
            executionRepo,
            executionProjectId: projectId,
          })
          .where(eq(agents.id, fixture.coordinator.id))
          .returning();
        if (!coordinator) throw new Error("Missing coordinator");
        const reopen = reopenCompletedTaskForAgent(db, fixture.taskId, coordinator, {
          userId: fixture.userId,
          source: "user",
        });
        if (matches) {
          await expect(reopen).resolves.toMatchObject({ outcome: "reopened" });
        } else {
          await expect(reopen).rejects.toThrow("checkout URL does not match");
        }
        const [agent] = await db.select().from(agents).where(eq(agents.id, coordinator.id));
        expect(agent?.executionRepo).toEqual(
          matches
            ? {
                ...executionRepo,
                effectiveRepoUrl: executionRepo.repoUrl,
                verifiedOwner: {
                  provider: "github",
                  forgeOrigin: "https://github.com",
                  repositoryId: "123",
                },
              }
            : executionRepo,
        );
        expect(await resolveTaskState(db, fixture.taskId)).toMatchObject({
          phase: matches ? "execute" : "closed",
          cycle: matches ? 2 : 1,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("advances attachments before freezing the finite follow-up input", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        taskStatus: "running",
        coordinatorState: "unknown",
        withWorker: false,
      });
      await setupWithRuntime(db, s.accountId, s.coordinator.id, s.taskId);
      const actor = { projectId: s.projectId, userId: s.userId };
      const document = await createDocumentAsHuman(db, actor, {
        placement: "library",
        title: "Finite follow-up context",
        kind: GENERAL_DOCUMENT_KIND_NAME,
        body: "# Revision one",
        rationale: "Create finite follow-up context.",
      });
      const grant = await grantDocumentAttachmentAsHuman(db, actor, {
        taskId: s.taskId,
        documentId: document.id,
        revisionId: document.revision.id,
        role: "reference",
        agentAccess: "read",
      });
      const current = await saveDocumentAsHuman(db, actor, {
        documentId: document.id,
        version: document.version,
        title: document.title,
        kind: document.kind,
        body: "# Revision two",
        rationale: "Approve context before the follow-up.",
      });
      const closedEventId = await closeTaskWithLifecycle(db, s.taskId);
      const [coordinator] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      if (!coordinator) throw new Error("coordinator missing");

      const covering = await seedCoveringUserChat(
        db,
        s.taskId,
        "Continue with the approved document.",
      );
      const [coveringEvent] = await db.select().from(events).where(eq(events.id, covering));
      if (coveringEvent?.payload.type !== "UserChat") throw new Error("covering chat missing");
      await db
        .update(events)
        .set({
          payload: {
            ...coveringEvent.payload,
            followupIntent: { kind: "closed_success_followup", cycle: 1 },
          },
        })
        .where(eq(events.id, covering));
      const result = await reopenCompletedTaskForAgent(db, s.taskId, coordinator, {
        userId: s.userId,
        source: "user",
        pendingInput: {
          kind: "user_chat",
          id: ulid(),
          notificationId: `finite-followup:${closedEventId}`,
          triggeringEventId: covering,
          transcript: { coveredByEventId: covering },
          payload: "Continue with the approved document.",
        },
      });

      expect(result).toMatchObject({
        outcome: "reopened",
        documentAttachmentNotices: [
          {
            taskId: s.taskId,
            attachmentId: grant.attachment.id,
            operation: "advance",
            previousRevisionRef: document.resultRef,
            nextRevisionRef: current.resultRef,
          },
        ],
      });
      const [attachment] = await db
        .select()
        .from(taskAttachments)
        .where(eq(taskAttachments.id, grant.attachment.id));
      expect(attachment?.consumedRevisionId).toBe(current.revision.id);
      const [input] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, `finite-followup:${closedEventId}`));
      expect(input?.documentManifest).toEqual([
        expect.objectContaining({
          documentId: document.id,
          revisionId: current.revision.id,
          ref: current.resultRef,
        }),
      ]);
      expect(input?.payload).toContain(current.resultRef);
      expect(input?.payload).not.toContain(document.resultRef);
      expect(input?.payload.match(/## Attached documents/g)).toHaveLength(1);
      if (result.outcome !== "reopened") throw new Error("finite follow-up did not reopen");
      const attachmentNotice = result.documentAttachmentNotices?.[0];
      if (!attachmentNotice) throw new Error("finite attachment notice is missing");
      const [noticeInput] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, attachmentNotice.notificationId));
      expect(noticeInput).toMatchObject({
        targetAgentId: s.coordinator.id,
        triggeringEventId: attachmentNotice.notificationId.slice("document-attachment:".length),
        dispatchClaimedAt: null,
        deliveryAttemptId: null,
        sentSpawnIncarnationId: null,
      });
      expect(noticeInput?.documentManifest).toHaveLength(1);
      expect(noticeInput?.documentManifest?.[0]).toMatchObject({
        revisionId: current.revision.id,
        ref: current.resultRef,
      });
      expect(noticeInput?.documentManifest?.[0]?.relativePath).toBe(`${s.projectSlug}/doc/1-2.md`);
      expect(noticeInput?.payload).not.toContain("## Attached documents");
      expect(noticeInput?.payload.match(/\[file\]\(file:\/\//g)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  async function requestCheckoutRemoval(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    taskId: string,
    agentId: number,
    runtimeId: string,
    scope: "checkout" | "agent" = "checkout",
  ) {
    await db.transaction(async (tx) => {
      await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).for(TASK_ROW_LOCK);
      await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, agentId)).for("update");
      await requestAgentDataRemoval(tx, [{ agentId, runtimeId, scope }]);
    });
    return must(await removalPending(db, runtimeId, agentId), "checkout removal");
  }

  it("holds a closed owner until its checkout removal is confirmed", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "completed", coordinatorState: "unknown" });
      await setupWithRuntime(db, s.accountId, s.coordinator.id, s.taskId);
      const [coord] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, s.coordinator.id))
        .limit(1);
      if (!coord?.runtimeId) throw new Error("no coordinator runtime");
      const row = await requestCheckoutRemoval(db, s.taskId, coord.id, coord.runtimeId);

      await expect(
        reopenCompletedTaskForAgent(db, s.taskId, coord, { userId: "u1", source: "user" }),
      ).resolves.toMatchObject({ outcome: "blocked_pending_disposition", reopened: false });
      expect(
        await db
          .select({ cycle: taskFollowupCycleOwners.cycle })
          .from(taskFollowupCycleOwners)
          .where(eq(taskFollowupCycleOwners.taskId, s.taskId)),
      ).toHaveLength(0);
      expect(await removalPending(db, row.runtimeId, row.agentId)).toMatchObject({ wanted: true });
      await settleAgentDataRemoval(db, row, { done: true });
      await expect(
        reopenCompletedTaskForAgent(db, s.taskId, coord, { userId: s.userId, source: "user" }),
      ).resolves.toMatchObject({ outcome: "reopened", reopened: true });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps the applied successful terminal owner across an obsolete lifecycle fact", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running", coordinatorState: "unknown" });
      await setupWithRuntime(db, s.accountId, s.coordinator.id, s.taskId);
      const closedEventId = await closeTaskWithLifecycle(db, s.taskId);
      const closedState = await resolveTaskState(db, s.taskId);
      const [closedProjection] = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, s.taskId));
      if (!closedState || !closedProjection?.lastLifecycleEventId) {
        throw new Error("closed lifecycle projection missing");
      }
      const obsolete = await db.transaction((tx) =>
        appendAndProjectTaskLifecycle(tx, {
          taskId: s.taskId,
          dedupeKey: `test:obsolete-after-success:${s.taskId}`,
          previousLifecycleEventId: closedProjection.lastLifecycleEventId,
          source: "system",
          payload: { type: "TaskFailed", cycle: closedState.cycle, cause: "agent_exit" },
          lockOwners: () =>
            Promise.resolve({
              currentPlanId: closedState.currentPlanId,
              activePlanValidationRoundId: closedState.activePlanValidationRoundId,
              currentResultId: null,
              currentResultAttemptId:
                closedState.deliverableReviewOwner?.kind === "result_attempt"
                  ? closedState.deliverableReviewOwner.id
                  : null,
              activeResultValidationRoundId: closedState.activeResultValidationRoundId,
              currentRepositoryHead: null,
            }),
        }),
      );
      expect(obsolete.applied).toBe(false);
      const [coordinator] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      if (!coordinator) throw new Error("coordinator missing");

      await expect(
        reopenCompletedTaskForAgent(db, s.taskId, coordinator, {
          userId: s.userId,
          source: "user",
        }),
      ).resolves.toMatchObject({ outcome: "reopened", reopened: true });
      const [owner] = await db
        .select()
        .from(taskFollowupCycleOwners)
        .where(eq(taskFollowupCycleOwners.taskId, s.taskId));
      const [reopened] = await db
        .select()
        .from(events)
        .where(eq(events.id, owner?.reopenedEventId ?? "missing"));
      expect(owner).toMatchObject({ closedEventId });
      expect(reopened).toMatchObject({ previousLifecycleEventId: obsolete.event.id });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("waits for a Code removal before advancing the follow-up cycle", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running", coordinatorState: "working" });
      await setupWithRuntime(db, s.accountId, s.coordinator.id, s.taskId);
      await db
        .update(agents)
        .set({
          pid: 5520,
          worktreePath: `/tmp/repos/worktrees/code-${String(s.coordinator.id)}`,
          turnIncarnationId: "00000000-0000-4000-8000-000000005520",
        })
        .where(eq(agents.id, s.coordinator.id));
      const state = await resolveTaskState(db, s.taskId);
      if (state === null) throw new Error("Code state missing");
      await claimTaskCloseTransition(db, s.taskId, {
        status: "completed",
        cause: "user",
        commandId: "browser:accepted-code-live",
        ingress: "browser",
        expectedRevision: state.revision,
        eagerDevNotification: false,
      });
      const [owner] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      if (!owner?.runtimeId) throw new Error("Code owner runtime missing");
      expect(await removalPending(db, owner.runtimeId, owner.id)).toMatchObject({
        scope: "checkout",
      });
      expect(
        await reopenCompletedTaskForAgent(db, s.taskId, owner, {
          userId: s.userId,
          source: "user",
        }),
      ).toMatchObject({ outcome: "blocked_pending_disposition", reopened: false });
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "closed", cycle: 1 });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("a reopened goal preserves its user pause policy", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running", coordinatorState: "unknown" });
      await updateTaskPolicy(db, s.taskId, { kind: "goal" });
      await setupWithRuntime(db, s.accountId, s.coordinator.id, s.taskId);
      await closeTaskWithLifecycle(db, s.taskId);

      // The goal's own queue, halted the way `cascadeGoalTerminal` leaves it
      // when the goal completes — and paused by the user on top of that.

      const coord = (
        await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1)
      )[0];
      if (!coord) throw new Error("no coordinator");

      const result = await reopenCompletedTaskForAgent(db, s.taskId, coord, {
        userId: "u1",
        source: "user",
      });
      expect(result.reopened).toBe(true);

      // Without this the follow-up episode's children would sit `created`
      // forever: the scheduler's goal arm skips a halted queue.

      // The user's own pause is not the cascade's halt and survives the reopen.
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([null, "restart_loop"] as const)(
    "a system follow-up respects the existing budget with fence %s",
    async (errorType) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          taskStatus: "running",
          coordinatorState: "unknown",
          withWorker: false,
        });
        await setupWithRuntime(db, s.accountId, s.coordinator.id, s.taskId);
        const [coordinator] = await db
          .update(agents)
          .set({
            autoStartCount: errorType === null ? 19 : 30,
            errorType,
            state: errorType === null ? "unknown" : "errored",
            pid: null,
          })
          .where(eq(agents.id, s.coordinator.id))
          .returning();
        if (!coordinator) throw new Error("coordinator missing");
        const { acceptRuntimeCommand } = await import("../helpers/runtime-command-mocks");
        vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
        const lifecycle = await vi.importActual<typeof import("@/server/engine/lifecycle")>(
          "@/server/engine/lifecycle",
        );
        vi.mocked(executeSpawnWorker).mockImplementation(lifecycle.executeSpawnWorker);
        const result = await reopenConversationalTaskForAgent(db, s.taskId, coordinator, {
          source: "system",
          userId: "",
        });
        const [current] = await db.select().from(agents).where(eq(agents.id, coordinator.id));
        expect(current).toMatchObject({
          autoStartCount: coordinator.autoStartCount + (errorType === null ? 1 : 0),
          errorType,
        });
        const starts = await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId));
        expect(result.respawned).toBe(errorType === null);
        expect(
          starts.filter(
            (effect) =>
              effect.effectKind === "runtime_wake" || effect.effectKind === "runtime_spawn",
          ),
        ).toHaveLength(errorType === null ? 1 : 0);
        if (errorType !== null)
          expect(current).toMatchObject({
            state: "errored",
            executionGeneration: coordinator.executionGeneration,
            turnIncarnationId: coordinator.turnIncarnationId,
          });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("commits the follow-up wake before any runtime retry", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running", coordinatorState: "unknown" });
      await setupWithRuntime(db, s.accountId, s.coordinator.id, s.taskId);
      await closeTaskWithLifecycle(db, s.taskId);

      // Give the coordinator a known original branch so we can assert it is restored
      // (not left pointing at the unused follow-up branch) after the benign race.
      await db
        .update(agents)
        .set({ branchName: "unc/orig-branch/coordinator" })
        .where(eq(agents.id, s.coordinator.id));

      const coord = (
        await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1)
      )[0];
      if (!coord) throw new Error("no coordinator");

      // Runtime rejects the duplicate spawn — a concurrent path already started the agent.
      vi.mocked(executeSpawnWorker).mockRejectedValueOnce(
        new CommandAckRejectedError("cmd-1", `agent already exists: ${String(coord.id)}`),
      );

      await expect(
        reopenCompletedTaskForAgent(db, s.taskId, coord, {
          userId: "u1",
          source: "user",
        }),
      ).resolves.toMatchObject({ outcome: "reopened", reopened: true });

      const row = (await db.select().from(agents).where(eq(agents.id, coord.id)).limit(1))[0];
      expect(row?.state).toBe("unknown");
      expect(row?.executionGeneration).toBe(coord.executionGeneration + 1);
      expect(row?.branchName).toContain("followup");
      expect(row?.branchName).not.toBe("unc/orig-branch/coordinator");

      const [wake] = await db
        .select()
        .from(taskEffects)
        .where(
          sql`${taskEffects.taskId} = ${s.taskId} and ${taskEffects.effectKind} = 'runtime_wake'`,
        );
      expect(wake).toMatchObject({ state: "pending", attempts: 0 });
      expect(vi.mocked(executeSpawnWorker)).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves a disconnected follow-up wake retryable", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running", coordinatorState: "unknown" });
      await setupWithRuntime(db, s.accountId, s.coordinator.id, s.taskId);
      await closeTaskWithLifecycle(db, s.taskId);
      const coord = (
        await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1)
      )[0];
      if (!coord) throw new Error("no coordinator");

      vi.mocked(executeSpawnWorker).mockRejectedValueOnce(new Error("worktree checkout failed"));

      await expect(
        reopenCompletedTaskForAgent(db, s.taskId, coord, { userId: "u1", source: "user" }),
      ).resolves.toMatchObject({ outcome: "reopened", reopened: true });

      const row = (await db.select().from(agents).where(eq(agents.id, coord.id)).limit(1))[0];
      expect(row?.state).toBe("unknown");

      const [wake] = await db
        .select()
        .from(taskEffects)
        .where(
          sql`${taskEffects.taskId} = ${s.taskId} and ${taskEffects.effectKind} = 'runtime_wake'`,
        );
      expect(wake).toMatchObject({ state: "pending", attempts: 0 });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not prepare a prompt before the durable wake owns dispatch", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running", coordinatorState: "unknown" });
      await setupWithRuntime(db, s.accountId, s.coordinator.id, s.taskId);
      await closeTaskWithLifecycle(db, s.taskId);
      const coord = (
        await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1)
      )[0];
      if (!coord) throw new Error("no coordinator");
      vi.mocked(buildCoordinatorInitialPrompt).mockRejectedValueOnce(new Error("prompt injection"));

      await expect(
        reopenCompletedTaskForAgent(db, s.taskId, coord, { userId: "u1", source: "user" }),
      ).resolves.toMatchObject({ outcome: "reopened", reopened: true });

      const row = (await db.select().from(agents).where(eq(agents.id, coord.id)).limit(1))[0];
      expect(row).toMatchObject({ state: "unknown", pid: null });
      expect(vi.mocked(buildCoordinatorInitialPrompt)).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns reopened=false when task is running with NO prior reopen event (Fix #3 guard)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running", coordinatorState: "working" });
      await setupWithRuntime(db, s.accountId, s.coordinator.id, s.taskId);

      const coordRows = await db
        .select()
        .from(agents)
        .where(eq(agents.id, s.coordinator.id))
        .limit(1);
      const coord = coordRows[0];
      if (!coord) throw new Error("no coordinator");

      // No UserUpdateTaskStatus(from='completed') event exists — should refuse
      const result = await reopenCompletedTaskForAgent(db, s.taskId, coord, {
        userId: "u1",
        source: "user",
      });

      expect(result.reopened).toBe(false);
      // Task should still be running (not modified)
      const taskRow = (await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0];
      expect(await readTaskStatus(db, taskRow?.id)).toBe("running");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns already_open without a second spawn after another caller reopened", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running", coordinatorState: "unknown" });
      await setupWithRuntime(db, s.accountId, s.coordinator.id, s.taskId);
      await closeTaskWithLifecycle(db, s.taskId);
      const coord = (
        await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1)
      )[0];
      if (!coord) throw new Error("no coordinator");
      expect(
        (
          await reopenCompletedTaskForAgent(db, s.taskId, coord, {
            userId: "u1",
            source: "user",
          })
        ).reopened,
      ).toBe(true);
      await db
        .update(agents)
        .set({ state: "unknown", pid: null })
        .where(eq(agents.id, s.coordinator.id));
      const burstAgent = (await db.select().from(agents).where(eq(agents.id, s.coordinator.id)))[0];
      if (!burstAgent) throw new Error("no burst coordinator");
      const spawnCalls = vi.mocked(executeSpawnWorker).mock.calls.length;
      const wakeEffectsBefore = await db
        .select({ id: taskEffects.id })
        .from(taskEffects)
        .where(
          sql`${taskEffects.taskId} = ${s.taskId} and ${taskEffects.effectKind} = 'runtime_wake'`,
        );

      const result = await reopenCompletedTaskForAgent(db, s.taskId, burstAgent, {
        userId: "u1",
        source: "user",
      });

      expect(result).toMatchObject({ outcome: "already_open", reopened: false });
      expect(result.newBranch).toMatch(/followup/);
      expect(vi.mocked(executeSpawnWorker)).toHaveBeenCalledTimes(spawnCalls);
      expect(
        await db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(
            sql`${taskEffects.taskId} = ${s.taskId} and ${taskEffects.effectKind} = 'runtime_wake'`,
          ),
      ).toHaveLength(wakeEffectsBefore.length);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns reopened=false for non-terminal statuses (cancelled, failed, planning)", async () => {
    for (const status of ["cancelled", "failed", "planning"] as const) {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { taskStatus: status, coordinatorState: "unknown" });
        const coordRows = await db
          .select()
          .from(agents)
          .where(eq(agents.id, s.coordinator.id))
          .limit(1);
        const coord = coordRows[0];
        if (!coord) throw new Error("no coordinator");

        const result = await reopenCompletedTaskForAgent(db, s.taskId, coord, {
          userId: "u1",
          source: "user",
        });
        expect(result.reopened).toBe(false);
      } finally {
        await destroyTestDatabase(pglite);
      }
    }
  });

  it.each([null, "{label}/{number}-{slug}"])(
    "followup cycles rerender the current slug and template (%s)",
    async (template) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { taskStatus: "running", coordinatorState: "unknown" });
        await db
          .update(projects)
          .set({ branchNameTemplate: template })
          .where(eq(projects.id, s.projectId));
        await db.update(tasks).set({ slug: "new-slug" }).where(eq(tasks.id, s.taskId));
        await db
          .update(agents)
          .set({ branchName: "unc/old-slug-1/coordinator" })
          .where(eq(agents.id, s.coordinator.id));
        const base = template ? "unc/1-new-slug" : "unc/new-slug-1/coordinator";
        await setupWithRuntime(db, s.accountId, s.coordinator.id, s.taskId);
        await closeTaskWithLifecycle(db, s.taskId);

        const coordRows = await db
          .select()
          .from(agents)
          .where(eq(agents.id, s.coordinator.id))
          .limit(1);
        const coord = coordRows[0];
        if (!coord) throw new Error("no coordinator");

        // First reopen
        const result1 = await reopenCompletedTaskForAgent(db, s.taskId, coord, {
          userId: "u1",
          source: "user",
        });
        expect(result1.reopened).toBe(true);
        if (!result1.reopened) throw new Error();
        expect(result1.newBranch).toBe(base + "-followup-1");

        if (template)
          await db
            .update(projects)
            .set({ branchNameTemplate: "new/{number}-{slug}" })
            .where(eq(projects.id, s.projectId));
        await closeTaskWithLifecycle(db, s.taskId);
        const coord2 = (
          await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1)
        )[0];
        if (!coord2) throw new Error();
        const result2 = await reopenCompletedTaskForAgent(db, s.taskId, coord2, {
          userId: "u1",
          source: "user",
        });
        expect(result2.reopened).toBe(true);
        if (!result2.reopened) throw new Error();
        expect(result2.newBranch).toBe((template ? "new/1-new-slug" : base) + "-followup-2");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("preserves sessionId when reopening", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running", coordinatorState: "unknown" });
      await setupWithRuntime(db, s.accountId, s.coordinator.id, s.taskId);
      await closeTaskWithLifecycle(db, s.taskId);

      // Seed a sessionId on the coord agent; assert it survives the reopen UPDATE.
      const originalSessionId = "sess_abc_should_survive";
      await db
        .update(agents)
        .set({ sessionId: originalSessionId })
        .where(eq(agents.id, s.coordinator.id));

      const coordRows = await db
        .select()
        .from(agents)
        .where(eq(agents.id, s.coordinator.id))
        .limit(1);
      const coord = coordRows[0];
      if (!coord) throw new Error("no coordinator");

      const result = await reopenCompletedTaskForAgent(db, s.taskId, coord, {
        userId: "u1",
        source: "user",
      });
      expect(result.reopened).toBe(true);

      const after = (
        await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1)
      )[0];
      expect(after?.sessionId).toBe(originalSessionId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("waits for removal even after the same Code owner's stop succeeded", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running", coordinatorState: "unknown" });
      await setupWithRuntime(db, s.accountId, s.coordinator.id, s.taskId);
      const closingState = await resolveTaskState(db, s.taskId);
      if (!closingState) throw new Error("closing state missing");
      await claimTaskCloseTransition(db, s.taskId, {
        status: "completed",
        cause: "user",
        commandId: "browser:stop-before-cleanup",
        ingress: "browser",
        expectedRevision: closingState.revision,
        eagerDevNotification: false,
      });
      const closed = await resolveTaskState(db, s.taskId);
      const [owner] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      if (closed?.phase !== "closed" || !owner?.runtimeId) throw new Error("closed owner missing");
      const [closedProjection] = await db
        .select({ lifecycleEventId: taskStates.lastLifecycleEventId })
        .from(taskStates)
        .where(eq(taskStates.taskId, s.taskId));
      if (!closedProjection?.lifecycleEventId) throw new Error("closed lifecycle owner missing");
      await db.insert(taskEffects).values({
        id: ulid(),
        originKey: lifecycleEffectOriginKey(closedProjection.lifecycleEventId),
        taskId: s.taskId,
        effectKind: "runtime_stop",
        target: String(owner.id),
        state: "succeeded",
        runtimeId: owner.runtimeId,
        agentId: String(owner.id),
        executionGeneration: owner.executionGeneration,
        spawnIncarnationId: owner.turnIncarnationId,
        originCycle: closed.cycle,
        payload: { reason: "successful Code closure" },
      });

      const removal = must(await removalPending(db, owner.runtimeId, owner.id), "checkout removal");
      await expect(
        reopenCompletedTaskForAgent(db, s.taskId, owner, {
          userId: s.userId,
          source: "user",
        }),
      ).resolves.toMatchObject({ outcome: "blocked_pending_disposition", reopened: false });
      expect((await db.select().from(agents).where(eq(agents.id, owner.id)))[0]).toMatchObject({
        executionGeneration: owner.executionGeneration,
      });

      await settleAgentDataRemoval(db, removal, { done: true });
      await expect(
        reopenCompletedTaskForAgent(db, s.taskId, owner, {
          userId: s.userId,
          source: "user",
        }),
      ).resolves.toMatchObject({ reopened: true });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not wait for a worker's checkout removal to reopen the coordinator", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        taskStatus: "running",
        coordinatorState: "unknown",
        workerState: "working",
      });
      const worker = must(s.worker, "worker missing");
      const runtimeId = await setupWithRuntime(db, s.accountId, s.coordinator.id, s.taskId);
      await db.update(agents).set({ runtimeId }).where(eq(agents.id, worker.id));
      await closeTaskWithLifecycle(db, s.taskId);
      const row = must(await removalPending(db, runtimeId, worker.id), "worker checkout removal");
      const [coord] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      if (!coord) throw new Error("coordinator missing");
      await expect(
        reopenCompletedTaskForAgent(db, s.taskId, coord, { userId: s.userId, source: "user" }),
      ).resolves.toMatchObject({ outcome: "reopened" });
      expect(await removalPending(db, row.runtimeId, row.agentId)).toMatchObject({ id: row.id });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps a stored follow-up pending without spending attempts while its runtime is offline", async () => {
    const { db, pglite } = await createTestDatabase();
    const unregister = registerSchedulerDueWorkJobs(db);
    try {
      const s = await scaffoldTask(db, { taskStatus: "completed", coordinatorState: "unknown" });
      const runtimeId = await setupWithRuntime(db, s.accountId, s.coordinator.id, s.taskId);
      const row = await requestCheckoutRemoval(db, s.taskId, s.coordinator.id, runtimeId);
      await db.update(runtimes).set({ status: "disconnected" }).where(eq(runtimes.id, runtimeId));
      const text = "One more thing after removal.";
      const chat = await seedCoveringUserChat(db, s.taskId, text);
      let now = new Date();
      await db
        .update(events)
        .set({
          payload: {
            type: "UserChat",
            userId: s.userId,
            text,
            followupIntent: { kind: "closed_success_followup", cycle: 1 },
          },
          followupRepairAt: now,
        })
        .where(eq(events.id, chat));
      for (let pass = 0; pass <= 25; pass++) {
        await runDueWorkJobBatch(db, "followup-recovery", { now });
        const [event] = await db.select().from(events).where(eq(events.id, chat));
        const retryAt = new Date(now.getTime() + 60_000);
        expect(event).toMatchObject({
          followupInputEnqueuedAt: null,
          followupRepairAt: retryAt,
          followupRetryAttempts: 0,
          followupRetryNotBefore: null,
        });
        await runDueWorkJobBatch(db, "followup-recovery", { now: new Date(retryAt.getTime() - 1) });
        expect(
          (await db.select().from(events).where(eq(events.id, chat)))[0]?.followupRepairAt,
        ).toEqual(retryAt);
        now = new Date(retryAt.getTime() + 3_600_000);
      }
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "closed", cycle: 1 });
      await connectTestRuntime(db, runtimeId);
      await settleAgentDataRemoval(db, row, { done: true });
      const [woken] = await db.select().from(events).where(eq(events.id, chat));
      await runDueWorkJobBatch(db, "followup-recovery", {
        now: must(woken?.followupRepairAt, "follow-up wake"),
      });
      expect(woken?.followupRepairAt?.getTime()).toBeLessThan(now.getTime() - 3_600_000);
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "execute", cycle: 2 });
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.triggeringEventId, chat)),
      ).toHaveLength(1);
    } finally {
      unregister();
      await destroyTestDatabase(pglite);
    }
  });

  it("reopens after a removal failure and keeps the follow-up queued with a visible start error", async () => {
    const { db, pglite } = await createTestDatabase();
    const unregister = registerSchedulerDueWorkJobs(db);
    try {
      const s = await scaffoldTask(db, { taskStatus: "completed", coordinatorState: "unknown" });
      const runtimeId = await setupWithRuntime(db, s.accountId, s.coordinator.id, s.taskId);
      const removal = await requestCheckoutRemoval(db, s.taskId, s.coordinator.id, runtimeId);
      const error = "Checkout filesystem is unavailable";
      await db
        .update(agentDataRemovals)
        .set({
          lastError: error,
          attemptedAt: dbNow(),
          retryAt: dbNowPlus(sql`interval '1 hour'`),
        })
        .where(eq(agentDataRemovals.id, removal.id));
      const text = "Keep this message after Start.";
      const chat = await seedCoveringUserChat(db, s.taskId, text);
      await db
        .update(events)
        .set({
          payload: {
            type: "UserChat",
            userId: s.userId,
            text,
            followupIntent: { kind: "closed_success_followup", cycle: 1 },
          },
          followupRepairAt: new Date(),
        })
        .where(eq(events.id, chat));
      await runDueWorkJobBatch(db, "followup-recovery");
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "execute", cycle: 2 });
      const [wake] = await db
        .select()
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_wake")));
      await runEffectSweep(db, {
        effectIds: [must(wake, "follow-up wake").id],
        kinds: ["runtime_wake"],
      });
      const [failed] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(failed).toMatchObject({
        errorType: "spawn_failed",
        lastErrorProviderCode: "agent_data_removal_failed",
        lastErrorMessage: error,
      });
      const input = () =>
        db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.triggeringEventId, chat));
      const [waiting] = await input();
      expect(waiting).toMatchObject({ deliveryAttemptId: null });
      expect(waiting?.payload).toContain(text);
      expect(await removalPending(db, runtimeId, s.coordinator.id)).toMatchObject({
        id: removal.id,
      });
      await settleAgentDataRemoval(db, removal, { done: true });
      await runDueWorkJobBatch(db, "followup-recovery");
      expect(await input()).toHaveLength(1);
    } finally {
      unregister();
      await destroyTestDatabase(pglite);
    }
  });

  /** Close a task whose owners outnumber one proposal, with a follow-up already queued. */
  async function bulkCloseFixture(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    options: { owners: number; firstId: number; conversation?: boolean; live?: boolean },
  ) {
    const s = await scaffoldTask(db, {
      taskStatus: "running",
      coordinatorState: options.live ? "working" : "unknown",
      withWorker: false,
      repository: options.conversation ? false : undefined,
    });
    if (options.conversation) {
      await updateTaskPolicy(db, s.taskId, {
        kind: "collab",
        origin: "channel",
        deliveryCode: "not_required",
      });
    }
    const runtimeId = await setupWithRuntime(db, s.accountId, s.coordinator.id, s.taskId);
    await db
      .update(agents)
      .set({ turnIncarnationId: crypto.randomUUID() })
      .where(eq(agents.id, s.coordinator.id));
    await db.insert(agents).values(
      Array.from({ length: options.owners - 1 }, (_, index): typeof agents.$inferInsert => ({
        id: options.firstId + index,
        taskId: s.taskId,
        roleId: s.coordinatorRoleId,
        runtimeId,
        state: options.live ? "working" : "unknown",
        turnIncarnationId: options.live ? crypto.randomUUID() : null,
        worktreePath: `/tree/${String(index)}`,
        branchName: "worker",
        wireName: `owner_${String(index)}`,
        instanceIndex: index + 1,
        agentConfig: { type: "claude" as const, model: "sonnet" },
      })),
    );
    return { s, runtimeId };
  }

  async function closeWithStopTail(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    options: { owners: number; firstId: number },
  ) {
    const { s } = await bulkCloseFixture(db, { ...options, live: true });
    const closing = must(await resolveTaskState(db, s.taskId), "closing state");
    await claimTaskCloseTransition(db, s.taskId, {
      status: "failed",
      cause: "runtime",
      commandId: `test:failed-close:${s.taskId}`,
      ingress: "browser",
      expectedRevision: closing.revision,
      eagerDevNotification: false,
    });
    const terminalEventId = must(
      (await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0]
        ?.lastLifecycleEventId ?? undefined,
      "failure event",
    );
    const stops = async (cycle: number) =>
      (await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))).filter(
        (row) => row.originCycle === cycle && row.effectKind === "runtime_stop",
      );
    const continuation = async (cycle: number) =>
      must(
        (
          await db
            .select()
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, s.taskId),
                eq(taskEffects.originCycle, cycle),
                sql`${taskEffects.payload}->>'repairKey' = ${terminalTeardownBackfillKey(s.taskId)}`,
              ),
            )
        )[0],
        "stop continuation",
      );
    const drain = async (cycle: number) => {
      let row = await continuation(cycle);
      const maxAttempts = Math.ceil(options.owners / 32) + 1;
      for (let attempt = 0; attempt < maxAttempts && row.state === "pending"; attempt++) {
        await runEffectSweep(db, {
          lane: "db",
          localSessions: [],
          effectIds: [row.id],
          limit: 1,
          now: row.retryNotBefore ?? row.availableAt,
        });
        row = await continuation(cycle);
      }
      expect(row).toMatchObject({ state: "succeeded" });
      return (await stops(cycle)).filter((effect) => effect.originKey.startsWith("projection:"));
    };
    return { s, terminalEventId, stops, continuation, drain };
  }

  async function prepareBulkFollowup(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    s: { taskId: string; userId: string },
  ) {
    const chat = await seedCoveringUserChat(db, s.taskId, "One more thing.");
    const start = Date.now();
    await db
      .update(events)
      .set({
        payload: {
          type: "UserChat",
          userId: s.userId,
          text: "One more thing.",
          followupIntent: { kind: "closed_success_followup", cycle: 1 },
        },
        followupRepairAt: new Date(start),
      })
      .where(eq(events.id, chat));
    let pass = 0;
    return async () => {
      pass += 1;
      await runDueWorkJobBatch(db, "followup-recovery", { now: new Date(start + pass * 600_000) });
      return {
        inputs: await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.triggeringEventId, chat)),
        wakes: await db
          .select()
          .from(taskEffects)
          .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_wake"))),
      };
    };
  }

  it("writes all 285 checkout removals at close and waits only for the coordinator", async () => {
    const { db, pglite } = await createTestDatabase();
    const unregister = registerSchedulerDueWorkJobs(db);
    try {
      const { s, runtimeId } = await bulkCloseFixture(db, { owners: 285, firstId: 10_001 });
      const removals = () =>
        db
          .select()
          .from(agentDataRemovals)
          .where(eq(agentDataRemovals.runtimeId, runtimeId))
          .orderBy(agentDataRemovals.agentId);
      await closeTaskWithLifecycle(db, s.taskId, "user", { confirmCoordinator: false });
      const first = await removals();
      expect(first).toHaveLength(285);
      expect(first.every((row) => row.scope === "checkout")).toBe(true);
      expect(new Set(first.map((row) => row.agentId)).size).toBe(285);

      const runFollowup = await prepareBulkFollowup(db, s);
      expect(await runFollowup()).toEqual({ inputs: [], wakes: [] });
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "closed", cycle: 1 });
      await confirmTestAgentDataRemoval(db, runtimeId, s.coordinator.id);
      const reopened = await runFollowup();
      expect(reopened.inputs).toHaveLength(1);
      expect(reopened.wakes).toHaveLength(1);
      expect(await runFollowup()).toEqual(reopened);
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "execute", cycle: 2 });
      expect(await removals()).toEqual(first.filter((row) => row.agentId !== s.coordinator.id));

      // The next close adds only the coordinator's new removal; worker rows retain their identities.
      await closeTaskWithLifecycle(db, s.taskId, "user", { confirmCoordinator: false });
      const second = await removals();
      expect(second.filter((row) => row.agentId !== s.coordinator.id)).toEqual(
        first.filter((row) => row.agentId !== s.coordinator.id),
      );
      expect(second.find((row) => row.agentId === s.coordinator.id)?.id).not.toBe(
        first.find((row) => row.agentId === s.coordinator.id)?.id,
      );
    } finally {
      unregister();
      await destroyTestDatabase(pglite);
    }
  });

  it("follows the applied conversation close past an obsolete lifecycle fact", async () => {
    const { db, pglite } = await createTestDatabase();
    const unregister = registerSchedulerDueWorkJobs(db, { includeRetention: true });
    try {
      const { s, runtimeId } = await bulkCloseFixture(db, {
        owners: 2,
        firstId: 10_001,
        conversation: true,
      });
      const parkedAt = new Date(Date.now() - 365 * 86_400_000);
      const anchor = new Date(parkedAt.getTime() - 1);
      await updateTaskPolicy(db, s.taskId, { dormancyStartedAt: anchor });
      expect(
        await applyDormancyPark(db, {
          taskId: s.taskId,
          now: parkedAt,
          anchor,
          agents: await db.select().from(agents).where(eq(agents.taskId, s.taskId)),
        }),
      ).toMatchObject({ parked: true });
      expect(await runDueWorkJobBatch(db, "conversation-retention")).toMatchObject({ claimed: 1 });
      const [projection] = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, s.taskId));
      const closedEventId = must(
        projection?.lastLifecycleEventId ?? undefined,
        "retention close event",
      );
      const closed = must(await resolveTaskState(db, s.taskId), "closed state");
      expect(closed).toMatchObject({ phase: "closed", closure: { cause: "conversation" } });
      const obsolete = await db.transaction((tx) =>
        appendAndProjectTaskLifecycle(tx, {
          taskId: s.taskId,
          dedupeKey: `test:obsolete-after-conversation:${s.taskId}`,
          previousLifecycleEventId: closedEventId,
          source: "system",
          payload: { type: "TaskFailed", cycle: closed.cycle, cause: "agent_exit" },
          lockOwners: () =>
            Promise.resolve({
              currentPlanId: closed.currentPlanId,
              activePlanValidationRoundId: closed.activePlanValidationRoundId,
              currentResultId: null,
              currentResultAttemptId: null,
              activeResultValidationRoundId: closed.activeResultValidationRoundId,
              currentRepositoryHead: null,
            }),
        }),
      );
      expect(obsolete.applied).toBe(false);

      const runFollowup = await prepareBulkFollowup(db, s);
      expect(await runFollowup()).toEqual({ inputs: [], wakes: [] });
      await confirmTestAgentDataRemoval(db, runtimeId, s.coordinator.id, "agent");
      const reopened = await runFollowup();
      expect(reopened.inputs).toHaveLength(1);
      expect(reopened.wakes).toHaveLength(1);
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "execute", cycle: 2 });
      expect(await removalPending(db, runtimeId, 10_001)).toMatchObject({ scope: "agent" });
    } finally {
      unregister();
      await destroyTestDatabase(pglite);
    }
  });

  describe("teardown continuation restart migration", () => {
    const HOUR = 3_600_000;
    let database: Awaited<ReturnType<typeof createTestDatabase>>;
    beforeEach(async () => {
      database = await createTestDatabase();
    });
    afterEach(() => destroyTestDatabase(database.pglite));

    const migrate = () =>
      database.db.transaction(async (tx) => {
        for (const statement of migrationStatements("_rearm_terminal_teardown_backfills"))
          await tx.execute(sql.raw(statement));
      });
    const effectRows = (taskId: string) =>
      database.db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.taskId, taskId))
        .orderBy(taskEffects.id);
    /** Put the continuation 25 hours into a retry episode that lasts 24. */
    const stall = async (
      id: string,
      changes: Partial<typeof taskEffects.$inferInsert>,
    ): Promise<typeof taskEffects.$inferSelect> => {
      const [row] = await database.db
        .update(taskEffects)
        .set({
          retryAttempts: 290,
          retryFirstFailedAt: new Date(Date.now() - 25 * HOUR),
          retryNotBefore: null,
          retryLastError: "Internal server error",
          lastError: "Internal server error",
          ...changes,
        })
        .where(eq(taskEffects.id, id))
        .returning();
      return must(row, "stalled continuation");
    };

    it.each(["dead", "pending"] as const)("finishes a %s continuation", async (state) => {
      const { continuation, stops, drain } = await closeWithStopTail(database.db, {
        owners: 160,
        firstId: 2_147_483_400,
      });
      const { id } = await continuation(1);
      await stall(id, {
        state,
        retryGaveUpAt: state === "dead" ? new Date() : null,
        availableAt: new Date(Date.now() + HOUR),
        retryNotBefore: new Date(Date.now() + HOUR),
      });
      await migrate();
      expect(await continuation(1)).toMatchObject({
        state: "pending",
        retryAttempts: 0,
        retryFirstFailedAt: null,
        retryNotBefore: null,
        retryGaveUpAt: null,
      });
      // Claimed on the database clock, an hour before either stored deadline.
      expect(
        await runEffectSweep(database.db, {
          lane: "db",
          localSessions: [],
          effectIds: [id],
          limit: 1,
        }),
      ).toMatchObject({ claimed: 1 });
      const tail = await drain(1);
      const longestKey = Math.max(...tail.map((row) => row.originKey.length));
      // Allow a UUID task id and ten-digit cycle in the stop owner key.
      const widestKey = longestKey + (36 - must(tail[0], "tail stop").taskId.length) + 9;
      expect(widestKey).toBe("projection:".length + 417);
      expect(widestKey).toBeLessThanOrEqual("projection:".length + 447);
      const targets = (await stops(1)).map((row) => row.target);
      expect(targets).toHaveLength(160);
      expect(new Set(targets).size).toBe(160);
    });

    it("recovers an abandoned lease past its old deadline", async () => {
      const { continuation, stops, drain } = await closeWithStopTail(database.db, {
        owners: 160,
        firstId: 10_001,
      });
      const { id } = await continuation(1);
      await stall(id, {
        state: "leased",
        leaseToken: "stopped-worker",
        leaseExpiresAt: new Date(Date.now() - 1000),
        attemptState: "dispatched",
      });
      await migrate();
      expect(await continuation(1)).toMatchObject({
        state: "leased",
        leaseToken: "stopped-worker",
      });
      const now = new Date();
      expect(await sweepExpiredLeases(database.db, { now })).toMatchObject({
        inspected: 1,
        rearmed: 1,
      });
      const recovered = await continuation(1);
      expect(recovered).toMatchObject({ state: "pending", retryFirstFailedAt: now });
      expect(recovered.retryNotBefore?.getTime()).toBeGreaterThan(now.getTime());
      await drain(1);
      expect(await stops(1)).toHaveLength(160);
    });

    it("leaves a live lease with its owner", async () => {
      const { continuation } = await closeWithStopTail(database.db, {
        owners: 160,
        firstId: 10_001,
      });
      const { id } = await continuation(1);
      const leaseExpiresAt = new Date(Date.now() + HOUR);
      const before = await stall(id, {
        state: "leased",
        leaseToken: "live-worker",
        leaseExpiresAt,
        attemptState: "dispatched",
      });
      await migrate();
      expect(await sweepExpiredLeases(database.db)).toMatchObject({ inspected: 0 });
      expect(await continuation(1)).toMatchObject({
        state: "leased",
        leaseToken: "live-worker",
        leaseExpiresAt,
        attempts: before.attempts,
        availableAt: before.availableAt,
        retryFirstFailedAt: null,
      });
    });

    it("ignores refused and reopened stops and unrelated follow-up rows", async () => {
      const { db } = database;
      const { s, terminalEventId, continuation, drain } = await closeWithStopTail(db, {
        owners: 160,
        firstId: 10_001,
      });
      const { id } = await continuation(1);
      const chat = await seedCoveringUserChat(db, s.taskId, "One more thing.");
      const chatRow = async () =>
        must((await db.select().from(events).where(eq(events.id, chat)))[0], "chat");
      await db
        .update(events)
        .set({
          followupRetryAttempts: 290,
          followupRetryFirstFailedAt: new Date(Date.now() - 25 * HOUR),
          followupRetryGaveUpAt: new Date(),
        })
        .where(eq(events.id, chat));
      const expired = await chatRow();
      await stall(id, { state: "dead", retryFirstFailedAt: null, retryGaveUpAt: null });
      const refused = await effectRows(s.taskId);
      await migrate();
      expect(await effectRows(s.taskId)).toEqual(refused);
      expect(await chatRow()).toEqual(expired);

      await db.update(taskEffects).set({ state: "pending" }).where(eq(taskEffects.id, id));
      await drain(1);
      await expect(
        backfillTerminalTeardownEffects(db, { taskId: s.taskId, originCycle: 1 }),
      ).resolves.toEqual({ outcome: "complete" });
      await runGuardedReopenCommand(db, {
        taskId: s.taskId,
        terminalEventId,
        commandId: "test:retry-failed-stop-tail",
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        proposal: { type: "retry_error", toPhase: "execute" },
      });
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({ cycle: 2 });
      await expect(
        backfillTerminalTeardownEffects(db, { taskId: s.taskId, originCycle: 1 }),
      ).resolves.toMatchObject({ outcome: "refused" });
      await stall(id, { state: "dead", retryGaveUpAt: new Date() });
      const reopened = await effectRows(s.taskId);
      await migrate();
      expect(await effectRows(s.taskId)).toEqual(reopened);
      expect(await chatRow()).toEqual(expired);
    });

    it("keeps the stops a 100-owner chunk already armed", async () => {
      const { db } = database;
      const { s, continuation, stops, drain } = await closeWithStopTail(db, {
        owners: 285,
        firstId: 101,
      });
      // Replace the first chunk with 100 owners armed under a single key.
      await db
        .delete(taskEffects)
        .where(
          and(eq(taskEffects.taskId, s.taskId), sql`${taskEffects.originKey} LIKE 'projection:%'`),
        );
      await db
        .delete(taskEffectOrigins)
        .where(
          and(
            eq(taskEffectOrigins.taskId, s.taskId),
            sql`${taskEffectOrigins.originKey} LIKE 'projection:%'`,
          ),
        );
      const covered = new Set((await stops(1)).map((row) => row.target));
      const chunk = (
        await db.select().from(agents).where(eq(agents.taskId, s.taskId)).orderBy(agents.id)
      )
        .filter((owner) => !covered.has(String(owner.id)))
        .slice(0, 100);
      const commandId = `terminal-teardown:${s.taskId}:1:${chunk.map((owner) => owner.id).join(",")}`;
      await db.transaction((tx) =>
        mutateTaskPresentationInTransaction(
          tx,
          {
            taskId: s.taskId,
            commandId,
            kind: "recompute_projections",
            ingress: "effect_callback",
          },
          serializeProjectionMutationInput({
            ownerMutations: [],
            effects: chunk.map((owner) => ({
              kind: "runtime_stop" as const,
              target: String(owner.id),
              payload: { reason: TERMINAL_STOP_REASON },
              runtimeOwner: {
                runtimeId: must(owner.runtimeId ?? undefined, "runtime"),
                agentId: String(owner.id),
                executionGeneration: owner.executionGeneration,
                spawnIncarnationId: must(owner.turnIncarnationId ?? undefined, "incarnation"),
              },
            })),
          }),
        ),
      );
      const armed = async () =>
        (await effectRows(s.taskId)).filter((row) => row.originKey === `projection:${commandId}`);
      const before = await armed();
      expect(before).toHaveLength(100);
      await stall((await continuation(1)).id, { state: "dead", retryGaveUpAt: new Date() });

      await migrate();
      const tail = await drain(1);
      expect(await armed()).toEqual(before);
      expect(await recheckEffectExecution(db, must(before[0], "earlier stop"))).toMatchObject({
        outcome: "approved",
      });
      expect(new Set(tail.map((row) => row.originKey)).size).toBe(3);
      const targets = (await stops(1)).map((row) => row.target);
      expect(targets).toHaveLength(285);
      expect(new Set(targets).size).toBe(285);
    });
  });

  const scratchProofs = [
    "exact exit",
    "covered exit",
    "reconciled absence",
    "stop reports absence",
  ] as const;
  it.each(scratchProofs)("reuses a repo-less scratch workspace with %s", async (proof) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        taskStatus: "running",
        coordinatorState: "working",
        repository: false,
      });
      const retainedScratch = `/repos/agents/${String(s.coordinator.id)}/scratch`;
      const spawnIncarnationId = crypto.randomUUID();
      await db
        .update(agents)
        .set({
          branchName: "",
          turnIncarnationId: spawnIncarnationId,
          pid: 1234,
          worktreePath: retainedScratch,
          executionProjectId: s.projectId,
          executionRepo: { kind: "scratch", projectId: s.projectId, readOnly: false },
          sessionId: "retained-scratch-session",
          promptSnapshot: "retained scratch prompt",
          promptSnapshotFingerprint: {
            version: 1,
            audience: "coordinator",
            agentConfig: { type: "claude", model: "opus", effort: null },
          },
        })
        .where(eq(agents.id, s.coordinator.id));
      const runtimeId = await setupWithRuntime(db, s.accountId, s.coordinator.id, s.taskId);
      const currentCoordinator = async () =>
        must(
          (await db.select().from(agents).where(eq(agents.id, s.coordinator.id)))[0],
          "coordinator",
        );
      const readLifecycle = (kind: "AgentLifecycleExited" | "AgentLifecycleReconciled") =>
        db
          .select({ payload: events.payload })
          .from(events)
          .where(and(eq(events.lifecycleAgentId, s.coordinator.id), eq(events.eventType, kind)));
      const { closeRuntimeSession, handleRuntimeSignal } = await import("@/server/runtime/signals");
      const streamEpoch = crypto.randomUUID();
      let authority = must(authorityForRuntime(runtimeId), "runtime authority");
      const sendSignal = (signal: Parameters<typeof handleRuntimeSignal>[0]) =>
        handleRuntimeSignal(
          signal,
          testSignalContext({
            runtimeId,
            connectionId: authority.connectionId,
            sessionAuthority: authority,
            signalId: crypto.randomUUID(),
          }),
        );
      const reconnect = async () => {
        expect(await closeRuntimeSession(db, runtimeId, authority)).toBe("released");
        authority = registerStubRuntimeSocket(runtimeId);
        await connectTestRuntime(db, runtimeId, { session: authority });
      };
      const emptySnapshot = async () => {
        await reconnect();
        await sendSignal(
          activeAgentsSignal([], authority.connectionId, {
            streamEpoch,
            stateSequenceHighWater: 2,
          }),
        );
        return must((await readLifecycle("AgentLifecycleReconciled"))[0], "snapshot absence");
      };
      const closingState = must(await resolveTaskState(db, s.taskId), "scratch close state");
      await claimTaskCloseTransition(db, s.taskId, {
        status: "completed",
        cause: "user",
        commandId: "browser:review-retained-scratch",
        ingress: "browser",
        expectedRevision: closingState.revision,
        eagerDevNotification: false,
      });
      expect(await removalPending(db, runtimeId, s.coordinator.id)).toBeUndefined();
      const [stop] = await db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, s.taskId),
            eq(taskEffects.effectKind, "runtime_stop"),
            eq(taskEffects.agentId, String(s.coordinator.id)),
          ),
        );
      if (!stop) throw new Error("Missing scratch retention stop");
      expect(stop).toMatchObject({
        runtimeId,
        spawnIncarnationId,
        payload: { workspaceRetention: { worktreePath: retainedScratch } },
      });
      const pendingCoordinator = await currentCoordinator();
      const attemptReopen = async () =>
        reopenCompletedTaskForAgent(db, s.taskId, await currentCoordinator(), {
          userId: s.userId,
          source: "user",
        });
      const blocked = { outcome: "blocked_pending_disposition", reopened: false };
      expect(await attemptReopen()).toMatchObject(blocked);
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "closed", cycle: 1 });
      if (proof === "reconciled absence") {
        expect((await emptySnapshot()).payload).toMatchObject({
          processAbsent: true,
          spawnIncarnationId,
          state: "unknown",
          pid: null,
        });
      }
      // The retried stop can get a response on the new connection before
      // the empty snapshot has been processed.
      if (proof === "stop reports absence") {
        await reconnect();
        expect(await readLifecycle("AgentLifecycleReconciled")).toEqual([]);
      }
      // Install the covered sequence independently so the exit path isn't
      // accidentally validated by a reconciliation for this same stop.
      if (proof === "covered exit")
        await setRuntimeStateStream(db, runtimeId, { epoch: streamEpoch, sequence: 2 });
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const ack = await acceptRuntimeCommand(...args);
        if (proof === "stop reports absence" && args[1].type === "StopAgent")
          throw new CommandAckRejectedError(
            ack.commandId,
            `unknown agent: ${String(s.coordinator.id)}`,
          );
        return ack;
      });
      await runEffectSweep(db, { effectIds: [stop.id], kinds: ["runtime_stop"] });
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.id, stop.id)))[0],
      ).toMatchObject({
        state: "succeeded",
        result: proof === "stop reports absence" ? { processAbsent: true } : null,
      });
      expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command)).toMatchObject([
        {
          type: "StopAgent",
          agentId: String(s.coordinator.id),
          expectedSpawnIncarnationId: spawnIncarnationId,
        },
      ]);
      const appendExit = async (obsoleteReason?: "stale_incarnation") => {
        const owner = await currentCoordinator();
        return db.transaction((tx) =>
          appendAndProjectAgentLifecycle(tx, {
            taskId: s.taskId,
            agentId: s.coordinator.id,
            previousLifecycleEventId: owner.lastLifecycleEventId,
            dedupeKey: `test:retained-scratch-exit:${s.taskId}`,
            source: "runtime",
            preclassifiedObsoleteReason: obsoleteReason,
            payload: {
              type: "AgentLifecycleExited",
              agentId: s.coordinator.id,
              runtimeId,
              executionGeneration: owner.executionGeneration,
              spawnIncarnationId,
              exitCode: 0,
              signal: null,
              reason: "stopped",
            },
          }),
        );
      };
      if (proof === "exact exit" || proof === "covered exit") {
        expect(await attemptReopen()).toMatchObject(blocked);
        if (proof === "exact exit") await appendExit();
        else {
          await appendExit("stale_incarnation");
          const sendExit = (stateSequence: number, incarnation: string) =>
            sendSignal(
              identifiedRuntimeSignal({
                type: "AgentExited",
                agentId: String(s.coordinator.id),
                executionGeneration: pendingCoordinator.executionGeneration,
                spawnIncarnationId: incarnation,
                streamEpoch,
                stateSequence,
                exitCode: 0,
                signal: null,
                exitReason: "stopped",
              }),
            );
          const otherIncarnation = crypto.randomUUID();
          await sendExit(1, otherIncarnation);
          const exitPayloads = async () =>
            (await readLifecycle("AgentLifecycleExited")).map(({ payload }) => payload);
          expect(await exitPayloads()).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                spawnIncarnationId,
                streamObsoleteReason: "stale_incarnation",
              }),
              expect.objectContaining({
                spawnIncarnationId: otherIncarnation,
                streamObsoleteReason: "sequence_superseded",
              }),
            ]),
          );
          expect(await attemptReopen()).toMatchObject(blocked);
          await sendExit(2, spawnIncarnationId);
          expect(await exitPayloads()).toContainEqual(
            expect.objectContaining({
              spawnIncarnationId,
              streamObsoleteReason: "sequence_superseded",
            }),
          );
          expect(await currentCoordinator()).toMatchObject({ state: "working", pid: 1234 });
          expect(await attemptReopen()).toMatchObject(blocked);
          await reconnect();
          expect(await currentCoordinator()).toMatchObject({ state: "unknown", pid: null });
        }
      } else {
        expect(await readLifecycle("AgentLifecycleExited")).toEqual([]);
      }
      const coordinator = await currentCoordinator();
      expect(coordinator.worktreePath).toBe(retainedScratch);

      const result = await reopenCompletedTaskForAgent(db, s.taskId, coordinator, {
        userId: s.userId,
        source: "user",
      });

      expect(result).toMatchObject({ outcome: "reopened", reopened: true, newBranch: "" });
      const [after] = await db
        .select({
          executionGeneration: agents.executionGeneration,
          sessionId: agents.sessionId,
          turnIncarnationId: agents.turnIncarnationId,
        })
        .from(agents)
        .where(eq(agents.id, s.coordinator.id));
      expect(after).toMatchObject({
        executionGeneration: 1,
        sessionId: "retained-scratch-session",
      });
      const [wake] = await db
        .select()
        .from(taskEffects)
        .where(
          sql`${taskEffects.taskId} = ${s.taskId} and ${taskEffects.effectKind} = 'runtime_wake'`,
        );
      expect(wake).toMatchObject({
        executionGeneration: 1,
        spawnIncarnationId: after?.turnIncarnationId,
        state: "pending",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("starts fresh scratch when there is no runtime to retain the workspace", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        taskStatus: "running",
        coordinatorState: "unknown",
        repository: false,
      });
      await db
        .update(agents)
        .set({
          runtimeId: null,
          branchName: "",
          worktreePath: `/repos/agents/${String(s.coordinator.id)}/scratch`,
          executionProjectId: s.projectId,
          executionRepo: { kind: "scratch", projectId: s.projectId, readOnly: false },
          turnIncarnationId: null,
          sessionId: "session-on-unavailable-runtime",
          promptSnapshot: "stale retained prompt",
          promptSnapshotFingerprint: {
            version: 1,
            audience: "coordinator",
            agentConfig: { type: "claude", model: "opus", effort: null },
          },
        })
        .where(eq(agents.id, s.coordinator.id));
      const closingState = await resolveTaskState(db, s.taskId);
      if (closingState === null) throw new Error("runtime-less scratch close state missing");
      await claimTaskCloseTransition(db, s.taskId, {
        status: "completed",
        cause: "user",
        commandId: "browser:review-runtime-less-scratch",
        ingress: "browser",
        expectedRevision: closingState.revision,
        eagerDevNotification: false,
      });
      expect(
        await db
          .select()
          .from(agentDataRemovals)
          .where(eq(agentDataRemovals.agentId, s.coordinator.id)),
      ).toEqual([]);
      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      await db
        .update(runtimes)
        .set({
          status: "connected",
          availableAdapters: [
            {
              id: "claude",
              name: "Claude",
              models: [
                { efforts: [], id: "opus" },
                { efforts: [], id: "sonnet" },
              ],
            },
          ],
        })
        .where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);
      await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
      const [coordinator] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      if (!coordinator) throw new Error("no runtime-less coordinator");

      await expect(
        reopenCompletedTaskForAgent(db, s.taskId, coordinator, {
          userId: s.userId,
          source: "user",
        }),
      ).resolves.toMatchObject({ outcome: "reopened", reopened: true, newBranch: "" });
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "execute",
        cycle: 2,
        mode: ["followup"],
      });
      const [fresh] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(fresh).toMatchObject({
        runtimeId,
        executionGeneration: 1,
        sessionId: null,
        promptSnapshot: null,
        promptSnapshotFingerprint: null,
      });
      const [wake] = await db
        .select()
        .from(taskEffects)
        .where(
          sql`${taskEffects.taskId} = ${s.taskId} and ${taskEffects.effectKind} = 'runtime_wake'`,
        );
      expect(wake).toMatchObject({
        runtimeId,
        executionGeneration: 1,
        spawnIncarnationId: fresh?.turnIncarnationId,
        state: "pending",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("read-only review spawn credential expiry", () => {
  it.each([
    "success",
    "second_expiry",
    "ambiguous",
    "restart_success",
    "restart_second_expiry",
  ] as const)("bounds durable reissue: %s", async (outcome) => {
    const { db, pglite } = await createTestDatabase();
    const { executeDurableSpawn } = await import("@/server/engine/durable-spawn");
    const { prepareExecutionFetchCredential } = await import("@/server/git/remote-credentials");
    const { getForgeTokenMinter } = await import("@/server/git/forge-token-minter");
    const { GITHUB_APP_OPERATION_PERMISSIONS } =
      await import("@/server/git/github-app/operation-permissions");
    const { readTaskExecutionRepository } = await import("@/server/git/task-repository");
    const { seedVerifiedGitCoordinator } = await import("../helpers/verified-git-execution");
    const { accountIntegrations, accountIntegrationProjects } = await import("@/server/db/schema");
    const actualLifecycle = await vi.importActual<typeof import("@/server/engine/lifecycle")>(
      "@/server/engine/lifecycle",
    );
    const { registerStubRuntimeSocket } = await import("@/server/runtime/connection");
    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    const { identifiedRuntimeSignal, testSignalContext, TEST_STREAM_EPOCH } =
      await import("../helpers/runtime-signal");
    const { runSendBoundary } = await import("../helpers/runtime-command-mocks");
    const { CommandAckLostError } = await import("@/server/runtime/connection");
    const { newWireCommandId } = await import("@/server/runtime/command-id");
    try {
      const s = await scaffoldTask(db, {
        taskStatus: "review",
        coordinatorState: "unknown",
        withWorker: false,
      });
      await seedVerifiedGitCoordinator(db, s);
      const rt = await createTestRuntime(db, { accountId: s.accountId });
      let authority = registerStubRuntimeSocket(rt.runtimeId);
      let connectionId = authority.connectionId;
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: connectionId,
          activeConnectionSeq: authority.activeConnectionSeq,
          connectionLeaseAt: new Date(),
        })
        .where(eq(runtimes.id, rt.runtimeId));
      await setRuntimeStateStream(db, rt.runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
      await connectTestRuntime(db, rt.runtimeId);
      await db
        .update(agents)
        .set({
          runtimeId: rt.runtimeId,
          sessionId: null,
          sessionProvisional: false,
          promptSnapshot: null,
          promptSnapshotFingerprint: null,
          pid: null,
        })
        .where(eq(agents.id, s.coordinator.id));
      const [agent] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      if (!agent || !task) throw new Error("Review fixture missing");
      const repo = await readTaskExecutionRepository(db, task);
      if (repo.kind !== "pinned") throw new Error("Missing exact checkout");
      await db
        .delete(accountIntegrationProjects)
        .where(eq(accountIntegrationProjects.projectId, s.projectId));
      await db.insert(accountIntegrations).values({
        id: ulid(),
        accountId: s.accountId,
        provider: "github_app",
        externalId: "1777",
        displayName: "Review installation",
        config: {
          targetLogin: "o",
          targetType: "Organization",
          repositorySelection: "selected",
          suspendedAt: null,
          boundByUserId: null,
          coverageSyncedAt: null,
          capabilities: {
            events: null,
            appPermissions: null,
            permissions: GITHUB_APP_OPERATION_PERMISSIONS.push,
            checkedAt: new Date().toISOString(),
          },
        },
        coverage: [{ repoId: "123", key: "o/r", fullName: "o/r" }],
      });
      const mint = vi
        .spyOn(getForgeTokenMinter(), "mintInstallationToken")
        .mockImplementation((_id, opts) =>
          Promise.resolve({
            token: opts?.fresh ? "replacement" : "initial",
            expiresAt: new Date(Date.now() + 30_000),
            permissions: { contents: "read", metadata: "read" },
            repositoryIds: [123],
            repositorySelection: "selected",
          }),
        );
      const base = await prepareExecutionFetchCredential(db, repo);
      let sends = 0;
      const admitted: Extract<
        import("@/server/runtime/protocol").RuntimeCommandBody,
        { type: "SpawnAgent" }
      >[] = [];
      const commandIds: (string | undefined)[] = [];
      const restart = outcome.startsWith("restart_");
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const command = args[1];
        await runSendBoundary(args);
        if (command.type === "SpawnAgent") {
          sends += 1;
          admitted.push(command);
          commandIds.push(args[4]);
          if (restart && sends === 1)
            return {
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: args[4] ?? newWireCommandId(),
              accepted: true,
            };
          if (outcome === "ambiguous")
            throw new CommandAckLostError({
              runtimeId: rt.runtimeId,
              commandId: args[4] ?? newWireCommandId(),
              commandType: "SpawnAgent",
              dispatchedAt: new Date(),
              message: "ACK lost",
            });
          const identity = {
            agentId: command.agentId,
            executionGeneration: command.executionGeneration,
            spawnIncarnationId: command.spawnIncarnationId,
          };
          await handleRuntimeSignal(
            identifiedRuntimeSignal(
              sends === 2 && (outcome === "success" || outcome === "restart_success")
                ? { type: "AgentSpawned", ...identity, pid: 4242, turnEpoch: 0 }
                : {
                    type: "SpawnFailed",
                    ...identity,
                    error: "expired",
                    errorClass: "auth_rejected",
                    failedRepoUrl: command.gitConfig?.repoUrl,
                  },
            ),
            testSignalContext({
              runtimeId: rt.runtimeId,
              connectionId,
              sessionAuthority: authority,
              signalId: crypto.randomUUID(),
            }),
          );
        }
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: args[4] ?? newWireCommandId(),
          accepted: true,
        };
      });
      vi.mocked(executeSpawnWorker).mockImplementation(actualLifecycle.executeSpawnWorker);
      const operation = executeDurableSpawn({
        db,
        coordinatorRuntimeId: rt.runtimeId,
        workerAgentId: agent.id,
        executionGeneration: agent.executionGeneration,
        initialPrompt: "Review the linked repository",
        mcpSessionToken: "review-jwt",
        adapterType: agent.agentConfig.type,
        model: agent.agentConfig.model,
        authority,
        gitConfig: {
          repoUrl: repo.repoUrl,
          verifiedOwner: repo.verifiedOwner,
          gitToken: base.envelope,
          authScheme: base.authScheme,
          expiresAt: base.expiresAt,
          remoteCredential: base.witness,
          credentialProjectId: s.projectId,
          worktree: { type: "Detached", parentBranch: repo.baseBranch },
        },
        autoResumeOnQuota: false,
      });
      if (outcome !== "second_expiry") await operation;
      else await expect(operation).rejects.toThrow();
      if (restart) {
        const command = admitted[0];
        if (!command) throw new Error("Initial admission missing");
        const [owner] = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.effectKind, "runtime_spawn"));
        if (!owner) throw new Error("Durable review owner missing");
        expect(JSON.stringify(owner.payload)).not.toContain("review-jwt");
        await db
          .update(taskEffects)
          .set({ dispatchInstanceId: crypto.randomUUID() })
          .where(eq(taskEffects.id, owner.id));
        // Reinstall the local runtime session before replaying expiry to a new dispatcher.
        authority = registerStubRuntimeSocket(rt.runtimeId);
        connectionId = authority.connectionId;
        await connectTestRuntime(db, rt.runtimeId, { session: authority });
        await handleRuntimeSignal(
          identifiedRuntimeSignal({
            type: "SpawnFailed",
            agentId: command.agentId,
            executionGeneration: command.executionGeneration,
            spawnIncarnationId: command.spawnIncarnationId,
            error: "expired after restart",
            errorClass: "auth_rejected",
            failedRepoUrl: command.gitConfig?.repoUrl,
          }),
          testSignalContext({
            runtimeId: rt.runtimeId,
            connectionId,
            sessionAuthority: authority,
            signalId: crypto.randomUUID(),
          }),
        );
        const { runEffectSweep } = await import("@/server/task-state/effects/dispatcher");
        await runEffectSweep(db, { effectIds: [owner.id], limit: 1 });
        const [replacement] = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, owner.id));
        expect(replacement?.state).toBe(outcome === "restart_success" ? "succeeded" : "dead");
        expect(admitted[1]?.spawnIncarnationId).not.toBe(command.spawnIncarnationId);
        expect(admitted[1]?.executionGeneration).toBe(command.executionGeneration);
        expect(commandIds[1]).not.toBe(commandIds[0]);
        await runEffectSweep(db, { effectIds: [owner.id], limit: 1 });
      }
      expect(sends).toBe(outcome === "ambiguous" ? 1 : 2);
      expect(mint.mock.calls.map(([, options]) => options?.fresh === true)).toEqual(
        outcome === "ambiguous" ? [false] : [false, true],
      );
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("memory repair coordinator provisioning", () => {
  async function fixture() {
    const database = await createTestDatabase();
    const scaffold = await scaffoldTask(database.db, { withWorker: false });
    const s = { ...scaffold, taskId: ulid(), taskNumber: 2 };
    await createTaskWithLifecycle(database.db, {
      task: withTaskExecutionPolicy({
        id: s.taskId,
        projectId: s.projectId,
        number: 2,
        workflowId: s.workflowId,
        slug: "memory-repair",
        title: "Repair",
        content: "Repair memory",
        deliveryCode: "required",
        resultRequirement: "required",
        createdBy: s.userId,
      }),
      commandId: ulid(),
      ingress: "browser",
      receipt: { scope: "project", scopeId: s.projectId },
    });
    await installLegacyTaskStatusPreset(database.db, s.taskId, "running");
    const result = { resultId: ulid(), attemptId: ulid() };
    await database.db.insert(taskResults).values({
      id: result.resultId,
      projectId: s.projectId,
      taskId: s.taskId,
      cycle: 1,
      number: 1,
    });
    await database.db.insert(resultAttempts).values({
      id: result.attemptId,
      projectId: s.projectId,
      taskId: s.taskId,
      resultId: result.resultId,
      cycle: 1,
      attemptNumber: 1,
      commandId: ulid(),
      summary: "Server-owned memory completion",
      requestHash: "e".repeat(64),
      validationRequired: false,
      state: "changes_requested",
    });
    await database.db
      .update(taskResults)
      .set({ currentAttemptId: result.attemptId })
      .where(eq(taskResults.id, result.resultId));
    const kindId = ulid();
    const stageId = ulid();
    await database.db
      .insert(memoryKinds)
      .values({ id: kindId, projectId: s.projectId, name: "entity", description: "Entities" });
    await database.db.insert(memoryStages).values({
      id: stageId,
      projectId: s.projectId,
      ownerTaskId: s.taskId,
      cycle: 1,
      seq: 1,
      op: "create",
      status: "conflict",
      revision: 2,
      baseKind: "none",
      description: "Repair knowledge",
      content: "Knowledge",
      kindId,
    });
    const input: RepairCoordinatorObligationInput = {
      projectId: s.projectId,
      taskId: s.taskId,
      notice: {
        variant: "completion",
        resultAttemptId: result.attemptId,
        heads: [{ stageId, revision: 2, seq: 1 }],
        seqs: [{ seq: 1, categories: ["content"], path: "memory/1.md" }],
      },
    };
    return { ...database, s, input, stageId };
  }
  async function provision(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    input: { projectId: string; taskId: string },
  ) {
    return db.transaction(async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, input.taskId))
        .for(TASK_ROW_LOCK);
      return provisionRepairCoordinator(tx, input);
    });
  }
  async function arm(value: Awaited<ReturnType<typeof fixture>>) {
    await value.db.transaction(async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, value.s.taskId))
        .for(TASK_ROW_LOCK);
      await armRepairCoordinatorObligation(tx, value.input);
      await armRepairCoordinatorObligation(tx, value.input);
    });
    const rows = await value.db
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.effectKind, "memory_repair_coordinator"));
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (!row) throw new Error("Missing repair obligation");
    return row;
  }
  async function claim(value: Awaited<ReturnType<typeof fixture>>, id: string) {
    // Move the clocked obligation due without changing its committed failure count.
    await value.db
      .update(taskEffects)
      .set({ availableAt: new Date(0) })
      .where(eq(taskEffects.id, id));
    const [effect] = await claimEffects(value.db, {
      lane: "db",
      kinds: ["memory_repair_coordinator"],
      effectIds: [id],
      limit: 1,
    });
    if (!effect) throw new Error("Repair obligation was not claimable");
    return effect;
  }
  async function runtime(value: Awaited<ReturnType<typeof fixture>>) {
    const { runtimeId } = await createTestRuntime(value.db, {
      accountId: value.s.accountId,
      availableAdapters: [
        { id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
      ],
    });
    await connectTestRuntime(value.db, runtimeId);
    return runtimeId;
  }

  it("adopts the unique existing coordinator without needing a runtime or creating another owner", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      expect(await provision(db, s)).toEqual({ kind: "agent", agentId: s.coordinator.id });
      expect(await provision(db, s)).toEqual({ kind: "agent", agentId: s.coordinator.id });
      expect(await db.select().from(agents).where(eq(agents.taskId, s.taskId))).toHaveLength(1);
      expect(await db.select().from(taskEffects)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("arms or adopts a process owner for an existing unknown coordinator without inline transport", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "unknown" });
      expect(await provision(db, s)).toEqual({ kind: "agent", agentId: s.coordinator.id });
      expect(await provision(db, s)).toEqual({ kind: "agent", agentId: s.coordinator.id });
      const owners = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.effectKind, "agent_spawn_request"));
      expect(owners).toHaveLength(1);
      expect(owners[0]?.target).toBe(`${String(s.coordinator.id)}:0`);
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("creates a coordinator with a lifecycle baseline and one durable capacity-fenced spawn owner", async () => {
    const value = await fixture();
    try {
      const runtimeId = await runtime(value);
      const result = await provision(value.db, value.input);
      expect(result.kind).toBe("agent");
      if (result.kind !== "agent") throw new Error(result.reason);
      expect(await provision(value.db, value.input)).toEqual(result);
      const [row] = await value.db.select().from(agents).where(eq(agents.id, result.agentId));
      expect(row).toMatchObject({
        wireName: "coordinator",
        runtimeId: null,
        state: "unknown",
        pid: null,
        promptSnapshot: "test-initial-prompt",
        executionGeneration: 0,
      });
      expect(row?.executionRepo?.projectId).toBe(value.s.projectId);
      expect(
        (
          await value.db
            .select({ runtimeId: tasks.runtimeId })
            .from(tasks)
            .where(eq(tasks.id, value.s.taskId))
        )[0]?.runtimeId,
      ).toBe(runtimeId);
      expect(row?.lastLifecycleEventId).not.toBeNull();
      const baseline = await value.db
        .select()
        .from(events)
        .where(eq(events.agentId, result.agentId));
      expect(baseline.map((event) => event.eventType)).toEqual(["AgentLifecycleCreated"]);
      const effects = await value.db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.taskId, value.s.taskId));
      expect(effects.filter((effect) => effect.effectKind === "agent_spawn_request")).toHaveLength(
        1,
      );
      expect(effects.some((effect) => effect.effectKind === "runtime_spawn")).toBe(false);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("retries unavailable runtime then atomically binds a recipient and arms notice materialization", async () => {
    const value = await fixture();
    vi.mocked(armMemoryConflictMaterialize).mockClear();
    try {
      const row = await arm(value);
      const first = await claim(value, row.id);
      expect(await handleRepairCoordinatorObligation(value.db, first)).toEqual({
        outcome: "retry_scheduled",
      });
      const [retry] = await value.db.select().from(taskEffects).where(eq(taskEffects.id, row.id));
      expect(retry).toMatchObject({ state: "pending", retryAttempts: 1 });
      expect(retry?.availableAt.getTime()).toBeGreaterThan(Date.now() + 5_000);
      expect(await value.db.select().from(pendingAgentInputs)).toHaveLength(0);
      await runtime(value);
      const realMaterializer = await vi.importActual<
        typeof import("@/server/engine/memory/conflict-materialization")
      >("@/server/engine/memory/conflict-materialization");
      vi.mocked(armMemoryConflictMaterialize).mockImplementationOnce(
        realMaterializer.armMemoryConflictMaterialize,
      );
      const second = await claim(value, row.id);
      expect(await handleRepairCoordinatorObligation(value.db, second)).toEqual({
        outcome: "settled",
      });
      const [notice] = await value.db.select().from(pendingAgentInputs);
      const [coordinator] = await value.db
        .select()
        .from(agents)
        .where(eq(agents.taskId, value.s.taskId));
      expect(notice?.targetAgentId).toBe(coordinator?.id);
      expect(notice?.payload).toContain("memory://1");
      expect(notice?.materialization).toMatchObject({
        status: "materializing",
        heads: value.input.notice.heads,
      });
      expect(
        (
          await value.db
            .select()
            .from(taskEffects)
            .where(eq(taskEffects.effectKind, "memory_conflict_materialize"))
        )[0]?.target,
      ).toBe(String(coordinator?.id));
      expect(vi.mocked(armMemoryConflictMaterialize)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(armMemoryConflictMaterialize).mock.calls[0]?.[1]).toEqual({
        taskId: value.s.taskId,
        pendingInputId: notice?.id,
        recipientAgentId: coordinator?.id,
        heads: value.input.notice.heads,
      });
      expect(
        (await value.db.select().from(taskEffects).where(eq(taskEffects.id, row.id)))[0]?.state,
      ).toBe("succeeded");
      expect(await handleRepairCoordinatorObligation(value.db, second)).toEqual({
        outcome: "lost_lease",
      });
      expect(await value.db.select().from(pendingAgentInputs)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("retries persistent workflow failures durably without a recipientless notice", async () => {
    const value = await fixture();
    try {
      await value.db.update(tasks).set({ workflowId: null }).where(eq(tasks.id, value.s.taskId));
      const row = await arm(value);
      for (let attempt = 1; attempt <= 9; attempt++) {
        const effect = await claim(value, row.id);
        expect(await handleRepairCoordinatorObligation(value.db, effect)).toEqual({
          outcome: "retry_scheduled",
        });
        const [stored] = await value.db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, row.id));
        expect(stored?.retryAttempts).toBe(attempt);
        expect(stored?.state).toBe("pending");
      }
      const [dead] = await value.db.select().from(taskEffects).where(eq(taskEffects.id, row.id));
      expect(dead?.lastError).toBe("Task has no workflow");
      expect((dead?.availableAt.getTime() ?? 0) - Date.now()).toBeLessThanOrEqual(600_000);
      expect((await value.db.select().from(memoryStages))[0]?.status).toBe("conflict");
      expect(await value.db.select().from(pendingAgentInputs)).toHaveLength(0);
      expect(
        await value.db.select().from(agents).where(eq(agents.taskId, value.s.taskId)),
      ).toHaveLength(0);
      await value.db
        .update(taskEffects)
        .set({ retryFirstFailedAt: new Date(Date.now() - 48 * 60 * 60 * 1000) })
        .where(eq(taskEffects.id, row.id));
      await value.db
        .update(tasks)
        .set({ workflowId: value.s.workflowId })
        .where(eq(tasks.id, value.s.taskId));
      await runtime(value);
      expect(await handleRepairCoordinatorObligation(value.db, await claim(value, row.id))).toEqual(
        { outcome: "settled" },
      );
      expect(await value.db.select().from(pendingAgentInputs)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it.each([false, true])(
    "resumes an exact manager-resolved Result head without materializing it (leased=%s)",
    async (leased) => {
      const value = await fixture();
      try {
        await runtime(value);
        const row = await arm(value);
        const staleLease = leased ? await claim(value, row.id) : null;
        await value.db.transaction(async (tx) => {
          await tx.select().from(tasks).where(eq(tasks.id, value.s.taskId)).for(TASK_ROW_LOCK);
          await tx
            .update(memoryStages)
            .set({ status: "pending", revision: 3, visibility: 4 })
            .where(eq(memoryStages.id, value.stageId));
          await rearmResultMemoryRepairAfterManagerResolution(tx, {
            taskId: value.s.taskId,
            stageId: value.stageId,
            priorRevision: 2,
            revision: 3,
          });
        });
        if (staleLease)
          expect(await handleRepairCoordinatorObligation(value.db, staleLease)).toEqual({
            outcome: "lost_lease",
          });
        expect(
          await handleRepairCoordinatorObligation(value.db, await claim(value, row.id)),
        ).toEqual({ outcome: "settled" });
        const owners = await value.db
          .select()
          .from(agents)
          .where(eq(agents.taskId, value.s.taskId));
        expect(owners).toHaveLength(1);
        const notices = await value.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, value.s.taskId));
        expect(notices).toHaveLength(1);
        expect(notices[0]?.targetAgentId).toBe(owners[0]?.id);
        expect(notices[0]?.payload).toContain("resubmit its Result");
        expect(notices[0]?.payload).not.toContain("memory://1");
        expect(notices[0]?.materialization).toBeNull();
        expect(
          await value.db
            .select()
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, value.s.taskId),
                eq(taskEffects.effectKind, "memory_conflict_materialize"),
              ),
            ),
        ).toHaveLength(0);
        expect(
          await value.db
            .select()
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, value.s.taskId),
                eq(taskEffects.effectKind, "agent_spawn_request"),
              ),
            ),
        ).toHaveLength(1);
      } finally {
        await destroyTestDatabase(value.pglite);
      }
    },
  );

  it.each(["head", "cycle", "attempt", "archived"] as const)(
    "retires a manager continuation after its %s authority changes",
    async (changed) => {
      const value = await fixture();
      try {
        const row = await arm(value);
        await value.db.transaction(async (tx) => {
          await tx.select().from(tasks).where(eq(tasks.id, value.s.taskId)).for(TASK_ROW_LOCK);
          await tx
            .update(memoryStages)
            .set({ status: "pending", revision: 3, visibility: 4 })
            .where(eq(memoryStages.id, value.stageId));
          await rearmResultMemoryRepairAfterManagerResolution(tx, {
            taskId: value.s.taskId,
            stageId: value.stageId,
            priorRevision: 2,
            revision: 3,
          });
        });
        if (changed === "head")
          await value.db
            .update(memoryStages)
            .set({ revision: 4 })
            .where(eq(memoryStages.id, value.stageId));
        if (changed === "cycle")
          await value.db
            .update(taskStates)
            .set({ cycle: 2 })
            .where(eq(taskStates.taskId, value.s.taskId));
        if (changed === "attempt")
          await value.db
            .update(taskResults)
            .set({ currentAttemptId: null })
            .where(eq(taskResults.taskId, value.s.taskId));
        if (changed === "archived")
          await value.db
            .update(tasks)
            .set({ errorArchivedAt: new Date() })
            .where(eq(tasks.id, value.s.taskId));
        expect(
          await handleRepairCoordinatorObligation(value.db, await claim(value, row.id)),
        ).toEqual({ outcome: "settled" });
        expect(await value.db.select().from(pendingAgentInputs)).toHaveLength(0);
        expect(
          await value.db.select().from(agents).where(eq(agents.taskId, value.s.taskId)),
        ).toHaveLength(0);
      } finally {
        await destroyTestDatabase(value.pglite);
      }
    },
  );

  it.each(["pending", "applied"] as const)(
    "retires an untracked %s head without provisioning or delivering a notice",
    async (status) => {
      const value = await fixture();
      try {
        const row = await arm(value);
        await value.db
          .update(memoryStages)
          .set({ status, revision: 3 })
          .where(eq(memoryStages.id, value.stageId));
        const effect = await claim(value, row.id);
        expect(await handleRepairCoordinatorObligation(value.db, effect)).toEqual({
          outcome: "settled",
        });
        expect(await value.db.select().from(pendingAgentInputs)).toHaveLength(0);
        expect(
          await value.db.select().from(agents).where(eq(agents.taskId, value.s.taskId)),
        ).toHaveLength(0);
      } finally {
        await destroyTestDatabase(value.pglite);
      }
    },
  );

  it("rolls back coordinator creation and its spawn owner if the obligation lease expires", async () => {
    const value = await fixture();
    try {
      await runtime(value);
      const row = await arm(value);
      const effect = await claim(value, row.id);
      await value.db
        .update(taskEffects)
        .set({ leaseExpiresAt: new Date(0) })
        .where(eq(taskEffects.id, effect.id));
      expect(await handleRepairCoordinatorObligation(value.db, effect)).toEqual({
        outcome: "lost_lease",
      });
      expect(
        await value.db.select().from(agents).where(eq(agents.taskId, value.s.taskId)),
      ).toHaveLength(0);
      expect(
        (await value.db.select().from(taskEffects)).filter(
          (row) => row.effectKind === "agent_spawn_request",
        ),
      ).toHaveLength(0);
      expect(await value.db.select().from(pendingAgentInputs)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });
});

describe("withReviewExitPrelockRetry", () => {
  it("restarts a stale review-exit witness until the shared deadline, then rethrows it", async () => {
    const { db, pglite } = await createTestDatabase();
    const clock = useFakeContentionClock();
    try {
      const stale = new ValidationCancellationConflictError("validation witness moved");
      const run = vi.fn(() => Promise.reject(stale));
      await expect(withReviewExitPrelockRetry(db, run)).rejects.toBe(stale);
      expect(run).toHaveBeenCalledTimes(SHARED_POLICY_ATTEMPTS);
      expect(clock.elapsed()).toBe(2_000);
    } finally {
      clock.restore();
      await destroyTestDatabase(pglite);
    }
  });

  it("propagates a non-contention failure at once and never restarts inside a transaction", async () => {
    const { db, pglite } = await createTestDatabase();
    const clock = useFakeContentionClock();
    try {
      const failure = new Error("not contention");
      const run = vi.fn(() => Promise.reject(failure));
      await expect(withReviewExitPrelockRetry(db, run)).rejects.toBe(failure);
      expect(run).toHaveBeenCalledTimes(1);
      const stale = new ValidationCancellationConflictError("validation witness moved");
      const nested = vi.fn(() => Promise.reject(stale));
      await expect(db.transaction((tx) => withReviewExitPrelockRetry(tx, nested))).rejects.toBe(
        stale,
      );
      expect(nested).toHaveBeenCalledTimes(1);
      expect(clock.elapsed()).toBe(0);
    } finally {
      clock.restore();
      await destroyTestDatabase(pglite);
    }
  });
});
