import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
/**
 * The sweeper's cleanup-command branch, driven through the real `sweepWorktrees`
 * pagination rather than the helper alone.
 *
 * The prompt paths (retire, `stop_agent`, terminal closure) reach most trees the
 * moment their agent is done with them. They miss the rest: a runtime that was
 * offline when its task closed, an agent that exited before anyone stopped it, a
 * worker stopped when its coordinator went. This is the pass that catches those,
 * and the one place a badly-behaved command could otherwise be re-launched every
 * six hours forever.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agents, projects, taskStates, tasks } from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import type { TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import type { CommandAckMessage, WorktreeEntry } from "@/server/runtime/protocol";

vi.mock("@/server/runtime/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
  getConnectedRuntimeIds: vi.fn((): string[] => []),
  // These runtimes enumerate worktrees, not retained metadata.
  runtimeHasCapability: vi.fn(() => false),
}));

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock() };
});

import {
  getConnectedRuntimeIds,
  registerStubRuntimeSocket,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { sweepWorktrees } from "@/server/engine/worktree-sweep";

function listAck(entries: WorktreeEntry[]): CommandAckMessage {
  return {
    v: RUNTIME_PROTOCOL_VERSION,
    kind: "commandAck",
    commandId: "test-ack",
    accepted: true,
    result: { entries, unparsed: [], nextCursor: null },
  };
}

function acceptedAck(): CommandAckMessage {
  return { v: RUNTIME_PROTOCOL_VERSION, kind: "commandAck", commandId: "test-ack", accepted: true };
}

function entryFor(agentId: number): WorktreeEntry {
  return {
    repo: "r",
    agentId,
    sizeBytes: null,
    hasGitdir: true,
    path: `/data/repos/worktrees/r/${String(agentId)}`,
  };
}

function scratchEntryFor(agentId: number): WorktreeEntry {
  return {
    repo: "agents",
    agentId,
    sizeBytes: null,
    hasGitdir: false,
    path: scratchPathFor(agentId),
  };
}

const scratchPathFor = (agentId: number) => `/data/repos/agents/${String(agentId)}/scratch`;

/** Answer ListWorktrees with `entries`; accept everything else. */
function runtimeAnswers(entries: WorktreeEntry[]) {
  vi.mocked(sendRuntimeCommand)
    .mockReset()
    .mockImplementation((_runtimeId, command) => {
      if (command.type === "ListWorktrees") return Promise.resolve(listAck(entries));
      return Promise.resolve(acceptedAck());
    });
}

const cleanSends = () =>
  vi.mocked(sendRuntimeCommand).mock.calls.filter(([, c]) => c.type === "CleanWorktree");

beforeEach(() => {
  vi.mocked(sendRuntimeCommand).mockReset();
});

afterEach(resetRuntimeConnectionsForTests);

/**
 * A task that is still running, with one agent that is done with its worktree.
 * The goal-task shape: the tree is kept (the task is nowhere near closing) and
 * nothing else will ever come back to it.
 */
async function retiredAgentOnLiveTask(
  db: TestDb,
  runtimeId: string,
  opts: { stopReason?: string | null; state?: "unknown" | "working"; cleanupCommand?: string } = {},
) {
  const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "unknown" });
  await db
    .update(projects)
    .set({ cleanupCommand: opts.cleanupCommand ?? "cargo clean" })
    .where(eq(projects.id, s.projectId));
  await db
    .update(agents)
    .set({
      // The sweeper enumerates a runtime's disk, so the row has to name that
      // runtime for the clean to be claimable against it.
      runtimeId,
      state: opts.state ?? "unknown",
      stopReason: opts.stopReason === undefined ? "retired" : opts.stopReason,
      worktreePath: `/data/repos/worktrees/r/${String(s.coordinator.id)}`,
      turnIncarnationId: crypto.randomUUID(),
    })
    .where(eq(agents.id, s.coordinator.id));
  return s;
}

async function connectedRuntime(db: TestDb) {
  const { runtimeId } = await createTestRuntime(db, { accountId: crypto.randomUUID() });
  const session = registerStubRuntimeSocket(runtimeId);
  await connectTestRuntime(db, runtimeId, { session });
  return runtimeId;
}

/** A fresh database plus the one connected runtime the sweep enumerates. */
async function bootstrap() {
  const { db, pglite } = await createTestDatabase();
  const runtimeId = await connectedRuntime(db);
  vi.mocked(getConnectedRuntimeIds).mockReset().mockReturnValue([runtimeId]);
  return { db, pglite, runtimeId };
}

describe("sweepWorktrees: the cleanup command on kept trees", () => {
  it("cleans a kept tree whose agent is retired, and stamps it so the next pass skips it", async () => {
    const { db, pglite, runtimeId } = await bootstrap();
    try {
      const s = await retiredAgentOnLiveTask(db, runtimeId);
      runtimeAnswers([entryFor(s.coordinator.id)]);

      const summary = await sweepWorktrees(db);

      expect(summary.deleted).toBe(0);
      expect(summary.kept).toBe(1);
      expect(summary.cleaned).toBe(1);
      expect(cleanSends()[0]?.[1]).toMatchObject({
        type: "CleanWorktree",
        command: "cargo clean",
        expectedAgentId: String(s.coordinator.id),
      });
      const [row] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1);
      expect(row?.workspaceCleanedAt).not.toBeNull();

      // Second pass, same tree: already cleaned for this spawn.
      runtimeAnswers([entryFor(s.coordinator.id)]);
      const again = await sweepWorktrees(db);
      expect(again.cleaned).toBe(0);
      expect(cleanSends()).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("never cleans under a live agent", async () => {
    const { db, pglite, runtimeId } = await bootstrap();
    try {
      const s = await retiredAgentOnLiveTask(db, runtimeId, { state: "working" });
      runtimeAnswers([entryFor(s.coordinator.id)]);

      const summary = await sweepWorktrees(db);

      expect(summary.kept).toBe(1);
      expect(summary.cleaned).toBe(0);
      expect(cleanSends()).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reclaims recycled validators stranded on an open task, but not a revived one", async () => {
    const { db, pglite, runtimeId } = await bootstrap();
    try {
      const confirmedAt = new Date("2026-10-22T10:00:00Z");
      const recycled = async (opts: { lastSpawnAt?: Date | null; goal?: boolean }) => {
        const s = await retiredAgentOnLiveTask(db, runtimeId, { stopReason: null });
        if (opts.goal !== false)
          await db.update(tasks).set({ kind: "goal" }).where(eq(tasks.id, s.taskId));
        await db
          .update(agents)
          .set({
            validatorRecycleToken: `validator:${String(s.coordinator.id)}:recycle:0`,
            validatorRecycleStopConfirmedAt: confirmedAt,
            lastSpawnAt:
              opts.lastSpawnAt === undefined ? new Date("2026-10-22T09:00:00Z") : opts.lastSpawnAt,
            executionGeneration: 1,
          })
          .where(eq(agents.id, s.coordinator.id));
        return s.coordinator.id;
      };
      // Done with the tree: recycled on a goal or a regular task, spawned
      // before the recycle or never.
      const goal = await recycled({});
      const neverSpawned = await recycled({ lastSpawnAt: null });
      const regular = await recycled({ goal: false });
      // Held: revived after the recycle.
      const revived = await recycled({ lastSpawnAt: new Date("2026-10-22T11:00:00Z") });
      runtimeAnswers([goal, neverSpawned, regular, revived].map(entryFor));

      const summary = await sweepWorktrees(db);

      expect(summary.cleaned).toBe(3);
      expect(cleanSends().map(([, c]) => c.type === "CleanWorktree" && c.expectedAgentId)).toEqual(
        expect.arrayContaining([String(goal), String(neverSpawned), String(regular)]),
      );
      expect(cleanSends()).toHaveLength(3);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves an interrupted agent's cache alone", async () => {
    const { db, pglite, runtimeId } = await bootstrap();
    try {
      // Stopped, but nothing says it is done: this is what a runtime restart
      // leaves behind, and `resumeInterruptedAgents` will bring it back.
      const s = await retiredAgentOnLiveTask(db, runtimeId, { stopReason: null });
      runtimeAnswers([entryFor(s.coordinator.id)]);

      const summary = await sweepWorktrees(db);

      expect(summary.cleaned).toBe(0);
      expect(cleanSends()).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("caps how many commands one pass launches on a runtime and picks the rest up next time", async () => {
    const { db, pglite, runtimeId } = await bootstrap();
    try {
      const ids: number[] = [];
      for (let i = 0; i < 22; i++) {
        const s = await retiredAgentOnLiveTask(db, runtimeId);
        ids.push(s.coordinator.id);
      }
      runtimeAnswers(ids.map(entryFor));

      const first = await sweepWorktrees(db);
      expect(first.cleaned).toBe(20);
      // The cap bounds what one pass ATTEMPTS, never what it reports as waiting.
      // Reading eligibility off the capped candidate list would report 20 of 20
      // and hide the backlog completely.
      expect(first.cleanDiscovered).toBe(22);
      expect(first.cleanAttempted).toBe(20);
      expect(first.cleanDeferredByCap).toBe(2);

      runtimeAnswers(ids.map(entryFor));
      const second = await sweepWorktrees(db);
      expect(second.cleaned).toBe(2);
      expect(second.cleanDiscovered).toBe(2);
      expect(second.cleanDeferredByCap).toBe(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves a refused tree eligible for the next pass", async () => {
    const { db, pglite, runtimeId } = await bootstrap();
    try {
      const s = await retiredAgentOnLiveTask(db, runtimeId);
      runtimeAnswers([entryFor(s.coordinator.id)]);
      vi.mocked(sendRuntimeCommand).mockImplementation((_runtimeId, command) => {
        if (command.type === "CleanWorktree") return Promise.reject(new Error("refused"));
        if (command.type === "ListWorktrees")
          return Promise.resolve(listAck([entryFor(s.coordinator.id)]));
        return Promise.resolve(acceptedAck());
      });

      const summary = await sweepWorktrees(db);
      expect(summary.cleaned).toBe(0);
      expect(summary.cleanFailed).toBe(1);
      const [row] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1);
      expect(row?.workspaceCleanedAt).toBeNull();

      runtimeAnswers([entryFor(s.coordinator.id)]);
      expect((await sweepWorktrees(db)).cleaned).toBe(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("counts a retired tree whose project configured no command, rather than ignoring it", async () => {
    const { db, pglite, runtimeId } = await bootstrap();
    try {
      const s = await retiredAgentOnLiveTask(db, runtimeId);
      await db.update(projects).set({ cleanupCommand: null }).where(eq(projects.id, s.projectId));
      runtimeAnswers([entryFor(s.coordinator.id)]);

      const summary = await sweepWorktrees(db);

      // The distinction that was missing for eight days: this is "nobody asked
      // for a cleanup", not "the cleanup ran and reclaimed nothing".
      expect(summary.cleanSkippedNoCommand).toBe(1);
      expect(summary.cleanDiscovered).toBe(0);
      expect(summary.cleanAttempted).toBe(0);
      expect(cleanSends()).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("warns about a runtime that cleaned nothing even when another runtime cleaned something", async () => {
    const { db, pglite, runtimeId } = await bootstrap();
    try {
      const brokenRuntimeId = await connectedRuntime(db);
      vi.mocked(getConnectedRuntimeIds).mockReturnValue([runtimeId, brokenRuntimeId]);
      const healthy = await retiredAgentOnLiveTask(db, runtimeId);
      const broken = await retiredAgentOnLiveTask(db, brokenRuntimeId);
      vi.mocked(sendRuntimeCommand)
        .mockReset()
        .mockImplementation((id, command) => {
          if (command.type === "ListWorktrees") {
            return Promise.resolve(
              listAck([
                entryFor(id === runtimeId ? healthy.coordinator.id : broken.coordinator.id),
              ]),
            );
          }
          if (command.type === "CleanWorktree" && id === brokenRuntimeId) {
            return Promise.reject(new Error("refused"));
          }
          return Promise.resolve(acceptedAck());
        });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

      const summary = await sweepWorktrees(db);

      expect(summary.cleaned).toBe(1);
      expect(summary.cleanFailed).toBe(1);
      // A pass-wide `cleaned === 0` test would stay silent here: the healthy
      // runtime's success would cancel the broken one's total failure.
      const lines = warn.mock.calls.map((call) => String(call[0]));
      expect(lines).toContainEqual(
        expect.stringContaining(
          `runtime ${brokenRuntimeId}: 1 eligible kept tree(s) and NONE were cleaned`,
        ),
      );
      expect(lines.some((line) => line.includes(`runtime ${runtimeId}:`))).toBe(false);
      warn.mockRestore();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("cleans a closed task's kept tree too, and never one it is about to delete", async () => {
    const { db, pglite, runtimeId } = await bootstrap();
    try {
      // A failed task keeps its worktrees, and the sweeper refuses them at any
      // age (`keep-task-failed`) — so shrinking them is the only thing anyone
      // can do for that disk until the user acts.
      const s = await retiredAgentOnLiveTask(db, runtimeId, { stopReason: null });
      await db
        .update(taskStates)
        .set({
          phase: "closed",
          outcome: "error",
          closureCause: "other",
          planGate: "none",
          assessMode: "none",
          finishedAt: new Date(),
        })
        .where(eq(taskStates.taskId, s.taskId));
      runtimeAnswers([entryFor(s.coordinator.id)]);

      const summary = await sweepWorktrees(db);

      expect(summary.deleted).toBe(0);
      expect(summary.cleaned).toBe(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  // The runtime's CleanWorktree only admits paths under its worktrees root, and
  // a refused send leaves the tree eligible — so a scratch workspace offered to
  // it fails on every pass and keeps the "NONE were cleaned" warning alive.
  // Each guard (listed path, stored owner path) is exercised on its own.
  it.each([
    { name: "a scratch listing of a scratch owner", listScratch: true, ownerScratch: true },
    {
      name: "a git listing whose owner's workspace is scratch",
      listScratch: false,
      ownerScratch: true,
    },
    {
      name: "a scratch listing whose owner's path is a git worktree",
      listScratch: true,
      ownerScratch: false,
    },
  ])(
    "never offers a scratch workspace to the cleanup command: $name",
    async ({ listScratch, ownerScratch }) => {
      const { db, pglite, runtimeId } = await bootstrap();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const s = await retiredAgentOnLiveTask(db, runtimeId);
        const id = s.coordinator.id;
        if (ownerScratch) {
          await db
            .update(agents)
            .set({ worktreePath: scratchPathFor(id) })
            .where(eq(agents.id, id));
        }
        runtimeAnswers([listScratch ? scratchEntryFor(id) : entryFor(id)]);

        const summary = await sweepWorktrees(db);

        expect(summary.kept).toBe(1);
        expect(summary.cleanDiscovered).toBe(0);
        expect(summary.cleanAttempted).toBe(0);
        expect(summary.cleanFailed).toBe(0);
        expect(summary.cleanNotClaimed).toBe(0);
        expect(cleanSends()).toHaveLength(0);
        const lines = warn.mock.calls.map((call) => String(call[0]));
        expect(lines.some((line) => line.includes("NONE were cleaned"))).toBe(false);
      } finally {
        warn.mockRestore();
        await destroyTestDatabase(pglite);
      }
    },
  );
});
