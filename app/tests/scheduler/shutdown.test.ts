import { createServer } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  reject: vi.fn(),
  disconnect: vi.fn<() => Promise<void>>(),
  closeRuntime: vi.fn<() => Promise<void>>(),
  closeUi: vi.fn<() => Promise<void>>(),
  closeUser: vi.fn<() => Promise<void>>(),
  notice: vi.fn(),
  broadcast: vi.fn(),
}));
const runtime1Authority = vi.hoisted(() => ({ runtimeId: "runtime-1" }));
const fakeDb = vi.hoisted(() => ({ fake: "db" }));
vi.mock("@/server/db/client", async (original) => ({
  ...(await original<typeof import("@/server/db/client")>()),
  getDb: () => fakeDb,
}));
vi.mock("@/server/runtime/connection", async (original) => ({
  ...(await original<typeof import("@/server/runtime/connection")>()),
  localRuntimeSessionAuthorities: () => [{ runtimeId: "runtime-1", authority: runtime1Authority }],
  rejectPendingCommandsForRuntime: mocks.reject,
  closeRuntimeWss: mocks.closeRuntime,
}));
vi.mock("@/server/runtime/signals", async (original) => ({
  ...(await original<typeof import("@/server/runtime/signals")>()),
  closeRuntimeSession: mocks.disconnect,
}));
vi.mock("@/server/ui/connection", async (original) => ({
  ...(await original<typeof import("@/server/ui/connection")>()),
  closeUiWss: mocks.closeUi,
}));
vi.mock("@/server/ui/user-connection", async (original) => ({
  ...(await original<typeof import("@/server/ui/user-connection")>()),
  closeUserWss: mocks.closeUser,
}));
vi.mock("@/server/ui/user-hub", async (original) => ({
  ...(await original<typeof import("@/server/ui/user-hub")>()),
  broadcastNoticesToAllSockets: mocks.broadcast,
}));
vi.mock("@/server/notices/instance", async (original) => ({
  ...(await original<typeof import("@/server/notices/instance")>()),
  raiseInstanceNotice: mocks.notice,
  listInstanceNoticesFor: vi.fn(() => []),
}));

import { installShutdownHandlers, resetShutdownStateForTests } from "@/server/shutdown";
import {
  exitAfterFlush,
  installEarlyTerminationFlush,
  registerTelemetryFlusher,
  resetTelemetryFlushForTests,
} from "@/server/tracing/flush";

const originalTerm = process.listeners("SIGTERM");
const originalInt = process.listeners("SIGINT");

beforeEach(() => {
  resetShutdownStateForTests();
  resetTelemetryFlushForTests();
  vi.useFakeTimers();
  vi.stubEnv("SHUTDOWN_GRACE_MS", "10000");
  for (const mock of Object.values(mocks)) mock.mockReset();
  for (const mock of [mocks.disconnect, mocks.closeRuntime, mocks.closeUi, mocks.closeUser]) {
    mock.mockResolvedValue();
  }
  mocks.disconnect.mockImplementation(() => new Promise<void>((resolve) => setTimeout(resolve, 1)));
});

afterEach(() => {
  for (const listener of process.listeners("SIGTERM")) {
    if (!originalTerm.includes(listener)) process.removeListener("SIGTERM", listener);
  }
  for (const listener of process.listeners("SIGINT")) {
    if (!originalInt.includes(listener)) process.removeListener("SIGINT", listener);
  }
  resetTelemetryFlushForTests();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function signal(signalName: "SIGTERM" | "SIGINT") {
  const originals = signalName === "SIGTERM" ? originalTerm : originalInt;
  const listener = process
    .listeners(signalName)
    .find((candidate) => !originals.includes(candidate));
  if (!listener) throw new Error("shutdown handler missing");
  listener(signalName);
}

function fakeServer() {
  const server = createServer();
  const close = vi.spyOn(server, "close").mockImplementation((callback) => {
    callback?.();
    return server;
  });
  return { server, close };
}

function captureExit() {
  // process.exit normally never returns; capture calls without terminating Vitest.
  return vi.spyOn(process, "exit").mockImplementation((() => undefined) as typeof process.exit);
}

describe("scheduler shutdown drain", () => {
  it("reserves cleanup and flush time within the 10s grace without waiting for a 30s worker drain", async () => {
    const { server, close } = fakeServer();
    const exit = captureExit();
    const log = vi.spyOn(console, "log");
    let drained = false;
    const stop = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          setTimeout(() => {
            drained = true;
            resolve();
          }, 30000);
        }),
    );
    installShutdownHandlers(server, { onShutdown: stop });
    signal("SIGTERM");
    signal("SIGINT");
    await vi.advanceTimersByTimeAsync(5999);
    expect(stop).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(mocks.notice).toHaveBeenCalledOnce();
    expect(mocks.broadcast).toHaveBeenCalledOnce();
    expect(mocks.disconnect).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(drained).toBe(false);
    expect(log).toHaveBeenCalledWith("[shutdown] worker drain deadline elapsed; starting cleanup");
    expect(mocks.reject).toHaveBeenCalledExactlyOnceWith("runtime-1");
    expect(mocks.disconnect).toHaveBeenCalledExactlyOnceWith(
      fakeDb,
      "runtime-1",
      runtime1Authority,
    );
    expect(mocks.closeRuntime).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.closeRuntime).toHaveBeenCalledOnce();
    expect(mocks.closeUi).toHaveBeenCalledOnce();
    expect(mocks.closeUser).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);

    await vi.advanceTimersByTimeAsync(23999);
    expect(drained).toBe(true);
    expect(mocks.disconnect).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledOnce();
  });

  it("drains workers before disconnecting runtimes and cancels the remaining deadline", async () => {
    const { server } = fakeServer();
    const exit = captureExit();
    let drained = false;
    const stop = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          setTimeout(() => {
            drained = true;
            resolve();
          }, 1000);
        }),
    );
    mocks.disconnect.mockImplementation(() => {
      expect(drained).toBe(true);
      return new Promise<void>((resolve) => setTimeout(resolve, 1));
    });
    installShutdownHandlers(server, { onShutdown: stop });
    signal("SIGTERM");
    await vi.advanceTimersByTimeAsync(999);
    expect(mocks.reject).not.toHaveBeenCalled();
    expect(mocks.closeRuntime).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.disconnect).toHaveBeenCalledOnce();
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("commits asynchronous runtime disconnect cleanup before exit when a worker drain exceeds grace", async () => {
    const { server } = fakeServer();
    const exit = captureExit();
    let disconnected = false;
    const exitState: boolean[] = [];
    exit.mockImplementation((() => {
      exitState.push(disconnected);
    }) as typeof process.exit);
    mocks.disconnect.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          setTimeout(() => {
            disconnected = true;
            resolve();
          }, 1);
        }),
    );
    installShutdownHandlers(server, {
      onShutdown: () => new Promise<void>((resolve) => setTimeout(resolve, 30000)),
    });
    signal("SIGTERM");
    await vi.advanceTimersByTimeAsync(10000);
    expect(exitState).toEqual([true]);
    expect(mocks.closeRuntime).toHaveBeenCalledOnce();
    expect(mocks.closeUi).toHaveBeenCalledOnce();
    expect(mocks.closeUser).toHaveBeenCalledOnce();
  });

  it("exits at the final deadline when asynchronous disconnect cleanup hangs", async () => {
    const { server } = fakeServer();
    const exit = captureExit();
    const log = vi.spyOn(console, "log");
    mocks.disconnect.mockImplementation(
      () =>
        new Promise<void>(() => {
          // Disconnect cleanup remains pending beyond the final deadline.
        }),
    );
    installShutdownHandlers(server, {
      onShutdown: () => new Promise<void>((resolve) => setTimeout(resolve, 30000)),
    });
    signal("SIGTERM");
    await vi.advanceTimersByTimeAsync(6000);
    expect(mocks.disconnect).toHaveBeenCalledExactlyOnceWith(
      fakeDb,
      "runtime-1",
      runtime1Authority,
    );
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1499);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(log).toHaveBeenCalledWith("[shutdown] grace period elapsed; proceeding with exit");
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
    expect(mocks.closeRuntime).not.toHaveBeenCalled();
    expect(mocks.closeUi).not.toHaveBeenCalled();
    expect(mocks.closeUser).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(22500);
    expect(exit).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { path: "normal", code: 0 },
    { path: "error", code: 1 },
  ] as const)("flushes telemetry before the $path exit", async ({ path, code }) => {
    const { server } = fakeServer();
    const exit = captureExit();
    const order: string[] = [];
    exit.mockImplementation(((exitCode?: number) => {
      order.push(`exit ${String(exitCode)}`);
    }) as typeof process.exit);
    registerTelemetryFlusher(() => {
      order.push("flush");
      return Promise.resolve();
    });
    if (path === "error") mocks.closeRuntime.mockRejectedValue(new Error("wss close failed"));
    installShutdownHandlers(server);
    signal("SIGTERM");
    await vi.advanceTimersByTimeAsync(1);
    expect(order).toEqual(["flush", `exit ${String(code)}`]);
  });

  it("flushes at the pipeline deadline and exits within a 19s grace when cleanup and flush hang", async () => {
    vi.stubEnv("SHUTDOWN_GRACE_MS", "19000");
    const { server } = fakeServer();
    const exit = captureExit();
    let flushStartedAt: number | undefined;
    registerTelemetryFlusher(() => {
      flushStartedAt = Date.now();
      return new Promise<void>(() => {
        // The exporter never answers.
      });
    });
    mocks.disconnect.mockImplementation(() => new Promise<void>(() => undefined));
    const start = Date.now();
    installShutdownHandlers(server, { onShutdown: () => new Promise<void>(() => undefined) });
    signal("SIGTERM");
    // Flush slice min(5000, 19000 / 4) = 4750; pipeline deadline 14250.
    await vi.advanceTimersByTimeAsync(14249);
    expect(flushStartedAt).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(flushStartedAt).toBe(start + 14250);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4749);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("hands termination from the early flush listener to the shutdown handlers", () => {
    const { server } = fakeServer();
    installEarlyTerminationFlush();
    const early = process.listeners("SIGTERM").filter((l) => !originalTerm.includes(l));
    expect(early).toHaveLength(1);
    installShutdownHandlers(server);
    const owned = process.listeners("SIGTERM").filter((l) => !originalTerm.includes(l));
    expect(owned).toHaveLength(1);
    expect(owned).not.toContain(early[0]);
  });

  it("a signal before the handover flushes and exits 143; a later startup failure joins it", async () => {
    const exit = captureExit();
    let releaseFlush!: () => void;
    registerTelemetryFlusher(
      () =>
        new Promise<void>((resolve) => {
          releaseFlush = resolve;
        }),
    );
    installEarlyTerminationFlush();
    signal("SIGTERM");
    await vi.advanceTimersByTimeAsync(0);
    const startupFailure = exitAfterFlush(1, 2500);
    expect(exit).not.toHaveBeenCalled();
    releaseFlush();
    await startupFailure;
    expect(exit).toHaveBeenCalledExactlyOnceWith(143);
  });
});
