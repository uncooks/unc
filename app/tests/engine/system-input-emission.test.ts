import { actionCredentials } from "../helpers/action-envelope";
import { describe, expect, it, beforeEach, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { agents, events, pendingAgentInputs, projectModels, todos } from "@/server/db/schema";
import { mcpAssign, mcpAskAgent, mcpRaiseBlocker } from "@/server/engine/todo-create";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask, buildMcpSession } from "../helpers/fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import {
  maybeFireStaleBlockerNudge,
  nextStaleBlockersDeadline,
} from "@/server/engine/stale-blocker-nudge";
import { STALE_BLOCKER_MIN_AGE_MS, STALE_BLOCKER_NUDGE_THROTTLE_MS } from "@/lib/nudge-timings";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { markRuntimeReady } from "@/server/runtime/connection";
import { RUNTIME_PROTOCOL_VERSION, type RuntimeCommandBody } from "@/server/runtime/protocol";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { mcpResolveBlocker } from "@/server/engine/todos";
import { runtimes } from "@/server/db/schema";
import { runSendBoundary } from "../helpers/runtime-command-mocks";
import { TEST_CONNECTION_ID, TEST_EXECUTION_IDENTITY } from "../helpers/runtime-signal";

const sent = vi.hoisted(() => ({ commands: [] as RuntimeCommandBody[] }));

vi.mock("@/server/runtime/connection", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
    "@/server/runtime/connection",
  );
  const authority = await vi.importActual<typeof import("@/server/runtime/session-authority")>(
    "@/server/runtime/session-authority",
  );
  return {
    ...actual,
    authorityForRuntime: vi
      .spyOn(actual, "authorityForRuntime")
      .mockImplementation((runtimeId: string) =>
        authority.sessionAuthority(runtimeId, TEST_CONNECTION_ID, 1),
      ),
  };
});

vi.mock("@/server/runtime/commands", async () => {
  const { checkedRuntimeCommandMock, checkedSpyOn } =
    await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  checkedSpyOn(actual, "sendRuntimeCommand").mockImplementation(
    checkedRuntimeCommandMock(async (...args) => {
      const command = args[1];
      await runSendBoundary(args, () => {
        sent.commands.push(command);
      });
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: args[4] ?? ulid(),
        accepted: true,
      };
    }),
  );
  return { ...actual, sendRuntimeCommand: actual.sendRuntimeCommand };
});

beforeEach(() => {
  process.env.VITEST = "true";
  sent.commands.length = 0;
});

describe("SystemInput event emission", () => {
  describe("assignment kind", () => {
    it("emits SystemInput event when coordinator assigns work to worker via mcpAssign", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        if (!s.worker) throw new Error("need worker");
        const coord = buildMcpSession(s, "coordinator");
        const worker = buildMcpSession(s, "worker");

        await mcpAssign(db, coord, {
          agent_id: worker.agentWire,
          content: "do X",
        });

        // Query for SystemInput events scoped to task
        const systemInputEvents = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemInput")));

        expect(systemInputEvents).toHaveLength(1);
        const ev = systemInputEvents[0];
        if (!ev) throw new Error("expected SystemInput event");
        expect(ev.source).toBe("system");
        expect(ev.agentId).toBe(s.worker.id);
        const payload = ev.payload;
        if (payload.type !== "SystemInput")
          throw new Error(`expected SystemInput payload, got ${payload.type}`);
        expect(payload.kind).toBe("assignment");
        expect(payload.text).toContain("do X");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("rejects assignment at the model cap without creating a todo and still allows questions", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        if (!s.worker) throw new Error("need worker");
        const coord = buildMcpSession(s, "coordinator");
        const [workerRow] = await db
          .select({ agentConfig: agents.agentConfig })
          .from(agents)
          .where(eq(agents.id, s.worker.id))
          .limit(1);
        if (!workerRow) throw new Error("worker row missing");
        await db.insert(projectModels).values({
          id: ulid(),
          projectId: s.projectId,
          modelMatch: workerRow.agentConfig.model,
          autoCompactTokens: 300_000,
          maxCompactions: 2,
        });
        await db.insert(events).values({
          id: ulid(),
          taskId: s.taskId,
          agentId: s.worker.id,
          eventType: "ContextLength",
          source: "system",
          payload: {
            type: "ContextLength",
            agentId: String(s.worker.id),
            tokensUsed: 20_000,
            tokensMax: 200_000,
            compactions: 2,
          },
        });

        await expect(
          mcpAssign(db, coord, { agent_id: s.worker.wireName, content: "more work" }),
        ).rejects.toThrow(
          `${s.worker.wireName} has completed 2 compactions and reached this model's assignment limit of 2`,
        );
        expect(
          await db
            .select()
            .from(todos)
            .where(and(eq(todos.taskId, s.taskId), eq(todos.kind, "assignment"))),
        ).toEqual([]);

        await mcpAskAgent(db, coord, {
          agent_id: s.worker.wireName,
          content: "one short question",
        });
        expect(
          await db
            .select()
            .from(todos)
            .where(and(eq(todos.taskId, s.taskId), eq(todos.kind, "question"))),
        ).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("question kind", () => {
    it("emits SystemInput event when coordinator asks worker a question via mcpAskAgent", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { workerState: "working" });
        if (!s.worker) throw new Error("need worker");
        const coord = buildMcpSession(s, "coordinator");
        const worker = buildMcpSession(s, "worker");

        await mcpAskAgent(db, coord, {
          agent_id: worker.agentWire,
          content: "what is X?",
        });

        const systemInputEvents = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemInput")));

        expect(systemInputEvents).toHaveLength(1);
        const ev = systemInputEvents[0];
        if (!ev) throw new Error("expected SystemInput event");
        expect(ev.source).toBe("system");
        expect(ev.agentId).toBe(s.worker.id);
        const payload = ev.payload;
        if (payload.type !== "SystemInput")
          throw new Error(`expected SystemInput payload, got ${payload.type}`);
        expect(payload.kind).toBe("question");
        expect(payload.text).toContain("what is X");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("blocker kind", () => {
    it("emits SystemInput event when worker raises blocker via mcpRaiseBlocker", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        if (!s.worker) throw new Error("need worker");
        const worker = buildMcpSession(s, "worker");

        await mcpRaiseBlocker(db, worker, {
          content: "I need help unblocking",
        });

        const systemInputEvents = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemInput")));

        expect(systemInputEvents).toHaveLength(1);
        const ev = systemInputEvents[0];
        if (!ev) throw new Error("expected SystemInput event");
        expect(ev.source).toBe("system");
        expect(ev.agentId).toBe(s.coordinator.id);
        const payload = ev.payload;
        if (payload.type !== "SystemInput")
          throw new Error(`expected SystemInput payload, got ${payload.type}`);
        expect(payload.kind).toBe("blocker");
        expect(payload.text).toContain("I need help unblocking");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
    it("queues a blocker to a working coordinator without an interrupt", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { coordinatorState: "working" });
        if (!s.worker) throw new Error("need worker");
        const worker = buildMcpSession(s, "worker");

        await mcpRaiseBlocker(db, worker, { content: "need a decision" });

        const rows = await db
          .select({
            kind: pendingAgentInputs.kind,
            interrupt: pendingAgentInputs.interruptAfterInput,
          })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, s.coordinator.id));
        expect(rows).toEqual([{ kind: "blocker", interrupt: false }]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("stale_blocker_nudge", () => {
    const MIN = 60_000;

    /** A working coordinator on a connected runtime with one worker blocker open `ageMs`. */
    async function seedStaleBlocker(
      db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
      ageMs: number,
    ) {
      const s = await scaffoldTask(db, { coordinatorState: "working" });
      if (!s.worker) throw new Error("need worker");
      const worker = buildMcpSession(s, "worker");
      const blocker = await mcpRaiseBlocker(db, worker, { content: "need the staging creds" });
      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      await connectTestRuntime(db, runtimeId);
      await db.update(agents).set({ runtimeId }).where(eq(agents.id, s.coordinator.id));
      const raisedAt = new Date(Date.now() - ageMs);
      await db.update(todos).set({ createdAt: raisedAt }).where(eq(todos.id, blocker.todoId));
      return { s, worker, blocker, runtimeId, raisedAt };
    }

    async function nudges(
      db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
      taskId: string,
    ) {
      const rows = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, taskId), eq(events.eventType, "SystemInput")));
      return rows.filter(
        (row) => row.payload.type === "SystemInput" && row.payload.kind === "stale_blocker_nudge",
      );
    }

    it("names a blocker open past ten minutes and the open questions, without an interrupt", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { s, worker, blocker, runtimeId } = await seedStaleBlocker(db, 11 * MIN);
        const question = await mcpAskAgent(db, worker, {
          agent_id: s.coordinator.wireName,
          content: "which layout?",
        });

        const now = new Date();
        expect(await maybeFireStaleBlockerNudge(db, s.taskId, now)).toBe(true);
        const sent = await nudges(db, s.taskId);
        expect(sent).toHaveLength(1);
        expect(sent[0]?.agentId).toBe(s.coordinator.id);
        const text = sent[0]?.payload.type === "SystemInput" ? sent[0].payload.text : "";
        expect(text).toContain(
          `- todo #${String(blocker.id)} from \`${worker.agentWire}\` (open 11 min)`,
        );
        expect(text).toContain(`#${String(question.id)} from \`${worker.agentWire}\``);

        const rows = await db
          .select({ interrupt: pendingAgentInputs.interruptAfterInput })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.triggeringEventId, sent[0]?.id ?? ""));
        expect(rows).toEqual([{ interrupt: false }]);

        // Cooldown: quiet until exactly ten minutes after the last nudge.
        const cooldownEnd = new Date(now.getTime() + STALE_BLOCKER_NUDGE_THROTTLE_MS);
        expect(
          await maybeFireStaleBlockerNudge(db, s.taskId, new Date(cooldownEnd.getTime() - 1)),
        ).toBe(false);
        // Refresh the runtime lease at the later clock the call is made with.
        await connectTestRuntime(db, runtimeId, { now: cooldownEnd });
        expect(await maybeFireStaleBlockerNudge(db, s.taskId, cooldownEnd)).toBe(true);
        expect(await nudges(db, s.taskId)).toHaveLength(2);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    /** A second stale blocker from the worker, raised `ageMs` ago. */
    async function addBlocker(
      db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
      s: Awaited<ReturnType<typeof scaffoldTask>>,
      seq: number,
      content: string,
      ageMs: number,
    ) {
      const id = ulid();
      await db.insert(todos).values({
        id,
        taskId: s.taskId,
        seq,
        content,
        createdByAgentId: s.worker?.id ?? null,
        kind: "blocker",
        targetType: "agent",
        targetAgentId: s.coordinator.id,
        createdAt: new Date(Date.now() - ageMs),
      });
      return id;
    }

    /** The coordinator goes idle on a ready runtime, so a drain sends its queue. */
    async function idleOnReadyRuntime(
      db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
      coordinatorId: number,
      runtimeId: string,
    ) {
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: TEST_CONNECTION_ID,
          activeConnectionSeq: 1,
          connectionLeaseAt: new Date(),
        })
        .where(eq(runtimes.id, runtimeId));
      markRuntimeReady(runtimeId, TEST_CONNECTION_ID, 1);
      await db
        .update(agents)
        .set({
          state: "idle",
          executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
          turnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
          turnEpoch: TEST_EXECUTION_IDENTITY.turnEpoch,
        })
        .where(eq(agents.id, coordinatorId));
    }

    const reminderTexts = () =>
      sent.commands.flatMap((command) =>
        command.type === "SendInput" && command.text.includes("waiting on you")
          ? [command.text]
          : [],
      );

    async function queuedReminder(
      db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
      taskId: string,
    ) {
      return db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, taskId),
            eq(pendingAgentInputs.kind, "stale_blocker_nudge"),
          ),
        );
    }

    /** Queued reminders no send has claimed yet. */
    async function unsentReminders(
      db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
      taskId: string,
    ) {
      return (await queuedReminder(db, taskId)).filter((row) => row.dispatchClaimedAt === null);
    }

    it("sends a queued reminder for only the blockers still open", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { s, blocker, runtimeId } = await seedStaleBlocker(db, 12 * MIN);
        const secondId = await addBlocker(db, s, 90, "need the prod creds", 11 * MIN);
        expect(await maybeFireStaleBlockerNudge(db, s.taskId, new Date())).toBe(true);
        const [row] = await queuedReminder(db, s.taskId);
        expect(row?.dispatchGuard).toEqual({
          kind: "stale_blocker",
          blockerTodoIds: [blocker.todoId, secondId],
        });
        expect(row?.payload).toContain(`- todo #${String(blocker.id)} from`);
        expect(row?.payload).toContain("- todo #90 from");

        const coord = buildMcpSession(s, "coordinator");
        await mcpResolveBlocker(db, coord, { id: blocker.id, resolution: "creds shared" });
        await idleOnReadyRuntime(db, s.coordinator.id, runtimeId);
        await dispatchPendingInputsForAgent(db, s.coordinator.id);

        const [text] = reminderTexts();
        expect(reminderTexts()).toHaveLength(1);
        expect(text).toContain("This blocker has been waiting on you");
        expect(text).toContain("- todo #90 from");
        expect(text).not.toContain(`- todo #${String(blocker.id)} from`);
        expect(await unsentReminders(db, s.taskId)).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("drops a queued reminder whose every blocker was handled before delivery", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { s, blocker, runtimeId } = await seedStaleBlocker(db, 12 * MIN);
        const secondId = await addBlocker(db, s, 90, "need the prod creds", 11 * MIN);
        expect(await maybeFireStaleBlockerNudge(db, s.taskId, new Date())).toBe(true);
        const coord = buildMcpSession(s, "coordinator");
        await mcpResolveBlocker(db, coord, { id: blocker.id, resolution: "creds shared" });
        // Delegated: an open child todo under the blocker means it is handled.
        await db.insert(todos).values({
          id: ulid(),
          taskId: s.taskId,
          seq: 99,
          content: "fix it",
          createdByAgentId: s.coordinator.id,
          kind: "assignment",
          targetType: "agent",
          targetAgentId: s.worker?.id ?? null,
          parentTodoId: secondId,
        });
        await idleOnReadyRuntime(db, s.coordinator.id, runtimeId);
        await dispatchPendingInputsForAgent(db, s.coordinator.id);
        expect(reminderTexts()).toEqual([]);
        expect(await queuedReminder(db, s.taskId)).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("never sends a claimed reminder whose blockers changed before the send", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { s, blocker, runtimeId } = await seedStaleBlocker(db, 12 * MIN);
        await addBlocker(db, s, 90, "need the prod creds", 11 * MIN);
        expect(await maybeFireStaleBlockerNudge(db, s.taskId, new Date())).toBe(true);
        await idleOnReadyRuntime(db, s.coordinator.id, runtimeId);

        let resolved = false;
        await dispatchPendingInputsForAgent(db, s.coordinator.id, {
          onClaimCommitted: async (claim) => {
            if (resolved || claim.row.kind !== "stale_blocker_nudge") return;
            resolved = true;
            await db
              .update(todos)
              .set({ completed: true, completedAt: new Date(), resolution: "done" })
              .where(eq(todos.id, blocker.todoId));
          },
        });
        expect(resolved).toBe(true);
        if ((await unsentReminders(db, s.taskId)).length > 0)
          await dispatchPendingInputsForAgent(db, s.coordinator.id);

        expect(reminderTexts()).toHaveLength(1);
        expect(reminderTexts()[0]).toContain("- todo #90 from");
        expect(reminderTexts()[0]).not.toContain(`- todo #${String(blocker.id)} from`);
        expect(await unsentReminders(db, s.taskId)).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("re-checks a guardless queued reminder against the blockers its text lists", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { s, blocker, runtimeId } = await seedStaleBlocker(db, 12 * MIN);
        await addBlocker(db, s, 90, "need the prod creds", 11 * MIN);
        expect(await maybeFireStaleBlockerNudge(db, s.taskId, new Date())).toBe(true);
        // Queued without a guard; an open blocker it never listed must not join it.
        await db
          .update(pendingAgentInputs)
          .set({ dispatchGuard: null })
          .where(eq(pendingAgentInputs.kind, "stale_blocker_nudge"));
        await addBlocker(db, s, 91, "unlisted", 20 * MIN);

        await db
          .update(todos)
          .set({ completed: true, completedAt: new Date(), resolution: "done" })
          .where(eq(todos.id, blocker.todoId));
        await idleOnReadyRuntime(db, s.coordinator.id, runtimeId);
        await dispatchPendingInputsForAgent(db, s.coordinator.id);

        expect(reminderTexts()).toHaveLength(1);
        expect(reminderTexts()[0]).toContain("- todo #90 from");
        expect(reminderTexts()[0]).not.toContain("- todo #91 from");
        expect(reminderTexts()[0]).not.toContain(`- todo #${String(blocker.id)} from`);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("stays quiet for a fresh blocker, a handled blocker and a dreaming coordinator", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { s, blocker, runtimeId, raisedAt } = await seedStaleBlocker(db, 5 * MIN);
        expect(await maybeFireStaleBlockerNudge(db, s.taskId, new Date())).toBe(false);
        expect(await nextStaleBlockersDeadline(db, runtimeId, new Date())).toEqual(
          new Date(raisedAt.getTime() + STALE_BLOCKER_MIN_AGE_MS),
        );

        await db
          .update(todos)
          .set({ createdAt: new Date(Date.now() - 30 * MIN) })
          .where(eq(todos.id, blocker.todoId));
        await db
          .update(agents)
          .set({ dreamingRequestedAt: new Date() })
          .where(eq(agents.id, s.coordinator.id));
        expect(await maybeFireStaleBlockerNudge(db, s.taskId, new Date())).toBe(false);
        await db
          .update(agents)
          .set({ dreamingRequestedAt: null })
          .where(eq(agents.id, s.coordinator.id));

        // Delegated: an open child todo under the blocker means it is being handled.
        await db.insert(todos).values({
          id: ulid(),
          taskId: s.taskId,
          seq: 99,
          content: "fix it",
          createdByAgentId: s.coordinator.id,
          kind: "assignment",
          targetType: "agent",
          targetAgentId: s.worker?.id ?? null,
          parentTodoId: blocker.todoId,
        });
        expect(await maybeFireStaleBlockerNudge(db, s.taskId, new Date())).toBe(false);
        expect(await nextStaleBlockersDeadline(db, runtimeId, new Date())).toBeNull();
        expect(await nudges(db, s.taskId)).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("approvePlan kind", () => {
    it("emits SystemInput event with plan_verdict kind when plan is approved", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          taskStatus: "planning",
          coordinatorState: "unknown",
          withWorker: false,
          requirePlanApproval: true,
        });
        const { runtimeId } = await createTestRuntime(db, {
          accountId: s.accountId,
        });
        await db.update(agents).set({ runtimeId }).where(eq(agents.id, s.coordinator.id));

        // Insert a pending plan
        const planId = ulid();
        await installExactCurrentPlanSnapshot(db, {
          planId,
          taskId: s.taskId,
          content: "Phase 1: do X",
        });

        const ctx = {
          db,
          session: {
            session: {
              id: "sess-test",
              userId: s.userId,
              expiresAt: new Date(Date.now() + 86400_000),
              token: "test",
              createdAt: new Date(),
              updatedAt: new Date(),
              activeOrganizationId: s.accountId,
            },
            user: {
              id: s.userId,
              name: "test",
              email: "test@test.local",
              emailVerified: true,
              image: null,
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          },
        };

        const caller = taskOrchestrationRouter.createCaller(ctx);
        await caller.approvePlan({
          projectId: s.projectId,
          taskId: s.taskId,
          ...(await actionCredentials(db, s.taskId, "approve_plan")),
        });

        const systemInputEvents = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemInput")));

        expect(systemInputEvents).toHaveLength(1);
        const ev = systemInputEvents[0];
        if (!ev) throw new Error("expected SystemInput event");
        expect(ev.source).toBe("system");
        expect(ev.agentId).toBe(s.coordinator.id);
        const payload = ev.payload;
        if (payload.type !== "SystemInput")
          throw new Error(`expected SystemInput payload, got ${payload.type}`);
        // The verdict row in the transcript
        // already says this, and the rejection's prose renders as the person's
        // own turn, so the delivery line is machine-facing scaffolding.
        expect(payload.kind).toBe("plan_verdict");
        expect(payload.text).toContain("approved");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("rejectPlan kind", () => {
    it("emits SystemInput event with plan_verdict kind when plan is rejected", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          taskStatus: "planning",
          coordinatorState: "unknown",
          withWorker: false,
          requirePlanApproval: true,
        });

        // Insert a pending plan
        const planId = ulid();
        await installExactCurrentPlanSnapshot(db, {
          planId,
          taskId: s.taskId,
          content: "Phase 1: do X",
        });

        const ctx = {
          db,
          session: {
            session: {
              id: "sess-test",
              userId: s.userId,
              expiresAt: new Date(Date.now() + 86400_000),
              token: "test",
              createdAt: new Date(),
              updatedAt: new Date(),
              activeOrganizationId: s.accountId,
            },
            user: {
              id: s.userId,
              name: "test",
              email: "test@test.local",
              emailVerified: true,
              image: null,
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          },
        };

        const caller = taskOrchestrationRouter.createCaller(ctx);
        await caller.rejectPlan({
          projectId: s.projectId,
          taskId: s.taskId,
          feedback: "Needs more detail",
          ...(await actionCredentials(db, s.taskId, "reject_plan")),
        });

        const systemInputEvents = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemInput")));

        expect(systemInputEvents).toHaveLength(1);
        const ev = systemInputEvents[0];
        if (!ev) throw new Error("expected SystemInput event");
        expect(ev.source).toBe("system");
        expect(ev.agentId).toBe(s.coordinator.id);
        const payload = ev.payload;
        if (payload.type !== "SystemInput")
          throw new Error(`expected SystemInput payload, got ${payload.type}`);
        expect(payload.kind).toBe("plan_verdict");
        expect(payload.text).toContain("rejected");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("sendCoordinatorInput does not emit SystemInput", () => {
    it("sendCoordinatorInput writes UserChat but not SystemInput event", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);

        const ctx = {
          db,
          session: {
            session: {
              id: "sess-test",
              userId: s.userId,
              expiresAt: new Date(Date.now() + 86400_000),
              token: "test",
              createdAt: new Date(),
              updatedAt: new Date(),
              activeOrganizationId: s.accountId,
            },
            user: {
              id: s.userId,
              name: "test",
              email: "test@test.local",
              emailVerified: true,
              image: null,
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          },
        };

        const caller = taskOrchestrationRouter.createCaller(ctx);
        await caller.sendCoordinatorInput({
          commandId: crypto.randomUUID(),
          projectId: s.projectId,
          taskId: s.taskId,
          text: "Test message",
        });

        // The UserChat row is the person's turn. The only SystemInput is the
        // control-plane framing the coordinator received around it.
        const systemInputEvents = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemInput")));

        expect(systemInputEvents).toHaveLength(1);
        const recorded = systemInputEvents[0]?.payload;
        if (recorded?.type !== "SystemInput") throw new Error("expected a SystemInput");
        expect(recorded.kind).toBe("user_chat");
        expect(recorded.pendingInputId).toBeDefined();
        expect(recorded.text).toMatch(/Message from user_\S+ via unc UI at \S+:\nTest message/);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("drain stale inputs behavior", () => {
    it("does not emit SystemInput event when draining stale rows", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        // Start with coordinator working so question gets queued (no runtime needed)
        const s = await scaffoldTask(db, { coordinatorState: "working" });
        if (!s.worker) throw new Error("need worker");

        const worker = buildMcpSession(s, "worker");
        const coord = buildMcpSession(s, "coordinator");

        // Ask a question from worker to coordinator (gets queued, creates SystemInput at queue time)
        await mcpAskAgent(db, worker, {
          agent_id: coord.agentWire,
          content: "what should I do?",
        });

        // Verify one SystemInput event was created at queue time
        const eventsAfterQueue = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemInput")));

        expect(eventsAfterQueue).toHaveLength(1);
        const initialEvent = eventsAfterQueue[0];
        if (!initialEvent) throw new Error("expected SystemInput event");
        const initialEventId = initialEvent.id;

        // Manually insert a stale pending input row (simulating a question from before the last state check)
        // This row will be dropped by drain without being sent
        await db.insert(pendingAgentInputs).values({
          id: ulid(),
          taskId: s.taskId,
          targetAgentId: s.coordinator.id,
          payload: "old question that should be stale",
          kind: "question",
        });

        // Now drain - this will handle pending inputs but should NOT emit new SystemInput events
        const { dispatchPendingInputsForAgent } = await import("@/server/engine/delivery");
        await dispatchPendingInputsForAgent(db, s.coordinator.id);

        // Verify still only one SystemInput event (the one from the original queue, not from the drain)
        const eventsAfterDrain = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemInput")));

        expect(eventsAfterDrain).toHaveLength(1);
        const afterDrainEvent = eventsAfterDrain[0];
        if (!afterDrainEvent) throw new Error("expected SystemInput event");
        expect(afterDrainEvent.id).toBe(initialEventId);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("non-stale drain behavior", () => {
    it("does not double-emit SystemInput when draining non-stale queued inputs", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        // Start with coordinator working so question gets queued to pendingAgentInputs
        const s = await scaffoldTask(db, { coordinatorState: "working" });
        if (!s.worker) throw new Error("need worker");

        const worker = buildMcpSession(s, "worker");
        const coord = buildMcpSession(s, "coordinator");

        // Ask a question from worker to coordinator (this goes to pendingAgentInputs, creates SystemInput)
        await mcpAskAgent(db, worker, {
          agent_id: coord.agentWire,
          content: "what should I do?",
        });

        // Verify one SystemInput event was created at queue time
        const eventsAfterQueue = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemInput")));

        expect(eventsAfterQueue).toHaveLength(1);

        // Change coordinator to idle
        await db.update(agents).set({ state: "idle" }).where(eq(agents.id, s.coordinator.id));

        // Now drain (will send the pending question to the now-idle coordinator)
        const { dispatchPendingInputsForAgent } = await import("@/server/engine/delivery");
        await dispatchPendingInputsForAgent(db, s.coordinator.id);

        // Verify still only one SystemInput event (no double-recording from drain)
        const eventsAfterDrain = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemInput")));

        expect(eventsAfterDrain).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});
