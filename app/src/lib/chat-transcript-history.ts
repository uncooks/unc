import type { ChatTranscriptEvent } from "@/lib/chat-transcript-events";
import { mapUiEventWiresToTranscriptEvents } from "@/lib/chat-transcript-projection";
import type { ChatVerbosity } from "@/lib/transcript-verbosity";
import type { UiEventWire } from "@/lib/ui-event-wire";

/** One "Session cleared" divider's loaded wire page. `page` is null until it loads. */
export interface SessionHistoryEntry {
  loading: boolean;
  page: readonly UiEventWire[] | null;
}

export type LoadPreviousSession = (beforeEventId: string) => Promise<UiEventWire[]>;

/**
 * Loaded "Session cleared" history, keyed by reset event id, for ONE loader.
 *
 * The loader's identity is the scope. The views memoize it on project, task,
 * verbosity and agent filter. State whose `scope` is not the current loader
 * reads as empty, and a load that resolves under an old scope is dropped.
 */
export interface SessionHistoryState {
  scope: LoadPreviousSession | undefined;
  entries: ReadonlyMap<string, SessionHistoryEntry>;
  expanded: ReadonlySet<string>;
}

const NO_HISTORY: ReadonlySet<string> = new Set();
const NO_ENTRIES: ReadonlyMap<string, SessionHistoryEntry> = new Map();

export function emptySessionHistory(scope: LoadPreviousSession | undefined): SessionHistoryState {
  return { scope, entries: NO_ENTRIES, expanded: NO_HISTORY };
}

/** `state` if it belongs to `scope`, else an empty history for `scope`. */
export function historyForScope(
  state: SessionHistoryState,
  scope: LoadPreviousSession | undefined,
): SessionHistoryState {
  return state.scope === scope ? state : emptySessionHistory(scope);
}

function setEntry(
  state: SessionHistoryState,
  resetId: string,
  entry: SessionHistoryEntry | null,
): SessionHistoryState {
  const entries = new Map(state.entries);
  if (entry) entries.set(resetId, entry);
  else entries.delete(resetId);
  return { ...state, entries };
}

function setExpanded(state: SessionHistoryState, resetId: string, on: boolean) {
  const expanded = new Set(state.expanded);
  if (on) expanded.add(resetId);
  else expanded.delete(resetId);
  return { ...state, expanded };
}

/** Expand or collapse a reset whose history is already loaded. */
export function withSessionExpanded(
  state: SessionHistoryState,
  scope: LoadPreviousSession,
  resetId: string,
  on: boolean,
): SessionHistoryState {
  return setExpanded(historyForScope(state, scope), resetId, on);
}

export function withSessionLoading(
  state: SessionHistoryState,
  scope: LoadPreviousSession,
  resetId: string,
): SessionHistoryState {
  return setEntry(historyForScope(state, scope), resetId, { loading: true, page: null });
}

/** A load resolved. Ignored unless `scope` still owns the state. */
export function withSessionLoaded(
  state: SessionHistoryState,
  scope: LoadPreviousSession,
  resetId: string,
  page: readonly UiEventWire[],
): SessionHistoryState {
  if (state.scope !== scope) return state;
  return setExpanded(setEntry(state, resetId, { loading: false, page }), resetId, true);
}

/** A load failed. Ignored unless `scope` still owns the state. */
export function withSessionLoadFailed(
  state: SessionHistoryState,
  scope: LoadPreviousSession,
  resetId: string,
): SessionHistoryState {
  return state.scope !== scope ? state : setEntry(state, resetId, null);
}

/** Project immutable loaded session pages through the shared transcript mapper. */
export function projectSessionHistory(
  entries: ReadonlyMap<string, SessionHistoryEntry>,
  verbosity: ChatVerbosity,
): ReadonlyMap<string, readonly ChatTranscriptEvent[]> {
  const projected = new Map<string, readonly ChatTranscriptEvent[]>();
  for (const [resetId, entry] of entries) {
    if (entry.page)
      projected.set(resetId, mapUiEventWiresToTranscriptEvents([...entry.page], verbosity));
  }
  return projected;
}

/**
 * The live events plus every expanded session's history that is reachable
 * from them.
 *
 * The walk starts at the reset rows in `live`. An expanded reset contributes
 * its loaded rows, and the walk continues into reset rows inside those. A
 * collapsed reset contributes nothing, and neither does anything below it, so
 * collapsing the newest divider hides every older session it opened, while
 * their own expansion state stays in `expanded` for the next time.
 */
export function mergeSessionHistory(
  live: ChatTranscriptEvent[],
  pages: ReadonlyMap<string, readonly ChatTranscriptEvent[]>,
  expanded: ReadonlySet<string>,
): { events: ChatTranscriptEvent[]; historyIds: ReadonlySet<string> } {
  if (expanded.size === 0) return { events: live, historyIds: NO_HISTORY };
  const seen = new Set(live.map((ev) => ev.id));
  const historyIds = new Set<string>();
  const merged = [...live];
  const visited = new Set<string>();
  const visit = (rows: readonly ChatTranscriptEvent[]) => {
    for (const ev of rows) {
      if (ev.kind !== "reset" || !expanded.has(ev.id) || visited.has(ev.id)) continue;
      visited.add(ev.id);
      const loaded = pages.get(ev.id);
      if (!loaded) continue;
      for (const row of loaded) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        historyIds.add(row.id);
        merged.push(row);
      }
      visit(loaded);
    }
  };
  visit(live);
  return historyIds.size === 0
    ? { events: live, historyIds: NO_HISTORY }
    : { events: merged, historyIds };
}
