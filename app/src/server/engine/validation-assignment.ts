import { and, eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import {
  plans,
  projects,
  taskPlanCycleClaims,
  tasks,
  resultAttempts,
  taskResults,
  validations,
} from "@/server/db/schema";
import {
  formatPlanRevisionRef,
  formatResultAttemptRef,
  formatTaskRef,
  formatValidationRef,
} from "@/lib/unc-ref";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import type { ValidationRoundTarget } from "@/server/engine/validation-rounds";
import { loadPendingValidationMemoryChanges } from "@/server/engine/memory/changelog-lines";
import { formatValidatorAssignment } from "@/server/engine/messages";

export async function validationTargetRef(db: AppDb | Tx, target: ValidationRoundTarget) {
  if (target.kind === "plan") {
    // Plan refs carry the per-project plan sequence, not the task number.
    const [row] = await db
      .select({
        projectSlug: projects.slug,
        number: taskPlanCycleClaims.number,
        revision: plans.revision,
      })
      .from(plans)
      .innerJoin(tasks, eq(tasks.id, plans.taskId))
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .innerJoin(
        taskPlanCycleClaims,
        and(
          eq(taskPlanCycleClaims.taskId, plans.taskId),
          eq(taskPlanCycleClaims.cycle, plans.cycle),
        ),
      )
      .where(and(eq(plans.taskId, target.taskId), eq(plans.id, target.planId)))
      .limit(1);
    if (!row) throw new McpToolError("Plan validation target not found");
    return formatPlanRevisionRef(row.projectSlug, row.number, row.revision);
  }
  const [row] = await db
    .select({
      projectSlug: projects.slug,
      number: taskResults.number,
      attempt: resultAttempts.attemptNumber,
    })
    .from(resultAttempts)
    .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
    .innerJoin(projects, eq(projects.id, resultAttempts.projectId))
    .where(
      and(
        eq(resultAttempts.taskId, target.taskId),
        eq(resultAttempts.id, target.attemptId),
        eq(resultAttempts.resultId, target.resultId),
      ),
    )
    .limit(1);
  if (!row) throw new McpToolError("Result validation target not found");
  return formatResultAttemptRef(row.projectSlug, row.number, row.attempt);
}

export async function validationAssignment(
  db: AppDb | Tx,
  target: ValidationRoundTarget,
  roundId: string,
  content: string,
  /** Task whose validator takes the pass. Only its own validator's Result passes review memory. */
  validatorOwnerTaskId: string = target.taskId,
): Promise<string> {
  const [owner] = await db
    .select({ slug: projects.slug, number: tasks.number })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, target.taskId))
    .limit(1);
  if (!owner) throw new McpToolError("validation task not found");
  // The reviewed task's own validator reviews its memory changes on Result
  // passes; plan passes and goal-owned passes never review memory.
  const memory =
    target.kind === "result" && validatorOwnerTaskId === target.taskId
      ? await loadPendingValidationMemoryChanges(db, target.taskId)
      : { lines: [] };
  const previous = await db
    .select({ number: validations.number })
    .from(validations)
    .where(
      and(
        eq(validations.taskId, target.taskId),
        eq(validations.status, "completed"),
        sql`${validations.roundId} is distinct from ${roundId}`,
      ),
    )
    .orderBy(validations.number);
  return formatValidatorAssignment({
    taskRef: formatTaskRef(owner.slug, owner.number),
    previousValidationRefs: previous.map((pass) => formatValidationRef(owner.slug, pass.number)),
    targetRef: await validationTargetRef(db, target),
    targetKind: target.kind,
    content,
    memoryChangeLines: memory.lines,
  });
}
