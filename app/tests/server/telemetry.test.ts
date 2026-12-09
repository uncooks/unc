import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { context, trace } from "@opentelemetry/api";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { readFileSync, rmSync } from "node:fs";
import { promisify } from "node:util";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { resetServerEnvCache, serverEnv } from "@/env/server";
import { sendTelemetryHeartbeat } from "@/server/telemetry/send";
import { accountTid } from "@/server/telemetry/account-tid";
import { collectHeartbeat } from "@/server/telemetry/collect";
import {
  telemetryAppVersion,
  telemetryDeployMode,
  telemetryEnvState,
} from "@/server/telemetry/env";
import { registeredDueWorkJobs } from "@/server/scheduler/due-work";
import { renderTelemetryDocs } from "../../scripts/telemetry-docs";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import {
  ADAPTERS_V1,
  DEPLOY_MODES_V1,
  heartbeatSchemaV1,
  MAX_BODY_BYTES,
  SHIPPED_SCHEMAS,
  INTEGRATION_PROVIDERS_V1,
  RUNTIME_OWNER_TYPES_V1,
  TASK_KINDS_V1,
  TASK_SOURCES_V1,
} from "@/lib/telemetry/schema";
import {
  ADAPTER_MAP_V1,
  INTEGRATION_PROVIDER_MAP_V1,
  RUNTIME_OWNER_TYPE_MAP_V1,
  TASK_KIND_MAP_V1,
  TASK_SOURCE_MAP_V1,
} from "@/server/telemetry/enum-maps";
import {
  accounts,
  accountIntegrations,
  agents,
  projectLoops,
  projects,
  projectSubscriptions,
  runtimes,
  sessions,
  tasks,
  telemetryHeartbeat,
  userPushSubscriptions,
} from "@/server/db/schema";
import { publicFetch } from "@/server/network/public-fetch";
import {
  dialOutAllowed,
  dialOutDecision,
  uncCloudOrigin,
  uncCloudUrl,
  warnUnknownDialOutTokens,
} from "@/server/unc-cloud/access";
import { DialOutDeniedError, uncCloudFetch } from "@/server/unc-cloud/fetch";
import {
  createFakeGitLabCertificateAuthority,
  createLoopbackTlsCertificate,
} from "../../e2e/helpers/fake-gitlab";
import {
  createTelemetryHeartbeatJob,
  registerSchedulerDueWorkJobs,
} from "@/server/scheduler/due-work-jobs";
import {
  nextTelemetryDueAt,
  runTelemetryHeartbeat,
  seedTelemetryHeartbeat,
  telemetryOffsetSeconds,
  telemetryStartupMessage,
} from "@/server/telemetry/schedule";
import {
  ensureTelemetrySettings,
  markSent,
  readTelemetrySettings,
  setTelemetryEnabled,
} from "@/server/telemetry/settings";
import { describe, expect, it, vi } from "vitest";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import heartbeatV1Fixture from "../fixtures/telemetry/heartbeat-v1.json";

describe("heartbeat V1", () => {
  it("accepts the two-account wire fixture", () => {
    expect(heartbeatSchemaV1.parse(heartbeatV1Fixture).accounts).toHaveLength(2);
  });

  it("maps domain values only to frozen V1 labels", () => {
    expect(Object.isFrozen(DEPLOY_MODES_V1)).toBe(true);
    for (const [map, labels] of [
      [ADAPTER_MAP_V1, ADAPTERS_V1],
      [INTEGRATION_PROVIDER_MAP_V1, INTEGRATION_PROVIDERS_V1],
      [RUNTIME_OWNER_TYPE_MAP_V1, RUNTIME_OWNER_TYPES_V1],
      [TASK_KIND_MAP_V1, TASK_KINDS_V1],
      [TASK_SOURCE_MAP_V1, TASK_SOURCES_V1],
    ] as const) {
      expect(Object.isFrozen(labels)).toBe(true);
      for (const value of Object.values(map)) expect(labels).toContain(value);
    }
  });
});

it("collects and sends a database snapshot through the fenced heartbeat path", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const now = new Date("2026-11-18T12:00:00.000Z");
    await db
      .insert(accounts)
      .values({ id: "private-account-id", slug: "private-slug", createdAt: now });
    await seedTelemetryHeartbeat(db, now);
    await db.update(telemetryHeartbeat).set({ dueAt: now });
    const fetch = vi
      .fn<typeof publicFetch>()
      .mockResolvedValue(new Response(null, { status: 204 }));
    const job = createTelemetryHeartbeatJob(db, {
      env: { NODE_ENV: "production" },
      fetch,
      now,
    });
    const [item] = await job.claim(db, { limit: 1 });
    if (!item) throw new Error("Heartbeat row was not claimed");
    const outcome = await job.run(item, new AbortController().signal);
    await job.complete(item, outcome);
    expect(fetch).toHaveBeenCalledOnce();
    const [endpoint, request, options] = fetch.mock.calls[0] ?? [];
    expect(endpoint).toEqual(new URL("https://t.unc.sh/v1/heartbeat"));
    expect(request?.body).toContain('"accounts_count":1');
    expect(request?.body).not.toMatch(/private-account-id|private-slug/);
    expect(options).toEqual({ httpsOnly: true, totalDeadlineMs: 5000 });
    expect(await readTelemetrySettings(db)).toMatchObject({ last_sent_day: "2026-11-18" });
  } finally {
    await destroyTestDatabase(pglite);
  }
});

const production = { NODE_ENV: "production" };
const now = new Date("2026-11-18T12:00:00.000Z");

describe("wire contract and deployment inputs", () => {
  it("ships a zod-only schema and snapshots each shipped version", () => {
    const source = readFileSync(
      new URL("../../src/lib/telemetry/schema.ts", import.meta.url),
      "utf8",
    );
    expect(source.match(/^import\b[^;]*/gm)).toEqual(['import { z } from "zod"']);
    for (const [version, schema] of Object.entries(SHIPPED_SCHEMAS)) {
      expect(z.toJSONSchema(schema)).toMatchSnapshot(`heartbeat v${version}`);
    }
    expect(MAX_BODY_BYTES).toBe(256 * 1024);
    expect(heartbeatSchemaV1.safeParse({ ...heartbeatV1Fixture, salt: "private" }).success).toBe(
      false,
    );
    expect(
      heartbeatSchemaV1.safeParse({
        ...heartbeatV1Fixture,
        runtimes_connected_7d_by_owner_type: { account: 0, user: 0, other: 0, invalid: 1 },
      }).success,
    ).toBe(false);
    expect(heartbeatSchemaV1.safeParse({ ...heartbeatV1Fixture, accounts_count: -1 }).success).toBe(
      false,
    );
    expect(
      heartbeatSchemaV1.safeParse({ ...heartbeatV1Fixture, accounts_count: 1.5 }).success,
    ).toBe(false);
  });

  it.each(["1.2.3", "1.0.0-alpha.1", "1.0.0+build.5", "1.0.0-rc.1+sha.abc"])(
    "accepts SemVer %s",
    (version) => {
      expect(
        heartbeatSchemaV1.safeParse({ ...heartbeatV1Fixture, app_version: version }).success,
      ).toBe(true);
      expect(telemetryAppVersion({ NEXT_PUBLIC_APP_VERSION: version })).toBe(version);
    },
  );

  it.each(["01.2.3", "1.2.3-alpha..1", "1.2.3-01", "1.2"])(
    "rejects invalid SemVer %s",
    (version) => {
      expect(
        heartbeatSchemaV1.safeParse({ ...heartbeatV1Fixture, app_version: version }).success,
      ).toBe(false);
      expect(telemetryAppVersion({ NEXT_PUBLIC_APP_VERSION: version })).toBe("0.0.0");
    },
  );

  it("publishes reference docs byte-for-byte from the shipped schemas", () => {
    expect(
      readFileSync(new URL("../../../docs/reference/telemetry.md", import.meta.url), "utf8"),
    ).toBe(renderTelemetryDocs());
  });

  it("derives deterministic UUIDv8 pseudonyms separated by account and instance salt", () => {
    const salt = Buffer.alloc(32, 1).toString("base64url");
    const other = Buffer.alloc(32, 2).toString("base64url");
    const tid = accountTid(salt, "account-a");
    expect(tid).toMatch(/^[a-f\d]{8}-[a-f\d]{4}-8[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/);
    expect(z.uuid().parse(tid)).toBe(tid);
    expect(accountTid(salt, "account-a")).toBe(tid);
    expect(tid).toBe("a2a42777-5497-8bf1-83d2-e67eef7afdea");
    expect(accountTid(other, "account-a")).not.toBe(tid);
    expect(accountTid(salt, "account-b")).not.toBe(tid);
  });

  it.each([
    [{ NODE_ENV: "test" }, "non-production"],
    [{ NODE_ENV: "development" }, "non-production"],
    [{ E2E_DB: "pglite" }, "e2e fixtures"],
    [{ E2E_DB: "postgres" }, "e2e fixtures"],
    [{ UNC_CLOUD_ACCESS: " none " }, "UNC_CLOUD_ACCESS excludes telemetry"],
    [{ DO_NOT_TRACK: " 1 " }, "DO_NOT_TRACK=1"],
  ] as const)("disables delivery for %o", (overrides, reason) => {
    expect(telemetryEnvState({ ...production, ...overrides })).toEqual({ enabled: false, reason });
  });

  it("requires exact opt-outs, with explicit deployment mode taking precedence over detection", () => {
    expect(
      telemetryEnvState({ ...production, UNC_CLOUD_ACCESS: "all", DO_NOT_TRACK: "true" }).enabled,
    ).toBe(true);
    expect(telemetryDeployMode({})).toBe("unknown");
    expect(telemetryDeployMode({ KUBERNETES_SERVICE_HOST: "kube" })).toBe("k8s");
    expect(telemetryDeployMode({ KUBERNETES_SERVICE_HOST: "kube", UNC_DEPLOY_MODE: " " })).toBe(
      "k8s",
    );
    expect(
      telemetryDeployMode({ KUBERNETES_SERVICE_HOST: "kube", UNC_DEPLOY_MODE: "docker" }),
    ).toBe("unknown");
    expect(
      telemetryDeployMode({ KUBERNETES_SERVICE_HOST: "kube", UNC_DEPLOY_MODE: "compose" }),
    ).toBe("compose");
  });

  it("offsets the next UTC midnight by a stable per-instance time in the first six hours", () => {
    const midnight = Date.parse("2026-12-01T00:00:00Z");
    for (const id of ["instance-a", "instance-b", "instance-c"]) {
      const offset = telemetryOffsetSeconds(id);
      expect(offset).toBeGreaterThanOrEqual(0);
      expect(offset).toBeLessThan(6 * 3600);
      expect(telemetryOffsetSeconds(id)).toBe(offset);
      expect(+nextTelemetryDueAt(new Date("2026-11-30T23:59:30Z"), offset)).toBe(
        midnight + offset * 1000,
      );
      expect(+nextTelemetryDueAt(new Date("2026-11-30T00:00:00Z"), offset)).toBe(
        midnight + offset * 1000,
      );
    }
  });
});

async function withHeartbeatDb(fn: (db: TestDb) => Promise<void>) {
  const { db, pglite } = await createTestDatabase();
  try {
    await fn(db);
  } finally {
    await destroyTestDatabase(pglite);
  }
}

async function claimed(db: TestDb, date: Date = now) {
  const settings = await ensureTelemetrySettings(db);
  const row = { claimToken: "our-claim", attemptDay: null };
  await db.insert(telemetryHeartbeat).values({
    ...row,
    dueAt: date,
    claimUntil: new Date(+date + 600_000),
  });
  return { settings, row };
}

const dialOutGates = ["telemetry", "runtimes", "uncover", "account", "any"] as const;

describe("unc cloud dial-out policy", () => {
  it.each([
    [undefined, dialOutGates],
    ["  ", dialOutGates],
    [" AlL ", dialOutGates],
    [" NoNe ", []],
    [" UNCOVER, TeleMetRy ,, ", ["telemetry", "uncover", "account", "any"]],
    ["runtimes,all", ["runtimes", "account", "any"]],
    ["none,runtimes", ["runtimes", "account", "any"]],
    ["bogus,invalid", []],
    [", ,", []],
    ["telemetry", ["telemetry", "any"]],
  ] as const)("evaluates %s across all gates", (value, expected) => {
    expect(
      dialOutGates.filter(
        (gate) => dialOutDecision(gate, { ...production, UNC_CLOUD_ACCESS: value }).allowed,
      ),
    ).toEqual(expected);
  });

  it("reports the unknown tokens in one boot warning, without denying known tokens", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("UNC_PUBLIC_URL", "https://example.test");
    vi.stubEnv("E2E_DB", undefined);
    vi.stubEnv("UNC_CLOUD_URL", undefined);
    vi.stubEnv("UNC_CLOUD_ACCESS", "Runtimes, mystery, all, NONE, mystery,,");
    resetServerEnvCache();
    try {
      expect(dialOutAllowed("runtimes")).toBe(true);
      expect(warn).not.toHaveBeenCalled();
      warnUnknownDialOutTokens();
      warnUnknownDialOutTokens();
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(
          /^\[unc-cloud\] UNC_CLOUD_ACCESS: ignoring unknown token\(s\): .*mystery.*all.*none/,
        ),
      );
    } finally {
      warn.mockRestore();
      vi.unstubAllEnvs();
      resetServerEnvCache();
    }
  });

  it("applies DO_NOT_TRACK only to telemetry, after the allowlist and before environment blocks", () => {
    const env = { NODE_ENV: "test", DO_NOT_TRACK: " 1 " };
    expect(dialOutDecision("telemetry", env)).toEqual({
      allowed: false,
      reason: "DO_NOT_TRACK=1",
    });
    expect(dialOutDecision("telemetry", { ...env, UNC_CLOUD_ACCESS: "none" })).toEqual({
      allowed: false,
      reason: "UNC_CLOUD_ACCESS excludes telemetry",
    });
    expect(dialOutDecision("any", { ...env, UNC_CLOUD_ACCESS: "telemetry" })).toEqual({
      allowed: false,
      reason: "UNC_CLOUD_ACCESS excludes any",
    });
    expect(dialOutDecision("runtimes", { ...env, ...production })).toEqual({
      allowed: true,
      seamOrigin: null,
    });
  });

  it("allows only non-heartbeat gates through the E2E seam", () => {
    const seamOrigin = "https://localhost:3443";
    const env = { ...production, E2E_DB: "pglite", UNC_CLOUD_URL: seamOrigin };
    expect(dialOutDecision("telemetry", env)).toEqual({ allowed: false, reason: "e2e fixtures" });
    for (const gate of ["runtimes", "uncover", "account", "any"] as const) {
      expect(dialOutDecision(gate, { ...env, NODE_ENV: "development" })).toEqual({
        allowed: true,
        seamOrigin,
      });
      expect(dialOutDecision(gate, { ...env, UNC_CLOUD_ACCESS: "none" })).toEqual({
        allowed: false,
        reason: `UNC_CLOUD_ACCESS excludes ${gate}`,
      });
    }
    const telemetryOnly = { ...env, UNC_CLOUD_ACCESS: "telemetry" };
    expect(dialOutDecision("any", telemetryOnly)).toEqual({ allowed: true, seamOrigin });
    expect(dialOutDecision("telemetry", telemetryOnly)).toEqual({
      allowed: false,
      reason: "e2e fixtures",
    });
    expect(
      dialOutDecision("runtimes", { ...env, E2E_DB: undefined, NODE_ENV: "development" }),
    ).toEqual({ allowed: false, reason: "non-production" });
  });

  it.each([
    [undefined, undefined, "https://unc.sh"],
    ["https://Cloud.example:443/", undefined, null],
    ["https://unc.sh", undefined, null],
    ["https://cloud.example", "pglite", null],
    [undefined, "pglite", "https://unc.sh"],
    ["https://localhost:3443", "unknown", null],
    ["http://cloud.example", undefined, null],
    ["https://cloud.example/v1", undefined, null],
    ["https://cloud.example/v1/..", undefined, null],
    ["https://cloud.example?", undefined, null],
    ["https://cloud.example#", undefined, null],
    ["https://@cloud.example", undefined, null],
    ["https://127.0.0.1:3443", undefined, null],
    ["https://localhost:3443", undefined, null],
    ["", "pglite", null],
    ["https://localhost", "pglite", null],
    ["https://localhost:3443/auth", "pglite", null],
    ["https://localhost:3443?query", "pglite", null],
    ["https://localhost:3443", "pglite", "https://localhost:3443"],
    ["https://127.0.0.1:3443", "postgres", "https://127.0.0.1:3443"],
    ["https://127.0.0.1:443", "pglite", "https://127.0.0.1"],
    ["https://127.0.0.2:3443", "pglite", null],
    ["https://sub.localhost:3443", "pglite", null],
    ["https://localhost.:3443", "pglite", null],
    ["https://[::1]:3443", "pglite", null],
    ["https://[::ffff:127.0.0.1]:3443", "pglite", null],
  ] as const)("validates UNC_CLOUD_URL=%s with E2E_DB=%s", (value, e2eDb, expected) => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("UNC_PUBLIC_URL", "https://example.test");
    vi.stubEnv("UNC_CLOUD_URL", value);
    vi.stubEnv("E2E_DB", e2eDb);
    vi.stubEnv("UNC_CLOUD_ACCESS", "all");
    resetServerEnvCache();
    try {
      if (!expected) {
        expect(() => serverEnv()).toThrow(
          /Invalid server environment:.*UNC_CLOUD_URL.*Test-only override/,
        );
      } else {
        expect(uncCloudOrigin()).toBe(expected);
        expect(uncCloudUrl("/v1").href).toBe(`${expected}/v1`);
        if (value)
          expect(dialOutDecision("runtimes")).toEqual({ allowed: true, seamOrigin: expected });
      }
    } finally {
      vi.unstubAllEnvs();
      resetServerEnvCache();
    }
  });

  it("owns the allowlist and HTTPS-only options at the transport boundary", async () => {
    const seam = "https://localhost:3443";
    const transport = vi.fn<typeof publicFetch>().mockResolvedValue(new Response());
    // Model a caller bypassing the public options type.
    const injectedOptions = {
      transport,
      httpsOnly: false,
      privateHostAllowlist: [{ hostname: "example.test", cidrs: ["10.0.0.0/8"] }],
    };
    await uncCloudFetch("any", seam, undefined, {
      ...injectedOptions,
      env: { E2E_DB: "pglite", UNC_CLOUD_URL: seam },
    });
    expect(transport).toHaveBeenLastCalledWith(new URL(seam), undefined, {
      httpsOnly: true,
      privateHostAllowlist: [{ hostname: "localhost", cidrs: ["127.0.0.1/32", "::1/128"] }],
    });
    await uncCloudFetch("any", "https://example.test", undefined, {
      ...injectedOptions,
      env: production,
    });
    expect(transport).toHaveBeenLastCalledWith("https://example.test", undefined, {
      httpsOnly: true,
    });
  });
});

async function withCountingTlsServer(
  tls: { cert: Buffer | string; key: Buffer | string },
  check: (origin: string, connectionCount: () => number) => Promise<void>,
) {
  const server = createServer(tls, (_request, response) => response.writeHead(200).end("seam OK"));
  let connections = 0;
  server.on("connection", () => connections++);
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing HTTPS listener");
    await check(`https://127.0.0.1:${address.port}`, () => connections);
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
}

it("denies every dial-out gate and skips the heartbeat without an E2E seam", async () => {
  const cert = readFileSync(new URL("../fixtures/telemetry/localhost.test-cert", import.meta.url));
  const key = readFileSync(new URL("../fixtures/telemetry/localhost.test-key", import.meta.url));
  await withCountingTlsServer({ cert, key }, async (origin, connectionCount) => {
    const env = { ...production, E2E_DB: "pglite", UNC_TELEMETRY_ENDPOINT: `${origin}/heartbeat` };
    await withHeartbeatDb(async (db) => {
      const { row } = await claimed(db);
      const transport = vi.fn<typeof publicFetch>(publicFetch);
      await runTelemetryHeartbeat(db, row, { now, env, fetch: transport });
      await expect(
        sendTelemetryHeartbeat(
          db,
          new URL(env.UNC_TELEMETRY_ENDPOINT),
          "{}",
          "2026-11-18",
          env,
          transport,
        ),
      ).rejects.toBeInstanceOf(DialOutDeniedError);
      expect((await readTelemetrySettings(db))?.last_sent_day).toBeNull();
      for (const gate of dialOutGates) {
        const request = uncCloudFetch(gate, origin, undefined, { env, transport });
        await expect(request).rejects.toBeInstanceOf(DialOutDeniedError);
        await expect(request).rejects.toMatchObject({
          code: "dial_out_denied",
          gate,
          reason: "e2e fixtures",
        });
      }
      expect(transport).not.toHaveBeenCalled();
    });
    expect(connectionCount()).toBe(0);
  });
});

it("completes a real HTTPS request only at the configured loopback seam", async () => {
  const ca = createFakeGitLabCertificateAuthority();
  try {
    const tls = createLoopbackTlsCertificate(ca.directory, ca.directory, Date.now());
    await withCountingTlsServer(tls, async (origin, connectionCount) => {
      await withCountingTlsServer(tls, async (differentOrigin, differentConnectionCount) => {
        const child = `
          import assert from "node:assert/strict";
          import { uncCloudFetch, DialOutDeniedError } from "./src/server/unc-cloud/fetch";
          void (async () => {
            const response = await uncCloudFetch("runtimes", process.env.UNC_CLOUD_URL + "/v1");
            assert.equal(response.status, 200);
            assert.equal(await response.text(), "seam OK");
            await assert.rejects(uncCloudFetch("runtimes", ${JSON.stringify(differentOrigin)}), DialOutDeniedError);
          })().catch((error) => { console.error(error); process.exitCode = 1; });
        `;
        await promisify(execFile)(
          process.execPath,
          ["node_modules/tsx/dist/cli.mjs", "--eval", child],
          {
            env: {
              ...process.env,
              NODE_ENV: "production",
              UNC_PUBLIC_URL: "https://example.test",
              NODE_EXTRA_CA_CERTS: ca.certificatePath,
              E2E_DB: "pglite",
              UNC_CLOUD_URL: origin,
              UNC_CLOUD_ACCESS: "runtimes",
            },
            timeout: 15_000,
          },
        );
        expect(connectionCount()).toBe(1);
        expect(differentConnectionCount()).toBe(0);
      });
    });
  } finally {
    rmSync(ca.directory, { recursive: true, force: true });
  }
});

describe("heartbeat settings and delivery", () => {
  it("creates identity once and records a send without changing the preference", () =>
    withHeartbeatDb(async (db) => {
      const initial = await ensureTelemetrySettings(db);
      expect(Buffer.from(initial.salt, "base64url")).toHaveLength(32);
      expect(initial).toMatchObject({ enabled: true, last_sent_day: null, last_sent_at: null });
      await setTelemetryEnabled(db, false);
      expect(await ensureTelemetrySettings(db)).toEqual({ ...initial, enabled: false });
      await markSent(db, "2026-11-18");
      const sent = await readTelemetrySettings(db);
      expect(sent?.last_sent_at).toBeTypeOf("string");
      expect(sent).toEqual({
        ...initial,
        enabled: false,
        last_sent_day: "2026-11-18",
        last_sent_at: sent?.last_sent_at,
      });
    }));

  it("does not register or send in production preview mode", () =>
    withHeartbeatDb(async (db) => {
      const { row } = await claimed(db);
      const fetch = vi.fn<typeof publicFetch>();
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("UNC_PUBLIC_URL", "https://example.test");
      vi.stubEnv("E2E_DB", undefined);
      vi.stubEnv("UNC_CLOUD_ACCESS", undefined);
      vi.stubEnv("DO_NOT_TRACK", undefined);
      vi.stubEnv("UNC_TELEMETRY_ENDPOINT", undefined);
      resetServerEnvCache();
      let unregister = registerSchedulerDueWorkJobs(db);
      try {
        expect(registeredDueWorkJobs()).toContain("telemetry-heartbeat");
        unregister();
        vi.stubEnv("UNC_CLOUD_ACCESS", "none");
        resetServerEnvCache();
        unregister = registerSchedulerDueWorkJobs(db);
        expect(registeredDueWorkJobs()).not.toContain("telemetry-heartbeat");
        await runTelemetryHeartbeat(db, row, { now, fetch });
        expect(fetch).not.toHaveBeenCalled();
      } finally {
        unregister();
        vi.unstubAllEnvs();
        resetServerEnvCache();
      }
    }));

  it("sends the override's query, not its fragment, and redacts both in the boot message", () =>
    withHeartbeatDb(async (db) => {
      const { row, settings } = await claimed(db);
      const env = {
        ...production,
        UNC_TELEMETRY_ENDPOINT: "https://example.test/heartbeat?token=secret#hidden",
      };
      const fetch = vi
        .fn<typeof publicFetch>()
        .mockResolvedValue(new Response(null, { status: 201 }));
      const message = await telemetryStartupMessage(db, env);
      expect(message).toContain(
        "on — daily anonymous heartbeat to https://example.test/heartbeat;",
      );
      expect(message).not.toMatch(/secret|hidden/);
      await runTelemetryHeartbeat(db, row, { env, now, fetch });
      expect(fetch).toHaveBeenCalledOnce();
      const [endpoint, request, options] = fetch.mock.calls[0] ?? [];
      expect(endpoint).toEqual(new URL("https://example.test/heartbeat?token=secret"));
      expect(request).toMatchObject({
        method: "POST",
        headers: { "content-type": "application/json" },
      });
      expect(request?.body).toBeTypeOf("string");
      expect(options).toEqual({ httpsOnly: true, totalDeadlineMs: 5000 });
      const sent = await readTelemetrySettings(db);
      expect(sent?.last_sent_at).toBeTypeOf("string");
      expect(sent).toEqual({
        ...settings,
        last_sent_day: "2026-11-18",
        last_sent_at: sent?.last_sent_at,
      });
    }));

  it("keeps the override query out of tracing while delivering it over HTTPS", () =>
    withHeartbeatDb(async (db) => {
      // Resolve the same Undici instrumentation shipped with our HyperDX stack.
      const require = createRequire(import.meta.url);
      const hyperdxRequire = createRequire(require.resolve("@hyperdx/node-opentelemetry"));
      const autoRequire = createRequire(
        hyperdxRequire.resolve("@opentelemetry/auto-instrumentations-node"),
      );
      type Instrumentation = NonNullable<
        NonNullable<ConstructorParameters<typeof NodeSDK>[0]>["instrumentations"]
      >[number];
      const { UndiciInstrumentation } = autoRequire("@opentelemetry/instrumentation-undici") as {
        UndiciInstrumentation: new () => Instrumentation;
      };
      const exporter = new InMemorySpanExporter();
      const sdk = new NodeSDK({
        serviceName: "telemetry-https-test",
        resourceDetectors: [],
        spanProcessors: [new SimpleSpanProcessor(exporter)],
        instrumentations: [new UndiciInstrumentation()],
      });
      const priorCAs = getCACertificates("default");
      const cert = readFileSync(
        new URL("../fixtures/telemetry/localhost.test-cert", import.meta.url),
        "utf8",
      );
      const key = readFileSync(
        new URL("../fixtures/telemetry/localhost.test-key", import.meta.url),
        "utf8",
      );
      const received: { url: string | undefined; method: string | undefined; body: string }[] = [];
      const receiver = createServer({ key, cert }, (request, response) => {
        const chunks: string[] = [];
        request
          .setEncoding("utf8")
          .on("data", (chunk: string) => {
            chunks.push(chunk);
          })
          .on("end", () => {
            received.push({ url: request.url, method: request.method, body: chunks.join("") });
            response.writeHead(204).end();
          });
      });
      sdk.start();
      setDefaultCACertificates([...priorCAs, cert]);
      try {
        receiver.listen(0, "127.0.0.1");
        await once(receiver, "listening");
        const address = receiver.address();
        if (!address || typeof address === "string") throw new Error("Missing HTTPS listener");
        const endpoint = new URL(`https://127.0.0.1:${address.port}/heartbeat?token=s`);
        const fetch: typeof publicFetch = (input, init, options) =>
          publicFetch(input, init, {
            ...options,
            privateHostAllowlist: [{ hostname: "127.0.0.1", cidrs: ["127.0.0.1/32"] }],
          });
        // Prove that the instrumentation is active for the actual publicFetch transport.
        await fetch(endpoint);
        expect(exporter.getFinishedSpans()).not.toHaveLength(0);
        exporter.reset();
        received.length = 0;
        await ensureTelemetrySettings(db);
        const body = JSON.stringify(heartbeatV1Fixture);
        await sendTelemetryHeartbeat(db, endpoint, body, "2026-11-18", production, fetch);
        expect(received).toEqual([{ method: "POST", url: "/heartbeat?token=s", body }]);
        expect(
          exporter.getFinishedSpans().map(({ name, attributes }) => ({ name, attributes })),
        ).toEqual([
          {
            name: "telemetry.heartbeat.send",
            attributes: { "unc.telemetry": true, "http.response.status_code": 204 },
          },
        ]);
      } finally {
        await new Promise<void>((resolve) => {
          receiver.close(() => {
            resolve();
          });
        });
        setDefaultCACertificates(priorCAs);
        await sdk.shutdown();
        trace.disable();
        context.disable();
      }
    }));

  it.each([
    "https://private-user:private-password@example.test/h",
    "http://example.test/private-path",
  ])("refuses an unsafe override %s without displaying it", (endpoint) =>
    withHeartbeatDb(async (db) => {
      const { row } = await claimed(db);
      const env = { ...production, UNC_TELEMETRY_ENDPOINT: endpoint };
      const fetch = vi.fn<typeof publicFetch>();
      expect(telemetryEnvState(env)).toEqual({
        enabled: false,
        reason: "invalid UNC_TELEMETRY_ENDPOINT",
      });
      const message = await telemetryStartupMessage(db, env);
      expect(message).toContain("to <invalid>;");
      expect(message).not.toMatch(/private-|example.test/);
      await runTelemetryHeartbeat(db, row, { env, now, fetch });
      expect(fetch).not.toHaveBeenCalled();
    }),
  );

  it("does not admit when the instance opts out", () =>
    withHeartbeatDb(async (db) => {
      const { row } = await claimed(db);
      const fetch = vi.fn<typeof publicFetch>();
      await setTelemetryEnabled(db, false);
      await runTelemetryHeartbeat(db, row, { env: production, now, fetch });
      expect(fetch).not.toHaveBeenCalled();
      expect(
        await db.select({ day: telemetryHeartbeat.attemptDay }).from(telemetryHeartbeat),
      ).toEqual([{ day: null }]);
    }));

  it.each([400, 503, "transport"] as const)(
    "consumes the daily attempt without retrying or marking sent after %s",
    (status) =>
      withHeartbeatDb(async (db) => {
        const { row } = await claimed(db);
        await markSent(db, "2026-11-17");
        const prior = await readTelemetrySettings(db);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        try {
          const fetch = vi.fn<typeof publicFetch>();
          if (status === "transport")
            fetch.mockRejectedValue(new TypeError("private transport message"));
          else fetch.mockResolvedValue(new Response("private response body", { status }));
          const options = { env: production, now, fetch };
          await runTelemetryHeartbeat(db, row, options);
          // Passing an outdated copy still cannot bypass the persisted admission fence.
          await runTelemetryHeartbeat(db, row, options);
          expect(fetch).toHaveBeenCalledOnce();
          expect(await readTelemetrySettings(db)).toEqual(prior);
          expect(
            await db.select({ day: telemetryHeartbeat.attemptDay }).from(telemetryHeartbeat),
          ).toEqual([{ day: "2026-11-18" }]);
          expect(warn).toHaveBeenCalledOnce();
          expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
        } finally {
          warn.mockRestore();
        }
      }),
  );

  it("drops a schema-valid oversized payload and logs only its byte length", () =>
    withHeartbeatDb(async (db) => {
      const { row, settings } = await claimed(db);
      const fetch = vi.fn<typeof publicFetch>();
      const version = "1.2.3+private-build" + "a".repeat(MAX_BODY_BYTES);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        await runTelemetryHeartbeat(db, row, {
          now,
          fetch,
          env: { ...production, NEXT_PUBLIC_APP_VERSION: version },
        });
        expect(fetch).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledOnce();
        const [, detail] = z
          .tuple([
            z.literal("[telemetry] heartbeat exceeds the byte limit"),
            z.strictObject({ bytes: z.number() }),
          ])
          .parse(warn.mock.calls[0]);
        expect(detail.bytes).toBeGreaterThan(MAX_BODY_BYTES);
        expect(JSON.stringify(warn.mock.calls)).not.toContain("private-build");
        expect(await readTelemetrySettings(db)).toEqual(settings);
        expect(
          await db.select({ day: telemetryHeartbeat.attemptDay }).from(telemetryHeartbeat),
        ).toEqual([{ day: null }]);
      } finally {
        warn.mockRestore();
      }
    }));
});

describe("UTC admission in a non-UTC database session", () => {
  it.each([
    ["23:59:30", null, null, "valid", false],
    ["23:59:00", null, null, "valid", false],
    ["23:58:00", null, null, "valid", true],
    ["23:58:00", "2026-11-18", null, "valid", false],
    ["23:58:00", null, "2026-11-18", "valid", false],
    ["23:58:00", null, null, "expired", false],
    ["23:58:00", null, null, "foreign", false],
    ["00:00:00", "2026-11-17", "2026-11-17", "valid", true],
  ] as const)(
    "at %s UTC, last sent %s, last attempt %s, %s claim, send=%s",
    (time, sentDay, attemptDay, claim, shouldSend) =>
      withHeartbeatDb(async (db) => {
        await db.execute(sql`SET TIME ZONE 'America/New_York'`);
        try {
          const now = new Date(`2026-11-18T${time}Z`);
          const { row, settings } = await claimed(db, now);
          await db.update(telemetryHeartbeat).set({
            attemptDay,
            ...(claim === "expired" ? { claimUntil: now } : {}),
            ...(claim === "foreign" ? { claimToken: "replacement-claim" } : {}),
          });
          if (sentDay) await markSent(db, sentDay);
          const fetch = vi
            .fn<typeof publicFetch>()
            .mockResolvedValue(new Response(null, { status: 204 }));
          const args = { env: production, now, fetch };
          // The attempt_day cases intentionally give the runner a stale row to exercise final admission.
          const next = await runTelemetryHeartbeat(db, row, args);
          expect(fetch).toHaveBeenCalledTimes(shouldSend ? 1 : 0);
          expect(next).toEqual(
            new Date(
              Date.parse("2026-11-19T00:00:00Z") +
                telemetryOffsetSeconds(settings.instance_id) * 1000,
            ),
          );
          expect(
            await db.select({ day: telemetryHeartbeat.attemptDay }).from(telemetryHeartbeat),
          ).toEqual([{ day: shouldSend ? "2026-11-18" : attemptDay }]);
          expect((await readTelemetrySettings(db))?.last_sent_day).toBe(
            shouldSend ? "2026-11-18" : sentDay,
          );
          await runTelemetryHeartbeat(db, row, args);
          expect(fetch).toHaveBeenCalledTimes(shouldSend ? 1 : 0);
        } finally {
          await db.execute(sql`RESET TIME ZONE`);
        }
      }),
  );
});

describe("account collection", () => {
  it("counts only active, eligible usage and configuration in each account", () =>
    withHeartbeatDb(async (db) => {
      const primary = await scaffoldTask(db, { withWorker: false });
      const secondary = await scaffoldTask(db, {
        withWorker: false,
        accountId: primary.accountId,
        userId: primary.userId,
      });
      const other = await scaffoldTask(db, { withWorker: false });
      const old = new Date(+now - 8 * 86_400_000);
      const future = new Date(+now + 1);
      await db
        .update(tasks)
        .set({ createdAt: now, source: "schedule" })
        .where(eq(tasks.id, primary.taskId));
      await db.update(tasks).set({ createdAt: old }).where(eq(tasks.id, secondary.taskId));
      await db.update(tasks).set({ createdAt: future }).where(eq(tasks.id, other.taskId));
      await db
        .update(projects)
        .set({ memoryEnabled: true, taskDataRetentionDays: 7 })
        .where(eq(projects.id, primary.projectId));
      await db
        .update(projects)
        .set({
          memoryEnabled: false,
          taskDataRetentionDays: null,
          repoUrl: null,
          gitProvider: null,
          defaultBranch: null,
        })
        .where(eq(projects.id, secondary.projectId));
      await db.insert(sessions).values([
        { id: "active-a", token: "a", userId: primary.userId, updatedAt: now, expiresAt: future },
        { id: "active-b", token: "b", userId: primary.userId, updatedAt: now, expiresAt: future },
        { id: "stale", token: "stale", userId: other.userId, updatedAt: old, expiresAt: future },
        {
          id: "future",
          token: "future",
          userId: other.userId,
          updatedAt: future,
          expiresAt: future,
        },
      ]);
      await db.insert(userPushSubscriptions).values(
        [1, 2].map((n) => ({
          id: `push-${n}`,
          userId: primary.userId,
          endpoint: `https://push.example.test/${n}`,
          p256dh: "public-fixture",
          auth: "encrypted-fixture",
        })),
      );
      const accountId = primary.accountId;
      await db.insert(accountIntegrations).values([
        { id: "active-slack", accountId, provider: "slack", displayName: "Connected" },
        {
          id: "disabled-slack",
          accountId,
          provider: "slack",
          displayName: "Disabled",
          disabledAt: now,
          disabledReason: "disconnected",
        },
        {
          id: "teardown-slack",
          accountId,
          provider: "slack",
          displayName: "Teardown",
          teardownPendingAt: now,
        },
        {
          id: "forge",
          accountId,
          provider: "gitlab_instance",
          displayName: "Self-hosted GitLab",
          externalId: "gitlab.example.test",
          config: { applicationId: "test", clientSecretCiphertext: "as1.test.fixture" },
        },
      ]);
      const projectId = primary.projectId;
      const loopOwner = {
        accountId,
        projectId,
        createdBy: primary.userId,
        action: "create" as const,
      };
      const [scheduled, disabled, webhook] = await db
        .insert(projectLoops)
        .values([
          { ...loopOwner, name: "scheduled" },
          { ...loopOwner, name: "disabled", enabled: false },
          { ...loopOwner, name: "webhook" },
          { ...loopOwner, name: "deleted", deletedAt: now },
        ])
        .returning({ id: projectLoops.id });
      if (!scheduled || !disabled || !webhook) throw new Error("Missing loops");
      const subscription = {
        accountId,
        projectId,
        authorityKind: "none",
        authorityConfig: {},
        connectionKey: "fixture",
        eventTypes: ["tick"],
        payloadSchemas: {},
      };
      await db.insert(projectSubscriptions).values([
        { ...subscription, loopId: scheduled.id, provider: "schedule" },
        { ...subscription, loopId: disabled.id, provider: "schedule", enabled: false },
        { ...subscription, loopId: webhook.id, provider: "webhook" },
      ]);
      for (const [runtimeAccountId, assigneeUserId, connectedAt] of [
        [accountId, undefined, now],
        [accountId, primary.userId, now],
        [other.accountId, other.userId, old],
      ] as const) {
        const { runtimeId } = await createTestRuntime(db, {
          accountId: runtimeAccountId,
          assigneeUserId,
        });
        await db.update(runtimes).set({ connectedAt }).where(eq(runtimes.id, runtimeId));
      }

      const identity = await ensureTelemetrySettings(db);
      const heartbeat = await collectHeartbeat(db, identity, { env: production, now });
      expect(heartbeat).toMatchObject({
        accounts_count: 2,
        accounts_truncated: false,
        auth_password: true,
        auth_gitlab_self_hosted: true,
        runtimes_connected_7d: 2,
        runtimes_connected_7d_by_owner_type: { account: 1, user: 1, other: 0 },
      });
      expect(heartbeat.accounts).toHaveLength(heartbeat.accounts_count);
      expect(heartbeat.accounts[0]).toEqual({
        account_tid: accountTid(identity.salt, primary.accountId),
        active_users_7d: 1,
        tasks_created_7d: 1,
        launched_agents_7d_by_adapter: { claude: 0, codex: 0, opencode: 0, other: 0 },
        integrations_connected_by_provider: {
          slack: 1,
          mcp: 0,
          gitlab_instance: 1,
          github_app: 0,
          gitlab_bot: 0,
          other: 0,
        },
        tasks_with_worker_7d: 0,
        tasks_without_worker_7d: 1,
        tasks_validated_7d: 0,
        tasks_by_kind_7d: { regular: 1, manager: 0, goal: 0, collab: 0, other: 0 },
        tasks_by_source_7d: {
          user: 0,
          slack: 0,
          github: 0,
          gitlab: 0,
          api: 0,
          webhook: 0,
          schedule: 1,
          other: 0,
        },
        projects_memory_on: 1,
        projects_memory_off: 1,
        projects_with_repo: 1,
        projects_without_repo: 1,
        projects_retention_on: 1,
        projects_retention_off: 1,
        users_with_push_subscription: 1,
        loops_enabled: 2,
        schedules_enabled: 1,
        documents_created_7d: 0,
      });
      expect(heartbeat.accounts[1]).toMatchObject({
        account_tid: accountTid(identity.salt, other.accountId),
        active_users_7d: 0,
        tasks_created_7d: 0,
        users_with_push_subscription: 0,
        loops_enabled: 0,
        schedules_enabled: 0,
      });
    }));

  it("selects the top 100 by task count, breaking ties by account id", () =>
    withHeartbeatDb(async (db) => {
      const busiest = await scaffoldTask(db);
      await db.update(tasks).set({ createdAt: now }).where(eq(tasks.id, busiest.taskId));
      // These IDs sort before the scaffold's ULID, so ID order alone would omit the busiest account.
      const ids = Array.from({ length: 101 }, (_, i) => `00-account-${String(i).padStart(3, "0")}`);
      await db
        .insert(accounts)
        .values(ids.toReversed().map((id) => ({ id, slug: id, createdAt: now })));
      const identity = await ensureTelemetrySettings(db);
      const result = await collectHeartbeat(db, identity, { env: production, now });
      expect(result).toMatchObject({ accounts_count: 102, accounts_truncated: true });
      expect(result.accounts.map((a) => a.account_tid)).toEqual(
        [busiest.accountId, ...ids.slice(0, 99)].map((id) => accountTid(identity.salt, id)),
      );
      expect(result.accounts[0]?.tasks_created_7d).toBe(1);
    }));

  it("excludes dormant agents, account deletions and PAT hosts but counts an old agent launched yesterday", () =>
    withHeartbeatDb(async (db) => {
      const active = await scaffoldTask(db);
      const pat = await scaffoldTask(db, { withWorker: false });
      const deleting = await scaffoldTask(db);
      if (!active.worker) throw new Error("Missing worker fixture");
      await db
        .update(accounts)
        .set({ deletionStartedAt: now })
        .where(eq(accounts.id, deleting.accountId));
      await db.update(tasks).set({ createdAt: now });
      await updateTaskPolicy(db, pat.taskId, { kind: "manager", workflowId: null });
      await db.update(agents).set({ lastSpawnAt: null });
      await db
        .update(agents)
        .set({
          createdAt: new Date(+now - 8 * 86_400_000),
          lastSpawnAt: new Date(+now - 86_400_000),
        })
        .where(eq(agents.id, active.worker.id));
      await db.update(agents).set({ lastSpawnAt: now }).where(eq(agents.id, pat.coordinator.id));
      const identity = await ensureTelemetrySettings(db);
      const result = await collectHeartbeat(db, identity, { env: production, now });
      expect(result).toMatchObject({ accounts_count: 2, accounts_truncated: false });
      expect(result.accounts).toHaveLength(result.accounts_count);
      expect(result.accounts).toMatchObject([
        {
          account_tid: accountTid(identity.salt, active.accountId),
          tasks_created_7d: 1,
          tasks_with_worker_7d: 1,
          tasks_without_worker_7d: 0,
          launched_agents_7d_by_adapter: { claude: 1, codex: 0, opencode: 0, other: 0 },
        },
        {
          account_tid: accountTid(identity.salt, pat.accountId),
          tasks_created_7d: 0,
          tasks_with_worker_7d: 0,
          tasks_without_worker_7d: 0,
          launched_agents_7d_by_adapter: { claude: 0, codex: 0, opencode: 0, other: 0 },
        },
      ]);
    }));
});
