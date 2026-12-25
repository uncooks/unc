import { REMOVAL_FORK_HOLD_MS } from "./agent-data-removal";
import { and, asc, desc, eq, isNull, lte, min, sql } from "drizzle-orm";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import {
  accounts,
  agentDataRemovals,
  agents,
  forkSpawnAttempts,
  gitPushRequests,
  projects,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import {
  removeAgentCommand,
  removeCheckoutCommand,
  sendRuntimeCommand,
} from "@/server/runtime/commands";
import { CommandNotDispatchedError } from "@/server/runtime/command-errors";
import { defineDispatchPolicy } from "@/server/runtime/dispatch-policy";
import { removeAgentResultSchema, removeCheckoutResultSchema } from "@/server/runtime/protocol";
import { SessionSupersededError } from "@/server/runtime/session-authority";
import type { RuntimeStageContext } from "@/server/scheduler/types";
import { assertWakeupLease, WakeupLeaseLostError } from "@/server/scheduler/wakeups";
import { sanitizeEffectDiagnostic } from "@/server/task-state/effects/sanitize";
import { wakeFailedAgentDataRemoval } from "./agent-data-removal-settlement";
import { holdClosureReviewDream } from "./closure-review-dream";

type RemovalRow = typeof agentDataRemovals.$inferSelect;
type RemovalResult = z.infer<typeof removeCheckoutResultSchema>;
type ServicePass = Pick<
  RuntimeStageContext,
  "db" | "runtimeId" | "authority" | "leaseToken" | "leaseNow"
>;

const REMOVAL_ACK_TIMEOUT_MS = 90_000;
const REMOVAL_PASS_SEND_BUDGET_MS = 60_000;
const REMOVAL_SEND_WIDTH = 2;
const REMOVAL_HELD_RETRY_MS = 10_000;
const REMOVAL_RETRY_SOON_MS = 60_000;
const REMOVAL_FAILURE_RETRY_MS = 60 * 60_000;
const REMOVAL_ERROR_LIMIT = 1024;
const REMOVAL_FAILURE = "Runtime could not remove agent data";
const clockSql = (now?: Date) => (now ? sql`${now}::timestamptz` : dbNow());

export async function removalHeld(db: AppDb, row: RemovalRow, now?: Date): Promise<boolean> {
  const clock = clockSql(now);
  const [owner] = await db
    .select({
      taskId: agents.taskId,
      held: sql<boolean>`(
      (
        ${row.createdAt}::timestamptz + make_interval(secs => ${REMOVAL_FORK_HOLD_MS / 1000}) > ${clock}
        AND EXISTS (SELECT 1 FROM ${forkSpawnAttempts}
          WHERE ${forkSpawnAttempts.taskId} = ${agents.taskId}
            AND ${forkSpawnAttempts.sourceAgentId} = ${agents.id}
            AND ${forkSpawnAttempts.runtimeId} = ${row.runtimeId}
            AND (${forkSpawnAttempts.state} = 'dispatching'
              OR (${forkSpawnAttempts.state} IN ('waiting_slot', 'reissue_pending')
                AND EXISTS (SELECT 1 FROM ${taskStates} WHERE ${taskStates.taskId} = ${agents.taskId}
                  AND ${taskStates.phase} <> 'closed')))
            AND ${forkSpawnAttempts.createdAt} + make_interval(secs => ${REMOVAL_FORK_HOLD_MS / 1000}) > ${clock})
      ) OR EXISTS (
        SELECT 1 FROM ${gitPushRequests}
        LEFT JOIN ${taskEffects} ON ${taskEffects.id} = ${gitPushRequests.ownerEffectId}
        CROSS JOIN LATERAL (
          SELECT coalesce(${gitPushRequests.credentialFence}->'checkout',
                          ${taskEffects.payload}->'sshExecution') AS owner
        ) checkout
        WHERE ${gitPushRequests.taskId} = ${agents.taskId}
          AND ${gitPushRequests.coordinatorAgentId} = ${agents.id}
          AND ${gitPushRequests.runtimeId} = ${row.runtimeId}
          AND ${gitPushRequests.state} IN ('dispatching', 'awaiting_result', 'running')
          AND ${gitPushRequests.sendAttempts} > 0
          AND ${gitPushRequests.dispatchInstanceId} IS NOT NULL
          AND ${gitPushRequests.deadlineAt} > ${clock}
          AND checkout.owner->>'worktreePath' = ${agents.worktreePath}
          AND checkout.owner->>'expectedExecutionGeneration' = ${agents.executionGeneration}::text
          AND checkout.owner->>'expectedSpawnIncarnationId' = ${agents.turnIncarnationId}
      )
    )`,
    })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(accounts, eq(accounts.id, projects.accountId))
    .where(
      and(
        eq(agents.id, row.agentId),
        eq(agents.runtimeId, row.runtimeId),
        isNull(accounts.deletionStartedAt),
      ),
    );
  if (!owner) return false;
  return (
    owner.held ||
    (row.scope === "checkout" &&
      (await holdClosureReviewDream(db, {
        agentId: row.agentId,
        taskId: owner.taskId,
        createdAt: row.createdAt,
        runtimeId: row.runtimeId,
        now,
      })))
  );
}

const removalDispatchPolicy = defineDispatchPolicy(
  "agent-data-removal",
  z.strictObject({
    id: z.uuid(),
    runtimeId: z.string(),
    agentId: z.int().positive(),
    scope: z.enum(["checkout", "agent"]),
    leaseToken: z.string(),
    now: z.date().optional(),
  }),
  async ({ db, authority, command }, args, dispatch) => {
    if (!dispatch) return;
    if (
      authority.runtimeId !== args.runtimeId ||
      command?.type !== (args.scope === "agent" ? "RemoveAgent" : "RemoveCheckout") ||
      command.agentId !== args.agentId
    )
      throw new CommandNotDispatchedError("Removal dispatch owner mismatch");
    const result = await authority.runFenced(db, async (tx) => {
      const [row] = await tx
        .select({ id: agentDataRemovals.id })
        .from(agentDataRemovals)
        .where(
          and(
            eq(agentDataRemovals.id, args.id),
            eq(agentDataRemovals.runtimeId, args.runtimeId),
            eq(agentDataRemovals.agentId, args.agentId),
            eq(agentDataRemovals.scope, args.scope),
            lte(agentDataRemovals.retryAt, clockSql(args.now)),
          ),
        )
        .for("update");
      if (!row) return false;
      const now = await assertWakeupLease(tx, args.runtimeId, args.leaseToken, {
        lane: "service",
        now: args.now,
      });
      await tx
        .update(agentDataRemovals)
        .set({
          attemptedAt: now,
          lastError: null,
          retryAt: new Date(now.getTime() + REMOVAL_ACK_TIMEOUT_MS + REMOVAL_RETRY_SOON_MS),
        })
        .where(eq(agentDataRemovals.id, row.id));
      dispatch();
      return true;
    });
    if (result !== true)
      throw new SessionSupersededError("Removal is no longer due on this session");
  },
);

async function rescheduleRemoval(
  pass: ServicePass,
  row: RemovalRow,
  delay: number,
  lastError: string | null,
) {
  const persisted = await pass.authority.runFenced(pass.db, async (tx) => {
    const [current] = await tx
      .select({ id: agentDataRemovals.id })
      .from(agentDataRemovals)
      .where(eq(agentDataRemovals.id, row.id))
      .for("update");
    if (!current) return "gone";
    const now = await assertWakeupLease(tx, pass.runtimeId, pass.leaseToken, {
      lane: "service",
      now: pass.leaseNow?.(),
    });
    await tx
      .update(agentDataRemovals)
      .set({
        retryAt: new Date(now.getTime() + delay),
        lastError,
      })
      .where(eq(agentDataRemovals.id, row.id));
    return "rescheduled";
  });
  if (persisted === undefined) throw new SessionSupersededError();
  return persisted === "rescheduled";
}

async function sendRemoval(
  pass: ServicePass,
  row: RemovalRow,
  onDone: (row: RemovalRow, result: RemovalResult) => Promise<void>,
  deadline?: number,
): Promise<void> {
  if (deadline !== undefined && Date.now() >= deadline) return;
  const held = await removalHeld(pass.db, row, pass.leaseNow?.());
  const remaining = deadline === undefined ? REMOVAL_ACK_TIMEOUT_MS : deadline - Date.now();
  if (remaining <= 0) return;
  if (held) {
    await rescheduleRemoval(pass, row, REMOVAL_HELD_RETRY_MS, row.lastError);
    return;
  }
  let result: RemovalResult;
  try {
    const command =
      row.scope === "agent" ? removeAgentCommand(row.agentId) : removeCheckoutCommand(row.agentId);
    const bounds: [requiredCapability?: string, deadline?: number] =
      deadline === undefined ? [] : [undefined, deadline];
    const ack = await sendRuntimeCommand(
      pass.runtimeId,
      command,
      Math.min(REMOVAL_ACK_TIMEOUT_MS, remaining),
      pass.authority,
      undefined,
      undefined,
      removalDispatchPolicy.fence(
        { db: pass.db, authority: pass.authority, command },
        {
          id: row.id,
          runtimeId: row.runtimeId,
          agentId: row.agentId,
          scope: row.scope,
          leaseToken: pass.leaseToken,
          now: pass.leaseNow?.(),
        },
      ),
      ...bounds,
    );
    result = (row.scope === "agent" ? removeAgentResultSchema : removeCheckoutResultSchema).parse(
      ack.result,
    );
  } catch (error) {
    if (error instanceof WakeupLeaseLostError) throw error;
    if (deadline !== undefined && Date.now() >= deadline) return;
    console.warn("[agent-data-removal] runtime command did not finish", {
      runtimeId: row.runtimeId,
      agentId: row.agentId,
      id: row.id,
      error: sanitizeEffectDiagnostic(error instanceof Error ? error : String(error)),
    });
    await rescheduleRemoval(pass, row, REMOVAL_RETRY_SOON_MS, null);
    return;
  }
  if (result.done) {
    await onDone(row, result);
    return;
  }
  if (deadline !== undefined && Date.now() >= deadline) return;
  const reported = result.error?.trim();
  const problem = sanitizeEffectDiagnostic(
    reported === "" ? REMOVAL_FAILURE : (reported ?? REMOVAL_FAILURE),
  ).slice(0, REMOVAL_ERROR_LIMIT);
  if (result.retrySoon) {
    console.warn("[agent-data-removal] runtime will retry", {
      runtimeId: row.runtimeId,
      agentId: row.agentId,
      id: row.id,
      error: problem,
    });
  }
  const updated = await rescheduleRemoval(
    pass,
    row,
    result.retrySoon ? REMOVAL_RETRY_SOON_MS : REMOVAL_FAILURE_RETRY_MS,
    result.retrySoon ? null : problem,
  );
  if (updated && !result.retrySoon) await wakeFailedAgentDataRemoval(pass.db, row);
}

export async function sendAgentDataRemovals(
  pass: ServicePass,
  onDone: (row: RemovalRow, result: RemovalResult) => Promise<void>,
  options?: { deadline: number; width: number; order: "checkout-first" },
): Promise<boolean> {
  const stopStartingAt = options?.deadline ?? Date.now() + REMOVAL_PASS_SEND_BUDGET_MS;
  const checkout = sql<boolean>`EXISTS (
    SELECT 1 FROM ${agents}
    WHERE ${agents.id} = ${agentDataRemovals.agentId}
      AND ${agents.runtimeId} = ${agentDataRemovals.runtimeId}
      AND ${agents.worktreePath} <> ''
  )`;
  let processed = false;
  while (Date.now() < stopStartingAt) {
    const rows = await pass.db
      .select()
      .from(agentDataRemovals)
      .where(
        and(
          eq(agentDataRemovals.runtimeId, pass.runtimeId),
          lte(agentDataRemovals.retryAt, clockSql(pass.leaseNow?.())),
        ),
      )
      .orderBy(
        ...(options?.order === "checkout-first" ? [desc(checkout)] : []),
        desc(agentDataRemovals.wanted),
        asc(agentDataRemovals.retryAt),
        asc(agentDataRemovals.id),
      )
      .limit(options?.width ?? REMOVAL_SEND_WIDTH);
    if (!rows.length || (options && Date.now() >= stopStartingAt)) break;
    const settled = await Promise.allSettled(
      rows.map((row) => sendRemoval(pass, row, onDone, options?.deadline)),
    );
    processed = true;
    for (const result of settled) {
      if (result.status === "rejected") throw result.reason;
    }
  }
  return processed;
}

export async function nextAgentDataRemovalDueAt(
  db: AppDb,
  runtimeId: string,
): Promise<Date | null> {
  const [row] = await db
    .select({ due: min(agentDataRemovals.retryAt) })
    .from(agentDataRemovals)
    .where(eq(agentDataRemovals.runtimeId, runtimeId));
  return row?.due ?? null;
}
