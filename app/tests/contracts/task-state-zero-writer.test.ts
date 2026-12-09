import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../../");

async function source(relativePath: string): Promise<string> {
  return fs.readFile(path.join(ROOT, relativePath), "utf8");
}

describe("final task-state authority contract", () => {
  it("removes every Wave 5 compatibility seam", async () => {
    const index = await source("src/server/task-state/seams/index.ts");
    const ownerMutations = await source("src/server/task-state/owner-mutations.ts");
    const planCycle = await source("src/server/task-state/plan-cycle.ts");

    expect(index).not.toContain("LEGACY_TASK_STATUS_COMPATIBILITY_INVENTORY");
    expect(index).not.toContain("DEFERRED_CLOSED_STATE_REOPEN_BYPASSES");
    expect(ownerMutations).not.toContain("taskStatusEnum");
    const taskChangesSchema = ownerMutations.slice(
      ownerMutations.indexOf("const taskChangesSchema"),
      ownerMutations.indexOf("const planChangesSchema"),
    );
    expect(taskChangesSchema).toContain("const taskChangesSchema = nonEmptyChanges({");
    expect(taskChangesSchema).toContain("dormantReleasedAt:");
    expect(taskChangesSchema).not.toMatch(/\b(status|finishedAt):/);
    await expect(source("src/server/task-state/kernel.ts")).rejects.toThrow();
    expect(planCycle).not.toContain("tasks.status");
    await expect(source("src/server/task-state/scheduler-claims.ts")).rejects.toThrow();
  });

  it("does not ship maintenance commands that need retired task columns", async () => {
    const packageJson = await source("package.json");
    expect(packageJson).not.toContain('"db:backfill-task-state":');
    expect(packageJson).not.toContain("db:validate-task-state");
    expect(packageJson).not.toContain("db:plan-task-state-reconstruct");
    expect(packageJson).not.toContain("db:reconstruct-task-state");
    await expect(source("src/server/task-state/offline-backfill.ts")).rejects.toThrow();
    await expect(source("scripts/task-state-backfill.ts")).rejects.toThrow();
    await expect(source("scripts/task-state-reconstruct.ts")).rejects.toThrow();
  });

  it("initializes new tasks through the canonical creation protocol", async () => {
    const create = await source("src/server/task-state/create.ts");
    expect(create).toContain("taskStates");
    expect(create).toMatch(/await tx\s*\.insert\(events\)\s*\.values/);
    expect(create).toContain("await tx.insert(taskStates).values");
    expect(create).not.toContain("taskTransitions");
    expect(create).not.toContain("task.status");
    expect(create).not.toContain("task.finishedAt");
  });

  it("keeps downstream terminal notifications as projections", async () => {
    const schema = await source("src/server/db/schema.ts");
    expect(schema).toContain("terminalStatus");
    expect(schema).toContain("task_handoffs");
  });
});
