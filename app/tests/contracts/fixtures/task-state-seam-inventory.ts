interface TaskStateSeamRegistryEntry {
  definition: string;
  symbols: readonly string[];
}

export const TASK_STATE_SEAM_REGISTRY = [
  {
    definition: "src/server/task-state/seams/first-start.ts",
    symbols: ["executeCanonicalFirstStart"],
  },
  {
    definition: "src/server/task-state/seams/plan-validation-gate.ts",
    symbols: ["hasSingleValidator", "planGateDecision"],
  },
  { definition: "src/server/task-state/seams/dormancy.ts", symbols: ["applyDormancyPark"] },
  {
    definition: "src/server/engine/dormancy.ts",
    symbols: ["evaluateDormancyForTask", "runDormancySweepForTask"],
  },
  {
    definition: "src/server/engine/plan.ts",
    symbols: ["recordPlanApproval", "releaseApprovedPlan"],
  },
] as const satisfies readonly TaskStateSeamRegistryEntry[];

export const ROUTED_TERMINAL_STATUS_WRITERS = [
  "src/server/engine/close-transition.ts",
  "src/server/engine/goal-tools.ts",
  "src/server/engine/retention/conversation-retention.ts",
  "src/server/engine/goal-terminal-cascade.ts",
] as const;
