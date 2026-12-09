import { afterEach, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { agents, events } from "@/server/db/schema";
import { withRuntimeReadiness } from "../helpers/runtime-readiness";
import { seedWorkflowWithTwoAgents } from "../helpers/runtime-fixtures";
import { TEST_EXECUTION_IDENTITY } from "../helpers/runtime-signal";
import { waitFor } from "../helpers/assert";

afterEach(() => {
  vi.restoreAllMocks();
});

it("journals inactivity evidence and keeps a foreign incarnation from changing process state", async () => {
  await withRuntimeReadiness(async (rig) => {
    const fixture = await seedWorkflowWithTwoAgents(rig.db, {
      workerRuntimeId: rig.runtimeId,
      coordinatorRuntimeId: rig.runtimeId,
      workerState: "working",
      executionIdentity: TEST_EXECUTION_IDENTITY,
    });
    const [before] = await rig.db.select().from(agents).where(eq(agents.id, fixture.workerAgentId));
    if (!before) throw new Error("worker missing");
    const signal = {
      type: "AgentInactivityObserved",
      agentId: String(fixture.workerAgentId),
      executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
      spawnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
      lastActivity: "2026-01-01T00:00:00Z",
    };
    const id = rig.send(signal);
    await waitFor(() => rig.completed.includes(id), { message: "inactivity signal completed" });
    const facts = await rig.db
      .select()
      .from(events)
      .where(
        and(
          eq(events.agentId, fixture.workerAgentId),
          eq(events.eventType, "AgentLifecycleInactivityObserved"),
        ),
      );
    expect(facts).toHaveLength(1);
    expect(facts[0]?.payload).toMatchObject({
      type: "AgentLifecycleInactivityObserved",
      agentId: fixture.workerAgentId,
      runtimeId: rig.runtimeId,
      executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
      spawnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
      lastActivityAt: signal.lastActivity,
    });
    expect(facts[0]?.eventType).toBe(facts[0]?.payload.type);
    const foreignIncarnation = crypto.randomUUID();
    const stale = rig.send({ ...signal, spawnIncarnationId: foreignIncarnation });
    await waitFor(() => rig.completed.includes(stale), {
      message: "foreign inactivity signal refused",
    });
    const retained = await rig.db
      .select()
      .from(events)
      .where(
        and(
          eq(events.agentId, fixture.workerAgentId),
          eq(events.eventType, "AgentLifecycleInactivityObserved"),
        ),
      );
    expect(retained).toHaveLength(2);
    expect(retained.map((row) => row.payload)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "AgentLifecycleInactivityObserved",
          spawnIncarnationId: foreignIncarnation,
          streamObsoleteReason: "stale_incarnation",
        }),
      ]),
    );
    const [after] = await rig.db.select().from(agents).where(eq(agents.id, fixture.workerAgentId));
    expect(after).toMatchObject({
      state: before.state,
      pid: before.pid,
      runtimeId: before.runtimeId,
      sessionId: before.sessionId,
      executionGeneration: before.executionGeneration,
      turnIncarnationId: before.turnIncarnationId,
      runningSince: before.runningSince,
    });
  });
});

// A turn waiting on a background command prints nothing, so the runtime reports
// the silence while it still publishes the turn as working. Only an idle or
// errored runtime state for a row the control plane holds working is a lost
// transition worth a warning.
it.each([
  { agentState: "working", level: "info", line: "observed:inactivity_during_turn" },
  { agentState: undefined, level: "info", line: "observed:inactivity_during_turn" },
  { agentState: "idle", level: "warn", line: "rejected:inactivity_while_working" },
  { agentState: "errored", level: "warn", line: "rejected:inactivity_while_working" },
] as const)(
  "logs inactivity for a working row with runtime state $agentState at $level",
  async ({ agentState, level, line }) => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await withRuntimeReadiness(async (rig) => {
      const fixture = await seedWorkflowWithTwoAgents(rig.db, {
        workerRuntimeId: rig.runtimeId,
        coordinatorRuntimeId: rig.runtimeId,
        workerState: "working",
        executionIdentity: TEST_EXECUTION_IDENTITY,
      });
      const id = rig.send({
        type: "AgentInactivityObserved",
        agentId: String(fixture.workerAgentId),
        executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
        spawnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
        lastActivity: "2026-01-01T00:00:00Z",
        ...(agentState === undefined ? {} : { agentState }),
      });
      await waitFor(() => rig.completed.includes(id), { message: "inactivity signal completed" });
      const logged = (spy: typeof info) =>
        spy.mock.calls
          .map((args) => String(args[0]))
          .filter((text) => text.includes("signals.inactivity-observed"));
      const expected = `[state] signals.inactivity-observed ${line}`;
      expect(logged(level === "info" ? info : warn)).toEqual([expect.stringContaining(expected)]);
      expect(logged(level === "info" ? warn : info)).toEqual([]);
      const [after] = await rig.db
        .select({ state: agents.state })
        .from(agents)
        .where(eq(agents.id, fixture.workerAgentId));
      expect(after?.state).toBe("working");
    });
  },
);
