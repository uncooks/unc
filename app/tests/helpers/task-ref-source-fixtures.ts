import { SignJWT } from "jose";
import {
  TASK_REF_SOURCE_AUDIENCE,
  type DocumentTaskRefSourceAuthority,
} from "@/server/engine/task-ref-source";

const TASK_REF_SOURCE_TTL_SEC = 3_600;

export function taskRefSourceFixtureKey(): Uint8Array {
  const secret = process.env.MCP_SESSION_JWT_SECRET;
  if (secret && secret.length >= 16) return new TextEncoder().encode(secret);
  if (process.env.VITEST === "true" || process.env.NODE_ENV === "test") {
    return new TextEncoder().encode("test-mcp-jwt-secret-min-16-chars!!");
  }
  throw new Error("MCP_SESSION_JWT_SECRET must be set and at least 16 characters");
}

function sourceClaims(authority: DocumentTaskRefSourceAuthority) {
  const owner = {
    taskId: authority.taskId,
    agentId: authority.agentId,
    runtimeId: authority.runtimeId,
    executionGeneration: authority.executionGeneration,
    spawnIncarnationId: authority.spawnIncarnationId,
    ...(authority.requiredAttachmentId === undefined
      ? {}
      : { requiredAttachmentId: authority.requiredAttachmentId }),
  };
  switch (authority.sourceKind) {
    case "document_revision":
      return {
        subject: authority.revisionId,
        claims: { ...owner, sourceKind: authority.sourceKind },
      };
    case "document_proposal":
      return {
        subject: authority.proposalId,
        claims: { ...owner, sourceKind: authority.sourceKind },
      };
    case "document_diff":
      return {
        subject: authority.toSource.id,
        claims: {
          ...owner,
          sourceKind: authority.sourceKind,
          fromKind: authority.fromSource?.kind,
          fromId: authority.fromSource?.id,
          toKind: authority.toSource.kind,
          toId: authority.toSource.id,
        },
      };
  }
}

export async function signDocumentTaskRefSourceToken(
  authority: DocumentTaskRefSourceAuthority,
  ttlSec: number = TASK_REF_SOURCE_TTL_SEC,
): Promise<string> {
  const source = sourceClaims(authority);
  return new SignJWT(source.claims)
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(source.subject)
    .setAudience(TASK_REF_SOURCE_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${String(ttlSec)}s`)
    .sign(taskRefSourceFixtureKey());
}
