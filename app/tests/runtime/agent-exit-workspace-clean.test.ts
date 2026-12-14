import * as connectionModule from "@/server/runtime/connection";
import * as commandsModule from "@/server/runtime/commands";
import { checkedSpyOn } from "../helpers/runtime-command-mocks";
import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
/**
 * WHERE the project cleanup command is launched from, and why it is not one
 * step earlier.
 *
 * `cleanWorkspaceIfRetired` reads `agentWorkspaceIsRetired`, whose first test is
 * `isStoppedAgentState` — `unknown` or `errored`. A coordinator's `stop_agent`
 * ends in an `AgentStateChanged(idle)` commit that writes `state = "idle"` and
 * queues a `StopAgent`; the row only reaches `unknown` when the runtime reports
 * the exit that stop causes, a second or two later. A clean asked for in the
 * idle commit can therefore only ever answer `not_claimed`, which is exactly
 * what production did on every worker shutdown for as long as the feature
 * existed — silently, because `not_claimed` is also the ordinary skip.
 *
 * So the launch lives on the exit commit, and these tests pin it there: idle
 * sends nothing, the following exit sends exactly one `CleanWorktree`, and an
 * exit with no shutdown behind it sends none.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { waitFor } from "../helpers/assert";
import { createTestRuntime, seedWorkflowWithTwoAgents } from "../helpers/runtime-fixtures";
import { agents, projects, runtimes } from "@/server/db/schema";
import { authorityForRuntime, resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import {
  identifiedRuntimeSignal,
  TEST_EXECUTION_IDENTITY,
  TEST_STREAM_EPOCH,
  testSignalContext,
  testSignalId,
} from "../helpers/runtime-signal";

vi.mock("@/server/runtime/commands", { spy: true });
vi.mock("@/server/runtime/connection", { spy: true });

type SentCommand = Parameters<typeof sendRuntimeCommand>[1];

function cleanCommands(): SentCommand[] {
  return vi
    .mocked(sendRuntimeCommand)
    .mock.calls.filter(([, command]) => command.type === "CleanWorktree")
    .map(([, command]) => command);
}

beforeEach(() => {
  resetRuntimeConnectionsForTests();
  vi.clearAllMocks();
  vi.mocked(connectionModule.isRuntimeConnected).mockReturnValue(true);
  vi.mocked(connectionModule.authorityForRuntime).mockReturnValue(null);
  vi.mocked(connectionModule.runtimeHasCapability).mockReturnValue(true);
  checkedSpyOn(commandsModule, "sendRuntimeCommand").mockImplementation(
    async (
      _runtimeId,
      _command,
      _timeout,
      _authority,
      _commandId,
      beforeDispatch,
      dispatchFence,
    ) => {
      await beforeDispatch?.();
      await dispatchFence?.(() => undefined);
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: "test",
        accepted: true,
      } as const;
    },
  );
});

async function seedRetiringWorker(db: Awaited<ReturnType<typeof createTestDatabase>>["db"]) {
  const { runtimeId } = await createTestRuntime(db, {
    accountId: crypto.randomUUID(),
  });
  const fixture = await seedWorkflowWithTwoAgents(db, {
    workerRuntimeId: runtimeId,
    coordinatorRuntimeId: runtimeId,
    executionIdentity: TEST_EXECUTION_IDENTITY,
  });
  const connectionId = crypto.randomUUID();
  await db
    .update(runtimes)
    .set({
      accountId: fixture.accountId,
      status: "connected",
      activeConnectionId: connectionId,
      activeConnectionSeq: 0,
    })
    .where(eq(runtimes.id, runtimeId));
  await setRuntimeStateStream(db, runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
  await db
    .update(projects)
    .set({ cleanupCommand: "cargo clean" })
    .where(eq(projects.id, fixture.projectId));
  const ctx = testSignalContext({ runtimeId, connectionId, signalId: testSignalId(4101) });
  vi.mocked(authorityForRuntime).mockReturnValue(ctx.sessionAuthority);
  const nextCtx = (sequence: number) =>
    testSignalContext({ runtimeId, connectionId, signalId: testSignalId(sequence) });
  return { runtimeId, connectionId, fixture, ctx, nextCtx };
}

describe("workspace clean launches on the exit commit", () => {
  it("sends nothing on the idle commit and exactly one CleanWorktree on the exit", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { fixture, ctx, nextCtx } = await seedRetiringWorker(db);
      await db
        .update(agents)
        .set({
          state: "working",
          pid: 4242,
          worktreePath: "/repos/worktrees/bucket/w",
          shutdownRequestedAt: new Date(),
          dreamingRequestedAt: new Date(),
        })
        .where(eq(agents.id, fixture.workerAgentId));
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");

      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "AgentStateChanged",
          agentId: String(fixture.workerAgentId),
          state: { newState: "idle" },
        }),
        ctx,
      );
      // The dreaming shutdown DID queue its StopAgent — the point is that the
      // clean is not queued alongside it, while the row still reads `idle`.
      expect(cleanCommands()).toHaveLength(0);
      const [afterIdle] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, fixture.workerAgentId));
      expect(afterIdle?.state).toBe("idle");
      expect(afterIdle?.workspaceCleanedAt).toBeNull();

      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "AgentExited",
          agentId: String(fixture.workerAgentId),
          spawnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
          exitCode: 0,
          signal: null,
          exitReason: "exit",
        }),
        nextCtx(4102),
      );

      const launched = await waitFor(() => cleanCommands()[0]);
      expect(cleanCommands()).toHaveLength(1);
      expect(launched).toMatchObject({
        type: "CleanWorktree",
        command: "cargo clean",
        expectedAgentId: String(fixture.workerAgentId),
      });
      const stamped = await waitFor(async () => {
        const [row] = await db.select().from(agents).where(eq(agents.id, fixture.workerAgentId));
        return row?.workspaceCleanedAt ?? null;
      });
      expect(stamped).toBeInstanceOf(Date);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("sends no CleanWorktree when the exit was not a shutdown and the task is open", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { fixture, ctx } = await seedRetiringWorker(db);
      await db
        .update(agents)
        .set({ state: "working", pid: 4343, worktreePath: "/repos/worktrees/bucket/w" })
        .where(eq(agents.id, fixture.workerAgentId));
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");

      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "AgentExited",
          agentId: String(fixture.workerAgentId),
          spawnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
          exitCode: 1,
          signal: null,
          exitReason: "error",
        }),
        ctx,
      );

      const [row] = await db.select().from(agents).where(eq(agents.id, fixture.workerAgentId));
      expect(row?.state).toBe("unknown");
      expect(cleanCommands()).toHaveLength(0);
      expect(row?.workspaceCleanedAt).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
