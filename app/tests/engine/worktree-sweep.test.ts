import { defaultProjectRemote, retireProjectRemote } from "@/server/git/project-remotes";
import { attachFixtureRepository } from "../helpers/fixtures";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
/**
 * Integration tests for the worktree retention sweeper's IO-touching paths and
 * pure-but-non-classify helpers: the `agents ⋈ tasks ⋈ projects` DB join, the
 * kill-switch, the per-run delete cap, runtime-failure isolation, the
 * nullable byte-tally rendering, candidate ordering, and the path/entry
 * corroboration guard.
 *
 * `classifyWorktree`'s decision table itself is covered purely (no IO) in
 * `worktree-sweep-classify.test.ts`.
 *
 * Context: sizing a worktree tree is expensive (155.87s over 8.76M files on
 * the real host, against a 30s command timeout), so the sweeper always sends
 * `includeSizes: false` and `sizeBytes` is normally `null`. Summing nulls as
 * zero would print "0 bytes reclaimable" when the truth is "nobody measured"
 * — the `ByteTally`/`formatTally` tests exist specifically to catch that lie.
 */
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  accounts,
  agentDataRemovals,
  forkSpawnAttempts,
  gitPushRequests,
  agents,
  projects,
  schedulerServiceWakeups,
  tasks,
  taskEffects,
  taskStates,
} from "@/server/db/schema";
import {
  agentDataLaunchDecision,
  removalPending,
  requestAgentDataRemoval,
} from "@/server/engine/agent-data-removal";
import { ulid } from "ulid";
import type { AgentConfig } from "@/server/db/json-types";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import type { TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { runSendBoundary } from "../helpers/runtime-command-mocks";
import { settleAgentDataRemoval } from "@/server/engine/agent-data-removal-settlement";
import { removalHeld, sendAgentDataRemovals } from "@/server/engine/agent-data-removal-dispatch";
import { sessionAuthority } from "@/server/runtime/session-authority";
import {
  PRUNE_BRANCHES_CAPABILITY,
  PRUNE_BRANCHES_MAX_KEEP_BRANCHES,
  type CommandAckMessage,
  type RetainedEntry,
  type RuntimeCommandBody,
  type WorktreeEntry,
} from "@/server/runtime/protocol";
import { SessionSupersededError } from "@/server/runtime/session-authority";
import {
  CommandAckLostError,
  CommandAckTimeoutError,
  CommandNotDispatchedError,
} from "@/server/runtime/command-errors";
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

// The suite asserts the default per-run cap; cap-specific behaviour reloads the
// module with an explicit value. An ambient setting must not leak in.
vi.hoisted(() => {
  delete process.env.WORKTREE_SWEEP_MAX_DELETES;
});

// ——— Mocks ———
// Keep the real (pure) command builders; only stub the network-sending call
// and the connected-runtime-id lookup so we control exactly what each
// "runtime" reports back, without any WebSocket plumbing.

vi.mock("@/server/runtime/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
  runtimeHasCapability: vi.fn(() => false),
  getConnectedRuntimeIds: vi.fn((): string[] => []),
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

import { getConnectedRuntimeIds, runtimeHasCapability } from "@/server/runtime/connection";
import { PRUNE_BRANCHES_ACK_TIMEOUT_MS, sendRuntimeCommand } from "@/server/runtime/commands";
import { loadBranchKeepSet, provenTerminalTaskStateSql } from "@/server/engine/branch-prune";
import {
  classifyWorktree,
  formatTally,
  pathMatchesEntry,
  sortCandidates,
  splitSweepCap,
  sweepWorktrees,
  WORKTREE_SWEEP_GRACE_MS,
  WORKTREE_SWEEP_MAX_DELETES,
  type ByteTally,
  type SweepCandidate,
} from "@/server/engine/worktree-sweep";

function ack(result: NonNullable<CommandAckMessage["result"]>): CommandAckMessage {
  return {
    v: RUNTIME_PROTOCOL_VERSION,
    kind: "commandAck",
    commandId: "test-ack",
    accepted: true,
    result,
  };
}

function listWorktreesAck(
  entries: WorktreeEntry[],
  unparsed: { repo: string; name: string }[] = [],
  nextCursor: string | null = null,
): CommandAckMessage {
  return ack({ entries, unparsed, nextCursor });
}

function removeWorktreeCalls(): { runtimeId: string; command: RuntimeCommandBody }[] {
  return vi
    .mocked(sendRuntimeCommand)
    .mock.calls.filter(([, command]) => command.type === "RemoveWorktree")
    .map(([runtimeId, command]) => ({ runtimeId, command }));
}

/** A path that satisfies `pathMatchesEntry` for `{repo, agentId}`. */
function mkWirePath(repo: string, agentId: number): string {
  return `/data/repos/worktrees/${repo}/${String(agentId)}`;
}

async function assignSweepOwner(
  db: TestDb,
  taskId: string,
  runtimeId: string,
  bucket: string | null = "r",
): Promise<void> {
  await db
    .update(agents)
    .set({
      runtimeId,
      worktreePath:
        bucket === null
          ? ""
          : sql`'/data/repos/worktrees/' || ${bucket} || '/' || ${agents.id}::text`,
    })
    .where(eq(agents.taskId, taskId));
}

function tally(measuredBytes: number, measured: number, unmeasured: number): ByteTally {
  return { measuredBytes, measured, unmeasured };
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

  it("holds only recent source forks and pushes sent to the exact checkout", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { withWorker: true });
      const { runtimeId } = await createTestRuntime(db, { accountId: fixture.accountId });
      const agentId = fixture.coordinator.id;
      const worker = fixture.worker;
      if (!worker) throw new Error("Missing fork target");
      const incarnation = randomUUID();
      const path = "/exact-checkout";
      await db
        .update(agents)
        .set({ runtimeId, turnIncarnationId: incarnation, worktreePath: path })
        .where(eq(agents.id, agentId));
      await db.transaction((tx) =>
        requestAgentDataRemoval(tx, [{ agentId, runtimeId, scope: "agent" }]),
      );
      const row = await removalPending(db, runtimeId, agentId);
      if (!row) throw new Error("Missing removal");
      const createdAt = row.createdAt;
      const at = (delta: number) => new Date(createdAt.getTime() + delta);
      const attemptId = randomUUID();
      await db.insert(forkSpawnAttempts).values({
        attemptId,
        rootAttemptId: attemptId,
        demandOrderId: attemptId,
        taskId: fixture.taskId,
        agentId: worker.id,
        runtimeId,
        generation: 0,
        incarnation: randomUUID(),
        runtimeCommandId: randomUUID(),
        sourceAgentId: agentId,
        sourceSessionId: "source",
        state: "waiting_slot",
        createdAt,
        repoExpiries: [],
      });
      const quarterHour = 15 * 60_000;
      expect(await removalHeld(db, row, at(quarterHour - 1))).toBe(true);
      expect(await removalHeld(db, row, at(quarterHour))).toBe(false);
      await db
        .update(forkSpawnAttempts)
        .set({ state: "captured" })
        .where(eq(forkSpawnAttempts.attemptId, attemptId));
      const pushId = ulid();
      await db.insert(gitPushRequests).values({
        id: pushId,
        taskId: fixture.taskId,
        projectId: fixture.projectId,
        runtimeId,
        coordinatorAgentId: agentId,
        repoUrl: "https://github.com/example/repo",
        gitProvider: "github",
        defaultBranch: "main",
        branch: "work",
        origin: "manual",
        timeoutSeconds: 30,
        deadlineAt: at(30_000),
        createdAt,
      });
      await db.execute(
        sql`UPDATE git_push_requests SET credential_fence = ${JSON.stringify({
          checkout: {
            worktreePath: path,
            expectedExecutionGeneration: 0,
            expectedSpawnIncarnationId: incarnation,
          },
        })}::jsonb WHERE id = ${pushId}`,
      );
      expect(await removalHeld(db, row, at(1))).toBe(false);
      await db
        .update(gitPushRequests)
        .set({ sendAttempts: 1 })
        .where(eq(gitPushRequests.id, pushId));
      expect(await removalHeld(db, row, at(1))).toBe(false);
      await db
        .update(gitPushRequests)
        .set({ dispatchInstanceId: randomUUID() })
        .where(eq(gitPushRequests.id, pushId));
      expect(await removalHeld(db, row, at(29_999))).toBe(true);
      expect(await removalHeld(db, row, at(30_000))).toBe(false);
      await db
        .update(agents)
        .set({ worktreePath: "/another-checkout" })
        .where(eq(agents.id, agentId));
      expect(await removalHeld(db, row, at(100))).toBe(false);
      await db.update(agents).set({ worktreePath: path }).where(eq(agents.id, agentId));
      await db
        .update(accounts)
        .set({ deletionStartedAt: at(100) })
        .where(eq(accounts.id, fixture.accountId));
      expect(await removalHeld(db, row, at(100))).toBe(false);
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
  vi.mocked(getConnectedRuntimeIds).mockReset().mockReturnValue([]);
  vi.mocked(sendRuntimeCommand).mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const AGED_FINISHED_AT = () => new Date(Date.now() - WORKTREE_SWEEP_GRACE_MS - 60_000);
const WITHIN_GRACE_FINISHED_AT = () => new Date(Date.now() - WORKTREE_SWEEP_GRACE_MS + 60_000);
const TEST_SPAWN_INCARNATION = "00000000-0000-4000-8000-000000000001";

async function setClosedTaskState(
  db: TestDb,
  taskId: string,
  finishedAt: Date,
  outcome: "success" | "abandoned" | "error" = "success",
): Promise<void> {
  await db
    .update(agents)
    .set({ turnIncarnationId: TEST_SPAWN_INCARNATION })
    .where(eq(agents.taskId, taskId));
  await db
    .update(taskStates)
    .set({
      phase: "closed",
      outcome,
      closureCause: "other",
      planGate: "none",
      assessMode: "none",
      finishedAt,
    })
    .where(eq(taskStates.taskId, taskId));
}

// ─────────────────────────────────────────────────────────────────────────
// formatTally / ByteTally — pure, no IO. Highest-value coverage per the
// addendum: a null size must never render as a bare "0 B".
// ─────────────────────────────────────────────────────────────────────────

describe("formatTally", () => {
  it("truly empty (no candidates at all) renders '0 B'", () => {
    expect(formatTally(tally(0, 0, 0))).toBe("0 B");
  });

  it("nothing measured renders 'size not measured (N dir(s))'", () => {
    expect(formatTally(tally(0, 0, 3))).toBe("size not measured (3 dir(s))");
  });

  it("all measured renders a real byte figure with no 'not measured' text", () => {
    const rendered = formatTally(tally(2048, 2, 0));
    expect(rendered).toBe("2.0 KB");
    expect(rendered).not.toContain("not measured");
  });

  it("mixed renders 'X across N dir(s), M more not measured'", () => {
    expect(formatTally(tally(1024, 1, 2))).toBe("1.0 KB across 1 dir(s), 2 more not measured");
  });

  it("REGRESSION GUARD: a single unmeasured entry never renders as a bare '0 B' — the specific lie the nullable tally exists to prevent", () => {
    const rendered = formatTally(tally(0, 0, 1));
    expect(rendered).not.toBe("0 B");
    expect(rendered).toContain("not measured");
    expect(rendered).toBe("size not measured (1 dir(s))");
  });
});

// ─────────────────────────────────────────────────────────────────────────
// sortCandidates — pure, no IO.
// ─────────────────────────────────────────────────────────────────────────

function mkCandidate(
  agentId: number,
  opts: { sizeBytes: number | null; hasGitdir: boolean; repo?: string; path?: string },
): SweepCandidate {
  const repo = opts.repo ?? "r";
  const path = opts.path ?? mkWirePath(repo, agentId);
  return {
    runtimeId: "rt",
    entry: { repo, agentId, sizeBytes: opts.sizeBytes, hasGitdir: opts.hasGitdir, path },
    decision: "sweep-aged",
    path,
    repository: null,
    expectedOwner: {
      agentId: String(agentId),
      executionGeneration: 0,
      spawnIncarnationId: "00000000-0000-4000-8000-000000000001",
    },
  };
}

describe("sortCandidates", () => {
  it("all-measured: sorts biggest sizeBytes first", () => {
    const candidates = [
      mkCandidate(1, { sizeBytes: 100, hasGitdir: true }),
      mkCandidate(2, { sizeBytes: 500, hasGitdir: true }),
      mkCandidate(3, { sizeBytes: 10, hasGitdir: false }),
    ];
    sortCandidates(candidates);
    expect(candidates.map((c) => c.entry.agentId)).toEqual([2, 1, 3]);
  });

  it("all-unmeasured: orphans (hasGitdir:false) first, then agentId ascending", () => {
    const candidates = [
      mkCandidate(30, { sizeBytes: null, hasGitdir: true }),
      mkCandidate(5, { sizeBytes: null, hasGitdir: false }),
      mkCandidate(20, { sizeBytes: null, hasGitdir: true }),
      mkCandidate(2, { sizeBytes: null, hasGitdir: false }),
    ];
    sortCandidates(candidates);
    // orphans (2, 5) first, ascending; then non-orphans (20, 30), ascending
    expect(candidates.map((c) => c.entry.agentId)).toEqual([2, 5, 20, 30]);
  });

  it("mixed measured/unmeasured is treated as unmeasured throughout — a measured entry's huge size must NOT bump it to the front", () => {
    const candidates = [
      mkCandidate(50, { sizeBytes: 999_999_999, hasGitdir: true }), // huge, but should sort by the proxy, not its size
      mkCandidate(5, { sizeBytes: null, hasGitdir: false }),
      mkCandidate(10, { sizeBytes: null, hasGitdir: true }),
    ];
    sortCandidates(candidates);
    expect(candidates.map((c) => c.entry.agentId)).toEqual([5, 10, 50]);
  });

  it("does not rank a scratch workspace as a delete-first orphan", () => {
    // A repo-less agent's workspace is permanently `hasGitdir: false`, since
    // it has no `.git`, but it is an ordinary
    // per-agent directory, not one of the never-reclaimed orphans the proxy is
    // meant to prioritise. Unlike a real worktree it also cannot be re-cut from
    // a branch if the delete turns out to be premature.
    const candidates = [
      mkCandidate(1, {
        sizeBytes: null,
        hasGitdir: false,
        path: "/repos/agents/1/scratch",
      }),
      mkCandidate(9, { sizeBytes: null, hasGitdir: false }),
      mkCandidate(2, { sizeBytes: null, hasGitdir: true }),
    ];
    sortCandidates(candidates);
    // The genuine orphan (9) first; the scratch dir sorts with the normal
    // entries by agentId.
    expect(candidates.map((c) => c.entry.agentId)).toEqual([9, 1, 2]);
  });

  it("all-orphan, all-unmeasured: pure agentId ascending", () => {
    const candidates = [
      mkCandidate(9, { sizeBytes: null, hasGitdir: false }),
      mkCandidate(1, { sizeBytes: null, hasGitdir: false }),
      mkCandidate(5, { sizeBytes: null, hasGitdir: false }),
    ];
    sortCandidates(candidates);
    expect(candidates.map((c) => c.entry.agentId)).toEqual([1, 5, 9]);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// pathMatchesEntry — pure, no IO. The corroboration guard.
// ─────────────────────────────────────────────────────────────────────────

describe("pathMatchesEntry", () => {
  const entry: WorktreeEntry = {
    repo: "r",
    agentId: 42,
    sizeBytes: null,
    hasGitdir: true,
    path: "unused",
  };

  it("accepts a path ending in /worktrees/<repo>/<agentId>", () => {
    expect(pathMatchesEntry("/data/repos/worktrees/r/42", entry)).toBe(true);
  });

  it("accepts any prefix before /worktrees/<repo>/<agentId>", () => {
    expect(pathMatchesEntry("/completely/different/root/worktrees/r/42", entry)).toBe(true);
  });

  it("accepts only the matching agents bucket scratch workspace", () => {
    const scratch = { ...entry, repo: "agents", hasGitdir: false };
    expect(pathMatchesEntry("/repos/agents/42/scratch", scratch)).toBe(true);
    expect(pathMatchesEntry("/repos/agents/99/scratch", scratch)).toBe(false);
    expect(pathMatchesEntry("/repos/agents/42/scratch/extra", scratch)).toBe(false);
    expect(pathMatchesEntry("/repos/agents/42", scratch)).toBe(false);
    expect(pathMatchesEntry("/repos/agents/42/scratch", entry)).toBe(false);
    expect(pathMatchesEntry("/repos/worktrees/agents/42", scratch)).toBe(true);
  });

  it("rejects a mismatched agentId", () => {
    expect(pathMatchesEntry("/data/repos/worktrees/r/99", entry)).toBe(false);
  });

  it("rejects a mismatched repo", () => {
    expect(pathMatchesEntry("/data/repos/worktrees/other-repo/42", entry)).toBe(false);
  });

  it("rejects a path with trailing content after the agentId", () => {
    expect(pathMatchesEntry("/data/repos/worktrees/r/42/extra", entry)).toBe(false);
  });

  it("rejects a path missing the /worktrees/ segment entirely", () => {
    expect(pathMatchesEntry("/data/repos/r/42", entry)).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// sweepWorktrees — DB-join / IO-touching paths.
// ─────────────────────────────────────────────────────────────────────────

describe("sweepWorktrees: sizeBytes:null end-to-end — never lies as '0 bytes reclaimable'", () => {
  it("an unmeasured sweep renders as 'not measured' in both the sweepable tally and the deleted-bytes log — never a bare '0 B'", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "completed",
        coordinatorState: "unknown",
      });
      await setClosedTaskState(db, s.taskId, AGED_FINISHED_AT());

      const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
      await assignSweepOwner(db, s.taskId, runtimeId);
      vi.mocked(getConnectedRuntimeIds).mockReturnValue([runtimeId]);
      const entry: WorktreeEntry = {
        repo: "r",
        agentId: s.coordinator.id,
        sizeBytes: null, // includeSizes: false — the production default
        hasGitdir: true,
        path: mkWirePath("r", s.coordinator.id),
      };
      vi.mocked(sendRuntimeCommand).mockImplementation((_runtimeId, command) => {
        if (command.type === "ListWorktrees") return Promise.resolve(listWorktreesAck([entry]));
        return Promise.resolve(ack({}));
      });
      const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);

      const summary = await sweepWorktrees(db);

      expect(summary.sweepable).toBe(1);
      expect(summary.sweepableBytes).toEqual(tally(0, 0, 1));
      expect(summary.deleted).toBe(1);
      expect(summary.deletedBytes).toEqual(tally(0, 0, 1));

      const deletedLine = infoSpy.mock.calls
        .map(([msg]) => String(msg))
        .find((msg) => msg.includes("deleted 1 dir(s)"));
      expect(deletedLine).toBeDefined();
      expect(deletedLine).not.toContain("0 B");
      expect(deletedLine).toContain("not measured");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("sweepWorktrees: includeSizes", () => {
  it("always sends includeSizes: false on ListWorktrees — a regression here reintroduces the 155s sizing walk under a 30s timeout", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      vi.mocked(getConnectedRuntimeIds).mockReturnValue(["rt-sizes"]);
      vi.mocked(sendRuntimeCommand).mockImplementation((_runtimeId, command) => {
        if (command.type === "ListWorktrees") return Promise.resolve(listWorktreesAck([]));
        return Promise.resolve(ack({}));
      });

      const summary = await sweepWorktrees(db);
      expect(summary.includeSizes).toBe(false);

      const listCalls = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(([, c]) => c.type === "ListWorktrees");
      expect(listCalls).toHaveLength(1);
      expect(listCalls[0]?.[1]).toMatchObject({
        type: "ListWorktrees",
        includeSizes: false,
        pageSize: 512,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("sweepWorktrees: orphan deletion — repoUrl entirely absent from the wire payload", () => {
  it("discovers a deleted task's scratch owner only after its runtime reconnects", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      await db.delete(tasks).where(eq(tasks.id, s.taskId));
      expect(await db.select().from(agents).where(eq(agents.id, s.coordinator.id))).toEqual([]);
      vi.mocked(getConnectedRuntimeIds).mockReturnValue([]);
      expect((await sweepWorktrees(db)).deleted).toBe(0);
      const path = "/repos/agents/" + String(s.coordinator.id) + "/scratch";
      vi.mocked(getConnectedRuntimeIds).mockReturnValue(["rt-reconnected"]);
      vi.mocked(sendRuntimeCommand).mockImplementation((_runtime, command) =>
        Promise.resolve(
          command.type === "ListWorktrees"
            ? listWorktreesAck([
                {
                  repo: "agents",
                  agentId: s.coordinator.id,
                  path,
                  hasGitdir: false,
                  sizeBytes: null,
                },
              ])
            : ack({}),
        ),
      );
      expect((await sweepWorktrees(db)).deleted).toBe(1);
      expect(removeWorktreeCalls()).toEqual([
        { runtimeId: "rt-reconnected", command: { type: "RemoveWorktree", worktreePath: path } },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // Consolidated from 2 separate it()s (2 createTestDatabase() calls) into one
  // shared DB. Sub-case 1 references no DB row at all (orphanAgentId 999_999
  // matches no `agents` row); sub-case 2 scaffolds its own fresh task/agent.
  // sweepWorktrees() only ever joins on the agentIds present in the mocked
  // ListWorktrees entries for the current call, so the two sub-cases' entries
  // (and their DB state) never interact. Mocks are explicitly reset between
  // sub-cases (mirroring the outer beforeEach) since `removeWorktreeCalls()`
  // reads accumulated `sendRuntimeCommand` mock.calls.
  it("issues RemoveWorktree with repoUrl OMITTED for an orphan, but WITH repoUrl for a surviving agents row", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // --- sub-case: orphan whose path corroborates — repoUrl omitted (not undefined, not '') ---
      {
        vi.mocked(getConnectedRuntimeIds).mockReset().mockReturnValue(["rt-orphan"]);
        const orphanAgentId = 999_999; // no such agents row
        const orphanEntry: WorktreeEntry = {
          repo: "r",
          agentId: orphanAgentId,
          sizeBytes: null,
          hasGitdir: false,
          path: mkWirePath("r", orphanAgentId),
        };
        vi.mocked(sendRuntimeCommand)
          .mockReset()
          .mockImplementation((_runtimeId, command) => {
            if (command.type === "ListWorktrees")
              return Promise.resolve(listWorktreesAck([orphanEntry]));
            return Promise.resolve(ack({}));
          });

        const summary = await sweepWorktrees(db);

        expect(summary.skippedUndeletable).toBe(0);
        expect(summary.deleted).toBe(1);

        const calls = removeWorktreeCalls();
        expect(calls).toHaveLength(1);
        const command = calls[0]?.command;
        expect(command).toMatchObject({ type: "RemoveWorktree", worktreePath: orphanEntry.path });
        // The load-bearing assertion: the key itself must be absent, not
        // `repoUrl: undefined` (which JSON.stringify would also drop, but the
        // in-memory object matters for anything that inspects it pre-wire) and
        // not `repoUrl: ""`.
        expect(command !== undefined && "repoUrl" in command).toBe(false);
        expect(command !== undefined && "expectedAgentId" in command).toBe(false);
        expect(command !== undefined && "expectedExecutionGeneration" in command).toBe(false);
      }

      // An owned workspace supplies exact execution identity alongside the opaque path.
      {
        const s = await scaffoldTask(db, {
          withWorker: false,
          taskStatus: "completed",
          coordinatorState: "unknown",
        });
        await setClosedTaskState(db, s.taskId, AGED_FINISHED_AT());

        const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
        await assignSweepOwner(db, s.taskId, runtimeId);
        vi.mocked(getConnectedRuntimeIds).mockReset().mockReturnValue([runtimeId]);
        const entry: WorktreeEntry = {
          repo: "r",
          agentId: s.coordinator.id,
          sizeBytes: null,
          hasGitdir: true,
          path: mkWirePath("r", s.coordinator.id),
        };
        vi.mocked(sendRuntimeCommand)
          .mockReset()
          .mockImplementation((_runtimeId, command) => {
            if (command.type === "ListWorktrees") return Promise.resolve(listWorktreesAck([entry]));
            return Promise.resolve(ack({}));
          });

        await sweepWorktrees(db);

        const calls = removeWorktreeCalls();
        expect(calls).toHaveLength(1);
        expect(calls[0]?.command).toMatchObject({
          type: "RemoveWorktree",
          worktreePath: entry.path,
          expectedAgentId: String(s.coordinator.id),
          expectedExecutionGeneration: 0,
          expectedSpawnIncarnationId: TEST_SPAWN_INCARNATION,
        });
        expect(calls[0]?.command).not.toHaveProperty("repoUrl");
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("sweepWorktrees: owner rechecked at the send", () => {
  it("only sends the exact reported path on the owning runtime across split pages", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "completed",
        coordinatorState: "unknown",
      });
      const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
      const { runtimeId: otherRuntimeId } = await createTestRuntime(db, { accountId: s.accountId });
      const bucket = `repo-v1-${"a".repeat(64)}`;
      await setClosedTaskState(db, s.taskId, AGED_FINISHED_AT());
      await assignSweepOwner(db, s.taskId, runtimeId, bucket);
      const entry: WorktreeEntry = {
        repo: bucket,
        agentId: s.coordinator.id,
        sizeBytes: null,
        hasGitdir: true,
        path: mkWirePath(bucket, s.coordinator.id),
      };
      const conflicting = {
        ...entry,
        repo: "legacy-bucket",
        path: mkWirePath("legacy-bucket", s.coordinator.id),
      };
      expect(pathMatchesEntry(conflicting.path, conflicting)).toBe(true);

      vi.mocked(getConnectedRuntimeIds).mockReturnValue([otherRuntimeId, runtimeId]);
      vi.mocked(sendRuntimeCommand).mockImplementation((target, command) => {
        if (command.type === "ListWorktrees" && command.checkPaths)
          return Promise.resolve(
            ack({
              entries: [],
              unparsed: [],
              nextCursor: null,
              missingPaths: [],
              artifactFreePaths: [],
            }),
          );
        if (command.type !== "ListWorktrees") return Promise.resolve(ack({}));
        if (target === otherRuntimeId) return Promise.resolve(listWorktreesAck([entry]));
        return Promise.resolve(
          command.cursor === undefined
            ? listWorktreesAck([conflicting], [], "exact")
            : listWorktreesAck([entry]),
        );
      });

      const summary = await sweepWorktrees(db);

      expect(summary.entriesSeen).toBe(3);
      expect(summary.deleted).toBe(1);
      expect(removeWorktreeCalls()).toEqual([
        {
          runtimeId,
          command: {
            type: "RemoveWorktree",
            worktreePath: entry.path,
            expectedAgentId: String(entry.agentId),
            expectedExecutionGeneration: 0,
            expectedSpawnIncarnationId: TEST_SPAWN_INCARNATION,
          },
        },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // The runtime deletes whatever exact owner the control plane names once
  // nothing runs in the tree, so a verdict taken during the scan must still hold
  // when the RemoveWorktree goes out. The second runtime's scan is the window:
  // the owner changes while the pass is still enumerating.
  it("skips a candidate whose owner was replaced or whose task reopened between scan and dispatch", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const replaced = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "completed",
        coordinatorState: "unknown",
      });
      await setClosedTaskState(db, replaced.taskId, AGED_FINISHED_AT());
      const reopened = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "completed",
        coordinatorState: "unknown",
      });
      await setClosedTaskState(db, reopened.taskId, AGED_FINISHED_AT());
      const untouched = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "completed",
        coordinatorState: "unknown",
      });
      await setClosedTaskState(db, untouched.taskId, AGED_FINISHED_AT());
      const { runtimeId } = await createTestRuntime(db, { accountId: replaced.accountId });
      for (const owner of [replaced, reopened, untouched]) {
        await assignSweepOwner(db, owner.taskId, runtimeId);
      }

      const entries: WorktreeEntry[] = [replaced, reopened, untouched].map((s) => ({
        repo: "r",
        agentId: s.coordinator.id,
        sizeBytes: null,
        hasGitdir: true,
        path: mkWirePath("r", s.coordinator.id),
      }));
      vi.mocked(getConnectedRuntimeIds).mockReturnValue([runtimeId, "rt-later"]);
      vi.mocked(sendRuntimeCommand).mockImplementation(async (target, command) => {
        if (command.type !== "ListWorktrees") return ack({});
        if (target === runtimeId) return listWorktreesAck(entries);
        // A follow-up respawns one agent into its kept tree under a new
        // incarnation and reopens the other task, while the pass still scans.
        await db
          .update(agents)
          .set({ turnIncarnationId: "00000000-0000-4000-8000-000000000002" })
          .where(eq(agents.id, replaced.coordinator.id));
        await db
          .update(taskStates)
          .set({
            phase: "execute",
            outcome: null,
            closureCause: null,
            finishedAt: null,
          })
          .where(eq(taskStates.taskId, reopened.taskId));
        return listWorktreesAck([]);
      });

      const summary = await sweepWorktrees(db);

      expect(summary.ownerChangedBeforeDelete).toBe(2);
      expect(summary.deleted).toBe(1);
      const calls = removeWorktreeCalls();
      expect(calls).toHaveLength(1);
      expect(calls[0]?.command).toMatchObject({
        type: "RemoveWorktree",
        expectedAgentId: String(untouched.coordinator.id),
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("sweepWorktrees: scoped agent workspace", () => {
  it("qualifies the exact reported workspace with the scoped agent’s frozen repository", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "completed",
        coordinatorState: "unknown",
      });
      await setClosedTaskState(db, s.taskId, AGED_FINISHED_AT());
      const targetId = ulid();
      await db.insert(projects).values({
        id: targetId,
        accountId: s.accountId,
        slug: "sweep-target",
      });
      await attachFixtureRepository(
        db,
        { accountId: s.accountId, projectId: targetId },
        {
          repoUrl: "https://github.com/target/sweep",
          defaultBranch: "target-main",
          forgeRepoId: "123",
        },
      );
      const repository = {
        repoUrl: "https://www.github.com/target/sweep",
        verifiedOwner: {
          provider: "github" as const,
          forgeOrigin: "https://github.com",
          repositoryId: "73",
        },
      };
      await db
        .update(agents)
        .set({
          executionProjectId: targetId,
          executionRepo: {
            kind: "git",
            projectId: targetId,
            repoUrl: "https://github.com/target/sweep",
            effectiveRepoUrl: repository.repoUrl,
            verifiedOwner: repository.verifiedOwner,
            defaultBranch: "target-main",
            gitProvider: "github",
            readOnly: true,
          },
        })
        .where(eq(agents.id, s.coordinator.id));

      const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
      await assignSweepOwner(db, s.taskId, runtimeId, "sweep");
      vi.mocked(getConnectedRuntimeIds).mockReturnValue([runtimeId]);
      const entry: WorktreeEntry = {
        repo: "sweep",
        agentId: s.coordinator.id,
        sizeBytes: null,
        hasGitdir: true,
        path: mkWirePath("sweep", s.coordinator.id),
      };
      vi.mocked(sendRuntimeCommand).mockImplementation((_runtimeId, command) => {
        if (command.type === "ListWorktrees") return Promise.resolve(listWorktreesAck([entry]));
        return Promise.resolve(ack({}));
      });

      await sweepWorktrees(db);

      const removes = removeWorktreeCalls();
      expect(removes).toHaveLength(1);
      expect(removes[0]?.runtimeId).toBe(runtimeId);
      expect(removes[0]?.command).toMatchObject({
        type: "RemoveWorktree",
        worktreePath: entry.path,
        expectedAgentId: String(entry.agentId),
        ...repository,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("sweepWorktrees: a path/entry corroboration mismatch is skipped, never deleted", () => {
  it("a path that doesn't match the repo/agentId it was enumerated under lands in skippedUndeletable and issues no RemoveWorktree", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      vi.mocked(getConnectedRuntimeIds).mockReturnValue(["rt-mismatch"]);
      const badEntry: WorktreeEntry = {
        repo: "r",
        agentId: 42,
        sizeBytes: 1234,
        hasGitdir: false,
        path: "/data/repos/worktrees/other-repo/999", // does not match repo="r"/agentId=42
      };
      vi.mocked(sendRuntimeCommand).mockImplementation((_runtimeId, command) => {
        if (command.type === "ListWorktrees") return Promise.resolve(listWorktreesAck([badEntry]));
        return Promise.resolve(ack({}));
      });
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

      const summary = await sweepWorktrees(db);

      expect(summary.sweepable).toBe(1); // still classified sweep-orphan
      expect(summary.skippedUndeletable).toBe(1);
      expect(summary.skippedUndeletableBytes).toEqual(tally(1234, 1, 0));
      expect(summary.deleted).toBe(0);
      expect(removeWorktreeCalls()).toHaveLength(0);
      expect(
        warnSpy.mock.calls.some(
          ([msg]) => typeof msg === "string" && msg.includes("does not match"),
        ),
      ).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("sweepWorktrees: precedence — live agent vetoes an otherwise-sweepable terminal task", () => {
  it("terminal + long-past-grace + agent still live => keep-agent-live, not swept, even with deletion enabled", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "failed",
        coordinatorState: "working", // live
      });
      await setClosedTaskState(db, s.taskId, new Date(Date.now() - WORKTREE_SWEEP_GRACE_MS * 100));

      vi.mocked(getConnectedRuntimeIds).mockReturnValue(["rt-live"]);
      const entry: WorktreeEntry = {
        repo: "r",
        agentId: s.coordinator.id,
        sizeBytes: null,
        hasGitdir: true,
        path: mkWirePath("r", s.coordinator.id),
      };
      vi.mocked(sendRuntimeCommand).mockImplementation((_runtimeId, command) => {
        if (command.type === "ListWorktrees") return Promise.resolve(listWorktreesAck([entry]));
        return Promise.resolve(ack({}));
      });

      const summary = await sweepWorktrees(db);

      expect(summary.kept).toBe(1);
      expect(summary.sweepable).toBe(0);
      expect(summary.deleted).toBe(0);
      expect(removeWorktreeCalls()).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("sweepWorktrees: a failed task's worktree is the user's to reclaim", () => {
  // A failure does not reclaim a worktree, and neither does a timer standing in
  // for one: the user can still resume the failure with the work in that tree.
  // The tree is reclaimed on cancellation of the reopened task or on deletion.
  it("keeps a failed task's directory however far past the grace window it is", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "failed",
        coordinatorState: "unknown",
      });
      await setClosedTaskState(
        db,
        s.taskId,
        new Date(Date.now() - WORKTREE_SWEEP_GRACE_MS * 100),
        "error",
      );

      vi.mocked(getConnectedRuntimeIds).mockReturnValue(["rt-failed"]);
      const entry: WorktreeEntry = {
        repo: "r",
        agentId: s.coordinator.id,
        sizeBytes: null,
        hasGitdir: true,
        path: mkWirePath("r", s.coordinator.id),
      };
      vi.mocked(sendRuntimeCommand).mockImplementation((_runtimeId, command) => {
        if (command.type === "ListWorktrees") return Promise.resolve(listWorktreesAck([entry]));
        return Promise.resolve(ack({}));
      });

      const summary = await sweepWorktrees(db);

      expect(summary.kept).toBe(1);
      expect(summary.sweepable).toBe(0);
      expect(summary.deleted).toBe(0);
      expect(removeWorktreeCalls()).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("sweepWorktrees: non-terminal task kept regardless of age", () => {
  it("a running task is kept even though its agent is in a stopped state", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "running",
        coordinatorState: "unknown", // stopped — proves the veto for row 3 is the task, not the agent
      });

      vi.mocked(getConnectedRuntimeIds).mockReturnValue(["rt-active"]);
      const entry: WorktreeEntry = {
        repo: "r",
        agentId: s.coordinator.id,
        sizeBytes: null,
        hasGitdir: true,
        path: mkWirePath("r", s.coordinator.id),
      };
      vi.mocked(sendRuntimeCommand).mockImplementation((_runtimeId, command) => {
        if (command.type === "ListWorktrees") return Promise.resolve(listWorktreesAck([entry]));
        return Promise.resolve(ack({}));
      });

      const summary = await sweepWorktrees(db);

      expect(summary.kept).toBe(1);
      expect(summary.sweepable).toBe(0);
      expect(removeWorktreeCalls()).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("sweepWorktrees: composite grace and unavailable-state safety", () => {
  // Consolidated from 2 separate it()s (2 createTestDatabase() calls) into one
  // shared DB. Each sub-case scaffolds its own fresh task/agent (distinct
  // projectId, so no task-number collision), and sweepWorktrees() joins only on
  // the entry's agentId for that call — non-interfering. Mocks reset between
  // sub-cases, mirroring the outer beforeEach.
  it("keeps within-grace, missing-state, and invalid-state worktrees", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // --- sub-case: terminal + finishedAt within grace is kept ---
      {
        const s = await scaffoldTask(db, {
          withWorker: false,
          taskStatus: "completed",
          coordinatorState: "unknown",
        });
        await setClosedTaskState(db, s.taskId, WITHIN_GRACE_FINISHED_AT());

        vi.mocked(getConnectedRuntimeIds).mockReset().mockReturnValue(["rt-grace"]);
        const entry: WorktreeEntry = {
          repo: "r",
          agentId: s.coordinator.id,
          sizeBytes: null,
          hasGitdir: true,
          path: mkWirePath("r", s.coordinator.id),
        };
        vi.mocked(sendRuntimeCommand)
          .mockReset()
          .mockImplementation((_runtimeId, command) => {
            if (command.type === "ListWorktrees") return Promise.resolve(listWorktreesAck([entry]));
            return Promise.resolve(ack({}));
          });

        const summary = await sweepWorktrees(db);

        expect(summary.kept).toBe(1);
        expect(summary.sweepable).toBe(0);
        expect(removeWorktreeCalls()).toHaveLength(0);
      }

      // A surviving agent/task with no composite row is ambiguous, not orphaned.
      {
        const s = await scaffoldTask(db, {
          withWorker: false,
          taskStatus: "cancelled",
          coordinatorState: "errored",
        });
        await db.delete(taskStates).where(eq(taskStates.taskId, s.taskId));

        vi.mocked(getConnectedRuntimeIds).mockReset().mockReturnValue(["rt-nofinish"]);
        const entry: WorktreeEntry = {
          repo: "r",
          agentId: s.coordinator.id,
          sizeBytes: null,
          hasGitdir: true,
          path: mkWirePath("r", s.coordinator.id),
        };
        vi.mocked(sendRuntimeCommand)
          .mockReset()
          .mockImplementation((_runtimeId, command) => {
            if (command.type === "ListWorktrees") return Promise.resolve(listWorktreesAck([entry]));
            return Promise.resolve(ack({}));
          });

        const summary = await sweepWorktrees(db);

        expect(summary.kept).toBe(1);
        expect(summary.sweepable).toBe(0);
        expect(removeWorktreeCalls()).toHaveLength(0);
      }

      // A row that decodes but fails structural invariants is equally unsafe.
      {
        const s = await scaffoldTask(db, {
          withWorker: false,
          taskStatus: "failed",
          coordinatorState: "unknown",
        });
        await setClosedTaskState(db, s.taskId, AGED_FINISHED_AT());
        await db
          .update(taskStates)
          .set({ closureCause: "unknown" })
          .where(eq(taskStates.taskId, s.taskId));

        vi.mocked(getConnectedRuntimeIds).mockReset().mockReturnValue(["rt-invalid-state"]);
        const entry: WorktreeEntry = {
          repo: "r",
          agentId: s.coordinator.id,
          sizeBytes: null,
          hasGitdir: true,
          path: mkWirePath("r", s.coordinator.id),
        };
        vi.mocked(sendRuntimeCommand)
          .mockReset()
          .mockImplementation((_runtimeId, command) => {
            if (command.type === "ListWorktrees") return Promise.resolve(listWorktreesAck([entry]));
            return Promise.resolve(ack({}));
          });

        const summary = await sweepWorktrees(db);
        expect(summary.kept).toBe(1);
        expect(summary.sweepable).toBe(0);
        expect(removeWorktreeCalls()).toHaveLength(0);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("sweepWorktrees: blanked worktreePath (review.ts follow-up reopen)", () => {
  it("an agents row with worktreePath='' is still matched via agentId and classified normally — not treated as an orphan", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "completed",
        coordinatorState: "unknown",
      });
      await setClosedTaskState(db, s.taskId, AGED_FINISHED_AT());
      // Mirrors reopenCompletedTaskForAgent (review.ts:482): worktreePath blanked
      // to "" while the DB row otherwise stays live/valid.
      const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
      await assignSweepOwner(db, s.taskId, runtimeId, null);
      vi.mocked(getConnectedRuntimeIds).mockReturnValue([runtimeId]);
      const runtimePath = mkWirePath("r", s.coordinator.id);
      const entry: WorktreeEntry = {
        repo: "r",
        agentId: s.coordinator.id,
        sizeBytes: 7777,
        hasGitdir: true,
        path: runtimePath,
      };
      vi.mocked(sendRuntimeCommand).mockImplementation((_runtimeId, command) => {
        if (command.type === "ListWorktrees") return Promise.resolve(listWorktreesAck([entry]));
        return Promise.resolve(ack({}));
      });

      const summary = await sweepWorktrees(db);

      // Matched via agentId (not orphaned) and correctly classified sweep-aged.
      expect(summary.skippedUndeletable).toBe(0);
      expect(summary.sweepable).toBe(1);
      expect(summary.deleted).toBe(1);
      expect(summary.deletedBytes).toEqual(tally(7777, 1, 0));

      const calls = removeWorktreeCalls();
      expect(calls).toHaveLength(1);
      // The path sent on the wire comes from the runtime's own enumeration,
      // never from the (blanked) DB column.
      expect(calls[0]?.command).toMatchObject({
        type: "RemoveWorktree",
        worktreePath: runtimePath,
        expectedAgentId: String(s.coordinator.id),
        expectedSpawnIncarnationId: TEST_SPAWN_INCARNATION,
      });
      expect(calls[0]?.command).not.toHaveProperty("repoUrl");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("sweepWorktrees: unparsed entries are never swept", () => {
  it("unparsed basenames are counted and left untouched, never turned into RemoveWorktree targets", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      vi.mocked(getConnectedRuntimeIds).mockReturnValue(["rt-unparsed"]);
      const unparsed = [
        { repo: "r", name: "not-an-agent-id" },
        { repo: "r", name: "leftover.bak" },
      ];
      vi.mocked(sendRuntimeCommand).mockImplementation((_runtimeId, command) => {
        if (command.type === "ListWorktrees")
          return Promise.resolve(listWorktreesAck([], unparsed));
        return Promise.resolve(ack({}));
      });

      const summary = await sweepWorktrees(db);

      expect(summary.unparsedSeen).toBe(2);
      expect(summary.entriesSeen).toBe(0);
      expect(summary.sweepable).toBe(0);
      expect(summary.deleted).toBe(0);
      expect(removeWorktreeCalls()).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("sweepWorktrees: per-run delete cap — fully measured (largest-first)", () => {
  it(`truncates to WORKTREE_SWEEP_MAX_DELETES (${String(WORKTREE_SWEEP_MAX_DELETES)}), orders largest-first, and logs the truncation`, async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "completed",
        coordinatorState: "unknown",
      });
      await setClosedTaskState(db, s.taskId, AGED_FINISHED_AT());

      const total = WORKTREE_SWEEP_MAX_DELETES + 5;
      const testAgentConfig: AgentConfig = { type: "claude", model: "opus" };
      const rows = Array.from({ length: total }, (_, i) => ({
        taskId: s.taskId,
        runtimeId: null,
        roleId: s.coordinatorRoleId,
        state: "unknown" as const,
        agentConfig: testAgentConfig,
        worktreePath: "/w",
        branchName: "b",
        wireName: `cap-${String(i)}`,
        instanceIndex: 1,
        turnIncarnationId: TEST_SPAWN_INCARNATION,
      }));
      const inserted = await db.insert(agents).values(rows).returning({ id: agents.id });
      expect(inserted).toHaveLength(total);
      const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
      await assignSweepOwner(db, s.taskId, runtimeId);

      const entries: WorktreeEntry[] = inserted.map((row, i) => ({
        repo: "r",
        agentId: row.id,
        sizeBytes: (i + 1) * 1000, // distinct sizes: 1000..(total*1000), all measured
        hasGitdir: true,
        path: mkWirePath("r", row.id),
      }));

      vi.mocked(getConnectedRuntimeIds).mockReturnValue([runtimeId]);
      vi.mocked(sendRuntimeCommand).mockImplementation((_runtimeId, command) => {
        if (command.type === "ListWorktrees") return Promise.resolve(listWorktreesAck(entries));
        return Promise.resolve(ack({}));
      });
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

      const summary = await sweepWorktrees(db);

      expect(summary.sweepable).toBe(total);
      expect(summary.truncatedByCap).toBe(5);
      expect(summary.deleted).toBe(WORKTREE_SWEEP_MAX_DELETES);

      const expectedTopN = [...entries]
        .sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0))
        .slice(0, WORKTREE_SWEEP_MAX_DELETES);
      const expectedBytes = expectedTopN.reduce((n, e) => n + (e.sizeBytes ?? 0), 0);
      expect(summary.deletedBytes).toEqual(tally(expectedBytes, WORKTREE_SWEEP_MAX_DELETES, 0));

      const calls = removeWorktreeCalls();
      expect(calls).toHaveLength(WORKTREE_SWEEP_MAX_DELETES);
      const removedPaths = new Set(
        calls.map((c) =>
          c.command.type === "RemoveWorktree" ? c.command.worktreePath : undefined,
        ),
      );
      const expectedPaths = new Set(expectedTopN.map((e) => e.path));
      expect(removedPaths).toEqual(expectedPaths);

      expect(
        warnSpy.mock.calls.some(([msg]) => typeof msg === "string" && msg.includes("TRUNCATED")),
      ).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("sweepWorktrees: per-run delete cap — unmeasured (production default), orphans prioritized under the cap", () => {
  it("orphans are fully swept before any non-orphan, even when non-orphans have much lower agentIds", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "completed",
        coordinatorState: "unknown",
      });
      await setClosedTaskState(db, s.taskId, AGED_FINISHED_AT());

      const testAgentConfig: AgentConfig = { type: "claude", model: "opus" };
      const nonOrphanCount = WORKTREE_SWEEP_MAX_DELETES; // exactly at the cap on their own
      const rows = Array.from({ length: nonOrphanCount }, (_, i) => ({
        taskId: s.taskId,
        runtimeId: null,
        roleId: s.coordinatorRoleId,
        state: "unknown" as const,
        agentConfig: testAgentConfig,
        worktreePath: "/w",
        branchName: "b",
        wireName: `nonorphan-${String(i)}`,
        instanceIndex: 1,
        turnIncarnationId: TEST_SPAWN_INCARNATION,
      }));
      const inserted = await db.insert(agents).values(rows).returning({ id: agents.id });
      const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
      await assignSweepOwner(db, s.taskId, runtimeId);

      // Deliberately give the non-orphans the SMALLEST agentIds (they were
      // inserted first) and the orphans much LARGER, made-up agentIds — if the
      // cap fell back to plain agentId-ascending (ignoring orphan status), the
      // orphans would be the ones truncated instead of prioritized.
      const nonOrphanEntries: WorktreeEntry[] = inserted.map((row) => ({
        repo: "r",
        agentId: row.id,
        sizeBytes: null,
        hasGitdir: true, // registered, not orphaned
        path: mkWirePath("r", row.id),
      }));
      const orphanAgentIds = [9_000_001, 9_000_002, 9_000_003, 9_000_004, 9_000_005];
      const orphanEntries: WorktreeEntry[] = orphanAgentIds.map((agentId) => ({
        repo: "r",
        agentId,
        sizeBytes: null,
        hasGitdir: false, // orphan
        path: mkWirePath("r", agentId),
      }));
      const allEntries = [...nonOrphanEntries, ...orphanEntries];

      vi.mocked(getConnectedRuntimeIds).mockReturnValue([runtimeId]);
      vi.mocked(sendRuntimeCommand).mockImplementation((_runtimeId, command) => {
        if (command.type === "ListWorktrees") return Promise.resolve(listWorktreesAck(allEntries));
        return Promise.resolve(ack({}));
      });

      const summary = await sweepWorktrees(db);

      expect(summary.sweepable).toBe(nonOrphanCount + orphanAgentIds.length);
      expect(summary.deleted).toBe(WORKTREE_SWEEP_MAX_DELETES);
      expect(summary.truncatedByCap).toBe(orphanAgentIds.length);

      const removedPaths = new Set(
        removeWorktreeCalls().map((c) =>
          c.command.type === "RemoveWorktree" ? c.command.worktreePath : undefined,
        ),
      );

      // All 5 orphans must be in the removed set...
      for (const path of orphanEntries.map((e) => e.path)) {
        expect(removedPaths.has(path)).toBe(true);
      }
      // ...pushing out exactly 5 of the (otherwise lower-agentId) non-orphans.
      const removedNonOrphanCount = nonOrphanEntries.filter((e) => removedPaths.has(e.path)).length;
      expect(removedNonOrphanCount).toBe(nonOrphanCount - orphanAgentIds.length);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("sweepWorktrees: generated 100,001-record paginated scan", () => {
  it("uses 196 bounded pages, retains the best 50, and deletes only after completion", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const totalRecords = 100_001;
      const unparsedEvery = 1_000;
      const expectedUnparsed = Math.floor(totalRecords / unparsedEvery);
      const expectedEntries = totalRecords - expectedUnparsed;
      let listCalls = 0;
      const pageRecordCounts: number[] = [];
      const cursors: (string | undefined)[] = [];
      vi.mocked(getConnectedRuntimeIds).mockReturnValue(["rt-100k"]);
      vi.mocked(sendRuntimeCommand).mockImplementation((_runtimeId, command) => {
        if (command.type === "RemoveWorktree") {
          expect(listCalls).toBe(196);
          return Promise.resolve(ack({}));
        }
        if (command.type !== "ListWorktrees") return Promise.resolve(ack({}));
        listCalls += 1;
        expect(command.pageSize).toBe(512);
        cursors.push(command.cursor);
        const offset = command.cursor === undefined ? 0 : Number(command.cursor.slice(7));
        const count = Math.min(command.pageSize, totalRecords - offset);
        pageRecordCounts.push(count);
        const entries: WorktreeEntry[] = [];
        const unparsed: { repo: string; name: string }[] = [];
        for (let local = 0; local < count; local += 1) {
          const record = offset + local + 1;
          if (record % unparsedEvery === 0) {
            unparsed.push({ repo: "repo", name: `bad-${String(record)}` });
          } else {
            entries.push({
              repo: "repo",
              agentId: record,
              sizeBytes: record,
              hasGitdir: true,
              path: mkWirePath("repo", record),
            });
          }
        }
        const nextOffset = offset + count;
        return Promise.resolve(
          listWorktreesAck(
            entries,
            unparsed,
            nextOffset < totalRecords ? `offset:${String(nextOffset)}` : null,
          ),
        );
      });
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

      const summary = await sweepWorktrees(db);

      expect(listCalls).toBe(196);
      expect(cursors[0]).toBeUndefined();
      expect(cursors.at(-1)).toBe("offset:99840");
      expect(Math.max(...pageRecordCounts)).toBe(512);
      expect(pageRecordCounts.reduce((total, count) => total + count, 0)).toBe(totalRecords);
      expect(summary).toMatchObject({
        runtimesQueried: 1,
        runtimesFailed: 0,
        entriesSeen: expectedEntries,
        unparsedSeen: expectedUnparsed,
        maxDbOwnerIdsPerPage: 512,
        sweepable: expectedEntries,
        deleted: 50,
        truncatedByCap: expectedEntries - 50,
        peakCandidatesRetained: 50,
      });
      expect(removeWorktreeCalls()).toHaveLength(50);
      const removedIds = removeWorktreeCalls()
        .map(({ command }) =>
          command.type === "RemoveWorktree" ? Number(command.worktreePath.split("/").at(-1)) : 0,
        )
        .sort((a, b) => b - a);
      const expectedBest: number[] = [];
      for (let id = totalRecords; expectedBest.length < 50; id -= 1) {
        if (id % unparsedEvery !== 0) expectedBest.push(id);
      }
      expect(removedIds).toEqual(expectedBest);
      const unparsedWarning = warnSpy.mock.calls
        .flat()
        .filter((value): value is string => typeof value === "string")
        .find((message) => message.includes("unparsed worktree"));
      expect(unparsedWarning).toContain("bad-1000");
      expect(unparsedWarning).toContain("bad-20000");
      expect(unparsedWarning).not.toContain("bad-21000");
    } finally {
      await destroyTestDatabase(pglite);
    }
  }, 60_000);
});

describe("sweepWorktrees: runtime enumeration failures don't abort the sweep", () => {
  it("drops partial scans on cursor cycles, empty continuation pages, and malformed tails", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      vi.mocked(getConnectedRuntimeIds).mockReturnValue(["rt-cycle", "rt-empty", "rt-malformed"]);
      const entryFor = (agentId: number): WorktreeEntry => ({
        repo: "repo",
        agentId,
        sizeBytes: null,
        hasGitdir: false,
        path: mkWirePath("repo", agentId),
      });
      vi.mocked(sendRuntimeCommand).mockImplementation((runtimeId, command) => {
        if (command.type !== "ListWorktrees") return Promise.resolve(ack({}));
        if (runtimeId === "rt-cycle") {
          if (command.cursor === undefined)
            return Promise.resolve(listWorktreesAck([entryFor(1)], [], "a"));
          if (command.cursor === "a")
            return Promise.resolve(listWorktreesAck([entryFor(2)], [], "b"));
          return Promise.resolve(listWorktreesAck([entryFor(3)], [], "a"));
        }
        if (runtimeId === "rt-empty") {
          return command.cursor === undefined
            ? Promise.resolve(listWorktreesAck([entryFor(4)], [], "next"))
            : Promise.resolve(listWorktreesAck([], [], "still-next"));
        }
        return command.cursor === undefined
          ? Promise.resolve(listWorktreesAck([entryFor(5)], [], "tail"))
          : Promise.resolve(ack({ entries: [entryFor(6)], unparsed: [] }));
      });
      vi.spyOn(console, "warn").mockImplementation(() => undefined);

      const summary = await sweepWorktrees(db);

      expect(summary).toMatchObject({
        runtimesQueried: 0,
        runtimesFailed: 3,
        entriesSeen: 0,
        sweepable: 0,
        deleted: 0,
        peakCandidatesRetained: 0,
      });
      expect(removeWorktreeCalls()).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("a throwing runtime and a runtime returning a malformed CommandAck.result are both skipped and logged, while a healthy runtime still sweeps", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "completed",
        coordinatorState: "unknown",
      });
      await setClosedTaskState(db, s.taskId, AGED_FINISHED_AT());

      const { runtimeId: healthyRuntimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      await assignSweepOwner(db, s.taskId, healthyRuntimeId);
      vi.mocked(getConnectedRuntimeIds).mockReturnValue([
        "rt-throw",
        "rt-malformed",
        healthyRuntimeId,
      ]);
      const healthyEntry: WorktreeEntry = {
        repo: "r",
        agentId: s.coordinator.id,
        sizeBytes: 4321,
        hasGitdir: true,
        path: mkWirePath("r", s.coordinator.id),
      };
      vi.mocked(sendRuntimeCommand).mockImplementation((runtimeId, command) => {
        if (command.type !== "ListWorktrees") return Promise.resolve(ack({}));
        if (runtimeId === "rt-throw") return Promise.reject(new Error("simulated network failure"));
        if (runtimeId === "rt-malformed") {
          // Not "trusted" — garbage that fails listWorktreesResultSchema. The
          // wire type for `result` is loose precisely because nothing
          // constrains what a runtime actually sends back.
          return Promise.resolve(ack({ entries: "not-an-array", garbage: 42 }));
        }
        return Promise.resolve(listWorktreesAck([healthyEntry]));
      });
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

      const summary = await sweepWorktrees(db);

      expect(summary.runtimesFailed).toBe(2);
      expect(summary.runtimesQueried).toBe(1);
      expect(summary.entriesSeen).toBe(1);
      expect(summary.sweepable).toBe(1);
      expect(summary.sweepableBytes).toEqual(tally(4321, 1, 0));

      expect(
        warnSpy.mock.calls.some(([msg]) => typeof msg === "string" && msg.includes("rt-throw")),
      ).toBe(true);
      expect(
        warnSpy.mock.calls.some(([msg]) => typeof msg === "string" && msg.includes("rt-malformed")),
      ).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

// classifyWorktree itself is exercised exhaustively (pure, no IO) in
// worktree-sweep-classify.test.ts. This smoke check just confirms the
// integration file imports the same live export (no stale/duplicated copy).
describe("classifyWorktree: importable from the same module under integration test", () => {
  it("still classifies an orphan as sweep-orphan", () => {
    expect(classifyWorktree(undefined, Date.now(), WORKTREE_SWEEP_GRACE_MS)).toBe("sweep-orphan");
  });
});

// envInt's knobs (WORKTREE_SWEEP_INTERVAL_MS / _GRACE_MS / _MAX_DELETES) are
// computed once at module-load time from process.env, so exercising the
// rejected-value path requires setting the env var *before* a fresh import.
// `WORKTREE_SWEEP_GRACE_MS=0` is the motivating case: an operator meaning
// "no grace period" would otherwise silently get the 7-day default with no
// trace of why.
describe("envInt: warns on a defined-but-rejected value instead of silently falling back", () => {
  const originalGrace = process.env.WORKTREE_SWEEP_GRACE_MS;

  afterEach(() => {
    if (originalGrace === undefined) delete process.env.WORKTREE_SWEEP_GRACE_MS;
    else process.env.WORKTREE_SWEEP_GRACE_MS = originalGrace;
    vi.resetModules();
  });

  it("logs the variable name, rejected value, and default when set to 0", async () => {
    process.env.WORKTREE_SWEEP_GRACE_MS = "0";
    vi.resetModules();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const mod = await import("@/server/engine/worktree-sweep");

    expect(mod.WORKTREE_SWEEP_GRACE_MS).toBe(7 * 24 * 60 * 60 * 1000);
    expect(
      warnSpy.mock.calls.some(
        ([msg]) =>
          typeof msg === "string" &&
          msg.includes("WORKTREE_SWEEP_GRACE_MS=0") &&
          msg.includes(String(7 * 24 * 60 * 60 * 1000)),
      ),
    ).toBe(true);
  });

  it("stays silent when the env var is unset (the normal, unconfigured case)", async () => {
    delete process.env.WORKTREE_SWEEP_GRACE_MS;
    vi.resetModules();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const mod = await import("@/server/engine/worktree-sweep");

    expect(mod.WORKTREE_SWEEP_GRACE_MS).toBe(7 * 24 * 60 * 60 * 1000);
    expect(
      warnSpy.mock.calls.some(
        ([msg]) => typeof msg === "string" && msg.includes("WORKTREE_SWEEP_GRACE_MS"),
      ),
    ).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Paginated absence is not deletion evidence. Exact path checks and successful
// deletes can clear a ref only under the owner CAS.
// ─────────────────────────────────────────────────────────────────────────

describe("sweepWorktrees: worktreePath clearing", () => {
  // Each sub-case uses the shared DB but a dedicated runtime. The reconcile query
  // filters on `agents.runtimeId = <the queried runtime>`, and each sub-case
  // gets its own freshly-minted runtimeId via createTestRuntime() (ulid-based,
  // never reused) plus `getConnectedRuntimeIds` mocked to return only that
  // runtime — so one sub-case's agents can never be picked up by another
  // sub-case's reconcile pass. Mocks reset between sub-cases, mirroring the
  // outer beforeEach.
  it("clears confirmed missing unknown refs, rejects ambiguous evidence, and fences a replacement", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, { accountId: "acct-missing" });
      const s = await scaffoldTask(db, {
        withWorker: true,
        withRuntime: { coordinatorRuntimeId: runtimeId, workerRuntimeId: runtimeId },
        coordinatorState: "unknown",
        workerState: "unknown",
      });
      if (!s.worker) throw new Error("Missing worker");
      const missing = mkWirePath("r", s.coordinator.id);
      const present = mkWirePath("r", s.worker.id);
      await db.update(agents).set({ worktreePath: missing }).where(eq(agents.id, s.coordinator.id));
      await db.update(agents).set({ worktreePath: present }).where(eq(agents.id, s.worker.id));
      const checkReply = (missingPaths: string[], artifactFreePaths = missingPaths) =>
        ack({ entries: [], unparsed: [], nextCursor: null, missingPaths, artifactFreePaths });
      const readPath = async (id: number) =>
        (await db.select({ path: agents.worktreePath }).from(agents).where(eq(agents.id, id)))[0]
          ?.path;
      const run = () => sweepWorktrees(db, { runtimeId });
      const mock = vi.mocked(sendRuntimeCommand);
      let checks = 0;
      mock.mockImplementation((_runtimeId, command) => {
        if (command.type !== "ListWorktrees") throw new Error("Unexpected command");
        if (command.checkPaths) {
          checks += 1;
          return Promise.resolve(checkReply([missing]));
        }
        return Promise.resolve(listWorktreesAck([], [], "incomplete"));
      });
      expect((await run()).runtimesFailed).toBe(1);
      expect(checks).toBe(0);
      expect(await readPath(s.coordinator.id)).toBe(missing);

      mock.mockImplementation((_runtimeId, command) => {
        if (command.type === "ListWorktrees" && command.checkPaths) {
          checks += 1;
          return Promise.resolve(checkReply([missing]));
        }
        // A check-mode result is not a valid ordinary enumeration page.
        return Promise.resolve(
          ack({ entries: [], unparsed: [], nextCursor: null, missingPaths: [] }),
        );
      });
      expect((await run()).runtimesFailed).toBe(1);
      expect(checks).toBe(0);
      expect(await readPath(s.coordinator.id)).toBe(missing);

      mock.mockImplementation((_runtimeId, command) => {
        if (command.type === "ListWorktrees" && command.checkPaths) {
          return Promise.reject(new Error("runtime disconnected"));
        }
        return Promise.resolve(listWorktreesAck([]));
      });
      expect((await run()).staleRefsCleared).toBe(0);
      expect(await readPath(s.coordinator.id)).toBe(missing);

      mock.mockImplementation((_runtimeId, command) => {
        if (command.type === "ListWorktrees" && command.checkPaths) {
          return Promise.resolve(checkReply([missing, "/not-requested"]));
        }
        return Promise.resolve(listWorktreesAck([]));
      });
      expect((await run()).staleRefsCleared).toBe(0);
      expect(await readPath(s.coordinator.id)).toBe(missing);

      mock.mockImplementation((_runtimeId, command) =>
        Promise.resolve(
          command.type === "ListWorktrees" && command.checkPaths
            ? checkReply([missing], [])
            : listWorktreesAck([]),
        ),
      );
      expect((await run()).staleRefsCleared).toBe(0);
      expect(await readPath(s.coordinator.id)).toBe(missing);

      mock.mockImplementation((_runtimeId, command) => {
        if (command.type === "ListWorktrees" && command.checkPaths) {
          expect(command.checkPaths).toEqual([missing, present]);
          return Promise.resolve(checkReply([missing]));
        }
        // Present directory happens to be absent from the listing; only
        // exact evidence should cause a clear.
        return Promise.resolve(listWorktreesAck([]));
      });
      expect((await run()).staleRefsCleared).toBe(1);
      expect(await readPath(s.coordinator.id)).toBe("");
      expect(await readPath(s.worker.id)).toBe(present);

      await db.update(agents).set({ worktreePath: missing }).where(eq(agents.id, s.coordinator.id));
      mock.mockImplementation(async (_runtimeId, command) => {
        if (command.type === "ListWorktrees" && command.checkPaths) {
          await db
            .update(agents)
            .set({ executionGeneration: 1, turnIncarnationId: TEST_SPAWN_INCARNATION })
            .where(eq(agents.id, s.coordinator.id));
          return checkReply([missing]);
        }
        return listWorktreesAck([]);
      });
      expect((await run()).staleRefsCleared).toBe(0);
      expect(await readPath(s.coordinator.id)).toBe(missing);
      expect(removeWorktreeCalls()).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("checks unknown refs in bounded id batches on the selected runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, { accountId: "acct-batch" });
      const s = await scaffoldTask(db, {
        withWorker: false,
        withRuntime: { coordinatorRuntimeId: runtimeId },
        coordinatorState: "working",
      });
      const placeholderPaths = Array.from({ length: 129 }, (_, index) =>
        mkWirePath("r", index + 1000),
      );
      const rows = await db
        .insert(agents)
        .values(
          placeholderPaths.map((worktreePath, index) => ({
            taskId: s.taskId,
            runtimeId,
            roleId: s.coordinatorRoleId,
            state: "unknown" as const,
            agentConfig: { type: "claude" as const, model: "opus" },
            worktreePath,
            branchName: "branch",
            wireName: `stale-${String(index)}`,
            instanceIndex: index + 2,
          })),
        )
        .returning({ id: agents.id });
      await db
        .update(agents)
        .set({
          worktreePath: sql`'/data/repos/worktrees/r/' || ${agents.id}::text`,
        })
        .where(eq(agents.taskId, s.taskId));
      const paths = rows.map((row) => mkWirePath("r", row.id));
      const lastPath = paths.at(-1);
      const lastRow = rows.at(-1);
      if (!lastPath || !lastRow) throw new Error("Missing last row");
      const checks: string[][] = [];
      vi.mocked(sendRuntimeCommand).mockImplementation((targetRuntime, command) => {
        expect(targetRuntime).toBe(runtimeId);
        if (command.type === "ListWorktrees" && command.checkPaths) {
          checks.push(command.checkPaths);
          return Promise.resolve(
            ack({
              entries: [],
              unparsed: [],
              nextCursor: null,
              missingPaths: command.checkPaths.includes(lastPath) ? [lastPath] : [],
              artifactFreePaths: command.checkPaths.includes(lastPath) ? [lastPath] : [],
            }),
          );
        }
        return Promise.resolve(listWorktreesAck([]));
      });
      expect((await sweepWorktrees(db, { runtimeId })).staleRefsCleared).toBe(1);
      expect(checks.map((check) => check.length)).toEqual([128, 1]);
      expect(checks.flat()).toEqual(paths);
      const [cleared] = await db
        .select({ path: agents.worktreePath })
        .from(agents)
        .where(eq(agents.id, lastRow.id));
      expect(cleared?.path).toBe("");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("preserves a pending teardown continuation and a cleanup effect armed during the runtime check", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, { accountId: "acct-guard" });
      const s = await scaffoldTask(db, {
        withWorker: false,
        withRuntime: { coordinatorRuntimeId: runtimeId },
        coordinatorState: "unknown",
        taskStatus: "completed",
      });
      await setClosedTaskState(db, s.taskId, WITHIN_GRACE_FINISHED_AT());
      const worktreePath = mkWirePath("r", s.coordinator.id);
      await db
        .update(agents)
        .set({ worktreePath, executionGeneration: 1 })
        .where(eq(agents.id, s.coordinator.id));
      const [state] = await db
        .select({ cycle: taskStates.cycle })
        .from(taskStates)
        .where(eq(taskStates.taskId, s.taskId));
      if (!state) throw new Error("Missing task state");
      const continuationId = ulid();
      await db.insert(taskEffects).values({
        id: continuationId,
        taskId: s.taskId,
        effectKind: "db_repair",
        target: s.taskId,
        originCycle: state.cycle,
        payload: { repairKey: `terminal_teardown_backfill:${s.taskId}` },
      });
      let armDuringCheck = false;
      vi.mocked(sendRuntimeCommand).mockImplementation(async (_runtimeId, command) => {
        if (command.type === "ListWorktrees" && command.checkPaths) {
          if (armDuringCheck) {
            await db.insert(taskEffects).values({
              id: ulid(),
              taskId: s.taskId,
              effectKind: "worktree_cleanup",
              target: String(s.coordinator.id),
              originCycle: state.cycle,
              // A recycle-confirmed successor can be one generation ahead of
              // the original frozen cleanup.
              payload: {
                worktreePath,
                runtimeId,
                executionGeneration: 0,
                spawnIncarnationId: TEST_SPAWN_INCARNATION,
              },
              state: "pending",
            });
          }
          return ack({
            entries: [],
            unparsed: [],
            nextCursor: null,
            missingPaths: [worktreePath],
            artifactFreePaths: [worktreePath],
          });
        }
        return listWorktreesAck([]);
      });
      const readPath = async () =>
        (
          await db
            .select({ path: agents.worktreePath })
            .from(agents)
            .where(eq(agents.id, s.coordinator.id))
        )[0]?.path;
      expect((await sweepWorktrees(db, { runtimeId })).staleRefsCleared).toBe(0);
      expect(await readPath()).toBe(worktreePath);
      await db
        .update(taskEffects)
        .set({ state: "succeeded" })
        .where(eq(taskEffects.id, continuationId));
      armDuringCheck = true;
      expect((await sweepWorktrees(db, { runtimeId })).staleRefsCleared).toBe(0);
      expect(await readPath()).toBe(worktreePath);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("preserves refs on listing absence and blanks only after exact deletion", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // --- sub-case: absence cannot clear even an unknown agent's ref ---
      {
        const { runtimeId } = await createTestRuntime(db, {
          accountId: "acct-recon",
        });
        const s = await scaffoldTask(db, {
          withWorker: false,
          withRuntime: { coordinatorRuntimeId: runtimeId },
          coordinatorState: "unknown",
        });
        // Precondition: the row carries a worktreePath ("/w1" from the scaffold).
        const before = (
          await db
            .select({ p: agents.worktreePath })
            .from(agents)
            .where(eq(agents.id, s.coordinator.id))
        )[0];
        expect(before?.p).toBe("/w1");

        vi.mocked(getConnectedRuntimeIds).mockReset().mockReturnValue([runtimeId]);
        // A paginated scan cannot prove that an absent directory was deleted.
        vi.mocked(sendRuntimeCommand)
          .mockReset()
          .mockImplementation((_rt, command) => {
            if (command.type === "ListWorktrees") return Promise.resolve(listWorktreesAck([]));
            return Promise.resolve(ack({}));
          });

        const summary = await sweepWorktrees(db);

        expect(summary.staleRefsCleared).toBe(0);
        const after = (
          await db
            .select({ p: agents.worktreePath })
            .from(agents)
            .where(eq(agents.id, s.coordinator.id))
        )[0];
        expect(after?.p).toBe("/w1");
      }

      // --- sub-case: keeps worktreePath for an unknown agent whose worktree dir is still on disk ---
      {
        const { runtimeId } = await createTestRuntime(db, {
          accountId: "acct-recon",
        });
        // Non-terminal task so the still-present dir classifies as keep-task-active
        // (not swept) — isolates the reconcile behaviour.
        const s = await scaffoldTask(db, {
          withWorker: false,
          withRuntime: { coordinatorRuntimeId: runtimeId },
          coordinatorState: "unknown",
          taskStatus: "running",
        });

        vi.mocked(getConnectedRuntimeIds).mockReset().mockReturnValue([runtimeId]);
        const entry: WorktreeEntry = {
          repo: "r",
          agentId: s.coordinator.id,
          sizeBytes: null,
          hasGitdir: true,
          path: mkWirePath("r", s.coordinator.id),
        };
        vi.mocked(sendRuntimeCommand)
          .mockReset()
          .mockImplementation((_rt, command) => {
            if (command.type === "ListWorktrees") return Promise.resolve(listWorktreesAck([entry]));
            return Promise.resolve(ack({}));
          });

        const summary = await sweepWorktrees(db);

        expect(summary.staleRefsCleared).toBe(0);
        const after = (
          await db
            .select({ p: agents.worktreePath })
            .from(agents)
            .where(eq(agents.id, s.coordinator.id))
        )[0];
        expect(after?.p).toBe("/w1");
      }

      // --- sub-case: never touches an errored (recoverable) or a live agent, even when their dir is absent ---
      {
        const { runtimeId } = await createTestRuntime(db, {
          accountId: "acct-recon",
        });
        // Coordinator errored (recoverable), worker working (live); both pinned to
        // the runtime, both with a worktreePath, and the enumeration reports NO
        // dirs at all. Neither ref may be nulled.
        const s = await scaffoldTask(db, {
          withWorker: true,
          withRuntime: { coordinatorRuntimeId: runtimeId, workerRuntimeId: runtimeId },
          coordinatorState: "errored",
          workerState: "working",
          taskStatus: "running",
        });

        vi.mocked(getConnectedRuntimeIds).mockReset().mockReturnValue([runtimeId]);
        vi.mocked(sendRuntimeCommand)
          .mockReset()
          .mockImplementation((_rt, command) => {
            if (command.type === "ListWorktrees") return Promise.resolve(listWorktreesAck([]));
            return Promise.resolve(ack({}));
          });

        const summary = await sweepWorktrees(db);

        expect(summary.staleRefsCleared).toBe(0);
        const coord = (
          await db
            .select({ p: agents.worktreePath })
            .from(agents)
            .where(eq(agents.id, s.coordinator.id))
        )[0];
        expect(coord?.p).toBe("/w1");
        if (s.worker) {
          const worker = (
            await db
              .select({ p: agents.worktreePath })
              .from(agents)
              .where(eq(agents.id, s.worker.id))
          )[0];
          expect(worker?.p).toBe("/w2");
        }
      }

      // --- sub-case: sweeps an errored agent's tree once its task is terminal + aged, and blanks the ref post-delete ---
      {
        const { runtimeId } = await createTestRuntime(db, {
          accountId: "acct-recon",
        });
        const s = await scaffoldTask(db, {
          withWorker: false,
          withRuntime: { coordinatorRuntimeId: runtimeId },
          coordinatorState: "errored",
          taskStatus: "completed",
        });
        await setClosedTaskState(db, s.taskId, AGED_FINISHED_AT());
        await assignSweepOwner(db, s.taskId, runtimeId);

        vi.mocked(getConnectedRuntimeIds).mockReset().mockReturnValue([runtimeId]);
        // The tree is still on disk and corroborates its entry, so the classifier
        // (errored + terminal + aged) sweeps it.
        const entry: WorktreeEntry = {
          repo: "r",
          agentId: s.coordinator.id,
          sizeBytes: null,
          hasGitdir: true,
          path: mkWirePath("r", s.coordinator.id),
        };
        vi.mocked(sendRuntimeCommand)
          .mockReset()
          .mockImplementation((_rt, command) => {
            if (command.type === "ListWorktrees") return Promise.resolve(listWorktreesAck([entry]));
            return Promise.resolve(ack({}));
          });

        const summary = await sweepWorktrees(db);

        expect(summary.deleted).toBe(1);
        expect(removeWorktreeCalls().length).toBe(1);
        // Ref blanked post-delete so it can never be handed to the /usage probe.
        expect(summary.staleRefsCleared).toBe(1);
        const after = (
          await db
            .select({ p: agents.worktreePath })
            .from(agents)
            .where(eq(agents.id, s.coordinator.id))
        )[0];
        expect(after?.p).toBe("");
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

const RETAINED_WITNESS = { root: "1:2", target: "1:3" };

function retainedWorkspace(agentId: number, repo = "meta"): RetainedEntry {
  return {
    kind: "workspace",
    agentId: String(agentId),
    executionGeneration: 0,
    spawnIncarnationId: null,
    revision: randomUUID(),
    ordinal: 1,
    ownerOrdinal: 1,
    path: mkWirePath(repo, agentId),
    workspace: RETAINED_WITNESS,
    agentDir: RETAINED_WITNESS,
    runtimeDir: RETAINED_WITNESS,
  };
}

function orphanDir(agentId: number): WorktreeEntry {
  return {
    repo: "repo",
    agentId,
    sizeBytes: null,
    path: mkWirePath("repo", agentId),
    hasGitdir: false,
  };
}

/**
 * One runtime whose retained metadata and worktree directories persist across
 * sweeps. Retiring a record removes it (and its workspace directory), deleting
 * removes the directory, and each destructive command is logged per pass so a
 * test can see exactly what every sweep did.
 */
function statefulRetentionRuntime() {
  const metadata = new Map<string, RetainedEntry>();
  const dirs = new Map<string, WorktreeEntry>();
  const retired = new Set<string>();
  const removed = new Set<string>();
  const state = {
    metadata,
    dirs,
    /** Destructive commands that named a record or directory already gone. */
    repeats: 0,
    supersedeNextReconcile: false,
    pass: { reconciled: [] as string[], removed: [] as string[] },
    addMetadata(...entries: RetainedEntry[]) {
      for (const entry of entries) metadata.set(entry.revision, entry);
    },
    addDirs(...entries: WorktreeEntry[]) {
      for (const entry of entries) dirs.set(entry.path, entry);
    },
    startPass() {
      state.pass = { reconciled: [], removed: [] };
    },
    send: async (
      ...[, cmd, , , , , fence]: Parameters<typeof sendRuntimeCommand>
    ): Promise<CommandAckMessage> => {
      switch (cmd.type) {
        case "ListRetainedMetadata": {
          const all = [...metadata.values()];
          const start = cmd.cursor === undefined ? 0 : Number(cmd.cursor);
          const end = start + cmd.pageSize;
          return ack({
            entries: all.slice(start, end),
            nextCursor: end < all.length ? String(end) : null,
          });
        }
        case "ListWorktrees":
          return cmd.checkPaths
            ? ack({
                entries: [],
                unparsed: [],
                nextCursor: null,
                missingPaths: [],
                artifactFreePaths: [],
              })
            : listWorktreesAck([...dirs.values()]);
        case "ReconcileRetainedMetadata": {
          if (state.supersedeNextReconcile) {
            state.supersedeNextReconcile = false;
            throw new SessionSupersededError("socket replaced before write");
          }
          if (!fence) throw new Error("retained cleanup sent without its ownership fence");
          await fence(() => undefined);
          const { revision } = cmd.entry;
          if (retired.has(revision) || !metadata.has(revision)) state.repeats += 1;
          if (cmd.entry.kind === "workspace") dirs.delete(cmd.entry.path);
          metadata.delete(revision);
          retired.add(revision);
          state.pass.reconciled.push(revision);
          return ack({});
        }
        case "RemoveWorktree": {
          if (removed.has(cmd.worktreePath) || !dirs.has(cmd.worktreePath)) state.repeats += 1;
          dirs.delete(cmd.worktreePath);
          removed.add(cmd.worktreePath);
          state.pass.removed.push(cmd.worktreePath);
          return ack({});
        }
        default:
          throw new Error(`unexpected command ${cmd.type}`);
      }
    },
  };
  return state;
}

describe("splitSweepCap", () => {
  it("guarantees each inventory with demand its share and spills unused capacity", () => {
    expect(splitSweepCap(50, 50, 50)).toEqual({ metadata: 25, directories: 25 });
    expect(splitSweepCap(50, 0, 50)).toEqual({ metadata: 50, directories: 0 });
    expect(splitSweepCap(0, 50, 50)).toEqual({ metadata: 0, directories: 50 });
    expect(splitSweepCap(50, 3, 50)).toEqual({ metadata: 47, directories: 3 });
    expect(splitSweepCap(10, 50, 50)).toEqual({ metadata: 10, directories: 40 });
    expect(splitSweepCap(0, 0, 50)).toEqual({ metadata: 0, directories: 0 });
    for (let cap = 2; cap <= 50; cap += 1) {
      for (const [m, o] of [
        [1, 1],
        [cap, cap],
        [1, cap],
        [cap, 1],
      ] as const) {
        const split = splitSweepCap(m, o, cap);
        expect(split.metadata).toBeGreaterThanOrEqual(1);
        expect(split.directories).toBeGreaterThanOrEqual(1);
        expect(split.metadata + split.directories).toBeLessThanOrEqual(cap);
      }
    }
  });
});

describe("retained workspace reconciliation", () => {
  it("charges retained attempts against the global disk sweep cap and counts overlapping directories once", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const rt = "retention-a";
      vi.mocked(getConnectedRuntimeIds).mockReturnValue([rt, "retention-b"]);
      vi.mocked(runtimeHasCapability).mockReturnValue(true);
      const path = mkWirePath("repo", 800);
      const witness = { root: "1:2", target: "1:3" };
      const overlap = {
        kind: "workspace",
        revision: TEST_SPAWN_INCARNATION,
        agentId: "800",
        executionGeneration: 0,
        spawnIncarnationId: null,
        ordinal: 1,
        ownerOrdinal: 1,
        path,
        workspace: witness,
        agentDir: witness,
        runtimeDir: witness,
      };
      let total = 0,
        saturated = false;
      vi.mocked(sendRuntimeCommand).mockImplementation((runtime, cmd) => {
        if (cmd.type === "ListRetainedMetadata") {
          const entries =
            runtime === rt
              ? [overlap]
              : saturated
                ? [{ kind: "sessionLocator", agentId: "900", revision: TEST_SPAWN_INCARNATION }]
                : [];
          return Promise.resolve(ack({ entries, nextCursor: null }));
        }
        if (cmd.type === "ListWorktrees") {
          const ids =
            runtime === rt
              ? [800]
              : saturated
                ? Array.from({ length: WORKTREE_SWEEP_MAX_DELETES }, (_, i) => 2000 + i)
                : [];
          return Promise.resolve(
            listWorktreesAck(
              ids.map((id) => ({
                repo: "repo",
                agentId: id,
                sizeBytes: null,
                path: mkWirePath("repo", id),
                hasGitdir: false,
              })),
            ),
          );
        }
        if (cmd.type === "RemoveWorktree" || cmd.type === "ReconcileRetainedMetadata") {
          total++;
          if (saturated && cmd.type === "ReconcileRetainedMetadata" && runtime === rt)
            throw new Error("failed cleanup attempt");
          return Promise.resolve(ack({}));
        }
        throw new Error("unexpected command");
      });
      const one = await sweepWorktrees(db);
      expect(one).toMatchObject({
        retainedPathsListed: 1,
        retainedRecordsRetired: 1,
        retainedRecordsAttempted: 1,
        truncatedByCap: 0,
        sweepable: 0,
        deleted: 0,
      });
      expect(total).toBe(1);
      saturated = true;
      total = 0;
      const many = await sweepWorktrees(db);
      // Two metadata candidates (the first one fails) against a full directory
      // backlog: the split decides both counts, failures included.
      const split = splitSweepCap(2, WORKTREE_SWEEP_MAX_DELETES);
      expect(many).toMatchObject({
        retainedPathsListed: 1,
        retainedRecordsRetired: split.metadata - 1,
        retainedRecordsAttempted: split.metadata,
        truncatedByCap: WORKTREE_SWEEP_MAX_DELETES - split.directories,
        deleted: split.directories,
      });
      expect(total).toBe(WORKTREE_SWEEP_MAX_DELETES);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("uses CP ownership, not directory presence or task age, and fences a new reference", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, { accountId: "acct-retained" });
      const s = await scaffoldTask(db, {
        withWorker: true,
        withRuntime: { coordinatorRuntimeId: runtimeId, workerRuntimeId: runtimeId },
        coordinatorState: "unknown",
        workerState: "unknown",
      });
      if (!s.worker) throw new Error("missing worker");
      const witness = { root: "1:2", target: null };
      const make = (id: number) => ({
        kind: "workspace" as const,
        agentId: String(id),
        executionGeneration: 0,
        spawnIncarnationId: null,
        revision: TEST_SPAWN_INCARNATION,
        ordinal: 1,
        ownerOrdinal: 1,
        path: mkWirePath("repo", id),
        workspace: witness,
        agentDir: witness,
        runtimeDir: witness,
      });
      const keep = make(s.coordinator.id),
        retire = make(s.worker.id),
        orphan = make(2147483640);
      await db
        .update(agents)
        .set({ worktreePath: keep.path, pid: null })
        .where(eq(agents.id, s.coordinator.id));
      await db
        .update(agents)
        .set({ worktreePath: "", pid: null })
        .where(eq(agents.id, s.worker.id));
      const locator = {
        kind: "sessionLocator" as const,
        agentId: orphan.agentId,
        revision: TEST_SPAWN_INCARNATION,
      };
      const demandId = ulid();
      await db.insert(taskEffects).values({
        id: demandId,
        taskId: s.taskId,
        effectKind: "runtime_stop",
        target: retire.agentId,
        state: "dead",
        payload: {},
        originCycle: 1,
        runtimeId,
        agentId: retire.agentId,
        executionGeneration: 0,
        spawnIncarnationId: TEST_SPAWN_INCARNATION,
      });
      let late = false,
        invalid = false;
      const sent: string[] = [];
      vi.mocked(sendRuntimeCommand).mockImplementation(
        async (_rt, cmd, _timeout, _authority, _id, _before, fence) => {
          if (cmd.type === "ListWorktrees")
            return cmd.checkPaths
              ? ack({
                  entries: [],
                  unparsed: [],
                  nextCursor: null,
                  missingPaths: [],
                  artifactFreePaths: [],
                })
              : listWorktreesAck([]);
          if (cmd.type === "ListRetainedMetadata") {
            if (!cmd.cursor) return ack({ entries: [keep, orphan, locator], nextCursor: "second" });
            return ack({ entries: [retire], nextCursor: invalid ? "second" : null });
          }
          if (cmd.type !== "ReconcileRetainedMetadata" || !fence)
            throw new Error("unexpected command");
          if (late && cmd.entry.agentId === retire.agentId)
            await db
              .update(agents)
              .set({ worktreePath: retire.path })
              .where(eq(agents.id, Number(retire.agentId)));
          await fence(() => {
            sent.push(cmd.scope + ":" + cmd.entry.agentId);
          });
          return ack({});
        },
      );
      // Older runtimes receive only the ordinary directory sweep.
      await sweepWorktrees(db, { runtimeId });
      expect(sent).toEqual([]);
      vi.mocked(runtimeHasCapability).mockReturnValue(true);
      invalid = true;
      await sweepWorktrees(db, { runtimeId });
      expect(sent).toEqual([]);
      invalid = false;
      await sweepWorktrees(db, { runtimeId });
      expect(sent).toEqual([
        "agent:" + orphan.agentId,
        "locator:" + orphan.agentId,
        "workspace:" + retire.agentId,
      ]);
      await db.update(taskEffects).set({ state: "pending" }).where(eq(taskEffects.id, demandId));
      sent.length = 0;
      await sweepWorktrees(db, { runtimeId });
      expect(sent).toEqual(["agent:" + orphan.agentId, "locator:" + orphan.agentId]);
      await db.update(taskEffects).set({ state: "dead" }).where(eq(taskEffects.id, demandId));
      for (const outcome of ["error", "success"] as const) {
        await setClosedTaskState(db, s.taskId, WITHIN_GRACE_FINISHED_AT(), outcome);
        sent.length = 0;
        await sweepWorktrees(db, { runtimeId });
        expect(sent).toEqual([
          "agent:" + orphan.agentId,
          "locator:" + orphan.agentId,
          "workspace:" + retire.agentId,
        ]);
      }
      sent.length = 0;
      late = true;
      await sweepWorktrees(db, { runtimeId });
      expect(sent).toEqual(["agent:" + orphan.agentId, "locator:" + orphan.agentId]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps deleting directories while metadata stays saturated, then drains both with spillover", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const cap = WORKTREE_SWEEP_MAX_DELETES;
      const { runtimeId } = await createTestRuntime(db, { accountId: "acct-sustained" });
      vi.mocked(runtimeHasCapability).mockReturnValue(true);
      const s = await scaffoldTask(db, {
        withWorker: true,
        withRuntime: { coordinatorRuntimeId: runtimeId, workerRuntimeId: runtimeId },
        coordinatorState: "working",
        workerState: "unknown",
      });
      if (!s.worker) throw new Error("missing worker");
      const runtime = statefulRetentionRuntime();
      vi.mocked(sendRuntimeCommand).mockImplementation(runtime.send);
      // Never retirable or deletable: a live owner's directory and workspace
      // record, and the session locator of an agent that still exists.
      const liveRecord = retainedWorkspace(s.coordinator.id, "repo");
      const liveDir = orphanDir(s.coordinator.id);
      const survivorLocator: RetainedEntry = {
        kind: "sessionLocator",
        agentId: String(s.worker.id),
        revision: randomUUID(),
      };
      runtime.addMetadata(liveRecord, survivorLocator);
      runtime.addDirs(liveDir);
      let nextRecord = 100_000;
      let nextDir = 200_000;
      const orphanRecords = () => runtime.metadata.size - 2;
      const orphanDirs = () => runtime.dirs.size - 1;
      const addRecords = (n: number) => {
        for (let i = 0; i < n; i += 1) runtime.addMetadata(retainedWorkspace(nextRecord++));
      };
      const addDirs = (n: number) => {
        for (let i = 0; i < n; i += 1) runtime.addDirs(orphanDir(nextDir++));
      };
      const removedEver = new Set<string>();
      const pass = async () => {
        const eligible = orphanRecords();
        const expected = splitSweepCap(Math.min(eligible, cap), Math.min(orphanDirs(), cap));
        runtime.startPass();
        const summary = await sweepWorktrees(db, { runtimeId });
        const { reconciled, removed } = runtime.pass;
        expect(reconciled.length + removed.length).toBeLessThanOrEqual(cap);
        expect(reconciled).toHaveLength(expected.metadata);
        expect(removed).toHaveLength(expected.directories);
        expect(summary).toMatchObject({
          retainedRecordsAttempted: expected.metadata,
          retainedRecordsRetired: expected.metadata,
          retainedRecordsDeferred: eligible - expected.metadata,
          retainedPathsListed: 0,
          deleted: expected.directories,
        });
        for (const path of removed) {
          expect(removedEver.has(path)).toBe(false);
          removedEver.add(path);
        }
        expect(runtime.metadata.has(liveRecord.revision)).toBe(true);
        expect(runtime.metadata.has(survivorLocator.revision)).toBe(true);
        expect(runtime.dirs.has(liveDir.path)).toBe(true);
        return { reconciled: reconciled.length, removed: removed.length };
      };

      // Incident shape: metadata above the cap, a few directories, no overlap.
      addDirs(3);
      for (let round = 0; round < 6; round += 1) {
        addRecords(cap + 10 - orphanRecords());
        // A directory backlog of its own in one round, a trickle otherwise.
        if (round === 3) addDirs(2 * cap);
        else if (round > 0) addDirs(2);
        const { reconciled, removed } = await pass();
        expect(reconciled).toBeGreaterThanOrEqual(Math.ceil(cap / 2));
        expect(removed).toBeGreaterThanOrEqual(1);
      }

      // Losing the session during metadata cleanup aborts the run before any
      // directory delete goes out; the next run picks up where it left off.
      addRecords(cap + 10 - orphanRecords());
      runtime.supersedeNextReconcile = true;
      runtime.startPass();
      await expect(sweepWorktrees(db, { runtimeId })).rejects.toBeInstanceOf(
        SessionSupersededError,
      );
      expect(runtime.pass).toEqual({ reconciled: [], removed: [] });

      // Stop refilling: both backlogs drain, and the side left with demand
      // takes the capacity the empty one no longer needs.
      addRecords(2 * cap);
      const bound = Math.ceil((orphanRecords() + orphanDirs()) / cap) + 1;
      const drained: { reconciled: number; removed: number }[] = [];
      while (orphanRecords() + orphanDirs() > 0) {
        expect(drained.length).toBeLessThan(bound);
        drained.push(await pass());
      }
      expect(
        drained.some(
          ({ reconciled, removed }) =>
            reconciled > Math.ceil(cap / 2) || removed > Math.floor(cap / 2),
        ),
      ).toBe(true);
      expect(runtime.repeats).toBe(0);
      expect([...runtime.metadata.keys()].sort()).toEqual(
        [liveRecord.revision, survivorLocator.revision].sort(),
      );
      expect([...runtime.dirs.keys()]).toEqual([liveDir.path]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps a held but deferred overlap out of ordinary deletion and counts eligible records past the hold", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const cap = WORKTREE_SWEEP_MAX_DELETES;
      const runtimeId = "retention-overlap";
      vi.mocked(runtimeHasCapability).mockReturnValue(true);
      const runtime = statefulRetentionRuntime();
      vi.mocked(sendRuntimeCommand).mockImplementation(runtime.send);
      // Every record has its directory on disk; five more than the hold.
      const records = Array.from({ length: cap + 5 }, (_, i) =>
        retainedWorkspace(300_000 + i, "repo"),
      );
      runtime.addMetadata(...records);
      runtime.addDirs(...records.map((_, i) => orphanDir(300_000 + i)));
      runtime.addDirs(...Array.from({ length: 30 }, (_, i) => orphanDir(400_000 + i)));
      const held = new Set(
        records.slice(0, cap).map((r) => (r.kind === "workspace" ? r.path : "")),
      );

      runtime.startPass();
      const first = await sweepWorktrees(db, { runtimeId });
      const half = Math.floor(cap / 2);
      expect(runtime.pass.reconciled).toEqual(records.slice(0, cap - half).map((r) => r.revision));
      expect(runtime.pass.removed).toHaveLength(half);
      expect(runtime.pass.removed.filter((path) => held.has(path))).toEqual([]);
      expect(first).toMatchObject({
        retainedRecordsAttempted: cap - half,
        retainedRecordsDeferred: cap + 5 - (cap - half),
        retainedPathsListed: cap,
        // The five records past the hold were never excluded from the scan.
        sweepable: 30 + 5,
        deleted: half,
        truncatedByCap: 30 + 5 - half,
      });

      // Drain the rest under the effective cap. Each run holds the first `cap`
      // records, keeps their directories out of ordinary deletion, and defers
      // only what its split leaves; the last runs fall below the hold.
      const bound = Math.ceil((runtime.metadata.size + runtime.dirs.size) / cap) + 2;
      let belowHold = false;
      for (let run = 0; runtime.metadata.size + runtime.dirs.size > 0; run += 1) {
        expect(run).toBeLessThan(bound);
        const eligible = runtime.metadata.size;
        const heldPaths = new Set(
          [...runtime.metadata.values()]
            .slice(0, cap)
            .flatMap((r) => (r.kind === "workspace" ? [r.path] : [])),
        );
        const overlaps = [...runtime.dirs.keys()].filter((path) => heldPaths.has(path)).length;
        const split = splitSweepCap(
          Math.min(eligible, cap),
          Math.min(runtime.dirs.size - overlaps, cap),
        );
        belowHold ||= eligible > 0 && eligible <= cap;
        runtime.startPass();
        const summary = await sweepWorktrees(db, { runtimeId });
        expect(runtime.pass.removed.filter((path) => heldPaths.has(path))).toEqual([]);
        expect(summary).toMatchObject({
          retainedRecordsAttempted: split.metadata,
          retainedRecordsDeferred: eligible - split.metadata,
          retainedPathsListed: overlaps,
          deleted: split.directories,
        });
      }
      expect(belowHold).toBe(true);
      expect(runtime.repeats).toBe(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("clamps a configured cap of one to two so both inventories progress every run", async () => {
    const original = process.env.WORKTREE_SWEEP_MAX_DELETES;
    process.env.WORKTREE_SWEEP_MAX_DELETES = "1";
    vi.resetModules();
    const { db, pglite } = await createTestDatabase();
    try {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const commands = await import("@/server/runtime/commands");
      const connection = await import("@/server/runtime/connection");
      const sweep = await import("@/server/engine/worktree-sweep");
      expect(sweep.WORKTREE_SWEEP_MAX_DELETES).toBe(2);
      expect(
        warnSpy.mock.calls.some(
          ([msg]) =>
            typeof msg === "string" &&
            msg.includes("WORKTREE_SWEEP_MAX_DELETES=1") &&
            msg.includes("using 2"),
        ),
      ).toBe(true);
      vi.mocked(connection.runtimeHasCapability).mockReturnValue(true);
      const runtime = statefulRetentionRuntime();
      vi.mocked(commands.sendRuntimeCommand).mockImplementation(runtime.send);
      let next = 500_000;
      const removedEver = new Set<string>();
      for (let round = 0; round < 3; round += 1) {
        while (runtime.metadata.size < 5) runtime.addMetadata(retainedWorkspace(next++));
        while (runtime.dirs.size < 5) runtime.addDirs(orphanDir(next++));
        runtime.startPass();
        const summary = await sweep.sweepWorktrees(db, { runtimeId: "retention-cap-one" });
        expect(runtime.pass.reconciled).toHaveLength(1);
        expect(runtime.pass.removed).toHaveLength(1);
        expect(summary).toMatchObject({ retainedRecordsAttempted: 1, deleted: 1 });
        const [path] = runtime.pass.removed;
        expect(removedEver.has(path ?? "")).toBe(false);
        removedEver.add(path ?? "");
      }
      expect(runtime.repeats).toBe(0);
    } finally {
      if (original === undefined) delete process.env.WORKTREE_SWEEP_MAX_DELETES;
      else process.env.WORKTREE_SWEEP_MAX_DELETES = original;
      vi.resetModules();
      await destroyTestDatabase(pglite);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Branch pruning: the keep set, its send from a completed pass, and the SQL
// proof of terminality it rests on.
// ─────────────────────────────────────────────────────────────────────────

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
      finishedAt: AGED_FINISHED_AT(),
    })
    .where(eq(taskStates.taskId, taskId));
}

function pruneCalls() {
  return vi.mocked(sendRuntimeCommand).mock.calls.filter(([, c]) => c.type === "PruneBranches");
}

/**
 * Answers one sweep pass per runtime: its retained records and listed
 * directories, or `"fail"` for a listing that errors. Every worktree action is
 * ACKed; PruneBranches answers with `prune`.
 */
function pruneRuntimes(
  runtimes: Record<string, { retained: RetainedEntry[]; dirs: WorktreeEntry[] } | "fail">,
  prune: () => Promise<CommandAckMessage>,
) {
  vi.mocked(sendRuntimeCommand).mockImplementation((runtimeId, command) => {
    const runtime = runtimes[runtimeId];
    switch (command.type) {
      case "ListRetainedMetadata":
        return Promise.resolve(
          ack({ entries: runtime === "fail" ? [] : (runtime?.retained ?? []), nextCursor: null }),
        );
      case "ListWorktrees":
        if (runtime === undefined || runtime === "fail")
          return Promise.reject(new Error(`runtime ${runtimeId} unreachable`));
        return Promise.resolve(
          command.checkPaths
            ? ack({
                entries: [],
                unparsed: [],
                nextCursor: null,
                missingPaths: [],
                artifactFreePaths: [],
              })
            : listWorktreesAck(runtime.dirs),
        );
      case "ReconcileRetainedMetadata":
      case "RemoveWorktree":
        return Promise.resolve(ack({}));
      case "PruneBranches":
        return prune();
      default:
        return Promise.reject(new Error(`unexpected command ${command.type}`));
    }
  });
}

/** `<runtime>:<command>` for every non-listing command the sweep sent, in send order. */
function actionSequence(): string[] {
  return vi
    .mocked(sendRuntimeCommand)
    .mock.calls.filter(([, c]) => c.type !== "ListWorktrees" && c.type !== "ListRetainedMetadata")
    .map(([runtimeId, c]) => `${runtimeId}:${c.type}`);
}

/** An aged, proven-terminal task on `runtimeId` whose two agent trees are listed. */
async function scaffoldAgedTrees(db: TestDb, label: string, runtimeId: string) {
  const s = await scaffoldBranchTask(db, label, { coordinator: runtimeId, worker: runtimeId });
  await closeTask(db, s.taskId, { outcome: "success", cause: "user" });
  await db
    .update(agents)
    .set({
      turnIncarnationId: TEST_SPAWN_INCARNATION,
      worktreePath: sql`'/data/repos/worktrees/r/' || ${agents.id}::text`,
    })
    .where(eq(agents.taskId, s.taskId));
  return [s.coordinator.id, s.worker.id].map((agentId): WorktreeEntry => ({
    repo: "r",
    agentId,
    sizeBytes: null,
    hasGitdir: true,
    path: mkWirePath("r", agentId),
  }));
}

/** Answers an empty, complete directory pass and the given PruneBranches ack. */
function pruneRuntime(prune: () => Promise<CommandAckMessage>) {
  vi.mocked(sendRuntimeCommand).mockImplementation((_runtimeId, command) => {
    if (command.type === "ListWorktrees")
      return Promise.resolve(
        command.checkPaths
          ? ack({
              entries: [],
              unparsed: [],
              nextCursor: null,
              missingPaths: [],
              artifactFreePaths: [],
            })
          : listWorktreesAck([]),
      );
    if (command.type === "PruneBranches") return prune();
    return Promise.reject(new Error(`unexpected command ${command.type}`));
  });
}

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
      pruneRuntime(() => Promise.reject(new Error("an oversized keep set must not be sent")));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const summary = await sweepWorktrees(db, { runtimeId });
      expect(pruneCalls()).toEqual([]);
      expect(summary).toMatchObject({ runtimesQueried: 1, branchesPruned: 0 });
      expect(warn.mock.calls.map(([msg]) => String(msg))).toContainEqual(
        expect.stringContaining("keep set exceeds the 50000-branch cap"),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("sweepWorktrees: branch prune", () => {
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
        pruneRuntime(() => Promise.resolve(ack({ deleted: 0, failed: 0, reposSkipped: 0 })));
        expect(await loadBranchKeepSet(db, runtimeId)).toEqual({ status: "unproven_repository" });
        await sweepWorktrees(db, { runtimeId });
        expect(pruneCalls()).toHaveLength(0);

        await db
          .update(agents)
          .set({ executionRepo: { kind: "scratch", projectId: task.projectId, readOnly: false } })
          .where(eq(agents.id, task.worker.id));
        await sweepWorktrees(db, { runtimeId });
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

  it("sends the keep set after a completed pass behind the capability and sums the ACK counts", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, { accountId: "acct-prune-send" });
      await scaffoldBranchTask(db, "live", { coordinator: runtimeId });
      vi.mocked(runtimeHasCapability).mockImplementation(
        (_rt, capability) => capability === PRUNE_BRANCHES_CAPABILITY,
      );
      pruneRuntime(() => Promise.resolve(ack({ deleted: 7, failed: 2, reposSkipped: 1 })));
      const info = vi.spyOn(console, "info").mockImplementation(() => undefined);

      const summary = await sweepWorktrees(db, { runtimeId });

      expect(summary).toMatchObject({
        branchesPruned: 7,
        branchPruneFailed: 2,
        branchPruneReposSkipped: 1,
      });
      const calls = pruneCalls();
      expect(calls).toHaveLength(1);
      const [call] = calls;
      expect(call?.[0]).toBe(runtimeId);
      expect(call?.[1]).toEqual({
        type: "PruneBranches",
        repos: [{ repoUrl: PROJECT_REPO_URL, keepBranches: ["live/coordinator", "live/worker"] }],
      });
      expect(call?.[2]).toBe(PRUNE_BRANCHES_ACK_TIMEOUT_MS);
      // The command type alone makes sendRuntimeCommand require the capability.
      expect(call).toHaveLength(7);
      expect(info.mock.calls.map(([msg]) => String(msg))).toContainEqual(
        expect.stringContaining("7 branch(es) pruned with 2 failed and 1 repo(s) skipped"),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("skips runtimes without the capability, an undispatched send and a failed pass; a failed prune never fails the sweep, session and lease loss do", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, { accountId: "acct-prune-skip" });
      await scaffoldBranchTask(db, "live", { coordinator: runtimeId });
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      vi.spyOn(console, "info").mockImplementation(() => undefined);
      const zero = {
        branchesPruned: 0,
        branchPruneFailed: 0,
        branchPruneReposSkipped: 0,
        branchPruneRuntimesFailed: 0,
      };

      // No capability advertised: nothing is sent.
      pruneRuntime(() => Promise.reject(new Error("must not be sent")));
      expect(await sweepWorktrees(db, { runtimeId })).toMatchObject(zero);
      expect(pruneCalls()).toEqual([]);

      // The selected socket's gate refuses: skipped, not failed.
      vi.mocked(runtimeHasCapability).mockImplementation(
        (_rt, capability) => capability === PRUNE_BRANCHES_CAPABILITY,
      );
      pruneRuntime(() =>
        Promise.reject(
          new CommandNotDispatchedError("no capability", {
            missingCapabilities: [PRUNE_BRANCHES_CAPABILITY],
          }),
        ),
      );
      expect(await sweepWorktrees(db, { runtimeId })).toMatchObject({
        ...zero,
        runtimesQueried: 1,
      });
      expect(pruneCalls()).toHaveLength(1);

      // A malformed result and a rejected ACK warn; the sweep completes.
      for (const prune of [
        () => Promise.resolve(ack({ deleted: -1, failed: 0, reposSkipped: 0 })),
        () => Promise.reject(new Error("runtime rejected the prune")),
      ]) {
        vi.mocked(sendRuntimeCommand).mockReset();
        pruneRuntime(prune);
        expect(await sweepWorktrees(db, { runtimeId })).toMatchObject({
          ...zero,
          runtimesQueried: 1,
          branchPruneRuntimesFailed: 1,
        });
        expect(pruneCalls()).toHaveLength(1);
      }

      // Session loss, an ACK lost with its socket, and lease loss still abort
      // the sweep.
      for (const loss of [
        new SessionSupersededError("socket replaced"),
        new CommandAckLostError({
          runtimeId,
          commandId: "prune-lost",
          commandType: "PruneBranches",
          dispatchedAt: new Date(),
          message: "socket invalidated before the ACK",
        }),
        new WakeupLeaseLostError(runtimeId),
      ]) {
        pruneRuntime(() => Promise.reject(loss));
        await expect(sweepWorktrees(db, { runtimeId })).rejects.toBe(loss);
      }

      // A failed directory pass prunes nothing.
      vi.mocked(sendRuntimeCommand).mockReset();
      vi.mocked(sendRuntimeCommand).mockImplementation((_runtimeId, command) =>
        Promise.reject(new Error(`runtime unreachable for ${command.type}`)),
      );
      expect(await sweepWorktrees(db, { runtimeId })).toMatchObject({
        ...zero,
        runtimesFailed: 1,
      });
      expect(pruneCalls()).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("treats an ACK timeout on a current session as a failed prune: the scanned removals go out and the sweep completes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, { accountId: "acct-prune-timeout" });
      const dirs = [...(await scaffoldAgedTrees(db, "aged", runtimeId)), orphanDir(990_001)];
      vi.mocked(runtimeHasCapability).mockImplementation(
        (_rt, capability) => capability === PRUNE_BRANCHES_CAPABILITY,
      );
      const timeout = new CommandAckTimeoutError({
        runtimeId,
        commandId: "prune-timeout",
        commandType: "PruneBranches",
        dispatchedAt: new Date(),
        timeoutMs: PRUNE_BRANCHES_ACK_TIMEOUT_MS,
      });
      pruneRuntimes({ [runtimeId]: { retained: [], dirs } }, () => Promise.reject(timeout));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const info = vi.spyOn(console, "info").mockImplementation(() => undefined);

      const summary = await sweepWorktrees(db, { runtimeId });

      expect(summary).toMatchObject({
        runtimesQueried: 1,
        runtimesFailed: 0,
        deleted: 3,
        deleteFailed: 0,
        branchesPruned: 0,
        branchPruneRuntimesFailed: 1,
      });
      const removedPaths = removeWorktreeCalls().map(({ command }) =>
        command.type === "RemoveWorktree" ? command.worktreePath : command.type,
      );
      expect(removedPaths).toHaveLength(dirs.length);
      expect(removedPaths).toEqual(expect.arrayContaining(dirs.map((dir) => dir.path)));
      expect(actionSequence()).toEqual([
        ...dirs.map(() => `${runtimeId}:RemoveWorktree`),
        `${runtimeId}:PruneBranches`,
      ]);
      expect(warn).toHaveBeenCalledWith(
        `[worktree-sweep] runtime ${runtimeId}: branch prune failed —`,
        timeout,
      );
      expect(info.mock.calls.map(([msg]) => String(msg))).toContainEqual(
        expect.stringContaining("1 runtime prune(s) failed"),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("prunes a completed runtime only after every worktree action of the pass; a failed pass gets no prune", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId: completed } = await createTestRuntime(db, {
        accountId: "acct-prune-order",
      });
      const { runtimeId: failed } = await createTestRuntime(db, {
        accountId: "acct-prune-order-failed",
      });
      vi.mocked(getConnectedRuntimeIds).mockReturnValue([completed, failed]);
      vi.mocked(runtimeHasCapability).mockReturnValue(true);
      await scaffoldBranchTask(db, "live", { coordinator: completed });
      await scaffoldBranchTask(db, "elsewhere", { coordinator: failed });
      const aged = await scaffoldAgedTrees(db, "aged", completed);
      const retained = retainedWorkspace(990_002, "repo");
      pruneRuntimes(
        {
          [completed]: { retained: [retained], dirs: [...aged, orphanDir(990_002)] },
          [failed]: "fail",
        },
        () => Promise.resolve(ack({ deleted: 2, failed: 0, reposSkipped: 0 })),
      );
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      vi.spyOn(console, "info").mockImplementation(() => undefined);

      const summary = await sweepWorktrees(db);

      expect(summary).toMatchObject({
        runtimesQueried: 1,
        runtimesFailed: 1,
        retainedRecordsRetired: 1,
        retainedPathsListed: 1,
        deleted: 2,
        branchesPruned: 2,
        branchPruneRuntimesFailed: 0,
      });
      // The aged task's branches are absent from the keep set, and the
      // removals that release them from their worktrees settle first.
      expect(actionSequence()).toEqual([
        `${completed}:ReconcileRetainedMetadata`,
        `${completed}:RemoveWorktree`,
        `${completed}:RemoveWorktree`,
        `${completed}:PruneBranches`,
      ]);
      expect(pruneCalls().map(([, command]) => command)).toEqual([
        {
          type: "PruneBranches",
          repos: [{ repoUrl: PROJECT_REPO_URL, keepBranches: ["live/coordinator", "live/worker"] }],
        },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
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
