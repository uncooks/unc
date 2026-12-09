import { errorText } from "@/lib/error-text";
import type {
  ClientCommandOutcome,
  CommandFailure,
  CommandOverlayEntry,
  CommandRow,
} from "@/lib/command-contract";
import { canonicalClientCommandPayload } from "@/lib/command-request-hash";
import { browserCommandRequestHash } from "@/lib/browser-command";
import { commandOverlay, type CommandOverlayStore } from "@/lib/command-overlay";
import type { JsonObject } from "@/lib/json-value";
import {
  clientCacheGeneration,
  isClientCacheGeneration,
  onClientCacheReset,
} from "@/lib/client-cache/generation";
import {
  deleteClientCommand,
  putClientCommand,
  readClientCommands,
  updateClientCommand,
} from "@/lib/client-db/db";

const RETIRED_MANAGER_KINDS: ReadonlySet<string> = new Set([
  "sendManagerInput",
  "getOrCreateManager",
]);

interface CommandOutboxSignal {
  type: "changed" | "refused";
  commandId?: string;
  message?: string;
  requestHash?: string;
  recovering?: boolean;
  warning?: boolean;
}

export interface CommandTransport {
  send(row: CommandRow, signal?: AbortSignal): Promise<ClientCommandOutcome>;
  lookup(row: CommandRow, signal?: AbortSignal): Promise<ClientCommandOutcome | null>;
  failure(error: Error): CommandFailure;
}

/** Runs `work` while holding the named cross-tab lock. */
export type CommandLock = (
  name: string,
  work: () => Promise<void>,
  signal?: AbortSignal,
) => Promise<void>;

/** A transport call that has not settled by then counts as an unknown outcome. */
export const COMMAND_TRANSPORT_DEADLINE_MS = 30_000;
export const COMMAND_SENDER_LOCK = "unc-command-outbox";

export class CommandTimeoutError extends Error {
  constructor() {
    super("Request timed out");
    this.name = "CommandTimeoutError";
  }
}

export interface CommandStorage {
  put(row: CommandRow): Promise<boolean>;
  /** Conditional update. False means another tab removed the command. */
  update?(row: CommandRow): Promise<boolean>;
  read(userId: string): Promise<CommandRow[]>;
  remove(commandId: string, generation: number): Promise<void>;
}

export interface CommandOutboxOptions {
  userId: string;
  transport: CommandTransport;
  overlay?: CommandOverlayStore;
  storage?: CommandStorage;
  lock?: CommandLock;
  /** Deadline for each transport send or lookup. */
  deadlineMs?: number;
  notifyError?: (message: string) => void;
  /** A refusal the server marked as a warning; falls back to `notifyError`. */
  notifyWarning?: (message: string) => void;
  /**
   * The server admitted the command: a send or lookup returned its outcome.
   * Fires even when transcript evidence settled the row first.
   */
  notifyAccepted?: (row: CommandRow, outcome: ClientCommandOutcome) => void;
  now?: () => number;
}

export type NewClientCommand = Omit<
  CommandRow,
  | "userId"
  | "authGeneration"
  | "createdAt"
  | "state"
  | "attempts"
  | "outcome"
  | "error"
  | "requestHash"
  | "nextAttemptAt"
  | "hadUnknownAttempt"
> & { requestHash: string | Promise<string> };

export function commandRetryDelay(attempts: number): number {
  return Math.min(60_000, 1000 * 2 ** Math.min(6, Math.max(0, attempts - 1)));
}

/**
 * Chat messages the server refused stay as failed rows, so the user sees the
 * error next to their text and chooses Retry or Discard.
 */
export function retainsRefusal(row: Pick<CommandRow, "kind">): boolean {
  return row.kind === "sendCoordinatorInput";
}

/** Only the server's explicit refusal permits a local rollback. */
export function commandFailure(error: Error): CommandFailure {
  const data = "data" in error ? error.data : undefined;
  const recovering =
    data !== null &&
    typeof data === "object" &&
    "commandRefusalCode" in data &&
    data.commandRefusalCode === "document_application_recovering";
  const warning =
    data !== null &&
    typeof data === "object" &&
    "commandRefusalSeverity" in data &&
    data.commandRefusalSeverity === "warning";
  return {
    message: error.message,
    ...(recovering ? { recovering: true } : {}),
    ...(warning ? { warning: true } : {}),
    refused:
      data !== null &&
      typeof data === "object" &&
      "commandOutcome" in data &&
      data.commandOutcome === "refused",
  };
}

export async function withCommandSenderLock(
  name: string,
  work: () => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const locks =
    typeof navigator === "undefined" ? undefined : (navigator as { locks?: LockManager }).locks;
  if (locks) {
    await locks.request(name, signal ? { signal } : {}, work);
  } else {
    await work();
  }
}

/** Persistence precedes both dispatch and the visible overlay. */
export type EnqueueResult = { ok: true; id: string } | { ok: false; error: string };

export class CommandOutbox {
  private reservations = new Map<string, CommandOverlayEntry>();
  private retries = new Map<string, Promise<EnqueueResult>>();
  private preparations = new Map<string, Promise<EnqueueResult>>();
  private readonly overlay: CommandOverlayStore;
  private readonly storage: CommandStorage;
  private readonly now: () => number;
  private readonly generation = clientCacheGeneration();
  private active = true;
  private running = false;
  private rerun = false;
  private wakeDrain?: () => void;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private ready = new Set<string>();
  private restoring = new Set<string>();
  private dropped = new Set<string>();
  private retryAt = new Map<string, number>();
  private channel: BroadcastChannel | undefined;
  private unsubscribeReset?: () => void;
  private unsubscribeSettlement?: () => void;
  private started = false;
  private lastCreatedAt = 0;
  private refusalListeners = new Set<(row: CommandRow, error: string) => void>();
  /** Command ids each of this tab's queue workers is sending. */
  private inFlight = new Map<string, Set<string>>();
  /** Queue keys whose worker waits for its cross-tab queue lock, with the wait start. */
  private lockWaits = new Map<string, number>();
  private lockWaitListeners = new Set<() => void>();
  private drainAbort: AbortController | undefined;
  /**
   * Commands with a send or lookup in flight or accepting its outcome.
   * `settled` records that surface evidence settled the row meanwhile; the
   * call's `finally` deletes it.
   */
  private transporting = new Map<string, { settled: boolean }>();

  constructor(private readonly options: CommandOutboxOptions) {
    this.overlay = options.overlay ?? commandOverlay;
    this.storage = options.storage ?? {
      put: putClientCommand,
      update: updateClientCommand,
      read: readClientCommands,
      remove: deleteClientCommand,
    };
    this.now = options.now ?? Date.now;
  }

  start(): void {
    if (this.started || !isClientCacheGeneration(this.generation)) return;
    this.started = true;
    this.active = true;
    this.unsubscribeReset = onClientCacheReset(() => {
      this.stop();
      this.overlay.reset();
    });
    this.unsubscribeSettlement = this.overlay.onSettled((entry, failure) => {
      if (entry.userId !== this.options.userId) return;
      const transport = this.transporting.get(entry.commandId);
      if (transport && !failure) transport.settled = true;
      this.discard(entry.commandId);
      if (failure) this.options.notifyError?.(failure);
    });
    if (typeof window !== "undefined") {
      window.addEventListener("online", this.online);
      if (typeof BroadcastChannel !== "undefined") {
        this.channel = new BroadcastChannel("unc-command-outbox");
        this.channel.onmessage = (event: MessageEvent<CommandOutboxSignal>) => {
          if (!this.isActive()) return;
          const signal = event.data;
          if (signal.type === "refused" && signal.commandId && signal.message) {
            const entry = this.live(signal.commandId);
            if (entry && entry.requestHash === signal.requestHash && !retainsRefusal(entry)) {
              if (!signal.recovering)
                for (const listener of this.refusalListeners) listener(entry, signal.message);
              this.discard(signal.commandId);
              if (!signal.recovering) this.notifyRefusal(signal.message, signal.warning);
            }
          }
          this.kick();
        };
      }
    }
    this.kick();
  }

  enqueue(command: NewClientCommand): Promise<EnqueueResult> {
    if (!this.isActive()) return Promise.resolve({ ok: false, error: "Command session ended" });
    if (!command.taskId && !command.projectId)
      return Promise.resolve({ ok: false, error: "Command scope is required" });
    const existing =
      this.overlay.get(command.commandId) ?? this.reservations.get(command.commandId);
    if (existing) {
      if (
        existing.kind !== command.kind ||
        existing.ownerRef !== command.ownerRef ||
        canonicalClientCommandPayload(existing.payload) !==
          canonicalClientCommandPayload(command.payload)
      )
        return Promise.resolve({ ok: false, error: "Command payload cannot change" });
      return (
        this.preparations.get(command.commandId) ??
        Promise.resolve({ ok: true, id: command.commandId })
      );
    }
    const twin = this.twin(command);
    if (twin)
      return (
        this.preparations.get(twin.commandId) ?? Promise.resolve({ ok: true, id: twin.commandId })
      );
    this.lastCreatedAt = Math.max(this.now(), this.lastCreatedAt + 1);
    const entry: CommandOverlayEntry = {
      ...command,
      queueKey: command.queueKey ?? this.queueKey(command),
      payload: structuredClone(command.payload),
      draft: command.draft ? structuredClone(command.draft) : undefined,
      requestHash: typeof command.requestHash === "string" ? command.requestHash : "",
      userId: this.options.userId,
      authGeneration: this.generation,
      createdAt: this.lastCreatedAt,
      state: "queued",
      attempts: 0,
      outcome: null,
      error: null,
    };
    this.dropped.delete(command.commandId);
    // Reserve the queue position before hashing without exposing an unsaved row.
    this.reservations.set(command.commandId, entry);
    const preparation = this.prepare(entry, command.requestHash);
    this.preparations.set(command.commandId, preparation);
    return preparation;
  }

  /** A live command with the same action, so a repeated click joins it. Chat may repeat text. */
  private twin(command: NewClientCommand): CommandOverlayEntry | undefined {
    if (command.kind === "sendCoordinatorInput") return undefined;
    const payload = canonicalClientCommandPayload(command.payload);
    return [...this.reservations.values(), ...this.overlay.getSnapshot()].find(
      (row) =>
        row.userId === this.options.userId &&
        row.kind === command.kind &&
        row.ownerRef === command.ownerRef &&
        row.taskId === command.taskId &&
        row.projectId === command.projectId &&
        (this.reservations.has(row.commandId) || this.live(row.commandId) !== undefined) &&
        canonicalClientCommandPayload(row.payload) === payload,
    );
  }

  /** Earliest start of a wait for a queue lock held by another tab, or null. */
  lockWaitSince = (): number | null =>
    this.lockWaits.size > 0 ? Math.min(...this.lockWaits.values()) : null;

  subscribeLockWait = (listener: () => void): (() => void) => {
    this.lockWaitListeners.add(listener);
    return () => {
      this.lockWaitListeners.delete(listener);
    };
  };

  private setLockWait(key: string, since?: number): void {
    if (since === undefined) {
      if (!this.lockWaits.delete(key)) return;
    } else this.lockWaits.set(key, since);
    for (const listener of this.lockWaitListeners) listener();
  }

  private async prepare(
    entry: CommandOverlayEntry,
    hash: string | Promise<string>,
  ): Promise<EnqueueResult> {
    try {
      const prepared = { ...entry, requestHash: await hash };
      if (!this.isActive() || this.dropped.has(entry.commandId))
        throw new Error("Command session ended");
      if (!(await this.storage.put(prepared)))
        throw new Error(
          "Could not save command on this device: browser storage (IndexedDB) is unavailable or the signed-in session changed",
        );
      if (!this.isActive() || this.dropped.has(entry.commandId)) {
        await this.storage.remove(entry.commandId, this.generation);
        throw new Error("Command session ended");
      }
      this.reservations.delete(entry.commandId);
      this.ready.add(entry.commandId);
      this.overlay.put(prepared);
      this.broadcast();
      this.kick();
      return { ok: true, id: entry.commandId };
    } catch (error) {
      const message = errorText(error, "Could not save command on this device");
      if (this.isActive()) this.options.notifyError?.(message);
      return { ok: false, error: message };
    } finally {
      this.reservations.delete(entry.commandId);
      this.preparations.delete(entry.commandId);
      this.kick();
    }
  }

  hasErrorNotifier(): boolean {
    return this.options.notifyError !== undefined;
  }

  onRefused(listener: (row: CommandRow, error: string) => void): () => void {
    this.refusalListeners.add(listener);
    return () => {
      this.refusalListeners.delete(listener);
    };
  }

  discard(commandId: string): void {
    void this.drop(commandId);
  }

  private async drop(commandId: string): Promise<void> {
    this.dropped.add(commandId);
    this.reservations.delete(commandId);
    this.ready.delete(commandId);
    this.retryAt.delete(commandId);
    this.overlay.remove(commandId);
    try {
      await this.storage.remove(commandId, this.generation);
      this.broadcast();
    } catch {
      /* Storage is unavailable; the local command stays dropped. */
    }
  }

  /**
   * Sends a refused chat command again as a new command: the server refuses a
   * resend of a command id whose start already failed. `preparation` is the
   * start the caller resolves now (current runtime, whether a start is still
   * needed); without it the refused row's own preparation is reused. Retries of
   * one command coalesce: in this tab on the running attempt, across tabs on a
   * per-command lock under which the refused row must still be stored, and is
   * removed before the lock is released.
   */
  retry(commandId: string, next?: { preparation?: JsonObject }): Promise<EnqueueResult> {
    const running = this.retries.get(commandId);
    if (running) return running;
    const attempt = this.retryRefused(commandId, next).finally(() => {
      this.retries.delete(commandId);
    });
    this.retries.set(commandId, attempt);
    return attempt;
  }

  private async retryRefused(
    commandId: string,
    next: { preparation?: JsonObject } | undefined,
  ): Promise<EnqueueResult> {
    let result: EnqueueResult = { ok: false, error: "Only a refused command can be retried" };
    const lock = this.options.lock ?? withCommandSenderLock;
    await lock(`${COMMAND_SENDER_LOCK}:retry:${commandId}`, async () => {
      const entry = this.live(commandId);
      if (entry?.state !== "refused") return;
      const stored = (await this.storage.read(this.options.userId)).find(
        (row) => row.commandId === commandId,
      );
      if (stored?.state !== "refused") {
        result = { ok: false, error: "This message was already retried" };
        return;
      }
      const nextId = crypto.randomUUID();
      const payload = { ...entry.payload, commandId: nextId };
      const preparation = next ? next.preparation : entry.preparation;
      result = await this.enqueue({
        commandId: nextId,
        kind: entry.kind,
        taskId: entry.taskId,
        projectId: entry.projectId,
        queueKey: entry.queueKey,
        ownerRef: entry.ownerRef,
        payload,
        preparation: preparation ? { ...preparation, commandId: crypto.randomUUID() } : undefined,
        draft: entry.draft,
        surface: entry.surface,
        label: entry.label,
        requestHash: browserCommandRequestHash(payload),
      });
      if (result.ok) await this.drop(commandId);
    });
    return result;
  }

  stop(): void {
    this.active = false;
    this.started = false;
    clearTimeout(this.timer);
    this.drainAbort?.abort();
    for (const key of [...this.lockWaits.keys()]) this.setLockWait(key);
    this.unsubscribeReset?.();
    this.unsubscribeSettlement?.();
    if (typeof window !== "undefined") window.removeEventListener("online", this.online);
    this.channel?.close();
  }

  private online = (): void => {
    for (const row of this.overlay.getSnapshot()) {
      this.retryAt.set(row.commandId, 0);
    }
    this.kick();
  };

  private isActive(): boolean {
    return this.active && isClientCacheGeneration(this.generation);
  }

  private live(commandId: string): CommandOverlayEntry | undefined {
    if (!this.isActive() || this.dropped.has(commandId)) return undefined;
    return this.overlay.get(commandId);
  }

  private broadcast(): void {
    this.channel?.postMessage({ type: "changed" } satisfies CommandOutboxSignal);
  }

  private kick(): void {
    if (!this.isActive()) return;
    if (this.running) {
      this.rerun = true;
      this.wakeDrain?.();
      return;
    }
    clearTimeout(this.timer);
    this.running = true;
    void this.drain()
      .catch(() => {
        /* Retry lock/storage failures on the next tick. */
      })
      .finally(() => {
        this.running = false;
        if (!this.isActive()) return;
        if (this.rerun) {
          this.rerun = false;
          this.kick();
        } else {
          const pending = this.overlay
            .getSnapshot()
            .filter(
              (row) =>
                row.userId === this.options.userId &&
                row.state !== "accepted" &&
                row.state !== "refused",
            );
          if (pending.length === 0) return;
          const delay = Math.max(
            1000,
            Math.min(
              ...pending.map(
                (row) =>
                  (this.retryAt.get(row.commandId) ?? row.nextAttemptAt ?? this.now()) - this.now(),
              ),
            ),
          );
          this.timer = setTimeout(() => {
            this.kick();
          }, delay);
        }
      });
  }

  /** Syncs the overlay with storage, skipping commands another worker of this tab owns. */
  private async restore(ownKey?: string): Promise<void> {
    let rows: CommandRow[];
    try {
      rows = await this.storage.read(this.options.userId);
    } catch {
      return;
    }
    if (!this.isActive()) return;
    // Read ownership after the storage read: a worker may have claimed rows meanwhile.
    const inFlight = this.inFlightIds(ownKey);
    const retained: CommandRow[] = [];
    for (const row of rows) {
      if (RETIRED_MANAGER_KINDS.has(row.kind) || row.queueKey?.startsWith("manager:")) {
        await this.drop(row.commandId);
        this.options.notifyError?.("Message not sent");
      } else retained.push(row);
    }
    rows = retained;
    const ids = new Set(rows.map((row) => row.commandId));
    for (const entry of this.overlay.getSnapshot()) {
      if (inFlight.has(entry.commandId)) continue;
      if (
        entry.userId === this.options.userId &&
        this.ready.has(entry.commandId) &&
        !ids.has(entry.commandId)
      ) {
        this.overlay.remove(entry.commandId);
        this.ready.delete(entry.commandId);
      }
    }
    for (const stored of rows) {
      const row = stored;
      if (
        inFlight.has(row.commandId) ||
        this.reservations.has(row.commandId) ||
        this.dropped.has(row.commandId)
      )
        continue;
      const existing = this.overlay.get(row.commandId);
      if (existing && this.ready.has(row.commandId)) {
        this.overlay.put({
          ...row,
          authGeneration: this.generation,
          outcomeResolvedAt: existing.outcomeResolvedAt ?? (row.outcome ? this.now() : undefined),
        });
        continue;
      }
      const entry: CommandOverlayEntry = {
        ...row,
        authGeneration: this.generation,
        outcomeResolvedAt: row.outcome ? this.now() : undefined,
      };
      this.overlay.put(entry);
      if (!this.live(row.commandId)) continue;
      this.ready.add(row.commandId);
      if (row.state !== "refused") this.restoring.add(row.commandId);
    }
  }

  private queueKey(
    row: Pick<CommandRow, "queueKey" | "kind" | "projectId" | "taskId" | "ownerRef">,
  ): string {
    if (row.queueKey) return row.queueKey;
    return row.taskId ? `task:${row.taskId}` : `project:${row.projectId ?? row.ownerRef}`;
  }

  private inFlightIds(exceptKey?: string): Set<string> {
    return new Set([...this.inFlight].flatMap(([key, ids]) => (key === exceptKey ? [] : [...ids])));
  }

  /** Unaccepted live commands and reservations grouped by queue, each in createdAt order. */
  private pendingQueues(): Map<string, CommandOverlayEntry[]> {
    const queues = new Map<string, CommandOverlayEntry[]>();
    for (const row of [...this.overlay.getSnapshot(), ...this.reservations.values()].sort(
      (a, b) => a.createdAt - b.createdAt,
    )) {
      if (
        row.userId !== this.options.userId ||
        (!this.live(row.commandId) && !this.reservations.has(row.commandId))
      )
        continue;
      // A retained refusal is never sent again; later commands in its queue still run.
      if (row.state === "accepted" || row.state === "refused") continue;
      const key = this.queueKey(row);
      const queue = queues.get(key) ?? [];
      queue.push(row);
      queues.set(key, queue);
    }
    return queues;
  }

  private async drain(): Promise<void> {
    const active = new Set<string>();
    const workers = new Set<Promise<void>>();
    const abort = new AbortController();
    this.drainAbort = abort;
    // Queues paused on hashing or backoff run again after the next wake.
    const processed = new Map<string, number>();
    let wakeVersion = 0;
    let wake: (() => void) | undefined;
    const changed = () =>
      new Promise<void>((resolve) => {
        wake = resolve;
      });
    let nextChange = changed();
    this.wakeDrain = () => {
      wakeVersion++;
      wake?.();
    };
    try {
      while (this.isActive()) {
        await this.restore();
        if (!this.isActive()) break;
        const queues = this.pendingQueues();
        for (const key of queues.keys()) {
          if (active.has(key) || processed.get(key) === wakeVersion) continue;
          processed.set(key, wakeVersion);
          active.add(key);
          const worker = this.runQueue(key, abort.signal)
            .catch(() => {
              /* Retry an interrupted queue on the next tick. */
            })
            .finally(() => {
              active.delete(key);
              workers.delete(worker);
              wake?.();
            });
          workers.add(worker);
        }
        if (workers.size === 0) break;
        let retryDelay = Infinity;
        for (const [key, rows] of queues) {
          if (active.has(key)) continue;
          const row = rows[0];
          if (!row || !this.ready.has(row.commandId)) continue;
          const due = this.retryAt.get(row.commandId) ?? row.nextAttemptAt ?? 0;
          if (due > this.now()) retryDelay = Math.min(retryDelay, due - this.now());
        }
        // Backoff for an idle queue continues while another queue has a held send.
        const retryTimer = Number.isFinite(retryDelay)
          ? setTimeout(() => this.wakeDrain?.(), retryDelay)
          : undefined;
        try {
          await nextChange;
        } finally {
          clearTimeout(retryTimer);
        }
        nextChange = changed();
      }
    } finally {
      this.wakeDrain = undefined;
      await Promise.all(workers);
      if (this.drainAbort === abort) this.drainAbort = undefined;
    }
  }

  /**
   * Sends one queue under its own cross-tab lock, so a slow queue never holds
   * another. Rows are re-read after the grant: another tab may have sent them.
   */
  private async runQueue(key: string, signal: AbortSignal): Promise<void> {
    const lock = this.options.lock ?? withCommandSenderLock;
    this.setLockWait(key, this.now());
    try {
      await lock(
        `${COMMAND_SENDER_LOCK}:${key}`,
        async () => {
          this.setLockWait(key);
          if (!this.isActive()) return;
          await this.restore(key);
          if (!this.isActive()) return;
          const rows = this.pendingQueues().get(key) ?? [];
          this.inFlight.set(key, new Set(rows.map((row) => row.commandId)));
          await this.drainQueue(rows);
        },
        signal,
      );
    } finally {
      this.inFlight.delete(key);
      this.setLockWait(key);
    }
  }

  /** Bounds a transport call: past the deadline it aborts and rejects as unknown. */
  private bounded<T>(call: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const abort = new AbortController();
    let pending: Promise<T>;
    try {
      pending = call(abort.signal);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new CommandTimeoutError();
        abort.abort(error);
        reject(error);
      }, this.options.deadlineMs ?? COMMAND_TRANSPORT_DEADLINE_MS);
    });
    return Promise.race([pending, deadline]).finally(() => {
      clearTimeout(timer);
    });
  }

  private async drainQueue(rows: CommandOverlayEntry[]): Promise<void> {
    for (const row of rows) {
      if (this.reservations.has(row.commandId)) return;
      if (!this.live(row.commandId)) continue;
      if (!this.ready.has(row.commandId)) return;
      const restoring = this.restoring.delete(row.commandId);
      if (!restoring && (this.retryAt.get(row.commandId) ?? row.nextAttemptAt ?? 0) > this.now()) {
        return;
      }
      const latest = this.live(row.commandId);
      if (!latest) continue;
      // Any earlier attempt may have committed: an unknown outcome, a reload, or another tab
      // that sent the row and closed. Resend only after lookup finds nothing.
      if (restoring || latest.hadUnknownAttempt || latest.attempts > 0) {
        try {
          const found = await this.admit(latest, (signal) =>
            this.options.transport.lookup(latest, signal),
          );
          if (found || !this.live(row.commandId)) continue;
          this.retryAt.set(row.commandId, 0);
        } catch (error) {
          await this.failed(row.commandId, error as Error);
          return;
        }
      }
      const current = this.live(row.commandId);
      if (!current) continue;
      const sending = { ...current, state: "sending" as const, attempts: current.attempts + 1 };
      this.overlay.put(sending);
      await this.save(sending);
      if (!this.live(row.commandId)) continue;
      try {
        await this.admit(sending, (signal) => this.options.transport.send(sending, signal));
      } catch (error) {
        await this.failed(row.commandId, error as Error);
        if (this.live(row.commandId)) return;
      }
    }
  }

  /**
   * One bounded transport call, then acceptance of the outcome it returns.
   * The outcome is announced once the row is stored as accepted, or when
   * surface evidence settled the row during the call or the accept, since
   * transcript evidence can arrive before the response. A discard in any tab,
   * a refusal or a stopped session announces nothing. Resolves whether an
   * outcome came back.
   */
  private async admit(
    row: CommandRow,
    call: (signal: AbortSignal) => Promise<ClientCommandOutcome | null>,
  ): Promise<boolean> {
    const tracked = { settled: false };
    this.transporting.set(row.commandId, tracked);
    try {
      const outcome = await this.bounded(call);
      if (!outcome) return false;
      if (outcome.state === "refused") {
        await this.failed(
          row.commandId,
          Object.assign(new Error(outcome.refusal ?? "Command did not start"), {
            data: { commandOutcome: "refused" },
          }),
        );
        return true;
      }
      const accepted = await this.accept(row.commandId, outcome);
      if (this.isActive() && (accepted || tracked.settled))
        this.options.notifyAccepted?.(row, outcome);
      return true;
    } finally {
      if (this.transporting.get(row.commandId) === tracked) this.transporting.delete(row.commandId);
    }
  }

  /** Resolves true once the outcome is stored and shown on the live row. */
  private async accept(commandId: string, outcome: ClientCommandOutcome): Promise<boolean> {
    const entry = this.live(commandId);
    if (!entry) return false;
    const accepted = { ...entry, state: "accepted" as const, outcome, error: null };
    // Store the outcome before evidence can remove its row.
    await this.save(accepted);
    if (!this.live(commandId)) return false;
    this.overlay.accept(commandId, outcome, this.now());
    this.broadcast();
    return true;
  }

  private notifyRefusal(message: string, warning: boolean | undefined): void {
    const notify = warning
      ? (this.options.notifyWarning ?? this.options.notifyError)
      : this.options.notifyError;
    notify?.(message);
  }

  private async failed(commandId: string, error: Error): Promise<void> {
    const entry = this.live(commandId);
    if (!entry) return;
    const failure = this.options.transport.failure(error);
    if (failure.refused && retainsRefusal(entry)) {
      const refused = { ...entry, state: "refused" as const, error: failure.message };
      this.retryAt.delete(commandId);
      this.overlay.put(refused);
      await this.save(refused);
      this.broadcast();
      return;
    }
    if (failure.refused) {
      if (!failure.recovering)
        for (const listener of this.refusalListeners) listener(entry, failure.message);
      this.channel?.postMessage({
        type: "refused",
        commandId,
        requestHash: entry.requestHash,
        message: failure.message,
        ...(failure.recovering ? { recovering: true } : {}),
        ...(failure.warning ? { warning: true } : {}),
      } satisfies CommandOutboxSignal);
      this.discard(commandId);
      if (!failure.recovering) this.notifyRefusal(failure.message, failure.warning);
      return;
    }
    const nextAttemptAt = this.now() + commandRetryDelay(entry.attempts);
    const pending = {
      ...entry,
      state: "unknown" as const,
      error: failure.message,
      nextAttemptAt,
      hadUnknownAttempt: true,
    };
    this.overlay.put(pending);
    await this.save(pending);
    this.retryAt.set(commandId, nextAttemptAt);
  }

  private async save(entry: CommandOverlayEntry): Promise<void> {
    if (!this.live(entry.commandId)) return;
    try {
      const stored = await (this.storage.update?.(entry) ?? this.storage.put(entry));
      if (!stored && this.storage.update) {
        this.discard(entry.commandId);
        return;
      }
      if (!this.live(entry.commandId)) {
        if (this.overlay.get(entry.commandId) && !this.dropped.has(entry.commandId)) return;
        await this.storage.remove(entry.commandId, this.generation);
        return;
      }
    } catch {
      // Keep the persisted request available for lookup after reload.
    }
  }
}
