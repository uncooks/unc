import { randomUUID, createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { config as loadEnv } from "dotenv";
import { and, eq, gt, isNull, ne, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { serverEnv } from "../src/env/server";
import type { AppDb } from "../src/server/db/client";
import {
  appRelations,
  artifacts,
  fileBlobs,
  images,
  uploads,
  type FileBlobKind,
} from "../src/server/db/schema";
import { getFileStorage } from "../src/server/storage";
import {
  registerLegacyPath,
  type LegacyRegistrationOptions,
} from "../src/server/storage/legacy-registration";
import {
  reserveBlob,
  lockPendingBlob,
  publishBlob,
  abandonBlob,
} from "../src/server/storage/blobs";
import { writeSignal, type ObjectHeaders } from "../src/server/storage/file-storage";
import { storedObjectHeaders } from "../src/server/storage/serve";
import { isJsonObject } from "../src/lib/json-value";

const PAGE_SIZE = 500;
const SCRIPT_CONNECT_TIMEOUT_MS = 10_000;
const SCRIPT_KEEPALIVE_DELAY_MS = 10_000;
const SCRIPT_QUERY_TIMEOUT_MS = 60_000;

export interface StorageMigrationOptions {
  dryRun?: boolean;
  afterPut?: (blobId: string) => Promise<void>;
}
export interface StorageMigrationCounts {
  scanned: number;
  registered: number;
  transferred: number;
  missing: number;
}
const counts = (): StorageMigrationCounts => ({
  scanned: 0,
  registered: 0,
  transferred: 0,
  missing: 0,
});

async function registerPath(
  db: AppDb,
  storedPath: string,
  kind: FileBlobKind,
  options: StorageMigrationOptions,
  result: StorageMigrationCounts,
  reference: Omit<LegacyRegistrationOptions, "dryRun"> = {},
): Promise<void> {
  const status = await db.transaction((tx) =>
    registerLegacyPath(tx, storedPath, kind, { ...reference, dryRun: options.dryRun }),
  );
  if (status === "unsafe") result.missing++;
  if (status === "registered") result.registered++;
}

/** Keyset pages cover legacy resources and pending-DM checkpoint references. */
export async function registerLocalFiles(
  db: AppDb,
  options: StorageMigrationOptions = {},
): Promise<StorageMigrationCounts> {
  const result = counts();
  let cursor: string | undefined;
  for (;;) {
    const page = await db
      .select()
      .from(uploads)
      .where(
        and(
          isNull(uploads.blobId),
          sql`${uploads.storedPath} IS NOT NULL`,
          cursor ? gt(uploads.id, cursor) : undefined,
        ),
      )
      .orderBy(uploads.id)
      .limit(PAGE_SIZE);
    if (!page.length) break;
    for (const row of page) {
      result.scanned++;
      if (row.storedPath !== null)
        await registerPath(db, row.storedPath, "upload", options, result, { resourceId: row.id });
    }
    cursor = page.at(-1)?.id;
  }
  cursor = undefined;
  for (;;) {
    const page = await db
      .select()
      .from(artifacts)
      .where(
        and(
          isNull(artifacts.blobId),
          sql`jsonb_typeof(${artifacts.refData}->'storedPath') = 'string'`,
          cursor ? gt(artifacts.id, cursor) : undefined,
        ),
      )
      .orderBy(artifacts.id)
      .limit(PAGE_SIZE);
    if (!page.length) break;
    for (const row of page) {
      result.scanned++;
      if (isJsonObject(row.refData) && typeof row.refData.storedPath === "string")
        await registerPath(db, row.refData.storedPath, "artifact", options, result, {
          resourceId: row.id,
        });
    }
    cursor = page.at(-1)?.id;
  }
  return result;
}

/** Object key prefix per transferable blob kind; slack-staging keys are built separately. */
const BLOB_KEY_PREFIX: Record<Exclude<FileBlobKind, "slack-staging">, string> = {
  upload: "uploads",
  artifact: "artifacts",
  "session-export": "uploads",
  "diff-snapshot": "diff-snapshots",
  image: "images",
};

async function transferHeaders(
  db: AppDb,
  id: string,
  _dedupeKey: string | null,
): Promise<ObjectHeaders> {
  const [artifact] = await db.select().from(artifacts).where(eq(artifacts.blobId, id)).limit(1);
  if (artifact) {
    const ref = isJsonObject(artifact.refData) ? artifact.refData : {};
    return storedObjectHeaders("artifact", {
      filename: typeof ref.filename === "string" ? ref.filename : artifact.title,
      mimeType: typeof ref.mimeType === "string" ? ref.mimeType : "application/octet-stream",
      artifactType: artifact.type,
    });
  }
  const [image] = await db.select().from(images).where(eq(images.blobId, id)).limit(1);
  if (image)
    return storedObjectHeaders("upload", { filename: `${image.id}.png`, mimeType: image.mimeType });
  const [upload] = await db.select().from(uploads).where(eq(uploads.blobId, id)).limit(1);
  return upload
    ? storedObjectHeaders("upload", upload)
    : {
        contentType: "application/octet-stream",
        contentDisposition: "attachment",
        cacheControl: "private, no-store",
      };
}

/** Source files remain on the operator's old volume after the atomic reference swap. */
export async function transferLocalFiles(
  db: AppDb,
  options: StorageMigrationOptions = {},
): Promise<StorageMigrationCounts> {
  if (serverEnv().FILE_STORAGE_BACKEND !== "s3")
    throw new Error("Transfer requires FILE_STORAGE_BACKEND=s3");
  const result = counts();
  let cursor: string | undefined;
  for (;;) {
    const page = await db
      .select()
      .from(fileBlobs)
      .where(
        and(
          eq(fileBlobs.backend, "local"),
          eq(fileBlobs.state, "live"),
          ne(fileBlobs.kind, "session-export"),
          cursor ? gt(fileBlobs.id, cursor) : undefined,
        ),
      )
      .orderBy(fileBlobs.id)
      .limit(PAGE_SIZE);
    if (!page.length) break;
    for (const source of page) {
      result.scanned++;
      const local = getFileStorage("local");
      const stat = await local.stat(source.objectKey);
      if (!stat) {
        result.missing++;
        continue;
      }
      if (options.dryRun) continue;
      const s3 = getFileStorage("s3");
      const destination = await reserveBlob(db, {
        backend: "s3",
        kind: source.kind,
        key:
          source.kind === "slack-staging"
            ? `slack-staging/${source.dedupeKey ?? randomUUID()}/${randomUUID()}`
            : `${BLOB_KEY_PREFIX[source.kind]}/${randomUUID()}`,
      });
      try {
        const signal = writeSignal();
        const metadata = await s3.put(
          destination.objectKey,
          await local.read(source.objectKey, undefined, { signal }),
          {
            contentLength: stat.size,
            headers: await transferHeaders(db, source.id, source.dedupeKey),
            signal,
          },
        );
        await options.afterPut?.(destination.id);
        if (source.sha256 && source.sha256 !== metadata.sha256)
          throw new Error("Source checksum mismatch");
        const readBack = await s3.read(destination.objectKey, undefined, { signal: writeSignal() });
        const hash = createHash("sha256");
        let size = 0;
        for await (const chunk of readBack as AsyncIterable<Buffer>) {
          size += chunk.length;
          hash.update(chunk);
        }
        if (size !== metadata.size || hash.digest("hex") !== metadata.sha256)
          throw new Error("Transferred checksum mismatch");
        await db.transaction(async (tx) => {
          const [locked] = await tx
            .select()
            .from(fileBlobs)
            .where(eq(fileBlobs.id, source.id))
            .for("update")
            .limit(1);
          if (locked?.state !== "live" || locked.backend !== "local")
            throw new Error("Source blob changed during transfer");
          await lockPendingBlob(tx, destination.id);
          await tx
            .update(uploads)
            .set({ blobId: destination.id, storedPath: null })
            .where(eq(uploads.blobId, source.id));
          await tx
            .update(artifacts)
            .set({ blobId: destination.id, refData: sql`${artifacts.refData} - 'storedPath'` })
            .where(eq(artifacts.blobId, source.id));
          await tx
            .update(images)
            .set({ blobId: destination.id })
            .where(eq(images.blobId, source.id));
          if (locked.dedupeKey) {
            await tx.update(fileBlobs).set({ dedupeKey: null }).where(eq(fileBlobs.id, source.id));
            await tx
              .update(fileBlobs)
              .set({ dedupeKey: locked.dedupeKey })
              .where(eq(fileBlobs.id, destination.id));
          }
          await publishBlob(tx, destination.id, metadata);
          await tx.delete(fileBlobs).where(eq(fileBlobs.id, source.id));
        });
        result.transferred++;
      } catch (error) {
        await abandonBlob(db, destination.id).catch(() => undefined);
        throw error;
      }
    }
    cursor = page.at(-1)?.id;
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  loadEnv({ path: ".env.local", quiet: true });
  loadEnv({ path: ".env", quiet: true });
  const [command, ...flags] = process.argv.slice(2);
  if (
    (command !== "register" && command !== "transfer") ||
    flags.some((flag) => flag !== "--dry-run")
  ) {
    console.error("Usage: pnpm storage:migrate register|transfer [--dry-run]");
    process.exitCode = 1;
  } else {
    const main = async () => {
      const env = serverEnv();
      if (!env.DATABASE_URL) throw new Error("DATABASE_URL is required");
      const pool = new Pool({
        connectionTimeoutMillis: SCRIPT_CONNECT_TIMEOUT_MS,
        keepAlive: true,
        keepAliveInitialDelayMillis: SCRIPT_KEEPALIVE_DELAY_MS,
        query_timeout: SCRIPT_QUERY_TIMEOUT_MS,
        connectionString: env.DATABASE_URL,
      });
      try {
        const db = drizzle({ client: pool, relations: appRelations });
        const run = command === "register" ? registerLocalFiles : transferLocalFiles;
        const result = await run(db, { dryRun: flags.includes("--dry-run") });
        console.info(JSON.stringify(result));
      } finally {
        await pool.end();
      }
    };
    void main().catch(() => {
      console.error("Storage migration failed. Check file availability and rerun.");
      process.exitCode = 1;
    });
  }
}
