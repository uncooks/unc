import { IDLE_AGENT_PROCESS_TTL_MS } from "@/server/engine/idle-agent-rest";
import type { RawData as WsRawData } from "ws";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { drainPendingInputsForRuntime } from "@/server/engine/delivery";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { RuntimeGitProvider } from "@/server/git/provider";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonValueSchema } from "@/lib/json-value";
import { eq } from "drizzle-orm";
import WebSocket from "../helpers/runtime-test-websocket";
import {
  agents,
  runtimes,
  taskEffects,
  todos,
  runtimeStateStreamCursors,
} from "@/server/db/schema";
import { pauseTaskExecution, resumeTaskExecution } from "@/server/engine/task-pause";
import {
  forkSpawnAttempts,
  pendingAgentInputs,
  taskAgentResumeOwners,
  taskPauseForkCancellations,
} from "@/server/db/schema";
import { ulid } from "ulid";
import { mcpForkAgent } from "@/server/engine/plan";
import { flushBackgroundWork } from "@/server/engine/background";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import {
  controlPlaneToRuntimeMessageSchema,
  signalAckSchema,
  type RuntimeCommandBody,
} from "@/server/runtime/protocol";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { buildMcpSession } from "../helpers/fixtures";
import { FIXTURE_GIT_ROUTE, seedVerifiedGitTaskAgents } from "../helpers/verified-git-execution";
import { seedIdleDreamTask, restDreamAgents, dreamAgent } from "../helpers/idle-dream-wake";
import { startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import { signalEnvelope, activeAgentsSignal, TEST_STREAM_EPOCH } from "../helpers/runtime-signal";
import { waitFor } from "../helpers/assert";

function wsText(raw: WsRawData): string {
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
  return Buffer.concat(raw).toString("utf8");
}
type Spawn = Extract<RuntimeCommandBody, { type: "SpawnAgent" }>;
beforeEach(() => {
  vi.spyOn(RuntimeGitProvider.prototype, "probe").mockResolvedValue({
    gitProvider: "github",
    defaultBranch: "main",
    repoId: FIXTURE_GIT_ROUTE.verifiedOwner.repositoryId,
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  resetRuntimeConnectionsForTests();
});

describe("rested fork source Idle receipt ACK", () => {
  it.each(["complete", "pause_after_source_wake", "pause_after_first_capture"] as const)(
    "ACKs source Idle and fences late fork capture: %s",
    async (mode) => {
      const { db, pglite } = await createTestDatabase();
      const server = await startRuntimeWsTestServer();
      const s = await seedIdleDreamTask(db);
      if (!s.worker) throw new Error("missing source worker");
      let ws: WebSocket | undefined;
      const commands: RuntimeCommandBody[] = [];
      let forkDispatch: ReturnType<typeof runEffectSweep> | undefined;
      let dispatchDrained: Promise<object> | undefined;
      const acked = new Set<string>();
      const live = new Set([String(s.coordinator.id)]);
      try {
        await seedVerifiedGitTaskAgents(db, s);
        await db
          .update(runtimes)
          .set({
            status: "disconnected",
            activeConnectionId: null,
            activeConnectionSeq: 0,
            activeInstanceId: null,
            connectionLeaseAt: null,
          })
          .where(eq(runtimes.id, s.runtimeId));
        ws = new WebSocket(`ws://127.0.0.1:${String(server.port)}/ws/runtime`);
        const client = ws;
        await new Promise<void>((resolve, reject) => {
          client.once("open", resolve);
          client.once("error", reject);
        });
        client.on("message", (raw) => {
          const value = jsonValueSchema.parse(JSON.parse(wsText(raw)));
          const ack = signalAckSchema.safeParse(value);
          if (ack.success) {
            acked.add(ack.data.signalId);
            return;
          }
          const envelope = controlPlaneToRuntimeMessageSchema.safeParse(value);
          if (!envelope.success) return;
          const command = envelope.data.command;
          commands.push(command);
          const accepted =
            command.type !== "SpawnAgent" ||
            !command.forkFrom ||
            live.has(command.forkFrom.agentId);
          client.send(
            JSON.stringify({
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: envelope.data.commandId,
              accepted,
              ...(!accepted ? { error: "source supervisor is absent" } : {}),
            }),
          );
        });
        const connectionId = crypto.randomUUID();
        const handshakeId = crypto.randomUUID();
        client.send(
          JSON.stringify(
            signalEnvelope(
              {
                type: "Handshake",
                store: { encrypted: false, tokenKid: null },
                runtimeId: s.runtimeId,
                apiKey: s.apiKey,
                connectionId,
                instanceId: crypto.randomUUID(),
                version: "fork-ack-test",
                capabilities: [],
                availableAdapters: [
                  {
                    id: "claude",
                    name: "Claude",
                    models: [
                      { efforts: [], id: "opus" },
                      { efforts: [], id: "sonnet" },
                    ],
                  },
                ],
              },
              handshakeId,
            ),
          ),
        );
        await waitFor(
          async () =>
            (await db.select().from(runtimes).where(eq(runtimes.id, s.runtimeId)))[0]
              ?.activeConnectionId === connectionId
              ? true
              : null,
          { timeout: 5000, message: "Handshake accepted" },
        );
        const initial = await db.select().from(agents).where(eq(agents.taskId, s.taskId));
        const snapshotId = crypto.randomUUID();
        client.send(
          JSON.stringify(
            signalEnvelope(
              activeAgentsSignal(
                initial.map((agent) => ({
                  agentId: String(agent.id),
                  state: "idle",
                  pid: agent.pid,
                  executionGeneration: agent.executionGeneration,
                  spawnIncarnationId: agent.turnIncarnationId ?? "",
                  turnEpoch: agent.turnEpoch,
                })),
                connectionId,
              ),
              snapshotId,
            ),
          ),
        );
        await waitFor(
          async () =>
            (await dreamAgent(db, s.worker?.id ?? 0)).runtimeObservedAt?.getTime() !==
            s.idleSince.getTime()
              ? true
              : null,
          { timeout: 5000, message: "ActiveAgents installed" },
        );
        // The fixture's rest owner and exit leave the source physically absent.
        await restDreamAgents(
          db,
          [s.worker.id],
          new Date(Date.now() + IDLE_AGENT_PROCESS_TTL_MS + 1_000),
        );
        const result = await mcpForkAgent(
          db,
          buildMcpSession(s, "coordinator", { requirePlanApproval: false }),
          {
            source_agent_id: s.worker.wireName,
            n: 2,
            assignments: ["first capture work", "second capture work"],
            source_assignment: "source after both captures",
          },
        );
        expect(result.forks).toHaveLength(2);
        await runEffectSweep(db, { lane: "db" });
        await runEffectSweep(db, { lane: "runtime", runtimeId: s.runtimeId });
        const resumed = await waitFor(
          () => commands.find((c): c is Spawn => c.type === "SpawnAgent" && !c.forkFrom) ?? null,
          { timeout: 5000, message: "free source SpawnAgent" },
        );
        await waitFor(
          async () => {
            const [child] = (await db.select().from(taskEffects)).filter(
              (effect) => effect.effectKind === "runtime_wake",
            );
            return child?.state === "ambiguous" ? true : null;
          },
          { timeout: 5000, message: "wake stays unresolved before AgentSpawned" },
        );
        if (mode === "pause_after_source_wake") {
          await pauseTaskExecution(db, { taskId: s.taskId, userId: s.userId, commandId: ulid() });
          await runEffectSweep(db, { lane: "db" });
          await runEffectSweep(db, { lane: "runtime", runtimeId: s.runtimeId });
          await flushBackgroundWork();
          const attempts = await db
            .select()
            .from(forkSpawnAttempts)
            .where(eq(forkSpawnAttempts.taskId, s.taskId));
          expect(attempts).toHaveLength(2);
          expect(
            attempts.every(
              (a) => a.state === "cancelled" && a.captureError === "cancelled: task paused",
            ),
          ).toBe(true);
          for (const attempt of attempts) {
            expect(await dreamAgent(db, attempt.agentId)).toMatchObject({
              stopReason: "retired",
              forkCleanupAttemptId: null,
            });
            expect(
              await db
                .select()
                .from(pendingAgentInputs)
                .where(eq(pendingAgentInputs.targetAgentId, attempt.agentId)),
            ).toEqual([]);
          }
          expect(commands.filter((c) => c.type === "SpawnAgent" && c.forkFrom)).toEqual([]);
          expect(commands.filter((c) => c.type === "SendInput")).toEqual([]);
          expect(await db.select().from(todos).where(eq(todos.targetAgentId, s.worker.id))).toEqual(
            [],
          );
          expect(
            commands.filter(
              (c) =>
                c.type === "StopAgent" &&
                c.agentId === resumed.agentId &&
                c.expectedSpawnIncarnationId === resumed.spawnIncarnationId,
            ).length,
          ).toBeGreaterThan(0);
          return;
        }
        live.add(resumed.agentId);
        const spawnedId = crypto.randomUUID();
        client.send(
          JSON.stringify(
            signalEnvelope(
              {
                type: "AgentSpawned",
                agentId: resumed.agentId,
                executionGeneration: resumed.executionGeneration,
                spawnIncarnationId: resumed.spawnIncarnationId,
                pid: 995,
                turnEpoch: 0,
                streamEpoch: TEST_STREAM_EPOCH,
                stateSequence: 1,
              },
              spawnedId,
            ),
          ),
        );
        await waitFor(() => (acked.has(spawnedId) ? true : null), {
          timeout: 5000,
          message: "AgentSpawned ACK",
        });
        const idleId = crypto.randomUUID();
        client.send(
          JSON.stringify(
            signalEnvelope(
              {
                type: "AgentStateChanged",
                agentId: resumed.agentId,
                executionGeneration: resumed.executionGeneration,
                spawnIncarnationId: resumed.spawnIncarnationId,
                state: { newState: "idle" },
                turnEpoch: 0,
                streamEpoch: TEST_STREAM_EPOCH,
                stateSequence: 2,
              },
              idleId,
            ),
          ),
        );
        // The runtime durable outbox cannot emit any later capture until this ACK.
        await waitFor(() => (acked.has(idleId) ? true : null), {
          timeout: 5000,
          message: "Idle ACK must precede ForkContextCaptured",
        });
        await runEffectSweep(db, { lane: "db" });
        forkDispatch = runEffectSweep(db, { lane: "runtime", runtimeId: s.runtimeId });
        dispatchDrained = Promise.allSettled([forkDispatch]);
        const forks = await waitFor(
          () => {
            const found = commands.filter(
              (c): c is Spawn => c.type === "SpawnAgent" && c.forkFrom !== undefined,
            );
            return found.length === 2 ? found : null;
          },
          { timeout: 5000, message: "both deferred fork commands" },
        );
        const sourceWork = () =>
          db
            .select()
            .from(todos)
            .where(eq(todos.targetAgentId, s.worker?.id ?? 0));
        expect(await sourceWork()).toHaveLength(0);
        const [first, second] = forks;
        if (!first?.forkFrom || !second?.forkFrom)
          throw new Error("missing fork capture identities");
        if (mode === "pause_after_first_capture") {
          const firstSpawnedId = crypto.randomUUID();
          client.send(
            JSON.stringify(
              signalEnvelope(
                {
                  type: "AgentSpawned",
                  agentId: first.agentId,
                  executionGeneration: first.executionGeneration,
                  spawnIncarnationId: first.spawnIncarnationId,
                  pid: 996,
                  turnEpoch: 0,
                  streamEpoch: TEST_STREAM_EPOCH,
                  stateSequence: 3,
                },
                firstSpawnedId,
              ),
            ),
          );
          await waitFor(() => (acked.has(firstSpawnedId) ? true : null), {
            timeout: 5000,
            message: "started first destination ACK",
          });
        }
        const firstId = crypto.randomUUID();
        client.send(
          JSON.stringify(
            signalEnvelope(
              {
                type: "ForkContextCaptured",
                agentId: first.agentId,
                attemptId: first.forkFrom.attemptId,
              },
              firstId,
            ),
          ),
        );
        await waitFor(() => (acked.has(firstId) ? true : null), {
          timeout: 5000,
          message: "first capture ACK",
        });
        await waitFor(
          async () =>
            (await dreamAgent(db, Number(first.agentId))).forkCleanupAttemptId === null
              ? true
              : null,
          { timeout: 5000, message: "first capture settlement" },
        );
        expect(await sourceWork()).toHaveLength(0);
        if (mode === "pause_after_first_capture") {
          await pauseTaskExecution(db, { taskId: s.taskId, userId: s.userId, commandId: ulid() });
          const [secondAttempt] = await db
            .select()
            .from(forkSpawnAttempts)
            .where(eq(forkSpawnAttempts.attemptId, second.forkFrom.attemptId));
          expect(secondAttempt).toMatchObject({
            state: "cancelled",
            captureError: "cancelled: task paused",
          });
          expect(await dreamAgent(db, Number(second.agentId))).toMatchObject({
            stopReason: "retired",
            forkCleanupAttemptId: null,
          });
          const owners = await db
            .select()
            .from(taskAgentResumeOwners)
            .where(eq(taskAgentResumeOwners.taskId, s.taskId));
          expect(owners.filter((o) => o.agentId === Number(first.agentId))).toMatchObject([
            { mode: "continue" },
          ]);
          expect(owners.filter((o) => o.agentId === Number(second.agentId))).toEqual([]);
        }
        const secondId = crypto.randomUUID();
        client.send(
          JSON.stringify(
            signalEnvelope(
              {
                type: "ForkContextCaptured",
                agentId: second.agentId,
                attemptId: second.forkFrom.attemptId,
              },
              secondId,
            ),
          ),
        );
        await waitFor(() => (acked.has(secondId) ? true : null), {
          timeout: 5000,
          message: "second capture ACK",
        });
        await flushBackgroundWork();
        await forkDispatch;
        await drainPendingInputsForRuntime(db, s.runtimeId);
        if (mode === "pause_after_first_capture") {
          expect(await sourceWork()).toEqual([]);
          const [cancelled] = await db
            .select()
            .from(forkSpawnAttempts)
            .where(eq(forkSpawnAttempts.attemptId, second.forkFrom.attemptId));
          expect(cancelled?.state).toBe("cancelled");
          expect(
            await db
              .select()
              .from(pendingAgentInputs)
              .where(eq(pendingAgentInputs.targetAgentId, Number(second.agentId))),
          ).toEqual([]);
          const ledger = await db
            .select()
            .from(taskPauseForkCancellations)
            .where(eq(taskPauseForkCancellations.taskId, s.taskId));
          expect(ledger).toHaveLength(1);
          expect(ledger[0]?.rootAttemptId).toBe(second.forkFrom.attemptId);
          const resume = { taskId: s.taskId, userId: s.userId, commandId: ulid() };
          await resumeTaskExecution(db, resume);
          await resumeTaskExecution(db, resume);
          const notices = (
            await db
              .select()
              .from(pendingAgentInputs)
              .where(eq(pendingAgentInputs.taskId, s.taskId))
          ).filter((row) => row.kind === "fork_failure_notice");
          expect(notices).toHaveLength(1);
          expect(notices[0]?.payload).toContain(
            (await dreamAgent(db, Number(second.agentId))).wireName,
          );
          const replaySnapshotId = crypto.randomUUID();
          const snapshotRows = await db.select().from(agents).where(eq(agents.taskId, s.taskId));
          client.send(
            JSON.stringify(
              signalEnvelope(
                activeAgentsSignal(
                  snapshotRows.map((agent) => ({
                    agentId: String(agent.id),
                    state: "idle" as const,
                    pid: agent.pid ?? 998,
                    executionGeneration: agent.executionGeneration,
                    spawnIncarnationId: agent.turnIncarnationId ?? "",
                    turnEpoch: agent.turnEpoch,
                  })),
                  connectionId,
                  { streamEpoch: TEST_STREAM_EPOCH, stateSequenceHighWater: 4 },
                ),
                replaySnapshotId,
              ),
            ),
          );
          await waitFor(
            async () => {
              const [cursor] = await db
                .select()
                .from(runtimeStateStreamCursors)
                .where(eq(runtimeStateStreamCursors.runtimeId, s.runtimeId));
              return cursor?.sequence === 4 ? true : null;
            },
            { timeout: 5000, message: "retained reconnect snapshot committed high-water" },
          );
          await flushBackgroundWork();
          const afterSnapshot = (
            await db
              .select()
              .from(pendingAgentInputs)
              .where(eq(pendingAgentInputs.taskId, s.taskId))
          ).filter((row) => row.kind === "fork_failure_notice");
          expect(afterSnapshot.map((row) => row.id)).toEqual(notices.map((row) => row.id));
          expect((await dreamAgent(db, Number(second.agentId))).stopReason).toBe("retired");
          expect(
            commands.filter((c) => c.type === "SpawnAgent" && c.agentId === second.agentId),
          ).toHaveLength(1);

          expect(
            commands.filter(
              (c) => c.type === "SendInput" && c.text.includes("source after both captures"),
            ),
          ).toEqual([]);
          return;
        }
        const assignments = await sourceWork();
        expect(assignments).toHaveLength(1);
        expect(assignments[0]?.content).toBe("source after both captures");
        expect(
          commands.filter((c) => c.type === "SendInput" && c.agentId === resumed.agentId),
        ).toHaveLength(1);
        for (const fork of forks)
          expect((await dreamAgent(db, Number(fork.agentId))).forkCleanupAttemptId).toBeNull();
      } finally {
        ws?.terminate();
        await server.close();
        await dispatchDrained;
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    },
  );
});
