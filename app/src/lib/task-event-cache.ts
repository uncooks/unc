import type { UiEventWire } from "@/lib/ui-event-wire";
import type { JournalVerbosity } from "@/lib/client-db/db";

export interface TaskEventCacheEntry {
  events: UiEventWire[];
  /** Certified resume cursor R (see `TaskMetaRow.resumeAfter`); the resume
   *  point only without IndexedDB, where this entry is the visit's history. */
  resumeAfter: string | null;
  /** The mode these events were received under. This cache bypasses IndexedDB
   *  synchronously, so without it a toggle would restore the previous mode's
   *  events straight past the journal check. */
  verbosity: JournalVerbosity;
}

/** LRU-ish cache: when full, evict the oldest inserted entry. */
const taskEventCache = new Map<string, TaskEventCacheEntry>();
const CACHE_MAX_TASKS = 10;

/** Records `taskId`'s received events for a fast restore on the next mount. */
export function rememberTaskEvents(taskId: string, entry: TaskEventCacheEntry): void {
  if (taskEventCache.size >= CACHE_MAX_TASKS && !taskEventCache.has(taskId)) {
    const firstKey = taskEventCache.keys().next().value;
    if (firstKey !== undefined) taskEventCache.delete(firstKey);
  }
  taskEventCache.set(taskId, entry);
}

/** Drops every task's cached events. Call on auth transitions (sign-out,
 * sign-in, invite sign-up) alongside `clearAllClientCache()` — a different
 * user on the same machine must never see the previous user's in-memory
 * cached chat events. */
export function resetTaskEventCache(): void {
  taskEventCache.clear();
}

/** True when this tab holds `taskId`'s `/ws/ui` events in memory under
 *  `verbosity`. An entry from the other mode does not count: the hook treats
 *  it as a miss. */
export function hasTaskEventCache(taskId: string, verbosity: JournalVerbosity): boolean {
  return taskEventCache.get(taskId)?.verbosity === verbosity;
}

export function readTaskEventCache(taskId: string): TaskEventCacheEntry | undefined {
  return taskEventCache.get(taskId);
}
