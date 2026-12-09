import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents } from "@/server/db/schema";
import { insertTaskEventRowIfAbsent } from "@/server/engine/events";
import type { RuntimeSignal } from "@/server/runtime/protocol";

function safeInvocationIdentifier(method: string, value: string): string {
  const normalized = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (method === "tools/call") return normalized.slice(0, 160);
  try {
    const parsed = new URL(normalized);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`.slice(0, 256);
  } catch {
    const [withoutSecrets = ""] = normalized.split(/[?#]/, 1);
    return withoutSecrets.slice(0, 256);
  }
}

/** Receipt ownership and the event dedupe key both name the exact execution. */
export async function ingestExternalMcpCall(
  db: AppDb,
  runtimeId: string,
  signal: Extract<RuntimeSignal, { type: "ExternalMcpCall" }>,
  admittedTaskId?: string,
) {
  if (!["tools/call", "resources/read", "prompts/get"].includes(signal.method)) return null;
  const agentId = Number(signal.agentId);
  if (!Number.isSafeInteger(agentId)) return null;
  const [agent] = admittedTaskId
    ? [{ taskId: admittedTaskId }]
    : await db
        .select({ taskId: agents.taskId })
        .from(agents)
        .where(
          and(
            eq(agents.id, agentId),
            eq(agents.runtimeId, runtimeId),
            eq(agents.executionGeneration, signal.executionGeneration),
            eq(agents.turnIncarnationId, signal.spawnIncarnationId),
          ),
        )
        .limit(1);
  if (!agent) return null;
  const result = await insertTaskEventRowIfAbsent(db, {
    taskId: agent.taskId,
    agentId,
    eventType: "ExternalMcpCall",
    source: "runtime",
    dedupeKey: `external-mcp:${String(agentId)}:${String(signal.executionGeneration)}:${signal.spawnIncarnationId}:${signal.invocationId}`,
    payload: {
      type: "ExternalMcpCall",
      server: signal.alias,
      method: signal.method,
      ...(signal.tool === undefined
        ? {}
        : { tool: safeInvocationIdentifier(signal.method, signal.tool) }),
      status: signal.status,
      httpStatus: signal.httpStatus,
      latencyMs: signal.latencyMs,
      ...(signal.error === undefined ? {} : { error: signal.error }),
    },
  });
  return result.row;
}

/** Preserve launch-time diagnostics only for the exact owning execution. */
export async function ingestMcpStdioExited(
  db: AppDb,
  runtimeId: string,
  signal: Extract<RuntimeSignal, { type: "McpStdioExited" }>,
  admittedTaskId?: string,
) {
  if (Buffer.byteLength(signal.stderrTail, "utf8") > 4096) return null;
  const agentId = Number(signal.agentId);
  if (!Number.isSafeInteger(agentId)) return null;
  const [agent] = admittedTaskId
    ? [{ taskId: admittedTaskId }]
    : await db
        .select({ taskId: agents.taskId })
        .from(agents)
        .where(
          and(
            eq(agents.id, agentId),
            eq(agents.runtimeId, runtimeId),
            eq(agents.executionGeneration, signal.executionGeneration),
            eq(agents.turnIncarnationId, signal.spawnIncarnationId),
          ),
        )
        .limit(1);
  if (!agent) return null;
  const result = await insertTaskEventRowIfAbsent(db, {
    taskId: agent.taskId,
    agentId,
    eventType: "McpStdioExited",
    source: "runtime",
    dedupeKey: `mcp-stdio-exit:${String(agentId)}:${String(signal.executionGeneration)}:${signal.spawnIncarnationId}:${signal.integrationId}:${signal.launchId}`,
    payload: {
      type: "McpStdioExited",
      agentId: signal.agentId,
      executionGeneration: signal.executionGeneration,
      spawnIncarnationId: signal.spawnIncarnationId,
      alias: signal.alias,
      integrationId: signal.integrationId,
      launchId: signal.launchId,
      command: signal.command,
      package: signal.package,
      exitCode: signal.exitCode,
      signal: signal.signal,
      error: signal.error,
      stderrTail: signal.stderrTail,
    },
  });
  return result.row;
}
