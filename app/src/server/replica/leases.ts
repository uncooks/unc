import { runWithTickWatchdog } from "@/server/lib/tick-watchdog";
import superjson from "superjson";
import { z } from "zod";
import { replicaValueSchema, type ReplicaValue, type ReplicaTransport } from "./transport";

export const REPLICA_REFRESH_WATCHDOG_MS = 10_000;
export const REPLICA_LEASE_MS = 15_000;
export const REPLICA_HEARTBEAT_MS = 5000;
const leaseSchema = z.object({
  owner: z.uuid(),
  token: z.string(),
  sequence: z.number().int().nonnegative(),
  value: replicaValueSchema,
});
export interface ReplicaLease<T> {
  owner: string;
  token: string;
  sequence: number;
  value: T;
}

/** Leased discovery is a routing hint; dispatch still checks durable authority. */
export class ReplicaLeases<T> {
  private readonly local = new Map<string, string>();
  private readonly cache = new Map<string, { lease: ReplicaLease<T>; expiresAt: number }>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private refreshing: Promise<void> | undefined;
  private dispose: (() => void)[] = [];
  private revision = 0;
  private refreshGeneration = 0;
  private discovered = false;
  private recoveredAt: number | undefined;
  constructor(
    private readonly transport: ReplicaTransport,
    private readonly namespace: string,
    private readonly parse: (value: ReplicaValue) => T,
  ) {}

  private decode(text: string): ReplicaLease<T> {
    const lease = leaseSchema.parse(superjson.parse(text));
    return { ...lease, value: this.parse(lease.value) };
  }
  get(key: string): ReplicaLease<T> | undefined {
    const item = this.cache.get(key);
    if (item && item.expiresAt > Date.now()) return item.lease;
    return undefined;
  }
  /**
   * Whether the cache reflects a full discovery. After an interruption, an empty
   * scan proves nothing until a healthy owner has had one lease TTL to
   * re-advertise; this is a minimum recovery grace, not a guarantee.
   */
  get synced(): boolean {
    return this.discovered && this.transport.isReady;
  }
  entries(): [string, ReplicaLease<T>][] {
    const entries: [string, ReplicaLease<T>][] = [];
    for (const key of this.cache.keys()) {
      const lease = this.get(key);
      if (lease) entries.push([key, lease]);
    }
    return entries;
  }
  async start(): Promise<void> {
    this.dispose.push(
      this.transport.handle(`lease:${this.namespace}`, () => this.refresh().then(() => undefined)),
    );
    this.dispose.push(
      this.transport.onState((ready) => {
        if (!ready) {
          this.discovered = false;
          this.recoveredAt = undefined;
          for (const [key, item] of this.cache)
            if (item.lease.owner !== this.transport.id) this.cache.delete(key);
        } else {
          this.recoveredAt = Date.now();
          void this.refresh().catch(() => undefined);
        }
      }),
    );
    await this.refresh();
    this.timer = setInterval(() => {
      void this.refresh().catch(() => undefined);
    }, REPLICA_HEARTBEAT_MS);
    this.timer.unref();
  }
  async set(
    key: string,
    token: string,
    sequence: number,
    value: T,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const lease: ReplicaLease<T> = { owner: this.transport.id, token, sequence, value };
    const encoded = superjson.stringify(lease);
    if (this.transport.io) {
      const redisKey = `${this.namespace}:${key}`;
      for (;;) {
        const old = await this.transport.io.read(redisKey);
        signal?.throwIfAborted();
        if (old) {
          const existing = this.decode(old);
          if (
            existing.sequence > sequence ||
            (existing.sequence === sequence &&
              (existing.token !== token || existing.owner !== this.transport.id))
          )
            return false;
        }
        if (await this.transport.io.compare(redisKey, old, encoded, REPLICA_LEASE_MS)) break;
      }
    }
    signal?.throwIfAborted();
    this.revision++;
    this.local.set(key, encoded);
    this.cache.set(key, {
      lease,
      expiresAt: this.transport.io ? Date.now() + REPLICA_LEASE_MS : Infinity,
    });
    await this.transport.broadcast(`lease:${this.namespace}`, { key }).catch(() => undefined);
    return true;
  }
  async remove(key: string, token: string): Promise<void> {
    const local = this.local.get(key);
    if (!local || this.decode(local).token !== token) return;
    this.revision++;
    this.local.delete(key);
    if (
      this.cache.get(key)?.lease.token === token &&
      this.cache.get(key)?.lease.owner === this.transport.id
    )
      this.cache.delete(key);
    if (this.transport.io)
      await this.transport.io.compare(`${this.namespace}:${key}`, local, null, REPLICA_LEASE_MS);
    await this.transport.broadcast(`lease:${this.namespace}`, { key }).catch(() => undefined);
  }
  private refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    const generation = ++this.refreshGeneration;
    const thisRun = runWithTickWatchdog(
      { name: `replica leases ${this.namespace}`, deadlineMs: REPLICA_REFRESH_WATCHDOG_MS },
      (signal) => this.refreshOnce(signal, generation),
    ).finally(() => {
      if (this.refreshing === thisRun) this.refreshing = undefined;
    });
    this.refreshing = thisRun;
    return thisRun;
  }
  private async refreshOnce(signal: AbortSignal, generation: number): Promise<void> {
    const current = () =>
      !signal.aborted && generation === this.refreshGeneration && this.transport.isReady;
    const io = this.transport.io;
    if (!io || !this.transport.isReady) return;
    for (const [key, text] of this.local) {
      const refreshed = await io.compare(`${this.namespace}:${key}`, text, text, REPLICA_LEASE_MS);
      if (!current()) return;
      // An expired or replaced lease requires an explicit new authority check.
      if (!refreshed && this.local.get(key) === text) this.local.delete(key);
    }
    const revision = this.revision;
    const scanStarted = Date.now();
    const discovered = new Map<string, { lease: ReplicaLease<T>; expiresAt: number }>();
    const prefix = `${this.namespace}:`;
    const present = new Set<string>();
    for (const fullKey of await io.keys(prefix)) {
      if (!current()) return;
      const started = Date.now();
      const stored = await io.readLease(fullKey);
      if (!current()) return;
      if (!stored) continue;
      const key = fullKey.slice(prefix.length);
      const lease = this.decode(stored.value);
      present.add(key);
      discovered.set(key, { lease, expiresAt: started + stored.ttlMs });
    }
    if (!current() || this.revision !== revision) return;
    for (const [key, entry] of discovered) this.cache.set(key, entry);
    for (const key of this.cache.keys()) if (!present.has(key)) this.cache.delete(key);
    if (this.recoveredAt === undefined || scanStarted >= this.recoveredAt + REPLICA_LEASE_MS)
      this.discovered = true;
  }
  async close(): Promise<void> {
    // A closed cache is not evidence of absence; relayed waits still drain.
    this.discovered = false;
    ++this.refreshGeneration;
    clearInterval(this.timer);
    for (const dispose of this.dispose) dispose();
    this.dispose = [];
    await this.refreshing?.catch(() => undefined);
    for (const [key, text] of this.local) {
      await this.transport.io
        ?.compare(`${this.namespace}:${key}`, text, null, REPLICA_LEASE_MS)
        .catch(() => undefined);
    }
    this.local.clear();
    this.cache.clear();
  }
}
