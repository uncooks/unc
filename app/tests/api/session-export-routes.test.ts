import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ulid } from "ulid";
import { and, eq, sql } from "drizzle-orm";
import type { PGlite } from "@electric-sql/pglite";
import { getAuth } from "@/server/auth/auth";
import { accounts, sessionExports, fileBlobs, events, members, tasks } from "@/server/db/schema";
import { POST } from "@/app/api/session-export/[exportId]/route";
import { GET as GET_EVENTS } from "@/app/api/session-export/[exportId]/events/route";
import { GET as GET_DOWNLOAD } from "@/app/api/session-export/[exportId]/download/route";
import { signSessionExportToken } from "@/server/engine/session-export";
import {
  EXPORT_DOWNLOAD_DEADLINE_MS,
  EXPORT_CRASH_RELEASE_MS,
  waitForExport,
  registerExport,
  getExport,
  completeExport,
  reserveExportBlob,
} from "@/server/engine/session-export-store";
import { maintainSessionExports } from "@/server/engine/session-export-maintenance";
import { MemoryFileStorage } from "../helpers/memory-file-storage";
import { setFileStorageForTests } from "@/server/storage";
import {
  createSessionExportWaiter,
  setSessionExportWaiterForTests,
} from "@/server/runtime/session-export-waiter";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, signUpAndCreateOrganization } from "../helpers/fixtures";
let db: TestDb, pglite: PGlite, storage: MemoryFileStorage;
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  storage = new MemoryFileStorage();
  setFileStorageForTests("local", storage);
  setSessionExportWaiterForTests(createSessionExportWaiter());
});
afterEach(async () => {
  setFileStorageForTests("local", null);
  await destroyTestDatabase(pglite);
});
async function pending() {
  const s = await scaffoldTask(db, { taskSlug: `export-${ulid().slice(0, 10).toLowerCase()}` });
  const id = ulid();
  await registerExport(db, {
    exportId: id,
    projectId: s.projectId,
    accountId: s.accountId,
    requestedBy: s.userId,
    taskId: s.taskId,
    agentId: s.coordinator.id,
    filename: '雪".zip',
    createdAt: Date.now(),
  });
  return { id, s, token: await signSessionExportToken(id) };
}
function post(
  id: string,
  token: string,
  bytes: BodyInit | null,
  headers: Record<string, string> = {},
) {
  return POST(
    new Request(`https://app.test/api/session-export/${id}?token=${encodeURIComponent(token)}`, {
      method: "POST",
      body: bytes,
      headers,
      ...(bytes instanceof ReadableStream ? { duplex: "half" } : {}),
    }),
    { params: Promise.resolve({ exportId: id }) },
  );
}
function download(id: string, headers?: Headers) {
  return GET_DOWNLOAD(
    new Request(`https://app.test/api/session-export/${id}/download`, { headers }),
    { params: Promise.resolve({ exportId: id }) },
  );
}
async function owner(label = "owner") {
  const unique = ulid().slice(0, 10).toLowerCase();
  return signUpAndCreateOrganization({
    auth: await getAuth(),
    email: `${label}-${unique}@test.example`,
    password: "password12345",
    handle: `${label}${unique}`,
    organizationHandle: `${label}-${unique}`,
  });
}
async function completed() {
  const user = await owner();
  const s = await scaffoldTask(db, {
    accountId: user.organizationId,
    userId: user.userId,
    taskSlug: `complete-${ulid().slice(0, 10).toLowerCase()}`,
  });
  const id = ulid();
  await registerExport(db, {
    exportId: id,
    projectId: s.projectId,
    accountId: s.accountId,
    requestedBy: user.userId,
    taskId: s.taskId,
    agentId: s.coordinator.id,
    filename: '雪".zip',
    createdAt: Date.now(),
  });
  const blob = await reserveExportBlob(db, id);
  const result = await storage.put(blob.objectKey, Buffer.from("ZIP bytes"), { contentLength: 9 });
  expect(await completeExport(db, id, blob.id, result)).toBe(true);
  return { id, s, user, blob };
}
describe("shared session export routes", () => {
  it("shape-checks before token/auth work and binds capabilities to the exact id", async () => {
    const { id, token } = await pending();
    expect((await post("../escape", token, "x")).status).toBe(400);
    expect((await post(id, await signSessionExportToken(ulid()), "x")).status).toBe(401);
    expect((await download("../escape")).status).toBe(400);
    expect((await download(id)).status).toBe(401);
    expect(storage.objects.size).toBe(0);
  });
  it("requires a valid bounded Content-Length and leaves pending state available for retry", async () => {
    const { id, token } = await pending();
    expect((await post(id, token, "zip")).status).toBe(411);
    expect((await post(id, token, "zip", { "content-length": "-1" })).status).toBe(400);
    expect(
      (await post(id, token, "zip", { "content-length": String(256 * 1024 * 1024 + 1) })).status,
    ).toBe(413);
    expect((await getExport(db, id))?.state).toBe("pending");
  });
  it("completes without a local waiter and refuses replayed replacement bytes", async () => {
    const { id, token } = await pending();
    const remote = waitForExport(db, id, new Promise<void>(() => undefined));
    expect((await post(id, token, "original", { "content-length": "8" })).status).toBe(204);
    expect(await remote).toBe(true);
    const row = await getExport(db, id);
    expect(row?.state).toBe("completed");
    expect((await post(id, token, "replacement", { "content-length": "11" })).status).toBe(204);
    expect((await getExport(db, id))?.blobId).toBe(row?.blobId);
    expect([...storage.objects.values()][0]?.bytes.toString()).toBe("original");
  });
  it("keeps a failed/expired upload from publishing and records failed writes for cleanup", async () => {
    const { id, token } = await pending();
    expect((await post(id, token, "short", { "content-length": "10" })).status).toBe(204);
    expect((await getExport(db, id))?.state).toBe("failed");
    expect((await db.select().from(fileBlobs))[0]?.state).toBe("deleting");
    const other = await pending();
    await db
      .update(sessionExports)
      .set({ pendingExpiresAt: new Date(0) })
      .where(eq(sessionExports.id, other.id));
    expect((await post(other.id, other.token, "zip", { "content-length": "3" })).status).toBe(204);
    expect((await getExport(db, other.id))?.blobId).toBeNull();
  });
  it("CASes runtime failure reports and cannot downgrade completed rows", async () => {
    const { id, token } = await pending();
    await post(id, token, null, { "x-unc-export-error": "failed" });
    expect((await getExport(db, id))?.state).toBe("failed");
    const ready = await completed();
    await post(ready.id, await signSessionExportToken(ready.id), null, {
      "x-unc-export-error": "late failure",
    });
    expect((await getExport(db, ready.id))?.state).toBe("completed");
  });
  it("reads the durable pending scope for lossless events and closes the feed after completion/expiry", async () => {
    const { id, token, s } = await pending();
    await db.insert(events).values({
      id: ulid(),
      taskId: s.taskId,
      agentId: s.coordinator.id,
      createdAt: new Date(),
      eventType: "AgentMessage",
      source: "agent",
      payload: {
        type: "AgentMessage",
        agentId: String(s.coordinator.id),
        responseId: 0,
        text: "export this",
      },
    });
    const request = () =>
      GET_EVENTS(
        new Request(
          `https://app.test/api/session-export/${id}/events?token=${encodeURIComponent(token)}`,
        ),
        { params: Promise.resolve({ exportId: id }) },
      );
    const response = await request();
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("export this");
    await db
      .update(sessionExports)
      .set({ pendingExpiresAt: new Date(0) })
      .where(eq(sessionExports.id, id));
    expect((await request()).status).toBe(404);
    expect(
      (
        await GET_EVENTS(new Request(`https://app.test/api/session-export/${id}/events`), {
          params: Promise.resolve({ exportId: id }),
        })
      ).status,
    ).toBe(401);
  });
  it("does not consume for unauthorized callers, survives task deletion, and streams exactly once", async () => {
    const { id, s, user, blob } = await completed();
    const outsider = await owner("outsider");
    expect((await download(id, outsider.headers)).status).toBe(404);
    expect((await getExport(db, id))?.state).toBe("completed");
    await db.delete(tasks).where(eq(tasks.id, s.taskId));
    const responses = await Promise.all([download(id, user.headers), download(id, user.headers)]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 404]);
    const winner = responses.find((r) => r.status === 200);
    if (!winner) throw new Error("no winner");
    expect(winner.headers.get("Content-Disposition")).toContain("filename*=UTF-8''");
    expect(winner.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await winner.text()).toBe("ZIP bytes");
    expect(storage.reads).toHaveLength(1);
    await vi.waitFor(async () => {
      expect((await getExport(db, id))?.blobId).toBeNull();
    });
    expect((await db.select().from(fileBlobs).where(eq(fileBlobs.id, blob.id)))[0]?.state).toBe(
      "deleting",
    );
  });
  it("serves only the requester, and nobody once the account's deletion has started", async () => {
    const { id, s, user } = await completed();
    const mate = await owner("mate");
    await db.insert(members).values({
      id: ulid(),
      organizationId: s.accountId,
      userId: mate.userId,
      role: "member",
      createdAt: new Date(),
    });
    expect((await download(id, mate.headers)).status).toBe(404);
    expect((await getExport(db, id))?.state).toBe("completed");

    await db
      .update(accounts)
      .set({ deletionStartedAt: new Date() })
      .where(eq(accounts.id, s.accountId));
    expect((await download(id, user.headers)).status).toBe(404);
    expect((await getExport(db, id))?.state).toBe("completed");

    await db.update(accounts).set({ deletionStartedAt: null }).where(eq(accounts.id, s.accountId));
    const served = await download(id, user.headers);
    expect(served.status).toBe(200);
    expect(await served.text()).toBe("ZIP bytes");
  });

  it("destroys a parked response at the one-hour deadline before crash release", async () => {
    const { id, user } = await completed();
    const controller = new AbortController();
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms) =>
        ms === EXPORT_DOWNLOAD_DEADLINE_MS ? controller.signal : nativeTimeout(ms),
      );
    const parked = new Readable({
      read() {
        return undefined;
      },
    });
    vi.spyOn(storage, "read").mockResolvedValueOnce(parked);
    try {
      const response = await download(id, user.headers);
      expect(response.status).toBe(200);
      const reader = response.body?.getReader();
      if (!reader) throw new Error("missing body");
      const failed = expect(reader.read()).rejects.toThrow();
      controller.abort();
      await failed;
      expect(parked.destroyed).toBe(true);
      expect(EXPORT_DOWNLOAD_DEADLINE_MS).toBeLessThan(EXPORT_CRASH_RELEASE_MS);
      await vi.waitFor(async () => {
        expect((await getExport(db, id))?.blobId).toBeNull();
      });
    } finally {
      timeout.mockRestore();
    }
  });
  it("keeps consumed bytes until stream release or six-hour crash maintenance, with bounded transitions", async () => {
    const { id } = await completed();
    await db
      .update(sessionExports)
      .set({ state: "consumed", consumedAt: new Date() })
      .where(eq(sessionExports.id, id));
    await db.transaction((tx) => maintainSessionExports(tx, new Date(), 200));
    expect((await getExport(db, id))?.blobId).not.toBeNull();
    await db
      .update(sessionExports)
      .set({ consumedAt: new Date(Date.now() - 7 * 60 * 60 * 1000) })
      .where(eq(sessionExports.id, id));
    await db.transaction((tx) => maintainSessionExports(tx, new Date(), 200));
    expect((await getExport(db, id))?.blobId).toBeNull();
    await db
      .update(sessionExports)
      .set({ createdAt: sql`clock_timestamp() - interval '25 hours'` })
      .where(eq(sessionExports.id, id));
    await db.transaction((tx) => maintainSessionExports(tx, new Date(), 200));
    expect(await getExport(db, id)).toBeNull();
    const one = await pending();
    await db
      .update(sessionExports)
      .set({ pendingExpiresAt: new Date(0) })
      .where(eq(sessionExports.id, one.id));
    const two = await pending();
    await db
      .update(sessionExports)
      .set({ pendingExpiresAt: new Date(0) })
      .where(eq(sessionExports.id, two.id));
    expect(
      (await db.transaction((tx) => maintainSessionExports(tx, new Date(), 1))).transitioned,
    ).toBe(1);
    expect(
      await db
        .select()
        .from(sessionExports)
        .where(and(eq(sessionExports.state, "pending"), sql`true`)),
    ).toHaveLength(1);
  });
});
