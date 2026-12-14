import { claimDueRows, mergeDueDemandSql } from "@/server/scheduler/due-work";
import { pollRetentionColumns } from "@/server/scheduler/due-work-columns";
import { schedulerAdmissionSchema } from "@/server/scheduler/admission-context";
import { z } from "zod";
import { defineDispatchPolicy } from "@/server/runtime/dispatch-policy";
import {
  schedulerAdmissionFromWitness,
  withSchedulerAdmission,
  type SchedulerAdmissionHooks,
} from "@/server/scheduler/admission";
import { reportPublicFailure } from "@/server/public-error";

import { mergeDueDemandForColumn } from "@/server/scheduler/retry-demand";
import { derivedWireCommandId } from "@/server/runtime/derived-command-id";

import { WakeupLeaseLostError } from "@/server/scheduler/wakeups";
import { SessionSupersededError, type SessionAuthority } from "@/server/runtime/session-authority";
import { interruptAgentCommand, sendRuntimeCommand } from "@/server/runtime/commands";
import { interruptAgentOutcomeSchema } from "@/server/runtime/protocol";
import { and, asc, eq, isNull, lte, or, sql } from "drizzle-orm";
import { dbNow } from "@/server/db/sql-clock";
import type { AppDb } from "@/server/db/client";
import type {
  PollEpisodeInterruptAction,
  PollEpisodeInterruptOutcome,
} from "@/server/db/json-types";
import {
  agents,
  pendingAgentInputs,
  pollGuardrailEpisodes,
  type PollGuardrailEndReason,
} from "@/server/db/schema";
import { isRuntimeConnected } from "@/server/runtime/connection";

export const POLL_GUARDRAIL_LEASE_MS = 15_000;
export const POLL_GUARDRAIL_RETENTION_DAYS = 30;
export const POLL_GUARDRAIL_MAX_RESOLVED_PER_AGENT = 100;
export const POLL_GUARDRAIL_MAX_RETENTION_DELETES = 500;

interface ClaimedEpisode {
  id: string;
  agentId: number;
  turnIncarnationId: string;
  turnEpoch: number;
  sessionId: string;
  claimToken: string;
  action: PollEpisodeInterruptAction;
}

export type PollGuardrailDbWriter = Parameters<Parameters<AppDb["transaction"]>[0]>[0] | AppDb;

/** The UPDATE that resolves an agent's active episode, returning ended ids (not executed). */
export function endActivePollGuardrailEpisodeUpdate(
  writer: PollGuardrailDbWriter,
  agentId: number,
  endReason: Extract<
    PollGuardrailEndReason,
    "pending_input" | "agent_stopped" | "reset" | "task_ended"
  >,
  now: Date,
) {
  const completedAt = now.toISOString();
  return writer
    .update(pollGuardrailEpisodes)
    .set({
      endedAt: now,
      retentionDueAt: mergeDueDemandForColumn(
        pollGuardrailEpisodes.retentionDueAt,
        sql`${new Date(now.getTime() + POLL_GUARDRAIL_RETENTION_DAYS * 86_400_000)}::timestamptz`,
      ),
      endReason,
      interruptDueAt: null,
      actions: sql`CASE
      WHEN ${pollGuardrailEpisodes.actions} -> 'interrupt' IS NOT NULL
        AND ${pollGuardrailEpisodes.actions} #>> '{interrupt,status}' IN ('pending','claimed')
      THEN jsonb_set(
        ${pollGuardrailEpisodes.actions},
        '{interrupt}',
        (${pollGuardrailEpisodes.actions} -> 'interrupt') || jsonb_build_object(
          'status', 'skipped',
          'completedAt', ${completedAt}::text,
          'outcome', 'episode_resolved'
        ),
        true
      )
      ELSE ${pollGuardrailEpisodes.actions}
    END`,
    })
    .where(
      and(
        eq(pollGuardrailEpisodes.agentId, agentId),
        isNull(pollGuardrailEpisodes.endedAt),
        sql`COALESCE(${pollGuardrailEpisodes.actions} #>> '{interrupt,status}', '') <> 'dispatching'`,
      ),
    )
    .returning({ id: pollGuardrailEpisodes.id });
}

/** Resolve an episode inside an existing owner transaction; re-rank retention only when one ended. */
export async function endActivePollGuardrailEpisodeInTransaction(
  writer: PollGuardrailDbWriter,
  agentId: number,
  endReason: Extract<
    PollGuardrailEndReason,
    "pending_input" | "agent_stopped" | "reset" | "task_ended"
  >,
): Promise<void> {
  const now = new Date();
  const ended = await endActivePollGuardrailEpisodeUpdate(writer, agentId, endReason, now);
  if (ended.length > 0) await armPollGuardrailRetention(writer, agentId, now);
}

/** Resolve an episode only while its interrupt can still be cancelled. */
export async function endActivePollGuardrailEpisode(
  db: AppDb,
  agentId: number,
  endReason: Extract<
    PollGuardrailEndReason,
    "pending_input" | "agent_stopped" | "reset" | "task_ended"
  >,
  authority?: SessionAuthority,
): Promise<void> {
  const write = (writer: PollGuardrailDbWriter) =>
    endActivePollGuardrailEpisodeInTransaction(writer, agentId, endReason);
  if (authority) await authority.runFenced(db, write);
  else await write(db);
}

/** Resolve every cancellable active episode belonging to a terminal task. */
export async function endTaskPollGuardrailEpisodes(
  db: PollGuardrailDbWriter,
  taskId: string,
): Promise<void> {
  // The owner set first: a task without episodes has nothing to end or re-arm.
  const owners = await db
    .selectDistinct({ agentId: pollGuardrailEpisodes.agentId })
    .from(pollGuardrailEpisodes)
    .where(eq(pollGuardrailEpisodes.taskId, taskId));
  if (owners.length === 0) return;
  const now = new Date();
  const completedAt = now.toISOString();
  await db
    .update(pollGuardrailEpisodes)
    .set({
      endedAt: now,
      retentionDueAt: mergeDueDemandForColumn(
        pollGuardrailEpisodes.retentionDueAt,
        sql`${new Date(now.getTime() + POLL_GUARDRAIL_RETENTION_DAYS * 86_400_000)}::timestamptz`,
      ),
      endReason: "task_ended",
      interruptDueAt: null,
      actions: sql`CASE
        WHEN ${pollGuardrailEpisodes.actions} -> 'interrupt' IS NOT NULL
          AND ${pollGuardrailEpisodes.actions} #>> '{interrupt,status}' IN ('pending','claimed')
        THEN jsonb_set(
          ${pollGuardrailEpisodes.actions},
          '{interrupt}',
          (${pollGuardrailEpisodes.actions} -> 'interrupt') || jsonb_build_object(
            'status', 'skipped',
            'completedAt', ${completedAt}::text,
            'outcome', 'episode_resolved'
          ),
          true
        )
        ELSE ${pollGuardrailEpisodes.actions}
      END`,
    })
    .where(
      and(
        eq(pollGuardrailEpisodes.taskId, taskId),
        isNull(pollGuardrailEpisodes.endedAt),
        sql`COALESCE(${pollGuardrailEpisodes.actions} #>> '{interrupt,status}', '') <> 'dispatching'`,
      ),
    );
  for (const owner of owners) await armPollGuardrailRetention(db, owner.agentId, now);
}

async function expireDispatchingEpisode(
  db: AppDb,
  now: Date,
  runtimeId?: string,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [episode] = await tx
      .select()
      .from(pollGuardrailEpisodes)
      .where(
        and(
          isNull(pollGuardrailEpisodes.endedAt),
          runtimeId
            ? sql`EXISTS (SELECT 1 FROM agents WHERE agents.id = ${pollGuardrailEpisodes.agentId} AND agents.runtime_id = ${runtimeId})`
            : undefined,
          lte(pollGuardrailEpisodes.interruptDueAt, now),
          sql`${pollGuardrailEpisodes.actions} #>> '{interrupt,status}' = 'dispatching'`,
          sql`(${pollGuardrailEpisodes.actions} #>> '{interrupt,claimExpiresAt}')::timestamptz <= ${now}::timestamptz`,
        ),
      )
      .orderBy(asc(pollGuardrailEpisodes.interruptDueAt), asc(pollGuardrailEpisodes.id))
      .limit(1)
      .for("update", { skipLocked: true });
    const episodeId = episode?.id;
    const interrupt = episode?.actions.interrupt;
    if (!episodeId || interrupt?.status !== "dispatching") return false;

    const terminal: PollEpisodeInterruptAction = {
      ...interrupt,
      status: "unconfirmed",
      completedAt: now.toISOString(),
      outcome: "confirmation_timeout",
    };
    const updated = await tx
      .update(pollGuardrailEpisodes)
      .set({
        actions: sql`jsonb_set(${pollGuardrailEpisodes.actions}, '{interrupt}', ${JSON.stringify(terminal)}::jsonb, true)`,
        interruptDueAt: null,
        endedAt: now,
        retentionDueAt: mergeDueDemandForColumn(
          pollGuardrailEpisodes.retentionDueAt,
          sql`${new Date(now.getTime() + POLL_GUARDRAIL_RETENTION_DAYS * 86_400_000)}::timestamptz`,
        ),
        endReason: "interrupt_terminal",
      })
      .where(
        and(
          eq(pollGuardrailEpisodes.id, episodeId),
          isNull(pollGuardrailEpisodes.endedAt),
          sql`${pollGuardrailEpisodes.actions} #>> '{interrupt,status}' = 'dispatching'`,
          sql`${pollGuardrailEpisodes.actions} #>> '{interrupt,claimToken}' = ${interrupt.claimToken ?? ""}`,
        ),
      )
      .returning();
    if (updated.length === 1) await armPollGuardrailRetention(tx, episode.agentId, now);
    return updated.length === 1;
  });
}

async function claimDueEpisode(
  db: AppDb,
  now: Date,
  runtimeId?: string,
): Promise<ClaimedEpisode | null> {
  return db.transaction(async (tx) => {
    const [episode] = await tx
      .select()
      .from(pollGuardrailEpisodes)
      .where(
        and(
          isNull(pollGuardrailEpisodes.endedAt),
          runtimeId
            ? sql`EXISTS (SELECT 1 FROM agents WHERE agents.id = ${pollGuardrailEpisodes.agentId} AND agents.runtime_id = ${runtimeId})`
            : undefined,
          lte(pollGuardrailEpisodes.interruptDueAt, now),
          or(
            sql`${pollGuardrailEpisodes.actions} #>> '{interrupt,status}' = 'pending'`,
            and(
              sql`${pollGuardrailEpisodes.actions} #>> '{interrupt,status}' = 'claimed'`,
              sql`(${pollGuardrailEpisodes.actions} #>> '{interrupt,claimExpiresAt}')::timestamptz <= ${now}::timestamptz`,
            ),
          ),
        ),
      )
      .orderBy(asc(pollGuardrailEpisodes.interruptDueAt), asc(pollGuardrailEpisodes.id))
      .limit(1)
      .for("update", { skipLocked: true });
    const interrupt = episode?.actions.interrupt;
    if (!episode || !interrupt) return null;
    const claimToken = crypto.randomUUID();
    const claimedAt = now.toISOString();
    const action: PollEpisodeInterruptAction = {
      ...interrupt,
      status: "claimed",
      claimToken,
      claimedAt,
      claimExpiresAt: new Date(now.getTime() + POLL_GUARDRAIL_LEASE_MS).toISOString(),
      claimAttempts: interrupt.claimAttempts + 1,
    };
    const previousStatus = interrupt.status;
    const updated = await tx
      .update(pollGuardrailEpisodes)
      .set({ actions: { ...episode.actions, interrupt: action } })
      .where(
        and(
          eq(pollGuardrailEpisodes.id, episode.id),
          isNull(pollGuardrailEpisodes.endedAt),
          sql`${pollGuardrailEpisodes.actions} #>> '{interrupt,status}' = ${previousStatus}`,
          previousStatus === "claimed"
            ? sql`${pollGuardrailEpisodes.actions} #>> '{interrupt,claimToken}' = ${interrupt.claimToken ?? ""}`
            : undefined,
        ),
      )
      .returning();
    if (updated.length === 0) return null;
    return {
      id: episode.id,
      agentId: episode.agentId,
      turnIncarnationId: episode.turnIncarnationId,
      turnEpoch: episode.turnEpoch,
      sessionId: episode.sessionId ?? "",
      claimToken,
      action,
    };
  });
}

async function finishClaim(
  db: AppDb,
  claim: ClaimedEpisode,
  args: {
    status: "applied" | "skipped" | "failed" | "unconfirmed";
    outcome: PollEpisodeInterruptOutcome;
    pendingInputCount?: number;
    error?: string;
    now?: Date;
  },
): Promise<void> {
  const completedAt = args.now ?? new Date();
  const action: PollEpisodeInterruptAction = {
    ...claim.action,
    status: args.status,
    completedAt: completedAt.toISOString(),
    outcome: args.outcome,
    ...(args.pendingInputCount !== undefined ? { pendingInputCount: args.pendingInputCount } : {}),
    ...(args.error !== undefined ? { error: args.error.slice(0, 2_048) } : {}),
  };
  await db.transaction(async (tx) => {
    const completed = await tx
      .update(pollGuardrailEpisodes)
      .set({
        actions: sql`jsonb_set(${pollGuardrailEpisodes.actions}, '{interrupt}', ${JSON.stringify(action)}::jsonb, true)`,
        interruptDueAt: null,
        endedAt: completedAt,
        retentionDueAt: mergeDueDemandForColumn(
          pollGuardrailEpisodes.retentionDueAt,
          sql`${new Date(
            completedAt.getTime() + POLL_GUARDRAIL_RETENTION_DAYS * 86_400_000,
          )}::timestamptz`,
        ),
        endReason: "interrupt_terminal",
      })
      .where(
        and(
          eq(pollGuardrailEpisodes.id, claim.id),
          isNull(pollGuardrailEpisodes.endedAt),
          sql`${pollGuardrailEpisodes.actions} #>> '{interrupt,claimToken}' = ${claim.claimToken}`,
          sql`${pollGuardrailEpisodes.actions} #>> '{interrupt,status}' = ${claim.action.status}`,
        ),
      )
      .returning({ id: pollGuardrailEpisodes.id });
    if (completed.length) await armPollGuardrailRetention(tx, claim.agentId, completedAt);
  });
}

async function dispatchClaim(
  db: AppDb,
  claim: ClaimedEpisode,
  options: PollInterruptOptions,
  now: Date,
): Promise<void> {
  const finish = (args: Parameters<typeof finishClaim>[2]) =>
    finishClaim(db, claim, { ...args, now });
  const [agent] = await db.select().from(agents).where(eq(agents.id, claim.agentId)).limit(1);
  if (!agent?.turnIncarnationId || !agent.sessionId) {
    await finish({ status: "skipped", outcome: "identity_missing" });
    return;
  }
  if (agent.turnIncarnationId !== claim.turnIncarnationId) {
    await finish({ status: "skipped", outcome: "incarnation_mismatch" });
    return;
  }
  if (agent.turnEpoch !== claim.turnEpoch) {
    await finish({ status: "skipped", outcome: "turn_mismatch" });
    return;
  }
  if (agent.sessionId !== claim.sessionId) {
    await finish({ status: "skipped", outcome: "identity_missing" });
    return;
  }
  const pendingRows = await db
    .select({ id: pendingAgentInputs.id })
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.targetAgentId, claim.agentId));
  if (pendingRows.length > 0) {
    await finish({
      status: "skipped",
      outcome: "pending_input",
      pendingInputCount: pendingRows.length,
    });
    return;
  }
  if (agent.state !== "working") {
    await finish({ status: "skipped", outcome: "agent_not_working" });
    return;
  }
  if (agent.runtimeId === null || agent.pid === null || !isRuntimeConnected(agent.runtimeId)) {
    await finish({ status: "skipped", outcome: "runtime_unavailable" });
    return;
  }
  if (agent.runtimeId !== claim.action.runtimeId || agent.pid !== claim.action.pid) {
    await finish({ status: "skipped", outcome: "identity_missing" });
    return;
  }

  const dispatchStartedAt = now.toISOString();
  const dispatchAction: PollEpisodeInterruptAction = {
    ...claim.action,
    status: "dispatching",
    dispatchStartedAt,
  };
  const claimed = await db.transaction(async (tx) =>
    tx
      .update(pollGuardrailEpisodes)
      .set({
        actions: sql`jsonb_set(${pollGuardrailEpisodes.actions}, '{interrupt}', ${JSON.stringify(dispatchAction)}::jsonb, true)`,
      })
      .where(
        and(
          eq(pollGuardrailEpisodes.id, claim.id),
          isNull(pollGuardrailEpisodes.endedAt),
          sql`${pollGuardrailEpisodes.actions} #>> '{interrupt,claimToken}' = ${claim.claimToken}`,
          sql`${pollGuardrailEpisodes.actions} #>> '{interrupt,status}' = 'claimed'`,
          sql`EXISTS (
          SELECT 1 FROM ${agents}
          WHERE ${agents.id} = ${claim.agentId}
            AND ${agents.turnIncarnationId} = ${claim.turnIncarnationId}
            AND ${agents.turnEpoch} = ${claim.turnEpoch}
            AND ${agents.sessionId} = ${claim.sessionId}
            AND ${agents.state} = 'working'
            AND ${agents.runtimeId} = ${agent.runtimeId}
            AND ${agents.pid} = ${agent.pid}
        )`,
          sql`NOT EXISTS (
          SELECT 1 FROM ${pendingAgentInputs}
          WHERE ${pendingAgentInputs.targetAgentId} = ${claim.agentId}
        )`,
        ),
      )
      .returning(),
  );
  if (!claimed[0]) {
    const pendingAfterClaim = await db
      .select({ id: pendingAgentInputs.id })
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, claim.agentId));
    await finish({
      status: "skipped",
      outcome: pendingAfterClaim.length > 0 ? "pending_input" : "episode_resolved",
      ...(pendingAfterClaim.length > 0 ? { pendingInputCount: pendingAfterClaim.length } : {}),
    });
    return;
  }
  claim.action = dispatchAction;

  try {
    const ack = await sendRuntimeCommand(
      agent.runtimeId,
      interruptAgentCommand(String(agent.id), agent.executionGeneration, {
        spawnIncarnationId: claim.turnIncarnationId,
        turnEpoch: claim.turnEpoch,
      }),
      undefined,
      options.authority,
      derivedWireCommandId(`poll-interrupt:${claim.id}`),
      undefined,
      Object.assign(
        async (dispatch: () => void) => {
          await db.transaction(async (tx) => {
            const [locked] = await tx
              .select()
              .from(agents)
              .where(eq(agents.id, agent.id))
              .for("update")
              .limit(1);
            const [episode] = await tx
              .select()
              .from(pollGuardrailEpisodes)
              .where(eq(pollGuardrailEpisodes.id, claim.id))
              .for("update")
              .limit(1);
            const [pending] = await tx
              .select({ id: pendingAgentInputs.id })
              .from(pendingAgentInputs)
              .where(eq(pendingAgentInputs.targetAgentId, agent.id))
              .limit(1);
            if (
              !locked ||
              locked.runtimeId !== agent.runtimeId ||
              locked.state !== "working" ||
              locked.pid !== agent.pid ||
              locked.sessionId !== claim.sessionId ||
              locked.turnIncarnationId !== claim.turnIncarnationId ||
              locked.turnEpoch !== claim.turnEpoch ||
              pending ||
              episode?.endedAt ||
              episode?.actions.interrupt?.claimToken !== claim.claimToken ||
              episode.actions.interrupt.status !== "dispatching"
            )
              throw new Error("Poll interrupt owner changed before send");
            await options.admission?.beforeCommit?.(tx);
            dispatch();
          });
        },
        {
          policy:
            options.admission === undefined || options.admission.witness !== undefined
              ? pollInterruptDispatchPolicy.descriptor({
                  agent: { id: agent.id, runtimeId: agent.runtimeId, pid: agent.pid },
                  claim,
                  admission: options.admission?.witness,
                })
              : undefined,
        },
      ),
    );
    const outcome = interruptAgentOutcomeSchema.parse(ack.result).status;
    await finish({
      status: outcome === "applied" ? "applied" : "skipped",
      outcome,
    });
  } catch (error) {
    if (error instanceof WakeupLeaseLostError || error instanceof SessionSupersededError)
      throw error;
    await finish({
      status: "failed",
      outcome: "ack_failed",
      error: reportPublicFailure(error, "poll-guardrails"),
    });
  }
}

export interface PollInterruptOptions {
  now?: Date;
  max?: number;
  runtimeId?: string;
  authority?: SessionAuthority;
  admission?: SchedulerAdmissionHooks;
}

/** Claim and dispatch due interrupts without allowing concurrent double-send. */
export async function sweepPollGuardrailInterrupts(
  db: AppDb,
  opts: PollInterruptOptions = {},
): Promise<number> {
  db = withSchedulerAdmission(db, opts.admission);
  const now = opts.now ?? new Date();
  const max = opts.max ?? (opts.runtimeId ? Number.MAX_SAFE_INTEGER : 25);
  let dispatched = 0;
  for (; dispatched < max; dispatched += 1) {
    if (await expireDispatchingEpisode(db, now, opts.runtimeId)) continue;
    const claim = await claimDueEpisode(db, now, opts.runtimeId);
    if (!claim) break;
    await dispatchClaim(db, claim, opts, now);
  }
  return dispatched;
}

/** Mark this agent's age deadlines and overflow victims while settling its episode. */
export async function armPollGuardrailRetention(
  writer: PollGuardrailDbWriter,
  agentId: number,
  now?: Date,
): Promise<void> {
  const at = now ? sql`${now}::timestamptz` : dbNow();
  await writer.execute(sql`WITH ranked AS (
    SELECT id, ended_at, row_number() OVER (ORDER BY ended_at DESC, id DESC) AS rank
    FROM ${pollGuardrailEpisodes} WHERE agent_id = ${agentId} AND ended_at IS NOT NULL
  ) UPDATE ${pollGuardrailEpisodes} e
    SET retention_due_at = ${mergeDueDemandSql(sql`e.retention_due_at`, sql`CASE WHEN r.rank > ${POLL_GUARDRAIL_MAX_RESOLVED_PER_AGENT} THEN ${at} ELSE r.ended_at + interval '30 days' END`, sql`e.retention_retry_not_before`, sql`e.retention_retry_gave_up_at`)}
    FROM ranked r WHERE e.id = r.id`);
}

/** A stale retention claimant cannot delete a reclaimed episode. */
export async function deleteClaimedPollGuardrailEpisode(
  db: AppDb,
  row: typeof pollGuardrailEpisodes.$inferSelect,
  _now?: Date,
): Promise<void> {
  if (!row.retentionClaimToken) return;
  await db.execute(sql`DELETE FROM ${pollGuardrailEpisodes}
    WHERE id = ${row.id} AND retention_claim_token = ${row.retentionClaimToken}
      AND ended_at IS NOT NULL
      AND coalesce(actions #>> '{interrupt,status}', '') NOT IN ('pending','claimed','dispatching')`);
}

/** Explicit maintenance entry point uses the same claimed-row protocol. */
export async function retainPollGuardrailEpisodes(db: AppDb, now?: Date): Promise<void> {
  const rows = await claimDueRows(db, {
    ...pollRetentionColumns,
    now,
    limit: POLL_GUARDRAIL_MAX_RETENTION_DELETES,
    extraPredicate: sql`${pollGuardrailEpisodes.endedAt} IS NOT NULL AND coalesce(${pollGuardrailEpisodes.actions} #>> '{interrupt,status}', '') NOT IN ('pending','claimed','dispatching')`,
  });
  for (const row of rows) await deleteClaimedPollGuardrailEpisode(db, row, now);
}

const pollInterruptDispatchPolicy = defineDispatchPolicy(
  "poll-interrupt",
  z.object({
    agent: z.object({
      id: z.number().int(),
      runtimeId: z.string(),
      pid: z.number().int().nullable(),
    }),
    claim: z.object({
      id: z.string(),
      sessionId: z.string(),
      turnIncarnationId: z.string(),
      turnEpoch: z.number().int(),
      claimToken: z.string(),
    }),
    admission: schedulerAdmissionSchema.optional(),
  }),
  async (context, { agent, claim, admission: witness }, dispatch) => {
    const admission = witness ? schedulerAdmissionFromWitness(context.db, witness) : undefined;
    const db = withSchedulerAdmission(context.db, admission);

    await db.transaction(async (tx) => {
      await context.authority.assertHeld(tx);
      const [locked] = await tx
        .select()
        .from(agents)
        .where(eq(agents.id, agent.id))
        .for("update")
        .limit(1);
      const [episode] = await tx
        .select()
        .from(pollGuardrailEpisodes)
        .where(eq(pollGuardrailEpisodes.id, claim.id))
        .for("update")
        .limit(1);
      const [pending] = await tx
        .select({ id: pendingAgentInputs.id })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, agent.id))
        .limit(1);
      if (
        !locked ||
        locked.runtimeId !== agent.runtimeId ||
        locked.state !== "working" ||
        locked.pid !== agent.pid ||
        locked.sessionId !== claim.sessionId ||
        locked.turnIncarnationId !== claim.turnIncarnationId ||
        locked.turnEpoch !== claim.turnEpoch ||
        pending ||
        episode?.endedAt ||
        episode?.actions.interrupt?.claimToken !== claim.claimToken ||
        episode.actions.interrupt.status !== "dispatching"
      )
        throw new Error("Poll interrupt owner changed before send");
      await admission?.beforeCommit?.(tx);
      dispatch?.();
    });
  },
);
