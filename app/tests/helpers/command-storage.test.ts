import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { createContext, runInContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setCommandStorageWriteBlock } from "../../e2e/helpers/client-storage-block";
import {
  seedLegacyAcceptedCommandInBrowser,
  type LegacyAcceptedCommandRow,
} from "../../e2e/helpers/legacy-command";

const opened: IDBDatabase[] = [];

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory());
});

afterEach(() => {
  setCommandStorageWriteBlock(false);
  for (const db of opened.splice(0)) db.close();
  vi.unstubAllGlobals();
});

function openDatabase(name = "unc-client-cache", stores = ["commands", "kv"]) {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => {
      for (const store of stores) request.result.createObjectStore(store, { keyPath: "commandId" });
    };
    request.onerror = () => {
      reject(request.error ?? new Error("Database open failed"));
    };
    request.onsuccess = () => {
      opened.push(request.result);
      resolve(request.result);
    };
  });
}

function write(db: IDBDatabase, store: string, method: "put" | "add", commandId: string) {
  return new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(store, "readwrite");
    transaction.oncomplete = () => {
      resolve();
    };
    transaction.onabort = () => {
      reject(transaction.error ?? new Error("Write aborted"));
    };
    try {
      transaction.objectStore(store)[method]({ commandId });
    } catch (error) {
      transaction.abort();
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

function read(db: IDBDatabase, commandId: string) {
  return new Promise<LegacyAcceptedCommandRow | undefined>((resolve, reject) => {
    const request = db.transaction("commands", "readonly").objectStore("commands").get(commandId);
    request.onsuccess = () => {
      resolve(request.result as LegacyAcceptedCommandRow | undefined);
    };
    request.onerror = () => {
      reject(request.error ?? new Error("Read failed"));
    };
  });
}

function legacyRow(): LegacyAcceptedCommandRow {
  return {
    commandId: "legacy-command",
    userId: "user-1",
    authGeneration: 1,
    kind: "approvePlan",
    taskId: "task-1",
    projectId: "project-1",
    queueKey: "task:task-1",
    ownerRef: "plan-1",
    payload: { planId: "plan-1", commandId: "legacy-command" },
    requestHash: "hash-1",
    createdAt: 1,
    state: "accepted",
    attempts: 1,
    hadUnknownAttempt: true,
    outcome: {
      commandId: "legacy-command",
      kind: "approvePlan",
      replayed: false,
      committedVersion: 5,
      eventId: "legacy-event",
      state: "accepted",
    },
    error: null,
    surface: "plan",
    label: "Plan approved",
  };
}

describe("command storage write block", () => {
  it.each(["put", "add"] as const)("refuses %s while keeping readonly access", async (method) => {
    const db = await openDatabase();
    await seedLegacyAcceptedCommandInBrowser(JSON.stringify(legacyRow()));
    setCommandStorageWriteBlock(true);

    await expect(write(db, "commands", method, "blocked-command")).rejects.toMatchObject({
      name: "QuotaExceededError",
    });
    expect(await read(db, "legacy-command")).toEqual(legacyRow());
    expect(await read(db, "blocked-command")).toBeUndefined();
  });

  it.each(["put", "add"] as const)(
    "allows %s to another store and another database",
    async (method) => {
      const cache = await openDatabase();
      const other = await openDatabase("other-client-cache");
      setCommandStorageWriteBlock(true);

      await expect(write(cache, "kv", method, "query-cache")).resolves.toBeUndefined();
      await expect(write(other, "commands", method, "other-command")).resolves.toBeUndefined();
    },
  );

  it("restores the exact original methods after repeated installation and restoration", async () => {
    const db = await openDatabase();
    // This test compares method identity without invoking an extracted method.
    // oxlint-disable-next-line typescript/unbound-method
    const originalPut = IDBObjectStore.prototype.put;
    // oxlint-disable-next-line typescript/unbound-method
    const originalAdd = IDBObjectStore.prototype.add;
    setCommandStorageWriteBlock(true);
    setCommandStorageWriteBlock(true);
    setCommandStorageWriteBlock(false);
    setCommandStorageWriteBlock(false);

    // oxlint-disable-next-line typescript/unbound-method
    expect(IDBObjectStore.prototype.put).toBe(originalPut);
    // oxlint-disable-next-line typescript/unbound-method
    expect(IDBObjectStore.prototype.add).toBe(originalAdd);
    await expect(write(db, "commands", "put", "restored-put")).resolves.toBeUndefined();
    await expect(write(db, "commands", "add", "restored-add")).resolves.toBeUndefined();
  });

  it("runs serialized without module variables", async () => {
    const db = await openDatabase();
    const browser = createContext({ IDBObjectStore, DOMException });
    const source = `(${setCommandStorageWriteBlock.toString()})`;
    try {
      runInContext(`${source}(true)`, browser);
      await expect(write(db, "commands", "put", "blocked-command")).rejects.toMatchObject({
        name: "QuotaExceededError",
      });
    } finally {
      runInContext(`${source}(false)`, browser);
    }
    await expect(write(db, "commands", "put", "restored-command")).resolves.toBeUndefined();
  });
});

describe("legacy accepted command fixture", () => {
  it("commits an accepted row and strips settleBy from a current outcome", async () => {
    const db = await openDatabase();
    const row = legacyRow();
    const currentOutcome = { ...row.outcome, settleBy: "transcript" };
    await seedLegacyAcceptedCommandInBrowser(JSON.stringify({ ...row, outcome: currentOutcome }));

    expect(await read(db, row.commandId)).toEqual(row);
    expect(row.outcome).not.toHaveProperty("settleBy");
    expect(currentOutcome).toHaveProperty("settleBy", "transcript");
  });

  it("refuses an unhydrated database without creating a schema", async () => {
    await expect(seedLegacyAcceptedCommandInBrowser(JSON.stringify(legacyRow()))).rejects.toThrow(
      "Hydrate",
    );
    expect(await indexedDB.databases()).toEqual([]);
  });

  it("seeds from a serialized browser function without module variables", async () => {
    const db = await openDatabase();
    const row = legacyRow();
    const browser = createContext({ indexedDB, row: JSON.stringify(row) });
    const seeded: Promise<void> = runInContext(
      `(${seedLegacyAcceptedCommandInBrowser.toString()})(row)`,
      browser,
    ) as Promise<void>;
    await seeded;
    expect(await read(db, row.commandId)).toEqual(row);
  });

  it("refuses a database without the commands store", async () => {
    await openDatabase("unc-client-cache", ["kv"]);
    await expect(seedLegacyAcceptedCommandInBrowser(JSON.stringify(legacyRow()))).rejects.toThrow(
      "commands store",
    );
  });

  it("reports a blocked write and leaves no command behind", async () => {
    const db = await openDatabase();
    setCommandStorageWriteBlock(true);
    await expect(
      seedLegacyAcceptedCommandInBrowser(JSON.stringify(legacyRow())),
    ).rejects.toMatchObject({
      name: "QuotaExceededError",
    });
    expect(await read(db, "legacy-command")).toBeUndefined();
  });
});
