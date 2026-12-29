import { currentRequests } from "@/server/integrations/forge/current-requests";
import {
  episodes,
  gitlabBaseline,
  settledScalarClock,
  proofOwners,
  saveProof,
  devWitnesses,
  consumeHints,
  queuedBranches,
  signedHints,
  updateEpisode,
  type MrProof,
  type ProofOwner,
  type Episode,
} from "./ci-gitlab";
import { settleResponse, withForgeOwnerCheck } from "@/server/git/forge-recovery";
import { isJsonObject } from "@/lib/json-value";
import { isCiRefDataKey, readCiRun } from "@/lib/ci-status";
import {
  updateWebhookArtifactInTransaction,
  acceptsCiProgress,
  withWebhookCiRunUpdate,
} from "./artifact-state";
import { isDeepStrictEqual } from "node:util";
import { and, eq, sql } from "drizzle-orm";
import { liveRequestOwnerSql } from "@/server/scheduler/due-owner-liveness";
import type { z } from "zod";
import type { AppDb } from "@/server/db/client";
import { artifacts, forgeCiHeadStates as heads, integrationInbox } from "@/server/db/schema";
import { formatCiCancelledSummary, formatCiFailureHeader } from "@/server/engine/messages";
import type { CommitChecks } from "@/server/git/provider-types";
import { lockProjectCoverage, finishRemoteFence } from "@/server/git/remote-connection";
import type { pinnedCiProvider } from "@/server/git/remote-credentials";
import { publishProjectWebhookResult } from "@/server/git/webhook-ingest";
import { armTaskDueWork } from "@/server/scheduler/due-work-producers";
import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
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
import { admitCiVerdict, ciVerdictAnnounced, ciVerdictDestinations } from "./ci-loop-event";
import { assertCiRead } from "./ci-pinned-fence";
import type { Claim } from "./ci-pinned-job";
import { ciArtifactSource, pinnedRequests } from "./ci-pinned-owners";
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
import { registerHeldRequest } from "./request-work";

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
    requestId?: string;
    fingerprint?: string;
    revision?: number;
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
  scope?: {
    mr: number;
    start: number;
    deliveryOwners: Claim["owners"];
    baselineAttempts?: { taskId: string; attemptId: string }[];
    verdict: { requestId?: string; fingerprint?: string };
  },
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
  const branches = new Set(scope && !claim.loopReaders.length ? [] : row.observedBranches);
  // A loop hears a verdict once, so a branch learned at a later handoff is too late.
  if (claim.loopReaders.length)
    for (const name of await queuedBranches(tx, row)) branches.add(name);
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
  // Silent MR owners bind only through baselineAttempts. A matching PR
  // alone cannot establish that its current Result has been published.
  const attemptOwners = scope?.mr ? scope.deliveryOwners : owners;
  const attempts = attemptOwners.flatMap(({ taskId, attempt }) => {
    if (
      !attempt ||
      (!newEpisode && !row.pendingAttempts.some((link) => isDeepStrictEqual(link, attempt.link)))
    )
      return [];
    return [{ taskId, attemptId: attempt.link.attemptId }];
  });
  for (const link of scope?.baselineAttempts ?? [])
    if (!attempts.some((a) => a.attemptId === link.attemptId)) attempts.push(link);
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
      owners: scope?.deliveryOwners ?? owners,
      mr: scope?.mr,
      requestId: scope?.verdict.requestId,
      fingerprint: scope?.verdict.fingerprint,
      revision: scope?.mr === 0 ? row.demandRevision : undefined,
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
  return payload;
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
        { exactArtifact: artifact, source: ciArtifactSource(owner.pin, artifact) },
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
                Object.entries(data).filter(
                  ([key]) => key === "gitlabCiProof" || !isCiRefDataKey(key),
                ),
              );
            }
            return { ...data, gitlabCiScope };
          },
          undefined,
          ciArtifactSource(owner.pin, artifact),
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
function gitlabScopes(
  claim: Claim,
  read: Inventory,
  byMr: ReadonlyMap<number, Inventory>,
  prior: Episode[],
  proofs: ProofOwner[],
  heldRequests: ReadonlySet<string>,
) {
  const { row, owners } = claim;
  const { common, initial } = gitlabBaseline(row, prior, proofs);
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
  // Every exact read also samples common CI. A dev baseline can converge
  // before the first push-only participant arrives.
  // A commit no live task owns has only its branch pipelines.
  if ((common || prior.some((e) => !e.mr) || claim.loopReaders.length) && !groups.has(0))
    groups.set(0, []);
  return [...groups]
    .filter(([mr]) => !mr || byMr.has(mr))
    .map(([mr, recipients]) => {
      const exact = byMr.get(mr) ?? byMr.values().next().value ?? read;
      const pipelineId = mr ? (exact.mrPipelineId ?? null) : null;
      const sample = scopedInventory(exact, pipelineId);
      const { items } = sample;
      const status = items.length ? aggregateCiOutcome(items) : ("empty" as const);
      const requestId = owners.flatMap(pinnedRequests).find((r) => r.prNumber === mr)
        ?.refData.providerId;
      const prev = prior.find((e) => e.mr === mr && e.requestId === requestId);
      // A shared read proves one verdict, but only the original owners
      // retain a cutover hold. A later Result can route on that same receipt.
      const heldOwners = new Set(
        proofs
          .filter((o) => o.mr === mr && o.requestId === requestId && o.proof?.status === "unknown")
          .map((o) => o.taskId),
      );
      const baseline = !prev && (mr === 0 ? common : initial || heldOwners.size > 0);
      const deliveryOwners = !baseline
        ? recipients
        : recipients.filter((o) => {
            if (!mr || initial) return false;
            if (!o.attempt) return !heldOwners.has(o.taskId);
            const d = o.attempt.designation;
            return (
              d?.providerPullRequestNumber === mr &&
              d.providerPullRequestId === requestId &&
              !heldRequests.has(d.id)
            );
          });
      const terminal =
        status === "passed" || status === "failed" || status === "cancelled" ? status : null;
      const fingerprint = terminal
        ? ciGenerationFingerprint(terminal, items)
        : status === "empty"
          ? "empty"
          : undefined;
      const fresh = !prev?.fingerprint || fingerprint !== prev.fingerprint;
      const start = fresh ? row.generation + 1 : prev.start;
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
        prev,
        baseline,
        deliveryOwners,
        /** Create loops hear a verdict once. A baseline was announced before its scope existed. */
        loops: mr === 0 && !baseline && claim.loopReaders.length > 0,
        start,
        pending,
        verdict: {
          pipelineId,
          requestId: typeof requestId === "string" ? requestId : undefined,
          status,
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

/** Only this owner's live watermark and the accepted MR-only pointer survive a read. */
async function saveObservations(
  tx: Tx,
  row: Claim["row"],
  prior: ProofOwner[],
  scopes: ReturnType<typeof gitlabScopes>,
  samples: ReadonlyMap<number, Inventory>,
  displaced: ReadonlySet<number> | undefined,
  missing: boolean,
  initial: boolean,
  adopted: ReadonlySet<string>,
  provenClock: (a: Pick<Pr, "prNumber" | "refData">, id: number) => boolean,
) {
  const after = await proofOwners(tx, row);
  for (const o of after) {
    const before = prior.find(
      (a) => a.id === o.id && a.requestId === o.requestId && a.mr === o.mr,
    )?.proof;
    if (o.linked && before?.status === "displaced") continue;
    const w = scopes.find((s) => s.mr === o.mr && s.verdict.requestId === o.requestId)?.verdict;
    const sample = samples.get(o.mr);
    const moved = displaced?.has(o.mr);
    const accepted = w && w.status !== "unknown" && w.status !== "pending";
    const p: MrProof = { head: row.id, mr: o.mr, requestId: o.requestId };
    if (moved || missing) {
      p.status = "displaced";
      p.revision = row.demandRevision;
    } else {
      if (accepted) {
        p.status = w.status;
        p.revision = row.demandRevision;
      } else if (
        before?.status === "empty" ||
        before?.status === "unknown" ||
        (!sample && before?.revision === row.demandRevision && before.status)
      ) {
        p.status = before.status;
        p.revision = sample && before.status === "empty" ? undefined : before.revision;
      } else if (initial) {
        p.status = "unknown";
        p.revision = row.demandRevision;
      }
      const pointer = w ? w.pipelineId : before?.pipelineId;
      if (pointer && !outsideMrLane(sample, pointer)) p.pipelineId = pointer;
    }
    if (
      o.clock !== undefined &&
      provenClock({ prNumber: o.mr, refData: { providerId: o.requestId } }, o.clock)
    )
      p.clockId = String(o.clock);
    if (
      !moved &&
      !missing &&
      adopted.has(o.id) &&
      w?.status === "pending" &&
      p.clockId &&
      sample?.mrPipelineId === p.clockId
    ) {
      p.status = "pending";
      p.revision = row.demandRevision;
    }
    if (!before && !p.status && !p.clockId && !p.pipelineId) continue;
    if (!isDeepStrictEqual(p, o.proof) || !isDeepStrictEqual(p, before)) await saveProof(tx, o, p);
  }
}

export async function settlePinnedCi(
  db: AppDb,
  claim: Claim,
  { inventory: read, byMr, displaced, retry }: Awaited<ReturnType<typeof collectCiInventory>>,
  client: () => ReturnType<typeof pinnedCiProvider>,
  write: PinnedCiReceiptWriter,
): Promise<{ next: DueWorkOutcome; covered: boolean }> {
  const { row, reader, owners, fence } = claim;
  const loops = claim.loopReaders.find((o) => o.pin.remoteId === reader.remoteId)?.authority;
  const pendingAttempts = row.pendingAttempts.filter((link) =>
    owners.some((o) => isDeepStrictEqual(o.attempt?.link, link)),
  );
  const outcome = read.status === "ok" ? aggregateCiOutcome(read.items) : "unknown";
  const terminal =
    outcome === "passed" || outcome === "failed" || outcome === "cancelled" ? outcome : null;
  const newEpisode =
    row.provider === "github" &&
    !!terminal &&
    read.status === "ok" &&
    (await settledGeneration(db, { ...row, pendingAttempts: [] }, terminal, read)) !==
      row.generation;
  const generation = row.generation + 1;
  async function evaluate(tx: Tx, locked: Awaited<ReturnType<typeof assertCiRead>>) {
    const prior = await episodes(tx, row);
    const proofs = await proofOwners(tx, row);
    const holdsByRequest = proofs.some((o) => o.proof?.status === "unknown")
      ? (
          await tx.execute<{
            id: string;
            designation: string;
            artifact: string | null;
            mr: number;
            request: string;
          }>(sql`
      select i.id,i.payload->>'designationId' designation,i.payload->>'artifactId' artifact,
        (i.payload->>'number')::int mr,i.payload->>'requestId' request
      from ${currentRequests({ head: row })} i
      where i.connection_key='forge_machine:request:v1' and i.provider='gitlab'
        and i.account_id=${row.accountId} and i.payload->>'designationId' is not null
        and i.access_target#>>'{frozen,gitlabCiProof,head}'=${row.id}
        and i.access_target#>>'{frozen,gitlabCiProof,status}'='unknown'
        and ${liveRequestOwnerSql(sql`i`)}`)
        ).rows
      : [];
    const heldRequests = new Set(
      holdsByRequest
        .filter((q) =>
          proofs.some(
            (o) =>
              o.id === (q.artifact ?? q.id) &&
              o.mr === q.mr &&
              o.requestId === q.request &&
              o.proof?.status === "unknown",
          ),
        )
        .map((q) => q.designation),
    );
    const hasProof = (mr: number, id: Pr["refData"][string] | undefined, pipeline: string) =>
      proofs.some(
        (o) =>
          o.mr === mr &&
          o.requestId === id &&
          (o.proof?.pipelineId === pipeline || o.proof?.clockId === pipeline),
      );
    const candidates =
      row.provider === "gitlab" && read.status === "ok"
        ? gitlabScopes(claim, read, byMr, prior, proofs, heldRequests)
        : null;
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
        hasProof(target, artifact.refData.providerId, String(id))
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
    const hints = (await signedHints(tx, row, true)).filter((h) => {
      if (!h.unattached) return true;
      // The handoff can run after this settlement, too late to stop a loop's event.
      if (h.queued && !h.mr && h.kind !== "tag" && claim.loopReaders.length) return true;
      // GitLab can announce a finished pipeline before it lists it. A fact that no task
      // carries to this head only keeps a matching empty scope from settling.
      return candidates?.some(
        (s) =>
          !s.sample.items.length &&
          (!h.mr || (h.mr === s.mr && h.requestId === s.verdict.requestId)),
      );
    });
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
        s.verdict.requestId === mrPipelineRequestId &&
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
      if (a.prNumber && hasProof(a.prNumber, a.refData.providerId, String(id))) return true;
      const scope = scopes?.find(
        (s) => s.mr === a.prNumber && s.verdict.requestId === a.refData.providerId,
      );
      return !!scope && hints.some((h) => h.id === String(id) && provesMrPipeline(scope, h));
    }
    function holds(current: Claim["owners"]) {
      const held = new Set<number>();
      if (read.status !== "ok") return held;
      if (row.provider === "github") {
        if (
          current.some((o) =>
            o.prs.some((a) => inventoryLagsProgress(a.refData, read, row.provider)),
          )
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
          ((scope.mr !== 0 && row.terminalDemand && !read.items.length) ||
            hints.some(
              (h) =>
                (!h.mr || h.mr === scope.mr) &&
                (!h.id || !scope.exact.excludedTagPipelineIds?.includes(h.id)),
            ))
        )
          held.add(scope.mr);
      }
      return held;
    }
    const held = holds(locked.owners);
    for (const owner of locked.owners) {
      const d = owner.attempt?.designation;
      if (
        owner.linked &&
        row.provider === "gitlab" &&
        d &&
        !proofs.some(
          (o) =>
            o.taskId === owner.taskId &&
            o.linked &&
            o.mr === d.providerPullRequestNumber &&
            o.requestId === d.providerPullRequestId,
        )
      )
        held.add(d.providerPullRequestNumber);
    }
    const remaining = hints.filter((hint) => {
      const { id, mr, mrPipelineRequestId } = hint;
      if (mr && displaced?.has(mr)) return false;
      // No read can list a child pipeline, so a loop does not wait for one.
      if (hint.kind === "child" && claim.loopReaders.length) return !terminal;
      if (
        mr &&
        hint.requestId &&
        !candidates?.some((s) => s.mr === mr && s.verdict.requestId === hint.requestId)
      )
        return true;
      const affected = candidates?.filter((s) => !held.has(s.mr) && (!mr || s.mr === mr));
      if (!affected?.length || read.status !== "ok") return true;
      if (!id && mr) return !affected.some((s) => s.terminal);
      if (!id) return !terminal || !!held.size || !!displaced?.size;
      return !affected.some((s) => {
        const inventory = s.exact;
        if (mrPipelineRequestId) return provesMrPipeline(s, hint);
        if (
          mr &&
          hints.some((other) => other.id === id && other.mr === mr && provesMrPipeline(s, other))
        )
          return true;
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
          !!s.verdict.pipelineId &&
          !outsideMrLane(inventory, s.verdict.pipelineId) &&
          !outsideMrLane(inventory, id) &&
          Number(s.verdict.pipelineId) > Number(id) &&
          hasProof(s.mr, s.verdict.requestId, id)
        );
      });
    });
    // An equal predecessor watermark is not proof of the signed pipeline.
    for (const hint of remaining) {
      if (read.status !== "ok") break;
      if (hint.mr) held.add(hint.mr);
      // Another pipeline's verdict must not reach a loop under this one's branch.
      else if (hint.id && terminal && claim.loopReaders.length) held.add(0);
    }
    const deliveryScopes = candidates?.filter((s) => s.mr || s.recipients.length || s.loops);
    const single = deliveryScopes?.length === 1 ? deliveryScopes[0] : undefined;
    const diagnostics =
      !held.size &&
      (candidates
        ? single?.terminal === "failed" &&
          single.fresh &&
          (single.loops || !!single.deliveryOwners.length)
        : newEpisode);
    return {
      held,
      remaining,
      diagnostics,
      heldRequests,
      holdsByRequest,
      prior,
      proofs,
      hints,
      candidates,
      provenMrClock,
      excludedTag,
      inherited,
    };
  }
  // Resolve the exact episode under the same fences before optional I/O and at commit.
  const canPrepare =
    !retry &&
    read.status === "ok" &&
    !displaced?.size &&
    outcome === "failed" &&
    (owners.length === 1 || !!loops) &&
    (row.provider === "gitlab" || newEpisode) &&
    (await withForgeOwnerCheck((phase) =>
      settleResponse(db, async (tx) => {
        await lockProjectCoverage(tx, row.accountId, [reader.projectId]);
        const current = await assertCiRead(tx, reader, fence, undefined, undefined, phase);
        const { diagnostics, candidates } = await evaluate(tx, current);
        if (!diagnostics || !loops) return diagnostics;
        const { items } = candidates?.find((s) => s.loops)?.sample ?? read;
        return !(await ciVerdictAnnounced(tx, loops, row.headSha, outcome, items));
      }),
    ));
  const logs = canPrepare
    ? await prepareFailureLogs(db, row, read, row.authority, reader.projectId, client)
    : null;
  try {
    const result = await settleResponse(db, async (tx) => {
      await lockProjectCoverage(tx, row.accountId, [reader.projectId]);
      // Every destination of a loop event is locked before the head.
      const discovery = loops && (await ciVerdictDestinations(tx, loops));
      const current = await assertCiRead(tx, reader, fence, undefined, undefined, "settle");
      const {
        held,
        remaining,
        diagnostics,
        heldRequests,
        holdsByRequest,
        prior,
        proofs,
        hints,
        candidates,
        provenMrClock,
        excludedTag,
        inherited,
      } = await evaluate(tx, current);
      if (logs && !diagnostics) throw new StaleCiRead();
      const completeUnion =
        !!terminal &&
        !held.size &&
        !displaced?.size &&
        current.participatingMrs.every(({ mr, requestId }) =>
          candidates?.some((s) => s.mr === mr && s.verdict.requestId === requestId),
        ) &&
        read.status === "ok" &&
        [...byMr.values()].every((s) =>
          isDeepStrictEqual(
            scopedInventory(s, null),
            scopedInventory(byMr.values().next().value ?? s, null),
          ),
        );
      const unverified = row.provider === "gitlab" && row.terminalDemand && !completeUnion;
      const scopes = candidates?.filter((s) => !held.has(s.mr));
      const lag = held.size > 0 && !scopes?.length;
      const common = scopes?.find((s) => !s.mr);
      const branchScope = common?.recipients.length || common?.loops ? common : undefined;
      const initial =
        gitlabBaseline(row, prior, proofs).initial &&
        !!scopes?.some((s) => s.terminal !== null || s.verdict.status === "empty");
      // A cutover occurrence binds already submitted Results without routing
      // to readerless owners or treating later submissions as served.
      const settlements = scopes?.flatMap((s) => {
        if (!s.terminal || (!s.fresh && !s.pending)) return [];
        const baselineAttempts = !s.baseline
          ? []
          : current.structural.flatMap((o) => {
              const a = o.attempt;
              if (
                !a?.designation ||
                a.designation.providerPullRequestNumber !== s.mr ||
                a.designation.providerPullRequestId !== s.verdict.requestId ||
                (!initial && !heldRequests.has(a.designation.id))
              )
                return [];
              return [{ taskId: o.taskId, attemptId: a.link.attemptId }];
            });
        if (!s.recipients.length && !baselineAttempts.length && !(s.baseline && !s.mr) && !s.loops)
          return [];
        return [{ ...s, terminal: s.terminal, baselineAttempts }];
      });
      const changed = settlements
        ? settlements.length > 0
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
            const retained = Object.entries(previous).filter(
              ([k]) => k !== "gitlabCiProof" && isCiRefDataKey(k),
            );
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
              ciArtifactSource(owner.pin, artifact),
            );
            artifact.refData = clean;
          }
      }
      const deferred = row.pendingAttempts.filter(
        (link) =>
          current.deferred.some((other) => isDeepStrictEqual(other, link)) &&
          !settlements?.some((s) => s.baselineAttempts.some((a) => a.attemptId === link.attemptId)),
      );
      const empty = read.status === "ok" && !read.items.length;
      const emptyHold = empty && row.terminalDemand;
      const missing = read.status === "missing_commit";
      const status = missing ? null : lag || emptyHold ? "unknown" : empty ? "empty" : outcome;
      const publications =
        read.status === "ok" &&
        !lag &&
        (!empty || (row.provider === "gitlab" && status === "empty"))
          ? await apply(tx, { ...claim, owners: current.owners }, read, proven, !!terminal)
          : emptyWebhookCoreResult();
      const settled = terminal && !lag && read.status === "ok";
      const scopedSettlement = !lag && !!scopes && changed;
      let announced = false;
      const announce = async (
        payload: Awaited<ReturnType<typeof receipt>>,
        verdict: CiSettledOutcome,
        items: Inventory["items"],
      ) => {
        if (loops && discovery)
          announced = await admitCiVerdict(
            tx,
            loops,
            discovery,
            payload,
            row.headSha,
            verdict,
            items,
            logs,
          );
      };
      if ((settled || scopedSettlement) && changed) {
        if (settlements) {
          for (const scope of settlements) {
            const payload = await receipt(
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
            if (scope.loops) await announce(payload, scope.terminal, scope.sample.items);
          }
        } else if (terminal && read.status === "ok")
          await announce(
            await receipt(tx, claim, read, terminal, generation, newEpisode, logs, write),
            terminal,
            read.items,
          );
      }
      const gitlab = row.provider === "gitlab";
      const commonHeld = held.has(0);
      const keepEmpty =
        gitlab &&
        row.inventoryStatus === "empty" &&
        (commonHeld ||
          (!branchScope && (lag || status === "pending" || status === "unknown")) ||
          (branchScope && !branchScope.terminal && branchScope.verdict.status !== "empty"));
      if (gitlab) {
        // An unattached fact is only read: another delivery or head still owns its row.
        await consumeHints(
          tx,
          hints.filter((h) => !h.unattached && !remaining.includes(h)),
        );
        for (const s of scopes ?? []) {
          if (!s.prev || held.has(s.mr)) continue;
          if (s.verdict.status === "empty" || (s.terminal && s.fresh))
            await updateEpisode(tx, s.prev, null);
          else if (s.terminal && !s.mr) await updateEpisode(tx, s.prev, row.demandRevision);
        }
        for (const q of holdsByRequest) {
          if (
            q.artifact &&
            (missing ||
              displaced?.has(q.mr) ||
              scopes?.some(
                (s) =>
                  s.mr === q.mr &&
                  s.verdict.requestId === q.request &&
                  (s.terminal !== null || s.verdict.status === "empty"),
              ))
          )
            await tx
              .update(integrationInbox)
              .set({
                accessTarget: sql`${integrationInbox.accessTarget} #- '{frozen,gitlabCiProof}'`,
              })
              .where(eq(integrationInbox.id, q.id));
        }
        if (initial) {
          for (const owner of current.structural) {
            const d = owner.attempt?.designation;
            if (
              !d ||
              displaced?.has(d.providerPullRequestNumber) ||
              proofs.some(
                (o) =>
                  o.linked &&
                  o.taskId === owner.taskId &&
                  o.mr === d.providerPullRequestNumber &&
                  o.requestId === d.providerPullRequestId,
              ) ||
              scopes?.some(
                (s) =>
                  s.mr === d.providerPullRequestNumber &&
                  s.verdict.requestId === d.providerPullRequestId &&
                  (s.terminal !== null || s.verdict.status === "empty"),
              )
            )
              continue;
            await registerHeldRequest(tx, owner, row);
          }
        }
        await saveObservations(
          tx,
          row,
          proofs,
          scopes ?? [],
          byMr,
          displaced,
          missing,
          initial,
          new Set(
            current.owners.flatMap((owner) =>
              owner.prs.filter((a) => a.adoptedFromHost).map((a) => a.id),
            ),
          ),
          (a, id) => provenMrClock(a, id, scopes ?? null),
        );
      }
      const branch = row.observedBranches.length === 1 ? (row.observedBranches[0] ?? null) : null;
      // A terminal aggregate can still have a lagging MR or an outstanding hint.
      // End an exact stall clock only when the entire read is covered.
      const unsettled =
        held.size > 0 ||
        unverified ||
        (!missing && !!displaced?.size) ||
        (remaining.length > 0 && read.status === "ok") ||
        emptyHold ||
        status === "pending";
      const covered = !unsettled && (settled === true || status === "empty");
      // Retire ended scalar polls even if an unknown response replaces the
      // inventory without scheduling an exact safety poll.
      const scalarEnded = settledScalarClock(row);
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Pinned aggregate, exact artifact changes and terminal receipt share this transaction.
      await tx
        .update(heads)
        .set({
          ...(covered || scalarEnded ? { pendingFingerprint: null, pendingSince: null } : {}),
          inventoryStatus: keepEmpty
            ? "empty"
            : commonHeld
              ? "unknown"
              : (branchScope?.verdict.status ?? status),
          coveredDemandRevision:
            read.status === "ok" && !lag && !keepEmpty && !commonHeld ? row.demandRevision : null,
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
                          (s.terminal !== null || s.verdict.status === "empty") &&
                          s.recipients.some((o) => isDeepStrictEqual(link, o.attempt?.link)),
                      ),
                  ),
                  ...deferred,
                ],
          ...(scopedSettlement ? { generation } : {}),
          ...(gitlab
            ? {
                terminalDemand: unverified,
                prWitnesses: devWitnesses(row.prWitnesses),
                ...(common?.terminal && (branchScope || common.baseline)
                  ? {
                      lastOutcome: common.terminal,
                      lastFingerprint: common.verdict.fingerprint,
                    }
                  : row.inventoryStatus === "empty" ||
                      common?.verdict.status === "empty" ||
                      // With no receipt, the last exact proof can leave the head.
                      // End silence, not coverage, on divergent first acceptance.
                      (initial &&
                        commonHeld &&
                        !changed &&
                        scopes?.some((s) => s.verdict.status === "empty")) ||
                      (status === "empty" && !held.size)
                    ? { lastOutcome: null, lastFingerprint: null }
                    : {}),
              }
            : {}),
          settledDemand: false,
          ...(settled && !gitlab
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
      if (missing && gitlab) {
        // Deliberate stop, not an interrupted lease. Only new demand can
        // rearm this missing commit; the original signed obligations survive.
        next = await scheduleUnsettledHead(tx, row, "missing_commit", CI_PENDING_SAFETY_MS, false);
      } else if (unsettled) {
        const key = displaced?.size
          ? "displaced"
          : held.size
            ? "lagging"
            : empty
              ? "empty_terminal"
              : read.status === "ok"
                ? ciInventoryFingerprint(read.items)
                : "unknown";
        const fingerprint = gitlab ? "exact:" + key : key;
        // Carry elapsed time across the first exact read only if the same
        // scalar poll is still unresolved. Subsequent reads compare exact keys.
        const inherit = gitlab && row.pendingFingerprint === key && !scalarEnded;
        next = await scheduleUnsettledHead(
          tx,
          inherit ? { ...row, pendingFingerprint: fingerprint } : row,
          fingerprint,
          row.terminalDemand || remaining.length ? CI_TERMINAL_DEBOUNCE_MS : CI_PENDING_SAFETY_MS,
          current.owners.length > 0 || !!loops,
        );
      } else if (status === "unknown") next = { retryable: "ci_inventory_unknown" };
      for (const pin of new Map(
        [...owners, ...claim.loopReaders].map((o) => [o.pin.remoteId, o.pin]),
      ).values())
        await finishRemoteFence(tx, pin);
      if (!isCurrentCiRead(current.row, row, await dueWorkTime(tx))) throw new StaleCiRead();
      await current.publish?.();
      return { publications, next, covered, announced };
    });
    await publishProjectWebhookResult(db, result.publications);
    if (result.announced) wakeDueWorkJobs(["staged-forge-inbox-delivery"]);
    return { next: result.next, covered: result.covered };
  } finally {
    for (const log of logs?.staged ?? []) await abandonBlob(db, log.blobId).catch(() => undefined);
  }
}
