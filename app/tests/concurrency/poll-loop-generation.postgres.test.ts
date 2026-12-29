import { updateTaskPolicy } from "../helpers/fixtures";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ulid } from "ulid";
import { agents, runtimes } from "@/server/db/schema";
import { toMcpTaskState, type McpTaskState } from "@/lib/task-state/external";
import { POLL_TOOLS, maybePollLoopNudge } from "@/server/mcp/poll-loop";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { resolveTaskState } from "@/server/task-state/resolve";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import {
  insertTaskWithBaselineState,
  seedProjectFixture,
  type ProjectFixture,
} from "../helpers/postgres-task-state";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";

interface EpisodeSnapshot {
  xmin: string;
  consecutive_polls: number;
  actions: object;
  interrupt_due_at: Date | null;
  ended_at: Date | null;
  end_reason: string | null;
}

describePostgres("poll-loop runtime generation fence", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let holder: PostgresSession;
  let actor: PostgresSession;
  let takeover: PostgresSession;
  let fixture: ProjectFixture;
  let taskId: string;
  let runtimeId: string;
  let agentId: number;
  let taskState: McpTaskState;
  let baselineEventCount: string;
  let generation = 0;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "poll-generation", schema: { kind: "app" } });
    seed = await env.session("poll generation seeder");
    holder = await env.session("poll admission holder");
    actor = await env.session("stale poll actor");
    takeover = await env.session("poll replacement generation");
    fixture = await seedProjectFixture(seed);
    taskId = await insertTaskWithBaselineState(seed, fixture, {
      number: 1,
      slug: "poll-fenced-task",
    });
    runtimeId = `runtime-${ulid()}`;
    await seed.db.insert(runtimes).values({
      id: runtimeId,
      accountId: fixture.accountId,
      name: runtimeId,
      apiKeyHash: "0".repeat(64),
      status: "connected",
    });
    await updateTaskPolicy(seed.db, taskId, { requirePlanApproval: true });
    await installLegacyTaskStatusPreset(seed.db, taskId, "planning");
    await installExactCurrentPlanSnapshot(seed.db, {
      taskId,
      planId: ulid(),
      content: "poll-loop plan awaiting approval",
      approvalStatus: "pending",
    });
    const resolvedState = await resolveTaskState(seed.db, taskId);
    if (resolvedState === null) throw new Error("poll task state missing");
    taskState = toMcpTaskState(resolvedState);
    const baselineEvents = await env.readCommitted<{ count: string }>(
      "SELECT count(*)::text AS count FROM events WHERE task_id = $1",
      [taskId],
    );
    baselineEventCount = baselineEvents[0]?.count ?? "0";
    const [agent] = await seed.db
      .insert(agents)
      .values({
        taskId,
        runtimeId,
        roleId: fixture.roleId,
        state: "working",
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: "/tmp/poll-fenced-task",
        branchName: "poll-fenced-task",
        wireName: "coordinator",
        executionGeneration: generation,
        sessionId: "poll-session",
        turnIncarnationId: crypto.randomUUID(),
        turnEpoch: 3,
        pid: 321,
      })
      .returning({ id: agents.id });
    if (!agent) throw new Error("coordinator insert failed");
    agentId = agent.id;
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  function session(): ResolvedMcpSession {
    return {
      agentId,
      roleId: fixture.roleId,
      agentWire: "coordinator",
      taskId,
      taskNumber: 1,
      taskWire: `unc://${fixture.projectId}/task/1`,
      projectId: fixture.projectId,
      projectSlug: fixture.projectId,
      projectWire: `project_${fixture.projectId}`,
      accountId: fixture.accountId,
      role: "coordinator",
      isValidator: false,
      agentState: "working",
      agentRuntimeId: runtimeId,
      executionGeneration: generation,
      taskKind: "regular",
      taskOrigin: "ui",
      taskDeliveryCode: "required",
      taskState,
      requirePlanApproval: true,
      validationEffort: "off",
      workflowId: fixture.workflowId,
      solo: true,
      source: "runtime",
      isGoalie: false,
      scopeTaskId: null,
      scopeProjectId: null,
      goalEscalationTaskId: null,
      memoryEnabled: true,
      memoryLinkedProjectAvailable: false,
      invocationScope: {
        runtimeCallId: null,
        mcpSessionId: `mcp-session-${String(agentId)}`,
        credentialNonce: `spawn-${String(agentId)}`,
      },
    };
  }

  async function pauseBeforeAdmission(toolName: string, input: object = {}): Promise<void> {
    const stale = session();
    await holder.query("BEGIN");
    let released = false;
    try {
      await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [taskId]);
      const pending = maybePollLoopNudge(actor.db, stale, toolName, input);
      expect(await env.waitUntilBlocked(actor, { timeoutMs: 10_000 })).toContain(holder.pid);

      generation += 1;
      await takeover.db
        .update(agents)
        .set({ executionGeneration: generation })
        .where(eq(agents.id, agentId));
      await holder.query("COMMIT");
      released = true;

      await expect(pending).rejects.toThrow(
        `Agent ${agentId} generation changed (expected: ${stale.executionGeneration}, current: ${generation})`,
      );
    } finally {
      if (!released) await holder.query("ROLLBACK");
    }
  }

  async function clearEpisodes(): Promise<void> {
    await seed.query("DELETE FROM poll_guardrail_episodes WHERE agent_id = $1", [agentId]);
  }

  async function seedPolls(count: number): Promise<void> {
    const current = session();
    for (let index = 0; index < count; index += 1) {
      await maybePollLoopNudge(seed.db, current, "read", { ref: current.taskWire });
    }
  }

  async function episodeSnapshot(): Promise<EpisodeSnapshot> {
    const rows = await env.readCommitted<EpisodeSnapshot>(
      `SELECT xmin::text, consecutive_polls, actions, interrupt_due_at, ended_at, end_reason
       FROM poll_guardrail_episodes
       WHERE agent_id = $1`,
      [agentId],
    );
    const row = rows[0];
    if (!row) throw new Error("expected poll episode");
    return row;
  }

  it("does not take the task lock for a productive read with no active episode", async () => {
    await clearEpisodes();
    await holder.query("BEGIN");
    try {
      await holder.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE", [taskId]);
      await actor.query("SET lock_timeout = '1s'");
      await expect(
        maybePollLoopNudge(actor.db, session(), "get_memory", { id: 1 }),
      ).resolves.toBeNull();
      expect(
        await env.readCommitted("SELECT id FROM poll_guardrail_episodes WHERE agent_id=$1", [
          agentId,
        ]),
      ).toEqual([]);
    } finally {
      await holder.query("ROLLBACK");
      await actor.query("RESET lock_timeout");
    }
  });

  it("rejects every inventoried poll tool before creating an episode", async () => {
    for (const toolName of [...POLL_TOOLS].sort()) {
      await clearEpisodes();
      await pauseBeforeAdmission(toolName);
      const rows = await env.readCommitted<{ count: string }>(
        "SELECT count(*)::text AS count FROM poll_guardrail_episodes WHERE agent_id = $1",
        [agentId],
      );
      expect(rows[0]?.count, toolName).toBe("0");
    }
  }, 60_000);

  it("rejects stale episode updates, nudge recording, interrupt arming, and resolution", async () => {
    const cases = [
      { priorPolls: 1, toolName: "read", label: "episode update" },
      { priorPolls: 5, toolName: "list_todos", label: "nudge recording" },
      { priorPolls: 7, toolName: "get_todo", label: "interrupt arming" },
      { priorPolls: 1, toolName: "create_todo", label: "productive resolution" },
      { priorPolls: 1, toolName: "get_memory", label: "productive read resolution" },
    ] as const;

    for (const testCase of cases) {
      await clearEpisodes();
      await seedPolls(testCase.priorPolls);
      const before = await episodeSnapshot();
      await pauseBeforeAdmission(testCase.toolName);
      expect(await episodeSnapshot(), testCase.label).toEqual(before);
    }

    const owner = await env.readCommitted<{
      execution_generation: number;
      state: string;
      system_input_count: number;
    }>(`SELECT execution_generation, state, system_input_count FROM agents WHERE id = $1`, [
      agentId,
    ]);
    expect(owner[0]).toEqual({
      execution_generation: generation,
      state: "working",
      system_input_count: 0,
    });
    const task = await env.readCommitted<{ phase: string }>(
      "SELECT phase FROM task_states WHERE task_id = $1",
      [taskId],
    );
    expect(task[0]?.phase).toBe("plan");
    const journal = await env.readCommitted<{ count: string }>(
      "SELECT count(*)::text AS count FROM events WHERE task_id = $1",
      [taskId],
    );
    expect(journal[0]?.count).toBe(baselineEventCount);
  }, 60_000);
});
