import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectGitRemotes, projects } from "@/server/db/schema";
import { flushBackgroundWork } from "@/server/engine/background";
import { insertProjectRemote, setDefaultProjectRemote } from "@/server/git/project-remotes";
import { getEnvelope, SECRET_NAMES } from "@/server/kbs/secrets-store";
import {
  controlPlaneToRuntimeMessageSchema,
  type RuntimeCommandBody,
} from "@/server/runtime/protocol";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import {
  seedPinnedGithubCredential,
  verifiedGitExecution,
} from "../helpers/verified-git-execution";
import * as delivery from "@/server/engine/delivery";
import * as telemetryPublications from "@/server/engine/task-telemetry-publication";
import { runtimeWebSocketDeps } from "@/server/runtime/signals";
import type { AppDb } from "@/server/db/client";
import { getColumns } from "drizzle-orm";
import { pendingAgentInputs, runtimeStateStreamCursors, tasks } from "@/server/db/schema";
import { beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "../helpers/runtime-test-websocket";
import { and, asc, eq, inArray } from "drizzle-orm";
import { agents, events, runtimes, runtimeSignalReceipts } from "@/server/db/schema";
import {
  invalidateRuntimeSocketAuthority,
  resetRuntimeConnectionsForTests,
  type RuntimeSignalContext,
} from "@/server/runtime/connection";
import {
  RUNTIME_PROTOCOL_VERSION,
  signalAckSchema,
  type RuntimeSignal,
} from "@/server/runtime/protocol";
import { loadLatestContextLengths } from "@/server/engine/task-views";
import { latestWorkingActivityFromUiEvents } from "@/lib/working-activity-from-ui-events";
import { uiEventWireFromRow } from "@/server/ui/event-wire";
import { insertTaskEventRow, publishInsertedTaskEvent } from "@/server/engine/events";
import {
  createTestDatabase,
  destroyTestDatabase,
  observeTestDatabase,
  type LoggedQuery,
  type TestDb,
} from "../helpers/db";
import {
  createTestRuntime,
  seedWorkflowWithTwoAgents,
  setRuntimeStateStream,
} from "../helpers/runtime-fixtures";
import {
  activeAgentsSignal,
  signalEnvelope,
  TEST_EXECUTION_IDENTITY,
  TEST_RUNTIME_INSTANCE_ID,
  TEST_STREAM_EPOCH,
} from "../helpers/runtime-signal";
import { startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import { must, waitFor } from "../helpers/assert";
import { makeGate } from "../helpers/db-gate";
import { scaffoldTask } from "../helpers/fixtures";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";

vi.mock("@/server/engine/events", { spy: true });

const TELEMETRY_TYPES = ["ContextLength", "TokenUsage", "AgentResponseDelta"] as const;
type TelemetryType = (typeof TELEMETRY_TYPES)[number];
const USAGE = {
  inputTokens: 120,
  outputTokens: 34,
  cacheReadInputTokens: 56,
  cacheCreationInputTokens: 78,
};
const IDENTITY = { ...TEST_EXECUTION_IDENTITY, executionGeneration: 1, turnEpoch: 2 };

function telemetry(type: TelemetryType, agentId: number): RuntimeSignal {
  const owner = { agentId: String(agentId), ...IDENTITY };
  switch (type) {
    case "ContextLength":
      return { type, ...owner, tokensUsed: 900, tokensMax: 200_000, compactions: 1 };
    case "TokenUsage":
      // TokenUsage is process-scoped and carries no turn identity on the wire.
      return {
        type,
        agentId: owner.agentId,
        executionGeneration: owner.executionGeneration,
        spawnIncarnationId: owner.spawnIncarnationId,
        usage: USAGE,
      };
    case "AgentResponseDelta":
      return { type, ...owner, responseId: 1, delta: "preview" };
  }
}

function spawnProgress(agentId: number, percent: number): RuntimeSignal {
  return {
    type: "SpawnProgress",
    agentId: String(agentId),
    executionGeneration: IDENTITY.executionGeneration,
    spawnIncarnationId: IDENTITY.spawnIncarnationId,
    phase: "cloning",
    percent,
  };
}

function stateSignal(
  agentId: number,
  stateSequence: number,
  detail: string,
): Extract<RuntimeSignal, { type: "AgentStateChanged" }> {
  return {
    type: "AgentStateChanged",
    agentId: String(agentId),
    ...IDENTITY,
    streamEpoch: TEST_STREAM_EPOCH,
    stateSequence,
    state: { newState: "working", activity: { type: "tool_call", detail } },
  };
}

interface PendingFetch {
  command: Extract<RuntimeCommandBody, { type: "FetchRepo" }>;
  ack: () => void;
}

interface Rig {
  projectId: string;
  accountId: string;
  fetches: PendingFetch[];
  db: TestDb;
  queries: LoggedQuery[];
  ws: WebSocket;
  runtimeId: string;
  connectionId: string;
  taskId: string;
  workerAgentId: number;
  coordinatorAgentId: number;
  acks: string[];
  seen: { signal: RuntimeSignal; ctx: RuntimeSignalContext }[];
  completed: string[];
  send: (signal: object, signalId?: string) => string;
  barrier: () => Promise<void>;
  settle: () => Promise<void>;
}

async function withRuntime(
  run: (rig: Rig) => Promise<void>,
  beforeSignal?: (signal: RuntimeSignal, ctx: RuntimeSignalContext) => void | Promise<void>,
  releaseBeforeCleanup?: () => void,
  holdFetches = false,
): Promise<void> {
  const { pglite } = await createTestDatabase();
  const { db, queries } = observeTestDatabase(pglite);
  const seen: Rig["seen"] = [];
  const completed: string[] = [];
  const { port, close, settle } = await startRuntimeWsTestServer({
    observeSignal: async (signal, ctx) => {
      seen.push({ signal, ctx });
      await beforeSignal?.(signal, ctx);
    },
    afterSignal: (_signal, ctx) => {
      completed.push(ctx.signalId);
    },
  });
  let ws: WebSocket | undefined;
  try {
    const { runtimeId, apiKey } = await createTestRuntime(db, {
      accountId: crypto.randomUUID(),
    });
    const seeded = await seedWorkflowWithTwoAgents(db, {
      workerRuntimeId: runtimeId,
      coordinatorRuntimeId: runtimeId,
      executionIdentity: IDENTITY,
    });
    const fetches: PendingFetch[] = [];
    if (holdFetches)
      await db
        .update(runtimes)
        .set({ accountId: seeded.accountId })
        .where(eq(runtimes.id, runtimeId));
    const connectionId = crypto.randomUUID();
    ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
    const socket = ws;
    const acks: string[] = [];
    socket.on("message", (raw) => {
      const text = Buffer.isBuffer(raw)
        ? raw.toString("utf8")
        : Array.isArray(raw)
          ? Buffer.concat(raw).toString("utf8")
          : Buffer.from(raw).toString("utf8");
      const frame = JSON.parse(text) as { kind?: string; commandId?: string };
      const ack = signalAckSchema.safeParse(frame);
      if (ack.success) acks.push(ack.data.signalId);
      if (frame.kind === "command" && frame.commandId) {
        const reply = () => {
          socket.send(
            JSON.stringify({
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: frame.commandId,
              accepted: true,
            }),
          );
        };
        if (holdFetches) {
          const { command } = controlPlaneToRuntimeMessageSchema.parse(frame);
          if (command.type === "FetchRepo") {
            fetches.push({ command, ack: reply });
            return;
          }
        }
        reply();
      }
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    const send = (signal: object, signalId = crypto.randomUUID()) => {
      socket.send(JSON.stringify(signalEnvelope(signal, signalId)));
      return signalId;
    };
    const handshakeId = send({
      type: "Handshake",
      store: { encrypted: false, tokenKid: null },
      runtimeId,
      apiKey,
      connectionId,
      instanceId: TEST_RUNTIME_INSTANCE_ID,
      version: "test",
      capabilities: [],
      availableAdapters: [{ id: "claude", name: "Claude", models: [{ efforts: [], id: "opus" }] }],
    });
    await waitFor(() => completed.includes(handshakeId), { message: "handshake did not complete" });
    const snapshotId = send(
      activeAgentsSignal(
        [
          { agentId: String(seeded.workerAgentId), ...IDENTITY, state: "working" },
          { agentId: String(seeded.coordinatorAgentId), ...IDENTITY, state: "idle" },
        ],
        connectionId,
        { streamEpoch: TEST_STREAM_EPOCH, stateSequenceHighWater: 9 },
      ),
    );
    await waitFor(() => completed.includes(snapshotId), { message: "snapshot did not complete" });
    const [runtime] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
    expect(runtime).toMatchObject({ activeConnectionId: connectionId });
    const [cursor] = await db
      .select()
      .from(runtimeStateStreamCursors)
      .where(eq(runtimeStateStreamCursors.runtimeId, runtimeId));
    expect(cursor?.sequence).toBe(9);
    queries.length = 0;
    seen.length = 0;
    completed.length = 0;
    vi.mocked(publishInsertedTaskEvent).mockClear();
    await run({
      db,
      queries,
      ws: socket,
      runtimeId,
      connectionId,
      ...seeded,
      fetches,
      acks,
      seen,
      completed,
      send,
      settle,
      // A durable ACK fences earlier work on this socket's messageChain.
      barrier: async () => {
        const id = send({ type: "AuthComplete", adapterType: "claude" });
        await waitFor(() => acks.includes(id), { message: "durable barrier did not ACK" });
        expect(socket.readyState).toBe(WebSocket.OPEN);
      },
    });
  } finally {
    releaseBeforeCleanup?.();
    ws?.terminate();
    await close();
    await destroyTestDatabase(pglite);
  }
}

async function telemetryRows(db: TestDb, agentId: number) {
  return db
    .select()
    .from(events)
    .where(and(eq(events.agentId, agentId), inArray(events.eventType, [...TELEMETRY_TYPES])))
    .orderBy(asc(events.id));
}

async function assertReceiptFree(rig: Rig, ids: string[]) {
  const receipts = await rig.db
    .select()
    .from(runtimeSignalReceipts)
    .where(
      and(
        eq(runtimeSignalReceipts.runtimeId, rig.runtimeId),
        inArray(runtimeSignalReceipts.signalId, ids),
      ),
    );
  expect(receipts).toEqual([]);
  expect(rig.acks.filter((id) => ids.includes(id))).toEqual([]);
}

beforeEach(() => {
  vi.mocked(publishInsertedTaskEvent).mockResolvedValue(false);
  resetRuntimeConnectionsForTests();
  vi.clearAllMocks();
});

function localCheckout(root: string, name: string, base: string) {
  const upstream = join(root, name);
  const checkout = join(root, name + "-checkout");
  function git(cwd: string, ...args: string[]) {
    return execFileSync(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.org",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd, encoding: "utf8" },
    ).trim();
  }
  git(root, "init", "-q", "-b", base, upstream);
  const advance = () => git(upstream, "commit", "-q", "--allow-empty", "-m", name);
  advance();
  git(root, "clone", "-q", upstream, checkout);
  git(checkout, "switch", "-qc", "feature");
  return {
    advance,
    refresh() {
      git(checkout, "fetch", "-q", "origin");
      const [ahead, behind] = git(
        checkout,
        "rev-list",
        "--left-right",
        "--count",
        "HEAD...origin/" + base,
      )
        .split(/\s+/)
        .map(Number);
      return { ahead, behind, baseBranch: base };
    },
  };
}

it("refreshes both live pinned histories across a default switch without waiting on sibling ACKs", async () => {
  const root = mkdtempSync(join(tmpdir(), "passive-fetch-"));
  vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
  try {
    await withRuntime(
      async (rig) => {
        const {
          db,
          accountId,
          projectId,
          runtimeId,
          taskId,
          coordinatorAgentId,
          workerAgentId,
          fetches,
        } = rig;
        const task = must((await db.select().from(tasks).where(eq(tasks.id, taskId)))[0], "task");
        const secondId = crypto.randomUUID();
        await createTaskWithLifecycle(db, {
          task: { ...task, id: secondId, number: 2, slug: "second" },
          commandId: "test:passive:second",
          ingress: "browser",
          receipt: { scope: "project", scopeId: projectId },
        });
        await installLegacyTaskStatusPreset(db, secondId, "running");
        const first = must(
          (await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)))[0],
          "agent",
        );
        const [second] = await db
          .insert(agents)
          .values({
            taskId: secondId,
            runtimeId,
            roleId: first.roleId,
            wireName: "coordinator",
            agentConfig: first.agentConfig,
            state: "idle",
            branchName: "feature",
            worktreePath: "/second",
            instanceIndex: 1,
            executionGeneration: IDENTITY.executionGeneration,
            turnIncarnationId: crypto.randomUUID(),
          })
          .returning();
        const sibling = must(second, "second coordinator");
        await seedAgentLifecycleProjection(db, sibling.id);
        async function pin(
          name: string,
          id: string,
          base: string,
          taskId: string,
          agent: typeof first,
        ) {
          const remote = await db.transaction((tx) =>
            insertProjectRemote(tx, {
              accountId,
              projectId,
              name,
              repoUrl: "https://github.com/o/" + name,
              gitProvider: "github",
              origin: "https://github.com",
              forgeRepoId: id,
              defaultBranch: base,
              state: "attached",
            }),
          );
          const pat = await seedPinnedGithubCredential(db, accountId, [remote]);
          const gitToken = must(
            await getEnvelope(db, {
              scope: "account",
              scopeId: pat,
              name: SECRET_NAMES.gitPatToken,
            }),
            "token",
          );
          const verifiedOwner = {
            provider: "github" as const,
            forgeOrigin: remote.origin,
            repositoryId: id,
          };
          const { executionRepo } = verifiedGitExecution(projectId, {
            repoUrl: remote.repoUrl,
            verifiedOwner,
          });
          await db
            .update(tasks)
            .set({ remoteId: remote.id, baseBranch: base, runtimeId })
            .where(eq(tasks.id, taskId));
          await db
            .update(agents)
            .set({
              branchName: "feature",
              pid: 123,
              executionProjectId: projectId,
              executionRepo: { ...executionRepo, defaultBranch: base },
            })
            .where(eq(agents.id, agent.id));
          const identity = {
            agentId: String(agent.id),
            executionGeneration: agent.executionGeneration,
            spawnIncarnationId: agent.turnIncarnationId,
          };
          return {
            remote,
            gitToken,
            verifiedOwner,
            identity,
            local: localCheckout(root, name, base),
          };
        }
        const a = await pin("r", "123", "stable/a", taskId, first);
        const b = await pin("other", "456", "stable/b", secondId, sibling);
        await db.transaction((tx) => setDefaultProjectRemote(tx, b.remote));
        await db
          .update(projectGitRemotes)
          .set({ defaultBranch: "new-base" })
          .where(eq(projectGitRemotes.projectId, projectId));
        await db
          .update(projects)
          .set({ repoUrl: null, defaultBranch: null, gitProvider: null, forgeRepoId: null })
          .where(eq(projects.id, projectId));
        a.local.advance();
        b.local.advance();
        b.local.advance();
        const hint = (repo: typeof a) => rig.send({ type: "RepoFetchDue", ...repo.identity });
        const ids = [hint(a)];
        await waitFor(() => fetches.length === 1, { message: "first fetch" });
        ids.push(hint(a), hint(b));
        await waitFor(() => fetches.length === 2, { message: "second fetch" });
        await rig.barrier();
        await assertReceiptFree(rig, ids);
        for (const [index, repo] of [a, b].entries()) {
          const { command, ack } = must(fetches[index], "missing refresh");
          expect(command).toMatchObject({
            agentId: repo.identity.agentId,
            repoUrl: repo.remote.repoUrl,
            verifiedOwner: repo.verifiedOwner,
            gitToken: repo.gitToken,
          });
          expect(command.deadlineMs).toBeTypeOf("number");
          expect(command.branch).toBeUndefined();
          const observed = repo.local.refresh();
          ack();
          const status = rig.send({
            type: "BranchStatus",
            ...repo.identity,
            branch: "feature",
            ...observed,
          });
          await waitFor(() => rig.completed.includes(status));
        }
        await flushBackgroundWork();
        expect(fetches).toHaveLength(2);
        const badge = async (id: number) =>
          (await db.select().from(agents).where(eq(agents.id, id)))[0]?.branchStatus;
        expect(await badge(first.id)).toEqual({ base: "stable/a", ahead: 0, behind: 1 });
        expect(await badge(sibling.id)).toEqual({ base: "stable/b", ahead: 0, behind: 2 });
        expect(await badge(workerAgentId)).toBeNull();
      },
      undefined,
      undefined,
      true,
    );
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

describe("runtime telemetry on the socket message chain", () => {
  it.each(TELEMETRY_TYPES)(
    "persists %s without a receipt or signalAck, including a repeated envelope",
    async (type) => {
      await withRuntime(async (rig) => {
        const signal = telemetry(type, rig.workerAgentId);
        if (type === "TokenUsage") {
          await rig.db
            .update(agents)
            .set({ turnEpoch: IDENTITY.turnEpoch + 1 })
            .where(eq(agents.id, rig.workerAgentId));
        }
        const id = rig.send(signal);
        rig.send(signal, id);
        await rig.barrier();
        const rows = await telemetryRows(rig.db, rig.workerAgentId);
        expect(rows).toHaveLength(2);
        expect(rows.map((row) => row.payload)).toEqual([signal, signal]);
        expect(rows.every((row) => row.source === "runtime" && row.taskId === rig.taskId)).toBe(
          true,
        );
        expect(
          vi
            .mocked(publishInsertedTaskEvent)
            .mock.calls.filter(([, row]) => row.eventType === type)
            .map(([, row]) => row.id),
        ).toEqual(rows.map((row) => row.id));
        expect(rig.seen.filter((entry) => entry.ctx.signalId === id)).toHaveLength(2);
        await assertReceiptFree(rig, [id]);
        if (type === "TokenUsage") {
          const [agent] = await rig.db
            .select()
            .from(agents)
            .where(eq(agents.id, rig.workerAgentId));
          expect(agent?.tokenUsage?.main).toEqual(USAGE);
          const update = must(
            rig.queries.find(
              (query) =>
                query.sql.startsWith('update "agents"') && query.sql.includes('"token_usage" ='),
            ),
            "TokenUsage update query",
          );
          expect(update.sql.split(" where ")[1]).toContain('"turn_incarnation_id"');
          expect(update.params).toContain(IDENTITY.spawnIncarnationId);
        }
      });
    },
  );

  it.each(TELEMETRY_TYPES)(
    "rejects stale spawn identity on %s and still accepts the current owner",
    async (type) => {
      await withRuntime(async (rig) => {
        const signal = telemetry(type, rig.workerAgentId);
        const staleId = rig.send({ ...signal, spawnIncarnationId: crypto.randomUUID() });
        await rig.barrier();
        expect(await telemetryRows(rig.db, rig.workerAgentId)).toEqual([]);
        const [before] = await rig.db.select().from(agents).where(eq(agents.id, rig.workerAgentId));
        expect(before?.tokenUsage).toBeNull();
        const currentId = rig.send(signal);
        await rig.barrier();
        expect((await telemetryRows(rig.db, rig.workerAgentId)).map((row) => row.payload)).toEqual([
          signal,
        ]);
        await assertReceiptFree(rig, [staleId, currentId]);
      });
    },
  );

  it.each(["ContextLength", "AgentResponseDelta"] as const)(
    "rejects stale turn identity on %s",
    async (type) => {
      await withRuntime(async (rig) => {
        const current = telemetry(type, rig.workerAgentId);
        const staleId = rig.send({ ...current, turnEpoch: IDENTITY.turnEpoch - 1 });
        const currentId = rig.send(current);
        await rig.barrier();
        expect((await telemetryRows(rig.db, rig.workerAgentId)).map((row) => row.payload)).toEqual([
          current,
        ]);
        await assertReceiptFree(rig, [staleId, currentId]);
      });
    },
  );

  it("does not apply queued usage to a same-generation replacement", async () => {
    const gate = makeGate();
    try {
      await withRuntime(
        async (rig) => {
          const oldId = rig.send(telemetry("TokenUsage", rig.workerAgentId));
          await gate.reached;
          const replacement = crypto.randomUUID();
          await rig.db
            .update(agents)
            .set({ turnIncarnationId: replacement })
            .where(eq(agents.id, rig.workerAgentId));
          gate.release();
          await rig.barrier();
          const [agent] = await rig.db
            .select()
            .from(agents)
            .where(eq(agents.id, rig.workerAgentId));
          expect(agent).toMatchObject({
            executionGeneration: IDENTITY.executionGeneration,
            turnIncarnationId: replacement,
            tokenUsage: null,
          });
          expect(await telemetryRows(rig.db, rig.workerAgentId)).toEqual([]);
          const currentId = rig.send({
            ...telemetry("TokenUsage", rig.workerAgentId),
            spawnIncarnationId: replacement,
          });
          await rig.barrier();
          expect(await telemetryRows(rig.db, rig.workerAgentId)).toHaveLength(1);
          const [updated] = await rig.db
            .select()
            .from(agents)
            .where(eq(agents.id, rig.workerAgentId));
          expect(updated?.tokenUsage?.main).toEqual(USAGE);
          await assertReceiptFree(rig, [oldId, currentId]);
        },
        async (signal) => {
          if (signal.type === "TokenUsage" && !gate.wasReached()) {
            gate.arrive();
            await gate.released;
          }
        },
        gate.release,
      );
    } finally {
      gate.release();
    }
  });

  it.each(TELEMETRY_TYPES)(
    "re-reads durable session authority before applying parked %s",
    async (type) => {
      const gate = makeGate();
      try {
        await withRuntime(
          async (rig) => {
            const id = rig.send(telemetry(type, rig.workerAgentId));
            await gate.reached;
            const context = must(
              rig.seen.find((entry) => entry.ctx.signalId === id),
              "parked context",
            ).ctx;
            // Local socket ownership remains intact. Only the durable authority changes.
            await rig.db
              .update(runtimes)
              .set({
                activeConnectionId: crypto.randomUUID(),
                activeConnectionSeq: 2,
              })
              .where(eq(runtimes.id, rig.runtimeId));
            expect(context.isSessionAuthoritative()).toBe(true);
            gate.release();
            await waitFor(() => rig.completed.includes(id), {
              message: "superseded telemetry did not return",
            });
            expect(await telemetryRows(rig.db, rig.workerAgentId)).toEqual([]);
            const [agent] = await rig.db
              .select()
              .from(agents)
              .where(eq(agents.id, rig.workerAgentId));
            expect(agent?.tokenUsage).toBeNull();
            await assertReceiptFree(rig, [id]);
          },
          async (signal) => {
            if (signal.type === type) {
              gate.arrive();
              await gate.released;
            }
          },
          gate.release,
        );
      } finally {
        gate.release();
      }
    },
  );

  it("keeps a delta behind an earlier durable tool_call and clears its activity", async () => {
    const gate = makeGate();
    try {
      await withRuntime(
        async (rig) => {
          rig.send(stateSignal(rig.workerAgentId, 10, "Read"));
          await gate.reached;
          const deltaId = rig.send(telemetry("AgentResponseDelta", rig.workerAgentId));
          // A pong proves the delta crossed the server transport while the handler is parked.
          await new Promise<void>((resolve) => {
            rig.ws.once("pong", () => {
              resolve();
            });
            rig.ws.ping();
          });
          expect(rig.seen.some((entry) => entry.ctx.signalId === deltaId)).toBe(false);
          gate.release();
          await rig.barrier();
          const rows = await rig.db
            .select()
            .from(events)
            .where(
              and(
                eq(events.agentId, rig.workerAgentId),
                inArray(events.eventType, ["AgentStateChanged", "AgentResponseDelta"]),
              ),
            )
            .orderBy(asc(events.id));
          expect(rows.map((row) => row.eventType)).toEqual([
            "AgentStateChanged",
            "AgentResponseDelta",
          ]);
          const wire = rows.map(uiEventWireFromRow);
          expect(
            latestWorkingActivityFromUiEvents(wire.slice(0, 1), rig.workerAgentId)?.activity,
          ).toEqual({ type: "tool_call", detail: "Read" });
          expect(latestWorkingActivityFromUiEvents(wire, rig.workerAgentId)).toBeNull();
          await assertReceiptFree(rig, [deltaId]);
        },
        async (signal) => {
          if (signal.type === "AgentStateChanged") {
            gate.arrive();
            await gate.released;
          }
        },
        gate.release,
      );
    } finally {
      gate.release();
    }
  });

  it("keeps a later durable tool_call after a delta", async () => {
    await withRuntime(async (rig) => {
      rig.send(telemetry("AgentResponseDelta", rig.workerAgentId));
      rig.send(stateSignal(rig.workerAgentId, 10, "Write"));
      await rig.barrier();
      const rows = await rig.db
        .select()
        .from(events)
        .where(
          and(
            eq(events.agentId, rig.workerAgentId),
            inArray(events.eventType, ["AgentStateChanged", "AgentResponseDelta"]),
          ),
        )
        .orderBy(asc(events.id));
      expect(rows.map((row) => row.eventType)).toEqual(["AgentResponseDelta", "AgentStateChanged"]);
      expect(
        latestWorkingActivityFromUiEvents(rows.map(uiEventWireFromRow), rig.workerAgentId)
          ?.activity,
      ).toEqual({ type: "tool_call", detail: "Write" });
    });
  });

  it("persists the positive context window before a count-only compaction reading", async () => {
    await withRuntime(async (rig) => {
      const positive = telemetry("ContextLength", rig.workerAgentId);
      const countOnly = { ...positive, tokensUsed: 0, tokensMax: 0, compactions: 3 };
      const ids = [rig.send(positive), rig.send(countOnly)];
      await rig.barrier();
      expect((await telemetryRows(rig.db, rig.workerAgentId)).map((row) => row.payload)).toEqual([
        positive,
        countOnly,
      ]);
      expect(await loadLatestContextLengths(rig.db, rig.taskId)).toEqual([
        { agentId: rig.workerAgentId, tokensUsed: 900, tokensMax: 200_000, compactions: 3 },
      ]);
      await assertReceiptFree(rig, ids);
    });
  });

  it("applies interleaved A/B ordered states and advances the shared cursor to 11", async () => {
    await withRuntime(async (rig) => {
      const ids = [
        rig.send(telemetry("TokenUsage", rig.workerAgentId)),
        rig.send(stateSignal(rig.workerAgentId, 10, "Read")),
        rig.send(telemetry("ContextLength", rig.coordinatorAgentId)),
        rig.send(stateSignal(rig.coordinatorAgentId, 11, "Write")),
      ];
      await rig.barrier();
      const rows = await rig.db
        .select()
        .from(events)
        .where(
          and(
            eq(events.taskId, rig.taskId),
            inArray(events.eventType, ["TokenUsage", "ContextLength", "AgentStateChanged"]),
          ),
        )
        .orderBy(asc(events.id));
      expect(rows.map((row) => [row.agentId, row.eventType])).toEqual([
        [rig.workerAgentId, "TokenUsage"],
        [rig.workerAgentId, "AgentStateChanged"],
        [rig.coordinatorAgentId, "ContextLength"],
        [rig.coordinatorAgentId, "AgentStateChanged"],
      ]);
      const projected = await rig.db
        .select()
        .from(agents)
        .where(inArray(agents.id, [rig.workerAgentId, rig.coordinatorAgentId]));
      expect(projected.map((agent) => agent.state)).toEqual(["working", "working"]);
      expect(projected.find((agent) => agent.id === rig.workerAgentId)?.tokenUsage?.main).toEqual(
        USAGE,
      );
      const [runtime] = await rig.db
        .select({
          ...getColumns(runtimes),
          epoch: runtimeStateStreamCursors.epoch,
          sequence: runtimeStateStreamCursors.sequence,
        })
        .from(runtimes)
        .leftJoin(runtimeStateStreamCursors, eq(runtimeStateStreamCursors.runtimeId, runtimes.id))
        .where(eq(runtimes.id, rig.runtimeId));
      expect(runtime?.sequence).toBe(11);
      expect(rig.acks).toContain(ids[1]);
      expect(rig.acks).toContain(ids[3]);
      await assertReceiptFree(rig, [
        must(ids[0], "A telemetry id"),
        must(ids[2], "B telemetry id"),
      ]);
    });
  });

  it("drops all queued telemetry when the socket authority is invalidated", async () => {
    const gate = makeGate();
    try {
      await withRuntime(
        async (rig) => {
          const blockerId = rig.send({ type: "AuthComplete", adapterType: "claude" });
          await gate.reached;
          const ids = TELEMETRY_TYPES.map((type) => rig.send(telemetry(type, rig.workerAgentId)));
          await new Promise<void>((resolve) => {
            rig.ws.once("pong", () => {
              resolve();
            });
            rig.ws.ping();
          });
          const [runtime] = await rig.db
            .select()
            .from(runtimes)
            .where(eq(runtimes.id, rig.runtimeId));
          invalidateRuntimeSocketAuthority(
            rig.runtimeId,
            rig.connectionId,
            must(must(runtime, "runtime").activeConnectionSeq, "active connection sequence"),
            "test revocation",
          );
          gate.release();
          await waitFor(() => rig.completed.includes(blockerId), {
            message: "parked handler did not return after invalidation",
          });
          await waitFor(() => rig.ws.readyState === WebSocket.CLOSED);
          expect(rig.seen.filter((entry) => ids.includes(entry.ctx.signalId))).toEqual([]);
          expect(await telemetryRows(rig.db, rig.workerAgentId)).toEqual([]);
          const [agent] = await rig.db
            .select()
            .from(agents)
            .where(eq(agents.id, rig.workerAgentId));
          expect(agent?.tokenUsage).toBeNull();
          await assertReceiptFree(rig, ids);
        },
        async (signal) => {
          if (signal.type === "AuthComplete") {
            gate.arrive();
            await gate.released;
          }
        },
        gate.release,
      );
    } finally {
      gate.release();
    }
  });

  it("drops a TokenUsage frame whose column update fails and keeps the socket open", async () => {
    await withRuntime(async (rig) => {
      await rig.db.execute(
        `ALTER TABLE agents ADD CONSTRAINT telemetry_test_usage_failure CHECK (token_usage IS NULL)`,
      );
      try {
        const id = rig.send(telemetry("TokenUsage", rig.workerAgentId));
        // A later durable frame still ACKs on the same socket.
        await rig.barrier();
        expect(rig.ws.readyState).toBe(WebSocket.OPEN);
        expect(rig.seen.some((entry) => entry.ctx.signalId === id)).toBe(true);
        expect(await telemetryRows(rig.db, rig.workerAgentId)).toEqual([]);
        const [agent] = await rig.db.select().from(agents).where(eq(agents.id, rig.workerAgentId));
        expect(agent?.tokenUsage).toBeNull();
        expect(
          vi
            .mocked(publishInsertedTaskEvent)
            .mock.calls.filter(([, row]) => row.eventType === "TokenUsage"),
        ).toEqual([]);
        await assertReceiptFree(rig, [id]);
      } finally {
        await rig.db.execute(`ALTER TABLE agents DROP CONSTRAINT telemetry_test_usage_failure`);
      }
    });
  });
});

describe("runtime disconnect isolation from telemetry publication", () => {
  it("disconnects with an unrelated task's persistently failing pending anchor", async () => {
    await withRuntime(async (rig) => {
      const other = await scaffoldTask(rig.db);
      const row = must(
        await insertTaskEventRow(rig.db, {
          taskId: other.taskId,
          agentId: other.coordinator.id,
          eventType: "ContextLength",
          source: "runtime",
          publication: "caller",
          payload: {
            type: "ContextLength",
            agentId: String(other.coordinator.id),
            tokensUsed: 900,
            tokensMax: 200_000,
            compactions: 0,
          },
        }),
        "pending telemetry anchor",
      );
      const publishRaw = vi.fn((_db: AppDb, _row: typeof row): Promise<void> =>
        Promise.reject(new Error("persistent membership failure")),
      );
      const publishUsage = vi.fn(() => Promise.resolve());
      const cleanup = vi.spyOn(runtimeWebSocketDeps, "onRuntimeSocketClosed");
      telemetryPublications.enqueueTaskTelemetryPublication(rig.db, row, publishRaw, publishUsage);
      try {
        // Exhaust retries immediately, leaving the committed anchor queued
        // without a timer before closing the authenticated socket.
        await expect(telemetryPublications.drainTaskTelemetryPublications()).rejects.toThrow(
          "persistent membership failure",
        );
        expect(publishRaw).toHaveBeenCalledTimes(3);
        expect(publishUsage).not.toHaveBeenCalled();
        rig.ws.terminate();
        await waitFor(
          async () => {
            const [runtime] = await rig.db
              .select()
              .from(runtimes)
              .where(eq(runtimes.id, rig.runtimeId));
            return runtime?.status === "disconnected";
          },
          { message: "pending telemetry blocked durable runtime disconnect" },
        );
        expect(cleanup).toHaveBeenCalledTimes(1);
        expect(cleanup.mock.calls[0]?.[0]).toBe(rig.runtimeId);
        expect(publishRaw).toHaveBeenCalledTimes(3);
        // Disconnect neither drains nor discards another task's pending anchor.
        await expect(rig.settle()).rejects.toThrow("persistent membership failure");
        expect(publishRaw).toHaveBeenCalledTimes(6);
        expect(publishRaw.mock.calls.every(([, anchor]) => anchor === row)).toBe(true);
      } finally {
        publishRaw.mockImplementation(() => Promise.resolve());
        await telemetryPublications.drainTaskTelemetryPublications();
        cleanup.mockRestore();
      }
      expect(publishUsage).toHaveBeenCalledTimes(1);
    });
  });

  it("runs durable socket cleanup when the global publication drain rejects", async () => {
    await withRuntime(async (rig) => {
      const cleanup = vi.spyOn(runtimeWebSocketDeps, "onRuntimeSocketClosed");
      const drain = vi
        .spyOn(telemetryPublications, "drainTaskTelemetryPublications")
        .mockRejectedValue(new Error("persistent membership failure"));
      try {
        await expect(rig.settle()).rejects.toThrow("persistent membership failure");
        drain.mockClear();
        rig.ws.terminate();
        await waitFor(
          async () => {
            const [runtime] = await rig.db
              .select()
              .from(runtimes)
              .where(eq(runtimes.id, rig.runtimeId));
            return runtime?.status === "disconnected";
          },
          { message: "publication drain rejection blocked durable runtime disconnect" },
        );
        expect(cleanup).toHaveBeenCalledTimes(1);
        expect(drain).not.toHaveBeenCalled();
      } finally {
        drain.mockRestore();
        cleanup.mockRestore();
      }
    });
  });
});

describe("runtime usage and push lanes", () => {
  it.each<RuntimeSignal>([
    { type: "ClaudeUsageReport", capturedAt: "2026-10-22T00:00:00.000Z" },
    { type: "CodexUsageReport", capturedAt: "2026-10-22T00:00:00.000Z" },
    { type: "GitPushFinished", pushId: crypto.randomUUID(), branch: "main" },
    { type: "PrePushHookStarted", pushId: crypto.randomUUID(), branch: "main", timeoutSecs: 30 },
    {
      type: "GitPushCredentialRenewalRequested",
      pushId: crypto.randomUUID(),
      renewalId: crypto.randomUUID(),
    },
  ])("held $type does not block a task, but ActiveAgents waits for it", async (signal) => {
    const gate = makeGate();
    try {
      await withRuntime(
        async (rig) => {
          const heldId = rig.send(signal);
          await gate.reached;
          const taskId = rig.send(telemetry("TokenUsage", rig.workerAgentId));
          await waitFor(() => rig.completed.includes(taskId));
          expect(rig.completed).not.toContain(heldId);
          const barrierId = rig.send(
            activeAgentsSignal(
              [
                { agentId: String(rig.workerAgentId), ...IDENTITY, state: "working" },
                { agentId: String(rig.coordinatorAgentId), ...IDENTITY, state: "idle" },
              ],
              rig.connectionId,
              { streamEpoch: TEST_STREAM_EPOCH, stateSequenceHighWater: 9 },
            ),
          );
          await new Promise<void>((resolve) => {
            rig.ws.once("pong", () => {
              resolve();
            });
            rig.ws.ping();
          });
          expect(rig.seen.some((entry) => entry.ctx.signalId === barrierId)).toBe(false);
          gate.release();
          await waitFor(() => rig.completed.includes(barrierId));
        },
        async (next) => {
          if (next.type === signal.type) {
            gate.arrive();
            await gate.released;
          }
        },
        gate.release,
      );
    } finally {
      gate.release();
    }
  });

  it("coalesces queued telemetry but keeps its positive context window", async () => {
    const gate = makeGate();
    try {
      await withRuntime(
        async (rig) => {
          rig.send(stateSignal(rig.workerAgentId, 10, "Read"));
          await gate.reached;
          const positive = telemetry("ContextLength", rig.workerAgentId);
          rig.send({ ...positive, tokensUsed: 100 });
          rig.send({ ...positive, tokensUsed: 200 });
          rig.send({ ...positive, tokensUsed: 0, tokensMax: 0, compactions: 2 });
          rig.send({ ...positive, tokensUsed: 0, tokensMax: 0, compactions: 3 });
          rig.send(telemetry("TokenUsage", rig.workerAgentId));
          rig.send(telemetry("TokenUsage", rig.workerAgentId));
          await new Promise<void>((resolve) => {
            rig.ws.once("pong", () => {
              resolve();
            });
            rig.ws.ping();
          });
          gate.release();
          await rig.barrier();
          const rows = await telemetryRows(rig.db, rig.workerAgentId);
          expect(rows.map((row) => row.payload)).toEqual([
            { ...positive, tokensUsed: 200 },
            { ...positive, tokensUsed: 0, tokensMax: 0, compactions: 3 },
            telemetry("TokenUsage", rig.workerAgentId),
          ]);
        },
        async (signal) => {
          if (signal.type === "AgentStateChanged") {
            gate.arrive();
            await gate.released;
          }
        },
        gate.release,
      );
    } finally {
      gate.release();
    }
  });
  it("runs SpawnProgress on its task lane, not behind a held runtime lane", async () => {
    const gate = makeGate();
    try {
      await withRuntime(
        async (rig) => {
          const heldId = rig.send({
            type: "ClaudeUsageReport",
            capturedAt: "2026-10-22T00:00:00.000Z",
          });
          await gate.reached;
          const progressId = rig.send(spawnProgress(rig.workerAgentId, 10));
          await waitFor(() => rig.completed.includes(progressId));
          expect(rig.completed).not.toContain(heldId);
          gate.release();
          await waitFor(() => rig.completed.includes(heldId));
        },
        async (signal) => {
          if (signal.type === "ClaudeUsageReport") {
            gate.arrive();
            await gate.released;
          }
        },
        gate.release,
      );
    } finally {
      gate.release();
    }
  });

  it("collapses queued SpawnProgress and RepoFetchDue to the latest per execution", async () => {
    const gate = makeGate();
    try {
      await withRuntime(
        async (rig) => {
          rig.send(stateSignal(rig.workerAgentId, 10, "Read"));
          await gate.reached;
          for (const percent of [10, 50, 90]) rig.send(spawnProgress(rig.workerAgentId, percent));
          const fetch = {
            type: "RepoFetchDue",
            agentId: String(rig.workerAgentId),
            executionGeneration: IDENTITY.executionGeneration,
            spawnIncarnationId: IDENTITY.spawnIncarnationId,
          };
          rig.send(fetch);
          rig.send(fetch);
          await new Promise<void>((resolve) => {
            rig.ws.once("pong", () => {
              resolve();
            });
            rig.ws.ping();
          });
          gate.release();
          await rig.barrier();
          const handled = rig.seen
            .map(({ signal }) => signal)
            .filter((signal) => signal.type === "SpawnProgress" || signal.type === "RepoFetchDue");
          expect(handled).toEqual([spawnProgress(rig.workerAgentId, 90), fetch]);
        },
        async (signal) => {
          if (signal.type === "AgentStateChanged") {
            gate.arrive();
            await gate.released;
          }
        },
        gate.release,
      );
    } finally {
      gate.release();
    }
  });

  it("absorbs queued activity-only working frames and ACKs them in order after the survivor commits", async () => {
    const gate = makeGate();
    const receiptAcks = new Map<string, string>();
    try {
      await withRuntime(
        async (rig) => {
          const held = rig.send({
            ...stateSignal(rig.workerAgentId, 10, "Read"),
            startedDeliveryId: crypto.randomUUID(),
          });
          await gate.reached;
          const superseded = rig.send(stateSignal(rig.workerAgentId, 11, "Edit"));
          const survivor = rig.send(stateSignal(rig.workerAgentId, 12, "Bash"));
          await new Promise<void>((resolve) => {
            rig.ws.once("pong", () => {
              resolve();
            });
            rig.ws.ping();
          });
          // The absorbed frame is not ACKed while its successor waits.
          expect(rig.acks).not.toContain(superseded);
          gate.release();
          await waitFor(() => rig.acks.includes(survivor));
          expect(rig.acks.filter((id) => [held, superseded, survivor].includes(id))).toEqual([
            held,
            superseded,
            survivor,
          ]);
          // Only the survivor reached the handler; the absorbed frame never re-applied.
          expect(
            rig.seen
              .filter(({ signal }) => signal.type === "AgentStateChanged")
              .map(({ ctx }) => ctx.signalId),
          ).toEqual([held, survivor]);
          const receipts = await rig.db
            .select()
            .from(runtimeSignalReceipts)
            .where(inArray(runtimeSignalReceipts.signalId, [superseded, survivor]));
          expect(receipts.map((row) => [row.signalId, row.result, row.stateSequence])).toEqual(
            expect.arrayContaining([
              [superseded, "completed", 11],
              [survivor, "completed", 12],
            ]),
          );
          expect(receipts).toHaveLength(2);
          await waitFor(async () => {
            const [cursor] = await rig.db
              .select()
              .from(runtimeStateStreamCursors)
              .where(eq(runtimeStateStreamCursors.runtimeId, rig.runtimeId));
            return cursor?.sequence === 12;
          });
          const [worker] = await rig.db
            .select()
            .from(agents)
            .where(eq(agents.id, rig.workerAgentId));
          expect(worker?.runtimeStreamSequence).toBe(12);

          // A replay of the absorbed frame after a lost ACK is exact, not re-applied.
          const before = rig.acks.length;
          rig.send(stateSignal(rig.workerAgentId, 11, "Edit"), superseded);
          await waitFor(() => rig.acks.length > before);
          expect(rig.acks.at(-1)).toBe(superseded);
          expect(receiptAcks.get(superseded)).toBe("replayed");
        },
        async (signal, ctx) => {
          if (signal.type !== "AgentStateChanged") return;
          const committed = ctx.onReceiptCommitted;
          ctx.onReceiptCommitted = (ack) => {
            receiptAcks.set(ctx.signalId, ack);
            committed?.(ack);
          };
          if (signal.stateSequence === 10) {
            gate.arrive();
            await gate.released;
          }
        },
        gate.release,
      );
    } finally {
      gate.release();
    }
  });

  it.each([
    ["sampled then unsampled", [{ rssBytes: 11 }, {}], [10, 11, 12], 11],
    ["sampled then sampled", [{ rssBytes: 11 }, { rssBytes: 12 }], [10, 12], 12],
    [
      "marked between sampled reports",
      [{ rssBytes: 11 }, { rssBytes: 12, resourceRefresh: true }, { rssBytes: 13 }],
      [10, 11, 12, 13],
      13,
    ],
  ] as const)(
    "preserves resource samples in the working queue: %s",
    async (_label, payloads, seenSequences, rssBytes) => {
      const gate = makeGate();
      await withRuntime(
        async (rig) => {
          await rig.db.update(agents).set({ pid: 1234 }).where(eq(agents.id, rig.workerAgentId));
          await seedAgentLifecycleProjection(rig.db, rig.workerAgentId);
          const held = rig.send({
            ...stateSignal(rig.workerAgentId, 10, "held"),
            startedDeliveryId: crypto.randomUUID(),
          });
          await gate.reached;
          const queued = payloads.map((payload, i) =>
            rig.send({
              ...stateSignal(rig.workerAgentId, 11 + i, "queued"),
              ...payload,
            }),
          );
          await new Promise<void>((resolve) => {
            rig.ws.once("pong", () => {
              resolve();
            });
            rig.ws.ping();
          });
          gate.release();
          await waitFor(() => queued.every((id) => rig.acks.includes(id)));
          const all = [held, ...queued];
          expect(rig.acks.filter((id) => all.includes(id))).toEqual(all);
          expect(
            rig.seen.flatMap(({ signal }) =>
              signal.type === "AgentStateChanged" ? [signal.stateSequence] : [],
            ),
          ).toEqual(seenSequences);
          const [row] = await rig.db.select().from(agents).where(eq(agents.id, rig.workerAgentId));
          expect(row).toMatchObject({ resourceUsage: { rssBytes, cpuPercent: null } });
        },
        async (signal) => {
          if (signal.type === "AgentStateChanged" && signal.stateSequence === 10) {
            gate.arrive();
            await gate.released;
          }
        },
        gate.release,
      );
    },
  );

  it("settles marked refreshes without a usage probe, and only versions a changed sample", async () => {
    let probes = 0;
    await withRuntime(
      async (rig) => {
        await rig.db.update(agents).set({ pid: 1234 }).where(eq(agents.id, rig.workerAgentId));
        await seedAgentLifecycleProjection(rig.db, rig.workerAgentId);
        const sample = {
          ...stateSignal(rig.workerAgentId, 10, "refresh"),
          rssBytes: 10,
          resourceRefresh: true,
        } as const;
        const journal = () =>
          rig.db.select().from(events).where(eq(events.agentId, rig.workerAgentId));
        const agent = async () =>
          (await rig.db.select().from(agents).where(eq(agents.id, rig.workerAgentId)))[0];
        const version = async () =>
          (await rig.db.select().from(tasks).where(eq(tasks.id, rig.taskId)))[0]?.cardChangeSeq;
        const before = await journal();
        const beforeVersion = await version();
        const send = async (signal: Extract<RuntimeSignal, { type: "AgentStateChanged" }>) => {
          const id = rig.send(signal);
          await waitFor(() => rig.acks.includes(id));
        };
        await send(sample);
        expect(await agent()).toMatchObject({
          resourceUsage: { rssBytes: 10, cpuPercent: null },
          runtimeStreamSequence: 10,
        });
        const changedVersion = await version();
        expect(changedVersion).toBeGreaterThan(beforeVersion ?? 0);
        await send({ ...sample, stateSequence: 11 });
        expect(await agent()).toMatchObject({ runtimeStreamSequence: 11 });
        expect(await version()).toBe(changedVersion);
        await waitFor(
          async () =>
            (
              await rig.db
                .select()
                .from(runtimeStateStreamCursors)
                .where(eq(runtimeStateStreamCursors.runtimeId, rig.runtimeId))
            )[0]?.sequence === 11,
        );
        await setRuntimeStateStream(rig.db, rig.runtimeId, { sequence: 12 });
        await send({ ...sample, stateSequence: 12, rssBytes: 99 });
        expect(await agent()).toMatchObject({
          resourceUsage: { rssBytes: 10, cpuPercent: null },
          runtimeStreamSequence: 11,
        });
        expect(await version()).toBe(changedVersion);
        expect(await journal()).toEqual(before);
        expect(probes).toBe(0);
      },
      (signal, ctx) => {
        if (signal.type === "AgentStateChanged" && signal.resourceRefresh) {
          ctx.scheduleBackground = () => {
            probes++;
          };
        }
      },
    );
  });
});

describe("ActiveAgents bounded-parallel task tails", () => {
  it("repairs another task while a task is held, without releasing the barrier", async () => {
    const held = makeGate();
    const otherRepaired = makeGate();
    let restore: (() => void) | undefined;
    try {
      await withRuntime(
        async (rig) => {
          const other = await seedWorkflowWithTwoAgents(rig.db, {
            workerRuntimeId: rig.runtimeId,
            coordinatorRuntimeId: rig.runtimeId,
            executionIdentity: IDENTITY,
          });
          // Claim reconciliation runs only for recipients with claimed input demand.
          // Both tasks need real claims for their independent repair barriers.
          const workers = await rig.db
            .select()
            .from(agents)
            .where(inArray(agents.id, [rig.workerAgentId, other.workerAgentId]));
          await rig.db.insert(pendingAgentInputs).values(
            workers.map((worker) => ({
              id: crypto.randomUUID(),
              taskId: worker.taskId,
              targetAgentId: worker.id,
              payload: "claimed input awaiting reconciliation",
              kind: "review_notice" as const,
              dispatchClaimedAt: new Date(),
              deliveryAttemptId: crypto.randomUUID(),
              sentSpawnIncarnationId: IDENTITY.spawnIncarnationId,
            })),
          );
          const rearm = delivery.rearmPendingInputClaimsForAgent;
          const spy = vi
            .spyOn(delivery, "rearmPendingInputClaimsForAgent")
            .mockImplementation(async (...args) => {
              if (args[1] === rig.workerAgentId) {
                held.arrive();
                await held.released;
              }
              if (args[1] === other.workerAgentId) otherRepaired.arrive();
              return rearm(...args);
            });
          restore = () => {
            spy.mockRestore();
          };
          const snapshot = rig.send(
            activeAgentsSignal(
              [
                { agentId: String(rig.workerAgentId), ...IDENTITY, state: "working" },
                { agentId: String(rig.coordinatorAgentId), ...IDENTITY, state: "idle" },
                { agentId: String(other.workerAgentId), ...IDENTITY, state: "working" },
                { agentId: String(other.coordinatorAgentId), ...IDENTITY, state: "idle" },
              ],
              rig.connectionId,
              { streamEpoch: TEST_STREAM_EPOCH, stateSequenceHighWater: 10 },
            ),
          );
          await held.reached;
          await otherRepaired.reached;
          const later = rig.send(telemetry("TokenUsage", other.workerAgentId));
          await new Promise<void>((resolve) => {
            rig.ws.once("pong", () => {
              resolve();
            });
            rig.ws.ping();
          });
          expect(rig.completed).not.toContain(snapshot);
          expect(rig.seen.some((entry) => entry.ctx.signalId === later)).toBe(false);
          held.release();
          await waitFor(() => rig.completed.includes(later));
        },
        undefined,
        held.release,
      );
    } finally {
      held.release();
      otherRepaired.release();
      restore?.();
    }
  });
});
