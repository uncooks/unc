import { RuntimeGitProvider } from "@/server/git/provider";
import { ExecutionRepoUnavailableError } from "@/server/engine/agent-execution-repo";
import {
  FIXTURE_GIT_ROUTE,
  fixtureGitProbe,
  seedVerifiedGitCoordinator,
} from "../helpers/verified-git-execution";
import { RepoNotReadyError } from "@/server/git/repo-not-ready";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import {
  accountIntegrationProjects,
  accountIntegrations,
  agents,
  events,
  projectGitRemotes,
  projects,
  runtimes,
  spawnCredentialWitnesses,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { flushBackgroundWork } from "@/server/engine/background";
import { contentionRetryClock } from "@/server/db/retry";
import { runWithTickWatchdog, TickWatchdogExpiredError } from "@/server/lib/tick-watchdog";
import * as stateDecisions from "@/server/logging/state-decisions";
import { DUE_WORK_CLAIM_WATCHDOG_MS, runDueWorkJobBatch } from "@/server/scheduler/due-work";
import { registerSchedulerDueWorkJobs } from "@/server/scheduler/due-work-jobs";
import { spawnCoordinatorAndDeliverTask } from "@/server/engine/scheduled-dispatch";
import * as remoteCredentials from "@/server/git/remote-credentials";
import { getForgeTokenMinter } from "@/server/git/forge-token-minter";
import { GITHUB_APP_OPERATION_PERMISSIONS } from "@/server/git/github-app/operation-permissions";
import { restoreRuntimeRelayError } from "@/server/replica/runtime";
import { RuntimeDrainingError } from "@/server/runtime/command-errors";
import { CommandAckRejectedError, sendRuntimeCommand } from "@/server/runtime/commands";
import * as commands from "@/server/runtime/commands";
import {
  isRuntimeConnected,
  runtimeHasCapability,
  authorityForRuntime,
  markRuntimeReady,
} from "@/server/runtime/connection";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import {
  deferredPostCommitWork,
  type DeferredPostCommitWork,
} from "@/server/task-state/effects/deferred-dispatch";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { dispatchRuntimeSpawnEffectById } from "@/server/task-state/effects/runtime-spawn";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installTestCodeTarget } from "../helpers/code-target";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { barrier } from "../helpers/postgres";
import {
  checkedSpyOn,
  acceptRuntimeCommand,
  runSendBoundary,
} from "../helpers/runtime-command-mocks";
import { createTestRuntime, setRuntimeStateStream } from "../helpers/runtime-fixtures";
import {
  TEST_STREAM_EPOCH,
  activeAgentsSignal,
  identifiedRuntimeSignal,
  testSignalContext,
} from "../helpers/runtime-signal";

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });
let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  checkedSpyOn(commands, "sendRuntimeCommand").mockImplementation(acceptRuntimeCommand);
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
  vi.mocked(runtimeHasCapability).mockReturnValue(true);
  vi.mocked(authorityForRuntime).mockImplementation((id) => sessionAuthority(id, `test:${id}`, 1));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await flushBackgroundWork();
  await destroyTestDatabase(pglite);
});
async function effect(id: string) {
  const [row] = await db.select().from(taskEffects).where(eq(taskEffects.id, id));
  if (!row) throw new Error("missing first-start effect");
  return row;
}
async function fixture(target = false, proof: "verified" | "missing" | "conflicting" = "verified") {
  const s = await scaffoldTask(db, {
    taskStatus: "created",
    withWorker: false,
    coordinatorState: "unknown",
  });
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
  await db
    .update(runtimes)
    .set({
      status: "connected",
      connectionLeaseAt: new Date(),
      activeConnectionId: `test:${runtimeId}`,
      activeConnectionSeq: 1,
      lastUsageProbeAt: new Date(),
    })
    .where(eq(runtimes.id, runtimeId));
  await setRuntimeStateStream(db, runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
  markRuntimeReady(runtimeId, `test:${runtimeId}`, 1);
  if (proof !== "missing") await seedVerifiedGitCoordinator(db, s);
  if (proof === "conflicting")
    await db
      .update(projectGitRemotes)
      .set({ forgeRepoId: "456" })
      .where(eq(projectGitRemotes.projectId, s.projectId));
  vi.spyOn(RuntimeGitProvider.prototype, "probe").mockImplementation(fixtureGitProbe);
  vi.spyOn(RuntimeGitProvider.prototype, "checkStartBranch").mockResolvedValue({
    signing: { ok: true, value: { requiresSignedCommits: false } },
    existence: { ok: true, value: { exists: true } },
  });
  vi.spyOn(RuntimeGitProvider.prototype, "branchRules").mockResolvedValue({
    requiresSignedCommits: false,
  });
  vi.spyOn(RuntimeGitProvider.prototype, "checkBranch").mockResolvedValue({ exists: true });
  if (target)
    await installTestCodeTarget(db, s.taskId, {
      forgeRepoId: FIXTURE_GIT_ROUTE.verifiedOwner.repositoryId,
      branch: "feature/trigger-head",
      remoteHeadSha: null,
    });
  const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
  const [project] = await db.select().from(projects).where(eq(projects.id, s.projectId));
  const [coordinator] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
  if (!coordinator || !task || !project) throw new Error("missing first-start owner");
  await deferredPostCommitWork.run([], () =>
    spawnCoordinatorAndDeliverTask(db, {
      task,
      project,
      coordinatorRoleId: coordinator.roleId,
      rt: { id: runtimeId },
      spawnConfig: coordinator.agentConfig,
      autoResumeOnQuota: true,
      action: { commandId: `first-start:${s.taskId}` },
      ingress: "browser",
      existingAgent: coordinator,
    }),
  );
  const [spawn] = await db
    .select()
    .from(taskEffects)
    .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_spawn")));
  if (!spawn) throw new Error("missing spawn");
  return { ...s, runtimeId, spawn };
}
async function fail(
  s: Awaited<ReturnType<typeof fixture>>,
  errorClass:
    | "transient"
    | "permanent"
    | "auth_rejected"
    | "remote_head_moved"
    | "shutdown_cancelled" = "transient",
  error = "git fetch returned 503",
  failedRepoUrl?: string,
) {
  const spawn = await effect(s.spawn.id);
  await handleRuntimeSignal(
    identifiedRuntimeSignal({
      type: "SpawnFailed",
      agentId: String(s.coordinator.id),
      executionGeneration: spawn.executionGeneration,
      spawnIncarnationId: spawn.spawnIncarnationId,
      error,
      errorClass,
      failedRepoUrl,
    }),
    testSignalContext({
      runtimeId: s.runtimeId,
      connectionId: `test:${s.runtimeId}`,
      signalId: crypto.randomUUID(),
      sessionAuthority: sessionAuthority(s.runtimeId, `test:${s.runtimeId}`, 1),
    }),
  );
}
async function spawnFailedPayloads(taskId: string) {
  const rows = await db
    .select({ payload: events.payload })
    .from(events)
    .where(and(eq(events.taskId, taskId), eq(events.eventType, "SpawnFailed")))
    .orderBy(events.id);
  return rows.map((row) => row.payload as { errorClass?: string; retryAt?: string });
}
async function assertOpenFirstStart(s: Awaited<ReturnType<typeof fixture>>) {
  expect(
    (await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0]?.outcome,
  ).toBeNull();
}
async function firstStartCount(s: Awaited<ReturnType<typeof fixture>>) {
  const [owner] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
  if (!owner) throw new Error("missing first-start owner");
  return owner.autoStartCount;
}

async function dispatchRetry(s: Awaited<ReturnType<typeof fixture>>) {
  const retry = await effect(s.spawn.id);
  await db
    .update(runtimes)
    .set({ connectionLeaseAt: retry.availableAt })
    .where(eq(runtimes.id, s.runtimeId));
  await runEffectSweep(db, { effectIds: [retry.id], now: retry.availableAt });
}

it.each(["missing", "conflicting"] as const)(
  "refuses %s frozen Git ownership without retargeting",
  async (proof) => {
    await expect(fixture(false, proof)).rejects.toThrow(ExecutionRepoUnavailableError);
    const [agent] = await db.select().from(agents);
    if (proof === "missing") expect(agent?.executionRepo).toBeNull();
    else expect(agent?.executionRepo).toMatchObject(FIXTURE_GIT_ROUTE);
    expect(
      await db.select().from(taskEffects).where(eq(taskEffects.effectKind, "runtime_spawn")),
    ).toEqual([]);
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  },
);

describe("first-start transient SpawnFailed", () => {
  it.each([false, true])(
    "reports terminal preparation only if the spawn still owns its lease (lost=%s)",
    async (lost) => {
      const s = await fixture();
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        await runSendBoundary(args);
        if (lost)
          await db
            .update(taskEffects)
            .set({ leaseToken: ulid() })
            .where(eq(taskEffects.id, s.spawn.id));
        throw new CommandAckRejectedError(
          "spawn-ack",
          "private runtime diagnostic",
          undefined,
          "auth_rejected",
        );
      });
      await dispatchRuntimeSpawnEffectById(db, s.spawn.id);
      const failures = await db
        .select({ agentId: events.agentId, payload: events.payload, dedupeKey: events.dedupeKey })
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemExternalFailed")));
      expect(failures).toEqual(
        lost
          ? []
          : [
              {
                agentId: s.coordinator.id,
                dedupeKey: `spawn-preparation-failed:${String(s.coordinator.id)}:${String(s.spawn.executionGeneration)}:${s.spawn.spawnIncarnationId ?? ""}`,
                payload: {
                  type: "SystemExternalFailed",
                  operation: "spawn_preparation",
                  reason:
                    "Repository access is missing or was revoked. Reconnect the credential in Project settings › Repository & Git, then retry",
                },
              },
            ],
      );
    },
  );

  it("does not duplicate a repo_not_ready spawn marker with a preparation row", async () => {
    const s = await fixture();
    vi.spyOn(remoteCredentials, "prepareExecutionFetchCredential").mockRejectedValueOnce(
      new RepoNotReadyError("test-repo", []),
    );
    await dispatchRuntimeSpawnEffectById(db, s.spawn.id);
    const [agent] = await db
      .select({ errorType: agents.errorType })
      .from(agents)
      .where(eq(agents.id, s.coordinator.id));
    expect(agent?.errorType).toBe("repo_not_ready");
    expect(
      await db
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemExternalFailed"))),
    ).toEqual([]);
  });

  it.each([false, true])(
    "rearms the same effect with a fresh command identity, failure while leased=%s",
    async (leased) => {
      const s = await fixture();
      if (leased) {
        vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
          await runSendBoundary(args);
          expect((await effect(s.spawn.id)).state).toBe("leased");
          await fail(s);
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: args[4] ?? "test",
            accepted: true,
          };
        });
        expect(await dispatchRuntimeSpawnEffectById(db, s.spawn.id)).toBe("stale");
      } else {
        expect(await dispatchRuntimeSpawnEffectById(db, s.spawn.id)).toBe("accepted_unsettled");
        await fail(s);
      }
      const retry = await effect(s.spawn.id);
      expect(retry).toMatchObject({
        state: "pending",
        attemptState: null,
        dispatchedAt: null,
        leaseToken: null,
        leaseExpiresAt: null,
        payload: { firstStart: true, transientRetries: 1 },
      });
      expect(retry.spawnIncarnationId).not.toBe(s.spawn.spawnIncarnationId);
      expect(retry.availableAt.getTime() - retry.updatedAt.getTime()).toBe(30_000);
      // The status line's retry time is the effect's own due instant.
      expect((await spawnFailedPayloads(s.taskId)).map((payload) => payload.retryAt)).toEqual([
        retry.availableAt.toISOString(),
      ]);
      expect(retry.originKey).toBe(s.spawn.originKey);
      expect(
        (await db.select().from(agents).where(eq(agents.id, s.coordinator.id)))[0]?.retryNotBefore,
      ).toBeNull();
      await assertOpenFirstStart(s);
      await dispatchRetry(s);
      const sends = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(([, c]) => c.type === "SpawnAgent");
      expect(sends).toHaveLength(2);
      expect(sends[1]?.[4]).not.toBe(sends[0]?.[4]);
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "AgentSpawned",
          agentId: String(s.coordinator.id),
          executionGeneration: retry.executionGeneration,
          spawnIncarnationId: retry.spawnIncarnationId,
          pid: 123,
          turnEpoch: 0,
        }),
        testSignalContext({
          runtimeId: s.runtimeId,
          connectionId: `test:${s.runtimeId}`,
          signalId: crypto.randomUUID(),
          sessionAuthority: sessionAuthority(s.runtimeId, `test:${s.runtimeId}`, 1),
        }),
      );
      expect((await effect(s.spawn.id)).state).toBe("succeeded");
      expect(
        (await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0]?.outcome,
      ).toBeNull();
    },
  );

  it.each(["local", "relayed"] as const)(
    "a drain between claim and send waits uncharged for the next session (%s)",
    async (path) => {
      const s = await fixture();
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(() => {
        const refusal = new RuntimeDrainingError(s.runtimeId);
        return Promise.reject(path === "local" ? refusal : restoreRuntimeRelayError(refusal));
      });
      // The draining session keeps its connected row and authority.
      expect(authorityForRuntime(s.runtimeId)).not.toBeNull();
      expect(await dispatchRuntimeSpawnEffectById(db, s.spawn.id)).toBe("retryable");
      const waiting = await effect(s.spawn.id);
      expect(waiting).toMatchObject({
        state: "pending",
        retryAttempts: 0,
        retryNotBefore: null,
        lastError: null,
        spawnIncarnationId: s.spawn.spawnIncarnationId,
      });
      expect(waiting.payload).not.toHaveProperty("transientRetries");
      expect(waiting.availableAt.getTime() - waiting.updatedAt.getTime()).toBe(1000);
      expect(await spawnFailedPayloads(s.taskId)).toEqual([]);
      await dispatchRetry(s);
      expect(
        vi.mocked(sendRuntimeCommand).mock.calls.filter(([, c]) => c.type === "SpawnAgent"),
      ).toHaveLength(2);
      expect((await effect(s.spawn.id)).retryAttempts).toBe(0);
    },
  );

  it("settles a permanent SpawnFailed without offline-wait classification or rearm", async () => {
    const s = await fixture();
    await dispatchRuntimeSpawnEffectById(db, s.spawn.id);
    await fail(s, "permanent", "adapter executable is missing");
    expect(await effect(s.spawn.id)).toMatchObject({ state: "dead", retryGaveUpAt: null });
    expect((await effect(s.spawn.id)).payload).not.toHaveProperty("transientRetries");
    expect(
      (await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0],
    ).toMatchObject({ phase: "closed", outcome: "error" });
    expect(
      (await db.select().from(agents).where(eq(agents.id, s.coordinator.id)))[0],
    ).toMatchObject({ state: "errored", pid: null });
  });

  it("the fourth consecutive transient failure fails the task", async () => {
    const s = await fixture();
    await dispatchRuntimeSpawnEffectById(db, s.spawn.id);
    for (let attempt = 1; attempt <= 4; attempt++) {
      expect(await firstStartCount(s)).toBe(attempt);
      expect((await effect(s.spawn.id)).autoStartChargedAt).toBeInstanceOf(Date);
      await fail(s);
      if (attempt < 4) {
        expect(await effect(s.spawn.id)).toMatchObject({
          autoStartChargedAt: null,
          payload: { transientRetries: attempt, restartBudget: "charge" },
        });
        await assertOpenFirstStart(s);
        await dispatchRetry(s);
      }
    }
    expect((await effect(s.spawn.id)).state).toBe("dead");
    expect(
      (await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0],
    ).toMatchObject({ phase: "closed", outcome: "error" });
  });

  it("charges a legacy first start only on its shutdown-cancelled re-arm", async () => {
    const s = await fixture();
    if (!s.spawn.payload || typeof s.spawn.payload !== "object" || Array.isArray(s.spawn.payload))
      throw new Error("first-start payload missing");
    await db
      .update(taskEffects)
      .set({ payload: { ...s.spawn.payload, restartBudget: "none" } })
      .where(eq(taskEffects.id, s.spawn.id));
    await dispatchRuntimeSpawnEffectById(db, s.spawn.id);
    expect(await firstStartCount(s)).toBe(0);
    await fail(s, "shutdown_cancelled", "spawn cancelled by runtime shutdown");
    const retry = await effect(s.spawn.id);
    expect(retry).toMatchObject({
      state: "pending",
      attemptState: null,
      autoStartChargedAt: null,
      payload: { firstStart: true, transientRetries: 0, restartBudget: "charge" },
    });
    expect(retry.availableAt.getTime()).toBe(retry.updatedAt.getTime());
    await dispatchRetry(s);
    expect(await firstStartCount(s)).toBe(1);
    const sends = vi
      .mocked(sendRuntimeCommand)
      .mock.calls.filter(([, c]) => c.type === "SpawnAgent");
    expect(sends).toHaveLength(2);
    expect(sends[1]?.[4]).not.toBe(sends[0]?.[4]);
    // Shutdown did not increment the transient-failure streak.
    await fail(s);
    expect((await effect(s.spawn.id)).payload).toMatchObject({ transientRetries: 1 });
  });

  it("charges a shutdown-cancelled first-start re-arm without incrementing the transient streak", async () => {
    const s = await fixture();
    await dispatchRuntimeSpawnEffectById(db, s.spawn.id);
    for (let attempt = 1; attempt <= 3; attempt++) {
      await fail(s);
      await dispatchRetry(s);
    }
    const before = await effect(s.spawn.id);
    await fail(s, "shutdown_cancelled", "spawn cancelled by runtime shutdown");
    const retry = await effect(s.spawn.id);
    expect(retry).toMatchObject({
      state: "pending",
      attemptState: null,
      payload: { firstStart: true, transientRetries: 3 },
    });
    expect(retry.spawnIncarnationId).not.toBe(before.spawnIncarnationId);
    expect(retry.availableAt.getTime()).toBe(retry.updatedAt.getTime());
    const payloads = await spawnFailedPayloads(s.taskId);
    expect(payloads).toHaveLength(4);
    expect(payloads[3]).toMatchObject({ errorClass: "shutdown_cancelled" });
    expect(payloads[3]).not.toHaveProperty("retryAt");
    await assertOpenFirstStart(s);
    // The transient streak is unchanged; the replacement spends one start.
    expect(await firstStartCount(s)).toBe(4);
    await dispatchRetry(s);
    expect(await firstStartCount(s)).toBe(5);
    await fail(s);
    expect((await effect(s.spawn.id)).state).toBe("dead");
    expect((await spawnFailedPayloads(s.taskId))[4]).not.toHaveProperty("retryAt");
  });

  it.each(["transient", "permanent"] as const)(
    "classifies a network-phase timeout as %s on the app boundary",
    async (errorClass) => {
      const s = await fixture();
      await dispatchRuntimeSpawnEffectById(db, s.spawn.id);
      await fail(s, errorClass, "SPAWN_TIMEOUT: spawn timed out");
      expect((await effect(s.spawn.id)).state).toBe(
        errorClass === "transient" ? "pending" : "dead",
      );
      expect(
        (await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0]?.outcome,
      ).toBe(errorClass === "transient" ? null : "error");
    },
  );
});

async function mintSpawnCredential(
  { projectId, accountId }: { projectId: string; accountId: string },
  timeToExpiry: number,
) {
  await db
    .delete(accountIntegrationProjects)
    .where(eq(accountIntegrationProjects.projectId, projectId));
  await db.insert(accountIntegrations).values({
    id: ulid(),
    accountId,
    provider: "github_app",
    externalId: "1777",
    displayName: "Spawn installation",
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
  return vi.spyOn(getForgeTokenMinter(), "mintInstallationToken").mockImplementation((_id, opts) =>
    Promise.resolve({
      token: opts?.fresh ? "replacement" : "initial",
      expiresAt: new Date(Date.now() + (opts?.fresh ? 3600_000 : timeToExpiry)),
      permissions: { contents: "read", metadata: "read" },
      repositoryIds: [123],
      repositorySelection: "selected",
    }),
  );
}

describe("spawn credential expiry", () => {
  it.each([false, true])(
    "reissues one expired credential with a new command, failure while leased=%s",
    async (leased) => {
      const s = await fixture();
      const mint = await mintSpawnCredential(s, 30_000);
      if (leased) {
        vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
          await runSendBoundary(args);
          const [witness] = await db.select().from(spawnCredentialWitnesses);
          await fail(s, "auth_rejected", "expired", witness?.repoExpiries[0]?.repoUrl);
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: args[4] ?? "test",
            accepted: true,
          };
        });
        await dispatchRuntimeSpawnEffectById(db, s.spawn.id);
      } else {
        await dispatchRuntimeSpawnEffectById(db, s.spawn.id);
        const [witness] = await db.select().from(spawnCredentialWitnesses);
        await fail(s, "auth_rejected", "expired", witness?.repoExpiries[0]?.repoUrl);
      }
      const retry = await effect(s.spawn.id);
      expect(retry.state).toBe("pending");
      expect(JSON.stringify(retry.payload)).toContain("credentialReissueRoot");
      expect(retry.payload).not.toHaveProperty("transientRetries");
      await assertOpenFirstStart(s);
      await dispatchRetry(s);
      const witnesses = await db.select().from(spawnCredentialWitnesses);
      expect(witnesses).toHaveLength(2);
      expect(witnesses.every((w) => w.reissued)).toBe(true);
      expect(new Set(witnesses.map((w) => w.commandId)).size).toBe(2);
      expect(mint.mock.calls.map(([, options]) => options?.fresh === true)).toEqual([false, true]);
      // A second auth failure is terminal even if its replacement token expired.
      await db
        .update(spawnCredentialWitnesses)
        .set({ repoExpiries: witnesses[0]?.repoExpiries ?? [] })
        .where(eq(spawnCredentialWitnesses.incarnation, retry.spawnIncarnationId ?? ""));
      await fail(s, "auth_rejected", "expired again", witnesses[0]?.repoExpiries[0]?.repoUrl);
      expect((await effect(s.spawn.id)).state).toBe("dead");
      expect(
        vi.mocked(sendRuntimeCommand).mock.calls.filter(([, c]) => c.type === "SpawnAgent"),
      ).toHaveLength(2);
    },
  );

  it.each(["unexpired", "nonexpiring", "unattributed", "different_repo"] as const)(
    "keeps %s authentication failures terminal",
    async (reason) => {
      const s = await fixture();
      if (reason !== "nonexpiring")
        await mintSpawnCredential(s, reason === "unexpired" ? 3600_000 : 30_000);
      await dispatchRuntimeSpawnEffectById(db, s.spawn.id);
      const [witness] = await db.select().from(spawnCredentialWitnesses);
      await fail(
        s,
        "auth_rejected",
        "refused",
        reason === "unattributed"
          ? undefined
          : reason === "different_repo"
            ? "https://github.com/other/repo"
            : witness?.repoExpiries[0]?.repoUrl,
      );
      expect((await effect(s.spawn.id)).state).toBe("dead");
      expect((await db.select().from(spawnCredentialWitnesses))[0]?.reissued).toBe(false);
    },
  );
});

describe("trigger-head launch confirmation", () => {
  it.each([false, true])(
    "dispatches only target launches with an exact expected head: target=%s",
    async (target) => {
      const s = await fixture(target);
      await dispatchRuntimeSpawnEffectById(db, s.spawn.id);
      const command = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.find(([, command]) => command.type === "SpawnAgent")?.[1];
      if (command?.type !== "SpawnAgent") throw new Error("Missing spawn command");
      expect(command.gitConfig).toMatchObject(FIXTURE_GIT_ROUTE);
      if (target) {
        expect(command.gitConfig?.worktree).toMatchObject({
          type: "Branch",
          branch: "feature/trigger-head",
          expectedRemoteHeadSha: "a".repeat(40),
          refuseEviction: true,
        });
        expect(command.gitConfig?.worktree).not.toHaveProperty("adoptRemoteHead");
      } else {
        for (const field of [
          "expectedRemoteHeadSha",
          "adoptRemoteHead",
          "adoptLocalExpectedSha",
          "refuseEviction",
        ])
          expect(command.gitConfig?.worktree).not.toHaveProperty(field);
        expect(s.spawn.payload).not.toHaveProperty("codeTargetLaunch");
      }
    },
  );

  it.each(["confirmed", "missing", "wrong", "old epoch"] as const)(
    "records only exact initial AgentSpawned checkout evidence: %s",
    async (scenario) => {
      const s = await fixture(true);
      await dispatchRuntimeSpawnEffectById(db, s.spawn.id);
      if (scenario === "old epoch")
        await db.update(tasks).set({ codeTargetEpoch: 4 }).where(eq(tasks.id, s.taskId));
      const emit = async () =>
        handleRuntimeSignal(
          identifiedRuntimeSignal({
            type: "AgentSpawned",
            agentId: String(s.coordinator.id),
            executionGeneration: s.spawn.executionGeneration,
            spawnIncarnationId: s.spawn.spawnIncarnationId,
            pid: 123,
            turnEpoch: 0,
            ...(scenario === "missing"
              ? {}
              : { checkedOutHeadSha: (scenario === "wrong" ? "b" : "a").repeat(40) }),
          }),
          testSignalContext({
            runtimeId: s.runtimeId,
            connectionId: `test:${s.runtimeId}`,
            signalId: crypto.randomUUID(),
            sessionAuthority: sessionAuthority(s.runtimeId, `test:${s.runtimeId}`, 1),
          }),
        );
      if (scenario === "missing" || scenario === "wrong")
        await expect(emit()).rejects.toThrow("checkout confirmation missing or mismatched");
      else await emit();
      expect(
        (await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]?.codeTargetRemoteHeadSha,
      ).toBe(scenario === "confirmed" ? "a".repeat(40) : null);
      if (scenario === "confirmed") {
        await db
          .update(tasks)
          .set({ codeTargetRemoteHeadSha: "c".repeat(40) })
          .where(eq(tasks.id, s.taskId));
        await emit();
        expect(
          (await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]?.codeTargetRemoteHeadSha,
        ).toBe("c".repeat(40));
      }
    },
  );

  it.each(["confirmed", "wrong SHA", "old epoch", "wrong incarnation"] as const)(
    "confirms only immutable initial checkout after a reconnect snapshot: %s",
    async (scenario) => {
      const s = await fixture(true);
      await dispatchRuntimeSpawnEffectById(db, s.spawn.id);
      const generation = s.spawn.executionGeneration;
      const incarnation = s.spawn.spawnIncarnationId;
      if (generation === null || incarnation === null) throw new Error("Missing spawn identity");
      const context = () =>
        testSignalContext({
          runtimeId: s.runtimeId,
          connectionId: `test:${s.runtimeId}`,
          sessionAuthority: sessionAuthority(s.runtimeId, `test:${s.runtimeId}`, 1),
          signalId: crypto.randomUUID(),
        });
      await handleRuntimeSignal(
        activeAgentsSignal(
          [
            {
              agentId: String(s.coordinator.id),
              executionGeneration: generation,
              spawnIncarnationId: incarnation,
              pid: 456,
              state: "working",
              worktreePath: "/tmp/current-target",
              turnEpoch: 7,
            },
          ],
          `test:${s.runtimeId}`,
          { streamEpoch: TEST_STREAM_EPOCH, stateSequenceHighWater: 20 },
        ),
        context(),
      );
      expect((await effect(s.spawn.id)).state).toBe("succeeded");
      if (scenario === "old epoch")
        await db.update(tasks).set({ codeTargetEpoch: 4 }).where(eq(tasks.id, s.taskId));
      const replay = () =>
        handleRuntimeSignal(
          identifiedRuntimeSignal({
            type: "AgentSpawned",
            agentId: String(s.coordinator.id),
            executionGeneration: generation,
            spawnIncarnationId:
              scenario === "wrong incarnation" ? crypto.randomUUID() : incarnation,
            streamEpoch: TEST_STREAM_EPOCH,
            stateSequence: 10,
            pid: 123,
            turnEpoch: 0,
            checkedOutHeadSha: (scenario === "wrong SHA" ? "b" : "a").repeat(40),
            worktreePath: "/tmp/stale-target",
          }),
          context(),
        );
      await replay();
      expect(
        (await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]?.codeTargetRemoteHeadSha,
      ).toBe(scenario === "confirmed" ? "a".repeat(40) : null);
      expect(
        (await db.select().from(agents).where(eq(agents.id, s.coordinator.id)))[0],
      ).toMatchObject({
        pid: 456,
        state: "working",
        worktreePath: "/tmp/current-target",
        turnEpoch: 7,
      });
      if (scenario === "confirmed") {
        await db
          .update(tasks)
          .set({ codeTargetRemoteHeadSha: "c".repeat(40) })
          .where(eq(tasks.id, s.taskId));
        await replay();
        expect(
          (await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]?.codeTargetRemoteHeadSha,
        ).toBe("c".repeat(40));
      }
    },
  );

  it("keeps a typed remote-head spawn refusal terminal through later scheduler passes", async () => {
    const s = await fixture(true);
    const beforeIds = (await db.select().from(agents).where(eq(agents.taskId, s.taskId))).map(
      (agent) => agent.id,
    );
    await dispatchRuntimeSpawnEffectById(db, s.spawn.id);
    await fail(s, "remote_head_moved", "ExpectedRemoteRefMoved: branch advanced externally");
    expect((await effect(s.spawn.id)).state).toBe("dead");
    const [agent] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
    expect(agent).toMatchObject({
      state: "errored",
      errorType: "code_target_spawn_refused",
      retryNotBefore: null,
    });
    const count = vi
      .mocked(sendRuntimeCommand)
      .mock.calls.filter(([, command]) => command.type === "SpawnAgent").length;
    await runEffectSweep(db, {
      kinds: ["runtime_spawn", "runtime_wake", "agent_spawn_request"],
      now: new Date(Date.now() + 60_000),
    });
    expect(
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(([, command]) => command.type === "SpawnAgent"),
    ).toHaveLength(count);
    expect(
      (await db.select().from(agents).where(eq(agents.taskId, s.taskId))).map((agent) => agent.id),
    ).toEqual(beforeIds);
  });
});

// Routed starts use the same canonical admission without any queue claim.
describe("durable routed first starts", () => {
  async function pendingRoute(connected = true) {
    const s = await scaffoldTask(db, {
      taskStatus: "created",
      withWorker: false,
      coordinatorState: "unknown",
    });
    const taskId = ulid();
    await createTaskWithLifecycle(db, {
      task: withTaskExecutionPolicy({
        id: taskId,
        projectId: s.projectId,
        number: 99,
        slug: "routed",
        workflowId: s.workflowId,
        title: "Routed",
        content: "Run",
        createdBy: s.userId,
        deliveryCode: "not_required",
        resultRequirement: "required",
        requirePlanApproval: false,
      }),
      commandId: `test-route:${taskId}`,
      ingress: "integration",
      receipt: { scope: "project", scopeId: s.projectId },
    });
    const { runtimeId } = await createTestRuntime(db, {
      accountId: s.accountId,
    });
    if (connected) {
      await db
        .update(runtimes)
        .set({
          status: "connected",
          connectionLeaseAt: new Date(),
          activeConnectionId: `test:${runtimeId}`,
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, runtimeId));
      markRuntimeReady(runtimeId, `test:${runtimeId}`, 1);
    }
    await db
      .update(tasks)
      .set({ runtimeId, autoStartRequestedAt: new Date(Date.now() - 20_000) })
      .where(eq(tasks.id, taskId));
    return { ...s, taskId, runtimeId };
  }
  const marker = async (taskId: string) =>
    (await db.select({ at: tasks.autoStartRequestedAt }).from(tasks).where(eq(tasks.id, taskId)))[0]
      ?.at;
  const phase = async (taskId: string) =>
    (
      await db
        .select({ phase: taskStates.phase })
        .from(taskStates)
        .where(eq(taskStates.taskId, taskId))
    )[0]?.phase;

  async function expireRoutedStart(
    taskId: string,
    reached: ReturnType<typeof barrier>,
    release: ReturnType<typeof barrier>,
  ) {
    const { startRoutedTask } = await import("@/server/engine/routed-task-start");
    const late = Promise.withResolvers<string>();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const watchdog = runWithTickWatchdog(
      { name: "routed start claim", deadlineMs: DUE_WORK_CLAIM_WATCHDOG_MS },
      (signal) => {
        const work = startRoutedTask(db, taskId, signal);
        void work.then(late.resolve, late.reject);
        return work;
      },
    ).catch((error: Error) => error);
    try {
      expect(await Promise.race([reached.wait.then(() => "reached"), late.promise])).toBe(
        "reached",
      );
      await vi.advanceTimersByTimeAsync(DUE_WORK_CLAIM_WATCHDOG_MS);
      expect(await watchdog).toBeInstanceOf(TickWatchdogExpiredError);
      release.release();
      return await late.promise;
    } finally {
      release.release();
      await late.promise.catch(() => undefined);
      vi.useRealTimers();
    }
  }

  it("keeps the routed marker when admission would retry after the watchdog", async () => {
    const s = await pendingRoute();
    const reached = barrier();
    const release = barrier();
    const runTransaction = db.transaction.bind(db);
    const transaction = vi
      .spyOn(db, "transaction")
      .mockImplementationOnce(runTransaction)
      .mockImplementationOnce((_fn, config) =>
        runTransaction(async () => {
          reached.release();
          await release.wait;
          throw Object.assign(new Error("lock not available"), { code: "55P03" });
        }, config),
      );
    const sleep = vi.spyOn(contentionRetryClock, "sleep").mockResolvedValue(undefined);
    const decision = vi.spyOn(stateDecisions, "logStateDecision");
    try {
      expect(await expireRoutedStart(s.taskId, reached, release)).toBe("waiting");
      expect(sleep).toHaveBeenCalledOnce();
      expect(transaction).toHaveBeenCalledTimes(2);
      expect(decision).not.toHaveBeenCalledWith(
        expect.objectContaining({ reason: "routed_start_retry" }),
      );
      expect(await phase(s.taskId)).toBe("setup");
      expect(await marker(s.taskId)).not.toBeNull();
    } finally {
      transaction.mockRestore();
      sleep.mockRestore();
      decision.mockRestore();
    }
    const { startRoutedTask } = await import("@/server/engine/routed-task-start");
    expect(await deferredPostCommitWork.run([], () => startRoutedTask(db, s.taskId))).toBe(
      "started",
    );
    expect(await marker(s.taskId)).toBeNull();
  });

  it("does not close the routed task when the terminal pre-read crosses the watchdog", async () => {
    const s = await pendingRoute();
    await db.update(tasks).set({ runtimeId: null }).where(eq(tasks.id, s.taskId));
    const reached = barrier();
    const release = barrier();
    const runQuery = pglite.query.bind(pglite);
    const query = vi.spyOn(pglite, "query").mockImplementation(async (sql, ...args) => {
      if (sql.includes('from "task_states"') && args[0]?.[0] === s.taskId) {
        reached.release();
        await release.wait;
      }
      return runQuery(sql, ...args);
    });
    const transaction = vi.spyOn(db, "transaction");
    try {
      expect(await expireRoutedStart(s.taskId, reached, release)).toBe("waiting");
      expect(transaction).toHaveBeenCalledOnce();
      expect(await phase(s.taskId)).toBe("setup");
      expect(await marker(s.taskId)).not.toBeNull();
    } finally {
      query.mockRestore();
      transaction.mockRestore();
    }
    const { startRoutedTask } = await import("@/server/engine/routed-task-start");
    expect(await startRoutedTask(db, s.taskId)).toBe("failed");
    expect(await phase(s.taskId)).toBe("closed");
    expect(await marker(s.taskId)).toBeNull();
  });

  it("dispatches a late first start and leaves the marker for the next assessment", async () => {
    const { startRoutedTask } = await import("@/server/engine/routed-task-start");
    const dispatch = await import("@/server/engine/scheduled-dispatch");
    const s = await pendingRoute();
    const requestedAt = await marker(s.taskId);
    const postCommitWork: DeferredPostCommitWork[] = [];
    const spawnCalls = () =>
      vi.mocked(sendRuntimeCommand).mock.calls.filter(([, cmd]) => cmd.type === "SpawnAgent");
    const reached = barrier();
    const release = barrier();
    const runTransaction = db.transaction.bind(db);
    const transaction = vi
      .spyOn(db, "transaction")
      .mockImplementationOnce(runTransaction)
      .mockImplementationOnce((fn, config) =>
        runTransaction(async (tx) => {
          const result = await fn(tx);
          reached.release();
          await release.wait;
          return result;
        }, config),
      );
    const start = dispatch.spawnCoordinatorAndDeliverTask;
    let rootsAfterStart: number | undefined;
    const observedStart = vi
      .spyOn(dispatch, "spawnCoordinatorAndDeliverTask")
      .mockImplementationOnce(async (...args) => {
        const result = await start(...args);
        rootsAfterStart = transaction.mock.calls.length;
        return result;
      });
    try {
      expect(
        await deferredPostCommitWork.run(postCommitWork, () =>
          expireRoutedStart(s.taskId, reached, release),
        ),
      ).toBe("started");
      expect(transaction.mock.calls.length).toBe(rootsAfterStart);
      expect(await marker(s.taskId)).toEqual(requestedAt);
    } finally {
      observedStart.mockRestore();
      transaction.mockRestore();
    }
    for (const work of postCommitWork) await work.run(db);
    await flushBackgroundWork();
    expect(spawnCalls()).toHaveLength(1);

    expect(await startRoutedTask(db, s.taskId)).toBe("skipped");
    expect(await marker(s.taskId)).toBeNull();
    await flushBackgroundWork();
    expect(spawnCalls()).toHaveLength(1);
  });

  it("starts a pinned task once on the kick and clears the marker on replay", async () => {
    const { startRoutedTask } = await import("@/server/engine/routed-task-start");
    const s = await pendingRoute();
    expect(await deferredPostCommitWork.run([], () => startRoutedTask(db, s.taskId))).toBe(
      "started",
    );
    expect(await marker(s.taskId)).toBeNull();
    expect(await startRoutedTask(db, s.taskId)).toBe("skipped");
    await db.update(tasks).set({ autoStartRequestedAt: new Date() }).where(eq(tasks.id, s.taskId));
    expect(await startRoutedTask(db, s.taskId)).toBe("skipped");
    expect(await marker(s.taskId)).toBeNull();
    const starts = await db
      .select()
      .from(events)
      .where(
        and(
          eq(events.taskId, s.taskId),
          eq(events.dedupeKey, `task-first-start:routing-start:${s.taskId}`),
        ),
      );
    expect(starts).toHaveLength(1);
  });
  it("retains demand after an unknown pre-admission failure and retries canonically", async () => {
    const config = await import("@/server/engine/coordinator-start-config");
    const { startRoutedTask } = await import("@/server/engine/routed-task-start");
    const s = await pendingRoute();
    const unavailable = vi
      .spyOn(config, "resolveCoordinatorStartConfig")
      .mockRejectedValueOnce(new Error("temporary configuration read failure"));
    try {
      expect(await startRoutedTask(db, s.taskId)).toBe("waiting");
      expect(await marker(s.taskId)).not.toBeNull();
      expect(
        (await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0]?.phase,
      ).toBe("setup");
      expect(await deferredPostCommitWork.run([], () => startRoutedTask(db, s.taskId))).toBe(
        "started",
      );
      expect(await marker(s.taskId)).toBeNull();
    } finally {
      unavailable.mockRestore();
    }
  });
  it("resumes routed starts after a task outlives the claim watchdog", async () => {
    const first = await pendingRoute();
    const second = await pendingRoute();
    await db
      .update(tasks)
      .set({ autoStartRequestedAt: new Date(Date.now() - 40_000) })
      .where(eq(tasks.id, first.taskId));
    const config = await import("@/server/engine/coordinator-start-config");
    const routed = await import("@/server/engine/routed-task-start");
    const entered = barrier();
    const hold = barrier();
    const settled = barrier();
    const resolveConfig = config.resolveCoordinatorStartConfig;
    const resolve = vi
      .spyOn(config, "resolveCoordinatorStartConfig")
      .mockImplementationOnce(async (...args) => {
        entered.release();
        await hold.wait;
        return resolveConfig(...args);
      });
    const startBatch = routed.startRoutedTaskBatch;
    const batch = vi
      .spyOn(routed, "startRoutedTaskBatch")
      .mockImplementationOnce(async (...args) => {
        try {
          return await startBatch(...args);
        } finally {
          settled.release();
        }
      });
    const stop = registerSchedulerDueWorkJobs(db);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const expired = runDueWorkJobBatch(db, "routed-task-auto-start").catch((error: Error) => error);
    try {
      await entered.wait;
      await vi.advanceTimersByTimeAsync(DUE_WORK_CLAIM_WATCHDOG_MS);
      expect(await expired).toBeInstanceOf(TickWatchdogExpiredError);
      hold.release();
      await settled.wait;
      expect(await marker(first.taskId)).not.toBeNull();
      expect(resolve.mock.calls.map(([, task]) => task.id)).toEqual([first.taskId]);
      expect(await runDueWorkJobBatch(db, "routed-task-auto-start")).toMatchObject({
        claimed: 0,
        errors: [],
      });
      expect(resolve.mock.calls.map(([, task]) => task.id)).toEqual([first.taskId, second.taskId]);
      expect(await marker(first.taskId)).not.toBeNull();
      expect(await marker(second.taskId)).toBeNull();
    } finally {
      hold.release();
      await settled.wait;
      stop();
      batch.mockRestore();
      resolve.mockRestore();
      vi.useRealTimers();
    }
  });
  it("retains disconnected demand and starts it through the wrapping sweep after reconnect", async () => {
    const { startRoutedTask, startRoutedTaskBatch } =
      await import("@/server/engine/routed-task-start");
    const s = await pendingRoute(false);
    expect(await startRoutedTask(db, s.taskId)).toBe("waiting");
    expect(await marker(s.taskId)).not.toBeNull();
    await db
      .update(runtimes)
      .set({
        status: "connected",
        connectionLeaseAt: new Date(),
        activeConnectionId: `test:${s.runtimeId}`,
        activeConnectionSeq: 1,
      })
      .where(eq(runtimes.id, s.runtimeId));
    markRuntimeReady(s.runtimeId, `test:${s.runtimeId}`, 1);
    const result = await deferredPostCommitWork.run([], () =>
      startRoutedTaskBatch(db, { afterTaskId: null }, 100),
    );
    expect(result.outcomes).toEqual(["started"]);
    expect(result.cursor.afterTaskId).toBeNull();
    expect(await marker(s.taskId)).toBeNull();
  });
  it.each(["missing", "models"])(
    "permanently fails %s runtime demand under the terminal guard",
    async (reason) => {
      const { startRoutedTask } = await import("@/server/engine/routed-task-start");
      const s = await pendingRoute();
      if (reason === "missing")
        await db.update(tasks).set({ runtimeId: null }).where(eq(tasks.id, s.taskId));
      else
        await db
          .update(runtimes)
          .set({ availableAdapters: [] })
          .where(eq(runtimes.id, s.runtimeId));
      expect(await startRoutedTask(db, s.taskId)).toBe("failed");
      expect(
        (await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0]?.phase,
      ).toBe("closed");
      expect(await marker(s.taskId)).toBeNull();
    },
  );
});
