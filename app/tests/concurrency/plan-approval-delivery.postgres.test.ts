import type { AppDb } from "@/server/db/client";
import * as connection from "@/server/runtime/connection";
import * as commands from "@/server/runtime/commands";
import { checkedSpyOn, acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import { beforeEach, afterAll, beforeAll, expect, it, vi } from "vitest";
import type WebSocket from "ws";

import { runEffectSweep } from "@/server/task-state/effects/dispatcher";

import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  events,
  pendingAgentInputs,
  runtimes,
  taskStates,
  tasks,
  plans,
  taskEffects,
  validationRounds,
} from "@/server/db/schema";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import {
  approvePlanAndRelease,
  preparePlanApproval,
  recordPlanApproval,
  releaseApprovedPlan,
  releaseApprovedPlanAttempt,
} from "@/server/engine/plan";
import { settleRoundIfTerminal } from "@/server/engine/validation-rounds";
import { seedAutomaticPlanRound } from "../helpers/scheduler-queue";
import { flushBackgroundWork } from "@/server/engine/background";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { registerUiTaskSubscriber, resetUiHubForTests } from "@/server/ui/hub";
import { registerUserSubscriber } from "@/server/ui/user-hub";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import {
  createPostgresTestEnv,
  describePostgres,
  gateBeforeCommit,
  barrier,
  type PostgresTestEnv,
} from "../helpers/postgres";

const authorities = new Map<string, ReturnType<typeof sessionAuthority>>();
/** One-shot interleaving run before the next task event publication. */
const eventPublication = vi.hoisted(() => ({
  before: undefined as (() => Promise<void>) | undefined,
}));
vi.mock("@/server/engine/events", async (original) => {
  const actual = await original<typeof import("@/server/engine/events")>();
  const publish = actual.publishInsertedTaskEvent;
  return {
    ...actual,
    publishInsertedTaskEvent: vi
      .spyOn(actual, "publishInsertedTaskEvent")
      .mockImplementation(async (...args: Parameters<typeof actual.publishInsertedTaskEvent>) => {
        const before = eventPublication.before;
        eventPublication.before = undefined;
        if (before) await before();
        return publish(...args);
      }),
  };
});
vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });

/** Records the frame kinds a browser socket receives. */
class RecordingSocket {
  readyState = 1;
  kinds: string[] = [];

  send(data: string): void {
    const frame = JSON.parse(data) as { type?: string; eventType?: string };
    this.kinds.push(
      frame.eventType === undefined ? String(frame.type) : `event:${frame.eventType}`,
    );
  }
}

function asWs(socket: RecordingSocket): WebSocket {
  // eslint-disable-next-line @typescript-eslint/no-restricted-types -- test double for the hub's socket type
  return socket as unknown as WebSocket;
}

beforeEach(() => {
  vi.mocked(connection.authorityForRuntime).mockImplementation((id) => authorities.get(id) ?? null);
  vi.mocked(connection.isRuntimeConnected).mockReturnValue(true);
  checkedSpyOn(commands, "sendRuntimeCommand").mockImplementation(acceptRuntimeCommand);
});

describePostgres("Plan approval delivery commit ordering", () => {
  let env: PostgresTestEnv;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "plan_approval_delivery", schema: { kind: "app" } });
  }, 180_000);
  afterAll(async () => {
    resetUiHubForTests();
    await flushBackgroundWork();
    await env.destroy();
  });

  /** A planning task with an approved, unreleased Plan on a connected runtime. */
  async function approvedPlanningTask(
    db: Parameters<typeof scaffoldTask>[0],
    connectionId: string,
    approve = true,
  ): Promise<{ s: ScaffoldResult; runtimeId: string; planId: string }> {
    const s = await scaffoldTask(db, {
      freezeGitExecution: true,
      taskStatus: "planning",
      withWorker: false,
      coordinatorState: "working",
    });
    const { runtimeId } = await createTestRuntime(db, {
      accountId: s.accountId,
    });
    await db
      .update(runtimes)
      .set({
        status: "connected",
        activeConnectionId: connectionId,
        activeConnectionSeq: 1,
        connectionLeaseAt: new Date(),
      })
      .where(eq(runtimes.id, runtimeId));
    authorities.set(runtimeId, sessionAuthority(runtimeId, connectionId, 1));
    await db
      .update(agents)
      .set({ runtimeId, pid: 42, turnIncarnationId: crypto.randomUUID() })
      .where(eq(agents.id, s.coordinator.id));
    const planId = ulid();
    await installExactCurrentPlanSnapshot(db, { taskId: s.taskId, planId, content: "Plan" });
    if (approve) await recordPlanApproval(db, { taskId: s.taskId, planId, userId: s.userId });
    await db.update(agents).set({ systemInputCount: 5 }).where(eq(agents.id, s.coordinator.id));
    return { s, runtimeId, planId };
  }

  function observe(s: ScaffoldResult): { ui: RecordingSocket; user: RecordingSocket } {
    const identity = {
      membershipId: s.membershipId,
      accountId: s.accountId,
      userId: s.userId,
      projectId: s.projectId,
    };
    const ui = new RecordingSocket();
    const user = new RecordingSocket();
    registerUiTaskSubscriber(s.taskId, asWs(ui), "verbose", identity);
    registerUserSubscriber(identity, asWs(user));
    return { ui, user };
  }

  async function committedRelease(s: ScaffoldResult): Promise<{
    phase: string | undefined;
    count: number | undefined;
    sameCommit: boolean;
    events: number;
  }> {
    const [state] = await env.readCommitted<{ phase: string; xmin: string }>(
      "select phase, xmin::text as xmin from task_states where task_id = $1",
      [s.taskId],
    );
    const [agent] = await env.readCommitted<{ system_input_count: number; xmin: string }>(
      "select system_input_count, xmin::text as xmin from agents where id = $1",
      [s.coordinator.id],
    );
    const [eventCount] = await env.readCommitted<{ n: number }>(
      "select count(*)::int as n from events where task_id = $1",
      [s.taskId],
    );
    return {
      phase: state?.phase,
      count: agent?.system_input_count,
      sameCommit: state?.xmin === agent?.xmin,
      events: eventCount?.n ?? 0,
    };
  }

  it.each(["active-validation", "stopped-coordinator"] as const)(
    "%s approval routes to writers without a probe transaction",
    async (shape) => {
      const queries: string[] = [];
      const writer = await env.session(`split-${shape}`, {
        onQuery: (query) => {
          queries.push(query);
        },
      });
      const { s, planId } = await approvedPlanningTask(writer.db, `split-${shape}`, false);
      const validationRoundId = shape === "active-validation" ? ulid() : undefined;
      if (validationRoundId) {
        await writer.db.insert(validationRounds).values({
          id: validationRoundId,
          projectId: s.projectId,
          taskId: s.taskId,
          targetKind: "plan",
          planId,
          status: "running",
        });
      } else {
        await writer.db
          .update(agents)
          .set({ state: "unknown", stoppedAt: new Date() })
          .where(eq(agents.id, s.coordinator.id));
      }
      const opts = { taskId: s.taskId, planId, userId: s.userId, validationRoundId };
      const preparation = await preparePlanApproval(writer.db, opts);
      expect(preparation.combineRelease).toBe(false);
      queries.length = 0;
      await approvePlanAndRelease(writer.db, opts, preparation);
      expect(queries.filter((query) => /^rollback\b/i.test(query))).toEqual([]);
      const firstCommit = queries.findIndex((query) => /^commit\b/i.test(query));
      expect(
        queries.slice(0, firstCommit + 1).some((query) => /^update "plans"/i.test(query)),
      ).toBe(true);
      expect((await committedRelease(s)).phase).toBe("execute");
      if (validationRoundId) {
        const [round] = await writer.db
          .select()
          .from(validationRounds)
          .where(eq(validationRounds.id, validationRoundId));
        expect(round?.status).toBe("cancelled");
      }
    },
  );

  it("ignores queue membership drift between preparation and approval", async () => {
    const queries: string[] = [];
    const writer = await env.session("approval routing drift", {
      onQuery: (query) => {
        queries.push(query);
      },
    });
    const { s, planId } = await approvedPlanningTask(writer.db, "routing-drift", false);
    const opts = { taskId: s.taskId, planId, userId: s.userId };
    const preparation = await preparePlanApproval(writer.db, opts);
    expect(preparation.combineRelease).toBe(true);

    queries.length = 0;
    await approvePlanAndRelease(writer.db, opts, preparation);
    expect(queries.filter((query) => /^rollback\b/i.test(query))).toHaveLength(0);
    const [plan] = await writer.db.select().from(plans).where(eq(plans.id, planId));
    expect(plan?.approvalStatus).toBe("approved");
    expect((await committedRelease(s)).phase).toBe("execute");
    expect(
      await writer.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, s.taskId)),
    ).toHaveLength(1);
  });

  it("concurrent exact approval replay commits one release and one verdict", async () => {
    const first = await env.session("approval replay first");
    const second = await env.session("approval replay second");
    const { s, planId } = await approvedPlanningTask(first.db, "replay", false);
    const opts = { taskId: s.taskId, planId, userId: s.userId, commandId: ulid() };
    const held = gateBeforeCommit(first);
    const approval = approvePlanAndRelease(held.db, opts);
    const settled = Promise.allSettled([approval]);
    await held.entered;
    const replay = approvePlanAndRelease(second.db, opts);
    const replaySettled = Promise.allSettled([replay]);
    await env.waitUntilBlocked(second, { operation: replay });
    held.release();
    expect((await settled)[0].status).toBe("fulfilled");
    expect((await replaySettled)[0].status).toBe("fulfilled");
    expect((await committedRelease(s)).phase).toBe("execute");
    const rows = await first.db.select().from(events).where(eq(events.taskId, s.taskId));
    expect(rows.filter((e) => e.payload.type === "TaskExecutionStarted")).toHaveLength(1);
    expect(
      await first.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, s.taskId)),
    ).toHaveLength(1);
  });

  it("releases immediately and leaves its coordinator wake uncharged at runtime capacity", async () => {
    const writer = await env.session("approval full runtime");
    const { s, planId, runtimeId } = await approvedPlanningTask(writer.db, "full-runtime", false);
    await writer.db.update(runtimes).set({ maxAgents: 1 }).where(eq(runtimes.id, runtimeId));
    const blocker = await scaffoldTask(writer.db, {
      accountId: s.accountId,
      userId: s.userId,
      coordinatorState: "working",
      withWorker: false,
      withRuntime: { coordinatorRuntimeId: runtimeId },
    });
    await writer.db
      .update(agents)
      .set({ pid: 87, turnIncarnationId: crypto.randomUUID() })
      .where(eq(agents.id, blocker.coordinator.id));
    await writer.db
      .update(agents)
      .set({ state: "unknown", pid: null })
      .where(eq(agents.id, s.coordinator.id));
    await approvePlanAndRelease(writer.db, { taskId: s.taskId, planId, userId: s.userId });
    expect((await committedRelease(s)).phase).toBe("execute");
    const wake = (
      await writer.db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))
    ).find((e) => e.effectKind === "runtime_wake");
    if (!wake) throw new Error("approval wake missing");
    await runEffectSweep(writer.db, {
      runtimeId,
      effectIds: [wake.id],
      localSessions: [{ runtimeId, connectionId: "full-runtime", activeConnectionSeq: 1 }],
    });
    const [waiting] = await writer.db.select().from(taskEffects).where(eq(taskEffects.id, wake.id));
    expect(waiting).toMatchObject({ state: "pending", retryAttempts: 0 });
    expect(waiting?.capacityWaitingSince).not.toBeNull();
    expect(
      (await writer.db.select().from(agents).where(eq(agents.id, s.coordinator.id)))[0],
    ).toMatchObject({ state: "unknown", pid: null });
  });

  it("commits ordinary approval, execution release and verdict input atomically", async () => {
    const queries: string[] = [];
    const writer = await env.session("atomic browser approval", {
      onQuery: (sql) => {
        queries.push(sql);
      },
    });
    const { s, planId } = await approvedPlanningTask(writer.db, "atomic-approval", false);
    queries.length = 0;
    const gated = gateBeforeCommit(writer);
    const approval = approvePlanAndRelease(gated.db, {
      taskId: s.taskId,
      planId,
      userId: s.userId,
    });
    await gated.entered;
    try {
      const [plan] = await env.readCommitted<{ approval_status: string }>(
        "select approval_status from plans where id = $1",
        [planId],
      );
      expect(plan?.approval_status).toBe("pending");
      expect((await committedRelease(s)).phase).toBe("plan");
      expect(
        await env.readCommitted("select id from pending_agent_inputs where task_id = $1", [
          s.taskId,
        ]),
      ).toEqual([]);
    } finally {
      gated.release();
      await approval;
    }
    const firstCommit = queries.findIndex((sql) => /^commit\b/i.test(sql));
    expect(firstCommit).toBeGreaterThan(0);
    const ownerCommit = queries.slice(0, firstCommit + 1);
    expect(ownerCommit.filter((sql) => /^begin\b/i.test(sql))).toHaveLength(1);
    expect(ownerCommit.some((sql) => /^update "plans"/i.test(sql))).toBe(true);
    expect(ownerCommit.some((sql) => /^insert into "pending_agent_inputs"/i.test(sql))).toBe(true);
    expect(ownerCommit.some((sql) => /^insert into "events"/i.test(sql))).toBe(true);
    expect((await committedRelease(s)).phase).toBe("execute");
    expect(
      await writer.db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId)),
    ).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ effectKind: "approved_plan_release" })]),
    );
  });

  it("rolls back ordinary approval and release together on a precommit failure", async () => {
    const writer = await env.session("atomic approval rollback");
    const { s, planId } = await approvedPlanningTask(writer.db, "atomic-rollback", false);
    const before = await committedRelease(s);
    const failure = new Error("approval precommit failure");
    const failing = new Proxy(writer.db, {
      get(source, property, receiver): AppDb[keyof AppDb] {
        if (property !== "transaction")
          return Reflect.get(source, property, receiver) as AppDb[keyof AppDb];
        return <T>(body: Parameters<typeof source.transaction<T>>[0]) =>
          source.transaction(async (tx) => {
            await body(tx);
            throw failure;
          });
      },
    });
    await expect(
      approvePlanAndRelease(failing, { taskId: s.taskId, planId, userId: s.userId }),
    ).rejects.toBe(failure);
    expect(await committedRelease(s)).toEqual(before);
    expect(
      (await writer.db.select().from(plans).where(eq(plans.id, planId)))[0]?.approvalStatus,
    ).toBe("pending");
    expect(
      await writer.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, s.taskId)),
    ).toEqual([]);
  });

  it("a superseded authority release commits nothing and publishes nothing", async () => {
    const writer = await env.session("superseded release writer");
    const flipper = await env.session("superseded release takeover");
    const { s, runtimeId } = await approvedPlanningTask(writer.db, "superseded-connection");
    const before = await committedRelease(s);
    const sockets = observe(s);
    await releaseApprovedPlanAttempt(
      writer.db,
      {
        taskId: s.taskId,
        hooks: {
          // The takeover lands after the admission preflight, before the release commit.
          beforeReleaseTransaction: async () => {
            await flipper.db
              .update(runtimes)
              .set({ activeConnectionSeq: 2 })
              .where(eq(runtimes.id, runtimeId));
          },
        },
      },
      authorities.get(runtimeId),
    );
    await flushBackgroundWork();
    expect(await committedRelease(s)).toEqual(before);
    expect(before).toMatchObject({ phase: "plan", count: 5 });
    expect(sockets.ui.kinds).toEqual([]);
    expect(sockets.user.kinds).toEqual([]);
  });

  it("adopts a validation-settlement spawn committed after release preflight without a second start", async () => {
    const releaser = await env.session("release preflight before settlement");
    const settlement = await env.session("validation settlement producer");
    const { s, runtimeId, planId } = await approvedPlanningTask(releaser.db, "settlement-overlap");
    await releaser.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
    await releaser.db
      .update(agents)
      .set({ state: "unknown", pid: null })
      .where(eq(agents.id, s.coordinator.id));
    // Occupied runtime capacity keeps the real settlement start pending, without settling its owner.
    await releaser.db.update(runtimes).set({ maxAgents: 1 }).where(eq(runtimes.id, runtimeId));
    const occupied = await scaffoldTask(releaser.db, {
      accountId: s.accountId,
      userId: s.userId,
      withWorker: false,
      coordinatorState: "working",
    });
    await releaser.db
      .update(agents)
      .set({ runtimeId, pid: 4242 })
      .where(eq(agents.id, occupied.coordinator.id));
    const preflight = barrier();
    const resumeRelease = barrier();
    const release = releaseApprovedPlan(releaser.db, {
      taskId: s.taskId,
      hooks: {
        beforeReleaseTransaction: async () => {
          preflight.release();
          await resumeRelease.wait;
        },
      },
    });
    const releaseSettled = Promise.allSettled([release]);
    try {
      await preflight.wait;
      const round = await seedAutomaticPlanRound(settlement.db, s);
      await settleRoundIfTerminal(settlement.db, {
        validationId: round.validationId,
        status: "completed",
        summary: "PASS",
      });
      await flushBackgroundWork();
      const startsBefore = (
        await settlement.db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))
      ).filter(
        (effect) => effect.effectKind === "runtime_spawn" || effect.effectKind === "runtime_wake",
      );
      expect(startsBefore).toEqual([
        expect.objectContaining({ effectKind: "runtime_spawn", state: "pending" }),
      ]);
      const [agentBefore] = await settlement.db
        .select()
        .from(agents)
        .where(eq(agents.id, s.coordinator.id));
      const [committed] = await env.readCommitted<{
        phase: string;
        owners: number;
        notices: number;
      }>(
        `SELECT s.phase,
          (SELECT count(*)::int FROM task_effects WHERE task_id=s.task_id AND effect_kind='runtime_spawn' AND state='pending') AS owners,
          (SELECT count(*)::int FROM pending_agent_inputs WHERE task_id=s.task_id AND kind='validation_settlement') AS notices
         FROM task_states s WHERE s.task_id=$1`,
        [s.taskId],
      );
      expect(committed).toEqual({ phase: "plan", owners: 1, notices: 1 });
      resumeRelease.release();
      await release;
      await releaseApprovedPlan(releaser.db, { taskId: s.taskId });
      await flushBackgroundWork();
      const startsAfter = (
        await settlement.db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))
      ).filter(
        (effect) => effect.effectKind === "runtime_spawn" || effect.effectKind === "runtime_wake",
      );
      expect(startsAfter).toEqual(startsBefore);
      const [agentAfter] = await settlement.db
        .select()
        .from(agents)
        .where(eq(agents.id, s.coordinator.id));
      expect(agentAfter).toMatchObject({
        runtimeId: agentBefore?.runtimeId,
        executionGeneration: agentBefore?.executionGeneration,
        turnIncarnationId: agentBefore?.turnIncarnationId,
      });
      expect(await committedRelease(s)).toMatchObject({ phase: "execute", count: 0 });
      const inputs = await settlement.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, s.taskId));
      expect(inputs.filter((input) => input.kind === "plan_verdict")).toEqual([
        expect.objectContaining({ notificationId: `plan-approval:${planId}` }),
      ]);
      const lifecycle = await settlement.db
        .select()
        .from(events)
        .where(eq(events.taskId, s.taskId));
      expect(
        lifecycle.filter((event) => event.payload.type === "TaskExecutionStarted"),
      ).toHaveLength(1);
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter(
            ([, command]) =>
              command.type === "SpawnAgent" && command.agentId === String(s.coordinator.id),
          ),
      ).toHaveLength(0);
    } finally {
      resumeRelease.release();
      await releaseSettled;
    }
  });

  it("a takeover after the release commit does not suppress its publications", async () => {
    const writer = await env.session("taken-over release writer");
    const flipper = await env.session("post-commit takeover");
    const { s, runtimeId } = await approvedPlanningTask(writer.db, "taken-over-connection");
    const sockets = observe(s);
    // The takeover lands between the release COMMIT and its group's first publication.
    eventPublication.before = async () => {
      await flipper.db
        .update(runtimes)
        .set({ activeConnectionSeq: 2 })
        .where(eq(runtimes.id, runtimeId));
    };
    await releaseApprovedPlanAttempt(writer.db, { taskId: s.taskId }, authorities.get(runtimeId));
    expect(eventPublication.before).toBeUndefined();
    expect(await committedRelease(s)).toMatchObject({
      phase: "execute",
      count: 0,
      sameCommit: true,
    });
    expect(sockets.ui.kinds).toContain("event:SystemInput");
    expect(sockets.ui.kinds.filter((kind) => kind === "TaskEntityChanged")).toHaveLength(1);
    expect(sockets.user.kinds.filter((kind) => kind === "taskCardChanged")).toHaveLength(1);
    const [markers] = await env.readCommitted<{ n: number }>(
      "select count(*)::int as n from replica_publication_recoveries",
    );
    expect(markers?.n).toBe(0);
  });

  it("a held authority release resets the coordinator in its commit and publishes it as one group", async () => {
    const writer = await env.session("held release writer");
    const { s, runtimeId } = await approvedPlanningTask(writer.db, "held-connection");
    const before = await committedRelease(s);
    const sockets = observe(s);
    await releaseApprovedPlanAttempt(writer.db, { taskId: s.taskId }, authorities.get(runtimeId));
    const after = await committedRelease(s);
    expect(after).toMatchObject({ phase: "execute", count: 0, sameCommit: true });
    expect(after.events).toBeGreaterThan(before.events);
    // One entity frame and one card for the release commit, after its transcript.
    const entityFrames = sockets.ui.kinds.filter((kind) => kind === "TaskEntityChanged");
    expect(entityFrames).toHaveLength(1);
    expect(sockets.ui.kinds.at(-1)).toBe("TaskEntityChanged");
    expect(sockets.user.kinds.filter((kind) => kind === "taskCardChanged")).toHaveLength(1);
    const released = await writer.db.select().from(events).where(eq(events.taskId, s.taskId));
    expect(released.length).toBe(after.events);
  });

  it("drains approval exactly once through the release postcommit trigger, never before commit", async () => {
    const writer = await env.session("release writer");
    const dispatcher = await env.session("approval dispatcher");
    const s = await scaffoldTask(writer.db, {
      taskStatus: "planning",
      withWorker: false,
      coordinatorState: "working",
    });
    const { runtimeId } = await createTestRuntime(writer.db, {
      accountId: s.accountId,
    });
    await writer.db
      .update(runtimes)
      .set({
        status: "connected",
        activeConnectionId: "approval-connection",
        activeConnectionSeq: 1,
        connectionLeaseAt: new Date(),
      })
      .where(eq(runtimes.id, runtimeId));
    authorities.set(runtimeId, sessionAuthority(runtimeId, "approval-connection", 1));
    await writer.db
      .update(agents)
      .set({
        runtimeId,
        pid: 42,
        turnIncarnationId: crypto.randomUUID(),
      })
      .where(eq(agents.id, s.coordinator.id));
    const planId = ulid();
    await installExactCurrentPlanSnapshot(writer.db, { taskId: s.taskId, planId, content: "Plan" });
    await recordPlanApproval(writer.db, { taskId: s.taskId, planId, userId: s.userId });
    vi.mocked(sendRuntimeCommand).mockClear();
    await dispatchPendingInputsForAgent(dispatcher.db, s.coordinator.id);
    expect(vi.mocked(sendRuntimeCommand).mock.calls).toHaveLength(0);

    const gated = gateBeforeCommit(writer);
    const release = releaseApprovedPlan(gated.db, { taskId: s.taskId });
    await gated.entered;
    try {
      const [committed] = await env.readCommitted<{ phase: string; plan_gate: string }>(
        "select phase, plan_gate from task_states where task_id = $1",
        [s.taskId],
      );
      expect(committed).toEqual({ phase: "plan", plan_gate: "approved_release_pending" });
      // The empty precheck does not wait on an uncommitted INSERT. Its
      // committed view stays empty and must not dispatch the approval early.
      expect(await dispatchPendingInputsForAgent(dispatcher.db, s.coordinator.id)).toBe("empty");
      expect(
        await dispatcher.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, s.coordinator.id)),
      ).toEqual([]);
      expect(vi.mocked(sendRuntimeCommand).mock.calls).toHaveLength(0);
    } finally {
      gated.release();
      await release;
    }
    // Exercise runAfterCommit from releaseApprovedPlan, without a manual drain.
    await flushBackgroundWork();
    expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command)).toEqual([
      expect.objectContaining({ type: "SendInput", text: "Plan approved by user." }),
    ]);
    const pending = await dispatcher.db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, s.coordinator.id));
    expect(pending).toHaveLength(1);
    expect(pending[0]?.deliveryAttemptId).not.toBeNull();
    const [state] = await dispatcher.db
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, s.taskId));
    expect(state?.phase).toBe("execute");
  });
});
