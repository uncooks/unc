import { lockEffectFailurePrefixes } from "@/server/engine/chat-failure-events";
import { requestRuntimeSlotWake } from "@/server/task-state/runtime-slot-wake";
import { startOwnerEffectChanged } from "./start-owner";
import {
  armMemoryRetentionAfterPinRelease,
  isMemoryRetentionPinEffect,
} from "@/server/engine/memory/stage-retention";
import { eq, sql } from "drizzle-orm";
import { wakeResultPublicationsAfterGoalOwner } from "./goal-publication-owner";
import type { AppDb } from "@/server/db/client";
import { taskEffects, resultMemberMergeCommands } from "@/server/db/schema";
import { RowLockBusyError } from "@/server/db/row-lock-busy";
import { ExternalCauseBusyError } from "@/server/external-failure/mutation-busy";
import { bumpResultCards } from "@/server/db/result-card-bumps";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import type { TaskEntityDependencySource } from "@/server/task-state/entity-dependencies";
import type { Tx } from "@/server/task-state/tx";
import type { TaskEffectRow } from "./claim";

export function settlementSources(
  effect: TaskEffectRow,
  agentOwnerChanged = false,
  after?: TaskEffectRow,
  startOwnerRelevant = true,
): readonly TaskEntityDependencySource[] {
  if (
    agentOwnerChanged &&
    (effect.effectKind === "runtime_spawn" ||
      effect.effectKind === "runtime_wake" ||
      effect.effectKind === "runtime_stop")
  )
    return startOwnerRelevant && startOwnerEffectChanged(effect, after)
      ? ["agents", "task_effects.start_owner"]
      : ["agents"];
  if (startOwnerRelevant && startOwnerEffectChanged(effect, after))
    return ["task_effects.start_owner"];
  if (effect.effectKind === "runtime_input") return ["task_effects.runtime_input"];
  // The Result view reads "Applying changes" from the unsettled effect.
  if (effect.effectKind === "result_document_apply") return ["task_effects"];
  // `reviewChecksPending` reads the unsettled publication.
  if (effect.effectKind === "result_publish") return ["task_effects"];
  return [];
}

/** Terminal document-apply settlement asks Result cards to leave "Applying changes". */
async function bumpCardsForSettledDocumentApply(tx: Tx, effect: TaskEffectRow): Promise<void> {
  if (effect.effectKind !== "result_document_apply") return;
  const [settled] = await tx
    .select({ state: taskEffects.state })
    .from(taskEffects)
    .where(eq(taskEffects.id, effect.id))
    .limit(1);
  if (!settled || settled.state === "pending" || settled.state === "leased") return;
  await bumpResultCards(tx, effect.target);
}

interface EffectMutation {
  outcome: string;
  agentOwnerChanged?: boolean;
  effect?: TaskEffectRow;
  startOwnerRelevant?: boolean;
}

/** Lock task owners before effect rows and publish only committed settlement changes. */
export async function settleEffectOwnerMutations<T extends EffectMutation>(
  db: AppDb,
  effects: readonly TaskEffectRow[],
  mutate: (tx: Tx, effect: TaskEffectRow) => Promise<T>,
  options: { noWait?: boolean } = {},
): Promise<T[]> {
  if (effects.length === 0) return [];
  const boundary = productionTaskEntityMutationBoundary(db);
  const taskIds = effects.map((effect) => effect.taskId);
  return boundary.settle(
    db.transaction(async (tx) => {
      await lockEffectFailurePrefixes(tx, effects, options);
      const settleOwners = async (ownerTx: Tx) => {
        const value: T[] = [];
        const targets = [];
        for (const effect of effects) {
          if (effect.effectKind === "result_member_merge")
            await ownerTx
              .select({ id: resultMemberMergeCommands.id })
              .from(resultMemberMergeCommands)
              .where(eq(resultMemberMergeCommands.id, effect.target))
              .for("update");
          const result = await mutate(ownerTx, effect);
          value.push(result);
          let clearedGoalOwnerWait = false;
          if (result.outcome === "applied") {
            if (effect.effectKind === "agent_spawn_request") {
              const [terminal] = await ownerTx
                .select({ state: taskEffects.state })
                .from(taskEffects)
                .where(eq(taskEffects.id, effect.id));
              if (terminal?.state === "succeeded" || terminal?.state === "dead") {
                const [owner] = (
                  await ownerTx.execute<{ runtimeId: string | null }>(
                    sql`SELECT coalesce(t.runtime_id,a.runtime_id) AS "runtimeId" FROM agents a JOIN tasks t ON t.id=a.task_id WHERE a.task_id=${effect.taskId} AND a.id::text=split_part(${effect.target},':',1)`,
                  )
                ).rows;
                if (owner?.runtimeId) await requestRuntimeSlotWake(ownerTx, owner.runtimeId);
              }
            }
            if (effect.runtimeId && ["runtime_spawn", "runtime_wake"].includes(effect.effectKind)) {
              const terminal =
                result.effect ??
                (
                  await ownerTx
                    .select()
                    .from(taskEffects)
                    .where(eq(taskEffects.id, effect.id))
                    .limit(1)
                )[0];
              if (terminal?.state === "succeeded" || terminal?.state === "dead")
                await requestRuntimeSlotWake(ownerTx, effect.runtimeId);
            }
            await bumpCardsForSettledDocumentApply(ownerTx, effect);
            ({ clearedDiagnostic: clearedGoalOwnerWait } =
              await wakeResultPublicationsAfterGoalOwner(ownerTx, effect));
            if (isMemoryRetentionPinEffect(effect.effectKind)) {
              const [settled] = await ownerTx
                .select({ state: taskEffects.state })
                .from(taskEffects)
                .where(eq(taskEffects.id, effect.id));
              if (settled?.state === "succeeded" || settled?.state === "dead")
                await armMemoryRetentionAfterPinRelease(ownerTx, effect.taskId);
            }
          }
          targets.push({
            taskId: effect.taskId,
            armDueWork: result.outcome === "applied",
            sources:
              result.outcome === "applied"
                ? [
                    ...settlementSources(
                      effect,
                      result.agentOwnerChanged,
                      result.effect,
                      result.startOwnerRelevant,
                    ),
                    ...(clearedGoalOwnerWait ? (["task_effects"] as const) : []),
                  ]
                : [],
          });
        }
        return { value, targets };
      };
      return boundary.mutateBatchInTransaction(tx, taskIds, settleOwners, undefined, options);
    }),
    taskIds,
  );
}

/**
 * Settle one candidate in its own transaction. A busy account cause fence rolls
 * back only this candidate, logs contention and returns null. With `noWait` a
 * held project or task lock does the same instead of waiting. Every other error
 * propagates, including a busy row the settlement itself meets.
 */
export async function settleEffectCandidate<T extends EffectMutation>(
  db: AppDb,
  candidate: TaskEffectRow,
  options: { site: string; noWait?: boolean },
  mutate: (tx: Tx, effect: TaskEffectRow) => Promise<T>,
): Promise<T | null> {
  const progress = { ownersLocked: false };
  try {
    const [result] = await settleEffectOwnerMutations(
      db,
      [candidate],
      (tx, effect) => {
        progress.ownersLocked = true;
        return mutate(tx, effect);
      },
      { noWait: options.noWait },
    );
    if (!result) throw new Error("effect settlement returned no result");
    return result;
  } catch (error) {
    const ownerBusy = options.noWait && !progress.ownersLocked && error instanceof RowLockBusyError;
    if (!ownerBusy && !(error instanceof ExternalCauseBusyError)) throw error;
    console.warn("[task-effect] contention_waiting", {
      effectId: candidate.id,
      effectKind: candidate.effectKind,
      site: options.site,
    });
    return null;
  }
}

export async function settleEffectOwnerMutation<T extends EffectMutation>(
  db: AppDb,
  effect: TaskEffectRow,
  mutate: (tx: Tx) => Promise<T>,
): Promise<T> {
  const [result] = await settleEffectOwnerMutations(db, [effect], mutate);
  if (!result) throw new Error("effect settlement returned no result");
  return result;
}

/**
 * An opted-in handler's owner transaction: the effect's task owner (plus
 * `taskIds`) locked first, its settlement sources declared and due work armed
 * with the completion the handler commits through its execution fence.
 */
export async function runEffectOwnerTransaction<T>(
  db: AppDb,
  effect: TaskEffectRow,
  mutate: (tx: Tx) => Promise<T>,
  options: {
    taskIds?: readonly string[];
    sources?: readonly TaskEntityDependencySource[];
  } = {},
): Promise<T> {
  const boundary = productionTaskEntityMutationBoundary(db);
  const taskIds = [...new Set([effect.taskId, ...(options.taskIds ?? [])])];
  return boundary.settle(
    db.transaction((tx) =>
      boundary.mutateBatchInTransaction(tx, taskIds, async (ownerTx) => ({
        value: await mutate(ownerTx),
        targets: [
          {
            taskId: effect.taskId,
            armDueWork: true,
            sources: [...settlementSources(effect), ...(options.sources ?? [])],
          },
        ],
      })),
    ),
    taskIds,
  );
}
