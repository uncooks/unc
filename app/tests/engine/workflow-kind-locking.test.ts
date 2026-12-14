import { workflowDeleteBlockedMessage } from "@/server/engine/workflow-kind";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

function source(relativePath: string): string {
  return readFileSync(new URL(`../../${relativePath}`, import.meta.url), "utf8");
}

/**
 * PGlite serializes transactions on one connection, so Promise.all cannot
 * reproduce PostgreSQL's read-old-flags/insert-after-flip interleaving. Pin the
 * actual production protocol declaratively instead: every dependency writer
 * must take a shared workflow-row lock in its insert/update transaction, while
 * every identity writer must take the conflicting update lock before probing
 * blockers. This test fails deterministically if either side drops its lock.
 */
describe("workflow kind row-lock protocol", () => {
  it("uses the lock mode supplied by the shared helper", () => {
    expect(source("src/server/engine/workflow-kind.ts")).toMatch(/\.limit\(1\)\s*\.for\(mode\)/);
  });

  it.each([
    // create, update, and the kind toggle's explicit-workflow and default-candidate paths.
    ["UI task writers and kind toggle", "src/server/trpc/routers/task.ts", 4],
    ["task reassignment and goal policy", "src/server/trpc/routers/task-orchestration.ts", 2],
    ["manager creation", "src/server/mcp/tools/manager.ts", 1],
    ["coordinator creation", "src/server/mcp/tools/coordinator.ts", 1],
    ["Inbox loop materialization", "src/server/integrations/routing/materialize.ts", 1],
    ["handoff record seeding", "src/server/e2e/dev-task-handoff-seed.ts", 1],
    ["goal-child creation", "src/server/engine/goal-tools.ts", 1],
    // collabChildPolicyRefusal: collab child-policy keys and per-child effort.
    ["collab child policy writes", "src/server/engine/goal-child-workflows.ts", 1],
    // grantProject's binding insert, editProjectBinding, updateIntegrationSettings.
    ["Slack binding creation and default updates", "src/server/trpc/routers/directory.ts", 3],
  ])("%s takes shared locks for every identity-sensitive write", (_name, path, count) => {
    const matches = source(path).match(/lockWorkflowForKind\([\s\S]*?,\s*"share",?\s*\)/g) ?? [];
    expect(matches).toHaveLength(count);
  });

  it("keeps API credentials independent from workflow-kind blockers and retains loop dependencies", () => {
    const contents = source("src/server/engine/workflow-kind.ts");
    expect(contents).not.toContain("projectApiKeys");
    expect(contents).not.toContain("apiKeyCount");
    expect(contents).toContain("projectLoopRevisions.workflowKind");
    expect(contents).toContain("integrationInboxDeliveries.selectedRevisionId");
    expect(contents).toContain("integrationInboxDeliveries.candidates");
  });

  it.each([
    ["tRPC workflow update", "src/server/trpc/routers/workflow.ts"],
    ["manager workflow update", "src/server/mcp/tools/manager.ts"],
    ["project-transfer workflow update", "src/server/trpc/routers/project-transfer.ts"],
  ])("%s locks before probing transition blockers", (_name, path) => {
    const contents = source(path);
    const lockAt = contents.indexOf("lockWorkflowForKind(tx,");
    const updateModeAt = contents.indexOf('"update"', lockAt);
    const blockersAt = contents.indexOf("workflowKindChangeBlockers(", updateModeAt);
    expect(lockAt).toBeGreaterThan(-1);
    expect(updateModeAt).toBeGreaterThan(lockAt);
    expect(blockersAt).toBeGreaterThan(updateModeAt);
  });
});

describe("workflow archive dependencies", () => {
  it.each([
    [0, 0, null],
    [
      1,
      0,
      "Workflow is referenced by 1 current loop heads. Clear these loop references and settle queued deliveries before archiving the workflow.",
    ],
    [
      0,
      2,
      "Workflow is referenced by 2 queued integration deliveries. Clear these loop references and settle queued deliveries before archiving the workflow.",
    ],
    [
      1,
      2,
      "Workflow is referenced by 1 current loop heads and 2 queued integration deliveries. Clear these loop references and settle queued deliveries before archiving the workflow.",
    ],
  ] as const)(
    "names current heads=%s and queued deliveries=%s",
    (currentLoopCount, queuedDeliveryCount, message) => {
      expect(workflowDeleteBlockedMessage({ currentLoopCount, queuedDeliveryCount })).toBe(message);
    },
  );
});
