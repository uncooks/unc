import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { GET as getProof } from "@/app/api/unc-cloud/v1/instance/route";
import type { JsonValue } from "@/lib/json-value";
import { resetServerEnvCache } from "@/env/server";
import * as authExtensions from "@/server/auth/extensions";
import { readAuthConfigRevision } from "@/server/auth/auth-config-revision";
import { setTestDb } from "@/server/db/client";
import type { UncCloudSettingValue } from "@/server/db/json-types";
import { credentialAccounts, instanceSettings, uncCloudSync, users } from "@/server/db/schema";
import { createUncCloudCapabilitiesJob } from "@/server/scheduler/due-work-jobs";
import { executeDueWorkItem } from "@/server/scheduler/due-work";
import { requestCapabilitiesRefresh } from "@/server/unc-cloud/capabilities";
import { uncCloudClientFetch, UncCloudClientDisabledError } from "@/server/unc-cloud/client-fetch";
import {
  codeTokenResponseSchema,
  refreshTokenResponseSchema,
  registrationExpiredErrorSchema,
  registrationRequestSchema,
  replaceOriginRequestSchema,
  UNC_CLOUD_PATHS,
  uncCloudCapabilitiesSchema,
  uncCloudIdTokenClaimsSchema,
  uncCloudProofResponseSchema,
} from "@/server/unc-cloud/protocol";
import {
  ensureRegistration,
  markRegistrationInvalid,
  reregister,
  UncCloudRegistrationInProgressError,
  type UncCloudRegistrationOptions,
} from "@/server/unc-cloud/registration";
import {
  decryptUncCloudSettingSecret,
  readUncCloudSettings,
  readUncCloudSettingsTolerant,
} from "@/server/unc-cloud/settings";
import { encryptCloudCredentialToken } from "@/server/unc-cloud/credential";
import { getUncCloudAccessToken, UncCloudScopeMissingError } from "@/server/unc-cloud/user-token";
import { resolveUncoverAvailability } from "@/server/uncover/availability";
import { createHttpUncoverClient, createUncoverHttpClient } from "@/server/uncover/http-client";
import { resolveUncoverMode } from "@/server/uncover/mode";
import {
  UNCOVER_API_PATHS,
  UNCOVER_ACCEPTED_PROTOCOL_VERSIONS,
  UNCOVER_BOARD_PURPOSE,
  UNCOVER_CLIENT_PROTOCOL_VERSION,
} from "@/server/uncover/protocol";
import { registerUncoverTransport, uncoverTransport } from "@/server/uncover/transport";
import { computeUncCloudVisibility } from "@/server/unc-cloud/visibility";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { barrier } from "../helpers/postgres";

const issuer = "https://localhost:9443";
const originA = "http://localhost:8081";
const originB = "http://localhost:8082";
const nonce = "abcdefghijklmNOP";
const liveCapabilities = {
  features: { account: true, runtimes: true, uncover: false },
  cloudRuntimeProtocolVersions: [31],
  ttlSeconds: 86_400,
};
const revisionAt = new Date("2031-01-01T00:00:00Z");

type Transport = NonNullable<UncCloudRegistrationOptions["transport"]>;

function setPublicOrigin(origin: string) {
  vi.stubEnv("UNC_PUBLIC_URL", origin);
  resetServerEnvCache();
}

function dcr(clientId = "client-a") {
  return Response.json(
    {
      client_id: clientId,
      client_secret: `secret-${clientId}`,
      registration_access_token: `rat-${clientId}`,
      registration_client_uri: `${issuer}/api/auth/oauth2/register/${clientId}`,
    },
    { status: 201 },
  );
}

const verifyOk = () => Response.json({ state: "active" });
const refusal = (status: number, error: string) => Response.json({ error }, { status });
function path(input: string | URL) {
  return new URL(input).pathname;
}

function isPut(input: string | URL, init: RequestInit | undefined) {
  return path(input).startsWith(UNC_CLOUD_PATHS.register + "/") && init?.method === "PUT";
}

function transport(handler: (...args: Parameters<Transport>) => Response | Promise<Response>) {
  return vi.fn<Transport>((...args) => Promise.resolve(handler(...args)));
}

function requestBody(init?: RequestInit): JsonValue {
  if (typeof init?.body !== "string") throw new Error("Expected a JSON request body");
  return JSON.parse(init.body) as JsonValue;
}

describe("unc cloud wire and matrix", () => {
  it("requires all code-grant fields and accepts omitted refresh fields on the refresh grant only", () => {
    const token = {
      access_token: "access",
      token_type: "Bearer",
      expires_in: 300,
      refresh_token: "refresh",
      id_token: "jwt",
      scope: "openid",
      gid: "grant",
      gen: 1,
    };
    expect(codeTokenResponseSchema.parse(token)).toEqual(token);
    for (const field of Object.keys(token)) {
      const missing = Object.fromEntries(Object.entries(token).filter(([name]) => name !== field));
      expect(codeTokenResponseSchema.safeParse(missing).success, field).toBe(false);
    }
    expect(
      refreshTokenResponseSchema.safeParse({
        access_token: "access",
        token_type: "Bearer",
        expires_in: 300,
      }).success,
    ).toBe(true);
    expect(
      uncCloudIdTokenClaimsSchema.safeParse({
        iss: issuer,
        aud: "a",
        sub: "user",
        unc_org: "org",
        unc_org_slug: "acme",
        gid: "g",
        gen: 2,
      }).success,
    ).toBe(false);
  });

  it("parses exact expired errors and accepts the advertised positive integer TTL without clamping", () => {
    expect(
      registrationExpiredErrorSchema.safeParse({ error: "registration_expired" }).success,
    ).toBe(true);
    expect(
      registrationExpiredErrorSchema.safeParse({
        error: "registration_expired",
        detail: "not exact",
      }).success,
    ).toBe(false);
    for (const ttlSeconds of [0, -1, 0.5]) {
      expect(
        uncCloudCapabilitiesSchema.safeParse({ ...liveCapabilities, ttlSeconds }).success,
      ).toBe(false);
    }
    expect(
      uncCloudCapabilitiesSchema.parse({ ...liveCapabilities, ttlSeconds: 1 }).ttlSeconds,
    ).toBe(1);
  });

  it("implements matrix precedence, visibility and the exact 2× TTL boundary", () => {
    const live: UncCloudSettingValue = {
      capabilities: { ...liveCapabilities, ttlSeconds: 60 },
      capabilities_fetched_at: revisionAt.toISOString(),
    };
    const defaults = {
      clientEnabled: true,
      settings: live,
      now: revisionAt,
      decision: () => ({ allowed: true }),
      publicOrigin: originA,
      canCreateRuntime: true,
    };
    const matrix = (
      changes: Partial<Parameters<typeof computeUncCloudVisibility>[1]>,
      feature: "account" | "runtimes" = "account",
    ) => computeUncCloudVisibility(feature, { ...defaults, ...changes });
    expect(matrix({ clientEnabled: false })).toEqual({ state: "hidden" });
    expect(matrix({ settings: {} })).toEqual({ state: "hidden" });
    expect(matrix({ now: new Date(+revisionAt + 120_001) })).toEqual({ state: "hidden" });
    expect(matrix({ now: new Date(+revisionAt + 120_000) })).toEqual({ state: "enabled" });
    expect(
      matrix({
        settings: {
          ...live,
          capabilities: {
            ...liveCapabilities,
            features: { account: false, runtimes: true, uncover: true },
          },
        },
      }),
    ).toEqual({ state: "hidden" });
    const noRuntimes = {
      ...live,
      capabilities: {
        ...liveCapabilities,
        features: { account: true, runtimes: false, uncover: true },
      },
    };
    expect(matrix({ settings: noRuntimes }, "runtimes")).toEqual({ state: "hidden" });
    expect(matrix({ publicOrigin: null, decision: () => ({ allowed: false }) })).toEqual({
      state: "disabled",
      reason: "access",
    });
    expect(matrix({ publicOrigin: null })).toEqual({ state: "disabled", reason: "public_url" });
    expect(matrix({ canCreateRuntime: false }, "runtimes")).toEqual({ state: "hidden" });
    expect(matrix({ canCreateRuntime: false })).toEqual({ state: "enabled" });
    expect(matrix({ settings: { ...live, registration_invalid_reason: "revoked" } })).toEqual({
      state: "disabled",
      reason: "registration_invalid",
    });
    expect(
      matrix(
        {
          settings: {
            ...live,
            capabilities: {
              ...liveCapabilities,
              features: { account: false, runtimes: true, uncover: false },
            },
          },
        },
        "runtimes",
      ),
    ).toEqual({ state: "enabled" });
  });
});

describe("uncover transport registry", () => {
  it("uses the default until installed, rejects duplicates, and seals on first read", () => {
    const key = Symbol.for("unc.uncover.transport");
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Reflect.deleteProperty(globalThis, key);
    const extension = {
      id: "internal-example",
      availability: () => Promise.resolve({ state: "enabled" } as const),
      client: () => {
        throw new Error("The test does not invoke the client");
      },
    };
    try {
      expect(uncoverTransport()).toMatchObject({ id: "unc-cloud", isDefault: true });
      expect(() => {
        registerUncoverTransport(extension);
      }).toThrow(/sealed/);
      Reflect.deleteProperty(globalThis, key);
      registerUncoverTransport(extension);
      expect(() => {
        registerUncoverTransport(extension);
      }).toThrow(/already registered/);
      expect(uncoverTransport()).toMatchObject({ id: extension.id, isDefault: false });
      expect(() => {
        registerUncoverTransport({ ...extension, id: "late" });
      }).toThrow(/sealed/);
    } finally {
      Reflect.deleteProperty(globalThis, key);
      if (original) Object.defineProperty(globalThis, key, original);
    }
  });
});

describe("unc cloud client state", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
    setTestDb(db);
    vi.stubEnv("E2E_DB", "pglite");
    vi.stubEnv("UNC_CLOUD_URL", issuer);
    vi.stubEnv("UNC_CLOUD_ACCESS", "all");
    setPublicOrigin(originA);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetServerEnvCache();
    setTestDb(null);
    await destroyTestDatabase(pglite);
  });

  const bearer = "test-fresh-private-bearer";
  const userId = "uncover-user";
  const enabledUncoverCapabilities = {
    ...liveCapabilities,
    features: { ...liveCapabilities.features, account: false, uncover: true },
  };

  async function seedUncoverGrant() {
    const remote = transport((input) =>
      path(input) === UNC_CLOUD_PATHS.register ? dcr() : verifyOk(),
    );
    expect(await ensureRegistration(db, { transport: remote })).toMatchObject({ state: "active" });
    await db
      .update(instanceSettings)
      .set({
        value: {
          ...must(await readUncCloudSettings(db), "registration"),
          capabilities: enabledUncoverCapabilities,
          capabilities_fetched_at: new Date().toISOString(),
        },
      })
      .where(eq(instanceSettings.key, "unc_cloud"));
    await db
      .insert(users)
      .values({ id: userId, name: "Uncover User", email: "uncover-user@example.test" });
    const identity = {
      id: "uncover-link",
      userId,
      providerId: "unc_cloud",
      accountId: "external-user",
    };
    await db.insert(credentialAccounts).values({
      ...identity,
      cloudOrgId: "external-org",
      cloudClientId: "client-a",
      cloudGrantId: "grant",
      cloudGrantAcked: true,
      cloudScopes: ["openid", "unc.uncover"],
      accessToken: encryptCloudCredentialToken("accessToken", identity, bearer),
      accessTokenExpiresAt: new Date(Date.now() + 300_000),
      refreshToken: encryptCloudCredentialToken("refreshToken", identity, "old-refresh"),
    });
  }

  it("prioritizes the client veto and dial-out before the capability cache", async () => {
    vi.stubEnv("UNC_CLOUD_ACCESS", "none");
    resetServerEnvCache();
    const veto = vi.spyOn(authExtensions, "uncCloudClientEnabled").mockReturnValue(false);
    expect(await resolveUncoverAvailability(db, userId)).toEqual({ state: "hidden" });
    veto.mockReturnValue(true);
    expect(await resolveUncoverAvailability(db, userId)).toEqual({
      state: "disabled",
      reason: "access",
    });
    vi.stubEnv("UNC_CLOUD_ACCESS", "all");
    resetServerEnvCache();
    await db
      .insert(instanceSettings)
      .values({ key: "unc_cloud", value: sql`'{"capabilities":{}}'::jsonb` });
    expect(await readUncCloudSettingsTolerant(db)).toEqual({ settings: null, malformed: true });
    expect(await resolveUncoverAvailability(db, userId)).toEqual({
      state: "disabled",
      reason: "feature_off",
    });
  });

  it("distinguishes uncover feature freshness, registration, link, scope, and role", async () => {
    const settings = {
      capabilities: enabledUncoverCapabilities,
      capabilities_fetched_at: revisionAt.toISOString(),
    };
    const matrix = (now: Date, publicOrigin: string | null = originA) =>
      computeUncCloudVisibility("uncover", {
        clientEnabled: true,
        settings,
        now,
        decision: () => ({ allowed: true }),
        publicOrigin,
        canCreateRuntime: false,
      });
    const expiry = +revisionAt + 2_000 * enabledUncoverCapabilities.ttlSeconds;
    expect(matrix(new Date(expiry))).toEqual({ state: "enabled" });
    expect(matrix(new Date(expiry + 1))).toEqual({ state: "disabled", reason: "feature_off" });
    expect(matrix(new Date(expiry + 1), null)).toEqual({ state: "disabled", reason: "public_url" });
    await seedUncoverGrant();
    expect(await resolveUncoverAvailability(db, "unlinked")).toEqual({
      state: "disabled",
      reason: "not_linked",
    });
    const role = { userId, isValidator: false, autonomous: false };
    expect(await resolveUncoverMode(db, role)).toBe("full");
    expect(await resolveUncoverMode(db, { ...role, isValidator: true })).toBe("read");
    expect(await resolveUncoverMode(db, { ...role, autonomous: true })).toBe("read");
    await db
      .update(users)
      .set({ uiPrefs: { uncover: false } })
      .where(eq(users.id, userId));
    expect(await resolveUncoverMode(db, role)).toBe("off");
    await db
      .update(credentialAccounts)
      .set({ cloudReauthRequiredAt: new Date() })
      .where(eq(credentialAccounts.userId, userId));
    expect(await resolveUncoverAvailability(db, userId)).toEqual({
      state: "disabled",
      reason: "reauth_required",
    });
    await db
      .update(credentialAccounts)
      .set({ cloudScopes: ["openid"] })
      .where(eq(credentialAccounts.userId, userId));
    expect(await resolveUncoverAvailability(db, userId)).toEqual({
      state: "disabled",
      reason: "missing_scope",
    });
    expect(UNCOVER_BOARD_PURPOSE.security).toMatch(/privately/);
  });

  it("checks required scope on cache hits and durably keeps a downgraded refresh", async () => {
    await seedUncoverGrant();
    const options = { requiredScope: "unc.uncover" };
    expect(await getUncCloudAccessToken(userId, db, options)).toBe(bearer);
    await db
      .update(credentialAccounts)
      .set({ accessTokenExpiresAt: new Date(0) })
      .where(eq(credentialAccounts.userId, userId));
    const remote = transport(() =>
      Response.json({
        access_token: "rotated-access",
        refresh_token: "rotated-refresh",
        scope: "openid",
        token_type: "Bearer",
        expires_in: 300,
      }),
    );
    await expect(
      getUncCloudAccessToken(userId, db, { ...options, transport: remote }),
    ).rejects.toBeInstanceOf(UncCloudScopeMissingError);
    expect(await getUncCloudAccessToken(userId, db)).toBe("rotated-access");
    await expect(
      getUncCloudAccessToken(userId, db, { ...options, transport: remote }),
    ).rejects.toBeInstanceOf(UncCloudScopeMissingError);
    expect(remote).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      op: "createTopic",
      input: { hub_ref: "/npm/example", board: "issues", title: "Finding", post: "Details" },
    },
    { op: "createPost", input: { topic_ref: "/npm/example/1", post: "Details" } },
    { op: "propose", input: { topic_ref: "/npm/example/1", post: "Details" } },
  ] as const)(
    "rejects invalid solution on the $op boundary before auth and fetch",
    async ({ op, input }) => {
      const bearer = vi.fn(() => Promise.resolve("test-bearer"));
      const fetch = vi.fn(() =>
        Promise.resolve(
          Response.json({ ref: "/npm/example/1", id: "1", rank: 2, status: "published" }),
        ),
      );
      const client = createUncoverHttpClient({ bearer, fetch });
      const run = () => {
        const key = "default-protocol";
        const solution = "first\nsecond";
        if (op === "createTopic") return client.createTopic({ ...input, solution }, key);
        if (op === "createPost") return client.createPost({ ...input, solution }, key);
        return client.propose({ ...input, solution }, key);
      };
      await expect(Promise.resolve().then(run)).rejects.toThrow(/Solution must be on one line/);
      expect(bearer).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("sends protocol 3 and preserves solution writes", async () => {
    const fetch = vi.fn((_path: string, _init: RequestInit) =>
      Promise.resolve(
        Response.json({ ref: "/npm/example/1", id: "1", rank: 2, status: "published" }),
      ),
    );
    const client = createUncoverHttpClient({ bearer: () => Promise.resolve("test-bearer"), fetch });
    const solution = "Use the compatibility flag.";
    const topic = {
      hub_ref: "/npm/example",
      board: "issues",
      title: "Finding",
      post: "Details",
      solution,
    } as const;
    const topic_ref = "/npm/example/1";
    const reply = { topic_ref, post: "Details", solution };
    const replace = { topic_ref, solution };
    const clear = { topic_ref, solution: null };
    await client.createTopic(topic, "create-topic");
    await client.createPost(reply, "create-post");
    await client.propose(replace, "replace");
    await client.propose(clear, "clear");
    expect(
      fetch.mock.calls.map(([url, init]) => ({
        url,
        protocol: new Headers(init.headers).get("x-uncover-protocol"),
        body: requestBody(init),
      })),
    ).toEqual(
      [
        [UNCOVER_API_PATHS.createTopic, topic],
        [UNCOVER_API_PATHS.createPost, reply],
        [UNCOVER_API_PATHS.propose, replace],
        [UNCOVER_API_PATHS.propose, clear],
      ].map(([url, body]) => ({
        url,
        protocol: "3",
        body,
      })),
    );
  });

  it("retries ambiguous writes once with the same key and scrubs returned strings", async () => {
    await seedUncoverGrant();
    const remote = transport(() =>
      Response.json({ ref: `/topic/${bearer}`, rank: 2, future_field: { nested: true } }),
    ).mockRejectedValueOnce(new Error(`drop with ${bearer}`));
    const client = createHttpUncoverClient(userId, db, { transport: remote });
    const topic = {
      hub_ref: "/npm/example",
      board: "issues",
      title: "Example",
      post: "Text",
    } as const;
    expect(await client.createTopic(topic, "same-command")).toEqual({
      ref: "/topic/[redacted]",
      rank: 2,
      status: "published",
    });
    expect(remote).toHaveBeenCalledTimes(2);
    for (const [input, init] of remote.mock.calls) {
      expect(path(input)).toBe(UNCOVER_API_PATHS.createTopic);
      const headers = new Headers(init?.headers);
      expect(headers.get("Authorization")).toBe(`Bearer ${bearer}`);
      expect(headers.get("Idempotency-Key")).toBe("same-command");
      expect(headers.get("X-Uncover-Protocol")).toBe(String(UNCOVER_CLIENT_PROTOCOL_VERSION));
      expect(headers.get("Content-Type")).toBe("application/json");
      expect(requestBody(init)).toEqual(topic);
    }
    expect(UNCOVER_ACCEPTED_PROTOCOL_VERSIONS).toEqual([3]);

    remote
      .mockReset()
      .mockImplementation(() =>
        Promise.resolve(
          Response.json(
            { error: "lint", rule: "lint", hint: "Fix it.", future_field: [1] },
            { status: 422 },
          ),
        ),
      );
    await expect(client.createTopic(topic, "rejected-command")).rejects.toMatchObject({
      code: "rejected",
      rejection: { error: "lint", rule: "lint", hint: "Fix it." },
    });

    remote
      .mockReset()
      .mockImplementation(() => Promise.resolve(new Response(bearer, { status: 503 })));
    await expect(client.createTopic(topic, "same-command")).rejects.toMatchObject({
      code: "unavailable",
      message: "uncover is temporarily unavailable",
    });
    expect(remote).toHaveBeenCalledTimes(2);

    remote.mockReset().mockRejectedValue(new Error(bearer));
    await expect(client.createTopic(topic, "same-command")).rejects.toMatchObject({
      code: "unreachable",
      message: "could not reach uncover",
    });
    expect(remote).toHaveBeenCalledTimes(2);

    await db
      .update(credentialAccounts)
      .set({ accessTokenExpiresAt: new Date(0) })
      .where(eq(credentialAccounts.userId, userId));
    vi.stubEnv("UNC_CLOUD_ACCESS", "runtimes");
    resetServerEnvCache();
    remote.mockClear();
    await expect(client.createTopic(topic, "same-command")).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(remote).not.toHaveBeenCalled();
  });

  it("replays the committed reply after a write response is truncated after headers", async () => {
    await seedUncoverGrant();
    const committed = new Map<string, string>();
    let writes = 0;
    let bodyFailures = 0;

    const truncated = (body: string) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(body.slice(0, -1)));
          },
          pull(controller) {
            bodyFailures++;
            controller.error(new Error(`socket closed: ${bearer}`));
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const remote = transport((input, init) => {
      expect(path(input)).toBe(UNCOVER_API_PATHS.createTopic);
      const key = must(new Headers(init?.headers).get("Idempotency-Key"), "write key");
      const replay = committed.get(key);
      if (replay !== undefined)
        return key === "persistent" ? truncated(replay) : new Response(replay);
      const original = JSON.stringify({ ref: `/topics/${String(++writes)}`, rank: 3 });
      committed.set(key, original);
      return truncated(original);
    });
    const client = createHttpUncoverClient(userId, db, { transport: remote });
    const topic = {
      hub_ref: "/npm/example",
      board: "issues",
      title: "Example",
      post: "Text",
    } as const;
    const sentKeys = () =>
      remote.mock.calls.map(([, init]) => new Headers(init?.headers).get("Idempotency-Key"));

    await expect(client.createTopic(topic, "replay")).resolves.toEqual({
      ref: "/topics/1",
      rank: 3,
      status: "published",
    });
    expect(sentKeys()).toEqual(["replay", "replay"]);
    expect(writes).toBe(1);
    expect(bodyFailures).toBe(1);

    remote.mockClear();
    const failed = client.createTopic(topic, "persistent");
    await expect(failed).rejects.toMatchObject({
      code: "unreachable",
      message: "could not reach uncover",
    });
    await expect(failed).rejects.not.toHaveProperty("cause");
    expect(sentKeys()).toEqual(["persistent", "persistent"]);
    expect(writes).toBe(2);
    expect(bodyFailures).toBe(3);
  });

  it("reports queued writes from the body status or a legacy HTTP 202", async () => {
    await seedUncoverGrant();
    const remote = transport(() => Response.json({}));
    const client = createHttpUncoverClient(userId, db, { transport: remote });
    const writes = [
      () =>
        client.createTopic(
          { hub_ref: "/npm/example", board: "issues", title: "Example", post: "Text" },
          "topic",
        ),
      () => client.createPost({ topic_ref: "/npm/example/issues/1", post: "Text" }, "post"),
      () => client.propose({ topic_ref: "/npm/example/issues/1", post: "Text" }, "proposal"),
    ];
    for (const [index, write] of writes.entries()) {
      const body = index === 0 ? { ref: "/r", rank: 1 } : { ref: "/r", id: "i", rank: 1 };
      for (const [status, extra, expected] of [
        [201, {}, "published"],
        [202, {}, "queued"],
        [200, { status: "queued" }, "queued"],
        [202, { status: "published" }, "published"],
      ] as const) {
        remote.mockResolvedValueOnce(Response.json({ ...body, ...extra }, { status }));
        expect(await write()).toEqual({ ...body, status: expected });
      }
    }
  });

  it("does not retry a write with fully read malformed JSON or an invalid response schema", async () => {
    await seedUncoverGrant();
    const remote = transport(() => new Response(null, { status: 500 }));
    const client = createHttpUncoverClient(userId, db, { transport: remote });
    const topic = {
      hub_ref: "/npm/example",
      board: "issues",
      title: "Example",
      post: "Text",
    } as const;
    for (const body of [`{"ref":"${bearer}"`, JSON.stringify({ ref: bearer, rank: 100 })]) {
      remote.mockClear().mockResolvedValueOnce(new Response(body));
      await expect(client.createTopic(topic, "bad-reply")).rejects.toMatchObject({
        code: "bad_response",
        message: "uncover returned an invalid response",
      });
      expect(remote).toHaveBeenCalledTimes(1);
    }
  });

  it("maps statuses without leaking bearer or retrying reads or definite refusals", async () => {
    await seedUncoverGrant();
    const remote = transport(() => new Response(bearer, { status: 404 }));
    const client = createHttpUncoverClient(userId, db, { transport: remote });
    await expect(client.search({ query: "example" })).rejects.toMatchObject({ code: "not_found" });
    expect(remote).toHaveBeenCalledTimes(1);
    expect(requestBody(remote.mock.calls[0]?.[1])).toEqual({
      query: "example",
      sort: "rank",
      skip: 0,
      limit: 5,
    });
    remote.mockReset().mockImplementation(() => {
      throw new Error(bearer);
    });
    await expect(client.search({})).rejects.toMatchObject({
      code: "unreachable",
      message: "could not reach uncover",
    });
    expect(remote).toHaveBeenCalledTimes(1);
    remote.mockReset().mockResolvedValueOnce(
      Response.json(
        {
          error: bearer,
          rule: "possible_duplicates",
          hint: bearer,
          possible_duplicates: [{ ref: "/topic/example", title: bearer, rank: "new" }],
        },
        { status: 409 },
      ),
    );
    await expect(
      client.createPost({ topic_ref: "/topic/example", post: "Text" }, "write"),
    ).rejects.toMatchObject({
      code: "rejected",
      message: "uncover rejected",
      rejection: {
        error: "[redacted]",
        hint: "[redacted]",
        possible_duplicates: [{ ref: "/topic/example", title: "[redacted]", rank: "new" }],
      },
    });
    expect(remote).toHaveBeenCalledTimes(1);
    remote.mockResolvedValueOnce(Response.json({ bearer }, { status: 422 }));
    await expect(client.read({ ref: "/unknown" })).rejects.toMatchObject({
      code: "bad_response",
      message: "uncover returned an invalid response",
    });
  });

  async function proof() {
    return getProof(new Request(`${originA}${UNC_CLOUD_PATHS.proof}?nonce=${nonce}`));
  }

  it("persists pending before Verify, supplies wire headers and proves the committed bundle", async () => {
    expect((await proof()).status).toBe(404);
    const remote = transport(async (input, init, options) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("Unc-App-Version")).toMatch(/^\d+\.\d+\.\d+/);
      expect(Number(headers.get("Unc-Runtime-Protocol-Version"))).toBeGreaterThan(0);
      expect(options).toMatchObject({ totalDeadlineMs: 5000, maxBodyBytes: 1_048_576 });
      if (path(input) === UNC_CLOUD_PATHS.register) {
        const metadata = registrationRequestSchema.parse(requestBody(init));
        expect(metadata.redirect_uris).toEqual([`${originA}${UNC_CLOUD_PATHS.callback}`]);
        return dcr();
      }
      expect(path(input)).toBe(UNC_CLOUD_PATHS.verify);
      expect((await readUncCloudSettings(db))?.registration_state).toBe("pending");
      expect(await readAuthConfigRevision(db)).toBe(1);
      expect(headers.get("Authorization")).toBe(
        `Basic ${Buffer.from("client-a:secret-client-a").toString("base64")}`,
      );
      const response = await proof();
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(uncCloudProofResponseSchema.parse(await response.json())).toEqual({
        clientId: "client-a",
        proof: createHmac("sha256", "secret-client-a")
          .update(`${nonce}\nclient-a\n${originA}`)
          .digest("base64url"),
      });
      return verifyOk();
    });
    expect(await ensureRegistration(db, { transport: remote })).toMatchObject({ state: "active" });
    expect(remote).toHaveBeenCalledTimes(2);
    expect(await readAuthConfigRevision(db)).toBe(2);
    const settings = must(await readUncCloudSettings(db), "registration");
    expect(settings.client_secret_enc).toMatch(/^as1\./);
    const sync = must((await db.select().from(uncCloudSync))[0], "sync row");
    expect(sync.dueAt).toBeInstanceOf(Date);
    expect(sync).toMatchObject({
      registrationLeaseToken: null,
      registrationLeaseExpiresAt: null,
    });
  });

  it("rejects concurrent registration, then expires the lease and discards the late DCR", async () => {
    const entered = barrier();
    const release = barrier();
    const delayed = transport(async () => {
      entered.release();
      await release.wait;
      return dcr("late");
    });
    const original = ensureRegistration(db, { transport: delayed });
    await entered.wait;
    try {
      const immediate = transport((input) =>
        path(input) === UNC_CLOUD_PATHS.register ? dcr("winner") : verifyOk(),
      );
      expect(await ensureRegistration(db, { transport: immediate })).toEqual({
        state: "registration_pending",
      });
      await expect(reregister(db, { transport: immediate })).rejects.toBeInstanceOf(
        UncCloudRegistrationInProgressError,
      );
      expect(immediate).not.toHaveBeenCalled();
      await db.update(uncCloudSync).set({
        registrationLeaseExpiresAt: sql`date_trunc('milliseconds', now()) - interval '1 second'`,
      });
      expect(await ensureRegistration(db, { transport: immediate })).toMatchObject({
        state: "active",
        bundle: { client_id: "winner" },
      });
    } finally {
      release.release();
    }
    expect(await original).toEqual({ state: "registration_pending" });
    expect(delayed).toHaveBeenCalledTimes(1);
    expect((await readUncCloudSettings(db))?.client_id).toBe("winner");
  });

  it("uses only exact 410 pending-tombstone refusals for replacement; invalid does not retry", async () => {
    const initial = transport((input) =>
      path(input) === UNC_CLOUD_PATHS.register ? dcr() : refusal(410, "other"),
    );
    expect(await ensureRegistration(db, { transport: initial })).toEqual({
      state: "registration_pending",
    });
    expect((await readUncCloudSettings(db))?.client_id).toBe("client-a");
    let verifyCount = 0;
    const retry = transport((input) =>
      path(input) === UNC_CLOUD_PATHS.register
        ? dcr("client-b")
        : verifyCount++ === 0
          ? refusal(410, "registration_expired")
          : refusal(403, "registration_revoked"),
    );
    expect(await ensureRegistration(db, { transport: retry })).toEqual({
      state: "registration_invalid",
    });
    expect(retry.mock.calls.map(([input]) => path(input))).toEqual([
      UNC_CLOUD_PATHS.verify,
      UNC_CLOUD_PATHS.register,
      UNC_CLOUD_PATHS.verify,
    ]);
    await markRegistrationInvalid(db, "client-a", "invalid_client");
    const revoked = await readUncCloudSettings(db);
    expect(revoked).toMatchObject({
      client_id: "client-b",
      registration_invalid_reason: "revoked",
    });
    expect(typeof revoked?.registration_invalid_at).toBe("string");
    retry.mockClear();
    expect(await ensureRegistration(db, { transport: retry })).toEqual({
      state: "registration_invalid",
    });
    expect(retry).not.toHaveBeenCalled();
  });

  it("reconciles uncertain PUT at the current origin even after the origin is rolled back", async () => {
    const initial = transport((input) =>
      path(input) === UNC_CLOUD_PATHS.register ? dcr() : refusal(503, "instance_unreachable"),
    );
    await ensureRegistration(db, { transport: initial });
    setPublicOrigin(originB);
    const putDropped = transport(async (input, init) => {
      expect(isPut(input, init)).toBe(true);
      expect(replaceOriginRequestSchema.parse(requestBody(init)).redirect_uris).toEqual([
        `${originB}${UNC_CLOUD_PATHS.callback}`,
      ]);
      expect(await readUncCloudSettings(db)).toMatchObject({
        registered_url: originA,
        pending_url: originB,
      });
      throw new Error("dropped");
    });
    expect(await ensureRegistration(db, { transport: putDropped })).toEqual({
      state: "registration_pending",
    });
    setPublicOrigin(originA);
    const reconcile = transport(async (input, init) => {
      if (path(input) === UNC_CLOUD_PATHS.verify) return verifyOk();
      expect(isPut(input, init)).toBe(true);
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer rat-client-a");
      const request = replaceOriginRequestSchema.parse(requestBody(init));
      expect(request.redirect_uris).toEqual([`${originA}${UNC_CLOUD_PATHS.callback}`]);
      expect(await readUncCloudSettings(db)).toMatchObject({ pending_url: originA });
      return Response.json({ ...request, registration_access_token: "rotated" });
    });
    expect(await ensureRegistration(db, { transport: reconcile })).toMatchObject({
      state: "active",
      bundle: { client_id: "client-a", registered_url: originA },
    });
    expect(reconcile).toHaveBeenCalledTimes(2);
    const settled = must(await readUncCloudSettings(db), "registration");
    expect(settled.pending_url).toBeUndefined();
    expect(
      decryptUncCloudSettingSecret(
        "registration_access_token_enc",
        must(settled.registration_access_token_enc, "RAT"),
      ),
    ).toBe("rotated");
  });

  it("changes a pending origin before Verify and refuses a foreign stored management URI", async () => {
    const first = transport((input) =>
      path(input) === UNC_CLOUD_PATHS.register ? dcr() : refusal(429, "instance_unreachable"),
    );
    await ensureRegistration(db, { transport: first });
    setPublicOrigin(originB);
    const next = transport((input, init) => {
      if (path(input) === UNC_CLOUD_PATHS.verify) return verifyOk();
      expect(isPut(input, init)).toBe(true);
      const body = replaceOriginRequestSchema.parse(requestBody(init));
      expect(body.redirect_uris).toEqual([`${originB}${UNC_CLOUD_PATHS.callback}`]);
      return Response.json(body);
    });
    expect(await ensureRegistration(db, { transport: next })).toMatchObject({
      state: "active",
      bundle: { client_id: "client-a", registered_url: originB },
    });
    const current = must(await readUncCloudSettings(db), "registration");
    await db
      .update(instanceSettings)
      .set({
        value: {
          ...current,
          registration_client_uri: "https://foreign.example/settings",
        },
      })
      .where(eq(instanceSettings.key, "unc_cloud"));
    setPublicOrigin(originA);
    next.mockClear();
    expect(await ensureRegistration(db, { transport: next })).toEqual({
      state: "registration_pending",
    });
    expect(next).not.toHaveBeenCalled();
  });

  it.each(["non-201", "transport"] as const)(
    "preserves the committed registration and links when replacement DCR fails: %s",
    async (failure) => {
      const first = transport((input) =>
        path(input) === UNC_CLOUD_PATHS.register ? dcr() : verifyOk(),
      );
      await ensureRegistration(db, { transport: first });
      await db.insert(users).values({ id: "user", name: "Test User", email: "cloud@example.test" });
      await db.insert(credentialAccounts).values({
        id: "cloud",
        userId: "user",
        providerId: "unc_cloud",
        accountId: "sub",
        cloudOrgId: "remote",
      });
      const [before, links, sync, authRevision] = await Promise.all([
        db.select().from(instanceSettings),
        db.select().from(credentialAccounts),
        db.select().from(uncCloudSync),
        readAuthConfigRevision(db),
      ]);
      const remote = transport(() => {
        if (failure === "transport") throw new Error("synthetic dropped registration");
        return refusal(503, "unavailable");
      });

      expect(await reregister(db, { transport: remote })).toEqual({ state: "registration_failed" });
      expect(remote.mock.calls.map(([url]) => path(url))).toEqual([UNC_CLOUD_PATHS.register]);
      expect(await db.select().from(instanceSettings)).toEqual(before);
      expect(await db.select().from(credentialAccounts)).toEqual(links);
      expect(await db.select().from(uncCloudSync)).toEqual(sync);
      expect(await readAuthConfigRevision(db)).toEqual(authRevision);
    },
  );

  it("reports a committed replacement as pending after a Verify transport failure", async () => {
    const first = transport((input) =>
      path(input) === UNC_CLOUD_PATHS.register ? dcr() : verifyOk(),
    );
    await ensureRegistration(db, { transport: first });
    const remote = transport((input) => {
      if (path(input) === UNC_CLOUD_PATHS.register) return dcr("client-b");
      throw new Error("synthetic dropped verification");
    });
    expect(await reregister(db, { transport: remote })).toEqual({ state: "registration_pending" });
    expect(await readUncCloudSettings(db)).toMatchObject({
      client_id: "client-b",
      registration_state: "pending",
    });
    expect(remote.mock.calls.map(([url]) => path(url))).toEqual([
      UNC_CLOUD_PATHS.register,
      UNC_CLOUD_PATHS.verify,
    ]);
    expect(await ensureRegistration(db, { transport: first })).toMatchObject({
      state: "active",
      bundle: { client_id: "client-b" },
    });
  });

  it("clears capabilities and cloud-only credentials atomically when explicitly re-registering", async () => {
    const first = transport((input) =>
      path(input) === UNC_CLOUD_PATHS.register ? dcr() : verifyOk(),
    );
    await ensureRegistration(db, { transport: first });
    await db.insert(users).values({ id: "user", name: "Test User", email: "cloud@example.test" });
    await db.insert(credentialAccounts).values([
      {
        id: "cloud",
        userId: "user",
        providerId: "unc_cloud",
        accountId: "sub",
        cloudOrgId: "remote",
      },
      { id: "github", userId: "user", providerId: "github", accountId: "forge" },
    ]);
    const current = must(await readUncCloudSettings(db), "registration");
    await db
      .update(instanceSettings)
      .set({
        value: {
          ...current,
          capabilities: liveCapabilities,
          capabilities_fetched_at: revisionAt.toISOString(),
          capabilities_client_id: "client-a",
        },
      })
      .where(eq(instanceSettings.key, "unc_cloud"));
    const next = transport(async (input) => {
      if (path(input) === UNC_CLOUD_PATHS.register) return dcr("client-b");
      expect(await db.select({ id: credentialAccounts.id }).from(credentialAccounts)).toEqual([
        { id: "github" },
      ]);
      expect(await readUncCloudSettings(db)).not.toHaveProperty("capabilities");
      return verifyOk();
    });
    expect(await reregister(db, { transport: next })).toMatchObject({
      state: "active",
      bundle: { client_id: "client-b" },
    });
  });

  it("guards the proof, refresh, registration and client fetch without requests or rows", async () => {
    vi.spyOn(authExtensions, "uncCloudClientEnabled").mockReturnValue(false);
    const remote = transport(() => dcr());
    await expect(ensureRegistration(db, { transport: remote })).rejects.toBeInstanceOf(
      UncCloudClientDisabledError,
    );
    await expect(requestCapabilitiesRefresh(db)).rejects.toBeInstanceOf(
      UncCloudClientDisabledError,
    );
    expect(() =>
      uncCloudClientFetch("any", UNC_CLOUD_PATHS.capabilities, {}, { transport: remote }),
    ).toThrow(UncCloudClientDisabledError);
    expect((await proof()).status).toBe(404);
    expect(await db.select().from(uncCloudSync)).toEqual([]);
    expect(await readUncCloudSettings(db)).toBeNull();
    expect(remote).not.toHaveBeenCalled();
  });

  it("drops a late anonymous response after activation, then binds the authenticated cache to that client", async () => {
    await requestCapabilitiesRefresh(db);
    const registrationRemote = transport((input) =>
      path(input) === UNC_CLOUD_PATHS.register ? dcr() : verifyOk(),
    );
    let fetched = 0;
    const remote = transport(async (input, init) => {
      expect(path(input)).toBe(UNC_CLOUD_PATHS.capabilities);
      if (fetched++ === 0) {
        expect(new Headers(init?.headers).has("Authorization")).toBe(false);
        await ensureRegistration(db, { transport: registrationRemote });
      } else {
        expect(new Headers(init?.headers).get("Authorization")).toMatch(/^Basic /);
      }
      return Response.json(liveCapabilities);
    });
    const job = createUncCloudCapabilitiesJob(db, { transport: remote });
    const [first] = await job.claim(db, { limit: 1 });
    expect(await requestCapabilitiesRefresh(db)).toBe(false);
    await executeDueWorkItem(job, must(first, "anonymous claim"));
    expect(await readUncCloudSettings(db)).not.toHaveProperty("capabilities");
    const [second] = await job.claim(db, { limit: 1 });
    await executeDueWorkItem(job, must(second, "active claim"));
    expect(await readUncCloudSettings(db)).toMatchObject({
      capabilities_client_id: "client-a",
      capabilities: liveCapabilities,
    });
    const row = must((await db.select().from(uncCloudSync))[0], "scheduled");
    expect(row.dueAt?.getTime()).toBeGreaterThan(Date.now() + 86_390_000);
    expect(await requestCapabilitiesRefresh(db)).toBe(false);
  });

  it("preserves the last successful cache on failure, reserves attempts and uses retry backoff", async () => {
    await requestCapabilitiesRefresh(db);
    const first = createUncCloudCapabilitiesJob(db, {
      transport: transport(() => Response.json({ ...liveCapabilities, ttlSeconds: 42 })),
    });
    const [success] = await first.claim(db, { limit: 1 });
    await executeDueWorkItem(first, must(success, "first attempt"));
    const current = await readUncCloudSettings(db);
    expect(current).toMatchObject({ capabilities: { ttlSeconds: 42 } });
    await db
      .update(uncCloudSync)
      .set({ lastAttemptAt: sql`date_trunc('milliseconds', now()) - interval '11 minutes'` });
    expect(await requestCapabilitiesRefresh(db)).toBe(true);
    expect(await requestCapabilitiesRefresh(db)).toBe(false);
    const remote = transport(() => Response.json({ ...liveCapabilities, ttlSeconds: -1 }));
    const next = createUncCloudCapabilitiesJob(db, { transport: remote });
    const [failure] = await next.claim(db, { limit: 1 });
    const attempt = must(failure, "failing attempt");
    const result = await next.run(attempt);
    expect(result).toEqual({ retryable: "unc_cloud_capabilities_invalid" });
    await next.run(attempt);
    expect(remote).toHaveBeenCalledTimes(1);
    await next.complete(attempt, result);
    expect(await readUncCloudSettings(db)).toEqual(current);
    const sync = must((await db.select().from(uncCloudSync))[0], "sync row");
    expect(sync.retryNotBefore).toBeInstanceOf(Date);
    expect(sync).toMatchObject({
      attempts: 1,
      lastError: "unc_cloud_capabilities_invalid",
    });
    expect(await requestCapabilitiesRefresh(db)).toBe(false);
  });
});
