import {
  OwnerContext,
  lockAgentOwnersBatch,
  lockTaskOwnersBatch,
} from "@/server/task-state/owner-context";
import { lockNormalTaskCreation } from "@/server/db/normal-work-authority";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  forkSpawnAttempts,
  taskAgentResumeOwners,
  taskAgentPauseScopes,
  taskEffects,
  tasks,
  validations,
} from "@/server/db/schema";
import { lockRuntimeCapacityId } from "@/server/task-state/runtime-capacity";
import { readTaskPauseApplicabilityTaskIdsBatch } from "@/server/task-state/pause-policy";
import type { Tx } from "@/server/task-state/tx";
import { isRootCollabTask, lockRootCollabTaskRows } from "@/server/task-state/task-batch-locks";
import { acquireGoalChildEntries } from "./goal-child-entry";
import { readLifecycleOwnerIdsBatch } from "./task-owner-state";
import { goalOwnedDescendantsSql } from "./goal-ownership";

export class PauseOwnersChanged extends Error {}
const unique = <T extends string | number>(ids: readonly T[]) => [...new Set(ids)].sort();

/** Discovery is advisory: every set is re-read after the complete owner prefix. */
export async function discoverPauseOwners(db: AppDb | Tx, taskId: string) {
  const [root] = await db.select().from(tasks).where(eq(tasks.id, taskId));
  if (!root) throw new Error("Task not found.");
  const selectedIds =
    root.kind === "goal"
      ? [
          taskId,
          ...(
            await db.execute<{ id: string }>(
              sql`${goalOwnedDescendantsSql(root.projectId, taskId)} SELECT DISTINCT d.id FROM descendants d JOIN task_states s ON s.task_id=d.id WHERE s.phase<>'closed'`,
            )
          ).rows.map((r) => r.id),
        ]
      : [taskId];
  const selected = await db
    .select()
    .from(tasks)
    .where(inArray(tasks.id, unique(selectedIds)));
  const passes = await db
    .select()
    .from(validations)
    .where(
      and(
        inArray(validations.taskId, selectedIds),
        inArray(validations.status, ["queued", "running"]),
      ),
    );
  const forks = await db
    .select()
    .from(forkSpawnAttempts)
    .where(
      and(
        inArray(forkSpawnAttempts.taskId, selectedIds),
        inArray(forkSpawnAttempts.state, [
          "waiting_slot",
          "dispatching",
          "reissue_pending",
          "captured",
        ]),
      ),
    );
  const scopedOwners = await db
    .select({ agentId: taskAgentResumeOwners.agentId })
    .from(taskAgentPauseScopes)
    .innerJoin(
      taskAgentResumeOwners,
      eq(taskAgentResumeOwners.id, taskAgentPauseScopes.resumeOwnerId),
    )
    .where(inArray(taskAgentPauseScopes.taskId, selectedIds));
  const candidateAgents = await db
    .select()
    .from(agents)
    .where(
      or(
        inArray(agents.taskId, selectedIds),
        inArray(
          agents.id,
          unique([
            ...passes.flatMap((v) => (v.validatorAgentId === null ? [] : [v.validatorAgentId])),
            ...forks.map((f) => f.sourceAgentId),
            ...scopedOwners.map((o) => o.agentId),
          ]),
        ),
      ),
    );
  const inputSources =
    candidateAgents.length === 0
      ? []
      : await db
          .selectDistinct({ taskId: taskEffects.taskId })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.effectKind, "runtime_input"),
              inArray(
                taskEffects.agentId,
                candidateAgents.map((a) => String(a.id)),
              ),
              inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
            ),
          );
  const applicable = await readTaskPauseApplicabilityTaskIdsBatch(
    db,
    [taskId, ...candidateAgents.map((a) => a.taskId), ...inputSources.map((s) => s.taskId)],
    candidateAgents.map((a) => a.id),
  );
  const ownerTasks = unique([
    ...selectedIds,
    ...candidateAgents.map((a) => a.taskId),
    ...inputSources.map((s) => s.taskId),
    ...applicable,
  ]);
  const taskRows = await db.select().from(tasks).where(inArray(tasks.id, ownerTasks));
  const goalIds = taskRows.filter((t) => t.kind === "goal").map((t) => t.id);
  const parentGoalies = goalIds.length
    ? await db
        .select()
        .from(agents)
        .where(and(inArray(agents.taskId, goalIds), eq(agents.wireName, "coordinator")))
    : [];
  const remembered =
    candidateAgents.length === 0
      ? []
      : await db
          .select()
          .from(taskAgentResumeOwners)
          .where(
            inArray(
              taskAgentResumeOwners.agentId,
              candidateAgents.map((a) => a.id),
            ),
          );
  const runtimeIds = unique([
    ...candidateAgents.flatMap((a) => a.runtimeId ?? []),
    ...parentGoalies.flatMap((a) => a.runtimeId ?? []),
    ...remembered.map((o) => o.runtimeId),
    ...taskRows.flatMap((t) => t.runtimeId ?? []),
    ...forks.map((f) => f.runtimeId),
  ]);
  return {
    root,
    selected,
    selectedIds: unique(selectedIds),
    taskRows,
    ownerTasks,
    candidateAgents,
    parentGoalies,
    agentIds: unique(candidateAgents.map((a) => a.id)),
    forks,
    passes,
    runtimeIds,
  };
}
export type PauseOwnerDiscovery = Awaited<ReturnType<typeof discoverPauseOwners>>;

/** Runtime -> root collabs -> goal task/state/goalie -> tasks/states -> every affected exact agent. */
export async function lockPauseOwners(tx: Tx, hints: PauseOwnerDiscovery) {
  for (const id of hints.runtimeIds) await lockRuntimeCapacityId(tx, id);
  for (const projectId of unique(hints.taskRows.map((t) => t.projectId)))
    await lockNormalTaskCreation(tx, projectId);
  // Root collabs precede the goal prefixes; structurally owned collabs do not.
  await lockRootCollabTaskRows(
    tx,
    hints.taskRows.filter(isRootCollabTask).map((t) => t.id),
  );
  const goals = hints.taskRows
    .filter((t) => t.kind === "goal")
    .sort((a, b) => a.id.localeCompare(b.id));
  await acquireGoalChildEntries(
    tx,
    goals.map((goal) => ({
      parentTaskId: goal.id,
      goalieAgentId: hints.parentGoalies.find((a) => a.taskId === goal.id)?.id ?? null,
      childTaskIds: hints.taskRows
        .filter((task) => task.parentTaskId === goal.id)
        .map((task) => task.id),
    })),
  );
  const ownerContext = OwnerContext.open(tx);
  const { states } = await lockTaskOwnersBatch(tx, ownerContext, hints.ownerTasks);
  const lockedAgents = await lockAgentOwnersBatch(
    tx,
    ownerContext,
    hints.agentIds,
    hints.ownerTasks,
  );
  const current = await discoverPauseOwners(tx, hints.root.id);
  if (
    JSON.stringify([
      current.selectedIds,
      current.ownerTasks,
      current.agentIds,
      current.runtimeIds,
      current.parentGoalies.map((a) => a.id),
      current.forks.map(
        (f) =>
          `${f.attemptId}:${f.rootAttemptId}:${f.taskId}:${f.sourceAgentId}:${f.agentId}:${f.generation}:${f.incarnation}:${f.state}`,
      ),
    ]) !==
    JSON.stringify([
      hints.selectedIds,
      hints.ownerTasks,
      hints.agentIds,
      hints.runtimeIds,
      hints.parentGoalies.map((a) => a.id),
      hints.forks.map(
        (f) =>
          `${f.attemptId}:${f.rootAttemptId}:${f.taskId}:${f.sourceAgentId}:${f.agentId}:${f.generation}:${f.incarnation}:${f.state}`,
      ),
    ])
  )
    throw new PauseOwnersChanged();
  const forks =
    current.forks.length === 0
      ? []
      : await tx
          .select()
          .from(forkSpawnAttempts)
          .where(
            inArray(
              forkSpawnAttempts.attemptId,
              current.forks.map((f) => f.attemptId),
            ),
          )
          .orderBy(forkSpawnAttempts.attemptId)
          .for("update");
  const lifecycleOwners = await readLifecycleOwnerIdsBatch(tx, states);
  return { ...current, states, lockedAgents, forks, lifecycleOwners, ownerContext };
}
export type LockedPauseOwners = Awaited<ReturnType<typeof lockPauseOwners>>;
