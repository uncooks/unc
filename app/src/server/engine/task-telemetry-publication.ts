import { reconnectUiSockets } from "@/server/ui/hub";
import { browserPublications } from "@/server/replica/browser";
import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as backoff } from "node:timers/promises";
import type { AppDb } from "@/server/db/client";
import type { events } from "@/server/db/schema";
import {
  createPublicationBatch,
  failPublicationBatch,
  finishPublicationBatch,
  preparePublicationBatch,
  runInPublicationBatch,
} from "@/server/replica/publication-batch";

type EventRow = typeof events.$inferSelect;
interface PendingTelemetry {
  db: AppDb;
  rows: EventRow[];
  firstQueuedAt: number;
  usagePending?: boolean;
  publishRaw: (db: AppDb, row: EventRow) => Promise<void>;
  publishUsage: (db: AppDb, taskId: string) => Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
}
const registry = globalThis as typeof globalThis & {
  __unc_taskTelemetryPublications?: Map<string, PendingTelemetry>;
  __unc_taskTelemetryDrains?: AsyncLocalStorage<string>;
  __unc_taskPublicationTails?: Map<string, Promise<void>>;
  __unc_taskPublicationTurn?: AsyncLocalStorage<{ taskId: string; active: boolean }>;
};
const pending = (registry.__unc_taskTelemetryPublications ??= new Map<string, PendingTelemetry>());
const draining = (registry.__unc_taskTelemetryDrains ??= new AsyncLocalStorage<string>());
const tails = (registry.__unc_taskPublicationTails ??= new Map<string, Promise<void>>());
const publicationTurn = (registry.__unc_taskPublicationTurn ??= new AsyncLocalStorage<{
  taskId: string;
  active: boolean;
}>());
const trailingMs = 50;
const maxDelayMs = 250;

/** Retain every raw replay anchor; coalesce only its expensive usage/card invalidation. */
export function enqueueTaskTelemetryPublication(
  db: AppDb,
  row: EventRow,
  publishRaw: PendingTelemetry["publishRaw"],
  publishUsage: PendingTelemetry["publishUsage"],
): void {
  let task = pending.get(row.taskId);
  if (!task) {
    task = { db, rows: [], firstQueuedAt: Date.now(), publishRaw, publishUsage };
    pending.set(row.taskId, task);
  }
  if (task.rows.length === 0) task.firstQueuedAt = Date.now();
  task.rows.push(row);
  scheduleDrain(row.taskId, task);
}

function scheduleDrain(taskId: string, task: PendingTelemetry): void {
  clearTimeout(task.timer);
  const delay = Math.max(0, Math.min(trailingMs, task.firstQueuedAt + maxDelayMs - Date.now()));
  publicationTurn.exit(() => {
    draining.exit(() => {
      task.timer = setTimeout(() => {
        void flushTaskTelemetryPublications(taskId).catch((error: Error) => {
          console.warn("[telemetry] committed publication drain failed:", error);
        });
      }, delay);
      task.timer.unref();
    });
  });
}

/** Reserve the handoff before awaiting I/O; another task keeps its own sequencer. */
async function sequenceTaskPublication<T>(taskId: string, run: () => Promise<T>): Promise<T> {
  const held = publicationTurn.getStore();
  if (held?.active && held.taskId === taskId) return run();
  const previous = tails.get(taskId) ?? Promise.resolve();
  const turn = { taskId, active: true };
  const result = previous.then(() => publicationTurn.run(turn, run));
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  tails.set(taskId, tail);
  try {
    return await result;
  } finally {
    turn.active = false;
    if (tails.get(taskId) === tail) tails.delete(taskId);
  }
}

/**
 * Publish a committed journal row after earlier telemetry, holding the handoff
 * until raw fanout completes. Call outside owner transactions: a drain needs them.
 */
export function withTaskEventPublication<T>(
  taskId: string,
  eventId: string,
  publish: () => Promise<T>,
): Promise<T> {
  return sequenceTaskPublication(taskId, async () => {
    await flushPendingTelemetry(taskId, eventId);
    return publish();
  });
}

/**
 * Hold the task's publication turn while `run` awaits, without flushing
 * telemetry: no fanout of the task's rows on this replica starts until it
 * settles. Call outside owner transactions, like `withTaskEventPublication`.
 */
export function withTaskPublicationTurn<T>(taskId: string, run: () => Promise<T>): Promise<T> {
  return sequenceTaskPublication(taskId, run);
}

/** One trailing pass. New arrivals remain queued for the next sequenced pass. */
export function flushTaskTelemetryPublications(taskId: string): Promise<void> {
  if (draining.getStore() === taskId) return Promise.resolve();
  return sequenceTaskPublication(taskId, () => flushPendingTelemetry(taskId));
}

async function flushPendingTelemetry(taskId: string, beforeEventId?: string): Promise<void> {
  if (draining.getStore() === taskId) return;
  const task = pending.get(taskId);
  if (!task) return;
  clearTimeout(task.timer);
  // Snapshot the bounded prefix once. A later anchor cannot cross the waiting
  // durable event, even if it commits while this prefix is awaiting fanout.
  const rows = task.rows
    .filter((row) => beforeEventId === undefined || row.id < beforeEventId)
    .sort((left, right) => left.id.localeCompare(right.id));
  if (rows.length === 0 && !task.usagePending) {
    if (task.rows.length === 0) pending.delete(taskId);
    else scheduleDrain(taskId, task);
    return;
  }
  task.usagePending = true;
  const batch = createPublicationBatch();
  let sent = 0;
  let completed = false;
  try {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await draining.run(taskId, () =>
          runInPublicationBatch(batch, async () => {
            if (browserPublications().enabled) await preparePublicationBatch(task.db, batch);
            for (; sent < rows.length; sent += 1) {
              const row = rows[sent];
              if (!row) throw new Error("telemetry publication anchor missing");
              await task.publishRaw(task.db, row);
              task.rows = task.rows.filter((queued) => queued.id !== row.id);
            }
            await task.publishUsage(task.db, taskId);
          }),
        );
        task.usagePending = false;
        completed = true;
        return;
      } catch (error) {
        failPublicationBatch(batch);
        // The unsent prefix remains ahead of every newer arrival until sent or
        // recovered from the journal. Partial delivery also needs browser resync.
        task.rows = [
          ...new Map([...rows.slice(sent), ...task.rows].map((row) => [row.id, row])).values(),
        ].sort((left, right) => left.id.localeCompare(right.id));
        if (sent > 0 || attempt === 2) {
          reconnectUiSockets(taskId);
        }
        if (attempt === 2) throw error;
        await backoff(attempt === 0 ? 25 : 100);
      }
    }
  } finally {
    await finishPublicationBatch(task.db, batch);
    clearTimeout(task.timer);
    if (task.rows.length === 0 && !task.usagePending) pending.delete(taskId);
    else if (completed) scheduleDrain(taskId, task);
  }
}

/** Deterministic settled boundary for shutdown and SQL-count tests (no timer sleeps). */
export async function drainTaskTelemetryPublications(): Promise<void> {
  while (pending.size > 0) {
    await Promise.all([...pending.keys()].map(flushTaskTelemetryPublications));
  }
}
