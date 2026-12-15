import { flushBackgroundWork } from "@/server/engine/background";
import { updateTaskPolicy } from "../helpers/fixtures";
import { seedManagerWorkflow, setProjectManagerRole } from "@/server/engine/manager-workflow";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
/**
 * Colleagues joined from outside the task workflow: joinable filtering,
 * joining, the coordinator notice, user-made assignments, and validator
 * routing for a mentioned validator.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
  taskEffects,
  tasks,
  taskStates,
  todos,
  validationRounds,
  validations,
  workflowRoles,
  workflows,
} from "@/server/db/schema";
import { ensureTaskPlanCycleClaimTx } from "@/server/engine/plan-serial";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { preparedValidatorFor, scaffoldTask } from "../helpers/fixtures";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { TEST_CONNECTION_ID } from "../helpers/runtime-signal";
import { seedVerifiedGitCoordinator } from "../helpers/verified-git-execution";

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

vi.mock("@/server/engine/events", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/events")>();
  // Observe calls through both cached engine imports and the mocked namespace.
  return { ...actual, publishInsertedTaskEvent: vi.spyOn(actual, "publishInsertedTaskEvent") };
});

import { sendRuntimeCommand } from "@/server/runtime/commands";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import { completeValidationPass, requestValidation } from "@/server/engine/validation";
import { joinRunningRound } from "@/server/engine/validation-rounds";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import {
  assertUserAssignable,
  assignFromUser,
  joinColleague,
  listJoinableRoles,
  notifyColleagueJoined,
  requestUserValidation,
} from "@/server/engine/task-colleagues";
import * as selection from "@/server/engine/validator-selection";
import { validatorTopologyFor } from "@/server/engine/validator-selection";
import { isSoloTask } from "@/server/engine/solo-task";
import { resolveTaskState } from "@/server/task-state/resolve";

beforeEach(() => {
  vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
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
  soloLeadRoleId: string;
}

async function world(
  db: TestDb,
  status?: "planning" | "running" | "review" | "completed",
  withWorker = true,
): Promise<World> {
  const s = await scaffoldTask(db, { taskStatus: status ?? "running", withWorker });
  // `assertForkConfigAvailable` needs a connected runtime for the task.
  const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
  await db
    .update(runtimes)
    .set({ status: "connected", activeConnectionId: TEST_CONNECTION_ID, activeConnectionSeq: 1 })
    .where(eq(runtimes.id, runtimeId));
  await connectTestRuntime(db, runtimeId);
  await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
  const docsRoleId = ulid();
  const reviewerRoleId = ulid();
  const soloLeadRoleId = ulid();
  const agent = { type: "claude" as const, model: "opus" };
  await db.insert(roles).values([
    {
      id: docsRoleId,
      projectId: s.projectId,
      name: "Docs",
      description: "Writes docs",
      systemPrompt: "d",
      agent,
    },
    {
      id: reviewerRoleId,
      projectId: s.projectId,
      name: "Reviewer",
      description: "Reviews",
      systemPrompt: "r",
      agent,
      isValidator: true,
    },
    {
      id: soloLeadRoleId,
      projectId: s.projectId,
      name: "Solo-lead",
      description: "Leads alone",
      systemPrompt: "s",
      agent,
    },
  ]);
  await db.insert(workflows).values({
    id: ulid(),
    projectId: s.projectId,
    name: "Solo",
    coordinatorRoleId: soloLeadRoleId,
  });
  return { db, s, docsRoleId, reviewerRoleId, soloLeadRoleId };
}

async function addAuditor(db: TestDb, w: World): Promise<string> {
  const id = ulid();
  await db.insert(roles).values({
    id,
    projectId: w.s.projectId,
    name: "Auditor",
    description: "Audits",
    systemPrompt: "a",
    agent: { type: "claude", model: "opus" },
    isValidator: true,
  });
  return id;
}

async function loadTask(db: TestDb, taskId: string) {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
  if (!task) throw new Error("task missing");
  return task;
}

async function coordinatorInputs(db: TestDb, w: World) {
  return db
    .select()
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.targetAgentId, w.s.coordinator.id));
}

async function seedPendingPlan(db: TestDb, taskId: string): Promise<void> {
  const [state] = await db
    .select({ cycle: taskStates.cycle })
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId))
    .limit(1);
  if (!state) throw new Error("task state missing");
  await ensureTaskPlanCycleClaimTx(db, taskId, state.cycle);
  await db.insert(plans).values({
    id: ulid(),
    taskId,
    content: "Plan",
    approvalStatus: "pending",
    revision: 1,
    cycle: state.cycle,
    isCurrent: true,
  });
}

let sharedDatabase: Awaited<ReturnType<typeof createTestDatabase>> | undefined;

function shareGroupDatabase(): void {
  beforeAll(async () => {
    sharedDatabase = await createTestDatabase();
  });
  afterAll(async () => {
    await destroyTestDatabase(sharedDatabase?.pglite);
    sharedDatabase = undefined;
  });
}

async function withDb(fn: (db: TestDb) => Promise<void>): Promise<void> {
  if (sharedDatabase) {
    await fn(sharedDatabase.db);
    return;
  }
  const { db, pglite } = await createTestDatabase();
  try {
    await fn(db);
  } finally {
    await destroyTestDatabase(pglite);
  }
}

describe("listJoinableRoles", () => {
  shareGroupDatabase();
  it("lists roles outside the workflow and never a coordinator role", () =>
    withDb(async (db) => {
      const w = await world(db);
      const names = (await listJoinableRoles(db, w.s.taskId)).map((role) => role.name);
      expect(names).toEqual(["Docs", "Reviewer"]);
    }));

  it("keeps validators joinable on a regular task that has one, and drops joined roles", () =>
    withDb(async (db) => {
      const w = await world(db);
      const auditorRoleId = await addAuditor(db, w);
      await joinColleague(db, { taskId: w.s.taskId, roleId: w.reviewerRoleId });
      expect((await listJoinableRoles(db, w.s.taskId)).map((role) => role.name)).toEqual([
        "Auditor",
        "Docs",
      ]);
      await joinColleague(db, { taskId: w.s.taskId, roleId: auditorRoleId });
      expect((await listJoinableRoles(db, w.s.taskId)).map((role) => role.name)).toEqual(["Docs"]);
      const topology = await validatorTopologyFor(db, w.s.taskId);
      expect(topology.eligibleRoles.map((role) => role.id).sort()).toEqual(
        [w.reviewerRoleId, auditorRoleId].sort(),
      );
      // The workflow has no validator role: the first validator added is the default.
      expect(topology.defaultRole?.id).toBe(w.reviewerRoleId);
    }));

  it("offers the same roles regardless of workflow workers", () =>
    withDb(async (db) => {
      const w = await world(db);
      const before = await listJoinableRoles(db, w.s.taskId);
      await db.delete(workflowRoles).where(eq(workflowRoles.workflowId, w.s.workflowId));
      expect(await listJoinableRoles(db, w.s.taskId)).toEqual(before);
      expect(before.some((role) => !role.isValidator)).toBe(true);
    }));

  it("keeps validators joinable on a goal that already has one", () =>
    withDb(async (db) => {
      const w = await world(db);
      await updateTaskPolicy(db, w.s.taskId, { kind: "goal" });
      await joinColleague(db, { taskId: w.s.taskId, roleId: w.reviewerRoleId });
      const second = ulid();
      await db.insert(roles).values({
        id: second,
        projectId: w.s.projectId,
        name: "Auditor",
        description: "Audits",
        systemPrompt: "a",
        agent: { type: "claude", model: "opus" },
        isValidator: true,
      });
      expect((await listJoinableRoles(db, w.s.taskId)).map((role) => role.name)).toEqual([
        "Auditor",
        "Docs",
      ]);
    }));

  it("is empty on a Manager task, so neither a worker nor a validator can join", () =>
    withDb(async (db) => {
      const w = await world(db);
      expect((await listJoinableRoles(db, w.s.taskId)).map((role) => role.name)).toEqual([
        "Docs",
        "Reviewer",
      ]);
      const workflowId = await db.transaction(async (tx) => {
        await setProjectManagerRole(tx, w.s.projectId, w.s.coordinatorRoleId);
        return seedManagerWorkflow(tx, w.s.projectId);
      });
      await updateTaskPolicy(db, w.s.taskId, { kind: "manager", workflowId });
      const before = await db.select().from(agents).where(eq(agents.taskId, w.s.taskId));
      expect(await listJoinableRoles(db, w.s.taskId)).toEqual([]);
      for (const roleId of [w.docsRoleId, w.reviewerRoleId]) {
        await expect(joinColleague(db, { taskId: w.s.taskId, roleId })).rejects.toThrow(
          /cannot join/,
        );
      }
      expect(await db.select().from(agents).where(eq(agents.taskId, w.s.taskId))).toEqual(before);
    }));

  it("is empty on a closed task", () =>
    withDb(async (db) => {
      const w = await world(db, "completed");
      expect(await listJoinableRoles(db, w.s.taskId)).toEqual([]);
      await expect(joinColleague(db, { taskId: w.s.taskId, roleId: w.docsRoleId })).rejects.toThrow(
        /cannot join/,
      );
    }));
});

describe("joinColleague", () => {
  shareGroupDatabase();
  it("joins a worker to a coordinator-only workflow and tells the coordinator to delegate", () =>
    withDb(async (db) => {
      const w = await world(db, "running", false);
      await seedVerifiedGitCoordinator(db, w.s);
      await db.delete(workflowRoles).where(eq(workflowRoles.workflowId, w.s.workflowId));
      expect(await isSoloTask(db, w.s.taskId)).toBe(true);
      const first = await joinColleague(db, { taskId: w.s.taskId, roleId: w.docsRoleId });
      const again = await joinColleague(db, { taskId: w.s.taskId, roleId: w.docsRoleId });
      expect(first.joined).toBe(true);
      expect(await isSoloTask(db, w.s.taskId)).toBe(false);
      expect(again).toMatchObject({ joined: false, agent: { id: first.agent.id } });
      expect(first.agent).toMatchObject({ wireName: "docs", state: "unknown" });

      const task = await loadTask(db, w.s.taskId);
      await notifyColleagueJoined(db, {
        task,
        agent: first.agent,
        role: first.role,
        userWire: "@user_a",
      });
      const inputs = await coordinatorInputs(db, w);
      expect(inputs.map((row) => row.notificationId)).toEqual([
        `colleague-joined:${String(first.agent.id)}`,
      ]);
      expect(inputs[0]?.payload).toContain("@user_a added @docs (Docs: Writes docs)");
      expect(inputs[0]?.payload).toContain("Start delegating work that fits its role");
    }));

  it("sends nothing for a validator on a regular task", () =>
    withDb(async (db) => {
      const w = await world(db);
      const joined = await joinColleague(db, { taskId: w.s.taskId, roleId: w.reviewerRoleId });
      await notifyColleagueJoined(db, {
        task: await loadTask(db, w.s.taskId),
        agent: joined.agent,
        role: joined.role,
        userWire: "@user_a",
      });
      expect(await coordinatorInputs(db, w)).toHaveLength(0);
    }));

  it("tells the goalie about a validator joining a goal", () =>
    withDb(async (db) => {
      const w = await world(db);
      await updateTaskPolicy(db, w.s.taskId, { kind: "goal" });
      const joined = await joinColleague(db, { taskId: w.s.taskId, roleId: w.reviewerRoleId });
      await notifyColleagueJoined(db, {
        task: await loadTask(db, w.s.taskId),
        agent: joined.agent,
        role: joined.role,
        userWire: "@user_a",
      });
      const inputs = await coordinatorInputs(db, w);
      expect(inputs[0]?.payload).toContain("request_validation");
    }));

  it("sends no notice in review, so the review stays", () =>
    withDb(async (db) => {
      const w = await world(db, "review");
      const joined = await joinColleague(db, { taskId: w.s.taskId, roleId: w.docsRoleId });
      await notifyColleagueJoined(db, {
        task: await loadTask(db, w.s.taskId),
        agent: joined.agent,
        role: joined.role,
        userWire: "@user_a",
      });
      expect(await coordinatorInputs(db, w)).toHaveLength(0);
      expect((await resolveTaskState(db, w.s.taskId))?.phase).toBe("assess");
    }));
});

describe("user assignments", () => {
  shareGroupDatabase();
  it("opens one assignment from the coordinator per command", () =>
    withDb(async (db) => {
      const w = await world(db);
      const task = await loadTask(db, w.s.taskId);
      const [coordinator] = await db.select().from(agents).where(eq(agents.id, w.s.coordinator.id));
      const joined = await joinColleague(db, { taskId: w.s.taskId, roleId: w.docsRoleId });
      if (!coordinator) throw new Error("coordinator missing");
      const args = {
        task,
        coordinator,
        agent: joined.agent,
        content: "[@Docs](agent://docs) update the README",
        commandId: "cmd-1",
        userId: w.s.userId,
      };
      const first = await assignFromUser(db, args);
      const replay = await assignFromUser(db, args);
      expect(replay.seq).toBe(first.seq);
      const rows = await db
        .select()
        .from(todos)
        .where(and(eq(todos.taskId, w.s.taskId), eq(todos.targetAgentId, joined.agent.id)));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ kind: "assignment", createdByAgentId: coordinator.id });
    }));

  it("refuses the coordinator, a closed task, and a worker at its compaction cap", () =>
    withDb(async (db) => {
      const w = await world(db);
      const task = await loadTask(db, w.s.taskId);
      const [coordinator] = await db.select().from(agents).where(eq(agents.id, w.s.coordinator.id));
      const [dev] = await db
        .select()
        .from(agents)
        .where(and(eq(agents.taskId, w.s.taskId), eq(agents.wireName, "worker")));
      if (!coordinator || !dev) throw new Error("agents missing");
      await expect(
        assertUserAssignable(db, {
          task,
          phase: "execute",
          agent: coordinator,
          isValidator: false,
        }),
      ).rejects.toThrow(/coordinator/);
      await expect(
        assertUserAssignable(db, { task, phase: "closed", agent: dev, isValidator: false }),
      ).rejects.toThrow(/closed/);
      await expect(
        assertUserAssignable(db, { task, phase: "assess", agent: dev, isValidator: false }),
      ).resolves.toBeUndefined();
      await db.insert(events).values({
        id: ulid(),
        taskId: w.s.taskId,
        agentId: dev.id,
        eventType: "ContextLength",
        source: "runtime",
        payload: {
          type: "ContextLength",
          agentId: String(dev.id),
          tokensUsed: 10,
          tokensMax: 100,
          compactions: 99,
        } as never,
      });
      await expect(
        assertUserAssignable(db, { task, phase: "execute", agent: dev, isValidator: false }),
      ).rejects.toThrow();
    }));
});

describe("requestUserValidation", () => {
  async function validator(db: TestDb, w: World) {
    const joined = await joinColleague(db, { taskId: w.s.taskId, roleId: w.reviewerRoleId });
    return joined.agent;
  }

  it("warns when there is nothing to validate", () =>
    withDb(async (db) => {
      const w = await world(db, "planning");
      const agent = await validator(db, w);
      const plan = await requestUserValidation(db, {
        task: await loadTask(db, w.s.taskId),
        validator: agent,
        text: "check it",
        commandId: "cmd-1",
        eventId: "ev-1",
      });
      expect(plan).toMatchObject({ kind: "warning" });
      expect(plan.kind === "warning" && plan.message).toMatch(/no submitted plan/);
      const executing = await world(db);
      const executingValidator = await validator(db, executing);
      const result = await requestUserValidation(db, {
        task: await loadTask(db, executing.s.taskId),
        validator: executingValidator,
        text: "check it",
        commandId: "cmd-2",
        eventId: "ev-2",
      });
      expect(result.kind === "warning" && result.message).toMatch(/no submitted Result/);
    }));

  it("warns on a goal without starting a validation", () =>
    withDb(async (db) => {
      const w = await world(db);
      await updateTaskPolicy(db, w.s.taskId, { kind: "goal" });
      const agent = await validator(db, w);
      const outcome = await requestUserValidation(db, {
        task: await loadTask(db, w.s.taskId),
        validator: agent,
        text: "look closely",
        commandId: "cmd-1",
        eventId: "ev-1",
      });
      expect(outcome.kind).toBe("warning");
      expect(await db.select().from(validations)).toHaveLength(0);
    }));

  it("starts a code review with the user's text appended, once per command", () =>
    withDb(async (db) => {
      const w = await world(db);
      const agent = await validator(db, w);
      await seedSubmittedResultV2(db, w.s.taskId);
      const input = {
        validator: agent,
        text: "[@Reviewer](agent://reviewer) focus on error paths",
        commandId: "cmd-1",
        eventId: "ev-1",
      };
      const first = await requestUserValidation(db, {
        ...input,
        task: await loadTask(db, w.s.taskId),
      });
      expect(first).toMatchObject({ kind: "started", validation: "result" });
      const replay = await requestUserValidation(db, {
        ...input,
        task: await loadTask(db, w.s.taskId),
      });
      expect(replay).toMatchObject({ kind: "started", validation: "result" });
      expect(await db.select().from(validations)).toHaveLength(1);
      const [assignment] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, agent.id));
      expect(assignment?.payload).toContain(
        "Additional instructions from the user:\n[@Reviewer](agent://reviewer) focus on error paths",
      );
    }));

  it("runs the mentioned validator when it is not the task's default", () =>
    withDb(async (db) => {
      const w = await world(db);
      const auditorRoleId = await addAuditor(db, w);
      await validator(db, w);
      const auditor = (await joinColleague(db, { taskId: w.s.taskId, roleId: auditorRoleId }))
        .agent;
      expect((await validatorTopologyFor(db, w.s.taskId)).defaultRole?.id).toBe(w.reviewerRoleId);
      await seedSubmittedResultV2(db, w.s.taskId);

      const outcome = await requestUserValidation(db, {
        task: await loadTask(db, w.s.taskId),
        validator: auditor,
        text: "check the auth paths",
        commandId: "cmd-auditor",
        eventId: "ev-auditor",
      });
      expect(outcome).toMatchObject({ kind: "started", validation: "result" });
      const rows = await db.select().from(validations);
      expect(rows.map((row) => row.validatorAgentId)).toEqual([auditor.id]);
    }));

  async function twoValidators(db: TestDb, phase: "plan" | "result") {
    const w = await world(db, phase === "plan" ? "planning" : "running");
    const auditorRoleId = await addAuditor(db, w);
    const reviewer = await validator(db, w);
    const auditor = (await joinColleague(db, { taskId: w.s.taskId, roleId: auditorRoleId })).agent;
    if (phase === "plan") await seedPendingPlan(db, w.s.taskId);
    else await seedSubmittedResultV2(db, w.s.taskId);
    const started = await requestUserValidation(db, {
      task: await loadTask(db, w.s.taskId),
      validator: reviewer,
      text: "review it",
      commandId: "cmd-reviewer",
      eventId: "ev-reviewer",
    });
    expect(started).toMatchObject({ kind: "started", validation: phase });
    return { w, reviewer, auditor };
  }

  it.each(["plan", "result"] as const)(
    "adds a second validator to the running %s round, which settles after both passes",
    (phase) =>
      withDb(async (db) => {
        const { w, reviewer, auditor } = await twoValidators(db, phase);
        vi.mocked(publishInsertedTaskEvent).mockClear();
        const outcome = await requestUserValidation(db, {
          task: await loadTask(db, w.s.taskId),
          validator: auditor,
          text: "check the auth paths",
          commandId: "cmd-auditor",
          eventId: "ev-auditor",
          userId: w.s.userId,
        });
        expect(outcome).toMatchObject({ kind: "started", validation: phase });

        const passes = await db.select().from(validations).orderBy(validations.createdAt);
        expect(passes.map((row) => row.validatorAgentId).sort()).toEqual(
          [reviewer.id, auditor.id].sort(),
        );
        expect(new Set(passes.map((row) => row.roundId)).size).toBe(1);
        const joined = passes.find((row) => row.validatorAgentId === auditor.id);
        expect(joined).toMatchObject({
          status: "running",
          requesterKind: "user",
          requesterUserId: w.s.userId,
        });
        const [assignment] = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, auditor.id));
        expect(assignment?.payload).toContain("check the auth paths");

        // The assignment row, then the start row, both published.
        const published = vi
          .mocked(publishInsertedTaskEvent)
          .mock.calls.map(([, row]) => row)
          .filter((row) => row.agentId === auditor.id);
        expect(published.map((row) => row.eventType)).toEqual(["SystemInput", "ValidationStarted"]);
        const [assignmentRow, startedRow] = published;
        if (!assignmentRow || !startedRow) throw new Error("joined events were not published");
        expect(assignmentRow.id < startedRow.id).toBe(true);
        expect(assignmentRow.payload).toMatchObject({ kind: "validation_assignment" });

        // Settlement waits for every pass in the round.
        for (const [index, pass] of passes.entries()) {
          const agent = pass.validatorAgentId === reviewer.id ? reviewer : auditor;
          if (pass.assignmentTodoId === null) throw new Error("pass todo missing");
          await completeValidationPass(db, {
            validationId: pass.id,
            todoId: pass.assignmentTodoId,
            summary: "Looks fine.",
            senderAgentId: agent.id,
            senderWire: agent.wireName,
            commandId: `complete-${pass.id}`,
          });
          const [round] = await db.select().from(validationRounds);
          expect(round?.status).toBe(index === passes.length - 1 ? "settled" : "running");
        }
      }),
  );

  it.each(["plan", "result"] as const)(
    "binds a member's mention of an errored second validator to a fresh instance in the %s round",
    (phase) =>
      withDb(async (db) => {
        const { w, auditor } = await twoValidators(db, phase);
        await db
          .update(agents)
          .set({ state: "errored", errorType: "auth_failure", lastErrorKind: "auth_failure" })
          .where(eq(agents.id, auditor.id));
        const outcome = await requestUserValidation(db, {
          task: await loadTask(db, w.s.taskId),
          validator: auditor,
          text: "check the auth paths",
          commandId: "cmd-errored-auditor",
          eventId: "ev-errored-auditor",
          userId: w.s.userId,
        });
        expect(outcome).toMatchObject({ kind: "started", validation: phase });
        expect(
          await db
            .select()
            .from(events)
            .where(and(eq(events.agentId, auditor.id), eq(events.eventType, "UserRespawnAgent"))),
        ).toHaveLength(0);
        expect(
          await db.select().from(validations).where(eq(validations.validatorAgentId, auditor.id)),
        ).toHaveLength(0);
        const [joined] = await db
          .select({ pass: validations, agent: agents })
          .from(validations)
          .innerJoin(agents, eq(agents.id, validations.validatorAgentId))
          .where(eq(agents.roleId, auditor.roleId));
        expect(joined?.pass).toMatchObject({ status: "running", requesterUserId: w.s.userId });
        expect(joined?.agent.wireName).toBe(`${auditor.wireName}_2`);
        expect(outcome.kind === "started" && outcome.validatorWire).toBe(joined?.agent.wireName);
      }),
  );

  it("skips a pristine validator whose snapshot no longer matches its role and mints a fresh one", () =>
    withDb(async (db) => {
      const { w, auditor } = await twoValidators(db, "result");
      await db
        .update(agents)
        .set({
          executionRepo: {
            kind: "git",
            projectId: w.s.projectId,
            repoUrl: "https://github.com/target/read-only",
            defaultBranch: "main",
            gitProvider: "github",
            readOnly: true,
          },
        })
        .where(eq(agents.id, auditor.id));
      const outcome = await requestUserValidation(db, {
        task: await loadTask(db, w.s.taskId),
        validator: auditor,
        text: "check",
        commandId: "cmd-read-only",
        eventId: "ev-read-only",
      });
      expect(outcome).toMatchObject({
        kind: "started",
        validation: "result",
        validatorWire: `${auditor.wireName}_2`,
      });
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, auditor.id)),
      ).toHaveLength(0);
      const [round] = await db.select().from(validationRounds);
      expect(round?.status).toBe("running");
      expect(await db.select().from(validations)).toHaveLength(2);
    }));

  it("refuses a join rendered against a Plan revision that is no longer current", () =>
    withDb(async (db) => {
      const { w, auditor } = await twoValidators(db, "plan");
      const [coordinator] = await db.select().from(agents).where(eq(agents.id, w.s.coordinator.id));
      const [auditorRow] = await db.select().from(agents).where(eq(agents.id, auditor.id));
      if (!coordinator || !auditorRow) throw new Error("agents missing");
      await expect(
        requestValidation(db, {
          taskId: w.s.taskId,
          kind: "plan",
          automatic: false,
          commandId: "stale-plan-mention",
          ingress: "browser",
          validatorAgentId: auditor.id,
          joinActiveRound: true,
          renderedRequest: {
            target: { kind: "plan", planId: "superseded-plan-id" },
            validatorRoleId: auditorRow.roleId,
            coordinator: {
              id: coordinator.id,
              executionGeneration: coordinator.executionGeneration,
            },
          },
        }),
      ).rejects.toThrow("rendered Plan is stale");
      expect(
        await db.select().from(validations).where(eq(validations.validatorAgentId, auditor.id)),
      ).toHaveLength(0);
    }));

  it("leaves a round opened during a refused Result mention running", () =>
    withDb(async (db) => {
      const w = await world(db);
      const reviewer = await validator(db, w);
      const auditorRoleId = await addAuditor(db, w);
      const auditor = (await joinColleague(db, { taskId: w.s.taskId, roleId: auditorRoleId }))
        .agent;
      await seedSubmittedResultV2(db, w.s.taskId);
      await db
        .update(agents)
        .set({
          executionRepo: {
            kind: "git",
            projectId: w.s.projectId,
            repoUrl: "https://github.com/target/read-only",
            defaultBranch: "main",
            gitProvider: "github",
            readOnly: true,
          },
        })
        .where(eq(agents.id, auditor.id));
      // The mismatched auditor is skipped, and its role's model is not on the runtime.
      await db
        .update(roles)
        .set({ agent: { type: "claude", model: "missing-model" } })
        .where(eq(roles.id, auditorRoleId));
      // The reviewer's round opens after the refused request read that no round ran.
      const resolve = selection.resolveValidatorRole;
      const spy = vi
        .spyOn(selection, "resolveValidatorRole")
        .mockImplementationOnce(async (...args) => {
          const started = await requestUserValidation(db, {
            task: await loadTask(db, w.s.taskId),
            validator: reviewer,
            text: "review",
            commandId: "cmd-concurrent-reviewer",
            eventId: "ev-concurrent-reviewer",
          });
          expect(started).toMatchObject({ kind: "started", validation: "result" });
          return resolve(...args);
        });
      try {
        const refused = await requestUserValidation(db, {
          task: await loadTask(db, w.s.taskId),
          validator: auditor,
          text: "review",
          commandId: "cmd-concurrent-refused",
          eventId: "ev-concurrent-refused",
        });
        expect(refused.kind === "warning" && refused.message).toMatch(
          /model "missing-model" is not available.*no validation was started$/,
        );
      } finally {
        spy.mockRestore();
      }
      const [attempt] = await db.select().from(resultAttempts);
      expect(attempt?.validationStanding).toBe("running");
      expect(
        await db.select().from(events).where(eq(events.eventType, "ValidationUnavailable")),
      ).toHaveLength(0);
      expect((await db.select().from(validationRounds)).map((round) => round.status)).toEqual([
        "running",
      ]);
    }));

  it("finishes a join's delivery when the routing step retries after a crash", () =>
    withDb(async (db) => {
      const { w, auditor } = await twoValidators(db, "result");
      const [round] = await db.select().from(validationRounds);
      const [attempt] = await db.select().from(resultAttempts);
      const [auditorRow] = await db.select().from(agents).where(eq(agents.id, auditor.id));
      const [coordinatorRow] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, w.s.coordinator.id));
      if (round?.resultId == null || !attempt || !auditorRow || !coordinatorRow)
        throw new Error("round missing");
      const commandId = `mention:cmd-crash:${String(auditor.id)}`;
      vi.mocked(publishInsertedTaskEvent).mockClear();
      await expect(
        joinRunningRound(
          db,
          {
            target: {
              kind: "result",
              taskId: w.s.taskId,
              resultId: round.resultId,
              attemptId: attempt.id,
            },
            prepared: await preparedValidatorFor(db, auditorRow),
            coordinator: {
              id: w.s.coordinator.id,
              executionGeneration: coordinatorRow.executionGeneration,
            },
            commandId,
            assignmentBody: () => Promise.resolve("review it"),
          },
          {
            afterCommit: () => {
              throw new Error("crash after commit");
            },
          },
        ),
      ).rejects.toThrow("crash after commit");
      expect(
        vi
          .mocked(publishInsertedTaskEvent)
          .mock.calls.filter(([, row]) => row.agentId === auditor.id),
      ).toHaveLength(0);

      const retried = await requestUserValidation(db, {
        task: await loadTask(db, w.s.taskId),
        validator: auditor,
        text: "review it",
        commandId: "cmd-crash",
        eventId: "ev-crash",
      });
      // The replay admits recovery before its background dispatch settles.
      await flushBackgroundWork();
      expect(retried).toMatchObject({ kind: "started", validation: "result" });
      expect(
        await db.select().from(validations).where(eq(validations.validatorAgentId, auditor.id)),
      ).toHaveLength(1);
      const published = vi
        .mocked(publishInsertedTaskEvent)
        .mock.calls.map(([, row]) => row)
        .filter((row) => row.agentId === auditor.id);
      expect(published.map((row) => row.eventType)).toEqual(["SystemInput", "ValidationStarted"]);
      expect(published[0]?.payload).toMatchObject({ kind: "validation_assignment" });
      // The replay dispatched the spawn the crashed admission armed, so the
      // queued assignment has an owner that delivers it once the agent is up.
      const [row] = await db
        .select({ dispatchClaimedAt: pendingAgentInputs.dispatchClaimedAt })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, auditor.id));
      expect(row).toBeDefined();
      expect(
        await db
          .select({ state: taskEffects.state })
          .from(taskEffects)
          .where(
            and(
              eq(
                taskEffects.target,
                `${String(auditor.id)}:${String(auditorRow.executionGeneration)}`,
              ),
              eq(taskEffects.effectKind, "agent_spawn_request"),
            ),
          ),
      ).toEqual([{ state: "succeeded" }]);
      expect(
        await db
          .select({ state: taskEffects.state })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.target, String(auditor.id)),
              eq(taskEffects.effectKind, "runtime_spawn"),
            ),
          ),
      ).toHaveLength(1);
    }));

  it("binds a mention of a validator already running a pass to a fresh instance", () =>
    withDb(async (db) => {
      const { w, reviewer } = await twoValidators(db, "result");
      const outcome = await requestUserValidation(db, {
        task: await loadTask(db, w.s.taskId),
        validator: reviewer,
        text: "also check retries",
        commandId: "cmd-busy",
        eventId: "ev-busy",
      });
      expect(outcome).toMatchObject({ kind: "started", validation: "result" });
      const passes = await db
        .select({ agentId: validations.validatorAgentId })
        .from(validations)
        .where(eq(validations.taskId, w.s.taskId))
        .orderBy(validations.number);
      expect(passes).toHaveLength(2);
      expect(passes[0]?.agentId).toBe(reviewer.id);
      const [fresh] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, passes[1]?.agentId ?? -1));
      expect(fresh?.roleId).toBe(reviewer.roleId);
      expect(fresh?.id).not.toBe(reviewer.id);
      expect(outcome.kind === "started" && outcome.validatorWire).toBe(fresh?.wireName);
    }));
});

describe("validator mention admission", () => {
  shareGroupDatabase();
  it("checks the task refusal matrix without writing", () =>
    withDb(async (db) => {
      const w = await world(db);
      const task = await loadTask(db, w.s.taskId);
      const { validatorMentionRefusal } = await import("@/server/engine/task-colleagues");
      expect(await validatorMentionRefusal(db, { task: { ...task, kind: "goal" } })).toMatch(
        /goal/,
      );
      expect(await validatorMentionRefusal(db, { task: { ...task, id: "missing" } })).toMatch(
        /state is unavailable/,
      );
      expect(await validatorMentionRefusal(db, { task })).toMatch(/no submitted Result/);
      await seedSubmittedResultV2(db, task.id);
      const before = await db.select().from(events);
      expect(await validatorMentionRefusal(db, { task })).toBeNull();
      expect(await db.select().from(events)).toEqual(before);
    }));
});
