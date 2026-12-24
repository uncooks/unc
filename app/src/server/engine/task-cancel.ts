import { acquireGoalChildEntry } from "@/server/engine/goal-child-entry";
import { eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { projects, tasks } from "@/server/db/schema";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { McpToolError } from "@/server/engine/delivery";
import type { CloseTransitionIdentity } from "@/server/engine/close-transition";

/**
 * Cancel a backlog task in-place: `created` → `cancelled`, plus dequeue, status
 * event, worktree/upload teardown and (for a goal) the terminal cascade.
 *
 * Shared by the manager MCP `cancel_task` (any operable task in the project) and
 * the coordinator MCP `cancel_task` (only a task the coordinator itself created).
 * Callers own resolution and the `created`-status gate; this helper assumes the
 * row it is handed is already authorized and still cancellable.
 *
 * `agentId` is the acting agent (for the event row); the event's `userId` is the
 * task's own `createdBy`, matching every other status-flip event.
 */
export async function cancelCreatedTask(
  db: AppDb,
  args: {
    task: typeof tasks.$inferSelect;
    projectId: string;
    agentId: number | null;
    identity?: CloseTransitionIdentity;
  },
): Promise<void> {
  const { task: t, projectId } = args;

  const projRows = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  const projectRow = projRows[0];
  if (!projectRow) throw new McpToolError("project not found");

  const identity = args.identity ?? {
    commandId: `compat-cancel-created:${t.id}`,
    ingress: "mcp_agent" as const,
  };
  // Registered runtime tools supply their session fence, before any target child lock.
  // Root calls acquire inside the terminal transaction; enclosed calls must enter here.
  if (!("$client" in db)) await acquireGoalChildEntry(db, t.id, t.parentTaskId);
  const won = await claimTaskCloseTransition(db, t.id, {
    ...identity,
    status: "cancelled",
    cause: "agent",
    statusEvent: { agentId: args.agentId },
  });
  if (!won) throw new McpToolError("task is already terminal");
}
