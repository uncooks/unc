/**
 * Whether a Result attempt's validation round is deferred until the coordinator
 * review dream (see `deferred-validation.ts`). Low-level task-state seams read
 * these, so this module stays clear of the validation engine.
 */
import { and, eq } from "drizzle-orm";
import { taskLifecycleEventPayloadSchema } from "@/lib/lifecycle-events";
import type { AppDb } from "@/server/db/client";
import {
  events,
  projects,
  resultAttempts,
  resultValidationLinks,
  taskResults,
  tasks,
} from "@/server/db/schema";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import { soloTaskSql } from "@/server/engine/solo-task";
import type { Tx } from "@/server/task-state/tx";
import { coordinatorReviewDreamOwed } from "./assessment-safety";

/** A solo, memory-enabled task whose coordinator still owes the review dream. */
export async function resultRoundWaitsForReviewDream(
  db: AppDb | Tx,
  input: { taskId: string; coordinatorAgentId: number },
): Promise<boolean> {
  const [task] = await db
    .select({
      workflowId: tasks.workflowId,
      memoryEnabled: projects.memoryEnabled,
      solo: soloTaskSql(tasks.id),
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, input.taskId))
    .limit(1);
  if (!task?.memoryEnabled || task.workflowId === null) return false;
  if (!task.solo) return false;
  return coordinatorReviewDreamOwed(db, input.taskId, input.coordinatorAgentId);
}

/**
 * The current submitted attempt requires validation, no round of this task was
 * ever linked to it, and no `ValidationUnavailable` settled it.
 */
export async function deferredResultRoundOwed(
  db: AppDb | Tx,
  input: { taskId: string; attemptId: string },
): Promise<boolean> {
  const [attempt] = await db
    .select({
      state: resultAttempts.state,
      validationRequired: resultAttempts.validationRequired,
      currentAttemptId: taskResults.currentAttemptId,
      resultState: taskResults.state,
    })
    .from(resultAttempts)
    .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
    .where(and(eq(resultAttempts.taskId, input.taskId), eq(resultAttempts.id, input.attemptId)))
    .limit(1);
  if (
    attempt?.state !== "submitted" ||
    !attempt.validationRequired ||
    attempt.resultState !== "open" ||
    attempt.currentAttemptId !== input.attemptId
  )
    return false;
  const [linked] = await db
    .select({ id: resultValidationLinks.validationId })
    .from(resultValidationLinks)
    .where(
      and(
        eq(resultValidationLinks.attemptId, input.attemptId),
        eq(resultValidationLinks.validationTaskId, input.taskId),
      ),
    )
    .limit(1);
  if (linked) return false;
  const facts = await db
    .select({ payload: events.payload })
    .from(events)
    .where(and(eq(events.taskId, input.taskId), eq(events.eventType, "ValidationUnavailable")));
  return !facts.some((event) => {
    const parsed = taskLifecycleEventPayloadSchema.safeParse(event.payload);
    return (
      parsed.success &&
      parsed.data.type === "ValidationUnavailable" &&
      parsed.data.owner.kind === "result" &&
      parsed.data.owner.attemptId === input.attemptId
    );
  });
}

/** The task's open Result has a current attempt that still owes its deferred round. */
export async function taskOwesDeferredResultRound(
  db: AppDb | Tx,
  taskId: string,
): Promise<boolean> {
  const [open] = await db
    .select({ attemptId: taskResults.currentAttemptId })
    .from(taskResults)
    .where(and(eq(taskResults.taskId, taskId), eq(taskResults.state, "open")))
    .limit(1);
  if (!open?.attemptId) return false;
  return deferredResultRoundOwed(db, { taskId, attemptId: open.attemptId });
}

/** A manual Result validation refused because the attempt's automatic round is deferred. */
export class DeferredResultValidationOwedError extends McpToolError {
  constructor() {
    super(
      "automatic validation for this Result is waiting for the coordinator's memory review; request another pass once it has run",
    );
    this.name = "DeferredResultValidationOwedError";
  }
}

/**
 * Refuses a manual (user or coordinator) Result validation write while the
 * exact attempt still owes its deferred automatic round: any round link or
 * target-level `ValidationUnavailable` on the attempt would discharge that
 * obligation, so the automatic pass and its post-dream review would never run.
 * Callers run it under the task lock; the system-requested deferred opener
 * never calls it.
 */
export async function refuseManualResultValidationWhileDeferred(
  db: AppDb | Tx,
  input: { taskId: string; attemptId: string },
): Promise<void> {
  if (await deferredResultRoundOwed(db, input)) throw new DeferredResultValidationOwedError();
}
