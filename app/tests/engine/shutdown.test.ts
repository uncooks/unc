/* eslint-disable @typescript-eslint/no-restricted-types -- test file uses double-cast for fake http.Server */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import type http from "node:http";
import { eq } from "drizzle-orm";
import { agents, events, runtimes } from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { createTestRuntime, seedWorkflowWithTwoAgents } from "../helpers/runtime-fixtures";

// ——— Mocks — established before any imports from the modules under test ———

vi.mock("@/server/runtime/connection", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
    "@/server/runtime/connection",
  );
  return {
    ...actual,
    localRuntimeSessionAuthorities: vi.fn(
      (): { runtimeId: string; authority: SessionAuthority }[] => [],
    ),
    rejectPendingCommandsForRuntime: vi.fn(),
    closeRuntimeWss: vi.fn(() => Promise.resolve()),
    isRuntimeConnected: vi.fn(() => false),
  };
});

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

vi.mock("@/server/ui/connection", async () => {
  const actual =
    await vi.importActual<typeof import("@/server/ui/connection")>("@/server/ui/connection");
  return {
    ...actual,
    closeUiWss: vi.fn(() => Promise.resolve()),
  };
});

vi.mock("@/server/ui/user-connection", async () => {
  const actual = await vi.importActual<typeof import("@/server/ui/user-connection")>(
    "@/server/ui/user-connection",
  );
  return {
    ...actual,
    closeUserWss: vi.fn(() => Promise.resolve()),
  };
});

// ——— Import mocked handles (after vi.mock declarations) ———

import {
  localRuntimeSessionAuthorities,
  closeRuntimeWss,
  rejectPendingCommandsForRuntime,
} from "@/server/runtime/connection";
import { replicaTestNetwork } from "../helpers/replica";
import { ReplicaTransport } from "@/server/replica/transport";
import { RuntimeReplicaRouter } from "@/server/replica/runtime";
import { newWireCommandId } from "@/server/runtime/command-id";
import { RUNTIME_PROTOCOL_VERSION, type CommandAckMessage } from "@/server/runtime/protocol";
import { sessionAuthority, type SessionAuthority } from "@/server/runtime/session-authority";
import { resetTelemetryFlushForTests } from "@/server/tracing/flush";
import { closeUiWss } from "@/server/ui/connection";
import { closeUserWss } from "@/server/ui/user-connection";
import {
  controlPlaneShutdown,
  shutdownGracefully,
  resetShutdownStateForTests,
  type ControlPlaneShutdownDeps,
} from "@/server/shutdown";
import { registerUserSubscriber, resetUserHubForTests } from "@/server/ui/user-hub";
import { resetInstanceNoticesForTests } from "@/server/notices/instance";
import type { WebSocket } from "ws";

// ——— Env ———

beforeAll(() => {
  process.env.VITEST = "true";
  process.env.MCP_SESSION_JWT_SECRET = "test-mcp-jwt-secret-min-16-chars!!";
});

// ——— Per-test resets ———

let originalExit: typeof process.exit;
let exitCodes: number[];

beforeEach(() => {
  vi.clearAllMocks();
  resetShutdownStateForTests();
  resetTelemetryFlushForTests();
  // Capture process.exit calls without actually exiting.
  exitCodes = [];
  // eslint-disable-next-line @typescript-eslint/unbound-method
  originalExit = process.exit;
  process.exit = ((code?: number) => {
    exitCodes.push(code ?? 0);
  }) as typeof process.exit;
});

afterEach(() => {
  process.exit = originalExit;
});

// ——— Helpers ———

/** Gives the runtime a live session and reports it as held by this process. */
async function holdLocally(db: TestDb, runtimeId: string, seq = 1): Promise<SessionAuthority> {
  const connectionId = crypto.randomUUID();
  await db
    .update(runtimes)
    .set({
      status: "connected",
      connectedAt: new Date(),
      activeConnectionId: connectionId,
      activeConnectionSeq: seq,
      connectionLeaseAt: new Date(),
    })
    .where(eq(runtimes.id, runtimeId));
  return sessionAuthority(runtimeId, connectionId, seq);
}

function makeFakeServer(): { server: http.Server; closeSpy: ReturnType<typeof vi.fn> } {
  const closeSpy = vi.fn((cb?: () => void) => {
    if (cb) cb();
  });
  const server = { close: closeSpy } as unknown as http.Server;
  return { server, closeSpy };
}

/** Custom-server shutdown dependencies with no-op local services around a real transport. */
function replicaShutdownDeps(
  transport: ReplicaTransport,
  runtimeReplicas: { close(): Promise<void> } = { close: () => Promise.resolve() },
): ControlPlaneShutdownDeps {
  return {
    uiMembershipInvalidations: { stop: () => undefined },
    scheduler: { stop: () => Promise.resolve() },
    closePreviewViewers: () => undefined,
    previews: { close: () => Promise.resolve() },
    runtimeReplicas,
    browserPublications: { close: () => Promise.resolve() },
    transport,
  };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

// ——— Tests ———

describe("shutdownGracefully", () => {
  it("marks runtime disconnected, sets agents unknown, appends RuntimeDisconnected event, closes all WSS", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: "acct-sd-001",
      });
      // This process holds the runtime's live session.
      const authority = await holdLocally(db, runtimeId);

      const { coordinatorAgentId, workerAgentId } = await seedWorkflowWithTwoAgents(db, {
        coordinatorRuntimeId: runtimeId,
        workerRuntimeId: runtimeId,
      });

      // Seed ephemeral runtime-local service state that must be cleared on disconnect,
      // otherwise the stale dev-server Globe / playwright monitor lingers on the unknown agent.
      await db
        .update(agents)
        .set({
          devServerUrl: "https://dev.example.test",
          playwrightSessions: [{ name: "pw-1", browser: "chromium", startedAt: 1_700_000_000_000 }],
        })
        .where(eq(agents.id, coordinatorAgentId));

      vi.mocked(localRuntimeSessionAuthorities).mockReturnValue([{ runtimeId, authority }]);

      const { server, closeSpy } = makeFakeServer();
      await shutdownGracefully(server);

      // Runtime row → disconnected
      const rt = (await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)).limit(1))[0];
      expect(rt?.status).toBe("disconnected");
      // connectedAt is preserved across disconnect (first-or-most-recent connection
      // timestamp; see the first-ever-handshake gate in signals/handshake.ts).
      expect(rt?.connectedAt).toBeInstanceOf(Date);

      // Agent row → unknown (coordinator used as representative)
      const agent = (
        await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1)
      )[0];
      expect(agent?.state).toBe("unknown");
      expect(agent?.pid).toBeNull();
      // Stale dev-server / playwright indicators are cleared so the UI drops the Globe + monitor.
      expect(agent?.devServerUrl).toBeNull();
      expect(agent?.playwrightSessions).toBeNull();

      // Each live process gets one immutable disconnect fact.
      const allEvents = await db.select().from(events);
      const disconnectEvents = allEvents.filter(
        (event) => event.eventType === "AgentLifecycleDisconnected",
      );
      expect(disconnectEvents).toHaveLength(2);
      expect(disconnectEvents.map((event) => event.agentId).sort()).toEqual(
        [coordinatorAgentId, workerAgentId].sort(),
      );

      // All three WSS close helpers called exactly once
      expect(vi.mocked(closeRuntimeWss)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(closeUiWss)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(closeUserWss)).toHaveBeenCalledTimes(1);

      // HTTP server.close() and process.exit(0) were called
      expect(closeSpy).toHaveBeenCalled();
      expect(exitCodes).toContain(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("second call is a no-op (idempotency)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: "acct-sd-002",
      });
      const authority = await holdLocally(db, runtimeId);
      await seedWorkflowWithTwoAgents(db, {
        coordinatorRuntimeId: runtimeId,
        workerRuntimeId: runtimeId,
      });

      vi.mocked(localRuntimeSessionAuthorities).mockReturnValue([{ runtimeId, authority }]);

      const { server } = makeFakeServer();

      // First call
      await shutdownGracefully(server);

      const disconnectEventsAfterFirst = (await db.select().from(events)).filter(
        (event) => event.eventType === "AgentLifecycleDisconnected",
      ).length;
      expect(disconnectEventsAfterFirst).toBe(2);
      expect(vi.mocked(closeRuntimeWss)).toHaveBeenCalledTimes(1);

      // Second call — should short-circuit immediately
      await shutdownGracefully(server);

      const disconnectEventsAfterSecond = (await db.select().from(events)).filter(
        (event) => event.eventType === "AgentLifecycleDisconnected",
      ).length;

      // No additional events were inserted
      expect(disconnectEventsAfterSecond).toBe(disconnectEventsAfterFirst);
      // closeRuntimeWss was NOT called again
      expect(vi.mocked(closeRuntimeWss)).toHaveBeenCalledTimes(1);
      // process.exit was called exactly once (second call short-circuited before exit)
      expect(exitCodes.length).toBe(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("pushes the restart notice to every connected browser before closing /ws/user", async () => {
    resetUserHubForTests();
    resetInstanceNoticesForTests();
    const sent: string[] = [];
    const ws = {
      readyState: 1,
      send: (text: string) => {
        sent.push(text);
      },
    };
    registerUserSubscriber(
      { membershipId: "m-1", accountId: "acc-1", userId: "u-1" },
      ws as unknown as WebSocket,
    );
    // What the socket had received at the moment the server closed it.
    let sentAtClose: string[] = [];
    vi.mocked(closeUserWss).mockImplementationOnce(() => {
      sentAtClose = [...sent];
      return Promise.resolve();
    });
    vi.mocked(localRuntimeSessionAuthorities).mockReturnValue([]);

    try {
      const { server } = makeFakeServer();
      await shutdownGracefully(server);

      expect(sentAtClose).toHaveLength(1);
      const frame = JSON.parse(sentAtClose[0] ?? "{}") as {
        type: string;
        accountId: string;
        notices: { key: string; kind: string; dismissible?: boolean }[];
      };
      expect(frame.type).toBe("noticesChanged");
      expect(frame.accountId).toBe("acc-1");
      expect(frame.notices).toEqual([
        expect.objectContaining({
          key: "serverRestarting:acc-1:restart",
          kind: "serverRestarting",
          dismissible: false,
        }),
      ]);
    } finally {
      resetUserHubForTests();
      resetInstanceNoticesForTests();
    }
  });

  it("closes only this process's sessions, each under its own authority", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const create = async (ownerId: string) =>
        (await createTestRuntime(db, { accountId: ownerId })).runtimeId;
      const local = await create("acct-sd-local");
      const remote = await create("acct-sd-remote");
      const taken = await create("acct-sd-taken");
      const localAuthority = await holdLocally(db, local);
      const remoteAuthority = await holdLocally(db, remote);
      const capturedAuthority = await holdLocally(db, taken);
      // Another process took `taken` over after this one captured its session.
      const takeover = await holdLocally(db, taken, 2);
      vi.mocked(localRuntimeSessionAuthorities).mockReturnValue([
        { runtimeId: local, authority: localAuthority },
        { runtimeId: taken, authority: capturedAuthority },
      ]);

      await shutdownGracefully(makeFakeServer().server);

      const row = async (id: string) =>
        (await db.select().from(runtimes).where(eq(runtimes.id, id)).limit(1))[0];
      expect(await row(local)).toMatchObject({ status: "disconnected", activeConnectionId: null });
      expect(await row(remote)).toMatchObject({
        status: "connected",
        activeConnectionId: remoteAuthority.connectionId,
      });
      expect(await row(taken)).toMatchObject({
        status: "connected",
        activeConnectionId: takeover.connectionId,
        activeConnectionSeq: 2,
      });
      expect(exitCodes).toEqual([0]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("replica relays across a simultaneous restart", () => {
  it("lets the socket owner settle an admitted relay before rejecting runtime ACKs", async () => {
    const { db, pglite } = await createTestDatabase();
    const network = replicaTestNetwork();
    const a = new ReplicaTransport(network.endpoint().io),
      b = new ReplicaTransport(network.endpoint().io);
    const routers: RuntimeReplicaRouter[] = [];
    try {
      const { runtimeId } = await createTestRuntime(db, { accountId: "acct-sd-relay-owner" });
      const authority = await holdLocally(db, runtimeId);
      vi.mocked(localRuntimeSessionAuthorities).mockReturnValue([{ runtimeId, authority }]);
      const presence = {
        runtimeId,
        connectionId: authority.connectionId,
        activeConnectionSeq: authority.activeConnectionSeq,
        capabilities: [],
        ready: true,
      };
      const entered = deferred();
      const runtimeAck = deferred<CommandAckMessage>();
      const owner = new RuntimeReplicaRouter(db, b, {
        sessions: () => [presence],
        validate: () => Promise.resolve(true),
        send: (request) => {
          entered.resolve();
          return runtimeAck.promise.then((ack) => ({
            ...ack,
            commandId: request.message.commandId,
          }));
        },
      });
      const caller = new RuntimeReplicaRouter(db, a, {
        sessions: () => [],
        validate: () => Promise.resolve(false),
        send: () => Promise.reject(new Error("Caller has no socket")),
      });
      routers.push(owner, caller);
      await a.start();
      await b.start();
      await owner.start();
      await caller.start();
      await vi.waitFor(() => {
        expect(caller.remote(runtimeId)).toBeDefined();
      });
      const commandId = newWireCommandId();
      const relayed = caller.send({
        runtimeId,
        timeoutMs: 60_000,
        requiredCapabilities: [],
        message: {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "command",
          commandId,
          command: {
            type: "FetchRepo",
            agentId: "42",
            repoUrl: "https://example.com/repo",
            verifiedOwner: {
              provider: "github",
              forgeOrigin: "https://example.com",
              repositoryId: "42",
            },
            gitToken: null,
            authScheme: null,
            branch: "main",
            deadlineMs: Date.now() + 15_000,
          },
        },
      });
      await entered.promise;

      // Both replicas shut down; B's relay handler unregisters in onShutdown.
      const settling = vi.spyOn(b, "settleInbound");
      const ownerShutdown = shutdownGracefully(
        makeFakeServer().server,
        controlPlaneShutdown(replicaShutdownDeps(b, owner)),
      );
      const callerPhases = controlPlaneShutdown(replicaShutdownDeps(a, caller));
      await callerPhases.onShutdown?.();
      await vi.waitFor(() => {
        expect(settling).toHaveBeenCalledOnce();
      });
      expect(rejectPendingCommandsForRuntime).not.toHaveBeenCalled();
      expect(closeRuntimeWss).not.toHaveBeenCalled();

      // The runtime ACKs after B's onShutdown; B is still holding its ACK path open.
      runtimeAck.resolve({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId,
        accepted: true,
      });
      expect(await relayed).toMatchObject({ commandId, accepted: true });
      await ownerShutdown;
      expect(rejectPendingCommandsForRuntime).toHaveBeenCalledExactlyOnceWith(runtimeId);
      expect(closeRuntimeWss).toHaveBeenCalledOnce();
      expect(b.isReady).toBe(false);
      expect(exitCodes).toEqual([0]);
      // A's HTTP drain finished once the relayed mutation answered.
      expect(a.isReady).toBe(true);
      await callerPhases.afterHttpDrain?.();
      expect(a.isReady).toBe(false);
    } finally {
      for (const router of routers) await router.close();
      await a.close();
      await b.close();
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps the caller's transport open until its HTTP drain completes", async () => {
    vi.mocked(localRuntimeSessionAuthorities).mockReturnValue([]);
    const network = replicaTestNetwork();
    const a = new ReplicaTransport(network.endpoint().io),
      b = new ReplicaTransport(network.endpoint().io);
    try {
      await a.start();
      await b.start();
      const entered = deferred();
      const handled = deferred();
      b.handle("command", async () => {
        entered.resolve();
        await handled.promise;
        return "accepted";
      });
      const result = a.request(b.id, "command", null, Date.now() + 60_000).then(
        (value) => value,
        (error: unknown) => error,
      );
      await entered.promise;
      const httpDrained = deferred();
      let drainHttp: (() => void) | undefined;
      const server = {
        close: (cb?: () => void) => {
          drainHttp = cb;
          httpDrained.resolve();
        },
      } as unknown as http.Server;
      const shutdown = shutdownGracefully(server, controlPlaneShutdown(replicaShutdownDeps(a)));
      await httpDrained.promise;
      await vi.waitFor(() => {
        expect(closeUserWss).toHaveBeenCalledOnce();
      });

      handled.resolve();
      expect(await result).toBe("accepted");
      await new Promise<void>((resolve) => setImmediate(resolve));
      // The transport stays ready until HTTP drains.
      expect(a.isReady).toBe(true);
      expect(exitCodes).toEqual([]);

      drainHttp?.();
      await shutdown;
      expect(a.isReady).toBe(false);
      expect(exitCodes).toEqual([0]);
    } finally {
      await a.close();
      await b.close();
    }
  });
});
