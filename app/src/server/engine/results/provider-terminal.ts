import { TRPCError } from "@trpc/server";
import { lockProjectCoverage, lockRemoteCoverage } from "@/server/git/remote-connection";
import { taskRepositoryIdentity, readTaskExecutionRepository } from "@/server/git/task-repository";
import { isDeepStrictEqual } from "node:util";
import { bindCleanupCloseReceipt, cleanupWitnessMatches } from "./pr-cleanup";
import { NORMAL_RUNTIME_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import { readLifecycleOwnerIds } from "@/server/engine/task-owner-state";
import {
  appendAndProjectTaskLifecycle,
  loadTaskLifecycleReplay,
  LOCKED_TASK_LIFECYCLE_HEAD,
} from "@/server/lifecycle/projector";
import { armLifecycleEffects, preallocateEffectIntents } from "@/server/task-state/effects/arm";
import { exactHeadPublicationForReceipt } from "./provider-merge-reconciliation";

import { acquireGoalChildEntry } from "@/server/engine/goal-child-entry";
import { resolveProjectRepositoryId } from "@/server/git/connection";
import { projectRepoSelection } from "@/server/engine/repo";
import { lockProjectRow } from "@/server/engine/project-row-lock";
import { type PinnedExecutionRepository } from "@/server/git/task-repository";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { withTerminalLeaseNotificationTransaction } from "@/server/notifications/notifications";
import { armProviderMergeRepair } from "@/server/scheduler/due-work-producers";
import { createHash } from "node:crypto";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { z } from "zod";
import {
  parseProviderEventPayload,
  type ProviderEventKind,
  type ProviderEventPayload,
} from "@/lib/provider-event-receipts";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  codeOwnershipRecords,
  projects,
  artifacts,
  events,
  providerEventReceipts,
  forgeSelfOperations,
  resultAttemptPublications,
  resultAttempts,
  resultMemberMergeCommands,
  taskEffects,
  taskResults,
  taskStates,
  tasks,
  type GitProvider,
} from "@/server/db/schema";
import { fullGitShaSchema } from "@/server/db/json-types";
import { canonicalRepoUrl } from "@/server/git/repo-url";
import { McpToolError } from "@/server/engine/delivery";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import {
  insertValidationCancelledEvents,
  RESULT_ACCEPTED_VALIDATION_CANCEL_REASON,
} from "@/server/engine/validation-cancellation-events";
import { dispatchValidationCancellationNotices } from "@/server/engine/validation-cancellation-notice";
import { publishValidationCancellationOwnerTasks } from "@/server/engine/validation-cancellation-publication";
import {
  applyLockedValidationCancellation,
  discoverAndLockValidationCancellation,
  prelockValidationCancellationOwners,
  readCurrentResultValidationCancellationRequest,
} from "@/server/engine/validation-rounds";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { publishCommittedTaskMutationWithoutPreImage } from "@/server/engine/user-signals";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import {
  leaseArmedEffectInTransaction,
  type ClaimedTaskEffect,
} from "@/server/task-state/effects/claim";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import type { Tx } from "@/server/task-state/tx";

const payloadHashSchema = z.string().regex(/^[0-9a-f]{64}$/);
const deliveryIdSchema = z.string().min(1).max(1_024);

export interface ProviderTerminalRepository {
  host: string;
  forgeRepoId: string;
}

interface RepositorySnapshot {
  repoUrl: string | null;
  forgeRepoId: string | null;
  gitProvider: GitProvider | null;
}

/** Freeze the immutable provider identity under the project write fence before provider I/O. */
export async function freezeProviderTerminalRepository(
  tx: Tx,
  projectId: string,
  expected?: RepositorySnapshot,
): Promise<ProviderTerminalRepository | null> {
  const [project] = await tx
    .select(projectRepoSelection())
    .from(projects)
    .where(eq(projects.id, projectId))
    .for("no key update")
    .limit(1);
  if (
    !project ||
    (expected &&
      (project.repoUrl !== expected.repoUrl ||
        project.forgeRepoId !== expected.forgeRepoId ||
        project.gitProvider !== expected.gitProvider))
  )
    throw new McpToolError("provider terminal repository changed; retry");
  const forgeRepoId = await resolveProjectRepositoryId(tx, project);
  return project.repoUrl && forgeRepoId
    ? { host: new URL(canonicalRepoUrl(project.repoUrl)).host, forgeRepoId }
    : null;
}

/** Acquire before receipts/tasks; a missing frozen identity never creates ownership evidence. */
export async function revalidateProviderTerminalRepository(
  tx: Tx,
  input: {
    projectId: string;
    provider: GitProvider;
    repository?: ProviderTerminalRepository | null;
  },
): Promise<{ accountId: string; repository: ProviderTerminalRepository | null }> {
  const [project] = await tx
    .select(projectRepoSelection())
    .from(projects)
    .where(eq(projects.id, input.projectId))
    .for("no key update")
    .limit(1);
  if (!project || project.gitProvider !== input.provider)
    throw new McpToolError("provider terminal repository changed; retry");
  const repository = input.repository ?? null;
  const forgeRepoId = await resolveProjectRepositoryId(tx, project);
  if (
    repository &&
    (!project.repoUrl ||
      forgeRepoId !== repository.forgeRepoId ||
      new URL(canonicalRepoUrl(project.repoUrl)).host !== repository.host)
  )
    throw new McpToolError("provider terminal repository changed; retry");
  return { accountId: project.accountId, repository };
}

export interface ProviderTerminalIngressInput {
  participantUserId?: string;
  projectId: string;
  provider: GitProvider;
  repository?: ProviderTerminalRepository | null;
  deliveryId: string;
  payloadHash: string;
  eventKind: ProviderEventKind;
  eventPayload: ProviderEventPayload;
  /** A provider-status read may already have an exact publication-bound task. */
  exactTaskId?: string;
  /** Journal-only reconciliation authorizes matching cleanup receipts, never a new lifecycle owner. */
  cleanupOnly?: boolean;
}

interface ProviderTerminalIngressOptions {
  /** Recheck a caller's frozen status-read evidence under the resolved task lock. */
  assertLockedTask?: (tx: Tx, task: typeof tasks.$inferSelect | undefined) => Promise<void>;
  pollTaskPin?: {
    poll: NonNullable<
      import("@/server/git/pinned-archive-provenance").PinnedArchiveProvenance["poll"]
    >;
    repository: PinnedExecutionRepository;
    request: NonNullable<
      import("@/server/git/pinned-archive-provenance").PinnedArchiveProvenance["request"]
    >;
    memberCommandId?: never;
    afterClose?: never;
    assertRequestEvidence: (tx: Tx, task: typeof tasks.$inferSelect) => Promise<void>;
  };
  archiveTaskPin?: {
    afterClose?: (tx: Tx) => Promise<void>;
    memberCommandId?: string;
    request?: import("@/server/git/pinned-archive-provenance").PinnedArchiveProvenance["request"];
    repository: PinnedExecutionRepository;
    assertRequestEvidence: (tx: Tx, task: typeof tasks.$inferSelect) => Promise<void>;
  };
}

/** Hold the host project before receipts and task owners, without using its scalar route. */
async function lockPinnedArchiveProject(
  tx: Tx,
  input: ProviderTerminalIngressInput,
  pin: PinnedExecutionRepository,
  memberCommandId?: string,
  pollId?: string,
) {
  const { exactTaskId, repository } = input;
  if (
    !exactTaskId ||
    exactTaskId !== pin.taskWitness?.id ||
    (!pollId && !memberCommandId && !input.participantUserId) ||
    (input.eventKind !== "pull_request_merged" && !pollId) ||
    input.cleanupOnly ||
    (pollId
      ? input.deliveryId !== pollId || !pollId.startsWith("provider-status:poll:")
      : memberCommandId
        ? input.deliveryId !== providerStatusDeliveryId(memberCommandId)
        : !input.deliveryId.startsWith(`provider-status:archive:${exactTaskId}:`)) ||
    input.projectId !== pin.ref.projectId ||
    input.provider !== pin.verifiedOwner.provider ||
    repository?.forgeRepoId !== pin.verifiedOwner.repositoryId ||
    repository.host !== new URL(pin.verifiedOwner.forgeOrigin).host
  )
    throw new McpToolError("provider terminal archive repository changed; retry");
  if (pollId) await lockProjectCoverage(tx, pin.ref.accountId, [pin.ref.projectId]);
  else await lockRemoteCoverage(tx, pin.ref.accountId);
  const project = await lockProjectRow(tx, input.projectId, "no key update");
  if (!project || project.accountId !== pin.ref.accountId)
    throw new McpToolError("provider terminal archive project changed; retry");
  return { accountId: project.accountId, repository };
}

async function lockTerminalTask(tx: Tx, taskId: string) {
  const [task] = await tx
    .select()
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .for(TASK_ROW_LOCK)
    .limit(1);
  return task;
}

export interface ProviderTerminalIngressResult {
  /** Set when a member's own merge cancelled the attempt's running validation. */
  memberValidationCancellation?: MemberMergeValidationCancellation;
  receiptId: string;
  taskId: string | null;
  ingressLifecycleEventId: string | null;
  effectId: string | null;
  /**
   * The reconcile effect this ingest armed, leased in its own transaction so
   * the follow-up after commit is its only runner. Null when nothing was armed,
   * on replay, or when the row was not claimable at creation.
   */
  claimedEffect: ClaimedTaskEffect | null;
  replayed: boolean;
  applied: boolean;
  resolution: "pending" | "matched" | "unmatched" | "ignored" | "conflicted";
}

function commandId(receiptId: string): string {
  return `provider-terminal:${receiptId}`;
}

function lifecycleDedupeKey(receiptId: string): string {
  return `task-lifecycle-command:${commandId(receiptId)}`;
}

function samePayload(
  row: typeof providerEventReceipts.$inferSelect,
  input: ProviderTerminalIngressInput,
  payload: ProviderEventPayload,
): boolean {
  return (
    row.projectId === input.projectId &&
    row.provider === input.provider &&
    row.deliveryId === input.deliveryId &&
    row.payloadHash === input.payloadHash &&
    row.eventKind === input.eventKind &&
    row.providerSubjectId === payload.providerPullRequestId &&
    row.providerSubjectNumber === payload.number
  );
}

function findSingleTask(rows: readonly { taskId: string }[]): string | null {
  const ids = [...new Set(rows.map((row) => row.taskId))];
  return ids.length === 1 ? (ids[0] ?? null) : null;
}

async function resolveTaskForReceipt(
  tx: Tx,
  input: ProviderTerminalIngressInput,
  payload: ProviderEventPayload,
): Promise<{ taskId: string | null; conflicted: boolean; parentTaskId: string | null }> {
  if (input.exactTaskId) {
    const [task] = await tx
      .select({ taskId: tasks.id, parentTaskId: tasks.parentTaskId })
      .from(tasks)
      .where(and(eq(tasks.id, input.exactTaskId), eq(tasks.projectId, input.projectId)))
      .limit(1);
    return {
      taskId: task?.taskId ?? null,
      parentTaskId: task?.parentTaskId ?? null,
      conflicted: false,
    };
  }

  const publicationOwners = await tx
    .selectDistinct({ taskId: resultAttemptPublications.taskId, parentTaskId: tasks.parentTaskId })
    .from(resultAttemptPublications)
    .innerJoin(tasks, eq(tasks.id, resultAttemptPublications.taskId))
    .where(
      and(
        eq(resultAttemptPublications.projectId, input.projectId),
        eq(resultAttemptPublications.provider, input.provider),
        eq(resultAttemptPublications.providerPullRequestId, payload.providerPullRequestId),
      ),
    )
    .limit(2);
  if (publicationOwners.length > 1) return { taskId: null, parentTaskId: null, conflicted: true };
  const publicationTaskId = findSingleTask(publicationOwners);
  if (publicationTaskId)
    return {
      taskId: publicationTaskId,
      parentTaskId: publicationOwners[0]?.parentTaskId ?? null,
      conflicted: false,
    };

  const artifactOwners = await tx
    .selectDistinct({ taskId: artifacts.taskId, parentTaskId: tasks.parentTaskId })
    .from(artifacts)
    .innerJoin(tasks, eq(tasks.id, artifacts.taskId))
    .where(
      and(
        eq(tasks.projectId, input.projectId),
        eq(artifacts.type, "pr"),
        eq(artifacts.prNumber, payload.number),
        sql`(${artifacts.refData}->>'providerId' IS NULL OR ${artifacts.refData}->>'providerId' = ${payload.providerPullRequestId})`,
      ),
    )
    .limit(2);
  if (artifactOwners.length > 1) return { taskId: null, parentTaskId: null, conflicted: true };
  const artifactTaskId = findSingleTask(artifactOwners);
  if (artifactTaskId)
    return {
      taskId: artifactTaskId,
      parentTaskId: artifactOwners[0]?.parentTaskId ?? null,
      conflicted: false,
    };

  if (input.eventKind !== "pull_request_merged") {
    return { taskId: null, parentTaskId: null, conflicted: false };
  }
  const branchOwners = await tx
    .selectDistinct({ taskId: agents.taskId, parentTaskId: tasks.parentTaskId })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .where(and(eq(tasks.projectId, input.projectId), eq(agents.branchName, payload.headBranch)))
    .limit(2);
  if (branchOwners.length > 1) return { taskId: null, parentTaskId: null, conflicted: true };
  return {
    taskId: findSingleTask(branchOwners),
    parentTaskId: branchOwners[0]?.parentTaskId ?? null,
    conflicted: false,
  };
}

/**
 * Whether the task already took this exact merge through another receipt.
 *
 * A provider can report one merge twice under different delivery ids — GitLab
 * sent one merge as two webhooks 60ms apart, stamped with different
 * `occurredAt`s, so the delivery id and payload hash both miss it. The merge
 * commit and terminal head are what identify the event. A repeat must decide
 * nothing: a second lifecycle fact moves the task's lifecycle head past the
 * acceptance the first one earned.
 */
async function repeatedMergeReceipt(
  tx: Tx,
  input: ProviderTerminalIngressInput,
  payload: ProviderEventPayload,
  taskId: string,
  receiptId: string,
  explicitArchive: boolean,
) {
  if (input.eventKind !== "pull_request_merged") return null;
  const [earlier] = await tx
    .select({
      ingressLifecycleEventId: providerEventReceipts.ingressLifecycleEventId,
      ingressEventType: events.eventType,
    })
    .from(providerEventReceipts)
    .innerJoin(events, eq(events.id, providerEventReceipts.ingressLifecycleEventId))
    .where(
      and(
        eq(providerEventReceipts.projectId, input.projectId),
        eq(providerEventReceipts.provider, input.provider),
        eq(providerEventReceipts.providerSubjectId, payload.providerPullRequestId),
        eq(providerEventReceipts.eventKind, "pull_request_merged"),
        eq(providerEventReceipts.taskId, taskId),
        ne(providerEventReceipts.id, receiptId),
        // A conversation checkpoint deduplicates observations, not an explicit close.
        explicitArchive ? eq(events.eventType, "TaskCompleted") : undefined,
        sql`${providerEventReceipts.eventPayload}->>'headBranch' = ${payload.headBranch}`,
        sql`${providerEventReceipts.eventPayload}->>'terminalHeadSha' = ${payload.terminalHeadSha}`,
        sql`${providerEventReceipts.eventPayload}->>'mergeCommitSha' IS NOT DISTINCT FROM ${payload.mergeCommitSha ?? null}`,
      ),
    )
    .limit(1);
  return earlier ?? null;
}

async function hasActiveResultSettlement(tx: Tx, taskId: string): Promise<boolean> {
  const [application] = await tx
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, taskId),
        eq(taskEffects.effectKind, "result_document_apply"),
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
        eq(resultMemberMergeCommands.taskId, taskId),
        inArray(resultMemberMergeCommands.state, ["pending", "reconciling"]),
        inArray(resultMemberMergeCommands.providerMutationState, ["dispatched", "ambiguous"]),
      ),
    )
    .limit(1);
  return merge !== undefined;
}

export interface MemberMergeValidationCancellation {
  events: (typeof events.$inferSelect)[];
  validatorTaskIds: string[];
}

/**
 * A merged receipt that is provably the open member merge command's own merge
 * is the member's accept, so it cancels the attempt's running validation round
 * before `claimTaskCloseTransition` would. The proof: `selectPublication`'s
 * exact-head step binds the receipt to the command's publication, and the
 * command's head, branch, PR number and provider equal the receipt's, on the
 * task's current submitted attempt of an open Result. Anything else returns
 * null and the terminal close cancels the round the ordinary way.
 *
 * Locks: validators (`noWait`), the task row, then the command, publication,
 * attempt and Result as reconciliation takes them, then the kernel's rows.
 * The proof reruns under those locks.
 */
async function cancelValidationForMemberMerge(
  tx: Tx,
  input: {
    receipt: typeof providerEventReceipts.$inferSelect;
    payload: ProviderEventPayload;
  },
): Promise<MemberMergeValidationCancellation | null> {
  const { receipt, payload } = input;
  const taskId = receipt.taskId;
  if (receipt.eventKind !== "pull_request_merged" || taskId === null) return null;

  const sameHead = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();
  const prove = async (lock: boolean) => {
    const publication = await exactHeadPublicationForReceipt(tx, receipt);
    if (!publication || publication.taskId !== taskId) return null;
    const commandQuery = tx
      .select()
      .from(resultMemberMergeCommands)
      .where(
        and(
          eq(resultMemberMergeCommands.resultPublicationId, publication.id),
          inArray(resultMemberMergeCommands.state, ["pending", "reconciling"]),
        ),
      )
      .limit(1);
    const [command] = lock ? await commandQuery.for("update") : await commandQuery;
    const publicationQuery = tx
      .select()
      .from(resultAttemptPublications)
      .where(eq(resultAttemptPublications.id, publication.id))
      .limit(1);
    const [lockedPublication] = lock ? await publicationQuery.for("update") : [publication];
    const attemptQuery = tx
      .select()
      .from(resultAttempts)
      .where(eq(resultAttempts.id, publication.attemptId))
      .limit(1);
    const [attempt] = lock ? await attemptQuery.for("update") : await attemptQuery;
    const resultQuery = tx
      .select()
      .from(taskResults)
      .where(eq(taskResults.id, publication.resultId))
      .limit(1);
    const [result] = lock ? await resultQuery.for("update") : await resultQuery;
    if (
      !command ||
      !lockedPublication ||
      !attempt ||
      !result ||
      command.taskId !== taskId ||
      command.attemptId !== publication.attemptId ||
      command.provider !== receipt.provider ||
      command.branch !== payload.headBranch ||
      command.prNumber !== payload.number ||
      !sameHead(command.submittedHeadSha, payload.terminalHeadSha) ||
      !sameHead(lockedPublication.submittedHeadSha, payload.terminalHeadSha) ||
      attempt.state !== "submitted" ||
      result.state !== "open" ||
      result.taskId !== taskId ||
      result.currentAttemptId !== attempt.id
    ) {
      return null;
    }
    return { attemptId: attempt.id, commandId: command.id };
  };
  const hinted = await prove(false);
  if (!hinted) return null;
  const request = await readCurrentResultValidationCancellationRequest(tx, {
    taskId,
    reason: RESULT_ACCEPTED_VALIDATION_CANCEL_REASON,
    findingClosedReason: "accepted",
  });
  if (request?.target.kind !== "result" || request.target.attemptId !== hinted.attemptId) {
    return null;
  }
  // The ingress transaction already holds the receipt row, which orders after
  // the validators, so it must not wait on them.
  const prelock = await prelockValidationCancellationOwners(tx, request, { noWait: true });
  await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).for(TASK_ROW_LOCK);
  const proven = await prove(true);
  if (proven?.attemptId !== hinted.attemptId || proven.commandId !== hinted.commandId) {
    return null;
  }
  const locked = await discoverAndLockValidationCancellation(tx, request, prelock);
  if (locked.round.status !== "running") return null;
  await applyLockedValidationCancellation(tx, locked);
  return {
    events: await insertValidationCancelledEvents(tx, locked),
    validatorTaskIds: locked.validatorAgents.map((agent) => agent.taskId),
  };
}

export async function ingestInTransaction(
  tx: Tx,
  input: ProviderTerminalIngressInput,
  options?: ProviderTerminalIngressOptions,
): Promise<ProviderTerminalIngressResult> {
  const poll = options?.pollTaskPin?.poll;
  const archive = options?.pollTaskPin ?? options?.archiveTaskPin;
  const identity = archive
    ? await lockPinnedArchiveProject(
        tx,
        input,
        archive.repository,
        archive.memberCommandId,
        poll?.deliveryId,
      )
    : await revalidateProviderTerminalRepository(tx, input);
  const payload = parseProviderEventPayload(input.eventKind, input.eventPayload);
  const deliveryId = deliveryIdSchema.parse(input.deliveryId);
  const payloadHash = payloadHashSchema.parse(input.payloadHash);
  const id = ulid();
  const inserted = await tx
    .insert(providerEventReceipts)
    .values({
      id,
      projectId: input.projectId,
      provider: input.provider,
      deliveryId,
      payloadHash,
      eventKind: input.eventKind,
      subjectKind: "pull_request",
      providerSubjectId: payload.providerPullRequestId,
      providerSubjectNumber: payload.number,
      eventPayload: payload,
    })
    .onConflictDoNothing({
      target: [
        providerEventReceipts.projectId,
        providerEventReceipts.provider,
        providerEventReceipts.deliveryId,
      ],
    })
    .returning();
  if (inserted.length === 0) {
    const [existing] = await tx
      .select()
      .from(providerEventReceipts)
      .where(
        and(
          eq(providerEventReceipts.projectId, input.projectId),
          eq(providerEventReceipts.provider, input.provider),
          eq(providerEventReceipts.deliveryId, deliveryId),
        ),
      )
      .limit(1);
    if (!existing || !samePayload(existing, input, payload)) {
      throw new McpToolError("provider delivery id belongs to contradictory terminal evidence");
    }
    if (input.exactTaskId && existing.taskId && existing.taskId !== input.exactTaskId) {
      throw new McpToolError("provider terminal receipt belongs to another task");
    }
    const [effect] = existing.ingressLifecycleEventId
      ? await tx
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, existing.taskId ?? ""),
              eq(taskEffects.effectKind, "provider_merge_reconcile"),
              eq(taskEffects.target, existing.id),
            ),
          )
          .limit(1)
      : [];
    return {
      receiptId: existing.id,
      taskId: existing.taskId,
      ingressLifecycleEventId: existing.ingressLifecycleEventId,
      effectId: effect?.id ?? null,
      claimedEffect: null,
      replayed: true,
      applied: existing.ingressLifecycleEventId !== null && existing.resolution !== "ignored",
      resolution: existing.resolution,
    };
  }

  // Pinned Archive arms repair after the receipt and its pinned effect are bound.
  if (!archive) await armProviderMergeRepair(tx, { receiptId: id });
  let resolved = await resolveTaskForReceipt(tx, input, payload);
  if (archive && resolved.taskId !== input.exactTaskId)
    throw new McpToolError("provider terminal archive task changed; retry");
  let cleanupOnly = input.cleanupOnly === true;
  const closeEvidence =
    input.eventKind === "pull_request_closed" && identity.repository
      ? {
          projectId: input.projectId,
          provider: input.provider,
          repository: identity.repository,
          number: payload.number,
          id: payload.providerPullRequestId,
          headBranch: payload.headBranch,
          occurredAt: new Date(payload.occurredAt),
        }
      : null;
  if (!resolved.taskId && !resolved.conflicted && closeEvidence) {
    const rows = await tx
      .select({ ledger: forgeSelfOperations, parentTaskId: tasks.parentTaskId })
      .from(forgeSelfOperations)
      .innerJoin(tasks, eq(tasks.id, forgeSelfOperations.taskId))
      .where(
        and(
          eq(tasks.projectId, input.projectId),
          eq(forgeSelfOperations.kind, "pr_close"),
          eq(forgeSelfOperations.target, String(payload.number)),
        ),
      );
    const matching = rows.filter(({ ledger }) => cleanupWitnessMatches(ledger, closeEvidence));
    const owners = [...new Set(matching.map(({ ledger }) => ledger.taskId))];
    if (owners.length === 1 && owners[0]) {
      resolved = {
        taskId: owners[0],
        parentTaskId: matching[0]?.parentTaskId ?? null,
        conflicted: false,
      };
      cleanupOnly = true;
    }
  }
  if (!resolved.taskId) {
    const resolution = resolved.conflicted ? "conflicted" : "unmatched";
    await tx
      .update(providerEventReceipts)
      .set({ resolution, resolvedAt: new Date() })
      .where(eq(providerEventReceipts.id, id));
    return {
      receiptId: id,
      taskId: null,
      ingressLifecycleEventId: null,
      effectId: null,
      claimedEffect: null,
      replayed: false,
      applied: false,
      resolution,
    };
  }

  if (
    input.eventKind === "pull_request_closed" &&
    (await hasActiveResultSettlement(tx, resolved.taskId))
  ) {
    await tx
      .update(providerEventReceipts)
      .set({ taskId: resolved.taskId, resolution: "ignored", resolvedAt: new Date() })
      .where(eq(providerEventReceipts.id, id));
    return {
      receiptId: id,
      taskId: resolved.taskId,
      ingressLifecycleEventId: null,
      effectId: null,
      claimedEffect: null,
      replayed: false,
      applied: false,
      resolution: "ignored",
    };
  }

  await acquireGoalChildEntry(tx, resolved.taskId, resolved.parentTaskId);

  const archiveTask = archive ? await lockTerminalTask(tx, resolved.taskId) : undefined;
  if (archive) {
    if (!archiveTask || archiveTask.projectId !== input.projectId)
      throw new McpToolError("provider terminal archive task changed; retry");
    if (
      !isDeepStrictEqual(
        taskRepositoryIdentity(await readTaskExecutionRepository(tx, archiveTask)),
        taskRepositoryIdentity(archive.repository),
      )
    )
      throw new TRPCError({
        code: "CONFLICT",
        message: "Task repository changed; reload and retry",
      });
    await archive.assertRequestEvidence(tx, archiveTask);
  }

  const duplicate = await repeatedMergeReceipt(
    tx,
    input,
    payload,
    resolved.taskId,
    id,
    !!archive && !archive.memberCommandId && !poll,
  );
  if (duplicate) {
    const ingressLifecycleEventId =
      duplicate.ingressEventType === "TaskRepositoryMergeObserved"
        ? duplicate.ingressLifecycleEventId
        : null;
    await tx
      .update(providerEventReceipts)
      .set({
        taskId: resolved.taskId,
        resolution: "ignored",
        resolvedAt: new Date(),
        ingressLifecycleSubjectKind: ingressLifecycleEventId ? "task" : null,
        ingressLifecycleEventId,
      })
      .where(eq(providerEventReceipts.id, id));
    return {
      receiptId: id,
      taskId: resolved.taskId,
      ingressLifecycleEventId,
      effectId: null,
      claimedEffect: null,
      replayed: false,
      applied: false,
      resolution: "ignored",
    };
  }
  const task = archiveTask ?? (await lockTerminalTask(tx, resolved.taskId));
  await options?.assertLockedTask?.(tx, task);
  if (closeEvidence && (await bindCleanupCloseReceipt(tx, resolved.taskId, closeEvidence))) {
    await tx
      .update(providerEventReceipts)
      .set({
        taskId: resolved.taskId,
        resolution: "ignored",
        resolvedAt: new Date(),
      })
      .where(eq(providerEventReceipts.id, id));
    return {
      receiptId: id,
      taskId: resolved.taskId,
      ingressLifecycleEventId: null,
      effectId: null,
      claimedEffect: null,
      replayed: false,
      applied: false,
      resolution: "ignored",
    };
  }
  if (cleanupOnly) {
    await tx
      .update(providerEventReceipts)
      .set({ resolution: "unmatched", resolvedAt: new Date() })
      .where(eq(providerEventReceipts.id, id));
    return {
      receiptId: id,
      taskId: null,
      ingressLifecycleEventId: null,
      effectId: null,
      claimedEffect: null,
      replayed: false,
      applied: false,
      resolution: "unmatched",
    };
  }
  const pinnedArchive = archive && {
    ...(poll ? { poll } : {}),
    ...(archive.memberCommandId ? { memberCommandId: archive.memberCommandId } : {}),
    ...(archive.request ? { request: archive.request } : {}),
    remoteId: archive.repository.ref.remoteId,
    accountId: archive.repository.ref.accountId,
    repository: {
      repoUrl: archive.repository.repoUrl,
      verifiedOwner: archive.repository.verifiedOwner,
    },
  };

  // Only explicit Archive overrides the optional conversation checkpoint.
  if (
    (!archive || archive.memberCommandId || poll) &&
    input.eventKind === "pull_request_merged" &&
    task?.executionPolicy.retention === "conversation" &&
    task.resultRequirement === "optional" &&
    task.deliveryCode === "required" &&
    !task.codeTarget
  ) {
    const [state] = await tx
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, resolved.taskId))
      .for("update")
      .limit(1);

    if (
      !state ||
      (state.phase !== "execute" && state.phase !== "assess") ||
      !payload.mergeCommitSha
    ) {
      await tx
        .update(providerEventReceipts)
        .set({ taskId: task.id, resolution: "ignored", resolvedAt: new Date() })
        .where(eq(providerEventReceipts.id, id));
      return {
        receiptId: id,
        taskId: task.id,
        ingressLifecycleEventId: null,
        effectId: null,
        claimedEffect: null,
        replayed: false,
        applied: false,
        resolution: "ignored",
      };
    }
    const replay = await loadTaskLifecycleReplay(tx, task.id);
    const reopened = replay.orderedEvents
      .filter((row) => row.payload.type === "TaskReopened" && replay.appliedEventIds.has(row.id))
      .at(-1);
    if (reopened && new Date(payload.occurredAt) <= reopened.createdAt) {
      await tx
        .update(providerEventReceipts)
        .set({ taskId: task.id, resolution: "ignored", resolvedAt: new Date() })
        .where(eq(providerEventReceipts.id, id));
      return {
        receiptId: id,
        taskId: task.id,
        ingressLifecycleEventId: null,
        effectId: null,
        claimedEffect: null,
        replayed: false,
        applied: false,
        resolution: "ignored",
      };
    }
    const intents = preallocateEffectIntents([
      {
        kind: "provider_merge_reconcile",
        target: id,
        payload: { mode: "receipt", receiptId: id, ...(pinnedArchive ? { pinnedArchive } : {}) },
      },
    ]);
    const [reconcileIntent] = intents;
    if (!reconcileIntent) throw new Error("provider reconcile intent is missing");
    const observed = await appendAndProjectTaskLifecycle<undefined>(tx, {
      taskId: task.id,
      dedupeKey: lifecycleDedupeKey(id),
      previousLifecycleEventId: LOCKED_TASK_LIFECYCLE_HEAD,
      source: "system",
      payload: {
        type: "TaskRepositoryMergeObserved",
        cycle: state.cycle,
        sourceReceiptId: id,
        provider: input.provider,
        providerPullRequestId: payload.providerPullRequestId,
        headBranch: payload.headBranch,
        terminalHeadSha: payload.terminalHeadSha,
        mergeSha: payload.mergeCommitSha,
      },
      lockOwners: (ownerTx) => readLifecycleOwnerIds(ownerTx, task.id, state.cycle),
      onApplied: async (ownerTx, event) => {
        await armLifecycleEffects(
          ownerTx,
          { taskId: task.id, lifecycleEventId: event.id, originCycle: state.cycle },
          intents,
        );
        await ownerTx
          .update(providerEventReceipts)
          .set({
            taskId: task.id,
            ingressLifecycleSubjectKind: "task",
            ingressLifecycleEventId: event.id,
          })
          .where(eq(providerEventReceipts.id, id));
        return { value: undefined, taskViewsChanged: true };
      },
    });
    if (!observed.applied) throw new McpToolError("conversation merge ingress is stale");
    return {
      receiptId: id,
      taskId: task.id,
      ingressLifecycleEventId: observed.event.id,
      effectId: reconcileIntent.id,
      claimedEffect: await leaseArmedEffectInTransaction(tx, reconcileIntent.id),
      replayed: false,
      applied: true,
      resolution: "pending",
    };
  }

  const [receiptRow] = inserted;
  const memberValidationCancellation =
    input.eventKind === "pull_request_merged" && receiptRow
      ? await cancelValidationForMemberMerge(tx, {
          receipt: { ...receiptRow, taskId: resolved.taskId },
          payload,
        })
      : null;
  const terminalIdentity = {
    heldTask: task,
    participantUserId: input.participantUserId,
    commandId: commandId(id),
    ingress: "git_webhook" as const,
    eagerDevNotification: false,
    effects: [
      {
        kind: "provider_merge_reconcile" as const,
        target: id,
        payload: {
          mode: "receipt" as const,
          receiptId: id,
          ...(pinnedArchive ? { pinnedArchive } : {}),
        },
      },
    ],
  };
  const closed =
    input.eventKind === "pull_request_merged"
      ? await claimTaskCloseTransition(tx, resolved.taskId, {
          ...terminalIdentity,
          status: "completed",
          cause: "pr_merged",
          providerOccurredAt: new Date(payload.occurredAt),
        })
      : await claimTaskCloseTransition(tx, resolved.taskId, {
          ...terminalIdentity,
          status: "cancelled",
          cause: "pr_closed",
          providerOccurredAt: new Date(payload.occurredAt),
        });
  if (!closed) throw new McpToolError("provider terminal lifecycle owner could not be claimed");
  await archive?.afterClose?.(tx);
  const [terminalEvent] = await tx
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.taskId, resolved.taskId), eq(events.dedupeKey, lifecycleDedupeKey(id))))
    .limit(1);
  if (!terminalEvent) throw new Error("provider terminal lifecycle event is missing");
  const [effect] = await tx
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, resolved.taskId),
        eq(taskEffects.effectKind, "provider_merge_reconcile"),
        eq(taskEffects.target, id),
      ),
    )
    .limit(1);
  await tx
    .update(providerEventReceipts)
    .set({
      taskId: resolved.taskId,
      ingressLifecycleSubjectKind: "task",
      ingressLifecycleEventId: terminalEvent.id,
      ...(!effect ? { resolution: "ignored" as const, resolvedAt: new Date() } : {}),
    })
    .where(eq(providerEventReceipts.id, id));
  await armProviderMergeRepair(tx, { receiptId: id });
  const memberCancellation = memberValidationCancellation ? { memberValidationCancellation } : {};
  if (!effect) {
    return {
      ...memberCancellation,
      receiptId: id,
      taskId: resolved.taskId,
      ingressLifecycleEventId: terminalEvent.id,
      effectId: null,
      claimedEffect: null,
      replayed: false,
      applied: false,
      resolution: "ignored",
    };
  }
  const mergeSha = fullGitShaSchema.safeParse(payload.mergeCommitSha?.toLowerCase());
  if (input.eventKind === "pull_request_merged" && mergeSha.success && identity.repository) {
    await tx
      .insert(codeOwnershipRecords)
      .values({
        accountId: identity.accountId,
        host: identity.repository.host,
        forgeRepoId: identity.repository.forgeRepoId,
        commitSha: mergeSha.data,
        kind: "merge",
        refName: null,
        taskId: resolved.taskId,
        evidenceRef: id,
      })
      .onConflictDoNothing();
  }
  return {
    ...memberCancellation,
    receiptId: id,
    taskId: resolved.taskId,
    ingressLifecycleEventId: terminalEvent.id,
    effectId: effect.id,
    claimedEffect: await leaseArmedEffectInTransaction(tx, effect.id),
    replayed: false,
    applied: true,
    resolution: "pending",
  };
}

export async function ingestProviderTerminalEvent(
  db: AppDb,
  input: ProviderTerminalIngressInput,
  options?: ProviderTerminalIngressOptions,
): Promise<ProviderTerminalIngressResult> {
  let collected = false as boolean;
  const result = await withTerminalLeaseNotificationTransaction(db, async (tx) => {
    const ingested = await ingestInTransaction(tx, input, options);
    // Inside a collected root commit the ingest publishes in that commit's group.
    collected = collectPostcommitPublication(
      tx,
      `task-entity:${ingested.taskId ?? "none"}:zz-publish:provider-terminal:${ingested.receiptId}`,
      (root) => publishProviderTerminalChanges(root, input, ingested),
    );
    return ingested;
  });
  if (!collected) await publishProviderTerminalChanges(db, input, result);
  await runProviderTerminalFollowups(db, result);
  return result;
}

/** Publish the committed ingest, then run its notice and effect follow-ups. */
export async function publishProviderTerminalResult(
  db: AppDb,
  input: ProviderTerminalIngressInput,
  result: ProviderTerminalIngressResult,
): Promise<void> {
  await publishProviderTerminalChanges(db, input, result);
  await runProviderTerminalFollowups(db, result);
}

async function publishProviderTerminalChanges(
  db: AppDb,
  input: ProviderTerminalIngressInput,
  result: ProviderTerminalIngressResult,
): Promise<void> {
  const cancellation = result.memberValidationCancellation;
  if (cancellation && result.taskId) {
    for (const row of cancellation.events) await publishInsertedTaskEvent(db, row);
    await publishValidationCancellationOwnerTasks(db, cancellation.validatorTaskIds, [
      result.taskId,
    ]);
  }
  if (result.taskId && !result.replayed && result.applied) {
    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId: result.taskId,
      projectId: input.projectId,
      signals: [{ tag: "taskChanged" }, { tag: "taskListChanged" }],
      slices: ["results"],
      entitySources: ["task_results", "provider_event_receipts"],
    });
  }
}

async function runProviderTerminalFollowups(
  db: AppDb,
  result: ProviderTerminalIngressResult,
): Promise<void> {
  if (result.memberValidationCancellation && result.taskId) {
    await dispatchValidationCancellationNotices(db, result.taskId);
  }
  if (result.claimedEffect) {
    await runEffectSweep(db, { claimedEffects: [result.claimedEffect] });
  } else if (result.effectId) {
    await runEffectSweep(db, {
      kinds: NORMAL_RUNTIME_EFFECT_KINDS,
      effectIds: [result.effectId],
      limit: 1,
    });
  }
}

function providerStatusDeliveryId(commandRowId: string): string {
  return `provider-status:${commandRowId}`;
}

/**
 * The member merge command's stored provider-status receipt, if an earlier
 * merged status read ingested one. Each status read stamps its own
 * `occurredAt`, and the delivery id is fixed per command, so a retry ingests
 * with the stored receipt's `occurredAt`. The payload hash then matches and
 * ingress replays that receipt. Any other change to the merge evidence still
 * hashes differently and conflicts.
 */
export async function loadProviderStatusReceipt(
  db: AppDb,
  input: { projectId: string; provider: GitProvider; commandRowId: string },
): Promise<{ id: string; occurredAt: Date } | null> {
  const [receipt] = await db
    .select({
      id: providerEventReceipts.id,
      eventKind: providerEventReceipts.eventKind,
      eventPayload: providerEventReceipts.eventPayload,
    })
    .from(providerEventReceipts)
    .where(
      and(
        eq(providerEventReceipts.projectId, input.projectId),
        eq(providerEventReceipts.provider, input.provider),
        eq(providerEventReceipts.deliveryId, providerStatusDeliveryId(input.commandRowId)),
      ),
    )
    .limit(1);
  if (!receipt) return null;
  const payload = parseProviderEventPayload(receipt.eventKind, receipt.eventPayload);
  return { id: receipt.id, occurredAt: new Date(payload.occurredAt) };
}

export function providerStatusTerminalInput(input: {
  repository?: ProviderTerminalRepository | null;
  projectId: string;
  provider: GitProvider;
  commandRowId: string;
  taskId: string;
  providerPullRequestId: string;
  number: number;
  headBranch: string;
  terminalHeadSha: string;
  mergeCommitSha: string | null;
  occurredAt: Date;
  /** Defaults to the member-merge namespace; other status reads name their own. */
  deliveryId?: string;
  state?: "merged" | "closed";
}): ProviderTerminalIngressInput {
  const eventKind = input.state === "closed" ? "pull_request_closed" : "pull_request_merged";
  const eventPayload = parseProviderEventPayload(eventKind, {
    providerPullRequestId: input.providerPullRequestId,
    number: input.number,
    headBranch: input.headBranch,
    terminalHeadSha: input.terminalHeadSha,
    mergeCommitSha: input.mergeCommitSha,
    occurredAt: input.occurredAt.toISOString(),
  });
  const payloadHash = createHash("sha256").update(JSON.stringify(eventPayload)).digest("hex");
  return {
    projectId: input.projectId,
    provider: input.provider,
    deliveryId: input.deliveryId ?? providerStatusDeliveryId(input.commandRowId),
    payloadHash,
    eventKind,
    eventPayload,
    exactTaskId: input.taskId,
    repository: input.repository,
  };
}
