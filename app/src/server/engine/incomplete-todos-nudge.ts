/**
 * Incomplete-todos reminder: one settled decision per observed Idle.
 *
 * An idle agent that still has incomplete todos addressed to it is reminded to
 * continue instead of idling silently; otherwise quiescence bails on the
 * open-todo gate and the task freezes. The decision is keyed by the observed
 * Idle (`idleKey`) and recorded on `agents.idle_todos_nudge_key` in the same
 * transaction as the loop-breaker charge and the reminder row, so it happens
 * exactly once per Idle whichever path reaches it first:
 *
 * - the live `AgentStateChanged{Idle}` handler (`runtime/signals.ts`), the fast path;
 * - the runtime-scoped stranded-idle-todos scan (`scheduler/tick.ts`), which
 *   settles every Idle the live handler never did: a reconnect snapshot that
 *   projected idle while the buffered Idle was superseded, a lost postcommit,
 *   or a transient suppression that cleared without starting a turn. It also
 *   settles an idle-rested agent (`idle_ttl`, process stopped) against its
 *   canonical last Idle: that reminder is unbound so it wakes the rested agent,
 *   which an Idle-bound reminder never does.
 */
import { and, eq, sql, type SQL } from "drizzle-orm";
import { compiledClockArg, timestamptzArg } from "@/server/db/clock-arg";
import { compiledSql, type SqlArgs } from "@/server/db/compiled-sql";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import { agents, pendingAgentInputs, roles, tasks, todos } from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { IDLE_TODOS_NUDGE_GRACE_MS } from "@/lib/nudge-timings";
import {
  agentHasOpenOutboundAssignment,
  agentIsAwaitingResponse,
} from "@/server/engine/awaiting-response";
import { formatIncompleteTodosNudge } from "@/server/engine/messages";
import { EmittedSystemInputs, insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { retryContinuationPrecedesInitialIdle } from "@/server/engine/retry-continuation";
import {
  incrementSystemInputCounterLocked,
  publishSystemInputCounterTransition,
  type SystemInputCounterCharge,
} from "@/server/engine/system-input-counter";
import { isRuntimeConnectedDb } from "@/server/runtime/presence";
import type { AppDbOrTx, SessionAuthority } from "@/server/runtime/session-authority";
import type { Tx } from "@/server/task-state/tx";
import type { TaskEntityMutationCommit } from "@/server/task-state/entity-mutation";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import { IDLE_TTL_STOP_REASON } from "@/server/engine/idle-agent-rest";
import { ensureQueuedInputOwner } from "@/server/engine/spawn-repair";
import { coordinatorReminderWaitsOnReviewSql } from "@/server/engine/results/assessment-safety";

/** One observed Idle: execution generation, spawn incarnation and turn epoch. */
export interface ObservedIdle {
  executionGeneration: number;
  spawnIncarnationId: string | null;
  turnEpoch: number | null;
}

export function idleKey(idle: ObservedIdle): string {
  return `${String(idle.executionGeneration)}:${idle.spawnIncarnationId ?? ""}:${
    idle.turnEpoch === null ? "-" : String(idle.turnEpoch)
  }`;
}

/** `idleKey` of the agent row's current runtime-observed Idle, in SQL. */
export function observedIdleKeySql(alias = "agents"): SQL {
  const a = sql.raw(alias);
  return sql`(${a}.execution_generation::text || ':' || coalesce(${a}.runtime_observed_spawn_incarnation_id, '') || ':' || coalesce(${a}.runtime_observed_turn_epoch::text, '-'))`;
}

/**
 * `idleKey` of the agent row's last projected Idle from its canonical turn
 * tuple. An exit keeps `turn_incarnation_id` and `turn_epoch`, so this still
 * names the Idle that ended a rested agent's last turn.
 */
export function canonicalIdleKeySql(alias = "agents"): SQL {
  const a = sql.raw(alias);
  return sql`(${a}.execution_generation::text || ':' || coalesce(${a}.turn_incarnation_id, '') || ':' || coalesce(${a}.turn_epoch::text, '-'))`;
}

export interface IncompleteTodosNudgeAgent {
  id: number;
  taskId: string;
  runtimeId: string | null;
  executionGeneration: number;
  turnIncarnationId: string | null;
  wireName: string;
}

/**
 * - `no_todos`: nothing incomplete targets the agent.
 * - `deferred`: transient (pending input, awaited reply, delegated work, retry
 *   continuation, runtime unreachable, execution pause, or a coordinator whose
 *   Result assessment waits on a memory review only the system can finish);
 *   nothing charged or stamped.
 * - `held`: settled without a reminder (already settled, stale Idle, loop
 *   breaker or phase refused, task closed).
 * - `queued`: the reminder row committed with the charge and the stamp.
 */
export type IncompleteTodosNudgeOutcome = "no_todos" | "deferred" | "held" | "queued";

class ReminderRefused extends Error {}

/**
 * A coordinator whose Result assessment waits on a worker review, a reviewed
 * worker's shutdown, or its own claimable review dream: the reminder would
 * only make it idle again, and in the last case would push back the dream.
 */
async function coordinatorWaitsOnReview(
  db: AppDbOrTx,
  agent: Pick<IncompleteTodosNudgeAgent, "id" | "wireName">,
): Promise<boolean> {
  if (agent.wireName !== "coordinator") return false;
  const [row] = await db
    .select({ waits: coordinatorReminderWaitsOnReviewSql() })
    .from(agents)
    .where(eq(agents.id, agent.id))
    .limit(1);
  return row?.waits === true;
}

export async function maybeQueueIncompleteTodosNudge(
  db: AppDb,
  input: {
    agent: IncompleteTodosNudgeAgent;
    idle: ObservedIdle;
    authority?: SessionAuthority;
    /** The agent is idle-rested: the reminder is unbound and wakes it. */
    wake?: "rested";
  },
): Promise<IncompleteTodosNudgeOutcome> {
  const { agent, idle, authority } = input;
  const rested = input.wake === "rested";
  const incomplete = await db
    .select({ id: todos.id, kind: todos.kind })
    .from(todos)
    .where(and(eq(todos.targetAgentId, agent.id), eq(todos.completed, false)));
  if (incomplete.length === 0) return "no_todos";
  // A pending input runs before this synthetic reminder. This unlocked read
  // spares the settlement transaction; the locked recheck below decides.
  const [pendingInput] = await db
    .select({ id: pendingAgentInputs.id })
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.targetAgentId, agent.id))
    .limit(1);
  if (pendingInput) return "deferred";
  // An agent waiting on someone else is not stuck: an open ask_user /
  // ask_agent / raise_blocker it created, or an open assignment it delegated
  // (e.g. a coordinator holding an inbound blocker open until its delegate
  // lands). Piling a reminder on that chat is noise and burns the loop budget.
  if (
    (await retryContinuationPrecedesInitialIdle(
      db,
      {
        id: agent.id,
        taskId: agent.taskId,
        runtimeId: agent.runtimeId,
        executionGeneration: idle.executionGeneration,
        turnIncarnationId: idle.spawnIncarnationId ?? agent.turnIncarnationId,
      },
      idle.turnEpoch,
    )) ||
    (await agentIsAwaitingResponse(db, agent.id)) ||
    (await agentHasOpenOutboundAssignment(db, agent.id)) ||
    (await coordinatorWaitsOnReview(db, agent))
  )
    return "deferred";
  if (!agent.runtimeId || !(await isRuntimeConnectedDb(db, agent.runtimeId))) return "deferred";

  const key = idleKey(idle);
  const emitted = new EmittedSystemInputs();
  let charge: SystemInputCounterCharge | undefined;
  const boundary = productionTaskEntityMutationBoundary(db);
  let stamp: TaskEntityMutationCommit<undefined> | undefined;
  const settle = async (tx: AppDbOrTx): Promise<IncompleteTodosNudgeOutcome> => {
    // Canonical owner order: task row, then agent row. The counter charge and
    // the pending-input insert below re-take these same locks.
    const [task] = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, agent.taskId))
      .for(TASK_ROW_LOCK)
      .limit(1);
    if (!task) return "held";
    // A scalar subquery reads the role flag without locking the roles row.
    const [owner] = await tx
      .select({
        settledKey: agents.idleTodosNudgeKey,
        isValidator: sql<boolean>`coalesce((select ${roles.isValidator} from ${roles} where ${roles.id} = ${agents.roleId}), false)`,
      })
      .from(agents)
      .where(
        and(
          eq(agents.id, agent.id),
          eq(agents.executionGeneration, idle.executionGeneration),
          idle.spawnIncarnationId === null
            ? undefined
            : eq(agents.turnIncarnationId, idle.spawnIncarnationId),
          rested
            ? sql`${agents.state} = 'unknown' AND ${agents.pid} IS NULL AND ${agents.stopReason} = ${IDLE_TTL_STOP_REASON}`
            : undefined,
        ),
      )
      .for("update")
      .limit(1);
    if (!owner || owner.settledKey === key) return "held";
    // Worker review admission takes the task row first, so a review admitted
    // since the precheck is visible here.
    if (await coordinatorWaitsOnReview(tx, agent)) return "deferred";
    // A pending input runs before this synthetic reminder. Inserts take the
    // task row first, so this read is serialized with them.
    const [pending] = await tx
      .select({ id: pendingAgentInputs.id })
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, agent.id))
      .limit(1);
    if (pending) return "deferred";
    const open = await tx
      .select({ id: todos.id, kind: todos.kind })
      .from(todos)
      .where(and(eq(todos.targetAgentId, agent.id), eq(todos.completed, false)));
    if (open.length === 0) return "no_todos";
    // A question or a blocker addressed to this agent is consultation, not
    // execution work, so planning still permits the reminder: nothing but this
    // agent's own answer clears the todo, and during planning no other path
    // chases it.
    const consultationOnly = open.every(
      (todo) => todo.kind === "question" || todo.kind === "blocker",
    );
    charge = await incrementSystemInputCounterLocked(tx, {
      taskId: agent.taskId,
      agentId: agent.id,
      kind: "incomplete_todos_nudge",
      expectedExecutionGeneration: idle.executionGeneration,
      consultationOnly,
    });
    if (charge.denied === "paused" || charge.denied === "dormant") return "deferred";
    // The marker is reminder bookkeeping — nothing on the entity or
    // presentation path reads it — so the write declares no sources.
    stamp = await boundary.mutateInTransaction(tx as Tx, agent.taskId, async (ownerTx) => {
      await ownerTx.update(agents).set({ idleTodosNudgeKey: key }).where(eq(agents.id, agent.id));
      return { value: undefined, sources: [] };
    });
    if (!charge.allowed || charge.errored) return "held";
    const queued = await insertPendingAgentInput(
      tx as Tx,
      {
        id: ulid(),
        taskId: agent.taskId,
        targetAgentId: agent.id,
        payload: formatIncompleteTodosNudge(open.length, {
          isCoordinator: agent.wireName === "coordinator",
          isValidator: owner.isValidator,
        }),
        kind: "incomplete_todos_nudge",
        dispatchGuard: {
          kind: "nudge",
          nudgeKind: "incomplete_todos_nudge",
          consultationOnly,
          // The Idle can trail a turn the runtime already started, so the
          // reminder answers only it. A rested agent's reminder stays unbound:
          // it is the start demand that wakes the agent.
          ...(!rested && idle.spawnIncarnationId
            ? {
                idle: {
                  executionGeneration: idle.executionGeneration,
                  spawnIncarnationId: idle.spawnIncarnationId,
                  turnEpoch: idle.turnEpoch,
                },
              }
            : {}),
        },
      },
      { emit: { kind: "incomplete_todos_nudge" } },
    );
    // A closed task refuses the row: roll the charge and the stamp back with it.
    if (queued.refused) throw new ReminderRefused(queued.refused);
    emitted.add(queued.event);
    return "queued";
  };

  let outcome: IncompleteTodosNudgeOutcome | undefined;
  try {
    outcome = authority ? await authority.runFenced(db, settle) : await db.transaction(settle);
  } catch (error) {
    if (error instanceof ReminderRefused) return "held";
    throw error;
  }
  if (outcome === undefined) return "deferred";
  if (stamp) await boundary.settle(Promise.resolve(stamp), [agent.taskId]);
  if (charge?.event) {
    await publishSystemInputCounterTransition(
      db,
      charge,
      { taskId: agent.taskId, agentId: agent.id },
      authority,
    );
  }
  await emitted.publish(db);
  if (rested && outcome === "queued") {
    await ensureQueuedInputOwner(db, { taskId: agent.taskId, agentId: agent.id });
  }
  return outcome;
}

/**
 * Agents on `runtimeId` whose Idle has no settled reminder decision and that
 * hold an incomplete todo with nothing else driving them: idle agents against
 * their observed Idle, idle-rested agents against their canonical last Idle.
 * Dormant tasks stay parked, as for reconnect auto-resume. Every veto the helper would apply cheaply is here, so a waiting agent
 * never occupies a slot; the helper stays authoritative.
 */
export function strandedIdleTodosEligibleSql(runtimeId: string | SQL): SQL {
  return sql`agents.runtime_id = ${runtimeId}
    AND agents.state IN ('idle', 'unknown')
    AND ((agents.state = 'idle'
        AND agents.runtime_observed_state = 'idle'
        AND agents.runtime_observed_spawn_incarnation_id IS NOT DISTINCT FROM agents.turn_incarnation_id
        AND agents.intentional_stop_at IS NULL
        AND agents.idle_todos_nudge_key IS DISTINCT FROM ${observedIdleKeySql()})
      OR (agents.state = 'unknown'
        AND agents.pid IS NULL
        AND agents.stop_reason = 'idle_ttl'
        AND agents.intentional_stop_at IS NOT NULL
        AND agents.idle_todos_nudge_key IS DISTINCT FROM ${canonicalIdleKeySql()}))
    AND agents.runtime_observed_at IS NOT NULL
    AND agents.retry_not_before IS NULL
    AND agents.shutdown_requested_at IS NULL
    AND agents.dreaming_requested_at IS NULL
    AND agents.error_type IS DISTINCT FROM 'nudge_loop'
    AND agents.error_type IS DISTINCT FROM 'execution_repo_invalidated'
    AND (SELECT s.phase <> 'closed' AND NOT (s.phase = 'assess' AND s.assess_mode = 'dormant')
      FROM task_states s WHERE s.task_id = agents.task_id) IS TRUE
    AND EXISTS (SELECT 1 FROM todos t WHERE t.target_agent_id = agents.id AND t.completed = false OFFSET 0)
    AND NOT EXISTS (SELECT 1 FROM pending_agent_inputs p WHERE p.target_agent_id = agents.id OFFSET 0)
    AND NOT EXISTS (SELECT 1 FROM todos w WHERE w.created_by_agent_id = agents.id
      AND w.completed = false AND w.kind IN ('question', 'blocker', 'assignment') OFFSET 0)
    AND NOT ${coordinatorReminderWaitsOnReviewSql()}`;
}

/** The grace an observed Idle waits before its agent is a stranded-todos candidate. */
export function strandedIdleTodosGraceSql(): SQL {
  return sql`${`${String(IDLE_TODOS_NUDGE_GRACE_MS)} milliseconds`}::interval`;
}

export interface StrandedIdleTodosCandidateRow extends Record<string, string | number> {
  agentId: number;
  taskId: string;
  cursor: string;
}

export function strandedIdleTodosCandidatesSql(
  after: string | null | SQL,
  now: Date | SQL,
  runtimeId: string | SQL,
  limit: number | SQL,
): SQL {
  return sql`
    SELECT agents.id AS "agentId", agents.task_id AS "taskId", agents.id::text AS cursor
      FROM agents
     WHERE ${strandedIdleTodosEligibleSql(runtimeId)}
       AND agents.runtime_observed_at <= ${timestamptzArg(now)} - ${strandedIdleTodosGraceSql()}
       AND (${after}::text IS NULL OR agents.id > ${after}::integer)
     ORDER BY agents.id
     LIMIT ${limit}
  `;
}

const strandedIdleTodosCandidatesStatement = compiledSql(
  "readStrandedIdleTodosCandidates",
  (
    _variant: null,
    args: SqlArgs<{ after: string | null; now: Date; runtimeId: string; limit: number }>,
  ) =>
    strandedIdleTodosCandidatesSql(
      args.after,
      compiledClockArg(args.now),
      args.runtimeId,
      args.limit,
    ),
  () => "",
);

export async function readStrandedIdleTodosCandidates(
  db: AppDb,
  input: { after: string | null; now: Date; runtimeId: string; limit: number },
): Promise<StrandedIdleTodosCandidateRow[]> {
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- A compiled read-only SELECT.
  const result = await db.execute<StrandedIdleTodosCandidateRow>(
    strandedIdleTodosCandidatesStatement(db, null, input),
  );
  return result.rows;
}

/** The earliest future grace expiry among otherwise-eligible agents, as `due` text. */
export function strandedIdleTodosDeadlineSql(runtimeId: string | SQL, now: Date | SQL): SQL {
  return sql`
    SELECT (agents.runtime_observed_at + ${strandedIdleTodosGraceSql()})::text AS due
      FROM agents
     WHERE ${strandedIdleTodosEligibleSql(runtimeId)}
       AND agents.runtime_observed_at > ${timestamptzArg(now)} - ${strandedIdleTodosGraceSql()}
     ORDER BY agents.runtime_observed_at LIMIT 1
  `;
}

export async function nextStrandedIdleTodosDeadline(
  db: AppDb,
  runtimeId: string,
  now: Date,
): Promise<Date | null> {
  const rows = await db.execute<{ due: string | null }>(
    strandedIdleTodosDeadlineSql(runtimeId, now),
  );
  return rows.rows[0]?.due ? new Date(rows.rows[0].due) : null;
}

/** Settle one scan candidate against its observed Idle, or a rested agent against its last Idle. */
export async function nudgeStrandedIdleTodosAgent(
  db: AppDb,
  agentId: number,
): Promise<IncompleteTodosNudgeOutcome | null> {
  const [row] = await db
    .select({
      id: agents.id,
      taskId: agents.taskId,
      runtimeId: agents.runtimeId,
      executionGeneration: agents.executionGeneration,
      turnIncarnationId: agents.turnIncarnationId,
      wireName: agents.wireName,
      state: agents.state,
      observedState: agents.runtimeObservedState,
      observedIncarnation: agents.runtimeObservedSpawnIncarnationId,
      observedEpoch: agents.runtimeObservedTurnEpoch,
      turnEpoch: agents.turnEpoch,
      pid: agents.pid,
      stopReason: agents.stopReason,
      intentionalStopAt: agents.intentionalStopAt,
    })
    .from(agents)
    .where(eq(agents.id, agentId))
    .limit(1);
  if (!row) return null;
  if (
    row.state === "unknown" &&
    row.pid === null &&
    row.stopReason === IDLE_TTL_STOP_REASON &&
    row.intentionalStopAt !== null
  ) {
    return maybeQueueIncompleteTodosNudge(db, {
      agent: row,
      idle: {
        executionGeneration: row.executionGeneration,
        spawnIncarnationId: row.turnIncarnationId,
        turnEpoch: row.turnEpoch,
      },
      wake: "rested",
    });
  }
  if (row.state !== "idle" || row.observedState !== "idle") return null;
  if (row.observedIncarnation !== row.turnIncarnationId) return null;
  return maybeQueueIncompleteTodosNudge(db, {
    agent: row,
    idle: {
      executionGeneration: row.executionGeneration,
      spawnIncarnationId: row.observedIncarnation,
      turnEpoch: row.observedEpoch,
    },
  });
}
