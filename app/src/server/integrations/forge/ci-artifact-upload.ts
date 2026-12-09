import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { and, eq } from "drizzle-orm";
import { jwtVerify, SignJWT } from "jose";
import { z } from "zod";
import { serverEnv } from "@/env/server";
import type { AppDb } from "@/server/db/client";
import { describeDbError } from "@/server/db/error";
import { fileBlobs } from "@/server/db/schema";
import { resolvePublicOrigin } from "@/server/lib/public-origin";
import { getMcpJwtSecret } from "@/server/mcp/auth";
import { getFileStorage } from "@/server/storage";
import { abandonBlob, recordBlobWrite, reserveBlob, type FileBlob } from "@/server/storage/blobs";
import { writeSignal } from "@/server/storage/file-storage";
import { storedObjectHeaders } from "@/server/storage/serve";

const AUDIENCE = "ci-artifact-upload";
const DEDUPE_CONSTRAINT = "file_blobs_dedupe_uidx";
export const CI_ARTIFACTS_MIME_TYPE = "application/zip";
const claimsSchema = z.object({ maxBytes: z.number().int().positive() });
const secret = () => new TextEncoder().encode(getMcpJwtSecret());

export class CiArtifactUploadError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export const ciArtifactDedupeKey = (attemptId: string) => `ci-artifact:${attemptId}`;

/** Capability for exactly one settlement attempt; it outlives the runtime op by one minute. */
export async function ciArtifactUploadUrl(
  attemptId: string,
  input: { maxBytes: number; budgetMs: number },
) {
  const token = await new SignJWT(claimsSchema.parse({ maxBytes: input.maxBytes }))
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(attemptId)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${String(Math.ceil(input.budgetMs / 1000) + 60)}s`)
    .sign(secret());
  const origin = (serverEnv().RUNTIME_UPLOAD_ORIGIN ?? resolvePublicOrigin()).replace(/\/$/, "");
  return `${origin}/api/ci-artifact-upload/${encodeURIComponent(attemptId)}?token=${encodeURIComponent(token)}`;
}

async function verify(token: string, attemptId: string) {
  try {
    const { payload } = await jwtVerify(token, secret(), {
      algorithms: ["HS256"],
      audience: AUDIENCE,
    });
    if (payload.sub !== attemptId) return null;
    return claimsSchema.parse(payload);
  } catch {
    return null;
  }
}

function filename(request: Request) {
  const name = request.headers.get("x-unc-filename");
  if (
    !name ||
    Buffer.byteLength(name) > 255 ||
    /[\\/\x00-\x1f\x7f]/.test(name) ||
    name === "." ||
    name === ".."
  )
    throw new CiArtifactUploadError(400, "Invalid file metadata");
  return name;
}

/** The dedupe-key insert admits one writer per attempt; every rival gets 409 before storage I/O. */
async function admit(db: AppDb, backend: FileBlob["backend"], attemptId: string) {
  try {
    return await reserveBlob(db, {
      backend,
      kind: "upload",
      key: `uploads/${randomUUID()}`,
      dedupeKey: ciArtifactDedupeKey(attemptId),
    });
  } catch (error) {
    const cause = describeDbError(error);
    if (cause?.code === "23505" && cause.constraint === DEDUPE_CONSTRAINT)
      throw new CiArtifactUploadError(409, "Upload already admitted");
    throw error;
  }
}

export async function uploadCiArtifacts(
  db: AppDb,
  request: Request,
  attemptId: string,
): Promise<{ sizeBytes: number }> {
  const token = new URL(request.url).searchParams.get("token");
  const claims = token ? await verify(token, attemptId) : null;
  if (!claims) throw new CiArtifactUploadError(401, "Unauthorized");
  const advertised = request.headers.get("content-length");
  if (!advertised || !/^\d+$/.test(advertised) || !Number.isSafeInteger(Number(advertised)))
    throw new CiArtifactUploadError(400, "Content-Length required");
  const size = Number(advertised);
  if (size > claims.maxBytes) throw new CiArtifactUploadError(413, "Upload exceeds cap");
  if (!request.body) throw new CiArtifactUploadError(400, "Body required");
  const name = filename(request);
  const storage = getFileStorage();
  const blob = await admit(db, storage.backend, attemptId);
  try {
    const signal = writeSignal(request.signal);
    const body = Readable.fromWeb(request.body as NodeReadableStream<Uint8Array>, { signal });
    const stored = await storage
      .put(blob.objectKey, body, {
        contentLength: size,
        signal,
        headers: storedObjectHeaders("upload", {
          filename: name,
          mimeType: CI_ARTIFACTS_MIME_TYPE,
        }),
      })
      .finally(() => body.destroy());
    await recordBlobWrite(db, blob.id, stored);
    return { sizeBytes: stored.size };
  } catch (error) {
    await storage.delete(blob.objectKey).catch(() => undefined);
    await abandonBlob(db, blob.id);
    throw error;
  }
}

/** Settlement trusts only the blob this attempt's admitted writer recorded. */
export async function findCiArtifactBlob(db: AppDb, attemptId: string) {
  const [row] = await db
    .select()
    .from(fileBlobs)
    .where(
      and(eq(fileBlobs.dedupeKey, ciArtifactDedupeKey(attemptId)), eq(fileBlobs.state, "pending")),
    )
    .limit(1);
  return row ?? null;
}

export async function abandonCiArtifactBlob(db: AppDb, attemptId: string) {
  const blob = await findCiArtifactBlob(db, attemptId);
  if (blob) await abandonBlob(db, blob.id);
}
