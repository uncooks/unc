import { devWitnesses, signedHints } from "./ci-gitlab";
import {
  machineTransaction,
  restarting,
  checkClaim,
  restartDeferral,
} from "@/server/git/forge-recovery";
import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { filterLiveCiAttempts, submittedHeadAttempts } from "./ci-attempt-liveness";
import {
  ciOutcomeOccurrenceId,
  ciOutcomeOccurrenceSql,
  legacyCiOutcomeOccurrenceId,
} from "./ci-outcome-occurrence";
import { assertAccountDeletionAuthorityHeld } from "@/server/db/account-deletion-authority";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import {
  prepareResultReviewTransaction,
  prelockResultReviewTransaction,
} from "@/server/engine/results/review-locks";
import { lockDocumentBindingAuthorities } from "@/server/integrations/provider-sync-storage";
import { insertChatFailureEvent } from "@/server/engine/chat-failure-events";
import { forgeFailureReason } from "@/server/engine/chat-failure-copy";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import { ensureProjectRepositoryId } from "@/server/git/probe-repository";
import { sameRepositoryUrl } from "@/server/git/repo-url";
import {
  captureForgeDueEvidence,
  runForgeDueUnit,
  forgeDueCall,
  forgeDueAdmission,
  forgeOptionalRead,
  forgeOptionalReadDetailed,
  forgeAuthorityFailureKey,
} from "@/server/git/forge-retry";
import { GitProviderError } from "@/server/git/errors";
import { readCiRun } from "@/lib/ci-status";
import type { AccountIntegrationConfig, ArtifactRefData } from "@/server/db/json-types";
import { armTaskRowDeadlines } from "@/server/scheduler/due-work-producers";
import { maybeNotifyTaskReview } from "@/server/engine/review-notify";
import {
  CI_PARKED_WAKE_INTERVAL_MS,
  CI_PARKED_WAKE_WATCHDOG_MS,
  forgeCiHeadCheckedSql,
  isRepositoryRuntimeWaitable,
  repositoryReachAccounts,
  repositoryRuntimeNotHeldSql,
  repositoryRuntimeWait,
  wakePlaceableParkedCiHeads,
  wakePlaceableParkedCiHeadsSql,
  type WokenCiHead,
} from "@/server/runtime/repository-reach";
import { runWithTickWatchdog } from "@/server/lib/tick-watchdog";
import { parentFirstTaskOrder } from "@/server/task-state/task-batch-locks";
import type { AppDb } from "@/server/db/client";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  accountIntegrations,
  artifacts,
  forgeCiHeadStates,
  integrationDeliveryAttachments,
  integrationInbox,
  integrationInboxDeliveries,
  projects,
  resultAttemptPublications,
  resultAttempts,
  resultItems,
  taskResults,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { applyRecoveredCiSettlements } from "./ci-apply";
import { authorizesPrArtifactRepository } from "@/server/engine/pr-artifact-repository";
import { connectionProjectSelection } from "@/server/engine/repo";
import {
  matchesFrozenCiRepository,
  publishProviderSignalReviewPostCommit,
  resolveProviderSignalAttempt,
  type ProviderSignalReviewPostCommit,
} from "@/server/engine/results/provider-signal-review";
import { requestResultChangesInTransaction } from "@/server/engine/results/review";
import { resolveProjectRepositoryId } from "@/server/git/connection";
import { sanitizeCiLogText } from "@/server/git/log-sanitize";
import {
  cancelledCiNames,
  createCiFailureNotice,
  failedCiJobs,
  formatCiUploadRefs,
  type CiJobRead,
} from "./ci-diagnostics";
import {
  CI_NOTICE_MAX_FAILED_JOBS,
  formatCiCancelledSummary,
  type CiNoticeArtifactGap,
  type CiNoticeFile,
  type CiNoticeUnlistedArtifacts,
} from "@/server/engine/messages";
import { isRuntimeAbsentError } from "@/server/git/runtime-required";
import {
  abandonCiArtifactBlob,
  ciArtifactUploadUrl,
  CI_ARTIFACTS_MIME_TYPE,
  findCiArtifactBlob,
} from "./ci-artifact-upload";
import { GithubAppTokenRefusedError } from "@/server/git/errors";
import { missingInstallationPermissions } from "@/server/git/github-app/capabilities";
import { probeGithubInstallationOperation } from "@/server/git/github-app/coverage-source";
import { GITHUB_APP_OPERATION_PERMISSIONS } from "@/server/git/github-app/operation-permissions";
import { ciArtifactsUploadBudgetMs, prepareForgeRuntimeProvider } from "@/server/git/provider";
import type { CheckRunDetails, CiJobArtifact, CommitChecks } from "@/server/git/provider-types";
import { publishProjectWebhookResult } from "@/server/git/webhook-ingest";
import { acceptsCiProgress } from "@/server/integrations/forge/artifact-state";
import {
  boundCiLog,
  ciArtifactsFilename,
  ciLogFilename,
  CI_ARTIFACTS_NOTICE_MAX_BYTES,
  CI_ARTIFACTS_SCOPE_MAX_BYTES,
} from "@/server/integrations/forge/ci-log";
import { emptyWebhookCoreResult } from "@/server/integrations/forge/state-result";
import { prepareInboxAdmissionAccount } from "@/server/integrations/routing/admission";
import {
  claimDueRows,
  completeDueRow,
  defineDueClaim,
  renewDueRowLease,
  type DueRowColumns,
  type DueWorkJob,
  type DueWorkOutcome,
} from "@/server/scheduler/due-work";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { forgeCiHeadHasOwnerSql } from "@/server/scheduler/due-owner-liveness";
import { getFileStorage } from "@/server/storage";
import { abandonBlob, publishBlob, recordBlobWrite, reserveBlob } from "@/server/storage/blobs";
import { finalizePendingUpload } from "@/server/storage/pending-upload";
import { storedObjectHeaders } from "@/server/storage/serve";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import type { Tx } from "@/server/task-state/tx";
import { and, asc, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { dbNow } from "@/server/db/sql-clock";
import { trace } from "@opentelemetry/api";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { admitInboxOccurrence, wakeIntegrationRouting } from "../routing/admission";
import { resolveCodeOwnership } from "../routing/code-ownership";
import { fullGitShaSchema, type IntegrationProvider } from "../routing/registry";
import { RoutingDeferred, RoutingRefusal, RoutingRetry } from "../routing/settlement";
import { eligibleForgeProjects, freezeForgeConnection } from "./authority";
import {
  aggregateCiOutcome,
  CI_FAILED_FINGERPRINT_PREFIX,
  ciGenerationFingerprint,
  ciInventoryFingerprint,
  type CiSettledOutcome,
  isCurrentCiRead,
  nextCiGeneration,
} from "./ci-aggregate";
import {
  forgeCiPayloadSchema,
  forgeFrozenAuthoritySchema,
  type ForgeFrozenAuthority,
} from "./contracts";
import { occurrence } from "./normalize";
import { lockForgeStateAuthorities } from "./state-facts";
import {
  ciHandoffTaskIds,
  ciHandoffTaskIdsForHeads,
  ciHandoffTaskIdsForHeadsQuery,
} from "./ci-handoff";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";

export const FORGE_CI_LEASE_MS = 300_000;
export const CI_PENDING_SAFETY_MS = 120_000;
export const CI_TERMINAL_DEBOUNCE_MS = 30_000;
/** An unsettled read whose key has not changed this long stops safety polling until new demand. */
export const CI_PENDING_STALL_MS = 24 * 60 * 60_000;
export const forgeCiColumns = {
  retryExhaustedAssignments: () => [
    { column: forgeCiHeadStates.eligibleCheckedAt, value: sql`NULL::timestamptz` },
  ],
  externalAdmission: (db, row, options) =>
    forgeDueAdmission(db, "forge_ci_head_states", row.id, options.now),
  table: forgeCiHeadStates,
  idColumn: forgeCiHeadStates.id,
  dueColumn: forgeCiHeadStates.dueAt,
  claimTokenColumn: forgeCiHeadStates.claimToken,
  claimUntilColumn: forgeCiHeadStates.claimUntil,
  retryAttemptsColumn: forgeCiHeadStates.retryAttempts,
  retryNotBeforeColumn: forgeCiHeadStates.retryNotBefore,
  retryLastErrorColumn: forgeCiHeadStates.retryLastError,
  retryFirstFailedAtColumn: forgeCiHeadStates.retryFirstFailedAt,
  retryGaveUpAtColumn: forgeCiHeadStates.retryGaveUpAt,
  rowLock: "update",
} satisfies DueRowColumns<typeof forgeCiHeadStates>;
export type ForgeCiHeadState = typeof forgeCiHeadStates.$inferSelect;
type InventoryRead = Extract<CommitChecks, { status: "ok" }>;
interface ArtifactWitness {
  artifact: typeof artifacts.$inferSelect;
  projectId: string;
}
interface StagedLog {
  blobId: string;
  objectKey: string;
  filename: string;
  uploadId: string;
  sizeBytes: number;
  mimeType: string;
}
interface PreparedLogs {
  staged: StagedLog[];
  summary: string;
  /** `markdown` when `summary` is a `formatCiFailureNotice` text, whose provider strings are already escaped. */
  summaryFormat?: "markdown";
  detailsFailure: string | null;
}
/** The claim, lease or demand moved under this read; the attempt is void and the head re-arms. */
export class StaleCiRead extends Error {
  constructor() {
    super("CI read is stale: claim, lease or demand moved");
    this.name = "StaleCiRead";
  }
}
class LaggingCiInventory extends Error {
  constructor() {
    super("CI inventory lags observed progress");
    this.name = "LaggingCiInventory";
  }
}

function reviewRepository(row: ForgeCiHeadState) {
  return {
    provider: row.provider,
    host: row.host,
    forgeRepoId: row.forgeRepoId,
    repoUrl: row.authority.repository.url,
  };
}
function ownershipInput(row: ForgeCiHeadState) {
  return {
    accountId: row.accountId,
    provider: row.provider,
    host: row.host,
    repoId: row.forgeRepoId,
    repoUrl: row.authority.repository.url,
    headSha: row.headSha,
  };
}

/** Read-start witnesses include PRs discovered after webhook normalization. */
async function readArtifactWitnesses(db: AppDb, row: ForgeCiHeadState): Promise<ArtifactWitness[]> {
  const rows = await db
    .select({
      artifact: artifacts,
      projectId: tasks.projectId,
      project: connectionProjectSelection(),
    })
    .from(artifacts)
    .innerJoin(tasks, eq(tasks.id, artifacts.taskId))
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(projects.accountId, row.accountId),
        eq(projects.gitProvider, row.provider),
        eq(artifacts.type, "pr"),
        ne(taskStates.phase, "closed"),
        sql`lower(${artifacts.refData}->>'headSha') = ${row.headSha}`,
      ),
    )
    .orderBy(asc(tasks.id), asc(artifacts.id));
  const witnesses: ArtifactWitness[] = [];
  const source = reviewRepository(row);
  for (const witness of rows) {
    if (
      witness.project.repoUrl &&
      new URL(witness.project.repoUrl).host === row.host &&
      (await resolveProjectRepositoryId(db, witness.project)) === row.forgeRepoId
    ) {
      if (authorizesPrArtifactRepository(witness.artifact, source))
        witnesses.push({ artifact: witness.artifact, projectId: witness.projectId });
    }
  }
  return witnesses;
}

/** Union exact-head inventory with every known MR witness; unknown is not an empty success. */
async function readHeadInventory(
  db: AppDb,
  row: ForgeCiHeadState,
  witnesses: ArtifactWitness[],
  projectId: string,
): Promise<CommitChecks> {
  const numbers =
    row.provider === "gitlab"
      ? [
          ...new Set([
            ...row.prWitnesses.map((witness) => witness.prNumber).filter(Boolean),
            ...witnesses.flatMap(({ artifact }) => (artifact.prNumber ? [artifact.prNumber] : [])),
          ]),
        ].sort((a, b) => a - b)
      : [];
  const provider = await forgeDueCall(
    () => prepareForgeRuntimeProvider(db, row.authority, { projectId }),
    () => false,
    undefined,
    numbers.length ? "getPullRequestTarget" : "readCommitChecks",
  );
  const { inventory } = await collectCiInventory(db, row, provider, numbers);
  if (inventory.status === "ok") await recoverChecks(db, row, inventory, witnesses);
  return inventory;
}

function renewInventory(db: AppDb, row: ForgeCiHeadState) {
  if (!restarting())
    return renewDueRowLease(db, forgeCiColumns, row.id, row.claimToken ?? "", FORGE_CI_LEASE_MS);
  return machineTransaction(db, async (tx) => {
    await checkClaim(tx);
    await tx
      .select({ id: forgeCiHeadStates.id })
      .from(forgeCiHeadStates)
      .where(eq(forgeCiHeadStates.id, row.id))
      .for("update", { noWait: true });
    return renewDueRowLease(tx, forgeCiColumns, row.id, row.claimToken ?? "", FORGE_CI_LEASE_MS);
  });
}

/** Collect the full union without applying partial facts. */
export async function collectCiInventory(
  db: AppDb,
  row: ForgeCiHeadState,
  provider: Awaited<ReturnType<typeof prepareForgeRuntimeProvider>>,
  numbers: number[],
  pinned?: ReturnType<typeof import("./ci-pinned-owners").pinnedRequests>,
): Promise<{
  inventory: CommitChecks;
  byMr: ReadonlyMap<number, InventoryRead>;
  displaced?: ReadonlySet<number>;
  retry?: () => never;
}> {
  const partial: { retry?: () => never; limited: boolean } = { limited: false };
  const hints = pinned ? await signedHints(db, row) : [];
  const byMr = new Map<number, InventoryRead>();
  function inventoryCall<T>(
    run: () => Promise<T>,
    success: (value: T) => boolean,
    probe: (() => Promise<object>) | undefined,
    operation: string,
    failure?: (value: T) => Error | null,
    scopedMr = false,
  ) {
    let transient: GitProviderError | undefined;
    return forgeDueCall<T | null>(
      async () => {
        try {
          return await run();
        } catch (error) {
          // A cooldown stops collection immediately. With no verified
          // sibling, propagate the failure without touching settlement.
          if (
            pinned &&
            row.provider === "gitlab" &&
            byMr.size &&
            error instanceof GitProviderError &&
            error.errorClass === "rate_limited"
          ) {
            partial.limited = true;
            transient = error;
          }
          // Only isolate a provider's transient failure on one exact MR.
          // Credential, identity, lease and diagnostic failures abort the read.
          if (
            pinned &&
            row.provider === "gitlab" &&
            scopedMr &&
            numbers.length > 1 &&
            error instanceof GitProviderError &&
            error.errorClass === "transient" &&
            (error.statusCode === null || (error.statusCode >= 500 && error.statusCode < 600))
          )
            transient = error;
          if (
            !pinned ||
            !(error instanceof GitProviderError) ||
            (error.statusCode !== 404 && error.errorClass !== "not_found")
          )
            throw error;
          try {
            const proof = await provider.readCommitChecks({ sha: row.headSha });
            // A missing MR cannot invalidate its siblings once the same
            // credential has positively verified the repository commit.
            if (scopedMr && row.provider === "gitlab" && proof.status === "ok") return null;
          } catch (diagnostic) {
            if (
              !(diagnostic instanceof GitProviderError) ||
              (diagnostic.statusCode !== 404 && diagnostic.errorClass !== "not_found")
            )
              throw diagnostic;
          }
          throw new GitProviderError("Inventory changed during read", 503, "transient");
        }
      },
      (value) => value === null || success(value),
      probe,
      operation,
      failure ? (value) => (value === null ? null : failure(value)) : undefined,
    ).catch((error: Error) => {
      if (!transient || error !== transient) throw error;
      // A later successful operation can clear the same retry key. Restore
      // the failed call's evidence only after the usable siblings commit.
      const restore = captureForgeDueEvidence();
      if (partial.limited || !partial.retry)
        partial.retry = () => {
          restore();
          throw error;
        };
      return undefined;
    });
  }
  const displaced = new Set<number>();
  const validated: { number: number; id: string }[] = [];
  for (const number of numbers) {
    if (!(await renewInventory(db, row))) throw new StaleCiRead();
    const target = await inventoryCall(
      () => provider.getPullRequestTarget({ number }),
      () => true,
      pinned ? undefined : () => provider.probe(),
      "getPullRequestTarget",
      undefined,
      true,
    );
    if (target === undefined) continue;
    if (!target) {
      displaced.add(number);
      continue;
    }
    if (
      pinned &&
      (target.number !== number ||
        pinned.some((a) => a.prNumber === number && a.refData.providerId !== target.id))
    )
      throw new GitProviderError("MR witness changed", 503, "transient");
    if (target.headSha.toLowerCase() === row.headSha) validated.push({ number, id: target.id });
    else if (pinned) displaced.add(number);
  }
  if (!validated.length) partial.retry?.();
  const reads: InventoryRead[] = [];
  let unknown = false;
  // Each witnessed read includes exact-SHA pipelines as well as its validated synthetic MR pipeline.
  for (const mr of validated.length ? validated : [undefined]) {
    if (!(await renewInventory(db, row))) throw new StaleCiRead();
    const retainedPipelineIds = [
      ...new Set([
        ...(pinned?.flatMap((a) =>
          mr && a.prNumber === mr.number && a.retainedPipeline ? [String(a.retainedPipeline)] : [],
        ) ?? []),
        ...hints.flatMap((h) => (h.id && (!h.mr || h.mr === mr?.number) ? [h.id] : [])),
      ]),
    ].slice(0, 100);
    const read = await inventoryCall(
      () =>
        provider.readCommitChecks({
          ...(retainedPipelineIds.length ? { retainedPipelineIds } : {}),
          sha: row.headSha,
          ...(mr
            ? { pullRequestNumber: mr.number, ...(pinned ? { expectedPullRequestId: mr.id } : {}) }
            : {}),
        }),
      (read) => read.status !== "unknown",
      pinned ? undefined : () => provider.probe(),
      "readCommitChecks",
      (read) =>
        read.status === "unknown"
          ? new GitProviderError("Commit-check inventory unavailable", 503, "transient")
          : null,
      !!mr && numbers.length > 1,
    );
    if (partial.limited) break;
    if (read === undefined) continue;
    if (!read) {
      if (mr) displaced.add(mr.number);
      continue;
    }
    if (read.status === "missing_commit") return { inventory: read, byMr, displaced };
    if (read.status !== "ok") {
      unknown = true;
      continue;
    }
    if (pinned && row.provider === "gitlab") {
      const common = read.commonPipelineIds;
      const parents = new Set(
        read.items.filter((i) => i.kind === "pipeline" && i.id === i.pipelineId).map((i) => i.id),
      );
      const allowed = new Set([
        ...(common ?? []),
        ...(mr && read.mrPipelineId ? [read.mrPipelineId] : []),
      ]);
      if (
        !common ||
        !read.excludedTagPipelineIds ||
        new Set(read.excludedTagPipelineIds).size !== read.excludedTagPipelineIds.length ||
        read.excludedTagPipelineIds.some(
          (id) =>
            !retainedPipelineIds.includes(id) ||
            allowed.has(id) ||
            read.commonReplacements?.some((r) => r.previous === id),
        ) ||
        new Set(read.commonReplacements?.map((r) => r.previous)).size !==
          (read.commonReplacements?.length ?? 0) ||
        new Set(common).size !== common.length ||
        read.commonReplacements?.some(
          ({ previous, current }) =>
            !retainedPipelineIds.includes(previous) ||
            allowed.has(previous) ||
            !common.includes(current) ||
            !Number.isSafeInteger(Number(current)) ||
            Number(current) <= Number(previous),
        ) ||
        (mr ? read.mrPipelineId === undefined : read.mrPipelineId !== undefined) ||
        [...allowed].some((id) => !parents.has(id)) ||
        read.items.some(
          (i) =>
            !i.pipelineId ||
            !allowed.has(i.pipelineId) ||
            !["pipeline", "job", "bridge"].includes(i.kind),
        ) ||
        read.settlements.some((s) => !allowed.has(String(s.progress?.pipelineId))) ||
        read.failedJobs.some(
          (job) => !read.items.some((i) => i.kind === "job" && i.id === job.jobId),
        )
      ) {
        unknown = true;
        continue;
      }
    }
    // A standalone branch read is already the complete inventory. Keep
    // replacement proofs attached to that sample, not a union of MR reads.
    if (!mr && pinned && row.provider === "gitlab") return { inventory: read, byMr, displaced };
    if (mr && pinned) {
      // Preserve common progress alongside the exact request. Artifact
      // watermarks select their own lane, never another MR's numeric clock.
      if (read.mrPipelineId === null || Number.isSafeInteger(Number(read.mrPipelineId)))
        byMr.set(mr.number, read);
    }
    reads.push(read);
  }
  if (!reads.length) partial.retry?.();
  // Omitted exact reads remain held by settlement. Only pinned GitLab has
  // per-MR evidence; a partial sample cannot stand in for a scalar union.
  if ((unknown && !(pinned && row.provider === "gitlab")) || !reads.length)
    return { inventory: { status: "unknown" }, byMr, displaced };
  const items = new Map<string, InventoryRead["items"][number]>(),
    settlements = new Map<string, InventoryRead["settlements"][number]>(),
    failedJobs = new Map<string, InventoryRead["failedJobs"][number]>();
  for (const read of reads) {
    for (const item of read.items) {
      const key = JSON.stringify([item.kind, item.id, item.attempt]);
      const prior = items.get(key);
      if (
        pinned &&
        row.provider === "gitlab" &&
        prior &&
        !reads.every(
          (r) =>
            r.commonPipelineIds?.includes(item.pipelineId ?? "") === true ||
            !r.items.some((i) => i.pipelineId === item.pipelineId),
        ) &&
        hashTaskStatePayload(item) !== hashTaskStatePayload(prior)
      )
        return { inventory: { status: "unknown" }, byMr: new Map(), displaced };
      items.set(key, item);
    }
    for (const settlement of read.settlements)
      settlements.set(hashTaskStatePayload(settlement), settlement);
    for (const job of read.failedJobs)
      failedJobs.set(JSON.stringify([job.checkName, job.jobId]), job);
  }
  const inventory: InventoryRead = {
    status: "ok",
    excludedTagPipelineIds: [...new Set(reads.flatMap((r) => r.excludedTagPipelineIds ?? []))],
    commonPipelineIds: [...new Set(reads.flatMap((r) => r.commonPipelineIds ?? []))],
    items: [...items.values()],
    settlements: [...settlements.values()],
    failedJobs: [...failedJobs.values()],
  };
  return { inventory, byMr, displaced, retry: partial.retry };
}

/** Lock every owner first; no aggregate lock can precede a task or artifact lock. */
/** Locks owners in order; returns the locked tasks that are closed. */
async function lockOwners(tx: Tx, taskIds: string[], artifactIds: string[]): Promise<Set<string>> {
  const ids = [...new Set(taskIds)].sort();
  const closed = new Set<string>();
  if (ids.length) {
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(inArray(tasks.id, ids))
      .orderBy(...parentFirstTaskOrder)
      .for(TASK_ROW_LOCK);
    const states = await tx
      .select({ id: taskStates.taskId, phase: taskStates.phase })
      .from(taskStates)
      .where(inArray(taskStates.taskId, ids))
      .orderBy(asc(taskStates.taskId))
      .for("update");
    for (const state of states) if (state.phase === "closed") closed.add(state.id);
  }
  if (artifactIds.length)
    await tx
      .select({ id: artifacts.id })
      .from(artifacts)
      .where(inArray(artifacts.id, [...new Set(artifactIds)].sort()))
      .orderBy(asc(artifacts.id))
      .for("update");
  return closed;
}
/**
 * Next read of a head the provider has not settled. Safety reads back off from the
 * time the read key (inventory fingerprint, `lagging`, `empty_terminal`) last changed
 * and stop 24h later; new demand still gets a read. An ownerless head never
 * safety-polls: webhooks and owner producers demand its reads.
 */
export async function scheduleUnsettledHead(
  tx: Tx,
  current: ForgeCiHeadState,
  key: string,
  baseMs: number,
  pinnedOwner?: boolean,
): Promise<{ next: Date | null }> {
  const now = await dueWorkTime(tx);
  const since =
    current.pendingFingerprint === key && current.pendingSince ? current.pendingSince : now;
  const [head] =
    pinnedOwner !== undefined
      ? [{ owned: pinnedOwner }]
      : await tx
          .execute<{ owned: boolean }>(sql`
    SELECT ${forgeCiHeadHasOwnerSql()} AS owned
    FROM ${forgeCiHeadStates} WHERE ${forgeCiHeadStates.id} = ${current.id}`)
          .then((r) => r.rows);
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Head scheduling metadata on the locked aggregate row.
  await tx
    .update(forgeCiHeadStates)
    .set({ pendingFingerprint: key, pendingSince: since })
    .where(eq(forgeCiHeadStates.id, current.id));
  const stop = since.getTime() + CI_PENDING_STALL_MS;
  if (!head?.owned || now.getTime() >= stop) return { next: null };
  const elapsed = now.getTime() - since.getTime();
  return { next: new Date(Math.min(now.getTime() + Math.max(baseMs, elapsed), stop)) };
}

async function lockCurrentRead(tx: Tx, sampled: ForgeCiHeadState): Promise<ForgeCiHeadState> {
  const [current] = await tx
    .select()
    .from(forgeCiHeadStates)
    .where(eq(forgeCiHeadStates.id, sampled.id))
    .for("update");
  if (!current || !isCurrentCiRead(current, sampled, await dueWorkTime(tx)))
    throw new StaleCiRead();
  return current;
}

/** GitLab's single presentation watermark cannot invalidate independent pipeline inventory. */
export function inventoryLagsProgress(
  refData: ArtifactRefData,
  read: InventoryRead,
  provider: "github" | "gitlab",
): boolean {
  const pipelineId = provider === "gitlab" ? readCiRun(refData)?.pipelineId : undefined;
  if (pipelineId !== undefined) {
    const pipelines = read.items.filter((item) => item.kind === "pipeline");
    if (pipelines.length && pipelines.every((item) => Number(item.id) < pipelineId)) return true;
  }
  return read.settlements.some(
    ({ progress }) =>
      progress &&
      (pipelineId === undefined || progress.pipelineId === pipelineId) &&
      !acceptsCiProgress(refData, progress),
  );
}

/** Apply gates even while the aggregate is pending; stale observations mutate nothing. */
async function recoverChecks(
  db: AppDb,
  row: ForgeCiHeadState,
  read: InventoryRead,
  witnesses: ArtifactWitness[],
) {
  const result = await db.transaction(async (tx) => {
    const eligible = await lockForgeStateAuthorities(tx, [
      row.authority,
      ...row.candidateAuthorities,
    ]);
    if (!(await eligibleForgeProjects(tx, row.authority)).length)
      throw new RoutingRetry("connection_changed");
    const allowed = new Set(eligible.map((project) => project.id));
    if (!allowed.size) throw new RoutingRetry("connection_changed");
    const closed = await lockOwners(
      tx,
      witnesses.map(({ artifact }) => artifact.taskId),
      witnesses.map(({ artifact }) => artifact.id),
    );
    await lockCurrentRead(tx, row);
    const result = emptyWebhookCoreResult();
    // A settled GitHub head gets its single chat settle event from this read:
    // current invocations only, one entry per job, nothing still queued or running.
    const outcome = aggregateCiOutcome(read.items);
    const settledFingerprint =
      row.provider === "github" && outcome !== "pending" && outcome !== "unknown"
        ? ciInventoryFingerprint(read.items)
        : null;
    for (const witness of witnesses) {
      const project = eligible.find((candidate) => candidate.id === witness.projectId);
      if (!project) continue;
      const [current] = await tx
        .select()
        .from(artifacts)
        .where(eq(artifacts.id, witness.artifact.id));
      if (
        !current ||
        current.prNumber === null ||
        current.refData.headSha !== row.headSha ||
        !authorizesPrArtifactRepository(current, reviewRepository(row))
      )
        continue;
      if (inventoryLagsProgress(current.refData, read, row.provider))
        throw new LaggingCiInventory();
      const acknowledge =
        current.ciReconcileHead === row.headSha &&
        hashTaskStatePayload(current.refData) === hashTaskStatePayload(witness.artifact.refData) &&
        read.settlements.length > 0 &&
        read.settlements.every(
          (settlement) =>
            settlement.progress &&
            settlement.progress.jobs.length > 0 &&
            acceptsCiProgress(current.refData, settlement.progress),
        );
      const next = await applyRecoveredCiSettlements(
        tx,
        project,
        {
          id: current.id,
          taskId: current.taskId,
          prNumber: current.prNumber,
          headSha: row.headSha,
        },
        read.settlements,
        // Only an open task's PR gets the settle row.
        closed.has(current.taskId) ? null : settledFingerprint,
      );
      result.publications.events.push(...next.publications.events);
      result.publications.taskIds.push(...next.publications.taskIds);
      result.effectIds.push(...next.effectIds);
      if (acknowledge) {
        // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- The exact-head artifact and aggregate observation are fenced above; acknowledging demand shares the settlements' transaction.
        await tx
          .update(artifacts)
          .set({ ciReconcileHead: null })
          .where(eq(artifacts.id, current.id));
      }
    }
    return result;
  });
  await publishProjectWebhookResult(db, result);
}

type FailedCiJob = InventoryRead["failedJobs"][number];

/**
 * Per failed job: list its CI artifacts, then have the runtime repack one
 * scope's artifacts (a GitHub run's, shared by its jobs, or a GitLab job's)
 * into one zip it streams to a single-writer capability. Every read is
 * optional: a failure leaves a "download failed" fact on the notice and
 * never fails the settlement; certified-unsent dispatch contention re-arms
 * the settlement instead. Only the blob the admitted writer recorded at
 * the reported size is staged; any other blob of the attempt is abandoned.
 */
function ciArtifactCollector(input: {
  db: AppDb;
  authority: ForgeFrozenAuthority;
  projectId: string;
  client: () => ReturnType<typeof prepareForgeRuntimeProvider>;
  renew: () => Promise<void>;
  staged: StagedLog[];
}) {
  const { db, authority, projectId, client, renew, staged } = input;
  const options = { projectId };
  const gaps = new Map<string, CiNoticeArtifactGap & { jobs: string[] }>();
  const unlisted: CiNoticeUnlistedArtifacts[] = [];
  const scopes = new Map<string, { file: CiNoticeFile | null; keys: string[] }>();
  let attachedBytes = 0;
  const addGap = (key: string, job: string, gap: Omit<CiNoticeArtifactGap, "jobs">) => {
    const current = gaps.get(key) ?? { ...gap, jobs: [] };
    if (!current.jobs.includes(job)) current.jobs.push(job);
    gaps.set(key, current);
  };
  const list = (job: FailedCiJob) =>
    forgeOptionalRead(
      db,
      forgeAuthorityFailureKey(authority, "forge_ci_read", "listCiJobArtifacts"),
      async () => (await client()).listCiJobArtifacts(job.jobId),
      options,
    );
  async function upload(
    job: FailedCiJob,
    scope: string,
    wanted: CiJobArtifact[],
    maxBytes: number,
    note: (artifact: { id: string; name: string }, reason: CiNoticeArtifactGap["reason"]) => void,
  ): Promise<CiNoticeFile | null> {
    const attemptId = randomUUID();
    const filename = ciArtifactsFilename(scope, job.checkName, job.jobId);
    let file: CiNoticeFile | null = null;
    try {
      await renew();
      const uploadUrl = await ciArtifactUploadUrl(attemptId, {
        maxBytes,
        budgetMs: ciArtifactsUploadBudgetMs(maxBytes),
      });
      const result = await forgeOptionalRead(
        db,
        forgeAuthorityFailureKey(authority, "forge_ci_read", "uploadCiArtifacts"),
        async () =>
          (await client()).uploadCiArtifacts({
            id: job.jobId,
            scope,
            artifactIds: wanted.map((artifact) => artifact.id),
            uploadUrl,
            filename,
            maxBytes,
          }),
        options,
      );
      const blob = result?.included.length ? await findCiArtifactBlob(db, attemptId) : null;
      if (!result || (result.included.length && blob?.sizeBytes !== result.sizeBytes)) {
        for (const artifact of wanted) note(artifact, "download_failed");
        return null;
      }
      for (const omitted of result.omitted) note(omitted, omitted.reason);
      if (!blob) return null;
      const uploadId = randomUUID();
      staged.push({
        blobId: blob.id,
        objectKey: blob.objectKey,
        filename,
        uploadId,
        sizeBytes: result.sizeBytes,
        mimeType: CI_ARTIFACTS_MIME_TYPE,
      });
      attachedBytes += result.sizeBytes;
      file = { filename, uploadId };
      return file;
    } finally {
      if (!file) await abandonCiArtifactBlob(db, attemptId).catch(() => undefined);
    }
  }
  return {
    async collect(job: FailedCiJob): Promise<CiNoticeFile | null> {
      await renew();
      const listed = await list(job);
      if (!listed) {
        addGap("listing", job.name, { name: "artifacts", reason: "download_failed" });
        return null;
      }
      const known = scopes.get(listed.scope);
      if (known) {
        for (const key of known.keys) {
          const gap = gaps.get(key);
          if (gap && !gap.jobs.includes(job.name)) gap.jobs.push(job.name);
        }
        return known.file;
      }
      const entry = { file: null as CiNoticeFile | null, keys: [] as string[] };
      scopes.set(listed.scope, entry);
      const sizes = new Map(listed.artifacts.map((artifact) => [artifact.id, artifact.sizeBytes]));
      const note = (
        artifact: { id: string; name: string },
        reason: CiNoticeArtifactGap["reason"],
      ) => {
        const key = JSON.stringify([listed.scope, artifact.id]);
        if (!entry.keys.includes(key)) entry.keys.push(key);
        const sizeBytes = reason === "too_large" ? sizes.get(artifact.id) : undefined;
        addGap(key, job.name, {
          name: artifact.name,
          reason,
          ...(sizeBytes === undefined ? {} : { sizeBytes }),
        });
      };
      if (listed.truncated && listed.totalCount > listed.artifacts.length)
        unlisted.push({
          runId: listed.scope.slice(listed.scope.indexOf(":") + 1),
          count: listed.totalCount - listed.artifacts.length,
        });
      const maxBytes = Math.min(
        CI_ARTIFACTS_SCOPE_MAX_BYTES,
        CI_ARTIFACTS_NOTICE_MAX_BYTES - attachedBytes,
      );
      const wanted: CiJobArtifact[] = [];
      for (const artifact of listed.artifacts) {
        if (artifact.expired) note(artifact, "expired");
        else if (maxBytes <= 0 || artifact.sizeBytes > maxBytes) note(artifact, "too_large");
        else wanted.push(artifact);
      }
      if (wanted.length) entry.file = await upload(job, listed.scope, wanted, maxBytes, note);
      return entry.file;
    },
    facts: () => ({ gaps: [...gaps.values()], unlisted }),
  };
}

/** Overflow lists a notice attaches when it can't hold them. */
const CI_OVERFLOW_FILES = {
  checkOutput: "ci-check-output.txt",
  tests: "ci-failed-tests.txt",
  annotations: "ci-annotations.txt",
} as const;

/**
 * Only pending blobs escape this phase: task-visible rows are written by the
 * final fenced transaction. Every attachment the notice links is staged here
 * under its final upload id; any staging failure fails the settlement, so no
 * notice goes out missing an attachment.
 */
export async function prepareFailureLogs(
  db: AppDb,
  row: ForgeCiHeadState,
  read: InventoryRead,
  authority: ForgeFrozenAuthority,
  projectId: string,
  client = () => prepareForgeRuntimeProvider(db, authority, { projectId }),
): Promise<PreparedLogs> {
  const storage = getFileStorage();
  const staged: StagedLog[] = [];
  const stage = async (filename: string, body: Buffer, uploadId = randomUUID()) => {
    const blob = await reserveBlob(db, {
      backend: storage.backend,
      kind: "upload",
      key: `uploads/${randomUUID()}`,
    });
    staged.push({
      blobId: blob.id,
      objectKey: blob.objectKey,
      filename,
      uploadId,
      sizeBytes: body.length,
      mimeType: "text/plain",
    });
    const stored = await storage.put(blob.objectKey, body, {
      contentLength: body.length,
      headers: storedObjectHeaders("upload", { filename, mimeType: "text/plain" }),
    });
    await recordBlobWrite(db, blob.id, stored);
    return { filename, uploadId };
  };
  const renew = async () => {
    if (!(await renewInventory(db, row))) throw new StaleCiRead();
  };
  const artifacts = ciArtifactCollector({ db, authority, projectId, client, renew, staged });
  try {
    const reads: CiJobRead[] = [];
    const detailsFailures = new Set<string>();
    for (const [index, job] of failedCiJobs(read).entries()) {
      await renew();
      let text = "",
        details: CheckRunDetails | null = null;
      try {
        const detailRead = await forgeOptionalReadDetailed(
          db,
          forgeAuthorityFailureKey(authority, "forge_ci_read", "readFailedJobDetails"),
          async () => (await client()).getCheckRunDetails(job.jobId),
          { projectId },
        );
        if (detailRead.status === "failed")
          detailsFailures.add(
            forgeFailureReason({
              provider: row.provider,
              ...detailRead.forgeDetail,
              cause: detailRead.publicCode,
              operation: "read CI details",
            }),
          );
        if (detailRead.status === "ok") {
          details = detailRead.data;
          const labels = { logs: "logs", trace: "trace", testReport: "test report" };
          for (const failure of details.componentErrors ?? []) {
            const component = labels[failure.component];
            const reason = forgeFailureReason({
              provider: row.provider,
              cause: failure.publicCode,
              operation: `read CI details for ${component}`,
              httpStatus: failure.httpStatus,
              providerMessage: failure.message,
            });
            detailsFailures.add(
              failure.publicCode === "unknown" &&
                failure.httpStatus === undefined &&
                !failure.message
                ? reason
                : `${component}: ${reason}`,
            );
          }
        }
        text = sanitizeCiLogText(details?.logText ?? details?.failedStep?.logText ?? "");
      } catch (error) {
        // Failure details are optional; the authoritative outcome still routes.
        // Certified-unsent contention re-arms the settlement instead.
        if (restartDeferral(error) || error instanceof UnsentDispatchContentionError) throw error;
      }
      // Only the jobs the notice lists get their logs attached.
      const log =
        text && index < CI_NOTICE_MAX_FAILED_JOBS
          ? await stage(ciLogFilename(job.checkName, job.jobId), boundCiLog(text))
          : null;
      const zip = index < CI_NOTICE_MAX_FAILED_JOBS ? await artifacts.collect(job) : null;
      reads.push({ job, details, log, artifacts: zip });
    }
    const overflowFiles = {
      checkOutput: { filename: CI_OVERFLOW_FILES.checkOutput, uploadId: randomUUID() },
      tests: { filename: CI_OVERFLOW_FILES.tests, uploadId: randomUUID() },
      annotations: { filename: CI_OVERFLOW_FILES.annotations, uploadId: randomUUID() },
    };
    const notice = createCiFailureNotice(
      row.headSha,
      read,
      reads,
      overflowFiles,
      artifacts.facts(),
    );
    for (const key of ["checkOutput", "tests", "annotations"] as const) {
      const body = notice.overflow[key];
      if (body !== undefined)
        await stage(
          overflowFiles[key].filename,
          Buffer.from(body, "utf8"),
          overflowFiles[key].uploadId,
        );
    }
    return {
      staged,
      summary: notice.text,
      summaryFormat: "markdown",
      detailsFailure: [...detailsFailures].join("\n") || null,
    };
  } catch (error) {
    for (const log of staged) await abandonBlob(db, log.blobId).catch(() => undefined);
    throw error;
  }
}

async function readSubmittedCiReviewCandidate(
  tx: Tx,
  row: ForgeCiHeadState,
  attempts: readonly { taskId: string; attemptId: string }[],
  projectId: string,
) {
  const repository = reviewRepository(row);
  for (const pending of attempts) {
    const [task] = await tx
      .select({ projectId: tasks.projectId })
      .from(tasks)
      .where(eq(tasks.id, pending.taskId));
    if (task?.projectId !== projectId) continue;
    const [attempt] = await tx
      .select()
      .from(resultAttempts)
      .where(
        and(eq(resultAttempts.id, pending.attemptId), eq(resultAttempts.taskId, pending.taskId)),
      );
    if (attempt?.state !== "submitted") continue;
    const [publication] = await tx
      .select()
      .from(resultAttemptPublications)
      .where(
        and(
          eq(resultAttemptPublications.attemptId, pending.attemptId),
          eq(resultAttemptPublications.taskId, pending.taskId),
          eq(resultAttemptPublications.submittedHeadSha, row.headSha),
        ),
      )
      .limit(1);
    if (
      !(await matchesFrozenCiRepository(tx, {
        taskId: pending.taskId,
        attemptId: pending.attemptId,
        headSha: row.headSha,
        repository,
        publication,
        pendingSubmission: true, // This attempt was frozen on the authenticated CI occurrence.
      }))
    )
      continue;
    if (publication) {
      const open = await resolveProviderSignalAttempt(tx, {
        taskId: pending.taskId,
        expectedAttemptId: pending.attemptId,
        repository,
        headSha: row.headSha,
        prNumber: publication.providerPullRequestNumber,
      });
      if (open) return { taskId: pending.taskId, ...open };
      continue;
    }
    const [state] = await tx.select().from(taskStates).where(eq(taskStates.taskId, pending.taskId));
    if (
      state?.phase !== "assess" ||
      (state.assessMode !== "deliverable" && state.assessMode !== "dormant")
    )
      continue;
    const [result] = await tx
      .select({ id: taskResults.id })
      .from(taskResults)
      .where(
        and(
          eq(taskResults.id, attempt.resultId),
          eq(taskResults.taskId, pending.taskId),
          eq(taskResults.currentAttemptId, pending.attemptId),
          eq(taskResults.state, "open"),
          eq(taskResults.cycle, state.cycle),
        ),
      );
    if (!result) continue;
    const [snapshot] = await tx
      .select({ id: resultItems.id })
      .from(resultItems)
      .where(
        and(
          eq(resultItems.attemptId, pending.attemptId),
          eq(resultItems.role, "primary"),
          inArray(resultItems.registeredType, ["repository_snapshot", "goal_child_snapshot"]),
          eq(resultItems.snapshotHeadSha, row.headSha),
        ),
      );
    if (snapshot)
      return {
        taskId: pending.taskId,
        resultId: result.id,
        attemptId: pending.attemptId,
      };
  }
  return null;
}

async function decideSubmittedAttempts(
  tx: Tx,
  row: ForgeCiHeadState,
  attempts: readonly { taskId: string; attemptId: string }[],
  projectId: string,
  requireHeldPrelock: boolean | undefined,
): Promise<ProviderSignalReviewPostCommit[]> {
  const candidate = await readSubmittedCiReviewCandidate(tx, row, attempts, projectId);
  if (!candidate) return [];
  const { taskId, resultId, attemptId } = candidate;
  const feedback = `CI failed on submitted head ${row.headSha}.`;
  const commandId = `forge-ci:${row.id}:${attemptId}:${row.generation}`;
  const decision = await requestResultChangesInTransaction(
    tx,
    {
      taskId,
      resultId,
      attemptId,
      actor: { kind: "system", ingress: "git_webhook" },
      feedback,
      commandId,
    },
    { feedback: "none", requireHeldPrelock },
  );
  return decision.postCommit ? [decision.postCommit] : [];
}

/** Existing settled occurrences preserve once-only routing across fingerprint upgrades. */
export async function settledGeneration(
  db: AppDb | Tx,
  row: ForgeCiHeadState,
  outcome: CiSettledOutcome,
  read: InventoryRead,
): Promise<number> {
  if (row.pendingAttempts.length && row.lastOutcome === outcome) return row.generation + 1;
  const branch = row.observedBranches.length === 1 ? (row.observedBranches[0] ?? null) : null;
  const fingerprint = ciGenerationFingerprint(outcome, read.items, branch);
  if (row.lastOutcome !== outcome || row.lastFingerprint === fingerprint)
    return nextCiGeneration(row, outcome, fingerprint);
  // A failed-items identity that changed is a new generation without legacy lookups.
  if (row.lastFingerprint?.startsWith(CI_FAILED_FINGERPRINT_PREFIX))
    return nextCiGeneration(row, outcome, fingerprint);
  // An unprefixed failed fingerprint represents the full inventory and its observed branch.
  const failed = outcome === "failed";
  if (failed && row.lastFingerprint === ciInventoryFingerprint(read.items, branch))
    return row.generation;
  const branchless = row.lastFingerprint === ciInventoryFingerprint(read.items);
  if (!failed && !branchless) return nextCiGeneration(row, outcome, fingerprint);
  const [previous] = await db
    .select({ payload: integrationInbox.payload })
    .from(integrationInbox)
    .where(
      and(
        eq(integrationInbox.accountId, row.accountId),
        eq(integrationInbox.provider, row.provider),
        ciOutcomeOccurrenceSql(row, row.generation),
      ),
    )
    .limit(1);
  const payload = forgeCiPayloadSchema.safeParse(previous?.payload);
  if (
    payload.success &&
    ((branchless && payload.data.branch === branch) ||
      // Only the observed branch changed since that failure.
      (failed &&
        row.lastFingerprint === ciInventoryFingerprint(read.items, payload.data.branch ?? null)))
  )
    return row.generation;
  return nextCiGeneration(row, outcome, fingerprint);
}

/** Claim-token-fenced write to the claimed head; false once the claim moved on. */
async function updateClaimedHead(
  db: import("@/server/runtime/session-authority").AppDbOrTx,
  row: ForgeCiHeadState,
  values: PgUpdateSetSource<typeof forgeCiHeadStates>,
): Promise<boolean> {
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Claimed CI head bookkeeping; no task owner state changes.
  const updated = await db
    .update(forgeCiHeadStates)
    .set(values)
    .where(
      and(
        eq(forgeCiHeadStates.id, row.id),
        eq(forgeCiHeadStates.claimToken, row.claimToken ?? ""),
        eq(forgeCiHeadStates.demandRevision, row.demandRevision),
        eq(forgeCiHeadStates.observationRevision, row.observationRevision),
      ),
    )
    .returning({ id: forgeCiHeadStates.id });
  return updated.length > 0;
}

/**
 * Eligible authority and project for the head. A frozen authority outdated by a
 * connection change is re-frozen from the current connection and persisted.
 */
async function currentCiAuthority(
  db: AppDb,
  row: ForgeCiHeadState,
): Promise<{ row: ForgeCiHeadState; projectId: string } | "superseded" | null> {
  for (const candidate of [row.authority, ...row.candidateAuthorities]) {
    const projectId = (await eligibleForgeProjects(db, candidate)).find((id) =>
      row.projectIds.includes(id),
    );
    if (projectId) {
      if (
        !isDeepStrictEqual(row.authority, candidate) &&
        !(await updateClaimedHead(db, row, { authority: candidate }))
      )
        return "superseded";
      return { row: { ...row, authority: candidate }, projectId };
    }
  }
  for (const projectId of row.projectIds) {
    const fresh = await freezeForgeConnection(db, {
      accountId: row.accountId,
      projectId,
      provider: row.provider,
      repository: row.authority.repository,
    });
    if (!fresh || !(await eligibleForgeProjects(db, fresh)).includes(projectId)) continue;
    const candidateAuthorities = [
      ...[...row.candidateAuthorities, row.authority].filter(
        (entry) => !isDeepStrictEqual(entry.config, fresh.config),
      ),
    ].slice(-128);
    if (!(await updateClaimedHead(db, row, { authority: fresh, candidateAuthorities })))
      return "superseded";
    return { row: { ...row, authority: fresh, candidateAuthorities }, projectId };
  }
  return null;
}

/** Installation config for a GitHub App authority; null for every other authority. */
async function githubInstallationConfig(
  db: AppDb,
  authority: ForgeFrozenAuthority,
): Promise<{ config: AccountIntegrationConfig | null } | null> {
  if (authority.provider !== "github" || authority.config.via !== "installation") return null;
  const [installation] = await db
    .select({ config: accountIntegrations.config })
    .from(accountIntegrations)
    .where(eq(accountIntegrations.id, authority.config.integrationId))
    .limit(1);
  return { config: installation?.config ?? null };
}

/** A run parked its head: completion keeps the deadline null while the head retains its park marker. */
interface ParkedOutcome {
  next: null;
  preserveRetry: true;
  runtimeUnplaceable: true;
}
function isParkedOutcome(outcome: DueWorkOutcome): boolean {
  return "runtimeUnplaceable" in outcome && outcome.runtimeUnplaceable === true;
}
function withoutParkMarker(outcome: DueWorkOutcome): DueWorkOutcome {
  if (!("runtimeUnplaceable" in outcome)) return outcome;
  const rest = { ...outcome };
  Reflect.deleteProperty(rest, "runtimeUnplaceable");
  return rest;
}

/**
 * The account has nothing placeable (no runtime connected or asleep): the head parks. No
 * timer runs it; the job's wake sweep re-arms it once the account is placeable again. Demand
 * clears the marker only while the account is placeable. `null` keeps the caller's path:
 * admission is blocked.
 */
async function parkHead(
  db: AppDb,
  row: ForgeCiHeadState,
  parkedSince: Date | null,
): Promise<DueWorkOutcome | null> {
  if ((await forgeDueAdmission(db, "forge_ci_head_states", row.id))?.blocked) return null;
  // Demand that arrived during the run owns the deadline; completion keeps it.
  if (
    !(await updateClaimedHead(db, row, {
      eligibleCheckedAt: null,
      runtimeUnplaceableSince: parkedSince ?? dbNow(),
    }))
  )
    return { next: null, preserveRetry: true };
  const parked: ParkedOutcome = { next: null, preserveRetry: true, runtimeUnplaceable: true };
  return parked;
}

/** Runtime absence surfaced by provider I/O while the account has nothing placeable. */
async function parkUnplaceableHead(
  db: AppDb,
  row: ForgeCiHeadState,
  parkedSince: Date | null,
  error: Error | null,
): Promise<DueWorkOutcome | null> {
  if (!row.accountId || !isRuntimeAbsentError(error)) return null;
  return parkHead(db, row, parkedSince);
}

async function runForgeCiHeadInner(db: AppDb, row: ForgeCiHeadState): Promise<DueWorkOutcome> {
  // Every run re-checks eligibility before any runtime may be held or woken for it. A parked
  // marker survives only into a run that parks again.
  const parkedSince = row.runtimeUnplaceableSince;
  // With nothing placeable, no provider I/O can run: park before repairing identity or
  // resolving authority. The run the wake sweep re-arms re-checks eligibility.
  if (row.accountId && !(await isRepositoryRuntimeWaitable(db, row.accountId))) {
    const parked = await parkHead(db, row, parkedSince);
    if (parked) return parked;
  }
  if (row.eligibleCheckedAt || parkedSince) {
    if (
      !(await updateClaimedHead(db, row, {
        eligibleCheckedAt: null,
        runtimeUnplaceableSince: null,
      }))
    )
      return { next: null };
    row = { ...row, eligibleCheckedAt: null, runtimeUnplaceableSince: null };
  }
  // Repair immutable identity before authority eligibility needs the project id.
  for (const projectId of row.projectIds) {
    const [project] = await db
      .select(connectionProjectSelection())
      .from(projects)
      .where(eq(projects.id, projectId));
    if (
      !project ||
      project.forgeRepoId?.trim() ||
      !project.repoUrl ||
      project.gitProvider !== row.provider ||
      !sameRepositoryUrl(project.repoUrl, row.authority.repository.url, row.provider)
    )
      continue;
    const frozen = [row.authority, ...row.candidateAuthorities].find((candidate) =>
      candidate.config.via === "pat" ? candidate.config.projectId === projectId : true,
    );
    try {
      await forgeDueCall(
        () => ensureProjectRepositoryId(db, project, frozen, row.authority.repository.id),
        () => false,
      );
    } catch (error) {
      const wait = await repositoryRuntimeWait(
        db,
        row.accountId,
        error instanceof Error ? error : null,
      );
      if (wait) {
        await db.transaction(async (tx) => {
          if (!(await forgeDueAdmission(tx, "forge_ci_head_states", row.id))?.blocked)
            await updateClaimedHead(tx, row, { eligibleCheckedAt: await dueWorkTime(tx) });
        });
        return wait;
      }
      const parked = await parkUnplaceableHead(
        db,
        row,
        parkedSince,
        error instanceof Error ? error : null,
      );
      if (parked) return parked;
      throw error;
    }
  }
  const current = await currentCiAuthority(db, row);
  // Newer demand re-arms the head; completion keeps its deadline.
  if (current === "superseded") return { next: null };
  if (!current) {
    console.warn(`[forge-ci] head ${row.id} settled: no eligible connection`);
    return { next: null };
  }
  row = current.row;
  const projectId = current.projectId;
  return runForgeDueUnit(db, "forge_ci_head_states", row.id, async () => {
    try {
      return await runEligibleForgeCiHead(db, row, projectId, parkedSince);
    } catch (error) {
      if (!(error instanceof StaleCiRead)) throw error;
      // Completion is token-fenced: a replaced claim is a no-op, superseded demand keeps its
      // own deadline, and an expired lease still held by this token is re-armed now.
      console.warn(`[forge-ci] head ${row.id}: stale read, re-armed`);
      return { next: await dueWorkTime(db), preserveRetry: true };
    }
  });
}
export async function runForgeCiHead(db: AppDb, row: ForgeCiHeadState): Promise<DueWorkOutcome> {
  const outcome = await runForgeDueUnit(
    db,
    "forge_ci_head_states",
    row.id,
    () => runForgeCiHeadInner(db, row),
    undefined,
    { leaseToken: row.claimToken ?? undefined },
  );
  // Identify a park and the demand revision it was taken at on the run's span.
  trace.getActiveSpan()?.setAttributes({
    "forge_ci.parked": isParkedOutcome(outcome),
    "forge_ci.demand_revision": row.demandRevision,
  });
  return outcome;
}

async function runEligibleForgeCiHead(
  db: AppDb,
  row: ForgeCiHeadState,
  projectId: string,
  parkedSince: Date | null,
): Promise<DueWorkOutcome> {
  const installation = await githubInstallationConfig(db, row.authority);
  const missing = installation
    ? missingInstallationPermissions(
        installation.config,
        GITHUB_APP_OPERATION_PERMISSIONS.readCommitChecks,
        await dueWorkTime(db),
      )
    : null;
  if (missing?.length) {
    console.warn(
      `[forge-ci] head ${row.id} settled: GitHub App installation lacks ${missing.join(", ")}`,
    );
    throw new GitProviderError("Installation lacks commit-check permissions", 403, "forbidden");
  }
  const witnesses = await readArtifactWitnesses(db, row);
  let read: CommitChecks;
  let lagging = false;
  try {
    read = await readHeadInventory(db, row, witnesses, projectId);
  } catch (error) {
    if (error instanceof StaleCiRead) throw error;
    if (error instanceof LaggingCiInventory) {
      lagging = true;
      read = { status: "unknown" };
    } else if (error instanceof GithubAppTokenRefusedError) {
      console.warn(`[forge-ci] head ${row.id} settled: GitHub App installation token refused`);
      throw error;
    } else {
      const gate = await forgeDueAdmission(db, "forge_ci_head_states", row.id);
      if (gate?.blocked) throw new GitProviderError("External cause blocked", 403, "forbidden");
      const wait = await repositoryRuntimeWait(
        db,
        row.accountId,
        error instanceof Error ? error : null,
      );
      if (!wait) {
        const parked = await parkUnplaceableHead(
          db,
          row,
          parkedSince,
          error instanceof Error ? error : null,
        );
        if (parked) return parked;
        throw error;
      }
      // The runtime is held and woken only for a head whose permissions are proven app-side.
      if (installation && missing === null) {
        try {
          await forgeDueCall(
            () => probeGithubInstallationOperation(db, row.authority, "readCommitChecks"),
            () => false,
          );
        } catch (probeError) {
          if (!(probeError instanceof GithubAppTokenRefusedError)) throw probeError;
          console.warn(`[forge-ci] head ${row.id} settled: GitHub App installation token refused`);
          throw probeError;
        }
      }
      await db.transaction(async (tx) => {
        const gate = await forgeDueAdmission(tx, "forge_ci_head_states", row.id);
        if (!gate?.blocked)
          await updateClaimedHead(tx, row, { eligibleCheckedAt: await dueWorkTime(tx) });
      });
      return wait;
    }
  }
  if (read.status === "missing_commit") {
    await db.transaction(async (tx) => {
      const current = await lockCurrentRead(tx, row);
      // A missing commit proves neither readiness nor coverage of any observed checks.
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- The read fence protects only this repository/head's pending links.
      await tx
        .update(forgeCiHeadStates)
        .set({ pendingAttempts: [] })
        .where(eq(forgeCiHeadStates.id, current.id));
    });
    return { next: null };
  }
  if (read.status === "ok" && read.items.length === 0) {
    const taskIds = [...new Set(witnesses.map(({ artifact }) => artifact.taskId))];
    const lag = await db.transaction(async (tx) => {
      await lockForgeStateAuthorities(tx, [row.authority, ...row.candidateAuthorities]);
      if (!(await eligibleForgeProjects(tx, row.authority)).includes(projectId))
        throw new RoutingRetry("connection_changed");
      await lockOwners(
        tx,
        taskIds,
        witnesses.map(({ artifact }) => artifact.id),
      );
      const current = await lockCurrentRead(tx, row);
      // A terminal observation cannot be acknowledged by an empty, lagging API response.
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Repository/head settlement owns its shared transaction; publishCiProjection publishes affected task owners after commit.
      await tx
        .update(forgeCiHeadStates)
        .set({
          inventoryStatus: current.terminalDemand ? "unknown" : "empty",
          ...(!current.terminalDemand ? { pendingAttempts: [] } : {}),
          coveredDemandRevision: current.demandRevision,
          settledDemand: false,
        })
        .where(eq(forgeCiHeadStates.id, row.id));
      if (current.terminalDemand)
        return scheduleUnsettledHead(tx, current, "empty_terminal", CI_TERMINAL_DEBOUNCE_MS);
      for (const taskId of taskIds) await armTaskRowDeadlines(tx, taskId, ["reviewNotify"]);
      return null;
    });
    if (lag) return lag;
    await publishCiReadiness(db, taskIds);
    return { next: null };
  }
  const outcome = read.status === "ok" ? aggregateCiOutcome(read.items) : "unknown";
  if (outcome === "unknown" || outcome === "pending") {
    const pending = await db.transaction(async (tx) => {
      await lockForgeStateAuthorities(tx, [row.authority, ...row.candidateAuthorities]);
      if (!(await eligibleForgeProjects(tx, row.authority)).includes(projectId))
        throw new RoutingRetry("connection_changed");
      await lockOwners(
        tx,
        witnesses.map(({ artifact }) => artifact.taskId),
        witnesses.map(({ artifact }) => artifact.id),
      );
      const current = await lockCurrentRead(tx, row);
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Repository/head settlement owns its shared transaction; publishCiProjection publishes affected task owners after commit.
      await tx
        .update(forgeCiHeadStates)
        .set({
          inventoryStatus: outcome,
          coveredDemandRevision: current.demandRevision,
          settledDemand: false,
        })
        .where(eq(forgeCiHeadStates.id, row.id));
      if (outcome === "unknown" && !lagging) return { retryable: "ci_inventory_unknown" };
      return scheduleUnsettledHead(
        tx,
        current,
        outcome === "pending" && read.status === "ok"
          ? ciInventoryFingerprint(read.items, null)
          : "lagging",
        current.terminalDemand ? CI_TERMINAL_DEBOUNCE_MS : CI_PENDING_SAFETY_MS,
      );
    });
    await publishCiProjection(
      db,
      witnesses.map(({ artifact }) => artifact.taskId),
    );
    return pending;
  }
  if (read.status !== "ok") return { retryable: "ci_inventory_unknown" };
  const fingerprint = ciGenerationFingerprint(
      outcome,
      read.items,
      row.observedBranches.length === 1 ? row.observedBranches[0] : null,
    ),
    owner = await resolveCodeOwnership(db, ownershipInput(row));
  const [task] =
    owner.kind === "owner" ? await db.select().from(tasks).where(eq(tasks.id, owner.taskId)) : [];
  const ownerAuthority = task
    ? await freezeForgeConnection(db, {
        accountId: row.accountId,
        projectId: task.projectId,
        provider: row.provider,
        repository: row.authority.repository,
      })
    : null;
  const ownerEligible =
    task && ownerAuthority
      ? (await eligibleForgeProjects(db, ownerAuthority, false, task.projectId)).includes(
          task.projectId,
        )
      : false;
  const routingRefusal =
    owner.kind === "ambiguous" || owner.kind === "stale"
      ? owner.reason
      : owner.kind === "owner" && !ownerEligible
        ? "owner_unauthorized"
        : undefined;
  // Every settled generation reaches routing under its repository authority.
  const delivery = ownerEligible && ownerAuthority ? ownerAuthority : row.authority;
  const deliveryProjectId = ownerEligible && task ? task.projectId : projectId;
  const changed = (await settledGeneration(db, row, outcome, read)) !== row.generation;
  // An owner task receives its uploads here; ownerless routing links them to the task it creates.
  const logs =
    changed && outcome === "failed" && !routingRefusal
      ? await prepareFailureLogs(db, row, read, delivery, deliveryProjectId)
      : {
          staged: [],
          detailsFailure: null,
          // Cancelled runs carry no failure detail: no logs, only the cancelled checks' names.
          summary:
            outcome === "cancelled"
              ? formatCiCancelledSummary(row.headSha, cancelledCiNames(read))
              : "",
        };
  try {
    const result = await db.transaction(async (tx) => {
      for (const accountId of [
        ...new Set(
          [row.authority, delivery, ...row.candidateAuthorities].map(
            (authority) => authority.accountId,
          ),
        ),
      ].sort())
        await prepareInboxAdmissionAccount(tx, accountId);
      const projects = await lockForgeStateAuthorities(tx, [
        row.authority,
        delivery,
        ...row.candidateAuthorities,
      ]);
      if (!(await eligibleForgeProjects(tx, row.authority)).includes(projectId))
        throw new RoutingRetry("connection_changed");
      if (
        ownerEligible &&
        task &&
        (!projects.some((project) => project.id === task.projectId) ||
          !(await eligibleForgeProjects(tx, delivery, false, task.projectId)).includes(
            task.projectId,
          ))
      )
        throw new RoutingRetry("connection_changed");
      const projectIds = projects.map((project) => project.id);
      const submitted = await submittedHeadAttempts(tx, row.headSha, projectIds);
      await lockOwners(
        tx,
        [
          ...(task ? [task.id] : []),
          ...witnesses.map(({ artifact }) => artifact.taskId),
          ...row.pendingAttempts.map((attempt) => attempt.taskId),
          ...submitted.map((attempt) => attempt.taskId),
        ],
        [],
      );
      const lockedOwner = await resolveCodeOwnership(tx, ownershipInput(row));
      const [lockedTask] = task ? await tx.select().from(tasks).where(eq(tasks.id, task.id)) : [];
      if (
        !isDeepStrictEqual(lockedOwner, owner) ||
        (task && lockedTask?.projectId !== task.projectId)
      )
        throw new RoutingRetry("stale_head");
      const current = await lockCurrentRead(tx, row);
      const pending = await filterLiveCiAttempts(tx, current.pendingAttempts, current.headSha);
      const targets = await filterLiveCiAttempts(tx, submitted, current.headSha);
      const generation = await settledGeneration(
        tx,
        { ...current, pendingAttempts: pending },
        outcome,
        read,
      );
      if (outcome === "passed")
        for (const taskId of [...new Set(witnesses.map(({ artifact }) => artifact.taskId))])
          await armTaskRowDeadlines(tx, taskId, ["reviewNotify"]);
      if (generation === current.generation) {
        // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Repository/head settlement owns its shared transaction; publishCiProjection publishes affected task owners after commit.
        await tx
          .update(forgeCiHeadStates)
          .set({
            pendingAttempts: [],
            lastFingerprint: fingerprint,
            inventoryStatus: outcome,
            coveredDemandRevision: current.demandRevision,
            settledDemand: false,
            terminalDemand: false,
            prWitnesses: devWitnesses(current.prWitnesses),
          })
          .where(eq(forgeCiHeadStates.id, row.id));
        const deliveryId = outcome === "failed" ? await resumePendingCiDelivery(tx, current) : null;
        return { admitted: false, deliveryId, chatEvent: null };
      }
      if (task)
        for (const log of logs.staged)
          await finalizePendingUpload(tx, {
            blobId: log.blobId,
            uploadId: log.uploadId,
            projectId: task.projectId,
            taskId: task.id,
            filename: log.filename,
            mimeType: log.mimeType,
          });
      const event = occurrence(
        { authority: delivery, receivedAt: await dueWorkTime(tx) },
        {
          type: "ci",
          objectId: `ci-outcome:${row.host}:${row.forgeRepoId}:${row.headSha}`,
          revision: String(generation),
          actorId: "",
          machine: true,
          payload: {
            kind: "ci",
            repository: delivery.repository,
            action: outcome,
            headSha: fullGitShaSchema.parse(row.headSha),
            branch:
              current.observedBranches.length === 1 ? (current.observedBranches[0] ?? null) : null,
            runId: null,
            jobId: null,
            name: "CI",
            state: outcome,
            url: null,
            outcome,
            failedJobs: outcome === "failed" ? read.failedJobs : [],
            settlement: {
              headStateId: current.id,
              generation,
              attempts: [
                ...new Map(
                  [...pending, ...targets].map(({ taskId, attemptId }) => [
                    attemptId,
                    { taskId, attemptId },
                  ]),
                ).values(),
              ],
            },
            failureSummary: logs.summary,
            ...(logs.summaryFormat ? { failureSummaryFormat: logs.summaryFormat } : {}),
            ...(routingRefusal ? { routingRefusal } : {}),
            uploadRefs: formatCiUploadRefs(logs.staged),
          },
        },
      );
      event.occurrenceId = ciOutcomeOccurrenceId(row, generation);
      if (task && ownerEligible)
        event.explicitProject = { status: "valid", projectId: task.projectId };
      const admitted = await admitInboxOccurrence(tx, event);
      if (admitted.conflict) throw new Error("CI outcome occurrence identity conflict");
      if (!task && admitted.deliveryId && !admitted.duplicate)
        await stageDeliveryAttachments(tx, admitted.deliveryId, logs.staged);
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Repository/head settlement owns its shared transaction; publishCiProjection publishes affected task owners after commit.
      await tx
        .update(forgeCiHeadStates)
        .set({
          generation,
          lastOutcome: outcome,
          inventoryStatus: outcome,
          coveredDemandRevision: current.demandRevision,
          settledDemand: false,
          terminalDemand: false,
          prWitnesses: devWitnesses(current.prWitnesses),
          lastFingerprint: fingerprint,
          pendingAttempts: [],
          // The task entity reads this delivery as the failure's `sending` stage.
          outcomeDeliveryId: outcome === "failed" ? (admitted.deliveryId ?? null) : null,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(eq(forgeCiHeadStates.id, row.id));
      // The settled head moves the review checks and the handoff of every task
      // reading it; their frames commit with it.
      for (const taskId of new Set([
        ...witnesses.map(({ artifact }) => artifact.taskId),
        ...(await ciHandoffTaskIds(tx, row)),
      ]))
        await declareTaskEntitySources(tx, taskId, ["forge_ci_head_states"]);
      const chatEvent =
        task && ownerEligible && logs.detailsFailure
          ? await insertChatFailureEvent(tx, {
              taskId: task.id,
              agentId: (await getCoordinatorAgentForTask(tx, task.id))?.id ?? null,
              payload: {
                type: "SystemExternalFailed",
                operation: "ci_details",
                reason: logs.detailsFailure,
              },
              dedupeKey: `ci-details-failed:${task.id}:${row.headSha}`,
              publication: "caller",
            })
          : null;
      return { admitted: true, deliveryId: admitted.deliveryId, chatEvent };
    });
    if (result.chatEvent?.inserted) await publishInsertedTaskEvent(db, result.chatEvent.row);
    if (outcome === "passed")
      await publishCiReadiness(db, [...new Set(witnesses.map(({ artifact }) => artifact.taskId))]);
    if (outcome === "failed" || outcome === "cancelled")
      await publishCiProjection(
        db,
        witnesses.map(({ artifact }) => artifact.taskId),
      );
    if (result.deliveryId) {
      const { processIntegrationDelivery } = await import("../routing/processor");
      await processIntegrationDelivery(db, result.deliveryId);
    }
    if (result.admitted) wakeIntegrationRouting(db);
    return { next: null };
  } finally {
    for (const log of logs.staged) await abandonBlob(db, log.blobId).catch(() => undefined);
  }
}

/**
 * Ownerless routing has no task yet: stored delivery checkpoints keep each
 * blob referenced until routing links it, under the upload id the notice
 * already names, inside the transaction that creates or reaches its task.
 */
async function stageDeliveryAttachments(tx: Tx, deliveryId: string, staged: StagedLog[]) {
  for (const [index, log] of staged.entries()) {
    await publishBlob(tx, log.blobId);
    await tx.insert(integrationDeliveryAttachments).values({
      deliveryId,
      index,
      descriptor: {
        ref: `forge-ci:${log.uploadId}`,
        name: log.filename,
        size: log.sizeBytes,
        mime: log.mimeType,
      },
      status: "stored",
      storageKey: log.objectKey,
      attachmentId: log.uploadId,
    });
  }
}

/** The head has not settled the demand its last webhook merged: the entity's `preparing` window. */
function demandOutstanding(row: WokenCiHead): boolean {
  return (
    row.terminalDemand ||
    row.coveredDemandRevision !== row.demandRevision ||
    row.inventoryStatus === null ||
    row.inventoryStatus === "pending" ||
    row.inventoryStatus === "unknown"
  );
}

/** This recovery lane is independent of CI_RECONCILE_DISABLED and background refresh switches. */
/**
 * Re-arm parked heads whose account became placeable and return their PR owners'
 * cards to `preparing`. Runs detached from the claim: task-lock waits of the
 * handoff publication never delay claiming.
 */
export async function wakeParkedCiHeads(db: AppDb, now?: Date): Promise<void> {
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Probe mode selects one parked head without locking or updating.
  if (!(await db.execute(wakePlaceableParkedCiHeadsSql(now, true))).rows.length) return;
  await db.transaction(async (tx) => {
    const woken = await wakePlaceableParkedCiHeads(tx, now);
    const outstanding = woken.filter((head) => demandOutstanding(head)).map((head) => head.id);
    if (!outstanding.length) return;
    for (const taskId of await ciHandoffTaskIdsForHeads(tx, outstanding))
      await declareTaskEntitySources(tx, taskId, ["forge_ci_head_states"]);
  });
}

let parkedWakeFromClaim = true;
/**
 * SQL budget harness seam: phases are recorded per async context, and a detached
 * sweep on a wall-clock cadence would land in whichever phase started it. The
 * harness turns the claim-started sweep off and records `wakeParkedCiHeads` once.
 */
export function setForgeCiParkedWakeFromClaimForTests(enabled: boolean): void {
  parkedWakeFromClaim = enabled;
}

/** The CI head job's claim: unproven heads, or heads no asleep runtime holds. */
export function forgeCiHeadDueClaim() {
  return defineDueClaim({
    ...forgeCiColumns,
    name: "forge-ci-head-settle",
    extraPredicate: (now) => sql`(NOT coalesce(${forgeCiHeadCheckedSql(now)}, false)
          OR ${repositoryRuntimeNotHeldSql(repositoryReachAccounts.forgeCiHead, now)})`,
  });
}

export function createForgeCiHeadJob(
  db: AppDb,
): DueWorkJob<ForgeCiHeadState> & { wakeSweep: () => Promise<void> | null } {
  let sweeping: Promise<void> | null = null;
  let nextWake = 0;
  const claim = forgeCiHeadDueClaim();
  return {
    planCases: () => [
      ...claim.planCases(),
      {
        key: "forge-ci-head-settle:wake-parked",
        selectiveOn: ["status", "account_id", "forge_repo_id", "head_sha"],
        build: () => wakePlaceableParkedCiHeadsSql(new Date()),
      },
      {
        key: "forge-ci-head-settle:wake-candidate",
        selectiveOn: ["status", "account_id", "forge_repo_id", "head_sha"],
        build: () => wakePlaceableParkedCiHeadsSql(new Date(), true),
      },
      {
        key: "forge-ci-head-settle:wake-owner-tasks",
        selectiveOn: ["id", "ref_data", "task_id"],
        build: (db) =>
          ciHandoffTaskIdsForHeadsQuery(db, ["00000000-0000-4000-8000-000000000001"]).getSQL(),
      },
    ],
    name: "forge-ci-head-settle",
    pollMs: 1_000,
    concurrency: 4,
    wakeSweep: () => sweeping,
    claim: async (claimDb, { limit, now }) => {
      if (parkedWakeFromClaim && !sweeping && Date.now() >= nextWake) {
        nextWake = Date.now() + CI_PARKED_WAKE_INTERVAL_MS;
        sweeping = runWithTickWatchdog(
          { name: "forge-ci parked wake", deadlineMs: CI_PARKED_WAKE_WATCHDOG_MS },
          () => wakeParkedCiHeads(claimDb, now),
        )
          .catch((error: Error) => {
            console.warn("[forge-ci] parked wake sweep failed", error);
          })
          .finally(() => {
            sweeping = null;
          });
      }
      return claimDueRows(claimDb, claim, { limit, now, leaseMs: FORGE_CI_LEASE_MS });
    },
    run: (row) => runForgeCiHead(db, row),
    complete: async (row, outcome) => {
      await db.transaction(async (tx) => {
        const [current] = await tx
          .select()
          .from(forgeCiHeadStates)
          .where(eq(forgeCiHeadStates.id, row.id))
          .for("update");
        if (!current || current.claimToken !== row.claimToken) return;
        // Fresh trailing-edge demand owns the next deadline.
        const superseded =
          current.demandRevision !== row.demandRevision ||
          current.observationRevision !== row.observationRevision;
        const completed = withoutParkMarker(outcome);
        await completeDueRow(tx, {
          ...forgeCiColumns,
          id: row.id,
          token: row.claimToken ?? "",
          outcome:
            superseded && !("retryable" in completed && completed.external)
              ? { next: null, preserveRetry: true }
              : completed,
        });
        // A head that retains its park marker keeps a null deadline: a preserved retry floor
        // must not become one.
        if (current.runtimeUnplaceableSince)
          // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Token-released CI head deadline; the handoff below declares its task sources.
          await tx
            .update(forgeCiHeadStates)
            .set({ dueAt: null })
            .where(
              and(
                eq(forgeCiHeadStates.id, row.id),
                isNull(forgeCiHeadStates.claimToken),
                isNotNull(forgeCiHeadStates.runtimeUnplaceableSince),
              ),
            );
        // A head that stops with its demand unsettled (no eligible connection,
        // refused permission, exhausted retries) ends its `preparing` handoff
        // without a settlement publication of its own.
        const [after] = await tx
          .select()
          .from(forgeCiHeadStates)
          .where(eq(forgeCiHeadStates.id, row.id));
        if (
          after &&
          (after.dueAt === null || after.retryGaveUpAt !== null) &&
          demandOutstanding(after)
        )
          for (const taskId of await ciHandoffTaskIds(tx, after))
            await declareTaskEntitySources(tx, taskId, ["forge_ci_head_states"]);
      });
    },
  };
}

/** A fresh unchanged failure resumes only the inventory wait, never unrelated routing errors. */
async function resumePendingCiDelivery(tx: Tx, row: ForgeCiHeadState): Promise<string | null> {
  const [delivery] = await tx
    .select({ id: integrationInboxDeliveries.id })
    .from(integrationInbox)
    .innerJoin(
      integrationInboxDeliveries,
      eq(integrationInboxDeliveries.inboxId, integrationInbox.id),
    )
    .where(
      and(
        eq(integrationInbox.accountId, row.accountId),
        eq(integrationInbox.provider, row.provider),
        ciOutcomeOccurrenceSql(row, row.generation),
        eq(integrationInboxDeliveries.status, "pending"),
      ),
    );
  if (!delivery) return null;
  await tx
    .update(integrationInboxDeliveries)
    .set({
      dueAt: sql`clock_timestamp()`,
      retryAttempts: 0,
      retryNotBefore: null,
      retryFirstFailedAt: null,
      retryLastError: null,
      retryGaveUpAt: null,
    })
    .where(
      and(
        eq(integrationInboxDeliveries.id, delivery.id),
        eq(integrationInboxDeliveries.retryLastError, "deferred:ci_inventory_pending"),
      ),
    );
  wakeDueWorkJobs(["integration-inbox-delivery"]);
  return delivery.id;
}

type DeliveredCiInput = Parameters<NonNullable<IntegrationProvider["onOwnerInput"]>>[1];

async function readDeliveredCi(tx: Tx, input: DeliveredCiInput, lock: boolean) {
  const parsed = forgeCiPayloadSchema.safeParse(input.inbox.payload);
  if (!parsed.success || parsed.data.outcome !== "failed" || !parsed.data.settlement) return null;
  const payload = parsed.data,
    settlement = parsed.data.settlement;
  const query = tx
    .select()
    .from(forgeCiHeadStates)
    .where(eq(forgeCiHeadStates.id, settlement.headStateId));
  const [row] = await (lock ? query.for("update") : query);
  if (
    !row ||
    row.accountId !== input.inbox.accountId ||
    row.provider !== input.inbox.provider ||
    !(
      input.inbox.occurrenceId === ciOutcomeOccurrenceId(row, settlement.generation) ||
      (input.inbox.occurrenceId === legacyCiOutcomeOccurrenceId(row, settlement.generation) &&
        input.inbox.createdAt.getTime() >= row.createdAt.getTime())
    ) ||
    row.generation !== settlement.generation ||
    row.lastOutcome !== "failed" ||
    row.headSha !== payload.headSha ||
    row.host !== payload.repository.host ||
    row.forgeRepoId !== payload.repository.id
  )
    return null;
  return {
    row,
    attempts: settlement.attempts.filter((attempt) => attempt.taskId === input.task.id),
  };
}

export const prepareDeliveredCiReview: NonNullable<
  IntegrationProvider["prepareOwnerInput"]
> = async (tx, input) => {
  const ci = await readDeliveredCi(tx, input, false);
  if (!ci?.attempts.length) return null;
  const candidate = await readSubmittedCiReviewCandidate(
    tx,
    ci.row,
    ci.attempts,
    input.task.projectId,
  );
  if (!candidate) return null;
  const prepared = await prepareResultReviewTransaction(tx, {
    taskId: candidate.taskId,
    resultId: candidate.resultId,
    attemptId: candidate.attemptId,
    decision: "changes_requested",
  });
  const bindingIds = prepared.bindingAuthorityIds;
  const frozen = forgeFrozenAuthoritySchema.safeParse(input.inbox.accessTarget.frozen);
  const config =
    frozen.success &&
    frozen.data.accountId === input.inbox.accountId &&
    frozen.data.provider === input.inbox.provider
      ? frozen.data.config
      : null;
  return {
    fences: bindingIds.length
      ? [
          {
            leading: true,
            identity: {
              authorityKind: "result_document_bindings",
              lockOwner: JSON.stringify(bindingIds),
              projectId: input.task.projectId,
            },
            async acquire(ownerTx) {
              const account = await assertAccountDeletionAuthorityHeld(
                ownerTx,
                input.inbox.accountId,
              );
              if (account.deletionStartedAt !== null)
                throw new RoutingRefusal("account_is_being_deleted");
              await lockDocumentBindingAuthorities(ownerTx, bindingIds, {
                sharedInstallationIds: config?.via === "installation" ? [config.integrationId] : [],
              });
            },
          },
        ]
      : [],
    prelock: (ownerTx) => prelockResultReviewTransaction(ownerTx, prepared),
  };
};

/** Only an internally settled, exact-generation occurrence can decide its receiving task. */
export async function decideDeliveredCi(
  tx: Tx,
  input: DeliveredCiInput,
): Promise<((db: AppDb) => Promise<void>)[]> {
  const ci = await readDeliveredCi(tx, input, true);
  if (!ci) return [];
  const { row, attempts } = ci;
  if (
    attempts.length &&
    (row.coveredDemandRevision !== row.demandRevision ||
      row.inventoryStatus === "pending" ||
      row.inventoryStatus === "unknown")
  )
    throw new RoutingDeferred("ci_inventory_pending");
  if (row.inventoryStatus !== "failed") return [];
  const reviews = await decideSubmittedAttempts(
    tx,
    row,
    attempts,
    input.task.projectId,
    input.requireHeldPrelock,
  );
  return reviews.map((review) => (db) => publishProviderSignalReviewPostCommit(db, review));
}

async function publishCiProjection(db: AppDb, taskIds: string[]) {
  const projection = emptyWebhookCoreResult();
  projection.publications.taskIds.push(...new Set(taskIds));
  await publishProjectWebhookResult(db, projection);
}

async function publishCiReadiness(db: AppDb, taskIds: string[]) {
  await publishCiProjection(db, taskIds);
  const now = await dueWorkTime(db);
  for (const taskId of taskIds) {
    await maybeNotifyTaskReview(db, taskId, now);
  }
}
