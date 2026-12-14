import { finishesValidation, responds, type ScriptComposer, type ScriptStep } from "./agent-script";

export const PLAN_APPROVED = "Plan approved by user.";
export const SETTLEMENT = /reported on unc:\/\/\S+\/validation\/\d+/;
export const CANCELLATION_NOTICE =
  /Validation round \S+ cancelled for unc:\/\/\S+\/(?:plan|result)\/\S+\./;
export const AUTOMATIC_VALIDATION_OFF =
  "Automatic validation is off, the automatic re-verification cutoff advanced, and findings owned by the cancelled round were closed.";
export const WORK_IN_PROGRESS_NUDGE =
  /^(?:You have \d+ incomplete todo\(s\) and appear idle\.|You have gone idle without submitting a Result\.|Your last Result attempt came back with changes requested, and you have gone idle without resubmitting\.|Your last Result attempt was invalidated after you submitted it, and you have gone idle without resubmitting\.|Your last goal Result attempt came back with changes requested, which returned the goal to execution, and you have gone idle there\.|Your last goal Result attempt was invalidated after you submitted it, which returned the goal to execution, and you have gone idle there\.|Validation findings are still open\.)/;
export const MEMORY_REVIEW = /Session ending\. Review memories relevant to this task/;
export const memoryReviewReply = (): ScriptStep =>
  responds("Memory review complete. No memory changes needed.");
/** A parent coordinator's notice that a child completed or was cancelled. */
export const CHILD_CLOSED = /^(?:completed|cancelled) unc:\/\/\S+\/task\/\d+$/;
export const childClosedReply = (): ScriptStep => responds("Noted the closed child.");
export function idleReplies(program: ScriptComposer): ScriptComposer {
  return program
    .onEach(WORK_IN_PROGRESS_NUDGE, responds("Waiting for the next review action."))
    .onEach(MEMORY_REVIEW, memoryReviewReply())
    .onEach(CHILD_CLOSED, childClosedReply());
}
export const cleanValidationPass = (summary = "No findings."): ScriptStep[] => [
  finishesValidation(summary),
  responds("Validation complete."),
];
