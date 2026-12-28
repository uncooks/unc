import { RuntimeGitProvider } from "@/server/git/provider";
import {
  FIXTURE_GIT_ROUTE,
  fixtureGitProbe,
  removeUnverifiedCheckout,
  seedVerifiedGitTaskAgents,
} from "../helpers/verified-git-execution";
import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  agents,
  events,
  pendingAgentInputs,
  accountIntegrations,
  projectGitRemotes,
  runtimes,
  taskEffects,
  tasks,
  todos,
} from "@/server/db/schema";
import { NO_CREDENTIAL_PROBLEM } from "@/lib/connection-label";
import { defaultProjectRemote } from "@/server/git/project-remotes";
import { readRemoteCredentialConnection } from "@/server/git/remote-connection";
import { taskRouter } from "@/server/trpc/routers/task";
import { authorityForRuntime, markRuntimeReady } from "@/server/runtime/connection";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { mcpAssign } from "@/server/engine/todo-create";
import { assignFromUser } from "@/server/engine/task-colleagues";
import { dispatchManualAgentSpawn } from "@/server/engine/spawn-repair";
import { sweepOwnerlessPendingInputs } from "@/server/engine/pending-input-outbox";
import { resolveTaskState } from "@/server/task-state/resolve";
import { tryAutoRespawn } from "@/server/engine/lifecycle";
import { resetCounterForUserAction } from "@/server/engine/system-input-counter";
import { agentInputCapability } from "@/server/engine/agent-input-capability";
import { humanizeErrorDetail } from "@/lib/agent-error-copy";
import { normalizeErrorLabel } from "@/lib/agent-error-kind";
import { flushBackgroundWork } from "@/server/engine/background";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import {
  identifiedRuntimeSignal,
  testSignalContext,
  TEST_STREAM_EPOCH,
} from "../helpers/runtime-signal";

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });
import * as commands from "@/server/runtime/commands";
import { isRuntimeConnected, runtimeHasCapability } from "@/server/runtime/connection";
import { checkedSpyOn } from "../helpers/runtime-command-mocks";

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
beforeEach(async () => {
  process.env.VITEST = "true";
  process.env.MCP_SESSION_JWT_SECRET = "test-mcp-jwt-secret-min-16-chars!!";
  process.env.UNC_PUBLIC_URL = "http://127.0.0.1:3000";
  ({ db, pglite } = await createTestDatabase());
  checkedSpyOn(commands, "sendRuntimeCommand");
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
  vi.mocked(runtimeHasCapability).mockReturnValue(true);
  vi.mocked(sendRuntimeCommand).mockReset();
  vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
  vi.mocked(authorityForRuntime).mockImplementation((id) => sessionAuthority(id, `test:${id}`, 1));
});
afterEach(async () => {
  await flushBackgroundWork();
  await destroyTestDatabase(pglite);
});
async function agent(id: number) {
  const [row] = await db.select().from(agents).where(eq(agents.id, id));
  if (!row) throw new Error("Agent missing");
  return row;
}
function workerSpawns(workerId: number) {
  return vi
    .mocked(sendRuntimeCommand)
    .mock.calls.filter(
      ([, command]) => command.type === "SpawnAgent" && command.agentId === String(workerId),
    );
}
async function connectedWorkerTask() {
  const s = await scaffoldTask(db, {
    withWorker: true,
    workerState: "unknown",
    coordinatorState: "idle",
  });
  await seedVerifiedGitTaskAgents(db, s);
  const probe = vi.spyOn(RuntimeGitProvider.prototype, "probe").mockImplementation(fixtureGitProbe);
  onTestFinished(() => {
    probe.mockRestore();
  });
  if (!s.worker) throw new Error("Worker missing");
  const workerId = s.worker.id;
  const { runtimeId } = await createTestRuntime(db, {
    accountId: s.accountId,
    availableAdapters: [{ id: "claude", name: "Claude", models: [{ efforts: [], id: "opus" }] }],
  });
  await db
    .update(runtimes)
    .set({
      status: "connected",
      connectionLeaseAt: new Date(),
      activeConnectionId: `test:${runtimeId}`,
      activeConnectionSeq: 1,
    })
    .where(eq(runtimes.id, runtimeId));
  await setRuntimeStateStream(db, runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
  markRuntimeReady(runtimeId, `test:${runtimeId}`, 1);
  await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
  await db
    .update(agents)
    .set({ runtimeId, pid: 101, turnIncarnationId: crypto.randomUUID() })
    .where(eq(agents.id, s.coordinator.id));
  await db
    .update(agents)
    .set({ runtimeId: null, sessionId: null, pid: null })
    .where(eq(agents.id, workerId));
  return { ...s, workerId, runtimeId };
}
async function failedWorker(errorClass: "permanent" | null = "permanent") {
  const s = await connectedWorkerTask();
  const { workerId, runtimeId } = s;
  const assignment = await mcpAssign(db, buildMcpSession(s, "coordinator"), {
    agent_id: "worker",
    content: "Finish the held assignment",
  });
  // Assignment commits the spawn owner; tracked dispatch settles the runtime ACK.
  await flushBackgroundWork();
  expect(workerSpawns(workerId)).toHaveLength(1);
  const owner = await agent(workerId);
  const signal = identifiedRuntimeSignal({
    type: "SpawnFailed",
    agentId: String(workerId),
    executionGeneration: owner.executionGeneration,
    spawnIncarnationId: owner.turnIncarnationId,
    error: "child stdio closed before listen URL appeared",
    ...(errorClass === null ? {} : { errorClass }),
  });
  const context = testSignalContext({
    runtimeId,
    connectionId: `test:${runtimeId}`,
    signalId: crypto.randomUUID(),
    sessionAuthority: sessionAuthority(runtimeId, `test:${runtimeId}`, 1),
  });
  await handleRuntimeSignal(signal, context);
  return { ...s, workerId, runtimeId, assignment, signal, context };
}

it("refuses an unknown historical Git execution without granting a current identity", async () => {
  const s = await scaffoldTask(db, { withWorker: true, workerState: "unknown" });
  if (!s.worker) throw new Error("Worker missing");
  const { resolveStoredAgentExecutionTarget } =
    await import("@/server/engine/agent-execution-repo");
  const worker = await agent(s.worker.id);
  expect(worker.executionRepo).toBeNull();
  await expect(resolveStoredAgentExecutionTarget(db, worker)).rejects.toThrow(
    "Historical Git execution has no frozen repository identity",
  );
  expect((await agent(worker.id)).executionRepo).toBeNull();
  expect(workerSpawns(worker.id)).toHaveLength(0);
});

describe("terminal worker spawn failure", () => {
  it("retains the assignment through automatic sweeps and launches once on Start", async () => {
    const s = await failedWorker();
    expect(await agent(s.workerId)).toMatchObject({
      state: "errored",
      pid: null,
      errorType: "spawn_failed",
      retryNotBefore: null,
    });
    const [failedEffect] = await db
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.effectKind, "runtime_spawn"),
          eq(taskEffects.agentId, String(s.workerId)),
        ),
      );
    expect(failedEffect?.state).toBe("dead");
    const state = await resolveTaskState(db, s.taskId);
    expect(state?.health).toBe("degraded");
    expect(state?.attention).toContain("recovery");
    expect(
      (await db.select().from(todos).where(eq(todos.id, s.assignment.todoId)))[0]?.completed,
    ).toBe(false);
    for (let pass = 0; pass < 2; pass += 1)
      await sweepOwnerlessPendingInputs(db, { runtimeId: s.runtimeId });
    expect(await tryAutoRespawn(db, s.workerId)).toEqual({ ok: false, refused: "spawn_failed" });
    expect(workerSpawns(s.workerId)).toHaveLength(1);
    expect(
      await db
        .select()
        .from(taskEffects)
        .where(
          and(eq(taskEffects.effectKind, "agent_spawn_request"), eq(taskEffects.taskId, s.taskId)),
        ),
    ).toHaveLength(1);
    expect(
      await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, s.workerId)),
    ).toHaveLength(1);
    await handleRuntimeSignal(s.signal, s.context);
    const notices = await db
      .select()
      .from(events)
      .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemInput")));
    expect(
      notices.filter(
        (row) => row.payload.type === "SystemInput" && row.payload.kind === "worker_spawn_failed",
      ),
    ).toHaveLength(1);
    await dispatchManualAgentSpawn(db, {
      taskId: s.taskId,
      agentId: s.workerId,
      executionGeneration: 0,
    });
    expect(workerSpawns(s.workerId)).toHaveLength(2);
    expect((await agent(s.workerId)).errorType).toBeNull();
    await sweepOwnerlessPendingInputs(db, { runtimeId: s.runtimeId });
    expect(workerSpawns(s.workerId)).toHaveLength(2);
  });

  it("keeps a permanent failure fenced after a late exact process exit", async () => {
    const s = await failedWorker();
    const failed = await agent(s.workerId);
    await handleRuntimeSignal(
      identifiedRuntimeSignal({
        type: "AgentExited",
        agentId: String(s.workerId),
        executionGeneration: failed.executionGeneration,
        spawnIncarnationId: failed.turnIncarnationId,
        exitCode: 23,
        signal: null,
        exitReason: "error",
      }),
      { ...s.context, signalId: crypto.randomUUID() },
    );
    await flushBackgroundWork();
    expect(await agent(s.workerId)).toMatchObject({
      state: "errored",
      pid: null,
      errorType: "spawn_failed",
      retryNotBefore: null,
      retryReason: null,
    });
    for (let pass = 0; pass < 2; pass += 1)
      await sweepOwnerlessPendingInputs(db, { runtimeId: s.runtimeId });
    expect(workerSpawns(s.workerId)).toHaveLength(1);
    expect(
      await db
        .select()
        .from(taskEffects)
        .where(
          and(eq(taskEffects.effectKind, "agent_spawn_request"), eq(taskEffects.taskId, s.taskId)),
        ),
    ).toHaveLength(1);
    expect((await agent(s.workerId)).errorType).toBe("spawn_failed");
  });

  it("queues coordinator assignments and lifts the fence for a user @mention", async () => {
    const s = await failedWorker();
    await mcpAssign(db, buildMcpSession(s, "coordinator"), {
      agent_id: "worker",
      content: "Additional work",
    });
    await sweepOwnerlessPendingInputs(db, { runtimeId: s.runtimeId });
    expect((await agent(s.workerId)).errorType).toBe("spawn_failed");
    expect(workerSpawns(s.workerId)).toHaveLength(1);
    expect(
      await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, s.workerId)),
    ).toHaveLength(2);
    const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
    if (!task) throw new Error("Task missing");
    await assignFromUser(db, {
      task,
      coordinator: await agent(s.coordinator.id),
      agent: await agent(s.workerId),
      content: "@worker retry now",
      commandId: crypto.randomUUID(),
      userId: s.userId,
    });
    await flushBackgroundWork();
    expect((await agent(s.workerId)).errorType).toBeNull();
    expect(workerSpawns(s.workerId)).toHaveLength(2);
  });

  it("clears an unclassified terminal failure on explicit user input", async () => {
    const s = await failedWorker(null);
    expect((await agent(s.workerId)).errorType).toBe("spawn_failed");
    await resetCounterForUserAction(db, s.workerId);
    expect((await agent(s.workerId)).errorType).toBeNull();
    expect(normalizeErrorLabel("spawn_failed")).toBe("spawn_failed");
    expect(humanizeErrorDetail("spawn_failed")).toContain("failed to start");
    expect(
      agentInputCapability(
        {
          ...(await agent(s.workerId)),
          state: "errored",
          errorType: "spawn_failed",
        },
        null,
      ),
    ).toEqual({ capability: "queue" });
  });
});

describe("a worker whose checkout was removed before its repository identity was saved", () => {
  async function removedCheckoutWorker() {
    const s = await connectedWorkerTask();
    const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
    if (!task?.remoteId) throw new Error("Missing task repository");
    await db
      .update(agents)
      .set({ runtimeId: s.runtimeId, turnIncarnationId: crypto.randomUUID() })
      .where(eq(agents.id, s.workerId));
    const executionRepo = await removeUnverifiedCheckout(db, {
      agentId: s.workerId,
      projectId: s.projectId,
      sessionId: "saved-session",
    });
    const assign = async () => {
      await mcpAssign(db, buildMcpSession(s, "coordinator"), {
        agent_id: "worker",
        content: "Continue the reopened goal",
      });
      await flushBackgroundWork();
    };
    return { ...s, remoteId: task.remoteId, executionRepo, assign };
  }
  const starts = (workerId: number) =>
    db
      .select()
      .from(taskEffects)
      .where(
        and(eq(taskEffects.effectKind, "runtime_spawn"), eq(taskEffects.agentId, String(workerId))),
      );
  const queued = (workerId: number) =>
    db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.targetAgentId, workerId));

  it("restores the identity from the task's repository and delivers the waiting input", async () => {
    const s = await removedCheckoutWorker();
    await s.assign();
    expect(workerSpawns(s.workerId).map(([, command]) => command)).toMatchObject([
      { sessionId: "saved-session", gitConfig: { repoUrl: FIXTURE_GIT_ROUTE.repoUrl } },
    ]);
    const started = await agent(s.workerId);
    expect(started).toMatchObject({
      errorType: null,
      executionRepo: {
        ...s.executionRepo,
        effectiveRepoUrl: FIXTURE_GIT_ROUTE.repoUrl,
        verifiedOwner: FIXTURE_GIT_ROUTE.verifiedOwner,
      },
    });
    await handleRuntimeSignal(
      identifiedRuntimeSignal({
        type: "AgentSpawned",
        agentId: String(s.workerId),
        executionGeneration: started.executionGeneration,
        spawnIncarnationId: started.turnIncarnationId,
        pid: 4242,
      }),
      testSignalContext({
        runtimeId: s.runtimeId,
        connectionId: `test:${s.runtimeId}`,
        signalId: crypto.randomUUID(),
        sessionAuthority: sessionAuthority(s.runtimeId, `test:${s.runtimeId}`, 1),
      }),
    );
    await flushBackgroundWork();
    const sent = vi
      .mocked(sendRuntimeCommand)
      .mock.calls.filter(([, command]) => command.type === "SendInput");
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent)).toContain("Continue the reopened goal");
    expect(await starts(s.workerId)).toHaveLength(1);
  });

  it.each(["another repository", "detached", "missing"] as const)(
    "stops after one failed start when the task's repository is no proof (%s)",
    async (proof) => {
      const s = await removedCheckoutWorker();
      if (proof === "another repository")
        await db
          .update(agents)
          .set({ executionRepo: { ...s.executionRepo, repoUrl: "https://github.com/o/other" } })
          .where(eq(agents.id, s.workerId));
      else if (proof === "detached")
        await db
          .update(projectGitRemotes)
          .set({ state: "retiring", isDefault: false })
          .where(eq(projectGitRemotes.id, s.remoteId));
      else await db.update(tasks).set({ remoteId: null }).where(eq(tasks.id, s.taskId));
      await s.assign();
      const message = "The agent cannot start: its repository could not be verified";
      const stopped = async () => {
        expect(workerSpawns(s.workerId)).toHaveLength(0);
        expect(await starts(s.workerId)).toMatchObject([{ state: "dead" }]);
        expect(await agent(s.workerId)).toMatchObject({
          state: "errored",
          errorType: "spawn_failed",
          lastErrorMessage: message,
          sessionId: "saved-session",
        });
        expect(await queued(s.workerId)).toMatchObject([{ dispatchClaimedAt: null }]);
      };
      await stopped();
      const transcript = await db
        .select({ payload: events.payload })
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "AgentStateChanged")));
      expect(transcript.map((row) => row.payload)).toContainEqual(
        expect.objectContaining({
          agentId: String(s.workerId),
          state: { newState: "errored", errorType: "spawn_failed", errorMessage: message },
        }),
      );
      for (let pass = 0; pass < 2; pass += 1)
        await sweepOwnerlessPendingInputs(db, { runtimeId: s.runtimeId });
      expect(await tryAutoRespawn(db, s.workerId)).toEqual({ ok: false, refused: "spawn_failed" });
      await flushBackgroundWork();
      await stopped();

      await db
        .update(agents)
        .set({ executionRepo: s.executionRepo })
        .where(eq(agents.id, s.workerId));
      await db
        .update(projectGitRemotes)
        .set({ state: "attached" })
        .where(eq(projectGitRemotes.id, s.remoteId));
      await db.update(tasks).set({ remoteId: s.remoteId }).where(eq(tasks.id, s.taskId));
      const { executionGeneration } = await agent(s.workerId);
      await dispatchManualAgentSpawn(db, {
        taskId: s.taskId,
        agentId: s.workerId,
        executionGeneration,
      });
      expect(workerSpawns(s.workerId).map(([, command]) => command)).toMatchObject([
        { sessionId: "saved-session" },
      ]);
      expect((await agent(s.workerId)).errorType).toBeNull();
    },
  );
});

describe("a code project that lost its connection", () => {
  it("fails the spawn with the problem copy, waits for the user, and refuses code tasks", async () => {
    const s = await connectedWorkerTask();
    const owner = { accountId: s.accountId, projectId: s.projectId };
    const remote = await defaultProjectRemote(db, owner);
    if (!remote) throw new Error("Missing attached repository");
    const ref = { ...owner, remoteId: remote.id };
    const covered = await readRemoteCredentialConnection(db, ref);
    expect(covered).toMatchObject({ ready: true, kind: "pat" });
    if (!covered?.integrationId) throw new Error("Missing selected credential");
    await db
      .update(accountIntegrations)
      .set({ disabledAt: new Date(), disabledReason: "revoked" })
      .where(
        and(
          eq(accountIntegrations.id, covered.integrationId),
          eq(accountIntegrations.accountId, s.accountId),
        ),
      );

    const revoked = await readRemoteCredentialConnection(db, ref);
    expect(revoked).toMatchObject({ ready: false });
    const [problem] = revoked?.problems ?? [];
    expect(problem?.code).toBe(NO_CREDENTIAL_PROBLEM);
    if (!problem) throw new Error("Missing coverage problem");
    const refusal = problem.message;
    await mcpAssign(db, buildMcpSession(s, "coordinator"), {
      agent_id: "worker",
      content: "Work on the repository",
    });
    await flushBackgroundWork();
    expect(workerSpawns(s.workerId)).toHaveLength(0);
    const failed = await agent(s.workerId);
    expect(failed).toMatchObject({
      state: "errored",
      errorType: "repo_not_ready",
      lastErrorMessage: refusal,
      retryNotBefore: null,
    });
    expect(failed.executionRepo).toMatchObject({ kind: "git", repoUrl: "https://github.com/o/r" });
    const requests = await db
      .select({ state: taskEffects.state })
      .from(taskEffects)
      .where(
        and(eq(taskEffects.effectKind, "agent_spawn_request"), eq(taskEffects.taskId, s.taskId)),
      );
    expect(requests.map((request) => request.state)).toEqual(["succeeded"]);
    const transcript = await db
      .select({ payload: events.payload })
      .from(events)
      .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "AgentStateChanged")));
    expect(transcript.map((row) => row.payload)).toContainEqual(
      expect.objectContaining({
        agentId: String(s.workerId),
        state: {
          newState: "errored",
          errorType: "repo_not_ready",
          errorMessage: refusal,
        },
      }),
    );

    for (let pass = 0; pass < 2; pass += 1)
      await sweepOwnerlessPendingInputs(db, { runtimeId: s.runtimeId });
    expect(await tryAutoRespawn(db, s.workerId)).toMatchObject({ ok: false });
    expect(workerSpawns(s.workerId)).toHaveLength(0);
    expect((await agent(s.workerId)).errorType).toBe("repo_not_ready");

    await resetCounterForUserAction(db, s.workerId);
    expect((await agent(s.workerId)).errorType).toBeNull();

    const caller = taskRouter.createCaller({
      db,
      session: { user: { id: s.userId }, session: {} },
    } as never);
    await expect(
      caller.create({
        projectId: s.projectId,
        slug: "needs-repo",
        title: "Needs the repository",
        content: "Change the code",
        deliverable: "code",
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "The selected repository connection is not ready",
    });
  });
});
