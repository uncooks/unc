import type { JournalHeadsRequest, JournalHeadsResult } from "@/lib/journal-heads-wire";

/** A request with no answer after this long settles `null`. */
export const JOURNAL_HEADS_TIMEOUT_MS = 10_000;

export type JournalHeadsCursors = JournalHeadsRequest["cursors"];

/**
 * Asks the server which journals have undelivered events. Settles with the
 * stale task ids, or `null` when no answer came: the caller then fetches every
 * journal as it would without the check.
 */
export type RequestJournalHeads = (
  verbosity: JournalHeadsRequest["verbosity"],
  cursors: JournalHeadsCursors,
) => Promise<ReadonlySet<string> | null>;

export interface JournalHeadsRequester {
  request: RequestJournalHeads;
  /** The socket opened: sends every request still waiting. */
  onOpen(): void;
  /** The socket is gone: requests already sent settle `null`. */
  onDisconnect(): void;
  onResult(result: JournalHeadsResult): void;
  /** Settles everything `null` and refuses new requests. */
  dispose(): void;
}

interface Pending {
  message: string;
  sent: boolean;
  settle: (stale: ReadonlySet<string> | null) => void;
}

/**
 * Request/response matching for `journalHeads` over `/ws/user`. A request made
 * while the socket is closed waits for the next open. Each request settles
 * once: on its `journalHeadsResult`, after `timeoutMs`, on a disconnect after
 * it was sent, or on dispose.
 *
 * `send` returns false when the socket is not open.
 */
export function createJournalHeadsRequester({
  send,
  timeoutMs = JOURNAL_HEADS_TIMEOUT_MS,
}: {
  send: (message: string) => boolean;
  timeoutMs?: number;
}): JournalHeadsRequester {
  const pending = new Map<string, Pending>();
  let disposed = false;
  let nextId = 0;

  const trySend = (entry: Pending) => {
    if (!entry.sent) entry.sent = send(entry.message);
  };

  return {
    request(verbosity, cursors) {
      if (disposed) return Promise.resolve(null);
      nextId += 1;
      const requestId = `jh-${String(nextId)}`;
      const message = JSON.stringify({
        type: "journalHeads",
        requestId,
        verbosity,
        cursors,
      } satisfies JournalHeadsRequest);
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          pending.get(requestId)?.settle(null);
        }, timeoutMs);
        const entry: Pending = {
          message,
          sent: false,
          settle: (stale) => {
            if (!pending.delete(requestId)) return;
            clearTimeout(timer);
            resolve(stale);
          },
        };
        pending.set(requestId, entry);
        trySend(entry);
      });
    },
    onOpen() {
      for (const entry of pending.values()) trySend(entry);
    },
    onDisconnect() {
      for (const entry of [...pending.values()]) if (entry.sent) entry.settle(null);
    },
    onResult(result) {
      pending.get(result.requestId)?.settle(new Set(result.stale));
    },
    dispose() {
      disposed = true;
      for (const entry of [...pending.values()]) entry.settle(null);
    },
  };
}
