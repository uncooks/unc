import { signedHints } from "./ci-gitlab";
import {
  machineTransaction,
  restarting,
  checkClaim,
  restartDeferral,
} from "@/server/git/forge-recovery";
import { ciOutcomeOccurrenceSql } from "./ci-outcome-occurrence";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { forgeFailureReason } from "@/server/engine/chat-failure-copy";
import {
  captureForgeDueEvidence,
  forgeDueCall,
  forgeDueAdmission,
  forgeOptionalRead,
  forgeOptionalReadDetailed,
  forgeAuthorityFailureKey,
} from "@/server/git/forge-retry";
import { GitProviderError } from "@/server/git/errors";
import { readCiRun } from "@/lib/ci-status";
import type { ArtifactRefData } from "@/server/db/json-types";
import type { AppDb } from "@/server/db/client";
import { forgeCiHeadStates, integrationInbox } from "@/server/db/schema";
import { sanitizeCiLogText } from "@/server/git/log-sanitize";
import { createCiFailureNotice, failedCiJobs, type CiJobRead } from "./ci-diagnostics";
import {
  CI_NOTICE_MAX_FAILED_JOBS,
  type CiNoticeArtifactGap,
  type CiNoticeFile,
  type CiNoticeUnlistedArtifacts,
} from "@/server/engine/messages";
import {
  abandonCiArtifactBlob,
  ciArtifactUploadUrl,
  CI_ARTIFACTS_MIME_TYPE,
  findCiArtifactBlob,
} from "./ci-artifact-upload";
import { ciArtifactsUploadBudgetMs, type RuntimeGitProvider } from "@/server/git/provider";
import type { CheckRunDetails, CiJobArtifact, CommitChecks } from "@/server/git/provider-types";
import { acceptsCiProgress } from "@/server/integrations/forge/artifact-state";
import {
  boundCiLog,
  ciArtifactsFilename,
  ciLogFilename,
  CI_ARTIFACTS_NOTICE_MAX_BYTES,
  CI_ARTIFACTS_SCOPE_MAX_BYTES,
} from "@/server/integrations/forge/ci-log";
import { renewDueRowLease, type DueRowColumns } from "@/server/scheduler/due-work";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { getFileStorage } from "@/server/storage";
import { abandonBlob, recordBlobWrite, reserveBlob } from "@/server/storage/blobs";
import { storedObjectHeaders } from "@/server/storage/serve";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import type { Tx } from "@/server/task-state/tx";
import { and, eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import {
  CI_FAILED_FINGERPRINT_PREFIX,
  ciGenerationFingerprint,
  ciInventoryFingerprint,
  type CiSettledOutcome,
  nextCiGeneration,
} from "./ci-aggregate";
import { forgeCiPayloadSchema, type ForgeFrozenAuthority } from "./contracts";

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
  provider: Pick<RuntimeGitProvider, "getPullRequestTarget" | "readCommitChecks">,
  numbers: number[],
  pinned: ReturnType<typeof import("./ci-pinned-owners").pinnedRequests>,
): Promise<{
  inventory: CommitChecks;
  byMr: ReadonlyMap<number, InventoryRead>;
  displaced?: ReadonlySet<number>;
  retry?: () => never;
}> {
  const partial: { retry?: () => never; limited: boolean } = { limited: false };
  const hints = await signedHints(db, row, true);
  const byMr = new Map<number, InventoryRead>();
  function inventoryCall<T>(
    run: () => Promise<T>,
    success: (value: T) => boolean,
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
            row.provider === "gitlab" &&
            scopedMr &&
            numbers.length > 1 &&
            error instanceof GitProviderError &&
            error.errorClass === "transient" &&
            (error.statusCode === null || (error.statusCode >= 500 && error.statusCode < 600))
          )
            transient = error;
          if (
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
      undefined,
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
      target.number !== number ||
      pinned.some((a) => a.prNumber === number && a.refData.providerId !== target.id)
    )
      throw new GitProviderError("MR witness changed", 503, "transient");
    if (target.headSha.toLowerCase() === row.headSha) validated.push({ number, id: target.id });
    else displaced.add(number);
  }
  if (!validated.length) partial.retry?.();
  const reads: InventoryRead[] = [];
  let unknown = false;
  // Each witnessed read includes exact-SHA pipelines as well as its validated synthetic MR pipeline.
  for (const mr of validated.length ? validated : [undefined]) {
    if (!(await renewInventory(db, row))) throw new StaleCiRead();
    const retainedPipelineIds = [
      ...new Set([
        ...pinned.flatMap((a) =>
          mr && a.prNumber === mr.number && a.retainedPipeline ? [String(a.retainedPipeline)] : [],
        ),
        ...hints.flatMap((h) => (h.id && (!h.mr || h.mr === mr?.number) ? [h.id] : [])),
      ]),
    ].slice(0, 100);
    const read = await inventoryCall(
      () =>
        provider.readCommitChecks({
          ...(retainedPipelineIds.length ? { retainedPipelineIds } : {}),
          sha: row.headSha,
          ...(mr ? { pullRequestNumber: mr.number, expectedPullRequestId: mr.id } : {}),
        }),
      (read) => read.status !== "unknown",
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
    if (row.provider === "gitlab") {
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
    if (!mr && row.provider === "gitlab") return { inventory: read, byMr, displaced };
    if (mr) {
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
  if ((unknown && row.provider !== "gitlab") || !reads.length)
    return { inventory: { status: "unknown" }, byMr, displaced };
  const items = new Map<string, InventoryRead["items"][number]>(),
    settlements = new Map<string, InventoryRead["settlements"][number]>(),
    failedJobs = new Map<string, InventoryRead["failedJobs"][number]>();
  for (const read of reads) {
    for (const item of read.items) {
      const key = JSON.stringify([item.kind, item.id, item.attempt]);
      const prior = items.get(key);
      if (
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

export async function scheduleUnsettledHead(
  tx: Tx,
  current: ForgeCiHeadState,
  key: string,
  baseMs: number,
  pinnedOwner: boolean,
): Promise<{ next: Date | null }> {
  const now = await dueWorkTime(tx);
  const since =
    current.pendingFingerprint === key && current.pendingSince ? current.pendingSince : now;
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Head scheduling metadata on the locked aggregate row.
  await tx
    .update(forgeCiHeadStates)
    .set({ pendingFingerprint: key, pendingSince: since })
    .where(eq(forgeCiHeadStates.id, current.id));
  const stop = since.getTime() + CI_PENDING_STALL_MS;
  if (!pinnedOwner || now.getTime() >= stop) return { next: null };
  const elapsed = now.getTime() - since.getTime();
  return { next: new Date(Math.min(now.getTime() + Math.max(baseMs, elapsed), stop)) };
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

type CiDiagnosticsProvider = Pick<
  RuntimeGitProvider,
  "getCheckRunDetails" | "listCiJobArtifacts" | "uploadCiArtifacts"
>;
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
  client: () => Promise<CiDiagnosticsProvider>;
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
  client: () => Promise<CiDiagnosticsProvider>,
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
