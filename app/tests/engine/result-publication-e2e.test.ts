import { pinConvertedTask } from "../helpers/converted-task";
import { publicFailureReason } from "@/server/engine/chat-failure-copy";
import { IDLE_AGENT_PROCESS_TTL_MS } from "@/server/engine/idle-agent-rest";
import * as prOperationLedger from "@/server/engine/results/pr-operation-ledger";
import * as effectAdmission from "@/server/external-failure/effects";
import { useFakeContentionClock, LOCK_TIMEOUT_POLICY_ATTEMPTS } from "../helpers/contention-clock";
import * as publicationFence from "@/server/engine/results/publication-fence";
import * as goalPublicationOwner from "@/server/task-state/effects/goal-publication-owner";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { ProviderDispatchLeaseExpired } from "@/server/db/provider-dispatch-contract";
import {
  FORGE_PUBLICATION_SETTLE_MS,
  readForgePublicationProbe,
  settleForgePublicationProbe,
} from "@/server/e2e/forge-fixture";
import {
  recordExternalFailure,
  externalFailureReport,
  prepareExternalEffectAdmission,
  clearExternalFailureCauses,
} from "@/server/external-failure";
import { GitProviderError } from "@/server/git/errors";
import { forgeCiHeadStates, forgeSelfOperations, integrationInbox } from "@/server/db/schema";
import { createForgeCiHeadJob } from "@/server/integrations/forge/ci-settle";
import { forgeCiPayloadSchema } from "@/server/integrations/forge/contracts";
import { flushBackgroundWork } from "@/server/engine/background";
import { deriveCiState, isCiRefDataKey } from "@/lib/ci-status";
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
  artifacts,
  credentialAccounts,
  events,
  externalFailureBlockedWork,
  externalFailureCauses,
  gitPushRequests,
  integrationOutbox,
  pendingAgentInputs,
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
  sweepGitPushDeadlines,
} from "@/server/engine/git-push-requests";
import { resolvedCredentialIdentity } from "@/server/git/credential-identity";
import { mcpSetTaskProgress } from "@/server/engine/goal-tools";
import { sweepIdleAgentProcesses } from "@/server/engine/idle-agent-park";
import { pushCoordinator } from "@/server/engine/push";
import {
  resolveStoredAgentExecutionTarget,
  verifySpawnExecutionGeneration,
} from "@/server/engine/agent-execution-repo";
import { projectRepoSelection } from "@/server/engine/repo";
import { invalidateChangedFrozenResultInputs } from "@/server/engine/results/invalidation";
import {
  handleResultPublishEffect,
  PUBLICATION_ACCESS_BLOCKED,
  loadResultPublicationView,
  PUBLICATION_CREDENTIAL_REJECTED,
  PUBLICATION_WORKFLOW_PERMISSION_REFUSED,
  retryResultPublication,
  setResultPublishHeadLagRelookupMsForTests,
} from "@/server/engine/results/publication";
import { loadResultPublishIntent } from "@/server/engine/results/publication-intent";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { submitResult } from "@/server/engine/results/service";
import { loadTaskResultViews } from "@/server/engine/results/task-view";
import { maybeNotifyTaskReview } from "@/server/engine/review-notify";
import { settleRoundIfTerminal } from "@/server/engine/validation-rounds";
import { resolveGitCredential, setGitCredentialResolverForTests } from "@/server/git/credentials";
import { GitProviderRateLimitedError } from "@/server/git/errors";
import * as prHooks from "@/server/git/pr-hooks";
import { createGitProviderForProject, prepareForgeRuntimeProvider } from "@/server/git/provider";
import type { PullRequestRef, UpdatePullRequestPatch } from "@/server/git/provider-types";
import { RuntimeRequiredError } from "@/server/git/runtime-required";
import {
  handleCheckCompleted,
  handleMergeConflictResolved,
  handleCheckStarted,
  handleGitLabJobProgress,
} from "../helpers/forge-state";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { CommandAckRejectedError, sendRuntimeCommand } from "@/server/runtime/commands";
import { CommandNotDispatchedError } from "@/server/runtime/command-errors";
import {
  coverRepository,
  installFakeCoverage,
  seedFakeIntegration,
  uninstallFakeCoverage,
} from "../helpers/fake-coverage";
import {
  CommandAckLostError,
  CommandAckTimeoutError,
  CommandPayloadTooLargeError,
  authorityForRuntime,
  isRuntimeConnected,
  registerStubRuntimeSocket,
  resetRuntimeConnectionsForTests,
  sendCommandWithAck,
} from "@/server/runtime/connection";
import { RUNTIME_PROTOCOL_VERSION, serializeControlPlaneMessage } from "@/server/runtime/protocol";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { claimEffects } from "@/server/task-state/effects/claim";
import { externalEffectKeysSql } from "@/server/task-state/effects/external-selection";
import { userCredentialFence } from "@/server/git/user-credential-fence";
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
import { effectRetryClock } from "../helpers/effect-retry-clock";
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
  capturePushWithoutAck,
  expectFrozenPush,
  acceptRuntimeCommand,
  wireEnvelopeOf,
} from "../helpers/runtime-command-mocks";
import type {
  CreatePullRequestInput,
  CreatePullRequestResult,
  ForgeOperationOptions,
} from "@/server/git/provider-types";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import {
  sealTestSecret,
  seedProjectGitToken,
  seedTestUserCredentialFence,
} from "../helpers/secrets";

async function scaffoldTask(db: AppDb, opts: Parameters<typeof scaffoldTaskBase>[1]) {
  const seeded = await scaffoldTaskBase(db, opts);
  await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, seeded.projectId));
  return seeded;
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
vi.mock("@/server/git/provider", async () => ({
  RuntimeGitProvider: class {
    probe() {
      return Promise.resolve({ gitProvider: "github", repoId: "7" });
    }
    checkUserPushAccess() {
      throw new Error("Unexpected linked-user probe");
    }
  },
  createGitProviderForSnapshot: async (
    ...args: Parameters<typeof import("@/server/git/provider").createGitProviderForSnapshot>
  ) => {
    const actual =
      await vi.importActual<typeof import("@/server/git/provider")>("@/server/git/provider");
    return actual.createGitProviderForSnapshot(...args);
  },
  RuntimeRequiredError: (await import("@/server/git/runtime-required")).RuntimeRequiredError,
  prepareForgeRuntimeProvider: vi.fn(() => {
    throw new Error("Unexpected forge provider I/O");
  }),
  createForgeRuntimeProvider: vi.fn(() => {
    throw new Error("Unexpected forge provider I/O");
  }),
  createGitProviderForProject: vi.fn(),
}));

describe("exact Result publication outbox", () => {
  beforeEach(() => {
    resetRuntimeConnectionsForTests();
    publicationAuthorities.clear();
    resetUiHubForTests();
    vi.mocked(sendRuntimeCommand).mockReset();
    vi.mocked(sendRuntimeCommand).mockResolvedValue({
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "commandAck",
      commandId: "worktree-probe",
      accepted: true,
      result: { clean: true, headSha: null },
    });
    vi.mocked(isRuntimeConnected).mockReturnValue(true);
    vi.mocked(createGitProviderForProject).mockReset();
    vi.mocked(authorityForRuntime).mockImplementation(
      (runtimeId) => publicationAuthorities.get(runtimeId) ?? null,
    );
  });

  afterEach(() => {
    resetRuntimeConnectionsForTests();
    resetUiHubForTests();
    setResultPublishHeadLagRelookupMsForTests(null);
    setGitCredentialResolverForTests(null);
  });

  async function fixture(
    number: number,
    validationEffort: "off" | "light" = "off",
    withWorker = false,
    taskStatus: "running" | "review" = "running",
  ) {
    const database = await createTestDatabase();
    const seeded = await scaffoldTask(database.db, {
      withWorker,
      taskStatus,
      taskNumber: number,
      taskSlug: `result-publication-${String(number)}`,
      coordinatorState: "working",
    });
    const headSha = number.toString(16).padStart(40, "a").slice(-40);
    await database.db.insert(artifacts).values({
      id: ulid(),
      projectId: seeded.projectId,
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
   * runtime where the branch points, so for the call only, the coordinator
   * has a connected runtime and a probe the spec does not answer gets a legacy
   * status. The coordinator's runtime row fields and the spec's connection and
   * command mocks come back afterwards: these specs are about publication,
   * which resolves its host after the coordinator may have gone.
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
    vi.mocked(sendRuntimeCommand).mockImplementation(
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
      if (command) vi.mocked(sendRuntimeCommand).mockImplementation(command);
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
    return handleResultPublishEffect(db, claimed);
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
      ...(args[1].type === "GitPush" && args[1].pinned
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
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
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
    vi.mocked(createGitProviderForProject).mockReturnValue(provider as never);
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
        provider.createPullRequest.mockImplementationOnce(async () => {
          entered.resolve(true);
          await release.promise;
          provider.findPullRequests.mockResolvedValue([current]);
          if (mode === "lost") throw new Error("Create response lost");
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
        if (error instanceof CommandAckRejectedError) {
          const actual =
            await vi.importActual<typeof import("@/server/git/provider")>("@/server/git/provider");
          const git = await actual.createGitProviderForProject(db, {
            projectId: seeded.projectId,
            taskId: seeded.taskId,
            actor: null,
          });
          provider.createPullRequest.mockImplementationOnce((input, options) => {
            vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
              await acceptRuntimeCommand(...args);
              throw error;
            });
            return git.createPullRequest(input, options);
          });
          provider.createPullRequest.mockImplementationOnce((input, options) => {
            vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => ({
              ...(await acceptRuntimeCommand(...args)),
              result: {
                ok: true,
                value: {
                  id: "provider-retry",
                  number: 95,
                  webUrl: "https://github.com/o/r/pull/95",
                  sourceRepositoryId: "7",
                  targetRepositoryId: "7",
                  headSha,
                },
              },
            }));
            return git.createPullRequest(input, options);
          });
        } else provider.createPullRequest.mockRejectedValueOnce(error);
        if (interrupted) {
          const original = prOperationLedger.markPrCreateUnsent;
          const refund = vi
            .spyOn(prOperationLedger, "markPrCreateUnsent")
            .mockImplementationOnce(async (...args) => {
              await original(...args);
              throw new Error("Interrupted after durable no-send proof");
            });
          restore = () => {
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
        expect(journal?.prEvidence).toMatchObject({ knownUnsent: true });
        const pending = await effect(db, seeded.taskId);
        expect(pending.resultPublishCallAttempts).toBe(interrupted ? 1 : 0);
        restore?.();
        restore = undefined;
        await expect(runPublication(db, seeded.taskId)).resolves.toMatchObject({
          outcome: "settled",
        });
        expect(provider.createPullRequest).toHaveBeenCalledTimes(2);
        if (error instanceof CommandAckRejectedError) {
          expect(
            vi
              .mocked(sendRuntimeCommand)
              .mock.calls.filter(
                ([, cmd]) => cmd.type === "ProviderOp" && cmd.op.type === "createPullRequest",
              ),
          ).toHaveLength(2);
        }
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
        const proof = new UnsentDispatchContentionError("provider dispatch fence", "55P03");
        let observedCallStartedAt: Date | null = null;
        provider.findPullRequests.mockImplementationOnce(async () => {
          observedCallStartedAt = (await effect(db, seeded.taskId)).resultPublishCallStartedAt;
          if (operation === "lookup") throw proof;
          return [];
        });
        if (operation === "create") provider.createPullRequest.mockRejectedValueOnce(proof);
        const initial = await effect(db, seeded.taskId);
        const counts = await runEffectSweep(db, {
          kinds: ["result_publish"],
          effectIds: [initial.id],
          now: await effectRetryClock(db, { effectIds: [initial.id] }),
        });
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
        expect(provider.createPullRequest).toHaveBeenCalledTimes(operation === "create" ? 2 : 1);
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
        await expect(runPublication(db, seeded.taskId)).resolves.toEqual({ outcome: "settled" });
        expect(push.sentIds).toEqual([frozen?.id]);
        const [sent] = await db.select().from(gitPushRequests);
        expect(sent).toMatchObject({
          id: frozen?.id,
          state: "succeeded",
          sendAttempts: refundBusy ? 2 : 1,
          command: frozen?.command,
        });
      } finally {
        restoreRefund?.();
        clock.restore();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("defers a raw publication provider-fence timeout before any provider operation", async () => {
    const { db, pglite, seeded, headSha } = await fixture(2472);
    let restoreFence: (() => void) | undefined;
    try {
      await attachRuntime(db, seeded);
      await submit(db, seeded, "contention-publication-prefence");
      const push = cachedPush(headSha);
      const provider = providerForHead(headSha);
      const fence = vi
        .spyOn(publicationFence, "fencePublicationFence")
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
      const prepare = publicationFence.preparePublicationFence;
      const prepareSpy = vi.spyOn(publicationFence, "preparePublicationFence");
      try {
        await attachRuntime(db, seeded);
        const result = await submit(db, seeded, "connection-change-publication");
        const push = cachedPush(headSha);
        const provider = providerForHead(headSha);
        const changeConnection = async () => {
          await db
            .update(projects)
            .set({ forgeRepoId: "8" })
            .where(eq(projects.id, seeded.projectId));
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
          resultPublishStage:
            mode === "prepare"
              ? "push_reconciliation"
              : mode === "lookup"
                ? "pr_lookup"
                : "ambiguous_reconciliation",
          resultPublishCallAttempts: mode === "after create" ? 1 : 0,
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
          expect(journal).toMatchObject([
            { kind: "pr_open", prEvidence: { request: { id: "provider-retry" } } },
          ]);
          provider.findPullRequests.mockResolvedValue([
            {
              id: "provider-retry",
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
          ]);
        } else expect(journal).toEqual([]);
        expect(await db.select().from(externalFailureCauses)).toEqual([]);
        expect(await db.select().from(gitPushRequests)).toMatchObject([
          { state: "succeeded", headSha },
        ]);
        await db
          .update(projects)
          .set({ forgeRepoId: "7" })
          .where(eq(projects.id, seeded.projectId));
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
        const journal = vi
          .spyOn(prOperationLedger, "admitPrCreate")
          .mockRejectedValueOnce(Object.assign(new Error("lock timeout"), { code: "55P03" }));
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

  it("does not erase CREATE evidence when a newer checkpoint wins the contention restore CAS", async () => {
    const { db, pglite, seeded, headSha } = await fixture(2474);
    try {
      await attachRuntime(db, seeded);
      await submit(db, seeded, "contention-create-cas");
      cachedPush(headSha);
      const provider = providerForHead(headSha);
      const completedAt = new Date();
      provider.createPullRequest.mockImplementationOnce(async () => {
        const current = await effect(db, seeded.taskId);
        await db
          .update(taskEffects)
          .set({ resultPublishCallAttempts: 2, resultPublishCallCompletedAt: completedAt })
          .where(eq(taskEffects.id, current.id));
        throw new UnsentDispatchContentionError("provider dispatch fence", "55P03");
      });
      await expect(runPublication(db, seeded.taskId)).resolves.toEqual({ outcome: "lost_lease" });
      expect(await effect(db, seeded.taskId)).toMatchObject({
        state: "leased",
        attempts: 1,
        resultPublishStage: "create_dispatched",
        resultPublishCallAttempts: 2,
        resultPublishCallCompletedAt: completedAt,
      });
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
      await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, seeded.projectId));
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
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          const ack = await send(...args);
          if (args[1].type === "GitPush")
            await db.update(projects).set({ forgeRepoId }).where(eq(projects.id, seeded.projectId));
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
      const { db, pglite, seeded, headSha } = await fixture(470);
      try {
        const host = providerName === "github" ? "github.com" : "gitlab.example";
        const repoUrl = `https://${host}/o/r`;
        await db
          .update(projects)
          .set({ repoUrl, gitProvider: providerName, forgeRepoId: "7" })
          .where(eq(projects.id, seeded.projectId));
        await seedProjectGitToken(db, { accountId: seeded.accountId, projectId: seeded.projectId });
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
          id: "provider-retry",
          number: 95,
          webUrl: `${repoUrl}/${providerName === "github" ? "pull" : "-/merge_requests"}/95`,
          sourceRepositoryId: "7",
          targetRepositoryId: "7",
          headSha,
        });
        if (mode === "adopt")
          provider.findPullRequests.mockResolvedValue([
            {
              id: "existing-pr",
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
            },
          ]);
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
        await submit(db, seeded, `private-result-${mode}`);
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
          findPullRequests: vi.fn(() => Promise.resolve(mode === "adopt" ? [status] : [])),
          createPullRequest: vi.fn(
            (_input: import("@/server/git/provider-types").CreatePullRequestInput) =>
              Promise.resolve(status),
          ),
          updatePullRequest: vi.fn((_ref: PullRequestRef, _patch: UpdatePullRequestPatch) =>
            Promise.resolve(),
          ),
        };
        vi.mocked(createGitProviderForProject).mockReturnValue(provider as never);
        await runPublication(db, seeded.taskId);
        if (kind === "goal") {
          expect(provider.updatePullRequest).toHaveBeenCalledOnce();
          expect(provider.updatePullRequest.mock.calls[0]?.[0]).toEqual({ number: 95 });
          expect(provider.updatePullRequest.mock.calls[0]?.[1].title).toBe(
            "unc #472: SECRET TASK TITLE",
          );
          expect(provider.updatePullRequest.mock.calls[0]?.[1].body).toContain("Exact code Result");
        } else expect(provider.updatePullRequest).not.toHaveBeenCalled();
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

  it.each(["open", "merged", "wrong head", "absent"] as const)(
    "target Result links only an exact open PR without create or body update: %s",
    async (scenario) => {
      const { db, pglite, seeded, headSha } = await fixture(2900);
      const ready = vi.spyOn(prHooks, "onPullRequestReady");
      try {
        setResultPublishHeadLagRelookupMsForTests(1);
        await attachRuntime(db, seeded);
        await installTestCodeTarget(db, seeded.taskId);
        const result = await submit(db, seeded, `target-publication-${scenario}`);
        reportPush(headSha);
        const candidate = (number: number) => ({
          id: `existing-${number}`,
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
        const found =
          scenario === "open"
            ? [candidate(8), candidate(6), { ...candidate(1), state: "merged" as const }]
            : scenario === "merged"
              ? [{ ...candidate(1), state: "merged" as const }]
              : scenario === "wrong head"
                ? [{ ...candidate(1), headSha: "b".repeat(40) }]
                : [];
        const provider = {
          findPullRequests: vi.fn(() => Promise.resolve(found)),
          createPullRequest: vi.fn(),
          updatePullRequest: vi.fn(),
        };
        vi.mocked(createGitProviderForProject).mockReturnValue(provider as never);
        await runPublication(db, seeded.taskId);
        expect(provider.findPullRequests).toHaveBeenCalledWith(
          expect.objectContaining({ headBranch: "b1", baseBranch: "main" }),
        );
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
          expect(ready).toHaveBeenCalledTimes(1);
          expect(ready.mock.calls[0]?.[0]).toBe(db);
          expect(ready.mock.calls[0]?.[1]).toMatchObject({
            created: false,
            pullRequest: { number: 6 },
          });
        } else {
          expect(publication).toMatchObject({
            state: "failed",
            retryable: false,
            failure: "code_target_pr_not_found",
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
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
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
        vi.mocked(createGitProviderForProject).mockReturnValue(provider as never);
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
        created = false;
        // The owner settles between the handler's first read and its locked wait decision:
        // the locked recheck sees the settlement and publication proceeds instead of waiting.
        const ownerRead = vi
          .spyOn(goalPublicationOwner, "loadGoalPublicationOwner")
          .mockResolvedValueOnce({ id: goalEffect.id, state: "leased" });
        const lookupsBefore = provider.findPullRequests.mock.calls.length;
        expect(await runPublication(db, seeded.taskId)).toEqual({ outcome: "retry_scheduled" });
        expect(ownerRead).toHaveBeenCalledTimes(2);
        ownerRead.mockRestore();
        expect(provider.findPullRequests.mock.calls.length).toBeGreaterThan(lookupsBefore);
        expect((await effect(db, seeded.taskId)).lastError).not.toBe(
          "waiting for the goal publication owner",
        );
        expect(provider.createPullRequest).toHaveBeenCalledOnce();
        created = true;
        expect(await runPublication(db, seeded.taskId)).toEqual({ outcome: "settled" });
        expect(provider.createPullRequest).toHaveBeenCalledOnce();
        expect(provider.updatePullRequest).toHaveBeenCalledOnce();
        expect(provider.updatePullRequest.mock.calls[0]?.[0]).toEqual({ number: 1 });
        expect(provider.updatePullRequest.mock.calls[0]?.[1].body).toContain("Exact code Result");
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
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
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

  it.each(["idle_ttl", "dormancy_park", "respawned"])(
    "publishes through the task pin after %s",
    async (reason) => {
      const { db, pglite, seeded, headSha } = await fixture(2201);
      try {
        await attachRuntime(db, seeded);
        const result = await submit(db, seeded, "parked-publication");
        const [coordinator] = await db
          .select()
          .from(agents)
          .where(eq(agents.id, seeded.coordinator.id));
        if (!coordinator?.runtimeId) throw new Error("coordinator runtime missing");
        await db
          .update(tasks)
          .set({ runtimeId: coordinator.runtimeId })
          .where(eq(tasks.id, seeded.taskId));
        await db
          .update(agents)
          .set({
            state: reason === "respawned" ? "working" : "idle",
            intentionalStopAt: reason === "respawned" ? null : new Date(),
            stopReason: reason === "respawned" ? null : reason,
            runtimeId: reason === "respawned" ? coordinator.runtimeId : null,
            turnIncarnationId: reason === "respawned" ? crypto.randomUUID() : null,
          })
          .where(eq(agents.id, seeded.coordinator.id));
        const push = cachedPush(headSha);
        providerForHead(headSha);
        await expect(runPublication(db, seeded.taskId)).resolves.toEqual({ outcome: "settled" });
        expect(push.executions()).toBe(1);
        expect(sendRuntimeCommand).toHaveBeenLastCalledWith(
          coordinator.runtimeId,
          expect.objectContaining({
            credentialExpiresAt: null,
            type: "GitPush",
            branch: "b1",
          }),
          30_000,
          expect.anything(),
          expect.any(String),
          undefined,
          expect.any(Function),
        );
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
          // A parked process can lose its runtime row association. The task pin owns publication.
          await db
            .update(agents)
            .set({ runtimeId: null, turnIncarnationId: null })
            .where(eq(agents.id, coordinator.id));
        }

        const [beforePublish] = await db.select().from(agents).where(eq(agents.id, coordinator.id));
        vi.mocked(sendRuntimeCommand).mockClear();
        const push = cachedPush(headSha);
        const provider = providerForHead(headSha);
        await expect(
          runEffectSweep(db, { kinds: ["result_publish"], effectIds: [armed.id] }),
        ).resolves.toMatchObject({ claimed: 1, completed: 1 });
        expect(push.executions()).toBe(1);
        expect(sendRuntimeCommand).toHaveBeenCalledOnce();
        const sent = vi.mocked(sendRuntimeCommand).mock.calls[0];
        if (!sent) throw new Error("GitPush dispatch missing");
        const [sentRuntime, command] = sent;
        expect(sentRuntime).toBe(runtimeId);
        expect(command).toMatchObject({
          credentialExpiresAt: null,
          type: "GitPush",
          branch: "b1",
        });
        expect(command).not.toHaveProperty("expectedExecutionGeneration");
        expect(command).not.toHaveProperty("expectedSpawnIncarnationId");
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

  it.each(["identity", "path", "transport", "unsafe", "conflict after probe"])(
    "refuses a converted checkout before committing a Result: %s",
    async (reason) => {
      vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
      const { db, pglite, seeded } = await fixture(9997);
      try {
        const { a, b } = await pinConvertedTask(db, seeded);
        await attachRuntime(db, seeded);
        const { projectId } = seeded;
        if (reason === "conflict after probe") {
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
        } else {
          const repoUrl =
            reason === "path"
              ? b.repoUrl
              : reason === "unsafe"
                ? a.repoUrl + "?ref=test"
                : a.repoUrl;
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
        }
        await expect(submit(db, seeded, "invalid-checkout")).rejects.toThrow(
          "Result checkout no longer matches",
        );
        expect(await db.select().from(resultAttempts)).toEqual([]);
        expect(
          await db.select().from(taskEffects).where(eq(taskEffects.effectKind, "result_publish")),
        ).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
        await destroyTestDatabase(pglite);
      }
    },
  );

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
    "lost",
    "delayed",
    "match",
    "different",
    "displaced",
    "before",
    "original-first",
    "newer",
    "direct-newer",
    "direct-resume",
    "manual-resume",
    "ssh",
    "refund",
    "takeover",
    "takeover-lost",
    "resume",
    "stale-renewal",
  ])(
    "pinned Result (%s) claims and retries the B code target independently of retained PR blocks",
    async (mode) => {
      const { db, pglite, seeded, headSha } = await fixture(9988);
      const { insertProjectRemote } = await import("@/server/git/project-remotes");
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
        const remote = await db.transaction((tx) =>
          insertProjectRemote(tx, {
            accountId,
            projectId,
            origin,
            repoUrl,
            gitProvider: "github",
            state: "attached",
            defaultBranch: "main",
            forgeRepoId: "7",
          }),
        );
        await db.update(tasks).set({ remoteId: remote.id, runtimeId }).where(eq(tasks.id, taskId));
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
        await db
          .update(projects)
          .set({ repoUrl: origin + "/o/a", forgeRepoId: "8" })
          .where(eq(projects.id, projectId));
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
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
        const pat = await createGitPat(db, {
          accountId,
          actorUserId: seeded.userId,
          gitProvider: "github",
          repoUrls: [repoUrl],
          token: await sealTestSecret(db, accountId, "test-pat", gitTokenBinding(origin)),
          access: { mode: "selected_projects", projectIds: [projectId] },
        });
        for (const id of ["7", "8"]) {
          const causeId = ulid();
          await db.insert(externalFailureCauses).values({
            id: causeId,
            accountId,
            system: "github",
            scopeKey: "repo:github:github.com:" + id,
            credentialKey: "pat:test",
            workKind: "forge_publish:findPullRequests",
            firstFailedAt: new Date(),
            blockedAt: new Date(),
            failureCount: 1,
            disposition: "transient",
          });
          await db.insert(externalFailureBlockedWork).values({
            causeId,
            taskId,
            projectId,
            workId: pending.id,
            workKind: "task_effects",
            blockedAt: new Date(),
          });
        }
        const [slot] = await db
          .select()
          .from(secrets)
          .where(eq(secrets.scopeId, pat.integrationId));
        const key = "pat:" + must(slot, "PAT").id;
        for (const id of ["7", "8"]) {
          await db.insert(externalFailureCauses).values({
            id: ulid(),
            accountId,
            system: "github",
            scopeKey: "repo:github:github.com:" + id,
            credentialKey: key,
            workKind: "forge_publish:push",
            firstFailedAt: new Date(),
            failureCount: 1,
            disposition: "transient",
            blockedAt: id === "8" ? new Date() : null,
          });
        }
        const links = await db.select().from(externalFailureBlockedWork);
        vi.mocked(sendRuntimeCommand).mockClear();
        const entered = Promise.withResolvers<boolean>();
        const release = Promise.withResolvers<boolean>();
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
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
            if (mode === "lost") throw new Error("ACK lost");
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
        if (mode === "refund" || mode.startsWith("takeover")) {
          if (mode.startsWith("takeover")) {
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
          } else {
            vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(
              new UnsentDispatchContentionError("repository runtime dispatch fence", "55P03"),
            );
            expect(await runPublication(db, taskId)).toMatchObject({
              outcome: "contention_deferred",
            });
          }
          const [frozen] = await db.select().from(gitPushRequests);
          expect(frozen).toMatchObject({
            defaultBranch: "main",
            sendAttempts: 0,
            credentialFence: { episode: { failureRevision: 0 } },
          });
          if (mode === "takeover")
            await db
              .update(projectGitRemotes)
              .set({ defaultBranch: "stable/v2" })
              .where(eq(projectGitRemotes.id, remote.id));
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
          if (mode === "takeover-lost") {
            const capture = await capturePushWithoutAck(runtimeId);
            vi.mocked(sendRuntimeCommand).mockImplementation(capture.send);
            await runPublication(db, taskId);
            await runPublication(db, taskId);
            expect(await db.select().from(gitPushRequests)).toMatchObject([
              { id: frozen.id, state: "awaiting_result", sendAttempts: 1 },
            ]);
            expect(capture.frames).toHaveLength(1);
            expectFrozenPush(capture.frames[0], frozen);
            return;
          }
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
        if (
          [
            "match",
            "different",
            "displaced",
            "before",
            "original-first",
            "newer",
            "direct-newer",
            "direct-resume",
            "manual-resume",
            "ssh",
          ].includes(mode)
        ) {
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
          if (mode === "direct-newer" || mode === "direct-resume") {
            expect((await settleGitPush(db, oldReport)).settled).toBe(true);
          } else {
            await db
              .update(gitPushRequests)
              .set({ deadlineAt: new Date(0) })
              .where(eq(gitPushRequests.id, row.id));
            await sweepGitPushDeadlines(db);
            await runPublication(db, taskId);
            if (mode === "displaced") {
              const newer = "f".repeat(40);
              await db
                .update(tasks)
                .set({ codeTargetRemoteHeadSha: newer })
                .where(eq(tasks.id, taskId));
              expect((await settleGitPush(db, oldReport)).settled).toBe(true);
              expect(
                (await db.select().from(tasks).where(eq(tasks.id, taskId)))[0]
                  ?.codeTargetRemoteHeadSha,
              ).toBe(newer);
              expect(
                await db.select().from(artifacts).where(eq(artifacts.type, "branch-pushed")),
              ).toHaveLength(0);
              expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
              return;
            }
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
            if (mode === "before") expect((await settleGitPush(db, oldReport)).settled).toBe(true);
          }
          const resumed = mode === "direct-resume" || mode === "manual-resume";
          const newerPush = mode === "newer" || mode === "direct-newer";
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
          expect((await settleGitPush(db, oldReport)).settled).toBe(
            mode !== "before" && mode !== "original-first",
          );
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
            await sweepGitPushDeadlines(db);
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
          if (mode === "lost") await expect(reply).rejects.toThrow("ACK lost");
          else await reply;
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
        expect(createGitProviderForProject).not.toHaveBeenCalled();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("settles a blocked pending publication sibling with its lifecycle failure and no provider send", async () => {
    const { db, pglite, seeded } = await fixture(9901);
    try {
      const result = await submit(db, seeded, "external-blocked-publication");
      const pending = await effect(db, seeded.taskId);
      const admission = must(
        await db.transaction((tx) => prepareExternalEffectAdmission(tx, pending, new Date())),
        "admission",
      );
      // Another logical unit of this same repository operation discovers the access refusal.
      await recordExternalFailure(
        db,
        externalFailureReport(admission, new GitProviderError("private", 403, "forbidden")),
      );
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
        reason: "External repository access is blocked; update credentials or Retry",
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
      vi.mocked(createGitProviderForProject).mockClear();
      await runEffectSweep(db, { kinds: ["result_publish"], effectIds: [pending.id] });
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      expect(createGitProviderForProject).not.toHaveBeenCalled();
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

  it("adopts the exact PR another creator opened when the provider refuses a duplicate", async () => {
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
        new GitProviderError(
          "Another open merge request already exists for this source branch",
          409,
          "conflict",
        ),
      );
      await runPublication(db, seeded.taskId);
      expect(await effect(db, seeded.taskId)).toMatchObject({ state: "succeeded" });
      expect(provider.createPullRequest).toHaveBeenCalledTimes(1);
      expect(
        await loadResultPublicationView(db, { taskId: seeded.taskId, attemptId: result.attemptId }),
      ).toMatchObject({ state: "designated" });
      expect(
        await db
          .select({ prNumber: artifacts.prNumber })
          .from(artifacts)
          .where(and(eq(artifacts.taskId, seeded.taskId), eq(artifacts.type, "pr"))),
      ).toEqual([{ prNumber: 96 }]);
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

  it("publishes past an exhausted push cause on a project credential the linked creator never pushes with", async () => {
    const { db, pglite, seeded, headSha } = await fixture(2346);
    try {
      await attachRuntime(db, seeded);
      await submit(db, seeded, "phantom-push-cause");
      await seedTestUserCredentialFence(db, seeded.userId);
      const [link] = await db
        .update(credentialAccounts)
        .set({ forgeLogin: "creator" })
        .where(eq(credentialAccounts.id, "link"))
        .returning();
      const userFence = userCredentialFence(must(link, "linked creator"));
      const original = await resolveGitCredential(db, {
        projectId: seeded.projectId,
        op: "push",
        actor: null,
      });
      setGitCredentialResolverForTests(() =>
        Promise.resolve({ ...original, userFence, principal: "user:link" as const }),
      );
      const pending = await effect(db, seeded.taskId);
      const [automation] = (
        await db.execute<{
          account_id: string;
          system: "github";
          scope_key: string;
          credential_key: string;
        }>(externalEffectKeysSql(sql`${pending.id}`, "findPullRequests"))
      ).rows;
      const key = must(automation, "project credential key");
      expect(key.credential_key).not.toMatch(/^user:/);
      const phantomId = ulid();
      await db.insert(externalFailureCauses).values({
        id: phantomId,
        accountId: key.account_id,
        system: key.system,
        scopeKey: key.scope_key,
        workKind: "forge_publish:push",
        credentialKey: key.credential_key,
        firstFailedAt: new Date(Date.now() - 25 * 3600000),
        failureCount: 0,
        disposition: "transient",
      });
      const [phantom] = await db
        .select()
        .from(externalFailureCauses)
        .where(eq(externalFailureCauses.id, phantomId));
      const push = cachedPush(headSha);
      const provider = providerForHead(headSha);
      await runPublication(db, seeded.taskId);
      expect(await effect(db, seeded.taskId)).toMatchObject({ state: "succeeded" });
      expect(push.executions()).toBe(1);
      expect(provider.createPullRequest).toHaveBeenCalledOnce();
      expect(
        await db
          .select()
          .from(externalFailureCauses)
          .where(eq(externalFailureCauses.id, phantomId)),
      ).toEqual([phantom]);
      expect(await db.select().from(externalFailureBlockedWork)).toEqual([]);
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
      // The stubbed first admission lets the expired clock reach the exhaustion
      // pass, whose own admission clears it, so the pass must not dead-settle.
      await db
        .update(taskEffects)
        .set({ ...expired, state: "pending", availableAt: new Date(0) })
        .where(eq(taskEffects.id, row.id));
      const push = cachedPush(headSha);
      providerForHead(headSha);
      const admission = vi
        .spyOn(effectAdmission, "prepareExternalEffectAdmission")
        .mockResolvedValueOnce(null);
      try {
        await runPublication(db, seeded.taskId);
      } finally {
        admission.mockRestore();
      }
      expect(await effect(db, seeded.taskId)).toMatchObject({ id: row.id, state: "succeeded" });
      expect(push.executions()).toBe(1);
      expect(await db.select().from(externalFailureCauses)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  describe("exact Result push credential attribution", () => {
    /** A runtime that ACKs every command and records its type; `onStart` runs before a GitPush ACK. */
    function pushRuntime(onStart?: (pushId: string) => Promise<void>) {
      const sent: string[] = [];
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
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
      settleGitPush(getDb(), {
        pushId,
        outcome: { state: "failed", error, errorClass: "transient" },
      });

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
    async function automationPush(db: AppDb, projectId: string) {
      const credential = await resolveGitCredential(db, { projectId, op: "push", actor: null });
      setGitCredentialResolverForTests(() => Promise.resolve(credential));
      return must(resolvedCredentialIdentity(credential), "automation identity");
    }

    async function linkCreator(db: AppDb, userId: string) {
      await seedTestUserCredentialFence(db, userId);
      await db
        .update(credentialAccounts)
        .set({ forgeLogin: "creator" })
        .where(eq(credentialAccounts.id, "link"));
    }

    async function seedPushCause(
      db: AppDb,
      effectId: string,
      credentialKey: string,
      firstFailedAt: Date,
    ) {
      const [key] = (
        await db.execute<{ account_id: string; system: "github"; scope_key: string }>(
          externalEffectKeysSql(sql`${effectId}`, "findPullRequests"),
        )
      ).rows;
      const id = ulid();
      await db.insert(externalFailureCauses).values({
        id,
        accountId: must(key, "cause key").account_id,
        system: must(key, "cause key").system,
        scopeKey: must(key, "cause key").scope_key,
        workKind: "forge_publish:push",
        credentialKey,
        firstFailedAt,
        failureCount: 1,
        disposition: "transient",
      });
      return id;
    }

    const dayAgo = () => new Date(Date.now() - 25 * 3600000);

    /** Replace the project token, so live selection names a different credential. */
    async function replaceProjectToken(
      db: AppDb,
      seeded: Awaited<ReturnType<typeof scaffoldTask>>,
    ) {
      await db
        .delete(secrets)
        .where(and(eq(secrets.scope, "project"), eq(secrets.scopeId, seeded.projectId)));
      await seedProjectGitToken(db, {
        accountId: seeded.accountId,
        projectId: seeded.projectId,
        plaintext: "replacement-token",
      });
    }

    it.each(["linked before the push", "linked after the push"] as const)(
      "charges an automation push failure to its frozen credential, never the creator's link (%s)",
      async (when) => {
        const { db, pglite, seeded, headSha } = await fixture(2349);
        try {
          await attachRuntime(db, seeded);
          await submit(db, seeded, "exact-push-charge");
          if (when === "linked before the push") await linkCreator(db, seeded.userId);
          const automation = await automationPush(db, seeded.projectId);
          pushRuntime();
          providerForHead(headSha);
          await runPublication(db, seeded.taskId);
          expect((await pushRow(db, seeded.taskId)).credentialIdentity).toEqual(automation);
          if (when === "linked after the push") await linkCreator(db, seeded.userId);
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
        const frozen = await automationPush(db, seeded.projectId);
        pushRuntime();
        providerForHead(headSha);
        await runPublication(db, seeded.taskId);
        await replaceProjectToken(db, seeded);
        const pending = await effect(db, seeded.taskId);
        const [replacement] = (
          await db.execute<{ credential_key: string }>(
            externalEffectKeysSql(sql`${pending.id}`, "findPullRequests"),
          )
        ).rows;
        const selectedKey = must(replacement, "replacement key").credential_key;
        expect(selectedKey).not.toBe(frozen.key);
        const selected = await seedPushCause(
          db,
          pending.id,
          selectedKey,
          new Date(Date.now() - 3600000),
        );
        const [before] = await db
          .select()
          .from(externalFailureCauses)
          .where(eq(externalFailureCauses.id, selected));
        await settleGitPush(db, {
          pushId: (await pushRow(db, seeded.taskId)).id,
          outcome: { state: "succeeded", headSha },
        });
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
          const automation = await automationPush(db, seeded.projectId);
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
        const automation = await automationPush(db, seeded.projectId);
        const cause = await seedPushCause(
          db,
          (await effect(db, seeded.taskId)).id,
          automation.key,
          dayAgo(),
        );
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

    it("reconciles a counted push whose replay is blocked instead of dead-settling its owner", async () => {
      const { db, pglite, seeded, headSha } = await fixture(2357);
      try {
        await attachRuntime(db, seeded);
        await submit(db, seeded, "counted-replay-block");
        const automation = await automationPush(db, seeded.projectId);
        const sent = pushRuntime();
        providerForHead(headSha);
        await runPublication(db, seeded.taskId);
        const pushed = await pushRow(db, seeded.taskId);
        expect(pushed.sendAttempts).toBe(1);
        // The start ACK was lost: the counted row is driven again.
        await db
          .update(gitPushRequests)
          .set({ state: "dispatching" })
          .where(eq(gitPushRequests.id, pushed.id));
        const cause = await seedPushCause(
          db,
          (await effect(db, seeded.taskId)).id,
          automation.key,
          dayAgo(),
        );
        await runPublication(db, seeded.taskId);
        expect(sent.filter((type) => type === "GitPush")).toHaveLength(1);
        expect(await pushRow(db, seeded.taskId)).toMatchObject({
          state: "awaiting_result",
          sendAttempts: 1,
        });
        expect((await effect(db, seeded.taskId)).state).not.toBe("dead");
        expect(await db.select().from(externalFailureBlockedWork)).toEqual([]);
        await settleGitPush(db, { pushId: pushed.id, outcome: { state: "succeeded", headSha } });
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
      "neither charges nor clears a push credential selection dropped within the same lease (%s)",
      async (outcome) => {
        const { db, pglite, seeded, headSha } = await fixture(2358);
        try {
          await attachRuntime(db, seeded);
          await submit(db, seeded, `same-lease-switch-${outcome}`);
          const automation = await automationPush(db, seeded.projectId);
          const cause = await seedPushCause(
            db,
            (await effect(db, seeded.taskId)).id,
            automation.key,
            new Date(Date.now() - 3600000),
          );
          pushRuntime(async (pushId) => {
            await replaceProjectToken(db, seeded);
            if (outcome === "failed") await failPush(pushId);
            else await settleGitPush(db, { pushId, outcome: { state: "succeeded", headSha } });
          });
          providerForHead(headSha);
          await runPublication(db, seeded.taskId);
          expect((await pushRow(db, seeded.taskId)).state).toBe(outcome);
          expect(await pushCauses(db)).toEqual([
            expect.objectContaining({ id: cause, failureCount: 1 }),
          ]);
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
          await automationPush(db, seeded.projectId);
          vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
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
        setGitCredentialResolverForTests(() =>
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
        await automationPush(db, seeded.projectId);
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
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

    it("neither charges nor clears a still-stored PAT once a covering App took over selection", async () => {
      const { db, pglite, seeded, headSha } = await fixture(2360);
      try {
        await attachRuntime(db, seeded);
        await submit(db, seeded, "pat-to-app");
        const pat = await automationPush(db, seeded.projectId);
        expect(pat.key).toMatch(/^pat:/);
        pushRuntime();
        providerForHead(headSha);
        await runPublication(db, seeded.taskId);
        await installFakeCoverage(db);
        const integrationId = await seedFakeIntegration(db, { accountId: seeded.accountId });
        const [project] = await db
          .select({ repoUrl: projects.repoUrl })
          .from(projects)
          .where(eq(projects.id, seeded.projectId));
        await coverRepository(db, {
          integrationId,
          accountId: seeded.accountId,
          repoUrl: must(project?.repoUrl, "repo url"),
        });
        await failPush((await pushRow(db, seeded.taskId)).id);
        await runPublication(db, seeded.taskId);
        expect(await pushCauses(db)).toEqual([]);
      } finally {
        uninstallFakeCoverage();
        await destroyTestDatabase(pglite);
      }
    });

    it("settles a refunded frozen push blocked on its own credential after selection moved on", async () => {
      const { db, pglite, seeded, headSha } = await fixture(2353);
      try {
        await attachRuntime(db, seeded);
        await submit(db, seeded, "refunded-block");
        const automation = await automationPush(db, seeded.projectId);
        let sends = 0;
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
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
        await seedPushCause(db, (await effect(db, seeded.taskId)).id, automation.key, dayAgo());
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
        const automation = await automationPush(db, seeded.projectId);
        pushRuntime();
        const provider = providerForHead(headSha);
        await runPublication(db, seeded.taskId);
        const cause = await seedPushCause(
          db,
          (await effect(db, seeded.taskId)).id,
          automation.key,
          dayAgo(),
        );
        await settleGitPush(db, {
          pushId: (await pushRow(db, seeded.taskId)).id,
          outcome: { state: "succeeded", headSha },
        });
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
        const automation = await automationPush(db, seeded.projectId);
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
        await seedPushCause(db, (await effect(db, seeded.taskId)).id, automation.key, dayAgo());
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
        const automation = await automationPush(db, seeded.projectId);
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
        if (ack) vi.mocked(sendRuntimeCommand).mockImplementation(ack);
        expect(await pushRow(db, seeded.taskId)).toMatchObject({
          renewalCredentialIdentity: automation,
          renewalDeliveredAt: null,
        });
        await replaceProjectToken(db, seeded);
        await seedPushCause(db, (await effect(db, seeded.taskId)).id, automation.key, dayAgo());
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

  it("reconciles an exhausted ambiguous create after its external cause clears without another create", async () => {
    const { db, pglite, seeded, headSha } = await fixture(9913);
    try {
      await attachRuntime(db, seeded);
      const result = await submit(db, seeded, "cleared-create-publication");
      cachedPush(headSha);
      const provider = providerForHead(headSha);
      const row = await effect(db, seeded.taskId);
      const admission = must(
        await db.transaction((tx) => prepareExternalEffectAdmission(tx, row, new Date())),
        "admission",
      );
      await recordExternalFailure(
        db,
        externalFailureReport(admission, new GitProviderError("private", 403, "forbidden")),
      );
      const dispatchAt = new Date(Date.now() - 30000);
      const until = new Date(Date.now() + 30000);
      await db
        .update(taskEffects)
        .set({
          resultPublishStage: "create_dispatched",
          resultPublishCallAttempts: 1,
          resultPublishCallStartedAt: dispatchAt,
          providerDispatchStartedAt: dispatchAt,
          providerDispatchLeaseUntil: until,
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
      await clearExternalFailureCauses(
        db,
        {
          accountId: seeded.accountId,
          scopeKey: admission.key.scopeKey,
          projectId: seeded.projectId,
        },
        "authorized test reset",
      );
      const beforeView = await effect(db, seeded.taskId);
      const causesBeforeView = await db.select().from(externalFailureCauses);
      expect(
        await loadResultPublicationView(db, { taskId: seeded.taskId, attemptId: result.attemptId }),
      ).toMatchObject({ retryable: true });
      expect(await effect(db, seeded.taskId)).toEqual(beforeView);
      expect(await db.select().from(externalFailureCauses)).toEqual(causesBeforeView);
      expect(await retryResultPublication(db, input)).toMatchObject({ status: "queued" });
      expect(await effect(db, seeded.taskId)).toMatchObject({
        resultPublishStage: "create_dispatched",
        resultPublishCallAttempts: 1,
        providerDispatchStartedAt: dispatchAt,
        providerDispatchLeaseUntil: until,
      });
      await runPublication(db, seeded.taskId);
      expect(provider.createPullRequest).not.toHaveBeenCalled();
      expect(await effect(db, seeded.taskId)).toMatchObject({
        resultPublishStage: "ambiguous_reconciliation",
        resultPublishCallAttempts: 1,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["rejected", "timeout", "token rotation"] as const)(
    "retries %s using the command cache contract",
    async (failure) => {
      const { db, pglite, seeded, headSha } = await fixture(2204);
      try {
        await attachRuntime(db, seeded);
        await submit(db, seeded, "cache-publication");
        const push = cachedPush(headSha, failure === "rejected" ? "rejected" : "timeout");
        providerForHead(headSha);
        await runPublication(db, seeded.taskId);
        expect(await effect(db, seeded.taskId)).toMatchObject({
          resultPublishPushSequence: failure === "rejected" ? 1 : 0,
        });
        if (failure === "token rotation") {
          await seedProjectGitToken(db, {
            accountId: seeded.accountId,
            projectId: seeded.projectId,
            plaintext: "rotated-token",
          });
        }
        await expect(runPublication(db, seeded.taskId)).resolves.toEqual({ outcome: "settled" });
        if (failure === "rejected") {
          expect(push.sentIds.at(-1)).not.toBe(push.sentIds[0]);
          expect(push.executions()).toBe(2);
        } else {
          expect(new Set(push.sentIds).size).toBe(1);
          expect(push.executions()).toBe(1);
          if (failure === "token rotation") {
            const calls = vi
              .mocked(sendRuntimeCommand)
              .mock.calls.filter(([, command]) => command.type === "GitPush");
            expect(calls).toHaveLength(2);
            expect(calls[1]?.[1]).toEqual(calls[0]?.[1]);
          }
        }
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
      expect(row).toMatchObject({
        resultPublishCallAttempts: 1,
        resultPublishStage: "ambiguous_reconciliation",
      });
      await db
        .update(taskEffects)
        .set({ state: "dead", resultPublishStage: "create_dispatched" })
        .where(eq(taskEffects.id, row.id));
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
      expect(await effect(db, seeded.taskId)).toMatchObject({
        resultPublishStage: "create_dispatched",
        resultPublishCallAttempts: 1,
      });
      // The push already settled, so an offline runtime does not hold back the
      // provider stage, and the create evidence still forbids a second create.
      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      await runPublication(db, seeded.taskId);
      expect(provider.createPullRequest).toHaveBeenCalledOnce();
      expect(await effect(db, seeded.taskId)).toMatchObject({
        resultPublishStage: "ambiguous_reconciliation",
        resultPublishCallAttempts: 1,
      });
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
      await expect(handleResultPublishEffect(db, claimed)).resolves.toEqual({
        outcome: "lost_lease",
      });
      await sweepExpiredLeases(db);
      await runPublication(db, seeded.taskId);
      expect(provider.createPullRequest).toHaveBeenCalledOnce();
      expect(await effect(db, seeded.taskId)).toMatchObject({
        resultPublishCallAttempts: 1,
        resultPublishStage: "ambiguous_reconciliation",
      });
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
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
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
          resultPublishPushSequence: reachedDispatch ? 1 : 0,
        });
        expect(await db.select().from(gitPushRequests)).toMatchObject(
          reachedDispatch ? [{ state: "failed" }] : [],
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
        ).toHaveLength(reachedDispatch ? 1 : 0);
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
        vi.mocked(createGitProviderForProject).mockReturnValue({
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
                headSha,
                mergeable: null,
                mergeCommitSha: null,
              },
            ];
          },
        } as never);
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
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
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
      // A proven no-send refunds and fails the push row, and publication retries
      // with the next push id.
      await expect(runPublication(db, seeded.taskId)).resolves.toEqual({
        outcome: "retry_scheduled",
      });
      expect(await effect(db, seeded.taskId)).toMatchObject({
        state: "pending",
        attempts: 1,
        resultPublishPushSequence: 1,
      });
      expect(await db.select().from(gitPushRequests)).toMatchObject([
        { origin: "publication", state: "failed", sendAttempts: 0 },
      ]);
      expect(
        await db
          .select()
          .from(events)
          .where(
            and(eq(events.taskId, seeded.taskId), eq(events.eventType, "ResultPublicationFailed")),
          ),
      ).toHaveLength(1);
      expect(createGitProviderForProject).not.toHaveBeenCalled();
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
        vi.mocked(sendRuntimeCommand).mockImplementation((...args) => {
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

  it.each(["active push", "failed push", "dead effect", "missing push"] as const)(
    "projects a publication deferral with an %s",
    async (condition) => {
      const { db, pglite, seeded } = await fixture(2228);
      try {
        await attachRuntime(db, seeded);
        const result = await submit(db, seeded, "publication-push-projection");
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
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
        expect(vi.mocked(createGitProviderForProject)).not.toHaveBeenCalled();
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
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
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
        expect(row).toMatchObject({ state: "dispatching", sendAttempts: 1 });
        if (!row) throw new Error("push row missing");

        // The next run re-sends the same command id, and the runtime's report
        // lets publication finish.
        reportPush(headSha);
        providerForHead(headSha);
        await expect(runPublication(db, seeded.taskId)).resolves.toEqual({ outcome: "settled" });
        const sent = vi.mocked(sendRuntimeCommand).mock.calls.map((call) => call[4]);
        expect(sent.at(-1)).toBe(row.id);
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
    "reads a settled push row (%s) while the runtime is offline",
    async (outcome) => {
      const { db, pglite, seeded, headSha } = await fixture(2216);
      try {
        await attachRuntime(db, seeded);
        await submit(db, seeded, "offline-settled-publication");
        // The runtime accepts the start and reports nothing.
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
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

        await settleGitPush(db, {
          pushId: row.id,
          outcome:
            outcome === "success"
              ? { state: "succeeded", headSha }
              : { state: "failed", error: "runtime did not report the push result" },
        });
        vi.mocked(isRuntimeConnected).mockReturnValue(false);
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
      expect(createGitProviderForProject).not.toHaveBeenCalled();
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

        reportPush(headSha);
        vi.mocked(createGitProviderForProject).mockReturnValue(providerForHead(headSha) as never);
        const row = await effect(db, seeded.taskId);
        await expect(
          runEffectSweep(db, {
            kinds: ["result_publish"],
            effectIds: [row.id],
            now: await effectRetryClock(db, { effectIds: [row.id] }),
          }),
        ).resolves.toMatchObject({ claimed: 1, completed: 1 });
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
        vi.mocked(sendRuntimeCommand).mockImplementation((...args) => {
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
        expect(createGitProviderForProject).not.toHaveBeenCalled();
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
      vi.mocked(createGitProviderForProject).mockReturnValue(provider as never);
      const row = await effect(db, seeded.taskId);
      const effectIds = [row.id];
      await runEffectSweep(db, { effectIds, now: await effectRetryClock(db, { effectIds }) });
      expect(await effect(db, seeded.taskId)).toMatchObject({
        state: "pending",
        resultPublishStage: "pr_lookup",
        resultPublishCallAttempts: 0,
      });
      expect(await runEffectSweep(db, { effectIds, now: new Date(0) })).toMatchObject({
        claimed: 0,
      });
      expect(provider.createPullRequest).toHaveBeenCalledTimes(1);
      await runEffectSweep(db, { effectIds, now: await effectRetryClock(db, { effectIds }) });
      expect(provider.createPullRequest).toHaveBeenCalledTimes(2);
      expect(provider.findPullRequests).toHaveBeenCalledTimes(2);
      expect(await effect(db, seeded.taskId)).toMatchObject({ state: "succeeded" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("creates and designates one exact PR, recording the push that fed it", async () => {
    const fixtureValue = await fixture(2172);
    const { db, pglite, seeded, headSha } = fixtureValue;
    const readyHook = vi.spyOn(prHooks, "onPullRequestReady");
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
      vi.mocked(createGitProviderForProject).mockReturnValue(provider as never);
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
        projectId: seeded.projectId,
        taskId: seeded.taskId,
        actor: { userId: seeded.userId },
        pullRequest: { headSha },
        created: true,
      });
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
        .select(projectRepoSelection())
        .from(projects)
        .where(eq(projects.id, seeded.projectId));
      if (!project?.repoUrl || !project.gitProvider || !project.defaultBranch)
        throw new Error("fixture project has no repository");
      const snapshot: AgentExecutionRepo = {
        kind: "git",
        projectId: project.id,
        effectiveRepoUrl: project.repoUrl,
        verifiedOwner: { provider: "github", forgeOrigin: "https://github.com", repositoryId: "7" },
        repoUrl: project.repoUrl,
        defaultBranch: project.defaultBranch,
        gitProvider: project.gitProvider,
        readOnly: false,
      };
      await db
        .update(agents)
        .set({ executionRepo: snapshot, executionProjectId: project.id })
        .where(eq(agents.id, seeded.coordinator.id));
      await submit(db, seeded, "publish-after-branch-edit");
      const [before] = await db.select().from(agents).where(eq(agents.id, seeded.coordinator.id));
      if (!before?.runtimeId) throw new Error("coordinator has no runtime");

      // The row write a Default branch edit makes; it leaves execution ownership intact.
      await db
        .update(projects)
        .set({ defaultBranch: `${project.defaultBranch}-renamed` })
        .where(eq(projects.id, project.id));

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
      vi.mocked(createGitProviderForProject).mockReturnValue({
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
      } as never);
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

  describe("CI events received before the PR artifact records the head", () => {
    async function projectRow(
      db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
      id: string,
    ) {
      const [project] = await db
        .select(projectRepoSelection())
        .from(projects)
        .where(eq(projects.id, id));
      if (!project) throw new Error("project missing");
      return project;
    }

    async function artifactsOf(
      db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
      taskId: string,
      type: "pr" | "branch-pushed",
    ) {
      // Newest first: a reused-mode task keeps its earlier PR row beside the published one.
      return db
        .select()
        .from(artifacts)
        .where(and(eq(artifacts.taskId, taskId), eq(artifacts.type, type)))
        .orderBy(desc(artifacts.createdAt), desc(artifacts.id));
    }

    it.each(["new", "reused"] as const)(
      "%s publication PR write arms CI in its transaction and rolls back with designation",
      async (mode) => {
        const { db, pglite, seeded, headSha } = await fixture(mode === "new" ? 2600 : 2601);
        try {
          await attachRuntime(db, seeded);
          const reusedId = ulid();
          if (mode === "reused")
            await db.insert(artifacts).values({
              id: reusedId,
              projectId: seeded.projectId,
              taskId: seeded.taskId,
              agentId: seeded.coordinator.id,
              type: "pr",
              title: "Earlier PR",
              prNumber: 95,
              prUrl: "https://github.com/o/r/pull/95",
              refData: { headBranch: "b1", headSha: "0".repeat(40) },
            });
          await submit(db, seeded, `ci-producer-${mode}`);
          cachedPush(headSha);
          const provider = providerForHead(headSha);
          const project = await projectRow(db, seeded.projectId);
          const readHead = () =>
            db.select().from(forgeCiHeadStates).where(eq(forgeCiHeadStates.headSha, headSha));
          expect(await readHead()).toEqual([]);
          let demandBeforeDesignation: Awaited<ReturnType<typeof readHead>> | undefined;
          provider.findPullRequests.mockImplementation(async () => {
            await handleCheckStarted(project, {
              branchRef: "b1",
              headSha,
              running: ["long-build"],
            });
            demandBeforeDesignation = await readHead();
            return [];
          });
          let inspected = false;
          expect(
            await runPublication(
              rollbackBeforeCommit(db, async (tx) => {
                const [pr] = await tx
                  .select()
                  .from(artifacts)
                  .where(and(eq(artifacts.taskId, seeded.taskId), eq(artifacts.type, "pr")))
                  .orderBy(desc(artifacts.createdAt), desc(artifacts.id));
                if (pr?.refData.headSha !== headSha || !deriveCiState(pr.refData).hasRunning)
                  return false;
                expect(pr.ciNextCheckAt).toBeNull();
                const heads = await tx
                  .select()
                  .from(forgeCiHeadStates)
                  .where(eq(forgeCiHeadStates.headSha, headSha));
                expect(heads).toHaveLength(1);
                expect(heads[0]?.dueAt).toBeInstanceOf(Date);
                expect(heads[0]?.prWitnesses.map((witness) => witness.prNumber)).toContain(
                  pr.prNumber,
                );
                expect(
                  await tx
                    .select()
                    .from(resultAttemptPublications)
                    .where(eq(resultAttemptPublications.taskId, seeded.taskId)),
                ).toHaveLength(1);
                inspected = true;
                return true;
              }),
              seeded.taskId,
            ),
          ).toEqual({ outcome: "retry_scheduled" });
          expect(inspected).toBe(true);
          expect(
            await db.select().from(forgeCiHeadStates).where(eq(forgeCiHeadStates.headSha, headSha)),
          ).toEqual(demandBeforeDesignation);
          expect(
            await db
              .select()
              .from(resultAttemptPublications)
              .where(eq(resultAttemptPublications.taskId, seeded.taskId)),
          ).toHaveLength(0);
          const [rolledBack] = await artifactsOf(db, seeded.taskId, "pr");
          if (mode === "new") expect(rolledBack).toBeUndefined();
          else
            expect(rolledBack).toMatchObject({
              id: reusedId,
              ciNextCheckAt: null,
              refData: { headSha: "0".repeat(40) },
            });
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    it.each(["new", "reused"] as const)(
      "moves a push pipeline start onto the %s PR artifact and arms aggregate CI demand",
      async (mode) => {
        const { db, pglite, seeded, headSha } = await fixture(mode === "new" ? 2299 : 2602);
        try {
          await attachRuntime(db, seeded);
          if (mode === "reused")
            await db.insert(artifacts).values({
              id: ulid(),
              projectId: seeded.projectId,
              taskId: seeded.taskId,
              agentId: seeded.coordinator.id,
              type: "pr",
              title: "Earlier PR",
              prNumber: 95,
              prUrl: "https://github.com/o/r/pull/95",
              refData: { headBranch: "b1", headSha: "0".repeat(40) },
            });
          await submit(db, seeded, "early-ci-start");
          cachedPush(headSha);
          const provider = providerForHead(headSha);
          const project = await projectRow(db, seeded.projectId);
          provider.findPullRequests.mockImplementation(async () => {
            // Pipeline Hook, then a Job Hook, both before any PR artifact exists.
            await handleCheckStarted(project, {
              branchRef: "b1",
              headSha,
              running: ["long-build"],
              progress: {
                pipelineId: 700,
                jobs: [{ key: "long-build", id: 1, name: "long-build", status: "queued" }],
              },
            });
            await handleGitLabJobProgress(project, {
              pipelineId: 700,
              job: {
                key: "long-build",
                id: 1,
                name: "long-build",
                status: "running",
                startedAt: "2026-10-18T08:00:00Z",
              },
            });
            return [];
          });
          const before = Date.now();
          expect(await runPublication(db, seeded.taskId)).toEqual({ outcome: "settled" });

          const [pr] = await artifactsOf(db, seeded.taskId, "pr");
          if (!pr) throw new Error("PR artifact missing");
          expect(deriveCiState(pr.refData).hasRunning).toBe(true);
          const [demand] = await db
            .select()
            .from(forgeCiHeadStates)
            .where(eq(forgeCiHeadStates.headSha, headSha));
          const deadline = must(demand?.dueAt, "publication CI deadline");
          expect(deadline.getTime()).toBeGreaterThanOrEqual(before + 30000);
          expect(deadline.getTime()).toBeLessThanOrEqual(Date.now() + 30000);
          expect(pr.refData.ciRun).toEqual({
            pipelineId: 700,
            jobs: {
              "long-build": {
                id: 1,
                name: "long-build",
                status: "running",
                startedAt: "2026-10-18T08:00:00Z",
              },
            },
          });
          const [pushed] = await artifactsOf(db, seeded.taskId, "branch-pushed");
          expect(Object.keys(pushed?.refData ?? {}).filter(isCiRefDataKey)).toEqual([]);
          expect(
            await maybeNotifyTaskReview(
              db,
              seeded.taskId,
              new Date(pr.createdAt.getTime() + 61_000),
            ),
          ).toBe(false);

          await handleMergeConflictResolved(project, {
            prNumber: pr.prNumber ?? 95,
          });
          await handleCheckCompleted(project, {
            branchRef: "b1",
            headSha,
            succeeded: ["long-build"],
            failed: [],
          });
          // Webhook green badges do not establish authoritative inventory readiness.
          const [task] = await db.select().from(tasks).where(eq(tasks.id, seeded.taskId));
          expect(task?.ciGreenNotifiedAt).toBeNull();
          expect(
            await maybeNotifyTaskReview(db, seeded.taskId, new Date(Date.now() + 120_000)),
          ).toBe(false);
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    it("moves a failed check onto a reused PR artifact that names an older head", async () => {
      const { db, pglite, seeded, headSha } = await fixture(2300);
      try {
        await attachRuntime(db, seeded);
        await db.insert(artifacts).values({
          id: ulid(),
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          agentId: seeded.coordinator.id,
          type: "pr",
          title: "Earlier cycle PR",
          prNumber: 95,
          prUrl: "https://github.com/o/r/pull/95",
          refData: { headBranch: "b1", headSha: "0".repeat(40), ci_build: "success" },
        });
        await submit(db, seeded, "early-ci-failure");
        cachedPush(headSha);
        const provider = providerForHead(headSha);
        const project = await projectRow(db, seeded.projectId);
        provider.findPullRequests.mockImplementation(async () => {
          await handleCheckCompleted(project, {
            branchRef: "b1",
            headSha,
            succeeded: [],
            failed: ["build"],
            errorByCheck: { build: "compile error" },
          });
          return [];
        });
        expect(await runPublication(db, seeded.taskId)).toEqual({ outcome: "settled" });

        const [pr] = await artifactsOf(db, seeded.taskId, "pr");
        expect(pr?.refData).toMatchObject({ headSha, ci_build: "failure" });
        expect(deriveCiState(pr?.refData ?? {}).hasFailure).toBe(true);
        expect(await maybeNotifyTaskReview(db, seeded.taskId, new Date(Date.now() + 120_000))).toBe(
          false,
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  it("resets a reused PR artifact to the published head before designation", async () => {
    const fixtureValue = await fixture(2173);
    const { db, pglite, seeded, headSha } = fixtureValue;
    try {
      await attachRuntime(db, seeded);
      const reusedId = ulid();
      await db.insert(artifacts).values({
        id: reusedId,
        projectId: seeded.projectId,
        taskId: seeded.taskId,
        agentId: seeded.coordinator.id,
        type: "pr",
        title: "Earlier cycle PR",
        prNumber: 52,
        prUrl: "https://github.com/o/r/pull/52",
        refData: {
          providerId: "provider-52",
          repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
          headBranch: "b1",
          headSha: "0".repeat(40),
          merge_conflict: "true",
          merge_conflict_err: "old conflict",
          ci_build: "success",
          ci_test: "failure",
          ci_test_err: "old failure",
        },
      });
      const result = await submit(db, seeded, "publish-reused-artifact");
      reportPush(headSha);
      vi.mocked(createGitProviderForProject).mockReturnValue({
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
      } as never);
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
        merge_conflict: "checking",
        mergeabilityEpisode: { headSha, checkingObserved: false },
      });
      expect(prs[0]?.refData).not.toHaveProperty("merge_conflict_err");
      expect(prs[0]?.mergeabilityNextCheckAt).not.toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // The provider list endpoint reports the pre-push head on the first lookup
  // after a push whose ack matched the frozen sha.
  it("looks once more when the provider still shows the pre-push head", async () => {
    const fixtureValue = await fixture(2182);
    const { db, pglite, seeded, headSha } = fixtureValue;
    const readyHook = vi.spyOn(prHooks, "onPullRequestReady");
    try {
      setResultPublishHeadLagRelookupMsForTests(10);
      await attachRuntime(db, seeded);
      const result = await submit(db, seeded, "publish-head-lag");
      reportPush(headSha);
      const pullRequest = (sha: string) => ({
        id: "provider-61",
        number: 61,
        state: "open" as const,
        webUrl: "https://gitlab.com/o/r/-/merge_requests/61",
        sourceRepositoryId: "7",
        targetRepositoryId: "7",
        mergeable: null,
        headBranch: "b1",
        headSha: sha,
        mergeCommitSha: null,
        targetBranch: "main",
        mergedAt: null,
      });
      const provider = {
        findPullRequests: vi
          .fn()
          .mockResolvedValueOnce([pullRequest("dfa5b73".padEnd(40, "0"))])
          .mockResolvedValueOnce([pullRequest(headSha)]),
        createPullRequest: vi.fn(),
      };
      vi.mocked(createGitProviderForProject).mockReturnValue(provider as never);
      const row = await effect(db, seeded.taskId);
      await expect(
        runEffectSweep(db, {
          kinds: ["result_publish"],
          effectIds: [row.id],
          now: await effectRetryClock(db, { effectIds: [row.id] }),
        }),
      ).resolves.toMatchObject({ claimed: 1, completed: 1, failed: 0 });
      expect(readyHook).toHaveBeenCalledOnce();
      expect(readyHook.mock.calls[0]?.[1]).toMatchObject({
        projectId: seeded.projectId,
        taskId: seeded.taskId,
        actor: { userId: seeded.userId },
        pullRequest: { headSha },
        created: false,
      });
      expect(provider.findPullRequests).toHaveBeenCalledTimes(2);
      expect(provider.createPullRequest).not.toHaveBeenCalled();
      expect(
        await loadResultPublicationView(db, {
          taskId: seeded.taskId,
          attemptId: result.attemptId,
        }),
      ).toMatchObject({ state: "designated", designation: { pullRequestNumber: 61 } });
      const failures = await db
        .select({ id: events.id })
        .from(events)
        .where(
          and(eq(events.taskId, seeded.taskId), eq(events.eventType, "ResultPublicationFailed")),
        );
      expect(failures).toEqual([]);
      const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, row.id));
      expect(settled).toMatchObject({ state: "succeeded", lastError: null });
    } finally {
      readyHook.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("fails closed when the head still differs after the second lookup", async () => {
    const fixtureValue = await fixture(2183);
    const { db, pglite, seeded, headSha } = fixtureValue;
    try {
      setResultPublishHeadLagRelookupMsForTests(10);
      await attachRuntime(db, seeded);
      const result = await submit(db, seeded, "publish-foreign-head");
      reportPush(headSha);
      const provider = {
        findPullRequests: vi.fn(() =>
          Promise.resolve([
            {
              id: "provider-62",
              number: 62,
              state: "open" as const,
              webUrl: "https://github.com/o/r/pull/62",
              sourceRepositoryId: "7",
              targetRepositoryId: "7",
              mergeable: null,
              headBranch: "b1",
              headSha: "f".repeat(40),
              mergeCommitSha: null,
              targetBranch: "main",
              mergedAt: null,
            },
          ]),
        ),
        createPullRequest: vi.fn(),
      };
      vi.mocked(createGitProviderForProject).mockReturnValue(provider as never);
      const row = await effect(db, seeded.taskId);
      await expect(
        runEffectSweep(db, {
          kinds: ["result_publish"],
          effectIds: [row.id],
          now: await effectRetryClock(db, { effectIds: [row.id] }),
        }),
      ).resolves.toMatchObject({ claimed: 1, failed: 1 });
      expect(provider.findPullRequests).toHaveBeenCalledTimes(2);
      expect(provider.createPullRequest).not.toHaveBeenCalled();
      expect(
        await loadResultPublicationView(db, {
          taskId: seeded.taskId,
          attemptId: result.attemptId,
        }),
      ).toMatchObject({
        state: "failed",
        retryable: true,
        failure: "provider pull request head does not match the frozen Result",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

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
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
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
      vi.mocked(createGitProviderForProject).mockReturnValue(provider as never);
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
        id: ulid(),
        projectId: seeded.projectId,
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
      vi.mocked(createGitProviderForProject).mockReturnValue(provider as never);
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
          .select({ defaultBranch: projects.defaultBranch })
          .from(projects)
          .where(eq(projects.id, seeded.projectId));
        const refusal = "branch b1 conflicts with origin/main in 1 path: README; push refused";
        const pushes: Parameters<typeof sendRuntimeCommand>[1][] = [];
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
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
        vi.mocked(createGitProviderForProject).mockReturnValue(provider as never);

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
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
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
      vi.mocked(createGitProviderForProject).mockReturnValue(provider as never);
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
      vi.mocked(createGitProviderForProject).mockReturnValue({
        findPullRequests: vi.fn(() => Promise.reject(new Error("provider unavailable"))),
      } as never);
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
        vi.mocked(prepareForgeRuntimeProvider).mockResolvedValueOnce({
          readCommitChecks: () =>
            Promise.resolve({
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
              settlements: [],
              failedJobs: [],
            }),
        } as never);
        await db.update(forgeCiHeadStates).set({ dueAt: new Date(0) });
        const job = createForgeCiHeadJob(db);
        const [claimed] = await job.claim(db, { limit: 1 });
        if (!claimed) throw new Error("CI read not armed");
        const outcome = await job.run(claimed);
        expect(outcome).toMatchObject({ next: null });
        await job.complete(claimed, outcome);
      };
      const outcomeTargets = async () =>
        (
          await db
            .select()
            .from(integrationInbox)
            .where(eq(integrationInbox.eventType, "github.ci"))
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
      vi.mocked(createGitProviderForProject).mockReturnValue({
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
      } as never);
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
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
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

  it("retries a deadline-settled publication with a new push id", async () => {
    const { db, pglite, seeded, headSha } = await fixture(2379);
    try {
      await attachRuntime(db, seeded);
      await submit(db, seeded, "deadline-publication");
      const provider = providerForHead(headSha);
      vi.mocked(sendRuntimeCommand).mockClear();
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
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
      await sweepGitPushDeadlines(db);
      await runPublication(db, seeded.taskId);
      expect(await effect(db, seeded.taskId)).toMatchObject({
        state: "pending",
        resultPublishPushSequence: 1,
      });
      reportPush(headSha);
      await runPublication(db, seeded.taskId);
      const rows = await db.select().from(gitPushRequests);
      expect(rows).toHaveLength(2);
      expect(new Set(rows.map((row) => row.id)).size).toBe(2);
      expect(rows.find((row) => row.id === first.id)?.state).toBe("failed");
      expect(rows.find((row) => row.id !== first.id)?.state).toBe("succeeded");
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(2);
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
        const credential = await resolveGitCredential(db, {
          projectId: seeded.projectId,
          op: "push",
          actor: null,
        });
        const userFence = await seedTestUserCredentialFence(db, seeded.userId);
        setGitCredentialResolverForTests(() =>
          Promise.resolve({ ...credential, principal: "user:link", userFence }),
        );
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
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
        await settleGitPush(db, {
          pushId: running.id,
          outcome: { state: "failed", error: "unauthorized", errorClass: "auth_rejected" },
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

  it.each([false, true])(
    "retries an auth-rejected publication with linked=%s under a fresh push id",
    async (linked) => {
      const { db, pglite, seeded, headSha } = await fixture(2377);
      try {
        await attachRuntime(db, seeded);
        const result = await submit(db, seeded, "expired-publication-token");
        const original = await resolveGitCredential(db, {
          projectId: seeded.projectId,
          op: "push",
          actor: null,
        });
        const replacement = await sealTestSecret(
          db,
          seeded.accountId,
          "fresh-publication-token",
          original.envelope.bind,
        );
        const userFence = linked ? await seedTestUserCredentialFence(db, seeded.userId) : null;
        const first = {
          ...original,
          userFence,
          principal: linked ? ("user:link" as const) : original.principal,
          expiresAt: new Date(Date.now() + 60_000),
        };
        const next = { ...first, envelope: replacement.envelope };
        const resolver = vi.fn(() => Promise.resolve(next)).mockResolvedValueOnce(first);
        setGitCredentialResolverForTests(resolver);
        const provider = providerForHead(headSha);
        let pushes = 0;
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          await args[6]?.(() => undefined);
          const id = args[4] ?? "command";
          if (args[1].type === "GitPush") {
            pushes += 1;
            await settleGitPush(db, {
              pushId: id,
              outcome:
                pushes === 1
                  ? { state: "failed", error: "forge rejected token", errorClass: "auth_rejected" }
                  : { state: "succeeded", headSha },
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
        await runPublication(db, seeded.taskId);
        const initialPushes = await db
          .select()
          .from(gitPushRequests)
          .where(eq(gitPushRequests.taskId, seeded.taskId));
        const failed = initialPushes.find((row) => row.credentialReissueOf === null);
        expect(failed).toMatchObject({
          origin: "publication",
          state: "failed",
          errorClass: "credential_expired",
          command: { gitToken: first.envelope },
        });
        await runPublication(db, seeded.taskId);
        const rows = await db
          .select()
          .from(gitPushRequests)
          .where(eq(gitPushRequests.taskId, seeded.taskId));
        expect(rows).toHaveLength(2);
        expect(rows.find((row) => row.state === "succeeded")?.credentialReissueOf).toBe(
          linked ? failed?.id : null,
        );
        expect(rows.find((row) => row.state === "succeeded")).toMatchObject({
          headSha,
          command: { gitToken: next.envelope },
        });
        expect(new Set(rows.map((row) => row.id)).size).toBe(2);
        expect(resolver).toHaveBeenCalledTimes(2);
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

  it.each(["permission_denied", "credential_rejected", "credential_reissue_exhausted"] as const)(
    "stops only the publication refused with %s, explains the fix and retries under a fresh push",
    async (refusal) => {
      const { db, pglite, seeded, headSha } = await fixture(2381);
      try {
        await attachRuntime(db, seeded);
        const result = await submit(db, seeded, `access-refusal-${refusal}`);
        const original = await resolveGitCredential(db, {
          projectId: seeded.projectId,
          op: "push",
          actor: null,
        });
        const reconnected = await sealTestSecret(
          db,
          seeded.accountId,
          "reconnected-publication-token",
          original.envelope.bind,
        );
        const linked = refusal === "credential_reissue_exhausted";
        const userFence = linked ? await seedTestUserCredentialFence(db, seeded.userId) : null;
        const first = {
          ...original,
          userFence,
          principal: linked ? ("user:link" as const) : original.principal,
          expiresAt: null,
        };
        let current = first;
        setGitCredentialResolverForTests(() => Promise.resolve(current));
        const provider = providerForHead(headSha);
        let refusing = true;
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          await args[6]?.(() => undefined);
          const id = args[4] ?? "command";
          if (args[1].type === "GitPush") {
            await settleGitPush(db, {
              pushId: id,
              outcome: !refusing
                ? { state: "succeeded", headSha }
                : refusal === "permission_denied"
                  ? {
                      state: "failed",
                      error:
                        "git command failed: the personal access token cannot update .github/workflows: grant workflow scope for a classic PAT or Workflows write for a fine-grained PAT, reconnect it, then retry the push.",
                      errorClass: "permission_denied",
                    }
                  : { state: "failed", error: "forge rejected token", errorClass: "auth_rejected" },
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
        // A member watches the task while publication is refused.
        const socket = new MockWebSocket();
        registerUiTaskSubscriber(seeded.taskId, asWs(socket), "verbose", {
          membershipId: seeded.membershipId,
          accountId: seeded.accountId,
          userId: seeded.userId,
          projectId: seeded.projectId,
        });
        await runPublication(db, seeded.taskId);
        // A linked token gets its one automatic replacement, which is refused too.
        if (linked) await runPublication(db, seeded.taskId);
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
        current = { ...first, envelope: reconnected.envelope };
        refusing = false;
        await retryResultPublication(db, {
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          resultId: result.resultId,
          attemptId: result.attemptId,
        });
        await runPublication(db, seeded.taskId);
        const rows = await db
          .select()
          .from(gitPushRequests)
          .where(eq(gitPushRequests.taskId, seeded.taskId));
        const succeeded = rows.find((row) => row.state === "succeeded");
        expect(succeeded).toMatchObject({ headSha, command: { gitToken: reconnected.envelope } });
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

  it("reconciles ambiguous creation against the exact submitted head", async () => {
    const fixtureValue = await fixture(2174);
    const { db, pglite, seeded, headSha } = fixtureValue;
    try {
      await attachRuntime(db, seeded);
      const result = await submit(db, seeded, "ambiguous-create");
      const commandIds: string[] = [];
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        commandIds.push(String(args[4]));
        await settleGitPush(getDb(), {
          pushId: String(args[4]),
          outcome: { state: "succeeded", headSha },
        });
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: String(args[4]),
          accepted: true,
          result: { pushId: String(args[4]), started: true },
        };
      });
      let remoteCreated = false;
      let postCreateLookups = 0;
      const provider = {
        findPullRequests: vi.fn(() => {
          if (!remoteCreated) return Promise.resolve([]);
          postCreateLookups += 1;
          return Promise.resolve(
            postCreateLookups <= 2
              ? []
              : [
                  {
                    id: "provider-52",
                    number: 52,
                    state: "open" as const,
                    webUrl: "https://github.com/o/r/pull/52",
                    targetBranch: "main",
                    sourceRepositoryId: "7",
                    targetRepositoryId: "7",
                    mergeable: null,
                    headBranch: "b1",
                    headSha,
                    mergeCommitSha: null,
                  },
                ],
          );
        }),
        createPullRequest: vi.fn(() => {
          remoteCreated = true;
          return Promise.reject(new GitProviderError("create response lost", null, "ambiguous"));
        }),
      };
      vi.mocked(createGitProviderForProject).mockReturnValue(provider as never);
      const row = await effect(db, seeded.taskId);
      await runEffectSweep(db, {
        kinds: ["result_publish"],
        effectIds: [row.id],
        now: await effectRetryClock(db, { effectIds: [row.id] }),
      });
      expect((await resolveTaskState(db, seeded.taskId))?.deliverableReviewOwner).toEqual({
        kind: "result_attempt",
        id: result.attemptId,
      });
      for (let retry = 0; retry < 3; retry += 1) {
        await db
          .update(taskEffects)
          .set({ availableAt: new Date(0) })
          .where(eq(taskEffects.id, row.id));
        await expect(
          runEffectSweep(db, {
            kinds: ["result_publish"],
            effectIds: [row.id],
            now: await effectRetryClock(db, { effectIds: [row.id] }),
          }),
        ).resolves.toMatchObject(
          retry < 2 ? { claimed: 1, failed: 1 } : { claimed: 1, completed: 1 },
        );
        expect((await resolveTaskState(db, seeded.taskId))?.deliverableReviewOwner).toEqual({
          kind: "result_attempt",
          id: result.attemptId,
        });
        if (retry < 2) {
          expect(
            await db
              .select()
              .from(resultAttemptPublications)
              .where(eq(resultAttemptPublications.attemptId, result.attemptId)),
          ).toHaveLength(0);
        }
      }
      expect(provider.createPullRequest).toHaveBeenCalledOnce();
      expect(provider.findPullRequests).toHaveBeenCalledTimes(4);
      expect(new Set(commandIds).size).toBe(1);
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
      await expect(handleResultPublishEffect(stale.db, leased)).resolves.toEqual({
        outcome: "settled",
      });
      expect(await effect(stale.db, stale.seeded.taskId)).toMatchObject({
        state: "dead",
        lastError: "Result publication owner is stale",
        failureNotice: { reason: "Result publication owner is stale" },
      });
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      expect(createGitProviderForProject).not.toHaveBeenCalled();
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
      id: ulid(),
      projectId: seeded.projectId,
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
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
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
      vi.mocked(createGitProviderForProject).mockReturnValue(provider as never);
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
