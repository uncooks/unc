import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import type { AgentLifecycleEventPayload } from "@/lib/lifecycle-events";
import { expect } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { tasks, agents, taskEffects } from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
export async function parkOrdinary(
  db: AppDb,
  taskId: string,
  id: number,
  runtimeId: string,
  branch: string,
  bucket: string,
  snapshot: typeof agents.$inferSelect.executionRepo,
  mode: string,
  tip = "e".repeat(40),
) {
  const incarnation = crypto.randomUUID();
  const identity = {
    agentId: id,
    runtimeId,
    executionGeneration: 0,
    spawnIncarnationId: incarnation,
  };
  async function fact(payload: AgentLifecycleEventPayload) {
    const [row] = await db.select().from(agents).where(eq(agents.id, id));
    if (!row) throw new Error("Missing execution");
    await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId,
        agentId: id,
        source: payload.type === "AgentLifecycleSpawnRequested" ? "system" : "runtime",
        previousLifecycleEventId: row.lastLifecycleEventId,
        dedupeKey: ulid(),
        payload,
      }),
    );
  }
  await fact({ type: "AgentLifecycleSpawnRequested", ...identity });
  await fact({ type: "AgentLifecycleSpawned", ...identity, pid: 4400 + id, turnEpoch: 0 });
  await db
    .update(agents)
    .set({
      branchName: branch,
      executionRepo: snapshot,
      executionProjectId: snapshot?.projectId,
      worktreePath: bucket + id,
    })
    .where(eq(agents.id, id));
  const notice = {
    type: "CommitDetected",
    ...identity,
    branch,
    message: "merge",
    changedFileCount: 2,
    sha: "a".repeat(40),
  } as const;
  await fact({ ...notice, sha: tip });
  await fact(notice);
  const observed = {
    type: "WorktreeChanged",
    ...identity,
    assignedBranch: branch,
    dirty: true,
    uncommittedOnly: true,
    changedFileCount: 1,
  } as const;
  if (mode !== "notices") await fact({ ...observed, assignedBranchHead: tip });
  if (mode === "unresolved") await fact(observed);
  if (mode === "trailing") await fact(notice);
  await fact({
    ...observed,
    spawnIncarnationId: crypto.randomUUID(),
    assignedBranchHead: "c".repeat(40),
  });
  await fact({
    ...observed,
    streamObsoleteReason: "sequence_superseded",
    assignedBranchHead: "d".repeat(40),
  });
  if (mode === "wake") {
    const { applyDormancyPark } = await import("@/server/task-state/seams/dormancy");
    const now = new Date();
    await db.update(tasks).set({ dormancyStartedAt: now }).where(eq(tasks.id, taskId));
    const owners = await db.select().from(agents).where(eq(agents.taskId, taskId));
    expect(await applyDormancyPark(db, { taskId, anchor: now, now, agents: owners })).toMatchObject(
      { parked: true },
    );
  }
  await fact({
    type: "AgentLifecycleExited",
    ...identity,
    exitCode: 0,
    signal: null,
    reason: "stopped",
  });
  return incarnation;
}

export async function queuedWake(db: AppDb, taskId: string, id: number) {
  const { wakeConversationalTaskInTransaction, recoverDormantConversationWake } =
    await import("@/server/engine/dormancy-wake");
  const wake = await db.transaction((tx) =>
    wakeConversationalTaskInTransaction(tx, taskId, new Date(), {
      commandId: "manual-start:" + ulid(),
    }),
  );
  if (!wake.attemptId) throw new Error("Missing repair");
  const [repair] = await db
    .select({ key: sql<string>`${taskEffects.payload}->>'repairKey'` })
    .from(taskEffects)
    .where(eq(taskEffects.id, wake.attemptId));
  if (!repair) throw new Error("Missing repair key");
  expect(
    await recoverDormantConversationWake(db, { taskId, targetAgentId: id, repairKey: repair.key }),
  ).toBe("recovered");
  const [child] = await db
    .select()
    .from(taskEffects)
    .where(and(eq(taskEffects.taskId, taskId), eq(taskEffects.effectKind, "runtime_wake")));
  if (!child) throw new Error("No wake child");
  const [parent] = await db.select().from(taskEffects).where(eq(taskEffects.id, wake.attemptId));
  expect(parent).toMatchObject({
    state: "pending",
    result: { childEffectId: child.id, executionGeneration: 1 },
  });
  return { child, parent };
}
