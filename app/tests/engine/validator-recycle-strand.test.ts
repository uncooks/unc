import { mockFixtureGitProbe } from "../helpers/verified-git-execution";
import { flushBackgroundWork } from "@/server/engine/background";
/**
 * A validator recycle arming whose `runtime_stop` died without confirming.
 *
 * `validator_recycle_token` set with `validator_recycle_stop_confirmed_at` NULL
 * refuses every spawn of that agent, and only the stop's confirmation clears
 * it. The incident: the runtime rejected the stop with `unknown agent`, the
 * effect compensated, and the validator became unspawnable while its plan
 * validation sat `running` forever.
 *
 * Two defences are covered here. The rejection that means "the process is
 * already gone" now confirms, and whatever else leaves an arming without an
 * owner is resolved by `sweepStrandedValidatorRecycleArmings`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import type { SessionAuthority } from "@/server/runtime/session-authority";
import type { RuntimeCommandBody } from "@/server/runtime/protocol";

const runtimeMocks = await vi.hoisted(async () => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return {
    authority: null as SessionAuthority | null,
    sendRuntimeCommand: checkedRuntimeCommandMock(),
  };
});

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });
import * as connection from "@/server/runtime/connection";
import * as commands from "@/server/runtime/commands";
import { checkedSpyOn } from "../helpers/runtime-command-mocks";

import {
  agents,
  projects,
  roles,
  runtimes,
  taskEffects,
  tasks,
  todos,
  validations,
} from "@/server/db/schema";
import { CommandAckRejectedError } from "@/server/runtime/commands";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { markRuntimeReady, resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { deliverOrQueueToAgent } from "@/server/engine/delivery";
import { respawnAgent, resumeInterruptedAgents } from "@/server/engine/lifecycle";
import { maybeRecycleValidator } from "@/server/engine/validator-session-lifecycle";
import {
  MAX_VALIDATOR_RECYCLE_STOP_ATTEMPTS,
  STRANDED_AGENT_GRACE_MS,
  sweepStrandedValidatorRecycleArmings,
} from "@/server/engine/stranded-agents";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { acceptRuntimeCommand, runSendBoundary } from "../helpers/runtime-command-mocks";
import { seedValidationFinding } from "../helpers/validation-v2-schema";

beforeEach(async () => {
  await mockFixtureGitProbe();
  vi.mocked(connection.authorityForRuntime).mockImplementation(() => runtimeMocks.authority);
  vi.mocked(connection.isRuntimeConnected).mockReturnValue(true);
  vi.mocked(connection.runtimeHasCapability).mockReturnValue(true);
  checkedSpyOn(commands, "sendRuntimeCommand").mockImplementation(runtimeMocks.sendRuntimeCommand);
  resetRuntimeConnectionsForTests();
  process.env.VITEST = "true";
  process.env.MCP_SESSION_JWT_SECRET = "test-mcp-jwt-secret-min-16-chars!!";
  process.env.UNC_PUBLIC_URL = "http://127.0.0.1:3000";
  runtimeMocks.authority = null;
  runtimeMocks.sendRuntimeCommand.mockReset();
  runtimeMocks.sendRuntimeCommand.mockImplementation(acceptRuntimeCommand);
});

/** A validator with an armed recycle: token installed, one pending stop. */
async function armRecycle(db: TestDb, options: { openFinding?: boolean; goal?: boolean } = {}) {
  const scaffold = await scaffoldTask(db, {
    freezeGitExecution: true,
    taskStatus: "running",
    workerState: "idle",
    taskNumber: Math.floor(Math.random() * 1_000_000) + 1,
    taskSlug: `recycle-strand-${ulid().slice(-10).toLowerCase()}`,
  });
  const worker = scaffold.worker;
  if (!worker) throw new Error("missing validator worker");
  await db.update(roles).set({ isValidator: true }).where(eq(roles.id, scaffold.workerRoleId));
  await db
    .update(projects)
    .set({ validatorMaxTodos: 0 })
    .where(eq(projects.id, scaffold.projectId));
  const runtime = await createTestRuntime(db, {
    accountId: scaffold.accountId,
  });
  const connectionId = crypto.randomUUID();
  runtimeMocks.authority = sessionAuthority(runtime.runtimeId, connectionId, 1);
  await db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: connectionId,
      activeConnectionSeq: 1,
      connectionLeaseAt: new Date(),
    })
    .where(eq(runtimes.id, runtime.runtimeId));
  markRuntimeReady(runtime.runtimeId, connectionId, 1);
  await db.update(tasks).set({ runtimeId: runtime.runtimeId }).where(eq(tasks.id, scaffold.taskId));
  if (options.goal) {
    // A goal-owned validator: its tree is retired by its own recycle, so the
    // project needs a command for the clean to have anything to run.
    await db.update(tasks).set({ kind: "goal" }).where(eq(tasks.id, scaffold.taskId));
    await db
      .update(projects)
      .set({ cleanupCommand: "cargo clean" })
      .where(eq(projects.id, scaffold.projectId));
  }
  await db
    .update(agents)
    .set({
      runtimeId: runtime.runtimeId,
      worktreePath: `/worktrees/repo/${String(worker.id)}`,
      executionGeneration: 7,
      turnIncarnationId: crypto.randomUUID(),
      pid: 1234,
      sessionId: "validator-session",
      promptSnapshot: "validator prompt",
      promptSnapshotFingerprint: {
        version: 1,
        audience: "validator",
        agentConfig: { type: "claude", model: "opus", effort: null },
      },
    })
    .where(eq(agents.id, worker.id));
  let findingId: string | null = null;
  if (options.openFinding) {
    const validationId = ulid();
    await db.insert(validations).values({
      id: validationId,
      projectId: scaffold.projectId,
      number: Math.floor(Math.random() * 1_000_000) + 1,
      taskId: scaffold.taskId,
      kind: "result",
      status: "completed",
      validatorAgentId: worker.id,
      purpose: "fresh",
      completedAt: new Date(),
    });
    findingId = (
      await seedValidationFinding(db, scaffold, {
        validationId,
        severity: "MAJOR",
        title: "Retain validator context",
      })
    ).findingId;
  }
  await db.insert(todos).values({
    id: ulid(),
    taskId: scaffold.taskId,
    seq: 1,
    content: "completed validator work",
    kind: "assignment",
    targetType: "agent",
    targetAgentId: worker.id,
    completed: true,
    completedAt: new Date(),
  });
  await maybeRecycleValidator(db, String(worker.id));
  const [effect] = await db
    .select()
    .from(taskEffects)
    .where(eq(taskEffects.taskId, scaffold.taskId));
  if (!effect) throw new Error("recycle stop was not armed");
  const token = `validator:${String(worker.id)}:recycle:7`;
  expect(effect.payload).toMatchObject({ validatorRecycleToken: token });
  return { scaffold, worker, runtimeId: runtime.runtimeId, effect, token, findingId };
}

/** The shape the incident left behind: an arming with nobody to confirm it. */
async function killStop(db: TestDb, effectId: string) {
  await db
    .update(taskEffects)
    .set({ state: "dead", lastError: "Command rejected: unknown agent", leaseToken: null })
    .where(eq(taskEffects.id, effectId));
}

const cleanSends = () =>
  runtimeMocks.sendRuntimeCommand.mock.calls.filter(
    ([, command]) => command.type === "CleanWorktree",
  );

async function stops(db: TestDb, taskId: string) {
  return db
    .select()
    .from(taskEffects)
    .where(and(eq(taskEffects.taskId, taskId), eq(taskEffects.effectKind, "runtime_stop")));
}

async function confirmRecycle(db: TestDb, effectId: string) {
  const result = await runEffectSweep(db, { effectIds: [effectId], limit: 1 });
  if (result.completed !== 1) {
    const [effect] = await db.select().from(taskEffects).where(eq(taskEffects.id, effectId));
    throw new Error(
      `recycle confirmation failed: ${JSON.stringify(result)} ${effect?.lastError ?? ""}`,
    );
  }
}

describe("validator session retention", () => {
  it("keeps the session through a confirmed recycle and anchors the recycle count", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { worker, scaffold, effect } = await armRecycle(db, { openFinding: true });

      const [armed] = await db.select().from(agents).where(eq(agents.id, worker.id));
      expect(armed).toMatchObject({
        sessionId: "validator-session",
        sessionProvisional: false,
        promptSnapshot: "validator prompt",
        recycleCompletedTodoAnchor: 1,
      });

      await confirmRecycle(db, effect.id);
      const [recycled] = await db.select().from(agents).where(eq(agents.id, worker.id));
      expect(recycled).toMatchObject({
        executionGeneration: 8,
        state: "unknown",
        pid: null,
        sessionId: "validator-session",
        promptSnapshot: "validator prompt",
        recycleCompletedTodoAnchor: 1,
      });

      await maybeRecycleValidator(db, String(worker.id));
      expect(await stops(db, scaffold.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("cleans a goal validator's tree when its recycle confirms on an open task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { worker, effect } = await armRecycle(db, { goal: true });
      expect(cleanSends()).toHaveLength(0);

      await confirmRecycle(db, effect.id);

      const [row] = await db.select().from(agents).where(eq(agents.id, worker.id));
      expect(row).toMatchObject({ state: "unknown", sessionId: "validator-session" });
      expect(row?.workspaceCleanedAt).not.toBeNull();
      expect(cleanSends()).toHaveLength(1);
      expect(cleanSends()[0]?.[1]).toMatchObject({
        type: "CleanWorktree",
        worktreePath: `/worktrees/repo/${String(worker.id)}`,
        expectedAgentId: String(worker.id),
        expectedExecutionGeneration: 8,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("cleans a regular task's recycled validator tree, even with an open finding", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { worker, scaffold, effect } = await armRecycle(db, { openFinding: true });
      await db
        .update(projects)
        .set({ cleanupCommand: "cargo clean" })
        .where(eq(projects.id, scaffold.projectId));

      await confirmRecycle(db, effect.id);

      expect(cleanSends()).toHaveLength(1);
      expect(cleanSends()[0]?.[1]).toMatchObject({
        type: "CleanWorktree",
        worktreePath: `/worktrees/repo/${String(worker.id)}`,
        command: "cargo clean",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not auto-resume a recycled validator that kept its session", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { effect, runtimeId } = await armRecycle(db, { openFinding: true });
      await confirmRecycle(db, effect.id);
      runtimeMocks.sendRuntimeCommand.mockClear();

      await resumeInterruptedAgents(db, { runtimeId });

      expect(runtimeMocks.sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("auto-resumes a recycled validator a later spawn brought back", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { worker, effect, runtimeId } = await armRecycle(db, { openFinding: true });
      await confirmRecycle(db, effect.id);
      const [recycled] = await db.select().from(agents).where(eq(agents.id, worker.id));
      const confirmedAt = recycled?.validatorRecycleStopConfirmedAt;
      if (!confirmedAt) throw new Error("recycle was not confirmed");
      await db
        .update(agents)
        .set({ lastSpawnAt: new Date(confirmedAt.getTime() + 1_000) })
        .where(eq(agents.id, worker.id));
      runtimeMocks.sendRuntimeCommand.mockClear();

      await resumeInterruptedAgents(db, { runtimeId });
      await flushBackgroundWork();

      const spawn = runtimeMocks.sendRuntimeCommand.mock.calls
        .map((call) => call[1])
        .find((command) => command.type === "SpawnAgent");
      expect(spawn).toMatchObject({ type: "SpawnAgent", sessionId: "validator-session" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("wakes a recycled validator for queued delivery with its retained session", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { worker, scaffold, effect } = await armRecycle(db, { openFinding: true });
      await confirmRecycle(db, effect.id);
      runtimeMocks.sendRuntimeCommand.mockClear();

      await expect(
        deliverOrQueueToAgent(db, {
          taskId: scaffold.taskId,
          targetAgentId: worker.id,
          payload: "Re-verify your finding on the new attempt.",
          interruptAfterInput: false,
          kind: "review_notice",
        }),
      ).resolves.toEqual({ outcome: "queued" });

      // Delivery hands its committed wake owner to background dispatch.
      await flushBackgroundWork();
      const spawn = runtimeMocks.sendRuntimeCommand.mock.calls
        .map((call) => call[1])
        .find((command) => command.type === "SpawnAgent");
      expect(spawn).toMatchObject({ type: "SpawnAgent", sessionId: "validator-session" });
      const [waking] = await db.select().from(agents).where(eq(agents.id, worker.id));
      expect(waking?.sessionId).toBe("validator-session");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("stranded validator recycle armings", () => {
  it("re-arms the stop against the row's current owner", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { worker, scaffold, effect, token } = await armRecycle(db);
      await killStop(db, effect.id);

      const swept = await sweepStrandedValidatorRecycleArmings(db);

      expect(swept.rearmedAgentIds).toEqual([worker.id]);
      const rows = await stops(db, scaffold.taskId);
      const replacement = rows.find((row) => row.id !== effect.id);
      expect(rows).toHaveLength(2);
      expect(replacement).toMatchObject({
        effectKind: "runtime_stop",
        state: "pending",
        agentId: String(worker.id),
        executionGeneration: 7,
        payload: { reason: "validator recycle", validatorRecycleToken: token },
      });
      // The row is untouched: a re-armed stop is still a stop, not a verdict.
      const [row] = await db.select().from(agents).where(eq(agents.id, worker.id));
      expect(row?.validatorRecycleStopConfirmedAt).toBeNull();
      expect(row?.executionGeneration).toBe(7);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves an arming alone while a live stop still owns it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { scaffold } = await armRecycle(db);

      const swept = await sweepStrandedValidatorRecycleArmings(db);

      expect(swept).toMatchObject({
        rearmedAgentIds: [],
        clearedAgentIds: [],
        confirmedAgentIds: [],
      });
      expect(await stops(db, scaffold.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("drops an arming whose generation already moved past it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { worker, effect } = await armRecycle(db);
      await killStop(db, effect.id);
      // Whatever advanced the generation — an execution-repo invalidation, in
      // the case that put this branch here — already fenced the doomed
      // incarnation, which is all the arming was holding the line for.
      await db.update(agents).set({ executionGeneration: 8 }).where(eq(agents.id, worker.id));

      const swept = await sweepStrandedValidatorRecycleArmings(db);

      expect(swept.clearedAgentIds).toEqual([worker.id]);
      const [row] = await db.select().from(agents).where(eq(agents.id, worker.id));
      expect(row?.validatorRecycleToken).toBeNull();
      expect(row?.validatorRecycleStopConfirmedAt).toBeNull();
      expect(row?.executionGeneration).toBe(8);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("declares the stop over when the row names no process to stop", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { worker, effect } = await armRecycle(db);
      await killStop(db, effect.id);
      // No incarnation is no process identity: there is nothing in the world
      // this row could still be asking a runtime to kill.
      await db.update(agents).set({ turnIncarnationId: null }).where(eq(agents.id, worker.id));

      const swept = await sweepStrandedValidatorRecycleArmings(db);

      expect(swept.confirmedAgentIds).toEqual([worker.id]);
      const [row] = await db.select().from(agents).where(eq(agents.id, worker.id));
      expect(row?.validatorRecycleStopConfirmedAt).not.toBeNull();
      expect(row?.executionGeneration).toBe(8);
      expect(row).toMatchObject({ state: "unknown", pid: null, sessionId: "validator-session" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("cleans a goal validator's tree when the sweep declares its stop over", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { worker, effect } = await armRecycle(db, { goal: true });
      await killStop(db, effect.id);
      await db.update(agents).set({ turnIncarnationId: null }).where(eq(agents.id, worker.id));

      const swept = await sweepStrandedValidatorRecycleArmings(db);

      expect(swept.confirmedAgentIds).toEqual([worker.id]);
      expect(cleanSends()).toHaveLength(1);
      const [row] = await db.select().from(agents).where(eq(agents.id, worker.id));
      expect(row?.workspaceCleanedAt).not.toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps re-arming while the runtime is disconnected rather than inventing an exit", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { worker, effect, runtimeId } = await armRecycle(db);
      await killStop(db, effect.id);
      // A socket drop does not stop the engine or its agents. The re-armed stop
      // waits `pending` for the runtime to come back, and owns the row while it
      // does, so nothing else here may decide the arming.
      await db.update(runtimes).set({ status: "disconnected" }).where(eq(runtimes.id, runtimeId));

      expect(await sweepStrandedValidatorRecycleArmings(db)).toMatchObject({
        rearmedAgentIds: [worker.id],
        confirmedAgentIds: [],
        retiredAgentIds: [],
      });
      const [row] = await db.select().from(agents).where(eq(agents.id, worker.id));
      expect(row?.validatorRecycleStopConfirmedAt).toBeNull();
      expect(row?.executionGeneration).toBe(7);

      expect(await sweepStrandedValidatorRecycleArmings(db)).toMatchObject({
        rearmedAgentIds: [],
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("buries a validator whose runtime refuses every stop", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { worker, scaffold, effect } = await armRecycle(db);
      // A rejection that is not `unknown agent` means the runtime holds an
      // owner this row cannot name. Drive the sweep until it runs out of
      // attempts, killing each replacement the way that rejection does.
      await killStop(db, effect.id);
      // An open assignment, added after the arming because an open todo vetoes
      // the recycle itself. This is what the task is waiting on.
      const assignmentId = ulid();
      await db.insert(todos).values({
        id: assignmentId,
        taskId: scaffold.taskId,
        seq: 2,
        content: "validate the plan",
        kind: "assignment",
        targetType: "agent",
        targetAgentId: worker.id,
        completed: false,
      });
      for (let attempt = 1; attempt < MAX_VALIDATOR_RECYCLE_STOP_ATTEMPTS; attempt += 1) {
        expect(await sweepStrandedValidatorRecycleArmings(db)).toMatchObject({
          rearmedAgentIds: [worker.id],
        });
        const live = (await stops(db, scaffold.taskId)).filter((row) => row.state === "pending");
        expect(live).toHaveLength(1);
        await killStop(db, live[0]?.id ?? "");
      }

      const swept = await sweepStrandedValidatorRecycleArmings(db);

      expect(swept).toMatchObject({ retiredAgentIds: [worker.id], rearmedAgentIds: [] });
      expect(await stops(db, scaffold.taskId)).toHaveLength(MAX_VALIDATOR_RECYCLE_STOP_ATTEMPTS);
      // Buried, not silently blocked: the row is terminal with a stop reason,
      // its assignment is cancelled, and the gate no longer stands in the way of
      // the manual Start that is the only thing left that can revive it.
      const [row] = await db.select().from(agents).where(eq(agents.id, worker.id));
      expect(row).toMatchObject({
        state: "unknown",
        pid: null,
        stopReason: "recycle_stop_refused",
      });
      expect(row?.validatorRecycleToken).toBeNull();
      expect(row?.intentionalStopAt).not.toBeNull();
      const [assignment] = await db.select().from(todos).where(eq(todos.id, assignmentId));
      expect(assignment?.completed).toBe(true);
      expect(assignment?.resolution).toContain("cancelled");
      // Nothing further to decide on the next tick.
      expect(await sweepStrandedValidatorRecycleArmings(db)).toMatchObject({
        retiredAgentIds: [],
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("re-arms behind an ambiguous stop once its grace has run out", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { worker, scaffold, effect } = await armRecycle(db);
      // A lost ack leaves the stop `ambiguous`, and no sweep ever re-claims one.
      await db
        .update(taskEffects)
        .set({ state: "ambiguous", ambiguousAt: new Date(), leaseToken: null })
        .where(eq(taskEffects.id, effect.id));

      expect(await sweepStrandedValidatorRecycleArmings(db)).toMatchObject({
        rearmedAgentIds: [],
      });

      await db
        .update(taskEffects)
        .set({ ambiguousAt: new Date(Date.now() - STRANDED_AGENT_GRACE_MS - 1_000) })
        .where(eq(taskEffects.id, effect.id));

      expect(await sweepStrandedValidatorRecycleArmings(db)).toMatchObject({
        rearmedAgentIds: [worker.id],
      });
      expect(await stops(db, scaffold.taskId)).toHaveLength(2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("carries a lost arming all the way back to a spawnable validator", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { worker, scaffold, effect } = await armRecycle(db);
      await killStop(db, effect.id);
      await sweepStrandedValidatorRecycleArmings(db);
      const replacement = (await stops(db, scaffold.taskId)).find((row) => row.id !== effect.id);
      if (!replacement) throw new Error("sweep armed no replacement stop");

      // The process really is gone, which is what put the original stop in the
      // ground. The replacement hears that and confirms.
      runtimeMocks.sendRuntimeCommand.mockImplementation(async (...args) => {
        await runSendBoundary(args);
        throw new CommandAckRejectedError(String(args[4]), `unknown agent: ${String(worker.id)}`);
      });
      expect(await runEffectSweep(db, { effectIds: [replacement.id], limit: 1 })).toMatchObject({
        completed: 1,
      });

      const sent: RuntimeCommandBody[] = [];
      runtimeMocks.sendRuntimeCommand.mockImplementation(async (...args) => {
        sent.push(args[1]);
        return acceptRuntimeCommand(...args);
      });
      await expect(respawnAgent(db, worker.id, { manual: true })).resolves.not.toThrow();
      await flushBackgroundWork();
      expect(sent.some((command) => command.type === "SpawnAgent")).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
