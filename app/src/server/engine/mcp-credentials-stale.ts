import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents } from "@/server/db/schema";
import type { RuntimeSignal } from "@/server/runtime/protocol";
import { resolveAgentMcpProjectId } from "@/server/engine/mcp-servers";
import { refreshMcpOAuth } from "@/server/engine/mcp-oauth-refresh";

/** Run after the durable signal receipt commits. */
export async function handleMcpCredentialsStale(
  db: AppDb,
  runtimeId: string,
  signal: Extract<RuntimeSignal, { type: "McpCredentialsStale" }>,
): Promise<void> {
  const agentId = Number(signal.agentId);
  const [agent] = await db
    .select({ id: agents.id })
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
  if (!agent) return;
  const projectId = await resolveAgentMcpProjectId(db, agentId);
  if (projectId)
    await refreshMcpOAuth(db, {
      integrationId: signal.integrationId,
      projectId,
      credentialRevision: signal.credentialRevision,
    });
}
