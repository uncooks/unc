import { fixtureGitProbe, scaffoldVerifiedGitTask } from "../helpers/verified-git-execution";
import { readStateFactSubjects } from "../helpers/forge-state";
import {
  agents,
  artifacts,
  events,
  pendingAgentInputs,
  projectGitRemotes,
  taskEffects,
  taskDormantEpisodeOwners,
  taskResults,
  tasks,
  todos,
} from "@/server/db/schema";
import { encryptAppSecret } from "@/server/app-secrets/aead";
import { applyDormancyPark } from "@/server/task-state/seams/dormancy";
import { readDeliverableReviewOwnerId } from "@/server/engine/task-owner-state";
import { flushBackgroundWork } from "@/server/engine/background";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { deliverOrQueueToAgent } from "@/server/engine/delivery";
import { resumeTaskFromFailed } from "@/server/engine/review";
import { resumeReviewForTest } from "../helpers/review-resume";
import * as gitProviders from "@/server/git/provider";
import { defaultProjectRemote } from "@/server/git/project-remotes";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import {
  localReadySessions,
  markRuntimeReady,
  markRuntimeUnready,
} from "@/server/runtime/connection";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { EFFECT_HANDLERS } from "@/server/task-state/effects/routing";
import { resolveTaskState } from "@/server/task-state/resolve";
import { and, eq } from "drizzle-orm";
import { createHash } from "node:crypto";
import { ulid } from "ulid";
import { beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask, seedCoveringUserChat } from "../helpers/fixtures";
import { ingestAndDrainForgeFacts } from "../helpers/forge-routing";
import { acceptRuntimeCommand, checkedSpyOn } from "../helpers/runtime-command-mocks";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { seedAccount, seedTestGitPat } from "../helpers/secrets";

beforeEach(() => {
  process.env.VITEST = "true";
});

function githubWebhookTarget(owner: { projectId: string; accountId: string }) {
  return {
    id: owner.projectId,
    accountId: owner.accountId,
    repoUrl: "https://github.com/o/r",
    gitProvider: "github" as const,
    forgeRepoId: "123",
  };
}

async function scaffoldReviewTask(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  opts?: { withWorker?: boolean },
) {
  return scaffoldTask(db, { taskStatus: "review", ...opts });
}

async function scaffoldFailedExecuteTask(db: Awaited<ReturnType<typeof createTestDatabase>>["db"]) {
  return scaffoldTask(db, { taskStatus: "failed" });
}

async function scaffoldReleasedReview(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  incarnation: string,
) {
  const s = await scaffoldVerifiedGitTask(db, {
    taskStatus: "running",
    coordinatorState: "unknown",
  });
  const result = await seedSubmittedResultV2(db, s.taskId);
  const rt = await createTestRuntime(db, { accountId: s.accountId });
  await connectTestRuntime(db, rt.runtimeId);
  await db
    .update(agents)
    .set({
      state: "unknown",
      pid: null,
      runtimeId: rt.runtimeId,
      turnIncarnationId: incarnation,
      restartAttempts: 0,
    })
    .where(eq(agents.id, s.coordinator.id));
  const anchor = new Date(Date.now() - 120_000);
  await db.update(tasks).set({ dormancyStartedAt: anchor }).where(eq(tasks.id, s.taskId));
  const parked = await applyDormancyPark(db, {
    taskId: s.taskId,
    now: new Date(),
    anchor,
    agents: await db.select().from(agents).where(eq(agents.taskId, s.taskId)),
  });
  expect(parked.parked).toBe(true);
  const [episode] = await db
    .select()
    .from(taskDormantEpisodeOwners)
    .where(eq(taskDormantEpisodeOwners.taskId, s.taskId));
  expect(episode).toMatchObject({ dormantEventId: parked.lifecycleEventId, returnPhase: "assess" });
  if (!episode) throw new Error("review dormant episode missing");
  expect(await resolveTaskState(db, s.taskId)).toMatchObject({
    phase: "assess",
    assessMode: "dormant",
  });
  expect(await readDeliverableReviewOwnerId(db, s.taskId, 1)).toBe(result.attemptId);
  return { s, rt, episode, result };
}

describe("resumeTaskFromReviewInTransaction", () => {
  it("wakes a released review in place: the durable wake owns the spawn and the chat stays queued", async () => {
    const probe = vi
      .spyOn(gitProviders.RuntimeGitProvider.prototype, "probe")
      .mockImplementation(fixtureGitProbe);
    onTestFinished(() => {
      probe.mockRestore();
    });
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, rt, episode, result } = await scaffoldReleasedReview(
        db,
        "11111111-1111-4111-8111-111111111111",
      );

      const input = {
        kind: "user_chat",
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        payload: "the exact review comment",
        interruptAfterInput: false,
        notificationId: "finite-wake-owner",
        triggeringEventId: await seedCoveringUserChat(db, s.taskId, "the exact review comment"),
        recordSystemInput: false,
      } as const;
      await deliverOrQueueToAgent(db, input);
      await flushBackgroundWork();
      await deliverOrQueueToAgent(db, input);
      await flushBackgroundWork();

      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, input.notificationId));
      const wakes = await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId));
      const [owner] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({
        payload: input.payload,
        triggeringEventId: input.triggeringEventId,
        dispatchClaimedAt: null,
        deliveryAttemptId: null,
        sentSpawnIncarnationId: null,
      });
      expect(wakes.filter((effect) => effect.effectKind === "runtime_wake")).toHaveLength(1);
      expect(wakes.find((effect) => effect.effectKind === "runtime_wake")).toMatchObject({
        runtimeId: rt.runtimeId,
        agentId: String(s.coordinator.id),
        executionGeneration: owner?.executionGeneration,
        spawnIncarnationId: owner?.turnIncarnationId,
        state: "pending",
      });
      // The pending wake remains the sole spawn owner until its dispatcher
      // claims it. Replaying the producer does not consume restart budget.
      expect(owner).toMatchObject({ state: "unknown", restartAttempts: 0 });
      // The chat woke the coordinator without leaving review.
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "assess",
        assessMode: "deliverable",
      });
      const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      expect(task?.dormantReleasedAt).toBeNull();
      const lifecycle = await db
        .select({ type: events.eventType, payload: events.payload })
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.lifecycleSubjectKind, "task")));
      const resumes = lifecycle.filter((row) => row.type === "TaskResumed");
      expect(resumes).toHaveLength(1);
      expect(resumes[0]?.payload).toMatchObject({
        dormantEventId: episode.dormantEventId,
        phase: "assess",
      });
      expect(await readDeliverableReviewOwnerId(db, s.taskId, 1)).toBe(result.attemptId);
      expect(
        (await db.select().from(taskResults).where(eq(taskResults.id, result.resultId)))[0]
          ?.currentAttemptId,
      ).toBe(result.attemptId);
      expect(
        await db
          .select()
          .from(taskDormantEpisodeOwners)
          .where(eq(taskDormantEpisodeOwners.taskId, s.taskId)),
      ).toHaveLength(0);
      const repairs = wakes.filter(
        (effect) =>
          effect.effectKind === "db_repair" &&
          JSON.stringify(effect.payload).includes("conversation_wake:"),
      );
      expect(repairs).toHaveLength(1);
      expect(repairs[0]).toMatchObject({
        conversationWakeRequiresPendingInput: true,
        result: { childEffectId: wakes.find((effect) => effect.effectKind === "runtime_wake")?.id },
      });

      const dispatched: string[] = [];
      const handlers = {
        ...EFFECT_HANDLERS,
        runtime_wake: (effect: (typeof wakes)[number]) => {
          dispatched.push(effect.id);
          return Promise.resolve({ outcome: "succeeded" as const });
        },
      };
      const wake = wakes.find((effect) => effect.effectKind === "runtime_wake");
      if (!wake) throw new Error("runtime wake missing");
      expect(
        await runEffectSweep(db, {
          effectIds: [wake.id],
          kinds: ["runtime_wake"],
          handlers,
          now: wake.availableAt,
        }),
      ).toMatchObject({
        claimed: 1,
        completed: 1,
      });
      expect(await runEffectSweep(db, { kinds: ["runtime_wake"], handlers })).toMatchObject({
        claimed: 0,
        completed: 0,
      });
      expect(dispatched).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a duplicate legacy spawn while a successful wake projection is delayed", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, rt, episode, result } = await scaffoldReleasedReview(
        db,
        "22222222-2222-4222-8222-222222222222",
      );

      const input = {
        kind: "user_chat",
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        payload: "replayed review comment",
        interruptAfterInput: false,
        notificationId: "finite-delayed-projection",
        triggeringEventId: await seedCoveringUserChat(db, s.taskId, "replayed review comment"),
        recordSystemInput: false,
      } as const;
      const session = localReadySessions().find((ready) => ready.runtimeId === rt.runtimeId);
      if (!session) throw new Error("fixture session missing");
      markRuntimeUnready(session.runtimeId, session.connectionId, session.activeConnectionSeq);
      await deliverOrQueueToAgent(db, input);
      await flushBackgroundWork();
      const repairs = (
        await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))
      ).filter(
        (effect) =>
          effect.effectKind === "db_repair" &&
          JSON.stringify(effect.payload).includes("conversation_wake:"),
      );
      expect(repairs).toHaveLength(1);
      const repair = repairs[0];
      if (!repair) throw new Error("finite wake repair missing");
      expect(repair).toMatchObject({
        state: "pending",
        conversationWakeRequiresPendingInput: true,
      });
      markRuntimeReady(session.runtimeId, session.connectionId, session.activeConnectionSeq);
      await runEffectSweep(db, { effectIds: [repair.id], now: repair.availableAt, limit: 1 });
      await flushBackgroundWork();
      const wakes = await db
        .select()
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_wake")));
      expect(wakes).toHaveLength(1);
      const originalPending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, input.notificationId));
      expect(originalPending).toHaveLength(1);
      const resumes = (await db.select().from(events).where(eq(events.taskId, s.taskId))).filter(
        (event) => event.eventType === "TaskResumed",
      );
      expect(resumes).toHaveLength(1);
      expect(resumes[0]?.payload).toMatchObject({
        dormantEventId: episode.dormantEventId,
        phase: "assess",
      });
      expect(await readDeliverableReviewOwnerId(db, s.taskId, 1)).toBe(result.attemptId);
      await db
        .update(taskEffects)
        .set({ state: "succeeded", attemptState: "acked" })
        .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_wake")));

      markRuntimeReady(session.runtimeId, session.connectionId, session.activeConnectionSeq);
      const send = checkedSpyOn(
        await import("@/server/runtime/commands"),
        "sendRuntimeCommand",
      ).mockImplementation(acceptRuntimeCommand);
      try {
        await deliverOrQueueToAgent(db, input);
        await flushBackgroundWork();
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
      } finally {
        send.mockRestore();
      }

      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.notificationId, input.notificationId)),
      ).toEqual(originalPending);
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_wake"))),
      ).toMatchObject([
        { id: wakes[0]?.id, state: "succeeded", spawnIncarnationId: wakes[0]?.spawnIncarnationId },
      ]);
      const [owner] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(owner).toMatchObject({ state: "unknown", restartAttempts: 0 });
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.notificationId, input.notificationId)),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("delivery owns the triggering input in the same commit as assess → execute", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldReviewTask(db);
      await db
        .update(tasks)
        .set({ updatedAt: new Date(0) })
        .where(eq(tasks.id, s.taskId));
      await deliverOrQueueToAgent(db, {
        kind: "user_chat",
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        payload: "new review input",
        interruptAfterInput: false,
        notificationId: "review-input-ownership",
        triggeringEventId: await seedCoveringUserChat(db, s.taskId, "new review input"),
        recordSystemInput: false,
        assessmentIntent: "resume",
      });

      const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, "review-input-ownership"));
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "execute" });
      expect(task?.updatedAt.getTime()).toBeGreaterThan(0);
      expect(pending).toHaveLength(1);
      expect(pending[0]?.payload).toBe("new review input");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("review → running appends one TaskResumed lifecycle fact from the user", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldReviewTask(db);

      const flipped = await resumeReviewForTest(db, s.taskId, {
        userId: s.userId,
        source: "user",
      });
      expect(flipped).toBe(true);

      const taskRows = await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1);
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "execute" });
      expect(taskRows[0]?.updatedAt.getTime()).toBeGreaterThan(0);

      const eventRows = await db.select().from(events).where(eq(events.taskId, s.taskId));
      const resumeEvents = eventRows.filter(
        (event) => event.eventType === "TaskResumed" && event.payload.type === "TaskResumed",
      );
      expect(resumeEvents).toHaveLength(1);
      expect(resumeEvents[0]?.source).toBe("user");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("review → running preserves ciGreenNotifiedAt (no duplicate ready-for-review push)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldReviewTask(db);
      // Simulate the first review having already notified the creator.
      const notifiedAt = new Date();
      await db.update(tasks).set({ ciGreenNotifiedAt: notifiedAt }).where(eq(tasks.id, s.taskId));

      const flipped = await resumeReviewForTest(db, s.taskId, {
        userId: s.userId,
        source: "user",
      });
      expect(flipped).toBe(true);

      const taskRows = await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1);
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "execute" });
      // The claim must survive the bounce so a task returning to review does not
      // re-announce the same ready state.
      expect(taskRows[0]?.ciGreenNotifiedAt?.getTime()).toBe(notifiedAt.getTime());
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("review → running with system source emits a system lifecycle fact", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldReviewTask(db);

      const flipped = await resumeReviewForTest(db, s.taskId, {
        userId: "",
        source: "system",
      });
      expect(flipped).toBe(true);

      const eventRows = await db.select().from(events).where(eq(events.taskId, s.taskId));
      const resumeEvents = eventRows.filter(
        (event) => event.eventType === "TaskResumed" && event.payload.type === "TaskResumed",
      );
      expect(resumeEvents).toHaveLength(1);
      expect(resumeEvents[0]?.source).toBe("system");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("running → no-op, no event", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running" });

      const flipped = await resumeReviewForTest(db, s.taskId, {
        userId: s.userId,
        source: "user",
      });
      expect(flipped).toBe(false);

      expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "execute" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("planning → no-op (plan approval is the authoritative gate)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "planning" });

      const flipped = await resumeReviewForTest(db, s.taskId, {
        userId: s.userId,
        source: "user",
      });
      expect(flipped).toBe(false);

      expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "plan" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("completed → no-op (terminal status untouched)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "completed" });

      const flipped = await resumeReviewForTest(db, s.taskId, {
        userId: s.userId,
        source: "user",
      });
      expect(flipped).toBe(false);

      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "closed",
        outcome: "success",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("comment ingress does not bypass the routing-loop decision", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running" });

      const prNumber = 42;
      await db.insert(artifacts).values({
        seq: 1,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.coordinator.id,
        type: "pr",
        title: "PR",
        refData: {},
        prNumber,
        prUrl: "https://github.com/o/r/pull/42",
        createdAt: new Date(),
      });

      const webhookPayload = {
        action: "created",
        issue: { number: prNumber, pull_request: {} },
        comment: {
          id: 99,
          updated_at: "2026-10-20T10:00:00Z",
          body: "@unc please take a look",
          user: { login: "octocat", id: 1 },
        },
      };
      expect(
        await ingestAndDrainForgeFacts(db, {
          project: githubWebhookTarget(s),
          route: "project",
          event: "issue_comment",
          payload: webhookPayload,
          deliveryId: "resume-review-comment-99",
          payloadHash: createHash("sha256").update(JSON.stringify(webhookPayload)).digest("hex"),
        }),
      ).toMatchObject({ outcome: "done" });

      const eventRows = await db.select().from(events).where(eq(events.taskId, s.taskId));
      expect(
        eventRows.filter(
          (event) => event.eventType === "WebhookComment" || event.eventType === "SystemInput",
        ),
      ).toHaveLength(0);
      expect(await db.select().from(todos).where(eq(todos.taskId, s.taskId))).toHaveLength(0);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
      ).toHaveLength(0);
      const { integrationInbox } = await import("@/server/db/schema");
      expect(
        (await db.select().from(integrationInbox)).filter((row) => row.eventClass === "fresh"),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("comment ingress: role exists but no agent on task → status stays review (no spurious flip event)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // scaffoldTask creates a "dev" role but withWorker:false means no agent for it.
      const s = await scaffoldReviewTask(db, { withWorker: false });

      const prNumber = 7;
      await db.insert(artifacts).values({
        seq: 2,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.coordinator.id,
        type: "pr",
        title: "PR",
        refData: {},
        prNumber,
        prUrl: "https://github.com/o/r/pull/7",
        createdAt: new Date(),
      });

      const payload = {
        action: "created",
        issue: { number: prNumber, pull_request: {} },
        comment: { id: 1, body: "@dev please look", user: { login: "octocat", id: 1 } },
      };
      expect(
        await ingestAndDrainForgeFacts(db, {
          project: githubWebhookTarget(s),
          route: "project",
          event: "issue_comment",
          payload,
          deliveryId: "missing-role-agent",
          payloadHash: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
        }),
      ).toMatchObject({ outcome: "done" });
      const eventRows = await db.select().from(events).where(eq(events.taskId, s.taskId));
      expect(eventRows.filter((event) => event.eventType === "WebhookComment")).toHaveLength(0);
      expect(eventRows.filter((event) => event.eventType === "TaskResumed")).toHaveLength(0);

      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "assess",
        assessMode: "deliverable",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("concurrent callers append exactly one TaskResumed fact", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldReviewTask(db);

      const results = await Promise.all([
        resumeReviewForTest(db, s.taskId, { userId: s.userId, source: "user" }),
        resumeReviewForTest(db, s.taskId, { userId: s.userId, source: "user" }),
        resumeReviewForTest(db, s.taskId, { userId: s.userId, source: "user" }),
      ]);
      const winners = results.filter((r) => r).length;
      expect(winners).toBe(1);

      expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "execute" });

      const eventRows = await db.select().from(events).where(eq(events.taskId, s.taskId));
      expect(eventRows.filter((row) => row.eventType === "TaskResumed")).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("resumeTaskFromFailed", () => {
  it("failed → running appends the canonical TaskReopened lifecycle fact", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldFailedExecuteTask(db);

      const flipped = await resumeTaskFromFailed(db, s.taskId, {
        userId: s.userId,
        source: "user",
      });
      expect(flipped).toBe("reopened");

      expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "execute" });

      const eventRows = await db.select().from(events).where(eq(events.taskId, s.taskId));
      const reopened = eventRows.filter((e) => e.eventType === "TaskReopened").at(-1);
      expect(reopened?.payload).toMatchObject({
        type: "TaskReopened",
        previousCycle: 1,
        cycle: 2,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("running → no-op, no event (only flips from 'failed')", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running" });

      const flipped = await resumeTaskFromFailed(db, s.taskId, {
        userId: s.userId,
        source: "user",
      });
      expect(flipped).toBe("not_applicable");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("review → no-op (review uses its own exit command)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "review" });

      const flipped = await resumeTaskFromFailed(db, s.taskId, {
        userId: s.userId,
        source: "user",
      });
      expect(flipped).toBe("not_applicable");

      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "assess",
        assessMode: "deliverable",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("cancelled → no-op (terminal status untouched)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "cancelled" });

      const flipped = await resumeTaskFromFailed(db, s.taskId, {
        userId: s.userId,
        source: "user",
      });
      expect(flipped).toBe("not_applicable");

      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "closed",
        outcome: "abandoned",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("concurrent callers append one canonical TaskReopened fact", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldFailedExecuteTask(db);

      const results = await Promise.all([
        resumeTaskFromFailed(db, s.taskId, { userId: s.userId, source: "user" }),
        resumeTaskFromFailed(db, s.taskId, { userId: s.userId, source: "user" }),
        resumeTaskFromFailed(db, s.taskId, { userId: s.userId, source: "user" }),
      ]);
      const winners = results.filter((r) => r === "reopened").length;
      expect(winners).toBe(1);

      expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "execute" });

      const eventRows = await db.select().from(events).where(eq(events.taskId, s.taskId));
      expect(eventRows.filter((event) => event.eventType === "TaskReopened")).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

it("rejects a signed delivery for another repository at the pinned hook", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const s = await scaffoldReviewTask(db);
    const input = {
      project: githubWebhookTarget(s),
      route: "project" as const,
      event: "issue_comment",
      deliveryId: "another-repository",
      payloadHash: "b".repeat(64),
      payload: {
        repository: { id: 7 },
        action: "created",
        issue: { number: 42, pull_request: {} },
        comment: { id: 99, body: "@unc follow-up", user: { login: "writer", id: 1 } },
      },
    };
    expect((await ingestAndDrainForgeFacts(db, input)).outcome).toBe("repository_mismatch");
    expect(await readStateFactSubjects(db)).toHaveLength(0);
    expect(await db.select().from(todos).where(eq(todos.taskId, s.taskId))).toHaveLength(0);
    expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "assess" });
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it("journals signed comment copies without assignment when no routing loop is installed", async () => {
  const { db, pglite } = await createTestDatabase();
  const { ingestAndDrainForgeFacts } = await import("../helpers/forge-routing");
  try {
    const s = await scaffoldTask(db, { taskStatus: "running" });
    await db.insert(artifacts).values({
      seq: 3,
      id: ulid(),
      taskId: s.taskId,
      agentId: s.coordinator.id,
      type: "pr",
      title: "PR",
      refData: {},
      prNumber: 42,
      prUrl: "https://github.com/o/r/pull/42",
    });
    const input = {
      project: githubWebhookTarget(s),
      route: "project" as const,
      event: "issue_comment",
      payloadHash: "c".repeat(64),
      payload: {
        action: "created",
        repository: { id: 123 },
        issue: { number: 42, pull_request: {} },
        comment: {
          id: 99,
          updated_at: "2026-10-20T10:00:00Z",
          body: "`@unc` please check",
          user: { login: "octocat", id: 1 },
        },
      },
    };
    expect(
      (await ingestAndDrainForgeFacts(db, { ...input, deliveryId: "first-copy" })).outcome,
    ).toBe("done");
    expect(
      (await ingestAndDrainForgeFacts(db, { ...input, deliveryId: "second-copy" })).outcome,
    ).toBe("done");
    expect(
      (await ingestAndDrainForgeFacts(db, { ...input, deliveryId: "second-copy" })).outcome,
    ).toBe("duplicate");
    expect(await db.select().from(todos).where(eq(todos.taskId, s.taskId))).toHaveLength(0);
    expect(
      await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
    ).toHaveLength(0);
    expect(
      (await db.select().from(events).where(eq(events.taskId, s.taskId))).filter(
        (event) => event.eventType === "WebhookComment",
      ),
    ).toHaveLength(0);
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it("keeps a cleared check terminal when its delayed created delivery arrives", async () => {
  const { db, pglite } = await createTestDatabase();
  const { ingestAndDrainForgeFacts } = await import("../helpers/forge-routing");
  try {
    const s = await scaffoldTask(db, { withWorker: false });
    await db.insert(artifacts).values({
      seq: 4,
      id: ulid(),
      taskId: s.taskId,
      type: "pr",
      title: "PR",
      prNumber: 42,
      refData: { headSha: "a".repeat(40) },
    });
    for (const action of ["completed", "created"]) {
      await ingestAndDrainForgeFacts(db, {
        project: {
          id: s.projectId,
          accountId: s.accountId,
          repoUrl: "https://github.com/o/r",
          gitProvider: "github",
          forgeRepoId: null,
        },
        route: "project",
        event: "check_run",
        deliveryId: `cleared-${action}`,
        payloadHash: "a".repeat(64),
        payload: {
          action,
          check_run: {
            id: 123,
            name: "Tests",
            status: action === "completed" ? "completed" : "in_progress",
            conclusion: action === "completed" ? "cancelled" : null,
            check_suite: { head_sha: "a".repeat(40), pull_requests: [{ number: 42 }] },
          },
        },
      });
    }
    expect(
      (await db.select().from(artifacts).where(eq(artifacts.prNumber, 42)))[0]?.refData,
    ).not.toHaveProperty("ci_tests");
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it.each(["repository hook", "App first", "repository first"] as const)(
  "drops the configured App bot comment through %s",
  async (path) => {
    const { db, pglite } = await createTestDatabase();
    const { accountIntegrations } = await import("@/server/db/schema");
    const { ingestAndDrainForgeFacts } = await import("../helpers/forge-routing");
    const { stubFakeGithubAppEnv } = await import("../helpers/fake-github-app");
    const { vi } = await import("vitest");
    stubFakeGithubAppEnv(vi.stubEnv);
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      await db.insert(artifacts).values({
        seq: 5,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.coordinator.id,
        type: "pr",
        title: "Bot target",
        refData: {},
        prNumber: 42,
        prUrl: "https://github.com/o/r/pull/42",
      });
      const integrationId = ulid();
      await db.insert(accountIntegrations).values({
        id: integrationId,
        accountId: s.accountId,
        provider: "github_app",
        externalId: "42",
        displayName: "o",
        accessMode: "all_projects",
        config: {
          targetLogin: "o",
          targetType: "Organization",
          repositorySelection: "selected",
          suspendedAt: null,
          boundByUserId: null,
          coverageSyncedAt: new Date().toISOString(),
        },
        coverage: [{ repoId: "123", fullName: "o/r", key: "o/r" }],
      });
      const input = {
        project: {
          id: s.projectId,
          accountId: s.accountId,
          repoUrl: "https://github.com/o/r",
          gitProvider: "github" as const,
          forgeRepoId: "123",
        },
        route: "project" as const,
        event: "issue_comment",
        deliveryId: "old-bot-copy",
        payloadHash: "a".repeat(64),
        payload: {
          action: "created",
          repository: { id: 123 },
          issue: { number: 42, pull_request: {} },
          comment: {
            id: 700,
            updated_at: "2026-10-20T10:00:00Z",
            body: "@unc retry",
            user: { login: "unc-test[bot]", type: "Bot" },
          },
        },
      };
      const app = {
        ...input,
        project: { ...input.project, candidateRepoId: "123" },
        route: "app" as const,
        fence: { integrationId, lifecycleRevision: 0, accessRevision: 0 },
        appSlug: "unc-test",
        deliveryId: "app-bot-copy",
      };
      if (path === "App first") await ingestAndDrainForgeFacts(db, app);
      await ingestAndDrainForgeFacts(db, input);
      if (path === "repository first") await ingestAndDrainForgeFacts(db, app);
      expect(await readStateFactSubjects(db)).toHaveLength(0);
      expect(await db.select().from(todos).where(eq(todos.taskId, s.taskId))).toHaveLength(0);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
      ).toHaveLength(0);
    } finally {
      vi.unstubAllEnvs();
      await destroyTestDatabase(pglite);
    }
  },
);

it("keeps the newest terminal CI job when an older pipeline and pending copy arrive", async () => {
  const { db, pglite } = await createTestDatabase();
  const { handleCheckStartedInTransaction, handleCheckCompletedInTransaction } =
    await import("@/server/integrations/forge/artifact-state");
  try {
    const s = await scaffoldTask(db, { withWorker: false });
    const headSha = "b".repeat(40);
    const id = ulid();
    await db.insert(artifacts).values({
      seq: 6,
      id,
      taskId: s.taskId,
      type: "pr",
      title: "PR",
      prNumber: 42,
      refData: {
        headSha,
        repository: { provider: "github", host: "github.com", forgeRepoId: "123" },
      },
    });
    const [exactArtifact] = await db.select().from(artifacts).where(eq(artifacts.id, id));
    if (!exactArtifact) throw new Error("Missing check artifact");
    const project = {
      exactArtifact,
      source: {
        provider: "github" as const,
        host: "github.com",
        repoUrl: "https://github.com/o/r",
        forgeRepoId: "123",
      },
    };
    const job = { id: 200, key: "tests", name: "Tests", status: "failure" as const };
    await db.transaction((tx) =>
      handleCheckCompletedInTransaction(tx, project, {
        prNumber: 42,
        headSha,
        succeeded: [],
        failed: ["Tests"],
        progress: { pipelineId: 101, jobs: [job] },
      }),
    );
    for (const [pipelineId, jobId] of [
      [100, 199],
      [101, 200],
    ]) {
      await db.transaction((tx) =>
        handleCheckStartedInTransaction(tx, project, {
          prNumber: 42,
          headSha,
          running: ["Tests"],
          progress: { pipelineId, jobs: [{ ...job, id: jobId, status: "queued" }] },
        }),
      );
    }
    const [artifact] = await db.select().from(artifacts).where(eq(artifacts.id, id));
    expect(artifact?.refData).toMatchObject({
      ci_tests: "failure",
      ciRun: { pipelineId: 101, jobs: { tests: { id: 200, name: "Tests", status: "failure" } } },
    });
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it.each([
  { botScope: "this account and host", ignoredReason: "self_actor" },
  { botScope: "another host", ignoredReason: undefined },
  { botScope: "another account", ignoredReason: undefined },
])(
  "classifies signed GitLab notes from a bot on $botScope and deduplicates delivery",
  async ({ botScope, ignoredReason }) => {
    const { db, pglite } = await createTestDatabase();
    const { accountIntegrations, integrationInbox, webhookDeliveries } =
      await import("@/server/db/schema");
    try {
      const repoUrl = "https://gitlab.example:8443/o/r";
      const s = await scaffoldTask(db, { repository: { repoUrl, forgeRepoId: "7" } });
      const remote = await defaultProjectRemote(db, s);
      if (!remote) throw new Error("Missing fixture attachment");
      await seedTestGitPat(db, {
        accountId: s.accountId,
        gitProvider: "gitlab",
        origin: remote.origin,
        projectIds: [s.projectId],
        repositories: [remote],
      });
      await db
        .update(projectGitRemotes)
        .set({
          webhookSecret: encryptAppSecret(
            { table: "project_git_remotes", column: "webhook_secret_ciphertext", rowId: remote.id },
            `whsec_${Buffer.from("synthetic-gitlab-webhook-signing-key").toString("base64")}`,
          ),
        })
        .where(eq(projectGitRemotes.id, remote.id));
      const botAccount =
        botScope === "another account"
          ? (await seedAccount(db, { slug: "foreign-bot-owner" })).id
          : s.accountId;
      const botHost = botScope === "another host" ? "gitlab.example:9443" : new URL(repoUrl).host;
      await db.insert(accountIntegrations).values({
        id: ulid(),
        accountId: botAccount,
        provider: "gitlab_bot",
        externalId: `${botHost}#901`,
        coverage: [],
        displayName: "Bot",
        config: {
          host: botHost,
          botUserId: "901",
          botLogin: "bot",
          tokenKind: "project_access_token",
          tokenExpiresAt: null,
          coverageRefreshedAt: new Date().toISOString(),
          refreshSeq: 0,
          namespaces: [],
        },
      });
      const input = {
        project: {
          id: s.projectId,
          accountId: s.accountId,
          repoUrl,
          gitProvider: "gitlab" as const,
          forgeRepoId: "7",
        },
        route: "project" as const,
        event: "Note Hook",
        deliveryId: "bot-note",
        payloadHash: "a".repeat(64),
        payload: {
          project: { id: 7 },
          merge_request: { iid: 42 },
          user: { id: 901, username: "bot" },
          object_attributes: {
            id: 99,
            noteable_type: "MergeRequest",
            note: "@unc fix",
            author_id: 901,
            created_at: new Date().toISOString(),
          },
        },
      };
      expect((await ingestAndDrainForgeFacts(db, input)).outcome).toBe("done");
      expect((await ingestAndDrainForgeFacts(db, input)).outcome).toBe("duplicate");
      const receipts = await db.select().from(webhookDeliveries);
      expect(receipts).toMatchObject([
        { status: "done", remoteId: remote.id, retryRepoSnapshot: { signedGitlabMessage: true } },
      ]);
      expect(await readStateFactSubjects(db)).toHaveLength(0);
      const inbox = await db.select().from(integrationInbox);
      expect(inbox).toMatchObject([
        {
          eventClass: "fresh",
          envelope: {
            type: "gitlab.comment.created",
            actor: { providerUserId: "901", isBot: ignoredReason === "self_actor" },
          },
        },
      ]);
      expect(inbox[0]?.envelope.ignoredReason).toBe(ignoredReason);
      expect(await db.select().from(todos).where(eq(todos.taskId, s.taskId))).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);
