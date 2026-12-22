import type { ForgeOperationOptions } from "@/server/git/provider-types";
import * as memberPublicationFence from "@/server/engine/results/pinned-publication-fence";
import { settleReservedMemberMerge } from "../helpers/member-merge";
import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";
import { pinnedKey } from "@/server/engine/results/pinned-pr-key";
import { defaultProjectRemote } from "@/server/git/project-remotes";
import { seedVerifiedGitCoordinator } from "../helpers/verified-git-execution";
import { createParticipationPeer, expectTaskParticipation } from "../helpers/task-participation";
import { seedSubmittedGoalChildResult } from "../helpers/result-fixtures";
import { submitResult } from "@/server/engine/results/service";
import {
  ensureManagerTask,
  insertClientMcpManagerAgent,
} from "@/server/engine/manager-provisioning";
import { registerMemoryTools } from "@/server/mcp/tools/memory";
import { call, makeMockServer, makeRunTool } from "../helpers/memory-tool-harness";
import { DORMANCY_PARK_STOP_REASON } from "@/server/engine/dormancy-wake";
import { createFakeSlackClient } from "../helpers/fake-slack";
import { setSlackRoutingClientFactory } from "@/server/integrations/slack/routing-provider";
import { readSlackTaskChannelAuthorization } from "@/server/integrations/slack/routing-authority";
import { EFFECT_INTENT_SPECS } from "@/server/task-state/effects/intents";
import { childStatusEffects, updateTaskPolicy } from "../helpers/fixtures";
import { resultMemoryRepairHooks } from "@/server/engine/results/memory-application";
import * as memoryMaterialization from "@/server/engine/memory/conflict-materialization";
import {
  effectLeaseRemainingMs,
  effectRetryClock,
  shortenEffectLease,
} from "../helpers/effect-retry-clock";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { flushBackgroundWork } from "@/server/engine/background";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { ulid } from "ulid";
import { toTaskAvailableAction } from "@/lib/task-state/presentation-dto";
import {
  accounts,
  slackCanvasPublicationDocuments,
  agents,
  accountIntegrations,
  accountIntegrationProjects,
  integrationActionReceipts,
  integrationActionReceiptSteps,
  gitPushRequests,
  forgeSelfOperations,
  memories,
  memoryKinds,
  memoryStages,
  artifacts,
  canvasSyncRequests,
  integrationDisclosureGrants,
  slackCanvasPublishRequests,
  taskChannels,
  documents,
  documentProposals,
  documentRevisions,
  events,
  pendingAgentInputs,
  projects,
  projectIntegrations,
  resultAttempts,
  resultAttemptMemberApprovals,
  members,
  resultAttemptPublications,
  resultItems,
  resultMemberMergeCommands,
  resultReviews,
  runtimes,
  resultValidationLinks,
  taskResults,
  taskEffects,
  taskStates,
  tasks,
  validationFindings,
  validationRounds,
  validations,
} from "@/server/db/schema";
import { pinnedProvider } from "@/server/git/remote-credentials";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { allocateTaskOwnedProjectSerial } from "@/server/engine/serials";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import { acceptResultAttempt, requestResultChangesAs } from "@/server/engine/results/review";
import {
  createDocumentProposal,
  documentProposalMutationCommand,
  updateDocumentProposal,
} from "@/server/engine/document-proposals";
import { requestChangesForProviderSignal } from "@/server/engine/results/provider-signal-review";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { resolveTaskState } from "@/server/task-state/resolve";
import { applyDormancyPark } from "@/server/task-state/seams/dormancy";
import { registerUiTaskSubscriber } from "@/server/ui/hub";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { loadTaskResultViews } from "@/server/engine/results/task-view";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  buildMcpSession,
  mcpTaskState,
  scaffoldTask,
  type ScaffoldResult,
} from "../helpers/fixtures";
import { seedSlackIntegration } from "../helpers/slack";
import { seedSlackReviewFixture } from "../helpers/slack-review-capability";
import { prepareResultDocumentPublicationChoices } from "@/server/engine/results/document-publication";
import {
  resultAcceptanceWireSchema,
  serializeResultAcceptance,
} from "@/server/engine/results/acceptance-wire";
import { acceptResultAsMember } from "@/server/engine/results/member-decision";
import {
  authorizeDisclosureEnqueue,
  createDisclosureGrant,
} from "@/server/integrations/outbound/disclosure-grants";
import { mutableRemote, seedProviderProposal } from "../helpers/provider-proposal-fixtures";
import { providerRegistry } from "@/server/integrations/provider-registry";
import { SlackApiError } from "@/server/integrations/slack/client";
import { resultProviderDocumentActionId } from "@/server/engine/results/provider-document-application";
import { resultDocumentPostmergeMessage } from "@/server/engine/results/document-repair";
import { activeResultDocumentApplicationAttemptIds } from "@/server/engine/results/document-application";
import { formatDocumentRevisionRef } from "@/lib/unc-ref";
import { readTaskStatus } from "../helpers/task-lifecycle";
import { TRPCError } from "@trpc/server";
import { CommandWarningRefusedError } from "@/server/task-state/command-refused-error";
import { resultAcceptanceRefusalWarning } from "@/lib/result-acceptance-refusal";
import { createDocumentAsHuman, saveDocumentAsHuman } from "@/server/engine/documents";
import {
  formatResultAcceptGoalChildrenNudge,
  formatResultAcceptWorkersUnstoppedNudge,
  formatResultAcceptWorkUnintegratedNudge,
  POSTMERGE_REPAIR_DOCUMENT_CARRY_NOTE,
} from "@/server/engine/messages";
import { INTERNAL_DOCUMENT_EVENT_TYPES } from "@/server/ui/event-wire";
import { ResultAcceptanceRefusedError } from "@/server/engine/results/acceptance-refusal-error";
import { handleResultAcceptanceRefusal } from "@/server/engine/results/acceptance-refusal";
import { resultDecisionOwnerHolds } from "@/server/engine/task-owner-state";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { attachedDocumentIds, citableDocument } from "../helpers/document-grant-fixtures";

vi.mock("@/server/runtime/commands", { spy: true });
vi.mock("@/server/git/remote-credentials", { spy: true });
vi.mock("@/server/engine/memory/conflict-materialization", { spy: true });
import * as commandsModule from "@/server/runtime/commands";
import { acceptRuntimeCommand, checkedSpyOn } from "../helpers/runtime-command-mocks";
beforeEach(() => {
  checkedSpyOn(commandsModule, "sendRuntimeCommand").mockImplementation(acceptRuntimeCommand);
});

function buildCtx(db: TestDb, seeded: ScaffoldResult) {
  const now = new Date();
  return {
    db,
    session: {
      session: {
        id: "result-review-session",
        userId: seeded.userId,
        token: "token",
        expiresAt: new Date(now.getTime() + 86_400_000),
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: seeded.accountId,
      },
      user: {
        id: seeded.userId,
        name: "reviewer",
        email: "reviewer@example.com",
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

async function requireValidationForAttempt(db: TestDb, attemptId: string): Promise<void> {
  await db
    .update(resultAttempts)
    .set({ validationRequired: true })
    .where(eq(resultAttempts.id, attemptId));
}

async function appendResultValidationFacts(
  db: TestDb,
  input: {
    taskId: string;
    resultId: string;
    attemptId: string;
    validationId: string;
    status: "running" | "settled";
  },
): Promise<void> {
  await db.transaction(async (tx) => {
    const [state] = await tx
      .select({
        cycle: taskStates.cycle,
        lastLifecycleEventId: taskStates.lastLifecycleEventId,
      })
      .from(taskStates)
      .where(eq(taskStates.taskId, input.taskId))
      .limit(1);
    if (!state) throw new Error("Result validation lifecycle state missing");
    const started = await appendAndProjectTaskLifecycle(tx, {
      taskId: input.taskId,
      dedupeKey: `test-result-validation-started:${input.validationId}`,
      previousLifecycleEventId: state.lastLifecycleEventId,
      source: "system",
      payload: {
        type: "ResultValidationStarted",
        cycle: state.cycle,
        roundId: input.validationId,
        owner: { kind: "result", resultId: input.resultId, attemptId: input.attemptId },
      },
    });
    if (input.status === "running") return;
    await appendAndProjectTaskLifecycle(tx, {
      taskId: input.taskId,
      dedupeKey: `test-result-validation-settled:${input.validationId}`,
      previousLifecycleEventId: started.event.id,
      source: "system",
      payload: {
        type: "RoundSettled",
        cycle: state.cycle,
        roundId: input.validationId,
        target: { kind: "result", resultId: input.resultId, attemptId: input.attemptId },
        reason: "all validation passes are terminal",
        planApprovalOwner: null,
      },
    });
  });
}

async function seedCodeResult(
  db: TestDb,
  taskNumber: number,
  options?: {
    artifact?: boolean;
    olderAcceptedResult?: boolean;
    validationRound?: "running" | "blocking_findings" | "gate_open";
    validationRequired?: boolean;
    taskType?: "code" | "other";
  },
) {
  const seeded = await scaffoldTask(db, {
    withWorker: false,
    taskNumber,
    taskSlug: `result-browser-${String(taskNumber)}`,
    coordinatorState: "working",
    repository: options?.taskType === "other" ? false : undefined,
  });
  await updateTaskPolicy(db, seeded.taskId, {
    deliveryCode: options?.taskType === "other" ? "not_required" : "required",
    resultRequirement: "required",
    validationEffort: "off",
  });
  if (options?.olderAcceptedResult) {
    const resultId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    const resultSerial = await allocateTaskOwnedProjectSerial(db, seeded.taskId, "result");
    await db.insert(taskResults).values({
      id: resultId,
      projectId: seeded.projectId,
      taskId: seeded.taskId,
      cycle: 1,
      number: resultSerial.number,
    });
    await db.insert(resultAttempts).values({
      id: attemptId,
      projectId: seeded.projectId,
      taskId: seeded.taskId,
      cycle: 1,
      resultId,
      attemptNumber: 1,
      coordinatorAgentId: null,
      commandId: `old-result-${String(taskNumber)}`,
      summary: "Older accepted cycle",
      requestHash: "a".repeat(64),
      validationRequired: false,
      state: "accepted",
    });
    await db
      .update(taskResults)
      .set({
        currentAttemptId: attemptId,
        state: "accepted",
        acceptanceCause: "member_acceptance",
        acceptanceActorKind: "user",
        acceptanceActorId: seeded.userId,
        acceptedAt: new Date(),
      })
      .where(eq(taskResults.id, resultId));
    await db.update(taskStates).set({ cycle: 2 }).where(eq(taskStates.taskId, seeded.taskId));
  }
  const artifactId = options?.artifact ? crypto.randomUUID() : null;
  if (artifactId !== null) {
    await db.insert(artifacts).values({
      seq: 912,
      id: artifactId,
      taskId: seeded.taskId,
      type: "file",
      title: "Frozen callback artifact",
      refData: { storageKey: "private/original", revisionToken: "secret-original" },
    });
  }
  const branch = `browser-result-${String(taskNumber)}`;
  const headSha = "c".repeat(40);
  const sourceArtifactId = options?.taskType === "other" ? null : ulid();
  if (sourceArtifactId) {
    await seedVerifiedGitCoordinator(db, seeded);
    await db.update(agents).set({ branchName: branch }).where(eq(agents.id, seeded.coordinator.id));
    await db.insert(artifacts).values({
      ...(await allocateProjectArtifactSerial(db, seeded.taskId)),
      id: sourceArtifactId,
      taskId: seeded.taskId,
      agentId: seeded.coordinator.id,
      type: "commit",
      title: "Code Result head",
      refData: { branch, sha: headSha, message: "Code Result head" },
    });
  }
  const repository = sourceArtifactId
    ? ({
        kind: "repository_snapshot",
        branch,
        headSha,
        provider: "github",
        prNumber: null,
        prUrl: null,
        mergeCommitSha: null,
        providerReceipt: { state: "open" },
        sourceArtifactId,
      } as const)
    : null;
  const attempt = await commitResultSubmission(db, {
    taskId: seeded.taskId,
    projectId: seeded.projectId,
    coordinatorAgentId: seeded.coordinator.id,
    executionGeneration: 0,
    expectedCycle: options?.olderAcceptedResult ? 2 : 1,
    request: {
      commandId: `browser-result-${String(taskNumber)}`,
      summary: "First Code Result",
      include: [],
    },
    repository,
  });
  const validationRound = options?.validationRound;
  const validationId = validationRound
    ? `validation-${validationRound}-${String(taskNumber)}`
    : null;
  if (validationId !== null && validationRound !== undefined) {
    const roundId = `round-${validationRound}-${String(taskNumber)}`;
    const completed = validationRound !== "running";
    await db.insert(validationRounds).values({
      id: roundId,
      projectId: seeded.projectId,
      taskId: seeded.taskId,
      targetKind: "result",
      resultId: attempt.resultId,
      attemptId: attempt.attemptId,
      status: completed ? "settled" : "running",
      settlementReason: completed ? "all validation passes are terminal" : null,
      noticeSentAt: completed ? new Date() : null,
      settledAt: completed ? new Date() : null,
    });
    await db.insert(validations).values({
      id: validationId,
      taskId: seeded.taskId,
      projectId: sql`(SELECT project_id FROM tasks WHERE id = ${seeded.taskId})`,
      number: 20001,
      kind: "result",
      roundId,
      attemptId: attempt.attemptId,
      status: completed ? "completed" : "running",
      completedAt: completed ? new Date() : null,
    });
    if (validationRound === "blocking_findings") {
      const findingId = `finding-${String(taskNumber)}`;
      await db.insert(validationFindings).values({
        id: findingId,
        projectId: seeded.projectId,
        validationId,
        attemptId: attempt.attemptId,
        position: 0,
        severity: "BLOCKER",
        title: "Blocking validation finding",
        status: "open",
        decisionStatus: "none",
        lineageRootFindingId: findingId,
      });
    }
    await db.insert(resultValidationLinks).values({
      id: `link-${validationId}`,
      projectId: seeded.projectId,
      taskId: seeded.taskId,
      resultId: attempt.resultId,
      attemptId: attempt.attemptId,
      validationId,
      validationTaskId: seeded.taskId,
    });
    if (options?.validationRequired !== false) {
      await requireValidationForAttempt(db, attempt.attemptId);
    }
    await appendResultValidationFacts(db, {
      taskId: seeded.taskId,
      resultId: attempt.resultId,
      attemptId: attempt.attemptId,
      validationId: roundId,
      status: completed ? "settled" : "running",
    });
    await db
      .update(resultAttempts)
      .set({ validationStanding: validationRound === "running" ? "running" : null })
      .where(eq(resultAttempts.id, attempt.attemptId));
  }
  return {
    seeded,
    repository,
    attempt,
    artifactId,
    validationId,
    roundId: validationRound ? `round-${validationRound}-${String(taskNumber)}` : null,
  };
}

async function designateFixturePublication(
  db: TestDb,
  seeded: ScaffoldResult,
  attemptId: string,
  prNumber: number,
) {
  const [effect] = await db
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, seeded.taskId),
        eq(taskEffects.target, attemptId),
        eq(taskEffects.effectKind, "result_publish"),
      ),
    );
  if (!effect) throw new Error("Missing pinned publication effect");
  const payload = EFFECT_INTENT_SPECS.result_publish.payloadSchema.parse(effect.payload);
  const remote = await defaultProjectRemote(db, seeded);
  const repositoryId = remote?.forgeRepoId;
  if (!remote || !repositoryId) throw new Error("Missing verified publication fixture repository");
  const providerPullRequestId = String(prNumber);
  const providerPullRequestUrl = `${remote.repoUrl}/pull/${providerPullRequestId}`;
  const publicationId = ulid();
  const operationId = crypto.randomUUID();
  await db.transaction(async (tx) => {
    const publishedAt = new Date();
    await tx.insert(forgeSelfOperations).values({
      id: operationId,
      accountId: seeded.accountId,
      taskId: seeded.taskId,
      provider: remote.gitProvider,
      host: new URL(remote.origin).host,
      repoId: repositoryId,
      kind: "pr_open",
      ownerKey: pinnedKey("possible", operationId),
      target: payload.headBranch,
      sha: payload.submittedHeadSha,
      prEvidence: {
        projectId: seeded.projectId,
        cycle: effect.originCycle,
        repoUrl: remote.repoUrl,
        headBranch: payload.headBranch,
        baseBranch: payload.baseBranch,
        deadlineAt: publishedAt.toISOString(),
        completedAt: publishedAt.toISOString(),
        request: {
          id: providerPullRequestId,
          number: prNumber,
          url: providerPullRequestUrl,
          sourceRepositoryId: repositoryId,
          targetRepositoryId: repositoryId,
        },
      },
    });
    await tx.insert(resultAttemptPublications).values({
      id: publicationId,
      projectId: payload.projectId,
      taskId: payload.taskId,
      resultId: payload.resultId,
      attemptId: payload.attemptId,
      primaryItemId: payload.primaryItemId,
      provider: payload.provider,
      providerPullRequestId,
      providerPullRequestNumber: prNumber,
      providerPullRequestUrl,
      baseBranch: payload.baseBranch,
      headBranch: payload.headBranch,
      submittedHeadSha: payload.submittedHeadSha,
      publicationCommandId: payload.publicationCommandId,
    });
    await tx
      .update(taskEffects)
      .set({
        state: "succeeded",
        attemptState: "acked",
        lastError: null,
        resultPublishStage: "finalize",
        resultPublishCallStartedAt: publishedAt,
        resultPublishCallCompletedAt: publishedAt,
        resultPublishProviderPullRequestId: providerPullRequestId,
        resultPublishProviderPullRequestNumber: prNumber,
        resultPublishProviderPullRequestUrl: providerPullRequestUrl,
      })
      .where(eq(taskEffects.id, effect.id));
  });
  return publicationId;
}

async function fixtureProjectPin(db: TestDb, project: ScaffoldResult) {
  const remote = await defaultProjectRemote(db, project);
  if (!remote) throw new Error("Missing fixture repository");
  return { remoteId: remote.id, baseBranch: remote.defaultBranch };
}

async function seedRepositoryCodeResult(
  db: TestDb,
  taskNumber: number,
  options: {
    designate?: boolean;
    publicationDelaySeconds?: number;
    goal?: boolean;
    /** Include a task document saved twice; the attempt freezes its second revision. */
    document?: boolean;
    /** Native create proposals the coordinator makes in cycle 1; the attempt includes them. */
    proposals?: number;
    /** Native create proposals the coordinator makes in cycle 1 that the attempt leaves out. */
    leftOutProposals?: number;
    /** A content-changing proposal on a Slack Canvas-bound document; the attempt includes it. */
    providerProposal?: boolean;
  } = {},
) {
  const seeded = await scaffoldTask(db, {
    withWorker: false,
    taskNumber,
    taskSlug: `repository-result-${String(taskNumber)}`,
    coordinatorState: "working",
  });
  const human = { projectId: seeded.projectId, userId: seeded.userId };
  const created = options.document
    ? await createDocumentAsHuman(db, human, {
        placement: "task",
        taskId: seeded.taskId,
        title: "Frozen notes",
        kind: "general",
        body: "First revision.",
        rationale: "Seed a frozen Result document.",
      })
    : null;
  const saved = created
    ? await saveDocumentAsHuman(db, human, {
        documentId: created.id,
        version: created.version,
        title: "Frozen notes",
        kind: "general",
        body: "Second revision.",
        rationale: "Advance the document before submission.",
      })
    : null;
  const branch = `repository-result-${String(taskNumber)}`;
  const headSha = "c".repeat(40);
  await updateTaskPolicy(db, seeded.taskId, {
    kind: options.goal ? "goal" : "regular",
    deliveryCode: "required",
    resultRequirement: "required",
    validationEffort: "off",
  });
  await seedVerifiedGitCoordinator(db, seeded);
  await db.update(agents).set({ branchName: branch }).where(eq(agents.id, seeded.coordinator.id));
  const sourceArtifactId = ulid();
  await db.insert(artifacts).values({
    seq: 913,
    id: sourceArtifactId,
    projectId: seeded.projectId,
    taskId: seeded.taskId,
    agentId: seeded.coordinator.id,
    type: "commit",
    title: "Repository Result head",
    refData: { branch, sha: headSha, message: "Repository Result head" },
  });
  if (options.goal) {
    await db
      .update(taskStates)
      .set({ phase: "assess", assessMode: "deliverable" })
      .where(eq(taskStates.taskId, seeded.taskId));
  }
  const session = buildMcpSession(seeded, "coordinator");
  const proposals: { id: string; documentId: string; resultRef: string }[] = [];
  const leftOutProposals: typeof proposals = [];
  const proposalCount = (options.proposals ?? 0) + (options.leftOutProposals ?? 0);
  for (let index = 1; index <= proposalCount; index++) {
    const title = `Carried notes ${String(index)}`;
    const proposal = await createDocumentProposal(
      db,
      session,
      {
        title,
        kind: "general",
        body: `# ${title}\n\nMerged content ${String(index)}.`,
        rationale: "Record notes with the repository Result.",
      },
      documentProposalMutationCommand(session, "create_document", index),
    );
    const [row] = await db
      .select({ id: documentProposals.id, documentId: documentProposals.documentId })
      .from(documentProposals)
      .where(and(eq(documentProposals.taskId, seeded.taskId), eq(documentProposals.title, title)));
    if (!row) throw new Error("Repository Result proposal missing");
    (index <= (options.proposals ?? 0) ? proposals : leftOutProposals).push({
      ...row,
      resultRef: proposal.result_ref,
    });
  }
  const provider = options.providerProposal
    ? await seedProviderProposal(
        db,
        seeded,
        seeded,
        // No binding runtime: the coordinator's own runtime serves the task.
        await seedSlackIntegration(db, seeded, { binding: { runtimeId: null } }),
        1,
        { body: "## Base 1\n\nApplied by the repair replacement." },
      )
    : null;
  const attempt = await commitResultSubmission(db, {
    taskId: seeded.taskId,
    projectId: seeded.projectId,
    coordinatorAgentId: seeded.coordinator.id,
    executionGeneration: 0,
    expectedCycle: 1,
    ...(options.publicationDelaySeconds === undefined
      ? {}
      : { publicationDelaySeconds: options.publicationDelaySeconds }),
    request: {
      commandId: `repository-result-${String(taskNumber)}`,
      summary: "Repository Code Result",
      include: [
        ...(saved ? [saved.resultRef] : []),
        ...proposals.map((proposal) => proposal.resultRef),
        ...(provider ? [provider.resultRef] : []),
      ],
    },
    repository: {
      kind: "repository_snapshot",
      branch,
      headSha,
      provider: "github",
      prNumber: null,
      prUrl: null,
      mergeCommitSha: null,
      providerReceipt: { state: "open" },
      sourceArtifactId,
    },
  });
  const publicationId =
    options.designate === false
      ? null
      : await designateFixturePublication(db, seeded, attempt.attemptId, 91);
  return {
    seeded,
    attempt,
    publicationId,
    document: created ? { id: created.id, firstRevisionId: created.revision.id } : null,
    proposals,
    leftOutProposals,
    provider,
  };
}

/**
 * A Result carrying one native create proposal, on a Slack task unless
 * `slack: false`. With `repository`, the primary item is a designated
 * repository snapshot and the proposal rides along, so acceptance goes
 * through accept-and-merge.
 */
async function seedProposalResult(
  db: TestDb,
  taskNumber: number,
  options: { slack?: boolean; repository?: boolean } = {},
) {
  const repository = options.repository === true;
  const seeded = await scaffoldTask(db, {
    withWorker: false,
    taskNumber,
    taskSlug: `proposal-result-${String(taskNumber)}`,
    coordinatorState: "working",
    repository: repository ? undefined : false,
  });
  const branch = `proposal-result-${String(taskNumber)}`;
  const headSha = "c".repeat(40);
  await updateTaskPolicy(db, seeded.taskId, {
    deliveryCode: repository ? "required" : "not_required",
    resultRequirement: "required",
    validationEffort: "off",
  });
  if (options.slack !== false) {
    const slack = await seedSlackIntegration(db, seeded);
    await db.insert(taskChannels).values({
      taskId: seeded.taskId,
      provider: "slack",
      kind: "thread",
      logicalKey: "slack:proposal-review",
      coordinates: {
        installationId: slack.integration.id,
        channel: "CPROPOSAL",
        thread_ts: "1700000000.000001",
      },
      accessRevision: slack.integration.accessRevision,
      bindingRevision: slack.binding.bindingRevision,
    });
  }
  const session = buildMcpSession(seeded, "coordinator");
  const proposal = await createDocumentProposal(
    db,
    session,
    {
      title: "Launch notes",
      kind: "general",
      body: "# Launch notes\n\nAccepted content.",
      rationale: "Record the launch notes.",
    },
    documentProposalMutationCommand(session, "create_document", 1),
  );
  let sourceArtifactId: string | null = null;
  if (repository) {
    await seedVerifiedGitCoordinator(db, seeded);
    await db.update(agents).set({ branchName: branch }).where(eq(agents.id, seeded.coordinator.id));
    sourceArtifactId = ulid();
    await db.insert(artifacts).values({
      seq: 914,
      id: sourceArtifactId,
      projectId: seeded.projectId,
      taskId: seeded.taskId,
      agentId: seeded.coordinator.id,
      type: "commit",
      title: "Proposal Result head",
      refData: { branch, sha: headSha, message: "Proposal Result head" },
    });
  }
  const attempt = await commitResultSubmission(db, {
    taskId: seeded.taskId,
    projectId: seeded.projectId,
    coordinatorAgentId: seeded.coordinator.id,
    executionGeneration: 0,
    expectedCycle: 1,
    request: {
      commandId: `proposal-result-${String(taskNumber)}`,
      summary: "Result with a document proposal",
      include: [proposal.result_ref],
    },
    repository:
      repository && sourceArtifactId !== null
        ? {
            kind: "repository_snapshot",
            branch,
            headSha,
            provider: "github",
            prNumber: null,
            prUrl: null,
            mergeCommitSha: null,
            providerReceipt: { state: "open" },
            sourceArtifactId,
          }
        : null,
  });
  const items = await db
    .select()
    .from(resultItems)
    .where(eq(resultItems.attemptId, attempt.attemptId));
  const proposalItem = items.find((item) => item.registeredType === "document_proposal");
  if (!proposalItem?.documentId) throw new Error("document proposal item missing");
  const publicationId = repository
    ? await designateFixturePublication(db, seeded, attempt.attemptId, 92)
    : null;
  return {
    seeded,
    attempt,
    publicationId,
    documentId: proposalItem.documentId,
    branch,
    headSha,
  };
}

async function publicationFor(
  db: TestDb,
  fixture: { seeded: ScaffoldResult; attempt: { resultId: string; attemptId: string } },
  requestNonce: string,
) {
  const [sourceTask] = await db.select().from(tasks).where(eq(tasks.id, fixture.seeded.taskId));
  expect(sourceTask).not.toHaveProperty("integrationId");
  const choices = await prepareResultDocumentPublicationChoices(db, "slack", {
    taskId: fixture.seeded.taskId,
    resultId: fixture.attempt.resultId,
    attemptId: fixture.attempt.attemptId,
    authenticatedSurface: { kind: "web", actorUserId: fixture.seeded.userId },
    requestNonce,
  });
  expect(choices).toHaveLength(1);
  const selected = choices[0];
  if (!selected) throw new Error("missing immutable publication choice");
  return selected.documentPublication;
}

async function acceptActionFor(db: TestDb, taskId: string, attemptId: string) {
  const state = await resolveTaskState(db, taskId);
  const action = state?.availableActions.find(
    (candidate) =>
      candidate.kind === "accept_deliverable" &&
      candidate.ownerKind === "result" &&
      candidate.ownerId === attemptId,
  );
  if (!action) throw new Error("Result acceptance action missing");
  return toTaskAvailableAction(action);
}

function mockMergingProvider(input: { branch: string; headSha: string; mergeSha: string }) {
  const open = {
    id: "92",
    number: 92,
    state: "open" as const,
    webUrl: "https://github.com/o/r/pull/92",
    sourceRepositoryId: "123",
    targetRepositoryId: "123",
    targetBranch: "main",
    mergeable: true,
    headBranch: input.branch,
    headSha: input.headSha,
    mergeCommitSha: null,
  };
  const mergePullRequest = vi
    .fn()
    .mockResolvedValue({ ...open, state: "merged" as const, mergeCommitSha: input.mergeSha });
  vi.mocked(pinnedProvider).mockReturnValue({
    getPullRequestStatus: vi.fn().mockResolvedValue(open),
    mergePullRequest,
  } as never);
  return mergePullRequest;
}

async function seedGoalParentResult(db: TestDb, taskNumber: number) {
  const seeded = await scaffoldTask(db, {
    withWorker: false,
    taskNumber,
    taskSlug: `goal-parent-result-${String(taskNumber)}`,
    coordinatorState: "working",
    repository: false,
  });
  await updateTaskPolicy(db, seeded.taskId, {
    kind: "goal",
    deliveryCode: "not_required",
    resultRequirement: "required",
    validationEffort: "off",
  });
  await db
    .update(taskStates)
    .set({ phase: "assess", assessMode: "deliverable" })
    .where(eq(taskStates.taskId, seeded.taskId));
  const attempt = await commitResultSubmission(db, {
    taskId: seeded.taskId,
    projectId: seeded.projectId,
    coordinatorAgentId: seeded.coordinator.id,
    executionGeneration: 0,
    expectedCycle: 1,
    request: {
      commandId: `goal-parent-result-${String(taskNumber)}`,
      summary: "Goal parent Result",
      include: [],
    },
    repository: null,
  });
  return { seeded, attempt };
}

async function renderedResultReviewTarget(
  db: TestDb,
  taskId: string,
  resultId: string,
  attemptId: string,
) {
  const state = await resolveTaskState(db, taskId);
  const action = state?.availableActions.find(
    (candidate) =>
      candidate.kind === "reject_deliverable" &&
      candidate.ownerKind === "result" &&
      candidate.ownerId === attemptId,
  );
  const acceptAction = state?.availableActions.find(
    (candidate) =>
      candidate.kind === "accept_deliverable" &&
      candidate.ownerKind === "result" &&
      candidate.ownerId === attemptId,
  );
  if (!state || !action) throw new Error("Result review actions missing");
  return {
    resultId,
    attemptId,
    action: toTaskAvailableAction(action),
    acceptAction: acceptAction ? toTaskAvailableAction(acceptAction) : undefined,
  };
}

describe("exact-reference Result publication admission", () => {
  it.each(["account", "project"] as const)(
    "commits no Publish preparation if %s deletion starts during destination lookup",
    async (scope) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const seeded = await seedSlackReviewFixture(db, {});
        const client = createFakeSlackClient();
        const info = client.conversationsInfo.bind(client);
        let observed = false;
        client.conversationsInfo = async (...args) => {
          observed = true;
          if (scope === "account")
            await db
              .update(accounts)
              .set({ deletionStartedAt: new Date() })
              .where(eq(accounts.id, seeded.task.accountId));
          else
            await db
              .update(projects)
              .set({ canvasDeletionStartedAt: new Date() })
              .where(eq(projects.id, seeded.task.projectId));
          return info(...args);
        };
        setSlackRoutingClientFactory(() => client);
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, seeded.task));
        await expect(
          caller.prepareResultDocumentPublication({
            projectId: seeded.task.projectId,
            taskId: seeded.task.taskId,
            resultId: seeded.submitted.resultId,
            attemptId: seeded.submitted.attemptId,
            provider: "slack",
            requestNonce: "deletion-during-lookup",
          }),
        ).rejects.toThrow();
        expect(observed).toBe(true);
        expect(await db.select().from(slackCanvasPublishRequests)).toEqual([]);
        expect(await db.select().from(slackCanvasPublicationDocuments)).toEqual([]);
      } finally {
        setSlackRoutingClientFactory();
        await destroyTestDatabase(pglite);
      }
    },
  );

  async function fixture(db: TestDb) {
    const seeded = await seedSlackReviewFixture(db, {});
    const target = { seeded: seeded.task, attempt: seeded.submitted };
    const documentPublication = await publicationFor(db, target, "strict-publication");
    const action = await acceptActionFor(db, seeded.task.taskId, seeded.submitted.attemptId);
    const member = {
      taskId: seeded.task.taskId,
      resultId: seeded.submitted.resultId,
      attemptId: seeded.submitted.attemptId,
      actorUserId: seeded.task.userId,
      commandId: "strict-publication-accept",
      action,
    };
    const browser = {
      projectId: seeded.task.projectId,
      taskId: member.taskId,
      resultId: member.resultId,
      attemptId: member.attemptId,
      commandId: member.commandId,
      action,
    };
    const wire = {
      taskId: member.taskId,
      resultId: member.resultId,
      attemptId: member.attemptId,
      actor: { kind: "user" as const, id: member.actorUserId },
      decision: "accept" as const,
      commandId: member.commandId,
    };
    return {
      ...seeded,
      documentPublication,
      member,
      browser,
      wire,
      caller: taskOrchestrationRouter.createCaller(buildCtx(db, seeded.task)),
    };
  }

  async function expectUnconsumed(db: TestDb, f: Awaited<ReturnType<typeof fixture>>) {
    expect(
      await db
        .select()
        .from(resultReviews)
        .where(eq(resultReviews.attemptId, f.submitted.attemptId)),
    ).toEqual([]);
    expect(await db.select().from(canvasSyncRequests)).toEqual([]);
    expect(await db.select().from(integrationDisclosureGrants)).toEqual([]);
    expect(
      (
        await db
          .select()
          .from(slackCanvasPublishRequests)
          .where(eq(slackCanvasPublishRequests.id, f.documentPublication.requestId))
      )[0],
    ).toMatchObject({ consumedAt: null, consumedCommandId: null, consumedActorUserId: null });
  }

  it("freezes Accept and close on the acceptance wire and refuses it beside any other decision", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      expect(serializeResultAcceptance({ ...f.wire, closeTask: true }).closeTask).toBe(true);
      expect(serializeResultAcceptance(f.wire)).not.toHaveProperty("closeTask");
      expect(resultAcceptanceWireSchema.safeParse({ ...f.wire, closeTask: false }).success).toBe(
        false,
      );
      for (const decision of ["approve", "accept_and_merge"] as const)
        await expect(
          f.caller.reviewResult({ ...f.browser, decision, closeTask: true }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        f.caller.reviewResult({
          ...f.browser,
          decision: "accept_and_publish",
          documentPublication: f.documentPublication,
          closeTask: true,
        } as never),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expectUnconsumed(db, f);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rechecks stale Slack admissions, restores enabled bindings and refuses a withdrawn frozen Publish", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      const channel = async () => {
        const [row] = await db
          .select()
          .from(taskChannels)
          .where(eq(taskChannels.id, f.card.channelId));
        if (!row) throw new Error("Slack channel missing");
        return row;
      };
      const recheck = async () =>
        readSlackTaskChannelAuthorization(db, {
          accountId: f.task.accountId,
          projectId: f.task.projectId,
          channel: await channel(),
        });
      // A directory edit in another project advances the installation revision.
      const other = await scaffoldTask(db, {
        accountId: f.task.accountId,
        userId: f.task.userId,
        taskNumber: 991,
        taskSlug: "unrelated-directory",
        withWorker: false,
      });
      await db
        .insert(accountIntegrationProjects)
        .values({
          accountIntegrationId: f.slack.integration.id,
          accountId: f.task.accountId,
          projectId: other.projectId,
        })
        .onConflictDoNothing();
      await db
        .update(accountIntegrations)
        .set({ accessRevision: sql`access_revision + 1` })
        .where(eq(accountIntegrations.id, f.slack.integration.id));
      expect(await recheck()).not.toBeNull();
      expect((await channel()).accessRevision).toBe(f.slack.integration.accessRevision + 1);
      await db
        .update(projectIntegrations)
        .set({
          disabledAt: new Date(),
          disabledReason: "disconnected",
          bindingRevision: sql`binding_revision + 1`,
        })
        .where(eq(projectIntegrations.id, f.slack.binding.id));
      expect(await recheck()).toBeNull();
      await db
        .update(projectIntegrations)
        .set({ disabledAt: null, disabledReason: null, bindingRevision: sql`binding_revision + 1` })
        .where(eq(projectIntegrations.id, f.slack.binding.id));
      expect(await recheck()).not.toBeNull();
      const fresh = await publicationFor(
        db,
        { seeded: f.task, attempt: f.submitted },
        "before-withdrawal",
      );
      const accessDemandBeforeWithdrawal = await db.select().from(canvasSyncRequests);
      expect(
        accessDemandBeforeWithdrawal.every(
          (request) => request.access && request.publicationRequestId === null,
        ),
      ).toBe(true);
      await db
        .update(accountIntegrations)
        .set({ accessMode: "selected_projects", accessRevision: sql`access_revision + 1` })
        .where(eq(accountIntegrations.id, f.slack.integration.id));
      await db
        .delete(accountIntegrationProjects)
        .where(
          and(
            eq(accountIntegrationProjects.accountIntegrationId, f.slack.integration.id),
            eq(accountIntegrationProjects.projectId, f.task.projectId),
          ),
        );
      expect(await recheck()).toBeNull();
      await expect(
        acceptResultAsMember(db, { ...f.member, documentPublication: fresh }),
      ).rejects.toThrow(/publication|authority|confirmation/i);
      expect(await db.select().from(resultReviews)).toEqual([]);
      expect(await db.select().from(canvasSyncRequests)).toEqual(accessDemandBeforeWithdrawal);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["github", "gitlab", "webhook", "schedule", "user"] as const)(
    "publishes a %s-origin task to a Result-unchecked attached Slack destination without a disclosure grant",
    async (source) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedSlackReviewFixture(db, {});
        await db.update(tasks).set({ source }).where(eq(tasks.id, f.task.taskId));
        if (source === "github" || source === "gitlab") {
          const { forgeAuthority } = await import("../helpers/forge-routing");
          const { forgeConnectionKey } = await import("@/server/integrations/forge/contracts");
          const authority = {
            ...forgeAuthority(source),
            accountId: f.task.accountId,
            config: { via: "pat" as const, projectId: f.task.projectId },
          };
          const logicalKey = `origin:${source}`;
          await db
            .update(tasks)
            .set({ integrationOriginChannelKey: logicalKey })
            .where(eq(tasks.id, f.task.taskId));
          await db.insert(taskChannels).values({
            taskId: f.task.taskId,
            provider: source,
            kind: "issue_comment",
            logicalKey,
            coordinates: {
              connectionKey: forgeConnectionKey(source, authority.config),
              host: authority.repository.host,
              repoId: authority.repository.id,
              repoPath: authority.repository.fullPath,
              targetKind: "issue",
              number: 12,
              confidential: false,
              authority,
            },
          });
        }
        await db
          .update(taskChannels)
          .set({ result: false })
          .where(eq(taskChannels.id, f.card.channelId));
        const documentPublication = await publicationFor(
          db,
          { seeded: f.task, attempt: f.submitted },
          `origin-${source}`,
        );
        await acceptResultAsMember(db, {
          taskId: f.task.taskId,
          resultId: f.submitted.resultId,
          attemptId: f.submitted.attemptId,
          actorUserId: f.task.userId,
          commandId: `publish-${source}`,
          action: await acceptActionFor(db, f.task.taskId, f.submitted.attemptId),
          documentPublication,
        });
        expect(await db.select().from(integrationDisclosureGrants)).toEqual([]);
        expect((await db.select().from(slackCanvasPublishRequests))[0]).toMatchObject({
          id: documentPublication.requestId,
          consumedCommandId: `publish-${source}`,
          selectedDestinationTaskChannelId: f.card.channelId,
        });
        expect(await db.select().from(canvasSyncRequests)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ publicationRequestId: documentPublication.requestId }),
          ]),
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([
    [true, false],
    [false, false],
    [true, true],
    [false, true],
  ] as const)(
    "rejects legacy boolean %s with ref present=%s at router, member, core and frozen-wire seams",
    async (value, withRef) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await fixture(db);
        const legacy = {
          publishToCanvas: value,
          ...(withRef ? { documentPublication: f.documentPublication } : {}),
        };
        expect(resultAcceptanceWireSchema.safeParse({ ...f.wire, ...legacy }).success).toBe(false);
        expect(() => serializeResultAcceptance({ ...f.wire, ...legacy })).toThrow();
        await expect(
          f.caller.reviewResult({
            ...f.browser,
            decision: "accept_and_publish",
            ...legacy,
          } as never),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await expect(acceptResultAsMember(db, { ...f.member, ...legacy })).rejects.toThrow(
          /publication reference/i,
        );
        await expect(acceptResultAttempt(db, { ...f.wire, ...legacy })).rejects.toThrow(
          /publication reference/i,
        );
        await expectUnconsumed(db, f);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([
    "accept",
    "accept_and_merge",
    "accept_and_publish",
    "accept_merge_and_publish",
  ] as const)("requires the exact schema branch for %s", async (decision) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      const plain = decision === "accept" || decision === "accept_and_merge";
      await expect(
        f.caller.reviewResult({
          ...f.browser,
          decision,
          ...(plain ? { documentPublication: f.documentPublication } : {}),
        } as Parameters<typeof f.caller.reviewResult>[0]),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expectUnconsumed(db, f);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["malformed", "extra_field", "wrong_provider", "missing_request"] as const)(
    "rejects %s references before acceptance or consumption",
    async (variant) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await fixture(db);
        const ref =
          variant === "malformed"
            ? { provider: "slack", requestId: "not-a-uuid" }
            : variant === "extra_field"
              ? { ...f.documentPublication, audience: "another-channel" }
              : variant === "wrong_provider"
                ? { ...f.documentPublication, provider: "unregistered-test-provider" }
                : { ...f.documentPublication, requestId: crypto.randomUUID() };
        if (variant === "malformed" || variant === "extra_field")
          expect(
            resultAcceptanceWireSchema.safeParse({ ...f.wire, documentPublication: ref }).success,
          ).toBe(false);
        await expect(
          f.caller.reviewResult({
            ...f.browser,
            decision: "accept_and_publish",
            documentPublication: ref,
          } as never),
        ).rejects.toThrow();
        await expectUnconsumed(db, f);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("refuses a frozen Publish when its attached destination loses current binding access", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      await db
        .update(projectIntegrations)
        .set({
          disabledAt: new Date(),
          disabledReason: "access_revoked",
          bindingRevision: sql`${projectIntegrations.bindingRevision} + 1`,
        })
        .where(eq(projectIntegrations.id, f.slack.binding.id));
      await expect(
        acceptResultAsMember(db, {
          ...f.member,
          documentPublication: f.documentPublication,
        }),
      ).rejects.toThrow(/publication|confirmation|authority/i);
      await expectUnconsumed(db, f);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("expires an unconsumed real draft after fifteen database-clock minutes without arming publication", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      const [draft] = await db
        .select()
        .from(slackCanvasPublishRequests)
        .where(eq(slackCanvasPublishRequests.id, f.documentPublication.requestId));
      expect(draft).toBeDefined();
      expect((draft?.expiresAt.getTime() ?? 0) - (draft?.createdAt.getTime() ?? 0)).toBe(
        15 * 60 * 1000,
      );
      await expectUnconsumed(db, f);
      await db
        .update(slackCanvasPublishRequests)
        .set({ expiresAt: sql`CURRENT_TIMESTAMP - interval '1 millisecond'` })
        .where(eq(slackCanvasPublishRequests.id, f.documentPublication.requestId));
      await expect(
        acceptResultAsMember(db, { ...f.member, documentPublication: f.documentPublication }),
      ).rejects.toThrow(/publication|confirmation/i);
      await expectUnconsumed(db, f);
      await expect(
        f.caller.reviewResult({ ...f.browser, decision: "accept" }),
      ).resolves.toMatchObject({ decision: "accept" });
      expect(
        (
          await db
            .select()
            .from(resultReviews)
            .where(eq(resultReviews.attemptId, f.submitted.attemptId))
        )[0]?.documentPublication,
      ).toBeNull();
      expect(await db.select().from(canvasSyncRequests)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("persists the original member's exact ref, rejects changed-ref command reuse and replays after expiry and destination closure", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      const other = await publicationFor(
        db,
        { seeded: f.task, attempt: f.submitted },
        "second-frozen-choice",
      );
      const input = { ...f.member, documentPublication: f.documentPublication };
      expect(
        resultAcceptanceWireSchema.parse({ ...f.wire, documentPublication: f.documentPublication })
          .documentPublication,
      ).toEqual(f.documentPublication);
      const frozen = serializeResultAcceptance({
        ...f.wire,
        documentPublication: f.documentPublication,
        expectedRevision: undefined,
      });
      expect(frozen.documentPublication).toEqual(f.documentPublication);
      expect(frozen).not.toHaveProperty("expectedRevision");
      const branchFence = {
        taskId: f.task.taskId,
        coordinatorAgentId: f.task.coordinator.id,
        executionGeneration: 1,
        branch: "feature/memory",
        headSha: "a".repeat(40),
        revision: 1,
        freezeToken: "frozen-memory-owner",
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      const goalFrozen = serializeResultAcceptance({
        ...f.wire,
        goalAcceptance: {
          goalTaskId: "owning-goal",
          goalieProcess: { executionGeneration: 1, spawnIncarnationId: "goal-spawn" },
          acceptedHeadSha: branchFence.headSha,
          mergeSha: "b".repeat(40),
          branchFence,
        },
      });
      expect(goalFrozen.goalAcceptance?.branchFence).toEqual({
        taskId: branchFence.taskId,
        coordinatorAgentId: branchFence.coordinatorAgentId,
        executionGeneration: branchFence.executionGeneration,
        branch: branchFence.branch,
        headSha: branchFence.headSha,
        revision: branchFence.revision,
        freezeToken: branchFence.freezeToken,
      });
      await expect(acceptResultAsMember(db, input)).resolves.toMatchObject({
        decision: "accept",
        replayed: false,
      });
      const [review] = await db
        .select()
        .from(resultReviews)
        .where(eq(resultReviews.attemptId, f.submitted.attemptId));
      expect(review).toMatchObject({
        actorUserId: f.task.userId,
        documentPublication: f.documentPublication,
        state: "committed",
      });
      const [consumed] = await db
        .select()
        .from(slackCanvasPublishRequests)
        .where(eq(slackCanvasPublishRequests.id, f.documentPublication.requestId));
      expect(consumed).toMatchObject({
        consumedActorUserId: f.task.userId,
        consumedCommandId: f.member.commandId,
      });
      expect(consumed?.consumedAt).toBeInstanceOf(Date);
      await expect(
        acceptResultAsMember(db, { ...input, documentPublication: other }),
      ).rejects.toThrow(/different|conflict/i);
      await db
        .update(slackCanvasPublishRequests)
        .set({ expiresAt: sql`CURRENT_TIMESTAMP - interval '1 minute'` })
        .where(eq(slackCanvasPublishRequests.id, f.documentPublication.requestId));
      await db
        .update(taskChannels)
        .set({ status: "closed" })
        .where(eq(taskChannels.id, f.card.channelId));
      await expect(acceptResultAsMember(db, input)).resolves.toMatchObject({
        decision: "accept",
        replayed: true,
      });
      expect(
        await db
          .select()
          .from(resultReviews)
          .where(eq(resultReviews.attemptId, f.submitted.attemptId)),
      ).toHaveLength(1);
      expect(await db.select().from(canvasSyncRequests)).toHaveLength(1);
      expect(
        (
          await db
            .select()
            .from(slackCanvasPublishRequests)
            .where(eq(slackCanvasPublishRequests.id, other.requestId))
        )[0]?.consumedAt,
      ).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("publishes from a DM without a disclosure grant and keeps ordinary Share exact-revision scoped", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedSlackReviewFixture(db, { privateOrigin: true });
      const [destination] = await db
        .insert(taskChannels)
        .values({
          taskId: f.task.taskId,
          provider: "slack",
          kind: "thread",
          logicalKey: "slack:public-consent",
          coordinates: {
            installationId: f.slack.integration.id,
            channel: "CPUBLIC",
            thread_ts: "1700000001.000001",
          },
          accessRevision: f.slack.integration.accessRevision,
          bindingRevision: f.slack.binding.bindingRevision,
        })
        .returning();
      if (!destination) throw new Error("missing public destination");
      const [sourceTask] = await db.select().from(tasks).where(eq(tasks.id, f.task.taskId));
      expect(sourceTask).not.toHaveProperty("integrationId");
      expect(sourceTask?.integrationOriginChannelKey).toEqual(expect.any(String));
      const choices = await prepareResultDocumentPublicationChoices(db, "slack", {
        taskId: f.task.taskId,
        resultId: f.submitted.resultId,
        attemptId: f.submitted.attemptId,
        authenticatedSurface: { kind: "web", actorUserId: f.task.userId },
        requestNonce: "lineage-consent",
      });
      const choice = choices.find((row) => row.label.includes("CPUBLIC"));
      if (!choice) throw new Error("missing public immutable choice");
      expect(choice.confirmationText).toContain("Later edits stay in sync.");
      expect(await db.select().from(integrationDisclosureGrants)).toEqual([]);
      await acceptResultAsMember(db, {
        taskId: f.task.taskId,
        resultId: f.submitted.resultId,
        attemptId: f.submitted.attemptId,
        actorUserId: f.task.userId,
        commandId: "consume-lineage-consent",
        action: await acceptActionFor(db, f.task.taskId, f.submitted.attemptId),
        documentPublication: choice.documentPublication,
      });
      expect(await db.select().from(integrationDisclosureGrants)).toEqual([]);
      const ordinary = await db.transaction((tx) =>
        createDisclosureGrant(tx, {
          taskId: f.task.taskId,
          ownerUserId: f.task.userId,
          sourceChannelId: f.card.channelId,
          generation: 1,
          purpose: "result",
          target: { kind: "result_attempt", id: f.submitted.attemptId, revision: "1" },
          coveredEntities: [],
          destinationChannelIds: [destination.id],
          idempotencyKey: "ordinary-exact-share",
        }),
      );
      expect(ordinary.scope).toEqual({ kind: "exact_revision" });
      await expect(
        db.transaction((tx) =>
          authorizeDisclosureEnqueue(
            tx,
            { grantId: ordinary.id, generation: ordinary.generation },
            f.task.taskId,
            destination.id,
          ),
        ),
      ).resolves.toBeUndefined();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("browser Result review ingress", () => {
  it("keeps the current Result owner when a validation retry is unavailable", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // An attempt still owing its deferred automatic round refuses retries
      // (auto-validation.test.ts); this one has no automatic round.
      const { seeded, attempt } = await seedCodeResult(db, 2180, { taskType: "other" });
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, seeded));

      await expect(
        caller.retryResultValidation({
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          resultId: attempt.resultId,
          attemptId: attempt.attemptId,
          commandId: "retry-unavailable-validation",
        }),
      ).resolves.toEqual({ ok: true, status: "unavailable", validationId: null });

      const [owner] = await db
        .select({
          currentAttemptId: taskResults.currentAttemptId,
          validationStanding: resultAttempts.validationStanding,
        })
        .from(taskResults)
        .innerJoin(resultAttempts, eq(resultAttempts.id, taskResults.currentAttemptId))
        .where(eq(taskResults.id, attempt.resultId));
      expect(owner).toEqual({
        currentAttemptId: attempt.attemptId,
        validationStanding: "unavailable",
      });
      expect(
        await db
          .select()
          .from(resultValidationLinks)
          .where(eq(resultValidationLinks.attemptId, attempt.attemptId)),
      ).toHaveLength(0);
      expect(
        (await resolveTaskState(db, seeded.taskId))?.availableActions.some(
          (candidate) =>
            candidate.kind === "accept_deliverable" && candidate.ownerId === attempt.attemptId,
        ),
      ).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("offers no member completion and refuses a legacy complete_task command", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "created",
        taskNumber: 2189,
        taskSlug: "member-complete-before-start",
      });
      await updateTaskPolicy(db, seeded.taskId, {
        kind: "regular",
        autonomous: true,
        deliveryCode: "not_required",
        resultRequirement: "required",
      });
      const state = await resolveTaskState(db, seeded.taskId);
      if (!state) throw new Error("member completion state missing");
      expect(state.availableActions.map((action) => action.kind)).not.toContain("complete_task");
      const eventsBefore = await db
        .select({ id: events.id })
        .from(events)
        .where(eq(events.taskId, seeded.taskId));
      await expect(
        taskOrchestrationRouter.createCaller(buildCtx(db, seeded)).reviewResult({
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          commandId: "legacy-member-completion",
          action: { kind: "complete_task", ownerKind: "task", ownerId: null },
        } as never),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(
        await db.select().from(taskResults).where(eq(taskResults.taskId, seeded.taskId)),
      ).toHaveLength(0);
      expect(
        await db.select({ id: events.id }).from(events).where(eq(events.taskId, seeded.taskId)),
      ).toHaveLength(eventsBefore.length);
      expect(await resolveTaskState(db, seeded.taskId)).toMatchObject({ phase: state.phase });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("turns review comments into changes_requested and permits resubmission", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { seeded, attempt, repository } = await seedCodeResult(db, 2190);
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, seeded));
      const renderedTarget = await renderedResultReviewTarget(
        db,
        seeded.taskId,
        attempt.resultId,
        attempt.attemptId,
      );
      const resultReview = {
        resultId: renderedTarget.resultId,
        attemptId: renderedTarget.attemptId,
        action: renderedTarget.action,
      };
      expect(renderedTarget.acceptAction).toMatchObject({
        kind: "accept_deliverable",
        ownerId: attempt.attemptId,
      });
      await expect(
        caller.submitReviewComments({
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          commandId: "browser-comments-missing-result-witness",
          scope: "task",
          comments: [],
          feedback: "This must not resolve the current Result implicitly.",
        }),
      ).rejects.toThrow(/Exact rendered Result review target is required/);
      const request = {
        projectId: seeded.projectId,
        taskId: seeded.taskId,
        commandId: "browser-comments-attempt-a",
        resultReview,
        scope: "task" as const,
        comments: [{ file: "src/a.ts", line: 4, side: "new" as const, body: "Guard this." }],
        feedback: "Revise the Code Result before resubmitting.",
      };
      // Line comments anchor to the new side only.
      const oldSide = {
        ...request.comments[0],
        side: "old",
      } as never;
      await expect(
        caller.submitReviewComments({
          ...request,
          commandId: "browser-comments-old-side",
          comments: [oldSide],
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(caller.submitReviewComments(request)).resolves.toMatchObject({
        decision: "changes_requested",
        replayed: false,
      });

      const eventCount = await db
        .select()
        .from(events)
        .where(eq(events.eventType, "UserDiffComments"));
      // The transcript's copy of the comments rides on the audit row.
      expect(eventCount[0]?.payload).toMatchObject({
        type: "UserDiffComments",
        commandId: request.commandId,
        resultId: attempt.resultId,
        attemptId: attempt.attemptId,
        commentCount: 1,
        feedback: "Revise the Code Result before resubmitting.",
        comments: [{ file: "src/a.ts", line: 4, side: "new", body: "Guard this." }],
      });
      const inputCount = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, seeded.taskId));
      await expect(caller.submitReviewComments(request)).resolves.toMatchObject({
        decision: "changes_requested",
        replayed: true,
      });
      expect(
        await db.select().from(events).where(eq(events.eventType, "UserDiffComments")),
      ).toHaveLength(eventCount.length);
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, seeded.taskId)),
      ).toHaveLength(inputCount.length);
      await expect(
        caller.submitReviewComments({ ...request, feedback: "Different replay payload." }),
      ).rejects.toThrow(/different (Result review|browser request)/i);

      const [reviewed] = await db
        .select({ state: resultAttempts.state })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, attempt.attemptId));
      const [state] = await db
        .select({ phase: taskStates.phase })
        .from(taskStates)
        .where(eq(taskStates.taskId, seeded.taskId));
      expect(reviewed?.state).toBe("changes_requested");
      expect(state?.phase).toBe("execute");
      // The browser actor already reads as their own turn through the
      // `UserDiffComments` row, so the queued feedback links to it instead of
      // printing the same words a second time.
      const [browserInput] = await db
        .select({ triggeringEventId: pendingAgentInputs.triggeringEventId })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, seeded.taskId));
      expect(browserInput?.triggeringEventId).toBe(eventCount[0]?.id);
      // The delivered feedback message is recorded once beside it, linked to
      // its pending row.
      const recorded = await db
        .select({ payload: events.payload })
        .from(events)
        .where(and(eq(events.taskId, seeded.taskId), eq(events.eventType, "SystemInput")));
      const queued = await db
        .select({ id: pendingAgentInputs.id, payload: pendingAgentInputs.payload })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, seeded.taskId));
      expect(recorded).not.toHaveLength(0);
      expect(
        recorded.map(({ payload }) =>
          payload.type === "SystemInput" ? [payload.pendingInputId, payload.text] : null,
        ),
      ).toEqual(queued.map((row) => [row.id, row.payload]));

      const attemptBInput = {
        taskId: seeded.taskId,
        projectId: seeded.projectId,
        coordinatorAgentId: seeded.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: {
          commandId: "browser-result-attempt-b",
          summary: "Revised Code Result",
          include: [],
        },
        repository,
      } as const;
      const attemptB = await commitResultSubmission(db, attemptBInput);
      expect(attemptB).toMatchObject({ attemptNumber: 2, attemptState: "submitted" });

      await expect(caller.submitReviewComments(request)).resolves.toMatchObject({
        decision: "changes_requested",
        replayed: true,
      });
      expect(
        await db.select().from(events).where(eq(events.eventType, "UserDiffComments")),
      ).toHaveLength(eventCount.length);
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, seeded.taskId)),
      ).toHaveLength(inputCount.length);

      await expect(
        caller.submitReviewComments({
          ...request,
          commandId: "delayed-browser-comments-attempt-a",
        }),
      ).rejects.toThrow(/stale/i);
      const [stillCurrent] = await db
        .select({ currentAttemptId: taskResults.currentAttemptId })
        .from(taskResults)
        .where(eq(taskResults.id, attemptB.resultId));
      expect(stillCurrent?.currentAttemptId).toBe(attemptB.attemptId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("grants the documents browser change-request comments cite, with no separate notice", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { seeded, attempt } = await seedCodeResult(db, 2191);
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, seeded));
      const target = await renderedResultReviewTarget(
        db,
        seeded.taskId,
        attempt.resultId,
        attempt.attemptId,
      );
      const cited = await citableDocument(db, seeded);
      const second = await citableDocument(db, seeded);
      await caller.submitReviewComments({
        projectId: seeded.projectId,
        taskId: seeded.taskId,
        commandId: "browser-comments-document-grant",
        resultReview: {
          resultId: target.resultId,
          attemptId: target.attemptId,
          action: target.action,
        },
        scope: "task",
        comments: [
          { file: "src/a.ts", line: 4, side: "new", body: `See ${cited.wire}.` },
          { file: "src/b.ts", line: 2, side: "new", body: `And ${second.wire}.` },
        ],
        feedback: "Revise the Code Result.",
      });
      expect(await attachedDocumentIds(db, seeded.taskId)).toEqual(
        expect.arrayContaining([cited.id, second.id]),
      );
      // The change request the coordinator receives carries both refs itself.
      const inputs = (
        await db
          .select({ payload: events.payload })
          .from(events)
          .where(and(eq(events.taskId, seeded.taskId), eq(events.eventType, "SystemInput")))
      ).map((event) => event.payload as { kind: string; text: string });
      expect(inputs.filter((payload) => payload.kind === "document_attachment_notice")).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("requests changes as the system for a provider signal on the reviewed head", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { seeded, attempt } = await seedRepositoryCodeResult(db, 2199);
      const reviewedHead = "c".repeat(40);
      const repository = {
        provider: "github" as const,
        host: "github.com",
        forgeRepoId: "123",
        repoUrl: "https://github.com/o/r",
        pullRequestId: "91",
      };
      const [effect] = await db
        .select()
        .from(taskEffects)
        .where(
          and(eq(taskEffects.taskId, seeded.taskId), eq(taskEffects.effectKind, "result_publish")),
        );
      if (!effect) throw new Error("publication effect missing");
      const intent = EFFECT_INTENT_SPECS.result_publish.payloadSchema.parse(effect.payload);
      await db
        .update(resultAttemptPublications)
        .set({ publicationCommandId: intent.publicationCommandId })
        .where(eq(resultAttemptPublications.attemptId, attempt.attemptId));
      const runtime = await createTestRuntime(db, {
        accountId: seeded.accountId,
      });
      await db.insert(gitPushRequests).values({
        id: ulid(),
        taskId: seeded.taskId,
        projectId: seeded.projectId,
        runtimeId: runtime.runtimeId,
        coordinatorAgentId: seeded.coordinator.id,
        repoUrl: repository.repoUrl,
        gitProvider: repository.provider,
        forgeRepoId: "123",
        defaultBranch: "main",
        branch: intent.headBranch,
        origin: "publication",
        ownerEffectId: effect.id,
        state: "succeeded",
        timeoutSeconds: 60,
        headSha: reviewedHead,
        deadlineAt: new Date(),
        completedAt: new Date(),
      });

      // A signal for another head or another pull request decides nothing.
      await expect(
        requestChangesForProviderSignal(db, {
          repository,
          taskId: seeded.taskId,
          prNumber: 91,
          headSha: "e".repeat(40),
          feedback: "CI failed on an older head",
          commandId: "ci-failure:stale-head",
        }),
      ).resolves.toBe(false);
      await expect(
        requestChangesForProviderSignal(db, {
          repository,
          taskId: seeded.taskId,
          prNumber: 92,
          headSha: reviewedHead,
          feedback: "CI failed on another pull request",
          commandId: "ci-failure:other-pr",
        }),
      ).resolves.toBe(false);
      await expect(
        requestChangesForProviderSignal(db, {
          repository,
          taskId: seeded.taskId,
          prNumber: 91,
          headSha: undefined,
          feedback: "CI failed without a head",
          commandId: "ci-failure:no-head",
        }),
      ).resolves.toBe(false);
      expect(
        await db.select().from(resultReviews).where(eq(resultReviews.taskId, seeded.taskId)),
      ).toHaveLength(0);

      // Provider shas match case-insensitively, like merge reconciliation.
      await expect(
        requestChangesForProviderSignal(db, {
          repository,
          taskId: seeded.taskId,
          prNumber: 91,
          headSha: reviewedHead.toUpperCase(),
          feedback: "CI failed: Tests",
          commandId: "ci-failure:event-1",
        }),
      ).resolves.toBe(true);

      const reviews = await db
        .select()
        .from(resultReviews)
        .where(eq(resultReviews.attemptId, attempt.attemptId));
      expect(reviews).toHaveLength(1);
      expect(reviews[0]).toMatchObject({
        decision: "changes_requested",
        actorUserId: null,
        goalieAgentId: null,
        ingress: "git_webhook",
        feedback: "CI failed: Tests",
        commandId: "ci-failure:event-1",
      });
      const [reviewed] = await db
        .select({ state: resultAttempts.state })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, attempt.attemptId));
      expect(reviewed?.state).toBe("changes_requested");
      const [state] = await db
        .select({ phase: taskStates.phase })
        .from(taskStates)
        .where(eq(taskStates.taskId, seeded.taskId));
      expect(state?.phase).toBe("execute");
      const lifecycle = await db
        .select({ source: events.source })
        .from(events)
        .where(
          and(eq(events.taskId, seeded.taskId), eq(events.eventType, "ResultChangesRequested")),
        );
      expect(lifecycle).toEqual([{ source: "system" }]);
      expect(
        await db.select().from(events).where(eq(events.eventType, "UserDiffComments")),
      ).toHaveLength(0);
      const feedback = await db
        .select({
          notificationId: pendingAgentInputs.notificationId,
          payload: pendingAgentInputs.payload,
        })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, seeded.taskId));
      expect(feedback).toEqual([
        {
          notificationId: `provider-result-feedback:${reviews[0]?.id ?? ""}`,
          payload: "CI failed: Tests",
        },
      ]);
      // A system actor writes no `UserDiffComments` row, so the queued feedback
      // has to speak for itself in the transcript.
      const systemNotices = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, seeded.taskId), eq(events.eventType, "SystemInput")));
      expect(systemNotices).toHaveLength(1);
      const systemPayload = systemNotices[0]?.payload;
      if (systemPayload?.type !== "SystemInput") throw new Error("expected a SystemInput");
      expect(systemPayload.kind).toBe("review_notice");
      expect(systemPayload.text).toBe("CI failed: Tests");
      expect(systemNotices[0]?.agentId).toBe(seeded.coordinator.id);

      // The same command replays by the system actor key.
      await expect(
        requestResultChangesAs(db, {
          taskId: seeded.taskId,
          resultId: attempt.resultId,
          attemptId: attempt.attemptId,
          actor: { kind: "system", ingress: "git_webhook" },
          feedback: "CI failed: Tests",
          commandId: "ci-failure:event-1",
        }),
      ).resolves.toMatchObject({ decision: "changes_requested", replayed: true });
      expect(
        await db.select().from(resultReviews).where(eq(resultReviews.taskId, seeded.taskId)),
      ).toHaveLength(1);

      // Once decided, a later signal for the same head decides nothing.
      await expect(
        requestChangesForProviderSignal(db, {
          repository,
          taskId: seeded.taskId,
          prNumber: 91,
          headSha: reviewedHead,
          feedback: "CI failed again",
          commandId: "ci-failure:event-2",
        }),
      ).resolves.toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("admits ordinary member acceptance through an exact rendered Result action", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { seeded, attempt } = await seedCodeResult(db, 2191, { taskType: "other" });
      const state = await resolveTaskState(db, seeded.taskId);
      const action = state?.availableActions.find(
        (candidate) =>
          candidate.kind === "accept_deliverable" &&
          candidate.ownerKind === "result" &&
          candidate.ownerId === attempt.attemptId,
      );
      if (!state || !action) throw new Error("Result acceptance action missing");
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, seeded));
      const request = {
        projectId: seeded.projectId,
        taskId: seeded.taskId,
        resultId: attempt.resultId,
        attemptId: attempt.attemptId,
        commandId: "browser-accept",
        decision: "accept" as const,
        action: toTaskAvailableAction(action),
      };
      const malformed = {
        ...request,
        action: { ...request.action, ownerId: "another-attempt" },
      };
      const outsiderContext = buildCtx(db, seeded);
      outsiderContext.session.user.id = "not-a-project-member";
      outsiderContext.session.session.userId = outsiderContext.session.user.id;
      const outsider = taskOrchestrationRouter.createCaller(outsiderContext);
      await expect(outsider.reviewResult(malformed)).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(outsider.reviewResult(request)).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(caller.reviewResult(malformed)).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(
        await db.select().from(resultReviews).where(eq(resultReviews.attemptId, attempt.attemptId)),
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, seeded.taskId), eq(events.eventType, "UserResultDecision"))),
      ).toHaveLength(0);
      await expect(caller.reviewResult(request)).resolves.toMatchObject({
        decision: "accept",
        commandOutcome: { settleBy: "event" },
      });
      const [drawn] = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, seeded.taskId), eq(events.eventType, "UserResultDecision")));
      expect(drawn?.payload).toMatchObject({
        type: "UserResultDecision",
        commandId: "browser-accept",
        userId: seeded.userId,
        resultId: attempt.resultId,
        attemptId: attempt.attemptId,
        decision: "accepted",
      });
      const [accepted] = await db
        .select({ state: taskResults.state, acceptanceCause: taskResults.acceptanceCause })
        .from(taskResults)
        .where(eq(taskResults.id, attempt.resultId));
      expect(accepted).toEqual({
        state: "accepted",
        acceptanceCause: "member_acceptance",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses crafted member acceptance for an itemless goal-parent Result", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { seeded, attempt } = await seedGoalParentResult(db, 2196);
      const state = await resolveTaskState(db, seeded.taskId);
      if (!state) throw new Error("goal-parent Result state missing");
      expect(
        state.availableActions.some(
          (candidate) =>
            candidate.kind === "accept_deliverable" && candidate.ownerId === attempt.attemptId,
        ),
      ).toBe(false);
      const craftedAction = {
        kind: "accept_deliverable" as const,
        ownerKind: "result" as const,
        ownerId: attempt.attemptId,
      };
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, seeded));
      await expect(
        caller.reviewResult({
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          resultId: attempt.resultId,
          attemptId: attempt.attemptId,
          commandId: "crafted-goal-parent-browser-accept",
          decision: "accept",
          action: craftedAction,
        }),
      ).rejects.toThrow(/designated lifecycle authority/);
      await expect(
        acceptResultAttempt(db, {
          taskId: seeded.taskId,
          resultId: attempt.resultId,
          attemptId: attempt.attemptId,
          actor: { kind: "user", id: seeded.userId },
          commandId: "crafted-goal-parent-writer-accept",
          decision: "accept",
          expectedRevision: state.revision,
          expectedCycle: state.cycle,
        }),
      ).rejects.toThrow(/designated lifecycle authority/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([true, false])(
    "accepts a root goal repository Result with designated publication %s",
    async (designate) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { seeded, attempt } = await seedRepositoryCodeResult(db, 2198, {
          goal: true,
          designate,
        });
        await db
          .update(agents)
          .set({ lastDreamCompletedAt: new Date() })
          .where(eq(agents.id, seeded.coordinator.id));
        expect((await loadTaskResultViews(db, seeded.taskId)).currentResult).toMatchObject({
          canMemberAccept: true,
          canMemberAcceptAndMerge: designate,
          canMemberComplete: false,
        });
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, seeded));
        await expect(
          caller.reviewResult({
            projectId: seeded.projectId,
            taskId: seeded.taskId,
            resultId: attempt.resultId,
            attemptId: attempt.attemptId,
            commandId: "root-goal-member-accept",
            decision: "accept",
            action: await acceptActionFor(db, seeded.taskId, attempt.attemptId),
          }),
        ).resolves.toMatchObject({ decision: "accept", replayed: false });
        expect(await readTaskStatus(db, seeded.taskId)).toBe("completed");
        expect(
          await db.select().from(taskResults).where(eq(taskResults.id, attempt.resultId)),
        ).toMatchObject([{ state: "accepted", acceptanceCause: "member_acceptance" }]);
        expect(
          await db
            .select()
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, seeded.taskId),
                eq(taskEffects.effectKind, "goal_cascade"),
              ),
            ),
        ).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([true, false])(
    "refuses root goal Accept with a completion blocker, direct child %s",
    async (isChild) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { seeded, attempt } = await seedRepositoryCodeResult(db, 2199, { goal: true });
        const action = await acceptActionFor(db, seeded.taskId, attempt.attemptId);
        const child = await scaffoldTask(db, {
          accountId: seeded.accountId,
          userId: seeded.userId,
          withWorker: false,
          taskNumber: 2200,
          taskSlug: "goal-accept-blocker",
        });
        await updateTaskPolicy(db, child.taskId, {
          projectId: seeded.projectId,
          ...(await fixtureProjectPin(db, seeded)),
          relatedTaskId: seeded.taskId,
          goalTaskId: isChild ? seeded.taskId : null,
        });
        if (!isChild)
          await db
            .update(taskStates)
            .set({ phase: "setup" })
            .where(eq(taskStates.taskId, child.taskId));
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, seeded));
        await expect(
          caller.reviewResult({
            projectId: seeded.projectId,
            taskId: seeded.taskId,
            resultId: attempt.resultId,
            attemptId: attempt.attemptId,
            commandId: "blocked-root-goal-accept",
            decision: "accept",
            action,
          }),
        ).rejects.toThrow(resultAcceptanceRefusalWarning("goal_children_open", "nudged"));
        await flushBackgroundWork();
        const [nudge] = await db
          .select()
          .from(pendingAgentInputs)
          .where(
            and(
              eq(pendingAgentInputs.taskId, seeded.taskId),
              eq(pendingAgentInputs.kind, "result_accept_goal_children_nudge"),
            ),
          );
        expect(nudge).toMatchObject({
          targetAgentId: seeded.coordinator.id,
          refId: attempt.attemptId,
          payload: formatResultAcceptGoalChildrenNudge([2200]),
        });
        expect(
          await db.select().from(taskResults).where(eq(taskResults.id, attempt.resultId)),
        ).toMatchObject([{ state: "open" }]);
        expect(
          await db
            .select()
            .from(resultReviews)
            .where(eq(resultReviews.attemptId, attempt.attemptId)),
        ).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("keeps member acceptance refused for a goal child", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { seeded, attempt } = await seedRepositoryCodeResult(db, 2201);
      const parent = await scaffoldTask(db, {
        accountId: seeded.accountId,
        userId: seeded.userId,
        withWorker: false,
        taskNumber: 2202,
        taskSlug: "member-refused-parent-goal",
      });
      await updateTaskPolicy(db, parent.taskId, {
        kind: "goal",
        projectId: seeded.projectId,
        ...(await fixtureProjectPin(db, seeded)),
      });
      await updateTaskPolicy(db, seeded.taskId, {
        goalTaskId: parent.taskId,
        relatedTaskId: parent.taskId,
      });
      expect((await loadTaskResultViews(db, seeded.taskId)).currentResult).toMatchObject({
        canMemberAccept: false,
        canMemberAcceptAndMerge: false,
      });
      await expect(
        acceptResultAttempt(db, {
          taskId: seeded.taskId,
          resultId: attempt.resultId,
          attemptId: attempt.attemptId,
          actor: { kind: "user", id: seeded.userId },
          commandId: "member-accept-goal-child",
          decision: "accept",
        }),
      ).rejects.toThrow(/designated lifecycle authority/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("allows ordinary acceptance for a repository Result without merging", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { seeded, attempt } = await seedRepositoryCodeResult(db, 2197);
      await db
        .update(agents)
        .set({ lastDreamCompletedAt: new Date() })
        .where(eq(agents.id, seeded.coordinator.id));
      const state = await resolveTaskState(db, seeded.taskId);
      const action = state?.availableActions.find(
        (candidate) =>
          candidate.kind === "accept_deliverable" && candidate.ownerId === attempt.attemptId,
      );
      if (!state || !action) throw new Error("Code merge action missing");
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, seeded));
      await expect(
        caller.reviewResult({
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          resultId: attempt.resultId,
          attemptId: attempt.attemptId,
          commandId: "code-browser-accept",
          decision: "accept",
          action: toTaskAvailableAction(action),
        }),
      ).resolves.toMatchObject({ decision: "accept", replayed: false });
      expect(
        await db.select().from(resultReviews).where(eq(resultReviews.attemptId, attempt.attemptId)),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["live", "revoked"] as const)(
    "leases member merge status and mutation separately: %s",
    async (mode) => {
      const { db, pglite } = await createTestDatabase();
      const prepare = memberPublicationFence.preparePinnedFence;
      const spy = vi.spyOn(memberPublicationFence, "preparePinnedFence");
      try {
        const { seeded, attempt, publicationId } = await seedRepositoryCodeResult(db, 2197);
        if (!publicationId) throw new Error("Exact publication fixture missing");
        const readEffect = async () => {
          const [effect] = await db
            .select()
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, seeded.taskId),
                eq(taskEffects.effectKind, "result_member_merge"),
              ),
            );
          if (!effect) throw new Error("Missing merge effect");
          return effect;
        };
        let atStatusBoundary = false;
        spy.mockImplementation(async (...args) => {
          const prepared = await prepare(...args);
          const owner = prepared.owner;
          if ("producer" in owner && owner.producer.kind === "member") {
            const effect = await readEffect();
            atStatusBoundary = true;
            if (mode === "revoked") {
              await db
                .update(taskEffects)
                .set({ leaseToken: ulid() })
                .where(eq(taskEffects.id, effect.id));
            } else await shortenEffectLease(db, effect.id);
          }
          return prepared;
        });

        const open = {
          id: "91",
          number: 91,
          state: "open" as const,
          webUrl: "https://github.com/o/r/pull/91",
          sourceRepositoryId: "123",
          targetRepositoryId: "123",
          targetBranch: "main",
          mergeable: true,
          headBranch: "repository-result-2197",
          headSha: "c".repeat(40),
          mergeCommitSha: null,
        };
        const readCommand = async () =>
          (
            await db
              .select()
              .from(resultMemberMergeCommands)
              .where(eq(resultMemberMergeCommands.taskId, seeded.taskId))
          )[0];
        const checkProviderLease = async (args: Pick<ForgeOperationOptions, "dispatchLease">) => {
          const effect = await readEffect();
          if (!args.dispatchLease) throw new Error("Missing provider attempt lease");
          expect(args.dispatchLease.owner.kind).toBe("member_merge");
          // The wire's timeout includes 5s beyond the provider call deadline.
          expect(effect.leaseExpiresAt?.getTime()).toBeGreaterThan(
            Date.parse(args.dispatchLease.deadlineAt) + 7_000,
          );
          expect(await effectLeaseRemainingMs(db, effect.id)).toBeGreaterThan(27_000);
        };
        const getPullRequestStatus = vi.fn(
          async (args: Pick<ForgeOperationOptions, "dispatchLease">) => {
            await checkProviderLease(args);
            const command = await readCommand();
            expect(command?.claimToken).toBeTruthy();
            expect(command).toMatchObject({
              providerMutationState: "not_started",
              providerMutationDispatchedAt: null,
            });
            return open;
          },
        );
        const mergePullRequest = vi.fn(
          async (args: Pick<ForgeOperationOptions, "dispatchLease">) => {
            await checkProviderLease(args);
            expect(await readCommand()).toMatchObject({ providerMutationState: "dispatched" });
            return { ...open, state: "merged" as const, mergeCommitSha: "d".repeat(40) };
          },
        );
        vi.mocked(pinnedProvider).mockReturnValue({
          getPullRequestStatus,
          mergePullRequest,
        } as never);

        const settled = settleReservedMemberMerge(
          db,
          {
            projectId: seeded.projectId,
            taskId: seeded.taskId,
            resultId: attempt.resultId,
            attemptId: attempt.attemptId,
            actorUserId: seeded.userId,
            commandId: "member-merge-ack-lease",
            resultPublicationId: publicationId,
          },
          {
            afterCommandClaimed: async () => shortenEffectLease(db, (await readEffect()).id),
          },
        );
        if (mode === "live") {
          await expect(settled).resolves.toMatchObject({ mergeSha: "d".repeat(40) });
          expect(getPullRequestStatus).toHaveBeenCalledOnce();
          expect(mergePullRequest).toHaveBeenCalledOnce();
        } else {
          await expect(settled).rejects.toThrow();
          expect(getPullRequestStatus).not.toHaveBeenCalled();
          expect(mergePullRequest).not.toHaveBeenCalled();
          expect(await readCommand()).toMatchObject({
            claimToken: null,
            claimExpiresAt: null,
            providerDispatchLeaseUntil: null,
            providerMutationState: "not_started",
          });
        }
        expect(atStatusBoundary).toBe(true);
      } finally {
        spy.mockRestore();
        vi.mocked(pinnedProvider).mockReset();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("accepts and merges the exact published head through browser tRPC", async () => {
    const { db, pglite } = await createTestDatabase();
    const { promise: getGate, resolve: releaseGet } = Promise.withResolvers<boolean>();
    const { promise: putGate, resolve: releasePut } = Promise.withResolvers<boolean>();
    try {
      const { seeded, attempt, publicationId } = await seedRepositoryCodeResult(db, 2197);
      if (!publicationId) throw new Error("exact publication fixture missing");
      const state = await resolveTaskState(db, seeded.taskId);
      const action = state?.availableActions.find(
        (candidate) =>
          candidate.kind === "accept_deliverable" && candidate.ownerId === attempt.attemptId,
      );
      if (!action) throw new Error("Code merge action missing");
      const headSha = "c".repeat(40);
      const mergeSha = "d".repeat(40);
      const open = {
        id: "91",
        number: 91,
        state: "open" as const,
        webUrl: "https://github.com/o/r/pull/91",
        sourceRepositoryId: "123",
        targetRepositoryId: "123",
        targetBranch: "main",
        mergeable: true,
        headBranch: "repository-result-2197",
        headSha,
        mergeCommitSha: null,
      };
      const merged = { ...open, state: "merged" as const, mergeCommitSha: mergeSha };
      const getPullRequestStatus = vi.fn(async () => {
        await getGate;
        return open;
      });
      const mergePullRequest = vi.fn(async () => {
        await putGate;
        return merged;
      });
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus,
        mergePullRequest,
      } as never);
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, seeded));

      const result = await caller.reviewResult({
        projectId: seeded.projectId,
        taskId: seeded.taskId,
        resultId: attempt.resultId,
        attemptId: attempt.attemptId,
        commandId: "browser-successful-provider-merge",
        decision: "accept_and_merge",
        resultPublicationId: publicationId,
        action: toTaskAvailableAction(action),
      });
      expect(result).toMatchObject({
        commandOutcome: { state: "accepted_pending", replayed: false, settleBy: "event" },
      });
      expect(result).not.toHaveProperty("mergeSha");
      expect((await loadTaskResultViews(db, seeded.taskId)).currentResult?.mergePending).toBe(true);
      await vi.waitFor(() => {
        expect(getPullRequestStatus).toHaveBeenCalledTimes(1);
      });
      expect(mergePullRequest).not.toHaveBeenCalled();
      releaseGet(true);
      await vi.waitFor(() => {
        expect(mergePullRequest).toHaveBeenCalledTimes(1);
      });
      expect(await readTaskStatus(db, seeded.taskId)).not.toBe("completed");
      releasePut(true);
      await flushBackgroundWork();
      expect(await readTaskStatus(db, seeded.taskId)).toBe("completed");
      const decisions = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, seeded.taskId), eq(events.eventType, "UserResultDecision")))
        .orderBy(events.id);
      expect(decisions.map((event) => event.payload)).toEqual([
        {
          type: "UserResultDecision",
          userId: seeded.userId,
          commandId: "browser-successful-provider-merge",
          resultId: attempt.resultId,
          attemptId: attempt.attemptId,
          decision: "merge_requested",
        },
        {
          type: "UserResultDecision",
          userId: seeded.userId,
          commandId: "browser-successful-provider-merge",
          resultId: attempt.resultId,
          attemptId: attempt.attemptId,
          decision: "merged",
        },
      ]);
    } finally {
      releaseGet(true);
      releasePut(true);
      await flushBackgroundWork();
      vi.mocked(pinnedProvider).mockReset();
      await destroyTestDatabase(pglite);
    }
  });

  it("accepts and merges a parked repository review without waking the coordinator", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { seeded, attempt, publicationId } = await seedRepositoryCodeResult(db, 2201);
      if (!publicationId) throw new Error("exact publication fixture missing");
      const anchor = new Date("2026-09-05T12:00:00Z");
      // An exited coordinator parks without a stop effect.
      await db
        .update(agents)
        .set({ state: "unknown", pid: null })
        .where(eq(agents.id, seeded.coordinator.id));
      await db.update(tasks).set({ dormancyStartedAt: anchor }).where(eq(tasks.id, seeded.taskId));
      const [coordinator] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, seeded.coordinator.id));
      if (!coordinator) throw new Error("coordinator missing before park");
      expect(
        await applyDormancyPark(db, {
          taskId: seeded.taskId,
          now: new Date("2026-09-05T12:01:00Z"),
          anchor,
          agents: [coordinator],
        }),
      ).toMatchObject({ parked: true });
      const parked = await resolveTaskState(db, seeded.taskId);
      expect(parked).toMatchObject({
        phase: "assess",
        assessMode: "dormant",
        deliverableReviewOwner: { kind: "result_attempt", id: attempt.attemptId },
      });
      const action = parked?.availableActions.find(
        (candidate) =>
          candidate.kind === "accept_deliverable" && candidate.ownerId === attempt.attemptId,
      );
      if (!action) throw new Error("Code merge action missing while parked");
      const headSha = "c".repeat(40);
      const mergeSha = "e".repeat(40);
      const open = {
        id: "91",
        number: 91,
        state: "open" as const,
        webUrl: "https://github.com/o/r/pull/91",
        sourceRepositoryId: "123",
        targetRepositoryId: "123",
        targetBranch: "main",
        mergeable: true,
        headBranch: "repository-result-2201",
        headSha,
        mergeCommitSha: null,
        mergedAt: null,
      };
      const merged = { ...open, state: "merged" as const, mergeCommitSha: mergeSha };
      const mergePullRequest = vi.fn().mockResolvedValue(merged);
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus: vi.fn().mockResolvedValue(open),
        mergePullRequest,
      } as never);
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, seeded));

      await expect(
        caller.reviewResult({
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          resultId: attempt.resultId,
          attemptId: attempt.attemptId,
          commandId: "browser-parked-provider-merge",
          decision: "accept_and_merge",
          resultPublicationId: publicationId,
          action: toTaskAvailableAction(action),
        }),
      ).resolves.toMatchObject({ commandOutcome: { state: "accepted_pending" } });
      await flushBackgroundWork();
      expect(mergePullRequest).toHaveBeenCalledTimes(1);
      expect(await readTaskStatus(db, seeded.taskId)).toBe("completed");
    } finally {
      vi.mocked(pinnedProvider).mockReset();
      await destroyTestDatabase(pglite);
    }
  });

  it("accepts and publishes a Slack task's document proposal through browser tRPC", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { seeded, attempt, documentId } = await seedProposalResult(db, 2231);
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, seeded));
      const documentPublication = await publicationFor(
        db,
        { seeded, attempt },
        "browser-publish-choice",
      );

      await expect(
        caller.reviewResult({
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          resultId: attempt.resultId,
          attemptId: attempt.attemptId,
          commandId: "browser-accept-publish",
          decision: "accept_and_publish",
          documentPublication,
          action: await acceptActionFor(db, seeded.taskId, attempt.attemptId),
        }),
      ).resolves.toMatchObject({ decision: "accept", replayed: false });

      expect(
        await db
          .select({
            decision: resultReviews.decision,
            documentPublication: resultReviews.documentPublication,
          })
          .from(resultReviews)
          .where(eq(resultReviews.attemptId, attempt.attemptId)),
      ).toEqual([{ decision: "accept", documentPublication }]);
      expect(
        await db
          .select({ placement: documents.placement, taskId: documents.taskId })
          .from(documents)
          .where(eq(documents.id, documentId)),
      ).toEqual([{ placement: "task", taskId: seeded.taskId }]);
      expect(
        await db
          .select({
            projectId: canvasSyncRequests.projectId,
            hostTaskId: canvasSyncRequests.hostTaskId,
            reason: canvasSyncRequests.reason,
          })
          .from(canvasSyncRequests)
          .where(eq(canvasSyncRequests.documentId, documentId)),
      ).toEqual([{ projectId: seeded.projectId, hostTaskId: seeded.taskId, reason: "publish" }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("replays a lost browser accept response with the originally rendered action", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { seeded, attempt } = await seedProposalResult(db, 2241);
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, seeded));
      const documentPublication = await publicationFor(
        db,
        { seeded, attempt },
        "lost-response-choice",
      );
      const otherPublication = await publicationFor(
        db,
        { seeded, attempt },
        "lost-response-other-choice",
      );
      const request = {
        projectId: seeded.projectId,
        taskId: seeded.taskId,
        resultId: attempt.resultId,
        attemptId: attempt.attemptId,
        commandId: "browser-accept-lost-response",
        decision: "accept_and_publish" as const,
        documentPublication,
        action: await acceptActionFor(db, seeded.taskId, attempt.attemptId),
      };
      await expect(caller.reviewResult(request)).resolves.toMatchObject({
        decision: "accept",
        replayed: false,
      });
      await db
        .update(slackCanvasPublishRequests)
        .set({ expiresAt: sql`CURRENT_TIMESTAMP - interval '1 minute'` })
        .where(eq(slackCanvasPublishRequests.id, documentPublication.requestId));
      await expect(caller.reviewResult(request)).resolves.toMatchObject({
        decision: "accept",
        replayed: true,
      });
      await expect(
        caller.reviewResult({ ...request, documentPublication: otherPublication }),
      ).rejects.toThrow(/different (Result review|browser request)/i);
      expect(
        await db.select().from(resultReviews).where(eq(resultReviews.attemptId, attempt.attemptId)),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("resumes a pending document application on a lost browser accept response", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 2242,
        taskSlug: "provider-accept-lost-response",
        coordinatorState: "working",
        repository: false,
      });
      await updateTaskPolicy(db, seeded.taskId, {
        deliveryCode: "not_required",
        resultRequirement: "required",
        validationEffort: "off",
      });
      const slack = await seedSlackIntegration(db, seeded);
      const provider = await seedProviderProposal(db, seeded, seeded, slack, 1, {
        body: "## Proposed 1\n\nChanged 1.",
      });
      const attempt = await commitResultSubmission(db, {
        taskId: seeded.taskId,
        projectId: seeded.projectId,
        coordinatorAgentId: seeded.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: {
          commandId: "provider-accept-lost-response",
          summary: "Apply a Canvas proposal",
          include: [provider.resultRef],
        },
        repository: null,
      });
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, seeded));
      const request = {
        projectId: seeded.projectId,
        taskId: seeded.taskId,
        resultId: attempt.resultId,
        attemptId: attempt.attemptId,
        commandId: "browser-accept-provider-lost-response",
        decision: "accept" as const,
        action: await acceptActionFor(db, seeded.taskId, attempt.attemptId),
      };
      const first = await caller.reviewResult(request);
      expect(first).toMatchObject({
        kind: "document_application_pending",
        commandOutcome: { settleBy: "event" },
      });
      const [drawn] = await db
        .select()
        .from(events)
        .where(eq(events.id, first.commandOutcome.eventId ?? ""));
      expect(drawn?.payload).toMatchObject({
        type: "UserResultDecision",
        commandId: request.commandId,
        decision: "accepted",
      });
      await expect(caller.reviewResult(request)).resolves.toMatchObject({
        ...first,
        commandOutcome: { ...first.commandOutcome, replayed: true, committedVersion: null },
      });
      expect(
        await db
          .select({ state: resultReviews.state })
          .from(resultReviews)
          .where(eq(resultReviews.attemptId, attempt.attemptId)),
      ).toEqual([{ state: "pending" }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("accepts, merges and publishes a mixed repository and proposal Slack Result", async () => {
    const { db, pglite } = await createTestDatabase();
    const finishMerge = Promise.withResolvers<undefined>();
    const mergeStarted = Promise.withResolvers<undefined>();
    try {
      const { seeded, attempt, publicationId, documentId, branch, headSha } =
        await seedProposalResult(db, 2232, { repository: true });
      if (!publicationId) throw new Error("exact publication fixture missing");
      const mergePullRequest = mockMergingProvider({ branch, headSha, mergeSha: "f".repeat(40) });
      mergePullRequest.mockImplementation(async () => {
        mergeStarted.resolve(undefined);
        await finishMerge.promise;
        return {
          id: "92",
          number: 92,
          state: "merged" as const,
          webUrl: "https://github.com/o/r/pull/92",
          sourceRepositoryId: "123",
          targetRepositoryId: "123",
          targetBranch: "main",
          mergeable: true,
          headBranch: branch,
          headSha,
          mergeCommitSha: "f".repeat(40),
        };
      });
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, seeded));

      const documentPublication = await publicationFor(
        db,
        { seeded, attempt },
        "merge-publish-choice",
      );
      const input = {
        projectId: seeded.projectId,
        taskId: seeded.taskId,
        resultId: attempt.resultId,
        attemptId: attempt.attemptId,
        commandId: "browser-accept-merge-publish",
        decision: "accept_merge_and_publish" as const,
        resultPublicationId: publicationId,
        documentPublication,
        action: await acceptActionFor(db, seeded.taskId, attempt.attemptId),
      };
      // The merge lands; the proposal applies in the effect it hands off to.
      await expect(caller.reviewResult(input)).resolves.toMatchObject({
        commandOutcome: { state: "accepted_pending" },
      });
      await mergeStarted.promise;
      const [reserved] = await db
        .select()
        .from(slackCanvasPublishRequests)
        .where(eq(slackCanvasPublishRequests.id, documentPublication.requestId));
      expect(reserved).toMatchObject({
        consumedActorUserId: seeded.userId,
        consumedCommandId: input.commandId,
      });
      expect(reserved?.consumedAt).toBeInstanceOf(Date);
      await db
        .update(slackCanvasPublishRequests)
        .set({ expiresAt: sql`CURRENT_TIMESTAMP - interval '1 minute'` })
        .where(eq(slackCanvasPublishRequests.id, documentPublication.requestId));
      finishMerge.resolve(undefined);
      await flushBackgroundWork();
      expect(mergePullRequest).toHaveBeenCalledTimes(1);
      await runEffectSweep(db, { kinds: ["result_document_apply"] });
      await expect(caller.reviewResult(input)).resolves.toMatchObject({ decision: "accept" });
      expect(mergePullRequest).toHaveBeenCalledTimes(1);

      expect(
        await db
          .select({ documentPublication: resultMemberMergeCommands.documentPublication })
          .from(resultMemberMergeCommands)
          .where(eq(resultMemberMergeCommands.attemptId, attempt.attemptId)),
      ).toEqual([{ documentPublication }]);
      expect(
        await db
          .select({
            decision: resultReviews.decision,
            documentPublication: resultReviews.documentPublication,
          })
          .from(resultReviews)
          .where(eq(resultReviews.attemptId, attempt.attemptId)),
      ).toEqual([{ decision: "provider_merge", documentPublication }]);
      expect(
        await db
          .select({ state: taskResults.state })
          .from(taskResults)
          .where(eq(taskResults.id, attempt.resultId)),
      ).toEqual([{ state: "accepted" }]);
      expect(
        await db
          .select({ hostTaskId: canvasSyncRequests.hostTaskId, reason: canvasSyncRequests.reason })
          .from(canvasSyncRequests)
          .where(eq(canvasSyncRequests.documentId, documentId)),
      ).toEqual([{ hostTaskId: seeded.taskId, reason: "publish" }]);
    } finally {
      finishMerge.resolve(undefined);
      await flushBackgroundWork();
      vi.mocked(pinnedProvider).mockReset();
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a member_override decision at the router", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { seeded, attempt, roundId } = await seedCodeResult(db, 2233, {
        validationRound: "blocking_findings",
        taskType: "other",
      });
      if (roundId === null) throw new Error("validation fixture missing");
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, seeded));

      await expect(
        caller.reviewResult({
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          resultId: attempt.resultId,
          attemptId: attempt.attemptId,
          commandId: "browser-member-override",
          decision: "member_override" as never,
          action: await acceptActionFor(db, seeded.taskId, attempt.attemptId),
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(
        await db.select().from(resultReviews).where(eq(resultReviews.attemptId, attempt.attemptId)),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses another task's frozen publication request for accept and accept-and-merge", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const source = await seedProposalResult(db, 2236);
      const documentPublication = await publicationFor(db, source, "foreign-choice");
      const plain = await seedProposalResult(db, 2234, { slack: false });
      const plainCaller = taskOrchestrationRouter.createCaller(buildCtx(db, plain.seeded));
      await expect(
        plainCaller.reviewResult({
          projectId: plain.seeded.projectId,
          taskId: plain.seeded.taskId,
          resultId: plain.attempt.resultId,
          attemptId: plain.attempt.attemptId,
          commandId: "browser-accept-publish-non-slack",
          decision: "accept_and_publish",
          documentPublication,
          action: await acceptActionFor(db, plain.seeded.taskId, plain.attempt.attemptId),
        }),
      ).rejects.toThrow("Couldn't publish. Try again.");

      const merge = await seedProposalResult(db, 2235, { slack: false, repository: true });
      if (!merge.publicationId) throw new Error("exact publication fixture missing");
      const mergePullRequest = mockMergingProvider({
        branch: merge.branch,
        headSha: merge.headSha,
        mergeSha: "f".repeat(40),
      });
      const mergeCaller = taskOrchestrationRouter.createCaller(buildCtx(db, merge.seeded));
      await expect(
        mergeCaller.reviewResult({
          projectId: merge.seeded.projectId,
          taskId: merge.seeded.taskId,
          resultId: merge.attempt.resultId,
          attemptId: merge.attempt.attemptId,
          commandId: "browser-accept-merge-publish-non-slack",
          decision: "accept_merge_and_publish",
          resultPublicationId: merge.publicationId,
          documentPublication,
          action: await acceptActionFor(db, merge.seeded.taskId, merge.attempt.attemptId),
        }),
      ).rejects.toThrow("Couldn't publish. Try again.");
      expect(mergePullRequest).not.toHaveBeenCalled();

      for (const { attempt, documentId } of [plain, merge]) {
        expect(
          await db
            .select()
            .from(resultReviews)
            .where(eq(resultReviews.attemptId, attempt.attemptId)),
        ).toEqual([]);
        expect(
          await db
            .select()
            .from(canvasSyncRequests)
            .where(eq(canvasSyncRequests.documentId, documentId)),
        ).toEqual([]);
      }
      expect(
        await db
          .select()
          .from(resultMemberMergeCommands)
          .where(eq(resultMemberMergeCommands.attemptId, merge.attempt.attemptId)),
      ).toEqual([]);
    } finally {
      vi.mocked(pinnedProvider).mockReset();
      await destroyTestDatabase(pglite);
    }
  });

  it("retries only the current failed publication effect through browser tRPC", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { seeded, attempt } = await seedRepositoryCodeResult(db, 2200, { designate: false });
      await db
        .update(taskEffects)
        .set({ lastError: "provider unavailable", availableAt: new Date("2099-01-01T00:00:00Z") })
        .where(
          and(
            eq(taskEffects.taskId, seeded.taskId),
            eq(taskEffects.target, attempt.attemptId),
            eq(taskEffects.effectKind, "result_publish"),
          ),
        );
      const peerId = await createParticipationPeer(db, seeded.accountId);
      const caller = taskOrchestrationRouter.createCaller(
        buildCtx(db, { ...seeded, userId: peerId }),
      );
      await expect(
        caller.retryResultPublication({
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          resultId: attempt.resultId,
          attemptId: ulid(),
        }),
      ).rejects.toThrow(/retry owner is stale/i);
      await expectTaskParticipation(db, seeded.taskId, seeded.userId);
      const first = await caller.retryResultPublication({
        projectId: seeded.projectId,
        taskId: seeded.taskId,
        resultId: attempt.resultId,
        attemptId: attempt.attemptId,
      });
      expect(first).toMatchObject({
        replayed: false,
        publication: { state: "pending", attemptId: attempt.attemptId },
      });
      await expect(
        caller.retryResultPublication({
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          resultId: attempt.resultId,
          attemptId: attempt.attemptId,
        }),
      ).resolves.toMatchObject({ replayed: true, publication: { state: "pending" } });
      await expectTaskParticipation(db, seeded.taskId, seeded.userId, [peerId]);
      const effects = await db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, seeded.taskId),
            eq(taskEffects.target, attempt.attemptId),
            eq(taskEffects.effectKind, "result_publish"),
          ),
        );
      expect(effects).toHaveLength(1);
      expect(effects[0]).toMatchObject({ state: "pending", lastError: null });
      expect(effects[0]?.availableAt.getTime()).toBeLessThan(Date.now() + 5_000);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("arms a delayed publication effect parked in the submission transaction", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const before = Date.now();
      const { seeded, attempt } = await seedRepositoryCodeResult(db, 2201, {
        designate: false,
        publicationDelaySeconds: 3600,
      });
      const [effect] = await db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, seeded.taskId),
            eq(taskEffects.target, attempt.attemptId),
            eq(taskEffects.effectKind, "result_publish"),
          ),
        );
      expect(effect).toMatchObject({ state: "pending", delaySeconds: 3600 });
      expect(effect?.availableAt.getTime()).toBeGreaterThanOrEqual(before + 3_590_000);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns a fixed retry error and stores no provider-controlled text", async () => {
    const { db, pglite } = await createTestDatabase();
    const errorLog = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const { seeded, attempt, publicationId } = await seedRepositoryCodeResult(db, 2198);
      if (!publicationId) throw new Error("exact publication fixture missing");
      const state = await resolveTaskState(db, seeded.taskId);
      const action = state?.availableActions.find(
        (candidate) =>
          candidate.kind === "accept_deliverable" && candidate.ownerId === attempt.attemptId,
      );
      if (!state || !action) throw new Error("Code merge action missing");
      const secret = "https://token:secret@example.test/private request-body";
      const mergePullRequest = vi.fn();
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus: vi.fn().mockRejectedValue(new Error(secret)),
        mergePullRequest,
      } as never);
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, seeded));

      await expect(
        caller.reviewResult({
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          resultId: attempt.resultId,
          attemptId: attempt.attemptId,
          commandId: "browser-wrong-publication",
          decision: "accept_and_merge",
          resultPublicationId: ulid(),
          action: toTaskAvailableAction(action),
        }),
      ).rejects.toThrow(/no mergeable exact publication/i);
      expect(
        await db
          .select()
          .from(resultMemberMergeCommands)
          .where(eq(resultMemberMergeCommands.attemptId, attempt.attemptId)),
      ).toHaveLength(0);

      await expect(
        caller.reviewResult({
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          resultId: attempt.resultId,
          attemptId: attempt.attemptId,
          commandId: "browser-redacted-merge-error",
          decision: "accept_and_merge",
          resultPublicationId: publicationId,
          action: toTaskAvailableAction(action),
        }),
      ).resolves.toMatchObject({
        commandOutcome: { state: "accepted_pending" },
      });
      await flushBackgroundWork();
      const [command] = await db
        .select({
          lastErrorCode: resultMemberMergeCommands.lastErrorCode,
          lastErrorAt: resultMemberMergeCommands.lastErrorAt,
        })
        .from(resultMemberMergeCommands)
        .where(eq(resultMemberMergeCommands.attemptId, attempt.attemptId));
      expect(command?.lastErrorCode).toBe("provider_status_unavailable");
      expect(command?.lastErrorAt).toBeInstanceOf(Date);
      expect(mergePullRequest).not.toHaveBeenCalled();
      expect(JSON.stringify(command)).not.toContain("secret");
      expect(JSON.stringify(errorLog.mock.calls)).toContain(
        "PR #91 status could not be read from github; the merge was not sent",
      );
      expect(JSON.stringify(errorLog.mock.calls)).not.toContain("secret");
    } finally {
      errorLog.mockRestore();
      vi.mocked(pinnedProvider).mockReset();
      await destroyTestDatabase(pglite);
    }
  });

  it("accepts over blocking findings and closes them accepted", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { seeded, attempt, validationId } = await seedCodeResult(db, 2192, {
        validationRound: "blocking_findings",
        taskType: "other",
      });
      if (validationId === null) throw new Error("validation fixture missing");
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, seeded));
      await expect(
        caller.reviewResult({
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          resultId: attempt.resultId,
          attemptId: attempt.attemptId,
          commandId: "ordinary-accept-with-blocking-findings",
          decision: "accept",
          action: await acceptActionFor(db, seeded.taskId, attempt.attemptId),
        }),
      ).resolves.toMatchObject({ decision: "accept" });
      expect(
        await db
          .select({
            status: validationFindings.status,
            closedReason: validationFindings.closedReason,
          })
          .from(validationFindings)
          .where(eq(validationFindings.validationId, validationId)),
      ).toEqual([{ status: "closed", closedReason: "accepted" }]);
      expect(
        await db
          .select({ state: taskResults.state })
          .from(taskResults)
          .where(eq(taskResults.id, attempt.resultId)),
      ).toEqual([{ state: "accepted" }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["running", "blocking_findings"] as const)(
    "offers accept to a member while the validation round is %s",
    async (validationRound) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { seeded, attempt } = await seedCodeResult(db, 2202, {
          validationRound,
          taskType: "other",
        });
        expect(
          (await resolveTaskState(db, seeded.taskId))?.availableActions.some(
            (candidate) =>
              candidate.kind === "accept_deliverable" && candidate.ownerId === attempt.attemptId,
          ),
        ).toBe(true);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["running", "blocking_findings"] as const)(
    "withholds the override token from a goal child Result with validation %s",
    async (validationRound) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { seeded, attempt } = await seedCodeResult(db, 2201, {
          validationRound,
          taskType: "code",
        });
        const parent = await scaffoldTask(db, {
          accountId: seeded.accountId,
          userId: seeded.userId,
          withWorker: false,
          taskNumber: 2202,
        });
        await updateTaskPolicy(db, parent.taskId, {
          kind: "goal",
          projectId: seeded.projectId,
          ...(await fixtureProjectPin(db, seeded)),
        });
        await updateTaskPolicy(db, seeded.taskId, {
          goalTaskId: parent.taskId,
          parentTaskId: parent.taskId,
          relatedTaskId: parent.taskId,
        });
        const state = await resolveTaskState(db, seeded.taskId);
        expect(
          state?.availableActions.some(
            (candidate) =>
              candidate.kind === "accept_deliverable" &&
              candidate.ownerKind === "result" &&
              candidate.ownerId === attempt.attemptId,
          ),
        ).toBe(false);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["not_required", "pending", "gate_open"] as const)(
    "offers accept to a member when validation is %s",
    async (validationState) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixtureState =
          validationState === "pending"
            ? undefined
            : validationState === "not_required"
              ? "blocking_findings"
              : "gate_open";
        const { seeded, attempt } = await seedCodeResult(db, 2195, {
          validationRound: fixtureState,
          validationRequired: validationState !== "not_required",
          taskType: "other",
        });
        if (validationState === "pending") {
          await requireValidationForAttempt(db, attempt.attemptId);
        }
        const state = await resolveTaskState(db, seeded.taskId);
        expect(
          state?.availableActions.some(
            (candidate) =>
              candidate.kind === "accept_deliverable" && candidate.ownerId === attempt.attemptId,
          ),
        ).toBe(true);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

async function seedFinding(
  db: TestDb,
  input: {
    projectId: string;
    validationId: string;
    attemptId: string;
    id: string;
    position?: number;
    severity?: "BLOCKER" | "MAJOR" | "MINOR";
    decision?: "fix" | null;
    decisionStatus?: "none" | "pending" | "resolved";
    reverifyValidationId?: string | null;
  },
) {
  await db.insert(validationFindings).values({
    id: input.id,
    projectId: input.projectId,
    validationId: input.validationId,
    attemptId: input.attemptId,
    position: input.position ?? 0,
    severity: input.severity ?? "BLOCKER",
    title: `Finding ${input.id}`,
    status: "open",
    decision: input.decision ?? null,
    decisionStatus: input.decisionStatus ?? "none",
    reverifyValidationId: input.reverifyValidationId ?? null,
    lineageRootFindingId: input.id,
  });
}

async function seedSettledRound(
  db: TestDb,
  input: { projectId: string; taskId: string; resultId: string; attemptId: string; key: string },
) {
  const roundId = `round-earlier-${input.key}`;
  const validationId = `validation-earlier-${input.key}`;
  await db.insert(validationRounds).values({
    id: roundId,
    projectId: input.projectId,
    taskId: input.taskId,
    targetKind: "result",
    resultId: input.resultId,
    attemptId: input.attemptId,
    status: "settled",
    settlementReason: "all validation passes are terminal",
    noticeSentAt: new Date(),
    settledAt: new Date(),
  });
  await db.insert(validations).values({
    id: validationId,
    taskId: input.taskId,
    projectId: input.projectId,
    number: 20500,
    kind: "result",
    roundId,
    attemptId: input.attemptId,
    status: "completed",
    requesterKind: "goalie",
    completedAt: new Date(),
  });
  return { roundId, validationId };
}

async function findingRows(db: TestDb, ids: readonly string[]) {
  const rows = await db
    .select({
      id: validationFindings.id,
      status: validationFindings.status,
      closedReason: validationFindings.closedReason,
      decision: validationFindings.decision,
      decisionStatus: validationFindings.decisionStatus,
    })
    .from(validationFindings);
  return Object.fromEntries(
    rows.filter((row) => ids.includes(row.id)).map(({ id, ...rest }) => [id, rest]),
  );
}

async function eventTypes(db: TestDb, taskId: string) {
  return (
    await db
      .select({ type: events.eventType, payload: events.payload, id: events.id })
      .from(events)
      .where(eq(events.taskId, taskId))
      .orderBy(events.id)
  ).map((row) => ({
    type: row.type,
    payload: row.payload as { validationId?: string; reason?: string },
  }));
}

describe("Accept and Request changes override running validation", () => {
  it("accepts during a running round: cancels it, closes findings accepted and resolves decisions", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { seeded, attempt, validationId, roundId } = await seedCodeResult(db, 2301, {
        validationRound: "running",
        taskType: "other",
      });
      if (validationId === null || roundId === null) throw new Error("running round missing");
      const earlier = await seedSettledRound(db, {
        projectId: seeded.projectId,
        taskId: seeded.taskId,
        resultId: attempt.resultId,
        attemptId: attempt.attemptId,
        key: "2301",
      });
      await seedFinding(db, {
        projectId: seeded.projectId,
        validationId,
        attemptId: attempt.attemptId,
        id: "live-finding-2301",
      });
      await seedFinding(db, {
        projectId: seeded.projectId,
        validationId: earlier.validationId,
        attemptId: attempt.attemptId,
        id: "goalie-pending-2301",
        decisionStatus: "pending",
      });
      expect(
        (await resolveTaskState(db, seeded.taskId))?.availableActions.some(
          (candidate) =>
            candidate.kind === "accept_deliverable" && candidate.ownerId === attempt.attemptId,
        ),
      ).toBe(true);
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, seeded));

      await expect(
        caller.reviewResult({
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          resultId: attempt.resultId,
          attemptId: attempt.attemptId,
          commandId: "accept-over-running-round",
          decision: "accept",
          action: await acceptActionFor(db, seeded.taskId, attempt.attemptId),
        }),
      ).resolves.toMatchObject({ decision: "accept" });

      expect(await readTaskStatus(db, seeded.taskId)).toBe("completed");
      expect(
        await db
          .select({ status: validationRounds.status })
          .from(validationRounds)
          .where(eq(validationRounds.id, roundId)),
      ).toEqual([{ status: "cancelled" }]);
      expect(
        await db
          .select({ status: validations.status })
          .from(validations)
          .where(eq(validations.id, validationId)),
      ).toEqual([{ status: "cancelled" }]);
      expect(await findingRows(db, ["live-finding-2301", "goalie-pending-2301"])).toMatchObject({
        "live-finding-2301": { status: "closed", closedReason: "accepted" },
        "goalie-pending-2301": {
          status: "closed",
          closedReason: "accepted",
          decisionStatus: "resolved",
        },
      });
      const timeline = await eventTypes(db, seeded.taskId);
      const cancelledAt = timeline.findIndex((row) => row.type === "ResultValidationCancelled");
      const acceptedAt = timeline.findIndex((row) => row.type === "ResultAccepted");
      expect(cancelledAt).toBeGreaterThanOrEqual(0);
      expect(cancelledAt).toBeLessThan(acceptedAt);
      expect(
        timeline.filter((row) => row.type === "ValidationCancelled").map((row) => row.payload),
      ).toEqual([
        expect.objectContaining({
          validationId,
          reason: "Validation cancelled because the Result was accepted.",
        }),
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("accepts with validation unavailable as an ordinary accept", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // An attempt still owing its deferred automatic round refuses retries
      // (auto-validation.test.ts); this one has no automatic round.
      const { seeded, attempt } = await seedCodeResult(db, 2302, { taskType: "other" });
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, seeded));
      await caller.retryResultValidation({
        projectId: seeded.projectId,
        taskId: seeded.taskId,
        resultId: attempt.resultId,
        attemptId: attempt.attemptId,
        commandId: "retry-unavailable-2302",
      });
      await expect(
        caller.reviewResult({
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          resultId: attempt.resultId,
          attemptId: attempt.attemptId,
          commandId: "accept-unavailable",
          decision: "accept",
          action: await acceptActionFor(db, seeded.taskId, attempt.attemptId),
        }),
      ).resolves.toMatchObject({ decision: "accept" });
      expect(
        await db
          .select({ cause: taskResults.acceptanceCause })
          .from(taskResults)
          .where(eq(taskResults.id, attempt.resultId)),
      ).toEqual([{ cause: "member_acceptance" }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["running", "blocking_findings"] as const)(
    "still refuses system auto-accept while validation is %s",
    async (validationRound) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { seeded, attempt } = await seedCodeResult(db, 2303, {
          validationRound,
          taskType: "other",
        });
        await expect(
          acceptResultAttempt(db, {
            taskId: seeded.taskId,
            resultId: attempt.resultId,
            attemptId: attempt.attemptId,
            actor: { kind: "system", ingress: "git_webhook" },
            decision: "accept",
            commandId: `system-accept-${validationRound}`,
          }),
        ).rejects.toThrow();
        expect(
          await db
            .select({ state: taskResults.state })
            .from(taskResults)
            .where(eq(taskResults.id, attempt.resultId)),
        ).toEqual([{ state: "open" }]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("requests changes during a running round and closes only that round's findings", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { seeded, attempt, validationId, roundId } = await seedCodeResult(db, 2304, {
        validationRound: "running",
        taskType: "other",
      });
      if (validationId === null || roundId === null) throw new Error("running round missing");
      const earlier = await seedSettledRound(db, {
        projectId: seeded.projectId,
        taskId: seeded.taskId,
        resultId: attempt.resultId,
        attemptId: attempt.attemptId,
        key: "2304",
      });
      await seedFinding(db, {
        projectId: seeded.projectId,
        validationId,
        attemptId: attempt.attemptId,
        id: "live-finding-2304",
      });
      await seedFinding(db, {
        projectId: seeded.projectId,
        validationId: earlier.validationId,
        attemptId: attempt.attemptId,
        id: "reverified-2304",
        decision: "fix",
        decisionStatus: "resolved",
        reverifyValidationId: validationId,
      });
      await seedFinding(db, {
        projectId: seeded.projectId,
        validationId: earlier.validationId,
        attemptId: attempt.attemptId,
        id: "earlier-pending-2304",
        position: 1,
        severity: "MINOR",
        decisionStatus: "pending",
      });
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, seeded));
      const target = await renderedResultReviewTarget(
        db,
        seeded.taskId,
        attempt.resultId,
        attempt.attemptId,
      );
      const socket = { readyState: 1, sentMessages: [] as string[] };
      const unsubscribe = registerUiTaskSubscriber(
        seeded.taskId,
        {
          ...socket,
          send: (data: string) => {
            socket.sentMessages.push(data);
          },
        } as never,
        "verbose",
        {
          membershipId: seeded.membershipId,
          accountId: seeded.accountId,
          userId: seeded.userId,
          projectId: seeded.projectId,
        },
      );
      await expect(
        caller.submitReviewComments({
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          commandId: "changes-over-running-round",
          resultReview: {
            resultId: target.resultId,
            attemptId: target.attemptId,
            action: target.action,
          },
          scope: "task",
          comments: [],
          feedback: "Rework this before the review finishes.",
        }),
      ).resolves.toMatchObject({ decision: "changes_requested" });

      expect(
        await db
          .select({ status: validationRounds.status })
          .from(validationRounds)
          .where(eq(validationRounds.id, roundId)),
      ).toEqual([{ status: "cancelled" }]);
      expect(
        await findingRows(db, ["live-finding-2304", "reverified-2304", "earlier-pending-2304"]),
      ).toMatchObject({
        "live-finding-2304": { status: "closed", closedReason: "cancelled" },
        "reverified-2304": {
          status: "open",
          closedReason: null,
          decision: "fix",
          decisionStatus: "resolved",
        },
        "earlier-pending-2304": {
          status: "open",
          closedReason: null,
          decision: null,
          decisionStatus: "pending",
        },
      });
      expect(
        (await eventTypes(db, seeded.taskId))
          .filter((row) => row.type === "ValidationCancelled")
          .map((row) => row.payload),
      ).toEqual([
        expect.objectContaining({
          validationId,
          reason: "Validation cancelled because changes were requested.",
        }),
      ]);
      unsubscribe();
      // Published in insertion order: a reconnect at the newest received id
      // never skips an older row of the same decision.
      const publishedIds = socket.sentMessages.flatMap((message) => {
        const frame = JSON.parse(message) as { id?: string; taskId?: string; type?: string };
        return typeof frame.id === "string" && frame.taskId === seeded.taskId ? [frame.id] : [];
      });
      expect(publishedIds.length).toBeGreaterThan(1);
      expect(publishedIds).toEqual([...publishedIds].sort());
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

it("returns request changes while coordinator delivery is held", async () => {
  const { db, pglite } = await createTestDatabase();
  const gate = Promise.withResolvers<undefined>();
  const started = Promise.withResolvers<undefined>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { seeded, attempt } = await seedCodeResult(db, 2297);
    const { runtimeId } = await createTestRuntime(db, {
      accountId: seeded.accountId,
    });
    await connectTestRuntime(db, runtimeId);
    await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, seeded.taskId));
    await db
      .update(agents)
      .set({ runtimeId, state: "idle", pid: 4242, turnIncarnationId: crypto.randomUUID() })
      .where(eq(agents.id, seeded.coordinator.id));
    const target = await renderedResultReviewTarget(
      db,
      seeded.taskId,
      attempt.resultId,
      attempt.attemptId,
    );
    const caller = taskOrchestrationRouter.createCaller(buildCtx(db, seeded));
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const { runSendBoundary, acceptRuntimeCommand } =
        await import("../helpers/runtime-command-mocks");
      await runSendBoundary(args);
      started.resolve(undefined);
      await gate.promise;
      return acceptRuntimeCommand(...args);
    });
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error("request changes waited for runtime"));
      }, 2000);
    });
    await expect(
      Promise.race([
        caller.submitReviewComments({
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          commandId: ulid(),
          resultReview: {
            resultId: target.resultId,
            attemptId: target.attemptId,
            action: target.action,
          },
          scope: "task",
          comments: [],
          feedback: "Revise the result",
        }),
        timeout,
      ]),
    ).resolves.toMatchObject({ commandOutcome: { state: "accepted" } });
    await started.promise;
  } finally {
    if (timer) clearTimeout(timer);
    gate.resolve(undefined);
    await flushBackgroundWork();
    await destroyTestDatabase(pglite);
  }
});

it("refuses memory conflicts before claiming or dispatching an accept-and-merge command", async () => {
  const { db, pglite } = await createTestDatabase();
  const materialize = vi
    .spyOn(memoryMaterialization, "armMemoryConflictMaterialize")
    .mockResolvedValue(undefined);
  try {
    const { seeded: f, attempt, publicationId } = await seedRepositoryCodeResult(db, 2291);
    const kindId = ulid(),
      memoryId = ulid(),
      stageId = ulid();
    await db
      .insert(memoryKinds)
      .values({ id: kindId, projectId: f.projectId, name: "entity", description: "Entities" });
    await db.insert(memories).values({
      id: memoryId,
      projectId: f.projectId,
      seq: 903,
      description: "Premerge memory",
      content: "current",
      kindId,
      version: 2,
    });
    await db.insert(memoryStages).values({
      id: stageId,
      projectId: f.projectId,
      ownerTaskId: f.taskId,
      cycle: 1,
      seq: 903,
      memoryId,
      op: "update",
      baseKind: "shared",
      baseVersion: 1,
      baseDescription: "Premerge memory",
      baseContent: "base",
      baseKindId: kindId,
      baseVisibility: 7,
      description: "Premerge memory",
      content: "proposal",
      kindId,
    });
    const mergePullRequest = vi.fn(),
      getPullRequestStatus = vi.fn();
    vi.mocked(pinnedProvider).mockReturnValue({
      mergePullRequest,
      getPullRequestStatus,
    } as never);
    const caller = taskOrchestrationRouter.createCaller(buildCtx(db, f));
    await caller.reviewResult({
      projectId: f.projectId,
      taskId: f.taskId,
      resultId: attempt.resultId,
      attemptId: attempt.attemptId,
      commandId: "merge-memory-conflict",
      decision: "accept_and_merge",
      resultPublicationId: publicationId ?? undefined,
      action: await acceptActionFor(db, f.taskId, attempt.attemptId),
    });
    await flushBackgroundWork();
    expect(mergePullRequest).not.toHaveBeenCalled();
    expect(getPullRequestStatus).not.toHaveBeenCalled();
    const [command] = await db
      .select()
      .from(resultMemberMergeCommands)
      .where(eq(resultMemberMergeCommands.attemptId, attempt.attemptId));
    expect(command).toMatchObject({
      state: "abandoned",
      providerMutationState: "not_started",
      claimToken: null,
      providerCallDeadlineAt: null,
    });
    expect(
      (await db.select().from(resultAttempts).where(eq(resultAttempts.id, attempt.attemptId)))[0]
        ?.state,
    ).toBe("changes_requested");
    expect(
      (await db.select().from(memoryStages).where(eq(memoryStages.id, stageId)))[0],
    ).toMatchObject({ status: "conflict", revision: 2 });
    const mergeFailure = (
      await db
        .select({ payload: events.payload })
        .from(events)
        .where(and(eq(events.taskId, f.taskId), eq(events.eventType, "UserResultDecision")))
    )
      .map(({ payload }) => payload)
      .find(
        (payload) => payload.type === "UserResultDecision" && payload.decision === "merge_failed",
      );
    expect(mergeFailure).toMatchObject({
      reason: "Merge not attempted: 1 staged memory change needs repair (changed elsewhere)",
    });
    expect(materialize).toHaveBeenCalledTimes(1);
  } finally {
    await flushBackgroundWork();
    materialize.mockRestore();
    vi.mocked(pinnedProvider).mockReset();
    await destroyTestDatabase(pglite);
  }
}, 60000);

it("applies memory-only matched repository Results through the receipt-owned finalizer", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const { seeded: f, attempt, publicationId } = await seedRepositoryCodeResult(db, 2292);
    const kindId = ulid(),
      memoryId = ulid(),
      stageId = ulid();
    await db
      .insert(memoryKinds)
      .values({ id: kindId, projectId: f.projectId, name: "entity", description: "Entities" });
    await db.insert(memories).values({
      id: memoryId,
      projectId: f.projectId,
      seq: 904,
      description: "Merged memory",
      content: "same",
      kindId,
    });
    await db.insert(memoryStages).values({
      id: stageId,
      projectId: f.projectId,
      ownerTaskId: f.taskId,
      cycle: 1,
      seq: 904,
      memoryId,
      op: "update",
      baseKind: "shared",
      baseVersion: 1,
      baseDescription: "Merged memory",
      baseContent: "same",
      baseKindId: kindId,
      baseVisibility: 7,
      description: "Merged memory",
      content: "same",
      kindId,
    });
    const open = {
      id: "91",
      number: 91,
      state: "open" as const,
      webUrl: "https://github.com/o/r/pull/91",
      sourceRepositoryId: "123",
      targetRepositoryId: "123",
      targetBranch: "main",
      mergeable: true,
      headBranch: "repository-result-2292",
      headSha: "c".repeat(40),
      mergeCommitSha: null,
    };
    vi.mocked(pinnedProvider).mockReturnValue({
      getPullRequestStatus: vi.fn().mockResolvedValue(open),
      mergePullRequest: vi
        .fn()
        .mockResolvedValue({ ...open, state: "merged", mergeCommitSha: "d".repeat(40) }),
    } as never);
    const caller = taskOrchestrationRouter.createCaller(buildCtx(db, f));
    await caller.reviewResult({
      projectId: f.projectId,
      taskId: f.taskId,
      resultId: attempt.resultId,
      attemptId: attempt.attemptId,
      commandId: "merge-memory-only",
      decision: "accept_and_merge",
      resultPublicationId: publicationId ?? undefined,
      action: await acceptActionFor(db, f.taskId, attempt.attemptId),
    });
    await flushBackgroundWork();
    await runEffectSweep(db, { kinds: ["provider_merge_reconcile"], limit: 4 });
    const [application] = await db
      .select()
      .from(taskEffects)
      .where(
        and(eq(taskEffects.taskId, f.taskId), eq(taskEffects.effectKind, "result_document_apply")),
      );
    expect(application?.payload).toMatchObject({
      memory: { manifest: [{ stageId, revision: 1 }] },
      proposalIds: [],
      repositoryMergeRequired: true,
    });
    expect(
      await db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, f.taskId),
            eq(taskEffects.effectKind, "memory_stage_publish_direct"),
          ),
        ),
    ).toHaveLength(0);
    await runEffectSweep(db, { kinds: ["result_document_apply"], limit: 4 });
    expect(
      (await db.select().from(memoryStages).where(eq(memoryStages.id, stageId)))[0]?.status,
    ).toBe("applied");
    expect(
      (await db.select().from(taskResults).where(eq(taskResults.id, attempt.resultId)))[0],
    ).toMatchObject({ state: "accepted", acceptanceCause: "provider_merge" });
    expect(await readTaskStatus(db, f.taskId)).toBe("completed");
  } finally {
    await flushBackgroundWork();
    vi.mocked(pinnedProvider).mockReset();
    await destroyTestDatabase(pglite);
  }
}, 60000);

it("reopens a memory-only postmerge conflict with one held materialized repair notice", async () => {
  const { db, pglite } = await createTestDatabase();
  const materialize = vi
    .spyOn(memoryMaterialization, "armMemoryConflictMaterialize")
    .mockResolvedValue(undefined);
  try {
    const { seeded: f, attempt, publicationId } = await seedRepositoryCodeResult(db, 2293);
    const kindId = ulid(),
      memoryId = ulid(),
      stageId = ulid();
    await db
      .insert(memoryKinds)
      .values({ id: kindId, projectId: f.projectId, name: "entity", description: "Entities" });
    await db.insert(memories).values({
      id: memoryId,
      projectId: f.projectId,
      seq: 907,
      description: "Postmerge memory",
      content: "same",
      kindId,
    });
    await db.insert(memoryStages).values({
      id: stageId,
      projectId: f.projectId,
      ownerTaskId: f.taskId,
      cycle: 1,
      seq: 907,
      memoryId,
      op: "update",
      baseKind: "shared",
      baseVersion: 1,
      baseDescription: "Postmerge memory",
      baseContent: "base",
      baseKindId: kindId,
      baseVisibility: 7,
      description: "Postmerge memory",
      content: "same",
      kindId,
    });
    const { runtimeId } = await createTestRuntime(db, {
      accountId: f.accountId,
    });
    await db.update(agents).set({ runtimeId }).where(eq(agents.id, f.coordinator.id));
    await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, f.taskId));
    const open = {
      id: "91",
      number: 91,
      state: "open" as const,
      webUrl: "https://github.com/o/r/pull/91",
      sourceRepositoryId: "123",
      targetRepositoryId: "123",
      targetBranch: "main",
      mergeable: true,
      headBranch: "repository-result-2293",
      headSha: "c".repeat(40),
      mergeCommitSha: null,
    };
    vi.mocked(pinnedProvider).mockReturnValue({
      getPullRequestStatus: vi.fn().mockResolvedValue(open),
      mergePullRequest: vi.fn(async () => {
        await db
          .update(memories)
          .set({ content: "concurrent", version: 2 })
          .where(eq(memories.id, memoryId));
        return { ...open, state: "merged", mergeCommitSha: "d".repeat(40) };
      }),
    } as never);
    const caller = taskOrchestrationRouter.createCaller(buildCtx(db, f));
    await caller.reviewResult({
      projectId: f.projectId,
      taskId: f.taskId,
      resultId: attempt.resultId,
      attemptId: attempt.attemptId,
      commandId: "merge-memory-only",
      decision: "accept_and_merge",
      resultPublicationId: publicationId ?? undefined,
      action: await acceptActionFor(db, f.taskId, attempt.attemptId),
    });
    await flushBackgroundWork();
    await runEffectSweep(db, { kinds: ["provider_merge_reconcile"], limit: 4 });
    const [application] = await db
      .select()
      .from(taskEffects)
      .where(
        and(eq(taskEffects.taskId, f.taskId), eq(taskEffects.effectKind, "result_document_apply")),
      );
    expect(application?.payload).toMatchObject({
      memory: { manifest: [{ stageId, revision: 1 }] },
      proposalIds: [],
      repositoryMergeRequired: true,
    });
    expect(
      await db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, f.taskId),
            eq(taskEffects.effectKind, "memory_stage_publish_direct"),
          ),
        ),
    ).toHaveLength(0);
    await runEffectSweep(db, {
      kinds: ["result_document_apply"],
      limit: 4,
      now: await effectRetryClock(db, { kinds: ["result_document_apply"] }),
    });
    expect(
      (await db.select().from(memoryStages).where(eq(memoryStages.id, stageId)))[0],
    ).toMatchObject({ status: "conflict", revision: 2 });
    const [repair] = await db
      .select()
      .from(events)
      .where(and(eq(events.taskId, f.taskId), eq(events.eventType, "ResultDocumentRepairOpened")));
    expect(repair?.payload).toMatchObject({
      memoryHeads: [{ stageId, revision: 2, seq: 907 }],
      repairKind: "post_merge",
    });
    expect(
      (await db.select().from(taskResults).where(eq(taskResults.id, attempt.resultId)))[0]?.state,
    ).toBe("open");
    expect(await readTaskStatus(db, f.taskId)).toBe("completed");
    // Finish terminal cleanup before the exact receipt-owned reopen.
    await db
      .update(taskEffects)
      .set({ state: "succeeded", leaseToken: null, leaseExpiresAt: null })
      .where(
        and(
          eq(taskEffects.taskId, f.taskId),
          inArray(taskEffects.effectKind, ["runtime_stop", "worktree_cleanup"]),
        ),
      );
    await db
      .update(agents)
      .set({ state: "unknown", runtimeId: null, pid: null, worktreePath: "" })
      .where(eq(agents.id, f.coordinator.id));
    await db.update(tasks).set({ runtimeId: null }).where(eq(tasks.id, f.taskId));
    await db.update(runtimes).set({ status: "connected" }).where(eq(runtimes.id, runtimeId));
    await connectTestRuntime(db, runtimeId);
    await db
      .update(taskEffects)
      .set({ availableAt: new Date(0) })
      .where(eq(taskEffects.id, application?.id ?? ""));
    await runEffectSweep(db, {
      kinds: ["result_document_apply"],
      limit: 4,
      now: await effectRetryClock(db, { kinds: ["result_document_apply"] }),
    });
    expect(
      (await db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId)))[0],
    ).toMatchObject({ phase: "execute", cycle: 2 });
    expect(
      (await db.select().from(taskResults).where(eq(taskResults.id, attempt.resultId)))[0]?.state,
    ).toBe("cancelled");
    expect(
      (await db.select().from(resultAttempts).where(eq(resultAttempts.id, attempt.attemptId)))[0]
        ?.state,
    ).toBe("changes_requested");
    const notices = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.taskId, f.taskId));
    expect(notices).toHaveLength(1);
    expect(notices[0]?.payload).toContain("Memory repair after completion");
    expect(notices[0]?.payload).toContain("907");
    expect(materialize).toHaveBeenCalledTimes(1);
    expect(
      await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, f.taskId), eq(events.eventType, "TaskReopened"))),
    ).toHaveLength(1);
  } finally {
    await flushBackgroundWork();
    materialize.mockRestore();
    vi.mocked(pinnedProvider).mockReset();
    await destroyTestDatabase(pglite);
  }
}, 60000);

it.each([false, true])(
  "keeps restricted Result conflicts off coordinator delivery and spawn queues (parked=%s)",
  async (parked) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { seeded: f, attempt } = await seedCodeResult(db, 7781, { taskType: "other" });
      await db
        .update(agents)
        .set({
          state: "unknown",
          intentionalStopAt: parked ? new Date() : null,
          stopReason: parked ? DORMANCY_PARK_STOP_REASON : null,
        })
        .where(eq(agents.id, f.coordinator.id));
      const kindId = ulid(),
        memoryId = ulid(),
        stageId = ulid();
      await db
        .insert(memoryKinds)
        .values({ id: kindId, projectId: f.projectId, name: "entity", description: "Entities" });
      await db.insert(memories).values({
        id: memoryId,
        projectId: f.projectId,
        seq: 910,
        description: "Private target",
        content: "manager secret",
        kindId,
        version: 2,
        visibility: 4,
      });
      await db.insert(memoryStages).values({
        id: stageId,
        projectId: f.projectId,
        ownerTaskId: f.taskId,
        cycle: 1,
        seq: 910,
        memoryId,
        op: "update",
        baseKind: "shared",
        baseVersion: 1,
        baseDescription: "Public target",
        baseContent: "base",
        baseKindId: kindId,
        baseVisibility: 15,
        description: "Public target",
        content: "proposal",
        kindId,
        visibility: 15,
      });
      await acceptResultAttempt(db, {
        taskId: f.taskId,
        resultId: attempt.resultId,
        attemptId: attempt.attemptId,
        actor: { kind: "user", id: f.userId },
        decision: "accept",
        commandId: ulid(),
      });
      await runEffectSweep(db, { kinds: ["result_document_apply"], limit: 1 });
      await flushBackgroundWork();
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, f.coordinator.id)),
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, f.taskId),
              inArray(taskEffects.effectKind, [
                "agent_spawn_request",
                "memory_conflict_materialize",
              ]),
              inArray(taskEffects.state, ["pending", "leased"]),
            ),
          ),
      ).toHaveLength(0);
      expect(
        (await db.select().from(agents).where(eq(agents.id, f.coordinator.id)))[0]?.state,
      ).toBe("unknown");
      expect(
        (await db.select().from(agents).where(eq(agents.id, f.coordinator.id)))[0]?.stopReason,
      ).toBe(parked ? DORMANCY_PARK_STOP_REASON : null);
      expect(
        (await db.select().from(resultAttempts).where(eq(resultAttempts.id, attempt.attemptId)))[0]
          ?.state,
      ).toBe("changes_requested");
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, f.taskId),
              eq(taskEffects.effectKind, "memory_repair_coordinator"),
            ),
          ),
      ).toHaveLength(1);
      const ownerNotices = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, f.taskId), eq(events.eventType, "SystemInput")));
      expect(JSON.stringify(ownerNotices)).toContain("Open the project manager chat");
      expect(JSON.stringify(ownerNotices)).not.toContain("manager secret");
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  },
  60000,
);

it("resumes notice-backed Result work after a late restriction and exact manager repair", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const { seeded: f, attempt } = await seedCodeResult(db, 7781, { taskType: "other" });
    await db
      .update(agents)
      .set({
        state: "unknown",
        intentionalStopAt: null,
        stopReason: null,
      })
      .where(eq(agents.id, f.coordinator.id));
    const kindId = ulid(),
      memoryId = ulid(),
      stageId = ulid();
    await db
      .insert(memoryKinds)
      .values({ id: kindId, projectId: f.projectId, name: "entity", description: "Entities" });
    await db.insert(memories).values({
      id: memoryId,
      projectId: f.projectId,
      seq: 910,
      description: "Private target",
      content: "manager secret",
      kindId,
      version: 2,
      visibility: 15,
    });
    await db.insert(memoryStages).values({
      id: stageId,
      projectId: f.projectId,
      ownerTaskId: f.taskId,
      cycle: 1,
      seq: 910,
      memoryId,
      op: "update",
      baseKind: "shared",
      baseVersion: 1,
      baseDescription: "Public target",
      baseContent: "base",
      baseKindId: kindId,
      baseVisibility: 15,
      description: "Public target",
      content: "proposal",
      kindId,
      visibility: 15,
    });
    await acceptResultAttempt(db, {
      taskId: f.taskId,
      resultId: attempt.resultId,
      attemptId: attempt.attemptId,
      actor: { kind: "user", id: f.userId },
      decision: "accept",
      commandId: ulid(),
    });
    await runEffectSweep(db, { kinds: ["result_document_apply"], limit: 1 });
    await flushBackgroundWork();
    const before = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.taskId, f.taskId));
    expect(before).toHaveLength(1);
    await runEffectSweep(db, { kinds: ["memory_repair_coordinator"], limit: 4 });
    expect(
      await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, f.taskId)),
    ).toHaveLength(1);
    await db
      .update(memories)
      .set({ visibility: 4, version: 3, content: "Restricted replacement" })
      .where(eq(memories.id, memoryId));
    const managerTask = await ensureManagerTask(db, { userId: f.userId, projectId: f.projectId });
    const managerAgent = await insertClientMcpManagerAgent(db, {
      taskId: managerTask.id,
      roleId: f.coordinatorRoleId,
      agentConfig: { type: "claude", model: "opus" },
    });
    const manager = makeMockServer();
    registerMemoryTools(
      manager.server,
      db,
      {
        ...buildMcpSession(f, "coordinator"),
        taskId: managerTask.id,
        agentId: managerAgent.id,
        taskKind: "manager",
        role: "manager",
        source: "client_mcp",
      },
      makeRunTool(),
      new Set(),
      undefined,
      true,
    );
    const task = `unc://${f.projectSlug}/task/${String(f.taskNumber)}`;
    const get = await call(manager.handlers, "repair_memory_conflict", {
      task,
      memory: 910,
      action: "get",
    });
    const versions = JSON.parse(get.content[0]?.text ?? "{}") as {
      stage_version: string;
      destination_version: string;
    };
    expect(get.isError).not.toBe(true);
    const resolved = await call(manager.handlers, "repair_memory_conflict", {
      task,
      memory: 910,
      action: "resolve",
      stage_version: versions.stage_version,
      destination_version: versions.destination_version,
      content: "Authorized repaired knowledge",
    });
    expect(resolved.isError).not.toBe(true);
    await runEffectSweep(db, { kinds: ["memory_conflict_materialize"], limit: 10 });
    await runEffectSweep(db, { kinds: ["memory_repair_coordinator"], limit: 10 });
    const notices = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.taskId, f.taskId));

    expect(notices.some((n) => n.payload.includes("resubmit its Result"))).toBe(true);
    expect(JSON.stringify(notices)).not.toContain("Authorized repaired knowledge");
    const [coordinator] = await db.select().from(agents).where(eq(agents.id, f.coordinator.id));
    if (!coordinator) throw new Error("Missing repair coordinator");
    const replacement = await submitResult(
      db,
      {
        taskId: f.taskId,
        projectId: f.projectId,
        coordinatorAgentId: coordinator.id,
        executionGeneration: coordinator.executionGeneration,
      },
      { commandId: ulid(), summary: "Submit authorized late-restriction repair", include: [] },
    );
    await acceptResultAttempt(db, {
      taskId: f.taskId,
      resultId: replacement.resultId,
      attemptId: replacement.attemptId,
      actor: { kind: "user", id: f.userId },
      decision: "accept",
      commandId: ulid(),
    });
    await runEffectSweep(db, {
      kinds: ["result_document_apply"],
      limit: 4,
      now: await effectRetryClock(db, { kinds: ["result_document_apply"] }),
    });
    expect(
      (
        await db.select().from(resultAttempts).where(eq(resultAttempts.id, replacement.attemptId))
      )[0]?.state,
    ).toBe("accepted");
    expect(await db.select().from(memories).where(eq(memories.id, memoryId))).toMatchObject([
      { content: "Authorized repaired knowledge", visibility: 4 },
    ]);
  } finally {
    await flushBackgroundWork();
    await destroyTestDatabase(pglite);
  }
}, 60000);

/**
 * Merge a repository Result whose restricted staged memory a concurrent edit
 * conflicts, let the project manager repair it, and reopen the task into
 * cycle 2 for the replacement Result.
 */
async function reopenAfterAuthorizedMemoryRepair(
  db: TestDb,
  f: ScaffoldResult,
  attempt: { resultId: string; attemptId: string },
  publicationId: string | null,
  options: {
    /** Proposals the merged Result froze, which its document application carries. */
    proposalIds: readonly string[];
    materialize: MockInstance<typeof memoryMaterialization.armMemoryConflictMaterialize>;
  },
) {
  const { proposalIds, materialize } = options;
  const kindId = ulid(),
    memoryId = ulid(),
    stageId = ulid();
  await db
    .insert(memoryKinds)
    .values({ id: kindId, projectId: f.projectId, name: "entity", description: "Entities" });
  await db.insert(memories).values({
    id: memoryId,
    projectId: f.projectId,
    seq: 907,
    description: "Postmerge memory",
    content: "same",
    kindId,
  });
  await db.insert(memoryStages).values({
    id: stageId,
    projectId: f.projectId,
    ownerTaskId: f.taskId,
    cycle: 1,
    seq: 907,
    memoryId,
    op: "update",
    baseKind: "shared",
    baseVersion: 1,
    baseDescription: "Postmerge memory",
    baseContent: "base",
    baseKindId: kindId,
    baseVisibility: 7,
    description: "Postmerge memory",
    content: "same",
    kindId,
  });
  const { runtimeId } = await createTestRuntime(db, {
    accountId: f.accountId,
  });
  await db.update(agents).set({ runtimeId }).where(eq(agents.id, f.coordinator.id));
  await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, f.taskId));
  const open = {
    id: "91",
    number: 91,
    state: "open" as const,
    webUrl: "https://github.com/o/r/pull/91",
    sourceRepositoryId: "123",
    targetRepositoryId: "123",
    targetBranch: "main",
    mergeable: true,
    headBranch: `repository-result-${String(f.taskNumber)}`,
    headSha: "c".repeat(40),
    mergeCommitSha: null,
  };
  let mergeCalls = 0;
  vi.mocked(pinnedProvider).mockReturnValue({
    getPullRequestStatus: vi.fn().mockResolvedValue(open),
    mergePullRequest: vi.fn(async () => {
      mergeCalls++;
      await db
        .update(memories)
        .set({ content: "manager only concurrent", visibility: 4, version: 2 })
        .where(eq(memories.id, memoryId));
      return { ...open, state: "merged", mergeCommitSha: "d".repeat(40) };
    }),
  } as never);
  const caller = taskOrchestrationRouter.createCaller(buildCtx(db, f));
  await caller.reviewResult({
    projectId: f.projectId,
    taskId: f.taskId,
    resultId: attempt.resultId,
    attemptId: attempt.attemptId,
    commandId: "merge-memory-only",
    decision: "accept_and_merge",
    resultPublicationId: publicationId ?? undefined,
    action: await acceptActionFor(db, f.taskId, attempt.attemptId),
  });
  await flushBackgroundWork();
  await runEffectSweep(db, { kinds: ["provider_merge_reconcile"], limit: 4 });
  const [application] = await db
    .select()
    .from(taskEffects)
    .where(
      and(eq(taskEffects.taskId, f.taskId), eq(taskEffects.effectKind, "result_document_apply")),
    );
  expect(application?.payload).toMatchObject({
    memory: { manifest: [{ stageId, revision: 1 }] },
    repositoryMergeRequired: true,
  });
  expect(
    (application?.payload as { proposalIds?: string[] } | undefined)?.proposalIds?.toSorted(),
  ).toEqual(proposalIds.toSorted());
  expect(
    await db
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, f.taskId),
          eq(taskEffects.effectKind, "memory_stage_publish_direct"),
        ),
      ),
  ).toHaveLength(0);
  // Waiting for manager authority must not consume a provider retry budget.
  await db
    .update(taskEffects)
    .set({ retryAttempts: 7, retryFirstFailedAt: new Date() })
    .where(eq(taskEffects.id, application?.id ?? ""));
  await runEffectSweep(db, {
    kinds: ["result_document_apply"],
    limit: 4,
    now: await effectRetryClock(db, { kinds: ["result_document_apply"] }),
  });
  expect(
    (
      await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, application?.id ?? ""))
    )[0],
  ).toMatchObject({ state: "pending", retryAttempts: 0, retryGaveUpAt: null });
  expect(
    (await db.select().from(memoryStages).where(eq(memoryStages.id, stageId)))[0],
  ).toMatchObject({ status: "conflict", revision: 2 });
  const [repair] = await db
    .select()
    .from(events)
    .where(and(eq(events.taskId, f.taskId), eq(events.eventType, "ResultDocumentRepairOpened")));
  expect(repair?.payload).toMatchObject({
    memoryHeads: [{ stageId, revision: 2, seq: 907 }],
    repairKind: "post_merge",
  });
  expect(
    (await db.select().from(taskResults).where(eq(taskResults.id, attempt.resultId)))[0]?.state,
  ).toBe("open");
  expect(await readTaskStatus(db, f.taskId)).toBe("completed");
  // Finish terminal cleanup before the exact receipt-owned reopen.
  await db
    .update(taskEffects)
    .set({ state: "succeeded", leaseToken: null, leaseExpiresAt: null })
    .where(
      and(
        eq(taskEffects.taskId, f.taskId),
        inArray(taskEffects.effectKind, ["runtime_stop", "worktree_cleanup"]),
      ),
    );
  await db
    .update(agents)
    .set({ state: "unknown", runtimeId: null, pid: null, worktreePath: "" })
    .where(eq(agents.id, f.coordinator.id));
  await db.update(tasks).set({ runtimeId: null }).where(eq(tasks.id, f.taskId));
  await db.update(runtimes).set({ status: "connected" }).where(eq(runtimes.id, runtimeId));
  await connectTestRuntime(db, runtimeId);
  await db
    .update(taskEffects)
    .set({ availableAt: new Date(0) })
    .where(eq(taskEffects.id, application?.id ?? ""));
  await runEffectSweep(db, {
    kinds: ["result_document_apply"],
    limit: 4,
    now: await effectRetryClock(db, { kinds: ["result_document_apply"] }),
  });
  const state = (await db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId)))[0];
  const notices = await db
    .select()
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.taskId, f.taskId));

  expect(state?.phase).toBe("closed");
  expect(notices).toHaveLength(0);
  expect(state?.cycle).toBe(1);
  expect(materialize).not.toHaveBeenCalled();
  expect(
    await db
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, f.taskId),
          inArray(taskEffects.effectKind, [
            "runtime_wake",
            "agent_spawn_request",
            "memory_conflict_materialize",
          ]),
          inArray(taskEffects.state, ["pending", "leased"]),
        ),
      ),
  ).toHaveLength(0);
  const handoff = await db
    .select()
    .from(events)
    .where(and(eq(events.taskId, f.taskId), eq(events.eventType, "SystemInput")));
  expect(JSON.stringify(handoff)).toContain("Open the project manager chat");
  expect(JSON.stringify(handoff)).not.toContain("manager only concurrent");
  const managerTask = await ensureManagerTask(db, { userId: f.userId, projectId: f.projectId });
  const managerAgent = await insertClientMcpManagerAgent(db, {
    taskId: managerTask.id,
    roleId: f.coordinatorRoleId,
    agentConfig: { type: "claude", model: "opus" },
  });
  const manager = makeMockServer();
  registerMemoryTools(
    manager.server,
    db,
    {
      ...buildMcpSession(f, "coordinator"),
      taskId: managerTask.id,
      agentId: managerAgent.id,
      taskKind: "manager",
      role: "manager",
      source: "client_mcp",
    },
    makeRunTool(),
    new Set(),
    undefined,
    true,
  );
  const task = `unc://${f.projectSlug}/task/${String(f.taskNumber)}`;
  const get = await call(manager.handlers, "repair_memory_conflict", {
    task,
    memory: 907,
    action: "get",
  });
  expect(get.isError).not.toBe(true);
  const versions = JSON.parse(get.content[0]?.text ?? "{}") as {
    stage_version: string;
    destination_version: string;
  };
  const resolved = await call(manager.handlers, "repair_memory_conflict", {
    task,
    memory: 907,
    action: "resolve",
    ...versions,
    content: "manager only repaired knowledge",
  });
  expect(resolved.isError).not.toBe(true);
  expect(
    (await db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId)))[0]?.phase,
  ).toBe("closed");
  await runEffectSweep(db, {
    kinds: ["result_document_apply"],
    limit: 4,
    now: await effectRetryClock(db, { kinds: ["result_document_apply"] }),
  });
  const continued = (await db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId)))[0];
  expect(continued).toMatchObject({ phase: "execute", cycle: 2 });
  const resumed = await db
    .select()
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.taskId, f.taskId));
  expect(resumed).toHaveLength(1);
  expect(resumed[0]?.payload).toContain("resubmit its Result");
  expect(resumed[0]?.payload.includes(POSTMERGE_REPAIR_DOCUMENT_CARRY_NOTE)).toBe(
    proposalIds.length > 0,
  );
  expect(resumed[0]?.payload).not.toContain("manager only repaired knowledge");
  expect(resumed[0]?.materialization).toBeNull();
  expect(materialize).not.toHaveBeenCalled();
  expect(
    (await db.select().from(resultAttempts).where(eq(resultAttempts.id, attempt.attemptId)))[0]
      ?.state,
  ).toBe("changes_requested");
  expect(await db.select().from(memories).where(eq(memories.id, memoryId))).toMatchObject([
    { content: "manager only concurrent", visibility: 4 },
  ]);
  return { memoryId, mergeCalls: () => mergeCalls };
}

it("withholds postmerge coordinator reopen until authorized memory repair completes and carries the merged documents", async () => {
  const { db, pglite } = await createTestDatabase();
  const materialize = vi.spyOn(memoryMaterialization, "armMemoryConflictMaterialize");
  try {
    const {
      seeded: f,
      attempt,
      publicationId,
      proposals: [carried, dropped],
      // A cycle-1 proposal the merged Result did not freeze never carries.
      leftOutProposals: [uncarried],
    } = await seedRepositoryCodeResult(db, 2293, { proposals: 2, leftOutProposals: 1 });
    if (!carried || !dropped || !uncarried) throw new Error("Repository Result proposals missing");
    const proposalStates = async () =>
      new Map(
        (
          await db
            .select({ id: documentProposals.id, state: documentProposals.state })
            .from(documentProposals)
            .where(inArray(documentProposals.id, [carried.id, dropped.id]))
        ).map((row) => [row.id, row.state]),
      );
    const { memoryId, mergeCalls } = await reopenAfterAuthorizedMemoryRepair(
      db,
      f,
      attempt,
      publicationId,
      { proposalIds: [carried.id, dropped.id], materialize },
    );
    expect(await proposalStates()).toEqual(
      new Map([
        [carried.id, "pending"],
        [dropped.id, "pending"],
      ]),
    );
    const resumedCoordinator = (
      await db.select().from(agents).where(eq(agents.id, f.coordinator.id))
    )[0];
    if (!resumedCoordinator) throw new Error("Missing repair coordinator");
    const identity = {
      taskId: f.taskId,
      projectId: f.projectId,
      coordinatorAgentId: resumedCoordinator.id,
      executionGeneration: resumedCoordinator.executionGeneration,
    };
    const frozenProposalIds = async (attemptId: string) =>
      (
        await db
          .select({ id: resultItems.documentProposalId })
          .from(resultItems)
          .where(
            and(
              eq(resultItems.attemptId, attemptId),
              eq(resultItems.registeredType, "document_proposal"),
            ),
          )
      ).map((item) => item.id);
    await expect(
      submitResult(db, identity, {
        commandId: ulid(),
        summary: "Include a proposal the merged Result left out",
        include: [uncarried.resultRef],
      }),
    ).rejects.toThrow("document proposal is unrelated to this task cycle");
    const replacement = await submitResult(db, identity, {
      commandId: ulid(),
      summary: "Complete authorized postmerge memory repair",
      include: [],
      exclude: [dropped.resultRef],
    });
    expect(await frozenProposalIds(replacement.attemptId)).toEqual([carried.id]);
    await requestResultChangesAs(db, {
      taskId: f.taskId,
      resultId: replacement.resultId,
      attemptId: replacement.attemptId,
      actor: { kind: "user", id: f.userId },
      feedback: "Tighten the summary.",
      commandId: ulid(),
    });
    const revisedCoordinator = (
      await db.select().from(agents).where(eq(agents.id, f.coordinator.id))
    )[0];
    if (!revisedCoordinator) throw new Error("Missing revising coordinator");
    const revised = await submitResult(
      db,
      { ...identity, executionGeneration: revisedCoordinator.executionGeneration },
      { commandId: ulid(), summary: "Revised postmerge memory repair", include: [] },
    );
    expect(await frozenProposalIds(revised.attemptId)).toEqual([carried.id]);
    await requestResultChangesAs(db, {
      taskId: f.taskId,
      resultId: revised.resultId,
      attemptId: revised.attemptId,
      actor: { kind: "user", id: f.userId },
      feedback: "Rewrite the carried notes.",
      commandId: ulid(),
    });
    // The carried proposal is a new document with no revision yet; the repair
    // cycle revises it from the proposal itself.
    const rewritingCoordinator = (
      await db.select().from(agents).where(eq(agents.id, f.coordinator.id))
    )[0];
    if (!rewritingCoordinator) throw new Error("Missing rewriting coordinator");
    const repairSession = buildMcpSession(f, "coordinator", {
      agent: rewritingCoordinator,
      taskState: { ...mcpTaskState("running"), cycle: 2 },
    });
    // A merged-cycle proposal the merged Result left out stays closed to revision.
    await expect(
      updateDocumentProposal(
        db,
        repairSession,
        { ref: uncarried.resultRef, body: "Revived.", rationale: "Revive the left-out notes." },
        documentProposalMutationCommand(repairSession, "update_document", "revive-uncarried"),
      ),
    ).rejects.toThrow("document proposal not found for this task cycle");
    const rewritten = await updateDocumentProposal(
      db,
      repairSession,
      {
        ref: carried.resultRef,
        body: "# Carried notes 1\n\nRewritten in the repair cycle.",
        rationale: "Address the review.",
      },
      documentProposalMutationCommand(repairSession, "update_document", "rewrite-carried"),
    );
    const final = await submitResult(
      db,
      { ...identity, executionGeneration: rewritingCoordinator.executionGeneration },
      {
        commandId: ulid(),
        summary: "Rewritten postmerge memory repair",
        include: [rewritten.result_ref],
      },
    );
    const [rewrittenId] = await frozenProposalIds(final.attemptId);
    expect(await frozenProposalIds(final.attemptId)).toHaveLength(1);
    expect(rewrittenId).not.toBe(carried.id);
    await acceptResultAttempt(db, {
      taskId: f.taskId,
      resultId: final.resultId,
      attemptId: final.attemptId,
      actor: { kind: "user", id: f.userId },
      decision: "accept",
      commandId: ulid(),
    });
    await runEffectSweep(db, {
      kinds: ["result_document_apply"],
      limit: 4,
      now: await effectRetryClock(db, { kinds: ["result_document_apply"] }),
    });
    expect(
      (await db.select().from(resultAttempts).where(eq(resultAttempts.id, final.attemptId)))[0]
        ?.state,
    ).toBe("accepted");
    expect((await proposalStates()).get(dropped.id)).toBe("pending");
    const [appliedProposal] = await db
      .select({
        documentId: documentProposals.documentId,
        state: documentProposals.state,
        appliedRevisionId: documentProposals.appliedRevisionId,
      })
      .from(documentProposals)
      .where(eq(documentProposals.id, rewrittenId ?? ""));
    expect(appliedProposal).toMatchObject({ documentId: carried.documentId, state: "applied" });
    const [appliedDocument] = await db
      .select({
        currentRevisionId: documents.currentRevisionId,
        body: documentRevisions.canonicalMarkdown,
      })
      .from(documents)
      .innerJoin(documentRevisions, eq(documentRevisions.id, documents.currentRevisionId))
      .where(eq(documents.id, carried.documentId));
    expect(appliedProposal?.appliedRevisionId).toBeTruthy();
    expect(appliedDocument?.currentRevisionId).toBe(appliedProposal?.appliedRevisionId);
    expect(appliedDocument?.body).toContain("Rewritten in the repair cycle.");
    expect(await db.select().from(memories).where(eq(memories.id, memoryId))).toMatchObject([
      { content: "manager only repaired knowledge", visibility: 4 },
    ]);
    expect(mergeCalls()).toBe(1);
  } finally {
    await flushBackgroundWork();
    materialize.mockRestore();
    vi.mocked(pinnedProvider).mockReset();
    await destroyTestDatabase(pglite);
  }
}, 60000);

it("reads back a carried Canvas write of a post-merge memory repair replacement", async () => {
  const { db, pglite } = await createTestDatabase();
  const materialize = vi.spyOn(memoryMaterialization, "armMemoryConflictMaterialize");
  const requireProvider = providerRegistry.require.bind(providerRegistry);
  const registry = vi.spyOn(providerRegistry, "require");
  try {
    const {
      seeded: f,
      attempt,
      publicationId,
      provider,
    } = await seedRepositoryCodeResult(db, 2294, { providerProposal: true });
    if (!provider) throw new Error("Canvas proposal missing");
    await reopenAfterAuthorizedMemoryRepair(db, f, attempt, publicationId, {
      proposalIds: [provider.proposal.id],
      materialize,
    });
    const [coordinator] = await db.select().from(agents).where(eq(agents.id, f.coordinator.id));
    if (!coordinator) throw new Error("Missing repair coordinator");
    const replacement = await submitResult(
      db,
      {
        taskId: f.taskId,
        projectId: f.projectId,
        coordinatorAgentId: coordinator.id,
        executionGeneration: coordinator.executionGeneration,
      },
      { commandId: ulid(), summary: "Complete authorized postmerge memory repair", include: [] },
    );
    expect(
      await db
        .select({ id: resultItems.documentProposalId })
        .from(resultItems)
        .where(
          and(
            eq(resultItems.attemptId, replacement.attemptId),
            eq(resultItems.registeredType, "document_proposal"),
          ),
        ),
    ).toEqual([{ id: provider.proposal.id }]);

    // Slack applies the write and the response is lost; the read that would
    // settle it fails too, so the step stays uncertain past the first run.
    const remote = mutableRemote(provider);
    let readable = true;
    registry.mockImplementation((name, capability) => {
      const adapter = requireProvider(name, capability);
      if (name !== "slack") return adapter;
      return {
        ...adapter,
        readDocument: (input) =>
          readable
            ? remote.read(input)
            : Promise.reject(new Error("provider read temporarily unavailable")),
        mutateDocument: async (input, providerAttempt) => {
          const dispatch = providerAttempt?.dispatch;
          if (!dispatch) throw new Error("Canvas dispatch boundary missing");
          return dispatch(async () => {
            await remote.mutate(input);
            readable = false;
            throw new SlackApiError("canvases.edit", "timeout");
          });
        },
      };
    });
    await acceptResultAttempt(db, {
      taskId: f.taskId,
      resultId: replacement.resultId,
      attemptId: replacement.attemptId,
      actor: { kind: "user", id: f.userId },
      decision: "accept",
      commandId: ulid(),
    });
    const applyEffects = () =>
      db
        .select({ id: taskEffects.id, state: taskEffects.state })
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.effectKind, "result_document_apply"),
            eq(taskEffects.target, replacement.attemptId),
          ),
        );
    const sweep = async () =>
      runEffectSweep(db, {
        effectIds: (await applyEffects()).map((effect) => effect.id),
        limit: 1,
        now: await effectRetryClock(db, { kinds: ["result_document_apply"] }),
      });
    await sweep();
    expect(remote.mutationCount).toBe(1);
    const receipt = () =>
      db
        .select({
          taskCycle: integrationActionReceipts.taskCycle,
          stepState: integrationActionReceiptSteps.state,
        })
        .from(integrationActionReceipts)
        .innerJoin(
          integrationActionReceiptSteps,
          eq(integrationActionReceiptSteps.receiptId, integrationActionReceipts.id),
        )
        .where(
          eq(
            integrationActionReceipts.idempotencyKey,
            resultProviderDocumentActionId(replacement.attemptId, provider.proposal.id),
          ),
        );
    expect(await receipt()).toEqual([{ taskCycle: 2, stepState: "dispatch_unknown" }]);
    expect(await applyEffects()).toMatchObject([{ state: "pending" }]);
    expect(
      (
        await db.select().from(resultAttempts).where(eq(resultAttempts.id, replacement.attemptId))
      )[0]?.state,
    ).toBe("submitted");

    readable = true;
    await sweep();
    expect(remote.mutationCount).toBe(1);
    expect(await receipt()).toEqual([{ taskCycle: 2, stepState: "confirmed" }]);
    expect(
      await db
        .select({ state: documentProposals.state })
        .from(documentProposals)
        .where(eq(documentProposals.id, provider.proposal.id)),
    ).toEqual([{ state: "applied" }]);
    expect(
      (
        await db.select().from(resultAttempts).where(eq(resultAttempts.id, replacement.attemptId))
      )[0]?.state,
    ).toBe("accepted");
  } finally {
    await flushBackgroundWork();
    materialize.mockRestore();
    registry.mockRestore();
    vi.mocked(pinnedProvider).mockReset();
    await destroyTestDatabase(pglite);
  }
}, 60000);

it("returns a post-merge repair replacement to changes requested when a document base advances during its acceptance", async () => {
  const { db, pglite } = await createTestDatabase();
  const materialize = vi.spyOn(memoryMaterialization, "armMemoryConflictMaterialize");
  try {
    const {
      seeded: f,
      attempt,
      publicationId,
      proposals: [carried],
    } = await seedRepositoryCodeResult(db, 2295, { proposals: 1 });
    if (!carried) throw new Error("Carried proposal missing");
    await reopenAfterAuthorizedMemoryRepair(db, f, attempt, publicationId, {
      proposalIds: [carried.id],
      materialize,
    });
    const human = { projectId: f.projectId, userId: f.userId };
    const createLive = (title: string) =>
      createDocumentAsHuman(db, human, {
        placement: "task",
        taskId: f.taskId,
        title,
        kind: "general",
        body: `${title}, first revision.`,
        rationale: "Seed a live task document.",
      });
    const notes = await createLive("Advancing notes");
    const unrelated = await createLive("Unrelated notes");
    const revisionRef = async (documentId: string, version: number) => {
      const [row] = await db
        .select({ seq: documents.seq })
        .from(documents)
        .where(eq(documents.id, documentId));
      if (!row) throw new Error("Live document missing");
      return formatDocumentRevisionRef(f.projectSlug, row.seq, version);
    };
    const repairSession = async () => {
      const [coordinator] = await db.select().from(agents).where(eq(agents.id, f.coordinator.id));
      if (!coordinator) throw new Error("Missing repair coordinator");
      return {
        coordinator,
        session: buildMcpSession(f, "coordinator", {
          agent: coordinator,
          taskState: { ...mcpTaskState("running"), cycle: 2 },
        }),
      };
    };
    const proposalOf = async (documentId: string) => {
      const [row] = await db
        .select({ id: documentProposals.id })
        .from(documentProposals)
        .where(eq(documentProposals.documentId, documentId))
        .orderBy(desc(documentProposals.number))
        .limit(1);
      if (!row) throw new Error("Proposal missing");
      return row.id;
    };
    const { coordinator, session } = await repairSession();
    const fresh = await updateDocumentProposal(
      db,
      session,
      {
        ref: await revisionRef(notes.id, notes.version),
        body: "Rewritten in the repair cycle.",
        rationale: "Revise with the repair.",
      },
      documentProposalMutationCommand(session, "update_document", "fresh-notes"),
    );
    const freshId = await proposalOf(notes.id);
    const unowned = await updateDocumentProposal(
      db,
      session,
      {
        ref: await revisionRef(unrelated.id, unrelated.version),
        body: "Never submitted.",
        rationale: "Left out of the Result.",
      },
      documentProposalMutationCommand(session, "update_document", "unowned-notes"),
    );
    // A conflicted proposal on a current base that no repair owns.
    await db
      .update(documentProposals)
      .set({ state: "conflicted", decidedAt: new Date() })
      .where(eq(documentProposals.id, await proposalOf(unrelated.id)));
    // The carried proposal sorts first, so only the recorded conflict names the fresh one.
    expect(
      (
        await db
          .select({ id: documentProposals.id })
          .from(documentProposals)
          .where(inArray(documentProposals.id, [carried.id, freshId]))
          .orderBy(asc(documentProposals.number), asc(documentProposals.id))
      ).map((row) => row.id),
    ).toEqual([carried.id, freshId]);
    const replacement = await submitResult(
      db,
      {
        taskId: f.taskId,
        projectId: f.projectId,
        coordinatorAgentId: coordinator.id,
        executionGeneration: coordinator.executionGeneration,
      },
      {
        commandId: ulid(),
        summary: "Replacement with a fresh proposal",
        include: [fresh.result_ref],
      },
    );
    expect(
      (
        await db
          .select({ id: resultItems.documentProposalId })
          .from(resultItems)
          .where(
            and(
              eq(resultItems.attemptId, replacement.attemptId),
              eq(resultItems.registeredType, "document_proposal"),
            ),
          )
      )
        .map((item) => item.id)
        .toSorted(),
    ).toEqual([carried.id, freshId].toSorted());
    const inputsBefore = new Set(
      (
        await db
          .select({ id: pendingAgentInputs.id })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, f.taskId))
      ).map((row) => row.id),
    );
    await acceptResultAttempt(db, {
      taskId: f.taskId,
      resultId: replacement.resultId,
      attemptId: replacement.attemptId,
      actor: { kind: "user", id: f.userId },
      decision: "accept",
      commandId: ulid(),
    });
    // Another author advances the fresh proposal's base while the effect is pending.
    await saveDocumentAsHuman(db, human, {
      documentId: notes.id,
      version: notes.version,
      title: "Advancing notes",
      kind: "general",
      body: "A concurrent edit.",
      rationale: "Advance the base.",
    });
    const [application] = await db
      .select({ id: taskEffects.id })
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.effectKind, "result_document_apply"),
          eq(taskEffects.target, replacement.attemptId),
        ),
      );
    if (!application) throw new Error("Replacement application missing");
    const sweep = async () =>
      runEffectSweep(db, {
        effectIds: [application.id],
        limit: 1,
        now: await effectRetryClock(db, { kinds: ["result_document_apply"] }),
      });
    const attemptState = async () =>
      (
        await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, replacement.attemptId))
      )[0]?.state;
    const proposalStates = async (ids: string[]) =>
      (
        await db
          .select({ state: documentProposals.state })
          .from(documentProposals)
          .where(inArray(documentProposals.id, ids))
      ).map((row) => row.state);

    await sweep();
    const repairs = await db
      .select({ payload: events.payload })
      .from(events)
      .where(
        and(
          eq(events.taskId, f.taskId),
          eq(events.eventType, "ResultDocumentRepairOpened"),
          sql`${events.payload}->>'attemptId' = ${replacement.attemptId}`,
        ),
      );
    expect(repairs).toHaveLength(1);
    expect(repairs[0]?.payload).toMatchObject({
      repairKind: "post_merge",
      proposalRef: fresh.result_ref,
      confirmedProposalIds: [],
    });
    expect(await attemptState()).toBe("submitted");
    expect(await proposalStates([freshId])).toEqual(["conflicted"]);
    // The repair cannot hand out a conflicted base before it requests changes.
    await expect(
      updateDocumentProposal(
        db,
        session,
        { ref: fresh.result_ref, body: "Too early.", rationale: "Revise before the repair." },
        documentProposalMutationCommand(session, "update_document", "early-fresh"),
      ),
    ).rejects.toThrow("document proposal not found for this task cycle");

    await sweep();
    expect(await attemptState()).toBe("changes_requested");
    expect(
      (await db.select().from(taskResults).where(eq(taskResults.id, replacement.resultId)))[0]
        ?.state,
    ).toBe("open");
    expect(
      (await db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId)))[0],
    ).toMatchObject({ phase: "execute", cycle: 2 });
    expect(
      await db
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.taskId, f.taskId), eq(events.eventType, "TaskReopened"))),
    ).toHaveLength(1);
    expect(await proposalStates([carried.id, freshId])).toEqual(["conflicted", "conflicted"]);
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, application.id)))[0]?.state,
    ).toBe("succeeded");
    // The returned attempt no longer reads as applying its changes.
    expect(
      await activeResultDocumentApplicationAttemptIds(db, {
        taskId: f.taskId,
        attemptIds: [replacement.attemptId],
      }),
    ).toEqual(new Set());
    const notices = (
      await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, f.taskId))
    ).filter((row) => !inputsBefore.has(row.id));
    expect(notices).toHaveLength(1);
    expect(notices[0]?.payload).toContain(resultDocumentPostmergeMessage("d".repeat(40)));

    const revising = await repairSession();
    await expect(
      updateDocumentProposal(
        db,
        revising.session,
        { ref: unowned.result_ref, body: "Revived.", rationale: "Revive an unowned proposal." },
        documentProposalMutationCommand(revising.session, "update_document", "revive-unowned"),
      ),
    ).rejects.toThrow("document proposal not found for this task cycle");
    await expect(
      updateDocumentProposal(
        db,
        revising.session,
        { ref: fresh.result_ref, body: "Stale.", rationale: "Revise the stale base." },
        documentProposalMutationCommand(revising.session, "update_document", "stale-fresh"),
      ),
    ).rejects.toThrow("apply your change to the current revision");
    // The carried proposal is a new document: its conflicted proposal is the only base.
    const carriedAgain = await updateDocumentProposal(
      db,
      revising.session,
      {
        ref: carried.resultRef,
        body: "# Carried notes 1\n\nRepaired after the conflict.",
        rationale: "Replace the conflicted carried proposal.",
      },
      documentProposalMutationCommand(revising.session, "update_document", "carried-again"),
    );
    const rebased = await updateDocumentProposal(
      db,
      revising.session,
      {
        ref: await revisionRef(notes.id, notes.version + 1),
        body: "Rewritten on the current revision.",
        rationale: "Rebase the fresh proposal.",
      },
      documentProposalMutationCommand(revising.session, "update_document", "rebased-notes"),
    );
    const repaired = await submitResult(
      db,
      {
        taskId: f.taskId,
        projectId: f.projectId,
        coordinatorAgentId: revising.coordinator.id,
        executionGeneration: revising.coordinator.executionGeneration,
      },
      {
        commandId: ulid(),
        summary: "Repaired replacement",
        include: [carriedAgain.result_ref, rebased.result_ref],
      },
    );
    // A base that advances before acceptance takes the ordinary native
    // conflict: changes are requested at once, with no application effect.
    await saveDocumentAsHuman(db, human, {
      documentId: notes.id,
      version: notes.version + 1,
      title: "Advancing notes",
      kind: "general",
      body: "Another concurrent edit.",
      rationale: "Advance the base again.",
    });
    await expect(
      acceptResultAttempt(db, {
        taskId: f.taskId,
        resultId: repaired.resultId,
        attemptId: repaired.attemptId,
        actor: { kind: "user", id: f.userId },
        decision: "accept",
        commandId: ulid(),
      }),
    ).rejects.toThrow("document proposal base is no longer current");
    expect(
      (await db.select().from(resultAttempts).where(eq(resultAttempts.id, repaired.attemptId)))[0]
        ?.state,
    ).toBe("changes_requested");
    expect(
      await db
        .select({ id: taskEffects.id })
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.effectKind, "result_document_apply"),
            eq(taskEffects.target, repaired.attemptId),
          ),
        ),
    ).toHaveLength(0);

    const final = await repairSession();
    const rebasedFinal = await updateDocumentProposal(
      db,
      final.session,
      {
        ref: await revisionRef(notes.id, notes.version + 2),
        body: "Rewritten on the current revision.",
        rationale: "Rebase the fresh proposal again.",
      },
      documentProposalMutationCommand(final.session, "update_document", "rebased-final"),
    );
    const finished = await submitResult(
      db,
      {
        taskId: f.taskId,
        projectId: f.projectId,
        coordinatorAgentId: final.coordinator.id,
        executionGeneration: final.coordinator.executionGeneration,
      },
      {
        commandId: ulid(),
        summary: "Finished replacement",
        include: [carriedAgain.result_ref, rebasedFinal.result_ref],
      },
    );
    await acceptResultAttempt(db, {
      taskId: f.taskId,
      resultId: finished.resultId,
      attemptId: finished.attemptId,
      actor: { kind: "user", id: f.userId },
      decision: "accept",
      commandId: ulid(),
    });
    await runEffectSweep(db, {
      kinds: ["result_document_apply"],
      limit: 4,
      now: await effectRetryClock(db, { kinds: ["result_document_apply"] }),
    });
    expect(
      (await db.select().from(resultAttempts).where(eq(resultAttempts.id, finished.attemptId)))[0]
        ?.state,
    ).toBe("accepted");
    const applied = await db
      .select({ body: documentRevisions.canonicalMarkdown })
      .from(documents)
      .innerJoin(documentRevisions, eq(documentRevisions.id, documents.currentRevisionId))
      .where(inArray(documents.id, [carried.documentId, notes.id]))
      .orderBy(asc(documents.seq));
    expect(applied.map((row) => row.body).join("\n")).toContain("Repaired after the conflict.");
    expect(applied.map((row) => row.body).join("\n")).toContain(
      "Rewritten on the current revision.",
    );
  } finally {
    await flushBackgroundWork();
    materialize.mockRestore();
    vi.mocked(pinnedProvider).mockReset();
    await destroyTestDatabase(pglite);
  }
}, 60000);

/**
 * Reopen after a post-merge memory repair, stage a public memory change in the
 * repair cycle, and accept a replacement Result that publishes it.
 */
async function acceptReplacementWithStagedMemory(
  db: TestDb,
  taskNumber: number,
  materialize: MockInstance<typeof memoryMaterialization.armMemoryConflictMaterialize>,
  stage: { description?: string; visibility?: number } = {},
) {
  const { seeded: f, attempt, publicationId } = await seedRepositoryCodeResult(db, taskNumber);
  await reopenAfterAuthorizedMemoryRepair(db, f, attempt, publicationId, {
    proposalIds: [],
    materialize,
  });
  const [kind] = await db
    .select({ id: memoryKinds.id })
    .from(memoryKinds)
    .where(and(eq(memoryKinds.projectId, f.projectId), eq(memoryKinds.name, "entity")));
  if (!kind) throw new Error("Memory kind missing");
  const memoryId = ulid(),
    memorySeq = 908;
  await db.insert(memories).values({
    id: memoryId,
    projectId: f.projectId,
    seq: memorySeq,
    description: "Replacement memory",
    content: "base",
    kindId: kind.id,
  });
  await db.insert(memoryStages).values({
    id: ulid(),
    projectId: f.projectId,
    ownerTaskId: f.taskId,
    cycle: 2,
    seq: memorySeq,
    memoryId,
    op: "update",
    baseKind: "shared",
    baseVersion: 1,
    baseDescription: "Replacement memory",
    baseContent: "base",
    baseKindId: kind.id,
    baseVisibility: 7,
    description: "Replacement memory, staged",
    content: "staged by the repair cycle",
    kindId: kind.id,
    ...stage,
  });
  const [coordinator] = await db.select().from(agents).where(eq(agents.id, f.coordinator.id));
  if (!coordinator) throw new Error("Missing repair coordinator");
  const replacement = await submitResult(
    db,
    {
      taskId: f.taskId,
      projectId: f.projectId,
      coordinatorAgentId: coordinator.id,
      executionGeneration: coordinator.executionGeneration,
    },
    { commandId: ulid(), summary: "Replacement with a staged memory", include: [] },
  );
  const inputsBefore = new Set(
    (
      await db
        .select({ id: pendingAgentInputs.id })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, f.taskId))
    ).map((row) => row.id),
  );
  materialize.mockClear();
  await acceptResultAttempt(db, {
    taskId: f.taskId,
    resultId: replacement.resultId,
    attemptId: replacement.attemptId,
    actor: { kind: "user", id: f.userId },
    decision: "accept",
    commandId: ulid(),
  });
  return { f, memoryId, memorySeq, replacement, inputsBefore };
}

it("repairs a memory conflict on a post-merge repair replacement in its own cycle", async () => {
  const { db, pglite } = await createTestDatabase();
  const materialize = vi.spyOn(memoryMaterialization, "armMemoryConflictMaterialize");
  try {
    const { f, memoryId, memorySeq, replacement, inputsBefore } =
      await acceptReplacementWithStagedMemory(db, 2296, materialize);
    // Another task publishes a different change to the same memory meanwhile.
    await db
      .update(memories)
      .set({ content: "published elsewhere", version: 2 })
      .where(eq(memories.id, memoryId));
    await runEffectSweep(db, {
      kinds: ["result_document_apply"],
      limit: 4,
      now: await effectRetryClock(db, { kinds: ["result_document_apply"] }),
    });

    expect(
      (
        await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, replacement.attemptId))
      )[0]?.state,
    ).toBe("changes_requested");
    expect(
      (await db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId)))[0],
    ).toMatchObject({ phase: "execute", cycle: 2 });
    expect(
      await db
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.taskId, f.taskId), eq(events.eventType, "TaskReopened"))),
    ).toHaveLength(1);
    expect(
      await db
        .select({ id: events.id })
        .from(events)
        .where(
          and(
            eq(events.taskId, f.taskId),
            eq(events.eventType, "ResultDocumentRepairOpened"),
            sql`${events.payload}->>'attemptId' = ${replacement.attemptId}`,
          ),
        ),
    ).toHaveLength(0);
    expect(
      await db
        .select({ state: taskEffects.state })
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.effectKind, "result_document_apply"),
            eq(taskEffects.target, replacement.attemptId),
          ),
        ),
    ).toEqual([{ state: "succeeded" }]);
    expect(
      await activeResultDocumentApplicationAttemptIds(db, {
        taskId: f.taskId,
        attemptIds: [replacement.attemptId],
      }),
    ).toEqual(new Set());
    const notices = (
      await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, f.taskId))
    ).filter((row) => !inputsBefore.has(row.id));
    expect(notices).toHaveLength(1);
    expect(notices[0]?.payload).toContain(`memory://${String(memorySeq)}`);
    expect(notices[0]?.payload).toContain("Then resubmit the Result with submit_result.");
    expect(notices[0]?.payload).not.toContain("The provider merge is complete");
    expect(materialize).toHaveBeenCalledTimes(1);
  } finally {
    await flushBackgroundWork();
    materialize.mockRestore();
    vi.mocked(pinnedProvider).mockReset();
    await destroyTestDatabase(pglite);
  }
}, 60000);

it.each([
  {
    restriction: "coordinator access to the destination is revoked after the disclosure decision",
    taskNumber: 2297,
    revokedAfterDecision: true,
    secret: "Concurrent description the coordinator may no longer read",
    stage: {},
  },
  {
    restriction: "the staged edit is narrower than the visible destination",
    taskNumber: 2298,
    revokedAfterDecision: false,
    secret: "Staged description restricted to the worker and manager",
    stage: { visibility: 5 },
  },
])(
  "withholds memory descriptions from a replacement's conflict notice when $restriction",
  async ({ taskNumber, revokedAfterDecision, secret, stage }) => {
    const { db, pglite } = await createTestDatabase();
    const materialize = vi.spyOn(memoryMaterialization, "armMemoryConflictMaterialize");
    try {
      const { f, memoryId, replacement, inputsBefore } = await acceptReplacementWithStagedMemory(
        db,
        taskNumber,
        materialize,
        revokedAfterDecision ? stage : { ...stage, description: secret },
      );
      // A project member changes the shared description and content meanwhile.
      await db
        .update(memories)
        .set({
          description: revokedAfterDecision ? secret : "Shared description changed elsewhere",
          content: "published elsewhere",
          version: 2,
          visibility: 15,
        })
        .where(eq(memories.id, memoryId));
      if (revokedAfterDecision) {
        // Only the check at the review write sees this revocation.
        resultMemoryRepairHooks.afterDisclosureDecision = async () => {
          await db.update(memories).set({ visibility: 4 }).where(eq(memories.id, memoryId));
        };
      }
      const sweep = async () =>
        runEffectSweep(db, {
          kinds: ["result_document_apply"],
          limit: 4,
          now: await effectRetryClock(db, { kinds: ["result_document_apply"] }),
        });
      const attemptState = async () =>
        (
          await db
            .select({ state: resultAttempts.state })
            .from(resultAttempts)
            .where(eq(resultAttempts.id, replacement.attemptId))
        )[0]?.state;
      if (revokedAfterDecision) {
        await sweep();
        expect(await attemptState()).toBe("submitted");
        delete resultMemoryRepairHooks.afterDisclosureDecision;
      }
      // The pass that reads the restriction takes the manager-only repair.
      await sweep();
      expect(await attemptState()).toBe("changes_requested");
      expect(
        (await db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId)))[0],
      ).toMatchObject({ phase: "execute", cycle: 2 });
      const queued = (
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, f.taskId))
      ).filter((row) => !inputsBefore.has(row.id));
      expect(JSON.stringify(queued)).not.toContain(secret);
      const recorded = await db
        .select({ type: events.eventType, payload: events.payload })
        .from(events)
        .where(eq(events.taskId, f.taskId));
      expect(JSON.stringify(recorded)).not.toContain(secret);
      expect(JSON.stringify(await db.select().from(resultReviews))).not.toContain(secret);
      expect(JSON.stringify(recorded)).toContain("Manager repair required");
      expect(materialize).not.toHaveBeenCalled();
    } finally {
      delete resultMemoryRepairHooks.afterDisclosureDecision;
      await flushBackgroundWork();
      materialize.mockRestore();
      vi.mocked(pinnedProvider).mockReset();
      await destroyTestDatabase(pglite);
    }
  },
  60000,
);

it("transfers a multi-head notice before continuing partial manager and public coordinator repair", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const { seeded: f, attempt } = await seedCodeResult(db, 7781, { taskType: "other" });
    await db
      .update(agents)
      .set({
        state: "unknown",
        intentionalStopAt: null,
        stopReason: null,
      })
      .where(eq(agents.id, f.coordinator.id));
    const kindId = ulid(),
      memoryId = ulid(),
      stageId = ulid();
    await db
      .insert(memoryKinds)
      .values({ id: kindId, projectId: f.projectId, name: "entity", description: "Entities" });
    await db.insert(memories).values({
      id: memoryId,
      projectId: f.projectId,
      seq: 910,
      description: "Private target",
      content: "manager secret",
      kindId,
      version: 2,
      visibility: 15,
    });
    await db.insert(memoryStages).values({
      id: stageId,
      projectId: f.projectId,
      ownerTaskId: f.taskId,
      cycle: 1,
      seq: 910,
      memoryId,
      op: "update",
      baseKind: "shared",
      baseVersion: 1,
      baseDescription: "Public target",
      baseContent: "base",
      baseKindId: kindId,
      baseVisibility: 15,
      description: "Public target",
      content: "proposal",
      kindId,
      visibility: 15,
    });
    const memory2 = ulid(),
      stage2 = ulid();
    await db.insert(memories).values({
      id: memory2,
      projectId: f.projectId,
      seq: 911,
      description: "Public knowledge",
      content: "Concurrent public content",
      kindId,
      version: 2,
      visibility: 15,
    });
    await db.insert(memoryStages).values({
      id: stage2,
      projectId: f.projectId,
      ownerTaskId: f.taskId,
      cycle: 1,
      seq: 911,
      memoryId: memory2,
      op: "update",
      baseKind: "shared",
      baseVersion: 1,
      baseDescription: "Public knowledge",
      baseContent: "Base public content",
      baseKindId: kindId,
      baseVisibility: 15,
      description: "Public knowledge",
      content: "Proposed public content",
      kindId,
      visibility: 15,
    });
    await acceptResultAttempt(db, {
      taskId: f.taskId,
      resultId: attempt.resultId,
      attemptId: attempt.attemptId,
      actor: { kind: "user", id: f.userId },
      decision: "accept",
      commandId: ulid(),
    });
    await runEffectSweep(db, { kinds: ["result_document_apply"], limit: 1 });
    await flushBackgroundWork();
    const before = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.taskId, f.taskId));
    expect(before).toHaveLength(1);
    const originalNotice = before[0];
    if (!originalNotice) throw new Error("Missing original conflict notice");
    const [originalMaterializer] = await db
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, f.taskId),
          eq(taskEffects.effectKind, "memory_conflict_materialize"),
          sql`${taskEffects.payload}->>'pendingInputId' = ${originalNotice.id}`,
        ),
      );
    if (!originalMaterializer) throw new Error("Missing original materializer");
    await db
      .update(taskEffects)
      .set({ state: "leased", leaseToken: ulid(), leaseExpiresAt: new Date(Date.now() + 300000) })
      .where(eq(taskEffects.id, originalMaterializer.id));
    await runEffectSweep(db, { kinds: ["memory_repair_coordinator"], limit: 4 });
    expect(
      await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, f.taskId)),
    ).toHaveLength(1);
    await db
      .update(memories)
      .set({ visibility: 4, version: 3, content: "Restricted replacement" })
      .where(eq(memories.id, memoryId));
    const managerTask = await ensureManagerTask(db, { userId: f.userId, projectId: f.projectId });
    const managerAgent = await insertClientMcpManagerAgent(db, {
      taskId: managerTask.id,
      roleId: f.coordinatorRoleId,
      agentConfig: { type: "claude", model: "opus" },
    });
    const manager = makeMockServer();
    registerMemoryTools(
      manager.server,
      db,
      {
        ...buildMcpSession(f, "coordinator"),
        taskId: managerTask.id,
        agentId: managerAgent.id,
        taskKind: "manager",
        role: "manager",
        source: "client_mcp",
      },
      makeRunTool(),
      new Set(),
      undefined,
      true,
    );
    const task = `unc://${f.projectSlug}/task/${String(f.taskNumber)}`;
    const get = await call(manager.handlers, "repair_memory_conflict", {
      task,
      memory: 910,
      action: "get",
    });
    const versions = JSON.parse(get.content[0]?.text ?? "{}") as {
      stage_version: string;
      destination_version: string;
    };
    expect(get.isError).not.toBe(true);
    const resolved = await call(manager.handlers, "repair_memory_conflict", {
      task,
      memory: 910,
      action: "resolve",
      stage_version: versions.stage_version,
      destination_version: versions.destination_version,
      content: "Authorized repaired knowledge",
    });
    expect(resolved.isError).not.toBe(true);
    await runEffectSweep(db, { kinds: ["memory_conflict_materialize"], limit: 10 });
    await runEffectSweep(db, { kinds: ["memory_repair_coordinator"], limit: 10 });
    const notices = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.taskId, f.taskId));

    const remaining = notices.find(
      (n) => n.notificationId === `memory-repair:${attempt.attemptId}`,
    );
    expect(remaining?.materialization?.heads).toMatchObject([
      { stageId: stage2, revision: 2, seq: 911 },
    ]);
    if (!remaining?.materialization) throw new Error("Missing replacement notice");
    expect(notices).toHaveLength(1);
    expect(notices.some((notice) => notice.id === originalNotice.id)).toBe(false);
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, originalMaterializer.id)))[0],
    ).toMatchObject({ state: "succeeded", leaseToken: null, leaseExpiresAt: null });
    const coordinator = makeMockServer();
    registerMemoryTools(
      coordinator.server,
      db,
      buildMcpSession(f, "coordinator", { taskKind: "regular" }),
      makeRunTool(),
      new Set(),
      undefined,
      true,
    );
    const publicRepair = {
      id: 911,
      version: `s${stage2}.2`,
      content: "Resolved public knowledge",
      rationale: "Merge reusable public knowledge",
    };
    expect(
      (await call(coordinator.handlers, "update_memory", publicRepair)).content[0]?.text,
    ).toContain("conflict notification pending, retry");
    const incarnation = crypto.randomUUID();
    const { runtimeId } = await createTestRuntime(db, {
      accountId: f.accountId,
    });
    await connectTestRuntime(db, runtimeId);
    await db
      .update(agents)
      .set({ state: "working", pid: 123, runtimeId, turnIncarnationId: incarnation })
      .where(eq(agents.id, f.coordinator.id));
    await memoryMaterialization.ensureMemoryConflictMaterialized(
      db,
      remaining.id,
      f.coordinator.id,
      incarnation,
      0,
    );
    const { acceptRuntimeCommand } = await import("../helpers/runtime-command-mocks");
    vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
      const [materializer] = await db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.effectKind, "memory_conflict_materialize"),
            eq(taskEffects.taskId, f.taskId),
            eq(taskEffects.state, "leased"),
          ),
        );
      if (!materializer || !args[6]) throw new Error("Missing materialization fence");
      await shortenEffectLease(db, materializer.id);
      const ack = await acceptRuntimeCommand(...args);
      expect(await effectLeaseRemainingMs(db, materializer.id)).toBeGreaterThan(32_000);
      const command = args[1];
      if (command.type !== "WriteAgentFiles") throw new Error("Expected public conflict files");
      expect(JSON.stringify(command.files)).not.toContain("Authorized repaired knowledge");
      expect(JSON.stringify(command.files)).not.toContain("Restricted replacement");
      return {
        ...ack,
        result: {
          files: command.files.map((file) => ({
            relativePath: file.relativePath,
            path: `/repos/agents/${command.agentId}/${file.relativePath}`,
          })),
        },
      };
    });
    await runEffectSweep(db, {
      kinds: ["memory_conflict_materialize"],
      limit: 10,
      now: await effectRetryClock(db, { kinds: ["memory_conflict_materialize"] }),
    });
    expect(
      (await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, remaining.id)))[0]
        ?.materialization?.status,
    ).toBe("materialized");
    expect(
      (await call(coordinator.handlers, "update_memory", publicRepair)).content[0]?.text,
    ).toContain("conflict notification pending, retry");
    const { claimPendingInputDispatchRow } = await import("@/server/engine/delivery");
    expect(
      await claimPendingInputDispatchRow(db, {
        id: remaining.id,
        deliveryAttemptId: crypto.randomUUID(),
        spawnIncarnationId: incarnation,
        executionGeneration: 0,
      }),
    ).not.toBeNull();
    await expect(
      memoryMaterialization.assertMemoryConflictResolutionReady(db, stage2, 2),
    ).resolves.toBeUndefined();
    expect((await call(coordinator.handlers, "get_memory", { id: 910 })).isError).toBe(true);
    const publicResolution = await call(coordinator.handlers, "update_memory", publicRepair);
    expect(publicResolution.isError, publicResolution.content[0]?.text).not.toBe(true);
    const [resumedCoordinator] = await db
      .select()
      .from(agents)
      .where(eq(agents.id, f.coordinator.id));
    if (!resumedCoordinator) throw new Error("Missing resumed coordinator");
    const replacement = await submitResult(
      db,
      {
        taskId: f.taskId,
        projectId: f.projectId,
        coordinatorAgentId: resumedCoordinator.id,
        executionGeneration: resumedCoordinator.executionGeneration,
      },
      { commandId: ulid(), summary: "Submit manager and public knowledge repair", include: [] },
    );
    await acceptResultAttempt(db, {
      taskId: f.taskId,
      resultId: replacement.resultId,
      attemptId: replacement.attemptId,
      actor: { kind: "user", id: f.userId },
      decision: "accept",
      commandId: ulid(),
    });
    await runEffectSweep(db, {
      kinds: ["result_document_apply"],
      limit: 4,
      now: await effectRetryClock(db, { kinds: ["result_document_apply"] }),
    });
    expect(
      (
        await db.select().from(resultAttempts).where(eq(resultAttempts.id, replacement.attemptId))
      )[0]?.state,
    ).toBe("accepted");
    expect((await db.select().from(memories).where(eq(memories.id, memoryId)))[0]).toMatchObject({
      content: "Authorized repaired knowledge",
      visibility: 4,
    });
    expect((await db.select().from(memories).where(eq(memories.id, memory2)))[0]).toMatchObject({
      content: "Resolved public knowledge",
      visibility: 15,
    });
  } finally {
    await flushBackgroundWork();
    await destroyTestDatabase(pglite);
  }
}, 60000);

describe("user-managed goal child member approval ingress", () => {
  it("records browser admission, replays after membership loss, and refuses a changed request", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const goal = await scaffoldTask(db, { withWorker: false });
      await updateTaskPolicy(db, goal.taskId, { kind: "goal" });
      const child = await scaffoldTask(db, {
        accountId: goal.accountId,
        userId: goal.userId,
        withWorker: false,
        taskNumber: 2,
      });
      const remote = await defaultProjectRemote(db, {
        accountId: goal.accountId,
        projectId: goal.projectId,
      });
      if (!remote) throw new Error("Goal attachment missing");
      await updateTaskPolicy(db, child.taskId, {
        projectId: goal.projectId,
        remoteId: remote.id,
        baseBranch: remote.defaultBranch,
        goalTaskId: goal.taskId,
        parentTaskId: goal.taskId,
        relatedTaskId: goal.taskId,
        userManaged: true,
      });
      child.projectId = goal.projectId;
      const result = await seedSubmittedGoalChildResult(db, child.taskId);
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, child));
      const request = {
        projectId: goal.projectId,
        taskId: child.taskId,
        resultId: result.result_id,
        attemptId: result.attempt_id,
        commandId: "browser-child-approval",
        decision: "approve" as const,
        action: {
          kind: "approve_deliverable" as const,
          ownerKind: "result" as const,
          ownerId: result.attempt_id,
        },
      };
      const frames: string[] = [];
      const unsubscribe = registerUiTaskSubscriber(
        child.taskId,
        {
          readyState: 1,
          send: (data: string) => frames.push(data),
        } as never,
        "verbose",
        {
          membershipId: child.membershipId,
          accountId: child.accountId,
          userId: child.userId,
          projectId: child.projectId,
        },
      );
      try {
        const first = await caller.reviewResult(request);
        expect(first).toMatchObject({
          approved: true,
          commandOutcome: { state: "accepted", replayed: false, settleBy: "slice" },
        });
        expect(first.commandOutcome.committedVersion).toEqual(expect.any(Number));
        const changed = frames
          .map((frame) => JSON.parse(frame) as { type?: string; lazySlices?: string[] })
          .find((frame) => frame.type === "TaskEntityChanged");
        expect(changed?.lazySlices).toContain("results");
      } finally {
        unsubscribe();
      }
      const [before] = await db
        .select({ version: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, child.taskId));
      await db
        .delete(members)
        .where(and(eq(members.organizationId, goal.accountId), eq(members.userId, child.userId)));
      expect(await caller.reviewResult(request)).toMatchObject({
        commandOutcome: { state: "accepted", replayed: true },
      });
      await expect(
        caller.reviewResult({ ...request, attemptId: "different-attempt" }),
      ).rejects.toThrow("different browser request");
      const [after] = await db
        .select({ version: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, child.taskId));
      expect(after).toEqual(before);
      expect(await db.select().from(resultAttemptMemberApprovals)).toHaveLength(1);
      expect(await childStatusEffects(db, child.taskId)).toEqual([
        expect.objectContaining({ status: "member_approved" }),
      ]);
      expect(
        (await db.select().from(resultAttempts).where(eq(resultAttempts.id, result.attempt_id)))[0]
          ?.state,
      ).toBe("submitted");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("refused member Result acceptance", () => {
  type Seeded = Awaited<ReturnType<typeof seedRepositoryCodeResult>>;

  async function warningOf<T>(promise: Promise<T>): Promise<string> {
    const error = await promise.then(
      () => null,
      (caught: Error) => caught,
    );
    if (!(error instanceof TRPCError)) throw new Error(`expected a refusal, got ${String(error)}`);
    expect(error.code).toBe("CONFLICT");
    expect(error.cause).toBeInstanceOf(CommandWarningRefusedError);
    return error.message;
  }

  async function accept(
    db: TestDb,
    f: Seeded,
    commandId: string,
    decision: "accept" | "accept_and_merge" = "accept",
    options: { flush?: boolean } = {},
  ) {
    const caller = taskOrchestrationRouter.createCaller(buildCtx(db, f.seeded));
    const action = await acceptActionFor(db, f.seeded.taskId, f.attempt.attemptId);
    const result = caller.reviewResult({
      projectId: f.seeded.projectId,
      taskId: f.seeded.taskId,
      resultId: f.attempt.resultId,
      attemptId: f.attempt.attemptId,
      commandId,
      action,
      ...(decision === "accept_and_merge"
        ? { decision, resultPublicationId: f.publicationId ?? "" }
        : { decision }),
    });
    // The nudge's publication and delivery run detached.
    await result.catch(() => undefined);
    if (options.flush !== false) await flushBackgroundWork();
    return result;
  }

  async function addWorker(
    db: TestDb,
    f: Seeded,
    values: Partial<typeof agents.$inferInsert> = {},
  ): Promise<number> {
    const [worker] = await db
      .insert(agents)
      .values({
        taskId: f.seeded.taskId,
        roleId: f.seeded.workerRoleId,
        state: "idle",
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: "/wt-refusal-worker",
        branchName: "refusal-worker",
        wireName: "refusal-worker",
        instanceIndex: 2,
        ...values,
      })
      .returning({ id: agents.id });
    if (!worker) throw new Error("worker insert failed");
    return worker.id;
  }

  /** A direct child created after submission changes the attempt's frozen inputs. */
  async function addLateChild(db: TestDb, f: Seeded, taskNumber: number): Promise<void> {
    const child = await scaffoldTask(db, {
      accountId: f.seeded.accountId,
      userId: f.seeded.userId,
      withWorker: false,
      taskNumber,
      taskSlug: `late-child-${String(taskNumber)}`,
    });
    await updateTaskPolicy(db, child.taskId, {
      projectId: f.seeded.projectId,
      ...(await fixtureProjectPin(db, f.seeded)),
      relatedTaskId: f.seeded.taskId,
    });
    await db
      .update(tasks)
      .set({ createdAt: new Date(Date.now() + 60_000) })
      .where(eq(tasks.id, child.taskId));
  }

  async function nudgeRows(db: TestDb, taskId: string, kind: string) {
    const pending = await db
      .select()
      .from(pendingAgentInputs)
      .where(and(eq(pendingAgentInputs.taskId, taskId), sql`${pendingAgentInputs.kind} = ${kind}`));
    const systemInputs = await db
      .select()
      .from(events)
      .where(
        and(
          eq(events.taskId, taskId),
          eq(events.eventType, "SystemInput"),
          sql`${events.payload}->>'kind' = ${kind}`,
        ),
      );
    return { pending, systemInputs };
  }

  async function receipts(db: TestDb, taskId: string) {
    return db
      .select()
      .from(events)
      .where(
        and(eq(events.taskId, taskId), eq(events.eventType, "ResultAcceptanceRefusalRecorded")),
      )
      .orderBy(events.id);
  }

  const WORKERS_NUDGED = resultAcceptanceRefusalWarning("workers_unstopped", "nudged");

  it("nudges the coordinator to stop live workers once per undelivered nudge, then accepts", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedRepositoryCodeResult(db, 2310);
      const workerId = await addWorker(db, f);
      const kind = "result_accept_workers_unstopped_nudge";

      expect(await warningOf(accept(db, f, "refused-a"))).toBe(WORKERS_NUDGED);
      let rows = await nudgeRows(db, f.seeded.taskId, kind);
      expect(rows.pending).toHaveLength(1);
      expect(rows.pending[0]).toMatchObject({
        targetAgentId: f.seeded.coordinator.id,
        refId: f.attempt.attemptId,
        dispatchGuard: {
          kind: "result_acceptance_refusal",
          cycle: 1,
          attemptId: f.attempt.attemptId,
        },
      });
      expect(rows.systemInputs).toHaveLength(1);
      expect(rows.pending[0]?.payload).toBe(
        formatResultAcceptWorkersUnstoppedNudge({
          stoppable: [{ wireName: "refusal-worker", working: false }],
          exiting: [],
        }),
      );

      // A second press while the nudge waits says the same and adds nothing.
      expect(await warningOf(accept(db, f, "refused-b"))).toBe(WORKERS_NUDGED);
      // A replayed press answers from its receipt.
      expect(await warningOf(accept(db, f, "refused-a"))).toBe(WORKERS_NUDGED);
      rows = await nudgeRows(db, f.seeded.taskId, kind);
      expect(rows.pending).toHaveLength(1);
      expect(rows.systemInputs).toHaveLength(1);
      expect((await receipts(db, f.seeded.taskId)).map((row) => row.payload)).toEqual([
        {
          type: "ResultAcceptanceRefusalRecorded",
          attemptId: f.attempt.attemptId,
          refusal: { cause: "workers_unstopped", disposition: "nudged" },
        },
        {
          type: "ResultAcceptanceRefusalRecorded",
          attemptId: f.attempt.attemptId,
          refusal: { cause: "workers_unstopped", disposition: "already_notified" },
        },
      ]);
      expect(INTERNAL_DOCUMENT_EVENT_TYPES).toContain("ResultAcceptanceRefusalRecorded");

      // Once delivered, a replay of the skipped press still answers from its
      // receipt, and only a new press nudges again.
      await db.delete(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, f.seeded.taskId));
      expect(await warningOf(accept(db, f, "refused-b"))).toBe(
        resultAcceptanceRefusalWarning("workers_unstopped", "already_notified"),
      );
      rows = await nudgeRows(db, f.seeded.taskId, kind);
      expect(rows.pending).toHaveLength(0);
      expect(rows.systemInputs).toHaveLength(1);
      expect(await warningOf(accept(db, f, "refused-c"))).toBe(WORKERS_NUDGED);
      expect((await nudgeRows(db, f.seeded.taskId, kind)).systemInputs).toHaveLength(2);

      // Stopped workers finishing their review need no nudge.
      await db.delete(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, f.seeded.taskId));
      await db
        .update(agents)
        .set({ shutdownRequestedAt: new Date() })
        .where(eq(agents.id, workerId));
      expect(await warningOf(accept(db, f, "refused-d"))).toBe(
        "Not accepted yet: workers are finishing their memory review and exiting. Retry in a moment.",
      );
      expect((await nudgeRows(db, f.seeded.taskId, kind)).systemInputs).toHaveLength(2);

      await db
        .update(agents)
        .set({ state: "unknown", pid: null, lastDreamCompletedAt: new Date() })
        .where(eq(agents.id, workerId));
      // A refused command is no denial: the same command accepts once its
      // blocker is gone.
      await expect(accept(db, f, "refused-a")).resolves.toMatchObject({
        decision: "accept",
        replayed: false,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("asks the coordinator to integrate worker commits and resubmit", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedRepositoryCodeResult(db, 2311);
      await db
        .update(artifacts)
        .set({ createdAt: new Date(Date.now() - 60_000) })
        .where(eq(artifacts.agentId, f.seeded.coordinator.id));
      const workerId = await addWorker(db, f, { state: "unknown", pid: null });
      await db.insert(artifacts).values({
        seq: 915,
        id: ulid(),
        projectId: f.seeded.projectId,
        taskId: f.seeded.taskId,
        agentId: workerId,
        type: "commit",
        title: "worker work",
        refData: { branch: "refusal-worker", sha: "9".repeat(40), message: "worker work" },
      });
      expect(await warningOf(accept(db, f, "unintegrated"))).toBe(
        "Not accepted yet: worker commits aren't integrated into the Result. The coordinator was asked to integrate them and submit an updated Result. Review the new attempt once it arrives.",
      );
      const rows = await nudgeRows(db, f.seeded.taskId, "result_accept_work_unintegrated_nudge");
      expect(rows.pending).toHaveLength(1);
      expect(rows.pending[0]?.payload).toBe(
        formatResultAcceptWorkUnintegratedNudge({ count: 1, oldestSha: "9".repeat(40) }),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("invalidates an attempt whose frozen inputs changed instead of nudging", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedRepositoryCodeResult(db, 2312);
      await addLateChild(db, f, 2412);
      expect(await warningOf(accept(db, f, "stale-inputs"))).toBe(
        resultAcceptanceRefusalWarning("inputs_changed", "invalidated"),
      );
      const [attempt] = await db
        .select({ state: resultAttempts.state })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, f.attempt.attemptId));
      expect(attempt?.state).toBe("invalidated");
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(
            and(
              eq(pendingAgentInputs.taskId, f.seeded.taskId),
              eq(pendingAgentInputs.kind, "result_invalidated_notice"),
            ),
          ),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("warns about an invalidated attempt while the coordinator's notice is held", async () => {
    const { db, pglite } = await createTestDatabase();
    const gate = Promise.withResolvers<undefined>();
    const started = Promise.withResolvers<undefined>();
    const published = Promise.withResolvers<undefined>();
    const publicationGate = Promise.withResolvers<undefined>();
    const hub = await import("@/server/ui/hub");
    const publishUiTaskEvent = hub.publishUiTaskEvent;
    const publish = vi.spyOn(hub, "publishUiTaskEvent");
    try {
      const f = await seedRepositoryCodeResult(db, 2315);
      const { runtimeId } = await createTestRuntime(db, { accountId: f.seeded.accountId });
      await connectTestRuntime(db, runtimeId);
      await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, f.seeded.taskId));
      await db
        .update(agents)
        .set({ runtimeId, state: "idle", pid: 4242, turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, f.seeded.coordinator.id));
      await addLateChild(db, f, 2415);
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const { runSendBoundary, acceptRuntimeCommand } =
          await import("../helpers/runtime-command-mocks");
        await runSendBoundary(args);
        if (args[1].type === "SendInput") {
          started.resolve(undefined);
          await gate.promise;
        }
        return acceptRuntimeCommand(...args);
      });
      publish.mockImplementation(async (writer, event) => {
        const payload = event.payload as { type: string; kind?: string };
        if (payload.type === "SystemInput" && payload.kind === "result_invalidated_notice") {
          published.resolve(undefined);
          await publicationGate.promise;
        }
        return publishUiTaskEvent(writer, event);
      });
      // The warning returns while the notice's UI publication is still held;
      // the flush sends the notice to the runtime after it.
      expect(await warningOf(accept(db, f, "stale-held", "accept", { flush: false }))).toBe(
        resultAcceptanceRefusalWarning("inputs_changed", "invalidated"),
      );
      await published.promise;
      publicationGate.resolve(undefined);
      await started.promise;
    } finally {
      publicationGate.resolve(undefined);
      gate.resolve(undefined);
      publish.mockRestore();
      vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["workers", "unintegrated", "inputs", "document"] as const)(
    "refuses accept-and-merge admission for %s without a merge command",
    async (cause) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedRepositoryCodeResult(db, 2313, { document: cause === "document" });
        if (cause === "workers") await addWorker(db, f);
        if (cause === "unintegrated") {
          await db
            .update(artifacts)
            .set({ createdAt: new Date(Date.now() - 60_000) })
            .where(eq(artifacts.agentId, f.seeded.coordinator.id));
          const workerId = await addWorker(db, f, { state: "unknown", pid: null });
          await db.insert(artifacts).values({
            seq: 916,
            id: ulid(),
            projectId: f.seeded.projectId,
            taskId: f.seeded.taskId,
            agentId: workerId,
            type: "commit",
            title: "worker work",
            refData: { branch: "refusal-worker", sha: "9".repeat(40), message: "worker work" },
          });
        }
        if (cause === "inputs") await addLateChild(db, f, 2413);
        if (cause === "document") {
          // A writer whose invalidation has not drained moved the frozen cursor.
          if (!f.document) throw new Error("frozen document missing");
          await db
            .update(documents)
            .set({ currentRevisionId: f.document.firstRevisionId })
            .where(eq(documents.id, f.document.id));
        }
        expect(await warningOf(accept(db, f, `merge-${cause}`, "accept_and_merge"))).toBe(
          cause === "workers"
            ? WORKERS_NUDGED
            : cause === "unintegrated"
              ? resultAcceptanceRefusalWarning("work_unintegrated", "nudged")
              : resultAcceptanceRefusalWarning("inputs_changed", "invalidated"),
        );
        expect(await db.select().from(resultMemberMergeCommands)).toEqual([]);
        if (cause === "inputs" || cause === "document") {
          const [attempt] = await db
            .select({ state: resultAttempts.state })
            .from(resultAttempts)
            .where(eq(resultAttempts.id, f.attempt.attemptId));
          expect(attempt?.state).toBe("invalidated");
        }
        expect(
          await db
            .select()
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, f.seeded.taskId),
                eq(taskEffects.effectKind, "result_member_merge"),
              ),
            ),
        ).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("answers without acting when the refused attempt no longer owns the review", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedRepositoryCodeResult(db, 2314);
      const refusal = (attemptId: string, cause: "workers_unstopped" | "worker_review_running") =>
        new ResultAcceptanceRefusedError("refused", {
          cause,
          taskId: f.seeded.taskId,
          attemptId,
        });
      await expect(
        handleResultAcceptanceRefusal(db, refusal("not-the-attempt", "workers_unstopped"), {
          nudgeIdentity: "fence",
        }),
      ).resolves.toEqual({ cause: "workers_unstopped", disposition: "not_current" });
      await expect(
        handleResultAcceptanceRefusal(db, refusal(f.attempt.attemptId, "worker_review_running"), {
          nudgeIdentity: "review",
        }),
      ).resolves.toEqual({ cause: "worker_review_running", disposition: "wait" });
      // A parked review still owns its decision.
      const anchor = new Date("2026-09-05T12:00:00Z");
      await db
        .update(agents)
        .set({ state: "unknown", pid: null })
        .where(eq(agents.id, f.seeded.coordinator.id));
      await db
        .update(tasks)
        .set({ dormancyStartedAt: anchor })
        .where(eq(tasks.id, f.seeded.taskId));
      const [coordinator] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, f.seeded.coordinator.id));
      if (!coordinator) throw new Error("coordinator missing before park");
      expect(
        await applyDormancyPark(db, {
          taskId: f.seeded.taskId,
          now: new Date("2026-09-05T12:01:00Z"),
          anchor,
          agents: [coordinator],
        }),
      ).toMatchObject({ parked: true });
      await addWorker(db, f);
      await expect(
        handleResultAcceptanceRefusal(db, refusal(f.attempt.attemptId, "workers_unstopped"), {
          nudgeIdentity: "parked",
        }),
      ).resolves.toEqual({ cause: "workers_unstopped", disposition: "nudged" });
      await flushBackgroundWork();
      expect(
        (await nudgeRows(db, f.seeded.taskId, "result_accept_workers_unstopped_nudge")).pending,
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("drops a queued refusal nudge once its attempt stops owning the review", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedRepositoryCodeResult(db, 2315);
      await addWorker(db, f);
      await warningOf(accept(db, f, "guarded"));
      const guard = {
        cycle: 1,
        attemptId: f.attempt.attemptId,
      };
      expect(await resultDecisionOwnerHolds(db, f.seeded.taskId, guard)).toBe(true);
      await db
        .update(taskStates)
        .set({ phase: "execute" })
        .where(eq(taskStates.taskId, f.seeded.taskId));
      expect(await resultDecisionOwnerHolds(db, f.seeded.taskId, guard)).toBe(false);

      const { runtimeId } = await createTestRuntime(db, { accountId: f.seeded.accountId });
      await connectTestRuntime(db, runtimeId);
      await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, f.seeded.taskId));
      await db
        .update(agents)
        .set({ runtimeId, state: "idle", pid: 4242, turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, f.seeded.coordinator.id));
      vi.mocked(sendRuntimeCommand).mockClear();
      await dispatchPendingInputsForAgent(db, f.seeded.coordinator.id);
      expect(
        (await nudgeRows(db, f.seeded.taskId, "result_accept_workers_unstopped_nudge")).pending,
      ).toEqual([]);
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter(([, command]) => command.type === "SendInput"),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
