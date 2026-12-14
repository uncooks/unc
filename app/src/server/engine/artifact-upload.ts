import { LOCK_TIMEOUT_CONTENTION_RETRY, withDbRetry } from "@/server/db/retry";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { and, eq } from "drizzle-orm";
import { jwtVerify, SignJWT } from "jose";
import { ulid } from "ulid";
import { z } from "zod";
import { serverEnv } from "@/env/server";
import { classifyPresentedFile } from "@/lib/artifact-view";
import type { AppDb } from "@/server/db/client";
import { agents, tasks } from "@/server/db/schema";
import { getMcpJwtSecret } from "@/server/mcp/auth";
import { resolvePublicOrigin } from "@/server/lib/public-origin";
import { lockRuntimeAuthorityGates } from "@/server/runtime/authority-gate";
import { getFileStorage } from "@/server/storage";
import { reserveBlob, abandonBlob } from "@/server/storage/blobs";
import { writeSignal } from "@/server/storage/file-storage";
import { normalizedMimeType, storedObjectHeaders } from "@/server/storage/serve";
import { findPresentedArtifact } from "./artifacts";
import { completePresentedArtifact } from "./presented-artifact";
import { publishInsertedTaskEvent } from "./events";
import {
  flushFrozenResultInvalidationPostcommit,
  type FrozenResultInvalidationPostcommitCollector,
} from "./results/invalidation";

const AUDIENCE = "artifact-upload";
const claimsSchema = z.object({
  agentId: z.number().int().positive().max(2147483647),
  taskId: z.string().min(1).max(128),
  title: z.string().min(1).max(65535),
  executionGeneration: z.number().int().nonnegative().max(2147483647),
  spawnIncarnationId: z.uuid(),
  maxBytes: z.number().int().positive(),
});
export type ArtifactUploadClaims = z.infer<typeof claimsSchema>;
const secret = () => new TextEncoder().encode(getMcpJwtSecret());
export async function signArtifactUploadToken(
  presentId: string,
  claims: ArtifactUploadClaims,
  ttlSec = 3600,
) {
  return new SignJWT(claimsSchema.parse(claims))
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(presentId)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${String(ttlSec)}s`)
    .sign(secret());
}
export async function verifyArtifactUploadToken(
  token: string,
  presentId: string,
): Promise<ArtifactUploadClaims | null> {
  try {
    const { payload } = await jwtVerify(token, secret(), {
      algorithms: ["HS256"],
      audience: AUDIENCE,
    });
    if (payload.sub !== presentId) return null;
    return claimsSchema.parse(payload);
  } catch {
    return null;
  }
}
export async function runtimeArtifactUploadUrl(presentId: string, claims: ArtifactUploadClaims) {
  const token = await signArtifactUploadToken(presentId, claims);
  const origin = (serverEnv().RUNTIME_UPLOAD_ORIGIN ?? resolvePublicOrigin()).replace(/\/$/, "");
  return `${origin}/api/artifact-upload/${encodeURIComponent(presentId)}?token=${encodeURIComponent(token)}`;
}
export class ArtifactUploadError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
const ALLOWED_MIME = new Set([
  "application/octet-stream",
  "application/json",
  "application/pdf",
  "application/zip",
  "text/plain",
  "text/html",
  "text/markdown",
  "text/csv",
  "text/x-diff",
  "text/x-patch",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
  "image/svg+xml",
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "audio/mpeg",
  "audio/mp4",
  "audio/ogg",
  "audio/wav",
  "audio/webm",
  "audio/flac",
]);
function metadata(request: Request) {
  const filename = request.headers.get("x-unc-filename");
  const rawMime = request.headers.get("x-unc-mime-type") ?? "application/octet-stream";
  if (
    !filename ||
    Buffer.byteLength(filename) > 255 ||
    /[\\/\x00-\x1f\x7f]/.test(filename) ||
    filename === "." ||
    filename === ".." ||
    Buffer.byteLength(rawMime) > 255
  )
    throw new ArtifactUploadError(400, "Invalid file metadata");
  const normalized = normalizedMimeType(rawMime);
  return {
    filename,
    mimeType: ALLOWED_MIME.has(normalized) ? normalized : "application/octet-stream",
  };
}
/** Inspect at most 64 KiB, then replay the prefix and stream the rest into storage. */
async function sniffedBody(body: ReadableStream<Uint8Array>, size: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const reader = body.getReader();
  const abort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", abort, { once: true });
  const close = async () => {
    signal.removeEventListener("abort", abort);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  };
  const chunks: Uint8Array[] = [];
  let seen = 0;
  try {
    while (seen < Math.min(size, 65536)) {
      const part = await reader.read();
      if (part.done) break;
      chunks.push(part.value);
      seen += part.value.length;
      if (seen > size) throw new ArtifactUploadError(400, "Body exceeds Content-Length");
    }
    signal.throwIfAborted();
  } catch (error) {
    await close();
    throw error;
  }
  const prefix = Buffer.alloc(Math.min(seen, 65536));
  let copied = 0;
  for (const chunk of chunks) {
    copied += Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).copy(
      prefix,
      copied,
      0,
      prefix.length - copied,
    );
    if (copied >= prefix.length) break;
  }
  const stream = Readable.from(
    (async function* () {
      try {
        yield* chunks;
        for (;;) {
          const part = await reader.read();
          if (part.done) {
            if (seen !== size)
              throw new ArtifactUploadError(400, "Body differs from Content-Length");
            return;
          }
          seen += part.value.length;
          if (seen > size) throw new ArtifactUploadError(400, "Body exceeds Content-Length");
          yield part.value;
        }
      } finally {
        await close();
      }
    })(),
    { objectMode: false },
  );
  return { prefix, stream, close };
}

/** Command-minted authority only: browsers and unrelated runtime credentials cannot upload. */
export async function uploadArtifact(
  db: AppDb,
  request: Request,
  presentId: string,
): Promise<{ status: number; id: string; seq: number }> {
  const token = new URL(request.url).searchParams.get("token");
  const claims = token ? await verifyArtifactUploadToken(token, presentId) : null;
  if (!claims) throw new ArtifactUploadError(401, "Unauthorized");
  const [owner] = await db
    .select({ runtimeId: agents.runtimeId, projectId: tasks.projectId })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .where(
      and(
        eq(agents.id, claims.agentId),
        eq(agents.taskId, claims.taskId),
        eq(agents.executionGeneration, claims.executionGeneration),
        eq(agents.turnIncarnationId, claims.spawnIncarnationId),
      ),
    )
    .limit(1);
  if (!owner?.runtimeId) throw new ArtifactUploadError(409, "Stale execution");
  const runtimeId = owner.runtimeId;
  const existing = await findPresentedArtifact(db, { ...claims, presentId });
  if (existing) return { status: 200, ...existing };
  const advertised = request.headers.get("content-length");
  if (!advertised || !/^\d+$/.test(advertised) || !Number.isSafeInteger(Number(advertised)))
    throw new ArtifactUploadError(400, "Content-Length required");
  const size = Number(advertised);
  if (size > Math.min(claims.maxBytes, serverEnv().UNC_MAX_AGENT_FILE_BYTES))
    throw new ArtifactUploadError(413, "Artifact exceeds cap");
  if (!request.body) throw new ArtifactUploadError(400, "Body required");
  const file = metadata(request);
  const storage = getFileStorage();
  const blob = await reserveBlob(db, {
    backend: storage.backend,
    kind: "artifact",
    key: `artifacts/${randomUUID()}`,
  });
  try {
    const signal = writeSignal(request.signal);
    const body = await sniffedBody(request.body, size, signal);
    const type = classifyPresentedFile({ ...file, bytes: body.prefix });
    const stored = await (async () => {
      try {
        return await storage.put(blob.objectKey, body.stream, {
          contentLength: size,
          signal,
          headers: storedObjectHeaders("artifact", { ...file, artifactType: type }),
        });
      } finally {
        body.stream.destroy();
        await body.close();
      }
    })();
    const { completed, resultInvalidationPostcommit } = await withDbRetry(
      async () => {
        const resultInvalidationPostcommit: FrozenResultInvalidationPostcommitCollector = [];
        const completed = await db.transaction(async (tx) => {
          if ((await lockRuntimeAuthorityGates(tx, [runtimeId])).length !== 1)
            throw new ArtifactUploadError(409, "Runtime unavailable");
          const result = await completePresentedArtifact(
            tx,
            {
              ...claims,
              ...owner,
              runtimeId,
              ...file,
              presentId,
              artifactId: ulid(),
              blobId: blob.id,
              stored,
              type,
            },
            { resultInvalidationPostcommit },
          );
          if (!result) throw new ArtifactUploadError(409, "Stale execution");
          return result;
        });
        return { completed, resultInvalidationPostcommit };
      },
      { extraRetryableCodes: new Set(["55P03"]), ...LOCK_TIMEOUT_CONTENTION_RETRY },
    );
    await flushFrozenResultInvalidationPostcommit(db, resultInvalidationPostcommit);
    if (completed.event) await publishInsertedTaskEvent(db, completed.event);
    await completed.wake();
    return { status: completed.inserted ? 201 : 200, ...completed.artifact };
  } finally {
    await abandonBlob(db, blob.id);
  }
}
