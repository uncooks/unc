import { eq, sql } from "drizzle-orm";
import {
  RESULT_MERGE_AUTHORITY_LOST_MESSAGE,
  RESULT_MERGE_IN_PROGRESS_MESSAGE,
} from "@/lib/result-command-attempt";
import type { AppDb } from "@/server/db/client";
import { resultMemberMergeCommands, taskEffects } from "@/server/db/schema";
import {
  acceptAndMergeResultInTransaction,
  handleResultMemberMergeEffect,
  loadCommittedMemberMergeResult,
  type MemberAcceptAndMergeInput,
  type MemberAcceptAndMergeHooks,
} from "@/server/engine/results/member-merge";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import { EFFECT_HANDLERS } from "@/server/task-state/effects/routing";

/** Exercise settlement explicitly; browser admission is tested separately. */
export async function settleReservedMemberMerge(
  db: AppDb,
  input: MemberAcceptAndMergeInput,
  hooks: MemberAcceptAndMergeHooks & {
    afterCommandReserved?: () => Promise<void>;
    afterEffectLeased?: () => Promise<void>;
  } = {},
) {
  const admitted = await db.transaction((tx) => acceptAndMergeResultInTransaction(tx, input));
  assertReservedMemberMerge(admitted);
  await hooks.afterCommandReserved?.();
  if (admitted.command.state === "committed")
    return loadCommittedMemberMergeResult(db, admitted.command.id);
  if (!admitted.effectId) throw new Error(RESULT_MERGE_AUTHORITY_LOST_MESSAGE);
  await rearmEffect(db, admitted.effectId, { predicate: eq(taskEffects.state, "pending") });
  const failure: { error: string | null; waited: boolean } = { error: null, waited: false };
  const sweep = await runEffectSweep(db, {
    effectIds: [admitted.effectId],
    handlers: {
      ...EFFECT_HANDLERS,
      result_member_merge: async (effect) => {
        // Gate the command claim only after the dispatcher owns the effect lease.
        await hooks.afterEffectLeased?.();
        const outcome = await handleResultMemberMergeEffect(db, effect, hooks);
        if (outcome.outcome === "retryable" || outcome.outcome === "compensated")
          failure.error = outcome.error;
        if (outcome.outcome === "wait_deferred") failure.waited = true;
        return outcome;
      },
    },
  });
  if (failure.error) throw new Error(failure.error);
  if (!sweep.claimed && (await memberMergeHandedOff(db, admitted.effectId, admitted.command.id)))
    return loadCommittedMemberMergeResult(db, admitted.command.id);
  if (!sweep.claimed) {
    const [effect] = await db
      .select({
        id: taskEffects.id,
        state: taskEffects.state,
        availableAt: taskEffects.availableAt,
        retryNotBefore: taskEffects.retryNotBefore,
        retryGaveUpAt: taskEffects.retryGaveUpAt,
        attempts: taskEffects.attempts,
        leaseExpiresAt: taskEffects.leaseExpiresAt,
        due: sql<boolean>`greatest(${taskEffects.availableAt}, ${taskEffects.retryNotBefore}) <= now()`,
      })
      .from(taskEffects)
      .where(eq(taskEffects.id, admitted.effectId));
    throw new Error(RESULT_MERGE_IN_PROGRESS_MESSAGE, {
      cause: { effectId: admitted.effectId, effect: effect ?? null },
    });
  }
  if (failure.waited) {
    await assertMemberMergeAwaitsDocumentApplication(db, admitted.effectId, admitted.command.id);
    return null;
  }
  return loadCommittedMemberMergeResult(db, admitted.command.id);
}

/**
 * One statement reads the merge effect, its command and the live document
 * applications on the command's attempt, so a concurrent application commit is
 * observed wholly before or wholly after its atomic handoff.
 */
async function readMemberMergeHandoff(db: AppDb, effectId: string, commandRowId: string) {
  const [row] = await db
    .select({
      effect: taskEffects.state,
      command: resultMemberMergeCommands.state,
      applications: sql<number>`(
        SELECT count(*)::int FROM task_effects application
        WHERE application.task_id = ${resultMemberMergeCommands.taskId}
          AND application.effect_kind = 'result_document_apply'
          AND application.target = ${resultMemberMergeCommands.attemptId}
          AND application.state IN ('pending', 'leased', 'ambiguous')
      )`,
    })
    .from(taskEffects)
    .innerJoin(resultMemberMergeCommands, eq(resultMemberMergeCommands.id, commandRowId))
    .where(eq(taskEffects.id, effectId));
  return row;
}

/** The document application committed the command and completed its merge effect. */
async function memberMergeHandedOff(db: AppDb, effectId: string, commandRowId: string) {
  const row = await readMemberMergeHandoff(db, effectId, commandRowId);
  return row?.effect === "succeeded" && row.command === "committed";
}

/**
 * A merge handed to its Result's document application: the merge effect waits
 * `pending`, its command is `reconciling`, and a live document application on
 * the exact attempt will commit it. A concurrent application may already have
 * finished the handoff: the command is committed and the effect succeeded.
 */
export async function assertMemberMergeAwaitsDocumentApplication(
  db: AppDb,
  effectId: string,
  commandRowId: string,
) {
  const row = await readMemberMergeHandoff(db, effectId, commandRowId);
  const handedOff = row?.effect === "succeeded" && row.command === "committed";
  const waiting =
    row?.effect === "pending" && row.command === "reconciling" && row.applications === 1;
  if (!handedOff && !waiting)
    throw new Error("member merge did not hand off to a live document application", {
      cause: row,
    });
}

/** Settlement fixtures require a merge reservation rather than a document recovery refusal. */
export function assertReservedMemberMerge(
  admission: Awaited<ReturnType<typeof acceptAndMergeResultInTransaction>>,
): asserts admission is Exclude<
  Awaited<ReturnType<typeof acceptAndMergeResultInTransaction>>,
  { recoveryEffectId: string }
> {
  if ("recoveryEffectId" in admission)
    throw new Error(
      "Fixture requested document application recovery instead of a merge reservation",
    );
}
