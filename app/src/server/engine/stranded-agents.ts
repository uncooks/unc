import { timestamptzArg } from "@/server/db/clock-arg";
import { reportPublicFailure } from "@/server/public-error";
import type { RuntimeStageResult } from "@/server/scheduler/types";
/**
 * The last resort for an agent row that claims a live state with nothing behind
 * it.
 *
 * `owners.ts` counts a row as live when it has a pid OR a non-terminal state,
 * so a row left at `working` with `pid: NULL` holds `activity: ["working"]` on
 * its task, and the kernel refuses `park_for_review` while any live agent is
 * not idle. Nothing else repairs that shape: `AgentInactivityObserved` only logs it,
 * `resumeInterruptedAgents` only looks at dead rows, and the runtime emits
 * nothing further for a process it has already dropped from its map.
 *
 * The evidence this sweep runs on is a durable STOP MARKER, never "no pid for a
 * while" — a live row with a null pid is the ordinary shape of a spawn in
 * flight, and burying those would kill healthy agents mid-launch.
 */
import { and, asc, eq, gt, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { RETRY_GIVE_UP_MS, retryAfterFailure } from "@/server/retry-policy";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { agents, taskEffects, taskStates } from "@/server/db/schema";
import { RECYCLE_STOP_REFUSED_REASON, validatorRecycleStopArmed } from "@/server/db/lifecycle";
import { retireAgent } from "@/server/engine/agent-retire";
import { cleanWorkspaceIfRetired } from "@/server/engine/workspace-clean";
import { handleTaskQuiescence } from "@/server/engine/review";
import { logStateDecision } from "@/server/logging/state-decisions";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { mutateTaskPresentation } from "@/server/task-state/presentation-mutation";
import { serializeProjectionMutationInput } from "@/server/task-state/transition-input";

/**
 * How long a stop marker must stand before the row behind it is called
 * stranded. Generous on purpose: a confirmed stop normally retires its row in
 * the same second, so anything still standing five minutes later is not a race
 * we are cutting short.
 */
export const STRANDED_AGENT_GRACE_MS = 5 * 60_000;

const DEFAULT_LIMIT = 20;

export interface StrandedAgentSweepResult extends RuntimeStageResult {
  /** Rows the sweep buried. */
  retiredAgentIds: number[];
  dispositions: StrandedAgentDisposition[];
}

export interface StrandedAgentDisposition {
  agentId: number;
  disposition: "retired" | "protected" | "failed" | "not_applicable";
  error?: Error;
}

async function persistStrandedFailure(
  db: AppDb,
  agent: typeof agents.$inferSelect,
  reason: string,
  injectedNow?: Date,
) {
  await db.transaction(async (tx) => {
    const [current] = await tx.select().from(agents).where(eq(agents.id, agent.id)).for("update");
    if (
      current?.pid !== null ||
      current.state === "unknown" ||
      current.state === "errored" ||
      current.executionGeneration !== agent.executionGeneration ||
      current.runtimeId !== agent.runtimeId ||
      current.strandedRepairClaimToken ||
      current.intentionalStopAt?.getTime() !== agent.intentionalStopAt?.getTime() ||
      current.validatorRecycleStopConfirmedAt?.getTime() !==
        agent.validatorRecycleStopConfirmedAt?.getTime() ||
      current.strandedRepairRetryGaveUpAt
    )
      return;
    const now = await dueWorkTime(tx, injectedNow);
    if (current.strandedRepairRetryNotBefore && current.strandedRepairRetryNotBefore > now) return;
    const retry = retryAfterFailure(
      {
        attempts: current.strandedRepairRetryAttempts,
        firstFailedAt: current.strandedRepairRetryFirstFailedAt,
      },
      now,
    );
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- This owner lock writes generation-fenced scheduler retry metadata only.
    await tx
      .update(agents)
      .set({
        strandedRepairRetryAttempts: retry.attempts,
        strandedRepairRetryFirstFailedAt: retry.firstFailedAt,
        strandedRepairRetryNotBefore: retry.notBefore,
        strandedRepairRetryGaveUpAt: retry.gaveUpAt,
        strandedRepairRetryLastError: reason,
        strandedRepairAt: retry.notBefore,
      })
      .where(eq(agents.id, agent.id));
    if (retry.gaveUpAt) console.warn(`[stranded-agents] retry exhausted for ${String(agent.id)}`);
  });
}

async function resetStrandedSuccess(db: AppDb, agent: typeof agents.$inferSelect) {
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Successful retirement clears generation-fenced scheduler retry metadata only.
  await db
    .update(agents)
    .set({
      strandedRepairAt: null,
      strandedRepairRetryAttempts: 0,
      strandedRepairRetryFirstFailedAt: null,
      strandedRepairRetryNotBefore: null,
      strandedRepairRetryGaveUpAt: null,
      strandedRepairRetryLastError: null,
    })
    .where(
      and(
        eq(agents.id, agent.id),
        eq(agents.executionGeneration, agent.executionGeneration),
        sql`${agents.state} IN ('unknown', 'errored')`,
        isNull(agents.pid),
        sql`(${agents.strandedRepairClaimToken} IS NULL OR ${agents.strandedRepairClaimToken} IS NOT DISTINCT FROM ${agent.strandedRepairClaimToken})`,
      ),
    );
}

/** Candidate for retirement or a protected-row retry, shared with runtime safety. */
export function strandedRepairCandidateSql(
  now?: Date | SQL,
  taskOpen: SQL = sql`${taskStates.phase} <> 'closed'`,
): SQL {
  const clock = now !== undefined ? timestamptzArg(now) : sql`now()`;
  const cutoff = sql`${clock} - interval '5 minutes'`;
  return sql`${agents.state} NOT IN ('unknown', 'errored') AND ${agents.pid} IS NULL
    AND ${taskOpen}
    AND (${agents.intentionalStopAt} <= ${cutoff} OR (
      ${agents.validatorRecycleStopConfirmedAt} <= ${cutoff}
      AND ${agents.validatorRecycleToken} ~ '^validator:[0-9]+:recycle:[0-9]+$'
      AND split_part(${agents.validatorRecycleToken}, ':', 4)::bigint = ${agents.executionGeneration} - 1
      AND (${agents.runningSince} IS NULL OR ${agents.runningSince} <= ${agents.validatorRecycleStopConfirmedAt})
    ))
    AND ${agents.strandedRepairRetryGaveUpAt} IS NULL
    AND (${agents.strandedRepairRetryNotBefore} IS NULL OR ${agents.strandedRepairRetryNotBefore} <= ${clock})`;
}

/**
 * A spawn that may already be on the wire owns this row, whatever the markers
 * say — the same question `spawn-repair.ts` asks before claiming one.
 */
const noSpawnOwner = sql`(
    SELECT true FROM LATERAL (
      SELECT effect_kind FROM task_effects
      WHERE task_id=${agents.taskId} AND agent_id=${agents.id}::text
        AND state IN ('pending', 'leased', 'ambiguous')
      OFFSET 0
    ) wire WHERE wire.effect_kind IN ('runtime_spawn', 'runtime_wake')
    UNION ALL
    SELECT true FROM LATERAL (
      SELECT effect_kind, state, payload FROM task_effects
      WHERE task_id=${agents.taskId}
        AND target=${agents.id}::text || ':' || ${agents.executionGeneration}::text
      OFFSET 0
    ) request
    WHERE request.state IN ('pending', 'leased', 'ambiguous')
      AND (request.effect_kind = 'agent_spawn_request'
        OR (request.effect_kind = 'db_repair' AND request.payload->>'repairKey' LIKE 'agent_spawn:%'))
    LIMIT 1
  ) IS NOT TRUE`;

/**
 * Retire every agent row that claims a live state, has no process, and carries
 * a stop marker old enough to prove nothing is coming for it.
 *
 * Order matters per row: `retireAgent` cancels the todos the row was party to
 * and deletes the pending inputs queued behind them, and quiescence refuses
 * while an agent assignment todo is open — so the kick goes last. Whether the
 * task then parks depends on who was on the other end of those todos: a live
 * counterpart is told the work is dead and owes the task a turn, and the task
 * parks once nobody is left to hear about it.
 */
export async function sweepStrandedAgents(
  db: AppDb,
  opts: { now?: Date; limit?: number; runtimeId?: string | null; agentId?: number } = {},
): Promise<StrandedAgentSweepResult> {
  const now = await dueWorkTime(db, opts.now);
  // Keyset paging advances past protected rows. Their retry gate keeps later passes bounded.
  let cursor = 0;
  const retiredAgentIds: number[] = [];
  const dispositions: StrandedAgentDisposition[] = [];
  for (;;) {
    const candidates = await db
      .select({ agent: agents, protected: sql<boolean>`NOT (${noSpawnOwner})` })
      .from(agents)
      .innerJoin(taskStates, eq(taskStates.taskId, agents.taskId))
      .where(
        and(
          opts.runtimeId === undefined
            ? undefined
            : opts.runtimeId === null
              ? isNull(agents.runtimeId)
              : eq(agents.runtimeId, opts.runtimeId),
          opts.agentId === undefined ? undefined : eq(agents.id, opts.agentId),
          gt(agents.id, cursor),
          strandedRepairCandidateSql(now),
        ),
      )
      .orderBy(asc(agents.id))
      .limit(opts.agentId === undefined ? 500 : 1);
    for (const { agent, protected: protectedByEffect } of candidates) {
      if (
        opts.agentId === undefined &&
        agent.strandedRepairRetryFirstFailedAt &&
        now.getTime() >= agent.strandedRepairRetryFirstFailedAt.getTime() + RETRY_GIVE_UP_MS
      ) {
        dispositions.push({ agentId: agent.id, disposition: "failed" });
        await persistStrandedFailure(db, agent, "retry_exhausted_24h", opts.now);
        continue;
      }
      if (protectedByEffect) {
        dispositions.push({ agentId: agent.id, disposition: "protected" });
        if (opts.agentId === undefined)
          await persistStrandedFailure(db, agent, "spawn_owner", opts.now);
        continue;
      }
      try {
        await retireAgent(db, agent, {
          reason: "no live process behind a stopped agent row",
          stopReason: "stranded_no_process",
          source: "system",
        });
        await resetStrandedSuccess(db, agent);
        retiredAgentIds.push(agent.id);
        dispositions.push({ agentId: agent.id, disposition: "retired" });
        logStateDecision({
          subject: "agent",
          subjectId: agent.id,
          decision: "applied",
          reason: "stranded_no_process",
          site: "stranded-agents.sweep",
          runtimeId: agent.runtimeId,
          agentId: agent.id,
          taskId: agent.taskId,
          executionGeneration: agent.executionGeneration,
          from: agent.state,
          to: "unknown",
          detail: {
            intentional_stop_at: agent.intentionalStopAt?.toISOString() ?? null,
            validator_recycle_stop_confirmed_at:
              agent.validatorRecycleStopConfirmedAt?.toISOString() ?? null,
            running_since: agent.runningSince?.toISOString() ?? null,
          },
        });
      } catch (err) {
        console.warn(`[stranded-agents] retire ${String(agent.id)} failed:`, err);
        const error = err instanceof Error ? err : new Error(String(err));
        dispositions.push({ agentId: agent.id, disposition: "failed", error });
        if (opts.agentId === undefined)
          await persistStrandedFailure(
            db,
            agent,
            reportPublicFailure(error, "stranded-agents"),
            opts.now,
          );
        continue;
      }
      try {
        await handleTaskQuiescence(db, agent.taskId);
      } catch (err) {
        console.warn(`[stranded-agents] task ${agent.taskId} repair failed:`, err);
      }
      if (opts.runtimeId === undefined && retiredAgentIds.length >= (opts.limit ?? DEFAULT_LIMIT))
        break;
    }
    if (
      opts.agentId !== undefined ||
      candidates.length < 500 ||
      (opts.runtimeId === undefined && retiredAgentIds.length >= (opts.limit ?? DEFAULT_LIMIT))
    )
      break;
    cursor = candidates.at(-1)?.agent.id ?? cursor;
  }
  if (opts.agentId !== undefined && dispositions.length === 0)
    dispositions.push({ agentId: opts.agentId, disposition: "not_applicable" });
  const clock = sql`${now}::timestamptz`;
  const recycleMarker = sql`CASE WHEN ${agents.validatorRecycleToken} ~ '^validator:[0-9]+:recycle:[0-9]+$'
    AND split_part(${agents.validatorRecycleToken}, ':', 4)::bigint = ${agents.executionGeneration} - 1
    AND (${agents.runningSince} IS NULL OR ${agents.runningSince} <= ${agents.validatorRecycleStopConfirmedAt})
    THEN ${agents.validatorRecycleStopConfirmedAt} END`;
  const futureStop = sql`greatest(least(${agents.intentionalStopAt}, ${recycleMarker}) + interval '5 minutes', ${agents.strandedRepairRetryNotBefore})`;
  const [deadline] = await db
    .select({ due: sql<string | null>`min(${futureStop})` })
    .from(agents)
    .innerJoin(taskStates, eq(taskStates.taskId, agents.taskId))
    .where(
      and(
        opts.runtimeId === undefined
          ? undefined
          : opts.runtimeId === null
            ? isNull(agents.runtimeId)
            : eq(agents.runtimeId, opts.runtimeId),
        opts.agentId === undefined ? undefined : eq(agents.id, opts.agentId),
        isNull(agents.pid),
        sql`${agents.state} NOT IN ('unknown', 'errored')`,
        sql`${taskStates.phase} <> 'closed'`,
        isNull(agents.strandedRepairRetryGaveUpAt),
        sql`least(${agents.intentionalStopAt}, ${recycleMarker}) IS NOT NULL`,
        sql`${futureStop} > ${clock}`,
      ),
    );
  return {
    retiredAgentIds,
    dispositions,
    more: false,
    nextDueAt: deadline?.due ? new Date(deadline.due) : null,
  };
}

/**
 * How many `runtime_stop` attempts one recycle token gets before the sweep
 * stops trying to reach the process and declares the stop over. The arm itself
 * is the first; three repairs follow it.
 */
export const MAX_VALIDATOR_RECYCLE_STOP_ATTEMPTS = 4;

const RECYCLE_TOKEN_SHAPE = sql`${agents.validatorRecycleToken} ~ '^validator:[0-9]+:recycle:[0-9]+$'`;

/** The generation `validator:<id>:recycle:<gen>` was armed against. */
const recycleTokenGeneration = sql<number>`split_part(${agents.validatorRecycleToken}, ':', 4)::int`;

/**
 * Nothing is going to confirm this token.
 *
 * `pending` and `leased` are owners outright. `ambiguous` is subtler: a stop
 * whose ack was lost may still have landed, and the reconciliation that would
 * settle it runs off runtime evidence, so it gets the same grace a stop marker
 * gets. After that it counts for nothing — no sweep re-claims an ambiguous row,
 * `runtime_stop` offers no manual resolution either, so an armed token behind
 * one waits forever. A second stop against a process that already took the
 * first is harmless: the runtime answers `unknown agent` and that confirms.
 */
const noRecycleStopOwner = (now?: Date | SQL) => sql`NOT EXISTS (
  SELECT 1 FROM ${taskEffects}
  WHERE ${taskEffects.taskId} = ${agents.taskId}
    AND ${taskEffects.effectKind} = 'runtime_stop'
    AND ${taskEffects.agentId} = ${agents.id}::text
    AND ${taskEffects.payload}->>'validatorRecycleToken' IS NOT NULL
    AND ${taskEffects.payload}->>'validatorRecycleToken' = ${agents.validatorRecycleToken}
    AND ${taskEffects.state} IN ('pending', 'leased', 'ambiguous')
    AND (${taskEffects.state} <> 'ambiguous' OR coalesce(${taskEffects.ambiguousAt}, ${taskEffects.updatedAt})
        > ${now !== undefined ? timestamptzArg(now) : sql`now()`} - (${STRANDED_AGENT_GRACE_MS / 1000} * interval '1 second'))
    OFFSET 0
)`;

/** Candidate for the validator's separate stop-arming recovery. */
export function strandedRecycleCandidateSql(
  now?: Date | SQL,
  taskOpen: SQL = sql`${taskStates.phase} <> 'closed'`,
): SQL {
  return sql`${agents.validatorRecycleToken} IS NOT NULL
    AND ${agents.validatorRecycleStopConfirmedAt} IS NULL
    AND ${RECYCLE_TOKEN_SHAPE}
    AND ${taskOpen}
    AND ${noRecycleStopOwner(now)}`;
}

export interface StrandedRecycleArmingSweepResult extends RuntimeStageResult {
  /** Rows that got a replacement `runtime_stop`. */
  rearmedAgentIds: number[];
  /** Rows whose spent arming was dropped. */
  clearedAgentIds: number[];
  /** Rows whose stop was declared over because the process is unreachable. */
  confirmedAgentIds: number[];
  /** Rows buried because their runtime would not stop them. */
  retiredAgentIds: number[];
}

/**
 * Resolve a validator recycle arming that has lost its stop.
 *
 * `validator_recycle_token` set with `validator_recycle_stop_confirmed_at` NULL
 * refuses every spawn of that agent (`engine/lifecycle.ts`), and only the
 * `runtime_stop` handler's confirmation clears it. That stop can die in ways
 * the handler never sees: a compensating dispatch failure, a pre-execution
 * fence rejection killed by the dispatcher before routing, a lost lease, a
 * crash. Any of them buries the agent for good. The incident this sweep exists
 * for left a validator unspawnable while its plan validation sat `running`.
 *
 * So the owner, not the failure, is the trigger: an armed token no live stop
 * carries has nobody coming for it, and this pass gives it one. Four outcomes:
 *
 *  - `cleared`: the row has moved past the generation the token names. Whatever
 *    advanced it already fenced the doomed incarnation, which is the only thing
 *    the arming was holding the line for, so the arming is spent.
 *  - `rearmed`: the row is still at that generation and its runtime is
 *    connected. Re-arm the same stop against the row's current owner identity.
 *    With `unknown agent` confirming (`effects/runtime-stop.ts`) this
 *    terminates: the runtime either kills the process or says it never had one.
 *  - `confirmed`: the row names no runtime or no incarnation, so there is no
 *    process identity in the world to stop. Write the terminal row the
 *    confirmation would have written; the generation bump is the fence the
 *    token was waiting for. This is the repair a human ran by hand on the
 *    incident.
 *  - `retired`: every attempt was refused. The runtime holds an owner under
 *    some identity this row cannot name, so declaring the stop over would
 *    release the spawn gate on a process that is very much alive. Bury the row
 *    instead: `retireAgent` cancels its assignments, fails the validation it
 *    was running, and tells the counterpart — which is how the task finds out,
 *    rather than the silence the incident ran in.
 */
export async function sweepStrandedValidatorRecycleArmings(
  db: AppDb,
  opts: { limit?: number; runtimeId?: string | null; now?: Date } = {},
): Promise<StrandedRecycleArmingSweepResult> {
  const result: StrandedRecycleArmingSweepResult = {
    more: false,
    nextDueAt: null,
    rearmedAgentIds: [],
    clearedAgentIds: [],
    confirmedAgentIds: [],
    retiredAgentIds: [],
  };
  let cursor = 0;
  for (;;) {
    const candidates = await db
      .select({
        agent: agents,
        armedGeneration: recycleTokenGeneration,
        attemptsSpent: sql<number>`(
        SELECT count(*) FROM ${taskEffects}
        WHERE ${taskEffects.taskId} = ${agents.taskId}
          AND ${taskEffects.effectKind} = 'runtime_stop'
          AND ${taskEffects.agentId} = ${agents.id}::text
          AND ${taskEffects.payload}->>'validatorRecycleToken' = ${agents.validatorRecycleToken}
      )::int`,
      })
      .from(agents)
      .innerJoin(taskStates, eq(taskStates.taskId, agents.taskId))
      .where(
        and(
          opts.runtimeId === undefined
            ? undefined
            : opts.runtimeId === null
              ? isNull(agents.runtimeId)
              : eq(agents.runtimeId, opts.runtimeId),
          gt(agents.id, cursor),
          strandedRecycleCandidateSql(opts.now),
        ),
      )
      .orderBy(asc(agents.id))
      .limit(opts.runtimeId === undefined ? (opts.limit ?? DEFAULT_LIMIT) : 500);

    for (const { agent, armedGeneration, attemptsSpent } of candidates) {
      const token = agent.validatorRecycleToken;
      if (token === null) continue;
      // A disconnected runtime needs no branch of its own: its re-armed stop sits
      // `pending` until the socket is back, which makes it a live owner and takes
      // the row out of this sweep. Disconnection is emphatically NOT evidence the
      // process died — the engine keeps its agents across a reconnect.
      const addressable = agent.runtimeId !== null && agent.turnIncarnationId !== null;
      const branch =
        armedGeneration !== agent.executionGeneration
          ? "cleared"
          : !addressable
            ? "confirmed"
            : attemptsSpent < MAX_VALIDATOR_RECYCLE_STOP_ATTEMPTS
              ? "rearmed"
              : "retired";
      try {
        if (branch === "rearmed") await rearmValidatorRecycleStop(db, agent, token, attemptsSpent);
        else if (branch === "retired") await retireUnstoppableValidator(db, agent, token);
        else await resolveValidatorRecycleArming(db, agent, token, branch);
      } catch (err) {
        console.warn(`[stranded-agents] recycle arming ${String(agent.id)} ${branch} failed:`, err);
        continue;
      }
      // The terminal row this branch wrote is the one a confirmed stop writes,
      // so the same workspace rule applies to it. Disk hygiene never fails the
      // repair it follows.
      if (branch === "confirmed") {
        try {
          await cleanWorkspaceIfRetired(db, agent.id);
        } catch (err) {
          console.warn(`[stranded-agents] workspace clean ${String(agent.id)} failed:`, err);
        }
      }
      if (branch === "rearmed") result.rearmedAgentIds.push(agent.id);
      else if (branch === "cleared") result.clearedAgentIds.push(agent.id);
      else if (branch === "confirmed") result.confirmedAgentIds.push(agent.id);
      else result.retiredAgentIds.push(agent.id);
      logStateDecision({
        subject: "agent",
        subjectId: agent.id,
        decision: "applied",
        reason: `validator_recycle_arming_${branch}`,
        site: "stranded-agents.recycle",
        runtimeId: agent.runtimeId,
        agentId: agent.id,
        taskId: agent.taskId,
        executionGeneration: agent.executionGeneration,
        detail: {
          validator_recycle_token: token,
          armed_generation: armedGeneration,
          attempts_spent: attemptsSpent,
        },
      });
      if (branch === "rearmed") continue;
      try {
        await handleTaskQuiescence(db, agent.taskId);
      } catch (err) {
        console.warn(`[stranded-agents] task ${agent.taskId} recycle repair kick failed:`, err);
      }
    }
    if (opts.runtimeId === undefined || candidates.length < 500) break;
    cursor = candidates.at(-1)?.agent.id ?? cursor;
  }
  const clock = opts.now ? sql`${opts.now}::timestamptz` : sql`now()`;
  const expiry = sql`coalesce(${taskEffects.ambiguousAt}, ${taskEffects.updatedAt}) + interval '5 minutes'`;
  const [deadline] = await db
    .select({ due: sql<string | null>`min(${expiry})` })
    .from(taskEffects)
    .innerJoin(agents, eq(taskEffects.agentId, sql`${agents.id}::text`))
    .where(
      and(
        opts.runtimeId === undefined
          ? undefined
          : opts.runtimeId === null
            ? isNull(agents.runtimeId)
            : eq(agents.runtimeId, opts.runtimeId),
        eq(taskEffects.effectKind, "runtime_stop"),
        eq(taskEffects.state, "ambiguous"),
        isNotNull(agents.validatorRecycleToken),
        isNull(agents.validatorRecycleStopConfirmedAt),
        sql`${taskEffects.payload}->>'validatorRecycleToken' = ${agents.validatorRecycleToken}`,
        sql`${expiry} > ${clock}`,
      ),
    );
  result.nextDueAt = deadline?.due ? new Date(deadline.due) : null;
  return result;
}

/**
 * Bury a validator its runtime will not stop.
 *
 * Four refused stops mean the runtime's owner for this id is not the one the
 * row names, and no further command we can address is going to change that.
 * The row is then good for nothing: it cannot be stopped and it cannot be
 * spawned. `retireAgent` is the existing terminal action for a row nothing is
 * coming for, and it carries the task-visible half — assignments cancelled,
 * running validation failed, counterpart notified.
 *
 * The token goes with it, AFTER the retire. A retired row is resurrected only
 * by a manual Start, and leaving the arming on would meet that human with the
 * same refusal this whole change exists to remove.
 */
async function retireUnstoppableValidator(
  db: AppDb,
  agent: typeof agents.$inferSelect,
  token: string,
): Promise<void> {
  await retireAgent(db, agent, {
    reason: "validator recycle stop was refused by its runtime",
    stopReason: RECYCLE_STOP_REFUSED_REASON,
    source: "system",
  });
  const [retired] = await db.select().from(agents).where(eq(agents.id, agent.id)).limit(1);
  if (retired === undefined || !validatorRecycleStopArmed(retired)) return;
  await resolveValidatorRecycleArming(db, retired, token, "cleared");
}

/** Put the same stop back on the wire, against the row's current owner. */
async function rearmValidatorRecycleStop(
  db: AppDb,
  agent: typeof agents.$inferSelect,
  token: string,
  attemptsSpent: number,
): Promise<void> {
  const runtimeId = agent.runtimeId;
  const spawnIncarnationId = agent.turnIncarnationId;
  if (runtimeId === null || spawnIncarnationId === null) return;
  // The attempt number is in the command id so a repeat of THIS attempt is a
  // receipt replay while the next one is free to arm its own row.
  const commandId = `recycle-repair:${String(agent.id)}:${token}:${String(attemptsSpent)}`;
  await mutateTaskPresentation(
    db,
    {
      taskId: agent.taskId,
      commandId,
      kind: "recompute_projections",
      ingress: "scheduler",
      payloadHash: hashTaskStatePayload({ commandId }),
    },
    serializeProjectionMutationInput({
      effects: [
        {
          kind: "runtime_stop",
          target: String(agent.id),
          payload: { reason: "validator recycle", validatorRecycleToken: token },
          runtimeOwner: {
            runtimeId,
            agentId: String(agent.id),
            executionGeneration: agent.executionGeneration,
            spawnIncarnationId,
          },
        },
      ],
    }),
    [{ tag: "agentChanged" }],
  );
}

/**
 * Drop a spent arming, or write the terminal row the confirmation would have.
 *
 * The confirmed branch mirrors the accepted stop's own write
 * (`effects/runtime-stop.ts`): generation advanced past the doomed incarnation,
 * process identity blanked, running time closed out. It carries no authority
 * fence because there is no session to fence against. The whole reason this row
 * is here is that nothing owns its stop.
 */
async function resolveValidatorRecycleArming(
  db: AppDb,
  agent: typeof agents.$inferSelect,
  token: string,
  branch: "cleared" | "confirmed",
): Promise<void> {
  const confirmedAt = new Date();
  const runningMs =
    agent.runningMs +
    (agent.state === "working" && agent.runningSince !== null
      ? Math.max(0, confirmedAt.getTime() - agent.runningSince.getTime())
      : 0);
  const commandId = `recycle-repair-${branch}:${String(agent.id)}:${token}`;
  await mutateTaskPresentation(
    db,
    {
      taskId: agent.taskId,
      commandId,
      kind: "recompute_projections",
      ingress: "scheduler",
      payloadHash: hashTaskStatePayload({ commandId }),
    },
    serializeProjectionMutationInput({
      ownerMutations: [
        {
          ownerKind: "agent",
          ownerId: agent.id,
          expected: {
            executionGeneration: agent.executionGeneration,
            validatorRecycleToken: token,
            validatorRecycleStopConfirmedAt: null,
            ...(branch === "cleared"
              ? {}
              : {
                  state: agent.state,
                  pid: agent.pid,
                  stoppedAt: agent.stoppedAt,
                  runningMs: agent.runningMs,
                  runningSince: agent.runningSince,
                }),
          },
          changes:
            branch === "cleared"
              ? {
                  // Same key set as `expected` by owner-mutation rule: the two
                  // unchanged values are the CAS, the null is the repair.
                  executionGeneration: agent.executionGeneration,
                  validatorRecycleToken: null,
                  validatorRecycleStopConfirmedAt: null,
                }
              : {
                  executionGeneration: agent.executionGeneration + 1,
                  validatorRecycleToken: token,
                  validatorRecycleStopConfirmedAt: confirmedAt,
                  state: "unknown",
                  pid: null,
                  stoppedAt: confirmedAt,
                  runningMs,
                  runningSince: null,
                },
        },
      ],
    }),
    [{ tag: "agentChanged" }],
  );
}
