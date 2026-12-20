import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";
import { maybeNotifyGoalieOfResultAttempt } from "@/server/engine/results/review";
import { seedVerifiedCi } from "../helpers/task-review-state";
import { updateTaskPolicy } from "../helpers/fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  events,
  pendingAgentInputs,
  taskEffects,
  tasks,
  userNotifications,
  artifacts,
  resultAttemptPublications,
  resultAttempts,
  resultItems,
  resultValidationLinks,
  taskStates,
  validationRounds,
  validations,
} from "@/server/db/schema";
import { mcpSetTaskProgress } from "@/server/engine/goal-tools";
import { mcpAskUser } from "@/server/engine/todo-create";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";
import { expectProducedNotification } from "../helpers/notifications";
import { must } from "../helpers/assert";
import { resolveTaskState } from "@/server/task-state/resolve";
import { readTaskStatus } from "../helpers/task-lifecycle";
import { maybeNotifyTaskReview } from "@/server/engine/review-notify";
import { applyDormancyPark } from "@/server/task-state/seams/dormancy";
import { REVIEW_RELEASE_GRACE_MS } from "@/server/task-state/review-release-grace";
import { createTestRuntime, seedWorkflowWithTwoAgents } from "../helpers/runtime-fixtures";
import { ensureDeliverableReviewFixture } from "../helpers/task-review-state";
import { seedSubmittedResult } from "../helpers/result-fixtures";
import { lockedCiTask } from "@/server/integrations/forge/ci-pinned-owners";
import { requestsFor } from "@/server/integrations/forge/request-fence";
import { armRequest, pollRequest } from "@/server/integrations/forge/request-work";
import { RuntimeGitProvider } from "@/server/git/provider";

describe("goal-notify", () => {
  /** Goal progress and human questions commit pending notifications with delayed push delivery. */

  async function exactStateWitness(db: TestDb, taskId: string) {
    const state = await resolveTaskState(db, taskId);
    if (state === null) throw new Error("missing test goal state");
    return { expected_revision: state.revision, expected_cycle: state.cycle };
  }

  beforeEach(() => {
    process.env.VITEST = "true";
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Scaffold a running goal task with goal ownership and a goalie session. */
  async function makeGoal(db: TestDb) {
    const s = await scaffoldTask(db, {
      withWorker: false,
      taskNumber: 1,
      taskSlug: "goal-1",
      taskStatus: "running",
      coordinatorState: "working",
    });
    await updateTaskPolicy(db, s.taskId, { kind: "goal" });

    const session = buildMcpSession(s, "coordinator", {
      taskKind: "goal",
      isGoalie: true,
      scopeTaskId: s.taskId,
    });
    return { s, session };
  }

  async function reloadTask(db: TestDb, taskId: string) {
    return must(
      (await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1))[0],
      "task row",
    );
  }

  describe("mcpSetTaskProgress notifications", () => {
    it("producer matrix: goal-tools reached, pct=100 flips the goal to review and commits a pending goalReached notification", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { s, session } = await makeGoal(db);
        const res = await mcpSetTaskProgress(db, session, {
          pct: 100,
          note: "done",
          ...(await exactStateWitness(db, s.taskId)),
        });
        expect(res.reached).toBe(true);
        expect(await readTaskStatus(db, (await reloadTask(db, s.taskId)).id)).toBe("review");

        const effects = await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId));
        expect(
          effects.filter((effect) => effect.effectKind === "goal_reached_publish"),
        ).toHaveLength(1);
        expect(effects.filter((effect) => effect.effectKind === "web_push")).toEqual([]);
        const cards = await db
          .select()
          .from(userNotifications)
          .where(eq(userNotifications.taskId, s.taskId));
        expect(cards).toHaveLength(1);
        await expectProducedNotification(db, s, "goalReached", `review:${s.taskId}`);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("producer matrix: goal-tools milestone, pct<100 records progress and commits a pending goalMilestone notification", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { s, session } = await makeGoal(db);
        await mcpSetTaskProgress(db, session, {
          pct: 30,
          note: "wave 1 merged",
          ...(await exactStateWitness(db, s.taskId)),
        });
        expect((await reloadTask(db, s.taskId)).progressPct).toBe(30);

        const effects = await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId));
        expect(effects.filter((effect) => effect.effectKind === "web_push")).toEqual([]);
        const cards = await db
          .select()
          .from(userNotifications)
          .where(eq(userNotifications.taskId, s.taskId));
        expect(cards).toHaveLength(1);
        const first = await expectProducedNotification(
          db,
          s,
          "goalMilestone",
          `goal-progress:${s.taskId}`,
        );
        await mcpSetTaskProgress(db, session, {
          pct: 31,
          note: "too soon",
          ...(await exactStateWitness(db, s.taskId)),
        });
        const again = await expectProducedNotification(
          db,
          s,
          "goalMilestone",
          `goal-progress:${s.taskId}`,
        );
        expect(again.id).toBe(first.id);
        expect(again.body).toBe(first.body);
        expect(again.updatedAt).toEqual(first.updatedAt);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("goalie ask_user notification category", () => {
    it("producer matrix: todo-create goalInput, a goalie's own ask_user notifies with the goalInput category", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { s, session } = await makeGoal(db);
        const { todoId } = await mcpAskUser(db, session, {
          user: "testuser",
          questions: [{ content: "Which direction should the goal take?" }],
        });
        const cards = await db
          .select()
          .from(userNotifications)
          .where(eq(userNotifications.taskId, s.taskId));
        expect(cards).toHaveLength(1);
        await expectProducedNotification(db, s, "goalInput", `todo:${todoId}`);
        expect(cards[0]).toMatchObject({
          userId: s.userId,
          category: "goalInput",
          title: "Goal needs your input",
        });
        expect(
          await db.select().from(taskEffects).where(eq(taskEffects.effectKind, "web_push")),
        ).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("review-notify", () => {
  /** Review notification gates persist cards without push effects. */

  const NOW = new Date("2026-06-15T12:00:00Z");

  function must<T>(v: T | undefined): T {
    if (v === undefined) throw new Error("expected a row, got none");
    return v;
  }

  /** Seed a task parked in `review` (unqueued — this notification isn't queue-scoped). */
  async function setupReviewTask(db: TestDb, reviewEnteredAt = NOW) {
    const accountId = crypto.randomUUID();
    const { runtimeId } = await createTestRuntime(db, { accountId });
    const seed = await seedWorkflowWithTwoAgents(db, {
      workerRuntimeId: runtimeId,
      coordinatorRuntimeId: runtimeId,
      workerState: "idle",
    });
    const review = await ensureDeliverableReviewFixture(db, seed.taskId);
    if (!review.eligible) throw new Error("review fixture did not enter deliverable assessment");
    await db
      .update(taskStates)
      .set({ phaseChangedAt: reviewEnteredAt })
      .where(eq(taskStates.taskId, seed.taskId));
    return seed;
  }

  async function insertPrArtifact(
    db: TestDb,
    taskId: string,
    agentId: number,
    refData: Record<string, string>,
  ): Promise<void> {
    await insertNumberedPr(db, taskId, agentId, 1, {
      headSha: HEAD,
      ...refData,
    });
  }

  async function reloadTask(db: TestDb, taskId: string) {
    return must((await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1))[0]);
  }

  function previewNudges(db: TestDb, taskId: string) {
    return db
      .select()
      .from(pendingAgentInputs)
      .where(
        and(
          eq(pendingAgentInputs.taskId, taskId),
          eq(pendingAgentInputs.kind, "run_dev_server_nudge"),
        ),
      );
  }

  /** Park the review through the dormancy seam with every live agent in the snapshot. */
  async function parkReview(db: TestDb, taskId: string): Promise<void> {
    const anchor = new Date(NOW.getTime() - 120_000);
    await db.update(tasks).set({ dormancyStartedAt: anchor }).where(eq(tasks.id, taskId));
    const live = await db.select().from(agents).where(eq(agents.taskId, taskId));
    expect(
      await applyDormancyPark(db, {
        taskId,
        now: new Date(NOW.getTime() - 60_000),
        anchor,
        agents: live.filter((agent) => agent.pid !== null || agent.state !== "unknown"),
      }),
    ).toMatchObject({ parked: true });
  }

  const HEAD = "ab".repeat(20);

  /** A review task whose submitted Result attempt is the current one. */
  async function setupResultReviewTask(db: TestDb, reviewEnteredAt = NOW) {
    const accountId = crypto.randomUUID();
    const { runtimeId } = await createTestRuntime(db, { accountId });
    const seed = await seedWorkflowWithTwoAgents(db, {
      workerRuntimeId: runtimeId,
      coordinatorRuntimeId: runtimeId,
      workerState: "idle",
    });
    const result = await seedSubmittedResult(db, seed.taskId, "review-notify fixture");
    const review = await ensureDeliverableReviewFixture(db, seed.taskId);
    if (!review.eligible) throw new Error("review fixture did not enter deliverable assessment");
    await db
      .update(taskStates)
      .set({ phaseChangedAt: reviewEnteredAt })
      .where(eq(taskStates.taskId, seed.taskId));
    if (reviewEnteredAt < NOW) await insertPrArtifact(db, seed.taskId, seed.coordinatorAgentId, {});
    return { ...seed, ...result };
  }

  it("notifies the member of a user-managed child Result without a goalie content notice", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setupResultReviewTask(db, DWELL_AGO);
      const goal = await scaffoldTask(db, {
        accountId: s.accountId,
        userId: s.userId,
        withWorker: false,
        repository: false,
        taskNumber: 2,
        taskSlug: "review-goal",
      });
      await updateTaskPolicy(db, goal.taskId, { kind: "goal", projectId: s.projectId });
      await updateTaskPolicy(db, s.taskId, {
        goalTaskId: goal.taskId,
        relatedTaskId: goal.taskId,
        userManaged: true,
      });
      expect(
        await maybeNotifyGoalieOfResultAttempt(db, { taskId: s.taskId, attemptId: s.attemptId }),
      ).toBe("not_applicable");
      expect(await maybeNotifyTaskReview(db, s.taskId, NOW)).toBe(true);
      expect(
        await db.select().from(userNotifications).where(eq(userNotifications.taskId, s.taskId)),
      ).toEqual([expect.objectContaining({ category: "taskReview", userId: s.userId })]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("notifies only the owner for a workflow-backed manager Result", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setupResultReviewTask(db, DWELL_AGO);
      await updateTaskPolicy(db, s.taskId, { kind: "manager" });
      expect(await maybeNotifyTaskReview(db, s.taskId, NOW)).toBe(true);
      const notices = await db
        .select()
        .from(userNotifications)
        .where(eq(userNotifications.taskId, s.taskId));
      expect(notices).toHaveLength(1);
      expect(notices[0]?.userId).toBe(s.userId);
      expect(notices[0]?.category).toBe("taskReview");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  type ResultReviewSeed = Awaited<ReturnType<typeof setupResultReviewTask>>;

  async function insertResultRound(
    db: TestDb,
    s: ResultReviewSeed,
    status: "running" | "settled" | "cancelled",
  ): Promise<void> {
    await db.insert(validationRounds).values({
      id: ulid(),
      projectId: s.projectId,
      taskId: s.taskId,
      targetKind: "result",
      resultId: s.resultId,
      attemptId: s.attemptId,
      status,
      settledAt: status === "running" ? null : NOW,
    });
  }

  async function insertPublishEffect(
    db: TestDb,
    s: ResultReviewSeed,
    state: "pending" | "leased" | "dead",
    lastError: string | null = null,
  ): Promise<void> {
    await db.insert(taskEffects).values({
      id: ulid(),
      taskId: s.taskId,
      effectKind: "result_publish",
      target: s.attemptId,
      state,
      lastError,
      leaseToken: state === "leased" ? "lease" : null,
      leaseExpiresAt: state === "leased" ? new Date(NOW.getTime() + 60_000) : null,
      resultPublishStage: "intent",
      resultPublishCallAttempts: 0,
      originCycle: 1,
    });
  }

  async function insertDesignation(
    db: TestDb,
    s: ResultReviewSeed,
    opts: { prNumber: number; createdAt: Date },
  ): Promise<void> {
    const itemId = ulid();
    await db.insert(resultItems).values({
      id: itemId,
      projectId: s.projectId,
      attemptId: s.attemptId,
      position: 0,
      registeredType: "repository_snapshot",
      role: "primary",
      title: "b1",
      displayMetadata: { branch: "b1", headSha: HEAD },
      snapshotSourceTaskId: s.taskId,
      snapshotBranch: "b1",
      snapshotHeadSha: HEAD,
      snapshotProvider: "github",
    });
    const id = ulid();
    await db.insert(resultAttemptPublications).values({
      id,
      projectId: s.projectId,
      taskId: s.taskId,
      resultId: s.resultId,
      attemptId: s.attemptId,
      primaryItemId: itemId,
      provider: "github",
      providerPullRequestId: String(opts.prNumber + 100),
      providerPullRequestNumber: opts.prNumber,
      providerPullRequestUrl: `https://github.com/o/r/pull/${String(opts.prNumber)}`,
      baseBranch: "main",
      headBranch: "b1",
      submittedHeadSha: HEAD,
      publicationCommandId: `review-notify-fixture:${id}`,
      createdAt: opts.createdAt,
    });
  }

  async function settleRequest(
    db: TestDb,
    taskId: string,
    artifactId: string,
    sha: string,
  ): Promise<void> {
    const request = await db.transaction(async (tx) => {
      const owner = await lockedCiTask(tx, taskId, sha);
      const request =
        owner && requestsFor(owner, sha, "main").find((r) => r.artifactId === artifactId);
      if (!request) throw new Error("Missing exact fixture request");
      const id = await armRequest(tx, request, true);
      if (!id) throw new Error("Missing fixture request poll");
      return { id, request };
    });
    const { request: r } = request;
    const read = vi.spyOn(RuntimeGitProvider.prototype, "getPullRequestStatus").mockResolvedValue({
      id: r.requestId,
      number: r.number,
      state: "open",
      webUrl: r.url,
      headSha: r.sha,
      headBranch: r.branch,
      targetBranch: r.base,
      mergeable: true,
      mergeabilityState: "settled",
      sourceRepositoryId: r.repoId,
      targetRepositoryId: r.repoId,
      mergedAt: null,
      mergeCommitSha: null,
    });
    try {
      expect(await pollRequest(db, request.id)).toBe(true);
    } finally {
      read.mockRestore();
    }
  }

  async function insertNumberedPr(
    db: TestDb,
    taskId: string,
    agentId: number,
    prNumber: number,
    refData: (typeof artifacts.$inferInsert)["refData"],
    createdAt = NOW,
    settle = true,
  ): Promise<string> {
    const id = ulid();
    const [task] = await db
      .select({ projectId: tasks.projectId })
      .from(tasks)
      .where(eq(tasks.id, taskId));
    if (!task) throw new Error("Missing fixture task");
    const sample = await seedVerifiedCi(db, taskId, {
      ...refData,
      providerId: String(prNumber + 100),
      headBranch: "b1",
      providerTargetBranch: "main",
    });
    await db.insert(artifacts).values({
      ...(await allocateProjectArtifactSerial(db, taskId)),
      id,
      taskId,
      agentId,
      type: "pr",
      title: `PR ${String(prNumber)}`,
      prNumber,
      prUrl: `https://github.com/o/r/pull/${String(prNumber)}`,
      refData: sample,
      createdAt,
    });
    if (settle && typeof sample.headSha === "string")
      await settleRequest(db, taskId, id, sample.headSha);
    return id;
  }

  const DWELL_AGO = new Date(NOW.getTime() - REVIEW_RELEASE_GRACE_MS - 1_000);

  describe("maybeNotifyTaskReview", () => {
    it("does NOT notify a no-CI review task before the dwell elapses", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setupReviewTask(db, new Date(NOW.getTime() - 10_000)); // 10s < 60s

        const notified = await maybeNotifyTaskReview(db, s.taskId, NOW);

        expect(notified).toBe(false);
        expect(await db.select().from(userNotifications)).toEqual([]);
        const task = await reloadTask(db, s.taskId);
        expect(task.ciGreenNotifiedAt).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("producer matrix: review-notify, notifies a no-CI review task once the dwell has elapsed", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setupReviewTask(
          db,
          new Date(NOW.getTime() - REVIEW_RELEASE_GRACE_MS - 1_000),
        );

        await insertPrArtifact(db, s.taskId, s.coordinatorAgentId, {});
        const notified = await maybeNotifyTaskReview(db, s.taskId, NOW);

        expect(notified).toBe(true);
        const task = await reloadTask(db, s.taskId);
        expect(task.ciGreenNotifiedAt?.getTime()).toBe(NOW.getTime());
        const effects = await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId));
        expect(effects.filter((effect) => effect.effectKind === "web_push")).toEqual([]);
        const cards = await db
          .select()
          .from(userNotifications)
          .where(eq(userNotifications.taskId, s.taskId));
        expect(cards).toHaveLength(1);
        await expectProducedNotification(
          db,
          { taskId: s.taskId, accountId: s.accountId, userId: task.createdBy },
          "taskReview",
          `review:${s.taskId}`,
        );
        expect(cards[0]).toMatchObject({
          userId: task.createdBy,
          category: "taskReview",
          subjectRef: `review:${s.taskId}`,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("does NOT notify while a CI check is still running", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setupReviewTask(db);
        await insertPrArtifact(db, s.taskId, s.coordinatorAgentId, {
          ci_build: "success",
          ci_test: "running",
        });

        const notified = await maybeNotifyTaskReview(db, s.taskId, NOW);

        expect(notified).toBe(false);
        expect(await db.select().from(userNotifications)).toEqual([]);
        const task = await reloadTask(db, s.taskId);
        expect(task.ciGreenNotifiedAt).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("does NOT notify when a CI check has failed", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setupReviewTask(db);
        await insertPrArtifact(db, s.taskId, s.coordinatorAgentId, { ci_build: "failure" });

        const notified = await maybeNotifyTaskReview(db, s.taskId, NOW);

        expect(notified).toBe(false);
        expect(await db.select().from(userNotifications)).toEqual([]);
        const task = await reloadTask(db, s.taskId);
        expect(task.ciGreenNotifiedAt).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("notifies immediately (no dwell) when all CI checks are green", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setupReviewTask(db);
        await insertPrArtifact(db, s.taskId, s.coordinatorAgentId, {
          ci_build: "success",
          ci_test: "success",
        });
        // Recent review-enter: dwell NOT satisfied, but green CI doesn't need it.

        const notified = await maybeNotifyTaskReview(db, s.taskId, NOW);

        expect(notified).toBe(true);
        const task = await reloadTask(db, s.taskId);
        expect(task.ciGreenNotifiedAt?.getTime()).toBe(NOW.getTime());
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("is idempotent — a second call is a no-op once already notified", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setupReviewTask(db);
        await insertPrArtifact(db, s.taskId, s.coordinatorAgentId, { ci_build: "success" });

        expect(await maybeNotifyTaskReview(db, s.taskId, NOW)).toBe(true);
        const firstStamp = (await reloadTask(db, s.taskId)).ciGreenNotifiedAt;

        const later = new Date(NOW.getTime() + 5_000);
        expect(await maybeNotifyTaskReview(db, s.taskId, later)).toBe(false);
        const task = await reloadTask(db, s.taskId);
        expect(task.ciGreenNotifiedAt?.getTime()).toBe(firstStamp?.getTime());
        const effects = await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId));
        expect(effects.filter((effect) => effect.effectKind === "web_push")).toEqual([]);
        expect(
          await db.select().from(userNotifications).where(eq(userNotifications.taskId, s.taskId)),
        ).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("does NOT notify a task that isn't in review", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const accountId = crypto.randomUUID();
        const { runtimeId } = await createTestRuntime(db, {
          accountId,
        });
        const seed = await seedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });
        // Left at whatever status seeding produces ("running"/"created") — not "review".
        const notified = await maybeNotifyTaskReview(db, seed.taskId, NOW);
        expect(notified).toBe(false);
        expect(await db.select().from(userNotifications)).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    // Goals B4: goal tasks and their children never fire the generic per-task
    // review push (a reached goal is announced by notifyGoalReached; child reviews
    // are the goalie's job — surfacing every child would be per-child spam). The
    // suppression claims ciGreenNotifiedAt so the scheduler catch-up stops
    // re-selecting the row.
    it("suppresses (and claims) a goal child in review — no per-child spam", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setupReviewTask(db);
        // Green CI would otherwise notify immediately.
        await insertPrArtifact(db, s.taskId, s.coordinatorAgentId, { ci_build: "success" });
        // Mark this task as a goal child. Self-reference keeps the goalTaskId FK
        // satisfied (a real existing row) while exercising the `goalTaskId != null`
        // suppression branch.
        await updateTaskPolicy(db, s.taskId, { goalTaskId: s.taskId });

        const notified = await maybeNotifyTaskReview(db, s.taskId, NOW);

        expect(notified).toBe(false);
        expect(await db.select().from(userNotifications)).toEqual([]);
        const task = await reloadTask(db, s.taskId);
        expect(task.ciGreenNotifiedAt?.getTime()).toBe(NOW.getTime());
        expect(
          await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId)),
        ).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("suppresses (and claims) a parent-routed collab child in review", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setupReviewTask(db);
        await insertPrArtifact(db, s.taskId, s.coordinatorAgentId, { ci_build: "success" });
        await db.update(tasks).set({ runDevServer: true }).where(eq(tasks.id, s.taskId));
        const parent = await scaffoldTask(db, { withWorker: false, taskSlug: "collab-parent" });
        await updateTaskPolicy(db, parent.taskId, { kind: "collab" });
        await updateTaskPolicy(db, s.taskId, {
          goalTaskId: null,
          parentTaskId: parent.taskId,
          userManaged: false,
        });

        const notified = await maybeNotifyTaskReview(db, s.taskId, NOW);

        expect(notified).toBe(false);
        expect(await db.select().from(userNotifications)).toEqual([]);
        expect((await reloadTask(db, s.taskId)).ciGreenNotifiedAt?.getTime()).toBe(NOW.getTime());
        // The silent claim carries no preview reminder.
        expect(await previewNudges(db, s.taskId)).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("commits one preview nudge with the winning claim, and a repeat adds none", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setupReviewTask(db);
        await insertPrArtifact(db, s.taskId, s.coordinatorAgentId, { ci_build: "success" });
        await db.update(tasks).set({ runDevServer: true }).where(eq(tasks.id, s.taskId));

        expect(await maybeNotifyTaskReview(db, s.taskId, NOW)).toBe(true);
        const nudges = await previewNudges(db, s.taskId);
        expect(nudges).toEqual([expect.objectContaining({ targetAgentId: s.coordinatorAgentId })]);
        expect(
          (
            await db
              .select()
              .from(events)
              .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemInput")))
          ).filter((event) => JSON.stringify(event.payload).includes("run_dev_server_nudge")),
        ).toHaveLength(1);

        expect(await maybeNotifyTaskReview(db, s.taskId, new Date(NOW.getTime() + 5_000))).toBe(
          false,
        );
        expect(await previewNudges(db, s.taskId)).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("notifies a parked Result review once CI is green and queues the preview nudge with its wake", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setupResultReviewTask(db);
        await db.update(tasks).set({ runDevServer: true }).where(eq(tasks.id, s.taskId));
        await parkReview(db, s.taskId);
        expect(await resolveTaskState(db, s.taskId)).toMatchObject({
          phase: "assess",
          assessMode: "dormant",
        });
        await insertPrArtifact(db, s.taskId, s.coordinatorAgentId, { ci_build: "success" });

        expect(await maybeNotifyTaskReview(db, s.taskId, NOW)).toBe(true);
        expect(
          await db.select().from(userNotifications).where(eq(userNotifications.taskId, s.taskId)),
        ).toEqual([expect.objectContaining({ subjectRef: `review:${s.taskId}` })]);
        expect(await previewNudges(db, s.taskId)).toEqual([
          expect.objectContaining({
            targetAgentId: s.coordinatorAgentId,
            dispatchClaimedAt: null,
            sentSpawnIncarnationId: null,
          }),
        ]);
        const wakeOwners = (
          await db
            .select()
            .from(taskEffects)
            .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "db_repair")))
        ).filter((effect) => JSON.stringify(effect.payload).includes("conversation_wake:"));
        expect(wakeOwners).toEqual([
          expect.objectContaining({ conversationWakeRequiresPendingInput: true }),
        ]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("suppresses (and claims) a goal task in review", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setupReviewTask(db);
        await insertPrArtifact(db, s.taskId, s.coordinatorAgentId, { ci_build: "success" });
        await updateTaskPolicy(db, s.taskId, { kind: "goal" });

        const notified = await maybeNotifyTaskReview(db, s.taskId, NOW);

        expect(notified).toBe(false);
        expect(await db.select().from(userNotifications)).toEqual([]);
        const task = await reloadTask(db, s.taskId);
        expect(task.ciGreenNotifiedAt?.getTime()).toBe(NOW.getTime());
        expect(
          await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId)),
        ).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("maybeNotifyTaskReview Result readiness", () => {
    async function expectNotNotified(db: TestDb, s: ResultReviewSeed): Promise<void> {
      expect(await maybeNotifyTaskReview(db, s.taskId, NOW)).toBe(false);
      expect(await db.select().from(userNotifications)).toEqual([]);
      expect((await reloadTask(db, s.taskId)).ciGreenNotifiedAt).toBeNull();
    }

    it("holds while a Result validation round is running, notifies once it settles", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setupResultReviewTask(db, DWELL_AGO);
        await insertResultRound(db, s, "running");
        await expectNotNotified(db, s);

        await db
          .update(validationRounds)
          .set({ status: "settled", settledAt: NOW })
          .where(eq(validationRounds.taskId, s.taskId));
        expect(await maybeNotifyTaskReview(db, s.taskId, NOW)).toBe(true);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("holds while a deferred Result round is owed, notifies once its round settles", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setupResultReviewTask(db, DWELL_AGO);
        // A solo Result waiting for the coordinator review dream: validation is
        // required but no round, publication or PR exists yet.
        await db
          .update(resultAttempts)
          .set({ validationRequired: true })
          .where(eq(resultAttempts.id, s.attemptId));
        await expectNotNotified(db, s);

        const roundId = ulid();
        const validationId = ulid();
        await db.insert(validationRounds).values({
          id: roundId,
          projectId: s.projectId,
          taskId: s.taskId,
          targetKind: "result",
          resultId: s.resultId,
          attemptId: s.attemptId,
          status: "settled",
          settledAt: NOW,
        });
        await db.insert(validations).values({
          id: validationId,
          taskId: s.taskId,
          projectId: s.projectId,
          number: 30001,
          kind: "result",
          status: "completed",
          roundId,
          attemptId: s.attemptId,
          automatic: true,
        });
        await db.insert(resultValidationLinks).values({
          id: ulid(),
          projectId: s.projectId,
          taskId: s.taskId,
          resultId: s.resultId,
          attemptId: s.attemptId,
          validationId,
          validationTaskId: s.taskId,
        });
        expect(await maybeNotifyTaskReview(db, s.taskId, NOW)).toBe(true);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("holds while publication is pending, leased or retrying", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setupResultReviewTask(db, DWELL_AGO);
        await insertResultRound(db, s, "settled");
        await insertPublishEffect(db, s, "pending", "provider lookup failed");
        await expectNotNotified(db, s);
        await db
          .update(taskEffects)
          .set({
            state: "leased",
            lastError: null,
            leaseToken: "lease",
            leaseExpiresAt: new Date(NOW.getTime() + 60_000),
          })
          .where(eq(taskEffects.taskId, s.taskId));
        await expectNotNotified(db, s);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("notifies after the dwell when publication died without a designation", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setupResultReviewTask(db, DWELL_AGO);
        await insertPublishEffect(db, s, "dead", "Result publication stopped");
        expect(await maybeNotifyTaskReview(db, s.taskId, NOW)).toBe(true);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it.each(["CI green", "no CI"] as const)(
      "waits for exact %s inventory and live request proof before notifying",
      async (mode) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const s = await setupResultReviewTask(db, DWELL_AGO);
          await insertDesignation(db, s, { prNumber: 7, createdAt: NOW });
          const id = await insertNumberedPr(
            db,
            s.taskId,
            s.coordinatorAgentId,
            7,
            {
              headSha: HEAD,
              ...(mode === "CI green" ? { ci_tests: "success" } : {}),
            },
            NOW,
            false,
          );
          await expectNotNotified(db, s);
          await settleRequest(db, s.taskId, id, HEAD);
          if (mode === "no CI") {
            expect(
              await maybeNotifyTaskReview(
                db,
                s.taskId,
                new Date(NOW.getTime() + REVIEW_RELEASE_GRACE_MS - 1),
              ),
            ).toBe(false);
            expect(
              await db
                .select()
                .from(userNotifications)
                .where(eq(userNotifications.taskId, s.taskId)),
            ).toEqual([]);
          }
          const readyAt =
            mode === "no CI" ? new Date(NOW.getTime() + REVIEW_RELEASE_GRACE_MS) : NOW;
          await maybeNotifyTaskReview(db, s.taskId, readyAt);
          expect(
            await db.select().from(userNotifications).where(eq(userNotifications.taskId, s.taskId)),
          ).toHaveLength(1);
          expect(await maybeNotifyTaskReview(db, s.taskId, readyAt)).toBe(false);
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    it("measures the no-CI dwell from the designation", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setupResultReviewTask(db, DWELL_AGO);
        await insertDesignation(db, s, { prNumber: 7, createdAt: new Date(NOW.getTime() - 5_000) });
        await insertNumberedPr(db, s.taskId, s.coordinatorAgentId, 7, { headSha: HEAD });
        await expectNotNotified(db, s);

        const later = new Date(NOW.getTime() + REVIEW_RELEASE_GRACE_MS);
        expect(await maybeNotifyTaskReview(db, s.taskId, later)).toBe(true);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("holds when the designated PR records another head or none", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setupResultReviewTask(db, DWELL_AGO);
        await insertDesignation(db, s, { prNumber: 7, createdAt: DWELL_AGO });
        const id = await insertNumberedPr(
          db,
          s.taskId,
          s.coordinatorAgentId,
          7,
          {
            ci_build: "success",
          },
          NOW,
          false,
        );
        const [before] = await db.select().from(artifacts).where(eq(artifacts.id, id));
        if (!before) throw new Error("Missing designated request artifact");
        await expectNotNotified(db, s);

        await db
          .update(artifacts)
          .set({
            refData: { ...before.refData, headSha: "cd".repeat(20) },
          })
          .where(eq(artifacts.id, id));
        await expectNotNotified(db, s);

        await db
          .update(artifacts)
          .set({
            refData: { ...before.refData, headSha: HEAD.toUpperCase() },
          })
          .where(eq(artifacts.id, id));
        await seedVerifiedCi(db, s.taskId, { headSha: HEAD, ci_build: "success" });
        await settleRequest(db, s.taskId, id, HEAD);
        expect(await maybeNotifyTaskReview(db, s.taskId, NOW)).toBe(true);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("reads CI from the designated PR, not the newest PR artifact", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setupResultReviewTask(db, DWELL_AGO);
        await insertDesignation(db, s, { prNumber: 7, createdAt: DWELL_AGO });
        await insertNumberedPr(
          db,
          s.taskId,
          s.coordinatorAgentId,
          7,
          { headSha: HEAD, ci_build: "failure" },
          new Date(NOW.getTime() - 10_000),
        );
        await insertNumberedPr(db, s.taskId, s.coordinatorAgentId, 9, {
          headSha: "cd".repeat(20),
          ci_build: "success",
        });
        await expectNotNotified(db, s);

        await seedVerifiedCi(db, s.taskId, { headSha: HEAD, ci_build: "success" });
        await seedVerifiedCi(db, s.taskId, { headSha: "cd".repeat(20), ci_build: "running" });
        expect(await maybeNotifyTaskReview(db, s.taskId, NOW)).toBe(true);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

it("keeps the repo-less review grace but requires covered inventory for a pinned code task", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const scratch = await scaffoldTask(db, { withWorker: false, repository: false });
    const code = await scaffoldTask(db, { withWorker: false });
    const { readRemoteAuthoritativeCiReadiness: ready } =
      await import("@/server/integrations/forge/ci-readiness");
    const now = new Date();
    const afterGrace = new Date(now.getTime() + REVIEW_RELEASE_GRACE_MS);

    expect(await ready(db, scratch.taskId, { ci_test: "success" }, now, now)).toBe(true);
    expect(await ready(db, scratch.taskId, {}, now, now)).toBe(false);
    expect(await ready(db, scratch.taskId, {}, now, afterGrace)).toBe(true);
    expect(await ready(db, scratch.taskId, { ci_test: "failure" }, now, afterGrace)).toBe(false);

    const refData = {
      headSha: "a".repeat(40),
      ci_test: "success",
      repository: { provider: "github", host: "github.com", forgeRepoId: "123" },
    };
    expect(await ready(db, code.taskId, refData, now, afterGrace)).toBe(false);
    const sampled = await seedVerifiedCi(db, code.taskId, refData);
    expect(await ready(db, code.taskId, sampled, now, now)).toBe(true);
    expect(
      await ready(
        db,
        code.taskId,
        {
          ...sampled,
          repository: { ...refData.repository, forgeRepoId: "999" },
        },
        now,
        afterGrace,
      ),
    ).toBe(false);

    await db
      .update(tasks)
      .set({ remoteId: null, baseBranch: null })
      .where(eq(tasks.id, code.taskId));
    expect(await ready(db, code.taskId, sampled, now, afterGrace)).toBe(false);
  } finally {
    await destroyTestDatabase(pglite);
  }
});
