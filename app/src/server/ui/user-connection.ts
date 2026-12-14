import { admitBrowserUpgrade } from "./browser-origin";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { eq } from "drizzle-orm";
import { getAuth } from "@/server/auth/auth";
import { gateSessionAccess } from "@/server/auth/access-gate";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { members } from "@/server/db/schema";
import { runAuthorizedUserSignalFanout } from "@/server/ui/membership-authority";
import { registerUserSubscriber } from "@/server/ui/user-hub";
import { attachUserSocketInbound, type UserSocketInbound } from "@/server/ui/journal-heads";
import { readSessionSnapshot } from "@/server/auth/session-snapshot";
import { listNotificationSnapshots } from "@/server/notifications/notifications";
import { collectNotices } from "@/server/notices/collect";
import { withSpan, recordRejection } from "@/server/tracing";
import { startWsHeartbeat } from "@/server/ws-heartbeat";

const userWss = new WebSocketServer({ noServer: true });
const stopUserHeartbeat = startWsHeartbeat(userWss);

function incomingMessageToHeaders(req: IncomingMessage): Headers {
  const h = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const v of value) {
        h.append(key, v);
      }
    } else {
      h.set(key, value);
    }
  }
  return h;
}

async function wireUserSocket(
  ws: WebSocket,
  req: IncomingMessage,
  inbound: UserSocketInbound,
): Promise<void> {
  return withSpan("ws.user.connection", { "ws.endpoint": "/ws/user" }, async (span) => {
    await ensureE2ePgliteBeforeDb();
    const db = getDb();
    const headers = incomingMessageToHeaders(req);
    const rawSession = await (await getAuth()).api.getSession({ headers });
    const decision = await gateSessionAccess(rawSession, db, {
      kind: "websocket",
      endpoint: "/ws/user",
      phase: "handshake",
    });
    if (!rawSession || decision.kind !== "allow") {
      inbound.refuse();
      recordRejection(span, "unauthorized");
      ws.close(1008, "Unauthorized");
      return;
    }
    span.setAttribute("user.id", rawSession.user.id);

    // Register the socket under every org the user belongs to so signals
    // published to any of their orgs (not just the active one) are delivered.
    const memberRows = await db
      .select({
        membershipId: members.id,
        organizationId: members.organizationId,
        userId: members.userId,
      })
      .from(members)
      .where(eq(members.userId, rawSession.user.id));

    if (memberRows.length === 0) {
      inbound.refuse();
      recordRejection(span, "no_organization_memberships");
      ws.close(1008, "No active organization");
      return;
    }

    const unsubFns = memberRows.map((member) =>
      registerUserSubscriber(
        {
          membershipId: member.membershipId,
          accountId: member.organizationId,
          userId: member.userId,
        },
        ws,
      ),
    );
    const off = () => {
      for (const fn of unsubFns) fn();
    };
    ws.on("close", off);
    ws.on("error", off);
    inbound.authorize(rawSession.user.id);

    try {
      for (const snapshot of await listNotificationSnapshots(db, rawSession.user.id)) {
        const identity = memberRows.find((member) => member.organizationId === snapshot.accountId);
        if (!identity) continue;
        await runAuthorizedUserSignalFanout(db, snapshot.accountId, { kind: "account" }, [
          {
            identity: {
              membershipId: identity.membershipId,
              accountId: snapshot.accountId,
              userId: identity.userId,
            },
            send: () => {
              if (ws.readyState === WebSocket.OPEN)
                ws.send(JSON.stringify({ type: "notificationsChanged", ...snapshot }));
            },
            reject: () => {
              if (ws.readyState === WebSocket.OPEN) ws.close(1008, "Authorization revoked");
            },
          },
        ]);
      }
    } catch (err) {
      console.error("[ws-user] Failed to send notification snapshots:", err);
    }

    // Global notices are pushed, not fetched, so they are not covered by the
    // client's reconnect blanket-invalidate of tRPC queries (`onResync` in
    // contexts/user-ui-events.tsx). This frame is how a fresh or reconnecting
    // socket learns the current set.
    //
    // Sent AFTER the subscribers are registered so the socket is in the hub
    // before anything is written to it. There is no ordering hazard on the
    // client: `use-user-ui-events.ts` assigns `ws.onmessage` synchronously right
    // after `new WebSocket(url)`, before the socket can open.
    //
    // Its own try/catch, unlike the fail-fast SSR path: a throw here is caught
    // by the caller below, which closes 1011, and the client reconnects in 2s —
    // so one broken notice source would become a reconnect storm.
    try {
      // The active org cannot come from Better Auth's session payload; this
      // codebase re-reads it (see `toSessionPayload` in trpc/context.ts).
      const snapshot = await readSessionSnapshot(db, rawSession.session.id);
      const accountId = snapshot?.activeOrganizationId ?? null;
      const issuedAt = new Date();
      const notices = await collectNotices({
        db,
        userId: rawSession.user.id,
        accountId,
        now: issuedAt,
      });
      if (accountId !== null && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "noticesChanged", accountId, issuedAt, notices }));
      }
    } catch (err) {
      console.error("[ws-user] Failed to send the connect-time notices frame:", err);
    }
  });
}

/**
 * Handle HTTP upgrade for `/ws/user`. Returns true if the upgrade was consumed.
 */
/** Close the user WebSocketServer, waiting for it to finish.
 *
 * With `noServer: true`, `userWss.close()` does not terminate existing clients.
 * Terminate each client first so the `close` callback fires promptly.
 */
export function closeUserWss(): Promise<void> {
  stopUserHeartbeat();
  for (const client of userWss.clients) {
    client.terminate();
  }
  return new Promise((resolve, reject) => {
    userWss.close((err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

/**
 * Test hook: attach `userWss` to an HTTP server without auth or any application
 * routing. Sockets land directly in `userWss.clients` and stay OPEN, giving
 * close tests a reliably-connected client to terminate.
 */
export function attachUserWssToServerForTests(server: Server): void {
  server.on("upgrade", (req, socket, head) => {
    userWss.handleUpgrade(req, socket, head, (_ws) => {
      // No-op: socket is in userWss.clients, no auth, no application wiring.
    });
  });
}

export function tryHandleUserUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
  const host = req.headers.host ?? "localhost";
  const url = new URL(req.url ?? "/", `http://${host}`);
  if (url.pathname !== "/ws/user") {
    return false;
  }
  if (!admitBrowserUpgrade(req, socket)) return true;
  userWss.handleUpgrade(req, socket, head, (ws) => {
    // Before any await: a request sent as soon as the socket opens is queued
    // until the session lookup settles.
    const inbound = attachUserSocketInbound(ws, getDb);
    void wireUserSocket(ws, req, inbound).catch((err: Error) => {
      inbound.refuse();
      console.error("[ws-user] Unhandled error in wireUserSocket:", err);
      try {
        ws.close(1011, "Internal error");
      } catch {
        /* socket already closed */
      }
    });
  });
  return true;
}
