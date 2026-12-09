import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, roles } from "@/server/db/schema";
import { McpToolError } from "@/server/engine/delivery";
import { parseAgentWire } from "@/server/ids/wire";

/**
 * Resolve whatever an agent typed as `agent_id` to an agent on this task.
 *
 * The strict form is the wire name (`coordinator`, `ts_validator`), but that is
 * not the only handle an agent is holding. Prompts address colleagues through
 * `formatRoleRef`, which renders the ROLE name with an `@`: a validator is told
 * "[COORDINATOR] sends you validation requests" and reads `@coordinator-solo`,
 * while the wire name appears only inside the brackets of the colleagues line.
 * `parseAgentWire` rejects both the `@` and the hyphen, so the obvious call
 * failed with `invalid agent_id` and the agent had no way to see what it should
 * have written instead.
 *
 * Accepted, in order: the wire name, the same with a leading `@`, and the role
 * name of exactly one agent on the task. Two agents sharing a role name is an
 * ambiguity, not a coin flip — it is refused. Anything else fails with the
 * task's actual wire names in the message.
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

  const byRole = await db
    .select({ id: agents.id })
    .from(agents)
    .innerJoin(roles, eq(roles.id, agents.roleId))
    .where(and(eq(agents.taskId, taskId), eq(roles.name, bare)));
  if (byRole.length === 1 && byRole[0]) return byRole[0].id;
  if (byRole.length > 1) {
    throw new McpToolError(
      `"${bare}" is a role held by ${String(byRole.length)} agents on this task — pass one exact ${field} from list_agents`,
    );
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
