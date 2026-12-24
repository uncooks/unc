import { defaultProjectRemote, retireProjectRemote } from "@/server/git/project-remotes";
import { attachFixtureRepository } from "../helpers/fixtures";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  agentDataRemovals,
  agents,
  runtimes,
  schedulerServiceWakeups,
  tasks,
  taskStates,
} from "@/server/db/schema";
import {
  agentDataLaunchDecision,
  removalPending,
  requestAgentDataRemoval,
} from "@/server/engine/agent-data-removal";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import type { TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { runSendBoundary } from "../helpers/runtime-command-mocks";
import { settleAgentDataRemoval } from "@/server/engine/agent-data-removal-settlement";
import { sendAgentDataRemovals } from "@/server/engine/agent-data-removal-dispatch";
import { sweepRuntimeAgentData } from "@/server/engine/agent-data-removal-sweep";
import { SessionSupersededError, sessionAuthority } from "@/server/runtime/session-authority";
import {
  PRUNE_BRANCHES_CAPABILITY,
  PRUNE_BRANCHES_MAX_KEEP_BRANCHES,
  type CommandAckMessage,
} from "@/server/runtime/protocol";
import { CommandAckLostError, CommandNotDispatchedError } from "@/server/runtime/command-errors";
import { claimDueWakeups, WakeupLeaseLostError } from "@/server/scheduler/wakeups";
import {
  CLOSURE_CAUSES,
  taskClosureSchema,
  taskOutcomeEnum,
  taskPhaseEnum,
  type AssessMode,
  type PlanGate,
  type TaskClosure,
  type TaskClosureCause,
  type TaskPhase,
} from "@/lib/task-state/axes";
import { checkTaskStateStructuralInvariants } from "@/lib/task-state/invariants";
vi.mock("@/server/runtime/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
  runtimeHasCapability: vi.fn(() => false),
}));

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
  };
});

import { runtimeHasCapability } from "@/server/runtime/connection";
import { CommandAckRejectedError, sendRuntimeCommand } from "@/server/runtime/commands";
import {
  loadBranchKeepSet,
  provenTerminalTaskStateSql,
  pruneRuntimeBranches,
} from "@/server/engine/branch-prune";

function ack(result: NonNullable<CommandAckMessage["result"]>): CommandAckMessage {
  return {
    v: RUNTIME_PROTOCOL_VERSION,
    kind: "commandAck",
    commandId: "test-ack",
    accepted: true,
    result,
  };
}
describe("agent data removal demand", () => {
  it.each([
    {
      result: { done: false, retrySoon: true, error: "session export in flight" },
      delay: 60_000,
      error: null,
    },
    {
      result: { done: false, error: "permission denied" },
      delay: 3_600_000,
      error: "permission denied",
    },
    { result: { done: false }, delay: 3_600_000, error: "Runtime could not remove agent data" },
    { result: null, delay: 60_000, error: null },
  ])(
    "backoffs removal independently of worktree sweeps ($result)",
    async ({ result, delay, error }) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { accountId } = await scaffoldTask(db, { withWorker: false });
        const { runtimeId } = await createTestRuntime(db, { accountId });
        const session = await connectTestRuntime(db, runtimeId);
        const agentId = 2_147_483_647;
        await db.transaction((tx) =>
          requestAgentDataRemoval(tx, [{ agentId, runtimeId, scope: "agent" }]),
        );
        const now = new Date();
        const [lease] = await claimDueWakeups(db, {
          lane: "service",
          now,
          limit: 1,
          localSessions: [session],
        });
        if (!lease) throw new Error("Missing removal service lease");
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          await runSendBoundary(args);
          if (result === null) throw new CommandNotDispatchedError("disconnected");
          return ack(result);
        });
        const onDone = vi.fn();
        await sendAgentDataRemovals(
          {
            db,
            runtimeId,
            leaseToken: lease.leaseToken,
            leaseNow: () => now,
            authority: sessionAuthority(
              runtimeId,
              session.connectionId,
              session.activeConnectionSeq,
            ),
          },
          onDone,
        );
        expect(onDone).not.toHaveBeenCalled();
        expect(vi.mocked(sendRuntimeCommand)).toHaveBeenLastCalledWith(
          runtimeId,
          { type: "RemoveAgent", agentId },
          90_000,
          expect.anything(),
          undefined,
          undefined,
          expect.any(Function),
        );
        expect(await removalPending(db, runtimeId, agentId)).toMatchObject({
          attemptedAt: now,
          retryAt: new Date(now.getTime() + delay),
          lastError: error,
        });
      } finally {
        vi.mocked(sendRuntimeCommand).mockReset();
        await destroyTestDatabase(pglite);
      }
    },
  );
  it.each(["checkout", "agent"] as const)(
    "releases only the exact row and resets an ended provisional session (%s)",
    async (scope) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const task = await scaffoldTask(db, { withWorker: false });
        const { runtimeId } = await createTestRuntime(db, { accountId: task.accountId });
        const agentId = task.coordinator.id;
        const incarnation = randomUUID();
        await db
          .update(agents)
          .set({
            runtimeId,
            state: "working",
            pid: 321,
            turnIncarnationId: incarnation,
            worktreePath: "/checkout",
            devServerId: "dev",
            sessionId: "provisional",
            sessionProvisional: true,
            sessionStartedAt: new Date(),
          })
          .where(eq(agents.id, agentId));
        const request = async (target: typeof scope) =>
          db.transaction((tx) =>
            requestAgentDataRemoval(tx, [{ agentId, runtimeId, scope: target }]),
          );
        await request("checkout");
        const checkout = await removalPending(db, runtimeId, agentId);
        if (!checkout) throw new Error("Missing checkout removal");
        if (scope === "agent") {
          await request("agent");
          await settleAgentDataRemoval(db, checkout, { done: true });
          expect(await removalPending(db, runtimeId, agentId)).toMatchObject({ scope });
          expect((await db.select().from(agents).where(eq(agents.id, agentId)))[0]?.pid).toBe(321);
        }
        const requested = await removalPending(db, runtimeId, agentId);
        if (!requested) throw new Error("Missing removal");
        await settleAgentDataRemoval(db, requested, {
          done: true,
          session: { id: "final", replaces: "provisional", resumable: true },
        });
        expect(await removalPending(db, runtimeId, agentId)).toBeUndefined();
        const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
        expect(agent).toMatchObject({
          state: "unknown",
          pid: null,
          worktreePath: "",
          devServerId: null,
          turnIncarnationId: null,
          runtimeSpawnTerminalIncarnationId: incarnation,
          sessionId: scope === "agent" ? null : "final",
          sessionProvisional: false,
        });
        await db
          .update(agents)
          .set({ turnIncarnationId: randomUUID(), pid: 322 })
          .where(eq(agents.id, agentId));
        await settleAgentDataRemoval(db, requested, { done: true });
        expect((await db.select().from(agents).where(eq(agents.id, agentId)))[0]?.pid).toBe(322);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("does not reset an agent that moved to another runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const task = await scaffoldTask(db, { withWorker: false });
      const { runtimeId } = await createTestRuntime(db, { accountId: task.accountId });
      const { runtimeId: moved } = await createTestRuntime(db, { accountId: task.accountId });
      const agentId = task.coordinator.id;
      const incarnation = randomUUID();
      await db.transaction((tx) =>
        requestAgentDataRemoval(tx, [{ agentId, runtimeId, scope: "agent" }]),
      );
      const row = await removalPending(db, runtimeId, agentId);
      if (!row) throw new Error("Missing removal");
      await db
        .update(agents)
        .set({
          runtimeId: moved,
          state: "working",
          pid: 11,
          turnIncarnationId: incarnation,
          worktreePath: "/new-checkout",
          sessionId: "new-session",
        })
        .where(eq(agents.id, agentId));
      await settleAgentDataRemoval(db, row, { done: true });
      expect(await removalPending(db, runtimeId, agentId)).toBeUndefined();
      expect((await db.select().from(agents).where(eq(agents.id, agentId)))[0]).toMatchObject({
        runtimeId: moved,
        pid: 11,
        turnIncarnationId: incarnation,
        worktreePath: "/new-checkout",
        sessionId: "new-session",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("prioritizes an old failed removal for one fresh attempt rather than refusing the start", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { withWorker: false });
      const { runtimeId } = await createTestRuntime(db, { accountId: fixture.accountId });
      const agentId = fixture.coordinator.id;
      const owner = eq(agentDataRemovals.agentId, agentId);
      const decide = () => db.transaction((tx) => agentDataLaunchDecision(tx, runtimeId, agentId));
      expect(await decide()).toEqual({ kind: "clear" });
      await db.transaction((tx) =>
        requestAgentDataRemoval(tx, [{ agentId, runtimeId, scope: "checkout" }]),
      );
      const oneHourLater = new Date(Date.now() + 60 * 60_000);
      await db
        .update(agentDataRemovals)
        .set({
          attemptedAt: sql`date_trunc('milliseconds', now())`,
          retryAt: oneHourLater,
          lastError: "permission denied",
        })
        .where(owner);
      expect(await decide()).toEqual({ kind: "failed", error: "permission denied" });
      await db
        .update(agentDataRemovals)
        .set({ attemptedAt: sql`date_trunc('milliseconds', now() - interval '61 seconds')` })
        .where(owner);
      expect(await decide()).toMatchObject({ kind: "wait" });
      const prioritized = await removalPending(db, runtimeId, agentId);
      expect(prioritized?.wanted).toBe(true);
      expect(prioritized?.retryAt.getTime()).toBeLessThan(oneHourLater.getTime());
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps the first request time and replaces the identity only when the scope grows", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { accountId } = await scaffoldTask(db, { withWorker: false });
      const { runtimeId } = await createTestRuntime(db, { accountId });
      const checkout = { runtimeId, agentId: 2_147_483_647, scope: "checkout" } as const;
      const agent = { ...checkout, scope: "agent" } as const;
      const read = () => db.transaction((tx) => removalPending(tx, runtimeId, checkout.agentId));
      await db.transaction((tx) => requestAgentDataRemoval(tx, [checkout]));
      const first = await read();
      expect(first?.scope).toBe("checkout");
      expect(
        await db
          .select()
          .from(schedulerServiceWakeups)
          .where(eq(schedulerServiceWakeups.runtimeId, runtimeId)),
      ).toHaveLength(1);

      await db
        .update(agentDataRemovals)
        .set({ lastError: "busy", wanted: true })
        .where(eq(agentDataRemovals.runtimeId, runtimeId));
      await db.transaction((tx) => requestAgentDataRemoval(tx, [checkout]));
      expect(await read()).toMatchObject({ id: first?.id, lastError: "busy" });

      await db.transaction((tx) => requestAgentDataRemoval(tx, [checkout, agent]));
      const raised = await read();
      expect(raised).toMatchObject({
        scope: "agent",
        createdAt: first?.createdAt,
        lastError: null,
        wanted: true,
      });
      expect(raised?.id).not.toBe(first?.id);
      await db.transaction((tx) => requestAgentDataRemoval(tx, [checkout]));
      expect(await read()).toEqual(raised);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

beforeEach(() => {
  vi.mocked(runtimeHasCapability).mockReset().mockReturnValue(false);
  vi.mocked(sendRuntimeCommand).mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});
const PROJECT_REPO_URL = "https://github.com/o/r";
const SNAPSHOT_REPO_URL = "https://example.test/snapshot.git";

function provenBranchRepo(projectId: string, repoUrl = PROJECT_REPO_URL) {
  return {
    kind: "git" as const,
    projectId,
    repoUrl,
    effectiveRepoUrl: repoUrl,
    verifiedOwner: {
      provider: "github" as const,
      forgeOrigin: new URL(repoUrl).origin,
      repositoryId: "123",
    },
    gitProvider: "github" as const,
    defaultBranch: "main",
    readOnly: false,
  };
}

/** One task whose agents carry `<label>/coordinator` and `<label>/worker`. */
async function scaffoldBranchTask(
  db: TestDb,
  label: string,
  runtimes: { coordinator: string; worker?: string },
) {
  const s = await scaffoldTask(db, {
    withWorker: true,
    withRuntime: { coordinatorRuntimeId: runtimes.coordinator, workerRuntimeId: runtimes.worker },
    coordinatorState: "unknown",
    workerState: "unknown",
  });
  if (!s.worker) throw new Error("missing worker");
  await db
    .update(agents)
    .set({ executionRepo: provenBranchRepo(s.projectId) })
    .where(eq(agents.taskId, s.taskId));
  await db
    .update(agents)
    .set({ branchName: `${label}/coordinator` })
    .where(eq(agents.id, s.coordinator.id));
  await db
    .update(agents)
    .set({ branchName: `${label}/worker` })
    .where(eq(agents.id, s.worker.id));
  return { ...s, worker: s.worker };
}

async function closeTask(
  db: TestDb,
  taskId: string,
  closure: { outcome: TaskClosure["outcome"]; cause: TaskClosureCause },
): Promise<void> {
  await db
    .update(taskStates)
    .set({
      phase: "closed",
      outcome: closure.outcome,
      closureCause: closure.cause,
      planGate: "none",
      assessMode: "none",
      finishedAt: new Date("2026-01-02T03:04:05.000Z"),
    })
    .where(eq(taskStates.taskId, taskId));
}

function pruneCalls() {
  return vi.mocked(sendRuntimeCommand).mock.calls.filter(([, c]) => c.type === "PruneBranches");
}

describe("branch pruning during agent data discovery", () => {
  it.each([
    "unsupported",
    "not dispatched",
    "malformed result",
    "rejected command",
    "session superseded",
    "ack lost",
    "lease lost",
  ] as const)("handles %s without losing the sweep deadline", async (mode) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, { accountId: "acct-prune-discovery" });
      const authority = sessionAuthority(runtimeId, "prune-discovery", 1);
      const dueAt = new Date("2026-01-03T03:04:05.000Z");
      const now = new Date("2026-01-03T03:04:06.000Z");
      await db
        .update(runtimes)
        .set({ worktreeSweepDueAt: dueAt })
        .where(eq(runtimes.id, runtimeId));
      vi.mocked(runtimeHasCapability).mockImplementation(
        (_, capability) => mode !== "unsupported" && capability === PRUNE_BRANCHES_CAPABILITY,
      );
      const fatal =
        mode === "session superseded"
          ? new SessionSupersededError()
          : mode === "ack lost"
            ? new CommandAckLostError({
                runtimeId,
                commandId: "prune-ack-lost",
                commandType: "PruneBranches",
                dispatchedAt: now,
                message: "Socket closed before prune acknowledgement",
              })
            : mode === "lease lost"
              ? new WakeupLeaseLostError(runtimeId)
              : null;
      vi.spyOn(console, "info").mockImplementation(() => undefined);
      const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await runSendBoundary(args);
        if (args[1].type === "ListAgentIds") return ack({ ids: [], next: null });
        if (fatal) throw fatal;
        if (mode === "not dispatched") {
          throw new CommandNotDispatchedError("Runtime lacks branch pruning", {
            missingCapabilities: [PRUNE_BRANCHES_CAPABILITY],
          });
        }
        if (mode === "rejected command") throw new CommandAckRejectedError("prune", "Rejected");
        return ack({ malformed: true });
      });

      const pass = sweepRuntimeAgentData(db, {
        authority,
        admission: {},
        observedDueAt: dueAt,
        now: () => Promise.resolve(now),
      });
      if (fatal) await expect(pass).rejects.toBe(fatal);
      else await expect(pass).resolves.toBe(false);

      expect(pruneCalls()).toHaveLength(mode === "unsupported" ? 0 : 1);
      const [runtime] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
      if (fatal) expect(runtime?.worktreeSweepDueAt).toEqual(dueAt);
      else expect(runtime?.worktreeSweepDueAt?.getTime()).toBeGreaterThan(now.getTime());
      if (mode === "rejected command" || mode === "malformed result") {
        expect(warning).toHaveBeenCalledTimes(1);
        expect(warning.mock.calls[0]?.[1]).toMatchObject({
          runtimeId,
          operation: "branch pruning failed",
        });
      } else {
        expect(warning).not.toHaveBeenCalled();
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("branch prune keep set", () => {
  it("keeps every branch of a task not proven terminal, per repo, and nothing else", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, { accountId: "acct-prune-keep" });
      const { runtimeId: otherId } = await createTestRuntime(db, { accountId: "acct-prune-other" });
      const here = { coordinator: runtimeId, worker: otherId };

      // Kept: a live task (its worker runs elsewhere), a task without a state
      // row, a closed success carrying an abandoned-only cause, and an
      // unarchived failure.
      await scaffoldBranchTask(db, "live", here);
      const missing = await scaffoldBranchTask(db, "missing", here);
      await db.delete(taskStates).where(eq(taskStates.taskId, missing.taskId));
      const invalid = await scaffoldBranchTask(db, "invalid", here);
      await closeTask(db, invalid.taskId, { outcome: "success", cause: "pr_closed" });
      const unknown = await scaffoldBranchTask(db, "unknown-cause", here);
      await closeTask(db, unknown.taskId, { outcome: "abandoned", cause: "unknown" });
      const failed = await scaffoldBranchTask(db, "failed", here);
      await closeTask(db, failed.taskId, { outcome: "error", cause: "agent_exit" });

      // Released: proven success, abandonment and an archived failure.
      const success = await scaffoldBranchTask(db, "success", here);
      await closeTask(db, success.taskId, { outcome: "success", cause: "user" });
      const abandoned = await scaffoldBranchTask(db, "abandoned", here);
      await closeTask(db, abandoned.taskId, { outcome: "abandoned", cause: "user" });
      const archived = await scaffoldBranchTask(db, "archived", here);
      await closeTask(db, archived.taskId, { outcome: "error", cause: "agent_exit" });
      await db
        .update(tasks)
        .set({ errorArchivedAt: new Date() })
        .where(eq(tasks.id, archived.taskId));

      // Scope: pinned here with no agent row here is in scope; neither pinned
      // nor running here is not.
      const pinned = await scaffoldBranchTask(db, "pinned", { coordinator: otherId });
      await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, pinned.taskId));
      await scaffoldBranchTask(db, "elsewhere", { coordinator: otherId, worker: otherId });

      // Repo resolution: a git snapshot names its own URL, a scratch agent has
      // no repo, and an empty branch name is no branch.
      const snapshot = await scaffoldBranchTask(db, "snapshot", here);
      await db
        .update(agents)
        .set({
          executionRepo: provenBranchRepo(snapshot.projectId, SNAPSHOT_REPO_URL),
        })
        .where(eq(agents.id, snapshot.coordinator.id));
      await db
        .update(agents)
        .set({ executionRepo: { kind: "scratch", projectId: snapshot.projectId, readOnly: false } })
        .where(eq(agents.id, snapshot.worker.id));
      const blank = await scaffoldBranchTask(db, "blank", here);
      await db.update(agents).set({ branchName: "" }).where(eq(agents.taskId, blank.taskId));

      const keptOnProject = ["failed", "invalid", "live", "missing", "pinned", "unknown-cause"];
      expect(await loadBranchKeepSet(db, runtimeId)).toEqual({
        status: "ok",
        repos: [
          { repoUrl: SNAPSHOT_REPO_URL, keepBranches: ["snapshot/coordinator"] },
          {
            repoUrl: PROJECT_REPO_URL,
            keepBranches: keptOnProject.flatMap((label) => [
              `${label}/coordinator`,
              `${label}/worker`,
            ]),
          },
        ],
        branches: 2 * keptOnProject.length + 1,
      });
      // The other runtime's scope includes the tasks whose workers run there.
      const other = await loadBranchKeepSet(db, otherId);
      expect(other.status === "ok" && other.repos.flatMap((r) => r.keepBranches)).toContain(
        "elsewhere/worker",
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a keep set past the branch cap instead of truncating it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, { accountId: "acct-prune-cap" });
      const live = await scaffoldBranchTask(db, "cap", { coordinator: runtimeId });
      const addAgents = (from: number, to: number) =>
        db.execute(sql`
          INSERT INTO agents (task_id, runtime_id, role_id, state, agent_config,
            worktree_path, branch_name, wire_name, instance_index, execution_repo)
          SELECT a.task_id, a.runtime_id, a.role_id, 'unknown', a.agent_config,
            '', 'bulk/' || g, 'bulk_' || g, 1, a.execution_repo
          FROM agents a, generate_series(${from}::int, ${to}::int) AS g
          WHERE a.id = ${live.coordinator.id}`);
      // Two scaffolded branches plus the bulk reach the cap exactly.
      await addAgents(1, PRUNE_BRANCHES_MAX_KEEP_BRANCHES - 2);
      const atCap = await loadBranchKeepSet(db, runtimeId);
      expect(atCap.status === "ok" && atCap.branches).toBe(PRUNE_BRANCHES_MAX_KEEP_BRANCHES);

      await addAgents(PRUNE_BRANCHES_MAX_KEEP_BRANCHES - 1, PRUNE_BRANCHES_MAX_KEEP_BRANCHES - 1);
      expect(await loadBranchKeepSet(db, runtimeId)).toEqual({
        status: "too_large",
        reason: "branches",
      });
      vi.mocked(runtimeHasCapability).mockImplementation(
        (_rt, capability) => capability === PRUNE_BRANCHES_CAPABILITY,
      );
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      expect(await pruneRuntimeBranches(db, runtimeId)).toEqual({
        status: "skipped",
        reason: "keep_set_too_large",
      });
      expect(pruneCalls()).toHaveLength(0);
      expect(warn.mock.calls.map(([msg]) => String(msg))).toContainEqual(
        expect.stringContaining("keep set exceeds the 50000-branch cap"),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("branch prune dispatch", () => {
  it.each(["changed", "missing"] as const)(
    "skips a parked unproven branch with %s default attachment but does not skip proven scratch",
    async (mode) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { runtimeId } = await createTestRuntime(db, { accountId: "acct-prune-unproven" });
        const task = await scaffoldBranchTask(db, "parked", { coordinator: runtimeId });
        const remote = await defaultProjectRemote(db, task);
        if (!remote) throw new Error("Missing fixture attachment");
        await db.transaction((tx) => retireProjectRemote(tx, remote, "retiring"));
        await db.transaction((tx) => retireProjectRemote(tx, remote, "retired"));
        if (mode === "changed")
          await attachFixtureRepository(db, task, {
            repoUrl: "https://github.com/different/repo",
            forgeRepoId: "456",
          });
        await db
          .update(agents)
          .set({ executionRepo: null, worktreePath: "" })
          .where(eq(agents.id, task.worker.id));
        vi.mocked(runtimeHasCapability).mockImplementation(
          (_rt, capability) => capability === PRUNE_BRANCHES_CAPABILITY,
        );
        vi.mocked(sendRuntimeCommand).mockResolvedValue(
          ack({ deleted: 0, failed: 0, reposSkipped: 0 }),
        );
        expect(await loadBranchKeepSet(db, runtimeId)).toEqual({ status: "unproven_repository" });
        await pruneRuntimeBranches(db, runtimeId);
        expect(pruneCalls()).toHaveLength(0);

        await db
          .update(agents)
          .set({ executionRepo: { kind: "scratch", projectId: task.projectId, readOnly: false } })
          .where(eq(agents.id, task.worker.id));
        await pruneRuntimeBranches(db, runtimeId);
        expect(pruneCalls().map(([, command]) => command)).toEqual([
          {
            type: "PruneBranches",
            repos: [{ repoUrl: PROJECT_REPO_URL, keepBranches: ["parked/coordinator"] }],
          },
        ]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("provenTerminalTaskStateSql", () => {
  type Violation =
    | "none"
    | { phase: TaskPhase }
    | "finishedAt"
    | "planGate"
    | "assessMode"
    | "cycle"
    | "revision"
    | "missingRow";
  interface MatrixRow {
    idx: number;
    missing: boolean;
    phase: TaskPhase;
    outcome: string | null;
    closureCause: string | null;
    planGate: PlanGate;
    assessMode: AssessMode;
    finishedAt: Date | null;
    cycle: number;
    revision: number;
    errorArchived: boolean;
  }

  /** The TypeScript reading of the same proof: closure parse, invariants, terminal rule. */
  function provenTerminalReference(row: MatrixRow): boolean {
    if (row.missing) return false;
    let closure: TaskClosure | null = null;
    if (row.outcome !== null || row.closureCause !== null) {
      const parsed = taskClosureSchema.safeParse({ outcome: row.outcome, cause: row.closureCause });
      if (!parsed.success) return false;
      closure = parsed.data;
    }
    const violations = checkTaskStateStructuralInvariants({
      revision: row.revision,
      cycle: row.cycle,
      phase: row.phase,
      outcome: closure?.outcome ?? null,
      closure,
      planGate: row.planGate,
      assessMode: row.assessMode,
      finishedAt: row.finishedAt,
    });
    if (violations.length > 0 || row.phase !== "closed" || closure === null) return false;
    switch (closure.outcome) {
      case "success":
      case "abandoned":
        return true;
      case "error":
        return row.errorArchived;
    }
  }

  it("agrees with taskClosureSchema, the structural invariants and the terminal rule", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const outcomes = [...taskOutcomeEnum, null, "bogus"];
      const causes = [...new Set(Object.values(CLOSURE_CAUSES).flat()), null, "bogus"];
      const violations: Violation[] = [
        "none",
        ...taskPhaseEnum.filter((phase) => phase !== "closed").map((phase) => ({ phase })),
        "finishedAt",
        "planGate",
        "assessMode",
        "cycle",
        "revision",
        "missingRow",
      ];
      const finishedAt = new Date("2026-01-02T03:04:05.000Z");
      const rows: MatrixRow[] = [];
      for (const outcome of outcomes)
        for (const closureCause of causes)
          for (const violation of violations)
            for (const errorArchived of [false, true])
              rows.push({
                idx: rows.length,
                missing: violation === "missingRow",
                phase: typeof violation === "object" ? violation.phase : "closed",
                outcome,
                closureCause,
                planGate: violation === "planGate" ? "authoring" : "none",
                assessMode: violation === "assessMode" ? "dormant" : "none",
                finishedAt: violation === "finishedAt" ? null : finishedAt,
                cycle: violation === "cycle" ? 0 : 1,
                revision: violation === "revision" ? 0 : 1,
                errorArchived,
              });
      const taskRows = rows.map((row) => ({
        idx: row.idx,
        error_archived_at: row.errorArchived ? finishedAt.toISOString() : null,
      }));
      const stateRows = rows
        .filter((row) => !row.missing)
        .map((row) => ({
          idx: row.idx,
          phase: row.phase,
          outcome: row.outcome,
          closure_cause: row.closureCause,
          plan_gate: row.planGate,
          assess_mode: row.assessMode,
          finished_at: row.finishedAt?.toISOString() ?? null,
          cycle: row.cycle,
          lifecycle_version: row.revision,
        }));
      // Aliases named after the real tables bind the predicate's qualified
      // column references to rows the table's CHECK constraints would refuse.
      const result = await db.execute<{ idx: number; proven: boolean | null }>(sql`
        SELECT tasks.idx, ${provenTerminalTaskStateSql} AS proven
        FROM jsonb_to_recordset(${JSON.stringify(taskRows)}::jsonb)
          AS tasks(idx int, error_archived_at timestamptz)
        LEFT JOIN jsonb_to_recordset(${JSON.stringify(stateRows)}::jsonb)
          AS task_states(idx int, phase text, outcome text, closure_cause text, plan_gate text,
            assess_mode text, finished_at timestamptz, cycle int, lifecycle_version int)
          ON task_states.idx = tasks.idx
        ORDER BY tasks.idx`);

      expect(result.rows).toHaveLength(rows.length);
      const mismatches = rows.filter(
        (row) => result.rows[row.idx]?.proven !== provenTerminalReference(row),
      );
      expect(mismatches).toEqual([]);
      // Every outcome reaches both answers, so the agreement is not vacuous.
      for (const outcome of taskOutcomeEnum) {
        const answers = rows
          .filter((row) => row.outcome === outcome)
          .map((row) => provenTerminalReference(row));
        expect(new Set(answers)).toEqual(new Set([true, false]));
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("checkout removal preserves the shutdown record", () => {
  const at = new Date("2026-10-16T02:55:00.000Z");
  const cases = [
    {
      label: "a completed shutdown",
      markers: { shutdownRequestedAt: at },
      shutdownRequestedAt: at,
    },
    {
      label: "a shutdown interrupted mid-dream",
      markers: { shutdownRequestedAt: at, dreamingRequestedAt: new Date(at.getTime() + 1_000) },
      shutdownRequestedAt: at,
    },
    {
      label: "a stop still waiting in the dream queue",
      markers: { dreamingQueuedAt: at },
      shutdownRequestedAt: at,
    },
    {
      label: "a dormancy dream without a stop request",
      markers: { dreamingRequestedAt: at },
      shutdownRequestedAt: null,
    },
  ] as const;

  it.each(cases)("$label", async ({ markers, shutdownRequestedAt }) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { withWorker: false });
      const { runtimeId } = await createTestRuntime(db, { accountId: fixture.accountId });
      const id = fixture.coordinator.id;
      await db
        .update(agents)
        .set({
          runtimeId,
          turnIncarnationId: randomUUID(),
          state: "unknown",
          worktreePath: "/checkout",
          ...markers,
        })
        .where(eq(agents.id, id));
      await db.transaction((tx) =>
        requestAgentDataRemoval(tx, [{ agentId: id, runtimeId, scope: "checkout" }]),
      );
      const removal = await removalPending(db, runtimeId, id);
      if (!removal) throw new Error("Missing checkout removal");
      await settleAgentDataRemoval(db, removal, { done: true });
      const [row] = await db.select().from(agents).where(eq(agents.id, id));
      expect(row).toMatchObject({
        state: "unknown",
        worktreePath: "",
        shutdownRequestedAt,
        dreamingRequestedAt: null,
        dreamingQueuedAt: null,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
