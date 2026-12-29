import { and, asc, eq } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import { agents, events, taskDormantEpisodeOwners, taskStates } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import { requestChannelStatusRefresh } from "@/server/integrations/outbound/status-refresh";
import { lockLifecycleTaskPrefix } from "@/server/lifecycle/owner-locks";
import { LifecycleSubjectNotFoundError } from "@/server/lifecycle/projector";
import {
  changedAgentProjectionFields,
  LifecycleCorruptionError,
  replayAgentLifecycleChain,
  replayTaskLifecycleChain,
  taskLifecycleProjectionOf,
  taskLifecycleProjectionsEqual,
  type AgentLifecycleProjection,
  type TaskLifecycleProjection,
} from "@/server/lifecycle/reducer";
import type { Tx } from "@/server/task-state/tx";

type EventRow = typeof events.$inferSelect;

export class LifecycleProjectionMismatchError extends LifecycleCorruptionError {
  constructor(subject: string, detail: string) {
    super(subject, `stored projection mismatch: ${detail}`);
    this.name = "LifecycleProjectionMismatchError";
  }
}

async function agentRows(tx: Tx, taskId: string, agentId: number): Promise<EventRow[]> {
  return tx
    .select()
    .from(events)
    .where(
      and(
        eq(events.lifecycleSubjectKind, "agent"),
        eq(events.lifecycleTaskId, taskId),
        eq(events.lifecycleAgentId, agentId),
      ),
    )
    .orderBy(asc(events.id));
}

async function loadDormantEpisodeOwner(
  tx: Tx,
  taskId: string,
): Promise<typeof taskDormantEpisodeOwners.$inferSelect | undefined> {
  const [owner] = await tx
    .select()
    .from(taskDormantEpisodeOwners)
    .where(eq(taskDormantEpisodeOwners.taskId, taskId))
    .limit(1);
  return owner;
}

function taskProjectionDetail(
  stored: TaskLifecycleProjection,
  replayed: TaskLifecycleProjection,
): string {
  const fields = Object.keys(replayed) as (keyof TaskLifecycleProjection)[];
  const different = fields.filter((field) => {
    const left = stored[field];
    const right = replayed[field];
    return left instanceof Date && right instanceof Date
      ? left.getTime() !== right.getTime()
      : left !== right;
  });
  return different.join(", ") || "unknown fields";
}

function agentProjectionDetail(
  stored: AgentLifecycleProjection,
  replayed: AgentLifecycleProjection,
): string {
  const fields = Object.keys(replayed) as (keyof AgentLifecycleProjection)[];
  const different = fields.filter((field) => {
    const left = stored[field];
    const right = replayed[field];
    return left instanceof Date && right instanceof Date
      ? left.getTime() !== right.getTime()
      : left !== right;
  });
  return different.join(", ") || "unknown fields";
}

export async function verifyTaskLifecycleProjection(tx: Tx, taskId: string): Promise<void> {
  const [stored] = await tx
    .select()
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId))
    .for("update")
    .limit(1);
  if (!stored) throw new LifecycleSubjectNotFoundError(`task ${taskId}`);
  if (!stored.lastLifecycleEventId) {
    throw new LifecycleCorruptionError(`task ${taskId}`, "projection cursor is null");
  }
  const taskEvents = await tx
    .select()
    .from(events)
    .where(and(eq(events.lifecycleSubjectKind, "task"), eq(events.lifecycleTaskId, taskId)))
    .orderBy(asc(events.id));
  const replay = replayTaskLifecycleChain(taskEvents, taskId, stored.lastLifecycleEventId);
  const expected = taskLifecycleProjectionOf(replay.state);
  if (!taskLifecycleProjectionsEqual(stored, expected)) {
    throw new LifecycleProjectionMismatchError(
      `task ${taskId}`,
      taskProjectionDetail(stored, expected),
    );
  }
  const dormant = await loadDormantEpisodeOwner(tx, taskId);
  const owner = dormant ? { eventId: dormant.dormantEventId, phase: dormant.returnPhase } : null;
  if (!isDeepStrictEqual(owner, replay.state.dormantEpisode)) {
    throw new LifecycleProjectionMismatchError(`task ${taskId}`, "dormant episode owner");
  }
}

export async function verifyAgentLifecycleProjection(
  tx: Tx,
  taskId: string,
  agentId: number,
): Promise<void> {
  const [stored] = await tx
    .select()
    .from(agents)
    .where(and(eq(agents.taskId, taskId), eq(agents.id, agentId)))
    .for("update")
    .limit(1);
  if (!stored) {
    throw new LifecycleSubjectNotFoundError(`agent ${String(agentId)} in task ${taskId}`);
  }
  if (!stored.lastLifecycleEventId) {
    throw new LifecycleCorruptionError(
      `agent ${String(agentId)} in task ${taskId}`,
      "projection cursor is null",
    );
  }
  const replay = replayAgentLifecycleChain(
    await agentRows(tx, taskId, agentId),
    taskId,
    agentId,
    stored.lastLifecycleEventId,
  );
  if (!agentLifecycleProjectionsEqual(stored, replay.state)) {
    throw new LifecycleProjectionMismatchError(
      `agent ${String(agentId)} in task ${taskId}`,
      agentProjectionDetail(stored, replay.state),
    );
  }
}

/** Set the fixture agent row to its replayed lifecycle state. */
export async function rebuildAgentLifecycleProjection(
  tx: Tx,
  taskId: string,
  agentId: number,
): Promise<AgentLifecycleProjection> {
  if (!(await lockLifecycleTaskPrefix(tx, taskId)))
    throw new LifecycleSubjectNotFoundError(`task ${taskId}`);
  const [stored] = await tx
    .select()
    .from(agents)
    .where(and(eq(agents.taskId, taskId), eq(agents.id, agentId)))
    .for("update")
    .limit(1);
  if (!stored) {
    throw new LifecycleSubjectNotFoundError(`agent ${String(agentId)} in task ${taskId}`);
  }
  const replay = replayAgentLifecycleChain(
    await agentRows(tx, taskId, agentId),
    taskId,
    agentId,
    stored.lastLifecycleEventId ?? undefined,
  );
  const processChanged =
    stored.pid !== replay.state.pid ||
    stored.executionGeneration !== replay.state.executionGeneration ||
    stored.turnIncarnationId !== replay.state.turnIncarnationId;
  await tx
    .update(agents)
    .set({
      ...replay.state,
      ...(processChanged ? { resourceUsage: null } : {}),
      lastLifecycleEventId: replay.head.id,
      projectionUpdatedAt: dbNow(),
    })
    .where(and(eq(agents.taskId, taskId), eq(agents.id, agentId)));
  if (stored.state !== replay.state.state) await requestChannelStatusRefresh(tx, taskId);
  return replay.state;
}

export function agentLifecycleProjectionsEqual(
  left: AgentLifecycleProjection,
  right: AgentLifecycleProjection,
): boolean {
  return changedAgentProjectionFields(left, right).length === 0;
}
