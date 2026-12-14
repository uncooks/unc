import { randomUUID } from "node:crypto";
import WebSocket from "./runtime-test-websocket";
import { eq } from "drizzle-orm";
import { runtimes } from "@/server/db/schema";
import {
  createTestDatabase,
  destroyTestDatabase,
  observeTestDatabase,
  type TestDb,
  type LoggedQuery,
} from "./db";
import { createTestRuntime } from "./runtime-fixtures";
import { signalEnvelope, TEST_RUNTIME_INSTANCE_ID } from "./runtime-signal";
import { startRuntimeWsTestServer, type RuntimeWsTestServerOptions } from "./runtime-ws-server";
import { waitFor } from "./assert";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { signalAckSchema } from "@/server/runtime/protocol";

interface RuntimeReadinessRig {
  db: TestDb;
  queries: LoggedQuery[];
  ws: WebSocket;
  runtimeId: string;
  connectionId: string;
  activeConnectionSeq: number;
  completed: string[];
  acks: string[];
  disconnect: () => Promise<void>;
  send: (signal: object) => string;
  /** Proves preceding frames reached their socket lanes, even with a parked signal handler. */
  flushFrames: () => Promise<void>;
  ping: (payload: Buffer) => Promise<void>;
}

export async function withRuntimeReadiness(
  run: (rig: RuntimeReadinessRig) => Promise<void>,
  options: RuntimeWsTestServerOptions = {},
): Promise<void> {
  resetRuntimeConnectionsForTests();
  const { pglite } = await createTestDatabase();
  const { db, queries } = observeTestDatabase(pglite);
  const completed: string[] = [];
  const pings: Buffer[] = [];
  const acks: string[] = [];
  let socketClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    socketClosed = resolve;
  });
  const server = await startRuntimeWsTestServer({
    ...options,
    afterSocketClosed: async () => {
      await options.afterSocketClosed?.();
      socketClosed();
    },
    afterSignal: async (signal, ctx) => {
      await options.afterSignal?.(signal, ctx);
      completed.push(ctx.signalId);
    },
    afterPing: async (...args) => {
      await options.afterPing?.(...args);
      pings.push(args[3]);
    },
  });
  let ws: WebSocket | undefined;
  try {
    const { runtimeId, apiKey } = await createTestRuntime(db, {
      accountId: randomUUID(),
    });
    const connectionId = randomUUID();
    ws = new WebSocket(`ws://127.0.0.1:${String(server.port)}/ws/runtime`);
    const socket = ws;
    socket.on("message", (raw: Buffer) => {
      const ack = signalAckSchema.safeParse(JSON.parse(raw.toString()));
      if (ack.success) acks.push(ack.data.signalId);
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    const send = (signal: object): string => {
      const signalId = randomUUID();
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
      version: "readiness-test",
      availableAdapters: [{ id: "claude", name: "Claude", models: [{ efforts: [], id: "opus" }] }],
    });
    await waitFor(() => completed.includes(handshakeId), {
      message: "readiness handshake completed",
    });
    await socket.waitForAdmission();
    // Read the immutable session tuple installed by proof verification.
    const [row] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
    const activeConnectionSeq = row?.activeConnectionSeq ?? undefined;
    if (activeConnectionSeq === undefined) throw new Error("handshake has no accepted sequence");
    const ping = async (payload: Buffer) => {
      const before = pings.length;
      socket.ping(payload);
      await waitFor(() => pings.length > before, { message: "production ping callback completed" });
      if (!pings[before]?.equals(payload)) throw new Error("ping completion payload mismatch");
    };
    await run({
      db,
      queries,
      ws: socket,
      runtimeId,
      connectionId,
      activeConnectionSeq,
      completed,
      acks,
      send,
      disconnect: async () => {
        socket.terminate();
        await closed;
      },
      ping,
      flushFrames: () => ping(Buffer.from(randomUUID())),
    });
  } finally {
    ws?.terminate();
    await server.close();
    await server.idle();
    await destroyTestDatabase(pglite);
  }
}
