import { unsettledHandoffReturn } from "./handoff-return-inputs";
import { OutboxError } from "@/server/integrations/outbound/errors";
import { and, eq, isNull, lte, sql } from "drizzle-orm";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import { taskHandoffs, tasks, runtimes } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  armTaskNotice,
  registerOutboundNoticeKind,
} from "@/server/integrations/outbound/lifecycle";
import type {
  NoticeContext,
  NoticePresentation,
} from "@/server/integrations/outbound/notice-kinds";
import {
  authorizeRecordedHandoff,
  lockRecordedHandoffAuthority,
  HandoffRefusal,
} from "./handoff-authority";
import {
  handoffRefusalExemption,
  handoffReturnText,
  handoffTargetSlug,
  handoffWithheldText,
  dispatchHandoffReturn,
  exemptHandoffReturn,
} from "./handoff-return";
import { loadHandoffResult } from "./handoff-result";
import { EmittedSystemInputs } from "./pending-input-insert";
import type { DueWorkJob } from "@/server/scheduler/due-work";

export const handoffNoticeSchema = z.strictObject({
  handoffId: z.string().min(1),
  phase: z.enum(["queued", "started", "terminal"]),
  reason: z
    .enum([
      "project_link_removed",
      "principal_ineligible",
      "source_access_revoked",
      "target_deleted",
    ])
    .optional(),
});
export const HANDOFF_NOTICE_KINDS = [
  "handoff_created",
  "handoff_started",
  "handoff_result_returned",
  "handoff_result_withheld",
  "handoff_source_closed_again",
] as const;
export async function readHandoffNotice(tx: Tx, input: NoticeContext) {
  const data = handoffNoticeSchema.parse(input.data);
  const [row] = await tx.select().from(taskHandoffs).where(eq(taskHandoffs.id, data.handoffId));
  return row && row.sourceTaskId === input.op.taskId && row.accountId === input.op.accountId
    ? row
    : null;
}
export async function handoffRuntimeName(
  tx: Tx,
  row: typeof taskHandoffs.$inferSelect,
): Promise<string | null> {
  const [runtime] = await tx
    .select({ name: runtimes.name })
    .from(tasks)
    .innerJoin(runtimes, eq(runtimes.id, tasks.runtimeId))
    .where(eq(tasks.id, row.targetTaskIdentity))
    .limit(1);
  return runtime?.name ?? null;
}
export async function renderHandoffNotice(
  tx: Tx,
  input: NoticeContext,
): Promise<NoticePresentation> {
  const data = handoffNoticeSchema.parse(input.data);
  const row = await readHandoffNotice(tx, input);
  if (!row) throw new Error("handoff_notice_missing");
  if (input.op.payload.notice?.kind === "handoff_source_closed_again")
    return {
      text: "Source closed again before the coordinator handled the return. No further reopen is scheduled.",
    };
  if (data.reason) return { text: handoffWithheldText(data.reason) };
  if (data.phase === "terminal")
    return {
      text: await handoffReturnText(tx, row),
      result: {
        status: row.terminalStatus ?? "cancelled",
        summary: row.terminalResult?.summary ?? "Task deleted.",
      },
    };
  const runtimeName = await handoffRuntimeName(tx, row);
  return {
    text: `Development task ${await handoffTargetSlug(tx, row)}/task/${String(row.targetNumber)}: ${row.targetTitle}\n${data.phase === "started" ? "Started" : "Starting"} on ${runtimeName ?? "its runtime"}`,
  };
}
let registered = false;
export function registerHandoffNotices(): void {
  if (registered) return;
  registered = true;
  for (const kind of HANDOFF_NOTICE_KINDS) {
    const withheld = kind === "handoff_result_withheld";
    const closedAgain = kind === "handoff_source_closed_again";
    const contentFree = withheld || closedAgain;
    registerOutboundNoticeKind({
      kind,
      payloadSchema: handoffNoticeSchema,
      disclosure: contentFree ? "content_free" : "result",
      async prelock(tx, input) {
        const row = await readHandoffNotice(tx, input);
        if (row && !contentFree) {
          try {
            await lockRecordedHandoffAuthority(tx, row);
          } catch (error) {
            if (!(error instanceof HandoffRefusal)) throw error;
            throw new OutboxError("destination_unauthorized");
          }
        }
      },
      async authorize(tx, input) {
        const row = await readHandoffNotice(tx, input);
        if (!row) return false;
        const data = handoffNoticeSchema.parse(input.data);
        if (withheld) return Boolean(data.reason && row.noticeExemption === data.reason);
        if (closedAgain)
          return row.coordinatorExemption === "source_closed_again_before_consumption";
        if (
          data.reason ||
          row.noticeExemption ||
          (data.phase !== "terminal" && row.terminalTransitionId)
        )
          return false;
        try {
          await authorizeRecordedHandoff(tx, row);
          return true;
        } catch (error) {
          if (!(error instanceof HandoffRefusal)) throw error;
          return false;
        }
      },
      render: renderHandoffNotice,
    });
  }
}

/** First-start only arms source work; it never takes the source task lock under the target. */
export async function armHandoffStarted(tx: Tx, targetTaskId: string) {
  await tx
    .update(taskHandoffs)
    .set({ progressPhase: "started", noticeDueAt: new Date() })
    .where(
      and(
        eq(taskHandoffs.targetTaskId, targetTaskId),
        isNull(taskHandoffs.terminalTransitionId),
        eq(taskHandoffs.progressPhase, "queued"),
      ),
    );
}

/** Fanout is independently repairable from coordinator admission and runtime consumption. */
export async function materializeHandoffNotices(db: AppDb, id: string): Promise<void> {
  const emitted = new EmittedSystemInputs();
  await db.transaction(async (tx) => {
    const [candidate] = await tx.select().from(taskHandoffs).where(eq(taskHandoffs.id, id));
    if (!candidate) return;
    let refusal: HandoffRefusal | undefined;
    try {
      await lockRecordedHandoffAuthority(tx, candidate);
    } catch (error) {
      if (!(error instanceof HandoffRefusal)) throw error;
      refusal = error;
    }
    if (candidate.sourceTaskId)
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, candidate.sourceTaskId))
        .for(TASK_ROW_LOCK);
    const [row] = await tx.select().from(taskHandoffs).where(eq(taskHandoffs.id, id)).for("update");
    if (!row?.noticeDueAt) return;
    const phase = row.terminalTransitionId ? "terminal" : row.progressPhase;
    if (!row.sourceTaskId) {
      await tx
        .update(taskHandoffs)
        .set({ noticeDueAt: null, noticeExemption: "source_deleted" })
        .where(eq(taskHandoffs.id, id));
      return;
    }
    if (!refusal) {
      try {
        await authorizeRecordedHandoff(tx, row);
      } catch (error) {
        if (!(error instanceof HandoffRefusal)) throw error;
        refusal = error;
      }
    }
    const reason = refusal ? handoffRefusalExemption(refusal) : undefined;
    if (reason === "source_deleted") return;
    if (reason) await exemptHandoffReturn(tx, row, reason, emitted, true);
    if (phase === "terminal" && !reason) {
      const result = await loadHandoffResult(tx, row);
      if (result.waiting) {
        await tx
          .update(taskHandoffs)
          .set({ noticeDueAt: new Date(Date.now() + 30_000) })
          .where(eq(taskHandoffs.id, id));
        return;
      }
      await tx
        .update(taskHandoffs)
        .set({ terminalResult: result.result })
        .where(eq(taskHandoffs.id, id));
    }
    if (reason)
      await tx.update(taskHandoffs).set({ noticeExemption: reason }).where(eq(taskHandoffs.id, id));
    await armTaskNotice(tx, {
      taskId: row.sourceTaskId,
      originLogicalKey: row.originLogicalKey,
      transitionId: `${id}:${reason ? "withheld" : phase}`,
      ...(phase === "started" && !reason ? { previousTransitionId: `${id}:queued` } : {}),
      notice: {
        kind: reason
          ? "handoff_result_withheld"
          : phase === "terminal"
            ? "handoff_result_returned"
            : phase === "started"
              ? "handoff_started"
              : "handoff_created",
        data: { handoffId: id, phase, ...(reason ? { reason } : {}) },
      },
    });
    await tx
      .update(taskHandoffs)
      .set({
        noticeDueAt: null,
        noticePhase: phase,
      })
      .where(eq(taskHandoffs.id, id));
  });
  await emitted.publish(db);
}

function pendingTargetDeletion() {
  return and(
    sql`${taskHandoffs.tombstoneState} = 'target_deleted'`,
    unsettledHandoffReturn(),
    sql`${taskHandoffs.noticeExemption} IS DISTINCT FROM 'target_deleted'`,
  );
}

/** Deletion tombstones arm once and keep the original caller identity reserved. */
export async function repairHandoffTombstone(db: AppDb, id: string) {
  await db
    .update(taskHandoffs)
    .set({ noticeDueAt: new Date(), coordinatorNextAttemptAt: new Date() })
    .where(and(eq(taskHandoffs.id, id), pendingTargetDeletion()));
  await db
    .update(taskHandoffs)
    .set({
      terminalTransitionId: `deleted:${id}`,
      terminalStatus: "cancelled",
      returnState: "admitted",
      coordinatorNextAttemptAt: new Date(),
      noticeDueAt: new Date(),
    })
    .where(
      and(
        eq(taskHandoffs.id, id),
        isNull(taskHandoffs.targetTaskId),
        isNull(taskHandoffs.terminalTransitionId),
      ),
    );
}
function handoffReturnCandidatesSql(now: Date, limit: number) {
  // Materialize each eligibility range before applying the global id order.
  // No id-order scan needs to filter out unrelated historical handoffs.
  return sql`
    WITH coordinator_due AS MATERIALIZED (
      SELECT id FROM task_handoffs
      WHERE ${unsettledHandoffReturn()} AND coordinator_next_attempt_at <= ${now}::timestamptz
    ), notice_due AS MATERIALIZED (
      SELECT id FROM task_handoffs WHERE notice_due_at <= ${now}::timestamptz
    ), missing_target AS MATERIALIZED (
      SELECT id FROM task_handoffs WHERE target_task_id IS NULL AND terminal_transition_id IS NULL
    ), deleted_target AS MATERIALIZED (
      SELECT id FROM task_handoffs WHERE ${pendingTargetDeletion()}
    )
    SELECT id FROM coordinator_due
    UNION SELECT id FROM notice_due
    UNION SELECT id FROM missing_target
    UNION SELECT id FROM deleted_target
    ORDER BY id LIMIT ${limit}
  `;
}

export function createHandoffReturnJob(db: AppDb): DueWorkJob<{ id: string }> {
  return {
    planCases: () => [
      {
        key: "task-handoff-return:claim",
        selectiveOn: [
          "coordinator_next_attempt_at",
          "notice_due_at",
          "target_task_id",
          "tombstone_state",
        ],
        build: () => handoffReturnCandidatesSql(new Date(), 4),
      },
    ],
    name: "task-handoff-return",
    pollMs: 1000,
    concurrency: 1,
    claim: async (connection, { limit, now }) =>
      (
        await connection.execute<{ id: string }>(
          handoffReturnCandidatesSql(now ?? new Date(), limit),
        )
      ).rows,
    run: async ({ id }) => {
      await repairHandoffTombstone(db, id);
      try {
        await materializeHandoffNotices(db, id);
      } catch {
        await db
          .update(taskHandoffs)
          .set({ noticeDueAt: new Date(Date.now() + 30_000) })
          .where(and(eq(taskHandoffs.id, id), lte(taskHandoffs.noticeDueAt, new Date())));
        throw new Error("handoff_notice_materialization_failed");
      } finally {
        await dispatchHandoffReturn(db, id);
      }
      return { next: null };
    },
    complete: async () => {
      /* Each owner transaction settles its durable demand. */
    },
  };
}
