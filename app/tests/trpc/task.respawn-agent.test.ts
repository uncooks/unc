import { sendAgentDataRemovals } from "@/server/engine/agent-data-removal-dispatch";
import { removalPending } from "@/server/engine/agent-data-removal";
import { settleAgentDataRemoval } from "@/server/engine/agent-data-removal-settlement";
import { claimDueWakeups } from "@/server/scheduler/wakeups";
import { defaultProjectRemote, retireProjectRemote } from "@/server/git/project-remotes";
import { attachFixtureRepository } from "../helpers/fixtures";
import { sweepExpiredLeases } from "@/server/task-state/effects/recovery";
import { RETRY_GIVE_UP_MS } from "@/server/retry-policy";
import { freezeCodeTargetLaunch } from "@/server/engine/code-target-launch";
import { RuntimeGitProvider } from "@/server/git/provider";
import {
  fixtureGitProbe,
  FIXTURE_GIT_ROUTE,
  removeUnverifiedCheckout,
  verifiedGitExecution,
} from "../helpers/verified-git-execution";
import { installTestCodeTarget } from "../helpers/code-target";
import { RECYCLE_STOP_REFUSED_REASON } from "@/server/db/lifecycle";
import { requestBrowserAgentRespawn } from "@/server/engine/browser-agent-actions";
import * as runtimeSlotWake from "@/server/task-state/runtime-slot-wake";
import { FIRST_START_CATALOG_FAILURE } from "@/lib/agent-error-copy";
import { mapUiEventWireToTranscriptEvent } from "@/lib/chat-transcript-events";
import { uiEventWireFromRow } from "@/server/ui/event-wire";
import { resolveEffectiveFirstStartLaunchSpec } from "@/server/task-state/effective-launch";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import {
  activeAgentsSignal,
  identifiedRuntimeSignal,
  testSignalContext,
  TEST_STREAM_EPOCH,
} from "../helpers/runtime-signal";
import { expectTaskParticipation } from "../helpers/task-participation";
import { updateTaskPolicy } from "../helpers/fixtures";
import { seedProjectGitToken, seedAccount, seedSecret } from "../helpers/secrets";
import { recordRecoveryContinue } from "@/server/engine/recovery-continue";
import { GOALIE_RESUME_CONTINUE_NUDGE, RESUME_CONTINUE_NUDGE } from "@/server/engine/messages";
import { flushBackgroundWork } from "@/server/engine/background";
import { releaseApprovedPlan } from "@/server/engine/plan";
import { installExactCurrentPlanSnapshot } from "@/server/task-state/plan-cycle";
import {
  confirmTestAgentDataRemoval,
  connectTestRuntime,
  createTestRuntime,
  setRuntimeStateStream,
} from "../helpers/runtime-fixtures";
import {
  RUNTIME_PROTOCOL_VERSION,
  SPAWN_CONTINUE_INPUT_CAPABILITY,
} from "@/server/runtime/protocol";
import { ulid } from "ulid";
/**
 * tRPC test for `task.respawnAgent` — the manual UI-triggered restart of an
 * `unknown` or `errored` agent.
 *
 * Covers:
 * - Happy path on `unknown` and `errored` agents
 * - Rejects requests against agents not in `unknown` / `errored` (BAD_REQUEST).
 * - Rejects when the agent does not belong to the given task (NOT_FOUND).
 * - Auth gating: caller without account membership.
 * - On success, calls `respawnAgent({ manual: true })` (counter resets, state
 *   flips to `working`, `UserRespawnAgent` event recorded).
 * - `McpToolError` from `respawnAgent` surfaces as `PRECONDITION_FAILED`.
 */
/* eslint-disable @typescript-eslint/restrict-loop-expressions */
import { describe, expect, it, beforeEach, onTestFinished, vi } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import type { TestDb } from "../helpers/db";
import { getAuth } from "@/server/auth/auth";
import {
  agentDataRemovals,
  users,
  accounts,
  accountKeys,
  credentialAccounts,
  members,
  sessions,
  agents,
  events,
  projectGitRemotes,
  roles,
  pendingAgentInputs,
  runtimes,
  secrets,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { applyDormancyPark } from "@/server/task-state/seams/dormancy";
import { ensureDeliverableReviewFixture } from "../helpers/task-review-state";

import { installTaskStateFixturePreset } from "@/server/task-state/fixture-preset";
import { resolveTaskState } from "@/server/task-state/resolve";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { must } from "../helpers/assert";
import {
  acceptRuntimeCommand,
  checkedSpyOn,
  runSendBoundary,
} from "../helpers/runtime-command-mocks";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import {
  appendAndProjectAgentLifecycle,
  appendAndProjectTaskLifecycle,
  verifyAgentLifecycleProjection,
} from "@/server/lifecycle/projector";
import { wakeConversationalTaskInTransaction } from "@/server/engine/dormancy-wake";

vi.mock("@/server/runtime/connection", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
    "@/server/runtime/connection",
  );
  return {
    ...actual,
    isRuntimeConnected: vi.fn(() => true),
    authorityForRuntime: vi.fn(actual.authorityForRuntime),
    runtimeHasCapability: vi.fn(() => true),
  };
});

vi.mock("@/server/runtime/commands", { spy: true });

import {
  authorityForRuntime,
  CommandAckLostError,
  isRuntimeConnected,
  registerStubRuntimeSocket,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import { sendRuntimeCommand, CommandAckRejectedError } from "@/server/runtime/commands";
import * as runtimeCommands from "@/server/runtime/commands";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import { confirmManualAgentReplacementStop } from "@/server/engine/manual-agent-replacement";
import { respawnAgent } from "@/server/engine/lifecycle";
import { resolveAgentCommandAttempts } from "@/server/engine/agent-command-attempts";
import * as manualReplacement from "@/server/engine/manual-agent-replacement";
import { armAgentSpawnRepairInTransaction } from "@/server/engine/spawn-repair";
import { invalidateAgentExecutionTargets } from "@/server/engine/agent-execution-repo";
import { sessionAuthority } from "@/server/runtime/session-authority";

beforeEach(async () => {
  process.env.VITEST = "true";
  process.env.DEV_SEED = "1";
  process.env.MCP_SESSION_JWT_SECRET = "test-mcp-jwt-secret-min-16-chars!!";
  process.env.UNC_PUBLIC_URL = "http://127.0.0.1:3000";
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
  const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
    "@/server/runtime/connection",
  );
  vi.mocked(authorityForRuntime).mockImplementation(actual.authorityForRuntime);
  checkedSpyOn(runtimeCommands, "sendRuntimeCommand")
    .mockReset()
    .mockImplementation(acceptRuntimeCommand);
});

// Keep one immutable authenticated seed; every case still gets a reset database.
let replayAdmin:
  | ((db: TestDb) => Promise<Awaited<ReturnType<typeof signUpAndCreateOrganization>>>)
  | undefined;

async function adminCaller(db: TestDb) {
  let identity: Awaited<ReturnType<typeof signUpAndCreateOrganization>>;
  if (replayAdmin) {
    identity = await replayAdmin(db);
  } else {
    const auth = await getAuth();
    identity = await signUpAndCreateOrganization({
      auth,
      email: `a-${Date.now()}@example.com`,
      password: "password12345",
      handle: "admin",
      organizationHandle: `org-${Date.now()}`,
    });
    const usersRows = await db.select().from(users);
    const accountsRows = await db.select().from(accounts);
    const accountKeysRows = await db.select().from(accountKeys);
    const credentialAccountsRows = await db.select().from(credentialAccounts);
    const membersRows = await db.select().from(members);
    const sessionsRows = await db.select().from(sessions);
    replayAdmin = async (target) => {
      await target.transaction(async (tx) => {
        await tx.insert(users).values(usersRows);
        await tx.insert(accounts).values(accountsRows);
        await tx.insert(accountKeys).values(accountKeysRows);
        await tx.insert(credentialAccounts).values(credentialAccountsRows);
        await tx.insert(members).values(membersRows);
        await tx.insert(sessions).values(sessionsRows);
      });
      return identity;
    };
  }
  const { headers, organizationId } = identity;
  const ctx = await createTRPCContext(headers);
  ctx.db = db;
  return { caller: appRouter.createCaller(ctx), accountId: organizationId };
}

async function setupProject(caller: ReturnType<typeof appRouter.createCaller>, accountId: string) {
  const project = must(
    await caller.projectRemotes.createForAccount({
      accountId,
      slug: `p-${Date.now()}`,
    }),
    "project",
  );
  const role = must(
    await caller.role.create({
      projectId: project.id,
      name: "coordinator",
      description: "Coordinator",
      systemPrompt: "c",
      agent: { type: "claude", model: "sonnet" },
    }),
    "role",
  );
  const workflow = must(
    await caller.workflow.create({
      projectId: project.id,
      name: "W",
      coordinatorRoleId: role.id,
      roleIds: [],
    }),
    "workflow",
  );
  const task = must(
    await caller.task.create({
      projectId: project.id,
      workflowId: workflow.id,
      slug: "task-1",
      title: "Task 1",
      content: "Content",
    }),
    "task",
  );
  return { project, role, workflow, task };
}

async function setupVerifiedProject(
  db: TestDb,
  caller: ReturnType<typeof appRouter.createCaller>,
  accountId: string,
  probedBranch = "main",
) {
  const fixture = await setupProject(caller, accountId);
  const remote = await attachFixtureRepository(
    db,
    { accountId, projectId: fixture.project.id },
    {
      repoUrl: FIXTURE_GIT_ROUTE.repoUrl,
      forgeRepoId: FIXTURE_GIT_ROUTE.verifiedOwner.repositoryId,
    },
  );
  await seedProjectGitToken(db, {
    accountId,
    projectId: fixture.project.id,
    plaintext: "tok",
  });
  await updateTaskPolicy(db, fixture.task.id, {
    deliveryCode: "required",
    remoteId: remote.id,
    baseBranch: remote.defaultBranch,
  });
  const probe = vi.spyOn(RuntimeGitProvider.prototype, "probe").mockImplementation(async function (
    this: RuntimeGitProvider,
  ) {
    return { ...(await fixtureGitProbe.call(this)), defaultBranch: probedBranch };
  });
  onTestFinished(() => {
    probe.mockRestore();
  });
  return { ...fixture, remote };
}

async function respawnAgentFromBrowser(
  db: TestDb,
  caller: ReturnType<typeof appRouter.createCaller>,
  input: Parameters<ReturnType<typeof appRouter.createCaller>["task"]["respawnAgent"]>[0],
) {
  const [owner] = await db.select().from(agents).where(eq(agents.id, input.agentId)).limit(1);
  if (
    owner?.lastLifecycleEventId === null &&
    owner.runtimeId === null &&
    owner.state !== "unknown" &&
    owner.state !== "errored"
  ) {
    const runtimeId = crypto.randomUUID();
    const account = await seedAccount(db, { slug: `respawn-${runtimeId}` });
    await db.insert(runtimes).values({
      id: runtimeId,
      accountId: account.id,
      name: `fixture-${String(input.agentId)}`,
      apiKeyHash: "x",
      status: "disconnected",
      availableAdapters: [],
    });
    await db
      .update(agents)
      .set({ runtimeId, turnIncarnationId: crypto.randomUUID() })
      .where(eq(agents.id, input.agentId));
  }
  const [connectedOwner] = await db
    .select()
    .from(agents)
    .where(eq(agents.id, input.agentId))
    .limit(1);
  if (
    connectedOwner?.lastLifecycleEventId === null &&
    connectedOwner.runtimeId !== null &&
    connectedOwner.turnIncarnationId === null &&
    connectedOwner.errorType !== "execution_repo_invalidated"
  ) {
    await db
      .update(agents)
      .set({ turnIncarnationId: crypto.randomUUID() })
      .where(eq(agents.id, input.agentId));
  }
  await seedAgentLifecycleProjection(db, input.agentId);
  const response = await caller.task.respawnAgent(input);
  await flushBackgroundWork();
  return response;
}

async function setupLiveReplacement(db: TestDb) {
  const { caller, accountId } = await adminCaller(db);
  const { project, role, task } = await setupVerifiedProject(db, caller, accountId);
  const runtimeId = crypto.randomUUID();
  await db.insert(runtimes).values({
    id: runtimeId,
    accountId: accountId,
    name: "manual-replacement-runtime",
    apiKeyHash: "x",
    status: "connected",
    availableAdapters: [{ id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] }],
  });
  await connectTestRuntime(db, runtimeId);
  const [agent] = await db
    .insert(agents)
    .values({
      ...verifiedGitExecution(project.id),
      taskId: task.id,
      runtimeId,
      roleId: role.id,
      state: "errored",
      pid: 4242,
      executionGeneration: 1,
      turnIncarnationId: crypto.randomUUID(),
      sessionId: "retained-session",
      agentConfig: { type: "claude", model: "sonnet" },
      worktreePath: "/retained-worktree",
      branchName: "replacement",
      wireName: "worker",
      instanceIndex: 1,
    })
    .returning();
  if (!agent) throw new Error("missing live replacement fixture");
  await seedAgentLifecycleProjection(db, agent.id);
  const input = {
    commandId: crypto.randomUUID(),
    projectId: project.id,
    taskId: task.id,
    agentId: agent.id,
  };
  return { caller, task, project, agent, runtimeId, input };
}

async function setupPendingInvalidation(
  db: TestDb,
  caller: ReturnType<typeof appRouter.createCaller>,
  accountId: string,
  incarnation: string | null = crypto.randomUUID(),
) {
  const { project, role, task, remote } = await setupVerifiedProject(
    db,
    caller,
    accountId,
    "replacement",
  );
  const runtimeId = crypto.randomUUID();
  await db.insert(runtimes).values({
    id: runtimeId,
    accountId: accountId,
    name: "rt-invalidation",
    apiKeyHash: "x",
    status: "disconnected",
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
  const [agent] = await db
    .insert(agents)
    .values({
      ...verifiedGitExecution(project.id),
      taskId: task.id,
      runtimeId,
      roleId: role.id,
      state: "idle",
      pid: 42,
      turnIncarnationId: incarnation,
      agentConfig: { type: "claude", model: "opus" },
      worktreePath: "/old-worktree",
      branchName: "old",
      wireName: "coordinator",
      instanceIndex: 1,
      sessionId: "old-session",
    })
    .returning();
  if (!agent) throw new Error("agent insert failed");
  await db
    .update(projectGitRemotes)
    .set({ defaultBranch: "replacement" })
    .where(eq(projectGitRemotes.id, remote.id));
  await db.update(tasks).set({ baseBranch: "replacement" }).where(eq(tasks.id, task.id));
  await invalidateAgentExecutionTargets(db, { executionProjectId: project.id });
  await flushBackgroundWork();
  return {
    project,
    task,
    agent,
    runtimeId,
  };
}

async function acknowledgeInvalidation(db: TestDb, runtimeId: string, agentId: number) {
  const row = must(await removalPending(db, runtimeId, agentId), "invalidation removal");
  await settleAgentDataRemoval(db, row, { done: true });
}

async function setupUnverifiedRestart(db: TestDb, stored: "missing" | "mismatch") {
  const { caller, accountId } = await adminCaller(db);
  const { project, role, task, remote } = await setupVerifiedProject(db, caller, accountId);
  await installTaskStateFixturePreset(db, { taskId: task.id, preset: "executing" });
  const { runtimeId } = await createTestRuntime(db, { accountId });
  await connectTestRuntime(db, runtimeId);
  await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, task.id));
  const repo = verifiedGitExecution(project.id, {
    repoUrl: "https://github.com/o/replaced",
    verifiedOwner: { ...FIXTURE_GIT_ROUTE.verifiedOwner, repositoryId: "456" },
  });
  const [agent] = await db
    .insert(agents)
    .values({
      ...(stored === "mismatch" ? repo : {}),
      taskId: task.id,
      runtimeId,
      roleId: role.id,
      state: "errored",
      turnIncarnationId: crypto.randomUUID(),
      agentConfig: { type: "claude", model: "opus" },
      worktreePath: "/old-worktree",
      branchName: "old",
      wireName: "coordinator",
      instanceIndex: 1,
      sessionId: "old-session",
    })
    .returning();
  const owner = must(agent, "stopped agent");
  await seedAgentLifecycleProjection(db, owner.id);
  const input = {
    commandId: crypto.randomUUID(),
    projectId: project.id,
    taskId: task.id,
    agentId: owner.id,
  };
  return {
    accountId,
    remote,
    agent: owner,
    runtimeId,
    taskId: task.id,
    start: () => caller.task.respawnAgent(input),
    current: async () =>
      must((await db.select().from(agents).where(eq(agents.id, owner.id)))[0], "agent"),
    removals: () =>
      db.select().from(agentDataRemovals).where(eq(agentDataRemovals.agentId, owner.id)),
  };
}

async function setupCatalogFirstStart(db: TestDb, codeTarget = false) {
  const { caller, task, project, agent, runtimeId, input } = await setupLiveReplacement(db);
  const adapters = (efforts: string[]) => [
    {
      id: "claude" as const,
      name: "Claude",
      models: [
        { id: "sonnet", efforts },
        { efforts: [], id: "opus" },
      ],
    },
  ];
  const authority = must(authorityForRuntime(runtimeId), "runtime authority");
  const setCatalog = (efforts: string[]) =>
    db
      .update(runtimes)
      .set({ availableAdapters: adapters(efforts) })
      .where(eq(runtimes.id, runtimeId));
  await setCatalog(["low", "medium"]);
  await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, task.id));
  const target = codeTarget
    ? await installTestCodeTarget(db, task.id, {
        branch: "feature/exact-head",
        remoteHeadSha: null,
      })
    : null;
  const codeTargetLaunch = target ? freezeCodeTargetLaunch(target.task) : undefined;
  const config = { type: "claude" as const, model: "sonnet", effort: "medium" };
  await db
    .update(agents)
    .set({
      state: "unknown",
      pid: null,
      sessionId: null,
      wireName: "coordinator",
      agentConfig: config,
      ...(target ? { branchName: target.target.branch } : {}),
    })
    .where(eq(agents.id, agent.id));
  await seedAgentLifecycleProjection(db, agent.id);
  await installTaskStateFixturePreset(db, { taskId: task.id, preset: "executing" });
  const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, task.id));
  const effectId = ulid();
  await db.insert(taskEffects).values({
    id: effectId,
    effectKind: "runtime_spawn",
    taskId: task.id,
    target: String(agent.id),
    agentId: String(agent.id),
    runtimeId,
    executionGeneration: agent.executionGeneration,
    spawnIncarnationId: agent.turnIncarnationId,
    originKey: `lifecycle:${must(state?.lastLifecycleEventId, "execution origin")}`,
    originCycle: must(state, "task state").cycle,
    payload: {
      firstStart: true,
      restartBudget: "charge",
      requestId: ulid(),
      ...(codeTargetLaunch ? { codeTargetLaunch } : {}),
      effectiveLaunch: await resolveEffectiveFirstStartLaunchSpec({
        runtimeId,
        activeConnectionId: authority.connectionId,
        activeConnectionSeq: authority.activeConnectionSeq,
        availableAdapters: adapters(["low", "medium"]),
        config,
      }),
    },
  });
  const assignmentId = ulid();
  await db.insert(pendingAgentInputs).values({
    id: assignmentId,
    taskId: task.id,
    targetAgentId: agent.id,
    kind: "task_assignment",
    payload: "Complete the original assignment",
    refId: "initial-task-assignment",
    notificationId: `first-start-assignment:${task.id}:fixture`,
  });
  const writes: Parameters<typeof sendRuntimeCommand>[1][] = [];
  vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
    await runSendBoundary(args);
    writes.push(args[1]);
    return {
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "commandAck",
      commandId: String(args[4]),
      accepted: true,
    };
  });
  return {
    caller,
    task,
    project,
    agent,
    input,
    effectId,
    assignmentId,
    codeTargetLaunch,
    setCatalog,
    writes,
    runtimeId,
    authority,
  };
}

describe("task.respawnAgent", () => {
  it("sends the committed first-start model and effort after compatible catalog drift", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await setupCatalogFirstStart(db);
      await f.setCatalog(["low", "medium", "high"]);
      await db
        .update(agents)
        .set({ agentConfig: { type: "codex", model: "other-model" } })
        .where(eq(agents.id, f.agent.id));
      await runEffectSweep(db, { effectIds: [f.effectId], limit: 1 });
      expect(f.writes).toMatchObject([
        {
          type: "SpawnAgent",
          adapterType: "claude",
          config: { model: "sonnet", effort: "medium" },
        },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["ordinary", "code-target"] as const)(
    "recovers the exact catalog-refused %s first start with the existing browser Start",
    async (kind) => {
      const { db, pglite } = await createTestDatabase();
      const wake = vi.spyOn(runtimeSlotWake, "requestRuntimeSlotWake");
      try {
        const f = await setupCatalogFirstStart(db, kind === "code-target");
        await db
          .update(pendingAgentInputs)
          .set({
            dispatchClaimedAt: new Date(),
            deliveryAttemptId: ulid(),
            sentSpawnIncarnationId: f.agent.turnIncarnationId,
          })
          .where(eq(pendingAgentInputs.id, f.assignmentId));
        await runEffectSweep(db, {
          effectIds: [f.effectId],
          limit: 1,
          afterRuntimeDispatchMarked: async () => {
            await f.setCatalog(["low"]);
          },
        });
        expect(f.writes).toEqual([]);
        expect(wake).toHaveBeenCalledWith(expect.anything(), f.runtimeId);
        const [effect] = await db.select().from(taskEffects).where(eq(taskEffects.id, f.effectId));
        expect(effect).toMatchObject({
          state: "dead",
          attemptState: "dispatched",
          autoStartChargedAt: null,
          result: { catalogRefusedBeforeSend: true },
        });
        const [agent] = await db.select().from(agents).where(eq(agents.id, f.agent.id));
        expect(agent).toMatchObject({
          state: "errored",
          errorType: "spawn_failed",
          autoStartCount: 0,
        });
        const [assignment] = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.id, f.assignmentId));
        expect(assignment).toMatchObject({
          payload: "Complete the original assignment",
          dispatchClaimedAt: null,
          sentSpawnIncarnationId: null,
        });
        const [diagnostic] = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, f.task.id), eq(events.eventType, "AgentStateChanged")));
        expect(
          mapUiEventWireToTranscriptEvent(
            uiEventWireFromRow(must(diagnostic, "catalog diagnostic")),
          ),
        ).toMatchObject({ message: `Agent error: ${FIRST_START_CATALOG_FAILURE}` });

        await respawnAgentFromBrowser(db, f.caller, f.input);
        expect(f.writes).toEqual([]);
        const [refusedAgain] = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, f.effectId));
        expect(refusedAgain).toMatchObject({
          state: "dead",
          attemptState: "claimed",
          result: { catalogRefusedBeforeSend: true },
          payload: { firstStart: true, effectiveLaunch: { model: "sonnet", effort: "medium" } },
        });
        expect(refusedAgain?.spawnIncarnationId).not.toBe(effect?.spawnIncarnationId);
        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.id, f.assignmentId)),
        ).toMatchObject([{ dispatchClaimedAt: null }]);

        await f.setCatalog(["low", "medium"]);
        await respawnAgentFromBrowser(db, f.caller, { ...f.input, commandId: crypto.randomUUID() });
        expect(f.writes).toMatchObject([
          {
            type: "SpawnAgent",
            config: { model: "sonnet", effort: "medium" },
            ...(f.codeTargetLaunch?.mode === "initial"
              ? {
                  gitConfig: {
                    worktree: {
                      type: "Branch",
                      branch: f.codeTargetLaunch.branch,
                      expectedRemoteHeadSha: f.codeTargetLaunch.expectedRemoteHeadSha,
                    },
                  },
                }
              : {}),
          },
        ]);
        const [replacement] = await db.select().from(agents).where(eq(agents.id, f.agent.id));
        const incarnation = must(replacement?.turnIncarnationId, "replacement incarnation");
        await setRuntimeStateStream(db, f.runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
        for (const event of [
          {
            type: "AgentSpawned" as const,
            pid: 5151,
            ...(f.codeTargetLaunch?.mode === "initial"
              ? { checkedOutHeadSha: f.codeTargetLaunch.expectedRemoteHeadSha }
              : {}),
          },
          { type: "AgentStateChanged" as const, state: { newState: "idle" as const } },
        ]) {
          await handleRuntimeSignal(
            identifiedRuntimeSignal({
              ...event,
              agentId: String(f.agent.id),
              executionGeneration: must(replacement, "replacement agent").executionGeneration,
              spawnIncarnationId: incarnation,
            }),
            testSignalContext({
              runtimeId: f.runtimeId,
              connectionId: f.authority.connectionId,
              sessionAuthority: f.authority,
              signalId: crypto.randomUUID(),
            }),
          );
          await flushBackgroundWork();
        }
        await dispatchPendingInputsForAgent(db, f.agent.id);
        expect(
          f.writes
            .filter((write) => write.type === "SendInput")
            .map((write) => write.text)
            .join("\n"),
        ).toContain("Complete the original assignment");
      } finally {
        wake.mockRestore();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["claimed", "dispatched"] as const)(
    "only re-arms a historical catalog-change ambiguity without send evidence (%s)",
    async (attemptState) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await setupCatalogFirstStart(db);
        await db
          .update(taskEffects)
          .set({
            state: "ambiguous",
            attemptState,
            dispatchedAt: attemptState === "dispatched" ? new Date() : null,
            ambiguityDetail: { kind: "runtime_launch_capabilities_changed" },
          })
          .where(eq(taskEffects.id, f.effectId));
        await expect(
          requestBrowserAgentRespawn(db, {
            ...f.input,
            commandId: crypto.randomUUID(),
            userId: must(f.task.createdBy, "task owner"),
            coordinatorConfig: { type: "claude", model: "opus" },
          }),
        ).rejects.toThrow(/first-start selection is already committed/);
        const [owner] = await db.select().from(agents).where(eq(agents.id, f.agent.id));
        expect(owner?.agentConfig).toMatchObject({ model: "sonnet", effort: "medium" });
        await f.setCatalog(["low", "medium", "high"]);
        await respawnAgentFromBrowser(db, f.caller, f.input);
        expect(f.writes).toHaveLength(attemptState === "claimed" ? 1 : 0);
        const [effect] = await db.select().from(taskEffects).where(eq(taskEffects.id, f.effectId));
        expect(effect).toMatchObject({ state: "ambiguous", attemptState: "dispatched" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("lets explicit browser Start revive a validator buried after recycle refusal", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, task, agent, input } = await setupLiveReplacement(db);
      await installTaskStateFixturePreset(db, { taskId: task.id, preset: "executing" });
      await db.update(roles).set({ isValidator: true }).where(eq(roles.id, agent.roleId));
      await db
        .update(agents)
        .set({
          state: "unknown",
          pid: null,
          intentionalStopAt: new Date(),
          stopReason: RECYCLE_STOP_REFUSED_REASON,
        })
        .where(eq(agents.id, agent.id));
      await respawnAgentFromBrowser(db, caller, input);
      expect(vi.mocked(sendRuntimeCommand).mock.calls.map((call) => call[1].type)).toContain(
        "SpawnAgent",
      );
      const [revived] = await db.select().from(agents).where(eq(agents.id, agent.id));
      expect(revived).toMatchObject({ intentionalStopAt: null, stopReason: null });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("replays a recorded Start after the agent reaches working with a PID", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, role, task } = await setupProject(caller, accountId);

      // Seed a connected runtime advertising the role's adapter+model.
      const runtimeId = crypto.randomUUID();
      await db.insert(runtimes).values({
        id: runtimeId,
        accountId: accountId,
        name: "rt",
        apiKeyHash: "x",
        status: "connected",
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
      await connectTestRuntime(db, runtimeId, { localReady: false });

      const [agent] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId,
          roleId: role.id,
          state: "unknown",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/w1",
          branchName: "b1",
          wireName: "coordinator",
          instanceIndex: 1,
        })
        .returning();
      if (!agent) throw new Error("agent insert failed");

      const commandId = crypto.randomUUID();
      const res = await respawnAgentFromBrowser(db, caller, {
        commandId,
        projectId: project.id,
        taskId: task.id,
        agentId: agent.id,
      });
      expect(res.ok).toBe(true);
      const [cardAfterRequest] = await db
        .select({ seq: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, task.id));
      await db.update(agents).set({ state: "working", pid: 4242 }).where(eq(agents.id, agent.id));
      await expect(
        respawnAgentFromBrowser(db, caller, {
          commandId,
          projectId: project.id,
          taskId: task.id,
          agentId: agent.id,
        }),
      ).resolves.toMatchObject({
        ok: true,
        commandOutcome: { replayed: true, committedVersion: null },
      });
      const [cardAfterReplay] = await db
        .select({ seq: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, task.id));
      expect(cardAfterReplay?.seq).toBe(cardAfterRequest?.seq);

      const a = await db.select().from(agents).where(eq(agents.id, agent.id)).limit(1);
      expect(a[0]).toMatchObject({ state: "working", pid: 4242 });
      const [request] = await db
        .select()
        .from(taskEffects)
        .where(
          and(eq(taskEffects.taskId, task.id), eq(taskEffects.effectKind, "agent_spawn_request")),
        );
      expect(request).toMatchObject({
        state: "succeeded",
        target: `${String(agent.id)}:0`,
        payload: { restartBudget: "manual_reset" },
      });
      const children = await db
        .select()
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, task.id), eq(taskEffects.effectKind, "runtime_spawn")));
      expect(children).toHaveLength(1);
      expect(children[0]).toMatchObject({
        state: "pending",
        runtimeId,
        agentId: String(agent.id),
        attemptState: null,
      });
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();

      const evRows = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, task.id), eq(events.eventType, "UserRespawnAgent")));
      expect(evRows).toHaveLength(1);
      const ev = evRows[0];
      if (!ev) throw new Error("expected event");
      if (ev.payload.type !== "UserRespawnAgent") throw new Error("wrong payload type");
      expect(ev.payload.agentId).toBe("coordinator");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not reopen a later failure when replaying a recorded Start", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, role, task } = await setupProject(caller, accountId);
      await installTaskStateFixturePreset(db, { taskId: task.id, preset: "executing" });

      const runtimeId = crypto.randomUUID();
      await db.insert(runtimes).values({
        id: runtimeId,
        accountId: accountId,
        name: "rt",
        apiKeyHash: "x",
        status: "connected",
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
      await connectTestRuntime(db, runtimeId);
      const [agent] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId,
          roleId: role.id,
          state: "unknown",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/w1",
          branchName: "b1",
          wireName: "coordinator",
          instanceIndex: 1,
        })
        .returning();
      if (!agent) throw new Error("agent insert failed");

      const commandId = crypto.randomUUID();
      await expect(
        respawnAgentFromBrowser(db, caller, {
          commandId,
          projectId: project.id,
          taskId: task.id,
          agentId: agent.id,
        }),
      ).resolves.toMatchObject({ ok: true });

      const [executing] = await db
        .select({ lastLifecycleEventId: taskStates.lastLifecycleEventId })
        .from(taskStates)
        .where(eq(taskStates.taskId, task.id));
      if (!executing?.lastLifecycleEventId) throw new Error("task lifecycle head missing");
      const beforeFailure = must(await resolveTaskState(db, task.id), "executing task state");
      await db.transaction((tx) =>
        appendAndProjectTaskLifecycle(tx, {
          taskId: task.id,
          dedupeKey: `test:start-replay-later-failure:${task.id}`,
          previousLifecycleEventId: executing.lastLifecycleEventId,
          source: "runtime",
          payload: {
            type: "TaskFailed",
            cycle: beforeFailure.cycle,
            cause: "agent_exit",
          },
        }),
      );
      const failedState = must(await resolveTaskState(db, task.id), "failed task state");
      expect(failedState).toMatchObject({ phase: "closed", outcome: "error" });
      const [failedProjection] = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, task.id));
      const effectsBeforeReplay = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.taskId, task.id));

      vi.mocked(sendRuntimeCommand).mockClear();
      await expect(
        caller.task.respawnAgent({
          commandId,
          projectId: project.id,
          taskId: task.id,
          agentId: agent.id,
        }),
      ).resolves.toMatchObject({ ok: true });

      expect(await resolveTaskState(db, task.id)).toEqual(failedState);
      expect(await db.select().from(taskStates).where(eq(taskStates.taskId, task.id))).toEqual([
        failedProjection,
      ]);
      expect(await db.select().from(taskEffects).where(eq(taskEffects.taskId, task.id))).toEqual(
        effectsBeforeReplay,
      );
      expect(
        await db
          .select({ id: events.id })
          .from(events)
          .where(and(eq(events.taskId, task.id), eq(events.eventType, "UserRespawnAgent"))),
      ).toHaveLength(1);
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * The prod wedge, from the router the button calls. A second delivery to a
   * dead agent adopts the first one's claim and writes the durable
   * `agent-spawn-owner-adopt:<agent>:<gen>:pending_input` receipt with no
   * restart budget in it. Receipts are forever; the claim they guard is not.
   * Manual Start carries `manual_reset`, so unless the adopt hashes only what
   * its command id keys on, every click from then on raises
   * `TaskStateReplayConflictError` inside the dispatch and the agent stays
   * dead — while a chat message, which arms once and dispatches by effect id,
   * still starts it.
   */
  it("starts an agent whose generation already recorded a budget-less adopt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, role, task } = await setupProject(caller, accountId);

      const runtimeId = crypto.randomUUID();
      await db.insert(runtimes).values({
        id: runtimeId,
        accountId: accountId,
        name: "rt",
        apiKeyHash: "x",
        status: "connected",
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
      await connectTestRuntime(db, runtimeId);

      const [agent] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId,
          roleId: role.id,
          state: "unknown",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/w1",
          branchName: "b1",
          wireName: "coordinator",
          instanceIndex: 1,
        })
        .returning();
      if (!agent) throw new Error("agent insert failed");
      await seedAgentLifecycleProjection(db, agent.id);

      const identity = { taskId: task.id, agentId: agent.id, executionGeneration: 0 };
      const armed = await armAgentSpawnRepairInTransaction(db, identity);
      await armAgentSpawnRepairInTransaction(db, identity);
      // Start arrives with the receipt durable and the claim long settled.
      await db
        .update(taskEffects)
        .set({ state: "succeeded", attemptState: "acked" })
        .where(eq(taskEffects.id, armed?.effectId ?? ""));

      const res = await respawnAgentFromBrowser(db, caller, {
        commandId: crypto.randomUUID(),
        projectId: project.id,
        taskId: task.id,
        agentId: agent.id,
      });

      expect(res.ok).toBe(true);
      const children = await db
        .select()
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, task.id), eq(taskEffects.effectKind, "runtime_spawn")));
      expect(children).toHaveLength(1);
      expect(children[0]).toMatchObject({ payload: { restartBudget: "manual_reset" } });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps an adopted charged Plan wake free after Manual Start", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, role, task } = await setupVerifiedProject(db, caller, accountId);
      await installTaskStateFixturePreset(db, { taskId: task.id, preset: "plan_authoring" });
      const { runtimeId } = await createTestRuntime(db, { accountId });
      await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, task.id));
      const agent = must(
        (
          await db
            .insert(agents)
            .values({
              ...verifiedGitExecution(project.id),
              taskId: task.id,
              runtimeId,
              roleId: role.id,
              state: "unknown",
              pid: null,
              agentConfig: { type: "claude", model: "opus" },
              worktreePath: "/w1",
              branchName: "b1",
              wireName: "coordinator",
              instanceIndex: 1,
              autoStartCount: 29,
              turnIncarnationId: crypto.randomUUID(),
            })
            .returning()
        )[0],
        "Plan coordinator",
      );
      await seedAgentLifecycleProjection(db, agent.id);
      await installExactCurrentPlanSnapshot(db, {
        taskId: task.id,
        planId: ulid(),
        content: "Approved work",
        approvalStatus: "approved",
      });
      await releaseApprovedPlan(db, { taskId: task.id });
      await flushBackgroundWork();
      const wake = must(
        (
          await db
            .select()
            .from(taskEffects)
            .where(and(eq(taskEffects.taskId, task.id), eq(taskEffects.effectKind, "runtime_wake")))
        )[0],
        "offline Plan wake",
      );
      expect(wake).toMatchObject({
        state: "pending",
        runtimeId,
        agentId: String(agent.id),
        payload: { reason: "approved plan release", restartBudget: "charge" },
      });
      const owner = () => db.select().from(agents).where(eq(agents.id, agent.id));
      expect(await owner()).toMatchObject([{ autoStartCount: 29, pid: null, state: "unknown" }]);

      await expect(
        respawnAgentFromBrowser(db, caller, {
          commandId: crypto.randomUUID(),
          projectId: project.id,
          taskId: task.id,
          agentId: agent.id,
        }),
      ).resolves.toMatchObject({ ok: true });
      expect(await owner()).toMatchObject([{ autoStartCount: 0 }]);
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
      expect(
        await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, task.id), eq(events.eventType, "UserRespawnAgent"))),
      ).toMatchObject([
        { payload: { attemptId: wake.id, spawnIncarnationId: wake.spawnIncarnationId } },
      ]);

      const spawned: string[] = [];
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const command = args[1];
        await runSendBoundary(args, () => {
          if (command.type === "SpawnAgent") spawned.push(command.spawnIncarnationId);
        });
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: String(args[4]),
          accepted: true,
        };
      });
      const session = await connectTestRuntime(db, runtimeId);
      vi.mocked(authorityForRuntime).mockReturnValue(
        sessionAuthority(runtimeId, session.connectionId, session.activeConnectionSeq),
      );
      await runEffectSweep(db, { kinds: ["runtime_wake"], effectIds: [wake.id] });
      await flushBackgroundWork();
      expect(spawned).toEqual([wake.spawnIncarnationId]);
      expect(await owner()).toMatchObject([{ autoStartCount: 0, errorType: null }]);
      expect(await db.select().from(taskEffects).where(eq(taskEffects.id, wake.id))).toMatchObject([
        {
          state: "ambiguous",
          autoStartChargedAt: null,
          payload: { restartBudget: "manual_reset" },
        },
      ]);
      const duplicateOwners = await db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, task.id),
            inArray(taskEffects.effectKind, [
              "runtime_wake",
              "runtime_spawn",
              "agent_spawn_request",
            ]),
          ),
        );
      expect(duplicateOwners.map((row) => row.id)).toEqual([wake.id]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("resets counters at manual Start admission", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, role, task } = await setupProject(caller, accountId);

      // Seed a connected runtime advertising the role's adapter+model.
      const runtimeId = crypto.randomUUID();
      await db.insert(runtimes).values({
        id: runtimeId,
        accountId: accountId,
        name: "rt",
        apiKeyHash: "x",
        status: "connected",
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
      await connectTestRuntime(db, runtimeId);

      const [agent] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId,
          roleId: role.id,
          state: "errored",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/w1",
          branchName: "b1",
          wireName: "coordinator",
          instanceIndex: 1,
          restartAttempts: 2,
          autoStartCount: 2,
        })
        .returning();
      if (!agent) throw new Error("agent insert failed");

      const res = await respawnAgentFromBrowser(db, caller, {
        commandId: crypto.randomUUID(),
        projectId: project.id,
        taskId: task.id,
        agentId: agent.id,
      });
      expect(res.ok).toBe(true);

      const a = await db.select().from(agents).where(eq(agents.id, agent.id)).limit(1);
      expect(a[0]).toMatchObject({ restartAttempts: 0, autoStartCount: 0, errorType: null });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("clears a nudge-loop fence at manual admission", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, role, task } = await setupProject(caller, accountId);

      // Seed a connected runtime advertising the role's adapter+model.
      const runtimeId = crypto.randomUUID();
      await db.insert(runtimes).values({
        id: runtimeId,
        accountId: accountId,
        name: "rt",
        apiKeyHash: "x",
        status: "connected",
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
      await connectTestRuntime(db, runtimeId);

      const [agent] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId,
          roleId: role.id,
          state: "errored",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/w1",
          branchName: "b1",
          wireName: "coordinator",
          instanceIndex: 1,
          restartAttempts: 2,
          autoStartCount: 2,
          errorType: "nudge_loop",
        })
        .returning();
      if (!agent) throw new Error("agent insert failed");

      const res = await respawnAgentFromBrowser(db, caller, {
        commandId: crypto.randomUUID(),
        projectId: project.id,
        taskId: task.id,
        agentId: agent.id,
      });
      expect(res.ok).toBe(true);

      const a = await db.select().from(agents).where(eq(agents.id, agent.id)).limit(1);
      expect(a[0]).toMatchObject({ restartAttempts: 0, autoStartCount: 0, errorType: null });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("manual Start replaces a live restart-loop process after StopAgent ACK", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, role, task } = await setupVerifiedProject(db, caller, accountId);

      const runtimeId = crypto.randomUUID();
      await db.insert(runtimes).values({
        id: runtimeId,
        accountId: accountId,
        name: "rt",
        apiKeyHash: "x",
        status: "connected",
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
      await connectTestRuntime(db, runtimeId);

      // A live-but-errored agent: the row is `errored` (e.g. Codex auth failure
      // mid-turn) but its process is still tracked live on the runtime (pid set).
      const [agent] = await db
        .insert(agents)
        .values({
          ...verifiedGitExecution(project.id),
          taskId: task.id,
          runtimeId,
          roleId: role.id,
          state: "errored",
          pid: 4242,
          turnIncarnationId: crypto.randomUUID(),
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/w1",
          branchName: "b1",
          wireName: "coordinator",
          instanceIndex: 1,
        })
        .returning();
      if (!agent) throw new Error("agent insert failed");

      await db
        .update(agents)
        .set({
          sessionId: "retained-session",
          restartAttempts: 5,
          autoStartCount: 30,
          errorType: "restart_loop",
          lastErrorKind: "overloaded",
          lastErrorProviderCode: "serverOverloaded",
          lastErrorMessage: "Model is overloaded",
          systemInputCount: 10,
          retryNotBefore: new Date(Date.now() + 60_000),
          retryReason: "quota_exceeded",
        })
        .where(eq(agents.id, agent.id));
      await seedAgentLifecycleProjection(db, agent.id);
      const commands: string[] = [];
      const inFlightStates: string[] = [];
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        commands.push(args[1].type);
        if (args[1].type === "StopAgent") {
          const [pending] = await db.select().from(agents).where(eq(agents.id, agent.id));
          expect(pending).toMatchObject({ state: "errored", pid: 4242 });
          await db.transaction((tx) => verifyAgentLifecycleProjection(tx, task.id, agent.id));
          const [stop] = await db
            .select({ id: taskEffects.id })
            .from(taskEffects)
            .where(
              and(eq(taskEffects.taskId, task.id), eq(taskEffects.effectKind, "runtime_stop")),
            );
          const [evidence] = await resolveAgentCommandAttempts(db, task.id, [
            must(stop, "missing replacement stop").id,
          ]);
          inFlightStates.push(must(evidence, "missing stop evidence").state);
        }
        return acceptRuntimeCommand(...args);
      });
      const commandId = crypto.randomUUID();
      await respawnAgentFromBrowser(db, caller, {
        commandId,
        projectId: project.id,
        taskId: task.id,
        agentId: agent.id,
      });
      // The Start's attempt is the replacement stop; it resolves as a Start,
      // never as the old process it stopped.
      expect(inFlightStates).toEqual(["pending"]);
      const [stopRow] = await db
        .select()
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, task.id), eq(taskEffects.effectKind, "runtime_stop")));
      const attemptId = must(stopRow, "missing replacement stop").id;
      const recorded = stopRow?.result;
      expect(recorded && "childEffectId" in recorded ? recorded.childEffectId : null).toBeTruthy();
      const [converted] = await resolveAgentCommandAttempts(db, task.id, [attemptId]);
      expect(converted?.state).not.toMatch(/^(dead|failed|ended)$/);
      expect(commands.filter((type) => type === "StopAgent" || type === "SpawnAgent")).toEqual([
        "StopAgent",
        "SpawnAgent",
      ]);
      const [replacement] = await db.select().from(agents).where(eq(agents.id, agent.id));
      expect(replacement).toMatchObject({
        sessionId: "retained-session",
        worktreePath: "/w1",
        restartAttempts: 0,
        autoStartCount: 0,
        retryNotBefore: null,
        retryReason: null,
        intentionalStopAt: null,
        stopReason: null,
        errorType: null,
        lastErrorKind: null,
        lastErrorProviderCode: null,
        lastErrorMessage: null,
        systemInputCount: 0,
      });
      expect(replacement?.turnIncarnationId).not.toBe(agent.turnIncarnationId);
      await db.transaction((tx) => verifyAgentLifecycleProjection(tx, task.id, agent.id));
      await db.update(agents).set({ state: "working", pid: 5151 }).where(eq(agents.id, agent.id));
      const [live] = await resolveAgentCommandAttempts(db, task.id, [attemptId]);
      expect(live?.state).toBe("live");
      await db.update(agents).set({ state: "errored", pid: 4242 }).where(eq(agents.id, agent.id));
      const beforeReplay = commands.length;
      await caller.task.respawnAgent({
        commandId,
        projectId: project.id,
        taskId: task.id,
        agentId: agent.id,
      });
      await flushBackgroundWork();
      expect(commands).toHaveLength(beforeReplay);
      const [other] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          roleId: role.id,
          state: "unknown",
          agentConfig: { type: "claude", model: "sonnet" },
          worktreePath: "",
          branchName: "",
          wireName: "other",
          instanceIndex: 2,
        })
        .returning();
      if (!other) throw new Error("missing other agent");
      await expect(
        caller.task.respawnAgent({
          commandId,
          projectId: project.id,
          taskId: task.id,
          agentId: other.id,
        }),
      ).rejects.toThrow(/different browser request|reused/i);
      expect(commands).toHaveLength(beforeReplay);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("stops a live restart-loop process before a user message can reach its replacement", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, task, project, agent, runtimeId } = await setupLiveReplacement(db);
      await installTaskStateFixturePreset(db, { taskId: task.id, preset: "executing" });
      await db
        .update(agents)
        .set({
          wireName: "coordinator",
          errorType: "restart_loop",
          autoStartCount: 29,
          restartAttempts: 5,
          lastErrorKind: "overloaded",
        })
        .where(eq(agents.id, agent.id));
      const writes: Parameters<typeof sendRuntimeCommand>[1][] = [];
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await runSendBoundary(args);
        writes.push(args[1]);
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: String(args[4]),
          accepted: true,
        };
      });
      const text = "Recover and report what remains";
      await caller.task.sendCoordinatorInput({
        commandId: crypto.randomUUID(),
        projectId: project.id,
        taskId: task.id,
        text,
      });
      await flushBackgroundWork();
      for (const kind of ["runtime_stop", "db_repair", "runtime_spawn"] as const) {
        await runEffectSweep(db, { kinds: [kind] });
        await flushBackgroundWork();
      }

      expect(writes.map((command) => command.type)).toEqual(["StopAgent", "SpawnAgent"]);
      const [replacement] = await db.select().from(agents).where(eq(agents.id, agent.id));
      expect(replacement).toMatchObject({ autoStartCount: 0, restartAttempts: 0, errorType: null });
      const incarnation = must(replacement?.turnIncarnationId, "replacement incarnation missing");
      expect(incarnation).not.toBe(agent.turnIncarnationId);
      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, agent.id));
      expect(pending).toMatchObject([{ kind: "user_chat" }]);
      expect(pending[0]?.payload).toContain(text);

      const authority = must(authorityForRuntime(runtimeId), "test authority missing");
      await setRuntimeStateStream(db, runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
      for (const event of [
        { type: "AgentSpawned" as const, pid: 5151 },
        { type: "AgentStateChanged" as const, state: { newState: "idle" as const } },
      ]) {
        await handleRuntimeSignal(
          identifiedRuntimeSignal({
            ...event,
            agentId: String(agent.id),
            executionGeneration: replacement?.executionGeneration,
            spawnIncarnationId: incarnation,
          }),
          testSignalContext({
            runtimeId,
            connectionId: authority.connectionId,
            sessionAuthority: authority,
            signalId: crypto.randomUUID(),
          }),
        );
        await flushBackgroundWork();
      }
      await dispatchPendingInputsForAgent(db, agent.id);
      const deliveries = writes.filter((command) => command.type === "SendInput");
      expect(deliveries).toMatchObject([{ expectedSpawnIncarnationId: incarnation }]);
      expect(deliveries[0]?.text).toContain(text);
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it("routes legacy manual respawn through the same durable live-process replacement", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { agent, task } = await setupLiveReplacement(db);
      await respawnAgent(db, agent.id, { manual: true });
      await flushBackgroundWork();
      await expectTaskParticipation(db, task.id, task.createdBy);
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.map((call) => call[1].type)
          .filter((type) => type === "StopAgent" || type === "SpawnAgent"),
      ).toEqual(["StopAgent", "SpawnAgent"]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["rejected", "lost_ack"] as const)(
    "keeps a live errored owner when StopAgent is %s",
    async (failure) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { caller, agent, input, runtimeId } = await setupLiveReplacement(db);
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          await runSendBoundary(args);
          throw failure === "rejected"
            ? new CommandAckRejectedError("stop", "permission denied")
            : new CommandAckLostError({
                runtimeId,
                commandId: "stop",
                commandType: "StopAgent",
                dispatchedAt: new Date(),
                message: "lost stop ACK",
              });
        });
        await respawnAgentFromBrowser(db, caller, input);
        const [owner] = await db.select().from(agents).where(eq(agents.id, agent.id));
        expect(owner).toMatchObject({
          state: "errored",
          pid: 4242,
          turnIncarnationId: agent.turnIncarnationId,
          sessionId: agent.sessionId,
        });
        const effects = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.taskId, input.taskId));
        expect(effects.filter((effect) => effect.effectKind === "runtime_spawn")).toHaveLength(0);
        const stop = effects.find((effect) => effect.effectKind === "runtime_stop");
        expect(stop?.state).toBe(failure === "rejected" ? "dead" : "ambiguous");
        await db.transaction((tx) => verifyAgentLifecycleProjection(tx, input.taskId, agent.id));
        const sends = vi.mocked(sendRuntimeCommand).mock.calls.length;
        await caller.task.respawnAgent(input);
        await flushBackgroundWork();
        expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalledTimes(sends);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("recovers a confirmed stop after continuation failure without another StopAgent", async () => {
    const { db, pglite } = await createTestDatabase();
    const admission = vi.spyOn(manualReplacement, "recoverManualAgentReplacement");
    try {
      const { caller, agent, input } = await setupLiveReplacement(db);
      admission.mockRejectedValueOnce(new Error("replacement admission interrupted"));
      await respawnAgentFromBrowser(db, caller, input);
      const effects = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.taskId, input.taskId));
      expect(effects.find((effect) => effect.effectKind === "runtime_stop")?.state).toBe(
        "succeeded",
      );
      const repair = effects.find(
        (effect) =>
          effect.effectKind === "db_repair" &&
          typeof effect.payload === "object" &&
          effect.payload !== null &&
          "repairKey" in effect.payload &&
          String(effect.payload.repairKey).startsWith("manual_replacement:"),
      );
      if (!repair) throw new Error("missing replacement continuation");
      expect(repair.state).toBe("pending");
      await db.transaction((tx) => verifyAgentLifecycleProjection(tx, input.taskId, agent.id));
      await rearmEffect(db, repair.id, { changes: { retryNotBefore: null } });
      await runEffectSweep(db, {
        effectIds: [repair.id],
        limit: 1,
        now: new Date(Date.now() + 60_000),
      });
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.map((call) => call[1].type)
          .filter((type) => type === "StopAgent" || type === "SpawnAgent"),
      ).toEqual(["StopAgent", "SpawnAgent"]);
      await db.transaction((tx) => verifyAgentLifecycleProjection(tx, input.taskId, agent.id));
    } finally {
      admission.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("lets a newer user Stop supersede a replacement while its ACK is in flight", async () => {
    const { db, pglite } = await createTestDatabase();
    let releaseAck: () => void = () => undefined;
    const ackHeld = new Promise<void>((resolve) => {
      releaseAck = resolve;
    });
    let stopStarted: () => void = () => undefined;
    const firstStopStarted = new Promise<void>((resolve) => {
      stopStarted = resolve;
    });
    try {
      const { caller, agent, input } = await setupLiveReplacement(db);
      let stopped = false;
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const ack = await acceptRuntimeCommand(...args);
        if (args[1].type === "StopAgent" && !stopped) {
          stopped = true;
          stopStarted();
          await ackHeld;
        }
        return ack;
      });
      await caller.task.respawnAgent(input);
      await firstStopStarted;
      await caller.task.stopAgent({ ...input, commandId: crypto.randomUUID() });
      releaseAck();
      await flushBackgroundWork();
      expect(
        vi.mocked(sendRuntimeCommand).mock.calls.some((call) => call[1].type === "SpawnAgent"),
      ).toBe(false);
      const [owner] = await db.select().from(agents).where(eq(agents.id, agent.id));
      expect(owner).toMatchObject({
        state: "errored",
        pid: 4242,
        stopReason: "user_stop",
        turnIncarnationId: agent.turnIncarnationId,
      });
      await db.transaction((tx) => verifyAgentLifecycleProjection(tx, input.taskId, agent.id));
    } finally {
      releaseAck();
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["archive", "user_stop"] as const)(
    "refuses a confirmed replacement superseded by %s",
    async (superseding) => {
      const { db, pglite } = await createTestDatabase();
      const admission = vi.spyOn(manualReplacement, "recoverManualAgentReplacement");
      try {
        const { caller, agent, input } = await setupLiveReplacement(db);
        admission.mockRejectedValueOnce(new Error("hold continuation"));
        await respawnAgentFromBrowser(db, caller, input);
        if (superseding === "archive") {
          await db
            .update(tasks)
            .set({ errorArchivedAt: new Date() })
            .where(eq(tasks.id, input.taskId));
        } else {
          await caller.task.stopAgent({ ...input, commandId: crypto.randomUUID() });
          await flushBackgroundWork();
        }
        const effects = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.taskId, input.taskId));
        const repair = effects.find(
          (effect) =>
            effect.effectKind === "db_repair" &&
            typeof effect.payload === "object" &&
            effect.payload !== null &&
            "repairKey" in effect.payload &&
            String(effect.payload.repairKey).startsWith("manual_replacement:"),
        );
        if (!repair) throw new Error("missing replacement continuation");
        await rearmEffect(db, repair.id, { changes: { retryNotBefore: null } });
        await runEffectSweep(db, {
          effectIds: [repair.id],
          limit: 1,
          now: new Date(Date.now() + 60_000),
        });
        expect(
          vi.mocked(sendRuntimeCommand).mock.calls.some((call) => call[1].type === "SpawnAgent"),
        ).toBe(false);
        const [owner] = await db.select().from(agents).where(eq(agents.id, agent.id));
        expect(owner?.turnIncarnationId).toBe(agent.turnIncarnationId);
      } finally {
        admission.mockRestore();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("uses exact exit proof after a lost ACK and fences a delayed old exit", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, agent, input, runtimeId } = await setupLiveReplacement(db);
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        await runSendBoundary(args);
        throw new CommandAckLostError({
          runtimeId,
          commandId: "stop",
          commandType: "StopAgent",
          dispatchedAt: new Date(),
          message: "lost stop ACK",
        });
      });
      await respawnAgentFromBrowser(db, caller, input);
      const [stop] = await db
        .select()
        .from(taskEffects)
        .where(
          and(eq(taskEffects.taskId, input.taskId), eq(taskEffects.effectKind, "runtime_stop")),
        );
      if (!stop) throw new Error("missing replacement stop");
      await db.transaction(async (tx) => {
        const [owner] = await tx.select().from(agents).where(eq(agents.id, agent.id)).for("update");
        if (!owner) throw new Error("missing owner");
        return appendAndProjectAgentLifecycle(tx, {
          taskId: input.taskId,
          agentId: agent.id,
          previousLifecycleEventId: owner.lastLifecycleEventId,
          source: "runtime",
          dedupeKey: "lost-stop-exit",
          subjectAlreadyLocked: true,
          payload: {
            type: "AgentLifecycleExited",
            agentId: agent.id,
            runtimeId,
            executionGeneration: agent.executionGeneration,
            spawnIncarnationId: agent.turnIncarnationId,
            exitCode: 0,
            signal: null,
            reason: "stopped",
            priorState: "errored",
          },
        });
      });
      // The old incarnation's exit proves the stop; the Start stays pending until its replacement runs.
      const [afterExit] = await resolveAgentCommandAttempts(db, input.taskId, [stop.id]);
      expect(afterExit?.state).toBe("pending");
      const repairId = await confirmManualAgentReplacementStop(db, stop, "journal");
      if (!repairId) throw new Error("exact exit did not confirm replacement");
      await runEffectSweep(db, { effectIds: [repairId], limit: 1 });
      const [replacement] = await db.select().from(agents).where(eq(agents.id, agent.id));
      if (!replacement) throw new Error("missing replacement");
      expect(replacement.turnIncarnationId).not.toBe(agent.turnIncarnationId);
      const [converted] = await resolveAgentCommandAttempts(db, input.taskId, [stop.id]);
      expect(converted?.state).not.toMatch(/^(dead|failed|ended)$/);
      const lateExit = await db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: input.taskId,
          agentId: agent.id,
          previousLifecycleEventId: replacement.lastLifecycleEventId,
          source: "runtime",
          dedupeKey: "delayed-old-exit",
          payload: {
            type: "AgentLifecycleExited",
            agentId: agent.id,
            runtimeId,
            executionGeneration: agent.executionGeneration,
            spawnIncarnationId: agent.turnIncarnationId,
            exitCode: 0,
            signal: null,
            reason: "stopped",
          },
        }),
      );
      expect(lateExit.applied).toBe(false);
      await db.transaction((tx) => verifyAgentLifecycleProjection(tx, input.taskId, agent.id));
      const [after] = await db.select().from(agents).where(eq(agents.id, agent.id));
      expect(after?.turnIncarnationId).toBe(replacement.turnIncarnationId);
      expect(after?.state).toBe(replacement.state);
      expect(await confirmManualAgentReplacementStop(db, stop, "journal")).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    { restarted: false, otherExits: false },
    { restarted: false, otherExits: true },
    { restarted: true, otherExits: false },
    { restarted: true, otherExits: true },
  ])(
    "settles a lost replacement stop from the reconnect journal (restarted=$restarted, otherExits=$otherExits)",
    async ({ restarted, otherExits }) => {
      const { closeRuntimeSession } = await import("@/server/runtime/signals");
      const { db, pglite } = await createTestDatabase();
      try {
        const { caller, agent, input, runtimeId } = await setupLiveReplacement(db);
        await db
          .update(runtimes)
          .set({ activeInstanceId: "instance-a" })
          .where(eq(runtimes.id, runtimeId));
        vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
          await runSendBoundary(args);
          throw new CommandAckLostError({
            runtimeId,
            commandId: "stop",
            commandType: "StopAgent",
            dispatchedAt: new Date(),
            message: "lost stop ACK",
          });
        });
        await respawnAgentFromBrowser(db, caller, input);
        const readStop = async () => {
          const [stop] = await db
            .select()
            .from(taskEffects)
            .where(
              and(eq(taskEffects.taskId, input.taskId), eq(taskEffects.effectKind, "runtime_stop")),
            );
          return must(stop, "replacement stop missing");
        };
        const readAgent = async () =>
          must((await db.select().from(agents).where(eq(agents.id, agent.id)))[0], "agent missing");
        expect(await readStop()).toMatchObject({ state: "ambiguous" });

        const closing = must(authorityForRuntime(runtimeId), "runtime authority missing");
        expect(await closeRuntimeSession(db, runtimeId, closing)).toBe("released");
        const authority = registerStubRuntimeSocket(runtimeId);
        await connectTestRuntime(db, runtimeId, { session: authority });
        if (restarted)
          await db
            .update(runtimes)
            .set({ activeInstanceId: "instance-b" })
            .where(eq(runtimes.id, runtimeId));
        expect(await readAgent()).toMatchObject({ state: "unknown", pid: null });

        // Neither another obsolete reason nor another incarnation proves the stop.
        // The first one still ends the snapshot's search for this process, so
        // the snapshot journals no absence and only an exact exit is left.
        const unrelated = [
          { reason: "stale_incarnation", spawnIncarnationId: agent.turnIncarnationId },
          { reason: "sequence_superseded", spawnIncarnationId: crypto.randomUUID() },
        ];
        for (const other of otherExits ? unrelated : []) {
          const owner = await readAgent();
          await db.transaction((tx) =>
            appendAndProjectAgentLifecycle(tx, {
              taskId: input.taskId,
              agentId: agent.id,
              previousLifecycleEventId: owner.lastLifecycleEventId,
              source: "runtime",
              dedupeKey: `other-exit:${other.reason}`,
              preclassifiedObsoleteReason: other.reason,
              payload: {
                type: "AgentLifecycleExited",
                agentId: agent.id,
                runtimeId,
                executionGeneration: agent.executionGeneration,
                spawnIncarnationId: other.spawnIncarnationId,
                exitCode: 0,
                signal: null,
                reason: "stopped",
              },
            }),
          );
          expect(
            await confirmManualAgentReplacementStop(db, await readStop(), "journal"),
          ).toBeNull();
        }

        const send = (signal: Parameters<typeof handleRuntimeSignal>[0]) =>
          handleRuntimeSignal(
            signal,
            testSignalContext({
              runtimeId,
              connectionId: authority.connectionId,
              sessionAuthority: authority,
              signalId: crypto.randomUUID(),
            }),
          );
        const sendExit = (stateSequence: number, spawnIncarnationId: string | null) =>
          send(
            identifiedRuntimeSignal({
              type: "AgentExited",
              agentId: String(agent.id),
              executionGeneration: agent.executionGeneration,
              spawnIncarnationId,
              streamEpoch: TEST_STREAM_EPOCH,
              stateSequence,
              exitCode: 0,
              signal: null,
              exitReason: "stopped",
            }),
          );
        await send(
          activeAgentsSignal([], authority.connectionId, {
            streamEpoch: TEST_STREAM_EPOCH,
            stateSequenceHighWater: 100,
          }),
        );
        await flushBackgroundWork();
        // A restarted runtime cannot answer the lost stop, so its snapshot
        // settles it. The same process can still deliver the exit.
        const settled = otherExits ? "dead" : "succeeded";
        expect(await readStop()).toMatchObject({ state: restarted ? settled : "ambiguous" });
        await sendExit(98, crypto.randomUUID());
        expect(await readStop()).toMatchObject({ state: restarted ? settled : "ambiguous" });
        if (restarted && otherExits) return;
        await sendExit(99, agent.turnIncarnationId);
        expect(await readStop()).toMatchObject({ state: "succeeded" });

        const readRepairs = async () =>
          (
            await db
              .select()
              .from(taskEffects)
              .where(
                and(eq(taskEffects.taskId, input.taskId), eq(taskEffects.effectKind, "db_repair")),
              )
          ).filter((effect) => JSON.stringify(effect.payload).includes("manual_replacement:"));
        await flushBackgroundWork();
        await runEffectSweep(db, { effectIds: (await readRepairs()).map(({ id }) => id) });
        await flushBackgroundWork();
        await sendExit(100, agent.turnIncarnationId);
        await flushBackgroundWork();
        expect(await readRepairs()).toMatchObject([{ state: "succeeded" }]);
        const replacement = await readAgent();
        expect(replacement.turnIncarnationId).not.toBe(agent.turnIncarnationId);
        expect(replacement.stopReason).toBeNull();
        expect(
          vi
            .mocked(sendRuntimeCommand)
            .mock.calls.map(([, command]) => command.type)
            .filter((type) => type === "StopAgent" || type === "SpawnAgent"),
        ).toEqual(["StopAgent", "SpawnAgent"]);
        await db.transaction((tx) => verifyAgentLifecycleProjection(tx, input.taskId, agent.id));
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("fails closed when manual Start of a live agent lacks an exact incarnation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { input, agent, caller } = await setupLiveReplacement(db);
      await db.update(agents).set({ turnIncarnationId: null }).where(eq(agents.id, agent.id));
      await expect(respawnAgentFromBrowser(db, caller, input)).rejects.toThrow(
        /exact process incarnation/i,
      );
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["missing", "mismatch"] as const)(
    "queues one full removal for a manual Restart with a %s execution repository",
    async (stored) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await setupUnverifiedRestart(db, stored);
        const pending = {
          code: "BAD_REQUEST",
          message: "Agent data removal is pending; try again",
        };
        await expect(f.start()).rejects.toMatchObject(pending);
        const [row] = await f.removals();
        expect(row).toMatchObject({
          runtimeId: f.runtimeId,
          agentId: f.agent.id,
          scope: "agent",
          wanted: true,
        });
        expect(await f.current()).toMatchObject({
          errorType: "execution_repo_invalidated",
          executionGeneration: f.agent.executionGeneration + 1,
          sessionId: "old-session",
        });
        await expect(f.start()).rejects.toMatchObject(pending);
        expect((await f.removals()).map(({ id }) => id)).toEqual([row?.id]);
        expect(sendRuntimeCommand).not.toHaveBeenCalled();

        await confirmTestAgentDataRemoval(db, f.runtimeId, f.agent.id, "agent");
        await expect(f.start()).resolves.toMatchObject({ ok: true });
        await flushBackgroundWork();
        expect(await f.removals()).toEqual([]);
        expect(await f.current()).toMatchObject({
          errorType: null,
          executionGeneration: f.agent.executionGeneration + 2,
          executionRepo: { repoUrl: FIXTURE_GIT_ROUTE.repoUrl },
          sessionId: null,
        });
        const [command] = vi.mocked(sendRuntimeCommand).mock.calls.map(([, body]) => body);
        expect(command).toMatchObject({
          type: "SpawnAgent",
          gitConfig: { repoUrl: FIXTURE_GIT_ROUTE.repoUrl },
        });
        expect(command?.type === "SpawnAgent" && command.sessionId).toBeUndefined();
        await expect(f.start()).resolves.toMatchObject({ commandOutcome: { replayed: true } });
        expect(sendRuntimeCommand).toHaveBeenCalledOnce();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([
    ["the task's repository", null],
    ["the task's repository with a pending request", "agent_spawn_request"],
    ["the task's repository with a pending spawn", "runtime_spawn"],
    ["another repository", null],
  ] as const)(
    "starts an agent whose unverified checkout was removed: %s",
    async (saved, pendingStart) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await setupUnverifiedRestart(db, "missing");
        const matches = saved !== "another repository";
        await removeUnverifiedCheckout(db, {
          agentId: f.agent.id,
          projectId: f.remote.projectId,
          sessionId: "old-session",
          ...(matches ? {} : { repoUrl: "https://github.com/o/replaced" }),
        });
        const starts = (kind: "agent_spawn_request" | "runtime_spawn") =>
          db
            .select()
            .from(taskEffects)
            .where(and(eq(taskEffects.taskId, f.taskId), eq(taskEffects.effectKind, kind)));
        if (pendingStart) {
          await db.insert(pendingAgentInputs).values({
            id: ulid(),
            taskId: f.taskId,
            targetAgentId: f.agent.id,
            kind: "review_notice",
            payload: "Continue the task.",
          });
          await armAgentSpawnRepairInTransaction(db, {
            taskId: f.taskId,
            agentId: f.agent.id,
            executionGeneration: f.agent.executionGeneration,
          });
        }
        if (pendingStart === "runtime_spawn")
          await runEffectSweep(db, { kinds: ["agent_spawn_request"], limit: 1 });
        const pending = pendingStart ? await starts(pendingStart) : [];
        expect(pending).toMatchObject(
          pendingStart ? [{ state: "pending", dispatchedAt: null }] : [],
        );
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
        if (!matches) {
          await expect(f.start()).rejects.toMatchObject({
            code: "BAD_REQUEST",
            message: "Agent data removal is pending; try again",
          });
          expect(await f.current()).toMatchObject({ errorType: "execution_repo_invalidated" });
          expect(await f.removals()).toHaveLength(1);
          expect(sendRuntimeCommand).not.toHaveBeenCalled();
          return;
        }
        await expect(f.start()).resolves.toMatchObject({ ok: true });
        await flushBackgroundWork();
        expect(await f.removals()).toEqual([]);
        expect(await f.current()).toMatchObject({
          errorType: null,
          sessionId: "old-session",
          executionRepo: { verifiedOwner: FIXTURE_GIT_ROUTE.verifiedOwner },
        });
        expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, body]) => body)).toMatchObject([
          {
            type: "SpawnAgent",
            sessionId: "old-session",
            gitConfig: { repoUrl: FIXTURE_GIT_ROUTE.repoUrl },
          },
        ]);
        const children = await starts("runtime_spawn");
        expect(children).toMatchObject([{ attemptState: "dispatched" }]);
        if (pendingStart === "runtime_spawn")
          expect(children[0]).toMatchObject({
            id: pending[0]?.id,
            spawnIncarnationId: pending[0]?.spawnIncarnationId,
            payload: { restartBudget: "manual_reset" },
          });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["repository unavailable", "automatic Start"] as const)(
    "does not invalidate or remove a conversation for %s",
    async (reason) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await setupUnverifiedRestart(db, "missing");
        if (reason === "repository unavailable") {
          await db
            .update(projectGitRemotes)
            .set({ state: "retiring", isDefault: false })
            .where(eq(projectGitRemotes.id, f.remote.id));
          await expect(f.start()).rejects.toMatchObject({
            code: "PRECONDITION_FAILED",
            message: "Task repository or base branch is unavailable",
          });
        } else {
          await respawnAgent(db, f.agent.id);
          await flushBackgroundWork();
        }
        const current = await f.current();
        expect(current.sessionId).toBe("old-session");
        expect(current.errorType).not.toBe("execution_repo_invalidated");
        expect(await f.removals()).toEqual([]);
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["marked", "missing", "pid without runtime"] as const)(
    "checks a manual Restart after runtime deletion (%s)",
    async (scenario) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await setupUnverifiedRestart(db, "missing");
        if (scenario === "marked") {
          await db
            .update(agents)
            .set({ executionProjectId: f.remote.projectId })
            .where(eq(agents.id, f.agent.id));
          await invalidateAgentExecutionTargets(db, { executionProjectId: f.remote.projectId });
          expect((await f.current()).errorType).toBe("execution_repo_invalidated");
        }
        await db.delete(runtimes).where(eq(runtimes.id, f.runtimeId));
        expect((await f.current()).runtimeId).toBeNull();
        const { runtimeId } = await createTestRuntime(db, { accountId: f.accountId });
        await connectTestRuntime(db, runtimeId);
        await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, f.taskId));
        if (scenario === "pid without runtime") {
          await db.update(agents).set({ pid: 42 }).where(eq(agents.id, f.agent.id));
          await expect(f.start()).rejects.toThrow(
            "Manual replacement requires an exact process incarnation",
          );
          expect(await f.removals()).toEqual([]);
          expect(sendRuntimeCommand).not.toHaveBeenCalled();
          return;
        }
        await expect(f.start()).resolves.toMatchObject({ ok: true });
        await flushBackgroundWork();
        expect(await f.removals()).toEqual([]);
        expect(await f.current()).toMatchObject({ runtimeId, errorType: null, sessionId: null });
        expect(
          vi.mocked(sendRuntimeCommand).mock.calls.map(([id, cmd]) => ({ id, cmd })),
        ).toMatchObject([
          {
            id: runtimeId,
            cmd: { type: "SpawnAgent", gitConfig: { repoUrl: FIXTURE_GIT_ROUTE.repoUrl } },
          },
        ]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([false, true])(
    "refuses an offline invalidated Start without arming it, then admits Start after removal (recorded incarnation=%s)",
    async (hasIncarnation) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { caller, accountId } = await adminCaller(db);
        const { project, task, agent, runtimeId } = await setupPendingInvalidation(
          db,
          caller,
          accountId,
          hasIncarnation ? crypto.randomUUID() : null,
        );
        vi.mocked(isRuntimeConnected).mockReturnValue(false);
        const input = {
          commandId: crypto.randomUUID(),
          projectId: project.id,
          taskId: task.id,
          agentId: agent.id,
        };
        await expect(caller.task.respawnAgent(input)).rejects.toMatchObject({
          code: "BAD_REQUEST",
          message: "Agent data removal is pending; try again",
        });
        expect(await removalPending(db, runtimeId, agent.id)).toMatchObject({
          scope: "agent",
          wanted: true,
        });
        expect(
          await db.$count(
            taskEffects,
            and(eq(taskEffects.taskId, task.id), eq(taskEffects.effectKind, "agent_spawn_request")),
          ),
        ).toBe(0);
        expect(
          await db.$count(
            events,
            and(eq(events.taskId, task.id), eq(events.eventType, "UserRespawnAgent")),
          ),
        ).toBe(0);
        expect(sendRuntimeCommand).not.toHaveBeenCalled();

        await acknowledgeInvalidation(db, runtimeId, agent.id);
        await connectTestRuntime(db, runtimeId);
        vi.mocked(isRuntimeConnected).mockReturnValue(true);
        await expect(caller.task.respawnAgent(input)).resolves.toMatchObject({ ok: true });
        await flushBackgroundWork();
        const [current] = await db.select().from(agents).where(eq(agents.id, agent.id));
        expect(current).toMatchObject({
          executionGeneration: 2,
          sessionId: null,
          errorType: null,
          executionRepo: {
            defaultBranch: "replacement",
            verifiedOwner: FIXTURE_GIT_ROUTE.verifiedOwner,
          },
        });
        expect(current?.turnIncarnationId).not.toBe(agent.turnIncarnationId);
        const commands = vi.mocked(sendRuntimeCommand).mock.calls.map(([, c]) => c);
        expect(commands).toMatchObject([
          {
            type: "SpawnAgent",
            agentId: String(agent.id),
            executionGeneration: 2,
            spawnIncarnationId: current?.turnIncarnationId,
            gitConfig: { worktree: { parentBranch: "replacement" } },
          },
        ]);
        const [spawn] = commands;
        expect(spawn?.type === "SpawnAgent" && spawn.sessionId).toBeUndefined();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("returns the runtime's stored removal refusal without creating a Start", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, task, agent, runtimeId } = await setupPendingInvalidation(
        db,
        caller,
        accountId,
      );
      const session = await connectTestRuntime(db, runtimeId);
      const now = new Date();
      const [lease] = await claimDueWakeups(db, {
        lane: "service",
        now,
        limit: 1,
        localSessions: [session],
      });
      if (!lease) throw new Error("Missing removal service lease");
      const reason = "The runtime's session directory is read-only";
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => ({
        ...(await acceptRuntimeCommand(...args)),
        result: { done: false, error: reason },
      }));
      await sendAgentDataRemovals(
        {
          db,
          runtimeId,
          leaseToken: lease.leaseToken,
          leaseNow: () => now,
          authority: must(authorityForRuntime(runtimeId), "connected removal runtime"),
        },
        (row, result) => settleAgentDataRemoval(db, row, result),
      );

      expect(await removalPending(db, runtimeId, agent.id)).toMatchObject({ lastError: reason });
      await expect(
        caller.task.respawnAgent({
          commandId: crypto.randomUUID(),
          projectId: project.id,
          taskId: task.id,
          agentId: agent.id,
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST", message: reason });
      expect(
        await db.$count(
          taskEffects,
          and(eq(taskEffects.taskId, task.id), eq(taskEffects.effectKind, "agent_spawn_request")),
        ),
      ).toBe(0);
      expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, c]) => c.type)).toEqual([
        "RemoveAgent",
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("admits only one concurrent manual Start", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, role, task } = await setupProject(caller, accountId);
      const runtimeId = crypto.randomUUID();
      await db.insert(runtimes).values({
        id: runtimeId,
        accountId: accountId,
        name: "rt-concurrent",
        apiKeyHash: "x",
        status: "connected",
        availableAdapters: [
          { id: "claude", name: "Claude", models: [{ efforts: [], id: "opus" }] },
        ],
      });
      await connectTestRuntime(db, runtimeId);
      const [agent] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId,
          roleId: role.id,
          state: "unknown",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/w1",
          branchName: "b1",
          wireName: "coordinator",
          instanceIndex: 1,
        })
        .returning();
      if (!agent) throw new Error("agent insert failed");
      const requests = await Promise.allSettled([
        respawnAgentFromBrowser(db, caller, {
          commandId: crypto.randomUUID(),
          projectId: project.id,
          taskId: task.id,
          agentId: agent.id,
        }),
        respawnAgentFromBrowser(db, caller, {
          commandId: crypto.randomUUID(),
          projectId: project.id,
          taskId: task.id,
          agentId: agent.id,
        }),
      ]);
      expect(requests.filter((request) => request.status === "fulfilled")).toHaveLength(1);
      expect(requests.filter((request) => request.status === "rejected")).toHaveLength(1);
      expect(
        await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, task.id), eq(events.eventType, "UserRespawnAgent"))),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("dead errored agent (pid null): no StopAgent is sent", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, role, task } = await setupProject(caller, accountId);

      const runtimeId = crypto.randomUUID();
      await db.insert(runtimes).values({
        id: runtimeId,
        accountId: accountId,
        name: "rt",
        apiKeyHash: "x",
        status: "connected",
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
      await connectTestRuntime(db, runtimeId, { localReady: false });

      const [agent] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId,
          roleId: role.id,
          state: "errored",
          pid: null,
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/w1",
          branchName: "b1",
          wireName: "coordinator",
          instanceIndex: 1,
        })
        .returning();
      if (!agent) throw new Error("agent insert failed");

      const res = await respawnAgentFromBrowser(db, caller, {
        commandId: crypto.randomUUID(),
        projectId: project.id,
        taskId: task.id,
        agentId: agent.id,
      });
      expect(res.ok).toBe(true);

      const calls = vi.mocked(sendRuntimeCommand).mock.calls;
      expect(calls.some(([, cmd]) => cmd.type === "StopAgent")).toBe(false);
      expect(calls.some(([, cmd]) => cmd.type === "SpawnAgent")).toBe(false);

      const a = await db.select().from(agents).where(eq(agents.id, agent.id)).limit(1);
      expect(a[0]?.state).toBe("errored");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  async function dormantInvalidation(db: TestDb, worker: boolean, invalidateWorker = false) {
    const { caller, accountId } = await adminCaller(db);
    const { project, task, agent, runtimeId } = await setupPendingInvalidation(
      db,
      caller,
      accountId,
    );
    const anchor = new Date("2026-07-02T11:59:00Z");
    await updateTaskPolicy(db, task.id, {
      kind: "collab",
      deliveryCode: "required",
      origin: "channel",
      runtimeId,
      dormancyStartedAt: anchor,
    });
    await installTaskStateFixturePreset(db, { taskId: task.id, preset: "executing" });
    let agentId = agent.id;
    if (worker) {
      const [teammate] = await db
        .insert(agents)
        .values({
          ...verifiedGitExecution(project.id),
          taskId: task.id,
          runtimeId,
          roleId: agent.roleId,
          state: "unknown",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/worker",
          branchName: "worker",
          wireName: "worker_1",
          instanceIndex: 2,
          turnIncarnationId: crypto.randomUUID(),
        })
        .returning();
      agentId = must(teammate, "worker").id;
      await seedAgentLifecycleProjection(db, agentId);
    }
    await seedAgentLifecycleProjection(db, agent.id);
    const parkedAgents = await db.select().from(agents).where(eq(agents.taskId, task.id));
    expect(
      await applyDormancyPark(db, {
        taskId: task.id,
        now: new Date("2026-07-02T12:00:00Z"),
        anchor,
        agents: parkedAgents,
      }),
    ).toMatchObject({ parked: true });
    if (worker && invalidateWorker) {
      await invalidateAgentExecutionTargets(db, { executionProjectId: project.id });
    }
    const input = {
      taskId: task.id,
      projectId: project.id,
      agentId,
      commandId: crypto.randomUUID(),
    };
    const start = async (commandId = input.commandId) => {
      const result = await caller.task.respawnAgent({ ...input, commandId });
      await flushBackgroundWork();
      expect(result.ok).toBe(true);
    };
    const connect = async () => {
      const session = registerStubRuntimeSocket(runtimeId);
      await connectTestRuntime(db, runtimeId, { session });
      vi.mocked(isRuntimeConnected).mockReturnValue(true);
    };
    const effects = () => db.select().from(taskEffects).where(eq(taskEffects.taskId, task.id));
    const current = async () =>
      must((await db.select().from(agents).where(eq(agents.id, agent.id)))[0], "coordinator");
    const offline = async () => {
      resetRuntimeConnectionsForTests();
      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      await db.update(runtimes).set({ status: "disconnected" }).where(eq(runtimes.id, runtimeId));
    };
    const sweep = async (
      kind: "db_repair" | "agent_spawn_request" | "runtime_stop" | "runtime_wake" | "runtime_spawn",
    ) => {
      const ids = (await effects())
        .filter((e) => e.effectKind === kind && e.state === "pending")
        .map((e) => e.id);
      for (const id of ids) await rearmEffect(db, id, { clearRetryGate: true });
      if (ids.length) await runEffectSweep(db, { kinds: [kind], effectIds: ids });
    };
    const confirmWake = async () => {
      const replacement = await current();
      const authority = must(authorityForRuntime(runtimeId), "wake authority");
      await setRuntimeStateStream(db, runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "AgentSpawned",
          pid: 5151,
          agentId: String(agent.id),
          executionGeneration: replacement.executionGeneration,
          spawnIncarnationId: must(replacement.turnIncarnationId, "wake incarnation"),
        }),
        testSignalContext({
          runtimeId,
          connectionId: authority.connectionId,
          sessionAuthority: authority,
          signalId: crypto.randomUUID(),
        }),
      );
      await flushBackgroundWork();
    };
    return {
      input,
      confirmWake,
      attempt: () => caller.task.respawnAgent(input),
      acknowledge: (id = agent.id) => acknowledgeInvalidation(db, runtimeId, id),
      agentId,
      start,
      connect,
      effects,
      current,
      task,
      agent,
      runtimeId,
      project,
      offline,
      sweep,
    };
  }

  it.each([false, true])(
    "replaces the invalidated dormant coordinator once through Start (worker %s)",
    async (worker) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await dormantInvalidation(db, worker, worker);
        await f.connect();
        const before = await f.effects();
        await expect(f.attempt()).rejects.toThrow("Agent data removal is pending; try again");
        if (worker) {
          await f.acknowledge(f.agentId);
          // A worker Start must also wait for the coordinator's checkout.
          await expect(f.attempt()).rejects.toThrow("Agent data removal is pending; try again");
        }
        expect(await f.effects()).toEqual(before);
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
        await f.acknowledge();
        await f.start();
        await f.start();
        if (worker) {
          await f.confirmWake();
          await f.sweep("agent_spawn_request");
          await f.sweep("runtime_spawn");
        }
        const effects = await f.effects();
        expect(effects.filter((e) => e.effectKind === "runtime_wake")).toHaveLength(1);
        expect(effects.filter((e) => e.effectKind === "runtime_spawn")).toHaveLength(
          worker ? 1 : 0,
        );
        const current = await f.current();
        expect(current).toMatchObject({
          runtimeId: f.runtimeId,
          executionGeneration: 2,
          errorType: null,
          executionRepo: {
            defaultBranch: "replacement",
            verifiedOwner: FIXTURE_GIT_ROUTE.verifiedOwner,
          },
        });
        expect(current.turnIncarnationId).not.toBe(f.agent.turnIncarnationId);
        expect(effects.find((e) => e.effectKind === "runtime_wake")).toMatchObject({
          executionGeneration: 2,
          spawnIncarnationId: current.turnIncarnationId,
          payload: { firstStartParentBranch: "replacement" },
        });
        expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, cmd]) => cmd.type)).toEqual([
          "SpawnAgent",
          ...(worker ? ["SpawnAgent"] : []),
        ]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("restarts the invalidated dormant coordinator without a recorded runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await dormantInvalidation(db, false);
      await db.delete(runtimes).where(eq(runtimes.id, f.runtimeId));
      expect(await f.current()).toMatchObject({
        runtimeId: null,
        errorType: "execution_repo_invalidated",
      });
      const { runtimeId } = await createTestRuntime(db, { accountId: f.project.accountId });
      await connectTestRuntime(db, runtimeId);
      await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, f.task.id));
      await f.start();

      expect(await db.$count(agentDataRemovals, eq(agentDataRemovals.agentId, f.agent.id))).toBe(0);
      expect(await f.current()).toMatchObject({ runtimeId, errorType: null, sessionId: null });
      expect(
        vi.mocked(sendRuntimeCommand).mock.calls.map(([id, cmd]) => ({ id, cmd })),
      ).toMatchObject([
        {
          id: runtimeId,
          cmd: { type: "SpawnAgent", gitConfig: { repoUrl: FIXTURE_GIT_ROUTE.repoUrl } },
        },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["ready", "checkout", "incarnation"] as const)(
    "recovers a pinned invalidated dormant worker Start through scheduler claims: %s",
    async (scenario) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await dormantInvalidation(db, true);
        await f.acknowledge();
        await f.offline();
        const unbound = await db.transaction((tx) =>
          wakeConversationalTaskInTransaction(tx, f.task.id, new Date()),
        );
        expect(unbound.attemptId).toBeTruthy();
        await f.start();
        await f.start();
        const initial = await f.effects();
        const repair = must(
          initial.find((e) => e.effectKind === "db_repair" && e.id !== unbound.attemptId),
          "manual wake",
        );
        const worker = must(
          initial.find((e) => e.effectKind === "agent_spawn_request"),
          "worker request",
        );
        expect(repair.state).toBe("pending");
        expect(worker).toMatchObject({
          state: "pending",
          payload: { coordinatorWakeId: repair.id },
        });
        expect(await f.current()).toMatchObject({
          turnIncarnationId: null,
          executionGeneration: 1,
          sessionId: null,
          worktreePath: "",
        });
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
        if (scenario === "checkout")
          await db.transaction(async (tx) => {
            const remote = await defaultProjectRemote(tx, {
              projectId: f.project.id,
              accountId: f.project.accountId,
            });
            if (!remote) throw new Error("Missing exact fixture repository");
            await retireProjectRemote(tx, remote, "retiring");
          });
        if (scenario === "incarnation")
          await db
            .update(agents)
            .set({ turnIncarnationId: crypto.randomUUID() })
            .where(eq(agents.id, f.agent.id));
        await f.sweep("db_repair");
        await f.sweep("agent_spawn_request");
        if (scenario === "ready") {
          expect((await f.effects()).find((e) => e.id === repair.id)?.state).toBe("pending");
          await f.connect();
          await f.sweep("db_repair");
          await f.sweep("runtime_wake");
          await f.confirmWake();
          await f.sweep("agent_spawn_request");
          await f.sweep("runtime_spawn");
          await f.start();
          const final = await f.effects();
          expect(final.filter((e) => e.effectKind === "runtime_wake")).toHaveLength(1);
          expect(final.filter((e) => e.effectKind === "runtime_spawn")).toHaveLength(1);
          expect(final.find((e) => e.id === unbound.attemptId)?.result).toBeNull();
          expect(await f.current()).toMatchObject({
            executionGeneration: 2,
            runtimeId: f.runtimeId,
          });
          expect(
            vi.mocked(sendRuntimeCommand).mock.calls.filter(([, c]) => c.type === "SpawnAgent"),
          ).toHaveLength(2);
        } else {
          await f.start();
          const final = await f.effects();
          const refused = must(
            final.find((e) => e.id === repair.id),
            "refused wake",
          );
          expect(refused).toMatchObject({ state: "dead", result: null });
          expect(refused.lastError).toMatch(/cleanup|checkout|owner/i);
          expect(final.find((e) => e.id === worker.id)).toMatchObject({
            result: null,
            lastError: refused.lastError,
          });
          expect(
            final.filter(
              (e) => e.effectKind === "runtime_wake" || e.effectKind === "runtime_spawn",
            ),
          ).toHaveLength(0);
          expect(await resolveTaskState(db, f.task.id)).toMatchObject({ assessMode: "dormant" });
          expect(await resolveAgentCommandAttempts(db, f.task.id, [worker.id])).toMatchObject([
            { state: "dead", reason: refused.lastError },
          ]);
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["worker-first", "wake-first", "refused", "displaced", "start-failure"] as const)(
    "reserves the pinned slot for the exact dormant coordinator: %s",
    async (mode) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await dormantInvalidation(db, true);
        await f.acknowledge();
        await f.offline();
        await f.start();
        const worker = must(
          (await f.effects()).find((e) => e.effectKind === "agent_spawn_request"),
          "dependent worker",
        );
        const old = new Date(Date.now() - RETRY_GIVE_UP_MS - 60000);
        await db
          .update(runtimes)
          .set({ maxAgents: 1, connectedAt: old })
          .where(eq(runtimes.id, f.runtimeId));
        await f.connect();
        await f.sweep("db_repair");
        const wake = must(
          (await f.effects()).find((e) => e.effectKind === "runtime_wake"),
          "pending coordinator",
        );
        expect(wake.state).toBe("pending");
        const writes: string[] = [];
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          const ack = await acceptRuntimeCommand(...args);
          if (args[1].type === "SpawnAgent") {
            writes.push(args[1].agentId);
            if (mode === "refused") throw new CommandAckRejectedError("wake", "spawn failed");
          }
          return ack;
        });
        if (mode !== "wake-first") {
          const leased = mode === "refused";
          await db
            .update(taskEffects)
            .set({
              retryAttempts: 1,
              retryFirstFailedAt: old,
              retryLastError:
                mode === "start-failure" ? "spawn failed" : "Waiting for coordinator wake",
              ...(leased
                ? {
                    state: "leased" as const,
                    leaseToken: crypto.randomUUID(),
                    leaseExpiresAt: old,
                    attemptState: "claimed" as const,
                  }
                : {}),
            })
            .where(eq(taskEffects.id, worker.id));
          if (leased) expect(await sweepExpiredLeases(db)).toMatchObject({ rearmed: 1 });
          await f.sweep("agent_spawn_request");
          await f.sweep("runtime_spawn");
          expect(writes).toEqual([]);
          const waiting = (await f.effects()).find((e) => e.id === worker.id);
          if (mode === "start-failure") {
            expect(waiting?.state).toBe("dead");
            return;
          }
          expect(waiting).toMatchObject({
            state: "pending",
            result: null,
            retryAttempts: 0,
            retryFirstFailedAt: null,
          });
        }
        await f.sweep("runtime_wake");
        expect(writes).toEqual([String(f.agent.id)]);
        await f.sweep("agent_spawn_request");
        expect((await f.effects()).filter((e) => e.effectKind === "runtime_spawn")).toHaveLength(0);
        if (mode !== "refused") await f.confirmWake();
        if (mode === "displaced")
          await db
            .update(agents)
            .set({ turnIncarnationId: crypto.randomUUID() })
            .where(eq(agents.id, f.agent.id));
        await db.update(runtimes).set({ maxAgents: 2 }).where(eq(runtimes.id, f.runtimeId));
        await f.sweep("agent_spawn_request");
        await f.sweep("runtime_spawn");
        await f.start();
        await f.sweep("agent_spawn_request");
        await f.sweep("runtime_spawn");
        const final = await f.effects();
        if (mode === "refused" || mode === "displaced") {
          expect(writes).toEqual([String(f.agent.id)]);
          expect(final.filter((e) => e.effectKind === "runtime_spawn")).toHaveLength(0);
          const reason =
            mode === "refused"
              ? must(final.find((e) => e.id === wake.id)?.lastError, "wake refusal")
              : "Coordinator wake owner changed";
          expect(await resolveAgentCommandAttempts(db, f.task.id, [worker.id])).toMatchObject([
            { state: "dead", reason },
          ]);
        } else {
          expect(writes).toEqual([String(f.agent.id), String(f.agentId)]);
          expect(final.filter((e) => e.effectKind === "runtime_spawn")).toHaveLength(1);
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("leaves a refused dormant Start unrecorded so the same command can retry", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await dormantInvalidation(db, false);
      await f.connect();
      const notices = () =>
        db
          .select()
          .from(events)
          .where(and(eq(events.taskId, f.task.id), eq(events.eventType, "UserRespawnAgent")));
      const before = await f.effects();
      await expect(f.attempt()).rejects.toThrow("Agent data removal is pending; try again");
      expect(await f.effects()).toEqual(before);
      expect(await notices()).toEqual([]);
      expect(await resolveTaskState(db, f.task.id)).toMatchObject({ assessMode: "dormant" });
      await f.acknowledge();
      await f.start();
      await f.start();
      expect((await f.effects()).filter((e) => e.effectKind === "runtime_wake")).toHaveLength(1);
      expect(await notices()).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("persists a dormant CONVERSATION Start without bypassing its wake owner", async () => {
    // Manual Start accepts exactly the states the dormancy park leaves behind, and
    // writes no task status of its own. Without the un-park the task sits in a
    // released `review` with a running agent: invisible to the sweep (which only
    // selects `running`) and to the scheduler's per-queue active count, yet still
    // charged against the runtime's physical ceiling — the over-dispatch leak
    // dormancy exists to close, reached from behind.
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, role, task } = await setupProject(caller, accountId);

      const runtimeId = crypto.randomUUID();
      await db.insert(runtimes).values({
        id: runtimeId,
        accountId: accountId,
        name: "rt",
        apiKeyHash: "x",
        status: "connected",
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
      await connectTestRuntime(db, runtimeId);

      const dormancyAnchor = new Date("2026-07-01T11:59:00Z");
      await updateTaskPolicy(db, task.id, {
        kind: "collab",
        deliveryCode: "not_required",
        origin: "channel",
        dormancyStartedAt: dormancyAnchor,
      });
      await installTaskStateFixturePreset(db, { taskId: task.id, preset: "executing" });

      const [agent] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId,
          roleId: role.id,
          state: "unknown",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "",
          branchName: "b1",
          wireName: "coordinator",
          instanceIndex: 1,
        })
        .returning();
      if (!agent) throw new Error("agent insert failed");
      const park = await applyDormancyPark(db, {
        taskId: task.id,
        now: new Date("2026-07-01T12:00:00Z"),
        anchor: dormancyAnchor,
        agents: [agent],
      });
      expect(park.parked).toBe(true);
      await db
        .update(agents)
        .set({ autoStartCount: 30, state: "errored", errorType: "restart_loop" })
        .where(eq(agents.id, agent.id));

      const res = await respawnAgentFromBrowser(db, caller, {
        commandId: crypto.randomUUID(),
        projectId: project.id,
        taskId: task.id,
        agentId: agent.id,
      });
      expect(res.ok).toBe(true);

      // The Start joins the task's conversation wake, which runs now: it
      // resumes the task and arms the coordinator's runtime_wake.
      const [audit] = await db
        .select({ payload: events.payload })
        .from(events)
        .where(and(eq(events.taskId, task.id), eq(events.eventType, "UserRespawnAgent")));
      const attemptId =
        audit?.payload.type === "UserRespawnAgent" ? audit.payload.attemptId : undefined;
      const repair = must(
        (
          await db
            .select()
            .from(taskEffects)
            .where(and(eq(taskEffects.taskId, task.id), eq(taskEffects.effectKind, "db_repair")))
        )[0],
        "conversation wake repair",
      );
      expect(attemptId).toBe(repair.id);
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(
            and(eq(taskEffects.taskId, task.id), eq(taskEffects.effectKind, "agent_spawn_request")),
          ),
      ).toHaveLength(0);
      const wake = must(
        (
          await db
            .select()
            .from(taskEffects)
            .where(and(eq(taskEffects.taskId, task.id), eq(taskEffects.effectKind, "runtime_wake")))
        )[0],
        "runtime wake",
      );
      expect(wake.payload).toMatchObject({ restartBudget: "charge" });
      expect(repair.state).toBe("succeeded");
      expect(repair.result).toEqual({
        childEffectId: wake.id,
        spawnIncarnationId: wake.spawnIncarnationId,
        executionGeneration: wake.executionGeneration,
      });
      expect(await resolveTaskState(db, task.id)).toMatchObject({ phase: "execute" });
      // Start resets the loop; only the admitted conversation wake charges it.
      // Its stale park marker must not survive the new process.
      expect(
        (await db.select().from(agents).where(eq(agents.id, agent.id)).limit(1))[0],
      ).toMatchObject({
        intentionalStopAt: null,
        stopReason: null,
        autoStartCount: 1,
        errorType: null,
      });

      // The Start's attempt resolves through the bound wake, not "Starting…" forever.
      expect(await resolveAgentCommandAttempts(db, task.id, [repair.id])).toMatchObject([
        { attemptId: repair.id, state: "converted", incarnationId: wake.spawnIncarnationId },
      ]);
      await db
        .update(agents)
        .set({ pid: 4242, state: "working", turnIncarnationId: wake.spawnIncarnationId })
        .where(eq(agents.id, agent.id));
      expect(await resolveAgentCommandAttempts(db, task.id, [repair.id])).toMatchObject([
        { attemptId: repair.id, state: "live", agentLive: true },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("lifts a backing-off conversation wake's retry gate when Start joins it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, role, task } = await setupProject(caller, accountId);
      // No connected runtime: the eager wake run waits, so its evidence stays pending.
      const runtimeId = crypto.randomUUID();
      await db.insert(runtimes).values({
        id: runtimeId,
        accountId: accountId,
        name: "rt",
        apiKeyHash: "x",
        status: "disconnected",
        availableAdapters: [
          { id: "claude", name: "Claude", models: [{ efforts: [], id: "opus" }] },
        ],
      });
      const anchor = new Date("2026-07-03T11:59:00Z");
      await updateTaskPolicy(db, task.id, {
        kind: "collab",
        deliveryCode: "not_required",
        origin: "channel",
        dormancyStartedAt: anchor,
      });
      await installTaskStateFixturePreset(db, { taskId: task.id, preset: "executing" });
      const agent = must(
        (
          await db
            .insert(agents)
            .values({
              taskId: task.id,
              runtimeId,
              roleId: role.id,
              state: "unknown",
              agentConfig: { type: "claude", model: "opus" },
              worktreePath: "",
              branchName: "b1",
              wireName: "coordinator",
              instanceIndex: 1,
            })
            .returning()
        )[0],
        "agent",
      );
      expect(
        await applyDormancyPark(db, {
          taskId: task.id,
          now: new Date("2026-07-03T12:00:00Z"),
          anchor,
          agents: [agent],
        }),
      ).toMatchObject({ parked: true });
      const deferred = await db.transaction((tx) =>
        wakeConversationalTaskInTransaction(tx, task.id, new Date()),
      );
      const repairId = must(deferred.attemptId ?? undefined, "conversation wake repair");
      const gate = new Date(Date.now() + 5 * 60_000);
      const firstFailedAt = new Date(Date.now() - 20 * 60_000);
      await db
        .update(taskEffects)
        .set({
          availableAt: gate,
          retryNotBefore: gate,
          retryAttempts: 9,
          retryFirstFailedAt: firstFailedAt,
        })
        .where(eq(taskEffects.id, repairId));

      await respawnAgentFromBrowser(db, caller, {
        commandId: crypto.randomUUID(),
        projectId: project.id,
        taskId: task.id,
        agentId: agent.id,
      });
      const repair = must(
        (await db.select().from(taskEffects).where(eq(taskEffects.id, repairId)))[0],
        "repair",
      );
      expect(repair).toMatchObject({
        state: "pending",
        retryNotBefore: null,
        retryFirstFailedAt: firstFailedAt,
      });
      expect(repair.availableAt.getTime()).toBeLessThan(gate.getTime());
      expect(await resolveAgentCommandAttempts(db, task.id, [repairId])).toMatchObject([
        { attemptId: repairId, state: "pending", incarnationId: null },
      ]);

      // A repair that gave up fails the Start with its error.
      await db
        .update(taskEffects)
        .set({ state: "dead", lastError: "no eligible runtime" })
        .where(eq(taskEffects.id, repairId));
      expect(await resolveAgentCommandAttempts(db, task.id, [repairId])).toMatchObject([
        { state: "failed", reason: "no eligible runtime" },
      ]);
      // A wake that converged without arming a process started nothing here.
      await db
        .update(taskEffects)
        .set({ state: "succeeded", lastError: null })
        .where(eq(taskEffects.id, repairId));
      expect(await resolveAgentCommandAttempts(db, task.id, [repairId])).toMatchObject([
        { state: "dead", agentLive: false },
      ]);
      await db.update(agents).set({ pid: 4242, state: "working" }).where(eq(agents.id, agent.id));
      expect(await resolveAgentCommandAttempts(db, task.id, [repairId])).toMatchObject([
        { state: "ended", agentLive: true },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("runs the coordinator wake before converting a dormant worker Start", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, role, task } = await setupProject(caller, accountId);
      const runtimeId = crypto.randomUUID();
      await db.insert(runtimes).values({
        id: runtimeId,
        accountId: accountId,
        name: "rt",
        apiKeyHash: "x",
        status: "connected",
        availableAdapters: [
          { id: "claude", name: "Claude", models: [{ efforts: [], id: "opus" }] },
        ],
      });
      await connectTestRuntime(db, runtimeId);
      await updateTaskPolicy(db, task.id, {
        kind: "collab",
        deliveryCode: "not_required",
        origin: "channel",
      });
      await installTaskStateFixturePreset(db, { taskId: task.id, preset: "executing" });
      const inserted = await db
        .insert(agents)
        .values([
          {
            taskId: task.id,
            runtimeId,
            roleId: role.id,
            state: "unknown" as const,
            agentConfig: { type: "claude" as const, model: "opus" },
            worktreePath: "",
            branchName: "b1",
            wireName: "coordinator",
            instanceIndex: 1,
          },
          {
            taskId: task.id,
            runtimeId,
            roleId: role.id,
            state: "unknown" as const,
            agentConfig: { type: "claude" as const, model: "opus" },
            worktreePath: "/w-worker",
            branchName: "b-worker",
            wireName: "worker_1",
            instanceIndex: 2,
          },
        ])
        .returning();
      const coordinator = must(
        inserted.find((row) => row.wireName === "coordinator"),
        "coordinator",
      );
      const worker = must(
        inserted.find((row) => row.wireName === "worker_1"),
        "worker",
      );
      await seedAgentLifecycleProjection(db, coordinator.id);
      await seedAgentLifecycleProjection(db, worker.id);
      const parkedAgents = await db.select().from(agents).where(eq(agents.taskId, task.id));
      const anchor = new Date("2026-07-02T11:59:00Z");
      await db.update(tasks).set({ dormancyStartedAt: anchor }).where(eq(tasks.id, task.id));
      expect(
        await applyDormancyPark(db, {
          taskId: task.id,
          now: new Date("2026-07-02T12:00:00Z"),
          anchor,
          agents: parkedAgents,
        }),
      ).toMatchObject({ parked: true });

      await respawnAgentFromBrowser(db, caller, {
        commandId: crypto.randomUUID(),
        projectId: project.id,
        taskId: task.id,
        agentId: worker.id,
      });
      // The worker's Start runs the coordinator's wake first; only the resumed
      // task converts the worker's own request into its spawn.
      expect(await resolveTaskState(db, task.id)).toMatchObject({ phase: "execute" });
      expect(
        await db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, task.id),
              eq(taskEffects.effectKind, "runtime_wake"),
              eq(taskEffects.target, String(coordinator.id)),
            ),
          ),
      ).toHaveLength(1);
      const [workerOwner] = await db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, task.id),
            eq(taskEffects.effectKind, "agent_spawn_request"),
            eq(taskEffects.target, `${String(worker.id)}:0`),
          ),
        );
      expect(workerOwner?.state).toBe("succeeded");
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, task.id),
              eq(taskEffects.effectKind, "runtime_spawn"),
              eq(taskEffects.agentId, String(worker.id)),
            ),
          ),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a dormancy park whose snapshot predates a teammate's manual Start", async () => {
    // The sweep reads the live agent set without locks. A Start landing before
    // the park transaction must refuse the park, both while its spawn is still
    // owned and after the teammate's process is live; otherwise the task goes
    // dormant with the teammate's Start swallowed or its process still running.
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, role, task } = await setupProject(caller, accountId);
      const runtimeId = crypto.randomUUID();
      await db.insert(runtimes).values({
        id: runtimeId,
        accountId: accountId,
        name: "rt",
        apiKeyHash: "x",
        status: "connected",
        availableAdapters: [
          { id: "claude", name: "Claude", models: [{ efforts: [], id: "opus" }] },
        ],
      });
      await connectTestRuntime(db, runtimeId);
      await updateTaskPolicy(db, task.id, {
        kind: "collab",
        deliveryCode: "not_required",
        origin: "channel",
      });
      await installTaskStateFixturePreset(db, { taskId: task.id, preset: "executing" });
      const inserted = await db
        .insert(agents)
        .values([
          {
            taskId: task.id,
            runtimeId,
            roleId: role.id,
            state: "idle" as const,
            pid: 4100,
            turnIncarnationId: crypto.randomUUID(),
            agentConfig: { type: "claude" as const, model: "opus" },
            worktreePath: "",
            branchName: "b1",
            wireName: "coordinator",
            instanceIndex: 1,
          },
          {
            taskId: task.id,
            runtimeId,
            roleId: role.id,
            state: "unknown" as const,
            agentConfig: { type: "claude" as const, model: "opus" },
            worktreePath: "/w-worker",
            branchName: "b-worker",
            wireName: "worker_1",
            instanceIndex: 2,
          },
        ])
        .returning();
      const coordinator = must(
        inserted.find((row) => row.wireName === "coordinator"),
        "coordinator",
      );
      const worker = must(
        inserted.find((row) => row.wireName === "worker_1"),
        "worker",
      );
      await seedAgentLifecycleProjection(db, coordinator.id);
      await seedAgentLifecycleProjection(db, worker.id);
      const anchor = new Date("2026-07-04T11:59:00Z");
      await db.update(tasks).set({ dormancyStartedAt: anchor }).where(eq(tasks.id, task.id));
      // The sweep's unlocked read: the stopped worker is not part of the live set.
      const snapshot = await db.select().from(agents).where(eq(agents.id, coordinator.id));

      await respawnAgentFromBrowser(db, caller, {
        commandId: crypto.randomUUID(),
        projectId: project.id,
        taskId: task.id,
        agentId: worker.id,
      });
      const park = () =>
        applyDormancyPark(db, {
          taskId: task.id,
          now: new Date("2026-07-04T12:00:00Z"),
          anchor,
          agents: snapshot,
        });
      expect(await park()).toEqual({ parked: false, lifecycleEventId: null });

      // The worker's process reports: its start owners settle with its PID.
      await db
        .update(taskEffects)
        .set({ state: "succeeded" })
        .where(eq(taskEffects.taskId, task.id));
      await db.update(agents).set({ pid: 4200, state: "working" }).where(eq(agents.id, worker.id));
      expect(await park()).toEqual({ parked: false, lifecycleEventId: null });

      expect(await resolveTaskState(db, task.id)).toMatchObject({ phase: "execute" });
      expect(
        (await db.select().from(tasks).where(eq(tasks.id, task.id)).limit(1))[0],
      ).toMatchObject({ dormantReleasedAt: null, dormancyStartedAt: anchor });
      expect(
        await db
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.taskId, task.id), eq(agents.stopReason, "dormancy_park"))),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves a FINITE task's status alone on manual start", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, role, task } = await setupProject(caller, accountId);
      const runtimeId = crypto.randomUUID();
      await db.insert(runtimes).values({
        id: runtimeId,
        accountId: accountId,
        name: "rt",
        apiKeyHash: "x",
        status: "connected",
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
      await connectTestRuntime(db, runtimeId);
      await installTaskStateFixturePreset(db, { taskId: task.id, preset: "executing" });
      expect(await ensureDeliverableReviewFixture(db, task.id)).toEqual({
        eligible: true,
        flippedToReview: true,
      });

      const [agent] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId,
          roleId: role.id,
          state: "idle",
          pid: 4242,
          turnIncarnationId: crypto.randomUUID(),
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/w1",
          branchName: "b1",
          wireName: "coordinator",
          instanceIndex: 1,
        })
        .returning();
      if (!agent) throw new Error("agent insert failed");
      await seedAgentLifecycleProjection(db, agent.id);
      const [stopping] = await db.select().from(agents).where(eq(agents.id, agent.id));
      if (!stopping?.lastLifecycleEventId || !stopping.turnIncarnationId) {
        throw new Error("released agent lifecycle identity missing");
      }
      await db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: task.id,
          agentId: agent.id,
          dedupeKey: `test:respawn-review-exit:${String(agent.id)}`,
          previousLifecycleEventId: stopping.lastLifecycleEventId,
          source: "runtime",
          payload: {
            type: "AgentLifecycleExited",
            agentId: agent.id,
            runtimeId,
            executionGeneration: stopping.executionGeneration,
            spawnIncarnationId: stopping.turnIncarnationId,
            exitCode: 0,
            signal: null,
            reason: "stopped",
          },
        }),
      );

      await respawnAgentFromBrowser(db, caller, {
        commandId: crypto.randomUUID(),
        projectId: project.id,
        taskId: task.id,
        agentId: agent.id,
      });

      const t = must(
        (await db.select().from(tasks).where(eq(tasks.id, task.id)).limit(1))[0],
        "task",
      );
      expect(await resolveTaskState(db, t.id)).toMatchObject({
        phase: "assess",
        outcome: null,
        assessMode: "deliverable",
      });
      expect(t.dormantReleasedAt).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects agents in idle state (BAD_REQUEST)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, role, task } = await setupProject(caller, accountId);
      const [agent] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId: null,
          roleId: role.id,
          state: "idle",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/w1",
          branchName: "b1",
          wireName: "coordinator",
          instanceIndex: 1,
        })
        .returning();
      if (!agent) throw new Error("agent insert failed");

      await expect(
        respawnAgentFromBrowser(db, caller, {
          commandId: crypto.randomUUID(),
          projectId: project.id,
          taskId: task.id,
          agentId: agent.id,
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" } satisfies Partial<TRPCError>);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects agents in working state (BAD_REQUEST)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, role, task } = await setupProject(caller, accountId);
      const [agent] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId: null,
          roleId: role.id,
          state: "working",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/w1",
          branchName: "b1",
          wireName: "coordinator",
          instanceIndex: 1,
        })
        .returning();
      if (!agent) throw new Error("agent insert failed");

      await expect(
        respawnAgentFromBrowser(db, caller, {
          commandId: crypto.randomUUID(),
          projectId: project.id,
          taskId: task.id,
          agentId: agent.id,
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" } satisfies Partial<TRPCError>);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects agents in dreaming state (BAD_REQUEST)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, role, task } = await setupProject(caller, accountId);
      const [agent] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId: null,
          roleId: role.id,
          state: "dreaming",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/w1",
          branchName: "b1",
          wireName: "coordinator",
          instanceIndex: 1,
        })
        .returning();
      if (!agent) throw new Error("agent insert failed");

      await expect(
        respawnAgentFromBrowser(db, caller, {
          commandId: crypto.randomUUID(),
          projectId: project.id,
          taskId: task.id,
          agentId: agent.id,
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" } satisfies Partial<TRPCError>);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects when the agent belongs to a different task (NOT_FOUND)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, role, task } = await setupProject(caller, accountId);
      const otherTask = must(
        await caller.task.create({
          projectId: project.id,
          workflowId: (await caller.workflow.list({ projectId: project.id }))[0]?.id ?? "",
          slug: "task-2",
          title: "Task 2",
          content: "X",
        }),
        "task",
      );
      const [agent] = await db
        .insert(agents)
        .values({
          taskId: otherTask.id,
          runtimeId: null,
          roleId: role.id,
          state: "errored",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/w1",
          branchName: "b1",
          wireName: "coordinator",
          instanceIndex: 1,
        })
        .returning();
      if (!agent) throw new Error("agent insert failed");

      await expect(
        respawnAgentFromBrowser(db, caller, {
          commandId: crypto.randomUUID(),
          projectId: project.id,
          taskId: task.id,
          agentId: agent.id,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" } satisfies Partial<TRPCError>);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects caller without account membership (UNAUTHORIZED)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // Create first user + org
      const { caller, accountId } = await adminCaller(db);
      const { project, role, task } = await setupProject(caller, accountId);

      // Create a second user without account membership
      const auth = await getAuth();
      const { headers } = await signUpAndCreateOrganization({
        auth,
        email: `b-${Date.now()}@example.com`,
        password: "password12345",
        handle: "other",
        organizationHandle: `org2-${Date.now()}`,
      });
      const otherCtx = await createTRPCContext(headers);
      otherCtx.db = db;
      const otherCaller = appRouter.createCaller(otherCtx);

      const [agent] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId: null,
          roleId: role.id,
          state: "errored",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/w1",
          branchName: "b1",
          wireName: "coordinator",
          instanceIndex: 1,
        })
        .returning();
      if (!agent) throw new Error("agent insert failed");

      // Second user tries to respawn agent in first user's project
      await expect(
        otherCaller.task.respawnAgent({
          commandId: crypto.randomUUID(),
          projectId: project.id,
          taskId: task.id,
          agentId: agent.id,
        }),
      ).rejects.toThrow();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it.each([
    { preset: "closed_success" as const, outcome: "success" as const },
    { preset: "closed_abandoned" as const, outcome: "abandoned" as const },
  ])(
    "rejects manual Start for a terminal $outcome task without mutation",
    async ({ preset, outcome }) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { caller, accountId } = await adminCaller(db);
        const { project, role, task } = await setupProject(caller, accountId);

        const runtimeId = crypto.randomUUID();
        await db.insert(runtimes).values({
          id: runtimeId,
          accountId: accountId,
          name: "rt",
          apiKeyHash: "x",
          status: "connected",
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
        await connectTestRuntime(db, runtimeId);

        await installTaskStateFixturePreset(db, { taskId: task.id, preset });
        const [agent] = await db
          .insert(agents)
          .values({
            taskId: task.id,
            runtimeId,
            roleId: role.id,
            state: "unknown",
            agentConfig: { type: "claude", model: "opus" },
            worktreePath: "/w1",
            branchName: "b1",
            wireName: "coordinator",
            instanceIndex: 1,
          })
          .returning();
        if (!agent) throw new Error("agent insert failed");
        await seedAgentLifecycleProjection(db, agent.id);

        const commandId = crypto.randomUUID();
        const [cardBefore] = await db
          .select({ seq: tasks.cardChangeSeq })
          .from(tasks)
          .where(eq(tasks.id, task.id));
        const effectsBefore = await db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(eq(taskEffects.taskId, task.id));

        await expect(
          caller.task.respawnAgent({
            commandId,
            projectId: project.id,
            taskId: task.id,
            agentId: agent.id,
          }),
        ).rejects.toMatchObject({
          code: "BAD_REQUEST",
          message: "Cannot start an agent for a terminal task",
        } satisfies Partial<TRPCError>);

        expect(await resolveTaskState(db, task.id)).toMatchObject({
          phase: "closed",
          outcome,
        });
        expect(
          await db
            .select({ id: events.id })
            .from(events)
            .where(and(eq(events.taskId, task.id), eq(events.eventType, "UserRespawnAgent"))),
        ).toHaveLength(0);
        expect(
          await db
            .select({ id: taskEffects.id })
            .from(taskEffects)
            .where(eq(taskEffects.taskId, task.id)),
        ).toEqual(effectsBefore);
        const [cardAfter] = await db
          .select({ seq: tasks.cardChangeSeq })
          .from(tasks)
          .where(eq(tasks.id, task.id));
        expect(cardAfter?.seq).toBe(cardBefore?.seq);
        expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("reopens an unarchived failure and admits manual Start", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, role, task } = await setupProject(caller, accountId);

      const runtimeId = crypto.randomUUID();
      await db.insert(runtimes).values({
        id: runtimeId,
        accountId: accountId,
        name: "rt",
        apiKeyHash: "x",
        status: "connected",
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
      await connectTestRuntime(db, runtimeId);

      await installTaskStateFixturePreset(db, { taskId: task.id, preset: "closed_error" });
      const [agent] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId,
          roleId: role.id,
          state: "unknown",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/w1",
          branchName: "b1",
          wireName: "coordinator",
          instanceIndex: 1,
        })
        .returning();
      if (!agent) throw new Error("agent insert failed");
      await seedAgentLifecycleProjection(db, agent.id);

      const stateBefore = must(await resolveTaskState(db, task.id), "task state before Start");
      await expect(
        caller.task.respawnAgent({
          commandId: crypto.randomUUID(),
          projectId: project.id,
          taskId: task.id,
          agentId: agent.id,
        }),
      ).resolves.toMatchObject({ ok: true });

      // The failure was reopened into a fresh cycle rather than refused: the
      // trees and the session the close kept are what Start is reaching for.
      const stateAfter = must(await resolveTaskState(db, task.id), "task state after Start");
      expect(stateAfter).toMatchObject({ phase: "execute", outcome: null });
      expect(stateAfter.cycle).toBe(stateBefore.cycle + 1);
      expect(
        await db
          .select({ id: events.id })
          .from(events)
          .where(and(eq(events.taskId, task.id), eq(events.eventType, "UserRespawnAgent"))),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects manual Start for an archived failure without mutation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, role, task } = await setupProject(caller, accountId);

      const runtimeId = crypto.randomUUID();
      await db.insert(runtimes).values({
        id: runtimeId,
        accountId: accountId,
        name: "rt",
        apiKeyHash: "x",
        status: "connected",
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
      await connectTestRuntime(db, runtimeId);

      await installTaskStateFixturePreset(db, { taskId: task.id, preset: "closed_error" });
      await db.update(tasks).set({ errorArchivedAt: new Date() }).where(eq(tasks.id, task.id));
      const [agent] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId,
          roleId: role.id,
          state: "unknown",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/w1",
          branchName: "b1",
          wireName: "coordinator",
          instanceIndex: 1,
        })
        .returning();
      if (!agent) throw new Error("agent insert failed");
      await seedAgentLifecycleProjection(db, agent.id);

      await expect(
        caller.task.respawnAgent({
          commandId: crypto.randomUUID(),
          projectId: project.id,
          taskId: task.id,
          agentId: agent.id,
        }),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "Task was archived after it failed; duplicate it to continue",
      } satisfies Partial<TRPCError>);

      expect(await resolveTaskState(db, task.id)).toMatchObject({
        phase: "closed",
        outcome: "error",
      });
      expect(
        await db
          .select({ id: events.id })
          .from(events)
          .where(and(eq(events.taskId, task.id), eq(events.eventType, "UserRespawnAgent"))),
      ).toHaveLength(0);
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

/**
 * An errored Claude agent that failed signed out, on a runtime that can send
 * a spawn's first input, whose `ANTHROPIC_API_KEY` was saved after the failed
 * process spawned. The Start carries the auth panel's key-save flag.
 */
async function setupApiKeyRecovery(db: TestDb, opts: { pid?: null } = {}) {
  const fixture = await setupLiveReplacement(db);
  const lastSpawnAt = new Date(Date.now() - 60_000);
  const [runtime] = await db
    .update(runtimes)
    .set({
      capabilities: [SPAWN_CONTINUE_INPUT_CAPABILITY],
      availableAdapters: [
        { id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
        { id: "codex", name: "Codex", models: [{ efforts: [], id: "gpt-5" }] },
      ],
    })
    .where(eq(runtimes.id, fixture.runtimeId))
    .returning();
  await db
    .update(agents)
    .set({ lastErrorKind: "auth_failure", lastSpawnAt, ...opts })
    .where(eq(agents.id, fixture.agent.id));
  await seedSecret(db, {
    accountId: must(runtime, "runtime").accountId,
    scope: "runtime",
    scopeId: fixture.runtimeId,
    name: "ANTHROPIC_API_KEY",
    plaintext: "sk-ant-test-key",
  });
  await db
    .update(secrets)
    .set({ updatedAt: new Date(lastSpawnAt.getTime() + 30_000) })
    .where(and(eq(secrets.scopeId, fixture.runtimeId), eq(secrets.name, "ANTHROPIC_API_KEY")));
  return {
    ...fixture,
    lastSpawnAt,
    plain: fixture.input,
    input: { ...fixture.input, apiKeyRecovery: true as const },
  };
}

async function continueRows(db: TestDb, agentId: number) {
  const rows = await db
    .select()
    .from(events)
    .where(and(eq(events.agentId, agentId), eq(events.eventType, "SystemInput")));
  return rows.filter(
    (row) => row.payload.type === "SystemInput" && row.payload.kind === "resume_continue_nudge",
  );
}

function sentSpawns() {
  return vi
    .mocked(sendRuntimeCommand)
    .mock.calls.map(([, command]) => command)
    .filter((command) => command.type === "SpawnAgent");
}

describe("task.respawnAgent after an API-key save", () => {
  it("resumes the failed turn with one recorded continue after a live replacement", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, agent, input } = await setupApiKeyRecovery(db);
      const atStop: { rows: number; inputs: number }[] = [];
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        if (args[1].type === "StopAgent")
          atStop.push({
            rows: (await continueRows(db, agent.id)).length,
            inputs: vi
              .mocked(sendRuntimeCommand)
              .mock.calls.filter(([, command]) => command.type === "SendInput").length,
          });
        return acceptRuntimeCommand(...args);
      });
      await respawnAgentFromBrowser(db, caller, input);
      expect(atStop).toEqual([{ rows: 0, inputs: 0 }]);
      const rows = await continueRows(db, agent.id);
      expect(rows).toHaveLength(1);
      expect(sentSpawns().map((spawn) => spawn.continueInput)).toEqual([
        { text: RESUME_CONTINUE_NUDGE, triggeringEventId: must(rows[0], "continue row").id },
      ]);
      const nudges = await db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.targetAgentId, agent.id),
            eq(pendingAgentInputs.kind, "resume_continue_nudge"),
          ),
        );
      expect(nudges).toHaveLength(0);
      const sends = vi.mocked(sendRuntimeCommand).mock.calls.length;
      await caller.task.respawnAgent(input);
      await flushBackgroundWork();
      expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalledTimes(sends);
      expect(await continueRows(db, agent.id)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("records no continue for a rejected stop, and continues once on the next flagged Start", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, agent, input } = await setupApiKeyRecovery(db);
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await runSendBoundary(args);
        throw new CommandAckRejectedError("stop", "permission denied");
      });
      await respawnAgentFromBrowser(db, caller, input);
      expect(sentSpawns()).toHaveLength(0);
      expect(await continueRows(db, agent.id)).toHaveLength(0);
      vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
      await caller.task.respawnAgent({ ...input, commandId: crypto.randomUUID() });
      await flushBackgroundWork();
      const rows = await continueRows(db, agent.id);
      expect(rows).toHaveLength(1);
      expect(sentSpawns().map((spawn) => spawn.continueInput)).toEqual([
        { text: RESUME_CONTINUE_NUDGE, triggeringEventId: must(rows[0], "continue row").id },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("continues a processless agent once, also when a second Start adopts its pending request", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, agent, input, runtimeId } = await setupApiKeyRecovery(db, { pid: null });
      // An offline runtime holds the request pending for the second Start.
      await db.update(runtimes).set({ status: "disconnected" }).where(eq(runtimes.id, runtimeId));
      await respawnAgentFromBrowser(db, caller, input);
      expect(sentSpawns()).toHaveLength(0);
      await caller.task.respawnAgent({ ...input, commandId: crypto.randomUUID() });
      await flushBackgroundWork();
      const requests = await db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, input.taskId),
            eq(taskEffects.effectKind, "agent_spawn_request"),
          ),
        );
      expect(requests).toHaveLength(1);
      await connectTestRuntime(db, runtimeId);
      await runEffectSweep(db, {
        effectIds: requests.map((request) => request.id),
        limit: 1,
        now: new Date(Date.now() + 60_000),
      });
      await flushBackgroundWork();
      const children = await db
        .select({ id: taskEffects.id })
        .from(taskEffects)
        .where(
          and(eq(taskEffects.taskId, input.taskId), eq(taskEffects.effectKind, "runtime_spawn")),
        );
      await runEffectSweep(db, {
        effectIds: children.map((child) => child.id),
        limit: 1,
        now: new Date(Date.now() + 60_000),
      });
      await flushBackgroundWork();
      const rows = await continueRows(db, agent.id);
      expect(rows).toHaveLength(1);
      expect(sentSpawns().map((spawn) => spawn.continueInput)).toEqual([
        { text: RESUME_CONTINUE_NUDGE, triggeringEventId: must(rows[0], "continue row").id },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("continues a goal coordinator with the goal's resume text", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { agent, task, runtimeId } = await setupApiKeyRecovery(db);
      const recorded = await db.transaction((tx) =>
        recordRecoveryContinue(tx, {
          task: { id: task.id, kind: "goal" },
          agent: { id: agent.id, wireName: "coordinator" },
          runtimeId,
          dedupeKey: "api-key-recovery:goal:continue",
        }),
      );
      expect(recorded?.text).toBe(GOALIE_RESUME_CONTINUE_NUDGE);
      const rows = await continueRows(db, agent.id);
      expect(rows.map((row) => row.id)).toEqual([recorded?.triggeringEventId]);
      expect(rows[0]?.payload).toMatchObject({ text: GOALIE_RESUME_CONTINUE_NUDGE });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    "flag absent",
    "no API key",
    "key saved before the failed spawn",
    "not Claude",
    "not an auth failure",
    "no session",
    "validator",
    "runtime cannot send a first input",
  ] as const)("restarts plainly when %s", async (variant) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, agent, input, plain, runtimeId, lastSpawnAt } = await setupApiKeyRecovery(db);
      const key = and(eq(secrets.scopeId, runtimeId), eq(secrets.name, "ANTHROPIC_API_KEY"));
      if (variant === "no API key") await db.delete(secrets).where(key);
      if (variant === "key saved before the failed spawn")
        await db
          .update(secrets)
          .set({ updatedAt: new Date(lastSpawnAt.getTime() - 30_000) })
          .where(key);
      if (variant === "not Claude")
        await db
          .update(agents)
          .set({ agentConfig: { type: "codex", model: "gpt-5" } })
          .where(eq(agents.id, agent.id));
      if (variant === "not an auth failure")
        await db.update(agents).set({ lastErrorKind: "overloaded" }).where(eq(agents.id, agent.id));
      if (variant === "no session")
        await db.update(agents).set({ sessionId: null }).where(eq(agents.id, agent.id));
      if (variant === "validator")
        await db.update(roles).set({ isValidator: true }).where(eq(roles.id, agent.roleId));
      if (variant === "runtime cannot send a first input")
        await db.update(runtimes).set({ capabilities: [] }).where(eq(runtimes.id, runtimeId));
      await respawnAgentFromBrowser(db, caller, variant === "flag absent" ? plain : input);
      expect(sentSpawns()).toHaveLength(1);
      expect(sentSpawns()[0]?.continueInput).toBeUndefined();
      expect(await continueRows(db, agent.id)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("sends no continue on a plain Start after the recovery spawn failed", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, agent, input, plain } = await setupApiKeyRecovery(db);
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        if (args[1].type !== "SpawnAgent") return acceptRuntimeCommand(...args);
        await runSendBoundary(args);
        throw new CommandAckRejectedError("spawn", "spawn failed");
      });
      await respawnAgentFromBrowser(db, caller, input);
      expect(sentSpawns().map((spawn) => spawn.continueInput?.text)).toEqual([
        RESUME_CONTINUE_NUDGE,
      ]);
      vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
      await caller.task.respawnAgent({ ...plain, commandId: crypto.randomUUID() });
      await flushBackgroundWork();
      const spawns = sentSpawns();
      expect(spawns).toHaveLength(2);
      expect(spawns[1]?.continueInput).toBeUndefined();
      expect(await continueRows(db, agent.id)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a recovery Start on a paused task without writing anything", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, agent, input, task } = await setupApiKeyRecovery(db);
      await db
        .update(taskStates)
        .set({ pausedAt: new Date(), pausedBy: task.createdBy })
        .where(eq(taskStates.taskId, task.id));
      await seedAgentLifecycleProjection(db, agent.id);
      const effectsBefore = await db
        .select({ id: taskEffects.id })
        .from(taskEffects)
        .where(eq(taskEffects.taskId, task.id));
      const eventsBefore = await db
        .select({ id: events.id })
        .from(events)
        .where(eq(events.taskId, task.id));
      const [agentBefore] = await db.select().from(agents).where(eq(agents.id, agent.id));
      await expect(caller.task.respawnAgent(input)).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "Task execution is paused. Resume the task before restarting the agent.",
      });
      await flushBackgroundWork();
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
      expect(
        await db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(eq(taskEffects.taskId, task.id)),
      ).toEqual(effectsBefore);
      expect(
        await db.select({ id: events.id }).from(events).where(eq(events.taskId, task.id)),
      ).toEqual(eventsBefore);
      expect((await db.select().from(agents).where(eq(agents.id, agent.id)))[0]).toEqual(
        agentBefore,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
