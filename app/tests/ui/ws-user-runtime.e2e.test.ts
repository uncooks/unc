import { resolvePublicOrigin } from "@/server/lib/public-origin";
import { describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { eq } from "drizzle-orm";
import { getAuth } from "@/server/auth/auth";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask, signUpAndCreateOrganization } from "../helpers/fixtures";
import { startUserWsTestServer } from "../helpers/user-ws-server";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { publishForRuntime, publishPostCommitTaskMutation } from "@/server/engine/user-signals";
import { members, runtimes } from "@/server/db/schema";
import { sessionAuthority } from "@/server/runtime/session-authority";
import type { UserSignal } from "@/lib/user-event-wire";
import { parseUserSignalJson } from "../helpers/user-signals";

function wsRawToUtf8(raw: WebSocket.RawData): string {
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
}

function waitForMessage(
  ws: WebSocket,
  predicate: (msg: UserSignal) => boolean,
  ms: number,
): Promise<UserSignal> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timeout waiting for matching message after ${String(ms)}ms`));
    }, ms);
    const onMsg = (raw: WebSocket.RawData) => {
      const text = wsRawToUtf8(raw);
      const signal = parseUserSignalJson(text);
      if (signal && predicate(signal)) {
        cleanup();
        resolve(signal);
      }
    };
    const onErr = (e: Error) => {
      cleanup();
      reject(e);
    };
    function cleanup() {
      clearTimeout(timer);
      ws.off("message", onMsg);
      ws.off("error", onErr);
    }
    ws.on("message", onMsg);
    ws.on("error", onErr);
  });
}

describe("User WebSocket /ws/user - runtime signals", () => {
  it("Shared runtime: org receives runtimeChanged when published", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startUserWsTestServer();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "rt-acc@example.com",
        password: "password12345",
        handle: "rt-acc-user",
        organizationHandle: "rt-acc-org",
      });

      // Create an Shared runtime
      const { runtimeId } = await createTestRuntime(db, {
        accountId: organizationId,
        name: "account-runtime",
      });

      // Connect to WebSocket
      const cookie = headers.get("cookie") ?? "";
      const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/user`, {
        headers: { Origin: resolvePublicOrigin(), Cookie: cookie },
      });
      const wsReady = waitForMessage(ws, (msg) => msg.type === "noticesChanged", 10_000);

      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => {
          reject(new Error("open timeout"));
        }, 5000);
        ws.once("open", () => {
          clearTimeout(t);
          resolve();
        });
        ws.once("error", reject);
      });

      // The connect-time notice follows subscriber registration.
      await wsReady;

      // Publish runtime signal and wait for it on the socket
      const signalPromise = waitForMessage(ws, (msg) => msg.type === "runtimeChanged", 2000);
      await publishForRuntime(db, runtimeId);
      const signal = await signalPromise;

      expect(signal.type).toBe("runtimeChanged");

      ws.close();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("Dedicated runtime fan-out: only its account receives runtimeChanged", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startUserWsTestServer();
    try {
      const auth = await getAuth();

      // Create user with sessions in both org A and org B
      const orgA = await signUpAndCreateOrganization({
        auth,
        email: "user-ab-a@example.com",
        password: "password12345",
        handle: "user-ab-a",
        organizationHandle: "org-a",
      });

      const orgB = await signUpAndCreateOrganization({
        auth,
        email: "user-ab-b@example.com",
        password: "password12345",
        handle: "user-ab-b",
        organizationHandle: "org-b",
      });

      // Create a Dedicated runtime in org A
      const { runtimeId } = await createTestRuntime(db, {
        accountId: orgA.organizationId,
        assigneeUserId: orgA.userId,
        name: "user-runtime",
      });

      // Add the same user to org B (they're already in org A from first signup)
      await db.insert(members).values({
        id: crypto.randomUUID(),
        organizationId: orgB.organizationId,
        userId: orgA.userId,
        role: "admin",
        createdAt: new Date(),
      });

      // Connect org A socket
      const cookieA = orgA.headers.get("cookie") ?? "";
      const wsA = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/user`, {
        headers: { Origin: resolvePublicOrigin(), Cookie: cookieA },
      });
      const wsAReady = waitForMessage(wsA, (msg) => msg.type === "noticesChanged", 10_000);

      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => {
          reject(new Error("open A timeout"));
        }, 5000);
        wsA.once("open", () => {
          clearTimeout(t);
          resolve();
        });
        wsA.once("error", reject);
      });

      // Connect the org B socket
      const cookieB = orgB.headers.get("cookie") ?? "";
      const wsB = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/user`, {
        headers: { Origin: resolvePublicOrigin(), Cookie: cookieB },
      });
      const wsBReady = waitForMessage(wsB, (msg) => msg.type === "noticesChanged", 10_000);

      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => {
          reject(new Error("open B timeout"));
        }, 5000);
        wsB.once("open", () => {
          clearTimeout(t);
          resolve();
        });
        wsB.once("error", reject);
      });

      // Both connect-time notices follow subscriber registration.
      await Promise.all([wsAReady, wsBReady]);

      // Publish runtime signal once
      const promiseA = waitForMessage(wsA, (msg) => msg.type === "runtimeChanged", 2000);
      const unrelated = vi.fn();
      wsB.on("message", unrelated);

      await publishForRuntime(db, runtimeId);

      expect((await promiseA).type).toBe("runtimeChanged");
      expect(unrelated).not.toHaveBeenCalled();

      wsA.close();
      wsB.close();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });
  it("publishes under a session fence without re-entering the connection", async () => {
    // The fenced publication runs inside an open transaction. If the fan-out
    // reaches back to the root handle for a SECOND transaction it waits on the
    // connection its own caller is holding: on PGlite's single connection that
    // never returns, and on a pooled backend it escapes the fence and can
    // exhaust the pool. Deadlocking here fails as a timeout, not a bad value.
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startUserWsTestServer();
    try {
      const auth = await getAuth();
      const { headers, organizationId, userId } = await signUpAndCreateOrganization({
        auth,
        email: "rt-fenced@example.com",
        password: "password12345",
        handle: "rt-fenced-user",
        organizationHandle: "rt-fenced-org",
      });

      const task = await scaffoldTask(db, { accountId: organizationId, userId });
      const { runtimeId } = await createTestRuntime(db, {
        accountId: organizationId,
        name: "fenced-runtime",
      });
      const connectionId = crypto.randomUUID();
      await db
        .update(runtimes)
        .set({ activeConnectionId: connectionId, activeConnectionSeq: 1 })
        .where(eq(runtimes.id, runtimeId));

      const cookie = headers.get("cookie") ?? "";
      const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/user`, {
        headers: { Origin: resolvePublicOrigin(), Cookie: cookie },
      });
      const wsReady = waitForMessage(ws, (msg) => msg.type === "noticesChanged", 10_000);
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => {
          reject(new Error("open timeout"));
        }, 5000);
        ws.once("open", () => {
          clearTimeout(t);
          resolve();
        });
        ws.once("error", reject);
      });
      await wsReady;

      const signalPromise = waitForMessage(ws, (msg) => msg.type === "taskListChanged", 2000);
      await publishPostCommitTaskMutation(
        db,
        {
          taskId: task.taskId,
          signals: [{ tag: "taskListChanged" }],
        },
        sessionAuthority(runtimeId, connectionId, 1),
      );
      const signal = await signalPromise;

      expect(signal).toMatchObject({ type: "taskListChanged", projectId: task.projectId });

      ws.close();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
    // Shorter than the suite default on purpose: the regression this guards is a
    // deadlock, so it fails by running out of time and there is nothing to gain
    // from waiting a full minute for that.
  }, 15_000);
});
