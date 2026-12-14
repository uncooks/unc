/**
 * The agent half of the mark vocabulary. The task half lives in
 * `tests/lib/task-state/presentation.test.ts`; the shared mark tables and their
 * rendering live in `tests/components/task-state-primitives.test.ts`.
 */
import {
  parseSpawnProgress,
  startingDetail,
  reconcileSpawnProgress,
  expireSpawnProgress,
} from "@/lib/spawn-progress";
import { describe, expect, it } from "vitest";
import {
  agentDisplayState,
  agentStateLabel,
  agentStateMark,
  markAnimation,
  markTone,
  runtimePresenceLabel,
  runtimePresenceMark,
  runtimePresencePlaceable,
  type AgentDisplayState,
} from "@/lib/status-tone";

describe("runtimePresenceLabel", () => {
  it("names asleep runtimes by why they are down, below a live socket", () => {
    const label = (
      socketConnected: boolean,
      status: "connected" | "disconnected" | "idle" | "queued",
    ) => runtimePresenceLabel({ socketConnected, status });
    expect(label(true, "queued")).toBe("Live");
    expect(label(false, "queued")).toBe("Queued");
    expect(label(false, "idle")).toBe("Idle");
    expect(label(false, "disconnected")).toBe("Offline");
    expect(
      ["Live", "Idle", "Queued", "Offline"].map((l) => runtimePresencePlaceable(l as never)),
    ).toEqual([true, true, true, false]);
  });

  it("marks each presence with its runtime dot", () => {
    expect(
      (["Live", "Idle", "Queued", "Offline"] as const).map((l) => runtimePresenceMark(l)),
    ).toEqual(["green", "gray", "gray-pulse", "red"]);
  });
});

const ALL_STATES = [
  "starting",
  "idle",
  "working",
  "errored",
  "dreaming",
  "unknown",
  "disconnected",
  "exited",
  "exited-error",
  "resting",
  "offline",
  "waiting_slot",
  "paused",
] as const satisfies readonly AgentDisplayState[];

describe("agentStateMark", () => {
  it.each([
    ["working", "green"],
    ["dreaming", "green-pulse"],
    ["starting", "gray-pulse"],
    ["idle", "green-pale"],
    ["errored", "red"],
    ["exited-error", "red"],
    ["unknown", "none"],
    ["disconnected", "none"],
    ["exited", "none"],
    ["resting", "gray"],
  ] as const)("%s -> %s", (state, expected) => {
    expect(agentStateMark(state)).toBe(expected);
  });

  it("draws no dot for any agent without a live process", () => {
    // All three mean the same concrete thing — there is no process. `unknown`
    // never started, `exited` stopped cleanly, and `disconnected` is a runtime
    // socket drop an `ActiveAgents` snapshot can still undo.
    for (const state of ["unknown", "disconnected", "exited"] as const) {
      expect(markTone(agentStateMark(state))).toBeNull();
    }
  });

  it("reds only a process that actually broke", () => {
    const red = ALL_STATES.filter((state) => agentStateMark(state) === "red");
    expect(red).toEqual(["errored", "exited-error"]);
  });

  it("never pings — attention is a task-level fact, not an agent one", () => {
    for (const state of ALL_STATES) {
      expect(markAnimation(agentStateMark(state))).not.toBe("ping");
    }
  });

  it("gives every state a mark and a label", () => {
    for (const state of ALL_STATES) {
      expect(agentStateMark(state)).toBeDefined();
      expect(agentStateLabel(state).length).toBeGreaterThan(0);
    }
  });
});

describe("agentDisplayState", () => {
  it.each(["unknown", "idle", "working", "dreaming", "errored"] as const)(
    "shows paused %s as paused without changing physical evidence",
    (state) => {
      const agent = {
        state,
        hasProcess: true,
        runtimeId: "rt",
        stopReason: null,
        executionPaused: true,
        slotWait: { runtimeId: "rt" },
        startPending: true,
        hasStartOwner: true,
      };
      expect(agentDisplayState(agent)).toBe("paused");
      expect(agentStateLabel(agentDisplayState(agent))).toBe("Paused");
      expect(agentStateMark(agentDisplayState(agent))).toBe("green-pale");
      expect(agent.hasProcess).toBe(true);
      expect(agent.state).toBe(state);
      expect(agentDisplayState({ ...agent, executionPaused: false })).toBe("waiting_slot");
    },
  );

  it("pause overrides pending start, idle rest and offline presentation", () => {
    const agent = {
      state: "unknown" as const,
      hasProcess: false,
      runtimeId: "rt",
      stopReason: "idle_ttl",
      executionPaused: true,
      startPending: true,
      hasStartOwner: true,
    };
    const runtimes = [{ id: "rt", socketConnected: false, status: "disconnected" }] as const;
    expect(agentDisplayState(agent, runtimes)).toBe("paused");
    expect(agentDisplayState({ ...agent, executionPaused: false }, runtimes)).toBe("offline");
  });

  const rested = {
    state: "unknown",
    hasProcess: false,
    stopReason: "idle_ttl",
    runtimeId: "rt",
  } as const;

  it("draws an idle-rested agent as a gray Ready", () => {
    expect(agentDisplayState(rested)).toBe("resting");
    expect(agentStateMark(agentDisplayState(rested))).toBe("gray");
    expect(agentStateLabel(agentDisplayState(rested))).toBe("Ready");
  });

  it("stays Ready while its runtime is live, idle or queued", () => {
    for (const runtime of [
      { id: "rt", socketConnected: true, status: "disconnected" },
      { id: "rt", socketConnected: false, status: "idle" },
      { id: "rt", socketConnected: false, status: "queued" },
    ] as const) {
      expect(agentDisplayState(rested, [runtime])).toBe("resting");
    }
  });

  it("draws a rested agent on an offline runtime as Offline with no dot", () => {
    const runtimes = [{ id: "rt", socketConnected: false, status: "disconnected" }] as const;
    expect(agentDisplayState(rested, runtimes)).toBe("offline");
    expect(agentStateLabel("offline")).toBe("Offline");
    expect(agentStateMark("offline")).toBe("none");
    expect(agentDisplayState(rested, [{ ...runtimes[0], id: "other" }])).toBe("resting");
  });

  it("keeps the row state for any other stop or a live process", () => {
    expect(agentDisplayState({ ...rested, stopReason: "user_stop" })).toBe("unknown");
    expect(agentDisplayState({ ...rested, stopReason: null })).toBe("unknown");
    expect(agentDisplayState({ ...rested, hasProcess: true })).toBe("starting");
    expect(agentDisplayState({ ...rested, state: "idle", hasProcess: true })).toBe("idle");
  });
});

describe("start-owner status", () => {
  const row = {
    state: "errored",
    stopReason: null,
    runtimeId: "rt",
    hasProcess: false,
    hasStartOwner: true,
    startPending: false,
  } as const;

  it("shows a durable queued start including errored-shaped recovery", () => {
    expect(agentDisplayState(row)).toBe("starting");
    expect(agentDisplayState({ ...row, hasStartOwner: false, startPending: true })).toBe(
      "starting",
    );
    expect(agentDisplayState({ ...row, hasProcess: true })).toBe("errored");
    expect(agentDisplayState({ ...row, hasStartOwner: false })).toBe("errored");
  });

  it("does not claim to start on an offline bound runtime", () => {
    expect(
      agentDisplayState(row, [{ id: "rt", socketConnected: false, status: "disconnected" }]),
    ).toBe("offline");
    for (const status of ["idle", "queued", "connected"] as const) {
      expect(
        agentDisplayState(row, [{ id: "rt", socketConnected: status === "connected", status }]),
      ).toBe("starting");
    }
    expect(agentDisplayState(row, [])).toBe("starting");
  });
});

describe("spawn progress freshness", () => {
  const agent = {
    id: 42,
    state: "unknown",
    stopReason: null,
    runtimeId: "rt",
    hasProcess: false,
    hasStartOwner: true,
    startPending: false,
    executionGeneration: 1,
    spawnIncarnationId: "spawn-1",
    spawnTerminal: false,
    startRequestedAt: "2026-11-06T12:00:00.000Z",
  } as const;
  const wire = {
    type: "spawnProgress",
    agentId: "42",
    executionGeneration: 1,
    spawnIncarnationId: "spawn-1",
    phase: "launching",
  };

  it("expires an unrefreshed phase at 12s while preserving Starting and elapsed origin", () => {
    const receivedAt = Date.parse("2026-11-06T12:00:01.000Z");
    const progress = parseSpawnProgress(wire, receivedAt);
    expect(progress).not.toBeNull();
    if (!progress) throw new Error("Expected valid progress");
    const frames = new Map([[agent.id, progress]]);
    expect(startingDetail(agent, progress, receivedAt + 11_999)).toEqual({
      text: "Launching",
      since: agent.startRequestedAt,
    });
    expect(expireSpawnProgress(frames, receivedAt + 11_999)).toBe(frames);
    expect(startingDetail(agent, progress, receivedAt + 12_000)).toEqual({
      text: null,
      since: agent.startRequestedAt,
    });
    expect(agentStateLabel(agentDisplayState(agent))).toBe("Starting…");
    expect(reconcileSpawnProgress(frames, [agent], receivedAt + 12_000).size).toBe(0);
    expect(expireSpawnProgress(frames, receivedAt + 12_000).size).toBe(0);

    const refreshed = parseSpawnProgress(
      { ...wire, phase: "fetching", percent: 25 },
      receivedAt + 13_000,
    );
    expect(startingDetail(agent, refreshed ?? undefined, receivedAt + 13_000).text).toBe(
      "Fetching 25%",
    );
  });

  it("timestamps receipt locally and renews the same repeated phase", () => {
    const first = parseSpawnProgress({ ...wire, receivedAt: 999999 }, 1000);
    const heartbeat = parseSpawnProgress(wire, 6000);
    expect(first?.receivedAt).toBe(1000);
    expect(startingDetail(agent, first ?? undefined, 13_000).text).toBeNull();
    expect(startingDetail(agent, heartbeat ?? undefined, 13_000).text).toBe("Launching");
  });
});

it("slot waiting overrides starting and has a gray pulse", () => {
  const display = agentDisplayState({
    state: "unknown",
    stopReason: null,
    runtimeId: "runtime",
    hasProcess: false,
    startPending: true,
    hasStartOwner: true,
    slotWait: { runtimeId: "runtime" },
  });
  expect(display).toBe("waiting_slot");
  expect(agentStateMark(display)).toBe("gray-pulse");
  expect(agentStateLabel(display)).toBe("Waiting for slot");
});
