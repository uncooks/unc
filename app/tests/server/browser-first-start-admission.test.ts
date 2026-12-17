import {
  REPOSITORY_BOUND_PROVISION_CAPABILITIES,
  type RuntimeCommandBody,
} from "@/server/runtime/protocol";
import { saveStableBranch } from "../helpers/remote-branch-edit";
import { acceptRuntimeCommand, checkedSpyOn } from "../helpers/runtime-command-mocks";
import * as commands from "@/server/runtime/commands";
import { registerStubRuntimeSocket } from "@/server/runtime/connection";
import { forgeChatFailureOwner } from "@/server/engine/chat-failure-stages/forge";
import { startRoutedTask } from "@/server/engine/routed-task-start";
import { refreshRemoteBranchRules } from "@/server/git/remote-branch-rules";
import { requireRemoteSelection } from "@/server/git/remote-connection";
import { taskRouter } from "@/server/trpc/routers/task";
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
import { seedProjectGitToken } from "../helpers/secrets";
import { seedSlackIntegration, seedSlackTaskChannel } from "../helpers/slack";
import { loadSlackBindingContext } from "@/server/integrations/slack/access";
import { actionCredentials } from "../helpers/action-envelope";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { and, eq } from "drizzle-orm";
import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  accountIntegrations,
  agents,
  events,
  runtimes,
  integrationOutbox,
  projects,
  remoteBranchRules,
  pendingAgentInputs,
  taskAgentResumeOwners,
  taskEffects,
  tasks,
} from "@/server/db/schema";
import { requestPendingInputDrain } from "@/server/engine/delivery";
import {
  pauseTaskExecution,
  reconcileAdmittedTaskResumeOwner,
  resumeTaskExecution,
} from "@/server/engine/task-pause";
import { executeCanonicalFirstStart } from "@/server/task-state/seams/first-start";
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
import * as branchCredentials from "@/server/git/e2e-branch-operations";
import { effectRetryClock } from "../helpers/effect-retry-clock";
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
    | typeof import("@/server/engine/runtime-pinning").checkSelectedBaseBranch
    | undefined,
  actual: undefined as
    | typeof import("@/server/engine/runtime-pinning").ensureBaseBranchAvailable
    | undefined,
}));

vi.mock("@/server/engine/runtime-pinning", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/runtime-pinning")>();
  baseBranch.actual = actual.ensureBaseBranchAvailable;
  baseBranch.actualCheck = actual.checkSelectedBaseBranch;
  return {
    ...actual,
    checkSelectedBaseBranch: vi.fn<typeof actual.checkSelectedBaseBranch>(),
    ensureBaseBranchAvailable: vi
      .spyOn(actual, "ensureBaseBranchAvailable")
      .mockResolvedValue(undefined),
  };
});
vi.mock("@/server/engine/lifecycle", { spy: true });
import {
  checkSelectedBaseBranch,
  ensureBaseBranchAvailable,
} from "@/server/engine/runtime-pinning";
import { respawnAgent } from "@/server/engine/lifecycle";

beforeEach(() => {
  vi.mocked(ensureBaseBranchAvailable).mockReset().mockResolvedValue(undefined);
  vi.mocked(respawnAgent).mockReset().mockResolvedValue(undefined);
});

async function fixture(db: Parameters<typeof scaffoldTask>[0]) {
  const s = await scaffoldTask(db, {
    taskStatus: "created",
    coordinatorState: "unknown",
    withWorker: false,
  });
  const { runtimeId } = await createTestRuntime(db, {
    accountId: s.accountId,
    availableAdapters: [{ id: "claude", name: "Claude", models: [{ efforts: [], id: "opus" }] }],
  });
  await connectTestRuntime(db, runtimeId);
  await db.update(runtimes).set({ status: "connected" }).where(eq(runtimes.id, runtimeId));
  await updateTaskPolicy(db, s.taskId, { baseBranch: "goal-release", kind: "goal" });
  await seedVerifiedGitCoordinator(db, s, {
    repoUrl: "https://github.com/o/r",
    verifiedOwner: { provider: "github", forgeOrigin: "https://github.com", repositoryId: "7" },
  });
  await seedProjectGitToken(db, {
    accountId: s.accountId,
    projectId: s.projectId,
    plaintext: "test-token",
  });
  const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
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
  it("uses the saved repository and arms only explicitly authorized goal provisioning after a default switch", async () => {
    const { db, pglite } = await createTestDatabase();
    vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
    try {
      const { s, input } = await fixture(db);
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
          projectSupportsDeliverable: () => true,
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
      vi.mocked(checkSelectedBaseBranch).mockResolvedValue({ exists: false });
      await expect(executeCanonicalFirstStart(db, regularStart)).rejects.toThrow(/does not exist/);
      expect(checkSelectedBaseBranch).toHaveBeenLastCalledWith(
        db,
        expect.objectContaining({
          baseBranch: "main",
          ref: { ...owned, remoteId: b.id },
        }),
      );
      expect(await db.select().from(taskEffects).where(eq(taskEffects.taskId, regularId))).toEqual(
        [],
      );
      vi.mocked(checkSelectedBaseBranch).mockResolvedValue({ exists: true });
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
                projectSupportsDeliverable: () => true,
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
      vi.mocked(checkSelectedBaseBranch).mockClear();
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
      expect(checkSelectedBaseBranch).not.toHaveBeenCalled();
      expect(ensureBaseBranchAvailable).not.toHaveBeenCalled();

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
    vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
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
      vi.mocked(checkSelectedBaseBranch).mockImplementation(baseBranch.actualCheck);
      const { s, input } = await fixture(db);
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
        await db.select().from(remoteBranchRules).where(eq(remoteBranchRules.remoteId, remote.id)),
      ).toMatchObject([{ branch: "main", forgeRepoId: "19", requiresSignedCommits: true }]);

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
          .from(remoteBranchRules)
          .where(
            and(
              eq(remoteBranchRules.remoteId, remote.id),
              eq(remoteBranchRules.branch, "release/v2"),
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
      expect(check).not.toHaveBeenCalled();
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
      expect(check.mock.calls).toEqual([["release/v2"], ["release/v2"]]);
      const effects = await db.select().from(taskEffects).where(eq(taskEffects.taskId, release.id));
      expect(effects.map((effect) => effect.effectKind)).toEqual(["runtime_spawn"]);
    } finally {
      rules.mockRestore();
      check.mockRestore();
      vi.mocked(checkSelectedBaseBranch).mockReset();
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
      await updateTaskPolicy(db, s.taskId, { kind: "collab" });
      input.task.kind = "collab";
      const [currentTask] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      if (!currentTask) throw new Error("task missing");
      input.task.executionPolicy = currentTask.executionPolicy;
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
      expect(ensureBaseBranchAvailable).not.toHaveBeenCalled();
      const spawn = effects.find((effect) => effect.effectKind === "runtime_spawn");
      await runEffectSweep(db, { effectIds: [spawn?.id ?? ""], limit: 1 });
      expect(ensureBaseBranchAvailable).toHaveBeenCalledWith(
        expect.objectContaining({ defaultBranch: "main" }),
        "goal-release",
        { provisionIfMissing: true, taskId: s.taskId, actor: { userId: s.userId } },
        db,
      );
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
          ...(await actionCredentials(db, s.taskId, "start_task")),
        };
        vi.mocked(ensureBaseBranchAvailable).mockImplementation(async () => {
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
        await begun.promise;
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
      vi.mocked(ensureBaseBranchAvailable).mockRejectedValue(new Error("token rejected"));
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
        vi.mocked(ensureBaseBranchAvailable).mockRejectedValueOnce(error());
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
        expect(ensureBaseBranchAvailable).toHaveBeenCalledTimes(2);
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
    const branchRules = vi
      .spyOn(RuntimeGitProvider.prototype, "branchRules")
      .mockResolvedValue({ requiresSignedCommits: false });
    const error = new GitProviderError("provider transport failed", null, "ambiguous");
    const pushBranch = vi
      .spyOn(RuntimeGitProvider.prototype, "pushBranch")
      .mockRejectedValue(error);
    try {
      if (!baseBranch.actual) throw new Error("Real branch provision implementation missing");
      vi.mocked(ensureBaseBranchAvailable).mockImplementation(baseBranch.actual);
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
        baseShaOrRef: "main",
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
      vi.mocked(ensureBaseBranchAvailable).mockRejectedValue(
        new GitProviderError("GitLab API error: 401 Unauthorized", 401, "unauthorized"),
      );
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
      expect(ensureBaseBranchAvailable).toHaveBeenCalledTimes(1);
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
          expect(ensureBaseBranchAvailable).toHaveBeenCalledTimes(1);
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
          .update(projects)
          .set({ defaultBranch: "release" })
          .where(eq(projects.id, s.projectId));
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
          expect(ensureBaseBranchAvailable).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ defaultBranch: "main" }),
            "goal-release",
            expect.anything(),
            db,
          );
          expect(respawnAgent).toHaveBeenCalledTimes(1);
        } else {
          await expect(requestBrowserAgentRespawn(db, manual)).rejects.toThrow(
            FIRST_START_PROVISION_UNVERIFIED,
          );
          expect(ensureBaseBranchAvailable).not.toHaveBeenCalled();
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
      expect(ensureBaseBranchAvailable).not.toHaveBeenCalled();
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
      vi.mocked(ensureBaseBranchAvailable).mockImplementationOnce(async () => {
        await pauseTaskExecution(db, {
          taskId: s.taskId,
          userId: s.userId,
          commandId: `pause:${spawn.id}`,
        });
        [afterPause] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
        throw new GitProviderError("GitLab API error: 401 Unauthorized", 401, "unauthorized");
      });
      await runEffectSweep(db, { effectIds: [spawn.id], limit: 1 });
      expect(ensureBaseBranchAvailable).toHaveBeenCalledTimes(1);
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
      expect(ensureBaseBranchAvailable).toHaveBeenCalledTimes(1);
      await expectFencedWithoutReplacement(db, s);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

import { installTestCodeTarget } from "../helpers/code-target";

it.each(["startTask", "spawnCoordinator"] as const)(
  "browser %s refuses a mismatched target before lifecycle writes",
  async (procedure) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, input } = await fixture(db);
      await installTestCodeTarget(db, s.taskId, { remoteHeadSha: null });
      const [targetRow] = await db
        .select({ codeTarget: tasks.codeTarget })
        .from(tasks)
        .where(eq(tasks.id, s.taskId));
      if (!targetRow?.codeTarget) throw new Error("missing target");
      await db
        .update(tasks)
        .set({
          codeTarget: {
            ...targetRow.codeTarget,
            repository: {
              ...targetRow.codeTarget.repository,
              repoUrl: "https://github.com/o/mismatched.git",
            },
          },
        })
        .where(eq(tasks.id, s.taskId));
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
        ...(await actionCredentials(db, s.taskId, "start_task")),
      };
      const before = await db.select().from(events);
      await expect(
        procedure === "startTask" ? caller.startTask(command) : caller.spawnCoordinator(command),
      ).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: expect.stringContaining("does not match") as string,
      });
      expect(await db.select().from(events)).toEqual(before);
      expect(await db.select().from(taskEffects)).toEqual([]);
      expect(ensureBaseBranchAvailable).not.toHaveBeenCalled();
      expect(respawnAgent).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);
