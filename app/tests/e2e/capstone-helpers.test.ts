import { sealBytes } from "@/server/kbs/hpke-node";
import { ADMISSION_POP_INFO, encodeBase64Url } from "@/lib/sealed-secret";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { ulid } from "ulid";
import { connectFakeRuntime } from "../../e2e/helpers/fake-runtime";
import { createE2eMcpClient, E2E_MCP_SESSION_JWT_SECRET } from "../../e2e/helpers/mcp";
import { isJsonObject, type JsonValue } from "@/lib/json-value";
import { verifyMcpJwt } from "@/server/mcp/auth";
import {
  RUNTIME_PROTOCOL_VERSION,
  commandAckSchema,
  admissionProofSchema,
  signalEnvelopeSchema,
  type RuntimeCommandBody,
  type RuntimeSignal,
} from "@/server/runtime/protocol";

afterEach(() => {
  delete process.env.MCP_SESSION_JWT_SECRET;
});

describe("capstone E2E helpers", () => {
  it("calls the real HTTP MCP surface with a verifiable session JWT", async () => {
    let observedClaims: Awaited<ReturnType<typeof verifyMcpJwt>> | undefined;
    let observedTool = "";
    const server = createServer((request, response) => {
      void (async () => {
        const authorization = request.headers.authorization;
        if (!authorization?.startsWith("Bearer ")) {
          response.writeHead(401).end();
          return;
        }
        observedClaims = await verifyMcpJwt(
          authorization.slice("Bearer ".length),
          E2E_MCP_SESSION_JWT_SECRET,
        );
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array));
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          params?: { name?: string; arguments?: JsonValue };
        };
        observedTool = body.params?.name ?? "";
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { content: [{ type: "text", text: "ok" }] },
          }),
        );
      })().catch(() => response.writeHead(500).end());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      const client = await createE2eMcpClient(`http://127.0.0.1:${String(port)}`, {
        sub: "coordinator",
        task: "task_41",
        projectId: "project-e2e",
        role: "coordinator",
        executionGeneration: 0,
      });
      await expect(client.callToolText("read")).resolves.toBe("ok");
      expect(observedTool).toBe("read");
      expect(observedClaims).toMatchObject({
        sub: "coordinator",
        task: "task_41",
        projectId: "project-e2e",
        role: "coordinator",
      });
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        }),
      );
    }
  });

  it("captures typed runtime commands before ack and emits correlated InputSent", async () => {
    const kbsRequests: string[] = [];
    const http = createServer((request, response) => {
      kbsRequests.push(request.url ?? "");
      response.setHeader("Content-Type", "application/json");
      if (request.url === "/api/kbs/v0/auth") {
        response.setHeader(
          "Set-Cookie",
          "kbs-session-id=fixture-session; Path=/api/kbs/v0; HttpOnly",
        );
        response.end(
          JSON.stringify({ nonce: Buffer.alloc(32, 7).toString("base64url"), "extra-params": "" }),
        );
      } else if (request.url === "/api/kbs/v0/attest") {
        response.end(
          JSON.stringify({
            token: "synthetic-admission-token",
            accountId: "fixture-account",
          }),
        );
      } else if (request.url === "/api/kbs/v0/resource/fixture-account/account-key/current") {
        response.end(JSON.stringify({ accountId: "fixture-account", keys: [] }));
      } else response.writeHead(404).end();
    });
    const wss = new WebSocketServer({ server: http });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const port = (http.address() as AddressInfo).port;
    const runtimeId = ulid();
    const commandId = ulid();
    let connected = false;
    let peer: WebSocket | undefined;
    const receivedSignals: RuntimeSignal[] = [];
    const acked = new Set<string>();
    const pop = new Uint8Array(32).fill(7);
    const admissionToken = "synthetic-admission-token";
    let stagedConnectionId = "";
    const serverErrors: string[] = [];
    wss.on("connection", (socket) => {
      peer = socket;
      socket.on("message", (raw) => {
        void (async () => {
          const text =
            typeof raw === "string"
              ? raw
              : Buffer.isBuffer(raw)
                ? raw.toString("utf8")
                : Buffer.from(raw as ArrayBuffer).toString("utf8");
          const json = JSON.parse(text) as JsonValue;
          const envelope =
            isJsonObject(json) && json.kind === "signal"
              ? signalEnvelopeSchema.safeParse(json)
              : undefined;
          if (envelope?.success) {
            receivedSignals.push(envelope.data.signal);
            if (envelope.data.signal.type === "Handshake") {
              const handshake = envelope.data.signal;
              if (handshake.admission.kind !== "local") throw new Error("Expected local admission");
              expect(handshake.admission.admissionToken).toBe("synthetic-admission-token");
              expect(handshake).not.toHaveProperty("apiKey");
              stagedConnectionId = handshake.connectionId;
              const popChallenge = await sealBytes(
                handshake.admission.runtimePublicKey,
                pop,
                ADMISSION_POP_INFO,
                handshake.connectionId,
              );
              socket.send(
                JSON.stringify({
                  v: RUNTIME_PROTOCOL_VERSION,
                  kind: "handshakeAck",
                  maxAgentFileBytes: 1024 * 1024 * 1024,
                  connectionId: handshake.connectionId,
                  popChallenge,
                }),
              );
            }
            if (
              envelope.data.signal.type !== "Handshake" &&
              envelope.data.signal.type !== "ActiveAgents"
            ) {
              socket.send(
                JSON.stringify({
                  v: RUNTIME_PROTOCOL_VERSION,
                  kind: "signalAck",
                  signalId: envelope.data.signalId,
                }),
              );
            }
            return;
          }
          const proof = admissionProofSchema.safeParse(json);
          if (proof.success) {
            expect(proof.data).toMatchObject({
              connectionId: stagedConnectionId,
              admissionToken,
              pop: encodeBase64Url(pop),
            });
            connected = true;
            return;
          }
          const ack = commandAckSchema.safeParse(json);
          if (ack.success) acked.add(ack.data.commandId);
        })().catch((error) => {
          serverErrors.push(String(error));
          socket.close();
        });
      });
    });
    const client = {
      account: { get: { query: () => Promise.resolve({ id: "fixture-account" }) } },
      runtime: {
        create: { mutate: () => Promise.resolve({ id: runtimeId, apiKey: "runtime-key" }) },
        list: { query: () => Promise.resolve([{ id: runtimeId, socketConnected: connected }]) },
        repositoryStatus: { query: () => Promise.resolve({ connected: true }) },
      },
    };

    const runtime = await connectFakeRuntime(client, `http://127.0.0.1:${String(port)}`, {
      ackCommands: true,
    });
    try {
      expect(kbsRequests).toEqual([
        "/api/kbs/v0/auth",
        "/api/kbs/v0/attest",
        "/api/kbs/v0/resource/fixture-account/account-key/current",
      ]);
      expect(serverErrors).toEqual([]);
      const command: Extract<RuntimeCommandBody, { type: "SendInput" }> = {
        type: "SendInput",
        agentId: "17",
        text: "deliver this",
        triggeringEventId: "event-correlation",
        expectedExecutionGeneration: 0,
        expectedSpawnIncarnationId: "00000000-0000-4000-8000-000000000017",
      };
      peer?.send(
        JSON.stringify({
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "command",
          commandId,
          command,
        }),
      );
      const captured = await runtime.waitForCommand(
        (candidate): candidate is typeof command => candidate.type === "SendInput",
      );
      await expect.poll(() => acked.has(commandId)).toBe(true);
      expect(captured).toEqual(command);
      expect(runtime.commands()).toHaveLength(1);

      await expect
        .poll(() => receivedSignals.some((candidate) => candidate.type === "ActiveAgents"))
        .toBe(true);
      const snapshot = receivedSignals.find(
        (candidate): candidate is Extract<RuntimeSignal, { type: "ActiveAgents" }> =>
          candidate.type === "ActiveAgents",
      );
      if (snapshot?.streamEpoch === undefined || snapshot.stateSequenceHighWater === undefined) {
        throw new Error("fake runtime did not establish an ordered state stream");
      }
      expect(snapshot.stateSequenceHighWater).toBe(0);

      await runtime.emitAgentSpawned(
        {
          type: "SpawnAgent",
          agentId: command.agentId,
          executionGeneration: 7,
          spawnIncarnationId: "00000000-0000-4000-8000-000000000017",
        },
        { pid: 4242, worktreePath: "/repos/worktrees/capstone/17" },
      );
      await expect
        .poll(() => receivedSignals.some((candidate) => candidate.type === "AgentSpawned"))
        .toBe(true);
      expect(receivedSignals).toContainEqual({
        type: "AgentSpawned",
        streamEpoch: snapshot.streamEpoch,
        stateSequence: snapshot.stateSequenceHighWater + 1,
        agentId: "17",
        executionGeneration: 7,
        spawnIncarnationId: "00000000-0000-4000-8000-000000000017",
        pid: 4242,
        worktreePath: "/repos/worktrees/capstone/17",
      });

      await runtime.sendSignal({
        type: "AgentStateChanged",
        agentId: "17",
        state: { newState: "idle" },
      });
      await expect
        .poll(() => receivedSignals.some((candidate) => candidate.type === "AgentStateChanged"))
        .toBe(true);
      expect(receivedSignals).toContainEqual({
        type: "AgentStateChanged",
        streamEpoch: snapshot.streamEpoch,
        stateSequence: snapshot.stateSequenceHighWater + 2,
        agentId: "17",
        executionGeneration: 7,
        spawnIncarnationId: "00000000-0000-4000-8000-000000000017",
        turnEpoch: 0,
        state: { newState: "idle" },
      });

      await runtime.sendSignal({
        type: "SubagentMessage",
        agentId: "17",
        subagentId: "subagent-rust-1",
        agentType: "rust",
        description: "Compile the runtime",
        prompt: "Run the focused tests.",
        response: "All focused tests passed.",
        tokenUsage: {
          inputTokens: 120,
          outputTokens: 40,
          cacheReadInputTokens: 10,
          cacheCreationInputTokens: 5,
        },
      });
      expect(receivedSignals).toContainEqual({
        type: "SubagentMessage",
        agentId: "17",
        executionGeneration: 7,
        spawnIncarnationId: "00000000-0000-4000-8000-000000000017",
        turnEpoch: 0,
        subagentId: "subagent-rust-1",
        agentType: "rust",
        description: "Compile the runtime",
        prompt: "Run the focused tests.",
        response: "All focused tests passed.",
        tokenUsage: {
          inputTokens: 120,
          outputTokens: 40,
          cacheReadInputTokens: 10,
          cacheCreationInputTokens: 5,
        },
      });

      await runtime.emitInputSentFor(captured, {
        timestamp: new Date("2026-08-10T00:00:00.000Z"),
      });
      await expect
        .poll(() => receivedSignals.some((candidate) => candidate.type === "InputSent"))
        .toBe(true);
      expect(receivedSignals).toContainEqual({
        type: "InputSent",
        agentId: "17",
        executionGeneration: 7,
        spawnIncarnationId: "00000000-0000-4000-8000-000000000017",
        turnEpoch: 0,
        text: "deliver this",
        timestamp: "2026-08-10T00:00:00.000Z",
        triggeringEventId: "event-correlation",
      });
    } finally {
      await runtime.close();
      await new Promise<void>((resolve, reject) => {
        wss.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
      await new Promise<void>((resolve, reject) =>
        http.close((error) => {
          if (error) reject(error);
          else resolve();
        }),
      );
    }
  });
});
