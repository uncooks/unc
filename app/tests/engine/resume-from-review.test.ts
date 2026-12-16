import { fixtureGitProbe, scaffoldVerifiedGitTask } from "../helpers/verified-git-execution";
import { readStateFactSubjects } from "../helpers/forge-state";
import {
  agents,
  artifacts,
  credentialAccounts,
  events,
  pendingAgentInputs,
  projects,
  taskEffects,
  taskDormantEpisodeOwners,
  taskResults,
  tasks,
  todos,
} from "@/server/db/schema";
import { applyDormancyPark } from "@/server/task-state/seams/dormancy";
import { readDeliverableReviewOwnerId } from "@/server/engine/task-owner-state";
import { flushBackgroundWork } from "@/server/engine/background";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { deliverOrQueueToAgent } from "@/server/engine/delivery";
import { projectRepoSelection, requireRepo } from "@/server/engine/repo";
import { resumeTaskFromFailed, resumeTaskFromReview } from "@/server/engine/review";
import { resolveGitCredential } from "@/server/git/credentials";
import * as gitProviders from "@/server/git/provider";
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

beforeEach(() => {
  process.env.VITEST = "true";
});

const originalCreateProvider = gitProviders.createGitProviderForProject;
async function authorizeWebhookCommenter(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  userId: string,
) {
  await db
    .insert(credentialAccounts)
    .values({ id: ulid(), providerId: "github", accountId: "1", userId });
  vi.spyOn(gitProviders, "createGitProviderForProject").mockImplementationOnce(
    async (connection, opts) => {
      const provider = await originalCreateProvider(connection, opts);
      provider.getCollaboratorPermission = async (input) => {
        const credential = await resolveGitCredential(connection, {
          projectId: opts.projectId,
          actor: null,
          op: "provider_read",
          operation: "getCollaboratorPermission",
        });
        opts.onCredentialUsed?.({ type: "getCollaboratorPermission", ...input }, credential);
        return { permission: "write", userId: input.userId };
      };
      return provider;
    },
  );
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

describe("resumeTaskFromReview", () => {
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

      const flipped = await resumeTaskFromReview(db, s.taskId, {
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

      const flipped = await resumeTaskFromReview(db, s.taskId, {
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

      const flipped = await resumeTaskFromReview(db, s.taskId, {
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

      const flipped = await resumeTaskFromReview(db, s.taskId, {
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

      const flipped = await resumeTaskFromReview(db, s.taskId, {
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

      const flipped = await resumeTaskFromReview(db, s.taskId, {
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
      await authorizeWebhookCommenter(db, s.userId);

      const prNumber = 42;
      await db.insert(artifacts).values({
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

      const project = (
        await db
          .select(projectRepoSelection())
          .from(projects)
          .where(eq(projects.id, s.projectId))
          .limit(1)
      )[0];
      if (!project) throw new Error("project not found");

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
          project: { ...project, ...requireRepo(project) },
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

      const project = (
        await db
          .select(projectRepoSelection())
          .from(projects)
          .where(eq(projects.id, s.projectId))
          .limit(1)
      )[0];
      if (!project) throw new Error("project not found");

      const payload = {
        action: "created",
        issue: { number: prNumber, pull_request: {} },
        comment: { id: 1, body: "@dev please look", user: { login: "octocat", id: 1 } },
      };
      expect(
        await ingestAndDrainForgeFacts(db, {
          project: { ...project, ...requireRepo(project) },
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
        resumeTaskFromReview(db, s.taskId, { userId: s.userId, source: "user" }),
        resumeTaskFromReview(db, s.taskId, { userId: s.userId, source: "user" }),
        resumeTaskFromReview(db, s.taskId, { userId: s.userId, source: "user" }),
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

  it("review → no-op (review is handled by resumeTaskFromReview, not this helper)", async () => {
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

describe("transactional project webhook ingest", () => {
  it("defers cores to state facts and rolls back semantic keys with failed core writes", async () => {
    const { db, pglite } = await createTestDatabase();
    const { ingestProjectWebhook } = await import("@/server/git/webhook-ingest");
    const { drainForgeStateFacts } = await import("../helpers/forge-routing");
    const { applyForgeStateFact } = await import("@/server/integrations/forge/state-facts");
    const { emptyWebhookCoreResult } = await import("@/server/integrations/forge/state-result");
    const { webhookDeliveries, integrationInbox, integrationInboxDeliveries } =
      await import("@/server/db/schema");
    const ciState = await import("@/server/integrations/forge/artifact-state");
    const ciCore = vi.spyOn(ciState, "handleCheckCompletedInTransaction");
    try {
      const s = await scaffoldReviewTask(db);
      const input = {
        project: {
          id: s.projectId,
          accountId: s.accountId,
          repoUrl: "https://github.com/o/r",
          gitProvider: "github" as const,
          forgeRepoId: null,
        },
        route: "project" as const,
        event: "check_run",
        deliveryId: "old-hook",
        payloadHash: "a".repeat(64),
        payload: {
          repository: { id: 7 },
          action: "completed",
          check_run: {
            id: 99,
            name: "test",
            status: "completed",
            conclusion: "success",
            check_suite: { head_sha: "a".repeat(40), pull_requests: [{ number: 1 }] },
          },
        },
      };
      ciCore.mockImplementation(async (tx) => {
        await tx
          .update(projects)
          .set({ description: "rolled-back-core" })
          .where(eq(projects.id, s.projectId));
        throw new Error("core failed");
      });
      expect((await ingestProjectWebhook(db, input)).outcome).toBe("done");
      expect(await readStateFactSubjects(db)).toHaveLength(0);
      expect(await db.select().from(webhookDeliveries)).toHaveLength(0);
      const [inbox] = await db
        .select()
        .from(integrationInbox)
        .where(eq(integrationInbox.eventClass, "provider_state_fact"));
      if (!inbox) throw new Error("state inbox missing");
      const [delivery] = await db
        .update(integrationInboxDeliveries)
        .set({ claimToken: crypto.randomUUID(), claimUntil: new Date(Date.now() + 60000) })
        .where(eq(integrationInboxDeliveries.inboxId, inbox.id))
        .returning();
      if (!delivery) throw new Error("state delivery missing");
      await expect(
        db.transaction((tx) => applyForgeStateFact(tx, { inbox, delivery })),
      ).rejects.toThrow("core failed");
      expect(await readStateFactSubjects(db)).toHaveLength(0);
      expect(
        (await db.select().from(projects).where(eq(projects.id, s.projectId)))[0]?.description,
      ).not.toBe("rolled-back-core");
      expect(
        (
          await db
            .select()
            .from(integrationInboxDeliveries)
            .where(eq(integrationInboxDeliveries.id, delivery.id))
        )[0]?.status,
      ).toBe("pending");
      ciCore.mockImplementation(async (tx) => {
        await tx
          .update(projects)
          .set({ description: "committed-core" })
          .where(eq(projects.id, s.projectId));
        return emptyWebhookCoreResult();
      });
      await db
        .update(integrationInboxDeliveries)
        .set({ claimToken: null, claimUntil: null })
        .where(eq(integrationInboxDeliveries.id, delivery.id));
      await drainForgeStateFacts(db);
      expect((await ingestProjectWebhook(db, { ...input, deliveryId: "app-copy" })).outcome).toBe(
        "duplicate",
      );
      await drainForgeStateFacts(db);
      expect(await readStateFactSubjects(db)).toHaveLength(1);
      expect(
        (await db.select().from(projects).where(eq(projects.id, s.projectId)))[0]?.description,
      ).toBe("committed-core");
    } finally {
      ciCore.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses an old-repo replay and preserves a done receipt when failure is recorded late", async () => {
    const { db, pglite } = await createTestDatabase();
    const { ingestAndDrainForgeFacts } = await import("../helpers/forge-routing");
    const { recordFailedProjectWebhook } = await import("@/server/git/webhook-ingest");
    const { webhookDeliveries } = await import("@/server/db/schema");
    try {
      const s = await scaffoldReviewTask(db);
      const input = {
        project: {
          id: s.projectId,
          accountId: s.accountId,
          repoUrl: "https://github.com/old/repo",
          gitProvider: "github" as const,
          forgeRepoId: null,
        },
        route: "project" as const,
        event: "issue_comment",
        deliveryId: "repointed",
        payloadHash: "b".repeat(64),
        payload: {},
      };
      await recordFailedProjectWebhook(db, input);
      expect((await ingestAndDrainForgeFacts(db, input)).outcome).toBe("rejected");
      await recordFailedProjectWebhook(db, input);
      expect((await db.select().from(webhookDeliveries))[0]).toMatchObject({
        status: "done",
        retryPayload: null,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

it("journals comment copies without a legacy assignment when no routing loop is installed", async () => {
  const { db, pglite } = await createTestDatabase();
  const { ingestAndDrainForgeFacts } = await import("../helpers/forge-routing");
  try {
    const s = await scaffoldTask(db, { taskStatus: "running" });
    await authorizeWebhookCommenter(db, s.userId);
    await db.insert(artifacts).values({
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
      project: {
        id: s.projectId,
        accountId: s.accountId,
        repoUrl: "https://github.com/o/r",
        gitProvider: "github" as const,
        forgeRepoId: null,
      },
      route: "project" as const,
      event: "issue_comment",
      payloadHash: "c".repeat(64),
      payload: {
        action: "created",
        repository: { id: 7 },
        issue: { number: 42, pull_request: {} },
        comment: {
          id: 99,
          updated_at: "2026-10-20T10:00:00Z",
          body: "`@unc` please check",
          user: { login: "octocat", id: 1 },
        },
      },
    };
    await ingestAndDrainForgeFacts(db, { ...input, deliveryId: "old-hook-copy" });
    await ingestAndDrainForgeFacts(db, { ...input, deliveryId: "app-copy" });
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

it.each(["old_hook", "replay", "app_first", "old_hook_first"] as const)(
  "drops the configured App bot comment through %s",
  async (path) => {
    const { db, pglite } = await createTestDatabase();
    const { accountIntegrations, webhookDeliveries } = await import("@/server/db/schema");
    const { ingestAndDrainForgeFacts } = await import("../helpers/forge-routing");
    const { recordFailedProjectWebhook } = await import("@/server/git/webhook-ingest");
    const { createProjectWebhookReplayer } = await import("@/server/git/webhook-delivery-recovery");
    const { stubFakeGithubAppEnv } = await import("../helpers/fake-github-app");
    const { vi } = await import("vitest");
    stubFakeGithubAppEnv(vi.stubEnv);
    try {
      const s = await scaffoldTask(db);
      await db.insert(artifacts).values({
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
        coverage: [{ repoId: "7", fullName: "o/r", key: "o/r" }],
      });
      await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, s.projectId));
      const input = {
        project: {
          id: s.projectId,
          accountId: s.accountId,
          repoUrl: "https://github.com/o/r",
          gitProvider: "github" as const,
          forgeRepoId: "7",
        },
        route: "project" as const,
        event: "issue_comment",
        deliveryId: "old-bot-copy",
        payloadHash: "a".repeat(64),
        payload: {
          action: "created",
          repository: { id: 7 },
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
        project: { ...input.project, candidateRepoId: "7" },
        route: "app" as const,
        fence: { integrationId, lifecycleRevision: 0, accessRevision: 0 },
        appSlug: "unc-test",
        deliveryId: "app-bot-copy",
      };
      if (path === "replay") {
        await recordFailedProjectWebhook(db, input);
        const token = "11111111-1111-4111-8111-111111111111";
        const [row] = await db
          .update(webhookDeliveries)
          .set({ recoveryClaimToken: token })
          .returning();
        if (!row) throw new Error("receipt missing");
        const result = await createProjectWebhookReplayer(db)(
          [{ ...row, recoveryClaimToken: token }],
          { now: new Date() },
        );
        expect(result.get(row.id)).toBe("requested");
      } else {
        if (path === "app_first")
          expect((await ingestAndDrainForgeFacts(db, app)).outcome).toBe("done");
        expect((await ingestAndDrainForgeFacts(db, input)).outcome).toBe(
          path === "app_first" ? "duplicate" : "done",
        );
        if (path === "old_hook_first")
          expect((await ingestAndDrainForgeFacts(db, app)).outcome).toBe("duplicate");
      }
      expect(await readStateFactSubjects(db)).toHaveLength(0);
      expect(await db.select().from(todos).where(eq(todos.taskId, s.taskId))).toHaveLength(0);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
      ).toHaveLength(0);
      expect(
        (await db.select().from(webhookDeliveries)).every((row) => row.status === "done"),
      ).toBe(true);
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
    await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, s.projectId));
    const headSha = "b".repeat(40);
    const id = ulid();
    await db.insert(artifacts).values({
      id,
      taskId: s.taskId,
      type: "pr",
      title: "PR",
      prNumber: 42,
      refData: {
        headSha,
        repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
      },
    });
    const [project] = await db
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, s.projectId));
    if (!project) throw new Error("project missing");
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

it.each([false, true])("keeps GitLab bot notes out of legacy cores, replay=%s", async (replay) => {
  const { db, pglite } = await createTestDatabase();
  const { accountIntegrations, webhookDeliveries } = await import("@/server/db/schema");
  const { recordFailedProjectWebhook } = await import("@/server/git/webhook-ingest");
  const { createProjectWebhookReplayer } = await import("@/server/git/webhook-delivery-recovery");
  const dispatch = await import("@/server/git/project-webhook-dispatch");
  const prState = await import("@/server/engine/pr-reconcile");
  const { emptyWebhookCoreResult } = await import("@/server/integrations/forge/state-result");
  const normalizer = dispatch.normalizeProjectWebhook;
  const normalize = vi.spyOn(dispatch, "normalizeProjectWebhook").mockImplementation((input) => {
    const normalized = normalizer(input);
    normalized.cores.push({ kind: "pr", payload: { prNumber: 42 } });
    return normalized;
  });
  const reconcile = vi
    .spyOn(prState, "armPrReconcile")
    .mockImplementation(() => Promise.resolve(emptyWebhookCoreResult()));
  try {
    const s = await scaffoldTask(db);
    await db
      .update(projects)
      .set({ repoUrl: "https://gitlab.example:8443/o/r", gitProvider: "gitlab" })
      .where(eq(projects.id, s.projectId));
    await db.insert(accountIntegrations).values({
      id: ulid(),
      accountId: s.accountId,
      provider: "gitlab_bot",
      externalId: "gitlab.example:8443#901",
      coverage: [],
      displayName: "Bot",
      config: {
        host: "gitlab.example:8443",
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
        repoUrl: "https://gitlab.example:8443/o/r",
        gitProvider: "gitlab" as const,
        forgeRepoId: null,
      },
      route: "project" as const,
      event: "Note Hook",
      deliveryId: "bot-note",
      payloadHash: "a".repeat(64),
      payload: {
        project: { id: 7 },
        merge_request: { iid: 42 },
        user: { id: 77, username: "bot" },
        object_attributes: {
          id: 99,
          noteable_type: "MergeRequest",
          note: "@unc fix",
          author_id: 901,
        },
      },
    };
    if (replay) {
      await recordFailedProjectWebhook(db, input);
      const token = "11111111-1111-4111-8111-111111111111";
      const [row] = await db
        .update(webhookDeliveries)
        .set({ recoveryClaimToken: token })
        .returning();
      if (!row) throw new Error("receipt missing");
      const result = await createProjectWebhookReplayer(db)(
        [{ ...row, recoveryClaimToken: token }],
        { now: new Date() },
      );
      expect(result.get(row.id)).toBe("requested");
    } else await ingestAndDrainForgeFacts(db, input);
    expect(normalize).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
    expect(await readStateFactSubjects(db)).toHaveLength(0);
    expect((await db.select().from(webhookDeliveries)).every((row) => row.status === "done")).toBe(
      true,
    );
    expect(await db.select().from(todos)).toHaveLength(0);
  } finally {
    normalize.mockRestore();
    reconcile.mockRestore();
    await destroyTestDatabase(pglite);
  }
});

it.each([false, true])(
  "suppresses only the duplicate review comment while keeping PR reconciliation, bot=%s",
  async (bot) => {
    const { db, pglite } = await createTestDatabase();
    const prState = await import("@/server/engine/pr-reconcile");
    const { emptyWebhookCoreResult } = await import("@/server/integrations/forge/state-result");
    const reconcile = vi
      .spyOn(prState, "armPrReconcile")
      .mockImplementation(() => Promise.resolve(emptyWebhookCoreResult()));
    try {
      const s = await scaffoldTask(db);
      const input = {
        project: {
          id: s.projectId,
          accountId: s.accountId,
          repoUrl: "https://github.com/o/r",
          gitProvider: "github" as const,
          forgeRepoId: null,
        },
        route: "project" as const,
        event: "pull_request_review_comment",
        appSlug: "unc-test",
        payloadHash: "a".repeat(64),
        payload: {
          action: "created",
          repository: { id: 7 },
          pull_request: { number: 42 },
          comment: {
            id: 99,
            body: "@unc fix",
            user: { login: bot ? "unc-test[bot]" : "writer", type: bot ? "Bot" : "User" },
          },
        },
      };
      await ingestAndDrainForgeFacts(db, { ...input, deliveryId: "first" });
      expect((await ingestAndDrainForgeFacts(db, { ...input, deliveryId: "second" })).outcome).toBe(
        "duplicate",
      );
      expect(reconcile).toHaveBeenCalledTimes(1);
    } finally {
      reconcile.mockRestore();
      await destroyTestDatabase(pglite);
    }
  },
);
