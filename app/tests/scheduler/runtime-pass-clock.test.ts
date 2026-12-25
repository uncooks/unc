import { requestAgentDataRemoval } from "@/server/engine/agent-data-removal";
import { checkRuntimeSafety, checkRuntimeServiceSafetySql } from "@/server/scheduler/due-work-jobs";
import { runRuntimeServicePass } from "@/server/scheduler/runtime-service-pass";
import { DEFAULT_POLL_GUARDRAIL_SETTINGS } from "@/lib/guardrails";
import type { AgentLifecycleEventPayload } from "@/lib/lifecycle-events";
import {
  agents,
  agentDataRemovals,
  pollGuardrailEpisodes,
  runtimes,
  schedulerWakeups,
  schedulerServiceWakeups,
  taskEffects,
  tasks,
} from "@/server/db/schema";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { PRUNE_BRANCHES_ACK_TIMEOUT_MS, sendRuntimeCommand } from "@/server/runtime/commands";
import * as runtimeCommands from "@/server/runtime/commands";
import { CommandAckTimeoutError, CommandNotDispatchedError } from "@/server/runtime/command-errors";
import {
  authorityForRuntime,
  isRuntimeConnected,
  markRuntimeReady,
  resetRuntimeConnectionsForTests,
  registerStubRuntimeSocket,
  runtimeHasCapability,
} from "@/server/runtime/connection";
import { PRUNE_BRANCHES_CAPABILITY, RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { runRuntimePass } from "@/server/scheduler/runtime-pass";
import type { RuntimeStageResult } from "@/server/scheduler/types";
import { claimDueWakeups, completeWakeup, requestDispatch } from "@/server/scheduler/wakeups";
import { recoverExpiredEffectLeases } from "@/server/task-state/effects/recovery";
import { EFFECT_HANDLERS } from "@/server/task-state/effects/routing";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTestDatabase,
  destroyTestDatabase,
  observeTestDatabase,
  type LoggedQuery,
} from "../helpers/db";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
import { scaffoldTask } from "../helpers/fixtures";
import { checkedSpyOn, runSendBoundary } from "../helpers/runtime-command-mocks";
import { NOW, seedSchedulerRuntime } from "../helpers/scheduler-foundation";

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });
const runtimeCommand = checkedSpyOn(runtimeCommands, "sendRuntimeCommand");

beforeEach(() => {
  vi.mocked(authorityForRuntime).mockImplementation((id) =>
    sessionAuthority(id, `${id}-connection`, 1),
  );
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
  vi.mocked(runtimeHasCapability).mockReturnValue(false);
  runtimeCommand.mockReset().mockImplementation(async (...args) => {
    await runSendBoundary(args);
    return {
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "commandAck",
      commandId: "worktree-clock-test",
      accepted: true,
      result: { ids: [], next: null },
    };
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  resetRuntimeConnectionsForTests();
  vi.unstubAllEnvs();
});

const SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;

describe("runtime pass SQL clock bindings", () => {
  it.each([false, true])(
    "bootstraps a first periodic sweep unless disabled: %s",
    async (disabled) => {
      vi.stubEnv("WORKTREE_SWEEP_DISABLED", String(disabled));
      const { db, pglite } = await createTestDatabase();
      try {
        const session = await seedSchedulerRuntime(db, "safety-sweep");
        expect(
          (await db.execute(checkRuntimeServiceSafetySql(session.runtimeId, NOW))).rows,
        ).toHaveLength(disabled ? 0 : 1);
        await checkRuntimeSafety(db, session.runtimeId, NOW);
        expect(await db.select().from(schedulerServiceWakeups)).toHaveLength(disabled ? 0 : 1);
        expect(await db.select().from(schedulerWakeups)).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("schedules the next worktree sweep from completion after a slow runtime command", async () => {
    vi.stubEnv("WORKTREE_SWEEP_DISABLED", "false");
    const { db, pglite } = await createTestDatabase();
    try {
      const session = await seedSchedulerRuntime(db, "slow-worktree-runtime", NOW);
      markRuntimeReady(session.runtimeId, session.connectionId, session.activeConnectionSeq);
      await requestDispatch(db, session.runtimeId, { lane: "service", now: NOW });
      const [wakeup] = await claimDueWakeups(db, {
        lane: "service",
        localSessions: [session],
        limit: 1,
        now: NOW,
      });
      if (!wakeup) throw new Error("expected runtime wakeup");
      let now = NOW;
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        await runSendBoundary(args);
        now = new Date(NOW.getTime() + 31_000);
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck" as const,
          commandId: "slow-worktree-clock-test",
          accepted: true,
          result: { ids: [], next: null },
        };
      });
      const result = await runRuntimeServicePass(wakeup, { db, now: () => now });
      const nextSweep = new Date(now.getTime() + SWEEP_INTERVAL_MS);
      expect(result).toEqual({ more: false, nextDueAt: nextSweep, selfRearm: false });
      const [runtime] = await db.select().from(runtimes).where(eq(runtimes.id, session.runtimeId));
      expect(runtime?.worktreeSweepDueAt).toEqual(nextSweep);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("consumes a page per service pass and excludes IDs owned on another runtime", async () => {
    vi.stubEnv("WORKTREE_SWEEP_DISABLED", "false");
    const { db, pglite } = await createTestDatabase();
    try {
      const session = await seedSchedulerRuntime(db, "paged-runtime", NOW);
      const installed = registerStubRuntimeSocket(session.runtimeId);
      const local = {
        runtimeId: installed.runtimeId,
        connectionId: installed.connectionId,
        activeConnectionSeq: installed.activeConnectionSeq,
      };
      await db
        .update(runtimes)
        .set({
          activeConnectionId: local.connectionId,
          activeConnectionSeq: local.activeConnectionSeq,
        })
        .where(eq(runtimes.id, local.runtimeId));
      const other = await seedSchedulerRuntime(db, "known-owner-runtime", NOW);
      const known = await scaffoldTask(db, {
        withWorker: false,
        withRuntime: { coordinatorRuntimeId: other.runtimeId, workerRuntimeId: other.runtimeId },
      });
      const cursor = known.coordinator.id;
      const orphan = 990_002;
      vi.mocked(runtimeHasCapability).mockImplementation(
        (_, capability) => capability === PRUNE_BRANCHES_CAPABILITY,
      );
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await runSendBoundary(args);
        const [, command] = args;
        if (command.type === "PruneBranches")
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: "prune-paged",
            accepted: true,
            result: { deleted: 0, failed: 0, reposSkipped: 0 },
          };
        if (command.type !== "ListAgentIds") throw new Error("Unexpected sweep command");
        expect(command.after === null || command.after === cursor).toBe(true);
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: "paged-agent-ids",
          accepted: true,
          result:
            command.after === null
              ? { ids: [cursor], next: cursor }
              : { ids: [orphan], next: null },
        };
      });
      await requestDispatch(db, local.runtimeId, { lane: "service", now: NOW });
      const claim = async () => {
        const [wake] = await claimDueWakeups(db, {
          lane: "service",
          localSessions: [local],
          now: NOW,
          limit: 1,
        });
        if (!wake) throw new Error("Service wake missing");
        return wake;
      };
      const first = await claim();
      const page = await runRuntimeServicePass(first, { db, now: () => NOW });
      expect(page).toMatchObject({ more: true, continuation: true, nextDueAt: NOW });
      expect(await db.select().from(agentDataRemovals)).toEqual([]);
      expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command.type)).toEqual([
        "ListAgentIds",
      ]);
      await completeWakeup(db, local.runtimeId, first.leaseToken, {
        ...page,
        lane: "service",
        now: NOW,
        failed: false,
      });
      expect(await runRuntimeServicePass(await claim(), { db, now: () => NOW })).toMatchObject({
        more: false,
      });
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter(([, command]) => command.type === "ListAgentIds")
          .map(([, command]) => command),
      ).toEqual([
        { type: "ListAgentIds", after: null },
        { type: "ListAgentIds", after: cursor },
      ]);
      expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command.type)).toEqual([
        "ListAgentIds",
        "ListAgentIds",
        "PruneBranches",
      ]);
      expect(await db.select().from(agentDataRemovals)).toMatchObject([
        { agentId: orphan, runtimeId: local.runtimeId, scope: "agent" },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("still prunes when listing is refused and preserves a newly earlier sweep deadline", async () => {
    vi.stubEnv("WORKTREE_SWEEP_DISABLED", "false");
    const { db, pglite } = await createTestDatabase();
    try {
      const session = await seedSchedulerRuntime(db, "refusing-runtime", NOW);
      const recorded = new Date(NOW.getTime() - 10);
      await db
        .update(runtimes)
        .set({ worktreeSweepDueAt: NOW })
        .where(eq(runtimes.id, session.runtimeId));
      await requestDispatch(db, session.runtimeId, { lane: "service", now: NOW });
      const [wake] = await claimDueWakeups(db, {
        lane: "service",
        localSessions: [session],
        now: NOW,
        limit: 1,
      });
      if (!wake) throw new Error("Service wake missing");
      vi.mocked(runtimeHasCapability).mockImplementation(
        (_, capability) => capability === PRUNE_BRANCHES_CAPABILITY,
      );
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await runSendBoundary(args);
        if (args[1].type === "ListAgentIds") {
          await db
            .update(runtimes)
            .set({ worktreeSweepDueAt: recorded })
            .where(eq(runtimes.id, session.runtimeId));
          throw new CommandNotDispatchedError("listing is disabled");
        }
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: "prune-after-refusal",
          accepted: true,
          result: { deleted: 0, failed: 0, reposSkipped: 0 },
        };
      });
      const result = await runRuntimeServicePass(wake, { db, now: () => NOW });
      expect(result).toMatchObject({ nextDueAt: NOW, selfRearm: true });
      expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command.type)).toEqual([
        "ListAgentIds",
        "PruneBranches",
      ]);
      expect(await db.select().from(agentDataRemovals)).toEqual([]);
      expect(
        (await db.select().from(runtimes).where(eq(runtimes.id, session.runtimeId)))[0]
          ?.worktreeSweepDueAt,
      ).toEqual(recorded);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([false, true])(
    "discovers an unannounced migration row on a connected runtime (sweep disabled=%s)",
    async (disabled) => {
      vi.stubEnv("WORKTREE_SWEEP_DISABLED", String(disabled));
      const { db, pglite } = await createTestDatabase();
      try {
        const session = await seedSchedulerRuntime(db, "unannounced-removal", NOW);
        await db
          .update(runtimes)
          .set({ status: "disconnected", worktreeSweepDueAt: new Date(NOW.getTime() + 60_000) })
          .where(eq(runtimes.id, session.runtimeId));
        const agentId = 990_004;
        await db.insert(agentDataRemovals).values({
          runtimeId: session.runtimeId,
          agentId,
          scope: "agent",
          createdAt: NOW,
          retryAt: NOW,
        });
        expect(await db.select().from(schedulerServiceWakeups)).toEqual([]);
        const connected = await connectTestRuntime(db, session.runtimeId, { now: NOW });
        await checkRuntimeSafety(db, session.runtimeId, NOW);
        const [wake] = await claimDueWakeups(db, {
          lane: "service",
          localSessions: [connected],
          now: NOW,
          limit: 1,
        });
        if (!wake) throw new Error("No service wake for the unannounced removal");
        vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
          await runSendBoundary(args);
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: "unannounced-removal",
            accepted: true,
            result: { done: true },
          };
        });
        await runRuntimeServicePass(wake, { db, now: () => NOW });
        expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command)).toEqual([
          { type: "RemoveAgent", agentId },
        ]);
        expect(await db.select().from(agentDataRemovals)).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("re-arms the service lane for a single delayed removal with listing disabled", async () => {
    vi.stubEnv("WORKTREE_SWEEP_DISABLED", "true");
    const { db, pglite } = await createTestDatabase();
    try {
      const session = await seedSchedulerRuntime(db, "disabled-list-runtime", NOW);
      const agentId = 990_003;
      await db.transaction((tx) =>
        requestAgentDataRemoval(tx, [{ agentId, runtimeId: session.runtimeId, scope: "agent" }]),
      );
      const retryAt = new Date(NOW.getTime() + 60_000);
      await db
        .update(agentDataRemovals)
        .set({ retryAt })
        .where(eq(agentDataRemovals.agentId, agentId));
      const [wake] = await claimDueWakeups(db, {
        lane: "service",
        localSessions: [session],
        now: NOW,
        limit: 1,
      });
      if (!wake) throw new Error("Missing service wake");
      expect(
        (await db.execute(checkRuntimeServiceSafetySql(session.runtimeId, NOW))).rows,
      ).toHaveLength(0);
      expect(
        (await db.execute(checkRuntimeServiceSafetySql(session.runtimeId, retryAt))).rows,
      ).toHaveLength(1);
      expect(await runRuntimeServicePass(wake, { db, now: () => NOW })).toEqual({
        more: false,
        nextDueAt: retryAt,
        selfRearm: false,
      });
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("re-arms when a removal comes due during periodic discovery", async () => {
    vi.stubEnv("WORKTREE_SWEEP_DISABLED", "false");
    const { db, pglite } = await createTestDatabase();
    try {
      const session = await seedSchedulerRuntime(db, "crossing-service", NOW);
      markRuntimeReady(session.runtimeId, session.connectionId, session.activeConnectionSeq);
      await db.insert(agentDataRemovals).values({
        agentId: 990_005,
        runtimeId: session.runtimeId,
        scope: "agent",
        retryAt: new Date(NOW.getTime() + 5_000),
      });
      await requestDispatch(db, session.runtimeId, { lane: "service", now: NOW });
      const [wake] = await claimDueWakeups(db, {
        lane: "service",
        localSessions: [session],
        now: NOW,
        limit: 1,
      });
      if (!wake) throw new Error("Missing service wake");
      let now = NOW;
      const afterListing = new Date(NOW.getTime() + 10_000);
      runtimeCommand.mockImplementationOnce(async (...args) => {
        await runSendBoundary(args);
        now = afterListing;
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: "crossing-service-list",
          accepted: true,
          result: { ids: [], next: null },
        };
      });
      expect(await runRuntimeServicePass(wake, { db, now: () => now })).toEqual({
        more: false,
        nextDueAt: afterListing,
        selfRearm: true,
      });
      expect(runtimeCommand.mock.calls.map(([, command]) => command.type)).toEqual([
        "ListAgentIds",
      ]);
      expect(await db.select().from(agentDataRemovals)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("schedules the next worktree sweep from completion when the branch prune's ACK times out", async () => {
    vi.stubEnv("WORKTREE_SWEEP_DISABLED", "false");
    const { db, pglite } = await createTestDatabase();
    try {
      const session = await seedSchedulerRuntime(db, "prune-timeout-runtime", NOW);
      markRuntimeReady(session.runtimeId, session.connectionId, session.activeConnectionSeq);
      await requestDispatch(db, session.runtimeId, { lane: "service", now: NOW });
      const [wakeup] = await claimDueWakeups(db, {
        lane: "service",
        localSessions: [session],
        limit: 1,
        now: NOW,
      });
      if (!wakeup) throw new Error("expected runtime wakeup");
      vi.mocked(runtimeHasCapability).mockImplementation(
        (_runtimeId, capability) => capability === PRUNE_BRANCHES_CAPABILITY,
      );
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      vi.spyOn(console, "info").mockImplementation(() => undefined);
      const orphanId = 990_001;
      let now = NOW;
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await runSendBoundary(args);
        const [, command] = args;
        if (command.type === "PruneBranches") {
          // The ACK timer fires on a socket that stays current. The pass clock
          // moves while the prune waits; the next sweep counts from completion.
          now = new Date(NOW.getTime() + 31_000);
          throw new CommandAckTimeoutError({
            runtimeId: session.runtimeId,
            commandId: "prune-timeout",
            commandType: command.type,
            dispatchedAt: NOW,
            timeoutMs: PRUNE_BRANCHES_ACK_TIMEOUT_MS,
          });
        }
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck" as const,
          commandId: "prune-timeout-clock-test",
          accepted: true,
          result: command.type === "ListAgentIds" ? { ids: [orphanId], next: null } : {},
        };
      });

      const result = await runRuntimeServicePass(wakeup, { db, now: () => now });

      expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command.type)).toEqual([
        "ListAgentIds",
        "PruneBranches",
      ]);
      expect(await db.select().from(agentDataRemovals)).toMatchObject([
        { agentId: orphanId, runtimeId: session.runtimeId, scope: "agent" },
      ]);
      const nextSweep = new Date(now.getTime() + SWEEP_INTERVAL_MS);
      expect(result).toEqual({ more: false, nextDueAt: now, selfRearm: true });
      const [runtime] = await db.select().from(runtimes).where(eq(runtimes.id, session.runtimeId));
      expect(runtime?.worktreeSweepDueAt).toEqual(nextSweep);
    } finally {
      vi.mocked(runtimeHasCapability).mockReset();
      vi.mocked(sendRuntimeCommand).mockReset();
      await destroyTestDatabase(pglite);
    }
  });

  it("executes every maintenance helper and all four stages with an injected timestamp", async () => {
    vi.stubEnv("WORKTREE_SWEEP_DISABLED", "false");
    const { pglite } = await createTestDatabase();
    try {
      const { db, queries } = observeTestDatabase(pglite);
      const session = await seedSchedulerRuntime(db, "clock-runtime", NOW);
      markRuntimeReady(session.runtimeId, session.connectionId, session.activeConnectionSeq);
      await requestDispatch(db, session.runtimeId, { now: NOW });
      const [wakeup] = await claimDueWakeups(db, { localSessions: [session], limit: 1, now: NOW });
      if (!wakeup) throw new Error("expected runtime wakeup");
      queries.length = 0;
      const stages: number[] = [];
      const stageQueries: LoggedQuery[][] = [];
      let stageStart = 0;
      const result = await runRuntimePass(wakeup, {
        db,
        now: () => NOW,
        beforeStage: (index, context) => {
          expect(context.now).toEqual(NOW);
          stages.push(index);
          stageStart = queries.length;
          return Promise.resolve();
        },
        afterStage: () => {
          stageQueries.push(queries.slice(stageStart));
          return Promise.resolve();
        },
      });
      expect(stages).toEqual([1, 2, 3, 4]);
      const maintenanceProbe = stageQueries[0]?.find(({ sql }) => sql.includes("AS effects_at"));
      if (!maintenanceProbe) throw new Error("expected maintenance probe");
      for (const column of [
        '"dispatch_claimed_at"',
        '"target_agent_id"',
        '"intentional_stop_at"',
        '"validator_recycle_token"',
        '"validation_rounds"',
        '"poll_guardrail_episodes"',
        '"usage_probe_due_at"',
        '"runtime_idle_since"',
        '"next_attempt_at"',
        '"claim_until"',
      ]) {
        expect(maintenanceProbe.sql).toContain(column);
      }

      function expectClockBind(queries: readonly LoggedQuery[], predicate: RegExp) {
        for (const { sql, params } of queries) {
          const bind = predicate.exec(sql)?.[1];
          if (bind === undefined) continue;
          const value = params[Number(bind) - 1];
          expect(value instanceof Date ? value.toISOString() : value, String(predicate)).toBe(
            NOW.toISOString(),
          );
          return;
        }
        throw new Error(`missing bound clock for ${predicate}`);
      }
      // Cancellation readiness compares the earliest indexed deadline to the
      // injected clock. Check each stage's SQL bind, not only its context.
      expectClockBind([maintenanceProbe], /work\.cancellation_at <= \$(\d+)::timestamptz/);
      expectClockBind(stageQueries[1] ?? [], /agents\.runtime_observed_at <= \$(\d+)::timestamptz/);
      expectClockBind(stageQueries[2] ?? [], /agents\.retry_not_before <= \$(\d+)::timestamptz/);
      expectClockBind(stageQueries[3] ?? [], /e\.interrupt_due_at > \$(\d+)::timestamptz/);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      expect(result).toEqual({ more: false, nextDueAt: null, selfRearm: false });
      const [runtime] = await db.select().from(runtimes).where(eq(runtimes.id, session.runtimeId));
      expect(runtime?.worktreeSweepDueAt).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

it.each(["retry", "interrupt"] as const)(
  "retains a crossing %s deadline and executes the skipped work on the follow-up",
  async (kind) => {
    vi.stubEnv("WORKTREE_SWEEP_DISABLED", "true");
    const { db, pglite } = await createTestDatabase();
    try {
      const session = await seedSchedulerRuntime(db, "crossing-runtime", NOW);
      const retry = kind === "retry";
      const fixture = await scaffoldTask(db, {
        freezeGitExecution: true,
        taskStatus: "running",
        withWorker: false,
        coordinatorState: retry ? "unknown" : "working",
        withRuntime: { coordinatorRuntimeId: session.runtimeId },
      });
      const due = new Date(NOW.getTime() + 2_000);
      const completed = new Date(NOW.getTime() + 3_000);
      await db
        .update(runtimes)
        .set({
          accountId: fixture.accountId,
          assigneeUserId: null,
          safetyCheckAt: null,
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
        .where(eq(runtimes.id, session.runtimeId));
      const incarnation = crypto.randomUUID();
      const identity = {
        agentId: fixture.coordinator.id,
        runtimeId: session.runtimeId,
        executionGeneration: 0,
        spawnIncarnationId: incarnation,
      };
      const payloads: AgentLifecycleEventPayload[] = [
        { type: "AgentLifecycleSpawnRequested", ...identity },
        { type: "AgentLifecycleSpawned", ...identity, pid: 42, turnEpoch: 0 },
        ...(retry
          ? [
              {
                type: "AgentLifecycleExited" as const,
                ...identity,
                state: "errored" as const,
                reason: "error" as const,
                exitCode: 1,
                signal: null,
              },
            ]
          : []),
      ];
      for (const payload of payloads) {
        await db.transaction(async (tx) => {
          const [agent] = await tx
            .select()
            .from(agents)
            .where(eq(agents.id, fixture.coordinator.id));
          if (!agent) throw new Error("missing lifecycle agent");
          await appendAndProjectAgentLifecycle(tx, {
            taskId: fixture.taskId,
            agentId: agent.id,
            previousLifecycleEventId: agent.lastLifecycleEventId,
            dedupeKey: ulid(),
            source: "runtime",
            payload,
          });
        });
      }
      const episodeId = ulid();
      if (retry)
        await db
          .update(agents)
          .set({ retryNotBefore: due })
          .where(eq(agents.id, fixture.coordinator.id));
      if (kind === "interrupt") {
        await db
          .update(agents)
          .set({ sessionId: "crossing-session" })
          .where(eq(agents.id, fixture.coordinator.id));
        await db.insert(pollGuardrailEpisodes).values({
          id: episodeId,
          taskId: fixture.taskId,
          agentId: fixture.coordinator.id,
          audience: "coordinator",
          waitingReason: "question",
          sessionId: "crossing-session",
          turnIncarnationId: incarnation,
          turnEpoch: 0,
          settingsSnapshot: DEFAULT_POLL_GUARDRAIL_SETTINGS,
          firstPollAt: NOW,
          lastPollAt: NOW,
          consecutivePolls: 8,
          interruptDueAt: due,
          actions: {
            interrupt: {
              version: 1,
              status: "pending",
              requestedAt: NOW.toISOString(),
              triggerEventId: null,
              runLength: 8,
              runtimeId: session.runtimeId,
              pid: 42,
              claimAttempts: 0,
            },
          },
        });
      }
      await requestDispatch(db, session.runtimeId, { now: NOW });
      const [wakeup] = await claimDueWakeups(db, { localSessions: [session], limit: 1, now: NOW });
      if (!wakeup) throw new Error("missing wakeup");
      let now = NOW;
      const first = await runRuntimePass(wakeup, {
        db,
        now: () => now,
        beforeStage: (index) => {
          if (index === 4) now = completed;
          return Promise.resolve();
        },
      });
      expect(first.nextDueAt).toEqual(completed);
      await completeWakeup(db, session.runtimeId, wakeup.leaseToken, {
        nextDueAt: first.nextDueAt,
        failed: false,
        now,
      });
      expect(
        (
          await db
            .select()
            .from(schedulerWakeups)
            .where(eq(schedulerWakeups.runtimeId, session.runtimeId))
        )[0],
      ).toMatchObject({ seq: wakeup.seq, dueAt: completed, leaseToken: null });
      expect(
        (await db.select().from(runtimes).where(eq(runtimes.id, session.runtimeId)))[0]
          ?.safetyCheckAt,
      ).toBeNull();
      const [followup] = await claimDueWakeups(db, { localSessions: [session], limit: 1, now });
      if (!followup) throw new Error("missing retained wakeup");
      const { acceptRuntimeCommandWithProcessEvidence } =
        await import("../helpers/runtime-command-lifecycle");
      const outcomes: RuntimeStageResult[] = [];
      await vi.mocked(sendRuntimeCommand).withImplementation(
        async (...args: Parameters<typeof sendRuntimeCommand>) => {
          const ack = await acceptRuntimeCommandWithProcessEvidence(db, ...args);
          return args[1].type === "InterruptAgent"
            ? { ...ack, result: { status: "applied" } }
            : ack;
        },
        async () => {
          outcomes.push(await runRuntimePass(followup, { db, now: () => now }));
        },
      );
      const second = outcomes[0];
      if (!second) throw new Error("missing follow-up result");
      if (kind === "retry")
        expect(
          (await db.select().from(agents).where(eq(agents.id, fixture.coordinator.id)))[0],
        ).toMatchObject({ executionGeneration: 1, retryNotBefore: null });
      if (kind === "interrupt")
        expect(
          (
            await db
              .select()
              .from(pollGuardrailEpisodes)
              .where(eq(pollGuardrailEpisodes.id, episodeId))
          )[0]?.actions.interrupt?.status,
        ).toBe("applied");
      await completeWakeup(db, session.runtimeId, followup.leaseToken, {
        nextDueAt: second.nextDueAt,
        failed: false,
        now,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);

it.each(["available", "retry-floor", "lease", "gave-up"] as const)(
  "keeps an effect %s deadline when the clock advances after its empty enumeration",
  async (kind) => {
    vi.stubEnv("WORKTREE_SWEEP_DISABLED", "true");
    const { pglite } = await createTestDatabase();
    try {
      const { db, queries } = observeTestDatabase(pglite);
      const session = await seedSchedulerRuntime(db, "effect-clock-runtime", NOW);
      const fixture = await scaffoldTask(db, {
        withWorker: false,
        coordinatorState: "unknown",
        withRuntime: { coordinatorRuntimeId: session.runtimeId },
      });
      await db
        .update(runtimes)
        .set({
          accountId: fixture.accountId,
          assigneeUserId: null,
          safetyCheckAt: null,
        })
        .where(eq(runtimes.id, session.runtimeId));
      await db
        .update(tasks)
        .set({ runtimeId: session.runtimeId })
        .where(eq(tasks.id, fixture.taskId));
      const due = new Date(NOW.getTime() + 2_000);
      const completed = new Date(NOW.getTime() + 3_000);
      const effectId = ulid();
      await db.insert(taskEffects).values({
        id: effectId,
        taskId: fixture.taskId,
        originCycle: 1,
        effectKind: "commit_artifact_reconcile",
        target: "clock-artifact",
        runtimeId: session.runtimeId,
        state: kind === "lease" ? "leased" : "pending",
        availableAt: kind === "retry-floor" || kind === "lease" ? NOW : due,
        retryNotBefore: kind === "retry-floor" ? due : null,
        retryGaveUpAt: kind === "gave-up" ? NOW : null,
        leaseToken: kind === "lease" ? "expired-clock-token" : null,
        leaseExpiresAt: kind === "lease" ? due : null,
        attemptState: kind === "lease" ? "claimed" : null,
        attempts: kind === "lease" ? 1 : 0,
        payload: {},
      });
      const handler = vi
        .spyOn(EFFECT_HANDLERS, "commit_artifact_reconcile")
        .mockResolvedValue({ outcome: "succeeded" });
      await db.delete(schedulerWakeups);
      await requestDispatch(db, session.runtimeId, { now: NOW });
      const [wakeup] = await claimDueWakeups(db, { localSessions: [session], limit: 1, now: NOW });
      if (!wakeup) throw new Error("missing effect wakeup");
      queries.length = 0;
      let now = NOW;
      const clock = () => {
        if (
          // The maintenance probe is the pass's (empty) effect enumeration.
          queries.some((query) => query.sql.includes("AS effects_at"))
        )
          now = completed;
        return now;
      };
      const first = await runRuntimePass(wakeup, { db, now: clock });
      expect(now).toEqual(completed);
      expect(handler).not.toHaveBeenCalled();
      expect(first.nextDueAt).toEqual(kind === "gave-up" ? null : completed);
      await completeWakeup(db, session.runtimeId, wakeup.leaseToken, {
        nextDueAt: first.nextDueAt,
        failed: false,
        now,
      });
      expect(
        (await db.select().from(runtimes).where(eq(runtimes.id, session.runtimeId)))[0]
          ?.safetyCheckAt,
      ).toBeNull();
      if (kind === "gave-up") {
        expect(await claimDueWakeups(db, { localSessions: [session], limit: 1, now })).toEqual([]);
        return;
      }
      expect(
        (
          await db
            .select()
            .from(schedulerWakeups)
            .where(eq(schedulerWakeups.runtimeId, session.runtimeId))
        )[0],
      ).toMatchObject({ seq: wakeup.seq, dueAt: completed, leaseToken: null });
      const [followup] = await claimDueWakeups(db, { localSessions: [session], limit: 1, now });
      if (!followup) throw new Error("missing effect follow-up");
      if (kind === "lease") {
        const recovery = await recoverExpiredEffectLeases(db, { now, limit: 1 });
        expect(recovery.rearmed).toBe(1);
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, effectId)))[0],
        ).toMatchObject({ state: "pending", leaseToken: null });
      }
      const second = await runRuntimePass(followup, { db, now: () => now });
      await completeWakeup(db, session.runtimeId, followup.leaseToken, {
        nextDueAt: second.nextDueAt,
        failed: false,
        now,
      });
      if (kind === "lease") {
        const [effect] = await db.select().from(taskEffects).where(eq(taskEffects.id, effectId));
        if (!effect) throw new Error("missing recovered effect");
        now = new Date(
          Math.max(effect.availableAt.getTime(), effect.retryNotBefore?.getTime() ?? 0),
        );
        await db
          .update(runtimes)
          .set({ connectionLeaseAt: now })
          .where(eq(runtimes.id, session.runtimeId));
        const [retry] = await claimDueWakeups(db, { localSessions: [session], limit: 1, now });
        if (!retry) throw new Error("missing recovered effect retry wakeup");
        await runRuntimePass(retry, { db, now: () => now });
      }
      expect(handler).toHaveBeenCalledTimes(1);
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.id, effectId)))[0]?.state,
      ).toBe("succeeded");
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);
