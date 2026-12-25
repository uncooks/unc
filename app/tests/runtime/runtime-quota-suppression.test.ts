import { hasRuntimeDueWork, isRuntimeQuiet } from "@/server/runtime/idle";
import { schedulerRetryResumeCandidatesSql, runRuntimeRetryPass } from "@/server/scheduler/tick";
import { scaffoldTask } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { flushBackgroundWork } from "@/server/engine/background";
import { drainPendingInputsForRuntime } from "@/server/engine/delivery";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
import {
  identifiedRuntimeSignal,
  TEST_STREAM_EPOCH,
  testSignalContext,
  testSignalId,
} from "../helpers/runtime-signal";
/** Quota markers keep retry ownership across Idle. Project policy controls recovery. */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  events,
  members,
  pendingAgentInputs,
  projects,
  runtimes,
  tasks,
  taskCardChanges,
  todos,
  taskStates,
} from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createTestRuntime, seedWorkflowWithTwoAgents } from "../helpers/runtime-fixtures";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import type { RuntimeSignal } from "@/server/runtime/protocol";
import type { RuntimeSignalContext } from "@/server/runtime/connection";
import type { TestDb } from "../helpers/db";

vi.mock("@/server/runtime/commands", async () => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
    sendInputCommand: vi.fn<typeof actual.sendInputCommand>(actual.sendInputCommand),
  };
});

vi.mock("@/server/runtime/connection", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
    "@/server/runtime/connection",
  );
  return {
    ...actual,
    isRuntimeConnected: vi.fn(() => true),
    authorityForRuntime: vi.fn(
      (runtimeId: string) => testSignalContext({ runtimeId }).sessionAuthority,
    ),
    runtimeHasCapability: vi.fn(() => true),
  };
});

import { sendInputCommand } from "@/server/runtime/commands";

function fakeCtx(runtimeId: string): RuntimeSignalContext {
  return testSignalContext({
    runtimeId,
    acceptHandshake: () => {
      throw new Error("should not be called");
    },
  });
}

async function createCapacityRuntime(db: TestDb, ownerId: string): Promise<{ runtimeId: string }> {
  const runtime = await createTestRuntime(db, { accountId: ownerId });
  await db
    .update(runtimes)
    .set({
      activeConnectionId: "00000000-0000-4000-8000-000000000002",
      activeConnectionSeq: 0,
    })
    .where(eq(runtimes.id, runtime.runtimeId));
  await setRuntimeStateStream(db, runtime.runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
  await connectTestRuntime(db, runtime.runtimeId);
  return runtime;
}

function idleSignal(agentId: number): RuntimeSignal {
  return identifiedRuntimeSignal({
    type: "AgentStateChanged",
    agentId: String(agentId),
    state: { newState: "idle" },
  });
}

function quotaExceededSignal(agentId: number, quotaResetTime: string): RuntimeSignal {
  return identifiedRuntimeSignal({
    type: "AgentStateChanged",
    agentId: String(agentId),
    state: { newState: "errored", errorType: "quota_exceeded", quotaResetTime },
  });
}

async function insertIncompleteTodo(
  db: TestDb,
  taskId: string,
  targetAgentId: number,
): Promise<void> {
  await db.insert(todos).values({
    id: ulid(),
    taskId,
    seq: 1,
    content: "do the thing",
    createdByAgentId: targetAgentId,
    kind: "todo",
    targetType: "agent",
    targetAgentId,
  });
}

/** projectId + the account's single admin userId, for reading policy on a seedWorkflowWithTwoAgents() task. */
async function projectAndUserFor(
  db: TestDb,
  taskId: string,
  accountId: string,
): Promise<{ projectId: string; userId: string }> {
  const taskRow = (
    await db.select({ projectId: tasks.projectId }).from(tasks).where(eq(tasks.id, taskId))
  )[0];
  if (!taskRow) throw new Error("expected task");
  const memberRow = (
    await db
      .select({ userId: members.userId })
      .from(members)
      .where(eq(members.organizationId, accountId))
  )[0];
  if (!memberRow) throw new Error("expected member");
  return { projectId: taskRow.projectId, userId: memberRow.userId };
}

function quotaResetAnHourOut(): Date {
  return new Date(Math.ceil((Date.now() + 60 * 60_000) / 60_000) * 60_000);
}

beforeEach(() => {
  resetRuntimeConnectionsForTests();
  vi.clearAllMocks();
});

describe("retry-owned idle suppression", () => {
  it("suppresses idle overwrite and nudge while a due retry owns the worker", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const runtimeOwnerAccountId = crypto.randomUUID();
      const { runtimeId } = await createCapacityRuntime(db, runtimeOwnerAccountId);
      const { accountId, workerAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      await projectAndUserFor(db, taskId, accountId);

      await insertIncompleteTodo(db, taskId, workerAgentId);
      // A due retry retains ownership until its exact retry pass runs.
      await db
        .update(agents)
        .set({ state: "errored", retryNotBefore: new Date(Date.now() - 60_000) })
        .where(eq(agents.id, workerAgentId));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(idleSignal(workerAgentId), fakeCtx(runtimeId));
      await flushBackgroundWork();
      await drainPendingInputsForRuntime(db, runtimeId);

      const row = (await db.select().from(agents).where(eq(agents.id, workerAgentId)))[0];
      expect(row?.state).toBe("errored");
      expect(row?.retryNotBefore).not.toBeNull();
      expect(sendInputCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps retry ownership of idle after the reset deadline", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const runtimeOwnerAccountId = crypto.randomUUID();
      const { runtimeId } = await createCapacityRuntime(db, runtimeOwnerAccountId);
      const { accountId, workerAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      await projectAndUserFor(db, taskId, accountId);

      await insertIncompleteTodo(db, taskId, workerAgentId);
      await db
        .update(agents)
        .set({ state: "errored", retryNotBefore: new Date(Date.now() - 60_000) })
        .where(eq(agents.id, workerAgentId));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(idleSignal(workerAgentId), fakeCtx(runtimeId));
      await flushBackgroundWork();
      await drainPendingInputsForRuntime(db, runtimeId);

      const row = (await db.select().from(agents).where(eq(agents.id, workerAgentId)))[0];
      expect(row?.state).toBe("errored");
      expect(row?.retryNotBefore).not.toBeNull();
      const [input] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, workerAgentId));
      expect(input).toBeUndefined();
      expect(sendInputCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps retry ownership of a task-local agent after reset", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const runtimeOwnerAccountId = crypto.randomUUID();
      const { runtimeId } = await createCapacityRuntime(db, runtimeOwnerAccountId);
      const { workerAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      // The task has no goal owner.
      await insertIncompleteTodo(db, taskId, workerAgentId);
      await db
        .update(agents)
        .set({ state: "errored", retryNotBefore: new Date(Date.now() - 60_000) })
        .where(eq(agents.id, workerAgentId));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(idleSignal(workerAgentId), fakeCtx(runtimeId));
      await flushBackgroundWork();
      await drainPendingInputsForRuntime(db, runtimeId);

      const row = (await db.select().from(agents).where(eq(agents.id, workerAgentId)))[0];
      expect(row?.state).toBe("errored");
      expect(row?.retryNotBefore).not.toBeNull();
      const [input] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, workerAgentId));
      expect(input).toBeUndefined();
      expect(sendInputCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("suppresses the idle-overwrite + nudge for an errored agent with NO reset time (quota_exceeded reported without quotaResetTime)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const runtimeOwnerAccountId = crypto.randomUUID();
      const { runtimeId } = await createCapacityRuntime(db, runtimeOwnerAccountId);
      const { workerAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      // No goal ownership and no reset marker:
      // the runtime reported quota_exceeded without a reset time, so
      // retryNotBefore is null. A subsequent idle signal must still be
      // suppressed — otherwise the agent is overwritten to idle and nudged.
      await insertIncompleteTodo(db, taskId, workerAgentId);
      await db
        .update(agents)
        .set({ state: "errored", retryNotBefore: null })
        .where(eq(agents.id, workerAgentId));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(idleSignal(workerAgentId), fakeCtx(runtimeId));
      await flushBackgroundWork();
      await drainPendingInputsForRuntime(db, runtimeId);

      const row = (await db.select().from(agents).where(eq(agents.id, workerAgentId)))[0];
      expect(row?.state).toBe("errored");
      expect(sendInputCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps a signed-out agent errored when the runtime then reports idle", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createCapacityRuntime(db, crypto.randomUUID());
      const { workerAgentId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "AgentStateChanged",
          agentId: String(workerAgentId),
          state: { newState: "errored", errorType: "auth_failure" },
        }),
        fakeCtx(runtimeId),
      );
      await handleRuntimeSignal(idleSignal(workerAgentId), {
        ...fakeCtx(runtimeId),
        signalId: testSignalId(2),
      });
      await flushBackgroundWork();

      const [row] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(row).toMatchObject({ state: "errored", lastErrorKind: "auth_failure" });
      const stored = await db
        .select()
        .from(events)
        .where(and(eq(events.agentId, workerAgentId), eq(events.eventType, "AgentStateChanged")));
      expect(
        stored.map((event) =>
          event.payload.type === "AgentStateChanged" ? event.payload.state.newState : null,
        ),
      ).toEqual(["errored"]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("suppresses idle while the reset time is in the future", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const runtimeOwnerAccountId = crypto.randomUUID();
      const { runtimeId } = await createCapacityRuntime(db, runtimeOwnerAccountId);
      const { accountId, workerAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      await projectAndUserFor(db, taskId, accountId);

      await insertIncompleteTodo(db, taskId, workerAgentId);
      await db
        .update(agents)
        .set({ state: "errored", retryNotBefore: new Date(Date.now() + 60_000) })
        .where(eq(agents.id, workerAgentId));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(idleSignal(workerAgentId), fakeCtx(runtimeId));
      await flushBackgroundWork();
      await drainPendingInputsForRuntime(db, runtimeId);

      const row = (await db.select().from(agents).where(eq(agents.id, workerAgentId)))[0];
      expect(row?.state).toBe("errored");
      expect(sendInputCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("5a opt-out via autoResumeOnQuota project flag", () => {
  it("keeps the provider error visible when the project disables autoResumeOnQuota", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const runtimeOwnerAccountId = crypto.randomUUID();
      const { runtimeId } = await createCapacityRuntime(db, runtimeOwnerAccountId);
      const { accountId, coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      const { projectId } = await projectAndUserFor(db, taskId, accountId);
      await db.update(projects).set({ autoResumeOnQuota: false }).where(eq(projects.id, projectId));

      await db.update(agents).set({ state: "working" }).where(eq(agents.id, coordinatorAgentId));

      const resetAt = quotaResetAnHourOut();
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(
        quotaExceededSignal(coordinatorAgentId, resetAt.toISOString()),
        fakeCtx(runtimeId),
      );
      await flushBackgroundWork();
      await drainPendingInputsForRuntime(db, runtimeId);

      // The provider error remains visible without affecting other tasks.
      const agentRow = (await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)))[0];
      expect(agentRow?.state).toBe("errored");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("retains the retry deadline when autoResumeOnQuota stays enabled", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const runtimeOwnerAccountId = crypto.randomUUID();
      const { runtimeId } = await createCapacityRuntime(db, runtimeOwnerAccountId);
      const { accountId, coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      await projectAndUserFor(db, taskId, accountId);

      await db.update(agents).set({ state: "working" }).where(eq(agents.id, coordinatorAgentId));

      const resetAt = quotaResetAnHourOut();
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(
        quotaExceededSignal(coordinatorAgentId, resetAt.toISOString()),
        fakeCtx(runtimeId),
      );
      await flushBackgroundWork();
      await drainPendingInputsForRuntime(db, runtimeId);

      const agentRow = (await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)))[0];
      expect(agentRow?.state).toBe("errored");
      expect(agentRow?.retryNotBefore).toEqual(resetAt);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("project quota policy health and publication", () => {
  it("keeps owner facts and read SQL in agreement across quota policy and marker states", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { resolveTaskState } = await import("@/server/task-state/resolve");
      const { readTaskPresentationFacts } = await import("@/server/task-state/owners");
      const { claimTaskCloseTransition } = await import("@/server/engine/close-transition");
      const { runtimeId } = await createCapacityRuntime(db, crypto.randomUUID());
      const s = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      for (const enabled of [true, false]) {
        await db
          .update(projects)
          .set({ autoResumeOnQuota: enabled })
          .where(eq(projects.id, s.projectId));
        for (const state of ["errored", "unknown"] as const) {
          for (const reason of ["quota_exceeded", null, "network"] as const) {
            for (const when of ["future", "due", "absent"] as const) {
              const marker =
                when === "absent"
                  ? null
                  : new Date(Date.now() + (when === "future" ? 3_600_000 : -60_000));
              await db
                .update(agents)
                .set({ state, pid: null, retryNotBefore: marker, retryReason: reason })
                .where(eq(agents.id, s.workerAgentId));
              const view = await resolveTaskState(db, s.taskId);
              if (!view) throw new Error("missing state");
              const expected =
                marker === null ? state === "errored" : reason !== "network" && !enabled;
              const facts = await db.transaction(async (tx) => {
                const [task] = await tx.select().from(tasks).where(eq(tasks.id, s.taskId));
                if (!task) throw new Error("missing task");
                return readTaskPresentationFacts(tx, task, view, {
                  deliverableReviewOwner: view.deliverableReviewOwner,
                });
              });
              expect(
                facts.agents.some((agent) => agent.erroredWithoutRetry),
                JSON.stringify({ enabled, state, reason, when, facts: facts.agents }),
              ).toBe(expected);
              expect(view.health, JSON.stringify({ enabled, state, reason, when })).toBe(
                expected ? "degraded" : "healthy",
              );
              expect(
                view.attention.includes("recovery"),
                JSON.stringify({ enabled, state, reason, when, view }),
              ).toBe(expected);
              expect(
                view.mode.includes("quota_paused"),
                JSON.stringify({ enabled, state, reason, when, mode: view.mode }),
              ).toBe(when === "future" && reason !== "network");
            }
          }
        }
      }
      const live = await resolveTaskState(db, s.taskId);
      if (!live) throw new Error("missing state");
      await claimTaskCloseTransition(db, s.taskId, {
        status: "cancelled",
        cause: "user",
        commandId: "quota-policy-close",
        ingress: "browser",
        expectedRevision: live.revision,
      });
      await db
        .update(agents)
        .set({
          state: "unknown",
          retryNotBefore: new Date(Date.now() + 3_600_000),
          retryReason: "quota_exceeded",
        })
        .where(eq(agents.id, s.workerAgentId));
      const closed = await resolveTaskState(db, s.taskId);
      expect(closed?.health).toBe("healthy");
      expect(closed?.attention).not.toContain("recovery");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("project.update invalidates a mounted card and agent tooltip, and re-enable requests dispatch without an agent signal", async () => {
    const { db, pglite } = await createTestDatabase();
    let unsubscribe: (() => void) | undefined;
    try {
      const { WebSocket } = await import("ws");
      const { registerUiTaskSubscriber } = await import("@/server/ui/hub");
      const { productionTaskEntityMutationBoundary } = await import("@/server/engine/user-signals");
      const { resolveAgents } = await import("@/server/engine/task-views");
      const { resolveTaskState } = await import("@/server/task-state/resolve");
      const { agentErrorTooltip } = await import("@/components/app-sidebar-right");
      const { projectRouter } = await import("@/server/trpc/routers/project");
      const { schedulerWakeups } = await import("@/server/db/schema");
      const { runtimeId } = await createCapacityRuntime(db, crypto.randomUUID());
      const s = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      const marker = new Date(Date.now() + 3_600_000);
      await db
        .update(agents)
        .set({
          state: "errored",
          retryNotBefore: marker,
          retryReason: "quota_exceeded",
          lastErrorKind: "quota_exceeded",
          errorType: "quota_exceeded",
        })
        .where(eq(agents.id, s.workerAgentId));
      await db.delete(schedulerWakeups);
      const boundary = productionTaskEntityMutationBoundary(db);
      const before = await boundary.settleFill(
        db.transaction((tx) => boundary.fillInTransaction(tx, s.taskId)),
        s.taskId,
      );
      const { taskEntityChangeFrameSchema } = await import("@/lib/task-entity-frame");
      const frames: ReturnType<typeof taskEntityChangeFrameSchema.parse>[] = [];
      const ws = {
        readyState: WebSocket.OPEN,
        send: (text: string) => frames.push(taskEntityChangeFrameSchema.parse(JSON.parse(text))),
        close: vi.fn(),
        // eslint-disable-next-line @typescript-eslint/no-restricted-types
      } as unknown as InstanceType<typeof WebSocket>;
      unsubscribe = registerUiTaskSubscriber(s.taskId, ws, "verbose", { ...s });
      const caller = projectRouter.createCaller({
        db,
        session: {
          session: {
            id: "quota-test",
            userId: s.userId,
            expiresAt: new Date(Date.now() + 86_400_000),
            token: "test",
            createdAt: new Date(),
            updatedAt: new Date(),
            activeOrganizationId: s.accountId,
          },
          user: {
            id: s.userId,
            name: "test",
            email: "quota@test.local",
            emailVerified: true,
            image: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        },
      });
      await caller.update({ id: s.projectId, autoResumeOnQuota: false });
      expect(boundary.get(s.taskId)?.entity.version).not.toBe(before?.entity.version);
      expect(boundary.get(s.taskId)?.entity.degraded).toBe(true);
      expect(
        frames.some(
          (frame) => frame.entity?.degraded === true && frame.lazySlices.includes("agents"),
        ),
      ).toBe(true);
      const disabled = (await resolveAgents(db, s.taskId)).find(
        (agent) => agent.id === s.workerAgentId,
      );
      expect(disabled?.autoResumeOnQuota).toBe(false);
      if (!disabled) throw new Error("missing quota agent");
      expect(agentErrorTooltip(disabled)?.label).toContain(
        "Automatic quota resume is disabled. Press Start to try again.",
      );
      expect(await db.select().from(schedulerWakeups)).toHaveLength(0);
      await caller.update({ id: s.projectId, autoResumeOnQuota: true });
      expect(boundary.get(s.taskId)?.entity.degraded).toBe(false);
      expect((await resolveTaskState(db, s.taskId))?.attention).not.toContain("recovery");
      expect(
        (await resolveAgents(db, s.taskId)).find((agent) => agent.id === s.workerAgentId)
          ?.autoResumeOnQuota,
      ).toBe(true);
      expect(await db.select().from(schedulerWakeups)).not.toHaveLength(0);
      expect(
        (await db.select().from(agents).where(eq(agents.id, s.workerAgentId)))[0]?.retryNotBefore,
      ).toEqual(marker);
    } finally {
      unsubscribe?.();
      await destroyTestDatabase(pglite);
    }
  });
});

it("publishes large projects in leased pages and retains the cursor through retry and task deletion", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const { createTaskWithLifecycle } = await import("@/server/task-state/create");
    const { projectQuotaPolicyWork } = await import("@/server/db/schema");
    const {
      mutateProjectQuotaPolicy,
      publishProjectQuotaPolicyPage,
      quotaPolicyWorkColumns,
      QUOTA_POLICY_PUBLICATION_BATCH,
    } = await import("@/server/engine/project-quota-policy");
    const { claimDueRows, completeDueRow } = await import("@/server/scheduler/due-work");
    const { runtimeId } = await createCapacityRuntime(db, crypto.randomUUID());
    const s = await seedWorkflowWithTwoAgents(db, {
      workerRuntimeId: runtimeId,
      coordinatorRuntimeId: runtimeId,
    });
    for (let index = 0; index <= QUOTA_POLICY_PUBLICATION_BATCH; index++) {
      const id = index === QUOTA_POLICY_PUBLICATION_BATCH ? `z-goal-${ulid()}` : ulid();
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          id,
          kind: index % 2 === 0 ? "goal" : "regular",
          projectId: s.projectId,
          workflowId: s.workflowId,
          number: index + 2,
          slug: `quota-page-${index}`,
          title: "quota page",
          content: "",
          createdBy: s.userId,
          deliveryCode: "required",
          resultRequirement: "required",
        }),
        commandId: `quota-page:${id}`,
        ingress: "browser",
        receipt: { scope: "task", scopeId: id },
      });
    }
    const before = await db
      .select({ id: tasks.id, version: tasks.cardChangeSeq })
      .from(tasks)
      .orderBy(tasks.id);
    const initialChanges = await db.select().from(taskCardChanges);
    await mutateProjectQuotaPolicy(db, s.projectId, false, async (tx) => {
      await tx
        .update(projects)
        .set({ autoResumeOnQuota: false })
        .where(eq(projects.id, s.projectId));
    });
    const after = await db
      .select({ id: tasks.id, version: tasks.cardChangeSeq })
      .from(tasks)
      .orderBy(tasks.id);
    expect(
      after.filter((row, index) => row.version !== before[index]?.version).map((row) => row.id),
    ).toEqual(before.slice(0, QUOTA_POLICY_PUBLICATION_BATCH).map((row) => row.id));
    const [work] = await db.select().from(projectQuotaPolicyWork);
    expect(work?.afterTaskId).toBe(before[QUOTA_POLICY_PUBLICATION_BATCH - 1]?.id);
    if (!work?.afterTaskId) throw new Error("missing durable cursor");
    const [failedClaim] = await claimDueRows(db, { ...quotaPolicyWorkColumns, limit: 1 });
    if (!failedClaim?.claimToken) throw new Error("missing page claim");
    await completeDueRow(db, {
      ...quotaPolicyWorkColumns,
      id: s.projectId,
      token: failedClaim.claimToken,
      outcome: { retryable: "transient publication failure" },
    });
    const [retry] = await db.select().from(projectQuotaPolicyWork);
    expect(retry?.afterTaskId).toBe(work.afterTaskId);
    expect(retry?.retryAttempts).toBe(1);
    // A task id is a cursor value, so deleting that task must preserve the work row.
    await db.delete(tasks).where(eq(tasks.id, work.afterTaskId));
    const [claim] = await claimDueRows(db, {
      ...quotaPolicyWorkColumns,
      limit: 1,
      now: new Date(Date.now() + 3_600_000),
    });
    if (!claim) throw new Error("missing retry claim");
    await publishProjectQuotaPolicyPage(db, claim);
    const [done] = await db.select().from(projectQuotaPolicyWork);
    expect(done).toMatchObject({
      availableAt: null,
      afterTaskId: null,
      claimToken: null,
      retryAttempts: 0,
    });
    const tail = await db
      .select({ id: tasks.id, version: tasks.cardChangeSeq })
      .from(tasks)
      .orderBy(tasks.id);
    for (const original of before.slice(QUOTA_POLICY_PUBLICATION_BATCH)) {
      expect(tail.find((row) => row.id === original.id)?.version).not.toBe(original.version);
    }
    const finalChanges = await db.select().from(taskCardChanges);
    for (const row of tail) {
      expect(finalChanges.filter((change) => change.taskId === row.id).length).toBe(
        initialChanges.filter((change) => change.taskId === row.id).length + 1,
      );
    }
    // Replaying a settled lease cannot allocate another card version.
    await publishProjectQuotaPolicyPage(db, claim);
    expect(
      await db.select({ id: tasks.id, version: tasks.cardChangeSeq }).from(tasks).orderBy(tasks.id),
    ).toEqual(tail);
    await mutateProjectQuotaPolicy(db, s.projectId, true, async (tx) => {
      await tx
        .update(projects)
        .set({ autoResumeOnQuota: true })
        .where(eq(projects.id, s.projectId));
    });
    const [obsolete] = await claimDueRows(db, { ...quotaPolicyWorkColumns, limit: 1 });
    if (!obsolete) throw new Error("missing second publication claim");
    await mutateProjectQuotaPolicy(db, s.projectId, false, async (tx) => {
      await tx
        .update(projects)
        .set({ autoResumeOnQuota: false })
        .where(eq(projects.id, s.projectId));
    });
    const [replacement] = await db.select().from(projectQuotaPolicyWork);
    await publishProjectQuotaPolicyPage(db, obsolete);
    expect((await db.select().from(projectQuotaPolicyWork))[0]).toEqual(replacement);
    const [fresh] = await claimDueRows(db, { ...quotaPolicyWorkColumns, limit: 1 });
    if (!fresh) throw new Error("missing replacement claim");
    await publishProjectQuotaPolicyPage(db, fresh);
    expect((await db.select().from(projectQuotaPolicyWork))[0]?.availableAt).toBeNull();
  } finally {
    await destroyTestDatabase(pglite);
  }
});

describe("queue-free runtime demand", () => {
  it("ignores unstarted backlog without start demand and counts due agent retries", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "created",
        coordinatorState: "unknown",
      });
      const runtime = await createTestRuntime(db, {
        accountId: fixture.accountId,
      });
      const runtimeId = runtime.runtimeId;
      const now = new Date();

      await db
        .update(tasks)
        .set({ runtimeId, autoStartRequestedAt: null })
        .where(eq(tasks.id, fixture.taskId));
      await db
        .update(agents)
        .set({
          runtimeId,
          state: "unknown",
          pid: null,
          processUnconfirmedAt: null,
          intentionalStopAt: null,
          stopReason: null,
        })
        .where(eq(agents.id, fixture.coordinator.id));
      expect(await hasRuntimeDueWork(db, runtimeId, now)).toBe(false);
      expect(await isRuntimeQuiet(db, runtimeId, now)).toBe(true);
      await db
        .update(taskStates)
        .set({ phase: "execute" })
        .where(eq(taskStates.taskId, fixture.taskId));
      await db
        .update(agents)
        .set({
          state: "errored",
          retryReason: "overloaded",
          retryNotBefore: new Date(now.getTime() - 1),
        })
        .where(eq(agents.id, fixture.coordinator.id));
      expect(await hasRuntimeDueWork(db, runtimeId, now)).toBe(true);
      const rows = await db.execute(schedulerRetryResumeCandidatesSql(null, now, runtimeId));
      expect(rows.rows.map((row) => row.agentId)).toContain(fixture.coordinator.id);
      const resumed: number[] = [];
      await runRuntimeRetryPass({
        db,
        runtimeId,
        now: () => now,
        isRuntimeConnected: () => true,
        resumeRetryParked: (_db, input) => {
          resumed.push(input.agentId);
          return Promise.resolve();
        },
      });
      expect(resumed).toEqual([fixture.coordinator.id]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
