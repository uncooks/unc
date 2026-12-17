import { formatWireframeRevisionRef } from "@/lib/unc-ref";
import {
  assertExactRefHandoffReadAccess,
  resolveRefAttachmentHolders,
  wireframeRefAttachmentCoversSql,
} from "@/server/engine/ref-read-scope";
import { McpToolError } from "@/server/engine/delivery";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import { wireframeParticipationSql } from "@/server/engine/wireframe-attachments";
import { and, eq, exists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { jwtVerify, SignJWT } from "jose";
import { ulid } from "ulid";
import { serverEnv } from "@/env/server";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  members,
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

/** Issued by the authenticated read path, never inferred from the source URL or task kind. */
export type WireframeReadScope = {
  managerAuthority: boolean;
  userId?: string;
} & (
  | { branch: "host" | "link"; attachmentId?: never }
  | { branch: "attachment"; attachmentId: string }
);

interface WireframeSourceBase {
  family: "runtime" | "client";
  representation: WireframeSourceRepresentation;
  capabilityId: string;
  readScope: WireframeReadScope;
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

function parseReadScope(
  raw: Awaited<ReturnType<typeof jwtVerify>>["payload"][string],
): WireframeReadScope | null {
  if (
    raw === null ||
    typeof raw !== "object" ||
    !("branch" in raw) ||
    !("managerAuthority" in raw) ||
    typeof raw.managerAuthority !== "boolean" ||
    ("userId" in raw && (typeof raw.userId !== "string" || raw.userId.length === 0))
  )
    return null;
  const principal = {
    managerAuthority: raw.managerAuthority,
    userId: "userId" in raw && typeof raw.userId === "string" ? raw.userId : undefined,
  };
  if (raw.branch === "attachment") {
    return "attachmentId" in raw &&
      typeof raw.attachmentId === "string" &&
      raw.attachmentId.length > 0
      ? { ...principal, branch: "attachment", attachmentId: raw.attachmentId }
      : null;
  }
  if ((raw.branch === "host" || raw.branch === "link") && !("attachmentId" in raw))
    return { ...principal, branch: raw.branch };
  return null;
}

function baseClaims(payload: Awaited<ReturnType<typeof jwtVerify>>["payload"]) {
  const readScope = parseReadScope(payload.readScope);
  if (
    !readScope ||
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
    readScope,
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
  readScope?: WireframeReadScope;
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
    readScope: input.readScope ?? { branch: "host" as const, managerAuthority: false },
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
  readScope?: WireframeReadScope;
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
    readScope: input.readScope ?? { branch: "host", managerAuthority: true },
  });
}

export async function authorizeWireframeSource(
  db: AppDb,
  authority: WireframeSourceAuthority,
): Promise<AuthorizedWireframeSource | null> {
  const scope = authority.readScope;
  if (
    authority.rendererBuild !== WIREFRAME_RENDERER_BUILD ||
    (authority.family === "client" && (!scope.managerAuthority || !scope.userId)) ||
    (scope.branch === "host" && authority.hostProjectId !== authority.targetProjectId) ||
    (scope.branch === "link" &&
      (scope.managerAuthority ||
        authority.family !== "runtime" ||
        authority.hostProjectId === authority.targetProjectId))
  )
    return null;

  return db
    .transaction(
      async (tx) => {
        const hostProject = alias(projects, "wireframe_source_host");
        const source = authority.family === "runtime" ? "runtime" : "client_mcp";
        const callerIdentity =
          authority.family === "runtime"
            ? and(
                eq(agents.runtimeId, authority.runtimeId),
                eq(agents.executionGeneration, authority.executionGeneration),
                eq(agents.turnIncarnationId, authority.spawnIncarnationId),
              )
            : exists(
                tx
                  .select({ id: members.id })
                  .from(members)
                  .where(
                    and(
                      eq(members.organizationId, authority.accountId),
                      eq(members.userId, tasks.createdBy),
                    ),
                  ),
              );
        const reader = {
          accountId: authority.accountId,
          projectId: authority.hostProjectId,
          taskId: authority.taskId,
        };
        const branchAuthority =
          scope.branch === "attachment"
            ? wireframeRefAttachmentCoversSql({
                ...reader,
                holderTaskIds: await resolveRefAttachmentHolders(tx, reader),
                sourceProjectId: sql`${wireframes}."project_id"`,
                wireframeId: sql`${wireframes}."id"`,
                revisionId: sql`${wireframeRevisions}."id"`,
                requiredAttachmentId: scope.attachmentId,
              })
            : and(
                exists(
                  tx
                    .select({ taskId: taskAttachments.taskId })
                    .from(taskAttachments)
                    .where(
                      and(
                        eq(taskAttachments.wireframeId, wireframes.id),
                        wireframeParticipationSql(),
                      ),
                    ),
                ),
                scope.branch === "link"
                  ? exists(
                      tx
                        .select({ id: projectLinks.id })
                        .from(projectLinks)
                        .where(
                          and(
                            eq(projectLinks.accountId, authority.accountId),
                            eq(projectLinks.sourceProjectId, authority.hostProjectId),
                            eq(projectLinks.targetProjectId, authority.targetProjectId),
                          ),
                        ),
                    )
                  : undefined,
              );
        const [row] = await tx
          .select({
            revisionId: wireframeRevisions.id,
            canonicalJson: wireframeRevisions.canonicalJson,
            contentHash: wireframeRevisions.contentHash,
            title: wireframes.title,
            seq: wireframes.seq,
            ownerTaskId: wireframes.sourceTaskId,
            projectSlug: projects.slug,
            version: wireframeRevisions.version,
          })
          .from(wireframeRevisions)
          .innerJoin(wireframes, eq(wireframes.id, wireframeRevisions.wireframeId))
          .innerJoin(projects, eq(projects.id, wireframes.projectId))
          .innerJoin(tasks, eq(tasks.id, authority.taskId))
          .innerJoin(hostProject, eq(hostProject.id, tasks.projectId))
          .innerJoin(agents, and(eq(agents.taskId, tasks.id), eq(agents.id, authority.agentId)))
          .where(
            and(
              eq(agents.source, source),
              eq(tasks.projectId, authority.hostProjectId),
              eq(hostProject.accountId, authority.accountId),
              scope.userId === undefined ? undefined : eq(tasks.createdBy, scope.userId),
              callerIdentity,
              eq(wireframeRevisions.id, authority.revisionId),
              eq(wireframeRevisions.projectId, authority.targetProjectId),
              eq(wireframeRevisions.contentHash, authority.contentHash),
              eq(projects.accountId, authority.accountId),
              projectAccessSql(authority.hostProjectId),
              projectAccessSql(authority.targetProjectId),
              branchAuthority,
            ),
          )
          .limit(1);
        if (!row) return null;
        await assertExactRefHandoffReadAccess(
          tx,
          {
            ...reader,
            source,
            userId: scope.userId,
          },
          row.ownerTaskId,
        );
        return {
          ref: formatWireframeRevisionRef(row.projectSlug, row.seq, row.version),
          title: row.title,
          canonicalJson: row.canonicalJson,
          contentHash: row.contentHash,
          revisionId: row.revisionId,
          document: wireframeDocumentSchema.parse(JSON.parse(row.canonicalJson)),
          rendererBuild: authority.rendererBuild,
        };
      },
      { isolationLevel: "repeatable read" },
    )
    .catch((error: Error) => {
      if (error instanceof McpToolError) return null;
      throw error;
    });
}
