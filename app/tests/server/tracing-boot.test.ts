import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync } from "node:zlib";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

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

describe("telemetry flush on exit", () => {
  const CHILD = `
    import { startTracingSdk } from "@/server/tracing/sdk";
    import { exitAfterFlush } from "@/server/tracing/flush";
    startTracingSdk({ ownsTermination: true });
    void (async () => {
      const { withSpan } = await import("@/server/tracing");
      await withSpan("exit-flush-span-marker", {}, async () => {});
      console.log("exit-flush-log-marker");
      await exitAfterFlush(0, 5000);
    })();
  `;

  it("a console line and a span both reach the OTLP receiver before the process exits", async () => {
    const received: Buffer[] = [];
    const receiver = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        received.push(req.headers["content-encoding"] === "gzip" ? gunzipSync(body) : body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
    const { port } = receiver.address() as AddressInfo;
    try {
      const child = spawn(process.execPath, ["node_modules/tsx/dist/cli.mjs", "--eval", CHILD], {
        env: {
          PATH: process.env.PATH,
          NODE_ENV: "test",
          HYPERDX_ENABLED: "true",
          HYPERDX_API_KEY: "test-key",
          OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${String(port)}`,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        output += chunk.toString();
      });
      const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
      expect(code, output).toBe(0);
      const all = Buffer.concat(received);
      expect(all.includes("exit-flush-log-marker"), output).toBe(true);
      expect(all.includes("exit-flush-span-marker"), output).toBe(true);
    } finally {
      await new Promise<void>((resolve) => {
        receiver.close(() => {
          resolve();
        });
      });
    }
  }, 60_000);
});
