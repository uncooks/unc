import { eq } from "drizzle-orm";
import { taskLifecycleEventPayloadSchema } from "@/lib/lifecycle-events";
import { taskClosureSchema, type TaskClosure } from "@/lib/task-state/axes";
import type { AppDb } from "@/server/db/client";
import { taskStates } from "@/server/db/schema";
import { loadTaskLifecycleReplay } from "@/server/lifecycle/projector";
import type { TaskLifecycleProjection } from "@/server/lifecycle/reducer";
import type { Tx } from "@/server/task-state/tx";

export interface TaskLifecycleState extends TaskLifecycleProjection {
  revision: number;
  closure: TaskClosure | null;
  transitionId: string;
}

/** Read only the reducer-owned projection. Admission reads exact owners separately. */
export async function readTaskLifecycleState(
  db: AppDb | Tx,
  taskId: string,
): Promise<TaskLifecycleState | null> {
  const [row] = await db.select().from(taskStates).where(eq(taskStates.taskId, taskId)).limit(1);
  if (row === undefined) return null;
  return taskLifecycleStateFromRow(row);
}

/** Hydrate a projection supplied by a joined owner snapshot. */
export function taskLifecycleStateFromRow(
  row: Pick<
    typeof taskStates.$inferSelect,
    | "lifecycleVersion"
    | "cycle"
    | "phase"
    | "outcome"
    | "closureCause"
    | "planGate"
    | "assessMode"
    | "phaseChangedAt"
    | "pausedAt"
    | "pausedBy"
    | "finishedAt"
    | "lastLifecycleEventId"
  >,
): TaskLifecycleState {
  const closure =
    row.outcome === null || row.closureCause === null
      ? null
      : taskClosureSchema.parse({ outcome: row.outcome, cause: row.closureCause });
  return {
    revision: row.lifecycleVersion,
    cycle: row.cycle,
    phase: row.phase,
    outcome: row.outcome,
    closureCause: row.closureCause,
    planGate: row.planGate,
    assessMode: row.assessMode,
    phaseChangedAt: row.phaseChangedAt,
    finishedAt: row.finishedAt,
    pausedAt: row.pausedAt,
    pausedBy: row.pausedBy,
    transitionId: row.lastLifecycleEventId,
    closure,
  };
}

/** Whether the applied current-cycle reopen is still the execute phase boundary. */
export async function isDirectExecuteReopen(
  db: AppDb | Tx,
  taskId: string,
  state?: TaskLifecycleState | null,
): Promise<boolean> {
  const current = state ?? (await readTaskLifecycleState(db, taskId));
  if (current?.phase !== "execute") return false;
  const replay = await loadTaskLifecycleReplay(db, taskId);
  return replay.orderedEvents.some((event) => {
    if (
      !replay.appliedEventIds.has(event.id) ||
      event.createdAt.getTime() !== current.phaseChangedAt.getTime()
    ) {
      return false;
    }
    const payload = taskLifecycleEventPayloadSchema.safeParse(event.payload);
    return (
      payload.success &&
      payload.data.type === "TaskReopened" &&
      payload.data.cycle === current.cycle &&
      replay.state.phase === "execute" &&
      replay.state.cycle === current.cycle
    );
  });
}
