/**
 * Machine-checkable task-state conversion seam registry. This is descriptive
 * routing inventory, not a dispatcher or barrel: production code imports each
 * seam from its exact module, and specialized side-effect chains remain in
 * their owning modules until their scheduled conversion waves.
 */
export const TASK_STATE_SEAM_MODULES = [
  "first-start",
  "plan-validation-gate",
  "dormancy",
  "close-transition",
  "runtime-reconciliation",
  "auto-resume",
  "goals-collab",
] as const;

export interface TaskStateSeamRegistryEntry {
  module: string;
  symbols: readonly string[];
  definition: string;
  productionCallSites: readonly string[];
  wave: 2 | 3 | 4;
}

/** Canonical answer for seam definitions, production routing and conversion wave. */
export const TASK_STATE_SEAM_REGISTRY = [
  {
    module: "first-start",
    symbols: ["executeCanonicalFirstStart", "commitEstablishedManagerFirstStart"],
    definition: "src/server/task-state/seams/first-start.ts",
    productionCallSites: [
      "src/server/engine/scheduled-dispatch.ts",
      "src/server/trpc/routers/task-orchestration.ts",
    ],
    wave: 2,
  },
  {
    module: "plan-orchestration",
    symbols: ["recordPlanApproval", "releaseApprovedPlan"],
    definition: "src/server/engine/plan.ts",
    productionCallSites: [
      "src/server/trpc/routers/task-orchestration.ts",
      "src/server/engine/auto-validation.ts",
      "src/server/engine/validation.ts",
      "src/server/scheduler/runner.ts",
      "src/server/trpc/routers/e2e.ts",
    ],
    wave: 2,
  },
  {
    module: "plan-validation-gate",
    symbols: ["hasSingleValidator", "planGateDecision"],
    definition: "src/server/task-state/seams/plan-validation-gate.ts",
    productionCallSites: ["src/server/engine/auto-validation.ts", "src/server/engine/plan.ts"],
    wave: 2,
  },
  {
    module: "dormancy",
    symbols: ["applyDormancyPark"],
    definition: "src/server/task-state/seams/dormancy.ts",
    productionCallSites: ["src/server/engine/dormancy.ts"],
    wave: 3,
  },
  {
    module: "dormancy-orchestration",
    symbols: ["evaluateDormancyForTask", "runDormancySweepForTask"],
    definition: "src/server/engine/dormancy.ts",
    productionCallSites: ["src/server/engine/dormancy.ts", "src/server/trpc/routers/e2e.ts"],
    wave: 3,
  },
  {
    module: "close-transition",
    symbols: ["claimTaskCloseTransition"],
    definition: "src/server/engine/close-transition.ts",
    productionCallSites: [
      "src/server/engine/close-transition.ts",
      "src/server/engine/goal-tools.ts",
      "src/server/engine/retention/conversation-retention.ts",
      "src/server/engine/goal-terminal-cascade.ts",
    ],
    wave: 3,
  },
  {
    module: "runtime-reconciliation",
    symbols: ["reconcileActiveAgents"],
    definition: "src/server/task-state/seams/runtime-reconciliation.ts",
    productionCallSites: ["src/server/runtime/signals.ts"],
    wave: 2,
  },
  {
    module: "auto-resume",
    symbols: ["ResumeInterruptedAgentsInput", "RuntimeSnapshotAgentFact"],
    definition: "src/server/task-state/seams/auto-resume.ts",
    productionCallSites: ["src/server/engine/lifecycle.ts"],
    wave: 2,
  },
  {
    module: "goals-collab",
    symbols: ["mcpCreateGoalChild", "cascadeGoalTerminalForTask"],
    definition: "src/server/task-state/seams/goals-collab.ts",
    productionCallSites: [
      "src/server/engine/goal-tools.ts",
      "src/server/engine/goal-terminal-cascade.ts",
    ],
    wave: 3,
  },
] as const satisfies readonly TaskStateSeamRegistryEntry[];

/**
 * Wave-3 assessment writer audit. Every in-scope nonterminal lifecycle write
 * names its canonical command boundary; terminal compatibility reopens are
 * deliberately listed separately below rather than hidden as exclusions.
 */
export const ASSESSMENT_WRITER_AUDIT = [
  ["code validation report", "engine/validation.ts", "complete_code_validation"],
  ["deliverable reject/input", "engine/review.ts", "resume_from_assess"],
  ["goalie return to work", "engine/goal-tools.ts", "resume_from_assess"],
  ["conversation dormancy", "task-state/seams/dormancy.ts", "park_dormant"],
  ["conversation wake", "engine/dormancy-wake.ts", "resume_from_assess"],
  ["review-ready notification", "engine/review-notify.ts", "recompute_projections + web_push"],
] as const;

export const ROUTED_TERMINAL_STATUS_WRITERS = [
  ["src/server/engine/close-transition.ts", "claimTaskCloseTransition", "not_terminal"],
  ["src/server/engine/goal-tools.ts", "mcpCancelGoalChild", "equals"],
  ["src/server/engine/goal-tools.ts", "mcpAcceptResult", "unguarded-caller-gated"],
  [
    "src/server/engine/retention/conversation-retention.ts",
    "runConversationRetention",
    "equals_dormant_released",
  ],
  ["src/server/engine/goal-terminal-cascade.ts", "cascadeGoalTerminal", "not_terminal"],
] as const;

/** No direct legacy terminal writer remains after the Wave-4 seam deletion. */
export const UNROUTED_TERMINAL_STATUS_WRITERS = [] as const;

export const TERMINAL_STATUS_CALLERS = [
  {
    file: "src/server/engine/task-cancel.ts",
    symbol: "cancelCreatedTask",
    calls: "claimTaskCloseTransition",
    reason: "caller of the canonical terminal transition",
  },
] as const;
