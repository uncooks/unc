/**
 * Deferred Result round. A solo task's validator reviews the coordinator's
 * memory changes in the Result round, and the coordinator review dream is
 * where most of those changes happen. So when that dream is still owed at
 * submission, the attempt is admitted with `validationRequired` and no round;
 * quiescence runs the dream (no round holds it) and opens the round once the
 * dream is done, building the assignment then so it lists the dream's edits.
 */
import { eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { resultAttempts } from "@/server/db/schema";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import { recordResultValidationUnavailable } from "@/server/engine/result-validation-lifecycle";
import { publishAndDispatchArmedSpawns } from "@/server/engine/spawn-repair";
import { planPassesForTarget } from "@/server/engine/validation";
import { openRound, ValidationRoundRefusalError } from "@/server/engine/validation-rounds";
import { deferredResultRoundOwed } from "./deferred-round-state";
import { resolveResultPolicy } from "./policy";

/**
 * Open the deferred round of the current attempt. True when the attempt owed
 * one, whether this call opened it, a concurrent caller did, or no pass was
 * left and the attempt was marked validation-unavailable instead.
 */
export async function openDeferredResultValidationRound(
  db: AppDb,
  input: { taskId: string; attemptId: string },
): Promise<boolean> {
  if (!(await deferredResultRoundOwed(db, input))) return false;
  const [attempt] = await db
    .select({ resultId: resultAttempts.resultId })
    .from(resultAttempts)
    .where(eq(resultAttempts.id, input.attemptId))
    .limit(1);
  if (!attempt) return false;
  const target = {
    kind: "result" as const,
    taskId: input.taskId,
    resultId: attempt.resultId,
    attemptId: input.attemptId,
  };
  const commandId = `result-validation-deferred:${input.attemptId}`;
  const policy = await resolveResultPolicy(db, input.taskId);
  const passes = (await planPassesForTarget(db, target)).filter(
    (pass) => pass.purpose === "reverify" || policy.validationDispatchable,
  );
  if (passes.length === 0) {
    await recordResultValidationUnavailable(db, {
      taskId: input.taskId,
      resultId: attempt.resultId,
      attemptId: input.attemptId,
      validationId: null,
      commandId,
      reason: "No validation pass remained when the deferred Result round was due.",
    });
    return true;
  }
  let opened;
  try {
    opened = await openRound(db, {
      target,
      requester: { kind: "system", validatorOwnerTaskId: input.taskId },
      passes,
      commandId,
    });
  } catch (error) {
    // A concurrent quiescence pass admitted it first.
    if (error instanceof ValidationRoundRefusalError && !(await deferredResultRoundOwed(db, input)))
      return true;
    throw error;
  }
  for (const assignment of opened.assignmentEvents) {
    await publishInsertedTaskEvent(db, assignment);
  }
  await publishAndDispatchArmedSpawns(db, opened.armedSpawns);
  return true;
}
