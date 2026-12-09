import { beforeEach, describe, expect, it, vi } from "vitest";
import { hashKey, QueryClient } from "@tanstack/react-query";
import superjson from "superjson";
import type { ClientCacheRows, PersistedTaskSliceRow } from "@/lib/client-db/db";

const mocks = vi.hoisted(() => ({
  read: vi.fn<() => Promise<ClientCacheRows | null>>(),
  remove: vi.fn(() => Promise.resolve()),
}));
vi.mock("@/lib/client-db/db", () => ({
  readClientCacheRows: mocks.read,
  removeClientCacheRows: mocks.remove,
}));

import { readClientBootstrap, seedClientBootstrap } from "@/lib/client-cache/bootstrap";
import { resetClientCacheGeneration, clientCacheGeneration } from "@/lib/client-cache/generation";
import { getAppliedCardCursors } from "@/lib/client-cache/card-cursors";
import { PERSIST_MAX_AGE } from "@/lib/client-cache/policy";
import { TaskEntityCache } from "@/lib/task-entity-cache";
import { serializeShellQuery } from "@/lib/client-cache/writer";
import { must } from "../../helpers/assert";
import { taskEntityFixture as entity, taskSnapshotEnvelope } from "../../helpers/task-entity";

const scope = { userId: "user", buster: "3:test" };
const shellKey = [["project", "list"], { type: "query" }];
const listKey = [["task", "list"], { input: { projectId: "p-1" }, type: "query" }];
const detailKey = (name = "planSlice") => [
  ["task", name],
  { input: { projectId: "p-1", taskId: "task" }, type: "query" },
];
function rows(): ClientCacheRows {
  const cache = new TaskEntityCache();
  cache.hydrateQuery(listKey, [entity("task")]);
  cache.setCoveredCursor(listKey, 31);
  return {
    kv: [serializeShellQuery(shellKey, [{ id: "p-1" }], Date.now() - 100, scope)],
    checkpoint: {
      key: "entity-store",
      value: superjson.stringify({ ...cache.exportCheckpoint(), ...scope, savedAt: Date.now() }),
    },
    taskSlices: [
      {
        ...scope,
        taskId: "task",
        path: "task.planSlice",
        inputHash: hashKey(detailKey()),
        value: superjson.stringify({ viewVersion: 1, plans: [] }),
        viewVersion: 1,
        savedAt: Date.now(),
      },
    ],
  };
}

beforeEach(() => {
  resetClientCacheGeneration();
  vi.clearAllMocks();
  mocks.read.mockResolvedValue(rows());
});

describe("client bootstrap", () => {
  it("dedupes reads per scope, then seeds entities, cursor coverage and query data synchronously", async () => {
    const first = readClientBootstrap(scope);
    expect(readClientBootstrap(scope)).toBe(first);
    const bootstrap = await first;
    expect(mocks.read).toHaveBeenCalledTimes(1);
    expect(bootstrap).not.toBeNull();
    const client = new QueryClient();
    const cache = new TaskEntityCache();
    seedClientBootstrap(client, cache, must(bootstrap, "bootstrap missing"));
    expect(client.getQueryData(listKey)).toEqual([entity("task")]);
    expect(client.getQueryData(detailKey())).toEqual({ viewVersion: 1, plans: [] });
    expect(client.getQueryState(shellKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(listKey)?.isInvalidated).toBe(false);
    expect(getAppliedCardCursors(client).get("p-1")).toBe(31);
    expect(cache.get("task")).toEqual(entity("task"));
    client.clear();
  });

  it("releases a successful read after settlement instead of retaining raw slices", async () => {
    const first = readClientBootstrap(scope);
    const original = await first;
    expect(original?.taskSlices).toHaveLength(1);
    mocks.read.mockResolvedValue({ kv: [], checkpoint: undefined, taskSlices: [] });
    const next = readClientBootstrap(scope);
    expect(next).not.toBe(first);
    expect(await next).toEqual({ checkpoint: null, shellQueries: [], taskSlices: [] });
    expect(mocks.read).toHaveBeenCalledTimes(2);
  });

  it("releases a failed read so the same scope can recover", async () => {
    mocks.read.mockRejectedValueOnce(new Error("storage failed"));
    const first = readClientBootstrap(scope);
    expect(readClientBootstrap(scope)).toBe(first);
    expect(await first).toBeNull();
    expect(await readClientBootstrap(scope)).not.toBeNull();
    expect(mocks.read).toHaveBeenCalledTimes(2);
  });

  it("does not let an old generation's completion evict a newer pending read", async () => {
    let resolveOld!: (rows: ClientCacheRows) => void;
    let resolveNew!: (rows: ClientCacheRows) => void;
    mocks.read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOld = resolve;
        }),
    );
    mocks.read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveNew = resolve;
        }),
    );
    const old = readClientBootstrap(scope);
    resetClientCacheGeneration();
    const current = readClientBootstrap(scope);
    resolveOld(rows());
    expect(await old).toBeNull();
    expect(readClientBootstrap(scope)).toBe(current);
    resolveNew(rows());
    expect(await current).not.toBeNull();
    expect(mocks.read).toHaveBeenCalledTimes(2);
  });

  it.each([
    { userId: "other" },
    { buster: "2:old" },
    { savedAt: Date.now() - PERSIST_MAX_AGE - 1000 },
    { savedAt: Date.now() + 60_000 },
  ])("ignores and deletes out-of-scope or expired rows: %o", async (invalid) => {
    const data = rows();
    must(data.kv[0], "shell row missing").value = superjson.stringify({
      ...superjson.parse<object>(must(data.kv[0], "shell row missing").value),
      ...invalid,
    });
    must(data.checkpoint, "checkpoint missing").value = superjson.stringify({
      ...superjson.parse<object>(must(data.checkpoint, "checkpoint missing").value),
      ...invalid,
    });
    data.taskSlices[0] = { ...must(data.taskSlices[0], "slice row missing"), ...invalid };
    mocks.read.mockResolvedValue(data);
    expect(await readClientBootstrap(scope)).toEqual({
      checkpoint: null,
      shellQueries: [],
      taskSlices: [],
    });
    expect(mocks.remove).toHaveBeenCalledWith(
      {
        kv: [must(data.kv[0], "shell row missing").key],
        taskSlices: [["task", "task.planSlice"]],
        checkpoint: true,
      },
      clientCacheGeneration(),
    );
  });

  it("rejects malformed values, wrong hashes, excluded shell paths and incoherent slice versions", async () => {
    const data = rows();
    data.kv.push(
      { key: "rq-bad", value: "broken" },
      serializeShellQuery(listKey, [], Date.now(), scope),
    );
    must(data.kv[0], "shell row missing").key = "rq-wrong-hash";
    must(data.checkpoint, "checkpoint missing").value = "broken";
    must(data.taskSlices[0], "slice row missing").viewVersion = 2;
    data.taskSlices.push({
      ...must(data.taskSlices[0], "slice row missing"),
      taskId: "other",
      path: "task.todoSlice",
    });
    mocks.read.mockResolvedValue(data);
    expect(await readClientBootstrap(scope)).toEqual({
      checkpoint: null,
      shellQueries: [],
      taskSlices: [],
    });
    expect(mocks.remove).toHaveBeenCalledTimes(1);
  });

  it("rejects a snapshot slice row of an older entity shape", async () => {
    const data = rows();
    const { loopId, ...task } = taskSnapshotEnvelope(entity("task")).task;
    const oldShape = {
      ...taskSnapshotEnvelope(entity("task")),
      task: { ...task, templateId: loopId },
    };
    data.taskSlices = [
      {
        ...scope,
        taskId: "task",
        path: "task.snapshot",
        inputHash: hashKey(detailKey("snapshot")),
        value: superjson.stringify(oldShape),
        viewVersion: oldShape.viewVersion ?? 0,
        savedAt: Date.now(),
      },
    ];
    mocks.read.mockResolvedValue(data);
    const bootstrap = must(await readClientBootstrap(scope), "bootstrap missing");
    expect(bootstrap.taskSlices).toEqual([]);
    expect(mocks.remove).toHaveBeenCalledWith(
      expect.objectContaining({ taskSlices: [["task", "task.snapshot"]] }),
      clientCacheGeneration(),
    );
  });

  it("discards a read resolving after a purge and permits a fresh read", async () => {
    let resolve!: (value: ClientCacheRows) => void;
    const oldRows = rows();
    mocks.read.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const first = readClientBootstrap(scope);
    resetClientCacheGeneration();
    const second = readClientBootstrap(scope);
    expect(second).not.toBe(first);
    resolve(oldRows);
    expect(await first).toBeNull();
    expect(await second).not.toBeNull();
    expect(mocks.read).toHaveBeenCalledTimes(2);
  });

  it.each([null, new Error("IndexedDB closed")])(
    "uses the cold path when storage is unavailable: %o",
    async (failure) => {
      if (failure) mocks.read.mockRejectedValueOnce(failure);
      else mocks.read.mockResolvedValueOnce(null);
      expect(await readClientBootstrap(scope)).toBeNull();
    },
  );

  it("keeps checkpoint task versions when shell data contains a stale task", () => {
    const source = new QueryClient();
    const sourceCache = new TaskEntityCache();
    const detach = sourceCache.attach(source);
    const old = entity("moving", {});
    const snapshotKey = [
      ["task", "snapshot"],
      { input: { projectId: "p-1", taskId: old.id }, type: "query" },
    ];
    source.setQueryData(snapshotKey, taskSnapshotEnvelope(old));
    sourceCache.apply(old.id, { version: 2 });
    expect(sourceCache.materialize(hashKey(snapshotKey))).toMatchObject({
      task: { id: old.id, version: 2 },
    });
    const client = new QueryClient();
    const cache = new TaskEntityCache();
    seedClientBootstrap(client, cache, {
      checkpoint: { ...sourceCache.exportCheckpoint(), ...scope, savedAt: Date.now() },
      shellQueries: [
        {
          ...scope,
          savedAt: Date.now(),
          queryKey: snapshotKey,
          data: taskSnapshotEnvelope(old),
          dataUpdatedAt: Date.now(),
        },
      ],
      taskSlices: [],
    });
    expect(cache.materialize(hashKey(snapshotKey))).toMatchObject({
      task: { id: old.id, version: 2 },
    });
    expect(client.getQueryData(snapshotKey)).toMatchObject({ task: { id: old.id, version: 2 } });
    expect(cache.get(old.id)).toMatchObject({ version: 2 });
    detach();
    source.clear();
    client.clear();
  });

  it("seeds goal child entities through the normalized query ingress", async () => {
    const data = rows();
    const row: PersistedTaskSliceRow = {
      ...must(data.taskSlices[0], "slice row missing"),
      path: "task.childrenSlice",
      inputHash: hashKey(detailKey("childrenSlice")),
      value: superjson.stringify({ viewVersion: 1, taskEntities: [entity("child")] }),
    };
    data.taskSlices.push(row);
    mocks.read.mockResolvedValue(data);
    const client = new QueryClient();
    const cache = new TaskEntityCache();
    seedClientBootstrap(client, cache, must(await readClientBootstrap(scope), "bootstrap missing"));
    expect(cache.get("child")).toEqual(entity("child"));
    client.clear();
  });
});
