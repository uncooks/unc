import { seedForgeTaskContinuation } from "../helpers/forge-routing";
import { freezeForgeConnection } from "@/server/integrations/forge/authority";
import { processIntegrationDelivery } from "@/server/integrations/routing/processor";
import { drainTaskInputMailbox } from "@/server/integrations/routing/mailbox";
import { integrationInboxDeliveries, taskInputMailbox } from "@/server/db/schema";
import { encryptAppSecret } from "@/server/app-secrets";
import { flushBackgroundWork } from "@/server/engine/background";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { createHash, createHmac } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { ulid } from "ulid";
import {
  agents,
  credentialAccounts,
  appRelations,
  artifacts,
  events,
  pendingAgentInputs,
  projects,
  runtimes,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { projectRepoSelection, requireRepo } from "@/server/engine/repo";
import { setTestDb, type AppDb } from "@/server/db/client";
import { POST as signedWebhookPost } from "@/app/api/webhooks/[projectId]/route";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { ingestProjectWebhook } from "@/server/git/webhook-ingest";
import { WebhookDeliveryConflictError } from "@/server/git/webhook-deliveries";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import {
  appendAndProjectAgentLifecycle,
  appendAndProjectTaskLifecycle,
} from "@/server/lifecycle/projector";
import { resolveTaskState } from "@/server/task-state/resolve";
import { armLifecycleEffects, preallocateEffectIntents } from "@/server/task-state/effects/arm";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

const dispatch = vi.hoisted(() => ({
  gate: null as ReturnType<typeof barrier> | null,
  started: null as null | (() => void),
  sendInputs: 0,
  sendInputPayloads: [] as string[],
  sendInputTargets: [] as string[],
  beforeSendGate: null as ReturnType<typeof barrier> | null,
  beforeSendStarted: null as null | (() => void),
  permissionUserId: "0",
  /** A SendInput payload whose ACK is lost once the gate opens. */
  lostAckPayload: null as string | null,
  spawnTargets: [] as { agentId: string; executionGeneration: number }[],
}));

// Cyclic consumers share the authority, ready-session state and exact send boundary.
vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });

async function configureRuntimeMocks() {
  const connection = await import("@/server/runtime/connection");
  const { sessionAuthority } = await import("@/server/runtime/session-authority");
  vi.mocked(connection.isRuntimeConnected).mockReturnValue(true);
  vi.mocked(connection.runtimeHasCapability).mockReturnValue(false);
  vi.mocked(connection.authorityForRuntime).mockImplementation((runtimeId) => {
    const ready = connection
      .localReadySessions()
      .find((session) => session.runtimeId === runtimeId);
    return ready
      ? sessionAuthority(runtimeId, ready.connectionId, ready.activeConnectionSeq)
      : null;
  });
  const { runSendBoundary, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await import("@/server/runtime/commands");
  vi.mocked(actual.sendRuntimeCommand).mockImplementation(
    checkedRuntimeCommandMock(async (...args: Parameters<typeof actual.sendRuntimeCommand>) => {
      if (args[1].type === "SendInput") {
        dispatch.sendInputs += 1;
        dispatch.sendInputPayloads.push(args[1].text);
        dispatch.sendInputTargets.push(args[1].agentId);
        dispatch.beforeSendStarted?.();
        await dispatch.beforeSendGate?.wait;
      }
      const spawn = args[1].type === "SpawnAgent" ? args[1] : null;
      await runSendBoundary(args, () => {
        if (spawn === null) return;
        dispatch.spawnTargets.push({
          agentId: spawn.agentId,
          executionGeneration: spawn.executionGeneration,
        });
      });
      if (args[1].type === "SendInput") {
        dispatch.started?.();
        await dispatch.gate?.wait;
        if (args[1].text === dispatch.lostAckPayload) {
          const { CommandAckLostError } = await import("@/server/runtime/command-errors");
          throw new CommandAckLostError({
            runtimeId: args[0],
            commandId: args[4] ?? "public-ingress-test",
            commandType: "SendInput",
            dispatchedAt: new Date(),
            message: "lost SendInput ACK",
          });
        }
      }
      if (args[1].type === "ProviderOp") {
        expect(args[1].op.type).toBe("getCollaboratorPermission");
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck" as const,
          commandId: "public-ingress-permission",
          accepted: true,
          result: {
            ok: true as const,
            value: { permission: "write", userId: dispatch.permissionUserId },
          },
        };
      }
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck" as const,
        commandId: "public-ingress-test",
        accepted: true,
      };
    }),
  );
}

vi.mock("@/server/mcp/auth", () => ({
  signMcpJwt: vi.fn(() => Promise.resolve("test-jwt")),
  getMcpJwtSecret: vi.fn(() => "test-secret"),
}));

function ctx(db: PostgresSession["db"], userId: string, accountId: string) {
  const now = new Date();
  return {
    db,
    session: {
      session: {
        id: "public-ingress-session",
        userId,
        expiresAt: new Date(now.getTime() + 86_400_000),
        token: "test",
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: accountId,
      },
      user: {
        id: userId,
        name: "testuser",
        email: "test@example.com",
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

describePostgres("public ingress row replay", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;
  let observer: PostgresSession;
  let httpPool: Pool;
  let nextTaskNumber = 9300;

  beforeAll(async () => {
    await configureRuntimeMocks();
    env = await createPostgresTestEnv({ label: "public_ingress", schema: { kind: "app" } });
    seed = await env.session("seed");
    first = await env.session("first ingress");
    second = await env.session("replayed ingress");
    observer = await env.session("observer");
    httpPool = env.pool(4);
    setTestDb(drizzle({ client: httpPool, relations: appRelations }));
  }, 120_000);

  beforeEach(() => {
    dispatch.gate = null;
    dispatch.started = null;
    dispatch.sendInputs = 0;
    dispatch.sendInputPayloads = [];
    dispatch.sendInputTargets = [];
    dispatch.beforeSendGate = null;
    dispatch.beforeSendStarted = null;
    dispatch.lostAckPayload = null;
    dispatch.spawnTargets = [];
  });

  afterEach(async () => {
    dispatch.gate?.release();
    dispatch.beforeSendGate?.release();
    await flushBackgroundWork();
  });

  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });

  async function attachCoordinatorRuntime(
    fixture: Awaited<ReturnType<typeof scaffoldTask>>,
    runtimeId: string,
    state: "idle" | "unknown",
  ) {
    const [agent] = await seed.db
      .select()
      .from(agents)
      .where(eq(agents.id, fixture.coordinator.id))
      .limit(1);
    if (!agent?.lastLifecycleEventId) throw new Error("coordinator lifecycle baseline missing");
    const spawnIncarnationId = state === "unknown" ? null : crypto.randomUUID();
    await seed.db.transaction(async (tx) => {
      const previousLifecycleEventId =
        spawnIncarnationId === null
          ? agent.lastLifecycleEventId
          : (
              await appendAndProjectAgentLifecycle(tx, {
                taskId: fixture.taskId,
                agentId: agent.id,
                dedupeKey: `test:ingress-runtime:${fixture.taskId}:spawn`,
                previousLifecycleEventId: agent.lastLifecycleEventId,
                source: "system",
                payload: {
                  type: "AgentLifecycleSpawnRequested",
                  agentId: agent.id,
                  runtimeId,
                  executionGeneration: agent.executionGeneration,
                  spawnIncarnationId,
                },
              })
            ).event.id;
      await appendAndProjectAgentLifecycle(tx, {
        taskId: fixture.taskId,
        agentId: agent.id,
        dedupeKey: `test:ingress-runtime:${fixture.taskId}:state`,
        previousLifecycleEventId,
        source: "runtime",
        payload: {
          type: "AgentLifecycleReconciled",
          agentId: agent.id,
          runtimeId,
          executionGeneration: agent.executionGeneration,
          spawnIncarnationId,
          state,
          pid: null,
          turnEpoch: spawnIncarnationId === null ? null : 0,
          runtimeObservedState: state,
          runtimeObservedTurnEpoch: spawnIncarnationId === null ? null : 0,
          runtimeObservedAt: new Date().toISOString(),
        },
      });
    });
  }

  async function authorizeCommenter(fixture: Awaited<ReturnType<typeof scaffoldTask>>) {
    await seed.db
      .update(projects)
      .set({ forgeRepoId: "123" })
      .where(eq(projects.id, fixture.projectId));
    dispatch.permissionUserId = String(fixture.taskNumber);
    await seed.db.insert(credentialAccounts).values({
      id: ulid(),
      providerId: "github",
      accountId: String(fixture.taskNumber),
      userId: fixture.userId,
    });
  }

  async function liveFixture() {
    const fixture = await scaffoldTask(seed.db, {
      withWorker: false,
      coordinatorState: "idle",
      taskNumber: nextTaskNumber++,
      taskSlug: `public-ingress-${String(nextTaskNumber)}`,
    });
    await authorizeCommenter(fixture);
    const { runtimeId } = await createTestRuntime(seed.db, {
      accountId: fixture.accountId,
    });
    await seed.db
      .update(runtimes)
      .set({
        status: "connected",
        activeConnectionId: "ingress-connection",
        activeConnectionSeq: 1,
      })
      .where(eq(runtimes.id, runtimeId));
    await connectTestRuntime(seed.db, runtimeId);
    await attachCoordinatorRuntime(fixture, runtimeId, "idle");
    await seed.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, fixture.taskId));
    const [project] = await seed.db
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, fixture.projectId))
      .limit(1);
    if (!project) throw new Error("project missing");
    return { ...fixture, project };
  }

  async function closedFollowupFixture() {
    const fixture = await scaffoldTask(seed.db, {
      withWorker: true,
      taskStatus: "completed",
      coordinatorState: "unknown",
      workerState: "unknown",
      taskNumber: nextTaskNumber++,
      taskSlug: `closed-ingress-${String(nextTaskNumber)}`,
    });
    await authorizeCommenter(fixture);
    const { runtimeId } = await createTestRuntime(seed.db, {
      accountId: fixture.accountId,
    });
    await seed.db
      .update(runtimes)
      .set({
        status: "connected",
        activeConnectionId: "closed-ingress-connection",
        activeConnectionSeq: 1,
      })
      .where(eq(runtimes.id, runtimeId));
    await connectTestRuntime(seed.db, runtimeId);
    await attachCoordinatorRuntime(fixture, runtimeId, "unknown");
    await seed.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, fixture.taskId));
    const state = await resolveTaskState(seed.db, fixture.taskId);
    const owners = await seed.db.select().from(agents).where(eq(agents.taskId, fixture.taskId));
    if (state?.phase !== "closed" || state.outcome !== "success") {
      throw new Error("closed-success fixture missing");
    }
    const [taskState] = await seed.db
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, fixture.taskId))
      .limit(1);
    if (!taskState?.lastLifecycleEventId) throw new Error("closed lifecycle head missing");
    const closed = await seed.db.transaction((tx) =>
      appendAndProjectTaskLifecycle(tx, {
        taskId: fixture.taskId,
        dedupeKey: `test:closed-ingress-completed:${fixture.taskId}`,
        previousLifecycleEventId: taskState.lastLifecycleEventId,
        source: "user",
        payload: { type: "TaskCompleted", cycle: state.cycle, cause: "user" },
      }),
    );
    if (!closed.applied) throw new Error("closed lifecycle fact did not apply");
    const cleanup = preallocateEffectIntents(
      owners.map((owner) => ({
        kind: "worktree_cleanup" as const,
        target: String(owner.id),
        payload: {
          worktreePath: owner.worktreePath,
          runtimeId: owner.runtimeId,
          executionGeneration: owner.executionGeneration,
          spawnIncarnationId: owner.turnIncarnationId,
        },
      })),
    );
    await seed.db.transaction((tx) =>
      armLifecycleEffects(
        tx,
        {
          taskId: fixture.taskId,
          lifecycleEventId: closed.event.id,
          originCycle: state.cycle,
        },
        cleanup,
      ),
    );
    await seed.db
      .update(taskEffects)
      .set({ state: "succeeded" })
      .where(
        and(
          eq(taskEffects.taskId, fixture.taskId),
          eq(taskEffects.originKey, `lifecycle:${closed.event.id}`),
        ),
      );
    for (const owner of owners) {
      if (!owner.runtimeId || !owner.lastLifecycleEventId) continue;
      const ownerRuntimeId = owner.runtimeId;
      await seed.db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: fixture.taskId,
          agentId: owner.id,
          dedupeKey: `test:closed-ingress-exited:${fixture.taskId}:${String(owner.id)}`,
          previousLifecycleEventId: owner.lastLifecycleEventId,
          source: "runtime",
          payload: {
            type: "AgentLifecycleExited",
            agentId: owner.id,
            runtimeId: ownerRuntimeId,
            executionGeneration: owner.executionGeneration,
            spawnIncarnationId: owner.turnIncarnationId,
            exitCode: 0,
            signal: null,
            reason: "stopped",
          },
        }),
      );
    }
    const secret = `closed-secret-${ulid()}`;
    await seed.db
      .update(projects)
      .set({
        webhookSecret: encryptAppSecret(
          { table: "projects", column: "webhook_secret_ciphertext", rowId: fixture.projectId },
          secret,
        ),
      })
      .where(eq(projects.id, fixture.projectId));
    await seed.db.insert(artifacts).values({
      seq: 1,
      id: ulid(),
      taskId: fixture.taskId,
      agentId: fixture.coordinator.id,
      type: "pr",
      refData: {},
      prNumber: 789,
      prUrl: "https://github.com/o/r/pull/789",
    });
    const [project] = await seed.db
      .select()
      .from(projects)
      .where(eq(projects.id, fixture.projectId))
      .limit(1);
    const [coordinator] = await seed.db
      .select()
      .from(agents)
      .where(eq(agents.id, fixture.coordinator.id))
      .limit(1);
    const [worker] = await seed.db
      .select()
      .from(agents)
      .where(eq(agents.id, fixture.worker?.id ?? -1))
      .limit(1);
    if (!project || !coordinator || !worker) throw new Error("closed follow-up owners missing");
    return { ...fixture, project, coordinator, worker, runtimeId, secret };
  }

  it("serializes concurrent composer retries and repairs response loss", async () => {
    const fixture = await liveFixture();
    const commandId = ulid();
    const input = {
      projectId: fixture.projectId,
      taskId: fixture.taskId,
      commandId,
      text: "deliver once through the composer",
    };
    const gate = barrier();
    dispatch.gate = gate;
    const started = new Promise<void>((resolve) => {
      dispatch.started = resolve;
    });
    const firstCall = taskOrchestrationRouter
      .createCaller(ctx(first.db, fixture.userId, fixture.accountId))
      .sendCoordinatorInput(input);
    await started;
    expect(
      await observer.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, fixture.taskId)),
    ).toHaveLength(1);

    await expect(
      taskOrchestrationRouter
        .createCaller(ctx(second.db, fixture.userId, fixture.accountId))
        .sendCoordinatorInput(input),
    ).resolves.toMatchObject({
      ok: true,
      delivered: false,
      commandOutcome: {
        commandId,
        kind: "sendCoordinatorInput",
        replayed: true,
        state: "accepted",
      },
    });
    const claimedComposerRows = await observer.db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.taskId, fixture.taskId));
    expect(claimedComposerRows).toHaveLength(1);
    expect(claimedComposerRows[0]?.dispatchClaimedAt).toBeInstanceOf(Date);
    expect(typeof claimedComposerRows[0]?.deliveryAttemptId).toBe("string");
    expect(
      (await observer.db.select().from(events).where(eq(events.taskId, fixture.taskId))).filter(
        (row) => row.eventType === "UserChat",
      ),
    ).toHaveLength(1);
    expect(dispatch.sendInputs).toBe(1);

    await expect(firstCall).resolves.toMatchObject({
      ok: true,
      delivered: false,
      commandOutcome: {
        commandId,
        kind: "sendCoordinatorInput",
        replayed: false,
        state: "accepted",
      },
    });
    gate.release();
    await flushBackgroundWork();
    dispatch.gate = null;
    await expect(
      taskOrchestrationRouter
        .createCaller(ctx(second.db, fixture.userId, fixture.accountId))
        .sendCoordinatorInput(input),
    ).resolves.toMatchObject({
      ok: true,
      delivered: false,
      commandOutcome: {
        commandId,
        kind: "sendCoordinatorInput",
        replayed: true,
        state: "accepted",
      },
    });
    expect(dispatch.sendInputs).toBe(1);
    expect(
      await observer.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, fixture.taskId)),
    ).toHaveLength(1);
    await expect(
      taskOrchestrationRouter
        .createCaller(ctx(second.db, fixture.userId, fixture.accountId))
        .sendCoordinatorInput({ ...input, text: "conflicting retry" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("claims a later composer input while an earlier runtime acknowledgement is pending", async () => {
    const fixture = await liveFixture();
    const gate = barrier();
    dispatch.gate = gate;
    const firstStarted = new Promise<void>((resolve) => {
      dispatch.started = resolve;
    });
    const caller = taskOrchestrationRouter.createCaller(
      ctx(first.db, fixture.userId, fixture.accountId),
    );
    const firstCall = caller.sendCoordinatorInput({
      projectId: fixture.projectId,
      taskId: fixture.taskId,
      commandId: ulid(),
      text: "first input awaiting acknowledgement",
    });
    await firstStarted;

    const secondStarted = new Promise<void>((resolve) => {
      dispatch.started = resolve;
    });
    const secondCall = taskOrchestrationRouter
      .createCaller(ctx(second.db, fixture.userId, fixture.accountId))
      .sendCoordinatorInput({
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        commandId: ulid(),
        text: "later input must not wait",
      });
    await secondStarted;

    const claimed = await observer.db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.taskId, fixture.taskId));
    expect(claimed).toHaveLength(2);
    expect(claimed.every((row) => row.dispatchClaimedAt instanceof Date)).toBe(true);
    expect(dispatch.sendInputs).toBe(2);

    await expect(Promise.all([firstCall, secondCall])).resolves.toMatchObject([
      {
        ok: true,
        delivered: false,
        commandOutcome: { kind: "sendCoordinatorInput", replayed: false, state: "accepted" },
      },
      {
        ok: true,
        delivered: false,
        commandOutcome: { kind: "sendCoordinatorInput", replayed: false, state: "accepted" },
      },
    ]);
    gate.release();
    await flushBackgroundWork();
  });

  it("frames a later input while a direct caller's ACK is held and settles that ACK against the claim", async () => {
    const fixture = await liveFixture();
    const directRowId = ulid();
    await seed.db.insert(pendingAgentInputs).values({
      id: directRowId,
      taskId: fixture.taskId,
      targetAgentId: fixture.coordinator.id,
      kind: "review_notice",
      payload: "direct input whose ACK is lost",
      createdAt: new Date(1_000),
    });
    dispatch.lostAckPayload = "direct input whose ACK is lost";
    const gate = barrier();
    dispatch.gate = gate;
    const firstFramed = new Promise<void>((resolve) => {
      dispatch.started = resolve;
    });
    const direct = dispatchPendingInputsForAgent(first.db, fixture.coordinator.id);
    await firstFramed;
    // The direct caller returns at its frame, never at the ACK.
    await expect(direct).resolves.toBe("sent");

    // The lane was released at the first frame: the composer's drain claims
    // and frames the later input while the first ACK is still held.
    const secondFramed = new Promise<void>((resolve) => {
      dispatch.started = resolve;
    });
    const secondCall = taskOrchestrationRouter
      .createCaller(ctx(second.db, fixture.userId, fixture.accountId))
      .sendCoordinatorInput({
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        commandId: ulid(),
        text: "later input frames behind a held ACK",
      });
    await secondFramed;
    expect(dispatch.sendInputs).toBe(2);
    const claimed = await observer.db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.taskId, fixture.taskId));
    expect(claimed).toHaveLength(2);
    expect(claimed.every((row) => row.dispatchClaimedAt instanceof Date)).toBe(true);
    await expect(secondCall).resolves.toMatchObject({ ok: true });

    // The lost ACK settles in background work: ambiguous, so the claim stays.
    gate.release();
    await flushBackgroundWork();
    const [kept] = await observer.db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.id, directRowId));
    expect(kept?.dispatchClaimedAt).toBeInstanceOf(Date);
    expect(dispatch.sendInputs).toBe(2);
  });

  async function continuation(
    fixture: ScaffoldResult & { project: { repoUrl: string | null } },
    number: number,
  ) {
    if (!fixture.project.repoUrl) throw new Error("missing repository");
    const frozen = await freezeForgeConnection(seed.db, {
      accountId: fixture.accountId,
      projectId: fixture.projectId,
      provider: "github",
      repository: { host: "github.com", id: "123", fullPath: "o/r", url: fixture.project.repoUrl },
    });
    if (!frozen) throw new Error("missing frozen continuation authority");
    await seedForgeTaskContinuation(seed.db, { ...fixture, number, frozen });
  }
  async function routeMailbox(fixture: ScaffoldResult) {
    for (const item of await first.db.select().from(integrationInboxDeliveries))
      if (item.status === "pending") await processIntegrationDelivery(first.db, item.id);
    await drainTaskInputMailbox(fixture.taskId, first.db);
  }
  function rawComment(
    fixture: ScaffoldResult,
    number: number,
    id: number,
    body = "@unc deliver once through webhook",
  ) {
    return {
      action: "created",
      repository: { id: 123, html_url: "https://github.com/o/r" },
      sender: { id: fixture.taskNumber, login: "reviewer", type: "User" },
      issue: { number, pull_request: {} },
      comment: {
        id,
        body,
        updated_at: "2026-10-20T10:00:00Z",
        user: { id: fixture.taskNumber, login: "reviewer", type: "User" },
      },
    };
  }
  it("converges webhook receipt retries and concurrent input drains on one delivery", async () => {
    const fixture = await liveFixture();
    await continuation(fixture, 123);
    const raw = rawComment(fixture, 123, 8801);
    const deliveryId = ulid();
    const ingest = (db: AppDb, payload = raw) =>
      ingestProjectWebhook(db, {
        project: { ...fixture.project, ...requireRepo(fixture.project) },
        route: "project",
        event: "issue_comment",
        payload,
        deliveryId,
        payloadHash: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
      });
    expect(await ingest(first.db)).toMatchObject({ outcome: "done" });
    await routeMailbox(fixture);
    const gate = barrier();
    dispatch.gate = gate;
    const started = new Promise<void>((resolve) => {
      dispatch.started = resolve;
    });
    const sending = dispatchPendingInputsForAgent(first.db, fixture.coordinator.id);
    const observed = Promise.allSettled([sending]);
    await Promise.race([started, sending]);
    try {
      expect(await ingest(second.db)).toMatchObject({ outcome: "duplicate" });
      await drainTaskInputMailbox(fixture.taskId, second.db);
      await dispatchPendingInputsForAgent(second.db, fixture.coordinator.id);
      expect(
        await observer.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, fixture.taskId)),
      ).toHaveLength(1);
      expect(
        await observer.db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.taskId, fixture.taskId)),
      ).toHaveLength(1);
      expect(dispatch.sendInputs).toBe(1);
    } finally {
      gate.release();
    }
    expect((await observed)[0].status).toBe("fulfilled");
    await expect(
      ingest(second.db, { ...raw, comment: { ...raw.comment, body: "conflicting retry" } }),
    ).rejects.toBeInstanceOf(WebhookDeliveryConflictError);
    expect(dispatch.sendInputs).toBe(1);
  });

  it("does not reinterpret an open-cycle composer claim as a follow-up after closure", async () => {
    const fixture = await liveFixture();
    const gate = barrier();
    dispatch.gate = gate;
    const started = new Promise<void>((resolve) => {
      dispatch.started = resolve;
    });
    const input = {
      commandId: ulid(),
      expectedCycle: 1,
      projectId: fixture.projectId,
      taskId: fixture.taskId,
      text: "belongs to the closing cycle",
    };
    const request = taskOrchestrationRouter
      .createCaller(ctx(first.db, fixture.userId, fixture.accountId))
      .sendCoordinatorInput(input);
    await started;
    await claimTaskCloseTransition(second.db, fixture.taskId, {
      status: "completed",
      cause: "agent",
      commandId: `test:close:${fixture.taskId}`,
      ingress: "scheduler",
    });
    gate.release();
    await request;
    dispatch.gate = null;
    await taskOrchestrationRouter
      .createCaller(ctx(first.db, fixture.userId, fixture.accountId))
      .sendCoordinatorInput(input);
    const state = await resolveTaskState(observer.db, fixture.taskId);
    expect(state?.phase).toBe("closed");
    expect(state?.cycle).toBe(1);
    const userChats = (
      await observer.db.select().from(events).where(eq(events.taskId, fixture.taskId))
    ).filter((row) => row.eventType === "UserChat");
    expect(userChats).toHaveLength(1);
    expect(userChats[0]?.payload).not.toHaveProperty("followupIntent");
  });

  async function signedComment(
    fixture: ScaffoldResult & { project: { repoUrl: string | null } },
    number: number,
    id: number,
    body: string,
    deliveryId: string,
  ) {
    const secret = "postgres-public-webhook-secret";
    await seed.db
      .update(projects)
      .set({
        webhookSecret: encryptAppSecret(
          { table: "projects", column: "webhook_secret_ciphertext", rowId: fixture.projectId },
          secret,
        ),
      })
      .where(eq(projects.id, fixture.projectId));
    const payload = JSON.stringify(rawComment(fixture, number, id, body));
    return signedWebhookPost(
      new Request(`http://localhost/api/webhooks/${fixture.projectId}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "issue_comment",
          "x-github-delivery": deliveryId,
          "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(payload).digest("hex")}`,
        },
        body: payload,
      }),
      { params: Promise.resolve({ projectId: fixture.projectId }) },
    );
  }
  it("deduplicates a signed HTTP webhook delivery after response loss", async () => {
    const fixture = await liveFixture();
    await continuation(fixture, 456);
    const deliveryId = ulid();
    const send = () => signedComment(fixture, 456, 9901, "@unc signed once", deliveryId);
    expect((await send()).status).toBe(200);
    await routeMailbox(fixture);
    const gate = barrier();
    dispatch.gate = gate;
    const started = new Promise<void>((resolve) => {
      dispatch.started = resolve;
    });
    const sending = dispatchPendingInputsForAgent(first.db, fixture.coordinator.id);
    const observed = Promise.allSettled([sending]);
    await Promise.race([started, sending]);
    try {
      expect((await send()).status).toBe(200);
    } finally {
      gate.release();
    }
    expect((await observed)[0].status).toBe("fulfilled");
    expect((await send()).status).toBe(200);
    await routeMailbox(fixture);
    await dispatchPendingInputsForAgent(first.db, fixture.coordinator.id);
    expect(dispatch.sendInputs).toBe(1);
    expect(
      await observer.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, fixture.taskId)),
    ).toHaveLength(1);
  });
  it("keeps an unaddressed signed closed-task webhook from reopening its conversation", async () => {
    const fixture = await closedFollowupFixture();
    await continuation(fixture, 789);
    const initial = await resolveTaskState(seed.db, fixture.taskId);
    expect((await signedComment(fixture, 789, 9902, "ambient feedback", ulid())).status).toBe(200);
    await routeMailbox(fixture);
    const current = await resolveTaskState(observer.db, fixture.taskId);
    expect(current?.cycle).toBe(initial?.cycle);
    expect(dispatch.spawnTargets).toHaveLength(0);
    expect(
      await observer.db
        .select()
        .from(taskInputMailbox)
        .where(eq(taskInputMailbox.taskId, fixture.taskId)),
    ).toHaveLength(0);
  });
});
