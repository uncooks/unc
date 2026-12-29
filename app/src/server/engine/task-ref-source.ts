import { jwtVerify } from "jose";

export const TASK_REF_SOURCE_AUDIENCE = "task-ref-source" as const;
const DOCUMENT_REVISION_SOURCE_KIND = "document_revision" as const;
const DOCUMENT_PROPOSAL_SOURCE_KIND = "document_proposal" as const;
const DOCUMENT_DIFF_SOURCE_KIND = "document_diff" as const;

interface DocumentTaskRefSourceOwner {
  taskId: string;
  agentId: number;
  runtimeId: string;
  executionGeneration: number;
  spawnIncarnationId: string;
  requiredAttachmentId?: string;
}

export type DocumentTaskRefSourceAuthority = DocumentTaskRefSourceOwner &
  (
    | { sourceKind: "document_revision"; revisionId: string }
    | { sourceKind: "document_proposal"; proposalId: string }
    | {
        sourceKind: "document_diff";
        fromSource: { kind: "document_revision" | "document_proposal"; id: string } | null;
        toSource: { kind: "document_revision" | "document_proposal"; id: string };
      }
  );

function getTaskRefSourceJwtSecret(): Uint8Array {
  const secret = process.env.MCP_SESSION_JWT_SECRET;
  if (secret && secret.length >= 16) return new TextEncoder().encode(secret);
  if (process.env.VITEST === "true" || process.env.NODE_ENV === "test") {
    return new TextEncoder().encode("test-mcp-jwt-secret-min-16-chars!!");
  }
  throw new Error("MCP_SESSION_JWT_SECRET must be set and at least 16 characters");
}

function isSourceKind(value: string): value is "document_revision" | "document_proposal" {
  return value === DOCUMENT_REVISION_SOURCE_KIND || value === DOCUMENT_PROPOSAL_SOURCE_KIND;
}

export async function verifyDocumentTaskRefSourceToken(
  token: string,
): Promise<DocumentTaskRefSourceAuthority | null> {
  try {
    const { payload } = await jwtVerify(token, getTaskRefSourceJwtSecret(), {
      algorithms: ["HS256"],
      audience: TASK_REF_SOURCE_AUDIENCE,
    });
    if (
      typeof payload.sub !== "string" ||
      payload.sub.length === 0 ||
      typeof payload.taskId !== "string" ||
      payload.taskId.length === 0 ||
      typeof payload.agentId !== "number" ||
      !Number.isSafeInteger(payload.agentId) ||
      payload.agentId <= 0 ||
      typeof payload.runtimeId !== "string" ||
      payload.runtimeId.length === 0 ||
      typeof payload.executionGeneration !== "number" ||
      !Number.isSafeInteger(payload.executionGeneration) ||
      payload.executionGeneration < 0 ||
      typeof payload.spawnIncarnationId !== "string" ||
      payload.spawnIncarnationId.length === 0 ||
      (payload.requiredAttachmentId !== undefined &&
        (typeof payload.requiredAttachmentId !== "string" ||
          payload.requiredAttachmentId.length === 0))
    ) {
      return null;
    }
    const owner: DocumentTaskRefSourceOwner = {
      taskId: payload.taskId,
      agentId: payload.agentId,
      runtimeId: payload.runtimeId,
      executionGeneration: payload.executionGeneration,
      spawnIncarnationId: payload.spawnIncarnationId,
      ...(typeof payload.requiredAttachmentId === "string"
        ? { requiredAttachmentId: payload.requiredAttachmentId }
        : {}),
    };
    if (payload.sourceKind === DOCUMENT_REVISION_SOURCE_KIND) {
      return { ...owner, sourceKind: payload.sourceKind, revisionId: payload.sub };
    }
    if (payload.sourceKind === DOCUMENT_PROPOSAL_SOURCE_KIND) {
      return { ...owner, sourceKind: payload.sourceKind, proposalId: payload.sub };
    }
    const toKind = typeof payload.toKind === "string" ? payload.toKind : "";
    const fromKind = typeof payload.fromKind === "string" ? payload.fromKind : "";
    if (
      payload.sourceKind === DOCUMENT_DIFF_SOURCE_KIND &&
      isSourceKind(toKind) &&
      typeof payload.toId === "string" &&
      payload.toId.length > 0 &&
      payload.toId === payload.sub &&
      ((payload.fromKind === undefined && payload.fromId === undefined) ||
        (isSourceKind(fromKind) && typeof payload.fromId === "string" && payload.fromId.length > 0))
    ) {
      return {
        ...owner,
        sourceKind: payload.sourceKind,
        fromSource:
          isSourceKind(fromKind) && typeof payload.fromId === "string"
            ? { kind: fromKind, id: payload.fromId }
            : null,
        toSource: { kind: toKind, id: payload.toId },
      };
    }
    return null;
  } catch {
    return null;
  }
}
