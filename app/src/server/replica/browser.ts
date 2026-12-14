import { runWithTickWatchdog } from "@/server/lib/tick-watchdog";
import { randomUUID } from "node:crypto";
import { and, inArray, lte } from "drizzle-orm";
import { z } from "zod";
import { userSignalSchema } from "@/lib/user-event-wire";
import type { AppDb } from "@/server/db/client";
import { replicaPublicationRecoveries } from "@/server/db/schema";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import { assertRuntimeIoOutsideTransaction } from "@/server/db/transaction-scope";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { ReplicaTransport, replicaValueSchema } from "./transport";
import { ReplicaLeases, REPLICA_REFRESH_WATCHDOG_MS } from "./leases";
import { publishInPublicationBatch } from "./publication-batch";

const witnessSchema = z.object({
  agentId: z.string(),
  runtimeId: z.string(),
  executionGeneration: z.number(),
  turnIncarnationId: z.string(),
});
const ptySchema = z.object({ source: witnessSchema, data: z.string().max(1_048_576) });
const viewerSchema = z.array(z.string());
const viewerUpdateSchema = z.object({
  sequence: z.number().int().nonnegative(),
  viewers: viewerSchema,
});
export const browserMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("task-event"), taskId: z.string(), eventId: z.string() }),
  z.object({ type: z.literal("task-raw"), taskId: z.string(), text: z.string() }),
  z.object({
    type: z.literal("task-verbosity"),
    taskId: z.string(),
    texts: z.object({ concise: z.string(), verbose: z.string() }),
  }),
  z.object({
    type: z.literal("user"),
    accountId: z.string(),
    recipient: z.string().optional(),
    signal: userSignalSchema,
  }),
  z.object({ type: z.literal("notices"), accountId: z.string().optional() }),
  z.object({
    type: z.literal("former-members"),
    accountId: z.string(),
    userIds: z.array(z.string()),
  }),
]);
export type BrowserMessage = z.infer<typeof browserMessageSchema>;
export type ReplicaPty = z.infer<typeof ptySchema>;
export interface BrowserPublicationPort {
  enabled: boolean;
  publish(db: AppDb, message: BrowserMessage): Promise<void>;
  publishInTransaction(tx: AppDbOrTx, message: BrowserMessage): Promise<void>;
  pty(value: ReplicaPty): void;
  hasRemotePtyViewer(agentId: string): boolean;
  syncPtyViewers(): Promise<void>;
  viewersChanged(): void;
}
export interface BrowserReplicaDelivery {
  deliver(message: BrowserMessage): Promise<void>;
  pty(value: ReplicaPty): void;
  reconnect(): void;
  localPtyViewers(): string[];
}

/** Browser frames have durable resync markers; stream bytes use loss/close semantics. */
export class BrowserPublications implements BrowserPublicationPort {
  get enabled(): boolean {
    return this.transport.enabled;
  }
  private readonly viewers: ReplicaLeases<string[]>;
  private dispose: (() => void)[] = [];
  private timer: ReturnType<typeof setInterval> | undefined;
  private recovering: object | null = null;
  private recoveryGeneration = 0;
  private interrupted = false;
  private lastReconnect = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private viewerSequence = 0;
  private readonly remoteViewers = new Map<
    string,
    { sequence: number; viewers: string[]; expires: number }
  >();
  constructor(
    private readonly db: AppDb,
    readonly transport: ReplicaTransport,
    private readonly delivery: BrowserReplicaDelivery,
  ) {
    this.viewers = new ReplicaLeases(transport, "pty-viewers", (value) =>
      viewerSchema.parse(value),
    );
  }
  async start(): Promise<void> {
    if (!this.enabled) return;
    this.dispose.push(
      this.transport.handle("browser", async (value) => {
        try {
          await this.delivery.deliver(browserMessageSchema.parse(value));
        } catch {
          // PUBLISH success cannot prove receiver delivery. Reconnect also recovers DB failures.
          this.reconnect();
        }
        return undefined;
      }),
    );
    this.dispose.push(
      this.transport.handle("browser-recovery", () => {
        this.reconnect();
        return Promise.resolve(undefined);
      }),
    );
    this.dispose.push(
      // A late publication is lost to this replica like an undelivered one.
      this.transport.onDroppedEvent((topic) => {
        if (topic === "browser" || topic === "browser-recovery") this.reconnect();
      }),
    );
    this.dispose.push(
      this.transport.handle("pty", (value) => {
        this.delivery.pty(ptySchema.parse(value));
        return Promise.resolve(undefined);
      }),
    );
    this.dispose.push(
      this.transport.onState((ready) => {
        if (!ready) {
          this.interrupted = true;
          return;
        }
        if (this.interrupted) {
          this.interrupted = false;
          this.reconnect();
        }
        void this.refreshViewers().catch(() => undefined);
      }),
    );
    this.dispose.push(
      this.transport.handle("pty-viewers-sync", (value, origin) => {
        const update = viewerUpdateSchema.parse(value);
        if ((this.remoteViewers.get(origin)?.sequence ?? -1) < update.sequence)
          this.remoteViewers.set(origin, { ...update, expires: Date.now() + 15_000 });
        return Promise.resolve(undefined);
      }),
    );
    await this.viewers.start();
    await this.refreshViewers();
    this.timer = setInterval(() => {
      void this.recover().catch(() => undefined);
      void this.refreshViewers().catch(() => undefined);
    }, 5000);
    this.timer.unref();
  }
  private reconnect(): void {
    if (this.stopped) return;
    const remaining = 2000 - (Date.now() - this.lastReconnect);
    if (remaining > 0) {
      this.reconnectTimer ??= setTimeout(() => {
        this.reconnectTimer = undefined;
        this.reconnect();
      }, remaining);
      return;
    }
    this.lastReconnect = Date.now();
    this.delivery.reconnect();
  }
  async publish(db: AppDb, message: BrowserMessage): Promise<void> {
    if (!this.enabled) return;
    assertRuntimeIoOutsideTransaction("browser publication");
    await publishInPublicationBatch(db, (deadline) =>
      this.transport.broadcast("browser", replicaValueSchema.parse(message), deadline),
    );
  }
  publishInTransaction(tx: AppDbOrTx, message: BrowserMessage): Promise<void> {
    if (!this.enabled) return Promise.resolve();
    if (
      !collectPostcommitPublication(tx, `replica:${randomUUID()}`, (db) =>
        this.publish(db, message),
      )
    ) {
      throw new Error("Replica publication requires the root transaction's postcommit collection");
    }
    return Promise.resolve();
  }
  async recover(): Promise<void> {
    if (this.recovering || !this.transport.isReady || this.stopped) return;
    const thisRun = {};
    this.recovering = thisRun;
    const generation = ++this.recoveryGeneration;
    try {
      await runWithTickWatchdog(
        { name: "browser replica recovery", deadlineMs: REPLICA_REFRESH_WATCHDOG_MS },
        async (signal) => {
          const current = () =>
            !signal.aborted && generation === this.recoveryGeneration && !this.stopped;
          const cutoff = new Date();
          const rows = await this.db
            .select({ id: replicaPublicationRecoveries.id })
            .from(replicaPublicationRecoveries)
            .where(lte(replicaPublicationRecoveries.deadline, cutoff))
            .limit(500);
          if (!current() || !rows.length) return;
          await this.transport.broadcast("browser-recovery", { ids: rows.map((row) => row.id) });
          if (!current()) return;
          this.reconnect();
          await this.db.delete(replicaPublicationRecoveries).where(
            and(
              inArray(
                replicaPublicationRecoveries.id,
                rows.map((row) => row.id),
              ),
              lte(replicaPublicationRecoveries.deadline, cutoff),
            ),
          );
        },
      );
    } finally {
      if (this.recovering === thisRun) this.recovering = null;
    }
  }
  pty(value: ReplicaPty): void {
    if (!this.enabled) return;
    void this.transport.broadcast("pty", value).catch(() => {
      this.reconnect();
    });
  }
  private async refreshViewers(): Promise<void> {
    if (this.stopped || !this.transport.isReady) return;
    await this.viewers.set(
      this.transport.id,
      this.transport.id,
      0,
      this.delivery.localPtyViewers(),
    );
  }
  private viewerUpdate() {
    return { sequence: ++this.viewerSequence, viewers: this.delivery.localPtyViewers() };
  }
  viewersChanged(): void {
    if (!this.enabled || this.stopped) return;
    void this.transport.broadcast("pty-viewers-sync", this.viewerUpdate()).catch(() => undefined);
  }
  /** Admit pending viewers at every live replica before sending their start command. */
  async syncPtyViewers(): Promise<void> {
    if (!this.enabled) return;
    const io = this.transport.io;
    if (!io || !this.transport.isReady) throw new Error("PTY viewer discovery unavailable");
    const update = this.viewerUpdate();
    const deadline = Date.now() + 5000;
    for (const key of await io.keys("pty-viewers:")) {
      const peer = key.slice("pty-viewers:".length);
      if (peer === this.transport.id || !(await io.readLease(key))) continue;
      await this.transport.request(peer, "pty-viewers-sync", update, deadline);
    }
  }
  hasRemotePtyViewer(agentId: string): boolean {
    // Before distributed discovery is ready, suppress unsolicited geometry changes.
    if (this.enabled && !this.transport.isReady) return true;
    for (const [peer, update] of this.remoteViewers) {
      if (update.expires <= Date.now()) this.remoteViewers.delete(peer);
      else if (update.viewers.includes(agentId)) return true;
    }
    return this.viewers
      .entries()
      .some(([, lease]) => lease.owner !== this.transport.id && lease.value.includes(agentId));
  }
  async close(): Promise<void> {
    this.stopped = true;
    ++this.recoveryGeneration;
    clearInterval(this.timer);
    clearTimeout(this.reconnectTimer);
    for (const dispose of this.dispose) dispose();
    this.dispose = [];
    await this.viewers.close();
  }
}

const disabled: BrowserPublicationPort = {
  enabled: false,
  publish: () => Promise.resolve(),
  publishInTransaction: () => Promise.resolve(),
  pty: () => undefined,
  hasRemotePtyViewer: () => false,
  syncPtyViewers: () => Promise.resolve(),
  viewersChanged: () => undefined,
};
const globals = globalThis as { __browserPublications?: BrowserPublicationPort };
export function browserPublications(): BrowserPublicationPort {
  return globals.__browserPublications ?? disabled;
}
export function installBrowserPublications(port: BrowserPublicationPort): void {
  globals.__browserPublications = port;
}
