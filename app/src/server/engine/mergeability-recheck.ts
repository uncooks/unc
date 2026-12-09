import { isLockContention } from "@/server/task-state/effects/lock-contention";
import { sanitizeEffectDiagnostic } from "@/server/task-state/effects/sanitize";
import { ExternalAdmissionSupersededError } from "@/server/external-failure";
import { GitProviderError, ProviderCredentialBindingError } from "@/server/git/errors";
import { runForgeDueUnit, forgeDueCall, prepareForgeDueProject } from "@/server/git/forge-retry";
import { MERGEABILITY_DELAYS_MS, mergeabilityEpisode } from "./mergeability-state";
import type { AppDb } from "@/server/db/client";
import { artifacts, projects, tasks } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import { projectRepoSelection } from "@/server/engine/repo";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import { prepareForgeRuntimeProvider } from "@/server/git/provider";
import type { PullRequestStatus } from "@/server/git/provider-types";
import { publishProjectWebhookResult } from "@/server/git/webhook-ingest";
import { applyMergeabilityStatusInTransaction } from "@/server/integrations/forge/artifact-state";
import { freezeForgeProjectConnection } from "@/server/integrations/forge/authority";
import { lockForgeProjectConnection } from "@/server/integrations/forge/state-facts";
import { reportPublicFailure } from "@/server/public-error";
import type { DueWorkOutcome } from "@/server/scheduler/due-work";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { repositoryRuntimeWait } from "@/server/runtime/repository-reach";
import { and, eq, isNull, sql } from "drizzle-orm";
import { authorizesPrArtifactRepository } from "./pr-artifact-repository";

const PROVIDER_READ_TIMEOUT_MS = 20_000;

export class MergeabilityLeaseExpiredError extends Error {
  constructor() {
    super("mergeability recheck lease expired");
    this.name = "MergeabilityLeaseExpiredError";
  }
}

async function rejectExpiredClaim(db: AppDb, artifactId: string, token: string, now?: Date) {
  const [row] = await db.select().from(artifacts).where(eq(artifacts.id, artifactId));
  if (
    row?.mergeabilityClaimToken === token &&
    row.mergeabilityNextCheckAt === null &&
    row.refData.merge_conflict === "checking" &&
    row.mergeabilityClaimUntil &&
    row.mergeabilityClaimUntil <= (await dueWorkTime(db, now))
  ) {
    throw new MergeabilityLeaseExpiredError();
  }
  return null;
}

/** A claimed artifact owns one GET and one fenced step of the bounded sequence. */
async function runMergeabilityRecheckInner(
  db: AppDb,
  claimed: typeof artifacts.$inferSelect,
  now?: Date,
): Promise<Date | null | DueWorkOutcome> {
  const token = claimed.mergeabilityClaimToken;
  if (!token) throw new Error("mergeability claim token missing");
  const [candidate] = await db
    .select({ artifact: artifacts, project: projectRepoSelection() })
    .from(artifacts)
    .innerJoin(tasks, eq(tasks.id, artifacts.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(artifacts.id, claimed.id))
    .limit(1);
  if (
    !candidate ||
    !candidate.project.nudgeOnMergeConflict ||
    candidate.artifact.refData.merge_conflict !== "checking" ||
    candidate.artifact.prNumber === null
  )
    return null;
  const artifact = candidate.artifact;
  const project = await prepareForgeDueProject(db, candidate.project);
  const prNumber = candidate.artifact.prNumber;
  const frozen = await freezeForgeProjectConnection(db, project);
  if (!frozen) throw new ProviderCredentialBindingError();
  const source = {
    provider: frozen.provider,
    host: frozen.repository.host,
    forgeRepoId: frozen.repository.id,
    repoUrl: frozen.repository.url,
  };
  if (!authorizesPrArtifactRepository(artifact, source)) return null;
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort();
  }, PROVIDER_READ_TIMEOUT_MS);
  let status: PullRequestStatus;
  try {
    const provider = await forgeDueCall(
      () => prepareForgeRuntimeProvider(db, frozen, { projectId: project.id }),
      () => false,
    );
    status = await forgeDueCall(
      () =>
        provider.getPullRequestStatus({
          number: prNumber,
          deadlineAt: Date.now() + PROVIDER_READ_TIMEOUT_MS,
          signal: controller.signal,
        }),
      () => true,
      () => provider.probe(),
    );
  } catch (error) {
    if (error instanceof ExternalAdmissionSupersededError && error.reason === "owner")
      return await rejectExpiredClaim(db, artifact.id, token, now);
    const wait = await repositoryRuntimeWait(
      db,
      project.accountId,
      error instanceof Error ? error : null,
      now,
    );
    if (wait) return wait;
    return {
      retryable:
        error instanceof Error && isLockContention(error)
          ? sanitizeEffectDiagnostic(error, { expectedContention: true })
          : reportPublicFailure(error, "mergeability-recheck"),
      error: error instanceof Error ? error : new Error("provider failure"),
    };
  } finally {
    clearTimeout(timeout);
  }
  if (!authorizesPrArtifactRepository(artifact, source, status) || status.number !== prNumber)
    throw new GitProviderError("Pull request identity mismatch", 422, "invalid");
  const settlement = await db.transaction(async (tx) => {
    if (!(await lockForgeProjectConnection(tx, frozen, project.id)))
      return { connectionChanged: true };
    const result = await applyMergeabilityStatusInTransaction(
      tx,
      project,
      artifact,
      status.state !== "open" || status.mergeable === true
        ? "mergeable"
        : status.mergeable === false
          ? "conflict"
          : "checking",
      {
        prNumber,
        targetBranch: status.targetBranch,
        headSha: status.headSha,
        evidence: "provider",
        mergeabilityState: status.mergeabilityState,
        repository: { ...source, pullRequestId: status.id },
        verifiedPr: status,
      },
      { token, now },
      productionTaskEntityMutationBoundary(db),
    );
    return { result };
  });
  if ("connectionChanged" in settlement) return { retryable: "connection_changed" };
  await publishProjectWebhookResult(db, settlement.result);
  if (settlement.result.outcome === "fence_rejected")
    return await rejectExpiredClaim(db, artifact.id, token, now);
  const [current] = await db.select().from(artifacts).where(eq(artifacts.id, artifact.id));
  if (current?.refData.merge_conflict !== "checking" || current.mergeabilityNextCheckAt !== null)
    return null;
  const clock = now ? sql`${now}::timestamptz` : dbNow();
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- The live job claim fences only its scheduler attempt counter.
  const [updated] = await db
    .update(artifacts)
    .set({
      mergeabilityCheckAttempts: sql`${artifacts.mergeabilityCheckAttempts} + 1`,
    })
    .where(
      and(
        eq(artifacts.id, artifact.id),
        eq(artifacts.mergeabilityClaimToken, token),
        sql`${artifacts.mergeabilityClaimUntil} > ${clock}`,
        isNull(artifacts.mergeabilityNextCheckAt),
        sql`${artifacts.refData}->>'merge_conflict' = 'checking'`,
        sql`${artifacts.refData}->'mergeabilityEpisode'->>'generation' IS NOT DISTINCT FROM ${mergeabilityEpisode(artifact.refData)?.generation ?? null}`,
      ),
    )
    .returning({ attempts: artifacts.mergeabilityCheckAttempts });
  if (!updated) return await rejectExpiredClaim(db, artifact.id, token, now);
  const delay = MERGEABILITY_DELAYS_MS[updated.attempts];
  if (delay === undefined)
    console.warn("[mergeability] mergeability_recheck_exhausted", {
      taskId: artifact.taskId,
      prNumber,
      headSha: artifact.refData.headSha,
      generation: mergeabilityEpisode(artifact.refData)?.generation,
      attempts: updated.attempts,
      reason:
        status.mergeable === false
          ? "verification_pending"
          : status.mergeabilityState === "checking"
            ? "provider_still_checking"
            : "provider_unknown",
    });
  return delay === undefined ? null : new Date((await dueWorkTime(db, now)).getTime() + delay);
}

export async function runMergeabilityRecheck(
  db: AppDb,
  claimed: typeof artifacts.$inferSelect,
  now?: Date,
): Promise<DueWorkOutcome> {
  return runForgeDueUnit(
    db,
    "artifacts",
    claimed.id,
    () => runMergeabilityRecheckInner(db, claimed, now),
    now,
    { leaseToken: claimed.mergeabilityClaimToken ?? undefined },
  );
}
