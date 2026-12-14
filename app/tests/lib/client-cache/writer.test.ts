import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { hashKey, QueryClient } from "@tanstack/react-query";
import superjson from "superjson";

const mocks = vi.hoisted(() => ({
  checkpoint: vi.fn((_value: string, _generation: number) => Promise.resolve()),
  shell: vi.fn(() => Promise.resolve()),
  slice: vi.fn(() => Promise.resolve()),
  remove: vi.fn(() => Promise.resolve()),
}));
vi.mock("@/lib/client-db/db", () => ({
  writeClientCheckpoint: mocks.checkpoint,
  writeClientShellQuery: mocks.shell,
  writeClientTaskSlice: mocks.slice,
  removeClientCacheRows: mocks.remove,
  idbKvStorage: {},
}));

import { isTaskDetailQueryPath } from "@/lib/client-cache/policy";
import { startClientCacheWriter, type ClientCacheWriter } from "@/lib/client-cache/writer";
import { advanceAppliedCardCursor, getAppliedCardCursors } from "@/lib/client-cache/card-cursors";
import { resetClientCacheGeneration, clientCacheGeneration } from "@/lib/client-cache/generation";
import { TaskEntityCache } from "@/lib/task-entity-cache";
import { clientCheckpointSchema } from "@/lib/client-cache/schema";
import { must } from "../../helpers/assert";
import { taskEntityFixture as entity } from "../../helpers/task-entity";

const key = [["task", "list"], { input: { projectId: "p-1" }, type: "query" }];
const scope = { userId: "user", buster: "3:test" };
let client: QueryClient;
let cache: TaskEntityCache;
let writer: ClientCacheWriter;
const lastCheckpoint = () =>
  clientCheckpointSchema.parse(
    superjson.parse(must(mocks.checkpoint.mock.calls.at(-1), "checkpoint write missing")[0]),
  );
beforeEach(() => {
  resetClientCacheGeneration();
  vi.clearAllMocks();
  vi.useFakeTimers();
  client = new QueryClient();
  cache = new TaskEntityCache();
  cache.hydrateQuery(key, [entity("task")]);
  cache.setCoveredCursor(key, 0);
  writer = startClientCacheWriter(client, cache, scope);
});
afterEach(() => {
  writer.stop();
  client.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("client cache writer", () => {
  it("captures an entity baseline and its coverage before the storage await", async () => {
    let release!: () => void;
    mocks.checkpoint.mockImplementationOnce(
      () =>
        new Promise((done) => {
          release = done;
        }),
    );
    cache.apply("task", { version: 2, title: "page one" });
    advanceAppliedCardCursor(client, "p-1", 10, [key]);
    const first = writer.flush();
    const captured = lastCheckpoint();
    cache.apply("task", { version: 3, title: "page two" });
    advanceAppliedCardCursor(client, "p-1", 20, [key]);
    expect(captured.entities[0]).toMatchObject({ version: 2, title: "page one" });
    expect(captured.envelopes[0]?.coveredCursor).toBe(10);
    expect(lastCheckpoint()).toEqual(captured);
    release();
    await first;
    await writer.flush();
    expect(lastCheckpoint().entities[0]).toMatchObject({ version: 3, title: "page two" });
    expect(lastCheckpoint().envelopes[0]?.coveredCursor).toBe(20);
    expect(mocks.checkpoint.mock.calls[0]?.[1]).toBe(clientCacheGeneration());
  });

  it("schedules a checkpoint when an empty page advances only the cursor", async () => {
    await writer.flush();
    mocks.checkpoint.mockClear();
    const revision = cache.getRevision();
    advanceAppliedCardCursor(client, "p-1", 12, [key]);
    expect(cache.getRevision()).toBe(revision);
    await vi.advanceTimersByTimeAsync(1999);
    expect(mocks.checkpoint).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.checkpoint).toHaveBeenCalledTimes(1);
    expect(lastCheckpoint().envelopes[0]?.coveredCursor).toBe(12);
    expect(lastCheckpoint().entities).toEqual([entity("task")]);
  });

  it("keeps applied cursors and envelope coverage monotonic", async () => {
    advanceAppliedCardCursor(client, "p-1", 12, [key]);
    advanceAppliedCardCursor(client, "p-1", 5, [key]);
    await writer.flush();
    expect(getAppliedCardCursors(client).get("p-1")).toBe(12);
    expect(lastCheckpoint().envelopes[0]?.coveredCursor).toBe(12);
  });

  it("stops outgoing writes, cancels timers and clears cursors on purge", async () => {
    await writer.flush();
    mocks.checkpoint.mockClear();
    cache.apply("task", { title: "outgoing", version: 2 });
    advanceAppliedCardCursor(client, "p-1", 7, [key]);
    resetClientCacheGeneration();
    await vi.advanceTimersByTimeAsync(10_000);
    await writer.flush();
    await client.query({ queryKey: [["project", "list"]], queryFn: () => Promise.resolve([]) });
    expect(mocks.checkpoint).not.toHaveBeenCalled();
    expect(mocks.shell).not.toHaveBeenCalled();
    expect(getAppliedCardCursors(client).size).toBe(0);
  });

  it("flushes at the max wait even when entity revisions keep delaying the trailing write", async () => {
    for (let version = 2; version <= 6; version++) {
      await vi.advanceTimersByTimeAsync(1900);
      cache.apply("task", { title: `v${version}`, version });
    }
    expect(mocks.checkpoint).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(mocks.checkpoint).toHaveBeenCalledTimes(1);
    expect(lastCheckpoint().entities[0]?.version).toBe(6);
  });

  it("writes successful fetches, excludes manual seeds and keeps detail rows out of kv", async () => {
    const shellKey = [["project", "list"], { type: "query" }];
    const detailKey = [
      ["task", "planSlice"],
      { input: { projectId: "p-1", taskId: "task" }, type: "query" },
    ];
    client.setQueryData(shellKey, [{ id: "seed" }]);
    client.setQueryData(detailKey, { viewVersion: 1, plans: [] });
    expect(mocks.shell).not.toHaveBeenCalled();
    expect(mocks.slice).not.toHaveBeenCalled();
    await client.query({ queryKey: shellKey, queryFn: () => Promise.resolve([{ id: "network" }]) });
    await client.query({
      queryKey: detailKey,
      queryFn: () => Promise.resolve({ viewVersion: 2, plans: [] }),
    });
    expect(mocks.shell).toHaveBeenCalledTimes(1);
    expect(mocks.slice).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "task",
        path: "task.planSlice",
        inputHash: hashKey(detailKey),
        viewVersion: 2,
        ...scope,
      }),
      clientCacheGeneration(),
    );
    client.removeQueries({ queryKey: shellKey, exact: true });
    expect(mocks.remove).toHaveBeenCalledWith(
      { kv: [`rq-${hashKey(shellKey)}`] },
      clientCacheGeneration(),
    );
  });

  it("does not classify retired queue queries as normalized task detail", () => {
    expect(isTaskDetailQueryPath("queue.listTasks")).toBe(false);
  });

  it.each([
    "task.list",
    "task.listDone",
    "task.goalSlice",
    "search.everything",
    "task.snapshot",
    "task.childrenSlice",
  ])("keeps normalized envelope %s out of shell storage", async (path) => {
    await client.query({
      queryKey: [path.split("."), { input: { projectId: "p-1", taskId: "task" }, type: "query" }],
      queryFn: () => Promise.resolve({ viewVersion: 1, taskEntities: [] }),
    });
    expect(mocks.shell).not.toHaveBeenCalled();
  });

  it("flushes dirty state on pagehide and on a hidden visibility change", async () => {
    writer.stop();
    const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
    const window = new EventTarget();
    vi.stubGlobal("document", document);
    vi.stubGlobal("window", window);
    writer = startClientCacheWriter(client, cache, scope);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(mocks.checkpoint).not.toHaveBeenCalled();
    document.visibilityState = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    await Promise.resolve();
    expect(mocks.checkpoint).toHaveBeenCalledTimes(1);
    cache.apply("task", { version: 2, title: "pagehide" });
    window.dispatchEvent(new Event("pagehide"));
    await Promise.resolve();
    expect(mocks.checkpoint).toHaveBeenCalledTimes(2);
    expect(lastCheckpoint().entities[0]?.title).toBe("pagehide");
    writer.stop();
    cache.apply("task", { version: 3, title: "stopped" });
    window.dispatchEvent(new Event("pagehide"));
    expect(mocks.checkpoint).toHaveBeenCalledTimes(2);
  });

  it("handles storage rejection in the scheduled write without an unhandled rejection", async () => {
    mocks.checkpoint.mockRejectedValueOnce(new Error("IndexedDB failed"));
    await vi.advanceTimersByTimeAsync(2000);
    expect(mocks.checkpoint).toHaveBeenCalledTimes(1);
  });
});
