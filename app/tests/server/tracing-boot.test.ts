import { fork, type Serializable } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildServer } from "../../scripts/build-server.mjs";

const loaded = vi.hoisted(() => ({
  env: [] as (string | undefined)[],
  init: vi.fn<(options: object) => void>(),
}));
vi.mock("@/server/logging/timestamps", () => ({ patchConsoleWithTimestamps: vi.fn() }));
vi.mock("@/server/logging/otel-errors", () => ({
  installDeprecationWarningCapture: vi.fn(),
  installProcessErrorHandlers: vi.fn(),
  snapshotStdoutConsole: vi.fn(),
  wrapConsoleErrorWithErrorCapture: vi.fn(),
}));
vi.mock("@/server/logging/console-errors", () => ({ patchConsoleErrorSerialization: vi.fn() }));
vi.mock("@/server/tracing/redact-embed-token", () => ({
  EmbedTokenRedactingSpanProcessor: vi.fn(),
  installEmbedTokenRedactionOnGlobalProvider: vi.fn(),
}));
vi.mock("@/server/tracing/expected-contention", () => ({
  ExpectedContentionSpanProcessor: vi.fn(),
  installExpectedContentionOnGlobalProvider: vi.fn(),
}));
const globalSdk = globalThis as { __unc_tracingSdkStarted?: boolean };
describe("synchronous tracing boot", () => {
  afterEach(() => {
    delete globalSdk.__unc_tracingSdkStarted;
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.clearAllMocks();
  });
  it.each([undefined, "2500"])(
    "sets OTLP defaults before HyperDX evaluates (override %s)",
    async (override) => {
      vi.resetModules();
      vi.stubEnv("HYPERDX_ENABLED", "true");
      vi.stubEnv("HYPERDX_API_KEY", "test-key");
      vi.stubEnv("OTEL_EXPORTER_OTLP_TRACES_TIMEOUT", override);
      vi.stubEnv("OTEL_EXPORTER_OTLP_LOGS_TIMEOUT", override);
      vi.stubEnv("OTEL_BLRP_EXPORT_TIMEOUT", override);
      vi.doMock("@hyperdx/node-opentelemetry", () => {
        loaded.env = [
          process.env.OTEL_EXPORTER_OTLP_TRACES_TIMEOUT,
          process.env.OTEL_EXPORTER_OTLP_LOGS_TIMEOUT,
          process.env.OTEL_BLRP_EXPORT_TIMEOUT,
        ];
        return { initSDK: loaded.init, shutdown: vi.fn().mockResolvedValue(undefined) };
      });

      const require = createRequire(import.meta.url);
      const pgModules = () =>
        Object.keys(require.cache).filter((file) =>
          /\/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?pg\//.test(file),
        );
      const pgBeforeBoot = pgModules();
      loaded.init.mockImplementation(() => {
        expect(pgModules()).toEqual(pgBeforeBoot);
      });
      await import("@/server/tracing/boot");
      expect(loaded.env).toEqual(Array.from({ length: 3 }, () => override ?? "10000"));
      expect(loaded.init).toHaveBeenCalledOnce();
      const { startTracingSdk } = await import("@/server/tracing/sdk");
      startTracingSdk();
      expect(loaded.init).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { entry: "custom server boot", expected: { stopOnTerminationSignals: false } },
    { entry: "next start register", expected: undefined },
  ])(
    "$entry decides who owns termination and registers the exit flush",
    async ({ entry, expected }) => {
      vi.resetModules();
      vi.stubEnv("HYPERDX_ENABLED", "true");
      vi.stubEnv("HYPERDX_API_KEY", "test-key");
      const shutdown = vi.fn().mockResolvedValue(undefined);
      vi.doMock("@hyperdx/node-opentelemetry", () => ({ initSDK: loaded.init, shutdown }));
      const flush = await import("@/server/tracing/flush");
      flush.resetTelemetryFlushForTests();
      try {
        if (entry === "custom server boot") await import("@/server/tracing/boot");
        else (await import("@/server/tracing/sdk")).startTracingSdk();
        const options: object | undefined = loaded.init.mock.calls[0]?.[0];
        if (expected === undefined) expect(options).not.toHaveProperty("stopOnTerminationSignals");
        else expect(options).toMatchObject(expected);
        await flush.flushTelemetry(1000);
        expect(shutdown).toHaveBeenCalledOnce();
      } finally {
        flush.resetTelemetryFlushForTests();
      }
    },
  );
});

describe("compiled custom server", () => {
  const dirs: string[] = [];

  function fixtureDirectory(): string {
    // Node resolves the bundle's external packages relative to its emitted file.
    const root = path.resolve("build");
    mkdirSync(root, { recursive: true });
    const dir = mkdtempSync(path.join(root, "tracing-boot-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function runCompiled(outfile: string, env: NodeJS.ProcessEnv, extraFlags: string[] = []) {
    const child = fork(outfile, {
      execArgv: ["--enable-source-maps", ...extraFlags],
      cwd: path.dirname(outfile),
      env: { PATH: process.env.PATH, ...env },
      silent: true,
      timeout: 45_000,
      killSignal: "SIGKILL",
    });
    let output = "";
    const collect = (chunk: Buffer) => {
      output += chunk.toString();
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    const closed = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      output: string;
    }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => {
        resolve({ code, signal, output });
      });
    });
    return { child, closed };
  }

  it("loads env and Next request storage before pg, with tracing active and mapped startup errors", async () => {
    const dir = fixtureDirectory();
    const outfile = path.join(dir, "server.cjs");
    const probe = path.join(dir, "boot-probe.cjs");
    // Keep cwd-relative prompt assets available while isolating the startup env.
    symlinkSync(path.resolve("src"), path.join(dir, "src"), "dir");
    writeFileSync(path.join(dir, ".env.local"), "UNC_PUBLIC_URL=not-an-origin\n");
    // Observe the actual native loads, not the order of import strings in the entry.
    writeFileSync(
      probe,
      `
      const { writeSync } = require("node:fs");
      const { registerHooks } = require("node:module");
      const { pathToFileURL } = require("node:url");
      const resolved = (id) => pathToFileURL(require.resolve(id)).href;
      const baseline = resolved("next/dist/server/node-environment-baseline");
      const pg = resolved("pg");
      registerHooks({
        load(url, context, nextLoad) {
          if (url === baseline) {
            writeSync(1, "origin at Next baseline: " + process.env.UNC_PUBLIC_URL + "\\n");
          }
          if (url === pg) {
            const span = require("@opentelemetry/api").trace.getTracer("boot-probe").startSpan("boot-probe");
            writeSync(1, "before pg: recording=" + span.isRecording() +
              " asyncLocalStorage=" + (typeof globalThis.AsyncLocalStorage === "function") + "\\n");
            span.end();
          }
          return nextLoad(url, context);
        },
      });
      `,
    );
    await buildServer({ outfile });
    const { closed } = runCompiled(outfile, { NODE_ENV: "production", HYPERDX_ENABLED: "false" }, [
      "--require",
      probe,
    ]);
    const { signal, code, output } = await closed;
    expect({ code, signal }, output).toEqual({ code: 1, signal: null });
    expect(output).toContain("origin at Next baseline: not-an-origin");
    expect(output).toContain("before pg: recording=true asyncLocalStorage=true");
    expect(output).toContain("Invalid UNC_PUBLIC_URL");
    expect(output).toMatch(/\bat [^\n]*[\\/]server\.ts:\d+:\d+/);
  });

  it("flushes a console log and span on SIGTERM before readiness", async () => {
    const dir = fixtureDirectory();
    const entryPoint = path.join(dir, "signal-fixture.ts");
    const outfile = path.join(dir, "signal-fixture.cjs");
    writeFileSync(
      entryPoint,
      `
      import "@/server/tracing/boot";
      // HyperDX patches the builtin when Node requires it, as it does in the app graph.
      import { log } from "node:console";
      import { withSpan } from "@/server/tracing";
      // Keep the IPC channel referenced while waiting for the OS signal.
      process.on("message", () => {});
      void (async () => {
        await withSpan("exit-flush-span-marker", {}, async () => {});
        log("exit-flush-log-marker");
        process.send("boot-installed");
      })();
      `,
    );
    await buildServer({ entryPoint, outfile });
    const received: { url: string | undefined; body: Buffer }[] = [];
    const receiver = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        received.push({
          url: req.url,
          body: req.headers["content-encoding"] === "gzip" ? gunzipSync(body) : body,
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
    const { port } = receiver.address() as AddressInfo;
    try {
      const { child, closed } = runCompiled(outfile, {
        NODE_ENV: "production",
        HYPERDX_ENABLED: "true",
        HYPERDX_API_KEY: "test-key",
        OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${String(port)}`,
        SHUTDOWN_GRACE_MS: "20000",
      });
      let signalled = false;
      child.once("message", (message: Serializable) => {
        if (message === "boot-installed") signalled = child.kill("SIGTERM");
      });
      const { code, signal, output } = await closed;
      expect(signalled, output).toBe(true);
      expect({ code, signal }, output).toEqual({ code: 143, signal: null });
      expect(output).toContain("[shutdown] received SIGTERM before ready");
      expect(
        received.some(
          ({ url, body }) => url === "/v1/logs" && body.includes("exit-flush-log-marker"),
        ),
        output,
      ).toBe(true);
      expect(
        received.some(
          ({ url, body }) => url === "/v1/traces" && body.includes("exit-flush-span-marker"),
        ),
        output,
      ).toBe(true);
    } finally {
      await new Promise<void>((resolve) => {
        receiver.close(() => {
          resolve();
        });
        receiver.closeAllConnections();
      });
    }
  });
});
