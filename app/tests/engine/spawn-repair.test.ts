import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";
import { restoreRuntimeRelayError } from "@/server/replica/runtime";
import { CommandAckLostError } from "@/server/runtime/command-errors";
import { parkOrdinary, queuedWake } from "../helpers/parked-execution";
import {
  FIXTURE_GIT_ROUTE,
  mockFixtureGitProbe,
  removeUnverifiedCheckout,
  seedVerifiedGitTaskAgents,
} from "../helpers/verified-git-execution";
import { RuntimeGitProvider } from "@/server/git/provider";
import { fullGitShaSchema } from "@/server/db/json-types";
import { sealTestSecret } from "../helpers/secrets";
import { insertProjectRemote } from "@/server/git/project-remotes";
import { GITHUB_APP_OPERATION_PERMISSIONS } from "@/server/git/github-app/operation-permissions";
import { getForgeTokenMinter } from "@/server/git/forge-token-minter";
import { AUTO_START_MAX, clearAutoStartCharges } from "@/server/engine/auto-start-budget";
import { claimEffects } from "@/server/task-state/effects/claim";
import { EFFECT_HANDLERS } from "@/server/task-state/effects/routing";
import { agentSpawnRepairKey } from "@/server/task-state/effects/agent-spawn-identity";
import * as runtimeCapacity from "@/server/task-state/runtime-capacity";
import { wakeRuntimeSlotWaiters } from "@/server/task-state/runtime-slot-wake";
import { withSchedulerAdmission } from "@/server/scheduler/admission-context";
import { WakeupLeaseLostError } from "@/server/scheduler/wakeup-lease-lost-error";
import {
  collectCommitEffects,
  deferArmedSpawn,
} from "@/server/task-state/effects/deferred-dispatch";
import { flushCommitEffects } from "@/server/engine/spawn-repair";
import { effectRetryClock } from "../helpers/effect-retry-clock";
import { resolveAgentCommandAttempts } from "@/server/engine/agent-command-attempts";
import { rearmEffect } from "@/server/task-state/effects/rearm";
vi.mock("@/server/logging/state-decisions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/logging/state-decisions")>();
  return { ...actual, logStateDecision: vi.fn(actual.logStateDecision) };
});

import { markRuntimeReady } from "@/server/runtime/connection";
/**
 * A delivery-triggered spawn is owned by a durable claim, not by a
 * fire-and-forget respawn.
 *
 * The incident: the app restarted, a plan-validation kick delivered an
 * assignment to a pre-created validator 3 seconds before that runtime's socket
 * re-registered, `resolveTaskRuntimeCandidates` threw "currently disconnected",
 * `tryAutoRespawn` swallowed it, and the validation sat in `running` forever. A
 * worker that has never spawned has no session to resume, no runtime pin for
 * reconnect auto-resume to match, and no pending row owned by a repair sweep — nothing else was ever going to pick it up.
 */
/* eslint-disable @typescript-eslint/no-restricted-types --
   The atomicity spec proxies `db.transaction`, whose callback result is opaque
   until it is narrowed against the owned-delivery shape. */
import { beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import { ulid } from "ulid";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  artifacts,
  roles,
  accountIntegrations,
  events,
  spawnCredentialWitnesses,
  gitPushRequests,
  pendingAgentInputs,
  plans,
  projectGitRemotes,
  projects,
  runtimes,
  taskEffects,
  taskStates,
  tasks,
  users,
} from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import { ensureTaskPlanCycleClaimTx } from "@/server/engine/plan-serial";
import { eligibleRuntimeStartDemandSql } from "@/server/task-state/runtime-start-demand";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import {
  createValidatorTopology,
  scaffoldTask,
  updateTaskPolicy,
  type ScaffoldResult,
} from "../helpers/fixtures";
import { createTestRuntime, setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { acceptRuntimeCommand, runSendBoundary } from "../helpers/runtime-command-mocks";

vi.mock("@/server/runtime/connection", { spy: true });

vi.mock("@/server/runtime/commands", async () => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand) };
});

import {
  authorityForRuntime,
  isRuntimeConnected,
  runtimeHasCapability,
} from "@/server/runtime/connection";
import { CommandAckRejectedError, sendRuntimeCommand } from "@/server/runtime/commands";
import { logStateDecision } from "@/server/logging/state-decisions";
import { flushBackgroundWork } from "@/server/engine/background";
import { deliverOrQueueToAgent } from "@/server/engine/delivery";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { reconcileRuntimeEffectOwner } from "@/server/task-state/effects/routing";
import {
  armAgentSpawnRepairInTransaction,
  dispatchQueuedInputOwnerRoute,
  ensureQueuedInputOwner,
  dispatchManualAgentSpawn,
  recoverAgentSpawn,
  settleRequestSpawnChildFailure,
} from "@/server/engine/spawn-repair";
import { agentSpawnRepairTarget } from "@/server/task-state/effects/agent-spawn-identity";
import * as lifecycle from "@/server/engine/lifecycle";
import { respawnAgent, tryAutoRespawn } from "@/server/engine/lifecycle";
import { DEAD_SPAWN_STATES } from "@/server/db/lifecycle";
import { transitionAgentToLive } from "@/server/task-state/runtime-capacity";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { dispatchRuntimeSpawnEffectById } from "@/server/task-state/effects/runtime-spawn";
import { recordTaskCardUpsert } from "@/server/task-state/card-publication";
import {
  settleExactRuntimeSpawnEffectFromEvidence,
  settleRuntimeSpawnEffectsFromEvidence,
} from "@/server/task-state/effects/runtime-spawn-settlement";

describe("queue-independent approved-pending spawn recovery", () => {
  it("admits and converts the stopped coordinator", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const [runtime] = await db.select({ id: runtimes.id }).from(runtimes).limit(1);
      if (!runtime) throw new Error("Runtime missing");
      await db.update(tasks).set({ runtimeId: runtime.id }).where(eq(tasks.id, s.taskId));
      await db
        .update(agents)
        .set({
          runtimeId: runtime.id,
          state: "unknown",
          pid: null,
          intentionalStopAt: new Date(),
          stopReason: "idle_ttl",
        })
        .where(eq(agents.id, s.coordinator.id));
      await db.transaction(async (tx) => {
        await ensureTaskPlanCycleClaimTx(tx, s.taskId, 1);
        await tx.insert(plans).values({
          id: ulid(),
          taskId: s.taskId,
          cycle: 1,
          revision: 1,
          content: "Approved plan awaiting release",
          approvalStatus: "approved",
          isCurrent: true,
        });
        await tx
          .update(taskStates)
          .set({ phase: "plan", planGate: "approved_release_pending" })
          .where(eq(taskStates.taskId, s.taskId));
      });
      const armed = await db.transaction((tx) =>
        armAgentSpawnRepairInTransaction(tx, {
          taskId: s.taskId,
          agentId: s.coordinator.id,
          executionGeneration: 0,
          restartBudget: "charge",
          purpose: "runtime_reconnect",
        }),
      );
      if (!armed) throw new Error("Spawn request missing");
      const now = await effectRetryClock(db, { effectIds: [armed.effectId] });
      const before = await db.execute<{ effectId: string; agentId: number }>(
        eligibleRuntimeStartDemandSql({ runtimeId: runtime.id, now }),
      );
      expect(before.rows.map(({ effectId, agentId }) => ({ effectId, agentId }))).toEqual([
        { effectId: armed.effectId, agentId: s.coordinator.id },
      ]);
      expect(await sweepClaims(db)).toMatchObject({ claimed: 1, completed: 1, failed: 0 });
      const [request] = await claims(db, s.taskId);
      const children = await spawnChildren(db, s.taskId);
      expect(request).toMatchObject({ id: armed.effectId, state: "succeeded" });
      expect(children).toHaveLength(1);
      expect(children[0]).toMatchObject({
        agentId: String(s.coordinator.id),
        runtimeId: runtime.id,
        state: "pending",
        demandAt: request?.demandAt,
        demandOrderId: request?.demandOrderId ?? request?.id,
      });
      const after = await db.execute<{ effectId: string; agentId: number }>(
        eligibleRuntimeStartDemandSql({
          runtimeId: runtime.id,
          now: await effectRetryClock(db, { effectIds: children.map(({ id }) => id) }),
        }),
      );
      expect(after.rows.map(({ effectId, agentId }) => ({ effectId, agentId }))).toEqual([
        { effectId: children[0]?.id, agentId: s.coordinator.id },
      ]);
      const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
      expect(state).toMatchObject({ phase: "plan", planGate: "approved_release_pending" });
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("manual start waiting diagnostic", () => {
  it("records why a manual Start on an unplaceable runtime waits", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const [runtime] = await db.select({ id: runtimes.id }).from(runtimes).limit(1);
      if (!runtime) throw new Error("Runtime missing");
      await db.update(tasks).set({ runtimeId: runtime.id }).where(eq(tasks.id, s.taskId));
      await db
        .update(agents)
        .set({
          runtimeId: runtime.id,
          state: "unknown",
          pid: null,
          intentionalStopAt: new Date(),
          stopReason: "user_stop",
        })
        .where(eq(agents.id, s.coordinator.id));
      await db
        .update(runtimes)
        .set({ status: "disconnected", connectionLeaseAt: null, activeConnectionId: null })
        .where(eq(runtimes.id, runtime.id));

      await dispatchManualAgentSpawn(db, {
        taskId: s.taskId,
        agentId: s.coordinator.id,
        executionGeneration: 0,
      });

      const [request] = await claims(db, s.taskId);
      expect(request).toMatchObject({ state: "pending" });
      const waiting = vi
        .mocked(logStateDecision)
        .mock.calls.map(([input]) => input)
        .filter((input) => input.reason === "effect_waiting" && input.taskId === s.taskId);
      expect(waiting).toHaveLength(1);
      expect(waiting[0]?.detail).toMatchObject({
        "effect.id": request?.id,
        "effect.kind": "agent_spawn_request",
        outcome: "waiting",
        wait_reason: "runtime candidate is offline",
      });
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("post-commit spawn admission lifetime", () => {
  it.each([
    { route: "collector", rejected: false },
    { route: "collector", rejected: true },
    { route: "queued input", rejected: false },
    { route: "queued input", rejected: true },
  ])("settles $route after the pass ends (rejected=$rejected)", async ({ route, rejected }) => {
    const { db, pglite } = await createTestDatabase();
    const entered = Promise.withResolvers<null>();
    const release = Promise.withResolvers<null>();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      let leaseHeld = true;
      const checkLease = vi.fn(() =>
        leaseHeld ? Promise.resolve() : Promise.reject(new WakeupLeaseLostError("test-runtime")),
      );
      const admitted = withSchedulerAdmission(db, { beforeCommit: checkLease });
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        entered.resolve(null);
        await release.promise;
        if (rejected) {
          await runSendBoundary(args);
          throw new CommandAckRejectedError(String(args[4]), "preparation failed");
        }
        return acceptRuntimeCommand(...args);
      });
      const collected = await collectCommitEffects("scope", () =>
        admitted.transaction(async (tx) => {
          const armed = await armAgentSpawnRepairInTransaction(tx, {
            taskId: s.taskId,
            agentId: s.worker?.id ?? 0,
            executionGeneration: 0,
            restartBudget: "manual_reset",
          });
          if (!armed) throw new Error("missing spawn request");
          deferArmedSpawn(armed);
        }),
      );
      expect(collected.ok).toBe(true);
      const checks = checkLease.mock.calls.length;
      expect(checks).toBeGreaterThan(0);
      if (route === "collector") {
        await flushCommitEffects(admitted, collected.effects, {
          awaitStarted: false,
          retainSettledConversationRevive: false,
        });
      } else {
        const armed = collected.effects.spawns[0];
        if (!armed) throw new Error("missing committed spawn request");
        await dispatchQueuedInputOwnerRoute(
          admitted,
          { kind: "spawn", armed },
          { dispatchInBackground: true },
        );
      }
      await Promise.race([
        entered.promise,
        flushBackgroundWork().then(() => {
          throw new Error("Spawn finished without crossing its send boundary");
        }),
      ]);
      leaseHeld = false;
      release.resolve(null);
      await flushBackgroundWork();

      expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
      const children = await spawnChildren(db, s.taskId);
      expect(children).toHaveLength(1);
      expect(children[0]).toMatchObject({
        state: rejected ? "dead" : "ambiguous",
        leaseToken: null,
        leaseExpiresAt: null,
        attempts: 1,
      });
      expect((await claims(db, s.taskId)).some((row) => row.state === "leased")).toBe(false);
      expect(checkLease).toHaveBeenCalledTimes(checks);
    } finally {
      release.resolve(null);
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it.each([false, true])(
    "settles retained revival after the pass ends (rejected=%s)",
    async (rejected) => {
      const { db, pglite } = await createTestDatabase();
      const entered = Promise.withResolvers<null>();
      const release = Promise.withResolvers<null>();
      try {
        const s = await scaffoldNeverSpawnedWorker(db);
        if (!s.worker) throw new Error("missing worker");
        const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
        if (!task) throw new Error("missing task");
        await updateTaskPolicy(db, s.taskId, {
          executionPolicy: { ...task.executionPolicy, retention: "conversation" },
        });
        await db.insert(pendingAgentInputs).values({
          id: ulid(),
          taskId: s.taskId,
          targetAgentId: s.worker.id,
          kind: "review_notice",
          payload: "retained input requires a live process",
        });
        let leaseHeld = true;
        const checkLease = vi.fn(() =>
          leaseHeld ? Promise.resolve() : Promise.reject(new WakeupLeaseLostError("test-runtime")),
        );
        const admitted = withSchedulerAdmission(db, { beforeCommit: checkLease });
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          entered.resolve(null);
          await release.promise;
          if (rejected) {
            await runSendBoundary(args);
            throw new CommandAckRejectedError(String(args[4]), "preparation failed");
          }
          return acceptRuntimeCommand(...args);
        });
        await ensureQueuedInputOwner(admitted, {
          taskId: s.taskId,
          agentId: s.worker.id,
          dispatchInBackground: true,
          retainSettledConversationRevive: true,
        });
        await Promise.race([
          entered.promise,
          flushBackgroundWork().then(() => {
            throw new Error("Revival finished without crossing its send boundary");
          }),
        ]);
        const checks = checkLease.mock.calls.length;
        expect(checks).toBeGreaterThan(0);
        leaseHeld = false;
        release.resolve(null);
        await flushBackgroundWork();

        const effects = await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId));
        expect(
          effects.filter((effect) => effect.state === "leased").map(({ effectKind }) => effectKind),
        ).toEqual([]);
        // Accepted or not, the revival's input waits for a committed AgentSpawned.
        expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command.type)).toEqual(
          ["SpawnAgent"],
        );
        expect(checkLease).toHaveBeenCalledTimes(checks);
      } finally {
        release.resolve(null);
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    },
  );
});

beforeEach(() => {
  process.env.VITEST = "true";
  process.env.MCP_SESSION_JWT_SECRET = "test-mcp-jwt-secret-min-16-chars!!";
  process.env.UNC_PUBLIC_URL = "http://127.0.0.1:3000";
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
  vi.mocked(runtimeHasCapability).mockReturnValue(true);
  vi.mocked(authorityForRuntime).mockReturnValue(null);
  vi.mocked(sendRuntimeCommand).mockReset();
  vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
});

/** A crashed worker whose queued input already converted to an unsent start. */
async function pendingWorkerChild(db: AppDb) {
  const s = await scaffoldNeverSpawnedWorker(db);
  const workerId = s.worker?.id ?? 0;
  await markCrashed(db, workerId);
  await db.update(runtimes).set({ connectionLeaseAt: new Date(0) });
  vi.mocked(isRuntimeConnected).mockReturnValue(false);
  await deliverAssignment(db, s, "continue the work");
  await db.update(runtimes).set({ connectionLeaseAt: new Date() });
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
  await makeClaimsAvailable(db, s.taskId);
  await sweepClaims(db);
  const child = (await spawnChildren(db, s.taskId)).find((row) => row.state === "pending");
  if (!child) throw new Error("missing pending child");
  return { s, workerId, child };
}

/** Run one start that cannot succeed through the request's own path or the sweep. */
async function failStart(db: AppDb, effectId: string, via: "inline" | "sweep") {
  if (via === "inline")
    expect(await dispatchRuntimeSpawnEffectById(db, effectId)).toBe("compensated");
  else
    await runEffectSweep(db, {
      effectIds: [effectId],
      now: await effectRetryClock(db, { effectIds: [effectId] }),
    });
}

/** A task whose worker was pre-created and has never spawned. */
async function scaffoldNeverSpawnedWorker(db: AppDb, repository?: false): Promise<ScaffoldResult> {
  const { runtimeId } = await createTestRuntime(db, { accountId: "acct" });
  await db
    .update(runtimes)
    .set({
      status: "connected",
      connectionLeaseAt: new Date(),
      activeConnectionId: "spawn-repair-connection",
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
  vi.mocked(authorityForRuntime).mockImplementation((candidate) =>
    candidate === runtimeId ? sessionAuthority(runtimeId, "spawn-repair-connection", 1) : null,
  );
  const s = await scaffoldTask(db, { withWorker: true, workerState: "unknown", repository });
  if (repository !== false) await seedVerifiedGitTaskAgents(db, s);
  const probe = vi.spyOn(RuntimeGitProvider.prototype, "probe").mockImplementation(function (
    this: RuntimeGitProvider,
  ) {
    if (
      this.repository.repoUrl !== FIXTURE_GIT_ROUTE.repoUrl ||
      this.repository.provider !== FIXTURE_GIT_ROUTE.verifiedOwner.provider
    )
      throw new Error("Unexpected spawn repair repository");
    return Promise.resolve({
      gitProvider: FIXTURE_GIT_ROUTE.verifiedOwner.provider,
      defaultBranch: "main",
      repoId: FIXTURE_GIT_ROUTE.verifiedOwner.repositoryId,
    });
  });
  onTestFinished(() => {
    probe.mockRestore();
  });
  await db.update(runtimes).set({ accountId: s.accountId }).where(eq(runtimes.id, runtimeId));
  if (!s.worker) throw new Error("need a worker");
  // The exact shape from the incident: no runtime pin, no session to resume,
  // no process. Every existing backstop keys off one of those three.
  await db
    .update(agents)
    .set({ runtimeId: null, sessionId: null, pid: null, state: "unknown" })
    .where(eq(agents.id, s.worker.id));
  markRuntimeReady(runtimeId, "spawn-repair-connection", 1);
  expect(authorityForRuntime(runtimeId)).not.toBeNull();
  return s;
}

async function deliverAssignment(
  db: AppDb,
  s: ScaffoldResult,
  payload: string,
  targetAgentId = s.worker?.id,
) {
  if (!targetAgentId) throw new Error("need a worker");
  const result = await deliverOrQueueToAgent(db, {
    taskId: s.taskId,
    targetAgentId,
    payload,
    interruptAfterInput: false,
    kind: "review_notice",
  });
  await flushBackgroundWork();
  return result;
}

async function claims(db: AppDb, taskId: string) {
  return db
    .select()
    .from(taskEffects)
    .where(and(eq(taskEffects.taskId, taskId), eq(taskEffects.effectKind, "agent_spawn_request")));
}

/** Producer demand stays behind the persisted retry gate. */
async function makeClaimsAvailable(db: AppDb, taskId: string): Promise<void> {
  await db
    .update(taskEffects)
    .set({ availableAt: dbNow() })
    .where(and(eq(taskEffects.taskId, taskId), eq(taskEffects.effectKind, "agent_spawn_request")));
}

async function sweepClaims(db: AppDb) {
  return runEffectSweep(db, {
    kinds: ["agent_spawn_request"],
    now: await effectRetryClock(db, { kinds: ["agent_spawn_request"] }),
    reconciliationProvider: reconcileRuntimeEffectOwner,
  });
}

async function spawnChildren(db: AppDb, taskId: string) {
  return db
    .select()
    .from(taskEffects)
    .where(and(eq(taskEffects.taskId, taskId), eq(taskEffects.effectKind, "runtime_spawn")));
}

/** A crashed worker: reviving it is error recovery, so its spawns spend budget. */
async function markCrashed(db: AppDb, workerId: number): Promise<void> {
  await db.update(agents).set({ state: "errored" }).where(eq(agents.id, workerId));
}

async function dispatchOnlySpawnChild(db: AppDb, taskId: string) {
  const children = await spawnChildren(db, taskId);
  expect(children).toHaveLength(1);
  expect(children[0]?.payload).toMatchObject({ restartBudget: "charge" });
  return dispatchRuntimeSpawnEffectById(db, children[0]?.id ?? "");
}

async function replayParkReceipt(
  db: AppDb,
  runtimeId: string,
  id: number,
  worktreePath: string,
  incarnation: string,
) {
  const { handleRuntimeSignal } = await import("@/server/runtime/signals");
  const { identifiedRuntimeSignal, testSignalContext, TEST_STREAM_EPOCH } =
    await import("../helpers/runtime-signal");
  const authority = sessionAuthority(runtimeId, "spawn-repair-connection", 1);
  // Project the exact ActiveAgents successor and advance its stream high-water.
  await setRuntimeStateStream(db, runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 4 });
  await db.update(agents).set({ state: "idle", pid: 5000 }).where(eq(agents.id, id));
  await settleRuntimeSpawnEffectsFromEvidence(db, {
    agentId: id,
    runtimeId,
    executionGeneration: 0,
    spawnIncarnationId: incarnation,
  });
  for (const stale of [true, false]) {
    await handleRuntimeSignal(
      identifiedRuntimeSignal({
        type: "AgentSpawned",
        agentId: String(id),
        executionGeneration: 0,
        spawnIncarnationId: stale ? crypto.randomUUID() : incarnation,
        worktreePath,
        pid: 5100,
        turnEpoch: 0,
        stateSequence: stale ? 1 : 2,
      }),
      testSignalContext({
        runtimeId,
        connectionId: authority.connectionId,
        signalId: crypto.randomUUID(),
        sessionAuthority: authority,
      }),
    );
    const [row] = await db.select().from(agents).where(eq(agents.id, id));
    expect(row?.pid).toBe(5000);
    expect(row?.executionRepo && "legacyPark" in row.executionRepo).toBe(stale);
  }
}
async function exerciseParkedSiblings(
  db: AppDb,
  f: ScaffoldResult,
  runtimeId: string,
  bucket: string,
  snapshot: Extract<typeof agents.$inferSelect.executionRepo, { kind: "git" }>,
  effectiveRepoUrl: string,
) {
  const { resolveNewAgentExecutionTarget } = await import("@/server/engine/agent-execution-repo");
  const { handleRuntimeSignal } = await import("@/server/runtime/signals");
  const { identifiedRuntimeSignal, testSignalContext, TEST_STREAM_EPOCH } =
    await import("../helpers/runtime-signal");
  const authority = sessionAuthority(runtimeId, "spawn-repair-connection", 1);
  await setRuntimeStateStream(db, runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
  const { validators } = await createValidatorTopology(db, f, {
    count: 2,
    state: "unknown",
    runtimeIds: [runtimeId, runtimeId],
  });
  const parks = validators.map(({ agent }) => ({
    id: agent.id,
    incarnation: crypto.randomUUID(),
  }));
  const [first, second] = parks;
  if (!first || !second || !f.worker) throw new Error("Missing sibling agents");
  for (const park of parks) {
    await db
      .update(agents)
      .set({
        executionProjectId: f.projectId,
        executionRepo: snapshot,
        worktreePath: bucket + String(park.id),
        turnIncarnationId: park.incarnation,
      })
      .where(eq(agents.id, park.id));
  }
  async function launch(id: number, predecessor?: string) {
    await deliverAssignment(db, f, "inspect the plan", id);
    const child = (await spawnChildren(db, f.taskId)).find((row) => row.agentId === String(id));
    if (child?.state === "pending") await dispatchRuntimeSpawnEffectById(db, child.id);
    const command = vi
      .mocked(sendRuntimeCommand)
      .mock.calls.map(([, body]) => body)
      .find((body) => body.type === "SpawnAgent" && body.agentId === String(id));
    if (command?.type !== "SpawnAgent") throw new Error("Missing sibling spawn: " + String(id));
    const worktreePath = bucket + String(id);
    expect(command.gitConfig?.repoUrl).toBe(effectiveRepoUrl);
    if (predecessor) {
      expect(command.gitConfig?.legacyPark).toMatchObject({
        frozenRepoUrl: snapshot.repoUrl,
        worktreePath,
        spawnIncarnationId: predecessor,
      });
    } else expect(command.gitConfig?.legacyPark).toBeUndefined();
    await handleRuntimeSignal(
      identifiedRuntimeSignal({
        type: "AgentSpawned",
        agentId: String(id),
        executionGeneration: 0,
        spawnIncarnationId: command.spawnIncarnationId,
        worktreePath,
        pid: 500 + id,
        turnEpoch: 0,
      }),
      testSignalContext({
        runtimeId,
        connectionId: authority.connectionId,
        signalId: crypto.randomUUID(),
        sessionAuthority: authority,
      }),
    );
    await flushBackgroundWork();
    const [installed] = await db.select().from(agents).where(eq(agents.id, id));
    expect(installed).toMatchObject({ worktreePath, pid: 500 + id });
    expect(installed?.executionRepo).not.toHaveProperty("legacyPark");
  }
  await launch(first.id, first.incarnation);
  const [task] = await db.select().from(tasks).where(eq(tasks.id, f.taskId));
  if (!task) throw new Error("Missing pinned task");
  const worker = await resolveNewAgentExecutionTarget(
    db,
    f.projectId,
    f.workerRoleId,
    "required",
    task,
  );
  expect(worker.snapshot).toMatchObject({ repoUrl: effectiveRepoUrl, effectiveRepoUrl });
  await db
    .update(agents)
    .set({
      runtimeId,
      executionRepo: worker.snapshot,
      executionProjectId: f.projectId,
      worktreePath: "",
    })
    .where(eq(agents.id, f.worker.id));
  await launch(f.worker.id);
  const [untouched] = await db.select().from(agents).where(eq(agents.id, second.id));
  expect(untouched).toMatchObject({
    executionRepo: snapshot,
    turnIncarnationId: second.incarnation,
  });
  expect(untouched?.executionRepo).not.toHaveProperty("verifiedOwner");
  await launch(second.id, second.incarnation);
}

describe("legacy parked resume", () => {
  const cases = [
    "wake",
    "queued",
    "broken-wake",
    "unknown-wake",
    "cross-first",
    "cross-revoked",
    "ordinary",
    "cleaned",
    "after-mark",
    "reply-lost",
    "pin",
    "cleanup-ack",
    "rotated",
    "provisional",
    "coordinator",
    "adopt",
    "moved",
    "trailing",
    "notices",
    "pr-only",
    "pr-wrong",
    "drift",
    "joint",
    "valid",
    "ordered-wakes",
    "sibling-owner",
    "missing",
    "conflict",
    "stale-park",
  ] as const;
  it.each(cases)(
    "checks the parked execution and sibling repository evidence through dispatch: %s",
    async (mode) => {
      const { db, pglite } = await createTestDatabase();
      const mint = vi.spyOn(getForgeTokenMinter(), "mintInstallationToken").mockResolvedValue({
        token: "parked-validator",
        expiresAt: new Date(Date.now() + 3600000),
        permissions: { contents: "read", metadata: "read" },
        repositoryIds: [17],
        repositorySelection: "selected",
      });
      try {
        const f = await scaffoldNeverSpawnedWorker(db, false);
        if (!f.worker) throw new Error("Missing validator");
        const id = f.worker.id;
        const [rt] = await db
          .select()
          .from(runtimes)
          .where(eq(runtimes.activeConnectionId, "spawn-repair-connection"));
        if (!rt) throw new Error("Missing runtime");
        const effectiveRepoUrl = "https://github.com/o/pinned";
        const defaultPort = mode === "ordered-wakes" || mode.startsWith("sibling-");
        const repoUrl = defaultPort ? "https://github.com:443/o/pinned" : effectiveRepoUrl;
        const bucket = "/repos/worktrees/" + repoUrl.slice(8).replaceAll("/", "-") + "/";
        const remote = await db.transaction((tx) =>
          insertProjectRemote(tx, {
            accountId: f.accountId,
            projectId: f.projectId,
            defaultBranch: "main",
            state: "attached",
            gitProvider: "github",
            origin: "https://github.com",
            name: "original",
            repoUrl,
            forgeRepoId: "17",
          }),
        );
        await db.insert(accountIntegrations).values({
          id: ulid(),
          accountId: f.accountId,
          provider: "github_app",
          externalId: "1917",
          displayName: "Validator installation",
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
          coverage: [{ repoId: "17", key: "o/pinned", fullName: "o/pinned" }],
        });
        const sha = fullGitShaSchema.parse("a".repeat(40));
        const failParkedLaunch = async (
          witness: typeof spawnCredentialWitnesses.$inferSelect,
          failure: {
            error: string;
            errorClass: "permanent" | "auth_rejected";
            failedRepoUrl?: string;
          },
        ) => {
          const { handleRuntimeSignal } = await import("@/server/runtime/signals");
          const { identifiedRuntimeSignal, testSignalContext, TEST_STREAM_EPOCH } =
            await import("../helpers/runtime-signal");
          const authority = sessionAuthority(rt.id, "spawn-repair-connection", 1);
          await setRuntimeStateStream(db, rt.id, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
          await handleRuntimeSignal(
            identifiedRuntimeSignal({
              type: "SpawnFailed",
              agentId: String(id),
              executionGeneration: witness.generation,
              spawnIncarnationId: witness.incarnation,
              ...failure,
            }),
            testSignalContext({
              runtimeId: rt.id,
              connectionId: authority.connectionId,
              signalId: crypto.randomUUID(),
              sessionAuthority: authority,
            }),
          );
        };
        const reissue = async (
          witness: typeof spawnCredentialWitnesses.$inferSelect | undefined,
          childId: string,
        ) => {
          if (!witness) throw new Error("Missing parked credential witness");
          const expiresAt = new Date(0).toISOString();
          const expiry = witness.repoExpiries[0];
          if (!expiry?.remote) throw new Error("Missing main credential");
          expiry.expiresAt = expiresAt;
          expiry.remote.witness.expiresAt = expiresAt;
          await db
            .update(spawnCredentialWitnesses)
            .set({ repoExpiries: witness.repoExpiries })
            .where(eq(spawnCredentialWitnesses.commandId, witness.commandId));
          await failParkedLaunch(witness, {
            error: "history clone rejected",
            errorClass: "auth_rejected",
            failedRepoUrl: effectiveRepoUrl,
          });
          const [retry] = await spawnChildren(db, f.taskId);
          expect(retry).toMatchObject({ state: "pending", attemptState: null });
          expect(retry?.spawnIncarnationId).not.toBe(witness.incarnation);
          await runEffectSweep(db, { effectIds: [childId] });
          return retry;
        };
        const ordinary = [
          "wake",
          "queued",
          "broken-wake",
          "unknown-wake",
          "cross-first",
          "cross-revoked",
          "ordinary",
          "cleaned",
          "after-mark",
          "reply-lost",
          "pin",
          "cleanup-ack",
          "rotated",
          "provisional",
          "coordinator",
          "adopt",
          "moved",
          "trailing",
          "notices",
          "pr-only",
          "pr-wrong",
          "drift",
          "joint",
        ].includes(mode);
        const published = "b".repeat(40);
        if (!ordinary && mode !== "ordered-wakes") {
          // A cached ID on a URL-only success cannot attest a deleted branch.
          const { envelope } = await sealTestSecret(db, f.accountId, "test-token");
          for (const kind of ["verified", "cached", "wrong-owner"]) {
            if (mode === "missing" && kind === "verified") continue;
            if (mode !== "conflict" && kind === "wrong-owner") continue;
            const owner = {
              provider: "github",
              forgeOrigin: "https://github.com",
              repositoryId: kind === "wrong-owner" ? "18" : "17",
            } as const;
            const pushId = ulid();
            const execution = {
              expectedExecutionGeneration: 0,
              expectedSpawnIncarnationId: crypto.randomUUID(),
              worktreePath: bucket + String(f.coordinator.id),
            };
            const headSha =
              kind === "verified" ? published : kind === "cached" ? "c".repeat(40) : "d".repeat(40);
            await db.insert(gitPushRequests).values({
              id: pushId,
              projectId: f.projectId,
              taskId: f.taskId,
              runtimeId: rt.id,
              coordinatorAgentId: f.coordinator.id,
              gitProvider: "github",
              repoUrl: remote.repoUrl,
              forgeRepoId: "17",
              branch: kind,
              defaultBranch: "main",
              origin: "manual",
              timeoutSeconds: 30,
              state: "succeeded",
              headSha,
              completedAt: new Date(),
              deadlineAt: new Date(),
              sendAttempts: 1,
              dispatchInstanceId: "test",
              credentialFence: {
                checkout: { ...execution, verifiedOwner: owner },
                actorId: null,
                sourceSha: headSha,
              },
              command: {
                type: "GitPush",
                pushId,
                agentId: String(f.coordinator.id),
                repoUrl: effectiveRepoUrl,
                branch: kind,
                prePushHookTimeoutSecs: 30,
                pinned: { ...execution, taskId: f.taskId, sourceSha: headSha },
                verifiedOwner: owner,
                gitToken: envelope,
                authScheme: "github_token",
                credentialExpiresAt: null,
              },
            });
            if (kind === "cached")
              await db
                .update(gitPushRequests)
                .set({
                  command: sql`${gitPushRequests.command} - 'verifiedOwner' - 'pinned'`,
                  credentialFence: null,
                })
                .where(eq(gitPushRequests.id, pushId));
          }
        }
        await updateTaskPolicy(db, f.taskId, {
          runtimeId: rt.id,
          baseBranch: "main",
          deliveryCode: "required",
          remoteId: remote.id,
          ...(mode === "missing" || mode.startsWith("pr-")
            ? {}
            : {
                codeTarget: {
                  kind: "trigger_pr_head" as const,
                  branch: "feature",
                  baseBranch: "main",
                  initialHeadSha: sha,
                  repository: { forgeRepoId: "17", repoUrl, provider: "github" as const },
                },
                codeTargetRemoteHeadSha: sha,
                codeTargetAdoptFromSha: mode === "adopt" ? sha : null,
                codeTargetEpoch: 1,
              }),
        });
        const worktreePath = bucket + String(id);
        const incarnation = crypto.randomUUID();
        const snapshot = {
          kind: "git",
          projectId: f.projectId,
          repoUrl,
          defaultBranch: "main",
          gitProvider: "github",
          readOnly: false,
        } as const;
        if (ordinary) {
          if (
            [
              "wake",
              "queued",
              "broken-wake",
              "unknown-wake",
              "cross-first",
              "cross-revoked",
            ].includes(mode)
          ) {
            const id = f.coordinator.id;
            const prior = await parkOrdinary(
              db,
              f.taskId,
              id,
              rt.id,
              "feature",
              bucket,
              snapshot,
              "wake",
            );
            const { child, parent } = await queuedWake(db, f.taskId, id);
            if (!parent) throw new Error("Missing repair");
            // v35 committed this child and repair result without enriching the scalar owner.
            if (mode !== "wake")
              await db.update(agents).set({ executionRepo: snapshot }).where(eq(agents.id, id));
            if (mode === "broken-wake")
              await db
                .update(taskEffects)
                .set({ result: null })
                .where(eq(taskEffects.id, parent.id));
            if (mode === "unknown-wake")
              await db
                .update(taskEffects)
                .set({
                  state: "ambiguous",
                  attemptState: "dispatched",
                  dispatchedAt: new Date(),
                  ambiguousAt: new Date(),
                })
                .where(eq(taskEffects.id, child.id));
            const claimRows = () =>
              db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.targetAgentId, id));
            const beforeClaims = await claimRows();
            const sendWake = async (afterRuntimeDispatchMarked?: () => Promise<void>) => {
              await runEffectSweep(db, { effectIds: [child.id], afterRuntimeDispatchMarked });
              const [after] = await db
                .select()
                .from(taskEffects)
                .where(eq(taskEffects.id, child.id));
              const command = vi
                .mocked(sendRuntimeCommand)
                .mock.calls.map((c) => c[1])
                .find((c) => c.type === "SpawnAgent" && c.agentId === String(id));
              if (mode === "broken-wake") {
                expect(after).toMatchObject({
                  state: "dead",
                  lastError:
                    "Parked checkout cannot start: its original repository or execution could not be verified",
                });
                expect((await db.select().from(agents).where(eq(agents.id, id)))[0]).toMatchObject({
                  errorType: "spawn_failed",
                  executionRepo: snapshot,
                  worktreePath: bucket + id,
                  turnIncarnationId: child.spawnIncarnationId,
                });
                expect(await claimRows()).toEqual(beforeClaims);
                expect(command).toBeUndefined();
                expect(after?.dispatchedAt).toBeNull();
                return;
              }
              expect(command, after?.lastError ?? "missing wake").toMatchObject({
                type: "SpawnAgent",
                spawnIncarnationId: child.spawnIncarnationId,
                gitConfig: {
                  legacyPark: {
                    spawnIncarnationId: prior,
                    executionGeneration: 0,
                    wakeGeneration: 1,
                    localBranch: { branch: "feature", headSha: "e".repeat(40) },
                  },
                },
              });
              const [witness] = await db
                .select()
                .from(spawnCredentialWitnesses)
                .where(eq(spawnCredentialWitnesses.effectId, child.id));
              expect(witness?.repoExpiries[0]?.legacyPark).toEqual({
                frozenRepoUrl: repoUrl,
                runtimeId: rt.id,
                executionGeneration: 0,
                spawnIncarnationId: prior,
                worktreePath: bucket + id,
                publishedHeads: [],
              });
              return command;
            };
            if (mode.startsWith("cross-") || mode === "unknown-wake") {
              const other = await scaffoldTask(db, {
                accountId: f.accountId,
                userId: f.userId,
                withWorker: true,
                workerState: "unknown",
                repository: false,
              });
              if (!other.worker) throw new Error("Missing sibling");
              const otherRemote = await db.transaction((tx) =>
                insertProjectRemote(tx, {
                  accountId: f.accountId,
                  projectId: other.projectId,
                  defaultBranch: "main",
                  state: "attached",
                  gitProvider: "github",
                  origin: "https://github.com",
                  name: "other",
                  repoUrl,
                  forgeRepoId: "17",
                }),
              );
              const [pinned] = await db.select().from(tasks).where(eq(tasks.id, f.taskId));
              await updateTaskPolicy(db, other.taskId, {
                deliveryCode: "required",
                remoteId: otherRemote.id,
                baseBranch: "main",
                runtimeId: rt.id,
                codeTarget: pinned?.codeTarget,
                codeTargetRemoteHeadSha: sha,
                codeTargetEpoch: 1,
              });
              const worker = other.worker.id;
              await parkOrdinary(
                db,
                other.taskId,
                worker,
                rt.id,
                "other",
                bucket,
                { ...snapshot, projectId: other.projectId },
                "ordinary",
                "f".repeat(40),
              );
              if (mode === "cross-revoked") {
                const connection = await import("@/server/git/remote-connection");
                const grant = vi
                  .spyOn(connection, "observeRemoteAutomationAnchor")
                  .mockResolvedValue(null);
                onTestFinished(() => {
                  grant.mockRestore();
                });
              }
              const before = await db.select().from(agents).where(eq(agents.id, id));
              const wakeBefore = await db
                .select()
                .from(taskEffects)
                .where(eq(taskEffects.id, child.id));
              await dispatchManualAgentSpawn(db, {
                taskId: other.taskId,
                agentId: worker,
                executionGeneration: 0,
              });
              expect(await db.select().from(agents).where(eq(agents.id, id))).toEqual(before);
              expect(
                await db.select().from(taskEffects).where(eq(taskEffects.id, child.id)),
              ).toEqual(wakeBefore);
              const command = vi
                .mocked(sendRuntimeCommand)
                .mock.calls.map((c) => c[1])
                .find((c) => c.type === "SpawnAgent" && c.agentId === String(worker));
              if (mode === "unknown-wake" || mode === "cross-revoked") {
                expect(command).toMatchObject({
                  gitConfig: { legacyPark: { localBranch: { branch: "other" } } },
                });
                expect(command).not.toHaveProperty("gitConfig.legacyPark.siblings");
                return;
              }
              expect(command).toMatchObject({
                gitConfig: {
                  legacyPark: {
                    siblings: [
                      { agentId: String(id), spawnIncarnationId: prior, headSha: "e".repeat(40) },
                    ],
                  },
                },
              });
              if (command?.type !== "SpawnAgent") throw new Error("Missing sibling");
              const sent = await sendWake(() =>
                replayParkReceipt(db, rt.id, worker, bucket + worker, command.spawnIncarnationId),
              );
              expect(sent).toHaveProperty("gitConfig.legacyPark.siblings");
              return;
            }
            await sendWake();
            return;
          }
          const coord = ["coordinator", "adopt", "moved", "drift"].includes(mode);
          const target = coord ? f.coordinator.id : id;
          const branch = coord && mode !== "moved" ? "feature" : "task/worker";
          const prior = await parkOrdinary(
            db,
            f.taskId,
            target,
            rt.id,
            branch,
            bucket,
            snapshot,
            mode,
          );
          const sessionId = crypto.randomUUID();
          if (mode === "provisional") {
            await db
              .update(runtimes)
              .set({
                availableAdapters: [
                  { id: "codex", name: "Codex", models: [{ id: "gpt-5.5", efforts: [] }] },
                ],
              })
              .where(eq(runtimes.id, rt.id));
            await db
              .update(agents)
              .set({
                sessionId,
                sessionProvisional: true,
                agentConfig: { type: "codex", model: "gpt-5.5" },
              })
              .where(eq(agents.id, target));
          }
          if (mode.startsWith("pr-"))
            await db.insert(artifacts).values({
              ...(await allocateProjectArtifactSerial(db, f.taskId)),
              id: ulid(),
              type: "pr",
              taskId: f.taskId,
              prNumber: 5,
              prUrl: `https://github.com/o/${mode === "pr-wrong" ? "other" : "pinned"}/pull/5`,
              refData: {
                repository: { host: "github.com", provider: "github", forgeRepoId: "17" },
              },
            });
          if (["joint", "cleaned", "after-mark", "reply-lost"].includes(mode))
            await parkOrdinary(
              db,
              f.taskId,
              f.coordinator.id,
              rt.id,
              "feature",
              bucket,
              snapshot,
              mode,
              "f".repeat(40),
            );
          await db
            .update(projectGitRemotes)
            .set({ defaultBranch: "unrelated" })
            .where(eq(projectGitRemotes.id, remote.id));
          const clean = async () => {
            await db
              .update(agents)
              .set({ workspaceCleanedAt: new Date(), executionRepo: null })
              .where(eq(agents.id, f.coordinator.id));
          };
          if (mode === "cleaned") await clean();
          if (mode === "pin") {
            await updateTaskPolicy(db, f.taskId, { remoteId: null });
            await armAgentSpawnRepairInTransaction(db, {
              taskId: f.taskId,
              agentId: target,
              executionGeneration: 0,
              restartBudget: "manual_reset",
            });
            await sweepClaims(db);
            expect(await spawnChildren(db, f.taskId)).toHaveLength(0);
            expect((await db.select().from(agents).where(eq(agents.id, target)))[0]).toMatchObject({
              turnIncarnationId: prior,
              executionRepo: snapshot,
            });
            await updateTaskPolicy(db, f.taskId, { remoteId: remote.id });
          }
          const request = await armAgentSpawnRepairInTransaction(db, {
            taskId: f.taskId,
            agentId: target,
            executionGeneration: 0,
            restartBudget: "manual_reset",
          });
          if (!request) throw new Error("Missing request");
          await sweepClaims(db);
          const [child] = await spawnChildren(db, f.taskId);
          if (["pr-wrong", "adopt", "moved", "trailing"].includes(mode)) {
            expect(child).toBeUndefined();
            const [unchanged] = await db.select().from(agents).where(eq(agents.id, target));
            expect(unchanged).toMatchObject({ turnIncarnationId: prior, executionRepo: snapshot });
            return;
          }
          if (!child)
            throw new Error(
              "No child: " + JSON.stringify((await claims(db, f.taskId)).map((c) => c.lastError)),
            );
          if (coord)
            expect(child.payload).toMatchObject({ codeTargetLaunch: { mode: "preserve", branch } });
          if (mode === "joint")
            await db.update(roles).set({ isValidator: true }).where(eq(roles.id, f.workerRoleId));
          if (mode === "rotated") {
            const claims = () =>
              db
                .select()
                .from(pendingAgentInputs)
                .where(eq(pendingAgentInputs.targetAgentId, target));
            const before = await claims();
            await db.update(agents).set({ executionRepo: snapshot }).where(eq(agents.id, target));
            await runEffectSweep(db, { effectIds: [child.id] });
            const [after] = await spawnChildren(db, f.taskId);
            expect(await claims()).toEqual(before);
            expect(after).toMatchObject({
              state: "dead",
              lastError:
                "Parked checkout cannot start: its original repository or execution could not be verified",
            });
            expect((await db.select().from(agents).where(eq(agents.id, target)))[0]).toMatchObject({
              errorType: "spawn_failed",
              worktreePath: bucket + target,
            });
            expect(after).toMatchObject({
              id: child.id,
              dispatchedAt: null,
              spawnIncarnationId: child.spawnIncarnationId,
            });
            expect(
              vi.mocked(sendRuntimeCommand).mock.calls.some((c) => c[1].type === "SpawnAgent"),
            ).toBe(false);
            expect((await db.select().from(agents).where(eq(agents.id, target)))[0]).toMatchObject({
              executionRepo: snapshot,
              turnIncarnationId: child.spawnIncarnationId,
            });
            return;
          }
          const sent = vi.fn();
          vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
            const result = await acceptRuntimeCommand(...args).catch((error) => {
              if (
                mode === "reply-lost" &&
                error instanceof Error &&
                error.name === "RetiredParkSiblingError"
              )
                throw new CommandAckLostError({
                  message: "relay response lost",
                  runtimeId: rt.id,
                  commandId: String(args[4]),
                  commandType: "SpawnAgent",
                  dispatchedAt: new Date(),
                });
              if (mode === "after-mark" && error instanceof Error)
                throw restoreRuntimeRelayError(error);
              throw error;
            });
            if (mode === "cleanup-ack" && !sent.mock.calls.length) {
              sent("rejected");
              throw new CommandAckRejectedError(
                String(args[4]),
                "busy",
                "workspace_cleanup_in_progress",
              );
            }
            sent(args[1]);
            return result;
          });
          await runEffectSweep(db, {
            effectIds: [child.id],
            afterRuntimeDispatchMarked: async () => {
              if (mode === "after-mark" || mode === "reply-lost") await clean();
              if (mode === "drift")
                await db.update(agents).set({ branchName: "other" }).where(eq(agents.id, target));
            },
          });
          const [outcome] = await spawnChildren(db, f.taskId);
          const [witness] = await db
            .select()
            .from(spawnCredentialWitnesses)
            .where(eq(spawnCredentialWitnesses.effectId, child.id));
          expect(
            witness?.repoExpiries[0]?.legacyPark,
            outcome?.lastError ?? "missing witness",
          ).toEqual({
            runtimeId: rt.id,
            frozenRepoUrl: repoUrl,
            worktreePath: bucket + target,
            spawnIncarnationId: prior,
            executionGeneration: 0,
            publishedHeads: [],
          });
          if (mode === "reply-lost") {
            expect(sent).not.toHaveBeenCalled();
            expect(outcome?.dispatchedAt).toBeInstanceOf(Date);
            expect(outcome).toMatchObject({
              state: "ambiguous",
              attemptState: "dispatched",

              dispatchConnectionSeq: 1,
            });
            return;
          }
          if (mode === "cleanup-ack") {
            expect(outcome).toMatchObject({ state: "pending", dispatchedAt: null });
            await db
              .update(taskEffects)
              .set({ availableAt: new Date(0) })
              .where(eq(taskEffects.id, child.id));
            await runEffectSweep(db, {
              effectIds: [child.id],
              now: await effectRetryClock(db, { effectIds: [child.id] }),
            });
            expect(sent.mock.calls[1]?.[0]).toHaveProperty(
              "gitConfig.legacyPark.spawnIncarnationId",
              prior,
            );
            return;
          }
          if (mode === "cleaned" || mode === "after-mark") {
            expect(sent).toHaveBeenCalledTimes(1);
            expect(sent.mock.calls[0]?.[0]).not.toHaveProperty("gitConfig.legacyPark.siblings");
          }
          if (mode === "drift") {
            expect(sent).not.toHaveBeenCalled();
            return;
          }
          expect(sent.mock.calls[0]?.[0]).toMatchObject({
            type: "SpawnAgent",
            gitConfig: {
              repoUrl,
              assignedBranchOnly: true,
              worktree: { type: "Branch", branch, parentBranch: "main" },
              legacyPark: {
                spawnIncarnationId: prior,
                publishedHeads: [],
                localBranch: { branch, ...(mode === "notices" ? {} : { headSha: "e".repeat(40) }) },
                ...(mode === "joint"
                  ? {
                      siblings: [
                        {
                          agentId: String(f.coordinator.id),
                          branch: "feature",
                          headSha: "f".repeat(40),
                        },
                      ],
                    }
                  : {}),
              },
            },
          });
          if (mode === "provisional") {
            expect(sent.mock.calls[0]?.[0]).toMatchObject({
              adapterType: "codex",
              sessionId,
              sessionResumePolicy: "required",
            });
            if (!witness) throw new Error("Missing parked credential witness");
            await failParkedLaunch(witness, {
              error: "codex session establish: thread/resume returned a different thread",
              errorClass: "permanent",
            });
            const [failed] = await db.select().from(agents).where(eq(agents.id, id));
            expect(failed).toMatchObject({
              sessionProvisional: true,
              state: "errored",
              sessionId,
              executionRepo: { legacyPark: { spawnIncarnationId: prior, localBranch: { branch } } },
            });
            await dispatchManualAgentSpawn(db, {
              agentId: id,
              taskId: f.taskId,
              executionGeneration: witness.generation,
            });
            expect(sent.mock.calls[1]?.[0]).toMatchObject({
              type: "SpawnAgent",
              adapterType: "codex",
              sessionId,
              sessionResumePolicy: "required",
              gitConfig: { legacyPark: { spawnIncarnationId: prior, localBranch: { branch } } },
            });
          }
          if (mode === "joint") {
            const retry = await reissue(witness, child.id);
            expect(sent.mock.calls[1]?.[0]).toMatchObject({
              type: "SpawnAgent",
              spawnIncarnationId: retry?.spawnIncarnationId,
              gitConfig: {
                assignedBranchOnly: true,
                legacyPark: {
                  spawnIncarnationId: prior,
                  localBranch: { branch, headSha: "e".repeat(40) },
                  siblings: [{ agentId: String(f.coordinator.id), headSha: "f".repeat(40) }],
                },
              },
            });
          }
          if (mode === "ordinary") {
            await replayParkReceipt(
              db,
              rt.id,
              target,
              bucket + target,
              child.spawnIncarnationId ?? "",
            );
            await db
              .update(agents)
              .set({ state: "unknown", pid: null })
              .where(eq(agents.id, target));
            await dispatchManualAgentSpawn(db, {
              agentId: target,
              taskId: f.taskId,
              executionGeneration: 0,
            });
            expect(sent.mock.calls[1]?.[0]).toMatchObject({
              type: "SpawnAgent",
              gitConfig: { assignedBranchOnly: true },
            });
            expect(sent.mock.calls[1]?.[0]).not.toHaveProperty("gitConfig.legacyPark");
          }
          if (mode === "notices")
            expect(sent.mock.calls[0]?.[0]).not.toHaveProperty(
              "gitConfig.legacyPark.localBranch.headSha",
            );
          return;
        }
        if (mode === "ordered-wakes") {
          await exerciseParkedSiblings(db, f, rt.id, bucket, snapshot, effectiveRepoUrl);
          return;
        }
        await db.update(roles).set({ isValidator: true }).where(eq(roles.id, f.workerRoleId));
        if (defaultPort) {
          await db
            .update(agents)
            .set({
              runtimeId: rt.id,
              worktreePath: bucket + String(f.coordinator.id),
              executionProjectId: f.projectId,
              executionRepo: {
                ...snapshot,
                repoUrl: remote.repoUrl,
                effectiveRepoUrl: remote.repoUrl,
                verifiedOwner: {
                  provider: "github",
                  forgeOrigin: "https://github.com",
                  repositoryId: mode === "sibling-owner" ? "18" : "17",
                },
              },
            })
            .where(eq(agents.id, f.coordinator.id));
        }
        await db
          .update(agents)
          .set({
            runtimeId: rt.id,
            worktreePath,
            turnIncarnationId: incarnation,
            branchName: "validator",
            executionProjectId: f.projectId,
            executionRepo: snapshot,
          })
          .where(eq(agents.id, id));
        await db.update(runtimes).set({ connectionLeaseAt: new Date(0) });
        vi.mocked(isRuntimeConnected).mockReturnValue(false);
        await deliverAssignment(db, f, "review");
        vi.mocked(isRuntimeConnected).mockReturnValue(true);
        await db.update(runtimes).set({ connectionLeaseAt: new Date() });
        await makeClaimsAvailable(db, f.taskId);
        await sweepClaims(db);
        const children = await spawnChildren(db, f.taskId);
        if (mode === "missing" || mode === "conflict" || mode.startsWith("sibling-")) {
          expect(children).toHaveLength(0);
          const [saved] = await db.select().from(agents).where(eq(agents.id, id));
          expect(saved).toMatchObject({ executionRepo: snapshot, turnIncarnationId: incarnation });
          return;
        }
        const [child] = children;
        if (!child) throw new Error("Missing runtime spawn child");
        const park = {
          frozenRepoUrl: repoUrl,
          executionGeneration: 0,
          spawnIncarnationId: incarnation,
          worktreePath,
          runtimeId: rt.id,
          publishedHeads: [published],
        };
        const sent = vi.fn();
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          const result = await acceptRuntimeCommand(...args);
          sent(args[1]);
          return result;
        });
        const marked = vi.fn(async () => {
          if (mode === "stale-park")
            await db
              .update(agents)
              .set({
                executionRepo: sql`jsonb_set(${agents.executionRepo},'{legacyPark,spawnIncarnationId}',to_jsonb(${crypto.randomUUID()}::text))`,
              })
              .where(eq(agents.id, id));
        });
        await runEffectSweep(db, { effectIds: [child.id], afterRuntimeDispatchMarked: marked });
        const [outcome] = await spawnChildren(db, f.taskId);
        expect(marked, JSON.stringify([outcome?.state, outcome?.lastError])).toHaveBeenCalledOnce();
        const [witness] = await db
          .select()
          .from(spawnCredentialWitnesses)
          .where(eq(spawnCredentialWitnesses.effectId, child.id));
        expect(witness?.repoExpiries[0]?.legacyPark).toEqual(park);
        if (mode === "valid")
          expect(sent.mock.calls[0]?.[0]).toMatchObject({
            type: "SpawnAgent",
            gitConfig: {
              repoUrl: effectiveRepoUrl,
              legacyPark: park,
              verifiedOwner: {
                provider: "github",
                forgeOrigin: "https://github.com",
                repositoryId: "17",
              },
            },
          });
        else expect(sent).not.toHaveBeenCalled();
      } finally {
        mint.mockRestore();
        vi.unstubAllEnvs();
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("delivery-owned agent spawn claim", () => {
  it("survives the post-restart socket gap and spawns once the socket registers", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const workerId = s.worker?.id ?? 0;

      // The gap: `runtimes.status` still says connected, the socket registry
      // does not. This is what made `respawnAgent` throw in production.
      await db.update(runtimes).set({ connectionLeaseAt: new Date(0) });
      vi.mocked(isRuntimeConnected).mockReturnValue(false);

      expect(await deliverAssignment(db, s, "validate the plan")).toEqual({ outcome: "queued" });

      const queuedRows = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, workerId));
      expect(queuedRows).toHaveLength(1);

      const armed = await claims(db, s.taskId);
      expect(armed).toHaveLength(1);
      expect(armed[0]).toMatchObject({
        state: "pending",
        target: agentSpawnRepairTarget({ agentId: workerId, executionGeneration: 0 }),
      });
      // A first start is charged only after the socket becomes ready.
      expect(armed[0]?.payload).toMatchObject({
        restartBudget: "charge",
      });

      // Waiting for a socket must not burn a restart attempt: three deliveries
      // toward the lifetime cap would trip the breaker without a send.
      const [waiting] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(waiting?.autoStartCount).toBe(0);
      expect(waiting?.state).toBe("unknown");

      await makeClaimsAvailable(db, s.taskId);
      expect(await sweepClaims(db)).toMatchObject({ claimed: 1, completed: 0, failed: 0 });
      const [stillWaiting] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(stillWaiting?.autoStartCount).toBe(0);
      const [deferred] = await claims(db, s.taskId);
      expect(deferred?.state).toBe("pending");
      expect(deferred).toMatchObject({
        retryAttempts: 0,
        retryFirstFailedAt: null,
        lastError: null,
      });

      // The socket registers.
      await db.update(runtimes).set({ connectionLeaseAt: new Date() });
      vi.mocked(isRuntimeConnected).mockReturnValue(true);
      await makeClaimsAvailable(db, s.taskId);
      expect(await sweepClaims(db)).toMatchObject({ claimed: 1, completed: 1, failed: 0 });

      const [converted] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(converted?.autoStartCount).toBe(0);
      expect(await dispatchOnlySpawnChild(db, s.taskId)).toBe("accepted_unsettled");

      const [spawned] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(spawned?.state).toBe("unknown");
      expect(spawned?.runtimeId).not.toBeNull();
      expect(spawned?.autoStartCount).toBe(1);
      await db.update(agents).set({ pid: 4242 }).where(eq(agents.id, workerId));
      const [child] = await spawnChildren(db, s.taskId);
      expect(
        await settleExactRuntimeSpawnEffectFromEvidence(db, child?.id ?? "", {
          runtimeId: child?.runtimeId ?? "",
          agentId: workerId,
          executionGeneration: child?.executionGeneration ?? -1,
          spawnIncarnationId: child?.spawnIncarnationId ?? "",
        }),
      ).toBe(true);
      const [settled] = await claims(db, s.taskId);
      expect(settled?.state).toBe("succeeded");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("converts onto an idle runtime and sends nothing until it wakes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const workerId = s.worker?.id ?? 0;
      // Idle is written while the session is still open, then the process stops.
      await db.update(runtimes).set({ status: "idle" });

      expect(await deliverAssignment(db, s, "validate the plan")).toEqual({ outcome: "queued" });
      // The inline claim dispatch converts onto the idle runtime.
      expect((await claims(db, s.taskId))[0]?.state).toBe("succeeded");
      const [child] = await spawnChildren(db, s.taskId);
      const [idleRuntime] = await db.select().from(runtimes);
      expect(child).toMatchObject({
        state: "pending",
        dispatchedAt: null,
        runtimeId: idleRuntime?.id,
      });

      expect(await dispatchRuntimeSpawnEffectById(db, child?.id ?? "")).not.toBe(
        "accepted_unsettled",
      );
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      const [waiting] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(waiting).toMatchObject({ state: "unknown", autoStartCount: 0 });
      expect((await spawnChildren(db, s.taskId))[0]).toMatchObject({
        state: "pending",
        dispatchedAt: null,
      });

      await db.update(runtimes).set({ status: "connected", connectionLeaseAt: new Date() });
      expect(await dispatchRuntimeSpawnEffectById(db, child?.id ?? "")).toBe("accepted_unsettled");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reaches the cap only through real spawn attempts, never through a socket gap", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const workerId = s.worker?.id ?? 0;
      await markCrashed(db, workerId);
      // One attempt short of the breaker.
      await db
        .update(agents)
        .set({ autoStartCount: AUTO_START_MAX - 1 })
        .where(eq(agents.id, workerId));

      await db.update(runtimes).set({ connectionLeaseAt: new Date(0) });
      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      await deliverAssignment(db, s, "validate the plan");
      await makeClaimsAvailable(db, s.taskId);
      await sweepClaims(db);
      const [held] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(held?.autoStartCount).toBe(AUTO_START_MAX - 1);

      await db.update(runtimes).set({ connectionLeaseAt: new Date() });
      vi.mocked(isRuntimeConnected).mockReturnValue(true);
      await makeClaimsAvailable(db, s.taskId);
      expect(await sweepClaims(db)).toMatchObject({ claimed: 1, completed: 1, failed: 0 });
      expect(await dispatchOnlySpawnChild(db, s.taskId)).toBe("accepted_unsettled");
      const [spawned] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(spawned?.autoStartCount).toBe(AUTO_START_MAX);
      expect(spawned?.state).toBe("errored");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("kills the claim with a reason when the breaker refuses the respawn", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const workerId = s.worker?.id ?? 0;
      await markCrashed(db, workerId);
      await db.update(runtimes).set({ connectionLeaseAt: new Date(0) });
      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      await deliverAssignment(db, s, "validate the plan");

      // The circuit breaker fired while the claim was waiting.
      await db
        .update(agents)
        .set({ autoStartCount: AUTO_START_MAX })
        .where(eq(agents.id, workerId));
      await db.update(runtimes).set({ connectionLeaseAt: new Date() });
      vi.mocked(isRuntimeConnected).mockReturnValue(true);
      await makeClaimsAvailable(db, s.taskId);
      expect(await sweepClaims(db)).toMatchObject({ completed: 1 });
      expect(await dispatchOnlySpawnChild(db, s.taskId)).toBe("compensated");

      const [parent] = await claims(db, s.taskId);
      const [dead] = await spawnChildren(db, s.taskId);
      expect(parent?.state).toBe("succeeded");
      expect(dead?.state).toBe("dead");
      expect(dead?.lastError).toContain("budget is exhausted");
      expect(dead?.attemptState).toBe("claimed");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses to spawn when another owner took the agent live mid-recovery", async () => {
    // The window the fence exists for: the handler proves a runtime is
    // reachable, and a manual Start commits `working` before the respawn runs.
    // The pid only lands when the runtime acks, so a pid-based liveness check
    // sees nothing and would put a second SpawnAgent on the wire for one agent.
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const workerId = s.worker?.id ?? 0;
      const [rt] = await db.select({ id: runtimes.id }).from(runtimes).limit(1);
      await db
        .update(agents)
        .set({ state: "working", pid: null, runtimeId: rt?.id ?? null })
        .where(eq(agents.id, workerId));

      const attempt = await tryAutoRespawn(db, workerId, {
        expect: { executionGeneration: 0, states: ["unknown", "errored"] },
      });
      expect(attempt).toEqual({ ok: false, refused: "stale" });
      const spawns = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(([, command]) => command.type === "SpawnAgent");
      expect(spawns).toHaveLength(0);
      // No attempt spent on a row this claim no longer owns.
      const [untouched] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(untouched?.autoStartCount).toBe(0);
      expect(untouched?.state).toBe("working");

      // The binding check is the one under the agent row lock: a competing
      // spawner that already committed `working` loses the slot admission, so
      // the two callers cannot both reach SpawnAgent.
      const fenced = await transitionAgentToLive(db, {
        runtimeId: rt?.id ?? "",
        agentId: workerId,
        expectedExecutionGeneration: 0,
        expectedStates: ["unknown", "errored"],
        values: {},
        capacity: { kind: "unreserved" },
      });
      expect(fenced).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a manual Start that lost the row to the repair", async () => {
    // The other ordering: the claim commits `working` (pid still NULL, the
    // runtime has not acked) while a user's Start is already in flight. The
    // Start read a dead row, so without a fence its live transition accepts the
    // generation, sends a second SpawnAgent, and the loser's compensation can
    // mark the generation errored underneath the live process.
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const workerId = s.worker?.id ?? 0;
      const [rt] = await db.select({ id: runtimes.id }).from(runtimes).limit(1);
      const [observed] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(observed?.state).toBe("unknown");

      // The repair gets there first.
      const won = await transitionAgentToLive(db, {
        runtimeId: rt?.id ?? "",
        agentId: workerId,
        expectedExecutionGeneration: observed?.executionGeneration ?? 0,
        expectedStates: DEAD_SPAWN_STATES,
        values: { pid: null },
        capacity: { kind: "unreserved" },
      });
      expect(won?.state).toBe("working");
      expect(won?.pid).toBeNull();

      const spawn = await respawnAgent(db, workerId, {
        manual: true,
        expectedExecutionGeneration: observed?.executionGeneration ?? 0,
        expectedStates: DEAD_SPAWN_STATES,
      });
      expect(spawn).toBe("stale");
      const spawns = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(([, command]) => command.type === "SpawnAgent");
      expect(spawns).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("stands down while a declarative spawn attempt owns the agent", async () => {
    // `runtime_spawn` / `runtime_wake` are durable single owners too: one
    // leased effect row, retried by id. A claim that spawned beside one would
    // put a second SpawnAgent on the wire for the same generation.
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const workerId = s.worker?.id ?? 0;
      const [rt] = await db.select({ id: runtimes.id }).from(runtimes).limit(1);
      await db.update(runtimes).set({ connectionLeaseAt: new Date(0) });
      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      await deliverAssignment(db, s, "validate the plan");
      const [claim] = await claims(db, s.taskId);
      expect(claim?.state).toBe("pending");

      // A wake armed afterwards (dormancy, assess) takes the spawn over.
      await db.insert(taskEffects).values({
        id: ulid(),
        taskId: s.taskId,
        originKey: claim?.originKey ?? undefined,
        effectKind: "runtime_wake",
        target: String(workerId),
        runtimeId: rt?.id ?? "",
        agentId: String(workerId),
        executionGeneration: 0,
        spawnIncarnationId: "00000000-0000-4000-8000-000000000000",
        originCycle: claim?.originCycle ?? 1,
        payload: { reason: "test" },
      });

      await db.update(runtimes).set({ connectionLeaseAt: new Date() });
      vi.mocked(isRuntimeConnected).mockReturnValue(true);
      await makeClaimsAvailable(db, s.taskId);
      await runEffectSweep(db, {
        now: await effectRetryClock(db, { effectIds: [claim?.id ?? ""] }),
        effectIds: [claim?.id ?? ""],
        reconciliationProvider: reconcileRuntimeEffectOwner,
      });

      const [deferred] = await claims(db, s.taskId);
      expect(deferred?.state).toBe("succeeded");
      expect(await spawnChildren(db, s.taskId)).toHaveLength(0);
      const spawns = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(([, command]) => command.type === "SpawnAgent");
      expect(spawns).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("waits out a full runtime without spending the breaker", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const workerId = s.worker?.id ?? 0;
      await db.update(runtimes).set({ connectionLeaseAt: new Date(0) });
      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      await deliverAssignment(db, s, "validate the plan");
      await db.update(runtimes).set({ connectionLeaseAt: new Date() });
      vi.mocked(isRuntimeConnected).mockReturnValue(true);

      // One process fills the explicit one-agent limit.
      const [rt] = await db.select({ id: runtimes.id }).from(runtimes).limit(1);
      await db
        .update(runtimes)
        .set({ maxAgents: 1 })
        .where(eq(runtimes.id, rt?.id ?? ""));
      await db
        .update(agents)
        .set({ runtimeId: rt?.id ?? null, state: "working", pid: 9001 })
        .where(eq(agents.id, s.coordinator.id));

      await makeClaimsAvailable(db, s.taskId);
      const [parent] = await claims(db, s.taskId);
      expect(await sweepClaims(db)).toMatchObject({ completed: 1, failed: 0 });
      const [replacement] = await spawnChildren(db, s.taskId);
      expect(replacement).toMatchObject({
        demandAt: parent?.demandAt,
        demandOrderId: parent?.demandOrderId ?? parent?.id,
      });
      if (!replacement?.runtimeId) throw new Error("missing replacement runtime");
      vi.mocked(authorityForRuntime).mockReturnValue(
        sessionAuthority(replacement.runtimeId, "spawn-repair-connection", 1),
      );
      expect(await dispatchRuntimeSpawnEffectById(db, replacement.id)).toBe("retryable");
      const [waiting] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, replacement.id));
      expect(waiting).toMatchObject({
        state: "pending",
        retryAttempts: 0,
        retryFirstFailedAt: null,
        retryNotBefore: null,
        autoStartChargedAt: null,
      });
      expect(waiting?.capacityWaitingSince).toBeInstanceOf(Date);
      expect(waiting?.availableAt.getTime()).toBeGreaterThan(Date.now() + 50_000);
      const [held] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(held?.autoStartCount).toBe(0);
      await db
        .update(taskEffects)
        .set({ availableAt: new Date(0) })
        .where(eq(taskEffects.id, replacement.id));
      expect(
        await runEffectSweep(db, {
          kinds: ["runtime_spawn"],
          effectIds: [replacement.id],
          limit: 1,
        }),
      ).toMatchObject({ claimed: 1, failed: 0, completed: 0 });

      // Free the slot: the same claim spawns.
      await db.transaction(async (tx) => {
        await tx
          .update(agents)
          .set({ state: "unknown", pid: null })
          .where(eq(agents.id, s.coordinator.id));
        await recordTaskCardUpsert(tx, {
          taskId: s.taskId,
          projectId: s.projectId,
          writerKind: "agent",
        });
      });
      await db.transaction((tx) => wakeRuntimeSlotWaiters(tx, replacement.runtimeId ?? ""));
      const [awakened] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, replacement.id));
      expect(awakened?.availableAt.getTime()).toBeLessThanOrEqual(Date.now());
      expect(await dispatchRuntimeSpawnEffectById(db, replacement.id)).toBe("accepted_unsettled");
      await db.update(agents).set({ pid: 9002 }).where(eq(agents.id, workerId));
      expect(
        await settleExactRuntimeSpawnEffectFromEvidence(db, replacement.id, {
          runtimeId: replacement.runtimeId,
          agentId: workerId,
          executionGeneration: replacement.executionGeneration ?? -1,
          spawnIncarnationId: replacement.spawnIncarnationId ?? "",
        }),
      ).toBe(true);
      const [live] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(live?.state).toBe("unknown");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("settles without spawning when the agent came back on its own", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const workerId = s.worker?.id ?? 0;
      await db.update(runtimes).set({ connectionLeaseAt: new Date(0) });
      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      await deliverAssignment(db, s, "validate the plan");

      const [runtime] = await db.select({ id: runtimes.id }).from(runtimes).limit(1);
      await db
        .update(agents)
        .set({ state: "idle", pid: 4242, runtimeId: runtime?.id ?? null })
        .where(eq(agents.id, workerId));
      await db.update(runtimes).set({ connectionLeaseAt: new Date() });
      vi.mocked(isRuntimeConnected).mockReturnValue(true);
      await makeClaimsAvailable(db, s.taskId);
      expect(await sweepClaims(db)).toMatchObject({ claimed: 1, completed: 1 });

      const [settled] = await claims(db, s.taskId);
      expect(settled?.state).toBe("succeeded");
      const [untouched] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(untouched?.autoStartCount).toBe(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("kills an old-cycle request through its fence, never settling it from PID evidence", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const workerId = s.worker?.id ?? 0;
      await db.update(runtimes).set({ connectionLeaseAt: new Date(0) });
      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      await deliverAssignment(db, s, "validate the plan");

      const [runtime] = await db.select({ id: runtimes.id }).from(runtimes).limit(1);
      await db
        .update(agents)
        .set({ state: "idle", pid: 4242, runtimeId: runtime?.id ?? null })
        .where(eq(agents.id, workerId));
      // The task moved on to a new cycle: the request's origin no longer applies.
      await db
        .update(taskStates)
        .set({ cycle: sql`${taskStates.cycle} + 1` })
        .where(eq(taskStates.taskId, s.taskId));
      await db.update(runtimes).set({ connectionLeaseAt: new Date() });
      vi.mocked(isRuntimeConnected).mockReturnValue(true);
      await makeClaimsAvailable(db, s.taskId);
      await sweepClaims(db);

      const [settled] = await claims(db, s.taskId);
      expect(settled?.state).toBe("dead");
      expect(settled?.lastError).toContain("fence rejected");
      expect(await spawnChildren(db, s.taskId)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not charge a child until its first real send", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const workerId = s.worker?.id ?? 0;
      await markCrashed(db, workerId);
      await db.update(runtimes).set({ connectionLeaseAt: new Date(0) });
      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      await deliverAssignment(db, s, "validate after the dispatch crash");
      await db.update(runtimes).set({ connectionLeaseAt: new Date() });
      vi.mocked(isRuntimeConnected).mockReturnValue(true);
      await makeClaimsAvailable(db, s.taskId);
      expect(await sweepClaims(db)).toMatchObject({ claimed: 1, completed: 1 });
      const [child] = await spawnChildren(db, s.taskId);
      const [before] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(before?.autoStartCount).toBe(0);

      vi.mocked(authorityForRuntime).mockReturnValue(null);
      expect(await dispatchRuntimeSpawnEffectById(db, child?.id ?? "")).toBe("retryable");
      const [notCharged] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(notCharged?.autoStartCount).toBe(0);
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();

      const runtimeId = child?.runtimeId ?? "";
      await rearmEffect(db, child?.id ?? "", { predicate: eq(taskEffects.state, "pending") });
      vi.mocked(authorityForRuntime).mockReturnValue(
        sessionAuthority(runtimeId, "spawn-repair-connection", 1),
      );
      expect(
        await dispatchRuntimeSpawnEffectById(db, child?.id ?? "", {
          now: await effectRetryClock(db, { effectIds: [child?.id ?? ""] }),
        }),
      ).toBe("accepted_unsettled");

      const spawns = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(([, command]) => command.type === "SpawnAgent");
      expect(spawns).toHaveLength(1);
      const [owned] = await spawnChildren(db, s.taskId);
      expect(owned).toMatchObject({ state: "ambiguous", attemptState: "dispatched" });
      const [replayed] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(replayed).toMatchObject({ state: "errored", pid: null, autoStartCount: 1 });
      await db.update(agents).set({ pid: 5252 }).where(eq(agents.id, workerId));
      expect(
        await settleExactRuntimeSpawnEffectFromEvidence(db, child?.id ?? "", {
          runtimeId: child?.runtimeId ?? "",
          agentId: workerId,
          executionGeneration: child?.executionGeneration ?? -1,
          spawnIncarnationId: child?.spawnIncarnationId ?? "",
        }),
      ).toBe(true);
      const [settled] = await spawnChildren(db, s.taskId);
      expect(settled?.state).toBe("succeeded");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("settles without spawning when the queued input is gone", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const workerId = s.worker?.id ?? 0;
      await db.update(runtimes).set({ connectionLeaseAt: new Date(0) });
      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      await deliverAssignment(db, s, "validate the plan");
      await db.delete(pendingAgentInputs).where(eq(pendingAgentInputs.targetAgentId, workerId));

      await db.update(runtimes).set({ connectionLeaseAt: new Date() });
      vi.mocked(isRuntimeConnected).mockReturnValue(true);
      await makeClaimsAvailable(db, s.taskId);
      expect(await sweepClaims(db)).toMatchObject({ claimed: 1, completed: 1 });
      const [settled] = await claims(db, s.taskId);
      expect(settled?.state).toBe("succeeded");
      const [untouched] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(untouched?.state).toBe("unknown");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses an armed spawn whose owner was retired before dispatch", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const workerId = s.worker?.id ?? 0;
      await markCrashed(db, workerId);
      await db.update(runtimes).set({ connectionLeaseAt: new Date(0) });
      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      await deliverAssignment(db, s, "inspect the module");
      await db.update(runtimes).set({ connectionLeaseAt: new Date() });
      vi.mocked(isRuntimeConnected).mockReturnValue(true);
      await makeClaimsAvailable(db, s.taskId);
      expect(await sweepClaims(db)).toMatchObject({ claimed: 1, completed: 1 });
      const [child] = await spawnChildren(db, s.taskId);
      // The coordinator retires the worker between arming and dispatch.
      await db
        .update(agents)
        .set({ intentionalStopAt: new Date(), stopReason: "retired" })
        .where(eq(agents.id, workerId));

      let spawnsSent = 0;
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        await runSendBoundary(args, () => {
          if (args[1].type === "SpawnAgent") spawnsSent += 1;
        });
        return acceptRuntimeCommand(...args);
      });
      expect(await dispatchRuntimeSpawnEffectById(db, child?.id ?? "")).toBe("settled");

      // The send fence refuses the retired owner before anything leaves.
      expect(spawnsSent).toBe(0);
      const [refused] = await spawnChildren(db, s.taskId);
      expect(refused?.state).toBe("dead");
      const [agent] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(agent).toMatchObject({ stopReason: "retired", pid: null, autoStartCount: 0 });
      expect(agent?.state).not.toBe("errored");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("adds no second live claim for a repeated delivery, and lets a new generation arm its own", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const workerId = s.worker?.id ?? 0;
      await db.update(runtimes).set({ connectionLeaseAt: new Date(0) });
      vi.mocked(isRuntimeConnected).mockReturnValue(false);

      await deliverAssignment(db, s, "first");
      await deliverAssignment(db, s, "second");
      const live = (await claims(db, s.taskId)).filter((row) =>
        ["pending", "leased"].includes(row.state),
      );
      expect(live).toHaveLength(1);

      // A leased claim for the OLD generation must not block the new one: the
      // unique fence is per (task, target) and target carries the generation.
      await db
        .update(taskEffects)
        .set({ state: "leased", leaseToken: "held", leaseExpiresAt: new Date(Date.now() + 60_000) })
        .where(eq(taskEffects.id, live[0]?.id ?? ""));
      await db
        .update(agents)
        .set({ executionGeneration: 1, state: "unknown" })
        .where(eq(agents.id, workerId));

      await deliverAssignment(db, s, "after a fresh execution reset");
      const afterReset = (await claims(db, s.taskId)).filter((row) =>
        ["pending", "leased"].includes(row.state),
      );
      expect(afterReset).toHaveLength(2);
      expect(afterReset.map((row) => row.target).sort()).toEqual([
        `${String(workerId)}:0`,
        `${String(workerId)}:1`,
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not block a new generation behind an old claim waiting out its backoff", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const workerId = s.worker?.id ?? 0;
      await db.update(runtimes).set({ connectionLeaseAt: new Date(0) });
      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      await deliverAssignment(db, s, "first");

      // Still pending, but parked on backoff — the state a sweep leaves behind.
      const [parked] = await claims(db, s.taskId);
      expect(parked?.state).toBe("pending");

      await db
        .update(agents)
        .set({ executionGeneration: 3, state: "unknown" })
        .where(eq(agents.id, workerId));
      await deliverAssignment(db, s, "after a fresh execution reset");

      const live = (await claims(db, s.taskId)).filter((row) =>
        ["pending", "leased"].includes(row.state),
      );
      expect(live.map((row) => row.target).sort()).toEqual([
        `${String(workerId)}:0`,
        `${String(workerId)}:3`,
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("commits the claim and the queued row together or not at all", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const workerId = s.worker?.id ?? 0;
      await db.update(runtimes).set({ connectionLeaseAt: new Date(0) });
      vi.mocked(isRuntimeConnected).mockReturnValue(false);

      // Fail the transaction after the claim and the input have both been
      // written but before it commits. Neither may survive: the whole point is
      // that a queued row can never exist without its owner.
      let failed = false;
      const failing = new Proxy(db, {
        get(source, property, receiver): unknown {
          if (property !== "transaction") return Reflect.get(source, property, receiver);
          return async <T>(body: (tx: never) => Promise<T>): Promise<T> =>
            db.transaction(async (tx) => {
              const result = await body(tx as never);
              if (
                !failed &&
                typeof result === "object" &&
                result !== null &&
                (result as { kind?: string }).kind === "owned"
              ) {
                failed = true;
                throw new Error("forced failure after the owned write");
              }
              return result;
            });
        },
      }) as AppDb;

      await expect(deliverAssignment(failing, s, "validate the plan")).rejects.toThrow(
        "forced failure",
      );
      expect(failed).toBe(true);
      expect(await claims(db, s.taskId)).toHaveLength(0);
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, workerId)),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("spawns when a sweep beats the inline dispatch to the claim", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const workerId = s.worker?.id ?? 0;
      await db.update(runtimes).set({ connectionLeaseAt: new Date(0) });
      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      // The background sweep can only ever see a committed claim, and a
      // committed claim always has its input beside it.
      await deliverAssignment(db, s, "validate the plan");
      await db.update(runtimes).set({ connectionLeaseAt: new Date() });
      vi.mocked(isRuntimeConnected).mockReturnValue(true);
      await makeClaimsAvailable(db, s.taskId);
      await sweepClaims(db);

      const [spawned] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(spawned?.state).toBe("unknown");
      expect(spawned?.runtimeId).not.toBeNull();
      const settled = await db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, s.taskId),
            eq(taskEffects.effectKind, "runtime_spawn"),
            inArray(taskEffects.state, ["pending", "leased"]),
          ),
        );
      expect(settled).toHaveLength(1);
      expect(settled[0]?.state).toBe("pending");
      const [parent] = await claims(db, s.taskId);
      expect(parent?.state).toBe("succeeded");
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
      expect(await dispatchRuntimeSpawnEffectById(db, settled[0]?.id ?? "")).toBe(
        "accepted_unsettled",
      );
      const [live] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(live?.state).toBe("unknown");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("settles a CAS loser from exact PID evidence installed before compensation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const workerId = s.worker?.id ?? 0;
      await db.update(runtimes).set({ connectionLeaseAt: new Date(0) });
      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      await deliverAssignment(db, s, "recover with exact evidence");
      await db.update(runtimes).set({ connectionLeaseAt: new Date() });
      vi.mocked(isRuntimeConnected).mockReturnValue(true);
      await makeClaimsAvailable(db, s.taskId);
      await sweepClaims(db);
      const [child] = await spawnChildren(db, s.taskId);
      if (!child) throw new Error("missing runtime_spawn child");
      const leaseToken = ulid();
      await db
        .update(taskEffects)
        .set({ state: "leased", leaseToken, leaseExpiresAt: new Date(Date.now() + 30_000) })
        .where(eq(taskEffects.id, child.id));
      await db.update(agents).set({ pid: 711 }).where(eq(agents.id, workerId));
      const [leased] = await db.select().from(taskEffects).where(eq(taskEffects.id, child.id));
      if (!leased) throw new Error("missing leased child");

      await expect(
        settleRequestSpawnChildFailure(db, {
          effect: leased,
          leaseToken,
          error: "stale dispatcher lost",
        }),
      ).resolves.toBe("settled_from_evidence");
      const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, child.id));
      expect(settled).toMatchObject({ state: "succeeded", attemptState: "acked" });
      expect((await claims(db, s.taskId)).filter((row) => row.state === "pending")).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("settles exact PID evidence installed before the owner transaction", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const workerId = s.worker?.id ?? 0;
      await db.update(runtimes).set({ connectionLeaseAt: new Date(0) });
      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      await deliverAssignment(db, s, "recover across a late PID write");
      await db.update(runtimes).set({ connectionLeaseAt: new Date() });
      vi.mocked(isRuntimeConnected).mockReturnValue(true);
      await makeClaimsAvailable(db, s.taskId);
      await sweepClaims(db);
      const [child] = await spawnChildren(db, s.taskId);
      if (!child) throw new Error("missing runtime_spawn child");
      const leaseToken = ulid();
      const [leased] = await db
        .update(taskEffects)
        .set({ state: "leased", leaseToken, leaseExpiresAt: new Date(Date.now() + 30_000) })
        .where(eq(taskEffects.id, child.id))
        .returning();
      if (!leased) throw new Error("missing leased child");

      let injected = false;
      const raced = new Proxy(db, {
        get(source, property, receiver): unknown {
          if (property !== "transaction") return Reflect.get(source, property, receiver);
          return async <T>(body: (tx: never) => Promise<T>): Promise<T> => {
            await db.update(agents).set({ pid: 711 }).where(eq(agents.id, workerId));
            injected = true;
            return db.transaction((tx) => body(tx as never));
          };
        },
      }) as AppDb;

      await expect(
        settleRequestSpawnChildFailure(raced, {
          effect: leased,
          leaseToken,
          error: "dispatcher observed a definitive failure",
        }),
      ).resolves.toBe("settled_from_evidence");
      expect(injected).toBe(true);
      const [agent] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(agent).toMatchObject({ state: "unknown", pid: 711 });
      const [stillLeased] = await db.select().from(taskEffects).where(eq(taskEffects.id, child.id));
      expect(stillLeased).toMatchObject({ state: "succeeded", leaseToken: null });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not hand back a child after its dispatch marker advances", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      await db.update(runtimes).set({ connectionLeaseAt: new Date(0) });
      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      await deliverAssignment(db, s, "recover across a late dispatch marker");
      await db.update(runtimes).set({ connectionLeaseAt: new Date() });
      vi.mocked(isRuntimeConnected).mockReturnValue(true);
      await makeClaimsAvailable(db, s.taskId);
      await sweepClaims(db);
      const [child] = await spawnChildren(db, s.taskId);
      if (!child) throw new Error("missing runtime_spawn child");
      const leaseToken = ulid();
      const [failureSnapshot] = await db
        .update(taskEffects)
        .set({
          state: "leased",
          leaseToken,
          leaseExpiresAt: new Date(Date.now() + 30_000),
          attemptState: "claimed",
          dispatchedAt: null,
        })
        .where(eq(taskEffects.id, child.id))
        .returning();
      if (!failureSnapshot) throw new Error("missing leased child");
      await db
        .update(taskEffects)
        .set({ attemptState: "dispatched", dispatchedAt: new Date() })
        .where(eq(taskEffects.id, child.id));

      await expect(
        settleRequestSpawnChildFailure(db, {
          effect: failureSnapshot,
          leaseToken,
          error: "stale pre-dispatch failure",
        }),
      ).resolves.toBe("lost_lease");
      const [stillOwned] = await db.select().from(taskEffects).where(eq(taskEffects.id, child.id));
      expect(stillOwned).toMatchObject({
        state: "leased",
        leaseToken,
        attemptState: "dispatched",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("settles an unsent child without compensating the replacement incarnation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const workerId = s.worker?.id ?? 0;
      await db.update(runtimes).set({ connectionLeaseAt: new Date(0) });
      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      await deliverAssignment(db, s, "recover with mismatched evidence");
      await db.update(runtimes).set({ connectionLeaseAt: new Date() });
      vi.mocked(isRuntimeConnected).mockReturnValue(true);
      await makeClaimsAvailable(db, s.taskId);
      await sweepClaims(db);
      const [child] = await spawnChildren(db, s.taskId);
      if (!child) throw new Error("missing runtime_spawn child");
      const leaseToken = ulid();
      await db
        .update(taskEffects)
        .set({ state: "leased", leaseToken, leaseExpiresAt: new Date(Date.now() + 30_000) })
        .where(eq(taskEffects.id, child.id));
      await db
        .update(agents)
        .set({ pid: 712, turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, workerId));
      const [leased] = await db.select().from(taskEffects).where(eq(taskEffects.id, child.id));
      if (!leased) throw new Error("missing leased child");

      await expect(
        settleRequestSpawnChildFailure(db, {
          effect: leased,
          leaseToken,
          error: "stale dispatcher lost",
        }),
      ).resolves.toBe("applied");
      const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, child.id));
      expect(settled).toMatchObject({ state: "dead", leaseToken: null });
      const [agent] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(agent).toMatchObject({ pid: 712, state: "unknown" });
      expect(await claims(db, s.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["generation", "closed task", "looping", "competing lease", "dispatched"] as const)(
    "settles only an owned, unsent child with a moved owner: %s",
    async (scenario) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldNeverSpawnedWorker(db);
        const workerId = s.worker?.id ?? 0;
        await db.update(runtimes).set({ connectionLeaseAt: new Date(0) });
        vi.mocked(isRuntimeConnected).mockReturnValue(false);
        await deliverAssignment(db, s, "recover a superseded child");
        await db.update(runtimes).set({ connectionLeaseAt: new Date() });
        vi.mocked(isRuntimeConnected).mockReturnValue(true);
        await makeClaimsAvailable(db, s.taskId);
        await sweepClaims(db);
        const [child] = await spawnChildren(db, s.taskId);
        if (!child?.spawnIncarnationId) throw new Error("missing runtime_spawn child");

        if (scenario === "looping") {
          await db.update(taskEffects).set({ attempts: 80 }).where(eq(taskEffects.id, child.id));
        }
        const [replacement] = await db
          .update(agents)
          .set({ executionGeneration: sql`${agents.executionGeneration} + 1`, autoStartCount: 2 })
          .where(eq(agents.id, workerId))
          .returning();
        if (scenario === "closed task") {
          await db
            .update(taskStates)
            .set({
              phase: "closed",
              assessMode: "none",
              outcome: "abandoned",
              closureCause: "user",
              finishedAt: new Date(),
            })
            .where(eq(taskStates.taskId, s.taskId));
        }
        await db
          .update(pendingAgentInputs)
          .set({
            dispatchClaimedAt: new Date(),
            deliveryAttemptId: ulid(),
            sentSpawnIncarnationId: child.spawnIncarnationId,
          })
          .where(eq(pendingAgentInputs.targetAgentId, workerId));

        const [leased] = await claimEffects(db, {
          kinds: ["runtime_spawn"],
          effectIds: [child.id],
          limit: 1,
        });
        if (!leased) throw new Error("missing leased child");
        const competingLease = ulid();
        if (scenario === "competing lease") {
          await db
            .update(taskEffects)
            .set({ leaseToken: competingLease })
            .where(eq(taskEffects.id, child.id));
        }
        if (scenario === "dispatched") {
          await db
            .update(taskEffects)
            .set({ attemptState: "dispatched", dispatchedAt: new Date() })
            .where(eq(taskEffects.id, child.id));
        }

        const lost = scenario === "competing lease" || scenario === "dispatched";
        expect(await runEffectSweep(db, { claimedEffects: [leased] })).toMatchObject({
          claimed: 1,
          failed: lost ? 0 : 1,
          lostLease: lost ? 1 : 0,
        });
        const [settled] = await spawnChildren(db, s.taskId);
        expect(settled).toMatchObject({
          state: lost ? "leased" : "dead",
          leaseToken:
            scenario === "competing lease" ? competingLease : lost ? leased.leaseToken : null,
          attempts: scenario === "looping" ? 81 : 1,
        });
        const [current] = await db.select().from(agents).where(eq(agents.id, workerId));
        expect(current).toEqual(replacement);
        const [input] = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, workerId));
        expect(input?.sentSpawnIncarnationId).toBe(lost ? child.spawnIncarnationId : null);
        expect(await claims(db, s.taskId)).toHaveLength(1);
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("applies manual_reset only when the manual request mints its own child", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const workerId = s.worker?.id ?? 0;
      await db.update(agents).set({ autoStartCount: 3 }).where(eq(agents.id, workerId));

      await dispatchManualAgentSpawn(db, {
        taskId: s.taskId,
        agentId: workerId,
        executionGeneration: 0,
      });

      const [parent] = await claims(db, s.taskId);
      const [child] = await spawnChildren(db, s.taskId);
      expect(parent).toMatchObject({
        state: "succeeded",
        payload: { restartBudget: "manual_reset" },
      });
      expect(child).toMatchObject({
        state: "ambiguous",
        attemptState: "dispatched",
        payload: { restartBudget: "manual_reset", recoveryRequestId: parent?.id },
      });
      const [agent] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(agent).toMatchObject({ state: "unknown", autoStartCount: 0 });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("clears a retire marker when a manual Start mints its spawn", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const workerId = s.worker?.id ?? 0;
      await db
        .update(agents)
        .set({ intentionalStopAt: new Date(), stopReason: "retired" })
        .where(eq(agents.id, workerId));

      await dispatchManualAgentSpawn(db, {
        taskId: s.taskId,
        agentId: workerId,
        executionGeneration: 0,
      });

      const [child] = await spawnChildren(db, s.taskId);
      expect(child).toBeDefined();
      const [agent] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(agent).toMatchObject({ intentionalStopAt: null, stopReason: null });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("a manual Start joining an unsent recovery child makes it a manual reset", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const workerId = s.worker?.id ?? 0;
      await markCrashed(db, workerId);
      await db.update(agents).set({ autoStartCount: 1 }).where(eq(agents.id, workerId));
      await db.update(runtimes).set({ connectionLeaseAt: new Date(0) });
      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      await deliverAssignment(db, s, "automatic owner first");
      await db.update(runtimes).set({ connectionLeaseAt: new Date() });
      vi.mocked(isRuntimeConnected).mockReturnValue(true);
      await makeClaimsAvailable(db, s.taskId);
      await sweepClaims(db);
      const [before] = await spawnChildren(db, s.taskId);
      expect(before).toMatchObject({ state: "pending", payload: { restartBudget: "charge" } });

      await dispatchManualAgentSpawn(db, {
        taskId: s.taskId,
        agentId: workerId,
        executionGeneration: 0,
      });

      const [after] = await spawnChildren(db, s.taskId);
      expect(after).toMatchObject({
        id: before?.id,
        state: "ambiguous",
        payload: { restartBudget: "manual_reset" },
      });
      const [agent] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(agent?.autoStartCount).toBe(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("a manual Start joining a recovery child already sent resets the agent's counter", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const workerId = s.worker?.id ?? 0;
      await markCrashed(db, workerId);
      await db.update(agents).set({ autoStartCount: 1 }).where(eq(agents.id, workerId));
      await db.update(runtimes).set({ connectionLeaseAt: new Date(0) });
      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      await deliverAssignment(db, s, "automatic owner sent first");
      await db.update(runtimes).set({ connectionLeaseAt: new Date() });
      vi.mocked(isRuntimeConnected).mockReturnValue(true);
      await makeClaimsAvailable(db, s.taskId);
      await sweepClaims(db);
      const [pending] = await spawnChildren(db, s.taskId);
      if (!pending) throw new Error("missing recovery child");
      await dispatchRuntimeSpawnEffectById(db, pending.id);
      const [sent] = await spawnChildren(db, s.taskId);
      expect(sent).toMatchObject({ state: "ambiguous", payload: { restartBudget: "charge" } });
      const [charged] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(charged?.autoStartCount).toBe(2);

      await dispatchManualAgentSpawn(db, {
        taskId: s.taskId,
        agentId: workerId,
        executionGeneration: 0,
      });

      const [after] = await spawnChildren(db, s.taskId);
      expect(after).toMatchObject({ id: pending.id, payload: { restartBudget: "charge" } });
      const [agent] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(agent).toMatchObject({ autoStartCount: 0 });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("starts a pending child whose agent lost its checkout before its repository identity was saved", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      await mockFixtureGitProbe();
      const { s, workerId, child } = await pendingWorkerChild(db);
      await seedVerifiedGitTaskAgents(db, s);
      await removeUnverifiedCheckout(db, {
        agentId: workerId,
        projectId: s.projectId,
        sessionId: "saved-session",
      });
      expect(await dispatchRuntimeSpawnEffectById(db, child.id)).toBe("accepted_unsettled");
      expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command)).toMatchObject([
        {
          type: "SpawnAgent",
          sessionId: "saved-session",
          gitConfig: { repoUrl: FIXTURE_GIT_ROUTE.repoUrl },
        },
      ]);
      const [agent] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(agent).toMatchObject({
        errorType: null,
        executionRepo: { verifiedOwner: FIXTURE_GIT_ROUTE.verifiedOwner },
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    { used: 0, via: "inline" },
    { used: AUTO_START_MAX - 1, via: "inline" },
    { used: AUTO_START_MAX - 1, via: "sweep" },
    { used: AUTO_START_MAX, via: "sweep" },
  ] as const)(
    "counts a start that fails before the send and stops at the limit: $used used, $via",
    async ({ used, via }) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { s, workerId, child } = await pendingWorkerChild(db);
        await db.update(agents).set({ autoStartCount: used }).where(eq(agents.id, workerId));
        await db.update(runtimes).set({ availableAdapters: [] });

        await failStart(db, child.id, via);

        const stopped = used >= AUTO_START_MAX - 1;
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
        expect(await spawnChildren(db, s.taskId)).toMatchObject([{ state: "dead" }]);
        const [agent] = await db.select().from(agents).where(eq(agents.id, workerId));
        expect(agent).toMatchObject({
          state: "errored",
          autoStartCount: Math.min(used + 1, AUTO_START_MAX),
          errorType: stopped ? "restart_loop" : null,
        });
        expect((await claims(db, s.taskId)).filter((row) => row.state === "pending")).toHaveLength(
          stopped ? 0 : 1,
        );
        const refusals = (await db.select().from(events).where(eq(events.taskId, s.taskId))).filter(
          ({ eventType }) => eventType === "AutoRespawnRefused",
        );
        expect(refusals.map(({ payload }) => payload)).toMatchObject(
          stopped ? [{ limit: "auto_start_cap", attempts: AUTO_START_MAX }] : [],
        );
        const queued = () =>
          db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, workerId));
        expect(await queued()).toMatchObject([{ dispatchClaimedAt: null }]);
        if (!stopped) return;

        await ensureQueuedInputOwner(db, { taskId: s.taskId, agentId: workerId });
        expect((await claims(db, s.taskId)).filter((row) => row.state === "pending")).toEqual([]);
        expect(await queued()).toHaveLength(1);
      } finally {
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([
    { label: "runtime refused by the first check", used: AUTO_START_MAX - 1 },
    { label: "runtime refused by the preparation", used: AUTO_START_MAX - 1 },
    { label: "runtime refused by the preparation", used: AUTO_START_MAX },
    { label: "rejected fence", used: AUTO_START_MAX },
    { label: "manual start", used: AUTO_START_MAX },
  ] as const)(
    "never counts a start for another reason than its own failure: $label, $used used",
    async ({ label, used }) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { s, workerId, child } = await pendingWorkerChild(db);
        await db.update(agents).set({ autoStartCount: used }).where(eq(agents.id, workerId));
        const revoke = async () => {
          const [other] = await db
            .insert(users)
            .values({ id: ulid(), name: "Other", email: "other@example.com" })
            .returning({ id: users.id });
          await db.update(runtimes).set({ assigneeUserId: other?.id });
        };
        const respawn = lifecycle.respawnAgent;
        let error: RegExp;
        switch (label) {
          case "runtime refused by the first check":
            await revoke();
            error = /no longer reachable/;
            break;
          case "runtime refused by the preparation":
            await db
              .update(tasks)
              .set({ runtimeId: child.runtimeId })
              .where(eq(tasks.id, s.taskId));
            vi.spyOn(lifecycle, "respawnAgent").mockImplementationOnce(async (...args) => {
              await revoke();
              return respawn(...args);
            });
            error = /cannot start this task/;
            break;
          case "rejected fence":
            await db
              .update(taskEffects)
              .set({ originCycle: child.originCycle + 1 })
              .where(eq(taskEffects.id, child.id));
            error = /fence rejected/;
            break;
          case "manual start":
            await db
              .update(taskEffects)
              .set({
                payload: sql`${taskEffects.payload} || '{"restartBudget":"manual_reset"}'::jsonb`,
              })
              .where(eq(taskEffects.id, child.id));
            await db.update(runtimes).set({ availableAdapters: [] });
            error = /./;
            break;
        }
        await failStart(db, child.id, "sweep");
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
        const [dead] = await spawnChildren(db, s.taskId);
        expect(dead?.state).toBe("dead");
        expect(dead?.lastError).toMatch(error);
        const [agent] = await db.select().from(agents).where(eq(agents.id, workerId));
        expect(agent).toMatchObject({ autoStartCount: used, errorType: null });
      } finally {
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([
    { label: "the send used the last automatic start", reset: false },
    { label: "a user reset the count after the send", reset: true },
  ])("never counts a rejected send again: $label", async ({ reset }) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, workerId, child } = await pendingWorkerChild(db);
      await db
        .update(agents)
        .set({ autoStartCount: AUTO_START_MAX - 1 })
        .where(eq(agents.id, workerId));
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await runSendBoundary(args);
        if (reset)
          await db.transaction(async (tx) => {
            await tx.update(agents).set({ autoStartCount: 0 }).where(eq(agents.id, workerId));
            await clearAutoStartCharges(tx, { id: workerId, taskId: s.taskId });
          });
        throw new CommandAckRejectedError(String(args[4]), "preparation failed");
      });

      await failStart(db, child.id, "inline");

      expect(sendRuntimeCommand).toHaveBeenCalledOnce();
      const [agent] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(agent).toMatchObject({
        state: "errored",
        errorType: null,
        autoStartCount: reset ? 0 : AUTO_START_MAX,
      });
      expect((await claims(db, s.taskId)).filter((row) => row.state === "pending")).toHaveLength(1);
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it("charges each logical send after definitive failure hands ownership back", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const workerId = s.worker?.id ?? 0;
      await markCrashed(db, workerId);
      await db.update(runtimes).set({ connectionLeaseAt: new Date(0) });
      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      await deliverAssignment(db, s, "retry after negative acknowledgement");
      await db.update(runtimes).set({ connectionLeaseAt: new Date() });
      vi.mocked(isRuntimeConnected).mockReturnValue(true);
      await makeClaimsAvailable(db, s.taskId);
      await sweepClaims(db);
      const first = (await spawnChildren(db, s.taskId)).find((row) => row.state === "pending");
      if (!first) throw new Error("missing first child");
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await runSendBoundary(args);
        throw new CommandAckRejectedError(String(args[4]), "preparation failed");
      });

      await expect(dispatchRuntimeSpawnEffectById(db, first.id)).resolves.toBe("compensated");
      const [afterFailure] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(afterFailure).toMatchObject({ state: "errored", autoStartCount: 1 });
      expect((await claims(db, s.taskId)).filter((row) => row.state === "pending")).toHaveLength(1);

      vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
      await makeClaimsAvailable(db, s.taskId);
      expect(await sweepClaims(db)).toMatchObject({ claimed: 1, completed: 1 });
      const second = (await spawnChildren(db, s.taskId)).find((row) => row.state === "pending");
      expect(second?.id).not.toBe(first.id);
      await expect(dispatchRuntimeSpawnEffectById(db, second?.id ?? "")).resolves.toBe(
        "accepted_unsettled",
      );
      const [afterSecondSend] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(afterSecondSend?.autoStartCount).toBe(2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rolls back parent settlement, child mint, and owner mutation together", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const workerId = s.worker?.id ?? 0;
      await db.update(runtimes).set({ connectionLeaseAt: new Date(0) });
      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      await deliverAssignment(db, s, "atomic conversion");
      const [parent] = await claims(db, s.taskId);
      if (!parent) throw new Error("missing parent request");
      const leaseToken = ulid();
      const [leased] = await db
        .update(taskEffects)
        .set({ state: "leased", leaseToken, leaseExpiresAt: new Date(Date.now() + 30_000) })
        .where(eq(taskEffects.id, parent.id))
        .returning();
      if (!leased) throw new Error("missing leased request");
      await db.update(runtimes).set({ connectionLeaseAt: new Date() });
      vi.mocked(isRuntimeConnected).mockReturnValue(true);
      let forced = false;
      const failing = new Proxy(db, {
        get(source, property, receiver): unknown {
          if (property !== "transaction") return Reflect.get(source, property, receiver);
          return async <T>(body: (tx: never) => Promise<T>): Promise<T> =>
            db.transaction(async (tx) => {
              await body(tx as never);
              forced = true;
              throw new Error("forced handoff rollback");
            });
        },
      }) as AppDb;

      let conversionError: Error | undefined;
      try {
        await recoverAgentSpawn(failing, {
          taskId: s.taskId,
          identity: { agentId: workerId, executionGeneration: 0 },
          effect: leased,
        });
      } catch (error) {
        conversionError = error instanceof Error ? error : new Error(String(error));
      }
      const [stillParent] = await claims(db, s.taskId);
      expect(stillParent).toMatchObject({ state: "leased", leaseToken });
      expect(await spawnChildren(db, s.taskId)).toHaveLength(0);
      const [agent] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(agent).toMatchObject({ runtimeId: null, turnIncarnationId: null, state: "unknown" });
      expect(forced).toBe(true);
      expect(conversionError?.message).toContain("forced handoff rollback");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * The adopt writes a durable command receipt, and receipts outlive the
   * effects they guard. Its command id keys on (agent, generation, purpose)
   * only, so its payload hash must key on exactly that too. Let the caller's
   * restart budget into the hash and one budget-less adopt — a second delivery
   * to a dead agent — pins the receipt for that generation; every later manual
   * Start carries `manual_reset`, hashes differently under the same id, and
   * dies on `TaskStateReplayConflictError`. Nothing clears a receipt, so the
   * Start button never works again.
   */
  it("starts an agent whose generation already recorded a budget-less adopt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const workerId = s.worker?.id ?? 0;
      await db.update(runtimes).set({ connectionLeaseAt: new Date(0) });
      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      // The second delivery finds the first one's live claim and adopts it.
      await deliverAssignment(db, s, "first");
      await deliverAssignment(db, s, "second");
      await db.update(runtimes).set({ connectionLeaseAt: new Date() });
      vi.mocked(isRuntimeConnected).mockReturnValue(true);

      await dispatchManualAgentSpawn(db, {
        taskId: s.taskId,
        agentId: workerId,
        executionGeneration: 0,
      });

      const [child] = await spawnChildren(db, s.taskId);
      expect(child).toMatchObject({
        state: "ambiguous",
        attemptState: "dispatched",
        payload: { restartBudget: "manual_reset" },
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /** `hashTaskStatePayload` is JSON, which drops `undefined` members, while the
   * command id normalizes the same absent purpose to `pending_input`. Two
   * callers that mean the identical thing must not disagree. */
  it("treats an explicit pending_input purpose and an omitted one as one adopt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const identity = { taskId: s.taskId, agentId: s.worker?.id ?? 0, executionGeneration: 0 };
      const armed = await armAgentSpawnRepairInTransaction(db, identity);
      expect(armed).not.toBeNull();

      const explicit = await armAgentSpawnRepairInTransaction(db, {
        ...identity,
        purpose: "pending_input",
      });
      const omitted = await armAgentSpawnRepairInTransaction(db, identity);

      expect(explicit?.effectId).toBe(armed?.effectId);
      expect(omitted?.effectId).toBe(armed?.effectId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * Manual Start records its budget in the request payload, which is the only
   * copy that survives the inline dispatch failing over to the sweep. The
   * sweeper passes no budget of its own, so an exemption that reads the
   * caller's value instead of the resolved one throws the request away with
   * "no undelivered input is waiting" — a click that silently does nothing.
   */
  it("converts a manual-reset request swept with no queued input", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const armed = await armAgentSpawnRepairInTransaction(db, {
        taskId: s.taskId,
        agentId: s.worker?.id ?? 0,
        executionGeneration: 0,
        restartBudget: "manual_reset",
      });
      expect(armed).not.toBeNull();

      await makeClaimsAvailable(db, s.taskId);
      await sweepClaims(db);

      const [child] = await spawnChildren(db, s.taskId);
      expect(child).toMatchObject({ payload: { restartBudget: "manual_reset" } });
      const [parent] = await claims(db, s.taskId);
      expect(parent?.lastError).not.toBe("no undelivered input is waiting");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("holds the claim while a validator recycle stop is still armed", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const workerId = s.worker?.id ?? 0;
      // `respawnAgent` refuses this row, so a wire child could only die and
      // arm another request behind it. That loop ran for hours on the incident.
      await db
        .update(agents)
        .set({
          validatorRecycleToken: `validator:${String(workerId)}:recycle:0`,
          validatorRecycleStopConfirmedAt: null,
        })
        .where(eq(agents.id, workerId));
      await deliverAssignment(db, s, "validate the plan");
      await makeClaimsAvailable(db, s.taskId);

      expect(await sweepClaims(db)).toMatchObject({ claimed: 1, failed: 1 });
      expect(await spawnChildren(db, s.taskId)).toHaveLength(0);
      const held = await claims(db, s.taskId);
      expect(held).toHaveLength(1);
      expect(held[0]).toMatchObject({ state: "pending" });
      expect(held[0]?.lastError).toContain("validator recycle stop is still pending");

      // Once the arming is resolved the same claim converts and spawns.
      await db.update(agents).set({ validatorRecycleToken: null }).where(eq(agents.id, workerId));
      await makeClaimsAvailable(db, s.taskId);
      expect(await sweepClaims(db)).toMatchObject({ claimed: 1, completed: 1 });
      expect(await dispatchOnlySpawnChild(db, s.taskId)).toBe("accepted_unsettled");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("settles a held claim anyway once its task closes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const workerId = s.worker?.id ?? 0;
      await db
        .update(agents)
        .set({
          validatorRecycleToken: `validator:${String(workerId)}:recycle:0`,
          validatorRecycleStopConfirmedAt: null,
        })
        .where(eq(agents.id, workerId));
      await deliverAssignment(db, s, "validate the plan");
      // The arming sweep skips closed tasks, so a claim held on this row would
      // hold its live-claim slot for an agent nothing will ever spawn.
      await db
        .update(taskStates)
        .set({
          phase: "closed",
          assessMode: "none",
          outcome: "abandoned",
          closureCause: "user",
          finishedAt: new Date(),
        })
        .where(eq(taskStates.taskId, s.taskId));
      await makeClaimsAvailable(db, s.taskId);

      expect(await sweepClaims(db)).toMatchObject({ claimed: 1, completed: 1 });
      expect(await spawnChildren(db, s.taskId)).toHaveLength(0);
      const [settled] = await claims(db, s.taskId);
      expect(settled?.state).toBe("succeeded");
      expect(settled?.lastError).toBe("task is closed");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("input against an idle rest", () => {
  type Stop =
    | "none"
    | "stop_agent"
    | "retired"
    | "recycle"
    | "freeze"
    | "repo_invalidated"
    | "nudge_loop"
    | "quota"
    | "closed";

  async function restWith(db: AppDb, s: ScaffoldResult, stop: Stop) {
    const workerId = s.worker?.id ?? 0;
    const [runtime] = await db.select({ id: runtimes.id }).from(runtimes);
    const now = new Date();
    // Seeded invariant: an absent idle-rested target whose dispatched stop is dead.
    await db
      .update(agents)
      .set({
        runtimeId: runtime?.id ?? null,
        sessionId: "rested-session",
        stopReason: "idle_ttl",
        intentionalStopAt: now,
        ...(stop === "stop_agent" ? { shutdownRequestedAt: now, stopReason: "user_stop" } : {}),
        ...(stop === "retired" ? { stopReason: "retired" } : {}),
        ...(stop === "recycle"
          ? { validatorRecycleToken: `validator:${String(workerId)}:recycle:0` }
          : {}),
        ...(stop === "freeze" ? { goalAcceptanceFreezeToken: crypto.randomUUID() } : {}),
        ...(stop === "repo_invalidated"
          ? { state: "errored" as const, errorType: "execution_repo_invalidated" }
          : {}),
        ...(stop === "nudge_loop" ? { state: "errored" as const, errorType: "nudge_loop" } : {}),
        ...(stop === "quota"
          ? {
              retryNotBefore: new Date(now.getTime() - 1_000),
              retryReason: "quota_exceeded" as const,
            }
          : {}),
      })
      .where(eq(agents.id, workerId));
    if (stop === "quota")
      await db
        .update(projects)
        .set({ autoResumeOnQuota: false })
        .where(eq(projects.id, s.projectId));
    if (stop === "closed")
      await db
        .update(taskStates)
        .set({
          phase: "closed",
          assessMode: "none",
          outcome: "abandoned",
          closureCause: "user",
          finishedAt: now,
        })
        .where(eq(taskStates.taskId, s.taskId));
  }

  it.each<{ stop: Stop; starts: boolean }>([
    { stop: "none", starts: true },
    { stop: "stop_agent", starts: false },
    { stop: "retired", starts: false },
    { stop: "recycle", starts: false },
    { stop: "freeze", starts: false },
    { stop: "repo_invalidated", starts: false },
    { stop: "nudge_loop", starts: false },
    { stop: "quota", starts: false },
    { stop: "closed", starts: false },
  ])("starts the agent only without a deliberate stop: $stop", async ({ stop, starts }) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      await restWith(db, s, stop);
      await deliverAssignment(db, s, "work after the rest");
      await makeClaimsAvailable(db, s.taskId);
      await sweepClaims(db);
      await runEffectSweep(db, { kinds: ["runtime_spawn"] });
      await flushBackgroundWork();
      expect(await spawnChildren(db, s.taskId)).toHaveLength(starts ? 1 : 0);
      expect(
        vi.mocked(sendRuntimeCommand).mock.calls.filter(([, c]) => c.type === "SpawnAgent"),
      ).toHaveLength(starts ? 1 : 0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("spawn request phase routing", () => {
  it("does not arm or convert an ordinary spawn request while dormant", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldNeverSpawnedWorker(db);
      const workerId = s.worker?.id ?? 0;
      await db.insert(pendingAgentInputs).values({
        id: ulid(),
        taskId: s.taskId,
        targetAgentId: workerId,
        payload: "queued before dormancy",
        kind: "review_notice",
      });
      const armed = await armAgentSpawnRepairInTransaction(db, {
        taskId: s.taskId,
        agentId: workerId,
        executionGeneration: 0,
      });
      if (armed === null) throw new Error("spawn request missing");
      const leaseToken = ulid();
      const [leased] = await db
        .update(taskEffects)
        .set({ state: "leased", leaseToken, leaseExpiresAt: new Date(Date.now() + 30_000) })
        .where(eq(taskEffects.id, armed.effectId))
        .returning();
      if (leased === undefined) throw new Error("leased spawn request missing");
      await db
        .update(taskStates)
        .set({ phase: "assess", assessMode: "dormant" })
        .where(eq(taskStates.taskId, s.taskId));

      await expect(
        recoverAgentSpawn(db, {
          taskId: s.taskId,
          identity: { agentId: workerId, executionGeneration: 0 },
          effect: leased,
        }),
      ).resolves.toEqual({
        outcome: "retryable",
        reason: "task is waiting for its dormant wake owner",
      });
      expect(await spawnChildren(db, s.taskId)).toHaveLength(0);

      await db
        .update(taskEffects)
        .set({ state: "succeeded", leaseToken: null, leaseExpiresAt: null })
        .where(eq(taskEffects.id, armed.effectId));
      await deliverAssignment(db, s, "dormant input without a parked episode");
      expect((await claims(db, s.taskId)).filter((claim) => claim.state !== "succeeded")).toEqual(
        [],
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

it("binds an errored agent's request attempt to its new incarnation before live evidence", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const s = await scaffoldNeverSpawnedWorker(db);
    if (!s.worker) throw new Error("worker missing");
    await db
      .update(agents)
      .set({ state: "errored", turnIncarnationId: crypto.randomUUID() })
      .where(eq(agents.id, s.worker.id));
    const request = await armAgentSpawnRepairInTransaction(db, {
      taskId: s.taskId,
      agentId: s.worker.id,
      executionGeneration: 0,
      restartBudget: "manual_reset",
    });
    if (!request) throw new Error("request missing");
    const attempt = () => resolveAgentCommandAttempts(db, s.taskId, [request.effectId]);
    expect(await attempt()).toEqual([
      expect.objectContaining({
        attemptId: request.effectId,
        state: "pending",
        incarnationId: null,
      }),
    ]);
    await makeClaimsAvailable(db, s.taskId);
    await sweepClaims(db);
    const [child] = await spawnChildren(db, s.taskId);
    expect(child?.spawnIncarnationId).toBeTruthy();
    expect(await attempt()).toEqual([
      expect.objectContaining({
        attemptId: request.effectId,
        state: "converted",
        incarnationId: child?.spawnIncarnationId,
      }),
    ]);
    await db.update(agents).set({ state: "idle", pid: 4242 }).where(eq(agents.id, s.worker.id));
    expect(await attempt()).toEqual([
      expect.objectContaining({
        attemptId: request.effectId,
        state: "live",
        incarnationId: child?.spawnIncarnationId,
      }),
    ]);
  } finally {
    await destroyTestDatabase(pglite);
  }
});

describe("request attempt after its process stops being current", () => {
  async function convertedRequest(db: AppDb) {
    const s = await scaffoldNeverSpawnedWorker(db);
    const worker = s.worker;
    if (!worker) throw new Error("worker missing");
    await db
      .update(agents)
      .set({ state: "errored", turnIncarnationId: crypto.randomUUID() })
      .where(eq(agents.id, worker.id));
    const request = await armAgentSpawnRepairInTransaction(db, {
      taskId: s.taskId,
      agentId: worker.id,
      executionGeneration: 0,
      restartBudget: "manual_reset",
    });
    if (!request) throw new Error("request missing");
    await makeClaimsAvailable(db, s.taskId);
    await sweepClaims(db);
    const [child] = await spawnChildren(db, s.taskId);
    if (!child?.spawnIncarnationId || !child.runtimeId) throw new Error("child missing");
    const attempt = async () =>
      (await resolveAgentCommandAttempts(db, s.taskId, [request.effectId]))[0];
    return { worker, request, child, attempt };
  }

  it("ends a snapshot-confirmed start through idle park and replacement", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { worker, request, child, attempt } = await convertedRequest(db);
      // ActiveAgents reconciliation projects the process and settles the start
      // effect without any AgentLifecycleSpawned event.
      await db
        .update(agents)
        .set({ state: "idle", pid: 4242, runtimeId: child.runtimeId })
        .where(eq(agents.id, worker.id));
      expect(
        await settleRuntimeSpawnEffectsFromEvidence(db, {
          runtimeId: child.runtimeId ?? "",
          agentId: worker.id,
          executionGeneration: 0,
          spawnIncarnationId: child.spawnIncarnationId ?? "",
        }),
      ).toContain(child.id);
      expect(await attempt()).toMatchObject({ state: "live" });
      await db
        .update(agents)
        .set({ state: "unknown", pid: null, stopReason: "idle_ttl" })
        .where(eq(agents.id, worker.id));
      expect(await attempt()).toMatchObject({
        attemptId: request.effectId,
        state: "ended",
        incarnationId: child.spawnIncarnationId,
        agentLive: false,
      });
      await db
        .update(agents)
        .set({ state: "idle", pid: 5151, turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, worker.id));
      expect(await attempt()).toMatchObject({ state: "ended" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("stays dead when the replaced start never settled from process evidence", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { worker, attempt } = await convertedRequest(db);
      await db
        .update(agents)
        .set({ state: "idle", pid: 5151, turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, worker.id));
      expect(await attempt()).toMatchObject({ state: "dead" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

it("defers a db_repair parent conversion before creating or charging a spawn child", async () => {
  const { db, pglite } = await createTestDatabase();
  let restoreCapacity: (() => void) | undefined;
  try {
    const s = await scaffoldNeverSpawnedWorker(db);
    if (!s.worker) throw new Error("worker missing");
    const identity = { agentId: s.worker.id, executionGeneration: 0 };
    const [before] = await db
      .insert(taskEffects)
      .values({
        id: ulid(),
        taskId: s.taskId,
        effectKind: "db_repair",
        target: agentSpawnRepairTarget(identity),
        originCycle: 1,
        payload: { repairKey: agentSpawnRepairKey(identity) },
        availableAt: new Date(0),
        attempts: 2,
        retryAttempts: 1,
        retryFirstFailedAt: new Date(Date.now() - 1000),
      })
      .returning();
    if (!before) throw new Error("parent missing");
    const [claimed] = await claimEffects(db, {
      limit: 1,
      kinds: ["db_repair"],
      now: await effectRetryClock(db, { kinds: ["db_repair"] }),
    });
    if (!claimed) throw new Error("parent claim missing");
    const capacity = vi
      .spyOn(runtimeCapacity, "lockPlaceableRuntimeCapacity")
      .mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "55P03" }));
    restoreCapacity = () => {
      capacity.mockRestore();
    };
    const outcome = await EFFECT_HANDLERS.db_repair(claimed, { db });
    expect(outcome).toEqual({ outcome: "contention_waiting", site: "spawn request conversion" });
    const counts = await runEffectSweep(db, {
      claimedEffects: [claimed],
      handlers: { ...EFFECT_HANDLERS, db_repair: () => Promise.resolve(outcome) },
    });
    expect(counts.failed).toBe(0);
    const [after] = await db.select().from(taskEffects).where(eq(taskEffects.id, before.id));
    expect(after).toMatchObject({
      state: "pending",
      attempts: before.attempts,
      retryAttempts: before.retryAttempts,
      retryFirstFailedAt: before.retryFirstFailedAt,
    });
    expect(await spawnChildren(db, s.taskId)).toEqual([]);
    const [agent] = await db.select().from(agents).where(eq(agents.id, s.worker.id));
    expect(agent).toMatchObject({ state: "unknown", autoStartCount: 0 });
  } finally {
    restoreCapacity?.();
    await destroyTestDatabase(pglite);
  }
});
