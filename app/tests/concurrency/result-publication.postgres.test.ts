import { seedCompletedResultPublication } from "../helpers/completed-result-publication";
import { gitPushRequests } from "@/server/db/schema";
import { RowLockBusyError } from "@/server/db/row-lock-busy";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import {
  installAgentErrorAudit,
  contentionAccounting,
  contentionRetryTime,
} from "../helpers/postgres-task-state";
import { must, waitFor } from "../helpers/assert";
import { heldDelivery, holdLocks } from "../helpers/postgres-lock-probes";
import {
  fixturePublicationStatus,
  publicationCommandKind,
  publicationForge,
} from "../helpers/publication-forge";
import { sealTestSecret } from "../helpers/secrets";
import { lockAccountDeletionAuthority } from "@/server/db/account-deletion-authority";
import { lockProjectCoverage, requireRemoteSelection } from "@/server/git/remote-connection";
import { prepareRemoteCredential } from "@/server/git/remote-credentials";
import { assertSelectedRemoteBranchRules } from "@/server/git/remote-branch-rules";
import { SignedCommitsRequiredError } from "@/server/git/errors";
import { replaceVerifiedPatSlot, setGitPatAccess } from "@/server/git/pat-lifecycle";
import { CommandAckLostError } from "@/server/runtime/command-errors";
import { contentionRetryClock } from "@/server/db/retry";
import {
  PublicationStartPending,
  retryResultPublication,
} from "@/server/engine/results/publication";
import { pinnedKey } from "@/server/engine/results/pinned-pr-key";
import { collectResultItems } from "@/server/engine/results/items";
import { resolveResultPolicy } from "@/server/engine/results/policy";
import { mcpSetTaskProgress } from "@/server/engine/goal-tools";
import { resolveTaskState } from "@/server/task-state/resolve";
import { GoalDocumentPublicationConflictError } from "@/server/engine/results/goal-document-publication";
import { recordGoalDocumentReviewConflictAfterRollback } from "@/server/engine/results/review";
import { formatDocumentRevisionRef } from "@/lib/unc-ref";
import { applyResultDocumentProposalsInTransaction } from "@/server/engine/results/document-application";
import {
  completeEffect,
  killEffect,
  lockActiveEffectLeaseForCommit,
} from "@/server/task-state/effects/lease";
import { seedSubmittedResult } from "../helpers/result-fixtures";
import { createHash } from "node:crypto";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { isJsonObject } from "@/lib/json-value";
import { splitMarkdownBlocks } from "@/lib/markdown-merge";
import { parseDocumentTaskRefSource } from "@/lib/unc-ref";
import { getTaskEntityStore } from "@/server/process-task-entity-store";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { createDocumentAsHuman, saveDocumentAsHuman } from "@/server/engine/documents";
import { grantDocumentAttachmentAsHuman } from "@/server/engine/document-attachments";
import {
  documentProposalMutationCommand,
  updateDocumentProposal,
} from "@/server/engine/document-proposals";
import {
  resolveDocumentGoalContext,
  stageProposalsAtGoalInTransaction,
} from "@/server/engine/goal-document-staging";
import { assertGoalDocumentsSettledForSuccess } from "@/server/engine/goal-document-terminal";
import { acceptResultAttempt, requestResultChangesAs } from "@/server/engine/results/review";
import { commitResultSubmission } from "@/server/engine/results/submission";
import {
  prepareProviderResultDocumentApplicationInTransaction,
  executeProviderResultDocumentApplication,
  handleResultDocumentApplyEffect,
} from "@/server/engine/results/provider-document-application";
import { EFFECT_INTENT_SPECS } from "@/server/task-state/effects/intents";
import { mutateEditableSlackCanvas } from "@/server/integrations/slack/canvas-mutation-service";
import type { ProviderDocumentResult } from "@/server/integrations/provider-registry";
import { buildMcpSession } from "../helpers/fixtures";
import {
  acceptAndMergeResult,
  handleResultMemberMergeEffect,
} from "@/server/engine/results/member-merge";
import { deferredPostCommitWork } from "@/server/task-state/effects/deferred-dispatch";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { expireLease } from "../helpers/postgres-task-state";
import { seedProviderProposal } from "../helpers/provider-proposal-fixtures";
import { seedSlackIntegration } from "../helpers/slack";
import { updateTaskPolicy } from "../helpers/fixtures";
import { acceptRuntimeCommand, runSendBoundary } from "../helpers/runtime-command-mocks";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { and, eq, inArray, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import {
  agents,
  credentialAccounts,
  documents,
  events,
  forgeSelfOperations,
  gitReviewRequests,
  projectBranchRules,
  projectGitRemotes,
  resultMemberMergeCommands,
  documentProposals,
  documentRevisions,
  goalDocumentHeads,
  integrationActionReceipts,
  resultAttempts,
  resultReviews,
  resultItems,
  artifacts,
  resultAttemptPublications,
  runtimes,
  taskEffects,
  projects,
  taskResults,
  tasks,
} from "@/server/db/schema";
import { submitResult } from "@/server/engine/results/service";
import {
  insertGitPushRequest,
  settleGitPush,
  startCoordinatorPush,
} from "@/server/engine/git-push-requests";
import { setLandingHoldForE2e } from "@/server/engine/results/publication-e2e-hold";
import { retireProjectRemote } from "@/server/git/project-remotes";
import { seedVerifiedGitCoordinator } from "../helpers/verified-git-execution";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import {
  authorityForRuntime,
  localReadySessions,
  registerStubRuntimeSocket,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import { claimEffects } from "@/server/task-state/effects/claim";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { sweepExpiredLeases } from "@/server/task-state/effects/recovery";
import { recomputeTaskEntityFields } from "@/server/task-state/entity-recompute";
import { effectRetryClock } from "../helpers/effect-retry-clock";
import { useFakeContentionClock } from "../helpers/contention-clock";
import type { AppDb } from "@/server/db/client";
import { scaffoldTask } from "../helpers/fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import {
  barrier,
  gateBeforeCommit,
  createPostgresTestEnv,
  describePostgres,
  instrumentPostgresPool,
  rolledBackSkip,
  runPostgresCleanup,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { flushBackgroundWork } from "@/server/engine/background";
import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";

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

describePostgres("exact Result publication under real concurrency", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let worker1: PostgresSession;
  let worker2: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "result_publish", schema: { kind: "app" } });
    [seeder, worker1, worker2] = await Promise.all([
      env.session("seeder"),
      env.session("publisher-1"),
      env.session("publisher-2"),
    ]);
  }, 180_000);

  afterAll(async () => {
    resetRuntimeConnectionsForTests();
    await env.destroy();
  });

  const busyPublicationCases = ["retry", "supersede", "retire remote", "released hold"] as const;
  const runtimeCapabilities = ["pinned-publication-v1", "repository-bound-reads-v1"] as const;

  /** A task whose connected coordinator is ready to submit a Result from its own branch. */
  async function publishable(
    options: { accountId?: string; userId?: string; branch?: string } = {},
  ) {
    const { branch: named, ...owner } = options;
    const s = await scaffoldTask(seeder.db, {
      withWorker: false,
      coordinatorState: "working",
      ...owner,
    });
    await seedVerifiedGitCoordinator(seeder.db, s);
    const branch = named ?? `publication-${s.taskId.toLowerCase()}`;
    const [pinnedTask] = await seeder.db
      .select({ remoteId: tasks.remoteId })
      .from(tasks)
      .where(eq(tasks.id, s.taskId));
    if (!pinnedTask?.remoteId) throw new Error("Missing pinned repository");
    const remote = { accountId: s.accountId, projectId: s.projectId, id: pinnedTask.remoteId };
    await updateTaskPolicy(seeder.db, s.taskId, {
      deliveryCode: "required",
      resultRequirement: "required",
      validationEffort: "off",
    });
    const recordHead = async (headSha: string) =>
      seeder.db.insert(artifacts).values({
        ...(await allocateProjectArtifactSerial(seeder.db, s.taskId)),
        id: ulid(),
        taskId: s.taskId,
        agentId: s.coordinator.id,
        type: "commit",
        title: "Frozen push head",
        refData: { sha: headSha, branch, message: "Frozen push head" },
      });
    const headSha = "a".repeat(40);
    await recordHead(headSha);
    const { runtimeId } = await createTestRuntime(seeder.db, {
      accountId: s.accountId,
    });
    const authority = registerStubRuntimeSocket(runtimeId, [...runtimeCapabilities]);
    const { authorityForRuntime: currentAuthority } = await vi.importActual<
      typeof import("@/server/runtime/connection")
    >("@/server/runtime/connection");
    vi.mocked(authorityForRuntime).mockImplementation(currentAuthority);
    await connectTestRuntime(seeder.db, runtimeId, { session: authority });
    await seeder.db
      .update(agents)
      .set({ runtimeId, branchName: branch, turnIncarnationId: crypto.randomUUID() })
      .where(eq(agents.id, s.coordinator.id));
    const submit = (summary: string) =>
      deferredPostCommitWork.run([], () =>
        submitResult(
          seeder.db,
          {
            taskId: s.taskId,
            projectId: s.projectId,
            coordinatorAgentId: s.coordinator.id,
            executionGeneration: 0,
          },
          { commandId: ulid(), summary, include: [] },
        ),
      );
    const publicationFor = async (attemptId: string) => {
      const [effect] = await seeder.db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, s.taskId),
            eq(taskEffects.effectKind, "result_publish"),
            eq(taskEffects.target, attemptId),
          ),
        );
      if (!effect) throw new Error("missing publication");
      return effect;
    };
    return { ...s, branch, headSha, remote, runtimeId, recordHead, submit, publicationFor };
  }

  it.each(busyPublicationCases)("handles busy publication %s", async (next) => {
    const s = await publishable();
    const { remote, submit, publicationFor } = s;
    const forge = publicationForge(s);
    const holder = await env.session("publication push holder");
    const worker = await env.session("publication push worker");
    const observed = instrumentPostgresPool(worker.db.$client);
    const audit = await installAgentErrorAudit(seeder, s.taskId, s.coordinator.id);
    let pushId: string | undefined;
    let frozen: (typeof gitPushRequests.$inferSelect)["command"] = null;
    const releaseRetirement = barrier();
    let retiring: Promise<void> | undefined;
    let locked = false;
    const sentIds: string[] = [];
    let unsent: UnsentDispatchContentionError | undefined;
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      if (args[1].type === "GitPush" && !locked) {
        pushId = String(args[4]);
        const [row] = await seeder.db
          .select()
          .from(gitPushRequests)
          .where(eq(gitPushRequests.id, pushId));
        if (!row) throw new Error("missing frozen push");
        frozen = row.command;
        if (next === "retire remote") {
          const gated = gateBeforeCommit(holder);
          retiring = gated.db.transaction(async (tx) => {
            await tx.execute(
              sql`SELECT id FROM projects WHERE id = ${s.projectId} FOR NO KEY UPDATE`,
            );
            await retireProjectRemote(tx, remote, "retiring");
          });
          void retiring.catch(() => {
            gated.release();
          });
          await Promise.race([gated.entered, retiring]);
          void releaseRetirement.wait.then(() => {
            gated.release();
          });
        } else {
          await holder.query("BEGIN");
          await holder.query("SELECT id FROM tasks WHERE id=$1 FOR UPDATE", [s.taskId]);
        }
        locked = true;
      }
      try {
        await runSendBoundary(args);
      } catch (error) {
        if (args[1].type === "GitPush" && error instanceof UnsentDispatchContentionError)
          unsent = error;
        throw error;
      }
      if (args[1].type === "GitPush") {
        sentIds.push(String(args[4]));
        await expect(
          settleGitPush(seeder.db, {
            pushId: args[1].pushId,
            runtimeId: args[0],
            authenticatedReport: { branch: args[1].branch },
            outcome: { state: "succeeded", headSha: s.headSha },
          }),
        ).resolves.toMatchObject({ settled: true });
      }
      return forge(args);
    });
    let sweep: ReturnType<typeof runEffectSweep> | undefined;
    try {
      const first = await submit("Unsent push contention");
      const effect = await publicationFor(first.attemptId);
      const baseline = await contentionAccounting(seeder, effect.id, s.coordinator.id);
      if (next === "released hold") {
        vi.stubEnv("E2E_DB", "postgres");
        setLandingHoldForE2e(s.taskId, true, "beforeSend");
      }
      observed.start();
      sweep = runEffectSweep(worker.db, { effectIds: [effect.id] });
      const drained = Promise.allSettled([sweep]);
      if (next === "released hold") {
        const heldId = await waitFor(() => setLandingHoldForE2e(s.taskId, true, "beforeSend"), {
          message: "Publication never reached the send hold",
        });
        expect(sentIds).toEqual([]);
        setLandingHoldForE2e(s.taskId, false, "beforeSend");
        // The send skips the busy task row, rolls back and tries again.
        await waitFor(
          () => rolledBackSkip(observed.queries, (sql) => sql.includes(`from "tasks"`)),
          { message: "Released GitPush never met the busy task row" },
        );
        expect(sentIds).toEqual([]);
        await holder.query("ROLLBACK");
        expect(await sweep).toMatchObject({ claimed: 1, failed: 0 });
        expect(unsent).toBeUndefined();
        expect(pushId).toBe(heldId);
        expect(sentIds).toEqual([heldId]);
        const [push] = await seeder.db
          .select()
          .from(gitPushRequests)
          .where(eq(gitPushRequests.id, heldId));
        expect(push).toMatchObject({ state: "succeeded", command: frozen, sendAttempts: 1 });
        await audit.assertClean(env);
        return;
      }
      const denied = await waitFor(() => unsent, {
        message: "GitPush never certified an unsent busy claim",
      });
      expect(denied.cause).toBeInstanceOf(RowLockBusyError);
      const projectEdit = next === "retire remote";
      expect(denied.cause).toMatchObject({
        code: "55P03",
        site: projectEdit ? "project row" : "repository runtime task",
      });
      const claimTable = projectEdit ? "projects" : "tasks";
      expect(
        rolledBackSkip(observed.queries, (sql) => sql.includes(`from "${claimTable}"`)),
      ).toBeDefined();
      expect(observed.queries.filter((q) => q.errorCode !== undefined)).toEqual([]);
      expect(sentIds).toEqual([]);
      // Release only after witnessing the rollback of the skipped claim.
      if (projectEdit) {
        releaseRetirement.release();
        await retiring;
      } else await holder.query("ROLLBACK");
      expect(await sweep).toMatchObject({ claimed: 1, failed: 0 });
      await drained;
      if (!pushId) throw new Error("missing publication push identity");
      const [push] = await seeder.db
        .select()
        .from(gitPushRequests)
        .where(eq(gitPushRequests.id, pushId));
      expect(push).toMatchObject({ state: "dispatching", command: frozen, sendAttempts: 0 });
      const [pending] = await seeder.db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, effect.id));
      expect(pending).toMatchObject({
        state: "pending",
        resultPublishPushSequence: effect.resultPublishPushSequence,
      });
      expect(pending?.availableAt.getTime()).toBeGreaterThan(effect.availableAt.getTime());
      expect(await contentionAccounting(seeder, effect.id, s.coordinator.id)).toEqual(baseline);
      await audit.assertClean(env);
      let replacementEffect: typeof effect | undefined;
      if (next === "supersede") {
        await requestResultChangesAs(
          seeder.db,
          {
            actor: { kind: "user", id: s.userId },
            taskId: s.taskId,
            resultId: first.resultId,
            attemptId: first.attemptId,
            commandId: ulid(),
            feedback: "Revise the Result before publishing",
          },
          { feedback: "none" },
        );
        s.headSha = "b".repeat(40);
        await s.recordHead(s.headSha);
        const replacement = await submit("Revised Result");
        expect(replacement.attemptId).not.toBe(first.attemptId);
        replacementEffect = await publicationFor(replacement.attemptId);
      }

      await runEffectSweep(worker.db, {
        effectIds: [effect.id],
        now: await contentionRetryTime(seeder, effect.id),
      });
      const [done] = await seeder.db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, effect.id));
      const [pushed] = await seeder.db
        .select()
        .from(gitPushRequests)
        .where(eq(gitPushRequests.id, pushId));
      if (projectEdit) {
        const [result] = await seeder.db
          .select({ attemptId: taskResults.currentAttemptId })
          .from(taskResults)
          .where(eq(taskResults.id, first.resultId));
        expect(result?.attemptId).toBe(first.attemptId);
        expect(done?.state).toBe("dead");
        expect(pushed).toMatchObject({ state: "failed", command: frozen, sendAttempts: 0 });
        expect(sentIds).toEqual([]);
        const manualPushId = ulid();
        expect(
          await startCoordinatorPush(seeder.db, {
            taskId: s.taskId,
            pushId: manualPushId,
            origin: "manual",
          }),
        ).toMatchObject({ started: false });
        const [manualPush] = await seeder.db
          .select()
          .from(gitPushRequests)
          .where(eq(gitPushRequests.id, manualPushId));
        expect(manualPush).toBeUndefined();
        // The remote retirement invalidates this still-current Result's
        // publication. Only the contention itself must be silent.
        const failures = await seeder.db
          .select({ payload: events.payload })
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "ResultPublicationFailed")));
        expect(failures).toHaveLength(1);
        expect(failures[0]?.payload).toMatchObject({ attemptId: first.attemptId });
      } else if (replacementEffect) {
        expect(done?.state).toBe("dead");
        expect(pushed).toMatchObject({ state: "failed", command: frozen, sendAttempts: 0 });
        expect(sentIds).toEqual([]);
        await runEffectSweep(worker.db, { effectIds: [replacementEffect.id] });
        const replacement = await publicationFor(replacementEffect.target);
        expect({ state: replacement.state, error: replacement.lastError }).toEqual({
          state: "succeeded",
          error: null,
        });
        const [replacementPush] = await seeder.db
          .select()
          .from(gitPushRequests)
          .where(eq(gitPushRequests.ownerEffectId, replacementEffect.id));
        expect(replacementPush).toMatchObject({
          state: "succeeded",
          sendAttempts: 1,
          headSha: s.headSha,
        });
        expect(sentIds).toEqual([replacementPush?.id]);
      } else {
        expect(done?.state).toBe("succeeded");
        expect(pushed).toMatchObject({ state: "succeeded", command: frozen, sendAttempts: 1 });
        expect(sentIds).toEqual([pushId]);
      }
      if (!projectEdit) await audit.assertClean(env);
      expect(observed.queries.filter((q) => q.errorCode !== undefined)).toEqual([]);
    } finally {
      if (next === "released hold") {
        setLandingHoldForE2e(s.taskId, false, "beforeSend");
        vi.unstubAllEnvs();
      }
      releaseRetirement.release();
      await Promise.allSettled([retiring]);
      await holder.query("ROLLBACK");
      await Promise.allSettled([sweep]);
      observed.restore();
      await audit.drop();
      await Promise.all([worker.end(), holder.end()]);
    }
  });

  type Publishable = Awaited<ReturnType<typeof publishable>>;
  /**
   * Run the real send fences and accept every publication command. `sent` lists what left a fence;
   * `around` wraps a send; `inFence` runs as the frame goes out, with the fence still open.
   */
  function acceptPublication(
    p: Publishable,
    {
      around = (_kind, send) => send(),
      inFence,
    }: {
      around?: (kind: string, send: () => Promise<void>) => Promise<void>;
      inFence?: (kind: string) => void;
    } = {},
  ) {
    const sent: string[] = [];
    const forge = publicationForge(p);
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const [runtimeId, command] = args;
      const kind = publicationCommandKind(args);
      await around(kind, () =>
        runSendBoundary(args, () => {
          sent.push(kind);
          inFence?.(kind);
        }),
      );
      if (command.type === "GitPush")
        await settleGitPush(seeder.db, {
          pushId: command.pushId,
          runtimeId,
          authenticatedReport: { branch: command.branch },
          outcome: { state: "succeeded", headSha: p.headSha },
        });
      return forge(args);
    });
    return sent;
  }
  const publishOnce = ["GitPush", "findPullRequests", "createPullRequest", "getPullRequest"];
  const publicationSends = (sent: string[]) => sent.filter((kind) => publishOnce.includes(kind));
  const coverageOf = ({ remote }: Publishable) => ({
    accountId: remote.accountId,
    projectId: remote.projectId,
    remoteId: remote.id,
  });
  const heldAccount = (session: PostgresSession, accountId: string) =>
    holdLocks(session, (tx) => lockAccountDeletionAuthority(tx, accountId, "update"));
  async function publicationFailures(p: Publishable) {
    return seeder.db
      .select({ payload: events.payload })
      .from(events)
      .where(and(eq(events.taskId, p.taskId), eq(events.eventType, "ResultPublicationFailed")));
  }

  it("publishes a push and its pull request while deliveries and a forge job hold the account", async () => {
    const p = await publishable();
    const sent = acceptPublication(p);
    const { attemptId } = await p.submit("Published under webhook load");
    const effect = await p.publicationFor(attemptId);
    const [one, two, job, worker] = await Promise.all([
      env.session("delivery one"),
      env.session("delivery two"),
      env.session("forge job"),
      env.session("loaded publisher"),
    ]);
    const observed = instrumentPostgresPool(worker.db.$client);
    const holders = [
      heldDelivery(one, coverageOf(p)),
      heldDelivery(two, coverageOf(p)),
      holdLocks(job, (tx) => lockProjectCoverage(tx, p.accountId, [p.projectId])),
    ];
    try {
      await Promise.all(holders.map((holder) => holder.ready));
      observed.start();
      expect(await runEffectSweep(worker.db, { effectIds: [effect.id] })).toMatchObject({
        claimed: 1,
        completed: 1,
      });
      expect(observed.queries.filter((q) => q.errorCode !== undefined)).toEqual([]);
      expect(publicationSends(sent)).toEqual(publishOnce);
      expect(await p.publicationFor(attemptId)).toMatchObject({
        state: "succeeded",
        lastError: null,
      });
    } finally {
      await Promise.all(holders.map((holder) => holder.end()));
      observed.restore();
      await Promise.all([one, two, job, worker].map((session) => session.end()));
    }
  });

  /**
   * A handle that stops around a transaction the test points at: `inFence` keeps the one that
   * sends `kind` open, `betweenFences` waits after the next commit.
   */
  function stoppable(session: PostgresSession, kind: string) {
    const reached = barrier();
    const release = barrier();
    let stopAt: "open" | "committed" | undefined;
    const stop = async (at: typeof stopAt) => {
      if (stopAt !== at) return;
      stopAt = undefined;
      reached.release();
      await release.wait;
    };
    const db = new Proxy(session.db, {
      get(source, property, receiver): AppDb[keyof AppDb] {
        if (property !== "transaction")
          return Reflect.get(source, property, receiver) as AppDb[keyof AppDb];
        return async <T>(body: (tx: never) => Promise<T>): Promise<T> => {
          const result = await session.db.transaction(async (tx) => {
            const value = await body(tx as never);
            await stop("open");
            return value;
          });
          await stop("committed");
          return result;
        };
      },
    }) as AppDb;
    return {
      db,
      inFence: (sent: string) => {
        if (sent === kind) stopAt = "open";
      },
      betweenFences: () => {
        stopAt = "committed";
      },
      reached: reached.wait,
      release: () => {
        release.release();
      },
    };
  }

  it.each([
    "the push",
    "the pull request lookup",
    "the pull request reservation",
    "the send of a reserved pull request",
  ] as const)(
    "waits uncharged while the account is held from %s on, then publishes one pull request",
    async (from) => {
      const kind = {
        "the push": "GitPush",
        "the pull request lookup": "findPullRequests",
        "the pull request reservation": "createPullRequest",
        "the send of a reserved pull request": "createPullRequest",
      }[from];
      const p = await publishable();
      const holder = await env.session("exclusive account holder");
      const worker = await env.session("bounded publisher");
      const stop = stoppable(worker, kind);
      let held: ReturnType<typeof holdLocks> | undefined;
      const hold = () => (held ??= heldAccount(holder, p.accountId)).ready;
      const sent = acceptPublication(p, {
        around: async (sending, send) => {
          if (sending !== kind || held) return send();
          if (from !== "the send of a reserved pull request") {
            await hold();
            return send();
          }
          stop.betweenFences();
          const reserved = stop.reached.then(hold).finally(stop.release);
          await Promise.all([send(), reserved]);
        },
      });
      const { attemptId } = await p.submit("Busy account");
      const effect = await p.publicationFor(attemptId);
      const observed = instrumentPostgresPool(worker.db.$client);
      const audit = await installAgentErrorAudit(seeder, p.taskId, p.coordinator.id);
      const clock = useFakeContentionClock();
      const baseline = await contentionAccounting(seeder, effect.id, p.coordinator.id);
      try {
        observed.start();
        // The holder outlives the whole run: only a bounded wait lets it return.
        expect(await runEffectSweep(stop.db, { effectIds: [effect.id] })).toMatchObject({
          claimed: 1,
          failed: 0,
          ambiguous: 0,
        });
        expect(held).toBeDefined();
        expect(sent).not.toContain(kind);
        // A push does not wait at all, everything after it gives up after one limited wait.
        expect(observed.queries.flatMap((q) => q.errorCode ?? [])).toEqual(["55P03"]);
        expect(await p.publicationFor(attemptId)).toMatchObject({
          state: "pending",
          lastError: null,
        });
        expect(await contentionAccounting(seeder, effect.id, p.coordinator.id)).toEqual(baseline);
        expect(await publicationFailures(p)).toEqual([]);
        await held?.end();

        await runEffectSweep(worker.db, {
          effectIds: [effect.id],
          now: await contentionRetryTime(seeder, effect.id),
        });
        expect(await p.publicationFor(attemptId)).toMatchObject({
          state: "succeeded",
          lastError: null,
        });
        expect(sent.filter((command) => command === "GitPush")).toHaveLength(1);
        expect(sent.filter((command) => command === "createPullRequest")).toHaveLength(1);
        await audit.assertClean(env);
      } finally {
        await held?.end();
        clock.restore();
        observed.restore();
        await audit.drop();
        await Promise.all([holder.end(), worker.end()]);
      }
    },
  );

  it("publishes although the account stays busy through the optional reviewer request", async () => {
    const p = await publishable();
    const { anchor } = await requireRemoteSelection(seeder.db, coverageOf(p));
    await seeder.db.insert(credentialAccounts).values({
      id: ulid(),
      userId: p.userId,
      providerId: "github",
      accountId: "123",
      forgeLogin: "reviewer",
    });
    await seeder.db
      .update(projectGitRemotes)
      .set({
        forgeAutomation: {
          provider: "github",
          host: "github.com",
          repositoryId: must(anchor.forgeRepoId, "fixture repository"),
          connectionKey: `${anchor.kind}:${anchor.integrationId}`,
          runtimeId: p.runtimeId,
          runAsUserId: p.userId,
          implementWorkflowId: "implement",
          converseWorkflowId: "converse",
        },
      })
      .where(eq(projectGitRemotes.id, p.remote.id));
    const holder = await env.session("reviewer account holder");
    const refused: string[] = [];
    const sent = acceptPublication(p, {
      around: async (kind, send) => {
        if (kind !== "request_reviewers") return send();
        const held = heldAccount(holder, p.accountId);
        try {
          await held.ready;
          await send();
        } catch (error) {
          refused.push(error instanceof Error ? error.name : "unknown");
          throw error;
        } finally {
          await held.end();
        }
      },
    });
    const { attemptId } = await p.submit("Reviewer request under contention");
    const effect = await p.publicationFor(attemptId);
    const worker = await env.session("reviewer publisher");
    const observed = instrumentPostgresPool(worker.db.$client);
    try {
      observed.start();
      expect(await runEffectSweep(worker.db, { effectIds: [effect.id] })).toMatchObject({
        completed: 1,
      });
      expect(refused).toEqual(["UnsentDispatchContentionError"]);
      expect(observed.queries.flatMap((q) => q.errorCode ?? [])).toEqual(["55P03"]);
      expect(sent).not.toContain("request_reviewers");
      expect(sent.filter((kind) => kind === "createPullRequest")).toHaveLength(1);
      expect(await p.publicationFor(attemptId)).toMatchObject({
        state: "succeeded",
        lastError: null,
      });
      expect(
        await seeder.db
          .select()
          .from(gitReviewRequests)
          .where(eq(gitReviewRequests.projectId, p.projectId)),
      ).toHaveLength(1);
    } finally {
      observed.restore();
      await Promise.all([holder.end(), worker.end()]);
    }
  });

  it.each([
    "account deletion",
    "credential replacement",
    "access change",
    "a new signing rule",
    "a changed signing rule",
  ] as const)("%s waits for an in-flight pull request", async (writer) => {
    const p = await publishable();
    const coverage = coverageOf(p);
    const { anchor } = await requireRemoteSelection(seeder.db, coverage);
    const { integrationId, lifecycleRevision, accessRevision, repoUrl } = anchor;
    const { credential } = await prepareRemoteCredential(seeder.db, coverage, "push");
    const replacement = await sealTestSecret(
      seeder.db,
      p.accountId,
      "replaced-token",
      credential.envelope.bind,
    );
    if (writer === "a changed signing rule")
      await seeder.db.insert(projectBranchRules).values({
        projectId: p.projectId,
        remoteId: p.remote.id,
        repoUrl,
        gitProvider: "github",
        branch: "main",
        requiresSignedCommits: false,
        checkedAt: new Date(),
      });
    const worker = await env.session("fenced publisher");
    const writing = await env.session("excluded writer");
    const stop = stoppable(worker, "createPullRequest");
    const sent = acceptPublication(p, { inFence: stop.inFence });
    const { attemptId } = await p.submit("Fenced pull request");
    const effect = await p.publicationFor(attemptId);
    const write = async () => {
      switch (writer) {
        case "account deletion":
          await writing.db.transaction((tx) =>
            lockAccountDeletionAuthority(tx, p.accountId, "update"),
          );
          return;
        case "credential replacement":
          return writing.db.transaction(async (tx) => {
            await replaceVerifiedPatSlot(tx, p.accountId, integrationId, replacement);
          });
        case "access change":
          await setGitPatAccess(writing.db, {
            accountId: p.accountId,
            actorUserId: p.userId,
            integrationId,
            lifecycleRevision,
            accessRevision,
            access: { mode: "all_projects" },
          });
          return;
        default:
          await expect(
            assertSelectedRemoteBranchRules(
              writing.db,
              {
                anchor,
                provider: { branchRules: () => Promise.resolve({ requiresSignedCommits: true }) },
              } as never,
              "main",
            ),
          ).rejects.toBeInstanceOf(SignedCommitsRequiredError);
      }
    };
    const sweep = runEffectSweep(stop.db, { effectIds: [effect.id] });
    const swept = Promise.allSettled([sweep]);
    let written: Promise<PromiseSettledResult<void>[]> | undefined;
    try {
      await Promise.race([
        stop.reached,
        sweep.then(() => {
          throw new Error("publication ended before its pull request was sent");
        }),
      ]);
      const operation = write();
      written = Promise.allSettled([operation]);
      await env.waitUntilBlocked(writing, { operation });
      stop.release();
      await operation;
      await sweep;
    } finally {
      stop.release();
      await swept;
      await written;
      await Promise.all([worker.end(), writing.end()]);
    }
    expect(sent.filter((kind) => kind === "createPullRequest")).toHaveLength(1);
  });

  it("two publications of one branch open one pull request", async () => {
    const one = await publishable();
    const two = await publishable({
      accountId: one.accountId,
      userId: one.userId,
      branch: one.branch,
    });
    expect(two.projectId).not.toBe(one.projectId);
    const winner = await env.session("winning publisher");
    const loser = await env.session("losing publisher");
    const stop = stoppable(winner, "createPullRequest");
    const looked = barrier();
    const reserve = barrier();
    let lookups = 0;
    const sent = acceptPublication(one, {
      inFence: stop.inFence,
      around: async (kind, send) => {
        await send();
        // The second publication has pushed and looked before the first one opens its request.
        if (kind !== "findPullRequests" || lookups++ > 0) return;
        looked.release();
        await reserve.wait;
      },
    });
    const publicationOf = async (p: Publishable, summary: string) =>
      p.publicationFor((await p.submit(summary)).attemptId);
    const first = await publicationOf(one, "First of the branch");
    const second = await publicationOf(two, "Second of the branch");
    const losing = runEffectSweep(loser.db, { effectIds: [second.id] });
    const lost = Promise.allSettled([losing]);
    let winning: ReturnType<typeof runEffectSweep> | undefined;
    try {
      await Promise.race([looked.wait, losing]);
      winning = runEffectSweep(stop.db, { effectIds: [first.id] });
      await Promise.race([stop.reached, winning]);
      reserve.release();
      await env.waitUntilBlocked(loser, { operation: losing });
      stop.release();
      expect(await winning).toMatchObject({ completed: 1 });
      await losing;
    } finally {
      reserve.release();
      stop.release();
      await lost;
      await Promise.allSettled([winning]);
      await Promise.all([winner.end(), loser.end()]);
    }
    expect(sent.filter((kind) => kind === "createPullRequest")).toHaveLength(1);
    expect(await one.publicationFor(first.target)).toMatchObject({ state: "succeeded" });
    expect((await two.publicationFor(second.target)).state).not.toBe("succeeded");
  });

  it("does not reserve a push for a coordinator whose start commits during the reservation", async () => {
    const s = await scaffoldTask(seeder.db, { withWorker: false, coordinatorState: "working" });
    await seedVerifiedGitCoordinator(seeder.db, s);
    const { runtimeId } = await createTestRuntime(seeder.db, { accountId: s.accountId });
    const branch = `publication-${s.taskId.toLowerCase()}`;
    const coordinator = eq(agents.id, s.coordinator.id);
    await seeder.db
      .update(agents)
      .set({ runtimeId, branchName: branch, turnIncarnationId: crypto.randomUUID() })
      .where(coordinator);
    const [project] = await seeder.db.select().from(projects).where(eq(projects.id, s.projectId));
    if (!project) throw new Error("missing project");
    const reserve = () =>
      worker1.db.transaction((tx) =>
        insertGitPushRequest(tx, {
          pushId: ulid(),
          origin: "publication",
          sourceSha: "a".repeat(40),
          taskId: s.taskId,
          project,
          coordinator: { id: s.coordinator.id, branchName: branch },
          runtimeId,
          ownerEffectId: null,
          startAdmission: true,
        }),
      );
    const spawnIncarnationId = crypto.randomUUID();
    const gated = gateBeforeCommit(worker2);
    const arming = gated.db.transaction(async (tx) => {
      await tx
        .update(agents)
        .set({ turnIncarnationId: spawnIncarnationId, turnEpoch: 0 })
        .where(coordinator);
      await tx.insert(taskEffects).values({
        id: ulid(),
        taskId: s.taskId,
        originCycle: 1,
        effectKind: "runtime_spawn",
        target: String(s.coordinator.id),
        agentId: String(s.coordinator.id),
        runtimeId,
        executionGeneration: 0,
        spawnIncarnationId,
        payload: {},
      });
    });
    void arming.catch(() => {
      gated.release();
    });
    await Promise.race([gated.entered, arming]);
    const reservation = reserve();
    const settled = Promise.allSettled([reservation]);
    try {
      await env.waitUntilBlocked(worker1, { operation: reservation });
    } finally {
      gated.release();
      await arming;
      await settled;
    }
    await expect(reservation).rejects.toBeInstanceOf(PublicationStartPending);
    const pushes = () =>
      seeder.db.select().from(gitPushRequests).where(eq(gitPushRequests.taskId, s.taskId));
    expect(await pushes()).toEqual([]);
    // The same reservation is admitted once the process exists.
    await seeder.db.update(agents).set({ pid: 123 }).where(coordinator);
    expect(await reserve()).toBe("inserted");
    expect(await pushes()).toMatchObject([
      { credentialFence: { checkout: { expectedSpawnIncarnationId: spawnIncarnationId } } },
    ]);
  });

  it.each(["unit", "exhausted"] as const)(
    "races explicit %s retry against claim and reconciles a lost create response without a duplicate PR",
    async (failure) => {
      const seeded = await scaffoldTask(seeder.db, {
        taskNumber: 1,
        taskSlug: "concurrent-result-publication",
        coordinatorState: "working",
      });
      await seedVerifiedGitCoordinator(seeder.db, seeded);
      const branch = `publication-${seeded.taskId.toLowerCase()}`;
      const headSha = "a".repeat(40);
      await updateTaskPolicy(seeder.db, seeded.taskId, {
        deliveryCode: "required",
        resultRequirement: "required",
        validationEffort: "off",
      });
      await seeder.db.insert(artifacts).values({
        ...(await allocateProjectArtifactSerial(seeder.db, seeded.taskId)),
        id: ulid(),
        taskId: seeded.taskId,
        agentId: seeded.coordinator.id,
        type: "commit",
        title: "Exact head",
        refData: { sha: headSha, branch, message: "Exact head" },
      });
      const { runtimeId } = await createTestRuntime(seeder.db, {
        accountId: seeded.accountId,
      });
      const authority = registerStubRuntimeSocket(runtimeId, [...runtimeCapabilities]);
      const { authorityForRuntime: currentAuthority } = await vi.importActual<
        typeof import("@/server/runtime/connection")
      >("@/server/runtime/connection");
      vi.mocked(authorityForRuntime).mockImplementation(currentAuthority);
      const ready = await connectTestRuntime(seeder.db, runtimeId, { session: authority });
      expect(localReadySessions()).toContainEqual(ready);
      expect(authorityForRuntime(runtimeId)).toMatchObject(ready);
      const [presence] = await seeder.db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
      expect(presence).toMatchObject({
        status: "connected",
        activeConnectionId: ready.connectionId,
        activeConnectionSeq: ready.activeConnectionSeq,
      });
      await seeder.db
        .update(agents)
        .set({ runtimeId, branchName: branch, turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, seeded.coordinator.id));

      const createEntered = barrier();
      const releaseCreate = barrier();
      let remoteBody: string | null = null;
      let postCreateLookups = 0;
      const providerCalls: string[] = [];
      type ProviderOperation = Extract<
        Parameters<typeof sendRuntimeCommand>[1],
        { type: "ProviderOp" }
      >["op"];
      async function providerReply(
        op: ProviderOperation,
        sent: { runtimeId: string; commandId: string },
      ): Promise<object> {
        providerCalls.push(op.type);
        const pr = fixturePublicationStatus(headSha, branch);
        const at = "2026-09-06T06:00:00.000Z";
        const summary = {
          targetKind: "pr",
          number: pr.number,
          title: "Concurrent publication",
          state: "open",
          author: { login: "reviewer", bot: false },
          labels: [],
          updatedAt: at,
          url: pr.webUrl,
        };
        switch (op.type) {
          case "findPullRequests":
            return [];
          case "createPullRequest":
            createEntered.release();
            await releaseCreate.wait;
            remoteBody = op.body ?? null;
            throw new CommandAckLostError({
              ...sent,
              commandType: "ProviderOp",
              dispatchedAt: new Date(),
              message: "provider response lost after CREATE",
            });
          case "listForgeItems":
            postCreateLookups += 1;
            return {
              recoveryComplete: true,
              items: remoteBody && postCreateLookups > 2 ? [summary] : [],
            };
          case "readForgeItem":
            return {
              item: { ...summary, body: remoteBody, confidential: false, createdAt: at },
              truncated: false,
            };
          case "getPullRequest":
            return pr;
          default:
            throw new Error(`Unexpected provider command: ${op.type}`);
        }
      }

      const runtimeCommandIds: string[] = [];
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await runSendBoundary(args);
        if (args[1].type === "ProviderOp") {
          const value = await providerReply(args[1].op, {
            runtimeId: args[0],
            commandId: args[4] ?? "provider",
          });
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: args[4] ?? "provider",
            accepted: true,
            result: { ok: true, value },
          };
        }
        // Push commands only. Submission also probes the worktree for its fence,
        // which carries no durable command id and is not what this asserts.
        if (args[1].type === "GitPush") {
          const pushId = String(args[4]);
          runtimeCommandIds.push(pushId);
          // The runtime's GitPushFinished, reported before the start ACK.
          await expect(
            settleGitPush(seeder.db, {
              pushId: args[1].pushId,
              runtimeId: args[0],
              authenticatedReport: { branch: args[1].branch },
              outcome: { state: "succeeded", headSha },
            }),
          ).resolves.toMatchObject({ settled: true });
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: pushId,
            accepted: true,
            result: { pushId, started: true },
          };
        }
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: "push",
          accepted: true,
          result:
            args[1].type === "WorktreeStatus"
              ? {
                  gitBacked: true,
                  head: headSha,
                  branch,
                  dirty: false,
                  assignedBranch: branch,
                  assignedBranchHead: headSha,
                }
              : { branch, headSha },
        };
      });

      const result = await deferredPostCommitWork.run([], () =>
        submitResult(
          seeder.db,
          {
            taskId: seeded.taskId,
            projectId: seeded.projectId,
            coordinatorAgentId: seeded.coordinator.id,
            executionGeneration: 0,
          },
          { commandId: "concurrent-result", summary: "Concurrent publication", include: [] },
        ),
      );
      const [effect] = await seeder.db
        .select()
        .from(taskEffects)
        .where(
          and(eq(taskEffects.taskId, seeded.taskId), eq(taskEffects.effectKind, "result_publish")),
        );
      if (!effect) throw new Error("publication effect missing");

      const unitFailureAt = new Date(
        failure === "exhausted" ? Date.now() - 25 * 60 * 60 * 1000 : Date.now(),
      );
      await seeder.db
        .update(taskEffects)
        .set({
          state: "dead",
          lastError: "push refused",
          retryFirstFailedAt: unitFailureAt,
          retryGaveUpAt: unitFailureAt,
          retryLastError: failure === "unit" ? "external_operation:forge_publish:push" : null,
        })
        .where(eq(taskEffects.id, effect.id));
      const retryInput = {
        projectId: seeded.projectId,
        taskId: seeded.taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
      };
      const retryGate = gateBeforeCommit(worker1, [], "changed");
      const firstRetry = retryResultPublication(retryGate.db, retryInput);
      const firstObserved = Promise.allSettled([firstRetry]);
      await retryGate.entered;
      try {
        expect(await claimEffects(worker2.db, { effectIds: [effect.id], limit: 1 })).toEqual([]);
        await env.assertNotBlocked(worker2);
        const secondRetry = retryResultPublication(worker2.db, retryInput);
        const secondObserved = Promise.allSettled([secondRetry]);
        await env.waitUntilBlocked(worker2, { operation: secondRetry });
        retryGate.release();
        await expect(firstRetry).resolves.toMatchObject({ replayed: false });
        await expect(secondRetry).resolves.toMatchObject({ replayed: true });
        await secondObserved;
      } finally {
        retryGate.release();
        await firstObserved;
      }

      // A user's retry waits out a writer passing over the project row.
      const projectHolder = await env.session("publication retry project holder");
      const backoff = vi.spyOn(contentionRetryClock, "sleep").mockImplementationOnce(async () => {
        await projectHolder.query("ROLLBACK");
      });
      try {
        await projectHolder.query("BEGIN");
        await projectHolder.query("SELECT id FROM projects WHERE id=$1 FOR SHARE", [
          seeded.projectId,
        ]);
        await expect(
          retryResultPublication(worker2.db, { ...retryInput, actorUserId: seeded.userId }),
        ).resolves.toMatchObject({ replayed: true });
        expect(backoff).toHaveBeenCalledOnce();
      } finally {
        backoff.mockRestore();
        await projectHolder.end();
      }

      const firstSweep = runEffectSweep(worker1.db, {
        now: await effectRetryClock(worker1.db, { effectIds: [effect.id] }),
        kinds: ["result_publish"],
        effectIds: [effect.id],
      });
      await Promise.race([
        createEntered.wait,
        firstSweep.then(async (sweep) => {
          const [current] = await seeder.db
            .select()
            .from(taskEffects)
            .where(eq(taskEffects.id, effect.id));
          throw new Error(
            `publication sweep settled before provider create: ${JSON.stringify({ sweep, providerCalls, state: current?.state, stage: current?.resultPublishStage, error: current?.lastError })}`,
          );
        }),
      ]);
      await expect(
        runEffectSweep(worker2.db, {
          kinds: ["result_publish"],
          effectIds: [effect.id],
        }),
      ).resolves.toMatchObject({ claimed: 0 });
      await env.assertNotBlocked(worker2);
      releaseCreate.release();
      await expect(firstSweep).resolves.toMatchObject({ claimed: 1, failed: 1 });

      await worker2.db
        .update(taskEffects)
        .set({ availableAt: new Date(0) })
        .where(eq(taskEffects.id, effect.id));
      expect(await claimEffects(worker2.db, { effectIds: [effect.id], limit: 1 })).toEqual([]);
      const [expired] = await claimEffects(worker2.db, {
        now: await effectRetryClock(worker2.db, { effectIds: [effect.id] }),
        kinds: ["result_publish"],
        effectIds: [effect.id],
        limit: 1,
      });
      if (!expired) throw new Error("publication recovery lease missing");
      await worker2.db
        .update(taskEffects)
        .set({ leaseExpiresAt: new Date(0) })
        .where(eq(taskEffects.id, effect.id));
      await expect(sweepExpiredLeases(worker1.db, { limit: 1 })).resolves.toMatchObject({
        inspected: 1,
        rearmed: 1,
      });
      const [recovered] = await seeder.db
        .select({ state: taskEffects.state })
        .from(taskEffects)
        .where(eq(taskEffects.id, effect.id));
      expect(recovered).toEqual({ state: "pending" });
      const [journal] = await seeder.db
        .select()
        .from(forgeSelfOperations)
        .where(
          and(
            eq(forgeSelfOperations.taskId, seeded.taskId),
            eq(forgeSelfOperations.kind, "pr_open"),
          ),
        );
      if (!journal) throw new Error("Missing possible CREATE journal");
      expect(journal.ownerKey).toBe(pinnedKey("possible", journal.id));
      expect(journal.prEvidence?.knownUnsent).toBeUndefined();
      expect(journal.prEvidence?.request).toBeUndefined();
      expect(journal.prEvidence?.firstPushId).toBe(runtimeCommandIds[0]);
      const reviewBeforeRetry = await seeder.db.transaction((tx) =>
        recomputeTaskEntityFields(tx, seeded.taskId, {
          entityFields: [],
          internalFields: ["deliverableReviewOwner"],
        }),
      );
      expect(reviewBeforeRetry?.internal.deliverableReviewOwner).toEqual({
        kind: "result_attempt",
        id: result.attemptId,
      });

      for (let retry = 0; retry < 3; retry += 1) {
        await worker2.db
          .update(taskEffects)
          .set({ availableAt: new Date(0) })
          .where(eq(taskEffects.id, effect.id));
        await expect(
          runEffectSweep(worker2.db, {
            now: await effectRetryClock(worker2.db, { effectIds: [effect.id] }),
            kinds: ["result_publish"],
            effectIds: [effect.id],
          }),
        ).resolves.toMatchObject(
          retry < 2 ? { claimed: 1, failed: 1 } : { claimed: 1, completed: 1 },
        );
        const review = await seeder.db.transaction((tx) =>
          recomputeTaskEntityFields(tx, seeded.taskId, {
            entityFields: [],
            internalFields: ["deliverableReviewOwner"],
          }),
        );
        expect(review?.internal.deliverableReviewOwner).toEqual({
          kind: "result_attempt",
          id: result.attemptId,
        });
        if (retry < 2) {
          expect(
            await seeder.db
              .select()
              .from(resultAttemptPublications)
              .where(eq(resultAttemptPublications.attemptId, result.attemptId)),
          ).toHaveLength(0);
        }
      }

      expect(providerCalls.filter((type) => type === "createPullRequest")).toHaveLength(1);
      expect(providerCalls.filter((type) => type === "listForgeItems")).toHaveLength(3);
      expect(new Set(runtimeCommandIds).size).toBe(1);
      expect(
        await seeder.db
          .select()
          .from(resultAttemptPublications)
          .where(eq(resultAttemptPublications.attemptId, result.attemptId)),
      ).toHaveLength(1);
      const [settled] = await seeder.db
        .select({ state: taskEffects.state, attempts: taskEffects.attempts })
        .from(taskEffects)
        .where(eq(taskEffects.id, effect.id));
      expect(settled).toEqual({ state: "succeeded", attempts: 5 });
    },
    60_000,
  );
});

describePostgres("frozen goal document publication races", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "goal_doc_publish", schema: { kind: "app" } });
    seed = await env.session("goal publication seed");
  }, 180_000);
  afterAll(async () => {
    await env.destroy();
  });
  // Only the database is shared. Each case owns its sessions and closes them when it ends,
  // so finished cases' idle backends do not accumulate until the file's teardown.
  const actors: PostgresSession[] = [];
  async function caseSession(name: string, options?: Parameters<PostgresTestEnv["session"]>[1]) {
    const actor = await env.session(name, options);
    actors.push(actor);
    return actor;
  }
  afterEach(async () => {
    await runPostgresCleanup([
      flushBackgroundWork,
      ...actors.splice(0).map((actor) => () => actor.end()),
    ]);
  });

  const observe = <T>(promise: Promise<T>) =>
    promise.then(
      (value) => ({ ok: true as const, value }),
      (error: Error) => ({ ok: false as const, error }),
    );

  async function goalFixture() {
    const goal = await scaffoldTask(seed.db, { withWorker: false, taskStatus: "review" });
    await updateTaskPolicy(seed.db, goal.taskId, {
      kind: "goal",
      deliveryCode: "not_required",
      resultRequirement: "required",
      validationEffort: "off",
    });
    getTaskEntityStore().evict(goal.taskId);
    let number = 1;
    async function child() {
      const taskId = ulid();
      number += 1;
      await createTaskWithLifecycle(seed.db, {
        task: withTaskExecutionPolicy({
          id: taskId,
          projectId: goal.projectId,
          number,
          slug: `publication-child-${number}`,
          title: "Document writer",
          content: "",
          createdBy: goal.userId,
          workflowId: goal.workflowId,
          relatedTaskId: goal.taskId,
          goalTaskId: null,
          parentTaskId: null,
          deliveryCode: "not_required",
          resultRequirement: "required",
          validationEffort: "off",
        }),
        commandId: ulid(),
        ingress: "browser",
        receipt: { scope: "project", scopeId: goal.projectId },
      });
      await updateTaskPolicy(seed.db, taskId, {
        resultRequirement: "required",
        validationEffort: "off",
      });
      await installLegacyTaskStatusPreset(seed.db, taskId, "running");
      const [coordinator] = await seed.db
        .insert(agents)
        .values({
          taskId,
          roleId: goal.coordinatorRoleId,
          state: "working",
          wireName: "coordinator",
          worktreePath: "",
          branchName: "",
          agentConfig: { type: "claude", model: "opus" },
        })
        .returning();
      if (!coordinator) throw new Error("child coordinator missing");
      return {
        taskId,
        coordinator,
        session: buildMcpSession(
          { ...goal, taskId, taskNumber: number, coordinator },
          "coordinator",
        ),
      };
    }
    const human = { projectId: goal.projectId, userId: goal.userId };
    async function nativeDocument(index = 1) {
      const document = await createDocumentAsHuman(seed.db, human, {
        placement: "library",
        title: `Goal publication ${index}`,
        kind: "general",
        body: "base",
        rationale: "Publication fixture",
      });
      await grantDocumentAttachmentAsHuman(seed.db, human, {
        taskId: goal.taskId,
        documentId: document.id,
        revisionId: document.revision.id,
        role: "reference",
        agentAccess: "edit",
      });
      const writer = await child();
      const proposal = await propose(writer, document.resultRef, `published ${index}`);
      const submitted = await submit(writer, proposal.result_ref);
      await acceptResultAttempt(seed.db, acceptance(writer.taskId, submitted));
      return { document, proposal };
    }
    function acceptance(taskId: string, result: { resultId: string; attemptId: string }) {
      return {
        taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
        actor: { kind: "user" as const, id: goal.userId },
        decision: "accept" as const,
        commandId: ulid(),
      };
    }
    async function propose(writer: Awaited<ReturnType<typeof child>>, ref: string, body: string) {
      const proposed = await updateDocumentProposal(
        seed.db,
        writer.session,
        { ref, body, rationale: "Goal child edit" },
        documentProposalMutationCommand(writer.session, "update_document", Date.now()),
      );
      const parsed = parseDocumentTaskRefSource(proposed.result_ref);
      if (parsed?.kind !== "documentProposal") throw new Error("proposal ref missing");
      const [row] = await seed.db
        .select()
        .from(documentProposals)
        .where(
          and(
            eq(documentProposals.taskId, writer.taskId),
            eq(documentProposals.number, parsed.proposal),
          ),
        );
      if (!row) throw new Error("proposal row missing");
      return { ...proposed, row };
    }
    function submit(writer: Awaited<ReturnType<typeof child>>, ref: string) {
      return commitResultSubmission(seed.db, {
        taskId: writer.taskId,
        projectId: goal.projectId,
        coordinatorAgentId: writer.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: { commandId: ulid(), summary: "Stage edited document", include: [ref] },
        repository: null,
      });
    }
    async function goalAcceptance() {
      await seedVerifiedGitCoordinator(seed.db, goal);
      await updateTaskPolicy(seed.db, goal.taskId, { deliveryCode: "required" });
      const branch = `goal-publication-${goal.taskId.toLowerCase()}`;
      const headSha = "a".repeat(40);
      const runtime = await createTestRuntime(seed.db, {
        accountId: goal.accountId,
      });
      const session = registerStubRuntimeSocket(runtime.runtimeId, [
        "pinned-merge-v1",
        "repository-bound-reads-v1",
      ]);
      const { authorityForRuntime: currentAuthority } = await vi.importActual<
        typeof import("@/server/runtime/connection")
      >("@/server/runtime/connection");
      vi.mocked(authorityForRuntime).mockImplementation(currentAuthority);
      await connectTestRuntime(seed.db, runtime.runtimeId, { session });
      await seed.db
        .update(agents)
        .set({ runtimeId: runtime.runtimeId, branchName: branch })
        .where(eq(agents.id, goal.coordinator.id));
      await seed.db.insert(artifacts).values({
        ...(await allocateProjectArtifactSerial(seed.db, goal.taskId)),
        id: ulid(),
        taskId: goal.taskId,
        agentId: goal.coordinator.id,
        type: "commit",
        title: "Goal repository result",
        refData: { sha: headSha, branch, message: "Goal repository result" },
      });
      const state = await resolveTaskState(seed.db, goal.taskId);
      if (!state) throw new Error("goal state missing");
      const result = await commitResultSubmission(seed.db, {
        taskId: goal.taskId,
        projectId: goal.projectId,
        coordinatorAgentId: goal.coordinator.id,
        executionGeneration: 0,
        expectedCycle: state.cycle,
        request: {
          commandId: ulid(),
          summary: "Publish repository and staged documents",
          include: [],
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
        },
      });
      const [item] = await seed.db
        .select()
        .from(resultItems)
        .where(
          and(
            eq(resultItems.attemptId, result.attemptId),
            eq(resultItems.registeredType, "repository_snapshot"),
          ),
        );
      if (!item) throw new Error("goal repository primary missing");
      const publicationId = ulid();
      await seedCompletedResultPublication(seed.db, {
        id: publicationId,
        projectId: goal.projectId,
        taskId: goal.taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
        primaryItemId: item.id,
        provider: "github",
        providerPullRequestId: "goal-pr-91",
        providerPullRequestNumber: 91,
        providerPullRequestUrl: "https://github.com/o/r/pull/91",
        baseBranch: "main",
        headBranch: branch,
        submittedHeadSha: headSha,
      });
      const status = (state: "open" | "merged") => ({
        id: "goal-pr-91",
        number: 91,
        state,
        webUrl: "https://github.com/o/r/pull/91",
        sourceRepositoryId: "123",
        targetRepositoryId: "123",
        mergeable: true,
        targetBranch: "main",
        headBranch: branch,
        headSha,
        mergeCommitSha: state === "merged" ? "b".repeat(40) : null,
        mergedAt: state === "merged" ? new Date().toISOString() : null,
      });
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const command = args[1];
        if (command.type !== "ProviderOp") return acceptRuntimeCommand(...args);
        await runSendBoundary(args);
        if (command.op.type !== "getPullRequest" && command.op.type !== "mergePullRequest")
          throw new Error(`Unexpected goal provider command: ${command.op.type}`);
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: args[4] ?? "goal-merge",
          accepted: true,
          result: {
            ok: true,
            value: status(command.op.type === "mergePullRequest" ? "merged" : "open"),
          },
        };
      });
      const acceptance = {
        projectId: goal.projectId,
        taskId: goal.taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
        resultPublicationId: publicationId,
        actorUserId: goal.userId,
        commandId: ulid(),
      };
      // Keep the public API's post-commit worker queued; these specs drive each
      // worker with its own backend and explicit lease.
      await deferredPostCommitWork.run([], () => acceptAndMergeResult(seed.db, acceptance));
      const [effect] = await claimEffects(seed.db, { kinds: ["result_member_merge"], limit: 1 });
      if (!effect) throw new Error("member merge lease missing");
      return { ...acceptance, effect };
    }
    return { goal, human, child, nativeDocument, acceptance, propose, submit, goalAcceptance };
  }
  type GoalFixture = Awaited<ReturnType<typeof goalFixture>>;

  async function publicationEffect(f: GoalFixture, diagnosis = "", attemptId?: string) {
    const [effect] = await seed.db
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, f.goal.taskId),
          eq(taskEffects.effectKind, "result_document_apply"),
          attemptId ? eq(taskEffects.target, attemptId) : undefined,
        ),
      );
    if (!effect) throw new Error(`frozen goal application missing: ${diagnosis}`);
    return {
      effect,
      frozen: EFFECT_INTENT_SPECS.result_document_apply.payloadSchema.parse(effect.payload),
    };
  }

  async function freezeDirect(
    f: GoalFixture,
    proposal?: typeof documentProposals.$inferSelect,
    submitted?: { resultId: string; attemptId: string },
  ) {
    const source =
      submitted ??
      (await seedSubmittedResult(
        seed.db,
        f.goal.taskId,
        "Direct frozen goal manifest worker fixture",
      ));
    const result = { resultId: source.resultId, attemptId: source.attemptId };
    if (proposal)
      await seed.db.insert(resultItems).values({
        id: ulid(),
        projectId: f.goal.projectId,
        attemptId: result.attemptId,
        position: 0,
        role: "primary",
        registeredType: "document_proposal",
        title: proposal.title,
        displayMetadata: {},
        documentId: proposal.documentId,
        documentProposalId: proposal.id,
      });
    const commandId = ulid();
    const requestHash = "f".repeat(64);
    await seed.db.insert(resultReviews).values({
      id: ulid(),
      projectId: f.goal.projectId,
      taskId: f.goal.taskId,
      ...result,
      decision: "accept",
      actorUserId: f.goal.userId,
      ingress: "browser",
      commandId,
      requestHash,
      actionRevision: 1,
      state: "pending",
    });
    await seed.db.transaction((tx) =>
      prepareProviderResultDocumentApplicationInTransaction(tx, {
        projectId: f.goal.projectId,
        taskId: f.goal.taskId,
        ...result,
        eventSource: "user",
        eventAgentId: null,
        acceptance: {
          taskId: f.goal.taskId,
          ...result,
          actor: { kind: "user", id: f.goal.userId },
          decision: "accept",
          commandId,
        },
        acceptanceRequestHash: requestHash,
      }),
    );
    return result;
  }

  // Direct application phase: keep the exact lease check, manifest application,
  // and completion atomic without invoking repository lifecycle finalization.
  async function settleFrozen(
    session: PostgresSession,
    effect: Awaited<ReturnType<typeof claimEffects>>[number],
    confirmations: Awaited<
      ReturnType<typeof executeProviderResultDocumentApplication>
    >["confirmations"],
  ) {
    const payload = EFFECT_INTENT_SPECS.result_document_apply.payloadSchema.parse(effect.payload);
    const leaseToken = effect.leaseToken;
    if (!leaseToken) throw new Error("frozen application lease missing");
    return session.db.transaction(async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, payload.taskId))
        .for("no key update");
      const lease = await lockActiveEffectLeaseForCommit(tx, { id: effect.id, leaseToken });
      if (lease.outcome !== "applied") return lease;
      await applyResultDocumentProposalsInTransaction(
        tx,
        {
          taskId: payload.taskId,
          resultId: payload.resultId,
          attemptId: payload.attemptId,
          decidedByUserId: payload.goalDocumentActor?.acceptingUserId ?? null,
          eventSource: "user",
          eventAgentId: null,
        },
        {
          providerConfirmations: confirmations,
          goalDocumentManifest: payload.goalDocumentManifest,
          goalDocumentActor: payload.goalDocumentActor,
        },
      );
      return completeEffect(tx, { id: effect.id, leaseToken });
    });
  }

  it.each(["child", "merge-reconciling"] as const)(
    "publishes a late child's accepted generation with the goal Result when %s wins the merge-in-flight window",
    async (first) => {
      const f = await goalFixture();
      const initial = await f.nativeDocument();
      const secondDocument = await f.nativeDocument(2);
      const late = await f.child();
      const next = await f.propose(late, initial.proposal.result_ref, "new generation");
      const submitted = await f.submit(late, next.result_ref);
      const childAcceptance = f.acceptance(late.taskId, submitted);
      const goalAcceptance = await f.goalAcceptance();
      const holder = await caseSession("publication ordering holder");
      const accepter = await caseSession("late child accept");
      const publisher = await caseSession("freeze goal publication");
      const merged = barrier();
      const releaseMerge = barrier();
      const publishing = observe(
        handleResultMemberMergeEffect(publisher.db, goalAcceptance.effect, {
          afterProviderMerge: async () => {
            merged.release();
            await releaseMerge.wait;
          },
        }),
      );
      await Promise.race([
        merged.wait,
        publishing.then(() => {
          throw new Error("merge did not reach publication gate");
        }),
      ]);
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM tasks WHERE id=$1 FOR UPDATE", [f.goal.taskId]);
      const childAccept = () => observe(acceptResultAttempt(accepter.db, childAcceptance));
      let accepting: ReturnType<typeof childAccept> | undefined;
      try {
        if (first === "child") {
          accepting = childAccept();
          expect(await env.waitUntilBlocked(accepter)).toContain(holder.pid);
          releaseMerge.release();
          expect(await env.waitUntilBlocked(publisher)).not.toHaveLength(0);
        } else {
          releaseMerge.release();
          expect(await env.waitUntilBlocked(publisher)).toContain(holder.pid);
          accepting = childAccept();
          expect(await env.waitUntilBlocked(accepter)).not.toHaveLength(0);
        }
      } finally {
        releaseMerge.release();
        await holder.query("COMMIT");
      }
      const [accepted, frozen] = await Promise.all([accepting, publishing]);
      expect(frozen.ok, !frozen.ok ? frozen.error.message : "").toBe(true);
      expect(accepted.ok, !accepted.ok ? accepted.error.message : "").toBe(true);
      // The child's acceptance leaves the goal's submitted attempt in place, so
      // its own pending application carries the newer generation.
      expect(
        (
          await seed.db
            .select()
            .from(resultAttempts)
            .where(eq(resultAttempts.id, goalAcceptance.attemptId))
        )[0]?.state,
      ).toBe("submitted");
      expect(
        await seed.db
          .select()
          .from(events)
          .where(and(eq(events.taskId, f.goal.taskId), eq(events.eventType, "ResultInvalidated"))),
      ).toEqual([]);
      const owners = await seed.db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, f.goal.taskId),
            eq(taskEffects.effectKind, "result_document_apply"),
          ),
        );
      expect(owners).toHaveLength(1);
      expect(owners[0]).toMatchObject({ state: "pending", target: goalAcceptance.attemptId });
      expect(
        EFFECT_INTENT_SPECS.result_document_apply.payloadSchema
          .parse(owners[0]?.payload)
          .proposalIds.toSorted(),
      ).toEqual([next.row.id, secondDocument.proposal.row.id].toSorted());
      const publication = await publicationEffect(
        f,
        JSON.stringify(frozen),
        goalAcceptance.attemptId,
      );
      const [lease] = await claimEffects(publisher.db, {
        effectIds: [publication.effect.id],
        limit: 1,
      });
      if (!lease) throw new Error("goal publication lease missing");
      await expect(handleResultDocumentApplyEffect(publisher.db, lease)).resolves.toEqual({
        outcome: "settled",
      });
      expect(
        (
          await seed.db
            .select()
            .from(goalDocumentHeads)
            .where(eq(goalDocumentHeads.goalTaskId, f.goal.taskId))
        ).map((head) => head.state),
      ).toEqual(["published", "published"]);
      for (const document of [initial.document, secondDocument.document])
        expect(
          await seed.db
            .select()
            .from(documentRevisions)
            .where(eq(documentRevisions.documentId, document.id)),
        ).toHaveLength(2);
      expect(
        (await seed.db.select().from(documents).where(eq(documents.id, initial.document.id)))[0]
          ?.body,
      ).toBe(next.row.canonicalMarkdown);
      expect(
        (
          await seed.db
            .select()
            .from(documentProposals)
            .where(
              inArray(documentProposals.id, [
                initial.proposal.row.id,
                next.row.id,
                secondDocument.proposal.row.id,
              ]),
            )
        ).map((proposal) => proposal.state),
      ).toEqual(["applied", "applied", "applied"]);
      expect(
        (
          await seed.db
            .select()
            .from(resultAttempts)
            .where(eq(resultAttempts.id, goalAcceptance.attemptId))
        )[0]?.state,
      ).toBe("accepted");
      expect(
        await seed.db
          .select()
          .from(resultAttemptPublications)
          .where(eq(resultAttemptPublications.taskId, f.goal.taskId)),
      ).toHaveLength(1);
    },
  );

  it("commits the real manifest freeze before a late child can settle a different generation", async () => {
    const f = await goalFixture();
    const initial = await f.nativeDocument();
    const late = await f.child();
    const proposed = await f.propose(
      late,
      initial.proposal.result_ref,
      "late edit retained for recovery",
    );
    const submitted = await f.submit(late, proposed.result_ref);
    const merge = await f.goalAcceptance();
    const holder = await caseSession("real freeze advisory holder");
    const publisher = await caseSession("real freeze publisher");
    const accepter = await caseSession("real freeze late accepter");
    await holder.query(`CREATE FUNCTION hold_exact_goal_freeze() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.effect_kind = 'result_document_apply' AND NEW.task_id = '${f.goal.taskId}' THEN
        PERFORM pg_advisory_xact_lock(1581, 5080);
      END IF; RETURN NEW; END $$`);
    await holder.query(
      "CREATE TRIGGER hold_exact_goal_freeze BEFORE INSERT ON task_effects FOR EACH ROW EXECUTE FUNCTION hold_exact_goal_freeze()",
    );
    await holder.query("SELECT pg_advisory_lock(1581, 5080)");
    const publishing = observe(handleResultMemberMergeEffect(publisher.db, merge.effect));
    let accepting:
      | ReturnType<typeof observe<Awaited<ReturnType<typeof acceptResultAttempt>>>>
      | undefined;
    try {
      const blockers = await Promise.race([
        env.waitUntilBlocked(publisher),
        publishing.then(async (outcome) => {
          const [command] = await seed.db
            .select({
              state: resultMemberMergeCommands.state,
              mutation: resultMemberMergeCommands.providerMutationState,
              error: resultMemberMergeCommands.lastErrorCode,
            })
            .from(resultMemberMergeCommands)
            .where(eq(resultMemberMergeCommands.id, merge.effect.target));
          throw new Error(
            `Member merge finished before the manifest insert: ${JSON.stringify({ outcome, command })}`,
          );
        }),
      ]);
      expect(blockers).toContain(holder.pid);
      accepting = observe(acceptResultAttempt(accepter.db, f.acceptance(late.taskId, submitted)));
      expect(await env.waitUntilBlocked(accepter)).not.toHaveLength(0);
    } finally {
      await holder.query("SELECT pg_advisory_unlock(1581, 5080)");
    }
    const [published, accepted] = await Promise.all([publishing, accepting]);
    await holder.query("DROP TRIGGER hold_exact_goal_freeze ON task_effects");
    await holder.query("DROP FUNCTION hold_exact_goal_freeze()");
    const publication = await publicationEffect(f, JSON.stringify(published));
    expect(publication.frozen.goalDocumentManifest?.[0]).toMatchObject({
      proposalId: initial.proposal.row.id,
      generation: 1,
    });
    expect(accepted.ok).toBe(false);
    expect(
      (
        await seed.db
          .select()
          .from(goalDocumentHeads)
          .where(eq(goalDocumentHeads.goalTaskId, f.goal.taskId))
      )[0],
    ).toMatchObject({ proposalId: initial.proposal.row.id, generation: 1, state: "pending" });
    expect(
      (
        await seed.db
          .select()
          .from(documentProposals)
          .where(eq(documentProposals.id, proposed.row.id))
      )[0]?.canonicalMarkdown,
    ).toBe("late edit retained for recovery");
    const [lease] = await claimEffects(publisher.db, {
      effectIds: [publication.effect.id],
      limit: 1,
    });
    if (!lease) throw new Error("frozen publication lease missing");
    await expect(handleResultDocumentApplyEffect(publisher.db, lease)).resolves.toEqual({
      outcome: "settled",
    });
    expect(
      (
        await seed.db
          .select()
          .from(goalDocumentHeads)
          .where(eq(goalDocumentHeads.goalTaskId, f.goal.taskId))
      )[0],
    ).toMatchObject({ proposalId: initial.proposal.row.id, generation: 1, state: "published" });
    expect(
      (await seed.db.select().from(documents).where(eq(documents.id, initial.document.id)))[0]
        ?.body,
    ).toBe("published 1");
  });

  it("reclaims a frozen provider snapshot without a second revision or head-generation receipt", async () => {
    const f = await goalFixture();
    const native = await f.nativeDocument();
    const integration = await seedSlackIntegration(seed.db, f.goal);
    const provider = await seedProviderProposal(seed.db, f.goal, f.goal, integration, 1, {
      title: "Published title",
    });
    const goal = await resolveDocumentGoalContext(seed.db, f.goal.taskId);
    if (!goal) throw new Error("goal context missing");
    await seed.db.transaction((tx) =>
      stageProposalsAtGoalInTransaction(tx, { goal, proposalIds: [provider.proposal.id] }),
    );
    const acceptance = await freezeDirect(f);
    const { effect, frozen } = await publicationEffect(f);
    expect(frozen.goalDocumentManifest).toHaveLength(2);
    const worker1 = await caseSession("goal provider publisher 1");
    const worker2 = await caseSession("goal provider publisher 2");
    const [lease1] = await claimEffects(worker1.db, { effectIds: [effect.id], limit: 1 });
    if (!lease1?.leaseToken) throw new Error("first publication lease missing");
    const blocks = splitMarkdownBlocks(provider.document.body).map((markdown, index) => ({
      id: `S_${provider.document.id}_${index + 1}`,
      tag: markdown.startsWith("#") ? "h2" : "p",
      markdown,
    }));
    let title = provider.document.title;
    let mutations = 0;
    const read: NonNullable<Parameters<typeof mutateEditableSlackCanvas>[2]>["readDocument"] = (
      input,
    ) => {
      const fingerprint = createHash("sha256")
        .update(JSON.stringify({ title, blocks }))
        .digest("hex");
      const result: ProviderDocumentResult = {
        scope: input.scope,
        entity: input.entity,
        attribution: "untrusted_provider_data",
        providerActorExternalId: "U_GOAL_PUBLISH",
        providerRevisionToken: mutations ? fingerprint : `provider-base-${provider.document.id}`,
        data: {
          title,
          markdown: blocks.map((block) => block.markdown).join("\n\n"),
          blocks,
          losses: [],
          unresolvedContainers: false,
          exactFingerprint: mutations ? fingerprint : `provider-base-${provider.document.id}`,
          semanticFingerprint: mutations
            ? fingerprint
            : `provider-semantic-${provider.document.id}`,
        },
      };
      return Promise.resolve(result);
    };
    const mutate: NonNullable<
      Parameters<typeof mutateEditableSlackCanvas>[2]
    >["mutateDocument"] = async (input) => {
      if (
        !isJsonObject(input.mutation) ||
        input.mutation.change === undefined ||
        !isJsonObject(input.mutation.change)
      )
        throw new Error("rename mutation missing");
      const change = input.mutation.change;
      if (
        change.operation !== "rename" ||
        change.title_content === undefined ||
        !isJsonObject(change.title_content) ||
        typeof change.title_content.markdown !== "string"
      )
        throw new Error("unexpected non-rename mutation");
      title = change.title_content.markdown.replace(/\\(.)/g, "$1");
      mutations += 1;
      return read(input);
    };
    const application = (leaseToken: string) => ({
      taskId: f.goal.taskId,
      resultId: acceptance.resultId,
      attemptId: acceptance.attemptId,
      goalDocumentManifest: frozen.goalDocumentManifest,
      goalDocumentActor: frozen.goalDocumentActor,
      resultDocumentEffectLease: {
        effectId: effect.id,
        leaseToken,
        projectId: f.goal.projectId,
        taskId: f.goal.taskId,
        resultId: acceptance.resultId,
        attemptId: acceptance.attemptId,
      },
    });
    const confirmed = await executeProviderResultDocumentApplication(
      worker1.db,
      application(lease1.leaseToken),
      {
        mutateProviderDocument: (db, input) =>
          mutateEditableSlackCanvas(db, input, { readDocument: read, mutateDocument: mutate }),
      },
    );
    expect(confirmed.confirmations).toHaveLength(1);
    expect(mutations).toBe(1);
    await expireLease(seed, effect.id);
    await sweepExpiredLeases(worker2.db, { limit: 100 });
    const [lease2] = await claimEffects(worker2.db, {
      effectIds: [effect.id],
      limit: 1,
      now: await effectRetryClock(worker2.db, { effectIds: [effect.id] }),
    });
    if (!lease2?.leaseToken) throw new Error("reclaimed publication lease missing");
    expect(lease2.leaseToken).not.toBe(lease1.leaseToken);
    await expect(settleFrozen(worker1, lease1, confirmed.confirmations)).resolves.toEqual({
      outcome: "lost_lease",
    });
    const replay = await executeProviderResultDocumentApplication(
      worker2.db,
      application(lease2.leaseToken),
      {
        mutateProviderDocument: (db, input) =>
          mutateEditableSlackCanvas(db, input, { readDocument: read, mutateDocument: mutate }),
      },
    );
    expect(replay.confirmations).toEqual(confirmed.confirmations);
    expect((await settleFrozen(worker2, lease2, replay.confirmations)).outcome).toBe("applied");
    await expect(settleFrozen(worker2, lease2, replay.confirmations)).resolves.toEqual({
      outcome: "lost_lease",
    });
    expect(mutations).toBe(1);
    const revisions = await seed.db
      .select()
      .from(documentRevisions)
      .where(eq(documentRevisions.documentId, provider.document.id));
    expect(revisions).toHaveLength(2);
    const receipts = await seed.db
      .select()
      .from(integrationActionReceipts)
      .where(eq(integrationActionReceipts.taskId, f.goal.taskId));
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      idempotencyKey: `result-goal-document-apply:${acceptance.attemptId}:${frozen.goalDocumentManifest?.find((entry) => entry.documentId === provider.document.id)?.headId}:1`,
    });
    expect(
      (
        await seed.db
          .select()
          .from(goalDocumentHeads)
          .where(eq(goalDocumentHeads.goalTaskId, f.goal.taskId))
      )[0],
    ).toMatchObject({ generation: 1, state: "published" });
    expect(
      await seed.db
        .select()
        .from(documentRevisions)
        .where(eq(documentRevisions.documentId, native.document.id)),
    ).toHaveLength(2);
    expect(
      (
        await seed.db
          .select()
          .from(goalDocumentHeads)
          .where(eq(goalDocumentHeads.goalTaskId, f.goal.taskId))
      ).map((head) => ({ state: head.state, generation: head.generation })),
    ).toEqual([
      { state: "published", generation: 1 },
      { state: "published", generation: 1 },
    ]);
  });

  it("rolls back both native heads on a second-head write failure and keeps them repairable", async () => {
    const f = await goalFixture();
    const first = await f.nativeDocument(1);
    const second = await f.nativeDocument(2);
    const result = await freezeDirect(f);
    const { effect } = await publicationEffect(f);
    const queries: string[] = [];
    const publisher = await caseSession("two head publisher", {
      onQuery: (query) => {
        queries.push(query);
      },
    });
    const editor = await caseSession("second head fault injector");
    const [lease] = await claimEffects(publisher.db, { effectIds: [effect.id], limit: 1 });
    if (!lease?.leaseToken) throw new Error("two head publication lease missing");
    await editor.query("BEGIN");
    await editor.query("SELECT id FROM documents WHERE id=$1 FOR UPDATE", [second.document.id]);
    const publishing = observe(settleFrozen(publisher, lease, []));
    try {
      expect(await env.waitUntilBlocked(publisher)).toContain(editor.pid);
      // Fail at the second revision INSERT, after the first native application
      // has written inside the same transaction. The rollback owns both heads.
      await editor.query(`CREATE FUNCTION fail_second_goal_revision() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.document_id = '${second.document.id}' THEN
          RAISE EXCEPTION 'injected second head write failure';
        END IF; RETURN NEW; END $$`);
      await editor.query(
        "CREATE TRIGGER fail_second_goal_revision BEFORE INSERT ON document_revisions FOR EACH ROW EXECUTE FUNCTION fail_second_goal_revision()",
      );
    } finally {
      await editor.query("COMMIT");
    }
    const outcome = await publishing;
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("injected publication failure did not fire");
    expect(outcome.error.cause).toMatchObject({ message: "injected second head write failure" });
    expect(
      queries.filter((query) => /^insert into "document_revisions"/i.test(query)),
    ).toHaveLength(2);
    expect(
      (
        await seed.db
          .select()
          .from(goalDocumentHeads)
          .where(eq(goalDocumentHeads.goalTaskId, f.goal.taskId))
      ).map((head) => head.state),
    ).toEqual(["pending", "pending"]);
    for (const document of [first.document, second.document]) {
      expect(
        (await seed.db.select().from(documents).where(eq(documents.id, document.id)))[0],
      ).toMatchObject({ body: "base", version: 1 });
      expect(
        await seed.db
          .select()
          .from(documentRevisions)
          .where(eq(documentRevisions.documentId, document.id)),
      ).toHaveLength(1);
    }
    expect(
      (
        await seed.db.select().from(resultAttempts).where(eq(resultAttempts.id, result.attemptId))
      )[0]?.state,
    ).toBe("submitted");
    // A failed application with no remaining live covering authority cannot
    // convert intact pending heads into a successful goal close.
    expect(
      (
        await killEffect(
          publisher.db,
          { id: effect.id, leaseToken: lease.leaseToken },
          outcome.error,
        )
      ).outcome,
    ).toBe("applied");
    await expect(
      seed.db.transaction((tx) => assertGoalDocumentsSettledForSuccess(tx, f.goal.taskId, 1)),
    ).rejects.toThrow(/success close requires/);
    expect(
      (
        await seed.db
          .select()
          .from(documentProposals)
          .where(eq(documentProposals.id, second.proposal.row.id))
      )[0]?.state,
    ).toBe("staged");
    await editor.query("DROP TRIGGER fail_second_goal_revision ON document_revisions");
    await editor.query("DROP FUNCTION fail_second_goal_revision()");
  });
  async function repairRecords(f: GoalFixture) {
    return seed.db
      .select()
      .from(events)
      .where(
        and(
          eq(events.taskId, f.goal.taskId),
          eq(events.eventType, "GoalDocumentPublicationRepairOpened"),
        ),
      );
  }
  async function nativePublication(f: GoalFixture) {
    const result = await freezeDirect(f);
    const { effect } = await publicationEffect(f);
    const worker = await caseSession("native manifest worker");
    const [lease] = await claimEffects(worker.db, { effectIds: [effect.id], limit: 1 });
    if (!lease?.leaseToken) throw new Error("native manifest lease missing");
    return { result, lease, worker };
  }
  function saveGlobal(
    db: PostgresSession["db"],
    f: GoalFixture,
    document: Awaited<ReturnType<GoalFixture["nativeDocument"]>>["document"],
    version = 1,
    body = "global edit",
  ) {
    return saveDocumentAsHuman(db, f.human, {
      documentId: document.id,
      version,
      title: document.title,
      kind: document.kind,
      body,
      rationale: "Concurrent global edit",
    });
  }
  async function recordDrift(
    f: GoalFixture,
    error: Error,
    lease: Awaited<ReturnType<typeof claimEffects>>[number],
  ) {
    const leaseToken = lease.leaseToken;
    if (!leaseToken) throw new Error("repair owner lease missing");
    const options = {
      repairOwner: {
        effectKind: "result_document_apply" as const,
        effectId: lease.id,
        leaseToken,
        reason: "document_conflict" as const,
      },
    };
    if (!(error instanceof GoalDocumentPublicationConflictError)) throw error;
    const [recorder1, recorder2] = await Promise.all([
      caseSession("repair recorder 1"),
      caseSession("repair recorder 2"),
    ]);
    await Promise.all([
      recordGoalDocumentReviewConflictAfterRollback(recorder1.db, error, options),
      recordGoalDocumentReviewConflictAfterRollback(recorder2.db, error, options),
    ]);
    expect(await repairRecords(f)).toHaveLength(1);
    expect((await completeEffect(seed.db, { id: lease.id, leaseToken })).outcome).toBe("applied");
  }

  it.each(["global", "publication"] as const)(
    "serializes %s first in global revision versus publication",
    async (first) => {
      const f = await goalFixture();
      const initial = await f.nativeDocument();
      const untouched = await f.nativeDocument(2);
      const application = await nativePublication(f);
      const holder = await caseSession("global publication document holder");
      const editor = await caseSession("concurrent global editor");
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM documents WHERE id=$1 FOR UPDATE", [initial.document.id]);
      const publish = () => observe(settleFrozen(application.worker, application.lease, []));
      const save = () => observe(saveGlobal(editor.db, f, initial.document));
      const firstOperation = first === "global" ? save() : publish();
      let secondOperation: ReturnType<typeof save> | ReturnType<typeof publish> | undefined;
      try {
        expect(
          await env.waitUntilBlocked(first === "global" ? editor : application.worker),
        ).toContain(holder.pid);
        secondOperation = first === "global" ? publish() : save();
        expect(
          await env.waitUntilBlocked(first === "global" ? application.worker : editor),
        ).not.toHaveLength(0);
      } finally {
        await holder.query("COMMIT");
      }
      const outcomes = await Promise.all([firstOperation, secondOperation]);
      const published = outcomes[first === "publication" ? 0 : 1];
      const saved = outcomes[first === "global" ? 0 : 1];
      expect(outcomes[0].ok).toBe(true);
      if (first === "global") {
        expect(published.ok).toBe(false);
        if (published.ok) throw new Error("publication ignored global drift");
        expect(published.error).toBeInstanceOf(GoalDocumentPublicationConflictError);
        await recordDrift(f, published.error, application.lease);
        expect(
          (
            await seed.db
              .select()
              .from(resultAttempts)
              .where(eq(resultAttempts.id, application.result.attemptId))
          )[0]?.state,
        ).toBe("changes_requested");
        expect(
          (
            await seed.db
              .select()
              .from(goalDocumentHeads)
              .where(eq(goalDocumentHeads.goalTaskId, f.goal.taskId))
          ).map((head) => head.state),
        ).toEqual(["pending", "pending"]);
        expect(
          await seed.db
            .select()
            .from(documentRevisions)
            .where(eq(documentRevisions.documentId, untouched.document.id)),
        ).toHaveLength(1);
        expect(
          (await seed.db.select().from(documents).where(eq(documents.id, initial.document.id)))[0]
            ?.body,
        ).toBe("global edit");
      } else {
        expect(saved.ok).toBe(false);
        if (saved.ok) throw new Error("stale global edit overwrote the publication");
        expect(saved.error.message).toMatch(/revision|version|changed/);
        expect(await repairRecords(f)).toEqual([]);
        const current = (
          await seed.db.select().from(documents).where(eq(documents.id, initial.document.id))
        )[0];
        if (!current?.version) throw new Error("published document missing");
        expect(current).toMatchObject({ version: 2, body: "published 1" });
        await saveGlobal(
          editor.db,
          f,
          initial.document,
          current.version,
          `${current.body} plus global edit`,
        );
        expect(
          (await seed.db.select().from(documents).where(eq(documents.id, initial.document.id)))[0],
        ).toMatchObject({ version: 3, body: "published 1 plus global edit" });
      }
    },
  );

  async function repairFixture() {
    const f = await goalFixture();
    const initial = await f.nativeDocument();
    const application = await nativePublication(f);
    const changed = await saveGlobal(seed.db, f, initial.document);
    const outcome = await observe(settleFrozen(application.worker, application.lease, []));
    if (outcome.ok) throw new Error("repair fixture did not detect global drift");
    await recordDrift(f, outcome.error, application.lease);
    const session = buildMcpSession(f.goal, "coordinator", {
      isGoalie: true,
      scopeTaskId: f.goal.taskId,
      scopeProjectId: f.goal.projectId,
    });
    const currentRef = formatDocumentRevisionRef(f.goal.projectSlug, 1, changed.version);
    const args = {
      ref: currentRef,
      body: "global edit plus staged changes",
      rationale: "Merge both exact sources",
    };
    return { f, initial, application, changed, session, args };
  }

  async function submitRepair(r: Awaited<ReturnType<typeof repairFixture>>, include: string[]) {
    const state = await resolveTaskState(seed.db, r.f.goal.taskId);
    if (!state) throw new Error("goal state missing");
    if (state.phase === "execute")
      await mcpSetTaskProgress(
        seed.db,
        r.session,
        {
          pct: 100,
          note: "Repair ready",
          expected_cycle: state.cycle,
          expected_revision: state.revision,
        },
        { commandId: ulid() },
      );
    return commitResultSubmission(seed.db, {
      taskId: r.f.goal.taskId,
      projectId: r.f.goal.projectId,
      coordinatorAgentId: r.f.goal.coordinator.id,
      executionGeneration: 0,
      expectedCycle: state.cycle,
      request: { commandId: ulid(), summary: "Repaired staged document", include },
      repository: null,
    });
  }

  it("permits independent ordinary draft proposals from the same exact revision", async () => {
    const task = await scaffoldTask(seed.db, { withWorker: false });
    await updateTaskPolicy(seed.db, task.taskId, { resultRequirement: "required" });
    const document = await createDocumentAsHuman(
      seed.db,
      { projectId: task.projectId, userId: task.userId },
      {
        placement: "task",
        taskId: task.taskId,
        title: "Ordinary fork control",
        kind: "general",
        body: "base",
        rationale: "Fork control",
      },
    );
    const session = buildMcpSession(task, "coordinator");
    const update = (command: number) =>
      updateDocumentProposal(
        seed.db,
        session,
        { ref: document.resultRef, body: `draft ${command}`, rationale: "Independent draft" },
        documentProposalMutationCommand(session, "update_document", command),
      );
    const first = await update(8101);
    const second = await update(8102);
    expect(first.result_ref).not.toBe(second.result_ref);
    const proposals = await seed.db
      .select()
      .from(documentProposals)
      .where(eq(documentProposals.documentId, document.id));
    expect(proposals).toHaveLength(2);
    expect(
      proposals.map((proposal) => ({
        state: proposal.state,
        base: proposal.baseRevisionId,
        parent: proposal.parentProposalId,
      })),
    ).toEqual([
      { state: "pending", base: document.revision.id, parent: null },
      { state: "pending", base: document.revision.id, parent: null },
    ]);
    expect(
      await seed.db
        .select()
        .from(documentRevisions)
        .where(eq(documentRevisions.documentId, document.id)),
    ).toHaveLength(1);
  });

  it.each(["same-command", "distinct-commands"] as const)(
    "fences concurrent %s repair drafts and retires their exact capability",
    async (kind) => {
      const r = await repairFixture();
      const holder = await caseSession("repair update holder");
      const first = await caseSession("repair update 1");
      const second = await caseSession("repair update 2");
      const command = documentProposalMutationCommand(r.session, "update_document", 8001);
      const secondCommand =
        kind === "same-command"
          ? command
          : documentProposalMutationCommand(r.session, "update_document", 8002);
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM documents WHERE id=$1 FOR UPDATE", [
        r.initial.document.id,
      ]);
      const one = observe(updateDocumentProposal(first.db, r.session, r.args, command));
      let two: typeof one | undefined;
      try {
        expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
        two = observe(updateDocumentProposal(second.db, r.session, r.args, secondCommand));
        expect(await env.waitUntilBlocked(second)).not.toHaveLength(0);
      } finally {
        await holder.query("COMMIT");
      }
      const outcomes = await Promise.all([one, two]);
      const proposals = await seed.db
        .select()
        .from(documentProposals)
        .where(
          and(
            eq(documentProposals.taskId, r.f.goal.taskId),
            eq(documentProposals.documentId, r.initial.document.id),
          ),
        );
      expect(proposals).toHaveLength(kind === "same-command" ? 1 : 2);
      expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(2);
      expect(proposals[0]).toMatchObject({
        baseRevisionId: r.changed.revision.id,
        baseProposalId: r.initial.proposal.row.id,
        state: "pending",
      });
      expect(await repairRecords(r.f)).toHaveLength(1);
      if (kind === "distinct-commands") {
        if (!outcomes[0].ok || !outcomes[1].ok) throw new Error("repair drafts missing");
        const refs = [outcomes[0].value.result_ref, outcomes[1].value.result_ref] as const;
        await expect(submitRepair(r, [...refs])).rejects.toThrow("one proposal per document");
        const replacement = await submitRepair(r, [refs[0]]);
        await freezeDirect(r.f, undefined, replacement);
        const { effect } = await publicationEffect(r.f, "", replacement.attemptId);
        const publisher = await caseSession("selected repair publisher");
        const [lease] = await claimEffects(publisher.db, { effectIds: [effect.id], limit: 1 });
        if (!lease) throw new Error("selected repair lease missing");
        expect((await settleFrozen(publisher, lease, [])).outcome).toBe("applied");
        expect(
          await seed.db
            .select()
            .from(events)
            .where(
              and(
                eq(events.taskId, r.f.goal.taskId),
                eq(events.eventType, "GoalDocumentPublicationRepairSettled"),
              ),
            ),
        ).toHaveLength(1);
        await expect(submitRepair(r, [refs[1]])).rejects.toThrow();
        const policy = await resolveResultPolicy(seed.db, r.f.goal.taskId);
        await expect(
          collectResultItems(seed.db, {
            projectId: r.f.goal.projectId,
            taskId: r.f.goal.taskId,
            attemptId: ulid(),
            policy,
            include: [refs[1]],
            exclude: [],
            previousAttempt: null,
            repository: null,
            expectedCycle: 1,
          }),
        ).rejects.toThrow(/base|current|goal tip/);

        expect(
          await seed.db
            .select()
            .from(documentRevisions)
            .where(eq(documentRevisions.documentId, r.initial.document.id)),
        ).toHaveLength(3);
        expect(
          (
            await seed.db
              .select()
              .from(goalDocumentHeads)
              .where(eq(goalDocumentHeads.goalTaskId, r.f.goal.taskId))
          )[0]?.state,
        ).toBe("published");
      }
    },
  );

  it.each(["repair", "child"] as const)(
    "keeps the manifest generation when %s publishes first against late child acceptance",
    async (first) => {
      const r = await repairFixture();
      const late = await r.f.child();
      const proposed = await r.f.propose(late, r.initial.proposal.result_ref, "late child content");
      const submitted = await r.f.submit(late, proposed.result_ref);
      const repaired = await updateDocumentProposal(
        seed.db,
        r.session,
        r.args,
        documentProposalMutationCommand(r.session, "update_document", 8010),
      );
      const parsed = parseDocumentTaskRefSource(repaired.result_ref);
      if (parsed?.kind !== "documentProposal") throw new Error("repair proposal ref missing");
      const [repair] = await seed.db
        .select()
        .from(documentProposals)
        .where(
          and(
            eq(documentProposals.documentId, r.initial.document.id),
            eq(documentProposals.number, parsed.proposal),
          ),
        );
      if (!repair) throw new Error("repair proposal missing");
      const replacement = await submitRepair(r, [repaired.result_ref]);
      await freezeDirect(r.f, undefined, replacement);
      const publication = await publicationEffect(r.f, "", replacement.attemptId);
      expect(publication.frozen.goalDocumentManifest?.[0]).toMatchObject({
        generation: 1,
        proposalId: r.initial.proposal.row.id,
        publicationProposalId: repair.id,
      });
      const publisher = await caseSession("repair publisher");
      const accepter = await caseSession("late child accepter");
      const holder = await caseSession("repair child document holder");
      const [lease] = await claimEffects(publisher.db, {
        effectIds: [publication.effect.id],
        limit: 1,
      });
      if (!lease) throw new Error("repair publication lease missing");
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM documents WHERE id=$1 FOR UPDATE", [
        r.initial.document.id,
      ]);
      const publish = () => observe(settleFrozen(publisher, lease, []));
      const accept = () =>
        observe(acceptResultAttempt(accepter.db, r.f.acceptance(late.taskId, submitted)));
      const operation = first === "repair" ? publish() : accept();
      let other: ReturnType<typeof publish> | ReturnType<typeof accept> | undefined;
      try {
        expect(await env.waitUntilBlocked(first === "repair" ? publisher : accepter)).toContain(
          holder.pid,
        );
        other = first === "repair" ? accept() : publish();
        expect(
          await env.waitUntilBlocked(first === "repair" ? accepter : publisher),
        ).not.toHaveLength(0);
      } finally {
        await holder.query("COMMIT");
      }
      const outcomes = await Promise.all([operation, other]);
      expect(outcomes[0].ok).toBe(true);
      expect(outcomes[1].ok).toBe(false);
      const [head] = await seed.db
        .select()
        .from(goalDocumentHeads)
        .where(eq(goalDocumentHeads.goalTaskId, r.f.goal.taskId));
      expect(head).toMatchObject(
        first === "repair"
          ? { state: "published", generation: 1, proposalId: r.initial.proposal.row.id }
          : { state: "pending", generation: 2, proposalId: proposed.row.id },
      );
      expect(
        (await seed.db.select().from(documents).where(eq(documents.id, r.initial.document.id)))[0]
          ?.body,
      ).toBe(first === "repair" ? r.args.body : "global edit");
    },
  );
});
