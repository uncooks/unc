import { readTaskBinding } from "@/server/git/task-repository-metadata";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { providerEventPayloadSchemaByKind } from "@/lib/provider-event-receipts";
import {
  agents,
  artifacts,
  providerEventReceipts,
  resultAttempts,
  taskEffects,
  tasks,
  taskStates,
} from "@/server/db/schema";
import {
  forgeFailureDetail,
  providerErrorCause,
  type PublicFailureCause,
} from "@/server/engine/chat-failure-copy";
import type { ChatFailureNotice, ChatFailureStageOwner } from "@/server/engine/chat-failure-events";
import { mergeabilityEpisode, sameHead } from "@/server/engine/mergeability-state";
import { isRepoNotReadyError } from "@/server/git/repo-not-ready";
import { TaskRepositoryUnavailable } from "@/server/git/task-repository";
import {
  assertSelectedBaseProvisionRecipe,
  SelectedBaseProvisionRecipeChanged,
} from "@/server/task-state/goal-base-provision-intent";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { EFFECT_INTENT_SPECS } from "@/server/task-state/effects/intents";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";

type ForgeStage = Exclude<ChatFailureNotice["stage"], "push_pr" | "goal_push_start">;

export function forgeFailureNotice(
  stage: ForgeStage,
  error: Error | undefined,
  disposition: string | undefined,
  fallback: PublicFailureCause = "provider_unavailable",
): ChatFailureNotice {
  const code = providerErrorCause(error);
  const forgeDetail = forgeFailureDetail(error);
  return {
    stage,
    cause:
      (disposition === "access" && !forgeDetail) || (error && isRepoNotReadyError(error))
        ? "access_missing"
        : code !== "unknown" || forgeDetail
          ? code
          : disposition === "ambiguous"
            ? "uncertain"
            : fallback,
    pushId: null,
    ...(forgeDetail ? { forgeDetail } : {}),
  };
}

async function readPendingReceipt(tx: AppDbOrTx, taskId: string, receiptId: string) {
  const [receipt] = await tx
    .select()
    .from(providerEventReceipts)
    .where(
      and(
        eq(providerEventReceipts.id, receiptId),
        eq(providerEventReceipts.taskId, taskId),
        eq(providerEventReceipts.resolution, "pending"),
      ),
    )
    .limit(1);
  if (!receipt || receipt.provider === "slack") return null;
  const terminal = providerEventPayloadSchemaByKind[receipt.eventKind].safeParse(
    receipt.eventPayload,
  );
  return terminal.success ? { receipt, terminal: terminal.data } : null;
}

async function readReceiptOwner(tx: AppDbOrTx, effect: TaskEffectRow) {
  const parsed = EFFECT_INTENT_SPECS.provider_merge_reconcile.payloadSchema.safeParse(
    effect.payload,
  );
  if (!parsed.success) return null;
  const payload = parsed.data;
  if (effect.target !== payload.receiptId) return null;
  const pending = await readPendingReceipt(tx, effect.taskId, payload.receiptId);
  if (pending?.receipt.ingressLifecycleSubjectKind !== "task") return null;
  const { receipt } = pending;
  const { readProviderMergeIngress } =
    await import("@/server/engine/results/provider-merge-checkpoint");
  if (receipt.eventKind === "pull_request_merged" && !(await readProviderMergeIngress(tx, receipt)))
    return null;
  if (payload.mode === "receipt") {
    if (
      !receipt.ingressLifecycleEventId ||
      effect.originKey !== `lifecycle:${receipt.ingressLifecycleEventId}`
    )
      return null;
    return { taskId: effect.taskId, agentId: null };
  }
  const { resultBindingRepairOriginKey } =
    await import("@/server/engine/results/provider-merge-reconciliation");
  if (effect.originKey !== resultBindingRepairOriginKey(receipt.id)) return null;
  const [owner] = await tx
    .select({ agentId: resultAttempts.coordinatorAgentId })
    .from(providerEventReceipts)
    .innerJoin(
      resultAttempts,
      and(eq(resultAttempts.id, payload.attemptId), eq(resultAttempts.taskId, effect.taskId)),
    )
    .where(
      and(
        eq(providerEventReceipts.id, payload.sourceReceiptId),
        eq(providerEventReceipts.resolution, "matched"),
        eq(providerEventReceipts.eventKind, "pull_request_merged"),
        eq(providerEventReceipts.taskId, effect.taskId),
        eq(providerEventReceipts.projectId, receipt.projectId),
        eq(providerEventReceipts.provider, receipt.provider),
        receipt.ingressLifecycleEventId === null
          ? isNull(providerEventReceipts.ingressLifecycleEventId)
          : eq(providerEventReceipts.ingressLifecycleEventId, receipt.ingressLifecycleEventId),
      ),
    )
    .limit(1);
  return owner ? { taskId: effect.taskId, agentId: owner.agentId } : null;
}

/** Re-read durable owner facts under the effect settlement's task prefix. */
export const forgeChatFailureOwner: ChatFailureStageOwner = async (tx, effect, notice) => {
  const taskId = effect.taskId;
  switch (effect.effectKind) {
    case "base_branch_provision": {
      const { data: payload } = EFFECT_INTENT_SPECS.base_branch_provision.payloadSchema.safeParse(
        effect.payload,
      );
      if (!payload?.bound || effect.target !== payload.branch) return null;
      const [owner] = await tx
        .select({
          task: tasks,
          state: taskStates,
        })
        .from(tasks)
        .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
        .where(eq(tasks.id, taskId))
        .limit(1);
      if (
        !owner ||
        owner.task.projectId !== payload.projectId ||
        owner.task.baseBranch !== payload.branch ||
        owner.state.phase === "closed" ||
        owner.state.cycle !== effect.originCycle
      )
        return null;
      try {
        await assertSelectedBaseProvisionRecipe(tx, owner.task, payload);
      } catch (error) {
        if (
          error instanceof SelectedBaseProvisionRecipeChanged ||
          error instanceof TaskRepositoryUnavailable
        )
          return null;
        throw error;
      }
      const [spawn] = await tx
        .select({ agentId: agents.id, payload: taskEffects.payload })
        .from(taskEffects)
        .innerJoin(
          agents,
          and(eq(agents.taskId, taskId), eq(taskEffects.agentId, sql`${agents.id}::text`)),
        )
        .where(
          and(
            eq(taskEffects.taskId, taskId),
            eq(taskEffects.effectKind, "runtime_spawn"),
            eq(taskEffects.originKey, effect.originKey),
            eq(taskEffects.originCycle, effect.originCycle),
          ),
        )
        .limit(1);
      const firstStart =
        spawn && EFFECT_INTENT_SPECS.runtime_spawn.payloadSchema.safeParse(spawn.payload);
      return { taskId, agentId: firstStart?.data?.firstStart ? (spawn?.agentId ?? null) : null };
    }
    case "repository_mergeability_probe": {
      const { data: payload } =
        EFFECT_INTENT_SPECS.repository_mergeability_probe.payloadSchema.safeParse(effect.payload);
      if (!payload) return null;
      const [owner] = await tx
        .select({ data: artifacts.refData, task: tasks, state: taskStates })
        .from(artifacts)
        .innerJoin(tasks, eq(tasks.id, artifacts.taskId))
        .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
        .where(and(eq(artifacts.id, payload.artifactId), eq(tasks.id, taskId)))
        .limit(1);
      const pin = owner && (await readTaskBinding(tx, owner.task));
      const episode = owner && mergeabilityEpisode(owner.data);
      if (
        !owner ||
        owner.state.phase === "closed" ||
        owner.state.cycle !== effect.originCycle ||
        pin?.kind !== "pinned" ||
        pin.ref.projectId !== payload.projectId ||
        pin.repoUrl !== payload.repoUrl ||
        pin.verifiedOwner.provider !== payload.provider ||
        pin.verifiedOwner.repositoryId !== payload.repoId ||
        owner.data.providerId !== payload.providerId ||
        owner.data.headBranch !== payload.branch ||
        !episode ||
        episode.probeId !== effect.id ||
        episode.generation !== payload.generation ||
        episode.observation !== payload.observation ||
        episode.targetBranch !== payload.targetBranch ||
        !sameHead(owner.data.headSha, payload.headSha)
      )
        return null;
      const [agent] = await tx
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.id, payload.agentId), eq(agents.taskId, taskId)))
        .limit(1);
      return { taskId, agentId: agent?.id ?? null };
    }
    case "repository_lineage_probe": {
      const { data: payload } =
        EFFECT_INTENT_SPECS.repository_lineage_probe.payloadSchema.safeParse(effect.payload);
      if (!payload) return null;
      const { repositoryLineageProbeOrigin } =
        await import("@/server/engine/results/repository-lineage-probe");
      if (
        effect.originKey !==
          repositoryLineageProbeOrigin(
            payload.receiptId,
            payload.candidateSha,
            payload.targetSha,
          ) ||
        effect.target !== effect.originKey
      )
        return null;
      const pending = await readPendingReceipt(tx, taskId, payload.receiptId);
      if (!pending) return null;
      const { receipt, terminal } = pending;
      if (
        terminal.terminalHeadSha !== payload.targetSha ||
        (terminal.mergeCommitSha ?? terminal.terminalHeadSha) !== payload.mergeSha
      )
        return null;
      const [parent] = await tx
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.id, payload.parentEffectId),
            eq(taskEffects.taskId, taskId),
            eq(taskEffects.effectKind, "provider_merge_reconcile"),
            eq(taskEffects.target, receipt.id),
            eq(taskEffects.originCycle, effect.originCycle),
            inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
          ),
        )
        .limit(1);
      if (!parent || !(await readReceiptOwner(tx, parent))) return null;
      const { candidatePublications } =
        await import("@/server/engine/results/provider-merge-reconciliation");
      const candidates = await candidatePublications(tx, receipt);
      if (
        candidates.length < 2 ||
        candidates.some((entry) => sameHead(entry.submittedHeadSha, terminal.terminalHeadSha)) ||
        !candidates.some(
          (entry) =>
            entry.attemptId === payload.attemptId &&
            sameHead(entry.submittedHeadSha, payload.candidateSha),
        )
      )
        return null;
      const [candidate] = await tx
        .select({ agentId: resultAttempts.coordinatorAgentId })
        .from(resultAttempts)
        .where(and(eq(resultAttempts.id, payload.attemptId), eq(resultAttempts.taskId, taskId)))
        .limit(1);
      return candidate ? { taskId, agentId: candidate.agentId } : null;
    }
    case "provider_merge_reconcile":
      return readReceiptOwner(tx, effect);
    case "commit_artifact_reconcile": {
      const { data: payload } =
        EFFECT_INTENT_SPECS.commit_artifact_reconcile.payloadSchema.safeParse(effect.payload);
      if (!payload) return null;
      const [owner] = await tx
        .select({
          agentId: agents.id,
          task: tasks,
        })
        .from(agents)
        .innerJoin(tasks, eq(tasks.id, agents.taskId))
        .where(
          and(
            eq(tasks.id, taskId),
            eq(agents.id, payload.agentId),
            eq(agents.branchName, payload.branch),
          ),
        )
        .limit(1);
      if (!owner) return null;
      const { newerCompleteReconcile, pinnedReconcileFailureBase } =
        await import("@/server/task-state/effects/commit-artifact-reconcile");
      const currentBase = await pinnedReconcileFailureBase(tx, owner.task, payload);
      if (currentBase === null) return null;
      if (
        notice.baseBranch !== undefined
          ? notice.baseBranch !== currentBase
          : payload.baseBranch !== currentBase && payload.baseBranch !== owner.task.baseBranch
      )
        return null;
      return (await newerCompleteReconcile(tx, effect)) ? null : { taskId, agentId: owner.agentId };
    }
    default:
      return null;
  }
};
