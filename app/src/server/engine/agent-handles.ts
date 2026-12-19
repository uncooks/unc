import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents } from "@/server/db/schema";
import { McpToolError } from "@/server/engine/delivery";
import { parseAgentWire } from "@/server/ids/wire";

/**
 * Resolve whatever an agent typed as `agent_id` to an agent on this task.
 *
 * Agents are addressed only by wire name: prompts, notices and tool results
 * render every agent as `@<wire>` or the bare wire, so the leading `@` is
 * accepted and dropped. Role names are not handles. Anything that is not a
 * wire name on this task fails with the task's actual wire names in the
 * message, so the caller can correct itself.
 */
export async function resolveTaskAgentIdFromHandle(
  db: AppDb,
  taskId: string,
  handle: string,
  opts?: { field?: string },
): Promise<number> {
  const field = opts?.field ?? "agent_id";
  const bare = handle.trim().replace(/^@/, "");
  if (bare.length === 0) throw new McpToolError(`${field} is empty`);

  const wireName = parseAgentWire(bare);
  if (wireName !== null) {
    const [row] = await db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.taskId, taskId), eq(agents.wireName, wireName)))
      .limit(1);
    if (row) return row.id;
  }

  const known = await db
    .select({ wireName: agents.wireName })
    .from(agents)
    .where(eq(agents.taskId, taskId));
  const names = known.map((a) => a.wireName).sort();
  throw new McpToolError(
    names.length === 0
      ? `no agent "${bare}" on this task`
      : `no agent "${bare}" on this task — valid ${field} values are: ${names.join(", ")}`,
  );
}
