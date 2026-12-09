import { hasManagerAuthority } from "@/lib/manager-authority";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import { taskChannels } from "@/server/db/schema";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import { demandChannelComposer } from "@/server/integrations/outbound/status-snapshot";
import type { ResolvedMcpSession } from "./session";
import type { RunMutationTool, ToolRegistrar } from "./register-tools";

const inputSchema = z.strictObject({
  status: z.string().min(1).max(100),
  to: z.string().min(1).max(64).optional(),
});

export async function runChannelSetProgress(
  db: AppDb,
  session: ResolvedMcpSession,
  input: z.infer<typeof inputSchema>,
): Promise<string> {
  const channelId = input.to?.replace(/^channel:/, "");
  if (channelId && !z.uuid().safeParse(channelId).success)
    throw new McpToolError(
      "Progress destination is not a channel UUID; use a channel UUID from list_channels",
    );
  const channels = await db
    .select()
    .from(taskChannels)
    .where(
      and(
        eq(taskChannels.taskId, session.taskId),
        channelId ? eq(taskChannels.id, channelId) : eq(taskChannels.kind, "dm"),
      ),
    )
    .limit(2);
  const channel = channels.length === 1 ? channels[0] : null;
  if (!channel)
    throw new McpToolError(
      `Progress destination matched ${channels.length} task channels (expected: 1); choose a channel UUID from list_channels`,
    );
  await db.transaction((tx) =>
    demandChannelComposer(tx, {
      taskId: session.taskId,
      channelId: channel.id,
      text: input.status,
    }),
  );
  return "Progress status set.";
}

/** No legacy integration/ref is needed to use an attached composer-capable route. */
export function registerChannelComposerTool(
  server: ToolRegistrar,
  session: ResolvedMcpSession,
  runMutationTool: RunMutationTool,
): void {
  if (
    hasManagerAuthority(session) ||
    session.isValidator ||
    !["coordinator", "worker"].includes(session.role)
  )
    return;
  server.registerTool(
    "set_progress",
    {
      description:
        "Set a lowercase verb-phrase progress demand on this task's DM channel. `to` is a channel UUID from list_channels; omit only when this task has one DM. Unsupported channels refuse.",
      inputSchema,
    },
    async (input: z.infer<typeof inputSchema>) =>
      runMutationTool("set_progress", { channel: input.to ?? null }, async (db) => ({
        content: [{ type: "text" as const, text: await runChannelSetProgress(db, session, input) }],
      })),
  );
}
