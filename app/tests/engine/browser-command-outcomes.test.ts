import { CommandRecoveringError } from "@/server/task-state/command-refused-error";
import { registerTaskCardDelete } from "@/server/task-state/card-cursor";
import {
  registerTaskCardUpsert as registerUpsertIntent,
  type CursorRef,
} from "@/server/task-state/card-cursor-intents";
import { withDbRetry } from "@/server/db/retry";
import { TaskTerminalLeaseBusyError } from "@/server/task-state/terminal-lease";
import { afterEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  scaffoldTask,
  updateTaskPolicy,
  type ScaffoldResult,
  type ScaffoldOpts,
} from "../helpers/fixtures";
import { flushBackgroundWork } from "@/server/engine/background";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { actionCredentials } from "../helpers/action-envelope";
import { attachedDocumentIds, citableDocument } from "../helpers/document-grant-fixtures";
import {
  agents,
  events,
  members,
  pendingAgentInputs,
  resultAttempts,
  resultMemberMergeCommands,
  resultReviews,
  taskEffects,
  taskAgentResumeOwners,
  taskAgentPauseScopes,
  taskStates,
  plans,
  runtimes,
  taskResults,
  tasks,
  users,
} from "@/server/db/schema";
import type { EventPayloadJson } from "@/server/db/json-types";
import {
  insertTaskEventRow,
  insertTaskEventRowIfAbsent,
  mintTaskEventId,
} from "@/server/engine/events";
import {
  browserCommandKinds,
  browserCommandRequestHash as clientHash,
  canonicalCommandRequest,
  type BrowserCommandKind,
} from "@/lib/browser-command";
import {
  browserCommandRequestHash,
  CommandRefusedError,
  findCommittedCommand,
  runBrowserCommand,
} from "@/server/task-state/command-outcome";
import {
  browserCommandMetadata,
  browserCommandContext,
  recordBrowserCommandAdmission,
  recordBrowserCommandCursor,
  sealBrowserCommandVersion,
} from "@/server/task-state/browser-command-context";
import { demandTaskCardUpsert, recordTaskCardUpsert } from "@/server/task-state/card-publication";
import { taskLifecycleEventPayloadSchema } from "@/lib/lifecycle-events";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { taskRouter } from "@/server/trpc/routers/task";

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await flushBackgroundWork();
  await cleanup?.();
  cleanup = undefined;
});

function context(db: TestDb, fixture: ScaffoldResult) {
  const now = new Date();
  return {
    db,
    session: {
      session: {
        id: "browser-command-session",
        userId: fixture.userId,
        expiresAt: now,
        token: "token",
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: fixture.accountId,
      },
      user: {
        id: fixture.userId,
        name: "member",
        email: "member@test.local",
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

async function setup(options: ScaffoldOpts = {}) {
  const { db, pglite } = await createTestDatabase();
  cleanup = () => destroyTestDatabase(pglite);
  const fixture = await scaffoldTask(db, { withWorker: false, ...options });
  const input = {
    commandId: "exact-browser-command",
    taskId: fixture.taskId,
    projectId: fixture.projectId,
  };
  return {
    db,
    fixture,
    input,
    ctx: context(db, fixture),
    command: { actorId: fixture.userId, requestHash: browserCommandRequestHash(input) },
  };
}

function eventIdentity(
  kind: BrowserCommandKind | "pauseTask" | "resumeTask",
  fixture: ScaffoldResult,
  command: { actorId: string; requestHash: string },
): { prefix: string; payload: EventPayloadJson } {
  switch (kind) {
    case "pauseTask":
    case "resumeTask":
      return {
        prefix: kind === "pauseTask" ? "task-execution-pause:" : "task-execution-resume:",
        payload: {
          type: kind === "pauseTask" ? "TaskExecutionPaused" : "TaskExecutionResumed",
          cycle: 1,
          userId: fixture.userId,
          command,
        },
      };
    case "sendCoordinatorInput":
      return {
        prefix: `composer-input:${fixture.userId}:`,
        payload: { type: "UserChat", userId: fixture.userId, text: "chat", command },
      };
    case "retryChatDelivery":
    case "retryChatRouting":
      return {
        prefix: kind === "retryChatDelivery" ? "chat-delivery-retry:" : "chat-routing-retry:",
        payload:
          kind === "retryChatDelivery"
            ? {
                type: "UserChatDeliveryRetried",
                triggeringEventId: "chat",
                attemptId: "retry",
                command,
              }
            : {
                type: "UserChatRouteRetried",
                triggeringEventId: "chat",
                attemptId: "retry",
                recipients: [],
                command,
              },
      };
    case "answerUserQuestion":
    case "dismissUserQuestion":
      return {
        prefix: "browser-question:",
        payload: {
          type: "UserQuestionDecisionAdmitted",
          todoId: "consumed-question",
          todoSeq: 1,
          decision: kind === "answerUserQuestion" ? "answer" : "dismiss",
          command,
        },
      };
    case "approvePlan":
      return {
        prefix: "plan-approve:",
        payload: { type: "PlanApproved", cycle: 1, planId: "replaced-plan", command },
      };
    case "rejectPlan":
      return {
        prefix: "plan-reject:",
        payload: { type: "PlanRejected", cycle: 1, planId: "replaced-plan", command },
      };
    case "commentOnPlan":
      return {
        prefix: "plan-comments:",
        payload: {
          type: "UserPlanComments",
          userId: fixture.userId,
          planId: "replaced-plan",
          commandId: "exact-browser-command",
          requestHash: command.requestHash,
          commentCount: 0,
        },
      };
    case "submitReviewComments":
      return {
        prefix: "diff-comments:",
        payload: {
          type: "UserDiffComments",
          userId: fixture.userId,
          scope: "task",
          commentCount: 0,
          feedback: "feedback",
          command,
        },
      };
    case "startTask":
      return {
        prefix: "task-first-start:",
        payload: { type: "TaskPlanningStarted", cycle: 1, command },
      };
    case "closeConversation":
      return {
        prefix: "task-lifecycle-command:",
        payload: { type: "TaskCompleted", cycle: 1, cause: "user", command },
      };
    case "spawnCoordinator":
      return {
        prefix: "browser-spawn-coordinator:",
        payload: {
          type: "UserSpawnCoordinator",
          agentId: fixture.coordinator.id,
          attemptId: "selected-spawn",
          executionGeneration: 1,
          spawnIncarnationId: "old-incarnation",
          command,
        },
      };
    case "stopAgent":
      return {
        prefix: "browser-agent-stop:",
        payload: {
          type: "AgentLifecycleStopRequested",
          agentId: fixture.coordinator.id,
          runtimeId: "old-runtime",
          executionGeneration: 1,
          spawnIncarnationId: "old-incarnation",
          reason: "user stop",
          command,
        },
      };
    case "respawnAgent":
      return {
        prefix: "browser-agent-respawn:",
        payload: {
          type: "UserRespawnAgent",
          userId: fixture.userId,
          agentId: "coordinator",
          attemptId: "adopted-spawn",
          executionGeneration: 1,
          spawnIncarnationId: null,
          command,
        },
      };
    case "createManager":
      throw new Error("manager creation owns its task creation receipt");
    case "reviewResult":
      throw new Error("review owns a relational command row");
  }
}

async function seedReview(
  db: TestDb,
  fixture: ScaffoldResult,
  commandId: string,
  requestHash: string,
  pending = false,
) {
  const resultId = ulid();
  const attemptId = ulid();
  const reviewId = ulid();
  await db.insert(taskResults).values({
    id: resultId,
    taskId: fixture.taskId,
    projectId: fixture.projectId,
    cycle: 1,
    number: 1,
  });
  await db.insert(resultAttempts).values({
    id: attemptId,
    resultId,
    taskId: fixture.taskId,
    projectId: fixture.projectId,
    cycle: 1,
    attemptNumber: 1,
    commandId: "result-submission",
    summary: "result",
    requestHash: "a".repeat(64),
    validationRequired: false,
  });
  await db.insert(resultReviews).values({
    id: reviewId,
    resultId,
    attemptId,
    taskId: fixture.taskId,
    projectId: fixture.projectId,
    decision: "accept",
    actorUserId: fixture.userId,
    ingress: "browser",
    commandId,
    requestHash,
    actionRevision: 1,
    state: pending ? "pending" : "committed",
  });
  return { resultId, attemptId, reviewId };
}

describe("browser command domain outcomes", () => {
  it("shares canonical hashes across server and browser, including dates and undefined", async () => {
    const input = {
      commandId: "ignored",
      taskId: "task",
      payload: { z: undefined, b: [2, 1], a: new Date("2026-01-01T00:00:00Z") },
    };
    expect(canonicalCommandRequest(input)).toBe(
      '{"payload":{"a":"2026-01-01T00:00:00.000Z","b":[2,1]},"taskId":"task"}',
    );
    expect(await clientHash(input)).toBe(browserCommandRequestHash(input));
    expect(await clientHash({ ...input, commandId: "retry" })).toBe(await clientHash(input));
  });

  it.each(["other-manager", "pat-host", "own-manager", "regular"] as const)(
    "folded review access checks %s privacy before replay",
    async (visibility) => {
      const { db, fixture, input, command, ctx } = await setup();
      await seedReview(db, fixture, input.commandId, command.requestHash);
      await db
        .update(tasks)
        .set({
          kind: visibility === "regular" ? "regular" : "manager",
          workflowId: visibility === "pat-host" ? null : fixture.workflowId,
          createdBy: fixture.userId,
        })
        .where(eq(tasks.id, fixture.taskId));
      const operation = vi.fn(() => Promise.resolve({ ok: true }));
      const response = runBrowserCommand(
        visibility === "other-manager"
          ? { ...ctx, session: { ...ctx.session, user: { ...ctx.session.user, id: ulid() } } }
          : ctx,
        input,
        "reviewResult",
        operation,
        {
          reviewAccess: { projectId: fixture.projectId },
        },
      );
      if (visibility === "other-manager" || visibility === "pat-host")
        await expect(response).rejects.toMatchObject({ code: "NOT_FOUND" });
      else expect((await response).commandOutcome.replayed).toBe(true);
      expect(operation).not.toHaveBeenCalled();
    },
  );

  it("a retained closeConversation bound to an older revision replays its settled close", async () => {
    const { db, fixture, ctx } = await setup();
    const input = {
      commandId: "retained-close",
      taskId: fixture.taskId,
      projectId: fixture.projectId,
      action: {
        kind: "close_conversation" as const,
        ownerKind: "task" as const,
        ownerId: null,
        expectedRevision: 1,
      },
    };
    const command = { actorId: fixture.userId, requestHash: browserCommandRequestHash(input) };
    await db.insert(events).values({
      id: mintTaskEventId(),
      taskId: fixture.taskId,
      source: "user",
      eventType: "TaskCompleted",
      payload: {
        type: "TaskCompleted",
        cycle: 1,
        cause: "user",
        closingResult: { cycle: 1, resultId: ulid(), attemptId: ulid(), reviewId: ulid() },
        command,
      },
      dedupeKey: `task-lifecycle-command:${input.commandId}`,
    });
    await db
      .update(taskStates)
      .set({ lifecycleVersion: 7 })
      .where(eq(taskStates.taskId, fixture.taskId));
    const operation = vi.fn((): Promise<{ ok: boolean }> =>
      Promise.reject(new Error("a settled close must not re-admit")),
    );
    const replay = await runBrowserCommand(ctx, input, "closeConversation", operation);
    expect(replay.commandOutcome).toMatchObject({
      commandId: input.commandId,
      kind: "closeConversation",
      replayed: true,
      state: "accepted",
    });
    expect(operation).not.toHaveBeenCalled();
  });

  it.each(browserCommandKinds.filter((kind) => kind !== "createManager"))(
    "%s replays its retained owner after exit and membership revocation",
    async (kind) => {
      const { db, fixture, input, command, ctx } = await setup();
      if (kind === "reviewResult")
        await seedReview(db, fixture, input.commandId, command.requestHash);
      else {
        const identity = eventIdentity(kind, fixture, command);
        const id = mintTaskEventId();
        await db.insert(events).values({
          id,
          taskId: fixture.taskId,
          agentId: fixture.coordinator.id,
          source: "user",
          eventType: identity.payload.type,
          payload: identity.payload,
          dedupeKey: `${identity.prefix}${input.commandId}`,
        });
        if (kind === "startTask" || kind === "stopAgent")
          await db.insert(taskEffects).values({
            id: `${kind}-attempt`,
            taskId: fixture.taskId,
            originKey: `lifecycle:${id}`,
            originCycle: 1,
            effectKind: kind === "startTask" ? "runtime_spawn" : "runtime_stop",
            target: String(fixture.coordinator.id),
            runtimeId: "old-runtime",
            agentId: String(fixture.coordinator.id),
            executionGeneration: 1,
            spawnIncarnationId: "old-incarnation",
            state: "succeeded",
          });
      }
      await db
        .update(agents)
        .set({ state: "unknown", pid: null, executionGeneration: 9 })
        .where(eq(agents.id, fixture.coordinator.id));
      await db.delete(members).where(eq(members.id, fixture.membershipId));
      const operation = vi.fn((): Promise<{ ok: boolean }> =>
        Promise.reject(new Error("current-owner admission must not run")),
      );
      const replay = await runBrowserCommand(
        ctx,
        input,
        kind,
        operation,
        kind === "reviewResult" ? { reviewAccess: { projectId: fixture.projectId } } : {},
      );
      expect(replay.commandOutcome).toMatchObject({
        commandId: input.commandId,
        kind,
        replayed: true,
        committedVersion: null,
        state: "accepted",
      });
      expect(operation).not.toHaveBeenCalled();
      expect(
        await findCommittedCommand(db, {
          ...command,
          taskId: fixture.taskId,
          commandId: input.commandId,
          kind,
        }),
      ).toEqual(replay.commandOutcome);
      await expect(
        findCommittedCommand(db, {
          ...command,
          taskId: fixture.taskId,
          commandId: input.commandId,
          kind,
          requestHash: "b".repeat(64),
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(
        findCommittedCommand(db, {
          ...command,
          taskId: fixture.taskId,
          commandId: input.commandId,
          kind,
          actorId: "other-actor",
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    },
  );

  it("keeps colon-containing chat command ids distinct", async () => {
    const { db, fixture, input, command } = await setup();
    await insertTaskEventRowIfAbsent(db, {
      taskId: fixture.taskId,
      agentId: null,
      source: "user",
      eventType: "UserChat",
      dedupeKey: `composer-input:${fixture.userId}:prior:${input.commandId}`,
      payload: {
        type: "UserChat",
        userId: fixture.userId,
        commandId: `prior:${input.commandId}`,
        text: "same payload",
        command,
      },
    });
    expect(
      await findCommittedCommand(db, {
        ...command,
        taskId: fixture.taskId,
        commandId: input.commandId,
        kind: "sendCoordinatorInput",
      }),
    ).toBeNull();
  });

  it("discards rolled-back retry versions and keeps a sealed audit version", async () => {
    const { db, fixture, input, command } = await setup();
    await browserCommandContext.run(
      { ...command, commandId: input.commandId, taskId: fixture.taskId, committedVersion: null },
      async () => {
        const refs: CursorRef[] = [];
        await withDbRetry(
          () =>
            db.transaction(async (tx) => {
              await tx
                .select({ id: tasks.id })
                .from(tasks)
                .where(eq(tasks.id, fixture.taskId))
                .for("no key update");
              const ref = registerUpsertIntent(tx, input);
              refs.push(ref);
              recordBrowserCommandCursor(tx, fixture.taskId, ref);
              recordBrowserCommandAdmission(command);
              if (refs.length === 1)
                throw Object.assign(new Error("serialization"), { code: "40001" });
              expect(browserCommandContext.getStore()?.committedVersionRef).toBe(ref);
            }),
          { sleep: () => Promise.resolve(), random: () => 0 },
        );
        expect(refs[0]?.state).toBe("discarded");
        const version = refs[1]?.value;
        expect(typeof version).toBe("number");
        expect(browserCommandContext.getStore()?.committedVersion).toBe(version);

        sealBrowserCommandVersion();
        const later = await db.transaction(async (tx) => {
          await tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(eq(tasks.id, fixture.taskId))
            .for("no key update");
          const ref = registerUpsertIntent(tx, input);
          recordBrowserCommandCursor(tx, fixture.taskId, ref);
          return ref;
        });
        expect(later.value).toBeGreaterThan(version ?? 0);
        expect(browserCommandContext.getStore()?.lastVersion).toBe(later.value);
        expect(browserCommandContext.getStore()?.committedVersion).toBe(version);
      },
    );
  });

  it("returns fresh admission's card version and leaves refusals without an event", async () => {
    const { db, fixture, ctx, input } = await setup();
    const admission = await runBrowserCommand(ctx, input, "sendCoordinatorInput", async () => {
      await db.transaction(async (tx) => {
        await insertTaskEventRowIfAbsent(tx, {
          taskId: fixture.taskId,
          agentId: fixture.coordinator.id,
          source: "user",
          eventType: "UserChat",
          dedupeKey: `composer-input:${fixture.userId}:${input.commandId}`,
          payload: {
            type: "UserChat",
            userId: fixture.userId,
            commandId: input.commandId,
            text: "fresh",
            command: browserCommandMetadata(input.commandId),
          },
        });
        await recordTaskCardUpsert(tx, {
          projectId: fixture.projectId,
          taskId: fixture.taskId,
          writerKind: "task",
        });
      });
      return { ok: true };
    });
    expect(admission.commandOutcome).toMatchObject({
      replayed: false,
    });
    expect(admission.commandOutcome.committedVersion).toBeTypeOf("number");
    expect(admission.commandOutcome.eventId).toBeTypeOf("string");
    const before = await db.select().from(events);
    await expect(
      runBrowserCommand(ctx, { ...input, commandId: "refused" }, "sendCoordinatorInput", () =>
        Promise.reject(new Error("cannot admit")),
      ),
    ).rejects.toSatisfy((error: Error) => error.cause instanceof CommandRefusedError);
    expect(await db.select().from(events)).toEqual(before);
  });

  it("returns a typed retryable recovery refusal without recording a browser admission", async () => {
    const { db, ctx, input } = await setup();
    const refusal = new CommandRecoveringError();
    await expect(
      runBrowserCommand(ctx, input, "reviewResult", () => Promise.reject(refusal)),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED", cause: refusal });
    expect(
      await findCommittedCommand(db, {
        taskId: input.taskId,
        commandId: input.commandId,
        kind: "reviewResult",
        actorId: ctx.session.user.id,
        requestHash: browserCommandRequestHash(input),
      }),
    ).toBeNull();
  });

  it.each(["policy", "lock", "terminal"] as const)(
    "keeps a %s-busy unadmitted browser command unknown rather than refusing its durable retry",
    async (kind) => {
      const { LifecyclePolicyBusyError } = await import("@/server/db/lifecycle-policy-busy");
      const { LockContentionBusyError } = await import("@/server/db/lock-contention-busy");
      const { publicErrorMessage } = await import("@/server/public-error");
      const { TRPCError } = await import("@trpc/server");
      const { db, ctx, input } = await setup();
      const busy =
        kind === "policy"
          ? new LifecyclePolicyBusyError()
          : kind === "lock"
            ? new LockContentionBusyError()
            : new TaskTerminalLeaseBusyError(input.taskId);
      await expect(
        runBrowserCommand(ctx, input, "sendCoordinatorInput", () => Promise.reject(busy)),
      ).rejects.toBe(busy);
      expect(
        publicErrorMessage(new TRPCError({ code: "INTERNAL_SERVER_ERROR", cause: busy })),
      ).toBe(kind === "terminal" ? "task is closing, retry" : "busy, try again");
      expect(
        await findCommittedCommand(db, {
          taskId: input.taskId,
          actorId: ctx.session.user.id,
          commandId: input.commandId,
          requestHash: browserCommandRequestHash(input),
          kind: "sendCoordinatorInput",
        }),
      ).toBeNull();
    },
  );

  it.each([false, true])(
    "reports a concurrent admission winner as replay, loser throws %s",
    async (throws) => {
      const { db, fixture, ctx, input, command } = await setup();
      const response = await runBrowserCommand(ctx, input, "sendCoordinatorInput", async () => {
        await db.insert(events).values({
          id: mintTaskEventId(),
          taskId: fixture.taskId,
          agentId: fixture.coordinator.id,
          source: "user",
          eventType: "UserChat",
          dedupeKey: `composer-input:${fixture.userId}:${input.commandId}`,
          payload: { type: "UserChat", userId: fixture.userId, text: "winner", command },
        });
        if (throws) throw new Error("losing owner moved");
        return { ok: true };
      });
      expect(response.commandOutcome).toMatchObject({ replayed: true, committedVersion: null });
      expect(response.followupError).toBeUndefined();
      expect(
        await db
          .select()
          .from(events)
          .where(eq(events.dedupeKey, `composer-input:${fixture.userId}:${input.commandId}`)),
      ).toHaveLength(1);
    },
  );

  it("identifies a pending review by its exact document-apply effect", async () => {
    const { db, fixture, command, input } = await setup();
    const review = await seedReview(db, fixture, input.commandId, command.requestHash, true);
    const identity = {
      ...command,
      taskId: fixture.taskId,
      commandId: input.commandId,
      kind: "reviewResult" as const,
    };
    expect(await findCommittedCommand(db, identity)).toBeNull();
    await db.insert(taskEffects).values({
      id: "document-apply",
      taskId: fixture.taskId,
      originCycle: 1,
      effectKind: "result_document_apply",
      target: review.attemptId,
      payload: { acceptanceRequestHash: command.requestHash },
    });
    expect(await findCommittedCommand(db, identity)).toMatchObject({
      state: "accepted_pending",
      attemptId: "document-apply",
    });
  });

  it.each([
    ["converted_to_changes_requested", "Acceptance returned for changes; see the Result timeline."],
    [
      "result_invalidated",
      "Acceptance ended: the attempt was invalidated; review the child's current Result.",
    ],
  ] as const)(
    "queries the terminal refusal for a deferred member accept: %s",
    async (code, refusal) => {
      const { db, fixture, command, input } = await setup();
      const review = await seedReview(db, fixture, input.commandId, command.requestHash, true);
      await db
        .update(resultReviews)
        .set({ state: "abandoned", abandonmentCode: code, abandonedAt: new Date() })
        .where(eq(resultReviews.id, review.reviewId));
      await expect(
        findCommittedCommand(db, {
          ...command,
          taskId: fixture.taskId,
          commandId: input.commandId,
          kind: "reviewResult",
        }),
      ).resolves.toMatchObject({ state: "refused", refusal });
    },
  );

  it("derives merge admission from its command row before any current review guard", async () => {
    const { db, fixture, command, input } = await setup();
    const review = await seedReview(db, fixture, "different-review-command", "c".repeat(64));
    await db.insert(resultMemberMergeCommands).values({
      id: "merge-command",
      taskId: fixture.taskId,
      projectId: fixture.projectId,
      resultId: review.resultId,
      attemptId: review.attemptId,
      actorUserId: fixture.userId,
      commandId: input.commandId,
      requestHash: command.requestHash,
      cycle: 1,
      provider: "github",
      prNumber: 1,
      branch: "branch",
      submittedHeadSha: "a".repeat(40),
    });
    expect(
      await findCommittedCommand(db, {
        ...command,
        taskId: fixture.taskId,
        commandId: input.commandId,
        kind: "reviewResult",
      }),
    ).toMatchObject({ state: "accepted_pending", attemptId: "merge-command" });
  });

  it("rejects a retired complete_task review command before mutation", async () => {
    const { db, fixture, ctx, input } = await setup({ taskStatus: "running" });
    await updateTaskPolicy(db, fixture.taskId, {
      deliveryCode: "not_required",
      resultRequirement: "optional",
    });
    const legacy = {
      ...input,
      action: { kind: "complete_task" as const, ownerKind: "task" as const, ownerId: null },
    };
    const caller = taskOrchestrationRouter.createCaller(ctx);
    const before = await db.select().from(events);
    for (let retry = 0; retry < 2; retry++) {
      await expect(caller.reviewResult(legacy as never)).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
    }
    expect(await db.select().from(events)).toEqual(before);
    expect(await db.select().from(resultReviews)).toHaveLength(0);
    expect(await db.select().from(taskResults)).toHaveLength(0);
  });

  it("keeps historical lifecycle parsing and refuses a metadata-free browser dedupe winner", async () => {
    const { db, fixture, input, command } = await setup();
    const payload = { type: "PlanApproved" as const, cycle: 1, planId: "historical-plan" };
    expect(taskLifecycleEventPayloadSchema.parse(payload)).toEqual(payload);
    await db.insert(events).values({
      id: mintTaskEventId(),
      taskId: fixture.taskId,
      source: "system",
      eventType: payload.type,
      payload,
      dedupeKey: `plan-approve:${input.commandId}`,
    });
    await expect(
      findCommittedCommand(db, {
        ...command,
        taskId: fixture.taskId,
        commandId: input.commandId,
        kind: "approvePlan",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("admits diff comments once and replays after membership is revoked", async () => {
    const { db, fixture, ctx } = await setup();
    const caller = taskOrchestrationRouter.createCaller(ctx);
    const input = {
      projectId: fixture.projectId,
      taskId: fixture.taskId,
      commandId: "diff-comment-command",
      scope: "task" as const,
      comments: [],
      feedback: "Fix the implementation",
    };
    const first = await caller.submitReviewComments(input);
    expect(first.commandOutcome).toMatchObject({ kind: "submitReviewComments", replayed: false });
    const before = await db.select().from(pendingAgentInputs);
    await db.delete(members).where(eq(members.id, fixture.membershipId));
    const replay = await caller.submitReviewComments(input);
    expect(replay.commandOutcome).toMatchObject({
      eventId: first.commandOutcome.eventId,
      replayed: true,
      committedVersion: null,
    });
    expect(await db.select().from(pendingAgentInputs)).toEqual(before);
    expect(
      (await db.select().from(events)).filter((row) => row.eventType === "UserDiffComments"),
    ).toHaveLength(1);
    await expect(
      caller.submitReviewComments({ ...input, feedback: "Different feedback" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("grants the documents diff comments cite", async () => {
    const { db, fixture, ctx } = await setup();
    const cited = await citableDocument(db, fixture);
    await taskOrchestrationRouter.createCaller(ctx).submitReviewComments({
      projectId: fixture.projectId,
      taskId: fixture.taskId,
      commandId: "diff-comment-document-grant",
      scope: "task",
      comments: [{ file: "src/a.ts", line: 1, side: "new", body: `Follow ${cited.wire}.` }],
    });
    expect(await attachedDocumentIds(db, fixture.taskId)).toEqual([cited.id]);
  });

  it("queries outcomes for project members only and checks the actor", async () => {
    const { db, fixture, input, command, ctx } = await setup();
    await insertTaskEventRowIfAbsent(db, {
      taskId: fixture.taskId,
      agentId: null,
      source: "user",
      eventType: "UserQuestionDecisionAdmitted",
      dedupeKey: `browser-question:${input.commandId}`,
      payload: {
        type: "UserQuestionDecisionAdmitted",
        todoId: "consumed",
        todoSeq: 1,
        decision: "answer",
        command,
      },
    });
    const caller = taskOrchestrationRouter.createCaller(ctx);
    const request = {
      projectId: fixture.projectId,
      taskId: fixture.taskId,
      commands: [
        {
          kind: "answerUserQuestion" as const,
          commandId: input.commandId,
          requestHash: command.requestHash,
        },
      ],
    };
    expect(await caller.commandOutcomes(request)).toMatchObject({
      outcomes: [{ state: "accepted", replayed: true }],
    });
    const otherMemberId = ulid();
    await db
      .insert(users)
      .values({ id: otherMemberId, name: "other", email: `${otherMemberId}@test.local` });
    await db.insert(members).values({
      id: ulid(),
      organizationId: fixture.accountId,
      userId: otherMemberId,
      role: "member",
      createdAt: new Date(),
    });
    await expect(
      taskOrchestrationRouter
        .createCaller({
          ...ctx,
          session: { ...ctx.session, user: { ...ctx.session.user, id: otherMemberId } },
        })
        .commandOutcomes(request),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    // An unrelated account learns nothing about the task, under either project id.
    const stranger = await scaffoldTask(db, { withWorker: false });
    const strangerCaller = taskOrchestrationRouter.createCaller(context(db, stranger));
    for (const projectId of [fixture.projectId, stranger.projectId])
      await expect(strangerCaller.commandOutcomes({ ...request, projectId })).rejects.toMatchObject(
        { code: "NOT_FOUND" },
      );
    // Membership of another project in the same account does not reach this task.
    const sibling = await scaffoldTask(db, {
      withWorker: false,
      accountId: fixture.accountId,
      userId: fixture.userId,
    });
    await expect(
      caller.commandOutcomes({ ...request, projectId: sibling.projectId }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await db.delete(members).where(eq(members.id, fixture.membershipId));
    await expect(caller.commandOutcomes(request)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

it.each([
  "answerUserQuestion",
  "dismissUserQuestion",
  "approvePlan",
  "rejectPlan",
  "submitReviewComments",
] as const)(
  "%s uses drawn evidence and falls back to slice for retained admissions",
  async (kind) => {
    const { db, fixture, input, command } = await setup();
    const owner = eventIdentity(kind, fixture, command);
    await insertTaskEventRowIfAbsent(db, {
      taskId: fixture.taskId,
      agentId: null,
      eventType: owner.payload.type,
      source: "user",
      payload: owner.payload,
      dedupeKey: `${owner.prefix}${input.commandId}`,
    });
    const identity = { ...command, ...input, kind };
    expect(await findCommittedCommand(db, identity)).toMatchObject({ settleBy: "slice" });
    const payload: EventPayloadJson =
      kind === "answerUserQuestion" || kind === "dismissUserQuestion"
        ? {
            type: "SystemInput",
            kind: "question_answered",
            text: "answer",
            commandId: input.commandId,
          }
        : kind === "rejectPlan"
          ? {
              type: "UserRejectPlan",
              userId: fixture.userId,
              planId: "replaced-plan",
              feedbackPreview: "rejected",
              commandId: input.commandId,
            }
          : kind === "submitReviewComments"
            ? {
                type: "UserDiffComments",
                userId: fixture.userId,
                scope: "task",
                commentCount: 0,
                commandId: input.commandId,
              }
            : {
                type: "UserApprovePlan",
                userId: fixture.userId,
                planId: "replaced-plan",
                commandId: input.commandId,
              };
    const drawn = await insertTaskEventRow(db, {
      taskId: fixture.taskId,
      agentId: null,
      eventType: payload.type,
      source: "user",
      payload,
    });
    expect(await findCommittedCommand(db, identity)).toMatchObject({
      settleBy: "event",
      eventId: drawn?.id,
    });
  },
);

it("Result replay correlates its drawn decision rather than the lifecycle review owner", async () => {
  const { db, fixture, input, command } = await setup();
  const review = await seedReview(db, fixture, input.commandId, command.requestHash);
  const identity = { ...command, ...input, kind: "reviewResult" as const };
  expect(await findCommittedCommand(db, identity)).toMatchObject({ settleBy: "slice" });
  const drawn = await insertTaskEventRow(db, {
    taskId: fixture.taskId,
    agentId: null,
    eventType: "UserResultDecision",
    source: "user",
    payload: {
      type: "UserResultDecision",
      userId: fixture.userId,
      commandId: input.commandId,
      resultId: review.resultId,
      attemptId: review.attemptId,
      decision: "accepted",
    },
  });
  expect(await findCommittedCommand(db, identity)).toMatchObject({
    settleBy: "event",
    eventId: drawn?.id,
  });
});

it("returns safe follow-up failure copy after an admitted command and preserves user text", async () => {
  const { db, fixture, ctx, input } = await setup();
  const failure = new Error("Failed query: private-marker params: secret-value /srv/schema.ts");
  const userText = "Please inspect this SQL: select * from tasks";
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const response = await runBrowserCommand(
      ctx,
      input,
      "sendCoordinatorInput",
      async (): Promise<{ ok: true }> => {
        await db.transaction(async (tx) => {
          await insertTaskEventRowIfAbsent(tx, {
            taskId: fixture.taskId,
            agentId: fixture.coordinator.id,
            source: "user",
            eventType: "UserChat",
            dedupeKey: `composer-input:${fixture.userId}:${input.commandId}`,
            payload: {
              type: "UserChat",
              userId: fixture.userId,
              text: userText,
              command: browserCommandMetadata(input.commandId),
            },
          });
        });
        throw failure;
      },
    );
    expect(response.followupError).toBe("Internal server error");
    expect(response.commandOutcome.replayed).toBe(false);
    expect(JSON.stringify(response)).not.toContain("private-marker");
    const rows = await db.select().from(events).where(eq(events.taskId, fixture.taskId));
    expect(
      rows.some((row) => row.payload.type === "UserChat" && row.payload.text === userText),
    ).toBe(true);
    expect(log.mock.calls[0]).toContain(failure);
  } finally {
    log.mockRestore();
  }
});

it("binds browser admission and seal to the logical cursor and restores savepoint observations", async () => {
  const { db, fixture, input, command } = await setup();
  await browserCommandContext.run(
    { ...command, commandId: input.commandId, taskId: fixture.taskId, committedVersion: null },
    async () => {
      const ref = await db.transaction(async (tx) => {
        const kept = await recordTaskCardUpsert(tx, { ...fixture, writerKind: "task" });
        await expect(
          tx.transaction(async (child) => {
            recordBrowserCommandAdmission(command);
            await recordTaskCardUpsert(child, { ...fixture, writerKind: "task" });
            sealBrowserCommandVersion();
            throw new Error("rollback admission");
          }),
        ).rejects.toThrow("rollback admission");
        expect(browserCommandContext.getStore()?.admissionRecorded).toBeUndefined();
        recordBrowserCommandAdmission(command);
        sealBrowserCommandVersion();
        await recordTaskCardUpsert(tx, { ...fixture, writerKind: "task" });
        expect(browserCommandContext.getStore()?.committedVersion).toBeNull();
        return kept;
      });
      expect(browserCommandContext.getStore()?.committedVersion).toBe(ref.value);
      expect(browserCommandContext.getStore()?.committedVersion).not.toBe(
        browserCommandContext.getStore()?.lastVersion,
      );
    },
  );
});

it("does not bind a browser committedVersion to a dropped upsert", async () => {
  const { db, fixture, input, command } = await setup();
  await browserCommandContext.run(
    { ...command, commandId: input.commandId, taskId: fixture.taskId, committedVersion: null },
    async () => {
      const ref = await db.transaction(async (tx) => {
        recordBrowserCommandAdmission(command);
        const ref = await recordTaskCardUpsert(tx, { ...fixture, writerKind: "task" });
        registerTaskCardDelete(tx, fixture);
        return ref;
      });
      expect(ref.state).toBe("dropped");
      expect(browserCommandContext.getStore()?.committedVersion).toBeNull();
    },
  );
});

it("observes collected owner demand before browser admission and seal", async () => {
  const { db, fixture, input, command } = await setup();
  await browserCommandContext.run(
    { ...command, commandId: input.commandId, taskId: fixture.taskId, committedVersion: null },
    async () => {
      await db.transaction(async (tx) => {
        await demandTaskCardUpsert(
          tx,
          { ...fixture, writerKind: "task" },
          { touchUpdatedAt: false },
        );
        recordBrowserCommandAdmission(command);
        sealBrowserCommandVersion();
        await demandTaskCardUpsert(tx, { ...fixture, writerKind: "task" });
      });
      expect(browserCommandContext.getStore()?.committedVersion).toBeGreaterThan(0);
      expect(browserCommandContext.getStore()?.committedVersion).toBe(
        browserCommandContext.getStore()?.lastVersion,
      );
    },
  );
});

/** Admission markers, lifecycle flags, effects, and retained command owners. */
async function executionSnapshot(db: TestDb) {
  await flushBackgroundWork();
  return {
    states: await db.select().from(taskStates).orderBy(taskStates.taskId),
    owners: await db.select().from(taskAgentResumeOwners).orderBy(taskAgentResumeOwners.id),
    scopes: await db
      .select()
      .from(taskAgentPauseScopes)
      .orderBy(taskAgentPauseScopes.taskId, taskAgentPauseScopes.resumeOwnerId),
    effects: await db.select().from(taskEffects).orderBy(taskEffects.id),
    events: await db.select().from(events).orderBy(events.id),
    tasks: await db.select().from(tasks).orderBy(tasks.id),
  };
}

async function makeExecutionMemberLive(db: TestDb, agentId: number, runtimeId: string) {
  const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
  if (!agent) throw new Error("execution member missing");
  const spawnIncarnationId = crypto.randomUUID();
  await db.transaction(async (tx) => {
    const request = await appendAndProjectAgentLifecycle(tx, {
      taskId: agent.taskId,
      agentId,
      previousLifecycleEventId: agent.lastLifecycleEventId,
      dedupeKey: `endpoint-spawn-request:${agentId}`,
      source: "system",
      payload: {
        type: "AgentLifecycleSpawnRequested",
        agentId,
        runtimeId,
        executionGeneration: agent.executionGeneration + 1,
        spawnIncarnationId,
      },
    });
    await appendAndProjectAgentLifecycle(tx, {
      taskId: agent.taskId,
      agentId,
      previousLifecycleEventId: request.event.id,
      dedupeKey: `endpoint-spawned:${agentId}`,
      source: "runtime",
      payload: {
        type: "AgentLifecycleSpawned",
        agentId,
        runtimeId,
        executionGeneration: agent.executionGeneration + 1,
        spawnIncarnationId,
        pid: 1000 + agentId,
        turnEpoch: 0,
      },
    });
  });
}

describe("Pause and Resume browser endpoints", () => {
  it.each(["regular", "goal", "manager", "collab"] as const)(
    "%s commits canonical Pause/Resume and replays the exact lifecycle owner",
    async (kind) => {
      const { db, fixture, ctx, input } = await setup({ coordinatorState: "unknown" });
      await updateTaskPolicy(db, fixture.taskId, { kind });
      const caller = taskOrchestrationRouter.createCaller(ctx);
      const paused = await caller.pauseTask(input);
      expect(paused).toMatchObject({
        ok: true,
        paused: true,
        commandOutcome: { state: "accepted", replayed: false },
      });
      const [pausedState] = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, fixture.taskId));
      expect(pausedState).toMatchObject({ phase: "execute", pausedBy: fixture.userId });
      expect(pausedState?.pausedAt).toBeInstanceOf(Date);
      const beforeReplay = await executionSnapshot(db);
      expect((await caller.pauseTask(input)).commandOutcome).toMatchObject({
        replayed: true,
        eventId: paused.commandOutcome.eventId,
      });
      expect(await executionSnapshot(db)).toEqual(beforeReplay);
      const resumeInput = { ...input, commandId: "canonical-resume" };
      const resumed = await caller.resumeTask(resumeInput);
      expect(resumed).toMatchObject({
        ok: true,
        paused: false,
        commandOutcome: { state: "accepted", replayed: false },
      });
      expect(
        (await db.select().from(taskStates).where(eq(taskStates.taskId, fixture.taskId)))[0],
      ).toMatchObject({
        phase: "execute",
        pausedAt: null,
        pausedBy: null,
      });
      await db.delete(members).where(eq(members.id, fixture.membershipId));
      const beforeResumeReplay = await executionSnapshot(db);
      expect((await caller.resumeTask(resumeInput)).commandOutcome).toMatchObject({
        replayed: true,
        eventId: resumed.commandOutcome.eventId,
      });
      expect(await executionSnapshot(db)).toEqual(beforeResumeReplay);
    },
  );
  it.each(["pauseTask", "resumeTask"] as const)(
    "%s owns distinct no-op command receipts and replays without lifecycle/card/effect writes",
    async (kind) => {
      const { db, fixture, ctx, input } = await setup({ coordinatorState: "unknown" });
      const caller = taskOrchestrationRouter.createCaller(ctx);
      if (kind === "pauseTask") await caller.pauseTask({ ...input, commandId: "initial-pause" });
      const before = await executionSnapshot(db);
      const response = await caller[kind](input);
      expect(response).toMatchObject({
        ok: true,
        paused: kind === "pauseTask",
        commandOutcome: { commandId: input.commandId, kind, replayed: false, state: "accepted" },
      });
      const after = await executionSnapshot(db);
      expect(after.states).toEqual(before.states);
      expect(after.tasks).toEqual(before.tasks);
      expect(after.owners).toEqual(before.owners);
      expect(after.scopes).toEqual(before.scopes);
      expect(after.effects).toEqual(before.effects);
      const receipt = after.events.find((event) => event.id === response.commandOutcome.eventId);
      expect(receipt).toMatchObject({
        eventType: "TaskExecutionCommandAccepted",
        dedupeKey: `task-execution-${kind === "pauseTask" ? "pause" : "resume"}:${input.commandId}`,
        payload: {
          type: "TaskExecutionCommandAccepted",
          paused: kind === "pauseTask",
          userId: fixture.userId,
          command: { actorId: fixture.userId, requestHash: browserCommandRequestHash(input) },
        },
      });
      expect(after.events).toHaveLength(before.events.length + 1);
      const recovered = await taskRouter.createCaller(ctx).commandOutcomes({
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        commands: [
          { kind, commandId: input.commandId, requestHash: browserCommandRequestHash(input) },
        ],
      });
      expect(recovered.outcomes).toEqual([
        expect.objectContaining({
          commandId: input.commandId,
          kind,
          replayed: true,
          eventId: receipt?.id,
        }),
      ]);
      expect(await caller[kind](input)).toMatchObject({
        paused: kind === "pauseTask",
        commandOutcome: { replayed: true, committedVersion: null, eventId: receipt?.id },
      });
      expect(await executionSnapshot(db)).toEqual(after);
      const fresh = await caller[kind]({ ...input, commandId: "second-noop" });
      expect(fresh.commandOutcome).toMatchObject({ replayed: false, state: "accepted" });
      expect(fresh.commandOutcome.eventId).not.toBe(receipt?.id);
      await db.delete(members).where(eq(members.id, fixture.membershipId));
      expect((await caller[kind](input)).commandOutcome.replayed).toBe(true);
    },
  );

  it("rejects opposite-action reuse and actor/hash conflicts without changing command state", async () => {
    const { db, fixture, ctx, input } = await setup({ coordinatorState: "unknown" });
    const caller = taskOrchestrationRouter.createCaller(ctx);
    const accepted = await caller.pauseTask(input);
    const before = await executionSnapshot(db);
    await expect(caller.resumeTask(input)).rejects.toMatchObject({ code: "CONFLICT" });
    const outsider = taskOrchestrationRouter.createCaller({
      ...ctx,
      session: { ...ctx.session, user: { ...ctx.session.user, id: "different-actor" } },
    });
    await expect(outsider.pauseTask(input)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await executionSnapshot(db)).toEqual(before);
    const receipt = before.events.find((event) => event.id === accepted.commandOutcome.eventId);
    if (!receipt || receipt.payload.type === "McpStdioExited" || !("command" in receipt.payload))
      throw new Error("command metadata missing");
    await db
      .update(events)
      .set({
        payload: {
          ...receipt.payload,
          command: { actorId: fixture.userId, requestHash: "b".repeat(64) },
        },
      })
      .where(eq(events.id, receipt.id));
    const changedMetadata = await executionSnapshot(db);
    await expect(caller.pauseTask(input)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await executionSnapshot(db)).toEqual(changedMetadata);
  });

  it.each(["action", "missing-metadata"] as const)(
    "refuses a retained no-op receipt with conflicting %s",
    async (mismatch) => {
      const { db, fixture, ctx, input } = await setup({ coordinatorState: "unknown" });
      await db.insert(events).values({
        id: mintTaskEventId(),
        taskId: fixture.taskId,
        source: "user",
        eventType: "TaskExecutionCommandAccepted",
        dedupeKey: `task-execution-pause:${input.commandId}`,
        payload: {
          type: "TaskExecutionCommandAccepted",
          paused: mismatch !== "action",
          userId: fixture.userId,
          ...(mismatch === "missing-metadata"
            ? {}
            : {
                command: { actorId: fixture.userId, requestHash: browserCommandRequestHash(input) },
              }),
        },
      });
      const before = await executionSnapshot(db);
      await expect(
        taskOrchestrationRouter.createCaller(ctx).pauseTask(input),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await executionSnapshot(db)).toEqual(before);
    },
  );

  it.each(["other-manager", "pat-host", "wrong-project"] as const)(
    "enforces %s privacy before retained endpoint replay",
    async (privacy) => {
      const { db, ctx, input, fixture } = await setup({ coordinatorState: "unknown" });
      const caller = taskOrchestrationRouter.createCaller(ctx);
      await caller.pauseTask(input);
      if (privacy !== "wrong-project")
        await updateTaskPolicy(db, fixture.taskId, {
          kind: "manager",
          ...(privacy === "pat-host" ? { workflowId: null } : {}),
        });
      const before = await executionSnapshot(db);
      const privateCaller =
        privacy === "other-manager"
          ? taskOrchestrationRouter.createCaller({
              ...ctx,
              session: {
                ...ctx.session,
                user: { ...ctx.session.user, id: "another-manager-owner" },
              },
            })
          : caller;
      await expect(
        privateCaller.pauseTask({
          ...input,
          ...(privacy === "wrong-project" ? { projectId: "hidden-project" } : {}),
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await executionSnapshot(db)).toEqual(before);
    },
  );

  it("returns needed/free capacity refusal without changing any markers, flags, effects or receipts", async () => {
    const { db, fixture, ctx, input } = await setup({
      withWorker: true,
      coordinatorState: "unknown",
      workerState: "unknown",
    });
    const { runtimeId } = await createTestRuntime(db, {
      accountId: fixture.accountId,
    });
    await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, fixture.taskId));
    for (const agent of [fixture.coordinator, fixture.worker]) {
      if (!agent) throw new Error("two resume members required");
      await makeExecutionMemberLive(db, agent.id, runtimeId);
    }
    const caller = taskOrchestrationRouter.createCaller(ctx);
    await caller.pauseTask(input);
    await db.update(runtimes).set({ maxAgents: 1 }).where(eq(runtimes.id, runtimeId));
    const before = await executionSnapshot(db);
    expect(before.owners).toHaveLength(2);
    const refusal = caller.resumeTask({ ...input, commandId: "over-limit-resume" });
    await expect(refusal).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(refusal).rejects.toThrow("needs 2 agent slots, but only 1 are free");
    expect(await executionSnapshot(db)).toEqual(before);
  });

  it("refuses child Resume while its goal remains paused", async () => {
    const { db, fixture: goal, ctx, input } = await setup({ coordinatorState: "unknown" });
    const [goalTask] = await updateTaskPolicy(db, goal.taskId, { kind: "goal" });
    if (!goalTask?.remoteId || !goalTask.baseBranch) throw new Error("Missing goal repository pin");
    const child = await scaffoldTask(db, {
      accountId: goal.accountId,
      userId: goal.userId,
      withWorker: false,
      coordinatorState: "unknown",
      taskNumber: 2,
      taskSlug: "paused-child",
    });
    await updateTaskPolicy(db, child.taskId, {
      projectId: goal.projectId,
      remoteId: goalTask.remoteId,
      baseBranch: goalTask.baseBranch,
      goalTaskId: goal.taskId,
      relatedTaskId: goal.taskId,
    });
    const caller = taskOrchestrationRouter.createCaller(ctx);
    await caller.pauseTask(input);
    const before = await executionSnapshot(db);
    expect(before.states.filter((state) => state.pausedAt !== null)).toHaveLength(2);
    await expect(
      caller.resumeTask({
        projectId: goal.projectId,
        taskId: child.taskId,
        commandId: "resume-paused-child",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "Cannot resume a child while its goal is paused.",
    });
    expect(await executionSnapshot(db)).toEqual(before);
  });

  it("keeps human chat and exact Plan approval available while execution is paused", async () => {
    const { db, fixture, ctx, input } = await setup({
      taskStatus: "planning",
      requirePlanApproval: true,
      coordinatorState: "unknown",
    });
    const planId = ulid();
    await installExactCurrentPlanSnapshot(db, {
      taskId: fixture.taskId,
      planId,
      content: "Do the work",
    });
    const caller = taskOrchestrationRouter.createCaller(ctx);
    await caller.pauseTask(input);
    expect(
      await caller.sendCoordinatorInput({
        ...input,
        commandId: "paused-human-chat",
        text: "Keep this instruction for later",
      }),
    ).toMatchObject({
      ok: true,
      commandOutcome: { state: "accepted", replayed: false },
    });
    await caller.approvePlan({
      projectId: fixture.projectId,
      taskId: fixture.taskId,
      ...(await actionCredentials(db, fixture.taskId, "approve_plan", "paused-human-approval")),
    });
    await flushBackgroundWork();
    expect((await db.select().from(plans).where(eq(plans.id, planId)))[0]?.approvalStatus).toBe(
      "approved",
    );
    expect(
      (await db.select().from(taskStates).where(eq(taskStates.taskId, fixture.taskId)))[0]
        ?.pausedAt,
    ).not.toBeNull();
    expect(
      (await db.select().from(pendingAgentInputs)).filter((input) => input.kind === "user_chat"),
    ).toHaveLength(1);
    expect(
      (await db.select().from(taskEffects)).filter(
        (effect) => effect.effectKind === "runtime_spawn" && effect.state !== "dead",
      ),
    ).toEqual([]);
  });
});
