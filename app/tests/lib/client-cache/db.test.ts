import "fake-indexeddb/auto";
import Dexie from "dexie";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import superjson from "superjson";
import { QueryClient } from "@tanstack/react-query";
import { must } from "../../helpers/assert";
import { entry } from "../../helpers/client-commands";

const DB_NAME = "unc-client-cache";
let dbApi: typeof import("@/lib/client-db/db");
let generationApi: typeof import("@/lib/client-cache/generation");
let bootstrapApi: typeof import("@/lib/client-cache/bootstrap");
const opened: Dexie[] = [];
async function inspectDb() {
  const db = new Dexie(DB_NAME);
  await db.open();
  opened.push(db);
  return db;
}
beforeEach(async () => {
  await Dexie.delete(DB_NAME);
  vi.resetModules();
  dbApi = await import("@/lib/client-db/db");
  generationApi = await import("@/lib/client-cache/generation");
  bootstrapApi = await import("@/lib/client-cache/bootstrap");
});
afterEach(() => {
  for (const db of opened.splice(0)) db.close();
});

function detailRow() {
  return {
    taskId: "task",
    path: "task.planSlice",
    inputHash: "key",
    value: "detail",
    viewVersion: 1,
    savedAt: Date.now(),
    userId: "user",
    buster: "3:test",
  };
}

/** Stamps (or reads) `taskId`'s journal and returns its write scope. */
async function openJournal(
  taskId: string,
  verbosity: "verbose" | "concise" = "concise",
): Promise<{ incarnation: string; generation: number }> {
  const generation = generationApi.clientCacheGeneration();
  const snapshot = await dbApi.openJournalSnapshot(taskId, verbosity, {
    visit: false,
    generation,
  });
  return { incarnation: must(snapshot, "journal snapshot").incarnation, generation };
}

async function journalRows(taskId: string, verbosity: "concise" | "verbose" = "concise") {
  return must(
    await dbApi.openJournalSnapshot(taskId, verbosity, {
      visit: false,
      generation: generationApi.clientCacheGeneration(),
    }),
    "journal snapshot",
  ).rows;
}

describe("client cache IndexedDB transactions", () => {
  it("writes and reads checkpoint, shell and detail rows in the current generation", async () => {
    const generation = generationApi.clientCacheGeneration();
    const detail = detailRow();
    await dbApi.writeClientCheckpoint("checkpoint", generation);
    await dbApi.writeClientShellQuery({ key: "rq-shell", value: "shell" }, generation);
    await dbApi.writeClientTaskSlice(detail, generation);
    expect(await dbApi.readClientCacheRows()).toEqual({
      checkpoint: { key: "entity-store", value: "checkpoint" },
      kv: [{ key: "rq-shell", value: "shell" }],
      taskSlices: [detail],
    });
  });

  it("does not bootstrap a linkedAccounts.list row without uncCloud after a cache schema bump", async () => {
    const { CACHE_BUSTER } = await import("@/lib/client-cache/policy");
    const { serializeShellQuery } = await import("@/lib/client-cache/writer");
    const { TaskEntityCache } = await import("@/lib/task-entity-cache");
    const scope = { userId: "user", buster: CACHE_BUSTER };
    const legacyScope = { ...scope, buster: ["11", ...CACHE_BUSTER.split(":").slice(1)].join(":") };
    const key = [["linkedAccounts", "list"], { type: "query" }];
    const legacyData = { hasPassword: true, rows: [] };
    await dbApi.writeClientShellQuery(
      serializeShellQuery(key, legacyData, Date.now(), legacyScope),
      generationApi.clientCacheGeneration(),
    );

    const legacyClient = new QueryClient();
    const upgradedClient = new QueryClient();
    try {
      const legacy = must(await bootstrapApi.readClientBootstrap(legacyScope), "no legacy cache");
      bootstrapApi.seedClientBootstrap(legacyClient, new TaskEntityCache(), legacy);
      expect(legacyClient.getQueryData(key)).toEqual(legacyData);

      const upgraded = must(await bootstrapApi.readClientBootstrap(scope), "no upgraded cache");
      bootstrapApi.seedClientBootstrap(upgradedClient, new TaskEntityCache(), upgraded);
      expect(upgradedClient.getQueryData(key)).toBeUndefined();
    } finally {
      legacyClient.clear();
      upgradedClient.clear();
    }
  });

  it("clears all six durable tables and drops the memoized bootstrap", async () => {
    const scope = { userId: "user", buster: "3:test" };
    const cache = new (await import("@/lib/task-entity-cache")).TaskEntityCache();
    await dbApi.writeClientCheckpoint(
      superjson.stringify({ ...cache.exportCheckpoint(), ...scope, savedAt: Date.now() }),
      generationApi.clientCacheGeneration(),
    );
    await dbApi.writeClientShellQuery(
      { key: "other-key", value: "value" },
      generationApi.clientCacheGeneration(),
    );
    await dbApi.writeClientTaskSlice(detailRow(), generationApi.clientCacheGeneration());
    await dbApi.appendTaskEvents(
      "task",
      [{ eventId: "event", value: "event" }],
      await openJournal("task"),
    );
    await dbApi.putClientCommand(entry({ authGeneration: generationApi.clientCacheGeneration() }));
    const db = await inspectDb();
    for (const name of ["kv", "taskEvents", "taskMeta", "checkpoint", "taskSlices", "commands"])
      expect(await db.table(name).count()).toBe(1);
    const before = bootstrapApi.readClientBootstrap(scope);
    expect((await before)?.checkpoint).not.toBeNull();
    const generation = generationApi.clientCacheGeneration();
    await dbApi.clearAllClientCache();
    expect(generationApi.clientCacheGeneration()).toBe(generation + 1);
    for (const name of ["kv", "taskEvents", "taskMeta", "checkpoint", "taskSlices", "commands"])
      expect(await db.table(name).count()).toBe(0);
    const after = bootstrapApi.readClientBootstrap(scope);
    expect(after).not.toBe(before);
    expect(await after).toEqual({ checkpoint: null, shellQueries: [], taskSlices: [] });
  });

  it.each(["checkpoint", "kv", "taskSlices", "commands"])(
    "fences an outgoing %s write queued behind a transaction at purge",
    async (name) => {
      await dbApi.readClientCacheRows();
      const db = await inspectDb();
      let release!: () => void;
      let markStarted!: () => void;
      const held = new Promise<void>((done) => {
        release = done;
      });
      const started = new Promise<void>((done) => {
        markStarted = done;
      });
      const locked = db.transaction("rw", db.table(name), () => {
        markStarted();
        return Dexie.waitFor(held);
      });
      await started;
      const generation = generationApi.clientCacheGeneration();
      const write =
        name === "checkpoint"
          ? dbApi.writeClientCheckpoint("outgoing", generation)
          : name === "kv"
            ? dbApi.writeClientShellQuery({ key: "rq-outgoing", value: "outgoing" }, generation)
            : name === "taskSlices"
              ? dbApi.writeClientTaskSlice(detailRow(), generation)
              : dbApi.putClientCommand(entry({ authGeneration: generation }));
      const beforePurge = db.transaction("r", db.table(name), () => db.table(name).count());
      const purge = dbApi.clearAllClientCache();
      release();
      await Promise.all([locked, write, purge]);
      expect(await beforePurge).toBe(0);
      expect(await db.table(name).count()).toBe(0);
    },
  );

  it("discards a bootstrap transaction that resolves after an auth purge", async () => {
    const scope = { userId: "user", buster: "3:test" };
    await dbApi.readClientCacheRows();
    const db = await inspectDb();
    let release!: () => void;
    let markStarted!: () => void;
    const held = new Promise<void>((done) => {
      release = done;
    });
    const started = new Promise<void>((done) => {
      markStarted = done;
    });
    const locked = db.transaction("rw", db.table("checkpoint"), () => {
      markStarted();
      return Dexie.waitFor(held);
    });
    await started;
    const bootstrap = bootstrapApi.readClientBootstrap(scope);
    const purge = dbApi.clearAllClientCache();
    release();
    await Promise.all([locked, purge]);
    expect(await bootstrap).toBeNull();
    expect(await bootstrapApi.readClientBootstrap(scope)).toEqual({
      checkpoint: null,
      shellQueries: [],
      taskSlices: [],
    });
  });

  it("opens a fresh cache at version 5 with the six durable tables", async () => {
    expect(await dbApi.readClientCacheRows()).toEqual({
      checkpoint: undefined,
      kv: [],
      taskSlices: [],
    });
    const db = await inspectDb();
    expect(db.verno).toBe(5);
    expect(db.tables.map((table) => table.name).sort()).toEqual([
      "checkpoint",
      "commands",
      "kv",
      "taskEvents",
      "taskMeta",
      "taskSlices",
    ]);
    expect(db.table("commands").schema.primKey.name).toBe("commandId");
    expect(
      db
        .table("commands")
        .schema.indexes.map((index) => index.name)
        .sort(),
    ).toEqual(["createdAt", "projectId", "taskId", "userId"]);
    const row = entry({ authGeneration: generationApi.clientCacheGeneration() });
    expect(await dbApi.putClientCommand(row)).toBe(true);
    expect(await dbApi.readClientCommands(row.userId)).toEqual([row]);
  });

  it("keeps every row of a cache already installed at version 5", async () => {
    const installed = new Dexie(DB_NAME);
    installed.version(5).stores({
      kv: "key",
      taskEvents: "[taskId+eventId], taskId",
      taskMeta: "taskId, lastOpenedAt",
      checkpoint: "key",
      taskSlices: "[taskId+path], taskId, savedAt",
      commands: "commandId, userId, taskId, projectId, createdAt",
    });
    await installed.open();
    const command = entry({ authGeneration: 0 });
    const meta = {
      taskId: "task",
      lastOpenedAt: 123,
      verbosity: "concise",
      incarnation: "incarnation-1",
      filterVersion: dbApi.TRANSCRIPT_FILTER_VERSION,
      resumeAfter: "01KZZZZZZZZZZZZZZZZZZZZZZZ",
    };
    await installed.table("kv").put({ key: "rq-shell", value: "shell" });
    await installed.table("checkpoint").put({ key: "entity-store", value: "checkpoint" });
    await installed.table("taskSlices").put(detailRow());
    await installed.table("commands").put(command);
    await installed.table("taskEvents").put({ taskId: "task", eventId: "event", value: "event" });
    await installed.table("taskMeta").put(meta);
    installed.close();

    expect(await dbApi.readClientCacheRows()).toEqual({
      checkpoint: { key: "entity-store", value: "checkpoint" },
      kv: [{ key: "rq-shell", value: "shell" }],
      taskSlices: [expect.objectContaining({ taskId: "task", value: "detail" })],
    });
    expect(await dbApi.readClientCommands(command.userId)).toEqual([command]);
    expect(
      await dbApi.openJournalSnapshot("task", "concise", {
        visit: false,
        generation: generationApi.clientCacheGeneration(),
      }),
    ).toEqual({
      incarnation: meta.incarnation,
      resumeAfter: meta.resumeAfter,
      rows: [{ eventId: "event", value: "event" }],
    });
    const db = await inspectDb();
    expect(db.verno).toBe(5);
    expect(await db.table("taskMeta").get("task")).toEqual(meta);
  });

  it("fences a journal stamp queued behind a held transaction at purge", async () => {
    await dbApi.readClientCacheRows();
    const db = await inspectDb();
    let release!: () => void;
    let markStarted!: () => void;
    const held = new Promise<void>((done) => {
      release = done;
    });
    const started = new Promise<void>((done) => {
      markStarted = done;
    });
    const locked = db.transaction("rw", db.table("taskMeta"), () => {
      markStarted();
      return Dexie.waitFor(held);
    });
    await started;
    const stamp = dbApi.readWarmupCursor("task", "concise", generationApi.clientCacheGeneration());
    const purge = dbApi.clearAllClientCache();
    release();
    await Promise.all([locked, stamp, purge]);
    expect(await db.table("taskMeta").count()).toBe(0);
    expect(await db.table("taskEvents").count()).toBe(0);
  });

  it("re-stamps a mode change by dropping events and keeping the visit time", async () => {
    const generation = generationApi.clientCacheGeneration();
    await dbApi.readWarmupCursor("warm", "verbose", generation);
    await dbApi.openJournalSnapshot("seen", "verbose", { visit: true, generation });
    const seenScope = await openJournal("seen", "verbose");
    await dbApi.appendTaskEvents("seen", [{ eventId: "e1", value: "e1" }], seenScope);
    const db = await inspectDb();
    const seenAt = (await db.table("taskMeta").get("seen")) as { lastOpenedAt: number };
    expect(await db.table("taskMeta").get("warm")).toEqual({
      taskId: "warm",
      lastOpenedAt: 0,
      verbosity: "verbose",
      incarnation: expect.any(String) as string,
      filterVersion: dbApi.TRANSCRIPT_FILTER_VERSION,
    });

    await dbApi.readWarmupCursor("seen", "concise", generation);
    const restamped = (await db.table("taskMeta").get("seen")) as { incarnation: string };
    expect(restamped).toEqual({
      taskId: "seen",
      lastOpenedAt: seenAt.lastOpenedAt,
      verbosity: "concise",
      incarnation: expect.any(String) as string,
      filterVersion: dbApi.TRANSCRIPT_FILTER_VERSION,
    });
    expect(restamped.incarnation).not.toBe(seenScope.incarnation);
    expect(await journalRows("seen")).toEqual([]);
    // A writer scoped to the dropped journal is refused.
    await expect(
      dbApi.appendTaskEvents("seen", [{ eventId: "e2", value: "e2" }], seenScope),
    ).rejects.toBeInstanceOf(dbApi.JournalFencedError);
    expect(await journalRows("seen")).toEqual([]);
  });

  it("stamps a journal on a non-secure origin without crypto.randomUUID", async () => {
    vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
    try {
      const generation = generationApi.clientCacheGeneration();
      const snapshot = must(
        await dbApi.openJournalSnapshot("insecure", "concise", { visit: true, generation }),
        "snapshot",
      );
      expect(snapshot.incarnation).toMatch(/^[0-9a-f]{32}$/);
      await dbApi.appendTaskEvents("insecure", [{ eventId: "e1", value: "e1" }], {
        incarnation: snapshot.incarnation,
        generation,
      });
      const db = await inspectDb();
      expect(await db.table("taskEvents").where("taskId").equals("insecure").count()).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([undefined, 0, 1])(
    "re-stamps a concise journal with old filter version %s",
    async (filterVersion) => {
      const old = await openJournal("task");
      expect(
        await dbApi.commitTaskReplay("task", [{ eventId: "e1", value: "e1" }], {
          ...old,
          previous: null,
          next: "e1",
        }),
      ).toBe(true);
      const db = await inspectDb();
      await db.table("taskMeta").put({
        taskId: "task",
        verbosity: "concise",
        incarnation: old.incarnation,
        lastOpenedAt: 123,
        resumeAfter: "e1",
        ...(filterVersion === undefined ? {} : { filterVersion }),
      });
      const fresh = must(
        await dbApi.readWarmupCursor("task", "concise", old.generation),
        "fresh cursor",
      );
      expect(fresh.cursor).toBeNull();
      expect(fresh.incarnation).not.toBe(old.incarnation);
      expect(await journalRows("task")).toEqual([]);
      expect(await db.table("taskMeta").get("task")).toMatchObject({
        filterVersion: dbApi.TRANSCRIPT_FILTER_VERSION,
        lastOpenedAt: 123,
        verbosity: "concise",
      });
    },
  );

  it("replays past unbound feedback on a fresh visit and fences the legacy tab", async () => {
    const old = await openJournal("task", "verbose");
    const survey = {
      eventId: "e1",
      value: JSON.stringify({
        payload: {
          type: "FeedbackRequested",
          agentId: "7",
          question: "Rate?",
          options: '[{"key":"3","label":"Good"}]',
        },
      }),
    };
    expect(
      await dbApi.commitTaskReplay("task", [survey], {
        ...old,
        previous: null,
        next: "e2",
      }),
    ).toBe(true);
    const db = await inspectDb();
    await db.table("taskMeta").update("task", { filterVersion: 1 });
    const fresh = must(
      await dbApi.openJournalSnapshot("task", "verbose", {
        visit: true,
        generation: old.generation,
      }),
      "fresh visit",
    );
    expect(fresh.incarnation).not.toBe(old.incarnation);
    expect(fresh.resumeAfter).toBeNull();
    expect(fresh.rows).toEqual([]);
    await expect(dbApi.appendTaskEvents("task", [survey], old)).rejects.toBeInstanceOf(
      dbApi.JournalFencedError,
    );
  });

  it("re-stamps an unstamped row and returns rows and cursor from one transaction", async () => {
    const generation = generationApi.clientCacheGeneration();
    await dbApi.readClientCacheRows();
    await (await inspectDb()).table("taskMeta").put({ taskId: "task", lastOpenedAt: 5 });
    const first = must(
      await dbApi.openJournalSnapshot("task", "verbose", { visit: true, generation }),
      "first snapshot",
    );
    expect(first.resumeAfter).toBeNull();
    const scope = { incarnation: first.incarnation, generation };
    await dbApi.appendTaskEvents("task", [{ eventId: "e1", value: "e1" }], scope);
    expect(
      await dbApi.commitTaskReplay("task", [{ eventId: "e2", value: "e2" }], {
        ...scope,
        previous: null,
        next: "e2",
      }),
    ).toBe(true);
    // Another tab commits while this snapshot is queued: the snapshot sees
    // either none or all of it, never rows without their cursor.
    const racing = dbApi.openJournalSnapshot("task", "verbose", { visit: true, generation });
    const other = dbApi.commitTaskReplay("task", [{ eventId: "e3", value: "e3" }], {
      ...scope,
      previous: "e2",
      next: "e3",
    });
    const [snapshot] = await Promise.all([racing, other]);
    const seen = must(snapshot, "racing snapshot");
    expect(seen.incarnation).toBe(first.incarnation);
    expect(seen.rows.map((row) => row.eventId).at(-1)).toBe(seen.resumeAfter);
  });

  it("commits a replay only for the same incarnation, generation and previous cursor", async () => {
    const generation = generationApi.clientCacheGeneration();
    const scope = await openJournal("task");
    const rows = [{ eventId: "e1", value: "e1" }];
    // Another writer moved the cursor since this epoch read it.
    expect(
      await dbApi.commitTaskReplay("task", rows, { ...scope, previous: "e0", next: "e1" }),
    ).toBe(false);
    expect(await journalRows("task")).toEqual([]);
    expect(
      await dbApi.commitTaskReplay("task", rows, { ...scope, previous: null, next: "e5" }),
    ).toBe(true);
    // A certified cursor never moves down.
    expect(await dbApi.commitTaskReplay("task", [], { ...scope, previous: "e5", next: "e3" })).toBe(
      true,
    );
    expect(
      must(await dbApi.openJournalSnapshot("task", "concise", { visit: false, generation }), "s")
        .resumeAfter,
    ).toBe("e5");
    // A journal another tab cleared and recreated keeps neither rows nor cursor.
    await dbApi.clearAllTaskJournals();
    const fresh = await openJournal("task");
    expect(
      await dbApi.commitTaskReplay("task", rows, { ...scope, previous: null, next: "e9" }),
    ).toBe(false);
    expect(
      must(await dbApi.openJournalSnapshot("task", "concise", { visit: false, generation }), "s"),
    ).toEqual({ incarnation: fresh.incarnation, resumeAfter: null, rows: [] });
    // A stale generation commits nothing.
    generationApi.resetClientCacheGeneration();
    expect(
      await dbApi.commitTaskReplay("task", rows, { ...fresh, previous: null, next: "e9" }),
    ).toBe(false);
  });

  it("re-stamps a corrupt journal only while it is the incarnation the reader saw", async () => {
    const generation = generationApi.clientCacheGeneration();
    const scope = await openJournal("task");
    await dbApi.commitTaskReplay("task", [{ eventId: "e1", value: "corrupt" }], {
      ...scope,
      previous: null,
      next: "e1",
    });
    expect(
      await dbApi.resetJournalIncarnation("task", "someone-else", {
        verbosity: "concise",
        generation,
      }),
    ).toBeNull();
    const fresh = must(
      await dbApi.resetJournalIncarnation("task", scope.incarnation, {
        verbosity: "concise",
        generation,
      }),
      "fresh incarnation",
    );
    expect(await dbApi.openJournalSnapshot("task", "concise", { visit: true, generation })).toEqual(
      { incarnation: fresh, resumeAfter: null, rows: [] },
    );
    // The full replay's marker commit then lands on the fresh incarnation.
    expect(
      await dbApi.commitTaskReplay("task", [{ eventId: "e2", value: "e2" }], {
        incarnation: fresh,
        generation,
        previous: null,
        next: "e2",
      }),
    ).toBe(true);
  });

  it("marks a visit in the snapshot transaction and never on a warm-up read", async () => {
    const generation = generationApi.clientCacheGeneration();
    await dbApi.readWarmupCursor("task", "concise", generation);
    const db = await inspectDb();
    expect(await db.table("taskMeta").get("task")).toMatchObject({ lastOpenedAt: 0 });
    const scope = must(
      await dbApi.openJournalSnapshot("task", "concise", { visit: true, generation }),
      "snapshot",
    );
    const visited = (await db.table("taskMeta").get("task")) as {
      lastOpenedAt: number;
      incarnation: string;
      verbosity: string;
    };
    expect(visited.lastOpenedAt).toBeGreaterThan(0);
    expect(visited).toMatchObject({ incarnation: scope.incarnation, verbosity: "concise" });
    await dbApi.readWarmupCursor("task", "concise", generation);
    expect(await db.table("taskMeta").get("task")).toMatchObject({
      lastOpenedAt: visited.lastOpenedAt,
    });
  });

  it("appendWarmedTaskEvents aborts on a moved cursor, a replaced journal or a stale generation", async () => {
    const generation = generationApi.clientCacheGeneration();
    const rows = [{ eventId: "e2", value: "e2" }];
    const read = must(await dbApi.readWarmupCursor("task", "concise", generation), "cursor");
    expect(read.cursor).toBeNull();
    await dbApi.commitTaskReplay("task", [{ eventId: "e1", value: "e1" }], {
      incarnation: read.incarnation,
      generation,
      previous: null,
      next: "e1",
    });

    // The cursor moved between the read and the append.
    expect(
      await dbApi.appendWarmedTaskEvents("task", {
        cursor: null,
        incarnation: read.incarnation,
        horizon: "e2",
        rows,
        generation,
      }),
    ).toBe(false);
    // The journal was re-stamped (a toggle, prune or another tab).
    expect(
      await dbApi.appendWarmedTaskEvents("task", {
        cursor: "e1",
        incarnation: "other",
        horizon: "e2",
        rows,
        generation,
      }),
    ).toBe(false);
    expect(await journalRows("task")).toEqual([{ eventId: "e1", value: "e1" }]);

    // A response without a horizon keeps R.
    expect(
      await dbApi.appendWarmedTaskEvents("task", {
        cursor: "e1",
        incarnation: read.incarnation,
        horizon: null,
        rows,
        generation,
      }),
    ).toBe(true);
    expect(await dbApi.readWarmupCursor("task", "concise", generation)).toEqual({
      cursor: "e1",
      incarnation: read.incarnation,
    });
    // The header horizon advances R with the rows.
    expect(
      await dbApi.appendWarmedTaskEvents("task", {
        cursor: "e1",
        incarnation: read.incarnation,
        horizon: "e3",
        rows: [{ eventId: "e3", value: "e3" }],
        generation,
      }),
    ).toBe(true);
    expect((await journalRows("task")).map((row) => row.eventId)).toEqual(["e1", "e2", "e3"]);
    const db = await inspectDb();
    expect(await db.table("taskMeta").get("task")).toMatchObject({
      lastOpenedAt: 0,
      resumeAfter: "e3",
      warmedAt: expect.any(Number) as number,
    });

    await dbApi.clearAllClientCache();
    expect(await dbApi.readWarmupCursor("task", "concise", generation)).toBeUndefined();
    expect(
      await dbApi.appendWarmedTaskEvents("task", {
        cursor: "e3",
        incarnation: read.incarnation,
        horizon: null,
        rows,
        generation,
      }),
    ).toBe(false);
  });

  it("ranks both prunes by the later of lastOpenedAt and warmedAt", async () => {
    await dbApi.readClientCacheRows();
    const db = await inspectDb();
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    await db.table("taskMeta").bulkPut([
      // Visited 20 days ago, warmed today: kept.
      { taskId: "warmed", lastOpenedAt: now - 20 * day, verbosity: "concise", warmedAt: now },
      // Visited 20 days ago, never warmed: past the 14-day age.
      { taskId: "stale", lastOpenedAt: now - 20 * day, verbosity: "concise" },
      // Never visited, warmed 2 days ago.
      { taskId: "older", lastOpenedAt: 0, verbosity: "concise", warmedAt: now - 2 * day },
      { taskId: "visited", lastOpenedAt: now - day, verbosity: "concise" },
    ]);
    for (const taskId of ["warmed", "stale", "older", "visited"]) {
      await db.table("taskEvents").put({ taskId, eventId: "e", value: "e" });
      await db.table("taskSlices").put({ ...detailRow(), taskId });
    }

    const pending = entry({
      taskId: "stale",
      authGeneration: generationApi.clientCacheGeneration(),
    });
    await dbApi.putClientCommand(pending);
    await dbApi.pruneTaskSlices(2);
    expect(
      (await db.table("taskSlices").toArray()).map((row: { taskId: string }) => row.taskId).sort(),
    ).toEqual(["visited", "warmed"]);

    await dbApi.pruneOldTaskJournals({ maxTasks: 2 });
    expect(
      (await db.table("taskMeta").toArray()).map((row: { taskId: string }) => row.taskId).sort(),
    ).toEqual(["visited", "warmed"]);
    expect(
      (await db.table("taskEvents").toArray()).map((row: { taskId: string }) => row.taskId).sort(),
    ).toEqual(["visited", "warmed"]);
    expect(await dbApi.readClientCommands("user-1")).toEqual([pending]);
  });
});

describe("durable commands", () => {
  it("reads commands by user in creation order and conditionally updates existing rows", async () => {
    const generation = generationApi.clientCacheGeneration();
    const row = entry({ authGeneration: generation });
    await dbApi.putClientCommand({ ...row, createdAt: 2 });
    await dbApi.putClientCommand({ ...row, commandId: "earlier", createdAt: 1 });
    await dbApi.putClientCommand({ ...row, commandId: "other", userId: "other-user" });
    expect((await dbApi.readClientCommands(row.userId)).map((value) => value.commandId)).toEqual([
      "earlier",
      row.commandId,
    ]);
    expect(await dbApi.updateClientCommand({ ...row, state: "sending" })).toBe(true);
    expect(await dbApi.updateClientCommand({ ...row, userId: "other-user" })).toBe(false);
    await dbApi.deleteClientCommand(row.commandId, generation);
    expect(await dbApi.updateClientCommand({ ...row, state: "accepted" })).toBe(false);
    expect(await dbApi.readClientCommands(row.userId)).toHaveLength(1);
  });

  it("keeps only the signing-in user's commands when asked and clears the rest", async () => {
    const row = entry({ authGeneration: generationApi.clientCacheGeneration() });
    await dbApi.putClientCommand(row);
    await dbApi.putClientCommand({ ...row, commandId: "other", userId: "other-user" });
    await dbApi.writeClientTaskSlice(detailRow(), generationApi.clientCacheGeneration());
    await dbApi.clearAllClientCache({ keepCommandsForUserId: row.userId });
    expect(await dbApi.readClientCommands(row.userId)).toEqual([row]);
    expect(await dbApi.readClientCommands("other-user")).toEqual([]);
    const db = await inspectDb();
    expect(await db.table("taskSlices").count()).toBe(0);
  });

  it("clears every viewer's session flags and keeps other session storage", async () => {
    const items = new Map<string, string>();
    vi.stubGlobal("window", {
      sessionStorage: {
        get length() {
          return items.size;
        },
        key: (index: number) => [...items.keys()][index] ?? null,
        getItem: (key: string) => items.get(key) ?? null,
        setItem: (key: string, value: string) => {
          items.set(key, value);
        },
        removeItem: (key: string) => {
          items.delete(key);
        },
      },
    });
    try {
      const flags = await import("@/lib/session-flags");
      flags.writeSessionFlag("admin", "gitPatCreate:acct", true);
      flags.writeSessionFlag("other", "gitPatCreate:acct", true);
      items.set("unrelated", "kept");
      expect(flags.readSessionFlag("admin", "gitPatCreate:acct")).toBe(true);
      // Only presence is stored.
      expect([...items.values()]).toEqual(["1", "1", "kept"]);
      await dbApi.clearAllClientCache({ keepCommandsForUserId: "admin" });
      expect(flags.readSessionFlag("admin", "gitPatCreate:acct")).toBe(false);
      expect(flags.readSessionFlag("other", "gitPatCreate:acct")).toBe(false);
      expect([...items.keys()]).toEqual(["unrelated"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("fences stale command updates and deletes without removing the new user's command", async () => {
    const oldGeneration = generationApi.clientCacheGeneration();
    const row = entry({ authGeneration: oldGeneration });
    await dbApi.putClientCommand(row);
    await dbApi.clearAllClientCache();
    expect(await dbApi.putClientCommand(row)).toBe(false);
    expect(await dbApi.updateClientCommand(row)).toBe(false);
    const fresh = {
      ...row,
      userId: "next-user",
      authGeneration: generationApi.clientCacheGeneration(),
    };
    await dbApi.putClientCommand(fresh);
    await dbApi.deleteClientCommand(row.commandId, oldGeneration);
    expect(await dbApi.readClientCommands(fresh.userId)).toEqual([fresh]);
    expect(await dbApi.readClientCommands(row.userId)).toEqual([]);
  });
});
