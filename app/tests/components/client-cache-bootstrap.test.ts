import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { EffectCallback } from "react";
import type { ClientBootstrap } from "@/lib/client-cache/bootstrap";

const mocks = vi.hoisted(() => ({
  effect: null as EffectCallback | null,
  ready: vi.fn(),
  read: vi.fn<() => Promise<ClientBootstrap | null>>(),
  seed: vi.fn(),
  writer: vi.fn(() => ({ flush: vi.fn(), stop: vi.fn() })),
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useEffect: (effect: EffectCallback) => {
    mocks.effect = effect;
  },
  useState: () => [null, mocks.ready],
}));
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({}) }));
vi.mock("@/contexts/task-entity-cache", () => ({ useTaskEntityCache: () => ({}) }));
vi.mock("@/lib/client-cache/bootstrap", () => ({
  readClientBootstrap: mocks.read,
  seedClientBootstrap: mocks.seed,
}));
vi.mock("@/lib/client-cache/writer", () => ({ startClientCacheWriter: mocks.writer }));
vi.mock("@/components/app-shell-skeleton", () => ({ AppShellSkeleton: () => null }));

import { must } from "../helpers/assert";
import { ClientCacheBootstrap } from "@/components/client-cache-bootstrap";
import { resetClientCacheGeneration } from "@/lib/client-cache/generation";

let cleanup: ReturnType<EffectCallback>;
let resolve: (value: ClientBootstrap | null) => void;
const bootstrap: ClientBootstrap = { checkpoint: null, shellQueries: [], taskSlices: [] };
beforeEach(() => {
  resetClientCacheGeneration();
  vi.clearAllMocks();
  vi.useFakeTimers();
  mocks.read.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  void ClientCacheBootstrap({ userId: "user", children: "app" });
  cleanup = must(mocks.effect, "bootstrap effect missing")();
});
afterEach(() => {
  if (typeof cleanup === "function") void cleanup();
  vi.useRealTimers();
});

describe("ClientCacheBootstrap boundary", () => {
  it("seeds before mounting children and starts one writer", async () => {
    resolve(bootstrap);
    await Promise.resolve();
    expect(mocks.seed).toHaveBeenCalledTimes(1);
    expect(mocks.ready).toHaveBeenCalledWith("user");
    expect(mocks.seed.mock.invocationCallOrder[0]).toBeLessThan(
      must(mocks.ready.mock.invocationCallOrder[0], "ready call missing"),
    );
    await vi.advanceTimersByTimeAsync(1500);
    expect(mocks.writer).toHaveBeenCalledTimes(1);
  });

  it("mounts cold at 1500ms and discards a later bootstrap resolution", async () => {
    await vi.advanceTimersByTimeAsync(1499);
    expect(mocks.ready).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.ready).toHaveBeenCalledWith("user");
    resolve(bootstrap);
    await Promise.resolve();
    expect(mocks.seed).not.toHaveBeenCalled();
    expect(mocks.writer).toHaveBeenCalledTimes(1);
  });

  it("discards a resolution and timeout after auth purge", async () => {
    resetClientCacheGeneration();
    resolve(bootstrap);
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1500);
    expect(mocks.seed).not.toHaveBeenCalled();
    expect(mocks.ready).not.toHaveBeenCalled();
    expect(mocks.writer).not.toHaveBeenCalled();
  });

  it("does not seed or start a writer after unmount", async () => {
    if (typeof cleanup === "function") void cleanup();
    resolve(bootstrap);
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1500);
    expect(mocks.seed).not.toHaveBeenCalled();
    expect(mocks.ready).not.toHaveBeenCalled();
    expect(mocks.writer).not.toHaveBeenCalled();
  });
});
