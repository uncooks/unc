import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
function source(relativePath: string): string {
  return readFileSync(new URL(`../../${relativePath}`, import.meta.url), "utf8");
}

const exportsByFile = {
  "src/server/task-state/seams/first-start.ts": ["executeCanonicalFirstStart"],
  "src/server/task-state/seams/plan-validation-gate.ts": ["hasSingleValidator", "planGateDecision"],
  "src/server/task-state/seams/dormancy.ts": ["applyDormancyPark"],
  "src/server/engine/dormancy.ts": ["evaluateDormancyForTask", "runDormancySweepForTask"],
  "src/server/engine/plan.ts": ["recordPlanApproval", "releaseApprovedPlan"],
} as const;

describe("nonterminal task-state seams", () => {
  it.each(Object.entries(exportsByFile))("exports every indexed seam from %s", (path, names) => {
    const contents = source(path);
    const index = source("src/server/task-state/seams/index.ts");
    expect(index).toContain(`definition: "${path}"`);
    for (const name of names) {
      expect(contents).toMatch(new RegExp(`export\\s+(?:async\\s+)?function\\s+${name}\\b`));
      expect(index).toContain(`"${name}"`);
    }
  });

  it.each([
    ["src/server/engine/scheduled-dispatch.ts", "executeCanonicalFirstStart"],
    ["src/server/trpc/routers/task-orchestration.ts", "approvePlanAndRelease"],
    ["src/server/engine/plan.ts", "releaseApprovedPlan"],
    ["src/server/engine/auto-validation.ts", "decidePlanGate"],
    ["src/server/engine/plan.ts", "planGateDecision"],
    ["src/server/engine/dormancy.ts", "applyDormancyPark"],
    ["src/server/engine/dormancy.ts", "evaluateDormancyForTask"],
    ["src/server/engine/dormancy.ts", "runDormancySweepForTask"],
    ["src/server/trpc/routers/e2e.ts", "runDormancySweepForTask"],
  ] as const)("routes %s through %s", (path, seam) => {
    expect(source(path)).toMatch(new RegExp(`\\b${seam}\\s*\\(`));
  });

  it("retains an inert compatibility handler without producing webhook CI decisions", () => {
    expect(source("src/server/integrations/forge/artifact-state.ts")).not.toContain(
      'kind: "webhook_ci_completion"',
    );
    const routing = source("src/server/task-state/effects/routing.ts");
    expect(routing).toMatch(
      /webhook_ci_completion:[\s\S]*handleWebhookCiCompletion\(context.db, effect\)/,
    );
    expect(source("src/server/task-state/effects/webhook-followups.ts")).toContain(
      "export function handleWebhookCiCompletion(",
    );
  });

  it("keeps channel status snapshots inside the canonical first-start transaction", () => {
    const firstStart = source("src/server/task-state/seams/first-start.ts");
    expect(firstStart).toContain("executeCanonicalFirstStart");
    expect(firstStart).not.toContain("armChannelLifecycleNotice");
    expect(firstStart).toContain("await armHandoffStarted(ownerTx, task.id)");
    // The channel status flush settles once per task in the same commit (`owner-settlement.ts`).
    expect(firstStart).toContain("await markChannelStatusDirty(tx, task.id)");
    expect(firstStart).not.toContain("progressNotificationId");
    expect(firstStart).not.toContain("projectArmedDevTaskProgress");
    expect(firstStart).toContain("appendAndProjectTaskLifecycle");
    expect(firstStart).not.toContain("taskTransitions");
  });

  it("contains only the legacy task-status writes moved into the new seam modules", () => {
    const expected = new Map<string, readonly string[]>([
      ["src/server/task-state/seams/first-start.ts", []],
      ["src/server/task-state/seams/validation-completion-gate.ts", []],
      ["src/server/task-state/seams/plan-validation-gate.ts", []],
      ["src/server/task-state/seams/dormancy.ts", []],
    ]);
    for (const [path, statuses] of expected) {
      const writes = [
        ...source(path).matchAll(/\.update\(tasks\)\s*\.set\(\{[\s\n]*status:\s*([^,}\n]+)/g),
      ].map((match) => match[1]?.trim());
      expect(writes, path).toEqual(statuses);
    }
  });

  it("keeps lifecycle gates off the task status projection", () => {
    const validation = source("src/server/task-state/seams/validation-completion-gate.ts");
    const orchestration = source("src/server/trpc/routers/task-orchestration.ts");

    expect(validation).not.toContain("tasks.status");
    expect(validation).not.toMatch(/task\.status\s*(?:===|!==)/);
    expect(orchestration).not.toMatch(/task\.status\s*(?:===|!==)/);
  });
});

const terminalSeamModules = [
  "close-transition",
  "runtime-reconciliation",
  "auto-resume",
  "goals-collab",
] as const;

const routedWriterFiles = [
  "src/server/engine/close-transition.ts",
  "src/server/engine/goal-tools.ts",
  "src/server/engine/retention/conversation-retention.ts",
  "src/server/engine/goal-terminal-cascade.ts",
] as const;

describe("task-state conversion seam index", () => {
  it.each(terminalSeamModules)("registers the %s seam without barrel re-exports", (moduleName) => {
    const index = source("src/server/task-state/seams/index.ts");
    expect(index).toContain(`"${moduleName}"`);
    expect(index).not.toContain(`export * from "./${moduleName}"`);
    expect(index).not.toMatch(/export\s+\*\s+from/);
  });

  it.each(routedWriterFiles)("routes named terminal writers in %s through the CAS seam", (file) => {
    expect(source(file)).toContain(
      file.endsWith("close-transition.ts") || file.endsWith("conversation-retention.ts")
        ? "runGuardedTerminalCommand("
        : "claimTaskCloseTransition(",
    );
    expect(source("src/server/task-state/seams/index.ts")).toContain(`"${file}"`);
  });

  it("records no preserved terminal defects or direct E2E status exception", () => {
    const index = source("src/server/task-state/seams/index.ts");
    expect(index).not.toContain('"finalizeGoalDrop", "unguarded-task_356"');
    expect(index).not.toContain('"cancelApiTask", "unguarded-task_356"');
    expect(index).not.toContain('symbol: "setTaskStatus"');
    expect(index).not.toContain("E2E_DB-gated unconstrained test writer");
    expect(source("src/server/trpc/routers/e2e.ts")).toContain("setTaskStatePreset");
    expect(source("src/server/trpc/routers/e2e.ts")).toContain("installTaskStateFixturePreset");
  });

  it("removes the Wave 5 compatibility inventory", () => {
    const index = source("src/server/task-state/seams/index.ts");
    expect(index).not.toContain("LEGACY_TASK_STATUS_COMPATIBILITY_INVENTORY");
    expect(index).not.toContain("DEFERRED_CLOSED_STATE_REOPEN_BYPASSES");
    expect(index).toContain("UNROUTED_TERMINAL_STATUS_WRITERS");
    expect(index).not.toContain("removeInWave: 5");
    expect(index).not.toContain('file: "src/server/task-state/shadow-compat.ts"');
    expect(index).not.toContain('file: "src/server/engine/agent-execution-repo.ts"');
    expect(index).not.toContain('symbol: "invalidateAgentExecutionTargets"');
    expect(index).not.toContain('"reopenCompletedTaskForAgent"');
    expect(index).not.toContain('"resumeTaskFromFailed"');
  });

  it("records cancelCreatedTask as a caller rather than an independent writer", () => {
    const index = source("src/server/task-state/seams/index.ts");
    expect(index).toContain('file: "src/server/engine/task-cancel.ts"');
    expect(index).toContain('calls: "claimTaskCloseTransition"');
  });
});
