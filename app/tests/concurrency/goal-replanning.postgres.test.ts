import { fixtureCodePin } from "../helpers/fixtures";
import * as connection from "@/server/runtime/connection";
import * as commands from "@/server/runtime/commands";
import { checkedSpyOn, acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import * as lifecycle from "@/server/engine/lifecycle";
import { updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
// Local transport stays disabled. Validator config availability is stubbed.
vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });
vi.mock("@/server/engine/lifecycle", { spy: true });

import { mcpRequestValidation } from "@/server/engine/goal-tools";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { beforeEach, afterAll, beforeAll, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  runtimes,
  taskStates,
  tasks,
  validations,
  validationRounds,
} from "@/server/db/schema";
import { requestTaskReplanning } from "@/server/engine/replanning";
import { mcpSubmitPlan, recordPlanApproval, releaseApprovedPlan } from "@/server/engine/plan";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { startRoutedTask } from "@/server/engine/routed-task-start";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { scaffoldTask, buildMcpSession, createValidatorTopology } from "../helpers/fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { seedSubmittedGoalChildResult } from "../helpers/result-fixtures";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresTestEnv,
  type PostgresSession,
} from "../helpers/postgres";

beforeEach(() => {
  vi.mocked(connection.authorityForRuntime).mockReturnValue(null);
  vi.mocked(connection.isRuntimeConnected).mockReturnValue(false);
  vi.mocked(lifecycle.assertForkConfigAvailable).mockResolvedValue(undefined);
  checkedSpyOn(commands, "sendRuntimeCommand").mockImplementation(acceptRuntimeCommand);
});

describePostgres("goal replanning admission", () => {
  let env: PostgresTestEnv;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "goal_replan", schema: { kind: "app" } });
  }, 180_000);
  afterAll(async () => {
    await env.destroy();
  });

  async function fixture(seed: PostgresSession) {
    const s = await scaffoldTask(seed.db, {
      freezeGitExecution: true,
      taskStatus: "planning",
      coordinatorState: "idle",
      requirePlanApproval: true,
      withWorker: false,
    });
    await updateTaskPolicy(seed.db, s.taskId, { kind: "goal" });
    const planId = ulid();
    await installExactCurrentPlanSnapshot(seed.db, {
      taskId: s.taskId,
      planId,
      content: "Goal plan",
      approvalStatus: "approved",
    });
    const { runtimeId } = await createTestRuntime(seed.db, {
      accountId: s.accountId,
    });
    await seed.db.update(runtimes).set({ status: "connected" }).where(eq(runtimes.id, runtimeId));
    await connectTestRuntime(seed.db, runtimeId, { localReady: false });
    await seed.db
      .update(agents)
      .set({ runtimeId, branchName: "goal-branch" })
      .where(eq(agents.id, s.coordinator.id));
    await releaseApprovedPlan(seed.db, { taskId: s.taskId });
    const childId = ulid();
    await createTaskWithLifecycle(seed.db, {
      task: withTaskExecutionPolicy({
        id: childId,
        projectId: s.projectId,
        ...(await fixtureCodePin(seed.db, s.projectId)),
        baseBranch: "goal-branch",
        number: 1001,
        slug: "pending-child",
        title: "Child",
        content: "Child",
        workflowId: s.workflowId,
        createdBy: s.userId,
        goalTaskId: s.taskId,
        parentTaskId: s.taskId,
        relatedTaskId: s.taskId,
        deliveryCode: "required",
        resultRequirement: "required",
      }),
      commandId: ulid(),
      ingress: "scheduler",
      receipt: { scope: "task", scopeId: childId },
    });
    await seed.db
      .update(tasks)
      .set({ runtimeId, autoStartRequestedAt: new Date() })
      .where(eq(tasks.id, childId));
    const request = {
      taskId: s.taskId,
      projectId: s.projectId,
      planId,
      userId: s.userId,
      commandId: ulid(),
      instructions: "Reconsider child scope",
    };
    return { s, planId, childId, runtimeId, request };
  }

  it("refuses a real goalie validation request that waits behind replanning", async () => {
    const seed = await env.session("MCP validation seed");
    const f = await fixture(seed);
    await createValidatorTopology(seed.db, f.s, { count: 1 });
    await seed.db.update(tasks).set({ relatedTaskId: f.s.taskId }).where(eq(tasks.id, f.childId));
    await installLegacyTaskStatusPreset(seed.db, f.childId, "running");
    const result = await seedSubmittedGoalChildResult(seed.db, f.childId);
    const session = buildMcpSession(f.s, "coordinator", {
      taskKind: "goal",
      isGoalie: true,
      scopeTaskId: f.s.taskId,
    });
    const holder = await env.session("MCP validation holder");
    const replanner = await env.session("MCP validation replanner");
    const requester = await env.session("MCP validation requester");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [f.s.taskId]);
    const replan = requestTaskReplanning(replanner.db, f.request);
    expect(await env.waitUntilBlocked(replanner)).toContain(holder.pid);
    const request = mcpRequestValidation(
      requester.db,
      session,
      { ref: result.attempt_ref, assignment: "Review child" },
      { commandId: ulid() },
    );
    const settled = Promise.allSettled([replan, request]);
    expect(await env.waitUntilBlocked(requester)).not.toHaveLength(0);
    await holder.query("COMMIT");
    await settled;
    await expect(request).rejects.toThrow("goal must be executing");
    expect(
      await seed.db.select().from(validationRounds).where(eq(validationRounds.taskId, f.childId)),
    ).toHaveLength(0);
    expect(
      await seed.db.select().from(validations).where(eq(validations.taskId, f.childId)),
    ).toHaveLength(0);
    await expect(
      mcpRequestValidation(
        seed.db,
        session,
        { ref: result.attempt_ref, assignment: "Review child" },
        { commandId: ulid() },
      ),
    ).rejects.toThrow("goal must be executing");
  });

  it("holds a child start behind replanning and resumes only after replacement release", async () => {
    const seed = await env.session("goal child seed");
    const f = await fixture(seed);
    const holder = await env.session("goal holder");
    const replanner = await env.session("goal replan");
    const claimant = await env.session("goal child claimant");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [f.s.taskId]);
    const replan = requestTaskReplanning(replanner.db, f.request);
    expect(await env.waitUntilBlocked(replanner)).toContain(holder.pid);
    const claim = startRoutedTask(claimant.db, f.childId);
    const settled = Promise.allSettled([replan, claim]);
    expect(await env.waitUntilBlocked(claimant)).not.toHaveLength(0);
    await holder.query("COMMIT");
    const result = await settled;
    expect(result[0].status).toBe("fulfilled");
    expect(await claim).toBe("waiting");
    const [child] = await seed.db.select().from(taskStates).where(eq(taskStates.taskId, f.childId));
    expect(child?.phase).toBe("setup");
    const submitted = await mcpSubmitPlan(
      seed.db,
      buildMcpSession(f.s, "coordinator", { requirePlanApproval: true, taskKind: "goal" }),
      "Revised goal plan",
      { commandId: ulid(), currentPlanId: f.planId },
    );
    await recordPlanApproval(seed.db, {
      taskId: f.s.taskId,
      planId: submitted.planId,
      userId: f.s.userId,
    });
    await releaseApprovedPlan(seed.db, { taskId: f.s.taskId });
    expect(await startRoutedTask(seed.db, f.childId)).toBe("started");
  });

  it("does not release an approved child after the parent returns to planning", async () => {
    const seed = await env.session("release child seed");
    const f = await fixture(seed);
    await installLegacyTaskStatusPreset(seed.db, f.childId, "planning");
    await installExactCurrentPlanSnapshot(seed.db, {
      taskId: f.childId,
      planId: ulid(),
      content: "Child plan",
      approvalStatus: "approved",
    });
    await seed.db.update(tasks).set({ runtimeId: f.runtimeId }).where(eq(tasks.id, f.childId));
    await seed.db
      .update(taskStates)
      .set({ planGate: "approved_release_pending" })
      .where(eq(taskStates.taskId, f.childId));
    await requestTaskReplanning(seed.db, f.request);
    await releaseApprovedPlan(seed.db, { taskId: f.childId });
    const [child] = await seed.db.select().from(taskStates).where(eq(taskStates.taskId, f.childId));
    expect(child?.phase).toBe("plan");
    expect(child?.planGate).toBe("approved_release_pending");
  });
});
