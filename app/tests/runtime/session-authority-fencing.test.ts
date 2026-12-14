import { connectTestRuntime } from "../helpers/runtime-fixtures";
import { beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "../helpers/runtime-test-websocket";
import { eq } from "drizzle-orm";
import { agents, events, runtimes } from "@/server/db/schema";
import type { RuntimeSignalContext } from "@/server/runtime/connection";
import type { RuntimeSignal } from "@/server/runtime/protocol";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { must, waitFor } from "../helpers/assert";
import { createTestRuntime, seedWorkflowWithTwoAgents } from "../helpers/runtime-fixtures";
import {
  activeAgentsSignal,
  signalEnvelope,
  testSignalContext,
  TEST_RUNTIME_INSTANCE_ID,
} from "../helpers/runtime-signal";
import { startRuntimeWsTestServer } from "../helpers/runtime-ws-server";

vi.mock("@/server/runtime/commands", async () => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
  };
});

vi.mock("@/server/engine/lifecycle", async () => {
  const actual = await vi.importActual<typeof import("@/server/engine/lifecycle")>(
    "@/server/engine/lifecycle",
  );
  return {
    ...actual,
    resumeInterruptedAgents: vi.fn(() => Promise.resolve()),
  };
});

import { sendRuntimeCommand } from "@/server/runtime/commands";
import { resumeInterruptedAgents } from "@/server/engine/lifecycle";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";

function handshakeMessage(runtimeId: string, apiKey: string, connectionId: string): string {
  return JSON.stringify(
    signalEnvelope({
      type: "Handshake",
      store: { encrypted: false, tokenKid: null },
      instanceId: TEST_RUNTIME_INSTANCE_ID,
      connectionId,
      runtimeId,
      apiKey,
      version: "test",
      availableAdapters: [{ id: "claude", name: "Claude", models: [] }],
    }),
  );
}

type HandshakenSocket = WebSocket & { connectionId: string };

async function connectAndHandshake(
  port: number,
  runtimeId: string,
  apiKey: string,
): Promise<HandshakenSocket> {
  const connectionId = crypto.randomUUID();
  const ws = Object.assign(new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`), {
    connectionId,
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  ws.send(handshakeMessage(runtimeId, apiKey, connectionId));
  return ws;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetRuntimeConnectionsForTests();
});

describe("ActiveAgents session-authority fencing", () => {
  it("abandons reconciliation after durable authority moves and preserves the newer session's state", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      await db.update(runtimes).set({ status: "connected" }).where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);
      const { coordinatorAgentId, workerAgentId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      // This is the state already written by the replacement session. Atomic
      // snapshot reconciliation must not partially commit either agent after
      // the stale handler loses authority.
      await db
        .update(agents)
        .set({ state: "dreaming", pid: 222, worktreePath: "/new-session" })
        .where(eq(agents.id, workerAgentId));

      let authorityChecks = 0;
      const ctx = testSignalContext({
        runtimeId,
        isSessionAuthoritative: () => ++authorityChecks < 3,
        acceptHandshake: () => {
          throw new Error("acceptHandshake must not run for ActiveAgents");
        },
      });
      const signal: RuntimeSignal = activeAgentsSignal([
        {
          agentId: String(coordinatorAgentId),
          state: "working",
          pid: 111,
          worktreePath: "/stale-first",
        },
        {
          agentId: String(workerAgentId),
          state: "idle",
          pid: 333,
          worktreePath: "/stale-overwrite",
        },
      ]);

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      const outcome = await handleRuntimeSignal(signal, ctx);
      expect(outcome.snapshotAdmission).toEqual({ accepted: false, reason: "authority_moved" });

      const coordinator = must(
        (await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)))[0],
        "coordinator",
      );
      expect(coordinator).toMatchObject({ state: "idle", pid: null, worktreePath: "/c" });

      const worker = must(
        (await db.select().from(agents).where(eq(agents.id, workerAgentId)))[0],
        "worker",
      );
      expect(worker).toMatchObject({
        state: "dreaming",
        pid: 222,
        worktreePath: "/new-session",
      });
      expect(
        await db.select().from(events).where(eq(events.eventType, "ActiveAgents")),
      ).toHaveLength(0);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      expect(resumeInterruptedAgents).not.toHaveBeenCalled();
      // The local probe and the legacy reconciliation entry check both pass.
      // The locked runtime tuple rejects the stale session before readiness,
      // so a third local authority probe is unnecessary.
      expect(authorityChecks).toBe(2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("drops a snapshot from a socket superseded by a newer session before it reaches the handler", async () => {
    const { db, pglite } = await createTestDatabase();
    const seen: { signal: RuntimeSignal; ctx: RuntimeSignalContext }[] = [];
    const { port, close, settle } = await startRuntimeWsTestServer({
      observeSignal: (signal, ctx) => {
        seen.push({ signal, ctx });
      },
    });
    let oldSocket: HandshakenSocket | undefined;
    let newSocket: HandshakenSocket | undefined;
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      oldSocket = await connectAndHandshake(port, runtimeId, apiKey);
      await waitFor(() => seen.filter(({ signal }) => signal.type === "Handshake").length === 1, {
        message: "first handshake never reached the handler",
      });
      await waitFor(
        async () => {
          const [runtime] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
          return runtime?.status === "connected";
        },
        { message: "first handshake was not accepted" },
      );

      newSocket = await connectAndHandshake(port, runtimeId, apiKey);
      await waitFor(() => seen.filter(({ signal }) => signal.type === "Handshake").length === 2, {
        message: "replacement handshake never reached the handler",
      });

      // A valid snapshot on the replacement socket proves acceptHandshake has
      // repointed the authoritative maps before the old socket attempts one.
      newSocket.send(
        JSON.stringify(signalEnvelope(activeAgentsSignal([], newSocket.connectionId))),
      );
      await waitFor(
        () => seen.filter(({ signal }) => signal.type === "ActiveAgents").length === 1,
        { message: "replacement snapshot never reached the handler" },
      );
      const afterReplacementSnapshot = seen.length;

      const staleSocket = oldSocket;
      const staleFrame = JSON.stringify(
        signalEnvelope(activeAgentsSignal([], staleSocket.connectionId)),
      );
      await new Promise<void>((resolve) => {
        try {
          // Attempt the stale write even when the server's close frame has
          // already landed; ws reports that state through this callback.
          staleSocket.send(staleFrame, () => {
            resolve();
          });
        } catch {
          resolve();
        }
      });

      await settle();
      expect(seen).toHaveLength(afterReplacementSnapshot);
      expect(seen.filter(({ signal }) => signal.type === "ActiveAgents")).toHaveLength(1);
    } finally {
      oldSocket?.terminate();
      newSocket?.terminate();
      await close();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("runtime authority gate lock budget", () => {
  it.each([
    ["0", "2s"],
    ["500ms", "500ms"],
    ["9s", "2s"],
  ])("caps %s without raising an existing lower bound", async (initial, expected) => {
    const { sql } = await import("drizzle-orm");
    const { lockRuntimeAuthorityGates } = await import("@/server/runtime/authority-gate");
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
      });
      await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT set_config('lock_timeout', ${initial}, true)`);
        await lockRuntimeAuthorityGates(tx, [runtimeId]);
        const result = await tx.execute<{ value: string }>(
          sql`SELECT current_setting('lock_timeout') AS value`,
        );
        expect(result.rows[0]?.value).toBe(expected);
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
