import { isDeepStrictEqual } from "node:util";
import { agents, forgeSelfOperations } from "@/server/db/schema";
import { linkedRequestNumber } from "./linked-request";
import { pinnedKey } from "./pinned-pr-key";
import { repositoryLineageProbeOrigin } from "./repository-lineage-probe";
import { settlePendingAcceptanceOnAttemptExit } from "@/server/engine/result-accept-outcome-notice";
import { forgeFailureNotice } from "@/server/engine/chat-failure-stages/forge";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { lockProjectRow } from "@/server/engine/project-row-lock";
import type { PinnedArchiveProvenance } from "@/server/git/pinned-archive-provenance";
import { matchesRepositoryRoute, readTaskPinnedRepository } from "@/server/git/repository-conflict";
import { sameRepositoryUrl } from "@/server/git/repo-url";
import {
  providerMergeReceiptSelection,
  readProviderMergeIngress,
  settleProviderConversationCheckpoint,
} from "./provider-merge-checkpoint";
import { memberMergeCommandOwnsAttempt } from "./member-merge";
import {
  assertEffectExternalOperation,
  ExternalEffectLeaseLostError,
  withExternalEffect,
  effectExternalFailure,
} from "@/server/task-state/effects/external";
import { loadRecordedResultDocumentRepair } from "./document-repair";
import { sameResultDocumentPublication } from "./document-publication-schema";
import type { ResultDocumentPublicationRef } from "@/server/db/json-types";
import { hasUnsettledHeads } from "@/server/engine/memory/stage-apply";
import { reportPublicFailure } from "@/server/public-error";
import { appendUserResultDecision } from "./user-decisions";
import { lockProviderMergeRepairReceipt } from "@/server/scheduler/due-work-producers";
import type { TaskEntityMutationTaskLocks } from "@/server/task-state/entity-mutation";
import {
  resolveStaleMergeNotificationsForTask,
  resolveNotificationSubjects,
} from "@/server/notifications/notifications";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { and, desc, eq, exists, inArray, lte, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { taskLifecycleEventPayloadSchema } from "@/lib/lifecycle-events";
import { parseProviderEventPayload } from "@/lib/provider-event-receipts";
import { bumpResultCards } from "@/server/db/result-card-bumps";
import type { AppDb } from "@/server/db/client";
import {
  events,
  projectGitRemotes,
  providerEventReceipts,
  resultAttemptPublications,
  resultAttempts,
  resultItems,
  goalDocumentHeads,
  resultMemberMergeCommands,
  resultReviews,
  taskEffects,
  taskResults,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { McpToolError } from "@/server/engine/delivery";
import { RELEASED_CLAIM } from "./member-merge";
import { cancelOpenResultInTransaction } from "./cancellation";
import { commitOptionalTaskCardMutation } from "@/server/task-state/card-publication";
import {
  lifecycleEffectOriginKey,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import { EFFECT_INTENT_SPECS } from "@/server/task-state/effects/intents";
import {
  completeEffect,
  lockActiveEffectLeaseForCommit,
  lockActiveEffectLeaseAtGrant,
  renewLease,
} from "@/server/task-state/effects/lease";
import { RepositoryEvidenceError } from "./repository-evidence";
import {
  blockingFindingsForTarget,
  pendingDecisionsForTask,
  settleFindingsOnOwnerAcceptance,
} from "@/server/engine/findings";
import { formatValidationFindingIds } from "@/server/engine/validation-artifacts";
import type { Tx } from "@/server/task-state/tx";
import {
  collectNotificationPublicationKeys,
  raiseNotification,
} from "@/server/notifications/notifications";

import { buildTaskPath } from "@/server/routing/task-url";
import {
  prepareProviderResultDocumentApplicationInTransaction,
  type ResultRepositoryMergeSatisfaction,
} from "./provider-document-application";

import { readOrArmRepositoryLineageProbe } from "./repository-lineage-probe";

const LEASE_RENEWAL_SECONDS = 40;
type EffectPayload = Extract<
  ReturnType<(typeof EFFECT_INTENT_SPECS)["provider_merge_reconcile"]["payloadSchema"]["parse"]>,
  { mode: "receipt" | "binding_repair" }
>;
export type Publication = typeof resultAttemptPublications.$inferSelect;
export type Receipt = typeof providerEventReceipts.$inferSelect;
type ResultPublishPayload = ReturnType<
  (typeof EFFECT_INTENT_SPECS)["result_publish"]["payloadSchema"]["parse"]
>;

const RECOVERABLE_PUBLICATION_STAGES = new Set([
  "push_reconciliation",
  "pr_lookup",
  "create_dispatched",
  "ambiguous_reconciliation",
]);

export function repairDeliveryId(taskId: string, attemptId: string): string {
  return `provider-status:result-binding-repair:${taskId}:${attemptId}`;
}

export function resultBindingRepairOriginKey(receiptId: string) {
  return stableTaskEffectOriginKey("result_binding_repair", receiptId);
}

export type CurrentPublicationIntent =
  | { kind: "none" }
  | { kind: "live"; effectId: string }
  | {
      kind: "recoverable";
      effect: typeof taskEffects.$inferSelect;
      payload: ResultPublishPayload;
      attempt: typeof resultAttempts.$inferSelect;
      item: typeof resultItems.$inferSelect;
    };

type PublicationSelection =
  | { kind: "existing"; publication: Publication }
  | {
      kind: "recover";
      sourcePublication: Publication;
      attemptId: string;
      primaryItemId: string;
      effectId: string;
    };

export type ExternalAcceptanceFindingGuard =
  | { allowed: true; pendingDecisionRefs: []; blockingFindingRefs: [] }
  | {
      allowed: false;
      code: "pending_decisions" | "blocking_findings";
      pendingDecisionRefs: string[];
      blockingFindingRefs: string[];
    };

/**
 * The provider merge webhook writes `state='accepted'` itself instead of going
 * through `acceptResultAttemptInTransaction`, so this is the only finding check
 * standing between a merged pull request and an accepted attempt. It asks the
 * same two questions the shared gate asks: is an owner decision pending, and
 * does the attempt still owe severe repair work.
 */
export async function externalAcceptanceFindingGuard(
  db: AppDb | Tx,
  input: { taskId: string; attemptId: string },
): Promise<ExternalAcceptanceFindingGuard> {
  const pending = await pendingDecisionsForTask(db, input.taskId);
  const blocking = await blockingFindingsForTarget(db, {
    taskId: input.taskId,
    target: { targetKind: "result", attemptId: input.attemptId },
  });
  const refs = await formatValidationFindingIds(db, [
    ...new Set([...pending, ...blocking].map((finding) => finding.id)),
  ]);
  const pendingDecisionRefs = pending.map((finding) => refs.get(finding.id) ?? finding.id);
  const blockingFindingRefs = blocking.map((finding) => refs.get(finding.id) ?? finding.id);
  if (pendingDecisionRefs.length > 0) {
    return { allowed: false, code: "pending_decisions", pendingDecisionRefs, blockingFindingRefs };
  }
  if (blockingFindingRefs.length > 0) {
    return { allowed: false, code: "blocking_findings", pendingDecisionRefs, blockingFindingRefs };
  }
  return { allowed: true, pendingDecisionRefs: [], blockingFindingRefs: [] };
}

function reviewCommandId(receiptId: string): string {
  return `provider-terminal-review:${receiptId}`;
}

function reviewHash(
  receiptId: string,
  publicationId: string,
  documentPublication: ResultDocumentPublicationRef | null,
): string {
  return hashTaskStatePayload({ receiptId, publicationId, documentPublication });
}

async function renew(db: AppDb, effect: TaskEffectRow): Promise<boolean> {
  if (!effect.leaseToken) return false;
  const result = await renewLease(
    db,
    { id: effect.id, leaseToken: effect.leaseToken },
    LEASE_RENEWAL_SECONDS,
  );
  return result.outcome === "applied";
}

export async function candidatePublications(
  db: AppDb | Tx,
  receipt: Receipt,
): Promise<Publication[]> {
  const payload = parseProviderEventPayload(receipt.eventKind, receipt.eventPayload);
  if (receipt.provider !== "github" && receipt.provider !== "gitlab") return [];
  return db
    .select()
    .from(resultAttemptPublications)
    .where(candidatePublicationScope(receipt, payload, receipt.provider))
    .orderBy(desc(resultAttemptPublications.createdAt), desc(resultAttemptPublications.id));
}

function candidatePublicationScope(
  receipt: Receipt,
  payload: ReturnType<typeof parseProviderEventPayload>,
  provider: Publication["provider"],
) {
  return and(
    eq(resultAttemptPublications.projectId, receipt.projectId),
    eq(resultAttemptPublications.provider, provider),
    eq(resultAttemptPublications.providerPullRequestId, payload.providerPullRequestId),
    eq(resultAttemptPublications.headBranch, payload.headBranch),
    lte(resultAttemptPublications.createdAt, new Date(payload.occurredAt)),
  );
}

/** Unlocked discovery only; matching reconciles again under the existing owner locks. */
async function memberArchiveCandidates(
  db: AppDb,
  receipt: Receipt,
  terminal: ReturnType<typeof parseProviderEventPayload>,
  provider: Publication["provider"],
  commandId: string,
) {
  const command = db
    .select()
    .from(resultMemberMergeCommands)
    .where(eq(resultMemberMergeCommands.id, commandId))
    .as("archive_member_command");
  const publication = db
    .select()
    .from(resultAttemptPublications)
    .where(candidatePublicationScope(receipt, terminal, provider))
    .as("archive_publication_candidate");
  // Neither absence hides the other side: mismatching candidates take
  // precedence over a missing command in the caller's evidence checks.
  const rows = await db
    .select()
    .from(command)
    .fullJoin(publication, sql`true`)
    .orderBy(desc(publication.createdAt), desc(publication.id));
  return {
    command: rows[0]?.archive_member_command ?? undefined,
    publications: rows.flatMap((row) =>
      row.archive_publication_candidate ? [row.archive_publication_candidate] : [],
    ),
  };
}

function lifecycleOriginId(effect: typeof taskEffects.$inferSelect): string | null {
  return effect.originKey.startsWith("lifecycle:")
    ? effect.originKey.slice("lifecycle:".length)
    : null;
}

function exactHeadCandidate(
  candidates: readonly Publication[],
  terminalHeadSha: string,
): Publication | undefined {
  return candidates.find(
    (row) => row.submittedHeadSha.toLowerCase() === terminalHeadSha.toLowerCase(),
  );
}

/**
 * The publication `selectPublication` binds a merged receipt to by its exact
 * terminal head, or null when that step would not decide: no candidate has the
 * head, or a candidate has a live or recoverable publication intent the
 * selector defers to or recovers first. `receipt.taskId` must be set.
 */
export async function exactHeadPublicationForReceipt(
  db: AppDb | Tx,
  receipt: Receipt,
  options: { projectIntentEvidence?: boolean } = {},
): Promise<Publication | null> {
  if (receipt.eventKind !== "pull_request_merged" || !receipt.taskId) return null;
  const candidates = await candidatePublications(db, receipt);
  for (const candidate of candidates) {
    const intent = await loadCurrentPublicationIntent(
      db,
      receipt,
      candidate,
      false,
      false,
      options.projectIntentEvidence,
    );
    if (intent.kind === "live" || intent.kind === "recoverable") return null;
  }
  const payload = parseProviderEventPayload(receipt.eventKind, receipt.eventPayload);
  return exactHeadCandidate(candidates, payload.terminalHeadSha) ?? null;
}

async function exactArchivePublicationForReceipt(db: AppDb | Tx, receipt: Receipt) {
  if (
    !receipt.taskId ||
    !receipt.deliveryId.startsWith(`provider-status:archive:${receipt.taskId}:`)
  )
    return null;
  const publication = await exactHeadPublicationForReceipt(db, receipt);
  return publication?.taskId === receipt.taskId &&
    publication.providerPullRequestNumber === receipt.providerSubjectNumber
    ? publication
    : null;
}

interface PinnedArchiveSettlement {
  pin: PinnedArchiveProvenance;
  cycle: number;
  parent?: TaskEffectRow;
  repairAttemptId?: string;
  repair?: Extract<PublicationSelection, { kind: "recover" }>;
}

class PinnedArchivePendingError extends Error {}

function matchesPinnedArchivePublication(
  publication: Publication,
  pinned: PinnedArchiveProvenance,
) {
  const { provider } = pinned.repository.verifiedOwner;
  const url = URL.parse(publication.providerPullRequestUrl);
  const suffix = provider === "github" ? /\/pull\/(\d+)\/?$/ : /\/-\/merge_requests\/(\d+)\/?$/;
  const coordinates = url?.pathname.match(suffix);
  if (
    url?.protocol !== "https:" ||
    !coordinates ||
    coordinates[1] !== String(publication.providerPullRequestNumber) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    return false;
  url.pathname = url.pathname.slice(0, coordinates.index);
  return sameRepositoryUrl(url.href, pinned.repository.repoUrl, provider);
}

/** Unfinished publication work is distinct from a receipt with no publication. */
async function hasUnresolvedArchivePublication(
  db: AppDb | Tx,
  receipt: Receipt,
  archive: PinnedArchiveSettlement,
  matching: readonly Publication[],
) {
  const terminal = parseProviderEventPayload(receipt.eventKind, receipt.eventPayload);
  const [row] = await db
    .select({ effect: taskEffects })
    .from(taskResults)
    .innerJoin(resultAttempts, eq(resultAttempts.id, taskResults.currentAttemptId))
    .innerJoin(
      taskEffects,
      and(
        eq(taskEffects.taskId, taskResults.taskId),
        eq(taskEffects.effectKind, "result_publish"),
        eq(taskEffects.target, resultAttempts.id),
      ),
    )
    .where(
      and(
        eq(taskResults.taskId, receipt.taskId ?? ""),
        eq(taskResults.cycle, archive.cycle),
        eq(taskResults.state, "open"),
        eq(resultAttempts.state, "submitted"),
        lte(taskEffects.createdAt, new Date(terminal.occurredAt)),
      ),
    )
    .limit(1);
  if (!row) return false;
  const { effect } = row;
  const parsed = EFFECT_INTENT_SPECS.result_publish.payloadSchema.safeParse(effect.payload);
  if (
    matching.some((publication) => publication.attemptId === effect.target) ||
    !parsed.success ||
    parsed.data.provider !== receipt.provider ||
    parsed.data.headBranch !== terminal.headBranch ||
    !sameRepositoryUrl(
      parsed.data.repoUrl,
      archive.pin.repository.repoUrl,
      archive.pin.repository.verifiedOwner.provider,
    )
  )
    return false;
  return (
    ["pending", "leased", "ambiguous"].includes(effect.state) ||
    (effect.state === "dead" &&
      ((effect.resultPublishCallAttempts ?? 0) > 0 ||
        (effect.resultPublishStage !== null &&
          RECOVERABLE_PUBLICATION_STAGES.has(effect.resultPublishStage))))
  );
}

/** Request evidence authenticated by the terminal GET, including an admitted non-owned link. */
async function checkArchiveRequest(db: AppDb | Tx, receipt: Receipt, pin: PinnedArchiveProvenance) {
  const proof = pin.request;
  if (!proof || !receipt.taskId) return;
  const terminal = parseProviderEventPayload(receipt.eventKind, receipt.eventPayload);
  const owner = pin.repository.verifiedOwner;
  const [task] = await db.select().from(tasks).where(eq(tasks.id, receipt.taskId));
  if (!task || task.remoteId !== pin.remoteId || task.projectId !== receipt.projectId)
    throw new PinnedArchivePendingError("Task request changed");
  if (pin.poll?.artifactId) {
    const { artifacts } = await import("@/server/db/schema");
    const [artifact] = await db
      .select()
      .from(artifacts)
      .where(and(eq(artifacts.id, pin.poll.artifactId), eq(artifacts.taskId, task.id)));
    if (
      artifact?.type !== "pr" ||
      artifact.prNumber !== terminal.number ||
      artifact.prUrl !== proof.url ||
      artifact.refData.providerId !== terminal.providerPullRequestId ||
      artifact.refData.headBranch !== terminal.headBranch ||
      artifact.refData.headSha !== terminal.terminalHeadSha ||
      task.baseBranch !== proof.baseBranch
    )
      throw new PinnedArchivePendingError("Polled request changed");
    return;
  }
  if (proof.journalId) {
    const q = db
      .select()
      .from(forgeSelfOperations)
      .where(eq(forgeSelfOperations.id, proof.journalId));
    const [op] = "$client" in db ? await q : await q.for("share");
    const ev = op?.prEvidence;
    const req = ev?.request;
    if (
      task.codeTarget ||
      !op ||
      op.taskId !== task.id ||
      op.accountId !== pin.accountId ||
      op.provider !== owner.provider ||
      op.repoId !== owner.repositoryId ||
      op.host !== new URL(pin.repository.repoUrl).host ||
      op.ownerKey !== pinnedKey(op.kind === "pr_open" ? "possible" : "adopt", op.id) ||
      op.target !== terminal.headBranch ||
      !ev?.completedAt ||
      ev.knownUnsent ||
      ev.headBranch !== terminal.headBranch ||
      ev.baseBranch !== proof.baseBranch ||
      ev.projectId !== receipt.projectId ||
      !sameRepositoryUrl(ev.repoUrl, pin.repository.repoUrl, owner.provider) ||
      req?.number !== terminal.number ||
      req.id !== terminal.providerPullRequestId ||
      req.url !== proof.url ||
      req.sourceRepositoryId !== owner.repositoryId ||
      req.targetRepositoryId !== owner.repositoryId
    )
      throw new PinnedArchivePendingError("Original request proof unavailable");
  } else if (
    task.codeTarget?.branch !== terminal.headBranch ||
    task.codeTarget.baseBranch !== proof.baseBranch ||
    (await linkedRequestNumber(db, task, {
      accountId: pin.accountId,
      provider: owner.provider,
      repoUrl: pin.repository.repoUrl,
      forgeRepoId: owner.repositoryId,
    })) !== terminal.number
  )
    throw new PinnedArchivePendingError("Admitted request proof unavailable");
}

/** Candidate coordinates only. The locked repair writes a real designation after lineage proof. */
async function archiveRepairCandidate(
  db: AppDb | Tx,
  receipt: Receipt,
  archive: PinnedArchiveSettlement,
) {
  const proof = archive.pin.request;
  if (!proof || !receipt.taskId) return;
  const terminal = parseProviderEventPayload(receipt.eventKind, receipt.eventPayload);
  const query = db
    .select({ effect: taskEffects, agent: agents })
    .from(taskResults)
    .innerJoin(resultAttempts, eq(resultAttempts.id, taskResults.currentAttemptId))
    .innerJoin(agents, eq(agents.id, resultAttempts.coordinatorAgentId))
    .innerJoin(
      taskEffects,
      and(
        eq(taskEffects.taskId, taskResults.taskId),
        eq(taskEffects.target, resultAttempts.id),
        eq(taskEffects.effectKind, "result_publish"),
      ),
    )
    .where(
      and(
        eq(taskResults.taskId, receipt.taskId),
        eq(taskResults.cycle, archive.cycle),
        eq(taskResults.state, "open"),
      ),
    );
  const [row, duplicate] = "$client" in db ? await query : await query.for("share");
  if (!row || duplicate) return;
  const p = EFFECT_INTENT_SPECS.result_publish.payloadSchema.safeParse(row.effect.payload).data;
  if (
    !p ||
    p.baseBranch !== proof.baseBranch ||
    !sameRepositoryUrl(p.repoUrl, archive.pin.repository.repoUrl, p.provider) ||
    row.agent.taskId !== receipt.taskId ||
    row.agent.executionGeneration !== p.executionGeneration ||
    row.agent.turnIncarnationId !== p.spawnIncarnationId ||
    row.agent.executionRepo?.kind !== "git" ||
    row.agent.executionRepo.verifiedOwner?.repositoryId !==
      archive.pin.repository.verifiedOwner.repositoryId
  )
    return;
  const source: Publication = {
    id: "intent:" + row.effect.id,
    projectId: p.projectId,
    taskId: p.taskId,
    resultId: p.resultId,
    attemptId: p.attemptId,
    primaryItemId: p.primaryItemId,
    provider: p.provider,
    providerPullRequestId: terminal.providerPullRequestId,
    providerPullRequestNumber: terminal.number,
    providerPullRequestUrl: proof.url,
    baseBranch: proof.baseBranch,
    headBranch: terminal.headBranch,
    submittedHeadSha: p.submittedHeadSha,
    publicationCommandId: p.publicationCommandId,
    createdAt: row.effect.createdAt,
  };
  if (!matchesPinnedArchivePublication(source, archive.pin)) return;
  const intent = await loadCurrentPublicationIntent(db, receipt, source, !("$client" in db), true);
  if (intent.kind === "live")
    throw new PinnedArchivePendingError("Current publisher still owns the request");
  if (
    intent.kind !== "recoverable" ||
    intent.attempt.validationStanding === "failed" ||
    intent.attempt.validationStanding === "running" ||
    intent.item.snapshotSourceTaskId !== receipt.taskId
  )
    return;
  return {
    kind: "recover" as const,
    sourcePublication: source,
    attemptId: p.attemptId,
    primaryItemId: p.primaryItemId,
    effectId: intent.effect.id,
  };
}

async function provenCandidate(
  db: AppDb | Tx,
  receipt: Receipt,
  archive: PinnedArchiveSettlement,
  candidate: Publication,
) {
  const terminal = parseProviderEventPayload(receipt.eventKind, receipt.eventPayload);
  if (terminal.terminalHeadSha.toLowerCase() === candidate.submittedHeadSha.toLowerCase())
    return true;
  if ("$client" in db && archive.parent) {
    const verdict = await readOrArmRepositoryLineageProbe(db, archive.parent, receipt, candidate);
    if (verdict === "ancestor" || verdict === "not_ancestor") return verdict === "ancestor";
  } else {
    const origin = repositoryLineageProbeOrigin(
      receipt.id,
      candidate.submittedHeadSha,
      terminal.terminalHeadSha,
    );
    const [probe] = await db
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, candidate.taskId),
          eq(taskEffects.effectKind, "repository_lineage_probe"),
          eq(taskEffects.originKey, origin),
          eq(taskEffects.state, "succeeded"),
        ),
      )
      .for("share");
    if (probe?.result && "verdict" in probe.result) return probe.result.verdict === "ancestor";
  }
  throw new PinnedArchivePendingError("Pinned request ancestry is pending");
}

export async function assertProbeCandidate(
  tx: Tx,
  parent: typeof taskEffects.$inferSelect,
  receipt: Receipt,
  attemptId: string,
  sha: string,
) {
  const p = EFFECT_INTENT_SPECS.provider_merge_reconcile.payloadSchema.parse(parent.payload);
  if (
    p.mode !== "receipt" ||
    p.receiptId !== receipt.id ||
    !p.pinnedArchive ||
    parent.taskId !== receipt.taskId ||
    receipt.resolution !== "pending" ||
    parent.effectKind !== "provider_merge_reconcile" ||
    !["leased", "pending"].includes(parent.state)
  )
    throw new PinnedArchivePendingError("Reconciliation owner changed");
  await checkArchiveRequest(tx, receipt, p.pinnedArchive);
  const repair = await archiveRepairCandidate(tx, receipt, {
    pin: p.pinnedArchive,
    cycle: parent.originCycle,
  });
  const pinned = p.pinnedArchive;
  const candidates = await candidatePublications(tx, receipt);
  if (
    !(repair?.attemptId === attemptId && repair.sourcePublication.submittedHeadSha === sha) &&
    !candidates.some(
      (c) =>
        c.taskId === receipt.taskId &&
        c.attemptId === attemptId &&
        c.submittedHeadSha === sha &&
        c.providerPullRequestNumber === receipt.providerSubjectNumber &&
        matchesPinnedArchivePublication(c, pinned),
    )
  )
    throw new PinnedArchivePendingError("Lineage candidate changed");
  return p.pinnedArchive;
}

/** A derived binding may reuse only the exact, immutable merged observation. */
export async function originalPollPin(db: AppDb, receipt: Receipt) {
  if (!receipt.taskId || !receipt.ingressLifecycleEventId) return;
  const [effect, duplicate] = await db
    .select({ payload: taskEffects.payload })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, receipt.taskId),
        eq(taskEffects.effectKind, "provider_merge_reconcile"),
        eq(taskEffects.target, receipt.id),
        eq(taskEffects.originKey, lifecycleEffectOriginKey(receipt.ingressLifecycleEventId)),
      ),
    )
    .limit(2);
  const payload = EFFECT_INTENT_SPECS.provider_merge_reconcile.payloadSchema.safeParse(
    effect?.payload,
  ).data;
  if (duplicate || payload?.mode !== "receipt" || payload.receiptId !== receipt.id) return;
  const pin = payload.pinnedArchive;
  if (pin?.poll?.artifactId && pin.request && pin.poll.deliveryId === receipt.deliveryId)
    return pin;
  return undefined;
}

/** In the settlement transaction the entity boundary already holds the task row. */
async function readPinnedMemberArchiveTarget(
  db: AppDb | Tx,
  taskId: string,
  projectId: string,
  accountId: string,
) {
  const remote = projectGitRemotes;
  const query = db
    .select({ task: tasks, remote })
    .from(tasks)
    .innerJoin(remote, and(eq(remote.id, tasks.remoteId), eq(remote.projectId, tasks.projectId)))
    .where(
      and(
        eq(tasks.id, taskId),
        eq(tasks.projectId, projectId),
        eq(remote.accountId, accountId),
        eq(remote.state, "attached"),
      ),
    );
  const [target] = "$client" in db ? await query : await query.for("share", { of: remote });
  return target;
}

/** Select the current missing designation before considering older attempts. */
async function selectPinnedArchivePublication(
  db: AppDb | Tx,
  receipt: Receipt,
  archive: PinnedArchiveSettlement,
  lockedMember?: typeof resultMemberMergeCommands.$inferSelect,
): Promise<Publication | null> {
  const { pin } = archive;
  const taskId = receipt.taskId;
  const owner = pin.repository.verifiedOwner;
  const terminal = parseProviderEventPayload(receipt.eventKind, receipt.eventPayload);
  if (
    !taskId ||
    (receipt.eventKind !== "pull_request_merged" && !pin.poll) ||
    (pin.poll
      ? receipt.deliveryId !==
        (archive.repairAttemptId
          ? repairDeliveryId(taskId, archive.repairAttemptId)
          : pin.poll.deliveryId)
      : pin.memberCommandId
        ? receipt.deliveryId !== "provider-status:" + pin.memberCommandId
        : !receipt.deliveryId.startsWith(`provider-status:archive:${taskId}:`)) ||
    receipt.provider !== owner.provider ||
    receipt.providerSubjectId !== terminal.providerPullRequestId ||
    receipt.providerSubjectNumber !== terminal.number
  )
    throw new PinnedArchivePendingError("Pinned Archive receipt evidence changed");
  const target = pin.memberCommandId
    ? await readPinnedMemberArchiveTarget(db, taskId, receipt.projectId, pin.accountId)
    : undefined;
  const remote = pin.memberCommandId
    ? target?.remote
    : await readTaskPinnedRepository(
        db,
        { accountId: pin.accountId, projectId: receipt.projectId, taskId },
        "$client" in db ? {} : { lock: "share" },
      );
  if (
    remote?.id !== pin.remoteId ||
    remote.origin !== owner.forgeOrigin ||
    remote.forgeRepoId !== owner.repositoryId ||
    remote.repositoryConflictRevision !== null ||
    !matchesRepositoryRoute(remote, {
      gitProvider: owner.provider,
      repoUrl: pin.repository.repoUrl,
    })
  )
    throw new PinnedArchivePendingError("Pinned Archive repository evidence changed");
  await checkArchiveRequest(db, receipt, pin);
  if (pin.poll && receipt.eventKind === "pull_request_closed") return null;
  const discovered =
    "$client" in db && pin.memberCommandId && !pin.poll
      ? await memberArchiveCandidates(db, receipt, terminal, owner.provider, pin.memberCommandId)
      : undefined;
  const candidates = (
    discovered?.publications ?? (await candidatePublications(db, receipt))
  ).filter((row) => row.taskId === taskId);
  const matching = candidates.filter(
    (row) =>
      row.providerPullRequestNumber === terminal.number &&
      (!pin.request ||
        (row.baseBranch === pin.request.baseBranch &&
          row.providerPullRequestUrl === pin.request.url)) &&
      matchesPinnedArchivePublication(row, pin),
  );
  if (!matching.length) {
    if (candidates.length)
      throw new PinnedArchivePendingError("Pinned Archive publication owner could not be verified");
  }
  if (pin.poll) {
    if (!pin.poll.designationId || archive.repairAttemptId) {
      // Artifact-only polls can recover the exact current publication, not
      // choose an older designation or infer ancestry from the branch.
      if (!pin.poll.artifactId || !pin.request)
        throw new PinnedArchivePendingError("Missing poll artifact");
      const repair = await archiveRepairCandidate(db, receipt, archive);
      if (
        repair &&
        repair.sourcePublication.submittedHeadSha === terminal.terminalHeadSha &&
        (!archive.repairAttemptId || repair.attemptId === archive.repairAttemptId)
      ) {
        archive.repair = repair;
        return repair.sourcePublication;
      }
      if (
        archive.repairAttemptId ||
        (await hasUnresolvedArchivePublication(db, receipt, archive, matching))
      )
        throw new PinnedArchivePendingError("Polled publication is not settled");
      return null;
    }
    const exact = matching.find(
      (p) => p.id === pin.poll?.designationId && p.submittedHeadSha === terminal.terminalHeadSha,
    );
    if (!exact) throw new PinnedArchivePendingError("Polled designation changed");
    return exact;
  }
  if (pin.memberCommandId) {
    const [command] = discovered
      ? [discovered.command]
      : lockedMember?.id === pin.memberCommandId
        ? [lockedMember]
        : await db
            .select()
            .from(resultMemberMergeCommands)
            .where(eq(resultMemberMergeCommands.id, pin.memberCommandId));
    const publication = matching.find((row) => row.id === command?.resultPublicationId);
    if (
      !command ||
      command.taskId !== taskId ||
      command.cycle !== archive.cycle ||
      command.state !== "reconciling" ||
      publication?.attemptId !== command.attemptId ||
      publication.resultId !== command.resultId ||
      publication.submittedHeadSha !== terminal.terminalHeadSha ||
      command.submittedHeadSha !== publication.submittedHeadSha ||
      command.prNumber !== terminal.number ||
      command.branch !== publication.headBranch ||
      command.provider !== receipt.provider
    )
      throw new PinnedArchivePendingError("Member merge command changed");
    const task = target?.task;
    if (
      !task ||
      task.baseBranch !== publication.baseBranch ||
      (task.codeTarget &&
        (await linkedRequestNumber(db, task, {
          accountId: pin.accountId,
          provider: owner.provider,
          repoUrl: pin.repository.repoUrl,
          forgeRepoId: owner.repositoryId,
        })) !== terminal.number)
    )
      throw new PinnedArchivePendingError("Member merge target changed");
    return publication;
  }
  const repair = await archiveRepairCandidate(db, receipt, archive);
  if (repair) {
    if (await provenCandidate(db, receipt, archive, repair.sourcePublication)) {
      archive.repair = repair;
      return repair.sourcePublication;
    }
  } else if (await hasUnresolvedArchivePublication(db, receipt, archive, matching))
    throw new PinnedArchivePendingError("Pinned Archive is waiting for Result publication");
  if (!matching.length) return null;
  const exact = exactHeadCandidate(matching, terminal.terminalHeadSha);
  if (exact) return exact;
  if (!pin.request) {
    if (matching.length === 1 && matching[0]) return matching[0];
    throw new PinnedArchivePendingError("Missing request proof for pinned ancestry");
  }
  for (const candidate of matching)
    if (await provenCandidate(db, receipt, archive, candidate)) return candidate;
  return null;
}

async function assertPinnedArchiveSelection(
  tx: Tx,
  locked: Receipt,
  expected: Receipt,
  archive: PinnedArchiveSettlement,
  publicationId: string | null,
  lockedMember?: typeof resultMemberMergeCommands.$inferSelect,
) {
  if (
    locked.projectId !== expected.projectId ||
    locked.taskId !== expected.taskId ||
    locked.ingressLifecycleEventId !== expected.ingressLifecycleEventId ||
    locked.payloadHash !== expected.payloadHash
  )
    throw new PinnedArchivePendingError("Pinned Archive receipt evidence changed");
  const current: PinnedArchiveSettlement = {
    pin: archive.pin,
    cycle: archive.cycle,
    repairAttemptId: archive.repairAttemptId,
  };
  const selected = await selectPinnedArchivePublication(tx, locked, current, lockedMember);
  if (
    !isDeepStrictEqual(current.repair, archive.repair) ||
    (selected?.id ?? null) !== publicationId
  )
    throw new PinnedArchivePendingError("Pinned Archive publication evidence changed");
}

async function lockPinnedArchiveSettlementProject(
  tx: Tx,
  projectId: string,
  archive: PinnedArchiveSettlement,
) {
  const project = await lockProjectRow(tx, projectId, "share");
  if (project?.accountId !== archive.pin.accountId)
    throw new PinnedArchivePendingError("Pinned Archive project owner changed");
}

export async function loadCurrentPublicationIntent(
  db: AppDb | Tx,
  receipt: Receipt,
  sourcePublication: Publication,
  lock = false,
  pinnedLineage = false,
  projectEvidence = false,
): Promise<CurrentPublicationIntent> {
  if (receipt.eventKind !== "pull_request_merged" || !receipt.taskId) return { kind: "none" };
  const terminal = parseProviderEventPayload(receipt.eventKind, receipt.eventPayload);
  const project = projectEvidence && !lock;
  const designationQuery = (
    attempt: string | typeof resultAttempts.id,
    item: string | typeof resultItems.id,
  ) =>
    db
      .select({ id: resultAttemptPublications.id })
      .from(resultAttemptPublications)
      .where(
        and(
          eq(resultAttemptPublications.attemptId, attempt),
          eq(resultAttemptPublications.primaryItemId, item),
        ),
      )
      .limit(1);
  const query = db
    .select({
      result: taskResults,
      attempt: resultAttempts,
      item: resultItems,
      effect: taskEffects,
      state: taskStates,
      origin: project ? { payload: events.payload, createdAt: events.createdAt } : sql<null>`NULL`,
      hasDesignation: project
        ? sql<boolean>`${exists(designationQuery(resultAttempts.id, resultItems.id))}`
        : sql<null>`NULL`,
    })
    .from(taskResults)
    .innerJoin(resultAttempts, eq(resultAttempts.id, taskResults.currentAttemptId))
    .innerJoin(
      resultItems,
      and(
        eq(resultItems.attemptId, resultAttempts.id),
        eq(resultItems.role, "primary"),
        eq(resultItems.registeredType, "repository_snapshot"),
      ),
    )
    .innerJoin(
      taskEffects,
      and(
        eq(taskEffects.taskId, resultAttempts.taskId),
        eq(taskEffects.effectKind, "result_publish"),
        eq(taskEffects.target, resultAttempts.id),
      ),
    )
    .innerJoin(taskStates, eq(taskStates.taskId, resultAttempts.taskId))
    .$dynamic();
  if (project) {
    query.leftJoin(
      events,
      and(
        sql`${events.id} = CASE WHEN left(${taskEffects.originKey}, 10) = 'lifecycle:'
          THEN substring(${taskEffects.originKey} from 11) END`,
        eq(events.taskId, receipt.taskId),
        eq(events.eventType, "ResultPublicationRequested"),
      ),
    );
  }
  const candidates = query
    .where(
      and(
        eq(taskResults.id, sourcePublication.resultId),
        eq(taskResults.taskId, receipt.taskId),
        eq(taskResults.projectId, receipt.projectId),
      ),
    )
    .limit(2);
  const rows = lock ? await candidates.for("update") : await candidates;
  if (rows.length !== 1) return { kind: "none" };
  const row = rows[0];
  if (!row) return { kind: "none" };
  const parsed = EFFECT_INTENT_SPECS.result_publish.payloadSchema.safeParse(row.effect.payload);
  if (!parsed.success) return { kind: "none" };
  const payload = parsed.data;
  const originId = lifecycleOriginId(row.effect);
  if (!originId) return { kind: "none" };
  const originQuery = db
    .select({ payload: events.payload, createdAt: events.createdAt })
    .from(events)
    .where(
      and(
        eq(events.id, originId),
        eq(events.taskId, receipt.taskId),
        eq(events.eventType, "ResultPublicationRequested"),
      ),
    )
    .limit(1);
  const origin = project
    ? row.origin
    : (lock ? await originQuery.for("update") : await originQuery)[0];
  const parsedOrigin = taskLifecycleEventPayloadSchema.safeParse(origin?.payload);
  const designation = project
    ? row.hasDesignation
    : (await designationQuery(row.attempt.id, row.item.id))[0];
  const occurredAt = new Date(terminal.occurredAt);
  if (
    designation ||
    !parsedOrigin.success ||
    parsedOrigin.data.type !== "ResultPublicationRequested" ||
    parsedOrigin.data.resultId !== row.result.id ||
    parsedOrigin.data.attemptId !== row.attempt.id ||
    parsedOrigin.data.itemId !== row.item.id ||
    row.result.state !== "open" ||
    row.result.currentAttemptId !== row.attempt.id ||
    row.attempt.state !== "submitted" ||
    row.attempt.resultId !== sourcePublication.resultId ||
    row.attempt.taskId !== sourcePublication.taskId ||
    row.attempt.projectId !== sourcePublication.projectId ||
    row.attempt.coordinatorAgentId !== payload.coordinatorAgentId ||
    row.attempt.cycle !== row.effect.originCycle ||
    row.attempt.cycle !== row.state.cycle ||
    row.item.snapshotProvider !== receipt.provider ||
    row.item.snapshotProvider !== payload.provider ||
    row.item.snapshotBranch !== terminal.headBranch ||
    row.item.snapshotBranch !== payload.headBranch ||
    !row.item.snapshotHeadSha ||
    (!pinnedLineage &&
      row.item.snapshotHeadSha.toLowerCase() !== terminal.terminalHeadSha.toLowerCase()) ||
    row.item.snapshotHeadSha.toLowerCase() !== payload.submittedHeadSha.toLowerCase() ||
    row.effect.taskId !== payload.taskId ||
    row.effect.target !== payload.attemptId ||
    payload.projectId !== receipt.projectId ||
    payload.taskId !== receipt.taskId ||
    payload.resultId !== row.result.id ||
    payload.attemptId !== row.attempt.id ||
    payload.primaryItemId !== row.item.id ||
    payload.provider !== sourcePublication.provider ||
    payload.baseBranch !== sourcePublication.baseBranch ||
    sourcePublication.taskId !== receipt.taskId ||
    sourcePublication.provider !== receipt.provider ||
    sourcePublication.providerPullRequestId !== terminal.providerPullRequestId ||
    sourcePublication.providerPullRequestNumber !== terminal.number ||
    sourcePublication.headBranch !== terminal.headBranch ||
    row.attempt.submittedAt > occurredAt ||
    !origin ||
    origin.createdAt > occurredAt ||
    row.effect.createdAt > occurredAt
  ) {
    return { kind: "none" };
  }
  if (["pending", "leased", "ambiguous"].includes(row.effect.state)) {
    return { kind: "live", effectId: row.effect.id };
  }
  if (
    row.effect.state !== "dead" ||
    !(
      (row.effect.resultPublishCallAttempts ?? 0) > 0 ||
      (row.effect.resultPublishStage &&
        RECOVERABLE_PUBLICATION_STAGES.has(row.effect.resultPublishStage))
    )
  ) {
    return { kind: "none" };
  }
  return { kind: "recoverable", effect: row.effect, payload, attempt: row.attempt, item: row.item };
}

async function selectPublication(
  db: AppDb,
  effect: TaskEffectRow,
  receipt: Receipt,
  requiredRecoveryAttemptId?: string,
): Promise<
  PublicationSelection | null | "lost_lease" | "awaiting_publication" | "awaiting_lineage"
> {
  const candidates = await candidatePublications(db, receipt);
  const [newest] = candidates;
  if (!newest) return null;
  const payload = parseProviderEventPayload(receipt.eventKind, receipt.eventPayload);
  if (receipt.eventKind === "pull_request_merged") {
    for (const sourcePublication of candidates) {
      const intent = await loadCurrentPublicationIntent(db, receipt, sourcePublication);
      if (intent.kind === "live") return "awaiting_publication";
      if (
        intent.kind === "recoverable" &&
        (requiredRecoveryAttemptId === undefined || intent.attempt.id === requiredRecoveryAttemptId)
      ) {
        return {
          kind: "recover",
          sourcePublication,
          attemptId: intent.attempt.id,
          primaryItemId: intent.item.id,
          effectId: intent.effect.id,
        };
      }
    }
  }
  if (requiredRecoveryAttemptId !== undefined) return null;
  const exact = exactHeadCandidate(candidates, payload.terminalHeadSha);
  if (exact) return { kind: "existing", publication: exact };
  // A lone candidate makes the ancestry verdict irrelevant: an affirmative one
  // selects this row and a negative one falls through to it anyway. The runtime
  // is not asked for evidence that cannot change the answer.
  if (candidates.length === 1) return { kind: "existing", publication: newest };
  if (!(await renew(db, effect))) return "lost_lease";
  for (const candidate of candidates) {
    const verdict = await readOrArmRepositoryLineageProbe(db, effect, receipt, candidate);
    if (verdict === "lost_lease") return "lost_lease";
    if (verdict === "unknown") return "awaiting_lineage";
    if (verdict === "ancestor") return { kind: "existing", publication: candidate };
    if (!(await renew(db, effect))) return "lost_lease";
  }
  return { kind: "existing", publication: newest };
}

/** Every successful reconciliation leaves a live publisher or exact repair owner. */
async function assertMergedGoalDocumentsRecoverable(tx: Tx, taskId: string): Promise<void> {
  const [state] = await tx
    .select({ cycle: taskStates.cycle })
    .from(tasks)
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(
      and(
        eq(tasks.id, taskId),
        eq(tasks.kind, "goal"),
        eq(taskStates.phase, "closed"),
        eq(taskStates.outcome, "success"),
      ),
    )
    .limit(1);
  if (!state) return;
  const heads = await tx
    .select()
    .from(goalDocumentHeads)
    .where(and(eq(goalDocumentHeads.goalTaskId, taskId), eq(goalDocumentHeads.state, "pending")));
  if (!heads.length) return;
  const applications = await tx
    .select({ payload: taskEffects.payload })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, taskId),
        eq(taskEffects.originCycle, state.cycle),
        eq(taskEffects.effectKind, "result_document_apply"),
        inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
      ),
    );
  for (const application of applications) {
    const parsed = EFFECT_INTENT_SPECS.result_document_apply.payloadSchema.safeParse(
      application.payload,
    );
    if (!parsed.success || parsed.data.taskId !== taskId) continue;
    const payload = parsed.data;
    if (
      !heads.every((head) =>
        payload.goalDocumentManifest?.some(
          (entry) =>
            entry.goalTaskId === taskId &&
            entry.headId === head.id &&
            entry.documentId === head.documentId &&
            entry.proposalId === head.proposalId &&
            entry.generation === head.generation,
        ),
      )
    )
      continue;
    const [owner] = await tx
      .select({
        state: resultAttempts.state,
        resultState: taskResults.state,
        currentAttemptId: taskResults.currentAttemptId,
      })
      .from(resultAttempts)
      .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
      .where(
        and(
          eq(resultAttempts.id, payload.attemptId),
          eq(resultAttempts.resultId, payload.resultId),
          eq(resultAttempts.taskId, taskId),
          eq(resultAttempts.cycle, state.cycle),
        ),
      )
      .limit(1);
    if (!owner) continue;
    if (
      owner.state === "submitted" &&
      owner.resultState === "open" &&
      owner.currentAttemptId === payload.attemptId
    )
      return;
    const repair = await loadRecordedResultDocumentRepair(tx, {
      taskId,
      attemptId: payload.attemptId,
    });
    if (
      payload.repositoryMerge &&
      repair?.payload.goalDocumentResubmission &&
      repair.payload.resultId === payload.resultId &&
      repair.payload.mergeCommitSha === payload.repositoryMerge.mergeCommitSha
    )
      return;
  }
  throw new Error("merged goal documents require a covering publication or repair continuation");
}

async function settleWithoutReview(
  db: AppDb,
  effect: TaskEffectRow,
  receipt: Receipt,
  resolution: "unmatched" | null,
  archive?: PinnedArchiveSettlement,
): Promise<{ outcome: "settled" | "lost_lease" }> {
  if (!effect.leaseToken) return { outcome: "lost_lease" };
  const leaseToken = effect.leaseToken;
  const settled = await commitOptionalTaskCardMutation<{ outcome: "settled" | "lost_lease" }>(
    db,
    {
      taskId: effect.taskId,
      projectId: receipt.projectId,
      writerKind: "provider",
      beforeTaskLock: archive
        ? (tx) => lockPinnedArchiveSettlementProject(tx, receipt.projectId, archive)
        : undefined,
      // An unmatched merge cancels the Result of the cycle it closed.
      entitySources: ["result_attempts", "task_results", "task_effects", "provider_event_receipts"],
      signals: [{ tag: "taskChanged" }, { tag: "taskListChanged" }],
      slices: ["results"],
    },
    async (tx) => {
      const [locked] = await tx
        .select(providerMergeReceiptSelection())
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.id, receipt.id))
        .for("update")
        .limit(1);
      const lease = await lockActiveEffectLeaseForCommit(tx, { id: effect.id, leaseToken });
      if (!locked || locked.taskId !== effect.taskId || lease.outcome === "lost_lease") {
        return { changed: false, value: { outcome: "lost_lease" as const } };
      }
      let changed = false;
      if (resolution && locked.resolution === "pending") {
        if (archive) await assertPinnedArchiveSelection(tx, locked, receipt, archive, null);
        await tx
          .update(providerEventReceipts)
          .set({ resolution, resolvedAt: new Date() })
          .where(eq(providerEventReceipts.id, locked.id));
        changed = await cancelUnacceptedMergedResult(tx, locked);
      }
      await assertMergedGoalDocumentsRecoverable(tx, effect.taskId);
      const completed = await completeEffect(tx, { id: effect.id, leaseToken });
      return {
        changed,
        value: { outcome: completed.outcome === "applied" ? "settled" : "lost_lease" } as const,
      };
    },
  );
  return settled.value;
}

/**
 * Whether anything after this receipt's lifecycle fact already decided the
 * attempt. A later receipt counts only when it armed a reconcile: an `ignored`
 * one landed on a task that was already closed — a provider redelivering the
 * same merge — and decides nothing. Its resolution commits with its lifecycle
 * fact, so every receipt this chain can reach is already settled either way.
 */
async function hasLaterResultDecision(
  tx: Parameters<Parameters<AppDb["transaction"]>[0]>[0],
  receipt: Receipt,
  attemptId: string,
): Promise<boolean> {
  const rows = await tx.execute(sql`
    WITH RECURSIVE later_events AS (
      SELECT id FROM events
      WHERE previous_lifecycle_event_id = ${receipt.ingressLifecycleEventId}
        AND lifecycle_task_id = ${receipt.taskId}
      UNION ALL
      SELECT e.id FROM events e
      JOIN later_events p ON e.previous_lifecycle_event_id = p.id
      WHERE e.lifecycle_task_id = ${receipt.taskId}
    )
    SELECT 1
    FROM later_events le
    JOIN events e ON e.id = le.id
    LEFT JOIN result_reviews rr
      ON rr.action_event_id = le.id
      AND rr.attempt_id = ${attemptId}
      AND rr.state = 'committed'
    LEFT JOIN provider_event_receipts per
      ON per.ingress_lifecycle_event_id = le.id
      AND per.task_id = ${receipt.taskId}
      AND per.provider = ${receipt.provider}
      AND per.provider_subject_id = ${receipt.providerSubjectId}
      AND per.resolution <> 'ignored'
    WHERE rr.id IS NOT NULL
       OR per.id IS NOT NULL
       OR (
         e.payload->>'type' IN (
           'ResultAccepted',
           'ResultRejected',
           'ResultChangesRequested',
           'ResultInvalidated'
         )
         AND e.payload->>'attemptId' = ${attemptId}
       )
    LIMIT 1
  `);
  return rows.rows.length > 0;
}

/**
 * The cycle a merge receipt's lifecycle fact closed, or null when that fact is
 * not a `pr_merged` completion.
 */
async function mergedCycleForReceipt(tx: Tx, receipt: Receipt): Promise<number | null> {
  if (receipt.eventKind !== "pull_request_merged" || !receipt.ingressLifecycleEventId) return null;
  const ingress = await readProviderMergeIngress(tx, receipt);
  return ingress?.kind === "terminal" ? ingress.cycle : null;
}

/**
 * Cancel the open Result of the cycle this merge closed, when the merge did
 * not accept it. A live document application or a dispatched member merge on
 * its current attempt still owns it and settles it; a later reopen cancels
 * whatever they leave. A Result of a later cycle is never touched.
 */
/**
 * The merge matched an older publication while the newer current attempt has a
 * recoverable publication intent for the merged PR and head.
 * `runProviderMergeBindingRepair` rebinds the merge to that attempt from the
 * same proof, so the Result stays open for it.
 */
async function isStaleBindingRepairCandidate(
  tx: Tx,
  receipt: Receipt,
  currentAttemptId: string,
  matchedPublication: Publication,
): Promise<boolean> {
  if (currentAttemptId === matchedPublication.attemptId) return false;
  const intent = await loadCurrentPublicationIntent(tx, receipt, matchedPublication);
  return intent.kind === "recoverable" && intent.attempt.id === currentAttemptId;
}

/**
 * Cancel the merged cycle's open Result that this merge did not accept.
 * `matchedPublication` is the publication the receipt matched, when it matched one.
 */
async function cancelUnacceptedMergedResult(
  tx: Tx,
  receipt: Receipt,
  matchedPublication?: Publication,
): Promise<boolean> {
  if (!receipt.taskId) return false;
  const cycle = await mergedCycleForReceipt(tx, receipt);
  if (cycle === null) return false;
  const [open] = await tx
    .select({ currentAttemptId: taskResults.currentAttemptId })
    .from(taskResults)
    .where(
      and(
        eq(taskResults.taskId, receipt.taskId),
        eq(taskResults.cycle, cycle),
        eq(taskResults.state, "open"),
      ),
    )
    .for("update")
    .limit(1);
  if (!open) return false;
  if (
    open.currentAttemptId &&
    ((await hasActiveDocumentOrMergeSettlement(tx, open.currentAttemptId)) ||
      (matchedPublication !== undefined &&
        (await isStaleBindingRepairCandidate(
          tx,
          receipt,
          open.currentAttemptId,
          matchedPublication,
        ))))
  ) {
    return false;
  }
  return cancelOpenResultInTransaction(tx, { taskId: receipt.taskId, expectedCycle: cycle });
}

async function hasActiveDocumentOrMergeSettlement(tx: Tx, attemptId: string): Promise<boolean> {
  const [application] = await tx
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.effectKind, "result_document_apply"),
        eq(taskEffects.target, attemptId),
        inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
      ),
    )
    .limit(1);
  if (application) return true;
  const [merge] = await tx
    .select({ id: resultMemberMergeCommands.id })
    .from(resultMemberMergeCommands)
    .where(
      and(
        eq(resultMemberMergeCommands.attemptId, attemptId),
        inArray(resultMemberMergeCommands.state, ["pending", "reconciling"]),
        inArray(resultMemberMergeCommands.providerMutationState, ["dispatched", "ambiguous"]),
      ),
    )
    .limit(1);
  return merge !== undefined;
}

type MemberMergeCommand = typeof resultMemberMergeCommands.$inferSelect;

interface ProviderMergeAcceptance {
  guard: ExternalAcceptanceFindingGuard;
  /**
   * `accepted`: the attempt and Result are accepted. `application_armed`: the
   * Result carries a document proposal, and its `result_document_apply`
   * effect accepts it after the documents apply. `skipped`: a finding
   * decision, a later decision or a stale owner holds acceptance back.
   */
  outcome: "accepted" | "application_armed" | "skipped";
}

/**
 * Whether this merged receipt is the member merge command's own merge: the
 * command is open and bound to this publication and attempt, and the receipt's
 * terminal head equals both the publication's and the command's submitted
 * head. The binding alone is not enough, because `selectPublication` can bind
 * a receipt through ancestry or the newest-candidate fallback. An equal head
 * means the selector's exact step bound it, the same proof terminal ingress
 * used to cancel the attempt's running validation.
 */
function provesMemberAcceptance(input: {
  receipt: Receipt;
  publication: Publication;
  attemptId: string;
  memberMerge: MemberMergeCommand | undefined;
}): boolean {
  const { receipt, publication, memberMerge } = input;
  if (receipt.eventKind !== "pull_request_merged" || memberMerge === undefined) return false;
  const terminalHeadSha = parseProviderEventPayload(
    receipt.eventKind,
    receipt.eventPayload,
  ).terminalHeadSha.toLowerCase();
  return (
    (memberMerge.state === "pending" || memberMerge.state === "reconciling") &&
    memberMerge.resultPublicationId === publication.id &&
    memberMerge.attemptId === input.attemptId &&
    publication.attemptId === input.attemptId &&
    publication.submittedHeadSha.toLowerCase() === terminalHeadSha &&
    memberMerge.submittedHeadSha.toLowerCase() === terminalHeadSha
  );
}

function matchedRepositoryMergeSatisfaction(input: {
  receipt: Receipt;
  publication: Publication;
  review: { id: string; commandId: string; requestHash: string };
  memberMerge: MemberMergeCommand | undefined;
}): ResultRepositoryMergeSatisfaction {
  const { receipt, publication, memberMerge } = input;
  const payload = parseProviderEventPayload(receipt.eventKind, receipt.eventPayload);
  if (!payload.mergeCommitSha) {
    throw new Error("provider merge receipt has no merge commit SHA");
  }
  const documentPublication = memberMerge?.documentPublication ?? null;
  const repositoryMerge: ResultRepositoryMergeSatisfaction = {
    receiptId: receipt.id,
    publicationId: publication.id,
    reviewId: input.review.id,
    provider: publication.provider,
    providerPullRequestId: publication.providerPullRequestId,
    prNumber: publication.providerPullRequestNumber,
    headBranch: publication.headBranch,
    submittedHeadSha: publication.submittedHeadSha,
    terminalHeadSha: payload.terminalHeadSha,
    mergeCommitSha: payload.mergeCommitSha,
    reviewCommandId: input.review.commandId,
    reviewRequestHash: input.review.requestHash,
    ...(memberMerge
      ? {
          memberMerge: {
            commandRowId: memberMerge.id,
            actorUserId: memberMerge.actorUserId,
            commandId: memberMerge.commandId,
            requestHash: memberMerge.requestHash,
            ...(documentPublication ? { documentPublication } : {}),
          },
        }
      : {}),
  };
  return repositoryMerge;
}

/**
 * The one acceptance of a matched provider merge. `finalizeMatched` runs it
 * when it commits the `provider_merge` review, and
 * `settleMemberMergeFromProviderReview` runs it again for a member merge
 * command whose review was committed while acceptance was held back. The
 * caller holds the task row, the command, the receipt, the publication, the
 * attempt and the Result, in that order.
 */
async function acceptProviderMergeInTransaction(
  tx: Tx,
  input: {
    taskId: string;
    receipt: Receipt;
    publication: Publication;
    attempt: typeof resultAttempts.$inferSelect;
    resultOwner: typeof taskResults.$inferSelect;
    review: { id: string; commandId: string; requestHash: string };
    memberMerge: MemberMergeCommand | undefined;
    taskLocks?: TaskEntityMutationTaskLocks;
  },
): Promise<ProviderMergeAcceptance> {
  const { attempt, publication, receipt, resultOwner, memberMerge } = input;
  const ingress = await readProviderMergeIngress(tx, receipt);
  if (
    !ingress ||
    (ingress.kind === "checkpoint" &&
      (ingress.replay.state.cycle !== ingress.cycle || ingress.replay.state.phase === "closed")) ||
    attempt.cycle !== ingress.cycle ||
    resultOwner.cycle !== ingress.cycle
  )
    return {
      guard: { allowed: true, pendingDecisionRefs: [], blockingFindingRefs: [] },
      outcome: "skipped",
    };

  const memberAcceptanceProven = provesMemberAcceptance({
    receipt,
    publication,
    attemptId: attempt.id,
    memberMerge,
  });
  // A member's own merge is the member's accept: findings never hold it back,
  // and it settles them below. Any other merge keeps the finding guard.
  const guard: ExternalAcceptanceFindingGuard = memberAcceptanceProven
    ? { allowed: true, pendingDecisionRefs: [], blockingFindingRefs: [] }
    : await externalAcceptanceFindingGuard(tx, {
        taskId: input.taskId,
        attemptId: attempt.id,
      });
  const [goalDocumentHead] = await tx
    .select({ id: goalDocumentHeads.id })
    .from(goalDocumentHeads)
    .where(
      and(eq(goalDocumentHeads.goalTaskId, input.taskId), eq(goalDocumentHeads.state, "pending")),
    )
    .limit(1);
  if (
    !guard.allowed ||
    attempt.state !== "submitted" ||
    resultOwner.state !== "open" ||
    resultOwner.currentAttemptId !== attempt.id ||
    (await hasLaterResultDecision(tx, receipt, attempt.id))
  ) {
    if (goalDocumentHead) {
      await prepareProviderResultDocumentApplicationInTransaction(tx, {
        projectId: publication.projectId,
        taskId: input.taskId,
        resultId: resultOwner.id,
        attemptId: attempt.id,
        eventSource: "system",
        eventAgentId: null,
        repositoryMerge: matchedRepositoryMergeSatisfaction(input),
        goalDocumentResubmission: true,
      });
      return { guard, outcome: "application_armed" };
    }
    return { guard, outcome: "skipped" };
  }
  if (memberAcceptanceProven) {
    await settleFindingsOnOwnerAcceptance(tx, {
      taskId: input.taskId,
      attemptId: attempt.id,
      liveCarry: "keep_open",
    });
  }
  const [proposal] = await tx
    .select({ id: resultItems.id })
    .from(resultItems)
    .where(
      and(
        eq(resultItems.attemptId, attempt.id),
        eq(resultItems.role, "primary"),
        eq(resultItems.registeredType, "document_proposal"),
      ),
    )
    .limit(1);
  if (proposal || goalDocumentHead || (await hasUnsettledHeads(tx, input.taskId))) {
    const repositoryMerge = matchedRepositoryMergeSatisfaction(input);
    await prepareProviderResultDocumentApplicationInTransaction(
      tx,
      {
        projectId: publication.projectId,
        taskId: publication.taskId,
        resultId: publication.resultId,
        attemptId: publication.attemptId,
        eventSource: "system",
        eventAgentId: null,
        repositoryMerge,
      },
      input.taskLocks,
    );
    collectNotificationPublicationKeys(
      tx,
      await resolveNotificationSubjects(tx, [`merge-blocked:${receipt.id}`]),
    );
    return { guard, outcome: "application_armed" };
  }
  await settleProviderConversationCheckpoint(tx, {
    taskId: input.taskId,
    resultId: resultOwner.id,
    attemptId: attempt.id,
    reviewId: input.review.id,
    receipt,
  });
  await tx
    .update(resultAttempts)
    .set({ state: "accepted", updatedAt: new Date() })
    .where(and(eq(resultAttempts.id, attempt.id), eq(resultAttempts.state, "submitted")));
  await bumpResultCards(tx, attempt.id);
  await tx
    .update(taskResults)
    .set({
      state: "accepted",
      acceptanceCause: "provider_merge",
      acceptanceActorKind: null,
      acceptanceActorId: null,
      acceptedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(taskResults.id, resultOwner.id),
        eq(taskResults.currentAttemptId, attempt.id),
        eq(taskResults.state, "open"),
      ),
    );
  await resolveStaleMergeNotificationsForTask(tx, input.taskId);
  return { guard, outcome: "accepted" };
}

export type MemberMergeProviderReviewSettlement =
  | "committed"
  | "application_pending"
  | "unresolved";

/**
 * A live document application still settles the member merge command of this
 * attempt: the attempt is the open Result's current submitted one, or the
 * application is the attempt's goal-document resubmission. Its finalization
 * commits the command; any other application cannot.
 */
export async function documentApplicationHoldsMemberMerge(
  tx: Tx,
  input: {
    command: Pick<typeof resultMemberMergeCommands.$inferSelect, "taskId" | "attemptId">;
    attempt: Pick<typeof resultAttempts.$inferSelect, "id" | "state">;
    resultOwner: Pick<typeof taskResults.$inferSelect, "state" | "currentAttemptId">;
  },
): Promise<boolean> {
  const { command, attempt, resultOwner } = input;
  const [application] = await tx
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, command.taskId),
        eq(taskEffects.effectKind, "result_document_apply"),
        eq(taskEffects.target, command.attemptId),
        inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
      ),
    )
    .limit(1);
  if (!application) return false;
  if (
    attempt.state === "submitted" &&
    resultOwner.state === "open" &&
    resultOwner.currentAttemptId === attempt.id
  )
    return true;
  const repair = await loadRecordedResultDocumentRepair(tx, {
    taskId: command.taskId,
    attemptId: command.attemptId,
  });
  return repair?.payload.goalDocumentResubmission === true;
}

/**
 * Settle a member merge command from the committed `provider_merge` review of
 * its publication. The command commits only once the Result is accepted or
 * decided otherwise. When the review was committed while a finding held
 * acceptance back, this runs the same acceptance `finalizeMatched` would
 * have run: it arms the document application, whose finalization commits the
 * command, or accepts and commits here. While acceptance is still held back
 * the command stays `reconciling` for the next retry.
 *
 * Lock order: the task row (mutation boundary), the command, then the
 * receipt, publication, attempt and Result, as `finalizeMatched` takes them.
 */
export async function settleMemberMergeFromProviderReview(
  db: AppDb,
  input: {
    command: Pick<MemberMergeCommand, "id" | "taskId" | "projectId">;
    reviewId: string;
    /** Status-read values for a review that stored no head or merge SHA. */
    fallback: { acceptedHeadSha: string; mergeSha: string };
  },
): Promise<MemberMergeProviderReviewSettlement> {
  const owner = input.command;
  const settled = await commitOptionalTaskCardMutation<MemberMergeProviderReviewSettlement>(
    db,
    {
      taskId: owner.taskId,
      projectId: owner.projectId,
      writerKind: "provider",
      entitySources: ["result_reviews", "result_attempts", "task_results", "task_effects"],
      signals: [{ tag: "taskChanged" }, { tag: "taskListChanged" }],
      slices: ["results"],
    },
    async (tx) => {
      const [command] = await tx
        .select()
        .from(resultMemberMergeCommands)
        .where(eq(resultMemberMergeCommands.id, owner.id))
        .for("update")
        .limit(1);
      if (!command || command.taskId !== owner.taskId || command.projectId !== owner.projectId)
        throw new McpToolError("Result merge command is missing");
      if (command.state === "committed") {
        await assertMergedGoalDocumentsRecoverable(tx, command.taskId);
        return { changed: false, value: "committed" as const };
      }
      if (command.state !== "pending" && command.state !== "reconciling") {
        return { changed: false, value: "unresolved" as const };
      }
      const [review] = await tx
        .select()
        .from(resultReviews)
        .where(
          and(
            eq(resultReviews.id, input.reviewId),
            eq(resultReviews.attemptId, command.attemptId),
            eq(resultReviews.resultPublicationId, command.resultPublicationId ?? ""),
            eq(resultReviews.decision, "provider_merge"),
            eq(resultReviews.state, "committed"),
          ),
        )
        .limit(1);
      if (!review?.providerEventReceiptId) {
        throw new McpToolError("provider merge review is unavailable for the member merge command");
      }
      const [receipt] = await tx
        .select(providerMergeReceiptSelection())
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.id, review.providerEventReceiptId))
        .for("update")
        .limit(1);
      const [publication] = await tx
        .select()
        .from(resultAttemptPublications)
        .where(eq(resultAttemptPublications.id, command.resultPublicationId ?? ""))
        .for("update")
        .limit(1);
      const [attempt] = await tx
        .select()
        .from(resultAttempts)
        .where(eq(resultAttempts.id, command.attemptId))
        .for("update")
        .limit(1);
      const [resultOwner] = await tx
        .select()
        .from(taskResults)
        .where(eq(taskResults.id, command.resultId))
        .for("update")
        .limit(1);
      if (
        !receipt ||
        !publication ||
        !attempt ||
        !resultOwner ||
        receipt.taskId !== command.taskId ||
        receipt.resolution !== "matched" ||
        receipt.resultPublicationId !== publication.id ||
        publication.attemptId !== attempt.id ||
        attempt.resultId !== resultOwner.id
      ) {
        throw new McpToolError("provider merge review conflicts with the member merge command");
      }
      if (await documentApplicationHoldsMemberMerge(tx, { command, attempt, resultOwner })) {
        await assertMergedGoalDocumentsRecoverable(tx, command.taskId);
        return { changed: false, value: "application_pending" as const };
      }
      let accepted = false;
      const [pendingGoalHead] = await tx
        .select({ id: goalDocumentHeads.id })
        .from(goalDocumentHeads)
        .where(
          and(
            eq(goalDocumentHeads.goalTaskId, command.taskId),
            eq(goalDocumentHeads.state, "pending"),
          ),
        )
        .limit(1);
      if (attempt.state === "submitted" || pendingGoalHead) {
        // The review hash carries the command's publish choice, so the
        // document application's satisfaction check needs them equal.
        if (
          !sameResultDocumentPublication(review.documentPublication, command.documentPublication)
        ) {
          throw new McpToolError("member merge command conflicts with the provider merge review");
        }
        const acceptance = await acceptProviderMergeInTransaction(tx, {
          taskId: command.taskId,
          receipt,
          publication,
          attempt,
          resultOwner,
          review: { id: review.id, commandId: review.commandId, requestHash: review.requestHash },
          memberMerge: command,
        });
        if (acceptance.outcome === "skipped")
          return { changed: false, value: "unresolved" as const };
        if (acceptance.outcome === "application_armed") {
          return { changed: true, value: "application_pending" as const };
        }
        accepted = true;
      }
      await tx
        .update(resultMemberMergeCommands)
        .set({
          state: "committed",
          reviewId: review.id,
          acceptedHeadSha: review.acceptedHeadSha ?? input.fallback.acceptedHeadSha,
          mergeSha: review.goalMergeSha ?? input.fallback.mergeSha,
          committedAt: new Date(),
          lastErrorCode: null,
          lastErrorAt: null,
          ...RELEASED_CLAIM,
        })
        .where(eq(resultMemberMergeCommands.id, command.id));
      await appendUserResultDecision(tx, command.taskId, {
        userId: command.actorUserId,
        commandId: command.commandId,
        resultId: command.resultId,
        attemptId: command.attemptId,
        decision: "merged",
      });
      await assertMergedGoalDocumentsRecoverable(tx, command.taskId);
      return { changed: accepted, value: "committed" as const };
    },
  );
  return settled.value;
}

async function finalizeMatched(
  db: AppDb,
  effect: TaskEffectRow,
  receipt: Receipt,
  selection: PublicationSelection,
  archive?: PinnedArchiveSettlement,
): Promise<{
  outcome: "settled" | "lost_lease";
  changed?: boolean;
  acceptanceBlocked?: ExternalAcceptanceFindingGuard;
}> {
  if (!effect.leaseToken || !receipt.taskId || !receipt.ingressLifecycleEventId) {
    return { outcome: "lost_lease" };
  }
  const selectedPublication =
    selection.kind === "existing" ? selection.publication : selection.sourcePublication;
  const payload = parseProviderEventPayload(receipt.eventKind, receipt.eventPayload);
  const result = await commitOptionalTaskCardMutation<{
    outcome: "settled" | "lost_lease";
    changed?: boolean;
    acceptanceBlocked?: ExternalAcceptanceFindingGuard;
  }>(
    db,
    {
      taskId: receipt.taskId,
      projectId: receipt.projectId,
      writerKind: "provider",
      beforeTaskLock: archive
        ? (tx) => lockPinnedArchiveSettlementProject(tx, receipt.projectId, archive)
        : undefined,
      // The matched branch stamps the review row, the attempt state and, when the
      // attempt is still current, the result's acceptance columns. `completeEffect`
      // settles the effect row in the same write.
      entitySources: [
        "result_attempt_publications",
        "result_reviews",
        "result_attempts",
        "task_results",
        "task_effects",
        "provider_event_receipts",
      ],
      signals: [{ tag: "taskChanged" }, { tag: "taskListChanged" }],
      slices: ["results"],
    },
    async (tx, taskLocks) => {
      const lockLease = archive?.pin.memberCommandId
        ? lockActiveEffectLeaseAtGrant
        : lockActiveEffectLeaseForCommit;
      const lease = await lockLease(tx, {
        id: effect.id,
        leaseToken: effect.leaseToken ?? "",
      });
      if (lease.outcome === "lost_lease") {
        return { changed: false, value: { outcome: "lost_lease" as const } };
      }
      // The attempt's member merge command, locked before the publication,
      // attempt and result rows, the order `claimCommand` takes them in. The
      // task row is already held, as request-changes and `reserveCommand` hold
      // it before the command. Under this lock no abandonment lands between
      // reading the command's state and persisting its publish choice.
      const [lockedMemberMerge] = await tx
        .select()
        .from(resultMemberMergeCommands)
        .where(
          and(
            eq(
              resultMemberMergeCommands.attemptId,
              selection.kind === "existing" ? selection.publication.attemptId : selection.attemptId,
            ),
            memberMergeCommandOwnsAttempt(),
          ),
        )
        .for("update")
        .limit(1);
      const receiptOwner = await lockProviderMergeRepairReceipt(
        tx,
        receipt.id,
        providerMergeReceiptSelection().ingressEvent,
      );
      const lockedReceipt = receiptOwner?.receipt;
      const [lockedPublication] =
        archive?.repair && selection.kind === "recover"
          ? [selectedPublication]
          : await tx
              .select()
              .from(resultAttemptPublications)
              .where(eq(resultAttemptPublications.id, selectedPublication.id))
              .for("update")
              .limit(1);
      if (!receiptOwner || !lockedReceipt || !lockedPublication) {
        return { changed: false, value: { outcome: "lost_lease" as const } };
      }
      if (archive && lockedReceipt.resolution === "pending")
        await assertPinnedArchiveSelection(
          tx,
          lockedReceipt,
          receipt,
          archive,
          lockedPublication.id,
          lockedMemberMerge,
        );
      let boundPublication = lockedPublication;
      if (selection.kind === "recover") {
        const intent = await loadCurrentPublicationIntent(
          tx,
          lockedReceipt,
          lockedPublication,
          true,
          !!archive,
        );
        if (
          intent.kind !== "recoverable" ||
          intent.attempt.id !== selection.attemptId ||
          intent.item.id !== selection.primaryItemId ||
          intent.effect.id !== selection.effectId
        ) {
          return { changed: false, value: { outcome: "lost_lease" as const } };
        }
        const recoveredId = ulid();
        await tx
          .insert(resultAttemptPublications)
          .values({
            id: recoveredId,
            projectId: intent.payload.projectId,
            taskId: intent.payload.taskId,
            resultId: intent.payload.resultId,
            attemptId: intent.payload.attemptId,
            primaryItemId: intent.payload.primaryItemId,
            provider: intent.payload.provider,
            providerPullRequestId: lockedPublication.providerPullRequestId,
            providerPullRequestNumber: lockedPublication.providerPullRequestNumber,
            providerPullRequestUrl: lockedPublication.providerPullRequestUrl,
            baseBranch: intent.payload.baseBranch,
            headBranch: intent.payload.headBranch,
            submittedHeadSha: intent.payload.submittedHeadSha,
            publicationCommandId: intent.payload.publicationCommandId,
            createdAt: intent.effect.createdAt,
          })
          .onConflictDoNothing({
            target: [resultAttemptPublications.attemptId, resultAttemptPublications.primaryItemId],
          });
        const [recovered] = await tx
          .select()
          .from(resultAttemptPublications)
          .where(
            and(
              eq(resultAttemptPublications.attemptId, intent.payload.attemptId),
              eq(resultAttemptPublications.primaryItemId, intent.payload.primaryItemId),
            ),
          )
          .for("update")
          .limit(1);
        if (
          !recovered ||
          recovered.projectId !== intent.payload.projectId ||
          recovered.taskId !== intent.payload.taskId ||
          recovered.resultId !== intent.payload.resultId ||
          recovered.provider !== intent.payload.provider ||
          recovered.providerPullRequestId !== lockedPublication.providerPullRequestId ||
          recovered.providerPullRequestNumber !== lockedPublication.providerPullRequestNumber ||
          recovered.providerPullRequestUrl !== lockedPublication.providerPullRequestUrl ||
          recovered.baseBranch !== intent.payload.baseBranch ||
          recovered.headBranch !== intent.payload.headBranch ||
          recovered.submittedHeadSha.toLowerCase() !==
            intent.payload.submittedHeadSha.toLowerCase() ||
          recovered.publicationCommandId !== intent.payload.publicationCommandId
        ) {
          throw new Error("recovered Result publication conflicts with immutable evidence");
        }
        boundPublication = recovered;
      }
      const [attempt] = await tx
        .select()
        .from(resultAttempts)
        .where(eq(resultAttempts.id, boundPublication.attemptId))
        .for("update")
        .limit(1);
      const [resultOwner] = await tx
        .select()
        .from(taskResults)
        .where(eq(taskResults.id, boundPublication.resultId))
        .for("update")
        .limit(1);
      const [existingReview] = await tx
        .select({ id: resultReviews.id })
        .from(resultReviews)
        .where(
          and(
            eq(resultReviews.providerEventReceiptId, receipt.id),
            eq(resultReviews.state, "committed"),
          ),
        )
        .limit(1);
      if (
        !attempt ||
        !resultOwner ||
        lockedReceipt.taskId !== effect.taskId ||
        lockedReceipt.ingressLifecycleEventId !== receipt.ingressLifecycleEventId ||
        boundPublication.taskId !== lockedReceipt.taskId ||
        boundPublication.resultId !== attempt.resultId ||
        boundPublication.attemptId !== attempt.id ||
        resultOwner.id !== attempt.resultId
      ) {
        return { changed: false, value: { outcome: "lost_lease" as const } };
      }
      // Archive closes the conversation, but the checkpoint already reviewed
      // this exact publication and merge. Keep its acceptance evidence intact.
      const [checkpoint] =
        archive &&
        !archive.pin.memberCommandId &&
        !archive.pin.poll &&
        lockedReceipt.resolution === "pending" &&
        attempt.state === "accepted" &&
        payload.mergeCommitSha
          ? await tx
              .select({ id: resultReviews.id })
              .from(resultReviews)
              .innerJoin(
                providerEventReceipts,
                eq(providerEventReceipts.id, resultReviews.providerEventReceiptId),
              )
              .innerJoin(events, eq(events.id, providerEventReceipts.ingressLifecycleEventId))
              .where(
                and(
                  eq(resultReviews.resultPublicationId, boundPublication.id),
                  eq(resultReviews.attemptId, attempt.id),
                  eq(resultReviews.decision, "provider_merge"),
                  eq(resultReviews.state, "committed"),
                  eq(resultReviews.acceptedHeadSha, payload.terminalHeadSha),
                  eq(resultReviews.goalMergeSha, payload.mergeCommitSha),
                  eq(events.eventType, "TaskRepositoryMergeObserved"),
                ),
              )
              .limit(1)
          : [];
      if (existingReview || checkpoint) {
        if (checkpoint) {
          await tx
            .update(providerEventReceipts)
            .set({
              resultPublicationId: boundPublication.id,
              resolution: "matched",
              resolvedAt: new Date(),
            })
            .where(eq(providerEventReceipts.id, lockedReceipt.id));
        }
        await assertMergedGoalDocumentsRecoverable(tx, effect.taskId);
        const completed = await completeEffect(tx, {
          id: effect.id,
          leaseToken: effect.leaseToken ?? "",
        });
        return {
          changed: !!checkpoint,
          value: { outcome: completed.outcome === "applied" ? "settled" : "lost_lease" } as const,
        };
      }
      if (lockedReceipt.resolution !== "pending") {
        return { changed: false, value: { outcome: "lost_lease" as const } };
      }

      const decision =
        lockedReceipt.eventKind === "pull_request_merged" ? "provider_merge" : "provider_close";
      // The member command that asked for this merge, if one is still open.
      // `committed` and `abandoned` commands grant nothing. Every provider
      // mutation state counts: `not_started` covers a PR the command found
      // already merged at its first read.
      const memberMerge =
        decision === "provider_merge" &&
        lockedMemberMerge !== undefined &&
        lockedMemberMerge.resultPublicationId === boundPublication.id &&
        lockedMemberMerge.attemptId === attempt.id &&
        (lockedMemberMerge.state === "pending" || lockedMemberMerge.state === "reconciling")
          ? lockedMemberMerge
          : undefined;
      const documentPublication = memberMerge?.documentPublication ?? null;
      const providerReviewId = ulid();
      const providerReviewCommandId = reviewCommandId(lockedReceipt.id);
      const providerReviewRequestHash = reviewHash(
        lockedReceipt.id,
        boundPublication.id,
        documentPublication,
      );
      const [matchedReceipt] = await tx
        .update(providerEventReceipts)
        .set({
          resultPublicationId: boundPublication.id,
          resolution: "matched",
          resolvedAt: new Date(),
        })
        .where(eq(providerEventReceipts.id, lockedReceipt.id))
        .returning();
      if (!matchedReceipt) throw new Error("provider receipt disappeared during matching");
      await tx.insert(resultReviews).values({
        id: providerReviewId,
        projectId: boundPublication.projectId,
        taskId: boundPublication.taskId,
        resultId: boundPublication.resultId,
        attemptId: boundPublication.attemptId,
        itemId: boundPublication.primaryItemId,
        decision,
        ingress: "git_webhook",
        actionEventId: lockedReceipt.ingressLifecycleEventId,
        providerEventReceiptId: lockedReceipt.id,
        providerEventKind: lockedReceipt.eventKind,
        resultPublicationId: boundPublication.id,
        acceptedHeadSha: payload.terminalHeadSha,
        goalMergeSha: payload.mergeCommitSha ?? null,
        commandId: providerReviewCommandId,
        requestHash: providerReviewRequestHash,
        actionRevision: 1,
        documentPublication,
      });
      if (memberMerge?.state === "pending") {
        // The committed review speaks for this command from here on. A retry of
        // it claims `reconcile_only` and never re-checks authority, which the
        // accepted attempt no longer grants. The document application or
        // `settleFromProviderStatus` commits it.
        await tx
          .update(resultMemberMergeCommands)
          .set({ state: "reconciling", ...RELEASED_CLAIM })
          .where(eq(resultMemberMergeCommands.id, memberMerge.id));
      }

      let acceptanceGuard: ExternalAcceptanceFindingGuard = {
        allowed: true,
        pendingDecisionRefs: [],
        blockingFindingRefs: [],
      };
      if (decision === "provider_merge") {
        const acceptance = await acceptProviderMergeInTransaction(tx, {
          taskId: boundPublication.taskId,
          receipt: { ...lockedReceipt, ...matchedReceipt },
          publication: boundPublication,
          attempt,
          resultOwner,
          review: {
            id: providerReviewId,
            commandId: providerReviewCommandId,
            requestHash: providerReviewRequestHash,
          },
          memberMerge,
          taskLocks,
        });
        // An open member merge command keeps a finding-held Result open: its
        // retry reruns this acceptance once the decision lands. Anything else
        // the merge did not accept is settled now.
        const memberMergeHold =
          acceptance.outcome === "skipped" &&
          !acceptance.guard.allowed &&
          memberMerge !== undefined &&
          attempt.state === "submitted" &&
          resultOwner.state === "open" &&
          resultOwner.currentAttemptId === attempt.id;
        if (memberMergeHold) acceptanceGuard = acceptance.guard;
        else if (acceptance.outcome === "skipped") {
          await cancelUnacceptedMergedResult(tx, lockedReceipt, boundPublication);
        }
      } else if (
        attempt.state === "submitted" &&
        resultOwner.state === "open" &&
        resultOwner.currentAttemptId === attempt.id &&
        !(await hasLaterResultDecision(tx, lockedReceipt, attempt.id)) &&
        !(await hasActiveDocumentOrMergeSettlement(tx, attempt.id))
      ) {
        const [cancelled] = await tx
          .update(resultAttempts)
          .set({ state: "cancelled", updatedAt: new Date() })
          .where(and(eq(resultAttempts.id, attempt.id), eq(resultAttempts.state, "submitted")))
          .returning({ id: resultAttempts.id });
        if (cancelled)
          await settlePendingAcceptanceOnAttemptExit(tx, {
            attemptId: cancelled.id,
            code: "result_cancelled",
          });
        await bumpResultCards(tx, attempt.id);
        await tx
          .update(taskResults)
          .set({
            state: "cancelled",
            acceptanceCause: null,
            acceptanceActorKind: null,
            acceptanceActorId: null,
            acceptedAt: null,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(taskResults.id, resultOwner.id),
              eq(taskResults.currentAttemptId, attempt.id),
              eq(taskResults.state, "open"),
            ),
          );
      }
      await resolveStaleMergeNotificationsForTask(tx, boundPublication.taskId);
      if (!acceptanceGuard.allowed) {
        const [owner] = await tx
          .select({ createdBy: tasks.createdBy, title: tasks.title })
          .from(tasks)
          .where(eq(tasks.id, boundPublication.taskId))
          .limit(1);
        if (owner)
          collectNotificationPublicationKeys(
            tx,
            await raiseNotification(tx, {
              userId: owner.createdBy,
              taskId: boundPublication.taskId,
              category: "taskReview",
              subjectRef: `merge-blocked:${lockedReceipt.id}`,
              title: "Merged Result needs a decision",
              body: `${owner.title}: resolve ${acceptanceGuard.code.replaceAll("_", " ")} before acceptance`,
              url: (await buildTaskPath(tx, boundPublication.taskId)) ?? "/",
            }),
          );
      }
      await assertMergedGoalDocumentsRecoverable(tx, effect.taskId);
      const completed = await completeEffect(tx, {
        id: effect.id,
        leaseToken: effect.leaseToken ?? "",
      });
      await receiptOwner.armRepair();
      // The review, attempt and result rows are written by this point whatever the
      // effect row does, so the card version and the frame are owed either way.
      return {
        changed: true,
        value: {
          outcome: completed.outcome === "applied" ? ("settled" as const) : ("lost_lease" as const),
          changed: completed.outcome === "applied",
          ...(acceptanceGuard.allowed ? {} : { acceptanceBlocked: acceptanceGuard }),
        },
      };
    },
  ).then((settled) => settled.value);
  return result;
}

async function handleProviderMergeReconcileEffectInner(db: AppDb, effect: TaskEffectRow) {
  const parsed = EFFECT_INTENT_SPECS.provider_merge_reconcile.payloadSchema.safeParse(
    effect.payload,
  );
  if (!parsed.success) {
    return { outcome: "compensated" as const, error: "provider receipt effect payload is invalid" };
  }
  const payload: EffectPayload = parsed.data;
  const ingressLifecycleEventId = effect.originKey.startsWith("lifecycle:")
    ? effect.originKey.slice("lifecycle:".length)
    : null;
  if (
    !effect.leaseToken ||
    effect.target !== payload.receiptId ||
    (payload.mode === "receipt" &&
      (!ingressLifecycleEventId ||
        effect.originKey !== lifecycleEffectOriginKey(ingressLifecycleEventId))) ||
    (payload.mode === "binding_repair" &&
      effect.originKey !== resultBindingRepairOriginKey(payload.receiptId))
  ) {
    return {
      outcome: "compensated" as const,
      error: "provider receipt effect identity is invalid",
    };
  }
  const [receipt] = await db
    .select(providerMergeReceiptSelection())
    .from(providerEventReceipts)
    .where(eq(providerEventReceipts.id, payload.receiptId))
    .limit(1);
  const [sourceReceipt] =
    payload.mode === "binding_repair"
      ? await db
          .select(providerMergeReceiptSelection())
          .from(providerEventReceipts)
          .where(eq(providerEventReceipts.id, payload.sourceReceiptId))
          .limit(1)
      : [];
  if (
    !receipt ||
    receipt.taskId !== effect.taskId ||
    receipt.ingressLifecycleSubjectKind !== "task" ||
    (payload.mode === "receipt" && receipt.ingressLifecycleEventId !== ingressLifecycleEventId) ||
    (payload.mode === "binding_repair" &&
      (sourceReceipt?.resolution !== "matched" ||
        sourceReceipt.eventKind !== "pull_request_merged" ||
        sourceReceipt.taskId !== receipt.taskId ||
        sourceReceipt.projectId !== receipt.projectId ||
        sourceReceipt.provider !== receipt.provider ||
        sourceReceipt.ingressLifecycleEventId !== receipt.ingressLifecycleEventId))
  ) {
    return { outcome: "compensated" as const, error: "provider receipt owner is invalid" };
  }
  parseProviderEventPayload(receipt.eventKind, receipt.eventPayload);
  const ingress = await readProviderMergeIngress(db, receipt);
  if (receipt.eventKind === "pull_request_merged" && !ingress)
    return { outcome: "compensated" as const, error: "provider merge ingress is not applied" };
  const exactArchivePublicationId =
    payload.mode === "receipt" ? payload.exactArchivePublicationId : undefined;
  const pinnedArchive = payload.pinnedArchive;
  try {
    if (receipt.resolution !== "pending") {
      if (!(await renew(db, effect))) return { outcome: "lost_lease" as const };
      return await settleWithoutReview(db, effect, receipt, null);
    }
    if (pinnedArchive) {
      if (
        (!ingress && !(pinnedArchive.poll && receipt.eventKind === "pull_request_closed")) ||
        (ingress &&
          ingress.kind !== "terminal" &&
          !pinnedArchive.memberCommandId &&
          !pinnedArchive.poll)
      )
        throw new PinnedArchivePendingError("Pinned Archive terminal ingress is unavailable");
      if (
        payload.mode === "binding_repair" &&
        (!sourceReceipt ||
          !pinnedArchive.poll?.artifactId ||
          sourceReceipt.payloadHash !== receipt.payloadHash ||
          !isDeepStrictEqual(pinnedArchive, await originalPollPin(db, sourceReceipt)))
      )
        throw new PinnedArchivePendingError("Original poll evidence changed");
      const archive: PinnedArchiveSettlement = {
        pin: pinnedArchive,
        repairAttemptId: payload.mode === "binding_repair" ? payload.attemptId : undefined,
        cycle: ingress?.cycle ?? effect.originCycle,
        parent: effect,
      };
      const publication = await selectPinnedArchivePublication(db, receipt, archive);
      if (!(await renew(db, effect))) return { outcome: "lost_lease" as const };
      return publication
        ? await finalizeMatched(
            db,
            effect,
            receipt,
            archive.repair ?? { kind: "existing", publication },
            archive,
          )
        : await settleWithoutReview(db, effect, receipt, "unmatched", archive);
    }
    if (exactArchivePublicationId) {
      // Exact pinned Archive settlement is local and cannot fall back to a provider probe.
      const publication =
        ingress?.kind === "terminal" ? await exactArchivePublicationForReceipt(db, receipt) : null;
      if (publication?.id !== exactArchivePublicationId)
        return { outcome: "retryable" as const, error: "exact archive publication is unavailable" };
      if (!(await renew(db, effect))) return { outcome: "lost_lease" as const };
      return await finalizeMatched(db, effect, receipt, { kind: "existing", publication });
    }
    await assertEffectExternalOperation("getPullRequest");
    const publication = await selectPublication(
      db,
      effect,
      receipt,
      payload.mode === "binding_repair" ? payload.attemptId : undefined,
    );
    if (publication === "lost_lease") return { outcome: "lost_lease" as const };
    if (publication === "awaiting_lineage") {
      return {
        outcome: "retryable" as const,
        error: "repository lineage evidence is pending",
        chatFailure: forgeFailureNotice("merge_reconcile", undefined, undefined, "uncertain"),
      };
    }
    if (publication === "awaiting_publication") {
      return {
        outcome: "retryable" as const,
        error: "current Result publication is still in progress",
        chatFailure: forgeFailureNotice("merge_reconcile", undefined, undefined),
      };
    }
    if (publication === null) return await settleWithoutReview(db, effect, receipt, "unmatched");
    if (!(await renew(db, effect))) return { outcome: "lost_lease" as const };
    return await finalizeMatched(db, effect, receipt, publication);
  } catch (error) {
    if (error instanceof UnsentDispatchContentionError)
      return { outcome: "contention_waiting" as const, site: error.site };
    if (error instanceof ExternalEffectLeaseLostError) return { outcome: "lost_lease" as const };
    if (error instanceof PinnedArchivePendingError)
      return { outcome: "retryable" as const, error: error.message };
    if (error instanceof RepositoryEvidenceError || error instanceof Error) {
      if (pinnedArchive || exactArchivePublicationId)
        return {
          outcome: "retryable" as const,
          error: reportPublicFailure(error, "provider-merge-reconciliation"),
        };
      const external = await effectExternalFailure(error, "getPullRequest");
      return {
        outcome: "retryable" as const,
        error: reportPublicFailure(error, "provider-merge-reconciliation"),
        external,
        chatFailure: forgeFailureNotice(
          "merge_reconcile",
          error,
          external?.failure.disposition,
          error instanceof RepositoryEvidenceError ? "uncertain" : "provider_unavailable",
        ),
      };
    }
    throw error;
  }
}

export function handleProviderMergeReconcileEffect(db: AppDb, effect: TaskEffectRow) {
  return withExternalEffect(db, effect, () => handleProviderMergeReconcileEffectInner(db, effect));
}
