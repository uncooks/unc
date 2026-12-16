import { isCiRefDataKey, readCiRun } from "@/lib/ci-status";
import {
  updateWebhookArtifactInTransaction,
  acceptsCiProgress,
  withWebhookCiRunUpdate,
} from "./artifact-state";
import { isDeepStrictEqual } from "node:util";
import { and, eq } from "drizzle-orm";
import type { z } from "zod";
import type { AppDb } from "@/server/db/client";
import { artifacts, forgeCiHeadStates as heads, integrationInbox } from "@/server/db/schema";
import { formatCiCancelledSummary, formatCiFailureHeader } from "@/server/engine/messages";
import type { CommitChecks } from "@/server/git/provider-types";
import { lockRemoteCoverage, finishRemoteFence } from "@/server/git/remote-connection";
import type { pinnedCiProvider } from "@/server/git/remote-credentials";
import { publishProjectWebhookResult } from "@/server/git/webhook-ingest";
import { armTaskDueWork } from "@/server/scheduler/due-work-producers";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import type { DueWorkOutcome } from "@/server/scheduler/due-work";
import { abandonBlob } from "@/server/storage/blobs";
import { finalizePendingUpload } from "@/server/storage/pending-upload";
import type { Tx } from "@/server/task-state/tx";
import {
  aggregateCiOutcome,
  CI_FAILED_CONCLUSIONS,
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
import { pinnedSource, pinnedRequests } from "./ci-pinned-owners";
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
    owners: Claim["owners"];
    mr?: number;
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
  scope?: { mr: number; start: number },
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
  // No webhook is required for a branch-filtered follow-up. Conflicting
  // witnesses must not select an arbitrary branch on a shared commit.
  const branches = new Set(row.observedBranches);
  for (const o of owners) {
    for (const name of [
      o.pushBranch,
      o.attempt?.designation?.headBranch,
      ...o.branches.map((a) => a.refData.branch),
      ...o.prs
        .filter((a) => !scope?.mr || a.prNumber === scope.mr)
        .map((a) => a.refData.headBranch),
    ])
      if (typeof name === "string" && name) branches.add(name);
  }
  const branch = branches.size === 1 ? [...branches][0] : null;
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
      ...(!newEpisode && { episodeStart: scope?.start ?? (await pinnedEpisodeStart(tx, row)) }),
    },
    failureSummary:
      logs?.summary ??
      (outcome === "failed"
        ? formatCiFailureHeader({
            headSha: row.headSha,
            failedNames: [
              ...read.items
                .filter((i) => CI_FAILED_CONCLUSIONS.has(i.conclusion ?? ""))
                .map((i) => i.name),
              ...read.failedJobs.map((j) => j.name),
            ],
            cancelledNames: cancelledCiNames(read),
          })
        : outcome === "cancelled"
          ? formatCiCancelledSummary(row.headSha, cancelledCiNames(read))
          : ""),
    ...(outcome === "failed" ? { failureSummaryFormat: "markdown" } : {}),
    uploadRefs: formatCiUploadRefs(logs?.staged ?? []),
  });
  const occurrenceId = ciOutcomeOccurrenceId(row, generation) + (scope ? ":mr:" + scope.mr : "");
  const { accountId, provider } = row;
  if (
    !(await write(tx, {
      accountId,
      provider,
      occurrenceId,
      payload: structuredClone(payload),
      owners,
      mr: scope?.mr,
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

type Pr = Claim["owners"][number]["prs"][number];

function commonProgress(artifact: Pr, sample: Inventory) {
  const id = readCiRun(artifact.refData)?.pipelineId;
  if (id === undefined || sample.commonPipelineIds?.includes(String(id))) return id;
  const replacement = sample.commonReplacements?.find((r) => r.previous === String(id));
  return replacement ? Number(replacement.current) : undefined;
}

function progressLane(artifact: Pr, sample: Inventory) {
  const id = commonProgress(artifact, sample) ?? Number(sample.mrPipelineId);
  return sample.settlements.filter((s) => s.progress?.pipelineId === id);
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
      if (!sample) continue;
      const gitlab = claim.row.provider === "gitlab";
      const settlements = gitlab ? progressLane(artifact, sample) : sample.settlements;
      const applied = await applyRecoveredCiSettlements(
        tx,
        { exactArtifact: artifact, source: pinnedSource(owner.pin) },
        {
          id: artifact.id,
          taskId: owner.taskId,
          prNumber: artifact.prNumber,
          headSha: claim.row.headSha,
        },
        settlements,
        fingerprint,
      );
      result.publications.events.push(...applied.publications.events);
      result.publications.taskIds.push(...applied.publications.taskIds);
      if (gitlab) {
        // ciRun has one numeric clock, while the badge covers every proven
        // branch job plus this MR (including pipeline-only failures).
        const status = aggregateCiOutcome(sample.items);
        await updateWebhookArtifactInTransaction(
          tx,
          artifact,
          "gitlab-scope",
          (data) => {
            if (!sample.items.length) {
              const next = { ...data };
              delete next.ci_gitlab_scope;
              return next;
            }
            return {
              ...data,
              ci_gitlab_scope:
                status === "passed"
                  ? "success"
                  : status === "failed" || status === "cancelled"
                    ? "failure"
                    : "running",
            };
          },
          undefined,
          pinnedSource(owner.pin),
        );
      }
      if (
        artifact.ciReconcileHead === claim.row.headSha &&
        settlements.length &&
        settlements.every((s) => s.progress?.jobs.length)
      ) {
        if (claim.row.provider === "gitlab") {
          const expected = settlements.reduce(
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

/** Zero is the branch-only scope. MR numbers are positive. */
function gitlabScopes(claim: Claim, read: Inventory, byMr: ReadonlyMap<number, Inventory>) {
  const { row, owners } = claim;
  const groups = new Map<number, Claim["owners"]>();
  for (const owner of owners) {
    const d = owner.attempt?.designation;
    const numbers = d
      ? [d.providerPullRequestNumber]
      : pinnedRequests(owner).flatMap((r) => (r.prNumber ? [r.prNumber] : []));
    for (const number of new Set(numbers.length ? numbers : [0]))
      groups.set(number, [...(groups.get(number) ?? []), owner]);
    for (const request of pinnedRequests(owner))
      if (request.prNumber && !groups.has(request.prNumber)) groups.set(request.prNumber, []);
  }
  return [...groups]
    .filter(([mr]) => !mr || byMr.has(mr))
    .map(([mr, recipients]) => {
      const pipelineId = byMr.get(mr)?.mrPipelineId ?? null;
      const exact = byMr.get(mr) ?? read;
      const ids = new Set(exact.commonPipelineIds);
      if (pipelineId) ids.add(pipelineId);
      const items = exact.items.filter((i) => i.pipelineId && ids.has(i.pipelineId));
      const sample: Inventory = {
        ...exact,
        items,
        settlements: exact.settlements.filter((s) => ids.has(String(s.progress?.pipelineId))),
        failedJobs: exact.failedJobs.filter((j) =>
          items.some((i) => i.kind === "job" && i.id === j.jobId),
        ),
      };
      const status = items.length ? aggregateCiOutcome(items) : ("empty" as const);
      const coveredMrId = owners.flatMap(pinnedRequests).find((r) => r.prNumber === mr)
        ?.refData.providerId;
      const prev = row.prWitnesses.find((w) => w.prNumber === mr && w.coveredMrId === coveredMrId);
      const terminal =
        status === "passed" || status === "failed" || status === "cancelled" ? status : null;
      const fingerprint = terminal
        ? ciGenerationFingerprint(terminal, items)
        : status === "empty"
          ? "empty"
          : prev?.fingerprint;
      const fresh = !prev?.episodeStart || fingerprint !== prev.fingerprint;
      const start = fresh ? row.generation + 1 : (prev.episodeStart ?? row.generation + 1);
      const pending = recipients.some((o) =>
        row.pendingAttempts.some((a) => isDeepStrictEqual(a, o.attempt?.link)),
      );
      return {
        mr,
        recipients,
        sample,
        terminal,
        fresh,
        start,
        pending,
        witness: {
          prNumber: mr,
          pipelineSha: null,
          pipelineId,
          coveredMrId: typeof coveredMrId === "string" ? coveredMrId : undefined,
          status,
          episodeStart: start,
          fingerprint,
        },
      };
    });
}

export async function settlePinnedCi(
  db: AppDb,
  claim: Claim,
  { inventory: read, byMr, displaced }: Awaited<ReturnType<typeof collectCiInventory>>,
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
  const scopes =
    row.provider === "gitlab" && read.status === "ok" ? gitlabScopes(claim, read, byMr) : null;
  const changed =
    newEpisode ||
    (scopes
      ? scopes.some((s) => s.terminal && (s.fresh || s.pending))
      : pendingAttempts.length > 0);
  const generation = row.generation + 1;
  // Only an exact sibling sample can disprove a retained union watermark.
  const inherited = (artifact: Claim["owners"][number]["prs"][number]) => {
    const id = readCiRun(artifact.refData)?.pipelineId;
    const target = artifact.prNumber;
    if (
      !id ||
      !target ||
      row.provider !== "gitlab" ||
      !byMr.has(target) ||
      row.prWitnesses.some((w) => w.prNumber === target && w.pipelineId === String(id))
    )
      return false;
    return (
      byMr.get(target)?.mrPipelineId !== String(id) &&
      [...byMr].some(([n, s]) => n !== target && s.mrPipelineId === String(id))
    );
  };
  const lags = (current: Claim["owners"]) =>
    read.status === "ok" &&
    (current.some(
      (o) =>
        row.provider === "gitlab" &&
        pinnedRequests(o).some(
          (r) => !byMr.has(r.prNumber ?? 0) && !displaced?.has(r.prNumber ?? 0),
        ),
    ) ||
      current.some((o) =>
        o.prs.some((a) => {
          if (row.provider === "github")
            return inventoryLagsProgress(a.refData, read, row.provider);
          if (inherited(a) || displaced?.has(a.prNumber ?? 0)) return false;
          const sample = byMr.get(a.prNumber ?? 0);
          const observed = readCiRun(a.refData)?.pipelineId;
          return (
            !sample ||
            (observed !== undefined &&
              commonProgress(a, sample) === undefined &&
              (!sample.mrPipelineId || Number(sample.mrPipelineId) < observed)) ||
            progressLane(a, sample).some((s) => !acceptsCiProgress(a.refData, s.progress, true))
          );
        }),
      ));
  // Never start optional I/O for a generation already behind a locked watermark.
  const canPrepare =
    !displaced?.size &&
    newEpisode &&
    outcome === "failed" &&
    owners.length === 1 &&
    (!scopes || (scopes.length === 1 && scopes[0]?.terminal === "failed")) &&
    (await db.transaction(async (tx) => {
      await lockRemoteCoverage(tx, row.accountId);
      return !lags((await assertCiRead(tx, reader, fence)).owners);
    }));
  const logs = canPrepare
    ? await prepareFailureLogs(db, row, read, row.authority, reader.projectId, client)
    : null;
  try {
    const result = await db.transaction(async (tx) => {
      await lockRemoteCoverage(tx, row.accountId);
      const current = await assertCiRead(tx, reader, fence);
      const lag = lags(current.owners);
      if (!lag && read.status === "ok") {
        for (const owner of current.owners)
          for (const artifact of owner.prs) {
            const sample = byMr.get(artifact.prNumber ?? 0);
            const common = sample && commonProgress(artifact, sample);
            const migrating =
              sample?.mrPipelineId &&
              common !== undefined &&
              sample.mrPipelineId !== String(common);
            if (!inherited(artifact) && !migrating) continue;
            const previous = artifact.refData;
            const retained = Object.entries(previous).filter(([k]) => isCiRefDataKey(k));
            const clean = {
              ...Object.fromEntries(Object.entries(previous).filter(([k]) => !isCiRefDataKey(k))),
              displacedCi: { headSha: row.headSha, evidence: Object.fromEntries(retained) },
            };
            await updateWebhookArtifactInTransaction(
              tx,
              artifact,
              "scope-mr-progress",
              () => clean,
              undefined,
              pinnedSource(owner.pin),
            );
            artifact.refData = clean;
          }
      }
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
        read.status === "ok" &&
        !lag &&
        (!empty || (row.provider === "gitlab" && status === "empty"))
          ? await apply(tx, { ...claim, owners: current.owners }, read, byMr, !!terminal)
          : emptyWebhookCoreResult();
      const settled = terminal && !lag && read.status === "ok";
      const scopedSettlement = !lag && scopes?.some((s) => s.terminal && (s.fresh || s.pending));
      if ((settled || scopedSettlement) && changed) {
        if (scopes) {
          for (const scope of scopes) {
            if (scope.terminal && scope.recipients.length && (scope.fresh || scope.pending))
              await receipt(
                tx,
                { ...claim, owners: scope.recipients },
                scope.sample,
                scope.terminal,
                generation,
                scope.fresh,
                logs,
                write,
                scope,
              );
          }
        } else if (terminal && read.status === "ok")
          await receipt(tx, claim, read, terminal, generation, newEpisode, logs, write);
      }
      const branch = row.observedBranches.length === 1 ? (row.observedBranches[0] ?? null) : null;
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Pinned aggregate, exact artifact changes and terminal receipt share this transaction.
      await tx
        .update(heads)
        .set({
          inventoryStatus: status,
          coveredDemandRevision: read.status === "ok" && !lag ? row.demandRevision : null,
          pendingAttempts: missing
            ? []
            : !scopes && (settled || status === "empty")
              ? deferred
              : [
                  ...pendingAttempts.filter(
                    (link) =>
                      lag ||
                      !scopes?.some(
                        (s) =>
                          (s.terminal !== null || s.witness.status === "empty") &&
                          s.recipients.some((o) => isDeepStrictEqual(link, o.attempt?.link)),
                      ),
                  ),
                  ...deferred,
                ],
          ...(scopedSettlement ? { generation } : {}),
          ...(row.provider === "gitlab"
            ? {
                prWitnesses:
                  scopes && !lag
                    ? [
                        ...scopes.map((s) => s.witness),
                        ...row.prWitnesses
                          .filter((w) => w.episodeStart && !scopes.some((s) => s.mr === w.prNumber))
                          .map((w) => ({ ...w, status: "unknown" as const })),
                      ].slice(0, 128)
                    : row.prWitnesses.filter((w) => !!w.episodeStart),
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
      for (const owner of current.owners) {
        await declareTaskEntitySources(tx, owner.taskId, ["forge_ci_head_states"]);
        if (owner.attempt) await armTaskDueWork(tx, owner.taskId);
      }
      let next: DueWorkOutcome = { next: null };
      if (lag || displaced?.size || (empty && row.terminalDemand) || status === "pending") {
        const key = displaced?.size
          ? "displaced"
          : lag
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
