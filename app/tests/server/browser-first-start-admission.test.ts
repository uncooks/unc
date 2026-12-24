import { InstallationTokenCache } from "@/server/git/github-app/installation-token-cache";
// First: the branch-check mock below must be what first-start binds. Loading
// it through a module that reaches the real runtime-pinning first would let a
// circular import hand first-start the unmocked check.
import { executeCanonicalFirstStart } from "@/server/task-state/seams/first-start";
import {
  PINNED_START_BRANCH_CHECK_CAPABILITY,
  REPOSITORY_BOUND_PROVISION_CAPABILITIES,
  type RuntimeCommandBody,
} from "@/server/runtime/protocol";
import { must } from "../helpers/assert";
import { saveStableBranch } from "../helpers/remote-branch-edit";
import { acceptRuntimeCommand, checkedSpyOn } from "../helpers/runtime-command-mocks";
import * as commands from "@/server/runtime/commands";
import { registerStubRuntimeSocket } from "@/server/runtime/connection";
import { forgeChatFailureOwner } from "@/server/engine/chat-failure-stages/forge";
import { startRoutedTask } from "@/server/engine/routed-task-start";
import { refreshRemoteBranchRules } from "@/server/git/remote-branch-rules";
import { fullGitShaSchema } from "@/server/db/json-types";
import { prepareEffectExternalOperation } from "@/server/task-state/effects/external";
import { requireRemoteSelection } from "@/server/git/remote-connection";
import { taskRouter } from "@/server/trpc/routers/task";
import { projectRouter } from "@/server/trpc/routers/project";
import { repositoryCoordinates } from "@/server/git/repo-url";
import { recordRepositoryObservations } from "@/server/git/repository-conflict";
import { nextTaskEntityAgentPart } from "@/server/task-state/entity-agent-part";
import { taskEntityAgentReadRowsSql } from "@/server/task-state/entity-agent-read";
import { ulid } from "ulid";
import { requestBrowserAgentRespawn } from "@/server/engine/browser-agent-actions";
import { resolveAgents, resolveAgentSliceRows } from "@/server/engine/task-views";
import {
  FIRST_START_PROVISION_FAILURE,
  FIRST_START_PROVISION_UNVERIFIED,
} from "@/lib/agent-error-copy";
import { updateTaskPolicy } from "../helpers/fixtures";
import { seedSlackIntegration, seedSlackTaskChannel } from "../helpers/slack";
import { loadSlackBindingContext } from "@/server/integrations/slack/access";
import { actionCredentials } from "../helpers/action-envelope";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { and, DrizzleQueryError, eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";
import {
  accountIntegrations,
  agents,
  events,
  externalFailureBlockedWork,
  runtimes,
  integrationOutbox,
  projectGitRemotes,
  projectBranchRules,
  pendingAgentInputs,
  taskAgentResumeOwners,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { requestPendingInputDrain } from "@/server/engine/delivery";
import {
  pauseTaskExecution,
  reconcileAdmittedTaskResumeOwner,
  resumeTaskExecution,
} from "@/server/engine/task-pause";
import { deferredPostCommitWork } from "@/server/task-state/effects/deferred-dispatch";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { flushBackgroundWork } from "@/server/engine/background";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime, connectTestRuntime } from "../helpers/runtime-fixtures";
import { resolveAgentCommandAttempts } from "@/server/engine/agent-command-attempts";
import { RuntimeRequiredError } from "@/server/git/runtime-required";
import { GithubAppAdministrationReadRequiredError, GitProviderError } from "@/server/git/errors";
import { isTransientProviderError } from "@/server/external-failure/classify";
import { RuntimeGitProvider } from "@/server/git/provider";
import { getForgeTokenMinter } from "@/server/git/forge-token-minter";
import { GithubAppApiError } from "@/server/git/github-app/client";
import { CommandAckLostError } from "@/server/runtime/command-errors";
import * as branchCredentials from "@/server/git/e2e-branch-operations";
import { effectRetryClock } from "../helpers/effect-retry-clock";
import { LOCK_TIMEOUT_POLICY_ATTEMPTS, useFakeContentionClock } from "../helpers/contention-clock";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { TickWatchdogExpiredError } from "@/server/lib/tick-watchdog";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { commitSetupTaskEdit } from "@/server/task-state/setup-owner-mutation";
import { insertProjectRemote, setDefaultProjectRemote } from "@/server/git/project-remotes";
import { readTaskExecutionRepository } from "@/server/git/task-repository";
import {
  seedPinnedGithubCredential,
  seedVerifiedGitCoordinator,
} from "../helpers/verified-git-execution";

const baseBranch = vi.hoisted(() => ({
  actualCheck: undefined as
    | typeof import("@/server/engine/runtime-pinning").checkPinnedFirstStartBranch
    | undefined,
  actual: undefined as
    | typeof import("@/server/engine/runtime-pinning").ensureSelectedBaseBranchAvailable
    | undefined,
}));

vi.mock("@/server/engine/runtime-pinning", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/runtime-pinning")>();
  baseBranch.actual = actual.ensureSelectedBaseBranchAvailable;
  baseBranch.actualCheck = actual.checkPinnedFirstStartBranch;
  return {
    ...actual,
    checkPinnedFirstStartBranch: vi.fn<typeof actual.checkPinnedFirstStartBranch>(),
    ensureSelectedBaseBranchAvailable: vi
      .spyOn(actual, "ensureSelectedBaseBranchAvailable")
      .mockResolvedValue(undefined),
  };
});
vi.mock("@/server/engine/lifecycle", { spy: true });
import {
  checkPinnedFirstStartBranch,
  ensureSelectedBaseBranchAvailable,
} from "@/server/engine/runtime-pinning";
import { respawnAgent } from "@/server/engine/lifecycle";

beforeEach(() => {
  vi.mocked(ensureSelectedBaseBranchAvailable).mockReset().mockResolvedValue(undefined);
  vi.mocked(checkPinnedFirstStartBranch).mockReset().mockResolvedValue({ exists: true });
  vi.mocked(respawnAgent).mockReset().mockResolvedValue(undefined);
});

function mockStartBranchLanes() {
  async function lane<T>(read: () => Promise<T>) {
    try {
      return { ok: true, value: await read() } as const;
    } catch (error) {
      return { ok: false, error: error as Error } as const;
    }
  }
  return vi
    .spyOn(RuntimeGitProvider.prototype, "checkStartBranch")
    .mockImplementation(async function (this: RuntimeGitProvider, { branch }) {
      return {
        signing: await lane(() => this.branchRules(branch)),
        existence: await lane(() => this.checkBranch(branch)),
      };
    });
}

async function fixture(
  db: Parameters<typeof scaffoldTask>[0],
  repository: "goal" | "none" = "goal",
) {
  const checkout = { repoUrl: "https://github.com/o/r", defaultBranch: "main", forgeRepoId: "7" };
  const s = await scaffoldTask(db, {
    taskStatus: "created",
    coordinatorState: "unknown",
    withWorker: false,
    repository: repository === "goal" ? checkout : false,
  });
  const { runtimeId } = await createTestRuntime(db, {
    accountId: s.accountId,
    availableAdapters: [{ id: "claude", name: "Claude", models: [{ efforts: [], id: "opus" }] }],
  });
  const capabilities = [...REPOSITORY_BOUND_PROVISION_CAPABILITIES, "settings-branch-proof-v1"];
  await db.update(runtimes).set({ capabilities }).where(eq(runtimes.id, runtimeId));
  await connectTestRuntime(db, runtimeId, {
    session: registerStubRuntimeSocket(runtimeId, capabilities),
  });
  if (repository === "goal") {
    await seedVerifiedGitCoordinator(db, s, {
      repoUrl: checkout.repoUrl,
      verifiedOwner: {
        provider: "github",
        forgeOrigin: "https://github.com",
        repositoryId: checkout.forgeRepoId,
      },
    });
    await seedPinnedGithubCredential(db, s.accountId, [
      { ...checkout, repoUrlKey: "github.com/o/r" },
    ]);
    await updateTaskPolicy(db, s.taskId, { baseBranch: "goal-release", kind: "goal" });
  }
  const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
  if (task?.remoteId && repository === "goal") {
    // Fixture for a persisted consent captured before agent preparation.
    await db.insert(events).values({
      id: ulid(),
      taskId: task.id,
      eventType: "GoalBaseProvisionIntent",
      source: "user",
      payload: {
        type: "GoalBaseProvisionIntent",
        actorId: s.userId,
        intent: {
          kind: "grant",
          remoteId: task.remoteId,
          repoUrl: checkout.repoUrl,
          repositoryOwner: {
            provider: "github",
            forgeOrigin: "https://github.com",
            repositoryId: checkout.forgeRepoId,
          },
          branch: "goal-release",
          sourceRef: "main",
        },
      },
    });
  }
  const [coordinator] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
  if (!task || !coordinator) throw new Error("first-start fixture missing");
  return {
    s,
    input: {
      task,
      existingAgent: coordinator,
      coordinatorRoleId: s.coordinatorRoleId,
      runtimeId,
      spawnConfig: coordinator.agentConfig,
      autoResumeOnQuota: false,
      action: { commandId: crypto.randomUUID() },
      ingress: "browser" as const,
    },
  };
}

/**
 * A refused first-start prerequisite fences the coordinator: the next ownerless
 * pass arms no ordinary spawn (which would skip provisioning) and the
 * first-start assignment stays queued.
 */
async function expectFencedWithoutReplacement(
  db: Parameters<typeof scaffoldTask>[0],
  s: { taskId: string; coordinator: { id: number } },
) {
  const [agent] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
  expect(agent).toMatchObject({ state: "errored", errorType: "spawn_failed", pid: null });
  const assignments = await db
    .select({ id: pendingAgentInputs.id })
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.taskId, s.taskId));
  expect(assignments).toHaveLength(1);
  await requestPendingInputDrain(db, s.coordinator.id, { kind: "ensure" });
  expect(
    await db
      .select({ id: taskEffects.id })
      .from(taskEffects)
      .where(
        and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "agent_spawn_request")),
      ),
  ).toEqual([]);
  expect(
    await db
      .select({ id: pendingAgentInputs.id })
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.taskId, s.taskId)),
  ).toEqual(assignments);
  expect(respawnAgent).not.toHaveBeenCalled();
}

async function seedPinnedInstallation(
  db: Parameters<typeof scaffoldTask>[0],
  accountId: string,
  repositoryId: string,
  repoPath: string,
  { externalId = "1919", administration = false } = {},
) {
  const id = ulid();
  await db.insert(accountIntegrations).values({
    id,
    accountId,
    provider: "github_app",
    externalId,
    displayName: "Pinned installation",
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
        permissions: {
          metadata: "read",
          contents: "write",
          workflows: "write",
          ...(administration ? { administration: "read" } : {}),
        },
        checkedAt: new Date().toISOString(),
      },
    },
    coverage: [{ repoId: repositoryId, key: repoPath, fullName: repoPath }],
  });
  return id;
}

describe("first-start durable admission", () => {
  it.each([
    ["split", undefined, false],
    ["existenceOnly", undefined, null],
    ["signingOnly", "GitHub App", false],
    ["neither", "GitHub App", null],
    ["mixed", "signing policy credential", true],
    ["bind401", "Rejected", null],
    ["sign401", "Rejected", null],
    ["exist401", "Rejected", false],
    ["lost", "outcome is unconfirmed", null],
    ["superseded", "could not be confirmed yet", null],
  ] as const)("checks GitHub App Start with one frame (%s)", async (mode, refusal, stored) => {
    const { db, pglite } = await createTestDatabase();
    const cache = new InstallationTokenCache();
    const issued: boolean[] = [];
    const mint = vi
      .spyOn(getForgeTokenMinter(), "mintInstallationToken")
      .mockImplementation((_installation, options) => {
        const signing = options?.permissions?.administration === "read";
        if (!signing && (mode === "signingOnly" || mode === "neither"))
          return Promise.reject(new GithubAppApiError("mint", 422));
        return cache.mint(_installation, options ?? {}, () => {
          issued.push(signing);
          return Promise.resolve({
            token: signing ? "test-signing-token" : "test-existence-token",
            expiresAt: new Date(Date.now() + 3600_000),
            repositorySelection: "selected",
            repositoryIds: [7],
            permissions:
              signing && (mode === "bind401" || mode === "existenceOnly" || mode === "neither")
                ? { metadata: "read" }
                : { ...options?.permissions },
          });
        });
      });
    const send = checkedSpyOn(commands, "sendRuntimeCommand");
    try {
      const { s, input } = await fixture(db);
      const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      const selected = await readTaskExecutionRepository(db, must(task, "Start task"));
      if (selected.kind !== "pinned") throw new Error("Missing test pin");
      await seedPinnedInstallation(db, s.accountId, "7", "o/r", { administration: true });
      expect((await requireRemoteSelection(db, selected.ref)).anchor.kind).toBe("github_app");
      const capabilities = [
        ...REPOSITORY_BOUND_PROVISION_CAPABILITIES,
        PINNED_START_BRANCH_CHECK_CAPABILITY,
      ];
      await connectTestRuntime(db, input.runtimeId, {
        session: registerStubRuntimeSocket(input.runtimeId, capabilities),
      });
      const rules = and(
        eq(projectBranchRules.remoteId, selected.ref.remoteId),
        eq(projectBranchRules.branch, selected.baseBranch),
      );
      send.mockImplementation(async (...args) => {
        const ack = await acceptRuntimeCommand(...args);
        if (mode === "lost")
          throw new CommandAckLostError({
            runtimeId: input.runtimeId,
            commandId: ack.commandId,
            commandType: "ProviderOp",
            dispatchedAt: new Date(),
            message: "timeout",
          });
        if (mode === "superseded")
          await db
            .update(projectBranchRules)
            .set({ checkedAt: new Date(Date.now() + 1000) })
            .where(rules);
        return {
          ...ack,
          result:
            mode === "bind401"
              ? {
                  ok: false,
                  error: { class: "unauthorized", httpStatus: 401, message: "Rejected" },
                }
              : {
                  ok: true,
                  value: {
                    signing:
                      mode === "sign401"
                        ? {
                            ok: false,
                            error: { class: "unauthorized", httpStatus: 401, message: "Rejected" },
                          }
                        : mode === "existenceOnly"
                          ? null
                          : {
                              ok: true,
                              value: {
                                requiresSignedCommits: mode === "mixed",
                                ...(mode === "mixed" ? { credentialRejected: true } : {}),
                              },
                            },
                    existence:
                      mode === "exist401"
                        ? {
                            ok: false,
                            error: { class: "unauthorized", httpStatus: 401, message: "Rejected" },
                          }
                        : mode === "signingOnly"
                          ? null
                          : { ok: true, value: { exists: mode !== "split" } },
                  },
                },
        };
      });
      const check = () =>
        must(baseBranch.actualCheck, "Start branch check")(db, selected, input.runtimeId);
      if (refusal) await expect(check()).rejects.toThrow(refusal);
      else await expect(check()).resolves.toEqual({ exists: mode !== "split" });
      if (mode === "neither") expect(send).not.toHaveBeenCalled();
      else {
        expect(send).toHaveBeenCalledOnce();
        const [runtimeId, command] = must(send.mock.calls[0], "Start provider dispatch");
        expect(runtimeId).toBe(input.runtimeId);
        expect(command).toMatchObject({
          type: "ProviderOp",
          repoUrl: selected.repoUrl,
          op: {
            type: "checkStartBranch",
            expectedRepositoryId: "7",
            branch: selected.baseBranch,
            credentialMode:
              mode === "bind401"
                ? "existenceOnly"
                : mode === "signingOnly" || mode === "existenceOnly"
                  ? mode
                  : "split",
          },
        });
        if (command.type !== "ProviderOp") throw new Error("Missing provider command");
        if (mode === "bind401" || mode === "signingOnly" || mode === "existenceOnly")
          expect(command.existenceToken).toBeUndefined();
        else expect(command.existenceToken).not.toEqual(command.token);
      }
      expect(mint.mock.calls.map(([, options]) => options?.permissions)).toEqual([
        { metadata: "read", administration: "read" },
        { metadata: "read", contents: "read" },
      ]);
      expect(await db.select().from(projectBranchRules).where(rules)).toMatchObject([
        { requiresSignedCommits: stored },
      ]);
      if (mode === "mixed" || mode === "bind401" || mode === "sign401" || mode === "exist401") {
        expect(issued).toEqual([true, false]);
        await expect(check()).rejects.toThrow(refusal);
        expect(send).toHaveBeenCalledTimes(2);
        expect(issued).toEqual([true, false, mode === "mixed" || mode === "sign401"]);
      }
    } finally {
      send.mockRestore();
      mint.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("uses the saved repository and arms only explicitly authorized goal provisioning after a default switch", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, input } = await fixture(db, "none");
      const owned = { accountId: s.accountId, projectId: s.projectId };
      const [a, b] = await db.transaction(async (tx) => {
        const common = {
          ...owned,
          state: "attached",
          origin: "https://github.com",
          gitProvider: "github",
          defaultBranch: "main",
        } as const;
        const a = await insertProjectRemote(tx, {
          ...common,
          name: "a",
          repoUrl: "https://github.com/o/a",
          forgeRepoId: "7",
        });
        const b = await insertProjectRemote(tx, {
          ...common,
          name: "b",
          repoUrl: "https://github.com/o/b",
          forgeRepoId: "19",
        });
        await setDefaultProjectRemote(tx, { ...owned, id: b.id });
        return [a, b] as const;
      });
      await seedPinnedGithubCredential(db, s.accountId, [b]);
      async function create(kind: "goal" | "regular", number: number) {
        const id = ulid();
        await createTaskWithLifecycle(db, {
          task: withTaskExecutionPolicy({
            id,
            projectId: s.projectId,
            number,
            slug: `task-${String(number)}`,
            kind,
            workflowId: s.workflowId,
            title: "Pinned start",
            content: "",
            createdBy: s.userId,
            deliveryCode: "required",
            resultRequirement: "required",
            remoteId: b.id,
            baseBranch: kind === "goal" ? "topic" : "main",
          }),
          ingress: "browser",
          commandId: ulid(),
          receipt: { scope: "project", scopeId: s.projectId },
        });
        return id;
      }
      async function read(id: string) {
        const [row] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
        if (!row) throw new Error("Missing task");
        return row;
      }
      const goalId = await create("goal", 2);
      const regularId = await create("regular", 3);
      const saved = await read(goalId);
      const selected = await readTaskExecutionRepository(db, saved);
      if (selected.kind !== "pinned") throw new Error("Missing saved repository");
      await commitSetupTaskEdit(
        db,
        {
          projectId: s.projectId,
          taskId: goalId,
        },
        {
          goalBaseProvision: {
            actor: { userId: s.userId },
            request: {
              kind: "create_if_missing",
              expectedCardChangeSeq: saved.cardChangeSeq,
              branch: "topic",
              repositoryOwner: selected.verifiedOwner,
              sourceRef: "main",
            },
          },
        },
      );
      await db.transaction(async (tx) => {
        await setDefaultProjectRemote(tx, { ...owned, id: a.id });
      });
      await updateTaskPolicy(db, goalId, {
        runtimeId: input.runtimeId,
        autoStartRequestedAt: new Date(),
      });
      const start = {
        coordinatorRoleId: input.coordinatorRoleId,
        runtimeId: input.runtimeId,
        spawnConfig: input.spawnConfig,
        autoResumeOnQuota: false,
        ingress: "scheduler",
      } as const;
      const goalStart = {
        ...start,
        action: { commandId: ulid() },
        task: await read(goalId),
        requireRoutedStartDemand: true,
      };
      const regularStart = { ...start, action: { commandId: ulid() }, task: await read(regularId) };
      vi.mocked(checkPinnedFirstStartBranch).mockResolvedValue({ exists: false });
      await expect(executeCanonicalFirstStart(db, regularStart)).rejects.toThrow(/does not exist/);
      expect(checkPinnedFirstStartBranch).toHaveBeenLastCalledWith(
        db,
        expect.objectContaining({
          baseBranch: "main",
          ref: { ...owned, remoteId: b.id },
        }),
        input.runtimeId,
      );
      expect(await db.select().from(taskEffects).where(eq(taskEffects.taskId, regularId))).toEqual(
        [],
      );
      vi.mocked(checkPinnedFirstStartBranch).mockResolvedValue({ exists: true });
      await expect(
        executeCanonicalFirstStart(db, {
          ...regularStart,
          hooks: {
            afterPromptPreparation: async () => {
              await commitSetupTaskEdit(db, {
                projectId: s.projectId,
                taskId: regularId,
                remoteId: a.id,
                baseBranch: "main",
                expectedCardChangeSeq: regularStart.task.cardChangeSeq ?? undefined,
              });
            },
          },
        }),
      ).rejects.toThrow(/changed before first start/);
      expect(await db.select().from(taskEffects).where(eq(taskEffects.taskId, regularId))).toEqual(
        [],
      );
      const pinnedId = await create("regular", 4);
      const pinnedStart = { ...start, action: { commandId: ulid() }, task: await read(pinnedId) };
      const capabilities = [...REPOSITORY_BOUND_PROVISION_CAPABILITIES, "settings-branch-proof-v1"];
      await db.update(runtimes).set({ capabilities }).where(eq(runtimes.id, input.runtimeId));
      await connectTestRuntime(db, input.runtimeId, {
        session: registerStubRuntimeSocket(input.runtimeId, capabilities),
      });
      const send = checkedSpyOn(commands, "sendRuntimeCommand");
      try {
        const admitted = await deferredPostCommitWork.run([], () =>
          executeCanonicalFirstStart(db, {
            ...pinnedStart,
            hooks: { afterPromptPreparation: () => saveStableBranch(db, s.userId, b) },
          }),
        );
        expect(admitted).toMatchObject({ spawned: true, replayed: false });
        expect(send).toHaveBeenCalledOnce();
        const spawns = () =>
          db
            .select()
            .from(taskEffects)
            .where(
              and(eq(taskEffects.taskId, pinnedId), eq(taskEffects.effectKind, "runtime_spawn")),
            );
        const [spawn] = await spawns();
        if (!spawn) throw new Error("Missing first start");
        const lifecycle = await vi.importActual<typeof import("@/server/engine/lifecycle")>(
          "@/server/engine/lifecycle",
        );
        vi.mocked(respawnAgent).mockImplementation(lifecycle.respawnAgent);
        const sentSpawns: RuntimeCommandBody[] = [];
        send.mockImplementation(async (...args) => {
          const ack = await acceptRuntimeCommand(...args);
          if (args[1].type === "SpawnAgent") sentSpawns.push(args[1]);
          return ack;
        });
        await runEffectSweep(db, { effectIds: [spawn.id] });
        expect(sentSpawns).toMatchObject([
          {
            agentId: String(admitted.agentId),
            gitConfig: {
              repoUrl: b.repoUrl,
              verifiedOwner: { repositoryId: "19" },
              worktree: { parentBranch: "main" },
            },
          },
        ]);
        await expect(executeCanonicalFirstStart(db, pinnedStart)).resolves.toMatchObject({
          agentId: admitted.agentId,
          replayed: true,
        });
        await flushBackgroundWork();
        await runEffectSweep(db, { effectIds: [spawn.id] });
        expect(sentSpawns).toHaveLength(1);
        expect(await db.select().from(agents).where(eq(agents.id, admitted.agentId))).toMatchObject(
          [
            {
              executionRepo: {
                repoUrl: b.repoUrl,
                defaultBranch: "main",
                verifiedOwner: { repositoryId: "19" },
              },
            },
          ],
        );
        expect(await spawns()).toHaveLength(1);
      } finally {
        send.mockRestore();
      }
      vi.mocked(checkPinnedFirstStartBranch).mockClear();
      const first = await deferredPostCommitWork.run([], () =>
        executeCanonicalFirstStart(db, goalStart),
      );
      await expect(
        deferredPostCommitWork.run([], () => executeCanonicalFirstStart(db, goalStart)),
      ).resolves.toMatchObject({ agentId: first.agentId, replayed: true });
      const effects = await db.select().from(taskEffects).where(eq(taskEffects.taskId, goalId));
      const provision = effects.find((e) => e.effectKind === "base_branch_provision");
      expect(provision?.payload).toMatchObject({
        defaultBranch: "main",
        branch: "topic",
        repoUrl: "https://github.com/o/b",
        bound: { remoteId: b.id, repositoryOwner: { repositoryId: "19" } },
      });
      expect(effects.find((e) => e.effectKind === "runtime_spawn")?.payload).toMatchObject({
        firstStartProvisionEffectId: provision?.id,
      });
      const workspaceOwners = await db.select().from(agents).where(eq(agents.taskId, goalId));
      expect(workspaceOwners).toHaveLength(2);
      for (const owner of workspaceOwners) {
        expect(owner).toMatchObject({
          executionRepo: {
            repoUrl: "https://github.com/o/b",
            defaultBranch: "topic",
            verifiedOwner: { repositoryId: "19" },
          },
        });
      }
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, goalId)),
      ).toHaveLength(1);
      expect(checkPinnedFirstStartBranch).not.toHaveBeenCalled();
      expect(ensureSelectedBaseBranchAvailable).not.toHaveBeenCalled();

      if (!provision) throw new Error("Missing bound provision");
      const rules = vi
        .spyOn(RuntimeGitProvider.prototype, "branchRules")
        .mockResolvedValue({ requiresSignedCommits: false });
      const lookup = vi
        .spyOn(RuntimeGitProvider.prototype, "checkBranch")
        .mockResolvedValue({ exists: false });
      const push = vi
        .spyOn(RuntimeGitProvider.prototype, "pushBranch")
        .mockRejectedValue(new GitProviderError("Unauthorized", 401, "unauthorized"));
      try {
        if (!baseBranch.actual) throw new Error("Missing actual branch provision");
        vi.mocked(ensureSelectedBaseBranchAvailable).mockImplementation(baseBranch.actual);
        await runEffectSweep(db, { effectIds: [provision.id] });
        const [failed] = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, provision.id));
        expect(failed).toMatchObject({ state: "dead" });
        expect(push.mock.contexts[0]).toMatchObject({ repository: { forgeRepoId: "19" } });
        expect(push).toHaveBeenCalledExactlyOnceWith({
          branchName: "topic",
          baseShaOrRef: "refs/heads/main",
        });
        const notices = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, goalId), eq(events.eventType, "SystemExternalFailed")));
        expect(notices).toMatchObject([
          {
            agentId: first.agentId,
            payload: { operation: "base_branch" },
          },
        ]);
        expect(notices[0]?.dedupeKey).toContain(provision.id);
        await db.update(tasks).set({ remoteId: a.id }).where(eq(tasks.id, goalId));
        await expect(
          forgeChatFailureOwner(db, provision, {
            stage: "base_branch",
            cause: "access_missing",
            pushId: null,
          }),
        ).resolves.toBeNull();
      } finally {
        rules.mockRestore();
        lookup.mockRestore();
        push.mockRestore();
      }
    } finally {
      vi.unstubAllEnvs();
      await destroyTestDatabase(pglite);
    }
  });
  it("persists writable custom-base policy across App replacements and keeps it separate from a signed default", async () => {
    const { db, pglite } = await createTestDatabase();
    const combined = mockStartBranchLanes();
    const rules = vi
      .spyOn(RuntimeGitProvider.prototype, "branchRules")
      .mockImplementation(function (this: RuntimeGitProvider, branch) {
        expect(this.repository.forgeRepoId).toBe("19");
        return Promise.resolve({ requiresSignedCommits: branch === "main" });
      });
    const check = vi.spyOn(RuntimeGitProvider.prototype, "checkBranch").mockResolvedValue({
      exists: true,
    });
    try {
      if (!baseBranch.actualCheck) throw new Error("Missing actual branch check");
      vi.mocked(checkPinnedFirstStartBranch).mockImplementation(baseBranch.actualCheck);
      const { s, input } = await fixture(db, "none");
      await db
        .update(runtimes)
        .set({
          availableAdapters: [
            {
              id: "claude",
              name: "Claude",
              models: [
                { id: "opus", efforts: [] },
                { id: "sonnet", efforts: [] },
              ],
            },
          ],
        })
        .where(eq(runtimes.id, input.runtimeId));
      const remote = await db.transaction((tx) =>
        insertProjectRemote(tx, {
          accountId: s.accountId,
          projectId: s.projectId,
          state: "attached",
          origin: "https://github.com",
          gitProvider: "github",
          defaultBranch: "main",
          name: "origin",
          repoUrl: "https://github.com/o/b",
          forgeRepoId: "19",
        }),
      );
      const ref = { accountId: s.accountId, projectId: s.projectId, remoteId: remote.id };
      const oldWinner = await seedPinnedInstallation(db, s.accountId, "19", "o/b", {
        administration: true,
      });
      expect(await refreshRemoteBranchRules(db, ref)).toBe(true);
      expect(
        await db
          .select()
          .from(projectBranchRules)
          .where(eq(projectBranchRules.remoteId, remote.id)),
      ).toMatchObject([{ branch: "main", repoUrl: remote.repoUrl, requiresSignedCommits: true }]);

      const caller = taskRouter.createCaller({
        db,
        session: { user: { id: s.userId }, session: {} },
      } as never);
      async function save(branch: string, number: number) {
        const taskId = ulid();
        await createTaskWithLifecycle(db, {
          task: withTaskExecutionPolicy({
            id: taskId,
            projectId: s.projectId,
            number,
            slug: `task-${String(number)}`,
            kind: "regular",
            workflowId: s.workflowId,
            title: "Pinned start",
            content: "",
            createdBy: s.userId,
            deliveryCode: "not_required",
            resultRequirement: "required",
          }),
          ingress: "browser",
          commandId: ulid(),
          receipt: { scope: "project", scopeId: s.projectId },
        });
        const scope = { projectId: s.projectId, taskId };
        const before = await caller.repositorySetup(scope);
        // Readiness is credential health only: the signed default does not
        // make the remote unready for another branch.
        expect(before.remotes).toEqual([
          {
            id: remote.id,
            name: "origin",
            isDefault: true,
            defaultBranch: "main",
            ready: true,
            problem: null,
            webUrl: "https://github.com/o/b",
          },
        ]);
        await caller.update({
          ...scope,
          deliverable: "code",
          remoteId: remote.id,
          baseBranch: branch,
          expectedCardChangeSeq: before.cardChangeSeq,
        });
        const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
        if (!task) throw new Error("Missing task");
        expect(task).toMatchObject({ remoteId: remote.id, baseBranch: branch });
        return task;
      }
      const main = await save("main", 2);
      const release = await save("release/v2", 3);
      const sameBase = await save("release/v2", 4);
      const start = (task: typeof tasks.$inferSelect) =>
        executeCanonicalFirstStart(db, {
          task,
          ingress: "browser",
          runtimeId: input.runtimeId,
          coordinatorRoleId: s.coordinatorRoleId,
          spawnConfig: input.spawnConfig,
          autoResumeOnQuota: false,
          action: { commandId: ulid() },
        });
      const readReleaseRules = () =>
        db
          .select()
          .from(projectBranchRules)
          .where(
            and(
              eq(projectBranchRules.remoteId, remote.id),
              eq(projectBranchRules.branch, "release/v2"),
            ),
          );
      expect(await readReleaseRules()).toEqual([]);
      rules.mockResolvedValueOnce({ requiresSignedCommits: true });
      await expect(start(release)).rejects.toThrow('Branch "release/v2" requires signed commits');

      await db
        .update(accountIntegrations)
        .set({ disabledAt: new Date(), disabledReason: "revoked" })
        .where(eq(accountIntegrations.id, oldWinner));
      const winner = await seedPinnedInstallation(db, s.accountId, "19", "o/b", {
        externalId: "2020",
      });
      expect((await requireRemoteSelection(db, ref)).anchor.integrationId).toBe(winner);
      rules.mockRejectedValue(new GithubAppAdministrationReadRequiredError());

      await expect(start(main)).rejects.toThrow('Branch "main" requires signed commits');
      await expect(start(release)).rejects.toThrow('Branch "release/v2" requires signed commits');
      expect(await readReleaseRules()).toMatchObject([{ requiresSignedCommits: true }]);
      expect(combined.mock.calls.map(([input]) => input.branch)).toEqual([
        "release/v2",
        "main",
        "release/v2",
      ]);
      expect(await db.select().from(taskEffects).where(eq(taskEffects.taskId, release.id))).toEqual(
        [],
      );

      rules.mockResolvedValueOnce({ requiresSignedCommits: false });
      await expect(deferredPostCommitWork.run([], () => start(sameBase))).resolves.toMatchObject({
        spawned: true,
        replayed: false,
      });
      expect(await readReleaseRules()).toMatchObject([
        { requiresSignedCommits: false, readError: null },
      ]);
      await updateTaskPolicy(db, release.id, {
        runtimeId: input.runtimeId,
        autoStartRequestedAt: new Date(),
      });
      await expect(
        deferredPostCommitWork.run([], () => startRoutedTask(db, release.id)),
      ).resolves.toBe("started");
      expect(await readReleaseRules()).toMatchObject([{ requiresSignedCommits: false }]);
      expect(combined.mock.calls.map(([input]) => input.branch)).toEqual([
        "release/v2",
        "main",
        "release/v2",
        "release/v2",
        "release/v2",
      ]);
      const effects = await db.select().from(taskEffects).where(eq(taskEffects.taskId, release.id));
      expect(effects.map((effect) => effect.effectKind)).toEqual(["runtime_spawn"]);
    } finally {
      rules.mockRestore();
      check.mockRestore();
      combined.mockRestore();
      vi.mocked(checkPinnedFirstStartBranch).mockReset();
      vi.unstubAllEnvs();
      await destroyTestDatabase(pglite);
    }
  });

  it("retries a rolled-back admission without duplicating its assignment or committed hook", async () => {
    const { db, pglite } = await createTestDatabase();
    const transaction = db.transaction.bind(db);
    let admission = false;
    let rolledBack = false;
    let attempts = 0;
    try {
      const { s, input } = await fixture(db);
      const onCommittedFirstStart = vi.fn();
      const spy = vi.spyOn(db, "transaction").mockImplementation((run, config) =>
        transaction(async (tx) => {
          const value = await run(tx);
          if (admission && !rolledBack) {
            rolledBack = true;
            throw Object.assign(new Error("lock timeout at admission commit"), { code: "55P03" });
          }
          return value;
        }, config),
      );
      try {
        await deferredPostCommitWork.run([], () =>
          executeCanonicalFirstStart(db, {
            ...input,
            hooks: {
              afterStateLock: () => {
                admission = true;
                attempts += 1;
              },
            },
            onCommittedFirstStart,
          }),
        );
      } finally {
        spy.mockRestore();
      }
      expect(rolledBack).toBe(true);
      expect(attempts).toBe(2);
      expect(onCommittedFirstStart).toHaveBeenCalledOnce();
      const effects = await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId));
      expect(effects.filter((effect) => effect.effectKind === "runtime_spawn")).toHaveLength(1);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
      ).toHaveLength(1);
      const lifecycle = await db.select().from(events).where(eq(events.taskId, s.taskId));
      expect(
        lifecycle.filter((event) =>
          ["TaskPlanningStarted", "TaskExecutionStarted"].includes(event.eventType),
        ),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("precreates workers and arms provision before a crash can skip the postlude", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, input } = await fixture(db);
      const { binding } = await seedSlackIntegration(db, s);
      const context = await loadSlackBindingContext(db, {
        bindingId: binding.id,
        projectId: s.projectId,
      });
      if (!context) throw new Error("Slack context missing");

      await seedSlackTaskChannel(db, s, { channel: "C1", ts: "1.0" });
      await deferredPostCommitWork.run([], () => executeCanonicalFirstStart(db, input));
      expect(await db.select().from(agents).where(eq(agents.taskId, s.taskId))).toHaveLength(2);
      const effects = await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId));
      expect(effects.map((effect) => effect.effectKind).sort()).toEqual([
        "base_branch_provision",
        "runtime_spawn",
      ]);
      const notices = await db
        .select()
        .from(integrationOutbox)
        .where(eq(integrationOutbox.taskId, s.taskId));
      const startedNotice = notices.find(
        (row) =>
          "op" in row.payload &&
          row.payload.op === "status" &&
          "state" in row.payload &&
          row.payload.state === "started",
      );
      expect(startedNotice?.payload).toMatchObject({
        op: "status",
        state: "started",
        text: "",
      });
      expect(ensureSelectedBaseBranchAvailable).not.toHaveBeenCalled();
      const spawn = effects.find((effect) => effect.effectKind === "runtime_spawn");
      await runEffectSweep(db, { effectIds: [spawn?.id ?? ""], limit: 1 });
      const [effectDb, provisionTask, request] = must(
        vi.mocked(ensureSelectedBaseBranchAvailable).mock.calls.at(-1),
        "branch provision request",
      );
      expect(effectDb).toBe(db);
      expect(provisionTask).toMatchObject({ baseBranch: "goal-release" });
      expect(request).toMatchObject({ branch: "goal-release", defaultBranch: "main" });
      expect(request.bound).toBeDefined();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["startTask", "spawnCoordinator"] as const)(
    "%s returns while the provider is held and sends no spawn before provision succeeds",
    async (procedure) => {
      const { db, pglite } = await createTestDatabase();
      const gate = Promise.withResolvers<undefined>();
      const begun = Promise.withResolvers<undefined>();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const { s, input } = await fixture(db);
        if (procedure === "startTask") {
          await db
            .update(agents)
            .set({ lastLifecycleEventId: null })
            .where(eq(agents.id, s.coordinator.id));
          await db.delete(events).where(eq(events.lifecycleAgentId, s.coordinator.id));
          await db.delete(agents).where(eq(agents.id, s.coordinator.id));
        }
        const now = new Date();
        const caller = taskOrchestrationRouter.createCaller({
          db,
          session: {
            session: {
              id: "test",
              userId: s.userId,
              token: "test",
              expiresAt: now,
              createdAt: now,
              updatedAt: now,
              activeOrganizationId: s.accountId,
            },
            user: {
              id: s.userId,
              name: "test",
              email: "test@test.local",
              emailVerified: true,
              image: null,
              createdAt: now,
              updatedAt: now,
            },
          },
        });
        const command = {
          projectId: s.projectId,
          taskId: s.taskId,
          adapterType: "claude" as const,
          model: "opus",
          effort: "medium",
          runtimeId: input.runtimeId,
          ...(procedure === "startTask"
            ? { expectedCardChangeSeq: input.task.cardChangeSeq ?? undefined }
            : {}),
          ...(await actionCredentials(db, s.taskId, "start_task")),
        };
        vi.mocked(ensureSelectedBaseBranchAvailable).mockImplementation(async () => {
          begun.resolve(undefined);
          await gate.promise;
        });
        const timeout = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error("first start waited for provider"));
          }, 2000);
        });
        await expect(
          Promise.race([
            procedure === "startTask"
              ? caller.startTask(command)
              : caller.spawnCoordinator(command),
            timeout,
          ]),
        ).resolves.toMatchObject({ commandOutcome: { state: "accepted" } });
        await Promise.race([begun.promise, timeout]);
        expect(respawnAgent).not.toHaveBeenCalled();
      } finally {
        if (timer) clearTimeout(timer);
        gate.resolve(undefined);
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("projects a failed exact start attempt after provider refusal", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, input } = await fixture(db);
      vi.mocked(ensureSelectedBaseBranchAvailable).mockRejectedValue(new Error("token rejected"));
      await executeCanonicalFirstStart(db, input);
      await flushBackgroundWork();
      const [spawn] = await db
        .select()
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_spawn")));
      expect(spawn).toMatchObject({ state: "dead", lastError: "Internal server error" });
      expect(await resolveAgentCommandAttempts(db, s.taskId, [spawn?.id ?? ""])).toContainEqual(
        expect.objectContaining({
          attemptId: spawn?.id,
          state: "failed",
          reason: "Internal server error",
        }),
      );
      expect(respawnAgent).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    [
      "a provider 503",
      () => new GitProviderError("GitLab API error: 503 Service Unavailable", 503),
      1,
    ],
    [
      "a refused connection",
      () => new Error("fetch failed", { cause: new Error("connect ECONNREFUSED 10.0.0.1:443") }),
      1,
    ],
    // An absent runtime with a serving one still placeable waits uncharged.
    ["runtime offline", () => new RuntimeRequiredError(), 0],
    [
      "ambiguous runtime branch creation",
      () => new GitProviderError("provider transport failed", null, "ambiguous"),
      1,
    ],
  ] as const)(
    "retries base branch provisioning after %s and keeps the start alive",
    async (_, error, retryAttempts) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { s, input } = await fixture(db);
        vi.mocked(ensureSelectedBaseBranchAvailable).mockRejectedValueOnce(error());
        await executeCanonicalFirstStart(db, input);
        await flushBackgroundWork();
        const byKind = async () => {
          const rows = await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId));
          return new Map(rows.map((row) => [row.effectKind, row]));
        };
        const waiting = await byKind();
        expect(waiting.get("base_branch_provision")).toMatchObject({
          state: "pending",
          retryAttempts,
        });
        expect(waiting.get("runtime_spawn")?.state).toBe("pending");

        const provision = waiting.get("base_branch_provision");
        await runEffectSweep(db, {
          effectIds: [provision?.id ?? ""],
          limit: 1,
          // A charged retry gates on retryNotBefore; an uncharged wait re-arms availableAt.
          now: new Date(
            Math.max(
              (await effectRetryClock(db, { effectIds: [provision?.id ?? ""] })).getTime(),
              provision?.availableAt.getTime() ?? 0,
            ),
          ),
        });
        expect((await byKind()).get("base_branch_provision")?.state).toBe("succeeded");
        expect(ensureSelectedBaseBranchAvailable).toHaveBeenCalledTimes(2);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("reconciles an ambiguous creation against the existing branch without creating it twice", async () => {
    const { db, pglite } = await createTestDatabase();
    const branchCheck = vi
      .spyOn(RuntimeGitProvider.prototype, "checkBranch")
      .mockResolvedValueOnce({ exists: false })
      .mockResolvedValue({ exists: true });
    const skipBranchOperations = vi
      .spyOn(branchCredentials, "skipE2EBranchOperations")
      .mockReturnValue(false);
    const policy = vi
      .spyOn(RuntimeGitProvider.prototype, "branchPolicyEvidence")
      .mockResolvedValue({ requiresSignedCommits: false });
    const branchRules = vi
      .spyOn(RuntimeGitProvider.prototype, "branchRules")
      .mockResolvedValue({ requiresSignedCommits: false });
    const error = new GitProviderError("provider transport failed", null, "ambiguous");
    const pushBranch = vi
      .spyOn(RuntimeGitProvider.prototype, "pushBranch")
      .mockRejectedValue(error);
    try {
      if (!baseBranch.actual) throw new Error("Real branch provision implementation missing");
      vi.mocked(ensureSelectedBaseBranchAvailable).mockImplementation(baseBranch.actual);
      const { s, input } = await fixture(db);
      expect(isTransientProviderError(error)).toBe(false);
      await executeCanonicalFirstStart(db, input);
      await flushBackgroundWork();
      const byKind = async () => {
        const rows = await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId));
        return new Map(rows.map((row) => [row.effectKind, row]));
      };
      const waiting = await byKind();
      const provision = waiting.get("base_branch_provision");
      expect(provision).toMatchObject({ state: "pending", retryAttempts: 1 });
      expect(waiting.get("runtime_spawn")?.state).toBe("pending");
      expect(respawnAgent).not.toHaveBeenCalled();
      expect(pushBranch).toHaveBeenCalledExactlyOnceWith({
        branchName: "goal-release",
        baseShaOrRef: "refs/heads/main",
      });

      await runEffectSweep(db, {
        effectIds: [provision?.id ?? ""],
        limit: 1,
        now: await effectRetryClock(db, { effectIds: [provision?.id ?? ""] }),
      });
      const reconciled = await byKind();
      expect(reconciled.get("base_branch_provision")?.state).toBe("succeeded");
      expect(reconciled.get("runtime_spawn")?.state).toBe("pending");
      expect(branchCheck).toHaveBeenCalledTimes(2);
      expect(pushBranch).toHaveBeenCalledTimes(1);
      expect(
        await resolveAgentCommandAttempts(db, s.taskId, [
          reconciled.get("runtime_spawn")?.id ?? "",
        ]),
      ).not.toContainEqual(expect.objectContaining({ state: "failed" }));
    } finally {
      branchCheck.mockRestore();
      policy.mockRestore();
      branchRules.mockRestore();
      skipBranchOperations.mockRestore();
      pushBranch.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("compensates the provision and fails the start when the provider rejects the token", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, input } = await fixture(db);
      vi.mocked(ensureSelectedBaseBranchAvailable).mockImplementation(async (source, selected) => {
        const { anchor } = await requireRemoteSelection(source, selected.ref);
        if (!anchor.slot) throw new Error("Missing exact fixture PAT slot");
        await prepareEffectExternalOperation(
          "checkBranch",
          `pat:${anchor.slot.secretId}`,
          undefined,
          { recordedKey: true },
        );
        throw new GitProviderError("GitHub API error: 401 Unauthorized", 401, "unauthorized");
      });
      await executeCanonicalFirstStart(db, input);
      await flushBackgroundWork();
      const rows = await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId));
      expect(rows.find((row) => row.effectKind === "base_branch_provision")).toMatchObject({
        retryAttempts: 1,
        retryLastError: "external_cause_blocked",
        lastError: "external_cause_blocked",
      });
      const failures = await db
        .select({ payload: events.payload })
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemExternalFailed")));
      expect(failures).toEqual([
        {
          payload: {
            type: "SystemExternalFailed",
            operation: "base_branch",
            reason:
              "Repository access is missing or was revoked. Reconnect the credential in Project settings › Repository & Git, then retry",
          },
        },
      ]);
      expect(ensureSelectedBaseBranchAvailable).toHaveBeenCalledTimes(1);
      expect(respawnAgent).not.toHaveBeenCalled();
      expect(Object.fromEntries(rows.map((row) => [row.effectKind, row.state]))).toEqual({
        base_branch_provision: "dead",
        runtime_spawn: "dead",
      });
      await expectFencedWithoutReplacement(db, s);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["typed", "legacy"] as const)(
    "reprovisions a canonical %s refusal and replays both command receipts without a second dispatch",
    async (format) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { s, input } = await fixture(db);
        await deferredPostCommitWork.run([], () => executeCanonicalFirstStart(db, input));
        const effects = await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId));
        const spawn = effects.find((effect) => effect.effectKind === "runtime_spawn");
        const provision = effects.find((effect) => effect.effectKind === "base_branch_provision");
        if (!spawn || !provision) throw new Error("First-start owner missing");
        await db
          .update(taskEffects)
          .set({ state: "dead", lastError: "external_cause_blocked" })
          .where(eq(taskEffects.id, provision.id));
        await runEffectSweep(db, { effectIds: [spawn.id], limit: 1 });
        const [failed] = await db.select().from(taskEffects).where(eq(taskEffects.id, spawn.id));
        if (!failed) throw new Error("Failed owner missing");
        expect(failed.result).toMatchObject({
          firstStartPrerequisiteRefusal: { provision: { defaultBranch: "main" } },
        });
        if (format === "legacy") {
          await db.update(taskEffects).set({ result: null }).where(eq(taskEffects.id, failed.id));
          await db
            .update(agents)
            .set({ lastErrorMessage: "external_cause_blocked" })
            .where(eq(agents.id, s.coordinator.id));
        }
        expect((await resolveAgents(db, s.taskId))[0]?.lastErrorMessage).toBe(
          FIRST_START_PROVISION_FAILURE,
        );
        if (format === "legacy") {
          const slice = await resolveAgentSliceRows(db, s.taskId);
          await db.transaction(async (tx) => {
            const [composed] = await tx
              .select({ rows: taskEntityAgentReadRowsSql(s.taskId) })
              .from(tasks)
              .where(eq(tasks.id, s.taskId));
            if (!composed) throw new Error("Composed agent rows missing");
            for (const prepared of [undefined, composed.rows]) {
              const { patch } = await nextTaskEntityAgentPart(
                tx,
                s.taskId,
                input.task.kind,
                undefined,
                ["usage"],
                prepared,
              );
              expect(patch?.replace).toBe(true);
              expect(
                patch?.agents.find((row) => row.id === s.coordinator.id)?.lastErrorMessage,
              ).toBe(slice.find((row) => row.id === s.coordinator.id)?.lastErrorMessage);
            }
          });
        }
        await expectFencedWithoutReplacement(db, s);
        const manual = {
          projectId: s.projectId,
          taskId: s.taskId,
          agentId: s.coordinator.id,
          userId: s.userId,
          commandId: crypto.randomUUID(),
        };
        vi.mocked(respawnAgent).mockImplementationOnce(async () => {
          expect(ensureSelectedBaseBranchAvailable).toHaveBeenCalledTimes(1);
          const effects = await db
            .select()
            .from(taskEffects)
            .where(eq(taskEffects.taskId, s.taskId));
          expect(
            effects.some(
              (e) => e.effectKind === "base_branch_provision" && e.state === "succeeded",
            ),
          ).toBe(true);
          return undefined;
        });
        await requestBrowserAgentRespawn(db, manual);
        await flushBackgroundWork();
        expect(respawnAgent).toHaveBeenCalledTimes(1);
        const pending = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, s.taskId));
        const ids = await db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(eq(taskEffects.taskId, s.taskId));
        await expect(executeCanonicalFirstStart(db, input)).resolves.toMatchObject({
          replayed: true,
        });
        await requestBrowserAgentRespawn(db, manual);
        await flushBackgroundWork();
        expect(
          await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
        ).toEqual(pending);
        expect(
          await db
            .select({ id: taskEffects.id })
            .from(taskEffects)
            .where(eq(taskEffects.taskId, s.taskId)),
        ).toEqual(ids);
        expect(respawnAgent).toHaveBeenCalledTimes(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([true, false])(
    "recovers a missing Resume original only when its frozen branch intent survives (%s)",
    async (retainProvision) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { s, input } = await fixture(db);
        await deferredPostCommitWork.run([], () => executeCanonicalFirstStart(db, input));
        const rows = await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId));
        const original = rows.find((e) => e.effectKind === "runtime_spawn");
        const provision = rows.find((e) => e.effectKind === "base_branch_provision");
        if (!original || !provision) throw new Error("Canonical effects missing");
        await pauseTaskExecution(db, { taskId: s.taskId, userId: s.userId, commandId: ulid() });
        await db.delete(taskEffects).where(eq(taskEffects.id, original.id));
        if (!retainProvision) await db.delete(taskEffects).where(eq(taskEffects.id, provision.id));
        await db
          .update(projectGitRemotes)
          .set({ defaultBranch: "release" })
          .where(eq(projectGitRemotes.id, input.task.remoteId ?? ""));
        await resumeTaskExecution(db, { taskId: s.taskId, userId: s.userId, commandId: ulid() });
        const [owner] = await db
          .select()
          .from(taskAgentResumeOwners)
          .where(eq(taskAgentResumeOwners.taskId, s.taskId));
        if (owner) await reconcileAdmittedTaskResumeOwner(db, owner.id);
        await flushBackgroundWork();
        await expectFencedWithoutReplacement(db, s);
        expect((await resolveAgents(db, s.taskId))[0]?.lastErrorMessage).toBe(
          retainProvision ? FIRST_START_PROVISION_FAILURE : FIRST_START_PROVISION_UNVERIFIED,
        );
        const manual = {
          projectId: s.projectId,
          taskId: s.taskId,
          agentId: s.coordinator.id,
          userId: s.userId,
          commandId: ulid(),
        };
        if (retainProvision) {
          await requestBrowserAgentRespawn(db, manual);
          await flushBackgroundWork();
          expect(ensureSelectedBaseBranchAvailable).toHaveBeenCalledExactlyOnceWith(
            db,
            expect.objectContaining({ baseBranch: "goal-release" }),
            expect.objectContaining({ defaultBranch: "main", branch: "goal-release" }),
          );
          expect(respawnAgent).toHaveBeenCalledTimes(1);
        } else {
          await expect(requestBrowserAgentRespawn(db, manual)).rejects.toThrow(
            FIRST_START_PROVISION_UNVERIFIED,
          );
          expect(ensureSelectedBaseBranchAvailable).not.toHaveBeenCalled();
          expect(respawnAgent).not.toHaveBeenCalled();
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("fences the start when its provision is already dead before the spawn runs", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, input } = await fixture(db);
      await deferredPostCommitWork.run([], () => executeCanonicalFirstStart(db, input));
      const effects = await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId));
      const provision = effects.find((row) => row.effectKind === "base_branch_provision");
      const spawn = effects.find((row) => row.effectKind === "runtime_spawn");
      if (!provision || !spawn) throw new Error("first-start effects missing");
      await db
        .update(taskEffects)
        .set({ state: "dead", lastError: "provider refused" })
        .where(eq(taskEffects.id, provision.id));
      await runEffectSweep(db, { effectIds: [spawn.id], limit: 1 });
      expect(ensureSelectedBaseBranchAvailable).not.toHaveBeenCalled();
      const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, spawn.id));
      expect(settled?.state).toBe("dead");
      await expectFencedWithoutReplacement(db, s);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves a launch Pause cancelled during the inline provision unfenced, and Resume reaches the gate", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, input } = await fixture(db);
      await deferredPostCommitWork.run([], () => executeCanonicalFirstStart(db, input));
      const effects = await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId));
      const spawn = effects.find((row) => row.effectKind === "runtime_spawn");
      if (!spawn) throw new Error("first-start spawn missing");
      let afterPause: typeof agents.$inferSelect | undefined;
      vi.mocked(ensureSelectedBaseBranchAvailable).mockImplementationOnce(async () => {
        await pauseTaskExecution(db, {
          taskId: s.taskId,
          userId: s.userId,
          commandId: `pause:${spawn.id}`,
        });
        [afterPause] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
        throw new GitProviderError("GitLab API error: 401 Unauthorized", 401, "unauthorized");
      });
      await runEffectSweep(db, { effectIds: [spawn.id], limit: 1 });
      expect(ensureSelectedBaseBranchAvailable).toHaveBeenCalledTimes(1);
      if (!afterPause) throw new Error("pause did not run inside the provision");
      const [afterRefusal] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      const fields = (agent: typeof agents.$inferSelect | undefined) => ({
        state: agent?.state,
        errorType: agent?.errorType,
        lastErrorMessage: agent?.lastErrorMessage,
        pid: agent?.pid,
        turnIncarnationId: agent?.turnIncarnationId,
        executionGeneration: agent?.executionGeneration,
      });
      expect(fields(afterRefusal)).toEqual(fields(afterPause));
      expect(afterRefusal?.errorType).not.toBe("spawn_failed");
      const [remembered] = await db
        .select()
        .from(taskAgentResumeOwners)
        .where(eq(taskAgentResumeOwners.agentId, s.coordinator.id));
      if (!remembered) throw new Error("remembered resume owner missing");

      await resumeTaskExecution(db, {
        taskId: s.taskId,
        userId: s.userId,
        commandId: `resume:${spawn.id}`,
      });
      await reconcileAdmittedTaskResumeOwner(db, remembered.id);
      const launches = await db
        .select()
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_spawn")));
      const resumed = launches.find((row) => row.id !== spawn.id);
      if (!resumed) throw new Error("resume launch missing");
      await runEffectSweep(db, { effectIds: [resumed.id], limit: 1 });
      const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, resumed.id));
      expect(settled?.state).toBe("dead");
      expect(ensureSelectedBaseBranchAvailable).toHaveBeenCalledTimes(1);
      await expectFencedWithoutReplacement(db, s);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

type StartProcedure = "startTask" | "spawnCoordinator";

/** Prepare one browser start of the fixture's task through its public procedure. */
async function browserStart(
  db: Parameters<typeof scaffoldTask>[0],
  { s, input }: Awaited<ReturnType<typeof fixture>>,
  procedure: StartProcedure,
) {
  if (procedure === "startTask") {
    await db
      .update(agents)
      .set({ lastLifecycleEventId: null })
      .where(eq(agents.id, s.coordinator.id));
    await db.delete(events).where(eq(events.lifecycleAgentId, s.coordinator.id));
    await db.delete(agents).where(eq(agents.id, s.coordinator.id));
  }
  const now = new Date();
  const caller = taskOrchestrationRouter.createCaller({
    db,
    session: {
      session: {
        id: "target-test",
        userId: s.userId,
        token: "target-test",
        expiresAt: now,
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: s.accountId,
      },
      user: {
        id: s.userId,
        name: "test",
        email: "test@test.local",
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  });
  const command = {
    projectId: s.projectId,
    taskId: s.taskId,
    adapterType: "claude" as const,
    model: "opus",
    runtimeId: input.runtimeId,
    ...(procedure === "startTask"
      ? { expectedCardChangeSeq: input.task.cardChangeSeq ?? undefined }
      : {}),
    ...(await actionCredentials(db, s.taskId, "start_task")),
  };
  return () =>
    procedure === "startTask" ? caller.startTask(command) : caller.spawnCoordinator(command);
}

it.each(["startTask", "spawnCoordinator"] as const)(
  "browser %s refuses a mismatched target before lifecycle writes",
  async (procedure) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      await db
        .update(tasks)
        .set({
          baseBranch: "main",
          codeTarget: {
            kind: "trigger_pr_head",
            repository: {
              repoUrl: "https://github.com/o/mismatched.git",
              provider: "github",
              forgeRepoId: "7",
            },
            branch: "b1",
            baseBranch: "main",
            initialHeadSha: fullGitShaSchema.parse("a".repeat(40)),
          },
          codeTargetEpoch: 1,
        })
        .where(eq(tasks.id, f.s.taskId));
      const start = await browserStart(db, f, procedure);
      const before = await db.select().from(events);
      await expect(start()).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: "Task repository or base branch is unavailable",
      });
      expect(await db.select().from(events)).toEqual(before);
      expect(await db.select().from(taskEffects)).toEqual([]);
      expect(ensureSelectedBaseBranchAvailable).not.toHaveBeenCalled();
      expect(respawnAgent).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);

const LEAKY_SQL = 'select "id" from "project_git_remotes" where "id" = $1 for share';

/** The error shape production receives: a driver error wrapped with its statement and values. */
function databaseError(code: string) {
  return new DrizzleQueryError(
    LEAKY_SQL,
    ["private-value"],
    Object.assign(new Error("driver failure"), { code }),
  );
}

it("does not reopen start admission when the scheduler claim expires during contention backoff", async () => {
  const { db, pglite } = await createTestDatabase();
  const clock = useFakeContentionClock();
  const controller = new AbortController();
  const expired = new TickWatchdogExpiredError("routed start claim", 30_000);
  try {
    const { input, s } = await fixture(db, "none");
    const transaction = vi.spyOn(db, "transaction");
    const afterStateLock = vi.fn(() => {
      throw databaseError("55P03");
    });
    let transactionsBeforeExpiry = 0;
    clock.sleep.mockImplementationOnce(() => {
      transactionsBeforeExpiry = transaction.mock.calls.length;
      controller.abort(expired);
      return Promise.resolve();
    });
    await expect(
      executeCanonicalFirstStart(db, {
        ...input,
        ingress: "scheduler",
        signal: controller.signal,
        hooks: { afterStateLock },
      }),
    ).rejects.toBe(expired);
    expect(clock.sleep).toHaveBeenCalledOnce();
    expect(afterStateLock).toHaveBeenCalledOnce();
    expect(transactionsBeforeExpiry).toBeGreaterThan(0);
    expect(transaction).toHaveBeenCalledTimes(transactionsBeforeExpiry);
    const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
    expect(state?.phase).toBe("setup");
  } finally {
    clock.restore();
    vi.restoreAllMocks();
    await destroyTestDatabase(pglite);
  }
});

describe.each(["startTask", "spawnCoordinator"] as const)("browser %s errors", (procedure) => {
  let db: Parameters<typeof scaffoldTask>[0];
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let clock: ReturnType<typeof useFakeContentionClock>;
  let start: Awaited<ReturnType<typeof browserStart>>;
  let startedNothing: () => Promise<void>;
  const checkBranch = vi.mocked(checkPinnedFirstStartBranch);

  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
    const f = await fixture(db);
    await updateTaskPolicy(db, f.s.taskId, { baseBranch: "main", kind: "regular" });
    start = await browserStart(db, f, procedure);
    const before = await db.select().from(events);
    startedNothing = async () => {
      expect(await db.select().from(events)).toEqual(before);
      expect(await db.select().from(taskEffects)).toEqual([]);
      expect(await db.select().from(pendingAgentInputs)).toEqual([]);
      expect(respawnAgent).not.toHaveBeenCalled();
    };
    clock = useFakeContentionClock();
  });

  afterEach(async () => {
    clock.restore();
    vi.restoreAllMocks();
    await destroyTestDatabase(pglite);
  });

  it("asks to try again when the branch check stays busy", async () => {
    checkBranch.mockImplementation(() =>
      Promise.reject(new UnsentDispatchContentionError("branch signing rule", "55P03")),
    );
    await expect(start()).rejects.toMatchObject({ code: "CONFLICT", message: "busy, try again" });
    expect(checkBranch).toHaveBeenCalledTimes(LOCK_TIMEOUT_POLICY_ATTEMPTS);
    await startedNothing();

    // The same browser command starts the task once the lock is free.
    checkBranch.mockResolvedValue({ exists: true });
    await start();
    expect(await db.$count(taskEffects, eq(taskEffects.effectKind, "runtime_spawn"))).toBe(1);
  });

  it("retries a branch check that was busy once", async () => {
    checkBranch.mockRejectedValueOnce(databaseError("55P03"));
    await start();
    expect(checkBranch).toHaveBeenCalledTimes(2);
    expect(await db.$count(taskEffects, eq(taskEffects.effectKind, "runtime_spawn"))).toBe(1);
  });

  it("asks to try again when admission stays busy", async () => {
    const transaction = vi.spyOn(db, "transaction");
    checkBranch.mockImplementation(() => {
      transaction.mockImplementation(() => Promise.reject(databaseError("55P03")));
      return Promise.resolve({ exists: true });
    });
    await expect(start()).rejects.toMatchObject({ code: "CONFLICT", message: "busy, try again" });
    transaction.mockRestore();
    await startedNothing();
  });

  it("hides the statement of any other database error", async () => {
    checkBranch.mockRejectedValue(databaseError("42P01"));
    const refused = await start().then(
      () => null,
      (error: Error) => error,
    );
    expect(refused).toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "Repository branch could not be checked",
    });
    expect(checkBranch).toHaveBeenCalledOnce();
    await startedNothing();
  });

  it("still names a missing branch", async () => {
    checkBranch.mockResolvedValue({ exists: false });
    await expect(start()).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: 'Branch "main" does not exist',
    });
    await startedNothing();
  });
});

type TestDb = Parameters<typeof scaffoldTask>[0];

/**
 * A project with two attached GitHub remotes: A (`o/a`, the default) and B
 * (`o/b`), both on `main`, covered by one verified PAT. Tasks pin B unless
 * told otherwise; the routers run as the project's member.
 */
async function pinnedProject(db: TestDb, { withB = true } = {}) {
  const { s, input } = await fixture(db, "none");
  const owned = { accountId: s.accountId, projectId: s.projectId };
  const common = {
    ...owned,
    state: "attached",
    origin: "https://github.com",
    gitProvider: "github",
    defaultBranch: "main",
  } as const;
  const a = await db.transaction((tx) =>
    insertProjectRemote(tx, {
      ...common,
      name: "a",
      repoUrl: "https://github.com/o/a",
      forgeRepoId: "7",
    }),
  );
  const coverage = [
    { ...repositoryCoordinates("https://github.com/o/a"), forgeRepoId: "7" },
    { ...repositoryCoordinates("https://github.com/o/b"), forgeRepoId: "19" },
  ];
  const credentialId = await seedPinnedGithubCredential(db, s.accountId, coverage);
  const addB = () =>
    db.transaction((tx) =>
      insertProjectRemote(tx, {
        ...common,
        name: "b",
        repoUrl: "https://github.com/o/b",
        forgeRepoId: "19",
      }),
    );
  const b = withB ? await addB() : null;
  const session = { db, session: { user: { id: s.userId }, session: {} } } as never;
  const tasksApi = taskRouter.createCaller(session);
  const browser = taskOrchestrationRouter.createCaller(session);
  const command = async (task: { id: string }) => ({
    projectId: s.projectId,
    taskId: task.id,
    runtimeId: input.runtimeId,
    adapterType: "claude" as const,
    model: "opus",
    ...(await actionCredentials(db, task.id, "start_task")),
  });
  const projectApi = projectRouter.createCaller(session);
  let number = 10;
  async function read(id: string) {
    const [row] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!row) throw new Error("Missing task");
    return row;
  }
  async function create(
    kind: "goal" | "regular",
    baseBranch: string,
    task: Partial<typeof tasks.$inferInsert> = {},
  ) {
    const id = ulid();
    number += 1;
    await createTaskWithLifecycle(db, {
      task: withTaskExecutionPolicy({
        id,
        projectId: s.projectId,
        number,
        slug: `task-${String(number)}`,
        kind,
        workflowId: s.workflowId,
        title: "Pinned",
        content: "",
        createdBy: s.userId,
        deliveryCode: "required",
        resultRequirement: "required",
        remoteId: b?.id ?? a.id,
        baseBranch,
        ...task,
      }),
      ingress: "browser",
      commandId: ulid(),
      receipt: { scope: "project", scopeId: s.projectId },
    });
    return read(id);
  }
  const scope = (task: { id: string }) => ({ projectId: s.projectId, taskId: task.id });
  const setup = (task: { id: string }) => tasksApi.repositorySetup(scope(task));
  /** Consent for the task's saved pair at its current setup revision, unless overridden. */
  async function consent(
    task: { id: string; baseBranch: string | null },
    overrides: {
      expectedCardChangeSeq?: number;
      remoteId?: string;
      branch?: string;
      sourceRef?: string;
    } = {},
  ) {
    const { cardChangeSeq } = await setup(task);
    const { expectedCardChangeSeq = cardChangeSeq, ...grant } = overrides;
    return tasksApi.update({
      ...scope(task),
      expectedCardChangeSeq,
      goalBaseProvision: {
        remoteId: b?.id ?? a.id,
        branch: task.baseBranch ?? "",
        sourceRef: "main",
        ...grant,
      },
    });
  }
  const intents = (task: { id: string }) =>
    db
      .select({ payload: events.payload })
      .from(events)
      .where(and(eq(events.taskId, task.id), eq(events.eventType, "GoalBaseProvisionIntent")));
  const startInput = (task: typeof tasks.$inferSelect, commandId: string = ulid()) => ({
    task,
    ingress: "browser" as const,
    runtimeId: input.runtimeId,
    coordinatorRoleId: s.coordinatorRoleId,
    spawnConfig: input.spawnConfig,
    autoResumeOnQuota: false,
    action: { commandId },
  });
  const effectsOf = (task: { id: string }) =>
    db.select().from(taskEffects).where(eq(taskEffects.taskId, task.id));
  const setRemoteDefault = (remoteId: string, defaultBranch: string) =>
    db.update(projectGitRemotes).set({ defaultBranch }).where(eq(projectGitRemotes.id, remoteId));
  return {
    s,
    input,
    owned,
    a,
    b,
    addB,
    credentialId,
    coverage,
    tasksApi,
    browser,
    command,
    projectApi,
    read,
    create,
    scope,
    setup,
    consent,
    intents,
    startInput,
    effectsOf,
    setRemoteDefault,
  };
}

it.each(["idle", "queued"] as const)(
  "verifies asleep execution via peer and wakes only the %s pin",
  async (status) => {
    const { db, pglite } = await createTestDatabase();
    const send = checkedSpyOn(commands, "sendRuntimeCommand");
    try {
      const p = await pinnedProject(db);
      const pin = p.input.runtimeId;
      const { runtimeId: peer } = await createTestRuntime(db, { accountId: p.s.accountId });
      await connectTestRuntime(db, peer, {
        session: registerStubRuntimeSocket(peer, [PINNED_START_BRANCH_CHECK_CAPABILITY]),
      });
      await db
        .update(runtimes)
        .set({
          status,
          activeConnectionId: null,
          activeConnectionSeq: null,
          connectionLeaseAt: null,
          availableAdapters: [
            {
              id: "claude",
              name: "Claude",
              models: [
                { id: "opus", efforts: [] },
                { id: "sonnet", efforts: [] },
              ],
            },
          ],
        })
        .where(eq(runtimes.id, pin));
      const routed = status === "queued";
      const task = await p.create(
        "regular",
        "main",
        routed ? { runtimeId: pin, autoStartRequestedAt: new Date() } : {},
      );
      vi.mocked(checkPinnedFirstStartBranch).mockImplementation(
        must(baseBranch.actualCheck, "branch check"),
      );
      send.mockImplementation(async (...args) => {
        const ack = await acceptRuntimeCommand(...args);
        return args[1].type === "ProviderOp" && args[1].op.type === "checkStartBranch"
          ? {
              ...ack,
              result: {
                ok: true,
                value: {
                  signing: { ok: true, value: { requiresSignedCommits: false } },
                  existence: { ok: true, value: { exists: true } },
                },
              },
            }
          : ack;
      });
      if (routed)
        expect(await deferredPostCommitWork.run([], () => startRoutedTask(db, task.id))).toBe(
          "started",
        );
      else {
        const command = {
          ...(await p.command(task)),
          expectedCardChangeSeq: task.cardChangeSeq ?? undefined,
        };
        expect(
          await deferredPostCommitWork.run([], () => p.browser.startTask(command)),
        ).toMatchObject({ commandOutcome: { state: "accepted" } });
      }
      expect(
        send.mock.calls
          .filter(([, cmd]) => cmd.type === "ProviderOp" && cmd.op.type === "checkStartBranch")
          .map(([id]) => id),
      ).toEqual([peer]);
      expect(await p.read(task.id)).toMatchObject({ runtimeId: pin, remoteId: task.remoteId });
      const spawn = must(
        (await p.effectsOf(task)).find((row) => row.effectKind === "runtime_spawn"),
        "demand",
      );
      const spawns = () =>
        send.mock.calls.filter(([, cmd]) => cmd.type === "SpawnAgent").map(([id]) => id);
      expect(spawns()).toEqual([]);
      await connectTestRuntime(db, pin, {
        session: registerStubRuntimeSocket(pin, [
          ...REPOSITORY_BOUND_PROVISION_CAPABILITIES,
          "settings-branch-proof-v1",
        ]),
      });
      vi.mocked(respawnAgent).mockImplementation(
        (
          await vi.importActual<typeof import("@/server/engine/lifecycle")>(
            "@/server/engine/lifecycle",
          )
        ).respawnAgent,
      );
      await runEffectSweep(db, { effectIds: [spawn.id] });
      expect(spawns()).toEqual([pin]);
    } finally {
      send.mockRestore();
      await destroyTestDatabase(pglite);
    }
  },
);

function present<T>(value: T | null): T {
  if (value === null) throw new Error("Missing fixture value");
  return value;
}

function held<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const policyDeadline = () => new GitProviderError("Branch policy read timed out", null, "deadline");

describe("goal base consent and branch policy", () => {
  it("records one grant for the saved pair and admits the exact provision before the first start", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const p = await pinnedProject(db);
      const b = present(p.b);
      const goal = await p.create("goal", "feat/x-y");
      const before = await p.setup(goal);
      expect(before.baseProvision).toBeNull();
      await p.consent(goal);
      expect(await p.intents(goal)).toEqual([
        {
          payload: {
            type: "GoalBaseProvisionIntent",
            actorId: p.s.userId,
            intent: {
              kind: "grant",
              remoteId: b.id,
              repoUrl: "https://github.com/o/b",
              repositoryOwner: {
                provider: "github",
                forgeOrigin: "https://github.com",
                repositoryId: "19",
              },
              branch: "feat/x-y",
              sourceRef: "main",
            },
          },
        },
      ]);
      const after = await p.setup(goal);
      expect(after.cardChangeSeq).toBeGreaterThan(before.cardChangeSeq);
      expect(after.baseProvision).toEqual({
        remoteId: b.id,
        branch: "feat/x-y",
        sourceRef: "main",
      });
      await deferredPostCommitWork.run([], async () =>
        executeCanonicalFirstStart(db, p.startInput(await p.read(goal.id))),
      );
      const effects = await p.effectsOf(goal);
      expect(effects.find((effect) => effect.effectKind === "base_branch_provision")).toMatchObject(
        {
          payload: { branch: "feat/x-y", defaultBranch: "main", bound: { remoteId: b.id } },
        },
      );
      expect(effects.some((effect) => effect.effectKind === "runtime_spawn")).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("replies the pair revision the next setup read reports, and null when the pair stays", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const p = await pinnedProject(db, { withB: false });
      const task = await p.create("regular", "main");
      const autosave = async (baseBranch: string) => {
        const { cardChangeSeq } = await p.setup(task);
        const { repositoryPairRevision } = await p.tasksApi.update({
          ...p.scope(task),
          baseBranch,
          expectedCardChangeSeq: cardChangeSeq,
        });
        const next = await p.setup(task);
        expect(next.baseBranch).toBe(baseBranch);
        expect(repositoryPairRevision).toBe(next.cardChangeSeq);
        return next.cardChangeSeq;
      };
      const first = await autosave("topic");
      const second = await autosave("topic-2");
      expect(second).toBeGreaterThan(first);

      const b = await p.addB();
      const pairSave = async (remoteId: string, baseBranch: string) => {
        const { cardChangeSeq } = await p.setup(task);
        const { repositoryPairRevision } = await p.tasksApi.update({
          ...p.scope(task),
          remoteId,
          baseBranch,
          expectedCardChangeSeq: cardChangeSeq,
        });
        return { repositoryPairRevision, next: await p.setup(task) };
      };
      const chosen = await pairSave(b.id, "develop");
      expect(chosen.next).toMatchObject({ remoteId: b.id, baseBranch: "develop" });
      expect(chosen.repositoryPairRevision).toBe(chosen.next.cardChangeSeq);
      expect(chosen.next.cardChangeSeq).toBeGreaterThan(second);

      // The re-save writes the same pair: it stamps a card revision, never a pair one.
      const resaved = await pairSave(b.id, "develop");
      expect(resaved.repositoryPairRevision).toBeNull();
      expect(resaved.next).toMatchObject({ remoteId: b.id, baseBranch: "develop" });
      const titled = await p.tasksApi.update({ ...p.scope(task), title: "Renamed" });
      expect(titled.repositoryPairRevision).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses consent that no longer matches, is not allowed or names a pair, recording nothing", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const p = await pinnedProject(db);
      const { a } = p;
      const b = present(p.b);
      const goal = await p.create("goal", "feat/x-y");
      const { cardChangeSeq } = await p.setup(goal);
      for (const overrides of [
        { expectedCardChangeSeq: cardChangeSeq + 1 },
        { remoteId: a.id },
        { branch: "feat/other" },
        { sourceRef: "develop" },
      ])
        await expect(p.consent(goal, overrides)).rejects.toMatchObject({ code: "CONFLICT" });
      await p.setRemoteDefault(b.id, "develop");
      await expect(p.consent(goal, { sourceRef: "main" })).rejects.toMatchObject({
        code: "CONFLICT",
      });
      await p.setRemoteDefault(b.id, "main");
      const onDefault = await p.create("goal", "main");
      await expect(p.consent(onDefault)).rejects.toMatchObject({ code: "CONFLICT" });

      const regular = await p.create("regular", "feat/x-y");
      const child = await p.create("regular", "feat/x-y", {
        parentTaskId: goal.id,
        goalTaskId: goal.id,
      });
      const fixedGoal = await p.create("goal", "feat/x-y");
      await updateTaskPolicy(db, fixedGoal.id, { autoStartRequestedAt: new Date() });
      for (const task of [regular, child, fixedGoal])
        await expect(p.consent(task)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

      // B stops being ready between the setup read and the save.
      const read = await p.setup(goal);
      await db.delete(accountIntegrations).where(eq(accountIntegrations.id, p.credentialId));
      await expect(
        p.consent(goal, { expectedCardChangeSeq: read.cardChangeSeq }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      await seedPinnedGithubCredential(db, p.s.accountId, p.coverage);
      expect((await p.setup(goal)).remotes.find(({ id }) => id === b.id)?.ready).toBe(true);
      await recordRepositoryObservations(db, p.s.accountId, [
        { gitProvider: "github", repoUrl: "https://github.com/o/b", repoId: "99" },
      ]);
      await expect(
        p.consent(goal, { expectedCardChangeSeq: read.cardChangeSeq }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      const conflicted = await p.setup(goal);
      expect(conflicted.cardChangeSeq).toBe(read.cardChangeSeq);
      expect(conflicted.remotes.find(({ id }) => id === b.id)).toMatchObject({ ready: false });

      const started = await p.create("goal", "feat/x-y");
      await db
        .update(taskStates)
        .set({ phase: "execute" })
        .where(eq(taskStates.taskId, started.id));
      await expect(
        p.tasksApi.update({
          ...p.scope(started),
          expectedCardChangeSeq: started.cardChangeSeq ?? 0,
          goalBaseProvision: { remoteId: b.id, branch: "feat/x-y", sourceRef: "main" },
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      const grant = { remoteId: b.id, branch: "feat/x-y", sourceRef: "main" };
      for (const pair of [
        { remoteId: b.id },
        { baseBranch: "feat/x-y" },
        { deliverable: "code" as const },
      ])
        await expect(
          p.tasksApi.update({
            ...p.scope(goal),
            expectedCardChangeSeq: read.cardChangeSeq,
            goalBaseProvision: grant,
            ...pair,
          }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });

      for (const task of [goal, onDefault, regular, child, fixedGoal, started])
        expect(await p.intents(task)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reports the grant only while it matches the saved pair, keeping its source past a default edit", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const p = await pinnedProject(db);
      const b = present(p.b);
      const goal = await p.create("goal", "feat/x-y");
      await p.consent(goal);
      const grant = { remoteId: b.id, branch: "feat/x-y", sourceRef: "main" };
      expect((await p.setup(goal)).baseProvision).toEqual(grant);
      await p.setRemoteDefault(b.id, "develop");
      expect((await p.setup(goal)).baseProvision).toEqual(grant);

      const { cardChangeSeq } = await p.setup(goal);
      await p.tasksApi.update({
        ...p.scope(goal),
        baseBranch: "feat/other",
        expectedCardChangeSeq: cardChangeSeq,
      });
      expect((await p.setup(goal)).baseProvision).toBeNull();
      const edited = await p.setup(goal);
      await p.tasksApi.update({
        ...p.scope(goal),
        baseBranch: "feat/x-y",
        expectedCardChangeSeq: edited.cardChangeSeq,
      });
      expect((await p.setup(goal)).baseProvision).toBeNull();
      expect((await p.intents(goal)).map(({ payload }) => payload)).toMatchObject([
        { intent: { kind: "grant" } },
        { intent: { kind: "revoke" } },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects stale and cursorless editor starts across competing pair and Type saves", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const p = await pinnedProject(db);
      vi.mocked(checkPinnedFirstStartBranch).mockResolvedValue({ exists: true });
      const target = await p.create("regular", "main");
      const queue = async () => ({
        ...(await p.command(target)),
        expectedCardChangeSeq: (await p.setup(target)).cardChangeSeq,
      });
      const before = await queue();
      await p.tasksApi.update({
        ...p.scope(target),
        remoteId: p.a.id,
        baseBranch: "main",
        expectedCardChangeSeq: before.expectedCardChangeSeq,
      });
      const after = await queue();
      expect(after.expectedCardChangeSeq).toBeGreaterThan(before.expectedCardChangeSeq);
      const start = (command: Awaited<ReturnType<typeof p.command>>) =>
        deferredPostCommitWork.run([], () => p.browser.startTask(command));
      await expect(start(before)).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(start(await p.command(target))).rejects.toMatchObject({ code: "CONFLICT" });
      await p.tasksApi.setTaskKind({
        ...p.scope(target),
        kind: "regular",
        deliverable: "answer",
        expectedCardChangeSeq: after.expectedCardChangeSeq,
      });
      await expect(start(after)).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(start(await p.command(target))).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await p.effectsOf(target)).toEqual([]);
      const now = await queue();
      await expect(start(now)).resolves.toMatchObject({ commandOutcome: { state: "accepted" } });
      const manager = await p.create("regular", "main", {
        kind: "manager",
        remoteId: null,
        baseBranch: null,
        deliveryCode: "not_required",
      });
      const immediate = await p.command(manager);
      await expect(start(immediate)).resolves.toMatchObject({
        commandOutcome: { state: "accepted" },
      });
      await expect(start(immediate)).resolves.toMatchObject({
        commandOutcome: { commandId: immediate.commandId },
      });
    } finally {
      vi.unstubAllEnvs();
      await destroyTestDatabase(pglite);
    }
  });

  it("provisions a consented missing base only after its own fresh clear, from the consented source", async () => {
    const { db, pglite } = await createTestDatabase();
    const combined = mockStartBranchLanes();
    const existing = new Set<string>();
    const ordinary = new Map<string, boolean | null>();
    let evidence: (branch: string) => Promise<{ requiresSignedCommits: boolean } | null> = () =>
      Promise.resolve({ requiresSignedCommits: false });
    const rules = vi
      .spyOn(RuntimeGitProvider.prototype, "branchRules")
      .mockImplementation((branch) =>
        Promise.resolve({ requiresSignedCommits: ordinary.get(branch) ?? null }),
      );
    const lookup = vi
      .spyOn(RuntimeGitProvider.prototype, "checkBranch")
      .mockImplementation((branch) => Promise.resolve({ exists: existing.has(branch) }));
    const policy = vi
      .spyOn(RuntimeGitProvider.prototype, "branchPolicyEvidence")
      .mockImplementation((branch) => evidence(branch));
    const push = vi.spyOn(RuntimeGitProvider.prototype, "pushBranch").mockResolvedValue({
      created: true,
    } as never);
    try {
      if (!baseBranch.actualCheck) throw new Error("Missing actual branch check");
      vi.mocked(checkPinnedFirstStartBranch).mockImplementation(baseBranch.actualCheck);
      if (!baseBranch.actual) throw new Error("Missing actual branch provision");
      vi.mocked(ensureSelectedBaseBranchAvailable).mockImplementation(baseBranch.actual);
      const p = await pinnedProject(db);
      const b = present(p.b);
      const ref = { ...p.owned, remoteId: b.id };
      const capabilities = [...REPOSITORY_BOUND_PROVISION_CAPABILITIES, "settings-branch-proof-v1"];
      await db.update(runtimes).set({ capabilities }).where(eq(runtimes.id, p.input.runtimeId));
      await connectTestRuntime(db, p.input.runtimeId, {
        session: registerStubRuntimeSocket(p.input.runtimeId, capabilities),
      });
      const pushesOf = (branch: string) =>
        push.mock.calls.filter(([request]) => request.branchName === branch);
      const storedRule = async (branch: string) =>
        (
          await db
            .select({ requiresSignedCommits: projectBranchRules.requiresSignedCommits })
            .from(projectBranchRules)
            .where(
              and(eq(projectBranchRules.remoteId, b.id), eq(projectBranchRules.branch, branch)),
            )
        )[0]?.requiresSignedCommits;
      async function startConsented(branch: string) {
        const goal = await p.create("goal", branch);
        await p.consent(goal);
        const saved = await p.read(goal.id);
        const started = await deferredPostCommitWork.run([], () =>
          executeCanonicalFirstStart(db, p.startInput(saved)),
        );
        const provision = (await p.effectsOf(goal)).find(
          ({ effectKind }) => effectKind === "base_branch_provision",
        );
        if (!provision) throw new Error("Missing bound provision");
        expect(provision.payload).toMatchObject({
          branch,
          defaultBranch: "main",
          bound: { remoteId: b.id, repositoryOwner: { repositoryId: "19" } },
        });
        return { goal, started, provision };
      }
      const failuresOf = (task: { id: string }) =>
        db
          .select({ payload: events.payload })
          .from(events)
          .where(and(eq(events.taskId, task.id), eq(events.eventType, "SystemExternalFailed")));
      const provisionRow = async (id: string) =>
        (await db.select().from(taskEffects).where(eq(taskEffects.id, id)))[0];
      const sweepAtRetry = async (id: string) => {
        const row = await provisionRow(id);
        await runEffectSweep(db, {
          effectIds: [id],
          limit: 1,
          now: new Date(
            Math.max(
              (await effectRetryClock(db, { effectIds: [id] })).getTime(),
              row?.availableAt.getTime() ?? 0,
            ),
          ),
        });
        return provisionRow(id);
      };

      // Before consent the first start refuses the missing branch.
      const unconsented = await p.create("goal", "feat/x-y");
      await expect(executeCanonicalFirstStart(db, p.startInput(unconsented))).rejects.toThrow(
        'Branch "feat/x-y" does not exist',
      );
      expect(push).not.toHaveBeenCalled();

      // Consent, then B's default moves: creation keeps the consented source.
      await p.consent(unconsented);
      await p.setRemoteDefault(b.id, "develop");
      const checked = await p.setup(unconsented);
      const go = {
        ...(await p.command(unconsented)),
        expectedCardChangeSeq: checked.cardChangeSeq,
      };
      const submit = () => deferredPostCommitWork.run([], () => p.browser.startTask(go));
      const first = await submit();
      expect(first.commandOutcome).toMatchObject({ state: "accepted", commandId: go.commandId });
      const [provision] = (await p.effectsOf(unconsented)).filter(
        ({ effectKind }) => effectKind === "base_branch_provision",
      );
      if (!provision) throw new Error("Missing bound provision");
      await runEffectSweep(db, { effectIds: [provision.id] });
      expect(await provisionRow(provision.id)).toMatchObject({ state: "succeeded" });
      expect(policy).toHaveBeenCalledExactlyOnceWith("feat/x-y");
      expect(policy.mock.contexts[0]).toMatchObject({ repository: { forgeRepoId: "19" } });
      expect(push).toHaveBeenCalledExactlyOnceWith({
        branchName: "feat/x-y",
        baseShaOrRef: "refs/heads/main",
      });
      expect(push.mock.contexts[0]).toMatchObject({ repository: { forgeRepoId: "19" } });
      expect(await storedRule("feat/x-y")).toBe(false);
      const effectIds = (await p.effectsOf(unconsented)).map(({ id }) => id);
      await expect(submit()).resolves.toMatchObject({ agentId: first.agentId });
      expect((await p.effectsOf(unconsented)).map(({ id }) => id)).toEqual(effectIds);
      expect(push).toHaveBeenCalledOnce();
      await p.setRemoteDefault(b.id, "main");

      // A matching classic rule appears after enqueue: no creation, the signing failure.
      evidence = () => Promise.resolve({ requiresSignedCommits: true });
      const ruled = await startConsented("feat/rule");
      await runEffectSweep(db, { effectIds: [ruled.provision.id] });
      expect(await provisionRow(ruled.provision.id)).toMatchObject({ state: "dead" });
      // The veto is this attempt's own committed observation.
      const signingFailure = (branch: string) => [
        {
          payload: {
            type: "SystemExternalFailed",
            operation: "base_branch",
            reason: `Branch "${branch}" requires signed commits. unc cannot push to it.`,
          },
        },
      ];
      expect(await failuresOf(ruled.goal)).toEqual(signingFailure("feat/rule"));
      expect(pushesOf("feat/rule")).toEqual([]);
      expect(await storedRule("feat/rule")).toBe(true);
      const ruledSpawn = (await p.effectsOf(ruled.goal)).find(
        ({ effectKind }) => effectKind === "runtime_spawn",
      );
      if (!ruledSpawn) throw new Error("Missing first start");
      await runEffectSweep(db, { effectIds: [ruledSpawn.id], limit: 1 });
      // Start recovery with the evidence held, then timed out: still nothing.
      const recovery = held<{ requiresSignedCommits: boolean } | null>();
      const asked = held<undefined>();
      evidence = () => {
        asked.resolve(undefined);
        return recovery.promise;
      };
      const recovering = (async () => {
        await requestBrowserAgentRespawn(db, {
          projectId: p.s.projectId,
          taskId: ruled.goal.id,
          agentId: ruled.started.agentId,
          userId: p.s.userId,
          commandId: ulid(),
        });
        await flushBackgroundWork();
      })();
      await asked.promise;
      expect(pushesOf("feat/rule")).toEqual([]);
      recovery.reject(policyDeadline());
      await recovering;
      const retried = (await p.effectsOf(ruled.goal)).find(
        ({ effectKind, id }) => effectKind === "base_branch_provision" && id !== ruled.provision.id,
      );
      if (!retried) throw new Error("Missing recovery provision");
      expect(retried).toMatchObject({ state: "pending", retryAttempts: 1 });
      expect(pushesOf("feat/rule")).toEqual([]);
      evidence = () => Promise.resolve({ requiresSignedCommits: false });
      expect(await sweepAtRetry(retried.id)).toMatchObject({ state: "succeeded" });
      expect(pushesOf("feat/rule")).toEqual([
        [{ branchName: "feat/rule", baseShaOrRef: "refs/heads/main" }],
      ]);
      expect(await storedRule("feat/rule")).toBe(false);

      // A saved ruleset veto, the ruleset since removed: a timed-out evidence read
      // retries; a definitive clear replaces the veto and creates.
      ordinary.set("feat/veto", true);
      expect(await refreshRemoteBranchRules(db, ref, "feat/veto")).toBe(true);
      ordinary.delete("feat/veto");
      evidence = () => Promise.reject(policyDeadline());
      const vetoed = await startConsented("feat/veto");
      await runEffectSweep(db, { effectIds: [vetoed.provision.id] });
      expect(await provisionRow(vetoed.provision.id)).toMatchObject({
        state: "pending",
        retryAttempts: 1,
      });
      expect(pushesOf("feat/veto")).toEqual([]);
      expect(await storedRule("feat/veto")).toBe(true);
      evidence = () => Promise.resolve({ requiresSignedCommits: false });
      expect(await sweepAtRetry(vetoed.provision.id)).toMatchObject({ state: "succeeded" });
      expect(await storedRule("feat/veto")).toBe(false);
      expect(pushesOf("feat/veto")).toEqual([
        [{ branchName: "feat/veto", baseShaOrRef: "refs/heads/main" }],
      ]);

      // Only an older runtime: no evidence reader, so the effect waits uncharged.
      evidence = () => Promise.reject(new RuntimeRequiredError());
      const older = await startConsented("feat/old");
      await runEffectSweep(db, { effectIds: [older.provision.id] });
      expect(await provisionRow(older.provision.id)).toMatchObject({
        state: "pending",
        retryAttempts: 0,
      });
      expect(pushesOf("feat/old")).toEqual([]);
      // The existing branch needs no evidence: one lookup, no creation.
      existing.add("feat/present");
      ordinary.set("feat/present", false);
      const existingBase = await startConsented("feat/present");
      await runEffectSweep(db, { effectIds: [existingBase.provision.id] });
      expect(await provisionRow(existingBase.provision.id)).toMatchObject({ state: "succeeded" });
      expect(lookup.mock.calls.filter(([branch]) => branch === "feat/present")).toHaveLength(1);
      expect(policy.mock.calls.filter(([branch]) => branch === "feat/present")).toEqual([]);
      expect(pushesOf("feat/present")).toEqual([]);
      // The capable runtime returns.
      evidence = () => Promise.resolve({ requiresSignedCommits: false });
      expect(await sweepAtRetry(older.provision.id)).toMatchObject({ state: "succeeded" });
      expect(pushesOf("feat/old")).toHaveLength(1);

      // A rejected credential on the evidence read creates nothing.
      evidence = () => Promise.reject(new GitProviderError("Bad credentials", 401, "unauthorized"));
      const denied = await startConsented("feat/denied");
      await runEffectSweep(db, { effectIds: [denied.provision.id] });
      expect(await provisionRow(denied.provision.id)).toMatchObject({ state: "dead" });
      expect(pushesOf("feat/denied")).toEqual([]);
      const accessFailure = [
        {
          payload: {
            type: "SystemExternalFailed",
            operation: "base_branch",
            reason:
              "Repository access is missing or was revoked. Reconnect the credential in Project settings › Repository & Git, then retry",
          },
        },
      ];
      expect(await failuresOf(denied.goal)).toEqual(accessFailure);

      for (const mixed of [false, true]) {
        const branch = mixed ? "feat/mixed" : "feat/appeared";
        const pending = await startConsented(branch);
        existing.add(branch);
        rules.mockResolvedValueOnce({
          requiresSignedCommits: true,
          ...(mixed ? { credentialRejected: true } : {}),
        });
        await runEffectSweep(db, { effectIds: [pending.provision.id] });
        expect(await provisionRow(pending.provision.id)).toMatchObject({ state: "dead" });
        expect(await failuresOf(pending.goal)).toEqual(
          mixed ? accessFailure : signingFailure(branch),
        );
        expect(pushesOf(branch)).toEqual([]);
        expect(await storedRule(branch)).toBe(true);
      }

      // Exercise the send binder and wire error classification with a tracked 401.
      const tracked = await startConsented("feat/tracked");
      rules.mockRestore();
      const send = checkedSpyOn(commands, "sendRuntimeCommand").mockImplementation(
        async (...args) => {
          const ack = await acceptRuntimeCommand(...args);
          return {
            ...ack,
            result: {
              ok: false,
              error: {
                class: "unauthorized",
                httpStatus: 401,
                message: "Rejected",
                diagnostic: "provider sentinel",
              },
            },
          };
        },
      );
      try {
        await runEffectSweep(db, { effectIds: [tracked.provision.id] });
        expect(send.mock.calls.map(([, command]) => command)).toMatchObject([
          {
            type: "ProviderOp",
            op: { type: "branch_rules", branch: "feat/tracked", expectedRepositoryId: "19" },
          },
        ]);
        expect(await provisionRow(tracked.provision.id)).toMatchObject({ state: "dead" });
        expect(
          await db
            .select()
            .from(externalFailureBlockedWork)
            .where(eq(externalFailureBlockedWork.workId, tracked.provision.id)),
        ).toMatchObject([{ workKind: "task_effects" }]);
        expect(await failuresOf(tracked.goal)).toEqual(accessFailure);
        expect(pushesOf("feat/tracked")).toEqual([]);
      } finally {
        send.mockRestore();
      }
    } finally {
      rules.mockRestore();
      lookup.mockRestore();
      combined.mockRestore();
      policy.mockRestore();
      push.mockRestore();
      vi.mocked(checkPinnedFirstStartBranch).mockReset();
      vi.unstubAllEnvs();
      await destroyTestDatabase(pglite);
    }
  });

  it("clears a retained signing veto only by a Recheck's own observation, which the real start then honours", async () => {
    const { db, pglite } = await createTestDatabase();
    const combined = mockStartBranchLanes();
    let ordinary: boolean | null | Error = null;
    let evidence: () => Promise<{ requiresSignedCommits: boolean } | null> = () =>
      Promise.resolve(null);
    const rules = vi
      .spyOn(RuntimeGitProvider.prototype, "branchRules")
      .mockImplementation((branch) => {
        expect(branch).toBe("topic");
        return ordinary instanceof Error
          ? Promise.reject(ordinary)
          : Promise.resolve({ requiresSignedCommits: ordinary });
      });
    const lookup = vi
      .spyOn(RuntimeGitProvider.prototype, "checkBranch")
      .mockResolvedValue({ exists: true });
    const policy = vi
      .spyOn(RuntimeGitProvider.prototype, "branchPolicyEvidence")
      .mockImplementation(() => evidence());
    try {
      if (!baseBranch.actualCheck) throw new Error("Missing actual branch check");
      vi.mocked(checkPinnedFirstStartBranch).mockImplementation(baseBranch.actualCheck);
      const p = await pinnedProject(db);
      const b = present(p.b);
      const ref = { ...p.owned, remoteId: b.id };
      const signing = 'Branch "topic" requires signed commits';
      const stored = async () =>
        (
          await db
            .select({ requiresSignedCommits: projectBranchRules.requiresSignedCommits })
            .from(projectBranchRules)
            .where(
              and(eq(projectBranchRules.remoteId, b.id), eq(projectBranchRules.branch, "topic")),
            )
        )[0]?.requiresSignedCommits;
      async function retain(value: boolean) {
        ordinary = value;
        await refreshRemoteBranchRules(db, ref, "topic");
        expect(await stored()).toBe(value);
        ordinary = null;
      }
      async function check(task: { id: string }, policyEvidence?: "recheck") {
        const { cardChangeSeq } = await p.setup(task);
        return p.projectApi.checkBranchExists({
          projectId: p.s.projectId,
          branch: "topic",
          scope: { taskId: task.id, expectedCardChangeSeq: cardChangeSeq, remoteId: b.id },
          ...(policyEvidence ? { policyEvidence } : {}),
        });
      }
      // The start's own rule read is inconclusive: the retained rule decides.
      async function start(task: { id: string }) {
        ordinary = null;
        const saved = await p.read(task.id);
        return deferredPostCommitWork.run([], () =>
          executeCanonicalFirstStart(db, p.startInput(saved)),
        );
      }
      const cleared = { exists: true, requiresSignedCommits: false, signingRuleObserved: true };

      // Retained true, the rule since removed.
      await retain(true);
      const recheckedByEvidence = await p.create("regular", "topic");
      await expect(check(recheckedByEvidence)).rejects.toThrow(signing);
      evidence = () => Promise.resolve({ requiresSignedCommits: false });
      await expect(check(recheckedByEvidence, "recheck")).resolves.toMatchObject(cleared);
      expect(policy).toHaveBeenCalledOnce();
      expect(await stored()).toBe(false);
      await expect(start(recheckedByEvidence)).resolves.toMatchObject({ spawned: true });

      await retain(true);
      const recheckedByRule = await p.create("regular", "topic");
      ordinary = false;
      await expect(check(recheckedByRule, "recheck")).resolves.toMatchObject(cleared);
      expect(policy).toHaveBeenCalledOnce();
      expect(await stored()).toBe(false);
      await expect(start(recheckedByRule)).resolves.toMatchObject({ spawned: true });

      await retain(true);
      for (const undecided of [
        () => Promise.resolve(null),
        () => Promise.reject(policyDeadline()),
      ]) {
        const task = await p.create("regular", "topic");
        evidence = undecided;
        await expect(check(task, "recheck")).rejects.toThrow(signing);
        expect(await stored()).toBe(true);
        await expect(start(task)).rejects.toThrow(signing);
        expect(await p.effectsOf(task)).toEqual([]);
      }

      // Retained false, a rule since added.
      await retain(false);
      const added = await p.create("regular", "topic");
      ordinary = true;
      await expect(check(added)).rejects.toThrow(signing);
      expect(await stored()).toBe(false);
      ordinary = policyDeadline();
      evidence = () => Promise.reject(policyDeadline());
      await expect(check(added, "recheck")).resolves.toEqual(
        expect.objectContaining({
          exists: true,
          requiresSignedCommits: false,
          signingRuleObserved: false,
        }),
      );
      expect(await stored()).toBe(false);
      ordinary = true;
      await expect(check(added, "recheck")).rejects.toThrow(signing);
      expect(await stored()).toBe(true);
      await expect(start(added)).rejects.toThrow(signing);
      expect(await p.effectsOf(added)).toEqual([]);
      expect(lookup).toHaveBeenCalled();
    } finally {
      rules.mockRestore();
      lookup.mockRestore();
      combined.mockRestore();
      policy.mockRestore();
      vi.mocked(checkPinnedFirstStartBranch).mockReset();
      vi.unstubAllEnvs();
      await destroyTestDatabase(pglite);
    }
  });
});
