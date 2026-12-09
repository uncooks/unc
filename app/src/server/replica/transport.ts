import { randomUUID } from "node:crypto";
import superjson from "superjson";
import { z } from "zod";

export const REPLICA_MAX_BYTES = 16 * 1024 * 1024;
export const REPLICA_MAX_PENDING = 1024;
export const REPLICA_MAX_QUEUED_BYTES = 32 * 1024 * 1024;
const MAX_REQUEST_MS = 10 * 60_000;
export type ReplicaValue =
  | null
  | undefined
  | boolean
  | number
  | string
  | Date
  | ReplicaValue[]
  | { [key: string]: ReplicaValue };
export const replicaValueSchema: z.ZodType<ReplicaValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.undefined(),
    z.boolean(),
    z.number(),
    z.string(),
    z.date(),
    z.array(replicaValueSchema),
    z.record(z.string(), replicaValueSchema),
  ]),
);

const envelopeSchema = z.object({
  v: z.literal(1),
  origin: z.uuid(),
  target: z.uuid().optional(),
  id: z.uuid(),
  kind: z.enum(["event", "request", "reply"]),
  topic: z.string().min(1).max(128),
  deadline: z.number(),
  body: z.string().max(REPLICA_MAX_BYTES),
  failed: z.boolean().optional(),
});
type Envelope = z.infer<typeof envelopeSchema>;
export type ReplicaLane = "control" | "preview";
export type ReplicaHandler = (
  value: ReplicaValue,
  origin: string,
  deadline: number,
) => Promise<ReplicaValue>;

export interface ReplicaIo {
  start(receive: (text: string) => void, state: (ready: boolean) => void): Promise<void>;
  publish(text: string, lane: ReplicaLane, deadline: number): Promise<void>;
  close(): Promise<void>;
  /** Exact-value CAS with server-side expiry. */
  compare(
    key: string,
    expected: string | null,
    value: string | null,
    ttlMs: number,
    validUntil?: number,
  ): Promise<boolean>;
  registerCompletion(
    key: string,
    origin: string,
    value: string,
    expiresAt: number,
    capacity: number,
  ): Promise<"registered" | "existing" | "full" | "expired">;
  time(): Promise<number>;
  read(key: string): Promise<string | null>;
  readLease(key: string): Promise<{ value: string; ttlMs: number } | null>;
  keys(prefix: string): Promise<string[]>;
  /** Atomic fixed-rule counter on the shared clock; `full` when a new bucket exceeds `capacity` live buckets. */
  consumeRateLimit(
    key: string,
    windowMs: number,
    max: number,
    capacity: number,
  ): Promise<{ allowed: boolean; retryAfterMs: number } | "full">;
}

export class ReplicaUnavailableError extends Error {
  constructor() {
    super("Replica transport is unavailable");
    this.name = "ReplicaUnavailableError";
  }
}
export class ReplicaReplyLostError extends Error {
  constructor() {
    super("Replica reply was lost; dispatch may have occurred");
    this.name = "ReplicaReplyLostError";
  }
}
export class ReplicaRemoteError extends Error {
  constructor(public readonly detail: ReplicaValue) {
    super("Remote replica refused the request");
    this.name = "ReplicaRemoteError";
  }
}

interface Pending {
  peer: string;
  topic: string;
  resolve(value: ReplicaValue): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

/** One instance per process; factories let tests run independent replicas. */
export class ReplicaTransport {
  readonly id: string;
  private ready = false;
  private closed = false;
  private queuedBytes = 0;
  private receivedBytes = 0;
  private eventBytes = 0;
  private activeEvents = 0;
  private readonly handlers = new Map<string, ReplicaHandler>();
  private readonly listeners = new Set<(ready: boolean) => void>();
  private readonly droppedListeners = new Set<(topic: string) => void>();
  private readonly pending = new Map<string, Pending>();
  /** Admitted inbound requests until their reply is published (or provably cannot be). */
  private readonly inbound = new Set<Promise<void>>();
  /** Outbound requests until their reply, failure or deadline settles them. */
  private readonly outbound = new Set<Promise<void>>();
  private readonly received = new Map<
    string,
    { text: string; reply: Promise<Envelope>; timer: ReturnType<typeof setTimeout> }
  >();

  constructor(
    readonly io: ReplicaIo | null,
    id: string = randomUUID(),
  ) {
    this.id = id;
  }
  get enabled(): boolean {
    return this.io !== null;
  }
  get isReady(): boolean {
    return this.ready && !this.closed;
  }

  onState(listener: (ready: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  /**
   * Called with the topic of a well-formed event for a registered topic that
   * arrived outside its delivery window (already past its deadline, or with a
   * deadline beyond `MAX_REQUEST_MS`, as clock skew between replicas yields).
   * The publisher counts such an event as sent, so the receiver owns its
   * recovery; readiness is untouched because the bus itself is healthy.
   */
  onDroppedEvent(listener: (topic: string) => void): () => void {
    this.droppedListeners.add(listener);
    return () => this.droppedListeners.delete(listener);
  }
  handle(topic: string, handler: ReplicaHandler): () => void {
    if (this.handlers.has(topic)) throw new Error(`Duplicate replica handler: ${topic}`);
    this.handlers.set(topic, handler);
    return () => {
      if (this.handlers.get(topic) === handler) this.handlers.delete(topic);
    };
  }
  private setReady(ready: boolean): void {
    if (this.closed || this.ready === ready) return;
    this.ready = ready;
    if (!ready) {
      for (const [id, p] of this.pending) {
        clearTimeout(p.timer);
        this.pending.delete(id);
        p.reject(new ReplicaReplyLostError());
      }
    }
    for (const listener of this.listeners) listener(ready);
  }
  async start(): Promise<void> {
    if (this.closed) throw new ReplicaUnavailableError();
    // With Redis, readiness is whatever the io reports: a lane lost during
    // startup leaves the transport unready until its replacement subscribes.
    if (!this.io) {
      this.setReady(true);
      return;
    }
    await this.io.start(
      (text) => {
        void this.receive(text).catch(() => undefined);
      },
      (ready) => {
        this.setReady(ready);
      },
    );
  }
  async close(): Promise<void> {
    this.setReady(false);
    this.closed = true;
    for (const entry of this.received.values()) clearTimeout(entry.timer);
    this.received.clear();
    await this.io?.close();
  }
  private async send(envelope: Envelope, lane: ReplicaLane): Promise<void> {
    if (!this.io || !this.isReady) throw new ReplicaUnavailableError();
    const text = JSON.stringify(envelope);
    const bytes = Buffer.byteLength(text);
    if (bytes > REPLICA_MAX_BYTES || this.queuedBytes + bytes > REPLICA_MAX_QUEUED_BYTES) {
      throw new ReplicaUnavailableError();
    }
    if (envelope.deadline <= Date.now()) throw new ReplicaReplyLostError();
    this.queuedBytes += bytes;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.io.publish(text, lane, envelope.deadline),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new ReplicaReplyLostError());
          }, envelope.deadline - Date.now());
        }),
      ]);
    } catch {
      // A failed PUBLISH response cannot prove that subscribers missed the command.
      throw new ReplicaReplyLostError();
    } finally {
      clearTimeout(timer);
      this.queuedBytes -= bytes;
    }
  }
  /** Local publishers deliver directly, then call this for remote recipients. */
  async broadcast(
    topic: string,
    value: ReplicaValue,
    deadline = Date.now() + 10_000,
    lane: ReplicaLane = "control",
  ): Promise<void> {
    if (!this.enabled) return;
    await this.send(
      {
        v: 1,
        origin: this.id,
        id: randomUUID(),
        kind: "event",
        topic,
        body: superjson.stringify(value),
        deadline,
      },
      lane,
    );
  }
  async request(
    peer: string,
    topic: string,
    value: ReplicaValue,
    deadline: number,
    lane: ReplicaLane = "control",
  ): Promise<ReplicaValue> {
    if (deadline <= Date.now() || deadline > Date.now() + MAX_REQUEST_MS)
      throw new ReplicaReplyLostError();
    if (peer === this.id) {
      const handler = this.handlers.get(topic);
      if (!handler) throw new Error(`Unknown replica operation: ${topic}`);
      return handler(value, this.id, deadline);
    }
    if (!this.isReady || !this.io) throw new ReplicaUnavailableError();
    if (this.pending.size >= REPLICA_MAX_PENDING) throw new ReplicaUnavailableError();
    const id = randomUUID();
    const result = new Promise<ReplicaValue>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ReplicaReplyLostError());
      }, deadline - Date.now());
      this.pending.set(id, { peer, topic, resolve, reject, timer });
    });
    this.track(this.outbound, result);
    try {
      await this.send(
        {
          v: 1,
          origin: this.id,
          target: peer,
          id,
          kind: "request",
          topic,
          body: superjson.stringify(value),
          deadline,
        },
        lane,
      );
    } catch (error) {
      const pending = this.pending.get(id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(id);
        pending.reject(error instanceof Error ? error : new ReplicaReplyLostError());
      }
    }
    return result;
  }
  private track<T>(set: Set<Promise<void>>, work: Promise<T>): void {
    const settled = work.then(
      () => undefined,
      () => undefined,
    );
    set.add(settled);
    void settled.then(() => set.delete(settled));
  }
  /**
   * Resolve once every admitted inbound request has published its reply. A
   * request is admitted when its handler is found; unregistering the handler
   * later does not cancel it.
   */
  async settleInbound(): Promise<void> {
    while (this.inbound.size > 0) await Promise.all(this.inbound);
  }
  /** Resolve once admitted inbound replies and outbound requests have settled. */
  async drain(): Promise<void> {
    while (this.inbound.size > 0 || this.outbound.size > 0)
      await Promise.all([...this.inbound, ...this.outbound]);
  }
  private async receive(text: string): Promise<void> {
    const bytes = Buffer.byteLength(text);
    if (this.closed || bytes > REPLICA_MAX_BYTES) return;
    let message: Envelope;
    try {
      message = envelopeSchema.parse(JSON.parse(text));
    } catch {
      return;
    }
    if (message.origin === this.id || (message.target && message.target !== this.id)) return;
    const now = Date.now();
    if (message.deadline <= now || message.deadline > now + MAX_REQUEST_MS) {
      if (message.kind === "event" && this.handlers.has(message.topic))
        for (const listener of this.droppedListeners) listener(message.topic);
      return;
    }
    if (message.kind === "reply") {
      const p = this.pending.get(message.id);
      if (
        !p ||
        p.peer !== message.origin ||
        p.topic !== message.topic ||
        message.target !== this.id
      )
        return;
      clearTimeout(p.timer);
      this.pending.delete(message.id);
      try {
        const value = replicaValueSchema.parse(superjson.parse(message.body));
        if (message.failed) p.reject(new ReplicaRemoteError(value));
        else p.resolve(value);
      } catch {
        p.reject(new ReplicaReplyLostError());
      }
      return;
    }
    const handler = this.handlers.get(message.topic);
    if (!handler) return;
    if (message.kind === "event") {
      if (
        this.activeEvents >= REPLICA_MAX_PENDING ||
        this.eventBytes + this.receivedBytes + bytes > REPLICA_MAX_QUEUED_BYTES
      ) {
        // A dropped publication needs the same browser resync and stream teardown as a disconnect.
        const wasReady = this.isReady;
        this.setReady(false);
        if (wasReady) this.setReady(true);
        return;
      }
      this.activeEvents++;
      this.eventBytes += bytes;
      try {
        await handler(
          replicaValueSchema.parse(superjson.parse(message.body)),
          message.origin,
          message.deadline,
        );
      } finally {
        this.activeEvents--;
        this.eventBytes -= bytes;
      }
      return;
    }
    if (message.target !== this.id) return;
    const key = `${message.origin}:${message.id}`;
    let entry = this.received.get(key);
    if (entry && entry.text !== text) return;
    if (!entry) {
      if (
        this.received.size >= REPLICA_MAX_PENDING ||
        this.receivedBytes + this.eventBytes + bytes > REPLICA_MAX_QUEUED_BYTES
      )
        return;
      const retained = { bytes, settled: false, expired: false };
      this.receivedBytes += bytes;
      const release = () => {
        if (retained.settled && retained.expired) {
          this.receivedBytes -= retained.bytes;
          retained.bytes = 0;
          this.received.delete(key);
        }
      };
      const reply = Promise.resolve().then(async (): Promise<Envelope> => {
        try {
          const result = await handler(
            superjson.parse(message.body),
            message.origin,
            message.deadline,
          );
          const body = superjson.stringify(result);
          const replyBytes = Buffer.byteLength(body);
          if (
            replyBytes > REPLICA_MAX_BYTES ||
            this.receivedBytes + this.eventBytes + replyBytes > REPLICA_MAX_QUEUED_BYTES
          )
            throw new Error("Replica reply capacity exceeded");
          retained.bytes += replyBytes;
          this.receivedBytes += replyBytes;
          return { ...message, origin: this.id, target: message.origin, kind: "reply", body };
        } catch (error) {
          // The operation can supply a validated error envelope as its result.
          // Unexpected errors never serialize command payloads, URLs or stacks.
          return {
            ...message,
            origin: this.id,
            target: message.origin,
            kind: "reply",
            failed: true,
            body: superjson.stringify({ name: error instanceof Error ? error.name : "Error" }),
          };
        } finally {
          retained.settled = true;
          release();
        }
      });
      const timer = setTimeout(() => {
        retained.expired = true;
        release();
      }, message.deadline - Date.now());
      timer.unref();
      entry = { text, reply, timer };
      this.received.set(key, entry);
    }
    const admitted = entry;
    const publication = (async () => {
      const reply = await admitted.reply;
      if (reply.deadline > Date.now()) await this.send(reply, "control");
    })();
    this.track(this.inbound, publication);
    await publication;
  }
}
