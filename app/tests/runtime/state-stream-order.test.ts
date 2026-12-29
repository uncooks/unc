import { reconcileActiveAgents } from "@/server/task-state/seams/runtime-reconciliation";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { runtimes, runtimeStateStreamCursors } from "@/server/db/schema";
import {
  RUNTIME_SIGNAL_PROJECTION_STREAM,
  runtimeSignalSchema,
  signalEnvelopeSchema,
  type OrderedProjectionStateSignal,
} from "@/server/runtime/protocol";
import {
  advanceOrderedStateSignal,
  inspectOrderedStateSignal,
} from "@/server/runtime/state-stream-order";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { activeAgentsSignal } from "../helpers/runtime-signal";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { must } from "../helpers/assert";
import type { JsonValue } from "@/lib/json-value";
import { activeAgentsSnapshotDigest } from "@/server/runtime/snapshot-digest";

const EPOCH_A = "10000000-0000-4000-8000-000000000001";
const EPOCH_B = "20000000-0000-4000-8000-000000000002";
const CONNECTION_ID = "30000000-0000-4000-8000-000000000003";

const databases: Awaited<ReturnType<typeof createTestDatabase>>[] = [];

afterEach(async () => {
  await Promise.all(databases.splice(0).map(({ pglite }) => destroyTestDatabase(pglite)));
});

async function setup() {
  const testDb = await createTestDatabase();
  databases.push(testDb);
  const { runtimeId } = await createTestRuntime(testDb.db, {
    accountId: crypto.randomUUID(),
  });
  await testDb.db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: CONNECTION_ID,
      activeConnectionSeq: 1,
    })
    .where(eq(runtimes.id, runtimeId));
  return {
    db: testDb.db,
    runtimeId,
    authority: sessionAuthority(runtimeId, CONNECTION_ID, 1),
  };
}

function orderedSignals(epoch: string): OrderedProjectionStateSignal[] {
  return [
    {
      type: "AgentSpawned",
      streamEpoch: epoch,
      stateSequence: 1,
      agentId: "1",
      executionGeneration: 1,
      spawnIncarnationId: "40000000-0000-4000-8000-000000000004",
      pid: 42,
    },
    {
      type: "SpawnFailed",
      streamEpoch: epoch,
      stateSequence: 2,
      agentId: "1",
      executionGeneration: 1,
      spawnIncarnationId: "40000000-0000-4000-8000-000000000004",
      error: "spawn failed",
    },
    {
      type: "AgentStateChanged",
      streamEpoch: epoch,
      stateSequence: 3,
      agentId: "1",
      executionGeneration: 1,
      spawnIncarnationId: "40000000-0000-4000-8000-000000000004",
      turnEpoch: 1,
      state: { newState: "idle" },
    },
    {
      type: "AgentExited",
      streamEpoch: epoch,
      stateSequence: 4,
      agentId: "1",
      executionGeneration: 1,
      spawnIncarnationId: "40000000-0000-4000-8000-000000000004",
      exitCode: 0,
      signal: null,
      exitReason: "clean",
    },
  ];
}

async function install(
  db: TestDb,
  authority: ReturnType<typeof sessionAuthority>,
  epoch: string,
  highWater: number,
) {
  const signal = activeAgentsSignal([], CONNECTION_ID, {
    streamEpoch: epoch,
    stateSequenceHighWater: highWater,
  });
  expect(
    await reconcileActiveAgents(db, { runtimeId: authority.runtimeId, authority, signal }),
  ).toMatchObject({ accepted: true });
}

describe("runtime projection-state stream ordering", () => {
  it("binds the process epoch and snapshot high-water into the canonical digest", () => {
    expect(
      activeAgentsSnapshotDigest([], {
        streamEpoch: EPOCH_A,
        stateSequenceHighWater: 0,
      }),
    ).toBe("cf90ae2e4c94162829e1c6d3d490f43d9a8b0a50251f0824f7fcfabfe41b918c");
    expect(
      activeAgentsSnapshotDigest([], {
        streamEpoch: EPOCH_A,
        stateSequenceHighWater: 4,
      }),
    ).toBe("941f53aea8ee7da5d9d8be6669a3a13128c1090d52a3cf414143a31ce55b94cb");
  });

  it("keeps an exhaustive ordered registry and requires ordering fields on every variant", () => {
    expect(
      Object.entries(RUNTIME_SIGNAL_PROJECTION_STREAM)
        .filter(([, classification]) => classification === "ordered_state")
        .map(([type]) => type),
    ).toEqual(["AgentSpawned", "SpawnFailed", "AgentStateChanged", "AgentExited"]);

    for (const signal of orderedSignals(EPOCH_A)) {
      expect(runtimeSignalSchema.safeParse(signal).success, signal.type).toBe(true);
      const missingOrder: Record<string, JsonValue> = { ...signal };
      delete missingOrder.streamEpoch;
      delete missingOrder.stateSequence;
      expect(
        signalEnvelopeSchema.safeParse({
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "signal",
          signalId: crypto.randomUUID(),
          signal: missingOrder,
        }).success,
        `${signal.type} without order`,
      ).toBe(false);
    }

    // Non-state durable replay remains signalId-only and must not acquire stream fields.
    expect(
      runtimeSignalSchema.safeParse({
        type: "InputSent",
        agentId: "1",
        text: "hello",
        timestamp: new Date(0).toISOString(),
      }).success,
    ).toBe(true);
  });

  it("drops same-epoch snapshot history and applies every fact above it", async () => {
    const { db, authority } = await setup();
    await install(db, authority, EPOCH_A, 2);

    const signals = orderedSignals(EPOCH_A);
    const spawned = must(signals[0], "spawned signal");
    const failed = must(signals[1], "failed signal");
    const changed = must(signals[2], "changed signal");
    const exited = must(signals[3], "exited signal");
    expect(await inspectOrderedStateSignal(db, authority, spawned)).toEqual({
      accepted: false,
      reason: "stale_or_duplicate",
    });
    expect(await inspectOrderedStateSignal(db, authority, failed)).toEqual({
      accepted: false,
      reason: "stale_or_duplicate",
    });
    expect(await inspectOrderedStateSignal(db, authority, changed)).toEqual({ accepted: true });
    // Another task's later fact is applied first: frames of different tasks
    // overtake each other, so it supersedes nothing below it.
    expect(await db.transaction((tx) => advanceOrderedStateSignal(tx, authority, exited))).toBe(
      true,
    );
    expect(await inspectOrderedStateSignal(db, authority, changed)).toEqual({ accepted: true });
    expect(await db.transaction((tx) => advanceOrderedStateSignal(tx, authority, changed))).toBe(
      true,
    );
    // The applied high-water never moves back; the snapshot floor still holds.
    const [cursor] = await db
      .select({
        sequence: runtimeStateStreamCursors.sequence,
        snapshotSequence: runtimeStateStreamCursors.snapshotSequence,
      })
      .from(runtimeStateStreamCursors)
      .where(eq(runtimeStateStreamCursors.runtimeId, authority.runtimeId));
    expect(cursor).toEqual({ sequence: 4, snapshotSequence: 2 });
    expect(await db.transaction((tx) => advanceOrderedStateSignal(tx, authority, failed))).toBe(
      false,
    );
  });

  it("allows a new epoch only through a current-authority complete snapshot", async () => {
    const { db, authority } = await setup();
    await install(db, authority, EPOCH_A, 4);

    const newEpochSignal = must(orderedSignals(EPOCH_B)[0], "new epoch signal");
    expect(await inspectOrderedStateSignal(db, authority, newEpochSignal)).toEqual({
      accepted: false,
      reason: "epoch_not_installed",
    });

    await install(db, authority, EPOCH_B, 0);
    expect(await inspectOrderedStateSignal(db, authority, newEpochSignal)).toEqual({
      accepted: true,
    });
    const delayedOldEpoch = must(orderedSignals(EPOCH_A)[3], "delayed old epoch signal");
    expect(await inspectOrderedStateSignal(db, authority, delayedOldEpoch)).toEqual({
      accepted: false,
      reason: "epoch_not_installed",
    });
  });

  it("rejects a regressing snapshot within the installed process epoch", async () => {
    const { db, authority } = await setup();
    await install(db, authority, EPOCH_A, 4);
    const older = activeAgentsSignal([], CONNECTION_ID, {
      streamEpoch: EPOCH_A,
      stateSequenceHighWater: 3,
    });
    expect(
      await reconcileActiveAgents(db, {
        runtimeId: authority.runtimeId,
        authority,
        signal: older,
      }),
    ).toEqual({ accepted: false, reason: "high_water_regressed" });
    const [cursor] = await db
      .select()
      .from(runtimeStateStreamCursors)
      .where(eq(runtimeStateStreamCursors.runtimeId, authority.runtimeId));
    expect(cursor).toMatchObject({ epoch: EPOCH_A, sequence: 4, snapshotSequence: 4 });
  });
});
