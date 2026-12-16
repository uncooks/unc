import { seedManagerWorkflow, setProjectManagerRole } from "@/server/engine/manager-workflow";
import { loadAgentManagerAuthority } from "@/server/engine/manager-authority";
import { updateTaskPolicy } from "../helpers/fixtures";
import { flushBackgroundWork } from "@/server/engine/background";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
/**
 * `sendCoordinatorInput` routing for task-chat mentions of colleagues.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  events,
  pendingAgentInputs,
  plans,
  resultAttempts,
  roles,
  runtimes,
  tasks,
  todos,
  validations,
  taskStates,
  taskEffects,
  projects,
} from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";
import { actionCredentials } from "../helpers/action-envelope";
import { seedVerifiedGitTaskAgents } from "../helpers/verified-git-execution";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { TEST_CONNECTION_ID } from "../helpers/runtime-signal";

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const { acceptCommandWithAck, checkedCommandWithAckMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  return {
    ...actual,
    isRuntimeConnected: vi.fn(() => true),
    sendCommandWithAck: checkedCommandWithAckMock(acceptCommandWithAck),
    DEFAULT_COMMAND_TIMEOUT_MS: 5000,
  };
});

vi.mock("@/server/runtime/commands", async () => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand) };
});

vi.mock("@/server/engine/lifecycle", async () => {
  const actual = await vi.importActual<typeof import("@/server/engine/lifecycle")>(
    "@/server/engine/lifecycle",
  );
  return { ...actual, executeSpawnWorker: vi.fn(() => Promise.resolve()) };
});

const validationImplementation = vi.hoisted(() => ({
  actual: null as typeof import("@/server/engine/validation").requestValidation | null,
}));

vi.mock("@/server/engine/validation", async () => {
  const actual = await vi.importActual<typeof import("@/server/engine/validation")>(
    "@/server/engine/validation",
  );
  validationImplementation.actual = actual.requestValidation;
  // Cyclic engine imports and the public module must share the same refusal spy.
  return { ...actual, requestValidation: vi.spyOn(actual, "requestValidation") };
});

import { sendRuntimeCommand } from "@/server/runtime/commands";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import { McpToolError } from "@/server/engine/delivery";
import { requestValidation } from "@/server/engine/validation";
import { mcpAskUser } from "@/server/engine/todo-create";
import { installExactCurrentPlanSnapshot } from "@/server/task-state/plan-cycle";
import { toTaskAvailableAction } from "@/lib/task-state/presentation-dto";
import {
  admitTextMentions,
  type ChatMentions,
  type MentionTarget,
  resolveChatMentions,
  routeChatMentions,
} from "@/server/engine/chat-mentions";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { resolveTaskState } from "@/server/task-state/resolve";
import { mapUiEventWiresToTranscriptEvents } from "@/lib/chat-transcript-projection";
import { uiEventWireFromRow, uiEventWireFromRowOrNull } from "@/server/ui/event-wire";
import { parseUiEventWireJson } from "@/lib/ui-event-wire";
import { isEventVisibleForAgentFilter } from "@/lib/task-agent-filter";
import { registerUiTaskSubscriber } from "@/server/ui/hub";
import { CommandRefusedError } from "@/server/task-state/command-outcome";
import { TRPCError } from "@trpc/server";
import { isSoloTask } from "@/server/engine/solo-task";
import { e2eRouter } from "@/server/trpc/routers/e2e";

beforeEach(() => {
  vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
  const actual = validationImplementation.actual;
  if (!actual) throw new Error("validation implementation missing");
  vi.mocked(requestValidation).mockImplementation(actual);
});

afterEach(() => {
  vi.mocked(sendRuntimeCommand).mockReset();
});

type Scaffold = Awaited<ReturnType<typeof scaffoldTask>>;

interface World {
  db: TestDb;
  s: Scaffold;
  docsRoleId: string;
  reviewerRoleId: string;
  otherCoordinatorRoleId: string;
  caller: ReturnType<typeof taskOrchestrationRouter.createCaller>;
  e2eCaller: ReturnType<typeof e2eRouter.createCaller>;
}

async function world(
  db: TestDb,
  status: "planning" | "running" | "review" | "completed" = "running",
  withWorker = true,
): Promise<World> {
  const s = await scaffoldTask(
    db,
    status === "planning"
      ? { taskStatus: status, coordinatorState: "idle", requirePlanApproval: true, withWorker }
      : { taskStatus: status, withWorker },
  );
  await seedVerifiedGitTaskAgents(db, s);
  const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
  await db
    .update(runtimes)
    .set({ status: "connected", activeConnectionId: TEST_CONNECTION_ID, activeConnectionSeq: 1 })
    .where(eq(runtimes.id, runtimeId));
  await connectTestRuntime(db, runtimeId);
  await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
  const docsRoleId = ulid();
  const reviewerRoleId = ulid();
  const otherCoordinatorRoleId = ulid();
  const agent = { type: "claude" as const, model: "opus" };
  await db.insert(roles).values([
    {
      id: docsRoleId,
      projectId: s.projectId,
      name: "Docs",
      description: "d",
      systemPrompt: "d",
      agent,
    },
    {
      id: reviewerRoleId,
      projectId: s.projectId,
      name: "Reviewer",
      description: "r",
      systemPrompt: "r",
      agent,
      isValidator: true,
    },
    {
      id: otherCoordinatorRoleId,
      projectId: s.projectId,
      name: "Lead",
      description: "l",
      systemPrompt: "l",
      agent,
    },
  ]);
  const { workflows } = await import("@/server/db/schema");
  await db.insert(workflows).values({
    id: ulid(),
    projectId: s.projectId,
    name: "Other",
    coordinatorRoleId: otherCoordinatorRoleId,
  });
  const context = {
    db,
    session: {
      session: {
        id: "sess-test",
        userId: s.userId,
        expiresAt: new Date(Date.now() + 86400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: s.accountId,
      },
      user: {
        id: s.userId,
        name: "testuser",
        email: "u@test.local",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
  const caller = taskOrchestrationRouter.createCaller(context);
  const e2eCaller = e2eRouter.createCaller(context);
  return { db, s, docsRoleId, reviewerRoleId, otherCoordinatorRoleId, caller, e2eCaller };
}

async function send(w: World, text: string, commandId = ulid()) {
  const response = await w.caller.sendCoordinatorInput({
    projectId: w.s.projectId,
    taskId: w.s.taskId,
    text,
    commandId,
  });
  await flushBackgroundWork();
  const [routed] = await w.db
    .select()
    .from(events)
    .where(
      and(
        eq(events.taskId, w.s.taskId),
        eq(events.dedupeKey, `mention-routed:${response.commandOutcome.eventId ?? ""}`),
      ),
    )
    .limit(1);
  return {
    ...response,
    warnings:
      routed?.payload.type === "UserChatRouted"
        ? routed.payload.failures.map((f) => f.message)
        : [],
  };
}

async function taskEvents(w: World, type: string) {
  return w.db
    .select()
    .from(events)
    .where(and(eq(events.taskId, w.s.taskId), eq(events.eventType, type)));
}

async function coordinatorInputs(w: World) {
  return w.db
    .select()
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.targetAgentId, w.s.coordinator.id));
}

async function agentByWire(w: World, wireName: string) {
  const [row] = await w.db
    .select()
    .from(agents)
    .where(and(eq(agents.taskId, w.s.taskId), eq(agents.wireName, wireName)));
  return row;
}

/** Admission resolves narrow rows; routing acts on the full agent and role rows, as the effect handler loads them. */
async function resolveRoutable(
  db: TestDb,
  task: Parameters<typeof resolveChatMentions>[1],
  text: string,
): Promise<ChatMentions> {
  const admitted = await resolveChatMentions(db, task, text);
  if (!admitted) throw new Error("mentions missing");
  const targets: MentionTarget[] = [];
  for (const target of admitted.targets) {
    const [role] = await db.select().from(roles).where(eq(roles.id, target.role.id));
    if (!role) throw new Error("role missing");
    if (target.kind === "join") {
      targets.push({ kind: "join", role, wire: target.wire });
      continue;
    }
    const [agent] = await db.select().from(agents).where(eq(agents.id, target.agent.id));
    if (!agent) throw new Error("agent missing");
    targets.push({ kind: "agent", agent, role, wire: target.wire });
  }
  return { ...admitted, targets };
}

async function withDb(fn: (db: TestDb) => Promise<void>): Promise<void> {
  const { db, pglite } = await createTestDatabase();
  try {
    await fn(db);
  } finally {
    await destroyTestDatabase(pglite);
  }
}

/** The routed `UserChat` row's delivery status in the chat transcript. */
function transcriptStatus(
  chat: typeof events.$inferSelect,
  routed: typeof events.$inferSelect,
): string | undefined {
  const rows = mapUiEventWiresToTranscriptEvents([
    uiEventWireFromRow(chat),
    uiEventWireFromRow(routed),
  ]);
  const row = rows.find((candidate) => candidate.id === chat.id);
  return row && "deliveryStatus" in row ? row.deliveryStatus : undefined;
}

describe("sendCoordinatorInput mention routing", () => {
  it.each([
    "unknown wire",
    "unknown role",
    "foreign role",
    "archived role",
    "archived task agent",
    "mixed targets",
    "coordinator and missing",
    "mention only",
    "manager",
    "other coordinator",
    "coordinator and unjoinable",
  ])("refuses %s without admitting any work", (scenario) =>
    withDb(async (db) => {
      const w = await world(db);
      let ref = "ghost";
      let prefix = "";
      let suffix = " do the work";
      let roleName: string | undefined;
      if (scenario === "unknown role") ref = ulid();
      if (scenario === "foreign role") ref = (await scaffoldTask(db)).workerRoleId;
      if (scenario === "archived role" || scenario === "archived task agent") {
        ref = scenario === "archived role" ? w.docsRoleId : "worker";
        await db
          .update(roles)
          .set({ deletedAt: new Date() })
          .where(eq(roles.id, scenario === "archived role" ? w.docsRoleId : w.s.workerRoleId));
      }
      if (scenario === "mixed targets") prefix = `[@Docs](agent://${w.docsRoleId}) `;
      if (scenario === "coordinator and missing") prefix = "[@coordinator](agent://coordinator) ";
      if (scenario === "mention only") suffix = "";
      if (scenario === "manager") {
        await db
          .update(projects)
          .set({ managerRoleId: w.docsRoleId })
          .where(eq(projects.id, w.s.projectId));
        ref = w.docsRoleId;
        roleName = "Docs";
      }
      if (scenario === "other coordinator" || scenario === "coordinator and unjoinable") {
        ref = w.otherCoordinatorRoleId;
        roleName = "Lead";
        if (scenario === "coordinator and unjoinable")
          prefix = "[@coordinator](agent://coordinator) ";
      }
      const snapshot = async () => ({
        events: (
          await db.select({ id: events.id }).from(events).where(eq(events.taskId, w.s.taskId))
        ).map((row) => row.id),
        todos: (
          await db.select({ id: todos.id }).from(todos).where(eq(todos.taskId, w.s.taskId))
        ).map((row) => row.id),
        agents: (
          await db.select({ id: agents.id }).from(agents).where(eq(agents.taskId, w.s.taskId))
        ).map((row) => row.id),
        effects: (
          await db
            .select({ id: taskEffects.id })
            .from(taskEffects)
            .where(eq(taskEffects.taskId, w.s.taskId))
        ).map((row) => row.id),
        inputs: (
          await db
            .select({ id: pendingAgentInputs.id })
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.taskId, w.s.taskId))
        ).map((row) => row.id),
      });
      const before = await snapshot();
      const message = roleName
        ? `Cannot send message: agent://${ref} (${roleName}) cannot join this task.`
        : `Cannot send message: agent://${ref} does not resolve to an active colleague or role in this project.`;
      const refusal = await send(w, `${prefix}[@target](agent://${ref})${suffix}`).catch(
        (error: Error) => error,
      );
      expect(refusal).toBeInstanceOf(TRPCError);
      if (!(refusal instanceof TRPCError)) throw new Error("Expected a refused send");
      expect(refusal.message).toBe(message);
      expect(refusal.cause).toBeInstanceOf(CommandRefusedError);
      expect(await snapshot()).toEqual(before);
    }),
  );

  it("joins and assigns a mentioned worker on a solo regular task", () =>
    withDb(async (db) => {
      const w = await world(db, "running", false);
      expect(await isSoloTask(db, w.s.taskId)).toBe(true);
      const text = `[@Docs](agent://${w.docsRoleId}) do the work`;
      const response = await send(w, text);
      expect(response.commandOutcome.state).toBe("accepted");
      expect(response).toMatchObject({ ok: true, warnings: [] });
      const docs = await agentByWire(w, "docs");
      if (!docs) throw new Error("docs missing");
      expect(docs.roleId).toBe(w.docsRoleId);
      expect(await loadAgentManagerAuthority(db, docs.id)).toBe(false);
      const assigned = await db.select().from(todos).where(eq(todos.targetAgentId, docs.id));
      expect(assigned).toHaveLength(1);
      expect(assigned[0]).toMatchObject({
        kind: "assignment",
        content: text,
        createdByAgentId: w.s.coordinator.id,
      });
      expect(await isSoloTask(db, w.s.taskId)).toBe(false);
      const [routed] = await taskEvents(w, "UserChatRouted");
      expect(routed?.payload).toMatchObject({ type: "UserChatRouted", failures: [] });
    }));

  it("refuses worker and validator mentions on a Manager task without adding an agent", () =>
    withDb(async (db) => {
      const w = await world(db, "running", false);
      const workflowId = await db.transaction(async (tx) => {
        await setProjectManagerRole(tx, w.s.projectId, w.s.coordinatorRoleId);
        return seedManagerWorkflow(tx, w.s.projectId);
      });
      await updateTaskPolicy(db, w.s.taskId, { kind: "manager", workflowId });
      await seedSubmittedResultV2(db, w.s.taskId);
      const before = await db.select({ id: agents.id }).from(agents);
      for (const text of [
        `[@Docs](agent://${w.docsRoleId}) do the work`,
        `[@Reviewer](agent://${w.reviewerRoleId}) review it`,
      ]) {
        const refusal = await send(w, text).catch((error: Error) => error);
        if (!(refusal instanceof TRPCError)) throw new Error("Expected a refused send");
        expect(refusal.cause).toBeInstanceOf(CommandRefusedError);
      }
      expect(await db.select({ id: agents.id }).from(agents)).toEqual(before);
      expect(await db.select().from(validations)).toEqual([]);
    }));

  it("gives a legacy Manager task's joined validator no new pass", () =>
    withDb(async (db) => {
      const w = await world(db);
      const { attemptId, resultId } = await seedSubmittedResultV2(db, w.s.taskId);
      await send(w, `[@Reviewer](agent://${w.reviewerRoleId}) review it`);
      const reviewer = await agentByWire(w, "reviewer");
      if (!reviewer) throw new Error("validator missing");
      const { failRunningValidationsForAgent } = await import("@/server/engine/validation");
      await failRunningValidationsForAgent(db, reviewer.id, reviewer.executionGeneration);
      const passes = await db.select().from(validations);
      expect(passes).toHaveLength(1);
      const { acquireValidatorInstance, prepareValidatorInstance } =
        await import("@/server/engine/goal-validator-instances");
      const prepared = await prepareValidatorInstance(db, {
        targetTaskId: w.s.taskId,
        ownerTaskId: w.s.taskId,
      });
      // A pristine instance the task could reuse while it validates.
      const pristine = await db.transaction(async (tx) => {
        const minted = await acquireValidatorInstance(tx, {
          ownerTaskId: w.s.taskId,
          prepared,
          lockedAgents: [],
        });
        const reused = await acquireValidatorInstance(tx, {
          ownerTaskId: w.s.taskId,
          prepared,
          lockedAgents: [minted.agent],
        });
        expect(reused).toMatchObject({ created: false, agent: { id: minted.agent.id } });
        return minted.agent;
      });
      const workflowId = await db.transaction(async (tx) => {
        await setProjectManagerRole(tx, w.s.projectId, w.s.coordinatorRoleId);
        return seedManagerWorkflow(tx, w.s.projectId);
      });
      await updateTaskPolicy(db, w.s.taskId, { kind: "manager", workflowId });
      await db.update(tasks).set({ validationEffort: "full" }).where(eq(tasks.id, w.s.taskId));
      const before = await db.select({ id: agents.id }).from(agents);

      const mention = await send(w, `[@Reviewer](agent://${w.reviewerRoleId}) again`).catch(
        (error: Error) => error,
      );
      if (!(mention instanceof TRPCError)) throw new Error("Expected a refused send");
      expect(mention.message).toContain("A Manager task has no validation");
      await expect(
        requestValidation(db, {
          taskId: w.s.taskId,
          kind: "result",
          resultAttempt: { projectId: w.s.projectId, resultId, attemptId, commitSha: null },
        }),
      ).rejects.toThrow("A Manager task has no validation");
      const { resolveHasValidator } = await import("@/server/engine/task-views");
      const [task] = await db.select().from(tasks).where(eq(tasks.id, w.s.taskId));
      if (!task) throw new Error("task missing");
      expect(await resolveHasValidator(db, task)).toBe(false);
      const { planPassesForTarget } = await import("@/server/engine/validation");
      expect(
        await planPassesForTarget(db, { kind: "result", taskId: w.s.taskId, resultId, attemptId }),
      ).toEqual([]);
      const { ensureResultAttemptValidation } = await import("@/server/engine/results/validation");
      await expect(
        ensureResultAttemptValidation(db, {
          taskId: w.s.taskId,
          attemptId,
          nextPass: { commandId: ulid(), userId: w.s.userId },
        }),
      ).rejects.toThrow("A Manager task has no validation");
      for (const lockedAgents of [[], [pristine]]) {
        await expect(
          db.transaction((tx) =>
            acquireValidatorInstance(tx, { ownerTaskId: w.s.taskId, prepared, lockedAgents }),
          ),
        ).rejects.toThrow("A Manager task has no validation");
      }
      expect(await db.select({ id: agents.id }).from(agents)).toEqual(before);
      expect((await db.select().from(validations)).map((row) => row.id)).toEqual(
        passes.map((pass) => pass.id),
      );
    }));

  it("accepts the actual coordinator by role id", () =>
    withDb(async (db) => {
      const w = await world(db);
      const response = await send(w, `[@Coordinator](agent://${w.s.coordinatorRoleId}) hello`);
      expect(response.commandOutcome.state).toBe("accepted");
      expect(await taskEvents(w, "UserChat")).toHaveLength(1);
    }));

  it("replays accepted mention admission after the role archives", () =>
    withDb(async (db) => {
      const w = await world(db);
      const commandId = ulid();
      const text = `[@Docs](agent://${w.docsRoleId})`;
      const first = await send(w, text, commandId);
      await db.update(roles).set({ deletedAt: new Date() }).where(eq(roles.id, w.docsRoleId));
      const replay = await send(w, text, commandId);
      expect(replay.commandOutcome.replayed).toBe(true);
      expect(replay.commandOutcome.eventId).toBe(first.commandOutcome.eventId);
      expect(await taskEvents(w, "UserChat")).toHaveLength(1);
    }));

  it("joins a role mentioned without text and sends the same notice as the sidebar +", () =>
    withDb(async (db) => {
      const w = await world(db);
      const res = await send(w, `[@Docs](agent://${w.docsRoleId})`);
      expect(res).toMatchObject({ ok: true, warnings: [] });
      const docs = await agentByWire(w, "docs");
      if (!docs) throw new Error("docs missing");
      const [chat] = await taskEvents(w, "UserChat");
      const [routed] = await taskEvents(w, "UserChatRouted");
      expect(routed?.payload).toMatchObject({
        type: "UserChatRouted",
        triggeringEventId: chat?.id,
        failures: [],
      });
      const inputs = await coordinatorInputs(w);
      expect(inputs.map((row) => row.notificationId)).toEqual([
        `colleague-joined:${String(docs.id)}`,
      ]);
      expect(inputs[0]?.payload).toContain("added @docs (Docs: d) to this task");
      if (!chat || !routed) throw new Error("events missing");
      expect(transcriptStatus(chat, routed)).toBe("pending");
    }));

  it("assigns a worker in the coordinator's name, once per command", () =>
    withDb(async (db) => {
      const w = await world(db);
      const text = "[@worker](agent://worker) fix the build";
      await send(w, text, "cmd-1");
      await send(w, text, "cmd-1");
      const worker = await agentByWire(w, "worker");
      if (!worker) throw new Error("worker missing");
      const assigned = await db.select().from(todos).where(eq(todos.targetAgentId, worker.id));
      expect(assigned).toHaveLength(1);
      expect(assigned[0]).toMatchObject({
        kind: "assignment",
        content: text,
        createdByAgentId: w.s.coordinator.id,
      });
      expect(await taskEvents(w, "UserChat")).toHaveLength(1);
      expect(await taskEvents(w, "UserChatRouted")).toHaveLength(1);
      const inputs = await coordinatorInputs(w);
      expect(inputs).toHaveLength(1);
      expect(inputs[0]?.payload).toContain("assigned in your name: @worker");
    }));

  it("hands a coordinator-addressed message to the coordinator and only joins roles", () =>
    withDb(async (db) => {
      const w = await world(db);
      await send(
        w,
        `[@coordinator](agent://coordinator) ask [@Docs](agent://${w.docsRoleId}) to check`,
      );
      const docs = await agentByWire(w, "docs");
      expect(docs).toBeDefined();
      expect(await db.select().from(todos).where(eq(todos.kind, "assignment"))).toHaveLength(0);
      expect(await taskEvents(w, "UserChatRouted")).toHaveLength(0);
      const inputs = await coordinatorInputs(w);
      expect(inputs.some((row) => row.notificationId?.startsWith("composer-input:"))).toBe(true);
    }));

  it("admits coordinator-addressed mentions of a capped worker without an assignment", () =>
    withDb(async (db) => {
      const w = await world(db);
      const worker = await agentByWire(w, "worker");
      if (!worker) throw new Error("worker missing");
      await db.insert(events).values({
        id: ulid(),
        taskId: w.s.taskId,
        agentId: worker.id,
        eventType: "ContextLength",
        source: "runtime",
        payload: {
          type: "ContextLength",
          agentId: String(worker.id),
          tokensUsed: 10,
          tokensMax: 100,
          compactions: 99,
        } as never,
      });
      const response = await send(
        w,
        "[@coordinator](agent://coordinator) please review [@worker](agent://worker) work",
      );
      expect(response.commandOutcome.state).toBe("accepted");
      expect(await taskEvents(w, "UserChat")).toHaveLength(1);
      expect(await taskEvents(w, "UserChatRouted")).toHaveLength(0);
      expect(await db.select().from(todos).where(eq(todos.kind, "assignment"))).toHaveLength(0);
      const inputs = await coordinatorInputs(w);
      expect(inputs.some((row) => row.notificationId?.startsWith("composer-input:"))).toBe(true);
    }));

  it("refuses an unjoinable role before writing anything", () =>
    withDb(async (db) => {
      const w = await world(db);
      await expect(send(w, `[@Lead](agent://${w.otherCoordinatorRoleId}) hi`)).rejects.toThrow(
        /cannot join/,
      );
      expect(await taskEvents(w, "UserChat")).toHaveLength(0);
    }));

  it("refuses colleague mentions on a closed task", () =>
    withDb(async (db) => {
      const w = await world(db, "completed");
      await expect(send(w, "[@worker](agent://worker) one more thing")).rejects.toThrow(/closed/);
      expect(await taskEvents(w, "UserChat")).toHaveLength(0);
    }));

  it("refuses a worker at its compaction cap before writing anything", () =>
    withDb(async (db) => {
      const w = await world(db);
      const worker = await agentByWire(w, "worker");
      if (!worker) throw new Error("worker missing");
      await db.insert(events).values({
        id: ulid(),
        taskId: w.s.taskId,
        agentId: worker.id,
        eventType: "ContextLength",
        source: "runtime",
        payload: {
          type: "ContextLength",
          agentId: String(worker.id),
          tokensUsed: 10,
          tokensMax: 100,
          compactions: 99,
        } as never,
      });
      await expect(send(w, "[@worker](agent://worker) more")).rejects.toThrow();
      expect(await taskEvents(w, "UserChat")).toHaveLength(0);
    }));

  it("refuses the message before assignments when its validator has no target", () =>
    withDb(async (db) => {
      const w = await world(db);
      await expect(
        send(
          w,
          `[@Reviewer](agent://${w.reviewerRoleId}) [@worker](agent://worker) look at errors`,
        ),
      ).rejects.toThrow(/no submitted Result/);
      expect(await taskEvents(w, "UserChat")).toHaveLength(0);
      expect(await db.select().from(todos)).toHaveLength(0);
    }));

  it("turns a requestValidation refusal into a warning", () =>
    withDb(async (db) => {
      const w = await world(db, "review");
      vi.mocked(requestValidation).mockRejectedValue(new McpToolError("validator crashed"));
      const { seedSubmittedResultV2 } = await import("../helpers/result-fixtures");
      await seedSubmittedResultV2(db, w.s.taskId);
      const res = await send(w, `[@Reviewer](agent://${w.reviewerRoleId}) look`);
      expect("warnings" in res && res.warnings).toEqual([
        "@reviewer: validator crashed; no validation was started",
      ]);
    }));

  it("leaves a review in place for a join and a validator request", () =>
    withDb(async (db) => {
      const w = await world(db, "review");
      vi.mocked(requestValidation).mockResolvedValue({ validationId: "v", deduped: false });
      await send(w, `[@Docs](agent://${w.docsRoleId})`);
      const before = (await resolveTaskState(db, w.s.taskId))?.phase;
      expect(before).toBe("assess");
      expect(await coordinatorInputs(w)).toHaveLength(0);
      expect(await taskEvents(w, "UserChatRouted")).toHaveLength(1);
    }));

  it("binds a second mention during review to a fresh instance of the validator's role", () =>
    withDb(async (db) => {
      const w = await world(db, "review");
      const { seedSubmittedResultV2 } = await import("../helpers/result-fixtures");
      await seedSubmittedResultV2(db, w.s.taskId);
      const first = await send(w, `[@Reviewer](agent://${w.reviewerRoleId}) look`);
      expect("warnings" in first && first.warnings).toEqual([]);
      const second = await send(w, `[@Reviewer](agent://${w.reviewerRoleId}) also check logging`);
      expect("warnings" in second && second.warnings).toEqual([]);
      const passes = await db.select().from(validations).orderBy(validations.number);
      expect(passes).toHaveLength(2);
      const fresh = await agentByWire(w, "reviewer_2");
      expect(passes.map((pass) => pass.validatorAgentId)).toEqual([
        (await agentByWire(w, "reviewer"))?.id,
        fresh?.id,
      ]);
      expect(
        (
          await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, fresh?.id ?? -1))
        )[0]?.payload,
      ).toContain("also check logging");
      expect((await resolveTaskState(db, w.s.taskId))?.phase).toBe("assess");
    }));

  it("adds a second validator to the running round before the message is routed", () =>
    withDb(async (db) => {
      const w = await world(db);
      const auditorRoleId = ulid();
      await db.insert(roles).values({
        id: auditorRoleId,
        projectId: w.s.projectId,
        name: "Auditor",
        description: "a",
        systemPrompt: "a",
        agent: { type: "claude", model: "opus" },
        isValidator: true,
      });
      const { seedSubmittedResultV2 } = await import("../helpers/result-fixtures");
      await seedSubmittedResultV2(db, w.s.taskId);
      expect((await send(w, `[@Reviewer](agent://${w.reviewerRoleId}) look`)).warnings).toEqual([]);
      const second = await send(w, `[@Auditor](agent://${auditorRoleId}) check auth`);
      expect(second.warnings).toEqual([]);

      const auditor = await agentByWire(w, "auditor");
      if (!auditor) throw new Error("auditor missing");
      const passes = await db.select().from(validations);
      expect(passes).toHaveLength(2);
      expect(new Set(passes.map((pass) => pass.roundId)).size).toBe(1);
      const [routed] = await db
        .select()
        .from(events)
        .where(
          and(
            eq(events.taskId, w.s.taskId),
            eq(events.dedupeKey, `mention-routed:${second.commandOutcome.eventId ?? ""}`),
          ),
        );
      if (!routed) throw new Error("routing event missing");
      const admission = (await taskEvents(w, "SystemInput"))
        .concat(await taskEvents(w, "ValidationStarted"))
        .filter((row) => row.agentId === auditor.id);
      expect(admission.map((row) => row.eventType).sort()).toEqual([
        "SystemInput",
        "ValidationStarted",
      ]);
      for (const row of admission) expect(row.id < routed.id).toBe(true);
    }));

  it("refuses a join whose model the runtime lacks before writing anything", () =>
    withDb(async (db) => {
      const w = await world(db);
      await db
        .update(roles)
        .set({ agent: { type: "claude", model: "missing-model" } })
        .where(eq(roles.id, w.docsRoleId));
      await expect(send(w, `[@Docs](agent://${w.docsRoleId}) write docs`)).rejects.toThrow(
        /model "missing-model" is not available/,
      );
      expect(await taskEvents(w, "UserChat")).toHaveLength(0);
      expect(await agentByWire(w, "docs")).toBeUndefined();
    }));

  it("rolls back failed-task revival when a mentioned role's adapter is unavailable", () =>
    withDb(async (db) => {
      const w = await world(db);
      const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, w.s.taskId));
      if (!state?.lastLifecycleEventId) throw new Error("task lifecycle head missing");
      await db.transaction((tx) =>
        appendAndProjectTaskLifecycle(tx, {
          taskId: w.s.taskId,
          dedupeKey: "test:chat-failure",
          previousLifecycleEventId: state.lastLifecycleEventId,
          source: "runtime",
          payload: { type: "TaskFailed", cycle: state.cycle, cause: "agent_exit" },
        }),
      );
      await db
        .update(roles)
        .set({ agent: { type: "codex", model: "unavailable" } })
        .where(eq(roles.id, w.docsRoleId));
      const [before] = await db.select().from(tasks).where(eq(tasks.id, w.s.taskId));
      const eventsBefore = await db.select().from(events).where(eq(events.taskId, w.s.taskId));
      await expect(send(w, `[@Docs](agent://${w.docsRoleId}) write docs`)).rejects.toThrow(
        /adapter "codex" is not available/,
      );
      const [after] = await db.select().from(tasks).where(eq(tasks.id, w.s.taskId));
      expect(after?.cardChangeSeq).toBe(before?.cardChangeSeq);
      expect(await db.select().from(events).where(eq(events.taskId, w.s.taskId))).toEqual(
        eventsBefore,
      );
      expect(await resolveTaskState(db, w.s.taskId)).toMatchObject({
        phase: "closed",
        outcome: "error",
      });
      expect(await agentByWire(w, "docs")).toBeUndefined();
    }));

  it("settles the bubble with a warning when a join fails after the chat is recorded", () =>
    withDb(async (db) => {
      const w = await world(db);
      const [task] = await db.select().from(tasks).where(eq(tasks.id, w.s.taskId));
      if (!task) throw new Error("task missing");
      const text = `[@Docs](agent://${w.docsRoleId}) write docs`;
      const mentions = await resolveRoutable(db, task, text);
      await db
        .update(roles)
        .set({ agent: { type: "claude", model: "missing-model" } })
        .where(eq(roles.id, w.docsRoleId));
      const warnings = await routeChatMentions(db, {
        task,
        mentions,
        text,
        userWire: "testuser",
        userId: w.s.userId,
        commandId: "cmd-late",
        userChatEventId: "evt-late",
      });
      expect(warnings).toEqual([expect.stringMatching(/model "missing-model"/)]);
      const [routed] = await taskEvents(w, "UserChatRouted");
      expect(routed?.payload).toMatchObject({
        triggeringEventId: "evt-late",
        failures: [{ cause: "not_joinable", message: warnings[0] }],
      });
    }));

  it("resumes a review to execute for a worker assignment", () =>
    withDb(async (db) => {
      const w = await world(db, "review");
      await send(w, "[@worker](agent://worker) fix the typo");
      expect((await resolveTaskState(db, w.s.taskId))?.phase).toBe("execute");
    }));

  it("brings a retired worker back for a chat assignment", () =>
    withDb(async (db) => {
      const w = await world(db);
      const worker = await agentByWire(w, "worker");
      if (!worker) throw new Error("worker missing");
      await db
        .update(agents)
        .set({ state: "unknown", pid: null, intentionalStopAt: new Date(), stopReason: "retired" })
        .where(eq(agents.id, worker.id));

      const res = await send(w, "[@worker](agent://worker) redo the migration");

      expect(res).toMatchObject({ ok: true, warnings: [] });
      expect(await agentByWire(w, "worker")).toMatchObject({
        intentionalStopAt: null,
        stopReason: null,
      });
      const [assignment] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, worker.id));
      expect(assignment?.payload).toContain("redo the migration");
    }));

  it("warns when the coordinator cannot receive the mention notice", () =>
    withDb(async (db) => {
      const w = await world(db);
      await db
        .update(agents)
        .set({ state: "unknown", pid: null, intentionalStopAt: new Date(), stopReason: "retired" })
        .where(eq(agents.id, w.s.coordinator.id));
      const [task] = await db.select().from(tasks).where(eq(tasks.id, w.s.taskId));
      if (!task) throw new Error("task missing");
      const text = "[@worker](agent://worker) fix the typo";
      const mentions = await resolveRoutable(db, task, text);

      const warnings = await routeChatMentions(db, {
        task,
        mentions,
        text,
        userWire: "testuser",
        userId: w.s.userId,
        commandId: "cmd-stopped-coordinator",
        userChatEventId: "evt-stopped-coordinator",
      });

      expect(warnings).toEqual(["@coordinator did not receive it: it is retired"]);
      expect(await coordinatorInputs(w)).toEqual([]);
    }));

  it("reports a composer message to a retired coordinator as not delivered", () =>
    withDb(async (db) => {
      const w = await world(db);
      await db
        .update(agents)
        .set({ state: "unknown", pid: null, intentionalStopAt: new Date(), stopReason: "retired" })
        .where(eq(agents.id, w.s.coordinator.id));

      await expect(send(w, "are you there?")).resolves.toMatchObject({ delivered: false });
    }));
});

it("recovers frozen mention targets when admission commits without a background kick", () =>
  withDb(async (db) => {
    const w = await world(db);
    const { deferredPostCommitWork } =
      await import("@/server/task-state/effects/deferred-dispatch");
    const { runEffectSweep } = await import("@/server/task-state/effects/dispatcher");
    const { taskEffects } = await import("@/server/db/schema");
    const response = await deferredPostCommitWork.run([], () =>
      w.caller.sendCoordinatorInput({
        taskId: w.s.taskId,
        projectId: w.s.projectId,
        commandId: ulid(),
        text: `[@Docs](agent://${w.docsRoleId})`,
      }),
    );
    expect(response.commandOutcome.state).toBe("accepted");
    expect(await agentByWire(w, "docs")).toBeUndefined();
    const [effect] = await db
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.effectKind, "chat_mention_route"));
    expect(effect?.payload).toMatchObject({ targets: [{ roleId: w.docsRoleId, agentId: null }] });
    await runEffectSweep(db, { effectIds: [effect?.id ?? ""], limit: 1 });
    expect(await agentByWire(w, "docs")).toBeDefined();
    expect(await taskEvents(w, "UserChatRouted")).toHaveLength(1);
  }));

describe("chat attempts and Discard", () => {
  it("retries a dropped coordinator delivery, replays by command, and refuses a second pending retry", () =>
    withDb(async (db) => {
      const w = await world(db);
      const sent = await send(w, "keep the original text");
      const eventId = sent.commandOutcome.eventId;
      if (!eventId) throw new Error("chat event missing");
      const { terminallyRemovePendingInput, pendingInputTerminalRemovalIdentity } =
        await import("@/server/engine/pending-input-outbox");
      const [pending] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.triggeringEventId, eventId));
      if (!pending) throw new Error("coordinator input missing");
      await terminallyRemovePendingInput(db, {
        identity: pendingInputTerminalRemovalIdentity(pending),
        reason: "dropped",
        cause: "needs_manual_start",
      });
      const input = { projectId: w.s.projectId, taskId: w.s.taskId, eventId, commandId: ulid() };
      const first = await w.caller.retryChatDelivery(input);
      const replay = await w.caller.retryChatDelivery(input);
      expect(first.commandOutcome.attemptId).toBe(input.commandId);
      expect(replay.commandOutcome.replayed).toBe(true);
      await expect(w.caller.retryChatDelivery({ ...input, commandId: ulid() })).rejects.toThrow(
        /no failed delivery/,
      );
      await flushBackgroundWork();
      const [retry] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.triggeringEventId, eventId));
      expect(retry?.chatOrigin).toEqual({
        userChatEventId: eventId,
        recipient: null,
        attemptId: input.commandId,
      });
      if (!retry) throw new Error("retry input missing");
      await terminallyRemovePendingInput(db, {
        identity: pendingInputTerminalRemovalIdentity(retry),
        reason: "consumed",
      });
      const [delivered] = await taskEvents(w, "UserChatAttemptDelivered");
      expect(delivered?.payload).toMatchObject({
        triggeringEventId: eventId,
        attemptId: input.commandId,
        recipient: null,
      });
    }));
  it("retries only the failed worker's open todo and leaves its successful colleague alone", () =>
    withDb(async (db) => {
      const w = await world(db);
      const sent = await send(
        w,
        `[@worker](agent://worker) [@Docs](agent://${w.docsRoleId}) fix it`,
      );
      const eventId = sent.commandOutcome.eventId;
      if (!eventId) throw new Error("chat event missing");
      const worker = await agentByWire(w, "worker");
      const docs = await agentByWire(w, "docs");
      if (!worker || !docs) throw new Error("worker missing");
      const rows = await db.select().from(pendingAgentInputs);
      const pending = rows.find(
        (r) => r.targetAgentId === worker.id && r.chatOrigin?.userChatEventId === eventId,
      );
      const docsInputs = rows.filter((r) => r.targetAgentId === docs.id);
      if (!pending) throw new Error("assignment missing");
      const { terminallyRemovePendingInput, pendingInputTerminalRemovalIdentity } =
        await import("@/server/engine/pending-input-outbox");
      await terminallyRemovePendingInput(db, {
        identity: pendingInputTerminalRemovalIdentity(pending),
        reason: "dropped",
        cause: "refused",
      });
      const input = { projectId: w.s.projectId, taskId: w.s.taskId, eventId, commandId: ulid() };
      await w.caller.retryChatRouting(input);
      await expect(w.caller.retryChatRouting({ ...input, commandId: ulid() })).rejects.toThrow(
        /no failed delivery/,
      );
      await flushBackgroundWork();
      const after = await db.select().from(pendingAgentInputs);
      expect(after.filter((r) => r.targetAgentId === docs.id)).toEqual(docsInputs);
      expect(await db.select().from(todos).where(eq(todos.targetAgentId, worker.id))).toHaveLength(
        1,
      );
      expect(after.find((r) => r.targetAgentId === worker.id)?.chatOrigin?.attemptId).toBe(
        input.commandId,
      );
      expect((await taskEvents(w, "UserChatRouted")).at(-1)?.payload).toMatchObject({
        attemptId: input.commandId,
        recipients: [{ agentId: worker.id }],
        failures: [],
      });
    }));
  it("Discard is author-only and idempotent, fences replays and refuses retries", () =>
    withDb(async (db) => {
      const w = await world(db);
      const sent = await send(w, "[@worker](agent://worker) fix it");
      const eventId = sent.commandOutcome.eventId;
      if (!eventId) throw new Error("chat missing");
      const input = { projectId: w.s.projectId, taskId: w.s.taskId, eventId };
      const { discardChat } = await import("@/server/engine/chat-retry");
      await expect(discardChat(db, input, "someone-else")).rejects.toThrow(
        /Only the message author/,
      );
      await w.caller.cancelPendingChatInput(input);
      await w.caller.cancelPendingChatInput(input);
      expect(await taskEvents(w, "UserChatCancelled")).toHaveLength(1);
      await expect(w.caller.retryChatRouting({ ...input, commandId: ulid() })).rejects.toThrow(
        /discarded/,
      );
      const [task] = await db.select().from(tasks).where(eq(tasks.id, w.s.taskId));
      if (!task) throw new Error("task missing");
      const mentions = await resolveRoutable(db, task, "[@worker](agent://worker) fix it");
      await routeChatMentions(db, {
        task,
        mentions,
        text: "fix it",
        userId: w.s.userId,
        userWire: "testuser",
        commandId: ulid(),
        userChatEventId: eventId,
        attemptId: ulid(),
      });
      expect(
        (await db.select().from(pendingAgentInputs)).filter(
          (r) => r.chatOrigin?.userChatEventId === eventId,
        ),
      ).toHaveLength(0);
    }));
  it("records late failure for a coordinator mention notice using the stored recipient and attempt", () =>
    withDb(async (db) => {
      const w = await world(db);
      const sent = await send(w, "[@worker](agent://worker) fix it");
      const [notice] = await coordinatorInputs(w);
      if (!notice) throw new Error("notice missing");
      const { terminallyRemovePendingInput, pendingInputTerminalRemovalIdentity } =
        await import("@/server/engine/pending-input-outbox");
      await terminallyRemovePendingInput(db, {
        identity: pendingInputTerminalRemovalIdentity(notice),
        reason: "deliberate_stop",
      });
      expect((await taskEvents(w, "UserChatRouteFailed"))[0]?.payload).toMatchObject({
        triggeringEventId: sent.commandOutcome.eventId,
        attemptId: sent.commandOutcome.eventId,
        recipient: { agentId: w.s.coordinator.id },
        cause: "stopped",
      });
    }));
  it("routes a legacy witnessless worker but refuses an unadmitted validator", () =>
    withDb(async (db) => {
      const w = await world(db);
      const { seedSubmittedResultV2 } = await import("../helpers/result-fixtures");
      await seedSubmittedResultV2(db, w.s.taskId);
      const [task] = await db.select().from(tasks).where(eq(tasks.id, w.s.taskId));
      if (!task) throw new Error("task missing");
      const text = `[@Reviewer](agent://${w.reviewerRoleId}) [@worker](agent://worker) check it`;
      const mentions = await resolveRoutable(db, task, text);
      await routeChatMentions(db, {
        task,
        mentions,
        text,
        userId: w.s.userId,
        userWire: "testuser",
        commandId: ulid(),
        userChatEventId: ulid(),
      });
      expect(await db.select().from(validations)).toHaveLength(0);
      expect((await taskEvents(w, "UserChatRouted"))[0]?.payload).toMatchObject({
        failures: [{ cause: "witness_missing" }],
      });
      expect(await db.select().from(todos).where(eq(todos.kind, "assignment"))).toHaveLength(1);
    }));
});

it("Discard fences the next recipient after the first routing step", () =>
  withDb(async (db) => {
    const w = await world(db);
    const colleagues = await import("@/server/engine/task-colleagues");
    const { chatRoutingContext } = await import("@/server/engine/chat-routing-context");
    let reached: () => void = () => {
      throw new Error("gate not initialized");
    };
    const first = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let release: () => void = () => {
      throw new Error("gate not initialized");
    };
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    let eventId: string | undefined;
    const spy = vi.spyOn(colleagues, "assignFromUser").mockImplementationOnce(async () => {
      eventId = chatRoutingContext.getStore()?.origin.userChatEventId;
      reached();
      await next;
      return { seq: 1, dropped: "refused" };
    });
    try {
      await w.caller.sendCoordinatorInput({
        projectId: w.s.projectId,
        taskId: w.s.taskId,
        text: `[@worker](agent://worker) [@Docs](agent://${w.docsRoleId}) fix it`,
        commandId: ulid(),
      });
      await first;
      if (!eventId) throw new Error("chat missing");
      await w.caller.cancelPendingChatInput({
        projectId: w.s.projectId,
        taskId: w.s.taskId,
        eventId,
      });
      release();
      await flushBackgroundWork();
      expect(await agentByWire(w, "docs")).toBeUndefined();
      expect(await db.select().from(todos)).toHaveLength(0);
      expect(await db.select().from(pendingAgentInputs)).toHaveLength(0);
    } finally {
      release();
      spy.mockRestore();
    }
  }));

it("a worker's terminal todo gets a retry-scoped fresh assignment", () =>
  withDb(async (db) => {
    const w = await world(db);
    const sent = await send(w, "[@worker](agent://worker) fix it");
    const eventId = sent.commandOutcome.eventId;
    if (!eventId) throw new Error("chat missing");
    const worker = await agentByWire(w, "worker");
    if (!worker) throw new Error("worker missing");
    const [old] = await db.select().from(todos).where(eq(todos.targetAgentId, worker.id));
    if (!old) throw new Error("todo missing");
    const { releaseTodosForRetiredAgent } = await import("@/server/engine/agent-retire");
    await db
      .update(agents)
      .set({ intentionalStopAt: new Date(), stopReason: "retired", state: "unknown", pid: null })
      .where(eq(agents.id, worker.id));
    await releaseTodosForRetiredAgent(db, {
      taskId: w.s.taskId,
      agent: worker,
      reason: "retired",
      notify: false,
    });
    const commandId = ulid();
    await w.caller.retryChatRouting({
      projectId: w.s.projectId,
      taskId: w.s.taskId,
      eventId,
      commandId,
    });
    await flushBackgroundWork();
    const after = await db.select().from(todos).where(eq(todos.targetAgentId, worker.id));
    expect(after).toHaveLength(2);
    expect(after.find((todo) => todo.id !== old.id)).toMatchObject({ completed: false });
    const [pending] = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, worker.id));
    expect(pending?.chatOrigin?.attemptId).toBe(commandId);
  }));

it("a lost validator's terminal pass gets a fresh retry pass that completes", () =>
  withDb(async (db) => {
    const w = await world(db);
    const { seedSubmittedResultV2 } = await import("../helpers/result-fixtures");
    await seedSubmittedResultV2(db, w.s.taskId);
    const sent = await send(w, `[@Reviewer](agent://${w.reviewerRoleId}) review it`);
    const eventId = sent.commandOutcome.eventId;
    if (!eventId) throw new Error("chat missing");
    const reviewer = await agentByWire(w, "reviewer");
    if (!reviewer) throw new Error("validator missing");
    const [old] = await db.select().from(validations);
    if (!old) throw new Error("pass missing");
    const { failRunningValidationsForAgent, completeValidationPass } =
      await import("@/server/engine/validation");
    await failRunningValidationsForAgent(db, reviewer.id, reviewer.executionGeneration);
    const commandId = ulid();
    await w.caller.retryChatRouting({
      projectId: w.s.projectId,
      taskId: w.s.taskId,
      eventId,
      commandId,
    });
    await flushBackgroundWork();
    const rows = await db.select().from(validations);
    const fresh = rows.find((row) => row.id !== old.id);
    expect(fresh).toMatchObject({ status: "running" });
    if (!fresh?.assignmentTodoId) throw new Error("fresh assignment missing");
    // The retry runs on a fresh instance of the role, not the lost one.
    const [retryAgent] = await db
      .select()
      .from(agents)
      .where(eq(agents.id, fresh.validatorAgentId ?? -1));
    if (!retryAgent) throw new Error("retry validator missing");
    expect(retryAgent).toMatchObject({ roleId: reviewer.roleId, wireName: "reviewer_2" });
    await completeValidationPass(db, {
      validationId: fresh.id,
      todoId: fresh.assignmentTodoId,
      summary: "Looks fine",
      senderAgentId: retryAgent.id,
      senderWire: retryAgent.wireName,
      commandId: ulid(),
    });
    expect(
      (await db.select().from(validations).where(eq(validations.id, fresh.id)))[0]?.status,
    ).toBe("completed");
  }));

it("a routing retry redelivers a running pass's assignment as a validation assignment", () =>
  withDb(async (db) => {
    const w = await world(db);
    const { seedSubmittedResultV2 } = await import("../helpers/result-fixtures");
    await seedSubmittedResultV2(db, w.s.taskId);
    const sent = await send(w, `[@Reviewer](agent://${w.reviewerRoleId}) review it`);
    const eventId = sent.commandOutcome.eventId;
    if (!eventId) throw new Error("chat missing");
    const reviewer = await agentByWire(w, "reviewer");
    if (!reviewer) throw new Error("validator missing");
    const [pending] = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, reviewer.id));
    if (!pending) throw new Error("assignment missing");
    const { terminallyRemovePendingInput, pendingInputTerminalRemovalIdentity } =
      await import("@/server/engine/pending-input-outbox");
    await terminallyRemovePendingInput(db, {
      identity: pendingInputTerminalRemovalIdentity(pending),
      reason: "dropped",
      cause: "refused",
    });
    const commandId = ulid();
    await w.caller.retryChatRouting({
      projectId: w.s.projectId,
      taskId: w.s.taskId,
      eventId,
      commandId,
    });
    await flushBackgroundWork();
    expect(await db.select().from(validations)).toHaveLength(1);
    const [redelivered] = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, reviewer.id));
    expect(redelivered).toMatchObject({ kind: "question" });
    expect(redelivered?.notificationId).toMatch(/^chat-redelivery:/);
    const assignments = (await taskEvents(w, "SystemInput")).filter(
      (row) => row.agentId === reviewer.id,
    );
    expect(assignments.map((row) => row.payload)).toEqual([
      expect.objectContaining({ kind: "validation_assignment" }),
      expect.objectContaining({ kind: "validation_assignment" }),
    ]);
  }));

it("a witnessless retained validation admission replays without another pass", () =>
  withDb(async (db) => {
    const w = await world(db);
    const { seedSubmittedResultV2 } = await import("../helpers/result-fixtures");
    await seedSubmittedResultV2(db, w.s.taskId);
    const { joinColleague, requestUserValidation } =
      await import("@/server/engine/task-colleagues");
    const reviewer = (await joinColleague(db, { taskId: w.s.taskId, roleId: w.reviewerRoleId }))
      .agent;
    const [task] = await db.select().from(tasks).where(eq(tasks.id, w.s.taskId));
    if (!task) throw new Error("task missing");
    const commandId = ulid(),
      eventId = ulid();
    await requestUserValidation(db, {
      task,
      validator: reviewer,
      text: "review it",
      commandId,
      eventId,
    });
    const text = "[@reviewer](agent://reviewer) review it";
    const mentions = await resolveRoutable(db, task, text);
    expect(
      await routeChatMentions(db, {
        task,
        mentions,
        text,
        userId: w.s.userId,
        userWire: "testuser",
        commandId,
        userChatEventId: eventId,
      }),
    ).toEqual([]);
    expect(await db.select().from(validations)).toHaveLength(1);
    expect((await taskEvents(w, "UserChatRouted"))[0]?.payload).toMatchObject({ failures: [] });
    const [pending] = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, reviewer.id));
    expect(pending?.chatOrigin?.userChatEventId).toBe(eventId);
  }));

it("a second mention's fresh-instance assignment keeps its own chat origin on late expiry", () =>
  withDb(async (db) => {
    const w = await world(db);
    const { seedSubmittedResultV2 } = await import("../helpers/result-fixtures");
    await seedSubmittedResultV2(db, w.s.taskId);
    await send(w, `[@Reviewer](agent://${w.reviewerRoleId}) review it`);
    const second = await send(w, `[@Reviewer](agent://${w.reviewerRoleId}) check auth too`);
    const reviewer = await agentByWire(w, "reviewer");
    const fresh = await agentByWire(w, "reviewer_2");
    if (!reviewer || !fresh) throw new Error("validator missing");
    const [note] = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, fresh.id));
    if (!note) throw new Error("assignment missing");
    const { terminallyRemovePendingInput, pendingInputTerminalRemovalIdentity } =
      await import("@/server/engine/pending-input-outbox");
    await terminallyRemovePendingInput(db, {
      identity: pendingInputTerminalRemovalIdentity(note),
      reason: "ttl",
    });
    expect((await taskEvents(w, "UserChatRouteFailed")).at(-1)?.payload).toMatchObject({
      triggeringEventId: second.commandOutcome.eventId,
      attemptId: second.commandOutcome.eventId,
      // The origin names the mentioned validator, which keys its replay.
      recipient: { agentId: reviewer.id },
      cause: "ttl",
    });
    expect((await db.select().from(validations))[0]?.status).toBe("running");
  }));

describe("E2E recipient drop reaches the coordinator-filtered transcript", () => {
  it.each(["refused", "needs_manual_start"] as const)(
    "projects a worker %s after routing, publication and filtering",
    (cause) =>
      withDb(async (db) => {
        const previousE2eDb = process.env.E2E_DB;
        process.env.E2E_DB = "pglite";
        let unsubscribe: (() => void) | undefined;
        try {
          const w = await world(db);
          const sent = await send(
            w,
            cause === "refused"
              ? "[@worker](agent://worker) recipient drop"
              : `[@worker](agent://worker) [@docs](agent://${w.docsRoleId}) partial recipient drop`,
          );
          const eventId = sent.commandOutcome.eventId;
          const worker = await agentByWire(w, "worker");
          if (!eventId || !worker) throw new Error("Chat and worker required");
          const [pending] = await db
            .select()
            .from(pendingAgentInputs)
            .where(
              and(
                eq(pendingAgentInputs.taskId, w.s.taskId),
                eq(pendingAgentInputs.targetAgentId, worker.id),
              ),
            );
          expect(pending?.chatOrigin).toEqual({
            userChatEventId: eventId,
            attemptId: eventId,
            recipient: { agentId: worker.id, roleId: worker.roleId, wire: worker.wireName },
          });
          const project = async () => {
            const history = (
              await db
                .select()
                .from(events)
                .where(eq(events.taskId, w.s.taskId))
                .orderBy(events.createdAt, events.id)
            ).flatMap((row) => {
              const wire = uiEventWireFromRowOrNull(row);
              return wire ? [wire] : [];
            });
            return mapUiEventWiresToTranscriptEvents(
              history.filter((ev) =>
                isEventVisibleForAgentFilter(ev, w.s.coordinator.id, { taskScope: true }),
              ),
            ).find((row) => row.id === eventId);
          };
          expect(await project()).toMatchObject({
            kind: "user",
            pending: true,
            recipientFailures: [],
          });
          const routed = (await taskEvents(w, "UserChatRouted"))[0]?.payload;
          if (routed?.type !== "UserChatRouted") throw new Error("Routed event required");
          expect(routed.pendingRecipients).toContainEqual({
            agentId: worker.id,
            roleId: worker.roleId,
            wire: worker.wireName,
          });
          const frames: string[] = [];
          unsubscribe = registerUiTaskSubscriber(
            w.s.taskId,
            {
              readyState: 1,
              send: (frame: string) => {
                frames.push(frame);
              },
            } as never,
            "concise",
            {
              membershipId: w.s.membershipId,
              accountId: w.s.accountId,
              userId: w.s.userId,
              projectId: w.s.projectId,
            },
          );
          expect(
            await w.e2eCaller.dropChatRecipientInput({
              projectId: w.s.projectId,
              taskId: w.s.taskId,
              eventId,
              agentId: worker.id,
              cause,
            }),
          ).toEqual({ removed: 1 });
          const failures = frames.flatMap((frame) => {
            const wire = parseUiEventWireJson(frame);
            return wire?.payload.type === "UserChatRouteFailed" ? [wire] : [];
          });
          expect(failures).toHaveLength(1);
          expect(failures[0]?.payload).toEqual({
            type: "UserChatRouteFailed",
            triggeringEventId: eventId,
            attemptId: eventId,
            cause,
            recipient: { agentId: worker.id, roleId: worker.roleId, wire: worker.wireName },
          });
          expect((await taskEvents(w, "UserChatRouteFailed"))[0]?.agentId).toBe(worker.id);
          expect(await project()).toMatchObject({
            kind: "user",
            pending: false,
            recipientFailures: [
              {
                recipient: { agentId: worker.id, roleId: worker.roleId, wire: worker.wireName },
                cause,
              },
            ],
          });
        } finally {
          unsubscribe?.();
          if (previousE2eDb === undefined) delete process.env.E2E_DB;
          else process.env.E2E_DB = previousE2eDb;
        }
      }),
  );
});

describe("mention routing on coordinator-bound feedback", () => {
  async function routedWarnings(w: World): Promise<string[]> {
    const [routed] = await taskEvents(w, "UserChatRouted");
    if (routed?.payload.type !== "UserChatRouted") throw new Error("mentions were not routed");
    return routed.payload.failures.flatMap((failure) => failure.message ?? []);
  }

  async function assignments(w: World, wireName: string) {
    const agent = await agentByWire(w, wireName);
    if (!agent) throw new Error(`${wireName} missing`);
    return w.db.select().from(todos).where(eq(todos.targetAgentId, agent.id));
  }

  async function question(w: World) {
    const ask = await mcpAskUser(w.db, buildMcpSession(w.s, "coordinator"), {
      user: "testuser",
      questions: [{ content: "Who takes it?", choices: ["worker", "docs"] }],
    });
    const state = await resolveTaskState(w.db, w.s.taskId);
    const action = (kind: string) => {
      const found = state?.availableActions.find(
        (candidate) => candidate.kind === kind && candidate.ownerId === ask.todoId,
      );
      if (!found) throw new Error(`${kind} action missing`);
      return toTaskAvailableAction(found);
    };
    return { ...ask, answer: action("answer_question"), dismiss: action("dismiss_question") };
  }

  async function reply(w: World, surface: "answer" | "dismiss", text: string) {
    const q = await question(w);
    const scope = {
      projectId: w.s.projectId,
      taskId: w.s.taskId,
      todoSeq: q.id,
      commandId: ulid(),
    };
    if (surface === "answer") {
      await w.caller.answerUserQuestion({ ...scope, action: q.answer, answers: [text] });
    } else {
      await w.caller.dismissUserQuestion({ ...scope, action: q.dismiss, message: text });
    }
    await flushBackgroundWork();
    return q;
  }

  async function currentPlan(w: World, approved: boolean): Promise<string> {
    const planId = ulid();
    await installExactCurrentPlanSnapshot(w.db, { planId, taskId: w.s.taskId, content: "Phase 1" });
    if (approved) {
      await w.db
        .update(taskStates)
        .set({ phase: "execute", planGate: "none" })
        .where(eq(taskStates.taskId, w.s.taskId));
      await w.db.update(plans).set({ approvalStatus: "approved" }).where(eq(plans.id, planId));
    }
    return planId;
  }

  type Feedback = "plan_rejection" | "replanning" | "result_changes";

  async function feedbackWorld(db: TestDb, surface: Feedback) {
    const w = await world(db, surface === "result_changes" ? "review" : "planning");
    if (surface === "plan_rejection") await currentPlan(w, false);
    if (surface === "replanning") await currentPlan(w, true);
    if (surface === "result_changes") await seedSubmittedResultV2(db, w.s.taskId);
    return w;
  }

  async function giveFeedback(w: World, surface: Feedback, text: string) {
    const scope = { projectId: w.s.projectId, taskId: w.s.taskId };
    if (surface === "plan_rejection") {
      await w.caller.rejectPlan({
        ...scope,
        feedback: text,
        ...(await actionCredentials(w.db, w.s.taskId, "reject_plan")),
      });
    } else if (surface === "replanning") {
      const [plan] = await w.db
        .select({ id: plans.id })
        .from(plans)
        .where(and(eq(plans.taskId, w.s.taskId), eq(plans.isCurrent, true)));
      if (!plan) throw new Error("plan missing");
      await w.caller.requestReplanning({
        ...scope,
        commandId: ulid(),
        instructions: text,
        action: { kind: "request_replanning", ownerKind: "plan", ownerId: plan.id },
      });
    } else {
      const state = await resolveTaskState(w.db, w.s.taskId);
      const action = state?.availableActions.find(
        (candidate) => candidate.kind === "reject_deliverable" && candidate.ownerKind === "result",
      );
      if (!action?.ownerId) throw new Error("Result review action missing");
      const [attempt] = await w.db
        .select({ resultId: resultAttempts.resultId })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, action.ownerId));
      if (!attempt) throw new Error("Result attempt missing");
      await w.caller.submitReviewComments({
        ...scope,
        commandId: ulid(),
        resultReview: {
          resultId: attempt.resultId,
          attemptId: action.ownerId,
          action: toTaskAvailableAction(action),
        },
        scope: "task",
        comments: [],
        feedback: text,
      });
    }
    await flushBackgroundWork();
  }

  it.each(["answer", "dismiss"] as const)(
    "a question %s joins a bare mention and assigns a mention with text, as chat does",
    (surface) =>
      withDb(async (db) => {
        const w = await world(db);
        await reply(w, surface, `[@Docs](agent://${w.docsRoleId})`);
        expect(await agentByWire(w, "docs")).toBeDefined();
        expect(await assignments(w, "docs")).toHaveLength(0);

        const text = "[@worker](agent://worker) take the build";
        await reply(w, surface, text);
        expect(await assignments(w, "worker")).toMatchObject([
          { kind: "assignment", content: text, createdByAgentId: w.s.coordinator.id },
        ]);
        const label = surface === "answer" ? "a question answer" : "a question dismissal";
        expect((await coordinatorInputs(w)).map((row) => row.payload).join("\n")).toContain(
          `addressed colleagues in ${label}.`,
        );
      }),
  );

  it.each(["plan_rejection", "replanning", "result_changes"] as const)(
    "%s joins a mentioned validator without requesting validation",
    (surface) =>
      withDb(async (db) => {
        const w = await feedbackWorld(db, surface);
        vi.mocked(requestValidation).mockClear();
        await giveFeedback(w, surface, `[@Reviewer](agent://${w.reviewerRoleId}) check again`);
        expect(await agentByWire(w, "reviewer")).toBeDefined();
        expect(requestValidation).not.toHaveBeenCalled();
        expect(await db.select().from(validations)).toHaveLength(0);
        expect(await routedWarnings(w)).toEqual([]);
        expect((await coordinatorInputs(w)).map((row) => row.payload).join("\n")).toMatch(
          /@reviewer validation not started: .+; the next one is validated as usual/,
        );
      }),
  );

  it.each(["replanning", "result_changes"] as const)(
    "%s assigns a worker mentioned with text",
    (surface) =>
      withDb(async (db) => {
        const w = await feedbackWorld(db, surface);
        const text = "[@worker](agent://worker) handle cancellation";
        await giveFeedback(w, surface, text);
        expect(await assignments(w, "worker")).toMatchObject([{ content: text }]);
        expect(await routedWarnings(w)).toEqual([]);
      }),
  );

  it.each(["answer", "plan_rejection"] as const)(
    "%s with an unjoinable mention is refused with nothing committed",
    (surface) =>
      withDb(async (db) => {
        const w =
          surface === "answer" ? await world(db) : await feedbackWorld(db, "plan_rejection");
        const q = surface === "answer" ? await question(w) : undefined;
        const before = (
          await db.select({ id: events.id }).from(events).where(eq(events.taskId, w.s.taskId))
        ).length;
        const text = `[@Lead](agent://${w.otherCoordinatorRoleId}) take it`;
        const refused =
          q === undefined
            ? giveFeedback(w, "plan_rejection", text)
            : w.caller.answerUserQuestion({
                projectId: w.s.projectId,
                taskId: w.s.taskId,
                todoSeq: q.id,
                commandId: ulid(),
                action: q.answer,
                answers: [text],
              });
        await expect(refused).rejects.toThrow(/cannot join/);
        expect(
          await db.select({ id: events.id }).from(events).where(eq(events.taskId, w.s.taskId)),
        ).toHaveLength(before);
        expect(
          await db
            .select()
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, w.s.taskId),
                eq(taskEffects.effectKind, "chat_mention_route"),
              ),
            ),
        ).toEqual([]);
        if (q) {
          const [row] = await db.select().from(todos).where(eq(todos.id, q.todoId));
          expect(row?.completed).toBe(false);
        }
      }),
  );

  it("a PAT host's text is not routed", () =>
    withDb(async (db) => {
      const w = await world(db);
      await db
        .update(tasks)
        .set({ kind: "manager", workflowId: null })
        .where(eq(tasks.id, w.s.taskId));
      expect(
        await admitTextMentions(db as never, {
          taskId: w.s.taskId,
          text: "[@worker](agent://worker) take it",
          validation: "route",
        }),
      ).toBeNull();
    }));
});
