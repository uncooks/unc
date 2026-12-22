import { attachFixtureRepository } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { seedAccount, seedProjectGitToken } from "../helpers/secrets";
import { describe, expect, it, beforeEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  members,
  pendingAgentInputs,
  projects,
  roles,
  users,
  workflowRoles,
  workflows,
} from "@/server/db/schema";
import { deliverOrQueueToAgent, dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import type { RuntimeCommandBody } from "@/server/runtime/protocol";
import * as connectionModule from "@/server/runtime/connection";
import * as commandsModule from "@/server/runtime/commands";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { consumeDeliveredInput } from "@/server/engine/pending-input-outbox";
import { acceptRuntimeCommand, checkedSpyOn } from "../helpers/runtime-command-mocks";
import { currentRuntimeConnectionMock } from "../helpers/runtime-connection-mocks";

const DRAIN_INCARNATION_ID = "00000000-0000-4000-8000-000000000121";

vi.mock("@/server/runtime/connection", { spy: true });
const runtimeFixture = currentRuntimeConnectionMock(connectionModule);

beforeEach(() => {
  process.env.VITEST = "true";
  vi.clearAllMocks();
  vi.mocked(connectionModule.isRuntimeConnected).mockReturnValue(true);
  vi.mocked(connectionModule.runtimeHasCapability).mockReturnValue(false);
  vi.mocked(connectionModule.authorityForRuntime).mockImplementation(
    runtimeFixture.authorityForRuntime,
  );
});

describe("pending input triggering event id", () => {
  it("stores triggeringEventId in pending row when agent is busy", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // Set up test data
      const accountId = ulid();
      await seedAccount(db, {
        id: accountId,
        slug: "test-acct",
        createdAt: new Date(),
      });

      const userId = ulid();
      await db.insert(users).values({
        id: userId,
        name: "Test User",
        email: "test@example.com",
      });

      await db.insert(members).values({
        id: ulid(),
        organizationId: accountId,
        userId,
        role: "admin",
        createdAt: new Date(),
      });

      const projectId = ulid();
      await db.insert(projects).values({
        id: projectId,
        slug: "test-proj",
        accountId,
      });
      await attachFixtureRepository(
        db,
        { accountId: accountId, projectId: projectId },
        { repoUrl: "https://github.com/x/y", defaultBranch: "main", forgeRepoId: "123" },
      );
      await seedProjectGitToken(db, { accountId, projectId: projectId, plaintext: "t" });

      const roleId = ulid();
      await db.insert(roles).values({
        id: roleId,
        projectId,
        name: "Coordinator",
        description: "Coordinator",
        systemPrompt: "You are a coordinator",
        agent: { type: "claude", model: "sonnet" },
      });

      const wfId = ulid();
      await db.insert(workflows).values({
        id: wfId,
        projectId,
        name: "Test Workflow",
        coordinatorRoleId: roleId,
      });

      await db.insert(workflowRoles).values({ workflowId: wfId, roleId });

      const taskId = ulid();
      await createTaskWithLifecycle(db, {
        commandId: `baseline-${taskId}`,
        ingress: "browser",
        receipt: { scope: "project", scopeId: projectId },
        task: withTaskExecutionPolicy({
          id: taskId,
          projectId,
          number: 1,
          workflowId: wfId,
          slug: "task-1",
          title: "Test Task",
          content: "Test content",
          deliveryCode: "not_required",
          resultRequirement: "optional",
          createdBy: userId,
        }),
      });
      await installLegacyTaskStatusPreset(db, taskId, "running");

      const [coordinator] = await db
        .insert(agents)
        .values({
          taskId,
          runtimeId: null,
          roleId,
          state: "working", // Agent is busy
          agentConfig: { type: "claude", model: "sonnet" },
          worktreePath: "/w",
          branchName: "b",
          wireName: "coordinator",
          instanceIndex: 1,
        })
        .returning();
      if (!coordinator) throw new Error("Failed to create coordinator agent");

      const userChatEventId = "evt_user_msg_123";

      // Deliver to busy agent — should queue
      const result = await deliverOrQueueToAgent(db, {
        taskId,
        targetAgentId: coordinator.id,
        payload: "User message",
        interruptAfterInput: false,
        kind: "review_notice",
        triggeringEventId: userChatEventId,
      });

      expect(result).toEqual({ outcome: "queued" });

      // Verify pending row was created with triggeringEventId
      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, coordinator.id));

      expect(pending).toHaveLength(1);
      expect(pending[0]?.triggeringEventId).toBe(userChatEventId);
      expect(pending[0]?.payload).toBe("User message");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("forwards triggeringEventId from pending row to sendInputCommand", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // Mock the runtime connection and command sending
      vi.spyOn(connectionModule, "isRuntimeConnected").mockReturnValue(true);
      vi.spyOn(connectionModule, "runtimeHasCapability").mockReturnValue(true);
      const sendRuntimeCommandSpy = checkedSpyOn(
        commandsModule,
        "sendRuntimeCommand",
      ).mockImplementation(acceptRuntimeCommand);

      // Set up test data
      const accountId = ulid();
      await seedAccount(db, {
        id: accountId,
        slug: "test-acct",
        createdAt: new Date(),
      });

      const userId = ulid();
      await db.insert(users).values({
        id: userId,
        name: "Test User",
        email: "test@example.com",
      });

      await db.insert(members).values({
        id: ulid(),
        organizationId: accountId,
        userId,
        role: "admin",
        createdAt: new Date(),
      });

      const projectId = ulid();
      await db.insert(projects).values({
        id: projectId,
        slug: "test-proj",
        accountId,
      });
      await attachFixtureRepository(
        db,
        { accountId: accountId, projectId: projectId },
        { repoUrl: "https://github.com/x/y", defaultBranch: "main", forgeRepoId: "123" },
      );
      await seedProjectGitToken(db, { accountId, projectId: projectId, plaintext: "t" });

      const roleId = ulid();
      await db.insert(roles).values({
        id: roleId,
        projectId,
        name: "Coordinator",
        description: "Coordinator",
        systemPrompt: "You are a coordinator",
        agent: { type: "claude", model: "sonnet" },
      });

      const wfId = ulid();
      await db.insert(workflows).values({
        id: wfId,
        projectId,
        name: "Test Workflow",
        coordinatorRoleId: roleId,
      });

      await db.insert(workflowRoles).values({ workflowId: wfId, roleId });

      const taskId = ulid();
      await createTaskWithLifecycle(db, {
        commandId: `baseline-${taskId}`,
        ingress: "browser",
        receipt: { scope: "project", scopeId: projectId },
        task: withTaskExecutionPolicy({
          id: taskId,
          projectId,
          number: 1,
          workflowId: wfId,
          slug: "task-1",
          title: "Test Task",
          content: "Test content",
          deliveryCode: "not_required",
          resultRequirement: "optional",
          createdBy: userId,
        }),
      });
      await installLegacyTaskStatusPreset(db, taskId, "running");

      const { runtimeId } = await createTestRuntime(db, {
        accountId,
      });

      const [coordinator] = await db
        .insert(agents)
        .values({
          taskId,
          runtimeId,
          roleId,
          state: "idle",
          agentConfig: { type: "claude", model: "sonnet" },
          worktreePath: "/w",
          branchName: "b",
          wireName: "coordinator",
          instanceIndex: 1,
          executionGeneration: 0,
          turnIncarnationId: DRAIN_INCARNATION_ID,
        })
        .returning();
      if (!coordinator) throw new Error("Failed to create coordinator agent");

      const userChatEventId = "evt_user_msg_456";

      // Insert a pending row with triggeringEventId
      const pendingId = ulid();
      await db.insert(pendingAgentInputs).values({
        id: pendingId,
        taskId,
        targetAgentId: coordinator.id,
        payload: "Queued message",
        kind: "review_notice",
        triggeringEventId: userChatEventId,
      });

      // Drain the pending input
      const drained = await dispatchPendingInputsForAgent(db, coordinator.id);
      expect(drained).toBe("sent");

      // Verify sendRuntimeCommand was called with the triggeringEventId
      expect(sendRuntimeCommandSpy).toHaveBeenCalledOnce();
      const callArgs = sendRuntimeCommandSpy.mock.calls[0];
      if (!callArgs) throw new Error("sendRuntimeCommand not called");

      const [rId, command] = callArgs;
      expect(rId).toBe(runtimeId);
      const sendInputCmd = command as Extract<RuntimeCommandBody, { type: "SendInput" }>;
      expect(sendInputCmd.text).toBe("Queued message");
      expect(sendInputCmd.triggeringEventId).toBe(userChatEventId);

      // Runtime command acceptance is not turn-start proof. Keep the outbox row
      // until the runtime correlates a Working signal with this attempt.
      const stillPending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.id, pendingId));
      expect(stillPending).toHaveLength(1);
      expect(stillPending[0]).toMatchObject({
        deliveryAttemptId: sendInputCmd.deliveryAttemptId,
        sentSpawnIncarnationId: DRAIN_INCARNATION_ID,
      });
      expect(stillPending[0]?.dispatchClaimedAt).toBeInstanceOf(Date);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("handles pending row with no triggeringEventId", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // Mock the runtime connection and command sending
      vi.spyOn(connectionModule, "isRuntimeConnected").mockReturnValue(true);
      vi.spyOn(connectionModule, "runtimeHasCapability").mockReturnValue(true);
      const sendRuntimeCommandSpy = checkedSpyOn(
        commandsModule,
        "sendRuntimeCommand",
      ).mockImplementation(acceptRuntimeCommand);

      // Set up minimal test data
      const accountId = ulid();
      await seedAccount(db, {
        id: accountId,
        slug: "test-acct",
        createdAt: new Date(),
      });

      const userId = ulid();
      await db.insert(users).values({
        id: userId,
        name: "Test User",
        email: "test@example.com",
      });

      await db.insert(members).values({
        id: ulid(),
        organizationId: accountId,
        userId,
        role: "admin",
        createdAt: new Date(),
      });

      const projectId = ulid();
      await db.insert(projects).values({
        id: projectId,
        slug: "test-proj",
        accountId,
      });
      await attachFixtureRepository(
        db,
        { accountId: accountId, projectId: projectId },
        { repoUrl: "https://github.com/x/y", defaultBranch: "main", forgeRepoId: "123" },
      );
      await seedProjectGitToken(db, { accountId, projectId: projectId, plaintext: "t" });

      const roleId = ulid();
      await db.insert(roles).values({
        id: roleId,
        projectId,
        name: "Coordinator",
        description: "Coordinator",
        systemPrompt: "You are a coordinator",
        agent: { type: "claude", model: "sonnet" },
      });

      const wfId = ulid();
      await db.insert(workflows).values({
        id: wfId,
        projectId,
        name: "Test Workflow",
        coordinatorRoleId: roleId,
      });

      await db.insert(workflowRoles).values({ workflowId: wfId, roleId });

      const taskId = ulid();
      await createTaskWithLifecycle(db, {
        commandId: `baseline-${taskId}`,
        ingress: "browser",
        receipt: { scope: "project", scopeId: projectId },
        task: withTaskExecutionPolicy({
          id: taskId,
          projectId,
          number: 1,
          workflowId: wfId,
          slug: "task-1",
          title: "Test Task",
          content: "Test content",
          deliveryCode: "not_required",
          resultRequirement: "optional",
          createdBy: userId,
        }),
      });
      await installLegacyTaskStatusPreset(db, taskId, "running");

      const { runtimeId } = await createTestRuntime(db, {
        accountId,
      });

      const [coordinator] = await db
        .insert(agents)
        .values({
          taskId,
          runtimeId,
          roleId,
          state: "idle",
          agentConfig: { type: "claude", model: "sonnet" },
          worktreePath: "/w",
          branchName: "b",
          wireName: "coordinator",
          instanceIndex: 1,
          executionGeneration: 0,
          turnIncarnationId: DRAIN_INCARNATION_ID,
        })
        .returning();
      if (!coordinator) throw new Error("Failed to create coordinator agent");

      // Insert a pending row WITHOUT triggeringEventId (system notices from webhooks, etc)
      const pendingId = ulid();
      await db.insert(pendingAgentInputs).values({
        id: pendingId,
        taskId,
        targetAgentId: coordinator.id,
        payload: "System notice without event id",
        kind: "review_notice",
        triggeringEventId: null,
      });

      // Drain the pending input
      const drained = await dispatchPendingInputsForAgent(db, coordinator.id);
      expect(drained).toBe("sent");

      // Verify sendRuntimeCommand was called with triggeringEventId as undefined/null
      expect(sendRuntimeCommandSpy).toHaveBeenCalledOnce();
      const callArgs = sendRuntimeCommandSpy.mock.calls[0];
      if (!callArgs) throw new Error("sendRuntimeCommand not called");

      const [, command] = callArgs;
      const sendInputCmd = command as Extract<RuntimeCommandBody, { type: "SendInput" }>;
      expect(sendInputCmd.triggeringEventId).toBeUndefined();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("dispatches while working and consumes only the exact correlated delivery attempt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      vi.spyOn(connectionModule, "isRuntimeConnected").mockReturnValue(true);
      vi.spyOn(connectionModule, "runtimeHasCapability").mockReturnValue(true);
      const sendRuntimeCommandSpy = checkedSpyOn(
        commandsModule,
        "sendRuntimeCommand",
      ).mockImplementation(acceptRuntimeCommand);

      const accountId = ulid();
      await seedAccount(db, { id: accountId, slug: "test-acct", createdAt: new Date() });

      const userId = ulid();
      await db.insert(users).values({ id: userId, name: "Test User", email: "test@example.com" });

      await db.insert(members).values({
        id: ulid(),
        organizationId: accountId,
        userId,
        role: "admin",
        createdAt: new Date(),
      });

      const projectId = ulid();
      await db.insert(projects).values({
        id: projectId,
        slug: "test-proj",
        accountId,
      });
      await attachFixtureRepository(
        db,
        { accountId: accountId, projectId: projectId },
        { repoUrl: "https://github.com/x/y", defaultBranch: "main", forgeRepoId: "123" },
      );
      await seedProjectGitToken(db, { accountId, projectId: projectId, plaintext: "t" });

      const roleId = ulid();
      await db.insert(roles).values({
        id: roleId,
        projectId,
        name: "Coordinator",
        description: "Coordinator",
        systemPrompt: "You are a coordinator",
        agent: { type: "claude", model: "sonnet" },
      });

      const wfId = ulid();
      await db
        .insert(workflows)
        .values({ id: wfId, projectId, name: "Test Workflow", coordinatorRoleId: roleId });
      await db.insert(workflowRoles).values({ workflowId: wfId, roleId });

      const taskId = ulid();
      await createTaskWithLifecycle(db, {
        commandId: `baseline-${taskId}`,
        ingress: "browser",
        receipt: { scope: "project", scopeId: projectId },
        task: withTaskExecutionPolicy({
          id: taskId,
          projectId,
          number: 1,
          workflowId: wfId,
          slug: "task-1",
          title: "Test Task",
          content: "Test content",
          deliveryCode: "not_required",
          resultRequirement: "optional",
          createdBy: userId,
        }),
      });
      await installLegacyTaskStatusPreset(db, taskId, "running");

      const { runtimeId } = await createTestRuntime(db, {
        accountId,
      });

      // Working is deliverable. The runtime owns its own input queue.
      const [coordinator] = await db
        .insert(agents)
        .values({
          taskId,
          runtimeId,
          roleId,
          state: "working",
          agentConfig: { type: "claude", model: "sonnet" },
          worktreePath: "/w",
          branchName: "b",
          wireName: "coordinator",
          instanceIndex: 1,
          executionGeneration: 0,
          turnIncarnationId: DRAIN_INCARNATION_ID,
        })
        .returning();
      if (!coordinator) throw new Error("Failed to create coordinator agent");

      const pendingId = ulid();
      await db.insert(pendingAgentInputs).values({
        id: pendingId,
        taskId,
        targetAgentId: coordinator.id,
        payload: "[question #4 answered] by user_joe: Yes",
        kind: "question_answered",
        triggeringEventId: null,
      });

      // The outbox dispatches without waiting for Idle.
      const drainedWhileWorking = await dispatchPendingInputsForAgent(db, coordinator.id);
      expect(drainedWhileWorking).toBe("sent");
      expect(sendRuntimeCommandSpy).toHaveBeenCalledOnce();

      const [delivered] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.id, pendingId));
      expect(delivered?.deliveryAttemptId).toEqual(expect.any(String));
      expect(delivered?.dispatchClaimedAt).toBeInstanceOf(Date);

      // A runtime-generated turn can start first. Missing correlation does
      // nothing, and naming another attempt is equally inert.
      expect(
        await consumeDeliveredInput(db, {
          agentId: coordinator.id,
          executionGeneration: 0,
          spawnIncarnationId: DRAIN_INCARNATION_ID,
          deliveryAttemptId: "00000000-0000-4000-8000-000000000999",
        }),
      ).toBe(false);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, pendingId)),
      ).toHaveLength(1);

      expect(
        await consumeDeliveredInput(db, {
          agentId: coordinator.id,
          executionGeneration: 0,
          spawnIncarnationId: DRAIN_INCARNATION_ID,
          deliveryAttemptId: delivered?.deliveryAttemptId ?? "missing",
        }),
      ).toBe(true);
      expect(
        await consumeDeliveredInput(db, {
          agentId: coordinator.id,
          executionGeneration: 0,
          spawnIncarnationId: DRAIN_INCARNATION_ID,
          deliveryAttemptId: delivered?.deliveryAttemptId ?? "missing",
        }),
      ).toBe(false);

      const afterConsumption = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.id, pendingId));
      expect(afterConsumption).toHaveLength(0);

      // Consumption releases the one-in-flight slot. A drain with no next row
      // has no work regardless of the agent's state.
      const drainedAgain = await dispatchPendingInputsForAgent(db, coordinator.id);
      expect(drainedAgain).not.toBe("sent");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
