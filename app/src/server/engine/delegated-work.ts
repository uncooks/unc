import { and, asc, eq, gte, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, roles, todos } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { isReviewedRestedWorker } from "./idle-agent-park";

/** An agent in one of these is taking no turn — idle, or no live process at all.
 *  Anything else is mid-turn. It says nothing about what it still owes. */
const SETTLED_AGENT_STATES = new Set<string>(["idle", "unknown", "errored"]);

/**
 * True when the coordinator has an incomplete assignment it created at or after
 * `since` — work it handed to a worker and is now waiting on.
 *
 * `since` is the moment the work could first have been delegated (for
 * validation repairs: when the earliest actionable finding was reported).
 * Assignments older than that predate the work and never count.
 *
 * Nothing links an assignment row to what prompted it: `todos` has no
 * validation column and assignment text is free prose. So an unrelated
 * assignment created inside the window also reads as "busy here". That is
 * deliberate. The caller DEFERS on this signal rather than cancelling, so the
 * reminder still lands once the assignment finishes; the opposite error — a
 * reminder fired at a coordinator that just delegated the repair — is the one
 * that made this guard necessary.
 */
export async function coordinatorHasOpenAssignmentSince(
  db: AppDb | Tx,
  coordinatorAgentId: number,
  since: Date,
): Promise<boolean> {
  const rows = await db
    .select({ id: todos.id })
    .from(todos)
    .where(
      and(
        eq(todos.createdByAgentId, coordinatorAgentId),
        eq(todos.kind, "assignment"),
        eq(todos.completed, false),
        gte(todos.createdAt, since),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/**
 * The non-validator workers on this task that a `stop_agent` reminder can be
 * about: idle (or rested by idle TTL), with no shutdown request and no dream
 * marker. A worker the coordinator already stopped goes idle once its memory
 * review ends, before its process exits; it is not a candidate. Neither is a
 * rested worker whose review is spent and whose process is proven gone: it no
 * longer holds Result assessment.
 *
 * Locks the rows `FOR SHARE`, so the list a caller writes into a message
 * cannot go stale between the read and its insert.
 */
export async function listIdleTaskWorkers(
  db: AppDb | Tx,
  input: { taskId: string; coordinatorAgentId: number },
): Promise<{ id: number; wireName: string }[]> {
  const rows = await db
    .select({
      id: agents.id,
      wireName: agents.wireName,
      taskId: agents.taskId,
      runtimeId: agents.runtimeId,
      executionGeneration: agents.executionGeneration,
      turnIncarnationId: agents.turnIncarnationId,
      state: agents.state,
      pid: agents.pid,
      stopReason: agents.stopReason,
      lastDreamCompletedAt: agents.lastDreamCompletedAt,
      dreamingRequestedAt: agents.dreamingRequestedAt,
      dreamingQueuedAt: agents.dreamingQueuedAt,
    })
    .from(agents)
    .innerJoin(roles, eq(roles.id, agents.roleId))
    .where(
      and(
        eq(agents.taskId, input.taskId),
        ne(agents.id, input.coordinatorAgentId),
        eq(roles.isValidator, false),
        or(
          eq(agents.state, "idle"),
          sql`(${agents.state} = 'unknown' AND ${agents.pid} IS NULL AND ${agents.stopReason} = 'idle_ttl')`,
        ),
        isNull(agents.shutdownRequestedAt),
        isNull(agents.dreamingRequestedAt),
        isNull(agents.dreamingQueuedAt),
      ),
    )
    .orderBy(asc(agents.id))
    .for("share", { of: agents });
  const candidates: { id: number; wireName: string }[] = [];
  for (const row of rows) {
    if (!(await isReviewedRestedWorker(db, row)))
      candidates.push({ id: row.id, wireName: row.wireName });
  }
  return candidates;
}

/**
 * True when work is still moving on this task's workers: a non-validator worker
 * mid-turn, or one holding an incomplete assignment.
 *
 * The two conditions are independent, so `unknown` and `errored` workers stay in
 * the candidate set. Such a row is not working, but an assignment still targeting
 * it is work the coordinator has not taken back: only its target can call
 * `finish_assignment`. Retiring the row is what cancels that
 * todo, and the reminder becomes eligible again the moment it does.
 *
 * `agentIds` narrows the question to specific workers — the authors of the
 * unintegrated commits, say — so an unrelated busy worker does not silence a
 * reminder about someone else's work. Omitted, every non-coordinator worker on
 * the task counts.
 *
 * The candidate agent rows are locked `FOR SHARE`, so a concurrent state
 * transition (which takes that row's lock last, after the task row) cannot
 * commit between this read and the caller's receipt insert. Callers run inside
 * their receipt transaction, already holding the task row; a nudge never takes
 * the runtime-capacity lock, so tasks -> task_states -> agents -> todos stays a
 * suffix of the production order.
 */
export async function taskWorkersEngaged(
  db: AppDb | Tx,
  input: { taskId: string; coordinatorAgentId: number; agentIds?: readonly number[] },
): Promise<boolean> {
  const narrowed = input.agentIds === undefined ? undefined : [...new Set(input.agentIds)];
  if (narrowed?.length === 0) return false;
  const candidates = await db
    .select({ id: agents.id, state: agents.state })
    .from(agents)
    .innerJoin(roles, eq(roles.id, agents.roleId))
    .where(
      and(
        eq(agents.taskId, input.taskId),
        ne(agents.id, input.coordinatorAgentId),
        eq(roles.isValidator, false),
        narrowed === undefined ? undefined : inArray(agents.id, narrowed),
      ),
    )
    .for("share", { of: agents });
  if (candidates.length === 0) return false;
  if (candidates.some((agent) => !SETTLED_AGENT_STATES.has(agent.state))) return true;

  const assigned = await db
    .select({ id: todos.id })
    .from(todos)
    .where(
      and(
        eq(todos.taskId, input.taskId),
        eq(todos.kind, "assignment"),
        eq(todos.completed, false),
        inArray(
          todos.targetAgentId,
          candidates.map((agent) => agent.id),
        ),
      ),
    )
    .limit(1);
  return assigned.length > 0;
}
