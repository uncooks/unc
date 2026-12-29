import { readTaskExecutionPaused } from "@/server/task-state/pause-policy";
import { eq } from "drizzle-orm";
import {
  agents,
  plans,
  resultAttempts,
  taskResults,
  todos,
  validationRounds,
  validations,
} from "@/server/db/schema";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import type { Tx } from "@/server/task-state/tx";

export interface ValidatorPassBinding {
  validationId: string;
  roundId: string;
  taskId: string;
  planId: string | null;
  attemptId: string | null;
  todoId: string;
  agentId: number;
  executionGeneration: number;
}

/** Lock the same agent used by admission, then recheck this request's pinned authority. */
export async function assertValidatorPassBinding(
  tx: Tx,
  binding: ValidatorPassBinding,
  allowCompleted = false,
): Promise<void> {
  const [agent] = await tx
    .select()
    .from(agents)
    .where(eq(agents.id, binding.agentId))
    .for("update")
    .limit(1);
  if (!agent || agent.executionGeneration !== binding.executionGeneration)
    throw new McpToolError("stale validator execution generation");
  if (await readTaskExecutionPaused(tx, { taskId: binding.taskId, agentId: binding.agentId }))
    throw new McpToolError(
      "Task paused by user. Use `todos raise --content TEXT` if you are blocked",
    );
  // The bound pass itself, not the validator's newest row: a queued pass waiting
  // for this validator, or an unavailable row that still names it, is newer
  // than the pass it is working on and must not look like a replacement.
  const [latest] = await tx
    .select()
    .from(validations)
    .where(eq(validations.id, binding.validationId))
    .limit(1);
  if (
    !latest ||
    latest.validatorAgentId !== binding.agentId ||
    latest.validatorExecutionGeneration !== binding.executionGeneration ||
    latest.roundId !== binding.roundId ||
    latest.taskId !== binding.taskId ||
    latest.planId !== binding.planId ||
    latest.attemptId !== binding.attemptId ||
    latest.assignmentTodoId !== binding.todoId
  ) {
    throw new McpToolError("validator assignment changed after request admission");
  }
  const [round] = await tx
    .select()
    .from(validationRounds)
    .where(eq(validationRounds.id, binding.roundId))
    .for("update")
    .limit(1);
  if (allowCompleted && latest.status === "completed") return;
  const [todo] = await tx.select().from(todos).where(eq(todos.id, binding.todoId)).limit(1);
  if (
    latest.status !== "running" ||
    round?.status !== "running" ||
    !todo ||
    todo.completed ||
    todo.targetAgentId !== binding.agentId ||
    todo.taskId !== binding.taskId
  ) {
    throw new McpToolError("validation assignment is no longer open");
  }
  if (binding.planId !== null) {
    const [plan] = await tx.select().from(plans).where(eq(plans.id, binding.planId)).limit(1);
    if (!plan?.isCurrent || plan.approvalStatus !== "pending")
      throw new McpToolError("validation Plan target is stale");
  } else {
    const [owner] = await tx
      .select({ attempt: resultAttempts, result: taskResults })
      .from(resultAttempts)
      .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
      .where(eq(resultAttempts.id, binding.attemptId ?? ""))
      .limit(1);
    if (
      owner?.attempt.state !== "submitted" ||
      owner.result.state !== "open" ||
      owner.result.currentAttemptId !== binding.attemptId
    )
      throw new McpToolError("validation Result target is stale");
  }
}
