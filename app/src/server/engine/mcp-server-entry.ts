import { z } from "zod";
import { eq } from "drizzle-orm";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { accountIntegrations, runtimes } from "@/server/db/schema";
import type { SealedEnvelope } from "@/lib/sealed-secret";
import { SECRET_NAMES } from "@/server/kbs/secrets-store";
import {
  MCP_STDIO_CAPABILITY,
  mcpStdioServerEntrySchema,
  type McpServerEntry,
  type McpStdioServerEntry,
} from "@/server/runtime/protocol";

type StdioIntegration = Pick<
  typeof accountIntegrations.$inferSelect,
  "id" | "mcpStdioCommand" | "mcpStdioPackage" | "mcpStdioArgs"
>;

export function buildStdioMcpServerEntry(
  integration: StdioIntegration,
  secrets: Record<string, SealedEnvelope>,
): McpStdioServerEntry {
  return mcpStdioServerEntrySchema.parse({
    transport: "stdio",
    integrationId: integration.id,
    command: integration.mcpStdioCommand,
    package: integration.mcpStdioPackage,
    args: integration.mcpStdioArgs,
    env: Object.fromEntries(
      Object.entries(secrets).flatMap(([name, envelope]) =>
        name.startsWith(SECRET_NAMES.mcpEnvPrefix)
          ? [[name.slice(SECRET_NAMES.mcpEnvPrefix.length), envelope]]
          : [],
      ),
    ),
  });
}

export function isStdioMcpServerEntry(entry: McpServerEntry): entry is McpStdioServerEntry {
  return "transport" in entry;
}

export function hasStdioMcpServers(servers: Record<string, McpServerEntry>): boolean {
  return Object.values(servers).some(isStdioMcpServerEntry);
}

/** Capability filtering is recipient-specific; preserve every own alias key. */
export function filterMcpServersForCapabilities(
  servers: Record<string, McpServerEntry>,
  capabilities: readonly string[],
): Record<string, McpServerEntry> {
  return Object.fromEntries(
    Object.entries(servers).filter(
      ([, entry]) => !isStdioMcpServerEntry(entry) || capabilities.includes(MCP_STDIO_CAPABILITY),
    ),
  );
}

/** Read durable handshake capabilities even while the runtime is disconnected. */
export async function filterMcpServersForRuntime(
  db: AppDbOrTx,
  runtimeId: string,
  servers: Record<string, McpServerEntry>,
): Promise<Record<string, McpServerEntry>> {
  if (!hasStdioMcpServers(servers)) return servers;
  const [runtime] = await db
    .select({ capabilities: runtimes.capabilities })
    .from(runtimes)
    .where(eq(runtimes.id, runtimeId))
    .limit(1);
  return filterMcpServersForCapabilities(servers, runtime?.capabilities ?? []);
}

/**
 * The capabilities the exact selected socket, rather than an advisory
 * precheck, refused a command for. Empty for any other error.
 */
export function capabilityRefusal(error: Error): string[] {
  const refusal = z
    .object({
      name: z.literal("CommandNotDispatchedError"),
      missingCapabilities: z.array(z.string()),
    })
    .safeParse(error);
  return refusal.success ? refusal.data.missingCapabilities : [];
}

/** The exact selected socket, rather than an advisory precheck, refused stdio. */
export function isStdioCapabilityRefusal(error: Error): boolean {
  return capabilityRefusal(error).includes(MCP_STDIO_CAPABILITY);
}
