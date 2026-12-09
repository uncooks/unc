import type { TaskDetailQueryPath } from "@/lib/client-cache/policy";

/** The detail slices the task page reads, shared by the views that mount them
 *  and by background warm-up, which fetches the same set ahead of a visit. */

export type TaskHeavySliceName =
  | "plans"
  | "todos"
  | "results"
  | "artifacts"
  | "agents"
  | "validation"
  | "taskMeta"
  | "runtime"
  | "goal"
  | "documents"
  | "uncover"
  | "projectSetup"
  | "children";

export const TASK_HEAVY_SLICE_PATHS = {
  plans: "task.planSlice",
  todos: "task.todoSlice",
  results: "task.resultSlice",
  artifacts: "task.artifactSlice",
  agents: "task.agentSlice",
  validation: "task.validationSlice",
  taskMeta: "task.taskMetaSlice",
  runtime: "task.runtimeSlice",
  goal: "task.goalSlice",
  documents: "task.documentsSlice",
  uncover: "task.uncoverSlice",
  projectSetup: "task.projectSetupSlice",
  children: "task.childrenSlice",
} as const satisfies Record<TaskHeavySliceName, TaskDetailQueryPath>;

/** Slices `TaskChatView` reads. */
export const CHAT_HEAVY_SLICES = [
  "plans",
  "todos",
  "results",
  "artifacts",
  "agents",
  "validation",
  "taskMeta",
  "projectSetup",
  "runtime",
] as const satisfies readonly TaskHeavySliceName[];

/** Slices the right sidebar reads on a task page. */
export const SIDEBAR_HEAVY_SLICES = [
  "plans",
  "todos",
  "results",
  "artifacts",
  "agents",
  "validation",
  "taskMeta",
  "runtime",
  "goal",
  "documents",
  "uncover",
  "projectSetup",
] as const satisfies readonly TaskHeavySliceName[];

/** Goal and collab tasks own a Children section; other kinds read no children. */
export function taskHasChildrenSlice(kind: string | null | undefined): boolean {
  return kind === "goal" || kind === "collab";
}

/** Sidebar slices for a task with a Children section. */
export const SIDEBAR_PARENT_HEAVY_SLICES = [
  ...SIDEBAR_HEAVY_SLICES,
  "children",
] as const satisfies readonly TaskHeavySliceName[];

/** Every detail query a task page mounts: snapshot, actions, and the chat and
 *  sidebar slices. */
export function taskPageDetailPaths(withChildren: boolean): TaskDetailQueryPath[] {
  const names = new Set<TaskHeavySliceName>([
    ...CHAT_HEAVY_SLICES,
    ...(withChildren ? SIDEBAR_PARENT_HEAVY_SLICES : SIDEBAR_HEAVY_SLICES),
  ]);
  return ["task.snapshot", "task.actions", ...[...names].map((n) => TASK_HEAVY_SLICE_PATHS[n])];
}
