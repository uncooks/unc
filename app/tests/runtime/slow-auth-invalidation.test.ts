import type { RawData as WsRawData } from "ws";
import { beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "../helpers/runtime-test-websocket";
import { eq } from "drizzle-orm";
import { runtimes } from "@/server/db/schema";
import { authenticateCliCommand, sendRuntimeCommand } from "@/server/runtime/commands";
import {
  controlPlaneToRuntimeMessageSchema,
  RUNTIME_PROTOCOL_VERSION,
  type ControlPlaneToRuntimeMessage,
  type RuntimeSignal,
} from "@/server/runtime/protocol";
import type { RuntimeSignalContext } from "@/server/runtime/connection";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { must, waitFor } from "../helpers/assert";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { activeAgentsSignal, signalEnvelope } from "../helpers/runtime-signal";
import { socketCheckpoint, startRuntimeWsTestServer } from "../helpers/runtime-ws-server";

const slowAuth = vi.hoisted(() => ({
  runtimeId: null as string | null,
  started: vi.fn(),
  resolve: null as ((accepted: boolean) => void) | null,
}));

vi.mock("@/server/kbs/admission-token", async () => {
  const actual = await vi.importActual<typeof import("@/server/kbs/admission-token")>(
    "@/server/kbs/admission-token",
  );
  return {
    ...actual,
    verifyAdmissionToken: vi.fn(async (token: string) => {
      const claims = await actual.verifyAdmissionToken(token);
      if (claims.sub !== slowAuth.runtimeId) return claims;
      slowAuth.started();
      const accepted = await new Promise<boolean>((resolve) => {
        slowAuth.resolve = resolve;
      });
      if (!accepted) throw new Error("invalid signature");
      return claims;
    }),
  };
});

function rawToUtf8(raw: WsRawData): string {
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
}

function handshakeMessage(runtimeId: string, apiKey: string, connectionId: string): string {
  return JSON.stringify(
    signalEnvelope({
      type: "Handshake",
      store: { encrypted: false, tokenKid: null },
      connectionId,
      runtimeId,
      apiKey,
      version: "test",
      availableAdapters: [{ id: "claude", name: "Claude", models: [] }],
    }),
  );
}

async function openSocket(port: number): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  return ws;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetRuntimeConnectionsForTests();
  slowAuth.runtimeId = null;
  slowAuth.resolve = null;
});

describe("runtime socket invalidation during slow authentication", () => {
  it("does not admit or service a socket invalidated by the auth deadline while auth is in flight", async () => {
    const { db, pglite } = await createTestDatabase();
    const seen: { signal: RuntimeSignal; ctx: RuntimeSignalContext }[] = [];
    const { port, close } = await startRuntimeWsTestServer({
      observeSignal: (signal, ctx) => {
        seen.push({ signal, ctx });
      },
      // Reading pauses while a Handshake verifies, so inbound frames cannot
      // invalidate a socket mid-auth. The deadline is what invalidates it here.
      admission: { limits: { authTimeoutMs: 1_500 } },
    });
    let authoritativeSocket: WebSocket | undefined;
    let invalidSocket: WebSocket | undefined;
    try {
      const accountId = crypto.randomUUID();
      const authoritative = await createTestRuntime(db, {
        accountId: accountId,
      });
      const rejected = await createTestRuntime(db, {
        accountId: accountId,
      });

      authoritativeSocket = await openSocket(port);
      const authoritativeConnectionId = crypto.randomUUID();
      authoritativeSocket.send(
        handshakeMessage(authoritative.runtimeId, authoritative.apiKey, authoritativeConnectionId),
      );
      await waitFor(
        async () => {
          const [row] = await db
            .select()
            .from(runtimes)
            .where(eq(runtimes.id, authoritative.runtimeId));
          return row?.status === "connected";
        },
        { message: "authoritative socket was not admitted" },
      );

      let receivedCommand: ControlPlaneToRuntimeMessage | undefined;
      const commandReceived = new Promise<void>((resolve) => {
        authoritativeSocket?.on("message", (raw) => {
          const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(rawToUtf8(raw)));
          if (!parsed.success) return;
          receivedCommand = parsed.data;
          resolve();
        });
      });
      const pendingOutcome = sendRuntimeCommand(
        authoritative.runtimeId,
        authenticateCliCommand("claude"),
        30_000,
      ).then(
        (ack) => ({ status: "resolved" as const, ack }),
        (error: Error) => ({ status: "rejected" as const, error }),
      );
      await commandReceived;
      const pendingCommand = must(receivedCommand, "pending command");

      slowAuth.runtimeId = rejected.runtimeId;
      invalidSocket = await openSocket(port);
      const invalidConnectionId = crypto.randomUUID();
      invalidSocket.send(
        handshakeMessage(rejected.runtimeId, rejected.apiKey, invalidConnectionId),
      );
      await waitFor(() => slowAuth.started.mock.calls.length === 1, {
        message: "authentication never entered the deferred verifier",
      });

      const closed = new Promise<void>((resolve) => {
        invalidSocket?.once("close", () => {
          resolve();
        });
      });
      // These frames wait behind the paused socket. Neither a queued signal nor
      // a forged ACK may survive the deadline invalidating it.
      invalidSocket.send(
        JSON.stringify(signalEnvelope(activeAgentsSignal([], invalidConnectionId))),
      );
      invalidSocket.send(
        JSON.stringify({
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: pendingCommand.commandId,
          accepted: false,
          error: "forged by invalidated socket",
        }),
      );

      await closed;
      slowAuth.resolve?.(true);
      await waitFor(
        async () => {
          const [row] = await db.select().from(runtimes).where(eq(runtimes.id, rejected.runtimeId));
          return row?.status === "disconnected" && row.connectedAt === null;
        },
        { message: "invalidated handshake still changed runtime connection state" },
      );

      expect(seen.filter(({ signal }) => signal.type === "Handshake")).toHaveLength(2);
      expect(seen.filter(({ signal }) => signal.type === "ActiveAgents")).toHaveLength(0);

      await expect(
        sendRuntimeCommand(rejected.runtimeId, authenticateCliCommand("claude"), 100),
      ).rejects.toThrow(`Runtime not connected: ${rejected.runtimeId}`);

      let pendingSettled = false;
      void pendingOutcome.then(() => {
        pendingSettled = true;
      });
      await socketCheckpoint(invalidSocket);
      expect(pendingSettled).toBe(false);

      authoritativeSocket.send(
        JSON.stringify({
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: pendingCommand.commandId,
          accepted: true,
        }),
      );
      await expect(pendingOutcome).resolves.toMatchObject({
        status: "resolved",
        ack: { accepted: true, commandId: pendingCommand.commandId },
      });

      const rejectedRow = must(
        (await db.select().from(runtimes).where(eq(runtimes.id, rejected.runtimeId)))[0],
        "rejected runtime",
      );
      expect(rejectedRow).toMatchObject({
        status: "disconnected",
        connectedAt: null,
      });
    } finally {
      // Release the verifier even when an assertion fails so server teardown
      // never retains an in-flight handshake promise.
      slowAuth.resolve?.(true);
      authoritativeSocket?.terminate();
      invalidSocket?.terminate();
      await close();
      await destroyTestDatabase(pglite);
    }
  });
});
