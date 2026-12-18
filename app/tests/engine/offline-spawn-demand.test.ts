import { mockFixtureGitProbe, seedVerifiedGitAgents } from "../helpers/verified-git-execution";
import { AUTO_START_MAX } from "@/server/engine/auto-start-budget";
import { EFFECT_HANDLERS, type EffectHandlerResult } from "@/server/task-state/effects/routing";
import { resetCounterForUserAction } from "@/server/engine/system-input-counter";
import { readRuntimeRetryPolicy } from "@/server/task-state/effects/runtime-retry";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  agents,
  pendingAgentInputs,
  projects,
  runtimes,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { runSendBoundary } from "../helpers/runtime-command-mocks";
import { makeGate, awaitGateBeforeSettle } from "../helpers/db-gate";
import { ulid } from "ulid";
import { armAgentSpawnRepairInTransaction } from "@/server/engine/spawn-repair";
import { must } from "../helpers/assert";

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  vi.spyOn(actual, "authorityForRuntime").mockReturnValue(null);
  vi.spyOn(actual, "isRuntimeConnected").mockImplementation(
    (id) => actual.authorityForRuntime(id)?.runtimeId === id,
  );
  vi.spyOn(actual, "runtimeHasCapability").mockReturnValue(true);
  return actual;
});
vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const { checkedSpyOn } = await import("../helpers/runtime-command-mocks");
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  checkedSpyOn(actual, "sendRuntimeCommand");
  return actual;
});

import { authorityForRuntime } from "@/server/runtime/connection";
import { CommandAckRejectedError, sendRuntimeCommand } from "@/server/runtime/commands";
import { RUNTIME_PROTOCOL_VERSION, type RuntimeCommandBody } from "@/server/runtime/protocol";
import { SessionSupersededError, sessionAuthority } from "@/server/runtime/session-authority";
import { deliverOrQueueToAgent } from "@/server/engine/delivery";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { claimEffects } from "@/server/task-state/effects/claim";
import { deferEffectForRuntime } from "@/server/task-state/effects/lease";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import { recoverExpiredEffectLeases } from "@/server/task-state/effects/recovery";
import { hasRuntimeDueWork, markRuntimeIdleIfQuiet } from "@/server/runtime/idle";

const NOW = new Date("2030-01-02T10:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
const sent = vi.fn<(command: RuntimeCommandBody) => void>();
beforeEach(async () => {
  process.env.VITEST = "true";
  process.env.MCP_SESSION_JWT_SECRET = "test-mcp-jwt-secret-min-16-chars!!";
  process.env.UNC_PUBLIC_URL = "http://127.0.0.1:3000";
  ({ db, pglite } = await createTestDatabase());
  sent.mockReset();
  vi.mocked(authorityForRuntime).mockReturnValue(null);
  vi.mocked(sendRuntimeCommand)
    .mockReset()
    .mockImplementation(async (...args) => {
      await runSendBoundary(args, () => {
        sent(args[1]);
      });
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: String(args[4]),
        accepted: true,
      };
    });
});
afterEach(async () => {
  await destroyTestDatabase(pglite);
});

const effectRow = async (id: string) =>
  must((await db.select().from(taskEffects).where(eq(taskEffects.id, id)))[0], "effect");
const agentRow = async (id: number) =>
  must((await db.select().from(agents).where(eq(agents.id, id)))[0], "agent");

async function offlineWorker(purpose: "pending_input" | "runtime_reconnect" = "pending_input") {
  const s = await scaffoldTask(db, { withWorker: true, workerState: "unknown" });
  const worker = must(s.worker, "worker");
  await seedVerifiedGitAgents(db, s, [worker.id]);
  await mockFixtureGitProbe();
  await db
    .update(agents)
    .set({ runtimeId: null, sessionId: null, pid: null })
    .where(eq(agents.id, worker.id));
  const { runtimeId } = await createTestRuntime(db, {
    accountId: s.accountId,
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
  });
  await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
  if (purpose === "runtime_reconnect") {
    await db.insert(pendingAgentInputs).values({
      id: ulid(),
      taskId: s.taskId,
      targetAgentId: worker.id,
      payload: "resume after reconnect",
      kind: "review_notice",
    });
    await armAgentSpawnRepairInTransaction(db, {
      taskId: s.taskId,
      agentId: worker.id,
      executionGeneration: 0,
      purpose,
    });
  } else {
    // Crash recovery's charged demand; a parked agent's lazy start would spend nothing.
    await armAgentSpawnRepairInTransaction(db, {
      taskId: s.taskId,
      agentId: worker.id,
      executionGeneration: 0,
      restartBudget: "charge",
    });
    await deliverOrQueueToAgent(db, {
      taskId: s.taskId,
      targetAgentId: worker.id,
      payload: "validate the plan",
      interruptAfterInput: false,
      kind: "review_notice",
    });
  }
  const parent = must(
    (
      await db
        .select()
        .from(taskEffects)
        .where(
          and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "agent_spawn_request")),
        )
    )[0],
    "spawn request",
  );
  // The injected clock starts before this demand becomes eligible.
  await db.update(taskEffects).set({ availableAt: NOW }).where(eq(taskEffects.id, parent.id));
  return { ...s, workerId: worker.id, runtimeId, parentId: parent.id };
}
async function online(
  runtimeId: string,
  now = NOW,
  session = { runtimeId, connectionId: "offline-demand-session", activeConnectionSeq: 1 },
) {
  await connectTestRuntime(db, runtimeId, { now, session });
  await db.update(runtimes).set({ connectedAt: now }).where(eq(runtimes.id, runtimeId));
  const authority = sessionAuthority(runtimeId, session.connectionId, session.activeConnectionSeq);
  vi.mocked(authorityForRuntime).mockImplementation((id) => (id === runtimeId ? authority : null));
}
async function offline(runtimeId: string) {
  await db
    .update(runtimes)
    .set({ status: "disconnected", connectionLeaseAt: null })
    .where(eq(runtimes.id, runtimeId));
  vi.mocked(authorityForRuntime).mockReturnValue(null);
}
async function childFixture(purpose: "pending_input" | "runtime_reconnect" = "pending_input") {
  const f = await offlineWorker(purpose);
  await online(f.runtimeId);
  expect(await runEffectSweep(db, { effectIds: [f.parentId], now: NOW })).toMatchObject({
    completed: 1,
  });
  const child = must(
    (
      await db
        .select()
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, f.taskId), eq(taskEffects.effectKind, "runtime_spawn")))
    )[0],
    "child",
  );
  await db.update(taskEffects).set({ availableAt: NOW }).where(eq(taskEffects.id, child.id));
  return { ...f, childId: child.id };
}
async function readyAgain(id: string, runtimeId: string, now = NOW) {
  await online(runtimeId, now);
  await rearmEffect(db, id, { availableAt: now, now, predicate: eq(taskEffects.state, "pending") });
}

describe("offline spawn demand", () => {
  it.each(["manager", "worker"] as const)(
    "sends a %s spawn on its connected runtime past an idle higher-tier runtime",
    async (role) => {
      const f = await offlineWorker();
      const worker = must(f.worker, "worker");
      if (role === "manager") {
        await db
          .update(projects)
          .set({ managerRoleId: (await agentRow(worker.id)).roleId })
          .where(eq(projects.id, f.projectId));
      }
      // Unpinned task retained on account runtime A; the creator's personal
      // runtime P outranks A by tier but is idle.
      await db.update(tasks).set({ runtimeId: null }).where(eq(tasks.id, f.taskId));
      await db.update(agents).set({ runtimeId: f.runtimeId }).where(eq(agents.id, worker.id));
      const personal = await createTestRuntime(db, {
        accountId: f.accountId,
        assigneeUserId: f.userId,
      });
      await db.update(runtimes).set({ status: "idle" }).where(eq(runtimes.id, personal.runtimeId));
      await online(f.runtimeId);
      expect(await runEffectSweep(db, { effectIds: [f.parentId], now: NOW })).toMatchObject({
        completed: 1,
      });
      const child = must(
        (
          await db
            .select()
            .from(taskEffects)
            .where(
              and(eq(taskEffects.taskId, f.taskId), eq(taskEffects.effectKind, "runtime_spawn")),
            )
        )[0],
        "child",
      );
      expect(child.runtimeId).toBe(f.runtimeId);
      await db.update(taskEffects).set({ availableAt: NOW }).where(eq(taskEffects.id, child.id));

      expect(await runEffectSweep(db, { effectIds: [child.id], now: NOW })).toMatchObject({
        claimed: 1,
        failed: 0,
      });
      expect(sent.mock.calls.map(([command]) => command.type)).toContain("SpawnAgent");
      expect(await effectRow(child.id)).toMatchObject({ retryLastError: null });
      expect(await agentRow(worker.id)).toMatchObject({ runtimeId: f.runtimeId });
    },
  );

  it.each(["idle", "queued"] as const)(
    "converts demand onto a %s runtime, holds the spawn until it is back, then drains it",
    async (asleep) => {
      const f = await offlineWorker();
      await db.update(runtimes).set({ status: asleep }).where(eq(runtimes.id, f.runtimeId));

      // The asleep runtime is a placement target: the request converts to a child
      // routed to it without any socket I/O.
      expect(await runEffectSweep(db, { effectIds: [f.parentId], now: NOW })).toMatchObject({
        completed: 1,
      });
      const child = must(
        (
          await db
            .select()
            .from(taskEffects)
            .where(
              and(eq(taskEffects.taskId, f.taskId), eq(taskEffects.effectKind, "runtime_spawn")),
            )
        )[0],
        "child",
      );
      expect(child).toMatchObject({ state: "pending", runtimeId: f.runtimeId });
      await db.update(taskEffects).set({ availableAt: NOW }).where(eq(taskEffects.id, child.id));

      // Claims need a live session, so the child waits and is the runtime's due work.
      expect(await runEffectSweep(db, { effectIds: [child.id], now: NOW })).toMatchObject({
        claimed: 0,
      });
      expect(sent).not.toHaveBeenCalled();
      expect(await hasRuntimeDueWork(db, f.runtimeId, NOW)).toBe(true);
      expect(await db.transaction((tx) => markRuntimeIdleIfQuiet(tx, f.runtimeId, NOW))).toBe(
        false,
      );

      // The woken runtime's handshake makes it connected and the spawn drains.
      await readyAgain(child.id, f.runtimeId);
      expect(await runEffectSweep(db, { effectIds: [child.id], now: NOW })).toMatchObject({
        claimed: 1,
        ambiguous: 1,
      });
      // The assignment waits for the committed AgentSpawned, not the ACK.
      expect(sent.mock.calls.map(([command]) => command.type)).toEqual(["SpawnAgent"]);
    },
  );

  it.each([false, true])(
    "keeps a NULL-runtime worker for more than 24h with prior failure=%s",
    async (priorFailure) => {
      const f = await offlineWorker();
      const firstFailedAt = priorFailure ? new Date(NOW.getTime() - 2 * DAY) : null;
      await db
        .update(taskEffects)
        .set({
          retryAttempts: priorFailure ? 4 : 0,
          retryFirstFailedAt: firstFailedAt,
          retryLastError: priorFailure ? "online failure" : null,
        })
        .where(eq(taskEffects.id, f.parentId));
      for (const offset of [0, DAY, 2 * DAY]) {
        expect(
          await runEffectSweep(db, {
            effectIds: [f.parentId],
            now: new Date(NOW.getTime() + offset),
          }),
        ).toMatchObject({ claimed: 1, failed: 0, completed: 0 });
        expect(await effectRow(f.parentId)).toMatchObject({
          state: "pending",
          retryAttempts: priorFailure ? 4 : 0,
          retryFirstFailedAt: firstFailedAt,
          retryGaveUpAt: null,
        });
        expect(await agentRow(f.workerId)).toMatchObject({
          runtimeId: null,
          state: "unknown",
          autoStartCount: 0,
        });
      }
      expect(sent).not.toHaveBeenCalled();
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, f.workerId)),
      ).toHaveLength(1);
      const reconnectedAt = new Date(NOW.getTime() + 2 * DAY + 2000);
      await readyAgain(f.parentId, f.runtimeId, reconnectedAt);
      expect(
        await runEffectSweep(db, { effectIds: [f.parentId], now: reconnectedAt }),
      ).toMatchObject({ completed: 1 });
      expect(await agentRow(f.workerId)).toMatchObject({ autoStartCount: 0 });
      const [child] = await db
        .select()
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, f.taskId), eq(taskEffects.effectKind, "runtime_spawn")));
      expect(child).toMatchObject({ state: "pending", autoStartChargedAt: null });
      expect(sent).not.toHaveBeenCalled();
      if (!child) throw new Error("child missing");
      expect(await runEffectSweep(db, { effectIds: [child.id], now: reconnectedAt })).toMatchObject(
        { claimed: 1, ambiguous: 1 },
      );
      // The assignment waits for the committed AgentSpawned, not the ACK.
      expect(sent.mock.calls.map(([command]) => command.type)).toEqual(["SpawnAgent"]);
      expect(await agentRow(f.workerId)).toMatchObject({ autoStartCount: 1 });
    },
  );

  it("counts a genuine conversion failure behind an adopted live wire owner", async () => {
    const f = await childFixture();
    await offline(f.runtimeId);
    const adopted = await createTestRuntime(db, { accountId: f.accountId });
    await online(adopted.runtimeId);
    await db
      .update(taskEffects)
      .set({ runtimeId: adopted.runtimeId })
      .where(eq(taskEffects.id, f.childId));
    await db.update(agents).set({ state: "unknown", pid: null }).where(eq(agents.id, f.workerId));
    await db
      .update(taskStates)
      .set({ phase: "assess", assessMode: "dormant" })
      .where(eq(taskStates.taskId, f.taskId));
    await rearmEffect(db, f.parentId, { availableAt: NOW, now: NOW });
    expect(await readRuntimeRetryPolicy(db, f.parentId, NOW)).toEqual({
      waiting: false,
      firstFailedAt: null,
    });
    expect(await runEffectSweep(db, { effectIds: [f.parentId], now: NOW })).toMatchObject({
      claimed: 1,
      failed: 1,
    });
    expect(await effectRow(f.parentId)).toMatchObject({
      state: "pending",
      retryAttempts: 1,
      retryLastError: "task is waiting for its dormant wake owner",
    });
    expect(sent).not.toHaveBeenCalled();
  });

  it("preserves a pending runtime spawn and its failure episode for more than 24h offline", async () => {
    const f = await childFixture();
    await offline(f.runtimeId);
    await db
      .update(taskEffects)
      .set({ retryAttempts: 3, retryFirstFailedAt: NOW, retryLastError: "earlier online failure" })
      .where(eq(taskEffects.id, f.childId));
    for (const hours of [25, 49]) {
      expect(
        await runEffectSweep(db, {
          effectIds: [f.childId],
          now: new Date(NOW.getTime() + hours * 60 * 60 * 1000),
        }),
      ).toMatchObject({ claimed: 0, failed: 0 });
      expect(await effectRow(f.childId)).toMatchObject({
        state: "pending",
        retryAttempts: 3,
        retryFirstFailedAt: NOW,
        retryGaveUpAt: null,
        autoStartChargedAt: null,
      });
    }
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    const reconnect = new Date(NOW.getTime() + 50 * 60 * 60 * 1000);
    await readyAgain(f.childId, f.runtimeId, reconnect);
    expect(await runEffectSweep(db, { effectIds: [f.childId], now: reconnect })).toMatchObject({
      claimed: 1,
      ambiguous: 1,
    });
    // The assignment waits for the committed AgentSpawned, not the ACK.
    expect(sent.mock.calls.map(([command]) => command.type)).toEqual(["SpawnAgent"]);
    expect(await agentRow(f.workerId)).toMatchObject({ autoStartCount: 1 });
  });

  it("charges each reconnect and subsequent recovery that reaches the socket", async () => {
    const f = await childFixture("runtime_reconnect");
    await db.update(agents).set({ autoStartCount: 2 }).where(eq(agents.id, f.workerId));
    expect((await effectRow(f.childId)).payload).toMatchObject({ restartBudget: "charge" });
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      await runSendBoundary(args, () => {
        sent(args[1]);
      });
      throw new CommandAckRejectedError(String(args[4]), "genuine spawn preparation failure");
    });
    expect(await runEffectSweep(db, { effectIds: [f.childId], now: NOW })).toMatchObject({
      failed: 1,
    });
    expect(sent).toHaveBeenCalledTimes(1);
    expect(await agentRow(f.workerId)).toMatchObject({ state: "errored", autoStartCount: 3 });
    expect(await effectRow(f.childId)).toMatchObject({ state: "dead", autoStartChargedAt: NOW });
    const recovery = must(
      (
        await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, f.taskId),
              eq(taskEffects.effectKind, "agent_spawn_request"),
              eq(taskEffects.state, "pending"),
            ),
          )
      )[0],
      "charged recovery",
    );
    expect(recovery.payload).toMatchObject({ restartBudget: "charge" });
    expect(await runEffectSweep(db, { effectIds: [recovery.id], now: NOW })).toMatchObject({
      completed: 1,
    });
    const child = must(
      (
        await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, f.taskId),
              eq(taskEffects.effectKind, "runtime_spawn"),
              eq(taskEffects.state, "pending"),
            ),
          )
      )[0],
      "recovery child",
    );
    expect(await runEffectSweep(db, { effectIds: [child.id], now: NOW })).toMatchObject({
      failed: 1,
    });
    expect(sent).toHaveBeenCalledTimes(2);
    expect(await agentRow(f.workerId)).toMatchObject({ state: "errored", autoStartCount: 4 });
    expect(await effectRow(child.id)).toMatchObject({ autoStartChargedAt: NOW });
  });

  it("returns a claimed-online spawn to waiting when presence disappears before preparation", async () => {
    const f = await childFixture();
    const claimed = must(
      (await claimEffects(db, { effectIds: [f.childId], now: NOW, limit: 1 }))[0],
      "claim",
    );
    await offline(f.runtimeId);
    expect(await runEffectSweep(db, { claimedEffects: [claimed], now: NOW })).toMatchObject({
      failed: 0,
      completed: 0,
    });
    expect(await effectRow(f.childId)).toMatchObject({
      state: "pending",
      retryAttempts: 0,
      retryFirstFailedAt: null,
      autoStartChargedAt: null,
      attemptState: "claimed",
      dispatchedAt: null,
    });
    expect(await agentRow(f.workerId)).toMatchObject({ state: "unknown", autoStartCount: 0 });
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    expect(sent).not.toHaveBeenCalled();
    const reconnect = new Date(NOW.getTime() + 2000);
    await readyAgain(f.childId, f.runtimeId, reconnect);
    expect(await runEffectSweep(db, { effectIds: [f.childId], now: reconnect })).toMatchObject({
      claimed: 1,
      ambiguous: 1,
    });
    // The assignment waits for the committed AgentSpawned, not the ACK.
    expect(sent.mock.calls.map(([command]) => command.type)).toEqual(["SpawnAgent"]);
    expect(await agentRow(f.workerId)).toMatchObject({ autoStartCount: 1 });
  });

  it.each([0, AUTO_START_MAX])(
    "enforces the post-reset start budget at the final send (new count=%s)",
    async (postResetCount) => {
      const f = await childFixture();
      const outcomes: EffectHandlerResult[] = [];
      const resetAfterMark = vi.fn(async (effect: Awaited<ReturnType<typeof effectRow>>) => {
        expect(effect).toMatchObject({ attemptState: "dispatched", autoStartChargedAt: NOW });
        expect((await agentRow(f.workerId)).autoStartCount).toBe(1);

        await resetCounterForUserAction(db, f.workerId);
        expect((await agentRow(f.workerId)).autoStartCount).toBe(0);
        expect((await effectRow(f.childId)).autoStartChargedAt).toBeNull();
        if (postResetCount !== 0) {
          // Model a full budget in the new accounting epoch before the old send.
          await db
            .update(agents)
            .set({ autoStartCount: postResetCount })
            .where(eq(agents.id, f.workerId));
        }
      });

      await runEffectSweep(db, {
        effectIds: [f.childId],
        now: NOW,
        afterRuntimeDispatchMarked: resetAfterMark,
        handlers: {
          ...EFFECT_HANDLERS,
          runtime_spawn: async (effect, context) => {
            const outcome = await EFFECT_HANDLERS.runtime_spawn(effect, context);
            outcomes.push(outcome);
            return outcome;
          },
        },
      });
      expect(resetAfterMark).toHaveBeenCalledTimes(1);
      if (postResetCount === AUTO_START_MAX) {
        expect(outcomes).toMatchObject([
          { outcome: "compensated", reason: "auto_start_cap", autoStartCount: AUTO_START_MAX },
        ]);
        expect(sent).not.toHaveBeenCalled();
        expect(await effectRow(f.childId)).toMatchObject({
          state: "dead",
          autoStartChargedAt: null,
        });
        expect(await agentRow(f.workerId)).toMatchObject({
          state: "errored",
          errorType: "restart_loop",
          autoStartCount: AUTO_START_MAX,
        });
      } else {
        expect(outcomes).toMatchObject([{ outcome: "ambiguous" }]);
        expect(sent.mock.calls.map(([command]) => command.type)).toEqual(["SpawnAgent"]);
        expect(await effectRow(f.childId)).toMatchObject({
          state: "ambiguous",
          autoStartChargedAt: NOW,
        });
        expect((await agentRow(f.workerId)).autoStartCount).toBe(1);
      }
    },
  );

  it("refunds a charge when a ready session takes over before the socket write", async () => {
    const f = await childFixture();
    await db
      .update(agents)
      .set({ autoStartCount: AUTO_START_MAX - 1 })
      .where(eq(agents.id, f.workerId));
    const replacement = {
      runtimeId: f.runtimeId,
      connectionId: "offline-demand-replacement",
      activeConnectionSeq: 2,
    };
    const takeover = vi.fn(async (effect: Awaited<ReturnType<typeof effectRow>>) => {
      expect(effect).toMatchObject({ attemptState: "dispatched", autoStartChargedAt: NOW });
      expect((await agentRow(f.workerId)).autoStartCount).toBe(AUTO_START_MAX);
      await online(f.runtimeId, NOW, replacement);
    });
    const sendRuntime = vi.mocked(sendRuntimeCommand);
    const send = must(sendRuntime.getMockImplementation(), "runtime send implementation");
    const refusals: SessionSupersededError[] = [];
    sendRuntime.mockImplementationOnce(async (...args) => {
      try {
        return await send(...args);
      } catch (error) {
        if (error instanceof SessionSupersededError) refusals.push(error);
        throw error;
      }
    });

    await runEffectSweep(db, {
      effectIds: [f.childId],
      now: NOW,
      afterRuntimeDispatchMarked: takeover,
    });
    expect(takeover).toHaveBeenCalledTimes(1);
    expect(refusals).toHaveLength(1);
    expect(sent).not.toHaveBeenCalled();
    expect((await db.select().from(runtimes).where(eq(runtimes.id, f.runtimeId)))[0]).toMatchObject(
      {
        status: "connected",
        activeConnectionId: replacement.connectionId,
        activeConnectionSeq: replacement.activeConnectionSeq,
      },
    );
    expect((await agentRow(f.workerId)).autoStartCount).toBe(AUTO_START_MAX - 1);
    const pending = await effectRow(f.childId);
    expect(pending).toMatchObject({ state: "pending", autoStartChargedAt: null });

    const retryAt = new Date(
      Math.max(
        NOW.getTime() + 1,
        pending.availableAt.getTime(),
        pending.retryNotBefore?.getTime() ?? 0,
      ),
    );
    await connectTestRuntime(db, f.runtimeId, { now: retryAt, session: replacement });
    expect(await runEffectSweep(db, { effectIds: [f.childId], now: retryAt })).toMatchObject({
      ambiguous: 1,
    });
    expect(sent.mock.calls.map(([command]) => command.type)).toEqual(["SpawnAgent"]);
    expect(sendRuntime.mock.lastCall?.[3]).toMatchObject(replacement);
    expect(await effectRow(f.childId)).toMatchObject({
      state: "ambiguous",
      autoStartChargedAt: retryAt,
    });
    expect((await agentRow(f.workerId)).autoStartCount).toBe(AUTO_START_MAX);
  });

  it.each([false, true])(
    "refunds a proven disconnect after charge and marker, user reset=%s",
    async (userReset) => {
      const f = await childFixture();
      let marked = false;
      expect(
        await runEffectSweep(db, {
          effectIds: [f.childId],
          now: NOW,
          afterRuntimeDispatchMarked: async (effect) => {
            marked = true;
            expect(effect).toMatchObject({
              attemptState: "dispatched",
              autoStartChargedAt: NOW,
            });
            expect(await agentRow(f.workerId)).toMatchObject({ autoStartCount: 1 });
            await offline(f.runtimeId);
            if (userReset) {
              await resetCounterForUserAction(db, f.workerId);
              expect(await agentRow(f.workerId)).toMatchObject({ autoStartCount: 0 });
              // Model starts admitted after the reset but before the old refund.
              await db.update(agents).set({ autoStartCount: 2 }).where(eq(agents.id, f.workerId));
            }
            throw new SessionSupersededError("Runtime disconnected before ws.send");
          },
        }),
      ).toMatchObject({ claimed: 1, failed: 0, completed: 0 });
      expect(marked).toBe(true);
      expect(sent).not.toHaveBeenCalled();
      expect(await effectRow(f.childId)).toMatchObject({
        state: "pending",
        attemptState: "claimed",
        dispatchedAt: null,
        autoStartChargedAt: null,
        retryAttempts: 0,
        retryFirstFailedAt: null,
      });
      expect(await agentRow(f.workerId)).toMatchObject({
        state: "unknown",
        autoStartCount: userReset ? 2 : 0,
      });
      // An offline lease recovery cannot refund this logical charge twice.
      const later = new Date(NOW.getTime() + 2000);
      await db
        .update(taskEffects)
        .set({ state: "leased", leaseToken: "offline-reclaim", leaseExpiresAt: NOW })
        .where(eq(taskEffects.id, f.childId));
      expect(await recoverExpiredEffectLeases(db, { now: later })).toMatchObject({
        rearmed: 1,
        ambiguous: 0,
      });
      expect(await agentRow(f.workerId)).toMatchObject({ autoStartCount: userReset ? 2 : 0 });
    },
  );

  it("keeps an ambiguous crash charge and an authorized retry adds no charge", async () => {
    const f = await childFixture();
    const gate = makeGate();
    const operation = runEffectSweep(db, {
      effectIds: [f.childId],
      now: NOW,
      afterRuntimeDispatchMarked: async () => {
        gate.arrive();
        await gate.released;
      },
    });
    const recoveredAt = new Date(NOW.getTime() + 120_000);
    try {
      await awaitGateBeforeSettle(gate, operation, "committed dispatch marker");
      expect(await effectRow(f.childId)).toMatchObject({
        state: "leased",
        autoStartChargedAt: NOW,
      });
      await offline(f.runtimeId);
      expect(await recoverExpiredEffectLeases(db, { now: recoveredAt })).toMatchObject({
        ambiguous: 1,
        rearmed: 0,
      });
    } finally {
      gate.release();
      await operation;
    }
    const ambiguous = await effectRow(f.childId);
    expect(ambiguous).toMatchObject({
      state: "ambiguous",
      attemptState: "dispatched",
      autoStartChargedAt: NOW,
    });
    expect(await agentRow(f.workerId)).toMatchObject({ autoStartCount: 1 });
    expect(sent).not.toHaveBeenCalled();
    // An explicit retry authorizes another send of this same logical attempt.
    await online(f.runtimeId, recoveredAt);
    await rearmEffect(db, f.childId, {
      now: recoveredAt,
      availableAt: recoveredAt,
      predicate: eq(taskEffects.state, "ambiguous"),
      changes: {
        attemptState: "claimed",
        dispatchedAt: null,
        dispatchConnectionSeq: null,
        dispatchInstanceId: null,
      },
    });
    expect(await runEffectSweep(db, { effectIds: [f.childId], now: recoveredAt })).toMatchObject({
      ambiguous: 1,
    });
    // The assignment waits for the committed AgentSpawned, not the ACK.
    expect(sent.mock.calls.map(([command]) => command.type)).toEqual(["SpawnAgent"]);
    expect(await agentRow(f.workerId)).toMatchObject({ autoStartCount: 1 });
    expect(await effectRow(f.childId)).toMatchObject({
      autoStartChargedAt: NOW,
    });
  });

  it("defers an expired unsent lease after 24h offline without losing an existing failure episode", async () => {
    const f = await childFixture();
    await db
      .update(taskEffects)
      .set({ retryAttempts: 2, retryFirstFailedAt: NOW, retryLastError: "genuine online error" })
      .where(eq(taskEffects.id, f.childId));
    const claimed = must(
      (await claimEffects(db, { effectIds: [f.childId], now: NOW, limit: 1 }))[0],
      "claim",
    );
    await offline(f.runtimeId);
    const later = new Date(NOW.getTime() + 2 * DAY);
    expect(await recoverExpiredEffectLeases(db, { now: later })).toMatchObject({
      rearmed: 1,
      ambiguous: 0,
    });
    expect(await effectRow(f.childId)).toMatchObject({
      state: "pending",
      retryAttempts: 2,
      retryFirstFailedAt: NOW,
      retryLastError: "genuine online error",
      retryGaveUpAt: null,
      autoStartChargedAt: null,
    });
    // A stale worker cannot mutate the recovered lease.
    expect(
      await deferEffectForRuntime(db, {
        effect: claimed,
        leaseToken: claimed.leaseToken,
        now: later,
      }),
    ).toMatchObject({ outcome: "lost_lease" });
    const reconnect = new Date(later.getTime() + 2000);
    await readyAgain(f.childId, f.runtimeId, reconnect);
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      await runSendBoundary(args, () => {
        sent(args[1]);
      });
      throw new CommandAckRejectedError(String(args[4]), "permanent preparation failure");
    });
    expect(await runEffectSweep(db, { effectIds: [f.childId], now: reconnect })).toMatchObject({
      failed: 1,
    });
    expect(sent).toHaveBeenCalledTimes(1);
    expect(await agentRow(f.workerId)).toMatchObject({ state: "errored", autoStartCount: 1 });
    expect(await effectRow(f.childId)).toMatchObject({
      state: "dead",
      autoStartChargedAt: reconnect,
    });
  });
});
