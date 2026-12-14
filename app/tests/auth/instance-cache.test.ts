import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { betterAuth } from "better-auth";
import { serverEnv, resetServerEnvCache } from "@/env/server";
import { stampPeerSource } from "@/server/runtime/source-admission";
import { GET as getCloud } from "@/app/api/cloud/v1/[[...path]]/route";
import { GET as getWellKnown } from "@/app/.well-known/[[...path]]/route";
import { buildAuthOptions } from "@/server/auth/auth";
import {
  authExtensionAccessGate,
  authExtensionAdapterSchema,
  authExtensionOAuthSignup,
  authExtensionPlugins,
  registerAuthExtension,
  uncCloudClientEnabled,
  type AccessGate,
  type OAuthSignupHook,
} from "@/server/auth/extensions";
import { authAdapterSchema } from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createAuthInstanceCache } from "@/server/auth/instance-cache";
import {
  AUTH_RATE_LIMIT_CAPACITY,
  createAuthRateLimitStorage,
  sharedRateLimitKey,
} from "@/server/auth/rate-limit-storage";
import { ReplicaTransport } from "@/server/replica/transport";
import { replicaTestNetwork, startAuthRateLimitReplica } from "../helpers/replica";

it("refreshes independent warm caches after a shared revision changes and fails closed on read failure", async () => {
  const first = createAuthInstanceCache<string>();
  const second = createAuthInstanceCache<string>();
  let revision = 0;
  const read = vi.fn(() => Promise.resolve(revision));
  const build = vi.fn(() => Promise.resolve({ revision, value: `provider-set-${revision}` }));
  expect(await first.get(read, build)).toBe("provider-set-0");
  expect(await second.get(read, build)).toBe("provider-set-0");
  expect(build).toHaveBeenCalledTimes(2);
  revision++;
  expect(await first.get(read, build)).toBe("provider-set-1");
  expect(await second.get(read, build)).toBe("provider-set-1");
  read.mockRejectedValueOnce(new Error("revision unavailable"));
  await expect(second.get(read, build)).rejects.toThrow("revision unavailable");
});

it("shares an in-flight rebuild and retries callers that requested a newer revision", async () => {
  const cache = createAuthInstanceCache<string>();
  let revision = 0;
  let finish: (entry: { revision: number; value: string }) => void = () => {
    throw new Error("Build not started");
  };
  const build = vi
    .fn<() => Promise<{ revision: number; value: string }>>()
    .mockImplementationOnce(
      () =>
        new Promise<{ revision: number; value: string }>((resolve) => {
          finish = resolve;
        }),
    )
    .mockImplementation(() => Promise.resolve({ revision, value: `provider-set-${revision}` }));
  const pending = cache.get(() => Promise.resolve(revision), build);
  await vi.waitFor(() => {
    expect(build).toHaveBeenCalledTimes(1);
  });
  revision = 1;
  const newer = cache.get(() => Promise.resolve(revision), build);
  finish({ revision: 0, value: "stale" });
  expect(await newer).toBe("provider-set-1");
  expect(await pending).toBe("provider-set-1");
  expect(build).toHaveBeenCalledTimes(2);
});

describe("auth extensions", () => {
  const registryKey = Symbol.for("unc.auth.extensions");
  let previous: PropertyDescriptor | undefined;

  beforeEach(() => {
    previous = Object.getOwnPropertyDescriptor(globalThis, registryKey);
    Reflect.deleteProperty(globalThis, registryKey);
  });

  afterEach(() => {
    Reflect.deleteProperty(globalThis, registryKey);
    if (previous) Object.defineProperty(globalThis, registryKey, previous);
  });

  it("dispatches the real route mounts, preferring exact matches over subtree prefixes", async () => {
    const request = (path: string) => new Request(`https://auth.example.test${path}`);
    const expectNotFound = async (response: Response) => {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
    };

    await expectNotFound(await getCloud(request("/api/cloud/v1/x")));
    await expectNotFound(await getWellKnown(request("/.well-known/openid-configuration")));

    const cloud = vi.fn((req: Request) => Promise.resolve(Response.json({ url: req.url })));
    const discovery = vi.fn(() => Promise.resolve(Response.json({ issuer: "auth-extension" })));
    const fallback = vi.fn(() => Promise.resolve(new Response("fallback")));
    registerAuthExtension({
      id: "dummy",
      routes: [
        { path: "/api/cloud/v1/*", handler: cloud },
        { path: "/.well-known/*", handler: fallback },
        { path: "/.well-known/openid-configuration", handler: discovery },
      ],
    });

    const cloudRequest = request("/api/cloud/v1/x?key=1");
    expect(await (await getCloud(cloudRequest)).json()).toEqual({ url: cloudRequest.url });
    expect(cloud).toHaveBeenCalledWith(cloudRequest);
    const discoveryRequest = request("/.well-known/openid-configuration");
    expect(await (await getWellKnown(discoveryRequest)).json()).toEqual({
      issuer: "auth-extension",
    });
    expect(discovery).toHaveBeenCalledWith(discoveryRequest);
    expect(fallback).not.toHaveBeenCalled();
    await expectNotFound(await getCloud(request("/api/cloud/v10")));
  });

  it("allows the client by default and honors a veto without sealing", () => {
    expect(uncCloudClientEnabled()).toBe(true);
    registerAuthExtension({ id: "opt-out", uncCloudClientEnabled: () => false });
    registerAuthExtension({ id: "opt-in", uncCloudClientEnabled: () => true });
    expect(uncCloudClientEnabled()).toBe(false);
  });

  it("reserves OAuth signup for one owner without blocking unrelated extensions", () => {
    const owner: OAuthSignupHook = {
      allowsProvider: (providerId) => providerId === "gitlab",
      bindStartContext: () => Promise.resolve({ admission: true }),
      admit: () => Promise.resolve(true),
    };
    const refusedOwner: OAuthSignupHook = {
      allowsProvider: () => false,
      bindStartContext: () => Promise.resolve(undefined),
      admit: () => Promise.resolve(false),
    };

    expect(authExtensionOAuthSignup()).toBeUndefined();
    registerAuthExtension({
      id: "before",
      plugins: () => [{ id: "before-plugin" }],
      adapterSchema: { beforeModel: {} },
    });
    expect(authExtensionOAuthSignup()).toBeUndefined();

    registerAuthExtension({ id: "signup-owner", oauthSignup: owner });
    expect(authExtensionOAuthSignup()).toBe(owner);

    registerAuthExtension({
      id: "after",
      plugins: () => [{ id: "after-plugin" }],
      uncCloudClientEnabled: () => false,
    });
    expect(authExtensionOAuthSignup()).toBe(owner);
    expect(uncCloudClientEnabled()).toBe(false);

    // Even a second hook that opts into no providers would be an ambiguous
    // owner. Rejection must not make any of its other contributions visible.
    expect(() => {
      registerAuthExtension({
        id: "duplicate-owner",
        oauthSignup: refusedOwner,
        plugins: () => [{ id: "rejected-plugin" }],
        adapterSchema: { rejectedModel: {} },
      });
    }).toThrow("An auth extension already owns OAuth signup");
    expect(authExtensionOAuthSignup()).toBe(owner);

    // A failed registration did not reserve the ID, and unrelated extensions
    // can still register before the registry is sealed.
    registerAuthExtension({
      id: "duplicate-owner",
      plugins: () => [{ id: "unrelated-plugin" }],
    });
    expect(authExtensionOAuthSignup()).toBe(owner);
    expect(authExtensionAdapterSchema()).toEqual({ beforeModel: {} });
    expect(authExtensionPlugins().map(({ id }) => id)).toEqual([
      "before-plugin",
      "after-plugin",
      "unrelated-plugin",
    ]);
  });

  it("reserves the access gate independently of OAuth signup and seals only on auth build", () => {
    const signup: OAuthSignupHook = {
      allowsProvider: () => true,
      bindStartContext: () => Promise.resolve({ authorized: true }),
      admit: () => Promise.resolve(true),
    };
    const access: AccessGate = () => ({ kind: "allow" });
    const otherAccess: AccessGate = () => ({ kind: "deny" });

    expect(authExtensionAccessGate()).toBeUndefined();
    registerAuthExtension({ id: "before", plugins: () => [{ id: "before-plugin" }] });
    registerAuthExtension({ id: "access", accessGate: access });
    expect(authExtensionAccessGate()).toBe(access);
    expect(authExtensionOAuthSignup()).toBeUndefined();

    // A registration containing both hooks must be atomic if either singleton
    // owner conflicts: this failed access registration must not own signup.
    expect(() => {
      registerAuthExtension({
        id: "both",
        accessGate: otherAccess,
        oauthSignup: signup,
        adapterSchema: { rejectedModel: {} },
        plugins: () => [{ id: "rejected-plugin" }],
      });
    }).toThrow("An auth extension already owns the access gate");
    expect(authExtensionOAuthSignup()).toBeUndefined();
    expect(authExtensionAccessGate()).toBe(access);

    registerAuthExtension({ id: "both", oauthSignup: signup });
    registerAuthExtension({ id: "after", plugins: () => [{ id: "after-plugin" }] });
    expect(authExtensionOAuthSignup()).toBe(signup);
    expect(authExtensionAccessGate()).toBe(access);
    expect(authExtensionAdapterSchema()).toEqual({});
    expect(authExtensionPlugins().map(({ id }) => id)).toEqual(["before-plugin", "after-plugin"]);
    expect(() => {
      registerAuthExtension({ id: "late", accessGate: otherAccess });
    }).toThrow("registry is sealed");
    expect(authExtensionAccessGate()).toBe(access);
  });

  it("rejects duplicate IDs and adapter model keys and seals on an adapter schema read", () => {
    for (const model of Object.keys(authAdapterSchema)) {
      expect(() => {
        registerAuthExtension({ id: "collision", adapterSchema: { [model]: {} } });
      }).toThrow(`cannot replace adapter model: ${model}`);
    }
    registerAuthExtension({ id: "dummy", adapterSchema: { dummyModel: { field: "test" } } });
    expect(() => {
      registerAuthExtension({ id: "dummy" });
    }).toThrow("Duplicate auth extension");
    expect(() => {
      registerAuthExtension({ id: "second", adapterSchema: { dummyModel: {} } });
    }).toThrow("cannot replace adapter model: dummyModel");
    expect(authExtensionAdapterSchema()).toEqual({ dummyModel: { field: "test" } });
    expect(() => {
      registerAuthExtension({ id: "late" });
    }).toThrow("registry is sealed");
  });

  it("seals on a plugin read", () => {
    expect(authExtensionPlugins()).toEqual([]);
    expect(() => {
      registerAuthExtension({ id: "late" });
    }).toThrow("registry is sealed");
  });

  it("builds Better Auth options with extension plugins before nextCookies", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const dummy = { id: "dummy" };
      const plugins = vi.fn(() => [dummy]);
      registerAuthExtension({ id: "dummy", plugins });
      expect(plugins).not.toHaveBeenCalled();
      const options = buildAuthOptions(db, {
        github: null,
        gitlabCom: null,
        gitlabInstances: [],
        privateForgeHosts: [],
      });
      expect(options.plugins.map(({ id }) => id)).toEqual([
        "generic-oauth",
        "dummy",
        "next-cookies",
      ]);
      expect(options.plugins[1]).toBe(dummy);
      expect(plugins).toHaveBeenCalledTimes(1);
      expect(() => {
        registerAuthExtension({ id: "late" });
      }).toThrow("registry is sealed");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("shared auth rate limits", () => {
  const signInRule = { window: 10, max: 3 };

  it.each([false, true])(
    "uses the socket-verified client IP (subdomains=%s)",
    async (subdomains) => {
      vi.stubEnv("UNC_PUBLIC_URL", "https://app.example.com");
      vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", String(subdomains));
      vi.stubEnv("UNC_TRUSTED_PROXY_CIDRS", "192.0.2.10/32,192.0.2.11/32");
      const { db, pglite } = await createTestDatabase();
      try {
        const options = buildAuthOptions(db, {
          github: null,
          gitlabCom: null,
          gitlabInstances: [],
          privateForgeHosts: [],
        });
        expect(options.advanced.crossSubDomainCookies).toEqual(
          subdomains ? { enabled: true, domain: "app.example.com" } : undefined,
        );
        const consume = vi.fn(() => Promise.resolve({ allowed: true, retryAfter: null }));
        const log = vi.fn();
        const auth = betterAuth({
          ...options,
          rateLimit: { enabled: true, customStorage: { consume } },
          logger: { ...options.logger, log },
        });
        const trusted = serverEnv().UNC_TRUSTED_PROXY_CIDRS;
        const request = async (peer: string, forwarded?: string) => {
          const socket = new Socket();
          Object.defineProperty(socket, "remoteAddress", { value: peer });
          const req = new IncomingMessage(socket);
          if (forwarded !== undefined) req.headers["x-forwarded-for"] = forwarded;
          stampPeerSource(req, trusted);
          const headers = new Headers();
          for (const [name, value] of Object.entries(req.headers)) {
            if (typeof value === "string") headers.set(name, value);
          }
          const response = await auth.handler(
            new Request(`${options.baseURL}/api/auth/get-session`, { headers }),
          );
          expect(response.status).toBe(200);
          socket.destroy();
        };
        await request("192.0.2.10", "198.51.100.7, 192.0.2.11");
        await request("192.0.2.10", "198.51.100.8, 192.0.2.11");
        await request("203.0.113.9");
        expect(consume.mock.calls).toEqual([
          ["198.51.100.7|/get-session", expect.any(Object)],
          ["198.51.100.8|/get-session", expect.any(Object)],
          ["203.0.113.9|/get-session", expect.any(Object)],
        ]);
        expect(log).not.toHaveBeenCalledWith(
          "warn",
          expect.stringContaining("Rate limiting could not determine a client IP"),
        );
      } finally {
        vi.unstubAllEnvs();
        resetServerEnvCache();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("separate replica processes multiply Better Auth's memory budget; shared Redis enforces one", async () => {
    const memoryA = await startAuthRateLimitReplica(null);
    const memoryB = await startAuthRateLimitReplica(null);
    try {
      for (let i = 0; i < 3; i++) expect((await memoryA.signIn()).status).toBe(401);
      expect((await memoryB.signIn()).status).toBe(401);
      expect((await memoryA.signIn()).status).toBe(429);
    } finally {
      await memoryA.close();
      await memoryB.close();
    }
    const network = replicaTestNetwork();
    const sharedA = await startAuthRateLimitReplica(network.endpoint().io);
    const sharedB = await startAuthRateLimitReplica(network.endpoint().io);
    try {
      for (let i = 0; i < 3; i++) expect((await sharedA.signIn()).status).toBe(401);
      const refused = await sharedB.signIn();
      expect(refused.status).toBe(429);
      expect(Number(refused.retryAfter)).toBeGreaterThan(0);
    } finally {
      await sharedA.close();
      await sharedB.close();
    }
  });

  it("keeps counting in Redis while lanes are unready and falls back locally only when the command fails", async () => {
    const network = replicaTestNetwork();
    const endpointA = network.endpoint(),
      endpointB = network.endpoint();
    const transportA = new ReplicaTransport(endpointA.io);
    await transportA.start();
    try {
      const a = createAuthRateLimitStorage(endpointA.io),
        b = createAuthRateLimitStorage(endpointB.io);
      endpointA.unready();
      expect(transportA.isReady).toBe(false);
      for (let i = 0; i < 3; i++)
        expect(await a.consume("ip|/sign-in/email", signInRule)).toEqual({
          allowed: true,
          retryAfter: null,
        });
      expect(await b.consume("ip|/sign-in/email", signInRule)).toMatchObject({ allowed: false });

      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      await endpointB.disconnect();
      for (let i = 0; i < 3; i++)
        expect(await b.consume("ip|/sign-up/email", signInRule)).toMatchObject({ allowed: true });
      const local = await b.consume("ip|/sign-up/email", signInRule);
      expect(local.allowed).toBe(false);
      expect(local.retryAfter).toBeGreaterThan(0);
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockRestore();

      endpointB.reconnect();
      expect(await b.consume("ip|/sign-up/email", signInRule)).toMatchObject({ allowed: true });
      expect(await b.consume("ip|/sign-in/email", signInRule)).toMatchObject({ allowed: false });
    } finally {
      await transportA.close();
    }
  });

  it("stores only digests and decides locally once the shared bucket capacity is full", async () => {
    const io = replicaTestNetwork().endpoint().io;
    const consume = vi.spyOn(io, "consumeRateLimit");
    const storage = createAuthRateLimitStorage(io);
    await storage.consume("ip|/reset-password/secret-token", signInRule);
    expect(consume).toHaveBeenCalledWith(
      sharedRateLimitKey("ip|/reset-password/secret-token"),
      10_000,
      3,
      AUTH_RATE_LIMIT_CAPACITY,
    );
    expect(JSON.stringify(consume.mock.calls)).not.toContain("secret-token");

    consume.mockResolvedValue("full");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (let i = 0; i < 3; i++)
      expect(await storage.consume("ip|/sign-in/email", signInRule)).toMatchObject({
        allowed: true,
      });
    expect(await storage.consume("ip|/sign-in/email", signInRule)).toMatchObject({
      allowed: false,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("selects shared storage in production auth options, keeps E2E disable and Redis-free memory", async () => {
    const global = globalThis as { __replicaTransport?: ReplicaTransport };
    const previousTransport = global.__replicaTransport;
    const previousE2e = process.env.E2E_DB;
    const { db, pglite } = await createTestDatabase();
    const configuration = {
      github: null,
      gitlabCom: null,
      gitlabInstances: [],
      privateForgeHosts: [],
    };
    try {
      const io = replicaTestNetwork().endpoint().io;
      global.__replicaTransport = new ReplicaTransport(io);
      expect(buildAuthOptions(db, configuration).rateLimit).toEqual({ enabled: false });
      delete process.env.E2E_DB;
      const shared = buildAuthOptions(db, configuration).rateLimit?.customStorage;
      assert(shared);
      expect(buildAuthOptions(db, configuration).rateLimit?.customStorage).toBe(shared);
      for (let i = 0; i < 3; i++) await shared.consume("ip|/sign-in/email", signInRule);
      expect(
        await io.consumeRateLimit(sharedRateLimitKey("ip|/sign-in/email"), 10_000, 3, 1),
      ).toMatchObject({ allowed: false });
      global.__replicaTransport = new ReplicaTransport(null);
      expect(buildAuthOptions(db, configuration).rateLimit).toBeUndefined();
    } finally {
      global.__replicaTransport = previousTransport;
      process.env.E2E_DB = previousE2e;
      await destroyTestDatabase(pglite);
    }
  });
});
