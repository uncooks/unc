import { dbNow, dbNowPlus } from "@/server/db/sql-clock";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { agentDataRemovals } from "@/server/db/schema";
import { requestAgentDataRemoval, removalPending } from "@/server/engine/agent-data-removal";
import { settleAgentDataRemoval } from "@/server/engine/agent-data-removal-settlement";
import { defaultProjectRemote, retireProjectRemote } from "@/server/git/project-remotes";
import type { Tx } from "@/server/task-state/tx";
import { handleRepositoryLineageProbe } from "@/server/engine/results/repository-lineage-probe";
import { insertChildAdmission } from "@/server/engine/child-admissions";
import { mcpAcceptCollabChild } from "@/server/engine/collab-child-tools";
import { deliverChildStatusNotice } from "@/server/engine/child-status-notice";
import { projectLinks } from "@/server/db/schema";
import { formatResultAttemptRef, formatTaskRef } from "@/lib/unc-ref";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { EFFECT_HANDLERS, type EffectHandlerResult } from "@/server/task-state/effects/routing";
import { must } from "../helpers/assert";
import { assertReservedMemberMerge } from "../helpers/member-merge";
import { seedCompletedResultPublication } from "../helpers/completed-result-publication";
import { seedProjectGitToken } from "../helpers/secrets";
import { createSqlStatementCounter } from "../helpers/sql-budget";
import { instrumentPgliteStatements } from "../helpers/db";
import { clearExternalFailureCauses } from "@/server/external-failure";
import { externalFailureCauses } from "@/server/db/schema";
import { currentRuntimeConnectionMock } from "../helpers/runtime-connection-mocks";
import * as connection from "@/server/runtime/connection";
import * as commands from "@/server/runtime/commands";
import { checkedSpyOn } from "../helpers/runtime-command-mocks";
import { mcpSetTaskProgress } from "@/server/engine/goal-tools";
import { seedAcceptedResult } from "../helpers/result-fixtures";
import {
  resolveDocumentGoalContext,
  stageProposalsAtGoalInTransaction,
} from "@/server/engine/goal-document-staging";
import {
  MERGEABILITY_PROBE_INTERVAL_MS,
  mergeabilityEpisode,
  withMergeabilityHead,
  withoutProbeLimit,
} from "@/server/engine/mergeability-state";
import {
  effectLeaseRemainingMs,
  effectRetryClock,
  shortenEffectLease,
} from "../helpers/effect-retry-clock";
import { FIXTURE_GIT_ROUTE, seedVerifiedGitCoordinator } from "../helpers/verified-git-execution";

import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { hasRuntimeDueWork } from "@/server/runtime/idle";
import { RuntimeRequiredError } from "@/server/git/runtime-required";
import { runtimeRepositoryDemandSql } from "@/server/runtime/repository-reach";
import { acceptRuntimeCommand, runSendBoundary } from "../helpers/runtime-command-mocks";
import { loadResultAcceptor } from "@/server/engine/results/acceptor";
import { PINNED_GITLAB_CI, RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { sweepObsoleteValidationRounds } from "@/server/engine/validation-cancellation-repair";
import {
  expectProducedNotification,
  notificationRow,
  subscribeTestNotifications,
} from "../helpers/notifications";
import {
  subjectHolds,
  withNotificationPublicationTransaction,
} from "@/server/notifications/notifications";
import {
  cancelOpenResultInTransaction,
  cancelPriorCycleOpenResultInTransaction,
} from "@/server/engine/results/cancellation";
import {
  decideFinding,
  updateFinding,
  closeOrdinaryFindingsOnAcceptance,
  closeOrdinaryFindingsForBudgetExhaustion,
  settleFindingsOnOwnerAcceptance,
} from "@/server/engine/findings";
import { createHash } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ulid } from "ulid";
import { formatDocumentRevisionRef, parseDocumentTaskRefSource } from "@/lib/unc-ref";
import { isJsonObject } from "@/lib/json-value";
import { RESULT_DOCUMENTS_REQUIRE_REPOSITORY_MERGE_MESSAGE } from "@/lib/result-command-attempt";

import { getDb, type AppDb } from "@/server/db/client";
import {
  agents,
  artifacts,
  canvasSyncRequests,
  documentBindings,
  documentKinds,
  documentObservations,
  documentProposals,
  goalDocumentHeads,
  documents,
  events,
  integrationEntities,
  integrationOutbox,
  pendingAgentInputs,
  projects,
  providerEventReceipts,
  integrationInbox,
  integrationInboxDeliveries,
  forgeSelfOperations,
  resultAttemptPublications,
  resultAttempts,
  resultItems,
  resultMemberMergeCommands,
  resultReviews,
  runtimes,
  slackCanvasPublishRequests,
  slackResultCardProjections,
  slackResultCardRenders,
  taskEffects,
  taskResults,
  taskStates,
  projectGitRemotes,
  tasks,
  userNotifications,
  validationFindings,
  validationRounds,
  validations,
} from "@/server/db/schema";
import { flushBackgroundWork } from "@/server/engine/background";
import {
  createDocumentProposal,
  documentProposalMutationCommand,
  updateDocumentProposal,
} from "@/server/engine/document-proposals";
import { createDocumentAsHuman, saveDocumentAsHuman } from "@/server/engine/documents";

import { prepareResultDocumentPublicationChoices } from "@/server/engine/results/document-publication";
import type { ResultDocumentPublicationRef } from "@/server/engine/results/document-publication";
import {
  loadPostmergeResultDocumentRepairForCurrentCycle,
  loadRecordedResultDocumentRepair,
} from "@/server/engine/results/document-repair";
import {
  acceptResultAsMember,
  loadMemberResultDecisionActions,
} from "@/server/engine/results/member-decision";
import {
  acceptAndMergeResultInTransaction,
  acceptAndMergeResult as admitMemberMerge,
  handleResultMemberMergeEffect,
  MEMBER_MERGE_CLOSED_UNMERGED,
  MERGE_RACE_RETRY_LIMIT,
  abandonMemberMergeClaim,
} from "@/server/engine/results/member-merge";
import { handleResultDocumentApplyEffect } from "@/server/engine/results/provider-document-application";
import { recoverResultDocumentApplication } from "@/server/engine/results/document-application-owner";
import {
  PROVIDER_RECEIPT_RECONCILE_REVIVED,
  runProviderMergeBindingRepair,
} from "@/server/engine/results/provider-merge-binding-repair";
import {
  handleProviderMergeReconcileEffect,
  loadCurrentPublicationIntent,
  settleMemberMergeFromProviderReview,
} from "@/server/engine/results/provider-merge-reconciliation";
import { ingestProviderTerminalEvent } from "@/server/engine/results/provider-terminal";
import { readTaskExecutionRepository } from "@/server/git/task-repository";
import {
  acceptResultAttempt,
  maybeAutoAcceptResultAttempt,
  requestResultChangesAs,
} from "@/server/engine/results/review";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { loadTaskResultViews } from "@/server/engine/results/task-view";
import { reopenCompletedTaskForAgent } from "@/server/engine/review";

import { ValidationCancellationConflictError } from "@/server/engine/validation-rounds";
import { runValidationCancellation } from "../helpers/validation-cancellation";
import {
  GitProviderError,
  GitProviderMergeRacedError,
  GitProviderMergeRefusedError,
  GitProviderMergeTargetChangedError,
  GitProviderRateLimitedError,
} from "@/server/git/errors";
import { pinnedProvider } from "@/server/git/remote-credentials";
import { RuntimeGitProvider } from "@/server/git/provider";
import { ingestAndDrainForgeFacts } from "../helpers/forge-routing";
import { admitEvidence } from "@/server/integrations/forge/ci-demand";
import { createForgeMachine } from "@/server/integrations/forge/machine";
import { createForgeMachineJobs } from "@/server/integrations/forge/machine-jobs";
import { executeDueWorkItem } from "@/server/scheduler/due-work";
import { runResultCardProjectionRefreshSweep } from "@/server/integrations/slack/result-card-projections";
import { setSlackRoutingClientFactory } from "@/server/integrations/slack/routing-provider";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";

import { sendRuntimeCommand } from "@/server/runtime/commands";

import type { ClaimEffectsOptions } from "@/server/task-state/effects/claim";
import {
  claimEffects as claimEffectsAt,
  type ClaimedTaskEffect,
} from "@/server/task-state/effects/claim";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import { resolveTaskState } from "@/server/task-state/resolve";
import { bindTaskToSlackConversation, seedSlackIntegration } from "../helpers/slack";
import { createFakeSlackClient, resultCardStatusOf } from "../helpers/fake-slack";
import {
  buildMcpSession,
  childStatusEffects,
  mcpTaskState,
  scaffoldTask,
  updateTaskPolicy,
} from "../helpers/fixtures";
import type { ScaffoldResult } from "../helpers/fixtures";

import { runCoreResultCardPass } from "../helpers/slack-review-capability";
import {
  seedPendingDecisionFinding,
  seedValidationFinding,
  seedValidationRound,
} from "../helpers/validation-v2-schema";
import { settleReservedMemberMerge as acceptAndMergeResult } from "../helpers/member-merge";
import { claimDueRows, completeDueRow } from "@/server/scheduler/due-work";
import { providerMergeRepairColumns } from "@/server/scheduler/due-work-jobs";
import { armProviderMergeRepair } from "@/server/scheduler/due-work-producers";
import { failEffect, killEffect } from "@/server/task-state/effects/lease";
import { rollbackBeforeCommit } from "../helpers/rollback-before-commit";

import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { registerUiTaskSubscriber, resetUiHubForTests } from "@/server/ui/hub";
import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";
class MockWebSocket {
  readyState = 1;
  sentMessages: string[] = [];
  send(data: string): void {
    this.sentMessages.push(data);
  }
}

vi.mock("@/server/runtime/connection", { spy: true });
const productionCreateGitProvider = vi.hoisted(() => vi.fn<typeof pinnedProvider>());
vi.mock("@/server/git/remote-credentials", { spy: true });
// Passthrough, so a test can hold the webhook's inline sweep and run the
// reconcile effect itself.
vi.mock("@/server/task-state/effects/dispatcher", { spy: true });
// Passthrough, so a test can make one ingress fail on a busy validation owner.
vi.mock("@/server/engine/results/provider-terminal", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });

const occurredAt = "2026-09-06T06:00:00.000Z";

/**
 * The reconcile effect terminal ingress leased in its own transaction and
 * handed to the inline sweep a test skipped with a mocked result.
 */
function skippedInlineReconcile(): ClaimedTaskEffect {
  const effect = vi
    .mocked(runEffectSweep)
    .mock.calls.flatMap(([, deps]) => deps?.claimedEffects ?? [])
    .findLast((claimed) => claimed.effectKind === "provider_merge_reconcile");
  if (!effect) throw new Error("leased merge reconciliation effect missing");
  return effect;
}

async function seedPublishedResult(
  db: AppDb,
  n: number,
  beforeSubmission?: (seeded: ScaffoldResult) => Promise<string[]>,
  provider: "github" | "gitlab" = "github",
) {
  const repoUrl = provider === "github" ? FIXTURE_GIT_ROUTE.repoUrl : "https://gitlab.example/o/r";
  const seeded = await scaffoldTask(db, {
    withWorker: false,
    taskNumber: 4100 + n,
    taskSlug: `receipt-result-${String(n)}`,
    coordinatorState: "working",
    repository: { repoUrl, forgeRepoId: "7" },
  });
  await seedVerifiedGitCoordinator(db, seeded, {
    repoUrl,
    verifiedOwner: { provider, forgeOrigin: new URL(repoUrl).origin, repositoryId: "7" },
  });
  await seedProjectGitToken(db, seeded);
  await updateTaskPolicy(db, seeded.taskId, {
    deliveryCode: "required",
    resultRequirement: "required",
    validationEffort: "off",
  });
  const runtime = await createTestRuntime(db, { accountId: seeded.accountId });
  await db
    .update(runtimes)
    .set({
      capabilities: [
        ...PINNED_GITLAB_CI,
        "repository-bound-reads-v1",
        "pinned-merge-v1",
        "pinned-lineage-v1",
      ],
    })
    .where(eq(runtimes.id, runtime.runtimeId));
  await connectTestRuntime(db, runtime.runtimeId);
  const branch = `receipt-branch-${String(n)}`;
  const submittedHeadSha = n.toString(16).padStart(40, "1").slice(-40);
  await db
    .update(agents)
    .set({ runtimeId: runtime.runtimeId, branchName: branch })
    .where(eq(agents.id, seeded.coordinator.id));
  await db.insert(artifacts).values({
    ...(await allocateProjectArtifactSerial(db, seeded.taskId)),
    id: ulid(),
    taskId: seeded.taskId,
    agentId: seeded.coordinator.id,
    type: "commit",
    title: "Result head",
    refData: { sha: submittedHeadSha, branch, message: "Result head" },
  });
  const include = (await beforeSubmission?.(seeded)) ?? [];
  const attempt = await commitResultSubmission(db, {
    taskId: seeded.taskId,
    projectId: seeded.projectId,
    coordinatorAgentId: seeded.coordinator.id,
    executionGeneration: 0,
    expectedCycle: 1,
    request: { commandId: `submit-${String(n)}`, summary: "Published Result", include },
    repository: {
      kind: "repository_snapshot",
      branch,
      headSha: submittedHeadSha,
      provider,
      prNumber: null,
      prUrl: null,
      mergeCommitSha: null,
      providerReceipt: { state: "open" },
    },
  });
  const [item] = await db
    .select()
    .from(resultItems)
    .where(
      and(
        eq(resultItems.attemptId, attempt.attemptId),
        eq(resultItems.registeredType, "repository_snapshot"),
      ),
    )
    .limit(1);
  if (!item) throw new Error("primary item missing");
  const publicationId = ulid();
  const providerPullRequestId = String(9000 + n);
  const number = 5100 + n;
  const url =
    provider === "github" ? `${repoUrl}/pull/${number}` : `${repoUrl}/-/merge_requests/${number}`;
  await seedCompletedResultPublication(db, {
    id: publicationId,
    projectId: seeded.projectId,
    taskId: seeded.taskId,
    resultId: attempt.resultId,
    attemptId: attempt.attemptId,
    primaryItemId: item.id,
    provider,
    providerPullRequestId,
    providerPullRequestNumber: number,
    providerPullRequestUrl: url,
    baseBranch: "main",
    headBranch: branch,
    submittedHeadSha,
    createdAt: new Date("2026-09-06T05:00:00.000Z"),
  });
  const [settings] = await db.select().from(projects).where(eq(projects.id, seeded.projectId));
  const project = {
    ...must(settings, "project missing"),
    repoUrl,
    gitProvider: provider,
    forgeRepoId: "7",
    exactTaskId: seeded.taskId,
    exactPublicationId: publicationId,
    defaultBranch: "main",
  };
  return {
    seeded,
    project,
    attempt,
    item,
    publicationId,
    providerPullRequestId,
    prNumber: number,
    branch,
    submittedHeadSha,
  };
}

/**
 * A resubmission: a second attempt under the same Result, published to the same
 * PR and head branch and therefore a second reconciliation candidate. Ancestry
 * is only consulted when more than one candidate survives the terminal-head
 * match, so a single-publication fixture cannot exercise it. One publication per
 * (attempt, primary item) is enforced, which is why this needs a fresh attempt.
 */
async function addNewerPublication(
  db: AppDb,
  f: Awaited<ReturnType<typeof seedPublishedResult>>,
  submittedHeadSha: string,
) {
  const publishedAt = new Date("2026-09-06T05:30:00.000Z");
  const [firstAttempt] = await db
    .select()
    .from(resultAttempts)
    .where(eq(resultAttempts.id, f.attempt.attemptId))
    .limit(1);
  if (!firstAttempt) throw new Error("seeded attempt missing");
  const attemptId = ulid();
  await db.insert(resultAttempts).values({
    ...firstAttempt,
    id: attemptId,
    attemptNumber: firstAttempt.attemptNumber + 1,
    commandId: `submit-newer-${attemptId}`,
    submittedAt: publishedAt,
    updatedAt: publishedAt,
  });
  const itemId = ulid();
  await db.insert(resultItems).values({
    ...f.item,
    id: itemId,
    attemptId,
    snapshotHeadSha: submittedHeadSha,
  });
  // Mirror what a real resubmission leaves behind: the superseded attempt is in
  // a resubmittable state and the Result points at the new one. Without this the
  // fallback can select an attempt that is not `currentAttemptId`, and the
  // acceptance columns this reconciliation exists to write are never reached.
  await db
    .update(resultAttempts)
    .set({ state: "changes_requested" })
    .where(eq(resultAttempts.id, f.attempt.attemptId));
  await db
    .update(taskResults)
    .set({ currentAttemptId: attemptId, updatedAt: publishedAt })
    .where(eq(taskResults.id, f.attempt.resultId));
  const publicationId = ulid();
  const prNumber = 5100 + f.seeded.taskNumber - 4100;
  await db.insert(resultAttemptPublications).values({
    id: publicationId,
    projectId: f.seeded.projectId,
    taskId: f.seeded.taskId,
    resultId: f.attempt.resultId,
    attemptId,
    primaryItemId: itemId,
    provider: "github",
    providerPullRequestId: f.providerPullRequestId,
    providerPullRequestNumber: prNumber,
    providerPullRequestUrl: `https://github.com/o/r/pull/${String(prNumber)}`,
    baseBranch: "main",
    headBranch: f.branch,
    submittedHeadSha,
    publicationCommandId: `publish-newer-${publicationId}`,
    createdAt: publishedAt,
  });
  return publicationId;
}

/**
 * The binding-repair job serves merged rows that still hold an open Result
 * with a stale binding. Merge settlement cancels such a Result when its
 * publication is unrecoverable, so the fixture restores the open state before
 * advancing the dead publication's stage.
 */
async function restoreStaleBindingOpenResult(
  db: AppDb,
  current: { attempt: { resultId: string; attemptId: string } },
) {
  await db
    .update(resultAttempts)
    .set({ state: "submitted" })
    .where(eq(resultAttempts.id, current.attempt.attemptId));
  await db
    .update(taskResults)
    .set({ state: "open" })
    .where(eq(taskResults.id, current.attempt.resultId));
}

async function addUnpublishedCurrentAttempt(
  db: AppDb,
  f: Awaited<ReturnType<typeof seedPublishedResult>>,
  input: {
    submittedHeadSha: string;
    include?: string[];
    state?: "pending" | "dead";
    stage?:
      | "intent"
      | "push_reconciliation"
      | "pr_lookup"
      | "create_dispatched"
      | "ambiguous_reconciliation"
      | "finalize";
  },
) {
  const submittedAt = new Date("2026-09-06T05:30:00.000Z");
  await db
    .update(resultAttempts)
    .set({ state: "changes_requested" })
    .where(eq(resultAttempts.id, f.attempt.attemptId));
  await db
    .update(taskStates)
    .set({ phase: "execute", assessMode: "none" })
    .where(eq(taskStates.taskId, f.seeded.taskId));
  await db.insert(artifacts).values({
    ...(await allocateProjectArtifactSerial(db, f.seeded.taskId)),
    id: ulid(),
    taskId: f.seeded.taskId,
    agentId: f.seeded.coordinator.id,
    type: "commit",
    title: "Replacement Result head",
    refData: {
      sha: input.submittedHeadSha,
      branch: f.branch,
      message: "Replacement Result head",
    },
  });
  const attempt = await commitResultSubmission(db, {
    taskId: f.seeded.taskId,
    projectId: f.seeded.projectId,
    coordinatorAgentId: f.seeded.coordinator.id,
    executionGeneration: 0,
    expectedCycle: 1,
    request: {
      commandId: `submit-unpublished-${input.submittedHeadSha}`,
      summary: "Current unpublished Result",
      include: input.include ?? [],
    },
    repository: {
      kind: "repository_snapshot",
      branch: f.branch,
      headSha: input.submittedHeadSha,
      provider: "github",
      prNumber: null,
      prUrl: null,
      mergeCommitSha: null,
      providerReceipt: { state: "open" },
    },
  });
  const [item] = await db
    .select()
    .from(resultItems)
    .where(
      and(
        eq(resultItems.attemptId, attempt.attemptId),
        eq(resultItems.registeredType, "repository_snapshot"),
      ),
    );
  const [effect] = await db
    .select()
    .from(taskEffects)
    .where(
      and(eq(taskEffects.effectKind, "result_publish"), eq(taskEffects.target, attempt.attemptId)),
    );
  if (!item || !effect) throw new Error("unpublished attempt evidence missing");
  const originId = effect.originKey.slice("lifecycle:".length);
  await db
    .update(resultAttempts)
    .set({ submittedAt, updatedAt: submittedAt })
    .where(eq(resultAttempts.id, attempt.attemptId));
  await db.update(events).set({ createdAt: submittedAt }).where(eq(events.id, originId));
  await db
    .update(taskEffects)
    .set({
      state: input.state ?? "dead",
      resultPublishStage: input.stage ?? "push_reconciliation",
      createdAt: submittedAt,
      updatedAt: submittedAt,
      leaseToken: null,
      leaseExpiresAt: null,
      lastError: input.state === "pending" ? null : "Result publication owner is stale",
    })
    .where(eq(taskEffects.id, effect.id));
  return {
    ...f,
    attempt,
    item,
    publicationEffectId: effect.id,
    submittedHeadSha: input.submittedHeadSha,
  };
}

/** Answers `InspectGitMerge` affirmatively for exactly one candidate head. */
function mockAncestryFor(ancestorSha: string, terminalHeadSha: string) {
  vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
    await runSendBoundary(args);
    const command = args[1];
    const ack = {
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "commandAck",
      commandId: ulid(),
      accepted: true,
    } as const;
    if (command.type !== "InspectGitMerge") return Promise.resolve(ack);
    const submittedSha = command.submittedSha;
    return Promise.resolve({
      ...ack,
      result: {
        submittedSha,
        acceptedHeadSha: terminalHeadSha,
        mergeCommitSha: "c".repeat(40),
        parentShas: [submittedSha, terminalHeadSha],
        submittedIsAncestor: submittedSha === ancestorSha,
        acceptedIsAncestorOfMerge: true,
      },
    });
  });
}

const claimEffects = async (db: AppDb, options: ClaimEffectsOptions) =>
  claimEffectsAt(db, { ...options, now: options.now ?? (await effectRetryClock(db, options)) });

async function runProbeLane(db: AppDb, taskId: string) {
  const hosts = await db.select().from(runtimes);
  const localSessions = hosts.map((host) => ({
    runtimeId: host.id,
    connectionId: `test:${host.id}`,
    activeConnectionSeq: 1,
  }));
  for (const session of localSessions)
    await db
      .update(runtimes)
      .set({
        status: "connected",
        activeConnectionId: session.connectionId,
        activeConnectionSeq: 1,
        connectionLeaseAt: new Date(),
      })
      .where(eq(runtimes.id, session.runtimeId));
  const probes = await db
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, taskId),
        eq(taskEffects.effectKind, "repository_lineage_probe"),
        eq(taskEffects.state, "pending"),
      ),
    );
  if (probes.length === 0) return;
  return runEffectSweep(db, {
    lane: "runtime",
    localSessions,
    effectIds: probes.map((probe) => probe.id),
    limit: 10,
  });
}

async function finishLineage(db: AppDb, taskId: string) {
  for (let i = 0; i < 4; i++) {
    const pending = await db
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, taskId),
          inArray(taskEffects.effectKind, ["repository_lineage_probe", "provider_merge_reconcile"]),
          eq(taskEffects.state, "pending"),
        ),
      );
    if (pending.length === 0) return;
    for (const effect of pending)
      await rearmEffect(db, effect.id, { predicate: eq(taskEffects.state, "pending") });
    await runProbeLane(db, taskId);
    const parents = await db
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, taskId),
          eq(taskEffects.effectKind, "provider_merge_reconcile"),
          eq(taskEffects.state, "pending"),
        ),
      );
    if (parents.length)
      await runEffectSweep(db, {
        lane: "db",
        effectIds: parents.map((parent) => parent.id),
        limit: 10,
      });
  }
}

function terminal(
  f: Awaited<ReturnType<typeof seedPublishedResult>>,
  action: "merged" | "closed",
  headSha = f.submittedHeadSha,
) {
  return {
    action,
    prNumber: f.prNumber,
    deliveryId: `delivery-${action}-${f.publicationId}`,
    payloadHash: action === "merged" ? "a".repeat(64) : "b".repeat(64),
    providerPullRequestId: f.providerPullRequestId,
    headBranch: f.branch,
    terminalHeadSha: headSha,
    mergeCommitSha: action === "merged" ? "c".repeat(40) : null,
    occurredAt,
  } as const;
}

type TerminalFixtureProject = Awaited<ReturnType<typeof seedPublishedResult>>["project"] & {
  /** Historical Archive receipts can predate the optional request witness. */
  historicalArchive?: boolean;
  artifactId?: string;
};

async function terminalIngressWitness(
  db: AppDb,
  project: TerminalFixtureProject,
  input: Parameters<typeof ingestProviderTerminalEvent>[1],
) {
  const task = must(
    (await db.select().from(tasks).where(eq(tasks.id, project.exactTaskId)))[0],
    "missing terminal fixture task",
  );
  const repository = await readTaskExecutionRepository(db, task);
  if (repository.kind !== "pinned") throw new Error("missing terminal fixture pin");
  const designation = must(
    (
      await db
        .select()
        .from(resultAttemptPublications)
        .where(
          and(
            eq(resultAttemptPublications.id, project.exactPublicationId),
            eq(resultAttemptPublications.taskId, task.id),
          ),
        )
    )[0],
    "missing terminal fixture designation",
  );
  const [journal] = await db
    .select({ id: forgeSelfOperations.id })
    .from(forgeSelfOperations)
    .where(
      and(
        eq(forgeSelfOperations.taskId, task.id),
        eq(forgeSelfOperations.target, designation.headBranch),
        sql`${forgeSelfOperations.prEvidence} #>> '{request,id}' = ${designation.providerPullRequestId}`,
      ),
    );
  // A poll only settles its designated head. Advanced heads require an
  // explicit participant Archive and a journal-bound lineage check.
  const advance =
    input.eventKind === "pull_request_merged" &&
    (input.eventPayload.terminalHeadSha !== designation.submittedHeadSha ||
      designation.createdAt > new Date(input.eventPayload.occurredAt));
  const deliveryId = advance
    ? `provider-status:archive:${task.id}:${input.deliveryId}`
    : "provider-status:poll:" + input.deliveryId;
  const pin = {
    repository,
    request: {
      url: designation.providerPullRequestUrl,
      baseBranch: designation.baseBranch,
      journalId: must(journal, "missing publication journal").id,
    },
    assertRequestEvidence: async (tx: Tx) => {
      const [current] = await tx
        .select()
        .from(resultAttemptPublications)
        .where(eq(resultAttemptPublications.id, designation.id));
      expect(current).toEqual(designation);
    },
  };
  return {
    input: {
      ...input,
      deliveryId,
      exactTaskId: task.id,
      ...(advance ? { participantUserId: must(task.createdBy, "missing archive actor") } : {}),
    },
    options: advance
      ? {
          archiveTaskPin: project.historicalArchive
            ? { repository, assertRequestEvidence: pin.assertRequestEvidence }
            : pin,
        }
      : {
          pollTaskPin: {
            ...pin,
            poll: {
              deliveryId,
              artifactId: project.artifactId ?? null,
              designationId: designation.id,
            },
          },
        },
  };
}

/** Exercise the receipt transaction with a frozen status read of the fixture's designation. */
async function applyProviderPrTerminal(
  project: TerminalFixtureProject,
  payload: Omit<ReturnType<typeof terminal>, "occurredAt" | "action" | "deliveryId"> & {
    occurredAt: string;
    action: string;
    deliveryId: string;
    prUrl?: string;
  },
) {
  if (payload.action !== "merged" && payload.action !== "closed") return;
  const db = getDb();
  const witness = await terminalIngressWitness(db, project, {
    repository: { host: new URL(project.repoUrl).host, forgeRepoId: project.forgeRepoId },
    projectId: project.id,
    provider: project.gitProvider,
    deliveryId: payload.deliveryId,
    payloadHash: payload.payloadHash,
    eventKind: payload.action === "merged" ? "pull_request_merged" : "pull_request_closed",
    eventPayload: {
      providerPullRequestId: payload.providerPullRequestId,
      number: payload.prNumber,
      headBranch: payload.headBranch,
      terminalHeadSha: payload.terminalHeadSha,
      mergeCommitSha: payload.mergeCommitSha,
      occurredAt: payload.occurredAt,
    },
  });
  await ingestProviderTerminalEvent(db, witness.input, witness.options);
}

/** Verified transport admission, state application, and live terminal reconciliation stay separate. */
async function handleInboxPrEvent(
  db: AppDb,
  f: Awaited<ReturnType<typeof seedPublishedResult>>,
  event: Omit<ReturnType<typeof terminal>, "occurredAt"> & { occurredAt: string },
  holdForPoll = false,
) {
  const existing = await db
    .select()
    .from(artifacts)
    .where(
      and(
        eq(artifacts.taskId, f.seeded.taskId),
        eq(artifacts.type, "pr"),
        eq(artifacts.prNumber, event.prNumber),
      ),
    );
  if (!existing.length)
    await db.insert(artifacts).values({
      ...(await allocateProjectArtifactSerial(db, f.seeded.taskId)),
      id: ulid(),
      taskId: f.seeded.taskId,
      agentId: f.seeded.coordinator.id,
      type: "pr",
      title: "Published PR",
      prNumber: event.prNumber,
      prUrl: `https://github.com/o/r/pull/${String(event.prNumber)}`,
      refData: {
        repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
        providerId: event.providerPullRequestId,
        headBranch: event.headBranch,
        headSha: event.terminalHeadSha,
        providerTargetBranch: "main",
      },
    });
  const payload = {
    repository: { id: 7, full_name: "o/r", html_url: "https://github.com/o/r" },
    action: "closed",
    number: event.prNumber,
    pull_request: {
      id: Number(event.providerPullRequestId),
      number: event.prNumber,
      state: "closed",
      merged: event.action === "merged",
      merged_at: event.action === "merged" ? event.occurredAt : null,
      closed_at: event.occurredAt,
      updated_at: event.occurredAt,
      merge_commit_sha: event.mergeCommitSha,
      head: { ref: event.headBranch, sha: event.terminalHeadSha, repo: { id: 7 } },
      base: { ref: "main", repo: { id: 7 } },
    },
  };
  if (!f.project.repoUrl) throw new Error("Repository fixture missing");
  await ingestAndDrainForgeFacts(db, {
    project: {
      ...f.project,
      accountId: f.seeded.accountId,
      repoUrl: f.project.repoUrl,
      gitProvider: "github",
      forgeRepoId: "7",
    },
    route: "project",
    event: "pull_request",
    payload,
    deliveryId: event.deliveryId,
    payloadHash: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
  });
  const [artifact] = await db
    .select()
    .from(artifacts)
    .where(
      and(
        eq(artifacts.taskId, f.seeded.taskId),
        eq(artifacts.type, "pr"),
        eq(artifacts.prNumber, event.prNumber),
      ),
    );
  if (artifact && typeof artifact.refData.headSha === "string")
    await db.transaction((tx) =>
      admitEvidence(tx, {
        taskId: f.seeded.taskId,
        artifactId: artifact.id,
        sha: artifact.refData.headSha as string,
      }),
    );
  const job = must(
    createForgeMachineJobs(
      db,
      createForgeMachine(db, {
        upgrade: () => Promise.reject(new Error("No CI hooks in this poll")),
      }),
    ).jobs.find((lane) => lane.name === "forge-pinned-delivery"),
    "missing request lane",
  );
  if (holdForPoll) return job;
  const status = vi.spyOn(RuntimeGitProvider.prototype, "getPullRequestStatus").mockResolvedValue({
    id: event.providerPullRequestId,
    number: event.prNumber,
    state: event.action === "merged" ? "merged" : "closed",
    webUrl: `https://github.com/o/r/pull/${String(event.prNumber)}`,
    targetBranch: "main",
    headBranch: event.headBranch,
    headSha: event.terminalHeadSha,
    mergeable: true,
    mergeCommitSha: event.mergeCommitSha,
    mergedAt: event.action === "merged" ? event.occurredAt : null,
    closedAt: event.occurredAt,
    sourceRepositoryId: "7",
    targetRepositoryId: "7",
  });
  try {
    for (let pass = 0; pass < 2; pass++) {
      await db
        .update(integrationInboxDeliveries)
        .set({ dueAt: sql`clock_timestamp() - interval '1 second'` })
        .where(
          and(
            eq(integrationInboxDeliveries.machineKind, "request"),
            eq(integrationInboxDeliveries.status, "pending"),
            sql`${integrationInboxDeliveries.claimToken} IS NULL`,
            inArray(
              integrationInboxDeliveries.inboxId,
              db
                .select({ id: integrationInbox.id })
                .from(integrationInbox)
                .where(eq(integrationInbox.taskId, f.seeded.taskId)),
            ),
          ),
        );
      const claimed = await job.claim(db, { limit: 1 });
      if (!claimed.length) break;
      await executeDueWorkItem(job, must(claimed[0], "missing request claim"));
    }
  } finally {
    status.mockRestore();
  }
  return job;
}

/** A same-project goal child whose PR artifact still carries an older head than the live PR. */
async function seedGoalChildPublishedResult(db: AppDb, n: number) {
  const f = await seedPublishedResult(db, n);
  const goal = await scaffoldTask(db, {
    accountId: f.seeded.accountId,
    userId: f.seeded.userId,
    withWorker: false,
    taskNumber: 4600 + n,
    taskSlug: `pr-goal-${String(n)}`,
    repository: false,
  });
  await updateTaskPolicy(db, goal.taskId, { kind: "goal", projectId: f.seeded.projectId });
  await updateTaskPolicy(db, f.seeded.taskId, {
    goalTaskId: goal.taskId,
    relatedTaskId: goal.taskId,
  });
  await insertPrArtifact(db, f, 5100 + n, "0".repeat(40));
  return { ...f, goal };
}

async function insertPrArtifact(
  db: AppDb,
  f: Awaited<ReturnType<typeof seedPublishedResult>>,
  prNumber: number,
  headSha: string,
) {
  await db.insert(artifacts).values({
    ...(await allocateProjectArtifactSerial(db, f.seeded.taskId)),
    id: ulid(),
    taskId: f.seeded.taskId,
    agentId: f.seeded.coordinator.id,
    type: "pr",
    title: "Published PR",
    prNumber,
    prUrl: `https://github.com/o/r/pull/${String(prNumber)}`,
    refData: {
      repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
      providerId: f.providerPullRequestId,
      headBranch: f.branch,
      headSha,
      providerTargetBranch: "main",
    },
  });
}

async function expectGoalChildTerminalApplied(
  db: AppDb,
  f: Awaited<ReturnType<typeof seedGoalChildPublishedResult>>,
  action: "merged" | "closed",
) {
  const [artifact] = await db
    .select()
    .from(artifacts)
    .where(and(eq(artifacts.taskId, f.seeded.taskId), eq(artifacts.type, "pr")));
  expect(artifact?.refData.headSha).toBe(f.submittedHeadSha);
  const demands = await db
    .select({ work: integrationInboxDeliveries })
    .from(integrationInboxDeliveries)
    .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
    .where(
      and(
        eq(integrationInbox.taskId, f.seeded.taskId),
        eq(integrationInboxDeliveries.machineKind, "request"),
      ),
    );
  expect(demands.length).toBeGreaterThan(0);
  expect(demands.every(({ work }) => work.claimToken === null)).toBe(true);
  const [receipt] = await db
    .select()
    .from(providerEventReceipts)
    .where(eq(providerEventReceipts.taskId, f.seeded.taskId));
  expect(receipt?.eventKind).toBe(
    action === "merged" ? "pull_request_merged" : "pull_request_closed",
  );
  expect(receipt?.resolution).not.toBe("ignored");
  expect(receipt?.ingressLifecycleEventId).toEqual(expect.any(String));
  expect(
    (
      await db
        .select()
        .from(events)
        .where(
          and(
            eq(events.taskId, f.seeded.taskId),
            eq(events.eventType, action === "merged" ? "TaskCompleted" : "TaskCancelled"),
          ),
        )
    ).map((row) => row.payload),
  ).toEqual([expect.objectContaining({ cause: action === "merged" ? "pr_merged" : "pr_closed" })]);
  expect(
    await db
      .select({ phase: taskStates.phase })
      .from(taskStates)
      .where(eq(taskStates.taskId, f.seeded.taskId)),
  ).toEqual([{ phase: "closed" }]);
}

async function insertLegacyMemberCommand(
  db: AppDb,
  f: Awaited<ReturnType<typeof seedPublishedResult>>,
  input: {
    commandId: string;
    branch?: string;
    lastErrorCode?: string;
    providerMutationState?: "not_started" | "dispatched" | "ambiguous";
  },
) {
  const now = new Date("2026-09-06T05:30:00.000Z");
  await db.insert(resultMemberMergeCommands).values({
    id: ulid(),
    projectId: f.seeded.projectId,
    taskId: f.seeded.taskId,
    resultId: f.attempt.resultId,
    attemptId: f.attempt.attemptId,
    resultPublicationId: null,
    cycle: 1,
    actorUserId: f.seeded.userId,
    commandId: input.commandId,
    requestHash: "9".repeat(64),
    provider: "github",
    prNumber: 5100 + f.seeded.taskNumber - 4100,
    branch: input.branch ?? f.branch,
    submittedHeadSha: f.submittedHeadSha,
    providerMutationState: input.providerMutationState ?? "not_started",
    providerMutationDispatchedAt:
      input.providerMutationState === "dispatched" || input.providerMutationState === "ambiguous"
        ? now
        : undefined,
    providerMutationAmbiguousAt: input.providerMutationState === "ambiguous" ? now : undefined,
    lastErrorCode: input.lastErrorCode,
    lastErrorAt: input.lastErrorCode ? now : undefined,
  });
}

/**
 * An open member merge command on the bound publication. With a merge of
 * another head its own merge is unproven, so a finding guard holds the Result
 * open with a merge-blocked card.
 */
async function seedMemberMergeHold(db: AppDb, f: Awaited<ReturnType<typeof seedPublishedResult>>) {
  await db.insert(resultMemberMergeCommands).values({
    id: ulid(),
    projectId: f.seeded.projectId,
    taskId: f.seeded.taskId,
    resultId: f.attempt.resultId,
    attemptId: f.attempt.attemptId,
    resultPublicationId: f.publicationId,
    cycle: 1,
    actorUserId: f.seeded.userId,
    commandId: `member-merge-hold-${f.publicationId}`,
    requestHash: "9".repeat(64),
    provider: "github",
    prNumber: 5100 + f.seeded.taskNumber - 4100,
    branch: f.branch,
    submittedHeadSha: f.submittedHeadSha,
    state: "reconciling",
    providerMutationState: "not_started",
  });
}

async function mergedDecisionEvents(db: AppDb, commandId: string) {
  return (await db.select().from(events)).filter(
    (event) =>
      event.payload.type === "UserResultDecision" &&
      event.payload.commandId === commandId &&
      event.payload.decision === "merged",
  );
}

function memberMergeInput(f: Awaited<ReturnType<typeof seedPublishedResult>>, commandId: string) {
  return {
    projectId: f.seeded.projectId,
    taskId: f.seeded.taskId,
    resultId: f.attempt.resultId,
    attemptId: f.attempt.attemptId,
    resultPublicationId: f.publicationId,
    actorUserId: f.seeded.userId,
    commandId,
  };
}

/**
 * Merge a Result whose document base moves mid-merge and let the apply effect
 * record a post-merge repair. The task is closed and ready for a follow-up
 * reopen; the repair effect has run once and holds a stale lease.
 */
async function requestDocumentRepairCheckoutRemoval(db: AppDb, taskId: string, agentId: number) {
  const runtimeId = await db.transaction(async (tx) => {
    await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).for(TASK_ROW_LOCK);
    const [agent] = await tx
      .select({ runtimeId: agents.runtimeId })
      .from(agents)
      .where(eq(agents.id, agentId))
      .for("update");
    const runtimeId = must(agent?.runtimeId, "document repair runtime");
    await requestAgentDataRemoval(tx, [{ agentId, runtimeId, scope: "checkout" }]);
    return runtimeId;
  });
  return must(await removalPending(db, runtimeId, agentId), "document repair checkout removal");
}

async function seedRecordedPostmergeRepair(db: AppDb, removalError?: string) {
  const f = await seedPublishedResultWithNativeUpdateProposal(db, 23);
  const { base, proposal } = f.source;
  const merged = {
    id: f.providerPullRequestId,
    number: 5123,
    state: "merged" as const,
    webUrl: "https://github.com/o/r/pull/5123",
    targetBranch: "main",
    sourceRepositoryId: "7",
    targetRepositoryId: "7",
    mergeable: true,
    headBranch: f.branch,
    headSha: f.submittedHeadSha,
    mergeCommitSha: "e".repeat(40),
  };
  const mergePullRequest = vi.fn().mockResolvedValue(merged);
  vi.mocked(pinnedProvider).mockReturnValue({
    getPullRequestStatus: vi.fn().mockResolvedValue({ ...merged, state: "open" }),
    mergePullRequest,
  } as never);

  await expect(
    acceptAndMergeResult(db, memberMergeInput(f, "repository-doc-conflict"), {
      afterProviderMerge: async () => {
        await saveDocumentAsHuman(
          db,
          { projectId: f.seeded.projectId, userId: f.seeded.userId },
          {
            documentId: base.id,
            version: 1,
            title: base.title,
            kind: base.kind,
            body: "A concurrent post-merge edit.",
            rationale: "Force the repair handoff.",
          },
        );
      },
    }),
  ).resolves.toBeNull();

  const [receipt] = await db
    .select()
    .from(providerEventReceipts)
    .where(eq(providerEventReceipts.taskId, f.seeded.taskId));
  const [review] = await db
    .select()
    .from(resultReviews)
    .where(eq(resultReviews.providerEventReceiptId, receipt?.id ?? ""));
  expect(receipt).toMatchObject({
    resolution: "matched",
    resultPublicationId: f.publicationId,
  });
  expect(review).toMatchObject({
    decision: "provider_merge",
    resultPublicationId: f.publicationId,
    acceptedHeadSha: f.submittedHeadSha,
  });
  expect(
    (await db.select().from(events)).filter(
      (event) => event.eventType === "ResultDocumentRepairOpened",
    ),
  ).toHaveLength(1);
  expect(
    (await db.select().from(events)).filter(
      (event) => event.eventType === "ResultDocumentApplicationStarted",
    ),
  ).toHaveLength(1);
  const removal = await requestDocumentRepairCheckoutRemoval(
    db,
    f.seeded.taskId,
    f.seeded.coordinator.id,
  );
  if (removalError) {
    await db
      .update(agentDataRemovals)
      .set({
        lastError: removalError,
        attemptedAt: dbNow(),
        retryAt: dbNowPlus(sql`interval '1 hour'`),
      })
      .where(eq(agentDataRemovals.id, removal.id));
  }
  const [effect] = await claimEffects(db, { kinds: ["result_document_apply"], limit: 1 });
  if (!effect) throw new Error("repair-owned document application effect missing");
  expect(
    await db
      .select({ state: resultAttempts.state })
      .from(resultAttempts)
      .where(eq(resultAttempts.id, f.attempt.attemptId)),
  ).toEqual([{ state: "submitted" }]);
  expect(
    (await db.select().from(events)).filter((event) => event.eventType === "ResultAccepted"),
  ).toHaveLength(0);
  expect(
    await db
      .select({ state: taskEffects.state })
      .from(taskEffects)
      .where(eq(taskEffects.effectKind, "result_document_apply")),
  ).toEqual([{ state: "leased" }]);
  expect(
    await db
      .select({ phase: taskStates.phase, cycle: taskStates.cycle })
      .from(taskStates)
      .where(eq(taskStates.taskId, f.seeded.taskId)),
  ).toEqual([{ phase: "closed", cycle: 1 }]);
  expect(
    (await db.select().from(events)).filter((event) => event.eventType === "TaskReopened"),
  ).toHaveLength(0);
  expect(await db.select().from(pendingAgentInputs)).toHaveLength(0);

  if (!review) throw new Error("merge review missing");
  await db
    .update(resultReviews)
    .set({ acceptedHeadSha: "7".repeat(40) })
    .where(eq(resultReviews.id, review.id));
  const repairsBeforeMismatch = (await db.select().from(events)).filter(
    (event) => event.eventType === "ResultDocumentRepairOpened",
  );
  await expect(handleResultDocumentApplyEffect(db, effect)).resolves.toEqual({
    outcome: "retryable",
    error: "Internal server error",
  });
  expect(
    (await db.select().from(events)).filter(
      (event) => event.eventType === "ResultDocumentRepairOpened",
    ),
  ).toEqual(repairsBeforeMismatch);
  expect(
    (await db.select().from(events)).filter((event) => event.eventType === "ResultAccepted"),
  ).toHaveLength(0);
  expect(
    await db
      .select({ state: resultAttempts.state })
      .from(resultAttempts)
      .where(eq(resultAttempts.id, f.attempt.attemptId)),
  ).toEqual([{ state: "submitted" }]);
  expect(
    (await db.select().from(events)).filter((event) => event.eventType === "TaskReopened"),
  ).toHaveLength(0);
  await db
    .update(resultReviews)
    .set({ acceptedHeadSha: f.submittedHeadSha })
    .where(eq(resultReviews.id, review.id));

  await expect(handleResultDocumentApplyEffect(db, effect)).resolves.toMatchObject({
    outcome: "retry_scheduled",
  });
  expect(
    await db
      .select({ state: documentProposals.state })
      .from(documentProposals)
      .where(eq(documentProposals.id, proposal.id)),
  ).toEqual([{ state: "conflicted" }]);
  const [deferred] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
  expect(deferred?.lastError).toContain(removalError ?? "waits for agent data removal");
  expect(deferred).toMatchObject({
    state: "pending",
    retryAttempts: 0,
    attempts: effect.attempts - 1,
  });
  expect(
    await db.select().from(taskStates).where(eq(taskStates.taskId, f.seeded.taskId)),
  ).toMatchObject([{ phase: "closed", cycle: 1 }]);
  await settleAgentDataRemoval(db, removal, { done: true });
  const [woken] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
  expect(must(woken, "woken document repair").availableAt.getTime()).toBeLessThan(
    must(deferred, "deferred repair").availableAt.getTime(),
  );
  const closedCoordinator = { id: removal.agentId, runtimeId: removal.runtimeId };
  await db
    .update(agents)
    .set({ state: "unknown", runtimeId: null, pid: null, worktreePath: "" })
    .where(eq(agents.id, closedCoordinator.id));
  await db.update(tasks).set({ runtimeId: null }).where(eq(tasks.id, f.seeded.taskId));
  await db
    .update(runtimes)
    .set({
      status: "connected",
      availableAdapters: [
        {
          id: "claude",
          name: "Claude",
          models: [{ id: "opus" }, { id: "sonnet" }] as const,
        },
      ],
    })
    .where(eq(runtimes.id, closedCoordinator.runtimeId));
  await connectTestRuntime(db, closedCoordinator.runtimeId);
  vi.mocked(sendRuntimeCommand).mockResolvedValue({
    v: RUNTIME_PROTOCOL_VERSION,
    kind: "commandAck",
    commandId: "postmerge-repair-spawn",
    accepted: true,
  });

  return { f, base, proposal, merged, effect, mergePullRequest };
}

/**
 * Merge a Result whose document base moves mid-merge, let the apply effect open
 * a post-merge repair, and submit the carried-repository replacement attempt.
 */
async function seedPostmergeRepairReplacement(db: AppDb) {
  const { f, base, merged, effect, mergePullRequest } = await seedRecordedPostmergeRepair(db);
  await db
    .update(taskEffects)
    .set({ state: "pending", leaseToken: null, leaseExpiresAt: null })
    .where(eq(taskEffects.id, effect.id));
  await expect(handleResultDocumentApplyEffect(db, effect)).resolves.toEqual({
    outcome: "lost_lease",
  });
  const [repairEffect] = await claimEffects(db, {
    kinds: ["result_document_apply"],
    limit: 1,
  });
  if (!repairEffect) throw new Error("repair effect retry missing");
  await expect(handleResultDocumentApplyEffect(db, repairEffect)).resolves.toEqual({
    outcome: "settled",
  });
  await expect(handleResultDocumentApplyEffect(db, repairEffect)).resolves.toEqual({
    outcome: "lost_lease",
  });
  expect(await mergedDecisionEvents(db, "repository-doc-conflict")).toHaveLength(1);
  expect(
    await db
      .select({ phase: taskStates.phase, cycle: taskStates.cycle })
      .from(taskStates)
      .where(eq(taskStates.taskId, f.seeded.taskId)),
  ).toEqual([{ phase: "execute", cycle: 2 }]);
  expect(
    await db
      .select({ state: resultAttempts.state })
      .from(resultAttempts)
      .where(eq(resultAttempts.id, f.attempt.attemptId)),
  ).toEqual([{ state: "changes_requested" }]);
  expect(
    await db
      .select({ state: taskResults.state })
      .from(taskResults)
      .where(eq(taskResults.id, f.attempt.resultId)),
  ).toEqual([{ state: "cancelled" }]);
  expect(
    (await db.select().from(events)).filter((event) => event.eventType === "TaskReopened"),
  ).toHaveLength(1);
  const [repairEvent] = await db
    .select({ id: events.id })
    .from(events)
    .where(eq(events.eventType, "ResultDocumentRepairOpened"));
  expect(
    await db
      .select({ payload: pendingAgentInputs.payload })
      .from(pendingAgentInputs)
      .where(
        eq(pendingAgentInputs.notificationId, `result-document-repair:${repairEvent?.id ?? ""}`),
      ),
  ).toEqual([
    {
      payload: `The code Result is merged at ${merged.mergeCommitSha}. Read the current document, resolve the change, create a replacement proposal, and submit a new Result.`,
    },
  ]);

  const [repairCoordinator] = await db
    .select()
    .from(agents)
    .where(eq(agents.id, f.seeded.coordinator.id));
  if (!repairCoordinator) throw new Error("repair coordinator missing");
  const repairSession = buildMcpSession(f.seeded, "coordinator", {
    agent: repairCoordinator,
    taskState: { ...mcpTaskState("running"), cycle: 2 },
  });
  const baseRef = parseDocumentTaskRefSource(base.resultRef);
  if (baseRef?.kind !== "documentRevision") throw new Error("document base ref missing");
  const replacement = await updateDocumentProposal(
    db,
    repairSession,
    {
      ref: formatDocumentRevisionRef(f.seeded.projectSlug, baseRef.documentSequence, 2),
      body: "Resolved post-merge runbook.",
      rationale: "Resolve the recorded post-merge conflict.",
    },
    documentProposalMutationCommand(repairSession, "update_document", 2),
  );
  const repair = await loadPostmergeResultDocumentRepairForCurrentCycle(db, {
    taskId: f.seeded.taskId,
    expectedCycle: 2,
  });
  if (!repair) throw new Error("post-merge repair owner missing");
  await expect(
    commitResultSubmission(db, {
      taskId: f.seeded.taskId,
      projectId: f.seeded.projectId,
      coordinatorAgentId: repairCoordinator.id,
      executionGeneration: repairCoordinator.executionGeneration - 1,
      expectedCycle: 2,
      request: {
        commandId: "submit-stale-postmerge-document-repair",
        summary: "A stale coordinator cannot claim the repair.",
        include: [replacement.result_ref],
      },
      repository: repair.repository,
    }),
  ).rejects.toThrow("stale agent execution generation");
  const replacementAttempt = await commitResultSubmission(db, {
    taskId: f.seeded.taskId,
    projectId: f.seeded.projectId,
    coordinatorAgentId: repairCoordinator.id,
    executionGeneration: repairCoordinator.executionGeneration,
    expectedCycle: 2,
    request: {
      commandId: "submit-postmerge-document-repair",
      summary: "Resolve the post-merge document conflict.",
      include: [replacement.result_ref],
    },
    repository: repair.repository,
  });
  const [replacementRepository] = await db
    .select()
    .from(resultItems)
    .where(
      and(
        eq(resultItems.attemptId, replacementAttempt.attemptId),
        eq(resultItems.registeredType, "repository_snapshot"),
      ),
    );
  expect(replacementRepository).toMatchObject({
    snapshotBranch: f.branch,
    snapshotHeadSha: f.submittedHeadSha,
    snapshotProvider: "github",
    snapshotPrNumber: null,
    snapshotPrUrl: null,
    snapshotMergeCommitSha: merged.mergeCommitSha,
    snapshotProviderReceipt: {
      source: "result_document_repair",
      repairEventId: repair.repair.eventId,
      sourceAttemptId: f.attempt.attemptId,
    },
  });
  expect(
    await db
      .select({ id: resultAttemptPublications.id })
      .from(resultAttemptPublications)
      .where(eq(resultAttemptPublications.attemptId, replacementAttempt.attemptId)),
  ).toHaveLength(0);
  expect(
    await db
      .select({ id: taskEffects.id })
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.effectKind, "result_publish"),
          eq(taskEffects.target, replacementAttempt.attemptId),
        ),
      ),
  ).toHaveLength(0);
  if (!replacementRepository) throw new Error("replacement repository item missing");
  await db
    .update(agents)
    .set({ lastDreamCompletedAt: new Date() })
    .where(eq(agents.id, repairCoordinator.id));
  return { f, mergePullRequest, repair, replacementAttempt, replacementRepository };
}

async function createNativeDocumentProposalSource(
  db: AppDb,
  seeded: ScaffoldResult,
  sequence = 1,
  isSlackTask = false,
) {
  const current = must(
    (await db.select().from(agents).where(eq(agents.id, seeded.coordinator.id)))[0],
    "proposal coordinator missing",
  );
  const session = buildMcpSession(seeded, "coordinator", { agent: current, isSlackTask });
  const created = await createDocumentProposal(
    db,
    session,
    {
      title: "Repository release notes",
      kind: "general",
      body: "Apply only after the repository merge.",
      rationale: "Ship the reviewed repository and document together.",
    },
    documentProposalMutationCommand(session, "create_document", sequence),
  );
  const parsed = parseDocumentTaskRefSource(created.result_ref);
  if (parsed?.kind !== "documentProposal") throw new Error("proposal ref missing");
  const [source] = await db
    .select({ document: documents, proposal: documentProposals })
    .from(documents)
    .innerJoin(
      documentProposals,
      and(
        eq(documentProposals.documentId, documents.id),
        eq(documentProposals.number, parsed.proposal),
      ),
    )
    .where(eq(documents.seq, parsed.documentSequence));
  if (!source) throw new Error("proposal source missing");
  return { ...source, resultRef: created.result_ref };
}

async function createNativeUpdateProposalSource(db: AppDb, seeded: ScaffoldResult) {
  const base = await createDocumentAsHuman(
    db,
    { projectId: seeded.projectId, userId: seeded.userId },
    {
      placement: "task",
      taskId: seeded.taskId,
      title: "Repository runbook",
      kind: "general",
      body: "Base runbook.",
      rationale: "Create a base for the repository Result proposal.",
    },
  );
  const session = buildMcpSession(seeded, "coordinator");
  const proposed = await updateDocumentProposal(
    db,
    session,
    {
      ref: base.resultRef,
      body: "Merged repository runbook.",
      rationale: "Apply after the repository merge.",
    },
    documentProposalMutationCommand(session, "update_document", 1),
  );
  const parsed = parseDocumentTaskRefSource(proposed.result_ref);
  if (parsed?.kind !== "documentProposal") throw new Error("proposal ref missing");
  const [proposal] = await db
    .select()
    .from(documentProposals)
    .where(
      and(eq(documentProposals.documentId, base.id), eq(documentProposals.number, parsed.proposal)),
    );
  if (!proposal) throw new Error("proposal missing");
  return { base, proposal, resultRef: proposed.result_ref };
}

async function createProviderKindProposalSource(db: AppDb, seeded: ScaffoldResult) {
  await db.insert(documentKinds).values({
    id: ulid(),
    projectId: seeded.projectId,
    name: "runbook",
    description: "Operational runbook",
  });
  const document = await createDocumentAsHuman(
    db,
    { projectId: seeded.projectId, userId: seeded.userId },
    {
      placement: "task",
      taskId: seeded.taskId,
      title: "Provider repository runbook",
      kind: "general",
      body: "Provider-owned content.",
      rationale: "Create a provider-backed proposal base.",
    },
  );
  const integration = await seedSlackIntegration(db, seeded);
  const entityId = ulid();
  await db.insert(integrationEntities).values({
    id: entityId,
    accountId: seeded.accountId,
    providerScopeId: integration.providerScopeId,
    accountIntegrationId: integration.integration.id,
    entityKind: "document",
    externalId: `F_REPOSITORY_RESULT_${seeded.taskId}`,
  });
  const bindingId = ulid();
  await db.insert(documentBindings).values({
    id: bindingId,
    accountId: seeded.accountId,
    projectId: seeded.projectId,
    documentId: document.id,
    accountIntegrationId: integration.integration.id,
    providerScopeId: integration.providerScopeId,
    integrationEntityId: entityId,
    projectIntegrationId: integration.binding.id,
    creationProvenance: "repository Result provider fixture",
    projectBindingRevision: integration.binding.bindingRevision,
    lifecycleRevision: integration.integration.lifecycleRevision,
    createdByUserId: seeded.userId,
  });
  const observationId = ulid();
  await db.insert(documentObservations).values({
    id: observationId,
    projectId: seeded.projectId,
    number: 51_000 + seeded.taskNumber,
    bindingId,
    documentId: document.id,
    documentRevisionId: document.revision.id,
    providerRevisionToken: `repository-base-${document.id}`,
    cause: "fixture",
    observedAt: new Date("2026-09-06T04:00:00.000Z"),
    verifiedCurrentAt: new Date("2026-09-06T04:00:01.000Z"),
    availability: "available",
  });
  await db
    .update(documentBindings)
    .set({ currentObservationId: observationId })
    .where(eq(documentBindings.id, bindingId));
  const session = buildMcpSession(seeded, "coordinator");
  const proposed = await updateDocumentProposal(
    db,
    session,
    {
      ref: document.resultRef,
      kind: "runbook",
      rationale: "Apply provider metadata only after repository merge.",
    },
    documentProposalMutationCommand(session, "update_document", 1),
  );
  const parsed = parseDocumentTaskRefSource(proposed.result_ref);
  if (parsed?.kind !== "documentProposal") throw new Error("proposal ref missing");
  const [proposal] = await db
    .select()
    .from(documentProposals)
    .where(
      and(
        eq(documentProposals.documentId, document.id),
        eq(documentProposals.number, parsed.proposal),
      ),
    );
  if (!proposal) throw new Error("provider proposal missing");
  return { document, proposal, resultRef: proposed.result_ref };
}

async function seedPublishedResultWithNativeDocumentProposal(db: AppDb, n: number) {
  let source: Awaited<ReturnType<typeof createNativeDocumentProposalSource>> | undefined;
  const fixture = await seedPublishedResult(db, n, async (seeded) => {
    source = await createNativeDocumentProposalSource(db, seeded);
    return [source.resultRef];
  });
  if (!source) throw new Error("proposal source callback did not run");
  return { ...fixture, source };
}

async function seedPublishedResultWithNativeUpdateProposal(db: AppDb, n: number) {
  let source: Awaited<ReturnType<typeof createNativeUpdateProposalSource>> | undefined;
  const fixture = await seedPublishedResult(db, n, async (seeded) => {
    source = await createNativeUpdateProposalSource(db, seeded);
    return [source.resultRef];
  });
  if (!source) throw new Error("update proposal callback did not run");
  return { ...fixture, source };
}

async function seedPublishedResultWithProviderKindProposal(db: AppDb, n: number) {
  let source: Awaited<ReturnType<typeof createProviderKindProposalSource>> | undefined;
  const fixture = await seedPublishedResult(db, n, async (seeded) => {
    source = await createProviderKindProposalSource(db, seeded);
    return [source.resultRef];
  });
  if (!source) throw new Error("provider proposal callback did not run");
  return { ...fixture, source };
}

beforeEach(async () => {
  const provider = await vi.importActual<typeof import("@/server/git/remote-credentials")>(
    "@/server/git/remote-credentials",
  );
  vi.spyOn(RuntimeGitProvider.prototype, "probe").mockResolvedValue({
    gitProvider: "github",
    defaultBranch: "main",
    repoId: "7",
  });
  productionCreateGitProvider.mockImplementation(provider.pinnedProvider);
  const productionDispatcher = await vi.importActual<
    typeof import("@/server/task-state/effects/dispatcher")
  >("@/server/task-state/effects/dispatcher");
  vi.mocked(runEffectSweep).mockImplementation(async (db, options = {}) =>
    productionDispatcher.runEffectSweep(db, {
      ...options,
      now: options.now ?? (await effectRetryClock(db, options)),
    }),
  );

  checkedSpyOn(commands, "sendRuntimeCommand");
  vi.mocked(connection.isRuntimeConnected).mockReturnValue(true);
  vi.mocked(connection.runtimeHasCapability).mockReturnValue(true);
  vi.mocked(connection.authorityForRuntime).mockImplementation(
    currentRuntimeConnectionMock(connection).authorityForRuntime,
  );

  resetUiHubForTests();
  vi.mocked(sendRuntimeCommand).mockReset().mockImplementation(acceptRuntimeCommand);
  vi.mocked(pinnedProvider).mockReset().mockImplementation(productionCreateGitProvider);
});
afterEach(() => {
  resetUiHubForTests();
  vi.restoreAllMocks();
});

describe("provider receipt Result reconciliation", () => {
  it("keeps provider reconciliation fence contention uncharged", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, 123);
      vi.mocked(runEffectSweep).mockResolvedValueOnce({
        claimed: 0,
        completed: 0,
        failed: 0,
        ambiguous: 0,
        notImplemented: 0,
        lostLease: 0,
      });
      await applyProviderPrTerminal(f.project, terminal(f, "merged"));
      const [before] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.effectKind, "provider_merge_reconcile"));
      if (!before) throw new Error("reconcile missing");
      const claimed = skippedInlineReconcile();
      const proof = new UnsentDispatchContentionError("provider reconcile gate", "55P03");
      vi.spyOn(db, "transaction").mockRejectedValueOnce(proof);
      const outcome = await handleProviderMergeReconcileEffect(db, claimed);
      expect(outcome).toEqual({ outcome: "contention_waiting", site: proof.site });
      const counts = await runEffectSweep(db, {
        claimedEffects: [claimed],
        handlers: { ...EFFECT_HANDLERS, provider_merge_reconcile: () => Promise.resolve(outcome) },
      });
      expect(counts.failed).toBe(0);
      const [after] = await db.select().from(taskEffects).where(eq(taskEffects.id, before.id));
      // Contention returns the row unleased and refunds the claim's attempt.
      expect(after).toMatchObject({
        state: "pending",
        attempts: claimed.attempts - 1,
        retryAttempts: before.retryAttempts,
        retryFirstFailedAt: before.retryFirstFailedAt,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["status", "merge"] as const)(
    "preserves member %s fence proof and releases its unsent command",
    async (stage) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedPublishedResult(db, 123);
        const proof = new UnsentDispatchContentionError(`member ${stage} gate`, "55P03");
        const status = {
          id: f.providerPullRequestId,
          number: 5223,
          state: "open" as const,
          webUrl: "https://github.com/o/r/pull/5223",
          targetBranch: "main",
          sourceRepositoryId: "7",
          targetRepositoryId: "7",
          mergeable: true,
          headBranch: f.branch,
          headSha: f.submittedHeadSha,
          mergeCommitSha: null,
        };
        const getPullRequestStatus =
          stage === "status" ? vi.fn().mockRejectedValue(proof) : vi.fn().mockResolvedValue(status);
        const mergePullRequest = vi.fn().mockRejectedValue(proof);
        vi.mocked(pinnedProvider).mockReturnValue({
          getPullRequestStatus,
          mergePullRequest,
        } as never);
        const admitted = await db.transaction((tx) =>
          acceptAndMergeResultInTransaction(tx, memberMergeInput(f, `contention-${stage}`)),
        );
        assertReservedMemberMerge(admitted);
        if (!admitted.effectId) throw new Error("merge effect missing");
        await db
          .update(taskEffects)
          .set({
            availableAt: new Date(0),
            attempts: 2,
            retryAttempts: 1,
            retryFirstFailedAt: new Date(Date.now() - 1000),
          })
          .where(eq(taskEffects.id, admitted.effectId));
        const [before] = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, admitted.effectId));
        if (!before) throw new Error("merge effect missing");
        const [claimed] = await claimEffects(db, { effectIds: [admitted.effectId], limit: 1 });
        if (!claimed) throw new Error("merge claim missing");
        const outcome = await handleResultMemberMergeEffect(db, claimed);
        expect(outcome).toEqual({ outcome: "contention_waiting", site: proof.site });
        const counts = await runEffectSweep(db, {
          claimedEffects: [claimed],
          handlers: { ...EFFECT_HANDLERS, result_member_merge: () => Promise.resolve(outcome) },
        });
        expect(counts.failed).toBe(0);
        const [after] = await db.select().from(taskEffects).where(eq(taskEffects.id, before.id));
        expect(after).toMatchObject({
          state: "pending",
          attempts: before.attempts,
          retryAttempts: before.retryAttempts,
          retryFirstFailedAt: before.retryFirstFailedAt,
        });
        const [command] = await db
          .select()
          .from(resultMemberMergeCommands)
          .where(eq(resultMemberMergeCommands.id, admitted.command.id));
        expect(command).toMatchObject({
          state: "pending",
          providerMutationState: "not_started",
          claimToken: null,
          providerMutationDispatchedAt: null,
          providerMutationAmbiguousAt: null,
        });
        if (stage === "status") expect(mergePullRequest).not.toHaveBeenCalled();
        else expect(mergePullRequest).toHaveBeenCalledOnce();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["pr_lookup", "intent with create evidence"] as const)(
    "recovers the current dead publication at %s and applies its document proposal",
    async (stage) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const first = await seedPublishedResult(db, 40);
        const source = await createNativeDocumentProposalSource(db, first.seeded);
        const current = await addUnpublishedCurrentAttempt(db, first, {
          submittedHeadSha: "4".repeat(40),
          stage: stage === "pr_lookup" ? "pr_lookup" : "intent",
          include: [source.resultRef],
        });
        if (stage === "intent with create evidence") {
          await db
            .update(taskEffects)
            .set({ resultPublishCallAttempts: 1 })
            .where(eq(taskEffects.id, current.publicationEffectId));
        }

        await applyProviderPrTerminal(
          first.project,
          terminal(first, "merged", current.submittedHeadSha),
        );

        const [receipt] = await db
          .select()
          .from(providerEventReceipts)
          .where(eq(providerEventReceipts.taskId, first.seeded.taskId));
        const [publication] = await db
          .select()
          .from(resultAttemptPublications)
          .where(eq(resultAttemptPublications.attemptId, current.attempt.attemptId));
        const [review] = await db
          .select()
          .from(resultReviews)
          .where(eq(resultReviews.providerEventReceiptId, receipt?.id ?? ""));
        expect(publication).toMatchObject({
          submittedHeadSha: current.submittedHeadSha,
          publicationCommandId: `result-publication:${current.attempt.attemptId}`,
        });
        expect(receipt).toMatchObject({
          resolution: "matched",
          resultPublicationId: publication?.id,
        });
        expect(review).toMatchObject({
          attemptId: current.attempt.attemptId,
          itemId: current.item.id,
          resultPublicationId: publication?.id,
        });
        const [application] = await claimEffects(db, {
          kinds: ["result_document_apply"],
          limit: 1,
        });
        if (!application) throw new Error("recovered document application missing");
        await expect(handleResultDocumentApplyEffect(db, application)).resolves.toEqual({
          outcome: "settled",
        });
        expect(
          await db
            .select({ state: documentProposals.state })
            .from(documentProposals)
            .where(eq(documentProposals.id, source.proposal.id)),
        ).toEqual([{ state: "applied" }]);
        expect(
          await db
            .select({ state: taskResults.state })
            .from(taskResults)
            .where(eq(taskResults.id, current.attempt.resultId)),
        ).toEqual([{ state: "accepted" }]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("waits for a live current publication before falling back to an older attempt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const first = await seedPublishedResult(db, 41);
      const current = await addUnpublishedCurrentAttempt(db, first, {
        submittedHeadSha: "5".repeat(40),
        state: "pending",
        stage: "intent",
      });

      await applyProviderPrTerminal(
        first.project,
        terminal(first, "merged", current.submittedHeadSha),
      );
      let [receipt] = await db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.taskId, first.seeded.taskId));
      expect(receipt?.resolution).toBe("pending");
      expect(
        await db
          .select()
          .from(resultReviews)
          .where(eq(resultReviews.providerEventReceiptId, receipt?.id ?? "")),
      ).toHaveLength(0);
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
      expect(vi.mocked(pinnedProvider)).not.toHaveBeenCalled();

      await db
        .update(taskEffects)
        .set({ state: "dead", resultPublishStage: "pr_lookup" })
        .where(eq(taskEffects.id, current.publicationEffectId));
      await db
        .update(taskEffects)
        .set({ availableAt: new Date(0) })
        .where(eq(taskEffects.effectKind, "provider_merge_reconcile"));
      const [reconcile] = await claimEffects(db, {
        kinds: ["provider_merge_reconcile"],
        limit: 1,
      });
      if (!reconcile) throw new Error("merge reconciliation retry missing");
      await expect(handleProviderMergeReconcileEffect(db, reconcile)).resolves.toMatchObject({
        outcome: "settled",
      });
      [receipt] = await db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.taskId, first.seeded.taskId));
      const [publication] = await db
        .select()
        .from(resultAttemptPublications)
        .where(eq(resultAttemptPublications.attemptId, current.attempt.attemptId));
      expect(receipt).toMatchObject({
        resolution: "matched",
        resultPublicationId: publication?.id,
      });
      expect(
        await db
          .select({ state: taskResults.state })
          .from(taskResults)
          .where(eq(taskResults.id, current.attempt.resultId)),
      ).toEqual([{ state: "accepted" }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not insert a recovered publication after losing the reconciliation lease", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const first = await seedPublishedResult(db, 48);
      const current = await addUnpublishedCurrentAttempt(db, first, {
        submittedHeadSha: "8".repeat(40),
        state: "pending",
        stage: "intent",
      });
      await handleInboxPrEvent(db, first, terminal(first, "merged", current.submittedHeadSha));
      await db
        .update(taskEffects)
        .set({ state: "dead", resultPublishStage: "pr_lookup" })
        .where(eq(taskEffects.id, current.publicationEffectId));
      await db
        .update(taskEffects)
        .set({ availableAt: new Date(0) })
        .where(eq(taskEffects.effectKind, "provider_merge_reconcile"));
      const [reconcile] = await claimEffects(db, {
        kinds: ["provider_merge_reconcile"],
        limit: 1,
      });
      if (!reconcile) throw new Error("merge reconciliation retry missing");
      await db
        .update(taskEffects)
        .set({ state: "pending", leaseToken: null, leaseExpiresAt: null })
        .where(eq(taskEffects.id, reconcile.id));

      await expect(handleProviderMergeReconcileEffect(db, reconcile)).resolves.toEqual({
        outcome: "lost_lease",
      });
      expect(
        await db
          .select()
          .from(resultAttemptPublications)
          .where(eq(resultAttemptPublications.attemptId, current.attempt.attemptId)),
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(resultReviews)
          .where(eq(resultReviews.attemptId, current.attempt.attemptId)),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("receipt matching and review creation arm repair demand in the reconciliation transaction", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const first = await seedPublishedResult(db, 95);
      vi.mocked(runEffectSweep).mockResolvedValueOnce({
        claimed: 0,
        completed: 0,
        failed: 0,
        ambiguous: 0,
        notImplemented: 0,
        lostLease: 0,
      });
      await applyProviderPrTerminal(first.project, terminal(first, "merged"));
      const [receipt] = await db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.taskId, first.seeded.taskId));
      if (!receipt) throw new Error("receipt missing");
      await db
        .update(providerEventReceipts)
        .set({ repairDueAt: null })
        .where(eq(providerEventReceipts.id, receipt.id));
      const effect = skippedInlineReconcile();
      let inspected = false;
      expect(
        await handleProviderMergeReconcileEffect(
          rollbackBeforeCommit(db, async (tx) => {
            const [matched] = await tx
              .select()
              .from(providerEventReceipts)
              .where(eq(providerEventReceipts.id, receipt.id));
            if (matched?.resolution !== "matched") return false;
            expect(matched.repairDueAt).toBeInstanceOf(Date);
            expect(
              await tx
                .select()
                .from(resultReviews)
                .where(eq(resultReviews.providerEventReceiptId, receipt.id)),
            ).toHaveLength(1);
            inspected = true;
            return true;
          }),
          effect,
        ),
      ).toMatchObject({ outcome: "retryable", error: "Internal server error" });
      expect(inspected).toBe(true);
      expect(
        (
          await db
            .select()
            .from(providerEventReceipts)
            .where(eq(providerEventReceipts.id, receipt.id))
        )[0],
      ).toMatchObject({ repairDueAt: null, resolution: "pending" });
      expect(
        await db
          .select()
          .from(resultReviews)
          .where(eq(resultReviews.providerEventReceiptId, receipt.id)),
      ).toHaveLength(0);
      expect(await handleProviderMergeReconcileEffect(db, effect)).toMatchObject({
        outcome: "settled",
      });
      expect(
        (
          await db
            .select()
            .from(providerEventReceipts)
            .where(eq(providerEventReceipts.id, receipt.id))
        )[0]?.repairDueAt,
      ).not.toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("new submission arms matched merge demand atomically with its current-attempt update", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const first = await seedPublishedResult(db, 96);
      await applyProviderPrTerminal(first.project, terminal(first, "merged"));
      const [receipt] = await db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.taskId, first.seeded.taskId));
      if (!receipt) throw new Error("receipt missing");
      await db
        .update(providerEventReceipts)
        .set({ repairDueAt: null })
        .where(eq(providerEventReceipts.id, receipt.id));
      await db
        .update(taskResults)
        .set({
          state: "open",
          acceptanceCause: null,
          acceptedAt: null,
          acceptanceActorKind: null,
          acceptanceActorId: null,
        })
        .where(eq(taskResults.id, first.attempt.resultId));
      await db
        .update(taskStates)
        .set({
          phase: "execute",
          outcome: null,
          closureCause: null,
          finishedAt: null,
          assessMode: "none",
        })
        .where(eq(taskStates.taskId, first.seeded.taskId));
      let inspected = false;
      await expect(
        addUnpublishedCurrentAttempt(
          rollbackBeforeCommit(db, async (tx) => {
            const [result] = await tx
              .select()
              .from(taskResults)
              .where(eq(taskResults.id, first.attempt.resultId));
            expect(result?.currentAttemptId).not.toBe(first.attempt.attemptId);
            expect(
              (
                await tx
                  .select()
                  .from(providerEventReceipts)
                  .where(eq(providerEventReceipts.id, receipt.id))
              )[0]?.repairDueAt,
            ).not.toBeNull();
            inspected = true;
          }),
          first,
          { submittedHeadSha: "9".repeat(40) },
        ),
      ).rejects.toThrow("producer rollback");
      expect(inspected).toBe(true);
      expect(
        (
          await db
            .select()
            .from(providerEventReceipts)
            .where(eq(providerEventReceipts.id, receipt.id))
        )[0]?.repairDueAt,
      ).toBeNull();
      expect(
        (await db.select().from(taskResults).where(eq(taskResults.id, first.attempt.resultId)))[0]
          ?.currentAttemptId,
      ).toBe(first.attempt.attemptId);
      await addUnpublishedCurrentAttempt(db, first, { submittedHeadSha: "9".repeat(40) });
      expect(
        (
          await db
            .select()
            .from(providerEventReceipts)
            .where(eq(providerEventReceipts.id, receipt.id))
        )[0]?.repairDueAt,
      ).not.toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reports retryable provider failure at the pinned poll and consumes ineligible repair demand", async () => {
    const { db, pglite } = await createTestDatabase();
    const status = vi
      .spyOn(RuntimeGitProvider.prototype, "getPullRequestStatus")
      .mockRejectedValue(new Error("provider unavailable"));
    try {
      const first = await seedPublishedResult(db, 90);
      const job = must(
        await handleInboxPrEvent(db, first, terminal(first, "merged"), true),
        "missing poll",
      );
      await db
        .update(integrationInboxDeliveries)
        .set({ dueAt: new Date(0) })
        .where(eq(integrationInboxDeliveries.machineKind, "request"));
      const [claim] = await job.claim(db, { limit: 1 });
      const log = vi.fn();
      const outcome = await executeDueWorkItem(job, must(claim, "missing claim"), log);

      expect(outcome).toMatchObject({
        retryable: "Internal server error",
        error: { errors: [{ message: "provider unavailable" }] },
      });
      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({
          errors: [expect.objectContaining({ message: "provider unavailable" })],
        }),
      );
      expect(status).toHaveBeenCalledOnce();
      expect(await db.select().from(providerEventReceipts)).toHaveLength(0);
      const [retry] = await db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.machineKind, "request"));
      expect(retry).toMatchObject({ status: "pending", claimToken: null });
      expect(retry?.dueAt).toBeInstanceOf(Date);
      expect(await runProviderMergeBindingRepair(db, "missing-receipt", { log })).toEqual({
        next: null,
      });
      const stale = await seedPublishedResult(db, 93);
      const current = await addUnpublishedCurrentAttempt(db, stale, {
        submittedHeadSha: stale.submittedHeadSha,
        stage: "intent",
      });
      await stalePoll(db, stale);
      const [receipt] = await db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.taskId, stale.seeded.taskId));
      if (!receipt?.repairDueAt) throw new Error("Missing repair demand");
      await db
        .update(taskEffects)
        .set({ resultPublishStage: "pr_lookup" })
        .where(eq(taskEffects.id, current.publicationEffectId));
      await db
        .update(taskResults)
        .set({ state: "cancelled" })
        .where(eq(taskResults.id, current.attempt.resultId));
      expect(await runProviderMergeBindingRepair(db, receipt.id, { log })).toEqual({ next: null });
      expect(await db.select().from(providerEventReceipts)).toHaveLength(1);
      expect(status).toHaveBeenCalledOnce();
    } finally {
      status.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("holds the pinned poll for a sleeping serving runtime and charges no attempt for an absent one", async () => {
    const { db, pglite } = await createTestDatabase();
    const status = vi
      .spyOn(RuntimeGitProvider.prototype, "getPullRequestStatus")
      .mockRejectedValue(new RuntimeRequiredError());
    try {
      const first = await seedPublishedResult(db, 92);
      const job = must(
        await handleInboxPrEvent(db, first, terminal(first, "merged"), true),
        "missing poll",
      );
      const [agent] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, first.seeded.coordinator.id));
      const runtimeId = must(agent?.runtimeId, "missing runtime");
      await db.update(runtimes).set({ status: "idle" }).where(eq(runtimes.id, runtimeId));
      await db
        .update(integrationInboxDeliveries)
        .set({ dueAt: new Date(0) })
        .where(eq(integrationInboxDeliveries.machineKind, "request"));
      const now = new Date();
      expect(await job.claim(db, { limit: 1, now })).toEqual([]);
      expect(
        (
          await db.execute<{ due: boolean }>(
            sql`SELECT ${runtimeRepositoryDemandSql(runtimeId, now)} AS due`,
          )
        ).rows[0]?.due,
      ).toBe(true);
      await connectTestRuntime(db, runtimeId, { now });
      const claims = await job.claim(db, { limit: 1, now });
      expect(claims).toHaveLength(1);
      const log = vi.fn();
      expect(await executeDueWorkItem(job, must(claims[0], "missing claim"), log)).toEqual({
        next: null,
      });
      expect(log).not.toHaveBeenCalled();
      expect(status).toHaveBeenCalledOnce();
      const [retry] = await db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.machineKind, "request"));
      expect(retry).toMatchObject({
        status: "pending",
        claimToken: null,
        retryAttempts: 0,
      });
      expect(retry?.dueAt).toBeInstanceOf(Date);
      expect(await job.claim(db, { limit: 1 })).toHaveLength(1);
    } finally {
      status.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("repair producers keep earliest demand and the active claim; completion preserves demand written during it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const first = await seedPublishedResult(db, 91);
      await applyProviderPrTerminal(first.project, terminal(first, "merged"));
      const [receipt] = await db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.taskId, first.seeded.taskId));
      if (!receipt) throw new Error("receipt missing");
      const now = new Date("2030-01-01T10:00:00Z");
      const [claimed] = await claimDueRows(db, { ...providerMergeRepairColumns, limit: 1, now });
      if (!claimed?.repairClaimToken) throw new Error("repair claim missing");
      await db.transaction((tx) => armProviderMergeRepair(tx, { receiptId: receipt.id }, { now }));
      await db.transaction((tx) =>
        armProviderMergeRepair(
          tx,
          { taskId: first.seeded.taskId },
          { now: new Date(now.getTime() + 5000) },
        ),
      );
      const [armed] = await db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.id, receipt.id));
      expect(armed).toMatchObject({ repairDueAt: now, repairClaimToken: claimed.repairClaimToken });
      await expect(
        db.transaction(async (tx) => {
          await armProviderMergeRepair(tx, { receiptId: receipt.id }, { now: new Date(0) });
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      await completeDueRow(db, {
        ...providerMergeRepairColumns,
        id: receipt.id,
        token: claimed.repairClaimToken,
        nextDueAt: new Date(now.getTime() + 300000),
      });
      expect(
        (
          await db
            .select()
            .from(providerEventReceipts)
            .where(eq(providerEventReceipts.id, receipt.id))
        )[0],
      ).toMatchObject({ repairDueAt: now, repairClaimToken: null });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("terminal receipt insertion and lifecycle association arm demand before commit and roll back together", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const first = await seedPublishedResult(db, 92);
      const event = terminal(first, "merged");
      const input = {
        repository: {
          host: new URL(first.project.repoUrl).host,
          forgeRepoId: first.project.forgeRepoId,
        },
        projectId: first.seeded.projectId,
        provider: "github" as const,
        deliveryId: event.deliveryId,
        payloadHash: event.payloadHash,
        eventKind: "pull_request_merged" as const,
        eventPayload: {
          providerPullRequestId: event.providerPullRequestId,
          number: event.prNumber,
          headBranch: event.headBranch,
          terminalHeadSha: event.terminalHeadSha,
          mergeCommitSha: event.mergeCommitSha,
          occurredAt: event.occurredAt,
        },
      };
      const witness = await terminalIngressWitness(db, first.project, input);
      let inspected = false;
      await expect(
        ingestProviderTerminalEvent(
          rollbackBeforeCommit(db, async (tx) => {
            const [receipt] = await tx
              .select()
              .from(providerEventReceipts)
              .where(eq(providerEventReceipts.taskId, first.seeded.taskId));
            expect(receipt?.repairDueAt).not.toBeNull();
            expect(receipt?.ingressLifecycleEventId).not.toBeNull();
            inspected = true;
          }),
          witness.input,
          witness.options,
        ),
      ).rejects.toThrow("producer rollback");
      expect(inspected).toBe(true);
      expect(
        await db
          .select()
          .from(providerEventReceipts)
          .where(eq(providerEventReceipts.taskId, first.seeded.taskId)),
      ).toEqual([]);
      const [state] = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, first.seeded.taskId));
      expect(state?.phase).not.toBe("closed");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("terminal ingress leases its reconcile effect before commit and runs it inline", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const first = await seedPublishedResult(db, 95);
      const event = terminal(first, "merged");
      const input = {
        repository: {
          host: new URL(first.project.repoUrl).host,
          forgeRepoId: first.project.forgeRepoId,
        },
        projectId: first.seeded.projectId,
        provider: "github" as const,
        deliveryId: event.deliveryId,
        payloadHash: event.payloadHash,
        eventKind: "pull_request_merged" as const,
        eventPayload: {
          providerPullRequestId: event.providerPullRequestId,
          number: event.prNumber,
          headBranch: event.headBranch,
          terminalHeadSha: event.terminalHeadSha,
          mergeCommitSha: event.mergeCommitSha,
          occurredAt: event.occurredAt,
        },
      };
      const reconcileEffects = (reader: Pick<AppDb, "select">) =>
        reader
          .select({ state: taskEffects.state, attempts: taskEffects.attempts })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, first.seeded.taskId),
              eq(taskEffects.effectKind, "provider_merge_reconcile"),
            ),
          );
      const witness = await terminalIngressWitness(db, first.project, input);
      let inspected = false;
      await expect(
        ingestProviderTerminalEvent(
          rollbackBeforeCommit(db, async (tx) => {
            expect(await reconcileEffects(tx)).toEqual([{ state: "leased", attempts: 1 }]);
            inspected = true;
          }),
          witness.input,
          witness.options,
        ),
      ).rejects.toThrow("producer rollback");
      expect(inspected).toBe(true);
      expect(await reconcileEffects(db)).toEqual([]);

      const ingested = await ingestProviderTerminalEvent(db, witness.input, witness.options);
      expect(ingested.claimedEffect).toMatchObject({
        id: ingested.effectId,
        effectKind: "provider_merge_reconcile",
        state: "leased",
      });
      // The inline follow-up ran the leased row exactly once.
      const [effect] = await reconcileEffects(db);
      expect(effect?.attempts).toBe(1);
      expect(effect?.state).not.toMatch(/^(pending|leased)$/);
      const [receipt] = await db
        .select({ id: providerEventReceipts.id })
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.taskId, first.seeded.taskId));
      expect(
        await db
          .select({ decision: resultReviews.decision })
          .from(resultReviews)
          .where(eq(resultReviews.providerEventReceiptId, receipt?.id ?? "")),
      ).toEqual([{ decision: "provider_merge" }]);

      const replayed = await ingestProviderTerminalEvent(db, witness.input, witness.options);
      expect(replayed).toMatchObject({ replayed: true, claimedEffect: null });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["kill", "fail"] as const)(
    "%s publication death arms matched merge receipts in its transaction",
    async (method) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const first = await seedPublishedResult(db, method === "kill" ? 93 : 94);
        const current = await addUnpublishedCurrentAttempt(db, first, {
          submittedHeadSha: "8".repeat(40),
          stage: "intent",
        });
        mockAncestryFor(first.submittedHeadSha, current.submittedHeadSha);
        await applyProviderPrTerminal(
          first.project,
          terminal(first, "merged", current.submittedHeadSha),
        );
        await finishLineage(db, first.seeded.taskId);
        const [receipt] = await db
          .select()
          .from(providerEventReceipts)
          .where(eq(providerEventReceipts.taskId, first.seeded.taskId));
        if (!receipt) throw new Error("receipt missing");
        await db
          .update(providerEventReceipts)
          .set({ repairDueAt: null })
          .where(eq(providerEventReceipts.id, receipt.id));
        const [effect] = await db
          .update(taskEffects)
          .set({
            state: "leased",
            attemptState: "claimed",
            retryAttempts: 10,
            retryFirstFailedAt: sql`date_trunc('milliseconds', now()) - interval '24 hours'`,
            leaseToken: "publication-lease",
            leaseExpiresAt: new Date("2030-01-01"),
          })
          .where(eq(taskEffects.id, current.publicationEffectId))
          .returning();
        if (!effect) throw new Error("effect missing");
        const transition = (target: AppDb | Parameters<Parameters<AppDb["transaction"]>[0]>[0]) =>
          method === "kill"
            ? killEffect(
                target,
                { id: effect.id, leaseToken: "publication-lease" },
                "publication failed",
              )
            : failEffect(target, {
                effect,
                leaseToken: "publication-lease",
                error: "publication failed",
                reconciliation: null,
              });
        await expect(
          db.transaction(async (tx) => {
            expect(await transition(tx)).toMatchObject({ outcome: "applied" });
            expect(
              (
                await tx
                  .select()
                  .from(providerEventReceipts)
                  .where(eq(providerEventReceipts.id, receipt.id))
              )[0]?.repairDueAt,
            ).not.toBeNull();
            throw new Error("rollback");
          }),
        ).rejects.toThrow("rollback");
        expect(
          (
            await db
              .select()
              .from(providerEventReceipts)
              .where(eq(providerEventReceipts.id, receipt.id))
          )[0]?.repairDueAt,
        ).toBeNull();
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id)))[0]?.state,
        ).toBe("leased");
        await transition(db);
        expect(
          (
            await db
              .select()
              .from(providerEventReceipts)
              .where(eq(providerEventReceipts.id, receipt.id))
          )[0]?.repairDueAt,
        ).not.toBeNull();
        await db
          .update(providerEventReceipts)
          .set({ repairDueAt: null })
          .where(eq(providerEventReceipts.id, receipt.id));
        expect(await transition(db)).toMatchObject({ outcome: "lost_lease" });
        expect(
          (
            await db
              .select()
              .from(providerEventReceipts)
              .where(eq(providerEventReceipts.id, receipt.id))
          )[0]?.repairDueAt,
        ).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["merged", "closed"] as const)(
    "a dead reconcile of a pending %s receipt arms its repair, which revives the reconcile",
    async (action) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedPublishedResult(db, action === "merged" ? 96 : 97);
        vi.mocked(runEffectSweep).mockResolvedValueOnce({
          claimed: 0,
          completed: 0,
          failed: 0,
          ambiguous: 0,
          notImplemented: 0,
          lostLease: 0,
        });
        await applyProviderPrTerminal(f.project, terminal(f, action));
        const [receipt] = await db
          .select()
          .from(providerEventReceipts)
          .where(eq(providerEventReceipts.taskId, f.seeded.taskId));
        if (!receipt) throw new Error("receipt missing");
        expect(receipt.resolution).toBe("pending");
        await db
          .update(providerEventReceipts)
          .set({ repairDueAt: null })
          .where(eq(providerEventReceipts.id, receipt.id));
        const [effect] = await db
          .update(taskEffects)
          .set({
            state: "leased",
            leaseToken: "reconcile-lease",
            leaseExpiresAt: new Date("2030-01-01"),
          })
          .where(
            and(
              eq(taskEffects.effectKind, "provider_merge_reconcile"),
              eq(taskEffects.target, receipt.id),
            ),
          )
          .returning();
        if (!effect) throw new Error("reconcile effect missing");
        expect(
          await killEffect(
            db,
            { id: effect.id, leaseToken: "reconcile-lease" },
            "repository_evidence_unavailable",
          ),
        ).toMatchObject({ outcome: "applied" });
        const readReceipt = async () =>
          (
            await db
              .select()
              .from(providerEventReceipts)
              .where(eq(providerEventReceipts.id, receipt.id))
          )[0];
        expect((await readReceipt())?.repairDueAt).not.toBeNull();

        expect(await runProviderMergeBindingRepair(db, receipt.id)).toEqual({
          retryable: PROVIDER_RECEIPT_RECONCILE_REVIVED,
        });
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id)))[0],
        ).toMatchObject({ state: "pending", attempts: 0, lastError: null, retryGaveUpAt: null });
        // A live reconcile owns the receipt; repair leaves it alone.
        expect(await runProviderMergeBindingRepair(db, receipt.id)).toMatchObject({ next: null });

        await runEffectSweep(db, { effectIds: [effect.id], limit: 1 });
        // A poll closes the task without reviewing an unmerged Result.
        expect(await readReceipt()).toMatchObject(
          action === "merged"
            ? {
                resolution: "matched",
                resultPublicationId: f.publicationId,
              }
            : { resolution: "unmatched", resultPublicationId: null },
        );
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id)))[0]?.state,
        ).toBe("succeeded");
        const reviews = await db
          .select()
          .from(resultReviews)
          .where(eq(resultReviews.providerEventReceiptId, receipt.id));
        if (action === "closed") {
          expect(reviews).toEqual([]);
          expect(
            (await db.select().from(taskStates).where(eq(taskStates.taskId, f.seeded.taskId)))[0]
              ?.closureCause,
          ).toBe("pr_closed");
        } else
          expect(reviews.map((review) => review.resultPublicationId)).toEqual([f.publicationId]);
        expect(await runProviderMergeBindingRepair(db, receipt.id)).toMatchObject({ next: null });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("receipt repair settles a pending receipt without a reconcile effect as ignored", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, 98);
      const id = ulid();
      await db.insert(providerEventReceipts).values({
        id,
        projectId: f.seeded.projectId,
        provider: "github",
        deliveryId: `orphan-${id}`,
        payloadHash: "e".repeat(64),
        eventKind: "pull_request_merged",
        subjectKind: "pull_request",
        providerSubjectId: f.providerPullRequestId,
        providerSubjectNumber: 77,
        taskId: f.seeded.taskId,
        eventPayload: {
          providerPullRequestId: f.providerPullRequestId,
          number: 77,
          headBranch: f.branch,
          terminalHeadSha: f.submittedHeadSha,
          mergeCommitSha: "c".repeat(40),
          occurredAt,
        },
      });
      expect(await runProviderMergeBindingRepair(db, id)).toMatchObject({ next: null });
      const [settled] = await db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.id, id));
      expect(settled?.resolution).toBe("ignored");
      expect(settled?.resolvedAt).toBeInstanceOf(Date);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // The merged observation belongs to an earlier designation of the same
  // head. Repair can only replay its original artifact and exact repository.
  async function stalePoll(db: AppDb, first: Awaited<ReturnType<typeof seedPublishedResult>>) {
    const event = terminal(first, "merged");
    const artifactId = ulid();
    await db.insert(artifacts).values({
      ...(await allocateProjectArtifactSerial(db, first.seeded.taskId)),
      id: artifactId,
      taskId: first.seeded.taskId,
      agentId: first.seeded.coordinator.id,
      type: "pr",
      title: "Published PR",
      prNumber: event.prNumber,
      prUrl: `https://github.com/o/r/pull/${event.prNumber}`,
      refData: {
        repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
        providerId: event.providerPullRequestId,
        headBranch: event.headBranch,
        headSha: event.terminalHeadSha,
        providerTargetBranch: "main",
      },
    });
    await applyProviderPrTerminal({ ...first.project, artifactId }, event);
  }

  it("repairs an already-matched stale binding with a fresh provider-status receipt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const first = await seedPublishedResult(db, 42);
      const source = await createNativeDocumentProposalSource(db, first.seeded);
      const current = await addUnpublishedCurrentAttempt(db, first, {
        submittedHeadSha: first.submittedHeadSha,
        stage: "intent",
        include: [source.resultRef],
      });
      await stalePoll(db, first);
      await restoreStaleBindingOpenResult(db, current);
      const [originalReceipt] = await db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.taskId, first.seeded.taskId));
      const [originalReview] = await db
        .select()
        .from(resultReviews)
        .where(eq(resultReviews.providerEventReceiptId, originalReceipt?.id ?? ""));
      expect(originalReview?.attemptId).toBe(first.attempt.attemptId);

      await db
        .update(taskEffects)
        .set({ resultPublishStage: "pr_lookup" })
        .where(eq(taskEffects.id, current.publicationEffectId));
      const getPullRequestStatus = vi
        .fn()
        .mockRejectedValue(new Error("Repair must replay the frozen observation"));
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus,
      } as never);
      await expect(
        runProviderMergeBindingRepair(db, originalReceipt?.id ?? ""),
      ).resolves.toMatchObject({ next: null });
      await expect(
        runProviderMergeBindingRepair(db, originalReceipt?.id ?? ""),
      ).resolves.toMatchObject({ next: null });
      expect(getPullRequestStatus).not.toHaveBeenCalled();
      expect(
        await db
          .select()
          .from(providerEventReceipts)
          .where(eq(providerEventReceipts.taskId, first.seeded.taskId)),
      ).toHaveLength(2);
      const [repairEffect] = await claimEffects(db, {
        kinds: ["provider_merge_reconcile"],
        limit: 1,
      });
      if (!repairEffect) throw new Error("binding repair effect missing");
      await expect(handleProviderMergeReconcileEffect(db, repairEffect)).resolves.toMatchObject({
        outcome: "settled",
      });

      const receipts = await db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.taskId, first.seeded.taskId));
      const reviews = await db
        .select()
        .from(resultReviews)
        .where(eq(resultReviews.taskId, first.seeded.taskId));
      expect(receipts).toHaveLength(2);
      expect(reviews).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: originalReview?.id,
            attemptId: first.attempt.attemptId,
            providerEventReceiptId: originalReceipt?.id,
          }),
          expect.objectContaining({ attemptId: current.attempt.attemptId }),
        ]),
      );
      const [application] = await claimEffects(db, {
        kinds: ["result_document_apply"],
        limit: 1,
      });
      if (!application) throw new Error("repaired document application missing");
      await expect(handleResultDocumentApplyEffect(db, application)).resolves.toEqual({
        outcome: "settled",
      });
      expect(
        await db
          .select({ state: documentProposals.state })
          .from(documentProposals)
          .where(eq(documentProposals.id, source.proposal.id)),
      ).toEqual([{ state: "applied" }]);
      expect(
        await db
          .select({ state: taskResults.state })
          .from(taskResults)
          .where(eq(taskResults.id, current.attempt.resultId)),
      ).toEqual([{ state: "accepted" }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("repairs eligible receipts independently of a permanently refused receipt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixtures = [];
      for (const n of [49, 50]) {
        const first = await seedPublishedResult(db, n);
        const current = await addUnpublishedCurrentAttempt(db, first, {
          submittedHeadSha: first.submittedHeadSha,
          stage: "intent",
        });
        await stalePoll(db, first);
        await restoreStaleBindingOpenResult(db, current);
        fixtures.push({ first, current });
      }
      const staleReceipts = await db
        .select({ id: providerEventReceipts.id, taskId: providerEventReceipts.taskId })
        .from(providerEventReceipts)
        .orderBy(asc(providerEventReceipts.id));
      expect(staleReceipts).toHaveLength(2);
      const firstCandidate = fixtures.find(
        (fixture) => fixture.first.seeded.taskId === staleReceipts[0]?.taskId,
      );
      const secondCandidate = fixtures.find(
        (fixture) => fixture.first.seeded.taskId === staleReceipts[1]?.taskId,
      );
      if (!firstCandidate || !secondCandidate) throw new Error("repair candidates missing");
      await db
        .update(taskEffects)
        .set({ resultPublishStage: "finalize" })
        .where(eq(taskEffects.id, firstCandidate.current.publicationEffectId));
      await db
        .update(taskEffects)
        .set({ resultPublishStage: "pr_lookup" })
        .where(eq(taskEffects.id, secondCandidate.current.publicationEffectId));

      const getPullRequestStatus = vi
        .fn()
        .mockRejectedValue(new Error("Repair must replay the frozen observation"));
      vi.mocked(pinnedProvider).mockReturnValue({ getPullRequestStatus } as never);

      for (const receipt of staleReceipts)
        await expect(runProviderMergeBindingRepair(db, receipt.id)).resolves.toMatchObject({
          next: null,
        });
      expect(getPullRequestStatus).not.toHaveBeenCalled();
      const [repair] = await claimEffects(db, { kinds: ["provider_merge_reconcile"], limit: 2 });
      expect(repair?.taskId).toBe(secondCandidate.first.seeded.taskId);
      expect(
        await db
          .select()
          .from(providerEventReceipts)
          .where(eq(providerEventReceipts.taskId, firstCandidate.first.seeded.taskId)),
      ).toHaveLength(1);
      expect(
        await db
          .select()
          .from(providerEventReceipts)
          .where(eq(providerEventReceipts.taskId, secondCandidate.first.seeded.taskId)),
      ).toHaveLength(2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    "succeeded effect",
    "intent stage",
    "finalize stage",
    "effect after merge",
    "origin after merge",
    "attempt after merge",
    "non-current attempt",
    "non-submitted attempt",
    "cycle mismatch",
    "invalid origin payload",
    "payload project",
    "payload task",
    "payload result",
    "payload attempt",
    "payload item",
    "payload provider",
    "payload base branch",
    "payload head branch",
    "payload head SHA",
    "payload coordinator",
    "item provider",
    "item branch",
    "item head",
  ])("refuses current publication recovery for %s", async (failure) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const first = await seedPublishedResult(db, 43);
      const current = await addUnpublishedCurrentAttempt(db, first, {
        submittedHeadSha: "7".repeat(40),
        stage: "pr_lookup",
      });
      const [effect] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, current.publicationEffectId));
      if (!effect || typeof effect.payload !== "object" || effect.payload === null) {
        throw new Error("publication effect payload missing");
      }
      const payload = { ...effect.payload } as Record<string, string | number | null>;
      const originId = effect.originKey.slice("lifecycle:".length);
      const afterMerge = new Date("2026-09-06T06:30:00.000Z");
      switch (failure) {
        case "succeeded effect":
          await db
            .update(taskEffects)
            .set({ state: "succeeded" })
            .where(eq(taskEffects.id, effect.id));
          break;
        case "intent stage":
          await db
            .update(taskEffects)
            .set({ resultPublishStage: "intent" })
            .where(eq(taskEffects.id, effect.id));
          break;
        case "finalize stage":
          await db
            .update(taskEffects)
            .set({ resultPublishStage: "finalize" })
            .where(eq(taskEffects.id, effect.id));
          break;
        case "effect after merge":
          await db
            .update(taskEffects)
            .set({ createdAt: afterMerge })
            .where(eq(taskEffects.id, effect.id));
          break;
        case "origin after merge":
          await db.update(events).set({ createdAt: afterMerge }).where(eq(events.id, originId));
          break;
        case "attempt after merge":
          await db
            .update(resultAttempts)
            .set({ submittedAt: afterMerge })
            .where(eq(resultAttempts.id, current.attempt.attemptId));
          break;
        case "non-current attempt":
          await db
            .update(taskResults)
            .set({ currentAttemptId: first.attempt.attemptId })
            .where(eq(taskResults.id, current.attempt.resultId));
          break;
        case "non-submitted attempt":
          await db
            .update(resultAttempts)
            .set({ state: "changes_requested" })
            .where(eq(resultAttempts.id, current.attempt.attemptId));
          break;
        case "cycle mismatch":
          await db.update(taskEffects).set({ originCycle: 2 }).where(eq(taskEffects.id, effect.id));
          break;
        case "invalid origin payload":
          await db
            .update(events)
            .set({
              payload: {
                type: "ResultPublicationRequested",
                cycle: 1,
                resultId: current.attempt.resultId,
                attemptId: current.attempt.attemptId,
                itemId: ulid(),
              },
            })
            .where(eq(events.id, originId));
          break;
        case "payload project":
          payload.projectId = ulid();
          break;
        case "payload task":
          payload.taskId = ulid();
          break;
        case "payload result":
          payload.resultId = ulid();
          break;
        case "payload attempt":
          payload.attemptId = ulid();
          break;
        case "payload item":
          payload.primaryItemId = ulid();
          break;
        case "payload provider":
          payload.provider = "gitlab";
          break;
        case "payload base branch":
          payload.baseBranch = "release";
          break;
        case "payload head branch":
          payload.headBranch = "other-branch";
          break;
        case "payload head SHA":
          payload.submittedHeadSha = "8".repeat(40);
          break;
        case "payload coordinator":
          payload.coordinatorAgentId = first.seeded.coordinator.id + 1;
          break;
        case "item provider":
          await db
            .update(resultItems)
            .set({ snapshotProvider: "gitlab" })
            .where(eq(resultItems.id, current.item.id));
          break;
        case "item branch":
          await db
            .update(resultItems)
            .set({ snapshotBranch: "other-branch" })
            .where(eq(resultItems.id, current.item.id));
          break;
        case "item head":
          await db
            .update(resultItems)
            .set({ snapshotHeadSha: "8".repeat(40) })
            .where(eq(resultItems.id, current.item.id));
          break;
      }
      if (failure.startsWith("payload ")) {
        await db.update(taskEffects).set({ payload }).where(eq(taskEffects.id, effect.id));
      }
      const [sourcePublication] = await db
        .select()
        .from(resultAttemptPublications)
        .where(eq(resultAttemptPublications.id, first.publicationId));
      const receipt = {
        id: ulid(),
        projectId: first.seeded.projectId,
        provider: "github" as const,
        deliveryId: "negative-recovery",
        payloadHash: "a".repeat(64),
        eventKind: "pull_request_merged" as const,
        subjectKind: "pull_request" as const,
        providerSubjectId: first.providerPullRequestId,
        providerSubjectNumber: 5143,
        taskId: first.seeded.taskId,
        resultPublicationId: null,
        eventPayload: {
          providerPullRequestId: first.providerPullRequestId,
          number: 5143,
          headBranch: first.branch,
          terminalHeadSha: current.submittedHeadSha,
          mergeCommitSha: "c".repeat(40),
          occurredAt,
        },
        ingressLifecycleSubjectKind: "task" as const,
        ingressLifecycleEventId: ulid(),
        resolution: "pending" as const,
        receivedAt: new Date(occurredAt),
        resolvedAt: null,
        repairDueAt: null,
        repairClaimToken: null,
        repairClaimUntil: null,
        repairRetryAttempts: 0,
        repairRetryFirstFailedAt: null,
        repairRetryNotBefore: null,
        repairRetryGaveUpAt: null,
        repairRetryLastError: null,
      };
      if (!sourcePublication) throw new Error("source publication missing");
      await expect(loadCurrentPublicationIntent(db, receipt, sourcePublication)).resolves.toEqual({
        kind: "none",
      });
      expect(
        await db
          .select()
          .from(resultAttemptPublications)
          .where(eq(resultAttemptPublications.attemptId, current.attempt.attemptId)),
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(resultReviews)
          .where(eq(resultReviews.attemptId, current.attempt.attemptId)),
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.effectKind, "result_document_apply"),
              eq(taskEffects.target, current.attempt.attemptId),
            ),
          ),
      ).toHaveLength(0);
      expect(await db.select().from(providerEventReceipts)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not recover the current attempt from a close receipt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const first = await seedPublishedResult(db, 44);
      const current = await addUnpublishedCurrentAttempt(db, first, {
        submittedHeadSha: "8".repeat(40),
        stage: "pr_lookup",
      });
      await applyProviderPrTerminal(
        first.project,
        terminal(first, "closed", current.submittedHeadSha),
      );
      expect(
        await db
          .select()
          .from(resultAttemptPublications)
          .where(eq(resultAttemptPublications.attemptId, current.attempt.attemptId)),
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(resultReviews)
          .where(eq(resultReviews.attemptId, current.attempt.attemptId)),
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.effectKind, "result_document_apply")),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses stale-binding repair when provider status does not prove the exact merge", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const first = await seedPublishedResult(db, 45);
      const current = await addUnpublishedCurrentAttempt(db, first, {
        submittedHeadSha: "9".repeat(40),
        stage: "intent",
      });
      await applyProviderPrTerminal(
        first.project,
        terminal(first, "merged", current.submittedHeadSha),
      );
      await restoreStaleBindingOpenResult(db, current);
      await db
        .update(taskEffects)
        .set({ resultPublishStage: "pr_lookup" })
        .where(eq(taskEffects.id, current.publicationEffectId));
      const [receipt] = await db
        .select({ id: providerEventReceipts.id })
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.taskId, first.seeded.taskId));
      if (!receipt) throw new Error("source receipt missing");
      const exactStatus = {
        id: first.providerPullRequestId,
        number: 5145,
        state: "merged" as const,
        webUrl: "https://github.com/o/r/pull/5145",
        targetBranch: "main",
        sourceRepositoryId: "7",
        targetRepositoryId: "7",
        mergeable: true,
        headBranch: first.branch,
        headSha: current.submittedHeadSha,
        mergeCommitSha: "c".repeat(40),
        mergedAt: occurredAt,
      };
      const refusals = [
        { label: "open", patch: { state: "open" as const } },
        { label: "closed", patch: { state: "closed" as const } },
        { label: "pull request id", patch: { id: "other-provider-pr" } },
        { label: "pull request number", patch: { number: 9999 } },
        { label: "head branch", patch: { headBranch: "other-branch" } },
        { label: "head SHA", patch: { headSha: "a".repeat(40) } },
        { label: "merge SHA", patch: { mergeCommitSha: null } },
        { label: "merge timestamp", patch: { mergedAt: null } },
      ];
      for (const refusal of refusals) {
        vi.mocked(pinnedProvider).mockReturnValue({
          getPullRequestStatus: vi.fn().mockResolvedValue({
            ...exactStatus,
            ...refusal.patch,
          }),
        } as never);
        await expect(runProviderMergeBindingRepair(db, receipt.id)).resolves.toMatchObject({
          next: null,
        });
        expect(
          await db
            .select()
            .from(providerEventReceipts)
            .where(eq(providerEventReceipts.taskId, first.seeded.taskId)),
          refusal.label,
        ).toHaveLength(1);
        expect(
          await db
            .select()
            .from(resultAttemptPublications)
            .where(eq(resultAttemptPublications.attemptId, current.attempt.attemptId)),
          refusal.label,
        ).toHaveLength(0);
        expect(
          await db
            .select()
            .from(resultReviews)
            .where(eq(resultReviews.attemptId, current.attempt.attemptId)),
          refusal.label,
        ).toHaveLength(0);
        expect(
          await db
            .select()
            .from(taskEffects)
            .where(eq(taskEffects.effectKind, "result_document_apply")),
          refusal.label,
        ).toHaveLength(0);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("fences a lost document lease after inbox merge and retries the exact application once", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResultWithNativeDocumentProposal(db, 121);
      await handleInboxPrEvent(db, f, terminal(f, "merged"));
      const [effect] = await claimEffects(db, { kinds: ["result_document_apply"], limit: 1 });
      if (!effect) throw new Error("Document effect missing");
      await db
        .update(taskEffects)
        .set({ leaseExpiresAt: new Date(0) })
        .where(eq(taskEffects.id, effect.id));
      await expect(handleResultDocumentApplyEffect(db, effect)).resolves.toEqual({
        outcome: "lost_lease",
      });
      expect(
        (
          await db
            .select()
            .from(documentProposals)
            .where(eq(documentProposals.id, f.source.proposal.id))
        )[0]?.state,
      ).toBe("pending");
      await db
        .update(taskEffects)
        .set({ state: "pending", availableAt: new Date(0), leaseToken: null, leaseExpiresAt: null })
        .where(eq(taskEffects.id, effect.id));
      const [retry] = await claimEffects(db, { kinds: ["result_document_apply"], limit: 1 });
      if (!retry) throw new Error("Document retry missing");
      await expect(handleResultDocumentApplyEffect(db, retry)).resolves.toEqual({
        outcome: "settled",
      });
      await handleInboxPrEvent(db, f, terminal(f, "merged"));
      expect(
        (
          await db.select().from(resultAttempts).where(eq(resultAttempts.id, f.attempt.attemptId))
        )[0]?.state,
      ).toBe("accepted");
      expect(
        (
          await db
            .select()
            .from(documentProposals)
            .where(eq(documentProposals.id, f.source.proposal.id))
        )[0]?.state,
      ).toBe("applied");
      expect(
        await db
          .select()
          .from(resultReviews)
          .where(eq(resultReviews.attemptId, f.attempt.attemptId)),
      ).toHaveLength(1);
      expect(
        (await db.select().from(events).where(eq(events.taskId, f.seeded.taskId))).filter(
          (row) => row.eventType === "ResultDocumentApplicationStarted",
        ),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it.each(["before", "after"] as const)(
    "opens document repair after inbox merge without losing terminal repository satisfaction (base drift %s merge)",
    async (when) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedPublishedResultWithNativeUpdateProposal(db, 122);
        const { base, proposal } = f.source;
        if (when === "after") {
          await handleInboxPrEvent(db, f, terminal(f, "merged"));
          expect(
            await loadRecordedResultDocumentRepair(db, {
              taskId: f.seeded.taskId,
              attemptId: f.attempt.attemptId,
            }),
          ).toBeNull();
        }
        await saveDocumentAsHuman(
          db,
          { projectId: f.seeded.projectId, userId: f.seeded.userId },
          {
            documentId: base.id,
            version: base.version,
            title: base.title,
            kind: base.kind,
            body: "Concurrent edit before inbox merge",
            rationale: "Exercise exact document base",
          },
        );
        if (when === "before") {
          await handleInboxPrEvent(db, f, terminal(f, "merged"));
          await requestDocumentRepairCheckoutRemoval(db, f.seeded.taskId, f.seeded.coordinator.id);
        }
        const [effect] = await claimEffects(db, { kinds: ["result_document_apply"], limit: 1 });
        if (!effect) throw new Error("Document repair effect missing");
        await expect(handleResultDocumentApplyEffect(db, effect)).resolves.toMatchObject(
          when === "after"
            ? { outcome: "retryable", error: "document proposal base is no longer current" }
            : { outcome: "retry_scheduled" },
        );
        expect(
          (
            await db.select().from(documentProposals).where(eq(documentProposals.id, proposal.id))
          )[0]?.state,
        ).toBe("conflicted");
        const repair = await loadRecordedResultDocumentRepair(db, {
          taskId: f.seeded.taskId,
          attemptId: f.attempt.attemptId,
        });
        expect(repair).toMatchObject({
          payload: {
            attemptId: f.attempt.attemptId,
            mergeCommitSha: "c".repeat(40),
            reason: "document proposal base is no longer current",
          },
        });
        expect(
          (await db.select().from(taskStates).where(eq(taskStates.taskId, f.seeded.taskId)))[0],
        ).toMatchObject({ phase: "closed", outcome: "success" });
        await handleInboxPrEvent(db, f, terminal(f, "merged"));
        expect(
          (await db.select().from(events).where(eq(events.taskId, f.seeded.taskId))).filter(
            (row) => row.eventType === "ResultDocumentRepairOpened",
          ),
        ).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
  it("arms one repository-satisfied document application on merge webhook replay", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResultWithNativeDocumentProposal(db, 21);
      const { source } = f;
      expect(
        await db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(eq(taskEffects.effectKind, "result_document_apply")),
      ).toHaveLength(0);

      const event = terminal(f, "merged");
      await handleInboxPrEvent(db, f, event);
      await handleInboxPrEvent(db, f, event);

      await handleInboxPrEvent(db, f, {
        ...terminal(f, "closed"),
        occurredAt: "2026-09-06T07:00:00.000Z",
      });

      const effects = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.effectKind, "result_document_apply"));
      expect(effects).toHaveLength(1);
      expect(effects[0]?.state).toBe("pending");
      expect(effects[0]?.payload).toMatchObject({
        repositoryMergeRequired: true,
        proposalIds: [source.proposal.id],
        repositoryMerge: {
          publicationId: f.publicationId,
          submittedHeadSha: f.submittedHeadSha,
          terminalHeadSha: f.submittedHeadSha,
        },
      });
      expect(
        await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, f.attempt.attemptId)),
      ).toEqual([{ state: "submitted" }]);
      expect(
        await db
          .select({ phase: taskStates.phase, outcome: taskStates.outcome })
          .from(taskStates)
          .where(eq(taskStates.taskId, f.seeded.taskId)),
      ).toEqual([{ phase: "closed", outcome: "success" }]);
      expect(
        await db
          .select({ state: documentProposals.state })
          .from(documentProposals)
          .where(eq(documentProposals.id, source.proposal.id)),
      ).toEqual([{ state: "pending" }]);

      const [effect] = await claimEffects(db, { kinds: ["result_document_apply"], limit: 1 });
      if (!effect) throw new Error("document application effect missing");
      await expect(handleResultDocumentApplyEffect(db, effect)).resolves.toEqual({
        outcome: "settled",
      });
      expect(
        await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, f.attempt.attemptId)),
      ).toEqual([{ state: "accepted" }]);
      expect(
        await db
          .select({ state: documentProposals.state })
          .from(documentProposals)
          .where(eq(documentProposals.id, source.proposal.id)),
      ).toEqual([{ state: "applied" }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("updates a posted Slack Result card in place after a provider merge", async () => {
    const { db, pglite } = await createTestDatabase();
    const originalPublicOrigin = process.env.UNC_PUBLIC_URL;
    process.env.UNC_PUBLIC_URL = "https://unc.example";
    try {
      const fake = createFakeSlackClient({ trackPostedMessages: true });
      setSlackRoutingClientFactory(() => fake);
      const f = await seedPublishedResult(db, 43, async (seeded) => {
        const slack = await seedSlackIntegration(db, seeded);
        await bindTaskToSlackConversation(db, seeded, slack.binding, {
          channel: "CPROVIDERCARD",
          ts: "1700000000.043000",
        });
        await updateTaskPolicy(db, seeded.taskId, {
          deliveryCode: "required",
          resultRequirement: "required",
          validationEffort: "off",
        });

        return [];
      });
      await runResultCardProjectionRefreshSweep(db);
      await runCoreResultCardPass(db);
      await runResultCardProjectionRefreshSweep(db);
      await runCoreResultCardPass(db);
      const projections = await db
        .select()
        .from(slackResultCardProjections)
        .where(eq(slackResultCardProjections.attemptId, f.attempt.attemptId));
      expect(projections).toHaveLength(1);
      const baseline = projections[0];
      if (!baseline?.messageTs) throw new Error("initial Result projection is not delivered");
      expect(baseline.refreshRequested).toBe(false);
      expect(baseline.queuedGeneration).toBe(baseline.generation);
      const initialOps = await db
        .select({ status: integrationOutbox.status, message: integrationOutbox.providerMessageId })
        .from(integrationOutbox)
        .innerJoin(slackResultCardRenders, eq(slackResultCardRenders.opId, integrationOutbox.id))
        .where(eq(slackResultCardRenders.projectionId, baseline.id));
      expect(initialOps.length).toBeGreaterThan(0);
      for (const op of initialOps) {
        expect(op.status).toBe("sent");
        expect(op.message).toBe(baseline.messageTs);
      }
      const initialUpdates = fake
        .callsTo("chat.update")
        .filter((call) => resultCardStatusOf(call) !== null).length;
      const initialWrites = [
        ...fake.callsTo("chat.postMessage"),
        ...fake.callsTo("chat.update"),
      ].filter((call) => resultCardStatusOf(call) !== null);
      expect(resultCardStatusOf(initialWrites.at(-1))).toBe("Ready for review");
      expect(
        fake.callsTo("chat.postMessage").filter((call) => resultCardStatusOf(call) !== null),
      ).toHaveLength(1);
      const [posted] = await db
        .select({ messageTs: slackResultCardProjections.messageTs })
        .from(slackResultCardProjections)
        .where(eq(slackResultCardProjections.attemptId, f.attempt.attemptId));
      if (!posted?.messageTs) throw new Error("provider Result card did not post");

      await applyProviderPrTerminal(f.project, terminal(f, "merged"));
      setSlackRoutingClientFactory(() => fake);
      await runCoreResultCardPass(db);

      // The core outbox also sends lifecycle notices; scope these counts to
      // Result Work Objects while retaining the exact projection/message identity.
      const cardPosts = fake
        .callsTo("chat.postMessage")
        .filter((call) => resultCardStatusOf(call) !== null);
      const cardUpdates = fake
        .callsTo("chat.update")
        .filter((call) => resultCardStatusOf(call) !== null);
      expect(cardPosts).toHaveLength(1);
      const mergeUpdates = cardUpdates.slice(initialUpdates);
      expect(mergeUpdates).toHaveLength(2);
      expect(mergeUpdates.map(resultCardStatusOf)).toEqual(["Ready for review", "Accepted"]);
      const frozenOps = () =>
        db
          .select({
            opId: slackResultCardRenders.opId,
            projectionId: slackResultCardRenders.projectionId,
            generation: slackResultCardRenders.generation,
            content: slackResultCardRenders.content,
            dependsOnOpId: integrationOutbox.dependsOnOpId,
            status: integrationOutbox.status,
            messageTs: integrationOutbox.providerMessageId,
          })
          .from(slackResultCardRenders)
          .innerJoin(integrationOutbox, eq(integrationOutbox.id, slackResultCardRenders.opId))
          .where(eq(slackResultCardRenders.projectionId, baseline.id))
          .orderBy(asc(slackResultCardRenders.generation));
      const settledOps = await frozenOps();
      const mergeOps = settledOps.filter((op) => op.generation > baseline.generation);
      expect(mergeOps).toHaveLength(2);
      expect(
        mergeOps.map((op) => ({
          projectionId: op.projectionId,
          generation: op.generation,
          dependsOnOpId: op.dependsOnOpId,
          status: op.status,
          messageTs: op.messageTs,
        })),
      ).toEqual([
        {
          projectionId: baseline.id,
          generation: baseline.generation + 1,
          dependsOnOpId: baseline.lastOpId,
          status: "sent",
          messageTs: posted.messageTs,
        },
        {
          projectionId: baseline.id,
          generation: baseline.generation + 2,
          dependsOnOpId: mergeOps[0]?.opId,
          status: "sent",
          messageTs: posted.messageTs,
        },
      ]);
      // Task completion and durable Result reconciliation freeze separate
      // truthful generations; both update the same already-delivered card.
      for (const [index, update] of mergeUpdates.entries()) {
        const args = update.args;
        if (!isJsonObject(args)) throw new Error("provider card update args missing");
        expect(args.ts).toBe(posted.messageTs);
        expect(args.entities).toEqual([mergeOps[index]?.content?.entity]);
      }
      expect(
        await db
          .select({ messageTs: slackResultCardProjections.messageTs })
          .from(slackResultCardProjections)
          .where(eq(slackResultCardProjections.attemptId, f.attempt.attemptId)),
      ).toEqual([posted]);
      const update = mergeUpdates[1];
      const args = update?.args;
      if (args === undefined || !isJsonObject(args)) {
        throw new Error("provider card update args missing");
      }
      // Immutable outbox generations update the same message in place. Its
      // final render carries acceptance once in the Work Object status field.
      expect(args.ts).toBe(posted.messageTs);
      const [task] = await db
        .select({ number: tasks.number, title: tasks.title })
        .from(tasks)
        .where(eq(tasks.id, f.seeded.taskId));
      if (!task) throw new Error("provider card task missing");
      // The message has no text of its own; the card carries the title.
      expect(args).toMatchObject({
        text: "",
        entities: [
          {
            entity_payload: {
              attributes: { title: { text: `#${String(task.number)} ${task.title}` } },
            },
          },
        ],
      });
      expect(resultCardStatusOf(update)).toBe("Accepted");
      expect(
        await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, f.attempt.attemptId)),
      ).toEqual([{ state: "accepted" }]);
      expect(
        await db
          .select({ state: taskResults.state })
          .from(taskResults)
          .where(eq(taskResults.taskId, f.seeded.taskId)),
      ).toEqual([{ state: "accepted" }]);
      const [acceptedProjection] = await db
        .select()
        .from(slackResultCardProjections)
        .where(eq(slackResultCardProjections.id, baseline.id));
      expect(acceptedProjection).toMatchObject({
        generation: baseline.generation + 2,
        queuedGeneration: baseline.generation + 2,
        refreshRequested: false,
        messageTs: posted.messageTs,
      });
      await applyProviderPrTerminal(f.project, terminal(f, "merged"));
      await runCoreResultCardPass(db);
      expect(await frozenOps()).toEqual(settledOps);
      expect(
        await db
          .select()
          .from(slackResultCardProjections)
          .where(eq(slackResultCardProjections.id, baseline.id)),
      ).toEqual([acceptedProjection]);
      expect(
        fake.callsTo("chat.update").filter((call) => resultCardStatusOf(call) !== null),
      ).toEqual(cardUpdates);
      expect(
        fake.callsTo("chat.postMessage").filter((call) => resultCardStatusOf(call) !== null),
      ).toEqual(cardPosts);
    } finally {
      setSlackRoutingClientFactory();
      await destroyTestDatabase(pglite);
      if (originalPublicOrigin === undefined) delete process.env.UNC_PUBLIC_URL;
      else process.env.UNC_PUBLIC_URL = originalPublicOrigin;
    }
  });

  it("keeps a provider-backed proposal frozen until the matched merge effect settles", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResultWithProviderKindProposal(db, 24);
      await db
        .update(agents)
        .set({ lastDreamCompletedAt: new Date() })
        .where(eq(agents.id, f.seeded.coordinator.id));
      const { source } = f;

      expect(
        await db
          .select({ kind: documents.kind, version: documents.version })
          .from(documents)
          .where(eq(documents.id, source.document.id)),
      ).toEqual([{ kind: "general", version: 1 }]);
      await handleInboxPrEvent(db, f, terminal(f, "merged"));

      const [receipt] = await db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.taskId, f.seeded.taskId));
      const [review] = await db
        .select()
        .from(resultReviews)
        .where(eq(resultReviews.providerEventReceiptId, receipt?.id ?? ""));
      expect(receipt).toMatchObject({
        resolution: "matched",
        resultPublicationId: f.publicationId,
      });
      expect(review).toMatchObject({
        decision: "provider_merge",
        resultPublicationId: f.publicationId,
        acceptedHeadSha: f.submittedHeadSha,
      });
      expect(
        await db
          .select({ kind: documents.kind, version: documents.version })
          .from(documents)
          .where(eq(documents.id, source.document.id)),
      ).toEqual([{ kind: "general", version: 1 }]);
      expect(
        await db
          .select({ state: documentProposals.state })
          .from(documentProposals)
          .where(eq(documentProposals.id, source.proposal.id)),
      ).toEqual([{ state: "pending" }]);

      const [effect] = await claimEffects(db, { kinds: ["result_document_apply"], limit: 1 });
      if (!effect) throw new Error("provider document application effect missing");
      expect(effect.payload).toMatchObject({
        proposalIds: [source.proposal.id],
        providerProposalIds: [source.proposal.id],
        repositoryMergeRequired: true,
      });
      await expect(handleResultDocumentApplyEffect(db, effect)).resolves.toEqual({
        outcome: "settled",
      });
      expect(
        await db
          .select({ kind: documents.kind, version: documents.version })
          .from(documents)
          .where(eq(documents.id, source.document.id)),
      ).toEqual([{ kind: "runbook", version: 2 }]);
      expect(
        await db
          .select({ state: documentProposals.state })
          .from(documentProposals)
          .where(eq(documentProposals.id, source.proposal.id)),
      ).toEqual([{ state: "applied" }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    { witness: "submitted head" },
    { witness: "provider pull request" },
    { witness: "merge review" },
  ])("refuses document application after its $witness witness changes", async ({ witness }) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const n = witness === "submitted head" ? 25 : witness === "provider pull request" ? 26 : 27;
      const f = await seedPublishedResultWithNativeDocumentProposal(db, n);
      const { source } = f;
      await handleInboxPrEvent(db, f, terminal(f, "merged"));
      const [receipt] = await db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.taskId, f.seeded.taskId));
      const [review] = await db
        .select()
        .from(resultReviews)
        .where(eq(resultReviews.providerEventReceiptId, receipt?.id ?? ""));
      if (!receipt || !review) throw new Error("merge witnesses missing");
      if (witness === "submitted head") {
        await db
          .update(resultAttemptPublications)
          .set({ submittedHeadSha: "9".repeat(40) })
          .where(eq(resultAttemptPublications.id, f.publicationId));
      } else if (witness === "provider pull request") {
        await db
          .update(resultAttemptPublications)
          .set({ providerPullRequestId: "provider-pr-replaced" })
          .where(eq(resultAttemptPublications.id, f.publicationId));
      } else {
        await db
          .update(resultReviews)
          .set({ acceptedHeadSha: "8".repeat(40) })
          .where(eq(resultReviews.id, review.id));
      }

      const [effect] = await claimEffects(db, { kinds: ["result_document_apply"], limit: 1 });
      if (!effect) throw new Error("document application effect missing");
      await expect(handleResultDocumentApplyEffect(db, effect)).resolves.toMatchObject({
        outcome: "retryable",
        error: "Internal server error",
      });
      expect(
        await db
          .select({ state: documentProposals.state })
          .from(documentProposals)
          .where(eq(documentProposals.id, source.proposal.id)),
      ).toEqual([{ state: "pending" }]);
      expect(
        await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, f.attempt.attemptId)),
      ).toEqual([{ state: "submitted" }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("merges once, then retries the exact repository document application", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResultWithNativeDocumentProposal(db, 22);
      const { source } = f;
      const merged = {
        id: f.providerPullRequestId,
        number: 5122,
        state: "merged" as const,
        webUrl: "https://github.com/o/r/pull/5122",
        targetBranch: "main",
        sourceRepositoryId: "7",
        targetRepositoryId: "7",
        mergeable: true,
        headBranch: f.branch,
        headSha: f.submittedHeadSha,
        mergeCommitSha: "d".repeat(40),
      };
      const mergePullRequest = vi.fn().mockResolvedValue(merged);
      const getPullRequestStatus = vi
        .fn()
        .mockResolvedValueOnce({ ...merged, state: "open" })
        .mockResolvedValue(merged);
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus,
        mergePullRequest,
      } as never);

      await expect(
        acceptAndMergeResult(db, memberMergeInput(f, "repository-doc-merge")),
      ).resolves.toBeNull();
      expect(mergePullRequest).toHaveBeenCalledTimes(1);
      expect(
        await db
          .select({ state: documentProposals.state })
          .from(documentProposals)
          .where(eq(documentProposals.id, source.proposal.id)),
      ).toEqual([{ state: "pending" }]);

      const [firstLease] = await claimEffects(db, {
        kinds: ["result_document_apply"],
        limit: 1,
      });
      if (!firstLease) throw new Error("document application effect missing");
      await db
        .update(taskEffects)
        .set({ state: "pending", leaseToken: null, leaseExpiresAt: null })
        .where(eq(taskEffects.id, firstLease.id));
      await expect(handleResultDocumentApplyEffect(db, firstLease)).resolves.toEqual({
        outcome: "lost_lease",
      });
      const [retryLease] = await claimEffects(db, {
        kinds: ["result_document_apply"],
        limit: 1,
      });
      if (!retryLease) throw new Error("document application retry missing");
      await expect(handleResultDocumentApplyEffect(db, retryLease)).resolves.toEqual({
        outcome: "settled",
      });
      await expect(
        acceptAndMergeResult(db, memberMergeInput(f, "repository-doc-merge")),
      ).resolves.toMatchObject({ decision: "accept", replayed: true });
      expect(mergePullRequest).toHaveBeenCalledTimes(1);
      expect(await mergedDecisionEvents(db, "repository-doc-merge")).toMatchObject([
        {
          agentId: null,
          source: "user",
          payload: {
            userId: f.seeded.userId,
            resultId: f.attempt.resultId,
            attemptId: f.attempt.attemptId,
          },
        },
      ]);
      expect(
        await db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(eq(taskEffects.effectKind, "result_document_apply")),
      ).toHaveLength(1);
      expect(
        await db
          .select({ id: resultReviews.id })
          .from(resultReviews)
          .where(eq(resultReviews.attemptId, f.attempt.attemptId)),
      ).toHaveLength(1);
      expect(
        await db
          .select({ state: documentProposals.state })
          .from(documentProposals)
          .where(eq(documentProposals.id, source.proposal.id)),
      ).toEqual([{ state: "applied" }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("records merged satisfaction and repair evidence when the document base moves", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { f, mergePullRequest, replacementAttempt, replacementRepository } =
        await seedPostmergeRepairReplacement(db);
      await db
        .update(resultItems)
        .set({
          snapshotProviderReceipt: {
            source: "result_document_repair",
            repairEventId: ulid(),
            sourceAttemptId: f.attempt.attemptId,
          },
        })
        .where(eq(resultItems.id, replacementRepository.id));
      await expect(
        acceptResultAttempt(db, {
          taskId: f.seeded.taskId,
          resultId: replacementAttempt.resultId,
          attemptId: replacementAttempt.attemptId,
          actor: { kind: "user", id: f.seeded.userId },
          decision: "accept",
          commandId: "accept-wrong-postmerge-repair-marker",
        }),
      ).rejects.toThrow(RESULT_DOCUMENTS_REQUIRE_REPOSITORY_MERGE_MESSAGE);
      expect(
        await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, replacementAttempt.attemptId)),
      ).toEqual([{ state: "submitted" }]);
      expect(
        await db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.effectKind, "result_document_apply"),
              eq(taskEffects.target, replacementAttempt.attemptId),
            ),
          ),
      ).toHaveLength(0);
      await db
        .update(resultItems)
        .set({ snapshotProviderReceipt: replacementRepository.snapshotProviderReceipt })
        .where(eq(resultItems.id, replacementRepository.id));
      await expect(
        acceptResultAttempt(db, {
          taskId: f.seeded.taskId,
          resultId: replacementAttempt.resultId,
          attemptId: replacementAttempt.attemptId,
          actor: { kind: "user", id: f.seeded.userId },
          decision: "accept",
          commandId: "accept-postmerge-document-repair",
        }),
      ).resolves.toMatchObject({ kind: "document_application_pending" });
      const [replacementEffect] = await claimEffects(db, {
        kinds: ["result_document_apply"],
        limit: 1,
      });
      if (!replacementEffect || replacementEffect.target !== replacementAttempt.attemptId) {
        throw new Error("replacement document application effect missing");
      }
      await expect(handleResultDocumentApplyEffect(db, replacementEffect)).resolves.toEqual({
        outcome: "settled",
      });
      expect(
        await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, replacementAttempt.attemptId)),
      ).toEqual([{ state: "accepted" }]);
      expect(
        (await db.select().from(events)).filter(
          (event) =>
            event.eventType === "ResultAccepted" &&
            event.payload.type === "ResultAccepted" &&
            event.payload.attemptId === f.attempt.attemptId,
        ),
      ).toHaveLength(0);
      expect(mergePullRequest).toHaveBeenCalledTimes(1);
      await expect(
        acceptAndMergeResult(db, memberMergeInput(f, "repository-doc-conflict")),
      ).resolves.toMatchObject({ decision: "accept", replayed: true });
      expect(mergePullRequest).toHaveBeenCalledTimes(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("offers member Accept on a goal task's post-merge repair Result and closes the task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { f, replacementAttempt, replacementRepository } =
        await seedPostmergeRepairReplacement(db);
      await updateTaskPolicy(db, f.seeded.taskId, { kind: "goal" });
      const acceptAction = async () =>
        (await resolveTaskState(db, f.seeded.taskId))?.availableActions.find(
          (action) =>
            action.kind === "accept_deliverable" &&
            action.ownerKind === "result" &&
            action.ownerId === replacementAttempt.attemptId,
        );

      // Root goal repository Results admit member Accept without a repair
      // marker, but without one its proposals wait on the merge: the view
      // withholds the plain accept the review would refuse.
      await db
        .update(resultItems)
        .set({
          snapshotProviderReceipt: {
            source: "result_document_repair",
            repairEventId: ulid(),
            sourceAttemptId: f.attempt.attemptId,
          },
        })
        .where(eq(resultItems.id, replacementRepository.id));
      expect(await acceptAction()).toBeDefined();
      expect((await loadTaskResultViews(db, f.seeded.taskId)).currentResult).toMatchObject({
        canMemberAccept: false,
        memberAcceptRequiresMerge: true,
      });
      await db
        .update(resultItems)
        .set({ snapshotProviderReceipt: replacementRepository.snapshotProviderReceipt })
        .where(eq(resultItems.id, replacementRepository.id));

      const action = await acceptAction();
      if (!action) throw new Error("repair Result accept action missing");
      expect((await loadTaskResultViews(db, f.seeded.taskId)).currentResult).toMatchObject({
        canMemberAccept: true,
        canMemberAcceptAndMerge: false,
        canMemberComplete: false,
      });
      expect(
        await loadMemberResultDecisionActions(db, {
          taskId: f.seeded.taskId,
          attemptId: replacementAttempt.attemptId,
        }),
      ).toContain("accept");

      await expect(
        acceptResultAsMember(db, {
          taskId: f.seeded.taskId,
          resultId: replacementAttempt.resultId,
          attemptId: replacementAttempt.attemptId,
          actorUserId: f.seeded.userId,
          commandId: "accept-goal-postmerge-repair",
          action,
        }),
      ).resolves.toMatchObject({ kind: "document_application_pending" });
      const [effect] = await claimEffects(db, { kinds: ["result_document_apply"], limit: 1 });
      if (effect?.target !== replacementAttempt.attemptId) {
        throw new Error("replacement document application effect missing");
      }
      await expect(handleResultDocumentApplyEffect(db, effect)).resolves.toEqual({
        outcome: "settled",
      });
      const [applied] = await db
        .select({ state: documentProposals.state })
        .from(documentProposals)
        .innerJoin(resultItems, eq(resultItems.documentProposalId, documentProposals.id))
        .where(eq(resultItems.attemptId, replacementAttempt.attemptId));
      expect(applied).toEqual({ state: "applied" });
      expect(
        await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, replacementAttempt.attemptId)),
      ).toEqual([{ state: "accepted" }]);
      expect(
        await db
          .select({ phase: taskStates.phase })
          .from(taskStates)
          .where(eq(taskStates.taskId, f.seeded.taskId)),
      ).toEqual([{ phase: "closed" }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a plain member accept of a repository Result carrying a document proposal", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResultWithNativeDocumentProposal(db, 24);
      await db
        .update(agents)
        .set({ lastDreamCompletedAt: new Date() })
        .where(eq(agents.id, f.seeded.coordinator.id));
      const { source } = f;
      await expect(
        acceptResultAttempt(db, {
          taskId: f.seeded.taskId,
          resultId: f.attempt.resultId,
          attemptId: f.attempt.attemptId,
          actor: { kind: "user", id: f.seeded.userId },
          decision: "accept",
          commandId: "plain-accept-repository-documents",
        }),
      ).rejects.toThrow(RESULT_DOCUMENTS_REQUIRE_REPOSITORY_MERGE_MESSAGE);
      expect(
        await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, f.attempt.attemptId)),
      ).toEqual([{ state: "submitted" }]);
      expect(await db.select({ id: resultReviews.id }).from(resultReviews)).toHaveLength(0);
      expect(
        await db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(eq(taskEffects.effectKind, "result_document_apply")),
      ).toHaveLength(0);
      expect(
        await db
          .select({ state: documentProposals.state })
          .from(documentProposals)
          .where(eq(documentProposals.id, source.proposal.id)),
      ).toEqual([{ state: "pending" }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves an autonomous repository Result with a document proposal to its merge", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResultWithNativeDocumentProposal(db, 25);
      await db
        .update(agents)
        .set({ lastDreamCompletedAt: new Date() })
        .where(eq(agents.id, f.seeded.coordinator.id));
      await updateTaskPolicy(db, f.seeded.taskId, { kind: "regular", autonomous: true });
      await expect(
        maybeAutoAcceptResultAttempt(db, {
          taskId: f.seeded.taskId,
          attemptId: f.attempt.attemptId,
          ingress: "mcp_agent",
        }),
      ).resolves.toBeUndefined();
      expect(
        await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, f.attempt.attemptId)),
      ).toEqual([{ state: "submitted" }]);
      expect(await db.select({ id: resultReviews.id }).from(resultReviews)).toHaveLength(0);
      expect(
        await db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(eq(taskEffects.effectKind, "result_document_apply")),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("auto-accepts an autonomous post-merge repair replacement into the document apply", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { f, replacementAttempt } = await seedPostmergeRepairReplacement(db);
      await updateTaskPolicy(db, f.seeded.taskId, { kind: "regular", autonomous: true });
      await expect(
        maybeAutoAcceptResultAttempt(db, {
          taskId: f.seeded.taskId,
          attemptId: replacementAttempt.attemptId,
          ingress: "mcp_agent",
        }),
      ).resolves.toBeUndefined();
      expect(
        await db
          .select({ state: taskEffects.state })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.effectKind, "result_document_apply"),
              eq(taskEffects.target, replacementAttempt.attemptId),
            ),
          ),
      ).toEqual([{ state: "pending" }]);
      expect(
        await db
          .select({ ingress: resultReviews.ingress, state: resultReviews.state })
          .from(resultReviews)
          .where(eq(resultReviews.attemptId, replacementAttempt.attemptId)),
      ).toEqual([{ ingress: "mcp_agent", state: "pending" }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    "decideFinding",
    "updateFinding resolved",
    "ordinary finding closure on acceptance",
    "ordinary finding closure on budget exhaustion",
    "owner acceptance finding settlement",
    "validation round cancellation",
    "obsolete validation repair",
    "result cancellation",
    "attempt replacement",
    "updateFinding superseded",
  ] as const)("producer and resolve-writer matrix: %s rechecks the merge guard", async (writer) => {
    const { db, pglite } = await createTestDatabase();
    let subscriber: ReturnType<typeof subscribeTestNotifications> | undefined;
    try {
      const f = await seedPublishedResult(db, 91);
      const target = {
        targetKind: "result" as const,
        resultId: f.attempt.resultId,
        attemptId: f.attempt.attemptId,
      };
      const pass = {
        kind: "result" as const,
        status: "completed" as const,
        validatorAgentId: f.seeded.coordinator.id,
        requestedRoleId: f.seeded.workerRoleId,
        requestedRoleSlug: "worker",
        purpose: "fresh" as const,
        isReverification: false,
        requesterKind: "system" as const,
      };
      const round = await seedValidationRound(db, f.seeded, {
        target,
        status: "settled",
        passes: [pass],
      });
      const validationId = round.passes[0]?.id;
      if (!validationId) throw new Error("validation pass missing");
      const pending =
        writer === "decideFinding" ||
        writer === "result cancellation" ||
        writer === "owner acceptance finding settlement" ||
        writer === "validation round cancellation" ||
        writer === "obsolete validation repair";
      const finding = pending
        ? await seedPendingDecisionFinding(db, f.seeded, {
            validationId,
            validatorAgentId: f.seeded.coordinator.id,
            severity: "MINOR",
            proposal: "Keep alias?",
          })
        : await seedValidationFinding(db, f.seeded, {
            validationId,
            attemptId: f.attempt.attemptId,
            severity: "MAJOR",
          });
      await seedMemberMergeHold(db, f);
      mockAncestryFor(f.submittedHeadSha, "d".repeat(40));
      await applyProviderPrTerminal(f.project, terminal(f, "merged", "d".repeat(40)));
      await finishLineage(db, f.seeded.taskId);
      const [receipt] = await db
        .select()
        .from(providerEventReceipts)
        .where(
          eq(
            providerEventReceipts.deliveryId,
            `provider-status:archive:${f.seeded.taskId}:delivery-merged-${f.publicationId}`,
          ),
        );
      if (!receipt) throw new Error("merge receipt missing");
      const card = await expectProducedNotification(
        db,
        f.seeded,
        "taskReview",
        `merge-blocked:${receipt.id}`,
      );
      expect(await subjectHolds(db, card.subjectRef)).toBe(true);
      subscriber = subscribeTestNotifications(f.seeded);
      if (writer === "decideFinding") {
        await decideFinding(db, {
          findingId: finding.findingId,
          commandId: ulid(),
          actor: { kind: "user", userId: f.seeded.userId },
          decision: "reject",
          comment: "Keep alias",
        });
      } else if (writer === "updateFinding resolved") {
        await updateFinding(db, {
          findingId: finding.findingId,
          callerAgentId: f.seeded.coordinator.id,
          commandId: ulid(),
          outcome: "resolved",
        });
      } else if (writer === "ordinary finding closure on acceptance") {
        await closeOrdinaryFindingsOnAcceptance(db, {
          taskId: f.seeded.taskId,
          commandId: ulid(),
          target: { targetKind: "result", attemptId: f.attempt.attemptId },
        });
      } else if (writer === "ordinary finding closure on budget exhaustion") {
        await closeOrdinaryFindingsForBudgetExhaustion(db, {
          taskId: f.seeded.taskId,
          commandId: ulid(),
          target: { targetKind: "result", attemptId: f.attempt.attemptId },
        });
      } else if (writer === "obsolete validation repair") {
        await db
          .update(validationRounds)
          .set({ status: "running", settledAt: null })
          .where(eq(validationRounds.id, round.roundId));
        expect(await sweepObsoleteValidationRounds(db)).toMatchObject({
          repairedRoundIds: [round.roundId],
        });
      } else if (writer === "validation round cancellation") {
        await runValidationCancellation(db, {
          roundId: round.roundId,
          target: {
            kind: "result",
            taskId: f.seeded.taskId,
            resultId: f.attempt.resultId,
            attemptId: f.attempt.attemptId,
          },
          policy: "obsolete_target_wide",
          reason: "notification resolve-writer coverage",
        });
      } else if (writer === "owner acceptance finding settlement") {
        await withNotificationPublicationTransaction(db, (tx) =>
          settleFindingsOnOwnerAcceptance(tx, {
            taskId: f.seeded.taskId,
            attemptId: f.attempt.attemptId,
          }),
        );
      } else if (writer === "result cancellation") {
        await cancelOpenResultInTransaction(db, { taskId: f.seeded.taskId, expectedCycle: 1 });
      } else if (writer === "attempt replacement") {
        await decideFinding(db, {
          findingId: finding.findingId,
          commandId: ulid(),
          actor: { kind: "coordinator", agentId: f.seeded.coordinator.id },
          decision: "fixed",
        });
        expect((await notificationRow(db, card.id)).state).toBe("pending");
        // Replacement submission owns an executing, changes-requested Result.
        await db
          .update(taskStates)
          .set({
            phase: "execute",
            outcome: null,
            closureCause: null,
            finishedAt: null,
            assessMode: "none",
          })
          .where(eq(taskStates.taskId, f.seeded.taskId));
        await addUnpublishedCurrentAttempt(db, f, { submittedHeadSha: "f".repeat(40) });
      } else {
        const reverify = await seedValidationRound(db, f.seeded, {
          target,
          passes: [{ ...pass, status: "running", purpose: "reverify", isReverification: true }],
        });
        await db
          .update(validationFindings)
          .set({ reverifyValidationId: reverify.passes[0]?.id })
          .where(eq(validationFindings.id, finding.findingId));
        await updateFinding(db, {
          findingId: finding.findingId,
          callerAgentId: f.seeded.coordinator.id,
          commandId: ulid(),
          outcome: "still_present",
        });
      }
      const guardHolds = writer === "updateFinding superseded";
      expect(await subjectHolds(db, card.subjectRef)).toBe(guardHolds);
      expect((await notificationRow(db, card.id)).state).toBe(guardHolds ? "pending" : "resolved");
      if (!guardHolds) {
        for (const frames of subscriber.clients) {
          const empty = frames.find(
            (frame) => frame.accountId === f.seeded.accountId && frame.cards.length === 0,
          );
          expect(empty).toBeDefined();
        }
      }
    } finally {
      subscriber?.close();
      await destroyTestDatabase(pglite);
    }
  });

  it("resolve-writer matrix: clearing one of two merge blockers leaves the card pending", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, 92);
      const round = await seedValidationRound(db, f.seeded, {
        target: {
          targetKind: "result",
          resultId: f.attempt.resultId,
          attemptId: f.attempt.attemptId,
        },
        status: "settled",
        passes: [
          {
            kind: "result",
            status: "completed",
            validatorAgentId: f.seeded.coordinator.id,
            requestedRoleId: f.seeded.workerRoleId,
            requestedRoleSlug: "worker",
            purpose: "fresh",
            isReverification: false,
            requesterKind: "system",
          },
        ],
      });
      const validationId = round.passes[0]?.id;
      if (!validationId) throw new Error("validation pass missing");
      const one = await seedValidationFinding(db, f.seeded, {
        validationId,
        attemptId: f.attempt.attemptId,
        severity: "MAJOR",
      });
      const two = await seedValidationFinding(db, f.seeded, {
        validationId,
        attemptId: f.attempt.attemptId,
        severity: "BLOCKER",
      });
      await seedMemberMergeHold(db, f);
      mockAncestryFor(f.submittedHeadSha, "d".repeat(40));
      await applyProviderPrTerminal(f.project, terminal(f, "merged", "d".repeat(40)));
      await finishLineage(db, f.seeded.taskId);
      const [receipt] = await db
        .select()
        .from(providerEventReceipts)
        .where(
          eq(
            providerEventReceipts.deliveryId,
            `provider-status:archive:${f.seeded.taskId}:delivery-merged-${f.publicationId}`,
          ),
        );
      if (!receipt) throw new Error("merge receipt missing");
      const card = await expectProducedNotification(
        db,
        f.seeded,
        "taskReview",
        `merge-blocked:${receipt.id}`,
      );
      await updateFinding(db, {
        findingId: one.findingId,
        callerAgentId: f.seeded.coordinator.id,
        commandId: ulid(),
        outcome: "resolved",
      });
      expect((await notificationRow(db, card.id)).state).toBe("pending");
      await updateFinding(db, {
        findingId: two.findingId,
        callerAgentId: f.seeded.coordinator.id,
        commandId: ulid(),
        outcome: "resolved",
      });
      expect((await notificationRow(db, card.id)).state).toBe("resolved");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("binds an exact-head merge receipt to its immutable publication and review", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, 1);
      const [before] = await db
        .select({ version: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, f.seeded.taskId));
      const socket = new MockWebSocket();
      registerUiTaskSubscriber(f.seeded.taskId, socket as never, "verbose", {
        membershipId: f.seeded.membershipId,
        accountId: f.seeded.accountId,
        userId: f.seeded.userId,
        projectId: f.seeded.projectId,
      });
      await handleInboxPrEvent(db, f, terminal(f, "merged"));
      expect(
        (
          await db
            .select()
            .from(events)
            .where(and(eq(events.taskId, f.seeded.taskId), eq(events.eventType, "TaskCompleted")))
        ).map((row) => row.payload),
      ).toEqual([expect.objectContaining({ cause: "pr_merged" })]);
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.effectKind, "repository_lineage_probe")),
      ).toHaveLength(0);
      await flushBackgroundWork();
      const frames = socket.sentMessages
        .map(
          (message) =>
            JSON.parse(message) as {
              type?: string;
              fromVersion?: number | null;
              toVersion?: number;
              entity?: object;
              lazySlices?: string[];
              actions?: string[];
            },
        )
        .filter((message) => message.type === "TaskEntityChanged");
      // The exact terminal read can publish a full post-image without a predecessor.
      // Delta frames must still continue from the last emitted version.
      expect(frames.length).toBeGreaterThanOrEqual(2);
      let version = before?.version ?? 0;
      for (const frame of frames) {
        if (frame.fromVersion !== null) expect(frame.fromVersion).toBe(version);
        else expect(frame.entity).toBeDefined();
        expect(frame.toVersion).toBeGreaterThanOrEqual(version);
        version = frame.toVersion ?? version;
      }
      const [finalTask] = await db
        .select({ version: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, f.seeded.taskId));
      expect(frames.at(-1)?.toVersion).toBe(finalTask?.version);
      expect(frames.at(-1)?.toVersion).toBeGreaterThan(before?.version ?? 0);
      expect(frames.reduce((entity, frame) => ({ ...entity, ...frame.entity }), {})).toMatchObject({
        phase: "closed",
        outcome: "success",
      });
      expect(frames.some((frame) => frame.lazySlices?.includes("results") === true)).toBe(true);
      expect(frames.some((frame) => frame.actions?.includes("task.actions") === true)).toBe(true);
      const [receipt] = await db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.taskId, f.seeded.taskId));
      const [review] = await db
        .select()
        .from(resultReviews)
        .where(eq(resultReviews.providerEventReceiptId, receipt?.id ?? ""));
      expect(receipt).toMatchObject({
        resolution: "matched",
        resultPublicationId: f.publicationId,
      });
      expect(review).toMatchObject({
        decision: "provider_merge",
        attemptId: f.attempt.attemptId,
        itemId: f.item.id,
        resultPublicationId: f.publicationId,
        actionEventId: receipt?.ingressLifecycleEventId,
      });
      expect(
        (
          await db.select().from(resultAttempts).where(eq(resultAttempts.id, f.attempt.attemptId))
        )[0]?.state,
      ).toBe("accepted");
      expect(
        (await db.select().from(taskResults).where(eq(taskResults.id, f.attempt.resultId)))[0]
          ?.state,
      ).toBe("accepted");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("closes the exact task from a provider poll without recording a Result review", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, 2);
      const event = terminal(f, "closed");
      await handleInboxPrEvent(db, f, event);
      const closed = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, f.seeded.taskId), eq(events.eventType, "TaskCancelled")));
      expect(closed.map((row) => row.payload)).toEqual([
        expect.objectContaining({ cause: "pr_closed" }),
      ]);
      const receipts = await db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.taskId, f.seeded.taskId));
      expect(receipts).toEqual([
        expect.objectContaining({
          eventKind: "pull_request_closed",
          providerSubjectId: event.providerPullRequestId,
          providerSubjectNumber: event.prNumber,
          ingressLifecycleEventId: closed[0]?.id,
          resultPublicationId: null,
        }),
      ]);
      expect(
        await db
          .select()
          .from(resultReviews)
          .where(eq(resultReviews.attemptId, f.attempt.attemptId)),
      ).toEqual([]);
      expect(
        await db
          .select({ id: resultAttemptPublications.id })
          .from(resultAttemptPublications)
          .where(eq(resultAttemptPublications.attemptId, f.attempt.attemptId)),
      ).toEqual([{ id: f.publicationId }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  for (const action of ["merged", "closed"] as const) {
    it(`reconciles a goal child's ${action} PR after a live head and mergeability update`, async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedGoalChildPublishedResult(db, action === "merged" ? 191 : 192);
        await handleInboxPrEvent(db, f, terminal(f, action));
        await expectGoalChildTerminalApplied(db, f, action);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  }

  it("ignores close while the merged document application owns settlement", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResultWithNativeDocumentProposal(db, 28);
      const { source } = f;
      await applyProviderPrTerminal(f.project, terminal(f, "merged"));
      await applyProviderPrTerminal(f.project, {
        ...terminal(f, "closed"),
        deliveryId: "close-during-document-application",
        occurredAt: "2026-09-06T07:00:00.000Z",
      });

      const receipts = await db
        .select({
          eventKind: providerEventReceipts.eventKind,
          resolution: providerEventReceipts.resolution,
        })
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.taskId, f.seeded.taskId));
      expect(receipts).toEqual(
        expect.arrayContaining([
          { eventKind: "pull_request_merged", resolution: "matched" },
          { eventKind: "pull_request_closed", resolution: "ignored" },
        ]),
      );
      expect(
        await db
          .select({ decision: resultReviews.decision })
          .from(resultReviews)
          .where(eq(resultReviews.attemptId, f.attempt.attemptId)),
      ).toEqual([{ decision: "provider_merge" }]);
      expect(
        await db
          .select({ state: documentProposals.state })
          .from(documentProposals)
          .where(eq(documentProposals.id, source.proposal.id)),
      ).toEqual([{ state: "pending" }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["dispatched", "ambiguous"] as const)(
    "ignores close while a %s member merge mutation owns settlement",
    async (providerMutationState) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedPublishedResult(db, providerMutationState === "dispatched" ? 29 : 30);
        await insertLegacyMemberCommand(db, f, {
          commandId: `close-guard-${providerMutationState}`,
          providerMutationState,
        });
        await db
          .update(resultMemberMergeCommands)
          .set({ resultPublicationId: f.publicationId })
          .where(eq(resultMemberMergeCommands.attemptId, f.attempt.attemptId));
        await applyProviderPrTerminal(f.project, terminal(f, "closed"));

        expect(
          await db
            .select({ resolution: providerEventReceipts.resolution })
            .from(providerEventReceipts)
            .where(eq(providerEventReceipts.taskId, f.seeded.taskId)),
        ).toEqual([{ resolution: "ignored" }]);
        expect(
          await db
            .select({ state: resultAttempts.state })
            .from(resultAttempts)
            .where(eq(resultAttempts.id, f.attempt.attemptId)),
        ).toEqual([{ state: "submitted" }]);
        expect(
          await db
            .select({ id: resultReviews.id })
            .from(resultReviews)
            .where(eq(resultReviews.attemptId, f.attempt.attemptId)),
        ).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("uses proven ancestry before the newest-publication fallback", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, 3);
      const terminalHeadSha = "d".repeat(40);
      // The newest candidate is the fallback answer, so ancestry is only proven
      // to lead when it selects the older publication over that one.
      await addNewerPublication(db, f, "e".repeat(40));
      mockAncestryFor(f.submittedHeadSha, terminalHeadSha);

      await applyProviderPrTerminal(f.project, terminal(f, "merged", terminalHeadSha));
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      await finishLineage(db, f.seeded.taskId);
      expect(
        (
          await db
            .select()
            .from(providerEventReceipts)
            .where(eq(providerEventReceipts.taskId, f.seeded.taskId))
        )[0],
      ).toMatchObject({ resolution: "matched", resultPublicationId: f.publicationId });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps settled probe verdicts across a crash before the parent reruns", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, 100);
      const terminalHeadSha = "d".repeat(40);
      await addNewerPublication(db, f, "e".repeat(40));
      mockAncestryFor(f.submittedHeadSha, terminalHeadSha);
      await applyProviderPrTerminal(f.project, terminal(f, "merged", terminalHeadSha));
      await runProbeLane(db, f.seeded.taskId);
      const [settled] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.effectKind, "repository_lineage_probe"));
      expect(settled).toMatchObject({ state: "succeeded", result: { verdict: "not_ancestor" } });
      const [receiptBeforeCrash] = await db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.taskId, f.seeded.taskId));
      expect(receiptBeforeCrash?.resolution).toBe("pending");
      vi.mocked(sendRuntimeCommand).mockClear();
      await finishLineage(db, f.seeded.taskId);
      const inspected = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.flatMap(([, command]) =>
          command.type === "InspectGitMerge" ? [command.submittedSha] : [],
        );
      expect(inspected).toEqual([f.submittedHeadSha]);
      const [receipt] = await db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.taskId, f.seeded.taskId));
      expect(receipt?.resultPublicationId).toBe(f.publicationId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["fetch guard", "inspect guard", "between stages"] as const)(
    "returns lost lease without a lineage failure when ownership changes at %s",
    async (stage) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedPublishedResult(db, 102);
        const terminalHeadSha = "d".repeat(40);
        await addNewerPublication(db, f, "e".repeat(40));
        await applyProviderPrTerminal(f.project, terminal(f, "merged", terminalHeadSha));
        const [probe] = await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, f.seeded.taskId),
              eq(taskEffects.effectKind, "repository_lineage_probe"),
            ),
          );
        const [parent] = await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, f.seeded.taskId),
              eq(taskEffects.effectKind, "provider_merge_reconcile"),
            ),
          );
        if (!probe || !parent) throw new Error("Lineage fixture missing");
        const successorLease = ulid();
        let successor: typeof taskEffects.$inferSelect | undefined;
        const replaceLease = async () => {
          const [replaced] = await db
            .update(taskEffects)
            .set({
              leaseToken: successorLease,
              leaseExpiresAt: new Date(Date.now() + 60_000),
            })
            .where(eq(taskEffects.id, probe.id))
            .returning();
          successor = replaced;
        };
        const sent: string[] = [];
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          const command = args[1];
          if (
            (stage === "fetch guard" && command.type === "FetchRepo") ||
            (stage === "inspect guard" && command.type === "InspectGitMerge")
          ) {
            await replaceLease();
          }
          await runSendBoundary(args, () => {
            sent.push(command.type);
          });
          if (stage === "between stages" && command.type === "FetchRepo") await replaceLease();
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: ulid(),
            accepted: true,
          };
        });

        await expect(runProbeLane(db, f.seeded.taskId)).resolves.toMatchObject({
          claimed: 1,
          lostLease: 1,
          failed: 0,
        });
        expect(sent).toEqual(stage === "fetch guard" ? [] : ["FetchRepo"]);
        if (!successor) throw new Error("Replacement lease wasn't installed");
        const replacement = must(successor, "successor lease");
        expect(replacement).toMatchObject({
          state: "leased",
          leaseToken: successorLease,
          retryAttempts: 0,
          failureNotice: null,
          result: null,
        });
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, probe.id)))[0],
        ).toEqual(replacement);
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, parent.id)))[0],
        ).toEqual(parent);
        expect(
          await db
            .select()
            .from(events)
            .where(
              and(eq(events.taskId, f.seeded.taskId), eq(events.eventType, "SystemExternalFailed")),
            ),
        ).toEqual([]);
        expect(await db.select().from(externalFailureCauses)).toEqual([]);
        expect(
          (
            await db
              .select()
              .from(providerEventReceipts)
              .where(eq(providerEventReceipts.taskId, f.seeded.taskId))
          )[0]?.resolution,
        ).toBe("pending");

        mockAncestryFor(f.submittedHeadSha, terminalHeadSha);
        await expect(handleRepositoryLineageProbe(db, replacement)).resolves.toEqual({
          outcome: "settled",
        });
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, probe.id)))[0],
        ).toMatchObject({ state: "succeeded", result: { verdict: "not_ancestor" } });
        await finishLineage(db, f.seeded.taskId);
        expect(
          (
            await db
              .select()
              .from(providerEventReceipts)
              .where(eq(providerEventReceipts.taskId, f.seeded.taskId))
          )[0],
        ).toMatchObject({ resolution: "matched", resultPublicationId: f.publicationId });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("retries failed and dead probes without treating them as a negative verdict", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, 101);
      const terminalHeadSha = "d".repeat(40);
      await addNewerPublication(db, f, "e".repeat(40));
      await applyProviderPrTerminal(f.project, terminal(f, "merged", terminalHeadSha));
      vi.mocked(sendRuntimeCommand).mockRejectedValue(new Error("command timed out"));
      await runProbeLane(db, f.seeded.taskId);
      const [failed] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.effectKind, "repository_lineage_probe"));
      expect(failed).toMatchObject({ state: "pending", result: null });
      if (!failed) throw new Error("probe missing");
      // Death carries a notice, not lineage evidence. The parent can still rearm it.
      if (!failed.failureNotice) throw new Error("probe did not opt into a notice");
      const probeLease = ulid();
      await db
        .update(taskEffects)
        .set({
          state: "leased",
          leaseToken: probeLease,
          leaseExpiresAt: new Date(Date.now() + 60_000),
        })
        .where(eq(taskEffects.id, failed.id));
      await killEffect(
        db,
        { id: failed.id, leaseToken: probeLease },
        "private diagnostic",
        "stage" in failed.failureNotice ? failed.failureNotice : undefined,
      );
      expect(
        await db
          .select({ payload: events.payload })
          .from(events)
          .where(
            and(eq(events.taskId, f.seeded.taskId), eq(events.eventType, "SystemExternalFailed")),
          ),
      ).toEqual([
        {
          payload: {
            type: "SystemExternalFailed",
            operation: "lineage_check",
            reason:
              "Could not verify which Result the merged pull request contains. The outcome could not be confirmed. Check the forge for the result, then retry",
          },
        },
      ]);
      const [parent] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.effectKind, "provider_merge_reconcile"));
      if (!parent) throw new Error("parent missing");
      await rearmEffect(db, parent.id);
      await runEffectSweep(db, { lane: "db", effectIds: [parent.id], limit: 1 });
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.effectKind, "repository_lineage_probe")),
      ).toHaveLength(1);
      const [adopted] = await db.select().from(taskEffects).where(eq(taskEffects.id, failed.id));
      expect(adopted).toMatchObject({ state: "pending", result: null });
      const [unknown] = await db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.taskId, f.seeded.taskId));
      expect(unknown?.resolution).toBe("pending");
      mockAncestryFor(f.submittedHeadSha, terminalHeadSha);
      await finishLineage(db, f.seeded.taskId);
      const [receipt] = await db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.taskId, f.seeded.taskId));
      expect(receipt?.resultPublicationId).toBe(f.publicationId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("settles a lone candidate without asking the runtime for ancestry", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, 10);
      const terminalHeadSha = "d".repeat(40);
      await applyProviderPrTerminal(
        { ...f.project, historicalArchive: true },
        terminal(f, "merged", terminalHeadSha),
      );
      // The verdict cannot change the selection when nothing else competes.
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
      expect(
        (
          await db
            .select()
            .from(providerEventReceipts)
            .where(eq(providerEventReceipts.taskId, f.seeded.taskId))
        )[0],
      ).toMatchObject({ resolution: "matched", resultPublicationId: f.publicationId });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("uses repository ancestry when the coordinator is stopped", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, 11);
      const terminalHeadSha = "d".repeat(40);
      await addNewerPublication(db, f, "e".repeat(40));
      mockAncestryFor(f.submittedHeadSha, terminalHeadSha);
      await db
        .update(agents)
        .set({
          state: "unknown",
          stopReason: "dormancy_park",
          stoppedAt: new Date("2026-09-06T05:45:00.000Z"),
        })
        .where(eq(agents.id, f.seeded.coordinator.id));
      await applyProviderPrTerminal(f.project, terminal(f, "merged", terminalHeadSha));
      const mock = vi.mocked(sendRuntimeCommand);
      const send = mock.getMockImplementation();
      if (!send) throw new Error("Missing lineage command mock");
      const remaining: number[] = [];
      const fetchLeaseMs: number[] = [];
      mock.mockImplementation(async (...args) => {
        const type = args[1].type;
        if (type !== "InspectGitMerge" && type !== "FetchRepo") return send(...args);
        const [probe] = await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, f.seeded.taskId),
              eq(taskEffects.effectKind, "repository_lineage_probe"),
              eq(taskEffects.state, "leased"),
            ),
          );
        if (!probe) throw new Error("Missing leased lineage probe");
        if (type === "InspectGitMerge") await shortenEffectLease(db, probe.id);
        const ack = await send(...args);
        const measurements = type === "InspectGitMerge" ? remaining : fetchLeaseMs;
        measurements.push(await effectLeaseRemainingMs(db, probe.id));
        return ack;
      });
      await finishLineage(db, f.seeded.taskId);
      expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command.type)).toEqual([
        "FetchRepo",
        "InspectGitMerge",
        "FetchRepo",
        "InspectGitMerge",
      ]);
      expect(fetchLeaseMs).toHaveLength(2);
      for (const ms of fetchLeaseMs) expect(ms).toBeGreaterThan(32_000);
      expect(remaining).toHaveLength(2);
      for (const ms of remaining) expect(ms).toBeGreaterThan(12_000);
      const [receipt] = await db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.taskId, f.seeded.taskId));
      expect(receipt).toMatchObject({
        resolution: "matched",
        resultPublicationId: f.publicationId,
      });
      const [effect] = await db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, f.seeded.taskId),
            eq(taskEffects.effectKind, "provider_merge_reconcile"),
          ),
        );
      expect(effect?.state).toBe("succeeded");
      const [review] = await db
        .select()
        .from(resultReviews)
        .where(eq(resultReviews.providerEventReceiptId, receipt?.id ?? ""));
      expect(review).toMatchObject({ resultPublicationId: f.publicationId });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps a receipt retryable when the ancestry round-trip fails transiently", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, 12);
      const terminalHeadSha = "d".repeat(40);
      await addNewerPublication(db, f, "e".repeat(40));
      // A live coordinator that simply did not answer this time. Settling here
      // would bind the receipt to the newest candidate on no evidence at all.
      vi.mocked(sendRuntimeCommand).mockRejectedValue(new Error("command timed out"));
      await applyProviderPrTerminal(f.project, terminal(f, "merged", terminalHeadSha));
      await runProbeLane(db, f.seeded.taskId);
      const [receipt] = await db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.taskId, f.seeded.taskId));
      expect(receipt?.resolution).toBe("pending");
      expect(receipt?.resultPublicationId).toBeNull();
      expect(
        await db
          .select()
          .from(resultReviews)
          .where(eq(resultReviews.providerEventReceiptId, receipt?.id ?? "")),
      ).toHaveLength(0);
      const [effect] = await db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, f.seeded.taskId),
            eq(taskEffects.effectKind, "provider_merge_reconcile"),
          ),
        );
      expect(effect?.state).toBe("pending");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("settles a terminal receipt unmatched when publication arrives after occurredAt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, 4);
      await db
        .update(resultAttemptPublications)
        .set({ createdAt: new Date("2026-09-06T07:00:00.000Z") })
        .where(eq(resultAttemptPublications.id, f.publicationId));
      await applyProviderPrTerminal(f.project, terminal(f, "merged"));
      const [receipt] = await db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.taskId, f.seeded.taskId));
      expect(receipt?.resolution).toBe("unmatched");
      expect(
        await db
          .select()
          .from(resultReviews)
          .where(eq(resultReviews.providerEventReceiptId, receipt?.id ?? "")),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not let delayed reconciliation overwrite a later provider decision", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, 5);
      const earlierHead = "e".repeat(40);
      // A second candidate keeps ancestry in play, so the transient refusal below
      // actually leaves the merged receipt pending for the delayed sweep to find.
      await requestResultChangesAs(db, {
        taskId: f.seeded.taskId,
        resultId: f.attempt.resultId,
        attemptId: f.attempt.attemptId,
        actor: { kind: "system", ingress: "git_webhook" },
        feedback: "CI failed on the reviewed head.",
        commandId: "request-replacement",
      });
      await addNewerPublication(db, f, "f".repeat(40));
      vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(new Error("runtime unavailable"));
      await applyProviderPrTerminal(f.project, terminal(f, "merged", earlierHead));
      expect(
        (
          await db
            .select()
            .from(providerEventReceipts)
            .where(eq(providerEventReceipts.eventKind, "pull_request_merged"))
        )[0]?.resolution,
      ).toBe("pending");
      mockAncestryFor(f.submittedHeadSha, earlierHead);
      await applyProviderPrTerminal(f.project, {
        ...terminal(f, "closed"),
        deliveryId: "later-close",
        occurredAt: "2026-09-06T07:00:00.000Z",
      });
      const [earlierReceipt] = await db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.eventKind, "pull_request_merged"));
      const [earlierEffect] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.target, earlierReceipt?.id ?? ""));

      await db
        .update(taskEffects)
        .set({ availableAt: new Date(), state: "pending", leaseToken: null, leaseExpiresAt: null })
        .where(eq(taskEffects.id, earlierEffect?.id ?? ""));
      await runEffectSweep(db, { effectIds: [earlierEffect?.id ?? ""], limit: 1 });
      await finishLineage(db, f.seeded.taskId);

      expect(
        (
          await db.select().from(resultAttempts).where(eq(resultAttempts.id, f.attempt.attemptId))
        )[0]?.state,
      ).toBe("changes_requested");
      expect(
        await db
          .select()
          .from(resultReviews)
          .where(eq(resultReviews.attemptId, f.attempt.attemptId)),
      ).toHaveLength(2);
      const receipts = await db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.taskId, f.seeded.taskId));
      expect(receipts).toHaveLength(2);
      expect(receipts.find((r) => r.eventKind === "pull_request_closed")).toMatchObject({
        resolution: "unmatched",
        resultPublicationId: null,
      });
      expect(receipts.find((r) => r.eventKind === "pull_request_merged")).toMatchObject({
        resolution: "matched",
        resultPublicationId: f.publicationId,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("accepts a merged Result when the provider delivers the same merge twice", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, 7);
      const mergedHead = "e".repeat(40);
      const currentHead = "f".repeat(40);
      await addNewerPublication(db, f, currentHead);
      const [result] = await db
        .select()
        .from(taskResults)
        .where(eq(taskResults.id, f.attempt.resultId));
      const currentAttemptId = result?.currentAttemptId ?? "missing";
      // The runtime is down for the first delivery, so its reconcile stays
      // pending until after the duplicate lands — the order prod saw.
      vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(new Error("runtime unavailable"));
      await applyProviderPrTerminal(f.project, terminal(f, "merged", mergedHead));
      // GitLab redelivers the merge under a new delivery id and a new
      // `occurredAt`. It is the same merge, so it decides nothing and leaves
      // the lifecycle alone.
      await applyProviderPrTerminal(f.project, {
        ...terminal(f, "merged", mergedHead),
        deliveryId: "duplicate-merge",
        occurredAt: "2026-09-06T06:59:00.000Z",
      });
      const receipts = await db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.eventKind, "pull_request_merged"))
        .orderBy(asc(providerEventReceipts.receivedAt));
      expect(receipts.map((receipt) => receipt.resolution)).toEqual(["pending", "ignored"]);
      expect(receipts[1]?.ingressLifecycleEventId).toBeNull();
      const [firstEffect] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.target, receipts[0]?.id ?? ""));

      mockAncestryFor(currentHead, mergedHead);
      await db
        .update(taskEffects)
        .set({ availableAt: new Date(), state: "pending", leaseToken: null, leaseExpiresAt: null })
        .where(eq(taskEffects.id, firstEffect?.id ?? ""));
      await runEffectSweep(db, { effectIds: [firstEffect?.id ?? ""], limit: 1 });
      await finishLineage(db, f.seeded.taskId);

      expect(
        (await db.select().from(resultAttempts).where(eq(resultAttempts.id, currentAttemptId)))[0]
          ?.state,
      ).toBe("accepted");
      expect(
        (await db.select().from(taskResults).where(eq(taskResults.id, f.attempt.resultId)))[0],
      ).toMatchObject({ state: "accepted", acceptanceCause: "provider_merge" });
      // The merge's own lifecycle fact is the applied close owner, which is
      // what makes the accepted Result the task's winning one.
      expect(
        (await loadTaskResultViews(db, f.seeded.taskId)).winningAcceptedResult?.currentAttemptId,
      ).toBe(currentAttemptId);
      // A merge made on the provider has no member to credit.
      await expect(loadResultAcceptor(db, currentAttemptId)).resolves.toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    {
      label: "an obsolete merge fact moves the lifecycle cursor",
      n: 150,
      providerOccurredAt: "2026-09-06T05:59:59.000Z",
      applied: false,
    },
    {
      label: "a newer merge fact supersedes the close owner",
      n: 151,
      providerOccurredAt: "2026-09-06T06:00:01.000Z",
      applied: true,
    },
  ])("binds the winning Result to the applied close when $label", async (scenario) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, scenario.n);
      await applyProviderPrTerminal(f.project, terminal(f, "merged"));
      expect(
        (await db.select().from(taskResults).where(eq(taskResults.id, f.attempt.resultId)))[0],
      ).toMatchObject({ state: "accepted", acceptanceCause: "provider_merge" });
      expect(
        (await loadTaskResultViews(db, f.seeded.taskId)).winningAcceptedResult?.currentAttemptId,
      ).toBe(f.attempt.attemptId);

      // A second merge fact for the same cycle, the way a raced duplicate
      // receipt appends one.
      const appended = await db.transaction(async (tx) => {
        const [state] = await tx
          .select({ cycle: taskStates.cycle, head: taskStates.lastLifecycleEventId })
          .from(taskStates)
          .where(eq(taskStates.taskId, f.seeded.taskId));
        if (!state) throw new Error("task state missing");
        return appendAndProjectTaskLifecycle(tx, {
          taskId: f.seeded.taskId,
          dedupeKey: `second-merge-fact:${f.seeded.taskId}`,
          previousLifecycleEventId: state.head,
          source: "system",
          payload: {
            type: "TaskCompleted",
            cycle: state.cycle,
            cause: "pr_merged",
            providerOccurredAt: scenario.providerOccurredAt,
          },
        });
      });
      expect(appended.applied).toBe(scenario.applied);
      expect(
        (
          await db
            .select({ head: taskStates.lastLifecycleEventId, phase: taskStates.phase })
            .from(taskStates)
            .where(eq(taskStates.taskId, f.seeded.taskId))
        )[0],
      ).toEqual({ head: appended.event.id, phase: "closed" });

      // The review still names the first merge fact. It wins only while that
      // fact is the applied close owner.
      expect(
        (await loadTaskResultViews(db, f.seeded.taskId)).winningAcceptedResult?.currentAttemptId ??
          null,
      ).toBe(scenario.applied ? null : f.attempt.attemptId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["regular", "goal"] as const)(
    "accept-and-merge persists and rechecks the exact publication for %s without revision authority",
    async (kind) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedPublishedResult(db, 6);
        await updateTaskPolicy(db, f.seeded.taskId, { kind });
        expect((await loadTaskResultViews(db, f.seeded.taskId)).currentResult).toMatchObject({
          canMemberAccept: true,
          canMemberAcceptAndMerge: true,
        });
        const merged = {
          id: f.providerPullRequestId,
          number: 5106,
          state: "merged" as const,
          webUrl: "https://github.com/o/r/pull/5106",
          targetBranch: "main",
          sourceRepositoryId: "7",
          targetRepositoryId: "7",
          mergeable: true,
          headBranch: f.branch,
          headSha: f.submittedHeadSha,
          mergeCommitSha: "f".repeat(40),
        };
        const getPullRequestStatus = vi.fn().mockResolvedValue({ ...merged, state: "open" });
        const mergePullRequest = vi.fn().mockResolvedValue(merged);
        vi.mocked(pinnedProvider).mockReturnValue({
          getPullRequestStatus,
          mergePullRequest,
        } as never);

        const accepted = await acceptAndMergeResult(db, {
          projectId: f.seeded.projectId,
          taskId: f.seeded.taskId,
          resultId: f.attempt.resultId,
          attemptId: f.attempt.attemptId,
          resultPublicationId: f.publicationId,
          actorUserId: f.seeded.userId,
          commandId: "member-merge-exact-publication",
          expectedRevision: 999,
          expectedCycle: 999,
        });

        expect(accepted).toMatchObject({ decision: "accept", acceptedHeadSha: f.submittedHeadSha });
        expect(mergePullRequest).toHaveBeenCalledTimes(1);
        const [command] = await db
          .select()
          .from(resultMemberMergeCommands)
          .where(eq(resultMemberMergeCommands.attemptId, f.attempt.attemptId));
        expect(command).toMatchObject({
          state: "committed",
          resultPublicationId: f.publicationId,
        });
        // The acceptance is the member-less `provider_merge` review; the member
        // comes from the bound merge command.
        const reviews = await db
          .select({ decision: resultReviews.decision, actorUserId: resultReviews.actorUserId })
          .from(resultReviews)
          .where(eq(resultReviews.attemptId, f.attempt.attemptId));
        expect(reviews).toContainEqual({ decision: "provider_merge", actorUserId: null });
        await expect(loadResultAcceptor(db, f.attempt.attemptId)).resolves.toBe(f.seeded.userId);
        await expect(
          acceptAndMergeResult(db, {
            projectId: f.seeded.projectId,
            taskId: f.seeded.taskId,
            resultId: f.attempt.resultId,
            attemptId: f.attempt.attemptId,
            resultPublicationId: ulid(),
            actorUserId: f.seeded.userId,
            commandId: "stale-designation",
          }),
        ).rejects.toThrow("exact publication");
        expect(mergePullRequest).toHaveBeenCalledTimes(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([
    { stage: "admission", isChild: true },
    { stage: "admission", isChild: false },
    { stage: "dispatch", isChild: true },
    { stage: "dispatch", isChild: false },
  ])(
    "refuses goal member merge at $stage with completion blocker, direct child $isChild",
    async ({ stage, isChild }) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedPublishedResult(db, 606);
        await updateTaskPolicy(db, f.seeded.taskId, { kind: "goal" });
        const addBlocker = async () => {
          const child = await scaffoldTask(db, {
            accountId: f.seeded.accountId,
            userId: f.seeded.userId,
            withWorker: false,
            taskNumber: 4707,
            taskSlug: "goal-merge-blocker",
          });
          await updateTaskPolicy(db, child.taskId, {
            projectId: f.seeded.projectId,
            relatedTaskId: f.seeded.taskId,
            goalTaskId: isChild ? f.seeded.taskId : null,
          });
          if (!isChild)
            await db
              .update(taskStates)
              .set({ phase: "setup" })
              .where(eq(taskStates.taskId, child.taskId));
        };
        const mergePullRequest = vi.fn();
        vi.mocked(pinnedProvider).mockReturnValue({
          getPullRequestStatus: vi.fn().mockResolvedValue({
            id: f.providerPullRequestId,
            number: 5706,
            state: "open",
            webUrl: "https://github.com/o/r/pull/5706",
            targetBranch: "main",
            sourceRepositoryId: "7",
            targetRepositoryId: "7",
            mergeable: true,
            headBranch: f.branch,
            headSha: f.submittedHeadSha,
            mergeCommitSha: null,
          }),
          mergePullRequest,
        } as never);
        if (stage === "admission") await addBlocker();
        await expect(
          acceptAndMergeResult(
            db,
            memberMergeInput(f, "blocked-goal-merge"),
            stage === "dispatch" ? { afterCommandClaimed: addBlocker } : {},
          ),
        ).rejects.toThrow(
          "Cannot accept this goal while active child tasks or untriaged backlog tasks remain.",
        );
        expect(mergePullRequest).not.toHaveBeenCalled();
        expect(
          await db.select().from(taskResults).where(eq(taskResults.id, f.attempt.resultId)),
        ).toMatchObject([{ state: "open" }]);
        const [command] = await db
          .select()
          .from(resultMemberMergeCommands)
          .where(eq(resultMemberMergeCommands.attemptId, f.attempt.attemptId));
        if (stage === "admission") expect(command).toBeUndefined();
        else expect(command?.providerMutationState).toBe("not_started");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("abandons accept-and-merge when the provider head no longer matches the publication", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResultWithNativeDocumentProposal(db, 7);
      const { source } = f;
      const mergePullRequest = vi.fn();
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus: vi.fn().mockResolvedValue({
          id: f.providerPullRequestId,
          number: 5107,
          state: "open",
          webUrl: "https://github.com/o/r/pull/5107",
          targetBranch: "main",
          sourceRepositoryId: "7",
          targetRepositoryId: "7",
          mergeable: true,
          headBranch: f.branch,
          headSha: "e".repeat(40),
          mergeCommitSha: null,
        }),
        mergePullRequest,
      } as never);

      await expect(
        acceptAndMergeResult(db, {
          projectId: f.seeded.projectId,
          taskId: f.seeded.taskId,
          resultId: f.attempt.resultId,
          attemptId: f.attempt.attemptId,
          resultPublicationId: f.publicationId,
          actorUserId: f.seeded.userId,
          commandId: "member-merge-stale-head",
        }),
      ).rejects.toThrow();

      expect(mergePullRequest).not.toHaveBeenCalled();
      expect(
        await db
          .select()
          .from(providerEventReceipts)
          .where(eq(providerEventReceipts.taskId, f.seeded.taskId)),
      ).toHaveLength(0);
      expect(
        await db
          .select({ state: documentProposals.state })
          .from(documentProposals)
          .where(eq(documentProposals.id, source.proposal.id)),
      ).toEqual([{ state: "pending" }]);
      expect(
        await db
          .select()
          .from(resultReviews)
          .where(eq(resultReviews.attemptId, f.attempt.attemptId)),
      ).toHaveLength(0);
      const [command] = await db
        .select()
        .from(resultMemberMergeCommands)
        .where(eq(resultMemberMergeCommands.attemptId, f.attempt.attemptId));
      expect(command).toMatchObject({ state: "abandoned", lastErrorCode: "authority_lost" });
      expect(
        await db
          .select({ id: events.id })
          .from(events)
          .where(
            and(eq(events.taskId, f.seeded.taskId), eq(events.eventType, "SystemExternalFailed")),
          ),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves proposals untouched when the exact provider pull request is already closed", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResultWithNativeDocumentProposal(db, 31);
      const { source } = f;
      const mergePullRequest = vi.fn();
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus: vi.fn().mockResolvedValue({
          id: f.providerPullRequestId,
          number: 5131,
          state: "closed",
          webUrl: "https://github.com/o/r/pull/5131",
          targetBranch: "main",
          sourceRepositoryId: "7",
          targetRepositoryId: "7",
          mergeable: false,
          headBranch: f.branch,
          headSha: f.submittedHeadSha,
          mergeCommitSha: null,
        }),
        mergePullRequest,
      } as never);

      await expect(
        acceptAndMergeResult(db, memberMergeInput(f, "member-merge-closed-status")),
      ).rejects.toThrow();
      expect(mergePullRequest).not.toHaveBeenCalled();
      expect(
        await db
          .select({ state: documentProposals.state })
          .from(documentProposals)
          .where(eq(documentProposals.id, source.proposal.id)),
      ).toEqual([{ state: "pending" }]);
      expect(
        await db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(eq(taskEffects.effectKind, "result_document_apply")),
      ).toHaveLength(0);
      expect(
        await db
          .select({ id: resultReviews.id })
          .from(resultReviews)
          .where(eq(resultReviews.attemptId, f.attempt.attemptId)),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    { label: "pending", lastErrorCode: undefined },
    { label: "safe-failed", lastErrorCode: "provider_status_unavailable" },
  ])("refuses a legacy $label member merge command", async ({ label, lastErrorCode }) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, label === "pending" ? 8 : 9);
      const commandId = `legacy-${label}-member-merge`;
      await insertLegacyMemberCommand(db, f, { commandId, lastErrorCode });
      const merged = {
        id: f.providerPullRequestId,
        number: 5100 + f.seeded.taskNumber - 4100,
        state: "merged" as const,
        webUrl: `https://github.com/o/r/pull/${String(5100 + f.seeded.taskNumber - 4100)}`,
        targetBranch: "main",
        sourceRepositoryId: "7",
        targetRepositoryId: "7",
        mergeable: true,
        headBranch: f.branch,
        headSha: f.submittedHeadSha,
        mergeCommitSha: "a".repeat(40),
      };
      const mergePullRequest = vi.fn().mockResolvedValue(merged);
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus: vi.fn().mockResolvedValue({ ...merged, state: "open" }),
        mergePullRequest,
      } as never);

      await expect(acceptAndMergeResult(db, memberMergeInput(f, commandId))).rejects.toThrow(
        "another member merge command owns this Result attempt",
      );
      expect(mergePullRequest).not.toHaveBeenCalled();
      const [command] = await db
        .select()
        .from(resultMemberMergeCommands)
        .where(eq(resultMemberMergeCommands.attemptId, f.attempt.attemptId));
      expect(command).toMatchObject({
        state: "pending",
        resultPublicationId: null,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses an ambiguous legacy command without another merge mutation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, 10);
      const commandId = "legacy-ambiguous-member-merge";
      await insertLegacyMemberCommand(db, f, {
        commandId,
        providerMutationState: "ambiguous",
        lastErrorCode: "provider_merge_outcome_unknown",
      });
      const mergePullRequest = vi.fn();
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus: vi.fn().mockResolvedValue({
          id: f.providerPullRequestId,
          number: 5110,
          state: "merged",
          webUrl: "https://github.com/o/r/pull/5110",
          targetBranch: "main",
          sourceRepositoryId: "7",
          targetRepositoryId: "7",
          mergeable: true,
          headBranch: f.branch,
          headSha: f.submittedHeadSha,
          mergeCommitSha: "b".repeat(40),
        }),
        mergePullRequest,
      } as never);

      await expect(acceptAndMergeResult(db, memberMergeInput(f, commandId))).rejects.toThrow(
        "another member merge command owns this Result attempt",
      );
      expect(mergePullRequest).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses conflicting legacy publication evidence without adopting or calling provider", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, 11);
      const commandId = "legacy-conflicting-member-merge";
      await insertLegacyMemberCommand(db, f, { commandId, branch: "another-branch" });

      await expect(acceptAndMergeResult(db, memberMergeInput(f, commandId))).rejects.toThrow(
        "another member merge command owns this Result attempt",
      );
      expect(pinnedProvider).not.toHaveBeenCalled();
      const [command] = await db
        .select()
        .from(resultMemberMergeCommands)
        .where(eq(resultMemberMergeCommands.attemptId, f.attempt.attemptId));
      expect(command).toMatchObject({ state: "pending", resultPublicationId: null });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("accept-and-merge with publish to Canvas", () => {
  beforeEach(() => {
    const client = createFakeSlackClient({
      conversations: { CMERGEPUB: { name: "merge-publish" } },
    });
    setSlackRoutingClientFactory(() => client);
    // Slack Result card arming needs a public origin for the card link.
    vi.stubEnv("UNC_PUBLIC_URL", "https://unc.example");
  });
  afterEach(() => {
    setSlackRoutingClientFactory();
    vi.unstubAllEnvs();
  });

  type Published = Awaited<ReturnType<typeof seedPublishedResult>>;

  /**
   * A published repository Result, optionally on a Slack task, optionally with
   * a create proposal and an update proposal of a task-placed document.
   */
  async function seedMixedResult(
    db: AppDb,
    n: number,
    options: { slack: boolean; proposals: boolean; provider?: "github" | "gitlab" },
  ): Promise<
    Published & { documentIds: string[]; documentPublication?: ResultDocumentPublicationRef }
  > {
    const documentIds: string[] = [];
    const fixture = await seedPublishedResult(
      db,
      n,
      async (seeded) => {
        if (options.slack) {
          const slack = await seedSlackIntegration(db, seeded);
          await bindTaskToSlackConversation(db, seeded, slack.binding, {
            channel: "CMERGEPUB",
            ts: `1700000000.${String(n)}`,
          });
          await updateTaskPolicy(db, seeded.taskId, {
            deliveryCode: "required",
            resultRequirement: "required",
            validationEffort: "off",
          });
        }
        if (!options.proposals) return [];
        const created = await createNativeDocumentProposalSource(db, seeded);
        const updated = await createNativeUpdateProposalSource(db, seeded);
        documentIds.push(created.document.id, updated.base.id);
        return [created.resultRef, updated.resultRef];
      },
      options.provider,
    );
    const documentPublication =
      options.slack && options.proposals
        ? await publicationFor(db, fixture, `mixed-choice-${String(n)}`)
        : undefined;
    return { ...fixture, documentIds, documentPublication };
  }

  async function publicationFor(db: AppDb, f: Published, requestNonce: string) {
    const choices = await prepareResultDocumentPublicationChoices(db, "slack", {
      taskId: f.seeded.taskId,
      resultId: f.attempt.resultId,
      attemptId: f.attempt.attemptId,
      authenticatedSurface: { kind: "web", actorUserId: f.seeded.userId },
      requestNonce,
    });
    expect(choices).toHaveLength(1);
    if (!choices[0]) throw new Error("missing immutable publication choice");
    return choices[0].documentPublication;
  }

  function mergedStatus(f: Published, state: "open" | "merged", headSha = f.submittedHeadSha) {
    return {
      id: f.providerPullRequestId,
      sourceRepositoryId: "7",
      targetRepositoryId: "7",
      number: 5100 + f.seeded.taskNumber - 4100,
      state,
      webUrl: `https://github.com/o/r/pull/${String(5100 + f.seeded.taskNumber - 4100)}`,
      targetBranch: "main",
      mergeable: true,
      headBranch: f.branch,
      headSha,
      mergeCommitSha: state === "merged" ? "d".repeat(40) : null,
    };
  }

  function expectedReviewHash(
    receiptId: string,
    publicationId: string,
    documentPublication: ResultDocumentPublicationRef | null,
  ) {
    return createHash("sha256")
      .update(JSON.stringify({ documentPublication, publicationId, receiptId }))
      .digest("hex");
  }

  async function providerReview(db: AppDb, attemptId: string) {
    const rows = await db
      .select({
        decision: resultReviews.decision,
        documentPublication: resultReviews.documentPublication,
        requestHash: resultReviews.requestHash,
        receiptId: resultReviews.providerEventReceiptId,
        publicationId: resultReviews.resultPublicationId,
      })
      .from(resultReviews)
      .where(eq(resultReviews.attemptId, attemptId));
    expect(rows).toHaveLength(1);
    const [row] = rows;
    if (!row?.receiptId || !row.publicationId) throw new Error("provider review missing");
    return { ...row, receiptId: row.receiptId, publicationId: row.publicationId };
  }

  async function memberCommand(db: AppDb, attemptId: string) {
    const [command] = await db
      .select()
      .from(resultMemberMergeCommands)
      .where(eq(resultMemberMergeCommands.attemptId, attemptId));
    return command;
  }

  async function settleDocumentApplication(db: AppDb) {
    const [effect] = await claimEffects(db, { kinds: ["result_document_apply"], limit: 1 });
    if (!effect) throw new Error("document application effect missing");
    await expect(handleResultDocumentApplyEffect(db, effect)).resolves.toEqual({
      outcome: "settled",
    });
  }

  async function publishRequests(db: AppDb) {
    return db
      .select({
        documentId: canvasSyncRequests.documentId,
        projectId: canvasSyncRequests.projectId,
        hostTaskId: canvasSyncRequests.hostTaskId,
        reason: canvasSyncRequests.reason,
      })
      .from(canvasSyncRequests)
      .where(eq(canvasSyncRequests.reason, "publish"));
  }

  async function expectPublished(db: AppDb, f: Published & { documentIds: string[] }) {
    const requests = await publishRequests(db);
    expect(requests).toHaveLength(f.documentIds.length);
    expect(requests).toEqual(
      expect.arrayContaining(
        f.documentIds.map((documentId) => ({
          documentId,
          projectId: f.seeded.projectId,
          hostTaskId: f.seeded.taskId,
          reason: "publish",
        })),
      ),
    );
  }

  async function expectMovedToLibrary(db: AppDb, documentIds: readonly string[]) {
    for (const documentId of documentIds) {
      expect(
        await db
          .select({ placement: documents.placement, taskId: documents.taskId })
          .from(documents)
          .where(eq(documents.id, documentId)),
      ).toEqual([{ placement: "library", taskId: null }]);
    }
  }

  async function attemptState(db: AppDb, attemptId: string) {
    const [row] = await db
      .select({ state: resultAttempts.state })
      .from(resultAttempts)
      .where(eq(resultAttempts.id, attemptId));
    return row?.state;
  }

  it("refuses a publish replay of a legacy command and keeps its absent publication selection", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedMixedResult(db, 66, { slack: true, proposals: true });
      const commandId = "legacy-publish-replay-member-merge";
      await insertLegacyMemberCommand(db, f, { commandId });
      const getPullRequestStatus = vi.fn();
      const mergePullRequest = vi.fn();
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus,
        mergePullRequest,
      } as never);

      await expect(
        acceptAndMergeResult(db, {
          ...memberMergeInput(f, commandId),
          documentPublication: f.documentPublication,
        }),
      ).rejects.toThrow("another member merge command owns this Result attempt");
      expect(getPullRequestStatus).not.toHaveBeenCalled();
      expect(mergePullRequest).not.toHaveBeenCalled();
      expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
        state: "pending",
        resultPublicationId: null,
        documentPublication: null,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("freezes the exact ref on the command and review, then arms publish requests after the apply", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedMixedResult(db, 60, { slack: true, proposals: true });
      const mergePullRequest = vi.fn().mockResolvedValue(mergedStatus(f, "merged"));
      const getPullRequestStatus = vi
        .fn()
        .mockResolvedValueOnce(mergedStatus(f, "open"))
        .mockResolvedValue(mergedStatus(f, "merged"));
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus,
        mergePullRequest,
      } as never);
      const otherPublication = await publicationFor(db, f, "different-mixed-choice");
      const input = {
        ...memberMergeInput(f, "merge-publish-mixed"),
        documentPublication: f.documentPublication,
      };

      await expect(acceptAndMergeResult(db, input)).resolves.toBeNull();
      expect(mergePullRequest).toHaveBeenCalledTimes(1);
      expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
        documentPublication: f.documentPublication,
        commandId: "merge-publish-mixed",
      });
      const review = await providerReview(db, f.attempt.attemptId);
      expect(review).toMatchObject({
        decision: "provider_merge",
        documentPublication: f.documentPublication,
      });
      expect(review.requestHash).toBe(
        expectedReviewHash(review.receiptId, review.publicationId, f.documentPublication ?? null),
      );
      expect(review.requestHash).not.toBe(
        expectedReviewHash(review.receiptId, review.publicationId, null),
      );
      // Nothing is armed before the documents apply.
      expect(await publishRequests(db)).toEqual([]);

      // The same command id with another ref is a different command.
      await expect(
        acceptAndMergeResult(db, { ...input, documentPublication: otherPublication }),
      ).rejects.toThrow();
      expect(mergePullRequest).toHaveBeenCalledTimes(1);

      await settleDocumentApplication(db);
      expect(await attemptState(db, f.attempt.attemptId)).toBe("accepted");
      await expectMovedToLibrary(db, f.documentIds);
      await expectPublished(db, f);

      await expect(acceptAndMergeResult(db, input)).resolves.toMatchObject({
        decision: "accept",
        replayed: true,
      });
      expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
        state: "committed",
        documentPublication: f.documentPublication,
      });
      expect(mergePullRequest).toHaveBeenCalledTimes(1);
      await expectPublished(db, f);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("publishes when the pull request is already merged at the first status read", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedMixedResult(db, 61, { slack: true, proposals: true });
      const mergePullRequest = vi.fn();
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus: vi.fn().mockResolvedValue(mergedStatus(f, "merged")),
        mergePullRequest,
      } as never);

      await expect(
        acceptAndMergeResult(db, {
          ...memberMergeInput(f, "merge-publish-premerged"),
          documentPublication: f.documentPublication,
        }),
      ).resolves.toBeNull();
      expect(mergePullRequest).not.toHaveBeenCalled();
      expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
        providerMutationState: "not_started",
        documentPublication: f.documentPublication,
      });
      const review = await providerReview(db, f.attempt.attemptId);
      expect(review).toMatchObject({
        decision: "provider_merge",
        documentPublication: f.documentPublication,
      });

      await settleDocumentApplication(db);
      expect(await attemptState(db, f.attempt.attemptId)).toBe("accepted");
      await expectMovedToLibrary(db, f.documentIds);
      await expectPublished(db, f);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  describe("a merge handed to its document application", () => {
    type Provider = "github" | "gitlab";

    function openStatus(f: Published, provider: Provider) {
      const open = mergedStatus(f, "open");
      return provider === "gitlab"
        ? { ...open, webUrl: `https://gitlab.example/o/r/-/merge_requests/${String(open.number)}` }
        : open;
    }

    /**
     * The merge `ProviderOp` status. GitLab answers with its post-PUT read of
     * the merge request; GitHub stamps the PUT's `merged`/`sha` onto the
     * status it read before the PUT.
     */
    function mergeResponse(f: Published, provider: Provider) {
      const open = openStatus(f, provider);
      return provider === "gitlab"
        ? {
            ...open,
            state: "merged" as const,
            mergeable: null,
            mergeabilityState: "unknown" as const,
            mergeCommitSha: "d".repeat(40),
            mergedAt: "2026-09-06T06:00:00.000Z",
          }
        : { ...open, state: "merged" as const, mergeCommitSha: "d".repeat(40) };
    }

    /** The forge reads the pull request open until the merge, then merged. */
    function mockProvider(f: Published, provider: Provider) {
      const mergePullRequest = vi.fn().mockResolvedValue(mergeResponse(f, provider));
      const getPullRequestStatus = vi
        .fn()
        .mockResolvedValueOnce(openStatus(f, provider))
        .mockResolvedValue(mergeResponse(f, provider));
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus,
        mergePullRequest,
      } as never);
      return { getPullRequestStatus, mergePullRequest };
    }

    async function effectOf(
      db: AppDb,
      taskId: string,
      kind: "result_member_merge" | "result_document_apply",
    ) {
      const rows = await db
        .select()
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, taskId), eq(taskEffects.effectKind, kind)));
      expect(rows).toHaveLength(1);
      const [row] = rows;
      if (!row) throw new Error(`${kind} effect missing`);
      return row;
    }

    /** Passing the recheck: make the waiting effect due now instead of sleeping. */
    async function makeDue(db: AppDb, effectId: string) {
      await db
        .update(taskEffects)
        .set({ availableAt: sql`date_trunc('milliseconds', now())` })
        .where(eq(taskEffects.id, effectId));
    }

    async function runMergeEffect(db: AppDb, effectId: string) {
      const outcomes: EffectHandlerResult[] = [];
      await runEffectSweep(db, {
        effectIds: [effectId],
        handlers: {
          ...EFFECT_HANDLERS,
          result_member_merge: async (effect) => {
            const outcome = await handleResultMemberMergeEffect(db, effect);
            outcomes.push(outcome);
            return outcome;
          },
        },
      });
      return outcomes;
    }

    async function runApplication(db: AppDb, taskId: string) {
      const application = await effectOf(db, taskId, "result_document_apply");
      await makeDue(db, application.id);
      await runEffectSweep(db, { effectIds: [application.id] });
    }

    /** Proposal states and revision tips of the Result's documents. */
    async function documentHeads(db: AppDb, documentIds: string[]) {
      return {
        proposals: await db
          .select({
            documentId: documentProposals.documentId,
            number: documentProposals.number,
            state: documentProposals.state,
          })
          .from(documentProposals)
          .where(inArray(documentProposals.documentId, documentIds))
          .orderBy(documentProposals.documentId, documentProposals.number),
        revisions: await db
          .select({
            id: documents.id,
            placement: documents.placement,
            currentRevisionId: documents.currentRevisionId,
          })
          .from(documents)
          .where(inArray(documents.id, documentIds))
          .orderBy(documents.id),
      };
    }

    function waiting(attempts = 1) {
      return {
        state: "pending",
        attempts,
        retryAttempts: 0,
        retryFirstFailedAt: null,
        lastError: null,
        leaseToken: null,
      };
    }

    it.each(["github", "gitlab"] as const)(
      "settles a %s merge in one attempt once the document application commits it",
      async (provider) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const f = await seedMixedResult(db, 270 + (provider === "github" ? 0 : 1), {
            slack: false,
            proposals: true,
            provider,
          });
          const { mergePullRequest } = mockProvider(f, provider);

          await expect(
            acceptAndMergeResult(db, memberMergeInput(f, `merge-${provider}-first`)),
          ).resolves.toBeNull();
          expect(mergePullRequest).toHaveBeenCalledTimes(1);
          const merge = await effectOf(db, f.seeded.taskId, "result_member_merge");
          expect(merge).toMatchObject(waiting());
          expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
            state: "reconciling",
            providerMutationState: "dispatched",
          });

          await runApplication(db, f.seeded.taskId);
          expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
            state: "committed",
          });
          expect(await attemptState(db, f.attempt.attemptId)).toBe("accepted");
          expect(await effectOf(db, f.seeded.taskId, "result_member_merge")).toMatchObject({
            state: "succeeded",
            attempts: 1,
            retryAttempts: 0,
            lastError: null,
          });
          expect(mergePullRequest).toHaveBeenCalledTimes(1);
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    it("rechecks a slow application without a provider read or another charged attempt", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedMixedResult(db, 272, { slack: false, proposals: true });
        const { getPullRequestStatus, mergePullRequest } = mockProvider(f, "github");
        await expect(
          acceptAndMergeResult(db, memberMergeInput(f, "merge-slow-application")),
        ).resolves.toBeNull();
        const merge = await effectOf(db, f.seeded.taskId, "result_member_merge");
        const reads = getPullRequestStatus.mock.calls.length;

        await makeDue(db, merge.id);
        expect(await runMergeEffect(db, merge.id)).toEqual([{ outcome: "wait_deferred" }]);
        expect(await effectOf(db, f.seeded.taskId, "result_member_merge")).toMatchObject(waiting());
        expect(getPullRequestStatus).toHaveBeenCalledTimes(reads);
        expect(mergePullRequest).toHaveBeenCalledTimes(1);

        await runApplication(db, f.seeded.taskId);
        expect(await effectOf(db, f.seeded.taskId, "result_member_merge")).toMatchObject({
          state: "succeeded",
          attempts: 1,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("completes a recheck whose application committed the command while it held the lease", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedMixedResult(db, 273, { slack: false, proposals: true });
        const { getPullRequestStatus } = mockProvider(f, "github");
        await expect(
          acceptAndMergeResult(db, memberMergeInput(f, "merge-application-race")),
        ).resolves.toBeNull();
        const merge = await effectOf(db, f.seeded.taskId, "result_member_merge");
        const reads = getPullRequestStatus.mock.calls.length;

        await makeDue(db, merge.id);
        const outcomes: string[] = [];
        await runEffectSweep(db, {
          effectIds: [merge.id],
          handlers: {
            ...EFFECT_HANDLERS,
            result_member_merge: async (effect) => {
              // The application commits the command while the recheck holds the lease.
              await runApplication(db, f.seeded.taskId);
              const outcome = await handleResultMemberMergeEffect(db, effect);
              outcomes.push(outcome.outcome);
              return outcome;
            },
          },
        });
        expect(outcomes).toEqual(["settled"]);
        expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
          state: "committed",
        });
        expect(await effectOf(db, f.seeded.taskId, "result_member_merge")).toMatchObject({
          state: "succeeded",
          attempts: 1,
          retryAttempts: 0,
        });
        expect(getPullRequestStatus).toHaveBeenCalledTimes(reads);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("re-arms the application from the committed review once its owner dies unstarted", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedMixedResult(db, 274, { slack: false, proposals: true });
        const { mergePullRequest } = mockProvider(f, "github");
        await expect(
          acceptAndMergeResult(db, memberMergeInput(f, "merge-application-released")),
        ).resolves.toBeNull();
        const merge = await effectOf(db, f.seeded.taskId, "result_member_merge");
        const released = await effectOf(db, f.seeded.taskId, "result_document_apply");
        await db.transaction((tx) => recoverResultDocumentApplication(tx, released, new Date()));
        expect(
          await db
            .select({
              state: taskEffects.state,
              execution: taskEffects.resultDocumentExecutionState,
            })
            .from(taskEffects)
            .where(eq(taskEffects.id, released.id)),
        ).toEqual([{ state: "dead", execution: "released" }]);

        await makeDue(db, merge.id);
        expect(await runMergeEffect(db, merge.id)).toEqual([{ outcome: "wait_deferred" }]);
        expect(mergePullRequest).toHaveBeenCalledTimes(1);
        const [rearmed] = await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, f.seeded.taskId),
              eq(taskEffects.effectKind, "result_document_apply"),
              eq(taskEffects.state, "pending"),
            ),
          );
        expect(rearmed?.id).toBeDefined();
        expect(rearmed?.id).not.toBe(released.id);

        await makeDue(db, rearmed?.id ?? "");
        await runEffectSweep(db, { effectIds: [rearmed?.id ?? ""] });
        expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
          state: "committed",
        });
        expect(await attemptState(db, f.attempt.attemptId)).toBe("accepted");
        expect(await effectOf(db, f.seeded.taskId, "result_member_merge")).toMatchObject({
          state: "succeeded",
        });
        expect(mergePullRequest).toHaveBeenCalledTimes(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("waits without a provider read when a webhook handoff commits before the command claim", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedMixedResult(db, 276, { slack: false, proposals: true });
        const { getPullRequestStatus, mergePullRequest } = mockProvider(f, "github");
        await expect(
          acceptAndMergeResult(db, memberMergeInput(f, "merge-webhook-before-claim"), {
            beforeCommandClaim: async () => {
              await handleInboxPrEvent(db, f, terminal(f, "merged"));
            },
          }),
        ).resolves.toBeNull();
        expect(getPullRequestStatus).not.toHaveBeenCalled();
        expect(mergePullRequest).not.toHaveBeenCalled();
        expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
          state: "reconciling",
          providerMutationState: "not_started",
        });
        expect(await effectOf(db, f.seeded.taskId, "result_member_merge")).toMatchObject(waiting());

        await runApplication(db, f.seeded.taskId);
        expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
          state: "committed",
        });
        expect(await attemptState(db, f.attempt.attemptId)).toBe("accepted");
        expect(await effectOf(db, f.seeded.taskId, "result_member_merge")).toMatchObject({
          state: "succeeded",
          attempts: 1,
          retryAttempts: 0,
          lastError: null,
        });
        expect(getPullRequestStatus).not.toHaveBeenCalled();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("rechecks a reconciling command whose probe saw no application when a webhook arms one before the claim", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedMixedResult(db, 277, { slack: false, proposals: true });
        const { getPullRequestStatus, mergePullRequest } = mockProvider(f, "github");
        const input = memberMergeInput(f, "merge-reconciling-webhook-before-claim");
        await expect(
          acceptAndMergeResult(db, input, {
            afterCommandReserved: () => Promise.reject(new Error("reserved")),
          }),
        ).rejects.toThrow("reserved");
        // A reconciling command with no provider review or application, as a
        // failed status-receipt ingress leaves it.
        await db
          .update(resultMemberMergeCommands)
          .set({ state: "reconciling" })
          .where(eq(resultMemberMergeCommands.attemptId, f.attempt.attemptId));

        await expect(
          acceptAndMergeResult(db, input, {
            beforeCommandClaim: async () => {
              await handleInboxPrEvent(db, f, terminal(f, "merged"));
            },
          }),
        ).resolves.toBeNull();
        expect(getPullRequestStatus).not.toHaveBeenCalled();
        expect(mergePullRequest).not.toHaveBeenCalled();
        expect(await effectOf(db, f.seeded.taskId, "result_member_merge")).toMatchObject(waiting());

        await runApplication(db, f.seeded.taskId);
        expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
          state: "committed",
        });
        expect(await effectOf(db, f.seeded.taskId, "result_member_merge")).toMatchObject({
          state: "succeeded",
          attempts: 1,
        });
        expect(getPullRequestStatus).not.toHaveBeenCalled();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("commits the merge without publishing once a reopen cancels the Result under a started application", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedMixedResult(db, 275, { slack: false, proposals: true });
        const { getPullRequestStatus, mergePullRequest } = mockProvider(f, "github");
        await expect(
          acceptAndMergeResult(db, memberMergeInput(f, "merge-application-compensated")),
        ).resolves.toBeNull();
        const merge = await effectOf(db, f.seeded.taskId, "result_member_merge");
        const application = await effectOf(db, f.seeded.taskId, "result_document_apply");
        const unapplied = await documentHeads(db, f.documentIds);
        expect(unapplied.proposals.map((proposal) => proposal.state)).toEqual([
          "pending",
          "pending",
        ]);
        await db
          .update(taskEffects)
          .set({
            resultDocumentExecutionState: "started",
            resultDocumentExecutionStartedAt: sql`date_trunc('milliseconds', now())`,
          })
          .where(eq(taskEffects.id, application.id));
        const [state] = await db
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, f.seeded.taskId));
        if (!state) throw new Error("task state missing");
        // The reopen command's owner mutation cancels the prior cycle's open Result.
        const reopened = await db.transaction(async (tx) => {
          const applied = await appendAndProjectTaskLifecycle(tx, {
            taskId: f.seeded.taskId,
            dedupeKey: ulid(),
            previousLifecycleEventId: state.lastLifecycleEventId,
            source: "user",
            payload: { type: "TaskReopened", previousCycle: state.cycle, cycle: state.cycle + 1 },
          });
          await cancelPriorCycleOpenResultInTransaction(tx, {
            taskId: f.seeded.taskId,
            reopenedCycle: state.cycle + 1,
          });
          return applied;
        });
        expect(reopened.applied).toBe(true);
        expect(
          await db
            .select({ state: taskResults.state })
            .from(taskResults)
            .where(eq(taskResults.id, f.attempt.resultId)),
        ).toEqual([{ state: "cancelled" }]);

        await runApplication(db, f.seeded.taskId);
        // Compensation's recovery re-arms the started application; it no longer
        // holds the cancelled Result's attempt, so the merge does not wait on it.
        expect(
          await db
            .select({
              state: taskEffects.state,
              execution: taskEffects.resultDocumentExecutionState,
              lastError: taskEffects.lastError,
            })
            .from(taskEffects)
            .where(eq(taskEffects.id, application.id)),
        ).toEqual([
          { state: "pending", execution: "started", lastError: "application_reconcile_required" },
        ]);
        await makeDue(db, merge.id);

        const outcomes = await runMergeEffect(db, merge.id);

        expect(outcomes).toEqual([{ outcome: "succeeded" }]);
        expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
          state: "committed",
        });
        expect(await effectOf(db, f.seeded.taskId, "result_member_merge")).toMatchObject({
          state: "succeeded",
        });
        expect(mergePullRequest).toHaveBeenCalledTimes(1);
        expect(await publishRequests(db)).toEqual([]);
        expect(getPullRequestStatus).toHaveBeenCalledOnce();
        // The cancelled attempt's proposals stay unapplied: no new revision tips.
        expect(await documentHeads(db, f.documentIds)).toEqual(unapplied);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  it("settles an ambiguous publish merge from a later webhook and a fresh effect claim", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedMixedResult(db, 62, { slack: true, proposals: true });
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus: vi.fn().mockResolvedValue(mergedStatus(f, "open")),
        mergePullRequest: vi.fn().mockRejectedValue(new Error("socket hang up")),
      } as never);

      await expect(
        acceptAndMergeResult(db, {
          ...memberMergeInput(f, "merge-publish-ambiguous"),
          documentPublication: f.documentPublication,
        }),
      ).rejects.toThrow("provider_merge_unresolved");
      expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
        providerMutationState: "ambiguous",
        documentPublication: f.documentPublication,
      });
      expect(
        await db
          .select()
          .from(resultReviews)
          .where(eq(resultReviews.attemptId, f.attempt.attemptId)),
      ).toEqual([]);

      if (!f.documentPublication) throw new Error("missing selected publication");
      expect(
        (
          await db
            .select()
            .from(slackCanvasPublishRequests)
            .where(eq(slackCanvasPublishRequests.id, f.documentPublication.requestId))
        )[0],
      ).toMatchObject({
        consumedActorUserId: f.seeded.userId,
        consumedCommandId: "merge-publish-ambiguous",
      });
      await db
        .update(slackCanvasPublishRequests)
        .set({ expiresAt: sql`CURRENT_TIMESTAMP - interval '1 minute'` })
        .where(eq(slackCanvasPublishRequests.id, f.documentPublication.requestId));
      // A restart: the webhook arrives on a new call stack; only rows carry intent.
      vi.mocked(pinnedProvider).mockReset();
      await applyProviderPrTerminal(f.project, terminal(f, "merged"));
      const review = await providerReview(db, f.attempt.attemptId);
      expect(review).toMatchObject({
        decision: "provider_merge",
        documentPublication: f.documentPublication,
      });
      expect(review.requestHash).toBe(
        expectedReviewHash(review.receiptId, review.publicationId, f.documentPublication ?? null),
      );
      expect(await publishRequests(db)).toEqual([]);

      await settleDocumentApplication(db);
      expect(await attemptState(db, f.attempt.attemptId)).toBe("accepted");
      await expectMovedToLibrary(db, f.documentIds);
      await expectPublished(db, f);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("accepts a merge over a finding decision that appears before the handoff reconciles", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedMixedResult(db, 80, { slack: true, proposals: true });
      const mergePullRequest = vi.fn().mockResolvedValue(mergedStatus(f, "merged"));
      const getPullRequestStatus = vi
        .fn()
        .mockResolvedValueOnce(mergedStatus(f, "open"))
        .mockResolvedValue(mergedStatus(f, "merged"));
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus,
        mergePullRequest,
      } as never);
      const input = {
        ...memberMergeInput(f, "merge-publish-held"),
        documentPublication: f.documentPublication,
      };
      let findingId = "";
      const statusReceipts = () =>
        db
          .select({ id: providerEventReceipts.id })
          .from(providerEventReceipts)
          .where(eq(providerEventReceipts.deliveryId, `provider-status:${commandRowId}`));
      const documentApplications = () =>
        db
          .select({ state: taskEffects.state, payload: taskEffects.payload })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.effectKind, "result_document_apply"),
              eq(taskEffects.target, f.attempt.attemptId),
            ),
          );
      let commandRowId = "";

      // The merge lands, then an owner decision appears before the provider
      // handoff reconciles it.
      await expect(
        acceptAndMergeResult(db, input, {
          afterProviderMerge: async () => {
            const round = await seedValidationRound(db, f.seeded, {
              target: {
                targetKind: "result",
                resultId: f.attempt.resultId,
                attemptId: f.attempt.attemptId,
              },
              status: "settled",
              passes: [
                {
                  kind: "result",
                  status: "completed",
                  validatorAgentId: f.seeded.coordinator.id,
                  requestedRoleId: f.seeded.workerRoleId,
                  requestedRoleSlug: "worker",
                  purpose: "fresh",
                  isReverification: false,
                  requesterKind: "system",
                },
              ],
            });
            const validationId = round.passes[0]?.id;
            if (!validationId) throw new Error("validation pass missing");
            ({ findingId } = await seedPendingDecisionFinding(db, f.seeded, {
              validationId,
              validatorAgentId: f.seeded.coordinator.id,
              severity: "MINOR",
              proposal: "Keep the compatibility alias?",
            }));
          },
        }),
      ).resolves.toBeNull();
      expect(mergePullRequest).toHaveBeenCalledTimes(1);
      const held = await memberCommand(db, f.attempt.attemptId);
      if (!held) throw new Error("member merge command missing");
      commandRowId = held.id;
      expect(held).toMatchObject({
        state: "reconciling",
        documentPublication: f.documentPublication,
      });
      expect(await providerReview(db, f.attempt.attemptId)).toMatchObject({
        decision: "provider_merge",
        documentPublication: f.documentPublication,
      });
      expect(await statusReceipts()).toHaveLength(1);

      // The member's merge is the acceptance: the decision that appeared
      // after the merge resolves and its finding closes accepted.
      const [armed] = await documentApplications();
      expect(armed?.state).toBe("pending");
      expect(armed?.payload).toMatchObject({
        repositoryMerge: {
          memberMerge: {
            commandRowId,
            commandId: "merge-publish-held",
            documentPublication: f.documentPublication,
          },
        },
      });
      expect(
        await db
          .select({
            status: validationFindings.status,
            closedReason: validationFindings.closedReason,
            decisionStatus: validationFindings.decisionStatus,
          })
          .from(validationFindings)
          .where(eq(validationFindings.id, findingId)),
      ).toEqual([{ status: "closed", closedReason: "accepted", decisionStatus: "resolved" }]);
      expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({ state: "reconciling" });
      expect(await publishRequests(db)).toEqual([]);

      await settleDocumentApplication(db);
      expect(await attemptState(db, f.attempt.attemptId)).toBe("accepted");
      await expectMovedToLibrary(db, f.documentIds);
      await expectPublished(db, f);
      expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
        state: "committed",
        documentPublication: f.documentPublication,
      });

      // A second retry replays the committed command and writes nothing.
      const statusReads = getPullRequestStatus.mock.calls.length;
      await expect(acceptAndMergeResult(db, input)).resolves.toMatchObject({
        decision: "accept",
        replayed: true,
      });
      expect(getPullRequestStatus).toHaveBeenCalledTimes(statusReads);
      expect(mergePullRequest).toHaveBeenCalledTimes(1);
      expect(await statusReceipts()).toHaveLength(1);
      expect(await providerReview(db, f.attempt.attemptId)).toMatchObject({
        decision: "provider_merge",
      });
      expect(await documentApplications()).toEqual([
        expect.objectContaining({ state: "succeeded" }),
      ]);
      await expectPublished(db, f);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not publish when an abandoned publish command is followed by an external merge", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedMixedResult(db, 63, { slack: true, proposals: true });
      const mergePullRequest = vi.fn();
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus: vi.fn().mockResolvedValue(mergedStatus(f, "open", "e".repeat(40))),
        mergePullRequest,
      } as never);

      await expect(
        acceptAndMergeResult(db, {
          ...memberMergeInput(f, "merge-publish-abandoned"),
          documentPublication: f.documentPublication,
        }),
      ).rejects.toThrow();
      expect(mergePullRequest).not.toHaveBeenCalled();
      expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
        state: "abandoned",
        documentPublication: f.documentPublication,
      });

      await applyProviderPrTerminal(f.project, terminal(f, "merged"));
      const review = await providerReview(db, f.attempt.attemptId);
      expect(review).toMatchObject({ decision: "provider_merge", documentPublication: null });
      expect(review.requestHash).toBe(
        expectedReviewHash(review.receiptId, review.publicationId, null),
      );

      await settleDocumentApplication(db);
      expect(await attemptState(db, f.attempt.attemptId)).toBe("accepted");
      // A Slack task still moves its documents; only publication is withheld.
      await expectMovedToLibrary(db, f.documentIds);
      expect(await publishRequests(db)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves a publish command to the document application when a retry follows the webhook handoff", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedMixedResult(db, 70, { slack: true, proposals: true });
      const mergePullRequest = vi.fn();
      const getPullRequestStatus = vi.fn().mockResolvedValue(mergedStatus(f, "merged"));
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus,
        mergePullRequest,
      } as never);
      const input = {
        ...memberMergeInput(f, "merge-publish-retry-after-handoff"),
        documentPublication: f.documentPublication,
      };
      await expect(
        acceptAndMergeResult(db, input, {
          afterCommandReserved: () => Promise.reject(new Error("reserved")),
        }),
      ).rejects.toThrow("reserved");

      // The webhook handoff runs while the command is still not_started.
      await handleInboxPrEvent(db, f, terminal(f, "merged"));
      expect(await providerReview(db, f.attempt.attemptId)).toMatchObject({
        decision: "provider_merge",
        documentPublication: f.documentPublication,
      });

      // The member retries the same command before the documents apply. The
      // handoff moved the command to reconciling and its application holds the
      // attempt, so the retry waits for it without reading the provider.
      await expect(acceptAndMergeResult(db, input)).resolves.toBeNull();
      expect(getPullRequestStatus).not.toHaveBeenCalled();
      expect(mergePullRequest).not.toHaveBeenCalled();
      expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
        state: "reconciling",
        documentPublication: f.documentPublication,
      });

      await settleDocumentApplication(db);
      expect(await attemptState(db, f.attempt.attemptId)).toBe("accepted");
      await expectMovedToLibrary(db, f.documentIds);
      await expectPublished(db, f);
      expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({ state: "committed" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reconciles a pending command that a committed provider merge review speaks for", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedMixedResult(db, 71, { slack: true, proposals: true });
      const mergePullRequest = vi.fn();
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus: vi.fn().mockResolvedValue(mergedStatus(f, "merged")),
        mergePullRequest,
      } as never);
      const input = {
        ...memberMergeInput(f, "merge-publish-pending-after-handoff"),
        documentPublication: f.documentPublication,
      };
      await expect(
        acceptAndMergeResult(db, input, {
          afterCommandReserved: () => Promise.reject(new Error("reserved")),
        }),
      ).rejects.toThrow("reserved");
      await applyProviderPrTerminal(f.project, terminal(f, "merged"));
      // A command the handoff left pending, as rows written before the handoff
      // moved commands to reconciling are.
      await db
        .update(resultMemberMergeCommands)
        .set({ state: "pending" })
        .where(eq(resultMemberMergeCommands.attemptId, f.attempt.attemptId));

      await expect(acceptAndMergeResult(db, input)).resolves.toBeNull();
      expect(mergePullRequest).not.toHaveBeenCalled();
      expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
        state: "reconciling",
        documentPublication: f.documentPublication,
      });

      await settleDocumentApplication(db);
      expect(await attemptState(db, f.attempt.attemptId)).toBe("accepted");
      await expectPublished(db, f);
      expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({ state: "committed" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /** The webhook of the merge the member's provider call made, same merge commit. */
  function memberMergeWebhook(f: Published) {
    return { ...terminal(f, "merged"), mergeCommitSha: "d".repeat(40) };
  }

  /**
   * Ingest the merge webhook without its inline sweep, then run the reconcile
   * effect directly so a failure surfaces here.
   */
  async function reconcileMergeWebhook(db: AppDb, f: Published) {
    vi.mocked(runEffectSweep).mockResolvedValueOnce({
      claimed: 0,
      completed: 0,
      failed: 0,
      ambiguous: 0,
      notImplemented: 0,
      lostLease: 0,
    });
    await handleInboxPrEvent(db, f, memberMergeWebhook(f));
    const reconcile = skippedInlineReconcile();
    await expect(handleProviderMergeReconcileEffect(db, reconcile)).resolves.toMatchObject({
      outcome: "settled",
    });
  }

  async function resultState(db: AppDb, resultId: string) {
    const [row] = await db
      .select({ state: taskResults.state })
      .from(taskResults)
      .where(eq(taskResults.id, resultId));
    return row?.state;
  }

  const releasedClaim = {
    claimToken: null,
    claimExpiresAt: null,
    providerCallDeadlineAt: null,
    takeoverReadyAt: null,
  };

  function mergingProvider(f: Published) {
    const mergePullRequest = vi.fn().mockResolvedValue(mergedStatus(f, "merged"));
    vi.mocked(pinnedProvider).mockReturnValue({
      getPullRequestStatus: vi
        .fn()
        .mockResolvedValueOnce(mergedStatus(f, "open"))
        .mockResolvedValue(mergedStatus(f, "merged")),
      mergePullRequest,
    } as never);
    return mergePullRequest;
  }

  it.each([
    ["the member request settles", "continue"],
    ["the member request crashes before settling", "crash"],
  ] as const)(
    "accepts a plain merge whose webhook lands while the member holds its claim: %s",
    async (_label, after) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedMixedResult(db, after === "continue" ? 72 : 73, {
          slack: false,
          proposals: false,
        });
        const mergePullRequest = mergingProvider(f);
        const input = memberMergeInput(f, `merge-plain-claimed-${after}`);

        const request = acceptAndMergeResult(db, input, {
          afterProviderMerge: async () => {
            const claimed = await memberCommand(db, f.attempt.attemptId);
            expect(claimed).toMatchObject({
              state: "pending",
              providerMutationState: "dispatched",
            });
            expect(claimed?.claimToken).not.toBeNull();
            await reconcileMergeWebhook(db, f);
            expect(await resultState(db, f.attempt.resultId)).toBe("accepted");
            expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
              state: "reconciling",
              ...releasedClaim,
            });
            if (after === "crash") throw new Error("member process died");
          },
        });

        if (after === "continue") {
          await expect(request).resolves.toMatchObject({
            decision: "accept",
            mergeSha: "d".repeat(40),
          });
        } else {
          await expect(request).rejects.toThrow("Internal server error");
          expect(await resultState(db, f.attempt.resultId)).toBe("accepted");
          expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
            state: "reconciling",
            ...releasedClaim,
          });
          // The retry reads the merged PR and commits from the webhook's review.
          await expect(acceptAndMergeResult(db, input)).resolves.toMatchObject({
            decision: "accept",
          });
        }
        // The command commits from the webhook's review, the only one there is.
        const review = await providerReview(db, f.attempt.attemptId);
        const [webhookReview] = await db
          .select({ id: resultReviews.id })
          .from(resultReviews)
          .where(eq(resultReviews.providerEventReceiptId, review.receiptId));
        expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
          state: "committed",
          reviewId: webhookReview?.id,
          ...releasedClaim,
        });
        expect(await resultState(db, f.attempt.resultId)).toBe("accepted");
        expect(mergePullRequest).toHaveBeenCalledTimes(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([
    ["the member request continues", "continue"],
    ["the member request crashes before settling", "crash"],
  ] as const)(
    "applies and publishes a merge whose webhook lands while the member holds its claim: %s",
    async (_label, after) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedMixedResult(db, after === "continue" ? 74 : 75, {
          slack: true,
          proposals: true,
        });
        const mergePullRequest = mergingProvider(f);
        const input = {
          ...memberMergeInput(f, `merge-publish-claimed-${after}`),
          documentPublication: f.documentPublication,
        };

        const request = acceptAndMergeResult(db, input, {
          afterProviderMerge: async () => {
            await reconcileMergeWebhook(db, f);
            expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
              state: "reconciling",
              ...releasedClaim,
            });
            if (after === "crash") throw new Error("member process died");
          },
        });
        // The document application owns the command until it settles.
        if (after === "crash") await expect(request).rejects.toThrow("Internal server error");
        else await expect(request).resolves.toBeNull();
        expect(await providerReview(db, f.attempt.attemptId)).toMatchObject({
          decision: "provider_merge",
          documentPublication: f.documentPublication,
        });
        expect(await publishRequests(db)).toEqual([]);

        await settleDocumentApplication(db);
        expect(await attemptState(db, f.attempt.attemptId)).toBe("accepted");
        expect(await resultState(db, f.attempt.resultId)).toBe("accepted");
        await expectMovedToLibrary(db, f.documentIds);
        await expectPublished(db, f);
        expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
          state: "committed",
          ...releasedClaim,
        });
        await expect(acceptAndMergeResult(db, input)).resolves.toMatchObject({
          decision: "accept",
          replayed: true,
        });
        expect(mergePullRequest).toHaveBeenCalledTimes(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("moves a not_started command with an expired claim to reconciling after an external merge", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedMixedResult(db, 76, { slack: false, proposals: false });
      const mergePullRequest = vi.fn();
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus: vi.fn().mockResolvedValue(mergedStatus(f, "merged")),
        mergePullRequest,
      } as never);
      const input = memberMergeInput(f, "merge-plain-expired-claim");
      await expect(
        acceptAndMergeResult(db, input, {
          afterCommandReserved: () => Promise.reject(new Error("reserved")),
        }),
      ).rejects.toThrow("reserved");
      await handleInboxPrEvent(db, f, memberMergeWebhook(f));
      expect(await resultState(db, f.attempt.resultId)).toBe("accepted");
      // A pending command the handoff did not move, whose member claimed it
      // and died before dispatch. Its claim has expired and was never released.
      const expired = new Date(Date.now() - 60_000);
      await db
        .update(resultMemberMergeCommands)
        .set({
          state: "pending",
          claimedAt: expired,
          claimToken: "dead-member-claim",
          claimExpiresAt: expired,
          providerCallDeadlineAt: expired,
        })
        .where(eq(resultMemberMergeCommands.attemptId, f.attempt.attemptId));

      await expect(acceptAndMergeResult(db, input)).resolves.toMatchObject({
        decision: "accept",
        mergeSha: "d".repeat(40),
      });
      expect(mergePullRequest).not.toHaveBeenCalled();
      expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
        state: "committed",
        providerMutationState: "not_started",
        ...releasedClaim,
      });
      expect(await resultState(db, f.attempt.resultId)).toBe("accepted");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    ["a non-Slack task", { slack: false, proposals: true }],
    ["an attempt without document proposals", { slack: true, proposals: false }],
  ] as const)(
    "refuses accept-and-merge publish on %s before any provider call",
    async (_label, options) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedMixedResult(db, options.slack ? 64 : 65, options);
        const source = await seedMixedResult(db, 1064, { slack: true, proposals: true });
        await expect(
          prepareResultDocumentPublicationChoices(db, "slack", {
            taskId: f.seeded.taskId,
            resultId: f.attempt.resultId,
            attemptId: f.attempt.attemptId,
            authenticatedSurface: { kind: "web", actorUserId: f.seeded.userId },
            requestNonce: "ineligible-choice",
          }),
        ).rejects.toThrow();
        const getPullRequestStatus = vi.fn();
        const mergePullRequest = vi.fn();
        vi.mocked(pinnedProvider).mockReturnValue({
          getPullRequestStatus,
          mergePullRequest,
        } as never);

        await expect(
          acceptAndMergeResult(db, {
            ...memberMergeInput(f, "merge-publish-ineligible"),
            documentPublication: source.documentPublication,
          }),
        ).rejects.toThrow("Couldn't publish. Try again.");
        expect(getPullRequestStatus).not.toHaveBeenCalled();
        expect(mergePullRequest).not.toHaveBeenCalled();
        expect(await memberCommand(db, f.attempt.attemptId)).toBeUndefined();
        expect(
          await db
            .select()
            .from(resultReviews)
            .where(eq(resultReviews.attemptId, f.attempt.attemptId)),
        ).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([
    ["a Slack task with document proposals", { slack: true, proposals: true }, true],
    ["a non-Slack task", { slack: false, proposals: true }, false],
    ["a Slack task without document proposals", { slack: true, proposals: false }, false],
  ] as const)(
    "offers Accept and publish on a repository Result of %s: %s",
    async (_label, options, expected) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedMixedResult(
          db,
          66 + Number(options.slack) * 2 + Number(options.proposals),
          options,
        );
        const view = await loadTaskResultViews(db, f.seeded.taskId, { userId: f.seeded.userId });
        // Proposals beside the repository wait on its merge, so a plain accept
        // is withheld; publication eligibility still drives Accept, merge and
        // publish.
        expect(view.currentResult).toMatchObject({
          canMemberAccept: !options.proposals,
          memberAcceptRequiresMerge: options.proposals,
          canMemberAcceptAndPublish: expected,
        });
        // Slack offers no merge, so it drops both accepts with the plain one.
        const slackDecisions = await loadMemberResultDecisionActions(db, {
          taskId: f.seeded.taskId,
          attemptId: f.attempt.attemptId,
          actorUserId: f.seeded.userId,
        });
        expect(slackDecisions.includes("accept")).toBe(!options.proposals);
        if (options.proposals) expect(slackDecisions).not.toContain("accept_and_publish");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

const ACCEPT_CANCEL_REASON = "Validation cancelled because the Result was accepted.";

/**
 * A live round on the attempt with a finding its running pass already
 * reported, and an earlier settled round with a blocking finding and a
 * pending owner decision.
 */
async function seedValidationOnAttempt(
  db: AppDb,
  seeded: ScaffoldResult,
  target: { resultId: string; attemptId: string },
) {
  const pass = {
    kind: "result" as const,
    validatorAgentId: seeded.coordinator.id,
    requestedRoleId: seeded.workerRoleId,
    requestedRoleSlug: "worker",
    purpose: "fresh" as const,
    isReverification: false,
    requesterKind: "system" as const,
  };
  const earlier = await seedValidationRound(db, seeded, {
    target: { targetKind: "result", ...target },
    status: "settled",
    passes: [{ ...pass, status: "completed" }],
  });
  const live = await seedValidationRound(db, seeded, {
    target: { targetKind: "result", ...target },
    status: "running",
    passes: [{ ...pass, status: "running" }],
  });
  const earlierPass = earlier.passes[0]?.id;
  const livePass = live.passes[0]?.id;
  if (!earlierPass || !livePass) throw new Error("validation passes missing");
  const blocking = await seedValidationFinding(db, seeded, {
    validationId: earlierPass,
    attemptId: target.attemptId,
    severity: "BLOCKER",
  });
  const pending = await seedPendingDecisionFinding(db, seeded, {
    validationId: earlierPass,
    validatorAgentId: seeded.coordinator.id,
    severity: "MAJOR",
    proposal: "Keep the compatibility alias?",
  });
  const reported = await seedValidationFinding(db, seeded, {
    validationId: livePass,
    attemptId: target.attemptId,
    severity: "MAJOR",
  });
  return {
    roundId: live.roundId,
    livePassId: livePass,
    findingIds: [blocking.findingId, pending.findingId, reported.findingId],
    pendingFindingId: pending.findingId,
  };
}

async function validationOutcome(
  db: AppDb,
  taskId: string,
  seeded: Awaited<ReturnType<typeof seedValidationOnAttempt>>,
) {
  const [round] = await db
    .select({ status: validationRounds.status })
    .from(validationRounds)
    .where(eq(validationRounds.id, seeded.roundId));
  const [pass] = await db
    .select({ status: validations.status })
    .from(validations)
    .where(eq(validations.id, seeded.livePassId));
  const findings = await db
    .select({
      id: validationFindings.id,
      status: validationFindings.status,
      closedReason: validationFindings.closedReason,
      decisionStatus: validationFindings.decisionStatus,
    })
    .from(validationFindings)
    .where(inArray(validationFindings.id, seeded.findingIds));
  const cancelledEvents = await db
    .select({ payload: events.payload })
    .from(events)
    .where(and(eq(events.taskId, taskId), eq(events.eventType, "ValidationCancelled")));
  return {
    round: round?.status,
    pass: pass?.status,
    findings,
    cancelledEvents: cancelledEvents.map((row) => row.payload),
  };
}

function expectAcceptedOverValidation(
  outcome: Awaited<ReturnType<typeof validationOutcome>>,
  livePassId: string,
) {
  expect(outcome.round).toBe("cancelled");
  expect(outcome.pass).toBe("cancelled");
  expect(outcome.cancelledEvents).toEqual([
    expect.objectContaining({ validationId: livePassId, reason: ACCEPT_CANCEL_REASON }),
  ]);
  expect(outcome.findings).toHaveLength(3);
  for (const finding of outcome.findings) {
    expect(finding).toMatchObject({ status: "closed", closedReason: "accepted" });
    expect(finding.decisionStatus).not.toBe("pending");
  }
}

describe("member accept-and-merge overrides validation", () => {
  function mergedPullRequest(f: Awaited<ReturnType<typeof seedPublishedResult>>) {
    return {
      id: f.providerPullRequestId,
      sourceRepositoryId: "7",
      targetRepositoryId: "7",
      number: 5100 + f.seeded.taskNumber - 4100,
      state: "merged" as const,
      webUrl: "https://github.com/o/r/pull/1",
      targetBranch: "main",
      mergeable: true,
      headBranch: f.branch,
      headSha: f.submittedHeadSha,
      mergeCommitSha: "c".repeat(40),
    };
  }

  it("F1 refuses collab acceptance, merges the child's own PR as a member, and delivers status only", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      let hub: ScaffoldResult | undefined;
      const f = await seedPublishedResult(db, 190, async (child) => {
        hub = await scaffoldTask(db, {
          accountId: child.accountId,
          userId: child.userId,
          withWorker: false,
        });
        await updateTaskPolicy(db, hub.taskId, { kind: "collab", deliveryCode: "not_required" });
        await db
          .update(tasks)
          .set({ parentTaskId: hub.taskId, userManaged: true })
          .where(eq(tasks.id, child.taskId));
        await db.insert(projectLinks).values({
          id: ulid(),
          accountId: child.accountId,
          sourceProjectId: hub.projectId,
          targetProjectId: child.projectId,
        });
        const parent = hub;
        await db.transaction((tx) =>
          insertChildAdmission(tx, {
            id: ulid(),
            accountId: child.accountId,
            parentTaskId: parent.taskId,
            parentTaskIdentity: parent.taskId,
            childTaskId: child.taskId,
            childTaskIdentity: child.taskId,
            sourceProjectId: parent.projectId,
            sourceProjectIdentity: parent.projectId,
            targetProjectId: child.projectId,
            targetProjectIdentity: child.projectId,
            childNumber: child.taskNumber,
            principalUserId: child.userId,
            admissionSource: {
              kind: "collab_parent",
              parentTaskId: parent.taskId,
              principalSource: { sourceTaskId: parent.taskId, loopRevisionId: null },
              createCommandId: "f1-linked-code",
              requestHash: "a".repeat(64),
            },
          }),
        );
        return [];
      });
      const parent = must(hub, "collab hub missing");
      const result = must(
        (await db.select().from(taskResults).where(eq(taskResults.id, f.attempt.resultId)))[0],
        "Result missing",
      );
      await expect(
        mcpAcceptCollabChild(
          db,
          buildMcpSession(parent, "coordinator", {
            taskKind: "collab",
            childParent: "collab",
          }),
          { ref: formatResultAttemptRef(f.seeded.projectSlug, result.number, 1) },
          { commandId: "f1-refuse-parent-accept" },
        ),
      ).rejects.toThrow("members accept and merge this child's PR");
      expect(await db.select().from(resultReviews)).toEqual([]);
      const merged = mergedPullRequest(f);
      const mergePullRequest = vi.fn().mockResolvedValue(merged);
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus: vi.fn().mockResolvedValue({ ...merged, state: "open" }),
        mergePullRequest,
      } as never);
      await expect(
        acceptAndMergeResult(db, memberMergeInput(f, "f1-member-merge")),
      ).resolves.toMatchObject({ decision: "accept" });
      expect(mergePullRequest).toHaveBeenCalledTimes(1);
      expect(
        (await db.select().from(taskResults).where(eq(taskResults.id, result.id)))[0]?.state,
      ).toBe("accepted");
      expect((await db.select().from(tasks).where(eq(tasks.id, f.seeded.taskId)))[0]).toMatchObject(
        {
          projectId: f.seeded.projectId,
          parentTaskId: parent.taskId,
          goalTaskId: null,
          userManaged: true,
        },
      );
      const status = must(
        (await childStatusEffects(db, f.seeded.taskId)).find((row) => row.status === "closed"),
        "closed child status missing",
      );
      await expect(
        deliverChildStatusNotice(db, status.effect, `closed:${status.discriminator}`),
      ).resolves.toMatchObject({
        outcome: "succeeded",
      });
      const notice = must(
        (
          await db
            .select()
            .from(pendingAgentInputs)
            .where(
              and(
                eq(pendingAgentInputs.taskId, parent.taskId),
                eq(pendingAgentInputs.kind, "child_status_notice"),
              ),
            )
        ).find((row) => row.refId === status.refId),
        "parent status delivery missing",
      );
      expect(notice.payload).toBe(
        `completed ${formatTaskRef(f.seeded.projectSlug, f.seeded.taskNumber)}`,
      );
      expect(notice.payload).not.toContain("Published Result");
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it("merges over a running round when the merge response settles it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, 90);
      const live = await seedValidationOnAttempt(db, f.seeded, {
        resultId: f.attempt.resultId,
        attemptId: f.attempt.attemptId,
      });
      const merged = mergedPullRequest(f);
      const mergePullRequest = vi.fn().mockResolvedValue(merged);
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus: vi.fn().mockResolvedValue({ ...merged, state: "open" }),
        mergePullRequest,
      } as never);

      await expect(
        acceptAndMergeResult(db, memberMergeInput(f, "merge-over-running-round")),
      ).resolves.toMatchObject({ decision: "accept" });
      expect(mergePullRequest).toHaveBeenCalledTimes(1);
      expectAcceptedOverValidation(
        await validationOutcome(db, f.seeded.taskId, live),
        live.livePassId,
      );
      const [owner] = await db
        .select({ state: taskResults.state })
        .from(taskResults)
        .where(eq(taskResults.id, f.attempt.resultId));
      expect(owner?.state).toBe("accepted");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("merges over a running round when the webhook settles an ambiguous merge", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, 91);
      const live = await seedValidationOnAttempt(db, f.seeded, {
        resultId: f.attempt.resultId,
        attemptId: f.attempt.attemptId,
      });
      const merged = mergedPullRequest(f);
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus: vi.fn().mockResolvedValue({ ...merged, state: "open" }),
        mergePullRequest: vi.fn().mockRejectedValue(new Error("socket hang up")),
      } as never);

      await expect(
        acceptAndMergeResult(db, memberMergeInput(f, "merge-ambiguous-over-round")),
      ).rejects.toThrow("provider_merge_unresolved");
      expect((await validationOutcome(db, f.seeded.taskId, live)).round).toBe("running");

      vi.mocked(pinnedProvider).mockReset();
      await applyProviderPrTerminal(f.project, terminal(f, "merged"));
      expectAcceptedOverValidation(
        await validationOutcome(db, f.seeded.taskId, live),
        live.livePassId,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps the member's command retryable when a validation owner is busy at status ingress", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, 92);
      const live = await seedValidationOnAttempt(db, f.seeded, {
        resultId: f.attempt.resultId,
        attemptId: f.attempt.attemptId,
      });
      const merged = mergedPullRequest(f);
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus: vi.fn().mockResolvedValue({ ...merged, state: "open" }),
        mergePullRequest: vi.fn().mockRejectedValue(new Error("socket hang up")),
      } as never);
      const input = memberMergeInput(f, "merge-status-owner-busy");
      await expect(acceptAndMergeResult(db, input)).rejects.toThrow("provider_merge_unresolved");

      // The retry reads the merged status; its ingress meets a locked owner.
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus: vi.fn().mockResolvedValue(merged),
        mergePullRequest: vi.fn(),
      } as never);
      vi.mocked(ingestProviderTerminalEvent).mockRejectedValueOnce(
        new ValidationCancellationConflictError("validation cancellation owner is locked"),
      );
      await expect(acceptAndMergeResult(db, input)).rejects.toThrow("provider_merge_unresolved");
      expect((await validationOutcome(db, f.seeded.taskId, live)).round).toBe("running");

      // The same command id replays and settles once the owner is free.
      await expect(acceptAndMergeResult(db, input)).resolves.toMatchObject({ decision: "accept" });
      expectAcceptedOverValidation(
        await validationOutcome(db, f.seeded.taskId, live),
        live.livePassId,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * Two attempts on one pull request: an open member command on the newer
   * one, with a live round and a pending decision. A receipt that does not
   * prove that command's exact head leaves the newer attempt's validation
   * alone.
   */
  async function newerAttemptWithMemberCommand(db: AppDb, n: number) {
    const f = await seedPublishedResult(db, n);
    const newerHeadSha = "e".repeat(40);
    const newerPublicationId = await addNewerPublication(db, f, newerHeadSha);
    const [owner] = await db
      .select({ currentAttemptId: taskResults.currentAttemptId })
      .from(taskResults)
      .where(eq(taskResults.id, f.attempt.resultId));
    const newerAttemptId = owner?.currentAttemptId;
    if (!newerAttemptId) throw new Error("newer attempt missing");
    await db.insert(resultMemberMergeCommands).values({
      id: ulid(),
      projectId: f.seeded.projectId,
      taskId: f.seeded.taskId,
      resultId: f.attempt.resultId,
      attemptId: newerAttemptId,
      resultPublicationId: newerPublicationId,
      cycle: 1,
      actorUserId: f.seeded.userId,
      commandId: `newer-member-merge-${String(n)}`,
      requestHash: "8".repeat(64),
      provider: "github",
      prNumber: 5100 + f.seeded.taskNumber - 4100,
      branch: f.branch,
      submittedHeadSha: newerHeadSha,
      state: "reconciling",
      providerMutationState: "dispatched",
      providerMutationDispatchedAt: new Date("2026-09-06T05:40:00.000Z"),
    });
    const live = await seedValidationOnAttempt(db, f.seeded, {
      resultId: f.attempt.resultId,
      attemptId: newerAttemptId,
    });
    return { f, newerHeadSha, newerAttemptId, live };
  }

  /**
   * The merge still closes the task, and the terminal close cancels the round
   * the way it does for any open round. Nothing here is the member's accept:
   * no finding closes `accepted` and no pass is cancelled with the accept reason.
   */
  async function expectNewerValidationUntouched(
    db: AppDb,
    value: Awaited<ReturnType<typeof newerAttemptWithMemberCommand>>,
  ) {
    const outcome = await validationOutcome(db, value.f.seeded.taskId, value.live);
    expect(outcome.cancelledEvents).toEqual([]);
    expect(outcome.findings.filter((finding) => finding.closedReason === "accepted")).toEqual([]);
    const [round] = await db
      .select({ settlementReason: validationRounds.settlementReason })
      .from(validationRounds)
      .where(eq(validationRounds.id, value.live.roundId));
    expect(round?.settlementReason).not.toBe(ACCEPT_CANCEL_REASON);
  }

  it("leaves the newer attempt alone on a delayed receipt for the older head", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const value = await newerAttemptWithMemberCommand(db, 92);
      await applyProviderPrTerminal(value.f.project, terminal(value.f, "merged"));
      await expectNewerValidationUntouched(db, value);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves the newer attempt alone on a receipt that predates its publication", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const value = await newerAttemptWithMemberCommand(db, 93);
      await applyProviderPrTerminal(value.f.project, {
        ...terminal(value.f, "merged", value.newerHeadSha),
        occurredAt: "2026-09-06T05:15:00.000Z",
      });
      await expectNewerValidationUntouched(db, value);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves the newer attempt alone on a receipt bound by ancestry to its publication", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const value = await newerAttemptWithMemberCommand(db, 94);
      const foreignHead = "9".repeat(40);
      mockAncestryFor(value.newerHeadSha, foreignHead);
      await applyProviderPrTerminal(value.f.project, terminal(value.f, "merged", foreignHead));
      await finishLineage(db, value.f.seeded.taskId);
      await runEffectSweep(db, { kinds: ["provider_merge_reconcile"] });
      await expectNewerValidationUntouched(db, value);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves the newer attempt alone on a repeated merge receipt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const value = await newerAttemptWithMemberCommand(db, 95);
      await applyProviderPrTerminal(value.f.project, terminal(value.f, "merged"));
      await applyProviderPrTerminal(value.f.project, {
        ...terminal(value.f, "merged"),
        deliveryId: "delivery-merged-repeat",
      });
      await expectNewerValidationUntouched(db, value);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("member merge effect admission and recovery", () => {
  // https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#exceeding-the-rate-limit
  it.each([403, 429])(
    "retries a rate-limited merge after backoff and accepts the Result: HTTP %s",
    async (statusCode) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedPublishedResult(db, 121);
        const getPullRequestStatus = vi.fn().mockResolvedValue(statusFor(f, "open"));
        const mergePullRequest = vi
          .fn()
          .mockRejectedValueOnce(new GitProviderRateLimitedError("retry later", statusCode))
          .mockResolvedValueOnce(statusFor(f, "merged"));
        vi.mocked(pinnedProvider).mockReturnValue({
          getPullRequestStatus,
          mergePullRequest,
        } as never);
        const admitted = await db.transaction((tx) =>
          acceptAndMergeResultInTransaction(tx, memberMergeInput(f, "rate-limited-merge")),
        );
        assertReservedMemberMerge(admitted);
        const effectIds = [admitted.effectId ?? ""];
        const now = new Date();
        await runEffectSweep(db, { effectIds, now });
        expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
          state: "pending",
          providerMutationState: "not_started",
          providerMutationDispatchedAt: null,
          providerMutationAmbiguousAt: null,
          claimToken: null,
          lastErrorCode: "provider_rate_limited",
        });
        const [pending] = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, effectIds[0] ?? ""));
        expect(pending?.state).toBe("pending");
        expect(pending?.retryNotBefore?.getTime()).toBeGreaterThan(now.getTime());
        expect(await runEffectSweep(db, { effectIds, now })).toMatchObject({ claimed: 0 });
        expect(mergePullRequest).toHaveBeenCalledTimes(1);
        await runEffectSweep(db, { effectIds, now: await effectRetryClock(db, { effectIds }) });
        expect(mergePullRequest).toHaveBeenCalledTimes(2);
        expect(getPullRequestStatus).toHaveBeenCalledTimes(2);
        expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({ state: "committed" });
        expect(
          (await loadTaskResultViews(db, f.seeded.taskId)).winningAcceptedResult?.mergePending,
        ).toBe(false);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  async function cardVersion(db: AppDb, taskId: string) {
    const [task] = await db
      .select({ version: tasks.cardChangeSeq })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .limit(1);
    if (task?.version == null) throw new Error("task card version missing");
    return task.version;
  }

  async function memberCommand(db: AppDb, attemptId: string) {
    return (
      await db
        .select()
        .from(resultMemberMergeCommands)
        .where(eq(resultMemberMergeCommands.attemptId, attemptId))
        .limit(1)
    )[0];
  }
  function statusFor(f: Awaited<ReturnType<typeof seedPublishedResult>>, state: "open" | "merged") {
    return {
      id: f.providerPullRequestId,
      sourceRepositoryId: "7",
      targetRepositoryId: "7",
      number: 5100 + f.seeded.taskNumber - 4100,
      state,
      webUrl:
        f.project.gitProvider === "gitlab"
          ? `https://gitlab.example/o/r/-/merge_requests/${5100 + f.seeded.taskNumber - 4100}`
          : `https://github.com/o/r/pull/${5100 + f.seeded.taskNumber - 4100}`,
      targetBranch: "main",
      mergedAt: null,
      mergeable: true,
      headBranch: f.branch,
      headSha: f.submittedHeadSha,
      mergeCommitSha: state === "merged" ? "d".repeat(40) : null,
    };
  }

  it("returns admission while status GET and merge PUT are held", async () => {
    const { db, pglite } = await createTestDatabase();
    const { promise: getGate, resolve: releaseGet } = Promise.withResolvers<boolean>();
    const { promise: putGate, resolve: releasePut } = Promise.withResolvers<boolean>();
    try {
      const f = await seedPublishedResult(db, 101);
      const getPullRequestStatus = vi.fn(async () => {
        await getGate;
        return statusFor(f, "open");
      });
      const mergePullRequest = vi.fn(async () => {
        await putGate;
        return statusFor(f, "merged");
      });
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus,
        mergePullRequest,
      } as never);
      const outcome = await admitMemberMerge(db, memberMergeInput(f, "held-merge-effect"));
      expect(outcome.commandOutcome).toMatchObject({ state: "accepted_pending", replayed: false });
      expect(outcome.commandOutcome.committedVersion).toBeGreaterThan(0);
      expect(await cardVersion(db, f.seeded.taskId)).toBe(outcome.commandOutcome.committedVersion);
      expect(outcome).not.toHaveProperty("reviewId");
      expect((await loadTaskResultViews(db, f.seeded.taskId)).currentResult?.mergePending).toBe(
        true,
      );
      await vi.waitFor(() => {
        expect(getPullRequestStatus).toHaveBeenCalledTimes(1);
      });
      expect(mergePullRequest).not.toHaveBeenCalled();
      expect(await cardVersion(db, f.seeded.taskId)).toBe(outcome.commandOutcome.committedVersion);
      releaseGet(true);
      await vi.waitFor(() => {
        expect(mergePullRequest).toHaveBeenCalledTimes(1);
      });
      expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
        providerMutationState: "dispatched",
      });
      expect(await cardVersion(db, f.seeded.taskId)).toBe(outcome.commandOutcome.committedVersion);
      releasePut(true);
      await flushBackgroundWork();
      expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({ state: "committed" });
      expect(
        (await loadTaskResultViews(db, f.seeded.taskId)).winningAcceptedResult?.mergePending,
      ).toBe(false);
      const settledVersion = await cardVersion(db, f.seeded.taskId);
      expect(await admitMemberMerge(db, memberMergeInput(f, "held-merge-effect"))).toMatchObject({
        commandOutcome: { state: "accepted", replayed: true },
        mergeSha: "d".repeat(40),
      });
      expect(await cardVersion(db, f.seeded.taskId)).toBe(settledVersion);
      expect(mergePullRequest).toHaveBeenCalledTimes(1);
      const [continuation] = await db
        .update(taskEffects)
        .set({
          state: "leased",
          attemptState: "claimed",
          leaseToken: ulid(),
          leaseExpiresAt: new Date(Date.now() + 60_000),
        })
        .where(
          and(
            eq(taskEffects.taskId, f.seeded.taskId),
            eq(taskEffects.effectKind, "result_member_merge"),
          ),
        )
        .returning();
      if (!continuation) throw new Error("continuation effect missing");
      const counter = createSqlStatementCounter();
      const restore = instrumentPgliteStatements(pglite, counter);
      try {
        // A committed command completes its continuation without a provider read.
        expect(await handleResultMemberMergeEffect(db, continuation)).toMatchObject({
          outcome: "settled",
        });
        expect(
          counter.queries.filter((query) => query.sql.includes("external_failure_causes")),
        ).toHaveLength(0);
        expect(getPullRequestStatus).toHaveBeenCalledTimes(1);
        expect(mergePullRequest).toHaveBeenCalledTimes(1);
      } finally {
        restore();
      }
    } finally {
      releaseGet(true);
      releasePut(true);
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it("holds the merge for the sleeping runtime that serves it and merges after its handshake", async () => {
    const { db, pglite } = await createTestDatabase();
    const consoleError = vi.spyOn(console, "error");
    try {
      const f = await seedPublishedResult(db, 131);
      const [coordinator] = await db
        .select({ runtimeId: agents.runtimeId })
        .from(agents)
        .where(eq(agents.id, f.seeded.coordinator.id));
      const runtimeId = coordinator?.runtimeId ?? "";
      await db
        .update(runtimes)
        .set({
          status: "idle",
          activeConnectionId: null,
          activeConnectionSeq: null,
          connectionLeaseAt: null,
        })
        .where(eq(runtimes.id, runtimeId));
      const getPullRequestStatus = vi.fn().mockResolvedValue(statusFor(f, "open"));
      const mergePullRequest = vi.fn().mockResolvedValue(statusFor(f, "merged"));
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus,
        mergePullRequest,
      } as never);
      const repositoryDemand = async () =>
        (
          await db.execute<{ due: boolean }>(
            sql`SELECT ${runtimeRepositoryDemandSql(runtimeId)} AS due`,
          )
        ).rows[0]?.due;
      expect(await repositoryDemand()).toBe(false);
      const admitted = await db.transaction((tx) =>
        acceptAndMergeResultInTransaction(tx, memberMergeInput(f, "sleeping-runtime-merge")),
      );
      assertReservedMemberMerge(admitted);
      const effectIds = [admitted.effectId ?? ""];
      const effectRow = async () =>
        (
          await db
            .select()
            .from(taskEffects)
            .where(eq(taskEffects.id, effectIds[0] ?? ""))
        )[0];
      const before = await effectRow();
      expect(await repositoryDemand()).toBe(true);
      expect(await hasRuntimeDueWork(db, runtimeId)).toBe(true);
      expect(await runEffectSweep(db, { effectIds })).toMatchObject({ claimed: 0 });
      expect(await effectRow()).toMatchObject({
        state: "pending",
        attempts: before?.attempts,
        retryNotBefore: before?.retryNotBefore,
        retryGaveUpAt: null,
        leaseExpiresAt: null,
      });
      expect(getPullRequestStatus).not.toHaveBeenCalled();
      expect(
        consoleError.mock.calls.filter(([label]) => label === "[repository-evidence]"),
      ).toEqual([]);
      await connectTestRuntime(db, runtimeId);
      expect(await runEffectSweep(db, { effectIds })).toMatchObject({ claimed: 1 });
      expect(mergePullRequest).toHaveBeenCalledTimes(1);
      expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({ state: "committed" });
      expect(
        (
          await db
            .select()
            .from(events)
            .where(and(eq(events.taskId, f.seeded.taskId), eq(events.eventType, "TaskCompleted")))
        ).map((row) => row.payload),
      ).toEqual([expect.objectContaining({ cause: "pr_merged" })]);
    } finally {
      consoleError.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("an absent runtime re-arms without a retry charge", async () => {
    const { db, pglite } = await createTestDatabase();
    const consoleError = vi.spyOn(console, "error");
    try {
      const f = await seedPublishedResult(db, 132);
      const [coordinator] = await db
        .select({ runtimeId: agents.runtimeId })
        .from(agents)
        .where(eq(agents.id, f.seeded.coordinator.id));
      await connectTestRuntime(db, coordinator?.runtimeId ?? "");
      const getPullRequestStatus = vi.fn().mockRejectedValue(new RuntimeRequiredError());
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus,
        mergePullRequest: vi.fn(),
      } as never);
      const admitted = await db.transaction((tx) =>
        acceptAndMergeResultInTransaction(tx, memberMergeInput(f, "runtime-race")),
      );
      assertReservedMemberMerge(admitted);
      const effectIds = [admitted.effectId ?? ""];
      const now = new Date();
      expect(await runEffectSweep(db, { effectIds, now })).toMatchObject({ claimed: 1 });
      expect(getPullRequestStatus).toHaveBeenCalledTimes(1);
      const [effect] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, effectIds[0] ?? ""));
      expect(effect?.state).toBe("pending");
      const diagnostics = consoleError.mock.calls.filter(
        ([label]) => label === "[repository-evidence]",
      );
      expect(effect).toMatchObject({ retryNotBefore: null, retryGaveUpAt: null });
      expect(effect?.availableAt.getTime()).toBe(now.getTime() + 1000);
      expect(diagnostics).toEqual([]);
    } finally {
      consoleError.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps a merge PUT that found no runtime socket unsent and re-arms it uncharged", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, 134);
      const [coordinator] = await db
        .select({ runtimeId: agents.runtimeId })
        .from(agents)
        .where(eq(agents.id, f.seeded.coordinator.id));
      await connectTestRuntime(db, coordinator?.runtimeId ?? "");
      const mergePullRequest = vi
        .fn()
        .mockRejectedValueOnce(new RuntimeRequiredError())
        .mockResolvedValue(statusFor(f, "merged"));
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus: vi.fn().mockResolvedValue(statusFor(f, "open")),
        mergePullRequest,
      } as never);
      const admitted = await db.transaction((tx) =>
        acceptAndMergeResultInTransaction(tx, memberMergeInput(f, "merge-put-runtime-absent")),
      );
      assertReservedMemberMerge(admitted);
      const effectIds = [admitted.effectId ?? ""];
      const now = new Date();
      expect(await runEffectSweep(db, { effectIds, now })).toMatchObject({ claimed: 1 });
      expect(mergePullRequest).toHaveBeenCalledTimes(1);
      expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
        state: "pending",
        providerMutationState: "not_started",
        providerMutationDispatchedAt: null,
        providerMutationAmbiguousAt: null,
        claimToken: null,
        lastErrorCode: "runtime_required",
      });
      const [effect] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, effectIds[0] ?? ""));
      expect(effect).toMatchObject({ state: "pending", retryNotBefore: null, retryGaveUpAt: null });
      expect(effect?.availableAt.getTime()).toBe(now.getTime() + 1000);
      expect(
        await runEffectSweep(db, { effectIds, now: new Date(now.getTime() + 1000) }),
      ).toMatchObject({ claimed: 1 });
      expect(mergePullRequest).toHaveBeenCalledTimes(2);
      expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({ state: "committed" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("recovers the command reserved before any post-commit kick", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, 102);
      const getPullRequestStatus = vi.fn().mockResolvedValue(statusFor(f, "open"));
      const mergePullRequest = vi.fn().mockResolvedValue(statusFor(f, "merged"));
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus,
        mergePullRequest,
      } as never);
      const admitted = await db.transaction((tx) =>
        acceptAndMergeResultInTransaction(tx, memberMergeInput(f, "crashed-admission")),
      );
      assertReservedMemberMerge(admitted);
      expect(getPullRequestStatus).not.toHaveBeenCalled();
      expect(mergePullRequest).not.toHaveBeenCalled();
      const [effect] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, admitted.effectId ?? ""));
      expect(effect).toMatchObject({
        effectKind: "result_member_merge",
        originCycle: 1,
        originKey: `result_member_merge:${admitted.command.id}`,
        state: "pending",
      });
      await runEffectSweep(db, { lane: "db", kinds: ["result_member_merge"] });
      expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({ state: "committed" });
      await runEffectSweep(db, { lane: "db", kinds: ["result_member_merge"] });
      expect(mergePullRequest).toHaveBeenCalledTimes(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["dispatched", "ambiguous"] as const)(
    "only reconciles a %s command after lease recovery",
    async (mutation) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedPublishedResult(db, mutation === "dispatched" ? 103 : 104);
        const admitted = await db.transaction((tx) =>
          acceptAndMergeResultInTransaction(tx, memberMergeInput(f, `recover-${mutation}`)),
        );
        assertReservedMemberMerge(admitted);
        const now = new Date();
        await db
          .update(resultMemberMergeCommands)
          .set({
            providerMutationState: mutation,
            providerMutationDispatchedAt: now,
            ...(mutation === "ambiguous" ? { providerMutationAmbiguousAt: now } : {}),
          })
          .where(eq(resultMemberMergeCommands.id, admitted.command.id));
        const getPullRequestStatus = vi.fn().mockResolvedValue(statusFor(f, "open"));
        const mergePullRequest = vi.fn();
        vi.mocked(pinnedProvider).mockReturnValue({
          getPullRequestStatus,
          mergePullRequest,
        } as never);
        await runEffectSweep(db, { effectIds: [admitted.effectId ?? ""] });
        expect(mergePullRequest).not.toHaveBeenCalled();
        expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
          providerMutationState: mutation,
        });
        getPullRequestStatus.mockResolvedValue(statusFor(f, "merged"));
        await rearmEffect(db, admitted.effectId ?? "", {
          predicate: eq(taskEffects.state, "pending"),
        });
        await runEffectSweep(db, { effectIds: [admitted.effectId ?? ""] });
        expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({ state: "committed" });
        expect(mergePullRequest).not.toHaveBeenCalled();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("blocks an access-failed member merge with its domain reason and releases the provider claim", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, 991);
      const [coordinator] = await db
        .select({ runtimeId: agents.runtimeId })
        .from(agents)
        .where(eq(agents.id, f.seeded.coordinator.id));
      await connectTestRuntime(db, must(coordinator?.runtimeId, "merge runtime"));
      const admitted = await db.transaction((tx) =>
        acceptAndMergeResultInTransaction(tx, memberMergeInput(f, "access-blocked-member-merge")),
      );
      assertReservedMemberMerge(admitted);
      vi.mocked(pinnedProvider).mockImplementation(productionCreateGitProvider);
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await runSendBoundary(args);
        expect(args[1]).toMatchObject({ type: "ProviderOp", op: { type: "getPullRequest" } });
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: ulid(),
          accepted: true,
          result: {
            ok: false,
            error: {
              class: "forbidden",
              message: "private provider text",
              publicCode: "permission_denied",
              httpStatus: 403,
              diagnostic: "Resource not accessible by integration https://user:secret@example.test",
            },
          },
        };
      });
      await runEffectSweep(db, { effectIds: [admitted.effectId ?? ""] });
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
      const reason =
        "The merge was not sent. Repository access is missing or was revoked. Reconnect the credential in Project settings › Repository & Git, then retry. GitHub said (HTTP 403): Resource not accessible by integration";
      expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
        state: "abandoned",
        providerMutationState: "not_started",
        claimToken: null,
        lastErrorCode: "merge_owner_dead",
        lastErrorMessage: reason,
      });
      const [effect] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, admitted.effectId ?? ""));
      expect(effect).toMatchObject({
        state: "dead",
        retryLastError: "external_cause_blocked",
        failureNotice: { reason },
      });
      expect(
        await db
          .select({ payload: events.payload })
          .from(events)
          .where(
            and(eq(events.taskId, f.seeded.taskId), eq(events.eventType, "SystemExternalFailed")),
          ),
      ).toEqual([{ payload: { type: "SystemExternalFailed", operation: "member_merge", reason } }]);
      const decisions = await db
        .select({ payload: events.payload })
        .from(events)
        .where(and(eq(events.taskId, f.seeded.taskId), eq(events.eventType, "UserResultDecision")));
      expect(
        decisions
          .map(({ payload }) => payload)
          .filter(
            (payload) =>
              payload.type === "UserResultDecision" && payload.decision === "merge_failed",
          ),
      ).toEqual([expect.objectContaining({ reason })]);
      expect(
        (await loadTaskResultViews(db, f.seeded.taskId)).currentResult?.mergeIssue,
      ).toMatchObject({
        kind: "rejected",
        message: "Merge did not start — retry",
      });
      const [cause] = await db
        .select()
        .from(externalFailureCauses)
        .where(eq(externalFailureCauses.workKind, "forge_merge:getPullRequest"));
      if (!cause) throw new Error("Missing member-merge cause");
      await clearExternalFailureCauses(
        db,
        { accountId: cause.accountId, causeId: cause.id },
        "test_credential_rotation",
      );
      const [revived] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, admitted.effectId ?? ""));
      expect(revived?.state).toBe("dead");
      const retry = await db.transaction((tx) =>
        acceptAndMergeResultInTransaction(tx, memberMergeInput(f, "access-blocked-retry")),
      );
      assertReservedMemberMerge(retry);
      expect(retry.effectId).not.toBe(admitted.effectId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["authority_loss", "request_changes", "owner_death"] as const)(
    "admits and runs a fresh merge command after unsent $0 abandonment",
    async (reason) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedPublishedResult(db, 1110);
        let current = f;
        const old = await db.transaction((tx) =>
          acceptAndMergeResultInTransaction(tx, memberMergeInput(f, "old-unsent-owner")),
        );
        assertReservedMemberMerge(old);
        const mergePullRequest = vi
          .fn()
          .mockImplementation(() => Promise.resolve(statusFor(current, "merged")));
        const getPullRequestStatus = vi
          .fn()
          .mockImplementation(() => Promise.resolve(statusFor(current, "open")));
        vi.mocked(pinnedProvider).mockReturnValue({
          getPullRequestStatus,
          mergePullRequest,
        } as never);
        if (reason === "request_changes") {
          await requestResultChangesAs(db, {
            taskId: f.seeded.taskId,
            resultId: f.attempt.resultId,
            attemptId: f.attempt.attemptId,
            actor: { kind: "system", ingress: "git_webhook" },
            feedback: "Revise before merging.",
            commandId: "request-changes-unsent",
          });
          // Submit a replacement through the normal submission path and seed its exact publication.
          const replacement = await addUnpublishedCurrentAttempt(db, f, {
            submittedHeadSha: "e".repeat(40),
          });
          const [publication] = await db
            .select()
            .from(resultAttemptPublications)
            .where(eq(resultAttemptPublications.id, f.publicationId));
          if (!publication) throw new Error("publication missing");
          const publicationId = ulid();
          await seedCompletedResultPublication(db, {
            ...publication,
            id: publicationId,
            attemptId: replacement.attempt.attemptId,
            primaryItemId: replacement.item.id,
            submittedHeadSha: replacement.submittedHeadSha,
          });
          current = { ...replacement, publicationId };
        } else {
          const [effect] = await claimEffects(db, { effectIds: [old.effectId ?? ""], limit: 1 });
          if (!effect?.leaseToken) throw new Error("old effect missing");
          if (reason === "owner_death") {
            await killEffect(
              db,
              { id: effect.id, leaseToken: effect.leaseToken },
              "unsent worker died",
            );
          } else {
            getPullRequestStatus.mockResolvedValueOnce({
              ...statusFor(f, "open"),
              headSha: "f".repeat(40),
            });
            await handleResultMemberMergeEffect(db, effect);
          }
        }
        expect(mergePullRequest).not.toHaveBeenCalled();
        expect(
          (
            await db
              .select()
              .from(resultMemberMergeCommands)
              .where(eq(resultMemberMergeCommands.id, old.command.id))
          )[0],
        ).toMatchObject({ state: "abandoned", providerMutationState: "not_started" });
        const next = await db.transaction((tx) =>
          acceptAndMergeResultInTransaction(tx, memberMergeInput(current, "fresh-unsent-owner")),
        );
        assertReservedMemberMerge(next);
        expect(next.effectId).not.toBe(old.effectId);
        const [fresh] = await claimEffects(db, { effectIds: [next.effectId ?? ""], limit: 1 });
        if (!fresh) throw new Error("fresh effect missing");
        await expect(handleResultMemberMergeEffect(db, fresh)).resolves.toMatchObject({
          outcome: "succeeded",
        });
        expect(mergePullRequest).toHaveBeenCalledTimes(1);
        expect(
          (
            await db
              .select()
              .from(resultMemberMergeCommands)
              .where(eq(resultMemberMergeCommands.id, next.command.id))
          )[0],
        ).toMatchObject({ state: "committed", commandId: "fresh-unsent-owner" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("releases an abandoned unsent attempt to a fresh command and retains exact replay", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, 1101);
      const first = await db.transaction((tx) =>
        acceptAndMergeResultInTransaction(tx, memberMergeInput(f, "unsent-old")),
      );
      assertReservedMemberMerge(first);
      await abandonMemberMergeClaim(db, first.command.id, null);
      const replay = await db.transaction((tx) =>
        acceptAndMergeResultInTransaction(tx, memberMergeInput(f, "unsent-old")),
      );
      assertReservedMemberMerge(replay);
      expect(replay.command.id).toBe(first.command.id);
      expect(replay.effectId).toBeUndefined();
      const next = await db.transaction((tx) =>
        acceptAndMergeResultInTransaction(tx, memberMergeInput(f, "unsent-new")),
      );
      assertReservedMemberMerge(next);
      expect(next.command.id).not.toBe(first.command.id);
      expect(next.effectId).not.toBe(first.effectId);
      const oldReplay = await db.transaction((tx) =>
        acceptAndMergeResultInTransaction(tx, memberMergeInput(f, "unsent-old")),
      );
      assertReservedMemberMerge(oldReplay);
      expect(oldReplay.command.id).toBe(first.command.id);
      expect(oldReplay.effectId).toBeUndefined();
      expect((await loadTaskResultViews(db, f.seeded.taskId)).currentResult?.mergePending).toBe(
        true,
      );
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus: vi.fn().mockResolvedValue(statusFor(f, "open")),
        mergePullRequest: vi.fn().mockResolvedValue(statusFor(f, "merged")),
      } as never);
      const [effect] = await claimEffects(db, { effectIds: [next.effectId ?? ""], limit: 1 });
      if (!effect) throw new Error("missing retry effect");
      expect(await handleResultMemberMergeEffect(db, effect)).toMatchObject({
        outcome: "succeeded",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["dispatched", "ambiguous"] as const)(
    "retains abandoned %s ownership",
    async (mutation) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedPublishedResult(db, mutation === "dispatched" ? 1102 : 1103);
        const first = await db.transaction((tx) =>
          acceptAndMergeResultInTransaction(tx, memberMergeInput(f, "unsafe-old")),
        );
        assertReservedMemberMerge(first);
        await db
          .update(resultMemberMergeCommands)
          .set({
            state: "abandoned",
            providerMutationState: mutation,
            providerMutationDispatchedAt: new Date(),
            providerMutationAmbiguousAt: mutation === "ambiguous" ? new Date() : null,
          })
          .where(eq(resultMemberMergeCommands.id, first.command.id));
        await expect(
          db.transaction((tx) =>
            acceptAndMergeResultInTransaction(tx, memberMergeInput(f, "unsafe-new")),
          ),
        ).rejects.toThrow("another member merge command owns");
        expect(
          (await loadTaskResultViews(db, f.seeded.taskId)).currentResult?.mergeIssue?.kind,
        ).toBe("unresolved");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("abandons an unsent dead merge owner and admits a fresh effect", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, 1104);
      const first = await db.transaction((tx) =>
        acceptAndMergeResultInTransaction(tx, memberMergeInput(f, "dead-unsent")),
      );
      assertReservedMemberMerge(first);
      const [effect] = await claimEffects(db, { effectIds: [first.effectId ?? ""], limit: 1 });
      if (!effect?.leaseToken) throw new Error("missing owner");
      const beforeDeath = await cardVersion(db, f.seeded.taskId);
      await killEffect(db, { id: effect.id, leaseToken: effect.leaseToken }, "test owner death");
      const afterDeath = await cardVersion(db, f.seeded.taskId);
      expect(afterDeath).toBeGreaterThan(beforeDeath);
      await killEffect(db, { id: effect.id, leaseToken: effect.leaseToken }, "repeat owner death");
      expect(await cardVersion(db, f.seeded.taskId)).toBe(afterDeath);
      expect(
        await db
          .select({ payload: events.payload })
          .from(events)
          .where(
            and(eq(events.taskId, f.seeded.taskId), eq(events.eventType, "SystemExternalFailed")),
          ),
      ).toEqual([
        {
          payload: {
            type: "SystemExternalFailed",
            operation: "member_merge",
            reason: "The merge could not be sent before retries ran out. Retry Accept and merge",
          },
        },
      ]);

      expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
        state: "abandoned",
        lastErrorCode: "merge_owner_dead",
      });
      expect(
        (await loadTaskResultViews(db, f.seeded.taskId)).currentResult?.mergeIssue,
      ).toMatchObject({ message: "Merge did not start — retry" });
      const next = await db.transaction((tx) =>
        acceptAndMergeResultInTransaction(tx, memberMergeInput(f, "dead-unsent-retry")),
      );
      assertReservedMemberMerge(next);
      expect(next.effectId).not.toBe(effect.id);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["dispatched", "ambiguous"] as const)(
    "revives a dead %s merge only for reconciliation",
    async (mutation) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedPublishedResult(db, mutation === "dispatched" ? 1105 : 1106);
        const first = await db.transaction((tx) =>
          acceptAndMergeResultInTransaction(tx, memberMergeInput(f, "dead-sent")),
        );
        assertReservedMemberMerge(first);
        const [effect] = await claimEffects(db, { effectIds: [first.effectId ?? ""], limit: 1 });
        if (!effect?.leaseToken) throw new Error("missing owner");
        const dispatched = new Date();
        await db
          .update(resultMemberMergeCommands)
          .set({
            providerMutationState: mutation,
            providerMutationDispatchedAt: dispatched,
            providerMutationAmbiguousAt: mutation === "ambiguous" ? dispatched : null,
          })
          .where(eq(resultMemberMergeCommands.id, first.command.id));
        const killed = await killEffect(
          db,
          { id: effect.id, leaseToken: effect.leaseToken },
          "test sent death",
        );
        expect(killed).toMatchObject({ outcome: "applied", effect: { state: "pending" } });
        expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
          providerMutationState: mutation,
          providerMutationDispatchedAt: dispatched,
        });
        await expect(
          db.transaction((tx) =>
            acceptAndMergeResultInTransaction(tx, memberMergeInput(f, "dead-sent-new")),
          ),
        ).rejects.toThrow("another member merge command owns");
        await db
          .update(taskEffects)
          .set({ availableAt: new Date(0) })
          .where(eq(taskEffects.id, effect.id));
        const mergePullRequest = vi.fn();
        vi.mocked(pinnedProvider).mockReturnValue({
          getPullRequestStatus: vi.fn().mockResolvedValue(statusFor(f, "open")),
          mergePullRequest,
        } as never);
        const [revived] = await claimEffects(db, { effectIds: [effect.id], limit: 1 });
        if (!revived) throw new Error("missing revived effect");
        expect(await handleResultMemberMergeEffect(db, revived)).toMatchObject({
          outcome: "retryable",
        });
        expect(mergePullRequest).not.toHaveBeenCalled();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["dispatched", "ambiguous"] as const)(
    "never revives a closed task's dead %s merge on a timer",
    async (mutation) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedPublishedResult(db, mutation === "dispatched" ? 1115 : 1116);
        const first = await db.transaction((tx) =>
          acceptAndMergeResultInTransaction(tx, memberMergeInput(f, "dead-closed")),
        );
        assertReservedMemberMerge(first);
        const [effect] = await claimEffects(db, { effectIds: [first.effectId ?? ""], limit: 1 });
        if (!effect?.leaseToken) throw new Error("missing owner");
        const dispatched = new Date();
        await db
          .update(resultMemberMergeCommands)
          .set({
            providerMutationState: mutation,
            providerMutationDispatchedAt: dispatched,
            providerMutationAmbiguousAt: mutation === "ambiguous" ? dispatched : null,
          })
          .where(eq(resultMemberMergeCommands.id, first.command.id));
        await db
          .update(taskStates)
          .set({
            phase: "closed",
            outcome: "error",
            closureCause: "pr_closed",
            finishedAt: dispatched,
          })
          .where(eq(taskStates.taskId, f.seeded.taskId));
        await killEffect(db, { id: effect.id, leaseToken: effect.leaseToken }, "closed death");
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id)))[0]?.state,
        ).toBe("dead");
        expect(await claimEffects(db, { effectIds: [effect.id], limit: 1 })).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([
    ["ambiguous", "reconciling"],
    ["dispatched", "committed"],
  ] as const)(
    "keeps a winning merge receipt over a delayed open status response (%s, %s)",
    async (mutation, handoff) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedPublishedResult(db, 1118);
        const first = await db.transaction((tx) =>
          acceptAndMergeResultInTransaction(tx, memberMergeInput(f, "delayed-open-read")),
        );
        assertReservedMemberMerge(first);
        const [effect] = await claimEffects(db, { effectIds: [first.effectId ?? ""], limit: 1 });
        if (!effect?.leaseToken) throw new Error("missing effect");
        const dispatched = new Date();
        await db
          .update(resultMemberMergeCommands)
          .set({
            providerMutationState: mutation,
            providerMutationDispatchedAt: dispatched,
            providerMutationAmbiguousAt: mutation === "ambiguous" ? dispatched : null,
          })
          .where(eq(resultMemberMergeCommands.id, first.command.id));
        const open = statusFor(f, "open");
        await insertPrArtifact(db, f, open.number, f.submittedHeadSha);
        const mergePullRequest = vi.fn();
        const getPullRequestStatus = vi.fn(async () => {
          await applyProviderPrTerminal(f.project, terminal(f, "merged"));
          expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
            state: "reconciling",
          });
          if (handoff === "committed") {
            const [review] = await db
              .select()
              .from(resultReviews)
              .where(eq(resultReviews.attemptId, f.attempt.attemptId));
            if (!review?.acceptedHeadSha || !review.goalMergeSha)
              throw new Error("Missing merge review");
            expect(
              await settleMemberMergeFromProviderReview(db, {
                command: first.command,
                reviewId: review.id,
                fallback: {
                  acceptedHeadSha: review.acceptedHeadSha,
                  mergeSha: review.goalMergeSha,
                },
              }),
            ).toBe("committed");
            expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
              state: "committed",
              reviewId: review.id,
            });
          }
          return open;
        });
        vi.mocked(pinnedProvider).mockReturnValue({
          getPullRequestStatus,
          mergePullRequest,
        } as never);
        const outcome = await handleResultMemberMergeEffect(db, effect);
        expect(getPullRequestStatus).toHaveBeenCalledOnce();
        expect(mergePullRequest).not.toHaveBeenCalled();
        expect(
          (
            await db.select().from(resultAttempts).where(eq(resultAttempts.id, f.attempt.attemptId))
          )[0]?.state,
        ).toBe("accepted");
        expect({ outcome, command: await memberCommand(db, f.attempt.attemptId) }).toMatchObject({
          outcome: { outcome: "succeeded" },
          command: {
            state: "committed",
            acceptedHeadSha: f.submittedHeadSha,
            mergeSha: "c".repeat(40),
          },
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([
    ["dispatched", "untracked"],
    ["ambiguous", "untracked"],
    ["dispatched", "open"],
    ["ambiguous", "closed"],
  ] as const)(
    "a %s merge revived while open reads once after close and ends on an unmerged PR (%s)",
    async (mutation, tracked) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedPublishedResult(db, mutation === "dispatched" ? 1117 : 1118);
        const first = await db.transaction((tx) =>
          acceptAndMergeResultInTransaction(tx, memberMergeInput(f, "revived-then-closed")),
        );
        assertReservedMemberMerge(first);
        const [effect] = await claimEffects(db, { effectIds: [first.effectId ?? ""], limit: 1 });
        if (!effect?.leaseToken) throw new Error("missing owner");
        const dispatched = new Date();
        await db
          .update(resultMemberMergeCommands)
          .set({
            providerMutationState: mutation,
            providerMutationDispatchedAt: dispatched,
            providerMutationAmbiguousAt: mutation === "ambiguous" ? dispatched : null,
          })
          .where(eq(resultMemberMergeCommands.id, first.command.id));
        expect(
          await killEffect(db, { id: effect.id, leaseToken: effect.leaseToken }, "open death"),
        ).toMatchObject({ outcome: "applied", effect: { state: "pending" } });
        await db
          .update(taskStates)
          .set({
            phase: "closed",
            outcome: "error",
            closureCause: "pr_closed",
            finishedAt: dispatched,
          })
          .where(eq(taskStates.taskId, f.seeded.taskId));
        await db
          .update(taskEffects)
          .set({ availableAt: new Date(0) })
          .where(eq(taskEffects.id, effect.id));
        const open = statusFor(f, "open");
        if (tracked !== "untracked") await insertPrArtifact(db, f, open.number, f.submittedHeadSha);
        const getPullRequestStatus = vi
          .fn()
          .mockResolvedValue(
            tracked === "closed" ? { ...open, state: "closed", mergeable: false } : open,
          );
        const mergePullRequest = vi.fn();
        vi.mocked(pinnedProvider).mockReturnValue({
          getPullRequestStatus,
          mergePullRequest,
        } as never);
        const sweep = async () => {
          await db
            .update(taskEffects)
            .set({ availableAt: new Date(0), retryNotBefore: null })
            .where(eq(taskEffects.id, effect.id));
          await runEffectSweep(db, { lane: "db", effectIds: [effect.id], limit: 1 });
        };
        await sweep();
        expect(getPullRequestStatus).toHaveBeenCalledTimes(1);
        expect(mergePullRequest).not.toHaveBeenCalled();
        expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
          state: "abandoned",
          lastErrorCode: MEMBER_MERGE_CLOSED_UNMERGED,
        });
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id)))[0]?.state,
        ).not.toBe("pending");
        expect(await claimEffects(db, { effectIds: [effect.id], limit: 1 })).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("revives an undispatched reconciling owner and settles read-only provider evidence", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, 1110);
      const admitted = await db.transaction((tx) =>
        acceptAndMergeResultInTransaction(tx, memberMergeInput(f, "reconciling-owner")),
      );
      assertReservedMemberMerge(admitted);
      const [effect] = await claimEffects(db, { effectIds: [admitted.effectId ?? ""], limit: 1 });
      if (!effect?.leaseToken) throw new Error("missing reconcile owner");
      await db
        .update(resultMemberMergeCommands)
        .set({ state: "reconciling" })
        .where(eq(resultMemberMergeCommands.id, admitted.command.id));
      expect(
        await killEffect(
          db,
          { id: effect.id, leaseToken: effect.leaseToken },
          "reconcile owner death",
        ),
      ).toMatchObject({ outcome: "applied", effect: { state: "pending" } });
      expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
        state: "reconciling",
        providerMutationState: "not_started",
      });
      const mergePullRequest = vi.fn();
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus: vi.fn().mockResolvedValue(statusFor(f, "merged")),
        mergePullRequest,
      } as never);
      await db
        .update(taskEffects)
        .set({ availableAt: new Date(0) })
        .where(eq(taskEffects.id, effect.id));
      const [revived] = await claimEffects(db, { effectIds: [effect.id], limit: 1 });
      if (!revived) throw new Error("missing revived reconcile owner");
      expect(await handleResultMemberMergeEffect(db, revived)).toMatchObject({
        outcome: "succeeded",
      });
      expect(mergePullRequest).not.toHaveBeenCalled();
      expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({ state: "committed" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["dispatched", "ambiguous"] as const)(
    "unblocks a dead %s merge as reconciliation only after access recovery",
    async (mutation) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedPublishedResult(db, mutation === "dispatched" ? 1108 : 1109);
        const admitted = await db.transaction((tx) =>
          acceptAndMergeResultInTransaction(tx, memberMergeInput(f, "blocked-sent")),
        );
        assertReservedMemberMerge(admitted);
        const dispatched = new Date(Date.now() - 60_000);
        const dispatchUntil = new Date(dispatched.getTime() + 30_000);
        await db
          .update(taskEffects)
          .set({
            providerDispatchStartedAt: dispatched,
            providerDispatchLeaseUntil: dispatchUntil,
          })
          .where(eq(taskEffects.id, admitted.effectId ?? ""));
        await db
          .update(resultMemberMergeCommands)
          .set({
            providerDispatchStartedAt: dispatched,
            providerDispatchLeaseUntil: dispatchUntil,
            providerMutationState: mutation,
            providerMutationDispatchedAt: dispatched,
            providerMutationAmbiguousAt: mutation === "ambiguous" ? dispatched : null,
          })
          .where(eq(resultMemberMergeCommands.id, admitted.command.id));
        const mergePullRequest = vi.fn();
        const getPullRequestStatus = vi
          .fn()
          .mockRejectedValue(new GitProviderError("access denied", 403, "forbidden"));
        vi.mocked(pinnedProvider).mockReturnValue({
          getPullRequestStatus,
          mergePullRequest,
        } as never);
        await runEffectSweep(db, { effectIds: [admitted.effectId ?? ""] });
        const [dead] = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, admitted.effectId ?? ""));
        expect(dead).toMatchObject({ state: "dead", retryLastError: "external_cause_blocked" });
        const [cause] = await db
          .select()
          .from(externalFailureCauses)
          .where(eq(externalFailureCauses.workKind, "forge_merge:getPullRequest"));
        if (!cause) throw new Error("missing blocked cause");
        await clearExternalFailureCauses(
          db,
          { accountId: cause.accountId, causeId: cause.id },
          "test exact access recovery",
        );
        const [revived] = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, admitted.effectId ?? ""));
        expect(revived).toMatchObject({ state: "pending", retryGaveUpAt: null });
        expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
          providerMutationState: mutation,
          providerMutationDispatchedAt: dispatched,
          providerMutationAmbiguousAt: mutation === "ambiguous" ? dispatched : null,
          providerDispatchStartedAt: dispatched,
          providerDispatchLeaseUntil: dispatchUntil,
        });
        expect(dead?.providerDispatchLeaseUntil).not.toBeNull();
        expect(revived?.providerDispatchStartedAt).toEqual(dead?.providerDispatchStartedAt);
        expect(revived?.providerDispatchLeaseUntil).toEqual(dead?.providerDispatchLeaseUntil);
        getPullRequestStatus.mockResolvedValue(statusFor(f, "open"));
        await db
          .update(taskEffects)
          .set({ availableAt: new Date(0) })
          .where(eq(taskEffects.id, admitted.effectId ?? ""));
        await runEffectSweep(db, { effectIds: [admitted.effectId ?? ""] });
        expect(mergePullRequest).not.toHaveBeenCalled();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("allocates the merge deadline at dispatch rather than the claim", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      await pglite.exec(`
        CREATE SCHEMA merge_deadline_clock;
        CREATE TABLE merge_deadline_clock.offset_ms (value bigint NOT NULL);
        INSERT INTO merge_deadline_clock.offset_ms VALUES (0);
        CREATE FUNCTION merge_deadline_clock.now() RETURNS timestamptz LANGUAGE sql AS
          'SELECT pg_catalog.now() + value * interval ''1 millisecond'' FROM merge_deadline_clock.offset_ms';
        CREATE FUNCTION merge_deadline_clock.clock_timestamp() RETURNS timestamptz LANGUAGE sql AS
          'SELECT pg_catalog.clock_timestamp() + value * interval ''1 millisecond'' FROM merge_deadline_clock.offset_ms';
        SET search_path TO merge_deadline_clock, public, pg_catalog;
      `);
      const f = await seedPublishedResult(db, 1107);
      const admitted = await db.transaction((tx) =>
        acceptAndMergeResultInTransaction(tx, memberMergeInput(f, "fresh-deadline")),
      );
      assertReservedMemberMerge(admitted);
      let claimedAt: Date | null = null;
      const mergePullRequest = vi.fn().mockImplementation(async () => {
        // The injected clock belongs to claim/dispatch; provider-result settlement uses its own clocks.
        await pglite.exec("UPDATE merge_deadline_clock.offset_ms SET value = 0");
        return statusFor(f, "merged");
      });
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus: vi.fn().mockResolvedValue(statusFor(f, "open")),
        mergePullRequest,
      } as never);
      const [effect] = await claimEffects(db, { effectIds: [admitted.effectId ?? ""], limit: 1 });
      if (!effect) throw new Error("missing effect");
      const outcome = await handleResultMemberMergeEffect(db, effect, {
        afterCommandClaimed: async () => {
          const command = await memberCommand(db, f.attempt.attemptId);
          expect(command?.providerCallDeadlineAt).toBeNull();
          claimedAt = command?.claimedAt ?? null;
          // Advance database time across slow pre-dispatch work without waiting on wall time.
          await pglite.exec("UPDATE merge_deadline_clock.offset_ms SET value = 21000");
        },
      });
      expect(outcome).toEqual({ outcome: "succeeded" });
      const input = mergePullRequest.mock.calls[0]?.[0] as {
        deadlineAt: number;
        dispatchLease: { startedAt: string };
      };
      const startedAt = new Date(input.dispatchLease.startedAt).getTime();
      expect(claimedAt).not.toBeNull();
      expect(startedAt - Number(claimedAt)).toBeGreaterThanOrEqual(21_000);
      expect(input.deadlineAt - startedAt).toBe(20_000);
      expect(mergePullRequest).toHaveBeenCalledTimes(1);
    } finally {
      await pglite.exec(
        `SET search_path TO public;
         DROP FUNCTION IF EXISTS merge_deadline_clock.now();
         DROP FUNCTION IF EXISTS merge_deadline_clock.clock_timestamp();
         DROP TABLE IF EXISTS merge_deadline_clock.offset_ms;
         DROP SCHEMA IF EXISTS merge_deadline_clock CASCADE`,
      );
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a new PUT after the task cycle changes during the status read", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, 105);
      const admitted = await db.transaction((tx) =>
        acceptAndMergeResultInTransaction(tx, memberMergeInput(f, "cycle-lost-before-put")),
      );
      assertReservedMemberMerge(admitted);
      const admittedVersion = await cardVersion(db, f.seeded.taskId);
      const mergePullRequest = vi.fn();
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus: vi.fn().mockResolvedValue(statusFor(f, "open")),
        mergePullRequest,
      } as never);
      const [effect] = await claimEffects(db, { effectIds: [admitted.effectId ?? ""], limit: 1 });
      if (!effect) throw new Error("merge effect missing");
      const result = await handleResultMemberMergeEffect(db, effect, {
        afterCommandClaimed: async () => {
          await db
            .update(taskStates)
            .set({ cycle: 2 })
            .where(eq(taskStates.taskId, f.seeded.taskId));
        },
      });
      expect(result).toMatchObject({ outcome: "compensated" });
      expect(mergePullRequest).not.toHaveBeenCalled();
      expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
        state: "abandoned",
        providerMutationState: "not_started",
      });
      const decisions = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, f.seeded.taskId), eq(events.eventType, "UserResultDecision")))
        .orderBy(events.id);
      expect(decisions.map((row) => row.payload)).toEqual([
        {
          type: "UserResultDecision",
          userId: f.seeded.userId,
          commandId: "cycle-lost-before-put",
          resultId: f.attempt.resultId,
          attemptId: f.attempt.attemptId,
          decision: "merge_requested",
        },
        {
          type: "UserResultDecision",
          userId: f.seeded.userId,
          commandId: "cycle-lost-before-put",
          resultId: f.attempt.resultId,
          attemptId: f.attempt.attemptId,
          decision: "merge_failed",
          reason: "Merge could not be sent to GitHub. Retry",
        },
      ]);
      const abandonedVersion = await cardVersion(db, f.seeded.taskId);
      expect(abandonedVersion).toBeGreaterThan(admittedVersion);
      await handleResultMemberMergeEffect(db, effect);
      expect(await cardVersion(db, f.seeded.taskId)).toBe(abandonedVersion);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not dispatch under an expired effect lease", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, 106);
      const admitted = await db.transaction((tx) =>
        acceptAndMergeResultInTransaction(tx, memberMergeInput(f, "lost-effect-lease")),
      );
      assertReservedMemberMerge(admitted);
      const mergePullRequest = vi.fn();
      const getPullRequestStatus = vi.fn().mockResolvedValue(statusFor(f, "open"));
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus,
        mergePullRequest,
      } as never);
      const [effect] = await claimEffects(db, { effectIds: [admitted.effectId ?? ""], limit: 1 });
      if (!effect) throw new Error("merge effect missing");
      await db
        .update(taskEffects)
        .set({ leaseExpiresAt: new Date(0) })
        .where(eq(taskEffects.id, effect.id));
      await handleResultMemberMergeEffect(db, effect);
      expect(getPullRequestStatus).not.toHaveBeenCalled();
      expect(mergePullRequest).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  describe("provider merge refusal", () => {
    function refused(status: number, providerMessage: string | null) {
      return new GitProviderMergeRefusedError(`HTTP ${String(status)}`, status, providerMessage);
    }
    async function mergeCommands(db: AppDb, attemptId: string) {
      return db
        .select()
        .from(resultMemberMergeCommands)
        .where(eq(resultMemberMergeCommands.attemptId, attemptId))
        .orderBy(asc(resultMemberMergeCommands.createdAt), asc(resultMemberMergeCommands.id));
    }
    async function mergeEffects(db: AppDb, taskId: string) {
      return db
        .select({ id: taskEffects.id, state: taskEffects.state })
        .from(taskEffects)
        .where(
          and(eq(taskEffects.taskId, taskId), eq(taskEffects.effectKind, "result_member_merge")),
        );
    }

    async function mergeDecisions(db: AppDb, taskId: string, commandId: string) {
      const rows = await db
        .select({ payload: events.payload })
        .from(events)
        .where(and(eq(events.taskId, taskId), eq(events.eventType, "UserResultDecision")))
        .orderBy(asc(events.createdAt), asc(events.id));
      return rows.flatMap(({ payload }) =>
        payload.type === "UserResultDecision" && payload.commandId === commandId ? [payload] : [],
      );
    }

    it("rejects a refused PUT, appends one failure decision and admits a fresh command", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedPublishedResult(db, 111);
        // The pre-merge read already reports the conflict; the PUT is still sent.
        const mergePullRequest = vi
          .fn()
          .mockRejectedValueOnce(refused(405, "Pull Request is not mergeable"));
        vi.mocked(pinnedProvider).mockReturnValue({
          getPullRequestStatus: vi
            .fn()
            .mockResolvedValue({ ...statusFor(f, "open"), mergeable: false }),
          mergePullRequest,
        } as never);
        const before = await cardVersion(db, f.seeded.taskId);
        const message = "GitHub refused the merge: the pull request has conflicts with `main`";

        await expect(
          acceptAndMergeResult(db, memberMergeInput(f, "refused-merge")),
        ).rejects.toThrow(message);
        expect(mergePullRequest).toHaveBeenCalledTimes(1);
        expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
          state: "rejected",
          providerMutationState: "dispatched",
          lastErrorCode: "provider_merge_rejected",
          lastErrorMessage: message,
          claimToken: null,
        });
        expect(await mergeEffects(db, f.seeded.taskId)).toEqual([
          expect.objectContaining({ state: "dead" }),
        ]);
        expect(await cardVersion(db, f.seeded.taskId)).toBeGreaterThan(before);
        const [attempt] = await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, f.attempt.attemptId));
        expect(attempt?.state).toBe("submitted");
        expect((await resolveTaskState(db, f.seeded.taskId))?.phase).toBe("assess");
        const view = (await loadTaskResultViews(db, f.seeded.taskId)).currentResult;
        expect(view?.mergePending).toBe(false);
        expect(view?.mergeIssue).toEqual({ commandId: "refused-merge", kind: "rejected", message });

        // The rejected command id replays without arming its effect again.
        const replay = await admitMemberMerge(db, memberMergeInput(f, "refused-merge"));
        expect(replay.commandOutcome).toMatchObject({ replayed: true });
        expect(await mergeEffects(db, f.seeded.taskId)).toHaveLength(1);
        expect(await mergeDecisions(db, f.seeded.taskId, "refused-merge")).toEqual([
          {
            type: "UserResultDecision",
            userId: f.seeded.userId,
            commandId: "refused-merge",
            resultId: f.attempt.resultId,
            attemptId: f.attempt.attemptId,
            decision: "merge_requested",
          },
          {
            type: "UserResultDecision",
            userId: f.seeded.userId,
            commandId: "refused-merge",
            resultId: f.attempt.resultId,
            attemptId: f.attempt.attemptId,
            decision: "merge_failed",
            reason: "The forge refused the merge. Resolve the reason it gave, then retry",
          },
        ]);

        // A fresh command id merges the same attempt.
        mergePullRequest.mockResolvedValueOnce(statusFor(f, "merged"));
        vi.mocked(pinnedProvider).mockReturnValue({
          getPullRequestStatus: vi.fn().mockResolvedValue(statusFor(f, "open")),
          mergePullRequest,
        } as never);
        await expect(
          acceptAndMergeResult(db, memberMergeInput(f, "merge-after-refusal")),
        ).resolves.toMatchObject({ decision: "accept" });
        expect(mergePullRequest).toHaveBeenCalledTimes(2);
        expect((await mergeCommands(db, f.attempt.attemptId)).map((c) => c.state)).toEqual([
          "rejected",
          "committed",
        ]);
        expect(
          (await loadTaskResultViews(db, f.seeded.taskId)).winningAcceptedResult?.mergeIssue,
        ).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it.each([
      {
        provider: "github" as const,
        error: new GitProviderMergeRefusedError("flattened body", 409, null, "merge_conflict", {
          wireProvider: "github",
          wireDetail: {
            providerClass: "merge_refused",
            httpStatus: 409,
            message: "Head branch was modified. https://user:secret@example.test",
          },
        }),
        chatReason:
          "The pull request head changed since this Result was submitted; review the new head, then retry. GitHub said (HTTP 409): Head branch was modified.",
        message:
          "The pull request head changed since this Result was submitted; review the new head, then retry. GitHub said (HTTP 409): Head branch was modified.",
      },
      {
        provider: "github" as const,
        error: new GitProviderMergeRefusedError(
          "HTTP 409",
          409,
          "Head branch was modified. Review and try the merge again.",
          "provider_validation",
        ),
        chatReason:
          "The forge rejected the request as invalid. Check the branch and pull request settings on the forge, then retry",
        message:
          "GitHub refused the merge: Head branch was modified. Review and try the merge again.",
      },
      {
        provider: "gitlab" as const,
        error: refused(406, "Branch cannot be merged"),
        chatReason: "The forge refused the merge. Resolve the reason it gave, then retry",
        message: "GitLab refused the merge: Branch cannot be merged",
      },
      {
        provider: "github" as const,
        error: refused(403, null),
        chatReason: "The forge refused the merge. Resolve the reason it gave, then retry",
        message:
          "GitHub refused the merge: the access token is not allowed to merge this pull request",
      },
      {
        provider: "github" as const,
        error: new GitProviderMergeRefusedError("flattened body", 405, null, "unknown", {
          wireProvider: "github",
          wireDetail: {
            providerClass: "merge_refused",
            httpStatus: 405,
            message: "2 required status checks are in progress. https://user:password@example.test",
          },
        }),
        message:
          "The forge refused the merge. Resolve the reason it gave, then retry. GitHub said (HTTP 405): 2 required status checks are in progress.",
        chatReason:
          "The forge refused the merge. Resolve the reason it gave, then retry. GitHub said (HTTP 405): 2 required status checks are in progress.",
      },
    ])(
      "stores the $provider refusal reason on the command and the Result view",
      async ({ provider, error, message, chatReason }) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const f = await seedPublishedResult(db, 112, undefined, provider);
          vi.mocked(pinnedProvider).mockReturnValue({
            getPullRequestStatus: vi
              .fn()
              .mockResolvedValue({ ...statusFor(f, "open"), mergeable: null }),
            mergePullRequest: vi.fn().mockRejectedValue(error),
          } as never);

          await expect(
            acceptAndMergeResult(db, memberMergeInput(f, `refused-${provider}`)),
          ).rejects.toThrow(message);
          expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
            state: "rejected",
            lastErrorMessage: message,
          });
          expect(
            (await loadTaskResultViews(db, f.seeded.taskId)).currentResult?.mergeIssue,
          ).toEqual({ commandId: `refused-${provider}`, kind: "rejected", message });
          expect(
            await db
              .select({ payload: events.payload })
              .from(events)
              .where(
                and(
                  eq(events.taskId, f.seeded.taskId),
                  eq(events.eventType, "SystemExternalFailed"),
                ),
              ),
          ).toEqual([
            {
              payload: {
                type: "SystemExternalFailed",
                operation: "member_merge",
                reason: chatReason,
              },
            },
          ]);
          expect(await mergeDecisions(db, f.seeded.taskId, `refused-${provider}`)).toContainEqual(
            expect.objectContaining({ decision: "merge_failed", reason: chatReason }),
          );
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    it.each([
      { label: "transport failure", error: new Error("The operation was aborted") },
      { label: "5xx", error: new GitProviderError("Bad Gateway", 502) },
      { label: "read after the PUT", error: new GitProviderError("GitLab read failed: 404", 404) },
    ])("keeps a $label ambiguous and reports it unresolved", async ({ error }) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedPublishedResult(db, 113);
        vi.mocked(pinnedProvider).mockReturnValue({
          getPullRequestStatus: vi.fn().mockResolvedValue(statusFor(f, "open")),
          mergePullRequest: vi.fn().mockRejectedValue(error),
        } as never);

        await expect(
          acceptAndMergeResult(db, memberMergeInput(f, "ambiguous-merge")),
        ).rejects.toThrow("provider_merge_unresolved");
        expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
          state: "pending",
          providerMutationState: "ambiguous",
          lastErrorCode: "provider_merge_outcome_unknown",
        });
        expect(await mergeEffects(db, f.seeded.taskId)).toEqual([
          expect.objectContaining({ state: "pending" }),
        ]);
        const view = (await loadTaskResultViews(db, f.seeded.taskId)).currentResult;
        expect(view?.mergePending).toBe(true);
        expect(view?.mergeIssue).toMatchObject({
          commandId: "ambiguous-merge",
          kind: "unresolved",
          message: expect.stringContaining("GitHub did not confirm the merge") as string,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("arms a mergeability probe inside the member-merge owner transaction", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedPublishedResult(db, 114);
        const admitted = await db.transaction((tx) =>
          acceptAndMergeResultInTransaction(tx, memberMergeInput(f, "probe-under-merge-scope")),
        );
        assertReservedMemberMerge(admitted);
        const [parent] = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, admitted.effectId ?? ""));
        if (!parent) throw new Error("missing member merge owner");
        const [artifact] = await db
          .insert(artifacts)
          .values({
            ...(await allocateProjectArtifactSerial(db, f.seeded.taskId)),
            id: ulid(),
            taskId: f.seeded.taskId,
            agentId: f.seeded.coordinator.id,
            type: "pr",
            title: "Published PR",
            prNumber: 5214,
            refData: withMergeabilityHead(
              {},
              {
                headSha: f.submittedHeadSha,
                headBranch: f.branch,
                providerId: f.providerPullRequestId,
              },
              "main",
            ),
          })
          .returning();
        const episode = artifact && mergeabilityEpisode(artifact.refData);
        if (!artifact || !episode) throw new Error("missing mergeability episode");
        const { withExternalEffect, prepareEffectExternalOperation } =
          await import("@/server/task-state/effects/external");
        await expect(
          withExternalEffect(db, parent, () =>
            db.transaction(() => prepareEffectExternalOperation("getPullRequest")),
          ),
        ).rejects.toThrow("inside an open database transaction");
        const { armMergeabilityProbe } = await import("@/server/engine/mergeability-probe");
        const { probeId } = await withExternalEffect(db, parent, () =>
          db.transaction((tx) =>
            armMergeabilityProbe(tx, f.project, artifact, episode, "main", parent.id),
          ),
        );
        const [probe] = await db.select().from(taskEffects).where(eq(taskEffects.id, probeId));
        expect(probe).toMatchObject({
          effectKind: "repository_mergeability_probe",
          state: "pending",
          payload: { parentEffectId: parent.id },
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it.each([
      { evidence: "checking", newer: null },
      { evidence: "late_checking", newer: null },
      { evidence: "git", newer: null },
      { evidence: "adopted_git", newer: null },
      { evidence: "wrong_parent_git", newer: null },
      { evidence: "unbound_git", newer: null },
      ...(["checking", "git", "pending_git"] as const).flatMap((evidence) =>
        (["mergeable", "closed"] as const).map((newer) => ({ evidence, newer })),
      ),
    ] as const)(
      "aged ambiguity with $evidence evidence and newer=$newer observation",
      async ({ evidence, newer }) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const f = await seedPublishedResult(db, 114);
          await db
            .update(projects)
            .set({
              nudgeOnMergeConflict:
                newer !== null || evidence === "late_checking" || evidence === "adopted_git",
            })
            .where(eq(projects.id, f.seeded.projectId));
          await db.insert(artifacts).values({
            ...(await allocateProjectArtifactSerial(db, f.seeded.taskId)),
            id: ulid(),
            taskId: f.seeded.taskId,
            agentId: f.seeded.coordinator.id,
            type: "pr",
            title: "Published PR",
            prNumber: 5214,
            prUrl: "https://github.com/o/r/pull/5214",
            refData: withMergeabilityHead(
              {},
              {
                repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
                headSha: f.submittedHeadSha,
                headBranch: f.branch,
                providerId: f.providerPullRequestId,
              },
              "main",
            ),
          });
          const mergePullRequest = vi.fn().mockRejectedValue(new Error("socket hang up"));
          const getPullRequestStatus = vi.fn().mockResolvedValue({
            ...statusFor(f, "open"),
            mergeable: evidence === "checking" ? null : true,
            mergeabilityState: evidence === "checking" ? "checking" : "settled",
          });
          vi.mocked(pinnedProvider).mockReturnValue({
            getPullRequestStatus,
            mergePullRequest,
          } as never);
          await expect(
            acceptAndMergeResult(db, memberMergeInput(f, "stuck-merge")),
          ).rejects.toThrow("provider_merge_unresolved");
          getPullRequestStatus.mockResolvedValue({
            ...statusFor(f, "open"),
            mergeable: false,
            mergeabilityState: "settled",
          });

          // A young ambiguous command keeps reconciling.
          await expect(
            acceptAndMergeResult(db, memberMergeInput(f, "stuck-merge")),
          ).rejects.toThrow("provider_merge_unresolved");
          expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
            state: "pending",
            providerMutationState: "ambiguous",
          });

          expect(await mergeDecisions(db, f.seeded.taskId, "stuck-merge")).toEqual([
            expect.objectContaining({ decision: "merge_requested" }),
          ]);
          await db
            .update(resultMemberMergeCommands)
            .set({ providerMutationAmbiguousAt: new Date(Date.now() - 11 * 60_000) })
            .where(eq(resultMemberMergeCommands.attemptId, f.attempt.attemptId));
          if (evidence === "late_checking") {
            const { applyMergeabilityStatusInTransaction } = await import("../helpers/forge-state");
            const [project] = await db
              .select({ nudgeOnMergeConflict: projects.nudgeOnMergeConflict })
              .from(projects)
              .where(eq(projects.id, f.seeded.projectId));
            if (!project) throw new Error("missing project");
            getPullRequestStatus.mockImplementationOnce(async () => {
              const [snapshot] = await db
                .select()
                .from(artifacts)
                .where(and(eq(artifacts.taskId, f.seeded.taskId), eq(artifacts.type, "pr")));
              if (!snapshot) throw new Error("missing PR");
              expect(mergeabilityEpisode(snapshot.refData)?.checkingObserved).toBe(false);
              await db.transaction((tx) =>
                applyMergeabilityStatusInTransaction(
                  tx,
                  { ...f.project, ...project },
                  snapshot,
                  "checking",
                  {
                    prNumber: 5214,
                    targetBranch: "main",
                    headSha: f.submittedHeadSha,
                    evidence: "provider",
                    mergeabilityState: "checking",
                  },
                ),
              );
              return { ...statusFor(f, "open"), mergeable: false, mergeabilityState: "settled" };
            });
            await expect(
              acceptAndMergeResult(db, memberMergeInput(f, "stuck-merge")),
            ).rejects.toThrow("provider_merge_unresolved");
            expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
              state: "pending",
              providerMutationState: "ambiguous",
            });
            expect(await mergeDecisions(db, f.seeded.taskId, "stuck-merge")).toEqual([
              expect.objectContaining({ decision: "merge_requested" }),
            ]);
            expect(
              await db.select().from(events).where(eq(events.eventType, "WebhookMergeConflict")),
            ).toHaveLength(0);
            expect(
              (await loadTaskResultViews(db, f.seeded.taskId)).currentResult?.attempts.at(-1)
                ?.state,
            ).toBe("submitted");
            // A subsequent GET may use the already committed checking witness.
            await expect(
              acceptAndMergeResult(db, memberMergeInput(f, "stuck-merge")),
            ).rejects.toThrow("GitHub refused the merge");
            expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
              state: "rejected",
            });
            expect(mergePullRequest).toHaveBeenCalledTimes(1);
            expect(
              await db.select().from(events).where(eq(events.eventType, "WebhookMergeConflict")),
            ).toHaveLength(1);
            return;
          }
          if (["git", "adopted_git", "wrong_parent_git", "unbound_git"].includes(evidence)) {
            const [probe] = await db
              .select()
              .from(taskEffects)
              .where(
                and(
                  eq(taskEffects.taskId, f.seeded.taskId),
                  eq(taskEffects.effectKind, "repository_mergeability_probe"),
                ),
              );
            if (!probe) throw new Error("missing fresh-Git obligation");
            const { EFFECT_INTENT_SPECS } = await import("@/server/task-state/effects/intents");
            const { parentEffectId } =
              EFFECT_INTENT_SPECS.repository_mergeability_probe.payloadSchema.parse(probe.payload);
            if (!parentEffectId) throw new Error("missing member owner");
            let evidenceProbeId = probe.id;
            if (evidence !== "git") {
              const { armMergeabilityProbe } = await import("@/server/engine/mergeability-probe");
              const project = f.project;
              const [artifact] = await db
                .select()
                .from(artifacts)
                .where(and(eq(artifacts.taskId, f.seeded.taskId), eq(artifacts.type, "pr")));
              if (!artifact) throw new Error("missing probe owner");
              const episode = mergeabilityEpisode(artifact.refData);
              if (!episode) throw new Error("missing probe episode");
              ({ probeId: evidenceProbeId } = await db.transaction((tx) =>
                armMergeabilityProbe(
                  tx,
                  project,
                  artifact,
                  { ...episode, probeId: undefined },
                  "main",
                ),
              ));
              await db
                .update(artifacts)
                .set({
                  refData: {
                    ...artifact.refData,
                    mergeabilityEpisode: { ...episode, probeId: evidenceProbeId },
                  },
                })
                .where(eq(artifacts.id, artifact.id));
            }
            await db
              .update(taskEffects)
              .set({
                state: "succeeded",
                result: {
                  headSha: f.submittedHeadSha,
                  baseSha: "a".repeat(40),
                  mergeable: false,
                  ...(evidence === "adopted_git" ? { adoptedParentEffectId: parentEffectId } : {}),
                  ...(evidence === "wrong_parent_git" ? { adoptedParentEffectId: ulid() } : {}),
                },
              })
              .where(eq(taskEffects.id, evidenceProbeId));
            if (evidence === "wrong_parent_git" || evidence === "unbound_git") {
              await expect(
                acceptAndMergeResult(db, memberMergeInput(f, "stuck-merge")),
              ).rejects.toThrow("provider_merge_unresolved");
              expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
                state: "pending",
              });
              expect(await mergeDecisions(db, f.seeded.taskId, "stuck-merge")).toHaveLength(1);
              expect(
                await db.select().from(events).where(eq(events.eventType, "WebhookMergeConflict")),
              ).toHaveLength(0);
              expect(mergePullRequest).toHaveBeenCalledTimes(1);
              return;
            }
          }
          if (newer !== null) {
            const currentPr = async () =>
              (
                await db
                  .select()
                  .from(artifacts)
                  .where(and(eq(artifacts.taskId, f.seeded.taskId), eq(artifacts.type, "pr")))
              )[0];
            const before = mergeabilityEpisode((await currentPr())?.refData ?? {});
            getPullRequestStatus.mockResolvedValue({
              ...statusFor(f, "open"),
              state: newer === "closed" ? "closed" : "open",
              mergeable: newer === "closed" ? false : true,
              mergeabilityState: "settled",
            });
            await expect(
              acceptAndMergeResult(db, memberMergeInput(f, "stuck-merge")),
            ).rejects.toThrow("provider_merge_unresolved");
            const after = mergeabilityEpisode((await currentPr())?.refData ?? {});
            expect(after?.generation).not.toBe(before?.generation);
            expect(after?.observation).not.toBe(before?.observation);
            expect(after?.checkingObserved).toBe(false);
            expect(after?.probeId).toBeUndefined();
            expect(after?.probedAt).toBe(before?.probedAt);
            getPullRequestStatus.mockResolvedValue({
              ...statusFor(f, "open"),
              mergeable: false,
              mergeabilityState: "settled",
            });
            if (after?.probedAt) await endProbeLimit(db, f.seeded.taskId, "interval");
            await expect(
              acceptAndMergeResult(db, memberMergeInput(f, "stuck-merge")),
            ).rejects.toThrow("provider_merge_unresolved");
            const retry = mergeabilityEpisode((await currentPr())?.refData ?? {});
            expect(retry?.probeId).toBeTypeOf("string");
            expect(retry?.probeId).not.toBe(before?.probeId);
            expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
              state: "pending",
              providerMutationState: "ambiguous",
            });
            expect(mergePullRequest).toHaveBeenCalledTimes(1);
            expect(await mergeDecisions(db, f.seeded.taskId, "stuck-merge")).toEqual([
              expect.objectContaining({ decision: "merge_requested" }),
            ]);
            expect(
              await db
                .select()
                .from(events)
                .where(
                  and(
                    eq(events.taskId, f.seeded.taskId),
                    eq(events.eventType, "WebhookMergeConflict"),
                  ),
                ),
            ).toHaveLength(0);
            expect(
              (await loadTaskResultViews(db, f.seeded.taskId)).currentResult?.attempts.at(-1)
                ?.state,
            ).toBe("submitted");
            return;
          }
          const message = "GitHub refused the merge: the pull request has conflicts with `main`";
          await expect(
            acceptAndMergeResult(db, memberMergeInput(f, "stuck-merge")),
          ).rejects.toThrow(message);
          expect(mergePullRequest).toHaveBeenCalledTimes(1);
          expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
            state: "rejected",
            lastErrorCode: "provider_merge_rejected",
            lastErrorMessage: message,
          });
          expect(await mergeEffects(db, f.seeded.taskId)).toEqual([
            expect.objectContaining({ state: "dead" }),
          ]);
          expect(
            (await loadTaskResultViews(db, f.seeded.taskId)).currentResult?.mergeIssue,
          ).toEqual({
            commandId: "stuck-merge",
            kind: "rejected",
            message,
          });
          const replay = await admitMemberMerge(db, memberMergeInput(f, "stuck-merge"));
          expect(replay.commandOutcome).toMatchObject({ replayed: true });
          if (evidence === "adopted_git") {
            expect(
              await db.select().from(events).where(eq(events.eventType, "WebhookMergeConflict")),
            ).toHaveLength(1);
            expect(
              await db
                .select()
                .from(taskEffects)
                .where(
                  and(
                    eq(taskEffects.taskId, f.seeded.taskId),
                    eq(taskEffects.effectKind, "webhook_merge_conflict_notice"),
                  ),
                ),
            ).toHaveLength(1);
          }
          expect(await mergeDecisions(db, f.seeded.taskId, "stuck-merge")).toEqual([
            {
              type: "UserResultDecision",
              userId: f.seeded.userId,
              commandId: "stuck-merge",
              resultId: f.attempt.resultId,
              attemptId: f.attempt.attemptId,
              decision: "merge_requested",
            },
            {
              type: "UserResultDecision",
              userId: f.seeded.userId,
              commandId: "stuck-merge",
              resultId: f.attempt.resultId,
              attemptId: f.attempt.attemptId,
              decision: "merge_failed",
              reason: message,
            },
          ]);
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    async function insertPublishedPr(
      db: AppDb,
      f: Awaited<ReturnType<typeof seedPublishedResult>>,
    ) {
      await db
        .update(projects)
        .set({ nudgeOnMergeConflict: true })
        .where(eq(projects.id, f.seeded.projectId));
      await db.insert(artifacts).values({
        ...(await allocateProjectArtifactSerial(db, f.seeded.taskId)),
        id: ulid(),
        taskId: f.seeded.taskId,
        agentId: f.seeded.coordinator.id,
        type: "pr",
        title: "Published PR",
        prNumber: f.prNumber,
        prUrl: `https://github.com/o/r/pull/${String(f.prNumber)}`,
        refData: withMergeabilityHead(
          {},
          {
            repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
            headSha: f.submittedHeadSha,
            headBranch: f.branch,
            providerId: f.providerPullRequestId,
          },
          "main",
        ),
      });
    }

    async function publishedPr(db: AppDb, taskId: string) {
      const [artifact] = await db
        .select()
        .from(artifacts)
        .where(and(eq(artifacts.taskId, taskId), eq(artifacts.type, "pr")));
      return must(artifact, "missing PR");
    }

    /** End the interval by moving its start, or as a push to the target branch does. */
    async function endProbeLimit(db: AppDb, taskId: string, by: "interval" | "target push") {
      const { id, refData } = await publishedPr(db, taskId);
      const episode = must(mergeabilityEpisode(refData), "missing episode");
      const probedAt = new Date(
        Date.parse(must(episode.probedAt, "missing probe time")) - MERGEABILITY_PROBE_INTERVAL_MS,
      ).toISOString();
      await db
        .update(artifacts)
        .set({
          refData:
            by === "interval"
              ? { ...refData, mergeabilityEpisode: { ...episode, probedAt } }
              : must(withoutProbeLimit(refData), "missing probe limit"),
        })
        .where(eq(artifacts.id, id));
    }

    it.each([
      {
        read: "conflict",
        reason: "GitHub refused the merge: the pull request has conflicts with `main`",
        mergeConflict: "true",
        notices: 1,
      },
      {
        read: "mergeable",
        reason: "The forge refused the merge. Resolve the reason it gave, then retry",
        mergeConflict: "false",
        notices: 0,
      },
    ] as const)(
      "a refused merge meets the first $read read of its pull request",
      async ({ read, reason, mergeConflict, notices }) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const f = await seedPublishedResult(db, 147);
          const { taskId } = f.seeded;
          await insertPublishedPr(db, f);
          const published = await publishedPr(db, taskId);
          // Publication stores the head without a mergeability episode.
          const refData = { ...published.refData };
          delete refData.mergeabilityEpisode;
          delete refData.merge_conflict;
          await db.update(artifacts).set({ refData }).where(eq(artifacts.id, published.id));
          const { applyMergeabilityStatus } = await import("../helpers/forge-state");
          vi.mocked(pinnedProvider).mockReturnValue({
            getPullRequestStatus: vi.fn().mockResolvedValue({
              ...statusFor(f, "open"),
              mergeable: false,
              mergeabilityState: "settled",
            }),
            // A poll records its own read while the forge answers the merge request.
            mergePullRequest: vi.fn(async () => {
              await applyMergeabilityStatus(
                db,
                { ...f.project, nudgeOnMergeConflict: true },
                await publishedPr(db, taskId),
                read,
                {
                  prNumber: f.prNumber,
                  targetBranch: "main",
                  headSha: f.submittedHeadSha,
                  evidence: "provider",
                  mergeabilityState: "settled",
                },
              );
              throw refused(405, "Pull Request is not mergeable");
            }),
          } as never);

          await expect(
            acceptAndMergeResult(db, memberMergeInput(f, "first-read-merge")),
          ).rejects.toThrow("GitHub refused the merge");
          expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({ state: "rejected" });
          expect(
            failures(await mergeDecisions(db, taskId, "first-read-merge")).map(
              (failure) => failure.reason,
            ),
          ).toEqual([reason]);
          expect((await publishedPr(db, taskId)).refData.merge_conflict).toBe(mergeConflict);
          expect(
            await db.select().from(events).where(eq(events.eventType, "WebhookMergeConflict")),
          ).toHaveLength(notices);
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    async function ambiguousMerge(db: AppDb) {
      const f = await seedPublishedResult(db, 114);
      const { taskId } = f.seeded;
      await insertPublishedPr(db, f);
      const { applyMergeabilityStatus } = await import("../helpers/forge-state");
      const getPullRequestStatus = vi.fn();
      const mergePullRequest = vi.fn().mockRejectedValue(new Error("socket hang up"));
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus,
        mergePullRequest,
      } as never);
      const answer = (mergeable: boolean) =>
        getPullRequestStatus.mockResolvedValue({
          ...statusFor(f, "open"),
          mergeable,
          mergeabilityState: "settled",
        });
      const merge = () => acceptAndMergeResult(db, memberMergeInput(f, "stuck-merge"));
      const probes = () =>
        db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, taskId),
              eq(taskEffects.effectKind, "repository_mergeability_probe"),
            ),
          )
          .orderBy(taskEffects.createdAt, taskEffects.id);
      answer(true);
      await expect(merge()).rejects.toThrow("provider_merge_unresolved");
      answer(false);
      await db
        .update(resultMemberMergeCommands)
        .set({ providerMutationAmbiguousAt: new Date(Date.now() - 11 * 60_000) })
        .where(eq(resultMemberMergeCommands.attemptId, f.attempt.attemptId));
      const [parent] = await db
        .select()
        .from(taskEffects)
        .where(
          and(eq(taskEffects.taskId, taskId), eq(taskEffects.effectKind, "result_member_merge")),
        );
      return {
        ...f,
        answer,
        merge,
        mergePullRequest,
        probes,
        pr: () => publishedPr(db, taskId),
        /** A scheduled read that repeats the forge's unconfirmed "not mergeable". */
        poll: async () =>
          applyMergeabilityStatus(
            db,
            { ...f.project, nudgeOnMergeConflict: true },
            await publishedPr(db, taskId),
            "conflict",
            {
              prNumber: f.prNumber,
              targetBranch: "main",
              headSha: f.submittedHeadSha,
              evidence: "provider",
              mergeabilityState: "settled",
            },
          ),
        /** Finish the latest probe the way its handler does while this merge is pending. */
        finishProbe: async (mergeable: boolean) => {
          const probe = must((await probes()).at(-1), "missing Git probe");
          expect(probe.state).toBe("pending");
          await db
            .update(taskEffects)
            .set({
              state: "succeeded",
              result: {
                headSha: f.submittedHeadSha,
                baseSha: "a".repeat(40),
                mergeable,
                ...(probe.originKey.endsWith(":notice")
                  ? { adoptedParentEffectId: must(parent, "missing merge effect").id }
                  : {}),
              },
            })
            .where(eq(taskEffects.id, probe.id));
        },
        endProbeLimit: (by: "interval" | "target push") => endProbeLimit(db, taskId, by),
      };
    }

    it.each([
      { mergeable: true, evidence: "recent" },
      { mergeable: false, evidence: "recent" },
      { mergeable: false, evidence: "interval" },
      { mergeable: false, evidence: "target push" },
    ] as const)(
      "an ambiguous merge asks Git once per interval (mergeable=$mergeable, evidence=$evidence)",
      async ({ mergeable, evidence }) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const f = await ambiguousMerge(db);
          await expect(f.merge()).rejects.toThrow("provider_merge_unresolved");
          expect(await f.probes()).toHaveLength(1);
          await f.finishProbe(mergeable);
          expect(await f.poll()).toBe("skipped");
          if (evidence !== "recent") await f.endProbeLimit(evidence);

          if (!mergeable && evidence === "recent") {
            await expect(f.merge()).rejects.toThrow("has conflicts with `main`");
            expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
              state: "rejected",
            });
            expect((await f.pr()).refData.merge_conflict).toBe("true");
            expect(await f.probes()).toHaveLength(1);
          } else if (!mergeable) {
            await expect(f.merge()).rejects.toThrow("provider_merge_unresolved");
            expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
              state: "pending",
            });
            expect(await f.probes()).toHaveLength(2);
          } else {
            for (let read = 0; read < 3; read += 1) {
              await expect(f.merge()).rejects.toThrow("provider_merge_unresolved");
              expect(await f.poll()).toBe("skipped");
            }
            expect((await f.pr()).refData.merge_conflict).toBe("false");
            expect(await f.probes()).toHaveLength(1);
            await f.endProbeLimit("interval");
            await expect(f.merge()).rejects.toThrow("provider_merge_unresolved");
            expect(await f.probes()).toHaveLength(2);
          }
          expect(f.mergePullRequest).toHaveBeenCalledTimes(1);
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    it.each(["interval", "target push"] as const)(
      "a scheduled read after the %s never revives the verdict an ambiguous merge has not used",
      async (by) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const f = await ambiguousMerge(db);
          expect(await f.poll()).toBe("applied");
          await f.finishProbe(false);
          await f.endProbeLimit(by);

          expect(await f.poll()).toBe("applied");
          expect((await f.probes()).map((probe) => probe.state)).toEqual(["succeeded", "pending"]);
          await expect(f.merge()).rejects.toThrow("provider_merge_unresolved");
          expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({ state: "pending" });

          await f.finishProbe(true);
          await expect(f.merge()).rejects.toThrow("provider_merge_unresolved");
          expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({ state: "pending" });
          expect((await f.pr()).refData.merge_conflict).toBe("false");
          expect(await f.probes()).toHaveLength(2);
          expect(f.mergePullRequest).toHaveBeenCalledTimes(1);
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    it("a clean member read keeps the probe limit for the same head and target", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await ambiguousMerge(db);
        expect(await f.poll()).toBe("applied");
        f.answer(true);
        await expect(f.merge()).rejects.toThrow("provider_merge_unresolved");
        expect((await f.pr()).refData.merge_conflict).toBe("false");

        expect(await f.poll()).toBe("skipped");
        expect(await f.probes()).toHaveLength(1);
        await f.endProbeLimit("interval");
        expect(await f.poll()).toBe("applied");
        expect(await f.probes()).toHaveLength(2);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    function raced() {
      return new GitProviderMergeRacedError(
        "base branch moved during merge",
        405,
        null,
        "unknown",
        {
          wireProvider: "github",
          wireDetail: {
            providerClass: "merge_raced",
            httpStatus: 405,
            message: "Base branch was modified. Review and try the merge again.",
          },
        },
      );
    }

    function failures(decisions: Awaited<ReturnType<typeof mergeDecisions>>) {
      return decisions.filter((decision) => decision.decision === "merge_failed");
    }

    it("sends a merge the forge refused because its base moved again and accepts the Result", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedPublishedResult(db, 141);
        const mergePullRequest = vi
          .fn()
          .mockRejectedValueOnce(raced())
          .mockResolvedValueOnce(statusFor(f, "merged"));
        vi.mocked(pinnedProvider).mockReturnValue({
          getPullRequestStatus: vi.fn().mockResolvedValue(statusFor(f, "open")),
          mergePullRequest,
        } as never);
        const admitted = await db.transaction((tx) =>
          acceptAndMergeResultInTransaction(tx, memberMergeInput(f, "raced-merge")),
        );
        assertReservedMemberMerge(admitted);
        const effectIds = [admitted.effectId ?? ""];
        const now = new Date();
        await runEffectSweep(db, { effectIds, now });
        expect(mergePullRequest).toHaveBeenLastCalledWith(
          expect.objectContaining({ expectedBaseBranch: "main" }),
        );
        expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
          state: "pending",
          providerMutationState: "not_started",
          claimToken: null,
          lastErrorCode: "provider_merge_raced",
          mergeRaceRetries: 1,
        });
        const [effect] = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, effectIds[0] ?? ""));
        expect(effect?.state).toBe("pending");
        expect(effect?.retryNotBefore?.getTime()).toBeGreaterThan(now.getTime());
        expect(await db.select().from(externalFailureCauses)).toEqual([]);

        await runEffectSweep(db, { effectIds, now: await effectRetryClock(db, { effectIds }) });
        expect(mergePullRequest).toHaveBeenCalledTimes(2);
        expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({ state: "committed" });
        expect(failures(await mergeDecisions(db, f.seeded.taskId, "raced-merge"))).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it.each([
      {
        // A stale non-mergeable read is no conflict evidence against a race.
        provider: "github" as const,
        error: raced(),
        mergeable: false,
        reason:
          "The forge refused the merge. Resolve the reason it gave, then retry. GitHub said (HTTP 405): Base branch was modified. Review and try the merge again.",
      },
      {
        provider: "gitlab" as const,
        error: new GitProviderMergeRacedError(
          "target branch moved during merge",
          422,
          null,
          "provider_validation",
          {
            wireProvider: "gitlab",
            wireDetail: {
              providerClass: "merge_raced",
              httpStatus: 422,
              message: "Branch cannot be merged",
            },
          },
        ),
        mergeable: true,
        reason:
          "The forge refused the merge. Resolve the reason it gave, then retry. GitLab said (HTTP 422): Branch cannot be merged",
      },
    ])(
      "lets a $provider race refusal stand once the resends are spent",
      async ({ provider, error, mergeable, reason }) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const f = await seedPublishedResult(db, 142, undefined, provider);
          const mergePullRequest = vi.fn().mockRejectedValue(error);
          vi.mocked(pinnedProvider).mockReturnValue({
            getPullRequestStatus: vi.fn().mockResolvedValue({ ...statusFor(f, "open"), mergeable }),
            mergePullRequest,
          } as never);
          const admitted = await db.transaction((tx) =>
            acceptAndMergeResultInTransaction(tx, memberMergeInput(f, "raced-out")),
          );
          assertReservedMemberMerge(admitted);
          const effectIds = [admitted.effectId ?? ""];
          await runEffectSweep(db, { effectIds, now: new Date() });
          for (let resend = 1; resend <= MERGE_RACE_RETRY_LIMIT; resend++) {
            expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
              state: "pending",
              mergeRaceRetries: resend,
            });
            await runEffectSweep(db, { effectIds, now: await effectRetryClock(db, { effectIds }) });
          }
          expect(mergePullRequest).toHaveBeenCalledTimes(MERGE_RACE_RETRY_LIMIT + 1);
          expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
            state: "rejected",
            lastErrorCode: "provider_merge_rejected",
            lastErrorMessage: reason,
            mergeRaceRetries: MERGE_RACE_RETRY_LIMIT,
          });
          expect(failures(await mergeDecisions(db, f.seeded.taskId, "raced-out"))).toMatchObject([
            { reason },
          ]);
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    it("sends a merge again after the runtime certified its pre-merge read failed unsent", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedPublishedResult(db, 143);
        const mergePullRequest = vi
          .fn()
          .mockRejectedValueOnce(
            new GitProviderError("request timed out", 408, "deadline", { mutationUnsent: true }),
          )
          .mockResolvedValueOnce(statusFor(f, "merged"));
        vi.mocked(pinnedProvider).mockReturnValue({
          getPullRequestStatus: vi.fn().mockResolvedValue(statusFor(f, "open")),
          mergePullRequest,
        } as never);
        const admitted = await db.transaction((tx) =>
          acceptAndMergeResultInTransaction(tx, memberMergeInput(f, "preflight-merge")),
        );
        assertReservedMemberMerge(admitted);
        const effectIds = [admitted.effectId ?? ""];
        await runEffectSweep(db, { effectIds, now: new Date() });
        expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
          state: "pending",
          providerMutationState: "not_started",
          providerMutationAmbiguousAt: null,
          claimToken: null,
          lastErrorCode: "provider_preflight_failed",
          mergeRaceRetries: 0,
        });
        await runEffectSweep(db, { effectIds, now: await effectRetryClock(db, { effectIds }) });
        expect(mergePullRequest).toHaveBeenCalledTimes(2);
        expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({ state: "committed" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it.each([
      { name: "the pre-merge read of a race resend", runtimeRefuses: false },
      { name: "the runtime's read, past the race resends", runtimeRefuses: true },
    ])(
      "abandons a merge whose pull request no longer targets the frozen base: $name",
      async ({ runtimeRefuses }) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const f = await seedPublishedResult(db, runtimeRefuses ? 145 : 144);
          const mergePullRequest = vi
            .fn()
            .mockRejectedValue(
              runtimeRefuses
                ? new GitProviderMergeTargetChangedError(
                    "pull request no longer targets the authorized base branch",
                  )
                : raced(),
            );
          // The pull request is retargeted while its raced merge waits to be resent.
          const getPullRequestStatus = vi.fn(() =>
            Promise.resolve({
              ...statusFor(f, "open"),
              targetBranch: mergePullRequest.mock.calls.length ? "release" : "main",
            }),
          );
          if (runtimeRefuses) getPullRequestStatus.mockResolvedValue(statusFor(f, "open"));
          vi.mocked(pinnedProvider).mockReturnValue({
            getPullRequestStatus,
            mergePullRequest,
          } as never);
          const admitted = await db.transaction((tx) =>
            acceptAndMergeResultInTransaction(tx, memberMergeInput(f, "retargeted-merge")),
          );
          assertReservedMemberMerge(admitted);
          const effectIds = [admitted.effectId ?? ""];
          if (runtimeRefuses) {
            await db
              .update(resultMemberMergeCommands)
              .set({ mergeRaceRetries: MERGE_RACE_RETRY_LIMIT })
              .where(eq(resultMemberMergeCommands.id, admitted.command.id));
          } else {
            await runEffectSweep(db, { effectIds, now: new Date() });
            expect(await memberCommand(db, f.attempt.attemptId)).toMatchObject({
              state: "pending",
              mergeRaceRetries: 1,
            });
          }
          await runEffectSweep(db, {
            effectIds,
            now: runtimeRefuses ? new Date() : await effectRetryClock(db, { effectIds }),
          });
          expect(mergePullRequest).toHaveBeenCalledTimes(1);
          const command = must(
            await memberCommand(db, f.attempt.attemptId),
            "merge command missing",
          );
          const reason = `PR #${String(command.prNumber)} no longer targets main; point it back at main and retry`;
          expect(command).toMatchObject({
            state: "abandoned",
            providerMutationState: "not_started",
            providerMutationDispatchedAt: null,
            claimToken: null,
            lastErrorCode: "base_branch_changed",
            lastErrorMessage: reason,
          });
          expect(
            failures(await mergeDecisions(db, f.seeded.taskId, "retargeted-merge")),
          ).toMatchObject([{ reason }]);
          expect(
            (await loadTaskResultViews(db, f.seeded.taskId)).currentResult?.mergeIssue,
          ).toEqual({ commandId: "retargeted-merge", kind: "rejected", message: reason });
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );
  });
});

describe("a provider merge settles the open Result of the cycle it closes", () => {
  type Published = Awaited<ReturnType<typeof seedPublishedResult>>;

  /** Stand the closed task's coordinator down so a follow-up reopen can respawn it. */
  async function readyForFollowup(db: AppDb, f: Published) {
    const [coordinator] = await db
      .select()
      .from(agents)
      .where(eq(agents.id, f.seeded.coordinator.id));
    const runtimeId = coordinator?.runtimeId;
    if (!runtimeId) return;
    const removal = await removalPending(db, runtimeId, f.seeded.coordinator.id);
    if (removal) await settleAgentDataRemoval(db, removal, { done: true });
    await db
      .update(taskEffects)
      .set({ state: "succeeded", leaseToken: null, leaseExpiresAt: null })
      .where(
        and(eq(taskEffects.taskId, f.seeded.taskId), eq(taskEffects.effectKind, "runtime_stop")),
      );
    await db
      .update(agents)
      .set({ state: "unknown", runtimeId: null, pid: null, worktreePath: "" })
      .where(eq(agents.id, f.seeded.coordinator.id));
    await db.update(tasks).set({ runtimeId: null }).where(eq(tasks.id, f.seeded.taskId));
    await db
      .update(runtimes)
      .set({
        status: "connected",
        availableAdapters: [
          { id: "claude", name: "Claude", models: [{ id: "opus" }, { id: "sonnet" }] as const },
        ],
      })
      .where(eq(runtimes.id, runtimeId));
    await connectTestRuntime(db, runtimeId);
    vi.mocked(sendRuntimeCommand).mockResolvedValue({
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "commandAck",
      commandId: "followup-spawn",
      accepted: true,
    });
  }

  async function followupReopen(db: AppDb, f: Published) {
    await readyForFollowup(db, f);
    const [coordinator] = await db
      .select()
      .from(agents)
      .where(eq(agents.id, f.seeded.coordinator.id));
    if (!coordinator) throw new Error("coordinator missing");
    return reopenCompletedTaskForAgent(db, f.seeded.taskId, coordinator, {
      userId: f.seeded.userId,
      source: "user",
    });
  }

  /** `submit_result` on the follow-up cycle, from a fresh commit on its branch. */
  async function submitFollowupResult(db: AppDb, f: Published) {
    const [coordinator] = await db
      .select()
      .from(agents)
      .where(eq(agents.id, f.seeded.coordinator.id));
    if (!coordinator) throw new Error("coordinator missing");
    const headSha = "ab".repeat(20);
    await db.insert(artifacts).values({
      ...(await allocateProjectArtifactSerial(db, f.seeded.taskId)),
      id: ulid(),
      taskId: f.seeded.taskId,
      agentId: coordinator.id,
      type: "commit",
      title: "Follow-up head",
      refData: { sha: headSha, branch: coordinator.branchName, message: "Follow-up head" },
    });
    return commitResultSubmission(db, {
      taskId: f.seeded.taskId,
      projectId: f.seeded.projectId,
      coordinatorAgentId: coordinator.id,
      executionGeneration: coordinator.executionGeneration,
      expectedCycle: 2,
      request: {
        commandId: `submit-followup-${f.publicationId}`,
        summary: "Follow-up Result",
        include: [],
      },
      repository: {
        kind: "repository_snapshot",
        branch: coordinator.branchName,
        headSha,
        provider: "github",
        prNumber: null,
        prUrl: null,
        mergeCommitSha: null,
        providerReceipt: { state: "open" },
      },
    });
  }

  async function resultAndAttempt(db: AppDb, f: Published) {
    const [result] = await db
      .select({ state: taskResults.state, acceptanceCause: taskResults.acceptanceCause })
      .from(taskResults)
      .where(eq(taskResults.id, f.attempt.resultId));
    const [attempt] = await db
      .select({ state: resultAttempts.state })
      .from(resultAttempts)
      .where(eq(resultAttempts.id, f.attempt.attemptId));
    return { result, attempt: attempt?.state };
  }

  async function seedMajorFinding(db: AppDb, f: Published) {
    const round = await seedValidationRound(db, f.seeded, {
      target: {
        targetKind: "result",
        resultId: f.attempt.resultId,
        attemptId: f.attempt.attemptId,
      },
      status: "settled",
      passes: [
        {
          kind: "result",
          status: "completed",
          validatorAgentId: f.seeded.coordinator.id,
          requestedRoleId: f.seeded.workerRoleId,
          requestedRoleSlug: "worker",
          purpose: "fresh",
          isReverification: false,
          requesterKind: "system",
        },
      ],
    });
    const validationId = round.passes[0]?.id;
    if (!validationId) throw new Error("validation pass missing");
    return seedValidationFinding(db, f.seeded, {
      validationId,
      attemptId: f.attempt.attemptId,
      severity: "MAJOR",
    });
  }

  async function mergeBlockedCards(db: AppDb, taskId: string) {
    return (await db.select().from(userNotifications)).filter(
      (row) => row.taskId === taskId && row.subjectRef.startsWith("merge-blocked:"),
    );
  }

  it("cancels a changes-requested Result at merge and admits the follow-up submission", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, 130);
      await requestResultChangesAs(db, {
        taskId: f.seeded.taskId,
        resultId: f.attempt.resultId,
        attemptId: f.attempt.attemptId,
        actor: { kind: "system", ingress: "git_webhook" },
        feedback: "CI failed on the reviewed head.",
        commandId: "ci-failure-130",
      });
      await applyProviderPrTerminal(f.project, terminal(f, "merged"));

      expect(await resultAndAttempt(db, f)).toEqual({
        result: { state: "cancelled", acceptanceCause: null },
        attempt: "changes_requested",
      });
      const [receipt] = await db
        .select({ resolution: providerEventReceipts.resolution })
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.taskId, f.seeded.taskId));
      expect(receipt?.resolution).toBe("matched");

      await expect(followupReopen(db, f)).resolves.toMatchObject({ reopened: true });
      const followup = await submitFollowupResult(db, f);
      const [owner] = await db
        .select({ cycle: taskResults.cycle, state: taskResults.state })
        .from(taskResults)
        .where(eq(taskResults.id, followup.resultId));
      expect(owner).toEqual({ cycle: 2, state: "open" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("cancels the Result an unmatched merge closes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, 131);
      await db
        .update(resultAttemptPublications)
        .set({ createdAt: new Date("2026-09-06T07:00:00.000Z") })
        .where(eq(resultAttemptPublications.id, f.publicationId));
      await applyProviderPrTerminal(f.project, terminal(f, "merged"));

      const [receipt] = await db
        .select({ resolution: providerEventReceipts.resolution })
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.taskId, f.seeded.taskId));
      expect(receipt?.resolution).toBe("unmatched");
      expect(await resultAndAttempt(db, f)).toEqual({
        result: { state: "cancelled", acceptanceCause: null },
        attempt: "cancelled",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("cancels a finding-held Result on a provider-side merge without a decision card", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, 132);
      await seedMajorFinding(db, f);
      await applyProviderPrTerminal(f.project, terminal(f, "merged"));

      expect(await resultAndAttempt(db, f)).toEqual({
        result: { state: "cancelled", acceptanceCause: null },
        attempt: "cancelled",
      });
      expect(await mergeBlockedCards(db, f.seeded.taskId)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("cancels a Result whose same-head resubmission never reached the provider", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const first = await seedPublishedResult(db, 134);
      const current = await addUnpublishedCurrentAttempt(db, first, {
        submittedHeadSha: first.submittedHeadSha,
        stage: "intent",
      });
      await applyProviderPrTerminal(first.project, terminal(first, "merged"));

      expect(await resultAndAttempt(db, current)).toEqual({
        result: { state: "cancelled", acceptanceCause: null },
        attempt: "cancelled",
      });
      const [receipt] = await db
        .select({ id: providerEventReceipts.id })
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.taskId, first.seeded.taskId));
      if (!receipt) throw new Error("source receipt missing");
      await expect(runProviderMergeBindingRepair(db, receipt.id)).resolves.toMatchObject({
        next: null,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("holds a finding-held Result for an open member merge command until a follow-up reopen", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPublishedResult(db, 133);
      await seedMajorFinding(db, f);
      await seedMemberMergeHold(db, f);
      // The lone publication binds a merge of another head: the command's own
      // merge is not proven, so the finding guard holds acceptance.
      mockAncestryFor(f.submittedHeadSha, "d".repeat(40));
      await applyProviderPrTerminal(f.project, terminal(f, "merged", "d".repeat(40)));
      await finishLineage(db, f.seeded.taskId);

      expect(await resultAndAttempt(db, f)).toEqual({
        result: { state: "open", acceptanceCause: null },
        attempt: "submitted",
      });
      expect(await mergeBlockedCards(db, f.seeded.taskId)).toHaveLength(1);

      await expect(followupReopen(db, f)).resolves.toMatchObject({ reopened: true });
      expect(await resultAndAttempt(db, f)).toEqual({
        result: { state: "cancelled", acceptanceCause: null },
        attempt: "cancelled",
      });
      expect((await mergeBlockedCards(db, f.seeded.taskId)).map((row) => row.state)).toEqual([
        "resolved",
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    { condition: "matching pin", reason: null },
    { condition: "mismatched checkout URL", reason: "checkout URL does not match" },
    { condition: "missing pin", reason: "no recorded repository" },
    { condition: "retired pin", reason: "recorded repository is not attached" },
    { condition: "conflicted pin", reason: "recorded repository identity cannot be verified" },
    { condition: "invalidated", reason: "checkout is unavailable or invalidated" },
  ])(
    "repairs only a verified repository after merge: $condition",
    async ({ condition, reason }) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { f, effect, mergePullRequest } = await seedRecordedPostmergeRepair(db);
        const executionRepo = {
          kind: "git",
          projectId: f.seeded.projectId,
          repoUrl:
            condition === "mismatched checkout URL"
              ? "https://github.com/o/elsewhere"
              : FIXTURE_GIT_ROUTE.repoUrl,
          gitProvider: "github",
          defaultBranch: "main",
          readOnly: false,
        } as const;
        await db
          .update(agents)
          .set({
            executionRepo,
            ...(condition === "invalidated" ? { errorType: "execution_repo_invalidated" } : {}),
          })
          .where(eq(agents.id, f.seeded.coordinator.id));
        if (condition === "missing pin")
          await db.update(tasks).set({ remoteId: null }).where(eq(tasks.id, f.seeded.taskId));
        if (condition === "retired pin" || condition === "conflicted pin") {
          const remote = must(
            await defaultProjectRemote(db, f.seeded),
            "Missing recorded repository",
          );
          if (condition === "conflicted pin") {
            await db
              .update(projectGitRemotes)
              .set({
                repositoryConflictRevision: crypto.randomUUID(),
              })
              .where(eq(projectGitRemotes.id, remote.id));
          } else {
            await db.transaction(async (tx) => {
              await retireProjectRemote(tx, remote, "retiring");
              await retireProjectRemote(tx, remote, "retired");
            });
          }
        }
        await db
          .update(taskEffects)
          .set({
            state: "pending",
            leaseToken: null,
            leaseExpiresAt: null,
          })
          .where(eq(taskEffects.id, effect.id));
        const [leased] = await claimEffects(db, { effectIds: [effect.id], limit: 1 });
        if (!leased) throw new Error("Repair lease missing");
        await expect(handleResultDocumentApplyEffect(db, leased)).resolves.toEqual({
          outcome: reason === null ? "settled" : "retry_scheduled",
        });
        const [agent] = await db
          .select()
          .from(agents)
          .where(eq(agents.id, f.seeded.coordinator.id));
        const [state] = await db
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, f.seeded.taskId));
        const [application] = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, effect.id));
        if (!application) throw new Error("Repair effect missing");
        if (reason === null) {
          expect(state).toMatchObject({ phase: "execute", cycle: 2 });
          expect(application.state).toBe("succeeded");
          expect(agent?.executionRepo).toEqual({
            ...executionRepo,
            effectiveRepoUrl: FIXTURE_GIT_ROUTE.repoUrl,
            verifiedOwner: { ...FIXTURE_GIT_ROUTE.verifiedOwner, repositoryId: "7" },
          });
        } else {
          expect(state).toMatchObject({ phase: "closed", cycle: 1 });
          expect(agent?.executionRepo).toEqual(executionRepo);
          expect(application).toMatchObject({
            state: "pending",
            leaseToken: null,
            retryGaveUpAt: null,
          });
          expect(application.lastError).toContain(reason);
          expect(application.lastError).toContain("Start a new task");
          expect(application.availableAt.getTime() - application.updatedAt.getTime()).toBe(
            86_400_000,
          );
          await expect(claimEffects(db, { effectIds: [effect.id], limit: 1 })).resolves.toEqual([]);
        }
        expect(mergePullRequest).toHaveBeenCalledOnce();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("records the removal failure for document repair, then repairs as soon as removal is confirmed", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { f, effect, mergePullRequest } = await seedRecordedPostmergeRepair(
        db,
        "Checkout is locked by the filesystem",
      );
      const [leased] = await claimEffects(db, {
        kinds: ["result_document_apply"],
        effectIds: [effect.id],
        limit: 1,
      });
      if (!leased) throw new Error("confirmed removal did not wake the repair");
      await expect(handleResultDocumentApplyEffect(db, leased)).resolves.toEqual({
        outcome: "settled",
      });
      expect(
        await db.select().from(taskStates).where(eq(taskStates.taskId, f.seeded.taskId)),
      ).toMatchObject([{ phase: "execute", cycle: 2 }]);
      expect(mergePullRequest).toHaveBeenCalledOnce();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("compensates a leased post-merge repair whose Result a follow-up reopen cancelled", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { f, effect } = await seedRecordedPostmergeRepair(db);
      await db
        .update(taskEffects)
        .set({ state: "pending", leaseToken: null, leaseExpiresAt: null })
        .where(eq(taskEffects.id, effect.id));
      const [leased] = await claimEffects(db, { kinds: ["result_document_apply"], limit: 1 });
      if (!leased) throw new Error("repair effect claim missing");

      await expect(followupReopen(db, f)).resolves.toMatchObject({ reopened: true });
      expect(await resultAndAttempt(db, f)).toEqual({
        result: { state: "cancelled", acceptanceCause: null },
        attempt: "cancelled",
      });

      await expect(handleResultDocumentApplyEffect(db, leased)).resolves.toEqual({
        outcome: "compensated",
        error: "Result was cancelled before its documents applied",
      });
      expect(
        (await db.select().from(events)).filter((event) => event.eventType === "TaskReopened"),
      ).toHaveLength(1);
      expect(
        await db
          .select({ phase: taskStates.phase, cycle: taskStates.cycle })
          .from(taskStates)
          .where(eq(taskStates.taskId, f.seeded.taskId)),
      ).toEqual([{ phase: "execute", cycle: 2 }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("goal document publication after matched merge", () => {
  it("reopens an invalidated goal Result with pending heads, repairs an explicit document conflict in-cycle, and publishes without another repository publication", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      let source: Awaited<ReturnType<typeof createNativeUpdateProposalSource>> | undefined;
      const fixture = await seedPublishedResult(db, 823, async (seeded) => {
        source = await createNativeUpdateProposalSource(db, seeded);
        await updateTaskPolicy(db, seeded.taskId, { kind: "goal" });
        const goal = await resolveDocumentGoalContext(db, seeded.taskId);
        if (!goal) throw new Error("goal missing");
        const proposalId = source.proposal.id;
        await db.transaction((tx) =>
          stageProposalsAtGoalInTransaction(tx, {
            goal,
            proposalIds: [proposalId],
          }),
        );
        const state = await resolveTaskState(db, seeded.taskId);
        if (!state) throw new Error("goal state missing");
        await mcpSetTaskProgress(
          db,
          buildMcpSession(seeded, "coordinator", {
            isGoalie: true,
            scopeTaskId: seeded.taskId,
            scopeProjectId: seeded.projectId,
          }),
          {
            pct: 100,
            note: "Goal ready",
            expected_cycle: state.cycle,
            expected_revision: state.revision,
          },
          { commandId: "stale-goal-ready" },
        );
        return [];
      });
      if (!source) throw new Error("goal source missing");
      const f = { ...fixture, source };
      await db.transaction((tx) =>
        cancelOpenResultInTransaction(tx, {
          taskId: f.seeded.taskId,
          expectedCycle: 1,
        }),
      );
      await db
        .update(resultAttempts)
        .set({ state: "invalidated" })
        .where(eq(resultAttempts.id, f.attempt.attemptId));
      const [head] = await db.select().from(goalDocumentHeads);
      await applyProviderPrTerminal(f.project, terminal(f, "merged"));
      const [record] = await db
        .select()
        .from(events)
        .where(eq(events.eventType, "ResultDocumentRepairOpened"));
      expect(record?.payload).toMatchObject({
        goalDocumentResubmission: true,
        confirmedProposalIds: [],
        unresolvedProposalIds: [],
      });
      expect((await db.select().from(goalDocumentHeads))[0]).toEqual(head);
      expect(
        (await db.select().from(documents).where(eq(documents.id, source.base.id)))[0],
      ).toMatchObject({ currentRevisionId: source.proposal.baseRevisionId });
      const [closedGoalie] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, f.seeded.coordinator.id));
      if (!closedGoalie?.runtimeId) throw new Error("goal runtime missing");
      const removal = await removalPending(db, closedGoalie.runtimeId, closedGoalie.id);
      if (removal) await settleAgentDataRemoval(db, removal, { done: true });
      await db
        .update(taskEffects)
        .set({ state: "succeeded", leaseToken: null, leaseExpiresAt: null })
        .where(
          and(eq(taskEffects.taskId, f.seeded.taskId), eq(taskEffects.effectKind, "runtime_stop")),
        );
      await db
        .update(agents)
        .set({ state: "unknown", runtimeId: null, pid: null, worktreePath: "" })
        .where(eq(agents.id, closedGoalie.id));
      await db.update(tasks).set({ runtimeId: null }).where(eq(tasks.id, f.seeded.taskId));
      await connectTestRuntime(db, closedGoalie.runtimeId);
      vi.mocked(sendRuntimeCommand).mockResolvedValue({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: "goal-stale-owner-repair-spawn",
        accepted: true,
      });
      const [effect] = await claimEffects(db, { kinds: ["result_document_apply"], limit: 1 });
      if (!effect) throw new Error("repair owner missing");
      await expect(handleResultDocumentApplyEffect(db, effect)).resolves.toEqual({
        outcome: "settled",
      });
      expect(
        (await db.select().from(taskStates).where(eq(taskStates.taskId, f.seeded.taskId)))[0],
      ).toMatchObject({ phase: "execute", cycle: 2 });
      expect((await db.select().from(goalDocumentHeads))[0]).toEqual(head);
      expect(
        (
          await db.select().from(resultAttempts).where(eq(resultAttempts.id, f.attempt.attemptId))
        )[0],
      ).toMatchObject({ state: "invalidated" });
      expect(
        (await db.select().from(taskResults).where(eq(taskResults.id, f.attempt.resultId)))[0],
      ).toMatchObject({ state: "cancelled" });
      const repair = await loadPostmergeResultDocumentRepairForCurrentCycle(db, {
        taskId: f.seeded.taskId,
        expectedCycle: 2,
      });
      if (!repair) throw new Error("verified merge context missing");
      await db
        .update(agents)
        .set({ state: "working" })
        .where(eq(agents.id, f.seeded.coordinator.id));
      const human = { projectId: f.seeded.projectId, userId: f.seeded.userId };
      const notes = await createDocumentAsHuman(db, human, {
        placement: "task",
        taskId: f.seeded.taskId,
        title: "Goal notes",
        kind: "general",
        body: "Goal notes, first revision.",
        rationale: "Seed a live goal document.",
      });
      const notesRef = parseDocumentTaskRefSource(notes.resultRef);
      if (notesRef?.kind !== "documentRevision") throw new Error("notes ref missing");
      // The goalie submits an explicit update beside the implicit pending head.
      const submitReady = async (commandKey: string, ref: string) => {
        const [goalie] = await db
          .select()
          .from(agents)
          .where(eq(agents.id, f.seeded.coordinator.id));
        if (!goalie) throw new Error("goalie missing");
        const state = await resolveTaskState(db, f.seeded.taskId);
        if (!state) throw new Error("reopened goal missing");
        const session = buildMcpSession(f.seeded, "coordinator", {
          agent: goalie,
          isGoalie: true,
          scopeTaskId: f.seeded.taskId,
          scopeProjectId: f.seeded.projectId,
          taskState: { ...mcpTaskState("running"), cycle: state.cycle },
        });
        const proposed = await updateDocumentProposal(
          db,
          session,
          { ref, body: `Goal notes, ${commandKey}.`, rationale: "Revise the goal notes." },
          documentProposalMutationCommand(session, "update_document", commandKey),
        );
        await mcpSetTaskProgress(
          db,
          session,
          {
            pct: 100,
            note: "Documents ready",
            expected_cycle: state.cycle,
            expected_revision: state.revision,
          },
          { commandId: `${commandKey}-ready` },
        );
        const submitted = await commitResultSubmission(db, {
          taskId: f.seeded.taskId,
          projectId: f.seeded.projectId,
          coordinatorAgentId: goalie.id,
          executionGeneration: goalie.executionGeneration,
          expectedCycle: state.cycle,
          request: {
            commandId: `${commandKey}-submission`,
            summary: "Publish pending heads and goal notes",
            include: [proposed.result_ref],
          },
          repository: repair.repository,
        });
        const parsed = parseDocumentTaskRefSource(proposed.result_ref);
        if (parsed?.kind !== "documentProposal") throw new Error("notes proposal ref missing");
        const [proposal] = await db
          .select({ id: documentProposals.id })
          .from(documentProposals)
          .where(
            and(
              eq(documentProposals.documentId, notes.id),
              eq(documentProposals.number, parsed.proposal),
            ),
          );
        if (!proposal) throw new Error("notes proposal missing");
        await expect(
          acceptResultAttempt(db, {
            taskId: f.seeded.taskId,
            resultId: submitted.resultId,
            attemptId: submitted.attemptId,
            actor: { kind: "user", id: f.seeded.userId },
            decision: "accept",
            commandId: `${commandKey}-accept`,
          }),
        ).resolves.toMatchObject({ kind: "document_application_pending" });
        return {
          resultId: submitted.resultId,
          attemptId: submitted.attemptId,
          proposalId: proposal.id,
        };
      };
      const conflicted = await submitReady("conflicted", notes.resultRef);
      // Another author advances the explicit proposal's base before it applies.
      await saveDocumentAsHuman(db, human, {
        documentId: notes.id,
        version: notes.version,
        title: "Goal notes",
        kind: "general",
        body: "Goal notes, concurrent edit.",
        rationale: "Advance the base.",
      });
      const runApplication = async (attemptId: string) => {
        const [application] = await db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.effectKind, "result_document_apply"),
              eq(taskEffects.target, attemptId),
            ),
          );
        if (!application) throw new Error("application missing");
        await runEffectSweep(db, {
          effectIds: [application.id],
          limit: 1,
          now: await effectRetryClock(db, { kinds: ["result_document_apply"] }),
        });
        return (await db.select().from(taskEffects).where(eq(taskEffects.id, application.id)))[0]
          ?.state;
      };
      expect(await runApplication(conflicted.attemptId)).toBe("pending");
      const [documentRepair] = await db
        .select({ id: events.id, payload: events.payload })
        .from(events)
        .where(
          and(
            eq(events.eventType, "ResultDocumentRepairOpened"),
            sql`${events.payload}->>'attemptId' = ${conflicted.attemptId}`,
          ),
        );
      // The untouched implicit head stays outside the proposal repair.
      expect(documentRepair?.payload).toMatchObject({
        repairKind: "post_merge",
        confirmedProposalIds: [],
        unresolvedProposalIds: [conflicted.proposalId],
      });
      // A repair journaled with the head among its unresolved proposals
      // replays with the same obligations.
      await db
        .update(events)
        .set({
          payload: sql`jsonb_set(${events.payload}, '{unresolvedProposalIds}', ${JSON.stringify([conflicted.proposalId, source.proposal.id])}::jsonb)`,
        })
        .where(eq(events.id, documentRepair?.id ?? ""));
      expect(await runApplication(conflicted.attemptId)).toBe("succeeded");
      expect(
        (
          await db.select().from(resultAttempts).where(eq(resultAttempts.id, conflicted.attemptId))
        )[0]?.state,
      ).toBe("changes_requested");
      expect(
        (await db.select().from(taskStates).where(eq(taskStates.taskId, f.seeded.taskId)))[0]
          ?.cycle,
      ).toBe(2);
      expect((await db.select().from(goalDocumentHeads))[0]).toEqual(head);
      expect(
        await db
          .select({ id: documentProposals.id, state: documentProposals.state })
          .from(documentProposals)
          .where(inArray(documentProposals.id, [source.proposal.id, conflicted.proposalId]))
          .orderBy(asc(documentProposals.id)),
      ).toEqual(
        [
          { id: source.proposal.id, state: "staged" },
          { id: conflicted.proposalId, state: "conflicted" },
        ].toSorted((a, b) => a.id.localeCompare(b.id)),
      );

      const replacement = await submitReady(
        "rebased",
        formatDocumentRevisionRef(f.seeded.projectSlug, notesRef.documentSequence, 2),
      );
      expect(await runApplication(replacement.attemptId)).toBe("succeeded");
      expect((await db.select().from(goalDocumentHeads))[0]?.state).toBe("published");
      expect(
        (
          await db
            .select()
            .from(documentProposals)
            .where(eq(documentProposals.id, source.proposal.id))
        )[0]?.state,
      ).toBe("applied");
      expect(
        await db
          .select()
          .from(resultAttemptPublications)
          .where(eq(resultAttemptPublications.taskId, f.seeded.taskId)),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("reopens global drift without changing accepted children and publishes an exact repaired head", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      let source: Awaited<ReturnType<typeof createNativeUpdateProposalSource>> | undefined;
      let child: ScaffoldResult | undefined;
      let childResult: Awaited<ReturnType<typeof seedAcceptedResult>> | undefined;
      const fixture = await seedPublishedResult(db, 820, async (seeded) => {
        source = await createNativeUpdateProposalSource(db, seeded);
        await updateTaskPolicy(db, seeded.taskId, { kind: "goal" });
        child = await scaffoldTask(db, {
          accountId: seeded.accountId,
          userId: seeded.userId,
          withWorker: false,
          taskNumber: 4921,
          taskSlug: "accepted-document-child",
          taskStatus: "completed",
        });
        await updateTaskPolicy(db, child.taskId, {
          projectId: seeded.projectId,
          goalTaskId: seeded.taskId,
          relatedTaskId: seeded.taskId,
        });
        childResult = await seedAcceptedResult(db, child.taskId, "Accepted child document");
        await db
          .update(documentProposals)
          .set({ taskId: child.taskId, createdByAgentId: child.coordinator.id })
          .where(eq(documentProposals.id, source.proposal.id));
        const goal = await resolveDocumentGoalContext(db, seeded.taskId);
        if (!goal) throw new Error("goal missing");
        const proposalId = source.proposal.id;
        await db.transaction((tx) =>
          stageProposalsAtGoalInTransaction(tx, { goal, proposalIds: [proposalId] }),
        );
        const session = buildMcpSession(seeded, "coordinator", {
          isGoalie: true,
          scopeTaskId: seeded.taskId,
          scopeProjectId: seeded.projectId,
        });
        const selected = await updateDocumentProposal(
          db,
          session,
          {
            ref: source.resultRef,
            body: "Merged repository runbook.",
            rationale: "Include the goal tip explicitly.",
          },
          documentProposalMutationCommand(session, "update_document", 81),
        );
        const state = await resolveTaskState(db, seeded.taskId);
        if (!state) throw new Error("goal state missing");
        await mcpSetTaskProgress(
          db,
          session,
          {
            pct: 100,
            note: "Goal ready",
            expected_cycle: state.cycle,
            expected_revision: state.revision,
          },
          { commandId: "goal-result-ready" },
        );
        return [selected.result_ref];
      });
      if (!source || !child || !childResult) throw new Error("goal fixture missing");
      const f = { ...fixture, source };
      const [head] = await db.select().from(goalDocumentHeads);
      const [childBefore] = await db
        .select()
        .from(taskResults)
        .where(eq(taskResults.id, childResult.resultId));
      const changed = await saveDocumentAsHuman(
        db,
        { projectId: f.seeded.projectId, userId: f.seeded.userId },
        {
          documentId: f.source.base.id,
          version: 1,
          title: f.source.base.title,
          kind: f.source.base.kind,
          body: "New global content.",
          rationale: "Force goal publication repair.",
        },
      );
      await applyProviderPrTerminal(f.project, terminal(f, "merged"));
      expect(
        (await db.select().from(taskStates).where(eq(taskStates.taskId, f.seeded.taskId)))[0],
      ).toMatchObject({ phase: "closed", cycle: 1 });
      const [record] = await db
        .select()
        .from(events)
        .where(eq(events.eventType, "ResultDocumentRepairOpened"));
      expect(record?.payload).toMatchObject({
        confirmedProposalIds: [],
        unresolvedProposalIds: [],
        goalDocumentRepair: {
          goalTaskId: f.seeded.taskId,
          headId: head?.id,
          headGeneration: 1,
          headProposalId: f.source.proposal.id,
          currentRevisionId: changed.revision.id,
        },
      });
      expect(
        await db
          .select()
          .from(events)
          .where(eq(events.eventType, "GoalDocumentPublicationRepairOpened")),
      ).toEqual([]);
      const [closedGoalie] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, f.seeded.coordinator.id));
      if (!closedGoalie?.runtimeId) throw new Error("goal runtime missing");
      const removal = await removalPending(db, closedGoalie.runtimeId, closedGoalie.id);
      if (removal) await settleAgentDataRemoval(db, removal, { done: true });
      await db
        .update(taskEffects)
        .set({ state: "succeeded", leaseToken: null, leaseExpiresAt: null })
        .where(
          and(eq(taskEffects.taskId, f.seeded.taskId), eq(taskEffects.effectKind, "runtime_stop")),
        );
      await db
        .update(agents)
        .set({ state: "unknown", runtimeId: null, pid: null, worktreePath: "" })
        .where(eq(agents.id, closedGoalie.id));
      await db.update(tasks).set({ runtimeId: null }).where(eq(tasks.id, f.seeded.taskId));
      await connectTestRuntime(db, closedGoalie.runtimeId);
      vi.mocked(sendRuntimeCommand).mockResolvedValue({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: "goal-document-repair-spawn",
        accepted: true,
      });
      const [effect] = await claimEffects(db, { kinds: ["result_document_apply"], limit: 1 });
      if (!effect) throw new Error("goal apply effect missing");
      await expect(handleResultDocumentApplyEffect(db, effect)).resolves.toEqual({
        outcome: "settled",
      });
      expect(
        (await db.select().from(taskStates).where(eq(taskStates.taskId, f.seeded.taskId)))[0],
      ).toMatchObject({ phase: "execute", cycle: 2 });
      expect((await db.select().from(goalDocumentHeads))[0]).toEqual(head);
      expect(
        (await db.select().from(taskResults).where(eq(taskResults.id, childResult.resultId)))[0],
      ).toEqual(childBefore);
      expect(
        (
          await db
            .select()
            .from(documentProposals)
            .where(eq(documentProposals.id, f.source.proposal.id))
        )[0],
      ).toMatchObject({
        state: "staged",
        taskId: child.taskId,
        createdByAgentId: child.coordinator.id,
      });
      const [capability] = await db
        .select()
        .from(events)
        .where(eq(events.eventType, "GoalDocumentPublicationRepairOpened"));
      expect(capability?.payload).toMatchObject({
        goalTaskId: f.seeded.taskId,
        headId: head?.id,
        headProposalId: f.source.proposal.id,
        headGeneration: 1,
        currentRevisionId: changed.revision.id,
      });
      const [feedback] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, `result-document-repair:${record?.id ?? ""}`));
      const currentRef = formatDocumentRevisionRef(f.seeded.projectSlug, 1, changed.version);
      expect(feedback?.payload).toContain(`doc get ${currentRef}`);
      expect(feedback?.payload).toContain(f.source.resultRef);
      const [goalie] = await db.select().from(agents).where(eq(agents.id, f.seeded.coordinator.id));
      if (!goalie) throw new Error("goalie missing");
      const session = buildMcpSession(f.seeded, "coordinator", {
        agent: goalie,
        taskState: { ...mcpTaskState("running"), cycle: 2 },
      });
      const repaired = await updateDocumentProposal(
        db,
        session,
        {
          ref: currentRef,
          body: "Global content plus staged child changes.",
          rationale: "Merge both exact sources.",
        },
        documentProposalMutationCommand(session, "update_document", 90),
      );
      const repair = await loadPostmergeResultDocumentRepairForCurrentCycle(db, {
        taskId: f.seeded.taskId,
        expectedCycle: 2,
      });
      if (!repair) throw new Error("merge repair context missing");
      await db.update(agents).set({ state: "working" }).where(eq(agents.id, goalie.id));
      const state = await resolveTaskState(db, f.seeded.taskId);
      if (!state) throw new Error("goal state missing");
      await mcpSetTaskProgress(
        db,
        {
          ...session,
          isGoalie: true,
          scopeTaskId: f.seeded.taskId,
          scopeProjectId: f.seeded.projectId,
        },
        {
          pct: 100,
          note: "Repair ready",
          expected_cycle: state.cycle,
          expected_revision: state.revision,
        },
        { commandId: "goal-postmerge-repair-ready" },
      );
      const replacement = await commitResultSubmission(db, {
        taskId: f.seeded.taskId,
        projectId: f.seeded.projectId,
        coordinatorAgentId: goalie.id,
        executionGeneration: goalie.executionGeneration,
        expectedCycle: 2,
        request: {
          commandId: "goal-repaired-result",
          summary: "Repaired goal document",
          include: [repaired.result_ref],
        },
        repository: repair.repository,
      });
      await expect(
        acceptResultAttempt(db, {
          taskId: f.seeded.taskId,
          resultId: replacement.resultId,
          attemptId: replacement.attemptId,
          actor: { kind: "user", id: f.seeded.userId },
          decision: "accept",
          commandId: "accept-repaired-goal",
        }),
      ).resolves.toMatchObject({ kind: "document_application_pending" });
      const [publication] = await claimEffects(db, { kinds: ["result_document_apply"], limit: 1 });
      if (!publication || publication.target !== replacement.attemptId)
        throw new Error("repair publication missing");
      await expect(handleResultDocumentApplyEffect(db, publication)).resolves.toEqual({
        outcome: "settled",
      });
      expect((await db.select().from(goalDocumentHeads))[0]?.state).toBe("published");
      expect(
        (
          await db
            .select()
            .from(documentProposals)
            .where(eq(documentProposals.id, f.source.proposal.id))
        )[0]?.state,
      ).toBe("applied");
      expect(
        await db
          .select()
          .from(events)
          .where(eq(events.eventType, "GoalDocumentPublicationRepairSettled")),
      ).toHaveLength(1);
      expect(
        await db
          .select()
          .from(resultAttemptPublications)
          .where(eq(resultAttemptPublications.taskId, f.seeded.taskId)),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("freezes implicit provider heads on member merge with only a committed merge decision", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      let source: Awaited<ReturnType<typeof createProviderKindProposalSource>> | undefined;
      let child: ScaffoldResult | undefined;
      const fixture = await seedPublishedResult(db, 821, async (seeded) => {
        source = await createProviderKindProposalSource(db, seeded);
        await updateTaskPolicy(db, seeded.taskId, { kind: "goal" });
        child = await scaffoldTask(db, {
          accountId: seeded.accountId,
          userId: seeded.userId,
          withWorker: false,
          taskNumber: 4922,
          taskSlug: "accepted-provider-child",
          taskStatus: "completed",
        });
        await updateTaskPolicy(db, child.taskId, {
          projectId: seeded.projectId,
          goalTaskId: seeded.taskId,
          relatedTaskId: seeded.taskId,
        });
        await seedAcceptedResult(db, child.taskId, "Accepted provider document");
        await db
          .update(documentProposals)
          .set({ taskId: child.taskId, createdByAgentId: child.coordinator.id, taskCycle: 9 })
          .where(eq(documentProposals.id, source.proposal.id));
        const goal = await resolveDocumentGoalContext(db, seeded.taskId);
        if (!goal) throw new Error("goal missing");
        const proposalId = source.proposal.id;
        await db.transaction((tx) =>
          stageProposalsAtGoalInTransaction(tx, { goal, proposalIds: [proposalId] }),
        );
        const session = buildMcpSession(seeded, "coordinator", {
          isGoalie: true,
          scopeTaskId: seeded.taskId,
          scopeProjectId: seeded.projectId,
        });
        const state = await resolveTaskState(db, seeded.taskId);
        if (!state) throw new Error("goal state missing");
        await mcpSetTaskProgress(
          db,
          session,
          {
            pct: 100,
            note: "Goal ready",
            expected_cycle: state.cycle,
            expected_revision: state.revision,
          },
          { commandId: "implicit-goal-result-ready" },
        );
        return [];
      });
      if (!source || !child) throw new Error("implicit goal fixture missing");
      const f = { ...fixture, source };
      expect(
        await db
          .select()
          .from(resultItems)
          .where(
            and(
              eq(resultItems.attemptId, f.attempt.attemptId),
              eq(resultItems.registeredType, "document_proposal"),
            ),
          ),
      ).toEqual([]);
      const merged = {
        id: f.providerPullRequestId,
        number: 5921,
        state: "merged" as const,
        webUrl: "https://github.com/o/r/pull/5921",
        targetBranch: "main",
        sourceRepositoryId: "7",
        targetRepositoryId: "7",
        mergeable: true,
        headBranch: f.branch,
        headSha: f.submittedHeadSha,
        mergeCommitSha: "e".repeat(40),
      };
      const mergePullRequest = vi.fn().mockResolvedValue(merged);
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus: vi.fn().mockResolvedValue({ ...merged, state: "open" }),
        mergePullRequest,
      } as never);
      await expect(
        acceptAndMergeResult(db, memberMergeInput(f, "merge-implicit-goal-heads")),
      ).resolves.toBeNull();
      const applications = await db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, f.seeded.taskId),
            eq(taskEffects.effectKind, "result_document_apply"),
          ),
        );
      expect(applications).toHaveLength(1);
      const [head] = await db
        .select()
        .from(goalDocumentHeads)
        .where(eq(goalDocumentHeads.goalTaskId, f.seeded.taskId));
      expect(applications[0]?.payload).toMatchObject({
        proposalIds: [source.proposal.id],
        providerProposalIds: [source.proposal.id],
        goalDocumentManifest: [
          {
            goalTaskId: f.seeded.taskId,
            headId: head?.id,
            documentId: source.document.id,
            proposalId: source.proposal.id,
            generation: 1,
          },
        ],
        goalDocumentActor: {
          agentId: f.seeded.coordinator.id,
          cycle: 1,
          acceptingUserId: f.seeded.userId,
        },
      });
      const reviews = await db
        .select()
        .from(resultReviews)
        .where(eq(resultReviews.attemptId, f.attempt.attemptId));
      expect(reviews).toEqual([
        expect.objectContaining({ decision: "provider_merge", state: "committed" }),
      ]);
      expect(
        (
          await db.select().from(resultAttempts).where(eq(resultAttempts.id, f.attempt.attemptId))
        )[0]?.state,
      ).toBe("submitted");
      const [effect] = await claimEffects(db, { kinds: ["result_document_apply"], limit: 1 });
      if (!effect) throw new Error("implicit goal application missing");
      await expect(handleResultDocumentApplyEffect(db, effect)).resolves.toEqual({
        outcome: "settled",
      });
      expect(
        (
          await db
            .select()
            .from(goalDocumentHeads)
            .where(eq(goalDocumentHeads.id, head?.id ?? ""))
        )[0]?.state,
      ).toBe("published");
      expect(
        (
          await db
            .select()
            .from(documentProposals)
            .where(eq(documentProposals.id, source.proposal.id))
        )[0],
      ).toMatchObject({
        state: "applied",
        taskId: child.taskId,
        taskCycle: 9,
        createdByAgentId: child.coordinator.id,
      });
      expect(
        (await db.select().from(taskResults).where(eq(taskResults.id, f.attempt.resultId)))[0],
      ).toMatchObject({ state: "accepted", acceptanceCause: "provider_merge" });
      expect(
        (await db.select().from(documents).where(eq(documents.id, source.document.id)))[0]?.kind,
      ).toBe("runbook");
      expect(mergePullRequest).toHaveBeenCalledTimes(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("conversation merge checkpoint identities", () => {
  it.each([false, true])(
    "keeps nonterminal ingress and exact acceptance authority through deferred retry=%s",
    async (withDocuments) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = withDocuments
          ? await seedPublishedResultWithNativeDocumentProposal(db, 351)
          : await seedPublishedResult(db, 352);
        const { appendAndProjectAgentLifecycle, loadTaskLifecycleReplay } =
          await import("@/server/lifecycle/projector");
        const { assertResultRepositoryMergeSatisfactionInTransaction } =
          await import("@/server/engine/results/repository-merge-satisfaction");
        const { repositoryMergeSatisfactionSchema } =
          await import("@/server/engine/results/repository-merge-satisfaction-schema");
        const { readProviderMergeIngress, providerReviewHasExactBinding } =
          await import("@/server/engine/results/provider-merge-checkpoint");
        const [agent] = await db
          .select()
          .from(agents)
          .where(eq(agents.id, f.seeded.coordinator.id));
        await updateTaskPolicy(db, f.seeded.taskId, {
          kind: "collab",
          deliveryCode: "required",
          resultRequirement: "optional",
          runtimeId: must(agent, "fixture missing").runtimeId,
        });
        await db
          .update(agents)
          .set({
            sessionId: "conversation-provider-session",
            executionProjectId: f.project.id,
            executionRepo: {
              kind: "git",
              projectId: f.project.id,
              repoUrl: must(f.project.repoUrl, "fixture missing"),
              defaultBranch: must(f.project.defaultBranch, "fixture missing"),
              gitProvider: "github",
              readOnly: false,
            },
          })
          .where(eq(agents.id, must(agent, "fixture missing").id));
        await db.transaction((tx) =>
          appendAndProjectAgentLifecycle(tx, {
            taskId: f.seeded.taskId,
            agentId: must(agent, "fixture missing").id,
            previousLifecycleEventId: must(agent, "fixture missing").lastLifecycleEventId,
            dedupeKey: `checkpoint-live:${must(agent, "fixture missing").id}`,
            source: "system",
            payload: {
              type: "AgentLifecycleSpawnRequested",
              agentId: must(agent, "fixture missing").id,
              runtimeId: must(
                must(agent, "fixture missing").runtimeId,
                "repository fixture missing",
              ),
              executionGeneration: 0,
              spawnIncarnationId: crypto.randomUUID(),
            },
          }),
        );
        await handleInboxPrEvent(db, f, terminal(f, "merged"));
        const [receipt] = await db
          .select()
          .from(providerEventReceipts)
          .where(eq(providerEventReceipts.taskId, f.seeded.taskId));
        expect(receipt?.resolution).toBe("matched");
        const [observation] = await db
          .select()
          .from(events)
          .where(
            eq(
              events.id,
              must(
                must(receipt, "fixture missing").ingressLifecycleEventId,
                "repository fixture missing",
              ),
            ),
          );
        expect(must(observation, "fixture missing").eventType).toBe("TaskRepositoryMergeObserved");
        const [reconcile] = await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, f.seeded.taskId),
              eq(taskEffects.effectKind, "provider_merge_reconcile"),
            ),
          );
        expect(must(reconcile, "fixture missing").originKey).toBe(
          `lifecycle:${must(observation, "fixture missing").id}`,
        );
        const canonicalReceipt = must(receipt, "receipt missing");
        const derivedReceipt = {
          ...canonicalReceipt,
          id: ulid(),
          deliveryId: `provider-status:result-binding-repair:${f.seeded.taskId}:${f.attempt.attemptId}`,
        };
        await db.insert(providerEventReceipts).values(derivedReceipt);
        expect(await readProviderMergeIngress(db, derivedReceipt)).toMatchObject({
          kind: "checkpoint",
          cycle: 1,
          eventId: canonicalReceipt.ingressLifecycleEventId,
        });
        expect(
          await readProviderMergeIngress(db, {
            ...derivedReceipt,
            eventPayload: {
              ...derivedReceipt.eventPayload,
              terminalHeadSha: "0".repeat(40),
            },
          }),
        ).toBeNull();
        const [provisionalReview] = await db
          .select()
          .from(resultReviews)
          .where(eq(resultReviews.providerEventReceiptId, must(receipt, "fixture missing").id));
        let frozenSatisfaction:
          | ReturnType<typeof repositoryMergeSatisfactionSchema.parse>
          | undefined;
        const satisfactionInput = () => ({
          projectId: f.project.id,
          taskId: f.seeded.taskId,
          resultId: f.attempt.resultId,
          attemptId: f.attempt.attemptId,
          satisfaction: must(frozenSatisfaction, "fixture missing"),
        });
        if (withDocuments) {
          expect(must(provisionalReview, "fixture missing").actionEventId).toBe(
            must(observation, "fixture missing").id,
          );
          expect(
            await db
              .select()
              .from(taskEffects)
              .where(eq(taskEffects.effectKind, "conversation_branch_rollover")),
          ).toHaveLength(0);
          const [effect] = await claimEffects(db, { kinds: ["result_document_apply"], limit: 1 });
          expect(effect).toBeDefined();
          const { EFFECT_INTENT_SPECS } = await import("@/server/task-state/effects/intents");
          const payload = EFFECT_INTENT_SPECS.result_document_apply.payloadSchema.parse(
            must(effect, "fixture missing").payload,
          );
          frozenSatisfaction = repositoryMergeSatisfactionSchema.parse(payload.repositoryMerge);
          await db.transaction((tx) =>
            assertResultRepositoryMergeSatisfactionInTransaction(tx, satisfactionInput()),
          );
          await db
            .update(taskEffects)
            .set({ leaseExpiresAt: new Date(0) })
            .where(eq(taskEffects.id, must(effect, "fixture missing").id));
          expect(
            (await handleResultDocumentApplyEffect(db, must(effect, "fixture missing"))).outcome,
          ).toBe("lost_lease");
          await db
            .update(taskEffects)
            .set({
              state: "pending",
              availableAt: new Date(0),
              leaseToken: null,
              leaseExpiresAt: null,
            })
            .where(eq(taskEffects.id, must(effect, "fixture missing").id));
          const [retry] = await claimEffects(db, { kinds: ["result_document_apply"], limit: 1 });
          expect(
            (await handleResultDocumentApplyEffect(db, must(retry, "fixture missing"))).outcome,
          ).toBe("settled");
          await db.transaction((tx) =>
            assertResultRepositoryMergeSatisfactionInTransaction(tx, satisfactionInput()),
          );
        }
        const [state] = await db
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, f.seeded.taskId));
        expect(must(state, "fixture missing").phase).toBe("execute");
        const [accepted] = await db
          .select()
          .from(resultAttempts)
          .where(eq(resultAttempts.id, f.attempt.attemptId));
        expect(must(accepted, "fixture missing").state).toBe("accepted");
        const [review] = await db
          .select()
          .from(resultReviews)
          .where(eq(resultReviews.id, must(provisionalReview, "fixture missing").id));
        expect(must(review, "fixture missing").actionEventId).not.toBe(
          must(observation, "fixture missing").id,
        );
        const replay = await loadTaskLifecycleReplay(db, f.seeded.taskId);
        expect(
          await providerReviewHasExactBinding(db, canonicalReceipt, must(review, "review missing")),
        ).toBe(true);
        expect(
          await providerReviewHasExactBinding(db, derivedReceipt, must(review, "review missing")),
        ).toBe(false);
        expect(
          await providerReviewHasExactBinding(db, canonicalReceipt, {
            ...must(review, "review missing"),
            id: ulid(),
          }),
        ).toBe(false);
        expect(replay.appliedEventIds.has(must(observation, "fixture missing").id)).toBe(true);
        expect(
          replay.appliedEventIds.has(
            must(must(review, "fixture missing").actionEventId, "repository fixture missing"),
          ),
        ).toBe(true);
        expect(
          replay.orderedEvents.find(
            (row) => row.id === must(review, "fixture missing").actionEventId,
          )?.payload,
        ).toMatchObject({
          type: "ResultAccepted",
          reviewId: must(review, "fixture missing").id,
          attemptId: f.attempt.attemptId,
        });
        const rollovers = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.effectKind, "conversation_branch_rollover"));
        expect(rollovers).toHaveLength(1);
        expect(
          must(
            (
              await db
                .select()
                .from(agents)
                .where(eq(agents.id, must(agent, "fixture missing").id))
            )[0],
            "agent missing",
          ).sessionId,
        ).toBe("conversation-provider-session");
        await handleInboxPrEvent(db, f, terminal(f, "merged"));
        expect(
          await db
            .select()
            .from(taskEffects)
            .where(eq(taskEffects.effectKind, "conversation_branch_rollover")),
        ).toHaveLength(1);
        expect(
          await db
            .select()
            .from(events)
            .where(and(eq(events.taskId, f.seeded.taskId), eq(events.eventType, "ResultAccepted"))),
        ).toHaveLength(1);
        if (withDocuments) {
          const corrupted = {
            ...satisfactionInput(),
            satisfaction: { ...must(frozenSatisfaction, "fixture missing"), reviewId: ulid() },
          };
          await expect(
            db.transaction((tx) =>
              assertResultRepositoryMergeSatisfactionInTransaction(tx, corrupted),
            ),
          ).rejects.toThrow("unavailable");
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("two conversational Code deliveries", () => {
  it.each(["direct", "provider", "documents"] as const)(
    "rolls onto unique fetched-base branches after each %s checkpoint",
    async (mode) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { appendAndProjectAgentLifecycle } = await import("@/server/lifecycle/projector");
        const { handleConversationBranchRollover } =
          await import("@/server/engine/results/conversation-branch-rollover");
        const { conversationBranchRolloverPayloadSchema } =
          await import("@/server/engine/results/conversation-branch-rollover-contract");
        const { handleRuntimeWakeEffect } =
          await import("@/server/task-state/effects/runtime-spawn");
        const { ensurePendingInputsDrainable } = await import("@/server/engine/delivery");
        let f: Awaited<ReturnType<typeof seedPublishedResult>> & { prNumber?: number } =
          mode === "documents"
            ? await seedPublishedResultWithNativeDocumentProposal(db, 371)
            : await seedPublishedResult(db, mode === "direct" ? 372 : 373);
        let agent = must(
          (await db.select().from(agents).where(eq(agents.id, f.seeded.coordinator.id)))[0],
          "coordinator missing",
        );
        const runtimeId = must(agent.runtimeId, "runtime missing");
        await updateTaskPolicy(db, f.seeded.taskId, {
          kind: "collab",
          deliveryCode: "required",
          resultRequirement: "optional",
          runtimeId,
        });
        await db
          .update(agents)
          .set({ sessionId: "two-delivery-session" })
          .where(eq(agents.id, agent.id));
        await db.transaction((tx) =>
          appendAndProjectAgentLifecycle(tx, {
            taskId: f.seeded.taskId,
            agentId: agent.id,
            previousLifecycleEventId: agent.lastLifecycleEventId,
            dedupeKey: `two-delivery-live:${agent.id}`,
            source: "system",
            payload: {
              type: "AgentLifecycleSpawnRequested",
              agentId: agent.id,
              runtimeId,
              executionGeneration: 0,
              spawnIncarnationId: crypto.randomUUID(),
            },
          }),
        );
        const branches = new Set([agent.branchName]);
        for (let delivery = 0; delivery < 2; delivery++) {
          if (mode === "direct") {
            const currentState = must(
              (await db.select().from(taskStates).where(eq(taskStates.taskId, f.seeded.taskId)))[0],
              "state missing",
            );
            const commandRowId = ulid(),
              claimToken = ulid(),
              commandId = `direct-checkpoint:${delivery}`;
            await db.insert(resultMemberMergeCommands).values({
              id: commandRowId,
              projectId: f.project.id,
              taskId: f.seeded.taskId,
              resultId: f.attempt.resultId,
              attemptId: f.attempt.attemptId,
              resultPublicationId: f.publicationId,
              cycle: 1,
              actorUserId: f.seeded.userId,
              commandId,
              requestHash: "9".repeat(64),
              provider: "github",
              prNumber: terminal(f, "merged").prNumber,
              branch: f.branch,
              submittedHeadSha: f.submittedHeadSha,
              providerMutationState: "dispatched",
              providerMutationDispatchedAt: new Date(),
              claimToken,
              claimExpiresAt: new Date(Date.now() + 60_000),
            });
            await acceptResultAttempt(db, {
              taskId: f.seeded.taskId,
              resultId: f.attempt.resultId,
              attemptId: f.attempt.attemptId,
              actor: { kind: "user", id: f.seeded.userId },
              decision: "accept",
              commandId,
              expectedCycle: 1,
              expectedRevision: currentState.lifecycleVersion,
              memberMergeClaim: { commandRowId, claimToken },
              memberMergeEvidence: {
                prNumber: terminal(f, "merged").prNumber,
                branch: f.branch,
                submittedHeadSha: f.submittedHeadSha,
                acceptedHeadSha: f.submittedHeadSha,
                mergeSha: "c".repeat(40),
              },
            });
          } else {
            await handleInboxPrEvent(db, f, terminal(f, "merged"));
            if (mode === "documents") {
              const effect = must(
                (await claimEffects(db, { kinds: ["result_document_apply"], limit: 1 }))[0],
                "document effect missing",
              );
              expect((await handleResultDocumentApplyEffect(db, effect)).outcome).toBe("settled");
            }
          }
          expect(
            (
              await db
                .select()
                .from(resultAttempts)
                .where(eq(resultAttempts.id, f.attempt.attemptId))
            )[0]?.state,
          ).toBe("accepted");
          const rollover = must(
            (await claimEffects(db, { kinds: ["conversation_branch_rollover"], limit: 1 }))[0],
            "rollover missing",
          );
          const payload = conversationBranchRolloverPayloadSchema.parse(rollover.payload);
          const queuedInputId = ulid();
          await db.insert(pendingAgentInputs).values({
            id: queuedInputId,
            taskId: f.seeded.taskId,
            targetAgentId: agent.id,
            kind: "review_notice",
            payload: "Continue after the merged checkpoint",
          });
          expect(await ensurePendingInputsDrainable(db, agent.id)).toBe("queue");
          await expect(
            commitResultSubmission(db, {
              taskId: f.seeded.taskId,
              projectId: f.project.id,
              coordinatorAgentId: agent.id,
              executionGeneration: agent.executionGeneration,
              expectedCycle: 1,
              request: {
                commandId: `during-rollover:${mode}:${delivery}`,
                summary: "Next change",
                include: [],
              },
              repository: null,
            }),
          ).rejects.toThrow("retry Result submission after rollover settles");
          expect((await handleConversationBranchRollover(db, rollover)).outcome).toBe("waiting");
          for (const participant of payload.participants) {
            const stopped = must(
              (await db.select().from(agents).where(eq(agents.id, participant.agentId)))[0],
              "writer missing",
            );
            await db.transaction((tx) =>
              appendAndProjectAgentLifecycle(tx, {
                taskId: f.seeded.taskId,
                agentId: participant.agentId,
                previousLifecycleEventId: stopped.lastLifecycleEventId,
                dedupeKey: `two-delivery-exit:${rollover.id}:${participant.agentId}`,
                source: "runtime",
                payload: {
                  type: "AgentLifecycleExited",
                  agentId: participant.agentId,
                  runtimeId,
                  executionGeneration: participant.generation,
                  spawnIncarnationId: participant.incarnation,
                  exitCode: 0,
                  signal: null,
                  reason: "stopped",
                },
              }),
            );
            await db
              .update(taskEffects)
              .set({ state: "succeeded" })
              .where(eq(taskEffects.id, participant.stopEffectId));
          }
          expect((await handleConversationBranchRollover(db, rollover)).outcome).toBe("waiting");
          await connectTestRuntime(db, runtimeId);
          vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
            await runSendBoundary(args);
            return {
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: ulid(),
              accepted: true,
            };
          });
          for (const participant of payload.participants) {
            const wake = must(
              (await claimEffects(db, { kinds: ["runtime_wake"], limit: 1 }))[0],
              "replacement wake missing",
            );
            expect(wake.id).toBe(participant.wakeEffectId);
            expect((await handleRuntimeWakeEffect(db, wake)).outcome).toBe("ambiguous");
            const spawn = must(
              vi
                .mocked(sendRuntimeCommand)
                .mock.calls.filter(([, command]) => command.type === "SpawnAgent")
                .at(-1),
              "replacement command missing",
            )[1];
            expect(spawn).toMatchObject({
              type: "SpawnAgent",
              sessionId: "two-delivery-session",
              gitConfig: {
                worktree: {
                  type: "Branch",
                  branch: participant.branch,
                  parentBranch: "main",
                  localStartPoint: false,
                  preserveExistingBranch: false,
                },
              },
            });
            const replacement = must(
              (await db.select().from(agents).where(eq(agents.id, participant.agentId)))[0],
              "replacement owner missing",
            );
            await db.transaction((tx) =>
              appendAndProjectAgentLifecycle(tx, {
                taskId: f.seeded.taskId,
                agentId: participant.agentId,
                previousLifecycleEventId: replacement.lastLifecycleEventId,
                dedupeKey: `two-delivery-spawned:${wake.id}`,
                source: "runtime",
                payload: {
                  type: "AgentLifecycleSpawned",
                  agentId: participant.agentId,
                  runtimeId,
                  executionGeneration: participant.generation + 1,
                  spawnIncarnationId: participant.nextIncarnation,
                  pid: 4242,
                  turnEpoch: 0,
                },
              }),
            );
            expect((await handleRuntimeWakeEffect(db, wake)).outcome).toBe("already_settled");
          }
          expect(await ensurePendingInputsDrainable(db, agent.id)).toBe("queue");
          expect(
            (
              await db
                .select()
                .from(pendingAgentInputs)
                .where(eq(pendingAgentInputs.id, queuedInputId))
            )[0]?.dispatchClaimedAt,
          ).toBeNull();
          expect((await handleConversationBranchRollover(db, rollover)).outcome).toBe("settled");
          agent = must(
            (await db.select().from(agents).where(eq(agents.id, agent.id)))[0],
            "replacement missing",
          );
          expect(branches.has(agent.branchName)).toBe(false);
          branches.add(agent.branchName);
          expect(agent.sessionId).toBe("two-delivery-session");
          expect(payload.baseBranch).toBe("main");
          expect(await ensurePendingInputsDrainable(db, agent.id)).toBe("sent");
          const delivered = must(
            vi
              .mocked(sendRuntimeCommand)
              .mock.calls.filter(([, command]) => command.type === "SendInput")
              .at(-1),
            "queued input did not send",
          )[1];
          expect(delivered).toMatchObject({
            type: "SendInput",
            expectedExecutionGeneration: agent.executionGeneration,
            expectedSpawnIncarnationId: agent.turnIncarnationId,
          });
          await flushBackgroundWork();
          if (delivery === 1) break;
          const include =
            mode === "documents"
              ? [(await createNativeDocumentProposalSource(db, f.seeded, 2, true)).resultRef]
              : [];
          const head = "d".repeat(40);
          await db.insert(artifacts).values({
            ...(await allocateProjectArtifactSerial(db, f.seeded.taskId)),
            id: ulid(),
            taskId: f.seeded.taskId,
            agentId: agent.id,
            type: "commit",
            title: "Second delivery only",
            refData: { sha: head, branch: agent.branchName, message: "second delivery" },
          });
          const attempt = await commitResultSubmission(db, {
            taskId: f.seeded.taskId,
            projectId: f.project.id,
            coordinatorAgentId: agent.id,
            executionGeneration: agent.executionGeneration,
            expectedCycle: 1,
            request: {
              commandId: `second-delivery:${mode}`,
              summary: "Only the second change",
              include,
            },
            repository: {
              kind: "repository_snapshot",
              branch: agent.branchName,
              headSha: head,
              provider: "github",
              prNumber: null,
              prUrl: null,
              mergeCommitSha: null,
              providerReceipt: { state: "open" },
            },
          });
          const item = must(
            (
              await db
                .select()
                .from(resultItems)
                .where(
                  and(
                    eq(resultItems.attemptId, attempt.attemptId),
                    eq(resultItems.registeredType, "repository_snapshot"),
                  ),
                )
            )[0],
            "second snapshot missing",
          );
          expect(item.snapshotBranch).toBe(agent.branchName);
          expect(item.snapshotHeadSha).toBe(head);
          expect(item.snapshotBranch).not.toBe(f.branch);
          const publicationId = ulid(),
            providerPullRequestId = String(Number(f.providerPullRequestId) + 1000);
          const publication = must(
            (
              await db
                .select()
                .from(resultAttemptPublications)
                .where(eq(resultAttemptPublications.id, f.publicationId))
            )[0],
            "first publication missing",
          );
          await seedCompletedResultPublication(db, {
            ...publication,
            id: publicationId,
            resultId: attempt.resultId,
            attemptId: attempt.attemptId,
            primaryItemId: item.id,
            headBranch: agent.branchName,
            submittedHeadSha: head,
            providerPullRequestId,
            providerPullRequestNumber: publication.providerPullRequestNumber + 1000,
            providerPullRequestUrl: `https://github.com/o/r/pull/${publication.providerPullRequestNumber + 1000}`,
          });
          f = {
            ...f,
            attempt,
            item,
            publicationId,
            providerPullRequestId,
            branch: agent.branchName,
            submittedHeadSha: head,
            prNumber: publication.providerPullRequestNumber + 1000,
          };
        }
        expect(branches.size).toBe(3);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});
