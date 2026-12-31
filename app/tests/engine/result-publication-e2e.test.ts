import { drainGitPushDeadlines } from "../helpers/git-push-deadlines";
import { createHash } from "node:crypto";
import { GithubAppTokenRefusedError } from "@/server/git/errors";
import { gitTokenBinding } from "@/lib/sealed-secret";
import { requireRemoteSelection } from "@/server/git/remote-connection";
import { prepareForgeRemoteAuthority } from "@/server/integrations/forge/remote-authority";
import {
  forgeConnectionKey,
  forgeAuthorityKind,
  forgePullRequestPayloadSchema,
  type ForgeRemoteAuthority,
} from "@/server/integrations/forge/contracts";
import { pinnedKey, pinnedPrCauseCoordinates } from "@/server/engine/results/pinned-pr-key";
import { pinConvertedTask } from "../helpers/converted-task";
import { publicFailureReason } from "@/server/engine/chat-failure-copy";
import { IDLE_AGENT_PROCESS_TTL_MS } from "@/server/engine/idle-agent-rest";
import * as prOperationLedger from "@/server/engine/results/pr-operation-ledger";
import { useFakeContentionClock, LOCK_TIMEOUT_POLICY_ATTEMPTS } from "../helpers/contention-clock";
import * as publicationFence from "@/server/engine/results/pinned-publication-fence";
import * as goalPublicationOwner from "@/server/task-state/effects/goal-publication-owner";
import * as currentPush from "@/server/task-state/effects/current-push";
import { ensureResultAttemptValidation } from "@/server/engine/results/validation";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { ProviderDispatchLeaseExpired } from "@/server/db/provider-dispatch-contract";
import {
  FORGE_PUBLICATION_SETTLE_MS,
  readForgePublicationProbe,
  settleForgeManualPush,
  settleForgePublicationProbe,
} from "@/server/e2e/forge-fixture";
import {
  recordExternalFailure,
  externalCauseGate,
  repositoryScopeKey,
  externalFailureReport,
  clearExternalFailureCauses,
} from "@/server/external-failure";
import { GitProviderError } from "@/server/git/errors";
import { forgeCiHeadStates, forgeSelfOperations, integrationInbox } from "@/server/db/schema";
import { withProviderEffectDispatch } from "@/server/task-state/effects/provider-dispatch";
import { getScheduledForgeJobs } from "@/server/scheduler/repository-jobs";
import { forgeCiPayloadSchema } from "@/server/integrations/forge/contracts";
import { flushBackgroundWork } from "@/server/engine/background";
import type { AgentLifecycleEventPayload } from "@/lib/lifecycle-events";
import { seedSlackIntegration, seedSlackTaskChannel } from "../helpers/slack";
import {
  loadResultCardStatus,
  resultCardMemberDecisions,
} from "@/server/integrations/slack/result-card-view";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import type { AppDb } from "@/server/db/client";
import { getDb } from "@/server/db/client";
import {
  agents,
  accountIntegrations,
  artifacts,
  credentialAccounts,
  events,
  externalFailureBlockedWork,
  externalFailureCauses,
  gitPushRequests,
  integrationOutbox,
  integrationInboxDeliveries,
  pendingAgentInputs,
  projectBranchRules,
  projectGitRemotes,
  projects,
  resultAttemptPublications,
  resultAttempts,
  resultItems,
  resultReviews,
  runtimes,
  taskCardChanges,
  taskChannels,
  taskEffects,
  taskResults,
  taskStates,
  taskSubscriptions,
  tasks,
  secrets,
  slackResultCardProjections,
  validationRounds,
  validations,
  type AgentExecutionRepo,
} from "@/server/db/schema";
import {
  RESULT_ACCEPT_PUBLICATION_PENDING_MESSAGE,
  RESULT_ACCEPT_PUBLICATION_UNAVAILABLE_MESSAGE,
  RESULT_ACCEPT_VALIDATION_RUNNING_MESSAGE,
} from "@/lib/result-command-attempt";
import {
  acceptResultAsMember,
  loadMemberResultDecisionActions,
} from "@/server/engine/results/member-decision";
import {
  prepareGitPushCredentialRenewal,
  sendGitPushCredentialRenewal,
  settleGitPush,
} from "@/server/engine/git-push-requests";
import * as gitPushRequestsEngine from "@/server/engine/git-push-requests";
import { signedCommitsBaseMessage } from "@/lib/connection-label";
import { resolvedCredentialIdentity } from "@/server/git/credential-identity";
import { mcpSetTaskProgress } from "@/server/engine/goal-tools";
import { sweepIdleAgentProcesses } from "@/server/engine/idle-agent-park";
import { pushCoordinator } from "@/server/engine/push";
import {
  resolveStoredAgentExecutionTarget,
  verifySpawnExecutionGeneration,
} from "@/server/engine/agent-execution-repo";
import { invalidateChangedFrozenResultInputs } from "@/server/engine/results/invalidation";
import {
  handleResultPublishEffect,
  PUBLICATION_ACCESS_BLOCKED,
  loadResultPublicationView,
  PUBLICATION_CREDENTIAL_REJECTED,
  PUBLICATION_WORKFLOW_PERMISSION_REFUSED,
  retryResultPublication,
} from "@/server/engine/results/publication";
import { loadResultPublishIntent } from "@/server/engine/results/publication-intent";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { submitResult } from "@/server/engine/results/service";
import { loadTaskResultViews } from "@/server/engine/results/task-view";
import { settleRoundIfTerminal } from "@/server/engine/validation-rounds";
import type { ResolvedGitCredential } from "@/server/git/credentials";
import * as remoteCredentials from "@/server/git/remote-credentials";
import { GitProviderRateLimitedError } from "@/server/git/errors";
import * as prHooks from "@/server/git/pr-hooks";
import { RuntimeGitProvider } from "@/server/git/provider";
import { readTaskExecutionRepository } from "@/server/git/task-repository";
import { attachFixtureRepository } from "../helpers/fixtures";
import { setDefaultProjectRemote } from "@/server/git/project-remotes";
import type { PullRequestStatus } from "@/server/git/provider-types";
import type { PullRequestRef, UpdatePullRequestPatch } from "@/server/git/provider-types";
import { RuntimeRequiredError } from "@/server/git/runtime-required";
import { CI_KEY, REQUEST_KEY } from "@/server/integrations/forge/machine-inbox";
import { executeDueWorkItem } from "@/server/scheduler/due-work";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { CommandAckRejectedError, sendRuntimeCommand } from "@/server/runtime/commands";
import { CommandNotDispatchedError } from "@/server/runtime/command-errors";
import { userCredentialFence } from "@/server/git/user-credential-fence";
import { syncInstallation } from "@/server/git/github-app/installation-sync";
import { createFakeGithubApp, stubFakeGithubAppEnv } from "../helpers/fake-github-app";
import {
  CommandAckLostError,
  CommandPayloadTooLargeError,
  authorityForRuntime,
  isRuntimeConnected,
  markRuntimeUnready,
  registerStubRuntimeSocket,
  resetRuntimeConnectionsForTests,
  sendCommandWithAck,
} from "@/server/runtime/connection";
import { CommandAckTimeoutError } from "@/server/runtime/command-errors";
import {
  RUNTIME_PROTOCOL_VERSION,
  serializeControlPlaneMessage,
  providerOpErrorSchema,
  type RuntimeCommandBody,
} from "@/server/runtime/protocol";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { claimEffects } from "@/server/task-state/effects/claim";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { sweepExpiredLeases } from "@/server/task-state/effects/recovery";
import { resolveTaskState } from "@/server/task-state/resolve";
import { registerUiTaskSubscriber, resetUiHubForTests } from "@/server/ui/hub";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { taskEntityLazySliceEnum } from "@/lib/task-entity-frame";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { must } from "../helpers/assert";
import { installTestCodeTarget } from "../helpers/code-target";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import {
  effectLeaseRemainingMs,
  effectRetryClock,
  shortenEffectLease,
} from "../helpers/effect-retry-clock";
import {
  buildMcpSession,
  createValidatorTopology,
  mcpTaskState,
  spendCoordinatorReviewDream,
  scaffoldTask as scaffoldTaskBase,
  updateTaskPolicy,
} from "../helpers/fixtures";
import { publishForgeAttachmentLoop } from "../helpers/forge-publication";
import {
  answerResultProbe,
  connectResultProbeRuntime,
  resultProbeConnected,
} from "../helpers/result-probe-runtime";
import { seedVerifiedGitCoordinator } from "../helpers/verified-git-execution";
import { rollbackBeforeCommit } from "../helpers/rollback-before-commit";
import {
  acceptRuntimeCommand,
  expectFrozenPush,
  wireEnvelopeOf,
  runSendBoundary,
} from "../helpers/runtime-command-mocks";
import type { CreatePullRequestInput, ForgeOperationOptions } from "@/server/git/provider-types";
import type { CreatePullRequestResult } from "@/server/git/schemas";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import {
  sealTestSecret,
  seedProjectGitToken,
  seedTestUserCredentialFence,
} from "../helpers/secrets";
import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";

async function scaffoldTask(db: AppDb, opts: Parameters<typeof scaffoldTaskBase>[1]) {
  if (opts?.repository === false) throw new Error("Publication fixture requires a repository");
  const repository = opts?.repository ?? { repoUrl: "https://github.com/o/r", forgeRepoId: "7" };
  const seeded = await scaffoldTaskBase(db, { ...opts, repository });
  await seedProjectGitToken(db, seeded);
  await seedVerifiedGitCoordinator(db, seeded, {
    repoUrl: repository.repoUrl,
    verifiedOwner: {
      provider: new URL(repository.repoUrl).hostname === "github.com" ? "github" : "gitlab",
      forgeOrigin: new URL(repository.repoUrl).origin,
      repositoryId: repository.forgeRepoId,
    },
  });
  const [task] = await db.select().from(tasks).where(eq(tasks.id, seeded.taskId));
  const selected = await readTaskExecutionRepository(db, must(task, "pinned fixture task"));
  if (selected.kind !== "pinned") throw new Error("Missing fixture repository pin");
  return { ...seeded, remote: selected.ref };
}

class MockWebSocket {
  readyState = 1;
  sentMessages: string[] = [];
  send(data: string): void {
    this.sentMessages.push(data);
  }
}

function asWs(socket: MockWebSocket): WebSocket {
  return socket as never;
}

function resultFrames(socket: MockWebSocket) {
  return socket.sentMessages
    .map(
      (message) =>
        JSON.parse(message) as {
          type?: string;
          fromVersion?: number | null;
          toVersion?: number;
          lazySlices?: string[];
          actions?: string[];
        },
    )
    .filter(
      (message) =>
        message.type === "TaskEntityChanged" && message.lazySlices?.includes("results") === true,
    );
}

const publicationAuthorities = new Map<string, ReturnType<typeof sessionAuthority>>();

vi.mock("@/server/runtime/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
  isRuntimeConnected: vi.fn(() => true),
  runtimeHasCapability: vi.fn(() => true),
  authorityForRuntime: vi.fn(),
}));
vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return {
    ...(await importOriginal<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(),
  };
});
type ProviderReplies = Partial<
  Pick<
    RuntimeGitProvider,
    | "createPullRequest"
    | "findPullRequests"
    | "getPullRequestStatus"
    | "updatePullRequest"
    | "recoverBranch"
    | "readForgeItem"
  >
>;
type RuntimeSend = typeof sendRuntimeCommand;
type ProviderCommand = Extract<RuntimeCommandBody, { type: "ProviderOp" }>;

let replies: ProviderReplies;
let opened: PullRequestStatus | undefined;
const providerSends = vi.fn<(command: ProviderCommand) => void>();
const branchRules = vi.fn<(branch: string) => Promise<{ requiresSignedCommits: boolean | null }>>();

function setProviderReplies(next: ProviderReplies) {
  replies = next;
}

function mockRuntime(implementation: RuntimeSend) {
  vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
    const [, command] = args;
    if (command.type !== "ProviderOp") return implementation(...args);
    const op = command.op;
    if (!command.pinnedPublication && op.type !== "probe" && op.type !== "branch_rules")
      return implementation(...args);
    // Stand in for the socket only: a refusal before the write must not run a provider reply.
    await runSendBoundary(args, () => {
      providerSends(command);
    });
    const ack = {
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "commandAck" as const,
      commandId: args[4] ?? "provider-operation",
      accepted: true as const,
    };
    let value: object | undefined;
    try {
      switch (op.type) {
        case "probe":
          value = { gitProvider: command.provider, repoId: "7", defaultBranch: "main" };
          break;
        case "branch_rules":
          value = await branchRules(op.branch);
          break;
        case "findPullRequests":
          value =
            (await replies.findPullRequests?.({
              headBranch: op.headBranch,
              baseBranch: op.baseBranch,
            })) ?? [];
          break;
        case "createPullRequest": {
          if (!replies.createPullRequest) throw new Error("Unexpected PR creation");
          const result = await replies.createPullRequest(
            {
              headBranch: op.headBranch,
              baseBranch: op.baseBranch,
              title: op.title,
              body: op.body ?? undefined,
            },
            { deadlineAt: Date.now() + command.deadlineMs },
          );
          opened = {
            ...result,
            state: "open",
            headBranch: op.headBranch,
            targetBranch: op.baseBranch,
            mergeable: true,
            mergeCommitSha: null,
            mergedAt: null,
          };
          value = result;
          break;
        }
        case "listForgeItems":
          if (!replies.recoverBranch || !op.recoveryBranch)
            throw new Error("Unexpected request recovery listing");
          value = await replies.recoverBranch(op.recoveryBranch);
          break;
        case "readForgeItem":
          if (!replies.readForgeItem) throw new Error("Unexpected request recovery read");
          value = await replies.readForgeItem({
            targetKind: op.targetKind,
            number: op.number,
            allowConfidential: op.allowConfidential,
            includeConversation: op.includeConversation,
          });
          break;
        case "getPullRequest":
          value = replies.getPullRequestStatus
            ? await replies.getPullRequestStatus({ number: op.number })
            : must(opened, "fixture PR for exact provider observation");
          break;
        case "updatePullRequest": {
          if (!replies.updatePullRequest) throw new Error("Unexpected PR update");
          await replies.updatePullRequest(
            { number: op.number },
            {
              title: op.title ?? undefined,
              body: op.body ?? undefined,
              state: op.state ?? undefined,
            },
          );
          break;
        }
        default:
          throw new Error(`Unexpected publication provider operation ${op.type}`);
      }
    } catch (error) {
      if (!(error instanceof GitProviderError)) throw error;
      const response = providerOpErrorSchema.parse({
        class: error.errorClass ?? "invalid",
        message: error.message,
        httpStatus: error.statusCode ?? undefined,
        publicCode: error.publicCode,
        diagnostic: error.wireDetail?.message,
        unsent: error.mutationUnsent || undefined,
      });
      return { ...ack, result: { ok: false, error: response } };
    }
    return { ...ack, result: { ok: true, value } };
  });
}

describe("exact Result publication outbox", () => {
  beforeEach(() => {
    resetRuntimeConnectionsForTests();
    publicationAuthorities.clear();
    resetUiHubForTests();
    vi.mocked(sendRuntimeCommand).mockReset();
    mockRuntime(() =>
      Promise.resolve({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: "worktree-probe",
        accepted: true,
        result: { clean: true, headSha: null },
      }),
    );
    vi.mocked(isRuntimeConnected).mockReturnValue(true);
    replies = {};
    opened = undefined;
    providerSends.mockClear();
    branchRules.mockReset();
    vi.mocked(authorityForRuntime).mockImplementation(
      (runtimeId) => publicationAuthorities.get(runtimeId) ?? null,
    );
  });

  afterEach(() => {
    resetRuntimeConnectionsForTests();
    resetUiHubForTests();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const prepareCredential = remoteCredentials.prepareRemoteCredential;

  /** Stub only credential issuance for push. The real prepared attachment and dispatch fence stay in force. */
  function mockPushIssuance(
    seeded: Awaited<ReturnType<typeof scaffoldTask>>,
    issue: (credential: ResolvedGitCredential) => Promise<ResolvedGitCredential>,
  ) {
    return vi
      .spyOn(remoteCredentials, "prepareRemoteCredential")
      .mockImplementation(async (db, ref, op) => {
        if (op !== "push" || ref.remoteId !== seeded.remote.remoteId)
          return prepareCredential(db, ref, op);
        const prepared = await prepareCredential(db, ref, op);
        return { ...prepared, credential: await issue(prepared.credential) };
      });
  }

  async function fixtureLinkedCredential(
    db: AppDb,
    seeded: Awaited<ReturnType<typeof scaffoldTask>>,
    plaintext = "fixture-linked-writer",
  ): Promise<ResolvedGitCredential> {
    const seededFence = await seedTestUserCredentialFence(db, seeded.userId);
    const [link] = await db
      .update(credentialAccounts)
      .set({ forgeLogin: "creator" })
      .where(eq(credentialAccounts.id, seededFence.linkId))
      .returning();
    const userFence = userCredentialFence(must(link, "linked writer"));
    const { anchor } = await requireRemoteSelection(db, seeded.remote, "automation");
    const { envelope } = await sealTestSecret(
      db,
      seeded.accountId,
      plaintext,
      gitTokenBinding(anchor.repoUrl),
    );
    return {
      envelope,
      principal: `user:${userFence.linkId}`,
      userFence,
      authScheme: "github_token",
      expiresAt: null,
      authority: null,
      coverageFence: null,
    };
  }

  async function seedLinkedRequest(
    db: AppDb,
    seeded: Awaited<ReturnType<typeof scaffoldTask>>,
    number = 6,
  ) {
    const { target } = await installTestCodeTarget(db, seeded.taskId, { forgeRepoId: "7" });
    const authority: ForgeRemoteAuthority = must(
      await prepareForgeRemoteAuthority(db, seeded.remote),
      "trigger's admitted repository",
    );
    const provider = authority.provider;
    const type = provider + ".pr.opened";
    const occurred = new Date();
    const actor = { providerUserId: "42", isBot: false, machine: false };
    const payload = forgePullRequestPayloadSchema.parse({
      kind: "pr",
      repository: authority.repository,
      action: "opened",
      target: { kind: "pr", number },
      title: "Trigger request",
      body: "",
      url: `${authority.repository.url}/pull/${number}`,
      labels: [],
      confidential: false,
      command: null,
      headBranch: target.branch,
      headSha: target.initialHeadSha,
      baseBranch: target.baseBranch,
      headRepository: authority.repository,
    });
    const [inbox] = await db
      .insert(integrationInbox)
      .values({
        accountId: seeded.accountId,
        provider,
        connectionKey: forgeConnectionKey(provider, authority.config),
        occurrenceId: crypto.randomUUID(),
        payloadHash: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
        eventClass: "fresh",
        eventType: type,
        taskId: seeded.taskId,
        payload,
        actor,
        envelope: {
          provider,
          type,
          actor,
          subject: payload.target,
          receivedAt: occurred.toISOString(),
        },
        accessTarget: {
          kind: forgeAuthorityKind(provider),
          frozen: {
            mode: "remote_ingress",
            authority,
            routing: {
              semanticId: crypto.randomUUID(),
              designation: null,
              destinations: [authority],
              createProjectId: seeded.projectId,
              projectRefusal: null,
              ownerRefusal: null,
              owner: null,
              candidates: [],
            },
          },
        },
        receivedAt: occurred,
      })
      .returning();
    const [delivery] = await db
      .insert(integrationInboxDeliveries)
      .values({
        inboxId: must(inbox, "trigger inbox").id,
        accountId: seeded.accountId,
        createProjectId: seeded.projectId,
        destinationProjectId: seeded.projectId,
        status: "settled",
        decision: "created",
        taskId: seeded.taskId,
      })
      .returning();
    await db
      .update(tasks)
      .set({ inboxDeliveryId: must(delivery, "trigger delivery").id })
      .where(eq(tasks.id, seeded.taskId));
  }

  async function createJournal(db: AppDb, taskId: string) {
    return db
      .select()
      .from(forgeSelfOperations)
      .where(and(eq(forgeSelfOperations.taskId, taskId), eq(forgeSelfOperations.kind, "pr_open")))
      .orderBy(forgeSelfOperations.createdAt);
  }

  function recoveredRequest(status: PullRequestStatus, body: string): ProviderReplies {
    const time = new Date().toISOString();
    const item = {
      targetKind: "pr" as const,
      number: status.number,
      title: "Test pull request",
      state: status.state,
      url: status.webUrl,
      author: { login: "fixture", bot: false },
      labels: [],
      updatedAt: time,
    };
    return {
      recoverBranch: vi.fn().mockResolvedValue({ items: [item], recoveryComplete: true }),
      readForgeItem: vi.fn().mockResolvedValue({
        item: { ...item, body, confidential: false, createdAt: time },
        truncated: false,
      }),
      getPullRequestStatus: vi.fn().mockResolvedValue(status),
    };
  }

  async function retainRequest(
    db: AppDb,
    seeded: Awaited<ReturnType<typeof scaffoldTask>>,
    status: PullRequestStatus,
  ) {
    const repository = must(
      await prepareForgeRemoteAuthority(db, seeded.remote),
      "retained request owner",
    );
    const [row] = await db
      .insert(artifacts)
      .values({
        ...(await allocateProjectArtifactSerial(db, seeded.taskId)),
        id: ulid(),
        taskId: seeded.taskId,
        agentId: seeded.coordinator.id,
        type: "pr",
        title: "Retained request",
        prNumber: status.number,
        prUrl: status.webUrl,
        refData: {
          providerId: status.id,
          headBranch: status.headBranch,
          headSha: status.headSha,
          providerTargetBranch: status.targetBranch,
          repository: {
            provider: repository.provider,
            host: repository.repository.host,
            forgeRepoId: repository.repository.id,
          },
        },
      })
      .returning();
    return must(row, "retained request artifact");
  }

  async function reportPushOutcome(
    db: AppDb,
    pushId: string,
    outcome: Parameters<typeof settleGitPush>[1]["outcome"],
  ) {
    const [row] = await db
      .select({
        runtimeId: gitPushRequests.runtimeId,
        branch: gitPushRequests.branch,
      })
      .from(gitPushRequests)
      .where(eq(gitPushRequests.id, pushId));
    if (!row) throw new Error("Missing durable push request");
    return settleGitPush(db, {
      pushId,
      runtimeId: row.runtimeId,
      authenticatedReport: { branch: row.branch },
      outcome,
    });
  }

  function reportSuccessfulPush(db: AppDb, pushId: string, headSha: string) {
    return reportPushOutcome(db, pushId, { state: "succeeded", headSha });
  }

  async function exactCauseAdmission(
    db: AppDb,
    seeded: Awaited<ReturnType<typeof scaffoldTask>>,
    row: Awaited<ReturnType<typeof effect>>,
    operation: "findPullRequests" | "getPullRequest",
  ) {
    const { anchor } = await requireRemoteSelection(db, seeded.remote, "publication");
    return externalCauseGate(
      db,
      { ...pinnedPrCauseCoordinates(anchor), workKind: "forge_publish:" + operation },
      {
        projectId: anchor.projectId,
        integrationId: anchor.integrationId,
        owner: { workKind: "task_effects", workId: row.id, taskId: seeded.taskId },
        scopedOwnerLink: true,
      },
    );
  }

  async function reservePushCause(
    db: AppDb,
    seeded: Awaited<ReturnType<typeof scaffoldTask>>,
    credentialKey: string,
    firstFailedAt: Date,
    failureCount = 1,
  ) {
    const { anchor } = await prepareCredential(db, seeded.remote, "push");
    const id = ulid();
    await db.insert(externalFailureCauses).values({
      id,
      accountId: anchor.accountId,
      system: anchor.provider,
      scopeKey: repositoryScopeKey({
        provider: anchor.provider,
        repoUrl: anchor.repoUrl,
        repoId: anchor.forgeRepoId,
      }),
      workKind: "forge_publish:push",
      credentialKey,
      firstFailedAt,
      failureCount,
      disposition: "transient",
    });
    return id;
  }

  async function fixture(
    number: number,
    validationEffort: "off" | "light" = "off",
    withWorker = false,
    taskStatus: "running" | "review" = "running",
    repository?: NonNullable<Parameters<typeof scaffoldTaskBase>[1]>["repository"],
  ) {
    const database = await createTestDatabase();
    const seeded = await scaffoldTask(database.db, {
      withWorker,
      taskStatus,
      repository,
      taskNumber: number,
      taskSlug: `result-publication-${String(number)}`,
      coordinatorState: "working",
    });
    const headSha = number.toString(16).padStart(40, "a").slice(-40);
    await database.db.insert(artifacts).values({
      ...(await allocateProjectArtifactSerial(database.db, seeded.taskId)),
      id: ulid(),
      taskId: seeded.taskId,
      agentId: seeded.coordinator.id,
      type: "commit",
      title: "Result head",
      refData: { sha: headSha, branch: "b1", message: "Result head" },
    });
    await updateTaskPolicy(database.db, seeded.taskId, {
      deliveryCode: "required",
      resultRequirement: "required",
      validationEffort,
    });
    return { ...database, seeded, headSha };
  }

  function identity(seeded: Awaited<ReturnType<typeof scaffoldTask>>) {
    return {
      taskId: seeded.taskId,
      projectId: seeded.projectId,
      coordinatorAgentId: seeded.coordinator.id,
      executionGeneration: 0,
    };
  }

  /**
   * Submit as a connected coordinator. Submission asks the coordinator's
   * runtime where the branch points. The fixture supplies the pinned branch
   * probe and restores the coordinator's runtime identity and command mock
   * before publication resolves its own host.
   */
  async function submit(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    seeded: Awaited<ReturnType<typeof scaffoldTask>>,
    commandId: string,
  ) {
    const [before] = await db
      .select({ runtimeId: agents.runtimeId, turnIncarnationId: agents.turnIncarnationId })
      .from(agents)
      .where(eq(agents.id, seeded.coordinator.id));
    const probeRuntimeId = await connectResultProbeRuntime(db, seeded.coordinator.id);
    if (!publicationAuthorities.has(probeRuntimeId)) {
      const authority = registerStubRuntimeSocket(probeRuntimeId);
      publicationAuthorities.set(probeRuntimeId, authority);
      await connectTestRuntime(db, probeRuntimeId, { session: authority });
    }
    const command = vi.mocked(sendRuntimeCommand).getMockImplementation();
    const connected = vi.mocked(isRuntimeConnected).getMockImplementation();
    mockRuntime(
      answerResultProbe(command ?? (() => Promise.reject(new Error("no runtime answer")))),
    );
    vi.mocked(isRuntimeConnected).mockImplementation(
      resultProbeConnected(connected ?? (() => false)),
    );
    let view;
    try {
      view = await submitResult(db, identity(seeded), {
        commandId,
        summary: "Exact code Result",
        include: [],
      });
    } finally {
      if (command) mockRuntime(command);
      if (connected) vi.mocked(isRuntimeConnected).mockImplementation(connected);
      await db
        .update(agents)
        .set({
          runtimeId: before?.runtimeId ?? null,
          turnIncarnationId: before?.turnIncarnationId ?? null,
        })
        .where(eq(agents.id, seeded.coordinator.id));
    }
    return {
      ...view,
      resultId: view.resultId,
      attemptId: view.attemptId,
      resultRef: view.resultId,
      attemptRef: view.attemptId,
    };
  }

  async function chatFailures(db: AppDb, taskId: string) {
    const rows = await db
      .select({ payload: events.payload })
      .from(events)
      .where(and(eq(events.taskId, taskId), eq(events.eventType, "SystemPublicationFailed")));
    return rows.map((row) => row.payload);
  }

  async function effect(db: AppDb, taskId: string) {
    const [row] = await db
      .select()
      .from(taskEffects)
      .where(and(eq(taskEffects.taskId, taskId), eq(taskEffects.effectKind, "result_publish")))
      .limit(1);
    if (!row) throw new Error("publication effect missing");
    return row;
  }

  async function attachRuntime(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    seeded: Awaited<ReturnType<typeof scaffoldTask>>,
  ) {
    const { runtimeId } = await createTestRuntime(db, {
      accountId: seeded.accountId,
    });
    const authority = registerStubRuntimeSocket(runtimeId);
    publicationAuthorities.set(runtimeId, authority);
    await connectTestRuntime(db, runtimeId, { session: authority });
    await db
      .update(agents)
      .set({ runtimeId, turnIncarnationId: crypto.randomUUID() })
      .where(eq(agents.id, seeded.coordinator.id));
    return runtimeId;
  }

  async function runPublication(db: AppDb, taskId: string, beforeHandle?: () => void) {
    const row = await effect(db, taskId);
    await db
      .update(taskEffects)
      .set({ availableAt: new Date(0) })
      .where(eq(taskEffects.id, row.id));
    const [claimed] = await claimEffects(db, {
      kinds: ["result_publish"],
      effectIds: [row.id],
      now: await effectRetryClock(db, { effectIds: [row.id] }),
      limit: 1,
    });
    if (!claimed) {
      if ((await effect(db, taskId)).state === "dead") return { outcome: "settled" as const };
      throw new Error("publication claim missing");
    }
    beforeHandle?.();
    return withProviderEffectDispatch(db, claimed, () => handleResultPublishEffect(db, claimed));
  }

  /** Accept a push start and report its `GitPushFinished` at `headSha` first. */
  async function acceptPushAt(
    args: Parameters<typeof sendRuntimeCommand>,
    headSha: string,
  ): Promise<Awaited<ReturnType<typeof sendRuntimeCommand>>> {
    const id = args[4];
    if (!id) throw new Error("expected durable GitPush");
    await args[6]?.(() => undefined);
    await settleGitPush(getDb(), {
      pushId: id,
      ...(args[1].type === "GitPush"
        ? { runtimeId: args[0], authenticatedReport: { branch: args[1].branch } }
        : {}),
      outcome: { state: "succeeded", headSha },
    });
    return {
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "commandAck",
      commandId: id,
      accepted: true,
      result: { pushId: id, started: true },
    };
  }

  /**
   * A runtime that accepts each push start and reports `GitPushFinished` at
   * `headSha` before the ACK returns. Other commands ACK as before.
   */
  function reportPush(headSha: string) {
    mockRuntime(async (...args) => {
      if (args[1].type === "GitPush") return acceptPushAt(args, headSha);
      const id = args[4];
      await args[6]?.(() => undefined);
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: id ?? "push",
        accepted: true,
        result: { branch: "b1", headSha },
      };
    });
  }

  function providerForHead(headSha: string) {
    const provider = {
      findPullRequests: vi.fn<
        () => Promise<import("@/server/git/provider-types").PullRequestStatus[]>
      >(() => Promise.resolve([])),
      createPullRequest: vi.fn(
        (
          _input: CreatePullRequestInput,
          _options?: ForgeOperationOptions,
        ): Promise<CreatePullRequestResult> =>
          Promise.resolve({
            id: "provider-retry",
            number: 95,
            webUrl: "https://github.com/o/r/pull/95",
            sourceRepositoryId: "7",
            targetRepositoryId: "7",
            headSha,
          }),
      ),
    };
    setProviderReplies(provider);
    return provider;
  }

  it.each(["acknowledged", "lost"] as const)(
    "closes a Result create cancelled in flight: %s",
    async (mode) => {
      const { db, pglite, seeded, headSha } = await fixture(2474);
      const entered = Promise.withResolvers<boolean>();
      const release = Promise.withResolvers<boolean>();
      try {
        await attachRuntime(db, seeded);
        await submit(db, seeded, "cancel-during-result-create");
        cachedPush(headSha);
        const provider = providerForHead(headSha);
        const identity = {
          id: "provider-retry",
          number: 95,
          webUrl: "https://github.com/o/r/pull/95",
          sourceRepositoryId: "7",
          targetRepositoryId: "7",
          headSha,
        };
        const live: import("@/server/git/provider-types").PullRequestStatus = {
          ...identity,
          state: "open",
          headBranch: "b1",
          targetBranch: "main",
          mergeCommitSha: null,
          mergeable: true,
          mergedAt: null,
        };
        let current = live;
        const close = vi.fn(() => {
          current = { ...live, state: "closed", closedAt: new Date().toISOString() };
          return Promise.resolve();
        });
        Object.assign(provider, {
          getPullRequestStatus: vi.fn(() => Promise.resolve(current)),
          updatePullRequest: close,
        });
        provider.createPullRequest.mockImplementationOnce(async ({ body }) => {
          entered.resolve(true);
          await release.promise;
          if (mode === "lost") {
            Object.assign(provider, recoveredRequest(live, body ?? ""), {
              getPullRequestStatus: vi.fn(() => Promise.resolve(current)),
            });
            throw new Error("Create response lost");
          }
          return identity;
        });
        const publishing = runPublication(db, seeded.taskId);
        try {
          await Promise.race([
            entered.promise,
            publishing.then(() => {
              throw new Error("Publication ended before CREATE");
            }),
          ]);
          await claimTaskCloseTransition(db, seeded.taskId, {
            status: "cancelled",
            cause: "user",
            ingress: "scheduler",
            commandId: "cancel-during-result-create",
          });
        } finally {
          release.resolve(true);
          await publishing;
        }
        if (mode === "lost") {
          const [journal] = await db
            .select()
            .from(forgeSelfOperations)
            .where(
              and(
                eq(forgeSelfOperations.taskId, seeded.taskId),
                eq(forgeSelfOperations.kind, "pr_open"),
              ),
            );
          if (!journal?.prEvidence) throw new Error("Create evidence missing");
          await db
            .update(forgeSelfOperations)
            .set({
              prEvidence: { ...journal.prEvidence, deadlineAt: new Date(0).toISOString() },
            })
            .where(eq(forgeSelfOperations.id, journal.id));
        }
        await runEffectSweep(db, { kinds: ["pr_close"], limit: 1 });
        expect(close).toHaveBeenCalledOnce();
        expect(provider.createPullRequest).toHaveBeenCalledOnce();
        expect(
          await db
            .select()
            .from(resultAttemptPublications)
            .where(eq(resultAttemptPublications.taskId, seeded.taskId)),
        ).toEqual([]);
        expect(
          await db
            .select()
            .from(artifacts)
            .where(and(eq(artifacts.taskId, seeded.taskId), eq(artifacts.type, "pr"))),
        ).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([
    { error: new RuntimeRequiredError(undefined, { mutationUnsent: true }), interrupted: false },
    { error: new RuntimeRequiredError(undefined, { mutationUnsent: true }), interrupted: true },
    {
      error: new GitProviderError("Repository operation deadline elapsed", null, "deadline", {
        mutationUnsent: true,
      }),
      interrupted: false,
    },
    { error: new ProviderDispatchLeaseExpired(), interrupted: false },
    { error: new CommandAckRejectedError("create", "secret_unavailable"), interrupted: false },
  ])(
    "retries a proven-unsent CREATE ($error.name), interrupted refund=$interrupted",
    async ({ error, interrupted }) => {
      const { db, pglite, seeded, headSha } = await fixture(2475);
      let restore: (() => void) | undefined;
      try {
        await attachRuntime(db, seeded);
        await submit(db, seeded, "runtime-loss-before-create");
        cachedPush(headSha);
        const provider = providerForHead(headSha);
        const refusalsAfterSocket =
          error instanceof CommandAckRejectedError || error instanceof GitProviderError;
        if (refusalsAfterSocket) provider.createPullRequest.mockRejectedValueOnce(error);
        else {
          const check = publicationFence.validatePinnedCall;
          const fence = vi
            .spyOn(publicationFence, "validatePinnedCall")
            .mockImplementation((...args) => {
              if (args[3].type === "createPullRequest" && !args[4]) {
                fence.mockRestore();
                return Promise.reject(error);
              }
              return check(...args);
            });
          restore = () => {
            fence.mockRestore();
          };
        }
        if (interrupted) {
          const restoreFence = restore;
          const refund = vi
            .spyOn(prOperationLedger, "releasePinnedAttempt")
            .mockRejectedValueOnce(new Error("Interrupted before recording no-send proof"));
          restore = () => {
            restoreFence?.();
            refund.mockRestore();
          };
        }
        await runPublication(db, seeded.taskId);
        const [journal] = await db
          .select()
          .from(forgeSelfOperations)
          .where(
            and(
              eq(forgeSelfOperations.taskId, seeded.taskId),
              eq(forgeSelfOperations.kind, "pr_open"),
            ),
          );
        restore?.();
        restore = undefined;
        if (interrupted) {
          // A lost proof cannot be reconstructed from the absence of a local send.
          expect(journal?.ownerKey).toBe(
            pinnedKey("possible", must(journal, "possible journal").id),
          );
          expect(journal?.prEvidence?.knownUnsent).not.toBe(true);
          await db
            .update(forgeSelfOperations)
            .set({
              prEvidence: {
                ...must(journal?.prEvidence, "possible write"),
                deadlineAt: new Date(0).toISOString(),
              },
            })
            .where(eq(forgeSelfOperations.id, journal?.id ?? ""));
          const recovery = vi.fn().mockResolvedValue({ items: [], recoveryComplete: true });
          Object.assign(provider, { recoverBranch: recovery });
          await runPublication(db, seeded.taskId);
          expect(recovery).toHaveBeenCalledExactlyOnceWith("b1");
          expect(provider.createPullRequest).not.toHaveBeenCalled();
          expect(await db.select().from(resultAttemptPublications)).toEqual([]);
          return;
        }
        expect(journal?.prEvidence).toMatchObject({ knownUnsent: true });
        await expect(runPublication(db, seeded.taskId)).resolves.toMatchObject({
          outcome: "settled",
        });
        expect(provider.createPullRequest).toHaveBeenCalledTimes(refusalsAfterSocket ? 2 : 1);
        expect(await db.select().from(resultAttemptPublications)).toHaveLength(1);
      } finally {
        restore?.();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["lookup", "create"] as const)(
    "defers proven-unsent provider %s without failure or CREATE evidence, then publishes once",
    async (operation) => {
      const { db, pglite, seeded, headSha } = await fixture(2470);
      try {
        await attachRuntime(db, seeded);
        await submit(db, seeded, `contention-publication-${operation}`);
        const push = cachedPush(headSha);
        const provider = providerForHead(headSha);
        const proof = Object.assign(new Error("lock timeout"), { code: "55P03" });
        let observedCallStartedAt: Date | null = null;
        const validate = publicationFence.validatePinnedCall;
        const selected = operation === "create" ? "createPullRequest" : "findPullRequests";
        const fence = vi
          .spyOn(publicationFence, "validatePinnedCall")
          .mockImplementation(async (...args) => {
            if (args[3].type === selected && !args[4]) {
              fence.mockRestore();
              const [current] = await args[0]
                .select()
                .from(taskEffects)
                .where(eq(taskEffects.taskId, seeded.taskId));
              observedCallStartedAt = current?.resultPublishCallStartedAt ?? null;
              throw proof;
            }
            return validate(...args);
          });
        const initial = await effect(db, seeded.taskId);
        const counts = await runEffectSweep(db, {
          kinds: ["result_publish"],
          effectIds: [initial.id],
          now: await effectRetryClock(db, { effectIds: [initial.id] }),
        });
        fence.mockRestore();
        expect(counts).toMatchObject({ failed: 0 });
        const deferred = await effect(db, seeded.taskId);
        expect(deferred).toMatchObject({
          state: "pending",
          attempts: 0,
          retryAttempts: 0,
          retryFirstFailedAt: null,
          resultPublishPushSequence: initial.resultPublishPushSequence,
          resultPublishCallAttempts: 0,
          resultPublishCallStartedAt: observedCallStartedAt,
          resultPublishCallCompletedAt: null,
        });
        expect(deferred.resultPublishStage).not.toBe("create_dispatched");
        expect(await db.select().from(externalFailureCauses)).toHaveLength(0);
        expect(
          await db
            .select()
            .from(events)
            .where(
              and(
                eq(events.taskId, seeded.taskId),
                eq(events.eventType, "ResultPublicationFailed"),
              ),
            ),
        ).toHaveLength(0);
        expect(push.executions()).toBe(1);
        await expect(runPublication(db, seeded.taskId)).resolves.toMatchObject({
          outcome: "settled",
        });
        expect(push.executions()).toBe(1);
        expect(provider.createPullRequest).toHaveBeenCalledOnce();
        expect(await db.select().from(gitPushRequests)).toHaveLength(1);
        expect(await db.select().from(resultAttemptPublications)).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([false, true])(
    "defers an unsent GitPush with refundBusy=%s without replacing its frozen row or charging publication",
    async (refundBusy) => {
      const { db, pglite, seeded, headSha } = await fixture(2471);
      const clock = useFakeContentionClock();
      let restoreRefund: (() => void) | undefined;
      try {
        await attachRuntime(db, seeded);
        await submit(db, seeded, "contention-publication-push");
        const push = cachedPush(headSha);
        const provider = providerForHead(headSha);
        vi.mocked(sendRuntimeCommand).mockImplementationOnce(() => {
          if (refundBusy) {
            const refund = vi.spyOn(db, "transaction");
            for (let i = 0; i < LOCK_TIMEOUT_POLICY_ATTEMPTS; i += 1)
              refund.mockRejectedValueOnce(
                Object.assign(new Error("refund timeout"), { code: "55P03" }),
              );
            restoreRefund = () => {
              refund.mockRestore();
            };
          }
          return Promise.reject(
            new UnsentDispatchContentionError("repository runtime dispatch fence", "55P03"),
          );
        });
        const initial = await effect(db, seeded.taskId);
        await expect(runPublication(db, seeded.taskId)).resolves.toMatchObject({
          outcome: "contention_deferred",
        });
        const deferred = await effect(db, seeded.taskId);
        expect(deferred).toMatchObject({
          state: "pending",
          attempts: 0,
          retryAttempts: 0,
          retryFirstFailedAt: null,
          resultPublishPushSequence: initial.resultPublishPushSequence,
        });
        const [frozen] = await db.select().from(gitPushRequests);
        expect(frozen).toMatchObject({ state: "dispatching", sendAttempts: refundBusy ? 1 : 0 });
        expect(frozen?.command).not.toBeNull();
        expect(provider.createPullRequest).not.toHaveBeenCalled();
        expect(push.executions()).toBe(0);
        if (refundBusy) {
          // A counted start without a durable refund cannot prove it is safe to send again.
          expect(await runPublication(db, seeded.taskId)).toEqual({ outcome: "retry_scheduled" });
          expect(push.sentIds).toEqual([]);
          expect(await db.select().from(gitPushRequests)).toMatchObject([
            { id: frozen?.id, command: frozen?.command, sendAttempts: 1 },
          ]);
          expect(provider.createPullRequest).not.toHaveBeenCalled();
          return;
        }
        await expect(runPublication(db, seeded.taskId)).resolves.toEqual({ outcome: "settled" });
        expect(push.sentIds).toEqual([frozen?.id]);
        const [sent] = await db.select().from(gitPushRequests);
        expect(sent).toMatchObject({
          id: frozen?.id,
          state: "succeeded",
          sendAttempts: 1,
          command: frozen?.command,
        });
      } finally {
        restoreRefund?.();
        clock.restore();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("extends a publication lease again for ProviderOp after its pinned GitPush", async () => {
    const { db, pglite, seeded, headSha } = await fixture(2472);
    try {
      await attachRuntime(db, seeded);
      await submit(db, seeded, "publication-ack-lease");
      const publication = await effect(db, seeded.taskId);
      const provider = providerForHead(headSha);
      const pushed: number[] = [];
      const providerMargins: number[] = [];
      mockRuntime(async (...args) => {
        if (args[1].type !== "GitPush") return acceptRuntimeCommand(...args);
        const fence = args[6];
        if (!fence || !args[1].pinned) throw new Error("Missing pinned publication push fence");
        await shortenEffectLease(db, publication.id);
        const observed: Parameters<typeof acceptPushAt>[0] = [...args];
        observed[6] = async (send) => {
          await fence(send);
          pushed.push(await effectLeaseRemainingMs(db, publication.id));
        };
        const ack = await acceptPushAt(observed, headSha);
        // Model the push consuming its lease before the provider has a chance to acquire its own.
        await shortenEffectLease(db, publication.id);
        return ack;
      });
      const runtimeMock = vi.mocked(sendRuntimeCommand);
      const send = runtimeMock.getMockImplementation();
      if (!send) throw new Error("Missing publication command mock");
      runtimeMock.mockImplementation(async (...args) => {
        const ack = await send(...args);
        const [, command, timeoutMs] = args;
        if (command.type === "ProviderOp" && command.pinnedPublication && timeoutMs !== undefined) {
          providerMargins.push((await effectLeaseRemainingMs(db, publication.id)) - timeoutMs);
        }
        return ack;
      });
      await expect(runPublication(db, seeded.taskId)).resolves.toEqual({ outcome: "settled" });
      expect(pushed).toHaveLength(1);
      expect(pushed[0]).toBeGreaterThan(32_000);
      expect(provider.findPullRequests).toHaveBeenCalledOnce();
      expect(providerMargins.length).toBeGreaterThan(0);
      for (const margin of providerMargins) expect(margin).toBeGreaterThan(2_000);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("defers a raw publication provider-fence timeout before any provider operation", async () => {
    const { db, pglite, seeded, headSha } = await fixture(2472);
    let restoreFence: (() => void) | undefined;
    try {
      await attachRuntime(db, seeded);
      await submit(db, seeded, "contention-publication-prefence");
      const push = cachedPush(headSha);
      const provider = providerForHead(headSha);
      const fence = vi
        .spyOn(publicationFence, "lockPinnedPublication")
        .mockRejectedValueOnce(Object.assign(new Error("lock timeout"), { code: "55P03" }));
      restoreFence = () => {
        fence.mockRestore();
      };
      await expect(runPublication(db, seeded.taskId)).resolves.toMatchObject({
        outcome: "contention_deferred",
      });
      expect(await effect(db, seeded.taskId)).toMatchObject({
        state: "pending",
        attempts: 0,
        retryAttempts: 0,
      });
      expect(provider.findPullRequests).not.toHaveBeenCalled();
      expect(provider.createPullRequest).not.toHaveBeenCalled();
      await expect(runPublication(db, seeded.taskId)).resolves.toEqual({ outcome: "settled" });
      expect(push.executions()).toBe(1);
    } finally {
      restoreFence?.();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["prepare", "lookup", "after create"] as const)(
    "preserves the repository connection refusal during publication %s",
    async (mode) => {
      const { db, pglite, seeded, headSha } = await fixture(2475);
      const prepare = publicationFence.preparePinnedFence;
      const prepareSpy = vi.spyOn(publicationFence, "preparePinnedFence");
      try {
        await attachRuntime(db, seeded);
        const result = await submit(db, seeded, "connection-change-publication");
        const push = cachedPush(headSha);
        const provider = providerForHead(headSha);
        const changeConnection = async () => {
          await db
            .update(projectGitRemotes)
            .set({ forgeRepoId: "8" })
            .where(eq(projectGitRemotes.id, seeded.remote.remoteId));
        };
        if (mode === "prepare") {
          prepareSpy.mockImplementationOnce(async (...args) => {
            await changeConnection();
            return prepare(...args);
          });
        } else if (mode === "lookup") {
          provider.findPullRequests.mockImplementationOnce(async () => {
            await changeConnection();
            return [];
          });
        } else {
          const create = provider.createPullRequest.getMockImplementation();
          if (!create) throw new Error("Missing provider create fixture");
          provider.createPullRequest.mockImplementationOnce(async (...args) => {
            await changeConnection();
            return create(...args);
          });
        }

        await expect(runPublication(db, seeded.taskId)).resolves.toEqual({
          outcome: "retry_scheduled",
        });
        const failed = await effect(db, seeded.taskId);
        expect(failed).toMatchObject({
          state: "pending",
          resultPublishStage: "pr_lookup",
          lastError: "Repository connection changed during publication",
          failureNotice: { reason: "Repository connection changed during publication" },
        });
        expect(provider.createPullRequest).toHaveBeenCalledTimes(mode === "after create" ? 1 : 0);
        expect(provider.findPullRequests).toHaveBeenCalledTimes(mode === "prepare" ? 0 : 1);
        expect(
          await db
            .select()
            .from(resultAttemptPublications)
            .where(eq(resultAttemptPublications.attemptId, result.attemptId)),
        ).toEqual([]);
        const journal = await db
          .select()
          .from(forgeSelfOperations)
          .where(
            and(
              eq(forgeSelfOperations.taskId, seeded.taskId),
              inArray(forgeSelfOperations.kind, ["pr_open", "pr_adopt"]),
            ),
          );
        if (mode === "after create") {
          const [possible] = journal;
          expect(journal).toHaveLength(1);
          expect(possible?.ownerKey).toBe(
            pinnedKey("possible", must(possible, "possible send").id),
          );
          expect(possible?.prEvidence?.knownUnsent).not.toBe(true);
          expect(possible?.prEvidence?.request).toMatchObject({
            id: "provider-retry",
            number: 95,
          });
        } else expect(journal).toEqual([]);
        expect(await db.select().from(externalFailureCauses)).toEqual([]);
        expect(await db.select().from(gitPushRequests)).toMatchObject([
          { state: "succeeded", headSha },
        ]);
        await db
          .update(projectGitRemotes)
          .set({ forgeRepoId: "7" })
          .where(eq(projectGitRemotes.id, seeded.remote.remoteId));
        await expect(runPublication(db, seeded.taskId)).resolves.toEqual({ outcome: "settled" });
        expect(provider.createPullRequest).toHaveBeenCalledOnce();
        expect(push.executions()).toBe(1);
        expect(await effect(db, seeded.taskId)).toMatchObject({ state: "succeeded" });
      } finally {
        prepareSpy.mockRestore();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("restores only the current CREATE checkpoint when its pre-send journal contends", async () => {
    const { db, pglite, seeded, headSha } = await fixture(2473);
    let restoreJournal: (() => void) | undefined;
    try {
      await attachRuntime(db, seeded);
      await submit(db, seeded, "contention-create-journal");
      cachedPush(headSha);
      const provider = providerForHead(headSha);
      provider.findPullRequests.mockImplementationOnce(() => {
        const pinnedEvidence = prOperationLedger.pinnedEvidence;
        const journal = vi
          .spyOn(prOperationLedger, "pinnedEvidence")
          .mockImplementationOnce((...args) => {
            expect(args[2]).toBe("reserve");
            return Promise.reject(Object.assign(new Error("lock timeout"), { code: "55P03" }));
          })
          .mockImplementation(pinnedEvidence);
        restoreJournal = () => {
          journal.mockRestore();
        };
        return Promise.resolve([]);
      });
      await expect(runPublication(db, seeded.taskId)).resolves.toMatchObject({
        outcome: "contention_deferred",
      });
      expect(await effect(db, seeded.taskId)).toMatchObject({
        state: "pending",
        attempts: 0,
        retryAttempts: 0,
        resultPublishStage: "pr_lookup",
        resultPublishCallAttempts: 0,
        resultPublishCallCompletedAt: null,
      });
      expect(provider.createPullRequest).not.toHaveBeenCalled();
      await expect(runPublication(db, seeded.taskId)).resolves.toEqual({ outcome: "settled" });
      expect(provider.createPullRequest).toHaveBeenCalledTimes(1);
    } finally {
      restoreJournal?.();
      await destroyTestDatabase(pglite);
    }
  });

  it("reconciles an exact CREATE when its socket callback precedes a failing commit", async () => {
    const { db, pglite, seeded, headSha } = await fixture(2476);
    try {
      await attachRuntime(db, seeded);
      const result = await submit(db, seeded, "create-commit-timeout");
      const push = cachedPush(headSha);
      const provider = providerForHead(headSha);
      const socketCreates = () =>
        providerSends.mock.calls
          .map(([command]) => command.op)
          .filter((op) => op.type === "createPullRequest");
      let forcedCommitFailure = false;
      const rolledBack = rollbackBeforeCommit(db, () => {
        if (forcedCommitFailure || socketCreates().length === 0) return Promise.resolve(false);
        forcedCommitFailure = true;
        throw Object.assign(new Error("lock timeout after CREATE socket write"), { code: "55P03" });
      });
      expect(await runPublication(rolledBack, seeded.taskId)).toMatchObject({
        outcome: "contention_deferred",
      });
      expect(await effect(db, seeded.taskId)).toMatchObject({
        state: "pending",
        retryAttempts: 0,
        lastError: null,
      });
      expect(forcedCommitFailure).toBe(true);
      expect(socketCreates()).toHaveLength(1);
      const [possible] = await createJournal(db, seeded.taskId);
      const journal = must(possible, "possible CREATE journal");
      expect(journal.ownerKey).toBe(pinnedKey("possible", journal.id));
      expect(journal.prEvidence?.knownUnsent).not.toBe(true);
      expect(await db.select().from(resultAttemptPublications)).toEqual([]);

      const [sent] = socketCreates();
      Object.assign(
        provider,
        recoveredRequest(
          {
            id: "provider-retry",
            number: 95,
            state: "open",
            headSha,
            webUrl: "https://github.com/o/r/pull/95",
            sourceRepositoryId: "7",
            targetRepositoryId: "7",
            headBranch: "b1",
            targetBranch: "main",
            mergeCommitSha: null,
            mergeable: true,
            mergedAt: null,
          },
          must(sent?.body, "exact CREATE marker"),
        ),
      );
      await db
        .update(forgeSelfOperations)
        .set({
          prEvidence: {
            ...must(journal.prEvidence, "possible evidence"),
            deadlineAt: new Date(0).toISOString(),
          },
        })
        .where(eq(forgeSelfOperations.id, journal.id));
      expect(await runPublication(db, seeded.taskId)).toEqual({ outcome: "settled" });
      expect(socketCreates()).toHaveLength(1);
      expect(push.executions()).toBe(1);
      expect(
        await loadResultPublicationView(db, {
          taskId: seeded.taskId,
          attemptId: result.attemptId,
        }),
      ).toMatchObject({ state: "designated", designation: { submittedHeadSha: headSha } });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("cannot mark a completed pinned CREATE journal known unsent", async () => {
    const { db, pglite, seeded, headSha } = await fixture(2474);
    try {
      await attachRuntime(db, seeded);
      await submit(db, seeded, "create-settlement-cas");
      cachedPush(headSha);
      const provider = providerForHead(headSha);
      await runPublication(db, seeded.taskId);
      const [journal] = await createJournal(db, seeded.taskId);
      const id = must(journal, "completed journal").id;
      expect(journal).toMatchObject({
        ownerKey: pinnedKey("possible", id),
        prEvidence: { request: { id: "provider-retry" } },
      });
      expect(journal?.prEvidence?.completedAt).toEqual(expect.any(String));
      for (const phase of ["reserved", "possible"] as const) {
        expect(
          await db.transaction((tx) => prOperationLedger.releasePinnedAttempt(tx, id, phase)),
        ).toBe(false);
      }
      expect(await createJournal(db, seeded.taskId)).toEqual([journal]);
      expect(provider.createPullRequest).toHaveBeenCalledOnce();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("waits through a rearmed manual push and reports only terminal settlement", async () => {
    const { db, pglite, seeded } = await fixture(471);
    try {
      const id = ulid();
      const pushId = ulid();
      await db.insert(taskEffects).values({
        id,
        taskId: seeded.taskId,
        effectKind: "git_push",
        target: pushId,
        originCycle: 1,
        payload: { pushId },
        state: "pending",
      });
      const states = ["leased", "pending", "succeeded"] as const;
      const wait = vi.fn(async () => {
        const state = states[wait.mock.calls.length - 1];
        if (!state) throw new Error("Waited past terminal settlement");
        await db
          .update(taskEffects)
          .set({
            state,
            leaseToken: state === "leased" ? id : null,
            leaseExpiresAt: state === "leased" ? new Date("2099-01-01T00:00:00Z") : null,
          })
          .where(eq(taskEffects.id, id));
      });
      await expect(settleForgeManualPush(db, id, { wait })).resolves.toBe("succeeded");
      expect(wait).toHaveBeenCalledTimes(states.length);

      await db.update(taskEffects).set({ state: "dead" }).where(eq(taskEffects.id, id));
      await expect(settleForgeManualPush(db, id, { wait })).resolves.toBe("failed");
      expect(wait).toHaveBeenCalledTimes(states.length);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reports an independently claimed publication pending until its exact owner and immutable tuple settle", async () => {
    const { db, pglite, seeded, headSha } = await fixture(470);
    const entered = Promise.withResolvers<boolean>();
    const release = Promise.withResolvers<boolean>();
    let running: ReturnType<typeof runPublication> | undefined;
    try {
      await db
        .update(projectGitRemotes)
        .set({ forgeRepoId: "7" })
        .where(eq(projectGitRemotes.id, seeded.remote.remoteId));
      await attachRuntime(db, seeded);
      const result = await submit(db, seeded, "forge-fixture-exact-completion");
      cachedPush(headSha);
      const provider = providerForHead(headSha);
      const create = provider.createPullRequest.getMockImplementation();
      if (!create) throw new Error("provider create implementation missing");
      provider.createPullRequest.mockImplementation(async (...args) => {
        // Provider I/O is outside the handler's short database transactions.
        entered.resolve(true);
        await release.promise;
        return create(...args);
      });
      running = runPublication(db, seeded.taskId);
      await entered.promise;
      const owner = await effect(db, seeded.taskId);
      const reference = {
        projectId: seeded.projectId,
        taskId: seeded.taskId,
        attemptId: result.attemptId,
        ownerEffectId: owner.id,
      };
      expect(owner.state).toBe("leased");
      const pending = await readForgePublicationProbe(db, reference);
      expect(pending.outcome).toBe("pending");
      expect(pending.publication).toBeNull();
      expect(pending.expected).toMatchObject({
        ...reference,
        resultId: result.resultId,
        provider: "github",
        forgeRepoId: "7",
        headBranch: "b1",
        submittedHeadSha: headSha,
      });
      let clock = 0;
      await expect(
        settleForgePublicationProbe(db, reference, {
          now: () => clock,
          wait: () => {
            clock = FORGE_PUBLICATION_SETTLE_MS;
            return Promise.resolve();
          },
        }),
      ).rejects.toMatchObject({ code: "TIMEOUT" });
      // The foreign owner settles right after a pending probe read: that probe
      // is stale, and only a fresh owner-then-probe observation may be returned.
      const wait = vi.fn(() => Promise.resolve());
      const settled = await settleForgePublicationProbe(db, reference, {
        wait,
        readProbe: async (reader, exact) => {
          const observed = await readForgePublicationProbe(reader, exact);
          release.resolve(true);
          await running;
          return observed;
        },
      });
      expect(settled.outcome).toBe("succeeded");
      expect(wait).toHaveBeenCalledTimes(1);
      const complete = await readForgePublicationProbe(db, reference);
      expect(complete.outcome).toBe("succeeded");
      expect(complete.expected).toEqual(pending.expected);
      expect(complete.publication).toMatchObject({
        taskId: seeded.taskId,
        projectId: seeded.projectId,
        resultId: result.resultId,
        attemptId: result.attemptId,
        primaryItemId: pending.expected?.primaryItemId,
        provider: "github",
        headBranch: "b1",
        submittedHeadSha: headSha,
        providerPullRequestId: "provider-retry",
        providerPullRequestNumber: 95,
      });
      expect(
        (await readForgePublicationProbe(db, { ...reference, attemptId: ulid() })).outcome,
      ).toBe("invalid");
      expect(
        (await readForgePublicationProbe(db, { ...reference, ownerEffectId: ulid() })).outcome,
      ).toBe("invalid");
      const publication = complete.publication;
      if (!publication) throw new Error("exact publication missing");
      // Same immutable attempt, but a mismatched publication cannot close the fixture barrier.
      for (const patch of [
        { headBranch: "other" },
        { submittedHeadSha: "f".repeat(40) },
        { providerPullRequestId: "wrong-pr" },
        { providerPullRequestNumber: 96 },
        { publicationCommandId: ulid() },
      ]) {
        await db
          .update(resultAttemptPublications)
          .set(patch)
          .where(eq(resultAttemptPublications.id, publication.id));
        expect((await readForgePublicationProbe(db, reference)).outcome).toBe("invalid");
        await db
          .update(resultAttemptPublications)
          .set({
            headBranch: "b1",
            submittedHeadSha: headSha,
            providerPullRequestId: publication.providerPullRequestId,
            providerPullRequestNumber: publication.providerPullRequestNumber,
            publicationCommandId: publication.publicationCommandId,
          })
          .where(eq(resultAttemptPublications.id, publication.id));
      }
      const siblingId = ulid();
      await db.insert(taskEffects).values({
        ...owner,
        id: siblingId,
        originKey: `probe:${siblingId}`,
        state: "pending",
        leaseToken: null,
        leaseExpiresAt: null,
      });
      expect((await readForgePublicationProbe(db, reference)).outcome).toBe("pending");
      await db.delete(taskEffects).where(eq(taskEffects.id, siblingId));
      const [primary] = await db
        .select()
        .from(resultItems)
        .where(eq(resultItems.id, publication.primaryItemId));
      if (!primary) throw new Error("primary item missing");
      const supporting = await db
        .select()
        .from(resultItems)
        .where(
          and(
            eq(resultItems.attemptId, result.attemptId),
            eq(resultItems.role, "supporting"),
            eq(resultItems.position, 1),
          ),
        );
      expect(supporting).toHaveLength(1);
      const otherItem = supporting[0];
      if (!otherItem) throw new Error("existing supporting item missing");
      expect(otherItem).toMatchObject({
        projectId: seeded.projectId,
        attemptId: result.attemptId,
        role: "supporting",
        position: 1,
      });
      expect(otherItem.id).not.toBe(primary.id);
      const otherItemId = otherItem.id;
      await db
        .update(resultAttemptPublications)
        .set({ primaryItemId: otherItemId })
        .where(eq(resultAttemptPublications.id, publication.id));
      expect((await readForgePublicationProbe(db, reference)).outcome).toBe("invalid");
      await db
        .update(resultAttemptPublications)
        .set({ primaryItemId: publication.primaryItemId })
        .where(eq(resultAttemptPublications.id, publication.id));
      const duplicateId = ulid();
      await db.insert(resultAttemptPublications).values({
        ...publication,
        id: duplicateId,
        primaryItemId: otherItemId,
        publicationCommandId: ulid(),
      });
      expect((await readForgePublicationProbe(db, reference)).outcome).toBe("invalid");
      await db
        .delete(resultAttemptPublications)
        .where(eq(resultAttemptPublications.id, duplicateId));
      await db
        .delete(resultAttemptPublications)
        .where(eq(resultAttemptPublications.id, publication.id));
      expect((await readForgePublicationProbe(db, reference)).outcome).toBe("pending");
      await db.insert(resultAttemptPublications).values(publication);
      await db.update(taskEffects).set({ state: "dead" }).where(eq(taskEffects.id, owner.id));
      expect((await readForgePublicationProbe(db, reference)).outcome).toBe("failed");
    } finally {
      release.resolve(true);
      try {
        await running;
      } finally {
        await destroyTestDatabase(pglite);
      }
    }
  });

  it.each([null, "8"])(
    "refuses repository id %s displaced while the frozen Result push settles before PR I/O",
    async (forgeRepoId) => {
      const { db, pglite, seeded, headSha } = await fixture(469);
      try {
        await attachRuntime(db, seeded);
        await publishForgeAttachmentLoop(db, seeded);
        await submit(db, seeded, "publication-displaced-repository");
        reportPush(headSha);
        const send = vi.mocked(sendRuntimeCommand).getMockImplementation();
        if (!send) throw new Error("Missing push transport");
        mockRuntime(async (...args) => {
          const ack = await send(...args);
          if (args[1].type === "GitPush")
            await db
              .update(projectGitRemotes)
              .set({ forgeRepoId })
              .where(eq(projectGitRemotes.id, seeded.remote.remoteId));
          return ack;
        });
        const provider = providerForHead(headSha);
        await runPublication(db, seeded.taskId);
        expect(provider.findPullRequests).not.toHaveBeenCalled();
        expect(provider.createPullRequest).not.toHaveBeenCalled();
        expect(
          await db
            .select()
            .from(artifacts)
            .where(and(eq(artifacts.taskId, seeded.taskId), eq(artifacts.type, "pr"))),
        ).toEqual([]);
        expect(
          await db.select().from(taskChannels).where(eq(taskChannels.taskId, seeded.taskId)),
        ).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(
    (["github", "gitlab"] as const).flatMap((providerName) =>
      (["create", "adopt"] as const).map((mode) => ({ providerName, mode })),
    ),
  )(
    "$providerName Result publication $mode records the exact head without attaching a conversation or posting",
    async ({ providerName, mode }) => {
      const host = providerName === "github" ? "github.com" : "gitlab.example";
      const repoUrl = `https://${host}/o/r`;
      const { db, pglite, seeded, headSha } = await fixture(470, "off", false, "running", {
        repoUrl,
        forgeRepoId: "7",
      });
      try {
        await attachRuntime(db, seeded);
        await publishForgeAttachmentLoop(db, seeded, {
          provider: providerName,
        });
        const result = await submit(db, seeded, `publication-channel-${mode}`);
        expect(
          await db.select().from(taskChannels).where(eq(taskChannels.taskId, seeded.taskId)),
        ).toEqual([]);
        reportPush(headSha);
        const provider = providerForHead(headSha);
        provider.createPullRequest.mockResolvedValue({
          id: "9500",
          number: 95,
          webUrl: `${repoUrl}/${providerName === "github" ? "pull" : "-/merge_requests"}/95`,
          sourceRepositoryId: "7",
          targetRepositoryId: "7",
          headSha,
        });
        if (mode === "adopt") {
          const prior: PullRequestStatus = {
            id: "9501",
            number: 95,
            state: "open",
            webUrl: `${repoUrl}/${providerName === "github" ? "pull" : "-/merge_requests"}/95`,
            sourceRepositoryId: "7",
            targetRepositoryId: "7",
            headSha,
            headBranch: "b1",
            targetBranch: "main",
            mergeable: true,
            mergedAt: null,
            mergeCommitSha: null,
          };
          await retainRequest(db, seeded, prior);
          setProviderReplies({
            ...provider,
            getPullRequestStatus: vi.fn().mockResolvedValue(prior),
          });
        }
        await runPublication(db, seeded.taskId);
        expect(
          await loadResultPublicationView(db, {
            taskId: seeded.taskId,
            attemptId: result.attemptId,
          }),
        ).toMatchObject({
          state: "designated",
          designation: { submittedHeadSha: headSha, pullRequestNumber: 95 },
        });
        const producedArtifacts = await db
          .select()
          .from(artifacts)
          .where(eq(artifacts.taskId, seeded.taskId));
        for (const type of ["pr", "branch-pushed"]) {
          const produced = producedArtifacts.find((row) => row.type === type);
          expect(produced?.refData.repository).toEqual({
            provider: providerName,
            host,
            forgeRepoId: "7",
          });
        }
        expect(
          await db.select().from(taskChannels).where(eq(taskChannels.taskId, seeded.taskId)),
        ).toEqual([]);
        expect(
          await db
            .select()
            .from(taskSubscriptions)
            .where(eq(taskSubscriptions.taskId, seeded.taskId)),
        ).toEqual([]);
        expect(
          await db
            .select()
            .from(integrationOutbox)
            .where(eq(integrationOutbox.taskId, seeded.taskId)),
        ).toEqual([]);
        expect(provider.createPullRequest).toHaveBeenCalledTimes(mode === "create" ? 1 : 0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("does not commit the publication, artifact, channel, claim or current notice when publication transaction rolls back", async () => {
    const { db, pglite, seeded, headSha } = await fixture(471);
    try {
      await attachRuntime(db, seeded);
      await publishForgeAttachmentLoop(db, seeded);
      await submit(db, seeded, "publication-channel-rollback");
      reportPush(headSha);
      providerForHead(headSha);
      let inspected = false;
      const rolledBack = rollbackBeforeCommit(db, async (tx) => {
        const channels = await tx
          .select()
          .from(taskChannels)
          .where(eq(taskChannels.taskId, seeded.taskId));
        const publications = await tx
          .select()
          .from(resultAttemptPublications)
          .where(eq(resultAttemptPublications.taskId, seeded.taskId));
        if (!publications.length) return false;
        expect(channels).toEqual([]);
        expect(
          await tx
            .select()
            .from(resultAttemptPublications)
            .where(eq(resultAttemptPublications.taskId, seeded.taskId)),
        ).toHaveLength(1);
        expect(
          await tx
            .select()
            .from(taskSubscriptions)
            .where(eq(taskSubscriptions.taskId, seeded.taskId)),
        ).toHaveLength(0);
        expect(
          await tx
            .select()
            .from(integrationOutbox)
            .where(eq(integrationOutbox.taskId, seeded.taskId)),
        ).toHaveLength(0);
        inspected = true;
        return true;
      });
      await runPublication(rolledBack, seeded.taskId);
      expect(inspected).toBe(true);
      expect(
        await db
          .select()
          .from(resultAttemptPublications)
          .where(eq(resultAttemptPublications.taskId, seeded.taskId)),
      ).toEqual([]);
      expect(
        await db.select().from(taskChannels).where(eq(taskChannels.taskId, seeded.taskId)),
      ).toEqual([]);
      expect(
        await db
          .select()
          .from(taskSubscriptions)
          .where(eq(taskSubscriptions.taskId, seeded.taskId)),
      ).toEqual([]);
      expect(
        await db
          .select()
          .from(integrationOutbox)
          .where(eq(integrationOutbox.taskId, seeded.taskId)),
      ).toEqual([]);
      expect(
        await db
          .select()
          .from(artifacts)
          .where(and(eq(artifacts.taskId, seeded.taskId), eq(artifacts.type, "pr"))),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(
    (["regular", "goal"] as const).flatMap((kind) =>
      (["create", "adopt"] as const).map((mode) => ({ kind, mode })),
    ),
  )(
    "DM-origin $kind Result $mode publishes ordinary task metadata independently of channel routing",
    async ({ kind, mode }) => {
      const { db, pglite, seeded, headSha } = await fixture(
        472,
        "off",
        false,
        kind === "goal" ? "review" : "running",
      );
      try {
        await updateTaskPolicy(db, seeded.taskId, { kind });
        await attachRuntime(db, seeded);
        await publishForgeAttachmentLoop(db, seeded);
        await db
          .update(tasks)
          .set({
            title: "SECRET TASK TITLE",
            integrationOriginChannelKey: "dm-origin",
            automaticResultChannelKey: "dm-origin",
          })
          .where(eq(tasks.id, seeded.taskId));
        const result = await submit(db, seeded, `private-result-${mode}`);
        reportPush(headSha);
        const status = {
          id: "existing-pr",
          number: 95,
          state: "open" as const,
          webUrl: "https://github.com/o/r/pull/95",
          sourceRepositoryId: "7",
          targetRepositoryId: "7",
          headSha,
          headBranch: "b1",
          targetBranch: "main",
          mergeable: true,
          mergedAt: null,
          mergeCommitSha: null,
        };
        const provider = {
          findPullRequests: vi.fn(() => Promise.resolve([])),
          getPullRequestStatus: vi.fn(() => Promise.resolve(status)),
          createPullRequest: vi.fn((_input: CreatePullRequestInput) =>
            Promise.resolve({
              id: status.id,
              number: status.number,
              webUrl: status.webUrl,
              sourceRepositoryId: status.sourceRepositoryId,
              targetRepositoryId: status.targetRepositoryId,
              headSha,
            }),
          ),
          updatePullRequest: vi.fn((_ref: PullRequestRef, _patch: UpdatePullRequestPatch) =>
            Promise.resolve(),
          ),
        };
        if (mode === "adopt") await retainRequest(db, seeded, status);
        setProviderReplies(provider);
        await runPublication(db, seeded.taskId);
        expect(provider.updatePullRequest).not.toHaveBeenCalled();
        expect(provider.createPullRequest).toHaveBeenCalledTimes(mode === "create" ? 1 : 0);
        expect(
          await loadResultPublicationView(db, {
            taskId: seeded.taskId,
            attemptId: result.attemptId,
          }),
        ).toMatchObject({
          state: "designated",
          designation: { pullRequestNumber: 95, submittedHeadSha: headSha },
        });
        if (mode === "create") {
          expect(provider.createPullRequest.mock.calls[0]?.[0].title).toContain(
            "SECRET TASK TITLE",
          );
        }
        expect(
          await db.select().from(taskChannels).where(eq(taskChannels.taskId, seeded.taskId)),
        ).toHaveLength(0);
        expect(
          await db
            .select()
            .from(integrationOutbox)
            .where(eq(integrationOutbox.taskId, seeded.taskId)),
        ).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["open", "merged", "wrong head", "wrong number", "absent"] as const)(
    "target Result links only an exact open PR without create or body update: %s",
    async (scenario) => {
      const { db, pglite, seeded, headSha } = await fixture(2900);
      const ready = vi.spyOn(prHooks, "onPinnedRequestReady");
      try {
        await attachRuntime(db, seeded);
        if (scenario === "absent") await installTestCodeTarget(db, seeded.taskId);
        else await seedLinkedRequest(db, seeded);
        const result = await submit(db, seeded, `target-publication-${scenario}`);
        reportPush(headSha);
        const candidate = (number: number) => ({
          id: String(1000 + number),
          number,
          state: "open" as const,
          webUrl: `https://github.com/o/r/pull/${number}`,
          sourceRepositoryId: "7",
          targetRepositoryId: "7",
          headBranch: "b1",
          targetBranch: "main",
          headSha,
          mergeable: null,
          mergeCommitSha: null,
          mergedAt: null,
        });
        const status =
          scenario === "merged"
            ? { ...candidate(6), state: "merged" as const }
            : scenario === "wrong head"
              ? { ...candidate(6), headSha: "b".repeat(40) }
              : candidate(scenario === "wrong number" ? 8 : 6);
        const provider = {
          getPullRequestStatus: vi.fn(() => Promise.resolve(status)),
          findPullRequests: vi.fn(),
          createPullRequest: vi.fn(),
          updatePullRequest: vi.fn(),
        };
        setProviderReplies(provider);
        await runPublication(db, seeded.taskId);
        if (scenario === "absent") expect(provider.getPullRequestStatus).not.toHaveBeenCalled();
        else expect(provider.getPullRequestStatus).toHaveBeenCalledExactlyOnceWith({ number: 6 });
        expect(provider.findPullRequests).not.toHaveBeenCalled();
        expect(provider.createPullRequest).not.toHaveBeenCalled();
        expect(provider.updatePullRequest).not.toHaveBeenCalled();
        const publication = await loadResultPublicationView(db, {
          taskId: seeded.taskId,
          attemptId: result.attemptId,
        });
        if (scenario === "open") {
          expect(publication).toMatchObject({
            state: "designated",
            designation: { pullRequestNumber: 6, submittedHeadSha: headSha },
          });
          expect(ready).not.toHaveBeenCalled();
        } else {
          expect(publication).toMatchObject({
            state: "failed",
            retryable: true,
            failure: "Triggering pull request could not be verified",
          });
          expect(
            await db
              .select()
              .from(resultAttemptPublications)
              .where(eq(resultAttemptPublications.taskId, seeded.taskId)),
          ).toEqual([]);
        }
      } finally {
        ready.mockRestore();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("publication-origin remote refusal reserves one notice and recovery without re-pushing", async () => {
    const { db, pglite, seeded } = await fixture(2901);
    try {
      await attachRuntime(db, seeded);
      await installTestCodeTarget(db, seeded.taskId);
      const result = await submit(db, seeded, "target-publication-refused");
      const provider = providerForHead("b".repeat(40));
      mockRuntime(async (...args) => {
        if (args[1].type !== "GitPush") throw new Error(`Unexpected ${args[1].type}`);
        const pushId = args[4];
        if (!pushId) throw new Error("Missing publication push id");
        await args[6]?.(() => undefined);
        await settleGitPush(db, {
          pushId,
          outcome: {
            state: "failed",
            error: "ExpectedRemoteRefMoved: external move",
            errorClass: "remote_head_moved",
          },
        });
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: pushId,
          accepted: true,
          result: { pushId, started: true },
        };
      });
      await runPublication(db, seeded.taskId);
      const [push] = await db
        .select()
        .from(gitPushRequests)
        .where(eq(gitPushRequests.taskId, seeded.taskId));
      if (!push) throw new Error("Missing publication push");
      expect(push).toMatchObject({
        origin: "publication",
        errorClass: "remote_head_moved",
        state: "failed",
      });
      expect(
        (await db.select().from(tasks).where(eq(tasks.id, seeded.taskId)))[0]
          ?.codeTargetPushRefusedAt,
      ).not.toBeNull();
      expect(
        await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, seeded.taskId), eq(events.eventType, "SystemPushFailed"))),
      ).toHaveLength(1);
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.notificationId, `git-push-remote-head-moved:${push.id}`)),
      ).toHaveLength(1);
      expect(
        await loadResultPublicationView(db, {
          taskId: seeded.taskId,
          attemptId: result.attemptId,
        }),
      ).toMatchObject({ state: "failed", retryable: false });
      await runEffectSweep(db, { kinds: ["result_publish"], now: new Date(Date.now() + 300_000) });
      expect(
        await db.select().from(gitPushRequests).where(eq(gitPushRequests.taskId, seeded.taskId)),
      ).toHaveLength(1);
      expect(provider.createPullRequest).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    "code_target_pr_not_found",
    "code_target_push_blocked",
    "code_target_repository_mismatch",
    "remote_head_moved",
    "PR branch moved externally; push refused",
  ])("refuses manual publication retry for a terminal target reason: %s", async (reason) => {
    const { db, pglite, seeded } = await fixture(2902);
    try {
      await attachRuntime(db, seeded);
      await installTestCodeTarget(db, seeded.taskId);
      const result = await submit(db, seeded, `terminal-target-${reason}`);
      const owner = await effect(db, seeded.taskId);
      await db
        .update(taskEffects)
        .set({ state: "dead", lastError: reason })
        .where(eq(taskEffects.id, owner.id));
      const before = await effect(db, seeded.taskId);
      expect(
        await loadResultPublicationView(db, {
          taskId: seeded.taskId,
          attemptId: result.attemptId,
        }),
      ).toMatchObject({ state: "failed", retryable: false, failure: reason });
      vi.mocked(sendRuntimeCommand).mockClear();
      await expect(
        retryResultPublication(db, {
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          resultId: result.resultId,
          attemptId: result.attemptId,
        }),
      ).rejects.toThrow("owner is stale");
      expect(await effect(db, seeded.taskId)).toEqual(before);
      expect(
        await db.select().from(gitPushRequests).where(eq(gitPushRequests.taskId, seeded.taskId)),
      ).toEqual([]);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([false, true])(
    "the reached goal owns MR creation and Result adoption (origin-only routing=%s)",
    async (originOnlyRouting) => {
      const { db, pglite, seeded, headSha } = await fixture(450);
      let releaseCreate: () => void = () => undefined;
      const creating = new Promise<void>((resolve) => {
        releaseCreate = resolve;
      });
      let goalRun: ReturnType<typeof mcpSetTaskProgress> | undefined;
      try {
        await updateTaskPolicy(db, seeded.taskId, { kind: "goal" });
        if (originOnlyRouting)
          await db
            .update(tasks)
            .set({
              title: "PRIVATE GOAL TITLE",
              integrationOriginChannelKey: "private-goal-origin",
              automaticResultChannelKey: "private-goal-origin",
            })
            .where(eq(tasks.id, seeded.taskId));
        await attachRuntime(db, seeded);
        reportPush(headSha);
        let created = false;
        const status = {
          id: "goal-mr",
          number: 1,
          state: "open" as const,
          webUrl: "https://github.com/o/r/pull/1",
          sourceRepositoryId: "7",
          targetRepositoryId: "7",
          headSha,
          headBranch: "b1",
          targetBranch: "main",
          mergeable: true,
          mergeCommitSha: null,
          mergedAt: null,
        };
        let lookups = 0;
        const provider = {
          findPullRequests: vi.fn(() => {
            lookups += 1;
            const matches = created ? [status] : [];
            if (lookups > 1) releaseCreate();
            return Promise.resolve(matches);
          }),
          createPullRequest: vi.fn(
            async (_input: import("@/server/git/provider-types").CreatePullRequestInput) => {
              await creating;
              created = true;
              return {
                id: status.id,
                number: status.number,
                webUrl: status.webUrl,
                headSha,
                sourceRepositoryId: "7",
                targetRepositoryId: "7",
              };
            },
          ),
          updatePullRequest: vi.fn((_ref: PullRequestRef, _patch: UpdatePullRequestPatch) =>
            Promise.resolve(),
          ),
        };
        setProviderReplies(provider);
        goalRun = mcpSetTaskProgress(
          db,
          buildMcpSession(seeded, "coordinator", {
            taskKind: "goal",
            taskState: mcpTaskState("running"),
            isGoalie: true,
            scopeTaskId: seeded.taskId,
          }),
          { pct: 100, note: "Ready to publish the goal" },
        );
        await vi.waitFor(
          () => {
            expect(provider.createPullRequest).toHaveBeenCalledOnce();
          },
          {
            timeout: 10_000,
          },
        );
        const result = await submit(db, seeded, "goal-publication-result");
        const [goalEffect] = await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, seeded.taskId),
              eq(taskEffects.effectKind, "goal_reached_publish"),
            ),
          );
        if (!goalEffect) throw new Error("goal publication effect missing");

        const waitRecheckFloor = () => Date.now() + 55_000;
        const resultEffect = await effect(db, seeded.taskId);
        // An unrelated failure and its retry gate survive the wait.
        const unrelatedGate = new Date(Date.now() + 5_000);
        await db
          .update(taskEffects)
          .set({
            lastError: "provider lookup timed out",
            retryLastError: "provider lookup timed out",
            retryAttempts: 2,
            retryFirstFailedAt: new Date(),
            retryNotBefore: unrelatedGate,
          })
          .where(eq(taskEffects.id, resultEffect.id));
        expect(await runPublication(db, seeded.taskId)).toEqual({ outcome: "wait_deferred" });
        expect(await effect(db, seeded.taskId)).toMatchObject({
          state: "pending",
          lastError: "provider lookup timed out",
          retryAttempts: 2,
          retryNotBefore: unrelatedGate,
        });
        // The wait clears only the persisted compatibility diagnostic and its gate,
        // publishing a versioned Results refresh so an open drawer leaves failed/Retry.
        const socket = new MockWebSocket();
        registerUiTaskSubscriber(seeded.taskId, asWs(socket), "verbose", {
          membershipId: seeded.membershipId,
          accountId: seeded.accountId,
          userId: seeded.userId,
          projectId: seeded.projectId,
        });
        await db
          .update(taskEffects)
          .set({
            lastError: "waiting for the goal publication owner",
            retryLastError: "waiting for the goal publication owner",
            retryAttempts: 4,
            retryFirstFailedAt: new Date(),
            retryNotBefore: new Date(Date.now() + 5_000),
          })
          .where(eq(taskEffects.id, resultEffect.id));
        const [beforeCleanup] = await db
          .select({ seq: tasks.cardChangeSeq })
          .from(tasks)
          .where(eq(tasks.id, seeded.taskId));
        const deferred = await runPublication(db, seeded.taskId);
        expect(provider.createPullRequest).toHaveBeenCalledOnce();
        expect(deferred).toEqual({ outcome: "wait_deferred" });
        await vi.waitFor(() => {
          expect(
            resultFrames(socket).some(
              (frame) =>
                (frame.toVersion ?? 0) > (beforeCleanup?.seq ?? 0) &&
                frame.lazySlices?.includes("results"),
            ),
          ).toBe(true);
        });
        expect(provider.findPullRequests).toHaveBeenCalledOnce();
        const waiting = await effect(db, seeded.taskId);
        expect(waiting).toMatchObject({
          state: "pending",
          lastError: null,
          retryLastError: null,
          retryAttempts: 0,
          retryNotBefore: null,
        });
        expect(waiting.availableAt.getTime()).toBeGreaterThanOrEqual(waitRecheckFloor());
        expect(
          await loadResultPublicationView(db, {
            taskId: seeded.taskId,
            attemptId: result.attemptId,
          }),
        ).toMatchObject({ state: "pending", failure: null });
        // A Result still backed off behind a stored legacy wait is woken and cleaned too.
        await db
          .update(taskEffects)
          .set({
            lastError: "waiting for the goal publication owner",
            retryLastError: "waiting for the goal publication owner",
            retryAttempts: 4,
            retryFirstFailedAt: new Date(),
            retryNotBefore: new Date(Date.now() + 30_000),
          })
          .where(eq(taskEffects.id, resultEffect.id));
        releaseCreate();
        await goalRun;
        // The progress command only queues the owner's sweep; wait for its persisted settlement.
        await vi.waitFor(async () => {
          expect(
            (await db.select().from(taskEffects).where(eq(taskEffects.id, goalEffect.id)))[0]
              ?.state,
          ).toBe("succeeded");
        });
        const woken = await effect(db, seeded.taskId);
        expect(woken).toMatchObject({
          state: "pending",
          lastError: null,
          retryAttempts: 0,
          retryNotBefore: null,
        });
        expect(woken.availableAt.getTime()).toBeLessThanOrEqual(Date.now());
        // A stale pre-lock owner observation must not defer an already settled goal.
        const ownerRead = vi
          .spyOn(goalPublicationOwner, "loadGoalPublicationOwner")
          .mockResolvedValueOnce({
            id: goalEffect.id,
            state: "leased",
            failureNotice: null,
            lastError: null,
          });
        try {
          expect(await runPublication(db, seeded.taskId)).toEqual({ outcome: "settled" });
          expect(
            ownerRead.mock.calls
              .slice(1)
              .some(
                ([tx, taskId, cycle]) =>
                  !("$client" in tx) &&
                  taskId === seeded.taskId &&
                  cycle === goalEffect.originCycle,
              ),
          ).toBe(true);
        } finally {
          ownerRead.mockRestore();
        }
        expect(provider.findPullRequests).toHaveBeenCalledOnce();
        expect(provider.createPullRequest).toHaveBeenCalledOnce();
        expect(provider.updatePullRequest).not.toHaveBeenCalled();
        if (originOnlyRouting)
          expect(provider.createPullRequest.mock.calls[0]?.[0].title).toContain(
            "PRIVATE GOAL TITLE",
          );
        expect(
          await loadResultPublicationView(db, {
            taskId: seeded.taskId,
            attemptId: result.attemptId,
          }),
        ).toMatchObject({
          state: "designated",
          designation: { pullRequestNumber: 1, submittedHeadSha: headSha },
        });
        const prs = await db
          .select()
          .from(artifacts)
          .where(and(eq(artifacts.taskId, seeded.taskId), eq(artifacts.type, "pr")));
        expect(prs).toHaveLength(1);
        expect((await effect(db, seeded.taskId)).state).toBe("succeeded");
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, goalEffect.id)))[0]?.state,
        ).toBe("succeeded");
      } finally {
        releaseCreate();
        await goalRun;
        await destroyTestDatabase(pglite);
      }
    },
    120_000,
  );

  /** Runtime command cache retains body fingerprints and both accepted and rejected ACKs. */
  function cachedPush(headSha: string, first: "accepted" | "rejected" | "timeout" = "accepted") {
    const cache = new Map<string, { body: string; rejection: string | null }>();
    const sentIds: string[] = [];
    let executions = 0;
    mockRuntime(async (...args) => {
      const id = args[4];
      if (!id || args[1].type !== "GitPush") throw new Error("expected durable GitPush");
      const dispatchState = { sent: false };
      await args[6]?.(() => {
        dispatchState.sent = true;
      });
      if (!dispatchState.sent) throw new Error("repository command escaped its dispatch fence");
      sentIds.push(id);
      const body = serializeControlPlaneMessage(wireEnvelopeOf(args));
      const cached = cache.get(id);
      if (cached && cached.body !== body)
        throw new CommandAckRejectedError(id, "command id body collision");
      if (cached?.rejection) throw new CommandAckRejectedError(id, cached.rejection);
      if (!cached) {
        executions += 1;
        const rejection = executions === 1 && first === "rejected" ? "push refused" : null;
        cache.set(id, { body, rejection });
        if (rejection) throw new CommandAckRejectedError(id, rejection);
        if (executions === 1 && first === "timeout") {
          // The runtime started the push; only its ACK was lost. Its
          // GitPushFinished comes later, from the test.
          throw new CommandAckTimeoutError({
            runtimeId: args[0],
            commandId: id,
            commandType: "GitPush",
            dispatchedAt: new Date(),
            timeoutMs: 30_000,
          });
        }
      }
      // The runtime's GitPushFinished for the started push. Settlement is a
      // CAS, so a cached re-ACK reports again without effect.
      await settleGitPush(getDb(), {
        pushId: id,
        runtimeId: args[0],
        authenticatedReport: { branch: args[1].branch },
        outcome: { state: "succeeded", headSha },
      });
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: id,
        accepted: true,
        result: { pushId: id, started: true },
      };
    });
    return { sentIds, executions: () => executions };
  }

  /** Records the coordinator's process facts the way starts, stops and runtime reports do. */
  async function coordinatorProcess(
    db: AppDb,
    seeded: { taskId: string; coordinator: { id: number } },
  ) {
    const [agent] = await db.select().from(agents).where(eq(agents.id, seeded.coordinator.id));
    const coordinator = must(agent, "coordinator");
    const identity = {
      agentId: coordinator.id,
      runtimeId: must(coordinator.runtimeId, "coordinator runtime"),
      executionGeneration: coordinator.executionGeneration,
      spawnIncarnationId: must(coordinator.turnIncarnationId, "coordinator incarnation"),
    };
    const update = (values: Partial<typeof agents.$inferInsert>) =>
      db.update(agents).set(values).where(eq(agents.id, coordinator.id));
    async function append(payload: AgentLifecycleEventPayload) {
      const [current] = await db.select().from(agents).where(eq(agents.id, coordinator.id));
      const applied = await db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: seeded.taskId,
          agentId: coordinator.id,
          previousLifecycleEventId: current?.lastLifecycleEventId ?? null,
          dedupeKey: ulid(),
          source: "system",
          payload,
        }),
      );
      expect(applied.applied).toBe(true);
    }
    const starts = and(
      eq(taskEffects.taskId, seeded.taskId),
      eq(taskEffects.effectKind, "runtime_spawn"),
    );
    await db
      .update(tasks)
      .set({ runtimeId: identity.runtimeId })
      .where(eq(tasks.id, seeded.taskId));
    return {
      coordinator,
      identity,
      /** Name the next process before it exists, as arming a start does. */
      async armStart() {
        identity.spawnIncarnationId = crypto.randomUUID();
        await update({
          runtimeId: identity.runtimeId,
          turnIncarnationId: identity.spawnIncarnationId,
          turnEpoch: 0,
          intentionalStopAt: null,
          stopReason: null,
          retryNotBefore: null,
          retryReason: null,
        });
        await db.insert(taskEffects).values({
          id: ulid(),
          taskId: seeded.taskId,
          originCycle: 1,
          effectKind: "runtime_spawn",
          target: String(coordinator.id),
          agentId: String(coordinator.id),
          runtimeId: identity.runtimeId,
          executionGeneration: identity.executionGeneration,
          spawnIncarnationId: identity.spawnIncarnationId,
          payload: {},
        });
        return identity.spawnIncarnationId;
      },
      /** The runtime accepted the start but has not reported a process. */
      async acceptStart() {
        await db.update(taskEffects).set({ state: "succeeded" }).where(starts);
        await update({ runtimeSpawnAcceptedIncarnationId: identity.spawnIncarnationId });
      },
      async confirmStart(pid: number) {
        await append({ type: "AgentLifecycleSpawned", ...identity, pid, turnEpoch: 1 });
        await db.update(taskEffects).set({ state: "succeeded" }).where(starts);
      },
      async failStart(retryNotBefore: Date | null) {
        await append({ type: "AgentLifecycleSpawnFailed", ...identity, error: "no capacity" });
        await db.update(taskEffects).set({ state: "dead" }).where(starts);
        await update({ retryNotBefore, retryReason: retryNotBefore && "network" });
      },
      async sleep(stopReason: "idle_ttl" | "dormancy_park" = "idle_ttl", exit = true) {
        await append({ type: "AgentLifecycleStopRequested", ...identity, reason: stopReason });
        await update({ intentionalStopAt: new Date(), stopReason });
        if (exit)
          await append({
            type: "AgentLifecycleExited",
            ...identity,
            exitCode: 0,
            signal: null,
            reason: "stopped",
          });
        await update({ runtimeId: null, turnIncarnationId: null, state: "unknown" });
      },
      async crash(retryNotBefore: Date) {
        await append({
          type: "AgentLifecycleExited",
          ...identity,
          exitCode: 1,
          signal: null,
          reason: "error",
        });
        await update({ retryNotBefore, retryReason: "network" });
      },
    };
  }

  const gitPushSends = () =>
    vi.mocked(sendRuntimeCommand).mock.calls.filter(([, command]) => command.type === "GitPush");

  it.each([
    "wake armed",
    "wake accepted",
    "start retry scheduled",
    "armed before send",
    "armed during send",
  ] as const)("waits for a coordinator start, then publishes (%s)", async (mode) => {
    const { db, pglite, seeded, headSha } = await fixture(3165);
    try {
      await attachRuntime(db, seeded);
      const process = await coordinatorProcess(db, seeded);
      await process.confirmStart(123);
      const result = await submit(db, seeded, "publication-during-start");
      await process.sleep();
      const provider = providerForHead(headSha);
      const view = () =>
        loadResultPublicationView(db, { taskId: seeded.taskId, attemptId: result.attemptId });
      const reserved = mode === "armed before send" || mode === "armed during send";
      if (mode === "armed before send") {
        mockRuntime(() =>
          Promise.reject(
            new CommandNotDispatchedError("runtime socket closed", { sessionUnavailable: true }),
          ),
        );
        await runPublication(db, seeded.taskId);
        expect(await db.select().from(gitPushRequests)).toMatchObject([
          { state: "dispatching", sendAttempts: 0 },
        ]);
        vi.mocked(sendRuntimeCommand).mockClear();
      }
      const push = cachedPush(headSha);
      if (mode === "armed during send") {
        const send = must(vi.mocked(sendRuntimeCommand).getMockImplementation(), "push runtime");
        vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
          await process.armStart();
          return send(...args);
        });
      } else await process.armStart();
      if (mode === "wake accepted") await process.acceptStart();
      if (mode === "start retry scheduled") await process.failStart(new Date(Date.now() + 60_000));

      const before = await effect(db, seeded.taskId);
      for (let recheck = 0; recheck < 2; recheck++)
        expect(await runPublication(db, seeded.taskId)).toEqual({ outcome: "wait_deferred" });
      expect(push.executions()).toBe(0);
      expect(provider.createPullRequest).not.toHaveBeenCalled();
      expect(await effect(db, seeded.taskId)).toMatchObject({
        state: "pending",
        lastError: null,
        failureNotice: null,
        retryAttempts: before.retryAttempts,
        retryNotBefore: before.retryNotBefore,
        // Only a released reservation needs a new push id.
        resultPublishPushSequence: reserved ? 1 : 0,
      });
      expect(await view()).toMatchObject({ state: "pending", failure: null });
      const waiting = await db.select().from(gitPushRequests);
      expect(waiting.map(({ state, sendAttempts }) => ({ state, sendAttempts }))).toEqual(
        reserved ? [{ state: "failed", sendAttempts: 0 }] : [],
      );
      expect(await chatFailures(db, seeded.taskId)).toEqual([]);

      const incarnation =
        mode === "start retry scheduled"
          ? await process.armStart()
          : must(
              (await db.select().from(agents).where(eq(agents.id, seeded.coordinator.id)))[0]
                ?.turnIncarnationId,
              "armed incarnation",
            );
      if (mode === "start retry scheduled")
        expect(await runPublication(db, seeded.taskId)).toEqual({ outcome: "wait_deferred" });
      vi.mocked(sendRuntimeCommand).mockClear();
      await process.confirmStart(456);
      await runPublication(db, seeded.taskId);
      expect(push.executions()).toBe(1);
      expect(gitPushSends().map(([, command]) => command)).toMatchObject([
        { pinned: { expectedSpawnIncarnationId: incarnation } },
      ]);
      expect(await view()).toMatchObject({
        state: "designated",
        designation: { submittedHeadSha: headSha },
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("settles a push that finishes after a wake is armed", async () => {
    const { db, pglite, seeded, headSha } = await fixture(3166);
    try {
      await attachRuntime(db, seeded);
      const process = await coordinatorProcess(db, seeded);
      await process.confirmStart(123);
      await submit(db, seeded, "wake-during-push");
      await process.sleep();
      providerForHead(headSha);
      mockRuntime(async (...args) => {
        await args[6]?.(() => undefined);
        const id = args[4] ?? "";
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: id,
          accepted: true,
          result: { pushId: id, started: true },
        };
      });
      await runPublication(db, seeded.taskId);
      const [running] = await db.select().from(gitPushRequests);
      expect(running).toMatchObject({ state: "running", sendAttempts: 1 });
      await process.armStart();
      expect(
        await settleGitPush(db, {
          pushId: must(running, "running push").id,
          runtimeId: must(running, "running push").runtimeId,
          authenticatedReport: { branch: "b1" },
          outcome: { state: "succeeded", headSha },
        }),
      ).toMatchObject({ settled: true });
      expect(await db.select().from(gitPushRequests)).toMatchObject([
        { state: "succeeded", headSha, sendAttempts: 1 },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    "idle_ttl",
    "dormancy_park",
    "crashed with a retry",
    "respawned",
    "no exit",
    "mismatched exit",
  ] as const)(
    "requires exact parked checkout evidence for Result publication after %s",
    async (reason) => {
      const { db, pglite, seeded, headSha } = await fixture(2201);
      try {
        await attachRuntime(db, seeded);
        const process = await coordinatorProcess(db, seeded);
        const { coordinator, identity } = process;
        await process.confirmStart(123);
        const result = await submit(db, seeded, "parked-publication");
        if (reason === "crashed with a retry") await process.crash(new Date(Date.now() + 60_000));
        else
          await process.sleep(
            reason === "dormancy_park" ? reason : "idle_ttl",
            reason !== "no exit",
          );
        if (reason === "respawned") {
          await process.armStart();
          await process.confirmStart(456);
        } else if (reason === "mismatched exit") {
          const different = await createTestRuntime(db, { accountId: seeded.accountId });
          const authority = registerStubRuntimeSocket(different.runtimeId);
          publicationAuthorities.set(different.runtimeId, authority);
          await connectTestRuntime(db, different.runtimeId, { session: authority });
          await db
            .update(tasks)
            .set({ runtimeId: different.runtimeId })
            .where(eq(tasks.id, seeded.taskId));
        }
        const push = cachedPush(headSha);
        const provider = providerForHead(headSha);
        await runPublication(db, seeded.taskId);
        const sends = gitPushSends();
        const view = await loadResultPublicationView(db, {
          taskId: seeded.taskId,
          attemptId: result.attemptId,
        });
        if (reason === "no exit" || reason === "mismatched exit") {
          expect(sends).toHaveLength(0);
          expect(await db.select().from(gitPushRequests)).toEqual([]);
          expect(provider.createPullRequest).not.toHaveBeenCalled();
          expect(view).toMatchObject({ designation: null });
        } else {
          expect(push.executions()).toBe(1);
          expect(sends).toHaveLength(1);
          expect(sends[0]?.[0]).toBe(identity.runtimeId);
          expect(sends[0]?.[1]).toMatchObject({
            type: "GitPush",
            branch: "b1",
            pinned: {
              expectedExecutionGeneration: identity.executionGeneration,
              expectedSpawnIncarnationId: identity.spawnIncarnationId,
              worktreePath: coordinator.worktreePath,
            },
          });
          expect(view).toMatchObject({
            state: "designated",
            designation: { submittedHeadSha: headSha },
          });
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["idle_ttl", "dormancy_park"] as const)(
    "validation PASS arms publication while %s, then publishes after respawn or continued parking",
    async (reason) => {
      const { db, pglite, seeded, headSha } = await fixture(2210, "light");
      try {
        await seedVerifiedGitCoordinator(db, seeded, {
          repoUrl: "https://github.com/o/r",
          verifiedOwner: {
            provider: "github",
            forgeOrigin: "https://github.com",
            repositoryId: "7",
          },
        });
        await attachRuntime(db, seeded);
        const [coordinator] = await db
          .select()
          .from(agents)
          .where(eq(agents.id, seeded.coordinator.id));
        if (!coordinator?.runtimeId || !coordinator.turnIncarnationId)
          throw new Error("coordinator process identity missing");
        const runtimeId = coordinator.runtimeId;
        const stoppedIdentity = {
          agentId: coordinator.id,
          runtimeId,
          executionGeneration: coordinator.executionGeneration,
          spawnIncarnationId: coordinator.turnIncarnationId,
        };
        async function append(payload: AgentLifecycleEventPayload) {
          const [owner] = await db
            .select()
            .from(agents)
            .where(eq(agents.id, stoppedIdentity.agentId));
          if (!owner) throw new Error("coordinator owner missing");
          await db.transaction((tx) =>
            appendAndProjectAgentLifecycle(tx, {
              taskId: seeded.taskId,
              agentId: owner.id,
              previousLifecycleEventId: owner.lastLifecycleEventId,
              dedupeKey: ulid(),
              source: "system",
              payload,
            }),
          );
        }
        await append({ type: "AgentLifecycleSpawnRequested", ...stoppedIdentity });
        await append({ type: "AgentLifecycleSpawned", ...stoppedIdentity, pid: 123, turnEpoch: 1 });
        await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, seeded.taskId));
        await createValidatorTopology(db, seeded, { count: 1 });
        await spendCoordinatorReviewDream(db, seeded);
        const result = await submit(db, seeded, `task-1029-${reason}`);
        expect(result).toMatchObject({ review: "awaiting_validation" });
        expect(
          await db
            .select()
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, seeded.taskId),
                eq(taskEffects.effectKind, "result_publish"),
              ),
            ),
        ).toHaveLength(0);
        const [pass] = await db
          .select()
          .from(validations)
          .where(eq(validations.attemptId, result.attemptId));
        if (!pass) throw new Error("Result validation pass missing");

        if (reason === "idle_ttl") {
          const now = new Date();
          await append({
            type: "AgentLifecycleStateChanged",
            ...stoppedIdentity,
            state: "idle",
            turnEpoch: 1,
            runtimeObservedAt: new Date(
              now.getTime() - IDLE_AGENT_PROCESS_TTL_MS - 1_000,
            ).toISOString(),
          });
          await expect(
            sweepIdleAgentProcesses(now, {
              db,
              isRuntimeConnected: () => true,
              dispatch: vi.fn(() => Promise.resolve()),
            }),
          ).resolves.toMatchObject({ parkedAgentIds: [coordinator.id] });
        } else {
          await append({ type: "AgentLifecycleStopRequested", ...stoppedIdentity, reason });
          await db
            .update(agents)
            .set({ intentionalStopAt: new Date(), stopReason: reason })
            .where(eq(agents.id, coordinator.id));
        }
        await append({
          type: "AgentLifecycleExited",
          ...stoppedIdentity,
          exitCode: 0,
          signal: null,
          reason: "stopped",
        });
        const [stopped] = await db.select().from(agents).where(eq(agents.id, coordinator.id));
        expect(stopped).toMatchObject({
          state: "unknown",
          pid: null,
          stopReason: reason,
        });

        expect(stopped?.intentionalStopAt).toBeInstanceOf(Date);

        await expect(
          settleRoundIfTerminal(db, {
            validationId: pass.id,
            status: "completed",
            summary: "PASS. No findings.",
          }),
        ).resolves.toMatchObject({ settled: true });
        const armed = await effect(db, seeded.taskId);
        expect(armed).toMatchObject({
          state: "pending",
          payload: {
            attemptId: result.attemptId,
            submittedHeadSha: headSha,
            spawnIncarnationId: stoppedIdentity.spawnIncarnationId,
          },
        });
        let publishedIncarnation: string;
        if (reason === "idle_ttl") {
          expect(
            await db
              .select()
              .from(taskEffects)
              .where(
                and(
                  eq(taskEffects.taskId, seeded.taskId),
                  eq(taskEffects.effectKind, "agent_spawn_request"),
                  eq(
                    taskEffects.target,
                    `${String(coordinator.id)}:${String(coordinator.executionGeneration)}`,
                  ),
                ),
              ),
          ).toHaveLength(1);
          // Settle the admitted background wake before installing synthetic process evidence.
          await flushBackgroundWork();
          const resumedIdentity = { ...stoppedIdentity, spawnIncarnationId: crypto.randomUUID() };
          expect(resumedIdentity.spawnIncarnationId).not.toBe(stoppedIdentity.spawnIncarnationId);
          publishedIncarnation = resumedIdentity.spawnIncarnationId;
          await append({ type: "AgentLifecycleSpawnRequested", ...resumedIdentity });
          await append({
            type: "AgentLifecycleSpawned",
            ...resumedIdentity,
            pid: 456,
            turnEpoch: 0,
          });
          await db
            .update(agents)
            .set({ intentionalStopAt: null, stopReason: null })
            .where(eq(agents.id, coordinator.id));
          expect(
            (await db.select().from(agents).where(eq(agents.id, coordinator.id)))[0],
          ).toMatchObject({ turnIncarnationId: resumedIdentity.spawnIncarnationId, pid: 456 });
        } else {
          // PASS wakes the coordinator. A later reversible stop needs its own
          // canonical checkout witness; the predecessor's exit cannot authorize it.
          await flushBackgroundWork();
          const resumedIdentity = { ...stoppedIdentity, spawnIncarnationId: crypto.randomUUID() };
          await db
            .update(agents)
            .set({ state: "unknown", pid: null, turnIncarnationId: null })
            .where(eq(agents.id, coordinator.id));
          await append({ type: "AgentLifecycleSpawnRequested", ...resumedIdentity });
          await append({
            type: "AgentLifecycleSpawned",
            ...resumedIdentity,
            pid: 456,
            turnEpoch: 0,
          });
          await append({ type: "AgentLifecycleStopRequested", ...resumedIdentity, reason });
          await db
            .update(agents)
            .set({ intentionalStopAt: new Date(), stopReason: reason })
            .where(eq(agents.id, coordinator.id));
          await append({
            type: "AgentLifecycleExited",
            ...resumedIdentity,
            exitCode: 0,
            signal: null,
            reason: "stopped",
          });
          await db
            .update(agents)
            .set({ runtimeId: null, turnIncarnationId: null })
            .where(eq(agents.id, coordinator.id));
          publishedIncarnation = resumedIdentity.spawnIncarnationId;
        }

        const [beforePublish] = await db.select().from(agents).where(eq(agents.id, coordinator.id));
        if (reason === "dormancy_park") {
          const [last] = await db
            .select({ type: events.eventType })
            .from(events)
            .where(
              eq(events.id, must(beforePublish?.lastLifecycleEventId, "last lifecycle event")),
            );
          expect(last?.type).toBe("AgentLifecycleExited");
          expect(beforePublish).toMatchObject({
            state: "unknown",
            pid: null,
            processUnconfirmedAt: null,
            shutdownRequestedAt: null,
            runtimeId: null,
            turnIncarnationId: null,
            stopReason: reason,
          });
        }
        vi.mocked(sendRuntimeCommand).mockClear();
        const push = cachedPush(headSha);
        const provider = providerForHead(headSha);
        await expect(
          runEffectSweep(db, { kinds: ["result_publish"], effectIds: [armed.id] }),
        ).resolves.toMatchObject({ claimed: 1, completed: 1 });
        expect(push.executions()).toBe(1);
        const pushes = vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter(([, command]) => command.type === "GitPush");
        expect(pushes).toHaveLength(1);
        const [sent] = pushes;
        if (!sent) throw new Error("GitPush dispatch missing");
        const [sentRuntime, command] = sent;
        expect(sentRuntime).toBe(runtimeId);
        expect(command).toMatchObject({
          credentialExpiresAt: null,
          type: "GitPush",
          branch: "b1",
        });
        expect(command).toMatchObject({
          pinned: {
            expectedExecutionGeneration: stoppedIdentity.executionGeneration,
            expectedSpawnIncarnationId: publishedIncarnation,
          },
        });
        const pushed = await db
          .select()
          .from(artifacts)
          .where(and(eq(artifacts.taskId, seeded.taskId), eq(artifacts.type, "branch-pushed")));
        expect(pushed).toHaveLength(1);
        expect(pushed[0]?.refData).toMatchObject({
          branch: "b1",
          sha: headSha,
        });
        expect(provider.createPullRequest).toHaveBeenCalledOnce();
        expect(
          await loadResultPublicationView(db, {
            taskId: seeded.taskId,
            attemptId: result.attemptId,
          }),
        ).toMatchObject({ state: "designated", designation: { submittedHeadSha: headSha } });
        expect(
          await db
            .select()
            .from(resultAttemptPublications)
            .where(eq(resultAttemptPublications.attemptId, result.attemptId)),
        ).toHaveLength(1);
        expect(
          await db
            .select()
            .from(events)
            .where(and(eq(events.taskId, seeded.taskId), eq(events.eventType, "ResultPublished"))),
        ).toMatchObject([{ payload: { attemptId: result.attemptId } }]);
        expect(
          await db
            .select()
            .from(events)
            .where(
              and(
                eq(events.taskId, seeded.taskId),
                eq(events.eventType, "ResultPublicationFailed"),
              ),
            ),
        ).toHaveLength(0);
        expect(await effect(db, seeded.taskId)).toMatchObject({ state: "succeeded" });
        // Publication never touches the coordinator's process row.
        expect(
          (await db.select().from(agents).where(eq(agents.id, coordinator.id)))[0],
        ).toMatchObject({
          state: beforePublish?.state,
          pid: beforePublish?.pid,
          stopReason: beforePublish?.stopReason,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  async function expectCheckoutRefusal(
    db: Parameters<typeof submit>[0],
    seeded: Awaited<ReturnType<typeof scaffoldTask>>,
    reason: string,
  ) {
    await expect(submit(db, seeded, `invalid-checkout-${reason}`), reason).rejects.toThrow(
      "Result checkout no longer matches",
    );
    expect(await db.select().from(resultAttempts)).toEqual([]);
    expect(
      await db.select().from(taskEffects).where(eq(taskEffects.effectKind, "result_publish")),
    ).toEqual([]);
  }
  it("refuses a converted checkout before committing a Result: identity, path, transport or unsafe URL", async () => {
    const { db, pglite, seeded } = await fixture(9997);
    try {
      const { a, b } = await pinConvertedTask(db, seeded);
      await attachRuntime(db, seeded);
      const { projectId } = seeded;
      for (const reason of ["identity", "path", "transport", "unsafe"]) {
        const repoUrl =
          reason === "path" ? b.repoUrl : reason === "unsafe" ? a.repoUrl + "?ref=test" : a.repoUrl;
        await db
          .update(agents)
          .set({
            executionRepo: {
              kind: "git",
              projectId,
              repoUrl,
              effectiveRepoUrl: reason === "transport" ? b.repoUrl : repoUrl,
              gitProvider: "github",
              defaultBranch: "main",
              readOnly: false,
              verifiedOwner: {
                provider: "github",
                forgeOrigin: "https://github.com",
                repositoryId: reason === "identity" ? "8" : "7",
              },
            },
          })
          .where(eq(agents.id, seeded.coordinator.id));
        await expectCheckoutRefusal(db, seeded, reason);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a converted checkout before committing a Result: conflict after probe", async () => {
    const { db, pglite, seeded } = await fixture(9997);
    try {
      const { a } = await pinConvertedTask(db, seeded);
      await attachRuntime(db, seeded);
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async () => {
        await db
          .update(projectGitRemotes)
          .set({ repositoryConflictRevision: crypto.randomUUID() })
          .where(eq(projectGitRemotes.id, a.id));
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: "probe",
          accepted: true,
          result: { gitBacked: true },
        };
      });
      await expectCheckoutRefusal(db, seeded, "conflict");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["missing", "retired", "conflict"])(
    "refuses converted Code submission and validation for a %s pin",
    async (reason) => {
      const { db, pglite, seeded } = await fixture(9998);
      try {
        const { a } = await pinConvertedTask(db, seeded);
        if (reason === "missing")
          await db
            .update(tasks)
            .set({ remoteId: null, baseBranch: null })
            .where(eq(tasks.id, seeded.taskId));
        else if (reason === "retired") {
          const { retireProjectRemote } = await import("@/server/git/project-remotes");
          await db.transaction((tx) => retireProjectRemote(tx, a, "retiring"));
          await db.transaction((tx) => retireProjectRemote(tx, a, "retired"));
        } else
          await db
            .update(projectGitRemotes)
            .set({ repositoryConflictRevision: crypto.randomUUID() })
            .where(eq(projectGitRemotes.id, a.id));
        const { requestValidation } = await import("@/server/engine/validation");
        await expect(
          requestValidation(db, {
            taskId: seeded.taskId,
            kind: "result",
            participantUserId: seeded.userId,
            requesterUserId: seeded.userId,
          }),
        ).rejects.toThrow("Result repository unavailable");
        await expect(submit(db, seeded, "invalid-pin")).rejects.toThrow(
          "Result checkout no longer matches",
        );
        expect(await db.select().from(resultAttempts)).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
  it.each([
    "late",
    "different",
    "original-first",
    "newer",
    "direct-resume",
    "ssh",
    "takeover",
    "resume",
    "stale-renewal",
  ])(
    "pinned Result (%s) claims and retries the B code target independently of retained PR blocks",
    async (mode) => {
      const { db, pglite, seeded, headSha } = await fixture(9988);
      const { createGitPat } = await import("@/server/git/pat-lifecycle");
      const { gitTokenBinding, sshKeyBinding } = await import("@/lib/sealed-secret");
      try {
        await attachRuntime(db, seeded);
        await installTestCodeTarget(db, seeded.taskId, { forgeRepoId: "7" });
        const result = await submit(db, seeded, "pinned-result");
        const pending = await effect(db, seeded.taskId);
        const { taskId, accountId, projectId } = seeded;
        const origin = "https://github.com";
        const repoUrl = origin + "/o/r";
        const checkoutUrl =
          mode === "resume" || mode === "stale-renewal" ? origin + "/O/R.git" : repoUrl;
        const [agent] = await db.select().from(agents).where(eq(agents.id, seeded.coordinator.id));
        const runtimeId = must(agent?.runtimeId, "runtime");
        const remote = seeded.remote;
        await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, taskId));
        await db
          .update(agents)
          .set({
            executionProjectId: projectId,
            executionRepo: {
              kind: "git",
              projectId,
              gitProvider: "github",
              repoUrl: checkoutUrl,
              effectiveRepoUrl: checkoutUrl,
              defaultBranch: mode === "resume" ? "legacy-default" : "main",
              readOnly: false,
              verifiedOwner: { provider: "github", forgeOrigin: origin, repositoryId: "7" },
            },
          })
          .where(eq(agents.id, seeded.coordinator.id));
        const sibling = await attachFixtureRepository(db, seeded, {
          repoUrl: origin + "/o/a",
          forgeRepoId: "8",
          name: "sibling",
        });
        await db.transaction((tx) => setDefaultProjectRemote(tx, sibling));
        mockRuntime(async (...args) => {
          const command = args[1];
          if (command.type !== "ProviderOp" || command.op.type !== "verifyGitPatRepository")
            throw new Error(command.type);
          await args[6]?.(() => undefined);
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            accepted: true,
            commandId: args[4] ?? "pat",
            result: {
              ok: true,
              value: {
                gitProvider: "github",
                repoId: "7",
                repoUrl,
                owner: { userId: "100", login: "operator", email: null },
                expiresAt: new Date(Date.now() + 3600000).toISOString(),
                membershipExpiresAt: null,
              },
            },
          };
        });
        // Keep one eligible credential for B as this test installs a new verified PAT.
        await db
          .update(accountIntegrations)
          .set({ disabledAt: new Date(), disabledReason: "disconnected" })
          .where(
            and(
              eq(accountIntegrations.accountId, accountId),
              eq(accountIntegrations.provider, "git_pat"),
            ),
          );
        const pat = await createGitPat(db, {
          accountId,
          actorUserId: seeded.userId,
          gitProvider: "github",
          repoUrls: [repoUrl],
          token: await sealTestSecret(db, accountId, "test-pat", gitTokenBinding(origin)),
          access: { mode: "selected_projects", projectIds: [projectId] },
        });
        const [slot] = await db
          .select()
          .from(secrets)
          .where(eq(secrets.scopeId, pat.integrationId));
        const key = "pat:" + must(slot, "PAT").id;
        const repos = ["7", "8"].map(
          (id) =>
            ({
              id: ulid(),
              accountId,
              system: "github",
              scopeKey: "repo:github:github.com:" + id,
              firstFailedAt: new Date(),
              failureCount: 1,
              disposition: "transient",
              blockedAt: id === "8" ? new Date() : null,
            }) as const,
        );
        await db.insert(externalFailureCauses).values(
          repos.flatMap((cause) => [
            {
              ...cause,
              credentialKey: "pat:test",
              workKind: "forge_publish:findPullRequests",
              blockedAt: new Date(),
            },
            { ...cause, id: ulid(), credentialKey: key, workKind: "forge_publish:push" },
          ]),
        );
        await db.insert(externalFailureBlockedWork).values(
          repos.map(({ id }) => ({
            causeId: id,
            taskId,
            projectId,
            workId: pending.id,
            workKind: "task_effects" as const,
            blockedAt: new Date(),
          })),
        );
        const links = await db.select().from(externalFailureBlockedWork);
        vi.mocked(sendRuntimeCommand).mockClear();
        const entered = Promise.withResolvers<boolean>();
        const release = Promise.withResolvers<boolean>();
        mockRuntime(async (...args) => {
          const command = args[1];
          await args[6]?.(() => undefined);
          if (command.type === "RefuseGitPushCredentialRenewal")
            return {
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: "refusal",
              accepted: true,
            };
          if (command.type === "RenewGitPushCredential") {
            entered.resolve(true);
            await release.promise;
          } else if (command.type !== "GitPush" && command.type !== "GitPushSsh")
            throw new Error(command.type);
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: args[4] ?? "test",
            accepted: true,
            result: { pushId: command.pushId, started: true },
          };
        });
        const incarnation = crypto.randomUUID();
        if (mode === "resume")
          await db
            .update(agents)
            .set({ turnIncarnationId: incarnation })
            .where(eq(agents.id, seeded.coordinator.id));
        if (mode === "takeover") {
          const write = vi.fn();
          vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
            const [counted] = await db.select().from(gitPushRequests);
            expect(counted).toMatchObject({ id: args[4], state: "dispatching", sendAttempts: 1 });
            const authority = registerStubRuntimeSocket(runtimeId, ["pinned_push_v1"]);
            publicationAuthorities.set(runtimeId, authority);
            await connectTestRuntime(db, runtimeId, { session: authority });
            await args[6]?.(write);
            throw new Error("Superseded Result dispatch returned");
          });
          expect(await runPublication(db, taskId)).toMatchObject({ outcome: "retry_scheduled" });
          expect(write).not.toHaveBeenCalled();
          expect((await effect(db, taskId)).resultPublishPushSequence).toBe(0);
          const [frozen] = await db.select().from(gitPushRequests);
          expect(frozen).toMatchObject({
            defaultBranch: "main",
            sendAttempts: 0,
            credentialFence: { episode: { failureRevision: 0 } },
          });
          await db
            .update(projectGitRemotes)
            .set({ defaultBranch: "stable/v2" })
            .where(eq(projectGitRemotes.id, remote.remoteId));
          await db
            .update(externalFailureCauses)
            .set({ failureRevision: 1 })
            .where(
              and(
                eq(externalFailureCauses.scopeKey, "repo:github:github.com:7"),
                eq(externalFailureCauses.workKind, "forge_publish:push"),
              ),
            );
          vi.mocked(sendRuntimeCommand).mockClear();
          if (!frozen) throw new Error("Missing frozen Result push");
          await runPublication(db, taskId);
          const retry = vi.mocked(sendRuntimeCommand).mock.calls[0];
          if (!retry) throw new Error("Missing Result retry");
          expectFrozenPush(wireEnvelopeOf(retry), frozen);
          const [sent] = await db.select().from(gitPushRequests);
          expect(sent?.id).toBe(frozen.id);
          expect(sent?.command).toEqual(frozen.command);
          expect(sent).toMatchObject({
            sendAttempts: 1,
            credentialFence: { episode: { failureRevision: 1 } },
          });
        } else await runPublication(db, taskId);
        const [request] = await db
          .select()
          .from(gitPushRequests)
          .where(eq(gitPushRequests.ownerEffectId, pending.id));
        const row = must(request, "push");
        expect(row).toMatchObject({
          state: "running",
          defaultBranch: "main",
          credentialIdentity: { key },
        });
        if (mode === "resume")
          expect(row.command).toMatchObject({
            pinned: { expectedSpawnIncarnationId: incarnation },
          });
        if (["different", "original-first", "newer", "direct-resume", "ssh"].includes(mode)) {
          const { driveGitPush, startCoordinatorPush } =
            await import("@/server/engine/git-push-requests");
          const oldReport = {
            runtimeId,
            pushId: row.id,
            authenticatedReport: { branch: row.branch },
            outcome: { state: "succeeded" as const, headSha },
          };
          const manualSha = mode === "different" ? "e".repeat(40) : headSha;
          let recoveryId: string | undefined;
          if (mode === "direct-resume") {
            expect((await settleGitPush(db, oldReport)).settled).toBe(true);
          } else {
            await db
              .update(gitPushRequests)
              .set({ deadlineAt: new Date(0) })
              .where(eq(gitPushRequests.id, row.id));
            await drainGitPushDeadlines(db);
            await runPublication(db, taskId);
            const recovery = await startCoordinatorPush(db, {
              taskId,
              origin: mode === "ssh" ? "ssh" : "manual",
              actorUserId: seeded.userId,
            });
            if (!recovery.started) throw new Error(recovery.reason);
            await driveGitPush(db, recovery.pushId, {
              credential:
                mode === "ssh"
                  ? {
                      kind: "ssh",
                      privateKey: (
                        await sealTestSecret(db, accountId, "test-ssh", sshKeyBinding(repoUrl))
                      ).envelope,
                    }
                  : { kind: "token" },
            });
            if (mode === "original-first") {
              expect((await settleGitPush(db, oldReport)).settled).toBe(true);
              expect(await runPublication(db, taskId)).toMatchObject({
                outcome: "retry_scheduled",
              });
              expect(await effect(db, taskId)).toMatchObject({
                state: "pending",
                resultPublishPushSequence: 0,
              });
              expect(sendRuntimeCommand).toHaveBeenCalledTimes(2);
            }
            recoveryId = recovery.pushId;
            expect(
              (
                await settleGitPush(db, {
                  ...oldReport,
                  pushId: recovery.pushId,
                  outcome: { state: "succeeded", headSha: manualSha },
                })
              ).settled,
            ).toBe(true);
          }
          const resumed = mode === "direct-resume";
          const newerPush = mode === "newer";
          const superseded = resumed || newerPush;
          if (resumed) {
            await db
              .update(agents)
              .set({ turnIncarnationId: incarnation })
              .where(eq(agents.id, seeded.coordinator.id));
          }
          if (newerPush) {
            await db.update(tasks).set({ dirty: true }).where(eq(tasks.id, taskId));
            const next = await startCoordinatorPush(db, { taskId, origin: "auto" });
            if (!next.started) throw new Error(next.reason);
            await driveGitPush(db, next.pushId, { credential: { kind: "token" } });
            expect(
              (
                await settleGitPush(db, {
                  ...oldReport,
                  pushId: next.pushId,
                  outcome: { state: "succeeded", headSha: "c".repeat(40) },
                })
              ).settled,
            ).toBe(true);
          }
          await runPublication(db, taskId);
          const retired = mode === "different" || superseded;
          expect((await effect(db, taskId)).resultPublishPushSequence).toBe(retired ? 1 : 0);
          const landings = await db
            .select()
            .from(artifacts)
            .where(eq(artifacts.type, "branch-pushed"));
          if (retired) expect(landings).toHaveLength(0);
          else
            expect(landings).toMatchObject([
              { refData: { sha: headSha, repository: { forgeRepoId: "7" } } },
            ]);
          const input = {
            taskId,
            projectId,
            attemptId: result.attemptId,
            resultId: result.resultId,
          };
          expect(await loadResultPublicationView(db, input)).toMatchObject({
            state: "failed",
            retryable: true,
          });
          const starts = 1 + Number(!!recoveryId) + Number(newerPush);
          expect(sendRuntimeCommand).toHaveBeenCalledTimes(starts);
          expect(await retryResultPublication(db, input)).toMatchObject({ status: "queued" });
          if (superseded) {
            await runPublication(db, taskId);
            const reservations = await db
              .select()
              .from(gitPushRequests)
              .where(eq(gitPushRequests.ownerEffectId, pending.id));
            expect(reservations).toHaveLength(2);
            expect(reservations.find((r) => r.id === row.id)).toMatchObject(
              recoveryId
                ? { credentialFence: { recoveredByPushId: recoveryId } }
                : { state: "succeeded", headSha, sendAttempts: 1 },
            );
            const retried = reservations.find((r) => r.id !== row.id);
            expect(retried).toMatchObject({
              state: "running",
              sendAttempts: 1,
              expectedRemoteHeadSha: newerPush ? "c".repeat(40) : headSha,
              credentialIdentity: row.credentialIdentity,
            });
            expect(sendRuntimeCommand).toHaveBeenCalledTimes(starts + 1);
            expect(vi.mocked(sendRuntimeCommand).mock.calls.at(-1)?.[1]).toMatchObject({
              type: "GitPush",
              pushId: retried?.id,
              pinned: {
                sourceSha: headSha,
                ...(resumed ? { expectedSpawnIncarnationId: incarnation } : {}),
              },
            });
            expect(await db.select().from(externalFailureBlockedWork)).toEqual(links);
            return;
          }
          await db
            .update(agents)
            .set({ executionGeneration: sql`execution_generation+1` })
            .where(eq(agents.id, seeded.coordinator.id));
          await runPublication(db, taskId);
          expect((await settleGitPush(db, oldReport)).settled).toBe(mode !== "original-first");
          expect((await settleGitPush(db, oldReport)).settled).toBe(false);
          expect(
            (await db.select().from(tasks).where(eq(tasks.id, taskId)))[0]?.codeTargetRemoteHeadSha,
          ).toBe(manualSha);
          expect(sendRuntimeCommand).toHaveBeenCalledTimes(2);
          expect(await db.select().from(externalFailureBlockedWork)).toEqual(links);
          return;
        }
        const renewal = { runtimeId, pushId: row.id, renewalId: crypto.randomUUID() };
        expect(await db.transaction((tx) => prepareGitPushCredentialRenewal(tx, renewal))).toBe(
          true,
        );
        expect(row).toMatchObject({ repoUrl, command: { repoUrl: checkoutUrl } });
        if (mode === "stale-renewal") {
          await db
            .update(agents)
            .set({
              executionRepo: sql`execution_repo || ${JSON.stringify({ repoUrl, effectiveRepoUrl: repoUrl })}::jsonb`,
            })
            .where(eq(agents.id, seeded.coordinator.id));
          await sendGitPushCredentialRenewal(db, renewal);
          expect(vi.mocked(sendRuntimeCommand).mock.calls.map((call) => call[1])).toMatchObject([
            { type: "GitPush", repoUrl: checkoutUrl },
            { type: "RefuseGitPushCredentialRenewal", repoUrl: checkoutUrl },
          ]);
          return;
        }
        const reply = sendGitPushCredentialRenewal(db, renewal);
        try {
          await Promise.race([
            entered.promise,
            reply.then(() => {
              throw new Error("renewal refused");
            }),
          ]);
          if (mode === "late") {
            await db
              .update(gitPushRequests)
              .set({ deadlineAt: new Date(0) })
              .where(eq(gitPushRequests.id, row.id));
            await drainGitPushDeadlines(db);
            await runPublication(db, taskId);
            expect((await effect(db, taskId)).resultPublishPushSequence).toBe(0);
          }
          const report = {
            runtimeId,
            pushId: row.id,
            authenticatedReport: { branch: row.branch },
            outcome: { state: "succeeded" as const, headSha },
          };
          expect((await settleGitPush(db, report)).settled).toBe(true);
          expect((await settleGitPush(db, report)).settled).toBe(false);
          await runPublication(db, taskId);
          const causes = await db
            .select()
            .from(externalFailureCauses)
            .where(eq(externalFailureCauses.workKind, "forge_publish:push"));
          expect(causes.find((c) => c.scopeKey.endsWith(":7"))?.failureCount).toBe(0);
          expect(causes.find((c) => c.scopeKey.endsWith(":8"))?.failureCount).toBe(1);
        } finally {
          release.resolve(true);
          await reply;
        }
        expect(vi.mocked(sendRuntimeCommand).mock.calls.map((a) => a[1])).toMatchObject([
          { type: "GitPush", repoUrl: checkoutUrl, pinned: { taskId, sourceSha: headSha } },
          { type: "RenewGitPushCredential", repoUrl: checkoutUrl, pinned: true, pushId: row.id },
        ]);
        expect(
          await db.select().from(artifacts).where(eq(artifacts.type, "branch-pushed")),
        ).toMatchObject([{ refData: { sha: headSha, repository: { forgeRepoId: "7" } } }]);
        const input = { taskId, projectId, attemptId: result.attemptId, resultId: result.resultId };
        expect(await loadResultPublicationView(db, input)).toMatchObject({
          state: "failed",
          retryable: true,
        });
        expect(await retryResultPublication(db, input)).toMatchObject({ status: "queued" });
        await runPublication(db, taskId);
        expect(sendRuntimeCommand).toHaveBeenCalledTimes(2);
        expect(await db.select().from(externalFailureBlockedWork)).toEqual(links);
        expect(providerSends).not.toHaveBeenCalled();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("settles a blocked pending publication sibling with its lifecycle failure and no provider send", async () => {
    const { db, pglite, seeded, headSha } = await fixture(9901);
    try {
      await attachRuntime(db, seeded);
      const result = await submit(db, seeded, "external-blocked-publication");
      const push = cachedPush(headSha);
      const provider = providerForHead(headSha);
      const pending = await effect(db, seeded.taskId);
      const admission = await exactCauseAdmission(db, seeded, pending, "findPullRequests");
      // Another logical unit of this same repository operation discovers the access refusal.
      await recordExternalFailure(
        db,
        externalFailureReport(admission, new GitProviderError("private", 403, "forbidden")),
      );
      await runPublication(db, seeded.taskId);
      expect(push.executions()).toBe(1);
      expect(provider.findPullRequests).not.toHaveBeenCalled();
      expect(provider.createPullRequest).not.toHaveBeenCalled();
      expect(await effect(db, seeded.taskId)).toMatchObject({
        state: "dead",
        retryLastError: "external_cause_blocked",
      });
      const failed = await db
        .select()
        .from(events)
        .where(
          and(eq(events.taskId, seeded.taskId), eq(events.eventType, "ResultPublicationFailed")),
        );
      expect(failed).toHaveLength(1);
      expect(failed[0]?.payload).toMatchObject({
        attemptId: pending.target,
        reason: "External failure cause is blocked",
      });
      expect(
        await loadResultPublicationView(db, { taskId: seeded.taskId, attemptId: result.attemptId }),
      ).toMatchObject({
        state: "failed",
        retryable: false,
        retryBlockedReason: PUBLICATION_ACCESS_BLOCKED,
      });
      const blocked = await effect(db, seeded.taskId);
      await expect(
        retryResultPublication(db, {
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          resultId: result.resultId,
          attemptId: result.attemptId,
        }),
      ).resolves.toMatchObject({ status: "blocked", replayed: true });
      expect(await effect(db, seeded.taskId)).toEqual(blocked);
      vi.mocked(sendRuntimeCommand).mockClear();
      providerSends.mockClear();
      await runEffectSweep(db, { kinds: ["result_publish"], effectIds: [pending.id] });
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      expect(providerSends).not.toHaveBeenCalled();
      expect(
        await db
          .select()
          .from(events)
          .where(
            and(eq(events.taskId, seeded.taskId), eq(events.eventType, "ResultPublicationFailed")),
          ),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("disconnects after each exact publication claim without stage changes or failure facts", async () => {
    const { db, pglite, seeded } = await fixture(2202);
    try {
      await attachRuntime(db, seeded);
      await submit(db, seeded, "offline-publication");
      vi.mocked(sendRuntimeCommand).mockClear();
      const [coordinator] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, seeded.coordinator.id));
      if (!coordinator?.runtimeId) throw new Error("runtime missing");
      const runtimeId = coordinator.runtimeId;
      const disconnect = () => {
        resetRuntimeConnectionsForTests();
        publicationAuthorities.clear();
        vi.mocked(isRuntimeConnected).mockReturnValue(false);
      };
      const publicationId = (await effect(db, seeded.taskId)).id;
      for (let i = 0; i < 3; i += 1) {
        const authority = registerStubRuntimeSocket(runtimeId);
        publicationAuthorities.set(runtimeId, authority);
        await connectTestRuntime(db, runtimeId, { session: authority });
        vi.mocked(isRuntimeConnected).mockReturnValue(true);
        await expect(runPublication(db, seeded.taskId, disconnect)).resolves.toEqual({
          outcome: "retry_scheduled",
        });
        expect(await effect(db, seeded.taskId)).toMatchObject({
          attempts: i + 1,
          retryAttempts: i + 1,
          state: "pending",
          resultPublishStage: "intent",
          resultPublishCallAttempts: 0,
          resultPublishCallStartedAt: null,
        });
      }
      expect(
        await db
          .select()
          .from(events)
          .where(
            and(eq(events.taskId, seeded.taskId), eq(events.eventType, "ResultPublicationFailed")),
          ),
      ).toHaveLength(0);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      expect((await effect(db, seeded.taskId)).id).toBe(publicationId);
      expect(
        await claimEffects(db, {
          kinds: ["result_publish"],
          effectIds: [publicationId],
          limit: 1,
          now: await effectRetryClock(db, { effectIds: [publicationId] }),
        }),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("defers provider publication while no key-serving runtime is connected", async () => {
    const { db, pglite, seeded, headSha } = await fixture(2254);
    try {
      await attachRuntime(db, seeded);
      await submit(db, seeded, "provider-runtime-offline");
      cachedPush(headSha);
      const provider = providerForHead(headSha);
      provider.findPullRequests.mockRejectedValue(new RuntimeRequiredError());
      await expect(runPublication(db, seeded.taskId)).resolves.toEqual({
        outcome: "retry_scheduled",
      });
      expect(await effect(db, seeded.taskId)).toMatchObject({
        state: "pending",
        resultPublishCallAttempts: 0,
        lastError: "Connect a runtime to reach the repository.",
      });
      expect(
        await db
          .select()
          .from(events)
          .where(
            and(eq(events.taskId, seeded.taskId), eq(events.eventType, "ResultPublicationFailed")),
          ),
      ).toHaveLength(0);
      expect(provider.createPullRequest).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses to designate another creator’s PR after a duplicate CREATE refusal", async () => {
    const { db, pglite, seeded, headSha } = await fixture(9903);
    try {
      await attachRuntime(db, seeded);
      const result = await submit(db, seeded, "duplicate-pr-adoption");
      cachedPush(headSha);
      const provider = providerForHead(headSha);
      // The lookup before create sees nothing; the branch push's automatic PR
      // lands before the create, which the provider then refuses.
      provider.findPullRequests.mockResolvedValueOnce([]).mockResolvedValue([
        {
          id: "auto-pr",
          number: 96,
          state: "open",
          webUrl: "https://github.com/o/r/pull/96",
          sourceRepositoryId: "7",
          targetRepositoryId: "7",
          headSha,
          headBranch: "b1",
          targetBranch: "main",
          mergeable: true,
          mergedAt: null,
          mergeCommitSha: null,
        },
      ]);
      provider.createPullRequest.mockRejectedValueOnce(
        new GitProviderError("Another open request already exists", 422, "create_refused", {
          mutationUnsent: true,
        }),
      );
      await runPublication(db, seeded.taskId);
      expect((await createJournal(db, seeded.taskId))[0]?.prEvidence?.knownUnsent).toBe(true);
      await retryResultPublication(db, {
        taskId: seeded.taskId,
        projectId: seeded.projectId,
        resultId: result.resultId,
        attemptId: result.attemptId,
      });
      await runPublication(db, seeded.taskId);
      expect(provider.findPullRequests).toHaveBeenCalledTimes(2);
      expect(provider.createPullRequest).toHaveBeenCalledOnce();
      expect(
        await loadResultPublicationView(db, { taskId: seeded.taskId, attemptId: result.attemptId }),
      ).toMatchObject({ state: "failed", designation: null });
      expect(
        await db
          .select({ prNumber: artifacts.prNumber })
          .from(artifacts)
          .where(and(eq(artifacts.taskId, seeded.taskId), eq(artifacts.type, "pr"))),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("explicitly retries an early unit refusal and publishes once", async () => {
    const { db, pglite, seeded, headSha } = await fixture(9902);
    try {
      await attachRuntime(db, seeded);
      const result = await submit(db, seeded, "unit-publication-retry");
      cachedPush(headSha);
      const provider = providerForHead(headSha);
      provider.createPullRequest.mockRejectedValueOnce(
        new GitProviderError("unselected error", 422, "invalid", {
          mutationUnsent: true,
          publicCode: "provider_validation",
          wireProvider: "github",
          wireDetail: {
            providerClass: "invalid",
            httpStatus: 422,
            message: "PR could not be opened https://user:secret@example.test",
          },
        }),
      );
      await runPublication(db, seeded.taskId);
      const reason = `${publicFailureReason("provider_validation")}. GitHub said (HTTP 422): PR could not be opened`;
      expect(await chatFailures(db, seeded.taskId)).toEqual([
        { type: "SystemPublicationFailed", reason },
      ]);
      expect(await effect(db, seeded.taskId)).toMatchObject({
        state: "dead",
        failureNotice: { reason },
        retryLastError: "external_operation:forge_publish:createPullRequest",
      });
      expect(
        await loadResultPublicationView(db, { taskId: seeded.taskId, attemptId: result.attemptId }),
      ).toMatchObject({ state: "failed", retryable: true, failure: reason });
      const input = {
        projectId: seeded.projectId,
        taskId: seeded.taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
      };
      expect(await retryResultPublication(db, input)).toMatchObject({ replayed: false });
      expect(await retryResultPublication(db, input)).toMatchObject({ replayed: true });
      expect(await effect(db, seeded.taskId)).toMatchObject({
        state: "pending",
        retryGaveUpAt: null,
        failureNotice: null,
      });
      await runPublication(db, seeded.taskId);
      expect(await effect(db, seeded.taskId)).toMatchObject({ state: "succeeded" });
      expect(provider.createPullRequest).toHaveBeenCalledTimes(2);
      expect(
        await db
          .select()
          .from(resultAttemptPublications)
          .where(eq(resultAttemptPublications.attemptId, result.attemptId)),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("stores the public forge reason when no external report is applicable", async () => {
    const { db, pglite, seeded, headSha } = await fixture(9912);
    try {
      await attachRuntime(db, seeded);
      const result = await submit(db, seeded, "statusless-publication-refusal");
      cachedPush(headSha);
      const provider = providerForHead(headSha);
      const row = await effect(db, seeded.taskId);
      provider.findPullRequests.mockImplementationOnce(async () => {
        // Cross the local retry cutoff after the lease is claimed.
        await db
          .update(taskEffects)
          .set({ retryFirstFailedAt: new Date(0), retryAttempts: 10 })
          .where(eq(taskEffects.id, row.id));
        throw new GitProviderError("unselected proxy fields", null, null, {
          wireProvider: "github",
          wireDetail: {
            message: "Unable to verify pull request access https://user:secret@example.test",
          },
        });
      });
      await runPublication(db, seeded.taskId);
      const reason =
        "GitHub rejected publish the Result pull request: Unable to verify pull request access";
      expect(await effect(db, seeded.taskId)).toMatchObject({
        state: "dead",
        failureNotice: { reason },
      });
      expect(await db.select().from(externalFailureCauses)).toEqual([]);
      expect(await chatFailures(db, seeded.taskId)).toEqual([
        { type: "SystemPublicationFailed", reason },
      ]);
      expect(
        await loadResultPublicationView(db, { taskId: seeded.taskId, attemptId: result.attemptId }),
      ).toMatchObject({ state: "failed", failure: reason });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("retries an exhausted local publication episode without replacing its owner", async () => {
    const { db, pglite, seeded, headSha } = await fixture(2203);
    try {
      await attachRuntime(db, seeded);
      const result = await submit(db, seeded, "dead-publication");
      cachedPush(headSha);
      const provider = providerForHead(headSha);
      const row = await effect(db, seeded.taskId);
      await db
        .update(taskEffects)
        .set({
          state: "dead",
          lastError: "local retry exhausted",
          retryAttempts: 10,
          retryFirstFailedAt: new Date(0),
          retryGaveUpAt: new Date(),
        })
        .where(eq(taskEffects.id, row.id));
      expect(
        await loadResultPublicationView(db, { taskId: seeded.taskId, attemptId: result.attemptId }),
      ).toMatchObject({ state: "failed", retryable: true });
      const input = {
        projectId: seeded.projectId,
        taskId: seeded.taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
      };
      expect(await retryResultPublication(db, input)).toMatchObject({
        status: "queued",
        replayed: false,
      });
      expect(await retryResultPublication(db, input)).toMatchObject({
        status: "queued",
        replayed: true,
      });
      expect(await effect(db, seeded.taskId)).toMatchObject({
        id: row.id,
        retryGaveUpAt: null,
        retryFirstFailedAt: null,
        retryAttempts: 0,
      });
      await runPublication(db, seeded.taskId);
      expect(await effect(db, seeded.taskId)).toMatchObject({ id: row.id, state: "succeeded" });
      expect(provider.createPullRequest).toHaveBeenCalledOnce();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps an expired push-marked publication retryable and claimable on an empty ledger", async () => {
    const { db, pglite, seeded, headSha } = await fixture(2347);
    try {
      await attachRuntime(db, seeded);
      const result = await submit(db, seeded, "expired-push-marker");
      const row = await effect(db, seeded.taskId);
      const expired = {
        retryAttempts: 4,
        retryFirstFailedAt: new Date(Date.now() - 25 * 3600000),
        retryLastError: "external_operation:forge_publish:push",
      };
      await db
        .update(taskEffects)
        .set({ ...expired, state: "dead", lastError: "push refused", retryGaveUpAt: new Date() })
        .where(eq(taskEffects.id, row.id));
      expect(
        await loadResultPublicationView(db, { taskId: seeded.taskId, attemptId: result.attemptId }),
      ).toMatchObject({ state: "failed", retryable: true });
      expect(
        await retryResultPublication(db, {
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          resultId: result.resultId,
          attemptId: result.attemptId,
        }),
      ).toMatchObject({ status: "queued", replayed: false });
      const push = cachedPush(headSha);
      providerForHead(headSha);
      await runPublication(db, seeded.taskId);
      expect(await effect(db, seeded.taskId)).toMatchObject({ id: row.id, state: "succeeded" });
      expect(push.executions()).toBe(1);
      expect(await db.select().from(externalFailureCauses)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  describe("a recorded signed-commits rule", () => {
    let f: Awaited<ReturnType<typeof fixture>>;
    let result: Awaited<ReturnType<typeof submit>>;
    let runtimeId: string;
    let provider: ReturnType<typeof providerForHead>;
    beforeEach(async () => {
      f = await fixture(2360);
      runtimeId = await attachRuntime(f.db, f.seeded);
      result = await submit(f.db, f.seeded, "recorded-signing-rule");
      provider = providerForHead(f.headSha);
    });
    afterEach(() => destroyTestDatabase(f.pglite));

    async function recordRule(branch = "main", requiresSignedCommits = true) {
      const { anchor } = await requireRemoteSelection(f.db, f.seeded.remote, "automation");
      await f.db.insert(projectBranchRules).values({
        projectId: f.seeded.projectId,
        remoteId: f.seeded.remote.remoteId,
        repoUrl: anchor.repoUrl,
        gitProvider: anchor.provider,
        branch,
        requiresSignedCommits,
        checkedAt: new Date(),
      });
    }
    const recorded = async () =>
      (await f.db.select().from(projectBranchRules)).map((rule) => rule.requiresSignedCommits);
    const pushes = () =>
      f.db
        .select()
        .from(gitPushRequests)
        .where(eq(gitPushRequests.taskId, f.seeded.taskId))
        .orderBy(gitPushRequests.createdAt);
    const landedHeads = async () =>
      (await f.db.select().from(artifacts).where(eq(artifacts.taskId, f.seeded.taskId)))
        .filter((artifact) => artifact.type === "branch-pushed")
        .map((artifact) => (artifact.refData as { sha?: string }).sha);
    const view = () =>
      loadResultPublicationView(f.db, { taskId: f.seeded.taskId, attemptId: result.attemptId });
    const run = () => runPublication(f.db, f.seeded.taskId);

    async function expectRefused(branch = "main") {
      const reason = signedCommitsBaseMessage(branch);
      expect(await effect(f.db, f.seeded.taskId)).toMatchObject({
        state: "dead",
        lastError: reason,
      });
      expect(await view()).toMatchObject({ state: "failed", retryable: true, failure: reason });
      expect(await chatFailures(f.db, f.seeded.taskId)).toEqual([
        { type: "SystemPublicationFailed", reason },
      ]);
      expect(await recorded()).toEqual([true]);
      expect(provider.createPullRequest).not.toHaveBeenCalled();
    }
    async function expectPublished() {
      expect(await effect(f.db, f.seeded.taskId)).toMatchObject({ state: "succeeded" });
      expect(await view()).toMatchObject({
        state: "designated",
        designation: { pullRequestNumber: 95, submittedHeadSha: f.headSha },
      });
      expect(provider.createPullRequest).toHaveBeenCalledOnce();
    }
    async function retryLifted() {
      branchRules.mockReset().mockResolvedValue({ requiresSignedCommits: false });
      expect(
        await retryResultPublication(f.db, {
          projectId: f.seeded.projectId,
          taskId: f.seeded.taskId,
          resultId: result.resultId,
          attemptId: result.attemptId,
        }),
      ).toMatchObject({ status: "queued", replayed: false });
      await run();
      expect(branchRules).toHaveBeenCalledOnce();
      expect(await recorded()).toEqual([false]);
      await expectPublished();
    }
    /** Land the push, with its pull request still to open. */
    async function landWithoutPullRequest() {
      const push = cachedPush(f.headSha);
      provider.findPullRequests.mockRejectedValueOnce(
        new GitProviderError("provider unavailable", 503, "transient"),
      );
      await run();
      expect(await effect(f.db, f.seeded.taskId)).toMatchObject({ state: "pending" });
      expect(await pushes()).toMatchObject([{ state: "succeeded", headSha: f.headSha }]);
      return push;
    }

    /** Start the push on a runtime that has not reported its outcome yet. */
    async function startPush() {
      mockRuntime(async (...args) => {
        const pushId = must(args[4], "push id");
        await args[6]?.(() => undefined);
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: pushId,
          accepted: true,
          result: { pushId, started: true },
        };
      });
      await run();
      const running = must((await pushes())[0], "running push");
      expect(running).toMatchObject({ sendAttempts: 1, completedAt: null });
      return running;
    }

    it("is read again before the push, and a lifted rule publishes", async () => {
      await recordRule();
      const push = cachedPush(f.headSha);
      branchRules.mockImplementation(() => {
        expect(push.executions()).toBe(0);
        return Promise.resolve({ requiresSignedCommits: false });
      });
      const effectIds = [(await effect(f.db, f.seeded.taskId)).id];
      await runEffectSweep(f.db, { effectIds, now: await effectRetryClock(f.db, { effectIds }) });
      expect(branchRules.mock.calls).toEqual([["main"]]);
      expect(await recorded()).toEqual([false]);
      expect(push.executions()).toBe(1);
      await expectPublished();
    });

    it.each([
      { read: "still in force on the base", branch: "main", refusal: null },
      { read: "still in force on the head", branch: "b1", refusal: null },
      { read: "unreadable", branch: "main", refusal: 403 },
    ])("$read ends the publication before its push; Retry publishes once lifted", async (rule) => {
      await recordRule(rule.branch);
      const push = cachedPush(f.headSha);
      branchRules.mockImplementation(() =>
        rule.refusal
          ? Promise.reject(new GitProviderError("GitHub API error: Forbidden", rule.refusal))
          : Promise.resolve({ requiresSignedCommits: true }),
      );
      await run();
      expect(await pushes()).toEqual([]);
      await expectRefused(rule.branch);
      await retryLifted();
      expect(push.executions()).toBe(1);
    });

    it("recorded as not required is not read", async () => {
      await recordRule("main", false);
      cachedPush(f.headSha);
      await run();
      expect(branchRules).not.toHaveBeenCalled();
      await expectPublished();
    });

    it("settles a push an earlier attempt left unsent", async () => {
      const issuance = mockPushIssuance(f.seeded, () =>
        Promise.reject(new GitProviderError("installation token unavailable", 503)),
      );
      const push = cachedPush(f.headSha);
      await run();
      expect(await pushes()).toMatchObject([{ state: "dispatching", sendAttempts: 0 }]);
      issuance.mockRestore();
      await recordRule();
      branchRules.mockResolvedValue({ requiresSignedCommits: true });
      await run();
      expect(await pushes()).toMatchObject([{ state: "failed", sendAttempts: 0 }]);
      await expectRefused();
      await retryLifted();
      expect(await pushes()).toMatchObject([{ state: "failed" }, { state: "succeeded" }]);
      expect(push.executions()).toBe(1);
    });

    it("keeps a landed push recorded when it stops the pull request", async () => {
      const push = await landWithoutPullRequest();
      await recordRule();
      branchRules.mockResolvedValue({ requiresSignedCommits: true });
      await run();
      expect(branchRules).toHaveBeenCalledOnce();
      expect(await pushes()).toMatchObject([{ state: "succeeded" }]);
      expect(await landedHeads()).toEqual([f.headSha]);
      await expectRefused();
      await retryLifted();
      expect(await pushes()).toHaveLength(1);
      expect(push.executions()).toBe(1);
    });

    it.each([false, true])(
      "is read by the attempt that saw the push running and then land (in force=%s)",
      async (requiresSignedCommits) => {
        const running = await startPush();
        await recordRule();
        branchRules.mockResolvedValue({ requiresSignedCommits });
        const settles = gitPushRequestsEngine.deferUntilGitPushSettles;
        const wait = vi
          .spyOn(gitPushRequestsEngine, "deferUntilGitPushSettles")
          .mockImplementationOnce(async (...args) => {
            expect(branchRules).not.toHaveBeenCalled();
            await reportSuccessfulPush(f.db, running.id, f.headSha);
            return settles(...args);
          });
        await run();
        expect(wait).toHaveBeenCalledOnce();
        expect(branchRules).toHaveBeenCalledOnce();
        expect(await pushes()).toMatchObject([{ state: "succeeded", sendAttempts: 1 }]);
        expect(await landedHeads()).toEqual([f.headSha]);
        if (requiresSignedCommits) await expectRefused();
        else await expectPublished();
      },
    );

    it("waits for a runtime to read it, without a failure in the chat", async () => {
      await reportSuccessfulPush(f.db, (await startPush()).id, f.headSha);
      await recordRule();
      branchRules.mockResolvedValue({ requiresSignedCommits: false });
      const connected = await f.db.select().from(runtimes);
      await f.db.update(runtimes).set({ status: "idle" });
      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      vi.mocked(authorityForRuntime).mockReturnValue(null);
      await run();
      expect(branchRules).not.toHaveBeenCalled();
      expect(await effect(f.db, f.seeded.taskId)).toMatchObject({ state: "pending" });
      expect(await view()).toMatchObject({
        state: "failed",
        retryable: true,
        failure: new RuntimeRequiredError().message,
      });
      expect(await chatFailures(f.db, f.seeded.taskId)).toEqual([]);
      expect(await recorded()).toEqual([true]);

      const { status } = must(
        connected.find(({ id }) => id === runtimeId),
        "publication runtime",
      );
      await f.db.update(runtimes).set({ status }).where(eq(runtimes.id, runtimeId));
      vi.mocked(isRuntimeConnected).mockReturnValue(true);
      vi.mocked(authorityForRuntime).mockImplementation(
        (id) => publicationAuthorities.get(id) ?? null,
      );
      await run();
      expect(branchRules).toHaveBeenCalledOnce();
      expect(await pushes()).toMatchObject([{ state: "succeeded", sendAttempts: 1 }]);
      await expectPublished();
    });
  });

  describe("exact Result push credential attribution", () => {
    /** A runtime that ACKs every command and records its type; `onStart` runs before a GitPush ACK. */
    function pushRuntime(onStart?: (pushId: string) => Promise<void>) {
      const sent: string[] = [];
      mockRuntime(async (...args) => {
        const id = args[4];
        await args[6]?.(() => undefined);
        sent.push(args[1].type);
        if (args[1].type === "GitPush" && id) await onStart?.(id);
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: id ?? "command",
          accepted: true,
          result: args[1].type === "GitPush" ? { pushId: id, started: true } : {},
        };
      });
      return sent;
    }

    const failPush = (pushId: string, error = "remote hung up") =>
      reportPushOutcome(getDb(), pushId, { state: "failed", error, errorClass: "transient" });

    async function pushRow(db: AppDb, taskId: string) {
      const [row] = await db
        .select()
        .from(gitPushRequests)
        .where(eq(gitPushRequests.taskId, taskId))
        .orderBy(desc(gitPushRequests.createdAt))
        .limit(1);
      return must(row, "publication push");
    }

    async function pushCauses(db: AppDb) {
      return db
        .select()
        .from(externalFailureCauses)
        .where(eq(externalFailureCauses.workKind, "forge_publish:push"));
    }

    /** The project automation credential, which every push in this suite resolves. */
    async function automationPush(db: AppDb, seeded: Awaited<ReturnType<typeof scaffoldTask>>) {
      const { credential } = await prepareCredential(db, seeded.remote, "push");
      mockPushIssuance(seeded, (current) => Promise.resolve(current));
      return must(resolvedCredentialIdentity(credential), "automation identity");
    }

    async function linkCreator(db: AppDb, userId: string) {
      await seedTestUserCredentialFence(db, userId);
      await db
        .update(credentialAccounts)
        .set({ forgeLogin: "creator" })
        .where(eq(credentialAccounts.id, "link"));
    }

    const dayAgo = () => new Date(Date.now() - 25 * 3600000);

    /** Replace the project token, so live selection names a different credential. */
    async function replaceProjectToken(
      db: AppDb,
      seeded: Awaited<ReturnType<typeof scaffoldTask>>,
    ) {
      const { anchor } = await prepareCredential(db, seeded.remote, "push");
      await db
        .update(accountIntegrations)
        .set({ disabledAt: new Date(), disabledReason: "disconnected" })
        .where(eq(accountIntegrations.id, anchor.integrationId));
      await seedProjectGitToken(db, {
        accountId: seeded.accountId,
        projectId: seeded.projectId,
        plaintext: "replacement-token",
      });
    }

    it.each(["linked before the push", "linked after the push"] as const)(
      "attributes a push to the project credential (%s)",
      async (when) => {
        const { db, pglite, seeded, headSha } = await fixture(2349);
        try {
          await attachRuntime(db, seeded);
          await submit(db, seeded, "exact-push-charge");
          if (when === "linked before the push") await linkCreator(db, seeded.userId);
          const automation = await automationPush(db, seeded);
          const sent = pushRuntime();
          providerForHead(headSha);
          await runPublication(db, seeded.taskId);
          expect(sent).toEqual(["GitPush"]);
          if (when === "linked after the push") await linkCreator(db, seeded.userId);
          expect((await pushRow(db, seeded.taskId)).credentialIdentity).toEqual(automation);
          await failPush((await pushRow(db, seeded.taskId)).id);
          await runPublication(db, seeded.taskId);
          expect(await pushCauses(db)).toEqual([
            expect.objectContaining({ credentialKey: automation.key, failureCount: 1 }),
          ]);
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    it("never clears the newly selected credential for a push frozen before a switch", async () => {
      const { db, pglite, seeded, headSha } = await fixture(2350);
      try {
        await attachRuntime(db, seeded);
        await submit(db, seeded, "switch-no-clear");
        const frozen = await automationPush(db, seeded);
        pushRuntime();
        providerForHead(headSha);
        await runPublication(db, seeded.taskId);
        await replaceProjectToken(db, seeded);
        const selectedCredential = (await prepareCredential(db, seeded.remote, "push")).credential;
        const selectedKey = must(
          resolvedCredentialIdentity(selectedCredential),
          "replacement key",
        ).key;
        expect(selectedKey).not.toBe(frozen.key);
        const selected = await reservePushCause(
          db,
          seeded,
          selectedKey,
          new Date(Date.now() - 3600000),
        );
        const [before] = await db
          .select()
          .from(externalFailureCauses)
          .where(eq(externalFailureCauses.id, selected));
        await reportSuccessfulPush(db, (await pushRow(db, seeded.taskId)).id, headSha);
        await runPublication(db, seeded.taskId);
        expect(await effect(db, seeded.taskId)).toMatchObject({ state: "succeeded" });
        expect(
          await db
            .select()
            .from(externalFailureCauses)
            .where(eq(externalFailureCauses.id, selected)),
        ).toEqual([before]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it.each(["later lease", "same lease"] as const)(
      "charges no credential for a push whose renewal was never delivered (%s)",
      async (when) => {
        const { db, pglite, seeded, headSha } = await fixture(2351);
        try {
          await attachRuntime(db, seeded);
          await submit(db, seeded, "undelivered-renewal");
          const automation = await automationPush(db, seeded);
          const timedOut = async (pushId: string) => {
            await db
              .update(gitPushRequests)
              .set({ renewalRequestId: crypto.randomUUID(), renewalCredentialIdentity: automation })
              .where(eq(gitPushRequests.id, pushId));
            await failPush(pushId, "git credential renewal timed out");
          };
          pushRuntime(when === "same lease" ? timedOut : undefined);
          providerForHead(headSha);
          await runPublication(db, seeded.taskId);
          if (when === "later lease") {
            await timedOut((await pushRow(db, seeded.taskId)).id);
            await runPublication(db, seeded.taskId);
          }
          expect((await pushRow(db, seeded.taskId)).state).toBe("failed");
          expect(await pushCauses(db)).toEqual([]);
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    it("settles a push blocked before its first send instead of leaving it active", async () => {
      const { db, pglite, seeded, headSha } = await fixture(2352);
      try {
        await attachRuntime(db, seeded);
        await submit(db, seeded, "pre-send-block");
        const automation = await automationPush(db, seeded);
        const cause = await reservePushCause(db, seeded, automation.key, dayAgo());
        const sent = pushRuntime();
        providerForHead(headSha);
        await runPublication(db, seeded.taskId);
        expect(sent).not.toContain("GitPush");
        expect(await pushRow(db, seeded.taskId)).toMatchObject({
          state: "failed",
          sendAttempts: 0,
        });
        expect(
          await db
            .select({ causeId: externalFailureBlockedWork.causeId })
            .from(externalFailureBlockedWork),
        ).toEqual([{ causeId: cause }]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("reconciles a counted push when its frozen cause expires", async () => {
      const { db, pglite, seeded, headSha } = await fixture(2357);
      try {
        await attachRuntime(db, seeded);
        await submit(db, seeded, "counted-replay-block");
        const automation = await automationPush(db, seeded);
        const cause = await reservePushCause(
          db,
          seeded,
          automation.key,
          new Date(Date.now() - 3_600_000),
        );
        const sent = pushRuntime();
        providerForHead(headSha);
        await runPublication(db, seeded.taskId);
        const pushed = await pushRow(db, seeded.taskId);
        expect(pushed.sendAttempts).toBe(1);
        // Only the counted dispatch persisted when the first worker stopped.
        await db
          .update(gitPushRequests)
          .set({ state: "dispatching" })
          .where(eq(gitPushRequests.id, pushed.id));
        await db
          .update(externalFailureCauses)
          .set({ firstFailedAt: dayAgo() })
          .where(eq(externalFailureCauses.id, cause));
        await runPublication(db, seeded.taskId);
        expect(sent.filter((type) => type === "GitPush")).toHaveLength(1);
        expect(await pushRow(db, seeded.taskId)).toMatchObject({
          state: "dispatching",
          sendAttempts: 1,
        });
        expect((await effect(db, seeded.taskId)).state).not.toBe("dead");
        expect(await db.select().from(externalFailureBlockedWork)).toEqual([]);
        await reportSuccessfulPush(db, pushed.id, headSha);
        await runPublication(db, seeded.taskId);
        expect(await effect(db, seeded.taskId)).toMatchObject({ state: "succeeded" });
        expect(
          await db.select().from(externalFailureCauses).where(eq(externalFailureCauses.id, cause)),
        ).toEqual([
          expect.objectContaining({ firstFailedAt: null, blockedAt: null, failureCount: 0 }),
        ]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it.each(["failed", "succeeded"] as const)(
      "settles only the frozen push cause when a new writer takes over in the same lease (%s)",
      async (outcome) => {
        const { db, pglite, seeded, headSha } = await fixture(2358);
        try {
          await attachRuntime(db, seeded);
          await submit(db, seeded, `same-lease-switch-${outcome}`);
          const automation = await automationPush(db, seeded);
          const cause = await reservePushCause(
            db,
            seeded,
            automation.key,
            new Date(Date.now() - 3600000),
          );
          let replacementKey: string | undefined;
          pushRuntime(async (pushId) => {
            await replaceProjectToken(db, seeded);
            const { credential } = await prepareCredential(db, seeded.remote, "push");
            replacementKey = must(resolvedCredentialIdentity(credential), "selected successor").key;
            expect(replacementKey).not.toBe(automation.key);
            await reservePushCause(db, seeded, replacementKey, dayAgo(), 3);
            if (outcome === "failed") await failPush(pushId);
            else await reportSuccessfulPush(db, pushId, headSha);
          });
          providerForHead(headSha);
          await runPublication(db, seeded.taskId);
          expect((await pushRow(db, seeded.taskId)).state).toBe(outcome);
          const causes = await pushCauses(db);
          expect(causes).toHaveLength(2);
          expect(causes.find(({ id }) => id === cause)).toMatchObject({
            credentialKey: automation.key,
            failureCount: outcome === "failed" ? 2 : 0,
          });
          expect(
            causes.find(({ credentialKey }) => credentialKey === replacementKey),
          ).toMatchObject({ failureCount: 3, blockedAt: null, failureRevision: 0 });
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    it.each(["not dispatched", "start rejected"] as const)(
      "charges no credential for a push whose runtime started no job (%s)",
      async (failure) => {
        const { db, pglite, seeded, headSha } = await fixture(2359);
        try {
          await attachRuntime(db, seeded);
          await submit(db, seeded, `no-job-${failure}`);
          await automationPush(db, seeded);
          mockRuntime(async (...args) => {
            if (args[1].type !== "GitPush") throw new Error(`unexpected ${args[1].type}`);
            if (failure === "not dispatched")
              throw new CommandNotDispatchedError("runtime socket closed");
            await args[6]?.(() => undefined);
            throw new CommandAckRejectedError(args[4] ?? "push", "coordinator worktree missing");
          });
          providerForHead(headSha);
          await runPublication(db, seeded.taskId);
          expect(await pushRow(db, seeded.taskId)).toMatchObject({
            state: "failed",
            sendAttempts: 0,
          });
          expect(await pushCauses(db)).toEqual([]);
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    it("charges no lookup or push cause for a transient credential preparation failure", async () => {
      const { db, pglite, seeded, headSha } = await fixture(2362);
      try {
        await attachRuntime(db, seeded);
        await submit(db, seeded, "preparation-failure");
        mockPushIssuance(seeded, () =>
          Promise.reject(new GitProviderError("installation token unavailable", 503)),
        );
        const sent = pushRuntime();
        providerForHead(headSha);
        await runPublication(db, seeded.taskId);
        expect(sent).not.toContain("GitPush");
        expect(await pushRow(db, seeded.taskId)).toMatchObject({
          state: "dispatching",
          preparationFailure: "credential",
        });
        expect(await db.select().from(externalFailureCauses)).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("leaves a competing accepted send running when a stale attempt proves it never dispatched", async () => {
      const { db, pglite, seeded, headSha } = await fixture(2361);
      try {
        await attachRuntime(db, seeded);
        await submit(db, seeded, "stale-no-send");
        await automationPush(db, seeded);
        mockRuntime(async (...args) => {
          if (args[1].type !== "GitPush") throw new Error(`unexpected ${args[1].type}`);
          // A competing driver's send was ACKed while this attempt lost its socket.
          await db
            .update(gitPushRequests)
            .set({ state: "running", sendAttempts: 2 })
            .where(eq(gitPushRequests.id, args[4] ?? ""));
          throw new CommandNotDispatchedError("runtime socket closed");
        });
        providerForHead(headSha);
        await runPublication(db, seeded.taskId);
        expect(await pushRow(db, seeded.taskId)).toMatchObject({
          state: "running",
          sendAttempts: 2,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("never charges the covering App for failure of an earlier PAT push", async () => {
      const { db, pglite, seeded, headSha } = await fixture(2360);
      try {
        await attachRuntime(db, seeded);
        await submit(db, seeded, "pat-to-app");
        const pat = await automationPush(db, seeded);
        expect(pat.key).toMatch(/^pat:/);
        pushRuntime();
        providerForHead(headSha);
        await runPublication(db, seeded.taskId);
        stubFakeGithubAppEnv(vi.stubEnv);
        const github = createFakeGithubApp();
        github.install(42, { login: "o", repos: [{ id: 7, fullName: "o/r" }] });
        github.setIntercept((request) =>
          Promise.resolve(
            request.path === "/app/installations/42"
              ? Response.json({
                  id: 42,
                  account: { login: "o", type: "Organization" },
                  target_type: "Organization",
                  repository_selection: "all",
                  suspended_at: null,
                  permissions: { contents: "write", workflows: "write", metadata: "read" },
                })
              : undefined,
          ),
        );
        const bound = await syncInstallation(db, {
          installationId: 42,
          trigger: "bind",
          bind: { accountId: seeded.accountId, userId: seeded.userId },
          github: github.deps,
        });
        expect(bound.kind).toBe("bound");
        expect((await requireRemoteSelection(db, seeded.remote, "automation")).anchor.kind).toBe(
          "github_app",
        );
        await failPush((await pushRow(db, seeded.taskId)).id);
        await runPublication(db, seeded.taskId);
        expect(await pushCauses(db)).toEqual([
          expect.objectContaining({ credentialKey: pat.key, failureCount: 1 }),
        ]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("settles a refunded frozen push blocked on its own credential after selection moved on", async () => {
      const { db, pglite, seeded, headSha } = await fixture(2353);
      try {
        await attachRuntime(db, seeded);
        await submit(db, seeded, "refunded-block");
        const automation = await automationPush(db, seeded);
        let sends = 0;
        mockRuntime(async (...args) => {
          await args[6]?.(() => undefined);
          sends += 1;
          throw new UnsentDispatchContentionError("push dispatch fence", "55P03");
        });
        providerForHead(headSha);
        await runPublication(db, seeded.taskId);
        expect(await pushRow(db, seeded.taskId)).toMatchObject({
          state: "dispatching",
          sendAttempts: 0,
          credentialIdentity: automation,
        });
        expect((await pushRow(db, seeded.taskId)).command).not.toBeNull();
        await replaceProjectToken(db, seeded);
        await reservePushCause(db, seeded, automation.key, dayAgo());
        await runPublication(db, seeded.taskId);
        expect(sends).toBe(1);
        expect(await pushRow(db, seeded.taskId)).toMatchObject({
          state: "failed",
          sendAttempts: 0,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("publishes and clears a succeeded exact push whose own cause expired before reconciliation", async () => {
      const { db, pglite, seeded, headSha } = await fixture(2354);
      try {
        await attachRuntime(db, seeded);
        await submit(db, seeded, "expired-own-cause");
        const automation = await automationPush(db, seeded);
        const cause = await reservePushCause(
          db,
          seeded,
          automation.key,
          new Date(Date.now() - 3_600_000),
        );
        pushRuntime();
        const provider = providerForHead(headSha);
        await runPublication(db, seeded.taskId);
        await db
          .update(externalFailureCauses)
          .set({ firstFailedAt: dayAgo() })
          .where(eq(externalFailureCauses.id, cause));
        await reportSuccessfulPush(db, (await pushRow(db, seeded.taskId)).id, headSha);
        await runPublication(db, seeded.taskId);
        expect(await effect(db, seeded.taskId)).toMatchObject({ state: "succeeded" });
        expect(provider.createPullRequest).toHaveBeenCalledOnce();
        expect(
          await db.select().from(externalFailureCauses).where(eq(externalFailureCauses.id, cause)),
        ).toEqual([
          expect.objectContaining({ firstFailedAt: null, blockedAt: null, failureCount: 0 }),
        ]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("records delivery of a fresh renewal and refuses one whose credential is blocked", async () => {
      const { db, pglite, seeded, headSha } = await fixture(2355);
      try {
        await attachRuntime(db, seeded);
        await submit(db, seeded, "renewal-gate");
        const automation = await automationPush(db, seeded);
        const sent = pushRuntime();
        providerForHead(headSha);
        await runPublication(db, seeded.taskId);
        const row = await pushRow(db, seeded.taskId);
        const renew = async () => {
          const input = {
            runtimeId: row.runtimeId,
            pushId: row.id,
            renewalId: crypto.randomUUID(),
          };
          await db
            .update(gitPushRequests)
            .set({ renewalRequestId: null, renewalCommand: null, renewalDeliveredAt: null })
            .where(eq(gitPushRequests.id, row.id));
          expect(await db.transaction((tx) => prepareGitPushCredentialRenewal(tx, input))).toBe(
            true,
          );
          await sendGitPushCredentialRenewal(db, input);
          return pushRow(db, seeded.taskId);
        };
        const delivered = await renew();
        expect(delivered).toMatchObject({
          credentialIdentity: automation,
          renewalCredentialIdentity: automation,
        });
        expect(delivered.renewalDeliveredAt).toBeInstanceOf(Date);
        expect(sent.filter((type) => type === "RenewGitPushCredential")).toHaveLength(1);
        await reservePushCause(db, seeded, automation.key, dayAgo());
        expect(await renew()).toMatchObject({ renewalDeliveredAt: null });
        expect(sent.filter((type) => type === "RenewGitPushCredential")).toHaveLength(1);
        expect(sent).toContain("RefuseGitPushCredentialRenewal");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("refuses a stored undelivered renewal blocked on its own credential after selection moved on", async () => {
      const { db, pglite, seeded, headSha } = await fixture(2356);
      try {
        await attachRuntime(db, seeded);
        await submit(db, seeded, "stored-renewal-gate");
        const automation = await automationPush(db, seeded);
        const sent = pushRuntime();
        providerForHead(headSha);
        await runPublication(db, seeded.taskId);
        const row = await pushRow(db, seeded.taskId);
        const input = { runtimeId: row.runtimeId, pushId: row.id, renewalId: crypto.randomUUID() };
        expect(await db.transaction((tx) => prepareGitPushCredentialRenewal(tx, input))).toBe(true);
        const ack = vi.mocked(sendRuntimeCommand).getMockImplementation();
        vi.mocked(sendRuntimeCommand).mockImplementationOnce((...args) =>
          Promise.reject(new CommandAckRejectedError(args[4] ?? "renewal", "runtime busy")),
        );
        await expect(sendGitPushCredentialRenewal(db, input)).rejects.toThrow("runtime busy");
        if (ack) mockRuntime(ack);
        expect(await pushRow(db, seeded.taskId)).toMatchObject({
          renewalCredentialIdentity: automation,
          renewalDeliveredAt: null,
        });
        await replaceProjectToken(db, seeded);
        await reservePushCause(db, seeded, automation.key, dayAgo());
        await sendGitPushCredentialRenewal(db, input);
        expect(sent).not.toContain("RenewGitPushCredential");
        expect(sent).toContain("RefuseGitPushCredentialRenewal");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  it("retries a pending exhausted publication even when its error display was cleared", async () => {
    const { db, pglite, seeded } = await fixture(9914);
    try {
      const result = await submit(db, seeded, "pending-exhausted-publication");
      const row = await effect(db, seeded.taskId);
      await db
        .update(taskEffects)
        .set({ lastError: null, retryGaveUpAt: new Date(), retryFirstFailedAt: new Date(0) })
        .where(eq(taskEffects.id, row.id));
      expect(
        await retryResultPublication(db, {
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          resultId: result.resultId,
          attemptId: result.attemptId,
        }),
      ).toMatchObject({ status: "queued", replayed: false });
      expect(await effect(db, seeded.taskId)).toMatchObject({
        id: row.id,
        state: "pending",
        retryGaveUpAt: null,
        retryFirstFailedAt: null,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reconciles an exhausted ambiguous create after its exact recovery cause clears", async () => {
    const { db, pglite, seeded, headSha } = await fixture(9913);
    try {
      await attachRuntime(db, seeded);
      const result = await submit(db, seeded, "cleared-create-publication");
      const push = cachedPush(headSha);
      const provider = providerForHead(headSha);
      let body = "";
      provider.createPullRequest.mockImplementationOnce((input) => {
        body = input.body ?? "";
        return Promise.reject(new Error("Response lost after CREATE"));
      });
      await runPublication(db, seeded.taskId);
      const [journal] = await createJournal(db, seeded.taskId);
      const proof = must(journal?.prEvidence, "possible CREATE");
      expect(journal?.ownerKey).toBe(pinnedKey("possible", must(journal, "journal").id));
      const row = await effect(db, seeded.taskId);
      const admission = await exactCauseAdmission(db, seeded, row, "findPullRequests");
      const cause = must(
        await recordExternalFailure(
          db,
          externalFailureReport(admission, new GitProviderError("private", 403, "forbidden")),
        ),
        "recovery cause",
      );
      await db
        .update(taskEffects)
        .set({
          state: "dead",
          retryGaveUpAt: new Date(),
          retryFirstFailedAt: new Date(0),
        })
        .where(eq(taskEffects.id, row.id));
      const input = {
        projectId: seeded.projectId,
        taskId: seeded.taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
      };
      const blocked = await effect(db, seeded.taskId);
      expect(await retryResultPublication(db, input)).toMatchObject({ status: "blocked" });
      expect(await effect(db, seeded.taskId)).toEqual(blocked);
      const status = {
        id: "provider-retry",
        number: 95,
        state: "open" as const,
        headSha,
        webUrl: "https://github.com/o/r/pull/95",
        sourceRepositoryId: "7",
        targetRepositoryId: "7",
        headBranch: "b1",
        targetBranch: "main",
        mergeCommitSha: null,
        mergeable: true,
        mergedAt: null,
      };
      Object.assign(provider, recoveredRequest(status, body));
      await clearExternalFailureCauses(
        db,
        { accountId: seeded.accountId, causeId: cause.id },
        "authorized test reset",
      );
      const beforeView = await effect(db, seeded.taskId);
      const causesBeforeView = await db.select().from(externalFailureCauses);
      expect(await loadResultPublicationView(db, input)).toMatchObject({ retryable: true });
      expect(await effect(db, seeded.taskId)).toEqual(beforeView);
      expect(await db.select().from(externalFailureCauses)).toEqual(causesBeforeView);
      expect(await retryResultPublication(db, input)).toMatchObject({ status: "queued" });
      expect(await createJournal(db, seeded.taskId)).toEqual([journal]);
      await db
        .update(forgeSelfOperations)
        .set({ prEvidence: { ...proof, deadlineAt: new Date(0).toISOString() } })
        .where(eq(forgeSelfOperations.id, journal?.id ?? ""));
      await runPublication(db, seeded.taskId);
      expect(provider.createPullRequest).toHaveBeenCalledOnce();
      expect(push.executions()).toBe(1);
      expect(await loadResultPublicationView(db, input)).toMatchObject({
        state: "designated",
        designation: { submittedHeadSha: headSha },
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["rejected", "timeout", "token rotation"] as const)(
    "reconciles an exact push with %s without replaying a counted start",
    async (failure) => {
      const { db, pglite, seeded, headSha } = await fixture(2204);
      try {
        await attachRuntime(db, seeded);
        const result = await submit(db, seeded, "cache-publication");
        const push = cachedPush(headSha, failure === "rejected" ? "rejected" : "timeout");
        const provider = providerForHead(headSha);
        await runPublication(db, seeded.taskId);
        const [first] = await db.select().from(gitPushRequests);
        expect(await effect(db, seeded.taskId)).toMatchObject({
          resultPublishPushSequence: failure === "rejected" ? 1 : 0,
        });
        if (failure === "rejected") {
          const refused = publicFailureReason("push_runtime_refused");
          expect(first).toMatchObject({ state: "failed", errorClass: "permanent", error: refused });
          expect(
            await loadResultPublicationView(db, {
              taskId: seeded.taskId,
              attemptId: result.attemptId,
            }),
          ).toMatchObject({ failure: refused });
          await expect(runPublication(db, seeded.taskId)).resolves.toEqual({ outcome: "settled" });
          expect(push.sentIds).toHaveLength(2);
          expect(push.sentIds[1]).not.toBe(push.sentIds[0]);
          expect(push.executions()).toBe(2);
        } else {
          if (failure === "token rotation") {
            await seedProjectGitToken(db, {
              accountId: seeded.accountId,
              projectId: seeded.projectId,
              plaintext: "rotated-token",
            });
          }
          expect(await runPublication(db, seeded.taskId)).toEqual({ outcome: "retry_scheduled" });
          expect(push.sentIds).toEqual([first?.id]);
          expect(push.executions()).toBe(1);
          expect(await db.select().from(gitPushRequests)).toMatchObject([
            { id: first?.id, command: first?.command, state: "awaiting_result", sendAttempts: 1 },
          ]);
          expect(provider.createPullRequest).not.toHaveBeenCalled();
          expect(
            await reportSuccessfulPush(db, must(first, "awaiting push").id, headSha),
          ).toMatchObject({ settled: true });
          await expect(runPublication(db, seeded.taskId)).resolves.toEqual({ outcome: "settled" });
        }
        expect(provider.createPullRequest).toHaveBeenCalledOnce();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["succeeded", "ambiguous", "obsolete"] as const)(
    "refuses manual retry for %s publication",
    async (state) => {
      const { db, pglite, seeded } = await fixture(2205);
      try {
        await attachRuntime(db, seeded);
        const result = await submit(db, seeded, "retry-refusal");
        const row = await effect(db, seeded.taskId);
        await db
          .update(taskEffects)
          .set({
            state: state === "obsolete" ? "dead" : state,
            lastError: "publication failed",
            leaseToken: null,
            leaseExpiresAt: null,
          })
          .where(eq(taskEffects.id, row.id));
        if (state === "obsolete")
          await db
            .update(resultAttempts)
            .set({ state: "invalidated" })
            .where(eq(resultAttempts.id, result.attemptId));
        expect(
          await loadResultPublicationView(db, {
            taskId: seeded.taskId,
            attemptId: result.attemptId,
          }),
        ).toMatchObject({ retryable: false });
        await expect(
          retryResultPublication(db, {
            projectId: seeded.projectId,
            taskId: seeded.taskId,
            resultId: result.resultId,
            attemptId: result.attemptId,
          }),
        ).rejects.toThrow();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("reports terminal dispatch mismatch for the current Result and retries after its branch is repaired", async () => {
    const { db, pglite, seeded } = await fixture(2206);
    try {
      const result = await submit(db, seeded, "terminal-publication");
      await db
        .update(agents)
        .set({ branchName: "other-branch" })
        .where(eq(agents.id, seeded.coordinator.id));
      const [beforeFailure] = await db
        .select({ seq: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, seeded.taskId));
      await runPublication(db, seeded.taskId);
      expect(await effect(db, seeded.taskId)).toMatchObject({ state: "dead" });
      const [afterFailure] = await db
        .select({ seq: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, seeded.taskId));
      expect(afterFailure?.seq).toBe((beforeFailure?.seq ?? 0) + 1);
      expect(
        await db
          .select()
          .from(taskCardChanges)
          .where(
            and(
              eq(taskCardChanges.taskId, seeded.taskId),
              eq(taskCardChanges.cardChangeSeq, afterFailure?.seq ?? -1),
            ),
          ),
      ).toMatchObject([{ kind: "upsert" }]);
      expect(
        await db
          .select()
          .from(events)
          .where(
            and(eq(events.taskId, seeded.taskId), eq(events.eventType, "ResultPublicationFailed")),
          ),
      ).toHaveLength(1);
      const input = {
        projectId: seeded.projectId,
        taskId: seeded.taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
      };
      await expect(retryResultPublication(db, input)).rejects.toThrow("owner is stale");
      await db.update(agents).set({ branchName: "b1" }).where(eq(agents.id, seeded.coordinator.id));
      await expect(retryResultPublication(db, input)).resolves.toMatchObject({ replayed: false });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps create evidence through dead retry, an offline runtime and expired-lease reclaim", async () => {
    const { db, pglite, seeded, headSha } = await fixture(2207);
    try {
      await attachRuntime(db, seeded);
      const result = await submit(db, seeded, "sticky-publication");
      cachedPush(headSha);
      const provider = providerForHead(headSha);
      provider.createPullRequest.mockRejectedValue(new Error("create response lost"));
      await runPublication(db, seeded.taskId);
      const row = await effect(db, seeded.taskId);
      const [possible] = await createJournal(db, seeded.taskId);
      expect(possible?.ownerKey).toBe(pinnedKey("possible", must(possible, "possible CREATE").id));
      expect(possible?.prEvidence?.knownUnsent).not.toBe(true);
      await db.update(taskEffects).set({ state: "dead" }).where(eq(taskEffects.id, row.id));
      // A stopped publication with an ambiguous create still has no pull request to merge.
      expect((await loadTaskResultViews(db, seeded.taskId)).currentResult).toMatchObject({
        canMemberAcceptAndMerge: false,
        memberMergeAwaitsPublication: "failed",
      });
      await retryResultPublication(db, {
        projectId: seeded.projectId,
        taskId: seeded.taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
      });
      expect(await createJournal(db, seeded.taskId)).toEqual([possible]);
      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      await runPublication(db, seeded.taskId);
      expect(provider.createPullRequest).toHaveBeenCalledOnce();
      expect(await createJournal(db, seeded.taskId)).toEqual([possible]);
      vi.mocked(isRuntimeConnected).mockReturnValue(true);
      // Recover evidence from a regressed-stage row as well.
      await db
        .update(taskEffects)
        .set({
          state: "pending",
          resultPublishStage: "push_reconciliation",
          availableAt: new Date(0),
        })
        .where(eq(taskEffects.id, row.id));
      const [claimed] = await claimEffects(db, {
        kinds: ["result_publish"],
        effectIds: [row.id],
        now: await effectRetryClock(db, { effectIds: [row.id] }),
        limit: 1,
      });
      if (!claimed) throw new Error("publication claim missing");
      await db
        .update(taskEffects)
        .set({ leaseExpiresAt: new Date(0) })
        .where(eq(taskEffects.id, row.id));
      await expect(
        withProviderEffectDispatch(db, claimed, () => handleResultPublishEffect(db, claimed)),
      ).resolves.toEqual({
        outcome: "lost_lease",
      });
      await sweepExpiredLeases(db);
      await runPublication(db, seeded.taskId);
      expect(provider.createPullRequest).toHaveBeenCalledOnce();
      expect(await createJournal(db, seeded.taskId)).toEqual([possible]);
      expect(await db.select().from(resultAttemptPublications)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["before resolution", "at dispatch"])(
    "refuses a deleted Dedicated runtime %s",
    async (when) => {
      const { db, pglite, seeded, headSha } = await fixture(2208);
      try {
        await submit(db, seeded, "offboard-publication");
        const { runtimeId } = await createTestRuntime(db, {
          accountId: seeded.accountId,
          assigneeUserId: seeded.userId,
        });
        const authority = registerStubRuntimeSocket(runtimeId);
        publicationAuthorities.set(runtimeId, authority);
        await connectTestRuntime(db, runtimeId, { session: authority });
        await db
          .update(agents)
          .set({ runtimeId, turnIncarnationId: crypto.randomUUID() })
          .where(eq(agents.id, seeded.coordinator.id));
        await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, seeded.taskId));
        let sent = false;
        mockRuntime(async (...args) => {
          await db.delete(runtimes).where(eq(runtimes.id, runtimeId));
          await args[6]?.(() => {
            sent = true;
          });
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: "push",
            accepted: true,
            result: { branch: "b1", headSha },
          };
        });
        if (when === "before resolution")
          await db.delete(runtimes).where(eq(runtimes.id, runtimeId));
        await expect(runPublication(db, seeded.taskId)).resolves.toEqual({
          outcome: "retry_scheduled",
        });
        expect(sent).toBe(false);
        // A deleted runtime leaves publication retryable on the next eligible host.
        const reachedDispatch = when === "at dispatch";
        expect(await effect(db, seeded.taskId)).toMatchObject({
          state: "pending",
          attempts: 1,
          resultPublishPushSequence: 0,
        });
        expect(await db.select().from(gitPushRequests)).toMatchObject(
          reachedDispatch ? [{ state: "dispatching", sendAttempts: 0 }] : [],
        );
        expect(
          await db
            .select()
            .from(events)
            .where(
              and(
                eq(events.taskId, seeded.taskId),
                eq(events.eventType, "ResultPublicationFailed"),
              ),
            ),
        ).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["failure", "success"] as const)(
    "settles no %s facts after the provider outlives its lease",
    async (outcome) => {
      const { db, pglite, seeded, headSha } = await fixture(2209);
      try {
        await attachRuntime(db, seeded);
        await submit(db, seeded, "lost-lease-publication");
        cachedPush(headSha);
        const row = await effect(db, seeded.taskId);
        setProviderReplies({
          findPullRequests: async () => {
            await db
              .update(taskEffects)
              .set({ leaseExpiresAt: new Date(0) })
              .where(eq(taskEffects.id, row.id));
            if (outcome === "failure") throw new Error("provider failed after expiry");
            return [
              {
                id: "provider-expired",
                number: 96,
                state: "open",
                webUrl: "https://github.com/o/r/pull/96",
                sourceRepositoryId: "7",
                targetRepositoryId: "7",
                headBranch: "b1",
                targetBranch: "main",
                headSha,
                mergeable: null,
                mergeCommitSha: null,
                mergedAt: null,
              },
            ];
          },
        });
        await expect(runPublication(db, seeded.taskId)).resolves.toEqual({ outcome: "lost_lease" });
        expect(
          await db
            .select()
            .from(events)
            .where(
              and(
                eq(events.taskId, seeded.taskId),
                sql`${events.eventType} IN ('ResultPublicationFailed', 'ResultPublished')`,
              ),
            ),
        ).toHaveLength(0);
        expect(
          await db
            .select()
            .from(resultAttemptPublications)
            .where(eq(resultAttemptPublications.taskId, seeded.taskId)),
        ).toHaveLength(0);
        expect(
          await db
            .select()
            .from(artifacts)
            .where(and(eq(artifacts.taskId, seeded.taskId), eq(artifacts.type, "pr"))),
        ).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([
    ["disconnected", "before selection"],
    ["replaced", "before selection"],
    ["disconnected", "at send"],
    ["replaced", "at send"],
  ] as const)("fails the push when the resolved socket is %s %s", async (change, point) => {
    const { db, pglite, seeded } = await fixture(2213);
    try {
      await attachRuntime(db, seeded);
      await submit(db, seeded, "socket-refusal-publication");
      const [coordinator] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, seeded.coordinator.id));
      if (!coordinator?.runtimeId) throw new Error("runtime missing");
      const authority = registerStubRuntimeSocket(coordinator.runtimeId);
      await db
        .update(runtimes)
        .set({
          activeConnectionId: authority.connectionId,
          activeConnectionSeq: authority.activeConnectionSeq,
        })
        .where(eq(runtimes.id, coordinator.runtimeId));
      await connectTestRuntime(db, coordinator.runtimeId);
      vi.mocked(authorityForRuntime).mockReturnValue(authority);
      mockRuntime(async (...args) => {
        const changeSocket = () => {
          if (change === "disconnected") resetRuntimeConnectionsForTests();
          else registerStubRuntimeSocket(args[0]);
        };
        const originalBeforeDispatch = args[5];
        const beforeDispatch =
          point === "before selection"
            ? originalBeforeDispatch
            : async () => {
                await originalBeforeDispatch?.();
                changeSocket();
              };
        if (point === "before selection") changeSocket();
        return sendCommandWithAck(
          args[0],
          {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "command",
            commandId: args[4] ?? ulid(),
            command: args[1],
          },
          args[2],
          [],
          args[3],
          beforeDispatch,
          args[6],
        );
      });
      await expect(runPublication(db, seeded.taskId)).resolves.toEqual({
        outcome: "retry_scheduled",
      });
      const parked = point === "before selection";
      expect(await effect(db, seeded.taskId)).toMatchObject({
        state: "pending",
        attempts: 1,
        resultPublishPushSequence: parked ? 0 : 1,
      });
      expect(await db.select().from(gitPushRequests)).toMatchObject([
        { origin: "publication", state: parked ? "dispatching" : "failed", sendAttempts: 0 },
      ]);
      expect(await db.select().from(resultAttemptPublications)).toEqual([]);
      expect(providerSends).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["oversized payload", "ACK rejected"] as const)(
    "settles %s failures in publication",
    async (failure) => {
      const { db, pglite, seeded } = await fixture(2214);
      try {
        await attachRuntime(db, seeded);
        await submit(db, seeded, "non-refusal-publication");
        mockRuntime((...args) => {
          const identity = {
            runtimeId: args[0],
            commandId: args[4] ?? ulid(),
            commandType: "GitPush",
            dispatchedAt: new Date(),
          };
          const error =
            failure === "oversized payload"
              ? new CommandPayloadTooLargeError(101, 100)
              : new CommandAckRejectedError(identity.commandId, "push refused");
          return Promise.reject(error);
        });
        await runPublication(db, seeded.taskId);
        expect(await effect(db, seeded.taskId)).toMatchObject({
          state: "pending",
          attempts: 1,
          resultPublishPushSequence: 1,
        });
        expect(
          await db
            .select()
            .from(events)
            .where(
              and(
                eq(events.taskId, seeded.taskId),
                eq(events.eventType, "ResultPublicationFailed"),
              ),
            ),
        ).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("charges a push wait only while validation has not taken the publication", async () => {
    const { db, pglite, seeded } = await fixture(2903);
    try {
      await attachRuntime(db, seeded);
      await installTestCodeTarget(db, seeded.taskId);
      await createValidatorTopology(db, seeded, { count: 1 });
      const result = await submit(db, seeded, "push-wait-validation-restart");
      // The runtime starts the push; its report stays outstanding.
      mockRuntime(async (...args) => {
        if (args[1].type !== "GitPush")
          throw new CommandNotDispatchedError("only the publication push reaches this runtime");
        await args[6]?.(() => undefined);
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: args[4] ?? "push",
          accepted: true,
          result: { pushId: args[4], started: true },
        };
      });
      const pushes = () =>
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter(([, command]) => command.type === "GitPush");
      expect(await runPublication(db, seeded.taskId)).toEqual({ outcome: "retry_scheduled" });
      const push = must((await db.select().from(gitPushRequests))[0], "publication push");
      const waiting = `waiting for push ${push.id}`;
      expect(await effect(db, seeded.taskId)).toMatchObject({
        state: "pending",
        lastError: waiting,
        retryAttempts: 1,
      });
      // Retry validation commits after this claim passed its validation fence
      // and before it records the push wait.
      const currentPushLookup = currentPush.loadCurrentPushId;
      const pushLookup = vi.spyOn(currentPush, "loadCurrentPushId");
      pushLookup.mockImplementationOnce(async (...args) => {
        expect(
          await ensureResultAttemptValidation(db, {
            taskId: seeded.taskId,
            attemptId: result.attemptId,
            nextPass: { commandId: "push-wait-validation-retry", userId: seeded.userId },
          }),
        ).not.toBeNull();
        return currentPushLookup(...args);
      });
      expect(await runPublication(db, seeded.taskId)).toEqual({ outcome: "wait_deferred" });
      pushLookup.mockRestore();
      expect(
        await db
          .select({ standing: resultAttempts.validationStanding })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, result.attemptId)),
      ).toEqual([{ standing: "running" }]);
      const paused = { state: "pending", lastError: null, retryAttempts: 1 };
      expect(await effect(db, seeded.taskId)).toMatchObject(paused);
      // The refusal report lands while validation still holds the publication.
      expect(
        await reportPushOutcome(db, push.id, {
          state: "failed",
          error: "ExpectedRemoteRefMoved: external move",
          errorClass: "remote_head_moved",
        }),
      ).toMatchObject({ settled: true });
      expect(await runPublication(db, seeded.taskId)).toEqual({ outcome: "wait_deferred" });
      expect(await effect(db, seeded.taskId)).toMatchObject(paused);
      expect(pushes().map((call) => call[4])).toEqual([push.id]);
      expect(
        await db
          .select()
          .from(events)
          .where(
            and(eq(events.taskId, seeded.taskId), eq(events.eventType, "ResultPublicationFailed")),
          ),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["active push", "failed push", "dead effect", "missing push"] as const)(
    "projects a publication deferral with an %s",
    async (condition) => {
      const { db, pglite, seeded } = await fixture(2228);
      try {
        await attachRuntime(db, seeded);
        const result = await submit(db, seeded, "publication-push-projection");
        mockRuntime(async (...args) => {
          await args[6]?.(() => undefined);
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: args[4] ?? "push",
            accepted: true,
            result: { pushId: args[4], started: true },
          };
        });
        await expect(runPublication(db, seeded.taskId)).resolves.toEqual({
          outcome: "retry_scheduled",
        });
        const deferred = await effect(db, seeded.taskId);
        expect(deferred).toMatchObject({ state: "pending", attempts: 1 });
        expect(deferred.lastError).toMatch(/^waiting for push /);
        const [push] = await db.select().from(gitPushRequests);
        if (!push) throw new Error("Publication push missing");
        expect(push).toMatchObject({ state: "running", ownerEffectId: deferred.id });
        if (condition === "failed push") {
          await db
            .update(gitPushRequests)
            .set({ state: "failed", error: "Push refused", completedAt: new Date() })
            .where(eq(gitPushRequests.id, push.id));
        } else if (condition === "dead effect") {
          await db
            .update(taskEffects)
            .set({ state: "dead" })
            .where(eq(taskEffects.id, deferred.id));
        } else if (condition === "missing push") {
          await db.delete(gitPushRequests).where(eq(gitPushRequests.id, push.id));
        }
        const view = await loadResultPublicationView(db, {
          taskId: seeded.taskId,
          attemptId: result.attemptId,
        });
        expect(view).toMatchObject(
          condition === "active push"
            ? { state: "pending", retryable: false, failure: null }
            : { state: "failed", failure: deferred.lastError },
        );
        expect(providerSends).not.toHaveBeenCalled();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["ACK lost", "ACK timeout"] as const)(
    "counts a no-progress retry while waiting on the push row after an %s",
    async (failure) => {
      const { db, pglite, seeded, headSha } = await fixture(2215);
      try {
        await attachRuntime(db, seeded);
        await submit(db, seeded, "uncertain-publication");
        mockRuntime(async (...args) => {
          await args[6]?.(() => undefined);
          const identity = {
            runtimeId: args[0],
            commandId: args[4] ?? ulid(),
            commandType: "GitPush",
            dispatchedAt: new Date(),
          };
          throw failure === "ACK lost"
            ? new CommandAckLostError({ ...identity, message: "ACK lost" })
            : new CommandAckTimeoutError({ ...identity, timeoutMs: 30_000 });
        });
        await expect(runPublication(db, seeded.taskId)).resolves.toEqual({
          outcome: "retry_scheduled",
        });
        expect(await effect(db, seeded.taskId)).toMatchObject({
          state: "pending",
          attempts: 1,
          resultPublishPushSequence: 0,
        });
        const [row] = await db.select().from(gitPushRequests);
        expect(row).toMatchObject({ state: "awaiting_result", sendAttempts: 1 });
        if (!row) throw new Error("push row missing");

        const provider = providerForHead(headSha);
        expect(await runPublication(db, seeded.taskId)).toEqual({ outcome: "retry_scheduled" });
        const pushes = vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter(([, cmd]) => cmd.type === "GitPush");
        expect(pushes.map((call) => call[4])).toEqual([row.id]);
        expect(provider.createPullRequest).not.toHaveBeenCalled();
        expect(await reportSuccessfulPush(db, row.id, headSha)).toMatchObject({ settled: true });
        await expect(runPublication(db, seeded.taskId)).resolves.toEqual({ outcome: "settled" });
        expect(provider.createPullRequest).toHaveBeenCalledOnce();
        expect(
          await db
            .select()
            .from(events)
            .where(
              and(
                eq(events.taskId, seeded.taskId),
                eq(events.eventType, "ResultPublicationFailed"),
              ),
            ),
        ).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["deadline failure", "success"] as const)(
    "reads a settled push row (%s) without reconnecting its runtime",
    async (outcome) => {
      const { db, pglite, seeded, headSha } = await fixture(2216);
      try {
        await attachRuntime(db, seeded);
        await submit(db, seeded, "offline-settled-publication");
        // The runtime accepts the start and reports nothing.
        mockRuntime(async (...args) => {
          const id = args[4] ?? "push";
          await args[6]?.(() => undefined);
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: id,
            accepted: true,
            result: { pushId: id, started: true },
          };
        });
        await expect(runPublication(db, seeded.taskId)).resolves.toEqual({
          outcome: "retry_scheduled",
        });
        const [row] = await db.select().from(gitPushRequests);
        if (!row) throw new Error("push row missing");
        expect(row.state).toBe("running");

        await reportPushOutcome(
          db,
          row.id,
          outcome === "success"
            ? { state: "succeeded", headSha }
            : { state: "failed", error: "runtime did not report the push result" },
        );
        const forge = await createTestRuntime(db, { accountId: seeded.accountId });
        const forgeAuthority = registerStubRuntimeSocket(forge.runtimeId);
        publicationAuthorities.set(forge.runtimeId, forgeAuthority);
        await connectTestRuntime(db, forge.runtimeId, { session: forgeAuthority });
        const disconnected = must(publicationAuthorities.get(row.runtimeId), "push socket");
        markRuntimeUnready(
          row.runtimeId,
          disconnected.connectionId,
          disconnected.activeConnectionSeq,
        );
        publicationAuthorities.delete(row.runtimeId);
        await db
          .update(runtimes)
          .set({ status: "disconnected" })
          .where(eq(runtimes.id, row.runtimeId));
        vi.mocked(isRuntimeConnected).mockImplementation((id) => id !== row.runtimeId);
        reportPush(headSha);
        const provider = providerForHead(headSha);
        const failures = () =>
          db
            .select()
            .from(events)
            .where(
              and(
                eq(events.taskId, seeded.taskId),
                eq(events.eventType, "ResultPublicationFailed"),
              ),
            );
        if (outcome === "success") {
          await expect(runPublication(db, seeded.taskId)).resolves.toEqual({
            outcome: "settled",
          });
          expect(provider.createPullRequest).toHaveBeenCalledTimes(1);
          const creates = vi
            .mocked(sendRuntimeCommand)
            .mock.calls.filter(
              ([, cmd]) => cmd.type === "ProviderOp" && cmd.op.type === "createPullRequest",
            );
          expect(creates.map(([runtimeId]) => runtimeId)).toEqual([forge.runtimeId]);
          expect(await failures()).toHaveLength(0);
        } else {
          await runPublication(db, seeded.taskId);
          expect(await effect(db, seeded.taskId)).toMatchObject({
            state: "pending",
            attempts: 2,
            resultPublishPushSequence: 1,
          });
          expect(await failures()).toHaveLength(1);
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("commits pending review before runtime or provider I/O and gates validation", async () => {
    const first = await fixture(2170);
    try {
      const result = await submit(first.db, first.seeded, "pending-publication");
      expect(result).toMatchObject({
        attemptState: "submitted",
        review: "awaiting_review",
      });
      expect(result.items[0]).toMatchObject({
        type: "repository_snapshot",
        displayMetadata: { branch: "b1", headSha: first.headSha },
      });
      // The freeze's branch probe is the only runtime I/O; nothing publishes.
      expect(vi.mocked(sendRuntimeCommand).mock.calls.map((call) => call[1].type)).toEqual([
        "WorktreeStatus",
      ]);
      expect(providerSends).not.toHaveBeenCalled();
      expect(
        await loadResultPublicationView(first.db, {
          taskId: first.seeded.taskId,
          attemptId: result.attemptId,
        }),
      ).toMatchObject({
        attemptId: result.attemptId,
        state: "pending",
        retryable: false,
      });
      expect(await effect(first.db, first.seeded.taskId)).toMatchObject({
        state: "pending",
        resultPublishStage: "intent",
        resultPublishCallAttempts: 0,
      });
      const view = await loadTaskResultViews(first.db, first.seeded.taskId);
      // Plain Accept waits for the pull request the Result owes.
      expect(view.currentResult?.canMemberAccept).toBe(false);
      expect(view.currentResult?.memberAcceptBlock).toBe("publication_pending");
      expect(view.currentResult?.canMemberAcceptAndMerge).toBe(false);
      expect(view.currentResult?.memberMergeAwaitsPublication).toBe("pending");
      expect(
        view.currentResult?.attempts.find((attempt) => attempt.id === result.attemptRef)
          ?.publication,
      ).toMatchObject({ state: "pending" });
    } finally {
      await destroyTestDatabase(first.pglite);
    }
  });

  describe("plain member Accept of a Result that owes a pull request", () => {
    function accept(
      db: AppDb,
      seeded: Awaited<ReturnType<typeof scaffoldTask>>,
      result: { resultId: string; attemptId: string },
      commandId: string,
    ) {
      return acceptResultAsMember(db, {
        taskId: seeded.taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
        actorUserId: seeded.userId,
        commandId,
        action: { kind: "accept_deliverable", ownerKind: "result", ownerId: result.attemptId },
      });
    }
    async function offered(
      db: AppDb,
      seeded: Awaited<ReturnType<typeof scaffoldTask>>,
      attemptId: string,
    ) {
      const view = (await loadTaskResultViews(db, seeded.taskId)).currentResult;
      return {
        canMemberAccept: view?.canMemberAccept,
        memberAcceptBlock: view?.memberAcceptBlock,
        actions: await loadMemberResultDecisionActions(db, {
          taskId: seeded.taskId,
          attemptId,
          actorUserId: seeded.userId,
        }),
      };
    }
    async function reviews(db: AppDb, taskId: string) {
      return db.select().from(resultReviews).where(eq(resultReviews.taskId, taskId));
    }
    /** The Slack card's status and whether it offers Accept. */
    async function card(db: AppDb, taskId: string, attemptId: string) {
      const [attempt] = await db
        .select()
        .from(resultAttempts)
        .where(eq(resultAttempts.id, attemptId));
      const row = must(attempt, "Result attempt");
      const status = must(
        await loadResultCardStatus(db, {
          taskId,
          attemptId,
          attemptState: row.state,
          validationStanding: row.validationStanding,
          validationRequired: row.validationRequired,
        }),
        "card status",
      );
      return {
        status,
        accept: (
          await resultCardMemberDecisions(db, {
            taskId,
            attemptId,
            status,
            canMemberApprove: false,
            hasDocumentProposals: false,
          })
        ).memberAcceptAvailable,
      };
    }

    it("is refused through validation and publication, and admitted once designated", async () => {
      const { db, pglite, seeded, headSha } = await fixture(2290, "light");
      const origin = process.env.UNC_PUBLIC_URL;
      try {
        // A Slack thread receives the Result card; its saved render shows what a member can press.
        process.env.UNC_PUBLIC_URL = "https://unc.example";
        const { binding } = await seedSlackIntegration(db, seeded);
        const channel = await seedSlackTaskChannel(db, seeded, {
          channel: "CREVIEW",
          ts: "1700000000.000001",
          bindingId: binding.id,
        });
        await db
          .update(tasks)
          .set({ automaticResultChannelKey: channel.logicalKey })
          .where(eq(tasks.id, seeded.taskId));
        const cardButtons = async () => {
          const [projection] = await db
            .select()
            .from(slackResultCardProjections)
            .where(eq(slackResultCardProjections.taskId, seeded.taskId));
          const actions = must(projection, "Result card").desiredRender?.entity.entity_payload
            .actions;
          return {
            generation: must(projection, "Result card").generation,
            labels: [...(actions?.primary_actions ?? []), ...(actions?.overflow_actions ?? [])].map(
              (action) => action.text,
            ),
          };
        };
        await attachRuntime(db, seeded);
        await createValidatorTopology(db, seeded, { count: 1 });
        await spendCoordinatorReviewDream(db, seeded);
        const result = await submit(db, seeded, "gated-accept");
        expect(result).toMatchObject({ review: "awaiting_validation" });
        await expect(accept(db, seeded, result, "during-validation")).rejects.toThrow(
          RESULT_ACCEPT_VALIDATION_RUNNING_MESSAGE,
        );
        expect(await reviews(db, seeded.taskId)).toEqual([]);
        const validating = await offered(db, seeded, result.attemptId);
        expect(validating).toMatchObject({
          canMemberAccept: false,
          memberAcceptBlock: "validation_running",
        });
        expect(validating.actions).not.toContain("accept");

        const [pass] = await db
          .select()
          .from(validations)
          .where(eq(validations.attemptId, result.attemptId));
        await expect(
          settleRoundIfTerminal(db, {
            validationId: must(pass, "Result validation pass").id,
            status: "completed",
            summary: "PASS. No findings.",
          }),
        ).resolves.toMatchObject({ settled: true });
        await expect(accept(db, seeded, result, "before-designation")).rejects.toThrow(
          RESULT_ACCEPT_PUBLICATION_PENDING_MESSAGE,
        );
        expect(await reviews(db, seeded.taskId)).toEqual([]);
        expect(await offered(db, seeded, result.attemptId)).toMatchObject({
          canMemberAccept: false,
          memberAcceptBlock: "publication_pending",
        });
        // The Slack card reads ready but withholds Accept like the embed.
        expect(await card(db, seeded.taskId, result.attemptId)).toEqual({
          status: "ready_for_review",
          accept: false,
        });
        const beforeDesignation = await cardButtons();
        expect(beforeDesignation.labels).toEqual(["Request changes"]);

        await flushBackgroundWork();
        const runtimeId = await attachRuntime(db, seeded);
        await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, seeded.taskId));
        reportPush(headSha);
        providerForHead(headSha);
        const row = await effect(db, seeded.taskId);
        await expect(
          runEffectSweep(db, {
            kinds: ["result_publish"],
            effectIds: [row.id],
            now: await effectRetryClock(db, { effectIds: [row.id] }),
          }),
        ).resolves.toMatchObject({ claimed: 1, completed: 1 });
        expect(await effect(db, seeded.taskId)).toMatchObject({
          state: "succeeded",
          lastError: null,
        });
        const designated = await offered(db, seeded, result.attemptId);
        expect(designated).toMatchObject({ canMemberAccept: true, memberAcceptBlock: null });
        expect(designated.actions).toContain("accept");
        expect(await card(db, seeded.taskId, result.attemptId)).toEqual({
          status: "ready_for_review",
          accept: true,
        });
        // The designation re-rendered the posted card, now with Accept.
        const afterDesignation = await cardButtons();
        expect(afterDesignation.generation).toBeGreaterThan(beforeDesignation.generation);
        expect(afterDesignation.labels).toEqual(["Request changes", "Accept"]);

        // A manual round opened after designation closes it again.
        const [round] = await db
          .insert(validationRounds)
          .values({
            id: ulid(),
            projectId: seeded.projectId,
            taskId: seeded.taskId,
            targetKind: "result",
            resultId: result.resultId,
            attemptId: result.attemptId,
          })
          .returning();
        await expect(accept(db, seeded, result, "manual-round")).rejects.toThrow(
          RESULT_ACCEPT_VALIDATION_RUNNING_MESSAGE,
        );
        await db
          .update(validationRounds)
          .set({ status: "cancelled", settledAt: new Date() })
          .where(eq(validationRounds.id, must(round, "manual round").id));

        await accept(db, seeded, result, "after-designation");
        expect(await reviews(db, seeded.taskId)).toMatchObject([{ decision: "accept" }]);
      } finally {
        if (origin === undefined) delete process.env.UNC_PUBLIC_URL;
        else process.env.UNC_PUBLIC_URL = origin;
        await destroyTestDatabase(pglite);
      }
    });

    it("names a Result whose pull request the current setup cannot publish", async () => {
      const { db, pglite, seeded } = await fixture(2291, "light");
      try {
        await attachRuntime(db, seeded);
        await createValidatorTopology(db, seeded, { count: 1 });
        await spendCoordinatorReviewDream(db, seeded);
        const result = await submit(db, seeded, "unpublishable-accept");
        // Released without a publication request, then the branch moved away.
        await db
          .update(validationRounds)
          .set({ status: "cancelled", settledAt: new Date() })
          .where(eq(validationRounds.attemptId, result.attemptId));
        await db
          .update(agents)
          .set({ branchName: "elsewhere" })
          .where(eq(agents.id, seeded.coordinator.id));
        await expect(accept(db, seeded, result, "unpublishable")).rejects.toThrow(
          RESULT_ACCEPT_PUBLICATION_UNAVAILABLE_MESSAGE,
        );
        expect(await reviews(db, seeded.taskId)).toEqual([]);
        expect(await offered(db, seeded, result.attemptId)).toMatchObject({
          canMemberAccept: false,
          memberAcceptBlock: "publication_unavailable",
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  it("does not arm publication for not-required delivery or a goal child", async () => {
    const notRequired = await fixture(2176);
    try {
      await updateTaskPolicy(notRequired.db, notRequired.seeded.taskId, {
        deliveryCode: "not_required",
      });
      await submit(notRequired.db, notRequired.seeded, "not-required-result");
      expect(
        await notRequired.db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.effectKind, "result_publish")),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(notRequired.pglite);
    }

    const child = await fixture(2177);
    try {
      const goalId = ulid();
      await createTaskWithLifecycle(child.db, {
        task: withTaskExecutionPolicy({
          id: goalId,
          projectId: child.seeded.projectId,
          number: 2178,
          workflowId: child.seeded.workflowId,
          slug: "publication-goal-parent",
          title: "Goal parent",
          content: "Goal",
          deliveryCode: "required",
          resultRequirement: "required",
          kind: "goal",
          createdBy: child.seeded.userId,
        }),
        commandId: "seed-publication-goal-parent",
        ingress: "browser",
        receipt: { scope: "project", scopeId: child.seeded.projectId },
      });
      await updateTaskPolicy(child.db, child.seeded.taskId, {
        goalTaskId: goalId,
        relatedTaskId: goalId,
      });
      const result = await submit(child.db, child.seeded, "goal-child-result");
      expect(result.items[0]).toMatchObject({ type: "goal_child_snapshot" });
      expect(
        await child.db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.effectKind, "result_publish")),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(child.pglite);
    }
  });

  it("neither pushes nor opens a PR for a branch with no changes against its base", async () => {
    for (const autonomous of [false, true]) {
      const { db, pglite, seeded, headSha } = await fixture(autonomous ? 2191 : 2190);
      try {
        await attachRuntime(db, seeded);
        if (autonomous) {
          const [task] = await db.select().from(tasks).where(eq(tasks.id, seeded.taskId));
          if (!task) throw new Error("task missing");
          await updateTaskPolicy(db, seeded.taskId, {
            executionPolicy: { ...task.executionPolicy, autonomous: true },
          });
          // No review dream owed, so acceptance has nothing else to wait on.
          await db
            .update(projects)
            .set({ memoryEnabled: false })
            .where(eq(projects.id, seeded.projectId));
        }
        mockRuntime((...args) => {
          if (args[1].type !== "WorktreeStatus") throw new Error(`unexpected ${args[1].type}`);
          expect(args[1]).toMatchObject({ baseBranch: expect.any(String) as string });
          return Promise.resolve({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: "probe",
            accepted: true,
            result: {
              gitBacked: true,
              head: headSha,
              branch: "b1",
              dirty: false,
              assignedBranch: "b1",
              assignedBranchHead: headSha,
              assignedBranchChangesBase: false,
            },
          } as never);
        });
        const result = await submit(db, seeded, `empty-branch-${String(autonomous)}`);
        const [item] = await db
          .select({ receipt: resultItems.snapshotProviderReceipt })
          .from(resultItems)
          .where(and(eq(resultItems.attemptId, result.attemptId), eq(resultItems.role, "primary")));
        expect(item?.receipt).toMatchObject({ emptyDiff: true });
        expect(
          await db.select().from(taskEffects).where(eq(taskEffects.effectKind, "result_publish")),
        ).toHaveLength(0);
        expect(
          await db
            .select()
            .from(events)
            .where(
              and(
                eq(events.taskId, seeded.taskId),
                eq(events.eventType, "ResultPublicationRequested"),
              ),
            ),
        ).toHaveLength(0);
        expect(
          await loadResultPublicationView(db, {
            taskId: seeded.taskId,
            attemptId: result.attemptId,
          }),
        ).toMatchObject({ state: "not_applicable" });
        expect(
          vi
            .mocked(sendRuntimeCommand)
            .mock.calls.some(([, command]) => command.type === "GitPush"),
        ).toBe(false);
        expect(providerSends).not.toHaveBeenCalled();
        // No merge to wait for: an autonomous task accepts it by itself, any
        // other waits for a member.
        const [attempt] = await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, result.attemptId));
        expect(attempt?.state).toBe(autonomous ? "accepted" : "submitted");
      } finally {
        await destroyTestDatabase(pglite);
      }
    }
  });

  it("publishes the repository snapshot of a Result whose document proposal comes first", async () => {
    // A mixed Result carries document proposals as primary items too. Document
    // items surround the snapshot in position, id and insertion order, so no
    // scan or join order hands the snapshot over without a type filter.
    const { db, pglite, seeded } = await fixture(2179);
    try {
      const result = await submit(db, seeded, "mixed-primary-result");
      const [snapshot] = await db
        .delete(resultItems)
        .where(eq(resultItems.attemptId, result.attemptId))
        .returning();
      if (!snapshot) throw new Error("repository snapshot item missing");
      const documentItem = (position: number, id: string) => ({
        ...snapshot,
        id,
        position,
        registeredType: "document_proposal" as const,
        title: `Proposal ${String(position)}`,
        snapshotSourceTaskId: null,
        snapshotBranch: null,
        snapshotHeadSha: null,
        snapshotProvider: null,
        snapshotProviderReceipt: null,
      });
      await db.insert(resultItems).values(documentItem(0, "0".repeat(26)));
      await db.insert(resultItems).values({ ...snapshot, position: 1 });
      await db.insert(resultItems).values(documentItem(2, "Z".repeat(26)));
      const intent = await loadResultPublishIntent(db, {
        taskId: seeded.taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
      });
      expect(intent?.payload.primaryItemId).toBe(snapshot.id);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("retries a rate-limited PR create after backoff without sticky ambiguous evidence", async () => {
    const { db, pglite, seeded, headSha } = await fixture(2190);
    try {
      await attachRuntime(db, seeded);
      await submit(db, seeded, "rate-limited-create");
      reportPush(headSha);
      const provider = {
        findPullRequests: vi.fn().mockResolvedValue([]),
        createPullRequest: vi
          .fn()
          .mockRejectedValueOnce(new GitProviderRateLimitedError("retry later", 403))
          .mockResolvedValueOnce({
            id: "provider-rate-retry",
            number: 59,
            webUrl: "https://github.com/o/r/pull/59",
            sourceRepositoryId: "7",
            targetRepositoryId: "7",
            headSha,
          }),
      };
      setProviderReplies(provider);
      const row = await effect(db, seeded.taskId);
      const effectIds = [row.id];
      await runEffectSweep(db, { effectIds, now: await effectRetryClock(db, { effectIds }) });
      expect(await effect(db, seeded.taskId)).toMatchObject({
        state: "pending",
        resultPublishStage: "pr_lookup",
        resultPublishCallAttempts: 0,
      });
      const [refused] = await createJournal(db, seeded.taskId);
      expect(refused?.prEvidence).toMatchObject({ knownUnsent: true });
      expect(refused?.prEvidence?.request).toBeUndefined();
      expect(await runEffectSweep(db, { effectIds, now: new Date(0) })).toMatchObject({
        claimed: 0,
      });
      expect(provider.createPullRequest).toHaveBeenCalledTimes(1);
      await runEffectSweep(db, { effectIds, now: await effectRetryClock(db, { effectIds }) });
      expect(provider.createPullRequest).toHaveBeenCalledTimes(2);
      expect(provider.findPullRequests).toHaveBeenCalledTimes(2);
      expect(await createJournal(db, seeded.taskId)).toMatchObject([
        { prEvidence: { knownUnsent: true } },
        { prEvidence: { request: { number: 59, id: "provider-rate-retry" } } },
      ]);
      expect(await effect(db, seeded.taskId)).toMatchObject({ state: "succeeded" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("creates and designates one exact PR, recording the push that fed it", async () => {
    const fixtureValue = await fixture(2172);
    const { db, pglite, seeded, headSha } = fixtureValue;
    const readyHook = vi.spyOn(prHooks, "onPinnedRequestReady");
    try {
      await attachRuntime(db, seeded);
      const result = await submit(db, seeded, "publish-success");
      const [before] = await db
        .select({ seq: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, seeded.taskId));
      reportPush(headSha);
      const provider = {
        findPullRequests: vi.fn(() => Promise.resolve([])),
        createPullRequest: vi.fn(() =>
          Promise.resolve({
            id: "provider-51",
            number: 51,
            webUrl: "https://github.com/o/r/pull/51",
            sourceRepositoryId: "7",
            targetRepositoryId: "7",
            headSha,
          }),
        ),
      };
      setProviderReplies(provider);
      const row = await effect(db, seeded.taskId);
      await expect(
        runEffectSweep(db, {
          kinds: ["result_publish"],
          effectIds: [row.id],
          now: await effectRetryClock(db, { effectIds: [row.id] }),
        }),
      ).resolves.toMatchObject({ claimed: 1, completed: 1 });
      expect(readyHook).toHaveBeenCalledOnce();
      expect(readyHook.mock.calls[0]?.[1]).toMatchObject({
        owner: { projectId: seeded.projectId, taskId: seeded.taskId, headSha },
        anchor: { remoteId: seeded.remote.remoteId, forgeRepoId: "7" },
      });
      expect(readyHook.mock.calls[0]?.[3]).toBe(51);
      expect(provider.findPullRequests).toHaveBeenCalledOnce();
      expect(provider.createPullRequest).toHaveBeenCalledOnce();
      expect(
        await db
          .select()
          .from(resultAttemptPublications)
          .where(eq(resultAttemptPublications.attemptId, result.attemptId)),
      ).toHaveLength(1);
      expect(
        await loadResultPublicationView(db, {
          taskId: seeded.taskId,
          attemptId: result.attemptId,
        }),
      ).toMatchObject({
        state: "designated",
        designation: { pullRequestNumber: 51, submittedHeadSha: headSha },
      });
      const resultView = (await loadTaskResultViews(db, seeded.taskId)).currentResult;
      expect(resultView?.canMemberAccept).toBe(true);
      expect(resultView?.memberAcceptBlock).toBeNull();
      expect(resultView?.canMemberAcceptAndMerge).toBe(true);
      expect(resultView?.memberMergeAwaitsPublication).toBeNull();
      expect(
        resultView?.attempts.find((attempt) => attempt.id === result.attemptRef)?.publication,
      ).toMatchObject({
        state: "designated",
        designation: {
          provider: "github",
          pullRequestNumber: 51,
          pullRequestUrl: "https://github.com/o/r/pull/51",
          headBranch: "b1",
          submittedHeadSha: headSha,
        },
      });
      await expect(
        invalidateChangedFrozenResultInputs(db, {
          taskId: seeded.taskId,
          attemptId: result.attemptId,
        }),
      ).resolves.toBe(false);
      // The push the publication performs is recorded like any other push, so
      // the card moves twice: once for that artifact, once for the designation.
      const pushed = await db
        .select()
        .from(artifacts)
        .where(and(eq(artifacts.taskId, seeded.taskId), eq(artifacts.type, "branch-pushed")));
      expect(pushed).toHaveLength(1);
      expect(pushed[0]?.refData).toMatchObject({ branch: "b1", sha: headSha });
      const [after] = await db
        .select({ seq: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, seeded.taskId));
      expect(after?.seq).toBe((before?.seq ?? 0) + 2);
      await expect(
        invalidateChangedFrozenResultInputs(db, {
          taskId: seeded.taskId,
          attemptId: result.attemptId,
        }),
      ).resolves.toBe(false);
      await pinConvertedTask(db, seeded);
      expect(
        await loadResultPublicationView(db, { taskId: seeded.taskId, attemptId: result.attemptId }),
      ).toMatchObject({
        state: "designated",
        designation: {
          pullRequestUrl: "https://github.com/o/r/pull/51",
          submittedHeadSha: headSha,
          baseBranch: "main",
        },
      });
    } finally {
      readyHook.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("publishes after a default-branch edit without disturbing the coordinator's execution", async () => {
    const { db, pglite, seeded, headSha } = await fixture(2173);
    try {
      await attachRuntime(db, seeded);
      const [project] = await db
        .select()
        .from(projectGitRemotes)
        .where(eq(projectGitRemotes.id, seeded.remote.remoteId));
      if (!project) throw new Error("fixture project has no repository");
      const snapshot: AgentExecutionRepo = {
        kind: "git",
        projectId: seeded.projectId,
        effectiveRepoUrl: project.repoUrl,
        verifiedOwner: { provider: "github", forgeOrigin: "https://github.com", repositoryId: "7" },
        repoUrl: project.repoUrl,
        defaultBranch: project.defaultBranch,
        gitProvider: project.gitProvider,
        readOnly: false,
      };
      await db
        .update(agents)
        .set({ executionRepo: snapshot, executionProjectId: seeded.projectId })
        .where(eq(agents.id, seeded.coordinator.id));
      await submit(db, seeded, "publish-after-branch-edit");
      const [before] = await db.select().from(agents).where(eq(agents.id, seeded.coordinator.id));
      if (!before?.runtimeId) throw new Error("coordinator has no runtime");

      // The row write a Default branch edit makes; it leaves execution ownership intact.
      await db
        .update(projectGitRemotes)
        .set({ defaultBranch: `${project.defaultBranch}-renamed` })
        .where(eq(projectGitRemotes.id, project.id));

      await expect(resolveStoredAgentExecutionTarget(db, before)).resolves.toMatchObject({
        snapshot,
      });
      await expect(
        verifySpawnExecutionGeneration(db, {
          agentId: before.id,
          runtimeId: before.runtimeId,
          generation: before.executionGeneration,
          snapshot,
        }),
      ).resolves.toBe("valid");

      reportPush(headSha);
      setProviderReplies({
        findPullRequests: vi.fn(() => Promise.resolve([])),
        createPullRequest: vi.fn(() =>
          Promise.resolve({
            id: "provider-52",
            number: 52,
            webUrl: "https://github.com/o/r/pull/52",
            sourceRepositoryId: "7",
            targetRepositoryId: "7",
            headSha,
          }),
        ),
      });
      const row = await effect(db, seeded.taskId);
      await expect(
        runEffectSweep(db, {
          kinds: ["result_publish"],
          effectIds: [row.id],
          now: await effectRetryClock(db, { effectIds: [row.id] }),
        }),
      ).resolves.toMatchObject({ claimed: 1, completed: 1 });

      const [after] = await db.select().from(agents).where(eq(agents.id, seeded.coordinator.id));
      expect(after).toMatchObject({
        state: before.state,
        errorType: null,
        executionGeneration: before.executionGeneration,
        turnIncarnationId: before.turnIncarnationId,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  describe("exact CI demand before and after designation", () => {
    it.each(["new", "reused"] as const)(
      "%s request and its exact CI witness commit together with designation",
      async (mode) => {
        const { db, pglite, seeded, headSha } = await fixture(mode === "new" ? 2600 : 2601);
        try {
          await attachRuntime(db, seeded);
          const oldStatus = {
            id: "9500",
            number: 95,
            state: "open" as const,
            headSha: "0".repeat(40),
            webUrl: "https://github.com/o/r/pull/95",
            sourceRepositoryId: "7",
            targetRepositoryId: "7",
            headBranch: "b1",
            targetBranch: "main",
            mergeCommitSha: null,
            mergeable: true,
            mergedAt: null,
          };
          const prior = mode === "reused" ? await retainRequest(db, seeded, oldStatus) : null;
          const result = await submit(db, seeded, "exact-ci-transaction");
          const readHead = () =>
            db.select().from(forgeCiHeadStates).where(eq(forgeCiHeadStates.headSha, headSha));
          expect(await readHead()).toEqual([]);
          const push = cachedPush(headSha);
          const provider = providerForHead(headSha);
          const read = vi.fn(async () => {
            expect(await readHead()).toMatchObject([
              {
                headSha,
                prWitnesses: [],
                pendingAttempts: [{ taskId: seeded.taskId, attemptId: result.attemptId }],
              },
            ]);
            return {
              ...oldStatus,
              headSha,
              id: mode === "reused" ? oldStatus.id : "provider-retry",
            };
          });
          setProviderReplies({ ...provider, getPullRequestStatus: read });
          let inspected = false;
          const rolledBack = rollbackBeforeCommit(db, async (tx) => {
            const [publication] = await tx
              .select()
              .from(resultAttemptPublications)
              .where(eq(resultAttemptPublications.taskId, seeded.taskId));
            if (!publication) return false;
            const [pr] = await tx
              .select()
              .from(artifacts)
              .where(and(eq(artifacts.taskId, seeded.taskId), eq(artifacts.type, "pr")));
            expect(pr).toMatchObject({
              prNumber: 95,
              refData: { headSha, repository: { forgeRepoId: "7" } },
            });
            expect(
              await tx
                .select()
                .from(forgeCiHeadStates)
                .where(eq(forgeCiHeadStates.headSha, headSha)),
            ).toMatchObject([
              {
                headSha,
                prWitnesses: [{ prNumber: 95 }],
                dueAt: expect.any(Date) as Date,
              },
            ]);
            inspected = true;
            return true;
          });
          expect(await runPublication(rolledBack, seeded.taskId)).toEqual({
            outcome: "retry_scheduled",
          });
          expect(inspected).toBe(true);
          expect(await readHead()).toMatchObject([{ headSha, prWitnesses: [] }]);
          expect(await db.select().from(resultAttemptPublications)).toEqual([]);
          expect(
            await db
              .select()
              .from(artifacts)
              .where(and(eq(artifacts.taskId, seeded.taskId), eq(artifacts.type, "pr"))),
          ).toEqual(prior ? [prior] : []);
          expect(await runPublication(db, seeded.taskId)).toEqual({ outcome: "settled" });
          expect(await db.select().from(resultAttemptPublications)).toMatchObject([
            {
              attemptId: result.attemptId,
              submittedHeadSha: headSha,
              providerPullRequestNumber: 95,
            },
          ]);
          expect(await readHead()).toMatchObject([{ headSha, prWitnesses: [{ prNumber: 95 }] }]);
          expect(push.executions()).toBe(1);
          expect(provider.createPullRequest).toHaveBeenCalledTimes(mode === "new" ? 1 : 0);
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );
  });

  it("resets a reused PR artifact to the published head before designation", async () => {
    const fixtureValue = await fixture(2173);
    const { db, pglite, seeded, headSha } = fixtureValue;
    try {
      await attachRuntime(db, seeded);
      const status = {
        id: "provider-52",
        number: 52,
        webUrl: "https://github.com/o/r/pull/52",
        sourceRepositoryId: "7",
        targetRepositoryId: "7",
        headSha: "0".repeat(40),
        headBranch: "b1",
        targetBranch: "main",
        state: "open" as const,
        mergeable: false,
        mergeCommitSha: null,
        mergedAt: null,
      };
      const prior = await retainRequest(db, seeded, status);
      const reusedId = prior.id;
      await db
        .update(artifacts)
        .set({
          refData: {
            ...prior.refData,
            merge_conflict: "true",
            merge_conflict_err: "old conflict",
            ci_build: "success",
            ci_test: "failure",
            ci_test_err: "old failure",
          },
        })
        .where(eq(artifacts.id, reusedId));
      const result = await submit(db, seeded, "publish-reused-artifact");
      reportPush(headSha);
      const provider = {
        findPullRequests: vi.fn(),
        createPullRequest: vi.fn(),
        getPullRequestStatus: vi.fn().mockResolvedValue({ ...status, headSha, mergeable: null }),
      };
      setProviderReplies(provider);
      const row = await effect(db, seeded.taskId);
      await expect(
        runEffectSweep(db, {
          kinds: ["result_publish"],
          effectIds: [row.id],
          now: await effectRetryClock(db, { effectIds: [row.id] }),
        }),
      ).resolves.toMatchObject({ claimed: 1, completed: 1 });
      expect(
        await loadResultPublicationView(db, {
          taskId: seeded.taskId,
          attemptId: result.attemptId,
        }),
      ).toMatchObject({ state: "designated", designation: { pullRequestNumber: 52 } });
      const prs = await db
        .select()
        .from(artifacts)
        .where(and(eq(artifacts.taskId, seeded.taskId), eq(artifacts.type, "pr")));
      expect(prs.map((pr) => pr.id)).toEqual([reusedId]);
      expect(prs[0]?.refData).toMatchObject({
        repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
        providerId: "provider-52",
        headBranch: "b1",
        headSha,
      });
      expect(prs[0]?.refData).not.toHaveProperty("merge_conflict_err");
      for (const scalar of ["merge_conflict", "mergeabilityEpisode", "ci_test", "ci_test_err"])
        expect(prs[0]?.refData).not.toHaveProperty(scalar);
      expect(
        await db
          .select({
            payload: integrationInbox.payload,
            state: integrationInboxDeliveries.status,
            access: integrationInbox.accessTarget,
          })
          .from(integrationInbox)
          .innerJoin(
            integrationInboxDeliveries,
            eq(integrationInboxDeliveries.inboxId, integrationInbox.id),
          )
          .where(
            and(
              eq(integrationInbox.taskId, seeded.taskId),
              eq(integrationInbox.connectionKey, REQUEST_KEY),
            ),
          ),
      ).toMatchObject([
        {
          payload: {
            taskId: seeded.taskId,
            artifactId: reusedId,
            number: 52,
            requestId: "provider-52",
            remoteId: seeded.remote.remoteId,
            repoId: "7",
            sha: headSha,
          },
          state: "pending",
          access: { frozen: { status: "checking" } },
        },
      ]);
      expect(provider.getPullRequestStatus).toHaveBeenCalledExactlyOnceWith({ number: 52 });
      expect(provider.findPullRequests).not.toHaveBeenCalled();
      expect(provider.createPullRequest).not.toHaveBeenCalled();
      expect(
        await db.select().from(forgeCiHeadStates).where(eq(forgeCiHeadStates.headSha, headSha)),
      ).toMatchObject([{ prWitnesses: [{ prNumber: 52 }] }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["catches up", "still stale"] as const)(
    "reconciles an exact retained request after its provider head %s",
    async (mode) => {
      const { db, pglite, seeded, headSha } = await fixture(2182);
      try {
        await attachRuntime(db, seeded);
        const stale = "d".repeat(40);
        const pr: PullRequestStatus = {
          id: "provider-61",
          number: 61,
          webUrl: "https://github.com/o/r/pull/61",
          state: "open",
          sourceRepositoryId: "7",
          targetRepositoryId: "7",
          targetBranch: "main",
          headBranch: "b1",
          headSha: stale,
          mergeable: null,
          mergeCommitSha: null,
          mergedAt: null,
        };
        await retainRequest(db, seeded, pr);
        const result = await submit(db, seeded, "publish-head-lag");
        cachedPush(headSha);
        const provider = {
          findPullRequests: vi.fn(),
          createPullRequest: vi.fn(),
          getPullRequestStatus: vi
            .fn()
            .mockResolvedValueOnce(pr)
            .mockResolvedValue({ ...pr, headSha: mode === "catches up" ? headSha : stale }),
        };
        setProviderReplies(provider);
        await runPublication(db, seeded.taskId);
        const view = () =>
          loadResultPublicationView(db, { taskId: seeded.taskId, attemptId: result.attemptId });
        expect(await view()).toMatchObject({ designation: null });
        await expect(
          retryResultPublication(db, {
            taskId: seeded.taskId,
            projectId: seeded.projectId,
            resultId: result.resultId,
            attemptId: result.attemptId,
          }),
        ).resolves.toMatchObject({ status: "queued" });
        await runPublication(db, seeded.taskId);
        expect(provider.getPullRequestStatus.mock.calls).toEqual([
          [{ number: 61 }],
          [{ number: 61 }],
        ]);
        expect(provider.findPullRequests).not.toHaveBeenCalled();
        expect(provider.createPullRequest).not.toHaveBeenCalled();
        if (mode === "catches up") {
          expect(await view()).toMatchObject({
            state: "designated",
            designation: { pullRequestNumber: 61, submittedHeadSha: headSha },
          });
        } else {
          expect(await view()).toMatchObject({ state: "failed" });
          expect(await db.select().from(resultAttemptPublications)).toEqual([]);
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("publishes a head the monitor never journaled, as a rebase leaves behind", async () => {
    // The freeze takes its head from the assigned branch ref, so after a rebase
    // the frozen head belongs to no commit artifact at all. `loadExactPublishOwners`
    // runs three times on the way through — before the push, after it, and at
    // settlement — and a sha comparison in any of them kills the effect as stale:
    // nothing pushed, no PR, no error anywhere. A test that stops at
    // `loadResultPublishIntent` cannot see that, which is why this one runs the
    // whole effect.
    const fixtureValue = await fixture(2178);
    const { db, pglite, seeded, headSha } = fixtureValue;
    const rebasedSha = "d".repeat(40);
    try {
      await attachRuntime(db, seeded);
      // The probe answers with the post-rebase ref, and deliberately reports no
      // stream cursor: the fence then comes from our own applied high-water, so
      // this case is about the HEAD and nothing else.
      mockRuntime(async (...args) => {
        if (args[1].type === "GitPush") return acceptPushAt(args, rebasedSha);
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: "probe",
          accepted: true,
          result:
            args[1].type === "WorktreeStatus"
              ? {
                  gitBacked: true,
                  head: rebasedSha,
                  branch: "b1",
                  dirty: false,
                  assignedBranch: "b1",
                  assignedBranchHead: rebasedSha,
                }
              : { branch: "b1", headSha: rebasedSha },
        } as never;
      });
      const result = await submit(db, seeded, "publish-rebased");
      const [item] = await db
        .select({ headSha: resultItems.snapshotHeadSha })
        .from(resultItems)
        .where(and(eq(resultItems.attemptId, result.attemptId), eq(resultItems.role, "primary")));
      expect(item?.headSha).toBe(rebasedSha);
      // Still the pre-rebase sha, and still the newest artifact there is. This
      // is the disagreement the three gates used to reject.
      const [artifact] = await db
        .select({ refData: artifacts.refData })
        .from(artifacts)
        .where(and(eq(artifacts.taskId, seeded.taskId), eq(artifacts.type, "commit")));
      expect((artifact?.refData as { sha: string }).sha).toBe(headSha);

      const provider = {
        findPullRequests: vi.fn(() => Promise.resolve([])),
        createPullRequest: vi.fn(() =>
          Promise.resolve({
            id: "provider-78",
            number: 78,
            webUrl: "https://github.com/o/r/pull/78",
            sourceRepositoryId: "7",
            targetRepositoryId: "7",
            headSha: rebasedSha,
          }),
        ),
      };
      setProviderReplies(provider);
      const row = await effect(db, seeded.taskId);
      await expect(
        runEffectSweep(db, {
          kinds: ["result_publish"],
          effectIds: [row.id],
          now: await effectRetryClock(db, { effectIds: [row.id] }),
        }),
      ).resolves.toMatchObject({ claimed: 1, completed: 1 });
      expect(
        vi.mocked(sendRuntimeCommand).mock.calls.some(([, command]) => command.type === "GitPush"),
      ).toBe(true);
      expect(provider.createPullRequest).toHaveBeenCalledOnce();
      expect(
        await db
          .select()
          .from(resultAttemptPublications)
          .where(eq(resultAttemptPublications.attemptId, result.attemptId)),
      ).toHaveLength(1);
      expect(
        await loadResultPublicationView(db, {
          taskId: seeded.taskId,
          attemptId: result.attemptId,
        }),
      ).toMatchObject({
        state: "designated",
        designation: { pullRequestNumber: 78, submittedHeadSha: rebasedSha },
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("publishes although the coordinator has since committed on a detour branch", async () => {
    // A detour commit moves the assigned ref not at all, so `CommitDetected` for
    // it invalidates nothing — and then the publication gate must not read it as
    // stale ownership either. It used to: the artifact lookup ordered across
    // every branch and only afterwards rejected the branch mismatch, so the
    // effect died with no push and no PR on a ref that never moved.
    const fixtureValue = await fixture(2181);
    const { db, pglite, seeded, headSha } = fixtureValue;
    try {
      await attachRuntime(db, seeded);
      const result = await submit(db, seeded, "publish-after-detour");
      await db.insert(artifacts).values({
        ...(await allocateProjectArtifactSerial(db, seeded.taskId)),
        id: ulid(),
        taskId: seeded.taskId,
        agentId: seeded.coordinator.id,
        type: "commit",
        title: "Detour head",
        refData: { sha: "f".repeat(40), branch: "b2", message: "Detour head" },
        createdAt: new Date(Date.now() + 1_000),
      });
      reportPush(headSha);
      const provider = {
        findPullRequests: vi.fn(() => Promise.resolve([])),
        createPullRequest: vi.fn(() =>
          Promise.resolve({
            id: "provider-91",
            number: 91,
            webUrl: "https://github.com/o/r/pull/91",
            sourceRepositoryId: "7",
            targetRepositoryId: "7",
            headSha,
          }),
        ),
      };
      setProviderReplies(provider);
      const row = await effect(db, seeded.taskId);
      await expect(
        runEffectSweep(db, {
          kinds: ["result_publish"],
          effectIds: [row.id],
          now: await effectRetryClock(db, { effectIds: [row.id] }),
        }),
      ).resolves.toMatchObject({ claimed: 1, completed: 1 });
      expect(
        await loadResultPublicationView(db, {
          taskId: seeded.taskId,
          attemptId: result.attemptId,
        }),
      ).toMatchObject({
        state: "designated",
        designation: { pullRequestNumber: 91, submittedHeadSha: headSha },
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["finite", "goal"] as const)(
    "requests changes and stops publishing a conflicting %s head",
    async (kind) => {
      const { db, pglite, seeded } = await fixture(2213);
      try {
        await attachRuntime(db, seeded);
        const result = await submit(db, seeded, "publish-conflicting-head");
        if (kind === "goal") {
          await updateTaskPolicy(db, seeded.taskId, { kind: "goal" });
        }
        const [project] = await db
          .select({ defaultBranch: projectGitRemotes.defaultBranch })
          .from(projectGitRemotes)
          .where(eq(projectGitRemotes.id, seeded.remote.remoteId));
        const refusal = "branch b1 conflicts with origin/main in 1 path: README; push refused";
        const pushes: Parameters<typeof sendRuntimeCommand>[1][] = [];
        mockRuntime(async (...args) => {
          const id = args[4] ?? "command";
          await args[6]?.(() => undefined);
          if (args[1].type === "GitPush") {
            pushes.push(args[1]);
            await settleGitPush(getDb(), {
              pushId: id,
              outcome: { state: "failed", error: refusal, errorClass: "conflict" },
            });
            return {
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: id,
              accepted: true,
              result: { pushId: id, started: true },
            };
          }
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: id,
            accepted: true,
            result: { clean: true, headSha: null },
          };
        });
        const provider = { findPullRequests: vi.fn(), createPullRequest: vi.fn() };
        setProviderReplies(provider);

        await expect(runPublication(db, seeded.taskId)).resolves.toEqual({ outcome: "settled" });

        expect(pushes).toHaveLength(1);
        expect(pushes[0]).toMatchObject({ mergeCheckBase: must(project, "project").defaultBranch });
        expect(provider.findPullRequests).not.toHaveBeenCalled();
        expect(provider.createPullRequest).not.toHaveBeenCalled();
        const [attempt] = await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, result.attemptId));
        expect(attempt?.state).toBe("changes_requested");
        expect(
          await db
            .select({ decision: resultReviews.decision, ingress: resultReviews.ingress })
            .from(resultReviews)
            .where(eq(resultReviews.attemptId, result.attemptId)),
        ).toEqual([{ decision: "changes_requested", ingress: "effect_callback" }]);
        const reviews = await db
          .select({ feedback: resultReviews.feedback })
          .from(resultReviews)
          .where(eq(resultReviews.attemptId, result.attemptId));
        const feedback = JSON.stringify(reviews);
        if (kind === "goal") {
          expect(feedback).toContain("create_child");
          expect(feedback).toContain("set_task_progress(100)");
          expect(feedback).not.toContain("rebase");
        } else {
          expect(feedback).toContain("git rebase origin/");
        }
        expect(await effect(db, seeded.taskId)).toMatchObject({ state: "dead" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("retries a conflicting publication whose attempt is no longer under assessment", async () => {
    const { db, pglite, seeded } = await fixture(2229);
    try {
      await attachRuntime(db, seeded);
      const result = await submit(db, seeded, "publish-conflict-unassessed");
      mockRuntime(async (...args) => {
        const id = args[4] ?? "command";
        await args[6]?.(() => undefined);
        await db
          .update(taskStates)
          .set({ assessMode: "none" })
          .where(eq(taskStates.taskId, seeded.taskId));
        await settleGitPush(getDb(), {
          pushId: id,
          outcome: { state: "failed", error: "push refused", errorClass: "conflict" },
        });
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: id,
          accepted: true,
          result: { pushId: id, started: true },
        };
      });

      await expect(runPublication(db, seeded.taskId)).resolves.toEqual({
        outcome: "retry_scheduled",
      });

      const [attempt] = await db
        .select({ state: resultAttempts.state })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, result.attemptId));
      expect(attempt?.state).toBe("submitted");
      expect(
        await db.select().from(resultReviews).where(eq(resultReviews.attemptId, result.attemptId)),
      ).toEqual([]);
      expect(await effect(db, seeded.taskId)).toMatchObject({ state: "pending" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("sends no merge check when the project does not nudge on merge conflicts", async () => {
    const { db, pglite, seeded, headSha } = await fixture(2214);
    try {
      await db
        .update(projects)
        .set({ nudgeOnMergeConflict: false })
        .where(eq(projects.id, seeded.projectId));
      await attachRuntime(db, seeded);
      await submit(db, seeded, "publish-without-merge-check");
      reportPush(headSha);
      providerForHead(headSha);

      await runPublication(db, seeded.taskId);

      const push = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.find(([, command]) => command.type === "GitPush")?.[1];
      expect(push).toBeDefined();
      expect(push).not.toHaveProperty("mergeCheckBase");
      expect(await db.select().from(gitPushRequests)).toMatchObject([
        { origin: "publication", mergeCheckBase: null, state: "succeeded" },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses to designate when the push did not preserve the frozen head", async () => {
    // The net that replaces the artifact-sha comparisons the owner gates dropped.
    // If the branch moved off the frozen head between submission and the push —
    // faster than the invalidating signal could land — the push comes back at
    // another sha and nothing is designated. No provider call, no PR on a head
    // nobody reviewed.
    const fixtureValue = await fixture(2179);
    const { db, pglite, seeded } = fixtureValue;
    try {
      await attachRuntime(db, seeded);
      const result = await submit(db, seeded, "publish-moved-head");
      reportPush("e".repeat(40));
      const provider = { findPullRequests: vi.fn(), createPullRequest: vi.fn() };
      setProviderReplies(provider);
      const row = await effect(db, seeded.taskId);
      await expect(
        runEffectSweep(db, {
          kinds: ["result_publish"],
          effectIds: [row.id],
          now: await effectRetryClock(db, { effectIds: [row.id] }),
        }),
      ).resolves.toMatchObject({ claimed: 1, failed: 1 });
      expect(provider.findPullRequests).not.toHaveBeenCalled();
      expect(provider.createPullRequest).not.toHaveBeenCalled();
      expect(
        await loadResultPublicationView(db, {
          taskId: seeded.taskId,
          attemptId: result.attemptId,
        }),
      ).toMatchObject({
        state: "failed",
        failure: "Result publication push did not preserve the frozen head",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("records retryable provider failure without clearing review", async () => {
    const fixtureValue = await fixture(2173);
    const { db, pglite, seeded, headSha } = fixtureValue;
    try {
      await attachRuntime(db, seeded);
      const result = await submit(db, seeded, "publish-failure");
      expect(await db.select().from(forgeCiHeadStates)).toEqual([]);
      const socket = new MockWebSocket();
      registerUiTaskSubscriber(seeded.taskId, asWs(socket), "verbose", {
        membershipId: seeded.membershipId,
        accountId: seeded.accountId,
        userId: seeded.userId,
        projectId: seeded.projectId,
      });
      const [beforeFailure] = await db
        .select({ seq: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, seeded.taskId));
      reportPush(headSha);
      setProviderReplies({
        findPullRequests: vi.fn(() => Promise.reject(new Error("provider unavailable"))),
      });
      const row = await effect(db, seeded.taskId);
      await expect(
        runEffectSweep(db, {
          kinds: ["result_publish"],
          effectIds: [row.id],
          now: await effectRetryClock(db, { effectIds: [row.id] }),
        }),
      ).resolves.toMatchObject({ claimed: 1, failed: 1 });
      const failureVersion = (beforeFailure?.seq ?? 0) + 2;
      const failureFrames = () =>
        resultFrames(socket).filter((frame) => frame.toVersion === failureVersion);
      await vi.waitFor(() => {
        expect(failureFrames()).toHaveLength(1);
      });
      const [failureFrame] = failureFrames();
      // The push commits separately; the failure frame cannot prove its predecessor.
      expect(failureFrame?.fromVersion).toBeNull();
      expect(failureFrame?.toVersion).toBe(failureVersion);
      expect(failureFrame?.lazySlices).toEqual(taskEntityLazySliceEnum);
      expect(failureFrame?.actions).toEqual(["task.actions"]);
      expect(
        await loadResultPublicationView(db, {
          taskId: seeded.taskId,
          attemptId: result.attemptId,
        }),
      ).toMatchObject({
        attemptId: result.attemptId,
        state: "failed",
        retryable: true,
        failure: "Internal server error",
      });
      // A successful push arms exact-head CI even when the PR read fails and no hook arrives.
      expect(await db.select().from(forgeCiHeadStates)).toMatchObject([
        {
          headSha,
          dueAt: expect.any(Date) as Date,
          prWitnesses: [],
          pendingAttempts: [
            { taskId: seeded.taskId, projectId: seeded.projectId, attemptId: result.attemptId },
          ],
        },
      ]);
      const settleCi = async () => {
        const read = vi.spyOn(RuntimeGitProvider.prototype, "readCommitChecks").mockResolvedValue({
          status: "ok",
          items: [
            {
              kind: "run",
              id: "1",
              attempt: 1,
              name: "tests",
              status: "completed",
              conclusion: "success",
            },
          ],
          settlements: [
            { kind: "completed", succeeded: ["tests"], failed: [], failedJobs: [], cleared: [] },
          ],
          failedJobs: [],
        });
        try {
          await db.update(forgeCiHeadStates).set({ dueAt: new Date(0) });
          const jobs = getScheduledForgeJobs(db).jobs;
          const check = must(
            jobs.find(({ name }) => name === "forge-pinned-ci"),
            "scheduled CI job",
          );
          const delivery = must(
            jobs.find(({ name }) => name === "forge-pinned-delivery"),
            "scheduled CI delivery",
          );
          for (const job of [check, delivery]) {
            const found = await job.claim(db, { limit: 1 });
            for (const claim of found) {
              await executeDueWorkItem(job, claim);
            }
          }
          expect(read).toHaveBeenCalled();
        } finally {
          read.mockRestore();
        }
      };
      const outcomeTargets = async () =>
        (
          await db.select().from(integrationInbox).where(eq(integrationInbox.connectionKey, CI_KEY))
        ).map(({ payload }) => forgeCiPayloadSchema.parse(payload).settlement?.attempts);
      const originalTarget = [{ taskId: seeded.taskId, attemptId: result.attemptId }];
      await settleCi();
      expect(await outcomeTargets()).toEqual([originalTarget]);
      // A failure still under backoff posts no chat error.
      expect(await effect(db, seeded.taskId)).toMatchObject({ state: "pending" });
      expect(await chatFailures(db, seeded.taskId)).toEqual([]);
      expect((await loadTaskResultViews(db, seeded.taskId)).currentResult).toMatchObject({
        canMemberAccept: false,
        memberAcceptBlock: "publication_failed",
        canMemberAcceptAndMerge: false,
        memberMergeAwaitsPublication: "failed",
      });
      const [beforeRetry] = await db
        .select({ seq: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, seeded.taskId));
      const previousFrameCount = resultFrames(socket).length;
      await expect(
        retryResultPublication(db, {
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          resultId: result.resultId,
          attemptId: result.attemptId,
        }),
      ).resolves.toMatchObject({
        replayed: false,
        publication: { state: "pending", attemptId: result.attemptId },
      });
      await vi.waitFor(() => {
        expect(resultFrames(socket)).toHaveLength(previousFrameCount + 1);
      });
      const framesAfterRetry = resultFrames(socket);
      const retryFrame = framesAfterRetry.at(-1);
      expect(retryFrame?.fromVersion).toBeNull();
      expect(retryFrame?.toVersion).toBe((failureFrame?.toVersion ?? 0) + 1);
      expect(retryFrame?.lazySlices).toEqual(taskEntityLazySliceEnum);
      expect(retryFrame?.actions).toEqual(["task.actions"]);
      const [afterRetry] = await db
        .select({ seq: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, seeded.taskId));
      expect(afterRetry?.seq).toBe((beforeRetry?.seq ?? 0) + 1);
      await expect(
        retryResultPublication(db, {
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          resultId: result.resultId,
          attemptId: result.attemptId,
        }),
      ).resolves.toMatchObject({ replayed: true, publication: { state: "pending" } });
      await flushBackgroundWork();
      expect(resultFrames(socket)).toEqual(framesAfterRetry);

      // Second pass over the same frozen head: it pushes again, and recording
      // that push finds its own artifact already there. No duplicate row, and
      // the card cursor moves only for the designation.
      setProviderReplies({
        findPullRequests: vi.fn(() => Promise.resolve([])),
        createPullRequest: vi.fn(() =>
          Promise.resolve({
            id: "provider-73",
            number: 73,
            webUrl: "https://github.com/o/r/pull/73",
            sourceRepositoryId: "7",
            targetRepositoryId: "7",
            headSha,
          }),
        ),
      });
      const [beforeSecondPass] = await db
        .select({ seq: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, seeded.taskId));
      const retriedEffect = await effect(db, seeded.taskId);
      await expect(
        runEffectSweep(db, {
          kinds: ["result_publish"],
          effectIds: [retriedEffect.id],
          now: await effectRetryClock(db, { effectIds: [retriedEffect.id] }),
        }),
      ).resolves.toMatchObject({ claimed: 1, completed: 1 });
      expect(
        await db
          .select()
          .from(artifacts)
          .where(and(eq(artifacts.taskId, seeded.taskId), eq(artifacts.type, "branch-pushed"))),
      ).toHaveLength(1);
      const [afterSecondPass] = await db
        .select({ seq: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, seeded.taskId));
      expect(afterSecondPass?.seq).toBe((beforeSecondPass?.seq ?? 0) + 1);
      await vi.waitFor(() => {
        expect(resultFrames(socket).some((frame) => frame.toVersion === afterSecondPass?.seq)).toBe(
          true,
        );
      });
      const designatedFrame = resultFrames(socket).find(
        (frame) => frame.toVersion === afterSecondPass?.seq,
      );
      expect(designatedFrame).toBeDefined();
      expect(designatedFrame?.lazySlices).toContain("results");
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(
            and(eq(taskEffects.taskId, seeded.taskId), eq(taskEffects.target, result.attemptId)),
          ),
      ).toHaveLength(1);
      expect((await resolveTaskState(db, seeded.taskId))?.deliverableReviewOwner).toEqual({
        kind: "result_attempt",
        id: result.attemptId,
      });
      expect(
        await db
          .select()
          .from(taskResults)
          .where(and(eq(taskResults.taskId, seeded.taskId), eq(taskResults.state, "open"))),
      ).toHaveLength(1);
      expect(await db.select().from(forgeCiHeadStates)).toMatchObject([
        {
          headSha,
          prWitnesses: [{ prNumber: 73 }],
          pendingAttempts: [],
        },
      ]);
      await settleCi();
      expect(await outcomeTargets()).toEqual([originalTarget]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("terminates publication after a classified redaction-cap rejection", async () => {
    const { db, pglite, seeded, headSha } = await fixture(2378);
    try {
      await attachRuntime(db, seeded);
      await submit(db, seeded, "redaction-cap-publication");
      const provider = providerForHead(headSha);
      vi.mocked(sendRuntimeCommand).mockClear();
      mockRuntime(async (...args) => {
        await args[6]?.(() => undefined);
        throw new CommandAckRejectedError(
          args[4] ?? "test",
          "provider detail",
          "redaction_capacity_exceeded",
        );
      });
      await expect(runPublication(db, seeded.taskId)).resolves.toEqual({ outcome: "settled" });
      const [row] = await db.select().from(gitPushRequests);
      expect(row).toMatchObject({
        origin: "publication",
        state: "failed",
        errorClass: "redaction_capacity_exceeded",
        error: "runtime redaction registry is full",
      });
      expect(await effect(db, seeded.taskId)).toMatchObject({
        state: "dead",
        lastError: "runtime redaction registry is full",
        resultPublishPushSequence: 0,
      });
      await runPublication(db, seeded.taskId);
      expect(await db.select().from(gitPushRequests)).toHaveLength(1);
      expect(sendRuntimeCommand).toHaveBeenCalledOnce();
      expect(provider.createPullRequest).not.toHaveBeenCalled();
      const failed = await db
        .select()
        .from(events)
        .where(
          and(eq(events.taskId, seeded.taskId), eq(events.eventType, "ResultPublicationFailed")),
        );
      expect(failed).toHaveLength(1);
      expect(failed[0]?.payload).toMatchObject({ reason: "runtime redaction registry is full" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("waits for authenticated landing evidence after a counted push passes its deadline", async () => {
    const { db, pglite, seeded, headSha } = await fixture(2379);
    try {
      await attachRuntime(db, seeded);
      await submit(db, seeded, "deadline-publication");
      const provider = providerForHead(headSha);
      vi.mocked(sendRuntimeCommand).mockClear();
      mockRuntime(async (...args) => {
        await args[6]?.(() => undefined);
        const id = args[4] ?? "test";
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: id,
          accepted: true,
          result: { pushId: id, started: true },
        };
      });
      await runPublication(db, seeded.taskId);
      const first = must((await db.select().from(gitPushRequests))[0], "publication push");
      expect(first.state).toBe("running");
      await db
        .update(gitPushRequests)
        .set({ deadlineAt: new Date(Date.now() - 1_000) })
        .where(eq(gitPushRequests.id, first.id));
      await drainGitPushDeadlines(db);
      await runPublication(db, seeded.taskId);
      expect(await effect(db, seeded.taskId)).toMatchObject({
        state: "pending",
        resultPublishPushSequence: 0,
      });
      expect(await db.select().from(gitPushRequests)).toMatchObject([
        { id: first.id, state: "failed", headSha: null, sendAttempts: 1 },
      ]);
      expect(provider.createPullRequest).not.toHaveBeenCalled();
      expect(await reportSuccessfulPush(db, first.id, headSha)).toMatchObject({ settled: true });
      await runPublication(db, seeded.taskId);
      expect(await db.select().from(gitPushRequests)).toHaveLength(1);
      expect(
        vi.mocked(sendRuntimeCommand).mock.calls.filter(([, cmd]) => cmd.type === "GitPush"),
      ).toHaveLength(1);
      expect(provider.createPullRequest).toHaveBeenCalledOnce();
      expect(await effect(db, seeded.taskId)).toMatchObject({ state: "succeeded" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["dead effect", "pending displaced attempt"] as const)(
    "does not replace a user-auth-rejected publication with a %s",
    async (condition) => {
      const { db, pglite, seeded } = await fixture(2380);
      try {
        await attachRuntime(db, seeded);
        const result = await submit(db, seeded, `displaced-publication-${condition}`);
        const credential = await fixtureLinkedCredential(db, seeded);
        mockPushIssuance(seeded, () => Promise.resolve(credential));
        mockRuntime(async (...args) => {
          await args[6]?.(() => undefined);
          const id = args[4] ?? "test";
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: id,
            accepted: true,
            result: { pushId: id, started: true },
          };
        });
        await runPublication(db, seeded.taskId);
        const [running] = await db.select().from(gitPushRequests);
        expect(running).toMatchObject({ state: "running", credentialPrincipal: "user:link" });
        if (!running) throw new Error("Missing publication push");
        await db
          .update(resultAttempts)
          .set({ state: "invalidated" })
          .where(eq(resultAttempts.id, result.attemptId));
        if (condition === "dead effect") {
          await runPublication(db, seeded.taskId);
          expect(await effect(db, seeded.taskId)).toMatchObject({ state: "dead" });
          // A stale attempt's kill posts no chat error.
          expect(await chatFailures(db, seeded.taskId)).toEqual([]);
        } else {
          expect(await effect(db, seeded.taskId)).toMatchObject({ state: "pending" });
        }
        await reportPushOutcome(db, running.id, {
          state: "failed",
          error: "unauthorized",
          errorClass: "auth_rejected",
        });
        expect(await db.select().from(gitPushRequests)).toMatchObject([
          { id: running.id, state: "failed" },
        ]);
        await pushCoordinator(db, seeded.taskId);
        const rows = await db.select().from(gitPushRequests);
        expect(rows).toHaveLength(2);
        expect(rows.every((row) => row.credentialReissueOf === null)).toBe(true);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["linked writer rejected", "refused before it was sent"] as const)(
    "publishes a linked creator's failed Result with the project credential on Retry (%s)",
    async (failure) => {
      const { db, pglite, seeded, headSha } = await fixture(2377);
      try {
        await attachRuntime(db, seeded);
        const result = await submit(db, seeded, "failed-linked-publication");
        const linked = await fixtureLinkedCredential(db, seeded);
        const sentLinked = failure === "linked writer rejected";
        const issuance = mockPushIssuance(seeded, () =>
          sentLinked ? Promise.resolve(linked) : Promise.reject(new GithubAppTokenRefusedError()),
        );
        const provider = providerForHead(headSha);
        mockRuntime(async (...args) => {
          if (args[1].type !== "GitPush") throw new Error(`Unexpected ${args[1].type}`);
          const id = must(args[4], "push id");
          await runSendBoundary(args);
          await reportPushOutcome(db, id, {
            state: "failed",
            error: "forge rejected token",
            errorClass: "auth_rejected",
          });
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: id,
            accepted: true,
            result: { pushId: id, started: true },
          };
        });
        await runPublication(db, seeded.taskId);
        const [old] = await db.select().from(gitPushRequests);
        expect(old).toMatchObject({
          origin: "publication",
          state: "failed",
          errorClass: "credential_rejected",
          sendAttempts: sentLinked ? 1 : 0,
          ...(sentLinked
            ? { credentialPrincipal: "user:link", command: { gitToken: linked.envelope } }
            : { credentialIdentity: null, command: null }),
        });
        issuance.mockRestore();
        const project = (await prepareCredential(db, seeded.remote, "push")).credential;
        const push = cachedPush(headSha);
        await runPublication(db, seeded.taskId);
        expect(await db.select().from(gitPushRequests)).toEqual([old]);
        expect(provider.createPullRequest).not.toHaveBeenCalled();
        const retry = {
          taskId: seeded.taskId,
          projectId: seeded.projectId,
          resultId: result.resultId,
          attemptId: result.attemptId,
          actorUserId: seeded.userId,
        };
        expect(await retryResultPublication(db, retry)).toMatchObject({
          status: "queued",
          replayed: false,
        });
        expect(await retryResultPublication(db, retry)).toMatchObject({
          status: "queued",
          replayed: true,
        });
        await runPublication(db, seeded.taskId);
        const rows = await db.select().from(gitPushRequests);
        expect(rows).toHaveLength(2);
        expect(rows.find(({ id }) => id !== old?.id)).toMatchObject({
          state: "succeeded",
          sendAttempts: 1,
          credentialPrincipal: "pat",
          credentialUserFence: null,
          credentialReissueOf: null,
          command: { gitToken: project.envelope },
          headSha,
        });
        expect(push.executions()).toBe(1);
        expect(provider.createPullRequest).toHaveBeenCalledOnce();
        expect(
          await loadResultPublicationView(db, {
            taskId: seeded.taskId,
            attemptId: result.attemptId,
          }),
        ).toMatchObject({ state: "designated", designation: { submittedHeadSha: headSha } });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([
    { refusal: "permission_denied", repair: "browser retry" },
    { refusal: "credential_rejected", repair: "browser retry" },
    { refusal: "credential_rejected", repair: "rotate after authorization" },
    { refusal: "credential_rejected", repair: "machine retry" },
    { refusal: "credential_rejected", repair: "browser retry during a start" },
    { refusal: "credential_rejected", repair: "browser retry before a start" },
  ] as const)(
    "reports $refusal on the exact publication and fences credential repair ($repair)",
    async ({ refusal, repair }) => {
      const { db, pglite, seeded, headSha } = await fixture(2381);
      try {
        await attachRuntime(db, seeded);
        const result = await submit(db, seeded, `access-refusal-${refusal}`);
        const provider = providerForHead(headSha);
        let refusing = true;
        mockRuntime(async (...args) => {
          await args[6]?.(() => undefined);
          const id = args[4] ?? "command";
          if (args[1].type === "GitPush") {
            await reportPushOutcome(
              db,
              id,
              !refusing
                ? { state: "succeeded", headSha }
                : refusal === "permission_denied"
                  ? {
                      state: "failed",
                      error:
                        "git command failed: the personal access token cannot update .github/workflows: grant workflow scope for a classic PAT or Workflows write for a fine-grained PAT, reconnect it, then retry the push.",
                      errorClass: "permission_denied",
                    }
                  : { state: "failed", error: "forge rejected token", errorClass: "auth_rejected" },
            );
            return {
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: id,
              accepted: true,
              result: { pushId: id, started: true },
            };
          }
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: id,
            accepted: true,
            result: { clean: true, headSha: null },
          };
        });
        // A member watches the task while publication is refused.
        const socket = new MockWebSocket();
        registerUiTaskSubscriber(seeded.taskId, asWs(socket), "verbose", {
          membershipId: seeded.membershipId,
          accountId: seeded.accountId,
          userId: seeded.userId,
          projectId: seeded.projectId,
        });
        await runPublication(db, seeded.taskId);
        const copy =
          refusal === "permission_denied"
            ? PUBLICATION_WORKFLOW_PERMISSION_REFUSED
            : PUBLICATION_CREDENTIAL_REJECTED;
        const publicReason =
          refusal === "permission_denied"
            ? `${publicFailureReason("permission_denied")}. Details: git command failed: the personal access token cannot update .github/workflows: grant workflow scope for a classic PAT or Workflows write for a fine-grained PAT, reconnect it, then retry the push.`
            : `${publicFailureReason("access_missing")}. Details: forge rejected token`;
        const refused = await db
          .select()
          .from(gitPushRequests)
          .where(eq(gitPushRequests.taskId, seeded.taskId));
        expect(refused.every((row) => row.state === "failed")).toBe(true);
        expect(refused.map((row) => row.errorClass)).toContain(refusal);
        expect(await effect(db, seeded.taskId)).toMatchObject({
          state: "dead",
          lastError: copy,
          failureNotice: { reason: publicReason },
          resultPublishPushSequence: 1,
        });
        expect(provider.createPullRequest).not.toHaveBeenCalled();
        // Per-attempt: no shared external cause that could block other publications.
        expect(await db.select().from(externalFailureCauses)).toEqual([]);
        const lifecycle = await db
          .select({ payload: events.payload })
          .from(events)
          .where(
            and(eq(events.taskId, seeded.taskId), eq(events.eventType, "ResultPublicationFailed")),
          );
        expect(lifecycle.map((row) => row.payload)).toEqual([
          expect.objectContaining({ reason: publicReason }),
        ]);
        expect(await chatFailures(db, seeded.taskId)).toEqual([
          { type: "SystemPublicationFailed", reason: publicReason },
        ]);
        // The live Results frame reaches the member together with the chat error.
        const [card] = await db
          .select({ seq: tasks.cardChangeSeq })
          .from(tasks)
          .where(eq(tasks.id, seeded.taskId));
        await vi.waitFor(() => {
          expect(resultFrames(socket).map((frame) => frame.toVersion)).toContain(card?.seq);
        });
        expect(
          await loadResultPublicationView(db, {
            taskId: seeded.taskId,
            attemptId: result.attemptId,
          }),
        ).toMatchObject({ state: "failed", retryable: true, failure: publicReason });

        // The member fixes the credential and reconnects it, then retries.
        const reconnected = await seedProjectGitToken(db, {
          accountId: seeded.accountId,
          projectId: seeded.projectId,
          plaintext: "reconnected-test-pat",
        });
        const repaired = await requireRemoteSelection(db, seeded.remote, "automation");
        const repairedSlot = must(repaired.anchor.slot, "reconnected PAT generation");
        refusing = false;
        await runPublication(db, seeded.taskId);
        expect(await db.select().from(gitPushRequests)).toEqual(refused);
        const process =
          repair === "browser retry during a start" || repair === "browser retry before a start"
            ? await coordinatorProcess(db, seeded)
            : null;
        if (process) {
          await process.confirmStart(123);
          await process.sleep();
          if (repair === "browser retry during a start") await process.armStart();
        }
        const retry = {
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          resultId: result.resultId,
          attemptId: result.attemptId,
          ...(repair === "machine retry" ? {} : { actorUserId: seeded.userId }),
        };
        expect(await retryResultPublication(db, retry)).toMatchObject({
          status: "queued",
          replayed: false,
        });
        expect(await retryResultPublication(db, retry)).toMatchObject({
          status: "queued",
          replayed: true,
        });
        const reservations = (await db.select().from(gitPushRequests)).filter(
          ({ id }) => !refused.some((prior) => prior.id === id),
        );
        if (repair === "machine retry") expect(reservations).toEqual([]);
        else
          expect(reservations).toMatchObject([
            {
              origin: "publication",
              actorUserId: seeded.userId,
              command: null,
              sendAttempts: 0,
              credentialFence: { generation: { slot: repairedSlot } },
            },
          ]);
        if (repair === "rotate after authorization")
          await seedProjectGitToken(db, {
            accountId: seeded.accountId,
            projectId: seeded.projectId,
            plaintext: "another-rotation-after-authorization",
          });
        if (process) {
          if (repair === "browser retry before a start") await process.armStart();
          expect(await runPublication(db, seeded.taskId)).toEqual({ outcome: "wait_deferred" });
          const [reserved] = await db
            .select()
            .from(gitPushRequests)
            .where(eq(gitPushRequests.id, reservations[0]?.id ?? ""));
          if (repair === "browser retry during a start") {
            // The authorized reservation already names the starting process.
            expect(reserved).toEqual(reservations[0]);
            expect(await effect(db, seeded.taskId)).toMatchObject({ resultPublishPushSequence: 1 });
            await process.confirmStart(456);
          } else {
            expect(reserved).toMatchObject({ state: "failed", sendAttempts: 0, command: null });
            expect(await effect(db, seeded.taskId)).toMatchObject({ resultPublishPushSequence: 2 });
            await process.confirmStart(456);
            // The authorization ended with its reservation, so the member confirms again.
            await runPublication(db, seeded.taskId);
            expect(provider.createPullRequest).not.toHaveBeenCalled();
            expect(await loadResultPublicationView(db, retry)).toMatchObject({
              state: "failed",
              retryable: true,
            });
            expect(await effect(db, seeded.taskId)).toMatchObject({
              state: "dead",
              lastError: PUBLICATION_CREDENTIAL_REJECTED,
            });
            expect(await retryResultPublication(db, retry)).toMatchObject({
              status: "queued",
              replayed: false,
            });
            await runPublication(db, seeded.taskId);
            const pushes = await db.select().from(gitPushRequests);
            expect(pushes.filter(({ sendAttempts }) => sendAttempts > 0)).toMatchObject([
              { id: refused[0]?.id, state: "failed" },
              { state: "succeeded", headSha, command: { gitToken: reconnected.envelope } },
            ]);
            expect(provider.createPullRequest).toHaveBeenCalledOnce();
            expect(await loadResultPublicationView(db, retry)).toMatchObject({
              state: "designated",
            });
            return;
          }
        }
        await runPublication(db, seeded.taskId);
        const rows = await db
          .select()
          .from(gitPushRequests)
          .where(eq(gitPushRequests.taskId, seeded.taskId));
        if (repair !== "browser retry" && repair !== "browser retry during a start") {
          expect(rows.filter(({ sendAttempts }) => sendAttempts > 0).map(({ id }) => id)).toEqual(
            refused.map(({ id }) => id),
          );
          expect(provider.createPullRequest).not.toHaveBeenCalled();
          expect(await loadResultPublicationView(db, retry)).toMatchObject({
            state: "failed",
            designation: null,
          });
          return;
        }
        expect(rows).toHaveLength(2);
        const succeeded = rows.find((row) => row.state === "succeeded");
        expect(succeeded).toMatchObject({
          id: reservations[0]?.id,
          headSha,
          command: { gitToken: reconnected.envelope },
        });
        expect(refused.map((row) => row.id)).not.toContain(succeeded?.id);
        expect(provider.createPullRequest).toHaveBeenCalledOnce();
        expect(
          await loadResultPublicationView(db, {
            taskId: seeded.taskId,
            attemptId: result.attemptId,
          }),
        ).toMatchObject({ state: "designated" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("names GitHub App installation approval in the workflow-permission fix", () => {
    for (const direction of [
      "workflow scope",
      "Workflows write",
      "approve the updated installation permissions",
      "reconnect the credential",
      "Retry publication",
    ])
      expect(PUBLICATION_WORKFLOW_PERMISSION_REFUSED).toContain(direction);
  });

  it.each(["exact marker", "another writer"] as const)(
    "recovers an ambiguous CREATE only from an exact marker (%s)",
    async (proof) => {
      const { db, pglite, seeded, headSha } = await fixture(2174);
      try {
        await attachRuntime(db, seeded);
        const result = await submit(db, seeded, "ambiguous-create");
        const push = cachedPush(headSha);
        const provider = providerForHead(headSha);
        let createBody = "";
        provider.createPullRequest.mockImplementationOnce(({ body }) => {
          createBody = body ?? "";
          return Promise.reject(
            new CommandAckLostError({
              runtimeId: "test-runtime",
              commandId: "create",
              commandType: "ProviderOp",
              dispatchedAt: new Date(),
              message: "CREATE acknowledgement lost",
            }),
          );
        });
        await runPublication(db, seeded.taskId);
        const [possible] = await createJournal(db, seeded.taskId);
        expect(possible?.ownerKey).toBe(
          pinnedKey("possible", must(possible, "possible journal").id),
        );
        expect(possible?.prEvidence?.request).toBeUndefined();
        expect(await db.select().from(resultAttemptPublications)).toEqual([]);
        expect((await resolveTaskState(db, seeded.taskId))?.deliverableReviewOwner).toEqual({
          kind: "result_attempt",
          id: result.attemptId,
        });
        const status: PullRequestStatus = {
          id: "5200",
          number: 52,
          state: "open",
          webUrl: "https://github.com/o/r/pull/52",
          targetBranch: "main",
          headBranch: "b1",
          sourceRepositoryId: "7",
          targetRepositoryId: "7",
          headSha,
          mergeable: null,
          mergeCommitSha: null,
          mergedAt: null,
        };
        const recovery = recoveredRequest(
          status,
          proof === "exact marker" ? createBody : "Unowned description",
        );
        setProviderReplies({ ...provider, ...recovery });
        await runPublication(db, seeded.taskId);
        expect(recovery.recoverBranch).toHaveBeenCalledExactlyOnceWith("b1");
        expect(recovery.readForgeItem).toHaveBeenCalledOnce();
        expect(provider.findPullRequests).toHaveBeenCalledOnce();
        expect(provider.createPullRequest).toHaveBeenCalledOnce();
        expect(push.executions()).toBe(1);
        if (proof === "exact marker") {
          expect(recovery.getPullRequestStatus).toHaveBeenCalledExactlyOnceWith({ number: 52 });
          expect(await db.select().from(resultAttemptPublications)).toMatchObject([
            {
              attemptId: result.attemptId,
              submittedHeadSha: headSha,
              providerPullRequestNumber: 52,
            },
          ]);
        } else {
          expect(recovery.getPullRequestStatus).not.toHaveBeenCalled();
          expect(await db.select().from(resultAttemptPublications)).toEqual([]);
          expect(await createJournal(db, seeded.taskId)).toEqual([possible]);
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([
    "invalidated attempt",
    "rejected Result",
    "accepted Result",
    "replaced Result",
    "superseded attempt",
  ] as const)("kills publication for an %s before runtime or provider I/O", async (condition) => {
    const stale = await fixture(2180);
    try {
      await attachRuntime(stale.db, stale.seeded);
      const staleResult = await submit(stale.db, stale.seeded, `stale-${condition}`);
      // The submission's branch probe is not publication I/O.
      vi.mocked(sendRuntimeCommand).mockClear();
      if (condition === "invalidated attempt") {
        await stale.db
          .update(resultAttempts)
          .set({ state: "invalidated" })
          .where(eq(resultAttempts.id, staleResult.attemptId));
      } else if (condition === "rejected Result" || condition === "accepted Result") {
        await stale.db
          .update(resultAttempts)
          .set({ state: condition === "rejected Result" ? "changes_requested" : "accepted" })
          .where(eq(resultAttempts.id, staleResult.attemptId));
      } else if (condition === "replaced Result") {
        await stale.db
          .update(taskResults)
          .set({ state: "cancelled" })
          .where(eq(taskResults.id, staleResult.resultId));
      } else {
        const [current] = await stale.db
          .select()
          .from(resultAttempts)
          .where(eq(resultAttempts.id, staleResult.attemptId));
        if (!current) throw new Error("submitted attempt missing");
        const replacementId = ulid();
        await stale.db.insert(resultAttempts).values({
          ...current,
          id: replacementId,
          attemptNumber: current.attemptNumber + 1,
          commandId: "replacement-attempt",
        });
        await stale.db
          .update(taskResults)
          .set({ currentAttemptId: replacementId })
          .where(eq(taskResults.id, staleResult.resultId));
      }
      // No artifact condition in this list any more. The commit feed does not
      // decide staleness: a newer commit on the frozen branch is caught by
      // invalidation (the first case above) and by the push refusing a head it
      // did not preserve, and a commit on another branch moved nothing at all
      // (see the detour case below).
      const staleEffect = await effect(stale.db, stale.seeded.taskId);
      const [leased] = await claimEffects(stale.db, {
        kinds: ["result_publish"],
        effectIds: [staleEffect.id],
        limit: 1,
      });
      if (!leased) throw new Error("stale effect claim missing");
      await expect(
        withProviderEffectDispatch(stale.db, leased, () =>
          handleResultPublishEffect(stale.db, leased),
        ),
      ).resolves.toEqual({
        outcome: "settled",
      });
      expect(await effect(stale.db, stale.seeded.taskId)).toMatchObject({
        state: "dead",
        lastError: "Result publication owner is stale",
        failureNotice: { reason: "Result publication owner is stale" },
      });
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      expect(providerSends).not.toHaveBeenCalled();
      expect(await chatFailures(stale.db, stale.seeded.taskId)).toEqual([]);
      expect(
        await stale.db
          .select()
          .from(events)
          .where(
            and(
              eq(events.taskId, stale.seeded.taskId),
              eq(events.eventType, "ResultPublicationFailed"),
            ),
          ),
      ).toHaveLength(0);
      expect(
        await stale.db
          .select()
          .from(resultAttemptPublications)
          .where(eq(resultAttemptPublications.attemptId, staleResult.attemptId)),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(stale.pglite);
    }
  });

  it.each(["create", "adopt"] as const)(
    "preserves the stale owner refusal when ownership is revoked during PR lookup (%s)",
    async (mode) => {
      const { db, pglite, seeded, headSha } = await fixture(2181);
      try {
        await attachRuntime(db, seeded);
        const result = await submit(db, seeded, "stale-during-lookup");
        reportPush(headSha);
        const provider = providerForHead(headSha);
        provider.findPullRequests.mockImplementationOnce(async () => {
          await db
            .update(resultAttempts)
            .set({ state: "invalidated" })
            .where(eq(resultAttempts.id, result.attemptId));
          return mode === "create"
            ? []
            : [
                {
                  id: "existing-pr",
                  number: 95,
                  state: "open",
                  webUrl: "https://github.com/o/r/pull/95",
                  sourceRepositoryId: "7",
                  targetRepositoryId: "7",
                  headSha,
                  headBranch: "b1",
                  targetBranch: "main",
                  mergeable: true,
                  mergedAt: null,
                  mergeCommitSha: null,
                },
              ];
        });

        await expect(runPublication(db, seeded.taskId)).resolves.toEqual({ outcome: "settled" });

        const settled = await effect(db, seeded.taskId);
        expect(settled).toMatchObject({
          state: "dead",
          resultPublishStage: "pr_lookup",
          lastError: "Result publication owner is stale",
          failureNotice: { reason: "Result publication owner is stale" },
        });
        expect(provider.findPullRequests).toHaveBeenCalledOnce();
        expect(provider.createPullRequest).not.toHaveBeenCalled();
        expect(
          await db
            .select()
            .from(forgeSelfOperations)
            .where(
              and(
                eq(forgeSelfOperations.taskId, seeded.taskId),
                inArray(forgeSelfOperations.kind, ["pr_open", "pr_adopt"]),
              ),
            ),
        ).toEqual([]);
        expect(
          await db
            .select()
            .from(resultAttemptPublications)
            .where(eq(resultAttemptPublications.attemptId, result.attemptId)),
        ).toEqual([]);
        expect(
          await db
            .select()
            .from(artifacts)
            .where(and(eq(artifacts.taskId, seeded.taskId), eq(artifacts.type, "pr"))),
        ).toEqual([]);
        expect(
          await db
            .select()
            .from(events)
            .where(
              and(
                eq(events.taskId, seeded.taskId),
                eq(events.eventType, "ResultPublicationFailed"),
              ),
            ),
        ).toEqual([]);
        expect(await chatFailures(db, seeded.taskId)).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  /**
   * The fast-forward state: W's `commit` artifact belongs to the worker and the
   * coordinator has only its journaled `CommitDetected(W)` fact on `branch`.
   */
  async function fastForwardOntoWorkerHead(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    seeded: Awaited<ReturnType<typeof scaffoldTask>>,
    workerHead: string,
    branch: string,
  ) {
    if (!seeded.worker) throw new Error("expected worker");
    await db.delete(artifacts).where(eq(artifacts.taskId, seeded.taskId));
    await db.insert(artifacts).values({
      ...(await allocateProjectArtifactSerial(db, seeded.taskId)),
      id: ulid(),
      taskId: seeded.taskId,
      agentId: seeded.worker.id,
      type: "commit",
      title: "Worker head",
      refData: { sha: workerHead, branch: "b2", message: "Worker head" },
      createdAt: new Date(Date.now() - 60_000),
    });
    await db.insert(events).values({
      id: ulid(),
      taskId: seeded.taskId,
      agentId: seeded.coordinator.id,
      eventType: "CommitDetected",
      source: "runtime",
      payload: {
        type: "CommitDetected",
        agentId: seeded.coordinator.id,
        executionGeneration: 0,
        runtimeId: "runtime-ff",
        spawnIncarnationId: null,
        sha: workerHead,
        branch,
        message: "Worker head",
        changedFileCount: 1,
      },
    });
  }

  it("publishes a coordinator fast-forwarded onto a worker head with no commit artifact of its own", async () => {
    const { db, pglite, seeded, headSha } = await fixture(2190, "off", true);
    try {
      await fastForwardOntoWorkerHead(db, seeded, headSha, "b1");
      await attachRuntime(db, seeded);
      mockRuntime(async (...args) => {
        if (args[1].type === "GitPush") return acceptPushAt(args, headSha);
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: "probe",
          accepted: true,
          result:
            args[1].type === "WorktreeStatus"
              ? {
                  gitBacked: true,
                  head: headSha,
                  branch: "b1",
                  dirty: false,
                  assignedBranch: "b1",
                  assignedBranchHead: headSha,
                }
              : { branch: "b1", headSha },
        } as never;
      });
      const result = await submit(db, seeded, "publish-fast-forward");
      expect(result.items[0]).toMatchObject({
        type: "repository_snapshot",
        displayMetadata: { branch: "b1", headSha },
      });
      expect(
        await db
          .select({ id: artifacts.id })
          .from(artifacts)
          .where(
            and(eq(artifacts.taskId, seeded.taskId), eq(artifacts.agentId, seeded.coordinator.id)),
          ),
      ).toHaveLength(0);

      const provider = {
        findPullRequests: vi.fn(() => Promise.resolve([])),
        createPullRequest: vi.fn(() =>
          Promise.resolve({
            id: "provider-95",
            number: 95,
            webUrl: "https://github.com/o/r/pull/95",
            sourceRepositoryId: "7",
            targetRepositoryId: "7",
            headSha,
          }),
        ),
      };
      setProviderReplies(provider);
      const row = await effect(db, seeded.taskId);
      await expect(
        runEffectSweep(db, {
          kinds: ["result_publish"],
          effectIds: [row.id],
          now: await effectRetryClock(db, { effectIds: [row.id] }),
        }),
      ).resolves.toMatchObject({ claimed: 1, completed: 1 });
      expect(
        await loadResultPublicationView(db, {
          taskId: seeded.taskId,
          attemptId: result.attemptId,
        }),
      ).toMatchObject({
        state: "designated",
        designation: { pullRequestNumber: 95, submittedHeadSha: headSha },
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a coordinator whose only commit fact is on a detour branch", async () => {
    // `submitResult` checks worker integration before the freeze, so the
    // detour fact leaves W unintegrated and that is the refusal it gives.
    const { db, pglite, seeded, headSha } = await fixture(2191, "off", true);
    try {
      await fastForwardOntoWorkerHead(db, seeded, headSha, "detour");
      await expect(submit(db, seeded, "publish-detour-only")).rejects.toThrow(
        /integrate worker work before submitting the Result/,
      );
      expect(
        await db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, seeded.taskId),
              eq(taskEffects.effectKind, "result_publish"),
            ),
          ),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("arms publication for a coordinator whose every commit artifact was withdrawn", async () => {
    // A rebase that dropped every recorded commit: the freeze takes the head
    // from the branch journal, and the publication gate admits the same
    // submission.
    const { db, pglite, seeded } = await fixture(2192, "off", true);
    const journaledHead = "c".repeat(40);
    try {
      await db
        .update(artifacts)
        .set({
          refData: sql`jsonb_set(${artifacts.refData}, '{rewriteRetired}', 'true'::jsonb, true)`,
        })
        .where(eq(artifacts.taskId, seeded.taskId));
      await db.insert(events).values({
        id: ulid(),
        taskId: seeded.taskId,
        agentId: seeded.coordinator.id,
        eventType: "WorktreeChanged",
        source: "runtime",
        payload: {
          type: "WorktreeChanged",
          uncommittedOnly: true,
          agentId: seeded.coordinator.id,
          executionGeneration: 0,
          runtimeId: "runtime-withdrawn",
          spawnIncarnationId: null,
          dirty: false,
          changedFileCount: 0,
          assignedBranch: "b1",
          assignedBranchHead: journaledHead,
        },
      });
      const result = await submit(db, seeded, "publish-all-withdrawn");
      expect(result.items[0]).toMatchObject({
        displayMetadata: { branch: "b1", headSha: journaledHead },
      });
      expect(await effect(db, seeded.taskId)).toMatchObject({
        state: "pending",
        target: result.attemptId,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
