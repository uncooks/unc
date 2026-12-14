import { createServer, request as httpRequest } from "node:http";
import { handlePreviewRequest, handlePreviewUpgrade } from "@/server/preview/proxy";
import {
  signPreviewToken,
  serializePreviewCookie,
  previewCookieName,
} from "@/server/preview/token";
import { executeDispatchPolicy } from "@/server/runtime/dispatch-policy";
import { authorityForRuntime } from "@/server/runtime/connection";
import { eq } from "drizzle-orm";
import { withPreviewAgentForUser } from "@/server/preview/access";
import { bindPreviewViewer } from "@/server/preview/viewer-connection";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
/**
 * tRPC integration tests for `preview.createSession` and `preview.closeSession`.
 *
 * Covers the preview service discriminator:
 * - `service: "playwright"` mints a tunnel token bound to "playwright", emits
 *   `StartPreviewTunnel` with `service: "playwright"`, registers the viewer
 *   session under the `${agentId}:playwright` key.
 * - The default `service: "dev-server"` path is unchanged.
 * - `closeSession` removes the viewer session for the correct service.
 *
 * Strategy: `sendRuntimeCommand` is mocked and the mocked impl immediately
 * resolves the tunnel waiter (by extracting `tunnelId` from the command body)
 * so `createSession` does not time out waiting for a real WS.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import type { TestDb } from "../helpers/db";
import { getAuth } from "@/server/auth/auth";
import { accounts, projects, runtimes } from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { signUpAndCreateOrganization, scaffoldTask } from "../helpers/fixtures";
import { resetTunnelRegistryForTests } from "@/server/preview/tunnel-registry";
import { previewCoordinator, setPreviewCoordinatorForTests } from "@/server/preview";
import { verifyTunnelToken } from "@/server/preview/token";
import { PreviewTestSocket } from "../helpers/preview";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
import { _resetPreviewBaseHostCache } from "@/server/preview/host";
import type { RuntimeCommandBody } from "@/server/runtime/protocol";

// ---------------------------------------------------------------------------
// Module mocks (hoisted; imports of the mocked symbols come AFTER)
// ---------------------------------------------------------------------------

vi.mock("@/server/runtime/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
  isRuntimeConnected: vi.fn(() => true),
}));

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

import { sendRuntimeCommand } from "@/server/runtime/commands";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Wire the mock so that every StartPreviewTunnel call resolves its waiter. */
function mockSendRuntimeCommandAutoResolve() {
  vi.mocked(sendRuntimeCommand).mockClear();
  vi.mocked(sendRuntimeCommand).mockImplementation(
    async (_runtimeId: string, command: RuntimeCommandBody) => {
      if (command.type === "StartPreviewTunnel") {
        const admission = await previewCoordinator().state.admit(
          await verifyTunnelToken(command.token),
        );
        if (!admission) throw new Error("admission refused");
        await previewCoordinator().install(admission, new PreviewTestSocket().ws());
      }
      return Promise.resolve({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck" as const,
        commandId: "test",
        accepted: true,
      });
    },
  );
}

async function getViewerSessionCount(agentId: string, service: "dev-server" | "playwright") {
  const record = await previewCoordinator().state.read(agentId, service);
  return Object.keys(record?.viewers ?? {}).length;
}

async function adminCaller(db: TestDb) {
  const auth = await getAuth();
  const ts = String(Date.now()).slice(-8);
  const { headers, organizationId, userId } = await signUpAndCreateOrganization({
    auth,
    email: `preview-${ts}@example.com`,
    password: "password12345",
    handle: `pvusr${ts}`,
    organizationHandle: `pvorg${ts}`,
  });
  const ctx = await createTRPCContext(headers);
  ctx.db = db;
  return { caller: appRouter.createCaller(ctx), accountId: organizationId, userId };
}

async function seedRuntime(db: TestDb, accountId: string): Promise<string> {
  const runtimeId = crypto.randomUUID();
  await db.insert(runtimes).values({
    id: runtimeId,
    accountId,
    name: "rt",
    apiKeyHash: "x",
    status: "connected",
    availableAdapters: [{ id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] }],
  });
  await connectTestRuntime(db, runtimeId);
  return runtimeId;
}

// ---------------------------------------------------------------------------
// Test lifecycle
// ---------------------------------------------------------------------------

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

beforeEach(async () => {
  const created = await createTestDatabase();
  db = created.db;
  pglite = created.pglite;

  process.env.VITEST = "true";
  process.env.UNC_PUBLIC_URL = "http://127.0.0.1:3000";
  process.env.PREVIEW_BASE_HOST = "preview.example.com";
  _resetPreviewBaseHostCache();

  resetTunnelRegistryForTests();
  mockSendRuntimeCommandAutoResolve();
});

afterEach(async () => {
  await previewCoordinator().close();
  setPreviewCoordinatorForTests(undefined);
  resetTunnelRegistryForTests();
  _resetPreviewBaseHostCache();
  delete process.env.PREVIEW_BASE_HOST;
  await destroyTestDatabase(pglite);
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("preview.createSession — service discriminator", () => {
  it("playwright service: emits StartPreviewTunnel with service=playwright", async () => {
    const { caller, accountId, userId } = await adminCaller(db);
    const runtimeId = await seedRuntime(db, accountId);
    const scaffold = await scaffoldTask(db, {
      accountId,
      userId,
      withRuntime: { coordinatorRuntimeId: runtimeId },
    });

    const result = await caller.preview.createSession({
      agentId: scaffold.coordinator.id,
      service: "playwright",
    });

    expect(result.url).toContain(
      `${String(scaffold.coordinator.id)}-playwright.preview.example.com`,
    );
    expect(result.sessionId).toBeTruthy();

    // sendRuntimeCommand must have been called once with StartPreviewTunnel
    expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalledOnce();
    const [, commandArg] = vi.mocked(sendRuntimeCommand).mock.calls[0] as [
      string,
      RuntimeCommandBody,
    ];
    expect(commandArg.type).toBe("StartPreviewTunnel");
    const tunnelCmd = commandArg as { type: string; service: string; agentId: string };
    expect(tunnelCmd.service).toBe("playwright");
    expect(tunnelCmd.agentId).toBe(String(scaffold.coordinator.id));
  });

  it.each(["account", "project"] as const)(
    "refuses preview admission and existing viewer renewal during %s deletion",
    async (scope) => {
      const { caller, accountId, userId } = await adminCaller(db);
      const runtimeId = await seedRuntime(db, accountId);
      const scaffold = await scaffoldTask(db, {
        accountId,
        userId,
        withRuntime: { coordinatorRuntimeId: runtimeId },
      });
      const input = { agentId: scaffold.coordinator.id, service: "playwright" as const };
      const opened = await caller.preview.createSession(input);
      const viewer = new PreviewTestSocket();
      viewer.autoPong = false;
      const authorize = async () => {
        try {
          return await withPreviewAgentForUser(db, input.agentId, userId, () =>
            Promise.resolve(userId),
          );
        } catch {
          return null;
        }
      };
      await bindPreviewViewer(
        viewer.ws(),
        previewCoordinator(),
        { ...input, agentId: String(input.agentId), sessionId: opened.sessionId },
        authorize,
        (run) => withPreviewAgentForUser(db, input.agentId, userId, async () => run()),
      );
      if (scope === "account")
        await db
          .update(accounts)
          .set({ deletionStartedAt: new Date() })
          .where(eq(accounts.id, accountId));
      else
        await db
          .update(projects)
          .set({ canvasDeletionStartedAt: new Date() })
          .where(eq(projects.id, scaffold.projectId));
      const before = await getViewerSessionCount(String(input.agentId), input.service);
      vi.mocked(sendRuntimeCommand).mockClear();
      await expect(caller.preview.createSession(input)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      expect(await getViewerSessionCount(String(input.agentId), input.service)).toBe(before);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      const cookie = serializePreviewCookie(
        await signPreviewToken(
          { agentId: String(input.agentId), userId, service: input.service },
          "5m",
        ),
        previewCookieName(input.service),
      );
      const server = createServer((req, res) => {
        void handlePreviewRequest(req, res);
      });
      server.on("upgrade", handlePreviewUpgrade);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const address = server.address();
        if (!address || typeof address === "string")
          throw new Error("preview test server unavailable");
        const headers = { host: `${String(input.agentId)}-playwright.preview.example.com`, cookie };
        const response = await new Promise<number>((resolve, reject) => {
          const req = httpRequest({ hostname: "127.0.0.1", port: address.port, headers }, (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          });
          req.on("error", reject);
          req.end();
        });
        expect(response).toBe(401);
        const status = await new Promise<number>((resolve, reject) => {
          const req = httpRequest(
            {
              hostname: "127.0.0.1",
              port: address.port,
              headers: {
                ...headers,
                upgrade: "websocket",
                connection: "Upgrade",
                "sec-websocket-version": "13",
                "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
              },
            },
            (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            },
          );
          req.on("error", reject);
          req.end();
        });
        expect(status).toBe(401);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        });
      }
      await expect(authorize()).resolves.toBeNull();
      const record = await previewCoordinator().state.read(String(input.agentId), input.service);
      const authority = authorityForRuntime(runtimeId);
      if (!record || !authority) throw new Error("preview dispatch authority missing");
      const send = vi.fn();
      await expect(
        executeDispatchPolicy({ db, authority }, { kind: "preview-attempt", args: record }, send),
      ).rejects.toThrow();
      expect(send).not.toHaveBeenCalled();
      // A real pong runs the same authorization callback before extending the viewer lease.
      const nonce = viewer.pings.at(-1);
      if (!nonce) throw new Error("viewer did not ping");
      viewer.emit("pong", Buffer.from(nonce));
      for (let turn = 0; turn < 100 && viewer.readyState !== 3; turn++)
        await new Promise((resolve) => setTimeout(resolve, 1));
      expect(viewer.readyState).toBe(3);
      viewer.close();
    },
  );

  it("playwright service: viewer session registered under agentId:playwright key", async () => {
    const { caller, accountId, userId } = await adminCaller(db);
    const runtimeId = await seedRuntime(db, accountId);
    const scaffold = await scaffoldTask(db, {
      accountId,
      userId,
      withRuntime: { coordinatorRuntimeId: runtimeId },
    });

    await caller.preview.createSession({
      agentId: scaffold.coordinator.id,
      service: "playwright",
    });

    const agentIdStr = String(scaffold.coordinator.id);
    expect(await getViewerSessionCount(agentIdStr, "playwright")).toBe(1);
    // dev-server key must remain empty — no cross-service contamination
    expect(await getViewerSessionCount(agentIdStr, "dev-server")).toBe(0);
  });

  it("dev-server service (default): emits StartPreviewTunnel with service=dev-server", async () => {
    const { caller, accountId, userId } = await adminCaller(db);
    const runtimeId = await seedRuntime(db, accountId);
    const scaffold = await scaffoldTask(db, {
      accountId,
      userId,
      withRuntime: { coordinatorRuntimeId: runtimeId },
    });

    const result = await caller.preview.createSession({
      agentId: scaffold.coordinator.id,
      service: "dev-server",
    });

    // URL must NOT contain the -playwright subdomain
    expect(result.url).toContain(`${String(scaffold.coordinator.id)}.preview.example.com`);
    expect(result.url).not.toContain("-playwright");

    const [, commandArg] = vi.mocked(sendRuntimeCommand).mock.calls[0] as [
      string,
      RuntimeCommandBody,
    ];
    expect(commandArg.type).toBe("StartPreviewTunnel");
    const tunnelCmd = commandArg as { type: string; service: string };
    expect(tunnelCmd.service).toBe("dev-server");
  });

  it("dev-server service (default): viewer session registered under dev-server key", async () => {
    const { caller, accountId, userId } = await adminCaller(db);
    const runtimeId = await seedRuntime(db, accountId);
    const scaffold = await scaffoldTask(db, {
      accountId,
      userId,
      withRuntime: { coordinatorRuntimeId: runtimeId },
    });

    await caller.preview.createSession({
      agentId: scaffold.coordinator.id,
      service: "dev-server",
    });

    const agentIdStr = String(scaffold.coordinator.id);
    expect(await getViewerSessionCount(agentIdStr, "dev-server")).toBe(1);
    expect(await getViewerSessionCount(agentIdStr, "playwright")).toBe(0);
  });

  it("services are isolated: playwright and dev-server sessions tracked independently", async () => {
    const { caller, accountId, userId } = await adminCaller(db);
    const runtimeId = await seedRuntime(db, accountId);
    const scaffold = await scaffoldTask(db, {
      accountId,
      userId,
      withRuntime: { coordinatorRuntimeId: runtimeId },
    });
    const agentId = scaffold.coordinator.id;
    const agentIdStr = String(agentId);

    // Open dev-server session
    await caller.preview.createSession({ agentId, service: "dev-server" });
    expect(await getViewerSessionCount(agentIdStr, "dev-server")).toBe(1);
    expect(await getViewerSessionCount(agentIdStr, "playwright")).toBe(0);

    // Reset and open playwright session (tunnel registry was reset but we need a fresh registry state
    // because resetTunnelRegistryForTests was already called in beforeEach; just open playwright now)
    vi.mocked(sendRuntimeCommand).mockClear();
    mockSendRuntimeCommandAutoResolve();

    await caller.preview.createSession({ agentId, service: "playwright" });
    expect(await getViewerSessionCount(agentIdStr, "playwright")).toBe(1);
    // dev-server session is still 1 (not removed by playwright open)
    expect(await getViewerSessionCount(agentIdStr, "dev-server")).toBe(1);
  });

  it("derives development previews from the default public origin", async () => {
    // Clear all env vars that resolvePreviewBaseHost() falls back to
    const savedOrigin = process.env.UNC_PUBLIC_URL;
    delete process.env.PREVIEW_BASE_HOST;
    delete process.env.UNC_PUBLIC_URL;
    _resetPreviewBaseHostCache();

    const { caller, accountId, userId } = await adminCaller(db);
    const runtimeId = await seedRuntime(db, accountId);
    const scaffold = await scaffoldTask(db, {
      accountId,
      userId,
      withRuntime: { coordinatorRuntimeId: runtimeId },
    });

    try {
      const session = await caller.preview.createSession({
        agentId: scaffold.coordinator.id,
        service: "playwright",
      });
      expect(session.url).toContain("localhost");
    } finally {
      // Restore env
      if (savedOrigin !== undefined) process.env.UNC_PUBLIC_URL = savedOrigin;
      _resetPreviewBaseHostCache();
    }
  });
});

describe("preview.closeSession — service discriminator", () => {
  it("closeSession removes playwright viewer session", async () => {
    const { caller, accountId, userId } = await adminCaller(db);
    const runtimeId = await seedRuntime(db, accountId);
    const scaffold = await scaffoldTask(db, {
      accountId,
      userId,
      withRuntime: { coordinatorRuntimeId: runtimeId },
    });
    const agentId = scaffold.coordinator.id;
    const agentIdStr = String(agentId);

    const { sessionId } = await caller.preview.createSession({ agentId, service: "playwright" });
    expect(await getViewerSessionCount(agentIdStr, "playwright")).toBe(1);

    await caller.preview.closeSession({ agentId, sessionId, service: "playwright" });
    expect(await getViewerSessionCount(agentIdStr, "playwright")).toBe(0);
  });

  it("closeSession for playwright does not affect dev-server session count", async () => {
    const { caller, accountId, userId } = await adminCaller(db);
    const runtimeId = await seedRuntime(db, accountId);
    const scaffold = await scaffoldTask(db, {
      accountId,
      userId,
      withRuntime: { coordinatorRuntimeId: runtimeId },
    });
    const agentId = scaffold.coordinator.id;
    const agentIdStr = String(agentId);

    // Open both
    await caller.preview.createSession({ agentId, service: "dev-server" });
    vi.mocked(sendRuntimeCommand).mockClear();
    mockSendRuntimeCommandAutoResolve();
    const { sessionId: pwSessionId } = await caller.preview.createSession({
      agentId,
      service: "playwright",
    });

    expect(await getViewerSessionCount(agentIdStr, "dev-server")).toBe(1);
    expect(await getViewerSessionCount(agentIdStr, "playwright")).toBe(1);

    // Close only the playwright session
    await caller.preview.closeSession({ agentId, sessionId: pwSessionId, service: "playwright" });

    expect(await getViewerSessionCount(agentIdStr, "playwright")).toBe(0);
    expect(await getViewerSessionCount(agentIdStr, "dev-server")).toBe(1); // untouched
  });
});
