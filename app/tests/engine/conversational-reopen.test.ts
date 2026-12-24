import { seedManagerWorkflow, setProjectManagerRole } from "@/server/engine/manager-workflow";
import { z } from "zod";
import { updateTaskPolicy } from "../helpers/fixtures";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
import { describe, expect, it, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
// The module under test is imported FIRST, before any other `@/server/...`
// import in this file: the spawn seam below is only intercepted when
// `engine/review` enters the module graph after the `vi.mock` factories and
// before the modules that pull it in transitively (mirrors `review.test.ts`).
import {
  maybeReopenCoordinatorForFollowup,
  reopenCompletedTaskForAgent,
  reopenConversationalTaskForAgent,
} from "@/server/engine/review";
import { publicErrorMessage } from "@/server/public-error";
import { wireCommandId } from "@/server/runtime/command-id";
import { executeDurableSpawn } from "@/server/engine/durable-spawn";
import {
  AGENT_DATA_REMOVAL_FAILURE_CODE,
  requestAgentDataRemoval,
} from "@/server/engine/agent-data-removal";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { dbNow, dbNowPlus } from "@/server/db/sql-clock";
import { and, eq, ne, sql } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agentDataRemovals,
  agents,
  artifacts,
  events,
  pendingAgentInputs,
  projectGitRemotes,
  projectMembers,
  projects,
  runtimes,
  taskAttachments,
  taskEffects,
  taskStates,
  tasks,
  workflows,
} from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { NO_CREDENTIAL_MESSAGE } from "@/lib/connection-label";
import { RepoNotReadyError } from "@/server/git/repo-not-ready";
import { scaffoldTask, seedCoveringUserChat } from "../helpers/fixtures";
import type { ScaffoldResult } from "../helpers/fixtures";
import {
  FIXTURE_GIT_ROUTE,
  scaffoldVerifiedGitTask,
  seedVerifiedGitCoordinator,
} from "../helpers/verified-git-execution";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import type { TestDb } from "../helpers/db";
import { installTestCodeTarget } from "../helpers/code-target";

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const { acceptCommandWithAck, checkedCommandWithAckMock } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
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
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(async (...args) => {
      const ack = await acceptRuntimeCommand(...args);
      const command = args[1];
      if (command.type !== "ProviderOp" || command.op.type !== "probe") return ack;
      expect(command).toMatchObject({
        repoUrl: FIXTURE_GIT_ROUTE.repoUrl,
        provider: FIXTURE_GIT_ROUTE.verifiedOwner.provider,
      });
      return {
        ...ack,
        result: {
          ok: true,
          value: {
            gitProvider: FIXTURE_GIT_ROUTE.verifiedOwner.provider,
            defaultBranch: "main",
            repoId: FIXTURE_GIT_ROUTE.verifiedOwner.repositoryId,
          },
        },
      };
    }),
  };
});

const productionExecuteSpawnWorker = vi.hoisted(() =>
  vi.fn<typeof import("@/server/engine/lifecycle").executeSpawnWorker>(),
);
vi.mock("@/server/engine/lifecycle", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/lifecycle")>();
  productionExecuteSpawnWorker.mockImplementation(actual.executeSpawnWorker);
  return {
    ...actual,
    executeSpawnWorker: vi.spyOn(actual, "executeSpawnWorker").mockResolvedValue(undefined),
    buildCoordinatorInitialPrompt: vi
      .spyOn(actual, "buildCoordinatorInitialPrompt")
      .mockResolvedValue("coordinator-prompt"),
    buildInitialPrompt: vi.spyOn(actual, "buildInitialPrompt").mockResolvedValue("worker-prompt"),
  };
});

vi.mock("@/server/mcp/auth", () => ({
  signMcpJwt: vi.fn(() => Promise.resolve("test-jwt-token")),
  getMcpJwtSecret: vi.fn(() => "test-secret"),
}));

import { isRuntimeConnected } from "@/server/runtime/connection";
import { CommandAckRejectedError, sendRuntimeCommand } from "@/server/runtime/commands";
import { buildCoordinatorInitialPrompt, executeSpawnWorker } from "@/server/engine/lifecycle";
import { readTaskStatus, readTaskFinishedAt } from "../helpers/task-lifecycle";
import { resolveTaskState } from "@/server/task-state/resolve";
import {
  appendAndProjectTaskLifecycle,
  appendAndProjectAgentLifecycle,
} from "@/server/lifecycle/projector";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import { grantDocumentAttachmentAsHuman } from "@/server/engine/document-attachments";
import { createDocumentAsHuman, saveDocumentAsHuman } from "@/server/engine/documents";

// One PGlite for the whole file (the DB-spin-up consolidation pattern): every
// case seeds its own account/project/task through `scaffoldTask`, so the rows
// never overlap, and `it()`s run serially within a file. Mock CALL HISTORY is
// the thing that would leak between cases, so it is cleared per test.
let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

beforeAll(async () => {
  ({ db, pglite } = await createTestDatabase());
});

afterAll(async () => {
  await destroyTestDatabase(pglite);
});

beforeEach(() => {
  process.env.VITEST = "true";
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
  vi.mocked(executeSpawnWorker).mockClear();
  vi.mocked(executeSpawnWorker).mockResolvedValue(undefined);
  vi.mocked(buildCoordinatorInitialPrompt).mockReset();
  vi.mocked(buildCoordinatorInitialPrompt).mockResolvedValue("coordinator-prompt");
  vi.mocked(sendRuntimeCommand).mockClear();
});

afterEach(() => {
  vi.mocked(executeSpawnWorker).mockReset();
  vi.mocked(executeSpawnWorker).mockResolvedValue(undefined);
});

/** Seeded on every fixture so the "not cleared" assertion has something to observe. */
const CI_NOTIFIED_AT = new Date("2026-05-01T10:00:00Z");

function must<T>(v: T | undefined): T {
  if (v === undefined) throw new Error("expected a row, got none");
  return v;
}

/** A rested conversational task with a dead coordinator on a connected runtime. */
async function setupRestedConversation(
  db: TestDb,
  opts?: {
    taskStatus?: "completed" | "running" | "cancelled" | "failed";
    coordinatorState?: "unknown" | "errored" | "idle";
    terminalStopState?: "pending" | "succeeded" | "none";
    closureCause?: "conversation" | "user";
    withGit?: boolean;
  },
): Promise<ScaffoldResult> {
  const requestedStatus = opts?.taskStatus ?? "completed";
  const s = await scaffoldTask(db, {
    withWorker: false,
    taskStatus: requestedStatus === "completed" ? "running" : requestedStatus,
    coordinatorState: opts?.coordinatorState ?? "unknown",
    repository: opts?.withGit ? undefined : false,
  });
  if (opts?.withGit) await seedVerifiedGitCoordinator(db, s);
  const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
  await db
    .update(runtimes)
    .set({
      status: "connected",
      availableAdapters: [
        { id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
      ],
    })
    .where(eq(runtimes.id, runtimeId));
  await connectTestRuntime(db, runtimeId);
  await db
    .update(agents)
    .set({
      runtimeId,
      agentConfig: { type: "claude", model: "sonnet" },
      sessionId: "sess-1",
      turnIncarnationId: "00000000-0000-4000-8000-000000000001",
    })
    .where(eq(agents.id, s.coordinator.id));
  await updateTaskPolicy(db, s.taskId, {
    runtimeId,
    kind: "collab",
    deliveryCode: "not_required",
    origin: "channel",
    ciGreenNotifiedAt: CI_NOTIFIED_AT,
    dormantReleasedAt: new Date("2026-05-01T11:00:00Z"),
  });
  let state = await resolveTaskState(db, s.taskId);
  if (requestedStatus === "completed") {
    if (state?.phase !== "execute") throw new Error("expected executable fixture");
    const closingCycle = state.cycle;
    await db.transaction(async (tx) =>
      appendAndProjectTaskLifecycle(tx, {
        taskId: s.taskId,
        dedupeKey: `test:conversation-closed:${s.taskId}`,
        previousLifecycleEventId:
          (
            await tx
              .select({ head: taskStates.lastLifecycleEventId })
              .from(taskStates)
              .where(eq(taskStates.taskId, s.taskId))
              .limit(1)
          )[0]?.head ?? null,
        source: "system",
        payload: {
          type: "TaskCompleted",
          cycle: closingCycle,
          cause: opts?.closureCause ?? "conversation",
        },
      }),
    );
    state = await resolveTaskState(db, s.taskId);
  }
  const agent = await loadCoordinator(db, s.coordinator.id);
  const [lifecycle] = await db
    .select({ head: taskStates.lastLifecycleEventId })
    .from(taskStates)
    .where(eq(taskStates.taskId, s.taskId))
    .limit(1);
  const terminalStopState = opts?.terminalStopState ?? "succeeded";
  if (state?.phase === "closed" && state.outcome === "success" && terminalStopState !== "none") {
    await db.insert(taskEffects).values({
      id: ulid(),
      originKey: `lifecycle:${lifecycle?.head ?? "missing"}`,
      taskId: s.taskId,
      effectKind: "runtime_stop",
      target: String(agent.id),
      state: terminalStopState,
      runtimeId: agent.runtimeId,
      agentId: String(agent.id),
      executionGeneration: agent.executionGeneration,
      spawnIncarnationId: agent.turnIncarnationId,
      originCycle: state.cycle,
      payload: { reason: "successful conversation closure", keepWorktree: true },
    });
    if (terminalStopState === "succeeded") {
      await insertExactExitFact(db, s.taskId, agent);
    }
  }
  return s;
}

async function insertExactExitFact(
  db: TestDb,
  taskId: string,
  agent: typeof agents.$inferSelect,
): Promise<void> {
  const { runtimeId, turnIncarnationId } = agent;
  if (!runtimeId || !turnIncarnationId) return;
  await db.transaction((tx) =>
    appendAndProjectAgentLifecycle(tx, {
      taskId,
      agentId: agent.id,
      previousLifecycleEventId: agent.lastLifecycleEventId,
      dedupeKey: `test:exact-exit:${taskId}:${String(agent.id)}:${agent.turnIncarnationId}`,
      source: "runtime",
      payload: {
        type: "AgentLifecycleExited",
        agentId: agent.id,
        runtimeId,
        executionGeneration: agent.executionGeneration,
        spawnIncarnationId: turnIncarnationId,
        exitCode: 0,
        signal: null,
        reason: "stopped",
      },
    }),
  );
}

async function loadCoordinator(db: TestDb, coordinatorId: number) {
  return must((await db.select().from(agents).where(eq(agents.id, coordinatorId)).limit(1))[0]);
}

async function installVerifiedCodeTarget(
  db: TestDb,
  taskId: string,
  options?: Parameters<typeof installTestCodeTarget>[2],
) {
  const { target } = await installTestCodeTarget(db, taskId, { selectDefault: true, ...options });
  const codeTarget = {
    ...target,
    repository: {
      ...target.repository,
      forgeRepoId: FIXTURE_GIT_ROUTE.verifiedOwner.repositoryId,
    },
  };
  await db.update(tasks).set({ codeTarget }).where(eq(tasks.id, taskId));
  return codeTarget;
}

async function runtimeWakeEffects(taskId: string) {
  return db
    .select()
    .from(taskEffects)
    .where(eq(taskEffects.taskId, taskId))
    .then((rows) => rows.filter((row) => row.effectKind === "runtime_wake"));
}

describe("reopenConversationalTaskForAgent", () => {
  it.each(["dormant", "error-closed"] as const)(
    "waits without charging a retry, then surfaces the removal failure: %s conversation",
    async (conversation) => {
      const dormant = conversation === "dormant";
      const s = await setupRestedConversation(db, { taskStatus: dormant ? "running" : "failed" });
      const state = await resolveTaskState(db, s.taskId);
      if (!state) throw new Error("task state missing");
      if (dormant) {
        await db
          .update(taskStates)
          .set({ phase: "assess", assessMode: "dormant" })
          .where(eq(taskStates.taskId, s.taskId));
      }
      const agentId = s.coordinator.id;
      await db
        .update(agents)
        .set({ state: "errored", pid: 4321, autoStartCount: 2 })
        .where(eq(agents.id, agentId));
      const agent = await loadCoordinator(db, agentId);
      const runtimeId = must(agent.runtimeId ?? undefined);
      const text = "Please continue the conversation.";
      const chatId = await seedCoveringUserChat(db, s.taskId, text);
      const inputId = ulid();
      await db.insert(pendingAgentInputs).values({
        id: inputId,
        kind: "user_chat",
        taskId: s.taskId,
        targetAgentId: agentId,
        triggeringEventId: chatId,
        payload: text,
      });
      await db.transaction(async (tx) => {
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, s.taskId))
          .for(TASK_ROW_LOCK);
        await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, agentId)).for("update");
        await requestAgentDataRemoval(tx, [{ runtimeId, agentId, scope: "checkout" }]);
      });
      const reopen = () =>
        reopenConversationalTaskForAgent(db, s.taskId, agent, {
          userId: s.userId,
          source: "user",
        });
      const expectInputQueued = async () => {
        const [input] = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.id, inputId));
        expect(input).toMatchObject({
          payload: text,
          dispatchClaimedAt: null,
          deliveryAttemptId: null,
        });
      };

      const waiting = await reopen();
      expect(waiting).toMatchObject({ reopened: false, respawned: false });
      expect(waiting.removalWait?.until).toBeInstanceOf(Date);
      expect(await loadCoordinator(db, agentId)).toMatchObject({
        autoStartCount: 2,
        restartAttempts: agent.restartAttempts,
        pid: agent.pid,
      });
      expect(await resolveTaskState(db, s.taskId)).toMatchObject(
        dormant
          ? { phase: "assess", assessMode: "dormant", cycle: state.cycle }
          : { phase: "closed", outcome: "error", cycle: state.cycle },
      );
      expect(await runtimeWakeEffects(s.taskId)).toEqual([]);
      await expectInputQueued();

      const reason = "Checkout removal failed because the volume is read-only.";
      await db
        .update(agentDataRemovals)
        .set({
          attemptedAt: dbNow(),
          retryAt: dbNowPlus(sql`interval '1 hour'`),
          lastError: reason,
        })
        .where(
          and(eq(agentDataRemovals.runtimeId, runtimeId), eq(agentDataRemovals.agentId, agentId)),
        );
      if (dormant) await expect(reopen()).rejects.toHaveProperty("cause.message", reason);
      else {
        await expect(reopen()).resolves.toMatchObject({ reopened: true });
        expect(await resolveTaskState(db, s.taskId)).toMatchObject({
          phase: "execute",
          cycle: state.cycle + 1,
        });
      }
      expect(await loadCoordinator(db, agentId)).toMatchObject({
        state: "errored",
        errorType: "spawn_failed",
        lastErrorProviderCode: AGENT_DATA_REMOVAL_FAILURE_CODE,
        lastErrorMessage: reason,
      });
      expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command.type)).toEqual(
        [],
      );
      expect(executeSpawnWorker).not.toHaveBeenCalled();
      await expectInputQueued();
    },
  );

  it.each([
    ["collab", null],
    ["manager", null],
    ["collab", "work/{number}-{slug}"],
  ] as const)(
    "reopens a Code %s conversation on a unique branch with a durable fresh-base wake (template=%s)",
    async (kind, template) => {
      const s = await setupRestedConversation(db, { withGit: true });
      await db
        .update(projects)
        .set({ branchNameTemplate: template })
        .where(eq(projects.id, s.projectId));
      const workflowId =
        kind === "manager"
          ? await db.transaction(async (tx) => {
              await setProjectManagerRole(tx, s.projectId, s.coordinatorRoleId);
              return seedManagerWorkflow(tx, s.projectId);
            })
          : s.workflowId;
      await updateTaskPolicy(db, s.taskId, {
        kind,
        workflowId,
        deliveryCode: "required",
        resultRequirement: "optional",
      });
      const coord = await loadCoordinator(db, s.coordinator.id);
      await expect(
        reopenConversationalTaskForAgent(db, s.taskId, coord, {
          userId: "u1",
          source: "user",
        }),
      ).resolves.toEqual({ reopened: true, respawned: true });
      const fresh = await loadCoordinator(db, s.coordinator.id);
      expect(fresh.branchName).not.toBe(coord.branchName);
      if (template) expect(fresh.branchName).toMatch(/^work\/1-task-1-followup-[0-9a-f-]{36}$/);
      else expect(fresh.branchName).toMatch(/^unc\/task-1-1\/coordinator-followup-[0-9a-f-]{36}$/);
      expect(fresh.sessionId).toBe("sess-1");
      expect((await runtimeWakeEffects(s.taskId))[0]?.payload).toMatchObject({ freshBranch: true });
    },
  );
  it("waits for the terminal stop before advancing the successful conversation generation", async () => {
    const s = await setupRestedConversation(db, { terminalStopState: "pending" });
    const coord = await loadCoordinator(db, s.coordinator.id);

    await expect(
      reopenConversationalTaskForAgent(db, s.taskId, coord, {
        userId: "u1",
        source: "user",
      }),
    ).resolves.toEqual({ reopened: false, respawned: false });
    expect((await loadCoordinator(db, s.coordinator.id)).executionGeneration).toBe(0);

    await db
      .update(taskEffects)
      .set({ state: "succeeded" })
      .where(eq(taskEffects.taskId, s.taskId));
    await insertExactExitFact(db, s.taskId, coord);
    await expect(
      reopenConversationalTaskForAgent(db, s.taskId, coord, {
        userId: "u1",
        source: "user",
      }),
    ).resolves.toEqual({ reopened: true, respawned: true });
    expect((await loadCoordinator(db, s.coordinator.id)).executionGeneration).toBe(1);
  });

  it("flips completed → running and respawns with NO branch and NO worktree", async () => {
    const s = await setupRestedConversation(db);
    const coord = await loadCoordinator(db, s.coordinator.id);

    const result = await reopenConversationalTaskForAgent(db, s.taskId, coord, {
      userId: "u1",
      source: "user",
    });

    expect(result).toEqual({ reopened: true, respawned: true });
    const task = must((await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0]);
    expect(await readTaskStatus(db, task.id)).toBe("running");
    expect(await readTaskFinishedAt(db, task.id)).toBeNull();
    // Two documented column decisions: the queue-release marker is cleared (the
    // conversation is active again) while the review-push claim is NOT — a
    // "ready for review" push must never fire for a chat thread.
    expect(task.dormantReleasedAt).toBeNull();
    expect(task.ciGreenNotifiedAt).toEqual(CI_NOTIFIED_AT);

    // The whole point: no follow-up branch, and the runtime is asked for a
    // scratch workspace rather than a git worktree.
    const fresh = await loadCoordinator(db, s.coordinator.id);
    expect(fresh.branchName).toBe(coord.branchName);
    expect(fresh.branchName).not.toContain("followup");
    expect(fresh.state).toBe("working");
    expect(fresh.sessionId).toBeNull();
    expect(fresh.restartAttempts).toBe(0);

    expect(await runtimeWakeEffects(s.taskId)).toHaveLength(1);
    expect(executeSpawnWorker).not.toHaveBeenCalled();

    const flips = (await db.select().from(events).where(eq(events.taskId, s.taskId))).filter(
      (event) => event.eventType === "TaskReopened" && event.payload.type === "TaskReopened",
    );
    expect(flips).toHaveLength(1);
    expect(flips[0]?.payload).toMatchObject({ type: "TaskReopened", previousCycle: 1, cycle: 2 });
  });

  it("advances attachments before freezing the successful conversation input", async () => {
    const s = await setupRestedConversation(db);
    const actor = { projectId: s.projectId, userId: s.userId };
    const document = await createDocumentAsHuman(db, actor, {
      placement: "library",
      title: "Conversation context",
      kind: GENERAL_DOCUMENT_KIND_NAME,
      body: "# Revision one",
      rationale: "Create conversation context.",
    });
    const grant = await grantDocumentAttachmentAsHuman(db, actor, {
      taskId: s.taskId,
      documentId: document.id,
      revisionId: document.revision.id,
      role: "reference",
      agentAccess: "read",
    });
    const current = await saveDocumentAsHuman(db, actor, {
      documentId: document.id,
      version: document.version,
      title: document.title,
      kind: document.kind,
      body: "# Revision two",
      rationale: "Approve context before the conversation resumes.",
    });
    const [state] = await db
      .select({ eventId: taskStates.lastLifecycleEventId })
      .from(taskStates)
      .where(eq(taskStates.taskId, s.taskId));
    if (!state?.eventId) throw new Error("closed conversation event missing");
    const coord = await loadCoordinator(db, s.coordinator.id);
    const notificationId = `conversation-followup:${state.eventId}`;

    const covering = await seedCoveringUserChat(
      db,
      s.taskId,
      "Continue the conversation with the approved document.",
    );
    const [coveringEvent] = await db.select().from(events).where(eq(events.id, covering));
    if (coveringEvent?.payload.type !== "UserChat") throw new Error("covering chat missing");
    await db
      .update(events)
      .set({
        payload: {
          ...coveringEvent.payload,
          followupIntent: { kind: "closed_success_followup", cycle: 1 },
        },
      })
      .where(eq(events.id, covering));
    const result = await reopenConversationalTaskForAgent(db, s.taskId, coord, {
      userId: s.userId,
      source: "user",
      pendingInput: {
        kind: "user_chat",
        id: ulid(),
        notificationId,
        triggeringEventId: covering,
        transcript: { coveredByEventId: covering },
        payload: "Continue the conversation with the approved document.",
      },
    });

    expect(result).toMatchObject({
      reopened: true,
      respawned: true,
      documentAttachmentNotices: [
        {
          taskId: s.taskId,
          attachmentId: grant.attachment.id,
          operation: "advance",
          previousRevisionRef: document.resultRef,
          nextRevisionRef: current.resultRef,
        },
      ],
    });
    const [attachment] = await db
      .select()
      .from(taskAttachments)
      .where(eq(taskAttachments.id, grant.attachment.id));
    expect(attachment?.consumedRevisionId).toBe(current.revision.id);
    const [input] = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.notificationId, notificationId));
    expect(input?.documentManifest).toEqual([
      expect.objectContaining({
        documentId: document.id,
        revisionId: current.revision.id,
        ref: current.resultRef,
      }),
    ]);
    expect(input?.payload).toContain(current.resultRef);
    expect(input?.payload).not.toContain(document.resultRef);
    expect(input?.payload.match(/## Attached documents/g)).toHaveLength(1);
    if (!result.reopened) throw new Error("conversation follow-up did not reopen");
    const attachmentNotice = result.documentAttachmentNotices?.[0];
    if (!attachmentNotice) throw new Error("conversation attachment notice is missing");
    const [noticeInput] = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.notificationId, attachmentNotice.notificationId));
    expect(noticeInput).toMatchObject({
      targetAgentId: s.coordinator.id,
      triggeringEventId: attachmentNotice.notificationId.slice("document-attachment:".length),
      dispatchClaimedAt: null,
      deliveryAttemptId: null,
      sentSpawnIncarnationId: null,
    });
    expect(noticeInput?.documentManifest).toHaveLength(1);
    expect(noticeInput?.documentManifest?.[0]).toMatchObject({
      revisionId: current.revision.id,
      ref: current.resultRef,
    });
    expect(noticeInput?.documentManifest?.[0]?.relativePath).toBe(`${s.projectSlug}/doc/1-2.md`);
    expect(noticeInput?.payload).not.toContain("## Attached documents");
    expect(noticeInput?.payload.match(/\[file\]\(file:\/\//g)).toHaveLength(1);
  });

  it("combines the advances of one reopen into one coordinator notice", async () => {
    const s = await setupRestedConversation(db);
    const actor = { projectId: s.projectId, userId: s.userId };
    const advanced: { first: string; current: string }[] = [];
    for (const title of ["First context", "Second context"]) {
      const document = await createDocumentAsHuman(db, actor, {
        placement: "library",
        title,
        kind: GENERAL_DOCUMENT_KIND_NAME,
        body: "# Revision one",
        rationale: "Create conversation context.",
      });
      await grantDocumentAttachmentAsHuman(db, actor, {
        taskId: s.taskId,
        documentId: document.id,
        revisionId: document.revision.id,
        role: "reference",
        agentAccess: "read",
      });
      const current = await saveDocumentAsHuman(db, actor, {
        documentId: document.id,
        version: document.version,
        title: document.title,
        kind: document.kind,
        body: "# Revision two",
        rationale: "Approve context before the conversation resumes.",
      });
      advanced.push({ first: document.resultRef, current: current.resultRef });
    }
    const [state] = await db
      .select({ eventId: taskStates.lastLifecycleEventId })
      .from(taskStates)
      .where(eq(taskStates.taskId, s.taskId));
    if (!state?.eventId) throw new Error("closed conversation event missing");
    const coord = await loadCoordinator(db, s.coordinator.id);
    const covering = await seedCoveringUserChat(db, s.taskId, "Continue with both documents.");
    const [coveringEvent] = await db.select().from(events).where(eq(events.id, covering));
    if (coveringEvent?.payload.type !== "UserChat") throw new Error("covering chat missing");
    await db
      .update(events)
      .set({
        payload: {
          ...coveringEvent.payload,
          followupIntent: { kind: "closed_success_followup", cycle: 1 },
        },
      })
      .where(eq(events.id, covering));
    const result = await reopenConversationalTaskForAgent(db, s.taskId, coord, {
      userId: s.userId,
      source: "user",
      pendingInput: {
        kind: "user_chat",
        id: ulid(),
        notificationId: `conversation-followup:${state.eventId}`,
        triggeringEventId: covering,
        transcript: { coveredByEventId: covering },
        payload: "Continue with both documents.",
      },
    });
    if (!result.reopened) throw new Error("conversation follow-up did not reopen");

    const triggers = result.documentAttachmentNotices ?? [];
    expect(triggers.map((trigger) => trigger.operation)).toEqual(["advance", "advance"]);
    const notices = await db
      .select()
      .from(pendingAgentInputs)
      .where(
        and(
          eq(pendingAgentInputs.taskId, s.taskId),
          eq(pendingAgentInputs.kind, "document_attachment_notice"),
        ),
      );
    expect(notices).toHaveLength(1);
    const [notice] = notices;
    expect(triggers.map((trigger) => trigger.notificationId)).toContain(notice?.notificationId);
    expect(notice?.documentManifest?.map((entry) => entry.ref).sort()).toEqual(
      advanced.map((entry) => entry.current).sort(),
    );
    const lines = notice?.payload.split("\n") ?? [];
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line).toMatch(/^\[document updated\] /);
    for (const entry of advanced) expect(notice?.payload).toContain(`is now \`${entry.current}\``);
  });

  it("a concurrent burst flips once: exactly one status event, exactly one winner", async () => {
    const s = await setupRestedConversation(db);
    // Both callers hold the SAME stale (dead) agent row, as two messages
    // arriving together would.
    const coord = await loadCoordinator(db, s.coordinator.id);

    const [a, b] = await Promise.all([
      reopenConversationalTaskForAgent(db, s.taskId, coord, { userId: "u1", source: "user" }),
      reopenConversationalTaskForAgent(db, s.taskId, coord, { userId: "u1", source: "user" }),
    ]);

    expect([a.reopened, b.reopened].filter(Boolean)).toHaveLength(1);
    // The generation claim admits one replacement spawn. The loser observes
    // the already-open cycle and does not send a duplicate SpawnAgent.
    expect([a.respawned, b.respawned].filter(Boolean)).toHaveLength(1);
    const flips = (await db.select().from(events).where(eq(events.taskId, s.taskId))).filter(
      (event) => event.eventType === "TaskReopened" && event.payload.type === "TaskReopened",
    );
    expect(flips).toHaveLength(1);
    expect(
      await readTaskStatus(
        db,
        must((await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0]).id,
      ),
    ).toBe("running");
  });

  it("a second message on the now-live thread neither re-flips nor respawns", async () => {
    const s = await setupRestedConversation(db);
    const coord = await loadCoordinator(db, s.coordinator.id);

    const first = await reopenConversationalTaskForAgent(db, s.taskId, coord, {
      userId: "u1",
      source: "user",
    });
    // Agent row re-read as a caller would: `working` with a null pid, i.e.
    // mid-spawn — which counts as live.
    const afterFirst = await loadCoordinator(db, s.coordinator.id);
    const second = await reopenConversationalTaskForAgent(db, s.taskId, afterFirst, {
      userId: "u1",
      source: "user",
    });

    expect(first).toEqual({ reopened: true, respawned: true });
    expect(second).toEqual({ reopened: false, respawned: false });
    expect(await runtimeWakeEffects(s.taskId)).toHaveLength(1);
  });

  it("leaves replacement spawn execution to the durable wake effect", async () => {
    const s = await setupRestedConversation(db);
    const coord = await loadCoordinator(db, s.coordinator.id);
    vi.mocked(executeSpawnWorker).mockRejectedValueOnce(
      new CommandAckRejectedError("cmd-1", `agent already exists: ${String(coord.id)}`),
    );

    await expect(
      reopenConversationalTaskForAgent(db, s.taskId, coord, {
        userId: "u1",
        source: "user",
      }),
    ).resolves.toEqual({ reopened: true, respawned: true });
    const fresh = await loadCoordinator(db, s.coordinator.id);
    expect(fresh.state).toBe("working");
    expect(fresh.branchName).toBe(coord.branchName);
    const spawnFailed = (await db.select().from(events).where(eq(events.taskId, s.taskId))).filter(
      (e) => e.eventType === "SpawnFailed",
    );
    expect(spawnFailed).toHaveLength(0);
    expect(await runtimeWakeEffects(s.taskId)).toHaveLength(1);
  });

  it("does not run a direct spawn after committing the reopen", async () => {
    const s = await setupRestedConversation(db);
    const coord = await loadCoordinator(db, s.coordinator.id);
    vi.mocked(executeSpawnWorker).mockRejectedValueOnce(new Error("spawn exploded"));

    await expect(
      reopenConversationalTaskForAgent(db, s.taskId, coord, { userId: "u1", source: "user" }),
    ).resolves.toEqual({ reopened: true, respawned: true });

    expect((await loadCoordinator(db, s.coordinator.id)).state).toBe("working");
    const spawnFailed = (await db.select().from(events).where(eq(events.taskId, s.taskId))).filter(
      (e) => e.eventType === "SpawnFailed",
    );
    expect(spawnFailed).toHaveLength(0);
    expect(await runtimeWakeEffects(s.taskId)).toHaveLength(1);
  });

  it("does not prepare a prompt in the request transaction", async () => {
    const s = await setupRestedConversation(db);
    const coord = await loadCoordinator(db, s.coordinator.id);
    vi.mocked(buildCoordinatorInitialPrompt).mockRejectedValueOnce(new Error("prompt injection"));

    await expect(
      reopenConversationalTaskForAgent(db, s.taskId, coord, { userId: "u1", source: "user" }),
    ).resolves.toEqual({ reopened: true, respawned: true });

    expect(await loadCoordinator(db, s.coordinator.id)).toMatchObject({
      state: "working",
      pid: null,
    });
    expect(await runtimeWakeEffects(s.taskId)).toHaveLength(1);
  });

  it("an offline runtime leaves the task untouched — no half-applied reopen", async () => {
    const s = await setupRestedConversation(db);
    // Task pinned to a runtime that is no longer connected: the expected shape
    // for a conversation waking up after a long rest.
    vi.mocked(isRuntimeConnected).mockReturnValue(false);
    await db.update(runtimes).set({ status: "disconnected" });
    const coord = await loadCoordinator(db, s.coordinator.id);

    await expect(
      reopenConversationalTaskForAgent(db, s.taskId, coord, { userId: "u1", source: "user" }),
    ).rejects.toThrow();

    // The flip must NOT have happened: nothing would ever move the task back.
    const task = must((await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0]);
    expect(await readTaskStatus(db, task.id)).toBe("completed");
    const flips = (await db.select().from(events).where(eq(events.taskId, s.taskId))).filter(
      (e) => e.eventType === "UserUpdateTaskStatus",
    );
    expect(flips).toHaveLength(0);
    expect(executeSpawnWorker).not.toHaveBeenCalled();
  });

  it("does not respawn an already-live agent (a mid-turn conversation is never killed)", async () => {
    const s = await setupRestedConversation(db, {
      taskStatus: "running",
      coordinatorState: "idle",
    });
    const coord = await loadCoordinator(db, s.coordinator.id);

    const result = await reopenConversationalTaskForAgent(db, s.taskId, coord, {
      userId: "u1",
      source: "user",
    });

    expect(result).toEqual({ reopened: false, respawned: false });
    expect(executeSpawnWorker).not.toHaveBeenCalled();
    expect((await loadCoordinator(db, s.coordinator.id)).state).toBe("idle");
  });

  it("replaces even a stale live projection after confirmed successful stop", async () => {
    const s = await setupRestedConversation(db, { coordinatorState: "idle" });
    const coord = await loadCoordinator(db, s.coordinator.id);

    const result = await reopenConversationalTaskForAgent(db, s.taskId, coord, {
      userId: "u1",
      source: "user",
    });

    expect(result).toEqual({ reopened: true, respawned: true });
    expect(
      await readTaskStatus(
        db,
        must((await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0]).id,
      ),
    ).toBe("running");
    expect(await runtimeWakeEffects(s.taskId)).toHaveLength(1);
    expect((await loadCoordinator(db, s.coordinator.id)).executionGeneration).toBe(1);
  });

  it("leaves an `errored` row WITH a live process alone — it is recovered through the live PTY", async () => {
    // An adapter can report `Errored` without its process exiting (a Codex auth
    // failure, a quota park). `deliverOrQueueToAgent` writes straight to that
    // live PTY and `tryAutoRespawn` refuses it; killing it here would drop an
    // in-flight turn and, for a quota park, discard the `retryNotBefore`
    // marker the scheduler's resume pass keys on.
    const s = await setupRestedConversation(db, {
      taskStatus: "running",
      coordinatorState: "errored",
    });
    const quotaResetAt = new Date("2026-07-01T00:00:00Z");
    await db
      .update(agents)
      .set({ pid: 4242, retryNotBefore: quotaResetAt })
      .where(eq(agents.id, s.coordinator.id));
    const coord = await loadCoordinator(db, s.coordinator.id);

    const result = await reopenConversationalTaskForAgent(db, s.taskId, coord, {
      userId: "u1",
      source: "user",
    });

    expect(result).toEqual({ reopened: false, respawned: false });
    expect(
      await readTaskStatus(
        db,
        must((await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0]).id,
      ),
    ).toBe("running");
    expect(executeSpawnWorker).not.toHaveBeenCalled();
    const fresh = await loadCoordinator(db, s.coordinator.id);
    expect(fresh.pid).toBe(4242);
    expect(fresh.retryNotBefore).toEqual(quotaResetAt);
    expect(
      vi.mocked(sendRuntimeCommand).mock.calls.filter(([, cmd]) => cmd.type === "StopAgent"),
    ).toHaveLength(0);
  });

  it("stops a stale `unknown` process before respawning, so the spawn clears the dup guard", async () => {
    // `unknown` with a non-null pid: the control plane lost track of the agent
    // but the runtime may still hold a handle, which would fail the spawn with
    // `agent already exists`.
    const s = await setupRestedConversation(db, { coordinatorState: "unknown" });
    await db.update(agents).set({ pid: 4242 }).where(eq(agents.id, s.coordinator.id));
    const coord = await loadCoordinator(db, s.coordinator.id);

    const result = await reopenConversationalTaskForAgent(db, s.taskId, coord, {
      userId: "u1",
      source: "user",
    });

    expect(result).toEqual({ reopened: true, respawned: true });
    const stopCommands = vi
      .mocked(sendRuntimeCommand)
      .mock.calls.filter(([, cmd]) => cmd.type === "StopAgent");
    expect(stopCommands).toHaveLength(1);
    expect(await runtimeWakeEffects(s.taskId)).toHaveLength(1);
    // sessionId survives the stop, so the CLI still resumes the conversation.
    expect((await loadCoordinator(db, s.coordinator.id)).sessionId).toBeNull();
  });

  it("serializes two open-conversation revives against the exact stopped process owner", async () => {
    const s = await setupRestedConversation(db, {
      taskStatus: "running",
      coordinatorState: "unknown",
    });
    const stopped = await loadCoordinator(db, s.coordinator.id);
    const results = await Promise.all([
      reopenConversationalTaskForAgent(db, s.taskId, stopped, { userId: "u1", source: "user" }),
      reopenConversationalTaskForAgent(db, s.taskId, stopped, { userId: "u1", source: "user" }),
    ]);
    expect(results.filter((result) => result.respawned)).toHaveLength(1);
    expect(executeSpawnWorker).toHaveBeenCalledOnce();
    const fresh = await loadCoordinator(db, s.coordinator.id);
    const launches = (
      await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))
    ).filter((effect) => effect.effectKind === "runtime_spawn" && effect.state !== "dead");
    expect(launches).toHaveLength(1);
    expect(launches[0]?.spawnIncarnationId).toBe(fresh.turnIncarnationId);
  });

  it("preserves an armed same-generation spawn when revival rereads its unknown owner", async () => {
    const s = await setupRestedConversation(db, {
      taskStatus: "running",
      coordinatorState: "unknown",
    });
    const stopped = await loadCoordinator(db, s.coordinator.id);
    expect(
      await reopenConversationalTaskForAgent(db, s.taskId, stopped, {
        userId: "u1",
        source: "user",
      }),
    ).toEqual({ reopened: false, respawned: true });
    const armed = await loadCoordinator(db, s.coordinator.id);
    expect(armed.pid).toBeNull();
    expect(armed.state).toBe("unknown");
    const before = (
      await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))
    ).filter((effect) => effect.effectKind === "runtime_spawn");
    expect(before).toHaveLength(1);
    expect(before[0]?.spawnIncarnationId).toBe(armed.turnIncarnationId);
    expect(
      await reopenConversationalTaskForAgent(db, s.taskId, armed, { userId: "u1", source: "user" }),
    ).toEqual({ reopened: false, respawned: false });
    expect((await loadCoordinator(db, s.coordinator.id)).turnIncarnationId).toBe(
      armed.turnIncarnationId,
    );
    expect(
      await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, must(before[0]).id)),
    ).toEqual(before);
    expect(executeSpawnWorker).toHaveBeenCalledOnce();
  });

  it("respawns a dead agent on a task that is already `running` (no flip, no event)", async () => {
    const s = await setupRestedConversation(db, {
      taskStatus: "running",
      coordinatorState: "errored",
    });
    const coord = await loadCoordinator(db, s.coordinator.id);

    const result = await reopenConversationalTaskForAgent(db, s.taskId, coord, {
      userId: "u1",
      source: "user",
    });

    expect(result).toEqual({ reopened: false, respawned: true });
    expect(executeSpawnWorker).toHaveBeenCalledOnce();
    const flips = (await db.select().from(events).where(eq(events.taskId, s.taskId))).filter(
      (e) => e.eventType === "UserUpdateTaskStatus",
    );
    expect(flips).toHaveLength(0);
  });

  it.each([
    "direct",
    "queued revive repair",
    "claimed-only revive repair",
    "coordinator role drift",
  ] as const)("revives an open target conversation with its preserved branch: %s", async (path) => {
    const s = await setupRestedConversation(db, {
      taskStatus: "running",
      coordinatorState: "errored",
      withGit: true,
    });
    await db.insert(projectMembers).values({
      id: ulid(),
      accountId: s.accountId,
      projectId: s.projectId,
      userId: s.userId,
      gitEmail: "conversation-creator@example.com",
      inDirectory: false,
    });
    const coord = await loadCoordinator(db, s.coordinator.id);
    if (!coord.runtimeId) throw new Error("Missing conversation runtime");
    await installVerifiedCodeTarget(db, s.taskId, { remoteHeadSha: "b".repeat(40), epoch: 3 });
    const session = registerStubRuntimeSocket(coord.runtimeId, HOST_RUNTIME_CAPABILITIES);
    await connectTestRuntime(db, coord.runtimeId, { session });
    if (path === "coordinator role drift") {
      await db
        .update(workflows)
        .set({ coordinatorRoleId: s.workerRoleId })
        .where(eq(workflows.id, s.workflowId));
      await db
        .update(agents)
        .set({ sessionId: null, promptSnapshot: null })
        .where(eq(agents.id, coord.id));
    }
    vi.mocked(executeSpawnWorker).mockImplementation(productionExecuteSpawnWorker);
    if (path === "queued revive repair" || path === "claimed-only revive repair") {
      await db.insert(pendingAgentInputs).values({
        id: ulid(),
        taskId: s.taskId,
        targetAgentId: coord.id,
        payload: "Continue on the target branch",
        kind: "review_notice",
        // The stopped incarnation's claim is the only demand: the start re-arms it.
        ...(path === "claimed-only revive repair" && {
          dispatchClaimedAt: new Date(),
          deliveryAttemptId: ulid(),
          sentSpawnIncarnationId: coord.turnIncarnationId,
        }),
      });
      await ensureQueuedInputOwner(db, { taskId: s.taskId, agentId: coord.id });
    } else {
      expect(
        await reopenConversationalTaskForAgent(db, s.taskId, coord, {
          userId: s.userId,
          source: "user",
        }),
      ).toEqual({ reopened: false, respawned: true });
    }
    const spawns = vi
      .mocked(sendRuntimeCommand)
      .mock.calls.filter(([, command]) => command.type === "SpawnAgent");
    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.[1]).toMatchObject({
      type: "SpawnAgent",
      gitConfig: {
        userEmail: "conversation-creator@example.com",
        worktree: {
          type: "Branch",
          branch: "b1",
          parentBranch: "main",
          preserveExistingBranch: true,
          refuseEviction: true,
        },
      },
    });
    const [effect] = await db
      .select()
      .from(taskEffects)
      .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_spawn")));
    expect(effect?.payload).toMatchObject({
      codeTargetLaunch: { mode: "preserve", branch: "b1", epoch: 3 },
      launch: { codeTargetLaunch: { mode: "preserve", epoch: 3 } },
    });
    expect(await loadCoordinator(db, coord.id)).toMatchObject({
      branchName: "b1",
      sessionId: path === "coordinator role drift" ? null : coord.sessionId,
    });
    expect(effect?.payload).toMatchObject({ launch: { jwtRole: "coordinator" } });
    if (path === "coordinator role drift")
      expect(buildCoordinatorInitialPrompt).toHaveBeenCalledOnce();
    expect((await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]).toMatchObject({
      codeTargetEpoch: 3,
      codeTargetRemoteHeadSha: "b".repeat(40),
      codeTargetAdoptFromSha: null,
    });
    expect(
      (await db.select().from(events).where(eq(events.taskId, s.taskId))).filter(
        (event) => event.eventType === "TaskReopened",
      ),
    ).toEqual([]);
  });

  it("refuses open target conversation revival on repository mismatch before claiming a process", async () => {
    const s = await setupRestedConversation(db, {
      taskStatus: "running",
      coordinatorState: "errored",
      withGit: true,
    });
    const coord = await loadCoordinator(db, s.coordinator.id);
    if (!coord.runtimeId) throw new Error("Missing conversation runtime");
    const target = await installVerifiedCodeTarget(db, s.taskId);
    const capabilities = HOST_RUNTIME_CAPABILITIES;
    const session = registerStubRuntimeSocket(coord.runtimeId, capabilities);
    await connectTestRuntime(db, coord.runtimeId, { session });
    await db
      .update(tasks)
      .set({
        codeTarget: {
          ...target,
          repository: {
            ...target.repository,
            repoUrl: "https://github.com/other/repository.git",
          },
        },
      })
      .where(eq(tasks.id, s.taskId));
    await expect(
      reopenConversationalTaskForAgent(db, s.taskId, coord, { userId: s.userId, source: "user" }),
    ).rejects.toThrow(
      "The code target checkout is unavailable: Task repository or base branch is unavailable",
    );
    expect(executeSpawnWorker).not.toHaveBeenCalled();
    expect(await loadCoordinator(db, coord.id)).toMatchObject({
      state: "errored",
      executionGeneration: coord.executionGeneration,
      turnIncarnationId: coord.turnIncarnationId,
    });
  });

  it("keeps a dead agent whose repository lost its connection errored with the marker", async () => {
    const s = await setupRestedConversation(db, {
      taskStatus: "running",
      coordinatorState: "errored",
    });
    const refusal = new RepoNotReadyError("p", [
      { code: "no_credential", message: NO_CREDENTIAL_MESSAGE },
    ]);
    vi.mocked(executeSpawnWorker).mockRejectedValueOnce(refusal);
    const coord = await loadCoordinator(db, s.coordinator.id);

    await expect(
      reopenConversationalTaskForAgent(db, s.taskId, coord, { userId: "u1", source: "user" }),
    ).rejects.toThrow(NO_CREDENTIAL_MESSAGE);
    expect(await loadCoordinator(db, s.coordinator.id)).toMatchObject({
      state: "errored",
      errorType: "repo_not_ready",
      lastErrorMessage: NO_CREDENTIAL_MESSAGE,
    });
  });

  it("returns a typed runtime spawn rejection without exposing arbitrary spawn diagnostics", async () => {
    const s = await setupRestedConversation(db, {
      taskStatus: "running",
      coordinatorState: "errored",
    });
    const failure = new CommandAckRejectedError("spawn", "ENOENT: /workspace/agent");
    vi.mocked(executeSpawnWorker).mockRejectedValueOnce(failure);
    const coord = await loadCoordinator(db, s.coordinator.id);
    await expect(
      reopenConversationalTaskForAgent(db, s.taskId, coord, { userId: "u1", source: "user" }),
    ).rejects.toMatchObject({ message: failure.message, failure: true, cause: failure });
    const failures = (await db.select().from(events).where(eq(events.taskId, s.taskId))).filter(
      (event) => event.eventType === "SpawnFailed",
    );
    expect(failures[0]?.payload).toMatchObject({ error: failure.message });
    const [effect] = await db
      .select()
      .from(taskEffects)
      .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_spawn")));
    if (!effect?.spawnIncarnationId) throw new Error("missing spawn effect");
    const payload = z.object({ requestId: z.string().min(1) }).parse(effect.payload);
    expect(effect.result).toEqual({ typedRuntimeFailure: { message: failure.message } });
    const call = must(vi.mocked(executeSpawnWorker).mock.calls[0]);
    const calls = vi.mocked(executeSpawnWorker).mock.calls.length;
    await expect(
      executeDurableSpawn({
        ...call[0],
        runtimeCommandId: wireCommandId(payload.requestId),
        spawnIncarnationId: effect.spawnIncarnationId,
      }),
    ).rejects.toMatchObject({
      message: failure.message,
      failure: true,
      safePublicMessage: failure.message,
    });
    expect(executeSpawnWorker).toHaveBeenCalledTimes(calls);
    await db
      .update(taskEffects)
      .set({ result: null, lastError: "private historical runtime diagnostic" })
      .where(eq(taskEffects.id, effect.id));
    const unmarkedFailure = await executeDurableSpawn({
      ...call[0],
      runtimeCommandId: wireCommandId(payload.requestId),
      spawnIncarnationId: effect.spawnIncarnationId,
    }).catch((error: Error) => error);
    expect(publicErrorMessage(unmarkedFailure)).toBe("Internal server error");
    expect(executeSpawnWorker).toHaveBeenCalledTimes(calls);
  });

  it("masks an unexpected durable spawn failure in the reply and event", async () => {
    const s = await setupRestedConversation(db, {
      taskStatus: "running",
      coordinatorState: "errored",
    });
    vi.mocked(executeSpawnWorker).mockRejectedValueOnce(
      new Error("Failed query: select private_spawn_credentials from agents"),
    );
    const coord = await loadCoordinator(db, s.coordinator.id);
    await expect(
      reopenConversationalTaskForAgent(db, s.taskId, coord, { userId: "u1", source: "user" }),
    ).rejects.toMatchObject({ message: "Internal server error", failure: true });
    const failures = (await db.select().from(events).where(eq(events.taskId, s.taskId))).filter(
      (event) => event.eventType === "SpawnFailed",
    );
    expect(failures).toHaveLength(1);
    expect(failures[0]?.payload).toMatchObject({ error: "Internal server error" });
  });

  it("routes a successful worker-directed follow-up through the coordinator owner", async () => {
    const s = await scaffoldTask(db, {
      withWorker: true,
      taskStatus: "running",
      coordinatorState: "unknown",
      workerState: "unknown",
    });
    const { runtimeId } = await createTestRuntime(db, {
      accountId: s.accountId,
    });
    await db
      .update(runtimes)
      .set({
        status: "connected",
        availableAdapters: [
          { id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
        ],
      })
      .where(eq(runtimes.id, runtimeId));
    await connectTestRuntime(db, runtimeId);
    await db
      .update(agents)
      .set({ runtimeId, agentConfig: { type: "claude", model: "sonnet" } })
      .where(eq(agents.taskId, s.taskId));
    await updateTaskPolicy(db, s.taskId, {
      runtimeId,
      kind: "collab",
      deliveryCode: "not_required",
      origin: "channel",
    });
    const beforeClose = await resolveTaskState(db, s.taskId);
    const [beforeCloseRow] = await db
      .select({ head: taskStates.lastLifecycleEventId })
      .from(taskStates)
      .where(eq(taskStates.taskId, s.taskId));
    if (!beforeClose || !beforeCloseRow?.head) throw new Error("task lifecycle missing");
    const closed = await db.transaction((tx) =>
      appendAndProjectTaskLifecycle(tx, {
        taskId: s.taskId,
        dedupeKey: `test:worker-conversation-closed:${s.taskId}`,
        previousLifecycleEventId: beforeCloseRow.head,
        source: "system",
        payload: { type: "TaskCompleted", cycle: beforeClose.cycle, cause: "conversation" },
      }),
    );
    const workerId = must(s.worker).id;
    const worker = await loadCoordinator(db, workerId);
    const state = await resolveTaskState(db, s.taskId);
    if (state?.phase !== "closed" || !worker.runtimeId) throw new Error("worker owner missing");
    await db.insert(taskEffects).values({
      id: ulid(),
      originKey: `lifecycle:${closed.event.id}`,
      taskId: s.taskId,
      effectKind: "runtime_stop",
      target: String(worker.id),
      state: "succeeded",
      runtimeId: worker.runtimeId,
      agentId: String(worker.id),
      executionGeneration: worker.executionGeneration,
      spawnIncarnationId: worker.turnIncarnationId,
      originCycle: state.cycle,
      payload: { reason: "successful conversation closure", keepWorktree: true },
    });
    const coordinator = await loadCoordinator(db, s.coordinator.id);
    await db.insert(taskEffects).values({
      id: ulid(),
      originKey: `lifecycle:${closed.event.id}`,
      taskId: s.taskId,
      effectKind: "runtime_stop",
      target: String(coordinator.id),
      state: "succeeded",
      runtimeId: coordinator.runtimeId,
      agentId: String(coordinator.id),
      executionGeneration: coordinator.executionGeneration,
      spawnIncarnationId: coordinator.turnIncarnationId,
      originCycle: state.cycle,
      payload: { reason: "successful conversation closure", keepWorktree: true },
    });
    await insertExactExitFact(db, s.taskId, worker);
    await insertExactExitFact(db, s.taskId, coordinator);

    const result = await reopenConversationalTaskForAgent(db, s.taskId, worker, {
      userId: "u1",
      source: "user",
    });

    expect(result).toEqual({ reopened: true, respawned: true });
    expect(await runtimeWakeEffects(s.taskId)).toHaveLength(1);
    expect(executeSpawnWorker).not.toHaveBeenCalled();
  });

  it("refuses an agent belonging to another task (the JWT it mints names this one)", async () => {
    const mine = await setupRestedConversation(db);
    const other = await setupRestedConversation(db);
    const otherCoord = await loadCoordinator(db, other.coordinator.id);

    const result = await reopenConversationalTaskForAgent(db, mine.taskId, otherCoord, {
      userId: "u1",
      source: "user",
    });

    expect(result).toEqual({ reopened: false, respawned: false });
    expect(executeSpawnWorker).not.toHaveBeenCalled();
    expect(
      await readTaskStatus(
        db,
        must((await db.select().from(tasks).where(eq(tasks.id, mine.taskId)).limit(1))[0]).id,
      ),
    ).toBe("completed");
  });

  it("refuses a FINITE task (that one belongs to reopenCompletedTaskForAgent)", async () => {
    const s = await setupRestedConversation(db, { closureCause: "user" });
    await updateTaskPolicy(db, s.taskId, { kind: "regular" });
    const coord = await loadCoordinator(db, s.coordinator.id);

    const result = await reopenConversationalTaskForAgent(db, s.taskId, coord, {
      userId: "u1",
      source: "user",
    });

    expect(result).toEqual({ reopened: false, respawned: false });
    expect(executeSpawnWorker).not.toHaveBeenCalled();
    expect(
      await readTaskStatus(
        db,
        must((await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0]).id,
      ),
    ).toBe("completed");
  });

  it("W4b — wakes a DORMANCY-PARKED conversation out of released `review`", async () => {
    // What the sweep leaves behind: released `review`, a live cycle anchor, and
    // an `unknown` agent stopped with `keepWorktree`. Before W4b this status was
    // refused outright and the thread was stranded — the sweep only ever selects
    // `running`, so nothing else would have moved it again.
    const s = await setupRestedConversation(db);
    await db
      .update(tasks)
      .set({ dormancyStartedAt: new Date("2026-05-01T10:00:00Z") })
      .where(eq(tasks.id, s.taskId));
    await db
      .update(taskStates)
      .set({
        phase: "assess",
        outcome: null,
        closureCause: null,
        finishedAt: null,
        assessMode: "dormant",
      })
      .where(eq(taskStates.taskId, s.taskId));
    await db
      .update(agents)
      .set({ intentionalStopAt: new Date("2026-05-01T10:00:00Z"), stopReason: "dormancy_park" })
      .where(eq(agents.id, s.coordinator.id));
    const coord = await loadCoordinator(db, s.coordinator.id);

    const result = await reopenConversationalTaskForAgent(db, s.taskId, coord, {
      userId: "u1",
      source: "user",
    });

    expect(result).toEqual({ reopened: false, respawned: true });
    const task = must((await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0]);
    expect(await readTaskStatus(db, task.id)).toBe("review");
    // The rest cycle is abandoned, so the sweep cannot resume against a woken
    // task and re-park it mid-reply.
    expect(task.dormancyStartedAt).toEqual(new Date("2026-05-01T10:00:00Z"));
    // Still no branch, and still no re-announcement of "ready for review".
    expect(task.ciGreenNotifiedAt).toEqual(CI_NOTIFIED_AT);
    const fresh = await loadCoordinator(db, s.coordinator.id);
    expect(fresh.branchName).not.toContain("followup");
    // The park's deliberate-stop marker is consumed, so `resumeInterruptedAgents`
    // is not left holding a stale veto on the now-live agent.
    expect(fresh.intentionalStopAt).toBeNull();
    expect(fresh.stopReason).toBeNull();
    expect(vi.mocked(executeSpawnWorker).mock.calls[0]?.[0].gitConfig ?? null).toBeNull();

    const flips = (await db.select().from(events).where(eq(events.taskId, s.taskId))).filter(
      (e) => e.eventType === "UserUpdateTaskStatus",
    );
    expect(flips).toHaveLength(0);
  });

  it("refuses a cancelled/failed conversation", async () => {
    const s = await setupRestedConversation(db, { taskStatus: "cancelled" });
    const coord = await loadCoordinator(db, s.coordinator.id);

    const result = await reopenConversationalTaskForAgent(db, s.taskId, coord, {
      userId: "u1",
      source: "user",
    });

    expect(result).toEqual({ reopened: false, respawned: false });
    expect(executeSpawnWorker).not.toHaveBeenCalled();
  });
});

describe("maybeReopenCoordinatorForFollowup routes conversational tasks", () => {
  it("wakes the task via the branch-less path and reports no branch follow-up", async () => {
    const s = await setupRestedConversation(db);
    const task = must((await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0]);
    const coord = await loadCoordinator(db, s.coordinator.id);

    const result = await maybeReopenCoordinatorForFollowup(db, task, { id: s.projectId }, coord, {
      userId: "u1",
      source: "user",
    });

    expect(result).toMatchObject({ outcome: "reopened", newBranch: "" });
    expect(
      await readTaskStatus(
        db,
        must((await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0]).id,
      ),
    ).toBe("running");
    expect(await runtimeWakeEffects(s.taskId)).toHaveLength(1);
    expect(executeSpawnWorker).not.toHaveBeenCalled();
    expect((await loadCoordinator(db, s.coordinator.id)).branchName).toBe(coord.branchName);
  });
});

describe("finite goal-child follow-up", () => {
  it("reopens a closed child through its fresh wake without changing the local parent namespace", async () => {
    const s = await setupRestedConversation(db, { closureCause: "user", withGit: true });
    const { createTaskWithLifecycle } = await import("@/server/task-state/create");
    const { withTaskExecutionPolicy } = await import("@/lib/task-policy");
    const goalId = ulid();
    const goalieBranch = `unc/local-goalie-${goalId}/coordinator`;
    await createTaskWithLifecycle(db, {
      commandId: `followup-local-goal:${goalId}`,
      ingress: "browser",
      task: withTaskExecutionPolicy({
        id: goalId,
        projectId: s.projectId,
        number: s.taskNumber + 1,
        slug: "local-goalie",
        title: "Local goalie",
        content: "Local goalie",
        kind: "goal",
        createdBy: s.userId,
      }),
      receipt: { scope: "project", scopeId: s.projectId },
    });
    await updateTaskPolicy(db, s.taskId, {
      kind: "regular",
      deliveryCode: "required",
      resultRequirement: "required",
      goalTaskId: goalId,
      baseBranch: goalieBranch,
    });
    vi.mocked(executeSpawnWorker).mockImplementation(productionExecuteSpawnWorker);
    const coordinator = await loadCoordinator(db, s.coordinator.id);
    const result = await reopenCompletedTaskForAgent(db, s.taskId, coordinator, {
      userId: s.userId,
      source: "user",
    });
    expect(result.reopened).toBe(true);
    expect(result.newBranch).not.toBe(coordinator.branchName);
    const wake = must((await runtimeWakeEffects(s.taskId))[0]);
    expect(wake.payload).toMatchObject({ freshBranch: true });
    const { runEffectSweep } = await import("@/server/task-state/effects/dispatcher");
    await runEffectSweep(db, { effectIds: [wake.id] });
    const spawn = vi
      .mocked(sendRuntimeCommand)
      .mock.calls.find(([, command]) => command.type === "SpawnAgent")?.[1];
    if (spawn?.type !== "SpawnAgent") throw new Error("Expected follow-up SpawnAgent");
    expect(spawn.gitConfig?.worktree).toMatchObject({
      type: "Branch",
      branch: result.newBranch,
      parentBranch: goalieBranch,
      localStartPoint: true,
    });
    expect(spawn.gitConfig?.worktree).not.toHaveProperty("preserveExistingBranch");
    expect(await readTaskStatus(db, s.taskId)).toBe("running");
  });
});

describe("reopenCompletedTaskForAgent refuses conversational tasks", () => {
  it("mints no branch and spawns nothing", async () => {
    const s = await setupRestedConversation(db);
    const coord = await loadCoordinator(db, s.coordinator.id);

    const result = await reopenCompletedTaskForAgent(db, s.taskId, coord, {
      userId: "u1",
      source: "user",
    });

    expect(result.reopened).toBe(false);
    expect(result.newBranch).toBeUndefined();
    expect(executeSpawnWorker).not.toHaveBeenCalled();
    // Untouched: still completed, still on its original branch.
    const task = must((await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0]);
    expect(await readTaskStatus(db, task.id)).toBe("completed");
    expect((await loadCoordinator(db, s.coordinator.id)).branchName).toBe(coord.branchName);
  });
});

import { registerStubRuntimeSocket } from "@/server/runtime/connection";
import { HOST_RUNTIME_CAPABILITIES } from "@/server/runtime/protocol";
import { ensureQueuedInputOwner } from "@/server/engine/spawn-repair";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { deferredPostCommitWork } from "@/server/task-state/effects/deferred-dispatch";
import {
  CodeTargetRepositoryMismatchError,
  readCodeTargetRecoveryClosedOwner,
} from "@/server/engine/code-target-launch";
import { defaultProjectRemote, retireProjectRemote } from "@/server/git/project-remotes";
import { seedProjectGitToken } from "../helpers/secrets";
import { legacyOriginId } from "@/server/git/legacy-authority";
import { repositoryCoordinates } from "@/server/git/repo-url";
import {
  recoverSuccessfulFollowupInput,
  sweepSuccessfulFollowupInputs,
} from "@/server/engine/followup-repair";

describe("trigger-head recovery Archive and human follow-up", () => {
  async function queueForgeAssignment(
    taskId: string,
    agentId: number,
    executionGeneration: number,
  ) {
    const pendingId = crypto.randomUUID();
    const notificationId = `first-start-assignment:${taskId}:routing-start:${taskId}`;
    const payload = "Initial Forge assignment";
    await db
      .update(tasks)
      .set({
        initialAssignmentHandedOffAt: null,
        integrationProvenance: {
          forgeAssignment: {
            pendingId,
            agentId,
            executionGeneration,
            notificationId,
            payload,
            documentManifest: [],
          },
        },
      })
      .where(eq(tasks.id, taskId));
    const [row] = await db
      .insert(pendingAgentInputs)
      .values({
        id: pendingId,
        taskId,
        targetAgentId: agentId,
        notificationId,
        payload,
        kind: "task_assignment",
        refId: "initial-task-assignment",
        documentManifest: [],
        dispatchGuard: {
          kind: "forge_assignment",
          deliveryId: crypto.randomUUID(),
          executionGeneration,
        },
      })
      .returning();
    return must(row);
  }

  it("fails a refused initial Forge assignment for the current execution", async () => {
    const { retireUnsent } = await import("@/server/engine/input-transport");
    const s = await setupRestedConversation(db, { taskStatus: "running", withGit: true });
    const coordinator = await loadCoordinator(db, s.coordinator.id);
    const row = await queueForgeAssignment(
      s.taskId,
      coordinator.id,
      coordinator.executionGeneration,
    );
    await deferredPostCommitWork.run([], () => db.transaction((tx) => retireUnsent(tx, row)));
    expect(await resolveTaskState(db, s.taskId)).toMatchObject({
      phase: "closed",
      outcome: "error",
      cycle: 1,
    });
    expect(
      await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, row.id)),
    ).toEqual([]);
  });

  it.each([
    ["pinned alias", "pinned", "alias", true],
    ["pinned same-path replacement", "pinned", "different ID", false],
    ["migrated target without an ID", "migrated", "missing ID", true],
    ["migrated target without frozen proof", "migrated", "missing proof", false],
  ] as const)(
    "checks repository authority before a closed PR follow-up: %s",
    async (_case, lane, evidence, accepted) => {
      const s = await setupRestedConversation(db, { withGit: true });
      const target = await installVerifiedCodeTarget(db, s.taskId);
      const owner = FIXTURE_GIT_ROUTE.verifiedOwner;
      const coordinator = await loadCoordinator(db, s.coordinator.id);
      if (!coordinator.runtimeId) throw new Error("Missing conversation runtime");
      const session = registerStubRuntimeSocket(coordinator.runtimeId, HOST_RUNTIME_CAPABILITIES);
      await connectTestRuntime(db, coordinator.runtimeId, { session });
      const attached = await defaultProjectRemote(db, s);
      if (!attached) throw new Error("Missing fixture attachment");
      const remoteId = lane === "migrated" ? legacyOriginId(s) : attached.id;
      if (lane === "migrated") {
        await db.transaction((tx) => retireProjectRemote(tx, attached, "retiring"));
        await db.transaction((tx) => retireProjectRemote(tx, attached, "retired"));
        await db.insert(projectGitRemotes).values({
          id: remoteId,
          accountId: s.accountId,
          projectId: s.projectId,
          name: "historical-origin",
          ...repositoryCoordinates(FIXTURE_GIT_ROUTE.repoUrl),
          forgeRepoId: owner.repositoryId,
          defaultBranch: "main",
          state: "attached",
          isDefault: true,
        });
        await seedProjectGitToken(db, s);
      }
      if (evidence === "missing proof") {
        const snapshot = coordinator.executionRepo;
        if (snapshot?.kind !== "git") throw new Error("Missing fixture checkout");
        await db
          .update(agents)
          .set({ executionRepo: { ...snapshot, verifiedOwner: undefined } })
          .where(eq(agents.id, coordinator.id));
      }
      await db
        .update(tasks)
        .set({
          remoteId,
          codeTarget: {
            ...target,
            repository: {
              ...target.repository,
              repoUrl:
                evidence === "alias" ? "https://github.com/O/R.git" : target.repository.repoUrl,
              forgeRepoId:
                evidence === "different ID"
                  ? "456"
                  : lane === "migrated"
                    ? null
                    : owner.repositoryId,
            },
          },
        })
        .where(eq(tasks.id, s.taskId));

      const closed = await resolveTaskState(db, s.taskId);
      expect(closed).toMatchObject({ phase: "closed", cycle: 1, outcome: "success" });
      const before = await loadCoordinator(db, coordinator.id);
      const followup = async () =>
        reopenCompletedTaskForAgent(db, s.taskId, await loadCoordinator(db, coordinator.id), {
          source: "user",
          userId: s.userId,
        });

      if (accepted) {
        await expect(followup()).resolves.toMatchObject({
          outcome: "reopened",
          newBranch: target.branch,
        });
        await expect(followup()).resolves.toMatchObject({
          outcome: "already_open",
          newBranch: target.branch,
        });
      } else {
        await expect(followup()).rejects.toThrow(CodeTargetRepositoryMismatchError);
        expect(await resolveTaskState(db, s.taskId)).toEqual(closed);
        expect(await loadCoordinator(db, coordinator.id)).toEqual(before);
      }

      const wakes = await runtimeWakeEffects(s.taskId);
      expect(wakes).toHaveLength(accepted ? 1 : 0);
      if (accepted)
        expect(wakes[0]?.payload).toMatchObject({
          reason: "code_target_reopen",
          codeTargetLaunch: { mode: "adopt", branch: target.branch, epoch: 4 },
        });
      const reopened = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "TaskReopened")));
      expect(reopened).toHaveLength(accepted ? 1 : 0);
      const [after] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      expect(after).toMatchObject({
        remoteId,
        codeTargetEpoch: accepted ? 4 : 3,
        codeTargetAdoptFromSha: accepted ? target.initialHeadSha : null,
      });
      if (!accepted) {
        expect(executeSpawnWorker).not.toHaveBeenCalled();
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    "recovery cancellation",
    "initial refusal recovery cancellation",
    "initial refusal recovery cancellation with a stale Forge assignment",
    "initial refusal recovery cancellation pending cleanup sweep",
    "recovery cancellation pending cleanup",
    "recovery cancellation pending cleanup sweep",
    "finite recovery cancellation pending cleanup",
    "successful conversation closure",
  ] as const)(
    "adopts the target branch for a human recovery or successful follow-up after %s",
    async (closure) => {
      const recovery = closure !== "successful conversation closure";
      const initialRefusal = closure.startsWith("initial refusal");
      const pendingCleanup = closure.includes("pending cleanup");
      const finite = closure === "finite recovery cancellation pending cleanup";
      const sweepRepair = closure.endsWith("pending cleanup sweep");
      const expectedAdoptSha = (initialRefusal ? "a" : "b").repeat(40);
      const s = await setupRestedConversation(db, {
        taskStatus: recovery ? "running" : "completed",
        withGit: true,
      });
      if (finite)
        await updateTaskPolicy(db, s.taskId, { kind: "regular", deliveryCode: "not_required" });
      const coordinator = await loadCoordinator(db, s.coordinator.id);
      const runtimeId = coordinator.runtimeId;
      if (!runtimeId) throw new Error("Missing conversation runtime");
      registerStubRuntimeSocket(runtimeId, HOST_RUNTIME_CAPABILITIES);
      await installVerifiedCodeTarget(db, s.taskId, {
        refusedAt: recovery && !initialRefusal ? new Date() : null,
        remoteHeadSha: initialRefusal ? null : "b".repeat(40),
        epoch: 3,
      });
      if (initialRefusal) {
        await db.transaction((tx) =>
          appendAndProjectAgentLifecycle(tx, {
            taskId: s.taskId,
            agentId: coordinator.id,
            previousLifecycleEventId: coordinator.lastLifecycleEventId,
            dedupeKey: `initial-refusal:${s.taskId}`,
            source: "runtime",
            payload: {
              type: "AgentLifecycleSpawnFailed",
              agentId: coordinator.id,
              runtimeId,
              executionGeneration: coordinator.executionGeneration,
              spawnIncarnationId: coordinator.turnIncarnationId,
              error: "ExpectedRemoteRefMoved: remote moved before initial checkout",
            },
          }),
        );
        await db
          .update(agents)
          .set({ errorType: "code_target_spawn_refused" })
          .where(eq(agents.id, coordinator.id));
      }
      const stale =
        closure === "initial refusal recovery cancellation with a stale Forge assignment"
          ? await queueForgeAssignment(s.taskId, coordinator.id, coordinator.executionGeneration)
          : null;
      if (stale) {
        // Browser Archive commits before the scheduler disposes of the initial assignment.
        const { runGuardedTerminalCommand } = await import("@/server/task-state/terminal-writers");
        await deferredPostCommitWork.run([], () =>
          runGuardedTerminalCommand(db, {
            taskId: s.taskId,
            participantUserId: s.userId,
            commandId: `archive:${s.taskId}`,
            ingress: "browser",
            actionOwner: { ownerKind: "task", ownerId: null },
            proposal: {
              type: "close",
              fromPhase: "execute",
              closure: { outcome: "abandoned", cause: "user" },
            },
          }),
        );
      } else if (recovery) {
        const state = await resolveTaskState(db, s.taskId);
        if (!state) throw new Error("Missing recovery state");
        await deferredPostCommitWork.run([], () =>
          claimTaskCloseTransition(db, s.taskId, {
            status: "cancelled",
            cause: "user",
            ingress: "browser",
            commandId: `archive:${s.taskId}`,
            expectedRevision: state.revision,
            eagerDevNotification: false,
          }),
        );
      }
      if (recovery && !pendingCleanup) {
        await db
          .update(taskEffects)
          .set({ state: "succeeded" })
          .where(eq(taskEffects.taskId, s.taskId));
        if (initialRefusal) {
          // Cleanup parks a refused checkout without a process-exit receipt.
          await db.update(agents).set({ state: "unknown" }).where(eq(agents.id, coordinator.id));
        } else await insertExactExitFact(db, s.taskId, coordinator);
      }
      const closed = await resolveTaskState(db, s.taskId);
      expect(closed?.availableActions.some((action) => action.kind === "follow_up")).toBe(true);
      const terminal = (await db.select().from(events).where(eq(events.taskId, s.taskId))).find(
        (event) => event.eventType === (recovery ? "TaskCancelled" : "TaskCompleted"),
      );
      const userText = "Continue work on the existing PR branch.";
      const covering = await seedCoveringUserChat(db, s.taskId, userText);
      const [coveringEvent] = await db.select().from(events).where(eq(events.id, covering));
      if (coveringEvent?.payload.type !== "UserChat") throw new Error("Missing follow-up chat");
      await db
        .update(events)
        .set({
          payload: {
            ...coveringEvent.payload,
            userId: s.userId,
            followupIntent: { kind: "closed_success_followup", cycle: 1 },
          },
        })
        .where(eq(events.id, covering));
      if (!initialRefusal)
        await db.insert(artifacts).values({
          seq: 1,
          id: ulid(),
          taskId: s.taskId,
          projectId: s.projectId,
          type: "pr",
          title: "Existing PR",
          prNumber: 42,
          prUrl: "https://github.com/o/r/pull/42",
          refData: {
            repository: {
              provider: "github",
              host: "github.com",
              forgeRepoId: FIXTURE_GIT_ROUTE.verifiedOwner.repositoryId,
            },
          },
        });
      const task = must((await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]);
      expect(task).toMatchObject({
        kind: finite ? "regular" : "collab",
        executionPolicy: { retention: finite ? "standard" : "conversation" },
      });
      const notificationId = pendingCleanup
        ? `successful-followup-chat:${covering}`
        : `target-followup:${covering}`;
      const pendingUserChat = {
        id: pendingCleanup ? notificationId : ulid(),
        notificationId,
        triggeringEventId: covering,
        userText,
        defaultBranch: "main",
      };
      if (pendingCleanup) {
        expect(
          await maybeReopenCoordinatorForFollowup(
            db,
            task,
            { id: s.projectId },
            await loadCoordinator(db, s.coordinator.id),
            { userId: s.userId, source: "user", pendingUserChat },
          ),
        ).toMatchObject({ outcome: "blocked_pending_disposition" });
        for (const [source, cycle] of [
          ["user", 0],
          ["system", 1],
        ] as const) {
          await db
            .update(events)
            .set({
              source,
              payload: {
                ...coveringEvent.payload,
                userId: s.userId,
                followupIntent: { kind: "closed_success_followup", cycle },
              },
            })
            .where(eq(events.id, covering));
          expect(await recoverSuccessfulFollowupInput(db, covering)).toBe("refused");
        }
        await db
          .update(events)
          .set({
            source: "user",
            payload: {
              ...coveringEvent.payload,
              userId: s.userId,
              followupIntent: { kind: "closed_success_followup", cycle: 1 },
            },
          })
          .where(eq(events.id, covering));
        expect(await recoverSuccessfulFollowupInput(db, covering)).toBe(
          "retryable_pending_disposition",
        );
        expect(await runtimeWakeEffects(s.taskId)).toEqual([]);
        await db
          .update(taskEffects)
          .set({ state: "succeeded" })
          .where(eq(taskEffects.taskId, s.taskId));
        if (initialRefusal) {
          // Cleanup parks a refused checkout without a process-exit receipt.
          await db.update(agents).set({ state: "unknown" }).where(eq(agents.id, coordinator.id));
        } else await insertExactExitFact(db, s.taskId, coordinator);
        if (sweepRepair) {
          await sweepSuccessfulFollowupInputs(db);
          expect(await recoverSuccessfulFollowupInput(db, covering)).toBe("already_converged");
        } else {
          expect(await recoverSuccessfulFollowupInput(db, covering)).toBe("recovered");
        }
        expect(
          (await db.select().from(events).where(eq(events.id, covering)))[0]
            ?.followupInputEnqueuedAt,
        ).not.toBeNull();
      }
      if (initialRefusal && !pendingCleanup) {
        const failure = must(
          (
            await db
              .select()
              .from(events)
              .where(
                and(eq(events.taskId, s.taskId), eq(events.eventType, "AgentLifecycleSpawnFailed")),
              )
          )[0],
        );
        if (failure.payload.type !== "AgentLifecycleSpawnFailed")
          throw new Error("Missing initial refusal");
        for (const mismatch of [
          { runtimeId: ulid() },
          { executionGeneration: coordinator.executionGeneration + 1 },
          { spawnIncarnationId: crypto.randomUUID() },
          { streamObsoleteReason: "superseded runtime stream" },
        ]) {
          await db
            .update(events)
            .set({ payload: { ...failure.payload, ...mismatch } })
            .where(eq(events.id, failure.id));
          expect(
            await maybeReopenCoordinatorForFollowup(
              db,
              task,
              { id: s.projectId },
              await loadCoordinator(db, s.coordinator.id),
              { userId: s.userId, source: "user", pendingUserChat },
            ),
          ).toMatchObject({ outcome: "blocked_pending_disposition" });
          expect(await runtimeWakeEffects(s.taskId)).toEqual([]);
        }
        await db.update(events).set({ payload: failure.payload }).where(eq(events.id, failure.id));
      }
      const result = await maybeReopenCoordinatorForFollowup(
        db,
        task,
        { id: s.projectId },
        await loadCoordinator(db, s.coordinator.id),
        { userId: s.userId, source: "user", pendingUserChat },
      );
      expect(result).toMatchObject({
        outcome: pendingCleanup ? "already_open" : "reopened",
        newBranch: "b1",
      });
      if (stale) {
        const { blockedByEarlierInput, retireUnsent } =
          await import("@/server/engine/input-transport");
        const deliveryId = crypto.randomUUID();
        const successor = {
          ...stale,
          id: crypto.randomUUID(),
          kind: "integration_delivery",
          integrationDeliveryId: deliveryId,
          notificationId: "integration:" + deliveryId,
          dispatchGuard: {
            kind: "integration_input",
            staged: true,
            deliveryId,
            slotId: crypto.randomUUID(),
          },
        } satisfies typeof stale;
        const blocked = () => db.transaction((tx) => blockedByEarlierInput(tx, successor));
        expect(
          await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, stale.id)),
        ).toHaveLength(1);
        expect(await blocked()).toBe(true);
        await deferredPostCommitWork.run([], () => db.transaction((tx) => retireUnsent(tx, stale)));
        expect(await blocked()).toBe(false);
        const [recovered] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
        expect(recovered?.initialAssignmentHandedOffAt).toBeNull();
        expect(recovered?.integrationProvenance?.forgeAssignment).toMatchObject({
          pendingId: stale.id,
          refused: true,
        });
        expect(await resolveTaskState(db, s.taskId)).toMatchObject({
          phase: "execute",
          cycle: 2,
          outcome: null,
        });
        expect(
          await db
            .select()
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, s.taskId),
                eq(taskEffects.originCycle, 2),
                eq(taskEffects.effectKind, "worktree_cleanup"),
              ),
            ),
        ).toEqual([]);
      }
      expect(await readTaskStatus(db, s.taskId)).toBe("running");
      const wakes = await runtimeWakeEffects(s.taskId);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]?.payload).toMatchObject({
        reason: "code_target_reopen",
        codeTargetLaunch: {
          mode: "adopt",
          branch: "b1",
          adoptLocalExpectedSha: expectedAdoptSha,
          epoch: 4,
        },
      });
      expect(wakes[0]?.payload).not.toHaveProperty("freshBranch");
      expect((await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]).toMatchObject({
        codeTargetEpoch: 4,
        codeTargetAdoptFromSha: expectedAdoptSha,
      });
      const reopened = (await db.select().from(events).where(eq(events.taskId, s.taskId))).filter(
        (event) => event.eventType === "TaskReopened",
      );
      expect(reopened).toHaveLength(1);
      expect(reopened[0]?.payload).toMatchObject({ previousCycle: 1, cycle: 2 });
      if (recovery)
        expect(reopened[0]?.payload).toMatchObject({
          codeTargetRecoveryClosedEventId: terminal?.id,
        });
      else expect(reopened[0]?.payload).not.toHaveProperty("codeTargetRecoveryClosedEventId");
      expect(await loadCoordinator(db, s.coordinator.id)).toMatchObject({
        branchName: "b1",
        executionGeneration: coordinator.executionGeneration + 1,
        sessionId: coordinator.sessionId,
      });
      const inputs = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, s.taskId));
      expect(inputs).toHaveLength(1);
      expect(inputs[0]).toMatchObject({ id: pendingUserChat.id, targetAgentId: s.coordinator.id });
      expect(inputs[0]?.payload).toContain(userText);
      expect(inputs[0]?.payload).toContain("retained PR branch `b1` at its current remote head");
      expect(inputs[0]?.payload).not.toContain("was merged");
      expect(inputs[0]?.payload).not.toContain("cut from");
      if (!initialRefusal) expect(inputs[0]?.payload).toContain("https://github.com/o/r/pull/42");
      expect(executeSpawnWorker).not.toHaveBeenCalled();
      const replay = await maybeReopenCoordinatorForFollowup(
        db,
        task,
        { id: s.projectId },
        await loadCoordinator(db, s.coordinator.id),
        { userId: s.userId, source: "user", pendingUserChat },
      );
      expect(replay).toMatchObject({
        outcome: "already_open",
        newBranch: "b1",
      });
      expect(await runtimeWakeEffects(s.taskId)).toHaveLength(1);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
      ).toHaveLength(1);
    },
  );

  it("waits for runtime-loss retirement through the teardown tail before a recovery wake", async () => {
    const { MAX_EFFECT_INTENTS } = await import("@/server/task-state/inert-input");
    const { runEffectSweep } = await import("@/server/task-state/effects/dispatcher");
    const { terminalTeardownBackfillKey } =
      await import("@/server/engine/terminal-teardown-backfill");
    const s = await scaffoldVerifiedGitTask(db, { withWorker: false });
    const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
    registerStubRuntimeSocket(runtimeId, HOST_RUNTIME_CAPABILITIES);
    await connectTestRuntime(db, runtimeId);
    await db
      .update(agents)
      .set({
        turnIncarnationId: crypto.randomUUID(),
        agentConfig: { type: "claude", model: "opus" },
      })
      .where(eq(agents.id, s.coordinator.id));
    const owners = await db
      .insert(agents)
      .values(
        Array.from({ length: MAX_EFFECT_INTENTS }, (_, i) => ({
          taskId: s.taskId,
          roleId: s.workerRoleId,
          wireName: `worker_${i}`,
          instanceIndex: i + 1,
          state: "unknown" as const,
          worktreePath: `/tree/${i}`,
          branchName: "worker",
          agentConfig: { type: "claude" as const, model: "opus" },
        })),
      )
      .returning({ id: agents.id });
    const tail = String(must(owners.at(-1)).id);
    await installVerifiedCodeTarget(db, s.taskId, { refusedAt: new Date(), epoch: 3 });
    await db.transaction((tx) =>
      claimTaskCloseTransition(tx, s.taskId, {
        status: "cancelled",
        cause: "user",
        ingress: "browser",
        commandId: `archive:${s.taskId}`,
      }),
    );
    const reopen = async () =>
      reopenCompletedTaskForAgent(db, s.taskId, await loadCoordinator(db, s.coordinator.id), {
        userId: s.userId,
        source: "user",
      });
    const effects = () => db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId));
    const before = await effects();
    const repair = must(
      before.find(
        (row) =>
          row.effectKind === "db_repair" &&
          JSON.stringify(row.payload).includes(terminalTeardownBackfillKey(s.taskId)),
      ),
    );
    expect(before.some((row) => row.target === tail)).toBe(false);
    expect((await reopen()).outcome).toBe("blocked_pending_disposition");
    const sweep = (id: string) =>
      runEffectSweep(db, { lane: "db", localSessions: [], effectIds: [id], limit: 1 });
    await sweep(repair.id);
    const cleanup = (await effects()).filter((row) => row.effectKind === "worktree_cleanup");
    const last = must(cleanup.find((row) => row.target === tail));
    expect(last.originKey).toMatch(/^projection:terminal-teardown:/);
    // Isolate the coordinator and last owner from the other settled workers.
    await db
      .update(taskEffects)
      .set({ state: "succeeded" })
      .where(
        and(
          eq(taskEffects.taskId, s.taskId),
          eq(taskEffects.effectKind, "worktree_cleanup"),
          ne(taskEffects.target, tail),
          ne(taskEffects.target, String(s.coordinator.id)),
        ),
      );
    await sweep(must(cleanup.find((row) => row.target === String(s.coordinator.id))).id);
    expect((await reopen()).outcome).toBe("blocked_pending_disposition");
    await sweep(last.id);
    const retired = await loadCoordinator(db, s.coordinator.id);
    expect(retired).toMatchObject({ runtimeId: null, state: "unknown", worktreePath: "/w1" });
    await db
      .update(taskEffects)
      .set({ lastError: "source_cleanup_owner_changed" })
      .where(eq(taskEffects.id, last.id));
    expect((await reopen()).outcome).toBe("blocked_pending_disposition");
    await db
      .update(taskEffects)
      .set({ lastError: "source_runtime_deleted" })
      .where(eq(taskEffects.id, last.id));
    await db
      .update(agents)
      .set({ worktreePath: "/changed" })
      .where(eq(agents.id, Number(tail)));
    expect((await reopen()).outcome).toBe("blocked_pending_disposition");
    await db
      .update(agents)
      .set({ worktreePath: `/tree/${MAX_EFFECT_INTENTS - 1}` })
      .where(eq(agents.id, Number(tail)));
    expect((await reopen()).reopened).toBe(true);
    expect(await loadCoordinator(db, s.coordinator.id)).toMatchObject({
      runtimeId,
      worktreePath: "",
      executionGeneration: retired.executionGeneration + 1,
    });
    expect(await runtimeWakeEffects(s.taskId)).toMatchObject([
      { runtimeId, payload: { reason: "code_target_reopen", codeTargetLaunch: { mode: "adopt" } } },
    ]);
    expect((await effects()).find((row) => row.id === last.id)).toMatchObject({
      state: "dead",
      lastError: "source_runtime_deleted",
    });
  });

  it.each(["target human", "ordinary human", "target provider", "target automatic"] as const)(
    "reopens only an exact witnessed human recovery cancellation: %s",
    async (scenario) => {
      const s = await scaffoldVerifiedGitTask(db, {
        taskStatus: "running",
        withWorker: false,
        coordinatorState: "unknown",
      });
      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      registerStubRuntimeSocket(runtimeId, HOST_RUNTIME_CAPABILITIES);
      await connectTestRuntime(db, runtimeId);
      await db
        .update(agents)
        .set({
          runtimeId,
          turnIncarnationId: crypto.randomUUID(),
          pid: null,
          worktreePath: "",
          agentConfig: { type: "claude", model: "opus" },
        })
        .where(eq(agents.id, s.coordinator.id));
      if (scenario !== "ordinary human")
        await installVerifiedCodeTarget(db, s.taskId, { refusedAt: new Date(), epoch: 3 });
      if (scenario === "target provider" || scenario === "target automatic") {
        const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
        if (!state) throw new Error("Missing lifecycle");
        await db.transaction((tx) =>
          appendAndProjectTaskLifecycle(tx, {
            taskId: s.taskId,
            previousLifecycleEventId: state.lastLifecycleEventId,
            source: "system",
            dedupeKey: `nonhuman-cancel:${s.taskId}`,
            payload: {
              type: "TaskCancelled",
              cycle: state.cycle,
              cause: scenario === "target provider" ? "pr_closed" : "retention",
            },
          }),
        );
      } else {
        const state = await resolveTaskState(db, s.taskId);
        if (!state) throw new Error("Missing current state");
        if (scenario === "target human")
          expect(state).toMatchObject({
            codeTargetRecoveryRef: { kind: "code_target_push_refused", taskId: s.taskId },
          });
        else expect(state).not.toHaveProperty("codeTargetRecoveryRef");
        await deferredPostCommitWork.run([], () =>
          claimTaskCloseTransition(db, s.taskId, {
            status: "cancelled",
            cause: "user",
            ingress: "browser",
            commandId: `archive:${s.taskId}`,
            expectedRevision: state.revision,
            eagerDevNotification: false,
          }),
        );
      }
      const terminal = (await db.select().from(events).where(eq(events.taskId, s.taskId))).find(
        (event) => event.eventType === "TaskCancelled",
      );
      const eligible = scenario === "target human";
      if (eligible)
        expect(terminal?.payload).toMatchObject({ codeTargetRecoveryReopen: true, cause: "user" });
      else expect(terminal?.payload).not.toHaveProperty("codeTargetRecoveryReopen");
      expect(Boolean(await readCodeTargetRecoveryClosedOwner(db, s.taskId))).toBe(eligible);
      const closed = await resolveTaskState(db, s.taskId);
      expect(closed?.availableActions.some((action) => action.kind === "follow_up")).toBe(eligible);
      await db
        .update(taskEffects)
        .set({ state: "succeeded" })
        .where(eq(taskEffects.taskId, s.taskId));
      const coordinator = await loadCoordinator(db, s.coordinator.id);
      await insertExactExitFact(db, s.taskId, coordinator);
      if (!eligible) {
        const sourceId = await seedCoveringUserChat(db, s.taskId, "Continue after cancellation");
        const [source] = await db.select().from(events).where(eq(events.id, sourceId));
        if (source?.payload.type !== "UserChat") throw new Error("Missing follow-up source");
        await db
          .update(events)
          .set({
            payload: {
              ...source.payload,
              userId: s.userId,
              followupIntent: { kind: "closed_success_followup", cycle: 1 },
            },
          })
          .where(eq(events.id, sourceId));
        expect(await recoverSuccessfulFollowupInput(db, sourceId)).toBe("refused");
      }
      const result = await reopenCompletedTaskForAgent(
        db,
        s.taskId,
        await loadCoordinator(db, s.coordinator.id),
        { userId: s.userId, source: "user" },
      );
      expect(result.reopened).toBe(eligible);
      const wakes = await runtimeWakeEffects(s.taskId);
      if (!eligible) {
        expect(wakes).toEqual([]);
        return;
      }
      expect(result.newBranch).toBe("b1");
      expect(wakes).toHaveLength(1);
      expect(wakes[0]?.payload).toMatchObject({
        reason: "code_target_reopen",
        codeTargetLaunch: {
          mode: "adopt",
          branch: "b1",
          adoptLocalExpectedSha: "a".repeat(40),
          epoch: 4,
        },
      });
      expect(wakes[0]?.payload).not.toHaveProperty("freshBranch");
      const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      expect(task).toMatchObject({ codeTargetEpoch: 4, codeTargetAdoptFromSha: "a".repeat(40) });
      const reopened = (await db.select().from(events).where(eq(events.taskId, s.taskId))).find(
        (event) => event.eventType === "TaskReopened",
      );
      expect(reopened?.payload).toMatchObject({
        codeTargetRecoveryClosedEventId: terminal?.id,
        previousCycle: 1,
        cycle: 2,
      });
      expect((await loadCoordinator(db, s.coordinator.id)).branchName).toBe("b1");
    },
  );
});
