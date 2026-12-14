import { describe, expect, it, vi } from "vitest";
import {
  agentInputCapability,
  authFailureAgentInputKinds,
  dreamAgentInputKinds,
  isFinalDeliberateStop,
} from "@/server/engine/agent-input-capability";
import { DORMANCY_PARK_STOP_REASON } from "@/server/engine/dormancy-wake";

const NOW = new Date("2026-09-18T12:00:00.000Z");

function agent(
  overrides: Partial<Parameters<typeof agentInputCapability>[0]> = {},
): Parameters<typeof agentInputCapability>[0] {
  return {
    state: "idle",
    pid: 42,
    runtimeId: "runtime-1",
    shutdownRequestedAt: null,
    dreamingRequestedAt: null,
    intentionalStopAt: null,
    stopReason: null,
    validatorRecycleToken: null,
    validatorRecycleStopConfirmedAt: null,
    errorType: null,
    lastErrorKind: null,
    retryNotBefore: null,
    retryReason: null,
    goalAcceptanceFreezeToken: null,
    ...overrides,
  };
}

const connectedRuntime = { id: "runtime-1", status: "connected" } as const;

describe("agentInputCapability", () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);

  it.each([
    ["retired", { intentionalStopAt: NOW, stopReason: "retired" }],
    ["nudge loop", { errorType: "nudge_loop" }],
    ["invalid execution repository", { errorType: "execution_repo_invalidated" }],
  ] as const)("drops an agent stopped by %s", (_name, overrides) => {
    expect(agentInputCapability(agent(overrides), connectedRuntime)).toEqual({
      capability: "drop",
    });
  });

  it.each([
    ["shutdown", { shutdownRequestedAt: NOW }],
    ["intentional stop", { intentionalStopAt: NOW, stopReason: "user_stop" }],
  ] as const)("drops a final deliberate %s", (_name, overrides) => {
    expect(agentInputCapability(agent(overrides), connectedRuntime)).toEqual({
      capability: "drop",
    });
  });

  it.each([
    ["dreaming state", { state: "dreaming" as const }],

    ["retry delay", { retryNotBefore: new Date(NOW.getTime() + 1) }],
    ["recycle stop", { validatorRecycleToken: "recycle-1" }],
    ["goal acceptance freeze", { goalAcceptanceFreezeToken: "freeze-1" }],
    [
      "goal acceptance freeze of a rested process",
      { goalAcceptanceFreezeToken: "freeze-1", intentionalStopAt: NOW, stopReason: "idle_ttl" },
    ],
  ])("queues during %s", (_name, overrides) => {
    expect(agentInputCapability(agent(overrides), connectedRuntime)).toEqual({
      capability: "queue",
    });
  });

  it.each(["unknown", "errored"] as const)(
    "holds %s reservation input until AgentSpawned, only for the accepted session",
    (state) => {
      const reserved = agent({
        state,
        pid: null,
        turnIncarnationId: "spawn-1",
        runtimeSpawnAcceptedIncarnationId: "spawn-1",
        runtimeSpawnAcceptedConnectionSeq: 4,
        runtimeSpawnTerminalIncarnationId: null,
      });
      const runtime = { ...connectedRuntime, activeConnectionSeq: 4 };
      // The accepted ACK owns the start; input waits for the committed process.
      expect(agentInputCapability(reserved, runtime)).toEqual({ capability: "queue" });
      for (const invalid of [
        { runtimeSpawnAcceptedIncarnationId: "old-spawn" },
        { runtimeSpawnAcceptedConnectionSeq: 3 },
        { runtimeSpawnTerminalIncarnationId: "spawn-1" },
      ]) {
        expect(agentInputCapability({ ...reserved, ...invalid }, runtime)).toEqual({
          capability: "start",
        });
      }
      expect(agentInputCapability(reserved, { ...runtime, activeConnectionSeq: 5 })).toEqual({
        capability: "start",
      });
      expect(agentInputCapability({ ...reserved, shutdownRequestedAt: NOW }, runtime)).toEqual({
        capability: "drop",
      });
      expect(agentInputCapability({ ...reserved, dreamingRequestedAt: NOW }, runtime)).toEqual({
        capability: "queue",
      });
    },
  );

  it("admits only the memory review while a live agent dreams", () => {
    expect(agentInputCapability(agent({ dreamingRequestedAt: NOW }), connectedRuntime)).toEqual({
      capability: "send",
      permittedInputKinds: dreamAgentInputKinds,
    });
    expect(dreamAgentInputKinds).toEqual(["memory_review"]);
  });

  it("starts an unknown agent", () => {
    expect(
      agentInputCapability(agent({ state: "unknown", pid: null, runtimeId: null }), null),
    ).toEqual({ capability: "start" });
  });

  it("starts an errored agent without a pid", () => {
    expect(agentInputCapability(agent({ state: "errored", pid: null }), connectedRuntime)).toEqual({
      capability: "start",
    });
  });

  it("starts an errored agent on a disconnected runtime", () => {
    expect(
      agentInputCapability(agent({ state: "errored" }), {
        id: "runtime-1",
        status: "disconnected",
      }),
    ).toEqual({ capability: "start" });
  });

  it("starts an errored agent without a runtime", () => {
    expect(agentInputCapability(agent({ state: "errored" }), null)).toEqual({
      capability: "start",
    });
  });

  it.each(["idle", "working"] as const)("sends to an agent in %s", (state) => {
    expect(agentInputCapability(agent({ state }), connectedRuntime)).toEqual({
      capability: "send",
      permittedInputKinds: "all",
    });
  });

  it("sends to an errored agent with a live process", () => {
    expect(agentInputCapability(agent({ state: "errored" }), connectedRuntime)).toEqual({
      capability: "send",
      permittedInputKinds: "all",
    });
  });

  it("sends only user chat to a live agent holding an auth failure", () => {
    expect(
      agentInputCapability(
        agent({ state: "errored", lastErrorKind: "auth_failure" }),
        connectedRuntime,
      ),
    ).toEqual({ capability: "send", permittedInputKinds: authFailureAgentInputKinds });
    expect(authFailureAgentInputKinds).toEqual(["user_chat"]);
  });

  it("sends everything to a live agent holding another error kind", () => {
    expect(
      agentInputCapability(agent({ state: "errored", lastErrorKind: "network" }), connectedRuntime),
    ).toEqual({ capability: "send", permittedInputKinds: "all" });
  });

  it("starts a dead agent holding an auth failure", () => {
    expect(
      agentInputCapability(
        agent({ state: "errored", lastErrorKind: "auth_failure", pid: null }),
        connectedRuntime,
      ),
    ).toEqual({ capability: "start" });
  });

  it.each(["quota_exceeded", null] as const)(
    "holds a due quota marker with reason %s under disabled policy",
    (retryReason) => {
      const parked = agent({
        state: "errored",
        retryNotBefore: new Date(NOW.getTime() - 1),
        retryReason,
      });
      expect(agentInputCapability(parked, connectedRuntime, false)).toEqual({
        capability: "queue",
      });
      expect(
        agentInputCapability({ ...parked, dreamingRequestedAt: NOW }, connectedRuntime, false),
      ).toEqual({ capability: "queue" });
      expect(agentInputCapability({ ...parked, pid: null }, connectedRuntime, false)).toEqual({
        capability: "queue",
      });
      expect(agentInputCapability(parked, connectedRuntime, true)).toEqual({
        capability: "send",
        permittedInputKinds: "all",
      });
    },
  );

  it("keeps non-quota recovery enabled under disabled quota policy", () => {
    expect(
      agentInputCapability(
        agent({
          state: "errored",
          retryNotBefore: new Date(NOW.getTime() - 1),
          retryReason: "overloaded",
        }),
        connectedRuntime,
        false,
      ),
    ).toEqual({ capability: "send", permittedInputKinds: "all" });
  });
});

describe("isFinalDeliberateStop", () => {
  it("allows a reversible idle TTL stop", () => {
    expect(isFinalDeliberateStop(agent({ intentionalStopAt: NOW, stopReason: "idle_ttl" }))).toBe(
      false,
    );
  });
  it("holds after shutdown without a dream request", () => {
    expect(isFinalDeliberateStop(agent({ shutdownRequestedAt: NOW }))).toBe(true);
  });

  it("does not hold while a shutdown is promoting a dream", () => {
    expect(
      isFinalDeliberateStop(agent({ shutdownRequestedAt: NOW, dreamingRequestedAt: NOW })),
    ).toBe(false);
  });

  it("holds for an intentional non-dormancy stop", () => {
    expect(isFinalDeliberateStop(agent({ intentionalStopAt: NOW, stopReason: "user_stop" }))).toBe(
      true,
    );
  });

  it("does not hold for a reversible dormancy park", () => {
    expect(
      isFinalDeliberateStop(
        agent({ intentionalStopAt: NOW, stopReason: DORMANCY_PARK_STOP_REASON }),
      ),
    ).toBe(false);
  });
});

describe("idle TTL rest input capability", () => {
  it("starts input while the retiring process still owns its pid", () => {
    expect(
      agentInputCapability(
        agent({ intentionalStopAt: NOW, stopReason: "idle_ttl" }),
        connectedRuntime,
      ),
    ).toEqual({ capability: "start" });
  });
  it("starts a fully rested process without dropping its input", () => {
    expect(
      agentInputCapability(
        agent({ state: "unknown", pid: null, intentionalStopAt: NOW, stopReason: "idle_ttl" }),
        connectedRuntime,
      ),
    ).toEqual({ capability: "start" });
  });
  it("keeps the final shutdown refusal when the rested agent also owes shutdown", () => {
    expect(
      agentInputCapability(
        agent({
          state: "unknown",
          pid: null,
          intentionalStopAt: NOW,
          stopReason: "idle_ttl",
          shutdownRequestedAt: NOW,
        }),
        connectedRuntime,
      ),
    ).toEqual({ capability: "drop" });
  });
});
