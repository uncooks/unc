import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { pauseTaskExecution, resumeTaskExecution } from "@/server/engine/task-pause";
import { completeForkContext } from "@/server/runtime/fork-context-waiter";
import { taskAgentResumeOwners, taskPauseForkCancellations } from "@/server/db/schema";
import { retireAgent } from "@/server/engine/agent-retire";
import { appendDreamLifecycle, restDreamAgents } from "../helpers/idle-dream-wake";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { ensureQueuedInputOwner } from "@/server/engine/spawn-repair";
import { sweepOwnerlessPendingInputs } from "@/server/engine/pending-input-outbox";
import { dreamWakeBlocksDelivery, hasPendingForkTarget } from "@/server/engine/dream-wake";
import { wakeRuntimeSlotWaiters } from "@/server/task-state/runtime-slot-wake";
import * as forkLifecycle from "@/server/engine/lifecycle";
import { flushBackgroundWork } from "@/server/engine/background";
import { runtimeStateStreamCursors } from "@/server/db/schema";
import {
  createForkSpawnReissueJob,
  createForkSlotAdmissionJob,
} from "@/server/engine/fork-spawn-reissue";
import { executeDueWorkItem } from "@/server/scheduler/due-work";
import { getForgeTokenMinter } from "@/server/git/forge-token-minter";
import { GITHUB_APP_OPERATION_PERMISSIONS } from "@/server/git/github-app/operation-permissions";
import { RuntimeGitProvider } from "@/server/git/provider";
import type { RawData } from "ws";
import { projectGitEnvelope as envelopeForProject } from "../helpers/secrets";
import { seedProjectGitToken } from "../helpers/secrets";
import {
  signalEnvelope,
  activeAgentsSignal,
  TEST_STREAM_EPOCH,
  TEST_CONNECTION_ID,
} from "../helpers/runtime-signal";
/**
 * Tests for fork_agent coordinator MCP tool.
 *
 * Covers:
 * - Rejection cases: source not found, source not idle, no sessionId, coordinator roles
 * - Invalid inputs: n out of range, assignments mismatch
 * - Happy path: n=2 fork creates correct agent rows, sessionIds, wirenames, spawns runtime commands
 * - Assignment delivery: fork receives fork-note + assignment as first PTY input
 * - Return values: correct wire IDs
 */

import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import { recomputeTaskEntityFields } from "@/server/task-state/entity-recompute";
import {
  TASK_ENTITY_FIELDS,
  TASK_ENTITY_INTERNAL_FIELDS,
} from "@/server/task-state/entity-dependencies";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { ulid } from "ulid";
import { z } from "zod";
import WebSocket from "../helpers/runtime-test-websocket";
import {
  agentDataRemovals,
  accountIntegrations,
  accountIntegrationProjects,
  forkSpawnAttempts,
  pendingAgentInputs,
  projectLinks,
  projects,
  runtimes,
  roles,
  secrets,
  taskEffects,
  todos,
} from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
import { FORK_SETUP_FAILED_STOP_REASON } from "@/server/db/lifecycle";
import { LIVE_AGENT_STATES } from "@/server/task-state/runtime-capacity";

import {
  dispatchDeferredForkBatch,
  mcpForkAgent,
  preCreateWorkflowAgents,
} from "@/server/engine/plan";
import {
  claimForkAgentSpawn,
  dispatchForkAgentSpawn,
  respawnAgent,
  settleForkAgentSpawn,
} from "@/server/engine/lifecycle";
const REMOTE_NO_CREDENTIAL_MESSAGE =
  "No eligible credential. Check repository coverage in Integrations.";
import { REPO_NOT_READY } from "@/server/engine/agent-execution-repo";
import { SessionSupersededError } from "@/server/runtime/session-authority";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import {
  attachFixtureRepository,
  buildMcpSession,
  scaffoldTask,
  type ScaffoldOpts,
} from "../helpers/fixtures";
import {
  FIXTURE_GIT_ROUTE,
  seedVerifiedGitTaskAgents,
  verifiedGitExecution,
} from "../helpers/verified-git-execution";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import { must, waitFor } from "../helpers/assert";
import {
  RUNTIME_PROTOCOL_VERSION,
  controlPlaneToRuntimeMessageSchema,
} from "@/server/runtime/protocol";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { agents, events } from "@/server/db/schema";
import { McpToolError, dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { publishCommittedTaskMutationWithoutPreImage } from "@/server/engine/user-signals";
import { checkedSpyOn } from "../helpers/runtime-command-mocks";

// Spy on the user-signal fan-out so we can assert forking notifies the UI.
vi.mock("@/server/engine/user-signals", { spy: true });
const publishMock = vi.mocked(publishCommittedTaskMutationWithoutPreImage);

afterEach(() => {
  vi.restoreAllMocks();
});

type RuntimeCommand = z.infer<typeof controlPlaneToRuntimeMessageSchema>["command"];
type SpawnAgentCommand = Extract<RuntimeCommand, { type: "SpawnAgent" }>;

async function scaffoldForkTask(db: AppDb, opts: ScaffoldOpts) {
  const fixture = await scaffoldTask(db, opts);
  await seedVerifiedGitTaskAgents(db, fixture);
  return fixture;
}

beforeEach(() => {
  process.env.VITEST = "true";
  resetRuntimeConnectionsForTests();
  publishMock.mockClear();
  publishMock.mockResolvedValue(undefined);
  // The fake supervisor handles the real spawn/capture protocol, not forge reads.
  vi.spyOn(RuntimeGitProvider.prototype, "probe").mockImplementation(function (
    this: RuntimeGitProvider,
  ) {
    const { repoUrl } = this.repository;
    if (repoUrl === FIXTURE_GIT_ROUTE.repoUrl)
      return Promise.resolve({
        gitProvider: "github",
        defaultBranch: "main",
        repoId: FIXTURE_GIT_ROUTE.verifiedOwner.repositoryId,
      });
    if (repoUrl === "https://github.com/target/fork-advisory")
      return Promise.resolve({
        gitProvider: "github",
        defaultBranch: "target-main",
        repoId: "124",
      });
    throw new Error("Unexpected repository in fork fixture");
  });
});

function wsRawToUtf8(raw: RawData): string {
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
}

/**
 * Runs before the mock runtime reports a fork's context capture. Returning an
 * error string reports `ForkContextFailed` instead of `ForkContextCaptured`.
 */
type ForkCaptureHook = (command: SpawnAgentCommand) => Promise<string | null>;

/**
 * Opt-in runtime fidelity for ordering tests. `holdSpawnAck` returns gates for
 * one SpawnAgent: the mock reports its fork capture once `capture` resolves and
 * ACKs it once `ack` resolves, capture first as the runtime does. With
 * `liveAgentIds`, SendInput for any other agent whose SpawnAgent it has not
 * ACKed is refused as `unknown agent: <id>`. `reportSpawned` needs an
 * admitted state stream (an `ActiveAgents` snapshot).
 */
interface MockRuntimeOptions {
  holdSpawnAck?: (
    command: SpawnAgentCommand,
  ) => { capture: Promise<undefined>; ack: Promise<undefined> } | null;
  liveAgentIds?: ReadonlySet<string>;
}

/** Connect a mock runtime WS client that auto-acks commands and captures them. */
async function connectMockRuntime(
  port: number,
  runtimeId: string,
  apiKey: string,
  onForkCapture?: ForkCaptureHook,
  options: MockRuntimeOptions = {},
): Promise<{
  ws: WebSocket;
  commands: RuntimeCommand[];
  rejectedInputs: string[];
  reportSpawned: (command: SpawnAgentCommand) => void;
}> {
  const commands: RuntimeCommand[] = [];
  const rejectedInputs: string[] = [];
  const ackedSpawns = new Set<string>();
  let stateSequence = 0;
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => {
      resolve();
    });
    ws.once("error", reject);
  });
  const ack = (commandId: string, error?: string) => {
    ws.send(
      JSON.stringify({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId,
        accepted: error === undefined,
        ...(error === undefined ? {} : { error }),
      }),
    );
  };
  ws.on("message", (raw) => {
    const text = wsRawToUtf8(raw);
    const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(text));
    if (parsed.success) {
      commands.push(parsed.data.command);
      const command = parsed.data.command;
      const { commandId } = parsed.data;
      const held = command.type === "SpawnAgent" ? options.holdSpawnAck?.(command) : null;
      if (command.type === "SpawnAgent" && held) {
        void (async () => {
          await held.capture;
          if (command.forkFrom)
            ws.send(
              JSON.stringify(
                signalEnvelope({
                  type: "ForkContextCaptured",
                  agentId: command.agentId,
                  attemptId: command.forkFrom.attemptId,
                }),
              ),
            );
          await held.ack;
          ackedSpawns.add(command.agentId);
          ack(commandId);
        })();
        return;
      }
      if (command.type === "SpawnAgent") ackedSpawns.add(command.agentId);
      if (
        command.type === "SendInput" &&
        options.liveAgentIds !== undefined &&
        !options.liveAgentIds.has(command.agentId) &&
        !ackedSpawns.has(command.agentId)
      ) {
        rejectedInputs.push(command.agentId);
        ack(commandId, `unknown agent: ${command.agentId}`);
        return;
      }
      ack(commandId);
      if (command.type === "SpawnAgent" && command.forkFrom) {
        const { attemptId } = command.forkFrom;
        void (async () => {
          const error = onForkCapture ? await onForkCapture(command) : null;
          ws.send(
            JSON.stringify(
              signalEnvelope(
                error === null
                  ? { type: "ForkContextCaptured", agentId: command.agentId, attemptId }
                  : { type: "ForkContextFailed", agentId: command.agentId, attemptId, error },
              ),
            ),
          );
        })();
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
        capabilities: [],
        availableAdapters: [
          {
            id: "claude",
            name: "Claude",
            models: [
              { efforts: [], id: "sonnet" },
              { id: "opus", efforts: ["high"] },
            ],
          },
          { id: "codex", name: "Codex", models: [{ efforts: [], id: "gpt-5.5" }] },
          {
            id: "opencode",
            name: "OpenCode",
            models: [{ efforts: [], id: "anthropic/claude-sonnet" }],
          },
        ],
      }),
    ),
  );
  const reportSpawned = (command: SpawnAgentCommand) => {
    stateSequence += 1;
    ws.send(
      JSON.stringify(
        signalEnvelope({
          type: "AgentSpawned",
          agentId: command.agentId,
          pid: 4242 + stateSequence,
          executionGeneration: command.executionGeneration,
          spawnIncarnationId: command.spawnIncarnationId,
          streamEpoch: TEST_STREAM_EPOCH,
          stateSequence,
        }),
      ),
    );
  };
  return { ws, commands, rejectedInputs, reportSpawned };
}

describe("fork_agent coordinator tool", () => {
  it("rejects if source agent not found", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: true });

      const session = buildMcpSession(scaffold, "coordinator", { requirePlanApproval: false });

      await expect(
        mcpForkAgent(db, session, {
          source_agent_id: "nonexistent_agent",
          n: 2,
          assignments: ["assign1", "assign2"],
        }),
      ).rejects.toThrow(
        /no agent "nonexistent_agent" on this task — valid source_agent_id values are: coordinator, worker/,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["working", "dreaming"] as const)("rejects a %s source", async (workerState) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: true, workerState });

      const session = buildMcpSession(scaffold, "coordinator", { requirePlanApproval: false });

      await expect(
        mcpForkAgent(db, session, {
          source_agent_id: must(scaffold.worker, "worker").wireName,
          n: 2,
          assignments: ["assign1", "assign2"],
        }),
      ).rejects.toThrow("source agent must be idle to fork");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects if source agent has no sessionId", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: true, workerState: "idle" });

      // Ensure worker has no sessionId
      const workerId = must(scaffold.worker, "worker").id;
      await db
        .update(agents)
        .set({ sessionId: null, sessionProvisional: false })
        .where(eq(agents.id, workerId));

      const session = buildMcpSession(scaffold, "coordinator", { requirePlanApproval: false });

      await expect(
        mcpForkAgent(db, session, {
          source_agent_id: must(scaffold.worker, "worker").wireName,
          n: 2,
          assignments: ["assign1", "assign2"],
        }),
      ).rejects.toThrow("source agent has no sessionId");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects if the source session is provisional", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: true, workerState: "idle" });
      const worker = must(scaffold.worker, "worker");
      const session = buildMcpSession(scaffold, "coordinator", {
        requirePlanApproval: false,
      });
      await db
        .update(agents)
        .set({ sessionId: crypto.randomUUID(), sessionProvisional: true })
        .where(eq(agents.id, worker.id));

      await expect(
        mcpForkAgent(db, session, {
          source_agent_id: worker.wireName,
          n: 1,
          assignments: ["candidate must not fork"],
        }),
      ).rejects.toThrow(/not resumable yet/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not copy a pending parked checkout into a fork", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: true, workerState: "idle" });
      const worker = must(scaffold.worker, "worker");
      const git = verifiedGitExecution(scaffold.projectId);
      await db
        .update(agents)
        .set({
          sessionId: crypto.randomUUID(),
          sessionProvisional: false,
          executionRepo: {
            ...git.executionRepo,
            legacyPark: {
              runtimeId: "runtime",
              frozenRepoUrl: git.executionRepo.repoUrl,
              executionGeneration: 0,
              spawnIncarnationId: crypto.randomUUID(),
              worktreePath: "/repos/worktrees/repo/" + worker.id,
              localBranch: { branch: "feature" },
              publishedHeads: [],
            },
          },
        })
        .where(eq(agents.id, worker.id));
      const session = buildMcpSession(scaffold, "coordinator", { requirePlanApproval: false });
      await expect(
        mcpForkAgent(db, session, {
          source_agent_id: worker.wireName,
          n: 1,
          assignments: ["new fork"],
        }),
      ).rejects.toThrow("source checkout must finish resuming");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects if source is coordinator agent", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });

      // Ensure coordinator has sessionId
      const coordId = scaffold.coordinator.id;
      await db.update(agents).set({ sessionId: crypto.randomUUID() }).where(eq(agents.id, coordId));

      const session = buildMcpSession(scaffold, "coordinator", { requirePlanApproval: false });

      await expect(
        mcpForkAgent(db, session, {
          source_agent_id: scaffold.coordinator.wireName,
          n: 2,
          assignments: ["assign1", "assign2"],
        }),
      ).rejects.toThrow("cannot fork coordinator agent");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects n < 1", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: true, workerState: "idle" });

      const session = buildMcpSession(scaffold, "coordinator", { requirePlanApproval: false });

      await expect(
        mcpForkAgent(db, session, {
          source_agent_id: must(scaffold.worker, "worker").wireName,
          n: 0,
          assignments: [],
        }),
      ).rejects.toThrow("n must be an integer between 1 and 8");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects n > 8", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: true, workerState: "idle" });

      const session = buildMcpSession(scaffold, "coordinator", { requirePlanApproval: false });

      await expect(
        mcpForkAgent(db, session, {
          source_agent_id: must(scaffold.worker, "worker").wireName,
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
      const scaffold = await scaffoldTask(db, { withWorker: true, workerState: "idle" });

      const session = buildMcpSession(scaffold, "coordinator", { requirePlanApproval: false });

      await expect(
        mcpForkAgent(db, session, {
          source_agent_id: must(scaffold.worker, "worker").wireName,
          n: 2,
          assignments: ["assign1"], // Only 1 assignment instead of 2
        }),
      ).rejects.toThrow("assignments must be an array with exactly n entries");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("happy path: forks n=2 with correct DB rows, sessionIds, wirenames", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;

    try {
      // Create runtime and task
      const accountId = ulid();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId,
      });

      const scaffold = await scaffoldForkTask(db, {
        withWorker: true,
        workerState: "idle",
        withRuntime: { coordinatorRuntimeId: runtimeId, workerRuntimeId: runtimeId },
      });
      // Own the runtime by the task's own account so the unpinned
      // resolveTaskRuntime fallback (account-scoped) can select it.
      await db
        .update(runtimes)
        .set({ accountId: scaffold.accountId })
        .where(eq(runtimes.id, runtimeId));

      // Connect mock runtime
      const mockRt = await connectMockRuntime(port, runtimeId, apiKey);
      ws = mockRt.ws;
      const { commands } = mockRt;

      // Wait for handshake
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

      // Set up source worker with sessionId
      const sourceSessionId = crypto.randomUUID();
      const originalWorker = must(scaffold.worker, "worker");
      const targetProjectId = ulid();
      await db.insert(projects).values({
        id: targetProjectId,
        accountId: scaffold.accountId,
        slug: "fork-advisory-target",
      });
      await attachFixtureRepository(
        db,
        { accountId: scaffold.accountId, projectId: targetProjectId },
        {
          repoUrl: "https://github.com/target/fork-advisory",
          defaultBranch: "target-main",
          forgeRepoId: "124",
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
        .where(eq(roles.id, scaffold.workerRoleId));
      // Exercise the real birth path: the immutable execution snapshot belongs
      // to the agent instance and is captured when the workflow agent is made.
      await db
        .update(agents)
        .set({ lastLifecycleEventId: null })
        .where(eq(agents.id, originalWorker.id));
      await db.delete(events).where(eq(events.agentId, originalWorker.id));
      await db.delete(agents).where(eq(agents.id, originalWorker.id));
      await preCreateWorkflowAgents(db, scaffold.taskId);
      const [createdWorker] = await db
        .select()
        .from(agents)
        .where(eq(agents.roleId, scaffold.workerRoleId));
      const workerId = must(createdWorker, "pre-created scoped worker").id;
      await db
        .update(agents)
        .set({
          sessionId: sourceSessionId,
          runtimeId,
          pid: 12345,
          state: "idle",
          agentConfig: { type: "claude", model: "opus", effort: "high" },
        })
        .where(eq(agents.id, workerId));

      // Get source details
      const [source] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(source).toBeTruthy();
      const src = must(source, "source");

      const session = buildMcpSession(scaffold, "coordinator", { requirePlanApproval: false });

      // Fork with n=2
      const result = await mcpForkAgent(db, session, {
        source_agent_id: must(createdWorker, "worker").wireName,
        n: 2,
        assignments: ["Handle feature A in file B.ts", "Add unit tests for feature A"],
      });
      // Assignment ACKs settle outside the delivery pass.
      await flushBackgroundWork();

      // ── ASSERTION 1: Return value ──
      expect(result.forks).toHaveLength(2);
      expect(result.forks[0]?.agent_id).toBeTruthy();
      expect(result.forks[1]?.agent_id).toBeTruthy();
      expect(result.forks[0]?.agent_id).not.toBe(result.forks[1]?.agent_id);
      expect(result.forks[0]?.status).toBe("spawned");
      expect(result.forks[1]?.status).toBe("spawned");
      expect(result.forks[0]?.error).toBeUndefined();
      expect(result.forks[1]?.error).toBeUndefined();

      // ── ASSERTION 1b: UI notified that agents/task changed ──
      expect(publishMock).toHaveBeenCalled();
      const signalTags = publishMock.mock.calls.flatMap(([, args]) =>
        args.signals.map((s) => s.tag),
      );
      expect(signalTags).toContain("agentChanged");
      expect(signalTags).toContain("taskChanged");

      // ── ASSERTION 2: Agent rows created with correct properties ──
      const allAgents = await db.select().from(agents).where(eq(agents.taskId, scaffold.taskId));
      const workerRoleAgents = allAgents
        .filter((a) => a.roleId === src.roleId)
        .sort((a, b) => a.instanceIndex - b.instanceIndex);

      // Should have original worker + 2 forks = 3 total
      expect(workerRoleAgents.length).toBe(3);

      expect(workerRoleAgents[1]).toBeTruthy();
      expect(workerRoleAgents[2]).toBeTruthy();
      const f1 = must(workerRoleAgents[1], "fork1");
      const f2 = must(workerRoleAgents[2], "fork2");

      // Assert roleId matches source
      expect(f1.roleId).toBe(src.roleId);
      expect(f2.roleId).toBe(src.roleId);

      // Assert agentConfig deep-equals source
      expect(f1.agentConfig).toEqual(src.agentConfig);
      expect(f2.agentConfig).toEqual(src.agentConfig);

      // ── ASSERTION 3: wireName and instanceIndex correct ──
      // Calculate base: max instanceIndex among source's role before fork (should be 1)
      const base = src.instanceIndex;
      expect(base).toBe(1); // source is instanceIndex 1

      // wireName should be ${roleSlug}_{base+1} and ${roleSlug}_{base+2}
      // roleSlug for "dev" role is "dev"
      expect(f1.instanceIndex).toBe(base + 1);
      expect(f2.instanceIndex).toBe(base + 2);
      expect(f1.wireName).toBe("dev_2");
      expect(f2.wireName).toBe("dev_3");

      // ── ASSERTION 4: Distinct sessionIds ──
      expect(f1.sessionId).toBeTruthy();
      expect(f2.sessionId).toBeTruthy();
      expect(f1.sessionId).not.toBe(sourceSessionId);
      expect(f2.sessionId).not.toBe(sourceSessionId);
      expect(f1.sessionId).not.toBe(f2.sessionId);

      // ── ASSERTION 5: SpawnAgent commands with forkFrom ──
      const spawnCommands = commands.filter((c): c is SpawnAgentCommand => c.type === "SpawnAgent");
      expect(spawnCommands.length).toBeGreaterThanOrEqual(2);

      // Find the fork SpawnAgent commands
      const fork1Cmd = must(
        spawnCommands.find((c) => c.agentId === String(f1.id)),
        "fork1 spawn command",
      );
      const fork2Cmd = must(
        spawnCommands.find((c) => c.agentId === String(f2.id)),
        "fork2 spawn command",
      );

      // Assert forkFrom structure
      expect(fork1Cmd.forkFrom?.sessionId).toBe(sourceSessionId);
      expect(fork1Cmd.forkFrom?.agentId).toBe(String(src.id));
      expect(fork2Cmd.forkFrom?.sessionId).toBe(sourceSessionId);
      expect(fork2Cmd.forkFrom?.agentId).toBe(String(src.id));

      // Assert fork's OWN sessionId is the fresh UUID
      expect(fork1Cmd.sessionId).toBe(f1.sessionId);
      expect(fork2Cmd.sessionId).toBe(f2.sessionId);
      expect(fork1Cmd.sessionId).not.toBe(sourceSessionId);
      expect(fork2Cmd.sessionId).not.toBe(sourceSessionId);
      expect(fork1Cmd.config).toMatchObject({ model: "opus", effort: "high" });
      expect(fork2Cmd.config).toMatchObject({ model: "opus", effort: "high" });
      for (const command of [fork1Cmd, fork2Cmd]) {
        expect(command.gitConfig).toMatchObject({
          authScheme:
            (await envelopeForProject(db, targetProjectId)) == null ? null : "github_token",
          repoUrl: "https://github.com/target/fork-advisory",
          gitToken: await envelopeForProject(db, targetProjectId),
          worktree: { type: "Detached", parentBranch: "target-main" },
        });
      }
      expect(f1.branchName).toBe("");
      expect(f2.branchName).toBe("");

      // ── ASSERTION 6: Assignment delivery ──
      const fork1Inputs = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, f1.id));

      const fork2Inputs = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, f2.id));

      expect(fork1Inputs.length).toBeGreaterThan(0);
      expect(fork2Inputs.length).toBeGreaterThan(0);
      // The runtime fixture never emits AgentSpawned: ACK evidence alone holds
      // the assignment until the fork's process is committed.
      for (const fork of [f1, f2]) {
        expect(fork).toMatchObject({
          pid: null,
          runtimeSpawnAcceptedIncarnationId: fork.turnIncarnationId,
        });
        expect(
          commands.some(
            (command) => command.type === "SendInput" && command.agentId === String(fork.id),
          ),
        ).toBe(false);
      }
      expect(fork1Inputs[0]?.dispatchClaimedAt).toBeNull();
      expect(fork2Inputs[0]?.dispatchClaimedAt).toBeNull();

      // Check fork-note prefix and assignment content
      const fork1Payload = fork1Inputs[0]?.payload;
      const fork2Payload = fork2Inputs[0]?.payload;

      expect(fork1Payload).toContain("You have been forked from");
      expect(fork1Payload).toContain(src.wireName);
      expect(fork1Payload).toContain("Handle feature A in file B.ts");

      expect(fork2Payload).toContain("You have been forked from");
      expect(fork2Payload).toContain(src.wireName);
      expect(fork2Payload).toContain("Add unit tests for feature A");

      // Ensure they are NOT the standard buildTaskAssignment() output
      // (which would contain task title, workflow info, etc.)
      expect(fork1Payload).not.toContain("workflow");
      expect(fork1Payload).not.toContain("colleague");
      expect(fork2Payload).not.toContain("workflow");
      expect(fork2Payload).not.toContain("colleague");

      // Payload carries the standard assignment line: todo number +
      // `todos finish` instruction (same contract as a regular assignment).
      expect(fork1Payload).toMatch(/\[assignment #\d+\] from coordinator: /);
      expect(fork1Payload).toMatch(
        /\[assignment #(\d+)\] from coordinator: [\s\S]* \(use `todos finish \1 --content TEXT`\)/,
      );
      expect(fork2Payload).toMatch(/\[assignment #\d+\] from coordinator: /);
      expect(fork2Payload).toMatch(
        /\[assignment #(\d+)\] from coordinator: [\s\S]* \(use `todos finish \1 --content TEXT`\)/,
      );

      // ── ASSERTION 7: Each fork has its OWN assignment todo (kind=assignment,
      // created by the coordinator, targeting the fork) — identical to a
      // regular `assign`, so the fork can finish_assignment. ──
      const fork1Todos = await db.select().from(todos).where(eq(todos.targetAgentId, f1.id));
      const fork2Todos = await db.select().from(todos).where(eq(todos.targetAgentId, f2.id));

      const fork1Assignment = fork1Todos.find((t) => t.kind === "assignment");
      const fork2Assignment = fork2Todos.find((t) => t.kind === "assignment");

      expect(fork1Assignment).toBeTruthy();
      expect(fork1Assignment?.content).toBe("Handle feature A in file B.ts");
      expect(fork1Assignment?.createdByAgentId).toBe(session.agentId);
      expect(fork1Assignment?.targetType).toBe("agent");
      expect(fork1Assignment?.completed).toBe(false);

      expect(fork2Assignment).toBeTruthy();
      expect(fork2Assignment?.content).toBe("Add unit tests for feature A");
      expect(fork2Assignment?.createdByAgentId).toBe(session.agentId);
      expect(fork2Assignment?.targetType).toBe("agent");
      expect(fork2Assignment?.completed).toBe(false);
    } finally {
      if (ws) ws.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it.each([null, "user_stop", "retired"])(
    "source_assignment revalidates a live source after capture: %s",
    async (stopReason) => {
      const { db, pglite } = await createTestDatabase();
      const { port, close } = await startRuntimeWsTestServer();
      let ws: WebSocket | undefined;

      try {
        const accountId = ulid();
        const { runtimeId, apiKey } = await createTestRuntime(db, {
          accountId,
        });

        const scaffold = await scaffoldForkTask(db, {
          withWorker: true,
          workerState: "idle",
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

        const workerId = must(scaffold.worker, "worker").id;
        await db
          .update(agents)
          .set({
            pid: 1234,
            sessionId: crypto.randomUUID(),
            turnIncarnationId: crypto.randomUUID(),
          })
          .where(eq(agents.id, workerId));
        const [source] = await db.select().from(agents).where(eq(agents.id, workerId));
        const src = must(source, "source");

        const session = buildMcpSession(scaffold, "coordinator", { requirePlanApproval: false });

        if (stopReason !== null) {
          const settle = forkLifecycle.settleForkAgentSpawn;
          vi.spyOn(forkLifecycle, "settleForkAgentSpawn").mockImplementationOnce(
            async (...args) => {
              const result = await settle(...args);
              await db
                .update(agents)
                .set({ intentionalStopAt: new Date(), stopReason, state: "unknown", pid: null })
                .where(eq(agents.id, src.id));
              return result;
            },
          );
        }
        const result = await mcpForkAgent(db, session, {
          source_agent_id: src.wireName,
          n: 1,
          assignments: ["Fork slice B"],
          source_assignment: "Source slice A — keep this one",
        });
        // Assignment ACKs settle outside the delivery pass.
        await flushBackgroundWork();

        expect(result.forks).toHaveLength(1);
        expect(result.forks[0]?.status).toBe("spawned");

        if (stopReason !== null) {
          expect(result.source_assignment_error).toBe(
            `${src.wireName} was stopped during the fork`,
          );
          expect(await db.select().from(todos).where(eq(todos.targetAgentId, src.id))).toHaveLength(
            0,
          );
          const [stopped] = await db.select().from(agents).where(eq(agents.id, src.id));
          expect(stopped).toMatchObject({ stopReason, pid: null, state: "unknown" });
          expect(stopped?.intentionalStopAt).not.toBeNull();
          return;
        }
        // The source gets a proper assignment todo with the source_assignment text.
        const sourceTodos = await db.select().from(todos).where(eq(todos.targetAgentId, src.id));
        const assignmentTodo = sourceTodos.find(
          (t) => t.kind === "assignment" && t.content.includes("Source slice A — keep this one"),
        );
        expect(assignmentTodo).toBeTruthy();

        // The source is idle on a connected runtime, so the assignment is delivered
        // immediately as a SendInput (not queued) — and crucially it is sent AFTER
        // the fork's SpawnAgent so the runtime snapshots the source JSONL first.
        const sourceSendInputIdx = commands.findIndex(
          (c) =>
            c.type === "SendInput" &&
            c.agentId === String(src.id) &&
            c.text.includes("Source slice A — keep this one"),
        );
        expect(sourceSendInputIdx).toBeGreaterThanOrEqual(0);

        const lastForkSpawnIdx = commands.reduce(
          (acc, c, i) => (c.type === "SpawnAgent" && c.agentId !== String(src.id) ? i : acc),
          -1,
        );
        expect(lastForkSpawnIdx).toBeGreaterThanOrEqual(0);
        expect(sourceSendInputIdx).toBeGreaterThan(lastForkSpawnIdx);

        // The source assignment remains in the outbox until the runtime starts
        // the exact delivery attempt.
        const sourcePending = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, src.id));
        expect(sourcePending).toHaveLength(1);
        expect(sourcePending[0]?.payload).toContain("Source slice A — keep this one");
        expect(sourcePending[0]?.dispatchClaimedAt).toBeInstanceOf(Date);
        expect(typeof sourcePending[0]?.deliveryAttemptId).toBe("string");
      } finally {
        vi.restoreAllMocks();
        if (ws) ws.close();
        await close();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("rejects empty source_assignment", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: true, workerState: "idle" });
      const workerId = must(scaffold.worker, "worker").id;
      await db
        .update(agents)
        .set({ sessionId: crypto.randomUUID() })
        .where(eq(agents.id, workerId));
      const session = buildMcpSession(scaffold, "coordinator", { requirePlanApproval: false });
      await expect(
        mcpForkAgent(db, session, {
          source_agent_id: must(scaffold.worker, "worker").wireName,
          n: 1,
          assignments: ["Fork slice B"],
          source_assignment: "   ",
        }),
      ).rejects.toThrow(McpToolError);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects with McpToolError on unique-violation (concurrent fork)", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;

    try {
      // Create runtime and task
      const accountId = ulid();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId,
      });

      const scaffold = await scaffoldForkTask(db, {
        withWorker: true,
        workerState: "idle",
        withRuntime: { coordinatorRuntimeId: runtimeId, workerRuntimeId: runtimeId },
      });
      // Own the runtime by the task's own account so the unpinned
      // resolveTaskRuntime fallback (account-scoped) can select it.
      await db
        .update(runtimes)
        .set({ accountId: scaffold.accountId })
        .where(eq(runtimes.id, runtimeId));

      // Connect mock runtime so assertForkConfigAvailable passes
      const mockRt = await connectMockRuntime(port, runtimeId, apiKey);
      ws = mockRt.ws;

      // Wait for handshake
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

      // Get source worker details
      const [source] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, must(scaffold.worker, "worker").id));
      const src = must(source, "source");

      // Set sessionId on source
      await db.update(agents).set({ sessionId: crypto.randomUUID() }).where(eq(agents.id, src.id));

      // Derive the roleSlug exactly as the tool does
      const [role] = await db.select().from(roles).where(eq(roles.id, src.roleId));
      if (!role) throw new Error("role not found");
      const roleSlug = role.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_|_$/g, "");

      // Compute what wireName the tool will try to allocate for the forks
      // The tool computes base = max(instanceIndex) among agents with source's roleId on the task
      // source has instanceIndex = 1 (from scaffoldTask), so base = 1
      // The tool will name forks ${roleSlug}_${base+1} = ${roleSlug}_2, ${roleSlug}_3
      // We insert a collider for ${roleSlug}_3 with a low instanceIndex (1) so it doesn't affect base
      // Then when the tool tries to allocate forks, it will succeed on ${roleSlug}_2 but fail on ${roleSlug}_3
      const collidingWireName = `${roleSlug}_3`;
      const collidingInstanceIndex = 1; // Same as source, doesn't increase base

      // Pre-insert a colliding agent row with wireName that the tool will try to use
      // This causes a unique-violation when the tool tries to insert the second fork
      await db.insert(agents).values({
        taskId: scaffold.taskId,
        roleId: src.roleId,
        state: "unknown",
        agentConfig: src.agentConfig,
        worktreePath: "",
        branchName: "",
        wireName: collidingWireName,
        instanceIndex: collidingInstanceIndex,
        sessionId: crypto.randomUUID(),
      });

      const session = buildMcpSession(scaffold, "coordinator", { requirePlanApproval: false });

      // Attempt fork — should fail with unique-violation → McpToolError
      let error: Error | null = null;
      try {
        await mcpForkAgent(db, session, {
          source_agent_id: src.wireName,
          n: 2,
          assignments: ["assign1", "assign2"],
        });
      } catch (err) {
        error = err instanceof Error ? err : new Error(String(err));
      }

      expect(error).toBeTruthy();
      expect(error).toBeInstanceOf(McpToolError);
      expect(error?.message).toContain("could not allocate fork agent names");

      // The first fork's row went in before the second collided; the insert is
      // one transaction even on the direct path, so it rolled back too.
      const firstFork = await db
        .select({ id: agents.id })
        .from(agents)
        .where(eq(agents.wireName, `${roleSlug}_2`));
      expect(firstFork).toEqual([]);
    } finally {
      if (ws) ws.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("returns partial-failure status on spawn error for one fork", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;
    let spawnSpy: { mockRestore: () => void } | undefined;

    try {
      // Create runtime and task
      const accountId = ulid();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId,
      });

      const scaffold = await scaffoldForkTask(db, {
        withWorker: true,
        workerState: "idle",
        withRuntime: { coordinatorRuntimeId: runtimeId, workerRuntimeId: runtimeId },
      });
      // Own the runtime by the task's own account so the unpinned
      // resolveTaskRuntime fallback (account-scoped) can select it.
      await db
        .update(runtimes)
        .set({ accountId: scaffold.accountId })
        .where(eq(runtimes.id, runtimeId));

      // Connect mock runtime
      const mockRt = await connectMockRuntime(port, runtimeId, apiKey);
      ws = mockRt.ws;

      // Wait for handshake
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

      // Set up source worker with sessionId
      const sourceSessionId = crypto.randomUUID();
      const workerId = must(scaffold.worker, "worker").id;
      await db
        .update(agents)
        .set({ sessionId: sourceSessionId, pid: 12345 })
        .where(eq(agents.id, workerId));

      // Get source details
      const [source] = await db.select().from(agents).where(eq(agents.id, workerId));
      const src = must(source, "source");

      // Mock sendRuntimeCommand to fail for the second fork only
      const sendRuntimeCommandModule = await import("@/server/runtime/commands");
      const originalSendRuntimeCommand = sendRuntimeCommandModule.sendRuntimeCommand;
      let callCount = 0;
      spawnSpy = checkedSpyOn(sendRuntimeCommandModule, "sendRuntimeCommand").mockImplementation(
        async (...args) => {
          // Count SpawnAgent calls and fail the second one
          if (args[1].type === "SpawnAgent") {
            callCount++;
            if (callCount === 2) {
              throw new Error("Simulated spawn failure for second fork");
            }
          }
          // Delegate to original, fences included, for other commands or first spawn
          return originalSendRuntimeCommand(...args);
        },
      );

      const session = buildMcpSession(scaffold, "coordinator", { requirePlanApproval: false });

      // Fork with n=2 — should succeed overall, but with one fork marked as failed
      const result = await mcpForkAgent(db, session, {
        source_agent_id: src.wireName,
        n: 2,
        assignments: ["assign1", "assign2"],
      });

      // ASSERTION: Result should not throw, but contain both spawned and failed entries
      expect(result.forks).toHaveLength(2);
      expect(result.forks[0]).toBeTruthy();
      expect(result.forks[1]).toBeTruthy();

      // At least one should be spawned, at least one should be failed
      const statuses = result.forks.map((f) => f.status);
      expect(statuses).toContain("spawned");
      expect(statuses).toContain("failed");

      // The failed fork should have an error message
      const failedFork = result.forks.find((f) => f.status === "failed");
      expect(failedFork).toBeTruthy();
      expect(failedFork?.error).toBeTruthy();
      expect(failedFork?.error).toBe("Internal server error");

      // The spawned fork should not have an error
      const spawnedFork = result.forks.find((f) => f.status === "spawned");
      expect(spawnedFork).toBeTruthy();
      expect(spawnedFork?.error).toBeUndefined();
    } finally {
      spawnSpy?.mockRestore();
      if (ws) ws.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("fork_agent spawn settlement", () => {
  /** A connected runtime and an idle, resumable worker to fork. */
  async function setupFork(
    db: AppDb,
    port: number,
    onForkCapture?: ForkCaptureHook,
    options?: MockRuntimeOptions,
  ) {
    const { runtimeId, apiKey } = await createTestRuntime(db, {
      accountId: ulid(),
    });
    const scaffold = await scaffoldForkTask(db, {
      withWorker: true,
      workerState: "idle",
      withRuntime: { coordinatorRuntimeId: runtimeId, workerRuntimeId: runtimeId },
    });
    await db
      .update(runtimes)
      .set({ accountId: scaffold.accountId })
      .where(eq(runtimes.id, runtimeId));
    const mockRt = await connectMockRuntime(port, runtimeId, apiKey, onForkCapture, options);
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
    const workerId = must(scaffold.worker, "worker").id;
    await db
      .update(agents)
      .set({ sessionId: crypto.randomUUID(), pid: 12345 })
      .where(eq(agents.id, workerId));
    const [source] = await db.select().from(agents).where(eq(agents.id, workerId));
    const session = buildMcpSession(scaffold, "coordinator", { requirePlanApproval: false });
    return { runtimeId, scaffold, mockRt, src: must(source, "source"), session };
  }

  async function startPauseFixtureProcesses(
    db: AppDb,
    runtimeId: string,
    scaffold: Awaited<ReturnType<typeof scaffoldTask>>,
    sourceId: number,
  ) {
    for (const id of [scaffold.coordinator.id, sourceId]) {
      const [agent] = await db.select().from(agents).where(eq(agents.id, id));
      const a = must(agent, "ordinary process");
      const incarnation = crypto.randomUUID();
      const requested = await db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: scaffold.taskId,
          agentId: id,
          previousLifecycleEventId: a.lastLifecycleEventId,
          dedupeKey: `fork-pause-request:${incarnation}`,
          source: "system",
          payload: {
            type: "AgentLifecycleSpawnRequested",
            agentId: id,
            runtimeId,
            executionGeneration: a.executionGeneration,
            spawnIncarnationId: incarnation,
          },
        }),
      );
      await db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: scaffold.taskId,
          agentId: id,
          previousLifecycleEventId: requested.event.id,
          dedupeKey: `fork-pause-spawned:${incarnation}`,
          source: "runtime",
          payload: {
            type: "AgentLifecycleSpawned",
            agentId: id,
            runtimeId,
            executionGeneration: a.executionGeneration,
            spawnIncarnationId: incarnation,
            pid: 1000 + id,
            turnEpoch: 0,
          },
        }),
      );
      await db.update(agents).set({ state: "idle" }).where(eq(agents.id, id));
    }
  }

  async function forkRow(db: AppDb, wireName: string) {
    const [row] = await db.select().from(agents).where(eq(agents.wireName, wireName));
    return must(row, `fork ${wireName}`);
  }

  it.each([false, true])(
    "pause cancels a waiting fork and its source barrier; admission already leased=%s",
    async (leased) => {
      const { db, pglite } = await createTestDatabase();
      const { port, close } = await startRuntimeWsTestServer();
      let ws: WebSocket | undefined;
      try {
        const { runtimeId, mockRt, src, session, scaffold } = await setupFork(db, port);
        ws = mockRt.ws;
        await startPauseFixtureProcesses(db, runtimeId, scaffold, src.id);
        const live = await db
          .select()
          .from(agents)
          .where(
            and(eq(agents.runtimeId, runtimeId), inArray(agents.state, [...LIVE_AGENT_STATES])),
          );
        await db.update(runtimes).set({ maxAgents: live.length }).where(eq(runtimes.id, runtimeId));
        const result = await mcpForkAgent(db, session, {
          source_agent_id: src.wireName,
          n: 2,
          assignments: ["cancel first unstarted assignment", "cancel second unstarted assignment"],
          source_assignment: "must never reach the source",
        });
        expect(result.forks.map((f) => f.status)).toEqual(["waiting", "waiting"]);
        const attempts = await db
          .select()
          .from(forkSpawnAttempts)
          .where(eq(forkSpawnAttempts.taskId, scaffold.taskId));
        expect(attempts).toHaveLength(2);
        expect(attempts.every((a) => a.state === "waiting_slot")).toBe(true);
        expect(await dreamWakeBlocksDelivery(db, scaffold.taskId, src.id)).toBe(true);
        await db.update(runtimes).set({ maxAgents: null }).where(eq(runtimes.id, runtimeId));
        await db.transaction((tx) => wakeRuntimeSlotWaiters(tx, runtimeId));
        const job = createForkSlotAdmissionJob(db);
        const claimed = leased ? await job.claim(db, { limit: 2 }) : [];
        expect(claimed).toHaveLength(leased ? 1 : 0);
        await pauseTaskExecution(db, {
          taskId: scaffold.taskId,
          userId: scaffold.userId,
          commandId: ulid(),
        });
        for (const item of claimed) await executeDueWorkItem(job, item);
        for (const attempt of attempts) {
          await completeForkContext(db, runtimeId, {
            attemptId: attempt.attemptId,
            agentId: attempt.agentId,
          });
          await completeForkContext(db, runtimeId, {
            attemptId: attempt.attemptId,
            agentId: attempt.agentId,
            error: "late capture failure",
          });
          const [current] = await db
            .select()
            .from(forkSpawnAttempts)
            .where(eq(forkSpawnAttempts.attemptId, attempt.attemptId));
          expect(current).toMatchObject({
            state: "cancelled",
            captureError: "cancelled: task paused",
            claimToken: null,
            claimUntil: null,
            dueAt: null,
            retryAttempts: 0,
          });
          const [destination] = await db
            .select()
            .from(agents)
            .where(eq(agents.id, attempt.agentId));
          expect(destination).toMatchObject({
            stopReason: "retired",
            pid: null,
            processUnconfirmedAt: null,
            forkCleanupAttemptId: null,
          });
          expect(destination?.intentionalStopAt).not.toBeNull();
          expect(
            await db
              .select()
              .from(pendingAgentInputs)
              .where(eq(pendingAgentInputs.targetAgentId, attempt.agentId)),
          ).toEqual([]);
          expect(
            await db
              .select()
              .from(taskAgentResumeOwners)
              .where(eq(taskAgentResumeOwners.agentId, attempt.agentId)),
          ).toEqual([]);
        }
        expect(await dreamWakeBlocksDelivery(db, scaffold.taskId, src.id)).toBe(false);
        expect(await db.select().from(todos).where(eq(todos.targetAgentId, src.id))).toEqual([]);
        const ledger = await db
          .select()
          .from(taskPauseForkCancellations)
          .where(eq(taskPauseForkCancellations.taskId, scaffold.taskId));
        expect(ledger).toHaveLength(2);
        expect(new Set(ledger.map((c) => c.rootAttemptId)).size).toBe(2);
        expect(ledger.every((c) => c.noticeEnqueuedAt === null)).toBe(true);
        const resume = { taskId: scaffold.taskId, userId: scaffold.userId, commandId: ulid() };
        await resumeTaskExecution(db, resume);
        await resumeTaskExecution(db, resume);
        await resumeTaskExecution(db, { ...resume, commandId: ulid() });
        await runEffectSweep(db, { kinds: ["db_repair"] });
        const notices = await db
          .select()
          .from(pendingAgentInputs)
          .where(
            and(
              eq(pendingAgentInputs.taskId, scaffold.taskId),
              eq(pendingAgentInputs.kind, "fork_failure_notice"),
            ),
          );
        expect(notices).toHaveLength(1);
        expect(notices[0]?.payload).toContain("Forks cancelled while paused:");
        for (const attempt of attempts) {
          const [destination] = await db
            .select()
            .from(agents)
            .where(eq(agents.id, attempt.agentId));
          expect(notices[0]?.payload).toContain(
            `${destination?.wireName} (cancelled: task paused)`,
          );
          expect(
            await db
              .select()
              .from(taskAgentResumeOwners)
              .where(eq(taskAgentResumeOwners.agentId, attempt.agentId)),
          ).toEqual([]);
        }
        expect(await job.claim(db, { limit: 2 })).toEqual([]);
        expect(await db.select().from(todos).where(eq(todos.targetAgentId, src.id))).toEqual([]);
        expect(mockRt.commands.filter((c) => c.type === "SpawnAgent" && c.forkFrom)).toEqual([]);
        expect(
          mockRt.commands.filter(
            (c) => c.type === "SendInput" && c.text.includes("must never reach the source"),
          ),
        ).toEqual([]);
      } finally {
        ws?.terminate();
        await close();
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("stores and publishes safe deferred-fork failure notices", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;
    const lifecycle = await import("@/server/engine/lifecycle");
    const hub = await import("@/server/ui/hub");
    const publication = vi.spyOn(hub, "publishUiTaskEvent");
    const diagnostic = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const failure = new Error("PRIVATE_FORK_SQL insert into agents values ('secret') /srv/private");
    const claim = vi.spyOn(lifecycle, "claimForkAgentSpawn").mockRejectedValue(failure);
    try {
      const { mockRt, src, scaffold } = await setupFork(db, port);
      ws = mockRt.ws;
      await db.update(agents).set({ pid: 12345 }).where(eq(agents.id, src.id));
      const [inserted] = await db
        .insert(agents)
        .values({
          taskId: scaffold.taskId,
          roleId: scaffold.workerRoleId,
          state: "unknown",
          agentConfig: src.agentConfig,
          worktreePath: "",
          branchName: "",
          wireName: "dev_9",
          instanceIndex: 9,
        })
        .returning();
      const fork = must(inserted, "fork row");
      const [insertedEffect] = await db
        .insert(taskEffects)
        .values({
          id: ulid(),
          taskId: scaffold.taskId,
          effectKind: "db_repair",
          target: "deferred-fork-test",
          originCycle: 0,
          state: "leased",
          leaseToken: ulid(),
          leaseExpiresAt: new Date(Date.now() + 60_000),
        })
        .returning();
      const effect = must(insertedEffect, "fork effect");
      const batchId = ulid();
      const sourceOwner = {
        lifecycleEventId: src.lastLifecycleEventId,
        incarnationId: src.turnIncarnationId,
        sessionId: src.sessionId,
      };
      const demand = {
        batchId,
        sourceOwner,
        agentId: src.id,
        executionGeneration: src.executionGeneration,
        witness: new Date().toISOString(),
        mode: "fork_source" as const,
        assignerAgentId: scaffold.coordinator.id,
        batch: [{ agentId: fork.id, wireName: fork.wireName, assignment: "Inspect user SQL" }],
      };
      const { armForkBatch } = await import("@/server/engine/fork-batch");
      await armForkBatch(db, scaffold.taskId, {
        batchId,
        sourceAgentId: src.id,
        sourceGeneration: src.executionGeneration,
        sourceRuntimeId: src.runtimeId,
        sourceOwner,
        assignerAgentId: scaffold.coordinator.id,
        assignerWire: scaffold.coordinator.wireName,
        memberRootAttemptIds: [],
        deferredCapture: false,
        preparing: false,
        failures: [],
        callerMode: "deferred_source",
        demand,
        parentEffectId: effect.id,
        wakeEffectId: effect.id,
      });
      await dispatchDeferredForkBatch(db, effect, src, demand);
      const notices = await db
        .select()
        .from(events)
        .where(eq(events.dedupeKey, `fork-failed:${effect.id}`));
      expect(notices).toHaveLength(1);
      const notice = must(notices[0], "failure notice");
      expect(notice.payload).toMatchObject({
        type: "SystemInput",
        text: "Fork request failed for dev_9: dev_9: Internal server error.",
      });
      expect(JSON.stringify(notices)).not.toContain("PRIVATE_FORK_SQL");
      expect(publication).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          id: notice.id,
          payload: notice.payload,
        }),
      );
      const queued = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, `fork-failed:${effect.id}`));
      expect(queued).toHaveLength(1);
      expect(queued[0]?.payload).toBe(
        "Fork request failed for dev_9: dev_9: Internal server error.",
      );
      expect(diagnostic).toHaveBeenCalledWith("[plan] failed:", failure);
      // Replaying the same failure keeps the persisted notice and its public text.
      const { failDeferredForkBatch } = await import("@/server/engine/plan");
      await failDeferredForkBatch(db, effect, demand, "Internal server error");
      const replay = await db
        .select()
        .from(events)
        .where(eq(events.dedupeKey, `fork-failed:${effect.id}`));
      expect(replay).toEqual(notices);
    } finally {
      claim.mockRestore();
      publication.mockRestore();
      diagnostic.mockRestore();
      if (ws) ws.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("clears the attempt marker once the fork captured its context", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;
    try {
      const { mockRt, src, session } = await setupFork(db, port);
      ws = mockRt.ws;

      const result = await mcpForkAgent(db, session, {
        source_agent_id: src.wireName,
        n: 1,
        assignments: ["assign1"],
      });

      const forkWire = must(result.forks[0], "fork result").agent_id;
      expect(result.forks).toEqual([{ agent_id: forkWire, status: "spawned" }]);
      const fork = await forkRow(db, forkWire);
      expect(fork.forkCleanupAttemptId).toBeNull();
      expect(fork.intentionalStopAt).toBeNull();
    } finally {
      if (ws) ws.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("holds a fork's assignment until its delayed SpawnAgent ACK and AgentSpawned", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;
    try {
      const capture = Promise.withResolvers<undefined>();
      const ack = Promise.withResolvers<undefined>();
      const thirdSpawn = Promise.withResolvers<SpawnAgentCommand>();
      const liveAgentIds = new Set<string>();
      let forkSpawns = 0;
      const { mockRt, src, session } = await setupFork(db, port, undefined, {
        liveAgentIds,
        holdSpawnAck: (command) => {
          if (!command.forkFrom) return null;
          forkSpawns += 1;
          if (forkSpawns !== 3) return null;
          thirdSpawn.resolve(command);
          return { capture: capture.promise, ack: ack.promise };
        },
      });
      ws = mockRt.ws;
      const initialAgents = await db.select().from(agents).where(eq(agents.taskId, src.taskId));
      for (const agent of initialAgents) liveAgentIds.add(String(agent.id));
      ws.send(
        JSON.stringify(
          signalEnvelope(
            activeAgentsSignal(
              initialAgents.map((agent) => ({
                agentId: String(agent.id),
                state: "idle" as const,
                executionGeneration: agent.executionGeneration,
                spawnIncarnationId: agent.turnIncarnationId ?? undefined,
                pid: agent.pid ?? undefined,
              })),
            ),
          ),
        ),
      );
      await waitFor(
        async () => {
          const [cursor] = await db
            .select()
            .from(runtimeStateStreamCursors)
            .where(eq(runtimeStateStreamCursors.runtimeId, src.runtimeId ?? ""));
          return cursor?.epoch === TEST_STREAM_EPOCH ? true : null;
        },
        { message: "initial stream not admitted", timeout: 5000 },
      );
      const fork3Inputs = (agentId: string) =>
        mockRt.commands.filter(
          (command): command is Extract<RuntimeCommand, { type: "SendInput" }> =>
            command.type === "SendInput" && command.agentId === agentId,
        );

      const forking = mcpForkAgent(db, session, {
        source_agent_id: src.wireName,
        n: 3,
        assignments: ["assign1", "assign2", "assign3"],
      });
      const third = await Promise.race([
        thirdSpawn.promise,
        forking.then(() => {
          throw new Error("Forking settled before sending the third SpawnAgent");
        }),
      ]);
      const fork3Id = Number(third.agentId);
      const attemptOf = async () => {
        const [attempt] = await db
          .select()
          .from(forkSpawnAttempts)
          .where(eq(forkSpawnAttempts.agentId, fork3Id));
        return must(attempt, "fork3 attempt");
      };

      // SpawnAgent is on the wire, unacknowledged: the dispatching attempt owns the start.
      expect((await attemptOf()).state).toBe("dispatching");
      await expect(dispatchPendingInputsForAgent(db, fork3Id)).resolves.toBe("queue");

      // The runtime reports the capture before its ACK. The captured attempt the
      // fork still names keeps the start until settlement, which follows the ACK.
      capture.resolve(undefined);
      await waitFor(async () => ((await attemptOf()).state === "captured" ? true : null), {
        message: "fork3 capture recorded before its ACK",
      });
      const [captured] = await db.select().from(agents).where(eq(agents.id, fork3Id));
      expect(captured).toMatchObject({
        state: "working",
        pid: null,
        runtimeSpawnAcceptedIncarnationId: null,
        forkCleanupAttemptId: (await attemptOf()).attemptId,
      });
      await expect(dispatchPendingInputsForAgent(db, fork3Id)).resolves.toBe("queue");
      await flushBackgroundWork();
      expect(fork3Inputs(third.agentId)).toEqual([]);

      ack.resolve(undefined);
      const result = await forking;
      expect(result.forks.map((fork) => fork.status)).toEqual(["spawned", "spawned", "spawned"]);
      await flushBackgroundWork();
      expect(fork3Inputs(third.agentId)).toEqual([]);

      // The committed process drains the held assignment exactly once.
      mockRt.reportSpawned(third);
      await waitFor(() => (fork3Inputs(third.agentId).length > 0 ? true : null), {
        message: "fork3 assignment delivered after AgentSpawned",
      });
      await flushBackgroundWork();
      expect(fork3Inputs(third.agentId)).toHaveLength(1);
      expect(fork3Inputs(third.agentId)[0]?.text).toContain("assign3");
      expect(mockRt.rejectedInputs).toEqual([]);
    } finally {
      if (ws) ws.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("reports the required slots when a stopped-source fork cannot fit the runtime limit", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;
    try {
      const { runtimeId, mockRt, src, session } = await setupFork(db, port);
      ws = mockRt.ws;
      await db
        .update(runtimes)
        .set({ name: "workstation", maxAgents: 1 })
        .where(eq(runtimes.id, runtimeId));
      await db
        .update(agents)
        .set({
          state: "unknown",
          pid: null,
          intentionalStopAt: new Date(),
          stopReason: "user_stop",
        })
        .where(eq(agents.id, src.id));

      const result = await mcpForkAgent(db, session, {
        source_agent_id: src.wireName,
        n: 1,
        assignments: ["wait for two slots"],
      });

      expect(result.forks).toHaveLength(1);
      expect(result.forks).toMatchObject([
        {
          status: "waiting",
          error: "fork needs 2 agent slots on workstation (limit 1)",
        },
      ]);
      expect(mockRt.commands.filter((command) => command.type === "SpawnAgent")).toEqual([]);
    } finally {
      if (ws) ws.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it.each([false, true])(
    "holds a full-runtime fork until a slot is released; first capture fails=%s",
    async (failFirstCapture) => {
      const { db, pglite } = await createTestDatabase();
      const { port, close } = await startRuntimeWsTestServer();
      let ws: WebSocket | undefined;
      try {
        let captureCount = 0;
        const { runtimeId, mockRt, src, session, scaffold } = await setupFork(db, port, () =>
          Promise.resolve(
            failFirstCapture && captureCount++ === 0 ? "first fork capture failed" : null,
          ),
        );
        ws = mockRt.ws;

        // Room for exactly one more live agent: the first fork claims it, the
        // second fork's claim finds the runtime full.
        const live = await db
          .select({ id: agents.id })
          .from(agents)
          .where(
            and(eq(agents.runtimeId, runtimeId), inArray(agents.state, [...LIVE_AGENT_STATES])),
          );
        await db
          .update(runtimes)
          .set({ maxAgents: live.length + 1 })
          .where(eq(runtimes.id, runtimeId));

        const result = await mcpForkAgent(db, session, {
          source_agent_id: src.wireName,
          n: 2,
          assignments: ["assign1", "assign2"],
          source_assignment: "source after waited captures",
        });

        const [first, second] = result.forks;
        expect(first?.status).toBe(failFirstCapture ? "failed" : "spawned");
        expect(second?.status).toBe("waiting");
        expect(second?.error).toContain("free agent slot");

        const failed = await forkRow(db, must(second, "second fork").agent_id);
        expect(failed.state).toBe("unknown");
        expect(failed.stopReason).toBeNull();
        expect(failed.intentionalStopAt).toBeNull();
        expect(
          await db.select().from(todos).where(eq(todos.targetAgentId, failed.id)),
        ).toHaveLength(1);
        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, failed.id)),
        ).toHaveLength(1);
        expect(
          await db
            .select({ id: taskEffects.id })
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, scaffold.taskId),
                eq(taskEffects.effectKind, "agent_spawn_request"),
              ),
            ),
        ).toEqual([]);
        await ensureQueuedInputOwner(db, { taskId: scaffold.taskId, agentId: failed.id });
        await sweepOwnerlessPendingInputs(db, { runtimeId });
        expect(
          await db
            .select()
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, scaffold.taskId),
                eq(taskEffects.effectKind, "agent_spawn_request"),
              ),
            ),
        ).toEqual([]);
        expect(await hasPendingForkTarget(db, scaffold.taskId, failed.id)).toBe(true);
        expect(await db.select().from(todos).where(eq(todos.targetAgentId, src.id))).toEqual([]);
        expect(await dreamWakeBlocksDelivery(db, scaffold.taskId, src.id)).toBe(true);
        const [attempt] = await db
          .select()
          .from(forkSpawnAttempts)
          .where(eq(forkSpawnAttempts.agentId, failed.id));
        expect(attempt).toMatchObject({
          state: "waiting_slot",
          retryAttempts: 0,
          retryFirstFailedAt: null,
        });
        const firstFork = await forkRow(db, must(first, "first fork").agent_id);
        await db
          .update(agents)
          .set({
            state: "unknown",
            pid: null,
            processUnconfirmedAt: null,
            processUnconfirmedIncarnationId: null,
          })
          .where(eq(agents.id, firstFork.id));
        await db.transaction((tx) => wakeRuntimeSlotWaiters(tx, runtimeId));
        const job = createForkSlotAdmissionJob(db);
        const [item] = await job.claim(db, { limit: 1 });
        expect(item?.attemptId).toBe(attempt?.attemptId);
        await executeDueWorkItem(job, must(item, "waiting fork admission"));
        expect((await forkRow(db, failed.wireName)).forkCleanupAttemptId).toBeNull();
        const [captured] = await db
          .select()
          .from(forkSpawnAttempts)
          .where(eq(forkSpawnAttempts.agentId, failed.id));
        expect(captured?.state).toBe("captured");
        await runEffectSweep(db, { kinds: ["db_repair"] });
        expect(await dreamWakeBlocksDelivery(db, scaffold.taskId, src.id)).toBe(false);
        const sourceAssignments = await db
          .select()
          .from(todos)
          .where(eq(todos.targetAgentId, src.id));
        expect(sourceAssignments).toHaveLength(1);
        expect(sourceAssignments[0]?.content).toBe("source after waited captures");
      } finally {
        if (ws) ws.close();
        await close();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["target", "source", "source session", "source generation", "source lineage"] as const)(
    "settles a retired/changed %s limit-too-small fork and releases its source capture barrier",
    async (obsolete) => {
      const { db, pglite } = await createTestDatabase();
      const { port, close } = await startRuntimeWsTestServer();
      let ws: WebSocket | undefined;
      try {
        const { runtimeId, mockRt, src, session, scaffold } = await setupFork(db, port);
        ws = mockRt.ws;
        const sourceIdentity = {
          agentId: src.id,
          runtimeId,
          executionGeneration: src.executionGeneration,
          spawnIncarnationId: crypto.randomUUID(),
        };
        await appendDreamLifecycle(db, src.id, {
          type: "AgentLifecycleSpawnRequested",
          ...sourceIdentity,
        });
        await appendDreamLifecycle(db, src.id, {
          type: "AgentLifecycleSpawned",
          ...sourceIdentity,
          pid: 12345,
          turnEpoch: 0,
        });
        await appendDreamLifecycle(db, src.id, {
          type: "AgentLifecycleStateChanged",
          ...sourceIdentity,
          state: "idle",
          turnEpoch: 0,
          runtimeObservedAt: new Date(Date.now() - 12 * 60_000).toISOString(),
        });
        await db.update(runtimes).set({ maxAgents: 1 }).where(eq(runtimes.id, runtimeId));
        const result = await mcpForkAgent(db, session, {
          source_agent_id: src.wireName,
          n: 1,
          assignments: ["held fork"],
          source_assignment: "must not revive the rested source",
        });
        expect(result.forks[0]?.status).toBe("waiting");
        const target = await forkRow(db, must(result.forks[0], "waiting fork").agent_id);
        expect(await dreamWakeBlocksDelivery(db, scaffold.taskId, src.id)).toBe(true);
        const source = await forkRow(db, src.wireName);
        await appendDreamLifecycle(db, src.id, {
          type: "AgentLifecycleStateChanged",
          agentId: src.id,
          runtimeId,
          executionGeneration: source.executionGeneration,
          spawnIncarnationId: source.turnIncarnationId,
          turnEpoch: source.turnEpoch,
          state: "idle",
          runtimeObservedAt: new Date(Date.now() - 12 * 60_000).toISOString(),
        });
        await restDreamAgents(db, [src.id]);
        expect(await forkRow(db, src.wireName)).toMatchObject({
          pid: null,
          stopReason: "idle_ttl",
        });
        await db
          .update(forkSpawnAttempts)
          .set({ dueAt: new Date(0) })
          .where(eq(forkSpawnAttempts.agentId, target.id));
        const job = createForkSlotAdmissionJob(db);
        // A valid processless-source fork still needs two slots and cannot be claimed.
        expect(await job.claim(db, { limit: 1 })).toEqual([]);
        const rested = await forkRow(db, src.wireName);
        if (obsolete === "target" || obsolete === "source") {
          await retireAgent(db, obsolete === "target" ? target : rested, {
            reason: "fork cancelled",
            source: "agent",
          });
        } else if (obsolete === "source session") {
          await db
            .update(agents)
            .set({ sessionId: crypto.randomUUID() })
            .where(eq(agents.id, src.id));
        } else if (obsolete === "source generation") {
          await db
            .update(agents)
            .set({ executionGeneration: rested.executionGeneration + 1 })
            .where(eq(agents.id, src.id));
        } else {
          // A deliberate stop in the ancestry cannot be hidden by clearing its row markers.
          await appendDreamLifecycle(db, src.id, {
            type: "AgentLifecycleStopRequested",
            agentId: src.id,
            runtimeId,
            executionGeneration: rested.executionGeneration,
            spawnIncarnationId: rested.turnIncarnationId,
            reason: "user_stop",
          });
        }
        const [claimed] = await job.claim(db, { limit: 1 });
        expect(claimed?.agentId).toBe(target.id);
        await executeDueWorkItem(job, must(claimed, "obsolete fork admission"));
        const [attempt] = await db
          .select()
          .from(forkSpawnAttempts)
          .where(eq(forkSpawnAttempts.agentId, target.id));
        expect(attempt).toMatchObject({
          state: "failed",
          captureError:
            obsolete === "target"
              ? "fork spawn was superseded"
              : "fork source changed before capture",
          retryAttempts: 0,
        });
        expect(mockRt.commands.filter((command) => command.type === "SpawnAgent")).toEqual([]);
        await runEffectSweep(db, { kinds: ["db_repair"] });
        const [barrier] = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.effectKind, "db_repair"));
        expect(barrier?.state).toBe("succeeded");
        expect(barrier?.payload).toHaveProperty("forkBatch.sourceAssignmentError");
        expect(await db.select().from(todos).where(eq(todos.targetAgentId, src.id))).toEqual([]);
        expect(await dreamWakeBlocksDelivery(db, scaffold.taskId, src.id)).toBe(false);
      } finally {
        if (ws) ws.close();
        await close();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("fails a waiting fork after source revalidation and records the fenced live-source phase-3 error", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;
    try {
      const { runtimeId, mockRt, src, session, scaffold } = await setupFork(db, port);
      ws = mockRt.ws;
      await db.update(runtimes).set({ maxAgents: 2 }).where(eq(runtimes.id, runtimeId));
      const result = await mcpForkAgent(db, session, {
        source_agent_id: src.wireName,
        n: 1,
        assignments: ["held assignment"],
        source_assignment: "must stay fenced",
      });
      expect(result.forks[0]?.status).toBe("waiting");
      const target = await forkRow(db, must(result.forks[0], "waiting result").agent_id);
      await db.update(agents).set({ sessionId: crypto.randomUUID() }).where(eq(agents.id, src.id));
      await db
        .update(agents)
        .set({ state: "unknown", pid: null })
        .where(eq(agents.id, scaffold.coordinator.id));
      await db.transaction((tx) => wakeRuntimeSlotWaiters(tx, runtimeId));
      const boundary = productionTaskEntityMutationBoundary(db);
      await boundary.settleFill(
        db.transaction((tx) => boundary.fillInTransaction(tx, scaffold.taskId)),
        scaffold.taskId,
      );
      expect(boundary.get(scaffold.taskId)?.entity.agentSlotWaiting).toBe(true);
      const job = createForkSlotAdmissionJob(db);
      const [item] = await job.claim(db, { limit: 1 });
      await executeDueWorkItem(job, must(item, "waiting admission"));
      const [attempt] = await db
        .select()
        .from(forkSpawnAttempts)
        .where(eq(forkSpawnAttempts.agentId, target.id));
      expect(attempt).toMatchObject({
        state: "failed",
        captureError: "fork source changed before capture",
        retryAttempts: 0,
      });
      expect((await forkRow(db, target.wireName)).state).toBe("errored");
      expect(boundary.get(scaffold.taskId)?.entity.agentSlotWaiting).toBe(false);
      const fresh = await db.transaction((tx) =>
        recomputeTaskEntityFields(tx, scaffold.taskId, {
          entityFields: TASK_ENTITY_FIELDS,
          internalFields: TASK_ENTITY_INTERNAL_FIELDS,
        }),
      );
      expect(boundary.get(scaffold.taskId)?.entity).toEqual(fresh?.entity);
      expect(mockRt.commands.filter((c) => c.type === "SpawnAgent")).toEqual([]);
      await runEffectSweep(db, { kinds: ["db_repair"] });
      const [barrier] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.effectKind, "db_repair"));
      expect(barrier?.payload).toMatchObject({
        forkBatch: { sourceAssignmentError: `${src.wireName} was stopped during the fork` },
      });
      expect(await db.select().from(todos).where(eq(todos.targetAgentId, src.id))).toEqual([]);
      expect(await dreamWakeBlocksDelivery(db, scaffold.taskId, src.id)).toBe(false);
    } finally {
      if (ws) ws.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves the repair marker on a fork whose repository lost its connection", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;
    try {
      const { mockRt, src, session, scaffold } = await setupFork(db, port);
      ws = mockRt.ws;
      const { SECRET_NAMES } = await import("@/server/kbs/secrets-store");
      await db
        .delete(secrets)
        .where(
          and(
            eq(secrets.accountId, scaffold.accountId),
            eq(secrets.name, SECRET_NAMES.gitPatToken),
          ),
        );

      const result = await mcpForkAgent(db, session, {
        source_agent_id: src.wireName,
        n: 1,
        assignments: ["assign1"],
      });

      const forkResult = must(result.forks[0], "fork result");
      expect(forkResult).toMatchObject({ status: "failed", error: REMOTE_NO_CREDENTIAL_MESSAGE });
      const fork = await forkRow(db, forkResult.agent_id);
      expect(fork).toMatchObject({
        state: "errored",
        errorType: REPO_NOT_READY,
        lastErrorMessage: REMOTE_NO_CREDENTIAL_MESSAGE,
        stopReason: FORK_SETUP_FAILED_STOP_REASON,
      });
      const rows = await db
        .select({ payload: events.payload })
        .from(events)
        .where(and(eq(events.agentId, fork.id), eq(events.eventType, "AgentStateChanged")));
      expect(rows.map((row) => row.payload)).toContainEqual(
        expect.objectContaining({
          state: {
            newState: "errored",
            errorType: REPO_NOT_READY,
            errorMessage: REMOTE_NO_CREDENTIAL_MESSAGE,
          },
        }),
      );
      expect(
        mockRt.commands.filter((c) => c.type === "SpawnAgent" && c.agentId === String(fork.id)),
      ).toEqual([]);
    } finally {
      if (ws) ws.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses the fork send after another replica took the runtime session over", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;
    try {
      const { runtimeId, mockRt, src, scaffold } = await setupFork(db, port);
      ws = mockRt.ws;
      const [inserted] = await db
        .insert(agents)
        .values({
          taskId: scaffold.taskId,
          roleId: scaffold.workerRoleId,
          state: "unknown",
          agentConfig: src.agentConfig,
          executionProjectId: src.executionProjectId,
          executionRepo: src.executionRepo,
          worktreePath: "",
          branchName: "",
          wireName: "dev_9",
          instanceIndex: 9,
        })
        .returning();
      const fork = must(inserted, "fork row");
      const claim = await claimForkAgentSpawn(db, { forkAgentId: fork.id, source: src });
      if (claim === "stale") throw new Error("fork claim went stale");

      // The takeover commits on another replica after the launch was prepared,
      // right at the send. This replica's socket stays open and its registry
      // still names the old session, so only the durable lock can refuse it.
      const commandsModule = await import("@/server/runtime/commands");
      const send = commandsModule.sendRuntimeCommand;
      const spy = checkedSpyOn(commandsModule, "sendRuntimeCommand").mockImplementation(
        async (...args) => {
          if (args[1].type === "SpawnAgent" && args[1].forkFrom) {
            await db
              .update(runtimes)
              .set({ activeConnectionId: crypto.randomUUID() })
              .where(eq(runtimes.id, runtimeId));
          }
          return send(...args);
        },
      );
      try {
        await expect(
          settleForkAgentSpawn(db, await dispatchForkAgentSpawn(db, claim)),
        ).rejects.toThrow(SessionSupersededError);
      } finally {
        spy.mockRestore();
      }
      expect(
        mockRt.commands.filter((c) => c.type === "SpawnAgent" && c.agentId === String(fork.id)),
      ).toEqual([]);
    } finally {
      if (ws) ws.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("queues removal for the launched fork when the capture fails after SpawnAgent", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;
    try {
      const { mockRt, src, session } = await setupFork(db, port, () =>
        Promise.resolve("source session copy failed"),
      );
      ws = mockRt.ws;

      const result = await mcpForkAgent(db, session, {
        source_agent_id: src.wireName,
        n: 1,
        assignments: ["assign1"],
      });

      const forkResult = must(result.forks[0], "fork result");
      expect(forkResult.status).toBe("failed");
      expect(forkResult.error).toBe("Internal server error");

      const fork = await forkRow(db, forkResult.agent_id);
      expect(fork.state).toBe("errored");
      expect(fork.stopReason).toBe(FORK_SETUP_FAILED_STOP_REASON);
      expect(fork.forkCleanupAttemptId).toBeNull();
      expect(
        await db.select().from(agentDataRemovals).where(eq(agentDataRemovals.agentId, fork.id)),
      ).toMatchObject([{ runtimeId: fork.runtimeId, agentId: fork.id, scope: "agent" }]);
      expect(
        await db.select().from(forkSpawnAttempts).where(eq(forkSpawnAttempts.agentId, fork.id)),
      ).toMatchObject([{ state: "failed", dueAt: null, claimToken: null, claimUntil: null }]);
      expect(
        mockRt.commands.filter((c) => c.type === "StopAgent" && c.agentId === String(fork.id)),
      ).toEqual([]);
    } finally {
      if (ws) ws.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("reports a fork stopped between capture and settlement as failed", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;
    try {
      // Reconciliation records the deliberate stop just before the capture
      // reaches the control plane.
      const { mockRt, src, session } = await setupFork(db, port, async (command) => {
        await db
          .update(agents)
          .set({
            state: "errored",
            intentionalStopAt: new Date(),
            stopReason: FORK_SETUP_FAILED_STOP_REASON,
          })
          .where(eq(agents.id, Number(command.agentId)));
        return null;
      });
      ws = mockRt.ws;

      const result = await mcpForkAgent(db, session, {
        source_agent_id: src.wireName,
        n: 1,
        assignments: ["assign1"],
      });

      const forkResult = must(result.forks[0], "fork result");
      expect(forkResult.status).toBe("failed");
      expect(forkResult.error).toContain("fork was stopped during setup");
      const fork = await forkRow(db, forkResult.agent_id);
      expect(fork.forkCleanupAttemptId).not.toBeNull();
      expect(mockRt.commands.filter((c) => c.type === "StopAgent")).toEqual([]);
    } finally {
      if (ws) ws.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects forking an adapter without fork support before creating rows", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;
    try {
      const { mockRt, src, session } = await setupFork(db, port);
      ws = mockRt.ws;
      await db
        .update(agents)
        .set({ agentConfig: { type: "opencode", model: "anthropic/claude-sonnet" } })
        .where(eq(agents.id, src.id));
      const before = await db.select({ id: agents.id }).from(agents);

      await expect(
        mcpForkAgent(db, session, {
          source_agent_id: src.wireName,
          n: 1,
          assignments: ["assign1"],
        }),
      ).rejects.toThrow("forking is not supported for adapter opencode");

      expect(await db.select({ id: agents.id }).from(agents)).toEqual(before);
      expect(mockRt.commands.filter((c) => c.type === "SpawnAgent")).toEqual([]);
    } finally {
      if (ws) ws.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("stores the Codex fork's provider thread id and resumes it after a stop", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;
    const providerThreadId = "01a124df-603d-7dc1-9e56-037811adec99";
    try {
      // The runtime reports the thread id `thread/fork` returned before it
      // reports the captured context, the order `codex.rs` emits them in.
      const { mockRt, src, session } = await setupFork(db, port, async (command) => {
        expect(command.sessionId).toBeUndefined();
        must(ws, "runtime ws").send(
          JSON.stringify(
            signalEnvelope({
              type: "SessionStarted",
              agentId: command.agentId,
              executionGeneration: command.executionGeneration,
              spawnIncarnationId: command.spawnIncarnationId,
              sessionId: providerThreadId,
              resumable: false,
            }),
          ),
        );
        await waitFor(
          async () => {
            const [row] = await db
              .select({ sessionId: agents.sessionId })
              .from(agents)
              .where(eq(agents.id, Number(command.agentId)));
            return row?.sessionId === providerThreadId ? true : null;
          },
          { message: "fork SessionStarted not persisted", timeout: 5000 },
        );
        return null;
      });
      ws = mockRt.ws;
      const initialAgents = await db.select().from(agents).where(eq(agents.taskId, src.taskId));
      const statuses = initialAgents.map((agent) => ({
        agentId: String(agent.id),
        state: "idle" as const,
        executionGeneration: agent.executionGeneration,
        spawnIncarnationId: agent.turnIncarnationId ?? undefined,
        pid: agent.pid ?? undefined,
      }));
      ws.send(JSON.stringify(signalEnvelope(activeAgentsSignal(statuses))));
      await waitFor(
        async () => {
          const [cursor] = await db
            .select()
            .from(runtimeStateStreamCursors)
            .where(eq(runtimeStateStreamCursors.runtimeId, src.runtimeId ?? ""));
          return cursor?.epoch === TEST_STREAM_EPOCH ? true : null;
        },
        { message: "initial stream not admitted", timeout: 5000 },
      );

      await db
        .update(agents)
        .set({ agentConfig: { type: "codex", model: "gpt-5.5" } })
        .where(eq(agents.id, src.id));

      const result = await mcpForkAgent(db, session, {
        source_agent_id: src.wireName,
        n: 1,
        assignments: ["assign1"],
      });
      const forkResult = must(result.forks[0], "fork result");
      expect(forkResult.status).toBe("spawned");

      let fork = await forkRow(db, forkResult.agent_id);
      expect(fork.sessionId).toBe(providerThreadId);
      expect(fork.sessionProvisional).toBe(true);
      const forkSpawn = must(
        mockRt.commands.find(
          (c): c is SpawnAgentCommand => c.type === "SpawnAgent" && c.agentId === String(fork.id),
        ),
        "fork SpawnAgent",
      );
      expect(forkSpawn.forkFrom?.sessionId).toBe(src.sessionId);

      // Rollout materialized: the provider id becomes confirmed history.
      mockRt.ws.send(
        JSON.stringify(
          signalEnvelope({
            type: "SessionResumable",
            agentId: String(fork.id),
            executionGeneration: fork.executionGeneration,
            sessionId: providerThreadId,
          }),
        ),
      );
      await waitFor(
        async () => ((await forkRow(db, fork.wireName)).sessionProvisional ? null : true),
        { message: "SessionResumable not applied", timeout: 5000 },
      );

      // Idle TTL stop, then the respawn the next delivery triggers.
      await db
        .update(agents)
        .set({ state: "unknown", pid: null, intentionalStopAt: new Date(), stopReason: "idle_ttl" })
        .where(eq(agents.id, fork.id));
      expect(await respawnAgent(db, fork.id)).toBeUndefined();
      expect((await forkRow(db, fork.wireName)).state).toBe("unknown");
      await runEffectSweep(db, { kinds: ["runtime_spawn", "runtime_wake"] });

      const forkId = String(fork.id);
      const respawn = await waitFor(
        () =>
          mockRt.commands.find(
            (c): c is SpawnAgentCommand =>
              c.type === "SpawnAgent" && c.agentId === forkId && c !== forkSpawn,
          ) ?? null,
        { message: "respawn SpawnAgent not sent", timeout: 5000 },
      );
      fork = await forkRow(db, fork.wireName);
      expect(fork.sessionId).toBe(providerThreadId);
      expect(respawn.sessionId).toBe(providerThreadId);
      expect(respawn.forkFrom).toBeUndefined();
      expect(respawn.sessionResumePolicy ?? "required").toBe("required");
    } finally {
      if (ws) ws.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });
  it.each(["recover", "cancel_unleased", "cancel_leased"] as const)(
    "recovers or cancels a committed Claude credential reissue: %s",
    async (mode) => {
      const { db, pglite } = await createTestDatabase();
      const { port, close } = await startRuntimeWsTestServer();
      let ws: WebSocket | undefined;
      try {
        const { mockRt, src, session, scaffold } = await setupFork(db, port);
        ws = mockRt.ws;
        if (mode !== "recover")
          await startPauseFixtureProcesses(db, src.runtimeId ?? "", scaffold, src.id);
        const initialAgents = await db
          .select()
          .from(agents)
          .where(eq(agents.taskId, scaffold.taskId));
        ws.send(
          JSON.stringify(
            signalEnvelope(
              activeAgentsSignal(
                initialAgents.map((agent) => ({
                  agentId: String(agent.id),
                  state: "idle" as const,
                  executionGeneration: agent.executionGeneration,
                  spawnIncarnationId: agent.turnIncarnationId ?? undefined,
                  pid: agent.pid ?? undefined,
                })),
              ),
            ),
          ),
        );
        await waitFor(
          async () => {
            const [runtime] = await db
              .select({ epoch: runtimeStateStreamCursors.epoch })
              .from(runtimeStateStreamCursors)
              .where(eq(runtimeStateStreamCursors.runtimeId, src.runtimeId ?? ""));
            return runtime?.epoch === TEST_STREAM_EPOCH ? true : null;
          },
          { message: "initial stream not admitted", timeout: 5000 },
        );
        await db
          .delete(accountIntegrationProjects)
          .where(eq(accountIntegrationProjects.projectId, scaffold.projectId));
        await db.insert(accountIntegrations).values({
          id: ulid(),
          accountId: scaffold.accountId,
          provider: "github_app",
          externalId: "1777",
          displayName: "Fork installation",
          config: {
            targetLogin: "o",
            targetType: "Organization",
            repositorySelection: "selected",
            suspendedAt: null,
            boundByUserId: null,
            coverageSyncedAt: null,
            capabilities: {
              events: null,
              appPermissions: null,
              permissions: GITHUB_APP_OPERATION_PERMISSIONS.push,
              checkedAt: new Date().toISOString(),
            },
          },
          coverage: [{ repoId: "123", key: "o/r", fullName: "o/r" }],
        });
        const mint = vi
          .spyOn(getForgeTokenMinter(), "mintInstallationToken")
          .mockImplementation((_id, options) =>
            Promise.resolve({
              token: options?.fresh ? "replacement" : "initial",
              expiresAt: new Date(Date.now() + (options?.fresh ? 3600_000 : 30_000)),
              permissions: { contents: "read", metadata: "read" },
              repositoryIds: [123],
              repositorySelection: "selected",
            }),
          );
        await mcpForkAgent(db, session, {
          source_agent_id: src.wireName,
          n: 1,
          assignments: ["continue frozen work"],
        });
        const spawn = must(
          mockRt.commands.find(
            (c): c is SpawnAgentCommand => c.type === "SpawnAgent" && c.forkFrom !== undefined,
          ),
          "first fork",
        );
        const root = must((await db.select().from(forkSpawnAttempts))[0], "root attempt");
        expect(spawn.forkFrom).toMatchObject({ captureId: root.attemptId, reuseCapture: false });
        const frozenSource = spawn.forkFrom?.sessionId;
        await db
          .update(agents)
          .set({
            sessionId: crypto.randomUUID(),
            branchName: "source-advanced",
            state: "unknown",
            pid: null,
            intentionalStopAt: new Date(),
          })
          .where(eq(agents.id, src.id));
        ws.send(
          JSON.stringify(
            signalEnvelope({
              type: "SpawnFailed",
              agentId: spawn.agentId,
              executionGeneration: spawn.executionGeneration,
              spawnIncarnationId: spawn.spawnIncarnationId,
              error: "expired installation token",
              errorClass: "auth_rejected",
              failedRepoUrl: spawn.gitConfig?.repoUrl,
            }),
          ),
        );
        const replacement = await waitFor(
          async () => {
            const rows = await db
              .select()
              .from(forkSpawnAttempts)
              .where(eq(forkSpawnAttempts.state, "reissue_pending"));
            return rows[0] ?? null;
          },
          { message: "fork reissue not committed", timeout: 5000 },
        );
        expect(
          (
            await db
              .select()
              .from(forkSpawnAttempts)
              .where(eq(forkSpawnAttempts.attemptId, root.attemptId))
          )[0]?.state,
        ).toBe("superseded");
        if (mode !== "recover") {
          const job = createForkSpawnReissueJob(db);
          const claimed = mode === "cancel_leased" ? await job.claim(db, { limit: 1 }) : [];
          expect(claimed).toHaveLength(mode === "cancel_leased" ? 1 : 0);
          await pauseTaskExecution(db, {
            taskId: scaffold.taskId,
            userId: scaffold.userId,
            commandId: ulid(),
          });
          for (const item of claimed) await executeDueWorkItem(job, item);
          for (const attempt of [root, replacement]) {
            await completeForkContext(db, src.runtimeId ?? "", {
              attemptId: attempt.attemptId,
              agentId: attempt.agentId,
            });
            await completeForkContext(db, src.runtimeId ?? "", {
              attemptId: attempt.attemptId,
              agentId: attempt.agentId,
              error: "obsolete auth failure",
            });
          }
          const [cancelled] = await db
            .select()
            .from(forkSpawnAttempts)
            .where(eq(forkSpawnAttempts.attemptId, replacement.attemptId));
          expect(cancelled).toMatchObject({
            state: "cancelled",
            captureError: "cancelled: task paused",
            claimToken: null,
            claimUntil: null,
            dueAt: null,
            retryAttempts: 0,
          });
          const [destination] = await db
            .select()
            .from(agents)
            .where(eq(agents.id, replacement.agentId));
          expect(destination).toMatchObject({
            stopReason: "retired",
            pid: null,
            forkCleanupAttemptId: null,
            turnIncarnationId: replacement.incarnation,
          });
          expect(
            await db
              .select()
              .from(pendingAgentInputs)
              .where(eq(pendingAgentInputs.targetAgentId, replacement.agentId)),
          ).toEqual([]);
          expect(
            await db
              .select()
              .from(taskAgentResumeOwners)
              .where(eq(taskAgentResumeOwners.agentId, replacement.agentId)),
          ).toEqual([]);
          const ledger = await db
            .select()
            .from(taskPauseForkCancellations)
            .where(eq(taskPauseForkCancellations.taskId, scaffold.taskId));
          expect(ledger).toHaveLength(1);
          expect(ledger[0]).toMatchObject({
            rootAttemptId: root.attemptId,
            attemptId: replacement.attemptId,
          });
          await resumeTaskExecution(db, {
            taskId: scaffold.taskId,
            userId: scaffold.userId,
            commandId: ulid(),
          });
          expect(await job.claim(db, { limit: 1 })).toEqual([]);
          expect(
            mockRt.commands.filter((c) => c.type === "SpawnAgent" && c.agentId === spawn.agentId),
          ).toHaveLength(1);
          expect(await db.select().from(todos).where(eq(todos.targetAgentId, src.id))).toEqual([]);
          return;
        }
        // An obsolete failure cannot settle the replacement or its capture waiter.
        ws.send(
          JSON.stringify(
            signalEnvelope({
              type: "ForkContextFailed",
              agentId: spawn.agentId,
              attemptId: root.attemptId,
              error: "old attempt",
            }),
          ),
        );
        await db
          .update(runtimes)
          .set({ maxAgents: 1 })
          .where(eq(runtimes.id, src.runtimeId ?? ""));
        const job = createForkSpawnReissueJob(db);
        const claimed = await job.claim(db, { limit: 1 });
        expect(claimed).toHaveLength(1);
        const item = must(claimed[0], "claimed replacement");
        await executeDueWorkItem(job, item);
        const [waiting] = await db
          .select()
          .from(forkSpawnAttempts)
          .where(eq(forkSpawnAttempts.attemptId, replacement.attemptId));
        expect(waiting).toMatchObject({
          state: "waiting_slot",
          retryAttempts: 0,
          retryFirstFailedAt: null,
          demandAt: root.demandAt,
          demandOrderId: root.demandOrderId,
          batchId: root.batchId,
        });
        expect(await db.select().from(forkSpawnAttempts)).toHaveLength(2);
        expect(
          (
            await forkRow(
              db,
              (await db.select().from(agents).where(eq(agents.id, root.agentId)))[0]?.wireName ??
                "",
            )
          ).state,
        ).toBe("unknown");
        await db
          .update(agents)
          .set({ state: "unknown", pid: null })
          .where(eq(agents.id, scaffold.coordinator.id));
        await db.transaction((tx) => wakeRuntimeSlotWaiters(tx, src.runtimeId ?? ""));
        const admission = createForkSlotAdmissionJob(db);
        const [resumed] = await admission.claim(db, { limit: 1 });
        await executeDueWorkItem(admission, must(resumed, "waiting credential reissue"));
        const sends = mockRt.commands.filter(
          (c): c is SpawnAgentCommand => c.type === "SpawnAgent" && c.agentId === spawn.agentId,
        );
        expect(sends).toHaveLength(2);
        expect(sends[1]?.forkFrom).toEqual({
          sessionId: frozenSource,
          agentId: String(src.id),
          attemptId: replacement.attemptId,
          captureId: root.attemptId,
          reuseCapture: true,
        });
        expect(sends[1]?.spawnIncarnationId).toBe(replacement.incarnation);
        expect(mint.mock.calls.map(([, options]) => options?.fresh === true)).toEqual([
          false,
          true,
        ]);
        expect(await job.claim(db, { limit: 1 })).toEqual([]);
        const fork = await forkRow(
          db,
          (await db.select().from(agents).where(eq(agents.id, root.agentId)))[0]?.wireName ?? "",
        );
        expect(fork.forkCleanupAttemptId).toBeNull();
        expect(fork.intentionalStopAt).toBeNull();
      } finally {
        if (ws) ws.close();
        await close();
        await destroyTestDatabase(pglite);
      }
    },
  );
});
