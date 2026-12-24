import { requestAgentDataRemoval } from "@/server/engine/agent-data-removal";
/**
 * The claim behind the project cleanup command.
 *
 * Four paths can reach the same workspace — the closure effect, the retire tail,
 * the coordinator's `stop_agent` tail, and the sweeper — and nothing orders them
 * against each other. So the interesting cases here are all about what happens
 * when two of them arrive at once, and about what a command still in flight is
 * allowed to write when its agent has already moved on.
 */
import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";
import { eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { wireCommandId } from "@/server/runtime/command-id";
import type { PGlite } from "@electric-sql/pglite";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { agents, projects, runtimes, schedulerWakeups, taskStates } from "@/server/db/schema";
import { runtimeAdmissionHooks } from "@/server/scheduler/admission";
import { requestDispatch, claimDueWakeups, WakeupLeaseLostError } from "@/server/scheduler/wakeups";
import { sessionAuthority, SessionSupersededError } from "@/server/runtime/session-authority";
import { runSendBoundary } from "../helpers/runtime-command-mocks";
import { agentWorkspaceIsRetired, WORKSPACE_CLEAN_CLAIM_TTL_MS } from "@/server/db/lifecycle";

import { isRuntimeConnected, runtimeHasCapability } from "@/server/runtime/connection";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import * as runtimeCommands from "@/server/runtime/commands";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import {
  cleanAgentWorkspace,
  cleanRetiredRuntimeWorkspaces,
  cleanWorkspaceIfRetired,
} from "@/server/engine/workspace-clean";
import { checkedSpyOn } from "../helpers/runtime-command-mocks";

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });
const runtimeCommand = checkedSpyOn(runtimeCommands, "sendRuntimeCommand");

beforeEach(() => {
  process.env.VITEST = "true";
  vi.clearAllMocks();
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
  vi.mocked(runtimeHasCapability).mockReturnValue(true);
  runtimeCommand
    .mockReset()
    .mockImplementation((_runtimeId, _command, _timeoutMs, _authority, commandId) =>
      Promise.resolve({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: commandId ?? "generated",
        accepted: true,
      }),
    );
});

const INCARNATION = "01JZZZZZZZZZZZZZZZZZZZZZZZ";

let pglite: PGlite | undefined;

/** Opens this case's database; `afterEach` destroys it. */
async function openDb() {
  const created = await createTestDatabase();
  pglite = created.pglite;
  return created.db;
}

afterEach(async () => {
  await destroyTestDatabase(pglite);
  pglite = undefined;
});

async function fixture(opts: { cleanupCommand?: string | null } = {}) {
  const db = await openDb();
  const { runtimeId } = await createTestRuntime(db, { accountId: "acct-1" });
  const other = await createTestRuntime(db, { accountId: "acct-1" });
  const s = await scaffoldTask(db, {
    withWorker: false,
    withRuntime: { coordinatorRuntimeId: runtimeId },
  });
  await db
    .update(projects)
    .set({ cleanupCommand: "cleanupCommand" in opts ? opts.cleanupCommand : "cargo clean" })
    .where(eq(projects.id, s.projectId));
  await db
    .update(agents)
    .set({ state: "unknown", turnIncarnationId: INCARNATION, worktreePath: "/w1" })
    .where(eq(agents.id, s.coordinator.id));
  const owner = {
    agentId: s.coordinator.id,
    runtimeId,
    worktreePath: "/w1",
    executionGeneration: 0,
    spawnIncarnationId: INCARNATION,
  };
  return { db, s, runtimeId, otherRuntimeId: other.runtimeId, owner };
}

const cleanSends = () =>
  vi.mocked(sendRuntimeCommand).mock.calls.filter(([, c]) => c.type === "CleanWorktree");

async function agentRow(db: Awaited<ReturnType<typeof fixture>>["db"], id: number) {
  const [row] = await db.select().from(agents).where(eq(agents.id, id)).limit(1);
  if (row === undefined) throw new Error("agent row missing");
  return row;
}

it("discovers retired workspace owners from the database, without a disk listing", async () => {
  const { db, s, runtimeId, owner } = await fixture();
  const opts = {
    authority: sessionAuthority(runtimeId, "workspace-sweep", 1),
    admission: {},
    now: new Date(),
  };
  await cleanRetiredRuntimeWorkspaces(db, runtimeId, opts);
  expect(cleanSends()).toHaveLength(0);
  await db
    .update(agents)
    .set({ shutdownRequestedAt: opts.now })
    .where(eq(agents.id, s.coordinator.id));
  await cleanRetiredRuntimeWorkspaces(db, runtimeId, opts);
  expect(cleanSends()).toHaveLength(1);
  expect(cleanSends()[0]?.[1]).toMatchObject({
    type: "CleanWorktree",
    worktreePath: owner.worktreePath,
    expectedAgentId: String(owner.agentId),
    expectedExecutionGeneration: owner.executionGeneration,
  });
  await cleanRetiredRuntimeWorkspaces(db, runtimeId, opts);
  expect(cleanSends()).toHaveLength(1);
});

describe("periodic workspace cleanup", () => {
  const now = new Date("2026-12-24T10:00:00Z");
  const optsFor = (runtimeId: string) => ({
    authority: sessionAuthority(runtimeId, "workspace-sweep", 1),
    admission: {},
    now,
  });

  it.each([
    { latestSpawn: null, cleans: true },
    { latestSpawn: new Date("2026-12-24T08:00:00Z"), cleans: true },
    { latestSpawn: new Date("2026-12-24T09:30:00Z"), cleans: false },
  ])(
    "selects only recycled validators not revived since confirmation: $latestSpawn",
    async ({ latestSpawn, cleans }) => {
      const { db, runtimeId, owner } = await fixture();
      await db
        .update(agents)
        .set({
          validatorRecycleStopConfirmedAt: new Date("2026-12-24T09:00:00Z"),
          lastSpawnAt: latestSpawn,
        })
        .where(eq(agents.id, owner.agentId));
      await cleanRetiredRuntimeWorkspaces(db, runtimeId, optsFor(runtimeId));
      expect(cleanSends()).toHaveLength(cleans ? 1 : 0);
    },
  );

  it.each(["ready", "removing", "scratch", "live", "no_command"] as const)(
    "checks a closed task's retained workspace: %s",
    async (mode) => {
      const { db, s, runtimeId, owner } = await fixture({
        cleanupCommand: mode === "no_command" ? null : "cargo clean",
      });
      await db
        .update(taskStates)
        .set({
          phase: "closed",
          outcome: "error",
          closureCause: "other",
          planGate: "none",
          assessMode: "none",
          finishedAt: now,
        })
        .where(eq(taskStates.taskId, s.taskId));
      if (mode === "removing") {
        await db.transaction((tx) =>
          requestAgentDataRemoval(tx, [{ agentId: owner.agentId, runtimeId, scope: "checkout" }]),
        );
      } else if (mode === "scratch") {
        await db
          .update(agents)
          .set({ worktreePath: `/repos/agents/${String(owner.agentId)}/scratch` })
          .where(eq(agents.id, owner.agentId));
      } else if (mode === "live") {
        await db.update(agents).set({ state: "working" }).where(eq(agents.id, owner.agentId));
      }
      await cleanRetiredRuntimeWorkspaces(db, runtimeId, optsFor(runtimeId));
      expect(cleanSends()).toHaveLength(mode === "ready" ? 1 : 0);
    },
  );

  it("limits the work per pass and catches up on the next pass", async () => {
    const { db, runtimeId, owner } = await fixture();
    await db.execute(sql`
      INSERT INTO agents (task_id, runtime_id, role_id, state, agent_config, worktree_path,
        branch_name, wire_name, instance_index, stop_reason, turn_incarnation_id)
      SELECT a.task_id, a.runtime_id, a.role_id, 'unknown', a.agent_config, '/w' || n, '',
        'retired_' || n, 1, 'retired', a.turn_incarnation_id
      FROM agents a CROSS JOIN generate_series(1, 52) series(n) WHERE a.id = ${owner.agentId}
    `);
    const opts = optsFor(runtimeId);
    await cleanRetiredRuntimeWorkspaces(db, runtimeId, opts);
    expect(cleanSends()).toHaveLength(50);
    await cleanRetiredRuntimeWorkspaces(db, runtimeId, opts);
    expect(cleanSends()).toHaveLength(52);
    expect(
      new Set(cleanSends().map(([, c]) => c.type === "CleanWorktree" && c.expectedAgentId)).size,
    ).toBe(52);
  });
});

describe("cleanAgentWorkspace", () => {
  it("preserves a paused retained workspace without consuming cleanup ownership", async () => {
    const { db, s, owner } = await fixture();
    await db
      .update(taskStates)
      .set({ pausedAt: new Date(), pausedBy: s.userId })
      .where(eq(taskStates.taskId, s.taskId));
    expect(await cleanAgentWorkspace(db, owner)).toBe("not_claimed");
    expect(cleanSends()).toEqual([]);
    expect(await agentRow(db, owner.agentId)).toMatchObject({
      workspaceCleanClaimId: null,
      workspaceCleanClaimedAt: null,
      workspaceCleanedAt: null,
    });
  });

  it("sends the project's command once and stamps the spawn", async () => {
    const { db, s, owner } = await fixture();

    expect(await cleanAgentWorkspace(db, owner)).toBe("cleaned");

    const sends = cleanSends();
    expect(sends.length).toBe(1);
    expect(sends[0]?.[1]).toMatchObject({
      type: "CleanWorktree",
      worktreePath: "/w1",
      command: "cargo clean",
      expectedAgentId: String(s.coordinator.id),
    });
    const row = await agentRow(db, s.coordinator.id);
    expect(row.workspaceCleanedAt).not.toBeNull();
    expect(row.workspaceCleanClaimId).toBeNull();
  });

  it.each(["wakeup", "session"] as const)(
    "refuses a clean send after losing the %s fence",
    async (fence) => {
      const { db, s, runtimeId, owner } = await fixture();
      const now = new Date("2026-10-08T12:00:00Z");
      const local = { runtimeId, connectionId: "clean-session", activeConnectionSeq: 1 };
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: local.connectionId,
          activeConnectionSeq: 1,
          connectionLeaseAt: now,
        })
        .where(eq(runtimes.id, runtimeId));
      await db.transaction(async (tx) => {
        await requestDispatch(tx, runtimeId, { now });
      });
      const [wakeup] = await claimDueWakeups(db, { now, localSessions: [local], limit: 1 });
      if (!wakeup) throw new Error("wakeup missing");
      const authority = sessionAuthority(runtimeId, local.connectionId, 1);
      const sent = vi.fn();
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        expect(args[3]).toBe(authority);
        if (fence === "wakeup")
          await db
            .update(schedulerWakeups)
            .set({ leaseToken: "replacement" })
            .where(eq(schedulerWakeups.runtimeId, runtimeId));
        else
          await db
            .update(runtimes)
            .set({ activeConnectionId: "replacement", activeConnectionSeq: 2 })
            .where(eq(runtimes.id, runtimeId));
        await runSendBoundary(args, sent);
        return { accepted: true } as never;
      });
      await expect(
        cleanAgentWorkspace(db, owner, {
          now,
          authority,
          admission: runtimeAdmissionHooks({
            db,
            now,
            leaseNow: () => now,
            runtimeId,
            authority,
            leaseToken: wakeup.leaseToken,
            passStartedAt: wakeup.claimedAt,
          }),
        }),
      ).rejects.toBeInstanceOf(fence === "wakeup" ? WakeupLeaseLostError : SessionSupersededError);
      expect(sent).not.toHaveBeenCalled();
      const row = await agentRow(db, s.coordinator.id);
      expect(row.workspaceCleanedAt).toBeNull();
      expect(row.workspaceCleanClaimedAt).toEqual(now);
    },
  );

  it("does nothing when the project has no cleanup command", async () => {
    const { db, owner } = await fixture({ cleanupCommand: null });
    expect(await cleanAgentWorkspace(db, owner)).toBe("no_command");
    expect(cleanSends().length).toBe(0);
  });

  it("lets exactly one of two racing paths send the command", async () => {
    const { db, owner } = await fixture();

    // Closure and the sweeper, arriving together on one workspace.
    const outcomes = await Promise.all([
      cleanAgentWorkspace(db, owner, { commandId: wireCommandId(ulid(), "clean-worktree") }),
      cleanAgentWorkspace(db, owner),
    ]);

    expect(outcomes.filter((o) => o === "cleaned").length).toBe(1);
    expect(outcomes.filter((o) => o === "not_claimed").length).toBe(1);
    expect(cleanSends().length).toBe(1);
  });

  it("skips a workspace already cleaned for this spawn", async () => {
    const { db, owner } = await fixture();
    expect(await cleanAgentWorkspace(db, owner)).toBe("cleaned");
    vi.clearAllMocks();
    vi.mocked(runtimeHasCapability).mockReturnValue(true);

    expect(await cleanAgentWorkspace(db, owner)).toBe("not_claimed");
    expect(cleanSends().length).toBe(0);
  });

  it("stamps nothing when the agent is resurrected while the command is in flight", async () => {
    const { db, s, owner } = await fixture();
    // The resurrection lands mid-command: a respawn bumps the generation and
    // clears the clean columns, so the settle must find no row to write.
    vi.mocked(sendRuntimeCommand).mockImplementationOnce(async () => {
      await db
        .update(agents)
        .set({ executionGeneration: 1, workspaceCleanClaimId: null, workspaceCleanClaimedAt: null })
        .where(eq(agents.id, s.coordinator.id));
      return { accepted: true } as never;
    });

    expect(await cleanAgentWorkspace(db, owner)).toBe("cleaned");

    const row = await agentRow(db, s.coordinator.id);
    expect(row.workspaceCleanedAt).toBeNull();
  });

  it("stamps nothing when the workspace has moved to another runtime", async () => {
    const { db, s, owner, otherRuntimeId } = await fixture();
    vi.mocked(sendRuntimeCommand).mockImplementationOnce(async () => {
      await db
        .update(agents)
        .set({ runtimeId: otherRuntimeId })
        .where(eq(agents.id, s.coordinator.id));
      return { accepted: true } as never;
    });

    expect(await cleanAgentWorkspace(db, owner)).toBe("cleaned");
    expect((await agentRow(db, s.coordinator.id)).workspaceCleanedAt).toBeNull();
  });

  it("releases the claim without stamping when the runtime refuses", async () => {
    const { db, s, owner } = await fixture();
    vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(new Error("refused: agent is live"));

    expect(await cleanAgentWorkspace(db, owner)).toBe("failed");

    const row = await agentRow(db, s.coordinator.id);
    expect(row.workspaceCleanedAt).toBeNull();
    expect(row.workspaceCleanClaimId).toBeNull();
    // Still eligible: the artifacts are all still there.
    expect(await cleanAgentWorkspace(db, owner)).toBe("cleaned");
  });

  it("reclaims a claim whose owner died mid-flight", async () => {
    const { db, s, owner } = await fixture();
    await db
      .update(agents)
      .set({
        workspaceCleanClaimId: "stale",
        workspaceCleanClaimedAt: new Date(Date.now() - WORKSPACE_CLEAN_CLAIM_TTL_MS - 1000),
      })
      .where(eq(agents.id, s.coordinator.id));

    expect(await cleanAgentWorkspace(db, owner)).toBe("cleaned");
  });

  it("never sends the command for a scratch workspace, which the runtime refuses", async () => {
    const { db, s, owner } = await fixture();
    const scratch = `/data/repos/agents/${String(s.coordinator.id)}/scratch`;
    await db.update(agents).set({ worktreePath: scratch }).where(eq(agents.id, s.coordinator.id));

    expect(await cleanAgentWorkspace(db, { ...owner, worktreePath: scratch })).toBe("not_claimed");
    expect(cleanSends().length).toBe(0);
    const row = await agentRow(db, s.coordinator.id);
    expect(row.workspaceCleanClaimId).toBeNull();
    expect(row.workspaceCleanClaimedAt).toBeNull();
    expect(row.workspaceCleanedAt).toBeNull();
  });

  it("holds a fresh claim against a second path", async () => {
    const { db, s, owner } = await fixture();
    await db
      .update(agents)
      .set({ workspaceCleanClaimId: "in-flight", workspaceCleanClaimedAt: new Date() })
      .where(eq(agents.id, s.coordinator.id));

    expect(await cleanAgentWorkspace(db, owner)).toBe("not_claimed");
    expect(cleanSends().length).toBe(0);
  });
});

describe("cleanWorkspaceIfRetired", () => {
  it("cleans a retired agent and leaves an interrupted one alone", async () => {
    const { db, s } = await fixture();
    // Interrupted by a runtime crash: stopped, but nothing says it is done —
    // `resumeInterruptedAgents` will bring it back and it should find its cache.
    expect(await cleanWorkspaceIfRetired(db, s.coordinator.id)).toBe("not_claimed");
    expect(cleanSends().length).toBe(0);

    await db.update(agents).set({ stopReason: "retired" }).where(eq(agents.id, s.coordinator.id));
    expect(await cleanWorkspaceIfRetired(db, s.coordinator.id)).toBe("cleaned");
    expect(cleanSends().length).toBe(1);
  });

  it("cleans an agent asked to shut down", async () => {
    const { db, s } = await fixture();
    await db
      .update(agents)
      .set({ shutdownRequestedAt: new Date() })
      .where(eq(agents.id, s.coordinator.id));

    expect(await cleanWorkspaceIfRetired(db, s.coordinator.id)).toBe("cleaned");
  });

  it("never cleans under a live agent", async () => {
    const { db, s } = await fixture();
    await db
      .update(agents)
      .set({ state: "working", stopReason: "retired" })
      .where(eq(agents.id, s.coordinator.id));

    expect(await cleanWorkspaceIfRetired(db, s.coordinator.id)).toBe("not_claimed");
    expect(cleanSends().length).toBe(0);
  });
});

describe("agentWorkspaceIsRetired: a recycled validator", () => {
  const confirmedAt = new Date("2026-10-22T10:00:00Z");
  const recycled = {
    state: "unknown" as const,
    shutdownRequestedAt: null,
    stopReason: null,
    taskClosed: false,
    validatorRecycleStopConfirmedAt: confirmedAt,
    lastSpawnAt: new Date("2026-10-22T09:00:00Z"),
  };

  it("is done once its recycle confirmed and nothing spawned it since, on any task", () => {
    expect(agentWorkspaceIsRetired(recycled)).toBe(true);
    expect(agentWorkspaceIsRetired({ ...recycled, lastSpawnAt: null })).toBe(true);
    expect(agentWorkspaceIsRetired({ ...recycled, lastSpawnAt: confirmedAt })).toBe(true);
  });

  it.each([
    ["spawned after the recycle", { lastSpawnAt: new Date("2026-10-22T11:00:00Z") }],
    ["recycle not confirmed", { validatorRecycleStopConfirmedAt: null }],
    ["errored after the recycle", { state: "errored" as const }],
    ["live", { state: "working" as const }],
  ])("is not done when %s", (_case, change) => {
    expect(agentWorkspaceIsRetired({ ...recycled, ...change })).toBe(false);
  });
});
