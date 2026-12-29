/**
 * In-memory registry of live preview tunnel WebSocket connections.
 *
 * Each tunnel is a WS the runtime opened back to the control plane at
 * `/ws/preview-tunnel`.  The registry:
 *   - Maps `tunnelId → TunnelEntry` (for direct lookup by ID).
 *   - Maps `serviceKey(agentId, service) → tunnelId` (proxy lookup by agent+service).
 *   - Sets up binary frame demultiplexing on the WS so proxy.ts can register
 *     per-stream callbacks without touching the WS directly.
 *
 * A single agent can have up to two concurrent tunnels — one per service
 * ("dev-server" and "playwright"). Each service is keyed independently via
 * `serviceKey(agentId, service)`.
 *
 * Uses the globalThis caching pattern (same as connection.ts / dev-server-waiter.ts)
 * so the maps survive Next.js dev-mode HMR re-evaluation.
 */

import { WebSocket, WebSocketServer } from "ws";
import {
  decodeFrame,
  encodeFrame,
  rawDataToBuffer,
  type FrameHeader,
} from "@/server/preview/frame";
import { tracer } from "@/server/tracing";
import type { PreviewService } from "@/server/preview/host";

/**
 * Emit a one-shot span for a tunnel lifecycle event. These run outside any
 * request span (WS connect / keepalive / demux), so a short standalone span is
 * the only way to surface them in otel_traces. Attributes are flattened to the
 * `preview.*` namespace for easy querying alongside `preview.http`/`preview.ws`.
 */
function tunnelEvent(name: string, attrs: Record<string, string | number | boolean>): void {
  const span = tracer.startSpan(`preview.tunnel.${name}`, {
    attributes: Object.fromEntries(Object.entries(attrs).map(([k, v]) => [`preview.${k}`, v])),
  });
  span.end();
}

// ---------------------------------------------------------------------------
// Service key helpers
// ---------------------------------------------------------------------------

/** Composite map key: `${agentId}:${service}`. */
function serviceKey(agentId: string, service: string): string {
  return `${agentId}:${service}`;
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface TunnelStreamHandler {
  /** Called for every frame whose `id` matches this stream. */
  onFrame: (header: FrameHeader, payload: Buffer) => void;
  /** Called when the underlying tunnel WS closes (unexpected teardown). */
  onClose: () => void;
}

export interface TunnelHandle {
  tunnelId: string;
  agentId: string;
  service: PreviewService;
  isAlive(): boolean;
  send(frame: Buffer): void;
  registerStream(id: string, handler: TunnelStreamHandler): void;
  /**
   * Drop the stream and terminate it upstream. `close` is the stream's terminal
   * WebSocket close (e.g. the browser's own code/reason); the runtime honours only
   * the first close per stream, so it must be the one sent. Defaults to 1001.
   */
  unregisterStream(id: string, close?: StreamClose): void;
}

/** Terminal WebSocket close for a stream; an absent code means "no status". */
export interface StreamClose {
  code?: number;
  reason?: string;
}
export interface TunnelEntry extends TunnelHandle {
  tunnelId: string;
  agentId: string;
  service: PreviewService;
  ws: WebSocket;
  streams: Map<string, TunnelStreamHandler>;
  /** Handle for the keepalive ping interval. Cleared on close and removeTunnel. */
  intervalHandle: ReturnType<typeof setInterval>;
}

// ---------------------------------------------------------------------------
// HMR-safe global state
// ---------------------------------------------------------------------------

interface TunnelRegistryGlobals {
  socketByTunnelId: Map<string, TunnelEntry>;
  /** Keyed by `serviceKey(agentId, service)` → tunnelId. */
  tunnelIdByAgent: Map<string, string>;
  /** noServer WS server used to accept the runtime's tunnel WS upgrades. */
  wss: WebSocketServer;
}

function makeTunnelRegistryGlobals(): TunnelRegistryGlobals {
  return {
    socketByTunnelId: new Map(),
    tunnelIdByAgent: new Map(),
    wss: new WebSocketServer({ noServer: true }),
  };
}

export function createTunnelRegistry() {
  const registryState = makeTunnelRegistryGlobals();
  const { socketByTunnelId, tunnelIdByAgent, wss: tunnelWss } = registryState;

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /**
   * Register a live tunnel WS and set up frame demultiplexing + keepalive.
   * If there is already a tunnel for the same agent+service, it is torn down first.
   */
  function registerTunnel(
    tunnelId: string,
    agentId: string,
    service: PreviewService,
    ws: WebSocket,
    privateOwner?: { closed(): void },
  ): TunnelEntry {
    const svcKey = serviceKey(agentId, service);

    // Tear down any existing entry for this exact tunnelId (same-id re-register).
    if (socketByTunnelId.has(tunnelId)) {
      if (privateOwner) throw new Error("Duplicate private tunnel");
      removeTunnel(tunnelId);
    }

    // Tear down any previous tunnel for this agent+service (different tunnelId).
    const prevTunnelId = tunnelIdByAgent.get(svcKey);
    if (!privateOwner && prevTunnelId && prevTunnelId !== tunnelId) {
      removeTunnel(prevTunnelId);
    }

    // Keepalive: ping every 30 s; terminate if no pong arrives before the next tick.
    let pongSeen = true;
    ws.on("pong", () => {
      pongSeen = true;
    });
    const intervalHandle = setInterval(() => {
      if (!pongSeen) {
        tunnelEvent("keepalive_timeout", { tunnel_id: tunnelId, agent_id: agentId, service });
        ws.terminate();
        return;
      }
      pongSeen = false;
      ws.ping();
    }, 30_000);

    const entry: TunnelEntry = {
      tunnelId,
      agentId,
      service,
      ws,
      streams: new Map(),
      intervalHandle,
      isAlive: () => ws.readyState === WebSocket.OPEN,
      send(frame) {
        if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount + frame.length > 4 * 1024 * 1024)
          throw new Error("Preview socket unavailable or buffer exceeded");
        ws.send(frame, { binary: true });
      },
      registerStream(id, handler) {
        if (entry.streams.has(id) || entry.streams.size >= 1024)
          throw new Error("Preview stream capacity exceeded");
        entry.streams.set(id, handler);
      },
      unregisterStream(id, close = { code: 1001, reason: "Preview stream ended" }) {
        if (!entry.streams.delete(id) || ws.readyState !== WebSocket.OPEN) return;
        if (ws.bufferedAmount > 4 * 1024 * 1024) {
          ws.terminate();
          return;
        }
        try {
          ws.send(encodeFrame({ type: "httpAbort", id }), { binary: true });
          ws.send(encodeFrame({ type: "wsClose", id, ...close }), { binary: true });
        } catch {
          ws.terminate();
        }
      },
    };

    socketByTunnelId.set(tunnelId, entry);
    if (!privateOwner) tunnelIdByAgent.set(svcKey, tunnelId);
    tunnelEvent("register", { tunnel_id: tunnelId, agent_id: agentId, service });

    // Demultiplex incoming binary frames
    ws.on("message", (rawData: Buffer | ArrayBuffer | Buffer[]) => {
      let buf: Buffer;
      try {
        buf = rawDataToBuffer(rawData);
      } catch {
        return;
      }
      let header: FrameHeader;
      let payload: Buffer;
      try {
        ({ header, payload } = decodeFrame(buf));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error("[preview-tunnel] Frame decode error:", msg);
        tunnelEvent("frame_decode_error", {
          tunnel_id: tunnelId,
          agent_id: agentId,
          service,
          error: msg,
        });
        return;
      }
      const id = (header as { id?: string }).id;
      if (typeof id === "string") {
        const handler = entry.streams.get(id);
        if (handler) {
          handler.onFrame(header, payload);
        } else {
          tunnelEvent("unmatched_stream", {
            tunnel_id: tunnelId,
            agent_id: agentId,
            service,
            stream_id: id,
            frame_type: header.type,
          });
        }
      }
    });

    // On tunnel close: clear keepalive interval, notify all active streams, remove from maps.
    ws.on("close", () => {
      clearInterval(entry.intervalHandle);
      privateOwner?.closed();
      for (const handler of entry.streams.values()) {
        try {
          handler.onClose();
        } catch (err) {
          console.error(
            "[preview-tunnel] Error in stream onClose:",
            err instanceof Error ? err.message : String(err),
          );
        }
      }
      entry.streams.clear();
      if (socketByTunnelId.get(tunnelId) === entry) {
        socketByTunnelId.delete(tunnelId);
      }
      if (tunnelIdByAgent.get(svcKey) === tunnelId) {
        tunnelIdByAgent.delete(svcKey);
      }
    });
    return entry;
  }

  /** Look up a tunnel by agent ID and service. Returns undefined when no live tunnel exists. */
  function getTunnelForAgent(agentId: string, service: PreviewService): TunnelEntry | undefined {
    const tunnelId = tunnelIdByAgent.get(serviceKey(agentId, service));
    if (!tunnelId) return undefined;
    return socketByTunnelId.get(tunnelId);
  }

  /** Look up a tunnel by tunnel ID. Returns undefined when not found. */
  function getTunnelById(tunnelId: string): TunnelEntry | undefined {
    return socketByTunnelId.get(tunnelId);
  }

  /**
   * Remove a tunnel entry and close its WS if still open.
   * Notifies all registered streams via `onClose` before removal.
   */
  function removeTunnel(tunnelId: string): void {
    const entry = socketByTunnelId.get(tunnelId);
    if (!entry) return;
    const svcKey = serviceKey(entry.agentId, entry.service);
    tunnelEvent("remove", {
      tunnel_id: tunnelId,
      agent_id: entry.agentId,
      service: entry.service,
      open_streams: entry.streams.size,
    });
    // Stop keepalive for the removed tunnel.
    clearInterval(entry.intervalHandle);
    socketByTunnelId.delete(tunnelId);
    if (tunnelIdByAgent.get(svcKey) === tunnelId) {
      tunnelIdByAgent.delete(svcKey);
    }
    // Notify streams (WS close listener also does this, but close may not fire
    // synchronously when we forcibly terminate).
    for (const handler of entry.streams.values()) {
      try {
        handler.onClose();
      } catch {
        // ignore
      }
    }
    entry.streams.clear();
    if (entry.ws.readyState === WebSocket.OPEN || entry.ws.readyState === WebSocket.CONNECTING) {
      entry.ws.terminate();
    }
  }

  /** Test hook: reset all maps and create a fresh WS server (Vitest only). */
  function resetTunnelRegistryForTests(): void {
    for (const [id] of socketByTunnelId) {
      removeTunnel(id);
    }
    socketByTunnelId.clear();
    tunnelIdByAgent.clear();
  }

  return {
    socketByTunnelId,
    tunnelIdByAgent,
    tunnelWss,
    registerTunnel,
    getTunnelForAgent,
    getTunnelById,
    removeTunnel,
    resetTunnelRegistryForTests,
  };
}
export type TunnelRegistry = ReturnType<typeof createTunnelRegistry>;
const g = globalThis as { __previewTunnelRegistry?: TunnelRegistry };
export const tunnelRegistry =
  process.env.VITEST === "true"
    ? createTunnelRegistry()
    : (g.__previewTunnelRegistry ??= createTunnelRegistry());
export const { tunnelWss, getTunnelForAgent, resetTunnelRegistryForTests } = tunnelRegistry;
