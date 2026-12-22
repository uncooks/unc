import {
  nextStrandedIdleTodosDeadline,
  nudgeStrandedIdleTodosAgent,
} from "@/server/engine/incomplete-todos-nudge";
import { NORMAL_RUNTIME_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { isRetryEnabledSql, quotaAutoResumeForProjectSql } from "@/server/db/agent-retry";
import type { AppDb } from "@/server/db/client";
import { withoutJit } from "@/server/db/jit";
import { drainPendingInputsForRuntime } from "@/server/engine/delivery";
import { defaultDormancyDeps, runDormancySweep } from "@/server/engine/dormancy";
import {
  idleAgentProcessDeadlineSql,
  runIdleAgentParkStage,
} from "@/server/engine/idle-agent-park";
import { sweepAbandonedWorkerDreams } from "@/server/engine/lifecycle";
import {
  maybeFireLongIdleWorkersNudge,
  nextLongIdleWorkersDeadline,
} from "@/server/engine/long-idle-workers";
import { sweepPendingInputCancellations } from "@/server/engine/pending-input-cancellations";
import {
  sweepLostPendingInputDeliveries,
  sweepOwnerlessPendingInputs,
} from "@/server/engine/pending-input-outbox";
import { sweepPollGuardrailInterrupts } from "@/server/engine/poll-guardrails";
import { resumeRetryParkedAgent } from "@/server/engine/scheduled-dispatch";
import {
  maybeFireStaleBlockerNudge,
  nextStaleBlockersDeadline,
} from "@/server/engine/stale-blocker-nudge";
import {
  sweepStrandedAgents,
  sweepStrandedValidatorRecycleArmings,
} from "@/server/engine/stranded-agents";
import { sweepDeferredValidationAdmissions } from "@/server/engine/validation-rounds";
import { connectedRuntimeIdsDb } from "@/server/runtime/presence";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { reconcileRuntimeEffectOwner } from "@/server/task-state/effects/routing";
import { probeBeforeRuntimeSlotWake } from "@/server/task-state/runtime-slot-wake";
import { withSpan } from "@/server/tracing";
import { sql, type SQL } from "drizzle-orm";
import { registerRuntimePlanCase } from "./runtime-plan-cases";
import { runtimeAdmissionHooks, withSchedulerAdmission } from "./admission";
import {
  probeRuntimeMaintenance,
  probeRuntimeSlotRelease,
  runtimeEffectDeadlineSql,
  runtimeEffectPageSql,
  type MaintenanceProbe,
} from "./runtime-probes";
import { runRuntimeRetryPass, runRuntimeSlotReleasePass, type SchedulerRuntimeDeps } from "./tick";
import type {
  RuntimePassDeps,
  RuntimePassResult,
  RuntimeStage,
  RuntimeStageContext,
  RuntimeStageResult,
} from "./types";
import { runUsageProbeStage } from "./usage-probe";
import { assertWakeupLease, type ClaimedWakeup } from "./wakeups";

export function earliestDeadline(...dates: (Date | null | undefined)[]): Date | null {
  let earliest: Date | null = null;
  for (const date of dates) if (date && (!earliest || date < earliest)) earliest = date;
  return earliest;
}

async function tickDeps(
  context: RuntimeStageContext,
  deps: Partial<RuntimePassDeps>,
): Promise<SchedulerRuntimeDeps> {
  const connected =
    context.connectedRuntimeIds ??
    new Set(await connectedRuntimeIdsDb(context.db, { now: context.now }));
  return {
    db: context.db,
    runtimeId: context.runtimeId,
    now: () => context.now,
    isRuntimeConnected: (id) => connected.has(id),
    log: deps.log,
    resumeRetryParked: async (db, input) =>
      resumeRetryParkedAgent(db, {
        ...input,
        admission: runtimeAdmissionHooks(context),
        now: await refreshRuntimePassNow(context),
      }),
    nudgeLongIdleWorkers: async (db, input) => {
      await maybeFireLongIdleWorkersNudge(
        withSchedulerAdmission(db, runtimeAdmissionHooks(context)),
        input.taskId,
        await refreshRuntimePassNow(context),
      );
    },
    nudgeStaleBlockers: async (db, input) => {
      await maybeFireStaleBlockerNudge(
        withSchedulerAdmission(db, runtimeAdmissionHooks(context)),
        input.taskId,
        await refreshRuntimePassNow(context),
      );
    },
    nudgeStrandedIdleTodos: async (db, input) => {
      await nudgeStrandedIdleTodosAgent(
        withSchedulerAdmission(db, runtimeAdmissionHooks(context)),
        input.agentId,
      );
    },
  };
}

async function runtimeRepairs(
  context: RuntimeStageContext,
  probe: MaintenanceProbe,
): Promise<RuntimeStageResult> {
  const db = withSchedulerAdmission(context.db, runtimeAdmissionHooks(context));
  const options = async () => ({
    runtimeId: context.runtimeId,
    now: await refreshRuntimePassNow(context),
  });
  const handledRecipients = new Set<number>();
  const idle: RuntimeStageResult = { more: false, nextDueAt: null };
  const results: RuntimeStageResult[] = [
    probe.cancellations
      ? await sweepPendingInputCancellations(db, {
          ...(await options()),
          authority: context.authority,
        })
      : { more: false, nextDueAt: probe.cancellationsAt },
    probe.lostDeliveries
      ? await sweepLostPendingInputDeliveries(db, await options())
      : { more: false, nextDueAt: probe.lostDeliveriesAt },
    probe.ownerless
      ? await sweepOwnerlessPendingInputs(db, { ...(await options()), handledRecipients })
      : idle,
    probe.drain
      ? await drainPendingInputsForRuntime(db, context.runtimeId, { handledRecipients })
      : idle,
    probe.stranded ? await sweepStrandedAgents(db, await options()) : idle,
    probe.recycleArmings ? await sweepStrandedValidatorRecycleArmings(db, await options()) : idle,
    probe.deferredValidations ? await sweepDeferredValidationAdmissions(db, await options()) : idle,
  ];
  if (!probe.effects)
    return {
      more: results.some((result) => result.more),
      ...(results.some((result) => result.continuation) ? { continuation: true } : {}),
      nextDueAt: earliestDeadline(...results.map((result) => result.nextDueAt), probe.effectsAt),
    };
  let after: string | null = null;
  // Completed effects are bounded progress, so a self re-armed pass yields without backoff.
  let completed = 0;
  for (;;) {
    await refreshRuntimePassNow(context);
    const { rows: effects }: { rows: { id: string }[] } = await withoutJit(db, (tx) =>
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Read the indexed effect candidates.
      tx.execute<{ id: string }>(runtimeEffectPageSql(context, after)),
    );
    if (effects.length)
      completed += (
        await runEffectSweep(context.db, {
          effectIds: effects.map((effect) => effect.id),
          limit: effects.length,
          lane: "runtime",
          kinds: NORMAL_RUNTIME_EFFECT_KINDS,
          runtimeId: context.runtimeId,
          localSessions: [
            {
              runtimeId: context.runtimeId,
              connectionId: context.authority.connectionId,
              activeConnectionSeq: context.authority.activeConnectionSeq,
            },
          ],
          // The database clock is read by each lease statement, so a long sweep
          // never leases from a stale instant.
          now: context.leaseNow ? () => refreshRuntimePassNow(context) : undefined,
          claimAdmission: runtimeAdmissionHooks(context),
          reconciliationProvider: reconcileRuntimeEffectOwner,
        })
      ).completed;
    const last = effects.at(-1);
    if (!last || effects.length < 500) break;
    after = last.id;
  }
  await refreshRuntimePassNow(context);
  const deadlines = await withoutJit(db, (tx) =>
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Effect deadline read only.
    tx.execute<{ due: string | null }>(runtimeEffectDeadlineSql(context)),
  );
  return {
    more: results.some((result) => result.more),
    ...(completed > 0 || results.some((result) => result.continuation)
      ? { continuation: true }
      : {}),
    nextDueAt: earliestDeadline(
      ...results.map((result) => result.nextDueAt),
      deadlines.rows[0]?.due ? new Date(deadlines.rows[0].due) : null,
    ),
  };
}

async function runtimeMaintenanceStage(context: RuntimeStageContext): Promise<RuntimeStageResult> {
  // Availability-only slot wakes need no owner fence. Probe before waking so
  // the maintenance decision cannot see this pass's newly available effects.
  const probe = await context.db.transaction((tx) =>
    probeBeforeRuntimeSlotWake(tx, context.runtimeId, (readTx) =>
      probeRuntimeMaintenance(context, readTx),
    ),
  );
  const repairs = await runtimeRepairs(context, probe);
  const dreams = probe.abandonedDreams
    ? await sweepAbandonedWorkerDreams(
        withSchedulerAdmission(context.db, runtimeAdmissionHooks(context)),
        {
          runtimeId: context.runtimeId,
          now: await refreshRuntimePassNow(context),
          authority: context.authority,
        },
      )
    : { more: false, nextDueAt: null };
  const usage = probe.usageProbe
    ? await runUsageProbeStage(context)
    : { more: false, nextDueAt: null };
  const idle = probe.idlePark
    ? await runIdleAgentParkStage(
        context.db,
        context.runtimeId,
        await refreshRuntimePassNow(context),
        runtimeAdmissionHooks(context),
        context.connectedRuntimeIds,
      )
    : { more: false, nextDueAt: probe.idleParkAt };
  if (probe.pollGuardrails)
    await sweepPollGuardrailInterrupts(context.db, {
      now: await refreshRuntimePassNow(context),
      runtimeId: context.runtimeId,
      admission: runtimeAdmissionHooks(context),
      authority: context.authority,
    });
  await refreshRuntimePassNow(context);
  return {
    more: repairs.more,
    ...(repairs.continuation ? { continuation: true } : {}),
    nextDueAt: earliestDeadline(
      repairs.nextDueAt,
      dreams.nextDueAt,
      idle.nextDueAt,
      usage.nextDueAt,
    ),
  };
}

export function runtimeFutureDeadlineSql(
  context: Pick<RuntimeStageContext, "runtimeId" | "passStartedAt">,
) {
  const { runtimeId, passStartedAt } = context;
  const clock = sql`${passStartedAt}::timestamptz`;
  const claimExpiry = sql`(e.actions #>> '{interrupt,claimExpiresAt}')::timestamptz`;
  return sql`
    SELECT least(
      (SELECT agents.retry_not_before FROM agents
        JOIN tasks retry_task ON retry_task.id = agents.task_id
        WHERE agents.runtime_id = ${runtimeId}
          AND agents.retry_not_before > ${clock}
          AND state IN ('errored','unknown') AND error_type IS DISTINCT FROM 'execution_repo_invalidated'
          AND error_type IS DISTINCT FROM 'nudge_loop'
          AND NOT (agents.stop_reason = 'retired' AND agents.intentional_stop_at IS NOT NULL)
          AND ${isRetryEnabledSql("agents", quotaAutoResumeForProjectSql(sql`retry_task.project_id`))}
        ORDER BY agents.retry_not_before LIMIT 1),
      (SELECT min(interrupt.due) FROM agents a
        CROSS JOIN LATERAL (SELECT ${claimExpiry} AS due FROM poll_guardrail_episodes e
          WHERE e.agent_id = a.id AND e.ended_at IS NULL AND ${claimExpiry} > ${clock}
            AND e.actions #>> '{interrupt,status}' IN ('claimed','dispatching') LIMIT 1) interrupt
        WHERE a.runtime_id = ${runtimeId}),
      (SELECT e.interrupt_due_at FROM poll_guardrail_episodes e
        WHERE e.ended_at IS NULL AND e.interrupt_due_at > ${clock}
          AND EXISTS (SELECT 1 FROM agents a WHERE a.id = e.agent_id AND a.runtime_id = ${runtimeId})
        ORDER BY e.interrupt_due_at LIMIT 1),
      (SELECT usage_probe_due_at FROM runtimes WHERE id = ${runtimeId} AND usage_probe_due_at > ${clock})
    )::text AS due
  `;
}

function runtimeFutureWithIdleSql(
  context: Pick<RuntimeStageContext, "runtimeId" | "passStartedAt" | "now">,
): SQL {
  return sql`SELECT future.due, idle.due AS "idleDue"
    FROM (${runtimeFutureDeadlineSql(context)}) future
    CROSS JOIN (${idleAgentProcessDeadlineSql(context.runtimeId, context.now)}) idle`;
}

registerRuntimePlanCase(
  "runtime-pass:future-deadlines",
  () => {
    const now = new Date("2030-01-01T00:00:00Z");
    return runtimeFutureWithIdleSql({
      runtimeId: "due-work-plan-runtime",
      passStartedAt: now,
      now,
    });
  },
  [
    "agents.runtime_id",
    "agents.retry_not_before",
    "agents.runtime_idle_since",
    "agents.idle_rest_input_grace_until",
    "poll_guardrail_episodes.agent_id",
    "poll_guardrail_episodes.interrupt_due_at",
  ],
);

/** Recompute future facts so an immediate producer wake cannot erase a deadline. */
export async function runtimeFutureDeadline(
  context: RuntimeStageContext,
): Promise<RuntimeStageResult> {
  const rows = await context.db.execute<{ due: string | null; idleDue: string | null }>(
    runtimeFutureWithIdleSql(context),
  );
  return {
    more: false,
    nextDueAt: earliestDeadline(
      rows.rows[0]?.due ? new Date(rows.rows[0].due) : null,
      rows.rows[0]?.idleDue ? new Date(rows.rows[0].idleDue) : null,
    ),
  };
}

/**
 * The pass clock. An injected clock is sampled here; the database clock
 * advances through each admission transaction's lease check, so this issues
 * no statement.
 */
export function refreshRuntimePassNow(context: RuntimeStageContext): Promise<Date> {
  if (context.leaseNow) context.now = context.leaseNow();
  return Promise.resolve(context.now);
}

/**
 * Under Playwright (`E2E_DB=pglite|postgres`) and vitest the periodic dormancy sweep
 * stands down, as worktree sweep and task retention do. Dormancy specs drive the
 * park through the injected-clock `e2e.runDormancySweep` procedure and
 * `runDormancySweep` directly, and a concurrent periodic pass would park tasks
 * and bump entity versions underneath them.
 */
function periodicDormancyEnabled(): boolean {
  return !e2eFixturesEnabled() && process.env.NODE_ENV !== "test";
}

export async function runRuntimePass(
  wakeup: ClaimedWakeup,
  deps: { db: AppDb } & Partial<RuntimePassDeps>,
): Promise<RuntimePassResult> {
  return withSpan("scheduler.runtime.pass", { "runtime.id": wakeup.runtimeId }, async () => {
    const context: RuntimeStageContext = {
      db: deps.db,
      runtimeId: wakeup.runtimeId,
      lane: wakeup.lane,
      leaseToken: wakeup.leaseToken,
      authority: sessionAuthority(
        wakeup.runtimeId,
        wakeup.claimedConnectionId,
        wakeup.claimedConnectionSeq,
      ),
      passStartedAt: wakeup.claimedAt,
      leaseNow: deps.now,
      now: deps.now ? deps.now() : wakeup.claimedAt,
    };
    // The one pass-level fence. Every later write is fenced by its own
    // admission transaction, whose lease check also advances the clock.
    await context.db.transaction(async (tx) => {
      await context.authority.assertHeld(tx);
      const now = await assertWakeupLease(tx, context.runtimeId, context.leaseToken, {
        now: context.leaseNow?.(),
      });
      if (!context.leaseNow) context.now = now;
    });
    context.connectedRuntimeIds = new Set(
      await connectedRuntimeIdsDb(context.db, { now: context.now }),
    );
    const queueDeps = await tickDeps(context, deps);
    const stages: readonly RuntimeStage[] = deps.stages ?? [
      runtimeMaintenanceStage,
      async (ctx) => {
        const dormancyDeps = periodicDormancyEnabled()
          ? { ...defaultDormancyDeps, now: () => ctx.now, log: deps.log }
          : null;
        const probe = await probeRuntimeSlotRelease(ctx, dormancyDeps);
        await runRuntimeSlotReleasePass(queueDeps, probe);
        await refreshRuntimePassNow(ctx);
        // An empty dormancy probe leaves only its deadline, which the probe read.
        const dormancy =
          dormancyDeps && probe.dormancy
            ? await runDormancySweep(
                withSchedulerAdmission(ctx.db, runtimeAdmissionHooks(ctx)),
                dormancyDeps,
                { runtimeId: ctx.runtimeId, connectedRuntimeIds: ctx.connectedRuntimeIds },
              )
            : { more: false, nextDueAt: probe.dormancyAt };
        return {
          more: dormancy.more,
          // A scan that ran may have moved its deadline, so it is read again.
          nextDueAt: earliestDeadline(
            dormancy.nextDueAt,
            probe.longIdleWorkers
              ? await nextLongIdleWorkersDeadline(ctx.db, ctx.runtimeId, ctx.now)
              : probe.longIdleWorkersAt,
            probe.staleBlockers
              ? await nextStaleBlockersDeadline(ctx.db, ctx.runtimeId, ctx.now)
              : probe.staleBlockersAt,
            probe.strandedIdleTodos
              ? await nextStrandedIdleTodosDeadline(ctx.db, ctx.runtimeId, ctx.now)
              : probe.strandedIdleTodosAt,
          ),
        };
      },
      async () => {
        await runRuntimeRetryPass(queueDeps);
        return { more: false, nextDueAt: null };
      },
      runtimeFutureDeadline,
    ];
    let nextDueAt: Date | null = null;
    let more = false;
    let continuation = false;
    for (const [index, stage] of stages.entries()) {
      await refreshRuntimePassNow(context);
      await deps.beforeStage?.(index + 1, context);
      const outcome = await withSpan(
        "scheduler.runtime.stage",
        {
          "runtime.id": context.runtimeId,
          "stage.index": index + 1,
          "stage.name": stage.name || String(index + 1),
        },
        () => stage(context),
      );
      await deps.afterStage?.(index + 1, outcome, context);
      more ||= outcome.more;
      continuation ||= outcome.continuation === true;
      nextDueAt = earliestDeadline(nextDueAt, outcome.nextDueAt);
    }
    await refreshRuntimePassNow(context);
    return {
      more,
      ...(continuation ? { continuation: true } : {}),
      nextDueAt: more
        ? context.now
        : nextDueAt
          ? new Date(Math.max(nextDueAt.getTime(), context.now.getTime()))
          : null,
      selfRearm:
        more || context.selfRearmed === true || (nextDueAt !== null && nextDueAt <= context.now),
    };
  });
}
