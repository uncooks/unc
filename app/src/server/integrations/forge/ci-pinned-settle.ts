import { readCiRun } from "@/lib/ci-status";
import { acceptsCiProgress, withWebhookCiRunUpdate } from "./artifact-state";
import { isDeepStrictEqual } from "node:util";
import { and, eq } from "drizzle-orm";
import type { z } from "zod";
import type { AppDb } from "@/server/db/client";
import { artifacts, forgeCiHeadStates as heads, integrationInbox } from "@/server/db/schema";
import { formatCiCancelledSummary } from "@/server/engine/messages";
import type { CommitChecks } from "@/server/git/provider-types";
import { lockRemoteCoverage, finishRemoteFence } from "@/server/git/remote-connection";
import type { pinnedCiProvider } from "@/server/git/remote-credentials";
import { publishProjectWebhookResult } from "@/server/git/webhook-ingest";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import type { DueWorkOutcome } from "@/server/scheduler/due-work";
import { abandonBlob } from "@/server/storage/blobs";
import { finalizePendingUpload } from "@/server/storage/pending-upload";
import type { Tx } from "@/server/task-state/tx";
import {
  aggregateCiOutcome,
  ciGenerationFingerprint,
  ciInventoryFingerprint,
  type CiSettledOutcome,
  isCurrentCiRead,
} from "./ci-aggregate";
import { applyRecoveredCiSettlements } from "./ci-apply";
import { cancelledCiNames, formatCiUploadRefs } from "./ci-diagnostics";
import { ciOutcomeOccurrenceId, pinnedEpisodeStart } from "./ci-outcome-occurrence";
import { assertCiRead } from "./ci-pinned-fence";
import type { Claim } from "./ci-pinned-job";
import { pinnedSource } from "./ci-pinned-owners";
import {
  type collectCiInventory,
  CI_PENDING_SAFETY_MS,
  CI_TERMINAL_DEBOUNCE_MS,
  inventoryLagsProgress,
  prepareFailureLogs,
  scheduleUnsettledHead,
  settledGeneration,
  StaleCiRead,
} from "./ci-settle";
import { forgeCiPayloadSchema } from "./contracts";
import { emptyWebhookCoreResult } from "./state-result";

type Inventory = Extract<CommitChecks, { status: "ok" }>;
type Logs = Awaited<ReturnType<typeof prepareFailureLogs>>;
export type PinnedCiReceiptWriter = (
  tx: Tx,
  receipt: {
    accountId: string;
    provider: "gitlab" | "github";
    occurrenceId: string;
    payload: z.output<typeof forgeCiPayloadSchema>;
    logOwnerTaskId: string | null;
  },
) => Promise<boolean>;

async function receipt(
  tx: Tx,
  claim: Claim,
  read: Inventory,
  outcome: CiSettledOutcome,
  generation: number,
  newEpisode: boolean,
  logs: Logs | null,
  write: PinnedCiReceiptWriter,
) {
  const { row, owners, reader } = claim;
  const owner = owners.length === 1 ? owners[0] : null;
  if (logs && owner) {
    for (const log of logs.staged)
      await finalizePendingUpload(tx, {
        blobId: log.blobId,
        uploadId: log.uploadId,
        taskId: owner.taskId,
        projectId: reader.projectId,
        filename: log.filename,
        mimeType: log.mimeType,
      });
  }
  const branch = row.observedBranches.length === 1 ? (row.observedBranches[0] ?? null) : null;
  const attempts = owners.flatMap(({ taskId, attempt }) => {
    if (
      !attempt ||
      (!newEpisode && !row.pendingAttempts.some((link) => isDeepStrictEqual(link, attempt.link)))
    )
      return [];
    return [{ taskId, attemptId: attempt.link.attemptId }];
  });
  const payload = forgeCiPayloadSchema.parse({
    kind: "ci",
    repository: row.authority.repository,
    action: outcome,
    headSha: row.headSha,
    branch,
    runId: null,
    jobId: null,
    name: "CI",
    state: outcome,
    url: null,
    outcome,
    failedJobs: outcome === "failed" ? read.failedJobs : [],
    settlement: {
      headStateId: row.id,
      generation,
      attempts,
      ...(!newEpisode && { episodeStart: await pinnedEpisodeStart(tx, row) }),
    },
    failureSummary:
      logs?.summary ??
      (outcome === "cancelled"
        ? formatCiCancelledSummary(row.headSha, cancelledCiNames(read))
        : ""),
    ...(logs?.summaryFormat ? { failureSummaryFormat: logs.summaryFormat } : {}),
    uploadRefs: formatCiUploadRefs(logs?.staged ?? []),
  });
  const occurrenceId = ciOutcomeOccurrenceId(row, generation);
  const { accountId, provider } = row;
  if (
    !(await write(tx, {
      accountId,
      provider,
      occurrenceId,
      payload: structuredClone(payload),
      logOwnerTaskId: logs && owner ? owner.taskId : null,
    }))
  )
    throw new Error("CI receipt refused");
  const stored = await tx
    .select({ payload: integrationInbox.payload })
    .from(integrationInbox)
    .where(
      and(
        eq(integrationInbox.accountId, accountId),
        eq(integrationInbox.provider, provider),
        eq(integrationInbox.occurrenceId, occurrenceId),
      ),
    );
  if (stored.length !== 1 || !isDeepStrictEqual(stored[0]?.payload, payload))
    throw new Error("CI receipt missing or conflicting");
}

async function apply(
  tx: Tx,
  claim: Claim,
  read: Inventory,
  byMr: ReadonlyMap<number, Inventory>,
  terminal: boolean,
) {
  const result = emptyWebhookCoreResult();
  const fingerprint =
    terminal && claim.row.provider === "github" ? ciInventoryFingerprint(read.items) : null;
  for (const owner of claim.owners) {
    for (const artifact of owner.prs) {
      if (!artifact.prNumber) continue;
      const sample = claim.row.provider === "gitlab" ? byMr.get(artifact.prNumber) : read;
      if (!sample) throw new StaleCiRead();
      const applied = await applyRecoveredCiSettlements(
        tx,
        { exactArtifact: artifact, source: pinnedSource(owner.pin) },
        {
          id: artifact.id,
          taskId: owner.taskId,
          prNumber: artifact.prNumber,
          headSha: claim.row.headSha,
        },
        sample.settlements,
        fingerprint,
      );
      result.publications.events.push(...applied.publications.events);
      result.publications.taskIds.push(...applied.publications.taskIds);
      if (
        artifact.ciReconcileHead === claim.row.headSha &&
        sample.settlements.length &&
        sample.settlements.every((s) => s.progress?.jobs.length)
      ) {
        if (claim.row.provider === "gitlab") {
          const expected = sample.settlements.reduce(
            (data, s) => withWebhookCiRunUpdate(data, s.progress),
            artifact.refData,
          );
          const [stored] = await tx
            .select({ data: artifacts.refData })
            .from(artifacts)
            .where(eq(artifacts.id, artifact.id));
          if (
            !stored ||
            !isDeepStrictEqual(readCiRun(expected), readCiRun(stored.data)) ||
            !isDeepStrictEqual(expected.ciClearedJobs, stored.data.ciClearedJobs) ||
            !isDeepStrictEqual(expected.ciFinalJobs, stored.data.ciFinalJobs)
          )
            continue;
        }
        // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Acknowledge only the locked exact PR after monotonic inventory application.
        await tx
          .update(artifacts)
          .set({ ciReconcileHead: null })
          .where(eq(artifacts.id, artifact.id));
      }
    }
  }
  return result;
}

export async function settlePinnedCi(
  db: AppDb,
  claim: Claim,
  { inventory: read, byMr }: Awaited<ReturnType<typeof collectCiInventory>>,
  client: () => ReturnType<typeof pinnedCiProvider>,
  write: PinnedCiReceiptWriter,
): Promise<DueWorkOutcome> {
  const { row, reader, owners, fence } = claim;
  const pendingAttempts = row.pendingAttempts.filter((link) =>
    owners.some((o) => isDeepStrictEqual(o.attempt?.link, link)),
  );
  const outcome = read.status === "ok" ? aggregateCiOutcome(read.items) : "unknown";
  const terminal =
    outcome === "passed" || outcome === "failed" || outcome === "cancelled" ? outcome : null;
  const newEpisode =
    !!terminal &&
    read.status === "ok" &&
    (await settledGeneration(db, { ...row, pendingAttempts: [] }, terminal, read)) !==
      row.generation;
  const changed = newEpisode || pendingAttempts.length > 0;
  const generation = row.generation + 1;
  const lags = (current: Claim["owners"]) =>
    read.status === "ok" &&
    current.some((o) =>
      o.prs.some((a) => {
        if (row.provider === "github") return inventoryLagsProgress(a.refData, read, row.provider);
        const sample = byMr.get(a.prNumber ?? 0);
        const observed = readCiRun(a.refData)?.pipelineId;
        return (
          !sample ||
          (observed !== undefined &&
            (!sample.mrPipelineId || Number(sample.mrPipelineId) < observed)) ||
          sample.settlements.some((s) => !acceptsCiProgress(a.refData, s.progress, true))
        );
      }),
    );
  // Never start optional I/O for a generation already behind a locked watermark.
  const canPrepare =
    newEpisode &&
    outcome === "failed" &&
    owners.length === 1 &&
    (await db.transaction(async (tx) => {
      await lockRemoteCoverage(tx, row.accountId);
      return !lags((await assertCiRead(tx, reader, fence)).owners);
    }));
  const logs =
    canPrepare && read.status === "ok"
      ? await prepareFailureLogs(db, row, read, row.authority, reader.projectId, client)
      : null;
  try {
    const result = await db.transaction(async (tx) => {
      await lockRemoteCoverage(tx, row.accountId);
      const current = await assertCiRead(tx, reader, fence);
      const lag = lags(current.owners);
      const deferred = row.pendingAttempts.filter((link) =>
        current.deferred.some((other) => isDeepStrictEqual(other, link)),
      );
      const empty = read.status === "ok" && !read.items.length;
      const missing = read.status === "missing_commit";
      const status = missing
        ? null
        : lag || (empty && row.terminalDemand)
          ? "unknown"
          : empty
            ? "empty"
            : outcome;
      const publications =
        read.status === "ok" && !lag && !empty
          ? await apply(tx, { ...claim, owners: current.owners }, read, byMr, !!terminal)
          : emptyWebhookCoreResult();
      const settled = terminal && !lag && read.status === "ok";
      if (settled && changed)
        await receipt(tx, claim, read, terminal, generation, newEpisode, logs, write);
      const branch = row.observedBranches.length === 1 ? (row.observedBranches[0] ?? null) : null;
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Pinned aggregate, exact artifact changes and terminal receipt share this transaction.
      await tx
        .update(heads)
        .set({
          inventoryStatus: status,
          coveredDemandRevision: missing || lag ? null : row.demandRevision,
          pendingAttempts: missing
            ? []
            : settled || status === "empty"
              ? deferred
              : [...pendingAttempts, ...deferred],
          // Replace, never accumulate, the exact MR set behind this inventory.
          ...(row.provider === "gitlab"
            ? {
                prWitnesses:
                  read.status === "ok" && !lag
                    ? current.owners.flatMap((o) =>
                        o.prs.flatMap((a) =>
                          a.prNumber && typeof a.refData.providerId === "string"
                            ? [
                                {
                                  prNumber: a.prNumber,
                                  pipelineSha: null,
                                  coveredMrId: a.refData.providerId,
                                },
                              ]
                            : [],
                        ),
                      )
                    : [],
              }
            : {}),
          settledDemand: false,
          ...(settled
            ? {
                generation: changed ? generation : row.generation,
                lastOutcome: terminal,
                terminalDemand: false,
                lastFingerprint: ciGenerationFingerprint(terminal, read.items, branch),
              }
            : {}),
        })
        .where(eq(heads.id, row.id));
      let next: DueWorkOutcome = { next: null };
      if (lag || (empty && row.terminalDemand) || status === "pending") {
        const key = lag
          ? "lagging"
          : empty
            ? "empty_terminal"
            : read.status === "ok"
              ? ciInventoryFingerprint(read.items)
              : "unknown";
        next = await scheduleUnsettledHead(
          tx,
          row,
          key,
          row.terminalDemand ? CI_TERMINAL_DEBOUNCE_MS : CI_PENDING_SAFETY_MS,
          current.owners.length > 0,
        );
      } else if (status === "unknown") next = { retryable: "ci_inventory_unknown" };
      for (const pin of new Map(owners.map((o) => [o.pin.remoteId, o.pin])).values())
        await finishRemoteFence(tx, pin);
      if (!isCurrentCiRead(current.row, row, await dueWorkTime(tx))) throw new StaleCiRead();
      return { publications, next };
    });
    await publishProjectWebhookResult(db, result.publications);
    return result.next;
  } finally {
    for (const log of logs?.staged ?? []) await abandonBlob(db, log.blobId).catch(() => undefined);
  }
}
