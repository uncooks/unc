import { forgeFailureNotice } from "@/server/engine/chat-failure-stages/forge";
import { reportPublicFailure } from "@/server/public-error";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { ProjectRepositoryMismatchError } from "@/server/git/errors";
import {
  assertEffectExternalOperation,
  externalEffectAdmissionSql,
  captureEffectExternalOperation,
  withExternalEffect,
  runEffectExternalOperation,
  effectExternalFailure,
} from "@/server/task-state/effects/external";
import { freezeForgeProjectConnection } from "@/server/integrations/forge/authority";
import { lockForgeProjectConnection } from "@/server/integrations/forge/state-facts";
import { authorizesPrArtifactRepository } from "./pr-artifact-repository";
import { and, eq, inArray, lte, or } from "drizzle-orm";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import {
  artifacts,
  projects,
  tasks,
  taskEffects,
  resultMemberMergeCommands,
} from "@/server/db/schema";
import { productionTaskEntityMutationBoundary } from "./user-signals";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { dbNow } from "@/server/db/sql-clock";
import type { Tx } from "@/server/task-state/tx";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import {
  completeEffect,
  lockActiveEffectLeaseForCommit,
  renewLease,
} from "@/server/task-state/effects/lease";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import { effectRetryReset } from "@/server/task-state/effects/retry-state";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import type { EffectHandlerResult } from "@/server/task-state/effects/routing";
import { EFFECT_INTENT_SPECS } from "@/server/task-state/effects/intents";
import { defineDispatchOwnerPolicy } from "@/server/runtime/dispatch-policy";
import { gitMergeabilityResultSchema } from "@/server/runtime/protocol";
import { resolveGitCredential } from "@/server/git/credentials";
import { executionGitRepository } from "@/server/git/verified-repository-owner";
import { publishProjectWebhookResult } from "@/server/git/webhook-ingest";
import { emptyWebhookCoreResult } from "@/server/integrations/forge/state-result";
import { getCoordinatorAgentForTask } from "./coordinator";
import { readTaskLifecycleState } from "./task-lifecycle-state";
import { resolveRepoRuntimeTarget, sendRepoRuntimeCommand } from "./repo-runtime";
import { readTaskExecutionRepository } from "@/server/git/task-repository";
import { prepareExecutionFetchCredential } from "@/server/git/remote-credentials";
import {
  lockProjectCoverage,
  assertAccessRevisions,
  finishRemoteFence,
} from "@/server/git/remote-connection";
import { sendPinnedTaskFetchRepo, sendTaskFetchRepo } from "./repo-fetch";
import { projectRepoSelection, type RepoProject } from "./repo";
import { mergeabilityEpisode, sameHead, type MergeabilityEpisode } from "./mergeability-state";
import { applyMergeabilityStatusInTransaction } from "@/server/integrations/forge/artifact-state";

export async function armMergeabilityProbe(
  tx: Tx,
  project: RepoProject,
  artifact: typeof artifacts.$inferSelect,
  episode: MergeabilityEpisode,
  targetBranch: string,
  parentEffectId?: string,
): Promise<string> {
  if (episode.probeId) {
    const [pending] = await tx
      .select()
      .from(taskEffects)
      .where(
        and(eq(taskEffects.id, episode.probeId), inArray(taskEffects.state, ["pending", "leased"])),
      );
    if (
      pending &&
      (parentEffectId === undefined ||
        EFFECT_INTENT_SPECS.repository_mergeability_probe.payloadSchema.parse(pending.payload)
          .parentEffectId === parentEffectId)
    )
      return pending.id;
  }
  const coordinator = await getCoordinatorAgentForTask(tx, artifact.taskId);
  const state = await readTaskLifecycleState(tx, artifact.taskId);
  if (
    !coordinator ||
    !state ||
    !project.repoUrl ||
    typeof artifact.refData.headSha !== "string" ||
    typeof artifact.refData.headBranch !== "string" ||
    typeof artifact.refData.providerId !== "string"
  ) {
    throw new Error("Mergeability verification identity unavailable");
  }
  const originKey = stableTaskEffectOriginKey(
    "repository_mergeability_probe",
    `${artifact.id}:${episode.generation}:${episode.observation}:${parentEffectId ?? "notice"}`,
  );
  const rows = await armOriginKeyEffects(
    tx,
    { taskId: artifact.taskId, originCycle: state.cycle, originKey },
    preallocateEffectIntents([
      {
        kind: "repository_mergeability_probe",
        target: artifact.id,
        payload: {
          projectId: project.id,
          artifactId: artifact.id,
          generation: episode.generation,
          observation: episode.observation,
          repoUrl: project.repoUrl,
          provider: project.gitProvider,
          repoId: project.forgeRepoId,
          providerId: artifact.refData.providerId,
          headSha: artifact.refData.headSha,
          branch: artifact.refData.headBranch,
          targetBranch,
          agentId: coordinator.id,
          ...(parentEffectId ? { parentEffectId } : {}),
        },
      },
    ]),
  );
  const effect = rows[0];
  if (!effect) throw new Error("Mergeability probe not armed");
  if (effect.state === "dead")
    await rearmEffect(tx, effect.id, { reset: true, predicate: eq(taskEffects.state, "dead") });
  return effect.id;
}

const ownerPolicy = defineDispatchOwnerPolicy(
  "mergeability-probe",
  z.object({ id: z.string(), leaseToken: z.string(), pinned: z.boolean().optional() }),
  async (tx, ref) => {
    if ((await lockActiveEffectLeaseForCommit(tx as Tx, ref)).outcome !== "applied")
      throw new Error("Mergeability probe lost lease");
    if (ref.pinned) {
      const [effect] = await tx.select().from(taskEffects).where(eq(taskEffects.id, ref.id));
      const payload = EFFECT_INTENT_SPECS.repository_mergeability_probe.payloadSchema.parse(
        effect?.payload,
      );
      const [a] = await tx
        .select()
        .from(artifacts)
        .where(
          and(eq(artifacts.id, payload.artifactId), eq(artifacts.taskId, effect?.taskId ?? "")),
        )
        .for("share", { noWait: true });
      const episode = a && mergeabilityEpisode(a.refData);
      if (
        !a ||
        !episode ||
        episode.probeId !== ref.id ||
        episode.targetBranch !== payload.targetBranch ||
        episode.generation !== payload.generation ||
        episode.observation !== payload.observation ||
        a.refData.providerId !== payload.providerId ||
        a.refData.headBranch !== payload.branch ||
        !sameHead(a.refData.headSha, payload.headSha)
      )
        throw new Error("Probe owner changed");
    }
  },
);

async function handleMergeabilityProbeInner(
  db: AppDb,
  effect: TaskEffectRow,
  pinned: boolean,
): Promise<EffectHandlerResult> {
  const payload = EFFECT_INTENT_SPECS.repository_mergeability_probe.payloadSchema.parse(
    effect.payload,
  );
  const readOwner = async (tx: AppDb | Tx) => {
    const [owner] = await tx
      .select({
        artifact: artifacts,
        task: tasks,
        project: projectRepoSelection(),
        externalAdmission: externalEffectAdmissionSql(effect, "VerifyMergeability"),
      })
      .from(artifacts)
      .innerJoin(tasks, eq(tasks.id, artifacts.taskId))
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(
        and(
          eq(artifacts.id, payload.artifactId),
          eq(tasks.id, effect.taskId),
          eq(projects.id, payload.projectId),
        ),
      );
    if (owner && pinned) {
      const repo = await readTaskExecutionRepository(tx, owner.task);
      if (repo.kind !== "pinned" || repo.baseBranch !== payload.targetBranch) return null;
      owner.project = {
        ...owner.project,
        repoUrl: repo.repoUrl,
        gitProvider: repo.verifiedOwner.provider,
        forgeRepoId: repo.verifiedOwner.repositoryId,
        effectiveForgeRepoId: repo.verifiedOwner.repositoryId,
      };
    } else if (owner?.task.remoteId) return null;
    const episode = owner && mergeabilityEpisode(owner.artifact.refData);
    const state = await readTaskLifecycleState(tx, effect.taskId);
    if (
      !owner ||
      !episode ||
      state?.phase === "closed" ||
      owner.project.repoUrl !== payload.repoUrl ||
      owner.project.gitProvider !== payload.provider ||
      owner.project.forgeRepoId !== payload.repoId ||
      owner.artifact.refData.providerId !== payload.providerId ||
      owner.artifact.refData.headBranch !== payload.branch ||
      episode.probeId !== effect.id ||
      episode.generation !== payload.generation ||
      episode.observation !== payload.observation ||
      !sameHead(owner.artifact.refData.headSha, payload.headSha) ||
      episode.targetBranch !== payload.targetBranch
    )
      return null;
    return owner;
  };
  const owner = await readOwner(db);
  if (!owner) return { outcome: "succeeded" };
  const selected = pinned ? await readTaskExecutionRepository(db, owner.task) : null;
  if (selected && selected.kind !== "pinned") throw new ProjectRepositoryMismatchError();
  const frozen = selected
    ? {
        provider: selected.verifiedOwner.provider,
        repository: {
          id: selected.verifiedOwner.repositoryId,
          url: selected.repoUrl,
          host: new URL(selected.repoUrl).host,
        },
      }
    : await freezeForgeProjectConnection(db, owner.project);
  if (
    !frozen ||
    !authorizesPrArtifactRepository(owner.artifact, {
      provider: frozen.provider,
      host: frozen.repository.host,
      forgeRepoId: frozen.repository.id,
      repoUrl: frozen.repository.url,
    })
  )
    return {
      outcome: "retryable",
      error: "mergeability_provider_identity_mismatch",
      external: await effectExternalFailure(
        new ProjectRepositoryMismatchError(),
        "VerifyMergeability",
      ),
    };
  if (!pinned) {
    await captureEffectExternalOperation("VerifyMergeability", owner.externalAdmission);
    await assertEffectExternalOperation("VerifyMergeability");
  }
  const coordinator = await getCoordinatorAgentForTask(db, effect.taskId);
  const repository = executionGitRepository(coordinator?.executionRepo ?? null);
  if (
    coordinator?.id !== payload.agentId ||
    !repository ||
    repository.verifiedOwner.provider !== frozen.provider ||
    repository.verifiedOwner.repositoryId !== frozen.repository.id
  )
    return { outcome: "failed", error: "mergeability execution repository identity unavailable" };
  const resolution = await resolveRepoRuntimeTarget(db, owner.task, coordinator);
  if (resolution.outcome !== "available")
    return {
      outcome: "retryable",
      error: resolution.reason,
      chatFailure: forgeFailureNotice(
        "mergeability_check",
        undefined,
        undefined,
        "runtime_unavailable",
      ),
    };
  const target = resolution.target;
  const ref = { pinned, id: effect.id, leaseToken: effect.leaseToken ?? "" };
  if ((await renewLease(db, ref, 60)).outcome !== "applied") return { outcome: "lost_lease" };
  const credential = selected
    ? await prepareExecutionFetchCredential(db, selected)
    : await resolveGitCredential(db, {
        projectId: payload.projectId,
        op: "fetch",
        actor: null,
      });
  const inspect = async () => {
    if ("witness" in credential && selected)
      await sendPinnedTaskFetchRepo(
        db,
        target,
        {
          agentId: String(payload.agentId),
          selected,
          repository,
          credential,
          deferReconcile: true,
        },
        { timeoutMs: 20000, nonWaiting: true, lockOwners: ownerPolicy.bind(ref) },
      );
    else if (!("witness" in credential))
      await sendTaskFetchRepo(
        db,
        target,
        { agentId: String(payload.agentId), repository, credential },
        {
          timeoutMs: 20_000,
          nonWaiting: true,
          lockOwners: ownerPolicy.bind(ref),
        },
      );
    const ack = await sendRepoRuntimeCommand(
      db,
      target,
      {
        type: "InspectGitMergeability",
        agentId: String(payload.agentId),
        ...repository,
        branch: payload.branch,
        baseBranch: payload.targetBranch,
        expectedHeadSha: payload.headSha,
      },
      {
        ...(selected && "witness" in credential
          ? { pinnedRepository: selected, executionFetchCredential: credential }
          : {}),
        timeoutMs: 10_000,
        nonWaiting: true,

        lockOwners: ownerPolicy.bind(ref),
      },
    );
    const verdict = gitMergeabilityResultSchema.parse(ack.result);
    if (!sameHead(verdict.headSha, payload.headSha))
      throw new Error("Mergeability inspection head mismatch");
    return verdict;
  };
  const verdict =
    "witness" in credential
      ? await inspect()
      : await runEffectExternalOperation("VerifyMergeability", credential, inspect);
  const result = await db.transaction(async (tx) => {
    if ("witness" in credential) {
      await lockProjectCoverage(tx, credential.anchor.accountId, [payload.projectId]);
      await finishRemoteFence(tx, credential.anchor, undefined, "read", {
        branchIndependent: true,
      });
    } else if (
      !("config" in frozen) ||
      !(await lockForgeProjectConnection(tx, frozen, payload.projectId))
    )
      return { connectionChanged: true as const };
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, effect.taskId))
      .for(TASK_ROW_LOCK);
    if ((await lockActiveEffectLeaseForCommit(tx, ref)).outcome !== "applied") return null;
    const current = await readOwner(tx);
    if (!current) {
      await completeEffect(tx, ref);
      return emptyWebhookCoreResult();
    }
    // A pending merge command owns rejection and its notice in one transaction.
    // An ordinary probe may finish after that command acquired its authority.
    let parentEffectId = payload.parentEffectId;
    if (!parentEffectId) {
      const [parent] = await tx
        .select({ id: taskEffects.id })
        .from(resultMemberMergeCommands)
        .innerJoin(
          taskEffects,
          and(
            eq(taskEffects.target, resultMemberMergeCommands.id),
            eq(taskEffects.effectKind, "result_member_merge"),
          ),
        )
        .where(
          and(
            eq(resultMemberMergeCommands.taskId, effect.taskId),
            eq(resultMemberMergeCommands.state, "pending"),
            eq(resultMemberMergeCommands.prNumber, current.artifact.prNumber ?? 0),
            eq(resultMemberMergeCommands.submittedHeadSha, payload.headSha),
          ),
        )
        .limit(1);
      parentEffectId = parent?.id;
    }
    const core = parentEffectId
      ? emptyWebhookCoreResult()
      : await applyMergeabilityStatusInTransaction(
          tx,
          current.project,
          current.artifact,
          verdict.mergeable ? "mergeable" : "conflict",
          {
            prNumber: current.artifact.prNumber ?? 0,
            targetBranch: payload.targetBranch,
            headSha: verdict.headSha,
            evidence: "git",
            repository: {
              provider: frozen.provider,
              host: frozen.repository.host,
              forgeRepoId: frozen.repository.id,
              repoUrl: frozen.repository.url,
              pullRequestId: payload.providerId,
            },
          },
          undefined,
          productionTaskEntityMutationBoundary(db),
        );
    await completeEffect(tx, ref, undefined, {
      kind: "repository_mergeability_probe",
      value: {
        ...verdict,
        ...(!payload.parentEffectId && parentEffectId
          ? { adoptedParentEffectId: parentEffectId }
          : {}),
      },
    });
    if (parentEffectId) {
      const parent = parentEffectId;
      const predicate = and(
        eq(taskEffects.id, parent),
        eq(taskEffects.taskId, effect.taskId),
        eq(taskEffects.effectKind, "result_member_merge"),
        or(
          inArray(taskEffects.state, ["pending", "dead"]),
          and(eq(taskEffects.state, "leased"), lte(taskEffects.leaseExpiresAt, dbNow())),
        ),
      );
      // Fresh verification starts a new recovery episode without revoking a live
      // parent's authority or clearing the markers that prohibit a second merge.
      await productionTaskEntityMutationBoundary(db).mutateInTransaction(
        tx,
        effect.taskId,
        async (ownerTx) => {
          await ownerTx.update(taskEffects).set(effectRetryReset).where(predicate);
          await rearmEffect(ownerTx, parent, { predicate });
          return { value: undefined, sources: ["task_effects"] };
        },
      );
    }
    if ("witness" in credential) await assertAccessRevisions(tx, [credential.anchor]);
    return core;
  });
  if (!result) return { outcome: "lost_lease" };
  if ("connectionChanged" in result) return { outcome: "retryable", error: "connection_changed" };
  await publishProjectWebhookResult(db, result);
  return { outcome: "settled" };
}

export function handleMergeabilityProbe(db: AppDb, effect: TaskEffectRow, pinned = false) {
  return withExternalEffect(db, effect, async () => {
    try {
      return await handleMergeabilityProbeInner(db, effect, pinned);
    } catch (error) {
      if (error instanceof UnsentDispatchContentionError)
        return { outcome: "contention_waiting" as const, site: error.site };
      const external = await effectExternalFailure(
        error instanceof Error ? error : new Error("probe failed"),
        "VerifyMergeability",
      );
      return {
        outcome: "retryable" as const,
        error: external?.failure.message ?? reportPublicFailure(error, "mergeability-probe"),
        external,
        chatFailure: forgeFailureNotice(
          "mergeability_check",
          error instanceof Error ? error : undefined,
          external?.failure.disposition,
        ),
      };
    }
  });
}
