import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import * as connectionModule from "@/server/runtime/connection";
import * as commandsModule from "@/server/runtime/commands";
import { checkedSpyOn } from "../helpers/runtime-command-mocks";
import { getColumns } from "drizzle-orm";
import { runtimeStateStreamCursors } from "@/server/db/schema";
import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
/**
 * An ordered state signal is applied, or it is proven obsolete. It is never
 * quietly abandoned.
 *
 * The regression this pins: a coordinator finished its turn, the runtime emitted
 * idle, and the control plane lost the owner CAS on the agent row. The idle
 * branch turned that into a bare `break`, the receipt still committed
 * `completed`, the runtime acked the frame and dropped it from its outbox, and
 * the agent sat in `working` forever with no log line naming it.
 *
 * The three outcomes asserted here are the whole contract:
 *
 * | outcome | receipt row | ack | agent row |
 * |---|---|---|---|
 * | applied | written | yes | transitioned |
 * | obsolete | written | yes | untouched |
 * | not applied | **absent** | **no** | untouched |
 *
 * The receipt is the ack gate (`connection.ts` only sends `signalAck` for a
 * `completed`/`processed` receipt), so "no receipt row" is what withholds the
 * ack. That redelivery then actually happens is a socket-level claim and lives
 * in `ordered-state-redelivery.test.ts`; this file proves the durable half.
 *
 * ## Why the conflict is injected rather than raced
 *
 * PGlite is one backend behind one connection, so no concurrent writer can
 * change the agent row between the read inside `transitionAgentToLiveAtomically`
 * and the canonical lifecycle owner write — the window the regression needs. A
 * pre-mutation is useless here for the same reason the retry works: the handler
 * re-reads the row and builds `expected` from that read, so it would simply
 * absorb the change. Injecting the owner-conflict error at the runtime lifecycle mutation boundary
 * models that interleaving while exercising the real retry and receipt transaction.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { agents, events, runtimeSignalReceipts, runtimes, tasks } from "@/server/db/schema";

/**
 * Fails the next `pendingConflicts` lifecycle owner-write attempts, then behaves normally.
 * Set per test; reset in `beforeEach`.
 */
let pendingConflicts = 0;

vi.mock("@/server/runtime/signals/lifecycle", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/signals/lifecycle")>();
  return {
    ...actual,
    appendRuntimeAgentLifecycleWithMutations: async (
      ...args: Parameters<typeof actual.appendRuntimeAgentLifecycleWithMutations>
    ) => {
      const [, input] = args;
      const mutations = input.ownerMutations;
      const first = mutations[0];
      if (pendingConflicts > 0 && first !== undefined) {
        pendingConflicts -= 1;
        // The real error, so the handler's `instanceof` checks and the kernel's
        // pass-through both behave exactly as they do in production.
        const { TaskOwnerMutationConflictError } =
          await import("@/server/task-state/owner-mutations");
        throw new TaskOwnerMutationConflictError(first, input.taskId);
      }
      return actual.appendRuntimeAgentLifecycleWithMutations(...args);
    },
  };
});

const invalidatedSockets: string[] = [];
const runtimeCommands: { runtimeId: string; type: string; reason?: string }[] = [];

vi.mock("@/server/runtime/connection", { spy: true });

vi.mock("@/server/runtime/commands", { spy: true });

const { handleRuntimeSignal } = await import("@/server/runtime/signals");
const { sessionAuthority } = await import("@/server/runtime/session-authority");
const { createTestDatabase, destroyTestDatabase } = await import("../helpers/db");
const { scaffoldTask } = await import("../helpers/fixtures");
const { seedAgentLifecycleProjection } = await import("../helpers/lifecycle");
const { createTestRuntime } = await import("../helpers/runtime-fixtures");
const { testSignalContext, testSignalId } = await import("../helpers/runtime-signal");

const STREAM_EPOCH = "20000000-0000-4000-8000-000000000001";
const SPAWN_INCARNATION = "20000000-0000-4000-8000-000000000002";

const databases: Awaited<ReturnType<typeof createTestDatabase>>[] = [];

beforeEach(() => {
  vi.mocked(connectionModule.isRuntimeConnected).mockReturnValue(true);
  vi.mocked(connectionModule.invalidateRuntimeSocketAuthority).mockImplementation(
    (runtimeId, _c, _s, reason) => {
      invalidatedSockets.push(`${runtimeId}:${reason}`);
    },
  );
  checkedSpyOn(commandsModule, "sendRuntimeCommand").mockImplementation(async (...args) => {
    const [runtimeId, body] = args;
    runtimeCommands.push({
      runtimeId,
      type: body.type,
      reason: "reason" in body ? body.reason : undefined,
    });
    return acceptRuntimeCommand(...args);
  });

  pendingConflicts = 0;
  invalidatedSockets.length = 0;
  runtimeCommands.length = 0;
});

afterEach(async () => {
  await Promise.all(databases.splice(0).map(({ pglite }) => destroyTestDatabase(pglite)));
});

async function setup(opts: { coordinatorState?: "working" | "errored" } = {}) {
  const testDb = await createTestDatabase();
  databases.push(testDb);
  const { db } = testDb;
  const scaffold = await scaffoldTask(db, {
    withWorker: false,
    taskStatus: "running",
    coordinatorState: opts.coordinatorState ?? "working",
    taskSlug: "ordered-state-not-applied",
  });
  const { runtimeId } = await createTestRuntime(db, {
    accountId: scaffold.accountId,
  });
  const connectionId = crypto.randomUUID();
  await db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: connectionId,
      activeConnectionSeq: 1,
      lastUsageProbeAt: new Date(),
    })
    .where(eq(runtimes.id, runtimeId));
  await setRuntimeStateStream(db, runtimeId, { epoch: STREAM_EPOCH, sequence: 0 });
  await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, scaffold.taskId));
  await db
    .update(agents)
    .set({
      runtimeId,
      turnIncarnationId: SPAWN_INCARNATION,
      turnEpoch: 1,
      errorCoordinatorNotifiedAt: new Date(),
    })
    .where(eq(agents.id, scaffold.coordinator.id));
  await seedAgentLifecycleProjection(db, scaffold.coordinator.id);

  return {
    db,
    scaffold,
    runtimeId,
    agentId: scaffold.coordinator.id,
    ctx: (signalId: string) =>
      testSignalContext({
        runtimeId,
        connectionId,
        signalId,
        sessionAuthority: sessionAuthority(runtimeId, connectionId, 1),
        isSessionAuthoritative: () => true,
      }),
  };
}

function idleSignal(agentId: number, stateSequence: number, incarnation = SPAWN_INCARNATION) {
  return {
    type: "AgentStateChanged" as const,
    streamEpoch: STREAM_EPOCH,
    stateSequence,
    agentId: String(agentId),
    executionGeneration: 0,
    spawnIncarnationId: incarnation,
    turnEpoch: 1,
    state: { newState: "idle" as const },
  };
}

async function receiptFor(
  db: Awaited<ReturnType<typeof setup>>["db"],
  runtimeId: string,
  signalId: string,
) {
  const [row] = await db
    .select()
    .from(runtimeSignalReceipts)
    .where(
      and(
        eq(runtimeSignalReceipts.runtimeId, runtimeId),
        eq(runtimeSignalReceipts.signalId, signalId),
      ),
    );
  return row;
}

async function stateEvents(db: Awaited<ReturnType<typeof setup>>["db"], taskId: string) {
  return db
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        eq(events.taskId, taskId),
        eq(events.eventType, "AgentLifecycleStateChanged"),
        eq(events.source, "runtime"),
      ),
    );
}

describe("ordered state signals are applied or proven obsolete", () => {
  it("retries a lost owner CAS and commits the idle transition", async () => {
    const { db, scaffold, runtimeId, agentId, ctx } = await setup();
    const signalId = testSignalId(101);
    // Two losses, one fewer than the budget: the third attempt must win.
    pendingConflicts = 2;

    await handleRuntimeSignal(idleSignal(agentId, 1), ctx(signalId));

    expect(pendingConflicts).toBe(0);
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    expect(agent).toMatchObject({
      state: "idle",
      runtimeObservedState: "idle",
      runtimeObservedTurnEpoch: 1,
      errorCoordinatorNotifiedAt: null,
    });
    expect(await stateEvents(db, scaffold.taskId)).toHaveLength(1);
    expect((await receiptFor(db, runtimeId, signalId))?.result).toBe("completed");
    expect(invalidatedSockets).toEqual([]);
    expect(runtimeCommands).toEqual([]);
  });

  it("writes no receipt and forces a reconnect when the CAS cannot be won", async () => {
    const { db, scaffold, runtimeId, agentId, ctx } = await setup();
    const signalId = testSignalId(102);
    pendingConflicts = Number.MAX_SAFE_INTEGER;

    await handleRuntimeSignal(idleSignal(agentId, 1), ctx(signalId));

    // The receipt rolled back with the work. No receipt means no `signalAck`,
    // which is what leaves the frame at the head of the runtime's outbox.
    expect(await receiptFor(db, runtimeId, signalId)).toBeUndefined();
    expect(invalidatedSockets).toHaveLength(1);
    expect(invalidatedSockets[0]).toContain("owner_cas_conflict");
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    expect(agent?.state).toBe("working");
    expect(agent?.errorCoordinatorNotifiedAt).toBeInstanceOf(Date);
    expect(await stateEvents(db, scaffold.taskId)).toHaveLength(0);
    // Losing a database race must never kill a live agent: that is the bug that
    // stopped a freshly spawned validator two seconds in.
    expect(runtimeCommands).toEqual([]);
  });

  it("withholds the receipt for a positive generation without an incarnation", async () => {
    const { db, scaffold, runtimeId, agentId, ctx } = await setup();
    const signalId = testSignalId(105);

    await handleRuntimeSignal(
      {
        type: "AgentStateChanged",
        streamEpoch: STREAM_EPOCH,
        stateSequence: 1,
        agentId: String(agentId),
        executionGeneration: 1,
        turnEpoch: 1,
        state: { newState: "idle" },
      },
      ctx(signalId),
    );

    expect(await receiptFor(db, runtimeId, signalId)).toBeUndefined();
    expect(await stateEvents(db, scaffold.taskId)).toHaveLength(0);
    const [runtime] = await db
      .select({
        ...getColumns(runtimes),
        epoch: runtimeStateStreamCursors.epoch,
        sequence: runtimeStateStreamCursors.sequence,
      })
      .from(runtimes)
      .leftJoin(runtimeStateStreamCursors, eq(runtimeStateStreamCursors.runtimeId, runtimes.id))
      .where(eq(runtimes.id, runtimeId));
    expect(runtime?.sequence).toBe(0);
    expect(invalidatedSockets).toHaveLength(1);
    expect(invalidatedSockets[0]).toContain("spawn_incarnation_absent");
  });

  it("acknowledges a stale incarnation instead of stalling the stream", async () => {
    const { db, scaffold, runtimeId, agentId, ctx } = await setup();
    const signalId = testSignalId(103);
    const replaced = "20000000-0000-4000-8000-0000000000ff";

    await handleRuntimeSignal(idleSignal(agentId, 1, replaced), ctx(signalId));

    expect((await receiptFor(db, runtimeId, signalId))?.result).toBe("completed");
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    expect(agent?.state).toBe("working");
    expect(await stateEvents(db, scaffold.taskId)).toHaveLength(1);
    expect(invalidatedSockets).toEqual([]);
    expect(runtimeCommands).toEqual([]);
  });

  it("acknowledges a sequence a snapshot already superseded", async () => {
    const { db, scaffold, runtimeId, agentId, ctx } = await setup();
    const signalId = testSignalId(104);
    // What a reconnect leaves behind: the ActiveAgents high-water covers frames
    // the runtime emitted but never got acked, so the replayed frame arrives
    // below the cursor. Refusing it would park the stream on it forever.
    await setRuntimeStateStream(db, runtimeId, { sequence: 9 });

    await handleRuntimeSignal(idleSignal(agentId, 5), ctx(signalId));

    expect((await receiptFor(db, runtimeId, signalId))?.result).toBe("completed");
    expect(await stateEvents(db, scaffold.taskId)).toHaveLength(1);
    expect(invalidatedSockets).toEqual([]);
  });

  it("still stops an agent whose system-input budget is genuinely spent", async () => {
    const { db, runtimeId, agentId, ctx } = await setup({ coordinatorState: "errored" });
    await db.update(agents).set({ errorType: "nudge_loop" }).where(eq(agents.id, agentId));

    await handleRuntimeSignal(
      {
        type: "AgentStateChanged",
        streamEpoch: STREAM_EPOCH,
        stateSequence: 1,
        agentId: String(agentId),
        executionGeneration: 0,
        spawnIncarnationId: SPAWN_INCARNATION,
        turnEpoch: 1,
        state: { newState: "working" },
      },
      ctx(testSignalId(105)),
    );

    expect(runtimeCommands).toEqual([
      { runtimeId, type: "StopAgent", reason: "system-input loop budget exceeded" },
    ]);
  });
});
