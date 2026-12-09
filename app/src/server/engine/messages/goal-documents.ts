export function formatGoalDocumentPublicationAttribution(input: {
  rationale: string;
  creatorWireName: string;
  sourceTaskNumber: number | null;
  sourceTaskTitle: string | null;
}): string {
  const source =
    input.sourceTaskNumber === null
      ? "unavailable task"
      : `#${String(input.sourceTaskNumber)} ${input.sourceTaskTitle ?? ""}`;
  return `${input.rationale}\n\nProposal author: ${input.creatorWireName}; source task: ${source}.`;
}

const refusal = {
  coordinator: "Goal document publication coordinator is unavailable",
  invalidManifest: "Goal document publication manifest is invalid",
  changedManifest: "Goal document publication manifest changed; retry acceptance",
  changedActor: "Goal document publication actor changed",
  member: "Goal document publication accepting member is no longer authorized",
  decision: "Goal document publication accepting decision is unavailable",
  selection: "Goal document publication selection changed",
  actor: "Goal document publication actor is unavailable",
  base: "Goal document proposal is not based on the frozen head",
  lease: "Goal document publication requires its leased effect",
  ambiguous:
    "Goal document publication outcome is ambiguous; reconcile its receipt before retrying",
  drift: "Goal document publication base changed; the goal requires document repair",
} as const;

export function formatGoalDocumentPublicationRefusal(reason: keyof typeof refusal): string {
  return refusal[reason];
}

export function formatGoalDocumentPublicationRepair(input: {
  currentRevisionRef: string;
  headProposalRef: string;
}): string {
  return `Goal document publication needs repair. The current global revision is ${input.currentRevisionRef}; the staged goal tip is ${input.headProposalRef}. Run \`doc get ${input.currentRevisionRef}\` using that EXACT revision ref (a bare document read returns the private goal tip), read the staged tip, merge its changes into the current global revision, then run \`doc update ${input.currentRevisionRef}\` with the merged content, call \`set_task_progress(100)\` to return the goal to assessment, and resubmit the goal Result with the new proposal. Accepted child Results and staged provenance remain unchanged.`;
}
