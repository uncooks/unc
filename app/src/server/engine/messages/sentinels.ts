// ---------------------------------------------------------------------------
// User-question superseded sentinels (todos.ts / plan.ts / task-orchestration.ts)
// ---------------------------------------------------------------------------

export const USER_QUESTION_SUPERSEDED_BY_SUBMIT_PLAN = "[superseded by submit_plan]";
export const USER_QUESTION_SUPERSEDED_BY_PLAN_APPROVAL = "[superseded by plan approval]";
export const USER_QUESTION_SUPERSEDED_BY_PLAN_REJECTION = "[superseded by plan rejection]";
/** Resolution of an open question closed by `ask_user(..., replace: true)`. */
export const USER_QUESTION_REPLACED_BY_ASK_USER = "[replaced by a newer ask_user question]";
/** Resolution of an open manager question closed by the manager conversation reset. */
export const USER_QUESTION_CLOSED_BY_CONVERSATION_RESET = "[closed by conversation reset]";

// ---------------------------------------------------------------------------
// create_todo no-approved-plan warning (todos.ts)
// ---------------------------------------------------------------------------

export const CREATE_TODO_NO_APPROVED_PLAN_WARNING =
  "Warning: no approved plan yet. Submit your plan with submit_plan and wait for approval before tracking execution todos.";
/** Public copy for unexpected server failures, including partial MCP results. */
export const INTERNAL_SERVER_ERROR_MESSAGE = "Internal server error";
