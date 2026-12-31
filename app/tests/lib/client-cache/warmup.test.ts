import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { TaskEntityCache } from "@/lib/task-entity-cache";
import { getTaskSliceFreshness, taskDetailQueryKey } from "@/lib/task-slice-freshness";
import {
  clearAllClientCache,
  openJournalSnapshot,
  readTaskSliceVersions,
} from "@/lib/client-db/db";
import { startClientCacheWriter, type ClientCacheWriter } from "@/lib/client-cache/writer";
import { clientCacheGeneration, resetClientCacheGeneration } from "@/lib/client-cache/generation";
import type { TaskDetailQueryPath } from "@/lib/client-cache/policy";
import {
  TaskWarmupController,
  WARMUP_MAX_ATTEMPTS,
  WARMUP_MAX_TASKS,
  type TaskWarmupDependencies,
} from "@/lib/client-cache/warmup";
import { taskPageDetailPaths } from "@/lib/task-page-slices";
import type { TaskFreshnessScope } from "@/lib/task-slice-freshness";
import type { TaskEntity } from "@/lib/task-state/entity";
import {
  UI_RESUME_HORIZON_HEADER,
  UI_WIRE_CAPABILITIES_HEADER,
  UI_WIRE_CAPABILITY_PARAMS,
  type UiEventWire,
} from "@/lib/ui-event-wire";
import { hasTaskEventCache, rememberTaskEvents } from "@/lib/task-event-cache";
import {
  taskEntityFixture as entity,
  taskEntityPreset,
  taskSnapshotEnvelope,
} from "../../helpers/task-entity";

const scope = { userId: "user", buster: "3:test" };
const listKey = [["task", "list"], { input: { projectId: "p-1" }, type: "query" }];
const at = (minute: number) => new Date(Date.UTC(2026, 8, 7, 12, minute));

// Warm-up passes go through fake IndexedDB and idle timers, which run many times slower
// on a loaded runner than the 1s vi.waitFor default allows. A passing wait still
// returns on its first match.
function waitFor<T>(callback: () => T | Promise<T>): Promise<T> {
  return vi.waitFor(callback, { timeout: 30_000, interval: 20 });
}

let client: QueryClient;
let cache: TaskEntityCache;
let writer: ClientCacheWriter;
let controllers: TaskWarmupController[];
let detachCache: () => void;

function detailData(path: TaskDetailQueryPath, task: TaskEntity, version: number) {
  return path === "task.snapshot"
    ? taskSnapshotEnvelope({ ...task, version })
    : { viewVersion: version };
}

function wire(taskId: string, id: string): UiEventWire {
  return {
    id,
    taskId,
    agentId: null,
    source: "user",
    createdAt: "2026-09-07T12:00:00.000Z",
    eventType: "UserChat",
    payload: { type: "UserChat", userId: "user-1", text: id },
  };
}

/** A ULID-shaped cursor for a readable test id, order-preserving within a task. */
function cursorOf(id: string): string {
  return ("01J" + id.toUpperCase().replace(/[^0-9A-HJKMNP-TV-Z]/g, "0")).padEnd(26, "0");
}

/** A warm-up response; like the server, it certifies its newest event as the
 *  resume horizon and echoes every requested capability unless told otherwise. */
function batch(
  events: UiEventWire[],
  header?: string | null,
  capabilities = Object.keys(UI_WIRE_CAPABILITY_PARAMS).join(","),
): Response {
  const horizon =
    header !== undefined ? header : events.length > 0 ? cursorOf(events.at(-1)?.id ?? "") : null;
  return new Response(JSON.stringify({ type: "EventBatch", events }), {
    status: 200,
    headers: {
      [UI_WIRE_CAPABILITIES_HEADER]: capabilities,
      ...(horizon !== null ? { [UI_RESUME_HORIZON_HEADER]: horizon } : {}),
    },
  });
}

interface Harness {
  controller: TaskWarmupController;
  fetchDetail: ReturnType<typeof vi.fn<TaskWarmupDependencies["fetchDetail"]>>;
  fetchEvents: ReturnType<typeof vi.fn<NonNullable<TaskWarmupDependencies["fetchEvents"]>>>;
  fetchRouting: ReturnType<typeof vi.fn<TaskWarmupDependencies["fetchRouting"]>>;
  checkJournalHeads: ReturnType<typeof vi.fn<TaskWarmupDependencies["checkJournalHeads"]>>;
}

/** A controller whose fetches answer from the tasks' current entity version. */
function warmup(
  opts: {
    verbosity?: "verbose" | "concise";
    routed?: string;
    fetchEvents?: NonNullable<TaskWarmupDependencies["fetchEvents"]>;
    fetchRouting?: TaskWarmupDependencies["fetchRouting"];
    /** Detail paths whose fetch rejects while listed. */
    failingPaths?: Set<TaskDetailQueryPath>;
    /** Defaults to no answer, so every journal is fetched. */
    checkJournalHeads?: TaskWarmupDependencies["checkJournalHeads"];
  } = {},
): Harness {
  const fetchDetail = vi.fn(async (path: TaskDetailQueryPath, input: TaskFreshnessScope) => {
    if (opts.failingPaths?.has(path)) throw new Error("503");
    const task = cache.get(input.taskId) ?? entity(input.taskId);
    await client.query({
      queryKey: taskDetailQueryKey(input, path),
      queryFn: () => Promise.resolve(detailData(path, task, task.version ?? 0)),
      staleTime: 0,
    });
  });
  const fetchRouting = vi.fn(opts.fetchRouting ?? (() => Promise.resolve()));
  const checkJournalHeads = vi.fn<TaskWarmupDependencies["checkJournalHeads"]>(
    opts.checkJournalHeads ?? (() => Promise.resolve(null)),
  );
  const fetchEvents = vi.fn(
    opts.fetchEvents ??
      ((url: string) => {
        const taskId = decodeURIComponent(new URL(url, "http://x").pathname.split("/").pop() ?? "");
        return Promise.resolve(batch([wire(taskId, `${taskId}-e1`)]));
      }),
  );
  const controller = new TaskWarmupController(
    {
      queryClient: client,
      cache,
      scope,
      fetchDetail,
      fetchRouting,
      whenReady: Promise.resolve(),
      hasEventCache: hasTaskEventCache,
      isShutdown: () => false,
      checkJournalHeads,
      fetchEvents,
      retryBaseMs: 5,
      scheduleIdle: (fn) => {
        const timer = setTimeout(fn, 0);
        return () => {
          clearTimeout(timer);
        };
      },
    },
    opts.verbosity ?? "concise",
    opts.routed,
  );
  controllers.push(controller);
  return { controller, fetchDetail, fetchEvents, fetchRouting, checkJournalHeads };
}

async function slicePaths(taskId: string): Promise<string[]> {
  return [...(await readTaskSliceVersions(taskId)).keys()].sort();
}

async function journalSnapshot(taskId: string, verbosity: "verbose" | "concise" = "concise") {
  const meta = await taskMeta(taskId);
  expect(meta?.verbosity).toBe(verbosity);
  return openJournalSnapshot(taskId, verbosity, {
    visit: false,
    generation: clientCacheGeneration(),
  });
}

async function persistedJournalRowCount(taskId: string) {
  const db = new Dexie("unc-client-cache");
  await db.open();
  try {
    return await db.table("taskEvents").where("taskId").equals(taskId).count();
  } finally {
    db.close();
  }
}

async function taskMeta(taskId: string) {
  const db = new Dexie("unc-client-cache");
  await db.open();
  try {
    return (await db.table("taskMeta").get(taskId)) as
      | { lastOpenedAt: number; verbosity?: string; warmedAt?: number; resumeAfter?: string }
      | undefined;
  } finally {
    db.close();
  }
}

beforeEach(async () => {
  await clearAllClientCache();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  cache = new TaskEntityCache();
  detachCache = cache.attach(client);
  getTaskSliceFreshness(client, cache, { fetchEntity: () => Promise.resolve(null) });
  writer = startClientCacheWriter(client, cache, scope);
  controllers = [];
});

afterEach(() => {
  for (const controller of controllers) controller.stop();
  writer.stop();
  detachCache();
  client.clear();
  resetClientCacheGeneration();
});

describe("TaskWarmupController", () => {
  it("warms open non-manager tasks except the routed one, and nothing for done tasks", async () => {
    client.setQueryData(listKey, [
      entity("a"),
      entity("b"),
      entity("mgr", { kind: "manager" }),
      taskEntityPreset("completed", { id: "done" }),
    ]);
    const { controller, fetchEvents } = warmup({ routed: "a" });
    controller.start();

    const expected = taskPageDetailPaths(false).sort();
    await waitFor(async () => {
      expect(await slicePaths("b")).toEqual(expected);
      expect((await journalSnapshot("b"))?.rows).toHaveLength(1);
    });
    expect(await slicePaths("a")).toEqual([]);
    expect(await slicePaths("mgr")).toEqual([]);
    expect(await slicePaths("done")).toEqual([]);
    expect(fetchEvents).toHaveBeenCalledTimes(1);
    expect(fetchEvents.mock.calls[0]?.[0]).toBe(
      "/api/task-events/b?verbose=0&boundFeedback=1&crossTaskKinds=1&rowTargets=1",
    );
    // Background work is not a visit.
    expect(await taskMeta("b")).toMatchObject({ lastOpenedAt: 0, verbosity: "concise" });
  });

  it("warms the local Uncover sidebar slice", async () => {
    client.setQueryData(listKey, [entity("uncover-task")]);
    const { controller, fetchDetail } = warmup();
    controller.start();
    await waitFor(async () => {
      expect(await slicePaths("uncover-task")).toContain("task.uncoverSlice");
    });
    expect(fetchDetail).toHaveBeenCalledWith(
      "task.uncoverSlice",
      expect.objectContaining({ taskId: "uncover-task" }),
    );
  });

  it("fetches children for a goal", async () => {
    client.setQueryData(listKey, [entity("goal", { kind: "goal" })]);
    warmup().controller.start();
    await waitFor(async () => {
      expect(await slicePaths("goal")).toContain("task.childrenSlice");
    });
  });

  it("warms a task whose list arrives after the first idle pass", async () => {
    const { controller, fetchDetail } = warmup();
    controller.start();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetchDetail).not.toHaveBeenCalled();

    client.setQueryData(listKey, [entity("b")]);
    await waitFor(async () => {
      expect((await journalSnapshot("b"))?.rows).toHaveLength(1);
    });
    expect(await slicePaths("b")).toEqual(taskPageDetailPaths(false).sort());
  });

  it("refetches an inactive slice behind the card version once and persists the result", async () => {
    client.setQueryData(listKey, [entity("b", { version: 6 })]);
    const planKey = taskDetailQueryKey({ projectId: "p-1", taskId: "b" }, "task.planSlice");
    client.setQueryData(planKey, { viewVersion: 5 });
    const { controller, fetchDetail } = warmup();
    controller.start();

    await waitFor(async () => {
      expect((await readTaskSliceVersions("b")).get("task.planSlice")).toBe(6);
    });
    expect(fetchDetail.mock.calls.filter(([path]) => path === "task.planSlice")).toHaveLength(1);
    expect(client.getQueryData(planKey)).toEqual({ viewVersion: 6 });
  });

  it("rewrites current in-memory slices a prune evicted without a request", async () => {
    const task = entity("b", { version: 3 });
    client.setQueryData(listKey, [task]);
    for (const path of taskPageDetailPaths(false))
      client.setQueryData(
        taskDetailQueryKey({ projectId: "p-1", taskId: "b" }, path),
        detailData(path, task, 3),
      );
    const { controller, fetchDetail } = warmup();
    controller.start();

    await waitFor(async () => {
      expect(await slicePaths("b")).toEqual(taskPageDetailPaths(false).sort());
    });
    expect(fetchDetail).not.toHaveBeenCalled();
    expect([...(await readTaskSliceVersions("b")).values()].every((v) => v === 3)).toBe(true);
  });

  it("retries a failed journal fetch after the retry delay", async () => {
    let failing = true;
    const { controller, fetchEvents } = warmup({
      fetchEvents: (url) => {
        const taskId = decodeURIComponent(new URL(url, "http://x").pathname.split("/").pop() ?? "");
        return Promise.resolve(
          failing ? new Response("", { status: 503 }) : batch([wire(taskId, `${taskId}-e1`)]),
        );
      },
    });
    client.setQueryData(listKey, [entity("b")]);
    controller.start();
    await waitFor(() => {
      expect(fetchEvents).toHaveBeenCalled();
    });
    expect(await persistedJournalRowCount("b")).toBe(0);

    // Recovery needs no new card revision: the retry timer schedules a pass.
    failing = false;
    await waitFor(async () => {
      expect((await journalSnapshot("b"))?.rows).toHaveLength(1);
    });
  });

  it("retries a failed slice and a failed route warm-up after the retry delay", async () => {
    const failingPaths = new Set<TaskDetailQueryPath>(["task.todoSlice"]);
    let routeFails = true;
    const { controller, fetchRouting } = warmup({
      failingPaths,
      fetchRouting: () => (routeFails ? Promise.reject(new Error("503")) : Promise.resolve()),
    });
    client.setQueryData(listKey, [entity("b")]);
    controller.start();
    await waitFor(async () => {
      expect((await journalSnapshot("b"))?.rows).toHaveLength(1);
    });
    expect(await slicePaths("b")).not.toContain("task.todoSlice");

    failingPaths.clear();
    routeFails = false;
    await waitFor(async () => {
      expect(await slicePaths("b")).toContain("task.todoSlice");
    });
    const calls = fetchRouting.mock.calls.length;
    expect(calls).toBeGreaterThan(1);

    // Warm now: a later revision sends nothing more.
    client.setQueryData(listKey, [entity("b", { version: 3 })]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fetchRouting).toHaveBeenCalledTimes(calls);
  });

  it("stops retrying a task after WARMUP_MAX_ATTEMPTS failures", async () => {
    const { controller, fetchEvents } = warmup({
      fetchEvents: () => Promise.resolve(new Response("", { status: 503 })),
    });
    client.setQueryData(listKey, [entity("b")]);
    controller.start();
    await waitFor(() => {
      expect(fetchEvents).toHaveBeenCalledTimes(WARMUP_MAX_ATTEMPTS);
    });
    client.setQueryData(listKey, [entity("b", { version: 2 })]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(fetchEvents).toHaveBeenCalledTimes(WARMUP_MAX_ATTEMPTS);
  });

  it("gives a new verbosity epoch a fresh retry budget after a recovery", async () => {
    // Four concise failures, recovery, then one verbose failure: a count kept
    // across the recovery and the toggle would reach the cap here.
    let failures = WARMUP_MAX_ATTEMPTS - 1;
    let verboseFails = true;
    const { controller, fetchEvents } = warmup({
      fetchEvents: (url) => {
        const taskId = decodeURIComponent(new URL(url, "http://x").pathname.split("/").pop() ?? "");
        const verbose = url.includes("verbose=1");
        if (!verbose && failures > 0) {
          failures -= 1;
          return Promise.resolve(new Response("", { status: 503 }));
        }
        if (verbose && verboseFails) {
          verboseFails = false;
          return Promise.resolve(new Response("", { status: 503 }));
        }
        return Promise.resolve(batch([wire(taskId, `${taskId}-${verbose ? "v" : "c"}`)]));
      },
    });
    client.setQueryData(listKey, [entity("b")]);
    controller.start();
    await waitFor(async () => {
      expect(await taskMeta("b")).toMatchObject({ verbosity: "concise" });
      expect((await journalSnapshot("b"))?.rows).toHaveLength(1);
    });
    expect(fetchEvents).toHaveBeenCalledTimes(WARMUP_MAX_ATTEMPTS);

    controller.setVerbosity("verbose");
    await waitFor(async () => {
      expect(await taskMeta("b")).toMatchObject({ verbosity: "verbose" });
      expect((await journalSnapshot("b", "verbose"))?.rows).toHaveLength(1);
    });
    expect(fetchEvents.mock.calls.filter(([url]) => url.includes("verbose=1"))).toHaveLength(2);
  });

  it("warms a journal in the new mode for a task that ran out of attempts", async () => {
    const { controller, fetchEvents } = warmup({
      fetchEvents: (url) => {
        const taskId = decodeURIComponent(new URL(url, "http://x").pathname.split("/").pop() ?? "");
        return Promise.resolve(
          url.includes("verbose=1")
            ? batch([wire(taskId, `${taskId}-v`)])
            : new Response("", { status: 503 }),
        );
      },
    });
    client.setQueryData(listKey, [entity("b")]);
    controller.start();
    await waitFor(() => {
      expect(fetchEvents).toHaveBeenCalledTimes(WARMUP_MAX_ATTEMPTS);
    });
    expect(await persistedJournalRowCount("b")).toBe(0);

    controller.setVerbosity("verbose");
    await waitFor(async () => {
      expect(await taskMeta("b")).toMatchObject({ verbosity: "verbose" });
      expect((await journalSnapshot("b", "verbose"))?.rows).toHaveLength(1);
    });
  });

  it("stops on a client cache reset", async () => {
    client.setQueryData(listKey, [entity("b")]);
    const { controller, fetchDetail, fetchEvents } = warmup();
    resetClientCacheGeneration();
    controller.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchDetail).not.toHaveBeenCalled();
    expect(fetchEvents).not.toHaveBeenCalled();
  });

  it("aborts the in-flight journal fetch on a verbosity change and re-warms in the new mode", async () => {
    client.setQueryData(listKey, [entity("b"), entity("c")]);
    const pending: { url: string; signal: AbortSignal; resolve: (r: Response) => void }[] = [];
    const { controller, fetchEvents } = warmup({
      fetchEvents: (url, signal) =>
        new Promise<Response>((resolve, reject) => {
          signal.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
          pending.push({ url, signal, resolve });
        }),
    });
    controller.start();
    await waitFor(() => {
      expect(pending).toHaveLength(1);
    });
    const first = pending[0];
    controller.setVerbosity("verbose");
    expect(first?.signal.aborted).toBe(true);

    // Answer every request from here on in verbose.
    await waitFor(async () => {
      for (const request of pending.splice(0)) {
        if (request.signal.aborted) continue;
        const taskId = new URL(request.url, "http://x").pathname.split("/").pop() ?? "";
        expect(request.url).toContain("verbose=1");
        request.resolve(batch([wire(taskId, `${taskId}-v`)]));
      }
      expect(await taskMeta("b")).toMatchObject({ verbosity: "verbose" });
      expect(await taskMeta("c")).toMatchObject({ verbosity: "verbose" });
      expect((await journalSnapshot("b", "verbose"))?.rows).toHaveLength(1);
      expect((await journalSnapshot("c", "verbose"))?.rows).toHaveLength(1);
    });
    expect(fetchEvents.mock.calls.some(([url]) => url.includes("verbose=0"))).toBe(true);
  });

  it("warms a journal whose in-memory events were received under the other mode", async () => {
    // A tab that took a toggle over the BroadcastChannel still holds the
    // verbose entry; it does not make the concise journal warm.
    rememberTaskEvents("b", {
      events: [wire("b", "b-old")],
      resumeAfter: "b-old",
      verbosity: "verbose",
    });
    expect(hasTaskEventCache("b", "verbose")).toBe(true);
    expect(hasTaskEventCache("b", "concise")).toBe(false);

    client.setQueryData(listKey, [entity("b")]);
    const { controller, fetchEvents } = warmup({ verbosity: "concise" });
    controller.start();
    await waitFor(async () => {
      expect((await journalSnapshot("b"))?.rows).toHaveLength(1);
    });
    expect(fetchEvents.mock.calls[0]?.[0]).toBe(
      "/api/task-events/b?verbose=0&boundFeedback=1&crossTaskKinds=1&rowTargets=1",
    );
  });

  it("admits a newer never-visited task over the oldest-updated warmed one at the cap", async () => {
    const older = Array.from({ length: WARMUP_MAX_TASKS }, (_, i) =>
      entity(`t${String(i).padStart(2, "0")}`, { updatedAt: at(i) }),
    );
    client.setQueryData(listKey, older);
    const first = warmup();
    first.controller.start();
    await waitFor(async () => {
      expect(first.fetchEvents).toHaveBeenCalledTimes(WARMUP_MAX_TASKS);
      expect(await taskMeta("t00")).toMatchObject({ warmedAt: expect.any(Number) as number });
    });
    first.controller.stop();

    // A fresh mount: B is newer than every warmed task, so t00 drops out.
    client.setQueryData(listKey, [...older, entity("b", { updatedAt: at(59) })]);
    const second = warmup();
    const candidates = await second.controller.candidates();
    expect(candidates).toHaveLength(WARMUP_MAX_TASKS);
    expect(candidates[0]?.id).toBe("b");
    expect(candidates.map((t) => t.id)).not.toContain("t00");
    expect(await taskMeta("t49")).toMatchObject({ lastOpenedAt: 0 });
  }, 20_000);

  it("orders visited tasks first", async () => {
    client.setQueryData(listKey, [
      entity("new", { updatedAt: at(30) }),
      entity("seen", { updatedAt: at(1) }),
    ]);
    const db = new Dexie("unc-client-cache");
    await db.open();
    await db.table("taskMeta").put({ taskId: "seen", lastOpenedAt: Date.now() });
    db.close();
    const { controller } = warmup();
    const candidates = await controller.candidates();
    expect(candidates.map((t) => t.id)).toEqual(["seen", "new"]);
  });
  describe("journal heads", () => {
    /** One mount that warms `ids` with the given batches, then stops: the
     *  durable state a refresh starts from. */
    async function warmOnce(ids: string[], events: (taskId: string) => UiEventWire[]) {
      const { controller } = warmup({
        fetchEvents: (url) => {
          const taskId = decodeURIComponent(
            new URL(url, "http://x").pathname.split("/").pop() ?? "",
          );
          return Promise.resolve(batch(events(taskId)));
        },
      });
      controller.start();
      await waitFor(async () => {
        for (const id of ids) expect((await taskMeta(id))?.warmedAt).toBeDefined();
      });
      controller.stop();
    }

    it("sends no journal request on a refresh when nothing is new", async () => {
      client.setQueryData(listKey, [entity("b"), entity("empty")]);
      // `empty` has no visible events: its batch is empty and it keeps no cursor.
      await warmOnce(["b", "empty"], (taskId) => (taskId === "b" ? [wire("b", "b-e1")] : []));
      const before = (await taskMeta("empty"))?.warmedAt ?? 0;
      await new Promise((resolve) => setTimeout(resolve, 2));

      const { controller, fetchEvents, checkJournalHeads } = warmup({
        checkJournalHeads: () => Promise.resolve(new Set()),
      });
      controller.start();
      await waitFor(async () => {
        expect((await taskMeta("empty"))?.warmedAt).toBeGreaterThan(before);
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(fetchEvents).not.toHaveBeenCalled();
      expect(checkJournalHeads).toHaveBeenCalledTimes(1);
      expect(checkJournalHeads.mock.calls[0]?.[0]).toBe("concise");
      expect(
        [...(checkJournalHeads.mock.calls[0]?.[1] ?? [])].sort((a, b) =>
          a.taskId.localeCompare(b.taskId),
        ),
      ).toEqual([
        { taskId: "b", cursor: cursorOf("b-e1") },
        { taskId: "empty", cursor: null },
      ]);
      expect((await journalSnapshot("b"))?.rows).toHaveLength(1);
    });

    it("fetches a stale journal with ?after= and skips the current one", async () => {
      client.setQueryData(listKey, [entity("b"), entity("c")]);
      await warmOnce(["b", "c"], (taskId) => [wire(taskId, `${taskId}-e1`)]);

      const { controller, fetchEvents } = warmup({
        checkJournalHeads: () => Promise.resolve(new Set(["b"])),
        fetchEvents: (url) => {
          const taskId = decodeURIComponent(
            new URL(url, "http://x").pathname.split("/").pop() ?? "",
          );
          return Promise.resolve(batch([wire(taskId, `${taskId}-e2`)]));
        },
      });
      controller.start();
      await waitFor(async () => {
        expect((await journalSnapshot("b"))?.rows).toHaveLength(2);
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(fetchEvents.mock.calls.map(([url]) => url)).toEqual([
        `/api/task-events/b?verbose=0&boundFeedback=1&crossTaskKinds=1&rowTargets=1&after=${cursorOf("b-e1")}`,
      ]);
      expect((await journalSnapshot("c"))?.rows).toHaveLength(1);
    });

    it("fetches every journal when the heads request has no answer", async () => {
      client.setQueryData(listKey, [entity("b")]);
      await warmOnce(["b"], (taskId) => [wire(taskId, `${taskId}-e1`)]);

      const { controller, fetchEvents, checkJournalHeads } = warmup();
      controller.start();
      await waitFor(() => {
        expect(fetchEvents).toHaveBeenCalledTimes(1);
      });
      expect(checkJournalHeads).toHaveBeenCalledTimes(1);
      expect(fetchEvents.mock.calls[0]?.[0]).toBe(
        `/api/task-events/b?verbose=0&boundFeedback=1&crossTaskKinds=1&rowTargets=1&after=${cursorOf("b-e1")}`,
      );
    });

    it("certifies a horizon only from a response that applied every requested capability", async () => {
      client.setQueryData(listKey, [entity("rb")]);
      await warmOnce(["rb"], (taskId) => [wire(taskId, `${taskId}-e1`)]);
      const stale = () => Promise.resolve(new Set(["rb"]));
      // A rolled-back server omits the cross-task row and echoes no capability.
      const rolledBack = warmup({
        checkJournalHeads: stale,
        fetchEvents: () => Promise.resolve(batch([wire("rb", "rb-e3")], undefined, "")),
      });
      rolledBack.controller.start();
      await waitFor(async () => {
        expect((await journalSnapshot("rb"))?.rows).toHaveLength(2);
      });
      rolledBack.controller.stop();
      expect((await taskMeta("rb"))?.resumeAfter).toBe(cursorOf("rb-e1"));

      const upgraded = warmup({
        checkJournalHeads: stale,
        fetchEvents: () =>
          Promise.resolve(batch([wire("rb", "rb-e2"), wire("rb", "rb-e3")], cursorOf("rb-e3"))),
      });
      upgraded.controller.start();
      await waitFor(async () => {
        expect((await taskMeta("rb"))?.resumeAfter).toBe(cursorOf("rb-e3"));
      });
      expect(upgraded.fetchEvents.mock.calls[0]?.[0]).toBe(
        `/api/task-events/rb?verbose=0&boundFeedback=1&crossTaskKinds=1&rowTargets=1&after=${cursorOf("rb-e1")}`,
      );
      expect((await journalSnapshot("rb"))?.rows).toHaveLength(3);
    });

    it("keeps the resume cursor when a warm-up response carries no horizon", async () => {
      client.setQueryData(listKey, [entity("nh")]);
      const { controller } = warmup({
        fetchEvents: () => Promise.resolve(batch([wire("nh", "nh-e1")], null)),
      });
      controller.start();
      await waitFor(async () => {
        expect((await journalSnapshot("nh"))?.rows).toHaveLength(1);
      });
      controller.stop();
      expect((await taskMeta("nh"))?.resumeAfter).toBeUndefined();

      const second = warmup({ checkJournalHeads: () => Promise.resolve(new Set()) });
      second.controller.start();
      await waitFor(() => {
        expect(second.checkJournalHeads).toHaveBeenCalledTimes(1);
      });
      expect(second.checkJournalHeads.mock.calls[0]?.[1]).toEqual([{ taskId: "nh", cursor: null }]);
    });

    it("asks again in the new mode after a verbosity toggle and re-warms every journal", async () => {
      client.setQueryData(listKey, [entity("vb"), entity("vc")]);
      const { controller, fetchEvents, checkJournalHeads } = warmup({
        // Concise: everything current. Verbose: everything stale.
        checkJournalHeads: (verbosity, cursors) =>
          Promise.resolve(
            verbosity === "verbose" ? new Set(cursors.map((c) => c.taskId)) : new Set<string>(),
          ),
      });
      // Ids no other case leaves in the in-memory event cache.
      controller.start();
      await waitFor(async () => {
        expect((await taskMeta("vb"))?.warmedAt).toBeDefined();
        expect((await taskMeta("vc"))?.warmedAt).toBeDefined();
      });
      expect(fetchEvents).not.toHaveBeenCalled();

      controller.setVerbosity("verbose");
      await waitFor(async () => {
        expect((await journalSnapshot("vb", "verbose"))?.rows).toHaveLength(1);
        expect((await journalSnapshot("vc", "verbose"))?.rows).toHaveLength(1);
      });
      const verboseCall = checkJournalHeads.mock.calls.find(([v]) => v === "verbose");
      expect(verboseCall?.[1].map((c) => c.cursor)).toEqual([null, null]);
      expect(fetchEvents.mock.calls.every(([url]) => url.includes("verbose=1"))).toBe(true);
      expect(fetchEvents).toHaveBeenCalledTimes(2);
    });

    it("leaves a toggle that lands mid-pass to the next pass's heads request", async () => {
      client.setQueryData(listKey, [entity("mb"), entity("mc")]);
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const { controller, fetchDetail, fetchEvents, checkJournalHeads } = warmup({
        checkJournalHeads: (verbosity, cursors) =>
          Promise.resolve(
            verbosity === "verbose" ? new Set(cursors.map((c) => c.taskId)) : new Set<string>(),
          ),
      });
      const answer = fetchDetail.getMockImplementation();
      fetchDetail.mockImplementation(async (path, input) => {
        if (input.taskId === "mc") await held;
        await answer?.(path, input);
      });
      controller.start();
      await waitFor(() => {
        expect(fetchDetail.mock.calls.some(([, input]) => input.taskId === "mc")).toBe(true);
      });

      controller.setVerbosity("verbose");
      release();
      await waitFor(async () => {
        expect((await journalSnapshot("mb", "verbose"))?.rows).toHaveLength(1);
        expect((await journalSnapshot("mc", "verbose"))?.rows).toHaveLength(1);
      });
      const verboseCalls = checkJournalHeads.mock.calls.filter(([v]) => v === "verbose");
      expect(verboseCalls).toHaveLength(1);
      expect(verboseCalls[0]?.[1].map((c) => c.taskId).sort()).toEqual(["mb", "mc"]);
      expect(fetchEvents.mock.calls.every(([url]) => url.includes("verbose=1"))).toBe(true);
      expect(fetchEvents).toHaveBeenCalledTimes(2);
    });
  });
});
