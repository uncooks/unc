import { childTransitionCompanion, insertChildTransitionCompanion } from "./child-transition";
import { NORMAL_RUNTIME_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
/* oxlint-disable unc/no-owner-write-outside-task-boundary */
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { and, eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import {
  agents,
  projects,
  resultAttempts,
  taskResults,
  taskStates,
  tasks,
  validationRounds,
  validations,
  taskEffects,
} from "@/server/db/schema";
import { formatResultAttemptRef } from "@/lib/unc-ref";
import { formatPlanRevisionRefById } from "@/server/engine/plan-refs";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import { requestPendingInputDrain } from "@/server/engine/delivery";
import { ensureAgentRunningForPendingInput } from "@/server/engine/dormancy-wake";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";

const PREFIX = "validation_cancellation:";
type Round = typeof validationRounds.$inferSelect;

export function parseValidationCancellationRepairKey(
  key: string,
): { roundId: string; standalone: boolean } | null {
  if (!key.startsWith(PREFIX)) return null;
  const [roundId, kind, ...rest] = key.slice(PREFIX.length).split(":");
  return roundId && rest.length === 0 && (kind === "standalone" || kind === "ordinary")
    ? { roundId, standalone: kind === "standalone" }
    : null;
}

export async function validationCancellationHeader(
  db: AppDb | Tx,
  round: Round,
  reason: string,
  standalone = false,
): Promise<string> {
  const [project] = await db
    .select({ slug: projects.slug })
    .from(projects)
    .where(eq(projects.id, round.projectId))
    .limit(1);
  if (!project) throw new Error("validation cancellation project missing");
  let target: string | null = null;
  if (round.targetKind === "plan" && round.planId !== null) {
    target = await formatPlanRevisionRefById(db, {
      projectId: round.projectId,
      projectSlug: project.slug,
      taskId: round.taskId,
      planId: round.planId,
    });
  } else if (round.attemptId !== null) {
    const [attempt] = await db
      .select({ number: taskResults.number, attempt: resultAttempts.attemptNumber })
      .from(resultAttempts)
      .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
      .where(eq(resultAttempts.id, round.attemptId))
      .limit(1);
    if (attempt) target = formatResultAttemptRef(project.slug, attempt.number, attempt.attempt);
  }
  if (target === null) throw new Error("validation cancellation target missing");
  return [
    `Validation round ${round.id} cancelled for ${target}.`,
    `Reason: ${reason}`,
    ...(standalone
      ? [
          "Automatic validation is off, the automatic re-verification cutoff advanced, and findings owned by the cancelled round were closed.",
        ]
      : []),
    "Cancellation grants no validation approval. Read the current target before choosing the next action.",
  ].join("\n");
}

export async function armValidationCancellationNoticeInTransaction(
  tx: Tx,
  round: Round,
  standalone: boolean,
): Promise<void> {
  const [state] = await tx
    .select({ cycle: taskStates.cycle })
    .from(taskStates)
    .where(eq(taskStates.taskId, round.taskId))
    .limit(1);
  if (!state) throw new Error("validation cancellation task state missing");
  await armOriginKeyEffects(
    tx,
    {
      taskId: round.taskId,
      originCycle: state.cycle,
      originKey: stableTaskEffectOriginKey("validation_cancellation", round.id),
    },
    preallocateEffectIntents([
      {
        kind: "db_repair",
        target: round.taskId,
        payload: { repairKey: `${PREFIX}${round.id}:${standalone ? "standalone" : "ordinary"}` },
      },
    ]),
  );
}

/** Reserve the notice and its receipt together. Dispatch follows commit. */
export async function reportValidationCancellation(
  db: AppDb,
  taskId: string,
  identity: { roundId: string; standalone: boolean },
): Promise<void> {
  const [preview] = await db
    .select()
    .from(validationRounds)
    .where(and(eq(validationRounds.id, identity.roundId), eq(validationRounds.taskId, taskId)))
    .limit(1);
  if (preview?.status !== "cancelled" || preview.noticeSentAt !== null) return;
  const [goaliePass] = await db
    .select({ agentId: validations.requestedByAgentId })
    .from(validations)
    .where(and(eq(validations.roundId, preview.id), eq(validations.requesterKind, "goalie")))
    .limit(1);
  const coordinator = goaliePass ? null : await getCoordinatorAgentForTask(db, taskId);
  const targetId = goaliePass?.agentId ?? coordinator?.id ?? null;
  const [targetPreview] =
    targetId === null ? [] : await db.select().from(agents).where(eq(agents.id, targetId)).limit(1);
  if (targetId !== null && !targetPreview) {
    throw new Error("validation cancellation delivery agent missing");
  }
  const recipientTaskId = targetPreview?.taskId ?? taskId;
  const inserted = await db.transaction(async (tx) => {
    const taskIds = [...new Set([recipientTaskId, taskId])];
    let recipientClosedForInputs = false;
    // A goal recipient owns the parent prefix; its child is locked second.
    for (const ownerTaskId of taskIds) {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, ownerTaskId))
        // oxlint-disable-next-line unc/parent-first-task-locks -- The recipient task (the goal for a goalie pass) is first by construction.
        .for(TASK_ROW_LOCK);
      const [state] = await tx
        .select({ outcome: taskStates.outcome })
        .from(taskStates)
        .where(eq(taskStates.taskId, ownerTaskId))
        .for("update");
      if (ownerTaskId === recipientTaskId) {
        // Success/abandoned closes terminally remove the recipient's pending inputs.
        recipientClosedForInputs = state?.outcome === "success" || state?.outcome === "abandoned";
      }
    }
    const [target] =
      targetId === null || recipientClosedForInputs
        ? []
        : await tx
            .select()
            .from(agents)
            .where(and(eq(agents.id, targetId), eq(agents.taskId, recipientTaskId)))
            .for("update")
            .limit(1);
    const [round] = await tx
      .select()
      .from(validationRounds)
      .where(and(eq(validationRounds.id, preview.id), eq(validationRounds.taskId, taskId)))
      .for("update")
      .limit(1);
    if (round?.status !== "cancelled" || round.noticeSentAt !== null) return null;
    if (recipientClosedForInputs) {
      await tx
        .update(validationRounds)
        .set({ noticeSentAt: new Date() })
        .where(eq(validationRounds.id, round.id));
      return null;
    }
    if (targetId === null) throw new Error("validation cancellation delivery owner missing");
    if (!target) return null;
    const id = `validation-round:${round.id}:settlement`;
    const body = await validationCancellationHeader(
      tx,
      round,
      round.settlementReason ?? "No reason recorded.",
      identity.standalone,
    );
    const pending = await insertPendingAgentInput(
      tx,
      {
        id,
        taskId: target.taskId,
        targetAgentId: target.id,
        kind: "validation_settlement",
        payload: body,
        refId: round.id,
        notificationId: id,
      },
      { emit: { kind: "validation_settlement" } },
    );
    await tx
      .update(validationRounds)
      .set({ noticeSentAt: new Date() })
      .where(eq(validationRounds.id, round.id));
    const companion =
      pending.row && goaliePass && target.taskId !== taskId
        ? await insertChildTransitionCompanion(
            tx,
            target.taskId,
            childTransitionCompanion(taskId, id, { transition: "validation_stopped" }),
          )
        : undefined;
    return { pending, companion, id, targetId: target.id };
  });
  if (!inserted) return;
  if (inserted.pending.event) await publishInsertedTaskEvent(db, inserted.pending.event);
  if (inserted.companion) await publishInsertedTaskEvent(db, inserted.companion);
  await ensureAgentRunningForPendingInput(db, inserted.id);
  await requestPendingInputDrain(db, inserted.targetId, { kind: "dispatch" });
}

export async function dispatchValidationCancellationNotices(
  db: AppDb,
  taskId: string,
): Promise<void> {
  const effects = await db
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, taskId),
        eq(taskEffects.effectKind, "db_repair"),
        eq(taskEffects.state, "pending"),
        sql`${taskEffects.payload}->>'repairKey' LIKE ${`${PREFIX}%`}`,
      ),
    );
  if (effects.length === 0) return;

  await runEffectSweep(db, {
    kinds: NORMAL_RUNTIME_EFFECT_KINDS,
    effectIds: effects.map((e) => e.id),
    limit: effects.length,
  });
}
