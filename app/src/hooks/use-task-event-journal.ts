"use client";

import { useEffect, useMemo } from "react";
import { dropTaskBelowFloor, type JournalVerbosity } from "@/lib/client-db/db";
import { stripSupersededDeltasFromWireEvents } from "@/lib/ui-event-wire-dedupe";
import type { UiEventWire } from "@/lib/ui-event-wire";
import type { TaskJournalHydration } from "@/hooks/use-task-ui-events";

/**
 * Merge the visit's hydrated IndexedDB journal (read by `useTaskUiEvents` in
 * the same snapshot as its resume cursor) with the live socket events, above
 * the task's reset floor.
 */
export function useTaskEventJournal({
  taskId,
  mode,
  liveEvents,
  journal,
  metadataLoaded,
  floor,
  enabled = true,
}: {
  taskId: string | undefined;
  mode: JournalVerbosity;
  liveEvents: UiEventWire[];
  journal: TaskJournalHydration | null;
  metadataLoaded: boolean;
  floor: string | null | undefined;
  enabled?: boolean;
}) {
  const hydrated = journal !== null && journal.taskId === taskId && journal.verbosity === mode;
  const journalHydrated = enabled && hydrated;
  useEffect(() => {
    if (!taskId || !floor || !enabled) return;
    void dropTaskBelowFloor(taskId, floor).catch(() => undefined);
  }, [taskId, floor, enabled]);
  const journalEvents = hydrated ? journal.events : null;
  const events = useMemo(() => {
    if (!metadataLoaded) return [];
    const byId = new Map<string, UiEventWire>();
    if (journalEvents)
      for (const event of journalEvents) if (event.taskId === taskId) byId.set(event.id, event);
    for (const event of liveEvents) if (event.taskId === taskId) byId.set(event.id, event);
    const merged = [...byId.values()].filter((event) => !floor || event.id > floor);
    merged.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return stripSupersededDeltasFromWireEvents(merged);
  }, [metadataLoaded, journalEvents, liveEvents, floor, taskId]);
  const maxJournalEventId = hydrated ? journal.maxId : null;
  return { events, journalHydrated, maxJournalEventId };
}
