import Dexie, { type Table } from "dexie";
import { clearSessionFlags } from "@/lib/session-flags";
import type { CommandRow } from "@/lib/command-contract";
import {
  clientCacheGeneration,
  isClientCacheGeneration,
  resetClientCacheGeneration,
} from "@/lib/client-cache/generation";

/** Signed-in navigation, normalized checkpoints, task slices and event journals.
 * Every export no-ops when IndexedDB is unavailable. */

const DB_NAME = "unc-client-cache";

export interface KvRow {
  key: string;
  value: string;
}

/** One journal row per event; `value` is the superjson-serialized event
 * string (never the deserialized object — see `readTaskEvents`). */
interface TaskEventRow {
  taskId: string;
  eventId: string;
  value: string;
}

/** The verbosity a journal was recorded under. Stored rows are rows OF THE
 *  STREAM THE SERVER WOULD SEND, and the server filters by verbosity — so the
 *  mode is part of the journal's identity, not a rendering detail layered on
 *  top of it. */
export type JournalVerbosity = "verbose" | "concise";

interface TaskMetaRow {
  taskId: string;
  lastOpenedAt: number;
  /** Absent on a row no journal stamp has written; reading it restamps the
   *  journal (see `restampJournal`). */
  verbosity?: JournalVerbosity;
  /** When background warm-up last appended to this journal. Not indexed:
   *  retention reads it in memory alongside `lastOpenedAt`. */
  warmedAt?: number;
  /** Random id stamped whenever the journal is created or re-stamped. Every
   *  write names the incarnation it read, so a journal dropped and recreated
   *  by another tab in between never takes a stale writer's rows or cursor. */
  incarnation?: string;
  /** The transcript filter and wire projection covered by this cursor. */
  filterVersion?: number;
  /** Certified resume cursor R: every server row with an id at or below it is
   *  stored here. Absent means resume with a full replay. Set only from a
   *  replay marker's or warm-up response's horizon, never from received ids:
   *  ids are not commit-ordered, so a newer id can arrive before an older
   *  one commits. */
  resumeAfter?: string;
}

/** A write was refused because the journal it was scoped to is gone. */
export class JournalFencedError extends Error {
  override readonly name = "JournalFencedError";
}

/**
 * `crypto.randomUUID` exists only in secure contexts; a self-hosted install on a
 * plain-HTTP LAN origin still has IndexedDB, so fall back to a random id.
 */
function randomClientId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function newIncarnation(): string {
  return randomClientId();
}

/**
 * Bump when a journal needs rows or fields its certified prefix can lack.
 * Visits and warm-up must both replay from scratch on a version mismatch.
 *
 * 1: routed integration inputs are visible in concise chat.
 * 2: feedback carries the requesting execution. An unbound survey below the
 * cursor cannot be recovered from a repaint or safely bound to a new session.
 * 3: cross-task question and answer rows, and horizons certified only when the
 * server applied every requested wire capability.
 */
export const TRANSCRIPT_FILTER_VERSION = 3;

type StampedMeta = TaskMetaRow & {
  incarnation: string;
  verbosity: JournalVerbosity;
  filterVersion: number;
};

function isStamped(
  meta: TaskMetaRow | undefined,
  verbosity: JournalVerbosity,
): meta is StampedMeta {
  return (
    meta?.verbosity === verbosity &&
    meta.filterVersion === TRANSCRIPT_FILTER_VERSION &&
    typeof meta.incarnation === "string"
  );
}

/** Retention clock for both prunes: the later of a visit and a warm-up. */
function retainedAt(row: TaskMetaRow): number {
  return Math.max(row.lastOpenedAt, row.warmedAt ?? 0);
}

export interface ClientCheckpointRow {
  key: string;
  value: string;
}

export interface PersistedTaskSliceRow {
  taskId: string;
  path: string;
  inputHash: string;
  value: string;
  viewVersion: number;
  savedAt: number;
  buster: string;
  userId: string;
}

export interface ClientCacheRows {
  kv: KvRow[];
  checkpoint: ClientCheckpointRow | undefined;
  taskSlices: PersistedTaskSliceRow[];
}

class ClientCacheDb extends Dexie {
  commands!: Table<CommandRow, string>;
  kv!: Table<KvRow, string>;
  taskEvents!: Table<TaskEventRow, [string, string]>;
  taskMeta!: Table<TaskMetaRow, string>;
  checkpoint!: Table<ClientCheckpointRow, string>;
  taskSlices!: Table<PersistedTaskSliceRow, [string, string]>;

  constructor() {
    super(DB_NAME);
    // The schema browsers already hold at version 5. A store or index change
    // needs a higher version number.
    this.version(5).stores({
      kv: "key",
      taskEvents: "[taskId+eventId], taskId",
      taskMeta: "taskId, lastOpenedAt",
      checkpoint: "key",
      taskSlices: "[taskId+path], taskId, savedAt",
      commands: "commandId, userId, taskId, projectId, createdAt",
    });
  }
}

const hasIndexedDb = typeof indexedDB !== "undefined";

let dbInstance: ClientCacheDb | null = null;

/** Lazily creates the Dexie instance; returns `null` under SSR / when
 * IndexedDB is unavailable so every caller can no-op uniformly. */
function getDb(): ClientCacheDb | null {
  if (!hasIndexedDb) return null;
  dbInstance ??= new ClientCacheDb();
  return dbInstance;
}

/** Whether task journals persist at all (false under SSR or without IndexedDB). */
export function journalPersistenceAvailable(): boolean {
  return hasIndexedDb;
}

// Whole-task eviction thresholds for `pruneOldTaskJournals`'s defaults.
const DEFAULT_MAX_TASKS = 50;
const DEFAULT_MAX_AGE_DAYS = 14;
// Tighter cap used when pruning is triggered by a live quota error (see
// `idbKvStorage.setItem`) — the default 50-task ceiling may not evict
// anything if fewer than 50 tasks are journaled, which would make the retry
// fail again. Dropping to the 10 most-recently-opened tasks guarantees real
// space is freed regardless of `maxAgeDays`.
const QUOTA_RECOVERY_MAX_TASKS = 10;

export interface PruneTaskJournalsOptions {
  /** Keep at most this many tasks (by most-recent `retainedAt`); older
   * tasks beyond this count are evicted entirely. Default 50. */
  maxTasks?: number;
  /** Evict any task whose `retainedAt` is older than this many days,
   * regardless of `maxTasks`. Default 14. */
  maxAgeDays?: number;
}

/**
 * Whole-task LRU eviction driven by `retainedAt` (the later of
 * `taskMeta.lastOpenedAt` and `taskMeta.warmedAt`). For every task
 * selected for eviction, deletes ALL of its `taskEvents` rows plus its
 * `taskMeta` row (and with it the resume cursor) — never a subset. A
 * within-task hole under a kept cursor would be skipped by every resume.
 */
export async function pruneOldTaskJournals(
  options: PruneTaskJournalsOptions = {},
  generation = clientCacheGeneration(),
): Promise<void> {
  const db = getDb();
  if (!db) return;
  await pruneTaskSlices(DEFAULT_MAX_TASKS, generation);
  const maxTasks = options.maxTasks ?? DEFAULT_MAX_TASKS;
  const maxAgeDays = options.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS;
  const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;

  // Least recently used first.
  const allMeta = (await db.taskMeta.toArray()).sort((a, b) => retainedAt(a) - retainedAt(b));
  const evictTaskIds = new Set<string>();
  for (const meta of allMeta) {
    if (retainedAt(meta) < cutoff) evictTaskIds.add(meta.taskId);
  }
  const excessCount = Math.max(0, allMeta.length - maxTasks);
  for (let i = 0; i < excessCount; i++) {
    const meta = allMeta[i];
    if (meta) evictTaskIds.add(meta.taskId);
  }
  if (evictTaskIds.size === 0) return;

  await db.transaction("rw", db.taskEvents, db.taskMeta, async () => {
    if (!isClientCacheGeneration(generation)) return;
    for (const taskId of evictTaskIds) {
      await db.taskEvents.where("taskId").equals(taskId).delete();
      await db.taskMeta.delete(taskId);
    }
  });
}

/**
 * AsyncStorage-shaped adapter over the `kv` table — a drop-in `storage` for
 * `createAsyncStoragePersister` (Step 2). Writes are quota-safe: on
 * `QuotaExceededError`, evicts old task journals and retries the write once;
 * a second failure propagates.
 */
export const idbKvStorage = {
  async getItem(key: string): Promise<string | null> {
    const db = getDb();
    if (!db) return null;
    const row = await db.kv.get(key);
    return row?.value ?? null;
  },
  async setItem(key: string, value: string): Promise<void> {
    const db = getDb();
    if (!db) return;
    try {
      await db.kv.put({ key, value });
    } catch (err) {
      if (err instanceof DOMException && err.name === "QuotaExceededError") {
        await pruneOldTaskJournals({ maxTasks: QUOTA_RECOVERY_MAX_TASKS });
        await db.kv.put({ key, value });
        return;
      }
      throw err;
    }
  },
  async removeItem(key: string): Promise<void> {
    const db = getDb();
    if (!db) return;
    await db.kv.delete(key);
  },
  async entries(): Promise<[string, string][]> {
    const db = getDb();
    if (!db) return [];
    return (await db.kv.toArray()).map((row) => [row.key, row.value]);
  },
};

const TASK_CARD_CURSOR_PREFIX = "task-card-cursor-v2:";
export const TASK_CARD_CACHE_INSTANCE_SESSION_KEY = "unc-task-card-cache-instance";
const TASK_CARD_CURSOR_MAX_AGE_MS = 1000 * 60 * 60 * 24 * 7;

interface TaskCardCursorRecord {
  cursor: number;
  touchedAt: number;
}

let fallbackTaskCardCacheInstanceId: string | null = null;

function newTaskCardCacheInstanceId(): string {
  return randomClientId();
}

/**
 * Identity for this document's React Query cache. Chromium copies
 * `sessionStorage` when a tab is duplicated or opened with an opener, so a
 * stored value cannot be trusted as a browsing-context identity. Generate a
 * fresh value for every document and overwrite the diagnostic session key.
 * Reloads replay from zero, which costs reads but cannot skip a card page.
 */
export function taskCardCacheInstanceId(): string {
  if (fallbackTaskCardCacheInstanceId !== null) return fallbackTaskCardCacheInstanceId;

  const created = newTaskCardCacheInstanceId();
  fallbackTaskCardCacheInstanceId = created;
  if (typeof sessionStorage !== "undefined") {
    try {
      sessionStorage.setItem(TASK_CARD_CACHE_INSTANCE_SESSION_KEY, created);
    } catch {
      // The module-local fallback remains stable for this cache instance.
    }
  }
  return created;
}

function taskCardCursorKey(cacheInstanceId: string, projectId: string): string {
  return `${TASK_CARD_CURSOR_PREFIX}${cacheInstanceId}:${projectId}`;
}

function parseCursorRecord(raw: string | undefined): TaskCardCursorRecord | null {
  if (raw === undefined) return null;
  try {
    const value = JSON.parse(raw) as Partial<TaskCardCursorRecord> | null;
    if (
      value !== null &&
      Number.isSafeInteger(value.cursor) &&
      (value.cursor ?? -1) >= 0 &&
      Number.isFinite(value.touchedAt) &&
      (value.touchedAt ?? -1) >= 0
    ) {
      return value as TaskCardCursorRecord;
    }
  } catch {
    // Corrupt cursors restart from zero rather than skipping changes.
  }
  return null;
}

async function pruneTaskCardCursors(db: ClientCacheDb, now: number): Promise<void> {
  const rows = await db.kv.where("key").startsWith(TASK_CARD_CURSOR_PREFIX).toArray();
  const staleKeys = rows.flatMap((row) => {
    const record = parseCursorRecord(row.value);
    return record === null || record.touchedAt < now - TASK_CARD_CURSOR_MAX_AGE_MS ? [row.key] : [];
  });
  if (staleKeys.length > 0) await db.kv.bulkDelete(staleKeys);
}

/** Read the last reconnect page applied to this tab's cached list variants. */
export async function readTaskCardCursor(
  cacheInstanceId: string,
  projectId: string,
): Promise<number> {
  const db = getDb();
  if (!db) return 0;
  const key = taskCardCursorKey(cacheInstanceId, projectId);
  return db.transaction("rw", db.kv, async () => {
    const now = Date.now();
    await pruneTaskCardCursors(db, now);

    const current = parseCursorRecord((await db.kv.get(key))?.value);
    if (current !== null) {
      await db.kv.put({ key, value: JSON.stringify({ ...current, touchedAt: now }) });
      return current.cursor;
    }

    return 0;
  });
}

/**
 * Persist a cursor only after its page reached this tab's cache. The
 * read/maximum/write transaction prevents overlapping reconnects in the same
 * tab from moving its durable watermark backwards.
 */
export async function writeTaskCardCursor(
  cacheInstanceId: string,
  projectId: string,
  cursor: number,
): Promise<void> {
  const generation = clientCacheGeneration();
  const key = taskCardCursorKey(cacheInstanceId, projectId);
  const db = getDb();
  if (!db) return;
  await db.transaction("rw", db.kv, async () => {
    if (!isClientCacheGeneration(generation)) return;
    const now = Date.now();
    const current = parseCursorRecord((await db.kv.get(key))?.value)?.cursor ?? 0;
    await db.kv.put({
      key,
      value: JSON.stringify({ cursor: Math.max(current, cursor), touchedAt: now }),
    });
  });
}

/**
 * Purges every durable table and the viewer's session flags, and fences
 * pending bootstrap and writer work. `keepCommandsForUserId` keeps that user's
 * durable command rows, for a sign-in after an expired session: the outbox
 * resends them under the same command id once the signed-in tree mounts. Every
 * other user's rows still go.
 */
export async function clearAllClientCache(
  options: { keepCommandsForUserId?: string } = {},
): Promise<void> {
  // Flags first: the generation reset notifies mounted subscribers
  // synchronously, and a read during that must find nothing to restore.
  clearSessionFlags();
  resetClientCacheGeneration();
  const db = getDb();
  if (!db) return;
  const keep = options.keepCommandsForUserId;
  await db.transaction(
    "rw",
    [db.kv, db.taskEvents, db.taskMeta, db.checkpoint, db.taskSlices, db.commands],
    async () => {
      await Promise.all([
        db.kv.clear(),
        db.taskEvents.clear(),
        db.taskMeta.clear(),
        db.checkpoint.clear(),
        db.taskSlices.clear(),
        keep === undefined
          ? db.commands.clear()
          : db.commands.where("userId").notEqual(keep).delete(),
      ]);
    },
  );
}

/** One transaction for the signed-in bootstrap; journals load per task mount. */
export async function readClientCacheRows(): Promise<ClientCacheRows | null> {
  const db = getDb();
  if (!db) return null;
  return db.transaction("r", db.kv, db.checkpoint, db.taskSlices, async () => {
    const [kv, checkpoint, taskSlices] = await Promise.all([
      db.kv.where("key").startsWith("rq-").toArray(),
      db.checkpoint.get("entity-store"),
      db.taskSlices.toArray(),
    ]);
    return { kv, checkpoint, taskSlices };
  });
}

/** Keeps detail slices only for the `maxTasks` tasks with the newest
 *  `retainedAt`; tasks without a `taskMeta` row lose theirs. */
export async function pruneTaskSlices(
  maxTasks = DEFAULT_MAX_TASKS,
  generation = clientCacheGeneration(),
): Promise<void> {
  const db = getDb();
  if (!db) return;
  await db.transaction("rw", db.taskMeta, db.taskSlices, async () => {
    if (!isClientCacheGeneration(generation)) return;
    const used = (await db.taskMeta.toArray()).sort((a, b) => retainedAt(b) - retainedAt(a));
    const keep = new Set(used.slice(0, maxTasks).map((row) => row.taskId));
    await db.taskSlices.filter((row) => !keep.has(row.taskId)).delete();
  });
}

async function retryCacheWrite(write: () => Promise<void>, generation: number): Promise<void> {
  try {
    await write();
  } catch (error) {
    if (!(error instanceof DOMException) || error.name !== "QuotaExceededError") throw error;
    if (!isClientCacheGeneration(generation)) return;
    await pruneTaskSlices(5, generation);
    if (!isClientCacheGeneration(generation)) return;
    await pruneOldTaskJournals({ maxTasks: QUOTA_RECOVERY_MAX_TASKS }, generation);
    if (isClientCacheGeneration(generation)) await write();
  }
}

export async function writeClientCheckpoint(value: string, generation: number): Promise<void> {
  const db = getDb();
  if (!db) return;
  await retryCacheWrite(
    () =>
      db.transaction("rw", db.checkpoint, async () => {
        if (isClientCacheGeneration(generation))
          await db.checkpoint.put({ key: "entity-store", value });
      }),
    generation,
  );
}

export async function writeClientTaskSlice(
  row: PersistedTaskSliceRow,
  generation: number,
): Promise<void> {
  const db = getDb();
  if (!db) return;
  await retryCacheWrite(
    () =>
      db.transaction("rw", db.taskSlices, async () => {
        if (isClientCacheGeneration(generation)) await db.taskSlices.put(row);
      }),
    generation,
  );
}

export async function writeClientShellQuery(row: KvRow, generation: number): Promise<void> {
  const db = getDb();
  if (!db) return;
  await retryCacheWrite(
    () =>
      db.transaction("rw", db.kv, async () => {
        if (isClientCacheGeneration(generation)) await db.kv.put(row);
      }),
    generation,
  );
}

export async function removeClientCacheRows(
  rows: { kv?: string[]; taskSlices?: [string, string][]; checkpoint?: boolean },
  generation: number,
): Promise<void> {
  const db = getDb();
  if (!db) return;
  await db.transaction("rw", db.kv, db.checkpoint, db.taskSlices, async () => {
    if (!isClientCacheGeneration(generation)) return;
    if (rows.kv?.length) await db.kv.bulkDelete(rows.kv);
    if (rows.taskSlices?.length) await db.taskSlices.bulkDelete(rows.taskSlices);
    if (rows.checkpoint) await db.checkpoint.delete("entity-store");
  });
}

export interface TaskEventInput {
  eventId: string;
  /** Superjson-serialized event string — see `readTaskEvents`. */
  value: string;
}

export interface JournalWriteScope {
  incarnation: string;
  generation: number;
}

/**
 * Batch-appends event rows for `taskId` in a single transaction, only into the
 * journal incarnation the caller read. Rejects with `JournalFencedError` when
 * the journal was dropped or re-stamped, or `generation` is stale, so the
 * caller's replay epoch can refuse to advance its cursor.
 */
export async function appendTaskEvents(
  taskId: string,
  rows: TaskEventInput[],
  { incarnation, generation }: JournalWriteScope,
): Promise<void> {
  const db = getDb();
  if (!db) return;
  await db.transaction("rw", db.taskEvents, db.taskMeta, async () => {
    if (!isClientCacheGeneration(generation)) throw new JournalFencedError("stale generation");
    const meta = await db.taskMeta.get(taskId);
    if (meta?.incarnation !== incarnation) throw new JournalFencedError("journal replaced");
    if (rows.length > 0)
      await db.taskEvents.bulkPut(
        rows.map((row) => ({ taskId, eventId: row.eventId, value: row.value })),
      );
  });
}

/**
 * The replay marker's flush: appends `rows` and advances the resume cursor to
 * `next` in one transaction. Applies only while the journal is the same
 * incarnation, `generation` is current and the stored cursor is still
 * `previous` (another tab may have moved it). The cursor never moves down: a
 * certified cursor stays valid for good. Returns whether it applied.
 */
export async function commitTaskReplay(
  taskId: string,
  rows: TaskEventInput[],
  {
    incarnation,
    generation,
    previous,
    next,
  }: JournalWriteScope & { previous: string | null; next: string },
): Promise<boolean> {
  const db = getDb();
  if (!db) return false;
  return db.transaction("rw", db.taskEvents, db.taskMeta, async () => {
    if (!isClientCacheGeneration(generation)) return false;
    const meta = await db.taskMeta.get(taskId);
    if (meta?.incarnation !== incarnation || (meta.resumeAfter ?? null) !== previous) return false;
    if (rows.length > 0)
      await db.taskEvents.bulkPut(
        rows.map((row) => ({ taskId, eventId: row.eventId, value: row.value })),
      );
    await db.taskMeta.put({
      ...meta,
      resumeAfter: previous !== null && previous > next ? previous : next,
    });
    return true;
  });
}

export interface StoredTaskEventRow {
  eventId: string;
  /** Raw superjson-serialized string, as stored — NOT deserialized. This
   * module has no dependency on the event wire shape (`ui-event-wire.ts`);
   * Step 3's consumer calls `superjson.parse` into whatever type it needs. */
  value: string;
}

/** Returns `taskId`'s stored event rows, ascending by `eventId` (ULID order
 * = chronological). See `StoredTaskEventRow` for why `value` is raw. */
export async function readTaskEvents(taskId: string): Promise<StoredTaskEventRow[]> {
  const db = getDb();
  if (!db) return [];
  const rows = await db.taskEvents.where("taskId").equals(taskId).sortBy("eventId");
  return rows.map((row) => ({ eventId: row.eventId, value: row.value }));
}

/** Deletes stored events for `taskId` with `eventId <= floorId`
 * (lexicographic ULID compare), e.g. after a re-fetched resume makes the
 * locally-stored prefix redundant. */
export async function dropTaskBelowFloor(taskId: string, floorId: string): Promise<void> {
  const db = getDb();
  if (!db) return;
  await db.taskEvents
    .where("[taskId+eventId]")
    .between([taskId, Dexie.minKey], [taskId, floorId], true, true)
    .delete();
}

/**
 * Drops the journal's rows and stamps a fresh incarnation with no cursor under
 * `verbosity`. Call inside a rw transaction over both tables. `lastOpenedAt`
 * survives; a new row gets `Date.now()` for a visit and 0 for background
 * warm-up, which must never count as one.
 */
async function restampJournal(
  db: ClientCacheDb,
  taskId: string,
  verbosity: JournalVerbosity,
  existing: TaskMetaRow | undefined,
  visit: boolean,
): Promise<StampedMeta> {
  await db.taskEvents.where("taskId").equals(taskId).delete();
  const meta: StampedMeta = {
    taskId,
    lastOpenedAt: existing?.lastOpenedAt ?? (visit ? Date.now() : 0),
    verbosity,
    filterVersion: TRANSCRIPT_FILTER_VERSION,
    incarnation: newIncarnation(),
    ...(existing?.warmedAt !== undefined ? { warmedAt: existing.warmedAt } : {}),
  };
  await db.taskMeta.put(meta);
  return meta;
}

export interface JournalSnapshot {
  incarnation: string;
  /** Certified resume cursor R, or null for a full replay. */
  resumeAfter: string | null;
  /** Stored rows ascending by id; `value` is raw superjson. */
  rows: StoredTaskEventRow[];
}

/**
 * The visit-start read: validates the STORED stamp (verbosity, incarnation)
 * and re-stamps a journal that fails it, then returns rows and cursor from that
 * same transaction, so the rendered history and the resume cursor always
 * describe one journal state. A visit also refreshes
 * `lastOpenedAt`. Undefined without IndexedDB or once `generation` is stale.
 */
export async function openJournalSnapshot(
  taskId: string,
  verbosity: JournalVerbosity,
  { visit, generation }: { visit: boolean; generation: number },
): Promise<JournalSnapshot | undefined> {
  const db = getDb();
  if (!db) return undefined;
  return db.transaction("rw", db.taskEvents, db.taskMeta, async () => {
    if (!isClientCacheGeneration(generation)) return undefined;
    const existing = await db.taskMeta.get(taskId);
    const meta = isStamped(existing, verbosity)
      ? existing
      : await restampJournal(db, taskId, verbosity, existing, visit);
    // A visit is the LRU mark `pruneOldTaskJournals` evicts by.
    if (visit) await db.taskMeta.put({ ...meta, lastOpenedAt: Date.now() });
    const rows = await db.taskEvents.where("taskId").equals(taskId).sortBy("eventId");
    return {
      incarnation: meta.incarnation,
      resumeAfter: meta.resumeAfter ?? null,
      rows: rows.map((row) => ({ eventId: row.eventId, value: row.value })),
    };
  });
}

/**
 * Re-stamps a journal whose stored rows failed to parse, if it is still
 * `expectedIncarnation`. Returns the new incarnation, or null when another
 * writer replaced the journal first (the caller re-opens it).
 */
export async function resetJournalIncarnation(
  taskId: string,
  expectedIncarnation: string,
  { verbosity, generation }: { verbosity: JournalVerbosity; generation: number },
): Promise<string | null> {
  const db = getDb();
  if (!db) return null;
  return db.transaction("rw", db.taskEvents, db.taskMeta, async () => {
    if (!isClientCacheGeneration(generation)) return null;
    const existing = await db.taskMeta.get(taskId);
    if (existing?.incarnation !== expectedIncarnation) return null;
    return (await restampJournal(db, taskId, verbosity, existing, true)).incarnation;
  });
}

/**
 * The `?after=` cursor for a warm-up fetch: the journal's certified resume
 * cursor R (null for a full fetch) and the incarnation it belongs to. A journal
 * whose stored stamp does not match `verbosity` is re-stamped first, as a
 * non-visit. Returns `undefined` once `generation` is stale.
 */
export async function readWarmupCursor(
  taskId: string,
  verbosity: JournalVerbosity,
  generation: number,
): Promise<{ cursor: string | null; incarnation: string } | undefined> {
  const db = getDb();
  if (!db) return undefined;
  return db.transaction("rw", db.taskEvents, db.taskMeta, async () => {
    if (!isClientCacheGeneration(generation)) return undefined;
    const existing = await db.taskMeta.get(taskId);
    const meta = isStamped(existing, verbosity)
      ? existing
      : await restampJournal(db, taskId, verbosity, existing, false);
    return { cursor: meta.resumeAfter ?? null, incarnation: meta.incarnation };
  });
}

/**
 * Appends a warm-up fetch's rows, advances R to the response's `horizon` when
 * it carries one, and stamps `warmedAt`, in one transaction. Does nothing, and
 * returns false, when:
 * - `generation` is stale (a sign-out purge);
 * - the journal is no longer the incarnation the cursor was read from (a
 *   toggle, prune or another tab replaced it);
 * - the stored cursor moved since it was read (another writer advanced it).
 */
export async function appendWarmedTaskEvents(
  taskId: string,
  {
    cursor,
    incarnation,
    horizon,
    rows,
    generation,
  }: {
    cursor: string | null;
    incarnation: string;
    horizon: string | null;
    rows: TaskEventInput[];
    generation: number;
  },
): Promise<boolean> {
  const db = getDb();
  if (!db) return false;
  return db.transaction("rw", db.taskEvents, db.taskMeta, async () => {
    if (!isClientCacheGeneration(generation)) return false;
    const meta = await db.taskMeta.get(taskId);
    if (meta?.incarnation !== incarnation || (meta.resumeAfter ?? null) !== cursor) return false;
    if (rows.length > 0)
      await db.taskEvents.bulkPut(
        rows.map((row) => ({ taskId, eventId: row.eventId, value: row.value })),
      );
    const resumeAfter =
      horizon === null || (cursor !== null && cursor > horizon) ? cursor : horizon;
    await db.taskMeta.put({
      ...meta,
      ...(resumeAfter !== null ? { resumeAfter } : {}),
      warmedAt: Date.now(),
    });
    return true;
  });
}

/** Last visit time per task, for warm-up ordering. Tasks without a row are
 *  absent; a row made by warm-up alone reads 0. */
export async function readTaskVisits(): Promise<Map<string, number>> {
  const db = getDb();
  if (!db) return new Map();
  const rows = await db.taskMeta.toArray();
  return new Map(rows.map((row) => [row.taskId, row.lastOpenedAt]));
}

/** Durable `viewVersion` per detail path for one task, read once by warm-up
 *  to decide which slices still need a write. */
export async function readTaskSliceVersions(taskId: string): Promise<Map<string, number>> {
  const db = getDb();
  if (!db) return new Map();
  const rows = await db.taskSlices.where("taskId").equals(taskId).toArray();
  return new Map(rows.map((row) => [row.path, row.viewVersion]));
}

/** Drops every task journal — the toggle path, where every stored prefix is
 *  now the wrong shape. `kv` survives, so the shell still paints instantly. */
export async function clearAllTaskJournals(): Promise<void> {
  const db = getDb();
  if (!db) return;
  await db.transaction("rw", db.taskEvents, db.taskMeta, async () => {
    await db.taskEvents.clear();
    await db.taskMeta.clear();
  });
}

/** Command rows survive cache pruning and are fenced inside their write transaction. */
export async function putClientCommand(row: CommandRow): Promise<boolean> {
  const db = getDb();
  if (!db) return false;
  return db.transaction("rw", db.commands, async () => {
    if (!isClientCacheGeneration(row.authGeneration)) return false;
    await db.commands.put(row);
    return true;
  });
}

/** A deleted command cannot be recreated by an in-flight sender in another tab. */
export async function updateClientCommand(row: CommandRow): Promise<boolean> {
  const db = getDb();
  if (!db) return false;
  return db.transaction("rw", db.commands, async () => {
    if (!isClientCacheGeneration(row.authGeneration)) return false;
    const current = await db.commands.get(row.commandId);
    if (!current || current.userId !== row.userId) return false;
    await db.commands.put(row);
    return true;
  });
}

export async function readClientCommands(userId: string): Promise<CommandRow[]> {
  const db = getDb();
  if (!db) return [];
  return db.commands.where("userId").equals(userId).sortBy("createdAt");
}

export async function deleteClientCommand(commandId: string, generation: number): Promise<void> {
  const db = getDb();
  if (!db) return;
  await db.transaction("rw", db.commands, async () => {
    if (isClientCacheGeneration(generation)) await db.commands.delete(commandId);
  });
}
