import { drizzle } from "drizzle-orm/node-postgres";
import { resolveTaskState } from "@/server/task-state/resolve";
import { InvalidTaskStateProjectionError } from "@/lib/task-state/dashboard";
import { count, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, beforeAll, expect, it } from "vitest";

import {
  agents,
  appRelations,
  projectTaskCardCounters,
  taskCardChanges,
  taskStates,
  tasks,
  workflows,
} from "@/server/db/schema";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { flushBackgroundWork } from "@/server/engine/background";
import { executeCanonicalFirstStart } from "@/server/task-state/seams/first-start";
import {
  commitSetupTaskEdit,
  type SetupTaskMutationHooks,
} from "@/server/task-state/setup-owner-mutation";
import { scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import {
  barrier,
  createPostgresTestEnv,
  instrumentPostgresPool,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";

interface RaceFixture {
  task: typeof tasks.$inferSelect;
  coordinator: typeof agents.$inferSelect;
  projectId: string;
  coordinatorRoleId: string;
  runtimeId: string;
}

describePostgres("setup task owner mutation authority", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "setup_owner_mutations", schema: { kind: "app" } });
    seeder = await env.session("setup-owner-seeder");
  }, 180_000);

  afterAll(async () => {
    await flushBackgroundWork();
    await env.destroy();
  });

  async function seedRaceFixture(label: string): Promise<RaceFixture> {
    const scaffold = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskStatus: "created",
      coordinatorState: "unknown",
      taskSlug: `${label}-${crypto.randomUUID().slice(0, 8)}`,
    });
    const runtime = await createTestRuntime(seeder.db, {
      accountId: scaffold.accountId,
    });
    // Keep queue ownership in the first-start fixture.

    const [task] = await seeder.db.select().from(tasks).where(eq(tasks.id, scaffold.taskId));
    const [coordinator] = await seeder.db
      .select()
      .from(agents)
      .where(eq(agents.id, scaffold.coordinator.id));
    if (!task || !coordinator) throw new Error("setup race fixture is incomplete");
    return {
      task,
      coordinator,
      projectId: scaffold.projectId,
      coordinatorRoleId: scaffold.coordinatorRoleId,
      runtimeId: runtime.runtimeId,
    };
  }

  it("resolves root and locked action state identically and distinguishes missing projections", async () => {
    const fixture = await seedRaceFixture("joined-resolve");
    const pool = env.pool(1);
    const trace = instrumentPostgresPool(pool);
    const reader = drizzle({ client: pool, relations: appRelations });
    trace.start();
    const root = await resolveTaskState(reader, fixture.task.id);
    trace.stop();
    expect(trace.queries).toHaveLength(1);
    expect(trace.checkouts).toHaveLength(1);
    expect(root).not.toBeNull();
    expect(await seeder.db.transaction((tx) => resolveTaskState(tx, fixture.task.id))).toEqual(
      root,
    );
    expect(
      await seeder.db.transaction((tx) =>
        resolveTaskState(tx, fixture.task.id, { lockRows: false }),
      ),
    ).toEqual(root);
    expect(await resolveTaskState(seeder.db, `missing-${ulid()}`)).toBeNull();
    await seeder.db.delete(taskStates).where(eq(taskStates.taskId, fixture.task.id));
    await expect(resolveTaskState(seeder.db, fixture.task.id)).rejects.toThrow(
      InvalidTaskStateProjectionError,
    );
  });

  function startTask(
    session: PostgresSession,
    fixture: RaceFixture,
    hooks: NonNullable<Parameters<typeof executeCanonicalFirstStart>[1]["hooks"]> = {},
  ) {
    return executeCanonicalFirstStart(session.db, {
      task: fixture.task,
      coordinatorRoleId: fixture.coordinatorRoleId,
      runtimeId: fixture.runtimeId,
      spawnConfig: { type: "claude", model: "opus" },
      autoResumeOnQuota: false,
      action: { commandId: `setup-race-start-${crypto.randomUUID()}` },
      ingress: "browser",
      existingAgent: fixture.coordinator,
      hooks,
    });
  }

  async function runEditFirstRace(
    kind: "edit",
    mcpRole: "manager" | "coordinator" = "manager",
  ): Promise<void> {
    const fixture = await seedRaceFixture(`${kind}-first`);
    const editor = await env.session(`${kind}-first-editor`);
    const starter = await env.session(`${kind}-first-starter`);
    const inside = barrier();
    const release = barrier();
    const hooks: SetupTaskMutationHooks = {
      afterEligibility: async () => {
        inside.release();
        await release.wait;
      },
    };
    const mutation = commitSetupTaskEdit(
      editor.db,
      {
        projectId: fixture.projectId,
        taskId: fixture.task.id,
        title: `${mcpRole} title committed before start`,
        content: `${mcpRole} content committed before start`,
        brief: `${mcpRole} brief committed before start`,
        requireSetup: true,
        projectSupportsDeliverable: () => true,
      },
      hooks,
    );
    await inside.wait;
    const start = startTask(starter, fixture);
    expect(await env.waitUntilBlocked(starter)).toContain(editor.pid);
    release.release();
    await expect(mutation).resolves.toBeTruthy();
    await expect(start).resolves.toMatchObject({ spawned: true });

    const [row] = await seeder.db.select().from(tasks).where(eq(tasks.id, fixture.task.id));
    const [state] = await seeder.db
      .select({ phase: taskStates.phase })
      .from(taskStates)
      .where(eq(taskStates.taskId, fixture.task.id));
    expect(state?.phase).toBe("plan");
    {
      expect(row).toMatchObject({
        title: `${mcpRole} title committed before start`,
        content: `${mcpRole} content committed before start`,
        brief: `${mcpRole} brief committed before start`,
      });
    }
    await flushBackgroundWork();
    await Promise.all([editor.end(), starter.end()]);
  }

  async function runStartFirstRace(
    kind: "edit",
    mcpRole: "manager" | "coordinator" = "coordinator",
  ): Promise<void> {
    const fixture = await seedRaceFixture(`start-first-${kind}`);
    const starter = await env.session(`start-first-${kind}-starter`);
    const editor = await env.session(`start-first-${kind}-editor`);
    const inside = barrier();
    const release = barrier();
    const start = startTask(starter, fixture, {
      afterStateLock: async () => {
        inside.release();
        await release.wait;
      },
    });
    await inside.wait;
    const mutation = commitSetupTaskEdit(editor.db, {
      projectId: fixture.projectId,
      taskId: fixture.task.id,
      title: `${mcpRole} must not write after start`,
      content: `${mcpRole} must not write after start`,
      brief: `${mcpRole} must not write after start`,
      requireSetup: true,
      projectSupportsDeliverable: () => true,
    });
    const rejectedMutation = expect(mutation).rejects.toMatchObject({
      name: "SetupTaskMutationRejectedError",
      reason: "not_setup",
    });
    expect(await env.waitUntilBlocked(editor)).toContain(starter.pid);
    release.release();
    await expect(start).resolves.toMatchObject({ spawned: true });
    await rejectedMutation;

    const [row] = await seeder.db.select().from(tasks).where(eq(tasks.id, fixture.task.id));
    {
      expect(row?.content).toBe(fixture.task.content);
    }
    await flushBackgroundWork();
    await Promise.all([starter.end(), editor.end()]);
  }

  it("serializes manager MCP edit first, then start", async () => {
    await runEditFirstRace("edit", "manager");
  }, 60_000);

  it("serializes start first and rejects the stale manager MCP edit", async () => {
    await runStartFirstRace("edit", "manager");
  }, 60_000);

  it("serializes coordinator MCP edit first, then start", async () => {
    await runEditFirstRace("edit", "coordinator");
  }, 60_000);

  it("serializes start first and rejects the stale coordinator MCP edit", async () => {
    await runStartFirstRace("edit", "coordinator");
  }, 60_000);

  it("refuses a collab start whose prompt predates a plan-approval opt-in, then starts in plan", async () => {
    const fixture = await seedRaceFixture("collab-start-mode");
    const [direct] = await updateTaskPolicy(seeder.db, fixture.task.id, {
      kind: "collab",
      deliveryCode: "not_required",
      resultRequirement: "optional",
      requirePlanApproval: false,
    });
    expect(direct?.executionPolicy.startMode).toBe("direct");
    const editor = await env.session("collab-start-mode-editor");
    const starter = await env.session("collab-start-mode-starter");
    const stale = { ...fixture, task: direct ?? fixture.task };
    // The member opts in after the prompt was rendered for a direct start.
    const start = startTask(starter, stale, {
      afterPromptPreparation: async () => {
        await updateTaskPolicy(editor.db, fixture.task.id, { requirePlanApproval: true });
      },
    });
    await expect(start).rejects.toThrow("Task start mode changed before first start");
    const [held] = await seeder.db
      .select({ phase: taskStates.phase })
      .from(taskStates)
      .where(eq(taskStates.taskId, fixture.task.id));
    expect(held?.phase).toBe("setup");

    const [optedIn] = await seeder.db.select().from(tasks).where(eq(tasks.id, fixture.task.id));
    expect(optedIn?.executionPolicy.startMode).toBe("plan");
    await expect(
      startTask(starter, { ...fixture, task: optedIn ?? fixture.task }),
    ).resolves.toMatchObject({ spawned: true });
    const [state] = await seeder.db
      .select({ phase: taskStates.phase })
      .from(taskStates)
      .where(eq(taskStates.taskId, fixture.task.id));
    expect(state?.phase).toBe("plan");
    const [coordinator] = await seeder.db
      .select({ promptSnapshot: agents.promptSnapshot })
      .from(agents)
      .where(eq(agents.id, fixture.coordinator.id));
    expect(coordinator?.promptSnapshot).toContain("## Plan approval");
    expect(coordinator?.promptSnapshot).not.toContain("has no plan step");
    await flushBackgroundWork();
    await Promise.all([editor.end(), starter.end()]);
  }, 60_000);

  it("rejects missing state without mutating the task or card cursor", async () => {
    const fixture = await seedRaceFixture("zero-write-missing");
    await seeder.db.delete(taskStates).where(eq(taskStates.taskId, fixture.task.id));
    const [beforeTask] = await seeder.db.select().from(tasks).where(eq(tasks.id, fixture.task.id));
    const [beforeChanges] = await seeder.db
      .select({ value: count() })
      .from(taskCardChanges)
      .where(eq(taskCardChanges.taskId, fixture.task.id));
    const [beforeCounter] = await seeder.db
      .select({ seq: projectTaskCardCounters.seq })
      .from(projectTaskCardCounters)
      .where(eq(projectTaskCardCounters.projectId, fixture.projectId));

    const attempt = commitSetupTaskEdit(seeder.db, {
      projectId: fixture.projectId,
      taskId: fixture.task.id,
      title: "must-not-write",
      content: "must-not-write",
      brief: "must-not-write",
      requireSetup: true,
      projectSupportsDeliverable: () => true,
    });
    await expect(attempt).rejects.toThrow(InvalidTaskStateProjectionError);

    const [afterTask] = await seeder.db.select().from(tasks).where(eq(tasks.id, fixture.task.id));
    const [afterChanges] = await seeder.db
      .select({ value: count() })
      .from(taskCardChanges)
      .where(eq(taskCardChanges.taskId, fixture.task.id));
    const [afterCounter] = await seeder.db
      .select({ seq: projectTaskCardCounters.seq })
      .from(projectTaskCardCounters)
      .where(eq(projectTaskCardCounters.projectId, fixture.projectId));
    expect(afterTask).toEqual(beforeTask);
    expect(afterChanges?.value).toBe(beforeChanges?.value);
    expect(afterCounter).toEqual(beforeCounter);
  });

  it("merges concurrent per-child effort edits of two workflows under the task lock", async () => {
    const scaffold = await scaffoldTask(seeder.db, {
      taskSlug: `child-effort-${crypto.randomUUID().slice(0, 8)}`,
    });
    await updateTaskPolicy(seeder.db, scaffold.taskId, { kind: "goal" });
    const otherWorkflowId = ulid();
    await seeder.db.insert(workflows).values({
      id: otherWorkflowId,
      projectId: scaffold.projectId,
      name: "Other",
      coordinatorRoleId: scaffold.coordinatorRoleId,
    });
    const holder = await env.session("child-effort-holder");
    const first = await env.session("child-effort-first");
    const second = await env.session("child-effort-second");
    const callerOn = (session: PostgresSession) =>
      taskOrchestrationRouter.createCaller({
        db: session.db,
        session: { user: { id: scaffold.userId }, session: {} },
      } as never);
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [scaffold.taskId]);
    const edits = [
      callerOn(first).setGoalChildValidationEffort({
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        workflowId: scaffold.workflowId,
        effort: "full",
      }),
      callerOn(second).setGoalChildValidationEffort({
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        workflowId: otherWorkflowId,
        effort: "off",
      }),
    ];
    const settled = Promise.allSettled(edits);
    try {
      await env.waitUntilBlockedBy([first, second], holder);
    } finally {
      await holder.query("COMMIT");
    }
    expect((await settled).map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
    const [row] = await env.readCommitted<{ effort: Record<string, string> }>(
      "SELECT goal_child_validation_effort AS effort FROM tasks WHERE id = $1",
      [scaffold.taskId],
    );
    expect(row?.effort).toEqual({ [scaffold.workflowId]: "full", [otherWorkflowId]: "off" });
  });

  it("rejects a closed task without changing MCP-editable fields", async () => {
    const fixture = await seedRaceFixture("closed-mcp-edit");
    await installLegacyTaskStatusPreset(seeder.db, fixture.task.id, "completed");
    const [before] = await seeder.db.select().from(tasks).where(eq(tasks.id, fixture.task.id));

    await expect(
      commitSetupTaskEdit(seeder.db, {
        projectId: fixture.projectId,
        taskId: fixture.task.id,
        title: "must-not-write",
        content: "must-not-write",
        brief: "must-not-write",
        requireSetup: true,
        projectSupportsDeliverable: () => true,
      }),
    ).rejects.toMatchObject({ name: "SetupTaskMutationRejectedError", reason: "not_setup" });

    const [after] = await seeder.db.select().from(tasks).where(eq(tasks.id, fixture.task.id));
    expect(after).toEqual(before);
  });
});
