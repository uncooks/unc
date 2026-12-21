import { fixtureCodePin } from "../helpers/fixtures";
import { assertRuntimeEligible } from "@/server/trpc/access";
import { updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { seedAccount } from "../helpers/secrets";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { effectRetryClock } from "../helpers/effect-retry-clock";
import { flushBackgroundWork } from "@/server/engine/background";
import { markRuntimeReady } from "@/server/runtime/connection";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
/**
 * Tests for the task-level runtime pinning helpers and the integration into
 * the agent spawn flow.
 *
 * Problem this guards against: workers were being spawned on whatever runtime
 * happened to be `liveRts[0]`, independent of the coordinator's runtime. With
 * multiple connected runtimes that produced split bare clones — coordinator
 * couldn't see worker branches, integration broke.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { ulid } from "ulid";
import { agents, members, projects, runtimes, taskEffects, tasks } from "@/server/db/schema";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { RuntimeGitProvider } from "@/server/git/provider";
import { FIXTURE_GIT_ROUTE, seedVerifiedGitTaskAgents } from "../helpers/verified-git-execution";
import { scaffoldTask, type ScaffoldOpts } from "../helpers/fixtures";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import { runSendBoundary } from "../helpers/runtime-command-mocks";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";

vi.mock("@/server/runtime/connection", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
    "@/server/runtime/connection",
  );
  return {
    ...actual,
    isRuntimeConnected: vi.fn(() => true),
    authorityForRuntime: vi.fn((runtimeId: string) => ({
      runtimeId,
      connectionId: "00000000-0000-4000-8000-000000000002",
      activeConnectionSeq: 1,
      assertHeld: () => Promise.resolve(),
      runFenced: <T>(db: TestDb, fn: (tx: import("@/server/task-state/tx").Tx) => Promise<T>) =>
        db.transaction(fn),
    })),
  };
});

vi.mock("@/server/runtime/commands", async () => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(
      async (_runtimeId, _command, _timeoutMs, _authority, commandId, beforeDispatch) => {
        await beforeDispatch?.();
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: commandId ?? "test",
          accepted: true,
        };
      },
    ),
  };
});

// The manager respawn branch builds the manager's initial prompt via a dynamic
// `import("@/server/engine/manager")`. Stub only that (heavy DB+file) call so
// these tests exercise runtime SELECTION, not prompt assembly; every other
// export stays real.
vi.mock("@/server/engine/manager", async () => {
  const actual =
    await vi.importActual<typeof import("@/server/engine/manager")>("@/server/engine/manager");
  return {
    ...actual,
    buildManagerContext: vi.fn(() => Promise.resolve("test-manager-context")),
  };
});

import { isRuntimeConnected } from "@/server/runtime/connection";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import {
  resolveTaskRuntime,
  resolveTaskRuntimeCandidates,
  pinTaskRuntime,
  selectAccountScopedConnectedRuntime,
  isRuntimeReachableByProject,
  lockRuntimeReachabilityForProject,
  taskBaseBranch,
  isRuntimeEligibleForTask,
  lockRuntimeEligibilityForTask,
} from "@/server/engine/runtime-pinning";
import { respawnAgent } from "@/server/engine/lifecycle";
import { McpToolError } from "@/server/engine/delivery";
import { createTaskWithLifecycle } from "@/server/task-state/create";

beforeEach(() => {
  process.env.VITEST = "true";
  process.env.MCP_SESSION_JWT_SECRET = "test-mcp-jwt-secret-min-16-chars!!";
  process.env.UNC_PUBLIC_URL = "http://127.0.0.1:3000";
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
  vi.mocked(sendRuntimeCommand).mockReset();
  vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
    await runSendBoundary(args);
    return {
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "commandAck",
      commandId: args[4] ?? "test",
      accepted: true,
    };
  });
});

async function markRuntimeConnected(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  runtimeId: string,
): Promise<void> {
  await db
    .update(runtimes)
    .set({
      status: "connected",
      connectionLeaseAt: new Date(),
      activeConnectionId: "00000000-0000-4000-8000-000000000002",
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
  markRuntimeReady(runtimeId, "00000000-0000-4000-8000-000000000002", 1);
}

async function scaffoldRespawnTask(db: TestDb, options: ScaffoldOpts) {
  const task = await scaffoldTask(db, options);
  await seedVerifiedGitTaskAgents(db, task);
  vi.spyOn(RuntimeGitProvider.prototype, "probe").mockImplementation(function (
    this: RuntimeGitProvider,
  ) {
    if (this.repository.repoUrl !== FIXTURE_GIT_ROUTE.repoUrl)
      throw new Error("Unexpected respawn repository");
    return Promise.resolve({
      gitProvider: "github",
      defaultBranch: "main",
      repoId: FIXTURE_GIT_ROUTE.verifiedOwner.repositoryId,
    });
  });
  return task;
}

async function seedErroredRuntimeAgent(
  db: TestDb,
  input: { projectId: string; taskId: string; runtimeId: string; roleId: string; wireName: string },
): Promise<number> {
  const [agent] = await db
    .insert(agents)
    .values({
      taskId: input.taskId,
      executionProjectId: input.projectId,
      executionRepo: {
        kind: "git",
        projectId: input.projectId,
        ...FIXTURE_GIT_ROUTE,
        effectiveRepoUrl: FIXTURE_GIT_ROUTE.repoUrl,
        defaultBranch: "main",
        gitProvider: "github",
        readOnly: false,
      },
      runtimeId: input.runtimeId,
      roleId: input.roleId,
      state: "errored",
      agentConfig: { type: "claude", model: "opus" },
      worktreePath: "",
      branchName: "",
      wireName: input.wireName,
      instanceIndex: 1,
      turnIncarnationId: crypto.randomUUID(),
    })
    .returning({ id: agents.id });
  if (!agent) throw new Error(`failed to insert ${input.wireName} agent`);
  await seedAgentLifecycleProjection(db, agent.id);
  return agent.id;
}

describe("taskBaseBranch", () => {
  it("returns the task's baseBranch when set, ignoring the project default", () => {
    const branch = taskBaseBranch({ baseBranch: "feature-base" }, { defaultBranch: "main" });
    expect(branch).toBe("feature-base");
  });

  it("falls back to the project's defaultBranch when task.baseBranch is null", () => {
    const branch = taskBaseBranch({ baseBranch: null }, { defaultBranch: "main" });
    expect(branch).toBe("main");
  });
});

describe("resolveTaskRuntime", () => {
  it("resolves per pin/connectivity/explicit-runtime state across all combinations", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // --- variant: returns the pinned runtime when connected ---
      {
        const s = await scaffoldTask(db, {
          withWorker: false,
        });
        const { runtimeId } = await createTestRuntime(db, {
          accountId: s.accountId,
          assigneeUserId: s.userId,
        });
        await markRuntimeConnected(db, runtimeId);
        await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));

        const taskRow = must(
          (await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0],
          "task not found",
        );
        const rt = await resolveTaskRuntime(db, taskRow);
        expect(rt.id).toBe(runtimeId);

        // Offboarding deletes the Dedicated runtime; a stale pin cannot send.
        await db.delete(runtimes).where(eq(runtimes.id, runtimeId));
        await expect(resolveTaskRuntime(db, taskRow)).rejects.toThrow(/pinned runtime/i);
      }

      // --- variant: throws when the pinned runtime is disconnected ---
      {
        const { runtimeId } = await createTestRuntime(db, {
          accountId: "acct",
        });
        await markRuntimeConnected(db, runtimeId);
        const s = await scaffoldTask(db, {
          withWorker: false,
          withRuntime: { coordinatorRuntimeId: runtimeId },
        });
        await db.update(runtimes).set({ accountId: s.accountId }).where(eq(runtimes.id, runtimeId));
        await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));

        // Mark runtime as disconnected for the live check
        await db
          .update(runtimes)
          .set({ connectionLeaseAt: new Date(0) })
          .where(eq(runtimes.id, runtimeId));

        const taskRow = must(
          (await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0],
          "task not found",
        );
        await expect(resolveTaskRuntime(db, taskRow)).rejects.toThrow(/disconnected/);

        // Restore the default "always connected" implementation for the remaining
        // variants — this test replaced it with a per-runtimeId mockImplementation.
        vi.mocked(isRuntimeConnected).mockReturnValue(true);
      }

      // --- variant: throws when the pinned runtime mismatches an explicitly requested one ---
      {
        const { runtimeId: pinned } = await createTestRuntime(db, {
          accountId: "acct",
          name: "rt-a",
        });
        const { runtimeId: other } = await createTestRuntime(db, {
          accountId: "acct",
          name: "rt-b",
        });
        await markRuntimeConnected(db, pinned);
        await markRuntimeConnected(db, other);
        const s = await scaffoldTask(db, {
          withWorker: false,
          withRuntime: { coordinatorRuntimeId: pinned },
        });
        await db
          .update(runtimes)
          .set({ accountId: s.accountId })
          .where(inArray(runtimes.id, [pinned, other]));
        await db.update(tasks).set({ runtimeId: pinned }).where(eq(tasks.id, s.taskId));

        const taskRow = must(
          (await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0],
          "task not found",
        );
        await expect(resolveTaskRuntime(db, taskRow, { explicitRuntimeId: other })).rejects.toThrow(
          McpToolError,
        );
      }

      // --- variant: returns the explicit runtime when task is unpinned ---
      {
        const { runtimeId } = await createTestRuntime(db, {
          accountId: "acct",
        });
        await markRuntimeConnected(db, runtimeId);
        const s = await scaffoldTask(db, { withWorker: false });
        await db.update(runtimes).set({ accountId: s.accountId }).where(eq(runtimes.id, runtimeId));

        const taskRow = must(
          (await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0],
          "task not found",
        );
        expect(taskRow.runtimeId).toBeNull();
        const rt = await resolveTaskRuntime(db, taskRow, { explicitRuntimeId: runtimeId });
        expect(rt.id).toBe(runtimeId);
      }

      // --- variant: falls back to the first live runtime when unpinned and no explicit ---
      // The fallback path (`resolveTaskRuntime`'s unpinned/no-explicit branch)
      // is scoped to runtimes reachable by the TASK'S OWN account, so the
      // connected runtime must be owned by that account (scaffold's account) to
      // be a candidate — hence `scaffoldTask` first, then a runtime owned by
      // `s.accountId`. The earlier variants left `connected` runtimes behind
      // (owned by the literal "acct", a different account), so clear global
      // connected state first to keep this variant's precondition clean.
      await db.update(runtimes).set({ status: "disconnected" });
      {
        const s = await scaffoldTask(db, { withWorker: false });
        const { runtimeId } = await createTestRuntime(db, {
          accountId: s.accountId,
        });
        await markRuntimeConnected(db, runtimeId);

        const taskRow = must(
          (await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0],
          "task not found",
        );
        const rt = await resolveTaskRuntime(db, taskRow);
        expect(rt.id).toBe(runtimeId);
      }

      // --- variant: the task creator's Dedicated runtime precedes an eligible
      // Shared runtime, regardless of runtime-id ordering ---
      await db.update(runtimes).set({ status: "disconnected" });
      {
        const s = await scaffoldTask(db, { withWorker: false });
        const { runtimeId: accountRuntimeId } = await createTestRuntime(db, {
          accountId: s.accountId,
          id: "aaa-account-runtime",
        });
        const { runtimeId: dedicatedRuntimeId } = await createTestRuntime(db, {
          accountId: s.accountId,
          assigneeUserId: s.userId,
          id: "zzz-personal-runtime",
        });
        await markRuntimeConnected(db, accountRuntimeId);
        await markRuntimeConnected(db, dedicatedRuntimeId);

        const taskRow = must(
          (await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0],
          "task not found",
        );
        const rt = await resolveTaskRuntime(db, taskRow);
        expect(rt.id).toBe(dedicatedRuntimeId);
      }

      // --- variant: throws when no live runtime is available ---
      // Clear connected status again so this variant's "zero live runtimes"
      // precondition holds regardless of account scoping.
      await db.update(runtimes).set({ status: "disconnected" });
      {
        const s = await scaffoldTask(db, { withWorker: false });
        const taskRow = must(
          (await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0],
          "task not found",
        );
        await expect(resolveTaskRuntime(db, taskRow)).rejects.toThrow(/No connected runtime/i);
      }

      // --- variant: cross-tenant isolation — an unpinned task in account B does
      // NOT resolve to account A's runtime, and resolves to B's own once present ---
      await db.update(runtimes).set({ status: "disconnected" });
      {
        // Account A's Shared runtime is the only connected one.
        const sA = await scaffoldTask(db, { withWorker: false });
        const { runtimeId: rtA } = await createTestRuntime(db, {
          accountId: sA.accountId,
          name: "rt-account-a",
        });
        await markRuntimeConnected(db, rtA);

        // Account B's task has no runtime of its own → must refuse rather than
        // borrow A's runtime.
        const sB = await scaffoldTask(db, { withWorker: false });
        const taskB = must(
          (await db.select().from(tasks).where(eq(tasks.id, sB.taskId)).limit(1))[0],
          "task not found",
        );
        await expect(resolveTaskRuntime(db, taskB)).rejects.toThrow(/No connected runtime/i);

        // Give account B its own connected runtime → now it resolves to B's, not A's.
        const { runtimeId: rtB } = await createTestRuntime(db, {
          accountId: sB.accountId,
          name: "rt-account-b",
        });
        await markRuntimeConnected(db, rtB);
        const rt = await resolveTaskRuntime(db, taskB);
        expect(rt.id).toBe(rtB);
        expect(rt.id).not.toBe(rtA);
      }

      // --- variant: the creator's Dedicated runtime is eligible without a Shared host ---
      await db.update(runtimes).set({ status: "disconnected" });
      {
        const s = await scaffoldTask(db, { withWorker: false });
        const { runtimeId } = await createTestRuntime(db, {
          accountId: s.accountId,
          assigneeUserId: s.userId,
          name: "rt-dedicated",
        });
        await markRuntimeConnected(db, runtimeId);

        const taskRow = must(
          (await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0],
          "task not found",
        );
        const rt = await resolveTaskRuntime(db, taskRow);
        expect(rt.id).toBe(runtimeId);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("Dedicated task eligibility", () => {
  it("denies foreign fallback, explicit placement and pinned restart while preserving project collaboration", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const task = await scaffoldTask(db, { withWorker: false });
      const other = await scaffoldTask(db, { withWorker: false });
      await db.insert(members).values({
        id: crypto.randomUUID(),
        organizationId: task.accountId,
        userId: other.userId,
        role: "member",
        createdAt: new Date(),
      });
      const foreign = await createTestRuntime(db, {
        accountId: task.accountId,
        assigneeUserId: other.userId,
      });
      await markRuntimeConnected(db, foreign.runtimeId);
      const [row] = await db.select().from(tasks).where(eq(tasks.id, task.taskId));
      if (!row) throw new Error("missing task");
      expect(await isRuntimeReachableByProject(db, foreign.runtimeId, task.projectId)).toBe(true);
      expect(await isRuntimeEligibleForTask(db, foreign.runtimeId, task.taskId)).toBe(false);
      expect(
        await db.transaction((tx) =>
          lockRuntimeEligibilityForTask(tx, foreign.runtimeId, task.taskId),
        ),
      ).toBe(false);
      await expect(resolveTaskRuntime(db, row)).rejects.toThrow("No connected runtime");
      await expect(
        resolveTaskRuntime(db, row, { explicitRuntimeId: foreign.runtimeId }),
      ).rejects.toThrow("cannot start");
      await db.update(tasks).set({ runtimeId: foreign.runtimeId }).where(eq(tasks.id, task.taskId));
      await expect(
        resolveTaskRuntime(db, { ...row, runtimeId: foreign.runtimeId }),
      ).rejects.toThrow("Pinned runtime cannot start");
      expect((await db.select().from(tasks).where(eq(tasks.id, task.taskId)))[0]?.runtimeId).toBe(
        foreign.runtimeId,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("selectAccountScopedConnectedRuntime", () => {
  it("returns only connected runtimes reachable by the account, never another account's, and null when none", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // --- variant: cross-tenant isolation — account B never borrows account A's runtime ---
      {
        const sA = await scaffoldTask(db, { withWorker: false });
        const { runtimeId: rtA } = await createTestRuntime(db, {
          accountId: sA.accountId,
          name: "rt-account-a",
        });
        await markRuntimeConnected(db, rtA);

        // Account B has no runtime of its own yet → null, not A's runtime.
        const sB = await scaffoldTask(db, { withWorker: false });
        expect(await selectAccountScopedConnectedRuntime(db, sB.accountId)).toBeNull();

        // Give B its own connected runtime → resolves to B's, never A's.
        const { runtimeId: rtB } = await createTestRuntime(db, {
          accountId: sB.accountId,
          name: "rt-account-b",
        });
        await markRuntimeConnected(db, rtB);
        const picked = await selectAccountScopedConnectedRuntime(db, sB.accountId);
        expect(picked?.id).toBe(rtB);
        expect(picked?.id).not.toBe(rtA);

        // Account A still resolves to its own.
        const pickedA = await selectAccountScopedConnectedRuntime(db, sA.accountId);
        expect(pickedA?.id).toBe(rtA);
      }

      // --- variant: a Dedicated runtime can serve account-level work ---
      await db.update(runtimes).set({ status: "disconnected" });
      {
        // scaffoldTask seeds `s.userId` as an admin MEMBER of `s.accountId`.
        const s = await scaffoldTask(db, { withWorker: false });
        const { runtimeId } = await createTestRuntime(db, {
          accountId: s.accountId,
          assigneeUserId: s.userId,
          name: "rt-dedicated",
        });
        await markRuntimeConnected(db, runtimeId);

        const picked = await selectAccountScopedConnectedRuntime(db, s.accountId);
        expect(picked?.id).toBe(runtimeId);
      }

      // A connected row with an expired connection lease is skipped.
      await db.update(runtimes).set({ status: "disconnected" });
      {
        const s = await scaffoldTask(db, { withWorker: false });
        const { runtimeId } = await createTestRuntime(db, {
          accountId: s.accountId,
        });
        await markRuntimeConnected(db, runtimeId);
        await db
          .update(runtimes)
          .set({ connectionLeaseAt: new Date(0) })
          .where(eq(runtimes.id, runtimeId));
        expect(await selectAccountScopedConnectedRuntime(db, s.accountId)).toBeNull();
        vi.mocked(isRuntimeConnected).mockReturnValue(true);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("runtime account scope", () => {
  it("fences a Dedicated runtime to its own account across every reachability path", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // The same assignee in two accounts grants no cross-account reachability.
      const a = await scaffoldTask(db, { withWorker: false });
      const bAccountId = ulid();
      await seedAccount(db, {
        id: bAccountId,
        slug: `acct-b-${bAccountId.slice(0, 8).toLowerCase()}`,
        createdAt: new Date(),
      });
      await db.insert(members).values({
        id: ulid(),
        organizationId: bAccountId,
        userId: a.userId,
        role: "admin",
        createdAt: new Date(),
      });
      const b = await scaffoldTask(db, {
        withWorker: false,
        accountId: bAccountId,
        userId: a.userId,
      });

      const { runtimeId: scoped } = await createTestRuntime(db, {
        accountId: a.accountId,
        assigneeUserId: a.userId,
        name: "rt-scoped-to-a",
      });
      await markRuntimeConnected(db, scoped);

      // Candidate selection: A sees it, B does not — despite shared membership.
      expect((await selectAccountScopedConnectedRuntime(db, a.accountId))?.id).toBe(scoped);
      expect(await selectAccountScopedConnectedRuntime(db, bAccountId)).toBeNull();

      // Reachability, unlocked and locked. Both fences must agree, or arming
      // would admit a transition that dispatch then refuses forever.
      expect(await isRuntimeReachableByProject(db, scoped, a.projectId)).toBe(true);
      expect(await isRuntimeReachableByProject(db, scoped, b.projectId)).toBe(false);
      await db.transaction(async (tx) => {
        expect(await lockRuntimeReachabilityForProject(tx, scoped, a.projectId)).toBe(true);
        expect(await lockRuntimeReachabilityForProject(tx, scoped, b.projectId)).toBe(false);
        const [lockedRuntime] = await tx
          .select()
          .from(runtimes)
          .where(eq(runtimes.id, scoped))
          .for("no key update");
        if (!lockedRuntime) throw new Error("scoped runtime missing");
        expect(
          await lockRuntimeReachabilityForProject(tx, scoped, a.projectId, {
            accountId: a.accountId,
            lockedRuntime,
          }),
        ).toBe(true);
        expect(
          await lockRuntimeReachabilityForProject(tx, scoped, b.projectId, {
            accountId: bAccountId,
            lockedRuntime,
          }),
        ).toBe(false);
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("keeps a Shared pin usable after the creator leaves, but refuses the removed actor", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { withWorker: false });
      const { runtimeId } = await createTestRuntime(db, { accountId: fixture.accountId });
      await markRuntimeConnected(db, runtimeId);
      await pinTaskRuntime(db, fixture.taskId, runtimeId);
      const task = must(
        (await db.select().from(tasks).where(eq(tasks.id, fixture.taskId)))[0],
        "task not found",
      );
      const checkPicker = () =>
        assertRuntimeEligible(db, { id: runtimeId }, fixture.accountId, fixture.userId);
      await expect(checkPicker()).resolves.toBeUndefined();
      await db.delete(members).where(eq(members.id, fixture.membershipId));

      expect((await resolveTaskRuntime(db, task)).id).toBe(runtimeId);
      await expect(
        db.transaction((tx) => lockRuntimeEligibilityForTask(tx, runtimeId, task)),
      ).resolves.toBe(true);
      await expect(checkPicker()).rejects.toMatchObject({ code: "FORBIDDEN" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("pinTaskRuntime", () => {
  it("sets/keeps the pin idempotently and rejects re-pinning to a different runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // --- variant: sets runtimeId when null and is idempotent on second call with same id ---
      {
        const { runtimeId } = await createTestRuntime(db, {
          accountId: "acct",
        });
        const s = await scaffoldTask(db, { withWorker: false });

        await pinTaskRuntime(db, s.taskId, runtimeId);
        const after1 = must(
          (
            await db
              .select({ runtimeId: tasks.runtimeId })
              .from(tasks)
              .where(eq(tasks.id, s.taskId))
              .limit(1)
          )[0],
          "task not found",
        );
        expect(after1.runtimeId).toBe(runtimeId);

        await pinTaskRuntime(db, s.taskId, runtimeId);
        const after2 = must(
          (
            await db
              .select({ runtimeId: tasks.runtimeId })
              .from(tasks)
              .where(eq(tasks.id, s.taskId))
              .limit(1)
          )[0],
          "task not found",
        );
        expect(after2.runtimeId).toBe(runtimeId);
      }

      // --- variant: throws when attempting to pin to a different runtime ---
      {
        const { runtimeId: a } = await createTestRuntime(db, {
          accountId: "acct",
          name: "rt-a",
        });
        const { runtimeId: b } = await createTestRuntime(db, {
          accountId: "acct",
          name: "rt-b",
        });
        const s = await scaffoldTask(db, { withWorker: false });
        await pinTaskRuntime(db, s.taskId, a);
        await expect(pinTaskRuntime(db, s.taskId, b)).rejects.toThrow(/different runtime/);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("respawnAgent honors task pin", () => {
  it("resolves the pinned runtime (not liveRts[0]), retains disconnected demand on its pin, and pins on first activation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // --- variant: worker activation lands on the coordinator's runtime, not the first live runtime ---
      {
        // Two connected runtimes: A (the pin) and B (would be liveRts[0] via insertion order).
        const { runtimeId: rtA } = await createTestRuntime(db, {
          accountId: "acct",
          name: "rt-a",
        });
        const { runtimeId: rtB } = await createTestRuntime(db, {
          accountId: "acct",
          name: "rt-b",
        });
        await markRuntimeConnected(db, rtA);
        await markRuntimeConnected(db, rtB);

        const s = await scaffoldRespawnTask(db, {
          coordinatorState: "idle",
          workerState: "unknown",
          withRuntime: { coordinatorRuntimeId: rtA },
        });
        await db
          .update(runtimes)
          .set({ accountId: s.accountId })
          .where(inArray(runtimes.id, [rtA, rtB]));
        await db
          .update(runtimes)
          .set({ accountId: s.accountId })
          .where(inArray(runtimes.id, [rtA, rtB]));
        // Pin the task to runtime A (coordinator's).
        await db.update(tasks).set({ runtimeId: rtA }).where(eq(tasks.id, s.taskId));
        // Worker pre-creation: clear runtimeId, leave wireName etc.
        if (!s.worker) throw new Error("worker not seeded");
        const workerId = s.worker.id;
        await db
          .update(agents)
          .set({ runtimeId: null, branchName: "" })
          .where(eq(agents.id, workerId));

        await db
          .update(projects)
          .set({ branchNameTemplate: "work/{number}-{slug}" })
          .where(eq(projects.id, s.projectId));
        await respawnAgent(db, workerId);

        const after = must(
          (await db.select().from(agents).where(eq(agents.id, workerId)).limit(1))[0],
          "worker not found",
        );
        expect(after.branchName).toBe("work/1-task-1-worker");
        expect(after.runtimeId).toBe(rtA);
        expect(after.runtimeId).not.toBe(rtB);
      }

      // --- variant: refuses to respawn a worker when the pinned runtime is disconnected ---
      {
        const { runtimeId: rtA } = await createTestRuntime(db, {
          accountId: "acct",
          name: "rt-a",
        });
        const { runtimeId: rtB } = await createTestRuntime(db, {
          accountId: "acct",
          name: "rt-b",
        });
        // A is the pin but disconnected; B is connected but irrelevant.
        await db
          .update(runtimes)
          .set({
            status: "disconnected",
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
          .where(eq(runtimes.id, rtA));
        await markRuntimeConnected(db, rtB);
        vi.mocked(isRuntimeConnected).mockImplementation((id: string) => id === rtB);

        const s = await scaffoldRespawnTask(db, {
          coordinatorState: "idle",
          workerState: "unknown",
          withRuntime: { coordinatorRuntimeId: rtA },
        });
        await db
          .update(runtimes)
          .set({ accountId: s.accountId })
          .where(inArray(runtimes.id, [rtA, rtB]));
        await db.update(tasks).set({ runtimeId: rtA }).where(eq(tasks.id, s.taskId));
        if (!s.worker) throw new Error("worker not seeded");
        const workerId = s.worker.id;
        await db
          .update(agents)
          .set({ runtimeId: null, branchName: "" })
          .where(eq(agents.id, workerId));

        await expect(respawnAgent(db, workerId)).resolves.toBeUndefined();

        // Restore the default "always connected" implementation for the remaining
        // variants — this test replaced it with a per-runtimeId mockImplementation.
        vi.mocked(isRuntimeConnected).mockReturnValue(true);
      }

      // --- variant: coordinator respawn stays on the pinned runtime ---
      {
        const { runtimeId: rtA } = await createTestRuntime(db, {
          accountId: "acct",
          name: "rt-a",
        });
        const { runtimeId: rtB } = await createTestRuntime(db, {
          accountId: "acct",
          name: "rt-b",
        });
        await markRuntimeConnected(db, rtA);
        await markRuntimeConnected(db, rtB);

        const s = await scaffoldRespawnTask(db, {
          coordinatorState: "unknown",
          withWorker: false,
          withRuntime: { coordinatorRuntimeId: rtA },
        });
        await db
          .update(runtimes)
          .set({ accountId: s.accountId })
          .where(inArray(runtimes.id, [rtA, rtB]));
        await db.update(tasks).set({ runtimeId: rtA }).where(eq(tasks.id, s.taskId));

        await respawnAgent(db, s.coordinator.id, { manual: true });
        await flushBackgroundWork();

        const after = must(
          (await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1))[0],
          "coordinator not found",
        );
        expect(after.runtimeId).toBe(rtA);
      }

      // --- variant: first activation of a worker on an unpinned task pins the task ---
      // This task is unpinned with no explicit runtime, so respawnAgent resolves
      // via resolveTaskRuntime's fallback path, now scoped to the task's own
      // account — so the connected runtime must be owned by the task's account
      // (scaffold first, then own the runtime by `s.accountId`). The rtA/rtB
      // pairs from the variants above are still marked connected, so clear that
      // global state first for a clean precondition.
      await db.update(runtimes).set({ status: "disconnected" });
      {
        const s = await scaffoldRespawnTask(db, {
          coordinatorState: "idle",
          workerState: "unknown",
        });
        const { runtimeId } = await createTestRuntime(db, {
          accountId: s.accountId,
        });
        await markRuntimeConnected(db, runtimeId);
        // Coordinator carries the runtime the worker will fall back onto.
        await db.update(agents).set({ runtimeId }).where(eq(agents.id, s.coordinator.id));
        // Pre-creation default: worker has no runtimeId, task has no runtimeId.
        if (!s.worker) throw new Error("worker not seeded");
        const workerId = s.worker.id;
        await db
          .update(agents)
          .set({ runtimeId: null, branchName: "" })
          .where(eq(agents.id, workerId));
        await db.update(tasks).set({ runtimeId: null }).where(eq(tasks.id, s.taskId));

        await respawnAgent(db, workerId);

        const taskAfter = must(
          (
            await db
              .select({ runtimeId: tasks.runtimeId })
              .from(tasks)
              .where(eq(tasks.id, s.taskId))
              .limit(1)
          )[0],
          "task not found",
        );
        expect(taskAfter.runtimeId).toBe(runtimeId);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("manager-authority coordinator uses normal task placement", () => {
  it("respawns onto a same-account runtime and retains an offline request without borrowing another account's runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // --- variant: a dead manager respawns onto its own account's connected runtime ---
      {
        const s = await scaffoldRespawnTask(db, { coordinatorState: "unknown", withWorker: false });
        // Manager authority does not exempt a workflow coordinator from task pinning.
        await db
          .update(projects)
          .set({ managerRoleId: s.coordinatorRoleId })
          .where(eq(projects.id, s.projectId));
        await updateTaskPolicy(db, s.taskId, { kind: "manager" });

        const { runtimeId } = await createTestRuntime(db, {
          accountId: s.accountId,
          name: "rt-own",
        });
        await markRuntimeConnected(db, runtimeId);

        await respawnAgent(db, s.coordinator.id, { manual: true });
        await flushBackgroundWork();

        const after = must(
          (await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1))[0],
          "manager agent not found",
        );
        expect(after.runtimeId).toBe(runtimeId);
        // Every workflow coordinator shares its task pin.
        const taskAfter = must(
          (
            await db
              .select({ runtimeId: tasks.runtimeId })
              .from(tasks)
              .where(eq(tasks.id, s.taskId))
              .limit(1)
          )[0],
          "task not found",
        );
        expect(taskAfter.runtimeId).toBe(runtimeId);
        const spawn = vi
          .mocked(sendRuntimeCommand)
          .mock.calls.map((call) => call[1])
          .find((command) => command.type === "SpawnAgent");
        expect(spawn?.type === "SpawnAgent" && spawn.gitConfig?.worktree).toMatchObject({
          type: "Branch",
          branch: "b1",
        });
        expect(
          spawn?.type === "SpawnAgent" && spawn.files.some((file) => file.path.includes("loop")),
        ).toBe(true);
      }

      // --- variant: a manager in account B does NOT pick account A's runtime ---
      await db.update(runtimes).set({ status: "disconnected" });
      {
        // Account A owns the only connected runtime.
        const sA = await scaffoldTask(db, { withWorker: false });
        const { runtimeId: rtA } = await createTestRuntime(db, {
          accountId: sA.accountId,
          name: "rt-account-a",
        });
        await markRuntimeConnected(db, rtA);

        // Account B's offline manager keeps its request until B has a runtime.
        const sB = await scaffoldRespawnTask(db, {
          coordinatorState: "unknown",
          withWorker: false,
        });
        await db
          .update(projects)
          .set({ managerRoleId: sB.coordinatorRoleId })
          .where(eq(projects.id, sB.projectId));
        vi.mocked(sendRuntimeCommand).mockClear();
        await respawnAgent(db, sB.coordinator.id, { manual: true });
        await flushBackgroundWork();
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
        const [request] = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.taskId, sB.taskId));
        expect(request).toMatchObject({ effectKind: "agent_spawn_request", state: "pending" });
        if (!request) throw new Error("missing durable manager spawn request");

        // Give B its own connected runtime → respawns onto B's, never A's.
        const { runtimeId: rtB } = await createTestRuntime(db, {
          accountId: sB.accountId,
          name: "rt-account-b",
        });
        await markRuntimeConnected(db, rtB);
        const retryAt = await effectRetryClock(db, { effectIds: [request.id] });
        await runEffectSweep(db, {
          effectIds: [request.id],
          now: new Date(Math.max(request.availableAt.getTime(), retryAt.getTime())),
        });
        await runEffectSweep(db, { kinds: ["runtime_spawn"], runtimeId: rtB });
        await runEffectSweep(db, { kinds: ["runtime_spawn"], runtimeId: rtB });
        expect(sendRuntimeCommand).toHaveBeenCalledOnce();
        expect(vi.mocked(sendRuntimeCommand).mock.calls[0]?.[0]).toBe(rtB);
        const after = must(
          (await db.select().from(agents).where(eq(agents.id, sB.coordinator.id)).limit(1))[0],
          "manager agent not found",
        );
        expect(after.runtimeId).toBe(rtB);
        expect(after.runtimeId).not.toBe(rtA);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

/** Insert a bare `kind='goal'` queue row owned by `goalTaskId`, mirroring
 * historical task runtime mirroring independently of queue provisioning. */

describe("respawnAgent — goal coordinator (goalie)", () => {
  it("preserves goalie branches, keeps regular starts unchanged, and pins only the task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // A goalie resume without a provider session preserves its local branch.
      {
        const { runtimeId } = await createTestRuntime(db, {
          accountId: "acct",
        });
        await markRuntimeConnected(db, runtimeId);
        const s = await scaffoldRespawnTask(db, {
          coordinatorState: "unknown",
          withWorker: false,
          withRuntime: { coordinatorRuntimeId: runtimeId },
        });
        await db.update(runtimes).set({ accountId: s.accountId }).where(eq(runtimes.id, runtimeId));
        await updateTaskPolicy(db, s.taskId, { kind: "goal", runtimeId });

        await respawnAgent(db, s.coordinator.id, { manual: true });
        await flushBackgroundWork();

        expect(sendRuntimeCommand).toHaveBeenCalledOnce();
        const command = vi.mocked(sendRuntimeCommand).mock.calls[0]?.[1];
        if (command?.type !== "SpawnAgent") throw new Error("expected SpawnAgent command");
        expect(command.gitConfig?.worktree).toMatchObject({
          type: "Branch",
          preserveExistingBranch: true,
        });
        expect(command.gitConfig?.worktree).not.toHaveProperty("localStartPoint");
      }

      // --- variant: does NOT set localStartPoint when respawning a regular (non-goal) task's coordinator ---
      // Reset the call count first: the prior variant already called
      // sendRuntimeCommand once, and this variant's `toHaveBeenCalledOnce()`
      // must observe only ITS OWN call, not the accumulated total.
      vi.mocked(sendRuntimeCommand).mockClear();
      {
        const { runtimeId } = await createTestRuntime(db, {
          accountId: "acct",
        });
        await markRuntimeConnected(db, runtimeId);
        const s = await scaffoldRespawnTask(db, {
          coordinatorState: "unknown",
          withWorker: false,
          withRuntime: { coordinatorRuntimeId: runtimeId },
        });
        await db.update(runtimes).set({ accountId: s.accountId }).where(eq(runtimes.id, runtimeId));
        await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));

        await respawnAgent(db, s.coordinator.id, { manual: true });
        await flushBackgroundWork();

        expect(sendRuntimeCommand).toHaveBeenCalledOnce();
        const command = vi.mocked(sendRuntimeCommand).mock.calls[0]?.[1];
        if (command?.type !== "SpawnAgent") throw new Error("expected SpawnAgent command");
        expect(command.gitConfig?.worktree).not.toHaveProperty("localStartPoint");
      }

      // --- variant: re-pins the task to the newly resolved runtime on respawn ---
      // No call-count assertion below, so no reset needed going forward. But this
      // task is unpinned, so respawn resolves via resolveTaskRuntime's fallback,
      // now scoped to the task's own account — own the connected runtime by the
      // task's account (scaffold first, then `s.accountId`). Clear the connected
      // runtimes left behind by the two variants above first for a clean state.
      await db.update(runtimes).set({ status: "disconnected" });
      {
        const s = await scaffoldRespawnTask(db, {
          coordinatorState: "unknown",
          withWorker: false,
        });
        const { runtimeId } = await createTestRuntime(db, {
          accountId: s.accountId,
        });
        await markRuntimeConnected(db, runtimeId);
        await updateTaskPolicy(db, s.taskId, { kind: "goal" });

        // Respawn resolves a new task pin without changing inert queue bookkeeping.
        await db.update(agents).set({ runtimeId: null }).where(eq(agents.id, s.coordinator.id));

        await respawnAgent(db, s.coordinator.id, { manual: true });
        await flushBackgroundWork();

        const taskAfter = must(
          (
            await db
              .select({ runtimeId: tasks.runtimeId })
              .from(tasks)
              .where(eq(tasks.id, s.taskId))
              .limit(1)
          )[0],
          "task not found",
        );

        expect(taskAfter.runtimeId).toBe(runtimeId);
      }

      // --- variant: steady-state goalie respawn leaves historical queue metadata untouched ---
      {
        const { runtimeId } = await createTestRuntime(db, {
          accountId: "acct",
        });
        await markRuntimeConnected(db, runtimeId);
        const s = await scaffoldRespawnTask(db, {
          coordinatorState: "unknown",
          withWorker: false,
          withRuntime: { coordinatorRuntimeId: runtimeId },
        });
        await db.update(runtimes).set({ accountId: s.accountId }).where(eq(runtimes.id, runtimeId));
        await updateTaskPolicy(db, s.taskId, { kind: "goal", runtimeId });
        // Queue starts unpinned even though the task is already pinned — a
        // steady-state respawn (task pin unchanged) must still re-assert it.

        await respawnAgent(db, s.coordinator.id, { manual: true });
        await flushBackgroundWork();
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("respawnAgent — goal child", () => {
  it("threads the local goal branch to coordinators and workers, but not ordinary workers", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const goal = await scaffoldRespawnTask(db, {
        withWorker: false,
        taskNumber: 500,
        taskSlug: "goal-x",
      });
      await updateTaskPolicy(db, goal.taskId, { kind: "goal" });
      const { runtimeId } = await createTestRuntime(db, {
        accountId: goal.accountId,
      });
      await markRuntimeConnected(db, runtimeId);
      const goalBranch = "unc/goal-x-500/coordinator";

      const childId = crypto.randomUUID();
      await createTaskWithLifecycle(db, {
        commandId: `test:runtime-pinning:goal-child:${childId}`,
        ingress: "browser",
        task: withTaskExecutionPolicy({
          ...(await fixtureCodePin(db, goal.projectId)),
          id: childId,
          projectId: goal.projectId,
          number: 39,
          workflowId: goal.workflowId,
          slug: "design-tokens-theme-system-foun",
          title: "Goal child",
          content: "Goal child",
          kind: "regular",
          goalTaskId: goal.taskId,
          parentTaskId: goal.taskId,
          baseBranch: goalBranch,
          runtimeId,
          createdBy: goal.userId,
          deliveryCode: "required",
          resultRequirement: "required",
        }),
        receipt: { scope: "project", scopeId: goal.projectId },
      });
      await installLegacyTaskStatusPreset(db, childId, "running");

      // A goal child stays kind='regular', but its real goalTaskId points to a
      // distinct goal and its base is that goal's local-only branch.
      const coordinatorId = await seedErroredRuntimeAgent(db, {
        projectId: goal.projectId,
        taskId: childId,
        runtimeId,
        roleId: goal.coordinatorRoleId,
        wireName: "coordinator",
      });

      await respawnAgent(db, coordinatorId, { manual: true, freshBranch: true });
      await flushBackgroundWork();

      expect(sendRuntimeCommand).toHaveBeenCalledOnce();
      let command = vi.mocked(sendRuntimeCommand).mock.calls[0]?.[1];
      if (command?.type !== "SpawnAgent") throw new Error("expected coordinator SpawnAgent");
      expect(command.gitConfig?.worktree).toMatchObject({
        type: "Branch",
        parentBranch: goalBranch,
        localStartPoint: true,
      });

      vi.mocked(sendRuntimeCommand).mockClear();
      const workerId = await seedErroredRuntimeAgent(db, {
        projectId: goal.projectId,
        taskId: childId,
        runtimeId,
        roleId: goal.workerRoleId,
        wireName: "ts",
      });

      await respawnAgent(db, workerId);

      expect(sendRuntimeCommand).toHaveBeenCalledOnce();
      command = vi.mocked(sendRuntimeCommand).mock.calls[0]?.[1];
      if (command?.type !== "SpawnAgent") throw new Error("expected goal-child worker SpawnAgent");
      expect(command.gitConfig?.worktree).toMatchObject({
        type: "Branch",
        parentBranch: goalBranch,
        branch: "unc/design-tokens-theme-system-foun-39/ts",
        localStartPoint: true,
      });

      vi.mocked(sendRuntimeCommand).mockClear();
      const ordinaryTaskId = crypto.randomUUID();
      await createTaskWithLifecycle(db, {
        commandId: `test:runtime-pinning:ordinary:${ordinaryTaskId}`,
        ingress: "browser",
        task: withTaskExecutionPolicy({
          id: ordinaryTaskId,
          projectId: goal.projectId,
          number: 7,
          workflowId: goal.workflowId,
          slug: "ordinary",
          title: "Ordinary task",
          content: "Ordinary task",
          kind: "regular",
          runtimeId,
          createdBy: goal.userId,
          deliveryCode: "required",
          resultRequirement: "required",
        }),
        receipt: { scope: "project", scopeId: goal.projectId },
      });
      await installLegacyTaskStatusPreset(db, ordinaryTaskId, "running");
      const ordinaryWorkerId = await seedErroredRuntimeAgent(db, {
        projectId: goal.projectId,
        taskId: ordinaryTaskId,
        runtimeId,
        roleId: goal.workerRoleId,
        wireName: "ts",
      });

      await respawnAgent(db, ordinaryWorkerId);

      expect(sendRuntimeCommand).toHaveBeenCalledOnce();
      command = vi.mocked(sendRuntimeCommand).mock.calls[0]?.[1];
      if (command?.type !== "SpawnAgent") throw new Error("expected ordinary worker SpawnAgent");
      expect(command.gitConfig?.worktree).toMatchObject({
        type: "Branch",
        parentBranch: "main",
        branch: "unc/ordinary-7/ts",
      });
      expect(command.gitConfig?.worktree).not.toHaveProperty("localStartPoint");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("idle runtime placement", () => {
  it("places on idle runtimes after connected ones within each tier and refuses idle for live callers", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const personal = await createTestRuntime(db, {
        accountId: s.accountId,
        assigneeUserId: s.userId,
        id: "rt-1-dedicated-idle",
      });
      const accountIdle = await createTestRuntime(db, {
        accountId: s.accountId,
        id: "rt-2-account-idle",
      });
      const accountLive = await createTestRuntime(db, {
        accountId: s.accountId,
        id: "rt-3-account-live",
      });
      await db
        .update(runtimes)
        .set({ status: "idle" })
        .where(inArray(runtimes.id, [personal.runtimeId, accountIdle.runtimeId]));
      await markRuntimeConnected(db, accountLive.runtimeId);
      const row = must((await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0], "task");

      // Tier order holds (creator Dedicated before Shared); within the
      // account tier the connected runtime precedes the lower-id idle one.
      expect((await resolveTaskRuntimeCandidates(db, row)).map((rt) => rt.id)).toEqual([
        personal.runtimeId,
        accountLive.runtimeId,
        accountIdle.runtimeId,
      ]);
      expect(
        (await resolveTaskRuntimeCandidates(db, row, { presence: "live" })).map((rt) => rt.id),
      ).toEqual([accountLive.runtimeId]);

      // Explicit selection of an idle runtime is a placement; live refuses it.
      expect(
        (await resolveTaskRuntime(db, row, { explicitRuntimeId: accountIdle.runtimeId })).id,
      ).toBe(accountIdle.runtimeId);
      await expect(
        resolveTaskRuntime(db, row, {
          explicitRuntimeId: accountIdle.runtimeId,
          presence: "live",
        }),
      ).rejects.toThrow("Runtime is idle");

      // A pin on an idle runtime resolves; live refuses it as idle, not disconnected.
      const pinned = { ...row, runtimeId: accountIdle.runtimeId };
      expect((await resolveTaskRuntime(db, pinned)).id).toBe(accountIdle.runtimeId);
      await expect(resolveTaskRuntime(db, pinned, { presence: "live" })).rejects.toThrow(
        /which is idle/,
      );

      // A disconnected runtime is never a placement target.
      await db
        .update(runtimes)
        .set({ status: "disconnected" })
        .where(eq(runtimes.id, accountIdle.runtimeId));
      expect((await resolveTaskRuntimeCandidates(db, row)).map((rt) => rt.id)).toEqual([
        personal.runtimeId,
        accountLive.runtimeId,
      ]);
      await expect(resolveTaskRuntime(db, pinned)).rejects.toThrow(/disconnected/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["idle", "queued"] as const)(
    "persists an inline respawn onto a %s pin without sending",
    async (asleep) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { runtimeId } = await createTestRuntime(db, {
          accountId: "acct",
          name: `rt-${asleep}`,
        });
        const s = await scaffoldTask(db, {
          coordinatorState: "unknown",
          workerState: "unknown",
          withRuntime: { coordinatorRuntimeId: runtimeId },
        });
        await db
          .update(runtimes)
          .set({ accountId: s.accountId, status: asleep })
          .where(eq(runtimes.id, runtimeId));
        await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
        const workerId = must(s.worker, "worker").id;

        await expect(respawnAgent(db, workerId)).resolves.toBeUndefined();
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("places onto a queued runtime like an idle one and names it when a live runtime is needed", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "unknown", workerState: "unknown" });
      const queued = await createTestRuntime(db, {
        accountId: s.accountId,
        id: "rt-1-account-queued",
      });
      const live = await createTestRuntime(db, {
        accountId: s.accountId,
        id: "rt-2-account-live",
      });
      await db.update(runtimes).set({ status: "queued" }).where(eq(runtimes.id, queued.runtimeId));
      await markRuntimeConnected(db, live.runtimeId);
      const row = must((await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0], "task");

      // Connected before asleep within a tier, even though the queued runtime's id sorts first.
      expect((await resolveTaskRuntimeCandidates(db, row)).map((rt) => rt.id)).toEqual([
        live.runtimeId,
        queued.runtimeId,
      ]);
      expect((await resolveTaskRuntime(db, row, { explicitRuntimeId: queued.runtimeId })).id).toBe(
        queued.runtimeId,
      );
      await expect(
        resolveTaskRuntime(db, row, { explicitRuntimeId: queued.runtimeId, presence: "live" }),
      ).rejects.toThrow("Runtime is queued");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
