import { formatPlanningPhaseRefusal, type PlanningRefusedTool } from "@/server/engine/messages";

export const PLAN_GATED_TOOLS = new Set([
  "add_worker",
  "assign",
  "create_todo",
  "fork_agent",
  // Document WRITES are execution, same as any other; reads stay open so an
  // agent can still study an existing spec while planning against it.
  "create_document",
  "update_document",
]);

/**
 * Refused in every plan phase, including approval off with validation off.
 * Filing backlog tasks is a task's output: a coordinator that files them while
 * planning can finish its whole job without ever submitting a plan, and the
 * task never leaves `plan`.
 */
export const PLANNING_REFUSED_TOOLS = new Set<string>(["create_task"]);

/**
 * Refused in every plan phase for a collab facilitator only: its children are
 * the approved Plan's output. The goalie's `create_child` keeps its own goal
 * admission and committed-command replay.
 */
const COLLAB_PLANNING_REFUSED_TOOLS = new Set<string>(["create_child"]);

function isPlanningRefusedTool(
  toolName: string,
  childParent: "goal" | "collab" | null | undefined,
): toolName is PlanningRefusedTool {
  return (
    PLANNING_REFUSED_TOOLS.has(toolName) ||
    (childParent === "collab" && COLLAB_PLANNING_REFUSED_TOOLS.has(toolName))
  );
}

export function planGateError(
  toolName: string,
  policy: {
    phase: string;
    planGate: string;
    requirePlanApproval: boolean;
    validationEffort: string;
    /** The session's structural child parent; only a collab gates `create_child`. */
    childParent?: "goal" | "collab" | null;
  },
): string | null {
  if (policy.phase !== "plan") return null;
  if (isPlanningRefusedTool(toolName, policy.childParent)) {
    return formatPlanningPhaseRefusal({ tool: toolName, ...policy });
  }
  if (
    !PLAN_GATED_TOOLS.has(toolName) ||
    (!policy.requirePlanApproval && policy.validationEffort === "off")
  )
    return null;
  return policy.requirePlanApproval
    ? "plan must be approved by the user before this action is allowed"
    : "plan validation must complete before this action is allowed";
}
