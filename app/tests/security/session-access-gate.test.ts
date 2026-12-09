import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { createServer } from "node:http";
import WebSocket from "ws";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { getAuth, resetAuthForTests } from "@/server/auth/auth";
import {
  registerAuthExtension,
  type AccessGateInput,
  type AccessGateDecision,
} from "@/server/auth/extensions";
import { resetServerEnvCache } from "@/env/server";
import { accounts, accountIntegrations, mcpOauthPending, sessions } from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { publicProcedure, protectedProcedure, router } from "@/server/trpc/init";
import { appRouter } from "@/server/trpc/router";
import { proxy } from "@/proxy";
import { GET as authGet, POST as authPost } from "@/app/api/auth/[...all]/route";
import { POST as bootstrap } from "@/app/api/account/bootstrap/route";
import { GET as trpcGet } from "@/app/api/trpc/[trpc]/route";
import { signArtifactReadToken } from "@/server/engine/artifact-file";
import { signUploadToken } from "@/server/engine/uploads";
import { POST as ensureActive } from "@/app/api/account/ensure-active/route";
import { GET as manifestCallback } from "@/app/api/admin/github-app/manifest/callback/route";
import { GET as githubSetup } from "@/app/api/integrations/github-app/setup/route";
import { GET as githubLinkError } from "@/app/api/onboarding/github/link-error/route";
import { POST as e2eForge } from "@/app/api/e2e/forge-oauth/route";
import { POST as upload } from "@/app/api/upload/route";
import { POST as images } from "@/app/api/images/route";
import { GET as artifactFile } from "@/app/api/artifact-file/[artifactId]/route";
import { GET as artifactImage } from "@/app/api/artifact-image/[artifactId]/route";
import { GET as uploadsFile } from "@/app/api/uploads/[id]/route";
import { GET as uploadFile } from "@/app/api/upload/[id]/route";
import { GET as taskEvents } from "@/app/api/task-events/[taskId]/route";
import { GET as sessionExport } from "@/app/api/session-export/[exportId]/download/route";
import { GET as diffPatch } from "@/app/api/diff-snapshot/[snapshotId]/patch/route";
import { GET as diffContent } from "@/app/api/diff-snapshot/[snapshotId]/content/route";
import { GET as mcpCallback } from "@/app/api/mcp-oauth/callback/route";
import { tryHandleUiUpgrade } from "@/server/ui/connection";
import { tryHandleUserUpgrade } from "@/server/ui/user-connection";
import { tryHandlePreviewViewerUpgrade } from "@/server/preview/viewer-connection";
import { uiSubscriberCountForTests } from "@/server/ui/hub";
import { resetUserHubForTests } from "@/server/ui/user-hub";
import { withPreviewAgentForUser } from "@/server/preview/access";
import { setPreviewCoordinatorForTests } from "@/server/preview";
import { previewReplicaPair } from "../helpers/preview";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, signUpAndCreateOrganization } from "../helpers/fixtures";
import { ulid } from "ulid";
const origin = "http://localhost:3000";
const redirected = "https://handoff.example.test/continue";
const registryKey = Symbol.for("unc.auth.extensions");
const allow = { kind: "allow" } as const;
const deny = { kind: "deny" } as const;
const redirect = { kind: "redirect", url: redirected } as const;

describe("session access gate", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"] | undefined;
  let headers: Headers;
  let userId: string;
  let organizationId: string;
  let sessionId: string;
  let previousRegistry: PropertyDescriptor | undefined;
  const gate =
    vi.fn<(input: AccessGateInput) => AccessGateDecision | Promise<AccessGateDecision>>();

  beforeEach(() => {
    previousRegistry = Object.getOwnPropertyDescriptor(globalThis, registryKey);
    Reflect.deleteProperty(globalThis, registryKey);
    resetAuthForTests();
    vi.stubEnv("UNC_PUBLIC_URL", origin);
    vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", "false");
    resetServerEnvCache();
    gate.mockReset().mockReturnValue(allow);
  });

  async function setup(register = true) {
    if (register) registerAuthExtension({ id: "test-access-gate", accessGate: gate });
    ({ db, pglite } = await createTestDatabase());
    ({ headers, userId, organizationId } = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "gate-user@example.com",
      password: "password12345",
      handle: "gate-user",
      organizationHandle: "gate-org",
    }));
    const session = await (await getAuth()).api.getSession({ headers });
    if (!session) throw new Error("Fixture session missing");
    sessionId = session.session.id;
    gate.mockClear();
  }

  afterEach(async () => {
    resetUserHubForTests();
    setPreviewCoordinatorForTests(undefined);
    vi.restoreAllMocks();
    Reflect.deleteProperty(globalThis, registryKey);
    if (previousRegistry) Object.defineProperty(globalThis, registryKey, previousRegistry);
    resetAuthForTests();
    vi.unstubAllEnvs();
    resetServerEnvCache();
    await destroyTestDatabase(pglite);
    pglite = undefined;
  });

  function lastSurface(surface: AccessGateInput["surface"]) {
    expect(gate).toHaveBeenLastCalledWith(expect.objectContaining({ userId, sessionId, surface }));
  }

  function request(path: string, method = "GET", body?: object) {
    const h = new Headers(headers);
    h.set("Origin", origin);
    h.set("x-user-id", "forged-user");
    h.set("x-session-id", "forged-session");
    h.set("x-access-path", "/forged");
    if (body) h.set("Content-Type", "application/json");
    return new Request(origin + path, {
      method,
      headers: h,
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  }

  it("preserves signed and anonymous dispatch and skips gate-only session probes without registration", async () => {
    await setup(false);
    const auth = await getAuth();
    const lookup = vi.spyOn(auth.api, "getSession");
    const page = await proxy(new NextRequest(origin + "/home", { headers }));
    expect(page.headers.get("location")).toBeNull();
    expect(page.status).toBe(200);
    expect((await authGet(request("/api/auth/get-session"))).status).toBe(200);
    expect((await authGet(request("/api/auth/list-accounts"))).status).toBe(200);
    expect(lookup).not.toHaveBeenCalled();
    const caller = appRouter.createCaller(await createTRPCContext(headers));
    expect(await caller.user.getSelf()).toMatchObject({ id: userId });
    expect((await ensureActive(request("/api/account/ensure-active", "POST"))).status).toBe(200);
    expect(gate).not.toHaveBeenCalled();
  });

  it("delegates each public/protected RPC and keeps successful siblings in mixed batches", async () => {
    await setup();
    const ctx = await createTRPCContext(headers);
    const caller = appRouter.createCaller(ctx);
    expect(await caller.user.getSelf()).toMatchObject({ id: userId });
    gate.mockReturnValue(deny);
    await expect(caller.user.getSelf()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller.bootstrap.status()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller.account.create({ slug: "no-account" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });

    for (const name of ["bootstrap.status", "user.getSelf"]) {
      const response = await trpcGet(request("/api/trpc/" + name));
      expect(response.status, name).toBe(403);
      expect(await response.json()).toMatchObject({
        error: { json: { data: { code: "FORBIDDEN", httpStatus: 403 } } },
      });
      expect(gate.mock.lastCall?.[0]).toMatchObject({
        userId,
        sessionId,
        surface: { kind: "rpc", path: name, type: "query" },
      });
    }

    const allowed = vi.fn(() => "permitted");
    const refused = vi.fn(() => "not-reached");
    const moved = vi.fn(() => "not-reached");
    const testRouter = router({
      allowed: publicProcedure.meta({ fixture: "permit" }).query(allowed),
      refused: protectedProcedure.query(refused),
      moved: publicProcedure.meta({ fixture: "redirect" }).query(moved),
    });
    gate.mockClear().mockImplementation(({ surface }) => {
      if (surface.kind !== "rpc") return deny;
      return surface.meta?.fixture === "permit"
        ? allow
        : surface.meta?.fixture === "redirect"
          ? redirect
          : deny;
    });
    const response = await fetchRequestHandler({
      endpoint: "/api/trpc",
      req: request("/api/trpc/allowed,refused,moved?batch=1&meta=forged"),
      router: testRouter,
      createContext: () => createTRPCContext(headers),
    });
    expect(response.status).toBe(207);
    const body = (await response.json()) as [
      { result: { data: { json: string } } },
      { error: { json: { data: { accessRedirectUrl?: string } } } },
      { error: { json: { data: { accessRedirectUrl?: string } } } },
    ];
    expect(body).toMatchObject([
      { result: { data: { json: "permitted" } } },
      { error: { json: { data: { code: "FORBIDDEN", httpStatus: 403 } } } },
      {
        error: {
          json: { data: { code: "FORBIDDEN", httpStatus: 403, accessRedirectUrl: redirected } },
        },
      },
    ]);
    expect(body[1].error.json.data).not.toHaveProperty("accessRedirectUrl");
    expect(allowed).toHaveBeenCalledOnce();
    expect(refused).not.toHaveBeenCalled();
    expect(moved).not.toHaveBeenCalled();
    expect(
      gate.mock.calls.map(([input]) => ({
        userId: input.userId,
        sessionId: input.sessionId,
        ...input.surface,
      })),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          userId,
          sessionId,
          kind: "rpc",
          path: "allowed",
          type: "query",
          meta: { fixture: "permit" },
        }),
        expect.objectContaining({ userId, sessionId, kind: "rpc", path: "refused", type: "query" }),
        expect.objectContaining({
          userId,
          sessionId,
          kind: "rpc",
          path: "moved",
          type: "query",
          meta: { fixture: "redirect" },
        }),
      ]),
    );
    expect(gate).toHaveBeenCalledTimes(3);
    gate.mockClear();
    const anon = appRouter.createCaller(await createTRPCContext(new Headers()));
    await anon.bootstrap.status();
    await expect(anon.user.getSelf()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(gate).not.toHaveBeenCalled();
    expect((await db.select().from(accounts)).map((row) => row.slug)).toEqual(["gate-org"]);
  });

  it("delegates every session API branch and preserves independent capabilities", async () => {
    await setup();
    const task = await scaffoldTask(db, { accountId: organizationId, userId });
    const session = await (await getAuth()).api.getSession({ headers });
    if (!session) throw new Error("Fixture session missing");
    await db.insert(accountIntegrations).values({
      id: "gate-mcp",
      accountId: organizationId,
      provider: "mcp",
      displayName: "Test MCP",
      mcpTransport: "http",
      alias: "test-mcp",
      url: "https://example.test/mcp",
      authType: "oauth",
      oauthClientId: "test-client",
      oauthClientSource: "manual",
    });
    await db.insert(mcpOauthPending).values({
      state: "test-state",
      accountId: organizationId,
      accountIntegrationId: "gate-mcp",
      initiatorUserId: userId,
      initiatorSessionId: session.session.id,
      codeVerifier: "not-used",
      tokenEndpoint: "https://example.test/token",
      redirectUri: origin + "/api/mcp-oauth/callback",
      lifecycleRevision: 0,
      resource: "https://example.test/mcp",
      authorizationServerUrl: "https://example.test",
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect((await ensureActive(request("/api/account/ensure-active", "POST"))).status).toBe(200);
    gate.mockReturnValue(deny);

    const id = ulid();
    const calls: [string, string, () => Promise<Response>][] = [
      [
        "/api/account/bootstrap",
        "POST",
        () => bootstrap(request("/api/account/bootstrap", "POST", { slug: "no-bootstrap" })),
      ],
      [
        "/api/account/ensure-active",
        "POST",
        () => ensureActive(request("/api/account/ensure-active", "POST")),
      ],
      [
        "/api/admin/github-app/manifest/callback",
        "GET",
        () => manifestCallback(request("/api/admin/github-app/manifest/callback")),
      ],
      [
        "/api/integrations/github-app/setup",
        "GET",
        () => githubSetup(request("/api/integrations/github-app/setup")),
      ],
      [
        "/api/onboarding/github/link-error",
        "GET",
        () => githubLinkError(request("/api/onboarding/github/link-error")),
      ],
      ["/api/e2e/forge-oauth", "POST", () => e2eForge(request("/api/e2e/forge-oauth", "POST"))],
      ["/api/images", "POST", () => images(request("/api/images", "POST"))],
      ["/api/upload", "POST", () => upload(request("/api/upload", "POST"))],
      [
        "/api/artifact-file/" + id,
        "GET",
        () =>
          artifactFile(request("/api/artifact-file/" + id), {
            params: Promise.resolve({ artifactId: id }),
          }),
      ],
      [
        "/api/upload/" + id,
        "GET",
        () => uploadFile(request("/api/upload/" + id), { params: Promise.resolve({ id }) }),
      ],
      [
        "/api/session-export/" + id + "/download",
        "GET",
        () =>
          sessionExport(request("/api/session-export/" + id + "/download"), {
            params: Promise.resolve({ exportId: id }),
          }),
      ],
      [
        "/api/task-events/" + task.taskId,
        "GET",
        () =>
          taskEvents(request("/api/task-events/" + task.taskId), {
            params: Promise.resolve({ taskId: task.taskId }),
          }),
      ],
      [
        "/api/diff-snapshot/" + id + "/patch",
        "GET",
        () =>
          diffPatch(request("/api/diff-snapshot/" + id + "/patch"), {
            params: Promise.resolve({ snapshotId: id }),
          }),
      ],
      [
        "/api/diff-snapshot/" + id + "/content",
        "GET",
        () =>
          diffContent(request("/api/diff-snapshot/" + id + "/content"), {
            params: Promise.resolve({ snapshotId: id }),
          }),
      ],
      [
        "/api/mcp-oauth/callback",
        "GET",
        () => mcpCallback(request("/api/mcp-oauth/callback?state=test-state&error=access_denied")),
      ],
    ];
    calls.push(
      [
        "/api/artifact-image/" + id,
        "GET",
        () =>
          artifactImage(request("/api/artifact-image/" + id), {
            params: Promise.resolve({ artifactId: id }),
          }),
      ],
      [
        "/api/uploads/" + id,
        "GET",
        () => uploadsFile(request("/api/uploads/" + id), { params: Promise.resolve({ id }) }),
      ],
    );
    for (const [pathname, method, call] of calls) {
      gate.mockClear();
      const response = await call();
      expect(response.status, pathname).toBe(403);
      lastSurface({ kind: "api", pathname, method });
    }
    gate.mockClear();
    // Exact independent capabilities continue down their own read path. A
    // missing resource is reported as missing, not refused by the session gate.
    const artifactToken = await signArtifactReadToken(id);
    const uploadToken = await signUploadToken(id);
    expect(
      (
        await artifactFile(request("/api/artifact-file/" + id + "?token=" + artifactToken), {
          params: Promise.resolve({ artifactId: id }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await uploadFile(request("/api/upload/" + id + "?token=" + uploadToken), {
          params: Promise.resolve({ id }),
        })
      ).status,
    ).toBe(404);
    expect(gate).not.toHaveBeenCalled();
    gate.mockReturnValue(redirect);
    const moved = await ensureActive(request("/api/account/ensure-active", "POST"));
    expect(moved.status).toBe(303);
    expect(moved.headers.get("location")).toBe(redirected);
    lastSurface({ kind: "api", pathname: "/api/account/ensure-active", method: "POST" });
    gate.mockReturnValue(allow);
    expect((await ensureActive(request("/api/account/ensure-active", "POST"))).status).toBe(200);
    lastSurface({ kind: "api", pathname: "/api/account/ensure-active", method: "POST" });
    expect(await db.select().from(mcpOauthPending)).toHaveLength(1);
    expect((await db.select().from(accounts)).map((row) => row.slug)).toEqual(["gate-org"]);
    expect(
      await db.select().from(sessions).where(eq(sessions.id, session.session.id)),
    ).toMatchObject([{ activeOrganizationId: organizationId }]);
  });

  it("passes actual Better Auth endpoints and allows the extension to decide independently", async () => {
    await setup();
    expect((await authGet(request("/api/auth/list-accounts"))).status).toBe(200);
    lastSurface({ kind: "auth", endpoint: "/list-accounts", method: "GET" });

    gate.mockImplementation(({ surface }) =>
      surface.kind === "auth" && surface.endpoint === "/list-accounts" ? allow : deny,
    );
    expect((await authGet(request("/api/auth/list-accounts"))).status).toBe(200);
    lastSurface({ kind: "auth", endpoint: "/list-accounts", method: "GET" });
    for (const [method, endpoint] of [
      ["GET", "/get-session"],
      ["GET", "/list-sessions"],
      ["POST", "/link-social"],
      ["POST", "/sign-in/social"],
      ["GET", "/callback/github"],
      ["POST", "/sign-out"],
      ["GET", "/not-a-real-endpoint"],
    ] as const) {
      const response = await (method === "GET" ? authGet : authPost)(
        request("/api/auth" + endpoint, method, method === "POST" ? {} : undefined),
      );
      expect(response.status, endpoint).toBe(403);
      lastSurface({ kind: "auth", endpoint, method });
    }
    expect(await db.select().from(sessions).where(eq(sessions.id, sessionId))).toHaveLength(1);

    gate.mockReturnValue(redirect);
    const readRedirect = await authGet(request("/api/auth/get-session"));
    expect(readRedirect.status).toBe(307);
    expect(readRedirect.headers.get("location")).toBe(redirected);
    const signOutRedirect = await authPost(request("/api/auth/sign-out", "POST", {}));
    expect(signOutRedirect.status).toBe(303);
    expect(signOutRedirect.headers.get("location")).toBe(redirected);
    expect(await db.select().from(sessions).where(eq(sessions.id, sessionId))).toHaveLength(1);

    gate.mockReturnValue(allow);
    const session = await authGet(request("/api/auth/get-session"));
    expect(session.status).toBe(200);
    expect(await session.json()).toMatchObject({ user: { id: userId } });
    expect((await authPost(request("/api/auth/sign-out", "POST", {}))).status).toBe(200);
    expect(await db.select().from(sessions).where(eq(sessions.id, sessionId))).toEqual([]);
    gate.mockClear().mockReturnValue(deny);
    expect(await (await authGet(request("/api/auth/get-session"))).json()).toBeNull();
    expect(gate).not.toHaveBeenCalled();
  });

  it("delegates apex, tenant and RSC page paths before rendering or rewrite", async () => {
    await setup();
    vi.stubEnv("UNC_PUBLIC_URL", "http://unc.test:3000");
    vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", "true");
    resetServerEnvCache();
    for (const host of ["unc.test:3000", "gate-org.unc.test:3000"]) {
      for (const pathname of [
        "/home",
        "/onboarding",
        "/invitations/invalid",
        "/claim/invalid",
        "/email-change",
        "/forgot-password",
        "/reset-password",
        "/login",
        "/login/complete",
        "/embed/slack/result/invalid",
        "/fixtures/task-state",
        "/internal/wireframe-capture/invalid",
      ]) {
        const h = new Headers(headers);
        h.set("host", host);
        h.set("x-access-path", "/forged");
        const req = new NextRequest(origin + pathname + "?path=/forged", { headers: h });
        gate.mockReturnValue(deny);
        const refused = await proxy(req);
        expect(refused.status, host + pathname).toBe(403);
        lastSurface({ kind: "page", pathname, method: "GET" });
        gate.mockReturnValue(redirect);
        const result = await proxy(req);
        expect(result.status, host + pathname).toBe(307);
        expect(result.headers.get("location"), host + pathname).toBe(redirected);
        lastSurface({ kind: "page", pathname, method: "GET" });
        h.set("RSC", "1");
        const rsc = await proxy(
          new NextRequest(origin + pathname + "?_rsc=fixture", { headers: h }),
        );
        expect(rsc.headers.get("location"), host + pathname).toBe(redirected);
        lastSurface({ kind: "page", pathname, method: "GET" });
      }
      gate.mockReturnValue(allow);
      const h = new Headers(headers);
      h.set("host", host);
      const permitted = await proxy(new NextRequest(origin + "/home", { headers: h }));
      expect(permitted.status).toBe(200);
      expect(permitted.headers.get("location")).toBeNull();
      lastSurface({ kind: "page", pathname: "/home", method: "GET" });
    }
    gate.mockClear().mockReturnValue(deny);
    for (const path of [
      "/mcp",
      "/.well-known/openid-configuration",
      "/favicon.ico",
      "/_next/static/test.js",
    ]) {
      const response = await proxy(new NextRequest(origin + path, { headers }));
      expect(response.headers.get("location")).toBeNull();
      expect(response.status).toBe(200);
    }
    expect((await proxy(new NextRequest(origin + "/home"))).status).toBe(200);
    expect(gate).not.toHaveBeenCalled();
  });

  it("fails closed when the registered gate throws or returns an invalid decision", async () => {
    await setup();
    for (const invalidGate of [
      () => {
        throw new Error("gate unavailable");
      },
      () => Promise.reject(new Error("gate failed")),
      () => ({ kind: "unknown" }) as never,
      () => ({ kind: "redirect", url: "javascript:void(0)" }) as const,
    ]) {
      gate.mockImplementation(invalidGate);
      const page = await proxy(new NextRequest(origin + "/home", { headers }));
      expect(page.status).toBe(403);
      expect(page.headers.get("location")).toBeNull();
      expect(
        (await bootstrap(request("/api/account/bootstrap", "POST", { slug: "no-create" }))).status,
      ).toBe(403);
      const caller = appRouter.createCaller(await createTRPCContext(headers));
      await expect(caller.user.getSelf()).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    expect((await db.select().from(accounts)).map((row) => row.slug)).toEqual(["gate-org"]);
  });

  async function socketServer() {
    const server = createServer();
    server.on("upgrade", (req, socket, head) => {
      if (tryHandleUiUpgrade(req, socket, head)) return;
      if (tryHandleUserUpgrade(req, socket, head)) return;
      if (tryHandlePreviewViewerUpgrade(req, socket, head)) return;
      socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Missing socket address");
    const clients = new Set<WebSocket>();
    return {
      connect(path: string) {
        const ws = new WebSocket("ws://127.0.0.1:" + String(addr.port) + path, {
          headers: {
            Origin: origin,
            Cookie: headers.get("cookie") ?? "",
            "x-user-id": "forged-user",
          },
          autoPong: false,
        });
        clients.add(ws);
        return ws;
      },
      async close() {
        for (const ws of clients) ws.terminate();
        await new Promise<void>((resolve, reject) => {
          server.close((err) => {
            if (err) reject(err);
            else resolve();
          });
        });
      },
    };
  }

  function watchSocket(ws: WebSocket) {
    const observed: { closeCode?: number; error?: Error; messages: number; ping?: Buffer } = {
      messages: 0,
    };
    ws.on("close", (code) => {
      observed.closeCode = code;
    });
    ws.on("message", () => {
      observed.messages++;
    });
    ws.on("error", (error) => {
      observed.error = error;
    });
    ws.on("ping", (bytes) => {
      observed.ping = bytes;
    });
    return observed;
  }

  it("allows valid UI/user sockets and closes all three entries on denial or redirect", async () => {
    await setup();
    const task = await scaffoldTask(db, { accountId: organizationId, userId });
    await expect(
      withPreviewAgentForUser(db, task.coordinator.id, userId, () => Promise.resolve(true)),
    ).resolves.toBe(true);
    const server = await socketServer();
    const paths = [
      ["/ws/ui", "/ws/ui?taskId=" + task.taskId],
      ["/ws/user", "/ws/user"],
      [
        "/ws/preview-viewer",
        "/ws/preview-viewer?agentId=" +
          String(task.coordinator.id) +
          "&service=dev-server&sessionId=fixture",
      ],
    ] as const;
    try {
      for (const [endpoint, path] of paths.slice(0, 2)) {
        const ws = server.connect(path);
        const observed = watchSocket(ws);
        await vi.waitFor(
          () => {
            expect(observed.messages).toBeGreaterThan(0);
          },
          { timeout: 5000 },
        );
        lastSurface({ kind: "websocket", endpoint, phase: "handshake" });
        ws.close();
        await vi.waitFor(
          () => {
            expect(observed.closeCode).toBeDefined();
          },
          { timeout: 5000 },
        );
      }
      for (const decision of [deny, redirect]) {
        gate.mockReturnValue(decision);
        for (const [endpoint, path] of paths) {
          gate.mockClear();
          const observed = watchSocket(server.connect(path));
          await vi.waitFor(
            () => {
              expect(observed.closeCode).toBe(1008);
            },
            { timeout: 5000 },
          );
          expect(observed.error).toBeUndefined();
          expect(observed.messages).toBe(0);
          lastSurface({ kind: "websocket", endpoint, phase: "handshake" });
        }
      }
      expect(uiSubscriberCountForTests(task.taskId)).toBe(0);
    } finally {
      await server.close();
    }
  });

  it("reauthorizes an actual bound preview viewer before its lease can renew", async () => {
    await setup();
    const task = await scaffoldTask(db, { accountId: organizationId, userId });
    const replicas = await previewReplicaPair();
    setPreviewCoordinatorForTests(replicas.a);
    const agentId = String(task.coordinator.id);
    const service = "dev-server";
    const viewer = "viewer";
    await replicas.a.createViewer(agentId, service, "fixture-runtime", userId, viewer);
    const server = await socketServer();
    try {
      const ws = server.connect(
        "/ws/preview-viewer?agentId=" + agentId + "&service=dev-server&sessionId=" + viewer,
      );
      const observed = watchSocket(ws);
      // The initial probe is sent only after the real viewer bind succeeds.
      // Hold its pong in the client, switch the policy, and answer without sleeps.
      await vi.waitFor(
        () => {
          expect(observed.ping).toBeDefined();
        },
        { timeout: 5000 },
      );
      lastSurface({ kind: "websocket", endpoint: "/ws/preview-viewer", phase: "handshake" });
      const original = (await replicas.a.state.read(agentId, service))?.viewers[viewer];
      expect(original?.connection).toBeTruthy();
      gate
        .mockClear()
        .mockImplementation(({ surface }) =>
          surface.kind === "websocket" && surface.phase === "renewal" ? deny : allow,
        );
      if (!observed.ping) throw new Error("Missing preview probe");
      ws.pong(observed.ping);
      await vi.waitFor(
        () => {
          expect(observed.closeCode).toBe(1008);
        },
        { timeout: 5000 },
      );
      lastSurface({ kind: "websocket", endpoint: "/ws/preview-viewer", phase: "renewal" });
      expect(observed.messages).toBe(0);
      const current = (await replicas.a.state.read(agentId, service))?.viewers[viewer];
      expect(current).toEqual(original);
    } finally {
      await server.close();
      await replicas.close();
    }
  });
});
