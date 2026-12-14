import { and, desc, eq, like } from "drizzle-orm";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import type { AppDb } from "@/server/db/client";
import {
  resultAttempts,
  resultValidationLinks,
  taskResults,
  tasks,
  validationRounds,
  validations,
} from "@/server/db/schema";
import { McpToolError } from "@/server/engine/delivery";
import { openRound } from "@/server/engine/validation-rounds";
import { publishAndDispatchArmedSpawns } from "@/server/engine/spawn-repair";
import { recordResultValidationUnavailable } from "@/server/engine/result-validation-lifecycle";
import { resolveValidatorRole } from "@/server/engine/validator-selection";
import { soloMemoryReverificationPass } from "@/server/engine/solo-memory-reverification";
import { loadFrozenResultValidationRequirement } from "./submission";
import { buildFrozenResultValidationContent } from "./validation-content";

/**
 * Return an attempt's admitted pass, or open a fresh user-requested round.
 * Automatic admission happens only in the Result submission transaction.
 */
export async function ensureResultAttemptValidation(
  db: AppDb,
  input: { taskId: string; attemptId: string; nextPass?: { commandId: string; userId?: string } },
): Promise<string | null> {
  const frozenValidationRequired = await loadFrozenResultValidationRequirement(db, input.attemptId);
  if (!frozenValidationRequired && input.nextPass === undefined) return null;
  const [attempt] = await db
    .select({
      projectId: resultAttempts.projectId,
      resultId: resultAttempts.resultId,
      state: resultAttempts.state,
      currentAttemptId: taskResults.currentAttemptId,
      resultState: taskResults.state,
      taskKind: tasks.kind,
    })
    .from(resultAttempts)
    .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
    .innerJoin(tasks, eq(tasks.id, resultAttempts.taskId))
    .where(and(eq(resultAttempts.taskId, input.taskId), eq(resultAttempts.id, input.attemptId)))
    .limit(1);
  if (
    attempt?.state !== "submitted" ||
    attempt.resultState !== "open" ||
    attempt.currentAttemptId !== input.attemptId
  ) {
    throw new McpToolError("Result validation attempt is stale");
  }
  // Only this task's own pass counts as already-linked. A goal child also
  // carries goal-layer validations for the same attempt, and those are parked
  // on the goal task (`validationTaskId` is the goal) — reading one here would
  // report the child's validation as already done and skip it.
  const [linked] = await db
    .select({ id: validations.id, status: validations.status })
    .from(resultValidationLinks)
    .innerJoin(validations, eq(validations.id, resultValidationLinks.validationId))
    .where(
      and(
        eq(resultValidationLinks.attemptId, input.attemptId),
        eq(resultValidationLinks.validationTaskId, input.taskId),
      ),
    )
    .orderBy(desc(validations.createdAt), desc(validations.id))
    .limit(1);
  // `queued` is a pass whose validator was recycling at admission: it owns the
  // round and its assignment is waiting on the post-recycle generation, so it
  // is as live as `running` here.
  if (linked?.status === "running" || linked?.status === "queued") return linked.id;
  if (linked?.status === "completed" && input.nextPass === undefined) return linked.id;
  if (input.nextPass === undefined) return null;
  if (attempt.taskKind === "manager") throw new McpToolError("A Manager task has no validation");
  const validator = await resolveValidatorRole(db, {
    targetTaskId: input.taskId,
    validatorOwnerTaskId: input.taskId,
  });
  if (!validator.ok) {
    await recordResultValidationUnavailable(db, {
      taskId: input.taskId,
      resultId: attempt.resultId,
      attemptId: input.attemptId,
      validationId: null,
      commandId: `${input.nextPass.commandId}:validator-topology`,
      reason: "No eligible validator is available for this Result.",
      manual: true,
    });
    return null;
  }
  const opened = await openRound(db, {
    target: {
      kind: "result",
      taskId: input.taskId,
      resultId: attempt.resultId,
      attemptId: input.attemptId,
    },
    requester: { kind: "user", validatorOwnerTaskId: input.taskId },
    participantUserId: input.nextPass.userId,
    passes: [
      {
        purpose: "fresh",
        roleSlug: validator.role.slug,
        assignment: await buildFrozenResultValidationContent(db, {
          taskId: input.taskId,
          attemptId: input.attemptId,
        }),
      },
    ],
    commandId: `result-validation:${input.attemptId}:user:${input.nextPass.commandId}`,
  });
  for (const assignment of opened.assignmentEvents) {
    await publishInsertedTaskEvent(db, assignment);
  }
  await publishAndDispatchArmedSpawns(db, opened.armedSpawns);
  return opened.validations[0]?.validationId ?? null;
}

/**
 * Re-verify memory a solo task changed after its last reviewed round,
 * on the current attempt, before the Result moves on. Once per batch of
 * changes per attempt: a cancelled or lost round is not reopened for the same
 * changes. True when a round was opened.
 */
export async function openSoloMemoryReverificationRound(
  db: AppDb,
  input: { taskId: string; attemptId: string },
): Promise<boolean> {
  const [attempt] = await db
    .select({
      resultId: resultAttempts.resultId,
      state: resultAttempts.state,
      currentAttemptId: taskResults.currentAttemptId,
      resultState: taskResults.state,
    })
    .from(resultAttempts)
    .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
    .where(and(eq(resultAttempts.taskId, input.taskId), eq(resultAttempts.id, input.attemptId)))
    .limit(1);
  if (
    attempt?.state !== "submitted" ||
    attempt.resultState !== "open" ||
    attempt.currentAttemptId !== input.attemptId
  )
    return false;
  const [running] = await db
    .select({ id: validationRounds.id })
    .from(validationRounds)
    .where(
      and(
        eq(validationRounds.taskId, input.taskId),
        eq(validationRounds.targetKind, "result"),
        eq(validationRounds.status, "running"),
      ),
    )
    .limit(1);
  if (running) return false;
  const target = {
    kind: "result" as const,
    taskId: input.taskId,
    resultId: attempt.resultId,
    attemptId: input.attemptId,
  };
  const memory = await soloMemoryReverificationPass(db, target);
  if (!memory) return false;
  const commandId = `result-memory-reverify:${input.attemptId}:${memory.newestChangelogId}`;
  const [attempted] = await db
    .select({ id: validations.id })
    .from(validations)
    .where(and(eq(validations.taskId, input.taskId), like(validations.commandId, `${commandId}:%`)))
    .limit(1);
  if (attempted) return false;
  const opened = await openRound(db, {
    target,
    requester: { kind: "system", validatorOwnerTaskId: input.taskId },
    passes: [memory.pass],
    commandId,
  });
  for (const assignment of opened.assignmentEvents) {
    await publishInsertedTaskEvent(db, assignment);
  }
  await publishAndDispatchArmedSpawns(db, opened.armedSpawns);
  return opened.validations.length > 0;
}
