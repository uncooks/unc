import { fixtureCodePin } from "./fixtures";
import type { AppDb } from "@/server/db/client";
import { eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import {
  agents,
  projects,
  projectSerials,
  taskAgentResumeOwners,
  taskStates,
  tasks,
  workflows,
} from "@/server/db/schema";
import {
  appendAndProjectAgentLifecycle,
  appendAndProjectTaskLifecycle,
} from "@/server/lifecycle/projector";
import { settlePauseStopProofInTransaction } from "@/server/engine/task-pause";
import { createManagerTask } from "@/server/engine/manager-task-creation";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { type TaskLifecycleEventPayload } from "@/lib/lifecycle-events";
import { type TestDb } from "./db";
import { scaffoldTask, signUpAndCreateOrganization, updateTaskPolicy } from "./fixtures";
import { createTestRuntime } from "./runtime-fixtures";
import { installLegacyTaskStatusPreset } from "./task-state-preset";
import { must } from "./assert";

export type PauseIdentity = "regular" | "detached" | "goal" | "collab" | "manager";
export type PausePhase = "plan" | "execute" | "deliverable" | "dormant";
export const pauseMatrix = [
  ["regular", "plan"],
  ["regular", "execute"],
  ["regular", "deliverable"],
  ["regular", "dormant"],
  ["detached", "plan"],
  ["detached", "execute"],
  ["detached", "deliverable"],
  ["detached", "dormant"],
  ["goal", "plan"],
  ["goal", "execute"],
  ["goal", "deliverable"],
  ["collab", "plan"],
  ["collab", "execute"],
  ["collab", "deliverable"],
  ["collab", "dormant"],
  ["manager", "execute"],
  ["manager", "deliverable"],
  ["manager", "dormant"],
] as const satisfies readonly (readonly [PauseIdentity, PausePhase])[];

export async function readPauseTaskState(db: TestDb, taskId: string) {
  return must(
    (await db.select().from(taskStates).where(eq(taskStates.taskId, taskId)))[0],
    "Missing task lifecycle",
  );
}
export async function readPauseAgent(db: TestDb, agentId: number) {
  return must(
    (await db.select().from(agents).where(eq(agents.id, agentId)))[0],
    "Missing agent lifecycle",
  );
}
export async function appendPauseFixtureTaskFact(
  db: TestDb,
  taskId: string,
  payload: TaskLifecycleEventPayload,
) {
  const state = await readPauseTaskState(db, taskId);
  const fact = await db.transaction((tx) =>
    appendAndProjectTaskLifecycle(tx, {
      taskId,
      previousLifecycleEventId: state.lastLifecycleEventId,
      dedupeKey: ulid(),
      source: "system",
      payload,
    }),
  );
  if (!fact.applied) throw new Error("Fixture task fact not applied");
}

async function setPhase(db: TestDb, taskId: string, phase: PausePhase) {
  await installLegacyTaskStatusPreset(db, taskId, phase === "plan" ? "planning" : "running");
  const { cycle } = await readPauseTaskState(db, taskId);
  if (phase === "deliverable")
    await appendPauseFixtureTaskFact(db, taskId, {
      type: "TaskAssessmentStarted",
      cycle,
      resultId: null,
    });
  if (phase === "dormant")
    await appendPauseFixtureTaskFact(db, taskId, {
      type: "TaskBecameDormant",
      cycle,
      phase: "execute",
    });
}

export async function seedPauseFixture(
  db: TestDb,
  identity: PauseIdentity,
  phase: PausePhase,
  process: "live" | "none" = "live",
) {
  const { getAuth } = await import("@/server/auth/auth");
  const { createTRPCContext } = await import("@/server/trpc/context");
  const { appRouter } = await import("@/server/trpc/router");
  const { headers, userId, organizationId } = await signUpAndCreateOrganization({
    auth: await getAuth(),
    email: "pause-matrix@example.com",
    password: "password12345",
    handle: "pause-matrix",
    organizationHandle: "pause-matrix-org",
  });
  const ctx = await createTRPCContext(headers);
  ctx.db = db;
  const caller = appRouter.createCaller(ctx);
  const base = await scaffoldTask(db, {
    accountId: organizationId,
    userId,
    taskStatus: "created",
    coordinatorState: "unknown",
    withWorker: false,
    ...(identity === "manager" ? { repository: false } : {}),
  });
  const runtime = await createTestRuntime(db, { accountId: base.accountId });
  let taskId = base.taskId;
  let workflowId = base.workflowId;
  let agentId = base.coordinator.id;
  if (identity === "manager") {
    workflowId = ulid();
    // Manager admission in a scratch project does not need a provider.
    await db
      .update(projects)
      .set({ managerRoleId: base.coordinatorRoleId })
      .where(eq(projects.id, base.projectId));
    await db.insert(workflows).values({
      id: workflowId,
      projectId: base.projectId,
      name: "Manager",
      isManagerWorkflow: true,
      coordinatorRoleId: base.coordinatorRoleId,
    });
    const { task } = await createManagerTask(db, {
      projectId: base.projectId,
      userId: base.userId,
      creationCommandId: ulid(),
      requestHash: "a".repeat(64),
      brief: "Manager conversation",
    });
    taskId = task.id;
    agentId = await addPauseFixtureAgent(db, taskId, base.coordinatorRoleId);
  } else if (identity === "goal" || identity === "collab") {
    await db
      .update(workflows)
      .set({ isGoalWorkflow: identity === "goal", isCollabWorkflow: identity === "collab" })
      .where(eq(workflows.id, base.workflowId));
    await updateTaskPolicy(db, taskId, {
      kind: identity,
      requirePlanApproval: phase === "plan",
      ...(identity === "collab"
        ? ({ deliveryCode: "not_required", resultRequirement: "optional" } as const)
        : {}),
    });
  }
  await setPhase(db, taskId, phase);
  await db.update(tasks).set({ runtimeId: runtime.runtimeId }).where(eq(tasks.id, taskId));
  if (identity === "detached") {
    await caller.task.setWorkflowId({ projectId: base.projectId, taskId, workflowId: null });
    const task = must(
      (await db.select().from(tasks).where(eq(tasks.id, taskId)))[0],
      "Task missing",
    );
    if (task.kind !== "regular" || task.workflowId !== null)
      throw new Error("Fixture task not detached");
  }
  if (process === "live") await requestPauseFixtureAgent(db, agentId, runtime.runtimeId, true);
  return { ...base, ...runtime, taskId, workflowId, agentId, db, caller };
}
export type PauseFixture = Awaited<ReturnType<typeof seedPauseFixture>>;
export async function addPauseFixtureAgent(db: TestDb, taskId: string, roleId: string) {
  const row = must(
    (
      await db
        .insert(agents)
        .values({
          taskId,
          roleId,
          wireName: "coordinator",
          instanceIndex: 1,
          state: "unknown",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/w1",
          branchName: "b1",
        })
        .returning()
    )[0],
    "Fixture agent missing",
  );
  await db.transaction((tx) =>
    appendAndProjectAgentLifecycle(tx, {
      taskId,
      agentId: row.id,
      previousLifecycleEventId: null,
      dedupeKey: ulid(),
      source: "system",
      payload: {
        type: "AgentLifecycleCreated",
        agentId: row.id,
        executionGeneration: row.executionGeneration,
      },
    }),
  );
  return row.id;
}
export async function seedPauseChild(
  f: PauseFixture,
  number: number,
  parentKind: "goal" | "collab" | "unrelated",
  phase: "setup" | "execute" | "closed",
  live = false,
) {
  const id = ulid();
  const workflowId = ulid();
  await f.db.insert(workflows).values({
    id: workflowId,
    projectId: f.projectId,
    name: "Child " + String(number),
    coordinatorRoleId: f.coordinatorRoleId,
  });
  await createTaskWithLifecycle(f.db, {
    task: withTaskExecutionPolicy({
      ...(parentKind === "goal" ? await fixtureCodePin(f.db, f.projectId) : {}),
      id,
      number,
      projectId: f.projectId,
      workflowId,
      slug: "child-" + String(number),
      title: "Child",
      content: "Child",
      createdBy: f.userId,
      kind: "regular",
      runtimeId: f.runtimeId,
      ...(parentKind === "goal"
        ? { goalTaskId: f.taskId, parentTaskId: f.taskId }
        : parentKind === "collab"
          ? { parentTaskId: f.taskId }
          : {}),
      requirePlanApproval: false,
      deliveryCode: "required",
      resultRequirement: "required",
    }),
    commandId: ulid(),
    ingress: "scheduler",
    receipt: { scope: "task", scopeId: id },
  });
  await f.db
    .insert(projectSerials)
    .values({ projectId: f.projectId, kind: "task", value: number })
    .onConflictDoUpdate({
      target: [projectSerials.projectId, projectSerials.kind],
      set: { value: sql`GREATEST(${projectSerials.value}, ${number})` },
    });
  if (phase !== "setup")
    await installLegacyTaskStatusPreset(f.db, id, phase === "closed" ? "completed" : "running");
  let agentId: number | undefined;
  if (live) {
    agentId = await addPauseFixtureAgent(f.db, id, f.coordinatorRoleId);
    await requestPauseFixtureAgent(f.db, agentId, f.runtimeId, true);
  }
  return { id, agentId };
}

export async function requestPauseFixtureAgent(
  db: TestDb,
  id: number,
  runtimeId: string,
  started: boolean,
) {
  const [agent] = await db.select().from(agents).where(eq(agents.id, id));
  if (!agent) throw new Error("fixture agent missing");
  const incarnation = crypto.randomUUID();
  const requested = await db.transaction((tx) =>
    appendAndProjectAgentLifecycle(tx, {
      taskId: agent.taskId,
      agentId: id,
      previousLifecycleEventId: agent.lastLifecycleEventId,
      dedupeKey: `fixture-request:${id}:${incarnation}`,
      source: "system",
      payload: {
        type: "AgentLifecycleSpawnRequested",
        agentId: id,
        runtimeId,
        executionGeneration: agent.executionGeneration + 1,
        spawnIncarnationId: incarnation,
      },
    }),
  );
  if (started) {
    await db.transaction(async (tx) => {
      const spawned = await appendAndProjectAgentLifecycle(tx, {
        taskId: agent.taskId,
        agentId: id,
        previousLifecycleEventId: requested.event.id,
        dedupeKey: `fixture-spawn:${id}:${incarnation}`,
        source: "runtime",
        payload: {
          type: "AgentLifecycleSpawned",
          agentId: id,
          runtimeId,
          executionGeneration: agent.executionGeneration + 1,
          spawnIncarnationId: incarnation,
          pid: 100 + id,
          turnEpoch: 0,
        },
      });
      await appendAndProjectAgentLifecycle(tx, {
        taskId: agent.taskId,
        agentId: id,
        previousLifecycleEventId: spawned.event.id,
        dedupeKey: `fixture-state:${id}:${incarnation}`,
        source: "runtime",
        payload: {
          type: "AgentLifecycleStateChanged",
          agentId: id,
          runtimeId,
          executionGeneration: agent.executionGeneration + 1,
          spawnIncarnationId: incarnation,
          turnEpoch: 0,
          state: "idle",
        },
      });
    });
  }
  return { incarnation, requested };
}
export async function provePauseFixtureStop(db: AppDb, id: number) {
  const [agent] = await db.select().from(agents).where(eq(agents.id, id));
  const [owner] = await db
    .select()
    .from(taskAgentResumeOwners)
    .where(eq(taskAgentResumeOwners.agentId, id));
  if (!agent || !owner || !agent.runtimeId || !agent.turnIncarnationId)
    throw new Error("stop owner missing");
  const { runtimeId, turnIncarnationId } = agent;
  await db.transaction(async (tx) => {
    await tx.select().from(agents).where(eq(agents.id, id)).for("update");
    const fact = await appendAndProjectAgentLifecycle(tx, {
      taskId: agent.taskId,
      agentId: id,
      previousLifecycleEventId: agent.lastLifecycleEventId,
      dedupeKey: `fixture-exit:${owner.id}`,
      source: "runtime",
      subjectAlreadyLocked: true,
      payload: {
        type: "AgentLifecycleExited",
        agentId: id,
        runtimeId: runtimeId,
        executionGeneration: agent.executionGeneration,
        spawnIncarnationId: agent.turnIncarnationId,
        exitCode: 0,
        signal: null,
        reason: "stopped",
      },
    });
    await settlePauseStopProofInTransaction(
      tx,
      {
        resumeOwnerId: owner.id,
        agentId: id,
        runtimeId: runtimeId,
        executionGeneration: agent.executionGeneration,
        spawnIncarnationId: turnIncarnationId,
      },
      { kind: "exited", id: fact.event.id },
    );
  });
  return owner.id;
}
