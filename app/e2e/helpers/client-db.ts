import type { Page } from "@playwright/test";

/** Raw IndexedDB readers keep browser tests independent of the app bundle. */
const DB_NAME = "unc-client-cache";

/** Reads every row (as plain JSON-serializable values) from a client-cache
 *  object store. Returns `[]` if the database or store doesn't exist yet. */
export async function readClientCacheStore<T extends object>(
  page: Page,
  storeName: string,
): Promise<T[]> {
  return page.evaluate<T[], { dbName: string; store: string }>(
    ({ dbName, store }) =>
      new Promise<T[]>((resolve) => {
        const openReq = indexedDB.open(dbName);
        openReq.onerror = () => {
          resolve([]);
        };
        openReq.onsuccess = () => {
          const db = openReq.result;
          if (!db.objectStoreNames.contains(store)) {
            db.close();
            resolve([]);
            return;
          }
          const tx = db.transaction(store, "readonly");
          const getAllReq = tx.objectStore(store).getAll();
          getAllReq.onsuccess = () => {
            db.close();
            resolve(getAllReq.result as T[]);
          };
          getAllReq.onerror = () => {
            db.close();
            resolve([]);
          };
        };
      }),
    { dbName: DB_NAME, store: storeName },
  );
}

export interface KvRow {
  key: string;
  value: string;
}

export interface TaskEventRow {
  taskId: string;
  eventId: string;
  value: string;
}

export async function readKvRows(page: Page): Promise<KvRow[]> {
  return readClientCacheStore<KvRow>(page, "kv");
}

export async function readTaskEventRows(page: Page): Promise<TaskEventRow[]> {
  return readClientCacheStore<TaskEventRow>(page, "taskEvents");
}

/** The per-query IndexedDB persister must never write the legacy whole-cache localStorage key. */
export const LEGACY_RQ_CACHE_LOCALSTORAGE_KEY = "unc-rq-cache";

export async function readLocalStorageKeys(page: Page): Promise<string[]> {
  return page.evaluate(() => Object.keys(window.localStorage));
}

export interface CheckpointRow {
  key: string;
  value: string;
}
export interface TaskSliceRow {
  taskId: string;
  path: string;
  value: string;
  viewVersion: number;
  userId: string;
  buster: string;
}
export async function readCheckpointRows(page: Page): Promise<CheckpointRow[]> {
  return readClientCacheStore<CheckpointRow>(page, "checkpoint");
}
export async function readTaskSliceRows(page: Page): Promise<TaskSliceRow[]> {
  return readClientCacheStore<TaskSliceRow>(page, "taskSlices");
}

/** Puts rows into a client-cache object store (inline keys), replacing same-key rows. */
export async function writeClientCacheRows(
  page: Page,
  storeName: string,
  rows: readonly object[],
): Promise<void> {
  await page.evaluate(
    ({ dbName, store, values }: { dbName: string; store: string; values: readonly object[] }) =>
      new Promise<void>((resolve, reject) => {
        const openReq = indexedDB.open(dbName);
        openReq.onerror = () => {
          reject(new Error(`cannot open ${dbName}`));
        };
        openReq.onsuccess = () => {
          const db = openReq.result;
          const tx = db.transaction(store, "readwrite");
          for (const value of values) tx.objectStore(store).put(value);
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => {
            db.close();
            reject(new Error(`cannot write ${store}`));
          };
        };
      }),
    { dbName: DB_NAME, store: storeName, values: rows },
  );
}
