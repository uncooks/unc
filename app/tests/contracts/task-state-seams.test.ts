import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  TASK_STATE_SEAM_REGISTRY,
  ROUTED_TERMINAL_STATUS_WRITERS,
} from "./fixtures/task-state-seam-inventory";

function source(relativePath: string): string {
  return readFileSync(new URL(`../../${relativePath}`, import.meta.url), "utf8");
}

describe("nonterminal task-state seams", () => {
  it.each(TASK_STATE_SEAM_REGISTRY)(
    "exports $symbols from $definition",
    ({ definition, symbols }) => {
      const contents = source(definition);
      for (const name of symbols) {
        expect(contents).toMatch(new RegExp(`export\\s+(?:async\\s+)?function\\s+${name}\\b`));
      }
    },
  );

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

  it("does not write task status in the nonterminal seams", () => {
    const expected = new Map<string, readonly string[]>([
      ["src/server/task-state/seams/first-start.ts", []],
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

  it("keeps task orchestration off the task status projection", () => {
    const orchestration = source("src/server/trpc/routers/task-orchestration.ts");

    expect(orchestration).not.toMatch(/task\.status\s*(?:===|!==)/);
  });
});

describe("terminal task-state seams", () => {
  it.each(ROUTED_TERMINAL_STATUS_WRITERS)(
    "routes named terminal writers in %s through the CAS seam",
    (file) => {
      expect(source(file)).toContain(
        file.endsWith("close-transition.ts") || file.endsWith("conversation-retention.ts")
          ? "runGuardedTerminalCommand("
          : "claimTaskCloseTransition(",
      );
    },
  );

  it("routes E2E setup through the task-state fixture preset", () => {
    expect(source("src/server/trpc/routers/e2e.ts")).toContain("setTaskStatePreset");
    expect(source("src/server/trpc/routers/e2e.ts")).toContain("installTaskStateFixturePreset");
  });
});
