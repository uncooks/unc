import { getAuth } from "@/server/auth/auth";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  accounts,
  agents,
  artifacts,
  events,
  gitPushRequests,
  pendingAgentInputs,
  projects,
  resultAttemptPublications,
  resultAttempts,
  resultItems,
  resultReviews,
  runtimes,
  taskEffects,
  tasks,
  taskStates,
  webhookEffectStages,
} from "@/server/db/schema";
import { DORMANCY_PARK_STOP_REASON } from "@/server/engine/dormancy-wake";
import { projectRepoSelection } from "@/server/engine/repo";
import {
  publishProviderSignalReviewPostCommit,
  requestChangesForProviderSignalInTransaction,
} from "@/server/engine/results/provider-signal-review";
import { requestResultChangesAs } from "@/server/engine/results/review";
import { commitResultSubmission } from "@/server/engine/results/submission";
import {
  publishCommittedTaskMutation,
  publishCommittedTaskMutationWithoutPreImage,
} from "@/server/engine/user-signals";
import {
  publishMergeConflictNotice,
  handleCheckCompletedInTransaction,
} from "@/server/integrations/forge/artifact-state";
import {
  handleCheckCleared,
  handleCheckCompleted,
  handleCheckStarted,
  handleMergeConflictEvent,
  handleMergeConflictResolved,
} from "../helpers/forge-state";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import {
  markRuntimeReady,
  registerStubRuntimeSocket,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import { EFFECT_INTENT_SPECS } from "@/server/task-state/effects/intents";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { must } from "../helpers/assert";
import type { TestDb } from "../helpers/db";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask, signUpAndCreateOrganization, updateTaskPolicy } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { sealTestSecret } from "../helpers/secrets";

vi.mock("@/server/engine/user-signals", { spy: true });
vi.mock("@/server/git/provider", async () => ({
  ...(await vi.importActual<typeof import("@/server/git/provider")>("@/server/git/provider")),
  createGitProviderForProject: vi.fn(() => ({
    pushBranch: vi.fn(),
    createPullRequest: vi.fn(),
    getPullRequestStatus: vi.fn(),
    updatePullRequest: vi.fn(),
    createWebhook: vi.fn(() => Promise.resolve({ id: "test-webhook" })),
    deleteWebhook: vi.fn(() => Promise.resolve({ notFound: false })),

    getCheckRunDetails: vi.fn(() => Promise.resolve({ annotations: [] })),
    listFiles: vi.fn(() => Promise.resolve({ files: [], truncated: false })),
    listOpenMergeRequests: vi.fn(() => Promise.resolve([])),
  })),
}));

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock(actual.sendRuntimeCommand) };
});

const publishMock = vi.mocked(publishCommittedTaskMutationWithoutPreImage);

beforeEach(() => {
  process.env.VITEST = "true";
  resetRuntimeConnectionsForTests();
  vi.mocked(sendRuntimeCommand).mockClear();
  publishMock.mockClear();
  publishMock.mockResolvedValue(undefined);
  vi.mocked(publishCommittedTaskMutation).mockResolvedValue(undefined);
});

afterEach(() => {
  resetRuntimeConnectionsForTests();
});

async function adminCaller(db: TestDb) {
  const auth = await getAuth();
  const suffix = ulid().toLowerCase();
  const { headers, organizationId } = await signUpAndCreateOrganization({
    auth,
    email: `${suffix}@example.com`,
    password: "password12345",
    handle: `admin-${suffix}`,
    organizationHandle: `org-${suffix}`,
  });
  const ctx = await createTRPCContext(headers);
  ctx.db = db;
  return { caller: appRouter.createCaller(ctx), organizationId };
}

async function projectRow(db: TestDb, projectId: string) {
  const [project] = await db
    .select(projectRepoSelection())
    .from(projects)
    .where(eq(projects.id, projectId));
  if (!project) throw new Error("project missing");
  return project;
}

async function insertPrArtifact(
  db: TestDb,
  input: { taskId: string; agentId: number; prNumber: number; refData?: Record<string, string> },
) {
  const id = ulid();
  const owner = must((await db.select().from(tasks).where(eq(tasks.id, input.taskId)))[0], "owner");
  const initialProject = await projectRow(db, owner.projectId);
  if (!initialProject.forgeRepoId)
    await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, owner.projectId));
  const project = await projectRow(db, owner.projectId);
  await db.insert(artifacts).values({
    seq: 1,
    id,
    taskId: input.taskId,
    agentId: input.agentId,
    type: "pr",
    title: "Test PR",
    refData: {
      repository: {
        provider: project.gitProvider ?? "github",
        host: new URL(project.repoUrl ?? "https://github.com/o/r").host,
        forgeRepoId: project.forgeRepoId ?? "7",
      },
      ...input.refData,
    },
    prNumber: input.prNumber,
    prUrl: `https://github.com/o/r/pull/${String(input.prNumber)}`,
  });
  return id;
}

async function artifactRefData(db: TestDb, artifactId: string) {
  const [artifact] = await db.select().from(artifacts).where(eq(artifacts.id, artifactId));
  if (!artifact) throw new Error("artifact missing");
  return artifact.refData as Record<string, string>;
}

describe("project nudge toggles", () => {
  it("persists all project toggles through project.update", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, organizationId } = await adminCaller(db);
      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: `toggle-${ulid().toLowerCase()}`,
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );
      const updated = must(
        await caller.project.update({
          id: project.id,
          nudgeOnMergeConflict: false,
          autoResumeOnQuota: false,
        }),
        "updated project",
      );
      expect(updated).toMatchObject({
        nudgeOnMergeConflict: false,
        autoResumeOnQuota: false,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("records failed CI without an out-of-loop nudge", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const artifactId = await insertPrArtifact(db, {
        taskId: s.taskId,
        agentId: s.coordinator.id,
        prNumber: 99,
      });
      await handleCheckCompleted(await projectRow(db, s.projectId), {
        prNumber: 99,
        succeeded: [],
        failed: ["Tests"],
        errorByCheck: { Tests: "Build failed" },
        failedJobs: [{ name: "Tests", id: "123" }],
      });
      expect(await artifactRefData(db, artifactId)).toMatchObject({
        ci_tests: "failure",
        ci_tests_err: "Build failed",
      });
      // A GitHub check run settles its gate only; the head's chat settle
      // event comes from the settled commit-check inventory.
      expect(
        await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "WebhookCheckCompleted"))),
      ).toHaveLength(0);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves CI delivery to follow-up loops", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      await insertPrArtifact(db, {
        taskId: s.taskId,
        agentId: s.coordinator.id,
        prNumber: 88,
      });
      await handleCheckCompleted(await projectRow(db, s.projectId), {
        prNumber: 88,
        succeeded: [],
        failed: ["Tests"],
        errorByCheck: { Tests: "Build failed" },
        failedJobs: [{ name: "Tests", id: "123" }],
        outputSummary: "Some tests failed",
      });
      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, s.taskId));
      expect(pending).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("moves CI projection through running and cleared without a nudge", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const artifactId = await insertPrArtifact(db, {
        taskId: s.taskId,
        agentId: s.coordinator.id,
        prNumber: 70,
        refData: { ci_tests: "failure", ci_tests_err: "old", other: "keep" },
      });
      const project = await projectRow(db, s.projectId);
      const surfacePublisher = vi.mocked(publishCommittedTaskMutation);
      surfacePublisher.mockClear();
      await handleCheckStarted(project, { prNumber: 70, running: ["Tests"] });
      expect(await artifactRefData(db, artifactId)).toMatchObject({ ci_tests: "running" });
      expect(await artifactRefData(db, artifactId)).not.toHaveProperty("ci_tests_err");
      await handleCheckCleared(project, { prNumber: 70, cleared: ["Tests"] });
      expect(await artifactRefData(db, artifactId)).toEqual({
        other: "keep",
        repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
      });
      expect(surfacePublisher).toHaveBeenCalledTimes(2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("gates merge-conflict writes when the merge toggle is disabled", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const artifactId = await insertPrArtifact(db, {
        taskId: s.taskId,
        agentId: s.coordinator.id,
        prNumber: 55,
      });
      await db
        .update(projects)
        .set({ nudgeOnMergeConflict: false })
        .where(eq(projects.id, s.projectId));
      await handleMergeConflictEvent(await projectRow(db, s.projectId), {
        evidence: "git",
        prNumber: 55,
        targetBranch: "main",
      });
      expect(await artifactRefData(db, artifactId)).toEqual({
        repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
      });
      expect(
        await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "WebhookMergeConflict"))),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps the Forge merge-conflict fallback queued for a working coordinator", async () => {
    const { db, pglite } = await createTestDatabase();
    const delivery = await import("@/server/engine/delivery");
    const deliver = vi.spyOn(delivery, "deliverOrQueueToAgent");
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
      const artifactId = await insertPrArtifact(db, {
        taskId: s.taskId,
        agentId: s.coordinator.id,
        prNumber: 45,
      });
      const project = await projectRow(db, s.projectId);
      await handleMergeConflictEvent(project, {
        evidence: "git",
        prNumber: 45,
        targetBranch: "main",
      });
      const task = must((await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0], "task");
      const coordinator = must(
        (await db.select().from(agents).where(eq(agents.id, s.coordinator.id)))[0],
        "coordinator",
      );
      const artifact = must(
        (await db.select().from(artifacts).where(eq(artifacts.id, artifactId)))[0],
        "artifact",
      );
      const event = must(
        (
          await db
            .select()
            .from(events)
            .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "WebhookMergeConflict")))
        )[0],
        "merge conflict event",
      );
      deliver.mockClear();
      await publishMergeConflictNotice(
        db,
        project,
        {
          prNumber: 45,
          targetBranch: "main",
          repository: {
            provider: "github",
            host: "github.com",
            forgeRepoId: "7",
            repoUrl: must(project.repoUrl, "repo URL"),
          },
        },
        { task, coordinator, artifact, event },
      );
      expect(deliver).toHaveBeenCalledWith(
        db,
        expect.objectContaining({
          targetAgentId: s.coordinator.id,
          interruptAfterInput: false,
        }),
      );
    } finally {
      deliver.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["before_review", "before_fallback"] as const)(
    "does not queue or checkpoint a merge conflict after deletion starts (%s)",
    async (window) => {
      const { db, pglite } = await createTestDatabase();
      const review = await import("@/server/engine/results/provider-signal-review");
      const { mintTaskEventId } = await import("@/server/engine/events");
      const request = review.requestChangesForProviderSignal;
      const requestSpy = vi.spyOn(review, "requestChangesForProviderSignal");
      const checkpoint = vi.fn();
      try {
        const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
        const headSha = "c".repeat(40);
        const attempt =
          window === "before_review"
            ? await seedReviewedPublication(db, s, { prNumber: 51, headSha })
            : null;
        const artifactId = await insertPrArtifact(db, {
          taskId: s.taskId,
          agentId: s.coordinator.id,
          prNumber: 51,
          refData: { headSha },
        });
        const project = await projectRow(db, s.projectId);
        const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
        const [coordinator] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
        const [artifact] = await db.select().from(artifacts).where(eq(artifacts.id, artifactId));
        const [event] = await db
          .insert(events)
          .values({
            id: mintTaskEventId(),
            taskId: s.taskId,
            source: "system",
            eventType: "WebhookMergeConflict",
            payload: { type: "WebhookMergeConflict", headSha, prNumber: 51, targetBranch: "main" },
          })
          .returning();
        if (!task || !coordinator || !artifact || !event)
          throw new Error("merge notice fixture missing");
        const startDeletion = async () => {
          await db
            .update(accounts)
            .set({ deletionStartedAt: new Date() })
            .where(eq(accounts.id, s.accountId));
        };
        if (window === "before_review") await startDeletion();
        else
          requestSpy.mockImplementationOnce(async (...args) => {
            const reviewed = await request(...args);
            expect(reviewed).toBe(false);
            await startDeletion();
            return reviewed;
          });
        await publishMergeConflictNotice(
          db,
          project,
          {
            prNumber: 51,
            targetBranch: "main",
            repository: {
              provider: "github",
              host: "github.com",
              forgeRepoId: "7",
              repoUrl: must(project.repoUrl, "repo URL"),
            },
          },
          { task, coordinator, artifact, event },
          { retryErrors: true, checkpoint },
        );
        expect(requestSpy).toHaveBeenCalledOnce();
        expect(checkpoint).not.toHaveBeenCalled();
        expect(await changeRequests(db, s.taskId)).toEqual([]);
        expect(
          await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
        ).toEqual([]);
        if (attempt) expect(await attemptState(db, attempt.attemptId)).toBe("submitted");
      } finally {
        requestSpy.mockRestore();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("records and clears merge conflicts when the merge toggle is enabled", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const artifactId = await insertPrArtifact(db, {
        taskId: s.taskId,
        agentId: s.coordinator.id,
        prNumber: 44,
      });
      const project = await projectRow(db, s.projectId);
      await handleMergeConflictEvent(project, {
        evidence: "git",
        prNumber: 44,
        targetBranch: "main",
      });
      expect(await artifactRefData(db, artifactId)).toHaveProperty("merge_conflict");
      await handleMergeConflictResolved(project, { prNumber: 44 });
      expect(await artifactRefData(db, artifactId)).toMatchObject({ merge_conflict: "false" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

/**
 * A submitted Result attempt under review, published as pull request
 * `prNumber` from `headSha`. The task sits in deliverable assessment.
 */
async function seedReviewedPublication(
  db: TestDb,
  s: Awaited<ReturnType<typeof scaffoldTask>>,
  input: { prNumber: number; headSha: string; provider?: "github" | "gitlab" },
) {
  const provider = input.provider ?? "github";
  const repoUrl = `https://${provider === "github" ? "github.com" : "gitlab.example"}/o/r`;
  await db
    .update(projects)
    .set({ gitProvider: provider, repoUrl })
    .where(eq(projects.id, s.projectId));
  const { seedProjectGitToken } = await import("../helpers/secrets");
  await seedProjectGitToken(db, { accountId: s.accountId, projectId: s.projectId });
  const branch = `reviewed-${String(input.prNumber)}`;
  await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, s.projectId));
  await updateTaskPolicy(db, s.taskId, {
    deliveryCode: "required",
    resultRequirement: "required",
    validationEffort: "off",
  });
  await db.update(agents).set({ branchName: branch }).where(eq(agents.id, s.coordinator.id));
  const sourceArtifactId = ulid();
  await db.insert(artifacts).values({
    seq: 2,
    id: sourceArtifactId,
    projectId: s.projectId,
    taskId: s.taskId,
    agentId: s.coordinator.id,
    type: "commit",
    title: "Reviewed head",
    refData: { branch, sha: input.headSha, message: "Reviewed head" },
  });
  const attempt = await commitResultSubmission(db, {
    taskId: s.taskId,
    projectId: s.projectId,
    coordinatorAgentId: s.coordinator.id,
    executionGeneration: 0,
    expectedCycle: 1,
    request: {
      commandId: `reviewed-${String(input.prNumber)}`,
      summary: "Reviewed Code Result",
      include: [],
    },
    repository: {
      kind: "repository_snapshot",
      branch,
      headSha: input.headSha,
      provider,
      prNumber: null,
      prUrl: null,
      mergeCommitSha: null,
      providerReceipt: { state: "open" },
      sourceArtifactId,
    },
  });
  expect((await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]?.codeTarget).toBeNull();
  const [effect] = await db
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, s.taskId),
        eq(taskEffects.effectKind, "result_publish"),
        eq(taskEffects.target, attempt.attemptId),
      ),
    );
  let publicationCommandId = `reviewed-publication-${String(input.prNumber)}`;
  if (effect) {
    const intent = EFFECT_INTENT_SPECS.result_publish.payloadSchema.parse(effect.payload);
    publicationCommandId = intent.publicationCommandId;
    const runtime = await createTestRuntime(db, { accountId: s.accountId });
    await db.insert(gitPushRequests).values({
      id: ulid(),
      taskId: s.taskId,
      projectId: s.projectId,
      runtimeId: runtime.runtimeId,
      coordinatorAgentId: s.coordinator.id,
      repoUrl,
      forgeRepoId: "7",
      gitProvider: provider,
      defaultBranch: "main",
      branch,
      origin: "publication",
      ownerEffectId: effect.id,
      timeoutSeconds: 60,
      state: "succeeded",
      headSha: input.headSha,
      deadlineAt: new Date(),
      completedAt: new Date(),
    });
  }
  const [item] = await db
    .select({ id: resultItems.id })
    .from(resultItems)
    .where(and(eq(resultItems.attemptId, attempt.attemptId), eq(resultItems.role, "primary")))
    .limit(1);
  if (!item) throw new Error("reviewed Result primary item missing");
  await db.insert(resultAttemptPublications).values({
    id: ulid(),
    projectId: s.projectId,
    taskId: s.taskId,
    resultId: attempt.resultId,
    attemptId: attempt.attemptId,
    primaryItemId: item.id,
    provider,
    providerPullRequestId: String(input.prNumber),
    providerPullRequestNumber: input.prNumber,
    providerPullRequestUrl: `${repoUrl}/${provider === "github" ? "pull" : "-/merge_requests"}/${String(input.prNumber)}`,
    baseBranch: "main",
    headBranch: branch,
    submittedHeadSha: input.headSha,
    publicationCommandId,
  });
  const [state] = await db
    .select({ phase: taskStates.phase, assessMode: taskStates.assessMode })
    .from(taskStates)
    .where(eq(taskStates.taskId, s.taskId));
  expect(state).toEqual({ phase: "assess", assessMode: "deliverable" });
  return attempt;
}

async function attemptState(db: TestDb, attemptId: string) {
  const [row] = await db
    .select({ state: resultAttempts.state })
    .from(resultAttempts)
    .where(eq(resultAttempts.id, attemptId));
  return row?.state;
}

async function changeRequests(db: TestDb, taskId: string) {
  return db
    .select({ ingress: resultReviews.ingress, actorUserId: resultReviews.actorUserId })
    .from(resultReviews)
    .where(and(eq(resultReviews.taskId, taskId), eq(resultReviews.decision, "changes_requested")));
}

describe("provider signals on a reviewed Result attempt", () => {
  const reviewedHead = "a".repeat(40);

  it("sends goal-specific merge instructions on a conflicted reviewed goal Result", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        coordinatorState: "working",
        taskStatus: "review",
      });
      await updateTaskPolicy(db, s.taskId, { kind: "goal" });
      const attempt = await seedReviewedPublication(db, s, { prNumber: 89, headSha: reviewedHead });
      await insertPrArtifact(db, {
        taskId: s.taskId,
        agentId: s.coordinator.id,
        prNumber: 89,
        refData: { headSha: reviewedHead },
      });
      const project = await projectRow(db, s.projectId);
      await handleMergeConflictEvent(project, {
        evidence: "git",
        prNumber: 89,
        targetBranch: "main",
      });
      expect(await attemptState(db, attempt.attemptId)).toBe("changes_requested");
      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, s.taskId));
      expect(pending).toHaveLength(1);
      expect(pending[0]?.payload).toContain(
        "Create a new goal child with `create_child` to merge `origin/main`",
      );
      expect(pending[0]?.payload).toContain(
        "If the goal is at 100%, call `set_task_progress` with a value below 100 to reopen it.",
      );
      expect(pending[0]?.payload).toContain("`set_task_progress(100)` and `submit_result`");
      expect(pending[0]?.payload).not.toContain("rebase");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    ["merge conflict", "already disconnected"],
    ["merge conflict", "disconnected"],
    ["merge conflict", "replaced"],
    ["CI failure", "already disconnected"],
    ["CI failure", "disconnected"],
    ["CI failure", "replaced"],
  ] as const)(
    "records %s feedback and queues its nudge after the socket is %s before fetch dispatch",
    async (signal, change) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
        const attempt = await seedReviewedPublication(db, s, {
          prNumber: 80,
          headSha: reviewedHead,
        });
        await insertPrArtifact(db, {
          taskId: s.taskId,
          agentId: s.coordinator.id,
          prNumber: 80,
          refData: { headSha: reviewedHead },
        });
        const { runtimeId } = await createTestRuntime(db, {
          accountId: s.accountId,
        });
        const authority = registerStubRuntimeSocket(runtimeId);
        await db
          .update(runtimes)
          .set({
            status: "connected",
            activeConnectionId: authority.connectionId,
            activeConnectionSeq: authority.activeConnectionSeq,
            connectionLeaseAt: new Date(),
          })
          .where(eq(runtimes.id, runtimeId));
        markRuntimeReady(runtimeId, authority.connectionId, authority.activeConnectionSeq);
        await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
        await db.update(agents).set({ runtimeId }).where(eq(agents.id, s.coordinator.id));
        const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
          "@/server/runtime/commands",
        );
        if (change === "already disconnected" && signal === "merge conflict") {
          resetRuntimeConnectionsForTests();
          await db
            .update(runtimes)
            .set({ status: "disconnected" })
            .where(eq(runtimes.id, runtimeId));
        } else
          vi.mocked(sendRuntimeCommand).mockImplementationOnce((...args) => {
            expect(args[1].type).toBe("FetchRepo");
            if (change === "disconnected") resetRuntimeConnectionsForTests();
            else registerStubRuntimeSocket(runtimeId);
            return actual.sendRuntimeCommand(...args);
          });
        const project = await projectRow(db, s.projectId);
        if (signal === "merge conflict") {
          await handleMergeConflictEvent(project, {
            evidence: "git",
            prNumber: 80,
            targetBranch: "main",
            pipelineId: 100,
          });
        } else {
          await handleCheckCompleted(project, {
            prNumber: 80,
            succeeded: [],
            failed: ["Tests"],
            headSha: reviewedHead,
          });
        }
        expect(await attemptState(db, attempt.attemptId)).toBe(
          signal === "merge conflict" ? "changes_requested" : "submitted",
        );
        expect(await changeRequests(db, s.taskId)).toEqual(
          signal === "merge conflict" ? [{ ingress: "git_webhook", actorUserId: null }] : [],
        );
        const pending = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, s.taskId));
        expect(pending).toHaveLength(signal === "merge conflict" ? 1 : 0);
        if (signal === "merge conflict") {
          expect(pending[0]?.notificationId).toMatch(/^provider-result-feedback:/);
          expect(pending[0]?.payload).toContain("main");
        } else expect(sendRuntimeCommand).not.toHaveBeenCalled();
        // A GitHub check run writes no chat event of its own; a merge conflict does.
        const eventType =
          signal === "merge conflict" ? "WebhookMergeConflict" : "WebhookCheckCompleted";
        expect(
          await db
            .select()
            .from(events)
            .where(and(eq(events.taskId, s.taskId), eq(events.eventType, eventType))),
        ).toHaveLength(signal === "merge conflict" ? 1 : 0);
        if (change === "already disconnected" && signal === "merge conflict") {
          expect(sendRuntimeCommand).not.toHaveBeenCalled();
          const effect = must(
            (
              await db
                .select()
                .from(taskEffects)
                .where(
                  and(
                    eq(taskEffects.taskId, s.taskId),
                    eq(taskEffects.effectKind, "webhook_merge_conflict_notice"),
                  ),
                )
            )[0],
            "webhook effect",
          );
          expect(effect.state).toBe("succeeded");
          expect(
            (
              await db
                .select()
                .from(webhookEffectStages)
                .where(eq(webhookEffectStages.effectId, effect.id))
            )[0]?.stage,
          ).toBe("followup_queued");
        }
        if (signal === "merge conflict") {
          await handleMergeConflictEvent(project, {
            evidence: "git",
            prNumber: 80,
            targetBranch: "main",
            pipelineId: 100,
          });
        } else {
          await handleCheckCompleted(project, {
            prNumber: 80,
            succeeded: [],
            failed: ["Tests"],
            headSha: reviewedHead,
          });
        }
        expect(await changeRequests(db, s.taskId)).toHaveLength(
          signal === "merge conflict" ? 1 : 0,
        );
        expect(
          await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
        ).toHaveLength(signal === "merge conflict" ? 1 : 0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("does not run CI-green review actions from a webhook while the pinned runtime is disconnected", async () => {
    const { db, pglite } = await createTestDatabase();
    const notify = await import("@/server/engine/review-notify");
    const notifySpy = vi.spyOn(notify, "maybeNotifyTaskReview");
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
      await seedReviewedPublication(db, s, { prNumber: 81, headSha: reviewedHead });
      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });

      await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
      await db.update(agents).set({ runtimeId }).where(eq(agents.id, s.coordinator.id));
      await insertPrArtifact(db, {
        taskId: s.taskId,
        agentId: s.coordinator.id,
        prNumber: 81,
        refData: { headSha: reviewedHead, ci_tests: "running" },
      });
      const project = await projectRow(db, s.projectId);
      const payload = { prNumber: 81, succeeded: ["Tests"], failed: [], headSha: reviewedHead };
      await handleCheckCompleted(project, payload);
      expect(notifySpy).not.toHaveBeenCalled();
      const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      expect(task?.ciGreenNotifiedAt).toBeNull();
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, s.taskId),
              eq(taskEffects.effectKind, "webhook_ci_completion"),
            ),
          ),
      ).toEqual([]);
    } finally {
      notifySpy.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["foreign", "delayed", "unbound", "matching"])(
    "keeps %s per-check observations UI-only",
    async (scenario) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: false });
        const attempt = await seedReviewedPublication(db, s, {
          prNumber: 77,
          headSha: reviewedHead,
        });
        await insertPrArtifact(db, {
          taskId: s.taskId,
          agentId: s.coordinator.id,
          prNumber: 77,
          refData: { headSha: reviewedHead, ci_tests: "running" },
        });
        if (scenario === "foreign")
          await db
            .update(projects)
            .set({ forgeRepoId: "8", repoUrl: "https://github.com/o/fork" })
            .where(eq(projects.id, s.projectId));
        const project = await projectRow(db, s.projectId);
        const result = await db.transaction((tx) =>
          handleCheckCompletedInTransaction(tx, project, {
            prNumber: 77,
            succeeded: [],
            failed: ["Tests"],
            headSha: reviewedHead,
          }),
        );
        expect(result.effectIds).toHaveLength(0);
        expect(await attemptState(db, attempt.attemptId)).toBe("submitted");
        expect(await changeRequests(db, s.taskId)).toHaveLength(0);
        const { handleWebhookCiCompletion } =
          await import("@/server/task-state/effects/webhook-followups");
        expect(await handleWebhookCiCompletion()).toEqual({ outcome: "succeeded" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
  it("fences transactional CI decisions to the pending attempt, even on the same head", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const attempt = await seedReviewedPublication(db, s, { prNumber: 77, headSha: reviewedHead });
      const decision = await db.transaction((tx) =>
        requestChangesForProviderSignalInTransaction(
          tx,
          {
            taskId: s.taskId,
            prNumber: 77,
            repository: {
              provider: "github",
              host: "github.com",
              forgeRepoId: "7",
              repoUrl: "https://github.com/o/r",
            },
            headSha: reviewedHead,
            expectedAttemptId: ulid(),
            commandId: "stale-attempt-ci",
            feedback: "Tests failed",
          },
          { feedback: "none" },
        ),
      );
      expect(decision).toEqual({ decided: false, postCommit: null });
      expect(await attemptState(db, attempt.attemptId)).toBe("submitted");
      expect(await changeRequests(db, s.taskId)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rolls a fenced state-only decision back with the caller and publishes only after commit", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
      const attempt = await seedReviewedPublication(db, s, { prNumber: 77, headSha: reviewedHead });
      const input = {
        taskId: s.taskId,
        prNumber: 77,
        repository: {
          provider: "github" as const,
          host: "github.com",
          forgeRepoId: "7",
          repoUrl: "https://github.com/o/r",
        },
        headSha: reviewedHead,
        expectedAttemptId: attempt.attemptId,
        commandId: "atomic-ci",
        feedback: "Tests failed",
      };
      await expect(
        db.transaction(async (tx) => {
          await tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(eq(tasks.id, s.taskId))
            .for(TASK_ROW_LOCK);
          const decision = await requestChangesForProviderSignalInTransaction(tx, input, {
            feedback: "none",
          });
          expect(decision.decided).toBe(true);
          throw new Error("caller fence lost");
        }),
      ).rejects.toThrow("caller fence lost");
      expect(await attemptState(db, attempt.attemptId)).toBe("submitted");
      expect(await changeRequests(db, s.taskId)).toHaveLength(0);
      const decision = await db.transaction((tx) =>
        requestChangesForProviderSignalInTransaction(tx, input, { feedback: "none" }),
      );
      expect(decision.decided).toBe(true);
      if (!decision.postCommit) throw new Error("missing committed review publication");
      await publishProviderSignalReviewPostCommit(db, decision.postCommit);
      expect(await attemptState(db, attempt.attemptId)).toBe("changes_requested");
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
      ).toHaveLength(0);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("preserves the canonical park stop in a state-only decision without feedback or spawn", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const attempt = await seedReviewedPublication(db, s, { prNumber: 77, headSha: reviewedHead });
      const intentionalStopAt = new Date();
      await db
        .update(agents)
        .set({ intentionalStopAt, stopReason: DORMANCY_PARK_STOP_REASON })
        .where(eq(agents.id, s.coordinator.id));
      await requestResultChangesAs(
        db,
        {
          taskId: s.taskId,
          resultId: attempt.resultId,
          attemptId: attempt.attemptId,
          actor: { kind: "system", ingress: "git_webhook" },
          commandId: "parked-state-ci",
          feedback: "Tests failed",
        },
        { feedback: "none" },
      );
      const [coordinator] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(coordinator).toMatchObject({
        intentionalStopAt,
        stopReason: DORMANCY_PARK_STOP_REASON,
      });
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
      ).toHaveLength(0);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("includes feedback delivery policy in the durable review command identity", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const attempt = await seedReviewedPublication(db, s, { prNumber: 77, headSha: reviewedHead });
      const input = {
        taskId: s.taskId,
        resultId: attempt.resultId,
        attemptId: attempt.attemptId,
        actor: { kind: "system" as const, ingress: "git_webhook" as const },
        commandId: "policy-identity",
        feedback: "Tests failed",
      };
      const first = await requestResultChangesAs(db, input, { feedback: "none" });
      expect(await requestResultChangesAs(db, input, { feedback: "none" })).toMatchObject({
        reviewId: first.reviewId,
        replayed: true,
      });
      await expect(requestResultChangesAs(db, input)).rejects.toThrow(
        "command_id already belongs to a different Result review",
      );
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps review intact when a per-check webhook fails on the reviewed head", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
      const attempt = await seedReviewedPublication(db, s, { prNumber: 77, headSha: reviewedHead });
      await insertPrArtifact(db, { taskId: s.taskId, agentId: s.coordinator.id, prNumber: 77 });
      await handleCheckCompleted(await projectRow(db, s.projectId), {
        prNumber: 77,
        succeeded: [],
        failed: ["Tests"],
        errorByCheck: { Tests: "Build failed" },
        headSha: reviewedHead,
        failedJobs: [{ name: "Tests", id: "123" }],
      });
      expect(await attemptState(db, attempt.attemptId)).toBe("submitted");
      expect(await changeRequests(db, s.taskId)).toEqual([]);
      const [state] = await db
        .select({ phase: taskStates.phase })
        .from(taskStates)
        .where(eq(taskStates.taskId, s.taskId));
      expect(state?.phase).toBe("assess");
      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, s.taskId));
      expect(pending).toHaveLength(0);
      expect(
        await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "WebhookCheckCompleted"))),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps another submitted head under review without plain-input fallback", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
      const attempt = await seedReviewedPublication(db, s, { prNumber: 78, headSha: reviewedHead });
      await insertPrArtifact(db, { taskId: s.taskId, agentId: s.coordinator.id, prNumber: 78 });
      await handleCheckCompleted(await projectRow(db, s.projectId), {
        prNumber: 78,
        succeeded: [],
        failed: ["Tests"],
        errorByCheck: { Tests: "Build failed" },
        headSha: "b".repeat(40),
        failedJobs: [{ name: "Tests", id: "124" }],
      });
      expect(await attemptState(db, attempt.attemptId)).toBe("submitted");
      expect(await changeRequests(db, s.taskId)).toHaveLength(0);
      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, s.taskId));
      expect(pending).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("requests changes as the system when the reviewed head conflicts with the target", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
      const attempt = await seedReviewedPublication(db, s, { prNumber: 79, headSha: reviewedHead });
      await insertPrArtifact(db, {
        taskId: s.taskId,
        agentId: s.coordinator.id,
        prNumber: 79,
        refData: { headSha: reviewedHead },
      });
      await handleMergeConflictEvent(await projectRow(db, s.projectId), {
        evidence: "git",
        prNumber: 79,
        targetBranch: "main",
      });
      expect(await attemptState(db, attempt.attemptId)).toBe("changes_requested");
      expect(await changeRequests(db, s.taskId)).toEqual([
        { ingress: "git_webhook", actorUserId: null },
      ]);
      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, s.taskId));
      expect(pending).toHaveLength(1);
      expect(pending[0]?.notificationId).toMatch(/^provider-result-feedback:/);
      expect(pending[0]?.payload).toContain("main");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

it.each(
  (["github", "gitlab"] as const).flatMap((provider) =>
    ["fork", "replacement"].flatMap((change) =>
      ["push", "claim", "delayed"].map((phase) => ({ provider, change, phase })),
    ),
  ),
)(
  "fences mergeability across real repoint ($provider, $change, $phase)",
  async ({ provider, change, phase }) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
      const head = "a".repeat(40);
      const attempt = await seedReviewedPublication(db, s, {
        prNumber: 79,
        headSha: head,
        provider,
      });
      const project = await projectRow(db, s.projectId);
      const source = { provider, host: new URL(project.repoUrl ?? "").host, forgeRepoId: "7" };
      const artifactId = await insertPrArtifact(db, {
        taskId: s.taskId,
        agentId: s.coordinator.id,
        prNumber: 79,
        refData: { providerId: "79", headSha: head },
      });
      const { ingestPushInTransaction } = await import("@/server/integrations/forge/push-state");
      const { applyMergeabilityStatusInTransaction } =
        await import("@/server/integrations/forge/artifact-state");
      let effects: string[] = [];
      if (phase !== "push")
        await db.transaction((tx) => ingestPushInTransaction(tx, project, "main"));
      if (phase === "delayed") {
        const artifact = must(
          (await db.select().from(artifacts).where(eq(artifacts.id, artifactId)))[0],
          "artifact",
        );
        effects = (
          await db.transaction((tx) =>
            applyMergeabilityStatusInTransaction(tx, project, artifact, "conflict", {
              evidence: "git",
              prNumber: 79,
              targetBranch: "main",
            }),
          )
        ).effectIds;
        expect(effects).toHaveLength(1);
      }
      const { repointProjectRepository } = await import("@/server/git/webhook-setup");
      const { invalidateAgentExecutionTargets } =
        await import("@/server/engine/agent-execution-repo");
      const url = `https://${source.host}/o/${change === "fork" ? "fork" : "r"}`;
      expect(
        await repointProjectRepository(db, project, { repoUrl: url, forgeRepoId: "8" }, () =>
          invalidateAgentExecutionTargets(db, { executionProjectId: s.projectId }),
        ),
      ).toBe("ok");
      const before = await artifactRefData(db, artifactId);
      const { RuntimeGitProvider } = await import("@/server/git/provider");
      const read = vi
        .spyOn(RuntimeGitProvider.prototype, "getPullRequestStatus")
        .mockResolvedValue({
          id: "890",
          number: 79,
          state: "open",
          headSha: head,
          headBranch: "unrelated",
          targetBranch: "main",
          webUrl: `${url}/${provider === "github" ? "pull" : "-/merge_requests"}/79`,
          mergeable: false,
          mergeCommitSha: null,
          mergedAt: null,
        });
      try {
        if (phase === "push") {
          const currentProject = await projectRow(db, s.projectId);
          const result = await db.transaction((tx) =>
            ingestPushInTransaction(tx, currentProject, "main"),
          );
          expect(result.effectIds).toHaveLength(0);
        } else if (phase === "claim") {
          const [claimed] = await db
            .update(artifacts)
            .set({
              mergeabilityClaimToken: "foreign-claim",
              mergeabilityClaimUntil: new Date(Date.now() + 60_000),
              mergeabilityNextCheckAt: null,
            })
            .where(eq(artifacts.id, artifactId))
            .returning();
          const { runMergeabilityRecheck } = await import("@/server/engine/mergeability-recheck");
          await runMergeabilityRecheck(db, must(claimed, "claim"));
          expect(read).not.toHaveBeenCalled();
        } else {
          const [effect] = await db
            .update(taskEffects)
            .set({
              state: "leased",
              leaseToken: ulid(),
              leaseExpiresAt: new Date(Date.now() + 60_000),
            })
            .where(eq(taskEffects.id, must(effects[0], "effect id")))
            .returning();
          const { handleWebhookMergeConflictNotice } =
            await import("@/server/task-state/effects/webhook-followups");
          expect(await handleWebhookMergeConflictNotice(db, must(effect, "effect"))).toEqual({
            outcome: "succeeded",
          });
        }
        expect(await artifactRefData(db, artifactId)).toEqual(before);
        expect(await attemptState(db, attempt.attemptId)).toBe("submitted");
        expect(await changeRequests(db, s.taskId)).toHaveLength(0);
        expect(
          await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
        ).toHaveLength(0);
      } finally {
        read.mockRestore();
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);

it.each(["github", "gitlab"] as const)(
  "retains matching-source Result conflict feedback: %s",
  async (provider) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
      const head = "a".repeat(40);
      const attempt = await seedReviewedPublication(db, s, {
        prNumber: 79,
        headSha: head,
        provider,
      });
      await insertPrArtifact(db, {
        taskId: s.taskId,
        agentId: s.coordinator.id,
        prNumber: 79,
        refData: { providerId: "79", headSha: head },
      });
      const project = await projectRow(db, s.projectId);
      await handleMergeConflictEvent(project, {
        evidence: "git",
        prNumber: 79,
        targetBranch: "main",
      });
      expect(await attemptState(db, attempt.attemptId)).toBe("changes_requested");
      expect(await changeRequests(db, s.taskId)).toHaveLength(1);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
      ).toHaveLength(1);
      await handleMergeConflictEvent(project, {
        evidence: "git",
        prNumber: 79,
        targetBranch: "main",
      });
      expect(await changeRequests(db, s.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);

it("retains a same-head conflict obligation through checking and sends its deduplicated notice once", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
    const head = "a".repeat(40);
    const attempt = await seedReviewedPublication(db, s, {
      prNumber: 79,
      headSha: head,
      provider: "gitlab",
    });
    const artifactId = await insertPrArtifact(db, {
      taskId: s.taskId,
      agentId: s.coordinator.id,
      prNumber: 79,
      refData: { providerId: "79", headSha: head },
    });
    const project = await projectRow(db, s.projectId);
    const { applyMergeabilityStatusInTransaction } =
      await import("@/server/integrations/forge/artifact-state");
    const { handleWebhookMergeConflictNotice } =
      await import("@/server/task-state/effects/webhook-followups");
    const artifact = must(
      (await db.select().from(artifacts).where(eq(artifacts.id, artifactId)))[0],
      "artifact",
    );
    const armed = await db.transaction((tx) =>
      applyMergeabilityStatusInTransaction(tx, project, artifact, "conflict", {
        evidence: "git",
        prNumber: 79,
        targetBranch: "main",
      }),
    );
    const [leased] = await db
      .update(taskEffects)
      .set({ state: "leased", leaseToken: ulid(), leaseExpiresAt: new Date(Date.now() + 60_000) })
      .where(eq(taskEffects.id, must(armed.effectIds[0], "effect id")))
      .returning();
    const effect = must(leased, "effect");
    const confirmed = await artifactRefData(db, artifactId);
    await db
      .update(artifacts)
      .set({ refData: { ...confirmed, merge_conflict: "checking" } })
      .where(eq(artifacts.id, artifactId));
    expect(await handleWebhookMergeConflictNotice(db, effect)).toEqual({
      outcome: "waiting",
      reason: "merge conflict verification pending",
    });
    expect(await attemptState(db, attempt.attemptId)).toBe("submitted");
    const checking = must(
      (await db.select().from(artifacts).where(eq(artifacts.id, artifactId)))[0],
      "checking artifact",
    );
    const again = await db.transaction((tx) =>
      applyMergeabilityStatusInTransaction(tx, project, checking, "conflict", {
        evidence: "git",
        prNumber: 79,
        targetBranch: "main",
      }),
    );
    expect(again.effectIds).toEqual([]);
    expect(await handleWebhookMergeConflictNotice(db, effect)).toEqual({ outcome: "succeeded" });
    expect(await handleWebhookMergeConflictNotice(db, effect)).toEqual({ outcome: "succeeded" });
    expect(await attemptState(db, attempt.attemptId)).toBe("changes_requested");
    expect(await changeRequests(db, s.taskId)).toHaveLength(1);
    expect(
      await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
    ).toHaveLength(1);
  } finally {
    await destroyTestDatabase(pglite);
  }
});
