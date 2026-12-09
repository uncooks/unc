import { escapeForNormalizeMarkdown, normalizeMarkdown } from "@/lib/normalize-markdown";
import type { TaskDeliveryCode } from "@/lib/task-ui-capabilities";
import { workflowIdentityKind } from "@/lib/task-identity-options";

export interface TaskMoveWorkflow {
  id: string;
  isGoalWorkflow: boolean;
  isCollabWorkflow: boolean;
}

export type TaskMoveKind = "regular" | "goal" | "collab";

export interface TaskMoveChoice {
  workflowId: string;
  kind: TaskMoveKind;
  deliverable: "code" | "answer";
}

export type TaskMoveWorkflowPick =
  | { choice: TaskMoveChoice }
  | { refused: "no_workflow" | "no_compatible_workflow" };

/**
 * The destination workflow, kind and product for a setup task dragged into
 * another project. `workflows` is the destination's `workflow.list`, already in
 * picker order. The source's kind is kept when the destination has a workflow
 * of it; otherwise the first of regular, collab, goal it has. A goal needs a
 * ready repository (`destinationCodeReady`) and is Code; a collab is Other; a
 * regular task keeps the source product, except that a destination without a
 * repository turns Code into Other.
 */
export function pickMoveWorkflow(input: {
  sourceKind: TaskMoveKind;
  sourceDeliveryCode: TaskDeliveryCode;
  destinationHasRepo: boolean;
  destinationCodeReady: boolean;
  workflows: readonly TaskMoveWorkflow[];
}): TaskMoveWorkflowPick {
  if (input.workflows.length === 0) return { refused: "no_workflow" };
  const order = [...new Set<TaskMoveKind>([input.sourceKind, "regular", "collab", "goal"])];
  for (const kind of order) {
    if (kind === "goal" && !input.destinationCodeReady) continue;
    const workflow = input.workflows.find((candidate) => workflowIdentityKind(candidate) === kind);
    if (!workflow) continue;
    const deliverable =
      kind === "goal"
        ? "code"
        : kind === "collab"
          ? "answer"
          : input.sourceDeliveryCode === "required" && input.destinationHasRepo
            ? "code"
            : "answer";
    return { choice: { workflowId: workflow.id, kind, deliverable } };
  }
  return { refused: "no_compatible_workflow" };
}

/** Whether a freshly read task may move: a regular, goal or collab task still in setup. */
export function moveSourceEligible(
  source: { kind: string; state: { phase: string } } | null | undefined,
): source is { kind: TaskMoveKind; state: { phase: "setup" } } {
  return (
    source != null &&
    (source.kind === "regular" || source.kind === "goal" || source.kind === "collab") &&
    source.state.phase === "setup"
  );
}

/** A provider conversation (a Slack thread's task) stays bound to its project. */
export function isProviderConversation(source: {
  integrationOriginChannelKey?: string | null;
}): boolean {
  return source.integrationOriginChannelKey != null;
}

/**
 * Plan approval on the copy: a collab stays a collab with the source's choice,
 * a task entering collab starts without approval (the collab default), a task
 * leaving collab asks for approval (the setup default), any other keeps the
 * source's choice.
 */
export function moveRequirePlanApproval(
  sourceKind: TaskMoveKind,
  targetKind: TaskMoveKind,
  source: boolean,
): boolean {
  if (targetKind === "collab") return sourceKind === "collab" && source;
  if (sourceKind === "collab") return true;
  return source;
}

export interface TaskMoveCreatePlan {
  /** `createQuick` needs a non-empty brief; this seeds it. */
  seedBrief: string;
  /** One `task.update` that restores the exact source text, or null when the seed already is it. */
  update: { title?: string; content?: string; brief?: string } | null;
}

/**
 * How to recreate a setup draft's text through `createQuick` plus at most one
 * `task.update`. A draft with a brief seeds with it; otherwise the seed is a
 * stand-in (content, else title) that the update clears again. Content goes
 * through the create as it will be stored; a title stand-in is only seed text. The update puts
 * back title and content. Both inputs normalize Markdown, so the brief and
 * content that stay go out through `escapeForNormalizeMarkdown`. `"empty"` when
 * the draft has no text, `"inexact"` when its brief or content cannot survive
 * normalization unchanged (a U+00A0).
 */
export function moveCreatePlan(source: {
  brief: string;
  title: string;
  content: string;
}): TaskMoveCreatePlan | "empty" | "inexact" {
  const filled = (text: string) => text.trim().length > 0;
  const stored = (text: string) => {
    const sent = escapeForNormalizeMarkdown(text);
    return normalizeMarkdown(sent) === text ? sent : null;
  };
  const brief = stored(source.brief);
  const content = stored(source.content);
  if (brief === null || content === null) return "inexact";
  const update: { title?: string; content?: string; brief?: string } = {};
  if (filled(source.title)) update.title = source.title;
  if (filled(source.content)) update.content = content;
  if (filled(source.brief)) {
    return { seedBrief: brief, update: Object.keys(update).length > 0 ? update : null };
  }
  update.brief = brief;
  if (filled(source.content)) return { seedBrief: content, update };
  if (filled(source.title)) return { seedBrief: source.title, update };
  return "empty";
}

/**
 * Drafts with a move in flight. Module state, so a sidebar that unmounts and
 * mounts again (the mobile drawer) still sees the move and offers no second one.
 */
const movingTaskIds = new Set<string>();

/** Claims `taskId` for one move; false when a move of it is already in flight. */
export function beginTaskMove(taskId: string): boolean {
  if (movingTaskIds.has(taskId)) return false;
  movingTaskIds.add(taskId);
  return true;
}

export function endTaskMove(taskId: string): void {
  movingTaskIds.delete(taskId);
}

export function isTaskMoving(taskId: string): boolean {
  return movingTaskIds.has(taskId);
}
