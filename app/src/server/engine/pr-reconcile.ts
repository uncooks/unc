import { cleanupWitnessMatches, markCleanupOpenObservation } from "./results/pr-cleanup";
import { returningForgeDueObservation } from "@/server/git/forge-due-sql";
import { ProviderCredentialBindingError } from "@/server/git/errors";
import { ExternalAdmissionSupersededError } from "@/server/external-failure/types";
import {
  runForgeDueUnit,
  forgeDueCall,
  gateForgeDueDemand,
  prepareForgeDueProject,
} from "@/server/git/forge-retry";
import { isCiRefDataKey } from "@/lib/ci-status";
import { sameMergeabilityEpisode, withMergeabilityHead } from "./mergeability-state";
import type { AppDb } from "@/server/db/client";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  artifacts,
  forgeSelfOperations,
  projects,
  prReconciles,
  tasks,
  taskStates,
} from "@/server/db/schema";
import type { ProjectWebhookCore } from "@/server/git/project-webhook-dispatch";
import { createGitProviderForProject } from "@/server/git/provider";
import { pullRequestBelongsToRepository } from "@/server/git/repo-url";
import { publishProjectWebhookResult } from "@/server/git/webhook-ingest";
import {
  applyMergeabilityStatusInTransaction,
  updateWebhookArtifactInTransaction,
} from "@/server/integrations/forge/artifact-state";
import { freezeForgeProjectConnection } from "@/server/integrations/forge/authority";
import { lockForgeProjectConnection } from "@/server/integrations/forge/state-facts";
import {
  emptyWebhookCoreResult,
  type WebhookCoreResult,
} from "@/server/integrations/forge/state-result";
import type { DueWorkOutcome } from "@/server/scheduler/due-work";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { repositoryRuntimeWait } from "@/server/runtime/repository-reach";
import type { PullRequestStatus } from "@/server/git/provider-types";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import type { Tx } from "@/server/task-state/tx";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { authorizesPrArtifactRepository, withPrArtifactRepository } from "./pr-artifact-repository";
import { isSameProjectRepository, projectRepoSelection, type RepoProject } from "./repo";
import { acquireGoalChildEntry } from "./goal-child-entry";
import { lockCanvasTaskInTransaction } from "@/server/integrations/slack/canvas-lock";
import {
  freezeProviderTerminalRepository,
  ingestInTransaction,
  providerStatusTerminalInput,
  revalidateProviderTerminalRepository,
} from "./results/provider-terminal";

export async function armPrReconcile(
  tx: Tx,
  project: RepoProject,
  payload: Extract<ProjectWebhookCore, { kind: "pr" }>["payload"],
): Promise<WebhookCoreResult> {
  if (!project.repoUrl) return emptyWebhookCoreResult();
  const insert = tx
    .insert(prReconciles)
    .values({
      id: ulid(),
      projectId: project.id,
      repoId: project.forgeRepoId ?? project.repoUrl,
      prNumber: payload.prNumber,
      generation: 1,
      hintClosedAt: payload.closedAt ? new Date(payload.closedAt) : null,
      hintMergedAt: payload.mergedAt ? new Date(payload.mergedAt) : null,
      hintTransitionUpdatedAt: payload.transitionUpdatedAt
        ? new Date(payload.transitionUpdatedAt)
        : null,
      dueAt: sql`date_trunc('milliseconds', now())`,
    })
    .onConflictDoUpdate({
      target: [prReconciles.projectId, prReconciles.repoId, prReconciles.prNumber],
      set: {
        generation: sql`${prReconciles.generation} + 1`,
        dueAt: sql`date_trunc('milliseconds', now())`,
        // Keep the pair from the newest provider occurrence. Delivery order
        // and open/reopen demand do not change terminal timestamp evidence.
        hintClosedAt: sql`CASE WHEN coalesce(excluded.hint_closed_at, excluded.hint_transition_updated_at) > coalesce(${prReconciles.hintClosedAt}, ${prReconciles.hintTransitionUpdatedAt}, '-infinity'::timestamptz) THEN excluded.hint_closed_at ELSE ${prReconciles.hintClosedAt} END`,
        hintTransitionUpdatedAt: sql`CASE WHEN coalesce(excluded.hint_closed_at, excluded.hint_transition_updated_at) > coalesce(${prReconciles.hintClosedAt}, ${prReconciles.hintTransitionUpdatedAt}, '-infinity'::timestamptz) THEN excluded.hint_transition_updated_at ELSE ${prReconciles.hintTransitionUpdatedAt} END`,
        hintMergedAt: sql`greatest(${prReconciles.hintMergedAt}, excluded.hint_merged_at)`,
        retryAttempts: 0,
        retryFirstFailedAt: null,
        retryNotBefore: null,
        retryGaveUpAt: null,
        retryLastError: null,
        updatedAt: sql`date_trunc('milliseconds', now())`,
      },
    });
  const rows = await returningForgeDueObservation(insert, "pr_reconciles", prReconciles.id);
  for (const row of rows)
    await gateForgeDueDemand(tx, "pr_reconciles", row.id, undefined, row.observed);
  return emptyWebhookCoreResult();
}

function terminalOccurrence(
  status: PullRequestStatus,
  demand: typeof prReconciles.$inferSelect,
): Date | null {
  if (status.state === "open") return null;
  const timestamp =
    status.state === "merged"
      ? (status.mergedAt ?? demand.hintMergedAt?.toISOString())
      : (status.closedAt ??
        demand.hintClosedAt?.toISOString() ??
        demand.hintTransitionUpdatedAt?.toISOString());
  const occurrence = timestamp ? new Date(timestamp) : null;
  return occurrence && Number.isFinite(occurrence.getTime()) ? occurrence : null;
}

/** Snapshot the exact artifact and demand before the provider read, then discard a stale read whole. */
async function runPrReconcileInner(
  db: AppDb,
  claimed: typeof prReconciles.$inferSelect,
  now?: Date,
): Promise<DueWorkOutcome> {
  const [projectSnapshot] = await db
    .select(projectRepoSelection())
    .from(projects)
    .where(eq(projects.id, claimed.projectId));
  if (!projectSnapshot?.repoUrl || !projectSnapshot.gitProvider) return { next: null };
  const snapshots = await db
    .select({ artifact: artifacts })
    .from(tasks)
    .innerJoin(
      artifacts,
      and(
        eq(artifacts.taskId, tasks.id),
        eq(artifacts.type, "pr"),
        eq(artifacts.prNumber, claimed.prNumber),
      ),
    )
    .where(eq(tasks.projectId, claimed.projectId));
  const witnesses = await db
    .select()
    .from(forgeSelfOperations)
    .where(
      and(
        eq(forgeSelfOperations.kind, "pr_close"),
        eq(forgeSelfOperations.target, String(claimed.prNumber)),
        eq(forgeSelfOperations.provider, projectSnapshot.gitProvider),
        sql`${forgeSelfOperations.prEvidence}->>'projectId' = ${claimed.projectId}`,
      ),
    );
  if (!snapshots.length && !witnesses.length) return { next: null };
  const project = await prepareForgeDueProject(
    db,
    projectSnapshot,
    /^[0-9]+$/.test(claimed.repoId) ? claimed.repoId : undefined,
  );
  const { gitProvider: provider, repoUrl } = project;
  if (!provider || !repoUrl) return { next: null };
  if (project.forgeRepoId !== claimed.repoId && project.repoUrl !== claimed.repoId)
    return { next: null };
  const frozen = await freezeForgeProjectConnection(db, project);
  if (!frozen) throw new ProviderCredentialBindingError();
  const repository = await db.transaction((tx) =>
    freezeProviderTerminalRepository(tx, project.id, project),
  );
  let status: PullRequestStatus;
  const sampledAt = new Date();
  try {
    const git = await forgeDueCall(
      () =>
        createGitProviderForProject(db, {
          projectId: project.id,
          actor: null,
          expectedRepository: { repoUrl, provider, forgeRepoId: frozen.repository.id },
          frozenForgeAuthority: frozen,
        }),
      () => false,
    );
    status = await forgeDueCall(
      () => git.getPullRequestStatus({ number: claimed.prNumber, deadlineAt: Date.now() + 20_000 }),
      () => true,
      () => git.probe(),
    );
  } catch (error) {
    const wait = await repositoryRuntimeWait(
      db,
      project.accountId,
      error instanceof Error ? error : null,
      now,
    );
    if (wait) return wait;
    throw error;
  }
  const source = {
    provider,
    host: frozen.repository.host,
    forgeRepoId: frozen.repository.id,
    repoUrl: frozen.repository.url,
  };
  const artifact = snapshots.find(
    (candidate) =>
      candidate.artifact.refData.providerId === status.id &&
      pullRequestBelongsToRepository(candidate.artifact.prUrl, repoUrl, provider) &&
      authorizesPrArtifactRepository(candidate.artifact, source, status),
  )?.artifact;
  if (!artifact && status.number === claimed.prNumber && repository) {
    const matching = witnesses.filter(
      (row) =>
        row.taskId &&
        row.host === source.host &&
        row.repoId === source.forgeRepoId &&
        row.prEvidence?.request?.id === status.id &&
        row.prEvidence.request.number === status.number &&
        row.prEvidence.headBranch === status.headBranch &&
        status.sourceRepositoryId === source.forgeRepoId &&
        status.targetRepositoryId === source.forgeRepoId,
    );
    const occurredAt = terminalOccurrence(status, claimed);
    const eligible =
      status.state === "open"
        ? matching
        : status.state === "closed" && occurredAt
          ? matching.filter((row) =>
              cleanupWitnessMatches(row, {
                provider,
                repository,
                projectId: project.id,
                number: status.number,
                id: status.id,
                headBranch: status.headBranch,
                occurredAt,
              }),
            )
          : [];
    const owners = [...new Set(eligible.map((row) => row.taskId))];
    const owner = owners.length === 1 ? owners[0] : null;
    if (owner) {
      const result = await db.transaction(async (tx) => {
        if (status.state === "closed") await lockCanvasTaskInTransaction(tx, owner);
        const currentProject = await lockForgeProjectConnection(tx, frozen, project.id);
        if (!currentProject || !isSameProjectRepository(project, currentProject)) return null;
        await revalidateProviderTerminalRepository(tx, {
          projectId: project.id,
          provider,
          repository,
        });
        const [task] = await tx
          .select({ parentTaskId: tasks.parentTaskId })
          .from(tasks)
          .where(eq(tasks.id, owner));
        if (!task) return null;
        if (status.state === "closed") await acquireGoalChildEntry(tx, owner, task.parentTaskId);
        await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, owner)).for(TASK_ROW_LOCK);
        await tx
          .select({ taskId: taskStates.taskId })
          .from(taskStates)
          .where(eq(taskStates.taskId, owner))
          .for("update");
        const [demand] = await tx
          .select()
          .from(prReconciles)
          .where(eq(prReconciles.id, claimed.id))
          .for("update");
        const at = await dueWorkTime(tx, now);
        if (
          !demand ||
          demand.claimToken !== claimed.claimToken ||
          !demand.claimUntil ||
          demand.claimUntil <= at
        )
          return null;
        if (demand.generation !== claimed.generation || demand.repoId !== claimed.repoId) {
          await tx.update(prReconciles).set({ dueAt: at }).where(eq(prReconciles.id, claimed.id));
          return null;
        }
        const core = emptyWebhookCoreResult();
        if (status.state === "open") {
          await markCleanupOpenObservation(tx, owner, eligible, sampledAt);
        } else if (occurredAt) {
          const identity = hashTaskStatePayload({
            id: status.id,
            state: status.state,
            occurredAt: occurredAt.toISOString(),
          });
          const input = {
            ...providerStatusTerminalInput({
              repository,
              projectId: project.id,
              provider,
              commandRowId: identity,
              taskId: owner,
              providerPullRequestId: status.id,
              number: status.number,
              headBranch: status.headBranch,
              terminalHeadSha: status.headSha,
              mergeCommitSha: status.mergeCommitSha,
              occurredAt,
              state: "closed",
              deliveryId: `pr-state:${identity}`,
            }),
            cleanupOnly: true,
          };
          const terminal = await ingestInTransaction(tx, input);
          core.publications.terminalResults.push({ input, result: terminal });
        }
        await tx
          .update(prReconciles)
          .set({ reconciledGeneration: claimed.generation, taskId: owner, updatedAt: at })
          .where(eq(prReconciles.id, claimed.id));
        return core;
      });
      if (result) await publishProjectWebhookResult(db, result);
      return { next: null };
    }
  }
  if (!artifact || status.number !== claimed.prNumber) {
    console.warn("[pr-reconcile] provider_identity_mismatch", {
      projectId: project.id,
      repoId: claimed.repoId,
      prNumber: claimed.prNumber,
      providerPullRequestId: status.id,
    });
    return { next: null };
  }
  const applied = await db.transaction(async (tx) => {
    // A closed ingest cancels the task, whose Canvas lock precedes every task row.
    if (status.state === "closed") await lockCanvasTaskInTransaction(tx, artifact.taskId);
    const currentProject = await lockForgeProjectConnection(tx, frozen, project.id);
    if (!currentProject || !isSameProjectRepository(project, currentProject)) return null;
    await revalidateProviderTerminalRepository(tx, { projectId: project.id, provider, repository });
    if (status.state !== "open") {
      // Terminal ingest acquires the goal parent; it must precede every child-owner lock below.
      const [owner] = await tx
        .select({ parentTaskId: tasks.parentTaskId })
        .from(tasks)
        .where(eq(tasks.id, artifact.taskId));
      await acquireGoalChildEntry(tx, artifact.taskId, owner?.parentTaskId ?? null);
    }
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, artifact.taskId))
      .for(TASK_ROW_LOCK);
    await tx
      .select({ id: taskStates.taskId })
      .from(taskStates)
      .where(eq(taskStates.taskId, artifact.taskId))
      .for("update");
    const [current] = await tx
      .select()
      .from(artifacts)
      .where(eq(artifacts.id, artifact.id))
      .for("update")
      .limit(1);
    const [demand] = await tx
      .select()
      .from(prReconciles)
      .where(eq(prReconciles.id, claimed.id))
      .for("update")
      .limit(1);
    const at = await dueWorkTime(tx, now);
    if (
      !demand ||
      demand.claimToken !== claimed.claimToken ||
      !demand.claimUntil ||
      demand.claimUntil <= at
    )
      return null;
    const identityMatches =
      current?.refData.providerId === status.id &&
      currentProject.repoUrl !== null &&
      pullRequestBelongsToRepository(current.prUrl, currentProject.repoUrl, provider) &&
      authorizesPrArtifactRepository(current, source, status);
    if (current && !identityMatches) {
      console.warn("[pr-reconcile] provider_identity_mismatch", {
        projectId: project.id,
        repoId: claimed.repoId,
        prNumber: claimed.prNumber,
        providerPullRequestId: status.id,
      });
    }
    if (
      currentProject.forgeRepoId !== project.forgeRepoId ||
      demand.repoId !== claimed.repoId ||
      demand.generation !== claimed.generation ||
      !current ||
      current.taskId !== artifact.taskId ||
      current.prNumber !== claimed.prNumber ||
      !identityMatches ||
      current.refData.headSha !== artifact.refData.headSha ||
      !sameMergeabilityEpisode(current.refData, artifact.refData)
    ) {
      await tx.update(prReconciles).set({ dueAt: at }).where(eq(prReconciles.id, claimed.id));
      return emptyWebhookCoreResult();
    }
    const result = emptyWebhookCoreResult();
    if (status.state === "open")
      await markCleanupOpenObservation(
        tx,
        artifact.taskId,
        witnesses.filter(
          (row) =>
            row.repoId === source.forgeRepoId &&
            row.host === source.host &&
            row.prEvidence?.request?.id === status.id,
        ),
        sampledAt,
      );
    const headChanged = status.headSha !== current.refData.headSha;
    if (headChanged) {
      await updateWebhookArtifactInTransaction(
        tx,
        current,
        `pr-live:${claimed.id}:${String(claimed.generation)}`,
        (refData) =>
          withPrArtifactRepository(
            withMergeabilityHead(
              refData,
              {
                ...Object.fromEntries(
                  Object.entries(refData).filter(([key]) => !isCiRefDataKey(key)),
                ),
                headSha: status.headSha,
              },
              status.targetBranch,
            ),
            source,
          ),
        async (ownerTx) => {
          const { demandArtifactCi } = await import("@/server/integrations/forge/ci-demand");
          await demandArtifactCi(ownerTx, current.id);
        },
      );
    }
    const [updatedArtifact] = await tx.select().from(artifacts).where(eq(artifacts.id, current.id));
    if (!updatedArtifact) throw new Error("Reconciled PR artifact missing");
    const mergeability = await applyMergeabilityStatusInTransaction(
      tx,
      currentProject,
      // Same-head reads retain their pre-I/O checking witness through the reload.
      status.headSha !== current.refData.headSha ? updatedArtifact : artifact,
      status.headSha !== current.refData.headSha && status.state === "open"
        ? "checking"
        : status.state !== "open" || status.mergeable === true
          ? "mergeable"
          : status.mergeable === false
            ? "conflict"
            : "checking",
      {
        prNumber: claimed.prNumber,
        targetBranch: status.targetBranch,
        headSha: status.headSha,
        evidence: "provider",
        mergeabilityState:
          status.headSha !== current.refData.headSha ? "unknown" : status.mergeabilityState,
      },
    );
    result.publications.events.push(...mergeability.publications.events);
    result.effectIds.push(...mergeability.effectIds);
    if (status.state !== "open") {
      const occurredAt = terminalOccurrence(status, demand);
      if (occurredAt) {
        const identity = hashTaskStatePayload({
          id: status.id,
          state: status.state,
          occurredAt: occurredAt.toISOString(),
        });
        const input = providerStatusTerminalInput({
          repository,
          projectId: project.id,
          provider,
          commandRowId: identity,
          taskId: artifact.taskId,
          providerPullRequestId: status.id,
          number: claimed.prNumber,
          headBranch: status.headBranch,
          terminalHeadSha: status.headSha,
          mergeCommitSha: status.mergeCommitSha,
          occurredAt,
          state: status.state,
          deliveryId: `pr-state:${identity}`,
        });
        const terminal = await ingestInTransaction(tx, input);
        result.publications.terminalResults.push({ input, result: terminal });
      } else
        console.warn("[pr-reconcile] terminal_timestamp_missing", {
          projectId: project.id,
          prNumber: claimed.prNumber,
          state: status.state,
        });
    }
    await tx
      .update(prReconciles)
      .set({ reconciledGeneration: claimed.generation, taskId: artifact.taskId, updatedAt: at })
      .where(eq(prReconciles.id, claimed.id));

    return result;
  });
  if (applied) await publishProjectWebhookResult(db, applied);
  return { next: null };
}

/** Retry delay after a lost owner race; the claim consumed `due_at`, so the race needs a deadline. */
const PR_OWNER_SUPERSEDED_RETRY_MS = 1000;

/** Another holder of the PR owner prefix (lease, generation or lock) won the race; the rejected operation was not sent. */
export function isPrOwnerSuperseded(error: Error): boolean {
  return error instanceof ExternalAdmissionSupersededError && error.reason === "owner";
}

export async function runPrReconcile(
  db: AppDb,
  claimed: typeof prReconciles.$inferSelect,
  now?: Date,
): Promise<DueWorkOutcome> {
  try {
    return await runForgeDueUnit(
      db,
      "pr_reconciles",
      claimed.id,
      () => runPrReconcileInner(db, claimed, now),
      now,
      { leaseToken: claimed.claimToken ?? undefined, generation: String(claimed.generation) },
    );
  } catch (error) {
    if (!(error instanceof Error && isPrOwnerSuperseded(error))) throw error;
    console.info("[pr-reconcile] admission superseded", { id: claimed.id, reason: "owner" });
    return {
      next: new Date((await dueWorkTime(db, now)).getTime() + PR_OWNER_SUPERSEDED_RETRY_MS),
      preserveRetry: true,
    };
  }
}
