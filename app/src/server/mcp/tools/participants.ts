import type { AppDb } from "@/server/db/client";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import type { RunTool, ToolRegistrar } from "../register-tools";

/** Channel tools register the channel-scoped roster alongside read_channel. */
export function registerParticipantTools(
  _server: ToolRegistrar,
  _db: AppDb,
  _session: ResolvedMcpSession,
  _runTool: RunTool,
): void {
  // The generic channel family owns roster registration.
}
