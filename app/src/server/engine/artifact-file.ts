import { resolvePublicOrigin } from "@/server/lib/public-origin";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { FileStorage, StoredObject } from "@/server/storage/file-storage";
import { createFileStorage, getFileStorage } from "@/server/storage";
import { abandonBlob, reserveBlob } from "@/server/storage/blobs";
import { storedObjectHeaders } from "@/server/storage/serve";
import path from "node:path";
import { jwtVerify, SignJWT } from "jose";
import { serverEnv } from "@/env/server";
import { artifacts, fileBlobs, type ArtifactType } from "@/server/db/schema";
import { isStoredFileArtifact } from "@/lib/artifact-view";

export const ARTIFACT_READ_AUDIENCE = "artifact-read" as const;
const ARTIFACT_READ_TTL_SEC = 3_600;

function getArtifactReadJwtSecret(): Uint8Array {
  const secret = process.env.MCP_SESSION_JWT_SECRET;
  if (secret && secret.length >= 16) return new TextEncoder().encode(secret);
  if (process.env.VITEST === "true" || process.env.NODE_ENV === "test") {
    return new TextEncoder().encode("test-mcp-jwt-secret-min-16-chars!!");
  }
  throw new Error("MCP_SESSION_JWT_SECRET must be set and at least 16 characters");
}

/** Mint a one-hour capability for the exact artifact row id. */
export async function signArtifactReadToken(
  artifactId: string,
  ttlSec: number = ARTIFACT_READ_TTL_SEC,
): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(artifactId)
    .setAudience(ARTIFACT_READ_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${String(ttlSec)}s`)
    .sign(getArtifactReadJwtSecret());
}

export async function verifyArtifactReadToken(
  token: string,
): Promise<{ artifactId: string } | null> {
  try {
    const { payload } = await jwtVerify(token, getArtifactReadJwtSecret(), {
      algorithms: ["HS256"],
      audience: ARTIFACT_READ_AUDIENCE,
    });
    return typeof payload.sub === "string" && payload.sub.length > 0
      ? { artifactId: payload.sub }
      : null;
  } catch {
    return null;
  }
}

/** Build the one-hour URL used by a runtime to download one artifact. */
export async function runtimeArtifactFileUrl(artifactId: string): Promise<string> {
  const origin = (serverEnv().RUNTIME_UPLOAD_ORIGIN ?? resolvePublicOrigin()).replace(/\/$/, "");
  const token = await signArtifactReadToken(artifactId);
  return `${origin}/api/artifact-file/${encodeURIComponent(artifactId)}?token=${encodeURIComponent(token)}`;
}

export interface ResolvedArtifactBlob {
  storage: FileStorage;
  key: string;
  size: number;
}

/** Resolve bytes only after the caller has authorized the artifact row. */
export async function resolveArtifactBlob(
  db: AppDb,
  artifact: Pick<typeof artifacts.$inferSelect, "type" | "refData" | "blobId">,
): Promise<ResolvedArtifactBlob | null> {
  if (!isStoredFileArtifact(artifact.type)) return null;
  if (artifact.blobId) {
    const [blob] = await db
      .select()
      .from(fileBlobs)
      .where(and(eq(fileBlobs.id, artifact.blobId), eq(fileBlobs.state, "live")))
      .limit(1);
    if (!blob) return null;
    const storage = getFileStorage(blob.backend);
    try {
      // Legacy registration records ownership without requiring this replica's old volume.
      const size =
        blob.sizeBytes ??
        (blob.backend === "local" ? (await storage.stat(blob.objectKey))?.size : null);
      return size == null ? null : { storage, key: blob.objectKey, size };
    } catch {
      return null;
    }
  }
  const storedPath = artifact.refData.storedPath;
  if (typeof storedPath !== "string" || !storedPath) return null;
  const root = path.resolve(serverEnv().UPLOADS_DIR);
  const resolved = path.resolve(storedPath);
  if (!resolved.startsWith(`${root}${path.sep}`)) return null;
  const key = path.relative(root, resolved).split(path.sep).join("/");
  const storage = createFileStorage({ backend: "local", root });
  try {
    const stat = await storage.stat(key);
    return stat ? { storage, key, size: stat.size } : null;
  } catch {
    return null;
  }
}

export interface PreparedArtifactBlob {
  blobId: string;
  stored: StoredObject;
}

/** Root reservation commits before bytes; the caller publishes with its artifact row. */
export async function prepareArtifactBlob(
  db: AppDb,
  input: { type: ArtifactType; filename: string; mimeType: string; bytes: Buffer },
): Promise<PreparedArtifactBlob> {
  const storage = getFileStorage();
  const blob = await reserveBlob(db, {
    backend: storage.backend,
    kind: "artifact",
    key: `artifacts/${randomUUID()}`,
  });
  try {
    const stored = await storage.put(blob.objectKey, input.bytes, {
      contentLength: input.bytes.length,
      headers: storedObjectHeaders("artifact", {
        artifactType: input.type,
        filename: input.filename,
        mimeType: input.mimeType,
      }),
    });
    return { blobId: blob.id, stored };
  } catch (error) {
    await abandonBlob(db, blob.id).catch(() => undefined);
    throw error;
  }
}
