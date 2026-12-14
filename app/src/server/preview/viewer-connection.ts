import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import { getAuth } from "@/server/auth/auth";
import { gateSessionAccess } from "@/server/auth/access-gate";
import { getDb } from "@/server/db/client";
import { withPreviewAgentForUser } from "./access";
import { admitBrowserUpgrade } from "@/server/ui/browser-origin";
import { previewCoordinator } from "./index";
import type { PreviewCoordinator } from "./coordinator";
import { PREVIEW_RENEW_MS, PREVIEW_PONG_TIMEOUT_MS } from "./state";
import type { PreviewService } from "./host";

const viewerWss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
const viewerInput = z.object({
  agentId: z.string().regex(/^\d+$/),
  service: z.enum(["dev-server", "playwright"]),
  sessionId: z.string().min(1).max(128),
});

type ViewerPhase = "handshake" | "renewal";

class PreviewAuthorizationDenied extends Error {}

/** Protocol pongs renew idle dialogs. An old binding can neither renew nor remove its replacement. */
export async function bindPreviewViewer(
  ws: WebSocket,
  coordinator: PreviewCoordinator,
  input: { agentId: string; service: PreviewService; sessionId: string },
  authorize: (phase: ViewerPhase) => Promise<string | null>,
  guard: <T>(run: () => Promise<T>, phase: ViewerPhase) => Promise<T> = (run) => run(),
): Promise<void> {
  const lifecycle = {
    disposed: false,
    timer: undefined as ReturnType<typeof setInterval> | undefined,
  };
  const isDisposed = () => lifecycle.disposed;
  const pending = new Map<string, number>();
  const off = () => {
    lifecycle.disposed = true;
    clearInterval(lifecycle.timer);
    pending.clear();
  };
  ws.once("close", off);
  ws.once("error", off);
  const userId = await authorize("handshake");
  if (isDisposed()) return;
  if (!userId) {
    ws.close(1008, "Preview authorization denied");
    return;
  }
  const connection = randomUUID();
  const owner = await guard(
    () =>
      coordinator.state.bindViewer(
        input.agentId,
        input.service,
        input.sessionId,
        userId,
        connection,
      ),
    "handshake",
  );
  if (isDisposed()) return;
  if (!owner) {
    ws.close(4004, "Preview session expired");
    return;
  }
  let lastPong = Date.now();
  let processing = Promise.resolve();
  ws.on("pong", (bytes: Buffer) => {
    const sent = pending.get(bytes.toString("utf8"));
    if (isDisposed() || sent === undefined || Date.now() - sent >= PREVIEW_PONG_TIMEOUT_MS) return;
    pending.delete(bytes.toString("utf8"));
    processing = processing
      .then(async () => {
        if (isDisposed()) return;
        if ((await authorize("renewal")) !== userId) {
          ws.close(1008, "Preview authorization revoked");
          return;
        }
        if (isDisposed()) return;
        const renewed = await guard(
          () => coordinator.state.renewViewer(owner, input.sessionId, userId, connection),
          "renewal",
        );
        if (isDisposed()) return;
        if (!renewed) {
          ws.close(4004, "Preview session expired");
          return;
        }
        lastPong = Date.now();
        ws.send(JSON.stringify({ type: "previewViewerRenewed" }));
      })
      .catch((error) => {
        if (error instanceof PreviewAuthorizationDenied)
          ws.close(1008, "Preview authorization revoked");
        else ws.close(1012, "Preview renewal unavailable");
      });
  });
  const probe = () => {
    if (isDisposed() || ws.readyState !== WebSocket.OPEN) return;
    if (Date.now() - lastPong >= PREVIEW_PONG_TIMEOUT_MS) {
      ws.terminate();
      off();
      return;
    }
    const nonce = randomUUID();
    pending.set(nonce, Date.now());
    ws.ping(nonce);
  };
  lifecycle.timer = setInterval(probe, PREVIEW_RENEW_MS);
  lifecycle.timer.unref();
  probe();
}

function headers(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers))
    for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value])
      headers.append(key, item);
  return headers;
}
export function tryHandlePreviewViewerUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): boolean {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname !== "/ws/preview-viewer") return false;
  if (!admitBrowserUpgrade(req, socket)) return true;
  const parsed = viewerInput.safeParse(Object.fromEntries(url.searchParams));
  if (!parsed.success) {
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    return true;
  }
  const input = parsed.data;
  const requestHeaders = headers(req);
  const authorize = async (phase: ViewerPhase) => {
    const session = await (await getAuth()).api.getSession({ headers: requestHeaders });
    if (!session) return null;
    const db = getDb();
    const decision = await gateSessionAccess(session, db, {
      kind: "websocket",
      endpoint: "/ws/preview-viewer",
      phase,
    });
    if (decision.kind !== "allow") return null;
    try {
      return await withPreviewAgentForUser(db, Number(input.agentId), session.user.id, () =>
        Promise.resolve(session.user.id),
      );
    } catch {
      return null;
    }
  };
  viewerWss.handleUpgrade(req, socket, head, (ws) => {
    void bindPreviewViewer(ws, previewCoordinator(), input, authorize, async (run, phase) => {
      const session = await (await getAuth()).api.getSession({ headers: requestHeaders });
      if (!session) throw new Error("Preview authorization denied");
      const db = getDb();
      const decision = await gateSessionAccess(session, db, {
        kind: "websocket",
        endpoint: "/ws/preview-viewer",
        phase,
      });
      if (decision.kind !== "allow") throw new PreviewAuthorizationDenied();
      return withPreviewAgentForUser(db, Number(input.agentId), session.user.id, async () => run());
    }).catch((error) => {
      if (error instanceof PreviewAuthorizationDenied)
        ws.close(1008, "Preview authorization denied");
      else ws.close(1012, "Preview renewal unavailable");
    });
  });
  return true;
}
export function closePreviewViewers(): void {
  for (const ws of viewerWss.clients) ws.close(1012, "Server shutting down");
}
