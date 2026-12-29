import { taskLinkMetadata } from "@/server/git/task-repository-metadata";
import { appRouter } from "@/server/trpc/router";
import { pinConvertedTask } from "../helpers/converted-task";
import { observeTestDatabase } from "../helpers/db";
import { readRoutingTaskSnapshot } from "@/server/integrations/routing/task-snapshot";
import { TOOLCHAINS_PREPARING_MAX } from "@/server/runtime/toolchains-install-status";
import { runtimeRouter } from "@/server/trpc/routers/runtime";
import { taskRouter } from "@/server/trpc/routers/task";
import { SHARED_POLICY_ATTEMPTS, useFakeContentionClock } from "../helpers/contention-clock";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import { completeEffect, killEffect } from "@/server/task-state/effects/lease";
import { settleEffectOwnerMutation } from "@/server/task-state/effects/settlement";
import * as entityPublication from "@/server/task-state/entity-publication";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import type { TestDb } from "../helpers/db";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { handleConversationBranchRollover } from "@/server/engine/results/conversation-branch-rollover";
import { ROLLOVER_REPOSITORY_ERROR } from "@/server/engine/results/conversation-branch-rollover-query";
import {
  applyTaskOwnerMutations,
  taskEntitySourcesForOwnerMutations,
  type TaskOwnerMutation,
} from "@/server/task-state/owner-mutations";
import { scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import {
  agents,
  events,
  members,
  pendingAgentInputs,
  projectGitRemotes,
  runtimes,
  taskChannels,
  taskEffects,
  tasks,
  taskStates,
  users,
} from "@/server/db/schema";
import { listJoinableRoles } from "@/server/engine/task-colleagues";
import { taskHeavySlicesRouter } from "@/server/trpc/routers/task-heavy-slices";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { ulid } from "ulid";
import { competingSpawnOwnerIdSql } from "@/server/engine/spawn-owner-query";
import { readSucceededWakeInputOwner } from "@/server/engine/spawn-repair";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import { pinTaskRuntime } from "@/server/engine/runtime-pinning";

function ctxFor(db: TestDb, userId: string, accountId: string) {
  const now = new Date();
  return {
    db,
    session: {
      session: {
        id: crypto.randomUUID(),
        userId,
        expiresAt: new Date(now.getTime() + 86_400_000),
        token: "test",
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: accountId,
      },
      user: {
        id: userId,
        name: "test",
        email: `${userId}@test.local`,
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

type Caller = ReturnType<typeof taskHeavySlicesRouter.createCaller>;
interface SliceInput {
  projectId: string;
  taskId: string;
}

const fetches = [
  ["planSlice", (caller: Caller, input: SliceInput) => caller.planSlice(input)],
  ["todoSlice", (caller: Caller, input: SliceInput) => caller.todoSlice(input)],
  ["resultSlice", (caller: Caller, input: SliceInput) => caller.resultSlice(input)],
  ["artifactSlice", (caller: Caller, input: SliceInput) => caller.artifactSlice(input)],
  ["agentSlice", (caller: Caller, input: SliceInput) => caller.agentSlice(input)],
  ["validationSlice", (caller: Caller, input: SliceInput) => caller.validationSlice(input)],
  ["taskMetaSlice", (caller: Caller, input: SliceInput) => caller.taskMetaSlice(input)],
  ["runtimeSlice", (caller: Caller, input: SliceInput) => caller.runtimeSlice(input)],
  ["goalSlice", (caller: Caller, input: SliceInput) => caller.goalSlice(input)],
  ["documentsSlice", (caller: Caller, input: SliceInput) => caller.documentsSlice(input)],
  ["projectSetupSlice", (caller: Caller, input: SliceInput) => caller.projectSetupSlice(input)],
  ["childrenSlice", (caller: Caller, input: SliceInput) => caller.childrenSlice(input)],
  ["joinableRolesSlice", (caller: Caller, input: SliceInput) => caller.joinableRolesSlice(input)],
] as const;

describe("versioned task heavy slices", () => {
  it.each([
    ["40001", SHARED_POLICY_ATTEMPTS],
    ["23514", 1],
  ] as const)(
    "propagates artifact snapshot %s after exactly %i whole attempts",
    async (code, attempts) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixture = await scaffoldTask(db, { withWorker: false });
        const caller = taskHeavySlicesRouter.createCaller(
          ctxFor(db, fixture.userId, fixture.accountId),
        );
        const failure = Object.assign(new Error("artifact snapshot failure"), { code });
        const clock = useFakeContentionClock();
        const transaction = vi.spyOn(db, "transaction").mockRejectedValue(failure);
        try {
          await expect(
            caller.artifactSlice({ projectId: fixture.projectId, taskId: fixture.taskId }),
          ).rejects.toThrow("artifact snapshot failure");
          expect(transaction).toHaveBeenCalledTimes(attempts);
          for (const [, options] of transaction.mock.calls)
            expect(options).toEqual({ isolationLevel: "repeatable read" });
          if (code === "23514") expect(clock.sleep).not.toHaveBeenCalled();
        } finally {
          transaction.mockRestore();
          clock.restore();
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("publishes rollover refusal and reducer visibility without refreshing channels on effect settlement", async () => {
    const { db, pglite } = await createTestDatabase();
    const publish = vi.spyOn(entityPublication, "publishTaskEntityMutationFrame");
    try {
      const f = await scaffoldTask(db, { withWorker: false });
      const { taskId, accountId, projectId } = f;
      const { runtimeId } = await createTestRuntime(db, { accountId });
      await updateTaskPolicy(db, taskId, {
        kind: "collab",
        deliveryCode: "required",
        resultRequirement: "optional",
        runtimeId,
      });
      const caller = taskHeavySlicesRouter.createCaller(ctxFor(db, f.userId, accountId));
      const read = async () => (await caller.taskMetaSlice({ taskId, projectId })).rolloverRefusal;
      const slices = () => publish.mock.calls.flatMap(([, frame]) => frame.lazySlices);
      const ownerId = ulid();
      await db.insert(taskEffects).values({
        id: ownerId,
        originKey: "input:" + ownerId,
        taskId,
        effectKind: "runtime_input",
        target: ownerId,
        state: "pending",
        originCycle: 1,
        runtimeId,
        agentId: String(f.coordinator.id),
        executionGeneration: 0,
      });
      const input: TaskOwnerMutation = {
        ownerKind: "runtime_input_settle",
        ownerId,
        expected: { state: "pending", leaseToken: null },
        changes: { state: "ambiguous", lastError: "input", ambiguityDetail: { reason: "test" } },
      };
      const boundary = productionTaskEntityMutationBoundary(db);
      expect(await read()).toBeNull();
      publish.mockClear();
      await boundary.settle(
        db.transaction((tx) =>
          boundary.mutateInTransaction(tx, taskId, async (owner) => {
            await applyTaskOwnerMutations(owner, { id: taskId }, [input]);
            return { value: null, sources: taskEntitySourcesForOwnerMutations([input]) };
          }),
        ),
        [taskId],
      );
      expect(
        publish.mock.calls.some(([, frame]) => frame.entity?.hasAmbiguousRuntimeInputEffect),
      ).toBe(true);
      expect(slices()).not.toContain("taskMeta");
      expect(slices()).not.toContain("rollover");
      expect(await read()).toBeNull();

      const [effect] = await db.transaction((tx) =>
        armOriginKeyEffects(
          tx,
          { taskId, originCycle: 1, originKey: stableTaskEffectOriginKey("test_rollover", ulid()) },
          preallocateEffectIntents([
            {
              kind: "conversation_branch_rollover",
              target: ulid(),
              payload: {
                runtimeId,
                participants: [],
                repoUrl: "https://github.com/other/repo",
                gitProvider: "github",
                baseBranch: "main",
                resultId: ulid(),
                attemptId: ulid(),
                reviewId: ulid(),
                acceptanceEventId: ulid(),
                mergeSha: "abcd123",
                acceptedHeadSha: "abcd123",
              },
            },
          ]),
        ),
      );
      if (!effect) throw new Error("Missing rollover");
      const [leased] = await db
        .update(taskEffects)
        .set({ state: "leased", leaseToken: ulid(), leaseExpiresAt: new Date(Date.now() + 60000) })
        .where(eq(taskEffects.id, effect.id))
        .returning();
      if (!leased) throw new Error("Missing lease");
      publish.mockClear();
      await handleConversationBranchRollover(db, leased);
      expect(await read()).toBe(ROLLOVER_REPOSITORY_ERROR);
      expect(slices()).toContain("rollover");
      expect(slices()).not.toContain("taskMeta");

      for (const [changes, expected] of [
        [{ phase: "setup" }, null],
        [{ phase: "execute" }, ROLLOVER_REPOSITORY_ERROR],
        [{ cycle: 2 }, null],
      ] as const) {
        publish.mockClear();
        await boundary.settle(
          db.transaction((tx) =>
            boundary.mutateInTransaction(tx, taskId, async (owner) => {
              await owner.update(taskStates).set(changes).where(eq(taskStates.taskId, taskId));
              return { value: null, sources: ["reducer"] };
            }),
          ),
          [taskId],
        );
        expect(await read()).toBe(expected);
        expect(slices()).toContain("rollover");
        expect(slices()).not.toContain("taskMeta");
      }
      publish.mockClear();
      await boundary.settle(
        db.transaction((tx) =>
          boundary.mutateInTransaction(tx, taskId, async (owner) => {
            await owner.update(taskStates).set({ cycle: 1 }).where(eq(taskStates.taskId, taskId));
            await owner.insert(taskChannels).values({
              taskId,
              provider: "slack",
              kind: "thread",
              logicalKey: "combined",
              coordinates: {},
            });
            return { value: null, sources: ["reducer", "task_channels"] };
          }),
        ),
        [taskId],
      );
      expect(await caller.taskMetaSlice({ taskId, projectId })).toMatchObject({
        rolloverRefusal: ROLLOVER_REPOSITORY_ERROR,
        hasExternalThreads: true,
      });
      expect(slices()).toContain("taskMeta");
      expect(slices()).not.toContain("rollover");
    } finally {
      publish.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("reads the mounted task page and exact task pair without hydrating project Git columns", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldTask(db, { withWorker: false, repository: false });
      const { a, b } = await pinConvertedTask(db, f);
      const { db: observed, queries } = observeTestDatabase(pglite);
      const { task: caller } = appRouter.createCaller(ctxFor(observed, f.userId, f.accountId));
      const input = { projectId: f.projectId, taskId: f.taskId };
      expect(await caller.snapshot(input)).toMatchObject({ task: { id: f.taskId } });
      expect(Array.isArray((await caller.actions(input))?.availableActions)).toBe(true);
      const read = async () =>
        (await caller.taskMetaSlice({ projectId: f.projectId, taskId: f.taskId })).repository;
      expect(await read()).toMatchObject({
        bound: true,
        remoteId: a.id,
        webUrl: a.repoUrl,
        remoteDefaultBranch: "trunk",
        repoUrl: a.repoUrl,
        defaultBranch: "main",
        forgeRepoId: "7",
      });
      const [pinned] = await db.select().from(tasks).where(eq(tasks.id, f.taskId));
      if (!pinned) throw new Error("missing pinned task");
      expect(
        await taskLinkMetadata(observed, { ...pinned, goalTaskId: "local-goal" }),
      ).toMatchObject({
        bound: true,
        remoteId: a.id,
        webUrl: a.repoUrl,
        repoUrl: null,
      });
      await db
        .update(projectGitRemotes)
        .set({ repositoryConflictRevision: crypto.randomUUID() })
        .where(eq(projectGitRemotes.id, a.id));
      expect(await read()).toBeNull();
      await db
        .update(tasks)
        .set({ remoteId: b.id, baseBranch: "release" })
        .where(eq(tasks.id, f.taskId));
      expect(await read()).toMatchObject({
        remoteId: b.id,
        webUrl: b.repoUrl,
        remoteDefaultBranch: "main",
        repoUrl: b.repoUrl,
        defaultBranch: "release",
        forgeRepoId: "8",
      });
      await db
        .update(agents)
        .set({ executionRepo: null, executionProjectId: null, branchName: "kept" })
        .where(eq(agents.taskId, f.taskId));
      const [task] = await db
        .update(tasks)
        .set({ remoteId: null, baseBranch: null })
        .where(eq(tasks.id, f.taskId))
        .returning();
      if (!task) throw new Error("missing task");
      expect(await read()).toBeNull();
      const snapshot = await db.transaction((tx) => readRoutingTaskSnapshot(tx, task));
      expect(snapshot).not.toHaveProperty("branch");
      expect(snapshot).not.toHaveProperty("baseBranch");
      const foreign = await scaffoldTask(db, { withWorker: false, repository: false });
      const { task: outsider } = appRouter.createCaller(
        ctxFor(observed, foreign.userId, foreign.accountId),
      );
      for (const query of [outsider.snapshot, outsider.actions, outsider.taskMetaSlice])
        await expect(query(input)).rejects.toMatchObject({ code: "NOT_FOUND" });

      await db.insert(members).values({
        id: ulid(),
        organizationId: f.accountId,
        userId: foreign.userId,
        role: "member",
        createdAt: new Date(),
      });
      await db.update(tasks).set({ kind: "manager" }).where(eq(tasks.id, f.taskId));
      for (const query of [outsider.snapshot, outsider.actions, outsider.taskMetaSlice])
        await expect(query(input)).rejects.toMatchObject({ code: "NOT_FOUND" });

      // Both qualified joins and unqualified single-table selects must avoid
      // hydrating the retired fields. The same names are legitimate on remotes.
      const retired =
        /"(?:repo_url|default_branch|git_provider|forge_repo_id|git_token_\w+|forge_automation\w*|webhook_\w+)"/i;
      for (const { sql, params } of queries) {
        expect(sql).not.toMatch(
          /"projects"\.(?:"(?:repo_url|default_branch|git_provider|forge_repo_id|git_token_\w+|forge_automation\w*|webhook_\w+)"|\*)/i,
        );
        if (/from "projects"/i.test(sql) && !sql.includes('"project_git_remotes"')) {
          expect(sql).not.toMatch(retired);
          expect(sql).not.toMatch(/select\s+\*|to_jsonb\("projects"\)/i);
        }
        expect(params).not.toContain("git_token");
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("reports only this task's attached external threads, independently of creation origin", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { withWorker: false });
      const foreign = await scaffoldTask(db, { withWorker: false });
      const caller = taskHeavySlicesRouter.createCaller(
        ctxFor(db, fixture.userId, fixture.accountId),
      );
      const input = { projectId: fixture.projectId, taskId: fixture.taskId };
      const read = () => caller.taskMetaSlice(input);
      expect((await read()).hasExternalThreads).toBe(false);
      await db.insert(taskChannels).values({
        taskId: foreign.taskId,
        provider: "slack",
        kind: "thread",
        logicalKey: "foreign-thread",
        coordinates: {},
      });
      expect((await read()).hasExternalThreads).toBe(false);
      await db.insert(taskChannels).values({
        taskId: fixture.taskId,
        provider: "web",
        kind: "chat",
        logicalKey: "native-chat",
        coordinates: {},
      });
      expect((await read()).hasExternalThreads).toBe(false);
      for (const provider of ["slack", "github", "gitlab"]) {
        const [channel] = await db
          .insert(taskChannels)
          .values({
            taskId: fixture.taskId,
            provider,
            kind: provider === "slack" ? "thread" : "pr_comment",
            logicalKey: `external:${provider}`,
            coordinates: {},
          })
          .returning({ id: taskChannels.id });
        expect((await read()).hasExternalThreads).toBe(true);
        if (!channel) throw new Error("External channel fixture missing");
        await db.delete(taskChannels).where(eq(taskChannels.id, channel.id));
        expect((await read()).hasExternalThreads).toBe(false);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns each slice with the committed card version", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { withWorker: false });
      const caller = taskHeavySlicesRouter.createCaller(
        ctxFor(db, fixture.userId, fixture.accountId),
      );
      const [task] = await db
        .select({ cardChangeSeq: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, fixture.taskId));
      expect(task?.cardChangeSeq).toBeTypeOf("number");

      const input = {
        projectId: fixture.projectId,
        taskId: fixture.taskId,
      };
      for (const [, fetch] of fetches) {
        const response = await fetch(caller, input);
        expect(response.viewVersion).toBe(task?.cardChangeSeq);
      }
      await expect(caller.planSlice(input)).resolves.toMatchObject({
        plans: [],
        pendingPlan: null,
        previousPlan: null,
      });
      await expect(caller.todoSlice(input)).resolves.toMatchObject({
        todos: [],
        pendingUserQuestion: null,
      });
      await expect(caller.resultSlice(input)).resolves.toMatchObject({
        currentResult: null,
        winningAcceptedResult: null,
      });
      await expect(caller.artifactSlice(input)).resolves.toMatchObject({
        artifacts: [],
        prEventStatuses: {},
      });
      await expect(caller.validationSlice(input)).resolves.toMatchObject({
        validations: [],
        hasValidator: false,
        browserValidationGates: { plan: null },
      });
      const taskMeta = await caller.taskMetaSlice(input);
      expect(taskMeta.task.workflowId).toBeTypeOf("string");
      expect(taskMeta.slackChannelName).toBeNull();
      expect(taskMeta.hasExternalThreads).toBe(false);
      const agentSlice = await caller.agentSlice(input);
      expect(agentSlice.goalChildExecution).toEqual({ runningMs: 0, openSince: [] });
      expect(agentSlice).not.toHaveProperty("joinableRoles");
      const joinable = await caller.joinableRolesSlice(input);
      expect(joinable.roles).toEqual(
        await listJoinableRoles(db, fixture.taskId, { lockRows: false }),
      );
      await expect(caller.runtimeSlice(input)).resolves.toMatchObject({ runtime: null });
      const goalSlice = await caller.goalSlice(input);
      expect(goalSlice).toEqual({ viewVersion: taskMeta.viewVersion });
      expect(goalSlice).not.toHaveProperty("goalQueue");
      await expect(caller.documentsSlice(input)).resolves.toMatchObject({
        documentSidebar: [],
        attachments: [],
      });
      await expect(caller.childrenSlice(input)).resolves.toMatchObject({
        taskEntities: [],
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns agents in id order without command attempt fields", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { withWorker: true });
      const caller = taskHeavySlicesRouter.createCaller(
        ctxFor(db, fixture.userId, fixture.accountId),
      );
      const input = { projectId: fixture.projectId, taskId: fixture.taskId };
      // Updating the first row moves its tuple behind the second one.
      await db
        .update(agents)
        .set({ branchStatus: { ahead: 1, behind: 0, base: "main" } })
        .where(eq(agents.id, fixture.coordinator.id));
      const { agents: rows } = await caller.agentSlice(input);
      const ids = rows.map((agent) => agent.id);
      expect(ids).toHaveLength(2);
      expect(ids).toEqual([...ids].sort((a, b) => a - b));
      for (const agent of rows) {
        expect(agent).not.toHaveProperty("attempts");
        expect(agent).not.toHaveProperty("currentGeneration");
        expect(agent).not.toHaveProperty("currentIncarnationId");
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("publishes start-owner status on request arm, success and death", async () => {
    const { db, pglite } = await createTestDatabase();
    const publish = vi.spyOn(entityPublication, "publishTaskEntityMutationFrame");
    try {
      const f = await scaffoldTask(db, { withWorker: false });
      const caller = taskHeavySlicesRouter.createCaller(ctxFor(db, f.userId, f.accountId));
      const input = { projectId: f.projectId, taskId: f.taskId };
      const read = async () => (await caller.agentSlice(input)).agents[0];
      expect(await read()).toMatchObject({
        hasStartOwner: false,
        startRequestedAt: null,
        spawnTerminal: false,
      });
      for (const terminal of ["succeeded", "dead"] as const) {
        publish.mockClear();
        const [effect] = await db.transaction((tx) =>
          armOriginKeyEffects(
            tx,
            {
              taskId: f.taskId,
              originCycle: 1,
              originKey: stableTaskEffectOriginKey("start_owner_test", ulid()),
            },
            preallocateEffectIntents([
              {
                kind: "agent_spawn_request",
                target: `${String(f.coordinator.id)}:0`,
                payload: {},
              },
            ]),
          ),
        );
        if (!effect) throw new Error("missing start owner");
        expect(await read()).toMatchObject({
          hasStartOwner: true,
          startRequestedAt: effect.createdAt,
        });
        expect(
          publish.mock.calls.some(
            ([, frame]) =>
              frame.entity !== null &&
              frame.agentPatch?.agents.some((row) => row.hasStartOwner === true),
          ),
        ).toBe(true);
        publish.mockClear();
        await db.transaction((tx) => rearmEffect(tx, effect.id));
        expect(publish).not.toHaveBeenCalled();
        const leaseToken = ulid();
        await db
          .update(taskEffects)
          .set({ state: "leased", leaseToken, leaseExpiresAt: new Date(Date.now() + 60_000) })
          .where(eq(taskEffects.id, effect.id));
        publish.mockClear();
        await settleEffectOwnerMutation(db, effect, (tx) =>
          terminal === "succeeded"
            ? completeEffect(tx, { id: effect.id, leaseToken })
            : killEffect(tx, { id: effect.id, leaseToken }, "test failure"),
        );
        expect(await read()).toMatchObject({ hasStartOwner: false, startRequestedAt: null });
        expect(
          publish.mock.calls.some(
            ([, frame]) =>
              frame.entity !== null &&
              frame.agentPatch?.agents.some((row) => row.hasStartOwner === false),
          ),
        ).toBe(true);
        publish.mockClear();
        await db.transaction((tx) => rearmEffect(tx, effect.id));
        expect(await read()).toMatchObject({
          hasStartOwner: true,
          startRequestedAt: effect.createdAt,
        });
        expect(
          publish.mock.calls.some(
            ([, frame]) =>
              frame.entity !== null &&
              frame.agentPatch?.agents.some((row) => row.hasStartOwner === true),
          ),
        ).toBe(true);
        await db
          .update(taskEffects)
          .set({ state: "leased", leaseToken, leaseExpiresAt: new Date(Date.now() + 60_000) })
          .where(eq(taskEffects.id, effect.id));
        await settleEffectOwnerMutation(db, effect, (tx) =>
          completeEffect(tx, { id: effect.id, leaseToken }),
        );
      }
    } finally {
      publish.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("fences runtime start owners and follows the current terminal incarnation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldTask(db, { withWorker: false });
      const { runtimeId } = await createTestRuntime(db, {
        accountId: f.accountId,
      });
      const otherRuntime = await createTestRuntime(db, {
        accountId: f.accountId,
      });
      const incarnation = crypto.randomUUID();
      await db
        .update(agents)
        .set({
          runtimeId,
          executionGeneration: 3,
          turnIncarnationId: incarnation,
          state: "errored",
          pid: null,
        })
        .where(eq(agents.id, f.coordinator.id));
      const caller = taskHeavySlicesRouter.createCaller(ctxFor(db, f.userId, f.accountId));
      const read = async () =>
        (await caller.agentSlice({ projectId: f.projectId, taskId: f.taskId })).agents[0];
      const effectId = ulid();
      const createdAt = new Date("2026-01-01T00:00:00Z");
      await db.insert(taskEffects).values({
        id: effectId,
        taskId: f.taskId,
        effectKind: "runtime_spawn",
        target: String(f.coordinator.id),
        originCycle: 1,
        runtimeId,
        agentId: String(f.coordinator.id),
        executionGeneration: 3,
        spawnIncarnationId: incarnation,
        createdAt,
      });
      expect(await read()).toMatchObject({
        hasStartOwner: true,
        startRequestedAt: createdAt,
        spawnIncarnationId: incarnation,
        spawnTerminal: false,
      });
      for (const changes of [
        { executionGeneration: 2 },
        { spawnIncarnationId: crypto.randomUUID() },
        { runtimeId: otherRuntime.runtimeId },
      ]) {
        await db.update(taskEffects).set(changes).where(eq(taskEffects.id, effectId));
        expect(await read()).toMatchObject({ hasStartOwner: false, startRequestedAt: null });
        await db
          .update(taskEffects)
          .set({ executionGeneration: 3, spawnIncarnationId: incarnation, runtimeId })
          .where(eq(taskEffects.id, effectId));
      }
      await db
        .update(agents)
        .set({ runtimeSpawnTerminalIncarnationId: incarnation })
        .where(eq(agents.id, f.coordinator.id));
      expect(await read()).toMatchObject({ hasStartOwner: false, spawnTerminal: true });
      await db
        .update(agents)
        .set({ turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, f.coordinator.id));
      expect(await read()).toMatchObject({ hasStartOwner: false, spawnTerminal: false });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("selects the earliest current-generation request or conversation repair", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldTask(db, { withWorker: false });
      await db
        .update(agents)
        .set({ executionGeneration: 3 })
        .where(eq(agents.id, f.coordinator.id));
      const caller = taskHeavySlicesRouter.createCaller(ctxFor(db, f.userId, f.accountId));
      const read = async () =>
        (await caller.agentSlice({ projectId: f.projectId, taskId: f.taskId })).agents[0];
      const early = new Date("2026-01-01T00:00:00Z");
      const late = new Date(early.getTime() + 1000);
      const requestId = ulid();
      await db.insert(taskEffects).values({
        id: requestId,
        taskId: f.taskId,
        effectKind: "agent_spawn_request",
        target: `${String(f.coordinator.id)}:2`,
        originCycle: 1,
        createdAt: early,
      });
      expect(await read()).toMatchObject({ hasStartOwner: false, startRequestedAt: null });
      for (const repairKey of [
        `conversation_revive:${String(f.coordinator.id)}:3`,
        `conversation_wake:${String(f.coordinator.id)}:3:episode`,
      ]) {
        const id = ulid();
        await db.insert(taskEffects).values({
          id,
          taskId: f.taskId,
          effectKind: "db_repair",
          target: String(f.coordinator.id),
          originCycle: 1,
          createdAt: late,
          payload: { repairKey },
        });
        expect(await read()).toMatchObject({ hasStartOwner: true, startRequestedAt: late });
        await db.delete(taskEffects).where(eq(taskEffects.id, id));
      }
      await db
        .update(taskEffects)
        .set({ target: `${String(f.coordinator.id)}:3` })
        .where(eq(taskEffects.id, requestId));
      await db.insert(taskEffects).values({
        id: ulid(),
        taskId: f.taskId,
        effectKind: "db_repair",
        target: String(f.coordinator.id),
        originCycle: 1,
        createdAt: late,
        payload: { repairKey: `conversation_revive:${String(f.coordinator.id)}:3` },
      });
      expect(await read()).toMatchObject({ hasStartOwner: true, startRequestedAt: early });
      await db.update(agents).set({ pid: 4242 }).where(eq(agents.id, f.coordinator.id));
      expect(await read()).toMatchObject({ hasStartOwner: false, startRequestedAt: null });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("drops succeeded wake ownership on exact later process-absence evidence", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldTask(db, { withWorker: false });
      const { runtimeId } = await createTestRuntime(db, {
        accountId: f.accountId,
      });
      const incarnation = crypto.randomUUID();
      await db
        .update(agents)
        .set({ runtimeId, turnIncarnationId: incarnation, executionGeneration: 3, pid: null })
        .where(eq(agents.id, f.coordinator.id));
      const caller = taskHeavySlicesRouter.createCaller(ctxFor(db, f.userId, f.accountId));
      const read = async () =>
        (await caller.agentSlice({ projectId: f.projectId, taskId: f.taskId })).agents[0];
      const createdAt = new Date("2026-01-01T00:00:00Z");
      const wakeId = ulid();
      await db.insert(taskEffects).values({
        id: wakeId,
        taskId: f.taskId,
        effectKind: "runtime_wake",
        target: String(f.coordinator.id),
        state: "succeeded",
        originCycle: 1,
        runtimeId,
        agentId: String(f.coordinator.id),
        executionGeneration: 3,
        spawnIncarnationId: incarnation,
        createdAt,
      });
      await db.insert(pendingAgentInputs).values({
        id: ulid(),
        kind: "assignment",
        taskId: f.taskId,
        targetAgentId: f.coordinator.id,
        payload: "queued",
        notificationId: ulid(),
      });
      expect(await read()).toMatchObject({ hasStartOwner: true, startRequestedAt: createdAt });
      const boundary = productionTaskEntityMutationBoundary(db);
      const publish = vi.spyOn(entityPublication, "publishTaskEntityMutationFrame");
      try {
        await boundary.settle(
          db.transaction((tx) =>
            boundary.mutateInTransaction(tx, f.taskId, async (writer) => {
              await writer
                .delete(pendingAgentInputs)
                .where(eq(pendingAgentInputs.targetAgentId, f.coordinator.id));
              return { value: null, sources: ["pending_agent_inputs"] };
            }),
          ),
          [f.taskId],
        );
        expect(
          publish.mock.calls.some(
            ([, frame]) =>
              frame.entity !== null &&
              frame.agentPatch?.agents.some((row) => row.hasStartOwner === false),
          ),
        ).toBe(true);
        publish.mockClear();
        await boundary.settle(
          db.transaction((tx) =>
            boundary.mutateInTransaction(tx, f.taskId, async (writer) => {
              await writer.insert(pendingAgentInputs).values({
                id: ulid(),
                kind: "assignment",
                taskId: f.taskId,
                targetAgentId: f.coordinator.id,
                payload: "queued again",
              });
              return { value: null, sources: ["pending_agent_inputs"] };
            }),
          ),
          [f.taskId],
        );
        expect(
          publish.mock.calls.some(
            ([, frame]) =>
              frame.entity !== null &&
              frame.agentPatch?.agents.some((row) => row.hasStartOwner === true),
          ),
        ).toBe(true);
      } finally {
        publish.mockRestore();
      }
      const identity = {
        agentId: f.coordinator.id,
        taskId: f.taskId,
        executionGeneration: 3,
        runtimeId,
        spawnIncarnationId: incarnation,
      };
      const owners = async () => {
        const [row] = await db
          .select({ competing: competingSpawnOwnerIdSql(identity) })
          .from(sql`(SELECT 1) AS owner_lookup`);
        return {
          wakeInput: await readSucceededWakeInputOwner(db, identity),
          competing: row?.competing ?? null,
        };
      };
      const appendExit = async (
        dedupeKey: string,
        ended: { executionGeneration: number; spawnIncarnationId: string },
      ) => {
        const [head] = await db
          .select({ id: agents.lastLifecycleEventId })
          .from(agents)
          .where(eq(agents.id, f.coordinator.id));
        if (!head?.id) throw new Error("agent lifecycle baseline missing");
        const previousLifecycleEventId = head.id;
        return db.transaction((tx) =>
          appendAndProjectAgentLifecycle(tx, {
            taskId: f.taskId,
            agentId: f.coordinator.id,
            dedupeKey,
            previousLifecycleEventId,
            source: "runtime",
            payload: {
              type: "AgentLifecycleExited",
              agentId: f.coordinator.id,
              runtimeId,
              exitCode: 1,
              signal: null,
              reason: "error",
              ...ended,
            },
          }),
        );
      };
      const owned = { wakeInput: wakeId, competing: wakeId };
      await seedAgentLifecycleProjection(db, f.coordinator.id);
      expect(await owners()).toEqual(owned);

      // Exits of another incarnation or generation leave this wake's ownership alone.
      await appendExit("exit:other-incarnation", {
        executionGeneration: 3,
        spawnIncarnationId: crypto.randomUUID(),
      });
      await appendExit("exit:other-generation", {
        executionGeneration: 2,
        spawnIncarnationId: incarnation,
      });
      expect(await owners()).toEqual(owned);
      expect(await read()).toMatchObject({ hasStartOwner: true, startRequestedAt: createdAt });

      // Only a current failed start, or a snapshot that saw no process, is absence.
      const reconciled = { pid: null, runtimeObservedState: "unknown" };
      const obsolete = { streamObsoleteReason: "sequence_superseded" };
      for (const [type, payload, ends, at] of [
        ["AgentLifecycleSpawnFailed", {}, true],
        ["AgentLifecycleSpawnFailed", {}, false, "2025-12-31Z"],
        ["AgentLifecycleSpawnFailed", obsolete, false],
        ["AgentLifecycleReconciled", reconciled, true],
        ["AgentLifecycleReconciled", { ...reconciled, pid: 42 }, false],
        ["AgentLifecycleReconciled", { ...reconciled, runtimeObservedState: "idle" }, false],
        ["AgentLifecycleReconciled", { pid: null }, false],
        ["AgentLifecycleReconciled", { ...reconciled, ...obsolete }, false],
        ["AgentLifecycleStateChanged", {}, false],
      ] as const) {
        const id = ulid();
        const fact = { type, executionGeneration: 3, spawnIncarnationId: incarnation, ...payload };
        await db.execute(sql`INSERT INTO events (id, task_id, agent_id, event_type, source, payload,
            lifecycle_subject_kind, lifecycle_task_id, lifecycle_agent_id, previous_lifecycle_event_id, created_at)
          SELECT ${id}, task_id, id, ${type}, 'runtime', ${JSON.stringify(fact)}::jsonb, 'agent', task_id, id,
            last_lifecycle_event_id, ${at ?? "2026-01-02Z"}::timestamptz
          FROM agents WHERE id = ${f.coordinator.id}`);
        const expected = ends ? { wakeInput: null, competing: null } : owned;
        expect(await owners(), JSON.stringify([fact, at])).toEqual(expected);
        await db.delete(events).where(eq(events.id, id));
      }

      await appendExit("exit:exact", { executionGeneration: 3, spawnIncarnationId: incarnation });
      // The exit keeps the process identity, so only the event ends the ownership.
      const [exited] = await db
        .select({ incarnation: agents.turnIncarnationId, generation: agents.executionGeneration })
        .from(agents)
        .where(eq(agents.id, f.coordinator.id));
      expect(exited).toEqual({ incarnation, generation: 3 });
      expect(await owners()).toEqual({ wakeInput: null, competing: null });
      expect(await read()).toMatchObject({ hasStartOwner: false, startRequestedAt: null });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns slim agent rows: process and session as flags, no runtime-only columns", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { withWorker: true });
      const caller = taskHeavySlicesRouter.createCaller(
        ctxFor(db, fixture.userId, fixture.accountId),
      );
      const input = { projectId: fixture.projectId, taskId: fixture.taskId };
      await db
        .update(agents)
        .set({ state: "working", pid: 4242, sessionId: "session-1" })
        .where(eq(agents.id, fixture.coordinator.id));
      const { agents: rows } = await caller.agentSlice(input);
      const coordinator = rows.find((agent) => agent.id === fixture.coordinator.id);
      expect(coordinator).toMatchObject({
        state: "working",
        hasProcess: true,
        hasSession: true,
        startPending: false,
        source: "runtime",
      });
      const worker = rows.find((agent) => agent.id !== fixture.coordinator.id);
      expect(worker).toMatchObject({ hasProcess: false, hasSession: false });
      for (const agent of rows) {
        for (const field of [
          "taskId",
          "worktreePath",
          "pid",
          "sessionId",
          "dreamingRequestedAt",
          "dreamingQueuedAt",
        ]) {
          expect(agent).not.toHaveProperty(field);
        }
        expect(typeof agent.executionGeneration).toBe("number");
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("resolves only the named agent command attempts of the requested task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { withWorker: false });
      const other = await scaffoldTask(db, { withWorker: false });
      const caller = taskHeavySlicesRouter.createCaller(
        ctxFor(db, fixture.userId, fixture.accountId),
      );
      const input = { projectId: fixture.projectId, taskId: fixture.taskId };
      const request = (taskId: string, agentId: number) => ({
        id: ulid(),
        taskId,
        effectKind: "agent_spawn_request" as const,
        target: String(agentId),
        originCycle: 1,
      });
      const named = request(fixture.taskId, fixture.coordinator.id);
      // One live spawn request per agent: the unnamed one is already settled.
      const unnamed = {
        ...request(fixture.taskId, fixture.coordinator.id),
        state: "dead" as const,
      };
      const foreign = request(other.taskId, other.coordinator.id);
      await db.insert(taskEffects).values([named, unnamed, foreign]);

      const evidence = await caller.agentCommandAttempts({
        ...input,
        attemptIds: [named.id, foreign.id, "missing"],
      });
      expect(evidence).toEqual([
        expect.objectContaining({ attemptId: named.id, state: "pending", incarnationId: null }),
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns agent command evidence in attempt-id order whatever the insert order", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { withWorker: false });
      const caller = taskHeavySlicesRouter.createCaller(
        ctxFor(db, fixture.userId, fixture.accountId),
      );
      const [low, high] = [ulid(), ulid()].sort();
      if (!low || !high) throw new Error("ids missing");
      const stop = (id: string) => ({
        id,
        taskId: fixture.taskId,
        effectKind: "agent_spawn_request" as const,
        target: String(fixture.coordinator.id),
        originCycle: 1,
        state: "dead" as const,
      });
      // Inserted high first, so heap order disagrees with id order.
      await db.insert(taskEffects).values([stop(high)]);
      await db.insert(taskEffects).values([stop(low)]);

      const evidence = await caller.agentCommandAttempts({
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        attemptIds: [high, low],
      });
      expect(evidence.map((e) => e.attemptId)).toEqual([low, high]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns the exact current plan and its card version together", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, {
        taskStatus: "planning",
        requirePlanApproval: true,
        withWorker: false,
      });
      const planId = ulid();
      await installExactCurrentPlanSnapshot(db, {
        taskId: fixture.taskId,
        planId,
        content: "the exact current body",
        approvalStatus: "pending",
      });
      const [task] = await db
        .select({ cardChangeSeq: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, fixture.taskId));
      const caller = taskHeavySlicesRouter.createCaller(
        ctxFor(db, fixture.userId, fixture.accountId),
      );
      const result = await caller.planSlice({
        projectId: fixture.projectId,
        taskId: fixture.taskId,
      });

      expect(result.viewVersion).toBe(task?.cardChangeSeq);
      expect(result.pendingPlan).toMatchObject({ id: planId, content: "the exact current body" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns a task pin owned by another member", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { withWorker: false });
      const secondUserId = crypto.randomUUID();
      await db.insert(users).values({
        id: secondUserId,
        name: "second",
        email: `${secondUserId}@test.local`,
        emailVerified: true,
      });
      await db.insert(members).values({
        id: crypto.randomUUID(),
        organizationId: fixture.accountId,
        userId: secondUserId,
        role: "member",
        createdAt: new Date(),
      });
      const runtimeId = ulid();
      await db.insert(runtimes).values({
        id: runtimeId,
        accountId: fixture.accountId,
        assigneeUserId: fixture.userId,
        name: "first member runtime",
        apiKeyHash: "a".repeat(64),
        status: "connected",
      });

      await pinTaskRuntime(db, fixture.taskId, runtimeId);

      const caller = taskHeavySlicesRouter.createCaller(
        ctxFor(db, secondUserId, fixture.accountId),
      );
      await expect(
        caller.runtimeSlice({ projectId: fixture.projectId, taskId: fixture.taskId }),
      ).resolves.toMatchObject({
        runtime: { id: runtimeId, name: "first member runtime" },
      });
      const instanceId = crypto.randomUUID();
      const startedAt = new Date(Date.now() - 10 * 60_000);
      const key = { projectId: fixture.projectId, taskId: fixture.taskId };
      const sidebar = taskRouter.createCaller(ctxFor(db, secondUserId, fixture.accountId));
      const picker = runtimeRouter.createCaller(ctxFor(db, fixture.userId, fixture.accountId));

      async function expectRuntimePreparation(
        connected: boolean,
        toolchainsPreparingUntil: string | null,
      ) {
        const fields = {
          id: runtimeId,
          toolchainsStatus: toolchainsPreparingUntil ? "preparing" : null,
          toolchainsPreparingUntil,
        };
        await expect(caller.runtimeSlice(key)).resolves.toMatchObject({
          runtime: { ...fields, connected },
        });
        await expect(sidebar.sidebarContext(key)).resolves.toMatchObject({
          runtime: { ...fields, connected },
        });
        expect(await picker.listForProject({ projectId: fixture.projectId })).toContainEqual(
          expect.objectContaining({ ...fields, socketConnected: connected }),
        );
      }
      await db
        .update(runtimes)
        .set({
          activeInstanceId: instanceId,
          toolchainsInstanceId: instanceId,
          toolchainsInstallRunId: ulid(),
          toolchainsStartedAt: startedAt,
          toolchainsStatus: "preparing",
        })
        .where(eq(runtimes.id, runtimeId));
      await expectRuntimePreparation(false, null);
      await db
        .update(runtimes)
        .set({
          activeConnectionId: crypto.randomUUID(),
          activeConnectionSeq: 1,
          connectionLeaseAt: new Date(),
        })
        .where(eq(runtimes.id, runtimeId));
      const until = new Date(startedAt.getTime() + TOOLCHAINS_PREPARING_MAX).toISOString();
      await expectRuntimePreparation(true, until);
      await db
        .update(runtimes)
        .set({ toolchainsStartedAt: new Date(Date.now() - 12 * 60_000) })
        .where(eq(runtimes.id, runtimeId));
      await expectRuntimePreparation(true, null);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(fetches)(
    "%s hides cross-account, wrong-project, unrelated, and deleted tasks",
    async (_name, fetch) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const first = await scaffoldTask(db, { withWorker: false });
        const second = await scaffoldTask(db, { withWorker: false });
        const sameAccount = await scaffoldTask(db, {
          accountId: first.accountId,
          userId: first.userId,
          taskNumber: 2,
          taskSlug: "task-2",
          withWorker: false,
        });
        const firstCaller = taskHeavySlicesRouter.createCaller(
          ctxFor(db, first.userId, first.accountId),
        );
        const secondCaller = taskHeavySlicesRouter.createCaller(
          ctxFor(db, second.userId, second.accountId),
        );

        await expect(
          fetch(secondCaller, {
            projectId: first.projectId,
            taskId: first.taskId,
          }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(
          fetch(firstCaller, {
            projectId: sameAccount.projectId,
            taskId: first.taskId,
          }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(
          fetch(firstCaller, {
            projectId: first.projectId,
            taskId: sameAccount.taskId,
          }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });

        await db.delete(tasks).where(eq(tasks.id, first.taskId));
        await expect(
          fetch(firstCaller, {
            projectId: first.projectId,
            taskId: first.taskId,
          }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});
