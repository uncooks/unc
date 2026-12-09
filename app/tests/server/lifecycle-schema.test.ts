import { runtimeStopPayloadSchema } from "@/server/task-state/effects/intents";
import { agentLifecycleEventPayloadSchema } from "@/lib/lifecycle-events";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import type { EventPayloadJson } from "@/server/db/json-types";
import {
  agents,
  events,
  fullSchema,
  providerEventReceipts,
  resultAttemptPublications,
  resultAttempts,
  resultItems,
  resultReviews,
  taskResults,
  taskDormantEpisodeOwners,
  taskEffectOrigins,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { describeDbError } from "@/server/db/error";
import { mintTaskEventId } from "@/server/engine/events";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";

async function expectConstraint(promise: PromiseLike<object>, name: string): Promise<void> {
  try {
    await promise;
    throw new Error(`expected ${name}`);
  } catch (error) {
    expect(describeDbError(error)?.constraint).toBe(name);
  }
}

const auditPayload = {
  type: "McpToolCall",
  tool: "lifecycle-test",
  args: "{}",
} satisfies EventPayloadJson;

describe("lifecycle event and publication schema", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let subject: ScaffoldResult;
  let other: ScaffoldResult;
  let cascade: ScaffoldResult;
  let taskBaselineId: string;
  let taskSuccessorId: string;
  let agentBaselineId: string;
  let auditEventId: string;

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
    subject = await scaffoldTask(db, {
      taskNumber: 6431,
      taskSlug: "lifecycle-subject",
      taskStatus: "created",
      withoutLifecycle: true,
    });
    other = await scaffoldTask(db, {
      taskNumber: 6432,
      taskSlug: "lifecycle-other",
      taskStatus: "created",
      withoutLifecycle: true,
    });
    cascade = await scaffoldTask(db, {
      taskNumber: 6433,
      taskSlug: "lifecycle-cascade",
      taskStatus: "created",
      withoutLifecycle: true,
    });

    const [taskBaseline] = await db
      .select({ id: events.id })
      .from(events)
      .where(
        and(eq(events.lifecycleTaskId, subject.taskId), eq(events.lifecycleSubjectKind, "task")),
      )
      .limit(1);
    if (!taskBaseline) throw new Error("canonical task baseline missing");
    taskBaselineId = taskBaseline.id;
    taskSuccessorId = mintTaskEventId();
    agentBaselineId = mintTaskEventId();
    auditEventId = mintTaskEventId();
    await db.insert(events).values([
      {
        id: taskSuccessorId,
        taskId: subject.taskId,
        agentId: null,
        eventType: "TaskExecutionStarted",
        source: "system",
        payload: auditPayload,
        lifecycleSubjectKind: "task",
        lifecycleTaskId: subject.taskId,
        lifecycleAgentId: null,
        previousLifecycleEventId: taskBaselineId,
      },
      {
        id: agentBaselineId,
        taskId: subject.taskId,
        agentId: subject.coordinator.id,
        eventType: "AgentLifecycleCreated",
        source: "system",
        payload: auditPayload,
        lifecycleSubjectKind: "agent",
        lifecycleTaskId: subject.taskId,
        lifecycleAgentId: subject.coordinator.id,
        previousLifecycleEventId: null,
      },
      {
        id: auditEventId,
        taskId: subject.taskId,
        agentId: subject.coordinator.id,
        eventType: "McpToolCall",
        source: "agent",
        payload: auditPayload,
      },
    ]);
    await db
      .update(taskStates)
      .set({
        lastLifecycleSubjectKind: "task",
        lastLifecycleEventId: taskSuccessorId,
        projectionUpdatedAt: new Date(),
      })
      .where(eq(taskStates.taskId, subject.taskId));
    await db
      .update(agents)
      .set({ lastLifecycleEventId: agentBaselineId, projectionUpdatedAt: new Date() })
      .where(eq(agents.id, subject.coordinator.id));
  });

  afterAll(async () => destroyTestDatabase(pglite));

  it("keeps dormant ownership outside the compact task-state projection", () => {
    expect(taskStates).not.toHaveProperty("dormantEventId");
    expect(taskStates).not.toHaveProperty("dormantReturnPhase");
  });

  it("registers accepted effect-origin and dormant-owner tables in the live schema", () => {
    expect(fullSchema.taskEffectOrigins).toBe(taskEffectOrigins);
    expect(fullSchema.taskDormantEpisodeOwners).toBe(taskDormantEpisodeOwners);
  });

  it("binds a dormant owner to an event from the same task", async () => {
    await expectConstraint(
      db.insert(taskDormantEpisodeOwners).values({
        taskId: other.taskId,
        dormantEventId: taskSuccessorId,
        returnPhase: "execute",
      }),
      "task_dormant_episode_owners_event_fkey",
    );
  });

  it("stores exact task and agent lifecycle cursors", async () => {
    const [state] = await db
      .select({
        kind: taskStates.lastLifecycleSubjectKind,
        last: taskStates.lastLifecycleEventId,
      })
      .from(taskStates)
      .where(eq(taskStates.taskId, subject.taskId));
    const [agent] = await db
      .select({ last: agents.lastLifecycleEventId })
      .from(agents)
      .where(eq(agents.id, subject.coordinator.id));
    expect(state).toEqual({ kind: "task", last: taskSuccessorId });
    expect(agent?.last).toBe(agentBaselineId);
  });

  it("rejects agent and non-lifecycle events as task lifecycle cursors", async () => {
    await expectConstraint(
      db
        .update(taskStates)
        .set({ lastLifecycleSubjectKind: "task", lastLifecycleEventId: agentBaselineId })
        .where(eq(taskStates.taskId, subject.taskId)),
      "task_states_last_lifecycle_event_fkey",
    );
    await expectConstraint(
      db
        .update(taskStates)
        .set({ lastLifecycleSubjectKind: "task", lastLifecycleEventId: auditEventId })
        .where(eq(taskStates.taskId, subject.taskId)),
      "task_states_last_lifecycle_event_fkey",
    );
  });

  // The custom cutover normalizes legacy ownership before contract DDL adds
  // events_task_agent_fkey. Enable these two tests with that schema change.
  it.skip("blocks direct agent deletion through the task-scoped event owner after cutover", async () => {
    await expectConstraint(
      db.delete(agents).where(eq(agents.id, subject.coordinator.id)),
      "events_task_agent_fkey",
    );
  });

  it("rejects duplicate baselines and successors", async () => {
    await expectConstraint(
      db.insert(events).values({
        id: mintTaskEventId(),
        taskId: subject.taskId,
        agentId: null,
        eventType: "TaskCreated",
        source: "system",
        payload: auditPayload,
        lifecycleSubjectKind: "task",
        lifecycleTaskId: subject.taskId,
        previousLifecycleEventId: null,
      }),
      "events_task_lifecycle_baseline_uidx",
    );
    await expectConstraint(
      db.insert(events).values({
        id: mintTaskEventId(),
        taskId: subject.taskId,
        agentId: null,
        eventType: "TaskAssessmentStarted",
        source: "system",
        payload: auditPayload,
        lifecycleSubjectKind: "task",
        lifecycleTaskId: subject.taskId,
        previousLifecycleEventId: taskBaselineId,
      }),
      "events_task_lifecycle_successor_uidx",
    );
  });

  it.skip("rejects cross-task agent ownership after cutover", async () => {
    await expectConstraint(
      db.insert(events).values({
        id: mintTaskEventId(),
        taskId: other.taskId,
        agentId: subject.coordinator.id,
        eventType: "AgentLifecycleCreated",
        source: "system",
        payload: auditPayload,
        lifecycleSubjectKind: "agent",
        lifecycleTaskId: other.taskId,
        lifecycleAgentId: subject.coordinator.id,
      }),
      "events_task_agent_fkey",
    );
  });

  it("rejects cross-subject predecessors", async () => {
    await expectConstraint(
      db.insert(events).values({
        id: mintTaskEventId(),
        taskId: subject.taskId,
        agentId: null,
        eventType: "TaskResumed",
        source: "system",
        payload: auditPayload,
        lifecycleSubjectKind: "task",
        lifecycleTaskId: subject.taskId,
        previousLifecycleEventId: agentBaselineId,
      }),
      "events_previous_lifecycle_event_fkey",
    );
  });

  it("keeps a predecessor while a successor references it", async () => {
    await expectConstraint(
      db.delete(events).where(eq(events.id, taskBaselineId)),
      "events_previous_lifecycle_event_fkey",
    );
  });

  it("binds publication and provider evidence to one exact attempt", async () => {
    await db.insert(taskResults).values({
      id: "result-lifecycle",
      projectId: subject.projectId,
      taskId: subject.taskId,
      cycle: 1,
      number: 1,
    });
    await db.insert(resultAttempts).values({
      id: "attempt-lifecycle",
      projectId: subject.projectId,
      taskId: subject.taskId,
      resultId: "result-lifecycle",
      cycle: 1,
      attemptNumber: 1,
      commandId: "submit-lifecycle",
      summary: "Lifecycle schema result",
      requestHash: "a".repeat(64),
      validationRequired: false,
      state: "invalidated",
    });
    await db.insert(resultItems).values({
      id: "item-lifecycle",
      projectId: subject.projectId,
      attemptId: "attempt-lifecycle",
      position: 0,
      registeredType: "task",
      role: "primary",
      title: "Task",
      displayMetadata: {},
      directTaskId: subject.taskId,
    });
    await db.insert(resultAttemptPublications).values({
      id: "publication-lifecycle",
      projectId: subject.projectId,
      taskId: subject.taskId,
      resultId: "result-lifecycle",
      attemptId: "attempt-lifecycle",
      primaryItemId: "item-lifecycle",
      provider: "gitlab",
      providerPullRequestId: "gid://gitlab/MergeRequest/643",
      providerPullRequestNumber: 643,
      providerPullRequestUrl: "https://git.example.test/project/merge_requests/643",
      baseBranch: "main",
      headBranch: "unc/task-643/coordinator",
      submittedHeadSha: "0123456789abcdef0123456789abcdef01234567",
      publicationCommandId: "publish-lifecycle",
    });
    await db.insert(providerEventReceipts).values({
      id: "provider-receipt-lifecycle",
      projectId: subject.projectId,
      provider: "gitlab",
      deliveryId: "delivery-643",
      payloadHash: "b".repeat(64),
      eventKind: "pull_request_merged",
      subjectKind: "pull_request",
      providerSubjectId: "gid://gitlab/MergeRequest/643",
      providerSubjectNumber: 643,
      taskId: subject.taskId,
      resultPublicationId: "publication-lifecycle",
      eventPayload: {
        providerPullRequestId: "gid://gitlab/MergeRequest/643",
        number: 643,
        headBranch: "unc/task-643/coordinator",
        terminalHeadSha: "0123456789abcdef0123456789abcdef01234567",
        mergeCommitSha: null,
        occurredAt: "2026-09-04T10:00:00.000Z",
      },
      ingressLifecycleSubjectKind: "task",
      ingressLifecycleEventId: taskSuccessorId,
      resolution: "matched",
      resolvedAt: new Date(),
    });

    const [binding] = await db
      .select({
        publicationId: providerEventReceipts.resultPublicationId,
        attemptId: resultAttemptPublications.attemptId,
      })
      .from(providerEventReceipts)
      .innerJoin(
        resultAttemptPublications,
        and(
          eq(providerEventReceipts.projectId, resultAttemptPublications.projectId),
          eq(providerEventReceipts.resultPublicationId, resultAttemptPublications.id),
        ),
      )
      .where(eq(providerEventReceipts.id, "provider-receipt-lifecycle"));
    expect(binding).toEqual({
      publicationId: "publication-lifecycle",
      attemptId: "attempt-lifecycle",
    });

    await db.insert(providerEventReceipts).values({
      id: "provider-close-receipt-lifecycle",
      projectId: subject.projectId,
      provider: "gitlab",
      deliveryId: "delivery-close-643",
      payloadHash: "c".repeat(64),
      eventKind: "pull_request_closed",
      subjectKind: "pull_request",
      providerSubjectId: "gid://gitlab/MergeRequest/643",
      providerSubjectNumber: 643,
      taskId: subject.taskId,
      resultPublicationId: "publication-lifecycle",
      eventPayload: {
        providerPullRequestId: "gid://gitlab/MergeRequest/643",
        number: 643,
        headBranch: "unc/task-643/coordinator",
        terminalHeadSha: "0123456789abcdef0123456789abcdef01234567",
        mergeCommitSha: null,
        occurredAt: "2026-09-04T10:01:00.000Z",
      },
      ingressLifecycleSubjectKind: "task",
      ingressLifecycleEventId: taskSuccessorId,
      resolution: "matched",
      resolvedAt: new Date(),
    });
    await db.insert(resultReviews).values({
      id: "provider-close-review-lifecycle",
      projectId: subject.projectId,
      taskId: subject.taskId,
      resultId: "result-lifecycle",
      attemptId: "attempt-lifecycle",
      itemId: "item-lifecycle",
      decision: "provider_close",
      ingress: "git_webhook",
      providerEventReceiptId: "provider-close-receipt-lifecycle",
      providerEventKind: "pull_request_closed",
      resultPublicationId: "publication-lifecycle",
      commandId: "provider-close-lifecycle",
      requestHash: "d".repeat(64),
      actionRevision: 1,
    });

    await db.insert(resultAttempts).values({
      id: "attempt-lifecycle-other",
      projectId: subject.projectId,
      taskId: subject.taskId,
      resultId: "result-lifecycle",
      cycle: 1,
      attemptNumber: 2,
      commandId: "submit-lifecycle-other",
      summary: "Other lifecycle schema result",
      requestHash: "e".repeat(64),
      validationRequired: false,
    });
    await db.insert(resultItems).values({
      id: "item-lifecycle-other",
      projectId: subject.projectId,
      attemptId: "attempt-lifecycle-other",
      position: 0,
      registeredType: "task",
      role: "primary",
      title: "Other task",
      displayMetadata: {},
      directTaskId: subject.taskId,
    });
    const otherReview = {
      projectId: subject.projectId,
      taskId: subject.taskId,
      resultId: "result-lifecycle",
      attemptId: "attempt-lifecycle-other",
      decision: "provider_close" as const,
      ingress: "git_webhook" as const,
      providerEventReceiptId: "provider-close-receipt-lifecycle",
      providerEventKind: "pull_request_closed" as const,
      resultPublicationId: "publication-lifecycle",
    };
    await expectConstraint(
      db.insert(resultReviews).values({
        ...otherReview,
        id: "provider-review-null-item",
        itemId: null,
        commandId: "provider-review-null-item",
        requestHash: "f".repeat(64),
        actionRevision: 1,
      }),
      "result_reviews_provider_receipt_binding_check",
    );
    await expectConstraint(
      db.insert(resultReviews).values({
        ...otherReview,
        id: "provider-review-cross-attempt",
        itemId: "item-lifecycle-other",
        commandId: "provider-review-cross-attempt",
        requestHash: "0".repeat(64),
        actionRevision: 1,
      }),
      "result_reviews_provider_event_receipt_uidx",
    );
  });

  it("requires a task lifecycle ingress witness for matched provider receipts", async () => {
    const receipt = {
      projectId: subject.projectId,
      provider: "gitlab" as const,
      payloadHash: "1".repeat(64),
      eventKind: "pull_request_merged" as const,
      subjectKind: "pull_request" as const,
      providerSubjectId: "gid://gitlab/MergeRequest/643",
      providerSubjectNumber: 643,
      taskId: subject.taskId,
      resultPublicationId: "publication-lifecycle",
      eventPayload: {
        providerPullRequestId: "gid://gitlab/MergeRequest/643",
        number: 643,
        headBranch: "unc/task-643/coordinator",
        terminalHeadSha: "0123456789abcdef0123456789abcdef01234567",
        mergeCommitSha: null,
        occurredAt: "2026-09-04T10:02:00.000Z",
      },
      resolution: "matched" as const,
      resolvedAt: new Date(),
    };
    await expectConstraint(
      db.insert(providerEventReceipts).values({
        ...receipt,
        id: "provider-receipt-missing-ingress",
        deliveryId: "delivery-missing-ingress",
      }),
      "provider_event_receipts_ingress_shape_check",
    );
    await expectConstraint(
      db.insert(providerEventReceipts).values({
        ...receipt,
        id: "provider-receipt-agent-ingress",
        deliveryId: "delivery-agent-ingress",
        ingressLifecycleSubjectKind: "agent",
        ingressLifecycleEventId: agentBaselineId,
      }),
      "provider_event_receipts_ingress_shape_check",
    );
    await expectConstraint(
      db.insert(providerEventReceipts).values({
        ...receipt,
        id: "provider-receipt-non-lifecycle-ingress",
        deliveryId: "delivery-non-lifecycle-ingress",
        ingressLifecycleSubjectKind: "task",
        ingressLifecycleEventId: auditEventId,
      }),
      "provider_event_receipts_ingress_event_fkey",
    );
    await db.insert(providerEventReceipts).values({
      id: "provider-receipt-pending-generic",
      projectId: subject.projectId,
      provider: "gitlab",
      deliveryId: "delivery-pending-generic",
      payloadHash: "2".repeat(64),
      eventKind: "pull_request_closed",
      subjectKind: "pull_request",
      providerSubjectId: "gid://gitlab/MergeRequest/999",
      providerSubjectNumber: 999,
      eventPayload: {
        providerPullRequestId: "gid://gitlab/MergeRequest/999",
        number: 999,
        headBranch: "unmatched",
        terminalHeadSha: "abcdef0123456789abcdef0123456789abcdef01",
        mergeCommitSha: null,
        occurredAt: "2026-09-04T10:03:00.000Z",
      },
    });
  });

  it("cascades a task with task and agent lifecycle history", async () => {
    const [taskFirst] = await db
      .select({ id: events.id })
      .from(events)
      .where(
        and(eq(events.lifecycleTaskId, cascade.taskId), eq(events.lifecycleSubjectKind, "task")),
      )
      .limit(1);
    if (!taskFirst) throw new Error("cascade task baseline missing");
    const taskSecond = mintTaskEventId();
    const agentFirst = mintTaskEventId();
    await db.insert(events).values([
      {
        id: taskSecond,
        taskId: cascade.taskId,
        agentId: null,
        eventType: "TaskExecutionStarted",
        source: "system",
        payload: auditPayload,
        lifecycleSubjectKind: "task",
        lifecycleTaskId: cascade.taskId,
        previousLifecycleEventId: taskFirst.id,
      },
      {
        id: agentFirst,
        taskId: cascade.taskId,
        agentId: cascade.coordinator.id,
        eventType: "AgentLifecycleCreated",
        source: "system",
        payload: auditPayload,
        lifecycleSubjectKind: "agent",
        lifecycleTaskId: cascade.taskId,
        lifecycleAgentId: cascade.coordinator.id,
      },
    ]);
    await db
      .update(taskStates)
      .set({
        lastLifecycleSubjectKind: "task",
        lastLifecycleEventId: taskSecond,
        projectionUpdatedAt: new Date(),
      })
      .where(eq(taskStates.taskId, cascade.taskId));
    await db
      .update(agents)
      .set({ lastLifecycleEventId: agentFirst, projectionUpdatedAt: new Date() })
      .where(eq(agents.id, cascade.coordinator.id));

    await db.delete(tasks).where(eq(tasks.id, cascade.taskId));
    const remaining = await db
      .select({ id: events.id })
      .from(events)
      .where(eq(events.taskId, cascade.taskId));
    expect(remaining).toEqual([]);
  });
});

it("accepts a control-plane state source while requiring runtime identity for observations", () => {
  const payload = {
    type: "AgentLifecycleStateChanged",
    agentId: 1,
    executionGeneration: 0,
    runtimeId: null,
    spawnIncarnationId: null,
    turnEpoch: 0,
    state: "errored",
    stateSource: "control_plane",
  };
  expect(agentLifecycleEventPayloadSchema.safeParse(payload).success).toBe(true);
  expect(
    agentLifecycleEventPayloadSchema.safeParse({ ...payload, stateSource: undefined }).success,
  ).toBe(false);
  expect(
    agentLifecycleEventPayloadSchema.safeParse({ ...payload, stateSource: "runtime" }).success,
  ).toBe(false);
});

describe("execution pause stop intent ownership", () => {
  it("separates resumed processes from permanently cancelled fork destinations", () => {
    expect(
      runtimeStopPayloadSchema.parse({
        reason: "task paused by user",
        taskPause: { resumeOwnerId: "resume-owner", pauseEventId: "pause-event" },
      }),
    ).toMatchObject({ taskPause: { resumeOwnerId: "resume-owner" } });
    expect(
      runtimeStopPayloadSchema.parse({
        reason: "cancelled: task paused",
        taskPause: { cancelledForkRootAttemptId: "fork-root", pauseEventId: "pause-event" },
      }),
    ).toMatchObject({ taskPause: { cancelledForkRootAttemptId: "fork-root" } });
    expect(
      runtimeStopPayloadSchema.safeParse({
        reason: "task paused by user",
        taskPause: { pauseEventId: "pause-event" },
      }).success,
    ).toBe(false);
    expect(
      runtimeStopPayloadSchema.safeParse({
        reason: "task paused by user",
        taskPause: {
          resumeOwnerId: "resume-owner",
          cancelledForkRootAttemptId: "fork-root",
          pauseEventId: "pause-event",
        },
      }).success,
    ).toBe(false);
  });
});
