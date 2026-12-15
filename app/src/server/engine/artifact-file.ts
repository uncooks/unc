import { resolvePublicOrigin } from "@/server/lib/public-origin";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { FileStorage, StoredObject } from "@/server/storage/file-storage";
import { getFileStorage } from "@/server/storage";
import { abandonBlob, reserveBlob } from "@/server/storage/blobs";
import { storedObjectHeaders } from "@/server/storage/serve";
import { decodeJwt, jwtVerify, SignJWT } from "jose";
import { z } from "zod";
import { serverEnv } from "@/env/server";
import { agents, artifacts, fileBlobs, tasks, type ArtifactType } from "@/server/db/schema";
import { isStoredFileArtifact } from "@/lib/artifact-view";
import { parseUncRef } from "@/lib/unc-ref";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import {
  assertRefReadableInTransaction,
  prelockExactRefHandoffAuthority,
  resolveExactRefTarget,
} from "@/server/engine/ref-read-scope";
import { McpSessionError, resolveMcpSession } from "@/server/mcp/session";
import { formatTaskSessionClaim } from "@/server/mcp/session-claim";

export const ARTIFACT_READ_AUDIENCE = "artifact-read" as const;
const ARTIFACT_READ_TTL_SEC = 3_600;
const SCOPED_ARTIFACT_READ_AUDIENCE = "artifact-attachment-read";

const artifactAttachmentScopeSchema = z.strictObject({
  accountId: z.string().min(1),
  hostProjectId: z.string().min(1),
  taskId: z.string().min(1),
  agentId: z.number().int().positive(),
  runtimeId: z.string().min(1),
  executionGeneration: z.number().int().nonnegative(),
  spawnIncarnationId: z.string().min(1),
  sourceProjectId: z.string().min(1),
  sourceTaskId: z.string().min(1),
  sourceRef: z.string().min(1),
  attachmentId: z.string().min(1),
});

export type ArtifactAttachmentScope = z.infer<typeof artifactAttachmentScopeSchema>;
type ArtifactReadCapability =
  | { artifactId: string; scope?: never }
  | { artifactId: string; scope: ArtifactAttachmentScope };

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

/** An unverified audience may only make a request fail closed, never grant access. */
export function claimsScopedArtifactRead(token: string): boolean {
  try {
    return decodeJwt(token).aud === SCOPED_ARTIFACT_READ_AUDIENCE;
  } catch {
    return false;
  }
}

export async function verifyArtifactReadToken(
  token: string,
): Promise<ArtifactReadCapability | null> {
  try {
    const { payload } = await jwtVerify(token, getArtifactReadJwtSecret(), {
      algorithms: ["HS256"],
      audience: [ARTIFACT_READ_AUDIENCE, SCOPED_ARTIFACT_READ_AUDIENCE],
      requiredClaims: ["sub", "iat", "exp"],
    });
    if (typeof payload.sub !== "string" || payload.sub.length === 0) return null;
    if (payload.aud === ARTIFACT_READ_AUDIENCE) return { artifactId: payload.sub };
    if (payload.aud !== SCOPED_ARTIFACT_READ_AUDIENCE) return null;
    const scope = artifactAttachmentScopeSchema.safeParse(payload.scope);
    return scope.success ? { artifactId: payload.sub, scope: scope.data } : null;
  } catch {
    return null;
  }
}

/** Build the download URL on the server-to-runtime origin. */
export async function runtimeArtifactFileUrl(
  artifactId: string,
  scope?: ArtifactAttachmentScope,
): Promise<string> {
  const origin = (serverEnv().RUNTIME_UPLOAD_ORIGIN ?? resolvePublicOrigin()).replace(/\/$/, "");
  const token = scope
    ? await new SignJWT({ scope: artifactAttachmentScopeSchema.parse(scope) })
        .setProtectedHeader({ alg: "HS256" })
        .setSubject(artifactId)
        .setAudience(SCOPED_ARTIFACT_READ_AUDIENCE)
        .setIssuedAt()
        .setExpirationTime(`${String(ARTIFACT_READ_TTL_SEC)}s`)
        .sign(getArtifactReadJwtSecret())
    : await signArtifactReadToken(artifactId);
  return `${origin}/api/artifact-file/${encodeURIComponent(artifactId)}?token=${encodeURIComponent(token)}`;
}

/** Scoped reads never substitute another grant, an ordinary project link, or another execution. */
export async function authorizeArtifactAttachmentRead(
  db: AppDb,
  artifactId: string,
  scope: ArtifactAttachmentScope,
): Promise<typeof artifacts.$inferSelect | undefined> {
  const ref = parseUncRef(scope.sourceRef);
  if (ref?.kind !== "artifact") return undefined;
  const callerPredicate = and(
    eq(agents.id, scope.agentId),
    eq(agents.taskId, scope.taskId),
    eq(agents.runtimeId, scope.runtimeId),
    eq(agents.executionGeneration, scope.executionGeneration),
    eq(agents.turnIncarnationId, scope.spawnIncarnationId),
  );
  const [identity] = await db
    .select({ wire: agents.wireName, number: tasks.number })
    .from(agents)
    .innerJoin(tasks, and(eq(tasks.id, agents.taskId), eq(tasks.projectId, scope.hostProjectId)))
    .where(callerPredicate)
    .limit(1);
  if (!identity) return undefined;
  try {
    // The pinned attachment is the only permitted branch regardless of runtime role.
    const session = await resolveMcpSession(db, {
      sub: identity.wire,
      task: formatTaskSessionClaim(identity.number),
      projectId: scope.hostProjectId,
      role: "worker",
      executionGeneration: scope.executionGeneration,
    });
    if (
      session.accountId !== scope.accountId ||
      session.agentId !== scope.agentId ||
      session.taskId !== scope.taskId ||
      session.agentRuntimeId !== scope.runtimeId
    )
      return undefined;
    return await db.transaction(async (tx) => {
      await prelockExactRefHandoffAuthority(tx, session, scope.sourceRef);
      const target = await resolveExactRefTarget(tx, scope.accountId, ref);
      if (
        target?.key?.kind !== "artifact" ||
        target.key.artifactId !== artifactId ||
        target.project.id !== scope.sourceProjectId ||
        target.ownerTaskId !== scope.sourceTaskId
      )
        return undefined;
      await assertRefReadableInTransaction(tx, session, scope.sourceRef, {
        target,
        branch: "attachment",
        attachmentId: scope.attachmentId,
      });
      const [artifact] = await tx
        .select({ artifact: artifacts })
        .from(artifacts)
        .innerJoin(agents, callerPredicate)
        .where(
          and(
            eq(artifacts.id, artifactId),
            eq(artifacts.projectId, scope.sourceProjectId),
            eq(artifacts.taskId, scope.sourceTaskId),
            eq(artifacts.seq, ref.artifactSequence),
          ),
        )
        .limit(1);
      return artifact?.artifact;
    });
  } catch (error) {
    if (error instanceof McpSessionError || error instanceof McpToolError) return undefined;
    throw error;
  }
}

export interface ResolvedArtifactBlob {
  storage: FileStorage;
  key: string;
  size: number;
}

/** Resolve bytes only after the caller has authorized the artifact row. */
export async function resolveArtifactBlob(
  db: AppDb,
  artifact: Pick<typeof artifacts.$inferSelect, "type" | "blobId">,
): Promise<ResolvedArtifactBlob | null> {
  if (!isStoredFileArtifact(artifact.type) || !artifact.blobId) return null;
  const [blob] = await db
    .select()
    .from(fileBlobs)
    .where(and(eq(fileBlobs.id, artifact.blobId), eq(fileBlobs.state, "live")))
    .limit(1);
  if (!blob) return null;
  const storage = getFileStorage(blob.backend);
  try {
    // A local blob registered without a size takes it from the stored file.
    const size =
      blob.sizeBytes ??
      (blob.backend === "local" ? (await storage.stat(blob.objectKey))?.size : null);
    return size == null ? null : { storage, key: blob.objectKey, size };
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
