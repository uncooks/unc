import { tryAutoRespawn } from "@/server/engine/lifecycle";
import { retireAgent } from "@/server/engine/agent-retire";
import {
  armAgentSpawnRepairInTransaction,
  dispatchAgentSpawnRepair,
} from "@/server/engine/spawn-repair";
import { flushBackgroundWork } from "@/server/engine/background";
import { connectTestRuntime, setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { sessionAuthority } from "@/server/runtime/session-authority";
import {
  authorityForRuntime,
  isRuntimeConnected,
  runtimeHasCapability,
} from "@/server/runtime/connection";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import {
  identifiedRuntimeSignal,
  testSignalContext,
  TEST_STREAM_EPOCH,
} from "../helpers/runtime-signal";
import { RUNTIME_PROTOCOL_VERSION, type RuntimeSignal } from "@/server/runtime/protocol";
import { runSendBoundary } from "../helpers/runtime-command-mocks";
import { updateTaskPolicy } from "../helpers/fixtures";
/**
 * A new todo on a stopped worker: the rules in `engine/todo-target-revival.ts`.
 *
 * A coordinator retires a worker, then assigns it new work. The
 * todo was created, the input was dropped, and `assign` answered as if it had
 * been delivered. These specs pin the revival (markers cleared, input reserved
 * and spawn armed in the todo's own transaction) and every refusal.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
// First, so the delivery mock below is in place when todo-create binds to it.
import { mcpAskAgent, mcpAssign } from "@/server/engine/todo-create";
import { and, eq, inArray } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  events,
  roles,
  pendingAgentInputs,
  resultAttempts,
  runtimes,
  taskEffects,
  taskAgentResumeOwners,
  taskStates,
  tasks,
  todos,
} from "@/server/db/schema";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import { grantDocumentAttachmentAsHuman } from "@/server/engine/document-attachments";
import { createDocumentAsHuman } from "@/server/engine/documents";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { seedSubmittedResult } from "../helpers/result-fixtures";
import { buildMcpSession, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";

vi.mock("@/server/runtime/connection", { spy: true });

vi.mock("@/server/runtime/commands", async () => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand) };
});

const actualDeliver = vi.hoisted(() =>
  vi.fn<typeof import("@/server/engine/delivery").deliverOrQueueToAgent>(),
);

vi.mock("@/server/engine/delivery", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/delivery")>();
  actualDeliver.mockImplementation(actual.deliverOrQueueToAgent);
  return { ...actual, deliverOrQueueToAgent: vi.spyOn(actual, "deliverOrQueueToAgent") };
});

import { sendRuntimeCommand } from "@/server/runtime/commands";
import { deliverOrQueueToAgent } from "@/server/engine/delivery";
import { assignFromUser } from "@/server/engine/task-colleagues";
import { releaseTodosForRetiredAgent } from "@/server/engine/agent-retire";
import { RETIRED_STOP_REASON } from "@/server/db/lifecycle";

beforeEach(() => {
  process.env.VITEST = "true";
  process.env.MCP_SESSION_JWT_SECRET = "test-mcp-jwt-secret-min-16-chars!!";
  process.env.UNC_PUBLIC_URL = "http://127.0.0.1:3000";
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
  vi.mocked(authorityForRuntime).mockReturnValue(null);
  vi.mocked(runtimeHasCapability).mockReturnValue(true);
  vi.mocked(sendRuntimeCommand).mockReset();
  vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
  vi.mocked(deliverOrQueueToAgent).mockReset();
  vi.mocked(deliverOrQueueToAgent).mockImplementation(actualDeliver);
});

type WorkerStop = Partial<typeof agents.$inferInsert>;

const RETIRED: WorkerStop = {
  state: "unknown",
  pid: null,
  intentionalStopAt: new Date(),
  stopReason: RETIRED_STOP_REASON,
};

/** A worker with its own connected runtime, then stopped as `stop` says. */
async function scaffoldStoppedWorker(
  db: AppDb,
  stop: WorkerStop,
  opts: { taskStatus?: "running" | "review" } = {},
): Promise<ScaffoldResult & { workerId: number }> {
  const { runtimeId } = await createTestRuntime(db, { accountId: "acct" });
  await db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: "revival-connection",
      activeConnectionSeq: 1,
      availableAdapters: [
        {
          id: "claude",
          name: "Claude",
          models: [
            { efforts: [], id: "sonnet" },
            { efforts: [], id: "opus" },
          ],
        },
      ],
    })
    .where(eq(runtimes.id, runtimeId));
  const s = await scaffoldTask(db, {
    freezeGitExecution: true,
    withWorker: true,
    taskStatus: opts.taskStatus ?? "running",
    withRuntime: { coordinatorRuntimeId: runtimeId, workerRuntimeId: runtimeId },
  });
  await db.update(runtimes).set({ accountId: s.accountId }).where(eq(runtimes.id, runtimeId));
  await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
  if (!s.worker) throw new Error("need a worker");
  await db.update(agents).set(stop).where(eq(agents.id, s.worker.id));
  return { ...s, workerId: s.worker.id };
}

async function workerRow(db: AppDb, id: number) {
  const [row] = await db.select().from(agents).where(eq(agents.id, id));
  if (!row) throw new Error("worker missing");
  return row;
}

async function spawnRequests(db: AppDb, taskId: string) {
  return db
    .select()
    .from(taskEffects)
    .where(and(eq(taskEffects.taskId, taskId), eq(taskEffects.effectKind, "agent_spawn_request")));
}

async function pendingFor(db: AppDb, agentId: number) {
  return db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.targetAgentId, agentId));
}

async function openTodos(db: AppDb, taskId: string) {
  return db
    .select()
    .from(todos)
    .where(and(eq(todos.taskId, taskId), eq(todos.completed, false)));
}

/** The post-commit delivery does nothing: only what the todo transaction wrote stays. */
function skipPostCommitDelivery(): void {
  vi.mocked(deliverOrQueueToAgent).mockImplementation(() => Promise.resolve({ outcome: "queued" }));
}

async function withDb(fn: (db: AppDb) => Promise<void>): Promise<void> {
  const { db, pglite } = await createTestDatabase();
  try {
    await fn(db);
  } finally {
    await destroyTestDatabase(pglite);
  }
}

function expectRevivedInTodoTransaction(
  worker: typeof agents.$inferSelect,
  pending: (typeof pendingAgentInputs.$inferSelect)[],
  notificationId: string,
  text: string,
): void {
  expect(worker).toMatchObject({
    intentionalStopAt: null,
    stopReason: null,
    shutdownRequestedAt: null,
    dreamingQueuedAt: null,
  });
  expect(pending).toHaveLength(1);
  expect(pending[0]?.notificationId).toBe(notificationId);
  expect(pending[0]?.payload).toContain(text);
}

describe("assign to a stopped worker", () => {
  it("starts a fresh revival only after the accepted recovery incarnation is proven terminal", () =>
    withDb(async (db) => {
      const s = await scaffoldStoppedWorker(db, {
        state: "errored",
        pid: null,
        intentionalStopAt: null,
        stopReason: null,
      });
      const original = await workerRow(db, s.workerId);
      if (!original.runtimeId) throw new Error("recovery runtime missing");
      const authority = sessionAuthority(original.runtimeId, "revival-connection", 1);
      await connectTestRuntime(db, original.runtimeId, { session: authority });
      await setRuntimeStateStream(db, original.runtimeId, {
        epoch: TEST_STREAM_EPOCH,
        sequence: 0,
      });
      vi.mocked(authorityForRuntime).mockReturnValue(authority);
      const wires: Parameters<typeof sendRuntimeCommand>[1][] = [];
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await runSendBoundary(args, () => {
          wires.push(args[1]);
        });
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: args[4] ?? crypto.randomUUID(),
          accepted: true,
        };
      });
      const starts = () =>
        wires.filter(
          (command) => command.type === "SpawnAgent" && command.agentId === String(s.workerId),
        );
      try {
        expect(await tryAutoRespawn(db, s.workerId)).toEqual({ ok: true });
        await flushBackgroundWork();
        expect(starts()).toHaveLength(1);
        const accepted = await workerRow(db, s.workerId);
        if (!accepted.turnIncarnationId) throw new Error("accepted recovery incarnation missing");
        const [oldChild] = await db
          .select()
          .from(taskEffects)
          .where(
            and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_spawn")),
          );
        expect(oldChild).toMatchObject({
          state: "ambiguous",
          attemptState: "dispatched",
          spawnIncarnationId: accepted.turnIncarnationId,
        });
        if (!oldChild) throw new Error("accepted recovery child missing");
        await retireAgent(db, accepted, {
          reason: "retired during recovery preparation",
          source: "agent",
        });
        expect(await tryAutoRespawn(db, s.workerId)).toEqual({ ok: false, refused: "retired" });
        const retained = await armAgentSpawnRepairInTransaction(db, {
          taskId: s.taskId,
          agentId: s.workerId,
          executionGeneration: accepted.executionGeneration,
        });
        expect(retained?.effectId).toBe(oldChild.id);
        await dispatchAgentSpawnRepair(db, oldChild.id);
        expect(starts()).toHaveLength(1);
        const terminal = {
          type: "AgentExited",
          agentId: String(s.workerId),
          executionGeneration: accepted.executionGeneration,
          spawnIncarnationId: accepted.turnIncarnationId,
          exitCode: 0,
          signal: null,
          exitReason: "stopped",
          streamEpoch: TEST_STREAM_EPOCH,
          stateSequence: 19,
        } as const;
        await handleRuntimeSignal(
          terminal,
          testSignalContext({
            runtimeId: authority.runtimeId,
            connectionId: authority.connectionId,
            sessionAuthority: authority,
            signalId: crypto.randomUUID(),
          }),
        );
        await flushBackgroundWork();
        const stopped = await workerRow(db, s.workerId);
        const exited = await db
          .select()
          .from(events)
          .where(and(eq(events.agentId, s.workerId), eq(events.eventType, "AgentLifecycleExited")));

        expect(stopped.runtimeSpawnTerminalIncarnationId).toBe(accepted.turnIncarnationId);
        expect(exited).toHaveLength(1);
        expect(exited[0]?.payload).not.toHaveProperty("streamObsoleteReason");
        expect(starts()).toHaveLength(1);
        expect(stopped).toMatchObject({
          state: "unknown",
          stopReason: RETIRED_STOP_REASON,
          restartAttempts: accepted.restartAttempts,
          autoStartCount: accepted.autoStartCount,
          errorType: null,
        });
        expect(await tryAutoRespawn(db, s.workerId)).toEqual({ ok: false, refused: "retired" });
        expect(await pendingFor(db, s.workerId)).toHaveLength(0);
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, oldChild.id)))[0],
        ).toMatchObject({ state: "dead", leaseToken: null, leaseExpiresAt: null });
        const assigned = await mcpAssign(db, buildMcpSession(s, "coordinator"), {
          agent_id: "worker",
          content: "REVIVED after exact stop proof",
        });
        await flushBackgroundWork();
        const revived = await workerRow(db, s.workerId);

        expect(assigned.queued).toBe(true);
        expect(starts()).toHaveLength(2);
        expect(revived.turnIncarnationId).not.toBe(accepted.turnIncarnationId);
        expect(revived.restartAttempts).toBe(accepted.restartAttempts);
        expect(revived.errorType).toBeNull();
        const liveStarts = await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, s.taskId),
              inArray(taskEffects.effectKind, ["runtime_spawn", "runtime_wake"]),
              inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
            ),
          );
        expect(liveStarts).toHaveLength(1);
        expect(liveStarts[0]).toMatchObject({
          executionGeneration: accepted.executionGeneration,
          spawnIncarnationId: revived.turnIncarnationId,
        });
        // The assignment waits for the revived incarnation's committed AgentSpawned.
        expect(await pendingFor(db, s.workerId)).toMatchObject([
          { notificationId: `assignment:${assigned.todoId}`, sentSpawnIncarnationId: null },
        ]);
        const successorBeforeLateExit = await workerRow(db, s.workerId);
        await handleRuntimeSignal(
          { ...terminal, stateSequence: 20 },
          testSignalContext({
            runtimeId: authority.runtimeId,
            connectionId: authority.connectionId,
            sessionAuthority: authority,
            signalId: crypto.randomUUID(),
          }),
        );
        const {
          lastLifecycleEventId: lateHead,
          projectionUpdatedAt: lateAt,
          ...afterLateExit
        } = await workerRow(db, s.workerId);
        const {
          lastLifecycleEventId: priorHead,
          projectionUpdatedAt: priorAt,
          ...beforeLateExit
        } = successorBeforeLateExit;
        expect(afterLateExit).toEqual(beforeLateExit);
        expect(lateHead).not.toBe(priorHead);
        expect(lateAt?.getTime()).toBeGreaterThanOrEqual(priorAt?.getTime() ?? 0);
        const [lateEvent] = await db
          .select()
          .from(events)
          .where(eq(events.id, lateHead ?? ""));
        expect(lateEvent?.payload).toMatchObject({
          spawnIncarnationId: accepted.turnIncarnationId,
        });
        expect(lateEvent?.payload).toHaveProperty("streamObsoleteReason");
        expect(starts()).toHaveLength(2);
      } finally {
        await flushBackgroundWork();
        vi.mocked(authorityForRuntime).mockReturnValue(null);
      }
    }));

  it.each(
    (["pending", "leased", "ambiguous"] as const).flatMap((state) =>
      (["matching", "different-successor"] as const).map((resume) => ({ state, resume })),
    ),
  )(
    "retains an unproven $state start across invalid exit evidence ($resume resume owner)",
    ({ state, resume: resumeKind }) =>
      withDb(async (db) => {
        const s = await scaffoldStoppedWorker(db, RETIRED);
        const original = await workerRow(db, s.workerId);
        if (!original.runtimeId) throw new Error("runtime missing");
        const authority = sessionAuthority(original.runtimeId, "revival-connection", 1);
        await connectTestRuntime(db, original.runtimeId, { session: authority });
        await setRuntimeStateStream(db, original.runtimeId, {
          epoch: TEST_STREAM_EPOCH,
          sequence: 100,
        });
        const other = await createTestRuntime(db, { accountId: s.accountId });
        const wrongAuthority = sessionAuthority(other.runtimeId, "wrong-runtime", 1);
        await connectTestRuntime(db, other.runtimeId, { session: wrongAuthority });
        await setRuntimeStateStream(db, other.runtimeId, {
          epoch: TEST_STREAM_EPOCH,
          sequence: 100,
        });
        const incarnation = crypto.randomUUID();
        await db
          .update(agents)
          .set({ turnIncarnationId: incarnation, runtimeSpawnTerminalIncarnationId: null })
          .where(eq(agents.id, s.workerId));
        const [taskState] = await db
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, s.taskId));
        if (!taskState) throw new Error("task state missing");
        const effectId = ulid();
        const [effect] = await db
          .insert(taskEffects)
          .values({
            id: effectId,
            taskId: s.taskId,
            originKey: `test:${effectId}`,
            originCycle: taskState.cycle,
            effectKind: "runtime_spawn",
            target: String(s.workerId),
            state,
            runtimeId: original.runtimeId,
            agentId: String(s.workerId),
            executionGeneration: original.executionGeneration,
            spawnIncarnationId: incarnation,
            payload: {},
            ...(state === "leased"
              ? { leaseToken: "start-lease", leaseExpiresAt: new Date(Date.now() + 60_000) }
              : {}),
            ...(state !== "pending" ? { attemptState: "dispatched" } : {}),
          })
          .returning();
        if (!effect) throw new Error("start owner missing");
        const resumeId = ulid();
        await db.insert(taskAgentResumeOwners).values({
          id: resumeId,
          agentId: s.workerId,
          taskId: s.taskId,
          runtimeId: original.runtimeId,
          mode: "continue",
          state: "launching",
          predecessorExecutionGeneration: 0,
          demandOrderId: resumeId,
          continueNotificationId: resumeId,
          admittedAt: new Date(),
          admittedCommandId: resumeId,
          successorExecutionGeneration: original.executionGeneration,
          successorSpawnIncarnationId:
            resumeKind === "matching" ? incarnation : crypto.randomUUID(),
          launchEffectId: effectId,
        });
        const exit = {
          type: "AgentExited",
          agentId: String(s.workerId),
          executionGeneration: original.executionGeneration,
          spawnIncarnationId: incarnation,
          exitCode: 0,
          signal: null,
          exitReason: "stopped",
          streamEpoch: TEST_STREAM_EPOCH,
          stateSequence: 200,
        } as const;
        const apply = (
          signal: Extract<RuntimeSignal, { type: "AgentExited" }>,
          session = authority,
        ) =>
          handleRuntimeSignal(
            signal,
            testSignalContext({
              runtimeId: session.runtimeId,
              connectionId: session.connectionId,
              sessionAuthority: session,
              signalId: crypto.randomUUID(),
            }),
          );
        try {
          const [resume] = await db
            .select()
            .from(taskAgentResumeOwners)
            .where(eq(taskAgentResumeOwners.id, resumeId));
          for (const [signal, session] of [
            [exit, wrongAuthority],
            [{ ...exit, executionGeneration: original.executionGeneration + 1 }, authority],
            [{ ...exit, spawnIncarnationId: crypto.randomUUID() }, authority],
            [{ ...exit, streamEpoch: crypto.randomUUID() }, authority],
            [{ ...exit, stateSequence: 99 }, authority],
          ] as const) {
            await apply(signal, session);
            await flushBackgroundWork();
            expect(
              (await db.select().from(taskEffects).where(eq(taskEffects.id, effectId)))[0],
            ).toEqual(effect);
            expect(
              await db
                .select()
                .from(taskAgentResumeOwners)
                .where(eq(taskAgentResumeOwners.id, resumeId)),
            ).toEqual([resume]);
            expect((await workerRow(db, s.workerId)).runtimeSpawnTerminalIncarnationId).toBeNull();
          }
          expect(
            (
              await armAgentSpawnRepairInTransaction(db, {
                taskId: s.taskId,
                agentId: s.workerId,
                executionGeneration: original.executionGeneration,
              })
            )?.effectId,
          ).toBe(effectId);
          expect(sendRuntimeCommand).not.toHaveBeenCalled();
          await apply(exit);
          await flushBackgroundWork();
          expect(
            (await db.select().from(taskEffects).where(eq(taskEffects.id, effectId)))[0],
          ).toMatchObject({
            state: "dead",
            leaseToken: null,
            leaseExpiresAt: null,
          });
          expect(
            await db
              .select()
              .from(taskAgentResumeOwners)
              .where(eq(taskAgentResumeOwners.id, resumeId)),
          ).toEqual(resumeKind === "matching" ? [] : [resume]);
          expect(await workerRow(db, s.workerId)).toMatchObject({
            pid: null,
            state: "unknown",
            stopReason: RETIRED_STOP_REASON,
            runtimeSpawnTerminalIncarnationId: incarnation,
            restartAttempts: original.restartAttempts,
            errorType: original.errorType,
          });
          expect(sendRuntimeCommand).not.toHaveBeenCalled();
          expect(await pendingFor(db, s.workerId)).toHaveLength(0);
        } finally {
          await flushBackgroundWork();
        }
      }),
  );

  it("keeps a generation-zero unknown start without a non-null terminal identity", () =>
    withDb(async (db) => {
      const s = await scaffoldStoppedWorker(db, { ...RETIRED, turnIncarnationId: null });
      const original = await workerRow(db, s.workerId);
      if (!original.runtimeId) throw new Error("runtime missing");
      const authority = sessionAuthority(original.runtimeId, "revival-connection", 1);
      await connectTestRuntime(db, original.runtimeId, { session: authority });
      await setRuntimeStateStream(db, original.runtimeId, {
        epoch: TEST_STREAM_EPOCH,
        sequence: 0,
      });
      const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
      if (!state) throw new Error("task state missing");
      const id = ulid();
      const [effect] = await db
        .insert(taskEffects)
        .values({
          id,
          taskId: s.taskId,
          originKey: `test:${id}`,
          originCycle: state.cycle,
          effectKind: "runtime_spawn",
          target: String(s.workerId),
          state: "ambiguous",
          runtimeId: original.runtimeId,
          agentId: String(s.workerId),
          executionGeneration: 0,
          spawnIncarnationId: null,
          attemptState: "dispatched",
          payload: {},
        })
        .returning();
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "AgentExited",
          agentId: String(s.workerId),
          executionGeneration: 0,
          spawnIncarnationId: undefined,
          exitCode: 0,
          signal: null,
          exitReason: "stopped",
          streamEpoch: TEST_STREAM_EPOCH,
          stateSequence: 1,
        }),
        testSignalContext({
          runtimeId: authority.runtimeId,
          connectionId: authority.connectionId,
          sessionAuthority: authority,
          signalId: crypto.randomUUID(),
        }),
      );
      await flushBackgroundWork();
      expect((await db.select().from(taskEffects).where(eq(taskEffects.id, id)))[0]).toEqual(
        effect,
      );
      expect(await workerRow(db, s.workerId)).toMatchObject({
        state: "unknown",
        pid: null,
        turnIncarnationId: null,
        runtimeSpawnTerminalIncarnationId: null,
        stopReason: RETIRED_STOP_REASON,
      });
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    }));

  it("revives a retired worker, reserving the input and arming the spawn with the todo", () =>
    withDb(async (db) => {
      const s = await scaffoldStoppedWorker(db, RETIRED);
      skipPostCommitDelivery();

      const result = await mcpAssign(db, buildMcpSession(s, "coordinator"), {
        agent_id: "worker",
        content: "fix finding 885/1",
      });

      expect(result.queued).toBe(true);
      expectRevivedInTodoTransaction(
        await workerRow(db, s.workerId),
        await pendingFor(db, s.workerId),
        `assignment:${result.todoId}`,
        "fix finding 885/1",
      );
      const armed = await spawnRequests(db, s.taskId);
      expect(armed).toHaveLength(1);
      expect(armed[0]?.state).toBe("pending");
    }));

  it("returns queued once the post-commit delivery adopts the armed spawn", () =>
    withDb(async (db) => {
      const s = await scaffoldStoppedWorker(db, RETIRED);

      const result = await mcpAssign(db, buildMcpSession(s, "coordinator"), {
        agent_id: "worker",
        content: "second pass",
      });

      expect(result.queued).toBe(true);
      expect(vi.mocked(deliverOrQueueToAgent).mock.calls.at(-1)?.[1]).toMatchObject({
        reservedNotificationId: `assignment:${result.todoId}`,
        assessmentOwnershipPrepared: true,
      });
      const [pending] = await pendingFor(db, s.workerId);
      expect(pending?.payload).toContain("second pass");
      expect(await spawnRequests(db, s.taskId)).toHaveLength(1);
    }));

  it.each([
    [
      "a user-stopped worker",
      { state: "unknown", pid: null, intentionalStopAt: new Date(), stopReason: "user_stop" },
    ],
    [
      "a worker whose shutdown completed",
      { state: "unknown", pid: null, shutdownRequestedAt: new Date() },
    ],
  ] as const)("revives %s", (_label, stop) =>
    withDb(async (db) => {
      const s = await scaffoldStoppedWorker(db, stop);
      skipPostCommitDelivery();

      const result = await mcpAssign(db, buildMcpSession(s, "coordinator"), {
        agent_id: "worker",
        content: "pick it back up",
      });

      expectRevivedInTodoTransaction(
        await workerRow(db, s.workerId),
        await pendingFor(db, s.workerId),
        `assignment:${result.todoId}`,
        "pick it back up",
      );
      expect(await spawnRequests(db, s.taskId)).toHaveLength(1);
    }),
  );

  // The reserved row's manifest is read back from jsonb, which reorders entry
  // keys. The post-commit delivery replays the in-memory manifest against it.
  it.each([
    ["an executing task", false],
    ["a task in Result review", true],
  ] as const)("revives the worker on %s with an attached document", (_label, inReview) =>
    withDb(async (db) => {
      const s = await scaffoldStoppedWorker(db, RETIRED);
      const document = await createDocumentAsHuman(
        db,
        { projectId: s.projectId, userId: s.userId },
        {
          placement: "library",
          title: "Revival contract",
          kind: GENERAL_DOCUMENT_KIND_NAME,
          body: "# Revision one",
          rationale: "Give the revived assignment a non-empty manifest.",
        },
      );
      await grantDocumentAttachmentAsHuman(
        db,
        { projectId: s.projectId, userId: s.userId },
        {
          documentId: document.id,
          taskId: s.taskId,
          revisionId: document.revision.id,
          role: "reference",
          agentAccess: "read",
        },
      );
      const submitted = inReview ? await seedSubmittedResult(db, s.taskId, "under review") : null;

      const result = await mcpAssign(db, buildMcpSession(s, "coordinator"), {
        agent_id: "worker",
        content: "address the review",
      });

      expect(result.queued).toBe(true);
      const pending = await pendingFor(db, s.workerId);
      expect(pending).toHaveLength(1);
      expect(pending[0]?.documentManifest).toEqual([
        expect.objectContaining({ documentId: document.id, revisionId: document.revision.id }),
      ]);
      expect(await spawnRequests(db, s.taskId)).toHaveLength(1);
      if (submitted) {
        const [attempt] = await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, submitted.attemptId));
        expect(attempt?.state).toBe("invalidated");
        const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
        expect(state?.phase).toBe("execute");
      }
    }),
  );

  it("cancels a queued dream-shutdown and sends the todo to the live worker", () =>
    withDb(async (db) => {
      const s = await scaffoldStoppedWorker(db, {
        state: "idle",
        pid: 4242,
        dreamingQueuedAt: new Date(),
      });

      await mcpAssign(db, buildMcpSession(s, "coordinator"), {
        agent_id: "worker",
        content: "one more thing",
      });

      const worker = await workerRow(db, s.workerId);
      expect(worker.dreamingQueuedAt).toBeNull();
      expect(await spawnRequests(db, s.taskId)).toHaveLength(0);
      expect(await openTodos(db, s.taskId)).toHaveLength(1);
    }));

  it.each([
    [
      "an invalidated execution repository",
      { ...RETIRED, errorType: "execution_repo_invalidated" },
      /execution repository was invalidated/,
    ],
    [
      "a loop-breaker stop",
      { state: "errored", pid: null, errorType: "nudge_loop" },
      /stopped by the loop breaker/,
    ],
    [
      "a shutdown still in progress",
      { state: "working", pid: 4242, shutdownRequestedAt: new Date() },
      /is shutting down, use workers assign again once it has stopped/,
    ],
  ] as const)("refuses %s without creating a todo", (_label, stop, message) =>
    withDb(async (db) => {
      const s = await scaffoldStoppedWorker(db, stop);
      const session = buildMcpSession(s, "coordinator");

      await expect(mcpAssign(db, session, { agent_id: "worker", content: "x" })).rejects.toThrow(
        message,
      );
      await expect(mcpAskAgent(db, session, { agent_id: "worker", content: "y?" })).rejects.toThrow(
        message,
      );

      expect(await openTodos(db, s.taskId)).toEqual([]);
      expect(await pendingFor(db, s.workerId)).toEqual([]);
    }),
  );

  it("refuses validator targets for both assigning tools", () =>
    withDb(async (db) => {
      const s = await scaffoldStoppedWorker(db, RETIRED);
      await db.update(roles).set({ isValidator: true }).where(eq(roles.id, s.workerRoleId));
      const session = buildMcpSession(s, "coordinator");
      const refusal = "worker is a validator and acts only on validation passes";
      await expect(mcpAssign(db, session, { agent_id: "worker", content: "work" })).rejects.toThrow(
        new RegExp(`^${refusal}$`),
      );
      await expect(
        mcpAskAgent(db, session, { agent_id: "worker", content: "question" }),
      ).rejects.toThrow(new RegExp(`^${refusal}$`));
      const goalie = buildMcpSession(s, "coordinator", { isGoalie: true });
      await expect(mcpAssign(db, goalie, { agent_id: "worker", content: "work" })).rejects.toThrow(
        `${refusal} — use request_validation instead`,
      );
      expect(await openTodos(db, s.taskId)).toEqual([]);
    }));

  it.each(["assign", "ask_agent"] as const)(
    "%s queues a spawn-fenced worker without reviving it",
    (tool) =>
      withDb(async (db) => {
        const s = await scaffoldStoppedWorker(db, { ...RETIRED, errorType: "spawn_failed" });
        const session = buildMcpSession(s, "coordinator");
        const invoke = tool === "assign" ? mcpAssign : mcpAskAgent;
        await invoke(db, session, { agent_id: "worker", content: "work" });
        expect(await workerRow(db, s.workerId)).toMatchObject({
          stopReason: RETIRED_STOP_REASON,
          errorType: "spawn_failed",
        });
        expect(await spawnRequests(db, s.taskId)).toEqual([]);
        expect(await openTodos(db, s.taskId)).toHaveLength(1);
      }),
  );

  it("names the todo when a stop races it past the target check", () =>
    withDb(async (db) => {
      const s = await scaffoldStoppedWorker(db, { state: "idle", pid: 4242 });
      vi.mocked(deliverOrQueueToAgent).mockImplementation(() =>
        Promise.resolve({ outcome: "dropped", cause: "retired" }),
      );

      await expect(
        mcpAssign(db, buildMcpSession(s, "coordinator"), { agent_id: "worker", content: "x" }),
      ).rejects.toThrow(/todo #1 was created, but worker did not receive it: it is retired/);
    }));
});

describe("ask_agent to a stopped worker", () => {
  it("revives a retired worker with the question reserved in the todo transaction", () =>
    withDb(async (db) => {
      const s = await scaffoldStoppedWorker(db, RETIRED);
      skipPostCommitDelivery();

      const result = await mcpAskAgent(db, buildMcpSession(s, "coordinator"), {
        agent_id: "worker",
        content: "which file did you change?",
      });

      expectRevivedInTodoTransaction(
        await workerRow(db, s.workerId),
        await pendingFor(db, s.workerId),
        `question:${result.todoId}`,
        "which file did you change?",
      );
      expect(await spawnRequests(db, s.taskId)).toHaveLength(1);
    }));
});

describe("chat assignment to a stopped worker", () => {
  async function assignAsUser(db: AppDb, s: ScaffoldResult & { workerId: number }) {
    const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
    const coordinator = await workerRow(db, s.coordinator.id);
    const agent = await workerRow(db, s.workerId);
    if (!task) throw new Error("task missing");
    return assignFromUser(db, {
      task,
      coordinator,
      agent,
      content: "@worker redo the migration",
      commandId: "cmd-revive",
      userId: s.userId,
    });
  }

  it("revives a retired worker", () =>
    withDb(async (db) => {
      const s = await scaffoldStoppedWorker(db, RETIRED);
      skipPostCommitDelivery();

      const { seq, dropped } = await assignAsUser(db, s);

      expect(dropped).toBeUndefined();
      const [todo] = await openTodos(db, s.taskId);
      expect(todo?.seq).toBe(seq);
      expectRevivedInTodoTransaction(
        await workerRow(db, s.workerId),
        await pendingFor(db, s.workerId),
        `assignment:${todo?.id ?? ""}`,
        "redo the migration",
      );
      expect(await spawnRequests(db, s.taskId)).toHaveLength(1);
    }));

  it("resets a loop-breaker stop and revives the worker", () =>
    withDb(async (db) => {
      const s = await scaffoldStoppedWorker(db, {
        state: "errored",
        pid: null,
        errorType: "nudge_loop",
        systemInputCount: 40,
      });
      skipPostCommitDelivery();

      await assignAsUser(db, s);

      const worker = await workerRow(db, s.workerId);
      expect(worker.errorType).toBeNull();
      expect(worker.systemInputCount).toBe(0);
      expect(await pendingFor(db, s.workerId)).toHaveLength(1);
      expect(await spawnRequests(db, s.taskId)).toHaveLength(1);
    }));

  it("moves a task in review back to execute in the todo transaction", () =>
    withDb(async (db) => {
      const s = await scaffoldStoppedWorker(db, RETIRED, { taskStatus: "review" });
      skipPostCommitDelivery();

      await assignAsUser(db, s);

      const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
      expect(state?.phase).toBe("execute");
      expect(await spawnRequests(db, s.taskId)).toHaveLength(1);
    }));

  it("arms the conversation revive repair on a retained conversation", () =>
    withDb(async (db) => {
      const s = await scaffoldStoppedWorker(db, RETIRED);
      await updateTaskPolicy(db, s.taskId, { kind: "collab" });
      skipPostCommitDelivery();

      await assignAsUser(db, s);

      const repairs = await db
        .select()
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "db_repair")));
      expect(repairs.map((row) => row.payload)).toContainEqual(
        expect.objectContaining({ repairKey: `conversation_revive:${String(s.workerId)}:0` }),
      );
      expect(await spawnRequests(db, s.taskId)).toHaveLength(0);
      expect(await pendingFor(db, s.workerId)).toHaveLength(1);
    }));

  it("leaves a dormant task's wake to the committed row", () =>
    withDb(async (db) => {
      const s = await scaffoldStoppedWorker(db, RETIRED, { taskStatus: "review" });
      await db
        .update(taskStates)
        .set({ assessMode: "dormant" })
        .where(eq(taskStates.taskId, s.taskId));
      skipPostCommitDelivery();

      await assignAsUser(db, s);

      const [pending] = await pendingFor(db, s.workerId);
      expect(pending?.dispatchClaimedAt).toBeNull();
      expect(await spawnRequests(db, s.taskId)).toHaveLength(0);
      expect((await workerRow(db, s.workerId)).intentionalStopAt).toBeNull();
    }));
});

describe("dropped deliveries", () => {
  it("reports a notice to a retired worker as dropped", () =>
    withDb(async (db) => {
      const s = await scaffoldStoppedWorker(db, RETIRED);

      const result = await deliverOrQueueToAgent(db, {
        taskId: s.taskId,
        targetAgentId: s.workerId,
        payload: "fyi",
        interruptAfterInput: false,
        kind: "review_notice",
      });

      expect(result).toEqual({ outcome: "dropped", cause: "retired" });
      expect(await pendingFor(db, s.workerId)).toEqual([]);
    }));
});

describe("release after a revival", () => {
  it("keeps the revived worker's todo and input when the stop's release runs late", () =>
    withDb(async (db) => {
      const s = await scaffoldStoppedWorker(db, RETIRED);
      const retired = await workerRow(db, s.workerId);
      skipPostCommitDelivery();
      await mcpAssign(db, buildMcpSession(s, "coordinator"), {
        agent_id: "worker",
        content: "keep me",
      });

      const released = await releaseTodosForRetiredAgent(db, {
        taskId: s.taskId,
        agent: retired,
        reason: "retired by coordinator",
        notify: true,
      });

      expect(released.releasedCount).toBe(0);
      expect(await openTodos(db, s.taskId)).toHaveLength(1);
      expect(await pendingFor(db, s.workerId)).toHaveLength(1);
    }));
});
