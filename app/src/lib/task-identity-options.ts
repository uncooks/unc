/**
 * Which task identities (kind + product + workflow) a project can offer, for
 * the quick-create popover, the task setup view and the cross-project move.
 * A choice the project cannot satisfy is never offered rather than disabled.
 *
 * Types pair with workflow identities:
 * - Code   ↔ standard and goal workflows; needs a ready repository.
 * - Other  ↔ standard workflows.
 * - Collab ↔ collab workflows (product Other).
 */

export type TaskIdentityType = "code" | "answer" | "collab";
export type IdentityKind = "regular" | "goal" | "collab";

export interface IdentityWorkflow {
  id: string;
  isGoalWorkflow: boolean;
  isCollabWorkflow: boolean;
}

export const TASK_IDENTITY_TYPES: readonly TaskIdentityType[] = ["code", "answer", "collab"];

export function workflowIdentityKind(workflow: {
  isGoalWorkflow: boolean;
  isCollabWorkflow: boolean;
}): IdentityKind {
  return workflow.isGoalWorkflow ? "goal" : workflow.isCollabWorkflow ? "collab" : "regular";
}

/** Whether `workflow` can carry a task of `type`. */
export function workflowMatchesType(
  type: TaskIdentityType,
  workflow: { isGoalWorkflow: boolean; isCollabWorkflow: boolean },
): boolean {
  if (type === "collab") return workflow.isCollabWorkflow;
  if (workflow.isCollabWorkflow) return false;
  return type === "code" || !workflow.isGoalWorkflow;
}

/** The Type a task of this kind and product displays. */
export function identityType(input: {
  kind: string;
  deliveryCode: "required" | "not_required";
}): TaskIdentityType {
  if (input.kind === "collab") return "collab";
  return input.deliveryCode === "required" ? "code" : "answer";
}

/**
 * The Types a project offers: each has at least one matching workflow, and
 * Code also needs a ready repository, unless `codeUnavailable` lists it to
 * show disabled with its reason. `current` is always kept so a value the
 * project no longer supports stays representable.
 */
export function offeredTypes(input: {
  workflows: readonly IdentityWorkflow[];
  codeReady: boolean;
  codeUnavailable?: boolean;
  current?: TaskIdentityType;
}): TaskIdentityType[] {
  return TASK_IDENTITY_TYPES.filter(
    (type) =>
      type === input.current ||
      ((type !== "code" || input.codeReady || input.codeUnavailable === true) &&
        input.workflows.some((workflow) => workflowMatchesType(type, workflow))),
  );
}

/** The default workflow for a Type: standard first, then goal (Code), then collab (Collab). */
export function firstWorkflowFor<W extends IdentityWorkflow>(
  type: TaskIdentityType,
  workflows: readonly W[],
): W | undefined {
  const matching = workflows.filter((workflow) => workflowMatchesType(type, workflow));
  return (
    matching.find((workflow) => !workflow.isGoalWorkflow && !workflow.isCollabWorkflow) ??
    matching[0]
  );
}

/**
 * The Type a workflow choice lands on: a goal needs Code, a collab is Collab,
 * a standard workflow keeps Code or Other and turns Collab into Other.
 */
export function identityForWorkflow(
  workflow: { isGoalWorkflow: boolean; isCollabWorkflow: boolean },
  currentType: TaskIdentityType,
): TaskIdentityType {
  if (workflow.isGoalWorkflow) return "code";
  if (workflow.isCollabWorkflow) return "collab";
  return currentType === "collab" ? "answer" : currentType;
}

/**
 * Whether a workflow is an applicable choice for a task currently of
 * `currentType`: its landing Type must be satisfiable. Landing on Code from
 * a non-Code Type needs a ready repository — the same predicate the server
 * applies to an Other → Code change.
 */
export function workflowChoiceApplicable(
  workflow: { isGoalWorkflow: boolean; isCollabWorkflow: boolean },
  currentType: TaskIdentityType,
  codeReady: boolean,
): boolean {
  const target = identityForWorkflow(workflow, currentType);
  return target !== "code" || currentType === "code" || codeReady;
}

/**
 * Whether a task's identity (kind, product, workflow) may be changed from the
 * setup surfaces. Manager tasks, structural children (goal children,
 * collab-owned children) and provider conversations keep their identity.
 */
export function canEditTaskIdentity(task: {
  kind: string;
  phase: string;
  goalTaskId?: string | null;
  parentTaskId?: string | null;
  integrationOriginChannelKey?: string | null;
}): boolean {
  return (
    task.phase === "setup" &&
    (task.kind === "regular" || task.kind === "goal" || task.kind === "collab") &&
    task.goalTaskId == null &&
    task.parentTaskId == null &&
    task.integrationOriginChannelKey == null
  );
}
