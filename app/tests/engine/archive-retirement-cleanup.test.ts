import { fixtureCodePin } from "../helpers/fixtures";
import { updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
/* eslint-disable @typescript-eslint/no-restricted-types -- mutation fences pass transaction handles through the AppDb callback contract. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { formatTaskRef } from "@/lib/unc-ref";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  events,
  taskEffects,
  taskStates,
  tasks,
  runtimes,
  schedulerServiceWakeups,
} from "@/server/db/schema";
import { assertRuntimeIoOutsideTransaction } from "@/server/db/transaction-scope";
import { mcpCancelGoalChild } from "@/server/engine/goal-tools";
import { CommandAckRejectedError, sendRuntimeCommand } from "@/server/runtime/commands";
import { registerStubRuntimeSocket } from "@/server/runtime/connection";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { MAX_EFFECT_INTENTS } from "@/server/task-state/inert-input";
import {
  deferredPostCommitWork,
  type DeferredPostCommitWork,
} from "@/server/task-state/effects/deferred-dispatch";
import { recheckEffectExecution } from "@/server/task-state/effects/pre-execution";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { runRuntimeServicePass } from "@/server/scheduler/runtime-service-pass";
import { claimDueWakeups, completeWakeup } from "@/server/scheduler/wakeups";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask, buildMcpSession } from "../helpers/fixtures";
import { createTestRuntime, connectTestRuntime } from "../helpers/runtime-fixtures";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import { EFFECT_INTENT_SPECS } from "@/server/task-state/effects/intents";
import { effectRetryClock } from "../helpers/effect-retry-clock";

const runtime = vi.hoisted(() => ({ connected: true }));
vi.mock("@/server/runtime/connection", async (original) => ({
  ...(await original<typeof import("@/server/runtime/connection")>()),
  isRuntimeConnected: vi.fn(() => runtime.connected),
}));
vi.mock("@/server/runtime/commands", async (original) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return {
    ...(await original<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(),
  };
});

let database: Awaited<ReturnType<typeof createTestDatabase>>;
beforeEach(async () => {
  database = await createTestDatabase();
  runtime.connected = true;
  vi.stubEnv("WORKTREE_SWEEP_DISABLED", "true");
  vi.mocked(sendRuntimeCommand)
    .mockReset()
    .mockImplementation(async (...args) => {
      assertRuntimeIoOutsideTransaction(args[1].type);
      return acceptRuntimeCommand(...args);
    });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await destroyTestDatabase(database.pglite);
});

async function fixture(options: { path?: string; live?: boolean; owners?: number } = {}) {
  const { db } = database;
  const s = await scaffoldTask(db, {
    withWorker: false,
    taskStatus: "running",
    coordinatorState: "working",
  });
  await updateTaskPolicy(db, s.taskId, { kind: "goal" });
  await db.update(taskStates).set({ phase: "execute" }).where(eq(taskStates.taskId, s.taskId));

  const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
  registerStubRuntimeSocket(runtimeId);
  // Cleanup runs the real exact-owner callbacks through a short local fence.
  const connection = await import("@/server/runtime/connection");
  vi.spyOn(connection, "authorityForRuntime").mockImplementation((id) => ({
    runtimeId: id,
    connectionId: "archive-test",
    activeConnectionSeq: 1,
    assertHeld: () => Promise.resolve(),
    runFenced: (root, body) => root.transaction(body),
  }));
  const runtimeSession = await connectTestRuntime(db, runtimeId);
  const childId = ulid();
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy({
      id: childId,
      projectId: s.projectId,
      number: 2,
      kind: "regular",
      ...(await fixtureCodePin(db, s.projectId)),
      deliveryCode: "required",
      resultRequirement: "required",
      workflowId: s.workflowId,
      goalTaskId: s.taskId,
      parentTaskId: s.taskId,
      relatedTaskId: s.taskId,
      slug: "failed-child",
      title: "Failed child",
      content: "child",
      requirePlanApproval: false,
      createdBy: s.userId,
    }),
    commandId: `test:child:${childId}`,
    ingress: "mcp_agent",
    receipt: { scope: "project", scopeId: s.projectId },
  });
  await installLegacyTaskStatusPreset(db, childId, "failed");
  const live = options.live ?? true;
  const owners = [];
  for (let index = 0; index < (options.owners ?? 1); index++) {
    const [owner] = await db
      .insert(agents)
      .values({
        taskId: childId,
        roleId: s.coordinatorRoleId,
        runtimeId,
        state: live ? "working" : "unknown",
        pid: live ? 111 + index : null,
        executionGeneration: 3,
        turnIncarnationId: crypto.randomUUID(),
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: options.path ?? `/child/${index}`,
        branchName: "child",
        wireName: `owner_${index}`,
        instanceIndex: index + 1,
      })
      .returning();
    if (!owner) throw new Error("missing owner");
    if (live) await seedAgentLifecycleProjection(db, owner.id);
    owners.push(owner);
  }
  const session = buildMcpSession(s, "coordinator", {
    taskKind: "goal",
    isGoalie: true,
    scopeTaskId: s.taskId,
  });
  const command = { commandId: `test:retire:${childId}` };
  const queued: DeferredPostCommitWork[] = [];
  const cancel = (rollback = false) =>
    deferredPostCommitWork.run(queued, () =>
      db.transaction(async (tx) => {
        const result = await mcpCancelGoalChild(
          tx as unknown as AppDb,
          session,
          { task_id: formatTaskRef(s.projectSlug, 2) },
          command,
        );
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
        if (rollback) throw new Error("abort retirement");
        return result;
      }),
    );
  const effects = () =>
    db
      .select()
      .from(taskEffects)
      .where(and(eq(taskEffects.taskId, childId), eq(taskEffects.effectKind, "worktree_cleanup")));
  const runService = async () => {
    const [demand] = await db
      .select()
      .from(schedulerServiceWakeups)
      .where(eq(schedulerServiceWakeups.runtimeId, runtimeId));
    if (!demand) throw new Error("missing durable service demand");
    const now = new Date(
      Math.max(
        (
          await effectRetryClock(db, { effectIds: (await effects()).map((effect) => effect.id) })
        ).getTime(),
        demand.retryNotBefore?.getTime() ?? 0,
        demand.dueAt?.getTime() ?? 0,
      ),
    );
    await db.update(runtimes).set({ connectionLeaseAt: now }).where(eq(runtimes.id, runtimeId));
    const [wake] = await claimDueWakeups(db, {
      lane: "service",
      localSessions: [runtimeSession],
      limit: 1,
      now,
    });
    if (!wake) throw new Error("missing service wakeup lease");
    const result = await runRuntimeServicePass(wake, { db, now: () => now });
    expect(
      await completeWakeup(db, runtimeId, wake.leaseToken, {
        ...result,
        lane: "service",
        failed: false,
        now,
      }),
    ).toBe(true);
  };
  const runDeferred = async () => {
    await queued[0]?.run(db);
    // Normal eager handoffs must leave cleanup to its own durable lane.
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    await runService();
  };
  return {
    db,
    s,
    session,
    runtimeId,
    childId,
    owners,
    command,
    queued,
    cancel,
    effects,
    runService,
    runDeferred,
  };
}

async function armed(options: Parameters<typeof fixture>[0] = {}) {
  const f = await fixture(options);
  await f.cancel();
  const [effect] = await f.effects();
  if (!effect) throw new Error("retirement effect missing");
  return { ...f, effect };
}

describe("archive-retirement cleanup certification", () => {
  it("accepts the producer origin and freezes the pre-retirement live owner", async () => {
    const f = await armed();
    expect(await recheckEffectExecution(f.db, f.effect)).toEqual({ outcome: "approved" });
    expect(f.effect.originKey).toBe(`archive_retirement:${f.command.commandId}:${f.owners[0]?.id}`);
    expect(f.effect.payload).toMatchObject({
      runtimeId: f.runtimeId,
      executionGeneration: 3,
      archiveRetirement: { goalTaskId: f.s.taskId, commandId: f.command.commandId, mustStop: true },
    });
    expect(f.queued).toHaveLength(1);
    await f.runDeferred();
    const stop = vi.mocked(sendRuntimeCommand).mock.calls.find(([, c]) => c.type === "StopAgent");
    expect(stop?.[1]).toMatchObject({
      type: "StopAgent",
      keepWorktree: false,
      expectedExecutionGeneration: 3,
      expectedSpawnIncarnationId: f.owners[0]?.turnIncarnationId,
    });
    expect((await f.effects())[0]?.state).toBe("succeeded");
  });

  it.each([
    "origin command",
    "origin target",
    "target spelling",
    "cycle",
    "missing payload",
    "payload command",
    "goal",
    "retiredAt",
    "not archived",
    "not closed",
    "not error",
    "stop reason",
    "stop time",
    "missing fact",
    "fact child",
    "fact disposition",
    "wrong kind",
  ] as const)("rejects a mismatched %s", async (mismatch) => {
    const f = await armed();
    let effect = { ...f.effect };
    const payload = EFFECT_INTENT_SPECS.worktree_cleanup.payloadSchema.parse(effect.payload);
    const retirement = payload.archiveRetirement;
    if (!retirement) throw new Error("retirement missing");
    if (mismatch === "origin command") effect.originKey += ":other";
    if (mismatch === "origin target")
      effect.originKey = `archive_retirement:${f.command.commandId}:999`;
    if (mismatch === "target spelling") effect.target = `0${effect.target}`;
    if (mismatch === "cycle") effect.originCycle += 1;
    if (mismatch === "missing payload") {
      effect.payload = {
        worktreePath: payload.worktreePath,
        runtimeId: payload.runtimeId,
        executionGeneration: payload.executionGeneration,
        spawnIncarnationId: payload.spawnIncarnationId,
      };
    }
    if (mismatch === "payload command")
      effect.payload = { ...payload, archiveRetirement: { ...retirement, commandId: "other" } };
    if (mismatch === "goal")
      effect.payload = { ...payload, archiveRetirement: { ...retirement, goalTaskId: f.childId } };
    if (mismatch === "retiredAt")
      effect.payload = {
        ...payload,
        archiveRetirement: { ...retirement, retiredAt: new Date(0).toISOString() },
      };
    if (mismatch === "not archived")
      await f.db.update(tasks).set({ errorArchivedAt: null }).where(eq(tasks.id, f.childId));
    if (mismatch === "not closed")
      await f.db
        .update(taskStates)
        .set({ phase: "execute", outcome: null, closureCause: null, finishedAt: null })
        .where(eq(taskStates.taskId, f.childId));
    if (mismatch === "not error")
      await f.db
        .update(taskStates)
        .set({ outcome: "success" })
        .where(eq(taskStates.taskId, f.childId));
    if (mismatch === "stop reason")
      await f.db
        .update(agents)
        .set({ stopReason: "user" })
        .where(eq(agents.id, Number(effect.target)));
    if (mismatch === "stop time")
      await f.db
        .update(agents)
        .set({ intentionalStopAt: new Date(0) })
        .where(eq(agents.id, Number(effect.target)));
    if (mismatch === "missing fact")
      await f.db
        .update(events)
        .set({ dedupeKey: `unrelated:${f.command.commandId}` })
        .where(eq(events.dedupeKey, `goal-child-cancel:${f.command.commandId}`));
    if (mismatch === "fact child" || mismatch === "fact disposition") {
      const [fact] = await f.db
        .select()
        .from(events)
        .where(eq(events.dedupeKey, `goal-child-cancel:${f.command.commandId}`));
      if (!fact || typeof fact.payload !== "object") throw new Error("fact missing");
      await f.db
        .update(events)
        .set({
          payload: {
            ...fact.payload,
            ...(mismatch === "fact child"
              ? { childTaskId: f.s.taskId }
              : { disposition: "cancelled" }),
          },
        })
        .where(eq(events.id, fact.id));
    }
    if (mismatch === "wrong kind") effect = { ...effect, effectKind: "db_repair" };
    expect((await recheckEffectExecution(f.db, effect)).outcome).toBe("rejected");
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });

  it("requires archive provenance for an archive payload", async () => {
    const f = await armed();
    expect(
      (await recheckEffectExecution(f.db, { ...f.effect, originKey: `projection:${f.childId}:1` }))
        .outcome,
    ).toBe("rejected");
  });
});

describe("archive-retirement durable execution", () => {
  it("stops an empty-path live owner even after retirement projects unknown", async () => {
    const f = await armed({ path: "" });
    await f.runDeferred();
    expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, c]) => c.type)).toContain("StopAgent");
    expect((await f.effects())[0]?.state).toBe("succeeded");
  });

  it("does not arm a stopped empty-path owner", async () => {
    const f = await fixture({ path: "", live: false });
    await f.cancel();
    expect(await f.effects()).toEqual([]);
    expect(f.queued).toEqual([]);
  });

  it.each(["generation", "incarnation", "path", "deleted"] as const)(
    "classifies a %s owner change without touching its replacement",
    async (changed) => {
      const f = await armed({ live: false });
      const owner = f.owners[0];
      if (!owner) throw new Error("owner missing");
      if (changed === "deleted") await f.db.delete(agents).where(eq(agents.id, owner.id));
      else
        await f.db
          .update(agents)
          .set(
            changed === "generation"
              ? { executionGeneration: 4 }
              : changed === "incarnation"
                ? { turnIncarnationId: crypto.randomUUID() }
                : { worktreePath: "/replacement" },
          )
          .where(eq(agents.id, owner.id));
      expect(await recheckEffectExecution(f.db, f.effect)).toEqual({ outcome: "approved" });
      await f.runDeferred();
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      const [effect] = await f.effects();
      expect(effect?.state).toBe("dead");
      expect(effect?.lastError).toMatch(
        changed === "deleted" ? /source_agent_record_missing/ : /source_cleanup_owner_changed/,
      );
    },
  );

  it("retains an offline owner and retries when its runtime reconnects", async () => {
    const f = await armed();
    runtime.connected = false;
    await f.runDeferred();
    expect((await f.effects())[0]?.state).toBe("pending");
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    const [owner] = await f.db
      .select()
      .from(agents)
      .where(eq(agents.id, Number(f.effect.target)));
    expect(owner?.worktreePath).toBe(f.owners[0]?.worktreePath);
    runtime.connected = true;
    await f.runService();
    expect((await f.effects())[0]?.state).toBe("succeeded");
    expect(vi.mocked(sendRuntimeCommand).mock.calls[0]?.[1].type).toBe("StopAgent");
  });

  it("retries a timed-out stop with the same command identity", async () => {
    const f = await armed();
    vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(new Error("ACK timeout"));
    await f.runDeferred();
    expect((await f.effects())[0]?.state).toBe("pending");
    const first = vi.mocked(sendRuntimeCommand).mock.calls[0];
    await f.runService();
    const second = vi.mocked(sendRuntimeCommand).mock.calls[1];
    expect(first?.[1].type).toBe("StopAgent");
    expect(second?.[1]).toEqual(first?.[1]);
    expect(second?.[4]).toBe(first?.[4]);
    expect((await f.effects())[0]?.state).toBe("succeeded");
  });

  it("ends dead with the runtime's diagnostic when the tree cannot be reclaimed", async () => {
    const f = await armed({ live: false });
    const denial =
      'unlink ".s.PGSQL.5432.lock" denied: containing directory is uid 999 gid 1000 mode 1775';
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      if (args[1].type === "RemoveWorktree") {
        throw new CommandAckRejectedError("remove", denial, "cleanup_permission_denied");
      }
      return acceptRuntimeCommand(...args);
    });
    await f.runDeferred();
    const [effect] = await f.effects();
    expect(effect?.state).toBe("dead");
    expect(effect?.lastError).toMatch(/^cleanup_permission_denied: .*uid 999 gid 1000 mode 1775/);
    const sent = vi.mocked(sendRuntimeCommand).mock.calls.length;
    await runEffectSweep(f.db, {
      effectIds: [f.effect.id],
      now: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });
    expect(vi.mocked(sendRuntimeCommand).mock.calls).toHaveLength(sent);
    const [owner] = await f.db
      .select()
      .from(agents)
      .where(eq(agents.id, Number(f.effect.target)));
    expect(owner?.worktreePath).toBe(f.owners[0]?.worktreePath);
  });

  it("replaying one command leaves one fact and one cleanup effect", async () => {
    const f = await armed();
    await f.cancel();
    expect(await f.effects()).toHaveLength(1);
    expect(
      await f.db
        .select()
        .from(events)
        .where(eq(events.dedupeKey, `goal-child-cancel:${f.command.commandId}`)),
    ).toHaveLength(1);
  });

  it("rolls back retirement, lifecycle changes and effects with the outer transaction", async () => {
    const f = await fixture();
    await expect(f.cancel(true)).rejects.toThrow("abort retirement");
    expect(await f.effects()).toEqual([]);
    const [child] = await f.db.select().from(tasks).where(eq(tasks.id, f.childId));
    const [owner] = await f.db
      .select()
      .from(agents)
      .where(eq(agents.id, f.owners[0]?.id ?? -1));
    expect(child?.errorArchivedAt).toBeNull();
    expect(owner?.state).toBe("working");
    expect(owner?.stopReason).toBeNull();
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });

  it("arms every owner beyond the per-transition intent limit", async () => {
    const f = await fixture({ live: false, owners: MAX_EFFECT_INTENTS + 1 });
    await f.cancel();
    const effects = await f.effects();
    expect(effects).toHaveLength(MAX_EFFECT_INTENTS + 1);
    expect(new Set(effects.map((effect) => effect.target)).size).toBe(MAX_EFFECT_INTENTS + 1);
  });
});
