import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { scaffoldTask, createValidatorTopology, type ScaffoldResult } from "../helpers/fixtures";
import { must } from "../helpers/assert";
import {
  agents,
  plans,
  tasks,
  validations,
  pendingAgentInputs,
  taskResults,
  events,
  roles,
  runtimes,
  taskEffects,
} from "@/server/db/schema";
import type { TaskClosure } from "@/lib/task-state/axes";
import { resolveTaskState } from "@/server/task-state/resolve";
import { runGuardedTerminalCommand } from "@/server/task-state/terminal-writers";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { chatRoutingContext, ChatRoutingRefused } from "@/server/engine/chat-routing-context";
import { requestUserValidation } from "@/server/engine/task-colleagues";
import { browserCommandContext } from "@/server/task-state/browser-command-context";
import { browserCommandRequestHash } from "@/server/task-state/command-outcome";
import { retryChat } from "@/server/engine/chat-retry";
import { insertTaskEventRow } from "@/server/engine/events";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { requestValidation } from "@/server/engine/validation";

const originalValidation = vi.hoisted(() => ({
  request: undefined as typeof requestValidation | undefined,
}));
vi.mock("@/server/engine/validation", async (original) => {
  const actual = await original<typeof import("@/server/engine/validation")>();
  originalValidation.request = actual.requestValidation;
  return { ...actual, requestValidation: vi.spyOn(actual, "requestValidation") };
});
// Admission is under test; post-commit delivery has no runtime here.
vi.mock("@/server/engine/background", async (original) => ({
  ...(await original<typeof import("@/server/engine/background")>()),
  runInBackground: vi.fn(),
}));
const actual: typeof requestValidation = (...args) => {
  if (!originalValidation.request) throw new Error("original validation missing");
  return originalValidation.request(...args);
};
describePostgres("chat routing witness at validation admission", () => {
  let env: PostgresTestEnv;
  let sender: PostgresSession;
  let replacer: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "chat_route_witness", schema: { kind: "app" } });
    sender = await env.session("chat route sender");
    replacer = await env.session("chat route plan replacer");
  }, 180000);
  afterAll(async () => {
    await env.destroy();
  });
  it("refuses the exact Plan after it changes between the routing check and pass admission", async () => {
    const fixture = await scaffoldTask(sender.db, {
      taskStatus: "planning",
      withWorker: false,
      requirePlanApproval: true,
    });
    const topology = await createValidatorTopology(sender.db, fixture, { count: 1 });
    const validatorId = topology.validators[0]?.agent.id;
    const [validator] = validatorId
      ? await sender.db.select().from(agents).where(eq(agents.id, validatorId)).limit(1)
      : [];
    if (!validator) throw new Error("validator missing");
    const planId = ulid();
    await installExactCurrentPlanSnapshot(sender.db, {
      taskId: fixture.taskId,
      planId,
      content: "old plan",
    });
    const [task] = await sender.db.select().from(tasks).where(eq(tasks.id, fixture.taskId));
    if (!task) throw new Error("task missing");
    let checked: () => void = () => {
      throw new Error("check gate not initialized");
    };
    const reached = new Promise<void>((resolve) => {
      checked = resolve;
    });
    let release: () => void = () => {
      throw new Error("release gate not initialized");
    };
    const proceed = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(requestValidation).mockImplementationOnce(async (db, input) => {
      checked();
      await proceed;
      return actual(db, input);
    });
    const eventId = ulid();
    const routing = chatRoutingContext.run(
      {
        taskId: task.id,
        origin: {
          userChatEventId: eventId,
          attemptId: eventId,
          recipient: { agentId: validator.id, roleId: validator.roleId, wire: validator.wireName },
        },
        witness: { kind: "plan", planId },
        validateWitness: true,
      },
      () =>
        requestUserValidation(sender.db, {
          task,
          validator,
          text: "check it",
          commandId: ulid(),
          eventId,
          witness: { kind: "plan", planId },
          requireWitness: true,
        }),
    );
    await reached;
    await replacer.db.transaction(async (tx) => {
      await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, task.id)).for("update");
      await tx
        .update(plans)
        .set({ isCurrent: false })
        .where(and(eq(plans.taskId, task.id), eq(plans.id, planId)));
    });
    await installExactCurrentPlanSnapshot(replacer.db, {
      taskId: task.id,
      planId: ulid(),
      content: "new plan",
    });
    release();
    await expect(routing).rejects.toBeInstanceOf(ChatRoutingRefused);
    expect(
      await sender.db.select().from(validations).where(eq(validations.taskId, task.id)),
    ).toHaveLength(0);
    expect(
      await sender.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, task.id)),
    ).toHaveLength(0);
  });
  it("refuses a Result attempt replaced after its routing check", async () => {
    const fixture = await scaffoldTask(sender.db, { taskStatus: "running", withWorker: false });
    const topology = await createValidatorTopology(sender.db, fixture, { count: 1 });
    const validatorId = topology.validators[0]?.agent.id;
    const [validator] = validatorId
      ? await sender.db.select().from(agents).where(eq(agents.id, validatorId)).limit(1)
      : [];
    if (!validator) throw new Error("validator missing");
    const result = await seedSubmittedResultV2(sender.db, fixture.taskId, { attemptNumber: 2 });
    const [task] = await sender.db.select().from(tasks).where(eq(tasks.id, fixture.taskId));
    if (!task) throw new Error("task missing");
    const gate = Promise.withResolvers<null>(),
      resume = Promise.withResolvers<null>();
    vi.mocked(requestValidation).mockImplementationOnce(async (db, input) => {
      gate.resolve(null);
      await resume.promise;
      return actual(db, input);
    });
    const eventId = ulid(),
      witness = {
        kind: "result_attempt" as const,
        resultId: result.resultId,
        attemptId: result.attemptId,
      };
    const routing = chatRoutingContext.run(
      {
        taskId: task.id,
        origin: {
          userChatEventId: eventId,
          attemptId: eventId,
          recipient: { agentId: validator.id, roleId: validator.roleId, wire: validator.wireName },
        },
        witness,
        validateWitness: true,
      },
      () =>
        requestUserValidation(sender.db, {
          task,
          validator,
          text: "check it",
          commandId: ulid(),
          eventId,
          witness,
          requireWitness: true,
        }),
    );
    await gate.promise;
    await replacer.db.transaction(async (tx) => {
      await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, task.id)).for("update");
      await tx
        .update(taskResults)
        .set({ currentAttemptId: result.attemptIds[0] })
        .where(eq(taskResults.id, result.resultId));
    });
    resume.resolve(null);
    await expect(routing).rejects.toMatchObject({ causeCode: "result_superseded" });
    expect(
      await sender.db.select().from(validations).where(eq(validations.taskId, task.id)),
    ).toHaveLength(0);
  });

  it.each([true, false])("serializes retry admission, duplicate command %s", async (duplicate) => {
    const fixture = await scaffoldTask(sender.db, { taskStatus: "running", withWorker: false });
    const chat = await insertTaskEventRow(sender.db, {
      taskId: fixture.taskId,
      agentId: fixture.coordinator.id,
      eventType: "UserChat",
      source: "user",
      payload: { type: "UserChat", userId: fixture.userId, text: "retry this" },
    });
    if (!chat) throw new Error("chat missing");
    await insertTaskEventRow(sender.db, {
      taskId: fixture.taskId,
      agentId: fixture.coordinator.id,
      eventType: "UserChatDeliveryFailed",
      source: "system",
      payload: {
        type: "UserChatDeliveryFailed",
        triggeringEventId: chat.id,
        attemptId: chat.id,
        cause: "refused",
        reason: "dropped",
      },
    });
    const commandId = ulid();
    const invoke = (session: PostgresSession, id: string) => {
      const input = {
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        eventId: chat.id,
        commandId: id,
      };
      return browserCommandContext.run(
        {
          taskId: fixture.taskId,
          actorId: fixture.userId,
          requestHash: browserCommandRequestHash(input),
          commandId: id,
          committedVersion: null,
        },
        () =>
          retryChat(
            session.db,
            input,
            { id: fixture.userId, name: "testuser" },
            "retryChatDelivery",
          ),
      );
    };
    const results = await Promise.allSettled([
      invoke(sender, commandId),
      invoke(replacer, duplicate ? commandId : ulid()),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(
      duplicate ? 2 : 1,
    );
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(
      duplicate ? 0 : 1,
    );
    expect(
      await sender.db
        .select()
        .from(events)
        .where(
          and(eq(events.taskId, fixture.taskId), eq(events.eventType, "UserChatDeliveryRetried")),
        ),
    ).toHaveLength(1);
    expect(
      await sender.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, fixture.taskId)),
    ).toHaveLength(1);
  });

  describe("chat admission reads the task after its lock wait", () => {
    function caller(session: PostgresSession, fixture: ScaffoldResult) {
      const now = new Date();
      return taskOrchestrationRouter.createCaller({
        db: session.db,
        session: {
          session: {
            id: `chat-post-wait-${fixture.taskId}`,
            userId: fixture.userId,
            expiresAt: new Date(now.getTime() + 86_400_000),
            token: "test-token",
            createdAt: now,
            updatedAt: now,
            activeOrganizationId: fixture.accountId,
          },
          user: {
            id: fixture.userId,
            name: "testuser",
            email: "post-wait@test.local",
            emailVerified: true,
            image: null,
            createdAt: now,
            updatedAt: now,
          },
        },
      });
    }

    async function joinableRole(fixture: ScaffoldResult) {
      // A join spawn needs a placeable runtime for the task.
      const runtimeId = `post-wait-runtime-${fixture.taskId}`;
      await sender.db.insert(runtimes).values({
        id: runtimeId,
        accountId: fixture.accountId,
        name: runtimeId,
        apiKeyHash: "0".repeat(64),
        status: "connected",
        activeConnectionId: "post-wait-connection",
        activeConnectionSeq: 1,
        connectionLeaseAt: new Date(),
        availableAdapters: [
          { id: "claude", name: "Claude", models: [{ efforts: [], id: "opus" }] },
        ],
      });
      await sender.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, fixture.taskId));
      const id = ulid();
      await sender.db.insert(roles).values({
        id,
        projectId: fixture.projectId,
        name: "Docs",
        description: "Docs",
        systemPrompt: "Docs",
        agent: { type: "claude", model: "opus" },
      });
      return id;
    }

    /** The competitor closes the task while the chat waits on its task lock. */
    async function chatBehindClose(fixture: ScaffoldResult, closure: TaskClosure, text: string) {
      const before = must(await resolveTaskState(sender.db, fixture.taskId), "task state");
      const closed = Promise.withResolvers<null>(),
        release = Promise.withResolvers<null>();
      const competitor = replacer.db.transaction(async (tx) => {
        await runGuardedTerminalCommand(tx, {
          taskId: fixture.taskId,
          commandId: ulid(),
          expectedRevision: before.revision,
          ingress: "browser",
          actionOwner: { ownerKind: "task", ownerId: null },
          proposal: { type: "close", fromPhase: "execute", closure },
          ...(closure.outcome === "error" ? { failureReason: "closed while the chat waited" } : {}),
        });
        closed.resolve(null);
        await release.promise;
      });
      await Promise.race([closed.promise, competitor]);
      const chat = caller(sender, fixture).sendCoordinatorInput({
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        text,
        commandId: ulid(),
      });
      const settled = chat.then(
        () => null,
        (error: Error) => error,
      );
      try {
        expect(await env.waitUntilBlocked(sender, { operation: settled })).toContain(replacer.pid);
      } finally {
        release.resolve(null);
      }
      await competitor;
      return { before, error: await settled };
    }

    it.each([
      ["plain", false],
      ["mention", true],
    ])(
      "revives a retryable error close committed during the wait (%s chat)",
      async (_, mention) => {
        const fixture = await scaffoldTask(sender.db, { taskStatus: "running", withWorker: false });
        const roleId = mention ? await joinableRole(fixture) : null;
        const text = roleId ? `[@Docs](agent://${roleId}) draft the notes` : "keep going";
        const { before, error } = await chatBehindClose(
          fixture,
          { outcome: "error", cause: "agent_exit" },
          text,
        );
        expect(error).toBeNull();
        expect(await resolveTaskState(sender.db, fixture.taskId)).toMatchObject({
          phase: "execute",
          cycle: before.cycle + 1,
        });
        expect(
          await sender.db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.taskId, fixture.taskId)),
        ).toHaveLength(roleId ? 0 : 1); // A routed mention reaches the role, not the coordinator.
        const routes = await sender.db
          .select({ originCycle: taskEffects.originCycle })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, fixture.taskId),
              eq(taskEffects.effectKind, "chat_mention_route"),
            ),
          );
        expect(routes).toEqual(roleId ? [{ originCycle: before.cycle + 1 }] : []);
      },
    );

    it("refuses a mention once an abandon commits during the wait", async () => {
      const fixture = await scaffoldTask(sender.db, { taskStatus: "running", withWorker: false });
      const roleId = await joinableRole(fixture);
      const { error } = await chatBehindClose(
        fixture,
        { outcome: "abandoned", cause: "agent" },
        `[@Docs](agent://${roleId}) draft the notes`,
      );
      // A closed task has no joinable roles, so resolution refuses the target.
      expect(error).toHaveProperty("code", "CONFLICT");
      expect(error?.message).toMatch(/cannot join this task/);
      expect(await resolveTaskState(sender.db, fixture.taskId)).toMatchObject({
        phase: "closed",
        outcome: "abandoned",
      });
      expect(
        await sender.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, fixture.taskId)),
      ).toHaveLength(0);
    });
  });
});
