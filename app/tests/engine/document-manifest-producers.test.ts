import { updateTaskPolicy } from "../helpers/fixtures";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
import {
  appendAndProjectAgentLifecycle,
  verifyAgentLifecycleProjection,
} from "@/server/lifecycle/projector";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ulid } from "ulid";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import {
  agents,
  pendingAgentInputs,
  taskEffects,
  runtimes,
  tasks,
  todos,
} from "@/server/db/schema";
import {
  advanceDocumentAttachmentAsHuman,
  grantDocumentAttachmentAsHuman,
} from "@/server/engine/document-attachments";
import { createDocumentAsHuman, saveDocumentAsHuman } from "@/server/engine/documents";
import type { RuntimeCommandBody } from "@/server/runtime/protocol";
import { freezeDocumentManifestForAgent } from "@/server/engine/document-manifest";
import {
  createTestDatabase,
  destroyTestDatabase,
  observeTestDatabase,
  type TestDb,
} from "../helpers/db";
import {
  buildMcpSession,
  createValidatorTopology,
  preparedValidatorFor,
  scaffoldTask,
  type ScaffoldResult,
} from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";

const INCARNATION = "50000000-0000-4000-8000-000000000001";

const hooks = vi.hoisted(() => ({
  failAttachNumber: null as number | null,
  attachNumber: 0,
  runtimeAuthority: false,
}));

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  const mock = currentRuntimeConnectionMock(actual);
  return {
    ...mock,
    authorityForRuntime: vi.fn((runtimeId: string) =>
      hooks.runtimeAuthority ? mock.authorityForRuntime(runtimeId) : null,
    ),
    runtimeHasCapability: vi.fn(
      (_runtimeId: string, capability: string) =>
        hooks.runtimeAuthority && capability === "mcp-stdio-v1",
    ),
  };
});

vi.mock("@/server/runtime/commands", async () => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(
      async (...args: Parameters<typeof actual.sendRuntimeCommand>) => {
        await args[5]?.();
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: crypto.randomUUID(),
          accepted: true,
        };
      },
    ),
  };
});

// Spy on the actual export so cached cyclic imports observe the same fault-injection seam.
vi.mock("@/server/engine/document-manifest", async (original) => {
  const actual = await original<typeof import("@/server/engine/document-manifest")>();
  const prepareFrozenDocumentManifestRefs = actual.prepareFrozenDocumentManifestRefs;
  return {
    ...actual,
    prepareFrozenDocumentManifestRefs: vi
      .spyOn(actual, "prepareFrozenDocumentManifestRefs")
      .mockImplementation(
        async (...args: Parameters<typeof actual.prepareFrozenDocumentManifestRefs>) => {
          const refs = await prepareFrozenDocumentManifestRefs(...args);
          const previous = hooks.attachNumber;
          hooks.attachNumber += refs.length;
          if (
            hooks.failAttachNumber !== null &&
            hooks.failAttachNumber > previous &&
            hooks.failAttachNumber <= hooks.attachNumber
          )
            throw new Error("manifest preparation unavailable");
          return refs;
        },
      ),
  };
});

vi.mock("@/server/engine/lifecycle", { spy: true });
import {
  respawnAgent,
  dispatchForkAgentSpawn,
  settleForkAgentSpawn,
} from "@/server/engine/lifecycle";

import { sendRuntimeCommand } from "@/server/runtime/commands";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { mcpAddWorker, mcpForkAgent } from "@/server/engine/plan";
import { createSystemAssignment, mcpAssign } from "@/server/engine/todo-create";
import { openRound } from "@/server/engine/validation-rounds";
import { requestResultValidationLifecycle } from "@/server/engine/result-validation-lifecycle";

interface DocumentFixture {
  source: ScaffoldResult;
  host: ScaffoldResult;
  document: Awaited<ReturnType<typeof createDocumentAsHuman>>;
  attachmentId: string;
}

async function attachDocument(
  db: TestDb,
  options: { host?: ScaffoldResult; withWorker?: boolean } = {},
): Promise<DocumentFixture> {
  const source = await scaffoldTask(db, {
    freezeGitExecution: true,
    ...(options.host ? { accountId: options.host.accountId, userId: options.host.userId } : {}),
    taskNumber: 1401,
    taskSlug: `manifest-source-${ulid().slice(-6).toLowerCase()}`,
    withWorker: false,
  });
  const host =
    options.host ??
    (await scaffoldTask(db, {
      freezeGitExecution: true,
      accountId: source.accountId,
      userId: source.userId,
      taskNumber: 1402,
      taskSlug: `manifest-host-${ulid().slice(-6).toLowerCase()}`,
      withWorker: options.withWorker ?? true,
    }));
  const document = await createDocumentAsHuman(
    db,
    { projectId: source.projectId, userId: source.userId },
    {
      placement: "library",
      title: "Producer contract",
      kind: GENERAL_DOCUMENT_KIND_NAME,
      body: "# Revision one",
      rationale: "Exercise assignment manifest producers.",
    },
  );
  const granted = await grantDocumentAttachmentAsHuman(
    db,
    { projectId: source.projectId, userId: source.userId },
    {
      documentId: document.id,
      taskId: host.taskId,
      revisionId: document.revision.id,
      role: "reference",
      agentAccess: "read",
    },
  );
  return { source, host, document, attachmentId: granted.attachment.id };
}

function commands(type: RuntimeCommandBody["type"]): RuntimeCommandBody[] {
  return vi
    .mocked(sendRuntimeCommand)
    .mock.calls.map((call) => call[1])
    .filter((command) => command.type === type);
}

async function makeAgentLive(db: TestDb, agentId: number, runtimeId: string): Promise<void> {
  await db
    .update(agents)
    .set({
      runtimeId,
      state: "idle",
      pid: 42,
      executionGeneration: 0,
      turnIncarnationId: INCARNATION,
      turnEpoch: 0,
    })
    .where(eq(agents.id, agentId));
}

beforeEach(() => {
  vi.mocked(settleForkAgentSpawn).mockResolvedValue("spawned");
  process.env.VITEST = "true";
  vi.clearAllMocks();
  hooks.failAttachNumber = null;
  hooks.attachNumber = 0;
  hooks.runtimeAuthority = false;
  vi.mocked(respawnAgent).mockResolvedValue(undefined);
  vi.mocked(settleForkAgentSpawn).mockResolvedValue("spawned");
  vi.mocked(dispatchForkAgentSpawn).mockImplementation((_writer, claim) =>
    Promise.resolve({ claim, outcome: Promise.resolve({ kind: "captured" as const }) }),
  );
});

describe("late document assignment producers", () => {
  it("freezes an empty manifest in one statement while preserving exact agent ownership", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const host = await scaffoldTask(db, { freezeGitExecution: true, withWorker: false });
      const foreign = await scaffoldTask(db, { freezeGitExecution: true, withWorker: false });
      const observed = observeTestDatabase(pglite);
      const input = {
        taskId: host.taskId,
        agentId: host.coordinator.id,
        agentWireName: host.coordinator.wireName,
      };
      expect(
        await observed.db.transaction((tx) => freezeDocumentManifestForAgent(tx, input)),
      ).toEqual([]);
      expect(observed.queries.filter((q) => q.sql.startsWith("select"))).toHaveLength(1);
      for (const invalid of [
        { ...input, taskId: foreign.taskId },
        { ...input, agentWireName: "wrong" },
        { ...input, agentId: foreign.coordinator.id },
      ])
        await expect(
          db.transaction((tx) => freezeDocumentManifestForAgent(tx, invalid)),
        ).rejects.toThrow("task owner is missing");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("mcpAssign keeps R1 while a later system assignment freezes R2 for its own agent", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await attachDocument(db);
      const worker = f.host.worker;
      if (!worker) throw new Error("worker fixture missing");
      const session = buildMcpSession(f.host, "coordinator", { requirePlanApproval: false });

      const first = await mcpAssign(db, session, {
        agent_id: worker.wireName,
        content: "Keep the frozen first revision.",
      });
      const [firstPending] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, first.todoId));
      expect(firstPending?.documentManifest).toEqual([
        expect.objectContaining({ ref: f.document.resultRef }),
      ]);
      expect(firstPending?.documentManifest?.[0]?.relativePath).toMatch(/\/doc\/\d+-\d+\.md$/);
      expect(firstPending?.payload).toContain(f.document.resultRef);

      const r2 = await saveDocumentAsHuman(
        db,
        { projectId: f.source.projectId, userId: f.source.userId },
        {
          documentId: f.document.id,
          version: f.document.version,
          title: f.document.title,
          kind: f.document.kind,
          body: "# Revision two",
          rationale: "Advance before the late assignment.",
        },
      );
      await advanceDocumentAttachmentAsHuman(
        db,
        { projectId: f.source.projectId, userId: f.source.userId },
        {
          documentId: f.document.id,
          taskId: f.host.taskId,
          revisionId: r2.revision.id,
          expectedConsumedRevisionId: f.document.revision.id,
        },
      );

      const second = await createSystemAssignment(db, {
        taskId: f.host.taskId,
        assignerAgentId: worker.id,
        assignerWire: worker.wireName,
        targetAgentId: f.host.coordinator.id,
        content: "Freeze the revision visible at this later admission.",
      });
      const [secondPending] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, second.todoId));
      expect(secondPending?.documentManifest).toEqual([
        expect.objectContaining({ ref: r2.resultRef }),
      ]);
      expect(secondPending?.documentManifest?.[0]?.relativePath).toMatch(/\/doc\/\d+-\d+\.md$/);
      expect(secondPending?.payload).toContain(r2.resultRef);
      expect(firstPending?.documentManifest?.[0]?.ref).toBe(f.document.resultRef);
      expect(firstPending?.payload).not.toContain(r2.resultRef);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("retries manifest preparation before one assignment SendInput without duplicating its todo or row", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await attachDocument(db);
      const worker = f.host.worker;
      if (!worker) throw new Error("worker fixture missing");
      const secondDocument = await createDocumentAsHuman(
        db,
        { projectId: f.source.projectId, userId: f.source.userId },
        {
          placement: "library",
          title: "Second producer contract",
          kind: GENERAL_DOCUMENT_KIND_NAME,
          body: "# Second revision",
          rationale: "Force an nth-file assignment retry.",
        },
      );
      await grantDocumentAttachmentAsHuman(
        db,
        { projectId: f.source.projectId, userId: f.source.userId },
        {
          documentId: secondDocument.id,
          taskId: f.host.taskId,
          revisionId: secondDocument.revision.id,
          role: "reference",
          agentAccess: "read",
        },
      );
      const assigned = await mcpAssign(
        db,
        buildMcpSession(f.host, "coordinator", { requirePlanApproval: false }),
        { agent_id: worker.wireName, content: "Materialize both documents." },
      );
      const [pending] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, assigned.todoId));
      if (!pending?.documentManifest) throw new Error("assignment manifest missing");
      const runtime = await createTestRuntime(db, {
        accountId: f.host.accountId,
      });
      await makeAgentLive(db, worker.id, runtime.runtimeId);
      hooks.runtimeAuthority = true;
      hooks.failAttachNumber = 2;

      await expect(dispatchPendingInputsForAgent(db, worker.id)).resolves.not.toBe("sent");
      expect(commands("SendInput")).toEqual([]);
      expect(await db.select().from(todos).where(eq(todos.id, assigned.todoId))).toHaveLength(1);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, pending.id)),
      ).toHaveLength(1);

      hooks.failAttachNumber = null;
      await expect(dispatchPendingInputsForAgent(db, worker.id)).resolves.toBe("sent");
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.every(([, command]) => command.type === "SendInput"),
      ).toBe(true);
      for (const entry of pending.documentManifest) expect(pending.payload).toContain(entry.ref);
      expect(commands("SendInput")).toEqual([expect.objectContaining({ text: pending.payload })]);
      expect(await db.select().from(todos).where(eq(todos.id, assigned.todoId))).toHaveLength(1);
      const [claimed] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.id, pending.id));
      expect(claimed).toMatchObject({ sentSpawnIncarnationId: INCARNATION });
      expect(claimed?.dispatchClaimedAt).toBeInstanceOf(Date);
      const [sent] = commands("SendInput");
      if (sent?.type !== "SendInput") throw new Error("assignment SendInput is missing");
      expect(claimed?.deliveryAttemptId).toBe(sent.deliveryAttemptId);
      await expect(dispatchPendingInputsForAgent(db, worker.id)).resolves.toBe("empty");
      expect(commands("SendInput")).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves a transiently unavailable head queued while sending the ordinary tail", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await attachDocument(db);
      const worker = f.host.worker;
      if (!worker) throw new Error("worker fixture missing");
      const assigned = await mcpAssign(
        db,
        buildMcpSession(f.host, "coordinator", { requirePlanApproval: false }),
        { agent_id: worker.wireName, content: "Materialize the document." },
      );
      const [head] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, assigned.todoId));
      if (!head?.documentManifest) throw new Error("assignment manifest missing");
      await db.insert(pendingAgentInputs).values({
        id: "transient-manifest-tail",
        taskId: f.host.taskId,
        targetAgentId: worker.id,
        payload: "ordinary tail",
        kind: "review_notice",
        createdAt: new Date(head.createdAt.getTime() + 1),
      });
      const runtime = await createTestRuntime(db, {
        accountId: f.host.accountId,
      });
      await makeAgentLive(db, worker.id, runtime.runtimeId);
      hooks.runtimeAuthority = true;
      hooks.failAttachNumber = 1;

      await expect(dispatchPendingInputsForAgent(db, worker.id)).resolves.toBe("sent");
      expect(commands("SendInput")).toEqual([expect.objectContaining({ text: "ordinary tail" })]);
      expect(
        await db
          .select({
            id: pendingAgentInputs.id,
            dispatchClaimedAt: pendingAgentInputs.dispatchClaimedAt,
          })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.id, head.id)),
      ).toEqual([{ id: head.id, dispatchClaimedAt: null }]);

      hooks.failAttachNumber = null;
      await expect(dispatchPendingInputsForAgent(db, worker.id)).resolves.toBe("sent");
      expect(commands("SendInput")).toContainEqual(expect.objectContaining({ text: head.payload }));
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("queues add_worker and fork_agent manifests with canonical document paths before spawning", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const provisionalOwner = ulid();
      const runtime = await createTestRuntime(db, {
        accountId: provisionalOwner,
        availableAdapters: [
          {
            id: "claude",
            name: "Claude",
            models: [
              { efforts: [], id: "opus" },
              { efforts: [], id: "sonnet" },
            ],
          },
        ],
      });
      const host = await scaffoldTask(db, {
        freezeGitExecution: true,
        withWorker: true,
        workerState: "idle",
        withRuntime: {
          coordinatorRuntimeId: runtime.runtimeId,
          workerRuntimeId: runtime.runtimeId,
        },
        taskNumber: 1410,
        taskSlug: "manifest-spawn-order",
      });
      await db
        .update(runtimes)
        // The fork claim takes real runtime capacity.
        .set({
          accountId: host.accountId,
          status: "connected",
        })
        .where(eq(runtimes.id, runtime.runtimeId));
      await connectTestRuntime(db, runtime.runtimeId);
      const f = await attachDocument(db, { host });
      const source = host.worker;
      if (!source) throw new Error("source worker missing");
      await db
        .update(agents)
        .set({ sessionId: crypto.randomUUID(), sessionProvisional: false, state: "idle" })
        .where(eq(agents.id, source.id));
      const [snapshot] = await db.select().from(agents).where(eq(agents.id, source.id));
      if (!snapshot?.sessionId || snapshot.sessionProvisional)
        throw new Error("fork source session missing");
      const identity = {
        agentId: source.id,
        runtimeId: runtime.runtimeId,
        executionGeneration: snapshot.executionGeneration + 1,
        spawnIncarnationId: crypto.randomUUID(),
      };
      await db.transaction(async (tx) => {
        const requested = await appendAndProjectAgentLifecycle(tx, {
          taskId: host.taskId,
          agentId: source.id,
          previousLifecycleEventId: snapshot.lastLifecycleEventId,
          dedupeKey: `manifest-source-request:${identity.spawnIncarnationId}`,
          source: "system",
          payload: { type: "AgentLifecycleSpawnRequested", ...identity },
        });
        const spawned = await appendAndProjectAgentLifecycle(tx, {
          taskId: host.taskId,
          agentId: source.id,
          previousLifecycleEventId: requested.event.id,
          dedupeKey: `manifest-source-spawned:${identity.spawnIncarnationId}`,
          source: "runtime",
          payload: { type: "AgentLifecycleSpawned", ...identity, pid: 42, turnEpoch: 0 },
        });
        await appendAndProjectAgentLifecycle(tx, {
          taskId: host.taskId,
          agentId: source.id,
          previousLifecycleEventId: spawned.event.id,
          dedupeKey: `manifest-source-idle:${identity.spawnIncarnationId}`,
          source: "runtime",
          payload: { type: "AgentLifecycleStateChanged", ...identity, state: "idle", turnEpoch: 0 },
        });
        await verifyAgentLifecycleProjection(tx, host.taskId, source.id);
      });
      expect((await db.select().from(agents).where(eq(agents.id, source.id)))[0]).toMatchObject({
        id: source.id,
        pid: 42,
        state: "idle",
        runtimeId: runtime.runtimeId,
        executionGeneration: identity.executionGeneration,
        turnIncarnationId: identity.spawnIncarnationId,
        sessionId: snapshot.sessionId,
        sessionProvisional: false,
      });
      const observed: {
        kind: "add" | "fork";
        agentId: number;
        row: typeof pendingAgentInputs.$inferSelect | undefined;
      }[] = [];
      // The dispatch boundary runs after phase 1 commits: the fork's first
      // input, with its frozen manifest, must already be on the row.
      vi.mocked(dispatchForkAgentSpawn).mockImplementation(async (writer, claim) => {
        const [row] = await writer
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, claim.fork.id));
        observed.push({ kind: "fork", agentId: claim.fork.id, row });
        return { claim, outcome: Promise.resolve({ kind: "captured" as const }) };
      });
      const session = buildMcpSession(host, "coordinator", { requirePlanApproval: false });

      const added = await mcpAddWorker(db, session, {
        agent_id: "worker",
        n: 1,
        assignments: ["Fresh worker assignment"],
      });
      hooks.runtimeAuthority = true;
      const forked = await mcpForkAgent(db, session, {
        source_agent_id: source.wireName,
        n: 1,
        assignments: ["Fork assignment with preamble"],
      });

      expect(added.workers).toEqual([
        expect.objectContaining({ agent_id: "dev_2", status: "spawned" }),
      ]);
      expect(forked.forks).toEqual([
        expect.objectContaining({ agent_id: "dev_3", status: "spawned" }),
      ]);

      // add_worker spawns nothing itself: the assignment's pending row and its
      // durable `agent_spawn_request` commit together, and the spawn converts
      // after that commit, so the frozen manifest is on the row before any
      // SpawnAgent can exist.
      expect(vi.mocked(respawnAgent)).not.toHaveBeenCalled();
      const [addedAgent] = await db
        .select()
        .from(agents)
        .where(and(eq(agents.taskId, host.taskId), eq(agents.wireName, "dev_2")));
      if (!addedAgent) throw new Error("added worker row missing");
      const [addedRow] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, addedAgent.id));
      observed.push({ kind: "add", agentId: addedAgent.id, row: addedRow });
      const spawnOwners = await db
        .select({ id: taskEffects.id })
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, host.taskId),
            eq(taskEffects.effectKind, "agent_spawn_request"),
            eq(
              taskEffects.target,
              `${String(addedAgent.id)}:${String(addedAgent.executionGeneration)}`,
            ),
          ),
        );
      expect(spawnOwners).toHaveLength(1);
      expect(observed).toHaveLength(2);
      for (const observation of observed) {
        const row = observation.row;
        expect(row).toBeDefined();
        expect(row?.documentManifest).toEqual([
          expect.objectContaining({ ref: f.document.resultRef }),
        ]);
        expect(row?.documentManifest?.[0]?.relativePath).toMatch(/\/doc\/\d+-\d+\.md$/);
        expect(row?.payload).toContain(f.document.resultRef);
      }
      const forkRow = observed.find((entry) => entry.kind === "fork")?.row;
      expect(forkRow?.payload).toContain("You have been forked from @worker");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["plan", "result"] as const)(
    "stores a non-null frozen manifest for a same-task %s validator",
    async (kind) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await attachDocument(db, { withWorker: false });
        const topology = await createValidatorTopology(db, f.host, {
          freezeExecution: true,
          count: 1,
        });
        const validator = topology.validators[0];
        if (!validator) throw new Error("validator fixture missing");
        if (kind === "result") {
          const result = await seedSubmittedResultV2(db, f.host.taskId);
          const [task] = await db.select().from(tasks).where(eq(tasks.id, f.host.taskId));
          const [coordinator] = await db
            .select()
            .from(agents)
            .where(eq(agents.id, f.host.coordinator.id));
          const [validatorRow] = await db
            .select()
            .from(agents)
            .where(eq(agents.id, validator.agent.id));
          if (!task || !coordinator || !validatorRow) {
            throw new Error("Result validation owners missing");
          }
          await requestResultValidationLifecycle(db, {
            task,
            coordinator,
            prepared: await preparedValidatorFor(db, validatorRow),
            automatic: true,
            commandId: "document-manifest-result-validator",
            ingress: "mcp_agent",
            resultAttempt: {
              projectId: f.host.projectId,
              resultId: result.resultId,
              attemptId: result.attemptId,
              commitSha: null,
            },
          });
          const [row] = await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, validator.agent.id));
          expect(row?.documentManifest).toEqual([
            expect.objectContaining({ ref: f.document.resultRef }),
          ]);
          expect(row?.payload).toContain(f.document.resultRef);
          expect(row?.notificationId).toMatch(/^validation:.*:assignment$/);
          expect(row?.documentManifest?.[0]?.relativePath).toMatch(/\/doc\/\d+-\d+\.md$/);
          return;
        } else {
          const planning = await scaffoldTask(db, {
            freezeGitExecution: true,
            accountId: f.host.accountId,
            userId: f.host.userId,
            taskStatus: "planning",
            taskNumber: 1403,
            taskSlug: "manifest-plan-validator",
            withWorker: false,
          });
          await grantDocumentAttachmentAsHuman(
            db,
            { projectId: f.source.projectId, userId: f.source.userId },
            {
              documentId: f.document.id,
              taskId: planning.taskId,
              revisionId: f.document.revision.id,
              role: "reference",
              agentAccess: "read",
            },
          );
          const planningTopology = await createValidatorTopology(db, planning, {
            freezeExecution: true,
            count: 1,
          });
          const { mcpSubmitPlan } = await import("@/server/engine/plan");
          await db
            .update(tasks)
            .set({ validationEffort: "light" })
            .where(eq(tasks.id, planning.taskId));
          const submitted = await mcpSubmitPlan(
            db,
            buildMcpSession(planning, "coordinator"),
            "Validate the document-aware plan assignment.",
          );
          const [row] = await db
            .select()
            .from(pendingAgentInputs)
            .where(
              eq(pendingAgentInputs.targetAgentId, planningTopology.validators[0]?.agent.id ?? -1),
            );
          expect(row?.documentManifest).toEqual([
            expect.objectContaining({ ref: f.document.resultRef }),
          ]);
          expect(row?.payload).toContain(f.document.resultRef);
          expect(row?.notificationId).toMatch(/^validation:.*:assignment$/);
          expect(submitted.planId).toBeTruthy();
          return;
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("dispatches an empty frozen manifest unchanged without document runtime commands", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const goal = await scaffoldTask(db, {
        freezeGitExecution: true,
        withWorker: false,
        taskNumber: 1420,
        taskSlug: "manifest-goal",
      });
      const child = await scaffoldTask(db, {
        freezeGitExecution: true,
        accountId: goal.accountId,
        userId: goal.userId,
        withWorker: false,
        taskNumber: 1421,
        taskSlug: "manifest-goal-child",
      });
      await updateTaskPolicy(db, goal.taskId, { kind: "goal" });
      await updateTaskPolicy(db, child.taskId, {
        projectId: goal.projectId,
        goalTaskId: goal.taskId,
        relatedTaskId: goal.taskId,
      });
      child.projectId = goal.projectId;
      const topology = await createValidatorTopology(db, goal, { freezeExecution: true, count: 1 });
      const validator = topology.validators[0];
      if (!validator) throw new Error("goal validator fixture missing");
      const document = await createDocumentAsHuman(
        db,
        { projectId: goal.projectId, userId: goal.userId },
        {
          placement: "library",
          title: "Child-only attachment",
          kind: GENERAL_DOCUMENT_KIND_NAME,
          body: "# Child grant",
          rationale: "Prove a goal validator does not inherit child attachment authority.",
        },
      );
      await grantDocumentAttachmentAsHuman(
        db,
        { projectId: goal.projectId, userId: goal.userId },
        {
          documentId: document.id,
          taskId: child.taskId,
          revisionId: document.revision.id,
          role: "reference",
          agentAccess: "read",
        },
      );
      const result = await seedSubmittedResultV2(db, child.taskId);

      await openRound(db, {
        target: { kind: "result", taskId: child.taskId, ...result },
        requester: {
          kind: "goalie",
          validatorOwnerTaskId: goal.taskId,
          requestedByAgentId: goal.coordinator.id,
          requesterTaskId: goal.taskId,
        },
        passes: [
          {
            roleSlug: validator.roleName.toLowerCase().replace(/[^a-z0-9]+/g, "_"),
            assignment: "Validate without borrowing the child document grant.",
          },
        ],
      });
      const [row] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, validator.agent.id));
      expect(row?.taskId).toBe(child.taskId);
      expect(row?.documentManifest).toEqual([]);
      expect(row?.payload).toContain("Validate without borrowing the child document grant.");
      expect(row?.payload).not.toContain(document.resultRef);
      const { runtimeId } = await createTestRuntime(db, {
        accountId: goal.accountId,
      });
      await makeAgentLive(db, validator.agent.id, runtimeId);
      hooks.runtimeAuthority = true;
      vi.mocked(sendRuntimeCommand).mockClear();

      await expect(dispatchPendingInputsForAgent(db, validator.agent.id)).resolves.toBe("sent");
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.every(([, command]) => command.type === "SendInput"),
      ).toBe(true);
      expect(commands("SendInput")).toEqual([
        expect.objectContaining({ type: "SendInput", text: row?.payload }),
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
