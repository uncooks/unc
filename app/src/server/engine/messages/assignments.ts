import type { TaskExecutionPolicy } from "@/server/db/json-types";

/** Reads only persisted execution policy and the assignment's own text sections. */
export function buildTaskAssignment(task: {
  executionPolicy: TaskExecutionPolicy;
  ref: string;
  brief: string;
  content: string;
  channelSection?: string;
  /** Generated from the persisted task/project Result policy at dispatch time. */
  resultContract?: string;
}): string {
  const isBriefOnly = !task.content && !!task.brief;

  // Completion behavior follows the persisted task execution policy.
  const isConversation = task.executionPolicy.retention === "conversation";
  const startsDirect = task.executionPolicy.startMode === "direct";
  const noPlanStep = "This task has no plan step, so do not call `submit_plan`.";
  const resultLines = task.resultContract ? ["## Result contract", task.resultContract] : [];
  const finishLines = isConversation
    ? []
    : [
        `When the work is done, call \`submit_result\` with the summary and every document proposal you want reviewed.`,
      ];

  const channelLines = task.channelSection ? [task.channelSection] : [];

  if (isBriefOnly) {
    const afterFill = startsDirect ? `3. ${noPlanStep}` : `3. Then proceed to planning as normal`;
    return [
      `Run \`read ${task.ref}\` to get your assignment.`,
      `## Instructions`,
      `This task was created from a brief description only. Before ${startsDirect ? "starting" : "planning"}:`,
      `1. Analyze the brief above`,
      `2. Call \`fill_task_details\` to set the task's title and content`,
      afterFill,
      ...finishLines,
      ...channelLines,
      ...resultLines,
    ].join("\n\n");
  }

  return [
    `Run \`read ${task.ref}\` to get your assignment.`,
    ...(startsDirect ? [noPlanStep] : []),
    ...finishLines,
    ...channelLines,
    ...resultLines,
  ].join("\n\n");
}

export function formatForkAssignment(input: {
  sourceWire: string;
  sourceWorktreePath: string | null;
  forkBranch: string;
  assignmentLine: string;
}): string {
  return [
    input.forkBranch
      ? `You have been forked from @${input.sourceWire} into a new worktree at ${input.forkBranch}.`
      : `You have been forked from @${input.sourceWire} into a separate workspace.`,
    `You retain the full prior conversation, but any absolute file paths you read earlier referred to ${input.sourceWorktreePath ?? "the source worktree"} — re-resolve paths against your own cwd.`,
    ...(input.forkBranch
      ? [
          `Forks branch from @${input.sourceWire}'s last committed HEAD — any uncommitted working-tree edits in the source were NOT carried over; re-create them if you need them.`,
        ]
      : []),
    input.assignmentLine,
  ].join(" ");
}
