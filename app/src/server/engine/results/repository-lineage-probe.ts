import { lockProjectCoverage } from "@/server/git/remote-connection";
import { readTaskExecutionRepository } from "@/server/git/task-repository";
import {
  prepareExecutionFetchCredential,
  assertExecutionCredentialFences,
} from "@/server/git/remote-credentials";
import { forgeFailureNotice } from "@/server/engine/chat-failure-stages/forge";
import { reportPublicFailure } from "@/server/public-error";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import {
  withExternalEffect,
  effectExternalFailure,
  ExternalEffectLeaseLostError,
} from "@/server/task-state/effects/external";
import { z } from "zod";
import { defineDispatchOwnerPolicy } from "@/server/runtime/dispatch-policy";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { sameVerifiedGitRepository } from "@/server/git/verified-repository-owner";
import { parseProviderEventPayload } from "@/lib/provider-event-receipts";
import type { Tx } from "@/server/task-state/tx";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  projects,
  providerEventReceipts,
  resultAttempts,
  runtimes,
  taskEffects,
  tasks,
} from "@/server/db/schema";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import { EFFECT_INTENT_SPECS } from "@/server/task-state/effects/intents";
import {
  completeEffect,
  lockActiveEffectLeaseForCommit,
  lockEffectLeaseForSend,
  renewLease,
} from "@/server/task-state/effects/lease";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import type { EffectHandlerResult } from "@/server/task-state/effects/routing";
import {
  inspectRepositoryMergeLineage,
  INSPECT_MERGE_TIMEOUT_MS,
  RepositoryEvidenceStageAbortedError,
} from "./repository-evidence";
import {
  type Publication,
  type Receipt,
  assertProbeCandidate,
} from "./provider-merge-reconciliation";

export function repositoryLineageProbeOrigin(
  receiptId: string,
  candidateSha: string,
  targetSha: string,
) {
  const hash = createHash("sha256")
    .update(JSON.stringify([receiptId, candidateSha, targetSha]))
    .digest("hex");
  return stableTaskEffectOriginKey("repository_lineage_probe", hash);
}

/** Unknown evidence parks the walk at its first unproven candidate. */
export async function readOrArmRepositoryLineageProbe(
  db: AppDb,
  parent: TaskEffectRow,
  receipt: Receipt,
  publication: Publication,
): Promise<"ancestor" | "not_ancestor" | "unknown" | "lost_lease"> {
  const receiptPayload = parseProviderEventPayload(receipt.eventKind, receipt.eventPayload);
  const originKey = repositoryLineageProbeOrigin(
    receipt.id,
    publication.submittedHeadSha,
    receiptPayload.terminalHeadSha,
  );
  return db.transaction(async (tx) => {
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, parent.taskId))
      .for(TASK_ROW_LOCK);
    const lease = await lockActiveEffectLeaseForCommit(tx, {
      id: parent.id,
      leaseToken: parent.leaseToken ?? "",
    });
    if (lease.outcome === "lost_lease") return "lost_lease";
    const [existing] = await tx
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, parent.taskId),
          eq(taskEffects.originKey, originKey),
          eq(taskEffects.effectKind, "repository_lineage_probe"),
        ),
      )
      .limit(1);
    if (existing) {
      if (existing.state === "succeeded" && existing.result && "verdict" in existing.result)
        return existing.result.verdict;
      // Burial and compensation contain no evidence. A new attempt may obtain it.
      if (existing.state === "dead" || existing.state === "succeeded") {
        await rearmEffect(tx, existing.id, {
          reset: true,
          predicate: inArray(taskEffects.state, ["dead", "succeeded"]),
        });
      }
      return "unknown";
    }
    const [owner] = await tx
      .select({ task: tasks, agent: agents })
      .from(resultAttempts)
      .innerJoin(tasks, eq(tasks.id, resultAttempts.taskId))
      .leftJoin(agents, eq(agents.id, resultAttempts.coordinatorAgentId))
      .where(and(eq(resultAttempts.id, publication.attemptId), eq(tasks.id, parent.taskId)))
      .limit(1);
    if (!owner) return "unknown";
    await armOriginKeyEffects(
      tx,
      { taskId: parent.taskId, originCycle: parent.originCycle, originKey },
      preallocateEffectIntents([
        {
          kind: "repository_lineage_probe",
          target: originKey,
          payload: {
            parentEffectId: parent.id,
            receiptId: receipt.id,
            candidateSha: publication.submittedHeadSha,
            targetSha: receiptPayload.terminalHeadSha,
            mergeSha: receiptPayload.mergeCommitSha ?? receiptPayload.terminalHeadSha,
            attemptId: publication.attemptId,
          },
        },
      ]),
    );
    return "unknown";
  });
}

async function handleRepositoryLineageProbeInner(
  db: AppDb,
  effect: TaskEffectRow,
): Promise<EffectHandlerResult> {
  const payload = EFFECT_INTENT_SPECS.repository_lineage_probe.payloadSchema.parse(effect.payload);
  if (
    effect.originKey !==
    repositoryLineageProbeOrigin(payload.receiptId, payload.candidateSha, payload.targetSha)
  ) {
    return { outcome: "compensated", error: "repository lineage probe origin mismatch" };
  }
  const [owner] = await db
    .select({
      task: tasks,
      projectId: projects.id,
      attempt: resultAttempts,
      agent: agents,
      receipt: providerEventReceipts,
    })
    .from(resultAttempts)
    .innerJoin(tasks, eq(tasks.id, resultAttempts.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(
      providerEventReceipts,
      and(
        eq(providerEventReceipts.id, payload.receiptId),
        eq(providerEventReceipts.taskId, tasks.id),
      ),
    )
    .leftJoin(agents, eq(agents.id, resultAttempts.coordinatorAgentId))
    .where(and(eq(resultAttempts.id, payload.attemptId), eq(tasks.id, effect.taskId)))
    .limit(1);
  if (!owner) return { outcome: "compensated", error: "repository lineage probe owner missing" };
  const runtimeId = owner.task.runtimeId ?? owner.agent?.runtimeId ?? null;
  const [runtime] =
    runtimeId === null
      ? []
      : await db
          .select({ id: runtimes.id })
          .from(runtimes)
          .where(eq(runtimes.id, runtimeId))
          .limit(1);
  if (!runtime) return { outcome: "compensated", error: "source_runtime_deleted" };
  const receiptPayload = parseProviderEventPayload(
    owner.receipt.eventKind,
    owner.receipt.eventPayload,
  );
  if (
    receiptPayload.terminalHeadSha !== payload.targetSha ||
    (receiptPayload.mergeCommitSha ?? receiptPayload.terminalHeadSha) !== payload.mergeSha
  ) {
    return { outcome: "compensated", error: "repository lineage probe target mismatch" };
  }
  if (owner.receipt.provider === "slack")
    return { outcome: "compensated", error: "repository lineage probe provider mismatch" };
  const provider = owner.receipt.provider;
  const ref = { id: effect.id, leaseToken: effect.leaseToken ?? "" };
  const selected = await readTaskExecutionRepository(db, owner.task);
  if (selected.kind !== "pinned" || selected.verifiedOwner.provider !== provider)
    return { outcome: "compensated", error: "repository lineage probe has no exact pin" };
  const credential = await prepareExecutionFetchCredential(db, selected);
  const repository = { repoUrl: selected.repoUrl, verifiedOwner: selected.verifiedOwner };
  const verify = async () => {
    const lineage = await inspectRepositoryMergeLineage({
      db,
      task: owner.task,
      agent: owner.agent,
      agentId: owner.attempt.coordinatorAgentId,
      repository,
      selected,
      credential,
      submittedSha: payload.candidateSha,
      acceptedHeadSha: payload.targetSha,
      mergeSha: payload.mergeSha,
      expectedRuntimeId: runtime.id,
      beforeStage: async () => (await renewLease(db, ref, 40)).outcome === "applied",
      nonWaiting: true,
      lockOwners: lineageOwnerPolicy.bind({ ...ref, pinned: true }),
      lockInspectOwners: lineageOwnerPolicy.bind({ ...ref, pinned: true, inspect: true }),
      context: {
        projectId: owner.projectId,
        taskId: effect.taskId,
        attemptId: owner.attempt.id,
        provider,
        prNumber: receiptPayload.number,
      },
    });
    if (
      lineage.submittedSha !== payload.candidateSha ||
      lineage.acceptedHeadSha !== payload.targetSha ||
      lineage.mergeCommitSha !== payload.mergeSha
    ) {
      throw new Error("Repository lineage probe response does not match its exact SHAs");
    }
    return lineage;
  };
  const lineage = await verify();
  return db.transaction(async (tx) => {
    await lockProjectCoverage(tx, credential.anchor.accountId, [owner.projectId]);
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, effect.taskId))
      .for(TASK_ROW_LOCK);
    if ((await lockActiveEffectLeaseForCommit(tx, ref)).outcome === "lost_lease")
      return { outcome: "lost_lease" };
    await verifyPinnedProbe(tx, effect);
    await assertExecutionCredentialFences(tx, [credential]);
    const completed = await completeEffect(tx, ref, undefined, {
      kind: "repository_lineage_probe",
      value: { verdict: lineage.submittedIsAncestor ? "ancestor" : "not_ancestor" },
    });
    if (completed.outcome === "lost_lease") return { outcome: "lost_lease" };
    await rearmEffect(tx, payload.parentEffectId, {
      predicate: and(
        eq(taskEffects.taskId, effect.taskId),
        eq(taskEffects.effectKind, "provider_merge_reconcile"),
        inArray(taskEffects.state, ["pending", "leased"]),
      ),
    });
    return { outcome: "settled" };
  });
}

async function verifyPinnedProbe(tx: Tx, probe: typeof taskEffects.$inferSelect) {
  const payload = EFFECT_INTENT_SPECS.repository_lineage_probe.payloadSchema.parse(probe.payload);
  const [parent] = await tx
    .select()
    .from(taskEffects)
    .where(eq(taskEffects.id, payload.parentEffectId))
    .for("share");
  const [receipt] = await tx
    .select()
    .from(providerEventReceipts)
    .where(eq(providerEventReceipts.id, payload.receiptId))
    .for("share");
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, probe.taskId));
  if (!parent || !task || !receipt || task.id !== parent.taskId)
    throw new RepositoryEvidenceStageAbortedError();
  const pin = await assertProbeCandidate(
    tx,
    parent,
    receipt,
    payload.attemptId,
    payload.candidateSha,
  );
  const selected = await readTaskExecutionRepository(tx, task);
  const terminal = parseProviderEventPayload(receipt.eventKind, receipt.eventPayload);
  if (
    selected.kind !== "pinned" ||
    pin.remoteId !== selected.ref.remoteId ||
    !sameVerifiedGitRepository(pin.repository, selected) ||
    terminal.terminalHeadSha !== payload.targetSha ||
    (terminal.mergeCommitSha ?? terminal.terminalHeadSha) !== payload.mergeSha
  )
    throw new RepositoryEvidenceStageAbortedError();
}

const lineageOwnerPolicy = defineDispatchOwnerPolicy(
  "lineage-owner",
  z.object({
    id: z.string(),
    leaseToken: z.string(),
    pinned: z.boolean().optional(),
    inspect: z.literal(true).optional(),
  }),
  async (tx, ref) => {
    const held = ref.inspect
      ? await lockEffectLeaseForSend(tx as Tx, ref, { ackTimeoutMs: INSPECT_MERGE_TIMEOUT_MS })
      : await lockActiveEffectLeaseForCommit(tx as Tx, ref);
    if (held.outcome === "lost_lease") throw new RepositoryEvidenceStageAbortedError();
    if (ref.pinned) await verifyPinnedProbe(tx as Tx, held.effect);
  },
);

export function handleRepositoryLineageProbe(db: AppDb, effect: TaskEffectRow) {
  return withExternalEffect(db, effect, async () => {
    try {
      return await handleRepositoryLineageProbeInner(db, effect);
    } catch (error) {
      if (error instanceof UnsentDispatchContentionError)
        return { outcome: "contention_waiting" as const, site: error.site };
      if (
        error instanceof RepositoryEvidenceStageAbortedError ||
        error instanceof ExternalEffectLeaseLostError
      )
        return { outcome: "lost_lease" as const };
      const external = await effectExternalFailure(
        error instanceof Error ? error : new Error("probe failed"),
        "VerifyRepositoryLineage",
      );
      return {
        outcome: "retryable" as const,
        error: external?.failure.message ?? reportPublicFailure(error, "repository-lineage-probe"),
        external,
        chatFailure: forgeFailureNotice(
          "lineage_check",
          error instanceof Error ? error : undefined,
          external?.failure.disposition,
          "uncertain",
        ),
      };
    }
  });
}
