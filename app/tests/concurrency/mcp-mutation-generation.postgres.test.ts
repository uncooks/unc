import { fixtureExecution } from "../helpers/fixtures";
import { attachTestRemote } from "../helpers/postgres-task-state";
import {
  buildMcpSession,
  createValidatorTopology,
  scaffoldTask,
  updateTaskPolicy,
} from "../helpers/fixtures";
import { stageWriteHooks } from "@/server/engine/memory/stage-store";
import { seedMemoryStageFixture, stagedWrite } from "../helpers/memory-stage-postgres";
import { seedProjectGitToken } from "../helpers/secrets";
import { must } from "../helpers/assert";
import { useFakeContentionClock } from "../helpers/contention-clock";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { seedRuntimeAuthorityGates } from "../helpers/runtime-fixtures";
import { seedValidationRound } from "../helpers/validation-v2-schema";
import { mcpTaskState } from "../helpers/fixtures";
/* eslint-disable @typescript-eslint/no-restricted-types -- the fake MCP server narrows SDK callback internals at the registration boundary */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { ulid } from "ulid";
import type { JsonValue } from "@/lib/json-value";
import { LockContentionBusyError } from "@/server/db/lock-contention-busy";
import { RowLockBusyError } from "@/server/db/row-lock-busy";
import {
  agents,
  accountIntegrations,
  externalFailureCauses,
  integrationOutbox,
  projects,
  runtimes,
  taskStates,
  taskChannels,
  tasks,
  memoryKinds,
  taskEffects,
} from "@/server/db/schema";
import {
  withRuntimeMcpIoMutationPhases,
  withRuntimeMcpMemoryMutationFence,
  withRuntimeMcpMutationFence,
} from "@/server/mcp/mutation-authority";
import {
  errText,
  okJson,
  registerMcpTools,
  type RunMemoryMutationTool,
  type RunMutationTool,
  type RunRuntimeIoMutationTool,
  type RunTool,
} from "@/server/mcp/register-tools";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { registerDevServerTools } from "@/server/mcp/tools/dev-server";
import { registerDocumentWriteTools } from "@/server/mcp/tools/documents";
import { registerManagerTools } from "@/server/mcp/tools/manager";
import { registerManagerModelTools } from "@/server/mcp/tools/models";
import { registerGoalieTools } from "@/server/mcp/tools/goalie";
import { registerMemoryTools } from "@/server/mcp/tools/memory";
import { agentSaveReflectionGate } from "@/server/engine/memory/agent-guards";
import { registerChannelComposerTool } from "@/server/mcp/composer-tools";
import { registerTodoTools } from "@/server/mcp/tools/todos";
import { registerValidatorTools } from "@/server/mcp/tools/validator";
import { reviewExitOwnerPrelock } from "@/server/engine/validation-rounds";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  instrumentPostgresPool,
  rolledBackSkip,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import {
  insertTaskWithBaselineState,
  seedProjectFixture,
  type ProjectFixture,
} from "../helpers/postgres-task-state";

// The concurrency lane never loads the real model (the runner sets
// SKIP_EMBED_TESTS). save_memory embeds during prepare, so the memory case
// gets a fixed unit vector.
vi.mock("@/server/engine/memory/embedding/embed", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/server/engine/memory/embedding/embed")>();
  const vector = (): number[] => Array.from({ length: 384 }, (_, index) => (index === 0 ? 1 : 0));
  return {
    ...original,
    embed: (texts: string[]) => Promise.resolve(texts.map(() => vector())),
    embedOne: () => Promise.resolve(vector()),
  };
});

type Handler = (input: Record<string, JsonValue>) => Promise<{
  content: { type: "text"; text: string }[];
  isError?: true;
}>;

function captureServer(): { server: McpServer; handlers: Map<string, Handler> } {
  const handlers = new Map<string, Handler>();
  const server = {
    registerTool(name: string, _config: object, handler: Handler) {
      handlers.set(name, handler);
      return {};
    },
  } as unknown as McpServer;
  return { server, handlers };
}

const passthroughRunTool: RunTool = async (_name, _input, fn) => {
  try {
    return okJson((await fn()) as JsonValue);
  } catch (error) {
    return errText(error instanceof Error ? error.message : "error");
  }
};

function fencedRunner(db: PostgresSession["db"], session: ResolvedMcpSession): RunMutationTool {
  return async (name, _input, fn) => {
    try {
      return okJson((await withRuntimeMcpMutationFence(db, session, name, fn)) as JsonValue);
    } catch (error) {
      return errText(error instanceof Error ? error.message : "error");
    }
  };
}

function fencedMemoryRunner(
  db: PostgresSession["db"],
  session: ResolvedMcpSession,
): RunMemoryMutationTool {
  return async (name, _input, prepare, fn) => {
    try {
      return okJson(
        (await withRuntimeMcpMemoryMutationFence(db, session, name, prepare, fn)) as JsonValue,
      );
    } catch (error) {
      return errText(error instanceof Error ? error.message : "error");
    }
  };
}

function phasedRunner(
  db: PostgresSession["db"],
  session: ResolvedMcpSession,
): RunRuntimeIoMutationTool {
  return async (name, _input, fn) => {
    try {
      return okJson((await withRuntimeMcpIoMutationPhases(db, session, name, fn)) as JsonValue);
    } catch (error) {
      return errText(error instanceof Error ? error.message : "error");
    }
  };
}

function errorMessage(result: { content: { text: string }[] }): string {
  const value = JSON.parse(result.content[0]?.text ?? "{}") as { error?: string };
  return value.error ?? "";
}

describePostgres("runtime MCP mutation generation fence", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let holder: PostgresSession;
  let actor: PostgresSession;
  let takeover: PostgresSession;
  let fixture: ProjectFixture;
  let taskId: string;
  let runtimeId: string;
  let agentId: number;
  let generation = 0;
  let composerChannelId: string;
  const composerInstallationId = ulid();

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "mcp-generation", schema: { kind: "app" } });
    seed = await env.session("mcp generation seeder");
    holder = await env.session("mcp admission holder");
    actor = await env.session("stale mcp actor");
    takeover = await env.session("replacement generation");
    fixture = await seedProjectFixture(seed);
    await attachTestRemote(seed, fixture);
    await seed.db.insert(memoryKinds).values({
      id: ulid(),
      projectId: fixture.projectId,
      name: "convention",
      description: "Test knowledge",
    });
    taskId = await insertTaskWithBaselineState(seed, fixture, {
      number: 1,
      slug: "goal",
      deliveryCode: "required",
    });
    runtimeId = `runtime-${ulid()}`;
    await seed.db.insert(runtimes).values({
      id: runtimeId,
      accountId: fixture.accountId,
      name: runtimeId,
      apiKeyHash: "0".repeat(64),
      status: "connected",
      availableAdapters: [
        { id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
      ],
    });
    await seedProjectGitToken(seed.db, {
      accountId: fixture.accountId,
      projectId: fixture.projectId,
      plaintext: "test-token",
    });
    await updateTaskPolicy(seed.db, taskId, { kind: "goal", runtimeId, content: "Ship the goal" });
    await seed.db.update(taskStates).set({ phase: "execute" }).where(eq(taskStates.taskId, taskId));
    const [agent] = await seed.db
      .insert(agents)
      .values({
        taskId,
        runtimeId,
        roleId: fixture.roleId,
        state: "working",
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: "/tmp/goal",
        branchName: "goal-branch",
        ...(await fixtureExecution(seed.db, taskId)),
        wireName: "coordinator",
        executionGeneration: generation,
      })
      .returning({ id: agents.id });
    if (!agent) throw new Error("coordinator insert failed");
    agentId = agent.id;
    const [composerChannel] = await seed.db
      .insert(taskChannels)
      .values({
        taskId,
        provider: "slack",
        kind: "dm",
        logicalKey: "composer-generation",
        privacy: "private",
        ownerUserId: fixture.userId,
        coordinates: {
          installationId: composerInstallationId,
          channel: "DCOMPOSER",
          thread_ts: "1700000000.000100",
          ownerProviderUserId: "UCOMPOSER",
        },
        accessRevision: 1,
        bindingRevision: 1,
      })
      .returning();
    if (!composerChannel) throw new Error("composer channel missing");
    composerChannelId = composerChannel.id;
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  function session(overrides: Partial<ResolvedMcpSession> = {}): ResolvedMcpSession {
    return {
      agentId,
      roleId: fixture.roleId,
      agentWire: "coordinator",
      taskId,
      taskNumber: 1,
      taskWire: "task_1",
      projectId: fixture.projectId,
      projectSlug: fixture.projectId,
      projectWire: `project_${fixture.projectId}`,
      accountId: fixture.accountId,
      role: "coordinator",
      isValidator: false,
      agentState: "working",
      agentRuntimeId: runtimeId,
      executionGeneration: generation,
      taskKind: "goal",
      taskOrigin: "ui",
      taskDeliveryCode: "required",
      taskState: mcpTaskState("running"),
      requirePlanApproval: false,
      validationEffort: "off",
      workflowId: fixture.workflowId,
      solo: true,
      source: "runtime",
      isGoalie: true,
      scopeTaskId: taskId,
      scopeProjectId: null,
      goalEscalationTaskId: taskId,
      memoryEnabled: true,
      memoryLinkedProjectAvailable: false,
      invocationScope: {
        runtimeCallId: null,
        mcpSessionId: `mcp-session-${String(agentId)}`,
        credentialNonce: `spawn-${String(agentId)}`,
      },
      ...overrides,
    };
  }

  async function staleAcrossTakeover(
    invoke: (stale: ResolvedMcpSession) => Promise<Awaited<ReturnType<Handler>>>,
  ) {
    const stale = session();
    const beforeCounters = await env.readCommitted<{ seq: string }>(
      "SELECT seq::text AS seq FROM project_task_card_counters WHERE project_id = $1",
      [fixture.projectId],
    );
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [taskId]);
    const pending = invoke(stale);
    const observed = Promise.allSettled([pending]);
    expect(await env.waitUntilBlocked(actor, { timeoutMs: 10_000 })).toContain(holder.pid);
    generation += 1;
    await takeover.db
      .update(agents)
      .set({ executionGeneration: generation })
      .where(eq(agents.id, agentId));
    await holder.query("COMMIT");
    await observed;
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(errorMessage(result)).toMatch(/generation changed|has no execution owner matching/);
    const afterCounters = await env.readCommitted<{ seq: string }>(
      "SELECT seq::text AS seq FROM project_task_card_counters WHERE project_id = $1",
      [fixture.projectId],
    );
    expect(afterCounters).toEqual(beforeCounters);
  }

  it("admits the current runtime generation on the attached core DM composer", async () => {
    const { server, handlers } = captureServer();
    const current = session();
    registerChannelComposerTool(server, current, fencedRunner(actor.db, current));
    const handler = handlers.get("set_progress");
    if (!handler) throw new Error("core set_progress missing");
    const result = await handler({ status: "current generation control", to: composerChannelId });
    expect(result.isError, errorMessage(result)).not.toBe(true);
    const rows = await env.readCommitted<{ text: string }>(
      "SELECT status_snapshot->'composer'->>'text' AS text FROM task_channels WHERE id = $1",
      [composerChannelId],
    );
    expect(rows).toEqual([{ text: "current generation control" }]);
  });

  it("enqueues composer demand for a deleted installation without provider I/O", async () => {
    await seed.db.insert(accountIntegrations).values({
      id: composerInstallationId,
      accountId: fixture.accountId,
      provider: "slack",
      displayName: "Removed composer installation",
    });
    await seed.db
      .delete(accountIntegrations)
      .where(eq(accountIntegrations.id, composerInstallationId));
    const { server, handlers } = captureServer();
    const current = session();
    registerChannelComposerTool(server, current, fencedRunner(actor.db, current));
    const handler = handlers.get("set_progress");
    if (!handler) throw new Error("core set_progress missing");
    const fetch = vi.spyOn(globalThis, "fetch");
    try {
      const result = await handler({ status: "current generation control", to: composerChannelId });
      expect(result.isError, errorMessage(result)).not.toBe(true);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
    const causes = await actor.db
      .select()
      .from(externalFailureCauses)
      .where(eq(externalFailureCauses.scopeKey, `integration:${composerInstallationId}`));
    expect(causes).toEqual([]);
    const [channel] = await actor.db
      .select()
      .from(taskChannels)
      .where(eq(taskChannels.id, composerChannelId));
    expect(channel?.statusSnapshot?.composer?.text).toBe("current generation control");
    const demand = await actor.db
      .select()
      .from(integrationOutbox)
      .where(
        sql`${integrationOutbox.channelId} = ${composerChannelId} AND ${integrationOutbox.lifecycleSeq} = ${channel?.lifecycleSeq}`,
      );
    expect(demand).toHaveLength(1);
    expect(demand[0]).toMatchObject({
      op: "status",
      status: "pending",
      attempts: 0,
      retryFirstFailedAt: null,
      payload: { op: "status", snapshot: { composer: { text: "current generation control" } } },
      destination: { provider: "slack", coordinates: { installationId: composerInstallationId } },
    });
  });

  it("rejects the old runtime token while dormancy stop owns the execution", async () => {
    await seed.db
      .update(taskStates)
      .set({ phase: "assess", assessMode: "dormant" })
      .where(eq(taskStates.taskId, taskId));
    try {
      let mutated = false;
      await expect(
        withRuntimeMcpMutationFence(actor.db, session(), "create_todo", () => {
          mutated = true;
          return Promise.resolve(true);
        }),
      ).rejects.toThrow(/phase: assess, assess mode: dormant/);
      expect(mutated).toBe(false);
    } finally {
      await seed.db
        .update(taskStates)
        .set({ phase: "execute", assessMode: "none" })
        .where(eq(taskStates.taskId, taskId));
    }
  });

  it("rejects paused goal-child creation after N+1 takeover with zero child writes", async () => {
    const { server, handlers } = captureServer();
    const stale = session();
    registerGoalieTools(server, stale, fencedRunner(actor.db, stale));
    const handler = handlers.get("create_child");
    if (!handler) throw new Error("create_child was not registered");

    await staleAcrossTakeover(() =>
      handler({
        title: "stale child",
        user_managed: false,
        assignment: "must not persist",
        workflow: fixture.workflowId,
      }),
    );

    const children = await env.readCommitted<{ count: string }>(
      "SELECT count(*)::text AS count FROM tasks WHERE goal_task_id = $1",
      [taskId],
    );
    expect(children[0]?.count).toBe("0");
  });

  it("refuses a stale execute-phase collab create_child at the locked plan phase, not a goalie's", async () => {
    const collabTaskId = await insertTaskWithBaselineState(seed, fixture, {
      number: 60,
      slug: "collab-plan",
    });
    await updateTaskPolicy(seed.db, collabTaskId, {
      kind: "collab",
      runtimeId,
      requirePlanApproval: true,
    });
    const plan = { phase: "plan" as const, planGate: "authoring" as const, cycle: 1 };
    await seed.db.update(taskStates).set(plan).where(eq(taskStates.taskId, collabTaskId));
    const [collabAgent] = await seed.db
      .insert(agents)
      .values({
        taskId: collabTaskId,
        runtimeId,
        roleId: fixture.roleId,
        state: "working",
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: "/tmp/collab",
        branchName: "collab-branch",
        wireName: "coordinator",
        executionGeneration: 0,
      })
      .returning({ id: agents.id });
    if (!collabAgent) throw new Error("collab coordinator insert failed");
    const collab = session({
      agentId: collabAgent.id,
      taskId: collabTaskId,
      taskNumber: 60,
      taskWire: "task_60",
      taskKind: "collab",
      executionGeneration: 0,
      isGoalie: false,
      childParent: "collab",
      scopeTaskId: collabTaskId,
      goalEscalationTaskId: null,
      invocationScope: {
        runtimeCallId: null,
        mcpSessionId: `mcp-session-${String(collabAgent.id)}`,
        credentialNonce: `spawn-${String(collabAgent.id)}`,
      },
    });
    const collabBody = vi.fn(() => Promise.resolve({ created: true }));
    const refused = await fencedRunner(actor.db, collab)("create_child", {}, collabBody);
    expect(refused.isError).toBe(true);
    expect(errorMessage(refused)).toBe(
      "`create_child` is refused while the task is in planning. Submit your plan with `submit_plan` first; the task moves to execution once the plan is approved.",
    );
    expect(collabBody).not.toHaveBeenCalled();

    await seed.db.update(taskStates).set(plan).where(eq(taskStates.taskId, taskId));
    try {
      const goalBody = vi.fn(() => Promise.resolve({ created: true }));
      const admitted = await fencedRunner(actor.db, session({ childParent: "goal" }))(
        "create_child",
        {},
        goalBody,
      );
      expect(admitted.isError).not.toBe(true);
      expect(goalBody).toHaveBeenCalledTimes(1);
    } finally {
      await seed.db
        .update(taskStates)
        .set({ phase: "execute", planGate: "none" })
        .where(eq(taskStates.taskId, taskId));
    }
  });

  it("rejects create, update, and document mutation families before any durable change", async () => {
    const cases: {
      name: string;
      register(stale: ResolvedMcpSession): Handler;
      assertUnchanged(): Promise<void>;
    }[] = [
      {
        name: "todo create",
        register(stale) {
          const { server, handlers } = captureServer();
          registerTodoTools(
            server,
            actor.db,
            stale,
            passthroughRunTool,
            fencedRunner(actor.db, stale),
          );
          const handler = handlers.get("create_todo");
          if (!handler) throw new Error("create_todo was not registered");
          return (input) =>
            handler({ content: typeof input.content === "string" ? input.content : "" });
        },
        async assertUnchanged() {
          const rows = await env.readCommitted<{ count: string }>(
            "SELECT count(*)::text AS count FROM todos WHERE task_id = $1",
            [taskId],
          );
          expect(rows[0]?.count).toBe("0");
        },
      },
      {
        name: "manager project update",
        register(stale) {
          const { server, handlers } = captureServer();
          registerManagerTools(
            server,
            actor.db,
            stale,
            passthroughRunTool,
            fencedRunner(actor.db, stale),
          );
          const handler = handlers.get("set_project_description");
          if (!handler) throw new Error("set_project_description was not registered");
          return (input) =>
            handler({
              description: typeof input.description === "string" ? input.description : "",
            });
        },
        async assertUnchanged() {
          const rows = await env.readCommitted<{ description: string | null }>(
            "SELECT description FROM projects WHERE id = $1",
            [fixture.projectId],
          );
          expect(rows[0]?.description).toBeNull();
        },
      },
      {
        name: "document create",
        register(stale) {
          const { server, handlers } = captureServer();
          registerDocumentWriteTools(
            server,
            actor.db,
            stale,
            passthroughRunTool,
            fencedRunner(actor.db, stale),
          );
          const handler = handlers.get("create_document");
          if (!handler) throw new Error("create_document was not registered");
          return (input) => handler(input);
        },
        async assertUnchanged() {
          const rows = await env.readCommitted<{ count: string }>(
            "SELECT count(*)::text AS count FROM documents WHERE project_id = $1",
            [fixture.projectId],
          );
          expect(rows[0]?.count).toBe("0");
        },
      },
      {
        name: "memory create",
        register(stale) {
          const { server, handlers } = captureServer();
          registerMemoryTools(
            server,
            actor.db,
            stale,
            passthroughRunTool,
            new Set(),
            undefined,
            false,
            fencedRunner(actor.db, stale),
            fencedMemoryRunner(actor.db, stale),
          );
          const handler = handlers.get("save_memory");
          if (!handler) throw new Error("save_memory was not registered");
          return (input) => handler(input);
        },
        async assertUnchanged() {
          const rows = await env.readCommitted<{ count: string }>(
            "SELECT ((SELECT count(*) FROM memories WHERE project_id=$1)+(SELECT count(*) FROM memory_stages WHERE project_id=$1)+(SELECT count(*) FROM memory_changelog WHERE project_id=$1))::text AS count",
            [fixture.projectId],
          );
          expect(rows[0]?.count).toBe("0");
        },
      },
      {
        name: "validator transition",
        register(stale) {
          const validator = { ...stale, isValidator: true };
          const { server, handlers } = captureServer();
          registerValidatorTools(
            server,
            actor.db,
            validator,
            passthroughRunTool,
            fencedRunner(actor.db, validator),
          );
          const handler = handlers.get("complete_validation");
          if (!handler) throw new Error("complete_validation was not registered");
          return (input) => handler(input);
        },
        async assertUnchanged() {
          const rows = await env.readCommitted<{ count: string }>(
            "SELECT count(*)::text AS count FROM validations WHERE task_id = $1",
            [taskId],
          );
          expect(rows[0]?.count).toBe("0");
        },
      },
      {
        name: "runtime command",
        register(stale) {
          const { server, handlers } = captureServer();
          registerDevServerTools(
            server,
            actor.db,
            stale,
            passthroughRunTool,
            phasedRunner(actor.db, stale),
          );
          const handler = handlers.get("run_dev_server");
          if (!handler) throw new Error("run_dev_server was not registered");
          return (input) => handler(input);
        },
        async assertUnchanged() {
          const rows = await env.readCommitted<{ dev_server_url: string | null }>(
            "SELECT dev_server_url FROM agents WHERE id = $1",
            [agentId],
          );
          expect(rows[0]?.dev_server_url).toBeNull();
        },
      },
      {
        name: "core channel composer mutation",
        register(stale) {
          const { server, handlers } = captureServer();
          registerChannelComposerTool(server, stale, fencedRunner(actor.db, stale));
          const handler = handlers.get("set_progress");
          if (!handler) throw new Error("set_progress was not registered");
          return () => handler({ status: "stale composer intent", to: composerChannelId });
        },
        async assertUnchanged() {
          const rows = await env.readCommitted<{ text: string }>(
            "SELECT status_snapshot->'composer'->>'text' AS text FROM task_channels WHERE id = $1",
            [composerChannelId],
          );
          expect(rows).toEqual([{ text: "current generation control" }]);
          const outbox = await env.readCommitted<{ count: string }>(
            "SELECT count(*)::text AS count FROM integration_outbox WHERE task_id = $1 AND payload->'snapshot'->'composer'->>'text' = 'stale composer intent'",
            [taskId],
          );
          expect(outbox[0]?.count).toBe("0");
        },
      },
    ];

    for (const testCase of cases) {
      const stale = session({
        taskDeliveryCode: testCase.name === "document create" ? "not_required" : "required",
      });
      const handler = testCase.register(stale);
      const input: Record<string, JsonValue> = {
        content: "stale content",
        description: "stale description",
        title: "stale title",
        body: "body",
        rationale: "race proof",
        kind: "convention",
        todo_id: "stale-validation",
        items: [],
        summary: "stale validation summary",
        command: "pnpm dev",
        cwd: "/tmp/goal",
      };
      await staleAcrossTakeover(() => handler(input));
      await testCase.assertUnchanged();
    }
  });
  it("rechecks optional direct routing after preparation under the mutation fence", async () => {
    const f = await seedMemoryStageFixture(seed);
    const target = f.scaffold.taskId;
    await seed.db.update(tasks).set({ resultRequirement: "optional" }).where(eq(tasks.id, target));
    const prepared = barrier(),
      release = barrier();
    let mutated = false;
    const writing = withRuntimeMcpMemoryMutationFence(
      actor.db,
      buildMcpSession(f.scaffold, "coordinator"),
      "save_memory",
      async () => {
        prepared.release();
        await release.wait;
        return { value: null };
      },
      () => {
        mutated = true;
        return Promise.resolve(null);
      },
    );
    const observed = Promise.allSettled([writing]);
    try {
      await prepared.wait;
      await takeover.db
        .update(tasks)
        .set({ resultRequirement: "required" })
        .where(eq(tasks.id, target));
    } finally {
      release.release();
      await observed;
    }
    await expect(writing).rejects.toThrow(/destination changed/);
    expect(mutated).toBe(false);
  });

  it("prelocks the owning goal before a direct memory candidate locks its child", async () => {
    const f = await seedMemoryStageFixture(seed);
    const target = f.scaffold.taskId;
    const goalId = await insertTaskWithBaselineState(
      seed,
      {
        accountId: f.scaffold.accountId,
        userId: f.scaffold.userId,
        projectId: f.scaffold.projectId,
        roleId: f.scaffold.coordinatorRoleId,
        workflowId: f.scaffold.workflowId,
      },
      { number: 2 },
    );
    await seed.db.update(tasks).set({ kind: "goal" }).where(eq(tasks.id, goalId));
    // The direct attempt must re-route after taking parent-before-child authority.
    await seed.db
      .update(tasks)
      .set({ resultRequirement: "optional", relatedTaskId: goalId })
      .where(eq(tasks.id, target));
    const held = barrier(),
      release = barrier();
    const holding = holder.db.transaction(async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, goalId))
        .for("no key update");
      held.release();
      await release.wait;
    });
    await held.wait;
    const writing = withRuntimeMcpMemoryMutationFence(
      actor.db,
      buildMcpSession(f.scaffold, "coordinator"),
      "save_memory",
      () => Promise.resolve({ value: null }),
      () => Promise.resolve(null),
    );
    const observed = Promise.allSettled([writing]);
    try {
      await env.waitUntilBlocked(actor, { operation: writing });
      // NOWAIT proves the child is not held while the writer waits for its goal.
      await takeover.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM tasks WHERE id = ${target} FOR NO KEY UPDATE NOWAIT`);
      });
    } finally {
      release.release();
      await holding;
      await observed;
    }
    await expect(writing).rejects.toThrow(/destination changed/);
  });

  async function replicaSaveMemory(
    db: PostgresSession["db"],
    current: ResolvedMcpSession,
    kind = "entity",
  ) {
    // A fresh registration with fresh process caches stands in for another replica.
    const { server, handlers } = captureServer();
    await registerMcpTools(server, db, current, new Set<string>(), {
      client: "mem",
      presentation: "machine",
      saveReflected: new Set<number>(),
    });
    const handler = handlers.get("save_memory");
    if (!handler) throw new Error("save_memory was not registered");
    return (description: string) =>
      handler({ description, kind, content: "Reusable concurrency knowledge." });
  }

  async function reflectedAt(id: number) {
    const rows = await env.readCommitted<{ at: Date | null }>(
      "SELECT memory_save_reflected_at AS at FROM agents WHERE id = $1",
      [id],
    );
    return rows[0]?.at ?? null;
  }

  it("commits a direct reflection claim with its refusal and prompts once across replicas", async () => {
    const f = await seedMemoryStageFixture(seed);
    await updateTaskPolicy(seed.db, f.scaffold.taskId, { resultRequirement: "optional" });
    const [worker] = await seed.db
      .insert(agents)
      .values({
        taskId: f.scaffold.taskId,
        roleId: f.scaffold.workerRoleId,
        state: "working",
        agentConfig: { type: "claude", model: "opus" },
        worktreePath: "/tmp/direct-worker",
        branchName: "direct-worker",
        wireName: "worker",
      })
      .returning();
    if (!worker) throw new Error("worker insert failed");
    const current = buildMcpSession(f.scaffold, "worker", {
      agent: { id: worker.id, wireName: worker.wireName, roleId: worker.roleId },
    });
    const memoryRows = () =>
      env.readCommitted<{ count: string }>(
        "SELECT ((SELECT count(*) FROM memories WHERE project_id=$1)+(SELECT count(*) FROM memory_stages WHERE project_id=$1)+(SELECT count(*) FROM memory_changelog WHERE project_id=$1))::text AS count",
        [f.scaffold.projectId],
      );

    const first = await (await replicaSaveMemory(actor.db, current))("direct reflection");
    expect(first.isError).toBe(true);
    expect(errorMessage(first)).toContain("paused for reflection");
    expect(await memoryRows()).toEqual([{ count: "0" }]);
    expect(await reflectedAt(worker.id)).not.toBeNull();

    const second = await (await replicaSaveMemory(takeover.db, current))("direct reflection");
    expect(second.isError, second.content[0]?.text).toBeUndefined();
    const saved = await env.readCommitted<{ count: string }>(
      "SELECT count(*)::text AS count FROM memories WHERE project_id = $1",
      [f.scaffold.projectId],
    );
    expect(saved).toEqual([{ count: "1" }]);

    const [other] = await seed.db
      .insert(agents)
      .values({
        taskId: f.scaffold.taskId,
        roleId: f.scaffold.workerRoleId,
        state: "working",
        agentConfig: { type: "claude", model: "opus" },
        worktreePath: "/tmp/direct-worker-2",
        branchName: "direct-worker-2",
        wireName: "worker-2",
        instanceIndex: 2,
      })
      .returning();
    if (!other) throw new Error("second worker insert failed");
    const otherSession = buildMcpSession(f.scaffold, "worker", {
      agent: { id: other.id, wireName: other.wireName, roleId: other.roleId },
    });
    const [onA, onB] = await Promise.all([
      replicaSaveMemory(actor.db, otherSession),
      replicaSaveMemory(takeover.db, otherSession),
    ]);
    // Both first saves are admitted and parked on the held task row before
    // either can reach its claim.
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [f.scaffold.taskId]);
    const savingA = onA("overlap a");
    const savingB = onB("overlap b");
    const observed = Promise.allSettled([savingA, savingB]);
    try {
      // Either may queue first; both must wait, transitively, on the holder.
      await env.waitUntilBlockedBy([actor, takeover], holder);
    } finally {
      await holder.query("COMMIT");
      await observed;
    }
    const overlapping = await Promise.all([savingA, savingB]);
    expect(overlapping.filter((result) => result.isError === true).map(errorMessage)).toEqual([
      expect.stringContaining("paused for reflection"),
    ]);
  });

  it("keeps the reflection claim when a superseded generation reaches it", async () => {
    await seed.db.update(agents).set({ memorySaveReflectedAt: null }).where(eq(agents.id, agentId));
    // Only the staged callback runs, so the claim fence itself (not runTool's
    // generic admission) is what parks on the held task row.
    await staleAcrossTakeover((stale) => {
      const { server, handlers } = captureServer();
      registerMemoryTools(
        server,
        actor.db,
        stale,
        passthroughRunTool,
        new Set(),
        agentSaveReflectionGate(new Set()),
        true,
        fencedRunner(actor.db, stale),
        fencedMemoryRunner(actor.db, stale),
      );
      const handler = handlers.get("save_memory");
      if (!handler) throw new Error("save_memory was not registered");
      return handler({
        description: "stale reflection",
        kind: "convention",
        content: "Reusable concurrency knowledge.",
      });
    });
    expect(await reflectedAt(agentId)).toBeNull();

    const replacement = await (
      await replicaSaveMemory(actor.db, session(), "convention")
    )("current reflection");
    expect(errorMessage(replacement)).toContain("paused for reflection");
    expect(await reflectedAt(agentId)).not.toBeNull();
  });

  it("locks the project before the session task for a model-policy flip", async () => {
    const [before] = await seed.db
      .select({ autoResumeOnQuota: projects.autoResumeOnQuota })
      .from(projects)
      .where(eq(projects.id, fixture.projectId));
    if (!before) throw new Error("project missing");
    const { server, handlers } = captureServer();
    const fenced = session();
    const runMutation: RunMutationTool = async (name, _input, fn, options) => {
      try {
        return okJson(
          (await withRuntimeMcpMutationFence(actor.db, fenced, name, fn, options)) as JsonValue,
        );
      } catch (error) {
        return errText(error instanceof Error ? error.message : "error");
      }
    };
    registerManagerModelTools(server, actor.db, fenced, passthroughRunTool, runMutation);
    const handler = handlers.get("update_model_policy");
    if (!handler) throw new Error("update_model_policy not registered");

    const held = barrier(),
      release = barrier();
    const holding = holder.db.transaction(async (tx) => {
      await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, fixture.projectId))
        .for("no key update");
      held.release();
      await release.wait;
    });
    await held.wait;
    const writing = handler({ auto_resume_on_quota: !before.autoResumeOnQuota });
    const observed = Promise.allSettled([writing]);
    try {
      expect(await env.waitUntilBlocked(actor, { operation: writing })).toContain(holder.pid);
      // NOWAIT proves the session task is not held while the flip waits for its project.
      await takeover.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM tasks WHERE id = ${taskId} FOR NO KEY UPDATE NOWAIT`);
      });
    } finally {
      release.release();
      await holding;
      await observed;
    }
    const result = await writing;
    expect(result.isError).toBeUndefined();
    expect(
      await env.readCommitted<{ auto_resume_on_quota: boolean }>(
        "SELECT auto_resume_on_quota FROM projects WHERE id = $1",
        [fixture.projectId],
      ),
    ).toEqual([{ auto_resume_on_quota: !before.autoResumeOnQuota }]);
  });

  it.each(["exhausts the budget", "releases before retry"] as const)(
    "claims a capped model-policy project without driver errors when the holder %s",
    async (mode) => {
      const s = await scaffoldTask(seed.db, { withWorker: false, coordinatorState: "working" });
      const validatorRuntime = `validator-${ulid()}`;
      await seed.db.insert(runtimes).values({
        id: validatorRuntime,
        accountId: s.accountId,
        name: validatorRuntime,
        apiKeyHash: "0".repeat(64),
        status: "connected",
      });
      await seedRuntimeAuthorityGates(seed.db);
      const topology = await createValidatorTopology(seed.db, s, { count: 1 });
      const validator = must(topology.validators[0], "missing validator");
      await seed.db
        .update(agents)
        .set({ runtimeId: validatorRuntime })
        .where(eq(agents.id, validator.agent.id));
      const result = await seedSubmittedResultV2(seed.db, s.taskId);
      await seedValidationRound(seed.db, s, {
        target: { targetKind: "result", resultId: result.resultId, attemptId: result.attemptId },
        passes: [
          {
            kind: "result",
            status: "running",
            validatorAgentId: validator.agent.id,
            requestedRoleId: validator.roleId,
            requestedRoleSlug: validator.roleName,
            requesterKind: "system",
            purpose: "fresh",
            isReverification: false,
          },
        ],
      });
      expect(await reviewExitOwnerPrelock(s.taskId).runtimeGates(seed.db)).toEqual([
        validatorRuntime,
      ]);
      const policy = async () => {
        const [row] = await seed.db
          .select({ autoResumeOnQuota: projects.autoResumeOnQuota })
          .from(projects)
          .where(eq(projects.id, s.projectId));
        return must(row, "missing project").autoResumeOnQuota;
      };
      const before = await policy();
      const fenced = buildMcpSession(s, "coordinator", { taskState: mcpTaskState("review") });
      const { server, handlers } = captureServer();
      let refusal: Error | undefined;
      let bodies = 0;
      const runMutation: RunMutationTool = async (name, _input, fn, options) => {
        try {
          const value = await withRuntimeMcpMutationFence(
            actor.db,
            fenced,
            name,
            (tx) => {
              bodies += 1;
              return fn(tx);
            },
            options,
          );
          return okJson(value as JsonValue);
        } catch (error) {
          if (error instanceof Error) refusal = error;
          return errText(error instanceof Error ? error.message : "error");
        }
      };
      registerManagerModelTools(server, actor.db, fenced, passthroughRunTool, runMutation);
      const handler = must(handlers.get("update_model_policy"), "model policy tool not registered");
      const recorded = instrumentPostgresPool(actor.db.$client);
      const clock = useFakeContentionClock();
      const paused = barrier();
      const retry = barrier();
      const matchingProject = (sql: string) =>
        /from "projects".*for no key update of "projects"/i.test(sql);
      let writing: ReturnType<Handler> | undefined;
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM projects WHERE id = $1 FOR NO KEY UPDATE", [
          s.projectId,
        ]);
        if (mode === "releases before retry") {
          clock.sleep.mockImplementationOnce(() => {
            paused.release();
            return retry.wait;
          });
        }
        recorded.start();
        writing = handler({ auto_resume_on_quota: !before });
        const drained = Promise.allSettled([writing]);
        if (mode === "exhausts the budget") {
          expect((await writing).isError).toBe(true);
          // Account for more than the 2 s gate cap without sleeping or releasing the holder.
          expect(clock.elapsed()).toBeGreaterThanOrEqual(2_000);
          expect(refusal).toBeInstanceOf(LockContentionBusyError);
          expect(refusal).toMatchObject({
            message: "busy, try again",
            cause: { code: "55P03", site: "normal-work project rows" },
          });
          expect(refusal?.cause).toBeInstanceOf(RowLockBusyError);
        } else {
          await Promise.race([
            paused.wait,
            writing.then(() => {
              throw new Error("mutation settled before retrying its project");
            }),
          ]);
        }
        const skipped = must(
          rolledBackSkip(recorded.queries, matchingProject),
          "no rolled-back project claim",
        );
        const firstAttempt = recorded.queries.filter((q) => q.transaction === skipped.transaction);
        expect(firstAttempt.some((q) => q.sql.includes("set_config('lock_timeout'"))).toBe(true);
        expect(firstAttempt.some((q) => /from "tasks".*for no key update/i.test(q.sql))).toBe(
          false,
        );
        // The validator's runtime is held through its gate alone.
        expect(
          recorded.queries.filter((q) => /from "runtimes"[\s\S]*for (no key )?update/i.test(q.sql)),
        ).toEqual([]);
        expect(bodies).toBe(0);
        expect(await policy()).toBe(before);
        expect(recorded.queries.filter((q) => q.errorCode !== undefined)).toEqual([]);
        await takeover.db.transaction(async (tx) => {
          await tx.execute(
            sql`SELECT id FROM tasks WHERE id = ${s.taskId} FOR NO KEY UPDATE NOWAIT`,
          );
        });
        await holder.query("ROLLBACK");
        retry.release();
        await drained;
        if (mode === "releases before retry") {
          expect((await writing).isError).toBeUndefined();
          expect(bodies).toBe(1);
          expect(await policy()).toBe(!before);
          const project = must(
            recorded.queries.find((q) => matchingProject(q.sql) && q.rowCount === 1),
            "no successful project claim",
          );
          const task = must(
            recorded.queries.find(
              (q) =>
                q.transaction === project.transaction &&
                /from "tasks".*for no key update/i.test(q.sql),
            ),
            "no session task lock after project",
          );
          expect(recorded.queries.indexOf(project)).toBeLessThan(recorded.queries.indexOf(task));
          expect(
            recorded.queries.some(
              (q) => q.kind === "commit" && q.transaction === project.transaction,
            ),
          ).toBe(true);
          expect(project.transaction).not.toBe(skipped.transaction);
        } else {
          expect(await policy()).toBe(before);
        }
        expect(recorded.queries.filter((q) => q.errorCode !== undefined)).toEqual([]);
      } finally {
        await holder.query("ROLLBACK");
        retry.release();
        await Promise.allSettled([writing]);
        clock.restore();
        recorded.restore();
      }
    },
  );

  it.each(["pending", "leased", "ambiguous"] as const)(
    "refuses a prepared stage write after an application becomes %s",
    async (state) => {
      const f = await seedMemoryStageFixture(seed);
      const prepared = barrier(),
        release = barrier();
      stageWriteHooks.afterPrepare = async () => {
        prepared.release();
        await release.wait;
      };
      const writing = stagedWrite(actor, f, "save_memory", {
        description: "Frozen task knowledge",
        content: "Prepared reusable knowledge",
        kind: f.kindName,
      });
      const observed = Promise.allSettled([writing]);
      try {
        await prepared.wait;
        await takeover.db.transaction(async (tx) => {
          await tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(eq(tasks.id, f.scaffold.taskId))
            .for("no key update");
          await tx.insert(taskEffects).values({
            id: ulid(),
            taskId: f.scaffold.taskId,
            originCycle: 1,
            originKey: ulid(),
            effectKind: "result_document_apply",
            target: f.scaffold.taskId,
            payload: {},
            state,
            ...(state === "leased"
              ? { leaseToken: ulid(), leaseExpiresAt: new Date(Date.now() + 300000) }
              : {}),
          });
        });
      } finally {
        delete stageWriteHooks.afterPrepare;
        release.release();
        await observed;
      }
      await expect(writing).rejects.toThrow(/application in progress/);
      expect(
        await env.readCommitted(
          "SELECT count(*)::int AS count FROM memory_stages WHERE owner_task_id=$1",
          [f.scaffold.taskId],
        ),
      ).toEqual([{ count: 0 }]);
      expect(
        await env.readCommitted(
          "SELECT count(*)::int AS count FROM memory_changelog WHERE task_id=$1",
          [f.scaffold.taskId],
        ),
      ).toEqual([{ count: 0 }]);
    },
  );
});
