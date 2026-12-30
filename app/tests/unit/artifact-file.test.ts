import { fileBlobs } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import { MemoryFileStorage } from "../helpers/memory-file-storage";
import { prepareArtifactBlob } from "@/server/engine/artifact-file";
import { publishBlob } from "@/server/storage/blobs";
import { setFileStorageForTests } from "@/server/storage";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetServerEnvCache } from "@/env/server";
import {
  ARTIFACT_READ_AUDIENCE,
  resolveArtifactBlob,
  runtimeArtifactFileUrl,
  signArtifactReadToken,
  verifyArtifactReadToken,
} from "@/server/engine/artifact-file";
import { signUploadToken } from "@/server/engine/uploads";

let root: string;
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let db: TestDb;

beforeEach(async () => {
  database = await createTestDatabase();
  db = database.db;
  setFileStorageForTests("local", null);
  root = await fsp.mkdtemp(path.join(os.tmpdir(), "unc-artifact-file-"));
  process.env.UPLOADS_DIR = root;
  process.env.RUNTIME_UPLOAD_ORIGIN = "https://runtime-origin.example/base";
  resetServerEnvCache();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await destroyTestDatabase(database.pglite);
  setFileStorageForTests("local", null);
  await fsp.rm(root, { recursive: true, force: true });
  delete process.env.UPLOADS_DIR;
  delete process.env.RUNTIME_UPLOAD_ORIGIN;
  resetServerEnvCache();
});

describe("artifact read capability", () => {
  it("binds one artifact id to the artifact-read audience", async () => {
    const token = await signArtifactReadToken("artifact-row-id");
    await expect(verifyArtifactReadToken(token)).resolves.toEqual({
      artifactId: "artifact-row-id",
    });

    // Upload tokens use the same signing secret but have no audience.
    await expect(verifyArtifactReadToken(await signUploadToken("artifact-row-id"))).resolves.toBe(
      null,
    );
    expect(ARTIFACT_READ_AUDIENCE).toBe("artifact-read");
  });

  it("uses RUNTIME_UPLOAD_ORIGIN and mints a one-artifact URL", async () => {
    const url = new URL(await runtimeArtifactFileUrl("row/not-a-uuid"));
    expect(url.origin).toBe("https://runtime-origin.example");
    expect(url.pathname).toBe("/base/api/artifact-file/row%2Fnot-a-uuid");
    await expect(verifyArtifactReadToken(url.searchParams.get("token") ?? "")).resolves.toEqual({
      artifactId: "row/not-a-uuid",
    });
  });
});

describe("resolveArtifactBlob", () => {
  async function liveBlob(bytes: string): Promise<string> {
    const prepared = await prepareArtifactBlob(db, {
      type: "text",
      filename: "report.txt",
      mimeType: "text/plain",
      bytes: Buffer.from(bytes),
    });
    await db.transaction((tx) => publishBlob(tx, prepared.blobId, prepared.stored));
    return prepared.blobId;
  }

  it("rejects a non-file artifact type and a stored-file artifact without a blob", async () => {
    const storage = new MemoryFileStorage();
    setFileStorageForTests("local", storage);
    const blobId = await liveBlob("commit");
    expect(await resolveArtifactBlob(db, { blobId, type: "commit" })).toBeNull();
    expect(await resolveArtifactBlob(db, { blobId: null, type: "file" })).toBeNull();
    expect(storage.reads).toEqual([]);
  });

  it("uses a live blob locator and refuses a pending blob", async () => {
    const storage = new MemoryFileStorage();
    setFileStorageForTests("local", storage);
    const prepared = await prepareArtifactBlob(db, {
      type: "text",
      filename: "report.txt",
      mimeType: "text/plain",
      bytes: Buffer.from("shared"),
    });
    const artifact = { type: "text" as const, blobId: prepared.blobId };
    expect(await resolveArtifactBlob(db, artifact)).toBeNull();
    await db.transaction((tx) => publishBlob(tx, prepared.blobId, prepared.stored));
    const resolved = await resolveArtifactBlob(db, artifact);
    expect(resolved).toMatchObject({ storage, size: 6 });
    const [blob] = await db.select().from(fileBlobs).where(eq(fileBlobs.id, prepared.blobId));
    expect(resolved?.key).toBe(blob?.objectKey);
  });

  it("admits a diff artifact — it is a stored file like a screenshot or a snippet", async () => {
    setFileStorageForTests("local", new MemoryFileStorage());
    const blobId = await liveBlob("diff --git a/a.ts b/a.ts\n");
    expect(await resolveArtifactBlob(db, { blobId, type: "diff" })).toMatchObject({ size: 25 });
  });
});
