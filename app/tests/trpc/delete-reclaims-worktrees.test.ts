import { createRemoteDeletion } from "@/server/engine/remote-deletion";
import { removalPending } from "@/server/engine/agent-data-removal";
import { sendAgentDataRemovals } from "@/server/engine/agent-data-removal-dispatch";
import { settleAgentDataRemoval } from "@/server/engine/agent-data-removal-settlement";
import { authorityForRuntime, markRuntimeReady } from "@/server/runtime/connection";
import { claimDueWakeups } from "@/server/scheduler/wakeups";
import { insertFixtureCredential } from "../helpers/fixture-authority";
import { seedSecret, seedTestGitPat } from "../helpers/secrets";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { createWireframe as createNeutralElements, wireframeCopy } from "@/lib/wireframe/model";

import { admitAndProcessNow } from "@/server/integrations/routing/admission";
import { processIntegrationDelivery } from "@/server/integrations/routing/processor";
import { POST as postWebhook } from "@/app/api/hooks/w/[endpointId]/route";
import { fixtureOccurrence, registerFixtureProvider } from "../helpers/fixture-provider";
import {
  scaffoldTask,
  createValidatorTopology,
  attachFixtureRepository,
} from "../helpers/fixtures";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { seedValidationRound } from "../helpers/validation-v2-schema";
import * as validationPublication from "@/server/engine/validation-entity-publication";
import * as userSignals from "@/server/engine/user-signals";
import { getAuth } from "@/server/auth/auth";
import { getDb } from "@/server/db/client";
import type { AppDb } from "@/server/db/client";
import {
  classifyHardDeletionError,
  requestHardDeletion,
  type HardDeletionTarget,
} from "@/server/engine/hard-deletion";
import { repositoryDeletionOwner } from "@/server/engine/repository-deletion";
import { beginResultCardDeletion } from "@/server/db/wave1-deletion";
import { LockContentionBusyError } from "@/server/db/lock-contention-busy";
import { drainDueJob } from "../helpers/drain-due-job";
import {
  accounts,
  agents,
  hardDeletionRequests,
  projectHookCleanups,
  integrationConnectionDefaults,
  integrationInbox,
  integrationInboxDeliveries,
  integrationReceipts,
  integrationSubjects,
  projectRoutingKeys,
  projectSubscriptions,
  projectLoops,
  projectLoopRevisions,
  runtimes,
  secrets,
  taskChannels,
  taskInputMailbox,
  taskSubscriptions,
  validations,
  projects,
  tasks,
  taskAttachments,
  wireframeRevisions,
  wireframes,
} from "@/server/db/schema";
import { associateWireframeWithTask, createWireframe } from "@/server/engine/wireframes";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import {
  RUNTIME_PROTOCOL_VERSION,
  controlPlaneToRuntimeMessageSchema,
  type RuntimeCommandBody,
} from "@/server/runtime/protocol";
import WebSocket from "../helpers/runtime-test-websocket";
import { TEST_RUNTIME_INSTANCE_ID, signalEnvelope } from "../helpers/runtime-signal";
import { startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { must } from "../helpers/assert";

/**
 * Build a project + workflow + task and attach a live agent bound to a runtime
 * row, its worktree path set. Returns the ids the assertions need.
 */
async function seedTaskWithLiveAgent(opts: {
  caller: ReturnType<typeof appRouter.createCaller>;
  accountId: string;
  slug: string;
  runtimeId: string;
  worktreePath: string;
}) {
  const { caller, accountId, slug, runtimeId, worktreePath } = opts;
  const db = getDb();
  const project = must(
    await caller.projectRemotes.createForAccount({
      accountId,
      slug,
    }),
    "project",
  );
  const repository = await attachFixtureRepository(
    db,
    { accountId, projectId: project.id },
    {
      repoUrl: "https://github.com/o/r",
      forgeRepoId: "123",
    },
  );
  await seedTestGitPat(db, {
    accountId,
    gitProvider: "github",
    origin: repository.origin,
    repositories: [repository],
    projectIds: [project.id],
  });
  const coord = must(
    await caller.role.create({
      projectId: project.id,
      name: "Coordinator",
      description: "Coordinator",
      systemPrompt: "c",
      agent: { type: "claude", model: "sonnet" },
    }),
    "coord",
  );
  const wf = must(
    await caller.workflow.create({
      projectId: project.id,
      name: "W",
      coordinatorRoleId: coord.id,
      roleIds: [],
    }),
    "workflow",
  );
  const task = must(
    await caller.task.create({
      projectId: project.id,
      workflowId: wf.id,
      slug: `${slug}-t`,
      title: "t",
      content: "x",
    }),
    "task",
  );
  const turnIncarnationId = crypto.randomUUID();
  const [agent] = await db
    .insert(agents)
    .values({
      taskId: task.id,
      runtimeId,
      roleId: coord.id,
      state: "working",
      pid: 1,
      agentConfig: { type: "claude", model: "opus" },
      worktreePath,
      branchName: "b",
      wireName: "coordinator",
      instanceIndex: 1,
      turnIncarnationId,
    })
    .returning();
  if (!agent) throw new Error("agent insert failed");
  return {
    projectId: project.id,
    workflowId: wf.id,
    roleId: coord.id,
    taskId: task.id,
    agentId: agent.id,
  };
}

const testServers: Awaited<ReturnType<typeof startRuntimeWsTestServer>>[] = [];

async function closeDeletionDatabase(pglite: Parameters<typeof destroyTestDatabase>[0]) {
  try {
    await Promise.all(testServers.splice(0).map((server) => server.close()));
  } finally {
    await destroyTestDatabase(pglite);
  }
}

/** Capture real fenced command frames and reply at the transport boundary. */
async function openRemovalRuntime(
  runtime: { runtimeId: string; apiKey: string },
  options: { done?: boolean } = {},
) {
  const commands: RuntimeCommandBody[] = [];
  const server = await startRuntimeWsTestServer();
  testServers.push(server);
  const ws = new WebSocket(`ws://127.0.0.1:${String(server.port)}/ws/runtime`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  ws.on("message", (raw) => {
    const bytes = Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw as ArrayBuffer);
    const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(bytes.toString("utf8")));
    if (!parsed.success) return;
    const { command, commandId } = parsed.data;
    commands.push(command);
    ws.send(
      JSON.stringify({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId,
        accepted: true,
        ...(command.type === "RemoveAgent" ? { result: { done: options.done ?? true } } : {}),
      }),
    );
  });
  ws.send(
    JSON.stringify(
      signalEnvelope({
        type: "Handshake",
        version: "test",
        store: { encrypted: false, tokenKid: null },
        capabilities: [],
        instanceId: TEST_RUNTIME_INSTANCE_ID,
        runtimeId: runtime.runtimeId,
        connectionId: crypto.randomUUID(),
        apiKey: runtime.apiKey,
        availableAdapters: [
          { id: "claude", name: "Claude", models: [{ id: "sonnet", efforts: [] }] },
        ],
      }),
    ),
  );
  await ws.waitForAdmission();
  const authority = must(authorityForRuntime(runtime.runtimeId), "runtime session");
  markRuntimeReady(runtime.runtimeId, authority.connectionId, authority.activeConnectionSeq);
  return { commands, authority };
}

async function sendProjectRemovals(
  db: AppDb,
  { authority }: Awaited<ReturnType<typeof openRemovalRuntime>>,
) {
  const now = new Date();
  const [lease] = await claimDueWakeups(db, {
    lane: "service",
    localSessions: [authority],
    limit: 1,
    now,
  });
  if (!lease) throw new Error("Missing removal service lease");
  await sendAgentDataRemovals(
    {
      db,
      runtimeId: authority.runtimeId,
      authority,
      leaseToken: lease.leaseToken,
      leaseNow: () => now,
    },
    (row, result) => settleAgentDataRemoval(db, row, result),
  );
}

beforeEach(() => vi.clearAllMocks());

describe("project/account deletion and runtime data removal", () => {
  it("publishes the project fence and cascades its rows before runtime removal", async () => {
    const { db: testDb, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId, userId } = await signUpAndCreateOrganization({
        auth,
        email: "owner@example.com",
        password: "password12345",
        handle: "owner",
        organizationHandle: "reclaim-proj",
      });
      const ctx = await createTRPCContext(headers);
      const caller = appRouter.createCaller(ctx);
      const db = getDb();
      const runtime = await createTestRuntime(testDb, {
        accountId: organizationId,
      });

      const { projectId, taskId, agentId } = await seedTaskWithLiveAgent({
        caller,
        accountId: organizationId,
        slug: "p-reclaim",
        runtimeId: runtime.runtimeId,
        worktreePath: "/repos/worktrees/r/1",
      });
      const elements = createNeutralElements();
      const root = elements[0];
      if (!root) throw new Error("wireframe fixture has no root");
      root.name = "Project deletion wireframe";
      const wireframe = await createWireframe({
        db,
        actor: { kind: "human", projectId, userId },
        document: wireframeCopy(elements),
        command: { id: crypto.randomUUID(), requestHash: "c".repeat(64) },
        rationale: "Project deletion fixture",
        sourceTaskId: taskId,
      });
      await db.transaction((tx) =>
        associateWireframeWithTask(tx, {
          projectId,
          taskId,
          ref: wireframe.ref,
        }),
      );

      const socket = await openRemovalRuntime(runtime);
      const publications: { visible: boolean; taskPresent: boolean; removalScope?: string }[] = [];
      const publishListChanged = vi
        .spyOn(userSignals, "publishProjectListChanged")
        .mockImplementation(async () => {
          publications.push({
            visible: (await caller.project.list()).some((project) => project.id === projectId),
            taskPresent:
              (await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId))).length ===
              1,
            removalScope: (await removalPending(db, runtime.runtimeId, agentId))?.scope,
          });
        });
      try {
        expect(
          await caller.project.deleteForAccount({
            accountId: organizationId,
            id: projectId,
          }),
        ).toEqual({ status: "deleted" });
      } finally {
        publishListChanged.mockRestore();
      }

      expect(publications).toEqual([
        { visible: false, taskPresent: true, removalScope: undefined },
        { visible: false, taskPresent: false, removalScope: "agent" },
      ]);
      expect(socket.commands).toEqual([]);
      expect(await removalPending(db, runtime.runtimeId, agentId)).toMatchObject({
        scope: "agent",
      });
      await sendProjectRemovals(db, socket);
      expect(socket.commands).toEqual([{ type: "RemoveAgent", agentId }]);
      expect(await removalPending(db, runtime.runtimeId, agentId)).toBeUndefined();

      // No orphaned rows survive.
      expect(
        await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)),
      ).toHaveLength(0);
      expect(
        await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)),
      ).toHaveLength(0);
      expect(
        await db.select({ id: agents.id }).from(agents).where(eq(agents.id, agentId)),
      ).toHaveLength(0);
      expect(
        await db.select().from(wireframes).where(eq(wireframes.id, wireframe.wireframeId)),
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(wireframeRevisions)
          .where(eq(wireframeRevisions.wireframeId, wireframe.wireframeId)),
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(taskAttachments)
          .where(eq(taskAttachments.wireframeId, wireframe.wireframeId)),
      ).toHaveLength(0);
    } finally {
      await closeDeletionDatabase(pglite);
    }
  });

  it.each([false, true])(
    "project deletion cascades even without runtime removal confirmation (connected=%s)",
    async (connected) => {
      const { db: testDb, pglite } = await createTestDatabase();
      try {
        const auth = await getAuth();
        const { headers, organizationId } = await signUpAndCreateOrganization({
          auth,
          email: "owner@example.com",
          password: "password12345",
          handle: "owner",
          organizationHandle: "reclaim-offline",
        });
        const ctx = await createTRPCContext(headers);
        const caller = appRouter.createCaller(ctx);
        const db = getDb();
        const runtime = await createTestRuntime(testDb, {
          accountId: organizationId,
        });

        const { projectId, agentId } = await seedTaskWithLiveAgent({
          caller,
          accountId: organizationId,
          slug: "p-offline",
          runtimeId: runtime.runtimeId,
          worktreePath: "/repos/worktrees/r/1",
        });

        const socket = connected ? await openRemovalRuntime(runtime, { done: false }) : null;
        await expect(
          caller.project.deleteForAccount({ accountId: organizationId, id: projectId }),
        ).resolves.toEqual({ status: "deleted" });

        expect(
          await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)),
        ).toHaveLength(0);
        expect(
          await db.select({ id: agents.id }).from(agents).where(eq(agents.id, agentId)),
        ).toHaveLength(0);
        expect(await removalPending(db, runtime.runtimeId, agentId)).toMatchObject({
          scope: "agent",
          attemptedAt: null,
        });
        if (socket) {
          await sendProjectRemovals(db, socket);
          expect(socket.commands).toEqual([{ type: "RemoveAgent", agentId }]);
          const pending = await removalPending(db, runtime.runtimeId, agentId);
          expect(pending).toMatchObject({
            scope: "agent",
            lastError: "Runtime could not remove agent data",
          });
          expect(pending?.attemptedAt).toBeInstanceOf(Date);
        }
      } finally {
        await closeDeletionDatabase(pglite);
      }
    },
  );

  it("account deletion requests removal for agents across every project", async () => {
    const { db: testDb, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "owner@example.com",
        password: "password12345",
        handle: "owner",
        organizationHandle: "reclaim-acct",
      });
      const ctx = await createTRPCContext(headers);
      const caller = appRouter.createCaller(ctx);
      const db = getDb();
      const runtime = await createTestRuntime(testDb, {
        accountId: organizationId,
      });

      const a = await seedTaskWithLiveAgent({
        caller,
        accountId: organizationId,
        slug: "p-a",
        runtimeId: runtime.runtimeId,
        worktreePath: "/repos/worktrees/r/1",
      });
      const b = await seedTaskWithLiveAgent({
        caller,
        accountId: organizationId,
        slug: "p-b",
        runtimeId: runtime.runtimeId,
        worktreePath: "/repos/worktrees/r/2",
      });

      const { commands } = await openRemovalRuntime(runtime);
      const result = await caller.account.delete({ accountId: organizationId });
      expect(result.status).toBe("deleted");

      expect(commands).toHaveLength(2);
      expect(commands).toEqual(
        expect.arrayContaining([
          { type: "RemoveAgent", agentId: a.agentId },
          { type: "RemoveAgent", agentId: b.agentId },
        ]),
      );
      expect(await removalPending(db, runtime.runtimeId, a.agentId)).toBeUndefined();
      expect(await removalPending(db, runtime.runtimeId, b.agentId)).toBeUndefined();

      expect(await db.select({ id: agents.id }).from(agents)).toHaveLength(0);
    } finally {
      await closeDeletionDatabase(pglite);
    }
  });
});

async function routingDeletionFixture({ connectRemovalRuntime = true } = {}) {
  const identity = await signUpAndCreateOrganization({
    auth: await getAuth(),
    email: "routing-delete@example.com",
    password: "password12345",
    handle: "routing-delete",
    organizationHandle: "routing-delete-account",
  });
  const caller = appRouter.createCaller(await createTRPCContext(identity.headers));
  const db = getDb();
  const runtime = await createTestRuntime(db, {
    accountId: identity.organizationId,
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
  const project = await seedTaskWithLiveAgent({
    caller,
    accountId: identity.organizationId,
    slug: "routing-delete",
    runtimeId: runtime.runtimeId,
    worktreePath: "/repos/worktrees/routing-delete/1",
  });

  const keyId = crypto.randomUUID();

  await insertFixtureCredential(db, {
    id: keyId,
    projectId: project.projectId,
    label: "Routing",
  });
  registerFixtureProvider();
  const definition = {
    projectId: project.projectId,
    name: "Inbound loop",
    action: "create" as const,
    workflowId: project.workflowId,
    runtimeId: runtime.runtimeId,
    runAsUserId: identity.userId,
    trigger: { provider: "fixture", eventTypes: ["fresh"], authorityConfig: { id: keyId } },
    config: {
      title: "Inbound",
      dedupeKeyTemplate: "routing-delete-key",
      followups: {
        repeats: { enabled: true, message: "{event.text}" },
        replies: { enabled: true, message: "{event.text}" },
      },
    },
  };
  const loop = await caller.loop.create(definition);
  await db.insert(integrationConnectionDefaults).values({
    accountId: identity.organizationId,
    provider: "fixture",
    connectionKey: keyId,
    defaultProjectId: project.projectId,
  });
  await db.insert(projectRoutingKeys).values({
    accountId: identity.organizationId,
    provider: "fixture",
    connectionKey: keyId,
    routingKey: "delete",
    projectId: project.projectId,
  });
  const result = await admitAndProcessNow(
    fixtureOccurrence(identity.organizationId, keyId, {
      subjectKey: "materialized",
      conversationKey: "conversation",
    }),
  );
  expect(result.reason).toBeNull();
  expect(result).toMatchObject({ decision: "created" });
  const { projectId, ...publish } = definition;
  expect(projectId).toBe(project.projectId);
  await caller.loop.publish({ ...publish, loopId: loop.id });
  const [materialized] = await db
    .select()
    .from(tasks)
    .where(eq(tasks.id, result.taskId ?? ""));
  expect(materialized?.loopRevisionId).toBe(loop.revisionId);
  expect(await db.select().from(taskSubscriptions)).not.toHaveLength(0);
  expect(await db.select().from(taskChannels)).not.toHaveLength(0);
  const repeat = await admitAndProcessNow(
    fixtureOccurrence(identity.organizationId, keyId, {
      subjectKey: "repeat",
      conversationKey: "conversation",
    }),
  );
  expect(repeat).toMatchObject({ decision: "followup", taskId: materialized?.id });
  expect(await db.select().from(taskInputMailbox)).not.toHaveLength(0);
  if (connectRemovalRuntime) await openRemovalRuntime(runtime);
  return {
    ...identity,
    db,
    caller,
    runtimeId: runtime.runtimeId,
    runtime,
    project,

    keyId,
    loop,
    definition,
    materialized: must(materialized, "materialized task"),
    result,
    repeat,
  };
}

async function seedDeletionDelivery(
  fixture: Awaited<ReturnType<typeof routingDeletionFixture>>,
  subjectKey: string,
  changes: Partial<typeof integrationInboxDeliveries.$inferInsert> = {},
) {
  const { db, organizationId: accountId, keyId, loop, project } = fixture;
  const occurrence = fixtureOccurrence(accountId, keyId, { subjectKey });
  const [receipt] = await db
    .insert(integrationReceipts)
    .values({
      accountId,
      provider: "fixture",
      connectionKey: keyId,
      occurrenceId: occurrence.occurrenceId,
      payloadHash: occurrence.payloadHash,
      ownerTaskId: changes.taskId,
    })
    .returning();
  const [inbox] = await db
    .insert(integrationInbox)
    .values({
      accountId,
      provider: "fixture",
      connectionKey: keyId,
      occurrenceId: occurrence.occurrenceId,
      payloadHash: occurrence.payloadHash,
      taskId: changes.taskId,
      eventClass: "fresh",
      eventType: "fresh",
      actor: occurrence.envelope.actor,
      envelope: occurrence.envelope,
      payload: { confidential: subjectKey },
      subjectKey,
      receivedAt: new Date(),
      accessTarget: { kind: "fixture_api_key", frozen: { id: keyId } },
    })
    .returning();
  const [delivery] = await db
    .insert(integrationInboxDeliveries)
    .values({
      inboxId: must(inbox, "inbox").id,
      receiptId: must(receipt, "receipt").id,
      accountId,
      destinationProjectId: project.projectId,
      selectedLoopId: loop.id,
      selectedRevisionId: loop.revisionId,
      status: "awaiting_decision",
      subjectKey,
      candidates: [
        {
          projectId: project.projectId,
          subscriptionId: loop.subscriptionId,
          loopId: loop.id,
          revisionId: loop.revisionId,
          action: "create",
          enabled: true,
          priority: 0,
        },
      ],
      ...changes,
    })
    .returning();
  await db.insert(integrationSubjects).values({
    accountId,
    provider: "fixture",
    connectionKey: keyId,
    subjectKey,
    canonicalDeliveryId: must(delivery, "delivery").id,
    winningContent: { confidential: subjectKey },
  });
  return must(delivery, "delivery");
}

async function seedDeletionValidation(f: Awaited<ReturnType<typeof routingDeletionFixture>>) {
  const validationTask = await scaffoldTask(f.db, {
    accountId: f.organizationId,
    userId: f.userId,
    withWorker: false,
  });
  await f.db
    .update(agents)
    .set({ worktreePath: "" })
    .where(eq(agents.id, validationTask.coordinator.id));
  const topology = await createValidatorTopology(f.db, validationTask, { count: 1 });
  const validator = must(topology.validators[0], "validator");
  await f.db
    .update(agents)
    .set({ runtimeId: f.runtimeId, turnIncarnationId: crypto.randomUUID() })
    .where(eq(agents.id, validator.agent.id));
  const result = await seedSubmittedResultV2(f.db, validationTask.taskId);
  const round = await seedValidationRound(f.db, validationTask, {
    target: { targetKind: "result", resultId: result.resultId, attemptId: result.attemptId },
    passes: [
      {
        kind: "result",
        status: "running",
        validatorAgentId: validator.agent.id,
        validatorExecutionGeneration: validator.agent.executionGeneration,
        requestedRoleId: validator.roleId,
        requestedRoleSlug: validator.roleName,
        purpose: "fresh",
        isReverification: false,
        requesterKind: "system",
      },
    ],
  });
  const pass = must(round.passes[0], "pass");
  await f.db
    .update(validations)
    .set({ reservedRuntimeId: f.runtimeId })
    .where(eq(validations.id, pass.id));
  return pass.id;
}

describe("routing hard deletion", () => {
  it.each([false, true])(
    "removes an awaiting-original subject on project deletion (isDelete=%s)",
    async (isDelete) => {
      const { pglite } = await createTestDatabase();
      try {
        const f = await routingDeletionFixture();
        const subjectKey = isDelete ? "delete-before-original" : "edit-before-original";
        const occurrence = fixtureOccurrence(f.organizationId, f.keyId, {
          subjectKey,
          subjectRevision: "1",
          isDelete,
          eventClass: "input_mutation",
          payload: { message: "staged external payload" },
        });
        occurrence.envelope.type = "edit";
        const staged = await admitAndProcessNow(occurrence);
        expect(staged).toMatchObject({ decision: "followup", reason: "staged_awaiting_original" });
        const [subject] = await f.db
          .select()
          .from(integrationSubjects)
          .where(eq(integrationSubjects.subjectKey, subjectKey));
        expect(subject).toMatchObject({
          taskId: null,
          canonicalDeliveryId: null,
          handoff: "awaiting_original",
          tombstone: isDelete,
        });
        expect(subject?.winningContent).toHaveProperty("stagedAccessTarget");
        await f.caller.project.deleteForAccount({
          accountId: f.organizationId,
          id: f.project.projectId,
        });
        expect(await f.db.select().from(integrationInbox)).toEqual([]);
        expect(await f.db.select().from(integrationInboxDeliveries)).toEqual([]);
        expect(await f.db.select().from(integrationSubjects)).toEqual([]);
      } finally {
        await closeDeletionDatabase(pglite);
      }
    },
  );

  it.each(["project", "account"] as const)(
    "%s delete removes a real webhook-materialized task and disables its endpoint",
    async (scope) => {
      const { pglite } = await createTestDatabase();
      try {
        const f = await routingDeletionFixture({ connectRemovalRuntime: false });
        const definition = {
          ...f.definition,
          name: "Webhook deletion",
          trigger: {
            provider: "webhook",
            eventTypes: ["request"],
            samplePayload: { fingerprint: "delete-K", message: "Confidential alert" },
            authorityConfig: {
              authMode: "static_header",
              authHeaderName: "x-delete-secret",
              occurrenceIdSource: { kind: "header", value: "x-delete-occurrence" },
            },
          },
          config: {
            title: "Alert {payload.fingerprint}",
            content: "Details {payload.message}",
            dedupeKeyTemplate: "{payload.fingerprint}",
            followups: {
              repeats: { enabled: true, message: "Repeat {payload.message}" },
              replies: { enabled: false, message: "" },
            },
          },
        };
        const loop = await f.caller.loop.create(definition);
        const credentials = z
          .object({ endpointId: z.string(), secret: z.string() })
          .parse(loop.revealOnce);
        const post = (occurrenceId: string) =>
          postWebhook(
            new Request(`http://localhost/api/hooks/w/${credentials.endpointId}`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-delete-secret": credentials.secret,
                "x-delete-occurrence": occurrenceId,
              },
              body: JSON.stringify(definition.trigger.samplePayload),
            }),
            { params: Promise.resolve({ endpointId: credentials.endpointId }) },
          );
        const deliver = async () => {
          const occurrenceId = crypto.randomUUID();
          expect((await post(occurrenceId)).status).toBe(202);
          const inbox = must(
            (
              await f.db
                .select()
                .from(integrationInbox)
                .where(eq(integrationInbox.occurrenceId, occurrenceId))
            )[0],
            "webhook inbox",
          );
          const delivery = must(
            (
              await f.db
                .select()
                .from(integrationInboxDeliveries)
                .where(eq(integrationInboxDeliveries.inboxId, inbox.id))
            )[0],
            "webhook delivery",
          );
          await processIntegrationDelivery(f.db, delivery.id);
          return must(
            (
              await f.db
                .select()
                .from(integrationInboxDeliveries)
                .where(eq(integrationInboxDeliveries.id, delivery.id))
            )[0],
            "processed webhook delivery",
          );
        };
        const created = await deliver();
        expect(created).toMatchObject({ decision: "created", status: "settled" });
        const taskId = must(created.taskId, "webhook task id");
        expect(await f.db.select().from(tasks).where(eq(tasks.id, taskId))).toMatchObject([
          { loopRevisionId: loop.revisionId },
        ]);
        const { projectId, ...publish } = definition;
        expect(projectId).toBe(f.project.projectId);
        const revision = await f.caller.loop.publish({ ...publish, loopId: loop.id });
        expect(revision.revisionId).not.toBe(loop.revisionId);
        const followed = await deliver();
        expect(followed).toMatchObject({ decision: "followup", taskId });
        expect(
          await f.db.select().from(taskInputMailbox).where(eq(taskInputMailbox.taskId, taskId)),
        ).toHaveLength(1);
        const receipts = await f.db.select().from(integrationReceipts);
        expect(new Map(receipts.map((row) => [row.id, row.ownerTaskId]))).toEqual(
          new Map([
            [f.result.receiptId, f.materialized.id],
            [f.repeat.receiptId, f.materialized.id],
            [must(created.receiptId, "webhook create receipt"), taskId],
            [must(followed.receiptId, "webhook follow-up receipt"), taskId],
          ]),
        );

        await openRemovalRuntime(f.runtime);
        if (scope === "project")
          await f.caller.project.deleteForAccount({ accountId: f.organizationId, id: projectId });
        else await f.caller.account.delete({ accountId: f.organizationId });

        expect(await f.db.select().from(tasks).where(eq(tasks.projectId, projectId))).toEqual([]);
        expect(await f.db.select().from(projectLoops)).toEqual([]);
        expect(await f.db.select().from(projectLoopRevisions)).toEqual([]);
        expect(await f.db.select().from(projectSubscriptions)).toEqual([]);
        expect(await f.db.select().from(integrationInboxDeliveries)).toEqual([]);
        expect(await f.db.select().from(integrationInbox)).toEqual([]);
        expect(await f.db.select().from(integrationSubjects)).toEqual([]);
        expect(await f.db.select().from(taskSubscriptions)).toEqual([]);
        expect(await f.db.select().from(taskInputMailbox)).toEqual([]);
        expect(await f.db.select().from(taskChannels)).toEqual([]);
        expect(await f.db.select().from(integrationReceipts)).toEqual([]);
        await expect(f.caller.loop.get({ loopId: loop.id })).rejects.toMatchObject({
          code: "NOT_FOUND",
        });
        expect((await post(crypto.randomUUID())).status).toBe(404);
        expect(await f.db.select().from(integrationInbox)).toEqual([]);
        expect(await f.db.select().from(integrationReceipts)).toEqual([]);
      } finally {
        await closeDeletionDatabase(pglite);
      }
    },
  );

  it("removes owned and candidate-only payloads and taskless subjects while preserving another project's hybrid delivery and receipts", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const f = await routingDeletionFixture();
      const survivor = await seedTaskWithLiveAgent({
        caller: f.caller,
        accountId: f.organizationId,
        slug: "surviving",
        runtimeId: f.runtimeId,
        worktreePath: "/repos/worktrees/surviving/1",
      });

      const otherKeyId = crypto.randomUUID();

      await insertFixtureCredential(f.db, {
        id: otherKeyId,
        projectId: survivor.projectId,
        label: "Survivor",
      });
      const otherLoop = await f.caller.loop.create({
        projectId: survivor.projectId,
        name: "Survivor",
        action: "follow_up",
        trigger: {
          provider: "fixture",
          eventTypes: ["fresh"],
          authorityConfig: { id: otherKeyId },
        },
        config: {
          ownerResolver: "fixture",
          messages: { fresh: "Message" },
          channelReplies: "Message",
        },
      });
      const candidate = {
        projectId: survivor.projectId,
        loopId: otherLoop.id,
        revisionId: otherLoop.revisionId,
        subscriptionId: otherLoop.subscriptionId,
        action: "follow_up" as const,
        enabled: true,
        priority: 0,
      };
      const hybrid = await seedDeletionDelivery(f, "surviving", {
        destinationProjectId: survivor.projectId,
        taskId: survivor.taskId,
        selectedLoopId: otherLoop.id,
        selectedRevisionId: otherLoop.revisionId,
        selectedSubscriptionId: otherLoop.subscriptionId,
        candidates: [
          candidate,
          {
            ...candidate,
            projectId: f.project.projectId,
            loopId: f.loop.id,
            revisionId: f.loop.revisionId,
            subscriptionId: f.loop.subscriptionId,
          },
        ],
      });
      const taskless = await seedDeletionDelivery(f, "taskless-awaiting");
      const refused = await seedDeletionDelivery(f, "refused", {
        status: "settled",
        decision: "refused",
      });
      const candidateOnly = await seedDeletionDelivery(f, "candidate-only", {
        destinationProjectId: null,
        selectedLoopId: null,
        selectedRevisionId: null,
      });
      const receipts = await f.db.select().from(integrationReceipts);
      const hybridReceiptId = must(hybrid.receiptId, "hybrid receipt");
      const tasklessReceiptIds = [taskless, refused, candidateOnly].map((delivery) =>
        must(delivery.receiptId, "taskless receipt"),
      );
      expect(new Map(receipts.map((row) => [row.id, row.ownerTaskId]))).toEqual(
        new Map([
          [f.result.receiptId, f.materialized.id],
          [f.repeat.receiptId, f.materialized.id],
          [hybridReceiptId, survivor.taskId],
          ...tasklessReceiptIds.map((id) => [id, null] as const),
        ]),
      );
      const retained = new Set([hybridReceiptId, ...tasklessReceiptIds]);
      const retainedReceipts = new Map(
        receipts.filter((row) => retained.has(row.id)).map((row) => [row.id, row]),
      );
      await f.caller.project.deleteForAccount({
        accountId: f.organizationId,
        id: f.project.projectId,
      });
      expect(
        await f.db
          .select()
          .from(projectLoopRevisions)
          .where(eq(projectLoopRevisions.projectId, f.project.projectId)),
      ).toEqual([]);
      expect(
        await f.db
          .select()
          .from(projectSubscriptions)
          .where(eq(projectSubscriptions.projectId, f.project.projectId)),
      ).toEqual([]);
      expect(
        await f.db
          .select()
          .from(taskSubscriptions)
          .where(eq(taskSubscriptions.projectId, f.project.projectId)),
      ).toEqual([]);
      expect(
        await f.db.select().from(taskChannels).where(eq(taskChannels.taskId, f.materialized.id)),
      ).toEqual([]);
      expect(
        await f.db
          .select()
          .from(taskInputMailbox)
          .where(eq(taskInputMailbox.taskId, f.materialized.id)),
      ).toEqual([]);
      expect(
        await f.db
          .select()
          .from(projectLoops)
          .where(eq(projectLoops.projectId, f.project.projectId)),
      ).toEqual([]);
      expect(
        new Map((await f.db.select().from(integrationReceipts)).map((row) => [row.id, row])),
      ).toEqual(retainedReceipts);
      expect(await f.db.select().from(integrationInboxDeliveries)).toMatchObject([
        { id: hybrid.id, candidates: [candidate] },
      ]);
      expect((await f.db.select().from(integrationInbox)).map((row) => row.subjectKey)).toEqual([
        "surviving",
      ]);
      expect((await f.db.select().from(integrationSubjects)).map((row) => row.subjectKey)).toEqual([
        "surviving",
      ]);
    } finally {
      await closeDeletionDatabase(pglite);
    }
  });

  it("deletes account runtime pins, matching queues and a live reservation atomically", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const f = await routingDeletionFixture();
      const scoped = await createTestRuntime(f.db, {
        accountId: f.organizationId,
        assigneeUserId: f.userId,
      });

      const { projectId, ...publish } = f.definition;
      expect(projectId).toBe(f.project.projectId);
      await f.caller.loop.publish({
        ...publish,
        loopId: f.loop.id,
        runtimeId: scoped.runtimeId,
      });
      await seedDeletionValidation(f);
      await f.caller.account.delete({ accountId: f.organizationId });
      expect(await f.db.select().from(runtimes)).toEqual([]);
      expect(await f.db.select().from(integrationReceipts)).toEqual([]);
      expect(await f.db.select().from(projectLoopRevisions)).toEqual([]);
      expect(await f.db.select().from(validations)).toEqual([]);
    } finally {
      await closeDeletionDatabase(pglite);
    }
  });

  it("rolls back runtime and secret deletion without publishing validation updates", async () => {
    const { db, pglite } = await createTestDatabase();
    const publish = vi.fn();
    const capture = validationPublication.captureValidationEntityPublication;
    const spy = vi
      .spyOn(validationPublication, "captureValidationEntityPublication")
      .mockImplementation((owner) => ({
        ...capture(owner),
        publish: () => {
          publish();
          return Promise.resolve(null);
        },
      }));
    try {
      const f = await routingDeletionFixture();
      await seedSecret(db, {
        scope: "runtime",
        scopeId: f.runtimeId,
        accountId: f.organizationId,
        name: "TOKEN",
        plaintext: "keep-me",
      });
      const validationId = await seedDeletionValidation(f);
      const beforeValidation = await db
        .select()
        .from(validations)
        .where(eq(validations.id, validationId));
      const beforeSecrets = await db.select().from(secrets);
      await db.execute(
        sql`create function reject_account_delete() returns trigger language plpgsql as $$ begin raise exception 'injected rollback'; end $$`,
      );
      await db.execute(
        sql`create trigger reject_account_delete before delete on accounts for each row execute function reject_account_delete()`,
      );
      publish.mockClear();
      await expect(f.caller.account.delete({ accountId: f.organizationId })).rejects.toThrow();
      expect(publish).not.toHaveBeenCalled();
      expect(await db.select().from(runtimes).where(eq(runtimes.id, f.runtimeId))).toHaveLength(1);
      expect(
        await db.select().from(accounts).where(eq(accounts.id, f.organizationId)),
      ).toHaveLength(1);
      expect(await db.select().from(secrets)).toEqual(beforeSecrets);
      expect(await db.select().from(validations).where(eq(validations.id, validationId))).toEqual(
        beforeValidation,
      );
      expect(await db.select().from(tasks).where(eq(tasks.id, f.materialized.id))).toHaveLength(1);
    } finally {
      spy.mockRestore();
      await db.execute(sql`drop trigger if exists reject_account_delete on accounts`);
      await db.execute(sql`drop function if exists reject_account_delete()`);
      await closeDeletionDatabase(pglite);
    }
  });
});

describe("background hard deletion", () => {
  const LATER = 3_600_000;

  it("defers exhausted lock contention with busy copy instead of blocking as failed", () => {
    const driver = new Error("Failed query: SELECT 1 FOR UPDATE NOWAIT");
    expect(classifyHardDeletionError(new LockContentionBusyError({ cause: driver }))).toEqual({
      kind: "deferred",
      message: "busy, try again",
    });
  });

  async function deletionFixture(organizationHandle: string) {
    const { db: testDb, pglite } = await createTestDatabase();
    const identity = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: `${organizationHandle}@example.com`,
      password: "password12345",
      handle: organizationHandle,
      organizationHandle: `${organizationHandle}-org`,
    });
    const caller = appRouter.createCaller(await createTRPCContext(identity.headers));
    const accountId = identity.organizationId;
    const project = must(
      await caller.projectRemotes.createForAccount({ accountId, slug: `${organizationHandle}-p` }),
      "project",
    );
    return { testDb, pglite, caller, accountId, projectId: project.id };
  }

  /** A provider call still in flight for the project, as a dispatch lease records it. */
  async function holdLease(db: AppDb, accountId: string, projectId: string) {
    const id = crypto.randomUUID();
    await db.insert(projectHookCleanups).values({
      id,
      accountId,
      projectId,
      provider: "github",
      repoUrl: "https://github.com/o/leased",
      hookId: `hook-${id}`,
      completedAt: new Date(),
      outcome: "cancelled",
      providerDispatchStartedAt: sql`clock_timestamp()`,
      providerDispatchLeaseUntil: sql`clock_timestamp() + interval '10 minutes'`,
    });
    return {
      expire: () =>
        db
          .update(projectHookCleanups)
          .set({ providerDispatchLeaseUntil: sql`clock_timestamp() - interval '1 second'` })
          .where(eq(projectHookCleanups.id, id)),
    };
  }

  const projectExists = async (db: AppDb, projectId: string) =>
    (await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)))
      .length === 1;
  const requestRow = async (db: AppDb, id: string) =>
    (await db.select().from(hardDeletionRequests).where(eq(hardDeletionRequests.id, id)))[0];

  it("a blocked request's resubmit keeps every consent it already carries", async () => {
    const f = await deletionFixture("hd-consent");
    try {
      const target = { kind: "account" as const, accountId: f.accountId };
      await requestHardDeletion(f.testDb, {
        target,
        actorUserId: null,
        forceAbandonSlackCanvases: true,
        forceAbandonSlackTokens: false,
      });
      await f.testDb
        .update(hardDeletionRequests)
        .set({ blockedReason: "slack_token_revoke_blocked", dueAt: null })
        .where(eq(hardDeletionRequests.id, f.accountId));
      await expect(
        requestHardDeletion(f.testDb, {
          target,
          actorUserId: null,
          forceAbandonSlackCanvases: false,
          forceAbandonSlackTokens: true,
        }),
      ).resolves.toMatchObject({
        forceAbandonSlackCanvases: true,
        forceAbandonSlackTokens: true,
        waitingUntil: null,
      });
      expect(await requestRow(f.testDb, f.accountId)).toMatchObject({
        blockedReason: null,
        forceAbandonSlackCanvases: true,
        forceAbandonSlackTokens: true,
      });
      expect(
        (await f.caller.account.listMine()).find((org) => org.id === f.accountId)?.deletion,
      ).toEqual({
        state: "deleting",
        consent: { canvases: true, tokens: true },
        abandonedHooks: [],
      });
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("deletes a project with no live dispatch lease in the request", async () => {
    const f = await deletionFixture("hd-now");
    try {
      await expect(
        f.caller.project.deleteForAccount({ accountId: f.accountId, id: f.projectId }),
      ).resolves.toEqual({ status: "deleted" });
      expect(await projectExists(f.testDb, f.projectId)).toBe(false);
      expect(await requestRow(f.testDb, f.projectId)).toBeUndefined();
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("announces a project deletion accepted inside its retry backoff", async () => {
    const f = await deletionFixture("hd-backoff");
    try {
      await requestHardDeletion(f.testDb, {
        target: { kind: "project", accountId: f.accountId, projectId: f.projectId },
        actorUserId: null,
        forceAbandonSlackCanvases: false,
        forceAbandonSlackTokens: false,
      });
      await f.testDb
        .update(hardDeletionRequests)
        .set({ retryNotBefore: sql`clock_timestamp() + interval '1 hour'` })
        .where(eq(hardDeletionRequests.id, f.projectId));
      const listedAtPublish: string[][] = [];
      const publishListChanged = vi
        .spyOn(userSignals, "publishProjectListChanged")
        .mockImplementation(async (_db, accountId) => {
          expect(accountId).toBe(f.accountId);
          listedAtPublish.push((await f.caller.project.list()).map((project) => project.id));
        });
      try {
        await expect(
          f.caller.project.deleteForAccount({ accountId: f.accountId, id: f.projectId }),
        ).resolves.toEqual({ status: "deleting" });
      } finally {
        publishListChanged.mockRestore();
      }
      expect(await projectExists(f.testDb, f.projectId)).toBe(true);
      expect(listedAtPublish).toHaveLength(1);
      expect(listedAtPublish[0]).not.toContain(f.projectId);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("accepts a project deletion behind a live lease and completes it in the job once the lease ends", async () => {
    const f = await deletionFixture("hd-lease");
    try {
      const lease = await holdLease(f.testDb, f.accountId, f.projectId);
      await expect(
        f.caller.project.deleteForAccount({ accountId: f.accountId, id: f.projectId }),
      ).resolves.toEqual({ status: "deleting" });
      expect(await projectExists(f.testDb, f.projectId)).toBe(true);
      expect(await requestRow(f.testDb, f.projectId)).toMatchObject({
        kind: "project",
        blockedReason: null,
      });
      expect(
        (await f.caller.project.listForAccount({ accountId: f.accountId })).find(
          (row) => row.id === f.projectId,
        )?.deletion,
      ).toEqual({
        state: "deleting",
        consent: { canvases: false, tokens: false },
        abandonedHooks: [],
      });

      // While the lease is live the job keeps deferring.
      await drainDueJob(f.testDb, "hard-deletion-completion", new Date(Date.now() + LATER), {
        maxBatches: 1,
      });
      expect(await projectExists(f.testDb, f.projectId)).toBe(true);

      await lease.expire();
      await drainDueJob(f.testDb, "hard-deletion-completion", new Date(Date.now() + 2 * LATER));
      expect(await projectExists(f.testDb, f.projectId)).toBe(false);
      expect(await requestRow(f.testDb, f.projectId)).toBeUndefined();
      expect(
        (await f.caller.project.listForAccount({ accountId: f.accountId })).map((row) => row.id),
      ).not.toContain(f.projectId);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("completes a deletion whose job claim expired mid-attempt", async () => {
    const f = await deletionFixture("hd-restart");
    try {
      const lease = await holdLease(f.testDb, f.accountId, f.projectId);
      await expect(
        f.caller.project.deleteForAccount({ accountId: f.accountId, id: f.projectId }),
      ).resolves.toEqual({ status: "deleting" });
      await lease.expire();
      const firstClaim = new Date(Date.now() + LATER);
      // A worker claims the request, then dies before it runs or reports back.
      const abandoned = await createRemoteDeletion(
        f.testDb,
        repositoryDeletionOwner(f.testDb),
      ).job.claim(f.testDb, {
        limit: 10,
        now: firstClaim,
      });
      expect(abandoned.map((item) => item.row.id)).toEqual([f.projectId]);
      await drainDueJob(f.testDb, "hard-deletion-completion", firstClaim);
      expect(await projectExists(f.testDb, f.projectId)).toBe(true);

      // The expired claim counts as one failed attempt; its retry completes the deletion.
      await drainDueJob(
        f.testDb,
        "hard-deletion-completion",
        new Date(firstClaim.getTime() + 301_000),
      );
      expect(await requestRow(f.testDb, f.projectId)).toMatchObject({
        claimToken: null,
        retryLastError: "lease_expired",
      });
      await drainDueJob(
        f.testDb,
        "hard-deletion-completion",
        new Date(firstClaim.getTime() + LATER),
      );
      expect(await projectExists(f.testDb, f.projectId)).toBe(false);
      expect(await requestRow(f.testDb, f.projectId)).toBeUndefined();
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  const clocks = async (db: AppDb, accountId: string, projectId: string) => ({
    account: (
      await db
        .select({ at: accounts.deletionStartedAt })
        .from(accounts)
        .where(eq(accounts.id, accountId))
    )[0]?.at,
    project: (
      await db
        .select({ at: projects.canvasDeletionStartedAt })
        .from(projects)
        .where(eq(projects.id, projectId))
    )[0]?.at,
  });
  const targetOf = (
    kind: "project" | "account",
    f: { accountId: string; projectId: string },
  ): HardDeletionTarget =>
    kind === "project"
      ? { kind, accountId: f.accountId, projectId: f.projectId }
      : { kind, accountId: f.accountId };

  it.each(["project", "account"] as const)(
    "rolls the %s deletion clock back with a request that cannot be recorded",
    async (kind) => {
      const f = await deletionFixture(`hd-atomic-${kind}`);
      try {
        await f.testDb.execute(sql`
          CREATE FUNCTION refuse_hard_deletion_request() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'request insert refused'; END $$`);
        await f.testDb.execute(sql`
          CREATE TRIGGER refuse_hard_deletion_request BEFORE INSERT ON hard_deletion_requests
            FOR EACH ROW EXECUTE FUNCTION refuse_hard_deletion_request()`);
        await expect(
          requestHardDeletion(f.testDb, {
            target: targetOf(kind, f),
            actorUserId: null,
            forceAbandonSlackCanvases: false,
            forceAbandonSlackTokens: false,
          }),
        ).rejects.toThrow();
        expect(await clocks(f.testDb, f.accountId, f.projectId)).toEqual({
          account: null,
          project: null,
        });
        expect(
          await requestRow(f.testDb, kind === "project" ? f.projectId : f.accountId),
        ).toBeUndefined();
      } finally {
        await f.testDb.execute(
          sql`DROP TRIGGER IF EXISTS refuse_hard_deletion_request ON hard_deletion_requests`,
        );
        await f.testDb.execute(sql`DROP FUNCTION IF EXISTS refuse_hard_deletion_request()`);
        await destroyTestDatabase(f.pglite);
      }
    },
  );

  it.each(["project", "account"] as const)(
    "completes a %s deletion whose crashed attempt left its Result-card fence",
    async (kind) => {
      const f = await deletionFixture(`hd-fence-${kind}`);
      try {
        await requestHardDeletion(f.testDb, {
          target: targetOf(kind, f),
          actorUserId: null,
          forceAbandonSlackCanvases: false,
          forceAbandonSlackTokens: false,
        });
        // The attempt committed its fence, then the process died before clearing it.
        expect(await beginResultCardDeletion(f.testDb, [f.projectId])).toEqual(expect.any(String));
        await drainDueJob(f.testDb, "hard-deletion-completion", new Date(Date.now() + LATER));
        expect(await projectExists(f.testDb, f.projectId)).toBe(false);
        expect(
          await f.testDb.select().from(accounts).where(eq(accounts.id, f.accountId)),
        ).toHaveLength(kind === "account" ? 0 : 1);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    },
  );

  it("lists an organization whose deletion waits on a lease as deleting", async () => {
    const f = await deletionFixture("hd-account");
    try {
      const lease = await holdLease(f.testDb, f.accountId, f.projectId);
      await expect(f.caller.account.delete({ accountId: f.accountId })).resolves.toEqual({
        status: "deleting",
      });
      const listed = (await f.caller.account.listMine()).find((org) => org.id === f.accountId);
      expect(listed?.deletion).toEqual({
        state: "deleting",
        consent: { canvases: false, tokens: false },
        abandonedHooks: [],
      });

      await lease.expire();
      await drainDueJob(f.testDb, "hard-deletion-completion", new Date(Date.now() + LATER));
      expect(await f.testDb.select().from(accounts).where(eq(accounts.id, f.accountId))).toEqual(
        [],
      );
      expect((await f.caller.account.listMine()).map((org) => org.id)).not.toContain(f.accountId);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});
