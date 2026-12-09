import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import type { RuntimeSignalContext } from "@/server/runtime/connection";
import { RUNTIME_PROTOCOL_VERSION, type RuntimeSignal } from "@/server/runtime/protocol";
import { activeAgentsSnapshotDigest } from "@/server/runtime/snapshot-digest";
import type { SessionAuthority } from "@/server/runtime/session-authority";

export const TEST_SIGNAL_ID = "00000000-0000-4000-8000-000000000001";
export const TEST_CONNECTION_ID = "00000000-0000-4000-8000-000000000002";
export const TEST_STREAM_EPOCH = "00000000-0000-4000-8000-000000000003";
export const TEST_SPAWN_INCARNATION_ID = "00000000-0000-4000-8000-000000000004";
/**
 * Handshake `instanceId` for the one simulated runtime process in a test. A
 * second handshake carrying it is that process reconnecting, which takes over;
 * a different id is another process, refused while the lease is fresh.
 */
export const TEST_RUNTIME_INSTANCE_ID = "00000000-0000-4000-8000-000000000005";
export const TEST_TURN_EPOCH = 0;
let nextTestStateSequence = 0;
export const TEST_EXECUTION_IDENTITY = {
  executionGeneration: 0,
  spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
  turnEpoch: TEST_TURN_EPOCH,
} as const;
/** Lexically valid, deliberately NOT canonical — for rejection/schema-shape tests only. */
export const TEST_SNAPSHOT_DIGEST = "0".repeat(64);

/** Deterministic UUIDs for logically distinct test deliveries. */
export function testSignalId(sequence: number): string {
  if (!Number.isSafeInteger(sequence) || sequence < 1 || sequence > 0xffff_ffff_ffff) {
    throw new RangeError("test signal sequence must be an integer between 1 and 2^48-1");
  }
  return `00000000-0000-4000-8000-${sequence.toString(16).padStart(12, "0")}`;
}

type ActiveAgentsSignal = Extract<RuntimeSignal, { type: "ActiveAgents" }> & {
  streamEpoch: string;
  stateSequenceHighWater: number;
};

export function activeAgentsSignal(
  agents: ActiveAgentsSignal["agents"],
  connectionId: string = TEST_CONNECTION_ID,
  order: Pick<ActiveAgentsSignal, "streamEpoch" | "stateSequenceHighWater"> = {
    streamEpoch: TEST_STREAM_EPOCH,
    stateSequenceHighWater: 0,
  },
): ActiveAgentsSignal {
  const identifiedAgents = agents.map((agent) => ({
    executionGeneration: 0,
    spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
    ...agent,
  }));
  return {
    type: "ActiveAgents",
    connectionId,
    ...order,
    snapshotDigest: activeAgentsSnapshotDigest(identifiedAgents, order),
    agents: identifiedAgents,
  };
}

/**
 * A complete, valid `RuntimeSignalContext` for tests that invoke a signal
 * handler directly instead of going over a socket.
 *
 * Defaults are the inert ones: a stub `ws`, the stable `TEST_SIGNAL_ID`, no
 * runtime or connection id (the pre-handshake shape the interface documents),
 * an authoritative session, and an `acceptHandshake` that commits without
 * doing anything. Anything a test actually cares about — real runtime/session
 * identity, a richer `ws` mock, a spy or a throwing guard on `acceptHandshake`
 * — must be passed as an explicit override so it stays visible at the call site.
 *
 * `acceptHandshake` returns `true`: the handshake path treats a falsy return
 * as "this socket was invalidated before the handshake could commit", so a
 * spy that forgets to return `true` silently skips registration.
 */
export function testSignalContext(
  overrides: Partial<RuntimeSignalContext> = {},
): RuntimeSignalContext {
  const base = {
    ws: {} as Partial<WebSocket> as WebSocket,
    signalId: TEST_SIGNAL_ID,
    runtimeId: null as string | null,
    connectionId: null as string | null,
    sessionAuthority: null,
    isSessionAuthoritative: () => true,
    acceptHandshake: () => true,
  };
  const merged = { ...base, ...overrides };
  if (merged.runtimeId !== null && overrides.sessionAuthority === undefined) {
    const connectionId = merged.connectionId ?? TEST_CONNECTION_ID;
    const authority: SessionAuthority = {
      runtimeId: merged.runtimeId,
      connectionId,
      activeConnectionSeq: 0,
      assertHeld: () => Promise.resolve(),
      runFenced: (db, fn) => db.transaction((tx) => fn(tx)),
    };
    merged.connectionId = connectionId;
    merged.sessionAuthority = authority;
  }
  return merged;
}

export function identifiedRuntimeSignal(signal: object): RuntimeSignal {
  const typed = signal as {
    type?: string;
    agents?: ActiveAgentsSignal["agents"];
    streamEpoch?: string;
    stateSequenceHighWater?: number;
    snapshotDigest?: string;
  };
  const processTypes = new Set([
    "AgentSpawned",
    "SpawnFailed",
    "AgentStateChanged",
    "InputSent",
    "AgentExited",
    "AgentInactivityObserved",
    "ContextLength",
    "AgentMessage",
    "SubagentMessage",
    "AgentResponseDelta",
    "WorktreeChanged",
    "CommitDetected",
    "BranchStatus",
    "SessionStarted",
    "SessionResumable",
    "FeedbackRequested",
    "TokenUsage",
    "DevServerStarted",
    "DevServerStopped",
    "DevServerFailed",
    "AgentArtifact",
    "PlaywrightSessionsChanged",
  ]);
  const turnTypes = new Set([
    "AgentStateChanged",
    "InputSent",
    "ContextLength",
    "AgentMessage",
    "SubagentMessage",
    "AgentResponseDelta",
    "FeedbackRequested",
  ]);
  const orderedStateTypes = new Set([
    "AgentSpawned",
    "SpawnFailed",
    "AgentStateChanged",
    "AgentExited",
  ]);
  let identifiedSignal: object = processTypes.has(typed.type ?? "")
    ? {
        executionGeneration: 0,
        spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        ...(orderedStateTypes.has(typed.type ?? "")
          ? { streamEpoch: TEST_STREAM_EPOCH, stateSequence: ++nextTestStateSequence }
          : {}),
        ...(turnTypes.has(typed.type ?? "") ? { turnEpoch: TEST_TURN_EPOCH } : {}),
        ...signal,
      }
    : signal;
  if (
    typed.type === "ActiveAgents" &&
    typed.agents &&
    typed.streamEpoch &&
    typed.stateSequenceHighWater !== undefined
  ) {
    const order = {
      streamEpoch: typed.streamEpoch,
      stateSequenceHighWater: typed.stateSequenceHighWater,
    };
    const priorDigest = activeAgentsSnapshotDigest(typed.agents, order);
    const agents = typed.agents.map((agent) => ({
      executionGeneration: 0,
      spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
      ...agent,
    }));
    identifiedSignal = {
      ...signal,
      agents,
      ...(typed.snapshotDigest === priorDigest
        ? { snapshotDigest: activeAgentsSnapshotDigest(agents, order) }
        : {}),
    };
  }
  return identifiedSignal as RuntimeSignal;
}

export function signalEnvelope(signal: object, signalId: string = randomUUID()) {
  return {
    v: RUNTIME_PROTOCOL_VERSION,
    kind: "signal",
    signalId,
    signal: identifiedRuntimeSignal(signal),
  };
}

export function testCompletionAuthority(runtimeId: string): SessionAuthority {
  const authority = testSignalContext({ runtimeId }).sessionAuthority;
  if (!authority) throw new Error("Missing test completion authority");
  return authority;
}
