import { acceptDecisionRuntimeInput } from "@/server/integrations/routing/decision-runtime-order";
import { settleInitialAssignmentConsumptionWithWriter } from "@/server/engine/pending-input-outbox";
import { must } from "../helpers/assert";
import { beforeEach, describe, expect, it, vi, afterEach } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { events, pendingAgentInputs, agents, taskStates } from "@/server/db/schema";
import {
  OwnerContext,
  OwnerContextMisuseError,
  lockAgentInputOwner,
  lockAgentWorkflowOwner,
  insertAgentOwner,
  heldOrLockAgentForInput,
  lockTaskOwnerRow,
  lockTaskOwner,
  lockTaskStateOwner,
  ownerEventType,
  registerOwnerEvent,
} from "@/server/task-state/owner-context";
import { applyTaskOwnerMutations } from "@/server/task-state/owner-mutations";
import { hasPrecommitPreparation } from "@/server/scheduler/dispatch-collection";
import { markChannelStatusDirty } from "@/server/integrations/outbound/status-snapshot";
import {
  PendingInputCoverageError,
  insertPendingAgentInput,
} from "@/server/engine/pending-input-insert";
import * as eventsModule from "@/server/engine/events";
import { insertTaskEventRow } from "@/server/engine/events";
import { deliverOrQueueToAgent } from "@/server/engine/delivery";
import { type Tx } from "@/server/task-state/tx";
import { renderFrozenDocumentManifest } from "@/server/engine/document-manifest";
import { formatAssignmentLine } from "@/server/engine/messages";
import { mapUiEventWireToTranscriptEvent } from "@/lib/chat-transcript-events";
import { uiEventWireFromRowOrNull } from "@/server/ui/event-wire";
import { createTestDatabase, destroyTestDatabase, observeTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { type WebSocket } from "ws";
import { registerUiTaskSubscriber, resetUiHubForTests } from "@/server/ui/hub";
import { setUiFanoutAdmissionForTests } from "@/server/ui/membership-authority";
import { createTestRuntime } from "../helpers/runtime-fixtures";

describe("pending-input-transcript-coverage", () => {
  it("reads no-inbox assignment acceptance once without claiming decision authority", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const incarnation = crypto.randomUUID();
      await db
        .update(agents)
        .set({ turnIncarnationId: incarnation })
        .where(eq(agents.id, s.coordinator.id));
      const [row] = await db
        .insert(pendingAgentInputs)
        .values({
          id: crypto.randomUUID(),
          taskId: s.taskId,
          targetAgentId: s.coordinator.id,
          payload: "assignment",
          kind: "review_notice",
          notificationId: `first-start-assignment:${s.taskId}:acceptance`,
          dispatchClaimedAt: new Date(),
          deliveryAttemptId: crypto.randomUUID(),
          sentSpawnIncarnationId: incarnation,
        })
        .returning();
      if (!row) throw new Error("missing assignment");
      const observed = observeTestDatabase(pglite);
      await observed.db.transaction((tx) => acceptDecisionRuntimeInput(tx, row));
      expect(observed.queries.filter((query) => query.sql.startsWith("select "))).toHaveLength(1);
      expect(
        (await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, row.id)))[0],
      ).toEqual(row);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  beforeEach(() => {
    process.env.VITEST = "true";
    vi.restoreAllMocks();
  });

  describe("pending input transcript coverage", () => {
    it("records integration presentation beside the delivered text", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const integration = {
          provider: "github",
          eventType: "github.ci",
          author: { kind: "machine" as const },
        };
        const inserted = await db.transaction((tx) =>
          insertPendingAgentInput(
            tx,
            {
              id: ulid(),
              taskId: s.taskId,
              targetAgentId: s.coordinator.id,
              payload: "Event github.ci, outside this task's channels.\n\nChecks failed.",
              kind: "integration_delivery",
            },
            { emit: { kind: "integration_delivery", body: "Checks failed.", integration } },
          ),
        );
        expect(inserted.event?.payload).toMatchObject({
          type: "SystemInput",
          kind: "integration_delivery",
          text: inserted.row?.payload,
          body: "Checks failed.",
          integration,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("stores an explicit row kind independently from its emission kind", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const inserted = await db.transaction((tx) =>
          insertPendingAgentInput(
            tx as Tx,
            {
              id: ulid(),
              taskId: s.taskId,
              targetAgentId: s.coordinator.id,
              payload: "Plan approved.",
              kind: "review_notice",
            },
            { emit: { kind: "plan_verdict" } },
          ),
        );

        // Row and emission kinds are independently explicit.
        expect(inserted.row?.kind).toBe("review_notice");
        expect(inserted.event?.eventType).toBe("SystemInput");
        const payload = inserted.event?.payload;
        if (payload?.type !== "SystemInput") throw new Error("expected a SystemInput payload");
        expect(payload.kind).toBe("plan_verdict");
        expect(payload.text).toBe("Plan approved.");

        // An emitted delivery keeps triggeringEventId null so contentHash dedup stays on.
        expect(inserted.row?.triggeringEventId).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("links a covered row to the event that already carries its prose, and writes no second one", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const covering = await insertTaskEventRow(db, {
          taskId: s.taskId,
          agentId: null,
          eventType: "UserChat",
          source: "user",
          payload: { type: "UserChat", userId: "u", text: "ship it" },
        });
        if (!covering) throw new Error("expected a covering event");

        const inserted = await db.transaction((tx) =>
          insertPendingAgentInput(
            tx as Tx,
            {
              id: ulid(),
              taskId: s.taskId,
              targetAgentId: s.coordinator.id,
              payload: "ship it",
              kind: "review_notice",
            },
            { coveredByEventId: covering.id },
          ),
        );

        expect(inserted.row?.triggeringEventId).toBe(covering.id);
        expect(inserted.event).toBeUndefined();
        const systemInputs = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemInput")));
        expect(systemInputs).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("records the delivered payload when it adds control-plane text the covering event lacks", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const covering = await insertTaskEventRow(db, {
          taskId: s.taskId,
          agentId: null,
          eventType: "UserChat",
          source: "user",
          payload: { type: "UserChat", userId: "u", text: "ship it" },
        });
        if (!covering) throw new Error("expected a covering event");
        const payload = "## Follow-up\n\nNew branch.\n\n---\n\nship it";

        const inserted = await db.transaction((tx) =>
          insertPendingAgentInput(
            tx as Tx,
            {
              id: ulid(),
              taskId: s.taskId,
              targetAgentId: s.coordinator.id,
              payload,
              kind: "user_chat",
            },
            { coveredByEventId: covering.id },
          ),
        );

        expect(inserted.row?.triggeringEventId).toBe(covering.id);
        const recorded = inserted.event?.payload;
        if (recorded?.type !== "SystemInput") throw new Error("expected a wrapper SystemInput");
        expect(recorded.kind).toBe("user_chat");
        expect(recorded.text).toBe(payload);
        expect(recorded.pendingInputId).toBe(inserted.row?.id);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("records the send-time manifest instruction rather than the file link", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const manifest = [
          {
            projectId: "p",
            documentId: "d",
            revisionId: "r",
            relativePath: "unc/doc/1-27.md",
            ref: "unc://unc/document/1-27",
          },
        ];
        const inserted = await db.transaction((tx) =>
          insertPendingAgentInput(
            tx as Tx,
            {
              id: ulid(),
              taskId: s.taskId,
              targetAgentId: s.coordinator.id,
              payload:
                "[document attached] `unc://unc/document/1-27`: [file](file://unc/doc/1-27.md)",
              kind: "document_attachment_notice",
              documentManifest: manifest,
            },
            { emit: { kind: "document_attachment_notice" } },
          ),
        );
        const recorded = inserted.event?.payload;
        if (recorded?.type !== "SystemInput") throw new Error("expected a SystemInput");
        expect(recorded.text).toBe(
          "[document attached] `unc://unc/document/1-27`: read unc://unc/document/1-27 for the attached document",
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("projects a worker assignment with an attached document as the brief plus its delivered text", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const content = "Audit the schema.";
        const manifest = [
          {
            projectId: "p",
            documentId: "d",
            revisionId: "r",
            relativePath: "unc/doc/1-27.md",
            ref: "unc://unc/document/1-27",
          },
        ];
        const payload = renderFrozenDocumentManifest(
          formatAssignmentLine("coordinator", content, 3),
          manifest,
        );
        const inserted = await db.transaction((tx) =>
          insertPendingAgentInput(
            tx as Tx,
            {
              id: ulid(),
              taskId: s.taskId,
              targetAgentId: s.coordinator.id,
              payload,
              kind: "assignment",
              documentManifest: manifest,
            },
            {
              emit: {
                kind: "assignment",
                sender: { agentId: s.coordinator.id, wire: "coordinator" },
                todoSeq: 3,
                body: content,
              },
            },
          ),
        );
        const wire = inserted.event ? uiEventWireFromRowOrNull(inserted.event) : null;
        if (!wire) throw new Error("expected the assignment's transcript row");
        const projected = mapUiEventWireToTranscriptEvent(wire);
        if (projected?.kind !== "directed") throw new Error("expected a directed row");
        expect(projected.body).toBe(content);
        if (wire.payload.type !== "SystemInput") throw new Error("expected a SystemInput");
        expect(wire.payload.text).toContain("(use `todos finish 3 --content TEXT`)");
        expect(wire.payload.text).toContain(
          "## Attached documents\n\n- Read unc://unc/document/1-27 for the attached document.",
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("refuses a coverage claim that does not hold up", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const other = await scaffoldTask(db, { taskNumber: 2, taskSlug: "task-2" });

        const queue = (coveredByEventId: string) =>
          db.transaction((tx) =>
            insertPendingAgentInput(
              tx as Tx,
              {
                id: ulid(),
                taskId: s.taskId,
                targetAgentId: s.coordinator.id,
                payload: "text",
                kind: "review_notice",
              },
              { coveredByEventId },
            ),
          );

        await expect(queue(ulid())).rejects.toThrow(PendingInputCoverageError);

        const crossTask = await insertTaskEventRow(db, {
          taskId: other.taskId,
          agentId: null,
          eventType: "UserChat",
          source: "user",
          payload: { type: "UserChat", userId: "u", text: "elsewhere" },
        });
        if (!crossTask) throw new Error("expected a cross-task event");
        await expect(queue(crossTask.id)).rejects.toThrow(/belongs to task/);

        // Visible in the transcript, but carries none of the delivered prose.
        const wrongType = await insertTaskEventRow(db, {
          taskId: s.taskId,
          agentId: null,
          eventType: "ValidationStarted",
          source: "system",
          payload: {
            type: "ValidationStarted",
            validationId: ulid(),
            kind: "plan",
            validatorWire: "validator",
            attempt: 1,
          },
        });
        if (!wrongType) throw new Error("expected a ValidationStarted event");
        await expect(queue(wrongType.id)).rejects.toThrow(/cannot cover a pending input/);

        const rows = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, s.taskId));
        expect(rows).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("emits nothing for an ignored conflict, so an adopted row keeps one transcript row", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const id = ulid();
        const values = {
          kind: "review_notice" as const,
          id,
          taskId: s.taskId,
          targetAgentId: s.coordinator.id,
          payload: "once",
        };
        const first = await db.transaction((tx) =>
          insertPendingAgentInput(
            tx as Tx,
            values,
            { emit: { kind: "review_notice" } },
            {
              ignoreConflict: true,
            },
          ),
        );
        const second = await db.transaction((tx) =>
          insertPendingAgentInput(
            tx as Tx,
            values,
            { emit: { kind: "review_notice" } },
            {
              ignoreConflict: true,
            },
          ),
        );

        expect(first.row?.id).toBe(id);
        expect(first.event).toBeDefined();
        expect(second.row).toBeUndefined();
        expect(second.event).toBeUndefined();
        const systemInputs = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemInput")));
        expect(systemInputs).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("leaves no orphan row when the transcript write fails on the plain delivery path", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        // Idle agent, no runtime: delivery queues rather than typing into a session.
        const s = await scaffoldTask(db, { coordinatorState: "idle" });
        const spy = vi
          .spyOn(eventsModule, "insertTaskEventRow")
          .mockRejectedValue(new Error("transcript write failed"));

        await expect(
          deliverOrQueueToAgent(db, {
            taskId: s.taskId,
            targetAgentId: s.coordinator.id,
            payload: "you will never read this",
            kind: "review_notice",
            interruptAfterInput: false,
          }),
        ).rejects.toThrow("transcript write failed");
        spy.mockRestore();

        const rows = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, s.taskId));
        expect(rows).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("owner context contract", () => {
  it("retains only its own inserted agent and stales it on savepoint exit", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const observed = observeTestDatabase(pglite);
      await observed.db.transaction(async (tx) => {
        const owners = OwnerContext.open(tx);
        const created = await insertAgentOwner(tx, {
          taskId: s.taskId,
          roleId: s.coordinatorRoleId,
          wireName: "created-owner",
          state: "unknown",
          worktreePath: "",
          branchName: "",
          agentConfig: { type: "codex", model: "gpt-5" },
        });
        if (!created) throw new Error("missing created agent");
        observed.queries.length = 0;
        expect(await heldOrLockAgentForInput(tx, owners, created.id)).toMatchObject({
          id: created.id,
          state: created.state,
        });
        expect(observed.queries).toHaveLength(0);
        await tx.transaction(async (child) => {
          await child.update(agents).set({ state: "errored" }).where(eq(agents.id, created.id));
        });
        expect(await heldOrLockAgentForInput(tx, owners, created.id)).toMatchObject({
          state: "errored",
        });
        expect(observed.queries.filter((q) => q.sql.includes('from "agents"'))).toHaveLength(1);
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("retains the exact first-start agent lock and patches it from owner mutations", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const observed = observeTestDatabase(pglite);
      await observed.db.transaction(async (tx) => {
        const owners = OwnerContext.open(tx);
        const task = await lockTaskOwnerRow(tx, owners, s.taskId, "no_key_update");
        if (!task) throw new Error("task fixture missing");
        const configuration = await lockAgentWorkflowOwner(tx, owners, {
          taskId: s.taskId,
          agentId: s.coordinator.id,
          workflowId: task.workflowId,
        });
        expect(configuration?.workflow?.id).toBe(task.workflowId);
        const retryAt = new Date("2026-10-31T00:00:00Z");
        await applyTaskOwnerMutations(tx, task, [
          {
            ownerKind: "agent",
            ownerId: s.coordinator.id,
            expected: { retryNotBefore: null },
            changes: { retryNotBefore: retryAt },
          },
        ]);
        observed.queries.length = 0;
        expect(await heldOrLockAgentForInput(tx, owners, s.coordinator.id)).toMatchObject({
          id: s.coordinator.id,
          retryNotBefore: retryAt,
        });
        expect(observed.queries).toHaveLength(0);
        owners.invalidate(tx, "agent", s.coordinator.id, ["retryNotBefore"]);
        expect(await heldOrLockAgentForInput(tx, owners, s.coordinator.id)).toMatchObject({
          retryNotBefore: retryAt,
        });
        expect(observed.queries.filter((q) => q.sql.includes('from "agents"'))).toHaveLength(1);
        expect(
          await lockAgentWorkflowOwner(tx, owners, {
            taskId: "foreign",
            agentId: s.coordinator.id,
            workflowId: task.workflowId,
          }),
        ).toBeNull();
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("binds to its exact transaction handle and refuses reuse after the transaction", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      let escaped: OwnerContext | undefined;
      let escapedTx: Tx | undefined;
      await db.transaction(async (raw) => {
        const tx = raw as Tx;
        const owners = OwnerContext.open(tx);
        escaped = owners;
        escapedTx = tx;
        await lockTaskOwner(tx, owners, s.taskId, "no_key_update");
        // Any other handle (the root db, another transaction) is refused.
        expect(() => owners.held(db, "task", s.taskId, { lock: "none", fields: ["id"] })).toThrow(
          OwnerContextMisuseError,
        );
        await tx.transaction((savepoint) => {
          expect(() =>
            owners.held(savepoint, "task", s.taskId, { lock: "none", fields: ["id"] }),
          ).toThrow(OwnerContextMisuseError);
          // The parent context is unusable while one of its savepoints is open.
          expect(() => owners.held(tx, "task", s.taskId, { lock: "none", fields: ["id"] })).toThrow(
            OwnerContextMisuseError,
          );
          return Promise.resolve();
        });
      });
      expect(() =>
        escaped?.held(must(escapedTx, "transaction handle"), "task", s.taskId, {
          lock: "none",
          fields: ["id"],
        }),
      ).toThrow(OwnerContextMisuseError);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("invalidates the retained initial-assignment handoff field after consumption", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const notificationId = `first-start-assignment:${s.taskId}:freshness`;
      await db.insert(pendingAgentInputs).values({
        id: crypto.randomUUID(),
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        payload: "assignment",
        kind: "review_notice",
        notificationId,
      });
      await db.transaction(async (raw) => {
        const tx = raw as Tx;
        const owners = OwnerContext.open(tx);
        await lockTaskOwner(tx, owners, s.taskId, "no_key_update");
        expect(
          owners.held(tx, "task", s.taskId, {
            lock: "no_key_update",
            fields: ["initialAssignmentHandedOffAt"],
          })?.initialAssignmentHandedOffAt,
        ).toBeNull();
        expect(
          await settleInitialAssignmentConsumptionWithWriter(tx, notificationId, {
            taskId: s.taskId,
            agentId: s.coordinator.id,
            executionGeneration: 0,
          }),
        ).toBe(true);
        expect(
          owners.held(tx, "task", s.taskId, {
            lock: "no_key_update",
            fields: ["initialAssignmentHandedOffAt"],
          }),
        ).toBeNull();
        await lockTaskOwner(tx, owners, s.taskId, "no_key_update");
        expect(
          owners.held(tx, "task", s.taskId, {
            lock: "no_key_update",
            fields: ["initialAssignmentHandedOffAt"],
          })?.initialAssignmentHandedOffAt,
        ).toBeInstanceOf(Date);
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("never promotes an unlocked snapshot and never exposes an invalidated field", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      await db.transaction(async (raw) => {
        const tx = raw as Tx;
        const owners = OwnerContext.open(tx);
        const [unlocked] = await tx
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, s.taskId));
        if (!unlocked) throw new Error("expected a task state");
        expect("record" in owners).toBe(false);
        expect(
          owners.held(tx, "taskState", s.taskId, { lock: "update", fields: ["phase"] }),
        ).toBeNull();
        // A clone of the unlocked row carries no authority: only the lock function's own
        // statement, which observes this write, makes the row locked.
        const clone = { ...unlocked, phase: "closed" as const };
        owners.patch(tx, "taskState", s.taskId, clone);
        expect(
          owners.held(tx, "taskState", s.taskId, { lock: "update", fields: ["phase"] }),
        ).toBeNull();
        await tx
          .update(taskStates)
          .set({ cycle: unlocked.cycle + 7 })
          .where(eq(taskStates.taskId, s.taskId));
        const locked = await lockTaskStateOwner(tx, owners, s.taskId, "update");
        expect(locked?.cycle).toBe(unlocked.cycle + 7);
        expect(
          owners.held(tx, "taskState", s.taskId, { lock: "update", fields: ["cycle"] })?.cycle,
        ).toBe(unlocked.cycle + 7);

        owners.invalidate(tx, "taskState", s.taskId, ["phase"]);
        const withoutPhase = owners.held(tx, "taskState", s.taskId, {
          lock: "update",
          fields: ["cycle", "outcome"],
        });
        expect(withoutPhase).not.toBeNull();
        expect(withoutPhase && "phase" in withoutPhase).toBe(false);
        expect(
          owners.held(tx, "taskState", s.taskId, { lock: "update", fields: ["phase"] }),
        ).toBeNull();
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("records the locked recipient and its runtime projection with the send fields", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      const incarnation = crypto.randomUUID();
      await db
        .update(agents)
        .set({ runtimeId, pid: 4321, turnIncarnationId: incarnation, turnEpoch: 3 })
        .where(eq(agents.id, s.coordinator.id));
      await db.transaction(async (raw) => {
        const tx = raw as Tx;
        const owners = OwnerContext.open(tx);
        const locked = await lockAgentInputOwner(tx, owners, s.coordinator.id);
        if (!locked?.runtime) throw new Error("expected a recipient bound to a runtime");
        expect(locked.agent).toMatchObject({
          id: s.coordinator.id,
          pid: 4321,
          turnIncarnationId: incarnation,
          turnEpoch: 3,
          shutdownRequestedAt: null,
          dreamingRequestedAt: null,
          retryNotBefore: null,
          runtimeSpawnAcceptedIncarnationId: null,
        });
        expect(locked.runtime).toHaveProperty("activeConnectionId");
        expect(locked.runtime).toHaveProperty("activeConnectionSeq");
        // The recipient row is held FOR UPDATE; the runtime row is only observed.
        expect(
          owners.held(tx, "agent", s.coordinator.id, {
            lock: "update",
            fields: ["pid", "turnIncarnationId", "executionGeneration"],
          }),
        ).toMatchObject({ pid: 4321, turnIncarnationId: incarnation });
        expect(
          owners.held(tx, "runtime", locked.runtime.id, {
            lock: "share",
            fields: ["activeConnectionId"],
          }),
        ).toBeNull();
        expect(await lockAgentInputOwner(tx, owners, -1)).toBeNull();
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps the nudge dispatch guard for a SystemInput covered in the same transaction", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const inserted = await db.transaction(async (raw) => {
        const tx = raw as Tx;
        const event = must(
          await insertTaskEventRow(tx, {
            taskId: s.taskId,
            agentId: s.coordinator.id,
            eventType: "SystemInput",
            source: "system",
            payload: {
              type: "SystemInput",
              kind: "run_dev_server_nudge",
              text: "start the dev server",
            },
          }),
          "covering event",
        );
        return insertPendingAgentInput(
          tx,
          {
            id: ulid(),
            taskId: s.taskId,
            targetAgentId: s.coordinator.id,
            payload: "start the dev server",
            kind: "review_notice",
          },
          { coveredByEventId: event.id },
        );
      });
      expect(must(inserted.row, "pending input").dispatchGuard).toEqual({
        kind: "nudge",
        nudgeKind: "run_dev_server_nudge",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("re-reads after a committed savepoint and leaks nothing from a rolled-back one", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const eventId = ulid();
      await db.transaction(async (raw) => {
        const tx = raw as Tx;
        const owners = OwnerContext.open(tx);
        const before = await lockTaskStateOwner(tx, owners, s.taskId, "update");
        if (!before) throw new Error("expected a task state");

        let child: OwnerContext | undefined;
        let childTx: Tx | undefined;
        await tx.transaction(async (savepoint) => {
          await savepoint
            .update(taskStates)
            .set({ cycle: before.cycle + 1 })
            .where(eq(taskStates.taskId, s.taskId));
        });
        expect(
          owners.held(tx, "taskState", s.taskId, { lock: "update", fields: ["cycle"] }),
        ).toBeNull();
        expect((await lockTaskStateOwner(tx, owners, s.taskId, "update"))?.cycle).toBe(
          before.cycle + 1,
        );

        await expect(
          tx.transaction(async (savepoint) => {
            childTx = savepoint;
            child = OwnerContext.open(childTx);
            await lockTaskStateOwner(childTx, child, s.taskId, "update");
            await savepoint
              .update(taskStates)
              .set({ cycle: before.cycle + 50 })
              .where(eq(taskStates.taskId, s.taskId));
            child.patch(childTx, "taskState", s.taskId, { cycle: before.cycle + 50 });
            registerOwnerEvent(childTx, eventId, s.taskId, "UserChat");
            await markChannelStatusDirty(childTx, s.taskId);
            expect(hasPrecommitPreparation(childTx, `channel-status:${s.taskId}`)).toBe(true);
            expect(hasPrecommitPreparation(childTx, `owner-settle:${s.taskId}`)).toBe(true);
            throw new Error("roll back the savepoint");
          }),
        ).rejects.toThrow("roll back the savepoint");
        expect(ownerEventType(tx, eventId, s.taskId, ["UserChat"])).toBeNull();
        expect(hasPrecommitPreparation(tx, `channel-status:${s.taskId}`)).toBe(false);
        expect(hasPrecommitPreparation(tx, `owner-settle:${s.taskId}`)).toBe(false);
        expect(
          owners.held(tx, "taskState", s.taskId, { lock: "update", fields: ["cycle"] }),
        ).toBeNull();
        expect((await lockTaskStateOwner(tx, owners, s.taskId, "update"))?.cycle).toBe(
          before.cycle + 1,
        );
        expect(() =>
          child?.held(must(childTx, "savepoint handle"), "taskState", s.taskId, {
            lock: "none",
            fields: ["cycle"],
          }),
        ).toThrow(OwnerContextMisuseError);
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("pending-input-transcript-paths", () => {
  /**
   * The queued row is what the agent eventually reads; the `SystemInput` is the
   * only thing a person reads. A client reconnects with `?after=<last stored id>`,
   * so an event that never reaches the socket is not late — it is gone. These
   * drive the real branches and assert both halves: the row in `events`, and the
   * frame on a live viewer's socket.
   */

  class MockWebSocket {
    readyState = 1;
    sent: string[] = [];
    send(data: string): void {
      this.sent.push(data);
    }
  }

  function asWs(socket: MockWebSocket): WebSocket {
    // eslint-disable-next-line @typescript-eslint/no-restricted-types -- the hub touches only readyState and send
    return socket as unknown as WebSocket;
  }

  interface UiFrame {
    eventType: string;
    payload?: { kind?: string; text?: string };
  }

  function systemInputFrames(socket: MockWebSocket): { kind: string; text: string }[] {
    return socket.sent
      .map((frame) => JSON.parse(frame) as UiFrame)
      .filter((frame) => frame.eventType === "SystemInput")
      .map((frame) => ({
        kind: frame.payload?.kind ?? "",
        text: frame.payload?.text ?? "",
      }));
  }

  beforeEach(() => {
    process.env.VITEST = "true";
    resetUiHubForTests();
    setUiFanoutAdmissionForTests(() => true);
  });

  afterEach(() => {
    setUiFanoutAdmissionForTests(undefined);
    resetUiHubForTests();
  });

  /** A running task with a coordinator whose agent row the test can reshape. */
  async function prepareTask(agentState: "working" | "dreaming" | "unknown") {
    const { db, pglite } = await createTestDatabase();
    const s = await scaffoldTask(db, { withWorker: false, taskStatus: "running" });
    const { runtimeId } = await createTestRuntime(db, {
      accountId: s.accountId,
    });
    await db
      .update(agents)
      .set({ state: agentState, runtimeId, pid: agentState === "unknown" ? null : 1234 })
      .where(eq(agents.id, s.coordinator.id));
    const viewer = new MockWebSocket();
    registerUiTaskSubscriber(s.taskId, asWs(viewer), "verbose", {
      membershipId: "member-1",
      accountId: s.accountId,
      userId: "user-1",
      projectId: s.projectId,
    });
    return { db, pglite, s, viewer };
  }

  async function systemInputRows(
    db: Awaited<ReturnType<typeof prepareTask>>["db"],
    taskId: string,
  ) {
    return db
      .select()
      .from(events)
      .where(and(eq(events.taskId, taskId), eq(events.eventType, "SystemInput")));
  }

  describe("delivery branches that queue without dispatching", () => {
    it("force-queue writes the SystemInput and pushes it to a live viewer", async () => {
      const { db, pglite, s, viewer } = await prepareTask("working");
      try {
        await deliverOrQueueToAgent(db, {
          taskId: s.taskId,
          targetAgentId: s.coordinator.id,
          payload: "forced delivery",
          kind: "review_notice",
          interruptAfterInput: false,
          forceQueue: true,
        });

        const rows = await systemInputRows(db, s.taskId);
        expect(rows).toHaveLength(1);
        expect(rows[0]?.taskId).toBe(s.taskId);
        expect(rows[0]?.agentId).toBe(s.coordinator.id);
        expect(systemInputFrames(viewer)).toEqual([
          { kind: "review_notice", text: "forced delivery" },
        ]);

        const [queued] = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, s.taskId));
        expect(queued?.payload).toBe("forced delivery");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("a dreaming agent's queued input still reaches the transcript", async () => {
      const { db, pglite, s, viewer } = await prepareTask("dreaming");
      try {
        await deliverOrQueueToAgent(db, {
          taskId: s.taskId,
          targetAgentId: s.coordinator.id,
          payload: "wake me after the dream",
          kind: "review_notice",
          interruptAfterInput: false,
        });

        const rows = await systemInputRows(db, s.taskId);
        expect(rows).toHaveLength(1);
        expect(systemInputFrames(viewer)).toEqual([
          { kind: "review_notice", text: "wake me after the dream" },
        ]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("a delivery to a dead execution reaches the transcript before the respawn", async () => {
      const { db, pglite, s, viewer } = await prepareTask("unknown");
      try {
        await deliverOrQueueToAgent(db, {
          taskId: s.taskId,
          targetAgentId: s.coordinator.id,
          payload: "the process is gone",
          kind: "review_notice",
          interruptAfterInput: false,
        });

        const rows = await systemInputRows(db, s.taskId);
        expect(rows).toHaveLength(1);
        expect(systemInputFrames(viewer)).toEqual([
          { kind: "review_notice", text: "the process is gone" },
        ]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("system instruction terminal evidence", () => {
  it.each(["dropped", "ttl", "task_terminal", "deliberate_stop"] as const)(
    "atomically suppresses %s instructions and dedupes replay",
    async (reason) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const seeded = await scaffoldTask(db);
        const inserted = await db.transaction((tx) =>
          insertPendingAgentInput(
            tx,
            {
              kind: "review_notice",
              id: ulid(),
              taskId: seeded.taskId,
              targetAgentId: seeded.coordinator.id,
              payload: "Fix the conflict",
            },
            { emit: { kind: "review_notice" } },
          ),
        );
        if (!inserted.row || !inserted.event) throw new Error("input missing");
        const { terminallyRemovePendingInput, pendingInputTerminalRemovalIdentity } =
          await import("@/server/engine/pending-input-outbox");
        const input = { identity: pendingInputTerminalRemovalIdentity(inserted.row), reason };
        await expect(
          db.transaction(async (tx) => {
            await terminallyRemovePendingInput(tx, input);
            throw new Error("rollback");
          }),
        ).rejects.toThrow("rollback");
        expect(
          await db.select().from(events).where(eq(events.eventType, "SystemInputSuppressed")),
        ).toEqual([]);
        expect(await terminallyRemovePendingInput(db, input)).toMatchObject({ removed: true });
        expect(await terminallyRemovePendingInput(db, input)).toMatchObject({ removed: false });
        const evidence = await db
          .select()
          .from(events)
          .where(eq(events.eventType, "SystemInputSuppressed"));
        expect(evidence).toHaveLength(1);
        expect(evidence[0]?.payload).toMatchObject({
          pendingInputId: inserted.row.id,
          systemInputEventIds: [inserted.event.id],
          status: "not_delivered",
          reason,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("names a covering comment act first and never a covering user chat", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const { terminallyRemovePendingInput, pendingInputTerminalRemovalIdentity } =
        await import("@/server/engine/pending-input-outbox");
      const comments = must(
        await insertTaskEventRow(db, {
          taskId: s.taskId,
          agentId: null,
          eventType: "UserDocumentDiffComments",
          source: "user",
          payload: {
            type: "UserDocumentDiffComments",
            userId: "u",
            commandId: "c",
            requestHash: "h",
            target: {
              kind: "revision_diff",
              documentRef: "unc://p/document/1",
              fromRef: null,
              toRef: "unc://p/document/1-1",
            },
            commentCount: 1,
          },
        }),
        "comment act",
      );
      const chat = must(
        await insertTaskEventRow(db, {
          taskId: s.taskId,
          agentId: null,
          eventType: "UserChat",
          source: "user",
          payload: { type: "UserChat", userId: "u", text: "ship it" },
        }),
        "user chat",
      );
      const queue = (covering: string, payload: string) =>
        db.transaction((tx) =>
          insertPendingAgentInput(
            tx as Tx,
            {
              id: ulid(),
              taskId: s.taskId,
              targetAgentId: s.coordinator.id,
              payload,
              kind: "document_comments",
            },
            { coveredByEventId: covering },
          ),
        );
      const commented = await queue(comments.id, "The user commented on document diff");
      const chatted = await queue(chat.id, "## Follow-up\n\nship it");
      for (const queued of [commented, chatted]) {
        await terminallyRemovePendingInput(db, {
          identity: pendingInputTerminalRemovalIdentity(must(queued.row, "queued row")),
          reason: "dropped",
        });
      }
      const markers = await db
        .select()
        .from(events)
        .where(eq(events.eventType, "SystemInputSuppressed"));
      const idsFor = (pendingInputId: string) => {
        const marker = markers.find(
          (row) =>
            row.payload.type === "SystemInputSuppressed" &&
            row.payload.pendingInputId === pendingInputId,
        );
        if (marker?.payload.type !== "SystemInputSuppressed") throw new Error("missing marker");
        return marker.payload.systemInputEventIds;
      };
      expect(idsFor(must(commented.row, "comment row").id)).toEqual([
        comments.id,
        must(commented.event, "comment wrapper").id,
      ]);
      expect(idsFor(must(chatted.row, "chat row").id)).toEqual([
        must(chatted.event, "chat wrapper").id,
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

it.each([false, true])(
  "distinguishes claimed cancellation from a confirmed runtime drop (%s)",
  async (runtimeCopySettled) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const { recordPendingInputSystemInput } =
        await import("@/server/engine/pending-input-insert");
      const { terminallyRemovePendingInput, pendingInputTerminalRemovalIdentity } =
        await import("@/server/engine/pending-input-outbox");
      const result = await db.transaction(async (tx) => {
        const covering = await recordPendingInputSystemInput(tx, {
          taskId: s.taskId,
          targetAgentId: s.coordinator.id,
          payload: "covered instruction",
          emission: { kind: "review_notice" },
        });
        const inserted = await insertPendingAgentInput(
          tx,
          {
            id: ulid(),
            taskId: s.taskId,
            targetAgentId: s.coordinator.id,
            payload: "covered instruction",
            kind: "review_notice",
          },
          { coveredByEventId: covering.id },
        );
        if (!inserted.row) throw new Error("input missing");
        const coalesced = await recordPendingInputSystemInput(tx, {
          pendingInputId: inserted.row.id,
          taskId: s.taskId,
          targetAgentId: s.coordinator.id,
          payload: "coalesced instruction",
          emission: { kind: "review_notice" },
        });
        const [row] = await tx
          .update(pendingAgentInputs)
          .set({
            dispatchClaimedAt: new Date(),
            deliveryAttemptId: crypto.randomUUID(),
            sentSpawnIncarnationId: crypto.randomUUID(),
          })
          .where(eq(pendingAgentInputs.id, inserted.row.id))
          .returning();
        if (!row) throw new Error("claim missing");
        return { row, covering, coalesced };
      });
      await terminallyRemovePendingInput(db, {
        identity: pendingInputTerminalRemovalIdentity(result.row),
        reason: "dropped",
        runtimeCopySettled,
      });
      const [marker] = await db
        .select()
        .from(events)
        .where(eq(events.eventType, "SystemInputSuppressed"));
      if (marker?.payload.type !== "SystemInputSuppressed") throw new Error("missing suppression");
      expect(marker.payload.status).toBe(
        runtimeCopySettled ? "not_delivered" : "cancellation_unconfirmed",
      );
      expect(marker.payload.systemInputEventIds.sort()).toEqual(
        [result.covering.id, result.coalesced.id].sort(),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);
