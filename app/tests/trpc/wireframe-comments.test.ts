import { updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { wireframeDocumentSchema } from "@/lib/wireframe/document-schema";
import {
  agents,
  events,
  pendingAgentInputs,
  taskStates,
  taskWireframeAttachments,
} from "@/server/db/schema";
import { associateWireframeWithTask, createWireframe } from "@/server/engine/wireframes";
import { getWireframeCommentEligibility } from "@/server/engine/wireframe-comment-eligibility";
import { wireframeRouter } from "@/server/trpc/routers/wireframe";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { attachedDocumentIds, citableDocument } from "../helpers/document-grant-fixtures";

type TestDatabase = Awaited<ReturnType<typeof createTestDatabase>>;
type Scaffold = Awaited<ReturnType<typeof scaffoldTask>>;
const databases: TestDatabase[] = [];

afterEach(async () => {
  while (databases.length > 0) {
    const database = databases.pop();
    if (database) await destroyTestDatabase(database.pglite);
  }
});

function ctx(db: TestDatabase["db"], scaffold: Scaffold) {
  return {
    db,
    session: {
      session: {
        id: "sess-wireframe-comments",
        userId: scaffold.userId,
        expiresAt: new Date(Date.now() + 86_400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: scaffold.accountId,
      },
      user: {
        id: scaffold.userId,
        name: "test",
        email: "wireframe-comments@example.com",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

async function setup() {
  const database = await createTestDatabase();
  databases.push(database);
  const scaffold = await scaffoldTask(database.db, {
    coordinatorState: "working",
    withWorker: true,
  });
  return {
    ...database,
    scaffold,
    caller: wireframeRouter.createCaller(ctx(database.db, scaffold)),
  };
}

function document(title: string) {
  return wireframeDocumentSchema.parse({
    version: 1,
    title,
    rootId: "form",
    elements: [
      { id: "form", type: "container", parent: null, name: title, x: 0, y: 0, w: 800, h: 600 },
      {
        id: "panel",
        type: "container",
        parent: "form",
        name: "Actions",
        x: 500,
        y: 40,
        w: 240,
        h: 160,
        pin: "right",
        right: 60,
      },
      {
        id: "save",
        type: "button",
        parent: "panel",
        x: 100,
        y: 90,
        w: 120,
        h: 36,
        pin: "right",
        right: 20,
        text: "Save changes",
      },
    ],
  });
}

async function draft(db: TestDatabase["db"], scaffold: Scaffold, title: string, attached = true) {
  const created = await createWireframe({
    db,
    actor: { kind: "human", projectId: scaffold.projectId, userId: scaffold.userId },
    document: document(title),
    command: { id: ulid(), requestHash: "a".repeat(64) },
    rationale: "Fixture",
  });
  if (attached) {
    await db.transaction((tx) =>
      associateWireframeWithTask(tx, {
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        ref: created.ref,
      }),
    );
  }
  return created;
}

function commentEligibility(
  db: TestDatabase["db"],
  scaffold: Scaffold,
  input: { projectId: string; taskId: string; ref: string },
) {
  return getWireframeCommentEligibility(db, { ...input, projectSlug: scaffold.projectSlug });
}

describe("wireframe.submitComments", () => {
  it("derives note recipient state from the task", async () => {
    const { db, scaffold } = await setup();
    const attached = await draft(db, scaffold, "Attached");
    const unattached = await draft(db, scaffold, "Unattached", false);

    await expect(
      commentEligibility(db, scaffold, {
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        ref: attached.ref,
      }),
    ).resolves.toMatchObject({ state: "eligible_live" });

    await updateTaskPolicy(db, scaffold.taskId, { kind: "goal" });
    await expect(
      commentEligibility(db, scaffold, {
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        ref: attached.ref,
      }),
    ).resolves.toMatchObject({ state: "eligible_live" });
    await expect(
      commentEligibility(db, scaffold, {
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        ref: unattached.ref,
      }),
    ).resolves.toBeNull();
    await expect(
      commentEligibility(db, scaffold, {
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        ref: attached.ref.replace(`unc://${scaffold.projectSlug}/`, "unc://wrong-project/"),
      }),
    ).resolves.toBeNull();

    await updateTaskPolicy(db, scaffold.taskId, { kind: "manager" });

    await expect(
      commentEligibility(db, scaffold, {
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        ref: attached.ref,
      }),
    ).resolves.toMatchObject({ state: "eligible_live" });

    await db
      .update(taskStates)
      .set({
        phase: "closed",
        outcome: "abandoned",
        closureCause: "user",
        finishedAt: new Date(),
      })
      .where(eq(taskStates.taskId, scaffold.taskId));
    await expect(
      commentEligibility(db, scaffold, {
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        ref: attached.ref,
      }),
    ).resolves.toMatchObject({ state: "terminal_refusal" });
  });

  it("validates element-local geometry, routes to the coordinator, and replays once", async () => {
    const { db, scaffold, caller } = await setup();
    const target = await draft(db, scaffold, "Pinned controls");
    const commandId = crypto.randomUUID();
    const request = {
      projectId: scaffold.projectId,
      taskId: scaffold.taskId,
      ref: target.ref,
      commandId,
      comments: [{ elementId: "save", offsetX: 119, offsetY: 35, body: "Move this up." }],
    };
    const first = await caller.submitComments(request);
    await expect(caller.submitComments(request)).resolves.toEqual({ ...first, replayed: true });

    const [input] = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.taskId, scaffold.taskId));
    expect(input).toMatchObject({ targetAgentId: scaffold.coordinator.id, refId: target.id });
    expect(input?.payload).toContain(
      "Save changes [save] at (119, 35) px within the element: Move this up.",
    );
    const [event] = await db
      .select()
      .from(events)
      .where(
        and(eq(events.taskId, scaffold.taskId), eq(events.eventType, "UserWireframeComments")),
      );
    expect(event?.payload).toMatchObject({
      type: "UserWireframeComments",
      wireframeRef: target.ref,
      commentCount: 1,
      requestHash: hashTaskStatePayload({
        projectId: request.projectId,
        taskId: request.taskId,
        ref: request.ref,
        comments: request.comments,
      }),
      // The transcript's copy: the delivery row is deleted once consumed.
      comments: [{ elementId: "save", elementName: "Save changes", body: "Move this up." }],
    });
  });

  it("delivers general feedback with or without anchored notes and binds retries to it", async () => {
    const { db, scaffold, caller } = await setup();
    const target = await draft(db, scaffold, "Target");
    const cited = await citableDocument(db, scaffold);
    const base = {
      projectId: scaffold.projectId,
      taskId: scaffold.taskId,
      ref: target.ref,
      commandId: crypto.randomUUID(),
      comments: [],
      feedback: `Follow ${cited.wire}.`,
    };
    const first = await caller.submitComments(base);
    await expect(
      caller.submitComments({ ...base, feedback: `  ${base.feedback}  ` }),
    ).resolves.toEqual({
      ...first,
      replayed: true,
    });
    await expect(
      caller.submitComments({ ...base, feedback: "Different feedback." }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(await attachedDocumentIds(db, scaffold.taskId)).toEqual([cited.id]);
    const combined = await caller.submitComments({
      ...base,
      commandId: crypto.randomUUID(),
      comments: [{ elementId: "save", offsetX: 2, offsetY: 3, body: "Move this." }],
    });
    const [noteEvent] = await db.select().from(events).where(eq(events.id, first.eventId));
    expect(noteEvent?.payload).toMatchObject({
      type: "UserWireframeComments",
      wireframeRef: target.ref,
      commentCount: 0,
      feedback: base.feedback,
      comments: [],
    });
    const [combinedEvent] = await db.select().from(events).where(eq(events.id, combined.eventId));
    expect(combinedEvent?.payload).toMatchObject({
      type: "UserWireframeComments",
      wireframeRef: target.ref,
      commentCount: 1,
      feedback: base.feedback,
      comments: [{ elementId: "save", elementName: "Save changes", body: "Move this." }],
    });
    const inputs = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.taskId, scaffold.taskId));
    const messageBlock = `Additional feedback:\n\n${base.feedback}`;
    expect(inputs.filter((input) => input.payload.includes(messageBlock))).toHaveLength(2);
    expect(
      inputs.some(
        (input) => input.payload.includes("Move this.") && input.payload.includes(messageBlock),
      ),
    ).toBe(true);
  });

  it("counts general feedback toward the batch and UTF-8 byte limits", async () => {
    const { db, scaffold, caller } = await setup();
    const target = await draft(db, scaffold, "Target");
    const base = {
      projectId: scaffold.projectId,
      taskId: scaffold.taskId,
      ref: target.ref,
      comments: [],
    };
    const submit = (input: Partial<Parameters<typeof caller.submitComments>[0]>) =>
      caller.submitComments({ ...base, ...input, commandId: crypto.randomUUID() });
    await expect(submit({})).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(submit({ feedback: "   " })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(submit({ feedback: "😀".repeat(1025) })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    const note = { elementId: "save", offsetX: 0, offsetY: 0, body: "Align." };
    await expect(
      submit({ comments: Array.from({ length: 32 }, () => note), feedback: "Overall." }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(
      await db.select().from(events).where(eq(events.eventType, "UserWireframeComments")),
    ).toHaveLength(0);
    await expect(
      submit({ comments: Array.from({ length: 31 }, () => note), feedback: "😀".repeat(1024) }),
    ).resolves.toMatchObject({ ok: true });
  });

  it("rolls back invalid geometry, byte overflow, and note-body ref association", async () => {
    const { db, scaffold, caller } = await setup();
    const target = await draft(db, scaffold, "Target");
    const cited = await draft(db, scaffold, "Cited draft", false);
    const submit = (body: string, offsetX: number) =>
      caller.submitComments({
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        ref: target.ref,
        commandId: crypto.randomUUID(),
        comments: [{ elementId: "save", offsetX, offsetY: 0, body }],
      });

    await expect(submit(cited.ref, 120)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(submit("😀".repeat(1025), 0)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(
      await db
        .select()
        .from(taskWireframeAttachments)
        .where(eq(taskWireframeAttachments.wireframeId, cited.wireframeId)),
    ).toHaveLength(0);
    expect(
      await db.select().from(events).where(eq(events.eventType, "UserWireframeComments")),
    ).toHaveLength(0);
    expect(await db.select().from(pendingAgentInputs)).toHaveLength(0);
  });

  it("associates refs found in note bodies in the event transaction", async () => {
    const { db, scaffold, caller } = await setup();
    const target = await draft(db, scaffold, "Target");
    const cited = await draft(db, scaffold, "Cited draft", false);
    await caller.submitComments({
      projectId: scaffold.projectId,
      taskId: scaffold.taskId,
      ref: target.ref,
      commandId: crypto.randomUUID(),
      comments: [{ elementId: "save", offsetX: 2, offsetY: 3, body: `Match ${cited.ref}.` }],
    });
    expect(
      await db
        .select()
        .from(taskWireframeAttachments)
        .where(
          and(
            eq(taskWireframeAttachments.taskId, scaffold.taskId),
            eq(taskWireframeAttachments.wireframeId, cited.wireframeId),
          ),
        ),
    ).toHaveLength(1);
  });

  it("grants the documents note bodies cite", async () => {
    const { db, scaffold, caller } = await setup();
    const target = await draft(db, scaffold, "Target");
    const cited = await citableDocument(db, scaffold);
    await caller.submitComments({
      projectId: scaffold.projectId,
      taskId: scaffold.taskId,
      ref: target.ref,
      commandId: crypto.randomUUID(),
      comments: [{ elementId: "save", offsetX: 2, offsetY: 3, body: `Follow ${cited.wire}.` }],
    });
    expect(await attachedDocumentIds(db, scaffold.taskId)).toEqual([cited.id]);
  });

  it("keeps routing task-local when two tasks share one wireframe", async () => {
    const { db, scaffold, caller } = await setup();
    const target = await draft(db, scaffold, "Shared target");
    const secondTaskId = ulid();
    await createTaskWithLifecycle(db, {
      task: withTaskExecutionPolicy({
        id: secondTaskId,
        projectId: scaffold.projectId,
        number: scaffold.taskNumber + 1,
        workflowId: scaffold.workflowId,
        slug: "second-wireframe-task",
        title: "Second wireframe task",
        content: "Review the shared wireframe",
        deliveryCode: "required",
        resultRequirement: "required",
        requirePlanApproval: false,
        createdBy: scaffold.userId,
      }),
      commandId: `test:wireframe-comments:${secondTaskId}`,
      ingress: "browser",
      receipt: { scope: "project", scopeId: scaffold.projectId },
    });
    const [secondAgent] = await db
      .insert(agents)
      .values({
        taskId: secondTaskId,
        roleId: scaffold.coordinatorRoleId,
        state: "working",
        agentConfig: { type: "claude", model: "opus" },
        worktreePath: "/second",
        branchName: "second",
        wireName: "coordinator",
      })
      .returning({ id: agents.id });
    if (!secondAgent) throw new Error("second coordinator fixture missing");
    await db.transaction((tx) =>
      associateWireframeWithTask(tx, {
        projectId: scaffold.projectId,
        taskId: secondTaskId,
        ref: target.ref,
      }),
    );

    await caller.submitComments({
      projectId: scaffold.projectId,
      taskId: secondTaskId,
      ref: target.ref,
      commandId: crypto.randomUUID(),
      comments: [{ elementId: "save", offsetX: 4, offsetY: 5, body: "Second task only." }],
    });
    expect(
      await db
        .select({
          taskId: pendingAgentInputs.taskId,
          targetAgentId: pendingAgentInputs.targetAgentId,
        })
        .from(pendingAgentInputs),
    ).toEqual([{ taskId: secondTaskId, targetAgentId: secondAgent.id }]);
  });

  it("routes a workflow-backed manager to its primary agent", async () => {
    const { db, scaffold, caller } = await setup();
    const target = await draft(db, scaffold, "Manager target");
    await updateTaskPolicy(db, scaffold.taskId, { kind: "manager" });

    const request = {
      projectId: scaffold.projectId,
      taskId: scaffold.taskId,
      ref: target.ref,
      commandId: crypto.randomUUID(),
      comments: [{ elementId: "save", offsetX: 1, offsetY: 1, body: "Manager note" }],
    };
    await expect(
      commentEligibility(db, scaffold, {
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        ref: target.ref,
      }),
    ).resolves.toMatchObject({ state: "eligible_live" });
    await expect(
      commentEligibility(db, scaffold, {
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        ref: target.ref,
      }),
    ).resolves.toMatchObject({ state: "eligible_live" });
    await caller.submitComments({ ...request, commandId: crypto.randomUUID() });
    expect(
      await db
        .select({ targetAgentId: pendingAgentInputs.targetAgentId })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, scaffold.taskId)),
    ).toEqual([{ targetAgentId: scaffold.coordinator.id }]);
  });

  it("accepts a recoverable stopped coordinator and rejects a retired one", async () => {
    const { db, scaffold, caller } = await setup();
    const target = await draft(db, scaffold, "Stopped target");
    await db
      .update(agents)
      .set({ state: "unknown", pid: null, intentionalStopAt: null, stopReason: null })
      .where(eq(agents.id, scaffold.coordinator.id));
    const base = {
      projectId: scaffold.projectId,
      taskId: scaffold.taskId,
      ref: target.ref,
      comments: [{ elementId: "save", offsetX: 1, offsetY: 1, body: "Restart for this." }],
    };
    await expect(
      commentEligibility(db, scaffold, {
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        ref: target.ref,
      }),
    ).resolves.toMatchObject({ state: "eligible_will_recover" });
    await expect(
      caller.submitComments({ ...base, commandId: crypto.randomUUID() }),
    ).resolves.toMatchObject({ ok: true });

    await db
      .update(agents)
      .set({ state: "unknown", intentionalStopAt: new Date(), stopReason: "retired" })
      .where(eq(agents.id, scaffold.coordinator.id));
    await expect(
      commentEligibility(db, scaffold, {
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        ref: target.ref,
      }),
    ).resolves.toMatchObject({ state: "terminal_refusal" });
    await expect(
      caller.submitComments({ ...base, commandId: crypto.randomUUID() }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("reports that a dormant task will wake", async () => {
    const { db, scaffold } = await setup();
    const target = await draft(db, scaffold, "Dormant target");
    await db
      .update(taskStates)
      .set({ phase: "assess", assessMode: "dormant" })
      .where(eq(taskStates.taskId, scaffold.taskId));
    await db
      .update(agents)
      .set({
        state: "unknown",
        pid: null,
        intentionalStopAt: new Date(),
        stopReason: "dormancy_park",
      })
      .where(eq(agents.id, scaffold.coordinator.id));

    await expect(
      commentEligibility(db, scaffold, {
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        ref: target.ref,
      }),
    ).resolves.toMatchObject({ state: "eligible_will_wake" });
  });
});
