import { sendAgentDataRemovals } from "@/server/engine/agent-data-removal-dispatch";
import { CommandAckLostError } from "@/server/runtime/command-errors";
import { claimDueWakeups } from "@/server/scheduler/wakeups";
import { removalPending, requestAgentDataRemoval } from "@/server/engine/agent-data-removal";
import { settleAgentDataRemoval } from "@/server/engine/agent-data-removal-settlement";
import {
  accountIntegrationProjects,
  accountIntegrations,
  projectGitRemotes,
  projects,
} from "@/server/db/schema";
import * as commands from "@/server/runtime/commands";
import {
  authorityForRuntime,
  isRuntimeConnected,
  runtimeHasCapability,
  sendCommandWithAck,
} from "@/server/runtime/connection";
import { checkedSpyOn, runSendBoundary, wireEnvelopeOf } from "../helpers/runtime-command-mocks";
import { getForgeTokenMinter } from "@/server/git/forge-token-minter";
import { GITHUB_APP_OPERATION_PERMISSIONS } from "@/server/git/github-app/operation-permissions";
import { insertProjectRemote, setDefaultProjectRemote } from "@/server/git/project-remotes";
import { gitPushRequests } from "@/server/db/schema";
import { installTestCodeTarget } from "../helpers/code-target";
import { freezeCodeTargetLaunch } from "@/server/engine/code-target-launch";
import { updateTaskPolicy } from "../helpers/fixtures";
import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { RuntimeGitProvider } from "@/server/git/provider";
import { spawnCredentialWitnesses } from "@/server/db/schema";
import { effectRetryClock } from "../helpers/effect-retry-clock";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
import { HOST_RUNTIME_CAPABILITIES } from "../helpers/runtime-capabilities";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { ControlPlaneToRuntimeMessage } from "@/server/runtime/protocol";
import type { SessionAuthority } from "@/server/runtime/session-authority";

const runtimeMocks = await vi.hoisted(async () => {
  const { checkedCommandWithAckMock } = await import("../helpers/runtime-command-mocks");
  return {
    authority: null as SessionAuthority | null,
    sendCommandWithAck: checkedCommandWithAckMock(),
  };
});

vi.mock("@/server/runtime/connection", { spy: true });

vi.mock("@/server/mcp/auth", () => ({
  signMcpJwt: vi.fn(() => Promise.resolve("runtime-wake-test-jwt")),
  getMcpJwtSecret: vi.fn(() => "runtime-wake-test-secret"),
}));

import {
  agents,
  events,
  members,
  pendingAgentInputs,
  runtimes,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { settleRuntimeSpawnEffectsFromEvidence } from "@/server/task-state/effects/runtime-spawn-settlement";
import { controlPlaneToRuntimeMessageSchema, wireCommandIdSchema } from "@/server/runtime/protocol";
import { SessionSupersededError, sessionAuthority } from "@/server/runtime/session-authority";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { releaseApprovedPlan } from "@/server/engine/plan";
import { agentInputCapability } from "@/server/engine/agent-input-capability";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import {
  FIXTURE_GIT_ROUTE,
  removeUnverifiedCheckout,
  scaffoldVerifiedGitTask,
} from "../helpers/verified-git-execution";
import { sweepOwnerlessPendingInputs } from "@/server/engine/pending-input-outbox";
import { AUTO_START_MAX } from "@/server/engine/auto-start-budget";

let db: TestDb;
let restoreForgeProbe: () => void;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

beforeAll(async () => {
  ({ db, pglite } = await createTestDatabase());
});

afterAll(async () => {
  await destroyTestDatabase(pglite);
});

beforeEach(() => {
  runtimeMocks.authority = null;
  runtimeMocks.sendCommandWithAck.mockReset();
  vi.mocked(authorityForRuntime).mockImplementation((runtimeId) =>
    runtimeMocks.authority?.runtimeId === runtimeId ? runtimeMocks.authority : null,
  );
  vi.mocked(isRuntimeConnected).mockImplementation(
    (runtimeId) => runtimeMocks.authority?.runtimeId === runtimeId,
  );
  vi.mocked(sendCommandWithAck).mockImplementation(runtimeMocks.sendCommandWithAck);
  vi.mocked(runtimeHasCapability).mockReturnValue(true);
  // Keep the forge result independent of the SpawnAgent socket send under test.
  const forgeProbe = vi.spyOn(RuntimeGitProvider.prototype, "probe").mockImplementation(function (
    this: RuntimeGitProvider,
  ) {
    const { provider, repoUrl } = this.repository;
    if (
      provider !== FIXTURE_GIT_ROUTE.verifiedOwner.provider ||
      repoUrl !== FIXTURE_GIT_ROUTE.repoUrl
    )
      throw new Error("Unexpected repository in wake fixture");
    return Promise.resolve({
      gitProvider: FIXTURE_GIT_ROUTE.verifiedOwner.provider,
      defaultBranch: "main",
      repoId: FIXTURE_GIT_ROUTE.verifiedOwner.repositoryId,
    });
  });
  restoreForgeProbe = () => {
    forgeProbe.mockRestore();
  };
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function insertWakeEffect(options: { lifecycleOrigin?: boolean } = {}) {
  const scaffold = await scaffoldVerifiedGitTask(db, {
    withWorker: false,
    taskStatus: "running",
    coordinatorState: "unknown",
    taskNumber: Math.floor(Math.random() * 1_000_000) + 1,
    taskSlug: `wake-wire-${ulid().slice(-10).toLowerCase()}`,
  });
  const runtime = await createTestRuntime(db, {
    accountId: scaffold.accountId,
  });
  const { registerStubRuntimeSocket } = await import("@/server/runtime/connection");
  const authority = registerStubRuntimeSocket(runtime.runtimeId, HOST_RUNTIME_CAPABILITIES);
  const { connectionId } = authority;
  const spawnIncarnationId = crypto.randomUUID();
  runtimeMocks.authority = authority;

  await db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: connectionId,
      activeConnectionSeq: 1,
    })
    .where(eq(runtimes.id, runtime.runtimeId));
  await setRuntimeStateStream(db, runtime.runtimeId, {
    epoch: "00000000-0000-4000-8000-000000000003",
    sequence: 0,
  });
  await connectTestRuntime(db, runtime.runtimeId);
  await db.update(tasks).set({ runtimeId: runtime.runtimeId }).where(eq(tasks.id, scaffold.taskId));
  await db
    .update(agents)
    .set({
      runtimeId: runtime.runtimeId,
      state: "unknown",
      pid: null,
      executionGeneration: 7,
      turnIncarnationId: spawnIncarnationId,
    })
    .where(eq(agents.id, scaffold.coordinator.id));

  const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, scaffold.taskId));
  if (!state) throw new Error("missing task state");
  const [effect] = await db
    .insert(taskEffects)
    .values({
      id: ulid(),
      taskId: scaffold.taskId,
      effectKind: "runtime_wake",
      target: String(scaffold.coordinator.id),
      runtimeId: runtime.runtimeId,
      agentId: String(scaffold.coordinator.id),
      executionGeneration: 7,
      spawnIncarnationId,
      originCycle: state.cycle,
      payload: { reason: "conversation input reopened dormant task" },
      ...(options.lifecycleOrigin ? { originKey: `lifecycle:${state.lastLifecycleEventId}` } : {}),
    })
    .returning();
  if (!effect) throw new Error("missing runtime_wake effect");

  return {
    effect,
    scope: scaffold,
    authority,
    taskId: scaffold.taskId,
    agentId: scaffold.coordinator.id,
    runtimeId: runtime.runtimeId,
    spawnIncarnationId,
  };
}

function countSends() {
  let sends = 0;
  runtimeMocks.sendCommandWithAck.mockImplementation(
    async (_runtimeId, message, _timeout, _capability, _authority, before, fence) => {
      await before?.();
      await fence?.(() => {
        sends += 1;
      });
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: message.commandId,
        accepted: true,
      };
    },
  );
  return () => sends;
}

describe("runtime_wake SpawnAgent dispatch", () => {
  it.each([true, false])(
    "keeps a finite goal-child follow-up on its local-only goalie parent (workflow=%s)",
    async (withWorkflow) => {
      const fixture = await insertWakeEffect();
      const [child] = await db.select().from(tasks).where(eq(tasks.id, fixture.taskId));
      if (!child) throw new Error("missing child task");
      const { createTaskWithLifecycle } = await import("@/server/task-state/create");
      const { withTaskExecutionPolicy } = await import("@/lib/task-policy");
      const goalId = ulid();
      const goalieBranch = `unc/local-only-${goalId}/coordinator`;
      await createTaskWithLifecycle(db, {
        commandId: `local-parent-goal:${goalId}`,
        ingress: "browser",
        task: withTaskExecutionPolicy({
          id: goalId,
          projectId: child.projectId,
          number: child.number + 1,
          slug: `goal-${goalId.slice(-8).toLowerCase()}`,
          title: "Local parent goal",
          content: "Local parent goal",
          kind: "goal",
          createdBy: child.createdBy,
        }),
        receipt: { scope: "project", scopeId: child.projectId },
      });
      await updateTaskPolicy(db, child.id, {
        kind: "regular",
        resultRequirement: "required",
        deliveryCode: "required",
        goalTaskId: goalId,
        baseBranch: goalieBranch,
        ...(!withWorkflow ? { workflowId: null } : {}),
      });
      const branchName = `unc/child-${child.number}/coordinator-followup-2`;
      await db
        .update(agents)
        .set({
          branchName,
          sessionId: "child-followup-session",
          promptSnapshot: "Retained child coordinator context",
          promptSnapshotFingerprint: {
            version: 1,
            audience: "coordinator",
            agentConfig: { type: "claude", model: "opus", effort: null },
          },
        })
        .where(eq(agents.id, fixture.agentId));
      await db
        .update(taskEffects)
        .set({
          payload: { reason: "successful follow-up", freshBranch: true, restartBudget: "none" },
        })
        .where(eq(taskEffects.id, fixture.effect.id));
      const sends = countSends();
      await runEffectSweep(db, { effectIds: [fixture.effect.id] });
      expect(sends()).toBe(1);
      const command = runtimeMocks.sendCommandWithAck.mock.calls[0]?.[1].command;
      if (command?.type !== "SpawnAgent") throw new Error("Expected SpawnAgent");
      expect(command).toMatchObject({
        sessionId: "child-followup-session",
        gitConfig: {
          worktree: {
            type: "Branch",
            branch: branchName,
            parentBranch: goalieBranch,
            localStartPoint: true,
          },
        },
      });
      expect(command.gitConfig?.worktree).not.toHaveProperty("preserveExistingBranch");
      await runEffectSweep(db, { effectIds: [fixture.effect.id] });
      expect(sends()).toBe(1);
    },
  );

  it.each(["explicit", "legacy", "ordinary"] as const)(
    "retains %s branch intent through repeated transient spawn failures",
    async (intent) => {
      const fixture = await insertWakeEffect();
      await updateTaskPolicy(db, fixture.taskId, { kind: "goal", baseBranch: "release" });
      const branch = "unc/retry/coordinator-followup-1";
      await db.update(agents).set({ branchName: branch }).where(eq(agents.id, fixture.agentId));
      await db
        .update(taskEffects)
        .set({
          payload: {
            reason:
              intent === "ordinary"
                ? "conversation input reopened dormant task"
                : "successful follow-up",
            ...(intent === "explicit" ? { freshBranch: true } : {}),
          },
        })
        .where(eq(taskEffects.id, fixture.effect.id));
      const sends = countSends();
      await runEffectSweep(db, { effectIds: [fixture.effect.id] });
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      const { identifiedRuntimeSignal, testSignalContext } =
        await import("../helpers/runtime-signal");
      const { resumeRetryParkedAgent } = await import("@/server/engine/scheduled-dispatch");
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const command = runtimeMocks.sendCommandWithAck.mock.calls[attempt]?.[1].command;
        if (command?.type !== "SpawnAgent") throw new Error("Expected SpawnAgent");
        await handleRuntimeSignal(
          identifiedRuntimeSignal({
            type: "SpawnFailed",
            agentId: String(fixture.agentId),
            executionGeneration: command.executionGeneration,
            spawnIncarnationId: command.spawnIncarnationId,
            error: "git fetch failed: connection reset",
            errorClass: "transient",
          }),
          testSignalContext({
            runtimeId: fixture.runtimeId,
            connectionId: fixture.authority.connectionId,
            signalId: crypto.randomUUID(),
            sessionAuthority: fixture.authority,
          }),
        );
        const [failed] = await db.select().from(agents).where(eq(agents.id, fixture.agentId));
        expect(failed?.retryReason).toBe("network");
        if (!failed?.retryNotBefore) throw new Error("Expected a due retry");
        await resumeRetryParkedAgent(db, {
          agentId: fixture.agentId,
          now: new Date(failed.retryNotBefore.getTime() + 1),
        });
        expect(sends()).toBe(attempt + 2);
        const [replacement] = await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.agentId, String(fixture.agentId)),
              eq(taskEffects.effectKind, "runtime_wake"),
              eq(taskEffects.state, "ambiguous"),
            ),
          );
        expect(replacement?.payload).toMatchObject({ reason: "scheduled retry replacement" });
        if (intent === "ordinary") expect(replacement?.payload).not.toHaveProperty("freshBranch");
        else expect(replacement?.payload).toHaveProperty("freshBranch", true);
      }
      for (const [, message] of runtimeMocks.sendCommandWithAck.mock.calls) {
        const command = message.command;
        if (command.type !== "SpawnAgent") throw new Error("Expected SpawnAgent");
        expect(command.gitConfig?.worktree).toMatchObject({
          type: "Branch",
          branch,
          parentBranch: "release",
        });
        if (intent === "ordinary")
          expect(command.gitConfig?.worktree).toHaveProperty("preserveExistingBranch", true);
        else expect(command.gitConfig?.worktree).not.toHaveProperty("preserveExistingBranch");
        expect(command.gitConfig?.worktree).not.toHaveProperty("localStartPoint");
      }
    },
  );

  it.each(["incarnation", "generation", "cycle", "runtime", "agent", "target", "state"] as const)(
    "ignores fresh intent from a failed wake with mismatched %s",
    async (mismatch) => {
      const fixture = await insertWakeEffect();
      await updateTaskPolicy(db, fixture.taskId, { kind: "goal" });
      const sends = countSends();
      await runEffectSweep(db, { effectIds: [fixture.effect.id] });
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      const { identifiedRuntimeSignal, testSignalContext } =
        await import("../helpers/runtime-signal");
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "SpawnFailed",
          agentId: String(fixture.agentId),
          executionGeneration: 7,
          spawnIncarnationId: fixture.spawnIncarnationId,
          error: "git fetch failed: connection reset",
          errorClass: "transient",
        }),
        testSignalContext({
          runtimeId: fixture.runtimeId,
          connectionId: fixture.authority.connectionId,
          signalId: crypto.randomUUID(),
          sessionAuthority: fixture.authority,
        }),
      );
      await db
        .update(taskEffects)
        .set({
          payload: { reason: "successful follow-up", freshBranch: true },
          ...(mismatch === "incarnation" ? { spawnIncarnationId: crypto.randomUUID() } : {}),
          ...(mismatch === "generation" ? { executionGeneration: 6 } : {}),
          ...(mismatch === "cycle" ? { originCycle: fixture.effect.originCycle + 1 } : {}),
          ...(mismatch === "runtime" ? { runtimeId: ulid() } : {}),
          ...(mismatch === "agent" ? { agentId: String(fixture.agentId + 1) } : {}),
          ...(mismatch === "target" ? { target: String(fixture.agentId + 1) } : {}),
          ...(mismatch === "state" ? { state: "succeeded" as const } : {}),
        })
        .where(eq(taskEffects.id, fixture.effect.id));
      const { resumeRetryParkedAgent } = await import("@/server/engine/scheduled-dispatch");
      const [failed] = await db.select().from(agents).where(eq(agents.id, fixture.agentId));
      if (!failed?.retryNotBefore) throw new Error("Expected a due retry");
      await resumeRetryParkedAgent(db, {
        agentId: fixture.agentId,
        now: new Date(failed.retryNotBefore.getTime() + 1),
      });
      expect(sends()).toBe(2);
      const command = runtimeMocks.sendCommandWithAck.mock.calls[1]?.[1].command;
      if (command?.type !== "SpawnAgent") throw new Error("Expected SpawnAgent");
      expect(command.gitConfig?.worktree).toHaveProperty("preserveExistingBranch", true);
    },
  );

  it.each([null, "goal-session"])(
    "preserves a goalie on a custom base, session=%s",
    async (sessionId) => {
      const fixture = await insertWakeEffect();
      await updateTaskPolicy(db, fixture.taskId, {
        kind: "goal",
        baseBranch: "release",
      });
      await db.update(agents).set({ sessionId }).where(eq(agents.id, fixture.agentId));
      const sends = countSends();
      await runEffectSweep(db, { effectIds: [fixture.effect.id] });
      expect(sends()).toBe(1);
      const command = runtimeMocks.sendCommandWithAck.mock.calls[0]?.[1].command;
      if (command?.type !== "SpawnAgent") throw new Error("Expected SpawnAgent");
      expect(command.gitConfig?.worktree).toMatchObject({
        type: "Branch",
        parentBranch: "release",
        preserveExistingBranch: true,
      });
      expect(command.gitConfig?.worktree).not.toHaveProperty("localStartPoint");
      expect(command.sessionId ?? null).toBe(sessionId);
    },
  );

  it.each([
    { kind: "goal", baseBranch: null, legacy: false },
    { kind: "goal", baseBranch: "release", legacy: true },
    { kind: "regular", baseBranch: "release", legacy: false },
    { kind: "regular", baseBranch: null, legacy: false },
  ] as const)("starts a fresh $kind follow-up from origin, legacy=$legacy", async (variant) => {
    const fixture = await insertWakeEffect();
    await updateTaskPolicy(db, fixture.taskId, {
      kind: variant.kind,
      baseBranch: variant.baseBranch ?? "main",
    });
    const branchName = `unc/follow-up-${fixture.taskId}/coordinator-followup-1`;
    await db.update(agents).set({ branchName }).where(eq(agents.id, fixture.agentId));
    await db
      .update(taskEffects)
      .set({
        payload: {
          reason: "successful follow-up",
          ...(variant.legacy ? {} : { freshBranch: true }),
        },
      })
      .where(eq(taskEffects.id, fixture.effect.id));
    const sends = countSends();
    await runEffectSweep(db, { effectIds: [fixture.effect.id] });
    expect(sends()).toBe(1);
    const command = runtimeMocks.sendCommandWithAck.mock.calls[0]?.[1].command;
    expect(command).toMatchObject({
      type: "SpawnAgent",
      gitConfig: {
        worktree: {
          type: "Branch",
          branch: branchName,
          parentBranch: variant.baseBranch ?? "main",
        },
      },
    });
    if (command?.type !== "SpawnAgent") throw new Error("Expected SpawnAgent");
    expect(command.gitConfig?.worktree).not.toHaveProperty("localStartPoint");
    expect(command.gitConfig?.worktree).not.toHaveProperty("preserveExistingBranch");
    await runEffectSweep(db, { effectIds: [fixture.effect.id] });
    expect(sends()).toBe(1);
  });

  it.each(["default", "credential", "base"] as const)(
    "revalidates a non-default pinned wake after the dispatch marker (%s)",
    async (change) => {
      const mint = vi.spyOn(getForgeTokenMinter(), "mintInstallationToken").mockResolvedValue({
        token: "pinned-wake-token",
        expiresAt: new Date(Date.now() + 3_600_000),
        permissions: { contents: "read", metadata: "read" },
        repositoryIds: [17],
        repositorySelection: "selected",
      });
      try {
        const fixture = await insertWakeEffect();
        const [scope] = await db
          .select({ projectId: tasks.projectId, accountId: projects.accountId })
          .from(tasks)
          .innerJoin(projects, eq(projects.id, tasks.projectId))
          .where(eq(tasks.id, fixture.taskId));
        if (!scope) throw new Error("Missing test task scope");
        const common = {
          ...scope,
          defaultBranch: "main",
          state: "attached",
          gitProvider: "github",
          origin: "https://github.com",
        } as const;
        await db.transaction((tx) =>
          insertProjectRemote(tx, {
            ...common,
            name: "original-default",
            repoUrl: "https://github.com/o/original-default",
            forgeRepoId: "16",
          }),
        );
        const pinned = await db.transaction((tx) =>
          insertProjectRemote(tx, {
            ...common,
            name: "work",
            repoUrl: "https://github.com/o/pinned",
            forgeRepoId: "17",
          }),
        );
        expect(pinned.isDefault).toBe(false);
        const other = await db.transaction((tx) =>
          insertProjectRemote(tx, {
            ...common,
            name: "other",
            repoUrl: "https://github.com/o/other",
            forgeRepoId: "18",
          }),
        );
        const integrationId = ulid();
        await db.insert(accountIntegrations).values({
          id: integrationId,
          accountId: scope.accountId,
          provider: "github_app",
          externalId: { default: "1717", credential: "1718", base: "1719" }[change],
          displayName: "Pinned wake installation",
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
        await updateTaskPolicy(db, fixture.taskId, {
          baseBranch: "main",
          deliveryCode: "required",
        });
        await db.update(tasks).set({ remoteId: pinned.id }).where(eq(tasks.id, fixture.taskId));
        const owner = {
          provider: "github",
          forgeOrigin: "https://github.com",
          repositoryId: "17",
        } as const;
        await db
          .update(agents)
          .set({
            executionProjectId: scope.projectId,
            executionRepo: {
              kind: "git",
              projectId: scope.projectId,
              repoUrl: pinned.repoUrl,
              effectiveRepoUrl: pinned.repoUrl,
              defaultBranch: "main",
              gitProvider: "github",
              verifiedOwner: owner,
              readOnly: false,
            },
          })
          .where(eq(agents.id, fixture.agentId));
        const sent = countSends();
        const afterRuntimeDispatchMarked = vi.fn(async () => {
          if (change === "credential") {
            await db
              .update(accountIntegrations)
              .set({ coverage: [] })
              .where(eq(accountIntegrations.id, integrationId));
          } else if (change === "base") {
            await db
              .update(tasks)
              .set({ baseBranch: "release" })
              .where(eq(tasks.id, fixture.taskId));
          } else {
            await db.transaction(async (tx) => {
              await setDefaultProjectRemote(tx, other);
              await tx
                .update(projectGitRemotes)
                .set({ defaultBranch: "stable/v2" })
                .where(eq(projectGitRemotes.id, pinned.id));
            });
          }
        });
        await runEffectSweep(db, { effectIds: [fixture.effect.id], afterRuntimeDispatchMarked });
        const [settledEffect] = await db
          .select({ state: taskEffects.state, lastError: taskEffects.lastError })
          .from(taskEffects)
          .where(eq(taskEffects.id, fixture.effect.id));
        expect(afterRuntimeDispatchMarked, JSON.stringify(settledEffect)).toHaveBeenCalledOnce();
        expect(sent()).toBe(change === "default" ? 1 : 0);
        const [record] = await db
          .select()
          .from(spawnCredentialWitnesses)
          .where(eq(spawnCredentialWitnesses.effectId, fixture.effect.id));
        expect(record?.repoExpiries).toMatchObject([
          {
            remote: { owner, witness: { transportUrl: pinned.repoUrl } },
          },
        ]);
        const command = runtimeMocks.sendCommandWithAck.mock.calls[0]?.[1].command;
        expect(command).toMatchObject({
          type: "SpawnAgent",
          gitConfig: {
            repoUrl: pinned.repoUrl,
            verifiedOwner: owner,
            worktree: { parentBranch: "main" },
          },
        });
        if (command?.type !== "SpawnAgent") throw new Error("Expected SpawnAgent");
        expect(command.gitConfig).not.toHaveProperty("remoteCredential");
        expect(
          runtimeMocks.sendCommandWithAck.mock.calls.every(
            ([, message]) => message.command.type === "SpawnAgent",
          ),
        ).toBe(true);
      } finally {
        mint.mockRestore();
        vi.unstubAllEnvs();
      }
    },
  );

  it("rechecks personal placement at the fenced dispatch boundary", async () => {
    const fixture = await insertWakeEffect();
    const other = await scaffoldTask(db, { withWorker: false });
    const [task] = await db.select().from(tasks).where(eq(tasks.id, fixture.taskId));
    if (!task) throw new Error("missing fixture");
    const [scope] = await db.select().from(projects).where(eq(projects.id, task.projectId));
    if (!scope) throw new Error("missing account");
    await db.insert(members).values({
      id: ulid(),
      organizationId: scope.accountId,
      userId: other.userId,
      role: "member",
      createdAt: new Date(),
    });
    const sends = countSends();
    const changePlacement = vi.fn(async () => {
      await db
        .update(runtimes)
        .set({ assigneeUserId: other.userId })
        .where(eq(runtimes.id, fixture.runtimeId));
    });
    await runEffectSweep(db, {
      effectIds: [fixture.effect.id],
      kinds: ["runtime_wake"],
      limit: 1,
      afterRuntimeDispatchMarked: changePlacement,
    });
    expect(changePlacement).toHaveBeenCalledOnce();
    const [runtime] = await db.select().from(runtimes).where(eq(runtimes.id, fixture.runtimeId));
    expect(runtime?.assigneeUserId).toBe(other.userId);
    expect(sends()).toBe(0);
  });

  it("sends the effect ULID unchanged in the real protocol envelope across a proven no-send retry", async () => {
    restoreForgeProbe();
    const fixture = await insertWakeEffect();
    const outbound: ControlPlaneToRuntimeMessage[] = [];
    runtimeMocks.sendCommandWithAck.mockImplementation(
      async (_runtimeId, message, _timeout, _capability, _authority, before, fence) => {
        await before?.();
        const parsed = controlPlaneToRuntimeMessageSchema.parse(message);
        const ack = {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: parsed.commandId,
          accepted: true,
        } as const;
        if (parsed.command.type === "ProviderOp" && parsed.command.op.type === "probe") {
          await fence?.(() => undefined);
          return {
            ...ack,
            result: {
              ok: true,
              value: { gitProvider: "github", defaultBranch: "main", repoId: "123" },
            },
          };
        }
        expect(parsed.command.type).toBe("SpawnAgent");
        outbound.push(parsed);
        if (outbound.length === 1)
          throw new SessionSupersededError("socket replaced before ws.send");
        await fence?.(() => undefined);
        return ack;
      },
    );

    const first = await runEffectSweep(db, {
      effectIds: [fixture.effect.id],
      kinds: ["runtime_wake"],
      limit: 1,
    });
    expect(first).toMatchObject({ claimed: 1, failed: 1, ambiguous: 0 });
    const [pending] = await db
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.id, fixture.effect.id));
    expect(pending, pending?.lastError ?? undefined).toMatchObject({
      state: "pending",
      attemptState: "claimed",
      attempts: 1,
    });
    expect(pending?.dispatchedAt).toBeNull();

    await db
      .update(taskEffects)
      .set({ availableAt: dbNow() })
      .where(eq(taskEffects.id, fixture.effect.id));
    const retry = await runEffectSweep(db, {
      now: await effectRetryClock(db, { effectIds: [fixture.effect.id] }),
      effectIds: [fixture.effect.id],
      kinds: ["runtime_wake"],
      limit: 1,
    });

    expect(retry).toMatchObject({ claimed: 1, failed: 0, ambiguous: 1 });
    expect(outbound).toHaveLength(2);
    for (const envelope of outbound) {
      expect(envelope.command).toMatchObject({
        type: "SpawnAgent",
        agentId: String(fixture.agentId),
        executionGeneration: 7,
        spawnIncarnationId: fixture.spawnIncarnationId,
      });
      expect(envelope.commandId).toBe(fixture.effect.id);
      expect(wireCommandIdSchema.parse(envelope.commandId)).toBe(fixture.effect.id);
    }
    expect(outbound[1]?.commandId).toBe(outbound[0]?.commandId);
  });

  it("settles only the exact wake effect from matching generation and incarnation evidence", async () => {
    const fixture = await insertWakeEffect();
    runtimeMocks.sendCommandWithAck.mockImplementation(
      async (_runtimeId, message, _timeout, _capability, _authority, before, fence) => {
        await before?.();
        await fence?.(() => undefined);
        const parsed = controlPlaneToRuntimeMessageSchema.parse(message);
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: parsed.commandId,
          accepted: true,
        };
      },
    );

    await expect(
      runEffectSweep(db, {
        effectIds: [fixture.effect.id],
        kinds: ["runtime_wake"],
        limit: 1,
      }),
    ).resolves.toMatchObject({ claimed: 1, ambiguous: 1 });

    const settle = (generation: number, spawnIncarnationId: string) =>
      db.transaction(async (tx: AppDbOrTx) => {
        await fixture.authority.assertHeld(tx);
        return settleRuntimeSpawnEffectsFromEvidence(tx, {
          runtimeId: fixture.runtimeId,
          agentId: fixture.agentId,
          executionGeneration: generation,
          spawnIncarnationId,
        });
      });

    await expect(settle(8, fixture.spawnIncarnationId)).resolves.toEqual([]);
    await expect(settle(7, crypto.randomUUID())).resolves.toEqual([]);
    const [unsettled] = await db
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.id, fixture.effect.id));
    expect(unsettled).toMatchObject({ state: "ambiguous", attemptState: "dispatched" });

    await expect(settle(7, fixture.spawnIncarnationId)).resolves.toEqual([fixture.effect.id]);
    const [settled] = await db
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.id, fixture.effect.id));
    expect(settled).toMatchObject({ state: "succeeded", attemptState: "acked" });
  });

  it("does not send after terminal state wins between the marker and socket fence", async () => {
    const fixture = await insertWakeEffect();
    let sends = 0;
    runtimeMocks.sendCommandWithAck.mockImplementation(
      async (_runtimeId, message, _timeout, _capability, _authority, before, fence) => {
        await before?.();
        await fence?.(() => {
          sends += 1;
        });
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: message.commandId,
          accepted: true,
        };
      },
    );

    const result = await runEffectSweep(db, {
      effectIds: [fixture.effect.id],
      kinds: ["runtime_wake"],
      limit: 1,
      afterRuntimeDispatchMarked: async () => {
        await claimTaskCloseTransition(db, fixture.effect.taskId, {
          commandId: `test:wake-close:${fixture.effect.id}`,
          ingress: "browser",
          status: "cancelled",
          cause: "user",
        });
      },
    });

    expect(result).toMatchObject({ claimed: 1, failed: 1, lostLease: 0 });
    expect(sends).toBe(0);
    const [settled] = await db
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.id, fixture.effect.id));
    expect(settled).toMatchObject({ state: "dead", attemptState: "dispatched" });
    expect(settled?.dispatchedAt).not.toBeNull();
  });

  it("sends a lifecycle-origin wake after an unrelated same-cycle task fact moves the cursor", async () => {
    const fixture = await insertWakeEffect({ lifecycleOrigin: true });
    const sends = countSends();
    // The wake is armed by `TaskResumed`, and a
    // validation request appended `ResultValidationStarted` before the sweep
    // ran. The agent still has no process; the wake must still spawn it.
    const [state] = await db
      .select({ head: taskStates.lastLifecycleEventId, cycle: taskStates.cycle })
      .from(taskStates)
      .where(eq(taskStates.taskId, fixture.taskId));
    if (!state) throw new Error("missing task state");
    const successor = ulid();
    await db.insert(events).values({
      id: successor,
      taskId: fixture.taskId,
      eventType: "ResultValidationStarted",
      source: "system",
      payload: {
        type: "ResultValidationStarted",
        cycle: state.cycle,
        roundId: ulid(),
        owner: { kind: "result", resultId: ulid(), attemptId: ulid() },
      },
      lifecycleSubjectKind: "task",
      lifecycleTaskId: fixture.taskId,
      previousLifecycleEventId: state.head,
    });
    await db
      .update(taskStates)
      .set({ lastLifecycleEventId: successor, lastLifecycleSubjectKind: "task" })
      .where(eq(taskStates.taskId, fixture.taskId));

    const result = await runEffectSweep(db, {
      effectIds: [fixture.effect.id],
      kinds: ["runtime_wake"],
      limit: 1,
    });

    expect(result).toMatchObject({ claimed: 1, failed: 0 });
    expect(sends()).toBe(1);
    const [settled] = await db
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.id, fixture.effect.id));
    expect(settled?.state).not.toBe("dead");
    expect(settled?.dispatchedAt).not.toBeNull();
  });

  it("refuses a wake into a task that parked dormant after the wake was armed", async () => {
    const fixture = await insertWakeEffect({ lifecycleOrigin: true });
    const sends = countSends();
    await db
      .update(taskStates)
      .set({ phase: "assess", assessMode: "dormant" })
      .where(eq(taskStates.taskId, fixture.taskId));

    const result = await runEffectSweep(db, {
      effectIds: [fixture.effect.id],
      kinds: ["runtime_wake"],
      limit: 1,
    });

    expect(result).toMatchObject({ claimed: 1, failed: 1 });
    expect(sends()).toBe(0);
    const [settled] = await db
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.id, fixture.effect.id));
    expect(settled).toMatchObject({ state: "dead" });
    expect(settled?.lastError).toMatch(/task_phase fence/);
  });

  it.each(["the task's repository", "another repository"] as const)(
    "wakes a coordinator whose unverified checkout was removed only with proof: %s",
    async (saved) => {
      const fixture = await insertWakeEffect();
      const matches = saved === "the task's repository";
      await removeUnverifiedCheckout(db, {
        agentId: fixture.agentId,
        projectId: fixture.scope.projectId,
        sessionId: "saved-session",
        ...(matches ? {} : { repoUrl: "https://github.com/o/other" }),
      });
      const inputId = ulid();
      await db.insert(pendingAgentInputs).values({
        id: inputId,
        taskId: fixture.taskId,
        targetAgentId: fixture.agentId,
        payload: "Continue the reopened work",
        kind: "review_notice",
      });
      const sends = countSends();
      await runEffectSweep(db, { effectIds: [fixture.effect.id] });
      const current = async () => {
        const [row] = await db.select().from(agents).where(eq(agents.id, fixture.agentId));
        return row;
      };
      if (matches) {
        expect(sends()).toBe(1);
        expect(runtimeMocks.sendCommandWithAck.mock.calls[0]?.[1].command).toMatchObject({
          type: "SpawnAgent",
          sessionId: "saved-session",
          gitConfig: { repoUrl: FIXTURE_GIT_ROUTE.repoUrl },
        });
        expect(await current()).toMatchObject({
          errorType: null,
          executionRepo: { verifiedOwner: FIXTURE_GIT_ROUTE.verifiedOwner },
        });
        return;
      }
      await sweepOwnerlessPendingInputs(db, { runtimeId: fixture.runtimeId });
      expect(sends()).toBe(0);
      expect(await current()).toMatchObject({
        state: "errored",
        errorType: "spawn_failed",
        lastErrorMessage: "The agent cannot start: its repository could not be verified",
        sessionId: "saved-session",
      });
      expect(
        await db
          .select({ kind: taskEffects.effectKind, state: taskEffects.state })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, fixture.taskId),
              eq(taskEffects.agentId, String(fixture.agentId)),
            ),
          ),
      ).toEqual([{ kind: "runtime_wake", state: "dead" }]);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, inputId)),
      ).toMatchObject([{ dispatchClaimedAt: null }]);
    },
  );

  it.each([
    { restartBudget: "charge", used: 0, count: 1, errorType: null },
    {
      restartBudget: "charge",
      used: AUTO_START_MAX - 1,
      count: AUTO_START_MAX,
      errorType: "restart_loop",
    },
    { restartBudget: "none", used: AUTO_START_MAX, count: AUTO_START_MAX, errorType: null },
  ])(
    "counts only a charged wake that fails before the send: $restartBudget, $used used",
    async ({ restartBudget, used, count, errorType }) => {
      const fixture = await insertWakeEffect();
      await db
        .update(taskEffects)
        .set({
          payload: sql`${taskEffects.payload} || jsonb_build_object('restartBudget', ${restartBudget}::text)`,
        })
        .where(eq(taskEffects.id, fixture.effect.id));
      await db.update(agents).set({ autoStartCount: used }).where(eq(agents.id, fixture.agentId));
      await db
        .update(runtimes)
        .set({ availableAdapters: [] })
        .where(eq(runtimes.id, fixture.runtimeId));
      const sends = countSends();

      await runEffectSweep(db, { effectIds: [fixture.effect.id] });

      expect(sends()).toBe(0);
      const [effect] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, fixture.effect.id));
      expect(effect?.state).toBe("dead");
      const [agent] = await db.select().from(agents).where(eq(agents.id, fixture.agentId));
      expect(agent).toMatchObject({ state: "errored", autoStartCount: count, errorType });
    },
  );

  it("dispatches the approved-plan wake for a coordinator rested on idle TTL after a completed turn", async () => {
    const scaffold = await scaffoldVerifiedGitTask(db, {
      withWorker: false,
      taskStatus: "planning",
      coordinatorState: "unknown",
      requirePlanApproval: true,
      taskNumber: Math.floor(Math.random() * 1_000_000) + 1,
      taskSlug: `wake-release-${ulid().slice(-10).toLowerCase()}`,
    });
    const runtime = await createTestRuntime(db, {
      accountId: scaffold.accountId,
    });
    const connectionId = crypto.randomUUID();
    runtimeMocks.authority = sessionAuthority(runtime.runtimeId, connectionId, 1);
    await db
      .update(runtimes)
      .set({ status: "connected", activeConnectionId: connectionId, activeConnectionSeq: 1 })
      .where(eq(runtimes.id, runtime.runtimeId));
    await connectTestRuntime(db, runtime.runtimeId);
    await db
      .update(tasks)
      .set({ runtimeId: runtime.runtimeId })
      .where(eq(tasks.id, scaffold.taskId));
    const restedIncarnationId = crypto.randomUUID();
    await db
      .update(agents)
      .set({
        runtimeId: runtime.runtimeId,
        state: "unknown",
        pid: null,
        turnIncarnationId: restedIncarnationId,
        turnEpoch: 1,
        stopReason: "idle_ttl",
        intentionalStopAt: new Date(),
      })
      .where(eq(agents.id, scaffold.coordinator.id));
    await installExactCurrentPlanSnapshot(db, {
      planId: ulid(),
      taskId: scaffold.taskId,
      content: "Phase 1: do X",
      approvalStatus: "approved",
    });

    const sends = countSends();
    await releaseApprovedPlan(db, { taskId: scaffold.taskId });

    const [armed] = await db
      .select()
      .from(taskEffects)
      .where(
        and(eq(taskEffects.taskId, scaffold.taskId), eq(taskEffects.effectKind, "runtime_wake")),
      );
    if (!armed) throw new Error("release armed no runtime_wake");
    expect(armed.turnEpoch).toBeNull();
    const [woken] = await db.select().from(agents).where(eq(agents.id, scaffold.coordinator.id));
    expect(woken?.turnIncarnationId).toBe(armed.spawnIncarnationId);
    expect(woken?.turnIncarnationId).not.toBe(restedIncarnationId);
    expect(woken?.turnEpoch).toBe(0);

    await runEffectSweep(db, { effectIds: [armed.id], kinds: ["runtime_wake"], limit: 1 });

    // PLAN_APPROVED waits for the committed AgentSpawned, not the wake ACK.
    expect(sends()).toBe(1);
    expect(
      runtimeMocks.sendCommandWithAck.mock.calls.map(([, message]) => message.command.type),
    ).toEqual(["SpawnAgent"]);
    const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, armed.id));
    expect(settled?.state).not.toBe("dead");
    expect(settled?.lastError ?? null).toBeNull();

    // The resumed process must receive the queued PLAN_APPROVED.
    const [resumed] = await db.select().from(agents).where(eq(agents.id, scaffold.coordinator.id));
    if (!resumed) throw new Error("missing coordinator");
    expect(resumed).toMatchObject({ stopReason: null, intentionalStopAt: null });
    expect(
      agentInputCapability(
        { ...resumed, state: "idle", pid: 4242 },
        { id: runtime.runtimeId, status: "connected" },
      ),
    ).toEqual({ capability: "send", permittedInputKinds: "all" });
  });
});

let wakeInstallationSerial = 0;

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
    externalId: String(1750 + ++wakeInstallationSerial),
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

describe("failed wake settlement and historical reconciliation", () => {
  async function failedSignal(
    fixture: Awaited<ReturnType<typeof insertWakeEffect>>,
    failedRepoUrl?: string,
  ) {
    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    const { identifiedRuntimeSignal, testSignalContext } =
      await import("../helpers/runtime-signal");
    await handleRuntimeSignal(
      identifiedRuntimeSignal({
        type: "SpawnFailed",
        agentId: String(fixture.agentId),
        executionGeneration: 7,
        spawnIncarnationId: fixture.spawnIncarnationId,
        error: "git fetch failed",
        errorClass: failedRepoUrl ? "auth_rejected" : "permanent",
        failedRepoUrl,
      }),
      testSignalContext({
        runtimeId: fixture.runtimeId,
        connectionId: fixture.authority.connectionId,
        signalId: crypto.randomUUID(),
        sessionAuthority: fixture.authority,
      }),
    );
  }
  it.each(["reason", "empty", "followup", "legacy-followup"] as const)(
    "rearms an expired-credential wake without a first-start retry counter, payload=%s",
    async (payloadShape) => {
      const fixture = await insertWakeEffect();
      if (payloadShape === "empty")
        await db
          .update(taskEffects)
          .set({ payload: {} })
          .where(eq(taskEffects.id, fixture.effect.id));
      const isFollowup = payloadShape === "followup" || payloadShape === "legacy-followup";
      if (isFollowup) {
        await updateTaskPolicy(db, fixture.taskId, { kind: "goal" });
        await db
          .update(taskEffects)
          .set({
            payload: {
              reason: "successful follow-up",
              ...(payloadShape === "followup" ? { freshBranch: true } : {}),
            },
          })
          .where(eq(taskEffects.id, fixture.effect.id));
      }
      const { projectId, accountId } = fixture.scope;
      const mint = await mintSpawnCredential({ projectId, accountId }, 30_000);
      const outbound: ControlPlaneToRuntimeMessage[] = [];
      checkedSpyOn(commands, "sendRuntimeCommand").mockImplementation(async (...args) => {
        const message = wireEnvelopeOf(args);
        await runSendBoundary(args, () => {
          outbound.push(message);
        });
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: message.commandId,
          accepted: true,
        };
      });
      try {
        const sends = () => outbound.length;
        await runEffectSweep(db, { effectIds: [fixture.effect.id] });
        const [dispatched] = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, fixture.effect.id));
        expect(sends(), dispatched?.lastError ?? undefined).toBe(1);
        const [witness] = await db
          .select()
          .from(spawnCredentialWitnesses)
          .where(eq(spawnCredentialWitnesses.effectId, fixture.effect.id));
        expect(witness?.kind).toBe("wake");
        await failedSignal(fixture, witness?.repoExpiries[0]?.repoUrl);
        const [retry] = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, fixture.effect.id));
        expect(retry).toMatchObject({ state: "pending", attemptState: null });
        expect(retry?.payload).not.toHaveProperty("transientRetries");
        expect(retry?.spawnIncarnationId).not.toBe(fixture.spawnIncarnationId);
        if (!retry?.spawnIncarnationId || !witness) throw new Error("Missing wake replacement");
        const { runtimeWakeAttemptFromEffect } =
          await import("@/server/task-state/effects/runtime-spawn");
        expect(runtimeWakeAttemptFromEffect(retry)).toMatchObject({
          credentialReissueRoot: fixture.effect.id,
          credentialReissueRepo: witness.repoExpiries[0]?.repoUrl,
          ...(isFollowup ? { freshBranch: true } : {}),
        });
        await runEffectSweep(db, { effectIds: [fixture.effect.id] });
        expect(sends()).toBe(2);
        expect(mint.mock.calls.map(([, options]) => options?.fresh === true)).toEqual([
          false,
          true,
        ]);
        expect(new Set(outbound.map((message) => message.commandId)).size).toBe(2);
        if (isFollowup) {
          for (const message of outbound) {
            if (message.command.type !== "SpawnAgent") throw new Error("Expected SpawnAgent");
            expect(message.command.gitConfig?.worktree).not.toHaveProperty("localStartPoint");
            expect(message.command.gitConfig?.worktree).not.toHaveProperty(
              "preserveExistingBranch",
            );
          }
        }
        expect(outbound[1]?.command).toMatchObject({
          type: "SpawnAgent",
          executionGeneration: 7,
          spawnIncarnationId: retry.spawnIncarnationId,
        });
        await runEffectSweep(db, { effectIds: [fixture.effect.id] });
        expect(sends()).toBe(2);
        // A replacement whose credential expires has exhausted this launch's budget.
        await db
          .update(spawnCredentialWitnesses)
          .set({ repoExpiries: witness.repoExpiries })
          .where(eq(spawnCredentialWitnesses.incarnation, retry.spawnIncarnationId));
        await failedSignal(
          { ...fixture, spawnIncarnationId: retry.spawnIncarnationId },
          witness.repoExpiries[0]?.repoUrl,
        );
        const [terminal] = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, fixture.effect.id));
        expect(terminal?.state).toBe("dead");
        await runEffectSweep(db, { effectIds: [fixture.effect.id] });
        expect(sends()).toBe(2);
        expect(mint.mock.calls.map(([, options]) => options?.fresh === true)).toEqual([
          false,
          true,
        ]);
      } finally {
        mint.mockRestore();
      }
    },
  );

  it("an exact-incarnation SpawnFailed kills an acked ambiguous wake", async () => {
    const fixture = await insertWakeEffect();
    countSends();
    await runEffectSweep(db, { effectIds: [fixture.effect.id] });
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, fixture.effect.id)))[0],
    ).toMatchObject({ state: "ambiguous", attemptState: "dispatched" });
    await failedSignal(fixture);
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, fixture.effect.id)))[0],
    ).toMatchObject({
      state: "dead",
      leaseToken: null,
      leaseExpiresAt: null,
      lastError: "git fetch failed",
    });
  });

  it.each([false, true])(
    "repairs the obsolete-tagged historical incident, user stopped=%s",
    async (userStopped) => {
      const fixture = await insertWakeEffect();
      const sends = countSends();
      await runEffectSweep(db, { effectIds: [fixture.effect.id] });
      expect(sends()).toBe(1);
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.id, fixture.effect.id)))[0],
      ).toMatchObject({
        state: "ambiguous",
        attemptState: "dispatched",
        ambiguityDetail: { kind: "spawn_ack_without_evidence" },
      });
      await db
        .update(agents)
        .set({
          state: "unknown",
          pid: null,
          runtimeSpawnAcceptedIncarnationId: null,
          runtimeSpawnAcceptedConnectionSeq: null,
          ...(userStopped ? { intentionalStopAt: new Date(), stopReason: "user_stop" } : {}),
        })
        .where(eq(agents.id, fixture.agentId));
      const { appendRuntimeAgentLifecycle } = await import("@/server/runtime/signals/lifecycle");
      await db.transaction((tx) =>
        appendRuntimeAgentLifecycle(tx, {
          taskId: fixture.taskId,
          agentId: fixture.agentId,
          signalId: crypto.randomUUID(),
          obsoleteReason: "intentional stop already owns the process",
          payload: {
            type: "AgentLifecycleSpawnFailed",
            agentId: fixture.agentId,
            runtimeId: fixture.runtimeId,
            executionGeneration: 7,
            spawnIncarnationId: fixture.spawnIncarnationId,
            error: "git fetch origin failed: unexpected http status code: 503",
          },
        }),
      );
      const inputId = ulid();
      await db.insert(pendingAgentInputs).values({
        id: inputId,
        taskId: fixture.taskId,
        targetAgentId: fixture.agentId,
        kind: "review_notice",
        payload: "historical queued assignment",
      });
      const { reconcileStrandedSpawnFailedEffects } = await import("@/server/engine/spawn-repair");
      const { sweepOwnerlessPendingInputs } = await import("@/server/engine/pending-input-outbox");
      expect(await reconcileStrandedSpawnFailedEffects(db, { limit: 50 })).toBe(1);
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.id, fixture.effect.id)))[0]
          ?.state,
      ).toBe("dead");
      expect(await reconcileStrandedSpawnFailedEffects(db, { limit: 50 })).toBe(0);
      await sweepOwnerlessPendingInputs(db, { runtimeId: fixture.runtimeId });
      await runEffectSweep(db, { kinds: ["agent_spawn_request"] });
      await runEffectSweep(db, { kinds: ["runtime_spawn"] });
      const requests = (
        await db.select().from(taskEffects).where(eq(taskEffects.taskId, fixture.taskId))
      ).filter((e) => e.effectKind === "agent_spawn_request");
      if (userStopped) {
        expect(requests).toEqual([]);
        expect(sends()).toBe(1);
        expect(
          (await db.select().from(agents).where(eq(agents.id, fixture.agentId)))[0],
        ).toMatchObject({ state: "unknown", pid: null, stopReason: "user_stop" });
        return;
      }
      expect(requests).toHaveLength(1);
      const [agent] = await db.select().from(agents).where(eq(agents.id, fixture.agentId));
      if (!agent?.turnIncarnationId) throw new Error("missing repaired incarnation");
      expect(agent.turnIncarnationId).not.toBe(fixture.spawnIncarnationId);
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      const { identifiedRuntimeSignal, testSignalContext } =
        await import("../helpers/runtime-signal");
      const context = () =>
        testSignalContext({
          runtimeId: fixture.runtimeId,
          connectionId: fixture.authority.connectionId,
          signalId: crypto.randomUUID(),
          sessionAuthority: fixture.authority,
        });
      const identity = {
        agentId: String(agent.id),
        executionGeneration: agent.executionGeneration,
        spawnIncarnationId: agent.turnIncarnationId,
        turnEpoch: 0,
      };
      await handleRuntimeSignal(
        identifiedRuntimeSignal({ type: "AgentSpawned", ...identity, pid: 555 }),
        context(),
      );
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "AgentStateChanged",
          ...identity,
          state: { newState: "idle" },
        }),
        context(),
      );
      const { dispatchPendingInputsForAgent } = await import("@/server/engine/delivery");
      await dispatchPendingInputsForAgent(db, agent.id);
      await dispatchPendingInputsForAgent(db, agent.id);
      expect(
        runtimeMocks.sendCommandWithAck.mock.calls.filter(
          ([, c]) =>
            c.command.type === "SendInput" &&
            c.command.text.includes("historical queued assignment"),
        ),
      ).toHaveLength(1);
    },
  );
});

describe("accepted spawn reservation input", () => {
  async function queuedWake() {
    const f = await insertWakeEffect();
    const id = ulid();
    await db.insert(pendingAgentInputs).values({
      id,
      taskId: f.taskId,
      targetAgentId: f.agentId,
      kind: "review_notice",
      payload: "wake input",
    });
    return { ...f, inputId: id };
  }

  it("holds queued and later input past the wake ACK until AgentSpawned, retaining the unresolved spawn effect", async () => {
    const f = await queuedWake();
    const sent: string[] = [];
    runtimeMocks.sendCommandWithAck.mockImplementation(async (...args) => {
      const { runSendBoundary } = await import("../helpers/runtime-command-mocks");
      await runSendBoundary(args, () => {
        sent.push(args[1].command.type);
      });
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: args[1].commandId,
        accepted: true,
      };
    });
    await runEffectSweep(db, { effectIds: [f.effect.id] });
    expect(sent).toEqual(["SpawnAgent"]);
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    expect(agent).toMatchObject({
      state: "unknown",
      pid: null,
      runtimeSpawnAcceptedIncarnationId: f.spawnIncarnationId,
      runtimeSpawnAcceptedConnectionSeq: 1,
    });
    const [effect] = await db.select().from(taskEffects).where(eq(taskEffects.id, f.effect.id));
    expect(effect).toMatchObject({
      state: "ambiguous",
      attemptState: "dispatched",
      ambiguityDetail: { kind: "spawn_ack_without_evidence" },
    });
    const laterId = ulid();
    await db.insert(pendingAgentInputs).values({
      id: laterId,
      taskId: f.taskId,
      targetAgentId: f.agentId,
      kind: "review_notice",
      payload: "later input",
    });
    const { ensurePendingInputsDrainable } = await import("@/server/engine/delivery");
    expect(await ensurePendingInputsDrainable(db, f.agentId, { authority: f.authority })).toBe(
      "queue",
    );
    expect(sent).toEqual(["SpawnAgent"]);
    await runEffectSweep(db, { effectIds: [f.effect.id] });
    expect(sent.filter((type) => type === "SpawnAgent")).toHaveLength(1);
    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    const { identifiedRuntimeSignal, testSignalContext } =
      await import("../helpers/runtime-signal");
    await handleRuntimeSignal(
      identifiedRuntimeSignal({
        type: "AgentSpawned",
        agentId: String(f.agentId),
        executionGeneration: 7,
        spawnIncarnationId: f.spawnIncarnationId,
        turnEpoch: 0,
        pid: 555,
      }),
      testSignalContext({
        runtimeId: f.runtimeId,
        connectionId: f.authority.connectionId,
        sessionAuthority: f.authority,
        signalId: crypto.randomUUID(),
      }),
    );
    // The committed spawn drains both rows to the now-live process.
    expect(sent).toEqual(["SpawnAgent", "SendInput", "SendInput"]);
  });

  it("keeps an accepted spawn accepted and its input unsent while AgentSpawned is pending", async () => {
    const f = await queuedWake();
    runtimeMocks.sendCommandWithAck.mockImplementation(async (...args) => {
      const { runSendBoundary } = await import("../helpers/runtime-command-mocks");
      await runSendBoundary(args);
      if (args[1].command.type === "SendInput") throw new Error("input delivery failed");
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: args[1].commandId,
        accepted: true,
      };
    });
    await runEffectSweep(db, { effectIds: [f.effect.id] });
    const [effect] = await db.select().from(taskEffects).where(eq(taskEffects.id, f.effect.id));
    expect(effect).toMatchObject({
      state: "ambiguous",
      attemptState: "dispatched",
      ambiguityDetail: { kind: "spawn_ack_without_evidence" },
    });
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    expect(agent?.runtimeSpawnAcceptedIncarnationId).toBe(f.spawnIncarnationId);
    expect(agent?.errorType).toBeNull();
    expect(
      runtimeMocks.sendCommandWithAck.mock.calls.map(([, message]) => message.command.type),
    ).toEqual(["SpawnAgent"]);
    const inputs = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.id, f.inputId));
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.dispatchClaimedAt).toBeNull();
  });

  it.each(["rejected", "timeout", "replacement"] as const)(
    "grants no reservation on %s ACK",
    async (failure) => {
      const f = await queuedWake();
      runtimeMocks.sendCommandWithAck.mockImplementation(async (...args) => {
        const { runSendBoundary } = await import("../helpers/runtime-command-mocks");
        await runSendBoundary(args);
        if (failure === "timeout") {
          const { CommandAckTimeoutError } = await import("@/server/runtime/command-errors");
          throw new CommandAckTimeoutError({
            runtimeId: f.runtimeId,
            commandId: args[1].commandId,
            commandType: "SpawnAgent",
            dispatchedAt: new Date(),
            timeoutMs: 10,
          });
        }
        if (failure === "replacement") {
          await db
            .update(runtimes)
            .set({ activeConnectionId: crypto.randomUUID(), activeConnectionSeq: 2 })
            .where(eq(runtimes.id, f.runtimeId));
        }
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: args[1].commandId,
          accepted: failure !== "rejected",
          ...(failure === "rejected" ? { error: "reservation rejected" } : {}),
        };
      });
      await runEffectSweep(db, { effectIds: [f.effect.id] });
      const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
      expect(agent?.runtimeSpawnAcceptedIncarnationId).toBeNull();
      expect(
        runtimeMocks.sendCommandWithAck.mock.calls.map(([, message]) => message.command.type),
      ).not.toContain("SendInput");
      const [row] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.id, f.inputId));
      expect(row?.dispatchClaimedAt).toBeNull();
    },
  );

  it("clears same-session reservation on SpawnFailed without ever claiming its input", async () => {
    const f = await queuedWake();
    countSends();
    await runEffectSweep(db, { effectIds: [f.effect.id] });
    const [held] = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.id, f.inputId));
    expect(held?.dispatchClaimedAt).toBeNull();
    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    const { identifiedRuntimeSignal, testSignalContext } =
      await import("../helpers/runtime-signal");
    await handleRuntimeSignal(
      identifiedRuntimeSignal({
        type: "SpawnFailed",
        agentId: String(f.agentId),
        executionGeneration: 7,
        spawnIncarnationId: f.spawnIncarnationId,
        error: "spawn failed permanently",
        errorClass: "permanent",
      }),
      testSignalContext({
        runtimeId: f.runtimeId,
        connectionId: f.authority.connectionId,
        sessionAuthority: f.authority,
        signalId: crypto.randomUUID(),
      }),
    );
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    expect(agent).toMatchObject({
      runtimeSpawnAcceptedIncarnationId: null,
      runtimeSpawnAcceptedConnectionSeq: null,
      runtimeSpawnTerminalIncarnationId: f.spawnIncarnationId,
    });
    const [released] = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.id, f.inputId));
    expect(released?.dispatchClaimedAt).toBeNull();
  });
});

describe("trigger-head wake ownership", () => {
  it.each(["confirmed", "old epoch", "changed adopt witness"] as const)(
    "confirms only immutable adopt checkout after a reconnect snapshot: %s",
    async (scenario) => {
      const f = await insertWakeEffect();
      const { task } = await installTestCodeTarget(db, f.taskId, {
        adoptFromSha: "a".repeat(40),
        refusedAt: new Date(),
      });
      await db.update(agents).set({ branchName: "b1" }).where(eq(agents.id, f.agentId));
      await db
        .update(taskEffects)
        .set({
          payload: {
            reason: "code_target_reopen",
            codeTargetLaunch: freezeCodeTargetLaunch(task),
            restartBudget: "none",
          },
        })
        .where(eq(taskEffects.id, f.effect.id));
      countSends();
      await runEffectSweep(db, { effectIds: [f.effect.id] });
      const command = runtimeMocks.sendCommandWithAck.mock.calls[0]?.[1].command;
      if (command?.type !== "SpawnAgent") throw new Error("Missing adopt spawn");
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      const { activeAgentsSignal, identifiedRuntimeSignal, testSignalContext, TEST_STREAM_EPOCH } =
        await import("../helpers/runtime-signal");
      const context = () =>
        testSignalContext({
          runtimeId: f.runtimeId,
          connectionId: f.authority.connectionId,
          sessionAuthority: f.authority,
          signalId: crypto.randomUUID(),
        });
      await handleRuntimeSignal(
        activeAgentsSignal(
          [
            {
              agentId: String(f.agentId),
              executionGeneration: command.executionGeneration,
              spawnIncarnationId: command.spawnIncarnationId,
              pid: 456,
              state: "working",
              worktreePath: "/tmp/current-adopt",
              turnEpoch: 7,
            },
          ],
          f.authority.connectionId,
          { streamEpoch: TEST_STREAM_EPOCH, stateSequenceHighWater: 20 },
        ),
        context(),
      );
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.id, f.effect.id)))[0]?.state,
      ).toBe("succeeded");
      if (scenario === "old epoch")
        await db.update(tasks).set({ codeTargetEpoch: 4 }).where(eq(tasks.id, f.taskId));
      if (scenario === "changed adopt witness")
        await db
          .update(tasks)
          .set({ codeTargetAdoptFromSha: "c".repeat(40) })
          .where(eq(tasks.id, f.taskId));
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "AgentSpawned",
          agentId: String(f.agentId),
          executionGeneration: command.executionGeneration,
          spawnIncarnationId: command.spawnIncarnationId,
          streamEpoch: TEST_STREAM_EPOCH,
          stateSequence: 10,
          pid: 123,
          turnEpoch: 0,
          checkedOutHeadSha: "b".repeat(40),
          worktreePath: "/tmp/stale-adopt",
        }),
        context(),
      );
      const [confirmed] = await db.select().from(tasks).where(eq(tasks.id, f.taskId));
      expect(confirmed?.codeTargetRemoteHeadSha).toBe(
        (scenario === "confirmed" ? "b" : "a").repeat(40),
      );
      expect(confirmed?.codeTargetAdoptFromSha).toBe(
        scenario === "confirmed"
          ? null
          : (scenario === "changed adopt witness" ? "c" : "a").repeat(40),
      );
      expect(confirmed?.codeTargetPushRefusedAt === null).toBe(scenario === "confirmed");
      expect((await db.select().from(agents).where(eq(agents.id, f.agentId)))[0]).toMatchObject({
        pid: 456,
        state: "working",
        worktreePath: "/tmp/current-adopt",
        turnEpoch: 7,
      });
    },
  );

  it.each(["dispatching", "awaiting_result", "running"] as const)(
    "waits for a %s push to finish before adopting the remote branch",
    async (state) => {
      const f = await insertWakeEffect();
      const { task, target } = await installTestCodeTarget(db, f.taskId, {
        adoptFromSha: "a".repeat(40),
      });
      await db.update(agents).set({ branchName: "b1" }).where(eq(agents.id, f.agentId));
      await db
        .update(taskEffects)
        .set({
          payload: {
            reason: "code_target_reopen",
            codeTargetLaunch: freezeCodeTargetLaunch(task),
            restartBudget: "none",
          },
        })
        .where(eq(taskEffects.id, f.effect.id));
      const id = ulid();
      await db.insert(gitPushRequests).values({
        id,
        taskId: f.taskId,
        projectId: task.projectId,
        runtimeId: f.runtimeId,
        coordinatorAgentId: f.agentId,
        repoUrl: target.repository.repoUrl,
        gitProvider: target.repository.provider,
        defaultBranch: "main",
        branch: "b1",
        expectedRemoteHeadSha: "a".repeat(40),
        codeTargetEpoch: 2,
        origin: "manual",
        timeoutSeconds: 30,
        deadlineAt: new Date(Date.now() + 30_000),
        state,
      });
      const sends = countSends();
      await runEffectSweep(db, { effectIds: [f.effect.id] });
      expect(sends()).toBe(0);
      const [waiting] = await db.select().from(taskEffects).where(eq(taskEffects.id, f.effect.id));
      if (!waiting) throw new Error("Missing waiting wake");
      expect(waiting.state).toBe("pending");
      await db
        .update(gitPushRequests)
        .set({ state: "failed", completedAt: new Date() })
        .where(eq(gitPushRequests.id, id));
      await runEffectSweep(db, { effectIds: [f.effect.id], now: waiting.availableAt });
      expect(sends()).toBe(1);
    },
  );

  it.each(["adopt", "initial-refusal-adopt", "preserve"] as const)(
    "dispatches and confirms exact %s ownership",
    async (mode) => {
      const adopt = mode !== "preserve";
      const f = await insertWakeEffect();
      const sha = "a".repeat(40);
      const { task } = await installTestCodeTarget(db, f.taskId, {
        adoptFromSha: adopt ? sha : null,
        ...(mode === "initial-refusal-adopt" ? { remoteHeadSha: null } : {}),
      });
      await db.update(agents).set({ branchName: "b1" }).where(eq(agents.id, f.agentId));
      await db
        .update(taskEffects)
        .set({
          payload: {
            reason: adopt ? "code_target_reopen" : "ordinary recovery",
            codeTargetLaunch: freezeCodeTargetLaunch(task),
            restartBudget: "none",
          },
        })
        .where(eq(taskEffects.id, f.effect.id));
      const sends = countSends();
      await runEffectSweep(db, { effectIds: [f.effect.id] });
      expect(sends()).toBe(1);
      const command = runtimeMocks.sendCommandWithAck.mock.calls[0]?.[1].command;
      if (command?.type !== "SpawnAgent") throw new Error("Expected SpawnAgent");
      expect(command.gitConfig?.worktree).toMatchObject({
        type: "Branch",
        branch: "b1",
        refuseEviction: true,
        ...(adopt
          ? { adoptRemoteHead: true, adoptLocalExpectedSha: sha }
          : { preserveExistingBranch: true }),
      });
      expect(command.gitConfig?.worktree).not.toHaveProperty("expectedRemoteHeadSha");
      if (mode === "preserve")
        expect(command.gitConfig?.worktree).not.toHaveProperty("adoptRemoteHead");
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      const { identifiedRuntimeSignal, testSignalContext } =
        await import("../helpers/runtime-signal");
      const emit = () =>
        handleRuntimeSignal(
          identifiedRuntimeSignal({
            type: "AgentSpawned",
            agentId: String(f.agentId),
            pid: 123,
            executionGeneration: command.executionGeneration,
            spawnIncarnationId: command.spawnIncarnationId,
            checkedOutHeadSha: "b".repeat(40),
          }),
          testSignalContext({
            runtimeId: f.runtimeId,
            connectionId: f.authority.connectionId,
            sessionAuthority: f.authority,
            signalId: crypto.randomUUID(),
          }),
        );
      await emit();
      const [confirmed] = await db.select().from(tasks).where(eq(tasks.id, f.taskId));
      expect(confirmed).toMatchObject({
        codeTargetRemoteHeadSha: adopt ? "b".repeat(40) : sha,
        codeTargetAdoptFromSha: null,
        codeTargetPushRefusedAt: null,
        codeTargetEpoch: 3,
      });
      if (adopt) {
        await db
          .update(tasks)
          .set({ codeTargetRemoteHeadSha: "c".repeat(40) })
          .where(eq(tasks.id, f.taskId));
        await emit();
        expect(
          (await db.select().from(tasks).where(eq(tasks.id, f.taskId)))[0]?.codeTargetRemoteHeadSha,
        ).toBe("c".repeat(40));
      }
    },
  );

  it.each(["not sent yet", "runtime will retry", "ACK lost"] as const)(
    "waits for checkout removal before adopting the remote branch (%s)",
    async (removalState) => {
      const f = await insertWakeEffect();
      const { task } = await installTestCodeTarget(db, f.taskId, { adoptFromSha: "a".repeat(40) });
      await db.update(agents).set({ branchName: "b1" }).where(eq(agents.id, f.agentId));
      await db
        .update(taskEffects)
        .set({
          payload: {
            reason: "code_target_reopen",
            codeTargetLaunch: freezeCodeTargetLaunch(task),
            restartBudget: "none",
          },
        })
        .where(eq(taskEffects.id, f.effect.id));
      const request = { runtimeId: f.runtimeId, agentId: f.agentId, scope: "checkout" as const };
      await db.transaction(async (tx) => {
        await tx
          .select({ id: agents.id })
          .from(agents)
          .where(eq(agents.id, f.agentId))
          .for("update");
        await requestAgentDataRemoval(tx, [request]);
      });
      const row = await removalPending(db, f.runtimeId, f.agentId);
      if (!row) throw new Error("Missing checkout removal");
      if (removalState !== "not sent yet") {
        const now = new Date();
        const [lease] = await claimDueWakeups(db, {
          lane: "service",
          now,
          limit: 1,
          localSessions: [f.authority],
        });
        if (!lease) throw new Error("Missing removal service lease");
        const send = checkedSpyOn(commands, "sendRuntimeCommand");
        await send.withImplementation(
          async (...args) => {
            const message = wireEnvelopeOf(args);
            await runSendBoundary(args);
            if (removalState === "ACK lost") {
              throw new CommandAckLostError({
                runtimeId: f.runtimeId,
                commandId: message.commandId,
                commandType: message.command.type,
                dispatchedAt: now,
                message: "Removal acknowledgement lost",
              });
            }
            return {
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: message.commandId,
              accepted: true,
              result: { done: false, retrySoon: true },
            };
          },
          async () => {
            await sendAgentDataRemovals(
              {
                db,
                runtimeId: f.runtimeId,
                authority: f.authority,
                leaseToken: lease.leaseToken,
                leaseNow: () => now,
              },
              (removal, result) => settleAgentDataRemoval(db, removal, result),
            );
          },
        );
        expect(send).toHaveBeenLastCalledWith(
          f.runtimeId,
          { type: "RemoveCheckout", agentId: f.agentId },
          90_000,
          f.authority,
          undefined,
          undefined,
          expect.any(Function),
        );
        expect(await removalPending(db, f.runtimeId, f.agentId)).toMatchObject({
          id: row.id,
          attemptedAt: now,
          lastError: null,
        });
        send.mockRestore();
      }

      const sends = countSends();
      await runEffectSweep(db, { effectIds: [f.effect.id] });
      expect(sends()).toBe(0);
      const [waiting] = await db.select().from(taskEffects).where(eq(taskEffects.id, f.effect.id));
      expect(waiting).toMatchObject({
        state: "pending",
        dispatchedAt: null,
        attempts: f.effect.attempts,
      });
      expect(await removalPending(db, f.runtimeId, f.agentId)).toMatchObject({
        id: row.id,
        scope: "checkout",
        wanted: true,
      });
      await settleAgentDataRemoval(db, row, { done: true });
      expect(await removalPending(db, f.runtimeId, f.agentId)).toBeUndefined();
      await runEffectSweep(db, {
        effectIds: [f.effect.id],
        now: await effectRetryClock(db, { effectIds: [f.effect.id] }),
      });
      expect(sends()).toBe(1);
      expect(runtimeMocks.sendCommandWithAck.mock.calls[0]?.[1].command).toMatchObject({
        type: "SpawnAgent",
        gitConfig: { worktree: { adoptRemoteHead: true, refuseEviction: true } },
      });
    },
  );
});
