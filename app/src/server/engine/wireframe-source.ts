import { projectAccessSql } from "@/server/db/normal-work-authority";
import { wireframeParticipationSql } from "@/server/engine/wireframe-attachments";
import { and, eq, exists } from "drizzle-orm";
import { jwtVerify, SignJWT } from "jose";
import { ulid } from "ulid";
import { serverEnv } from "@/env/server";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  projectLinks,
  projects,
  tasks,
  taskAttachments,
  wireframeRevisions,
  wireframes,
} from "@/server/db/schema";
import { wireframeDocumentSchema } from "@/lib/wireframe/document-schema";
import type { WireframeDocument } from "@/lib/wireframe/model";

export const WIREFRAME_SOURCE_AUDIENCE = "wireframe-source" as const;
export const WIREFRAME_RENDERER_BUILD =
  process.env.WIREFRAME_RENDERER_BUILD?.trim() ?? "wireframe-renderer-v1";
export const WIREFRAME_RUNTIME_SOURCE_TTL_SEC = 5 * 60;
export const WIREFRAME_CLIENT_PREVIEW_TTL_SEC = 60;
export const WIREFRAME_PNG_MAX_BYTES = 32 * 1024 * 1024;

export type WireframeSourceRepresentation = "json" | "png";

interface WireframeSourceBase {
  family: "runtime" | "client";
  representation: WireframeSourceRepresentation;
  capabilityId: string;
  accountId: string;
  hostProjectId: string;
  targetProjectId: string;
  revisionId: string;
  contentHash: string;
  rendererBuild: string;
  taskId: string;
  agentId: number;
}

export interface RuntimeWireframeSourceAuthority extends WireframeSourceBase {
  family: "runtime";
  runtimeId: string;
  executionGeneration: number;
  spawnIncarnationId: string;
}

export interface ClientWireframeSourceAuthority extends WireframeSourceBase {
  family: "client";
}

export type WireframeSourceAuthority =
  | RuntimeWireframeSourceAuthority
  | ClientWireframeSourceAuthority;

export interface AuthorizedWireframeSource {
  ref: string;
  title: string;
  canonicalJson: string;
  contentHash: string;
  revisionId: string;
  document: WireframeDocument;
  rendererBuild: string;
}

function secret(): Uint8Array {
  const value = process.env.MCP_SESSION_JWT_SECRET;
  if (value && value.length >= 16) return new TextEncoder().encode(value);
  if (process.env.VITEST === "true" || process.env.NODE_ENV === "test") {
    return new TextEncoder().encode("test-mcp-jwt-secret-min-16-chars!!");
  }
  throw new Error("MCP_SESSION_JWT_SECRET must be set and at least 16 characters");
}

function sourceOrigin(family: WireframeSourceAuthority["family"]): string {
  const env = serverEnv();
  const publicOrigin = env.UNC_PUBLIC_URL;
  return (
    family === "runtime" ? (env.RUNTIME_UPLOAD_ORIGIN ?? publicOrigin) : publicOrigin
  ).replace(/\/$/, "");
}

export async function signWireframeSourceToken(
  authority: WireframeSourceAuthority,
  ttlSec: number = authority.family === "runtime"
    ? WIREFRAME_RUNTIME_SOURCE_TTL_SEC
    : WIREFRAME_CLIENT_PREVIEW_TTL_SEC,
): Promise<string> {
  return new SignJWT({ ...authority })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(authority.revisionId)
    .setAudience(WIREFRAME_SOURCE_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${String(ttlSec)}s`)
    .sign(secret());
}

function baseClaims(payload: Awaited<ReturnType<typeof jwtVerify>>["payload"]) {
  if (
    (payload.family !== "runtime" && payload.family !== "client") ||
    (payload.representation !== "json" && payload.representation !== "png") ||
    typeof payload.sub !== "string" ||
    typeof payload.capabilityId !== "string" ||
    typeof payload.accountId !== "string" ||
    typeof payload.hostProjectId !== "string" ||
    typeof payload.targetProjectId !== "string" ||
    typeof payload.contentHash !== "string" ||
    !/^[0-9a-f]{64}$/.test(payload.contentHash) ||
    typeof payload.rendererBuild !== "string" ||
    typeof payload.taskId !== "string" ||
    typeof payload.agentId !== "number" ||
    !Number.isSafeInteger(payload.agentId) ||
    payload.agentId <= 0
  ) {
    return null;
  }
  return {
    family: payload.family,
    representation: payload.representation,
    capabilityId: payload.capabilityId,
    accountId: payload.accountId,
    hostProjectId: payload.hostProjectId,
    targetProjectId: payload.targetProjectId,
    revisionId: payload.sub,
    contentHash: payload.contentHash,
    rendererBuild: payload.rendererBuild,
    taskId: payload.taskId,
    agentId: payload.agentId,
  } as const;
}

export async function verifyWireframeSourceToken(
  token: string,
): Promise<WireframeSourceAuthority | null> {
  try {
    const { payload } = await jwtVerify(token, secret(), {
      algorithms: ["HS256"],
      audience: WIREFRAME_SOURCE_AUDIENCE,
    });
    const base = baseClaims(payload);
    if (!base) return null;
    if (base.family === "client") return { ...base, family: "client" };
    if (
      typeof payload.runtimeId !== "string" ||
      typeof payload.executionGeneration !== "number" ||
      !Number.isSafeInteger(payload.executionGeneration) ||
      payload.executionGeneration < 0 ||
      typeof payload.spawnIncarnationId !== "string"
    ) {
      return null;
    }
    return {
      ...base,
      family: "runtime",
      runtimeId: payload.runtimeId,
      executionGeneration: payload.executionGeneration,
      spawnIncarnationId: payload.spawnIncarnationId,
    };
  } catch {
    return null;
  }
}

export async function wireframeSourceUrl(
  authority: WireframeSourceAuthority,
  ttlSec?: number,
): Promise<string> {
  const token = await signWireframeSourceToken(authority, ttlSec);
  return `${sourceOrigin(authority.family)}/api/wireframe-source/${authority.representation}?token=${encodeURIComponent(token)}`;
}

export async function mintRuntimeWireframeSourcePair(input: {
  accountId: string;
  hostProjectId: string;
  targetProjectId: string;
  revisionId: string;
  contentHash: string;
  taskId: string;
  agentId: number;
  runtimeId: string;
  executionGeneration: number;
  spawnIncarnationId: string;
}): Promise<{ jsonUrl: string; pngUrl: string }> {
  const capabilityId = ulid();
  const common = {
    family: "runtime" as const,
    capabilityId,
    accountId: input.accountId,
    hostProjectId: input.hostProjectId,
    targetProjectId: input.targetProjectId,
    revisionId: input.revisionId,
    contentHash: input.contentHash,
    rendererBuild: WIREFRAME_RENDERER_BUILD,
    taskId: input.taskId,
    agentId: input.agentId,
    runtimeId: input.runtimeId,
    executionGeneration: input.executionGeneration,
    spawnIncarnationId: input.spawnIncarnationId,
  };
  const [jsonUrl, pngUrl] = await Promise.all([
    wireframeSourceUrl({ ...common, representation: "json" }),
    wireframeSourceUrl({ ...common, representation: "png" }),
  ]);
  return { jsonUrl, pngUrl };
}

export async function mintClientWireframePreviewUrl(input: {
  accountId: string;
  hostProjectId: string;
  targetProjectId: string;
  revisionId: string;
  contentHash: string;
  taskId: string;
  agentId: number;
}): Promise<string> {
  return wireframeSourceUrl({
    family: "client",
    representation: "png",
    capabilityId: ulid(),
    rendererBuild: WIREFRAME_RENDERER_BUILD,
    ...input,
  });
}

export async function authorizeWireframeSource(
  db: AppDb,
  authority: WireframeSourceAuthority,
): Promise<AuthorizedWireframeSource | null> {
  if (authority.rendererBuild !== WIREFRAME_RENDERER_BUILD) return null;
  const callerIdentity =
    authority.family === "runtime"
      ? and(
          eq(agents.runtimeId, authority.runtimeId),
          eq(agents.executionGeneration, authority.executionGeneration),
          eq(agents.turnIncarnationId, authority.spawnIncarnationId),
        )
      : undefined;
  const [caller] = await db
    .select({ projectId: tasks.projectId, accountId: projects.accountId })
    .from(agents)
    .innerJoin(tasks, and(eq(tasks.id, agents.taskId), eq(tasks.id, authority.taskId)))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(agents.id, authority.agentId),
        eq(tasks.projectId, authority.hostProjectId),
        eq(projects.accountId, authority.accountId),
        callerIdentity,
      ),
    )
    .limit(1);
  if (!caller) return null;

  const linked =
    authority.hostProjectId === authority.targetProjectId
      ? undefined
      : exists(
          db
            .select({ id: projectLinks.id })
            .from(projectLinks)
            .where(
              and(
                eq(projectLinks.accountId, authority.accountId),
                eq(projectLinks.sourceProjectId, authority.hostProjectId),
                eq(projectLinks.targetProjectId, authority.targetProjectId),
              ),
            ),
        );
  const attached = exists(
    db
      .select({ taskId: taskAttachments.taskId })
      .from(taskAttachments)
      .where(and(eq(taskAttachments.wireframeId, wireframes.id), wireframeParticipationSql())),
  );
  const [source] = await db
    .select({
      revisionId: wireframeRevisions.id,
      canonicalJson: wireframeRevisions.canonicalJson,
      contentHash: wireframeRevisions.contentHash,
      title: wireframes.title,
      seq: wireframes.seq,
      projectSlug: projects.slug,
      version: wireframeRevisions.version,
    })
    .from(wireframeRevisions)
    .innerJoin(wireframes, eq(wireframes.id, wireframeRevisions.wireframeId))
    .innerJoin(projects, eq(projects.id, wireframes.projectId))
    .where(
      and(
        eq(wireframeRevisions.id, authority.revisionId),
        eq(wireframeRevisions.projectId, authority.targetProjectId),
        eq(wireframeRevisions.contentHash, authority.contentHash),
        eq(projects.accountId, authority.accountId),
        projectAccessSql(authority.hostProjectId),
        projectAccessSql(authority.targetProjectId),
        attached,
        linked,
      ),
    )
    .limit(1);
  if (!source) return null;
  return {
    ref: `unc://${source.projectSlug}/wireframe/${String(source.seq)}-${String(source.version)}`,
    title: source.title,
    canonicalJson: source.canonicalJson,
    contentHash: source.contentHash,
    revisionId: source.revisionId,
    document: wireframeDocumentSchema.parse(JSON.parse(source.canonicalJson)),
    rendererBuild: authority.rendererBuild,
  };
}
