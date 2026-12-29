import { attachFixtureRepository } from "../helpers/fixtures";
import type { RawData } from "ws";
import { projectGitEnvelope as envelopeForProject } from "../helpers/secrets";
import { seedProjectGitToken } from "../helpers/secrets";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { localReadySessions } from "@/server/runtime/connection";
import {
  activeAgentsSignal,
  signalEnvelope,
  TEST_CONNECTION_ID,
  TEST_STREAM_EPOCH,
} from "../helpers/runtime-signal";
/**
 * Tests for add_worker coordinator MCP tool.
 *
 * The clean-slate sibling of fork_agent: adds N fresh worker instances of a role
 * (selected by slug) with a clean context (no forkFrom), each its own branch and a
 * standard assignment — identical to a general worker assignment.
 *
 * Covers:
 * - Rejections: non-coordinator, n out of range, assignments mismatch, empty
 *   assignment, unknown role slug, coordinator/non-worker slug
 * - Happy path: n=2 creates correct rows / wirenames / role config, spawns with NO
 *   forkFrom, and delivers a standard assignment (todo + formatAssignmentLine)
 * - Unique-violation → McpToolError
 * - Partial-failure status on spawn error for one worker
 */

import { describe, expect, it, beforeEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { z } from "zod";
import WebSocket from "../helpers/runtime-test-websocket";
import {
  agents,
  pendingAgentInputs,
  projectLinks,
  projects,
  runtimes,
  roles,
  taskEffects,
  taskStates,
  tasks,
  todos,
  workflows,
  workflowRoles,
  events,
} from "@/server/db/schema";

import { mcpAddWorker } from "@/server/engine/plan";
import * as taskEvents from "@/server/engine/events";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";

import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask, buildMcpSession } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import { must, waitFor } from "../helpers/assert";
import {
  RUNTIME_PROTOCOL_VERSION,
  controlPlaneToRuntimeMessageSchema,
} from "@/server/runtime/protocol";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { McpToolError } from "@/server/engine/delivery";
import { publishCommittedTaskMutationWithoutPreImage } from "@/server/engine/user-signals";

// Spy on the user-signal fan-out so we can assert the tool notifies the UI.
vi.mock("@/server/engine/user-signals", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/user-signals")>();
  return {
    ...actual,
    publishCommittedTaskMutationWithoutPreImage: vi.spyOn(
      actual,
      "publishCommittedTaskMutationWithoutPreImage",
    ),
  };
});
const publishMock = vi.mocked(publishCommittedTaskMutationWithoutPreImage);

type RuntimeCommand = z.infer<typeof controlPlaneToRuntimeMessageSchema>["command"];
type SpawnAgentCommand = Extract<RuntimeCommand, { type: "SpawnAgent" }>;

beforeEach(() => {
  process.env.VITEST = "true";
  resetRuntimeConnectionsForTests();
  publishMock.mockClear();
});

function wsRawToUtf8(raw: RawData): string {
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
}

/** Connect a mock runtime WS client that auto-acks commands and captures them. */
async function connectMockRuntime(
  port: number,
  runtimeId: string,
  apiKey: string,
): Promise<{ ws: WebSocket; commands: RuntimeCommand[] }> {
  const commands: RuntimeCommand[] = [];
  let stateSequence = 0;
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => {
      resolve();
    });
    ws.once("error", reject);
  });
  ws.on("message", (raw) => {
    const text = wsRawToUtf8(raw);
    const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(text));
    if (parsed.success) {
      commands.push(parsed.data.command);
      ws.send(
        JSON.stringify({
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: parsed.data.commandId,
          accepted: true,
        }),
      );
      if (parsed.data.command.type === "SpawnAgent") {
        stateSequence += 1;
        ws.send(
          JSON.stringify(
            signalEnvelope({
              type: "AgentSpawned",
              agentId: parsed.data.command.agentId,
              pid: 4242 + stateSequence,
              worktreePath: `/tmp/add-worker-${parsed.data.command.agentId}`,
              executionGeneration: parsed.data.command.executionGeneration,
              spawnIncarnationId: parsed.data.command.spawnIncarnationId,
              streamEpoch: TEST_STREAM_EPOCH,
              stateSequence,
            }),
          ),
        );
      }
    }
  });
  // Handshake
  ws.send(
    JSON.stringify(
      signalEnvelope({
        connectionId: TEST_CONNECTION_ID,
        type: "Handshake",
        store: { encrypted: false, tokenKid: null },
        runtimeId,
        apiKey,
        version: "test",
        availableAdapters: [
          {
            id: "claude",
            name: "Claude",
            models: [
              { efforts: [], id: "sonnet" },
              { id: "opus", efforts: ["high"] },
            ],
          },
        ],
      }),
    ),
  );
  ws.send(
    JSON.stringify(
      signalEnvelope(
        activeAgentsSignal([], TEST_CONNECTION_ID, {
          streamEpoch: TEST_STREAM_EPOCH,
          stateSequenceHighWater: 0,
        }),
      ),
    ),
  );
  return { ws, commands };
}

/**
 * A task whose account owns a connected mock runtime, so `add_worker` gets past
 * `assertForkConfigAvailable` and reaches its per-worker savepoint.
 */
async function connectedScaffold(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  port: number,
  settle: () => Promise<void>,
  opts: { taskStatus?: "completed" | "review" } = {},
): Promise<{ scaffold: Awaited<ReturnType<typeof scaffoldTask>>; ws: WebSocket }> {
  const accountId = ulid();
  const { runtimeId, apiKey } = await createTestRuntime(db, {
    accountId,
  });
  const scaffold = await scaffoldTask(db, {
    withWorker: true,
    workerState: "working",
    withRuntime: { coordinatorRuntimeId: runtimeId, workerRuntimeId: runtimeId },
    ...(opts.taskStatus ? { taskStatus: opts.taskStatus } : {}),
  });
  await db
    .update(runtimes)
    .set({ accountId: scaffold.accountId })
    .where(eq(runtimes.id, runtimeId));
  const { ws } = await connectMockRuntime(port, runtimeId, apiKey);
  await waitFor(
    async () => {
      const [rt] = await db
        .select({ status: runtimes.status })
        .from(runtimes)
        .where(eq(runtimes.id, runtimeId))
        .limit(1);
      return rt?.status === "connected" ? true : null;
    },
    { message: "runtime handshake not processed", timeout: 5000 },
  );
  // Complete handshake reconciliation before seeding lifecycle markers and snapshots.
  await settle();
  return { scaffold, ws };
}

describe("add_worker coordinator tool", () => {
  it("does not mark an audit failure as a refusal after committing a worker and its assignment", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, settle, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;
    const append = taskEvents.appendTaskEvent;
    const audit = vi
      .spyOn(taskEvents, "appendTaskEvent")
      .mockImplementation(async (writer, event) => {
        if (event.payload.type === "McpToolCall" && event.payload.tool === "add_worker") {
          // Even a domain-shaped error is inconclusive after the worker commits.
          throw new McpToolError("audit unavailable");
        }
        return append(writer, event);
      });
    try {
      const connected = await connectedScaffold(db, port, settle);
      ws = connected.ws;
      const s = connected.scaffold;
      const worker = must(s.worker, "worker");
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(s.taskNumber),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const reply = await handleMcpRequest(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: `Bearer ${token}`,
            "mcp-protocol-version": "2024-11-05",
            "x-unc-client": "workers",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "worker-audit-failure",
            method: "tools/call",
            params: {
              name: "add_worker",
              arguments: { agent_id: worker.wireName, n: 1, assignments: ["Inspect the audit"] },
            },
          }),
        }),
      );
      const response = (await reply.json()) as {
        result?: {
          isError?: boolean;
          content?: { type: string; text: string }[];
          _meta?: { "unc/refusal"?: boolean };
        };
      };
      expect(response.result).toMatchObject({
        isError: true,
        content: [{ type: "text", text: "error: audit unavailable" }],
      });
      expect(response.result?._meta?.["unc/refusal"]).toBeUndefined();
      expect(
        audit.mock.calls.some(
          ([, event]) =>
            event.payload.type === "McpToolCall" && event.payload.tool === "add_worker",
        ),
      ).toBe(true);
      const rows = await db.select().from(agents).where(eq(agents.taskId, s.taskId));
      expect(rows).toHaveLength(3);
      const added = must(
        rows.find((row) => row.id !== worker.id && row.id !== s.coordinator.id),
        "new worker",
      );
      const assignments = await db.select().from(todos).where(eq(todos.targetAgentId, added.id));
      expect(assignments).toMatchObject([{ kind: "assignment", content: "Inspect the audit" }]);
    } finally {
      audit.mockRestore();
      ws?.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    ["adds a new instance beside a stopped worker", 1, false, null, false, ["spawned"]],
    [
      "adds two new instances beside a stopped worker",
      2,
      false,
      null,
      false,
      ["spawned", "spawned"],
    ],
    ["accepts a user-added role", 1, true, null, false, ["spawned"]],
    ["skips a spawn-fenced worker", 2, false, "spawn_failed", false, ["spawned", "spawned"]],
    ["skips an invalidated worker", 1, false, "execution_repo_invalidated", false, ["spawned"]],
    ["skips a capped worker", 1, false, null, true, ["spawned"]],
  ] as const)("%s", async (_label, n, userAdded, errorType, capped, statuses) => {
    const { db, pglite } = await createTestDatabase();
    const { port, settle, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;
    try {
      const connected = await connectedScaffold(db, port, settle);
      ws = connected.ws;
      const s = connected.scaffold;
      const worker = must(s.worker, "worker");
      const invalidated = errorType === "execution_repo_invalidated";
      const stoppedAt = new Date();
      await db
        .update(agents)
        .set({
          state: invalidated ? "errored" : "unknown",
          pid: null,
          intentionalStopAt: stoppedAt,
          stopReason: invalidated ? "execution_repo_invalidated" : "user_stop",
          stoppedAt,
          errorType,
        })
        .where(eq(agents.id, worker.id));
      if (userAdded) await db.delete(workflowRoles).where(eq(workflowRoles.roleId, s.workerRoleId));
      if (capped)
        await db.insert(events).values({
          id: ulid(),
          taskId: s.taskId,
          agentId: worker.id,
          eventType: "ContextLength",
          source: "system",
          payload: {
            type: "ContextLength",
            agentId: String(worker.id),
            tokensUsed: 0,
            tokensMax: 200000,
            compactions: 100,
          },
        });
      const before = await db.select().from(agents).where(eq(agents.taskId, s.taskId));
      const result = await mcpAddWorker(
        db,
        buildMcpSession(s, "coordinator", { requirePlanApproval: false }),
        { agent_id: "worker", n, assignments: Array.from({ length: n }, () => "work") },
      );
      expect(result.workers.map((w) => w.status)).toEqual(statuses);
      expect(result.workers[0]?.agent_id).not.toBe(worker.wireName);
      const after = await db.select().from(agents).where(eq(agents.taskId, s.taskId));
      expect(after.find((a) => a.id === worker.id)).toEqual(before.find((a) => a.id === worker.id));
      expect(after).toHaveLength(before.length + n);
    } finally {
      ws?.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects if caller is not a coordinator", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: true });
      const session = buildMcpSession(scaffold, "worker", { requirePlanApproval: false });
      await expect(
        mcpAddWorker(db, session, { agent_id: "worker", n: 1, assignments: ["a"] }),
      ).rejects.toThrow("coordinator only");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects n < 1", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: true });
      const session = buildMcpSession(scaffold, "coordinator", { requirePlanApproval: false });
      await expect(
        mcpAddWorker(db, session, { agent_id: "worker", n: 0, assignments: [] }),
      ).rejects.toThrow("n must be an integer between 1 and 8");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects n > 8", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: true });
      const session = buildMcpSession(scaffold, "coordinator", { requirePlanApproval: false });
      await expect(
        mcpAddWorker(db, session, {
          agent_id: "worker",
          n: 9,
          assignments: Array.from({ length: 9 }, () => "assign"),
        }),
      ).rejects.toThrow("n must be an integer between 1 and 8");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects assignments.length !== n", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: true });
      const session = buildMcpSession(scaffold, "coordinator", { requirePlanApproval: false });
      await expect(
        mcpAddWorker(db, session, { agent_id: "worker", n: 2, assignments: ["assign1"] }),
      ).rejects.toThrow("assignments must be an array with exactly n entries");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects an empty assignment", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: true });
      const session = buildMcpSession(scaffold, "coordinator", { requirePlanApproval: false });
      await expect(
        mcpAddWorker(db, session, { agent_id: "worker", n: 1, assignments: ["   "] }),
      ).rejects.toThrow("each assignment must be a non-empty string");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    ["an unknown wire name", "nonexistent", 'no agent "nonexistent" on this task'],
    ["the worker's role name", "dev", 'no agent "dev" on this task — valid agent_id values are'],
    ["the coordinator", "coordinator", "@coordinator is not a worker"],
  ])("rejects %s", async (_label, agentId, error) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: true });
      const session = buildMcpSession(scaffold, "coordinator", { requirePlanApproval: false });
      await expect(
        mcpAddWorker(db, session, { agent_id: agentId, n: 1, assignments: ["a"] }),
      ).rejects.toThrow(error);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("happy path: adds n=2 fresh workers with clean session (no forkFrom) and standard assignments", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;

    try {
      const accountId = ulid();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId,
      });

      const scaffold = await scaffoldTask(db, {
        withWorker: true,
        workerState: "working",
        withRuntime: { coordinatorRuntimeId: runtimeId, workerRuntimeId: runtimeId },
      });
      // Own the runtime by the task's own account so the unpinned
      // resolveTaskRuntime fallback (account-scoped) can select it.
      await db
        .update(runtimes)
        .set({ accountId: scaffold.accountId })
        .where(eq(runtimes.id, runtimeId));

      const mockRt = await connectMockRuntime(port, runtimeId, apiKey);
      ws = mockRt.ws;
      const { commands } = mockRt;

      await waitFor(
        async () => {
          const [rt] = await db
            .select({ status: runtimes.status })
            .from(runtimes)
            .where(eq(runtimes.id, runtimeId))
            .limit(1);
          return rt?.status === "connected" ? true : null;
        },
        { message: "runtime handshake not processed", timeout: 5000 },
      );

      await waitFor(
        () => (localReadySessions().some((s) => s.runtimeId === runtimeId) ? true : null),
        { message: "runtime snapshot not reconciled", timeout: 5000 },
      );
      const workerRoleId = scaffold.workerRoleId;
      const targetProjectId = ulid();
      await db.insert(projects).values({
        id: targetProjectId,
        accountId: scaffold.accountId,
        slug: "dynamic-advisory-target",
      });
      await attachFixtureRepository(
        db,
        { accountId: scaffold.accountId, projectId: targetProjectId },
        {
          repoUrl: "https://github.com/target/dynamic-advisory",
          defaultBranch: "target-main",
          forgeRepoId: "123",
        },
      );
      await seedProjectGitToken(db, {
        accountId: scaffold.accountId,
        projectId: targetProjectId,
        plaintext: "target-token",
      });
      await db.insert(projectLinks).values({
        id: ulid(),
        accountId: scaffold.accountId,
        sourceProjectId: scaffold.projectId,
        targetProjectId,
      });
      await db
        .update(roles)
        .set({ scopeProjectId: targetProjectId })
        .where(eq(roles.id, workerRoleId));
      const workflowOverride = { type: "claude" as const, model: "opus", effort: "high" };
      await db
        .update(workflows)
        .set({ agentOverrides: { [workerRoleId]: workflowOverride } })
        .where(eq(workflows.id, scaffold.workflowId));
      const session = buildMcpSession(scaffold, "coordinator", { requirePlanApproval: false });

      const workflowResult = await mcpAddWorker(db, session, {
        agent_id: "worker",
        n: 1,
        assignments: ["Fix the eslint error in foo.ts"],
      });
      const taskOverride = { type: "claude" as const, model: "sonnet" };
      await db
        .update(tasks)
        .set({ workerAgentOverrides: { [workerRoleId]: taskOverride } })
        .where(eq(tasks.id, scaffold.taskId));
      const taskResult = await mcpAddWorker(db, session, {
        agent_id: "worker",
        n: 1,
        assignments: ["Fix the eslint error in bar.ts"],
      });
      await runEffectSweep(db, { lane: "db", kinds: ["agent_spawn_request"] });
      await runEffectSweep(db, { lane: "runtime", runtimeId, kinds: ["runtime_spawn"] });
      const workers = [...workflowResult.workers, ...taskResult.workers];

      // ── Return value ──
      expect(workers).toHaveLength(2);
      expect(workers[0]?.agent_id).toBe("dev_2");
      expect(workers[1]?.agent_id).toBe("dev_3");
      expect(workers[0]?.status).toBe("spawned");
      expect(workers[1]?.status).toBe("spawned");
      expect(workers[0]?.error).toBeUndefined();
      expect(workers[1]?.error).toBeUndefined();

      // ── UI notified ──
      expect(publishMock).toHaveBeenCalled();
      const signalTags = publishMock.mock.calls.flatMap(([, args]) =>
        args.signals.map((s) => s.tag),
      );
      expect(signalTags).toContain("agentChanged");
      expect(signalTags).toContain("taskChanged");

      // ── New rows created with correct properties ──
      const roleAgents = (await db.select().from(agents).where(eq(agents.taskId, scaffold.taskId)))
        .filter((a) => a.roleId === workerRoleId)
        .sort((a, b) => a.instanceIndex - b.instanceIndex);
      // original pre-created worker (idx 1) + 2 new = 3
      expect(roleAgents.length).toBe(3);
      const w1 = must(roleAgents[1], "worker1");
      const w2 = must(roleAgents[2], "worker2");

      expect(w1.wireName).toBe("dev_2");
      expect(w2.wireName).toBe("dev_3");
      expect(w1.instanceIndex).toBe(2);
      expect(w2.instanceIndex).toBe(3);

      // Dynamic workers first use the workflow override; once a regular-task
      // override is present, it takes precedence for subsequent instances.
      const [devRole] = await db.select().from(roles).where(eq(roles.id, workerRoleId));
      expect(must(devRole, "devRole").agent).not.toEqual(workflowOverride);
      expect(w1.agentConfig).toEqual(workflowOverride);
      expect(w2.agentConfig).toEqual(taskOverride);

      // ── SpawnAgent commands carry NO forkFrom (clean spawn) ──
      const spawnCommands = commands.filter((c): c is SpawnAgentCommand => c.type === "SpawnAgent");
      const w1Cmd = must(
        spawnCommands.find((c) => c.agentId === String(w1.id)),
        "w1 spawn",
      );
      const w2Cmd = must(
        spawnCommands.find((c) => c.agentId === String(w2.id)),
        "w2 spawn",
      );
      expect(w1Cmd.forkFrom).toBeUndefined();
      expect(w2Cmd.forkFrom).toBeUndefined();
      // Only manager spawns receive the loop definition schema.
      expect(w1Cmd.files.map((file) => file.path.split("/").slice(1).join("/"))).toEqual([
        "wireframe/schema.json",
      ]);
      expect(w1Cmd.config).toMatchObject({ model: "opus", effort: "high" });
      expect(w2Cmd.config).toMatchObject({ model: "sonnet" });
      expect(w2Cmd.config.effort).toBeUndefined();
      for (const command of [w1Cmd, w2Cmd]) {
        expect(command.gitConfig).toMatchObject({
          authScheme:
            (await envelopeForProject(db, targetProjectId)) == null ? null : "github_token",
          repoUrl: "https://github.com/target/dynamic-advisory",
          gitToken: await envelopeForProject(db, targetProjectId),
          worktree: { type: "Detached", parentBranch: "target-main" },
        });
      }
      expect(w1.branchName).toBe("");
      expect(w2.branchName).toBe("");

      // ── Standard assignment: todo (kind assignment) + formatAssignmentLine payload ──
      const w1Todos = await db.select().from(todos).where(eq(todos.targetAgentId, w1.id));
      const w1Assignment = w1Todos.find((t) => t.kind === "assignment");
      expect(w1Assignment?.content).toBe("Fix the eslint error in foo.ts");

      const w1Inputs = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, w1.id));
      const w2Inputs = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, w2.id));
      expect(w1Inputs.length).toBeGreaterThan(0);
      expect(w2Inputs.length).toBeGreaterThan(0);
      expect(w1Inputs[0]?.payload).toMatch(/\[assignment #\d+\] from coordinator: /);
      expect(w1Inputs[0]?.payload).toContain("Fix the eslint error in foo.ts");
      expect(w1Inputs[0]?.payload).toMatch(
        /\[assignment #(\d+)\] from coordinator: [\s\S]* \(use `todos finish \1 --content TEXT`\)/,
      );
      // No spawn-specific preamble (unlike fork's "You have been forked from ...").
      expect(w1Inputs[0]?.payload).not.toContain("forked");
      expect(w2Inputs[0]?.payload).toContain("Fix the eslint error in bar.ts");

      // ── One durable spawn owner per worker, committed with the row ──
      const spawnRequests = (
        await db.select().from(taskEffects).where(eq(taskEffects.taskId, scaffold.taskId))
      ).filter((e) => e.effectKind === "agent_spawn_request");
      for (const worker of [w1, w2]) {
        const target = `${String(worker.id)}:${String(worker.executionGeneration)}`;
        expect(spawnRequests.filter((e) => e.target === target)).toHaveLength(1);
      }
    } finally {
      if (ws) ws.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects with McpToolError on unique-violation (concurrent add)", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;

    try {
      const accountId = ulid();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId,
      });

      const scaffold = await scaffoldTask(db, {
        withWorker: true,
        workerState: "working",
        withRuntime: { coordinatorRuntimeId: runtimeId, workerRuntimeId: runtimeId },
      });
      // Own the runtime by the task's own account so the unpinned
      // resolveTaskRuntime fallback (account-scoped) can select it.
      await db
        .update(runtimes)
        .set({ accountId: scaffold.accountId })
        .where(eq(runtimes.id, runtimeId));

      const mockRt = await connectMockRuntime(port, runtimeId, apiKey);
      ws = mockRt.ws;

      await waitFor(
        async () => {
          const [rt] = await db
            .select({ status: runtimes.status })
            .from(runtimes)
            .where(eq(runtimes.id, runtimeId))
            .limit(1);
          return rt?.status === "connected" ? true : null;
        },
        { message: "runtime handshake not processed", timeout: 5000 },
      );

      // Pre-insert a collider for "dev_3" with a low instanceIndex so it does NOT
      // raise the base. The tool allocates dev_2 (ok) then dev_3 (collision).
      await db.insert(agents).values({
        taskId: scaffold.taskId,
        roleId: scaffold.workerRoleId,
        state: "working",
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: "",
        branchName: "",
        wireName: "dev_3",
        instanceIndex: 1,
        sessionId: crypto.randomUUID(),
      });

      const session = buildMcpSession(scaffold, "coordinator", { requirePlanApproval: false });

      let error: Error | null = null;
      try {
        await mcpAddWorker(db, session, { agent_id: "worker", n: 2, assignments: ["a", "b"] });
      } catch (err) {
        error = err instanceof Error ? err : new Error(String(err));
      }

      expect(error).toBeInstanceOf(McpToolError);
      expect(error?.message).toContain("could not allocate worker names");
    } finally {
      if (ws) ws.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("reports a worker whose assignment hit a deadlock as failed and commits nothing for it", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;

    try {
      const accountId = ulid();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId,
      });

      const scaffold = await scaffoldTask(db, {
        withWorker: true,
        workerState: "working",
        withRuntime: { coordinatorRuntimeId: runtimeId, workerRuntimeId: runtimeId },
      });
      await db
        .update(runtimes)
        .set({ accountId: scaffold.accountId })
        .where(eq(runtimes.id, runtimeId));

      const mockRt = await connectMockRuntime(port, runtimeId, apiKey);
      ws = mockRt.ws;

      await waitFor(
        async () => {
          const [rt] = await db
            .select({ status: runtimes.status })
            .from(runtimes)
            .where(eq(runtimes.id, runtimeId))
            .limit(1);
          return rt?.status === "connected" ? true : null;
        },
        { message: "runtime handshake not processed", timeout: 5000 },
      );

      // The second assignment dies the way production did: drizzle's wrapper
      // carries only the SQL, the Postgres cause lives on `cause`.
      const todoCreate = await import("@/server/engine/todo-create");
      const originalAssign = todoCreate.mcpAssign;
      let assignCount = 0;
      vi.spyOn(todoCreate, "mcpAssign").mockImplementation(async (...args) => {
        assignCount++;
        if (assignCount === 2) {
          const pgCause = Object.assign(new Error("deadlock detected"), {
            code: "40P01",
            severity: "ERROR",
            detail: "Process 11 waits for ShareLock on transaction 22; blocked by process 33.",
          });
          throw new Error('Failed query: select "id" from "runtimes" where ... for update', {
            cause: pgCause,
          });
        }
        return originalAssign(...args);
      });

      const session = buildMcpSession(scaffold, "coordinator", { requirePlanApproval: false });

      const result = await mcpAddWorker(db, session, {
        agent_id: "worker",
        n: 2,
        assignments: ["assign1", "assign2"],
      });

      expect(result.workers.map((w) => w.status)).toEqual(["spawned", "failed"]);
      const failed = must(
        result.workers.find((w) => w.status === "failed"),
        "failed worker",
      );
      expect(failed.error).toBe("Internal server error");
      expect(JSON.stringify(result.workers)).not.toContain("Failed query");
      expect(JSON.stringify(result.workers)).not.toContain("40P01");
      expect(result.failure?.message).toBe(`1 worker(s) failed: ${failed.agent_id}`);
      expect(result.failure?.error.cause).toMatchObject({ code: "40P01" });

      const spawned = must(
        result.workers.find((w) => w.status === "spawned"),
        "spawned worker",
      );
      expect(spawned.error).toBeUndefined();

      // The failed worker's savepoint rolled back: no row, so no todo, input or
      // spawn owner can reference it. The spawned worker keeps all four.
      const taskAgents = await db.select().from(agents).where(eq(agents.taskId, scaffold.taskId));
      expect(taskAgents.find((a) => a.wireName === failed.agent_id)).toBeUndefined();
      const spawnedRow = must(
        taskAgents.find((a) => a.wireName === spawned.agent_id),
        "spawned row",
      );
      const spawnRequests = (
        await db.select().from(taskEffects).where(eq(taskEffects.taskId, scaffold.taskId))
      ).filter((e) => e.effectKind === "agent_spawn_request");
      expect(spawnRequests.map((e) => e.target)).toEqual([
        `${String(spawnedRow.id)}:${String(spawnedRow.executionGeneration)}`,
      ]);
      const taskTodos = await db.select().from(todos).where(eq(todos.taskId, scaffold.taskId));
      expect(taskTodos.filter((t) => t.kind === "assignment").map((t) => t.targetAgentId)).toEqual([
        spawnedRow.id,
      ]);
      const inputs = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, scaffold.taskId));
      expect(new Set(inputs.map((i) => i.targetAgentId))).toEqual(new Set([spawnedRow.id]));
    } finally {
      vi.restoreAllMocks();
      if (ws) ws.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses every worker on a closed task and commits no row", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, settle, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;
    try {
      const connected = await connectedScaffold(db, port, settle, { taskStatus: "completed" });
      ws = connected.ws;
      const { scaffold } = connected;
      const session = buildMcpSession(scaffold, "coordinator", { requirePlanApproval: false });
      const before = await db.select().from(agents).where(eq(agents.taskId, scaffold.taskId));

      const result = await mcpAddWorker(db, session, {
        agent_id: "worker",
        n: 1,
        assignments: ["a"],
      });

      expect(result.workers).toEqual([
        {
          agent_id: "dev",
          status: "failed",
          error: "task phase does not permit spawning a worker",
        },
      ]);
      expect(result.failure?.message).toBe("1 worker(s) failed: dev");
      const after = await db.select().from(agents).where(eq(agents.taskId, scaffold.taskId));
      expect(after.map((a) => a.id)).toEqual(before.map((a) => a.id));
      const effects = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.taskId, scaffold.taskId));
      expect(effects.filter((e) => e.effectKind === "agent_spawn_request")).toEqual([]);
    } finally {
      if (ws) ws.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses validator workers in every assess mode for runtime and client MCP calls", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, settle, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;
    try {
      const connected = await connectedScaffold(db, port, settle, { taskStatus: "review" });
      ws = connected.ws;
      const { scaffold } = connected;
      await db.update(roles).set({ isValidator: true }).where(eq(roles.id, scaffold.workerRoleId));
      for (const [assessMode, source] of [
        ["deliverable", "runtime"],
        ["dormant", "client_mcp"],
      ] as const) {
        await db
          .update(taskStates)
          .set({ assessMode })
          .where(eq(taskStates.taskId, scaffold.taskId));
        const session = buildMcpSession(scaffold, "coordinator", {
          requirePlanApproval: false,
          source,
        });
        await expect(
          mcpAddWorker(db, session, {
            agent_id: "worker",
            n: 1,
            assignments: ["a"],
          }),
        ).rejects.toThrow("@worker is not a worker; workers add takes a worker's wire name");
      }
      const rows = await db.select().from(agents).where(eq(agents.taskId, scaffold.taskId));
      expect(rows.find((a) => a.wireName === "dev_2")).toBeUndefined();
    } finally {
      if (ws) ws.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a client MCP add on a task without lifecycle state", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, settle, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;
    try {
      const connected = await connectedScaffold(db, port, settle);
      ws = connected.ws;
      const { scaffold } = connected;
      await db.delete(taskStates).where(eq(taskStates.taskId, scaffold.taskId));
      const session = buildMcpSession(scaffold, "coordinator", {
        requirePlanApproval: false,
        source: "client_mcp",
      });

      const result = await mcpAddWorker(db, session, {
        agent_id: "worker",
        n: 1,
        assignments: ["a"],
      });

      expect(result.workers[0]).toMatchObject({
        status: "failed",
        error: "task phase does not permit spawning a worker",
      });
      const rows = await db.select().from(agents).where(eq(agents.taskId, scaffold.taskId));
      expect(rows.find((a) => a.wireName === "dev_2")).toBeUndefined();
    } finally {
      if (ws) ws.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });
});
