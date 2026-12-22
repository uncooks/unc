import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { RuntimeGitProvider } from "@/server/git/provider";
import { attachFixtureRepository } from "../helpers/fixtures";
import { storeTestBlob } from "../helpers/upload-storage";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { seedAccount, seedProjectGitToken } from "../helpers/secrets";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
/**
 * Tests for the upload-attach paths that operate on uploads already linked
 * to a task via DB fields (brief/content/title), not just via the delivery
 * payload.
 *
 * Contracts:
 *   - Brief/content uploads reach the runtime through the coordinator's
 *     `read` of its task ref, after the runtime registers the agent. Start
 *     sends no AttachUploads: the runtime ACKs SpawnAgent before the agent is
 *     registered and rejects AttachUploads for an unregistered agent.
 *   - `rejectPlan` delivers plan-reject feedback through the upload-aware
 *     wrapper, so uploads in the reject-feedback box reach the coordinator.
 */
import { actionCredentials } from "../helpers/action-envelope";
import { describe, expect, it, vi, beforeAll, beforeEach } from "vitest";
import { ulid } from "ulid";
import { and, eq } from "drizzle-orm";
import {
  agents,
  tasks,
  members,
  pendingAgentInputs,
  projects,
  roles,
  runtimes,
  uploads,
  users,
  workflowRoles,
  workflows,
} from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { installExactCurrentPlanSnapshot } from "@/server/task-state/plan-cycle";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";

// ——— Mocks ———

vi.mock("@/server/runtime/connection", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
    "@/server/runtime/connection",
  );
  return {
    ...actual,
    isRuntimeConnected: vi.fn(() => true),
    runtimeHasCapability: vi.fn(() => true),
    authorityForRuntime: vi.fn((runtimeId: string) => ({
      runtimeId,
      connectionId: "00000000-0000-4000-8000-000000000002",
      activeConnectionSeq: 1,
      assertHeld: () => Promise.resolve(),
      runFenced: <T>(db: never, fn: (tx: never) => Promise<T>) => fn(db),
    })),
  };
});

vi.mock("@/server/runtime/commands", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
    attachUploadsCommand: vi.fn(actual.attachUploadsCommand),
  };
});

import { isRuntimeConnected } from "@/server/runtime/connection";
import { attachUploadsCommand, sendRuntimeCommand } from "@/server/runtime/commands";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";

// ——— Setup ———

beforeAll(() => {
  process.env.VITEST = "true";
  process.env.MCP_SESSION_JWT_SECRET = "test-mcp-jwt-secret-min-16-chars!!";
  process.env.UNC_PUBLIC_URL = "http://127.0.0.1:3000";
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
  vi.spyOn(RuntimeGitProvider.prototype, "checkStartBranch").mockResolvedValue({
    signing: { ok: true, value: { requiresSignedCommits: false } },
    existence: { ok: true, value: { exists: true } },
  });
});

function buildTrpcCtx(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  s: Awaited<ReturnType<typeof scaffoldTask>>,
) {
  return {
    db,
    session: {
      session: {
        id: "sess-test",
        userId: s.userId,
        expiresAt: new Date(Date.now() + 86_400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: s.accountId,
      },
      user: {
        id: s.userId,
        name: "testuser",
        email: "test@test.local",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

const UPLOAD_ID = "550e8400-e29b-41d4-a716-446655441111";

// ——— Tests ———

describe("rejectPlan with upload mentions in feedback", () => {
  it("keeps upload:// durable until the exact coordinator incarnation dispatches it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: "acct-reject-uploads",
      });
      // Mark runtime "connected" so the auto-respawn path triggered by the
      // 'unknown' coord state can resolve a runtime (resolveTaskRuntime
      // queries `runtimes.status === 'connected'`).
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);

      const s = await scaffoldTask(db, {
        taskStatus: "planning",
        coordinatorState: "unknown",
        withWorker: false,
        withRuntime: { coordinatorRuntimeId: runtimeId },
        requirePlanApproval: true,
        withoutLifecycle: true,
      });
      const spawnIncarnationId = "00000000-0000-4000-8000-000000000091";
      await db
        .update(agents)
        .set({
          executionGeneration: 0,
          turnIncarnationId: spawnIncarnationId,
          pid: 9100,
        })
        .where(eq(agents.id, s.coordinator.id));
      await seedAgentLifecycleProjection(db, s.coordinator.id);

      // Pending plan + on-disk upload + uploads row scoped to the task
      const planId = ulid();
      await installExactCurrentPlanSnapshot(db, {
        planId,
        taskId: s.taskId,
        content: "Phase 1: do X",
      });
      const blobId = await storeTestBlob(db, "user feedback file body");
      await db.insert(uploads).values({
        id: UPLOAD_ID,
        projectId: s.projectId,
        taskId: s.taskId,
        uploadedBy: s.userId,
        filename: "feedback.txt",
        blobId,
        sizeBytes: 24,
        mimeType: "text/plain",
      });

      const ctx = buildTrpcCtx(db, s);
      const caller = taskOrchestrationRouter.createCaller(ctx);

      await caller.rejectPlan({
        projectId: s.projectId,
        taskId: s.taskId,
        feedback: `Bad plan, see [the notes](upload://${UPLOAD_ID})`,
        ...(await actionCredentials(db, s.taskId, "reject_plan")),
      });

      expect(attachUploadsCommand).not.toHaveBeenCalled();
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter(([, command]) => command.type === "SendInput"),
      ).toHaveLength(0);

      // The durable row must remain usable after a crash between commit and
      // dispatch, so upload rewriting cannot happen while the agent is held.
      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, s.taskId),
            eq(pendingAgentInputs.targetAgentId, s.coordinator.id),
          ),
        );
      expect(pending).toHaveLength(1);
      expect(pending[0]?.payload).toContain(`upload://${UPLOAD_ID}`);
      expect(pending[0]?.payload).not.toContain("file://");

      const [coordinator] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, s.coordinator.id))
        .limit(1);
      if (!coordinator?.lastLifecycleEventId) throw new Error("coordinator lifecycle head missing");
      await db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: s.taskId,
          agentId: s.coordinator.id,
          dedupeKey: `test:reject-plan-upload:idle:${String(s.coordinator.id)}`,
          previousLifecycleEventId: coordinator.lastLifecycleEventId,
          source: "runtime",
          payload: {
            type: "AgentLifecycleStateChanged",
            agentId: s.coordinator.id,
            runtimeId,
            executionGeneration: coordinator.executionGeneration,
            spawnIncarnationId,
            turnEpoch: coordinator.turnEpoch,
            state: "idle",
          },
        }),
      );

      expect(await dispatchPendingInputsForAgent(db, s.coordinator.id)).toBe("sent");

      expect(attachUploadsCommand).toHaveBeenCalledOnce();
      const attachArg = vi.mocked(attachUploadsCommand).mock.calls[0]?.[0];
      expect(attachArg?.agentId).toBe(String(s.coordinator.id));
      expect(attachArg?.projectSlug).toBe(s.projectSlug);
      expect(attachArg?.taskNumber).toBe(s.taskNumber);
      expect(attachArg?.files).toHaveLength(1);
      expect(attachArg?.files[0]?.uploadId).toBe(UPLOAD_ID);
      expect(attachArg?.files[0]?.filename).toBe("feedback.txt");

      const sendInputCalls = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(([, command]) => command.type === "SendInput");
      expect(sendInputCalls).toHaveLength(1);
      const sendInput = sendInputCalls[0]?.[1];
      if (sendInput?.type !== "SendInput") throw new Error("SendInput command missing");
      expect(sendInput.text).toContain("file://");
      expect(sendInput.text).not.toContain("upload://");
      expect(sendInput.text).toContain(
        `/repos/agents/${String(s.coordinator.id)}/${s.projectSlug}/upload/${String(s.taskNumber)}/${UPLOAD_ID}/feedback.txt`,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("startTask with uploads referenced from task.brief and task.content", () => {
  it("starts without sending AttachUploads before the spawned agent reads its task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // We exercise startTask end-to-end. Spawn-related runtime traffic goes
      // through the mocked sendRuntimeCommand, so the test never reaches a real
      // runtime; we only inspect the calls.

      // Manually build the schema state — scaffoldTask pre-creates the
      // coordinator row, but startTask expects to insert it itself (unique
      // index on (taskId, wireName)).
      const accountId = ulid();
      await seedAccount(db, {
        id: accountId,
        slug: `acct-${accountId.slice(0, 6)}`,
        createdAt: new Date(),
      });
      const userId = ulid();
      await db
        .insert(users)
        .values({ id: userId, name: "testuser", email: `u-${userId.slice(0, 6)}@test.local` });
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
        slug: `proj-${projectId.slice(0, 6).toLowerCase()}`,
        accountId,
      });
      await attachFixtureRepository(
        db,
        { accountId: accountId, projectId: projectId },
        { repoUrl: "https://github.com/o/r", defaultBranch: "main", forgeRepoId: "123" },
      );
      await seedProjectGitToken(db, { accountId, projectId: projectId, plaintext: "t" });

      const { runtimeId } = await createTestRuntime(db, {
        accountId,
        availableAdapters: [
          {
            id: "claude",
            name: "Claude",
            models: [
              { efforts: [], id: "sonnet" },
              { efforts: [], id: "opus" },
            ],
          },
        ],
      });
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);

      const coordRoleId = ulid();
      const workerRoleId = ulid();
      await db.insert(roles).values([
        {
          id: coordRoleId,
          projectId,
          name: "coordinator",
          description: "c",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        },
        {
          id: workerRoleId,
          projectId,
          name: "dev",
          description: "d",
          systemPrompt: "d",
          agent: { type: "claude", model: "sonnet" },
        },
      ]);
      const workflowId = ulid();
      await db
        .insert(workflows)
        .values({ id: workflowId, projectId, name: "W", coordinatorRoleId: coordRoleId });
      await db.insert(workflowRoles).values([
        { workflowId, roleId: coordRoleId },
        { workflowId, roleId: workerRoleId },
      ]);

      const taskId = ulid();
      const taskNumber = 7;
      const briefUploadId = "550e8400-e29b-41d4-a716-446655442222";
      const contentUploadId = "550e8400-e29b-41d4-a716-446655443333";
      await createTaskWithLifecycle(db, {
        commandId: "test-create-upload-first-start",
        ingress: "browser",
        task: withTaskExecutionPolicy({
          id: taskId,
          projectId,
          number: taskNumber,
          workflowId,
          slug: "t",
          title: "T",
          content: `See also [more notes](upload://${contentUploadId})`,
          brief: `Please review [the spec](upload://${briefUploadId})`,
          requirePlanApproval: false,
          createdBy: userId,

          deliveryCode: "required",
          resultRequirement: "required",
        }),

        receipt: { scope: "project", scopeId: projectId },
      });

      // Upload rows + stored bytes
      const briefBlobId = await storeTestBlob(db, "# Spec");
      const contentBlobId = await storeTestBlob(db, "# Notes");
      await db.insert(uploads).values([
        {
          id: briefUploadId,
          projectId,
          taskId,
          uploadedBy: userId,
          filename: "spec.md",
          blobId: briefBlobId,
          sizeBytes: 6,
          mimeType: "text/markdown",
        },
        {
          id: contentUploadId,
          projectId,
          taskId,
          uploadedBy: userId,
          filename: "notes.md",
          blobId: contentBlobId,
          sizeBytes: 7,
          mimeType: "text/markdown",
        },
      ]);

      const ctx = {
        db,
        session: {
          session: {
            id: "sess-test",
            userId,
            expiresAt: new Date(Date.now() + 86_400_000),
            token: "test",
            createdAt: new Date(),
            updatedAt: new Date(),
            activeOrganizationId: accountId,
          },
          user: {
            id: userId,
            name: "testuser",
            email: "test@test.local",
            emailVerified: true,
            image: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        },
      };
      const caller = taskOrchestrationRouter.createCaller(ctx);

      const [editor] = await db
        .select({ cardChangeSeq: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, taskId));
      if (editor?.cardChangeSeq == null) throw new Error("Missing editor task");
      const result = await caller.startTask({
        expectedCardChangeSeq: editor.cardChangeSeq,
        action: { kind: "start_task", ownerKind: "task", ownerId: null },
        commandId: "test-first-start-1",
        projectId,
        taskId,
        adapterType: "claude",
        model: "sonnet",
        runtimeId,
      });
      expect(result.spawned).toBe(true);

      // The runtime registers the agent after the SpawnAgent ACK, so start
      // leaves brief/content uploads to the coordinator's task `read`.
      expect(vi.mocked(attachUploadsCommand)).not.toHaveBeenCalled();
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.some(([, command]) => command.type === "AttachUploads"),
      ).toBe(false);

      // Coordinator agent was created and assigned to the runtime.
      const coordRows = await db
        .select()
        .from(agents)
        .where(and(eq(agents.taskId, taskId), eq(agents.wireName, "coordinator")));
      expect(coordRows).toHaveLength(1);
      expect(coordRows[0]?.runtimeId).toBe(runtimeId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
