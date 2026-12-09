import { and, eq, inArray } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import { agents, taskEffects, taskHandoffs, tasks } from "@/server/db/schema";
import { seedDevTaskHandoff } from "@/server/e2e/dev-task-handoff-seed";
import { admitHandoffReturn } from "@/server/engine/handoff-result";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { resolveTaskState } from "@/server/task-state/resolve";
import { scaffoldDevTaskHandoff } from "./dev-task";
import { installLegacyTaskStatusPreset } from "./task-state-preset";
import { updateTaskPolicy } from "./fixtures";

export async function closeHandoffFixtureTask(
  db: AppDb,
  taskId: string,
  status: "completed" | "cancelled" | "failed" = "completed",
) {
  const state = await resolveTaskState(db, taskId);
  if (!state) throw new Error("source state missing");
  await claimTaskCloseTransition(db, taskId, {
    ...(status === "failed"
      ? { status, cause: "runtime" as const }
      : { status, cause: "user" as const }),
    commandId: `handoff-test-close:${ulid()}`,
    ingress: "browser",
    expectedRevision: state.revision,
    eagerDevNotification: false,
  });
  const owners = await db.select().from(agents).where(eq(agents.taskId, taskId));
  for (const owner of owners) {
    const runtimeId = owner.runtimeId;
    const spawnIncarnationId = owner.turnIncarnationId;
    if (!runtimeId || !spawnIncarnationId) continue;
    await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId,
        agentId: owner.id,
        previousLifecycleEventId: owner.lastLifecycleEventId,
        dedupeKey: `handoff-test-exit:${ulid()}`,
        source: "runtime",
        payload: {
          type: "AgentLifecycleExited",
          agentId: owner.id,
          runtimeId,
          executionGeneration: owner.executionGeneration,
          spawnIncarnationId,
          exitCode: 0,
          signal: null,
          reason: "stopped",
        },
      }),
    );
  }
  await db
    .update(taskEffects)
    .set({ state: "succeeded", leaseToken: null, leaseExpiresAt: null })
    .where(
      and(
        eq(taskEffects.taskId, taskId),
        inArray(taskEffects.effectKind, ["runtime_stop", "worktree_cleanup"]),
      ),
    );
}

/** Finite source: no subscription TTL supplies authority for its return. */
export async function scaffoldHandoffReturn(db: AppDb) {
  const f = await scaffoldDevTaskHandoff(db);
  await updateTaskPolicy(db, f.source.taskId, {
    kind: "regular",
    deliveryCode: "not_required",
    resultRequirement: "optional",
  });
  await db
    .update(agents)
    .set({ runtimeId: f.runtimeId, agentConfig: { type: "claude", model: "sonnet" } })
    .where(eq(agents.id, f.source.coordinator.id));
  await db.update(tasks).set({ runtimeId: f.runtimeId }).where(eq(tasks.id, f.source.taskId));
  const target = await seedDevTaskHandoff(db, f.session, {
    target_project_id: f.target.projectId,
    workflow_id: f.target.workflowId,
    idempotency_key: "return-1",
    title: "Build the feature",
    brief: "Implementation brief",
  });
  await installLegacyTaskStatusPreset(db, target.taskId, "running");
  await closeHandoffFixtureTask(db, target.taskId);
  await db.transaction((tx) => admitHandoffReturn(tx, target.taskId));
  const [handoff] = await db
    .select()
    .from(taskHandoffs)
    .where(eq(taskHandoffs.targetTaskId, target.taskId));
  if (!handoff) throw new Error("handoff missing");
  return { ...f, handoff, devTask: target };
}
