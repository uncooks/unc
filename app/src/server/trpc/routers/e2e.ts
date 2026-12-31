import { canRecover, lockRemoteActor } from "@/server/git/setup-actor";
import { fixtureRepositoryInput, prepareFixtureRepository } from "@/server/e2e/repository-fixture";
import { PROJECT_DESCRIPTION_MAX } from "@/lib/project-description";
import { projectSlugFieldSchema } from "@/lib/slug-regex";
import { projectRepositoryMetadata } from "@/server/git/project-repository-metadata";
import { clearResourceUsageOnProcessChange } from "@/server/db/agent-process-resource";
import { MAX_RUNTIME_AGENTS } from "@/lib/runtime-limits";
import { releaseApprovedPlan as releaseApprovedPlanInternal } from "@/server/engine/plan";
import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { forgeAutomationChoicesSchema } from "@/lib/forge-automation";
import { executionPolicyFields, withTaskExecutionPolicy } from "@/lib/task-policy";
import { normalizeBranchName } from "@/lib/git-ref";
import {
  seedMemoryApplicationFixture,
  seedMemoryStageFixtures,
} from "@/server/db/dev-seed/memory-stages";
import { taskCodeTargetSchema } from "@/server/db/json-types";
import {
  externalFailureBlockedWork,
  externalFailureCauses,
  externalIdentities,
  integrationInbox,
  integrationInboxDeliveries,
  integrationOutbox,
  integrationReceipts,
  projectLoops,
  projectSubscriptions,
  taskChannels,
  taskInputMailbox,
  taskParticipants,
} from "@/server/db/schema";
import {
  readCoreFixtureChannels,
  readCoreFixtureEvidence,
} from "@/server/e2e/core-channel-fixture";
import { seedDeliveryFailures } from "@/server/e2e/delivery-failure-fixture";
import { emailE2eProcedures } from "@/server/e2e/email-fixture";
import { forgeE2eProcedures } from "@/server/e2e/forge-fixture";
import { remoteHookE2eProcedures } from "@/server/e2e/remote-hook-fixture";
import { handoffE2eProcedures } from "@/server/e2e/handoff-fixture";
import { inboxFlowE2eProcedures } from "@/server/e2e/inbox-flow-fixture";
import { registerLoopFixtureTrigger } from "@/server/e2e/loop-fixture";
import {
  inspectSlackHumanCanvasForE2e,
  seedSlackHumanCanvasForE2e,
  slackHumanCanvasInspectionInputSchema,
  slackHumanCanvasSeedInputSchema,
} from "@/server/e2e/slack-canvas-fixture";
import {
  inspectSlackCanvasMirrorForE2e,
  slackCanvasMirrorInspectionInputSchema,
} from "@/server/e2e/slack-canvas-mirror-fixture";
import { slackDmEvidenceE2eProcedures } from "@/server/e2e/slack-dm-evidence-fixture";
import { slackDmTimeE2eProcedures } from "@/server/e2e/slack-dm-time-fixture";
import { slackFileE2eProcedures } from "@/server/e2e/slack-file-fixture";
import { webhookReceiverE2eProcedures } from "@/server/e2e/webhook-receiver-fixture";
import { flushBackgroundWork } from "@/server/engine/background";
import { settleAgentDataRemoval } from "@/server/engine/agent-data-removal-settlement";
import { allocateMemorySeq } from "@/server/engine/memory/seq";
import { collectMemoryChangesPublication } from "@/server/engine/memory/stage-publication";
import {
  flushFrozenResultInvalidationPostcommit,
  type FrozenResultInvalidationPostcommitCollector,
} from "@/server/engine/results/invalidation";
import { resolveAgents } from "@/server/engine/task-views";
import {
  externalMutationTransaction,
  lockExternalCauseMutation,
} from "@/server/external-failure/mutation-fence";
import {
  assertNestedRuntimeE2eGate,
  inspectMcpOAuthFixtureState,
  loopbackMcpIntegrationFixtureSchema,
  seedLoopbackMcpIntegrationFixture,
} from "@/server/integrations/mcp-e2e-fixtures";
import { enqueueOutboxOp } from "@/server/integrations/outbound/enqueue";
import { recordProviderHealth } from "@/server/integrations/outbound/provider-health";

import {
  admitInboxOccurrence,
  prepareInboxAdmissionAccount,
} from "@/server/integrations/routing/admission";
import { createLoop, seedProjectLoop } from "@/server/integrations/routing/loop-publication";
import {
  prepareLoopCreation,
  prepareLoopSeed,
  withRoutingMetadataRetry,
} from "@/server/integrations/routing/metadata-authority";
import { processIntegrationDelivery } from "@/server/integrations/routing/processor";
import { getIntegrationProvider } from "@/server/integrations/routing/registry";
import {
  registerTriggerHeadE2eProvider,
  TRIGGER_HEAD_E2E_PROVIDER,
} from "@/server/integrations/routing/trigger-head-e2e";
import { tickSchedule } from "@/server/integrations/schedule/due-work";
import {
  controlEnvGatedSlackPostFault,
  controlEnvGatedSlackResultCreate,
  controlEnvGatedSlackRootPostFault,
  setEnvGatedSlackChannelMembers,
} from "@/server/integrations/slack/client";
import { inspectSlackAppSecretStorage } from "@/server/integrations/slack/e2e-app-secrets";
import { controlSlackCompletion } from "@/server/integrations/slack/e2e-completion";
import { inspectSlackCoreControls } from "@/server/integrations/slack/e2e-core-controls";
import { setWebhookTransportFakeForE2e } from "@/server/network/webhook-transport";
import { authorityForRuntime, readyRuntimeSessions } from "@/server/runtime/connection";
import { checkpointTaskSocketsForE2e } from "@/server/ui/hub";
import { checkpointUserSocketsForE2e } from "@/server/ui/user-hub";
import { createHash, randomUUID } from "node:crypto";
import {
  claimConversationRetentionForE2e,
  waitForIntegrationDeliveryDecisionForE2e,
} from "../e2e-scheduler-drivers";
import { createLoopInput } from "./loop-input";

import { chatDeliveryFailureCauseWireSchema } from "@/lib/ui-event-wire";
import { holdChatMentionRouting } from "@/server/engine/chat-routing-e2e";
import { maybeFireLongIdleWorkersNudge } from "@/server/engine/long-idle-workers";
import {
  nudgeStrandedIdleTodosAgent,
  readStrandedIdleTodosCandidates,
} from "@/server/engine/incomplete-todos-nudge";
import { IDLE_TODOS_NUDGE_GRACE_MS } from "@/lib/nudge-timings";
import { terminallyRemovePendingInputsMatching } from "@/server/engine/pending-input-outbox";
import { latestRuntimeIdleSince } from "@/server/engine/quiescence-nudges";
import { handleTaskQuiescence } from "@/server/engine/review";
import {
  setLandingHoldForE2e,
  setResultPublishHoldForE2e,
} from "@/server/engine/results/publication-e2e-hold";
import { appendUserResultDecision } from "@/server/engine/results/user-decisions";
import { requestTaskDispatch } from "@/server/engine/scheduler-dispatch";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";
import { setRuntimeMaxAgents } from "@/server/runtime-max-agents";
import { listAccountRuntimeCatalogs } from "@/server/runtime/account-catalog";
import { flushDispatch, hasDispatchCollection } from "@/server/scheduler/dispatch-collection";
import {
  registerRuntimePassFence,
  runtimePassReceipts,
} from "@/server/scheduler/e2e-pass-receipts";
/**
 * E2E-only tRPC procedures.
 *
 * Each procedure MUST gate on `e2eFixturesEnabled()` and throw
 * `FORBIDDEN` otherwise. Production never sets `E2E_DB`, so these routes are
 * safe to ship but are only reachable in Playwright test runs.
 */
import { GENERAL_DOCUMENT_KIND_NAME, RESERVED_DOCUMENT_KIND_NAMES } from "@/lib/document-markdown";
import type { AgentLifecycleEventPayload } from "@/lib/lifecycle-events";
import { nameFieldSchema } from "@/lib/name-regex";
import { slugFieldSchema } from "@/lib/slug-regex";
import { taskCreationPolicy } from "@/lib/task-policy";
import { taskContentSchema, taskTitleSchema } from "@/lib/task-schemas";
import { taskSourceSchema } from "@/lib/task-source";
import { taskStateStatusLabel } from "@/lib/task-state/dashboard";
import { LEGACY_DECODE_ONLY_taskStatusEnum } from "@/lib/task-state/events";
import { mcpToolCallWireSchema, systemInputKindEnum } from "@/lib/ui-event-wire";
import { formatDocumentRef, parseUncRef } from "@/lib/unc-ref";
import { wireframeDocumentSchema } from "@/lib/wireframe/document-schema";
import { manualSignUp } from "@/server/auth/manual-signup";
import type { AppDb } from "@/server/db/client";
import type { AgentConfig } from "@/server/db/json-types";
import {
  agents,
  agentStateEnum,
  artifacts,
  projectLinks,
  canvasSyncRequests,
  documentChangelog,
  documentKinds,
  documentRevisions,
  documents,
  events,
  externalIdentityClaims,
  findingDecisions,
  gitProviderEnum,
  gitPushRequestOrigins,
  gitPushRequests,
  hardDeletionRequests,
  accounts,
  invitations,
  members,
  memories,
  memoryKinds,
  pendingAgentInputs,
  planApprovalEnum,
  plans,
  projectHookCleanups,
  projectWebhookRegistrations,
  projectGitRemotes,
  forgeSelfOperations,
  projectIntegrations,
  projects,
  resultAttemptPublications,
  resultAttempts,
  resultItems,
  resultMemberMergeCommands,
  roles,
  runtimes,
  runtimeStateStreamCursors,
  schedulerWakeups,
  secrets,
  taskEffects,
  taskKindEnum,
  taskOriginEnum,
  tasks,
  taskStates,
  todoKindEnum,
  todoTargetTypeEnum,
  userPushSubscriptions,
  users,
  validationEffortEnum,
  validationFindings,
  validationKindEnum,
  validationRounds,
  validations,
  validationStatusEnum,
  workflows,
} from "@/server/db/schema";
import {
  e2eHealthOriginModeEnum,
  setE2eHealthOriginMode,
} from "@/server/e2e/health-origin-override";
import { prepareArtifactBlob } from "@/server/engine/artifact-file";
import {
  allocateProjectArtifactSerial,
  insertArtifact,
  reserveArtifactInsert,
} from "@/server/engine/artifacts";
import { withPrArtifactRepository } from "@/server/engine/pr-artifact-repository";
import {
  insertProjectRemote,
  defaultProjectRemote,
  readProjectRemote,
  retireProjectRemote,
  setDefaultProjectRemote,
} from "@/server/git/project-remotes";
import { repositoryCoordinates } from "@/server/git/repo-url";
import { frozenForgeSource } from "@/server/git/source-authority";
import { branchUrlFor } from "@/lib/git-urls";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { defaultDormancyDeps, runDormancySweepForTask } from "@/server/engine/dormancy";
import {
  appendTaskEvent,
  insertTaskEventRow,
  insertTaskEventRowsUnpublished,
  mintTaskEventId,
  publishInsertedTaskEvent,
} from "@/server/engine/events";
import { requestHardDeletion } from "@/server/engine/hard-deletion";
import { sweepIdleAgentProcesses } from "@/server/engine/idle-agent-park";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { ensureTaskPlanCycleClaimTx, nextTaskPlanRevisionTx } from "@/server/engine/plan-serial";
import { UNC_KIND_NAME } from "@/server/engine/prompts/unc";
import { taskDeliverableEnum } from "@/server/engine/repo";
import {
  abandonMemberMergeClaim,
  settleMemberMergeForE2e,
} from "@/server/engine/results/member-merge";
import {
  resultMemberMergeHeldForE2e,
  setResultMemberMergeHoldForE2e,
} from "@/server/engine/results/member-merge-e2e-hold";
import { acceptResultAttemptInTransaction } from "@/server/engine/results/review";
import { submitResult } from "@/server/engine/results/service";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { runConversationRetention as runConversationRetentionRow } from "@/server/engine/retention/conversation-retention";
import { startRoutedTask, type RoutedTaskStartOutcome } from "@/server/engine/routed-task-start";
import {
  allocateProjectOwnedSerial,
  allocateTaskOwnedProjectSerial,
  lockProjectInsertFence,
} from "@/server/engine/serials";
import { buildSystemInputPayload } from "@/server/engine/system-input-payload";
import { acquireGoalChildEntry } from "@/server/engine/goal-child-entry";
import { withTerminalLeaseNotificationTransaction } from "@/server/notifications/notifications";
import { takeTaskEntitySources } from "@/server/scheduler/dispatch-collection";
import { taskEntityDependencySourceEnum } from "@/server/task-state/entity-dependencies";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { insertTodoWithSeq } from "@/server/engine/todo-create";
import {
  productionTaskEntityMutationBoundary,
  publishCommittedTaskMutation,
  publishCommittedTaskMutationWithoutPreImage,
  publishNoticesToConnectedMembers,
  publishProjectChanged,
  publishProjectListChanged,
} from "@/server/engine/user-signals";
import { passReportPayload } from "@/server/engine/validation-rounds";
import { lockProjectValidatorRoles } from "@/server/engine/validator-constraints";
import { createWireframe, getWireframeRevision } from "@/server/engine/wireframes";
import { seedGithubAppInstallationFixture } from "@/server/integrations/github-app-e2e-fixtures";
import {
  createIntegrationOutboxDispatchJob,
  createIntegrationOutboxReconcileJob,
} from "@/server/integrations/outbound/processor";
import {
  editSlackCanvasFixture,
  inspectSlackCanvasFixtureEditFault,
  ProviderE2eFixtureError,
  readSlackCanvasFixture,
  seedProviderDocumentLibraryFixture,
  seedUnavailableProviderDocumentObservation,
  setSlackCanvasFixtureAvailability,
  setSlackCanvasFixtureDownloadDelay,
  setSlackCanvasFixtureEditFault,
} from "@/server/integrations/provider-e2e-fixtures";
import { readCanvasMirror } from "@/server/integrations/slack/canvas-binding-state";
import {
  envGatedSlackFakeCanvasCreateFailures,
  inspectEnvGatedSlackFake,
  registerEnvGatedSlackFakeBinding,
  resetEnvGatedSlackFake,
  setEnvGatedSlackFakeCanvasCreateFailure,
  setEnvGatedSlackFakeThread,
} from "@/server/integrations/slack/client";
import { runSlackDueWorkOnce, SLACK_DUE_WORK_LANES } from "@/server/integrations/slack/due-work";
import { runCanvasDueWorkOnce } from "@/server/integrations/slack/due-work/canvas";
import {
  expireSlackReviewCapabilitiesForE2e,
  findSlackResultCardForE2e,
  inspectSlackResultCardE2eState,
  inspectSlackThreadE2eMessages,
} from "@/server/integrations/slack/e2e-result-card-assertions";
import {
  createSlackE2eFixtureStorage,
  ensureSlackClaimFixtureBinding,
  loadSlackAccountIntegration,
  loadSlackBindingWorkspaceProjection,
  type SlackFixtureBindingProjection,
} from "@/server/integrations/slack/provider-storage";
import { mintSlackReviewCapability } from "@/server/integrations/slack/review-capability";
import { lockLifecycleTaskPrefix } from "@/server/lifecycle/owner-locks";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { documentKindNameSchema } from "@/server/mcp/document-schemas";
import { memoryKindNameSchema } from "@/server/mcp/memory-schemas";
import { getTaskEntityStore } from "@/server/process-task-entity-store";
import { hasRuntimeDueWork, isRuntimeQuiet, markRuntimeIdleIfQuiet } from "@/server/runtime/idle";
import { runtimeAdapterTypeSchema } from "@/server/runtime/protocol";
import { completeDueRow, dueWorkOutcome } from "@/server/scheduler/due-work";
import { conversationRetentionColumns } from "@/server/scheduler/due-work-jobs";
import { armTaskQuiescence } from "@/server/scheduler/due-work-producers";
import { abandonBlob, lockPendingBlob, publishBlob } from "@/server/storage/blobs";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { insertChildAdmission } from "@/server/engine/child-admissions";
import { readTaskRepositoryIdentity } from "@/server/git/task-repository";
import { pinnedKey } from "@/server/engine/results/pinned-pr-key";
import { EFFECT_INTENT_SPECS } from "@/server/task-state/effects/intents";
import { completeEffect } from "@/server/task-state/effects/lease";
import { runEffectSweep, type RunEffectSweepResult } from "@/server/task-state/effects/dispatcher";
import { createTaskEntityMutationBoundary } from "@/server/task-state/entity-mutation";
import {
  installTaskStateFixturePresetInTransaction,
  taskStateFixturePresetEnum,
  taskStateFixturePresetForLegacyStatus,
} from "@/server/task-state/fixture-preset";
import { installExactCurrentPlanSnapshotTx } from "@/server/task-state/plan-cycle";
import { resolveTaskState } from "@/server/task-state/resolve";
import type { Tx } from "@/server/task-state/tx";
import {
  assertAdminOfAccount,
  assertOwnerOfAccount,
  assertExplicitRuntimeEligible,
  assertMemberOfAccount,
  getProjectForUser,
  isRuntimeActorEligible,
} from "@/server/trpc/access";
import {
  dispatchTaskEffectsAndWait,
  readTaskAgentDataRemovals,
  settleTaskAgentDataRemovalsAndWait,
} from "@/server/trpc/e2e-task-effects";
import { protectedProcedure, requireActiveOrganizationId, router } from "@/server/trpc/init";
import { directoryRouter } from "@/server/trpc/routers/directory";
import { documentRouter } from "@/server/trpc/routers/document";
import { memoryRouter } from "@/server/trpc/routers/memory";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import {
  createProjectInAccount,
  setupAccountProject,
  loadBrowserProject,
} from "@/server/trpc/routers/project";
import { roleRouter } from "@/server/trpc/routers/role";
import { taskRouter } from "@/server/trpc/routers/task";
import { workflowRouter } from "@/server/trpc/routers/workflow";
import { registerWireframeCaptureRender } from "@/server/wireframe-capture-registry";
import { TRPCError } from "@trpc/server";
import { and, asc, count, desc, eq, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import crypto from "node:crypto";
import { ulid } from "ulid";
import { z } from "zod";
import { projectRemotesRouter } from "./project-remotes";
import {
  getRemoteForgeAutomationStatus,
  connectRemoteForgeAutomation,
} from "@/server/integrations/forge/automation";
import {
  claimGitPushDeadlines,
  runClaimedGitPushDeadline,
} from "@/server/engine/git-push-requests";
import { getRepositoryRoot } from "../repository-root";
import { claimRemoteHookCleanups } from "@/server/git/remote-hook-jobs";

async function setFixtureResultPolicy(
  db: AppDb,
  taskId: string,
  deliveryCode: "required" | "not_required",
): Promise<void> {
  await db.transaction(async (tx) => {
    const [task] = await tx
      .select()
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .for("no key update")
      .limit(1);
    if (!task) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
    await tx
      .update(tasks)
      .set({
        ...executionPolicyFields({
          ...task.executionPolicy,
          deliveryCode,
          resultRequirement: "required",
        }),
        validationEffort: "off",
      })
      .where(eq(tasks.id, taskId));
  });
}

/** Ten years: a seeded publication state keeps its result_publish effect out of every pass. */
const PARKED_PUBLICATION_DELAY_SECONDS = 10 * 365 * 24 * 60 * 60;
/** Minimal valid agent config for E2E-seeded roles (never actually spawned). */
const E2E_AGENT_CONFIG: AgentConfig = { type: "claude", model: "sonnet" };
const exactWireframeRefSchema = z
  .string()
  .refine(
    (value) => parseUncRef(value)?.kind === "wireframeRevision",
    "Expected an exact canonical wireframe revision ref",
  );

/** Same `changedFiles[].kind` vocabulary as `protocol.ts`'s `changedFileSchema`
 * / `ui-event-wire.ts`'s `WorktreeChanged` mirror. */
const changedFileKindEnum = [
  "added",
  "modified",
  "deleted",
  "renamed",
  "copied",
  "type_changed",
] as const;
type ChangedFileKind = (typeof changedFileKindEnum)[number];

const behavioralKindSchema = z
  .object({
    name: memoryKindNameSchema,
    description: z.string().min(1).max(500),
  })
  .strict();

const behavioralScenarioSchema = z
  .object({
    accountId: z.string().min(1),
    slug: slugFieldSchema(128),
    repo: fixtureRepositoryInput.nullable().optional(),
    roles: z
      .array(
        z
          .object({
            name: nameFieldSchema(256),
            description: z.string().min(1).max(80),
            systemPrompt: z.string().min(1).max(65535),
            adapter: runtimeAdapterTypeSchema,
            model: z.string().min(1).max(256),
            isValidator: z.boolean().optional(),
          })
          .strict(),
      )
      .min(1)
      .max(64),
    workflow: z
      .object({
        name: nameFieldSchema(256),
        coordinatorRole: nameFieldSchema(256),
        isCollabWorkflow: z.boolean().optional(),
        roleNames: z.array(nameFieldSchema(256)).max(64),
      })
      .strict(),
    /** More workflows in the same project. A goal workflow's tasks are goals. */
    extraWorkflows: z
      .array(
        z
          .object({
            name: nameFieldSchema(256),
            coordinatorRole: nameFieldSchema(256),
            isCollabWorkflow: z.boolean().optional(),
            roleNames: z.array(nameFieldSchema(256)).max(64),
            isGoalWorkflow: z.boolean().optional(),
          })
          .strict(),
      )
      .max(8)
      .optional(),
    memoryKinds: z.array(behavioralKindSchema).max(32).optional(),
    documentKinds: z
      .array(
        z
          .object({
            name: documentKindNameSchema,
            description: z.string().min(1).max(500),
          })
          .strict(),
      )
      .max(32)
      .optional(),
    documents: z
      .array(
        z
          .object({
            title: z.string().min(1).max(500),
            kind: documentKindNameSchema,
            body: z.string().max(1_000_000).optional(),
          })
          .strict(),
      )
      .max(128)
      .optional(),
    memories: z
      .array(
        z
          .object({
            description: z
              .string()
              .min(1)
              .max(200)
              .regex(/^[^\r\n]*$/, "Memory description must be one line"),
            kind: memoryKindNameSchema,
            content: z.string().min(1),
            readOnly: z.boolean().optional(),
            visibility: z.number().int().nonnegative().optional(),
          })
          .strict(),
      )
      .max(128)
      .optional(),
    tasks: z
      .array(
        z
          .object({
            slug: slugFieldSchema(31),
            title: taskTitleSchema,
            content: taskContentSchema,
            deliverable: z.enum(taskDeliverableEnum),
            requirePlanApproval: z.boolean(),
            baseBranch: z.string().min(1).max(256).optional(),
            validationEffort: z.enum(validationEffortEnum.enumValues).optional(),
            /** Finite task brief created through task.createQuick. */
            quick: z.boolean().optional(),
            /** Workflow name. Omitted means `workflow`. */
            workflow: nameFieldSchema(256).optional(),
          })
          .strict(),
      )
      .max(128),
  })
  .strict();

function assertBehavioralE2eGate(): void {
  if (!e2eFixturesEnabled()) {
    throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
  }
}

function fixtureBadRequest(message: string): never {
  throw new TRPCError({ code: "BAD_REQUEST", message });
}

/**
 * An admin's project in an account, read without the deletion-clock access
 * fence so fixtures can drive a deletion the account has already accepted.
 */
async function e2eAccountProject(
  db: AppDb,
  userId: string,
  input: { accountId: string; projectId: string },
) {
  await assertAdminOfAccount(db, userId, input.accountId);
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, input.projectId), eq(projects.accountId, input.accountId)));
  if (!project) throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
  const remote = await defaultProjectRemote(db, input);
  return { ...project, remote };
}

async function assertE2eRuntimeAccess(
  db: AppDb,
  userId: string,
  input: { projectId: string; runtimeId: string },
): Promise<void> {
  const project = await getProjectForUser(db, userId, input.projectId);
  if (!(await isRuntimeActorEligible(db, input.runtimeId, project.accountId, userId)))
    throw new TRPCError({ code: "NOT_FOUND", message: "Runtime not found" });
}

function assertCapstoneE2eGate(): void {
  if (!e2eFixturesEnabled() || process.env.UNC_SLACK_FAKE !== "1") {
    throw new TRPCError({ code: "FORBIDDEN", message: "Capstone E2E-only endpoint" });
  }
}

function normalizeProviderFixtureError(error: Error, missingMessage: string): never {
  if (error instanceof ProviderE2eFixtureError) {
    if (error.code === "provider_fixture_forbidden") {
      throw new TRPCError({ code: "FORBIDDEN", message: "Capstone E2E-only endpoint" });
    }
    if (
      error.code === "provider_fixture_target_missing" ||
      error.code === "provider_fixture_authority_stale"
    ) {
      throw new TRPCError({ code: "NOT_FOUND", message: missingMessage });
    }
  }
  throw new TRPCError({
    code: "INTERNAL_SERVER_ERROR",
    message: "Provider fixture operation failed",
  });
}

const capstoneNamespaceSchema = z
  .string()
  .min(1)
  .max(18)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Use a lowercase slug namespace");

const slackVisualNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._ -]*$/, "Use a bounded display-safe fixture name");

const slackVisualFixtureSchema = z
  .object({
    healthStatus: z.enum(["healthy", "unhealthy"]).optional(),
    healthCheckedMinutesAgo: z.number().int().min(0).max(120).optional(),
    healthCheckedAt: z.coerce.date().optional(),
    lastInboundEvent: z
      .object({
        minutesAgo: z.number().int().min(0).max(120).optional(),
        at: z.coerce.date().optional(),
        type: slackVisualNameSchema,
        channelId: slackVisualNameSchema.nullable(),
      })
      .strict()
      .refine((event) => (event.at === undefined) !== (event.minutesAgo === undefined), {
        message: "Use exactly one inbound-event timestamp",
      })
      .optional(),
    rateLimitedMinutesAgo: z.number().int().min(0).max(60).optional(),
    rateLimitedAt: z.coerce.date().optional(),
    rateLimitedMinute: z.number().int().min(0).max(59).optional(),
    collisionScan: z
      .object({
        completedMinutesAgo: z.number().int().min(0).max(120).optional(),
        truncated: z.boolean(),
        warningsOverflow: z.number().int().min(0).max(1_000),
        warnings: z
          .array(
            z
              .object({
                roleName: slackVisualNameSchema,
                workspaceName: slackVisualNameSchema,
                kind: z.enum(["user", "usergroup"]),
                match: z.enum(["exact", "prefix"]),
              })
              .strict(),
          )
          .max(4),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((fixture, ctx) => {
    if (fixture.healthCheckedMinutesAgo !== undefined && fixture.healthStatus === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["healthCheckedMinutesAgo"],
        message: "healthCheckedMinutesAgo requires healthStatus",
      });
    }
    if (fixture.healthCheckedAt !== undefined && fixture.healthStatus === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["healthCheckedAt"],
        message: "healthCheckedAt requires healthStatus",
      });
    }
    if (fixture.healthCheckedAt !== undefined && fixture.healthCheckedMinutesAgo !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["healthCheckedAt"],
        message: "Use one health timestamp",
      });
    }
    if (
      fixture.rateLimitedMinute !== undefined &&
      fixture.rateLimitedMinutesAgo === undefined &&
      fixture.rateLimitedAt === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["rateLimitedMinute"],
        message: "rateLimitedMinute requires a rate-limit timestamp",
      });
    }
    if (fixture.rateLimitedAt !== undefined && fixture.rateLimitedMinutesAgo !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["rateLimitedAt"],
        message: "Use one rate-limit timestamp",
      });
    }
  });

type CreatedFixtureToken = { created: true; token: string } | { created: false; token: null };

function mintFixtureToken(): { token: string; tokenHash: string } {
  const token = crypto.randomBytes(32).toString("base64url");
  return {
    token,
    tokenHash: crypto.createHash("sha256").update(token).digest("hex"),
  };
}

async function ensureFixtureUser(db: AppDb, namespace: string): Promise<string> {
  const email = `e2e-${namespace}-existing@example.test`;
  const [existing] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, email))
    .limit(1);
  if (existing) return email;
  await db.insert(users).values({
    id: ulid(),
    name: `e2e-${namespace}-existing`,
    email,
    emailVerified: true,
  });
  return email;
}

async function insertClaimFixture(
  db: AppDb,
  args: {
    accountId: string;
    projectId: string;
    integration: SlackFixtureBindingProjection;
    namespace: string;
    fixture: string;
    email: string | null;
    expiresAt: Date;
    consumedAt?: Date;
    consumedByUserId?: string;
  },
): Promise<CreatedFixtureToken> {
  const externalUserId = `U_E2E_${args.namespace}_${args.fixture}`;
  const integration = args.integration;
  if (!integration.externalWorkspaceId) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "fixture installation has no workspace",
    });
  }
  const [existing] = await db
    .select({ id: externalIdentityClaims.id })
    .from(externalIdentityClaims)
    .where(
      and(
        eq(externalIdentityClaims.accountId, args.accountId),
        eq(externalIdentityClaims.accountIntegrationId, integration.accountIntegrationId),
        eq(externalIdentityClaims.externalUserId, externalUserId),
      ),
    )
    .limit(1);
  if (existing) return { created: false, token: null };

  const minted = mintFixtureToken();
  await db.insert(externalIdentityClaims).values({
    id: ulid(),
    accountId: args.accountId,
    accountIntegrationId: integration.accountIntegrationId,
    originProjectId: args.projectId,
    originIntegrationId: integration.bindingId,
    provider: "slack",
    externalWorkspaceId: integration.externalWorkspaceId,
    externalUserId,
    adminIssued: false,
    tokenHash: minted.tokenHash,
    email: args.email,
    expiresAt: args.expiresAt,
    consumedAt: args.consumedAt ?? null,
    consumedByUserId: args.consumedByUserId ?? null,
  });
  return { created: true, token: minted.token };
}

async function insertInvitationFixture(
  db: AppDb,
  args: {
    accountId: string;
    inviterId: string;
    email: string;
    status: string;
    expiresAt: Date;
  },
): Promise<CreatedFixtureToken> {
  const [existing] = await db
    .select({ id: invitations.id })
    .from(invitations)
    .where(
      and(
        eq(invitations.organizationId, args.accountId),
        eq(invitations.inviterId, args.inviterId),
        eq(invitations.email, args.email),
        eq(invitations.status, args.status),
      ),
    )
    .limit(1);
  if (existing) return { created: false, token: null };

  const token = ulid();
  await db.insert(invitations).values({
    id: token,
    organizationId: args.accountId,
    email: args.email,
    role: "member",
    status: args.status,
    expiresAt: args.expiresAt,
    inviterId: args.inviterId,
  });
  return { created: true, token };
}

function outboundPurpose(idempotencyKey: string | null): string {
  if (idempotencyKey?.startsWith("canvas-mirror:") === true) return "canvas-mirror";
  if (idempotencyKey?.startsWith("dev-task-terminal:") === true) return "dev-task-terminal";
  if (idempotencyKey?.startsWith("todo:") === true) return "todo-answer";
  if (idempotencyKey?.startsWith("slack-evt:") === true) return "slack-event";
  return "agent-message";
}

async function assertTaskInProject(
  db: Parameters<typeof getProjectForUser>[0],
  projectId: string,
  taskId: string,
): Promise<void> {
  const [task] = await db
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .limit(1);
  if (task?.projectId !== projectId) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
  }
}

/**
 * Minimal syntactically-plausible unified diff for a seeded changed file —
 * just enough for `UnifiedDiffView` to render something if a spec opens the
 * drawer. The inline "Changes (N)" list badges (`fileKindBadge` in
 * `app-sidebar-right.tsx`) render off the explicit `kind` field, not diff
 * content, so callers that only assert badges don't need to supply one.
 */
function stubChangedFileDiff(
  kind: ChangedFileKind,
  path: string,
  oldPath: string | undefined,
): string {
  switch (kind) {
    case "added":
      return `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+e2e seed content\n`;
    case "deleted":
      return `diff --git a/${path} b/${path}\ndeleted file mode 100644\n--- a/${path}\n+++ /dev/null\n@@ -1 +0,0 @@\n-e2e seed content\n`;
    case "renamed":
    case "copied": {
      const fromPath = oldPath ?? path;
      return `diff --git a/${fromPath} b/${path}\n${kind === "renamed" ? "rename from" : "copy from"} ${fromPath}\n${kind === "renamed" ? "rename to" : "copy to"} ${path}\n`;
    }
    case "modified":
    case "type_changed":
      return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`;
  }
}

async function setFixtureOutboxState(
  tx: Tx,
  opId: string,
  status: "failed" | "unconfirmed",
  lastErrorCode?: string,
) {
  await tx
    .update(integrationOutbox)
    .set({
      status,
      lastErrorCode: lastErrorCode ?? null,
      claimToken: null,
      claimExpiresAt: null,
      dueAt: null,
      retryAfter: null,
      reconcileDueAt: null,
      reconcileClaimToken: null,
      reconcileClaimExpiresAt: null,
      reconcileRetryAfter: null,
      updatedAt: new Date(),
    })
    .where(eq(integrationOutbox.id, opId))
    .returning({
      accountId: integrationOutbox.accountId,
      projectId: integrationOutbox.projectId,
      taskId: integrationOutbox.taskId,
    });
}

/**
 * Insert a fixture artifact row with its project serial, without the
 * invalidation and card publication `insertArtifact` runs.
 */
async function insertE2eArtifactRow(
  db: AppDb,
  values: Omit<typeof artifacts.$inferInsert, "projectId" | "seq">,
): Promise<void> {
  await db.transaction(async (tx) => {
    const serial = await allocateProjectArtifactSerial(tx, values.taskId);
    await tx.insert(artifacts).values({ ...values, ...serial });
  });
}

/** An agent on `taskId` for an artifact's NOT-NULL FK: an existing one, else a minted idle one. */
async function ensureE2eArtifactAgent(
  db: AppDb,
  projectId: string,
  taskId: string,
  wireName: string,
): Promise<number> {
  const existing = await db
    .select({ id: agents.id })
    .from(agents)
    .where(eq(agents.taskId, taskId))
    .limit(1);
  if (existing[0]) return existing[0].id;
  const roleRows = await db
    .select({ id: roles.id, agent: roles.agent })
    .from(roles)
    .where(eq(roles.projectId, projectId))
    .limit(1);
  let roleId = roleRows[0]?.id ?? null;
  let agentConfig: AgentConfig = roleRows[0]?.agent ?? E2E_AGENT_CONFIG;
  if (roleId == null) {
    roleId = ulid();
    const suffix = ulid().slice(-6).toLowerCase();
    await db.insert(roles).values({
      id: roleId,
      projectId,
      name: `E2E Role ${suffix}`,
      description: "E2E",
      systemPrompt: "E2E",
      agent: E2E_AGENT_CONFIG,
    });
    agentConfig = E2E_AGENT_CONFIG;
  }
  const inserted = await db
    .insert(agents)
    .values({
      taskId,
      roleId,
      state: "idle",
      agentConfig,
      worktreePath: "",
      branchName: "",
      wireName,
      instanceIndex: 1,
      source: "runtime",
    })
    .returning();
  const agentId = inserted[0]?.id;
  if (agentId == null) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "agent insert returned no row",
    });
  }
  return agentId;
}

async function seedRepositoryProject(
  db: AppDb,
  actorUserId: string,
  input: {
    accountId: string;
    slug: string;
    description?: string;
    memoryEnabled?: boolean;
    defaultKinds?: boolean;
    playbookIds?: string[];
    onboardingManagerTasks?: boolean;
    repo?: z.infer<typeof fixtureRepositoryInput> | null;
  },
) {
  const { accountId, repo } = input;
  const attach = repo ? await prepareFixtureRepository(db, { accountId, actorUserId }, repo) : null;
  const id = await setupAccountProject(
    db,
    accountId,
    { ...input, createdBy: actorUserId },
    {
      hasRepository: !!attach,
      async lock(tx) {
        if (!canRecover((await lockRemoteActor(tx, accountId, actorUserId)).role))
          throw new TRPCError({ code: "FORBIDDEN" });
      },
      async attach(tx, id) {
        await attach?.(tx, id);
      },
    },
  );
  await publishProjectListChanged(db, accountId);
  return db.transaction((tx) => loadBrowserProject(tx, id), { isolationLevel: "repeatable read" });
}

async function attachFixtureRepository(
  db: AppDb,
  project: { accountId: string; id: string },
  actorUserId: string,
  input: z.infer<typeof fixtureRepositoryInput>,
) {
  const attach = await prepareFixtureRepository(
    db,
    { accountId: project.accountId, actorUserId },
    input,
  );
  return db.transaction((tx) => attach(tx, project.id));
}

async function seedResultRepository(
  db: AppDb,
  owner: { accountId: string; id: string },
  actorUserId: string,
  input: { taskId: string; coordinatorAgentId: number; branch: string },
) {
  const remote = await attachFixtureRepository(db, owner, actorUserId, {
    repoUrl: "https://github.com/e2e/result",
    gitProvider: "github",
    forgeRepoId: "7",
    defaultBranch: "main",
  });
  await db.transaction(async (tx) => {
    await tx
      .update(tasks)
      .set({ remoteId: remote.id, baseBranch: remote.defaultBranch })
      .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, owner.id)));
    await tx
      .update(agents)
      .set({
        executionProjectId: owner.id,
        branchName: input.branch,
        executionRepo: {
          kind: "git",
          projectId: owner.id,
          repoUrl: remote.repoUrl,
          effectiveRepoUrl: remote.repoUrl,
          readOnly: false,
          defaultBranch: remote.defaultBranch,
          gitProvider: remote.gitProvider,
          verifiedOwner: {
            provider: remote.gitProvider,
            forgeOrigin: remote.origin,
            repositoryId: "7",
          },
        },
      })
      .where(and(eq(agents.id, input.coordinatorAgentId), eq(agents.taskId, input.taskId)));
  });
  return remote;
}

export const e2eRouter = router({
  seedRepositoryProject: protectedProcedure
    .input(
      z.strictObject({
        accountId: z.string().min(1),
        slug: projectSlugFieldSchema(),
        description: z.string().max(PROJECT_DESCRIPTION_MAX).optional(),
        memoryEnabled: z.boolean().optional(),
        defaultKinds: z.boolean().optional(),
        playbookIds: z.array(z.string().min(1)).max(20).optional(),
        repo: fixtureRepositoryInput,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      return seedRepositoryProject(ctx.db, ctx.session.user.id, input);
    }),

  /**
   * Attaches a remote to a project through the production insert, as a
   * verified attachment would. The first remote of a project is `origin`;
   * a project with any remote reads and saves each task's repository pair.
   */
  attachProjectRemote: protectedProcedure
    .input(
      z.strictObject({
        projectId: z.string().min(1),
        name: z.string().min(1).max(64),
        repoUrl: z.url(),
        defaultBranch: z.string().min(1).max(255),
        forgeRepoId: z.string().min(1).max(64),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const remote = await ctx.db.transaction((tx) =>
        insertProjectRemote(tx, {
          accountId: project.accountId,
          projectId: project.id,
          ...repositoryCoordinates(input.repoUrl),
          name: input.name,
          forgeRepoId: input.forgeRepoId,
          defaultBranch: input.defaultBranch,
          state: "attached",
        }),
      );
      return { id: remote.id, name: remote.name };
    }),

  /**
   * Moves a remote's recorded default branch as the provider would report it,
   * with no provider check, and tells the project's viewers.
   */
  setRemoteDefaultBranch: protectedProcedure
    .input(
      z.strictObject({
        accountId: z.string().min(1),
        projectId: z.string().min(1),
        remoteId: z.string().min(1),
        defaultBranch: z.string().min(1).max(255),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      if (project.accountId !== input.accountId)
        throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
      const branch = normalizeBranchName(input.defaultBranch);
      if (!branch.ok || !branch.value) fixtureBadRequest("Invalid default branch");
      const defaultBranch = branch.value;
      const updated = await ctx.db.transaction((tx) =>
        tx
          .update(projectGitRemotes)
          .set({ defaultBranch, updatedAt: sql`date_trunc('milliseconds', now())` })
          .where(
            and(
              eq(projectGitRemotes.id, input.remoteId),
              eq(projectGitRemotes.projectId, project.id),
              eq(projectGitRemotes.accountId, input.accountId),
              eq(projectGitRemotes.state, "attached"),
            ),
          )
          .returning({ id: projectGitRemotes.id }),
      );
      if (!updated.length) throw new TRPCError({ code: "NOT_FOUND", message: "Remote not found" });
      await publishProjectChanged(ctx.db, project.id);
      return { defaultBranch };
    }),

  // Read the same settings version as the settings form.
  remoteSettingsVersion: protectedProcedure
    .input(z.strictObject({ accountId: z.string().min(1), projectId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      return (await projectRemotesRouter.createCaller(ctx).get(input)).version;
    }),

  setDefaultRemote: protectedProcedure
    .input(
      z.strictObject({
        accountId: z.string().min(1),
        projectId: z.string().min(1),
        remoteId: z.string().min(1),
        version: z.string().min(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      await projectRemotesRouter.createCaller(ctx).setDefault(input);
      return { remoteId: input.remoteId };
    }),

  releaseApprovedPlan: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), taskId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled())
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
        .limit(1);
      if (!task) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      await releaseApprovedPlanInternal(ctx.db, { taskId: task.id });
      return { released: true };
    }),

  recordProviderDeliveryOutcome: protectedProcedure
    .input(
      z.strictObject({
        taskId: z.string(),
        provider: z.enum(["gitlab", "github"]),
        outcome: z.enum(["failure", "success"]),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      const [task] = await ctx.db.select().from(tasks).where(eq(tasks.id, input.taskId));
      if (!task) throw new TRPCError({ code: "NOT_FOUND" });
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, task.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      await ctx.db.transaction((tx) =>
        recordProviderHealth(
          tx,
          { accountId: project.accountId, destination: { provider: input.provider } },
          input.outcome,
        ),
      );
    }),
  ...handoffE2eProcedures,
  ...forgeE2eProcedures,
  ...remoteHookE2eProcedures,
  ...slackDmTimeE2eProcedures,
  ...emailE2eProcedures,
  ...slackFileE2eProcedures,
  ...slackDmEvidenceE2eProcedures,
  ...inboxFlowE2eProcedures,
  ...webhookReceiverE2eProcedures,
  runScheduleTick: protectedProcedure
    .input(
      z.strictObject({
        projectId: z.string().min(1),
        loopId: z.uuid(),
        now: z.iso.datetime().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      const [head] = await ctx.db
        .select()
        .from(projectLoops)
        .where(and(eq(projectLoops.id, input.loopId), eq(projectLoops.projectId, project.id)));
      if (!head) throw new TRPCError({ code: "NOT_FOUND", message: "Loop not found" });
      const [subscription] = await ctx.db
        .select()
        .from(projectSubscriptions)
        .where(eq(projectSubscriptions.loopId, head.id));
      if (subscription?.provider !== "schedule" || !subscription.nextFireAt)
        fixtureBadRequest("An enabled Schedule loop is required");
      const result = await tickSchedule(ctx.db, subscription.id, {
        now: input.now ? new Date(input.now) : subscription.nextFireAt,
      });
      if (!result || "refused" in result || !result.deliveryId)
        fixtureBadRequest("No due schedule delivery");
      await processIntegrationDelivery(ctx.db, result.deliveryId);
      const delivery = await waitForIntegrationDeliveryDecisionForE2e(ctx.db, result.deliveryId);
      const messages = new Map<string, string>();
      if (delivery.taskId) {
        const mailbox = await ctx.db
          .select({ deliveryId: taskInputMailbox.deliveryId, message: taskInputMailbox.payload })
          .from(taskInputMailbox)
          .where(eq(taskInputMailbox.taskId, delivery.taskId))
          .orderBy(asc(taskInputMailbox.sequence));
        const pending = await ctx.db
          .select({
            deliveryId: pendingAgentInputs.integrationDeliveryId,
            message: pendingAgentInputs.payload,
          })
          .from(pendingAgentInputs)
          .where(
            and(
              eq(pendingAgentInputs.taskId, delivery.taskId),
              isNotNull(pendingAgentInputs.integrationDeliveryId),
            ),
          )
          .orderBy(asc(pendingAgentInputs.createdAt), asc(pendingAgentInputs.id));
        // A drained mailbox entry and its admitted pending input are one logical delivery.
        for (const row of mailbox) messages.set(row.deliveryId, row.message);
        for (const row of pending)
          if (row.deliveryId !== null) messages.set(row.deliveryId, row.message);
      }
      return {
        decision: delivery.decision,
        taskId: delivery.taskId ?? null,
        messages: [...messages.values()],
      };
    }),
  registerFixtureTrigger: protectedProcedure
    .input(z.strictObject({ projectId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      registerLoopFixtureTrigger();
      return { ok: true };
    }),
  seedDmLoopEvent: protectedProcedure
    .input(
      z.strictObject({
        loopId: z.uuid(),
        eventType: z
          .enum(["slack.dm_message", "slack.message_deleted", "slack.state"])
          .default("slack.dm_message"),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      const [head] = await ctx.db
        .select()
        .from(projectLoops)
        .where(eq(projectLoops.id, input.loopId));
      if (!head) throw new TRPCError({ code: "NOT_FOUND" });
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, head.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      const [subscription] = await ctx.db
        .select()
        .from(projectSubscriptions)
        .where(eq(projectSubscriptions.loopId, head.id));
      if (
        subscription?.provider !== "slack" ||
        !subscription.eventTypes.includes("slack.dm_message")
      )
        fixtureBadRequest("A Slack DM loop is required");
      return ctx.db.transaction(async (tx) => {
        const occurrenceId = randomUUID();
        const identity = {
          accountId: project.accountId,
          provider: "slack",
          connectionKey: subscription.connectionKey,
          occurrenceId,
          payloadHash: "0".repeat(64),
        };
        const [receipt] = await tx.insert(integrationReceipts).values(identity).returning();
        const actor = {
          providerUserId: "U_PRIVATE_FIXTURE",
          uncUserId: ctx.session.user.id,
          isBot: false,
          machine: false,
        };
        const [inbox] = await tx
          .insert(integrationInbox)
          .values({
            ...identity,
            eventClass: input.eventType === "slack.state" ? "provider_state_fact" : "fresh",
            eventType: input.eventType,
            actor,
            envelope: {
              provider: "slack",
              type: input.eventType,
              actor,
              subject: {},
              text: "dm-content-sentinel",
              receivedAt: new Date().toISOString(),
            },
            payload: { text: "dm-content-sentinel" },
            accessTarget: { kind: subscription.authorityKind, frozen: null },
            receivedAt: new Date(),
          })
          .returning();
        if (!receipt || !inbox) throw new Error("DM event fixture insert failed");
        const [delivery] = await tx
          .insert(integrationInboxDeliveries)
          .values({
            accountId: project.accountId,
            inboxId: inbox.id,
            receiptId: receipt.id,
            selectedLoopId: head.id,
            selectedRevisionId: head.currentRevisionId,
            selectedSubscriptionId: subscription.id,
            status: "settled",
            decision: "ignored",
            reason: "condition_mismatch",
          })
          .returning();
        if (!delivery) throw new Error("Private delivery fixture insert failed");
        return { id: delivery.id };
      });
    }),
  seedForgeLoopPreviews: protectedProcedure
    .input(
      forgeAutomationChoicesSchema.extend({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      const [task] = await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, project.id)))
        .limit(1);
      if (!task) throw new TRPCError({ code: "NOT_FOUND" });
      const repoUrl = "https://github.com/acme/api";
      const remote = await attachFixtureRepository(ctx.db, project, ctx.session.user.id, {
        repoUrl,
        gitProvider: "github",
        forgeRepoId: "7",
        defaultBranch: "main",
      });
      const ref = { accountId: project.accountId, projectId: project.id, remoteId: remote.id };
      const { status } = await getRemoteForgeAutomationStatus(ctx.db, ref, ctx.session.user.id);
      if (!status.epoch || !status.authorityVersion) throw new Error("Missing Forge authority");
      await connectRemoteForgeAutomation(
        ctx.db,
        {
          ...ref,
          expectedEpoch: status.epoch,
          expectedAuthorityVersion: status.authorityVersion,
          runtimeId: input.runtimeId,
          implementWorkflowId: input.implementWorkflowId,
          converseWorkflowId: input.converseWorkflowId,
          runAsUserId: input.runAsUserId,
        },
        ctx.session.user.id,
      );
      await ctx.db
        .update(tasks)
        .set({ remoteId: remote.id, baseBranch: remote.defaultBranch })
        .where(eq(tasks.id, task.id));
      await ctx.db.transaction(async (tx) => {
        await tx.insert(gitPushRequests).values({
          id: ulid(),
          taskId: task.id,
          projectId: project.id,
          runtimeId: "fixture-runtime",
          coordinatorAgentId: 0,
          repoUrl,
          forgeRepoId: "7",
          gitProvider: "github",
          defaultBranch: "main",
          branch: "feature/test",
          origin: "manual",
          timeoutSeconds: 60,
          deadlineAt: new Date(Date.now() + 60000),
          state: "succeeded",
          completedAt: new Date(),
          headSha: "a".repeat(40),
        });
      });
      await insertArtifact(
        ctx.db,
        {
          id: ulid(),
          taskId: task.id,
          type: "branch-pushed",
          refData: {
            repository: { provider: "github", host: new URL(repoUrl).host, forgeRepoId: "7" },
            branch: "feature/test",
            sha: "a".repeat(40),
            headBranch: "feature/test",
            headSha: "a".repeat(40),
            ciRun: { jobs: { "123/ci": { id: 456, name: "CI", status: "success" } } },
          },
        },
        { repositoryHeadAdvance: false },
      );
      return { ok: true };
    }),
  seedLoop: protectedProcedure
    .input(z.strictObject({ projectId: z.string(), definition: createLoopInput }))
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      if (input.definition.projectId !== project.id) fixtureBadRequest("Loop project mismatch");
      return withRoutingMetadataRetry(() =>
        ctx.db.transaction(async (tx) => {
          await prepareLoopCreation(tx, input.definition);
          return seedProjectLoop(tx, input.definition, ctx.session.user.id);
        }),
      );
    }),
  seedDeliveryFailures: protectedProcedure
    .input(
      z.strictObject({
        taskId: z.string(),
        channelId: z.uuid().optional(),
        viewerEmail: z.email(),
        slack: z
          .strictObject({
            bindingId: z.string(),
            channel: z.string(),
            threadTs: z.string(),
            channelName: z.string().max(128).optional(),
          })
          .optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      const [task] = await ctx.db.select().from(tasks).where(eq(tasks.id, input.taskId));
      if (!task) throw new TRPCError({ code: "NOT_FOUND" });
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, task.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      return seedDeliveryFailures(ctx.db, {
        ...input,
        ownerUserId: ctx.session.user.id,
        accountId: project.accountId,
        projectId: project.id,
      });
    }),
  setOutboxOpState: protectedProcedure
    .input(
      z.strictObject({
        opId: z.uuid(),
        status: z.enum(["failed", "unconfirmed"]),
        lastErrorCode: z.string().max(128).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      const [op] = await ctx.db
        .select()
        .from(integrationOutbox)
        .where(eq(integrationOutbox.id, input.opId))
        .limit(1);
      if (!op?.projectId) throw new TRPCError({ code: "NOT_FOUND" });
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, op.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      await ctx.db.transaction((tx) =>
        setFixtureOutboxState(tx, op.id, input.status, input.lastErrorCode),
      );
      return { ok: true };
    }),
  listTaskChannels: protectedProcedure
    .input(z.strictObject({ taskId: z.string() }))
    .query(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      const [task] = await ctx.db
        .select({ projectId: tasks.projectId })
        .from(tasks)
        .where(eq(tasks.id, input.taskId))
        .limit(1);
      if (!task) throw new TRPCError({ code: "NOT_FOUND" });
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, task.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      return ctx.db
        .select({
          id: taskChannels.id,
          provider: taskChannels.provider,
          kind: taskChannels.kind,
          coordinates: taskChannels.coordinates,
        })
        .from(taskChannels)
        .where(eq(taskChannels.taskId, input.taskId));
    }),
  seedOutboxOp: protectedProcedure
    .input(
      z.strictObject({
        taskId: z.string(),
        channelId: z.uuid(),
        status: z.enum(["failed", "unconfirmed"]),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      const [task] = await ctx.db
        .select({ projectId: tasks.projectId })
        .from(tasks)
        .where(eq(tasks.id, input.taskId))
        .limit(1);
      if (!task) throw new TRPCError({ code: "NOT_FOUND" });
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, task.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      const [channel] = await ctx.db
        .select({ id: taskChannels.id })
        .from(taskChannels)
        .where(and(eq(taskChannels.id, input.channelId), eq(taskChannels.taskId, input.taskId)))
        .limit(1);
      if (!channel) throw new TRPCError({ code: "NOT_FOUND" });
      return ctx.db.transaction(async (tx) => {
        const op = await enqueueOutboxOp(tx, {
          subject: { taskId: input.taskId, channelId: channel.id },
          op: "post",
          payload: { op: "post", text: "E2E delivery fixture" },
          actor: { kind: "system" },
          idempotencyKey: `e2e:loop-delivery:${input.taskId}:${channel.id}`,
        });
        await setFixtureOutboxState(tx, op.id, input.status);
        return { id: op.id };
      });
    }),
  setWebhookTransportFake: protectedProcedure
    .input(z.strictObject({ projectId: z.string(), enabled: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      setWebhookTransportFakeForE2e(input.enabled);
      return { ok: true };
    }),
  /** Bind a task in setup to one runtime, as a goal does for its children. */
  pinTaskRuntime: protectedProcedure
    .input(
      z.strictObject({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        runtimeId: z.string().min(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled())
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .update(tasks)
        .set({ runtimeId: input.runtimeId })
        .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
        .returning({ id: tasks.id });
      if (!task) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      return { ok: true };
    }),
  setAgentPreviewState: protectedProcedure
    .input(z.object({ projectId: z.string(), taskId: z.string(), runtimeId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled())
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
        .limit(1);
      if (!task) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      const updated = await ctx.db
        .update(agents)
        .set({
          devServerId: "e2e-preview",
          devServerUrl: "http://localhost:4321",
          playwrightSessions: [{ name: "e2e", browser: "chromium", startedAt: Date.now() }],
          // Preview controls show only for a live process on a connected runtime.
          runtimeId: input.runtimeId,
          pid: 4242,
          ...clearResourceUsageOnProcessChange({ pid: 4242 }),
        })
        .where(eq(agents.taskId, task.id))
        .returning({ id: agents.id });
      return { agentIds: updated.map((agent) => agent.id) };
    }),

  slackCompletion: protectedProcedure
    .input(
      z.object({
        accountIntegrationId: z.string(),
        requestId: z.uuid(),
        operation: z.enum(["arm", "inspect", "release", "delete"]),
        held: z.boolean().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      const accountId = requireActiveOrganizationId(ctx.session);
      const installation = await loadSlackAccountIntegration(ctx.db, input.accountIntegrationId);
      if (!installation || installation.accountId !== accountId)
        throw new TRPCError({ code: "NOT_FOUND" });
      const result = await controlSlackCompletion({
        ...input,
        integrationId: input.accountIntegrationId,
        userId: ctx.session.user.id,
      });
      if (input.operation === "release") await flushBackgroundWork();
      return result;
    }),
  browserCheckpoint: protectedProcedure.mutation(async ({ ctx }) => {
    assertBehavioralE2eGate();
    const accountId = requireActiveOrganizationId(ctx.session);
    await flushBackgroundWork();
    const id = crypto.randomUUID();
    const sockets =
      checkpointUserSocketsForE2e(accountId, ctx.session.user.id, id) +
      checkpointTaskSocketsForE2e(accountId, ctx.session.user.id, id);
    return { id, sockets };
  }),
  seedLoopbackMcpIntegration: protectedProcedure
    .input(loopbackMcpIntegrationFixtureSchema)
    .mutation(async ({ ctx, input }) => {
      assertNestedRuntimeE2eGate();
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      if (project.accountId !== input.accountId)
        throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
      const { integrationId } = await seedLoopbackMcpIntegrationFixture(
        ctx.db,
        input,
        ctx.session.user.id,
      );
      await directoryRouter.createCaller(ctx).setIntegrationAccess({
        accountIntegrationId: integrationId,
        mode: "selected_projects",
        projects: [{ projectId: input.projectId, runtimeId: null, workflowId: null }],
        accessRevision: 0,
      });
      return { integrationId };
    }),
  /** Start effects and stored spawn failures of one task, for spawn-retry assertions. */
  runtimeStartEffects: protectedProcedure
    .input(z.strictObject({ projectId: z.string().min(1), taskId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      assertNestedRuntimeE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
        .limit(1);
      if (!task) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      const effects = await ctx.db
        .select({
          id: taskEffects.id,
          effectKind: taskEffects.effectKind,
          agentId: taskEffects.agentId,
          state: taskEffects.state,
          availableAt: taskEffects.availableAt,
          payload: taskEffects.payload,
          lastError: taskEffects.lastError,
        })
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, task.id),
            inArray(taskEffects.effectKind, ["runtime_spawn", "runtime_wake"]),
          ),
        )
        .orderBy(asc(taskEffects.id));
      const failures = await ctx.db
        .select({ agentId: events.agentId, payload: events.payload, createdAt: events.createdAt })
        .from(events)
        .where(and(eq(events.taskId, task.id), eq(events.eventType, "SpawnFailed")))
        .orderBy(asc(events.id));
      return {
        effects: effects.map((effect) => {
          const retries =
            typeof effect.payload === "object" &&
            effect.payload !== null &&
            "transientRetries" in effect.payload
              ? effect.payload.transientRetries
              : undefined;
          return {
            id: effect.id,
            effectKind: effect.effectKind,
            agentId: effect.agentId,
            state: effect.state,
            availableAt: effect.availableAt.toISOString(),
            transientRetries: typeof retries === "number" ? retries : null,
            lastError: effect.lastError,
          };
        }),
        spawnFailures: failures.flatMap((row) =>
          row.payload.type === "SpawnFailed"
            ? [
                {
                  agentId: row.agentId,
                  error: row.payload.error,
                  errorClass: row.payload.errorClass ?? null,
                  retryAt: row.payload.retryAt ?? null,
                  createdAt: row.createdAt.toISOString(),
                },
              ]
            : [],
        ),
      };
    }),
  inspectMcpOAuthState: protectedProcedure
    .input(z.strictObject({ accountId: z.string().min(1), integrationId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      assertNestedRuntimeE2eGate();
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      return inspectMcpOAuthFixtureState(ctx.db, input);
    }),
  inspectAppSecrets: protectedProcedure
    .input(
      z.strictObject({ accountId: z.string().min(1), projectId: z.string().min(1).optional() }),
    )
    .query(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled())
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      await assertMemberOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      if (input.projectId) {
        const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
        if (project.accountId !== input.accountId)
          throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
      }
      const slack = await inspectSlackAppSecretStorage(ctx.db, input.accountId);
      const projectRows = await ctx.db
        .select({
          id: projectGitRemotes.projectId,
          remoteId: projectGitRemotes.id,
          webhookSecret: projectGitRemotes.webhookSecret,
          webhookCutoverIntegrationId: projectGitRemotes.webhookCutoverIntegrationId,
        })
        .from(projectGitRemotes)
        .where(
          and(
            eq(projectGitRemotes.accountId, input.accountId),
            input.projectId ? eq(projectGitRemotes.projectId, input.projectId) : undefined,
          ),
        )
        .orderBy(asc(projectGitRemotes.projectId), asc(projectGitRemotes.id));
      const pushSubscriptions = await ctx.db
        .select({
          id: userPushSubscriptions.id,
          endpoint: userPushSubscriptions.endpoint,
          p256dh: userPushSubscriptions.p256dh,
          auth: userPushSubscriptions.auth,
        })
        .from(userPushSubscriptions)
        .where(eq(userPushSubscriptions.userId, ctx.session.user.id))
        .orderBy(asc(userPushSubscriptions.id));
      return { slack, projects: projectRows, pushSubscriptions };
    }),
  inspectSecrets: protectedProcedure
    .input(z.object({ accountId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled())
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      await assertMemberOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      const rows = await ctx.db
        .select({
          scope: secrets.scope,
          scopeId: secrets.scopeId,
          name: secrets.name,
          kid: secrets.kid,
          bindPurpose: secrets.bindPurpose,
          bindTarget: secrets.bindTarget,
          bindLabel: secrets.bindLabel,
          ciphertext: secrets.ciphertext,
          last4: secrets.last4,
        })
        .from(secrets)
        .where(eq(secrets.accountId, input.accountId))
        .orderBy(asc(secrets.scope), asc(secrets.scopeId), asc(secrets.name));
      return { secrets: rows };
    }),
  dropChatCoordinatorInput: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        eventId: z.string().min(1),
        cause: chatDeliveryFailureCauseWireSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertTaskInProject(ctx.db, input.projectId, input.taskId);
      const removed = await ctx.db.transaction(async (tx) => {
        // Dispatch admission holds the agent before the pending row; the event this
        // removal inserts key-share locks that agent. The task prefix serializes both.
        await lockLifecycleTaskPrefix(tx, input.taskId);
        return terminallyRemovePendingInputsMatching(tx, {
          where: and(
            eq(pendingAgentInputs.taskId, input.taskId),
            eq(pendingAgentInputs.triggeringEventId, input.eventId),
            sql`(${pendingAgentInputs.chatOrigin} IS NULL OR ${pendingAgentInputs.chatOrigin}->'recipient' = 'null'::jsonb)`,
          ),
          reason:
            input.cause === "ttl"
              ? "ttl"
              : input.cause === "deliberate_stop"
                ? "deliberate_stop"
                : "dropped",
          cause: input.cause,
        });
      });
      return { removed: removed.length };
    }),
  dropChatRecipientInput: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        eventId: z.string().min(1),
        agentId: z.number().int().positive(),
        cause: chatDeliveryFailureCauseWireSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertTaskInProject(ctx.db, input.projectId, input.taskId);
      const removed = await ctx.db.transaction(async (tx) => {
        // Dispatch admission holds the agent before the pending row; the event this
        // removal inserts key-share locks that agent. The task prefix serializes both.
        await lockLifecycleTaskPrefix(tx, input.taskId);
        return terminallyRemovePendingInputsMatching(tx, {
          where: and(
            eq(pendingAgentInputs.taskId, input.taskId),
            eq(pendingAgentInputs.targetAgentId, input.agentId),
            sql`${pendingAgentInputs.chatOrigin}->>'userChatEventId' = ${input.eventId}`,
          ),
          reason:
            input.cause === "ttl"
              ? "ttl"
              : input.cause === "deliberate_stop"
                ? "deliberate_stop"
                : "dropped",
          cause: input.cause,
        });
      });
      return { removed: removed.length };
    }),
  holdChatMentionRouting: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), taskId: z.string().min(1), held: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertTaskInProject(ctx.db, input.projectId, input.taskId);
      holdChatMentionRouting(input.taskId, input.held);
      if (!input.held) await runEffectSweep(ctx.db, { limit: 100, kinds: ["chat_mention_route"] });
      return { held: input.held };
    }),

  seedStyledWireframe: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          agentId: z.number().int().positive(),
          document: wireframeDocumentSchema,
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertTaskInProject(ctx.db, input.projectId, input.taskId);
      const [agent] = await ctx.db
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.id, input.agentId), eq(agents.taskId, input.taskId)))
        .limit(1);
      if (!agent) throw new TRPCError({ code: "NOT_FOUND", message: "Agent not found" });
      const commandId = crypto.randomUUID();
      return createWireframe({
        db: ctx.db,
        actor: {
          kind: "agent",
          projectId: input.projectId,
          taskId: input.taskId,
          agentId: agent.id,
        },
        document: input.document,
        command: {
          id: commandId,
          requestHash: crypto
            .createHash("sha256")
            .update(JSON.stringify({ commandId, document: input.document }))
            .digest("hex"),
        },
        rationale: "Seed styled wireframe parity fixture",
      });
    }),

  registerWireframeCapture: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          ref: exactWireframeRefSchema,
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const revision = await getWireframeRevision(ctx.db, input);
      const token = crypto.randomBytes(32).toString("base64url");
      registerWireframeCaptureRender(token, {
        document: revision.document,
        expiresAt: Date.now() + 60_000,
      });
      return { path: `/internal/wireframe-capture/${token}` };
    }),

  admitTriggerHeadScenario: protectedProcedure
    .input(
      z.strictObject({
        projectId: z.string().min(1),
        workflowId: z.string().min(1),
        runtimeId: z.string().min(1),
        target: taskCodeTargetSchema,
        title: z.string().min(1).max(500),
        brief: z.string().max(65536).default(""),
        content: z.string().max(65536).default(""),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      registerTriggerHeadE2eProvider();
      const loopDefinition = createLoopInput.parse({
        projectId: project.id,
        action: "create",
        name: `E2E trigger head ${randomUUID()}`,
        workflowId: input.workflowId,
        runtimeId: input.runtimeId,
        runAsUserId: ctx.session.user.id,
        trigger: {
          provider: TRIGGER_HEAD_E2E_PROVIDER,
          eventTypes: ["head"],
          filter: {},
          conditions: [],
          authorityConfig: {
            accountId: project.accountId,
            projectId: project.id,
            userId: ctx.session.user.id,
          },
        },
        config: {
          title: "{payload.title}",
          brief: "{payload.brief}",
          content: "{payload.content}",
          product: "code",
          workOn: "trigger_pr_head",
          requirePlanApproval: false,
          validationEffort: "off",
        },
      });
      const definition = await withRoutingMetadataRetry(() =>
        ctx.db.transaction(async (tx) => {
          await prepareLoopCreation(tx, loopDefinition);
          return createLoop(tx, loopDefinition, ctx.session.user.id);
        }),
      );
      const receivedAt = new Date();
      const payload = {
        target: input.target,
        title: input.title,
        brief: input.brief,
        content: input.content,
      };
      const admitted = await ctx.db.transaction(async (tx) => {
        await prepareInboxAdmissionAccount(tx, project.accountId);
        return admitInboxOccurrence(tx, {
          accountId: project.accountId,
          provider: TRIGGER_HEAD_E2E_PROVIDER,
          connectionKey: `e2e:${definition.subscriptionId}`,
          occurrenceId: randomUUID(),
          payloadHash: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
          eventClass: "fresh",
          receivedAt,
          routingKeys: [],
          targetSubscriptionId: definition.subscriptionId,
          payload,
          envelope: {
            provider: TRIGGER_HEAD_E2E_PROVIDER,
            type: "head",
            receivedAt: receivedAt.toISOString(),
            actor: {
              providerUserId: ctx.session.user.id,
              uncUserId: ctx.session.user.id,
              isBot: false,
              machine: false,
            },
            text: input.brief,
            subject: {},
          },
        });
      });
      if (!admitted.deliveryId) throw new Error("Trigger-head fixture admission has no delivery");
      await processIntegrationDelivery(ctx.db, admitted.deliveryId);
      const delivery = await waitForIntegrationDeliveryDecisionForE2e(ctx.db, admitted.deliveryId);
      if (delivery.decision !== "created" || !delivery.taskId)
        throw new Error(
          `Trigger-head fixture did not materialize: ${delivery.reason ?? delivery.decision}`,
        );
      return {
        taskId: delivery.taskId,
        deliveryId: admitted.deliveryId,
        loopId: definition.id,
        subscriptionId: definition.subscriptionId,
      };
    }),

  /**
   * Raw agent rows (process id, session id, worktree path, execution
   * generation) for specs asserting runtime state the task page never renders.
   */
  agentRows: protectedProcedure
    .input(z.strictObject({ projectId: z.string().min(1), taskId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
        .limit(1);
      if (!task) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      const agents = await resolveAgents(ctx.db, task.id);
      const agentIds = agents.map((agent) => agent.id);
      const pendingInputs = agentIds.length
        ? await ctx.db
            .select({
              id: pendingAgentInputs.id,
              targetAgentId: pendingAgentInputs.targetAgentId,
              kind: pendingAgentInputs.kind,
              refId: pendingAgentInputs.refId,
              claimed: isNotNull(pendingAgentInputs.dispatchClaimedAt),
            })
            .from(pendingAgentInputs)
            .where(inArray(pendingAgentInputs.targetAgentId, agentIds))
            .orderBy(asc(pendingAgentInputs.createdAt), asc(pendingAgentInputs.id))
        : [];
      // Delivered system inputs leave no pending row; their transcript events stay.
      const systemInputKinds = (
        await ctx.db
          .select({ kind: sql<string>`${events.payload}->>'kind'` })
          .from(events)
          .where(and(eq(events.taskId, task.id), eq(events.eventType, "SystemInput")))
          .orderBy(asc(events.id))
      ).map((row) => row.kind);
      return { agents, pendingInputs, systemInputKinds };
    }),

  taskLifecycleEvents: protectedProcedure
    .input(
      z.strictObject({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        eventType: z.enum(["TaskBecameDormant", "TaskCompleted"]),
      }),
    )
    .query(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertTaskInProject(ctx.db, input.projectId, input.taskId);
      return ctx.db
        .select({ id: events.id })
        .from(events)
        .where(
          and(
            eq(events.lifecycleSubjectKind, "task"),
            eq(events.lifecycleTaskId, input.taskId),
            eq(events.eventType, input.eventType),
          ),
        )
        .orderBy(asc(events.id));
    }),

  taskDormancyPolicy: protectedProcedure
    .input(z.strictObject({ projectId: z.string().min(1), taskId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select({ executionPolicy: tasks.executionPolicy })
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
        .limit(1);
      if (!task) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      const { dormancy, retention } = task.executionPolicy;
      return { dormancy, retention };
    }),

  /** Replay a stale todo reminder against the real drain of a parked coordinator. */
  stagePendingSystemInput: protectedProcedure
    .input(
      z.strictObject({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        kind: z.literal("incomplete_todos_nudge"),
        text: z.string().min(1).max(256),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [coordinator] = await ctx.db
        .select({ id: agents.id })
        .from(agents)
        .innerJoin(tasks, eq(tasks.id, agents.taskId))
        .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
        .where(
          and(
            eq(tasks.id, input.taskId),
            eq(tasks.projectId, input.projectId),
            eq(taskStates.phase, "assess"),
            eq(taskStates.assessMode, "dormant"),
            eq(agents.wireName, "coordinator"),
            isNull(agents.pid),
          ),
        )
        .limit(1);
      if (!coordinator) fixtureBadRequest("Task needs a parked coordinator");
      const { row, event } = await ctx.db.transaction((tx) =>
        insertPendingAgentInput(
          tx,
          {
            id: ulid(),
            taskId: input.taskId,
            targetAgentId: coordinator.id,
            kind: input.kind,
            payload: input.text,
            dispatchGuard: { kind: "nudge", nudgeKind: input.kind },
          },
          { emit: { kind: input.kind } },
        ),
      );
      if (!row || !event) throw new Error("Pending system input was not staged");
      await publishInsertedTaskEvent(ctx.db, event);
      await dispatchPendingInputsForAgent(ctx.db, coordinator.id);
      return {
        id: row.id,
        kind: row.kind,
        targetAgentId: row.targetAgentId,
        claimed: row.dispatchClaimedAt !== null,
      };
    }),

  setValidationPushWindow: protectedProcedure
    .input(
      z.strictObject({
        projectId: z.string(),
        taskId: z.string(),
        pushId: z.string(),
        expired: z.boolean(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      const { rows } = await ctx.db.execute<{ deadline: string; round: string }>(sql`
        update git_push_requests g set deadline_claim_token='e2e:'||v.id,deadline_claim_until=clock_timestamp()+interval '1 day',
        deadline_at=v.opened_at + ${input.expired ? -1 : 1000} * interval '1 millisecond'
        from validation_rounds v,task_effects e where v.task_id=${input.taskId} and v.status='running'
        and e.id=g.owner_effect_id and v.attempt_id=e.target and e.effect_kind='result_publish'
        and g.task_id=v.task_id and g.project_id=${project.id} and g.id=${input.pushId} and g.state='dispatching'
        returning g.deadline_at::text deadline,v.id as round`);
      if (!rows[0]) throw Error("Held reservation missing");
      return { roundId: rows[0].round, oldDeadline: new Date(rows[0].deadline).getTime() };
    }),
  runPublicationPushDeadline: protectedProcedure
    .input(
      z.strictObject({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        pushId: z.string().min(1),
        probeAt: z.number().optional(),
        heldRefund: z.object({ roundId: z.string(), oldDeadline: z.number() }).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      const push = gitPushRequests;
      const scope = and(
        eq(push.id, input.pushId),
        eq(push.taskId, input.taskId),
        eq(push.projectId, project.id),
        eq(push.origin, "publication"),
      );
      const [row] = await ctx.db.select().from(push).where(scope);
      if (!row) throw new TRPCError({ code: "NOT_FOUND" });
      // Advance the clock only for this reservation, never for other tests' live pushes.
      if (input.heldRefund) {
        // Replay the claim reserved by setValidationPushWindow, even if the
        // socket fence has already invalidated it. The refund is still blocked.
        const { roundId, oldDeadline } = input.heldRefund;
        const now = new Date(oldDeadline + 1);
        await runClaimedGitPushDeadline(ctx.db, {
          row: { ...row, deadlineClaimToken: "e2e:" + roundId, deadlineAt: new Date(oldDeadline) },
          now,
        });
        const [after] = await ctx.db.select().from(push).where(scope);
        return {
          id: input.pushId,
          rearmed:
            after?.state === "dispatching" &&
            after.sendAttempts === 1 &&
            after.failureCause === null &&
            after.deadlineAt > now &&
            after.deadlineClaimToken === null,
        };
      }
      const now = new Date(input.probeAt ?? row.deadlineAt.getTime() + 1);
      // Reserve the simulated sweep against background workers until release.
      const [claim] = row.deadlineClaimToken?.startsWith("e2e:")
        ? [{ row, now }]
        : await claimGitPushDeadlines(ctx.db, { limit: 1, now, pushId: input.pushId });
      if (input.probeAt !== undefined) {
        if (claim || row.sendAttempts !== 0 || row.state !== "dispatching" || row.deadlineAt <= now)
          throw Error("Reservation did not survive release");
        return { id: input.pushId, rearmed: true };
      }
      if (!claim)
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Deadline not claimed" });
      await runClaimedGitPushDeadline(ctx.db, claim);
      const [after] = await ctx.db
        .select({ deadline: push.deadlineAt, claimed: push.deadlineClaimToken })
        .from(push)
        .where(scope);
      return {
        id: claim.row.id,
        rearmed: !!after && after.deadline > now && after.claimed === null,
      };
    }),

  inspectCodeTargetPushState: protectedProcedure
    .input(z.strictObject({ projectId: z.string().min(1), taskId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      const [task] = await ctx.db
        .select({
          lease: tasks.codeTargetRemoteHeadSha,
          epoch: tasks.codeTargetEpoch,
          pushRefusedAt: tasks.codeTargetPushRefusedAt,
        })
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
        .limit(1);
      if (!task) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      const pushes = await ctx.db
        .select({
          state: gitPushRequests.state,
          errorClass: gitPushRequests.errorClass,
          expectedRemoteHeadSha: gitPushRequests.expectedRemoteHeadSha,
          attemptedHeadSha: gitPushRequests.attemptedHeadSha,
        })
        .from(gitPushRequests)
        .where(eq(gitPushRequests.taskId, input.taskId))
        .orderBy(asc(gitPushRequests.createdAt), asc(gitPushRequests.id));
      return { task, pushes };
    }),

  seedBehavioralScenario: protectedProcedure
    .input(behavioralScenarioSchema)
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await assertMemberOfAccount(ctx.db, ctx.session.user.id, input.accountId);

      const roleNames = input.roles.map((role) => role.name);
      if (roleNames.includes("Manager")) {
        fixtureBadRequest('A role named "Manager" conflicts with the project\'s Manager role');
      }
      if (new Set(roleNames).size !== roleNames.length) {
        fixtureBadRequest("Role names must be unique");
      }
      const workflowSpecs = [input.workflow, ...(input.extraWorkflows ?? [])];
      if (new Set(workflowSpecs.map((wf) => wf.name)).size !== workflowSpecs.length) {
        fixtureBadRequest("Workflow names must be unique");
      }
      for (const spec of workflowSpecs) {
        if (!roleNames.includes(spec.coordinatorRole)) {
          fixtureBadRequest(`Unknown coordinator role: ${spec.coordinatorRole}`);
        }
        if (spec.roleNames.includes(spec.coordinatorRole)) {
          fixtureBadRequest("Workflow roleNames must exclude coordinatorRole");
        }
        if (new Set(spec.roleNames).size !== spec.roleNames.length) {
          fixtureBadRequest("Workflow roleNames must not contain duplicates");
        }
        for (const name of spec.roleNames) {
          if (!roleNames.includes(name)) fixtureBadRequest(`Unknown workflow role: ${name}`);
        }
      }
      for (const task of input.tasks) {
        if (task.workflow !== undefined && !workflowSpecs.some((wf) => wf.name === task.workflow)) {
          fixtureBadRequest(`Unknown task workflow: ${task.workflow}`);
        }
      }

      const declaredMemoryKinds = new Set([
        UNC_KIND_NAME,
        ...(input.memoryKinds ?? []).map((kind) => kind.name),
      ]);
      const declaredDocumentKinds = new Set([
        ...RESERVED_DOCUMENT_KIND_NAMES,
        ...(input.documentKinds ?? []).map((kind) => kind.name),
      ]);
      for (const memory of input.memories ?? []) {
        if (!declaredMemoryKinds.has(memory.kind)) {
          fixtureBadRequest(`Memory kind \"${memory.kind}\" is not declared`);
        }
      }
      for (const document of input.documents ?? []) {
        if (!declaredDocumentKinds.has(document.kind)) {
          fixtureBadRequest(`Document kind \"${document.kind}\" is not declared`);
        }
      }
      for (const task of input.tasks) {
        if (task.deliverable === "code" && !input.repo) {
          fixtureBadRequest("Code tasks require a project with a repository");
        }
      }

      // A scenario declares every kind and task it uses, so the project starts
      // without its type's default kinds or the onboarding Manager tasks.
      const project = await seedRepositoryProject(ctx.db, ctx.session.user.id, {
        accountId: input.accountId,
        slug: input.slug,
        defaultKinds: false,
        onboardingManagerTasks: false,
        repo: input.repo,
      });
      if (!project.managerRoleId) throw new Error("Behavioral scenario Manager role missing");

      const memoryCaller = memoryRouter.createCaller(ctx);
      const documentCaller = documentRouter.createCaller(ctx);
      for (const kind of input.memoryKinds ?? []) {
        await memoryCaller.createKind({ projectId: project.id, ...kind });
      }
      // Project creation already seeded the reserved kinds; `createKind` refuses them.
      for (const kind of input.documentKinds ?? []) {
        if (RESERVED_DOCUMENT_KIND_NAMES.has(kind.name)) continue;
        await documentCaller.createKind({ projectId: project.id, ...kind });
      }

      const roleCaller = roleRouter.createCaller(ctx);
      const roleIds: Record<string, string> = {};
      for (const role of input.roles) {
        const created = await roleCaller.create({
          projectId: project.id,
          name: role.name,
          description: role.description,
          systemPrompt: role.systemPrompt,
          agent: { type: role.adapter, model: role.model },
          isValidator: role.isValidator,
        });
        if (!created) {
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Role creation failed" });
        }
        roleIds[role.name] = created.id;
      }

      const workflowIds: Record<string, string> = {};
      const goalWorkflows = new Set<string>();
      for (const spec of workflowSpecs) {
        const coordinatorRoleId = roleIds[spec.coordinatorRole];
        if (!coordinatorRoleId) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Coordinator role creation failed",
          });
        }
        const participantRoleIds = spec.roleNames.map((name) => {
          const id = roleIds[name];
          if (!id) throw new Error(`role id missing after creation: ${name}`);
          return id;
        });
        const isGoalWorkflow = "isGoalWorkflow" in spec && spec.isGoalWorkflow === true;
        const created = await workflowRouter.createCaller(ctx).create({
          projectId: project.id,
          name: spec.name,
          coordinatorRoleId,
          roleIds: participantRoleIds,
          isGoalWorkflow,
          isCollabWorkflow: spec.isCollabWorkflow,
        });
        if (!created) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Workflow creation failed",
          });
        }
        workflowIds[spec.name] = created.id;
        if (isGoalWorkflow) goalWorkflows.add(spec.name);
      }
      const workflowId = workflowIds[input.workflow.name];
      if (!workflowId) throw new Error("primary workflow id missing after creation");

      const memoryKindRows = await ctx.db
        .select({ id: memoryKinds.id, name: memoryKinds.name })
        .from(memoryKinds)
        .where(eq(memoryKinds.projectId, project.id));
      const documentKindRows = await ctx.db
        .select({ id: documentKinds.id, name: documentKinds.name })
        .from(documentKinds)
        .where(eq(documentKinds.projectId, project.id));
      const memoryKindIds = Object.fromEntries(memoryKindRows.map((kind) => [kind.name, kind.id]));
      const documentKindIds = Object.fromEntries(
        documentKindRows.map((kind) => [kind.name, kind.id]),
      );

      const documentIds: string[] = [];
      for (const document of input.documents ?? []) {
        const created = await documentCaller.create({
          projectId: project.id,
          placement: "library",
          title: document.title,
          kind: document.kind,
          body: document.body,
          rationale: "Seed behavioral scenario",
        });
        documentIds.push(created.id);
      }

      const memoryIds: string[] = [];
      for (const memory of input.memories ?? []) {
        const kindId = memoryKindIds[memory.kind];
        if (!kindId) throw new Error(`memory kind id missing after creation: ${memory.kind}`);
        const created = await memoryCaller.create({
          projectId: project.id,
          description: memory.description,
          kindId,
          content: memory.content,
          readOnly: memory.readOnly,
          visibility: memory.visibility,
        });
        memoryIds.push(created.id);
      }

      const taskCaller = taskRouter.createCaller(ctx);
      const seededTasks: {
        id: string;
        slug: string;
        number: number;
        deliverable: (typeof taskDeliverableEnum)[number];
        validationEffort: (typeof validationEffortEnum.enumValues)[number];
      }[] = [];
      const goalTaskIds = new Set<string>();
      for (const task of input.tasks) {
        const workflowName = task.workflow ?? input.workflow.name;
        const taskWorkflowId = workflowIds[workflowName];
        if (!taskWorkflowId) throw new Error(`workflow id missing: ${workflowName}`);
        const created =
          goalWorkflows.has(workflowName) || task.quick
            ? await taskCaller.createQuick({
                projectId: project.id,
                workflowId: taskWorkflowId,
                brief: task.content,
                deliverable: task.deliverable,
                requirePlanApproval: task.requirePlanApproval,
                kind: goalWorkflows.has(workflowName) ? "goal" : "regular",
                baseBranch: task.baseBranch,
              })
            : await taskCaller.create({
                projectId: project.id,
                workflowId: taskWorkflowId,
                slug: task.slug,
                title: task.title,
                content: task.content,
                deliverable: task.deliverable,
                requirePlanApproval: task.requirePlanApproval,
              });
        if (goalWorkflows.has(workflowName)) goalTaskIds.add(created.id);
        seededTasks.push({
          id: created.id,
          slug: created.slug,
          number: created.number,
          deliverable: task.deliverable,
          validationEffort: task.validationEffort ?? "off",
        });
      }
      for (const task of seededTasks) {
        if (goalTaskIds.has(task.id)) continue;
        await taskCaller.setValidationEffort({
          projectId: project.id,
          taskId: task.id,
          effort: task.validationEffort,
        });
      }

      return {
        projectId: project.id,
        managerRoleId: project.managerRoleId,
        roleIds,
        workflowId,
        workflowIds,
        memoryKindIds,
        documentKindIds,
        documentIds,
        memoryIds,
        tasks: seededTasks.map((task) => ({
          id: task.id,
          slug: task.slug,
          number: task.number,
        })),
      };
    }),

  dispatchTaskEffects: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          kinds: z
            .array(
              z.enum([
                "result_publish",
                "agent_spawn_request",
                "automatic_validation_kick",
                "runtime_spawn",
                "runtime_stop",
                "runtime_wake",
                "db_repair",
                "task_data_purge",
                "result_member_merge",
                "provider_merge_reconcile",
                "goal_reached_publish",
                "goal_cascade",
                "goal_child_replacement_retire",
                "commit_artifact_reconcile",
                "webhook_ci_completion",
                "result_document_apply",
                "memory_stage_publish_direct",
                "memory_stage_discard",
                "memory_repair_coordinator",
                "memory_conflict_materialize",
              ]),
            )
            .min(1)
            .max(12),
          limit: z.number().int().positive().max(128).optional(),
          observe: z.boolean().optional(),
          timeoutMs: z.number().int().positive().max(300_000).optional(),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
        .limit(1);
      if (!task) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });

      return dispatchTaskEffectsAndWait(ctx.db, {
        taskId: task.id,
        kinds: input.kinds,
        limit: input.limit ?? 8,
        observe: input.observe,
        timeoutMs: input.timeoutMs,
      });
    }),

  settleTaskAgentDataRemovals: protectedProcedure
    .input(
      z.strictObject({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        observe: z.boolean().optional(),
        timeoutMs: z.number().int().positive().max(300_000).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertTaskInProject(ctx.db, input.projectId, input.taskId);
      return settleTaskAgentDataRemovalsAndWait(ctx.db, input);
    }),

  /** Run a task-scoped pass at genuine runtime idle and report its recorded reminder evidence. */
  runIdleTaskQuiescence: protectedProcedure
    .input(z.strictObject({ projectId: z.string().min(1), taskId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertTaskInProject(ctx.db, input.projectId, input.taskId);
      const [coordinator] = await ctx.db
        .select({ id: agents.id, state: agents.state })
        .from(agents)
        .where(and(eq(agents.taskId, input.taskId), eq(agents.wireName, "coordinator")))
        .limit(1);
      if (coordinator?.state !== "idle") return { ran: false as const };
      const runtime = await latestRuntimeIdleSince(ctx.db, coordinator.id);
      if (!runtime.idle || runtime.since === null) return { ran: false as const };
      await handleTaskQuiescence(ctx.db, input.taskId, { propagateErrors: true });
      const kind = sql<string>`${events.payload}->>'kind'`;
      const reminders = await ctx.db
        .select({ kind, dedupeKey: events.dedupeKey })
        .from(events)
        .where(
          and(
            eq(events.taskId, input.taskId),
            eq(events.agentId, coordinator.id),
            eq(events.eventType, "SystemInput"),
            inArray(kind, [
              "unsubmitted_result_nudge",
              "result_validation_findings_nudge",
              "worker_work_unintegrated_nudge",
            ]),
          ),
        );
      return { ran: true as const, reminders };
    }),

  ageGoalIdleNudge: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          seconds: z.number().int().positive().max(86_400),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [goal] = await ctx.db
        .select({ id: tasks.id })
        .from(tasks)
        .where(
          and(
            eq(tasks.id, input.taskId),
            eq(tasks.projectId, input.projectId),
            eq(tasks.kind, "goal"),
          ),
        )
        .limit(1);
      if (!goal) throw new TRPCError({ code: "NOT_FOUND", message: "Goal not found" });
      // Elapsed throttle time is only observable through a later quiescence
      // pass; arm one with the aging so the scenario does not depend on an
      // unrelated trigger landing after this write.
      return ctx.db.transaction(async (tx) => {
        const aged = await tx
          .update(events)
          .set({
            createdAt: sql`${events.createdAt} - (${input.seconds} * interval '1 second')`,
          })
          .where(
            and(
              eq(events.taskId, goal.id),
              eq(events.eventType, "SystemInput"),
              sql`${events.payload}->>'kind' = 'goal_idle_nudge'`,
            ),
          )
          .returning({ id: events.id, createdAt: events.createdAt });
        await armTaskQuiescence(tx, goal.id);
        return aged;
      });
    }),

  setRuntimeMaxAgents: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          runtimeId: z.string().min(1),
          maxAgents: z.number().int().min(1).max(MAX_RUNTIME_AGENTS).nullable(),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const catalogs = await listAccountRuntimeCatalogs(ctx.db, project.accountId, input.runtimeId);
      if (catalogs.length === 0) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Runtime not found for this account" });
      }
      const [runtime] = await ctx.db
        .select()
        .from(runtimes)
        .where(eq(runtimes.id, input.runtimeId))
        .limit(1);
      if (!runtime) throw new TRPCError({ code: "NOT_FOUND", message: "Runtime not found" });
      await setRuntimeMaxAgents(ctx.db, runtime.id, input.maxAgents);
      return { maxAgents: input.maxAgents };
    }),

  ageAndNudgeLongIdleWorker: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          agentId: z.number().int().positive(),
          ms: z.number().int().positive().max(86_400_000),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const idleSince = await ctx.db.transaction(async (tx) => {
        const [task] = await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
          .limit(1)
          // oxlint-disable-next-line unc/no-task-row-for-update -- Test-only e2e seeding route.
          .for("update");
        if (!task) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
        const [worker] = await tx
          .select({ agent: agents, isValidator: roles.isValidator })
          .from(agents)
          .innerJoin(roles, eq(roles.id, agents.roleId))
          .where(and(eq(agents.id, input.agentId), eq(agents.taskId, task.id)))
          .limit(1);
        if (!worker) throw new TRPCError({ code: "NOT_FOUND", message: "Agent not found" });
        const agent = worker.agent;
        const runtimeIdle = await latestRuntimeIdleSince(tx, agent.id);
        if (
          worker.isValidator ||
          agent.wireName === "coordinator" ||
          agent.state !== "idle" ||
          agent.pid === null ||
          agent.runtimeId === null ||
          agent.shutdownRequestedAt !== null ||
          agent.dreamingRequestedAt !== null ||
          agent.dreamingQueuedAt !== null ||
          !runtimeIdle.idle ||
          runtimeIdle.since === null
        ) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "Agent must be a live idle worker with a runtime idle event",
          });
        }
        await tx
          .update(events)
          .set({
            createdAt: sql`${events.createdAt} - (${input.ms} * interval '1 millisecond')`,
          })
          .where(
            and(
              eq(events.taskId, task.id),
              eq(events.agentId, agent.id),
              eq(events.source, "runtime"),
              eq(events.eventType, "AgentStateChanged"),
            ),
          );
        return new Date(runtimeIdle.since.getTime() - input.ms);
      });
      const fired = await maybeFireLongIdleWorkersNudge(ctx.db, input.taskId, new Date());
      return { idleSince, fired };
    }),

  /**
   * The stranded-idle-todos scan for one agent, past its grace: whether the
   * scan offers it, and the reminder helper's decision for its current Idle.
   */
  scanStrandedIdleTodos: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          agentId: z.number().int().positive(),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [agent] = await ctx.db
        .select({ runtimeId: agents.runtimeId })
        .from(agents)
        .innerJoin(tasks, eq(tasks.id, agents.taskId))
        .where(
          and(
            eq(agents.id, input.agentId),
            eq(agents.taskId, input.taskId),
            eq(tasks.projectId, input.projectId),
          ),
        )
        .limit(1);
      if (!agent?.runtimeId)
        throw new TRPCError({ code: "NOT_FOUND", message: "Agent on a runtime not found" });
      const candidates = await readStrandedIdleTodosCandidates(ctx.db, {
        after: String(input.agentId - 1),
        now: new Date(Date.now() + IDLE_TODOS_NUDGE_GRACE_MS + 1_000),
        runtimeId: agent.runtimeId,
        limit: 1,
      });
      const candidate = candidates[0]?.agentId === input.agentId;
      const outcome = await nudgeStrandedIdleTodosAgent(ctx.db, input.agentId);
      return { candidate, outcome };
    }),

  advanceAgentRetry: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          agentId: z.number().int().positive(),
          seconds: z.number().int().positive().max(86_400),
          expectedRetryNotBefore: z.date(),
          expectedExecutionGeneration: z.number().int().nonnegative(),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      return ctx.db.transaction(async (tx) => {
        const [task] = await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
          .limit(1);
        if (!task) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
        const [aged] = await tx
          .update(agents)
          .set({
            retryNotBefore: sql`${agents.retryNotBefore} - (${input.seconds} * interval '1 second')`,
          })
          .where(
            and(
              eq(agents.id, input.agentId),
              eq(agents.taskId, task.id),
              eq(agents.executionGeneration, input.expectedExecutionGeneration),
              eq(agents.retryNotBefore, input.expectedRetryNotBefore),
            ),
          )
          .returning({
            agentId: agents.id,
            runtimeId: agents.runtimeId,
            executionGeneration: agents.executionGeneration,
            after: agents.retryNotBefore,
          });
        if (!aged)
          throw new TRPCError({
            code: "CONFLICT",
            message: "Agent retry marker or execution generation changed",
          });
        if (!aged.runtimeId)
          throw new TRPCError({ code: "CONFLICT", message: "Agent has no runtime" });
        const [runtime] = await tx
          .select({
            connectionId: runtimes.activeConnectionId,
            connectionSeq: runtimes.activeConnectionSeq,
          })
          .from(runtimes)
          .where(eq(runtimes.id, aged.runtimeId))
          .limit(1);
        if (!runtime?.connectionId || runtime.connectionSeq === null)
          throw new TRPCError({ code: "CONFLICT", message: "Runtime has no active session" });
        await requestTaskDispatch(tx, task.id);
        if (hasDispatchCollection(tx)) await flushDispatch(tx);
        const [demand] = await tx
          .select()
          .from(schedulerWakeups)
          .where(eq(schedulerWakeups.runtimeId, aged.runtimeId))
          .limit(1);
        if (!demand) throw new Error("Retry aging did not request a runtime pass");
        return {
          ...aged,
          before: input.expectedRetryNotBefore,
          passFence: registerRuntimePassFence({
            runtimeId: aged.runtimeId,
            connectionId: runtime.connectionId,
            connectionSeq: runtime.connectionSeq,
            requestedSeq: demand.seq,
            requestedAt: demand.updatedAt,
            excludedLeaseToken: demand.leaseToken,
          }),
        };
      });
    }),

  requestAgentRetryPass: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          agentId: z.number().int().positive(),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      return ctx.db.transaction(async (tx) => {
        const [agent] = await tx
          .select({ runtimeId: agents.runtimeId })
          .from(agents)
          .innerJoin(tasks, eq(tasks.id, agents.taskId))
          .where(
            and(
              eq(agents.id, input.agentId),
              eq(tasks.id, input.taskId),
              eq(tasks.projectId, input.projectId),
            ),
          )
          .limit(1);
        if (!agent?.runtimeId)
          throw new TRPCError({ code: "NOT_FOUND", message: "Agent runtime not found" });
        const [runtime] = await tx
          .select()
          .from(runtimes)
          .where(eq(runtimes.id, agent.runtimeId))
          .limit(1);
        if (!runtime?.activeConnectionId || runtime.activeConnectionSeq === null)
          throw new TRPCError({ code: "CONFLICT", message: "Runtime has no active session" });
        await requestTaskDispatch(tx, input.taskId);
        if (hasDispatchCollection(tx)) await flushDispatch(tx);
        const [demand] = await tx
          .select()
          .from(schedulerWakeups)
          .where(eq(schedulerWakeups.runtimeId, agent.runtimeId))
          .limit(1);
        if (!demand) throw new Error("Retry dispatch did not request a runtime pass");
        return registerRuntimePassFence({
          runtimeId: agent.runtimeId,
          connectionId: runtime.activeConnectionId,
          connectionSeq: runtime.activeConnectionSeq,
          requestedSeq: demand.seq,
          requestedAt: demand.updatedAt,
          excludedLeaseToken: demand.leaseToken,
        });
      });
    }),

  agentRetryPassReceipt: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          agentId: z.number().int().positive(),
          passFence: z
            .object({
              requestId: z.string().min(1),
              runtimeId: z.string().min(1),
              connectionId: z.string().min(1),
              connectionSeq: z.number().int(),
              requestedSeq: z.number().int(),
              requestedAt: z.date(),
              excludedLeaseToken: z.string().nullable(),
            })
            .strict(),
        })
        .strict(),
    )
    .query(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [agent] = await ctx.db
        .select({ id: agents.id })
        .from(agents)
        .innerJoin(tasks, eq(tasks.id, agents.taskId))
        .where(
          and(
            eq(agents.id, input.agentId),
            eq(tasks.id, input.taskId),
            eq(tasks.projectId, input.projectId),
            eq(agents.runtimeId, input.passFence.runtimeId),
          ),
        )
        .limit(1);
      if (!agent)
        throw new TRPCError({ code: "NOT_FOUND", message: "Agent not found in task/runtime" });
      const fence = input.passFence;
      return (
        runtimePassReceipts(fence.runtimeId).find(
          (receipt) =>
            receipt.requestIds.includes(fence.requestId) &&
            receipt.connectionId === fence.connectionId &&
            receipt.connectionSeq === fence.connectionSeq &&
            receipt.claimedSeq >= fence.requestedSeq &&
            receipt.leaseToken !== fence.excludedLeaseToken,
        ) ?? null
      );
    }),

  ageAgentSpawn: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          agentId: z.number().int().positive(),
          seconds: z.number().int().positive().max(86_400),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
        .limit(1);
      if (!task) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      const [aged] = await ctx.db
        .update(agents)
        .set({
          lastSpawnAt: sql`${agents.lastSpawnAt} - (${input.seconds} * interval '1 second')`,
        })
        .where(and(eq(agents.id, input.agentId), eq(agents.taskId, task.id)))
        .returning({ lastSpawnAt: agents.lastSpawnAt });
      if (!aged) throw new TRPCError({ code: "NOT_FOUND", message: "Agent not found" });
      return aged.lastSpawnAt;
    }),

  runRoutedTaskAutoStart: protectedProcedure
    .input(z.strictObject({ projectId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      // A future sweep clock admits fresh demand without changing its persisted timestamp.
      const sweepNow = new Date(Date.now() + 11_000);
      const pending = await ctx.db
        .select({ id: tasks.id })
        .from(tasks)
        .where(
          and(
            eq(tasks.projectId, input.projectId),
            isNotNull(tasks.autoStartRequestedAt),
            lte(tasks.autoStartRequestedAt, new Date(sweepNow.getTime() - 10_000)),
          ),
        )
        .orderBy(asc(tasks.id));
      const outcomes: { taskId: string; outcome: RoutedTaskStartOutcome }[] = [];
      for (const task of pending)
        outcomes.push({ taskId: task.id, outcome: await startRoutedTask(ctx.db, task.id) });
      return outcomes;
    }),

  dispatchTaskRuntimeLifecycleEffects: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          kinds: z
            .array(z.enum(["runtime_stop", "runtime_wake", "db_repair"]))
            .min(1)
            .optional(),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
        .limit(1);
      if (!task) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      const kinds = input.kinds ?? (["runtime_stop", "runtime_wake"] as const);

      const pending = await ctx.db
        .select({ id: taskEffects.id, effectKind: taskEffects.effectKind })
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, task.id),
            eq(taskEffects.state, "pending"),
            lte(taskEffects.availableAt, sql`now()`),
            inArray(taskEffects.effectKind, kinds),
          ),
        )
        .orderBy(asc(taskEffects.id));
      const effectIds = pending.map((effect) => effect.id);
      const result: RunEffectSweepResult =
        effectIds.length === 0
          ? {
              claimed: 0,
              completed: 0,
              failed: 0,
              ambiguous: 0,
              notImplemented: 0,
              lostLease: 0,
            }
          : await runEffectSweep(ctx.db, {
              effectIds,
              kinds,
              limit: effectIds.length,
            });
      const effects =
        effectIds.length === 0
          ? []
          : await ctx.db
              .select({
                id: taskEffects.id,
                effectKind: taskEffects.effectKind,
                state: taskEffects.state,
                attempts: taskEffects.attempts,
                lastError: taskEffects.lastError,
              })
              .from(taskEffects)
              .where(
                and(
                  eq(taskEffects.taskId, task.id),
                  inArray(taskEffects.id, effectIds),
                  inArray(taskEffects.effectKind, kinds),
                ),
              )
              .orderBy(asc(taskEffects.id));
      return { taskId: task.id, effectIds, result, effects };
    }),

  injectSubagentEvent: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        subagentId: z.string().min(1),
        agentType: z.string(),
        description: z.string(),
        prompt: z.string().optional(),
        response: z.string().optional(),
        tokenUsage: z
          .object({
            inputTokens: z.number().int().nonnegative(),
            outputTokens: z.number().int().nonnegative(),
            cacheReadInputTokens: z.number().int().nonnegative(),
            cacheCreationInputTokens: z.number().int().nonnegative(),
          })
          .optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const trows = await ctx.db.select().from(tasks).where(eq(tasks.id, input.taskId)).limit(1);
      const task = trows[0];
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      await appendTaskEvent(ctx.db, {
        taskId: input.taskId,
        agentId: null,
        eventType: "SubagentMessage",
        source: "runtime",
        payload: {
          type: "SubagentMessage",
          agentId: "0",
          subagentId: input.subagentId,
          agentType: input.agentType,
          description: input.description,
          ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
          ...(input.response !== undefined ? { response: input.response } : {}),
          ...(input.tokenUsage !== undefined ? { tokenUsage: input.tokenUsage } : {}),
        },
      });
    }),

  /**
   * Append one live runtime `AgentResponseDelta`. Consecutive deltas sharing a
   * `responseId` fold into one transcript row (`mergeConsecutiveDeltas`), so the
   * second one changes an existing row without adding one — the in-place
   * update `chat-scroll-bottom.spec.ts` needs.
   */
  injectAgentResponseDelta: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        responseId: z.number().int().nonnegative(),
        delta: z.string().min(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const trows = await ctx.db.select().from(tasks).where(eq(tasks.id, input.taskId)).limit(1);
      const task = trows[0];
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      await appendTaskEvent(ctx.db, {
        taskId: input.taskId,
        agentId: null,
        eventType: "AgentResponseDelta",
        source: "runtime",
        payload: {
          type: "AgentResponseDelta",
          agentId: "0",
          responseId: input.responseId,
          delta: input.delta,
        },
      });
    }),

  /**
   * Seed a LARGE transcript in one request — the fixture behind
   * `e2e/transcript-perf.spec.ts`.
   *
   * Deliberately not `injectSystemInput` in a loop: each of those is a round
   * trip plus a publish, so a thousand rows would be a thousand of each. Rows
   * go in through `insertTaskEventRowsUnpublished` (chunked bulk insert, no
   * publish) — nothing is subscribed while seeding, and the page picks the
   * whole history up from the `/ws/ui` catch-up when it opens.
   *
   * Every event carries the exact `source` its branch of
   * `mapUiEventWireToTranscriptEvent` gates on (`UserChat`→user,
   * `AgentMessage`→runtime, `McpToolCall`→agent, `SystemInput`→system) — a
   * wrong one renders nothing and the spec would measure an empty page. The
   * `createdAt`s are distinct and ascending so `groupTranscriptDisplayItems`
   * cannot fold the history into a handful of clusters.
   *
   * Idempotent: seeding twice on a warm server (`reuseExistingServer`) returns
   * the existing count instead of stacking a second history.
   */
  seedLargeTranscript: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        /** Attributed sender for the agent-authored rows. */
        agentId: z.number().int().positive().optional(),
        /** Transcript rows to produce (events written is ~1.25× this). */
        count: z.number().int().min(1).max(4000).default(1000),
        /** Seconds between consecutive events. An array is cycled per event, so
         *  one transcript can carry row gaps in more than one unit. */
        stepSeconds: z
          .union([
            z.number().int().min(1).max(3600),
            z.array(z.number().int().min(1).max(3600)).min(1),
          ])
          .default(1),
        /** Appends one `UserChat` with no `InputSent`, which renders pending. */
        pendingText: z.string().min(1).optional(),
        /** Appended to the OLDEST `UserChat`'s text, so a search can find the
         *  row farthest from the transcript's bottom. Its id comes back as
         *  `markerEventId`. */
        chatMarker: z.string().min(1).max(200).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const trows = await ctx.db.select().from(tasks).where(eq(tasks.id, input.taskId)).limit(1);
      const task = trows[0];
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }

      // Idempotent on a warm server (`reuseExistingServer`): a task that
      // already carries a seeded-size history is left alone rather than given a
      // second one. Compared against the requested size, NOT against zero — a
      // freshly created task already has its baseline `TaskStateTransition`
      // row, and bailing on that seeds nothing at all.
      const existing = await ctx.db
        .select({ count: count() })
        .from(events)
        .where(eq(events.taskId, input.taskId));
      const already = existing[0]?.count ?? 0;
      if (already >= input.count) {
        const [marker] = input.chatMarker
          ? await ctx.db
              .select({ id: events.id })
              .from(events)
              .where(
                and(
                  eq(events.taskId, input.taskId),
                  eq(events.eventType, "UserChat"),
                  sql`${events.payload}->>'text' LIKE ${`%${input.chatMarker}`}`,
                ),
              )
              .limit(1)
          : [];
        return { events: already, seeded: false, markerEventId: marker?.id ?? null };
      }

      const userId = ctx.session.user.id;
      const agentId = input.agentId ?? null;
      const wireAgentId = String(input.agentId ?? 1);
      // Markdown that exercises every construct the renderer has to get right:
      // headings, a fenced block, a GFM table, a task list, and one link of
      // each custom protocol.
      const body = (n: number) => `## Step ${String(n)}

Looked at the projection and the row identity holds. See [memory://330](memory://330),
[task](unc://${project.slug}/task/1) and [the row](file://app/src/components/chat-transcript.tsx).

\`\`\`ts
const rows = project(events); // ${String(n)}
\`\`\`

| Layer | Cost |
|---|---|
| projection | O(n) |
| render | O(window) |

- [x] measured
- [ ] fixed

Agent [agent://coordinator](agent://coordinator) picked it up.`;

      const rows: Parameters<typeof insertTaskEventRowsUnpublished>[1] = [];
      const steps = Array.isArray(input.stepSeconds) ? input.stepSeconds : [input.stepSeconds];
      // Two events per user turn, plus the pending tail: an upper bound on the
      // events written, so the last one still lands in the past.
      const maxStep = Math.max(...steps);
      const base = Date.now() - (input.count * 2 + 1) * maxStep * 1000;
      let at = 0;
      let step = 0;
      const peekAt = () => new Date(base + at * 1000);
      const nextAt = () => {
        const now = peekAt();
        at += steps[step++ % steps.length] ?? 1;
        return now;
      };
      let markerEventId: string | null = null;
      for (let i = 0; i < input.count; i++) {
        const kind = i % 4;
        if (kind === 0) {
          // Ids are minted here, in insertion order, because the `InputSent`
          // has to name the `UserChat` it delivered: `deliveredAt` is built
          // from `triggeringEventId` alone, and without it every seeded bubble
          // renders as a PENDING message sorted to the bottom of the
          // transcript — not the shape this fixture is meant to measure.
          const chatId = mintTaskEventId();
          const marker = i === 0 && input.chatMarker ? ` ${input.chatMarker}` : "";
          if (marker) markerEventId = chatId;
          rows.push({
            id: chatId,
            taskId: input.taskId,
            agentId: null,
            eventType: "UserChat",
            source: "user",
            payload: {
              type: "UserChat",
              userId,
              text: `Question ${String(i)} — check \`chat-transcript.tsx\`.${marker}`,
            },
            createdAt: nextAt(),
          });
          rows.push({
            id: mintTaskEventId(),
            taskId: input.taskId,
            agentId,
            eventType: "InputSent",
            source: "runtime",
            payload: {
              type: "InputSent",
              agentId: wireAgentId,
              text: `Question ${String(i)}`,
              timestamp: peekAt().toISOString(),
              triggeringEventId: chatId,
            },
            createdAt: nextAt(),
          });
        } else if (kind === 3) {
          rows.push({
            id: mintTaskEventId(),
            taskId: input.taskId,
            agentId,
            eventType: "McpToolCall",
            source: "agent",
            payload: {
              type: "McpToolCall",
              tool: "read_file",
              args: `{"path":"src/${String(i)}.ts"}`,
            },
            createdAt: nextAt(),
          });
        } else {
          rows.push({
            id: mintTaskEventId(),
            taskId: input.taskId,
            agentId,
            eventType: "AgentMessage",
            source: "runtime",
            payload: {
              type: "AgentMessage",
              agentId: wireAgentId,
              responseId: i,
              text: body(i),
            },
            createdAt: nextAt(),
          });
        }
      }

      if (input.pendingText !== undefined) {
        rows.push({
          id: mintTaskEventId(),
          taskId: input.taskId,
          agentId: null,
          eventType: "UserChat",
          source: "user",
          payload: { type: "UserChat", userId, text: input.pendingText },
          createdAt: nextAt(),
        });
      }

      const written = await insertTaskEventRowsUnpublished(ctx.db, rows);
      return { events: already + written, seeded: true, markerEventId };
    }),

  /**
   * Appends one delivered chat message, published like a live one: a
   * `UserChat` plus the `InputSent` that marks it delivered, or an agent's
   * `AgentMessage`. Returns the chat event's id, which is what a search hit
   * names.
   */
  injectChatMessage: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        kind: z.enum(["user", "agent"]),
        /** The authoring agent (`agent`) or the recipient (`user`). */
        agentId: z.number().int().positive().optional(),
        text: z.string().min(1).max(10_000),
        /** `agent` only: the response it finalizes, superseding that response's deltas. */
        responseId: z.number().int().nonnegative().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertTaskInProject(ctx.db, input.projectId, input.taskId);
      const wireAgentId = String(input.agentId ?? 1);
      if (input.kind === "agent") {
        const row = await appendTaskEvent(ctx.db, {
          taskId: input.taskId,
          agentId: input.agentId ?? null,
          eventType: "AgentMessage",
          source: "runtime",
          payload: {
            type: "AgentMessage",
            agentId: wireAgentId,
            responseId: input.responseId ?? Date.now(),
            text: input.text,
          },
        });
        if (!row) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Not written" });
        return { eventId: row.id };
      }
      const chat = await appendTaskEvent(ctx.db, {
        taskId: input.taskId,
        agentId: null,
        eventType: "UserChat",
        source: "user",
        payload: { type: "UserChat", userId: ctx.session.user.id, text: input.text },
      });
      if (!chat) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Not written" });
      await appendTaskEvent(ctx.db, {
        taskId: input.taskId,
        agentId: input.agentId ?? null,
        eventType: "InputSent",
        source: "runtime",
        payload: {
          type: "InputSent",
          agentId: wireAgentId,
          text: input.text,
          timestamp: new Date().toISOString(),
          triggeringEventId: chat.id,
        },
      });
      return { eventId: chat.id };
    }),

  /**
   * Journals one agent `McpToolCall` audit exactly as the transcript wire
   * carries it, so a spec can render rows whose recorded project scope (entity
   * `projectId`, `targetProjectId`, `resultHits`) differs from the host. The
   * server-side stamping itself is covered by the MCP journal tests.
   */
  injectMcpToolCall: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        agentId: z.number().int().positive(),
        payload: mcpToolCallWireSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertTaskInProject(ctx.db, input.projectId, input.taskId);
      const [agent] = await ctx.db
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.id, input.agentId), eq(agents.taskId, input.taskId)))
        .limit(1);
      if (!agent) throw new TRPCError({ code: "NOT_FOUND", message: "Agent not found" });
      const row = await appendTaskEvent(ctx.db, {
        taskId: input.taskId,
        agentId: agent.id,
        eventType: "McpToolCall",
        source: "agent",
        payload: input.payload,
      });
      return { eventId: row?.id ?? null };
    }),

  injectSystemInput: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        agentId: z.number().int().positive().nullable().optional(),
        kind: systemInputKindEnum,
        text: z.string().min(1),
        // Structured comms fields — without these no spec can seed a directed
        // message, which is the only shape the concise transcript renders.
        senderAgentId: z.number().int().positive().optional(),
        senderWire: z.string().min(1).optional(),
        senderUserId: z.string().min(1).optional(),
        todoSeq: z.number().int().positive().optional(),
        body: z.string().min(1).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const trows = await ctx.db.select().from(tasks).where(eq(tasks.id, input.taskId)).limit(1);
      const task = trows[0];
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      // Mirror engine/delivery.ts recordSystemInputEvent: SystemInput events are
      // only mapped into the transcript when `source === "system"`.
      await appendTaskEvent(ctx.db, {
        taskId: input.taskId,
        agentId: input.agentId ?? null,
        eventType: "SystemInput",
        source: "system",
        payload: buildSystemInputPayload({
          kind: input.kind,
          text: input.text,
          sender: {
            agentId: input.senderAgentId,
            wire: input.senderWire,
            userId: input.senderUserId,
          },
          todoSeq: input.todoSeq,
          body: input.body,
        }),
      });
    }),

  /**
   * Insert a `pending`-approval plan row directly, bypassing `mcpSubmitPlan`
   * (which requires a live coordinator's MCP session). Lets a Playwright spec
   * seed a task into the plan-approval UI state (`task.snapshot.pendingPlan`,
   * see `engine/task-views.ts#resolvePendingPlan`) without spawning a real
   * process. The shadow coordinator row and exact plan snapshot mirror the
   * durable owners a live submission would already have established.
   */
  injectPendingPlan: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        content: z.string().min(1).default("# Plan\n\nDo the thing."),
        // Defaults to `pending` so every existing caller is unchanged. A spec
        // seeding plan HISTORY (the right sidebar renders one dot per plan,
        // toned by approval status) needs the decided states too, and there is
        // no public mutation that produces a rejected plan without a live
        // coordinator to reject.
        approvalStatus: z.enum(planApprovalEnum).default("pending"),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const trows = await ctx.db.select().from(tasks).where(eq(tasks.id, input.taskId)).limit(1);
      const task = trows[0];
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      if (task.workflowId === null) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Workflow not found" });
      }
      const workflowId = task.workflowId;
      const id = ulid();
      const boundary = productionTaskEntityMutationBoundary(ctx.db);
      const settlement = await boundary.settleForPublication(
        ctx.db.transaction((tx) =>
          boundary.mutateInTransaction(tx, input.taskId, async (tx) => {
            const [workflow] = await tx
              .select({ coordinatorRoleId: workflows.coordinatorRoleId })
              .from(workflows)
              .where(eq(workflows.id, workflowId))
              .limit(1);
            if (!workflow) {
              throw new TRPCError({ code: "NOT_FOUND", message: "Workflow not found" });
            }
            const [coordinator] = await tx
              .select({ id: agents.id })
              .from(agents)
              .where(
                and(eq(agents.taskId, input.taskId), eq(agents.roleId, workflow.coordinatorRoleId)),
              )
              .limit(1);
            if (!coordinator) {
              const [role] = await tx
                .select({ agent: roles.agent })
                .from(roles)
                .where(eq(roles.id, workflow.coordinatorRoleId))
                .limit(1);
              if (!role)
                throw new TRPCError({ code: "NOT_FOUND", message: "Coordinator role not found" });
              await tx.insert(agents).values({
                taskId: input.taskId,
                roleId: workflow.coordinatorRoleId,
                state: "idle",
                agentConfig: role.agent,
                worktreePath: "",
                branchName: "",
                wireName: "coordinator",
                instanceIndex: 1,
                source: "runtime",
              });
            }
            if (input.approvalStatus === "rejected") {
              const [state] = await tx
                .select({ cycle: taskStates.cycle })
                .from(taskStates)
                .where(eq(taskStates.taskId, input.taskId))
                .for("update")
                .limit(1);
              if (!state)
                throw new TRPCError({ code: "NOT_FOUND", message: "Task state not found" });
              await ensureTaskPlanCycleClaimTx(tx, input.taskId, state.cycle);
              const revision = await nextTaskPlanRevisionTx(tx, input.taskId, state.cycle);
              await tx.insert(plans).values({
                id,
                taskId: input.taskId,
                content: input.content,
                approvalStatus: "rejected",
                cycle: state.cycle,
                revision,
              });
            } else {
              // A rejected current Plan is superseded by the next submission, as
              // `submit_plan` does, so a spec can stage a second revision.
              await tx
                .update(plans)
                .set({ isCurrent: false, updatedAt: new Date() })
                .where(
                  and(
                    eq(plans.taskId, input.taskId),
                    eq(plans.isCurrent, true),
                    eq(plans.approvalStatus, "rejected"),
                  ),
                );
              await installExactCurrentPlanSnapshotTx(tx, {
                planId: id,
                taskId: input.taskId,
                content: input.content,
                approvalStatus: input.approvalStatus,
              });
            }
            return { value: null, sources: ["plans", "reducer", "agents.live"] };
          }),
        ),
        [input.taskId],
      );
      await publishCommittedTaskMutation(ctx.db, {
        taskId: input.taskId,
        settlement,
        signals: [{ tag: "planChanged" }, { tag: "agentChanged" }],
      });
      return { planId: id };
    }),

  /** Install one coherent lifecycle preset for browser-only setup. */
  setTaskStatePreset: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        preset: z.enum(taskStateFixturePresetEnum),
        expectedRevision: z.literal(1).default(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const trows = await ctx.db.select().from(tasks).where(eq(tasks.id, input.taskId)).limit(1);
      const task = trows[0];
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      const e2eTaskEntityBoundary = createTaskEntityMutationBoundary({
        db: ctx.db,
        store: getTaskEntityStore(),
        publish: () => undefined,
      });
      const result = await e2eTaskEntityBoundary.settle(
        ctx.db.transaction((tx) =>
          e2eTaskEntityBoundary.mutateInTransaction(tx, input.taskId, async (ownerTx) => {
            const value = await installTaskStateFixturePresetInTransaction(ownerTx, {
              taskId: input.taskId,
              preset: input.preset,
              expectedRevision: input.expectedRevision,
            });
            return { value, sources: value.replayed ? [] : ["reducer" as const] };
          }),
        ),
        [input.taskId],
      );
      return { ok: true as const, revision: result.revision, replayed: result.replayed };
    }),

  /**
   * Submit an itemless Result through the production Result service. Browser
   * specs use this as the coordinator boundary because a Playwright process
   * cannot call an agent's authenticated MCP endpoint directly.
   */
  submitItemlessResult: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        coordinatorAgentId: z.number().int().positive(),
        commandId: z.string().min(1).max(256),
        summary: z.string().min(1).max(65_535),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select({ projectId: tasks.projectId })
        .from(tasks)
        .where(eq(tasks.id, input.taskId))
        .limit(1);
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      const [coordinator] = await ctx.db
        .select({
          taskId: agents.taskId,
          executionGeneration: agents.executionGeneration,
          wireName: agents.wireName,
        })
        .from(agents)
        .where(eq(agents.id, input.coordinatorAgentId))
        .limit(1);
      if (coordinator?.taskId !== input.taskId || coordinator.wireName !== "coordinator") {
        throw new TRPCError({ code: "NOT_FOUND", message: "Coordinator not found" });
      }
      await setFixtureResultPolicy(ctx.db, input.taskId, "not_required");
      const attempt = await submitResult(
        ctx.db,
        {
          taskId: input.taskId,
          projectId: input.projectId,
          coordinatorAgentId: input.coordinatorAgentId,
          executionGeneration: coordinator.executionGeneration,
        },
        { commandId: input.commandId, summary: input.summary, include: [] },
      );
      return {
        resultId: attempt.resultId,
        attemptId: attempt.attemptId,
        attemptNumber: attempt.attemptNumber,
      };
    }),

  retireCoordinatorFixture: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          coordinatorAgentId: z.number().int().positive(),
          replacementRuntimeId: z.string().min(1),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertExplicitRuntimeEligible(
        ctx.db,
        input.replacementRuntimeId,
        project.accountId,
        ctx.session.user.id,
      );
      const [coordinator] = await ctx.db
        .select({ id: agents.id })
        .from(agents)
        .where(
          and(
            eq(agents.id, input.coordinatorAgentId),
            eq(agents.taskId, input.taskId),
            eq(agents.wireName, "coordinator"),
          ),
        )
        .limit(1);
      if (!coordinator) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Coordinator not found" });
      }
      const state = await resolveTaskState(ctx.db, input.taskId);
      if (state?.phase !== "closed" || state.outcome !== "success") {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Task is not completed" });
      }
      // The direct Result fixture has no agent process to acknowledge terminal
      // cleanup. Apply removal receipts before clearing the runtime owners.
      for (const row of await readTaskAgentDataRemovals(ctx.db, input.taskId)) {
        await settleAgentDataRemoval(ctx.db, row, { done: true });
      }
      const updated = await ctx.db
        .update(agents)
        .set({
          state: "unknown",
          runtimeId: null,
          pid: null,
          worktreePath: "",
          ...clearResourceUsageOnProcessChange({ pid: null }),
        })
        .where(eq(agents.taskId, input.taskId))
        .returning({ id: agents.id });
      await ctx.db
        .update(tasks)
        .set({ runtimeId: input.replacementRuntimeId })
        .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)));
      const settledEffects = await ctx.db
        .update(taskEffects)
        .set({
          state: "succeeded",
          leaseToken: null,
          leaseExpiresAt: null,
          lastError: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(taskEffects.originKey, `lifecycle:${state.transitionId}`),
            eq(taskEffects.effectKind, "runtime_stop"),
          ),
        )
        .returning({ id: taskEffects.id });
      return {
        ok: true as const,
        retiredAgentIds: updated.map((agent) => agent.id),
        settledEffectIds: settledEffects.map((effect) => effect.id),
      };
    }),

  seedAcceptedLaterHeadCodeResult: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        coordinatorAgentId: z.number().int().positive(),
        summary: z.string().min(1),
        branch: z.string().min(1),
        submittedHeadSha: z.string().regex(/^[0-9a-f]{40}$/),
        acceptedHeadSha: z.string().regex(/^[0-9a-f]{40}$/),
        mergeSha: z.string().regex(/^[0-9a-f]{40}$/),
        prNumber: z.number().int().positive(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [coordinator] = await ctx.db
        .select({
          taskId: agents.taskId,
          executionGeneration: agents.executionGeneration,
        })
        .from(agents)
        .where(eq(agents.id, input.coordinatorAgentId))
        .limit(1);
      if (coordinator?.taskId !== input.taskId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Coordinator not found" });
      }
      const priorDefault = await defaultProjectRemote(ctx.db, {
        accountId: project.accountId,
        projectId: project.id,
      });
      await setFixtureResultPolicy(ctx.db, input.taskId, "required");
      const remote = await seedResultRepository(ctx.db, project, ctx.session.user.id, input);
      const prUrl = `https://github.com/e2e/result/pull/${String(input.prNumber)}`;
      const supportingArtifactId = ulid();
      await insertE2eArtifactRow(ctx.db, {
        id: ulid(),
        taskId: input.taskId,
        agentId: input.coordinatorAgentId,
        type: "commit",
        title: "Accepted later-head Result",
        refData: {
          sha: input.submittedHeadSha,
          branch: input.branch,
          message: "Accepted later-head Result",
        },
      });
      const attempt = await commitResultSubmission(ctx.db, {
        taskId: input.taskId,
        projectId: input.projectId,
        coordinatorAgentId: input.coordinatorAgentId,
        executionGeneration: coordinator.executionGeneration,
        expectedCycle: 1,
        request: {
          commandId: `e2e-later-head-submit:${input.taskId}`,
          summary: input.summary,
          include: [],
        },
        repository: {
          kind: "repository_snapshot",
          branch: input.branch,
          headSha: input.submittedHeadSha,
          provider: "github",
          prNumber: null,
          prUrl: null,
          mergeCommitSha: null,
          providerReceipt: { state: "open" },
        },
      });
      const [primaryItem] = await ctx.db
        .select({ id: resultItems.id })
        .from(resultItems)
        .where(and(eq(resultItems.attemptId, attempt.attemptId), eq(resultItems.role, "primary")))
        .limit(1);
      if (!primaryItem) throw new Error("Accepted Code Result primary item missing");
      const resultPublicationId = ulid();
      await ctx.db.insert(resultAttemptPublications).values({
        id: resultPublicationId,
        projectId: input.projectId,
        taskId: input.taskId,
        resultId: attempt.resultId,
        attemptId: attempt.attemptId,
        primaryItemId: primaryItem.id,
        provider: "github",
        providerPullRequestId: `e2e-pr-${input.taskId}`,
        providerPullRequestNumber: input.prNumber,
        providerPullRequestUrl: prUrl,
        baseBranch: "main",
        headBranch: input.branch,
        submittedHeadSha: input.submittedHeadSha,
        publicationCommandId: `e2e-publication:${attempt.attemptId}`,
      });
      await ctx.db
        .update(taskEffects)
        .set({
          state: "succeeded",
          attemptState: "acked",
          lastError: null,
          resultPublishStage: "finalize",
          resultPublishCallStartedAt: new Date(),
          resultPublishCallCompletedAt: new Date(),
          resultPublishProviderPullRequestId: `e2e-pr-${input.taskId}`,
          resultPublishProviderPullRequestNumber: input.prNumber,
          resultPublishProviderPullRequestUrl: prUrl,
        })
        .where(
          and(
            eq(taskEffects.taskId, input.taskId),
            eq(taskEffects.effectKind, "result_publish"),
            eq(taskEffects.target, attempt.attemptId),
          ),
        );
      await ctx.db
        .update(agents)
        .set({ lastDreamCompletedAt: new Date() })
        .where(eq(agents.id, input.coordinatorAgentId));
      await insertE2eArtifactRow(ctx.db, {
        id: supportingArtifactId,
        taskId: input.taskId,
        type: "file",
        title: "Supporting validation notes",
        refData: { path: "result-validation.md" },
      });
      await ctx.db.insert(resultItems).values({
        id: ulid(),
        projectId: input.projectId,
        attemptId: attempt.attemptId,
        position: 99,
        registeredType: "artifact",
        role: "supporting",
        title: "Supporting validation notes",
        displayMetadata: { path: "result-validation.md" },
        artifactTaskId: input.taskId,
        artifactId: supportingArtifactId,
      });
      const state = await resolveTaskState(ctx.db, input.taskId);
      if (!state) throw new Error("Accepted Code Result fixture state missing");
      const commandId = `e2e-later-head-accept:${input.taskId}`;
      const commandRowId = ulid();
      const claimToken = crypto.randomUUID();
      const requestHash = crypto.createHash("sha256").update(commandId).digest("hex");
      await withNotificationPublicationTransaction(ctx.db, async (tx) => {
        await tx.insert(resultMemberMergeCommands).values({
          id: commandRowId,
          projectId: input.projectId,
          taskId: input.taskId,
          resultId: attempt.resultId,
          attemptId: attempt.attemptId,
          resultPublicationId,
          cycle: state.cycle,
          actorUserId: ctx.session.user.id,
          commandId,
          requestHash,
          provider: "github",
          prNumber: input.prNumber,
          branch: input.branch,
          submittedHeadSha: input.submittedHeadSha,
          claimedAt: new Date(),
          claimToken,
          claimExpiresAt: new Date(Date.now() + 60_000),
          providerCallDeadlineAt: new Date(Date.now() + 20_000),
          providerMutationState: "dispatched",
          providerMutationDispatchedAt: new Date(),
        });
        const review = await acceptResultAttemptInTransaction(tx, {
          taskId: input.taskId,
          resultId: attempt.resultId,
          attemptId: attempt.attemptId,
          actor: { kind: "user", id: ctx.session.user.id },
          decision: "accept",
          commandId,
          expectedRevision: state.revision,
          expectedCycle: state.cycle,
          memberMergeEvidence: {
            prNumber: input.prNumber,
            branch: input.branch,
            submittedHeadSha: input.submittedHeadSha,
            acceptedHeadSha: input.acceptedHeadSha,
            mergeSha: input.mergeSha,
          },
          memberMergeClaim: { commandRowId, claimToken },
        });
        if ("kind" in review) {
          throw new Error("repository Result acceptance cannot defer document application");
        }
        await tx
          .update(resultMemberMergeCommands)
          .set({
            state: "committed",
            reviewId: review.reviewId,
            acceptedHeadSha: input.acceptedHeadSha,
            mergeSha: input.mergeSha,
            claimToken: null,
            claimExpiresAt: null,
            providerCallDeadlineAt: null,
            takeoverReadyAt: null,
            committedAt: new Date(),
          })
          .where(eq(resultMemberMergeCommands.id, commandRowId));
      });
      await ctx.db
        .update(resultItems)
        .set({ registeredType: "goal_child_snapshot" })
        .where(
          and(
            eq(resultItems.attemptId, attempt.attemptId),
            eq(resultItems.registeredType, "repository_snapshot"),
          ),
        );
      if (!priorDefault) {
        const target = { accountId: project.accountId, projectId: project.id, id: remote.id };
        await ctx.db.transaction(async (tx) => {
          await retireProjectRemote(tx, target, "retiring");
          await retireProjectRemote(tx, target, "retired");
        });
      }
      return attempt;
    }),

  setResultPublishHold: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          hold: z.boolean(),
          chainRefund: z.boolean().optional(),
          landing: z.enum(["beforeRefund", "beforeSend", "push", "linkedRead"]).optional(),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
        .limit(1);
      if (!task) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      if (input.landing) {
        const pushId = setLandingHoldForE2e(task.id, input.hold, input.landing);
        if (input.chainRefund) setLandingHoldForE2e(task.id, true, "beforeRefund");
        return { held: input.hold, pushId };
      }
      setResultPublishHoldForE2e(task.id, input.hold);
      return { held: input.hold };
    }),

  setResultMergeHold: protectedProcedure
    .input(
      z
        .object({ projectId: z.string().min(1), taskId: z.string().min(1), hold: z.boolean() })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
        .limit(1);
      if (!task) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      setResultMemberMergeHoldForE2e(task.id, input.hold);
      return { held: input.hold };
    }),

  /** Settle the exact browser-admitted command through the production merge writers. */
  settleResultMergeCommand: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          commandId: z.string().min(1),
          outcome: z.enum(["merged", "abandoned"]),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [owner] = await ctx.db
        .select({ command: resultMemberMergeCommands, publication: resultAttemptPublications })
        .from(resultMemberMergeCommands)
        .innerJoin(
          resultAttemptPublications,
          eq(resultAttemptPublications.id, resultMemberMergeCommands.resultPublicationId),
        )
        .where(
          and(
            eq(resultMemberMergeCommands.projectId, input.projectId),
            eq(resultMemberMergeCommands.taskId, input.taskId),
            eq(resultMemberMergeCommands.commandId, input.commandId),
            eq(resultMemberMergeCommands.actorUserId, ctx.session.user.id),
          ),
        )
        .limit(1);
      if (!owner)
        throw new TRPCError({ code: "NOT_FOUND", message: "Result merge command not found" });
      if (!resultMemberMergeHeldForE2e(input.taskId))
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Hold the task's Result merge before settling it",
        });
      if (input.outcome === "merged") {
        if (owner.command.state === "abandoned")
          throw new TRPCError({ code: "CONFLICT", message: "Result merge command is abandoned" });
        if (owner.command.state !== "committed") {
          const [task] = await ctx.db
            .select()
            .from(tasks)
            .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
            .limit(1);
          if (!task) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
          const pin = await readTaskRepositoryIdentity(ctx.db, task);
          const repositoryId = pin.verifiedOwner.repositoryId;
          // The fixture supplies a provider reply, so it can claim this exact
          // held effect even when no serving runtime is connected.
          const leaseToken = crypto.randomUUID();
          const [effect] = await ctx.db
            .update(taskEffects)
            .set({
              state: "leased",
              attemptState: "claimed",
              leaseToken,
              leaseExpiresAt: sql`clock_timestamp() + interval '30 seconds'`,
              attempts: sql`${taskEffects.attempts} + 1`,
              dispatchedAt: null,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(taskEffects.taskId, input.taskId),
                eq(taskEffects.target, owner.command.id),
                eq(taskEffects.effectKind, "result_member_merge"),
                eq(taskEffects.originCycle, owner.command.cycle),
                eq(taskEffects.state, "pending"),
              ),
            )
            .returning();
          if (!effect)
            throw new TRPCError({
              code: "CONFLICT",
              message: "Result merge effect is not available",
            });
          const ref = { id: effect.id, leaseToken };
          try {
            const settled = await settleMemberMergeForE2e(ctx.db, effect, {
              id: owner.publication.providerPullRequestId,
              number: owner.command.prNumber,
              state: "merged",
              webUrl: owner.publication.providerPullRequestUrl,
              targetBranch: owner.publication.baseBranch,
              mergeable: true,
              headBranch: owner.command.branch,
              headSha: owner.command.submittedHeadSha,
              sourceRepositoryId: repositoryId,
              targetRepositoryId: repositoryId,
              mergeCommitSha: crypto
                .createHash("sha256")
                .update(`e2e-member-merge:${owner.command.id}`)
                .digest("hex")
                .slice(0, 40),
              mergedAt: new Date().toISOString(),
            });
            if (settled !== "application_pending") await completeEffect(ctx.db, ref);
          } finally {
            await ctx.db
              .update(taskEffects)
              .set({
                state: "pending",
                attemptState: null,
                leaseToken: null,
                leaseExpiresAt: null,
              })
              .where(
                and(
                  eq(taskEffects.id, ref.id),
                  eq(taskEffects.state, "leased"),
                  eq(taskEffects.leaseToken, leaseToken),
                ),
              );
          }
        }
      } else {
        if (owner.command.state !== "abandoned") {
          if (
            owner.command.state !== "pending" ||
            owner.command.claimToken !== null ||
            owner.command.providerMutationState !== "not_started"
          )
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: "Result merge command has provider work in progress",
            });
          await abandonMemberMergeClaim(ctx.db, owner.command.id, null);
        }
      }
      const [settled] = await ctx.db
        .select({ state: resultMemberMergeCommands.state })
        .from(resultMemberMergeCommands)
        .where(eq(resultMemberMergeCommands.id, owner.command.id))
        .limit(1);
      if (settled?.state !== (input.outcome === "merged" ? "committed" : "abandoned"))
        throw new TRPCError({
          code: "CONFLICT",
          message: "Result merge settlement did not commit",
        });
      return {
        commandId: input.commandId,
        state: settled.state,
        resultId: owner.command.resultId,
        attemptId: owner.command.attemptId,
      };
    }),

  seedSubmittedRepositoryResult: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        coordinatorAgentId: z.number().int().positive(),
        summary: z.string().min(1),
        branch: z.string().min(1),
        headSha: z.string().regex(/^[0-9a-f]{40}$/),
        publicationState: z.enum(["pending", "failed", "designated"]).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [coordinator] = await ctx.db
        .select({
          taskId: agents.taskId,
          executionGeneration: agents.executionGeneration,
        })
        .from(agents)
        .where(eq(agents.id, input.coordinatorAgentId))
        .limit(1);
      if (coordinator?.taskId !== input.taskId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Coordinator not found" });
      }
      // The stream position a real submission freezes with the snapshot, read
      // off the coordinator's runtime. Without it the attempt carries no
      // fence, and then NO later `WorktreeChanged` counts as observed after
      // the submission — the branch-ref contradiction can never invalidate it.
      const [coordinatorRuntime] = await ctx.db
        .select({
          runtimeId: agents.runtimeId,
          streamEpoch: runtimeStateStreamCursors.epoch,
          streamSequence: runtimeStateStreamCursors.sequence,
        })
        .from(agents)
        .leftJoin(
          runtimeStateStreamCursors,
          eq(runtimeStateStreamCursors.runtimeId, agents.runtimeId),
        )
        .where(eq(agents.id, input.coordinatorAgentId))
        .limit(1);
      await setFixtureResultPolicy(ctx.db, input.taskId, "required");
      await ctx.db
        .update(agents)
        .set({ branchName: input.branch })
        .where(eq(agents.id, input.coordinatorAgentId));
      const remote = await seedResultRepository(ctx.db, project, ctx.session.user.id, input);
      const prNumber = 75;
      const prUrl = `https://github.com/e2e/result/pull/${String(prNumber)}`;
      await insertE2eArtifactRow(ctx.db, {
        id: ulid(),
        taskId: input.taskId,
        agentId: input.coordinatorAgentId,
        type: "commit",
        title: "Submitted repository Result",
        refData: {
          sha: input.headSha,
          branch: input.branch,
          message: "Submitted repository Result",
        },
      });
      const attempt = await commitResultSubmission(ctx.db, {
        taskId: input.taskId,
        projectId: input.projectId,
        coordinatorAgentId: input.coordinatorAgentId,
        executionGeneration: coordinator.executionGeneration,
        expectedCycle: 1,
        // E2E runs the runtime-owned effect passes, which would try the fake
        // provider as soon as the submission commits. A requested publication
        // state arms the effect already parked, so no pass can claim it before
        // this fixture writes that state.
        ...(input.publicationState
          ? { publicationDelaySeconds: PARKED_PUBLICATION_DELAY_SECONDS }
          : {}),
        request: {
          commandId: `e2e-submitted-repository:${input.taskId}`,
          summary: input.summary,
          include: [],
        },
        repository: {
          kind: "repository_snapshot",
          branch: input.branch,
          headSha: input.headSha,
          provider: "github",
          prNumber: null,
          prUrl: null,
          mergeCommitSha: null,
          providerReceipt: { state: "open" },
          ...(coordinatorRuntime?.runtimeId
            ? {
                runtimeStreamBarrier: {
                  source: "control_plane" as const,
                  runtimeId: coordinatorRuntime.runtimeId,
                  streamEpoch: coordinatorRuntime.streamEpoch,
                  stateSequenceHighWater: coordinatorRuntime.streamSequence ?? 0,
                },
              }
            : {}),
        },
      });
      const [effect] = await ctx.db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, input.taskId),
            eq(taskEffects.effectKind, "result_publish"),
            eq(taskEffects.target, attempt.attemptId),
          ),
        )
        .limit(1);
      if (!effect) throw new Error("Submitted repository Result publication effect missing");
      if (input.publicationState === "failed") {
        await ctx.db
          .update(taskEffects)
          .set({ lastError: "The provider rejected this designation." })
          .where(eq(taskEffects.id, effect.id));
      }
      if (input.publicationState === "designated") {
        const publishedAt = new Date();
        const providerPullRequestId = String(crypto.randomInt(100_000, 2 ** 47 - 1));
        const payload = EFFECT_INTENT_SPECS.result_publish.payloadSchema.parse(effect.payload);
        if (!remote.forgeRepoId) throw new Error("Result fixture requires a verified remote");
        const repositoryId = remote.forgeRepoId;
        const operationId = crypto.randomUUID();
        await ctx.db.transaction(async (tx) => {
          await tx.insert(forgeSelfOperations).values({
            id: operationId,
            accountId: project.accountId,
            taskId: input.taskId,
            provider: remote.gitProvider,
            host: new URL(remote.origin).host,
            repoId: repositoryId,
            kind: "pr_open",
            ownerKey: pinnedKey("possible", operationId),
            target: payload.headBranch,
            sha: payload.submittedHeadSha,
            prEvidence: {
              projectId: payload.projectId,
              cycle: effect.originCycle,
              repoUrl: remote.repoUrl,
              headBranch: payload.headBranch,
              baseBranch: payload.baseBranch,
              deadlineAt: publishedAt.toISOString(),
              completedAt: publishedAt.toISOString(),
              request: {
                id: providerPullRequestId,
                number: prNumber,
                url: prUrl,
                sourceRepositoryId: repositoryId,
                targetRepositoryId: repositoryId,
              },
            },
          });
          await tx.insert(resultAttemptPublications).values({
            id: ulid(),
            projectId: payload.projectId,
            taskId: payload.taskId,
            resultId: payload.resultId,
            attemptId: payload.attemptId,
            primaryItemId: payload.primaryItemId,
            provider: payload.provider,
            providerPullRequestId,
            providerPullRequestNumber: prNumber,
            providerPullRequestUrl: prUrl,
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
              resultPublishProviderPullRequestUrl: prUrl,
            })
            .where(eq(taskEffects.id, effect.id));
        });
      }
      return attempt;
    }),

  /**
   * A member merge command on the designated publication of a seeded
   * repository Result, in the state a provider refusal (`rejected`) or a lost
   * merge response (`ambiguous`) leaves it. No effect is armed, so the state
   * holds while the browser renders it.
   */
  seedMemberMergeOutcome: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        outcome: z.enum(["rejected", "ambiguous"]),
        message: z.string().min(1).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [publication] = await ctx.db
        .select()
        .from(resultAttemptPublications)
        .where(
          and(
            eq(resultAttemptPublications.projectId, input.projectId),
            eq(resultAttemptPublications.taskId, input.taskId),
          ),
        )
        .orderBy(desc(resultAttemptPublications.createdAt))
        .limit(1);
      if (!publication) throw new Error("Member merge fixture needs a designated publication");
      const [attempt] = await ctx.db
        .select({ cycle: resultAttempts.cycle })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, publication.attemptId))
        .limit(1);
      if (!attempt) throw new Error("Member merge fixture attempt missing");
      const commandId = `e2e-member-merge-${input.outcome}:${input.taskId}`;
      const now = new Date();
      await withNotificationPublicationTransaction(ctx.db, async (tx) => {
        await tx.insert(resultMemberMergeCommands).values({
          id: ulid(),
          projectId: input.projectId,
          taskId: input.taskId,
          resultId: publication.resultId,
          attemptId: publication.attemptId,
          resultPublicationId: publication.id,
          cycle: attempt.cycle,
          actorUserId: ctx.session.user.id,
          commandId,
          requestHash: crypto.createHash("sha256").update(commandId).digest("hex"),
          provider: publication.provider,
          prNumber: publication.providerPullRequestNumber,
          branch: publication.headBranch,
          submittedHeadSha: publication.submittedHeadSha,
          state: input.outcome === "rejected" ? "rejected" : "pending",
          providerMutationState: input.outcome === "rejected" ? "dispatched" : "ambiguous",
          providerMutationDispatchedAt: now,
          providerMutationAmbiguousAt: input.outcome === "ambiguous" ? now : null,
          lastErrorCode:
            input.outcome === "rejected"
              ? "provider_merge_rejected"
              : "provider_merge_outcome_unknown",
          lastErrorMessage: input.outcome === "rejected" ? (input.message ?? null) : null,
          lastErrorAt: now,
        });
        await appendUserResultDecision(tx, input.taskId, {
          decision: "merge_requested",
          commandId,
          resultId: publication.resultId,
          attemptId: publication.attemptId,
          userId: ctx.session.user.id,
        });
      });
      return { commandId };
    }),

  /**
   * Cancel an open task through the production terminal writer, which is the
   * one path that cancels the task's open Result.
   *
   * Closing a running task with success does not reach a task that has already
   * submitted a Result, and
   * the browser's own abandon runs through the guarded terminal command, which
   * leaves the Result open. A ref to a Result the task's slice no longer
   * carries has no other way to exist.
   */
  cancelOpenTask: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        expectedRevision: z.number().int().positive().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select({ projectId: tasks.projectId })
        .from(tasks)
        .where(eq(tasks.id, input.taskId))
        .limit(1);
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      const state = await resolveTaskState(ctx.db, input.taskId);
      if (state === null || state.phase === "closed") {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Cancel fixture requires an open task",
        });
      }
      const closed = await claimTaskCloseTransition(ctx.db, input.taskId, {
        status: "cancelled",
        cause: "user",
        commandId: `e2e-cancel-open-task:${input.taskId}:${String(input.expectedRevision ?? state.revision)}`,
        ingress: "browser",
        expectedRevision: input.expectedRevision ?? state.revision,
      });
      if (closed === null) {
        throw new TRPCError({ code: "CONFLICT", message: "Task is already terminal" });
      }
      const terminal = await resolveTaskState(ctx.db, input.taskId);
      if (terminal === null) throw new Error("Cancelled task state is missing");
      return { ok: true as const, state: terminal };
    }),

  /** Complete a running browser fixture through the production terminal writer. */
  closeRunningTaskWithSuccess: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        expectedRevision: z.number().int().positive().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const boundary = productionTaskEntityMutationBoundary(ctx.db);
      const settlement = await boundary.settleForPublication(
        withTerminalLeaseNotificationTransaction(ctx.db, async (tx) => {
          const [task] = await tx
            .select({ projectId: tasks.projectId, parentTaskId: tasks.parentTaskId })
            .from(tasks)
            .where(eq(tasks.id, input.taskId))
            .limit(1);
          if (task?.projectId !== input.projectId) {
            throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
          }
          await acquireGoalChildEntry(tx, input.taskId, task.parentTaskId);
          const state = await resolveTaskState(tx, input.taskId);
          if (state?.phase !== "execute") {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: "Successful terminal fixture requires a running task",
            });
          }
          const closed = await claimTaskCloseTransition(tx, input.taskId, {
            status: "completed",
            cause: "user",
            commandId: `e2e-close-running-success:${input.taskId}:${String(input.expectedRevision ?? state.revision)}`,
            ingress: "browser",
            expectedRevision: input.expectedRevision ?? state.revision,
          });
          if (closed === null) {
            throw new TRPCError({ code: "CONFLICT", message: "Task is already terminal" });
          }
          const sources = takeTaskEntitySources(tx, input.taskId);
          const mutation = await boundary.captureCommittedBatchInTransaction(tx, [
            {
              taskId: input.taskId,
              sources: [
                "reducer",
                ...taskEntityDependencySourceEnum.filter((source) => sources.includes(source)),
              ],
            },
          ]);
          return { ...mutation, value: null };
        }),
        [input.taskId],
      );
      await publishCommittedTaskMutation(ctx.db, {
        taskId: input.taskId,
        projectId: input.projectId,
        signals: [{ tag: "taskChanged" }, { tag: "taskListChanged" }],
        settlement,
      });
      const terminal = await resolveTaskState(ctx.db, input.taskId);
      if (terminal === null) throw new Error("Closed task state is missing");
      return { ok: true as const, state: terminal };
    }),

  /**
   * Force product policy or origin on a task fixture.
   */
  /** Source provenance fixture for source-rail browser coverage. */
  setSidebarTaskSource: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        source: taskSourceSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled())
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const boundary = productionTaskEntityMutationBoundary(ctx.db);
      const settlement = await boundary.settleForPublication(
        ctx.db.transaction((tx) =>
          boundary.mutateInTransaction(tx, input.taskId, async (ownerTx) => {
            const [row] = await ownerTx
              .select({ projectId: tasks.projectId })
              .from(tasks)
              .where(eq(tasks.id, input.taskId));
            if (row?.projectId !== input.projectId)
              throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
            await ownerTx
              .update(tasks)
              .set({ source: input.source })
              .where(eq(tasks.id, input.taskId));
            return { value: null, sources: ["tasks.identity"] };
          }),
        ),
        [input.taskId],
      );
      await publishCommittedTaskMutation(ctx.db, {
        taskId: input.taskId,
        settlement,
        signals: [{ tag: "taskListChanged" }],
      });
      return { ok: true as const };
    }),

  setTaskAxes: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        kind: z.enum(taskKindEnum).optional(),
        deliverable: z.enum(taskDeliverableEnum).optional(),
        origin: z.enum(taskOriginEnum).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const trows = await ctx.db.select().from(tasks).where(eq(tasks.id, input.taskId)).limit(1);
      const task = trows[0];
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      const nextKind = input.kind ?? task.kind;
      const policy =
        input.deliverable === undefined && input.kind === undefined
          ? {}
          : taskCreationPolicy({
              product: nextKind === "collab" || input.deliverable === "answer" ? "other" : "code",
            });
      await ctx.db
        .update(tasks)
        .set({
          ...policy,
          ...(input.kind ? { kind: input.kind } : {}),
          ...(input.origin ? { origin: input.origin } : {}),
        })
        .where(eq(tasks.id, input.taskId));
      return { ok: true as const };
    }),

  runIdleRestPass: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          agentId: z.number().int().positive(),
          idleNow: z.iso.datetime(),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [agent] = await ctx.db
        .select({ id: agents.id })
        .from(agents)
        .innerJoin(tasks, eq(tasks.id, agents.taskId))
        .where(and(eq(agents.id, input.agentId), eq(tasks.projectId, input.projectId)))
        .limit(1);
      if (!agent) throw new TRPCError({ code: "NOT_FOUND", message: "Agent not found" });
      const result = await sweepIdleAgentProcesses(new Date(), {
        db: ctx.db,
        agentId: agent.id,
        idleNow: new Date(input.idleNow),
      });
      const parked = result.parkedAgentIds.includes(agent.id);
      return {
        parked,
        reason: parked ? ("parked" as const) : ("not_eligible" as const),
        effectIds: result.effectIds,
      };
    }),

  runConversationRetention: protectedProcedure
    .input(
      z
        .object({ projectId: z.string().min(1), taskId: z.string().min(1), now: z.iso.datetime() })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertTaskInProject(ctx.db, input.projectId, input.taskId);
      const now = new Date(input.now);
      const [row] = await claimConversationRetentionForE2e(ctx.db, input.taskId, now);
      if (!row?.conversationRetentionClaimToken)
        return { claimed: false, reaped: false, outcome: null };
      const token = row.conversationRetentionClaimToken;
      try {
        const before = await resolveTaskState(ctx.db, row.id);
        const outcome = dueWorkOutcome(await runConversationRetentionRow(ctx.db, row, now));
        await completeDueRow(ctx.db, {
          ...conversationRetentionColumns,
          id: row.id,
          token,
          outcome,
          now,
        });
        const state = await resolveTaskState(ctx.db, row.id);
        return {
          claimed: true,
          reaped:
            before?.assessMode === "dormant" &&
            state?.phase === "closed" &&
            state.closure?.cause === "conversation",
          outcome,
        };
      } catch (error) {
        await completeDueRow(ctx.db, {
          ...conversationRetentionColumns,
          id: row.id,
          token,
          now,
          failed: true,
          error: error instanceof Error ? error : new Error(String(error)),
        });
        throw error;
      }
    }),

  /**
   * Drive one pass of the conversational dormancy sweep (`engine/dormancy.ts`)
   * against an INJECTED clock, and report which phase the state machine reached.
   *
   * This is the test seam the whole wave hinges on. The sweep is deliberately a
   * multi-pass state machine over a ~10-minute TTL, and its periodic host stands
   * down under `E2E_DB` (see `scheduler/runner.ts`) precisely so this procedure is
   * the sole driver: a spec calls it with `now` pushed past the TTL, gets back
   * `"dreamed"`, completes the dream over its fake runtime socket, calls again and
   * gets `"parked"`. Returning the phase rather than making the spec infer it from
   * row state is what lets a spec assert the ORDERING — that the park happened on
   * a LATER pass than the dream, which is the property a one-pass implementation
   * (stopping agents mid-dream) would silently violate.
   *
   * Every runtime interaction still goes through the real deps, so a spec's fake
   * runtime sees genuine `SendInput`/`StopAgent` commands.
   */
  runDormancySweep: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        /** ISO instant to run the pass at. Omitted = real now. */
        now: z.iso.datetime().optional(),
        /** Override the idle TTL (ms) instead of moving the clock. */
        ttlMs: z.number().int().positive().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const trows = await ctx.db.select().from(tasks).where(eq(tasks.id, input.taskId)).limit(1);
      const task = trows[0];
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      const at = input.now ? new Date(input.now) : new Date();
      return runDormancySweepForTask(ctx.db, input.taskId, {
        ...defaultDormancyDeps,
        now: () => at,
        ...(input.ttlMs != null ? { ttlMs: input.ttlMs } : {}),
        log: (message: string) => {
          console.warn(`[e2e dormancy] ${message}`);
        },
      });
    }),

  /**
   * Insert a validation row directly, bypassing the live validator's
   * `answer_question` flow. Lets a Playwright spec reach UI states that
   * otherwise need a live validator agent — the "✓ Validated" collapsed-plan
   * bar, and the right sidebar's Plan / Code review dot rows — mirroring
   * `injectPendingPlan`'s "inject the DB state a live agent would have
   * produced" approach. Matches the fields `engine/todos.ts`'s real completion
   * path sets (`status`, `result`, `completedAt`) when a validator answers its
   * validation question.
   *
   * Named for its original single use; every added field defaults to that
   * behaviour (a completed, verdict-less, attempt-1 plan pass), so existing
   * callers are unaffected.
   */
  injectCompletedValidation: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        // Only a plan-kind pass is bound to a plan; a code review is not, so
        // this is optional once `kind` can be "code".
        planId: z.string().min(1).optional(),
        result: z.string().min(1).default("# Validation\n\nLooks good."),
        /** Attributes the completion row to a validator agent, which gives it
         *  an avatar and an actor name in the transcript. */
        agentId: z.number().int().positive().optional(),
        kind: z.enum(validationKindEnum).default("plan"),
        status: z.enum(validationStatusEnum).default("completed"),
        attempt: z.number().int().min(1).default(1),
        findings: z
          .array(
            z
              .object({
                severity: z.enum(["BLOCKER", "MAJOR", "MINOR"]),
                title: z.string().min(1),
                detail: z.string().optional(),
                path: z.string().optional(),
                /**
                 * The validator's suggestion that the owner decide this
                 * finding, recorded as it reported it
                 * (`report_finding(needs_decision: true)`). The finding is on
                 * the pass's report AND carries the suggestion, which is the
                 * only way a chat row can show a `TRIAGE` chip: the event's
                 * report is immutable, so a finding added after completion
                 * never reaches it.
                 */
                decisionNote: z.string().min(1).optional(),
              })
              .strict(),
          )
          .default([]),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const trows = await ctx.db.select().from(tasks).where(eq(tasks.id, input.taskId)).limit(1);
      const task = trows[0];
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      const [targetAttempt] =
        input.kind === "result"
          ? await ctx.db
              .select({ id: resultAttempts.id, resultId: resultAttempts.resultId })
              .from(resultAttempts)
              .where(eq(resultAttempts.taskId, input.taskId))
              .orderBy(desc(resultAttempts.attemptNumber))
              .limit(1)
          : [];
      const id = ulid();
      let completionEvent: Awaited<ReturnType<typeof insertTaskEventRow>>;
      await ctx.db.transaction(async (tx) => {
        const roundId = input.planId || targetAttempt ? ulid() : null;
        if (roundId) {
          const live = input.status === "queued" || input.status === "running";
          await tx.insert(validationRounds).values({
            id: roundId,
            projectId: input.projectId,
            taskId: input.taskId,
            targetKind: input.planId ? "plan" : "result",
            planId: input.planId ?? null,
            resultId: targetAttempt?.resultId ?? null,
            attemptId: targetAttempt?.id ?? null,
            status: live ? "running" : input.status === "cancelled" ? "cancelled" : "settled",
            settledAt: live ? null : new Date(),
          });
        }
        const serial = await allocateTaskOwnedProjectSerial(tx, input.taskId, "validation");
        await tx.insert(validations).values({
          id,
          projectId: serial.projectId,
          number: serial.number,
          taskId: input.taskId,
          planId: input.planId ?? null,
          roundId,
          attemptId: targetAttempt?.id ?? null,
          kind: input.kind,
          status: input.status,
          attempt: input.attempt,
          result: input.result,
          // A pass that has not reached a terminal state has no completion
          // timestamp. The real path only stamps it when the validator answers.
          completedAt: input.status === "running" ? null : new Date(),
        });
        for (const [position, finding] of input.findings.entries()) {
          const findingId = ulid();
          await tx.insert(validationFindings).values({
            id: findingId,
            projectId: input.projectId,
            validationId: id,
            position,
            severity: finding.severity,
            title: finding.title,
            detail: finding.detail ?? null,
            path: finding.path ?? null,
            status: "open",
            decision: "fix",
            decisionStatus: finding.decisionNote ? "suggested" : "none",
            proposal: finding.decisionNote ?? null,
            lineageRootFindingId: findingId,
          });
          if (finding.decisionNote) {
            // The same rows `report_finding(needs_decision: true)` writes.
            await tx.insert(findingDecisions).values({
              id: ulid(),
              findingId,
              projectId: input.projectId,
              seq: 1,
              decision: "needs_decision",
              actorKind: "validator",
              comment: finding.decisionNote,
            });
          }
        }
        // The chat row exists only through the event, and the real completion
        // path stamps it from the same report the settlement intent gets.
        if (input.status === "completed") {
          const report = await passReportPayload(tx, id);
          completionEvent = await insertTaskEventRow(tx, {
            taskId: input.taskId,
            agentId: input.agentId ?? null,
            eventType: "ValidationCompleted",
            source: "system",
            payload: {
              type: "ValidationCompleted",
              validationId: id,
              kind: input.kind,
              validatorWire: "validator",
              attempt: input.attempt,
              summary: report.summary,
              findings: report.findings.map((finding) => ({
                ref: finding.ref,
                severity: finding.severity,
                title: finding.title,
                detail: finding.detail,
                path: finding.path,
              })),
            },
          });
        }
      });
      if (completionEvent) await publishInsertedTaskEvent(ctx.db, completionEvent);
      return { validationId: id };
    }),

  injectPendingDecisionFinding: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          validationId: z.string().min(1),
          severity: z.enum(["BLOCKER", "MAJOR", "MINOR"]).default("MAJOR"),
          title: z.string().min(1),
          detail: z.string().min(1).optional(),
          proposal: z.string().min(1),
          cardType: z.enum(["pending_decision", "disputed"]).default("pending_decision"),
          /** The coordinator's choices on a pending card. */
          options: z
            .array(z.string().min(1))
            .min(2)
            .max(4)
            .default(["Make the proposed change.", "Keep the current scope."]),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [validation] = await ctx.db
        .select({ projectId: validations.projectId, taskId: validations.taskId })
        .from(validations)
        .where(eq(validations.id, input.validationId))
        .limit(1);
      if (validation?.projectId !== input.projectId || validation.taskId !== input.taskId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Validation not found" });
      }
      const findingId = ulid();
      const boundary = productionTaskEntityMutationBoundary(ctx.db);
      await boundary.settle(
        ctx.db.transaction((tx) =>
          boundary.mutateInTransaction(tx, input.taskId, async (ownerTx) => {
            const [positionRow] = await ownerTx
              .select({
                position: sql<number>`coalesce(max(${validationFindings.position}), -1) + 1`,
              })
              .from(validationFindings)
              .where(eq(validationFindings.validationId, input.validationId));
            await ownerTx.insert(validationFindings).values({
              id: findingId,
              projectId: input.projectId,
              validationId: input.validationId,
              position: positionRow?.position ?? 0,
              severity: input.severity,
              title: input.title,
              detail: input.detail ?? null,
              status: "open",
              decision: input.cardType === "disputed" ? "wont_fix" : "fix",
              decisionStatus: input.cardType === "disputed" ? "resolved" : "pending",
              proposal: input.proposal,
              decisionOptions: input.cardType === "disputed" ? null : input.options,
              lineageRootFindingId: findingId,
            });
            await ownerTx.insert(findingDecisions).values({
              id: ulid(),
              findingId,
              projectId: input.projectId,
              seq: 1,
              decision: input.cardType === "disputed" ? "wont_fix" : "needs_decision",
              actorKind: "coordinator",
              comment: input.proposal,
            });
            return { value: undefined, sources: ["validations" as const] };
          }),
        ),
        [input.taskId],
      );
      return { findingId };
    }),

  /**
   * Publish `count` task frames for one dependency source without changing any
   * owner row. `task_effects.runtime_input` names `task.actions`, the way a
   * runtime-input effect settlement does; `validations` names the validation
   * slice; `result_attempt_publications` names the results slice and
   * `project.getResultView`, the way a publication change does. Freshness specs
   * use it to revalidate slices under open controls.
   */
  touchTaskActionSources: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          count: z.number().int().min(1).max(50).default(1),
          source: z
            .enum(["task_effects.runtime_input", "validations", "result_attempt_publications"])
            .default("task_effects.runtime_input"),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select({ projectId: tasks.projectId })
        .from(tasks)
        .where(eq(tasks.id, input.taskId))
        .limit(1);
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      const boundary = productionTaskEntityMutationBoundary(ctx.db);
      for (let index = 0; index < input.count; index++) {
        await boundary.settle(
          ctx.db.transaction((tx) =>
            boundary.mutateInTransaction(tx, input.taskId, () =>
              Promise.resolve({ value: undefined, sources: [input.source] }),
            ),
          ),
          [input.taskId],
        );
      }
      return { ok: true as const };
    }),

  /**
   * Insert a `todos` row directly with caller-chosen attribution
   * (`createdByAgentId` / `targetType` + `targetAgentId`/`targetUser`).
   * Todos are otherwise only ever created from engine code (`mcpAssign`,
   * `mcpAskAgent`, `mcpAskUser`, `mcpRaiseBlocker`, ...), all of which resolve
   * their creator/target from a live MCP session — there's no user-facing
   * mutation a Playwright spec could call to seed a specific creator/assignee
   * pairing for the todo-drawer-attribution UI. Reuses `insertTodoWithSeq`
   * (engine/todo-create.ts) for the same collision-safe per-task `seq`
   * allocation the real creation paths use. `targetAgentId`/`targetUser` are
   * validated here to match `todos_target_shape_chk` (schema.ts) so a bad
   * combination surfaces as a clean `BAD_REQUEST` instead of a raw constraint
   * violation.
   */
  injectTodo: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          kind: z.enum(todoKindEnum),
          content: z.string().min(1),
          createdByAgentId: z.number().int().positive().nullable().optional(),
          targetType: z.enum(todoTargetTypeEnum),
          targetAgentId: z.number().int().positive().optional(),
          targetUser: z.string().min(1).optional(),
        })
        .superRefine((val, ctx) => {
          // Mirrors the `todos_target_shape_chk` DB constraint (schema.ts):
          // agent-targeted todos need targetAgentId (and no targetUser);
          // user-targeted todos need targetUser, no targetAgentId, and must
          // be a question (the only kind the constraint allows for targetType='user').
          if (val.targetType === "agent") {
            if (val.targetAgentId == null) {
              ctx.addIssue({
                code: "custom",
                path: ["targetAgentId"],
                message: 'required when targetType is "agent"',
              });
            }
            if (val.targetUser != null) {
              ctx.addIssue({
                code: "custom",
                path: ["targetUser"],
                message: 'must be omitted when targetType is "agent"',
              });
            }
          } else {
            if (val.targetUser == null) {
              ctx.addIssue({
                code: "custom",
                path: ["targetUser"],
                message: 'required when targetType is "user"',
              });
            }
            if (val.targetAgentId != null) {
              ctx.addIssue({
                code: "custom",
                path: ["targetAgentId"],
                message: 'must be omitted when targetType is "user"',
              });
            }
            if (val.kind !== "question") {
              ctx.addIssue({
                code: "custom",
                path: ["kind"],
                message: 'must be "question" when targetType is "user"',
              });
            }
          }
        }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const trows = await ctx.db.select().from(tasks).where(eq(tasks.id, input.taskId)).limit(1);
      const task = trows[0];
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      const id = ulid();
      const { seq } = await insertTodoWithSeq(ctx.db, input.taskId, {
        id,
        taskId: input.taskId,
        content: input.content,
        createdByAgentId: input.createdByAgentId ?? null,
        kind: input.kind,
        parentTodoId: null,
        targetType: input.targetType,
        targetAgentId: input.targetType === "agent" ? (input.targetAgentId ?? null) : null,
        targetUser: input.targetType === "user" ? (input.targetUser ?? null) : null,
      });
      return { todoId: id, seq };
    }),

  /**
   * Insert an `agents` row directly, bypassing `preCreateWorkflowAgents` /
   * `spawnCoordinator` (both require a connected runtime to actually spawn a
   * process). Lets a Playwright spec seed a real agent row — with a chosen
   * `wireName` — purely so `createdByAgentId`/`targetAgentId` on an injected
   * todo (see `injectTodo` above) resolve to a real `wireName` the todo
   * drawer's `SenderTag` can render, without a live runtime. Minimal/inert
   * fields (`worktreePath`/`branchName` empty, `instanceIndex: 1`) since
   * nothing here ever talks to a runtime.
   */
  injectAgent: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          roleId: z.string().min(1),
          wireName: z.string().min(1),
          state: z.enum(agentStateEnum).optional(),
          /**
           * Bind the agent to a runtime, so control-plane paths gated on
           * `isRuntimeConnected` (the dormancy dream and park, for instance) treat it
           * as reachable. Pair with `helpers/fake-runtime.ts` — the runtime id it
           * returns is a real, handshaken socket. Omitted = unbound, which is how
           * every pre-existing caller uses this.
           */
          runtimeId: z.string().min(1).optional(),
          /** Fake a live OS process; only matters for the errored+live-pid shape. */
          pid: z.number().int().positive().optional(),
          /** Runtime execution identity for live-delivery browser fixtures. */
          turnIncarnationId: z.uuid().optional(),
          /** Record the final state as a runtime observation of the spawned incarnation. */
          seedLifecycle: z.boolean().default(false),
        })
        .refine(
          (input) =>
            input.runtimeId !== undefined ||
            (input.pid === undefined && input.turnIncarnationId === undefined),
          { message: "pid and turnIncarnationId need a runtimeId" },
        ),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const trows = await ctx.db.select().from(tasks).where(eq(tasks.id, input.taskId)).limit(1);
      const task = trows[0];
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      const roleRows = await ctx.db.select().from(roles).where(eq(roles.id, input.roleId)).limit(1);
      const role = roleRows[0];
      if (role?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Role not found" });
      }
      // The runtime id arrives from the caller, and the FK only proves the row
      // exists — not that it belongs here. Every other procedure taking an
      // explicit runtime (`startTask`, `spawnCoordinator`)
      // runs this same check, and it matters more than usual for an agent row:
      // `isRuntimeConnected` is a process-global map with no tenancy, so a
      // mis-bound agent would have real commands issued against another
      // account's runtime.
      if (input.runtimeId) {
        await assertExplicitRuntimeEligible(
          ctx.db,
          input.runtimeId,
          project.accountId,
          ctx.session.user.id,
        );
      }
      const agentId = await ctx.db.transaction(async (tx) => {
        const [inserted] = await tx
          .insert(agents)
          .values({
            taskId: input.taskId,
            roleId: input.roleId,
            // The lifecycle chain below owns process fields; this matches its baseline.
            state: "unknown",
            agentConfig: role.agent,
            worktreePath: "",
            branchName: "",
            wireName: input.wireName,
            instanceIndex: 1,
            source: "runtime",
          })
          .returning();
        if (!inserted) return null;
        const id = inserted.id;
        const append = async (
          step: string,
          previous: string | null,
          payload: AgentLifecycleEventPayload,
        ) =>
          (
            await appendAndProjectAgentLifecycle(tx, {
              taskId: input.taskId,
              agentId: id,
              dedupeKey: `e2e:inject-agent:${String(id)}:${step}`,
              previousLifecycleEventId: previous,
              source: "system",
              payload,
            })
          ).event.id;
        const executionGeneration = 0;
        const targetState = input.state ?? "idle";
        let head = await append("created", null, {
          type: "AgentLifecycleCreated",
          agentId: id,
          executionGeneration,
        });
        const runtimeId = input.runtimeId;
        if (!runtimeId) {
          if (targetState !== "unknown") {
            await append("state", head, {
              type: "AgentLifecycleStateChanged",
              agentId: id,
              runtimeId: null,
              executionGeneration,
              spawnIncarnationId: null,
              turnEpoch: 0,
              state: targetState,
              stateSource: "control_plane",
            });
          }
          return id;
        }
        // Without an incarnation the legacy generation-0 identity binds the runtime.
        const spawnIncarnationId = input.turnIncarnationId ?? null;
        if (spawnIncarnationId) {
          head = await append("spawn-requested", head, {
            type: "AgentLifecycleSpawnRequested",
            agentId: id,
            runtimeId,
            executionGeneration,
            spawnIncarnationId,
          });
        }
        if (input.pid !== undefined) {
          head = await append("spawned", head, {
            type: "AgentLifecycleSpawned",
            agentId: id,
            runtimeId,
            executionGeneration,
            spawnIncarnationId,
            pid: input.pid,
            turnEpoch: 0,
          });
        }
        await append("state", head, {
          type: "AgentLifecycleStateChanged",
          agentId: id,
          runtimeId,
          executionGeneration,
          spawnIncarnationId,
          turnEpoch: 0,
          state: targetState,
          ...(input.seedLifecycle && spawnIncarnationId
            ? {}
            : { stateSource: "control_plane" as const }),
        });
        return id;
      });
      if (agentId === null)
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "agent insert returned no row",
        });
      return { agentId };
    }),

  /**
   * Create a goal workflow (`isGoalWorkflow=true`) plus a minimal goalie
   * coordinator role, bypassing the workflow-editor UI. Lets a Playwright spec
   * put a goal workflow in a created task's `workflowList` so the setup-view
   * type toggle appears (`resolveAllWorkflows` returns both kinds; the toggle
   * shows iff `workflowList.some(w => w.isGoalWorkflow)`). The role name is
   * always ulid-suffixed so re-runs don't collide with the
   * `roles_project_name_active_uidx` unique index.
   */
  injectMemoryChanges: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        phase: z.enum(["history", "applying", "applied", "waiting"]).default("history"),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
        .limit(1);
      if (!task) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      if (input.phase !== "history") {
        await seedMemoryApplicationFixture(ctx.db, input.projectId, input.taskId, input.phase);
        return { ok: true };
      }
      const kindId = ulid();
      await ctx.db.transaction(async (tx) => {
        await tx.execute(
          sql`SELECT id FROM projects WHERE id = ${input.projectId} FOR NO KEY UPDATE`,
        );
        await tx.insert(memoryKinds).values({
          id: kindId,
          projectId: input.projectId,
          name: `fixture-${kindId}`,
          description: "Memory UI fixture",
        });
        for (const description of [
          "Deployment cache",
          "Runtime credentials",
          "Release notes",
          "Build targets",
        ]) {
          const seq = await allocateMemorySeq(tx, input.projectId);
          await tx.insert(memories).values({
            id: ulid(),
            projectId: input.projectId,
            seq,
            kindId,
            description,
            content: `${description} are maintained in the shared runtime configuration.`,
          });
        }
      });
      await seedMemoryStageFixtures(ctx.db, input.projectId, input.taskId, { kindId });
      await ctx.db.transaction((tx) => {
        collectMemoryChangesPublication(tx, input.projectId, [input.taskId]);
        return Promise.resolve();
      });
      return { ok: true };
    }),

  injectGoalWorkflow: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        name: z.string().min(1).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const suffix = ulid().slice(-6).toLowerCase();
      const name = input.name ?? `E2E Goal ${suffix}`;
      return ctx.db.transaction(async (tx) => {
        await lockProjectValidatorRoles(tx, input.projectId);
        const roleId = ulid();
        await tx.insert(roles).values({
          id: roleId,
          projectId: input.projectId,
          name: `E2E Goalie ${suffix}`,
          description: "E2E goalie coordinator",
          systemPrompt: "You are the goalie.",
          agent: E2E_AGENT_CONFIG,
        });
        const workflowId = ulid();
        await tx.insert(workflows).values({
          id: workflowId,
          projectId: input.projectId,
          name,
          coordinatorRoleId: roleId,
          isGoalWorkflow: true,
          description: "E2E goal workflow",
        });
        return { workflowId, name, coordinatorRoleId: roleId };
      });
    }),

  /**
   * Seed an executing goal and relation-owned children without a runtime.
   * Semantic fixture presets keep lifecycle snapshots coherent for sidebar
   * goal groups and child-list/count specs.
   */
  seedGoalWithChildren: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        childStatuses: z.array(z.enum(LEGACY_DECODE_ONLY_taskStatusEnum)).default([]),
        progressPct: z.number().int().min(0).max(100).optional(),
        progressNote: z.string().optional(),
        failAfterChildIndex: z.number().int().min(0).optional(),
        // Explicit null models a repo-less goal. Otherwise pin the current
        // attachment, using a fixture goal branch when no branch is supplied.
        baseBranch: z.string().min(1).max(256).nullable().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const userId = ctx.session.user.id;
      const seeded = await ctx.db.transaction(async (tx) => {
        // Serialize fixture number allocation and keep the goal, children,
        // and every semantic preset under one rollback boundary.
        await tx.execute(
          sql`SELECT id FROM projects WHERE id = ${input.projectId} FOR NO KEY UPDATE`,
        );
        const publications: {
          taskId: string;
          eventId: string;
          transitionId: string;
          revision: number;
        }[] = [];

        const goalTaskId = ulid();
        const goalNumber = await allocateProjectOwnedSerial(tx, input.projectId, "task");
        const remote =
          input.baseBranch === null
            ? null
            : await defaultProjectRemote(tx, {
                accountId: project.accountId,
                projectId: project.id,
              });
        if (!remote && (input.baseBranch || input.childStatuses.length))
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Goal branches and direct children need an attached repository",
          });
        const baseBranch = remote ? (input.baseBranch ?? `goal/${String(goalNumber)}`) : null;
        const repository = {
          remoteId: remote?.id ?? null,
          baseBranch,
          deliveryCode: remote ? ("required" as const) : ("not_required" as const),
        };
        await createTaskWithLifecycle(tx, {
          task: withTaskExecutionPolicy({
            id: goalTaskId,
            projectId: input.projectId,
            number: goalNumber,
            kind: "goal",
            slug: `goal-${String(goalNumber)}`,
            title: `Goal ${String(goalNumber)}`,
            content: "",
            brief: "E2E goal seed",
            ...repository,
            progressPct: input.progressPct ?? null,
            progressNote: input.progressNote ?? null,
            createdBy: userId,

            resultRequirement: "required",
          }),
          commandId: `e2e:goal:${input.projectId}:${String(goalNumber)}`,
          ingress: "browser",

          receipt: { scope: "project", scopeId: input.projectId },
        });
        const goalPreset = await installTaskStateFixturePresetInTransaction(tx, {
          taskId: goalTaskId,
          preset: "executing",
        });
        if (goalPreset.publication) publications.push(goalPreset.publication);

        const childTaskIds: string[] = [];
        for (const [i, status] of input.childStatuses.entries()) {
          const childId = ulid();
          const childNumber = await allocateProjectOwnedSerial(tx, input.projectId, "task");
          await createTaskWithLifecycle(tx, {
            task: withTaskExecutionPolicy({
              id: childId,
              projectId: input.projectId,
              number: childNumber,
              kind: "regular",
              slug: `child-${String(childNumber)}`,
              title: `Child ${String(childNumber)}`,
              content: "",
              brief: "",
              goalTaskId,
              // What `create_child` itself writes (`engine/goal-tools.ts`):
              // the orchestration parent, provenance, and the edge
              // `task.goalBacklog` walks to find a goal's subtree.
              parentTaskId: goalTaskId,
              relatedTaskId: goalTaskId,
              createdBy: userId,

              ...repository,
              resultRequirement: "required",
            }),
            commandId: `e2e:goal-child:${goalTaskId}:${String(i)}`,
            ingress: "browser",

            receipt: { scope: "project", scopeId: input.projectId },
          });
          if (status !== "created") {
            const childPreset = await installTaskStateFixturePresetInTransaction(tx, {
              taskId: childId,
              preset: taskStateFixturePresetForLegacyStatus(status),
            });
            if (childPreset.publication) publications.push(childPreset.publication);
          }
          childTaskIds.push(childId);
          if (input.failAfterChildIndex === i) {
            throw new Error(`E2E injected goal seed failure after child ${String(i)}`);
          }
        }
        return { goalTaskId, childTaskIds, publications };
      });
      return {
        goalTaskId: seeded.goalTaskId,
        childTaskIds: seeded.childTaskIds,
      };
    }),

  /**
   * A collab task with one child in its own project and one user-managed child
   * in a linked project, as `create_child` leaves them: `parent_task_id`, the
   * child admission over the directed project link, and the parent's
   * child-task artifact pointing at the linked child. The parent is executing,
   * so its page shows the task sidebar; children stay in setup so a spec can
   * move them with `setTaskStatePreset`.
   */
  seedCollabWithLinkedChildren: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        targetProjectId: z.string().min(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      const userId = ctx.session.user.id;
      const source = await getProjectForUser(ctx.db, userId, input.projectId);
      const target = await getProjectForUser(ctx.db, userId, input.targetProjectId);
      if (source.accountId !== target.accountId || source.id === target.id) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Projects must be distinct siblings" });
      }
      const create = async (
        tx: Tx,
        projectId: string,
        fields: { kind: "collab" | "regular"; parentTaskId?: string; userManaged?: boolean },
      ) => {
        const id = ulid();
        const number = await allocateProjectOwnedSerial(tx, projectId, "task");
        await createTaskWithLifecycle(tx, {
          task: withTaskExecutionPolicy({
            id,
            projectId,
            number,
            kind: fields.kind,
            slug: `${fields.kind}-${String(number)}`,
            title: `${fields.kind === "collab" ? "Collab" : "Child"} ${String(number)}`,
            content: "",
            brief: "",
            parentTaskId: fields.parentTaskId ?? null,
            // Children relate to their collab, like `create_child_task`'s.
            relatedTaskId: fields.parentTaskId ?? null,
            userManaged: fields.userManaged ?? false,
            createdBy: userId,
            deliveryCode: "not_required",
            resultRequirement: "required",
          }),
          commandId: `e2e:collab-children:${id}`,
          ingress: "browser",
          receipt: { scope: "project", scopeId: projectId },
        });
        return { id, number };
      };
      const seeded = await ctx.db.transaction(async (tx) => {
        for (const projectId of [source.id, target.id].sort()) {
          await tx.execute(sql`SELECT id FROM projects WHERE id = ${projectId} FOR NO KEY UPDATE`);
        }
        await tx
          .insert(projectLinks)
          .values({
            id: ulid(),
            accountId: source.accountId,
            sourceProjectId: source.id,
            targetProjectId: target.id,
          })
          .onConflictDoNothing();
        const parent = await create(tx, source.id, { kind: "collab" });
        await installTaskStateFixturePresetInTransaction(tx, {
          taskId: parent.id,
          preset: "executing",
        });
        const localChild = await create(tx, source.id, {
          kind: "regular",
          parentTaskId: parent.id,
        });
        const linkedChild = await create(tx, target.id, {
          kind: "regular",
          parentTaskId: parent.id,
          userManaged: true,
        });
        const admission = await insertChildAdmission(tx, {
          id: ulid(),
          accountId: source.accountId,
          parentTaskId: parent.id,
          parentTaskIdentity: parent.id,
          childTaskId: linkedChild.id,
          childTaskIdentity: linkedChild.id,
          sourceProjectId: source.id,
          sourceProjectIdentity: source.id,
          targetProjectId: target.id,
          targetProjectIdentity: target.id,
          childNumber: linkedChild.number,
          principalUserId: userId,
          admissionSource: {
            kind: "collab_parent",
            parentTaskId: parent.id,
            principalSource: { sourceTaskId: parent.id, loopRevisionId: null },
            createCommandId: `e2e:collab-child:${linkedChild.id}`,
            requestHash: "e".repeat(64),
          },
        });
        return { parent, localChild, linkedChild, admissionId: admission.id };
      });
      await insertE2eArtifactRow(ctx.db, {
        id: ulid(),
        taskId: seeded.parent.id,
        agentId: await ensureE2eArtifactAgent(
          ctx.db,
          source.id,
          seeded.parent.id,
          "e2e-collab-agent",
        ),
        type: "task",
        title: `Child ${String(seeded.linkedChild.number)}`,
        refData: {
          child_admission_id: seeded.admissionId,
          target_task_id: seeded.linkedChild.id,
          target_project_id: target.id,
        },
      });
      return {
        parentTaskId: seeded.parent.id,
        localChildTaskId: seeded.localChild.id,
        linkedChildTaskId: seeded.linkedChild.id,
        linkedChildNumber: seeded.linkedChild.number,
        targetProjectSlug: target.slug,
      };
    }),

  /**
   * Write `progressPct`/`progressNote` on a goal task (what the goalie's
   * `set_task_progress` MCP tool does) and emit `taskChanged` so the snapshot
   * re-pushes. Standalone updater alongside `seedGoalWithChildren`'s initial
   * seed.
   */
  setTaskProgress: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        pct: z.number().int().min(0).max(100).nullable(),
        note: z.string().nullable(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const trows = await ctx.db.select().from(tasks).where(eq(tasks.id, input.taskId)).limit(1);
      const task = trows[0];
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      await ctx.db
        .update(tasks)
        .set({ progressPct: input.pct, progressNote: input.note })
        .where(eq(tasks.id, input.taskId));
      await publishCommittedTaskMutationWithoutPreImage(ctx.db, {
        taskId: input.taskId,
        signals: [{ tag: "taskChanged" }],
      });
      return { ok: true as const };
    }),

  /**
   * Insert a `type='pr'` artifact directly, bypassing the runtime's
   * `AgentArtifact` signal. `refData` uses the same `ci_<name>:
   * running|success|failure` (+ `<name>_err`) vocabulary the webhook handlers
   * write, so the right sidebar's `partitionArtifacts`/`derivePrStatus`/
   * `deriveCiState` render a PR row with the matching CI badge. `artifacts`
   * FK-requires an `agentId`; when none is given, reuse any agent on the task,
   * else create a minimal role + agent (nothing here ever talks to a runtime).
   */
  injectPrArtifact: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        prNumber: z.number().int().positive(),
        prUrl: z.string().min(1),
        // Must equal the fake provider's status id for webhook reconciliation.
        providerId: z.string().trim().min(1),
        // UI-only projects skip provider validation; the fixture supplies their source id.
        forgeRepoId: z.string().min(1).optional(),
        // Drives the CI badge: 'none' = PR row with no CI status; 'passing' =
        // all checks green; 'running' = in progress; 'failure' = failed check.
        ciState: z.enum(["none", "passing", "running", "failure"]).default("passing"),
        agentId: z.number().int().positive().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const trows = await ctx.db.select().from(tasks).where(eq(tasks.id, input.taskId)).limit(1);
      const task = trows[0];
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }

      const ref = { accountId: project.accountId, projectId: project.id };
      const remote = task.remoteId
        ? await readProjectRemote(ctx.db, { ...ref, id: task.remoteId })
        : await defaultProjectRemote(ctx.db, ref);
      const forgeRepoId = remote?.forgeRepoId;
      if (!remote || !forgeRepoId || (input.forgeRepoId && input.forgeRepoId !== forgeRepoId))
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Fixture source mismatch" });
      if (!task.remoteId)
        await ctx.db
          .update(tasks)
          .set({ remoteId: remote.id, baseBranch: remote.defaultBranch })
          .where(eq(tasks.id, task.id));

      // Resolve an agent for the NOT-NULL FK: given → existing on task → mint one.
      const agentId =
        input.agentId ??
        (await ensureE2eArtifactAgent(ctx.db, input.projectId, input.taskId, "e2e-pr-agent"));

      // Same refData vocabulary as the webhook handlers (see lib/ci-status.ts).
      const refData: Record<string, string> = {
        branch: `pr-${String(input.prNumber)}`,
        providerId: input.providerId,
      };
      switch (input.ciState) {
        case "passing":
          refData.ci_test = "success";
          break;
        case "running":
          refData.ci_test = "running";
          break;
        case "failure":
          refData.ci_test = "failure";
          refData.ci_test_err = "E2E check failed";
          break;
        case "none":
          break;
      }

      const id = ulid();
      await insertE2eArtifactRow(ctx.db, {
        id,
        taskId: input.taskId,
        agentId,
        type: "pr",
        title: `PR #${String(input.prNumber)}`,
        refData: {
          ...refData,
          repository: {
            provider: remote.gitProvider,
            host: new URL(remote.repoUrl).host,
            forgeRepoId,
          },
        },
        prNumber: input.prNumber,
        prUrl: input.prUrl,
      });
      return { artifactId: id, agentId };
    }),

  /**
   * Historical branch evidence and the repository transitions that must deny it.
   *
   * `pin` attaches repository A and pins the task to it. `push` records one
   * branch push the way the engine does: the `branch-pushed` artifact and its
   * succeeded push request share coordinates and the DB clock, and the event
   * carries what each shape stores (`v35`: link and artifact id, `ssh`: artifact
   * id only, `legacy`: link only). `sibling-default` attaches a sibling as the
   * project's default, `replace` gives remote A another forge repository at the
   * same path, and `retire` retires remote A; each publishes `projectChanged`.
   * `access-signal` only publishes `projectListChanged`, with no access change.
   */
  historicalBranchFixture: protectedProcedure
    .input(
      z.discriminatedUnion("kind", [
        z.strictObject({ kind: z.literal("shape"), projectId: z.string().min(1) }),
        z.strictObject({
          kind: z.literal("pin"),
          saveBase: z.boolean().optional(),
          execution: z
            .strictObject({ agentId: z.number().int().positive(), branch: z.string().min(1) })
            .optional(),
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          repoUrl: z.url(),
          gitProvider: z.enum(gitProviderEnum),
          forgeRepoId: z.string().min(1),
        }),
        z.strictObject({
          kind: z.literal("push"),
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          branch: z.string().min(1),
          sha: z.string().regex(/^[0-9a-f]{40}$/),
          origin: z.enum(gitPushRequestOrigins),
          event: z.enum(["none", "v35", "ssh", "legacy"]),
          staleUrl: z.url().optional(),
        }),
        z.strictObject({
          kind: z.literal("sibling-default"),
          convert: z.boolean().optional(),
          projectId: z.string().min(1),
          repoUrl: z.url(),
          forgeRepoId: z.string().min(1),
        }),
        z.strictObject({
          kind: z.literal("replace"),
          projectId: z.string().min(1),
          remoteId: z.string().min(1),
          forgeRepoId: z.string().min(1),
        }),
        z.strictObject({
          kind: z.literal("retire"),
          projectId: z.string().min(1),
          remoteId: z.string().min(1),
        }),
        z.strictObject({ kind: z.literal("access-signal"), projectId: z.string().min(1) }),
      ]),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const owner = { accountId: project.accountId, projectId: project.id };
      const ownedTask = async (taskId: string) => {
        const [task] = await ctx.db
          .select({ remoteId: tasks.remoteId })
          .from(tasks)
          .where(and(eq(tasks.id, taskId), eq(tasks.projectId, project.id)))
          .limit(1);
        if (!task) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
        return task;
      };
      const pinnedRemote = async (remoteId: string | null) => {
        const remote = remoteId
          ? await readProjectRemote(ctx.db, { ...owner, id: remoteId })
          : null;
        if (remote?.state !== "attached" || !remote.forgeRepoId) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "No attached pinned remote",
          });
        }
        return { ...remote, forgeRepoId: remote.forgeRepoId };
      };

      switch (input.kind) {
        case "shape": {
          const remotes = await ctx.db
            .select({
              state: projectGitRemotes.state,
              isDefault: projectGitRemotes.isDefault,
              repoUrl: projectGitRemotes.repoUrl,
              defaultBranch: projectGitRemotes.defaultBranch,
            })
            .from(projectGitRemotes)
            .where(eq(projectGitRemotes.projectId, project.id));
          const selected = remotes.find((remote) => remote.isDefault);
          return {
            repoUrl: selected?.repoUrl ?? null,
            defaultBranch: selected?.defaultBranch ?? null,
            remotes,
          };
        }
        case "pin": {
          await ownedTask(input.taskId);
          const remoteId = await ctx.db.transaction(async (tx) => {
            const coordinates = repositoryCoordinates(input.repoUrl);
            const [existing] = await tx
              .select({ id: projectGitRemotes.id, defaultBranch: projectGitRemotes.defaultBranch })
              .from(projectGitRemotes)
              .where(
                and(
                  eq(projectGitRemotes.projectId, project.id),
                  eq(projectGitRemotes.state, "attached"),
                  eq(projectGitRemotes.origin, coordinates.origin),
                  eq(projectGitRemotes.forgeRepoId, input.forgeRepoId),
                ),
              )
              .limit(1);
            const remote =
              existing ??
              (await insertProjectRemote(tx, {
                ...owner,
                name: `pin-${input.forgeRepoId}`,
                repoUrl: input.repoUrl,
                gitProvider: input.gitProvider,
                origin: coordinates.origin,
                forgeRepoId: input.forgeRepoId,
                defaultBranch: "main",
                state: "attached",
              }));
            const { id, defaultBranch } = remote;
            await tx
              .update(tasks)
              .set({
                remoteId: id,
                ...(input.saveBase ? { baseBranch: defaultBranch, deliveryCode: "required" } : {}),
              })
              .where(eq(tasks.id, input.taskId));
            if (input.execution) {
              await tx
                .update(agents)
                .set({
                  executionProjectId: project.id,
                  branchName: input.execution.branch,
                  executionRepo: {
                    kind: "git",
                    projectId: project.id,
                    readOnly: false,
                    gitProvider: input.gitProvider,
                    defaultBranch: defaultBranch,
                    repoUrl: input.repoUrl,
                    effectiveRepoUrl: input.repoUrl,
                    verifiedOwner: {
                      provider: input.gitProvider,
                      forgeOrigin: coordinates.origin,
                      repositoryId: input.forgeRepoId,
                    },
                  },
                })
                .where(
                  and(eq(agents.taskId, input.taskId), eq(agents.id, input.execution.agentId)),
                );
            }
            return id;
          });
          return { remoteId };
        }
        case "push": {
          const task = await ownedTask(input.taskId);
          const remote = await pinnedRemote(task.remoteId);
          const [coordinator] = await ctx.db
            .select({ id: agents.id })
            .from(agents)
            .where(and(eq(agents.taskId, input.taskId), eq(agents.wireName, "coordinator")))
            .limit(1);
          if (!coordinator) {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: "Task has no coordinator",
            });
          }
          const source = frozenForgeSource({
            provider: remote.gitProvider,
            repoUrl: remote.repoUrl,
            forgeRepoId: remote.forgeRepoId,
          });
          if (!source) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "No source" });
          const postcommit: FrozenResultInvalidationPostcommitCollector = [];
          const boundary = productionTaskEntityMutationBoundary(ctx.db);
          const committed = await ctx.db.transaction(async (tx) => {
            const reservation = await reserveArtifactInsert(tx, {
              projectId: project.id,
              taskId: input.taskId,
            });
            const row = await insertArtifact(
              tx,
              {
                id: ulid(),
                taskId: input.taskId,
                agentId: coordinator.id,
                type: "branch-pushed",
                title: input.branch,
                refData: withPrArtifactRepository(
                  { sha: input.sha, branch: input.branch, message: `Pushed ${input.branch}` },
                  source,
                ),
              },
              { reservation, resultInvalidationPostcommit: postcommit },
            );
            // Completed at the artifact's own instant, read from the same DB clock.
            await tx.insert(gitPushRequests).values({
              id: ulid(),
              taskId: input.taskId,
              projectId: project.id,
              runtimeId: "fixture-runtime",
              coordinatorAgentId: coordinator.id,
              repoUrl: remote.repoUrl,
              forgeRepoId: remote.forgeRepoId,
              gitProvider: remote.gitProvider,
              defaultBranch: remote.defaultBranch,
              branch: input.branch,
              origin: input.origin,
              timeoutSeconds: 60,
              deadlineAt: row.createdAt,
              state: "succeeded",
              completedAt: row.createdAt,
              headSha: input.sha,
            });
            const publication = postcommit.length
              ? null
              : await boundary.captureCommittedBatchInTransaction(tx, [
                  { taskId: input.taskId, sources: ["artifacts"] },
                ]);
            return { row, publication };
          });
          if (committed.publication) {
            await boundary.settle(Promise.resolve(committed.publication), [input.taskId]);
          } else {
            await flushFrozenResultInvalidationPostcommit(ctx.db, postcommit);
          }
          const url =
            input.staleUrl ?? branchUrlFor(remote.gitProvider, remote.repoUrl, input.branch);
          const event =
            input.event === "none"
              ? undefined
              : await appendTaskEvent(ctx.db, {
                  taskId: input.taskId,
                  agentId: coordinator.id,
                  eventType: "ArtifactCreated",
                  source: "system",
                  payload: {
                    type: "ArtifactCreated",
                    artifactType: "branch-pushed",
                    title: input.branch,
                    ...(input.event === "ssh" ? {} : { url }),
                    ...(input.event === "legacy" ? {} : { artifactId: committed.row.id }),
                  },
                });
          return { artifactId: committed.row.id, eventId: event?.id ?? null };
        }
        case "sibling-default": {
          const coordinates = repositoryCoordinates(input.repoUrl);
          const previous = await defaultProjectRemote(ctx.db, owner);
          await ctx.db.transaction(async (tx) => {
            const sibling = await insertProjectRemote(tx, {
              ...owner,
              name: `sibling-${input.forgeRepoId}`,
              repoUrl: input.repoUrl,
              gitProvider: coordinates.gitProvider,
              origin: coordinates.origin,
              forgeRepoId: input.forgeRepoId,
              defaultBranch: previous?.defaultBranch ?? "main",
              state: "attached",
            });
            await setDefaultProjectRemote(tx, { ...owner, id: sibling.id });
            if (input.convert) {
              await tx
                .update(projectGitRemotes)
                .set({ defaultBranch: "new-base" })
                .where(eq(projectGitRemotes.projectId, project.id));
            }
          });
          await publishProjectChanged(ctx.db, project.id);
          return { ok: true };
        }
        case "replace": {
          const remote = await pinnedRemote(input.remoteId);
          const replacement = await ctx.db.transaction(async (tx) => {
            const target = { ...owner, id: remote.id };
            await retireProjectRemote(tx, target, "retiring");
            await retireProjectRemote(tx, target, "retired");
            return insertProjectRemote(tx, {
              ...owner,
              name: remote.name,
              repoUrl: remote.repoUrl,
              gitProvider: remote.gitProvider,
              origin: remote.origin,
              forgeRepoId: input.forgeRepoId,
              defaultBranch: remote.defaultBranch,
              state: "attached",
            });
          });
          await publishProjectChanged(ctx.db, project.id);
          return { remoteId: replacement.id };
        }
        case "retire": {
          const remote = await pinnedRemote(input.remoteId);
          await ctx.db.transaction(async (tx) => {
            const target = { ...owner, id: remote.id };
            await retireProjectRemote(tx, target, "retiring");
            await retireProjectRemote(tx, target, "retired");
          });
          await publishProjectChanged(ctx.db, project.id);
          return { ok: true };
        }
        case "access-signal": {
          await publishProjectListChanged(ctx.db, project.accountId);
          return { ok: true };
        }
      }
    }),

  /**
   * One artifact through the production insert, so it carries the project id
   * and the project-local `seq` the canonical ref addresses.
   *
   * Every other artifact fixture here writes the row directly and leaves both
   * null. That is enough for a task-scoped drawer and useless to a
   * canonical artifact ref, which resolves by project and seq.
   */
  injectSeqArtifact: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        title: z.string().min(1),
        markdown: z
          .string()
          .max(64 * 1024)
          .optional(),
        /** Base64 PNG bytes stored as a `screenshot` artifact. */
        png: z
          .string()
          .max(4 * 1024 * 1024)
          .optional(),
        /** A `task` artifact naming this child, as coordinator `create_task` writes. */
        childTask: z
          .object({ id: z.string().min(1), number: z.number().int().positive() })
          .optional(),
        /** Also append the `ArtifactCreated` transcript row that renders its chip. */
        transcript: z.boolean().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select({ projectId: tasks.projectId })
        .from(tasks)
        .where(eq(tasks.id, input.taskId))
        .limit(1);
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      const [agent] = await ctx.db
        .select({ id: agents.id })
        .from(agents)
        .where(eq(agents.taskId, input.taskId))
        .limit(1);
      if (!agent) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "task has no agent to attribute the artifact to",
        });
      }
      const artifactId = ulid();
      const file =
        input.png !== undefined
          ? {
              type: "screenshot" as const,
              filename: "fixture.png",
              mimeType: "image/png",
              bytes: Buffer.from(input.png, "base64"),
            }
          : input.markdown !== undefined
            ? {
                type: "markdown" as const,
                filename: "notes.md",
                mimeType: "application/octet-stream",
                bytes: Buffer.from(input.markdown, "utf8"),
              }
            : null;
      const prepared = file ? await prepareArtifactBlob(ctx.db, file) : null;
      const resultInvalidationPostcommit: FrozenResultInvalidationPostcommitCollector = [];
      const boundary = productionTaskEntityMutationBoundary(ctx.db);
      try {
        const committed = await ctx.db.transaction(async (tx) => {
          const reservation = await reserveArtifactInsert(tx, {
            projectId: input.projectId,
            taskId: input.taskId,
          });
          if (prepared) await lockPendingBlob(tx, prepared.blobId);
          const inserted = await insertArtifact(
            tx,
            {
              id: artifactId,
              taskId: input.taskId,
              agentId: agent.id,
              type: input.childTask ? "task" : (file?.type ?? "file"),
              title: input.title,
              blobId: prepared?.blobId,
              refData: input.childTask
                ? { child_task_number: input.childTask.number, child_task_id: input.childTask.id }
                : file
                  ? { filename: file.filename, mimeType: file.mimeType }
                  : {},
            },
            { reservation, resultInvalidationPostcommit },
          );
          if (prepared) await publishBlob(tx, prepared.blobId, prepared.stored);
          const publication = resultInvalidationPostcommit.length
            ? null
            : await boundary.captureCommittedBatchInTransaction(tx, [
                { taskId: input.taskId, sources: ["artifacts"] },
              ]);
          return { row: inserted, publication };
        });
        if (committed.publication) {
          await boundary.settle(Promise.resolve(committed.publication), [input.taskId]);
        } else {
          await flushFrozenResultInvalidationPostcommit(ctx.db, resultInvalidationPostcommit);
        }
        if (input.transcript)
          await appendTaskEvent(ctx.db, {
            taskId: input.taskId,
            agentId: agent.id,
            eventType: "ArtifactCreated",
            source: "system",
            payload: {
              type: "ArtifactCreated",
              artifactType: committed.row.type,
              title: input.title,
              artifactId: committed.row.id,
            },
          });
        return { artifactId: committed.row.id, seq: committed.row.seq };
      } finally {
        if (prepared) await abandonBlob(ctx.db, prepared.blobId).catch(() => undefined);
      }
    }),

  /**
   * Insert a `type='commit'` artifact plus the `ArtifactCreated` transcript row
   * that links to it, bypassing the runtime's `CommitDetected` signal.
   *
   * The insert advances the task version and publishes its change frame like
   * the runtime path does, so a page that opens later sees the version move.
   *
   * Both halves are required: the artifact is what `task.getArtifact` reads
   * when the drawer opens, and the event row is the only thing in the
   * transcript a person can click to open it.
   *
   * `refData` carries the widened per-file shape (`kind`, `oldPath`,
   * `additions`, `deletions`) — the fields the manifest renders. A fixture that
   * omitted them would pass while the schema silently stripped them, which is
   * exactly the failure this shape exists to prevent.
   */
  injectCommitArtifact: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        sha: z.string().min(7).max(64),
        branch: z.string().min(1),
        message: z.string().min(1),
        changedFiles: z
          .array(
            z.object({
              path: z.string().min(1),
              kind: z.enum(["added", "modified", "deleted", "renamed", "copied", "type_changed"]),
              oldPath: z.string().optional(),
              additions: z.number().int().nonnegative().default(0),
              deletions: z.number().int().nonnegative().default(0),
            }),
          )
          .max(200),
        agentId: z.number().int().positive().optional(),
        /**
         * The runtime dropped every diff body: the change was past its TOTAL
         * cap and only the file list survived. Seedable because it is what a
         * big task looks like, and the review surface has a whole branch for
         * it that no runtime-free fixture could otherwise reach.
         */
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const trows = await ctx.db.select().from(tasks).where(eq(tasks.id, input.taskId)).limit(1);
      const task = trows[0];
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }

      let agentId = input.agentId ?? null;
      if (agentId == null) {
        const existing = await ctx.db
          .select({ id: agents.id })
          .from(agents)
          .where(eq(agents.taskId, input.taskId))
          .limit(1);
        agentId = existing[0]?.id ?? null;
      }
      if (agentId == null) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "task has no agent to attribute the commit to",
        });
      }

      // An agent that produced a commit on `branch` is ON that branch. The
      // stub agent minted by `injectWorktreeChanged` carries an empty
      // `branchName`, and scope `task` reads exactly that field to decide
      // whether it can serve — so leaving it empty seeds a state the runtime
      // never produces.
      await ctx.db
        .update(agents)
        .set({ branchName: input.branch })
        .where(and(eq(agents.id, agentId), eq(agents.branchName, "")));

      const artifactId = ulid();
      const boundary = productionTaskEntityMutationBoundary(ctx.db);
      await boundary.settle(
        ctx.db.transaction((tx) =>
          boundary.mutateInTransaction(tx, input.taskId, async (ownerTx) => {
            const serial = await allocateProjectArtifactSerial(ownerTx, input.taskId);
            await ownerTx.insert(artifacts).values({
              ...serial,
              id: artifactId,
              taskId: input.taskId,
              agentId,
              type: "commit",
              title: input.message,
              refData: {
                sha: input.sha,
                branch: input.branch,
                message: input.message,
                changedFiles: input.changedFiles,
              },
            });
            return {
              value: undefined,
              sources: ["artifacts" as const, "artifacts.detail" as const],
            };
          }),
        ),
        [input.taskId],
      );
      await appendTaskEvent(ctx.db, {
        taskId: input.taskId,
        agentId,
        eventType: "ArtifactCreated",
        source: "system",
        payload: {
          type: "ArtifactCreated",
          artifactType: "commit",
          title: input.message,
          subtitle: input.branch,
          artifactId,
        },
      });
      return { artifactId, agentId };
    }),

  /**
   * Withdraw (or revive) one of the task's commit artifacts the way the branch
   * reconcile does: toggle `refData.rewriteRetired` through the task entity
   * mutation boundary, which allocates a task version and publishes the
   * `artifacts` sources, so a mounted task page refetches its artifact slice.
   */
  setCommitArtifactWithdrawn: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          artifactId: z.string().min(1),
          withdrawn: z.boolean(),
          sha: z
            .string()
            .regex(/^[a-f0-9]{40}$/)
            .optional(),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select({ projectId: tasks.projectId })
        .from(tasks)
        .where(eq(tasks.id, input.taskId))
        .limit(1);
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      const boundary = productionTaskEntityMutationBoundary(ctx.db);
      await boundary.settle(
        ctx.db.transaction((tx) =>
          boundary.mutateInTransaction(tx, input.taskId, async (ownerTx) => {
            const updated = await ownerTx
              .update(artifacts)
              .set({
                refData: input.sha
                  ? sql`jsonb_set(${artifacts.refData},'{sha}',to_jsonb(${input.sha}::text))`
                  : input.withdrawn
                    ? sql`${artifacts.refData} || '{"rewriteRetired": true}'::jsonb`
                    : sql`${artifacts.refData} - 'rewriteRetired'`,
              })
              .where(
                and(
                  eq(artifacts.id, input.artifactId),
                  eq(artifacts.taskId, input.taskId),
                  eq(artifacts.type, "commit"),
                ),
              )
              .returning({ id: artifacts.id });
            if (updated.length === 0) {
              throw new TRPCError({ code: "NOT_FOUND", message: "Commit artifact not found" });
            }
            return {
              value: undefined,
              sources: ["artifacts" as const, "artifacts.detail" as const],
            };
          }),
        ),
        [input.taskId],
      );
      return { ok: true as const };
    }),

  /**
   * Insert a synthetic `WorktreeChanged` event directly into `events`,
   * bypassing the runtime — populates the right sidebar's "Changes" list
   * (`app-sidebar-right.tsx`) without a live agent. `dirty:true` + a
   * non-empty `changedFiles` + `source:"runtime"` are REQUIRED: the client's
   * `latestWorktreeChangedFromUiEvents` fold skips non-runtime events, and
   * treats `dirty:false`/empty-files as "clean" (renders nothing).
   *
   * Unlike `injectPrArtifact`, the attributed agent is NOT arbitrary: the
   * sidebar's `worktreeAgentId` defaults to `coordinatorAgentId` — the agent
   * whose `roleId === workflow.coordinatorRoleId` — and the fold hard-filters
   * on the event row's numeric `agentId`. An event attributed to an unrelated
   * agent silently renders nothing (the panel just doesn't appear), so we
   * resolve/mint the agent under the task's workflow coordinator role by
   * default rather than reusing "any agent on the task". Pass `agentId` to
   * attribute it elsewhere on purpose (e.g. exercising the chat's per-agent
   * filter).
   */
  injectWorktreeChanged: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        changedFiles: z
          .array(
            z.object({
              path: z.string().min(1),
              kind: z.enum(changedFileKindEnum).default("modified"),
              additions: z.number().int().nonnegative(),
              deletions: z.number().int().nonnegative(),
              oldPath: z.string().min(1).optional(),
              // Explicit override; otherwise a minimal stub is generated (see
              // `stubChangedFileDiff` — badges render off `kind`, not this).
              diff: z.string().optional(),
              truncated: z.boolean().optional(),
              binary: z.boolean().optional(),
            }),
          )
          .min(1),
        summaryOnly: z.boolean().optional(),
        agentId: z.number().int().positive().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const trows = await ctx.db.select().from(tasks).where(eq(tasks.id, input.taskId)).limit(1);
      const task = trows[0];
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }

      // Resolve the agent to attribute the event to: given → existing agent
      // under the task's workflow coordinator role → mint one under that role.
      let agentId = input.agentId ?? null;
      if (agentId == null) {
        if (!task.workflowId) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "task has no workflow — cannot resolve its coordinator role; pass agentId explicitly",
          });
        }
        const wfRows = await ctx.db
          .select({ coordinatorRoleId: workflows.coordinatorRoleId })
          .from(workflows)
          .where(eq(workflows.id, task.workflowId))
          .limit(1);
        const coordinatorRoleId = wfRows[0]?.coordinatorRoleId;
        if (coordinatorRoleId == null) {
          throw new TRPCError({ code: "NOT_FOUND", message: "workflow not found" });
        }
        const existing = await ctx.db
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.taskId, input.taskId), eq(agents.roleId, coordinatorRoleId)))
          .limit(1);
        agentId = existing[0]?.id ?? null;
        if (agentId == null) {
          const roleRows = await ctx.db
            .select({ agent: roles.agent })
            .from(roles)
            .where(eq(roles.id, coordinatorRoleId))
            .limit(1);
          const agentConfig: AgentConfig = roleRows[0]?.agent ?? E2E_AGENT_CONFIG;
          const inserted = await ctx.db
            .insert(agents)
            .values({
              taskId: input.taskId,
              roleId: coordinatorRoleId,
              state: "idle",
              agentConfig,
              worktreePath: "",
              branchName: "",
              // What `startTask` writes for a coordinator. A decorated name
              // seeds a row that `getCoordinatorAgentForTask` — which matches
              // on (task_id, wire_name) — cannot find. The key is per-task, so
              // it needs no suffix.
              wireName: "coordinator",
              instanceIndex: 1,
              source: "runtime",
            })
            .returning();
          agentId = inserted[0]?.id ?? null;
          if (agentId == null) {
            throw new TRPCError({
              code: "INTERNAL_SERVER_ERROR",
              message: "agent insert returned no row",
            });
          }
        }
      }

      const changedFiles = input.changedFiles.map((f) => ({
        path: f.path,
        diff: f.diff ?? stubChangedFileDiff(f.kind, f.path, f.oldPath),
        additions: f.additions,
        deletions: f.deletions,
        kind: f.kind,
        ...(f.oldPath !== undefined && { oldPath: f.oldPath }),
        ...(f.truncated !== undefined && { truncated: f.truncated }),
        ...(f.binary !== undefined && { binary: f.binary }),
      }));

      await appendTaskEvent(ctx.db, {
        taskId: input.taskId,
        agentId,
        eventType: "WorktreeChanged",
        source: "runtime",
        payload: {
          type: "WorktreeChanged",
          agentId: String(agentId),
          dirty: true,
          changedFiles,
          uncommittedOnly: true,
          ...(input.summaryOnly !== undefined && { summaryOnly: input.summaryOnly }),
        },
      });

      return { agentId };
    }),

  /** Run one bounded Slack lane under the authenticated two-key fixture gate. */
  runSlackDueWorkLane: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          lane: z.enum(SLACK_DUE_WORK_LANES),
          limit: z.number().int().min(1).max(32).optional(),
          now: z.iso.datetime().optional(),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      return {
        handled: await runSlackDueWorkOnce(ctx.db, input.lane, {
          limit: input.limit,
          now: input.now ? new Date(input.now) : undefined,
        }),
      };
    }),

  /** Seed the provider's production built-ins for an exact authorized binding. */
  seedIntegrationRoutingLoops: protectedProcedure
    .input(z.strictObject({ projectId: z.string().min(1), integrationId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      const binding = await loadSlackBindingWorkspaceProjection(ctx.db, {
        accountId: project.accountId,
        projectId: project.id,
        bindingId: input.integrationId,
      });
      if (!binding)
        throw new TRPCError({ code: "NOT_FOUND", message: "Fixture binding not found" });
      await withRoutingMetadataRetry(() =>
        ctx.db.transaction(async (tx) => {
          const provider = getIntegrationProvider("slack");
          if (!provider.seedLoops)
            throw new TRPCError({ code: "NOT_FOUND", message: "Fixture seed unavailable" });
          const target = {
            connection: {
              accountId: project.accountId,
              provider: "slack",
              connectionKey: binding.accountIntegrationId,
            },
            projectId: project.id,
            createdBy: ctx.session.user.id,
          };
          await prepareLoopSeed(tx, target);
          await provider.seedLoops(tx, target);
        }),
      );
      return { seeded: true };
    }),

  /**
   * Observe installed live routing, not durable runtime presence. `ready` is
   * whether that session has finished its ready snapshot, which is when
   * commands start dispatching to it.
   */
  runtimeRoutingSession: protectedProcedure
    .input(z.strictObject({ projectId: z.string().min(1), runtimeId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      assertNestedRuntimeE2eGate();
      await assertE2eRuntimeAccess(ctx.db, ctx.session.user.id, input);
      const connectionId = authorityForRuntime(input.runtimeId)?.connectionId ?? null;
      const ready =
        connectionId !== null &&
        readyRuntimeSessions().some(
          (session) =>
            session.runtimeId === input.runtimeId && session.connectionId === connectionId,
        );
      // Startup safety and the agent data sweep both claim the runtime row needed by hook dispatch.
      const [runtime] = await ctx.db
        .select({
          agentDataSweepFinished: sql<boolean>`${runtimes.worktreeSweepDueAt} > now()`,
          safetyReady: sql<boolean>`${runtimes.claimToken} is null and (${runtimes.safetyCheckAt} is null or ${runtimes.safetyCheckAt} > now())`,
        })
        .from(runtimes)
        .where(eq(runtimes.id, input.runtimeId));
      return {
        connectionId,
        ready,
        hookDispatchReady:
          runtime?.safetyReady === true &&
          (process.env.WORKTREE_SWEEP_DISABLED === "true" || runtime.agentDataSweepFinished),
      };
    }),

  /** The hosting layer's quiet-runtime sleep, for a runtime the caller may use in the project. */
  markRuntimeIdle: protectedProcedure
    .input(z.strictObject({ projectId: z.string().min(1), runtimeId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      await assertE2eRuntimeAccess(ctx.db, ctx.session.user.id, input);
      return {
        marked: await ctx.db.transaction((tx) => markRuntimeIdleIfQuiet(tx, input.runtimeId)),
      };
    }),

  /** The hosting layer's wake and sleep predicates for one runtime. */
  runtimeDueWork: protectedProcedure
    .input(z.strictObject({ projectId: z.string().min(1), runtimeId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      await assertE2eRuntimeAccess(ctx.db, ctx.session.user.id, input);
      return {
        hasDueWork: await hasRuntimeDueWork(ctx.db, input.runtimeId),
        quiet: await isRuntimeQuiet(ctx.db, input.runtimeId),
      };
    }),

  setSlackFakeChannelMembers: protectedProcedure
    .input(
      z.strictObject({
        projectId: z.string().min(1),
        integrationId: z.string().min(1),
        channel: z.string().min(1).max(64),
        members: z.array(z.string().min(1).max(64)).max(16),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      const binding = await loadSlackBindingWorkspaceProjection(ctx.db, {
        accountId: project.accountId,
        projectId: project.id,
        bindingId: input.integrationId,
      });
      if (!binding)
        throw new TRPCError({ code: "NOT_FOUND", message: "Fixture binding not found" });
      registerEnvGatedSlackFakeBinding(binding.bindingId, binding.accountIntegrationId);
      setEnvGatedSlackChannelMembers(binding.accountIntegrationId, input.channel, input.members);
      return { configured: true };
    }),

  /** Payload-free diagnostics for a known public fixture occurrence on this binding. */
  getSlackPublicIngressFixtureState: protectedProcedure
    .input(
      z.strictObject({
        projectId: z.string().min(1),
        integrationId: z.string().min(1),
        channel: z.string().min(1),
        threadTs: z.string().min(1),
        messageTs: z.string().min(1).optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      const binding = await loadSlackBindingWorkspaceProjection(ctx.db, {
        accountId: project.accountId,
        projectId: project.id,
        bindingId: input.integrationId,
      });
      if (!binding)
        throw new TRPCError({ code: "NOT_FOUND", message: "Fixture binding not found" });
      const rows = await ctx.db
        .select({
          status: integrationInboxDeliveries.status,
          decision: integrationInboxDeliveries.decision,
          reason: integrationInboxDeliveries.reason,
          taskId: integrationInboxDeliveries.taskId,
          prepared: sql<boolean>`${integrationInboxDeliveries.preparedOccurrence} is not null`,
        })
        .from(integrationInboxDeliveries)
        .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
        .where(
          and(
            eq(integrationInbox.accountId, project.accountId),
            eq(integrationInbox.connectionKey, binding.accountIntegrationId),
            eq(integrationInboxDeliveries.createProjectId, project.id),
            sql`${integrationInbox.payload}->>'channelId' = ${input.channel}`,
            sql`${integrationInbox.payload}->>'threadTs' = ${input.threadTs}`,
            input.messageTs
              ? sql`${integrationInbox.payload}->>'ts' = ${input.messageTs}`
              : undefined,
          ),
        )
        .orderBy(desc(integrationInboxDeliveries.admittedAt))
        .limit(8);
      return rows.map((row) => ({
        ...row,
        reason: row.reason && /^[a-z][a-z0-9_]{0,95}$/.test(row.reason) ? row.reason : null,
      }));
    }),

  getSlackCoreRenderedControls: protectedProcedure
    .input(
      z.strictObject({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        integrationId: z.string().min(1),
      }),
    )
    .query(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      const state = await inspectSlackCoreControls(ctx.db, {
        ...input,
        accountId: project.accountId,
        userId: ctx.session.user.id,
      });
      if (!state) throw new TRPCError({ code: "NOT_FOUND", message: "Fixture channel not found" });
      return state;
    }),

  slackRootPostFault: protectedProcedure
    .input(
      z.strictObject({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        integrationId: z.string().min(1),
        channelId: z.uuid(),
        kind: z.enum(["root", "agent_post"]).default("root"),
        mode: z.enum(["hold_response", "lose_response"]).nullable().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      const owned = await readCoreFixtureChannels(ctx.db, {
        ...input,
        accountId: project.accountId,
        userId: ctx.session.user.id,
      });
      const channel = owned?.channels.find(
        (channel) => channel.id === input.channelId && channel.provider === "slack",
      );
      if (!owned || !channel || typeof channel.coordinates.channel !== "string")
        throw new TRPCError({ code: "NOT_FOUND", message: "Owned Slack channel not found" });
      if (
        input.mode &&
        input.kind === "agent_post" &&
        (channel.status !== "active" ||
          !channel.coordinates.thread_ts ||
          owned.binding.disabledAt ||
          owned.binding.teardownPendingAt)
      )
        throw new TRPCError({
          code: "CONFLICT",
          message: "Agent post fixture requires a live owned thread",
        });
      if (input.mode && input.kind === "root" && channel.coordinates.thread_ts)
        throw new TRPCError({
          code: "CONFLICT",
          message: "Root fixture requires an unmaterialized channel",
        });
      return controlEnvGatedSlackRootPostFault(
        owned.binding.accountIntegrationId,
        input.kind === "agent_post" ? `${channel.id}:agent-post` : channel.id,
        input.mode === undefined
          ? undefined
          : input.mode === null
            ? null
            : {
                channel: channel.coordinates.channel,
                mode: input.mode,
                readScope: input.kind === "agent_post" ? "reconcile" : "all",
                matches: async (marker) => {
                  const [op] = await ctx.db
                    .select({ id: integrationOutbox.id })
                    .from(integrationOutbox)
                    .innerJoin(taskChannels, eq(taskChannels.id, integrationOutbox.channelId))
                    .where(
                      and(
                        eq(taskChannels.rootGeneration, channel.rootGeneration),
                        input.kind === "agent_post" ? eq(taskChannels.status, "active") : undefined,
                        eq(integrationOutbox.accountId, project.accountId),
                        eq(integrationOutbox.projectId, project.id),
                        eq(integrationOutbox.taskId, input.taskId),
                        eq(integrationOutbox.channelId, channel.id),
                        input.kind === "root"
                          ? eq(integrationOutbox.rootGeneration, channel.rootGeneration)
                          : or(
                              eq(integrationOutbox.rootGeneration, channel.rootGeneration),
                              and(
                                isNull(integrationOutbox.rootGeneration),
                                sql`${integrationOutbox.destination}->'coordinates'->>'channel' = ${channel.coordinates.channel}`,
                                sql`${integrationOutbox.destination}->'coordinates'->>'thread_ts' = ${channel.coordinates.thread_ts ?? null}`,
                                sql`${taskChannels.coordinates}->>'thread_ts' = ${channel.coordinates.thread_ts ?? null}`,
                              ),
                            ),
                        eq(integrationOutbox.op, input.kind === "root" ? "create_root" : "post"),
                        input.kind === "agent_post"
                          ? sql`${integrationOutbox.actor}->>'kind' = 'agent'`
                          : undefined,
                        sql`coalesce(${integrationOutbox.marker}, ${integrationOutbox.idempotencyKey}) = ${marker}`,
                        eq(integrationOutbox.status, "sending"),
                      ),
                    );
                  return Boolean(op);
                },
              },
      );
    }),

  reconcileSlackOutboxFixture: protectedProcedure
    .input(
      z.strictObject({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        integrationId: z.string().min(1),
        opId: z.uuid(),
        now: z.iso.datetime(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      const owned = await readCoreFixtureChannels(ctx.db, {
        ...input,
        accountId: project.accountId,
        userId: ctx.session.user.id,
      });
      const [op] = await ctx.db
        .select()
        .from(integrationOutbox)
        .where(
          and(
            eq(integrationOutbox.id, input.opId),
            eq(integrationOutbox.taskId, input.taskId),
            eq(integrationOutbox.projectId, project.id),
            eq(integrationOutbox.accountId, project.accountId),
          ),
        );
      if (
        !owned ||
        !op ||
        !owned.channels.some(
          (channel) => channel.id === op.channelId && channel.provider === "slack",
        )
      )
        throw new TRPCError({ code: "NOT_FOUND", message: "Owned Slack operation not found" });
      const job = createIntegrationOutboxReconcileJob(ctx.db, op.id);
      const claimed = await job.claim(ctx.db, { limit: 1, now: new Date(input.now) });
      for (const item of claimed) await job.run(item);
      return { handled: claimed.length };
    }),

  slackOutboxPostFault: protectedProcedure
    .input(
      z.strictObject({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        integrationId: z.string().min(1),
        opId: z.uuid(),
        mode: z.enum(["hold_response", "lose_response"]).nullable().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      const owned = await readCoreFixtureChannels(ctx.db, {
        ...input,
        accountId: project.accountId,
        userId: ctx.session.user.id,
      });
      const [op] = await ctx.db
        .select()
        .from(integrationOutbox)
        .where(
          and(
            eq(integrationOutbox.id, input.opId),
            eq(integrationOutbox.taskId, input.taskId),
            eq(integrationOutbox.projectId, project.id),
            eq(integrationOutbox.accountId, project.accountId),
          ),
        );
      if (
        !owned ||
        !op ||
        !owned.channels.some(
          (channel) => channel.id === op.channelId && channel.provider === "slack",
        ) ||
        !op.marker
      )
        throw new TRPCError({ code: "NOT_FOUND", message: "Owned Slack operation not found" });
      if (input.mode && op.status !== "pending")
        throw new TRPCError({
          code: "CONFLICT",
          message: "Post fault requires a pending operation",
        });
      return controlEnvGatedSlackPostFault(
        owned.binding.accountIntegrationId,
        op.marker,
        input.mode,
      );
    }),

  loseSlackResultCreateResponse: protectedProcedure
    .input(
      z.strictObject({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        integrationId: z.string().min(1),
        channelId: z.uuid(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      const owned = await readCoreFixtureChannels(ctx.db, {
        ...input,
        accountId: project.accountId,
        userId: ctx.session.user.id,
      });
      const channel = owned?.channels.find((row) => row.id === input.channelId);
      if (!owned || !channel || typeof channel.coordinates.channel !== "string")
        throw new TRPCError({ code: "NOT_FOUND", message: "Fixture channel not found" });
      controlEnvGatedSlackResultCreate(
        owned.binding.accountIntegrationId,
        channel.coordinates.channel,
        typeof channel.coordinates.thread_ts === "string" ? channel.coordinates.thread_ts : null,
      );
      return { armed: true };
    }),

  /** Run the production Slack Result card scheduler under the two-key E2E gate. */
  runSlackResultCardPass: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        limit: z.number().int().min(1).max(32).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      let reconciled = 0,
        dispatched = 0;
      const reconcile = createIntegrationOutboxReconcileJob(ctx.db);
      for (const item of await reconcile.claim(ctx.db, { limit: input.limit ?? 8 })) {
        await reconcile.run(item);
        reconciled += 1;
      }
      const dispatch = createIntegrationOutboxDispatchJob(ctx.db);
      for (let pass = 0; pass < 4 && dispatched < (input.limit ?? 8); pass += 1) {
        const items = await dispatch.claim(ctx.db, { limit: (input.limit ?? 8) - dispatched });
        if (!items.length) break;
        for (const item of items) {
          await dispatch.run(item);
          dispatched += 1;
        }
      }
      return { reconciled, dispatched };
    }),

  /** Allowlisted Result card rows and recorded Work Object messages for the Slack Result card spec. */
  getSlackResultCardState: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        integrationId: z.string().min(1),
      }),
    )
    .query(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      const state = await inspectSlackResultCardE2eState(ctx.db, {
        ...input,
        accountId: project.accountId,
        userId: ctx.session.user.id,
      });
      if (!state) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Slack Result task not found" });
      }
      return state;
    }),

  /**
   * Mint a Slack review capability for the Result card of the task's newest
   * attempt on this binding, as `entity_details_requested` will. Returns the
   * embed path only; the public origin is the fixed E2E one.
   */
  mintSlackReviewCapability: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          integrationId: z.string().min(1),
          taskId: z.string().min(1),
          slackUserId: z.string().min(1).max(64),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      const [binding] = await ctx.db
        .select()
        .from(projectIntegrations)
        .where(
          and(
            eq(projectIntegrations.id, input.integrationId),
            eq(projectIntegrations.projectId, input.projectId),
            eq(projectIntegrations.accountId, project.accountId),
          ),
        );
      if (!binding?.accountIntegrationId)
        throw new TRPCError({ code: "NOT_FOUND", message: "Slack binding not found" });
      const card = await findSlackResultCardForE2e(ctx.db, {
        projectId: input.projectId,
        taskId: input.taskId,
        installationId: binding.accountIntegrationId,
      });
      if (!card) throw new TRPCError({ code: "NOT_FOUND", message: "Result card not found" });
      const integration = await loadSlackAccountIntegration(ctx.db, binding.accountIntegrationId);
      if (integration?.accountId !== project.accountId)
        throw new TRPCError({ code: "NOT_FOUND", message: "Slack installation not found" });
      const minted = await mintSlackReviewCapability(ctx.db, {
        integration,
        slackUserId: input.slackUserId,
        cardId: card.id,
      });
      return minted.kind === "minted"
        ? { kind: "minted" as const, path: new URL(minted.url).pathname }
        : { kind: minted.kind };
    }),

  /** Expire every Slack review capability of one task, so its embed shows the expired page. */
  expireSlackReviewCapabilities: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), taskId: z.string().min(1) }).strict())
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      const expired = await expireSlackReviewCapabilitiesForE2e(ctx.db, input);
      return { expired };
    }),

  /** Reset exactly one integration's in-process fake thread and counters. */
  resetSlackFake: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), integrationId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [integration] = await ctx.db
        .select({
          id: projectIntegrations.id,
          accountIntegrationId: projectIntegrations.accountIntegrationId,
        })
        .from(projectIntegrations)
        .where(
          and(
            eq(projectIntegrations.id, input.integrationId),
            eq(projectIntegrations.projectId, input.projectId),
          ),
        )
        .limit(1);
      if (!integration)
        throw new TRPCError({ code: "NOT_FOUND", message: "Integration not found" });
      registerEnvGatedSlackFakeBinding(integration.id, integration.accountIntegrationId);
      resetEnvGatedSlackFake(integration.id);
      return { ok: true as const };
    }),

  /**
   * Make this binding's fake `canvases.create` fail with one Slack error code,
   * or stop failing with `null`, so a Canvas publish can end `failed`.
   */
  setSlackFakeCanvasCreateFailure: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          integrationId: z.string().min(1),
          code: z.enum(envGatedSlackFakeCanvasCreateFailures).nullable(),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      const [integration] = await ctx.db
        .select({
          id: projectIntegrations.id,
          accountIntegrationId: projectIntegrations.accountIntegrationId,
        })
        .from(projectIntegrations)
        .where(
          and(
            eq(projectIntegrations.id, input.integrationId),
            eq(projectIntegrations.projectId, input.projectId),
          ),
        )
        .limit(1);
      if (!integration)
        throw new TRPCError({ code: "NOT_FOUND", message: "Integration not found" });
      registerEnvGatedSlackFakeBinding(integration.id, integration.accountIntegrationId);
      setEnvGatedSlackFakeCanvasCreateFailure(integration.id, input.code);
      return { ok: true as const };
    }),

  /**
   * Configure deterministic `conversations.replies` data. Fixture bodies and
   * Slack-shaped ids are accepted but never returned, persisted, or logged.
   */
  setSlackFakeThread: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        integrationId: z.string().min(1),
        channelId: z.string().min(1).max(128),
        rootTs: z.string().min(1).max(64),
        messages: z
          .array(
            z
              .object({
                ts: z.string().min(1).max(64),
                userId: z.string().min(1).max(128).optional(),
                botId: z.string().min(1).max(128).optional(),
                text: z.string().max(20_000),
                threadTs: z.string().min(1).max(64).optional(),
              })
              .refine((message) => message.userId != null || message.botId != null, {
                message: "a fake thread message needs userId or botId",
              }),
          )
          .max(200),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [integration] = await ctx.db
        .select({
          id: projectIntegrations.id,
          accountIntegrationId: projectIntegrations.accountIntegrationId,
        })
        .from(projectIntegrations)
        .where(
          and(
            eq(projectIntegrations.id, input.integrationId),
            eq(projectIntegrations.projectId, input.projectId),
          ),
        )
        .limit(1);
      if (!integration)
        throw new TRPCError({ code: "NOT_FOUND", message: "Integration not found" });
      registerEnvGatedSlackFakeBinding(integration.id, integration.accountIntegrationId);
      setEnvGatedSlackFakeThread(integration.accountIntegrationId, {
        channelId: input.channelId,
        rootTs: input.rootTs,
        messages: input.messages.map((message) => ({
          ts: message.ts,
          text: message.text,
          ...(message.userId != null ? { user: message.userId } : {}),
          ...(message.botId != null ? { bot_id: message.botId, subtype: "bot_message" } : {}),
          ...(message.threadTs != null ? { thread_ts: message.threadTs } : {}),
        })),
      });
      return { ok: true as const };
    }),

  seedSlackHumanCanvas: protectedProcedure
    .input(slackHumanCanvasSeedInputSchema)
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      return seedSlackHumanCanvasForE2e(ctx.db, input, ctx.session.user.id);
    }),

  getSlackHumanCanvasState: protectedProcedure
    .input(slackHumanCanvasInspectionInputSchema)
    .query(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      return inspectSlackHumanCanvasForE2e(ctx.db, input, ctx.session.user.id);
    }),

  /** Apply a human-authored remote Canvas edit without exposing its provider id. */
  editSlackFakeCanvas: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        documentId: z.string().min(1),
        edit: z.discriminatedUnion("operation", [
          z.object({ operation: z.literal("rename"), title: z.string().min(1).max(512) }),
          z.object({
            operation: z.literal("replace_matching_block"),
            containsText: z.string().min(1).max(1_000),
            markdown: z.string().max(20_000),
          }),
          z.object({
            operation: z.literal("insert_at_end"),
            markdown: z.string().max(20_000),
          }),
          z.object({
            operation: z.literal("insert_html_at_end"),
            html: z.string().max(20_000),
          }),
        ]),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      try {
        return await editSlackCanvasFixture(ctx.db, {
          ...input,
          accountId: project.accountId,
          actorUserId: ctx.session.user.id,
        });
      } catch (error) {
        normalizeProviderFixtureError(
          error instanceof Error ? error : new Error("Provider fixture operation failed"),
          "Canvas not found",
        );
      }
    }),

  /** Read one bound fake Canvas as a Slack member sees it. */
  getSlackFakeCanvas: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), documentId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      try {
        return await readSlackCanvasFixture(ctx.db, {
          ...input,
          accountId: project.accountId,
          actorUserId: ctx.session.user.id,
        });
      } catch (error) {
        normalizeProviderFixtureError(
          error instanceof Error ? error : new Error("Provider fixture operation failed"),
          "Canvas not found",
        );
      }
    }),

  /**
   * Fault the fake `canvases.edit` behind one Canvas document: lose the next
   * responses after applying, hold edits until cleared, or clear with `null`.
   * Omitting `fault` reads the current fault.
   */
  slackFakeCanvasEditFault: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        documentId: z.string().min(1),
        fault: z
          .discriminatedUnion("mode", [
            z.object({
              mode: z.literal("lose_response"),
              remaining: z.number().int().min(1).max(16),
            }),
            z.object({ mode: z.literal("hold") }),
          ])
          .nullable()
          .optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      const target = {
        projectId: input.projectId,
        documentId: input.documentId,
        accountId: project.accountId,
        actorUserId: ctx.session.user.id,
      };
      try {
        return input.fault === undefined
          ? await inspectSlackCanvasFixtureEditFault(ctx.db, target)
          : await setSlackCanvasFixtureEditFault(ctx.db, { ...target, fault: input.fault });
      } catch (error) {
        normalizeProviderFixtureError(
          error instanceof Error ? error : new Error("Provider fixture operation failed"),
          "Canvas not found",
        );
      }
    }),

  /** Delay fake provider reads so browser cancellation can cross in-flight I/O. */
  setSlackFakeCanvasDownloadDelay: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        documentId: z.string().min(1),
        delayMs: z.number().int().min(0).max(5_000),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      try {
        return await setSlackCanvasFixtureDownloadDelay(ctx.db, {
          ...input,
          accountId: project.accountId,
          actorUserId: ctx.session.user.id,
        });
      } catch (error) {
        normalizeProviderFixtureError(
          error instanceof Error ? error : new Error("Provider fixture operation failed"),
          "Canvas not found",
        );
      }
    }),

  /** Toggle one editable Canvas entity so the browser can prove fail-closed transitions. */
  setSlackFakeCanvasAvailability: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        documentId: z.string().min(1),
        availability: z.enum(["available", "unavailable"]),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      try {
        return await setSlackCanvasFixtureAvailability(ctx.db, {
          ...input,
          accountId: project.accountId,
          actorUserId: ctx.session.user.id,
        });
      } catch (error) {
        normalizeProviderFixtureError(
          error instanceof Error ? error : new Error("Provider fixture operation failed"),
          "Canvas not found",
        );
      }
    }),

  /** Narrow durable state for one integration's conversation; never external ids or prose. */
  getSlackConversationState: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        integrationId: z.string().min(1),
        /** Also return this thread's messages as the fake Slack shows them. */
        thread: z.object({ channel: z.string().min(1), ts: z.string().min(1) }).optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      const owned = await readCoreFixtureChannels(ctx.db, {
        ...input,
        accountId: project.accountId,
        userId: ctx.session.user.id,
      });
      if (!owned) throw new TRPCError({ code: "NOT_FOUND", message: "Fixture channel not found" });
      if (
        input.thread &&
        !owned.channels.some(
          (channel) =>
            channel.coordinates.channel === input.thread?.channel &&
            channel.coordinates.thread_ts === input.thread?.ts,
        )
      )
        throw new TRPCError({ code: "NOT_FOUND", message: "Fixture thread not found" });
      const [task] = await ctx.db
        .select({
          projectId: tasks.projectId,
          phase: taskStates.phase,
          outcome: taskStates.outcome,
          deliveryCode: tasks.deliveryCode,
          resultRequirement: tasks.resultRequirement,
          origin: tasks.origin,
        })
        .from(tasks)
        .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
        .where(eq(tasks.id, input.taskId))
        .limit(1);
      if (task?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      const integration = await loadSlackBindingWorkspaceProjection(ctx.db, {
        accountId: project.accountId,
        projectId: input.projectId,
        bindingId: input.integrationId,
      });
      if (!integration?.externalWorkspaceId)
        throw new TRPCError({ code: "NOT_FOUND", message: "Integration not found" });
      const coreOnly = await readCoreFixtureEvidence(ctx.db, {
        ...input,
        accountId: project.accountId,
        userId: ctx.session.user.id,
      });
      if (!coreOnly) throw new TRPCError({ code: "NOT_FOUND", message: "Fixture task not found" });
      const ids = owned.channels.map((channel) => channel.id);
      const [pendingRows, reservations] = await Promise.all([
        ctx.db
          .select({ id: taskInputMailbox.id, sourceChannelIds: taskInputMailbox.sourceChannelIds })
          .from(taskInputMailbox)
          .where(
            and(eq(taskInputMailbox.taskId, input.taskId), isNull(taskInputMailbox.drainedAt)),
          ),
        ctx.db
          .select({
            id: integrationOutbox.id,
            op: integrationOutbox.op,
            idempotencyKey: integrationOutbox.idempotencyKey,
            externalMessageId: integrationOutbox.providerMessageId,
            status: integrationOutbox.status,
          })
          .from(integrationOutbox)
          .where(
            and(
              eq(integrationOutbox.taskId, input.taskId),
              inArray(integrationOutbox.channelId, ids),
            ),
          ),
      ]);
      const mainRefs = owned.channels.filter(
        (channel) => !channel.side && channel.status !== "closed",
      );
      const ownIdentities = await ctx.db
        .select({ externalUserId: externalIdentities.externalUserId })
        .from(externalIdentities)
        .where(
          and(
            eq(externalIdentities.accountId, project.accountId),
            eq(externalIdentities.provider, "slack"),
            eq(externalIdentities.externalWorkspaceId, integration.externalWorkspaceId),
            eq(externalIdentities.userId, ctx.session.user.id),
          ),
        );
      const ownSlackUsers = new Set(ownIdentities.map((identity) => identity.externalUserId));
      const fake = inspectEnvGatedSlackFake(integration.accountIntegrationId);
      return {
        coreOnly,
        task: {
          status: taskStateStatusLabel(task),
          deliveryCode: task.deliveryCode,
          resultRequirement: task.resultRequirement,
          origin: task.origin,
        },
        openMainRefCount: mainRefs.length,
        mainRefId: mainRefs.length === 1 ? (mainRefs[0]?.id ?? null) : null,
        pendingInputs: pendingRows
          .filter(
            (row) =>
              row.sourceChannelIds.length > 0 &&
              row.sourceChannelIds.every((id) => ids.includes(id)),
          )
          .map(({ id }) => ({ id })),
        outboundReservations: reservations.map((row) => ({
          id: row.id,
          op: row.op,
          idempotencyKey: row.idempotencyKey,
          purpose: outboundPurpose(row.idempotencyKey),
          status:
            row.status === "sent" && row.externalMessageId !== null ? "delivered" : "reserved",
          durableStatus: row.status,
          externalMessageIdPresent: row.externalMessageId != null,
        })),
        fakeSlack: {
          postCount: fake.postedMessages,
          baseline: fake.baseline,
          total: fake.total,
          delta: fake.delta,
          // Conversation-wide observations are not exact-Canvas grant evidence.
          canvasAccessCalls: fake.canvasAccessCalls.filter((call) =>
            call.principal.kind === "channel"
              ? owned.channels.some((channel) => channel.coordinates.channel === call.principal.id)
              : ownSlackUsers.has(call.principal.id),
          ),
        },
        threadMessages: input.thread
          ? inspectSlackThreadE2eMessages(integration.accountIntegrationId, input.thread)
          : [],
      };
    }),

  /**
   * Run the production mirror sweeper and guarantee the authorized document's
   * pending signal changed or cleared. Periodic sweepers stand down on an e2e server.
   */
  runCanvasMirrorSweep: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        documentId: z.string().min(1),
        now: z.iso.datetime().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [document] = await ctx.db
        .select({ projectId: documents.projectId })
        .from(documents)
        .where(eq(documents.id, input.documentId))
        .limit(1);
      if (document?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Document not found" });
      }
      const realNow = Date.now();
      const at = input.now == null ? new Date(realNow) : new Date(input.now);
      if (Math.abs(at.getTime() - realNow) > 60_000) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "E2E sweep clock must be within 60 seconds",
        });
      }
      // A write queues a Canvas sync request; the sweep drains it into binding
      // work before claiming, so either one is pending work for this document.
      const pendingWork = async () => {
        const { refresh } = await readCanvasMirror(ctx.db, input.documentId);
        const [request] = await ctx.db
          .select({ id: canvasSyncRequests.id })
          .from(canvasSyncRequests)
          .where(eq(canvasSyncRequests.documentId, input.documentId))
          .limit(1);
        return { refresh, requested: request != null };
      };
      const before = await pendingWork();
      if (!before.refresh && !before.requested) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Document has no pending mirror refresh",
        });
      }
      const result = await runCanvasDueWorkOnce(ctx.db, { now: () => at });
      // Bounded global claims can leave this document pending for another pass.
      // The caller observes its exact mirror state before deciding to run again.
      return result;
    }),

  /** Exact selected Canvas evidence through core channels/outbox and binding receipts. */
  getCanvasMirrorState: protectedProcedure
    .input(slackCanvasMirrorInspectionInputSchema)
    .query(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      return inspectSlackCanvasMirrorForE2e(ctx.db, input, ctx.session.user.id);
    }),

  /**
   * Populate a repo-less project created through production
   * `projectRemotes.createForAccount`. This seam deliberately owns only project
   * content: it creates neither a project nor a collab workflow.
   *
   * Project creation seeds only the Manager role, so the caller must have
   * already created the collab workflow. The checks below are preconditions on
   * the caller's setup,
   * not assumptions about what production seeds.
   */
  seedCollabProjectFixtures: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        namespace: capstoneNamespaceSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      if ((await projectRepositoryMetadata(ctx.db, [project.id])).get(project.id)?.hasRepository) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Collab fixtures require a repo-less project",
        });
      }

      const [workflow] = await ctx.db
        .select({ id: workflows.id })
        .from(workflows)
        .where(
          and(
            eq(workflows.projectId, input.projectId),
            eq(workflows.isCollabWorkflow, true),
            isNull(workflows.deletedAt),
          ),
        )
        .limit(1);
      if (!workflow) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Collab workflow not found" });
      }
      const activeSlug = `e2e-${input.namespace}-active`;
      const completedSlug = `e2e-${input.namespace}-done`;
      const documentTitle = `E2E ${input.namespace} collaboration brief`;

      const seeded = await ctx.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM projects WHERE id = ${input.projectId} FOR KEY SHARE`);
        const existingTasks = await tx
          .select({
            id: tasks.id,
            number: tasks.number,
            slug: tasks.slug,
            phase: taskStates.phase,
            outcome: taskStates.outcome,
          })
          .from(tasks)
          .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
          .where(eq(tasks.projectId, input.projectId));
        const fixtureTasks = existingTasks.map(({ phase, outcome, ...task }) => ({
          ...task,
          state: { phase, outcome },
        }));
        let active = fixtureTasks.find((task) => task.slug === activeSlug);
        let completed = fixtureTasks.find((task) => task.slug === completedSlug);
        if (!active) {
          const activeTask = withTaskExecutionPolicy({
            id: ulid(),
            projectId: input.projectId,
            number: await allocateProjectOwnedSerial(tx, input.projectId, "task"),
            slug: activeSlug,
            kind: "collab",
            ...taskCreationPolicy({ product: "other" }),
            origin: "ui",
            workflowId: workflow.id,
            title: "Align on the launch decision",
            content: "Collect the open questions, trade-offs, and owners for the launch.",
            brief: "Active cross-functional launch discussion",
            requirePlanApproval: false,
            createdBy: ctx.session.user.id,
          }) satisfies typeof tasks.$inferInsert;
          await createTaskWithLifecycle(tx, {
            task: withTaskExecutionPolicy(activeTask),
            commandId: `e2e:collab:${input.projectId}:${activeSlug}`,
            ingress: "browser",

            receipt: { scope: "project", scopeId: activeTask.projectId },
          });
          await installTaskStateFixturePresetInTransaction(tx, {
            taskId: activeTask.id,
            preset: "executing",
          });
          const [inserted] = await tx
            .select({
              id: tasks.id,
              number: tasks.number,
              slug: tasks.slug,
              phase: taskStates.phase,
              outcome: taskStates.outcome,
            })
            .from(tasks)
            .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
            .where(eq(tasks.id, activeTask.id))
            .limit(1);
          if (!inserted) throw new Error("active task fixture insert failed");
          const { phase, outcome, ...task } = inserted;
          const row = { ...task, state: { phase, outcome } };
          active = row;
        }

        if (!completed) {
          const completedTask = withTaskExecutionPolicy({
            id: ulid(),
            projectId: input.projectId,
            number: await allocateProjectOwnedSerial(tx, input.projectId, "task"),
            slug: completedSlug,
            kind: "collab",
            ...taskCreationPolicy({ product: "other" }),
            origin: "ui",
            workflowId: workflow.id,
            title: "Document the launch decision",
            content: "Write up the decision, rationale, and follow-up actions.",
            brief: "Completed decision write-up",
            requirePlanApproval: false,
            createdBy: ctx.session.user.id,
          }) satisfies typeof tasks.$inferInsert;
          await createTaskWithLifecycle(tx, {
            task: withTaskExecutionPolicy(completedTask),
            commandId: `e2e:collab:${input.projectId}:${completedSlug}`,
            ingress: "browser",

            receipt: { scope: "project", scopeId: completedTask.projectId },
          });
          await installTaskStateFixturePresetInTransaction(tx, {
            taskId: completedTask.id,
            preset: "closed_success",
          });
          const [inserted] = await tx
            .select({
              id: tasks.id,
              number: tasks.number,
              slug: tasks.slug,
              phase: taskStates.phase,
              outcome: taskStates.outcome,
            })
            .from(tasks)
            .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
            .where(eq(tasks.id, completedTask.id))
            .limit(1);
          if (!inserted) throw new Error("completed task fixture insert failed");
          const { phase, outcome, ...task } = inserted;
          const row = { ...task, state: { phase, outcome } };
          completed = row;
        }

        const [existingDocument] = await tx
          .select({ id: documents.id, seq: documents.seq })
          .from(documents)
          .where(
            and(
              eq(documents.projectId, input.projectId),
              eq(documents.taskId, completed.id),
              eq(documents.title, documentTitle),
              eq(documents.state, "live"),
            ),
          )
          .limit(1);
        let document = existingDocument;
        if (!document) {
          const revisionId = `revision_${ulid()}`;
          const documentSeq = await allocateProjectOwnedSerial(tx, input.projectId, "document");
          // The revision is the body verbatim, hashed with the title the way
          // the engine hashes every revision.
          const body = [
            "## Decision",
            "",
            "Proceed with a staged launch after the readiness checklist is complete.",
            "",
            "## Follow-up",
            "",
            "Product owns customer messaging; engineering owns the rollout guardrails.",
          ].join("\n");
          const [inserted] = await tx
            .insert(documents)
            .values({
              id: ulid(),
              projectId: input.projectId,
              taskId: completed.id,
              sourceTaskId: completed.id,
              sourceTaskNumber: completed.number,
              sourceTaskTitle: "Document the launch decision",
              currentRevisionId: revisionId,
              seq: documentSeq,
              kind: GENERAL_DOCUMENT_KIND_NAME,
              title: documentTitle,
              body,
              version: 1,
            })
            .returning();
          if (!inserted) throw new Error("document fixture insert failed");
          const row = { id: inserted.id, seq: inserted.seq };
          document = row;
          await tx.insert(documentRevisions).values({
            id: revisionId,
            projectId: input.projectId,
            documentId: row.id,
            version: 1,
            canonicalMarkdown: body,
            contentHash: `sha256:${crypto.createHash("sha256").update(`${documentTitle}\n${body}`).digest("hex")}`,
            title: documentTitle,
            kind: GENERAL_DOCUMENT_KIND_NAME,
            rationale: "Seed the collaboration fixture.",
            sourceKind: "backfill",
          });
          // The completed task created this document, so its sidebar lists the
          // create the way it lists any task-authored document.
          await tx.insert(documentChangelog).values({
            id: ulid(),
            projectId: input.projectId,
            documentId: row.id,
            documentIdSnapshot: row.id,
            documentSeq: row.seq,
            documentVersion: 1,
            taskId: completed.id,
            userId: ctx.session.user.id,
            action: "create",
            diff: { type: "document", body: { patch: "" } },
            rationale: "Seed the collaboration fixture.",
          });
          // The brief names the document by ref, which opens its live drawer.
          await tx
            .update(tasks)
            .set({
              content: `Write up the decision, rationale, and follow-up actions in ${formatDocumentRef(project.slug, row.seq)}.`,
            })
            .where(eq(tasks.id, completed.id));
        }

        return { active, completed, document };
      });

      return {
        activeTask: seeded.active,
        completedTask: seeded.completed,
        document: seeded.document,
        workflowId: workflow.id,
      };
    }),

  /**
   * Pin one fixture document's `updatedAt` to a fixed instant.
   *
   * The canonical-document page renders `updated <toLocaleString()>` in a
   * `flex-wrap` metadata row. A live timestamp's rendered WIDTH changes between
   * runs, which moves both the `document-task-link` that follows it and — because
   * a Playwright mask box is the masked element's bounding box — the mask's own
   * right edge. Masking therefore cannot stabilize that screenshot; pinning the
   * value can, and lets the spec assert the header with no mask at all.
   *
   * The relationship fence lives in the UPDATE's own WHERE clause, deliberately:
   * a `WHERE`-less update here would rewrite `updated_at` on every document in
   * every project, and a select-then-update pair leaves that one edit away.
   * `RETURNING` is what distinguishes "pinned" from "no such document in this
   * project" without a second round trip.
   */
  pinDocumentUpdatedAt: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        documentId: z.string().min(1),
        updatedAt: z.coerce.date(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [pinned] = await ctx.db
        .update(documents)
        .set({ updatedAt: input.updatedAt })
        .where(and(eq(documents.id, input.documentId), eq(documents.projectId, input.projectId)))
        .returning();
      if (!pinned) throw new TRPCError({ code: "NOT_FOUND", message: "Document not found" });
      return { updatedAt: pinned.updatedAt };
    }),

  seedDocumentLibraryStates: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        pinnedDocumentId: z.string().min(1),
        resultPinnedDocumentId: z.string().min(1),
        providerDocumentId: z.string().min(1),
        canvasDocumentId: z.string().min(1),
        deletedSourceDocumentId: z.string().min(1),
        deletedSourceTaskId: z.string().min(1),
        sourceTaskId: z.string().min(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      return seedProviderDocumentLibraryFixture(ctx.db, {
        ...input,
        actorUserId: ctx.session.user.id,
      });
    }),

  seedUnavailableDocumentObservation: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        documentId: z.string().min(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      return seedUnavailableProviderDocumentObservation(ctx.db, {
        ...input,
        actorUserId: ctx.session.user.id,
      });
    }),

  seedDocumentListContinuation: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        count: z.number().int().min(1).max(100),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const createdAt = new Date("2026-01-04T03:04:05.000Z");
      const rows = Array.from({ length: input.count }, (_, index) => {
        const suffix = ulid();
        return {
          id: `e2e-continuation-document-${suffix}`,
          revisionId: `e2e-continuation-revision-${suffix}`,
          title: `Continuation document ${String(index + 1).padStart(2, "0")}`,
        };
      });
      const numberedRows = await ctx.db.transaction(async (tx) => {
        await lockProjectInsertFence(tx, input.projectId);
        const numbered = [];
        for (const row of rows) {
          numbered.push({
            ...row,
            seq: await allocateProjectOwnedSerial(tx, input.projectId, "document"),
          });
        }
        await tx.insert(documents).values(
          numbered.map((row) => ({
            id: row.id,
            projectId: input.projectId,
            placement: "library" as const,
            currentRevisionId: row.revisionId,
            seq: row.seq,
            kind: GENERAL_DOCUMENT_KIND_NAME,
            title: row.title,
            body: "",
            version: 1,
            createdAt,
            updatedAt: createdAt,
          })),
        );
        await tx.insert(documentRevisions).values(
          rows.map((row) => ({
            id: row.revisionId,
            projectId: input.projectId,
            documentId: row.id,
            version: 1,
            canonicalMarkdown: "",
            contentHash: `md5:${"0".repeat(32)}`,
            title: row.title,
            kind: GENERAL_DOCUMENT_KIND_NAME,
            actorUserId: ctx.session.user.id,
            rationale: "E2E continuation fixture",
            sourceKind: "user" as const,
            createdAt,
          })),
        );
        return numbered;
      });
      const firstSeq = numberedRows[0]?.seq ?? 0;
      return {
        count: numberedRows.length,
        firstSeq,
        lastSeq: numberedRows.at(-1)?.seq ?? firstSeq,
      };
    }),

  /** Account-admin identity-claim fixtures support an explicitly unconfigured runtime. */
  seedClaimFixtures: protectedProcedure
    .input(
      z.object({
        accountId: z.string().min(1),
        projectId: z.string().min(1),
        namespace: capstoneNamespaceSchema,
        runtimeId: z.string().min(1).nullable().default(null),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      if (project.accountId !== input.accountId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
      }
      if (input.runtimeId)
        await assertExplicitRuntimeEligible(
          ctx.db,
          input.runtimeId,
          project.accountId,
          ctx.session.user.id,
        );
      const [workflow] = await ctx.db
        .select({ id: workflows.id })
        .from(workflows)
        .where(
          and(
            eq(workflows.projectId, input.projectId),
            eq(workflows.isCollabWorkflow, true),
            isNull(workflows.deletedAt),
          ),
        )
        .limit(1);
      if (!workflow) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Claim fixtures require a collab workflow in the project",
        });
      }

      const common = {
        accountId: input.accountId,
        projectId: input.projectId,
        runtimeId: input.runtimeId,
        workflowId: workflow.id,
        createdBy: ctx.session.user.id,
        namespace: input.namespace,
      };
      const [healthy, selfServeDisabled, integrationDisabled] = await Promise.all([
        ensureSlackClaimFixtureBinding(ctx.db, { ...common, mode: "healthy" }),
        ensureSlackClaimFixtureBinding(ctx.db, { ...common, mode: "self-serve-disabled" }),
        ensureSlackClaimFixtureBinding(ctx.db, { ...common, mode: "integration-disabled" }),
      ]);
      const existingEmail = await ensureFixtureUser(ctx.db, input.namespace);
      const now = new Date();
      const live = new Date(now.getTime() + 24 * 60 * 60 * 1000);
      const expired = new Date(now.getTime() - 60_000);
      const claim = (
        args: Omit<
          Parameters<typeof insertClaimFixture>[1],
          "accountId" | "projectId" | "namespace"
        >,
      ) =>
        insertClaimFixture(ctx.db, {
          accountId: input.accountId,
          projectId: input.projectId,
          namespace: input.namespace,
          ...args,
        });

      const [
        openMatching,
        consumed,
        expiredClaim,
        selfServeOff,
        integrationOff,
        loggedOutExisting,
        loggedOutNew,
        wrongAccount,
      ] = await Promise.all([
        claim({
          integration: healthy,
          fixture: "matching",
          email: ctx.session.user.email,
          expiresAt: live,
        }),
        claim({
          integration: healthy,
          fixture: "consumed",
          email: null,
          expiresAt: live,
          consumedAt: now,
          consumedByUserId: ctx.session.user.id,
        }),
        claim({
          integration: healthy,
          fixture: "expired",
          email: `e2e-${input.namespace}-expired@example.test`,
          expiresAt: expired,
        }),
        claim({
          integration: selfServeDisabled,
          fixture: "self-serve-off",
          email: `e2e-${input.namespace}-disabled@example.test`,
          expiresAt: live,
        }),
        claim({
          integration: integrationDisabled,
          fixture: "integration-off",
          email: `e2e-${input.namespace}-integration@example.test`,
          expiresAt: live,
        }),
        claim({
          integration: healthy,
          fixture: "logged-out-existing",
          email: existingEmail,
          expiresAt: live,
        }),
        claim({
          integration: healthy,
          fixture: "logged-out-new",
          email: `e2e-${input.namespace}-new@example.test`,
          expiresAt: live,
        }),
        claim({
          integration: healthy,
          fixture: "wrong-account",
          email: `e2e-${input.namespace}-wrong@example.test`,
          expiresAt: live,
        }),
      ]);

      return {
        openMatching,
        consumed,
        expired: expiredClaim,
        selfServeDisabled: selfServeOff,
        integrationDisabled: integrationOff,
        loggedOutExisting,
        loggedOutNew,
        wrongAccount,
        invalid: { persisted: false as const, token: mintFixtureToken().token },
      };
    }),

  /** Account-admin-only invitation landing-page fixtures. */
  seedInvitationFixtures: protectedProcedure
    .input(
      z.object({
        accountId: z.string().min(1),
        namespace: capstoneNamespaceSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      const existingEmail = await ensureFixtureUser(ctx.db, input.namespace);
      const now = new Date();
      const live = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
      const expiredAt = new Date(now.getTime() - 60_000);
      const invite = (
        args: Omit<Parameters<typeof insertInvitationFixture>[1], "accountId" | "inviterId">,
      ) =>
        insertInvitationFixture(ctx.db, {
          accountId: input.accountId,
          inviterId: ctx.session.user.id,
          ...args,
        });

      const [
        pendingMatching,
        accepted,
        revoked,
        otherNonpending,
        expired,
        loggedOutExisting,
        loggedOutNew,
        wrongAccount,
      ] = await Promise.all([
        invite({ email: ctx.session.user.email.toLowerCase(), status: "pending", expiresAt: live }),
        invite({
          email: `e2e-${input.namespace}-accepted@example.test`,
          status: "accepted",
          expiresAt: live,
        }),
        invite({
          email: `e2e-${input.namespace}-revoked@example.test`,
          status: "revoked",
          expiresAt: live,
        }),
        invite({
          email: `e2e-${input.namespace}-other@example.test`,
          status: "superseded",
          expiresAt: live,
        }),
        invite({
          email: `e2e-${input.namespace}-expired-invite@example.test`,
          status: "pending",
          expiresAt: expiredAt,
        }),
        invite({ email: existingEmail, status: "pending", expiresAt: live }),
        invite({
          email: `e2e-${input.namespace}-new-invite@example.test`,
          status: "pending",
          expiresAt: live,
        }),
        invite({
          email: `e2e-${input.namespace}-wrong-invite@example.test`,
          status: "pending",
          expiresAt: live,
        }),
      ]);

      return {
        pendingMatching,
        accepted,
        revoked,
        otherNonpending,
        expired,
        loggedOutExisting,
        loggedOutNew,
        wrongAccount,
        invalid: { persisted: false as const, token: ulid() },
      };
    }),

  /** Fixed-enum, account-admin health response override; never accepts a URL. */
  setHealthOriginOverride: protectedProcedure
    .input(
      z.object({
        accountId: z.string().min(1),
        mode: z.enum(e2eHealthOriginModeEnum),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      setE2eHealthOriginMode(input.mode);
      return { mode: input.mode };
    }),

  /** Seed a checked fake installation through the provider storage adapter. */
  seedSlackIntegration: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        runtimeId: z.string().min(1).nullable(),
        workflowId: z.string().min(1),
        externalWorkspaceId: z.string().min(1).max(64),
        /** Omitted seeds a binding whose name is still null, which is what
         *  every pre-existing binding looks like until its next health check. */
        externalWorkspaceName: z.string().min(1).max(128).optional(),
        botToken: z.string().min(1).max(512),
        signingSecret: z.string().min(1).max(512),
        botUserId: z.string().min(1).max(64),
        disabledReason: z.enum(["uninstalled", "revoked"]).optional(),
        /** Bounded display fixtures only; never accepted without both E2E sentinels. */
        visualFixture: slackVisualFixtureSchema.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertCapstoneE2eGate();
      // `accountId` is NOT NULL and part of the composite FK
      // `(accountId, projectId) → projects(accountId, id)`, so it has to come
      // from the project row rather than the input.
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      if (input.runtimeId)
        await assertExplicitRuntimeEligible(
          ctx.db,
          input.runtimeId,
          project.accountId,
          ctx.session.user.id,
        );
      const [workflow] = await ctx.db
        .select({ id: workflows.id })
        .from(workflows)
        .where(and(eq(workflows.id, input.workflowId), eq(workflows.projectId, input.projectId)))
        .limit(1);
      if (!workflow) throw new TRPCError({ code: "NOT_FOUND", message: "Workflow not found" });

      const fixture = await createSlackE2eFixtureStorage(ctx.db, {
        accountId: project.accountId,
        projectId: input.projectId,
        runtimeId: input.runtimeId,
        workflowId: input.workflowId,
        createdBy: ctx.session.user.id,
        externalWorkspaceId: input.externalWorkspaceId,
        externalWorkspaceName: input.externalWorkspaceName,
        botToken: input.botToken,
        signingSecret: input.signingSecret,
        botUserId: input.botUserId,
        disabledReason: input.disabledReason,
        visualFixture: input.visualFixture,
      });
      registerEnvGatedSlackFakeBinding(fixture.id, fixture.accountIntegrationId);
      return fixture;
    }),

  seedExternalFailures: protectedProcedure
    .input(
      z.object({
        projectId: z.string(),
        repository: z.boolean().optional(),
        participantId: z.string().optional(),
        count: z.number().int().min(1).max(4).default(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) throw new TRPCError({ code: "FORBIDDEN" });
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      if (input.repository)
        await attachFixtureRepository(ctx.db, project, ctx.session.user.id, {
          repoUrl: "https://github.com/fixture/repo",
          gitProvider: "github",
          defaultBranch: "main",
          forgeRepoId: "1",
          gitToken: null,
        });
      let noticeTaskId: string | null = null;
      if (input.participantId) {
        await assertMemberOfAccount(ctx.db, input.participantId, project.accountId);
        noticeTaskId = await ctx.db.transaction(async (tx) => {
          const number = await allocateProjectOwnedSerial(tx, project.id, "task");
          const id = ulid();
          await createTaskWithLifecycle(tx, {
            task: withTaskExecutionPolicy({
              id,
              projectId: project.id,
              number,
              slug: `notice-${String(number)}`,
              title: "Provider work",
              content: "",
              createdBy: ctx.session.user.id,
              deliveryCode: "not_required",
              resultRequirement: "optional",
            }),
            commandId: `e2e:notice:${id}`,
            ingress: "browser",
            receipt: { scope: "project", scopeId: project.id },
          });
          await tx
            .insert(taskParticipants)
            .values({
              taskId: id,
              userId: input.participantId ?? ctx.session.user.id,
              role: "participant",
            })
            .onConflictDoNothing();
          return id;
        });
      }
      const systems = ["github", "gitlab", "slack", "mcp"];
      const ids: string[] = [];
      for (let index = 0; index < input.count; index++) {
        const id = ulid();
        ids.push(id);
        await externalMutationTransaction(ctx.db, async (tx) => {
          await lockExternalCauseMutation(tx, project.accountId);
          await tx.insert(externalFailureCauses).values({
            id,
            accountId: project.accountId,
            projectId: project.id,
            system: systems[index] ?? "github",
            scopeKey: `repo:fixture:${id}`,
            credentialKey: "fixture",
            workKind: "forge_ci_read:readCommitChecks",
            disposition: "access",
            message: "Never display this raw provider payload",
            blockedAt: new Date(Date.now() + index),
            firstFailedAt: new Date(),
            hint: "Token lacks permission: checks:read",
          });
        });
      }
      if (noticeTaskId)
        for (const id of ids)
          await ctx.db.insert(externalFailureBlockedWork).values({
            causeId: id,
            workKind: "task_effects",
            workId: id,
            taskId: noticeTaskId,
            projectId: project.id,
            blockedAt: new Date(),
          });
      return { ids };
    }),
  /**
   * Put a second member in the caller's account holding a given git email, so
   * the duplicate-git-email notice fires.
   *
   * Three writes rather than one: `manualSignUp` inserts `users` +
   * `credentialAccounts` and takes no `gitEmail`, so the column is set
   * afterwards — deliberately NOT via `user.update`, which rejects exactly this
   * collision.
   */
  seedCollidingGitEmailMember: protectedProcedure
    .input(
      z
        .object({
          handle: z.string().min(1).max(64),
          email: z.email().max(320),
          gitEmail: z.email().max(320),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) {
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      }
      const accountId = requireActiveOrganizationId(ctx.session);
      const [sharedProject] = await ctx.db
        .select({ id: projects.id })
        .from(projects)
        .where(and(eq(projects.accountId, accountId), projectAccessSql(projects.id)))
        .limit(1);
      if (!sharedProject) {
        await createProjectInAccount(ctx.db, accountId, {
          slug: `git-identity-${ulid().toLowerCase()}`,
          createdBy: ctx.session.user.id,
          onboardingManagerTasks: false,
        });
      }
      const { userId } = await manualSignUp(ctx.db, {
        email: input.email,
        password: "password12345",
        handle: input.handle,
      });
      await ctx.db
        .update(users)
        .set({ gitEmail: input.gitEmail.toLowerCase() })
        .where(eq(users.id, userId));
      await ctx.db.insert(members).values({
        id: ulid(),
        organizationId: accountId,
        userId,
        role: "member",
        createdAt: new Date(),
      });
      return { userId };
    }),
  /**
   * Publishes one real user signal frame through the production publishers, so
   * a spec can assert what an open view refetches for exactly that frame kind.
   */
  publishUserSignal: protectedProcedure
    .input(
      z.discriminatedUnion("kind", [
        z.strictObject({ kind: z.literal("projectListChanged"), accountId: z.string().min(1) }),
        z.strictObject({ kind: z.literal("projectChanged"), projectId: z.string().min(1) }),
      ]),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled())
        throw new TRPCError({ code: "FORBIDDEN", message: "E2E-only endpoint" });
      if (input.kind === "projectListChanged") {
        await assertMemberOfAccount(ctx.db, ctx.session.user.id, input.accountId);
        await publishProjectListChanged(ctx.db, input.accountId);
      } else {
        await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
        await publishProjectChanged(ctx.db, input.projectId);
      }
      return { published: input.kind };
    }),
  /** A bound GitHub App installation row in one of its UI states. */
  seedGithubAppInstallation: protectedProcedure
    .input(
      z.strictObject({
        accountId: z.string().min(1),
        installationId: z.number().int().positive(),
        targetLogin: z.string().min(1),
        targetType: z.enum(["User", "Organization"]),
        repositorySelection: z.enum(["all", "selected"]),
        repositories: z
          .array(
            z.union([
              z.string().min(1),
              z.strictObject({
                fullName: z.string().min(1),
                repoId: z.string().regex(/^[1-9][0-9]{0,19}$/),
              }),
            ]),
          )
          .max(500),
        pushReady: z.boolean().optional(),
        state: z.enum(["active", "suspended", "sync_failed", "uninstalled"]),
        capabilities: z
          .strictObject({ permissions: z.record(z.string(), z.enum(["read", "write"])) })
          .optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled())
        throw new TRPCError({ code: "NOT_FOUND", message: "E2E-only endpoint" });
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      return seedGithubAppInstallationFixture(ctx.db, ctx.session.user.id, input);
    }),
  /** A live provider dispatch lease on a project, which hard deletion waits out. */
  holdProjectDispatchLease: protectedProcedure
    .input(
      z.strictObject({
        accountId: z.string().min(1),
        projectId: z.string().min(1),
        leaseMs: z.number().int().positive().max(3_600_000),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      const project = await e2eAccountProject(ctx.db, ctx.session.user.id, input);
      const id = randomUUID();
      // A settled cleanup row, so only the lease columns matter to deletion.
      await ctx.db.insert(projectHookCleanups).values({
        id,
        accountId: input.accountId,
        projectId: input.projectId,
        provider: project.remote?.gitProvider ?? "github",
        repoUrl: project.remote?.repoUrl ?? "https://github.com/e2e/dispatch-lease",
        hookId: `e2e-lease-${id}`,
        completedAt: sql`clock_timestamp()`,
        outcome: "cancelled",
        providerDispatchStartedAt: sql`clock_timestamp()`,
        providerDispatchLeaseUntil: sql`clock_timestamp() + make_interval(secs => ${input.leaseMs / 1000})`,
      });
      return { leaseId: id };
    }),
  /** End a held lease and make the project's pending deletion due now. */
  releaseProjectDispatchLease: protectedProcedure
    .input(
      z.strictObject({
        accountId: z.string().min(1),
        projectId: z.string().min(1),
        leaseId: z.string().min(1),
        accountDeletion: z.literal(true).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await e2eAccountProject(ctx.db, ctx.session.user.id, input);
      if (input.accountDeletion) {
        await assertOwnerOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      }
      const released = await ctx.db
        .update(projectHookCleanups)
        .set({ providerDispatchLeaseUntil: sql`clock_timestamp() - interval '1 second'` })
        .where(
          and(
            eq(projectHookCleanups.id, input.leaseId),
            eq(projectHookCleanups.projectId, input.projectId),
          ),
        )
        .returning({ id: projectHookCleanups.id });
      if (!released.length) fixtureBadRequest("Lease not found");
      await ctx.db
        .update(hardDeletionRequests)
        .set({ dueAt: sql`clock_timestamp()`, retryNotBefore: null })
        .where(
          and(
            eq(hardDeletionRequests.id, input.accountDeletion ? input.accountId : input.projectId),
            isNull(hardDeletionRequests.blockedReason),
          ),
        );
      return { released: true };
    }),
  /** Accept a project deletion that is waiting on an owner, as a Slack refusal leaves it. */
  seedBlockedProjectDeletion: protectedProcedure
    .input(
      z.strictObject({
        accountId: z.string().min(1),
        projectId: z.string().min(1),
        reason: z.enum(["canvas_cleanup_permanent", "slack_token_revoke_blocked", "failed"]),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await e2eAccountProject(ctx.db, ctx.session.user.id, input);
      await requestHardDeletion(ctx.db, {
        target: { kind: "project", accountId: input.accountId, projectId: input.projectId },
        actorUserId: ctx.session.user.id,
        forceAbandonSlackCanvases: false,
        forceAbandonSlackTokens: false,
      });
      await ctx.db
        .update(hardDeletionRequests)
        .set({ blockedReason: input.reason, dueAt: null })
        .where(eq(hardDeletionRequests.id, input.projectId));
      await publishProjectListChanged(ctx.db, input.accountId);
      await publishNoticesToConnectedMembers(ctx.db, input.accountId);
      return { seeded: true };
    }),
  /**
   * Leave an organization deletion waiting on its owner, as a Slack refusal
   * does after an attempt that carried `consent`.
   */
  seedBlockedAccountDeletion: protectedProcedure
    .input(
      z.strictObject({
        accountId: z.string().min(1),
        reason: z.enum(["canvas_cleanup_permanent", "slack_token_revoke_blocked", "failed"]),
        consent: z.strictObject({ canvases: z.boolean(), tokens: z.boolean() }).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertBehavioralE2eGate();
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      await requestHardDeletion(ctx.db, {
        target: { kind: "account", accountId: input.accountId },
        actorUserId: ctx.session.user.id,
        forceAbandonSlackCanvases: input.consent?.canvases === true,
        forceAbandonSlackTokens: input.consent?.tokens === true,
      });
      await ctx.db
        .update(hardDeletionRequests)
        .set({ blockedReason: input.reason, dueAt: null })
        .where(eq(hardDeletionRequests.id, input.accountId));
      await publishProjectListChanged(ctx.db, input.accountId);
      return { seeded: true };
    }),
  // Advance only the residual dispatch lease of an acknowledged fixture operation.
  runRemoteCleanup: protectedProcedure
    .input(
      z.strictObject({
        accountId: z.string().min(1),
        projectId: z.string().min(1),
        remoteId: z.string().min(1),
        phase: z.enum(["registered", "retiring"]),
      }),
    )
    .mutation(async ({ ctx, input }): Promise<void> => {
      assertBehavioralE2eGate();
      await e2eAccountProject(ctx.db, ctx.session.user.id, input);
      const expired = sql`clock_timestamp() - interval '1 millisecond'`;
      if (input.phase === "registered") {
        const attempts = projectWebhookRegistrations;
        const released = await ctx.db
          .update(attempts)
          .set({ providerDispatchLeaseUntil: expired })
          .where(
            and(
              eq(attempts.projectId, input.projectId),
              eq(attempts.remoteId, input.remoteId),
              eq(attempts.state, "retired"),
              isNotNull(attempts.webhookId),
            ),
          )
          .returning({ id: attempts.id });
        if (!released.length) fixtureBadRequest("Expected retired registration");
        return;
      }
      const job = getRepositoryRoot(ctx.db).automation.jobs.cleanup;
      const [item] = await claimRemoteHookCleanups(ctx.db, { limit: 1, target: input });
      if (!item) fixtureBadRequest("Expected retiring hook");
      await job.complete(item, await job.run(item));
      const rows = await ctx.db
        .update(projectHookCleanups)
        .set({ providerDispatchLeaseUntil: expired })
        .where(
          and(
            eq(projectHookCleanups.id, item.row.id),
            eq(projectHookCleanups.outcome, "deleted"),
            isNotNull(projectHookCleanups.completedAt),
          ),
        )
        .returning({ id: projectHookCleanups.id });
      if (!rows.length) fixtureBadRequest("Expected confirmed hook cleanup");
    }),

  /** Drive one due deletion on the same binding as its requesting router. */
  runProjectDeletionCompletion: protectedProcedure
    .input(
      z.union([
        z.strictObject({ accountId: z.string().min(1), projectId: z.string().min(1) }),
        z.strictObject({ accountId: z.string().min(1), accountDeletion: z.literal(true) }),
      ]),
    )
    .mutation(async ({ ctx, input }): Promise<{ ran: boolean; deleted: boolean }> => {
      assertBehavioralE2eGate();
      const accountDeletion = "accountDeletion" in input;
      if (accountDeletion) {
        await assertOwnerOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      } else {
        await assertAdminOfAccount(ctx.db, ctx.session.user.id, input.accountId);
        const [existing] = await ctx.db
          .select({ accountId: projects.accountId })
          .from(projects)
          .where(eq(projects.id, input.projectId));
        if (!existing) return { ran: false, deleted: true };
        if (existing.accountId !== input.accountId)
          throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
      }
      const job = getRepositoryRoot(ctx.db).automation.jobs.deletion;
      const [item] = await job.claim(ctx.db, {
        limit: 1,
        target: accountDeletion
          ? { kind: "account", accountId: input.accountId }
          : { kind: "project", accountId: input.accountId, projectId: input.projectId },
      });
      if (item) await job.run(item);
      if (accountDeletion) {
        const [account] = await ctx.db
          .select({ id: accounts.id })
          .from(accounts)
          .where(eq(accounts.id, input.accountId));
        return { ran: item !== undefined, deleted: !account };
      }
      const [project] = await ctx.db
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, input.projectId));
      return { ran: item !== undefined, deleted: !project };
    }),
});
