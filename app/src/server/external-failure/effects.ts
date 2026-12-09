import { externalEffectRetryOperation } from "@/server/task-state/effects/external-retry";
import { EFFECT_SEMANTICS } from "@/lib/task-state/effects";
import { and, eq } from "drizzle-orm";
import { taskEffects } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { recheckEffectExecution } from "@/server/task-state/effects/pre-execution";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import { effectRetryReset } from "@/server/task-state/effects/retry-state";
import { linkBlockedWork, requireExternalCauseId } from "./cause";
import type { ExternalAdmission } from "./types";

type Effect = typeof taskEffects.$inferSelect;
type EffectGate = (tx: AppDbOrTx, effect: Effect, now: Date) => Promise<ExternalAdmission | null>;
const gates = new Map<string, EffectGate>();
/** @public Provider effect integrations install their DB-only pre-claim gate here. */
export function registerExternalEffectAdmission(kind: string, gate: EffectGate): () => void {
  const previous = gates.get(kind);
  gates.set(kind, gate);
  return () => {
    if (previous) gates.set(kind, previous);
    else gates.delete(kind);
  };
}
export function hasExternalEffectAdmission(kind: string): boolean {
  return gates.has(kind);
}
export async function prepareExternalEffectAdmission(
  tx: AppDbOrTx,
  effect: Effect,
  now: Date,
): Promise<ExternalAdmission | null> {
  const { ensureExternalEffectsRegistered } = await import("@/server/task-state/effects/external");
  ensureExternalEffectsRegistered();
  const admission = (await gates.get(effect.effectKind)?.(tx, effect, now)) ?? null;
  if (admission && !admission.blocked) {
    const firstFailedAt =
      admission.firstFailedAt ??
      (externalEffectRetryOperation(effect.retryLastError) !== null
        ? null
        : effect.retryFirstFailedAt);
    if (firstFailedAt?.getTime() !== effect.retryFirstFailedAt?.getTime()) {
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Admission callers hold the complete task/state/effect prefix before seeding the effective deadline.
      await tx
        .update(taskEffects)
        .set({ retryFirstFailedAt: firstFailedAt })
        .where(eq(taskEffects.id, effect.id));
    }
  }
  if (admission?.blocked)
    await linkBlockedWork(
      tx,
      requireExternalCauseId(admission),
      { workKind: "task_effects", workId: effect.id, taskId: effect.taskId },
      now,
    );
  return admission;
}

/** @public Call under the owner settlement boundary; only exact external-blocked dead work can revive. */
export async function unblockExternalEffect(
  tx: AppDbOrTx,
  effectId: string,
  now: Date,
): Promise<boolean> {
  const [row] = await tx
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.id, effectId),
        eq(taskEffects.state, "dead"),
        eq(taskEffects.retryLastError, "external_cause_blocked"),
      ),
    )
    .for("update", { skipLocked: true });
  if (
    !row ||
    row.ambiguousAt ||
    (row.attemptState === "dispatched" && EFFECT_SEMANTICS[row.effectKind].retry !== "free")
  )
    return false;
  const applicability = await recheckEffectExecution(tx, row);
  if (applicability.outcome !== "approved") return false;
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Authorized external unblock retains exact owner checks before changing retry metadata.
  await tx
    .update(taskEffects)
    .set(effectRetryReset)
    .where(
      and(
        eq(taskEffects.id, row.id),
        eq(taskEffects.state, "dead"),
        eq(taskEffects.retryLastError, "external_cause_blocked"),
      ),
    );
  return (
    (await rearmEffect(tx, row.id, { now, reset: true, predicate: eq(taskEffects.state, "dead") }))
      .length > 0
  );
}
