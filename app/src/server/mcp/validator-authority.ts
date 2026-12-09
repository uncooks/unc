import { AsyncLocalStorage } from "node:async_hooks";
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, roles, todos, validationRounds, validations } from "@/server/db/schema";
import { McpToolError } from "@/server/engine/delivery";
import type { ValidatorPassBinding } from "@/server/engine/validator-pass-authority";
import type { ResolvedMcpSession } from "@/server/mcp/session";

export async function assertCurrentAgentGeneration(
  db: AppDb,
  session: ResolvedMcpSession,
): Promise<void> {
  const generation = session.executionGeneration;
  const [owner] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(
      and(
        eq(agents.id, session.agentId),
        eq(agents.taskId, session.taskId),
        eq(agents.executionGeneration, generation),
      ),
    )
    .limit(1);
  if (!owner)
    throw new McpToolError(
      `Agent ${session.agentId} has no execution owner matching task ${session.taskId} and generation ${session.executionGeneration}`,
    );
}

/**
 * The pass this validator session may act on: its running pass, or, for a
 * completion replay, its latest completed one. Only an assigned pass (one with
 * a todo) grants authority. A queued pass waiting for this validator, or an
 * unavailable, cancelled or errored row that still names it, never does, so a
 * newer such row cannot hide the pass the validator is working on.
 */
async function latestValidatorAuthority(db: AppDb, session: ResolvedMcpSession) {
  const generation = session.executionGeneration;
  const [row] = await db
    .select({ validation: validations, todo: todos, round: validationRounds })
    .from(validations)
    .leftJoin(validationRounds, eq(validationRounds.id, validations.roundId))
    .leftJoin(todos, eq(todos.id, validations.assignmentTodoId))
    .innerJoin(agents, eq(agents.id, validations.validatorAgentId))
    .innerJoin(roles, eq(roles.id, agents.roleId))
    .where(
      and(
        eq(validations.validatorAgentId, session.agentId),
        eq(validations.validatorExecutionGeneration, generation),
        inArray(validations.status, ["running", "completed"]),
        isNotNull(validations.assignmentTodoId),
        eq(agents.taskId, session.taskId),
        eq(agents.executionGeneration, generation),
        eq(roles.isValidator, true),
      ),
    )
    .orderBy(
      desc(sql`${validations.status} = 'running'`),
      desc(validations.number),
      desc(validations.id),
    )
    .limit(1);
  return row ?? null;
}

type LatestAuthority = NonNullable<Awaited<ReturnType<typeof latestValidatorAuthority>>>;
export const validatorRequestAuthority = new AsyncLocalStorage<LatestAuthority>();

export async function loadActiveValidatorAuthority(
  db: AppDb,
  session: ResolvedMcpSession,
  allowCompleted = false,
) {
  const row = validatorRequestAuthority.getStore() ?? (await latestValidatorAuthority(db, session));
  if (
    !row ||
    row.validation.validatorAgentId !== session.agentId ||
    row.validation.validatorExecutionGeneration !== session.executionGeneration ||
    !row.todo ||
    row.todo.targetAgentId !== session.agentId ||
    row.todo.taskId !== row.validation.taskId ||
    !row.round
  )
    return null;
  const active =
    row.validation.status === "running" && row.round.status === "running" && !row.todo.completed;
  if (!active && !(allowCompleted && row.validation.status === "completed")) return null;
  return { validation: row.validation, todo: row.todo, round: row.round };
}

/**
 * The pass this validator already completed under `commandId`, for a retried
 * `complete_validation`. The retry must replay against that pass even when a
 * newer pass is now running for the same validator, which is what request
 * authority would pick.
 */
export async function loadCompletionReplayAuthority(
  db: AppDb,
  session: ResolvedMcpSession,
  commandId: string,
) {
  const [row] = await db
    .select({ validation: validations, todo: todos, round: validationRounds })
    .from(validations)
    .innerJoin(validationRounds, eq(validationRounds.id, validations.roundId))
    .innerJoin(todos, eq(todos.id, validations.assignmentTodoId))
    .where(
      and(
        eq(validations.validatorAgentId, session.agentId),
        eq(validations.completionCommandScopeTaskId, session.taskId),
        eq(validations.completionCommandId, commandId),
        eq(validations.status, "completed"),
      ),
    )
    .limit(1);
  return row ?? null;
}

export function validatorPassBinding(
  authority:
    | NonNullable<Awaited<ReturnType<typeof loadActiveValidatorAuthority>>>
    | NonNullable<Awaited<ReturnType<typeof loadCompletionReplayAuthority>>>,
): ValidatorPassBinding {
  if (authority.validation.validatorAgentId === null)
    throw new McpToolError("validation has no assigned agent");
  return {
    validationId: authority.validation.id,
    roundId: authority.round.id,
    taskId: authority.validation.taskId,
    planId: authority.validation.planId,
    attemptId: authority.validation.attemptId,
    todoId: authority.todo.id,
    agentId: authority.validation.validatorAgentId,
    executionGeneration: authority.validation.validatorExecutionGeneration,
  };
}
