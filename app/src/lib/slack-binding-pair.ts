export type SlackBindingPairCheck =
  | { ok: true }
  | {
      ok: false;
      field: "runtime" | "workflow" | "pair";
      reason: string;
      message: string;
    };

/** Explain an advisory or locked Slack routing refusal. */
export function bindRejectionMessage(reason: string): string {
  const modelsPrefix = "models_unavailable: ";
  if (reason.startsWith(modelsPrefix)) {
    return `This runtime lacks models the workflow's roles need: ${reason.slice(modelsPrefix.length)}. Fix the runtime's available models, or choose a different workflow.`;
  }
  switch (reason) {
    case "no_runtime_bound":
      return "Choose a runtime for this binding.";
    case "runtime_ineligible":
      return "Only the assignee can start tasks on a Dedicated runtime. Choose a Shared runtime for any member.";
    case "models_unavailable":
      return "This runtime lacks models the workflow's roles need. Fix the runtime's available models, or choose a different workflow.";
    case "workflow_not_in_project":
      return "That workflow does not belong to this project, is a goal workflow, or was deleted.";
    default:
      return reason;
  }
}
