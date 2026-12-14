import { z } from "zod";
import { ReplicaTransport } from "@/server/replica/transport";
import { encodeFrame, decodeFrame, type FrameHeader } from "./frame";
import type { TunnelHandle, TunnelRegistry, TunnelStreamHandler } from "./tunnel-registry";
import { PreviewState, previewRecordSchema, samePreviewSocket, type PreviewRecord } from "./state";

const MAX_STREAM_BYTES = 4 * 1024 * 1024;
/**
 * Runtime-to-browser WebSocket frames may exceed MAX_STREAM_BYTES encoded by this much while their
 * queued payload stays within it, matching the proxy's payload-only delivery check. It fits a full
 * 4 MiB `wsData` prefix and header plus its terminal `wsClose` (code and a reason of at most 123 bytes).
 */
const WS_HEADER_ALLOWANCE_BYTES = 4 * 1024;
const MAX_RELAY_BYTES = 32 * 1024 * 1024;
const STREAM_LEASE_MS = 15_000;
const routeSchema = z.object({
  to: z.string(),
  tunnelId: z.string(),
  streamId: z.string(),
  socketToken: z.string(),
});
const frameSchema = routeSchema.extend({
  sequence: z.number().int().nonnegative(),
  frame: z.string().max(8 * 1024 * 1024),
});
interface RelayStream {
  owner: PreviewRecord;
  streamId: string;
  peer: string;
  handler?: TunnelStreamHandler;
  sent: number;
  received: number;
  lastTouch: number;
  /** Queued encoded bytes. */
  bytes: number;
  /** Decoded payload within `bytes`. */
  payload: number;
  chain: Promise<void>;
  closed: boolean;
}
interface RemoteHandle extends TunnelHandle {
  owner: PreviewRecord;
  streams: Map<string, RelayStream>;
  alive: boolean;
}

/** Dedicated preview-lane frames retain per-stream order and bounded queued bytes. */
export class PreviewRelay {
  private readonly remote = new Map<string, RemoteHandle>();
  private readonly outgoing = new Map<string, RelayStream>();
  private readonly cleanup: (() => void)[] = [];
  private queuedBytes = 0;
  constructor(
    readonly transport: ReplicaTransport,
    readonly state: PreviewState,
    readonly registry: TunnelRegistry,
  ) {
    this.cleanup.push(
      transport.handle("preview.open", async (value, origin) => {
        const input = z.object({ owner: previewRecordSchema, streamId: z.string() }).parse(value);
        const owner = await state.read(input.owner.agentId, input.owner.service);
        const entry = registry.getTunnelById(input.owner.tunnelId);
        if (
          owner?.phase !== "ready" ||
          !samePreviewSocket(owner, input.owner) ||
          owner.replica !== transport.id ||
          !entry?.isAlive()
        )
          throw new Error("Preview owner changed");
        const stream: RelayStream = {
          owner,
          peer: origin,
          streamId: input.streamId,
          sent: 0,
          received: 0,
          lastTouch: Date.now(),
          bytes: 0,
          payload: 0,
          chain: Promise.resolve(),
          closed: false,
        };
        if (this.outgoing.has(input.streamId)) throw new Error("Duplicate relay stream");
        entry.registerStream(input.streamId, {
          onFrame: (header, payload) => {
            this.queue(
              stream,
              header.type,
              encodeFrame(header, payload),
              payload.length,
              "preview.response",
            );
          },
          onClose: () => {
            this.closeOwnerStream(stream);
          },
        });
        this.outgoing.set(input.streamId, stream);
        return null;
      }),
      transport.handle("preview.request", (value, origin) => {
        const frame = frameSchema.parse(value);
        if (frame.to !== transport.id) return Promise.resolve(null);
        const stream = this.outgoing.get(frame.streamId);
        if (
          !stream ||
          stream.peer !== origin ||
          stream.owner.tunnelId !== frame.tunnelId ||
          stream.owner.socketToken !== frame.socketToken
        )
          return Promise.resolve(null);
        if (frame.sequence !== stream.received++) {
          this.closeOwnerStream(stream);
          return Promise.resolve(null);
        }
        try {
          const bytes = Buffer.from(frame.frame, "base64");
          const { header } = decodeFrame(bytes);
          if (header.id !== stream.streamId) throw new Error("Preview stream mismatch");
          const entry = registry.getTunnelById(frame.tunnelId);
          if (!entry) throw new Error("Preview tunnel closed");
          entry.send(bytes);
          stream.lastTouch = Date.now();
        } catch {
          this.closeOwnerStream(stream);
        }
        return Promise.resolve(null);
      }),
      transport.handle("preview.response", (value, origin) => {
        const frame = frameSchema.parse(value);
        if (frame.to !== transport.id) return Promise.resolve(null);
        const handle = this.remote.get(frame.tunnelId);
        const stream = handle?.streams.get(frame.streamId);
        if (!stream || stream.peer !== origin || stream.owner.socketToken !== frame.socketToken)
          return Promise.resolve(null);
        if (frame.sequence !== stream.received++) {
          this.closeRemoteStream(handle, stream, true);
          return Promise.resolve(null);
        }
        try {
          const { header, payload } = decodeFrame(Buffer.from(frame.frame, "base64"));
          if (header.id !== stream.streamId) throw new Error("Preview stream mismatch");
          stream.handler?.onFrame(header, payload);
        } catch {
          this.closeRemoteStream(handle, stream, true);
        }
        return Promise.resolve(null);
      }),
      transport.handle("preview.stream-close", (value, origin) => {
        const route = routeSchema.parse(value);
        if (route.to !== transport.id) return Promise.resolve(null);
        const outgoing = this.outgoing.get(route.streamId);
        if (
          outgoing?.peer === origin &&
          outgoing.owner.tunnelId === route.tunnelId &&
          outgoing.owner.socketToken === route.socketToken
        )
          this.closeOwnerStream(outgoing, false);
        const handle = this.remote.get(route.tunnelId);
        const stream = handle?.streams.get(route.streamId);
        if (stream?.peer === origin && stream.owner.socketToken === route.socketToken)
          this.closeRemoteStream(handle, stream, true, false);
        return Promise.resolve(null);
      }),
      transport.handle("preview.touch", (value, origin) => {
        const input = z
          .object({ to: z.string(), streams: z.array(z.string()).max(1024) })
          .parse(value);
        if (input.to === transport.id)
          for (const id of input.streams) {
            const stream = this.outgoing.get(id);
            if (stream?.peer === origin) stream.lastTouch = Date.now();
          }
        return Promise.resolve(null);
      }),
      transport.onState((ready) => {
        if (!ready) this.reset();
      }),
    );
  }
  handle(owner: PreviewRecord): TunnelHandle | null {
    if (owner.phase !== "ready") return null;
    if (owner.replica === this.transport.id)
      return this.registry.getTunnelById(owner.tunnelId) ?? null;
    if (!owner.replica || !owner.socketToken || !this.transport.isReady) return null;
    const existing = this.remote.get(owner.tunnelId);
    if (existing && samePreviewSocket(existing.owner, owner)) return existing;
    if (this.remote.size >= 1024) {
      for (const [id, cached] of this.remote)
        if (!cached.streams.size) {
          cached.alive = false;
          this.remote.delete(id);
        }
      if (this.remote.size >= 1024) throw new Error("Preview relay capacity exceeded");
    }
    const handle: RemoteHandle = {
      owner,
      tunnelId: owner.tunnelId,
      agentId: owner.agentId,
      service: owner.service,
      alive: true,
      streams: new Map(),
      isAlive: () => handle.alive && this.transport.isReady,
      registerStream: (streamId, handler) => {
        if (!handle.isAlive() || handle.streams.has(streamId) || handle.streams.size >= 1024)
          throw new Error("Preview relay unavailable or stream capacity exceeded");
        const stream: RelayStream = {
          owner,
          peer: owner.replica ?? "",
          streamId,
          handler,
          sent: 0,
          received: 0,
          lastTouch: Date.now(),
          bytes: 0,
          payload: 0,
          chain: Promise.resolve(),
          closed: false,
        };
        handle.streams.set(streamId, stream);
        stream.chain = this.transport
          .request(stream.peer, "preview.open", { owner, streamId }, Date.now() + 10_000, "preview")
          .then(
            () => undefined,
            () => {
              this.closeRemoteStream(handle, stream, true);
            },
          );
      },
      unregisterStream: (streamId, close) => {
        const stream = handle.streams.get(streamId);
        if (!stream) return;
        // The owner forwards this close to the runtime ahead of its own 1001.
        if (close && handle.isAlive())
          this.queue(
            stream,
            "wsClose",
            encodeFrame({ type: "wsClose", id: streamId, ...close }),
            0,
            "preview.request",
            true,
          );
        this.closeRemoteStream(handle, stream, false);
      },
      send: (frame) => {
        const { header, payload } = decodeFrame(frame);
        const stream = handle.streams.get(header.id);
        if (!stream || !handle.isAlive()) throw new Error("Preview relay stream closed");
        this.queue(stream, header.type, frame, payload.length, "preview.request");
      },
    };
    this.remote.set(owner.tunnelId, handle);
    return handle;
  }
  private queue(
    stream: RelayStream,
    type: FrameHeader["type"],
    frame: Buffer,
    /** Decoded payload bytes within `frame`. */
    payload: number,
    topic: "preview.request" | "preview.response",
    /** A terminal frame still goes out after the stream closes; the close notice follows it. */
    final = false,
  ): void {
    if (stream.closed) return;
    if (
      !this.admits(stream, type, frame.length, payload, topic) ||
      this.queuedBytes + frame.length > MAX_RELAY_BYTES
    ) {
      this.fail(stream);
      return;
    }
    stream.bytes += frame.length;
    stream.payload += payload;
    this.queuedBytes += frame.length;
    const sequence = stream.sent++;
    const expires = Date.now() + 10_000;
    stream.chain = stream.chain
      .then(async () => {
        if (stream.closed && !final) return;
        await this.transport.broadcast(
          topic,
          { ...this.route(stream), sequence, frame: frame.toString("base64") },
          expires,
          "preview",
        );
      })
      .catch(() => {
        this.fail(stream);
      })
      .finally(() => {
        stream.bytes -= frame.length;
        stream.payload -= payload;
        this.queuedBytes -= frame.length;
      });
  }
  private admits(
    stream: RelayStream,
    type: FrameHeader["type"],
    bytes: number,
    payload: number,
    topic: string,
  ): boolean {
    if (stream.bytes + bytes <= MAX_STREAM_BYTES) return true;
    return (
      topic === "preview.response" &&
      (type === "wsData" || type === "wsClose") &&
      stream.payload + payload <= MAX_STREAM_BYTES &&
      stream.bytes + bytes <= MAX_STREAM_BYTES + WS_HEADER_ALLOWANCE_BYTES
    );
  }
  private route(stream: RelayStream) {
    return {
      to: stream.peer,
      tunnelId: stream.owner.tunnelId,
      streamId: stream.streamId,
      socketToken: stream.owner.socketToken ?? "",
    };
  }
  private notifyClose(stream: RelayStream): void {
    void this.transport
      .broadcast("preview.stream-close", this.route(stream), Date.now() + 5000, "preview")
      .catch(() => undefined);
  }
  private fail(stream: RelayStream): void {
    const handle = this.remote.get(stream.owner.tunnelId);
    if (handle?.streams.get(stream.streamId) === stream)
      this.closeRemoteStream(handle, stream, true);
    else this.closeOwnerStream(stream);
  }
  private closeRemoteStream(
    handle: RemoteHandle | undefined,
    stream: RelayStream,
    notify: boolean,
    tellPeer = true,
  ): void {
    if (stream.closed) return;
    stream.closed = true;
    handle?.streams.delete(stream.streamId);
    // The open RPC can complete after the HTTP client aborts. Close after its admission reply.
    if (tellPeer)
      void stream.chain.finally(() => {
        this.notifyClose(stream);
      });
    if (notify) stream.handler?.onClose();
  }
  private closeOwnerStream(stream: RelayStream, tellPeer = true): void {
    if (stream.closed) return;
    stream.closed = true;
    this.outgoing.delete(stream.streamId);
    const entry = this.registry.getTunnelById(stream.owner.tunnelId);
    entry?.unregisterStream(stream.streamId);
    if (entry?.isAlive()) {
      try {
        entry.send(encodeFrame({ type: "httpAbort", id: stream.streamId }));
        entry.send(
          encodeFrame({
            type: "wsClose",
            id: stream.streamId,
            code: 1001,
            reason: "Preview relay closed",
          }),
        );
      } catch {
        /* The socket is already unavailable. */
      }
    }
    if (tellPeer) this.notifyClose(stream);
  }
  async sweep(signal?: AbortSignal): Promise<void> {
    for (const stream of this.outgoing.values())
      if (Date.now() - stream.lastTouch >= STREAM_LEASE_MS) this.closeOwnerStream(stream);
    for (const handle of this.remote.values()) {
      if (signal?.aborted) return;
      const owner = await this.state.read(handle.agentId, handle.service);
      if (signal?.aborted) return;
      if (owner?.phase !== "ready" || !samePreviewSocket(owner, handle.owner)) {
        handle.alive = false;
        for (const stream of handle.streams.values()) this.closeRemoteStream(handle, stream, true);
        this.remote.delete(handle.tunnelId);
        continue;
      }
      await this.transport.broadcast(
        "preview.touch",
        { to: owner.replica, streams: [...handle.streams.keys()] },
        Date.now() + 5000,
        "preview",
      );
    }
  }
  reset(): void {
    for (const handle of this.remote.values()) {
      handle.alive = false;
      for (const stream of handle.streams.values()) this.closeRemoteStream(handle, stream, true);
    }
    this.remote.clear();
    for (const stream of this.outgoing.values()) this.closeOwnerStream(stream);
  }
  close(): void {
    this.reset();
    for (const cleanup of this.cleanup) cleanup();
  }
  counts() {
    return {
      remote: [...this.remote.values()].reduce((n, h) => n + h.streams.size, 0),
      outgoing: this.outgoing.size,
      queuedBytes: this.queuedBytes,
    };
  }
}
