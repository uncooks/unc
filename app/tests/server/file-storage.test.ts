import { resolveArtifactBlob } from "@/server/engine/artifact-file";
import { resolveUploadSource } from "@/server/storage/uploads";
import { deleteUploadsWithLegacyRegistration } from "@/server/storage/legacy-registration";
import { deleteProjectRows } from "@/server/engine/hard-deletion";
import { readUploadText, reclaimStoredFiles } from "../helpers/upload-storage";
import { registerLocalFiles, transferLocalFiles } from "../../scripts/storage-migrate";
import { resetServerEnvCache } from "@/env/server";
import { scaffoldTask } from "../helpers/fixtures";
import { insertArtifact } from "@/server/engine/artifacts";
import {
  uploads,
  artifacts,
  fileBlobs,
  storageMaintenance,
  sessionExports,
} from "@/server/db/schema";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { createServer } from "node:http";
import { Socket } from "node:net";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalFileStorage } from "@/server/storage/local";
import { S3_BODY_IDLE_TIMEOUT_MS, S3FileStorage } from "@/server/storage/s3";
import { MemoryFileStorage } from "@/server/storage/testing";
import { getFileStorage, setFileStorageForTests } from "@/server/storage";
import {
  abandonBlob,
  copyBlob,
  lockPendingBlob,
  publishBlob,
  recordBlobWrite,
  refreshStagingBlob,
  releaseBlob,
  reserveBlob,
} from "@/server/storage/blobs";
import { contentDisposition } from "@/server/storage/content-disposition";
import { PRIVATE_CACHE_CONTROL, WRITE_TIMEOUT_MS } from "@/server/storage/file-storage";
import {
  claimBlobDeletes,
  deleteClaimedBlob,
  registerStorageLegacyFiles,
  runStorageMaintenance,
  seedStorageMaintenance,
  STORAGE_BACKLOG_MS,
  STORAGE_MAINTENANCE_ID,
  STORAGE_REFERENCE_RECHECK_MS,
  STORAGE_TRANSITION_LIMIT,
  transitionStorageBlobs,
} from "@/server/storage/maintenance";
import { finalizePendingUpload } from "@/server/storage/pending-upload";
import {
  downloadContentType,
  parseByteRange,
  previewHeaders,
  serveStoredFile,
  storedObjectHeaders,
} from "@/server/storage/serve";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createStorageMaintenanceJob } from "@/server/scheduler/due-work-jobs";
import type { AppDb } from "@/server/db/client";
import { boundCiLog, ciLogFilename } from "@/server/integrations/forge/ci-log";
const digest = (body: string) => createHash("sha256").update(body).digest("hex");
const metadata = { size: 4, sha256: digest("test") };
afterEach(() => {
  setFileStorageForTests("local", null);
  setFileStorageForTests("s3", null);
  vi.restoreAllMocks();
});

describe("local storage", () => {
  it("writes, verifies, streams ranges, copies and deletes complete and partial objects", async () => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "unc-storage-"));
    try {
      const storage = new LocalFileStorage(root);
      expect(await storage.put("uploads/a", Buffer.from("test"), { contentLength: 4 })).toEqual(
        metadata,
      );
      expect(await storage.stat("uploads/a")).toEqual({ size: 4 });
      const chunks: Buffer[] = [];
      for await (const bytes of (await storage.read("uploads/a", {
        start: 1,
        end: 2,
      })) as AsyncIterable<Buffer>)
        chunks.push(bytes);
      expect(Buffer.concat(chunks).toString()).toBe("es");
      await storage.copyWithin("uploads/a", "uploads/b");
      expect(await fs.readFile(path.join(root, "uploads/b"), "utf8")).toBe("test");
      await fs.writeFile(path.join(root, "uploads/b.partial"), "crashed");
      await storage.delete("uploads/b");
      await storage.delete("uploads/b");
      expect(await storage.stat("uploads/b")).toBeNull();
      await expect(fs.stat(path.join(root, "uploads/b.partial"))).rejects.toThrow();
      await expect(
        storage.put("bad", Readable.from([Buffer.from("too large")]), { contentLength: 2 }),
      ).rejects.toThrow("contentLength");
      expect(await storage.stat("bad")).toBeNull();
      await expect(fs.stat(path.join(root, "bad.partial"))).rejects.toThrow();
      await expect(
        storage.put("missing-length", Buffer.alloc(0), { contentLength: NaN }),
      ).rejects.toThrow("contentLength");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  it("refuses traversal, absolute paths and symlinks without reading their targets", async () => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "unc-storage-"));
    try {
      const storage = new LocalFileStorage(root);
      for (const key of ["../secret", "/etc/passwd", "a/../b", "a\\b", "a//b"])
        await expect(storage.stat(key)).rejects.toThrow();
      await fs.symlink(tmpdir(), path.join(root, "escape"));
      await expect(storage.stat("escape/file")).rejects.toThrow("symlink");
      await expect(storage.delete("escape/file")).rejects.toThrow("symlink");
      await expect(
        storage.put("escape/file", Buffer.alloc(0), { contentLength: 0 }),
      ).rejects.toThrow("symlink");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  it("aborts a parked stream before publication", async () => {
    vi.useFakeTimers();
    const memory = new MemoryFileStorage();
    const source = new Readable({
      read() {
        return undefined;
      },
    });
    const result = memory.put("uploads/parked", source, { contentLength: 1 });
    const rejected = expect(result).rejects.toThrow();
    // Native AbortSignal.timeout is monotonic and independent of fake Date timers.
    const controller = new AbortController();
    const shorter = memory.put(
      "uploads/cancelled",
      new Readable({
        read() {
          return undefined;
        },
      }),
      {
        contentLength: 1,
        signal: controller.signal,
      },
    );
    const cancelled = expect(shorter).rejects.toThrow();
    controller.abort();
    await cancelled;
    source.destroy(new Error("test cancellation"));
    await rejected;
    expect(WRITE_TIMEOUT_MS).toBeLessThan(60 * 60 * 1000);
    expect(memory.objects.size).toBe(0);
    vi.useRealTimers();
  });
});

describe("signing and serving", () => {
  it("keeps a progressing S3 download alive beyond its metadata deadline", async () => {
    vi.useFakeTimers();
    const source = new Readable({
      read() {
        return undefined;
      },
    });
    const storage = new S3FileStorage({
      endpoint: "http://internal.test:3900",
      publicEndpoint: "https://public.test",
      bucket: "private",
      region: "garage",
      forcePathStyle: true,
      accessKeyId: "synthetic-key",
      secretAccessKey: "synthetic-secret",
    });
    vi.spyOn(storage.ioClient.config.requestHandler, "handle").mockResolvedValue({
      response: { statusCode: 200, headers: {}, body: source },
    });
    try {
      const body = await storage.read("uploads/progressing");
      body.resume();
      for (let i = 0; i < 3; i++) {
        source.push(Buffer.from("chunk"));
        await vi.advanceTimersByTimeAsync(S3_BODY_IDLE_TIMEOUT_MS - 1);
        expect(body.destroyed).toBe(false);
      }
      const ended = new Promise<void>((resolve) => body.once("end", resolve));
      source.push(null);
      await ended;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      source.destroy();
      storage.ioClient.destroy();
      storage.signingClient.destroy();
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });
  it("streams a real delayed-header S3 response across prolonged downstream backpressure", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const headerDelayMs = 6_500;
    const payload = Buffer.alloc(16 * 1024 * 1024, "x");
    let requested: () => void = () => undefined;
    const requestReceived = new Promise<void>((resolve) => {
      requested = resolve;
    });
    const server = createServer((_request, response) => {
      setTimeout(() => {
        response.writeHead(200, {
          "content-length": String(payload.length),
          "content-type": "application/octet-stream",
        });
        response.end(payload);
      }, headerDelayMs);
      requested();
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing S3 stub address");
    const endpoint = `http://127.0.0.1:${address.port}`;
    const storage = new S3FileStorage({
      endpoint,
      publicEndpoint: endpoint,
      bucket: "private",
      region: "us-east-1",
      forcePathStyle: true,
      accessKeyId: "synthetic-key",
      secretAccessKey: "synthetic-secret",
    });
    const socketTimeout = vi.spyOn(Socket.prototype, "setTimeout");
    try {
      const reading = storage.read("uploads/real-backpressure");
      await requestReceived;
      // Drive Smithy's deferred timeout registration before releasing response headers.
      await vi.advanceTimersByTimeAsync(headerDelayMs);
      const body = await reading;
      const error = vi.fn();
      body.on("error", error);
      if (body.readableLength === 0)
        await new Promise<void>((resolve) => {
          body.once("readable", resolve);
        });
      expect(body.readableLength).toBeGreaterThanOrEqual(body.readableHighWaterMark);
      // Native socket inactivity uses its own clock: explicitly exclude any positive
      // socket timeout as well as checking the full transfer under fake deadline time.
      expect(socketTimeout.mock.calls.every(([timeout]) => timeout === 0)).toBe(true);
      await vi.advanceTimersByTimeAsync(S3_BODY_IDLE_TIMEOUT_MS * 2);
      expect(body.destroyed).toBe(false);
      const chunks: Buffer[] = [];
      for await (const chunk of body as AsyncIterable<Buffer>) chunks.push(chunk);
      const received = Buffer.concat(chunks);
      expect(received.length).toBe(payload.length);
      expect(createHash("sha256").update(received).digest("hex")).toBe(
        createHash("sha256").update(payload).digest("hex"),
      );
      expect(error).not.toHaveBeenCalled();
    } finally {
      storage.ioClient.destroy();
      storage.signingClient.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });
  it("preserves a healthy S3 body while its consumer is backpressured beyond the idle interval", async () => {
    vi.useFakeTimers();
    const payload = Buffer.alloc(1024 * 1024, "x");
    let offset = 0;
    const source = new Readable({
      read(size) {
        if (offset === payload.length) this.push(null);
        else {
          const next = payload.subarray(offset, offset + size);
          offset += next.length;
          this.push(next);
        }
      },
    });
    const storage = new S3FileStorage({
      endpoint: "http://internal.test:3900",
      publicEndpoint: "https://public.test",
      bucket: "private",
      region: "garage",
      forcePathStyle: true,
      accessKeyId: "synthetic-key",
      secretAccessKey: "synthetic-secret",
    });
    vi.spyOn(storage.ioClient.config.requestHandler, "handle").mockResolvedValue({
      response: { statusCode: 200, headers: {}, body: source },
    });
    try {
      const body = await storage.read("uploads/backpressured");
      const error = vi.fn();
      body.on("error", error);
      await vi.advanceTimersByTimeAsync(0);
      expect(source.isPaused()).toBe(true);
      expect(body.readableLength).toBeGreaterThan(0);
      await vi.advanceTimersByTimeAsync(S3_BODY_IDLE_TIMEOUT_MS * 2);
      expect(body.destroyed).toBe(false);
      expect(source.destroyed).toBe(false);
      const chunks: Buffer[] = [];
      for await (const chunk of body as AsyncIterable<Buffer>) chunks.push(chunk);
      expect(Buffer.concat(chunks)).toEqual(payload);
      expect(error).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      source.destroy();
      storage.ioClient.destroy();
      storage.signingClient.destroy();
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });
  it("rearms the S3 upstream idle timer after downstream backpressure clears", async () => {
    vi.useFakeTimers();
    let remainingChunks = 4;
    const source = new Readable({
      read(size) {
        if (remainingChunks > 0) {
          remainingChunks--;
          this.push(Buffer.alloc(size, "x"));
        }
      },
    });
    const storage = new S3FileStorage({
      endpoint: "http://internal.test:3900",
      publicEndpoint: "https://public.test",
      bucket: "private",
      region: "garage",
      forcePathStyle: true,
      accessKeyId: "synthetic-key",
      secretAccessKey: "synthetic-secret",
    });
    vi.spyOn(storage.ioClient.config.requestHandler, "handle").mockResolvedValue({
      response: { statusCode: 200, headers: {}, body: source },
    });
    try {
      const body = await storage.read("uploads/stalled-after-resume");
      const error = new Promise<Error>((resolve) => body.once("error", resolve));
      await vi.advanceTimersByTimeAsync(0);
      expect(source.isPaused()).toBe(true);
      await vi.advanceTimersByTimeAsync(S3_BODY_IDLE_TIMEOUT_MS * 2);
      expect(body.destroyed).toBe(false);
      body.resume();
      await vi.advanceTimersByTimeAsync(0);
      expect(source.isPaused()).toBe(false);
      await vi.advanceTimersByTimeAsync(S3_BODY_IDLE_TIMEOUT_MS - 1);
      expect(body.destroyed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect((await error).message).toContain("S3 GetObject body idle timeout");
      expect(body.destroyed).toBe(true);
      expect(source.destroyed).toBe(true);
    } finally {
      source.destroy();
      storage.ioClient.destroy();
      storage.signingClient.destroy();
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });
  it("destroys a stalled S3 Get body with a named idle timeout", async () => {
    vi.useFakeTimers();
    const source = new Readable({
      read() {
        return undefined;
      },
    });
    const storage = new S3FileStorage({
      endpoint: "http://internal.test:3900",
      publicEndpoint: "https://public.test",
      bucket: "private",
      region: "garage",
      forcePathStyle: true,
      accessKeyId: "synthetic-key",
      secretAccessKey: "synthetic-secret",
    });
    vi.spyOn(storage.ioClient.config.requestHandler, "handle").mockResolvedValue({
      response: { statusCode: 200, headers: {}, body: source },
    });
    try {
      const body = await storage.read("uploads/stalled");
      body.resume();
      const error = new Promise<Error>((resolve) => body.once("error", resolve));
      await vi.advanceTimersByTimeAsync(S3_BODY_IDLE_TIMEOUT_MS);
      expect((await error).message).toContain("S3 GetObject body idle timeout");
      expect(body.destroyed).toBe(true);
      expect(source.destroyed).toBe(true);
    } finally {
      storage.ioClient.destroy();
      storage.signingClient.destroy();
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });
  it("presigns the configured public endpoint and every response override offline", async () => {
    const storage = new S3FileStorage({
      endpoint: "http://internal.test:3900",
      publicEndpoint: "https://public.test:4444",
      bucket: "private",
      region: "garage",
      forcePathStyle: true,
      accessKeyId: "synthetic-key",
      secretAccessKey: "synthetic-secret",
    });
    const disposition = contentDisposition("attachment", '雪"\\file\r\n.svg');
    expect(disposition).not.toMatch(/[\r\n]/);
    expect(disposition).toContain('\\"');
    expect(disposition).toContain("%E9%9B%AA");
    const url = new URL(
      await storage.signGet("uploads/object", {
        contentType: "application/octet-stream",
        contentDisposition: disposition,
        cacheControl: PRIVATE_CACHE_CONTROL,
        ttlSeconds: 300,
      }),
    );
    expect(url.origin).toBe("https://public.test:4444");
    expect(url.pathname).toBe("/private/uploads/object");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("300");
    expect(url.searchParams.get("response-content-disposition")).toBe(disposition);
    expect(url.searchParams.get("response-content-type")).toBe("application/octet-stream");
    expect(url.searchParams.get("response-cache-control")).toBe(PRIVATE_CACHE_CONTROL);
    expect(url.href).not.toContain("synthetic-secret");
    expect(url.href).not.toContain("internal.test");
    storage.ioClient.destroy();
    storage.signingClient.destroy();
  });
  it("selects safe proxy and stored headers independently", () => {
    expect(
      storedObjectHeaders("artifact", {
        filename: "page.html",
        mimeType: "text/html",
        artifactType: "html-snippet",
      }).contentType,
    ).toBe("application/octet-stream");
    expect(
      previewHeaders("artifact", {
        filename: "page.html",
        mimeType: "text/html",
        artifactType: "html-snippet",
      })["Content-Security-Policy"],
    ).toContain("sandbox");
    expect(downloadContentType("upload", { filename: "evil.svg", mimeType: "image/svg+xml" })).toBe(
      "application/octet-stream",
    );
    expect(
      downloadContentType("artifact", {
        filename: "movie.mp4",
        mimeType: "video/mp4",
        artifactType: "video",
      }),
    ).toBe("video/mp4");
    expect(
      previewHeaders("upload", { filename: "file", mimeType: "text/html\r\nBad: 1" })[
        "Content-Type"
      ],
    ).toBe("application/octet-stream");
  });
  it("redirects browser previews/downloads but streams capabilities, local and sandboxed previews", async () => {
    const storage = new MemoryFileStorage("s3");
    await storage.put("uploads/object", Buffer.from("test"), { contentLength: 4 });
    const options = {
      storage,
      key: "uploads/object",
      size: 4,
      route: "upload" as const,
      metadata: { filename: "file.txt", mimeType: "text/plain" },
      hasExactCapability: false,
    };
    const preview = await serveStoredFile(new Request("https://app.test/file"), options);
    expect(preview.status).toBe(302);
    expect(storage.reads).toHaveLength(0);
    expect(storage.signed[0]?.options).toMatchObject({
      ttlSeconds: 3600,
      contentType: "text/plain; charset=utf-8",
    });
    const download = await serveStoredFile(
      new Request("https://app.test/file?download=1"),
      options,
    );
    expect(download.status).toBe(302);
    expect(storage.signed[1]?.options.contentDisposition).toMatch(/^attachment;/);
    const runtime = await serveStoredFile(
      new Request("https://app.test/file?download=1", { headers: { Range: "bytes=1-2" } }),
      { ...options, hasExactCapability: true },
    );
    expect(runtime.status).toBe(206);
    expect(await runtime.text()).toBe("es");
    expect(runtime.headers.get("Cache-Control")).toBe(PRIVATE_CACHE_CONTROL);
    const html = await serveStoredFile(new Request("https://app.test/file"), {
      ...options,
      route: "artifact",
      metadata: { filename: "a.html", mimeType: "text/html", artifactType: "html-snippet" },
    });
    expect(html.status).toBe(200);
    expect(html.headers.get("Content-Security-Policy")).toContain("sandbox");
    await html.text();
    const proxy = await serveStoredFile(new Request("https://app.test/file"), {
      ...options,
      proxyPreviews: true,
    });
    expect(proxy.status).toBe(200);
    await proxy.text();
    const unsatisfiable = await serveStoredFile(
      new Request("https://app.test/file", { headers: { Range: "bytes=4-" } }),
      { ...options, proxyPreviews: true },
    );
    expect(unsatisfiable.status).toBe(416);
    expect(parseByteRange("bytes=-2", 4)).toEqual({ start: 2, end: 3 });
    expect(parseByteRange("bytes=2-1", 4)).toBeNull();
    expect(parseByteRange("bytes=0-0,2-3", 4)).toBeNull();
  });
});

async function claimMaintenance(db: AppDb) {
  await seedStorageMaintenance(db);
  const token = randomUUID();
  await db
    .update(storageMaintenance)
    .set({ claimToken: token, claimUntil: new Date(Date.now() + 60 * 60 * 1000) })
    .where(eq(storageMaintenance.id, STORAGE_MAINTENANCE_ID));
  return { token };
}
describe("durable blob lifecycle", () => {
  it("commits reservations before publication and refuses transaction reservations", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const blob = await reserveBlob(db, { backend: "local", kind: "upload", key: "uploads/test" });
      await expect(
        db.transaction(async (tx) => {
          await reserveBlob(tx, { backend: "local", kind: "upload", key: "uploads/rejected" });
        }),
      ).rejects.toThrow("root database");
      await expect(
        db.transaction(async (tx) => {
          await lockPendingBlob(tx, blob.id);
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect((await db.select().from(fileBlobs))[0]?.state).toBe("pending");
      await db.transaction(async (tx) => {
        await lockPendingBlob(tx, blob.id);
        await publishBlob(tx, blob.id, metadata);
      });
      await abandonBlob(db, blob.id);
      expect((await db.select().from(fileBlobs))[0]?.state).toBe("live");
      await expect(db.transaction((tx) => lockPendingBlob(tx, blob.id))).rejects.toThrow("pending");
      expect(await db.transaction((tx) => releaseBlob(tx, blob.id))).toBe(true);
      expect((await db.select().from(fileBlobs))[0]?.state).toBe("deleting");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("expires pending objects, refreshes staging, keeps referenced blobs and retries partial deletes", async () => {
    const { db, pglite } = await createTestDatabase();
    const storage = new MemoryFileStorage();
    setFileStorageForTests("local", storage);
    try {
      const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
      const pending = await reserveBlob(db, {
        backend: "local",
        kind: "upload",
        key: "uploads/pending",
        now: old,
      });
      await storage.put(pending.objectKey, Buffer.from("test"), { contentLength: 4 });
      const staging = await reserveBlob(db, {
        backend: "local",
        kind: "slack-staging",
        key: "slack-staging/one",
        dedupeKey: "checkpoint",
      });
      expect((await refreshStagingBlob(db, "checkpoint")).status).toBe("pending");
      await db.transaction((tx) => publishBlob(tx, staging.id, metadata));
      expect((await refreshStagingBlob(db, "checkpoint", 5)).status).toBe("mismatch");
      expect((await refreshStagingBlob(db, "checkpoint", 4)).status).toBe("refreshed");
      const kept = await reserveBlob(db, { backend: "local", kind: "upload", key: "uploads/kept" });
      await db.transaction(async (tx) => {
        await lockPendingBlob(tx, kept.id);
        await tx.insert(sessionExports).values({
          id: "fixture",
          accountId: "account",
          projectId: "project",
          taskId: "task",
          agentId: 1,
          filename: "a.zip",
          state: "completed",
          blobId: kept.id,
          pendingExpiresAt: new Date(),
        });
        await publishBlob(tx, kept.id, metadata);
      });
      await db.update(fileBlobs).set({ createdAt: old }).where(eq(fileBlobs.id, kept.id));
      const claim = await claimMaintenance(db);
      expect((await transitionStorageBlobs(db, claim)).pending).toBe(1);
      const candidates = await claimBlobDeletes(db, claim);
      expect(candidates.map((blob) => blob.id)).toContain(pending.id);
      expect((await db.select().from(fileBlobs).where(eq(fileBlobs.id, kept.id)))[0]?.state).toBe(
        "live",
      );
      const target = candidates[0];
      if (!target) throw new Error("missing deletion candidate");
      vi.spyOn(storage, "delete").mockRejectedValueOnce(new Error("private signed URL secret"));
      expect(await deleteClaimedBlob(db, target)).toBe(false);
      const failed = (await db.select().from(fileBlobs).where(eq(fileBlobs.id, target.id)))[0];
      expect(failed?.attempts).toBe(1);
      expect(failed?.lastError).toBe("Error");
      await db
        .update(fileBlobs)
        .set({ nextAttemptAt: new Date(0) })
        .where(eq(fileBlobs.id, target.id));
      const [retry] = await claimBlobDeletes(db, claim);
      if (!retry) throw new Error("missing retry");
      expect(await deleteClaimedBlob(db, target)).toBe(false);
      expect(await deleteClaimedBlob(db, retry)).toBe(true);
      expect(storage.objects.has(pending.objectKey)).toBe(false);
      await db.delete(sessionExports).where(eq(sessionExports.id, "fixture"));
      await db
        .update(fileBlobs)
        .set({ referenceCheckedAt: new Date(Date.now() - STORAGE_REFERENCE_RECHECK_MS) })
        .where(eq(fileBlobs.id, kept.id));
      await transitionStorageBlobs(db, claim);
      expect((await db.select().from(fileBlobs).where(eq(fileBlobs.id, kept.id)))[0]?.state).toBe(
        "deleting",
      );
      await expect(transitionStorageBlobs(db, { token: "wrong" })).rejects.toThrow("lease lost");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("copies across backends and returns the digest", async () => {
    const local = new MemoryFileStorage("local"),
      s3 = new MemoryFileStorage("s3");
    setFileStorageForTests("local", local);
    setFileStorageForTests("s3", s3);
    await local.put("source", Buffer.from("test"), { contentLength: 4 });
    expect(
      await copyBlob({ backend: "local", objectKey: "source", sizeBytes: 4 }, "s3", "target"),
    ).toEqual(metadata);
    expect(
      await copyBlob({ backend: "s3", objectKey: "target", sizeBytes: 4 }, "s3", "copy"),
    ).toEqual(metadata);
    expect(s3.objects.get("copy")?.bytes.toString()).toBe("test");
  });
  it("registers a seeded singleton due-work job and bounds reference scanning", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const job = createStorageMaintenanceJob(db);
      const claimed = await job.claim(db, { limit: 1 });
      expect(claimed).toHaveLength(1);
      expect(await job.claim(db, { limit: 1 })).toHaveLength(0);
      const [item] = claimed;
      if (!item) throw new Error("missing singleton");
      const outcome = await job.run(item);
      await job.complete(item, outcome);
      expect((await db.select().from(storageMaintenance))[0]?.claimToken).toBeNull();
      const old = new Date(Date.now() - 60 * 60 * 1000);
      await db.insert(fileBlobs).values(
        Array.from({ length: STORAGE_TRANSITION_LIMIT + 1 }, (_, i) => ({
          id: randomUUID(),
          backend: "local" as const,
          kind: "upload" as const,
          state: "live" as const,
          objectKey: `uploads/bound-${String(i)}`,
          createdAt: old,
        })),
      );
      await transitionStorageBlobs(db, await claimMaintenance(db));
      expect(
        await db
          .select()
          .from(fileBlobs)
          .where(and(eq(fileBlobs.state, "deleting"), sql`true`)),
      ).toHaveLength(STORAGE_TRANSITION_LIMIT);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("blob-backed CI logs", () => {
  it("bounds CI logs at line boundaries and sanitizes their filenames", () => {
    expect(ciLogFilename("../test secret", "../../job")).toBe("ci-test-secret-job.log");
    const log = "first line\n" + "tail context\n".repeat(300);
    const bounded = boundCiLog(log, 512);
    expect(bounded.length).toBeLessThanOrEqual(512);
    expect(bounded.toString()).toContain("bytes truncated");
    expect(bounded.toString().endsWith("tail context\n")).toBe(true);
  });
  it("finalizes a staged CI log atomically and abandons unused staging", async () => {
    const { db, pglite } = await createTestDatabase();
    const storage = new MemoryFileStorage();
    setFileStorageForTests("local", storage);
    try {
      const s = await scaffoldTask(db);
      const body = boundCiLog("original log");
      const filename = ciLogFilename("test", "job");
      const staged = await reserveBlob(db, {
        backend: "local",
        kind: "upload",
        key: `uploads/${randomUUID()}`,
      });
      await recordBlobWrite(
        db,
        staged.id,
        await storage.put(staged.objectKey, body, { contentLength: body.length }),
      );
      const unused = await reserveBlob(db, {
        backend: "local",
        kind: "upload",
        key: `uploads/${randomUUID()}`,
      });
      const input = {
        blobId: staged.id,
        projectId: s.projectId,
        taskId: s.taskId,
        filename,
        mimeType: "text/plain",
      };
      await expect(
        db.transaction(async (tx) => {
          await finalizePendingUpload(tx, input);
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect(await db.select().from(uploads)).toEqual([]);
      const first = await db.transaction((tx) => finalizePendingUpload(tx, input));
      await abandonBlob(db, unused.id);
      const [upload] = await db.select().from(uploads);
      if (!upload) throw new Error("CI log upload missing");
      expect(first).toEqual({ uploadId: upload.id, filename });
      expect(upload.storedPath).toBeNull();
      expect(upload.blobId).toBe(staged.id);
      expect(await readUploadText(db, upload)).toBe("original log");
      const blobs = await db.select().from(fileBlobs);
      expect(blobs.filter((blob) => blob.state === "live")).toHaveLength(1);
      expect(blobs.every((blob) => blob.id === upload.blobId || blob.state === "deleting")).toBe(
        true,
      );
      expect(await db.select().from(uploads)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("local storage registration and transfer", () => {
  it("automatically registers a shared legacy path without filesystem access and keeps it readable", async () => {
    const { db, pglite } = await createTestDatabase();
    const root = await fs.mkdtemp(path.join(tmpdir(), "unc-storage-auto-register-"));
    vi.stubEnv("UPLOADS_DIR", root);
    resetServerEnvCache();
    try {
      const s = await scaffoldTask(db);
      const key = "legacy/share.txt";
      const local = getFileStorage("local");
      await local.put(key, Buffer.from("test"), { contentLength: 4 });
      const storedPath = path.join(root, key);
      const id = randomUUID();
      await db.insert(uploads).values({
        id,
        projectId: s.projectId,
        taskId: s.taskId,
        uploadedBy: s.userId,
        filename: "share.txt",
        mimeType: "text/plain",
        sizeBytes: 4,
        storedPath,
      });
      const artifact = await insertArtifact(db, {
        id: randomUUID(),
        taskId: s.taskId,
        type: "text",
        title: "share.txt",
        refData: { storedPath, filename: "share.txt", mimeType: "text/plain" },
      });
      const stat = vi.spyOn(local, "stat");
      const read = vi.spyOn(local, "read");
      await runStorageMaintenance(db, await claimMaintenance(db));
      expect(stat).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      const [upload] = await db.select().from(uploads).where(eq(uploads.id, id));
      const [registeredArtifact] = await db
        .select()
        .from(artifacts)
        .where(eq(artifacts.id, artifact.id));
      const [blob] = await db.select().from(fileBlobs);
      expect(blob).toMatchObject({
        backend: "local",
        objectKey: key,
        state: "live",
        sizeBytes: null,
        sha256: null,
      });
      expect(upload?.blobId).toBe(blob?.id);
      expect(registeredArtifact?.blobId).toBe(blob?.id);
      if (!upload || !registeredArtifact) throw new Error("Registration dropped a resource");
      expect(await readUploadText(db, upload)).toBe("test");
      const resolved = await resolveArtifactBlob(db, registeredArtifact);
      expect(resolved?.size).toBe(4);
      if (!resolved) throw new Error("Registered artifact is unreadable");
      const chunks: Buffer[] = [];
      for await (const chunk of (await resolved.storage.read(
        resolved.key,
      )) as AsyncIterable<Buffer>)
        chunks.push(chunk);
      expect(Buffer.concat(chunks).toString()).toBe("test");
      await db.transaction((tx) => deleteUploadsWithLegacyRegistration(tx, eq(uploads.id, id)));
      await reclaimStoredFiles(db);
      expect(await local.stat(key)).toEqual({ size: 4 });
    } finally {
      vi.unstubAllEnvs();
      resetServerEnvCache();
      await destroyTestDatabase(pglite);
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("bounds registration, persists keysets across passes, and registers missing-volume paths", async () => {
    const { db, pglite } = await createTestDatabase();
    const root = path.join(tmpdir(), randomUUID());
    vi.stubEnv("UPLOADS_DIR", root);
    resetServerEnvCache();
    try {
      const s = await scaffoldTask(db);
      const rows = Array.from({ length: STORAGE_TRANSITION_LIMIT + 1 }, (_, i) => ({
        id: randomUUID(),
        projectId: s.projectId,
        taskId: s.taskId,
        uploadedBy: s.userId,
        filename: `file-${String(i)}.txt`,
        mimeType: "text/plain",
        sizeBytes: 4,
        storedPath: path.join(root, `file-${String(i)}.txt`),
      })).sort((a, b) => a.id.localeCompare(b.id));
      await db.insert(uploads).values(rows);
      const artifact = await insertArtifact(db, {
        id: randomUUID(),
        taskId: s.taskId,
        type: "text",
        title: "last.txt",
        refData: {
          storedPath: path.join(root, "last.txt"),
          filename: "last.txt",
          mimeType: "text/plain",
        },
      });
      const claim = await claimMaintenance(db);
      const started = Date.now();
      const nextDue = await runStorageMaintenance(db, claim);
      expect(nextDue.getTime()).toBeGreaterThanOrEqual(started + STORAGE_BACKLOG_MS);
      expect(nextDue.getTime()).toBeLessThanOrEqual(Date.now() + STORAGE_BACKLOG_MS);
      expect(await db.select().from(fileBlobs)).toHaveLength(STORAGE_TRANSITION_LIMIT);
      const [cursor] = await db.select().from(storageMaintenance);
      expect(cursor?.legacyUploadCursor).toBe(rows[STORAGE_TRANSITION_LIMIT - 1]?.id);
      expect(await registerStorageLegacyFiles(db, claim)).toBe(2);
      expect(await db.select().from(fileBlobs)).toHaveLength(rows.length + 1);
      expect(
        (await db.select().from(artifacts).where(eq(artifacts.id, artifact.id)))[0]?.blobId,
      ).toBeTruthy();
      expect(await registerStorageLegacyFiles(db, claim)).toBe(0);
      expect((await db.select().from(storageMaintenance))[0]).toMatchObject({
        legacyUploadCursor: null,
        legacyArtifactCursor: null,
      });
      await expect(fs.stat(root)).rejects.toMatchObject({ code: "ENOENT" });
      const [missingUpload] = await db.select().from(uploads);
      if (!missingUpload) throw new Error("Missing legacy upload fixture");
      await expect(resolveUploadSource(db, missingUpload)).rejects.toThrow("unavailable");
    } finally {
      vi.unstubAllEnvs();
      resetServerEnvCache();
      await destroyTestDatabase(pglite);
    }
  });

  it("advances past unsafe locators and logs only the row id", async () => {
    const { db, pglite } = await createTestDatabase();
    const root = path.join(tmpdir(), randomUUID());
    vi.stubEnv("UPLOADS_DIR", root);
    resetServerEnvCache();
    try {
      const s = await scaffoldTask(db);
      const id = randomUUID();
      const unsafe = path.join(root, "..", "private-outside.txt");
      await db.insert(uploads).values({
        id,
        projectId: s.projectId,
        taskId: s.taskId,
        uploadedBy: s.userId,
        filename: "unsafe.txt",
        mimeType: "text/plain",
        sizeBytes: 4,
        storedPath: unsafe,
      });
      const log = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const local = getFileStorage("local");
      const stat = vi.spyOn(local, "stat");
      const claim = await claimMaintenance(db);
      expect(await registerStorageLegacyFiles(db, claim)).toBe(1);
      expect(await db.select().from(fileBlobs)).toHaveLength(0);
      expect(stat).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith("[storage] Skipping unsafe legacy locator for row", id);
      expect(JSON.stringify(log.mock.calls)).not.toContain(unsafe);
    } finally {
      vi.unstubAllEnvs();
      resetServerEnvCache();
      await destroyTestDatabase(pglite);
    }
  });

  it("registers draft uploads and artifact locators before a project cascade", async () => {
    const { db, pglite } = await createTestDatabase();
    const root = await fs.mkdtemp(path.join(tmpdir(), "unc-storage-project-delete-"));
    vi.stubEnv("UPLOADS_DIR", root);
    resetServerEnvCache();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const key = "legacy/project.txt";
      await getFileStorage("local").put(key, Buffer.from("test"), { contentLength: 4 });
      const storedPath = path.join(root, key);
      await db.insert(uploads).values({
        id: randomUUID(),
        projectId: s.projectId,
        draftId: "draft",
        uploadedBy: s.userId,
        filename: "project.txt",
        mimeType: "text/plain",
        sizeBytes: 4,
        storedPath,
      });
      await insertArtifact(db, {
        id: randomUUID(),
        taskId: s.taskId,
        type: "text",
        title: "project.txt",
        refData: { storedPath, filename: "project.txt", mimeType: "text/plain" },
      });
      await deleteProjectRows(db, { accountId: s.accountId, projectId: s.projectId });
      expect(await db.select().from(uploads)).toHaveLength(0);
      expect(await db.select().from(artifacts)).toHaveLength(0);
      expect(await db.select().from(fileBlobs)).toHaveLength(1);
      await reclaimStoredFiles(db);
      expect(await getFileStorage("local").stat(key)).toBeNull();
    } finally {
      vi.unstubAllEnvs();
      resetServerEnvCache();
      await destroyTestDatabase(pglite);
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  it("registers a shared path once and atomically transfers upload plus artifact references", async () => {
    const { db, pglite } = await createTestDatabase();
    const root = await fs.mkdtemp(path.join(tmpdir(), "unc-storage-register-"));
    vi.stubEnv("UPLOADS_DIR", root);
    resetServerEnvCache();
    try {
      const s = await scaffoldTask(db);
      const id = randomUUID();
      const key = `${id}/share.pdf`;
      await getFileStorage("local").put(key, Buffer.from("test"), { contentLength: 4 });
      const storedPath = path.join(root, key);
      await db.insert(uploads).values({
        id,
        projectId: s.projectId,
        taskId: s.taskId,
        uploadedBy: s.userId,
        filename: "share.pdf",
        mimeType: "application/pdf",
        sizeBytes: 4,
        storedPath,
      });
      const artifact = await insertArtifact(db, {
        id: randomUUID(),
        taskId: s.taskId,
        type: "file",
        title: "share.pdf",
        refData: { filename: "share.pdf", mimeType: "application/pdf", storedPath },
      });
      await registerLocalFiles(db, { dryRun: true });
      expect(await db.select().from(fileBlobs)).toHaveLength(0);
      expect((await registerLocalFiles(db)).registered).toBe(1);
      expect((await registerLocalFiles(db)).registered).toBe(0);
      const [registered] = await db.select().from(fileBlobs);
      expect(registered?.backend).toBe("local");
      const s3 = new MemoryFileStorage("s3");
      setFileStorageForTests("s3", s3);
      for (const [key, value] of Object.entries({
        FILE_STORAGE_BACKEND: "s3",
        S3_ENDPOINT: "http://internal.test",
        S3_PUBLIC_ENDPOINT: "https://public.test",
        S3_BUCKET: "private",
        S3_REGION: "garage",
        AWS_ACCESS_KEY_ID: "synthetic",
        AWS_SECRET_ACCESS_KEY: "synthetic",
      }))
        vi.stubEnv(key, value);
      resetServerEnvCache();
      expect((await transferLocalFiles(db, { dryRun: true })).transferred).toBe(0);
      expect(s3.objects.size).toBe(0);
      expect((await transferLocalFiles(db)).transferred).toBe(1);
      const [migrated] = await db.select().from(fileBlobs);
      expect(migrated?.backend).toBe("s3");
      expect(migrated?.state).toBe("live");
      const [upload] = await db.select().from(uploads).where(eq(uploads.id, id));
      const [attached] = await db.select().from(artifacts).where(eq(artifacts.id, artifact.id));
      expect(upload?.blobId).toBe(migrated?.id);
      expect(attached?.blobId).toBe(migrated?.id);
      expect(upload?.storedPath).toBeNull();
      expect(migrated && s3.objects.get(migrated.objectKey)?.headers?.contentType).toBe(
        "application/pdf",
      );
      expect(await fs.readFile(storedPath, "utf8")).toBe("test");
      expect((await transferLocalFiles(db)).transferred).toBe(0);
    } finally {
      vi.unstubAllEnvs();
      resetServerEnvCache();
      await destroyTestDatabase(pglite);
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  it("keeps source references on failed read-back verification and tracks the destination for cleanup", async () => {
    const { db, pglite } = await createTestDatabase();
    const root = await fs.mkdtemp(path.join(tmpdir(), "unc-storage-transfer-"));
    vi.stubEnv("UPLOADS_DIR", root);
    resetServerEnvCache();
    try {
      const s = await scaffoldTask(db);
      const key = "legacy/report.txt";
      await getFileStorage("local").put(key, Buffer.from("test"), { contentLength: 4 });
      const id = randomUUID();
      await db.insert(uploads).values({
        id,
        projectId: s.projectId,
        taskId: s.taskId,
        filename: "report.txt",
        mimeType: "text/plain",
        sizeBytes: 4,
        storedPath: path.join(root, key),
      });
      await registerLocalFiles(db);
      const [source] = await db.select().from(fileBlobs);
      const s3 = new MemoryFileStorage("s3");
      setFileStorageForTests("s3", s3);
      for (const [key, value] of Object.entries({
        FILE_STORAGE_BACKEND: "s3",
        S3_ENDPOINT: "http://internal.test",
        S3_PUBLIC_ENDPOINT: "https://public.test",
        S3_BUCKET: "private",
        S3_REGION: "garage",
        AWS_ACCESS_KEY_ID: "synthetic",
        AWS_SECRET_ACCESS_KEY: "synthetic",
      }))
        vi.stubEnv(key, value);
      resetServerEnvCache();
      vi.spyOn(s3, "read").mockResolvedValueOnce(Readable.from([Buffer.from("evil")]));
      await expect(transferLocalFiles(db)).rejects.toThrow("checksum");
      expect((await db.select().from(uploads).where(eq(uploads.id, id)))[0]?.blobId).toBe(
        source?.id,
      );
      expect((await db.select().from(fileBlobs).where(eq(fileBlobs.backend, "s3")))[0]?.state).toBe(
        "deleting",
      );
      await expect(
        transferLocalFiles(db, { afterPut: () => Promise.reject(new Error("crash after put")) }),
      ).rejects.toThrow("crash");
      expect((await db.select().from(uploads).where(eq(uploads.id, id)))[0]?.blobId).toBe(
        source?.id,
      );
      expect((await transferLocalFiles(db)).transferred).toBe(1);
    } finally {
      vi.unstubAllEnvs();
      resetServerEnvCache();
      await destroyTestDatabase(pglite);
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
