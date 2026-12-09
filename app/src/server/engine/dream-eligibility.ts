import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import { hasConversationRetention, type TaskConsumerIdentity } from "@/lib/task-policy";
import { agents, memoryChangelog, tasks } from "@/server/db/schema";

/** Goal coordinators handle conflicts through event-driven notices, not memory review. */
export function agentMayDream(input: { taskKind: string; wireName: string }): boolean {
  return input.taskKind !== "goal" || input.wireName !== "coordinator";
}

/**
 * Completion and dormancy timeout spend a review attempt. Proven non-delivery remains retryable.
 *
 * With a cutoff (per-cycle dreamers) a completion before the cutoff is stale. Without one
 * (a regular coordinator's review) the first review is unconditional and a later one is owed
 * only while another agent's memory changes postdate the last completion.
 */
export function needsReviewDream(
  lastDreamCompletedAt: Date | null | undefined,
  cutoff: Date | null = null,
  unreviewedMemoryUpdates = false,
): boolean {
  if (lastDreamCompletedAt == null) return true;
  return cutoff !== null ? lastDreamCompletedAt < cutoff : unreviewedMemoryUpdates;
}

/**
 * A memory change in the agent's task by any other agent, newer than the agent's last
 * completed dream. Correlated to the `agents` row of the enclosing query.
 */
export function unreviewedMemoryUpdatesSql() {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM ${memoryChangelog}
    WHERE ${memoryChangelog.taskId} = ${agents.taskId}
      AND ${memoryChangelog.status} <> 'discarded'
      AND ${memoryChangelog.agentId} IS DISTINCT FROM ${agents.id}
      AND ${memoryChangelog.createdAt} > ${agents.lastDreamCompletedAt}
  )`;
}

/** Recheck the same eligibility against the current row when claiming a dream. */
export function needsReviewDreamSql(cutoff: Date | null = null) {
  return cutoff === null
    ? or(isNull(agents.lastDreamCompletedAt), unreviewedMemoryUpdatesSql())
    : or(isNull(agents.lastDreamCompletedAt), lt(agents.lastDreamCompletedAt, cutoff));
}

/** {@link needsReviewDream} without a cutoff, read from the agent's current row. */
export async function coordinatorReviewDreamNeeded(db: AppDb, agentId: number): Promise<boolean> {
  const rows = await db
    .select({ taskKind: tasks.kind, wireName: agents.wireName })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .where(and(eq(agents.id, agentId), needsReviewDreamSql()))
    .limit(1);
  return rows[0] !== undefined && agentMayDream(rows[0]);
}

/** Regular coordinators review once, then again per batch of unreviewed memory changes; conversations and workers rest per cycle. */
export function dormancyDreamCutoff(
  task: TaskConsumerIdentity,
  wireName: string,
  anchor: Date,
): Date | null {
  return wireName === "coordinator" && task.kind === "regular" && !hasConversationRetention(task)
    ? null
    : anchor;
}

/**
 * A real input consumed after a dream is new conversation the dream never saw.
 * Agents that dream once per rest cycle owe another one, so the caller clears
 * `lastDreamCompletedAt` in the same owner mutation as the consumption. Every
 * path that consumes a delivered input applies this: the Working signal and the
 * ActiveAgents `started` disposition, whichever lands first.
 */
export async function consumptionRearmsReviewDream(
  db: AppDb | Tx,
  agent: Pick<
    typeof agents.$inferSelect,
    "taskId" | "wireName" | "dreamingRequestedAt" | "lastDreamCompletedAt"
  >,
  now: Date,
): Promise<boolean> {
  if (agent.dreamingRequestedAt != null || agent.lastDreamCompletedAt == null) return false;
  const [task] = await db
    .select({
      executionPolicy: tasks.executionPolicy,
      kind: tasks.kind,
      origin: tasks.origin,
    })
    .from(tasks)
    .where(eq(tasks.id, agent.taskId))
    .limit(1);
  return task !== undefined && dormancyDreamCutoff(task, agent.wireName, now) !== null;
}
