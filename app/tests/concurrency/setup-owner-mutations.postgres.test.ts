import { LockContentionBusyError } from "@/server/db/lock-contention-busy";
import { mockFixtureGitStart } from "../helpers/verified-git-execution";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { fullGitShaSchema } from "@/server/db/json-types";
import { resolvePreparedNewAgentExecutionTarget } from "@/server/engine/agent-execution-repo";
import { readProjectDefaultExecutionRepository } from "@/server/git/task-repository";
import {
  attachTestRemote,
  insertPendingEffect,
  seedWorkingAgentsWithLifecycle,
  loadBaselineLifecycleEvent,
  contentionRetryTime,
} from "../helpers/postgres-task-state";
import { taskRouter } from "@/server/trpc/routers/task";
import { setDefaultProjectRemote, retireProjectRemote } from "@/server/git/project-remotes";
import { startRoutedTask } from "@/server/engine/routed-task-start";
import { claimEffects } from "@/server/task-state/effects/claim";
import { drizzle } from "drizzle-orm/node-postgres";
import { resolveTaskState } from "@/server/task-state/resolve";
import { InvalidTaskStateProjectionError } from "@/lib/task-state/dashboard";
import { and, count, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import {
  accountIntegrationProjects,
  accountIntegrations,
  agents,
  appRelations,
  externalFailureBlockedWork,
  externalFailureCauses,
  pendingAgentInputs,
  projects,
  projectBranchRules,
  projectGitRemotes,
  projectTaskCardCounters,
  runtimes,
  secrets,
  taskCardChanges,
  taskEffects,
  taskStates,
  tasks,
  workflows,
} from "@/server/db/schema";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { flushBackgroundWork } from "@/server/engine/background";
import { executeCanonicalFirstStart } from "@/server/task-state/seams/first-start";
import {
  commitSetupTaskEdit,
  type SetupTaskMutationHooks,
} from "@/server/task-state/setup-owner-mutation";
import { scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import {
  barrier,
  createPostgresTestEnv,
  instrumentPostgresPool,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import {
  scaffoldVerifiedGitTask,
  seedPinnedGithubCredential,
} from "../helpers/verified-git-execution";
import { seedTestGitPat } from "../helpers/secrets";
import { expectRowLockWait } from "../helpers/postgres-lock-probes";
import {
  acceptRuntimeCommand,
  checkedSpyOn,
  runSendBoundary,
} from "../helpers/runtime-command-mocks";
import { lockAccountDeletionAuthority } from "@/server/db/account-deletion-authority";
import {
  HOST_RUNTIME_CAPABILITIES,
  PINNED_START_BRANCH_CHECK_CAPABILITY,
  REPOSITORY_BOUND_BRANCHES_CAPABILITY,
  type RuntimeCommandBody,
} from "@/server/runtime/protocol";
import { runtimeRepositoryDemandSql } from "@/server/runtime/repository-reach";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { ensureExternalEffectsRegistered } from "@/server/task-state/effects/external";
import {
  externalCauseGate,
  externalFailureReport,
  recordExternalFailure,
  repositoryScopeKey,
} from "@/server/external-failure";
import { GitProviderError } from "@/server/git/errors";

interface RaceFixture {
  task: typeof tasks.$inferSelect;
  coordinator: typeof agents.$inferSelect;
  projectId: string;
  coordinatorRoleId: string;
  runtimeId: string;
}

// Signing rules and branch lookup have separate immutable-identity capabilities.
const legacyBranchHostCapabilities = [...HOST_RUNTIME_CAPABILITIES];
const boundBranchHostCapabilities = [
  ...legacyBranchHostCapabilities,
  "repository-bound-reads-v1",
  REPOSITORY_BOUND_BRANCHES_CAPABILITY,
];

describePostgres("setup task owner mutation authority", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "setup_owner_mutations", schema: { kind: "app" } });
    seeder = await env.session("setup-owner-seeder");
  }, 180_000);

  afterAll(async () => {
    await flushBackgroundWork();
    await env.destroy();
  });

  async function seedRaceFixture(
    label: string,
    workspace: "code" | "answer" = "code",
  ): Promise<RaceFixture> {
    const scaffold = await scaffoldVerifiedGitTask(seeder.db, {
      withWorker: false,
      taskStatus: "created",
      coordinatorState: "unknown",
      taskSlug: `${label}-${crypto.randomUUID().slice(0, 8)}`,
    });
    const runtime = await createTestRuntime(seeder.db, {
      accountId: scaffold.accountId,
    });
    if (workspace === "answer") {
      await updateTaskPolicy(seeder.db, scaffold.taskId, { deliveryCode: "not_required" });
      await seeder.db
        .update(agents)
        .set({ executionRepo: { kind: "scratch", projectId: scaffold.projectId, readOnly: false } })
        .where(eq(agents.id, scaffold.coordinator.id));
    }
    // Keep queue ownership in the first-start fixture.

    const [task] = await seeder.db.select().from(tasks).where(eq(tasks.id, scaffold.taskId));
    const [coordinator] = await seeder.db
      .select()
      .from(agents)
      .where(eq(agents.id, scaffold.coordinator.id));
    if (!task || !coordinator) throw new Error("setup race fixture is incomplete");
    return {
      task,
      coordinator,
      projectId: scaffold.projectId,
      coordinatorRoleId: scaffold.coordinatorRoleId,
      runtimeId: runtime.runtimeId,
    };
  }

  it("resolves root and locked action state identically and distinguishes missing projections", async () => {
    const fixture = await seedRaceFixture("joined-resolve");
    const pool = env.pool(1);
    const trace = instrumentPostgresPool(pool);
    const reader = drizzle({ client: pool, relations: appRelations });
    trace.start();
    const root = await resolveTaskState(reader, fixture.task.id);
    trace.stop();
    expect(trace.queries).toHaveLength(1);
    expect(trace.checkouts).toHaveLength(1);
    expect(root).not.toBeNull();
    expect(await seeder.db.transaction((tx) => resolveTaskState(tx, fixture.task.id))).toEqual(
      root,
    );
    expect(
      await seeder.db.transaction((tx) =>
        resolveTaskState(tx, fixture.task.id, { lockRows: false }),
      ),
    ).toEqual(root);
    expect(await resolveTaskState(seeder.db, `missing-${ulid()}`)).toBeNull();
    await seeder.db.delete(taskStates).where(eq(taskStates.taskId, fixture.task.id));
    await expect(resolveTaskState(seeder.db, fixture.task.id)).rejects.toThrow(
      InvalidTaskStateProjectionError,
    );
  });

  function startTask(
    session: PostgresSession,
    fixture: RaceFixture,
    hooks: NonNullable<Parameters<typeof executeCanonicalFirstStart>[1]["hooks"]> = {},
  ) {
    return executeCanonicalFirstStart(session.db, {
      task: fixture.task,
      coordinatorRoleId: fixture.coordinatorRoleId,
      runtimeId: fixture.runtimeId,
      spawnConfig: { type: "claude", model: "opus" },
      autoResumeOnQuota: false,
      action: { commandId: `setup-race-start-${crypto.randomUUID()}` },
      ingress: "browser",
      existingAgent: fixture.coordinator,
      hooks,
    });
  }

  it("limits a scheduled start's wait while it completes a session without a repository record", async () => {
    const scaffold = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskStatus: "created",
      coordinatorState: "unknown",
      repository: false,
    });
    const { runtimeId } = await createTestRuntime(seeder.db, { accountId: scaffold.accountId });
    const [coordinator] = await seeder.db
      .update(agents)
      .set({ executionRepo: null, executionProjectId: null })
      .where(eq(agents.id, scaffold.coordinator.id))
      .returning();
    const task = await saved(scaffold.taskId);
    const start = (session: PostgresSession) =>
      executeCanonicalFirstStart(session.db, {
        task,
        coordinatorRoleId: scaffold.coordinatorRoleId,
        runtimeId,
        spawnConfig: { type: "claude", model: "opus" },
        autoResumeOnQuota: false,
        action: { commandId: `legacy-session-start-${crypto.randomUUID()}` },
        ingress: "scheduler",
        existingAgent: coordinator,
      });
    const holder = await env.session("legacy session holder");
    const starter = await env.session("legacy session starter");
    await holder.query("begin");
    await holder.query("select id from tasks where id=$1 for update", [task.id]);
    try {
      await expect(start(starter)).rejects.toBeInstanceOf(LockContentionBusyError);
    } finally {
      await holder.query("rollback");
    }
    expect((await start(starter)).agentId).toBe(scaffold.coordinator.id);
    const [completed] = await seeder.db
      .select()
      .from(agents)
      .where(eq(agents.id, scaffold.coordinator.id));
    expect(completed?.executionRepo).toEqual({
      kind: "scratch",
      projectId: scaffold.projectId,
      readOnly: false,
    });
    await flushBackgroundWork();
  });

  async function saved(id: string) {
    const [row] = await seeder.db.select().from(tasks).where(eq(tasks.id, id));
    if (!row) throw new Error("task missing");
    return row;
  }

  it("pins concurrent creates at their project lock and replays the original draft after retirement", async () => {
    const fixture = await scaffoldTask(seeder.db, { taskStatus: "created", repository: false });
    const { projectId, userId, workflowId } = fixture;
    const origin = await attachTestRemote(seeder, fixture);
    const second = await attachTestRemote(seeder, fixture, "other", "release/stable");
    await seedPinnedGithubCredential(seeder.db, fixture.accountId, [origin, second]);
    const browser = (session: PostgresSession) =>
      taskRouter.createCaller({
        db: session.db,
        session: { user: { id: userId }, session: {} },
      } as never);
    const caller = browser(seeder);
    const input = { projectId, workflowId, brief: "Pin repository" };
    const before = await caller.createQuick(input);
    const a = await env.session("first browser"),
      b = await env.session("second browser");
    await seeder.db
      .transaction(async (tx) => {
        await setDefaultProjectRemote(tx, second);
        const left = browser(a).createQuick(input);
        const right = browser(b).create({
          projectId,
          title: "Parallel",
          content: "Pin",
          slug: "parallel",
        });
        const both = Promise.all([left, right]);
        await Promise.all(
          [a, b].map(async (actor) => {
            expect(await env.waitUntilBlocked(actor, { operation: both })).toContain(seeder.pid);
          }),
        );
        return { both };
      })
      .then(async ({ both }) => {
        for (const row of await both)
          expect(await saved(row.id)).toMatchObject({
            remoteId: second.id,
            baseBranch: "release/stable",
          });
      });
    expect(await saved(before.id)).toMatchObject({ remoteId: origin.id, baseBranch: "trunk" });
    const draft = {
      ...input,
      draftId: crypto.randomUUID(),
      remoteId: origin.id,
      baseBranch: "feature/same",
    };
    const pinned = await caller.createQuick(draft);
    const other = await caller.createQuick({
      ...input,
      remoteId: second.id,
      baseBranch: draft.baseBranch,
    });
    expect(await saved(other.id)).toMatchObject({
      remoteId: second.id,
      baseBranch: draft.baseBranch,
    });
    const clone = await caller.duplicate({ projectId, sourceTaskId: pinned.id });
    expect(await saved(clone.id)).toMatchObject({
      remoteId: origin.id,
      baseBranch: draft.baseBranch,
    });
    await seeder.db.transaction((tx) => retireProjectRemote(tx, origin, "retiring"));
    await expect(
      caller.duplicate({ projectId, sourceTaskId: pinned.id, commandId: ulid() }),
    ).rejects.toThrow("unavailable");
    await seeder.db.transaction((tx) => retireProjectRemote(tx, origin, "retired"));
    expect((await caller.createQuick(draft)).id).toBe(pinned.id);
    await expect(caller.createQuick({ ...draft, remoteId: second.id })).rejects.toThrow(
      "different payload",
    );
    await expect(caller.createQuick({ ...input, remoteId: origin.id })).rejects.toThrow(
      "unavailable",
    );
    const foreign = await scaffoldTask(seeder.db, { taskStatus: "created", repository: false });
    await expect(
      caller.createQuick({ ...input, remoteId: (await attachTestRemote(seeder, foreign)).id }),
    ).rejects.toThrow("unavailable");
  });

  it("drops PR Other and local goal checkout authority on standalone clones", async () => {
    const fixture = await scaffoldTask(seeder.db, { taskStatus: "created", repository: false });
    const { projectId, userId, workflowId } = fixture;
    const caller = taskRouter.createCaller({
      db: seeder.db,
      session: { user: { id: userId }, session: {} },
    } as never);
    const common = {
      projectId,
      workflowId,
      createdBy: userId,
      content: "Work",
      title: "Work",
      slug: "target",
    };
    async function duplicateChild(number: number, remoteId: string | null) {
      const child = await createTaskWithLifecycle(seeder.db, {
        task: withTaskExecutionPolicy({
          ...common,
          id: ulid(),
          number,
          goalTaskId: fixture.taskId,
          parentTaskId: fixture.taskId,
          remoteId,
          baseBranch: "local/only",
        }),
        commandId: ulid(),
        receipt: { scope: "task", scopeId: fixture.taskId },
        ingress: "mcp_agent",
      });
      return caller.duplicate({ projectId, sourceTaskId: child });
    }
    await seeder.query("UPDATE tasks SET kind='goal',base_branch='main' WHERE id=$1", [
      fixture.taskId,
    ]);
    await expect(duplicateChild(199, null)).rejects.toThrow(
      "Task repository or base branch is unavailable",
    );
    expect(
      await seeder.query("SELECT id FROM tasks WHERE project_id=$1 AND number=199", [projectId]),
    ).toEqual([]);

    await attachTestRemote(seeder, fixture);
    const remote = await attachTestRemote(seeder, fixture, "other", "ordinary/base");
    const pr = await createTaskWithLifecycle(seeder.db, {
      task: withTaskExecutionPolicy({
        ...common,
        id: ulid(),
        number: 200,
        deliveryCode: "not_required",
        codeTarget: {
          kind: "trigger_pr_head" as const,
          branch: "pr/head",
          initialHeadSha: fullGitShaSchema.parse("a".repeat(40)),
          baseBranch: "pr/base",
          repository: {
            provider: remote.gitProvider,
            forgeRepoId: remote.forgeRepoId,
            repoUrl: remote.repoUrl,
          },
        },
      }),
      commandId: ulid(),
      receipt: { scope: "project", scopeId: projectId },
      ingress: "integration",
    });
    expect(await saved(pr)).toMatchObject({
      remoteId: remote.id,
      baseBranch: "pr/base",
      deliveryCode: "not_required",
    });
    const scratch = await caller.duplicate({ projectId, sourceTaskId: pr });
    expect(await saved(scratch.id)).toMatchObject({
      remoteId: null,
      baseBranch: null,
      codeTarget: null,
    });
    await seeder.query("UPDATE tasks SET remote_id=$2 WHERE id=$1", [fixture.taskId, remote.id]);
    const clone = await duplicateChild(201, remote.id);
    expect(await saved(clone.id)).toMatchObject({
      remoteId: remote.id,
      baseBranch: "ordinary/base",
      goalTaskId: null,
      parentTaskId: null,
    });
  });

  it("saves Type and repository together with a locked card revision", async () => {
    const fixture = await scaffoldTask(seeder.db, { taskStatus: "created", repository: false });
    const { projectId, userId, workflowId } = fixture;
    const origin = await attachTestRemote(seeder, fixture);
    const second = await attachTestRemote(seeder, fixture, "other", "v2/main");
    await seedPinnedGithubCredential(seeder.db, fixture.accountId, [origin, second]);
    const caller = taskRouter.createCaller({
      db: seeder.db,
      session: { user: { id: userId }, session: {} },
    } as never);
    const row = await caller.createQuick({
      projectId,
      workflowId,
      brief: "Setup",
      deliverable: "answer",
    });
    const key = { projectId, taskId: row.id };
    const edit = async () => ({
      ...key,
      expectedCardChangeSeq: (await saved(row.id)).cardChangeSeq ?? 0,
    });
    const initial = await edit();
    await caller.setTaskKind({
      ...initial,
      kind: "regular",
      workflowId,
      deliverable: "code",
      baseBranch: "a/b",
    });
    expect(await saved(row.id)).toMatchObject({ remoteId: origin.id, baseBranch: "a/b" });
    await expect(caller.update({ ...initial, remoteId: second.id })).rejects.toThrow("reload");
    await expect(caller.update({ ...key, remoteId: second.id })).rejects.toThrow("reload");
    await caller.update({ ...(await edit()), remoteId: second.id });
    expect(await saved(row.id)).toMatchObject({ remoteId: second.id, baseBranch: "v2/main" });
    await expect(
      caller.setTaskKind({ ...initial, kind: "regular", deliverable: "answer" }),
    ).rejects.toThrow("reload");
    await caller.update({ ...(await edit()), remoteId: origin.id, baseBranch: "v2/main" });
    expect(await saved(row.id)).toMatchObject({ remoteId: origin.id, baseBranch: "v2/main" });
    await caller.update({ ...(await edit()), deliverable: "answer" });
    expect(await saved(row.id)).toMatchObject({ remoteId: null, baseBranch: null });
    await caller.update({ ...(await edit()), deliverable: "code" });
    expect(await saved(row.id)).toMatchObject({ remoteId: origin.id, baseBranch: "trunk" });
    const stale = await edit();
    const editor = await env.session("editor behind routing claim");
    await seeder.query("BEGIN");
    let pending: ReturnType<typeof commitSetupTaskEdit>;
    try {
      await seeder.query("UPDATE tasks SET auto_start_requested_at=now() WHERE id=$1", [row.id]);
      pending = commitSetupTaskEdit(editor.db, {
        ...stale,
        remoteId: second.id,
      });
      expect(await env.waitUntilBlocked(editor, { operation: pending })).toContain(seeder.pid);
    } finally {
      await seeder.query("COMMIT");
    }
    await expect(pending).rejects.toThrow("fixed");
    const { runtimeId } = await createTestRuntime(seeder.db, { accountId: fixture.accountId });
    await connectTestRuntime(seeder.db, runtimeId, { localReady: false });
    await seeder.query("UPDATE tasks SET source='schedule', runtime_id=$2 WHERE id=$1", [
      row.id,
      runtimeId,
    ]);
    await seeder.db.transaction((tx) => setDefaultProjectRemote(tx, second));
    await expect(caller.update({ ...(await edit()), remoteId: second.id })).rejects.toThrow(
      "fixed",
    );
    expect(await startRoutedTask(seeder.db, row.id)).toBe("waiting");
    expect(await saved(row.id)).toMatchObject({
      remoteId: origin.id,
      baseBranch: "trunk",
    });
    expect((await saved(row.id)).autoStartRequestedAt).toBeInstanceOf(Date);
    const lifecycleEventId = await loadBaselineLifecycleEvent(seeder, row.id);
    const owners = await seedWorkingAgentsWithLifecycle(seeder, {
      taskId: row.id,
      runtimeId,
      roleId: fixture.coordinatorRoleId,
      count: 2,
      pidBase: 200,
      namePrefix: "waiting",
    });
    const ids = [];
    for (const [index, kind] of (
      ["runtime_spawn", "runtime_wake", "base_branch_provision"] as const
    ).entries()) {
      const owner = owners[index];
      const id = await insertPendingEffect(seeder, {
        kind,
        target: kind,
        taskId: row.id,
        lifecycleEventId,
        runtimeId,
        agentId: owner && String(owner.id),
        executionGeneration: owner?.executionGeneration,
      });
      if (kind === "base_branch_provision") {
        await seeder.db
          .update(taskEffects)
          .set({
            payload: {
              projectId,
              branch: "trunk",
              defaultBranch: origin.defaultBranch,
              repoUrl: origin.repoUrl,
              bound: {
                remoteId: origin.id,
                repositoryOwner: {
                  provider: "github",
                  forgeOrigin: origin.origin,
                  repositoryId: origin.forgeRepoId,
                },
                intentEventId: lifecycleEventId,
              },
            },
          })
          .where(eq(taskEffects.id, id));
      }
      ids.push(id);
    }
    expect(await claimEffects(seeder.db, { effectIds: ids, limit: 3 })).toEqual([]);
    expect(
      await seeder.query(
        "SELECT count(*)::int AS pending FROM task_effects WHERE id IN ($1,$2,$3) AND state='pending' AND attempts=0",
        ids,
      ),
    ).toEqual([{ pending: 3 }]);
  });

  it.each(["code", "answer", "branch"] as const)(
    "rejects a stale start after a %s edit",
    async (change) => {
      await mockFixtureGitStart();
      const f = await seedConvertedStart("main", undefined, false, true);
      if (change === "code")
        await updateTaskPolicy(seeder.db, f.task.id, { deliveryCode: "not_required" });
      const starter = await env.session("stale " + change);
      const task = await saved(f.task.id);
      await expect(
        startConverted(
          starter,
          { ...f, task },
          {
            hooks: {
              afterPromptPreparation: async () => {
                await commitSetupTaskEdit(seeder.db, {
                  projectId: task.projectId,
                  taskId: task.id,
                  expectedCardChangeSeq: task.cardChangeSeq ?? undefined,
                  ...(change === "branch"
                    ? { baseBranch: "different/base" }
                    : { deliverable: change }),
                });
              },
            },
          },
        ),
      ).rejects.toThrow("repository or product changed");
      expect((await resolveTaskState(seeder.db, task.id))?.phase).toBe("setup");
    },
  );

  async function seedConvertedStart(
    secondBase = "other/main",
    kind?: "goal",
    selected = false,
    combined = false,
  ) {
    const { registerStubRuntimeSocket } = await import("@/server/runtime/connection");
    const f = await scaffoldTask(seeder.db, {
      taskStatus: "created",
      withWorker: false,
      repository: false,
    });
    const a = await attachTestRemote(seeder, f, "origin", "main");
    const b = await attachTestRemote(seeder, f, "other", secondBase);
    const credential = selected
      ? await seedTestGitPat(seeder.db, {
          accountId: f.accountId,
          gitProvider: "github",
          origin: "https://github.com",
          projectIds: [f.projectId],
          repositories: [a, b],
        })
      : await seedPinnedGithubCredential(seeder.db, f.accountId, [a, b]);
    const { runtimeId } = await createTestRuntime(seeder.db, { accountId: f.accountId });
    const capabilities = combined
      ? [...boundBranchHostCapabilities, PINNED_START_BRANCH_CHECK_CAPABILITY]
      : boundBranchHostCapabilities;
    await seeder.db.update(runtimes).set({ capabilities }).where(eq(runtimes.id, runtimeId));
    const session = registerStubRuntimeSocket(runtimeId, capabilities);
    await connectTestRuntime(seeder.db, runtimeId, { session });
    if (kind === "goal")
      await seeder.db
        .update(workflows)
        .set({ isGoalWorkflow: true })
        .where(eq(workflows.id, f.workflowId));
    const caller = taskRouter.createCaller({
      db: seeder.db,
      session: { user: { id: f.userId }, session: {} },
    } as never);
    const created = await caller.createQuick({
      projectId: f.projectId,
      workflowId: f.workflowId,
      brief: "Pin this work",
      deliverable: "code",
      kind,
    });
    const task = await saved(created.id);
    expect(task).toMatchObject({ remoteId: a.id, baseBranch: "main" });
    return { f, a, b, task, runtimeId, credential };
  }

  /** Start a goal on repository B whose missing base branch the user agreed to create. */
  async function authorizeGoalBase(fixture: ConvertedStart, branch: string) {
    const { f, b, task } = fixture;
    if (!b.forgeRepoId) throw new Error("Missing selected repository identity");
    const selectedOwner = {
      provider: "github",
      forgeOrigin: b.origin,
      repositoryId: b.forgeRepoId,
    } as const;
    const setup = { projectId: f.projectId, taskId: task.id };
    await commitSetupTaskEdit(seeder.db, {
      ...setup,
      remoteId: b.id,
      baseBranch: branch,
      expectedCardChangeSeq: task.cardChangeSeq ?? undefined,
    });
    const goal = await saved(task.id);
    await commitSetupTaskEdit(seeder.db, setup, {
      goalBaseProvision: {
        actor: { userId: f.userId },
        request: {
          kind: "create_if_missing",
          expectedCardChangeSeq: goal.cardChangeSeq,
          branch,
          repositoryOwner: selectedOwner,
          sourceRef: "main",
        },
      },
    });
    const committed = new Error("test stopped after committed first start");
    await expect(
      startConverted(
        seeder,
        { ...fixture, task: goal },
        {
          onCommittedFirstStart: () => {
            throw committed;
          },
        },
      ),
    ).rejects.toBe(committed);
    const [effect] = await seeder.db
      .select()
      .from(taskEffects)
      .where(
        and(eq(taskEffects.taskId, task.id), eq(taskEffects.effectKind, "base_branch_provision")),
      );
    if (!effect) throw new Error("Missing authorized branch effect");
    return { effect, selectedOwner };
  }

  it("creates a missing base branch once after its signing rule stops being busy", async () => {
    const { resetRuntimeConnectionsForTests } = await import("@/server/runtime/connection");
    const commands = await import("@/server/runtime/commands");
    const sent: string[] = [];
    const send = checkedSpyOn(commands, "sendRuntimeCommand").mockImplementation(
      async (...args) => {
        const ack = await acceptRuntimeCommand(...args);
        const [, command] = args;
        if (command.type !== "ProviderOp") return ack;
        const { op } = command;
        sent.push(op.type);
        const value =
          op.type === "branch_rules"
            ? { requiresSignedCommits: false }
            : op.type === "checkBranch"
              ? { exists: false }
              : op.type === "pushBranch"
                ? { branchName: op.branchName, tipSha: "a".repeat(40) }
                : null;
        if (!value) throw new Error(`Unexpected branch operation: ${op.type}`);
        return { ...ack, result: { ok: true, value } };
      },
    );
    const worker = await env.session("base branch worker");
    const holder = await env.session("signing rule holder");
    try {
      const fixture = await seedConvertedStart("main", "goal");
      const { f, b, task } = fixture;
      const branch = "goal/delivery";
      const { effect } = await authorizeGoalBase(fixture, branch);
      const progress = async () => {
        const rows = await seeder.db
          .select({ state: taskEffects.state, attempts: taskEffects.retryAttempts })
          .from(taskEffects)
          .where(eq(taskEffects.id, effect.id));
        return rows[0];
      };
      await seeder.db.insert(projectBranchRules).values({
        remoteId: b.id,
        projectId: f.projectId,
        repoUrl: b.repoUrl,
        gitProvider: "github",
        branch,
        checkedAt: new Date(0),
      });
      const sweep = {
        lane: "db",
        effectIds: [effect.id],
        kinds: ["base_branch_provision"],
        limit: 1,
      } as const;
      await holder.query("begin");
      await holder.query(
        "select remote_id from project_branch_rules where remote_id=$1 for update",
        [b.id],
      );
      // Only the creation's own lock timeout can end this wait.
      expect(await runEffectSweep(worker.db, sweep)).toMatchObject({ claimed: 1, failed: 0 });
      expect(await progress()).toEqual({ state: "pending", attempts: 0 });
      expect(sent).not.toContain("pushBranch");
      expect((await resolveTaskState(seeder.db, task.id))?.phase).not.toBe("setup");
      await holder.query("rollback");

      const now = await contentionRetryTime(seeder, effect.id);
      expect(await runEffectSweep(worker.db, { ...sweep, now })).toMatchObject({ claimed: 1 });
      expect(await progress()).toMatchObject({ state: "succeeded" });
      expect(sent.filter((type) => type === "pushBranch")).toHaveLength(1);
    } finally {
      await holder.query("rollback");
      await flushBackgroundWork();
      send.mockRestore();
      resetRuntimeConnectionsForTests();
      await Promise.all([worker.end(), holder.end()]);
    }
  });

  it("holds bound branch work for a capable host and records only the selected remote's failure", async () => {
    const { registerStubRuntimeSocket, resetRuntimeConnectionsForTests } =
      await import("@/server/runtime/connection");
    const commands = await import("@/server/runtime/commands");
    const sent = vi.fn<(runtimeId: string, command: RuntimeCommandBody) => void>();
    const send = checkedSpyOn(commands, "sendRuntimeCommand").mockImplementation(
      async (...args) => {
        const [runtimeId, command] = args;
        if (command.type !== "ProviderOp") return acceptRuntimeCommand(...args);
        await runSendBoundary(args, () => {
          sent(runtimeId, command);
        });
        const ack = await acceptRuntimeCommand(runtimeId, command);
        if (command.op.type === "branch_rules")
          return { ...ack, result: { ok: true, value: { requiresSignedCommits: false } } };
        if (command.op.type === "checkBranch")
          return {
            ...ack,
            result: {
              ok: false,
              error: { class: "forbidden", message: "Selected repository denied", httpStatus: 403 },
            },
          };
        throw new Error(`Unexpected branch operation: ${command.op.type}`);
      },
    );
    try {
      const fixture = await seedConvertedStart("main", "goal");
      const { f, a, b, runtimeId, credential } = fixture;
      const branch = "goal/delivery";
      const { effect, selectedOwner } = await authorizeGoalBase(fixture, branch);
      expect(effect.payload).toMatchObject({
        branch,
        repoUrl: b.repoUrl,
        defaultBranch: "main",
        bound: { remoteId: b.id, repositoryOwner: selectedOwner },
      });

      const [pat] = await seeder.db
        .select({ id: secrets.id })
        .from(secrets)
        .where(eq(secrets.scopeId, credential));
      if (!pat) throw new Error("Missing fixture PAT");
      const credentialKey = `pat:${pat.id}`;
      const scopeFor = (remote: typeof a) =>
        repositoryScopeKey({
          provider: "github",
          repoUrl: remote.repoUrl,
          repoId: remote.forgeRepoId,
        });
      const workKind = "forge_branch_write:checkBranch";
      ensureExternalEffectsRegistered();
      const gate = await externalCauseGate(seeder.db, {
        accountId: f.accountId,
        system: "github",
        scopeKey: scopeFor(a),
        credentialKey,
        workKind,
      });
      const unrelated = await recordExternalFailure(
        seeder.db,
        externalFailureReport(
          gate,
          new GitProviderError("Default repository denied", 403, "forbidden"),
        ),
      );
      expect(unrelated?.blockedAt).toBeInstanceOf(Date);

      await seeder.db
        .update(runtimes)
        .set({ capabilities: legacyBranchHostCapabilities })
        .where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(seeder.db, runtimeId, {
        session: registerStubRuntimeSocket(runtimeId, legacyBranchHostCapabilities),
      });
      const { runtimeId: capableId } = await createTestRuntime(seeder.db, {
        accountId: f.accountId,
      });
      await seeder.db
        .update(runtimes)
        .set({ status: "idle", capabilities: boundBranchHostCapabilities })
        .where(eq(runtimes.id, capableId));
      const due = async (id: string) =>
        (
          await seeder.db.execute<{ due: boolean }>(
            sql`SELECT ${runtimeRepositoryDemandSql(id, undefined, "exact")} AS due`,
          )
        ).rows[0]?.due;
      expect(await due(runtimeId)).toBe(false);
      expect(await due(capableId)).toBe(true);
      const sweep = {
        lane: "db",
        effectIds: [effect.id],
        kinds: ["base_branch_provision"],
        limit: 1,
      } as const;
      expect(await claimEffects(seeder.db, sweep)).toEqual([]);
      expect(
        await seeder.db.select().from(taskEffects).where(eq(taskEffects.id, effect.id)),
      ).toMatchObject([{ state: "pending", attempts: 0 }]);
      expect(sent).not.toHaveBeenCalled();

      await connectTestRuntime(seeder.db, capableId, {
        session: registerStubRuntimeSocket(capableId, boundBranchHostCapabilities),
      });
      expect(await runEffectSweep(seeder.db, sweep)).toMatchObject({ claimed: 1 });
      expect(sent.mock.calls).toMatchObject(
        ["checkBranch"].map((type) => [
          capableId,
          {
            type: "ProviderOp",
            repoUrl: b.repoUrl,
            op: { type, branch, expectedRepositoryId: b.forgeRepoId },
          },
        ]),
      );
      const [selectedCause] = await seeder.db
        .select()
        .from(externalFailureCauses)
        .where(
          and(
            eq(externalFailureCauses.accountId, f.accountId),
            eq(externalFailureCauses.scopeKey, scopeFor(b)),
            eq(externalFailureCauses.workKind, workKind),
          ),
        );
      expect(selectedCause).toMatchObject({
        disposition: "access",
        credentialKey,
        httpStatus: 403,
      });
      expect(
        await seeder.db
          .select({ causeId: externalFailureBlockedWork.causeId })
          .from(externalFailureBlockedWork)
          .where(eq(externalFailureBlockedWork.workId, effect.id)),
      ).toEqual([{ causeId: selectedCause?.id }]);
    } finally {
      await flushBackgroundWork();
      send.mockRestore();
      resetRuntimeConnectionsForTests();
      vi.unstubAllEnvs();
    }
  });

  type ConvertedStart = Awaited<ReturnType<typeof seedConvertedStart>>;
  function startConverted(
    starter: PostgresSession,
    fixture: ConvertedStart,
    overrides: Pick<
      Parameters<typeof executeCanonicalFirstStart>[1],
      "onCommittedFirstStart" | "hooks"
    > = {},
  ) {
    return executeCanonicalFirstStart(starter.db, {
      task: fixture.task,
      runtimeId: fixture.runtimeId,
      coordinatorRoleId: fixture.f.coordinatorRoleId,
      spawnConfig: { type: "claude", model: "opus" },
      action: { commandId: crypto.randomUUID() },
      ingress: "browser",
      autoResumeOnQuota: false,
      ...overrides,
    });
  }

  it.each(["edit first", "start first"] as const)(
    "serializes a converted setup pair edit against first-start admission: %s",
    async (order) => {
      const { resetRuntimeConnectionsForTests } = await import("@/server/runtime/connection");
      const commands = await import("@/server/runtime/commands");
      const send = checkedSpyOn(commands, "sendRuntimeCommand").mockImplementation(
        async (...args) => {
          const ack = await acceptRuntimeCommand(...args);
          const command = args[1];
          if (command.type === "ProviderOp" && command.op.type === "checkStartBranch")
            return {
              ...ack,
              result: {
                ok: true,
                value: {
                  signing: { ok: true, value: { requiresSignedCommits: false } },
                  existence: { ok: true, value: { exists: true } },
                },
              },
            };
          return ack;
        },
      );
      const entered = barrier();
      const release = barrier();
      let drained: Promise<void> | undefined;
      let edited: Promise<void> | undefined;
      try {
        const fixture = await seedConvertedStart("other/main", undefined, false, true);
        const { f, a, b, task } = fixture;
        const starter = await env.session("converted setup starter");
        const editor = await env.session("converted setup editor");
        const patch = {
          projectId: f.projectId,
          taskId: task.id,
          expectedCardChangeSeq: task.cardChangeSeq ?? 0,
          remoteId: b.id,
          baseBranch: "other/main",
        };
        // Stop at the durable first-start boundary, before postlude sends.
        const committed = new Error("test stopped after committed first start");
        type Hooks = NonNullable<Parameters<typeof executeCanonicalFirstStart>[1]["hooks"]>;
        const start = (row: typeof task, hooks?: Hooks) =>
          startConverted(
            starter,
            { ...fixture, task: row },
            {
              onCommittedFirstStart: () => {
                throw committed;
              },
              hooks,
            },
          );
        const pause = async () => {
          entered.release();
          await release.wait;
        };
        const launch = start(
          task,
          order === "start first" ? { afterStateLock: pause } : { afterPromptPreparation: pause },
        );
        drained = Promise.allSettled([launch]).then(() => undefined);
        await Promise.race([
          entered.wait,
          launch.then(() => {
            throw new Error("Start finished without reaching the race seam");
          }),
        ]);
        if (order === "edit first") {
          await commitSetupTaskEdit(editor.db, patch);
          release.release();
          await expect(launch).rejects.toThrow(/repository.*changed/i);
          expect((await resolveTaskState(seeder.db, task.id))?.phase).toBe("setup");
          expect(await seeder.db.select().from(agents).where(eq(agents.taskId, task.id))).toEqual(
            [],
          );
          expect(
            await seeder.db
              .select()
              .from(taskEffects)
              .where(
                and(eq(taskEffects.taskId, task.id), eq(taskEffects.effectKind, "runtime_spawn")),
              ),
          ).toEqual([]);
          expect(
            await seeder.db
              .select()
              .from(pendingAgentInputs)
              .where(eq(pendingAgentInputs.taskId, task.id)),
          ).toEqual([]);
          await expect(start(await saved(task.id))).rejects.toBe(committed);
        } else {
          const mutation = commitSetupTaskEdit(editor.db, patch);
          edited = Promise.allSettled([mutation]).then(() => undefined);
          await expectRowLockWait(
            env,
            editor,
            starter,
            { table: "tasks", ids: [task.id] },
            { operation: mutation },
          );
          expect(await saved(task.id)).toMatchObject({ remoteId: a.id, baseBranch: "main" });
          release.release();
          await expect(launch).rejects.toBe(committed);
          await expect(mutation).rejects.toMatchObject({ reason: "not_setup" });
        }
        const winner = order === "edit first" ? b : a;
        expect(await saved(task.id)).toMatchObject({
          remoteId: winner.id,
          baseBranch: winner.defaultBranch,
        });
        const owners = await seeder.db
          .select()
          .from(agents)
          .where(and(eq(agents.taskId, task.id), eq(agents.wireName, "coordinator")));
        expect(owners).toHaveLength(1);
        expect(owners[0]?.executionRepo).toMatchObject({
          repoUrl: winner.repoUrl,
          verifiedOwner: { repositoryId: winner.forgeRepoId },
        });
        expect(
          await seeder.db
            .select()
            .from(taskEffects)
            .where(
              and(eq(taskEffects.taskId, task.id), eq(taskEffects.effectKind, "runtime_spawn")),
            ),
        ).toHaveLength(1);
        expect(
          await seeder.db
            .select()
            .from(pendingAgentInputs)
            .where(
              and(
                eq(pendingAgentInputs.taskId, task.id),
                eq(pendingAgentInputs.kind, "task_assignment"),
              ),
            ),
        ).toHaveLength(1);
      } finally {
        release.release();
        await Promise.all([drained, edited]);
        await flushBackgroundWork();
        send.mockRestore();
        resetRuntimeConnectionsForTests();
        vi.unstubAllEnvs();
      }
    },
  );

  it.each([
    "new default",
    "credential revoked",
    "send before default switch",
    "grant removed",
    "grant busy before mark",
    "key busy before send",
  ] as const)(
    "rechecks the original pin and credential at the physical spawn boundary: %s",
    async (change) => {
      const { resetRuntimeConnectionsForTests } = await import("@/server/runtime/connection");
      const commands = await import("@/server/runtime/commands");
      const readyToSend = barrier();
      const allowSend = barrier();
      const wrote = barrier();
      const allowCommit = barrier();
      const sent = vi.fn<(command: RuntimeCommandBody) => void>();
      const send = checkedSpyOn(commands, "sendRuntimeCommand").mockImplementation(
        async (...args) => {
          const command = args[1];
          if (command.type === "SpawnAgent") {
            if (!args[6]) throw new Error("Missing physical spawn fence");
            await runSendBoundary(args, () => {
              sent(command);
            });
            return acceptRuntimeCommand(args[0], command);
          }
          if (command.type === "ProviderOp" && command.op.type === "checkStartBranch") {
            await runSendBoundary(args, () => undefined);
            return {
              ...(await acceptRuntimeCommand(...args)),
              result: {
                ok: true,
                value: {
                  signing: { ok: true, value: { requiresSignedCommits: false } },
                  existence: { ok: true, value: { exists: true } },
                },
              },
            };
          }
          const ack = await acceptRuntimeCommand(...args);
          if (command.type === "ProviderOp" && command.op.type === "checkBranch")
            return { ...ack, result: { ok: true, value: { exists: true } } };
          if (command.type === "ProviderOp" && command.op.type === "branch_rules")
            return { ...ack, result: { ok: true, value: { requiresSignedCommits: false } } };
          return ack;
        },
      );
      let background: Promise<void> | undefined;
      let written: Promise<void> | undefined;
      let heldAgent: PostgresSession | undefined;
      let heldCredential: PostgresSession | undefined;
      try {
        const fixture = await seedConvertedStart(
          "main",
          undefined,
          change.startsWith("grant"),
          true,
        );
        const { f, a, b, task, credential } = fixture;
        const starter = await env.session("marked pinned spawn");
        const writer = await env.session("repository writer at physical spawn");
        const committed = new Error("test stopped after committed first start");
        await expect(
          startConverted(starter, fixture, {
            onCommittedFirstStart: () => {
              throw committed;
            },
          }),
        ).rejects.toBe(committed);
        const [effect] = await seeder.db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(and(eq(taskEffects.taskId, task.id), eq(taskEffects.effectKind, "runtime_spawn")));
        if (!effect) throw new Error("Missing first-start spawn effect");
        if (change === "grant busy before mark") {
          heldCredential = await env.session("hold the exact selected grant");
          await heldCredential.query("BEGIN");
          expect(
            await heldCredential.query(
              "SELECT project_id FROM account_integration_projects WHERE account_integration_id=$1 AND project_id=$2 FOR UPDATE",
              [credential, f.projectId],
            ),
          ).toHaveLength(1);
        }
        background = runEffectSweep(starter.db, {
          effectIds: [effect.id],
          kinds: ["runtime_spawn"],
          limit: 1,
          afterRuntimeDispatchMarked: async (marked) => {
            expect(marked).toMatchObject({ id: effect.id, attemptState: "dispatched" });
            readyToSend.release();
            await allowSend.wait;
          },
        }).then((sweep) => {
          expect(sweep.claimed).toBe(1);
        });
        if (change === "grant busy before mark") {
          await background;
          expect(sent).not.toHaveBeenCalled();
          const [current] = await seeder.db
            .select()
            .from(taskEffects)
            .where(eq(taskEffects.id, effect.id));
          expect(current).toMatchObject({ state: "pending", dispatchedAt: null });
          return;
        }
        await Promise.race([
          readyToSend.wait,
          background.then(() => {
            throw new Error("No spawn reached the physical fence");
          }),
        ]);
        if (change === "key busy before send") {
          heldCredential = await env.session("hold the exact credential key");
          await heldCredential.query("BEGIN");
          expect(
            await heldCredential.query(
              "SELECT k.id FROM account_keys k JOIN secrets s ON s.kid=k.id WHERE s.scope='account' AND s.scope_id=$1 FOR UPDATE OF k",
              [credential],
            ),
          ).toHaveLength(1);
          allowSend.release();
        } else if (change === "send before default switch") {
          const [coordinator] = await seeder.db
            .select({ id: agents.id })
            .from(agents)
            .where(and(eq(agents.taskId, task.id), eq(agents.wireName, "coordinator")));
          if (!coordinator) throw new Error("Missing first-start owner");
          heldAgent = await env.session("hold the final agent owner read");
          await heldAgent.query("BEGIN");
          await heldAgent.query("SELECT id FROM agents WHERE id=$1 FOR UPDATE", [coordinator.id]);
          allowSend.release();
          await expectRowLockWait(
            env,
            starter,
            heldAgent,
            { table: "agents", ids: [coordinator.id] },
            {
              operation: background,
            },
          );
          const write = writer.db.transaction((tx) => setDefaultProjectRemote(tx, b));
          written = Promise.allSettled([write]).then(() => undefined);
          await expectRowLockWait(
            env,
            writer,
            starter,
            { table: "projects", ids: [f.projectId] },
            {
              operation: write,
            },
          );
          expect(sent).not.toHaveBeenCalled();
          await heldAgent.query("COMMIT");
          heldAgent = undefined;
          await write;
        } else {
          const write = writer.db.transaction(async (tx) => {
            await lockAccountDeletionAuthority(tx, f.accountId, "update");
            if (change === "new default") await setDefaultProjectRemote(tx, b);
            else if (change === "grant removed") {
              await tx
                .update(accountIntegrations)
                .set({ accessRevision: sql`${accountIntegrations.accessRevision} + 1` })
                .where(eq(accountIntegrations.id, credential));
              await tx
                .delete(accountIntegrationProjects)
                .where(
                  and(
                    eq(accountIntegrationProjects.accountIntegrationId, credential),
                    eq(accountIntegrationProjects.projectId, f.projectId),
                  ),
                );
            } else {
              await tx
                .update(accountIntegrations)
                .set({
                  disabledAt: new Date(),
                  disabledReason: "revoked",
                  accessRevision: sql`${accountIntegrations.accessRevision} + 1`,
                })
                .where(eq(accountIntegrations.id, credential));
            }
            wrote.release();
            await allowCommit.wait;
          });
          written = Promise.allSettled([write]).then(() => undefined);
          await Promise.race([
            wrote.wait,
            write.then(() => {
              throw new Error("Writer settled before the commit barrier");
            }),
          ]);
          allowSend.release();
          await expectRowLockWait(
            env,
            starter,
            writer,
            { table: "accounts", ids: [f.accountId] },
            {
              operation: background,
            },
          );
          expect(sent).not.toHaveBeenCalled();
          allowCommit.release();
          await write;
        }
        await background;
        if (change === "new default" || change === "send before default switch") {
          const [current] = await seeder.db
            .select()
            .from(projectGitRemotes)
            .where(eq(projectGitRemotes.id, b.id));
          expect(current?.isDefault).toBe(true);
          expect(sent).toHaveBeenCalledTimes(1);
          expect(sent.mock.calls[0]?.[0]).toMatchObject({
            type: "SpawnAgent",
            gitConfig: {
              repoUrl: a.repoUrl,
              verifiedOwner: { repositoryId: a.forgeRepoId },
              worktree: { parentBranch: "main" },
            },
          });
        } else expect(sent).not.toHaveBeenCalled();
        expect(await saved(task.id)).toMatchObject({ remoteId: a.id, baseBranch: "main" });
      } finally {
        allowSend.release();
        allowCommit.release();
        await heldAgent?.query("ROLLBACK");
        await heldCredential?.query("ROLLBACK");
        await written;
        await background;
        await flushBackgroundWork();
        send.mockRestore();
        resetRuntimeConnectionsForTests();
        vi.unstubAllEnvs();
      }
    },
  );

  it("blocks pinned start before prompt preparation", async () => {
    const f = await seedRaceFixture("pinned");
    await seeder.query("UPDATE tasks SET base_branch=NULL WHERE id=$1", [f.task.id]);
    await expect(
      startTask(
        seeder,
        { ...f, task: await saved(f.task.id) },
        {
          afterPromptPreparation: () => {
            throw new Error("prepared");
          },
        },
      ),
    ).rejects.toThrow("Task repository or base branch is unavailable");
  });

  it("keeps historical-only projects scratch, including advisory linked checkouts", async () => {
    const fixture = await scaffoldTask(seeder.db, { taskStatus: "created", repository: false });
    const { projectId, userId, workflowId } = fixture;
    const browser = taskRouter.createCaller({
      db: seeder.db,
      session: { user: { id: userId }, session: {} },
    } as never);
    const scalar = { projectId, workflowId, brief: "Scalar draft", draftId: crypto.randomUUID() };
    const original = await browser.createQuick(scalar);
    expect(await saved(original.id)).toMatchObject({
      remoteId: null,
      baseBranch: null,
      deliveryCode: "not_required",
    });
    const remote = await attachTestRemote(seeder, fixture);
    await seedPinnedGithubCredential(seeder.db, fixture.accountId, [remote]);
    const input = { projectId, workflowId, brief: "Converted draft", draftId: crypto.randomUUID() };
    const draft = await browser.createQuick(input);
    await seeder.query("UPDATE tasks SET base_branch=NULL WHERE id=$1", [draft.id]);
    await seeder.query("UPDATE project_git_remotes SET default_branch='changed' WHERE id=$1", [
      remote.id,
    ]);
    await seeder.query("UPDATE tasks SET base_branch=$2 WHERE id=$1", [
      draft.id,
      remote.defaultBranch,
    ]);
    await seeder.db.transaction(async (tx) => {
      await retireProjectRemote(tx, remote, "retiring");
      await retireProjectRemote(tx, remote, "retired");
    });
    expect((await browser.createQuick(input)).id).toBe(draft.id);
    expect((await browser.createQuick(scalar)).id).toBe(original.id);
    await expect(browser.createQuick({ ...scalar, brief: "Changed" })).rejects.toThrow(
      "different payload",
    );
    expect(await saved(draft.id)).toMatchObject({ remoteId: remote.id, baseBranch: "trunk" });
    const fresh = { projectId, workflowId, brief: "New draft" };
    await expect(browser.createQuick({ ...fresh, deliverable: "code" })).rejects.toThrow(
      "unavailable",
    );
    const scratch = await saved((await browser.createQuick(fresh)).id);
    expect(scratch).toMatchObject({
      remoteId: null,
      baseBranch: null,
      deliveryCode: "not_required",
    });
    const linked = await scaffoldVerifiedGitTask(seeder.db, {
      accountId: fixture.accountId,
      userId,
      taskStatus: "created",
    });
    const [project] = await seeder.db
      .select({ id: projects.id, accountId: projects.accountId, slug: projects.slug })
      .from(projects)
      .where(eq(projects.id, linked.projectId));
    if (!project) throw new Error("Missing advisory project");
    expect(
      resolvePreparedNewAgentExecutionTarget({
        project,
        scopeProjectId: linked.projectId,
        linkId: "link",
        deliveryCode: scratch.deliveryCode,
        selection: await readProjectDefaultExecutionRepository(seeder.db, project),
      }).snapshot,
    ).toMatchObject({ kind: "git", projectId: linked.projectId, readOnly: true });
  });

  async function runEditFirstRace(
    kind: "edit",
    mcpRole: "manager" | "coordinator" = "manager",
  ): Promise<void> {
    await mockFixtureGitStart();
    const fixture = await seedRaceFixture(`${kind}-first`);
    const editor = await env.session(`${kind}-first-editor`);
    const starter = await env.session(`${kind}-first-starter`);
    const inside = barrier();
    const release = barrier();
    const hooks: SetupTaskMutationHooks = {
      afterEligibility: async () => {
        inside.release();
        await release.wait;
      },
    };
    const mutation = commitSetupTaskEdit(
      editor.db,
      {
        projectId: fixture.projectId,
        taskId: fixture.task.id,
        title: `${mcpRole} title committed before start`,
        content: `${mcpRole} content committed before start`,
        brief: `${mcpRole} brief committed before start`,
        requireSetup: true,
      },
      hooks,
    );
    await inside.wait;
    const start = startTask(starter, fixture);
    expect(await env.waitUntilBlocked(starter)).toContain(editor.pid);
    release.release();
    await expect(mutation).resolves.toBeTruthy();
    await expect(start).resolves.toMatchObject({ spawned: true });

    const [row] = await seeder.db.select().from(tasks).where(eq(tasks.id, fixture.task.id));
    const [state] = await seeder.db
      .select({ phase: taskStates.phase })
      .from(taskStates)
      .where(eq(taskStates.taskId, fixture.task.id));
    expect(state?.phase).toBe("plan");
    {
      expect(row).toMatchObject({
        title: `${mcpRole} title committed before start`,
        content: `${mcpRole} content committed before start`,
        brief: `${mcpRole} brief committed before start`,
      });
    }
    await flushBackgroundWork();
    await Promise.all([editor.end(), starter.end()]);
  }

  async function runStartFirstRace(
    kind: "edit",
    mcpRole: "manager" | "coordinator" = "coordinator",
  ): Promise<void> {
    await mockFixtureGitStart();
    const fixture = await seedRaceFixture(`start-first-${kind}`);
    const starter = await env.session(`start-first-${kind}-starter`);
    const editor = await env.session(`start-first-${kind}-editor`);
    const inside = barrier();
    const release = barrier();
    const start = startTask(starter, fixture, {
      afterStateLock: async () => {
        inside.release();
        await release.wait;
      },
    });
    await inside.wait;
    const mutation = commitSetupTaskEdit(editor.db, {
      projectId: fixture.projectId,
      taskId: fixture.task.id,
      title: `${mcpRole} must not write after start`,
      content: `${mcpRole} must not write after start`,
      brief: `${mcpRole} must not write after start`,
      requireSetup: true,
    });
    const rejectedMutation = expect(mutation).rejects.toMatchObject({
      name: "SetupTaskMutationRejectedError",
      reason: "not_setup",
    });
    expect(await env.waitUntilBlocked(editor)).toContain(starter.pid);
    release.release();
    await expect(start).resolves.toMatchObject({ spawned: true });
    await rejectedMutation;

    const [row] = await seeder.db.select().from(tasks).where(eq(tasks.id, fixture.task.id));
    {
      expect(row?.content).toBe(fixture.task.content);
    }
    await flushBackgroundWork();
    await Promise.all([starter.end(), editor.end()]);
  }

  it("serializes manager MCP edit first, then start", async () => {
    await runEditFirstRace("edit", "manager");
  }, 60_000);

  it("serializes start first and rejects the stale manager MCP edit", async () => {
    await runStartFirstRace("edit", "manager");
  }, 60_000);

  it("serializes coordinator MCP edit first, then start", async () => {
    await runEditFirstRace("edit", "coordinator");
  }, 60_000);

  it("serializes start first and rejects the stale coordinator MCP edit", async () => {
    await runStartFirstRace("edit", "coordinator");
  }, 60_000);

  it("refuses a collab start whose prompt predates a plan-approval opt-in, then starts in plan", async () => {
    const fixture = await seedRaceFixture("collab-start-mode", "answer");
    const [direct] = await updateTaskPolicy(seeder.db, fixture.task.id, {
      kind: "collab",
      deliveryCode: "not_required",
      resultRequirement: "optional",
      requirePlanApproval: false,
    });
    expect(direct?.executionPolicy.startMode).toBe("direct");
    const editor = await env.session("collab-start-mode-editor");
    const starter = await env.session("collab-start-mode-starter");
    const stale = { ...fixture, task: direct ?? fixture.task };
    // The member opts in after the prompt was rendered for a direct start.
    const start = startTask(starter, stale, {
      afterPromptPreparation: async () => {
        await updateTaskPolicy(editor.db, fixture.task.id, { requirePlanApproval: true });
      },
    });
    await expect(start).rejects.toThrow("Task start mode changed before first start");
    const [held] = await seeder.db
      .select({ phase: taskStates.phase })
      .from(taskStates)
      .where(eq(taskStates.taskId, fixture.task.id));
    expect(held?.phase).toBe("setup");

    const [optedIn] = await seeder.db.select().from(tasks).where(eq(tasks.id, fixture.task.id));
    expect(optedIn?.executionPolicy.startMode).toBe("plan");
    await expect(
      startTask(starter, { ...fixture, task: optedIn ?? fixture.task }),
    ).resolves.toMatchObject({ spawned: true });
    const [state] = await seeder.db
      .select({ phase: taskStates.phase })
      .from(taskStates)
      .where(eq(taskStates.taskId, fixture.task.id));
    expect(state?.phase).toBe("plan");
    const [coordinator] = await seeder.db
      .select({ promptSnapshot: agents.promptSnapshot })
      .from(agents)
      .where(eq(agents.id, fixture.coordinator.id));
    expect(coordinator?.promptSnapshot).toContain("## Plan approval");
    expect(coordinator?.promptSnapshot).not.toContain("has no plan step");
    await flushBackgroundWork();
    await Promise.all([editor.end(), starter.end()]);
  }, 60_000);

  it("rejects missing state without mutating the task or card cursor", async () => {
    const fixture = await seedRaceFixture("zero-write-missing");
    await seeder.db.delete(taskStates).where(eq(taskStates.taskId, fixture.task.id));
    const [beforeTask] = await seeder.db.select().from(tasks).where(eq(tasks.id, fixture.task.id));
    const [beforeChanges] = await seeder.db
      .select({ value: count() })
      .from(taskCardChanges)
      .where(eq(taskCardChanges.taskId, fixture.task.id));
    const [beforeCounter] = await seeder.db
      .select({ seq: projectTaskCardCounters.seq })
      .from(projectTaskCardCounters)
      .where(eq(projectTaskCardCounters.projectId, fixture.projectId));

    const attempt = commitSetupTaskEdit(seeder.db, {
      projectId: fixture.projectId,
      taskId: fixture.task.id,
      title: "must-not-write",
      content: "must-not-write",
      brief: "must-not-write",
      requireSetup: true,
    });
    await expect(attempt).rejects.toThrow(InvalidTaskStateProjectionError);

    const [afterTask] = await seeder.db.select().from(tasks).where(eq(tasks.id, fixture.task.id));
    const [afterChanges] = await seeder.db
      .select({ value: count() })
      .from(taskCardChanges)
      .where(eq(taskCardChanges.taskId, fixture.task.id));
    const [afterCounter] = await seeder.db
      .select({ seq: projectTaskCardCounters.seq })
      .from(projectTaskCardCounters)
      .where(eq(projectTaskCardCounters.projectId, fixture.projectId));
    expect(afterTask).toEqual(beforeTask);
    expect(afterChanges?.value).toBe(beforeChanges?.value);
    expect(afterCounter).toEqual(beforeCounter);
  });

  it("merges concurrent per-child effort edits of two workflows under the task lock", async () => {
    const scaffold = await scaffoldTask(seeder.db, {
      taskSlug: `child-effort-${crypto.randomUUID().slice(0, 8)}`,
    });
    await updateTaskPolicy(seeder.db, scaffold.taskId, { kind: "goal" });
    const otherWorkflowId = ulid();
    await seeder.db.insert(workflows).values({
      id: otherWorkflowId,
      projectId: scaffold.projectId,
      name: "Other",
      coordinatorRoleId: scaffold.coordinatorRoleId,
    });
    const holder = await env.session("child-effort-holder");
    const first = await env.session("child-effort-first");
    const second = await env.session("child-effort-second");
    const callerOn = (session: PostgresSession) =>
      taskOrchestrationRouter.createCaller({
        db: session.db,
        session: { user: { id: scaffold.userId }, session: {} },
      } as never);
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [scaffold.taskId]);
    const edits = [
      callerOn(first).setGoalChildValidationEffort({
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        workflowId: scaffold.workflowId,
        effort: "full",
      }),
      callerOn(second).setGoalChildValidationEffort({
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        workflowId: otherWorkflowId,
        effort: "off",
      }),
    ];
    const settled = Promise.allSettled(edits);
    try {
      await env.waitUntilBlockedBy([first, second], holder);
    } finally {
      await holder.query("COMMIT");
    }
    expect((await settled).map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
    const [row] = await env.readCommitted<{ effort: Record<string, string> }>(
      "SELECT goal_child_validation_effort AS effort FROM tasks WHERE id = $1",
      [scaffold.taskId],
    );
    expect(row?.effort).toEqual({ [scaffold.workflowId]: "full", [otherWorkflowId]: "off" });
  });

  it("rejects a closed task without changing MCP-editable fields", async () => {
    const fixture = await seedRaceFixture("closed-mcp-edit");
    await installLegacyTaskStatusPreset(seeder.db, fixture.task.id, "completed");
    const [before] = await seeder.db.select().from(tasks).where(eq(tasks.id, fixture.task.id));

    await expect(
      commitSetupTaskEdit(seeder.db, {
        projectId: fixture.projectId,
        taskId: fixture.task.id,
        title: "must-not-write",
        content: "must-not-write",
        brief: "must-not-write",
        requireSetup: true,
      }),
    ).rejects.toMatchObject({ name: "SetupTaskMutationRejectedError", reason: "not_setup" });

    const [after] = await seeder.db.select().from(tasks).where(eq(tasks.id, fixture.task.id));
    expect(after).toEqual(before);
  });
});
