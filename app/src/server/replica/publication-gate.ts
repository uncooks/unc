import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Row-correlated release of a commit's browser publications.
 *
 * A commit that admits a chat row registers that row's gate key with its
 * publication group (`collectPublicationGate`). After the commit, spawns and
 * drains start first; the group then waits until the FIRST of:
 * - the row's `SendInput` frame is written to the local runtime socket
 *   (`notePendingInputFrameWritten`, called by `runtime/connection.ts`);
 * - the row settles without a send: queued for a spawn or wake, handed to
 *   the replica that owns the runtime's socket (its scheduler pass sends the
 *   row; nothing is relayed), dropped, rejected (`notePendingInputOutcome`).
 *   A drain lane's `queue` result is not such an outcome; the pass that later
 *   writes the row releases it;
 * - the liveness timeout (`UNC_PUBLICATION_GATE_TIMEOUT_MS`, default 2000).
 *   It is a fallback, not a success milestone: every timeout release is
 *   counted and logged.
 *
 * A key names the row by its target agent and the `triggeringEventId` its
 * `SendInput` carries (the admitting `UserChat` event). A notice row carries
 * its own `SystemInput` event id, so its frame never releases a chat gate.
 *
 * Releases are keyed, not tied to the async context of the pass that sends:
 * whichever drain pass writes the row (coalesced, queued, parked and resumed)
 * releases its gate. Drain lanes still carry the keys on their job records
 * (`currentPublicationGateKeys` / `runWithPublicationGateKeys`) so a direct
 * job that rejects without sending settles its rows' gates.
 *
 * Hook contract for `engine/delivery.ts`: call `notePendingInputOutcome` where
 * a row settles without a send, and `notePendingInputFrameWritten` on any
 * send path that bypasses `sendRuntimeCommand`.
 */
export interface PendingInputGateRow {
  agentId: number | string;
  triggeringEventId: string;
}

export type PendingInputNonSendOutcome =
  | "queued_for_spawn"
  | "queued_for_wake"
  | "queued_for_owner_replica"
  | "dropped"
  | "rejected";

export type PublicationGateRelease = "frame" | "outcome" | "remote" | "timeout" | "none";

interface GateEntry {
  released: boolean;
  waiters: (() => void)[];
  expiry: ReturnType<typeof setTimeout>;
}

interface GateRegistry {
  entries: Map<string, GateEntry>;
  timeouts: number;
  hooks: { timeoutMs?: number };
}

const DEFAULT_TIMEOUT_MS = 2000;
/** An armed or early-released key is forgotten after this long, waited on or not. */
const ENTRY_TTL_MS = 60_000;

const globalRegistry = globalThis as typeof globalThis & {
  __unc_publicationGates?: GateRegistry;
  __unc_publicationGateKeys?: AsyncLocalStorage<readonly string[]>;
};
const registry: GateRegistry = (globalRegistry.__unc_publicationGates ??= {
  entries: new Map(),
  timeouts: 0,
  hooks: {},
});
const keyContext = (globalRegistry.__unc_publicationGateKeys ??= new AsyncLocalStorage<
  readonly string[]
>());

/** Test-only overrides (the timeout) for the shared gate registry. */
export const publicationGateTestHooks = registry.hooks;

export function publicationGateKey(row: PendingInputGateRow): string {
  return `${String(row.agentId)}:${row.triggeringEventId}`;
}

function timeoutMs(): number {
  if (registry.hooks.timeoutMs !== undefined) return registry.hooks.timeoutMs;
  const configured = Number(process.env.UNC_PUBLICATION_GATE_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_TIMEOUT_MS;
}

function entryFor(key: string): GateEntry {
  let entry = registry.entries.get(key);
  if (entry) return entry;
  const expiry = setTimeout(() => {
    if (registry.entries.get(key) === entry) registry.entries.delete(key);
  }, ENTRY_TTL_MS);
  expiry.unref();
  entry = { released: false, waiters: [], expiry };
  registry.entries.set(key, entry);
  return entry;
}

function release(key: string): void {
  const entry = entryFor(key);
  if (entry.released) return;
  entry.released = true;
  for (const waiter of entry.waiters.splice(0)) waiter();
}

/** Arm the gates of a committed group before its post-commit effects start. */
export function armPublicationGates(keys: Iterable<string>): void {
  for (const key of keys) entryFor(key);
}

/** Delivery hook: the row's `SendInput` frame was written to a runtime socket. */
export function notePendingInputFrameWritten(row: PendingInputGateRow): void {
  release(publicationGateKey(row));
}

/** The row settled without a send of its own. */
export function notePendingInputOutcome(
  row: PendingInputGateRow,
  outcome: PendingInputNonSendOutcome,
): void {
  void outcome;
  release(publicationGateKey(row));
}

/** Settle gates by key, for a lane job that carried them and rejected without a send. */
export function releasePublicationGateKeys(keys: readonly string[]): void {
  for (const key of keys) release(key);
}

/** Release the gate of a runtime command's row, if the command is a correlated `SendInput`. */
export function noteRuntimeCommandFrame(command: {
  type: string;
  agentId?: string;
  triggeringEventId?: string;
}): void {
  if (command.type !== "SendInput") return;
  if (command.agentId === undefined || command.triggeringEventId === undefined) return;
  const key = publicationGateKey({
    agentId: command.agentId,
    triggeringEventId: command.triggeringEventId,
  });
  // Only an armed or already-waited key matters; an unrelated send leaves no entry.
  if (registry.entries.has(key)) release(key);
}

/**
 * Wait until every key is released, or the liveness timeout. Returns how the
 * wait ended; a timeout is counted and logged.
 */
export async function awaitPublicationGates(
  keys: readonly string[],
): Promise<PublicationGateRelease> {
  if (keys.length === 0) return "none";
  const entries = keys.map((key) => [key, entryFor(key)] as const);
  const open = entries.filter(([, entry]) => !entry.released);
  if (open.length === 0) {
    forget(entries);
    return "frame";
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const released = Promise.all(
    open.map(
      ([, entry]) =>
        new Promise<void>((resolve) => {
          entry.waiters.push(resolve);
        }),
    ),
  ).then(() => "frame" as const);
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      resolve("timeout");
    }, timeoutMs());
  });
  const outcome = await Promise.race([released, timedOut]);
  clearTimeout(timer);
  if (outcome === "timeout") {
    registry.timeouts += 1;
    console.warn("[publication-gate] released by liveness timeout", {
      keys: open.filter(([, entry]) => !entry.released).map(([key]) => key),
    });
  }
  forget(entries);
  return outcome;
}

function forget(entries: readonly (readonly [string, GateEntry])[]): void {
  for (const [key, entry] of entries) {
    if (registry.entries.get(key) !== entry) continue;
    clearTimeout(entry.expiry);
    registry.entries.delete(key);
  }
}

/** Timeout releases since process start (or the last reset). */
export function publicationGateTimeouts(): number {
  return registry.timeouts;
}

export function resetPublicationGatesForTests(): void {
  for (const entry of registry.entries.values()) clearTimeout(entry.expiry);
  registry.entries.clear();
  registry.timeouts = 0;
  delete registry.hooks.timeoutMs;
}

/** Run `fn` as the delivery of these gated rows; drain lanes copy the keys onto their jobs. */
export function runWithPublicationGateKeys<T>(keys: readonly string[], fn: () => T): T {
  if (keys.length === 0) return fn();
  const outer = keyContext.getStore() ?? [];
  return keyContext.run([...new Set([...outer, ...keys])], fn);
}

export function currentPublicationGateKeys(): readonly string[] {
  return keyContext.getStore() ?? [];
}
