import { settleResponse } from "@/server/git/forge-recovery";
import { isJsonObject } from "@/lib/json-value";
import { isCiRefDataKey, readCiRun } from "@/lib/ci-status";
import {
  updateWebhookArtifactInTransaction,
  acceptsCiProgress,
  withWebhookCiRunUpdate,
} from "./artifact-state";
import { isDeepStrictEqual } from "node:util";
import { and, eq, inArray } from "drizzle-orm";
import type { z } from "zod";
import type { AppDb } from "@/server/db/client";
import { artifacts, forgeCiHeadStates as heads, integrationInbox } from "@/server/db/schema";
import { formatCiCancelledSummary, formatCiFailureHeader } from "@/server/engine/messages";
import type { CommitChecks } from "@/server/git/provider-types";
import { lockRemoteCoverage, finishRemoteFence } from "@/server/git/remote-connection";
import type { pinnedCiProvider } from "@/server/git/remote-credentials";
import { publishProjectWebhookResult } from "@/server/git/webhook-ingest";
import { armTaskDueWork } from "@/server/scheduler/due-work-producers";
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
import { cancelledCiNames, formatCiUploadRefs, scopedGitlabFailures } from "./ci-diagnostics";
import { ciOutcomeOccurrenceId, pinnedEpisodeStart } from "./ci-outcome-occurrence";
import { assertCiRead } from "./ci-pinned-fence";
import type { Claim } from "./ci-pinned-job";
import { hasMrPipelineProof, pinnedSource, pinnedRequests } from "./ci-pinned-owners";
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
  const branches = new Set(scope ? [] : row.observedBranches);
  for (const o of owners) {
    for (const name of [
      ...(!scope?.mr ? [o.pushBranch, ...o.branches.map((a) => a.refData.branch)] : []),
      ...(!scope || scope.mr === o.attempt?.designation?.providerPullRequestNumber
        ? [o.attempt?.designation?.headBranch]
        : []),
      ...o.prs.filter((a) => !scope || a.prNumber === scope.mr).map((a) => a.refData.headBranch),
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
            failedNames: scope
              ? scopedGitlabFailures(read).map((f) => f.name)
              : [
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
  const singleBranch =
    sample.commonPipelineIds?.length === 1 && artifact.refData.excludedTagCi
      ? sample.commonPipelineIds[0]
      : undefined;
  const id = commonProgress(artifact, sample) ?? Number(sample.mrPipelineId ?? singleBranch);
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
        const gitlabCiScope = {
          status:
            status === "passed"
              ? "success"
              : status === "failed" || status === "cancelled"
                ? "failure"
                : "running",
          failures: status === "failed" ? scopedGitlabFailures(sample) : [],
        };
        await updateWebhookArtifactInTransaction(
          tx,
          artifact,
          "gitlab-scope:" + claim.fence.claimToken,
          (data) => {
            if (!sample.items.length) {
              return Object.fromEntries(
                Object.entries(data).filter(([key]) => !isCiRefDataKey(key)),
              );
            }
            return { ...data, gitlabCiScope };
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

function scopedInventory(exact: Inventory, pipelineId: string | null) {
  const ids = new Set(exact.commonPipelineIds);
  if (pipelineId) ids.add(pipelineId);
  const items = exact.items.filter((i) => i.pipelineId && ids.has(i.pipelineId));
  return {
    items,
    status: "ok" as const,
    settlements: exact.settlements.filter((s) => ids.has(String(s.progress?.pipelineId))),
    failedJobs: exact.failedJobs.filter((j) =>
      items.some((i) => i.kind === "job" && i.id === j.jobId),
    ),
  };
}

/** Zero is the branch-only scope. MR numbers are positive. */
function gitlabScopes(claim: Claim, read: Inventory, byMr: ReadonlyMap<number, Inventory>) {
  const { row, owners } = claim;
  const scoped = row.prWitnesses.some((w) => w.scope?.revision === row.demandRevision);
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
      const exact = byMr.get(mr) ?? byMr.values().next().value ?? read;
      const pipelineId = mr ? (exact.mrPipelineId ?? null) : null;
      const sample = scopedInventory(exact, pipelineId);
      const { items } = sample;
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
        exact,
        sample,
        terminal,
        fresh,
        start,
        pending,
        witness: {
          prNumber: mr,
          pipelineSha: null,
          pipelineId,
          provenMrPipelineIds:
            pipelineId && !outsideMrLane(exact, pipelineId) ? [pipelineId] : undefined,
          coveredMrId: typeof coveredMrId === "string" ? coveredMrId : undefined,
          status,
          scope:
            scoped && mr && typeof coveredMrId === "string" && (terminal || status === "empty")
              ? { revision: row.demandRevision, requestId: coveredMrId, state: "covered" as const }
              : undefined,
          episodeStart: start,
          fingerprint,
        },
      };
    });
}

function outsideMrLane(sample: Inventory | undefined, id: string) {
  return (
    sample?.commonPipelineIds?.includes(id) === true ||
    sample?.commonReplacements?.some((r) => r.previous === id) === true ||
    sample?.excludedTagPipelineIds?.includes(id) === true
  );
}

async function nextWitnesses(
  tx: Tx,
  row: Claim["row"],
  retentionIds: string[],
  byMr: ReadonlyMap<number, Inventory>,
  witnesses: Claim["row"]["prWitnesses"],
  displaced: ReadonlySet<number> | undefined,
  missing: boolean,
  remaining: NonNullable<Claim["row"]["prWitnesses"][number]["terminalHints"]>,
  provenClock: (artifact: Pick<Pr, "prNumber" | "refData">, id: number) => boolean,
) {
  // Preserve episode identity through a hold, never the readiness of a stale sample.
  for (const w of row.prWitnesses) {
    if (witnesses.some((v) => v.prNumber === w.prNumber)) continue;
    const scope = w.scope?.revision === row.demandRevision && !missing ? w.scope : undefined;
    if (!w.episodeStart && !w.coveredMrId && !scope) continue;
    if (scope?.state === "covered" && !displaced?.has(w.prNumber)) {
      witnesses.push({ ...w });
      continue;
    }
    witnesses.push({
      ...w,
      status: "unknown",
      terminalHints: undefined,
      scope: scope && displaced?.has(w.prNumber) ? { ...scope, state: "displaced" } : scope,
    });
  }
  // Badge and job application can change ciRun without changing the claim objects.
  // Read only the structural artifacts locked under this repository/head fence.
  const live = retentionIds.length
    ? await tx
        .select({ prNumber: artifacts.prNumber, refData: artifacts.refData })
        .from(artifacts)
        .where(inArray(artifacts.id, retentionIds))
    : [];
  const clocks = new Map<number, Set<string>>();
  for (const a of live) {
    const mr = a.prNumber;
    const retained = readCiRun(a.refData)?.pipelineId;
    const providerId = a.refData.providerId;
    if (
      !mr ||
      typeof providerId !== "string" ||
      retained === undefined ||
      !provenClock(a, retained)
    )
      continue;
    // A held first read can prove a live clock without covering the MR.
    let w = witnesses.find((v) => v.prNumber === mr);
    if (!w) {
      w = { prNumber: mr, pipelineSha: null, status: "unknown" };
      witnesses.push(w);
    }
    w.coveredMrId ??= providerId;
    if (w.coveredMrId !== providerId) continue;
    const ids = clocks.get(mr) ?? new Set<string>();
    ids.add(String(retained));
    clocks.set(mr, ids);
  }
  for (const w of witnesses) {
    // A live artifact may still prove this ID, but it cannot restore a displaced pointer.
    if (missing || displaced?.has(w.prNumber)) w.pipelineId = null;
    if (!w.prNumber || !w.coveredMrId) continue;
    const ids = clocks.get(w.prNumber) ?? new Set<string>();
    if (
      w.pipelineId &&
      hasMrPipelineProof(w, w.pipelineId) &&
      !outsideMrLane(byMr.get(w.prNumber), w.pipelineId)
    )
      ids.add(w.pipelineId);
    w.provenMrPipelineIds = ids.size ? [...ids].sort() : undefined;
  }
  if (remaining.length) {
    const zero = witnesses.find((w) => !w.prNumber);
    if (zero) zero.terminalHints = remaining;
    else witnesses.unshift({ prNumber: 0, pipelineSha: null, terminalHints: remaining });
  }
  if (witnesses.length > 128) throw new Error("Too many pinned CI witnesses");
  return witnesses;
}

export async function settlePinnedCi(
  db: AppDb,
  claim: Claim,
  { inventory: read, byMr, displaced }: Awaited<ReturnType<typeof collectCiInventory>>,
  client: () => ReturnType<typeof pinnedCiProvider>,
  write: PinnedCiReceiptWriter,
): Promise<{ next: DueWorkOutcome; covered: boolean }> {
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
  const candidates =
    row.provider === "gitlab" && read.status === "ok" ? gitlabScopes(claim, read, byMr) : null;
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
      byMr.get(target)?.commonPipelineIds?.includes(String(id)) === true ||
      row.prWitnesses.some(
        (w) =>
          w.prNumber === target &&
          w.coveredMrId === artifact.refData.providerId &&
          hasMrPipelineProof(w, String(id)),
      )
    )
      return false;
    return (
      byMr.get(target)?.mrPipelineId !== String(id) &&
      [...byMr].some(
        ([n, s]) =>
          n !== target &&
          s.mrPipelineId === String(id) &&
          !s.commonPipelineIds?.includes(String(id)),
      )
    );
  };
  const excludedTag = (a: Pr) =>
    byMr
      .get(a.prNumber ?? 0)
      ?.excludedTagPipelineIds?.includes(String(readCiRun(a.refData)?.pipelineId));
  const hints =
    row.provider === "gitlab" && row.terminalDemand
      ? (row.prWitnesses.find((w) => w.prNumber === 0)?.terminalHints ?? [{ id: null }])
      : [];
  // A signed MR pipeline can advance the artifact clock before any provider read.
  // Both the progress fence and the terminal obligation require the same lane.
  function provesMrPipeline(
    s: NonNullable<typeof candidates>[number],
    hint: (typeof hints)[number],
  ) {
    const { id, mr, mrPipelineRequestId } = hint;
    const current = s.exact.mrPipelineId;
    return (
      !!s.terminal &&
      !!id &&
      mr === s.mr &&
      !!mrPipelineRequestId &&
      s.witness.coveredMrId === mrPipelineRequestId &&
      !!current &&
      !outsideMrLane(s.exact, current) &&
      !outsideMrLane(s.exact, id) &&
      (current === id || (Number.isSafeInteger(Number(id)) && Number(current) > Number(id)))
    );
  }
  const requests = owners.flatMap(pinnedRequests);
  function provenMrClock(
    a: Pick<Pr, "prNumber" | "refData">,
    id: number,
    scopes: typeof candidates,
  ) {
    const sample = byMr.get(a.prNumber ?? 0);
    if (outsideMrLane(sample, String(id))) return false;
    if (
      sample?.mrPipelineId === String(id) &&
      requests.some(
        (r) => r.prNumber === a.prNumber && r.refData.providerId === a.refData.providerId,
      )
    )
      return true;
    const prior = row.prWitnesses.find(
      (w) => w.prNumber === a.prNumber && w.coveredMrId === a.refData.providerId,
    );
    if (prior && hasMrPipelineProof(prior, String(id))) return true;
    const scope = scopes?.find(
      (s) => s.mr === a.prNumber && s.witness.coveredMrId === a.refData.providerId,
    );
    return !!scope && hints.some((h) => h.id === String(id) && provesMrPipeline(scope, h));
  }
  function holds(current: Claim["owners"]) {
    const held = new Set<number>();
    if (read.status !== "ok") return held;
    if (row.provider === "github") {
      if (
        current.some((o) => o.prs.some((a) => inventoryLagsProgress(a.refData, read, row.provider)))
      )
        held.add(0);
      return held;
    }
    for (const o of current) {
      for (const r of pinnedRequests(o)) {
        const mr = r.prNumber ?? 0;
        if (!byMr.has(mr) && !displaced?.has(mr)) held.add(mr);
      }
      for (const a of o.prs) {
        const mr = a.prNumber ?? 0;
        const sample = byMr.get(mr);
        if (!sample || inherited(a) || excludedTag(a)) continue;
        const observed = readCiRun(a.refData)?.pipelineId;
        if (
          observed !== undefined &&
          commonProgress(a, sample) === undefined &&
          sample.mrPipelineId !== String(observed)
        ) {
          if (
            !sample.mrPipelineId ||
            outsideMrLane(sample, sample.mrPipelineId) ||
            Number(sample.mrPipelineId) <= observed ||
            !provenMrClock(a, observed, candidates)
          )
            held.add(mr);
        }
        if (progressLane(a, sample).some((s) => !acceptsCiProgress(a.refData, s.progress, true)))
          held.add(mr);
      }
    }
    for (const scope of candidates ?? []) {
      if (
        !scope.mr &&
        [...byMr.values()].some((s) => !isDeepStrictEqual(scopedInventory(s, null), scope.sample))
      )
        held.add(0);
      if (
        !scope.sample.items.length &&
        hints.some(
          (h) =>
            (!h.mr || h.mr === scope.mr) &&
            (!h.id || !scope.exact.excludedTagPipelineIds?.includes(h.id)),
        )
      )
        held.add(scope.mr);
    }
    return held;
  }
  function resolveScopes(current: Claim["owners"]) {
    const held = holds(current);
    const remaining = hints.filter((hint) => {
      const { id, mr, mrPipelineRequestId } = hint;
      if (mr && displaced?.has(mr)) return false;
      const affected = candidates?.filter((s) => !held.has(s.mr) && (!mr || s.mr === mr));
      if (!affected?.length || read.status !== "ok") return true;
      if (!id && mr) return !affected.some((s) => s.terminal);
      if (!id) return !terminal || !!held.size || !!displaced?.size;
      return !affected.some((s) => {
        const inventory = s.exact;
        if (mrPipelineRequestId) return provesMrPipeline(s, hint);
        if (inventory.excludedTagPipelineIds?.includes(id)) return true;
        if (!s.terminal) return false;
        if (s.sample.items.some((i) => i.pipelineId === id)) return true;
        if (
          inventory.commonReplacements?.some(
            (r) => r.previous === id && s.sample.items.some((i) => i.pipelineId === r.current),
          )
        )
          return true;
        return (
          !!s.witness.pipelineId &&
          !outsideMrLane(inventory, s.witness.pipelineId) &&
          !outsideMrLane(inventory, id) &&
          Number(s.witness.pipelineId) > Number(id) &&
          row.prWitnesses.some(
            (w) =>
              w.prNumber === s.mr &&
              w.coveredMrId === s.witness.coveredMrId &&
              hasMrPipelineProof(w, id),
          )
        );
      });
    });
    // An equal predecessor watermark is not proof of the signed pipeline.
    for (const hint of remaining) {
      if (hint.mr && read.status === "ok") held.add(hint.mr);
    }
    return { held, remaining };
  }
  // Never start optional I/O for a generation already behind a locked watermark.
  const canPrepare =
    !displaced?.size &&
    newEpisode &&
    outcome === "failed" &&
    owners.length === 1 &&
    (!candidates || (candidates.length === 1 && candidates[0]?.terminal === "failed")) &&
    (await settleResponse(db, async (tx) => {
      await lockRemoteCoverage(tx, row.accountId);
      return !resolveScopes((await assertCiRead(tx, reader, fence)).owners).held.size;
    }));
  const logs = canPrepare
    ? await prepareFailureLogs(db, row, read, row.authority, reader.projectId, client)
    : null;
  try {
    const result = await settleResponse(db, async (tx) => {
      await lockRemoteCoverage(tx, row.accountId);
      const current = await assertCiRead(tx, reader, fence, undefined, undefined, true);
      const { held, remaining } = resolveScopes(current.owners);
      const scopes = candidates?.filter((s) => !held.has(s.mr));
      const lag = held.size > 0 && !scopes?.length;
      const changed = scopes
        ? scopes.some((s) => s.terminal && (s.fresh || s.pending))
        : newEpisode || pendingAttempts.length > 0;
      const proven = new Map([...byMr].filter(([mr]) => !held.has(mr)));
      if (!lag && read.status === "ok") {
        for (const owner of current.owners)
          for (const artifact of owner.prs) {
            const sample = proven.get(artifact.prNumber ?? 0);
            if (!sample) continue;
            const common = commonProgress(artifact, sample);
            const migrating =
              sample.mrPipelineId && common !== undefined && sample.mrPipelineId !== String(common);
            const tag = excludedTag(artifact);
            if (!tag && !inherited(artifact) && !migrating) continue;
            const previous = artifact.refData;
            const retained = Object.entries(previous).filter(([k]) => isCiRefDataKey(k));
            const clean = {
              ...Object.fromEntries(Object.entries(previous).filter(([k]) => !isCiRefDataKey(k))),
              ...(tag
                ? {
                    excludedTagCi: {
                      ...(previous.excludedTagCi && isJsonObject(previous.excludedTagCi)
                        ? previous.excludedTagCi
                        : {}),
                      [row.headSha + ":" + String(readCiRun(previous)?.pipelineId)]:
                        Object.fromEntries(retained),
                    },
                  }
                : {
                    displacedCi: { headSha: row.headSha, evidence: Object.fromEntries(retained) },
                  }),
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
      const emptyHold = empty && row.terminalDemand && !scopes;
      const missing = read.status === "missing_commit";
      const status = missing ? null : lag || emptyHold ? "unknown" : empty ? "empty" : outcome;
      const publications =
        read.status === "ok" &&
        !lag &&
        (!empty || (row.provider === "gitlab" && status === "empty"))
          ? await apply(tx, { ...claim, owners: current.owners }, read, proven, !!terminal)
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
                terminalDemand: remaining.length > 0,
                prWitnesses: await nextWitnesses(
                  tx,
                  row,
                  current.retentionIds,
                  byMr,
                  scopes?.map((s) => s.witness) ?? [],
                  displaced,
                  missing,
                  remaining,
                  (a, id) => provenMrClock(a, id, scopes ?? null),
                ),
              }
            : {}),
          settledDemand: false,
          ...(settled
            ? {
                generation: changed ? generation : row.generation,
                lastOutcome: terminal,
                ...(row.provider === "github" ? { terminalDemand: false } : {}),
                lastFingerprint: ciGenerationFingerprint(terminal, read.items, branch),
              }
            : {}),
        })
        .where(eq(heads.id, row.id));
      for (const owner of current.owners) {
        if (owner.attempt) await armTaskDueWork(tx, owner.taskId);
      }
      let next: DueWorkOutcome = { next: null };
      let covered = false;
      if (
        held.size ||
        (!missing && displaced?.size) ||
        (remaining.length && read.status === "ok") ||
        emptyHold ||
        status === "pending"
      ) {
        const key = displaced?.size
          ? "displaced"
          : held.size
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
      else covered = settled === true || status === "empty";
      for (const pin of new Map(owners.map((o) => [o.pin.remoteId, o.pin])).values())
        await finishRemoteFence(tx, pin);
      if (!isCurrentCiRead(current.row, row, await dueWorkTime(tx))) throw new StaleCiRead();
      await current.publish?.();
      return { publications, next, covered };
    });
    await publishProjectWebhookResult(db, result.publications);
    return { next: result.next, covered: result.covered };
  } finally {
    for (const log of logs?.staged ?? []) await abandonBlob(db, log.blobId).catch(() => undefined);
  }
}
