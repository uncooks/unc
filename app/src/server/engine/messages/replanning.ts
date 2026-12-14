export function formatReplanningRequest(
  instructions: string,
  cancelledTodoCount: number,
  cancelledQuestionCount = 0,
  followup = false,
): string {
  const one = cancelledTodoCount === 1;
  return [
    followup
      ? "Return this follow-up to planning. Submit its first Plan in the current cycle."
      : "The current plan was rejected. A new plan is needed.",
    "Consult colleagues and integrate useful existing work before stopping workers through the existing tool.",
    "Preserve existing edits; do not revert work merely because the task is now planning.",
    ...(cancelledTodoCount > 0
      ? [
          `${String(cancelledTodoCount)} open ${one ? "todo" : "todos"} from ${followup ? "the follow-up" : "the rejected plan"} ${one ? "was" : "were"} cancelled; create todos for the replacement plan.`,
        ]
      : []),
    ...(cancelledQuestionCount > 0
      ? [
          `${String(cancelledQuestionCount)} open user questions cancelled; ask new questions if needed.`,
        ]
      : []),
    "",
    "User instructions:",
    instructions,
  ].join("\n");
}
