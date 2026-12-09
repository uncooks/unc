import { createParticipationPeer, expectTaskParticipation } from "../helpers/task-participation";
import { userNotifications } from "@/server/db/schema";
import { ackTaskNotifications } from "@/server/notifications/notifications";
import { formatUserMentionLink } from "@/lib/custom-link";
import { browserCommandRequestHash } from "@/server/task-state/command-outcome";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  events,
  pendingAgentInputs,
  plans,
  projectSerials,
  taskPlanCycleClaims,
  taskWireframeAttachments,
} from "@/server/db/schema";
import { e2eRouter } from "@/server/trpc/routers/e2e";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { attachedDocumentIds, citableDocument } from "../helpers/document-grant-fixtures";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";
import { mcpSubmitPlan } from "@/server/engine/plan";
import { createWireframe } from "@/server/engine/wireframes";
import { createWireframe as createNeutralElements, wireframeCopy } from "@/lib/wireframe/model";

const previousE2eDb = process.env.E2E_DB;

afterEach(() => {
  if (previousE2eDb === undefined) delete process.env.E2E_DB;
  else process.env.E2E_DB = previousE2eDb;
});

type Db = Awaited<ReturnType<typeof createTestDatabase>>["db"];
type Scaffold = Awaited<ReturnType<typeof scaffoldTask>>;

function ctx(db: Db, scaffold: Scaffold) {
  return {
    db,
    session: {
      session: {
        id: "sess-plan-comments",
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
        email: "test@example.com",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

const COMMENTS = [
  { quote: "Stream rows in batches", body: "Which batch size, and measured against what?" },
  { quote: "", body: "Otherwise this looks right to me." },
];

/** `lastPlanNumber` starts the project's plan numbering past it. */
async function seed(db: Db, lastPlanNumber?: number) {
  process.env.E2E_DB = "pglite";
  const scaffold = await scaffoldTask(db, {
    taskStatus: "planning",
    coordinatorState: "idle",
    withWorker: false,
    requirePlanApproval: true,
  });
  if (lastPlanNumber !== undefined) {
    await db
      .insert(projectSerials)
      .values({ projectId: scaffold.projectId, kind: "plan", value: lastPlanNumber })
      .onConflictDoUpdate({
        target: [projectSerials.projectId, projectSerials.kind],
        set: { value: lastPlanNumber },
      });
  }
  const injected = await e2eRouter.createCaller(ctx(db, scaffold)).injectPendingPlan({
    projectId: scaffold.projectId,
    taskId: scaffold.taskId,
    content: "# Plan\n\nStream rows in batches so exports never buffer fully.",
  });
  return { scaffold, planId: injected.planId };
}

function caller(db: Db, scaffold: Scaffold) {
  return taskOrchestrationRouter.createCaller(ctx(db, scaffold));
}

async function draftWireframe(db: Db, scaffold: Scaffold, title: string) {
  const elements = createNeutralElements();
  const root = elements[0];
  if (!root) throw new Error("wireframe fixture has no root");
  root.name = title;
  return createWireframe({
    db,
    actor: { kind: "human", projectId: scaffold.projectId, userId: scaffold.userId },
    document: wireframeCopy(elements),
    command: { id: ulid(), requestHash: "a".repeat(64) },
    rationale: "Fixture",
    sourceTaskId: scaffold.taskId,
  });
}

/**
 * The comment-only half of the plan footer. Everything here is about what it
 * does NOT do: the rejection path owns the plan row, this one must leave it
 * exactly where the person can still approve it.
 */
describe("task.commentOnPlan", () => {
  it("delivers the comments and leaves the plan pending", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { scaffold, planId } = await seed(db);
      const commandId = ulid();

      await expect(
        caller(db, scaffold).commentOnPlan({
          projectId: scaffold.projectId,
          taskId: scaffold.taskId,
          planId,
          comments: COMMENTS,
          commandId,
        }),
      ).resolves.toMatchObject({ ok: true, replayed: false });

      expect((await db.select().from(plans).where(eq(plans.id, planId)))[0]).toMatchObject({
        approvalStatus: "pending",
        isCurrent: true,
      });

      const acts = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, scaffold.taskId), eq(events.eventType, "UserPlanComments")));
      expect(acts).toHaveLength(1);
      expect(acts[0]?.payload).toMatchObject({
        type: "UserPlanComments",
        userId: scaffold.userId,
        planId,
        commandId,
        commentCount: 2,
        comments: COMMENTS,
      });

      // The act row is the person's turn; the delivered comments message is
      // recorded once beside it, linked to its pending row.
      const recorded = await db
        .select({ payload: events.payload })
        .from(events)
        .where(and(eq(events.taskId, scaffold.taskId), eq(events.eventType, "SystemInput")));
      const queued = await db
        .select({ id: pendingAgentInputs.id, payload: pendingAgentInputs.payload })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, scaffold.taskId));
      expect(recorded).not.toHaveLength(0);
      expect(
        recorded.map(({ payload }) =>
          payload.type === "SystemInput" ? [payload.pendingInputId, payload.text] : null,
        ),
      ).toEqual(queued.map((row) => [row.id, row.payload]));

      const inputs = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, scaffold.taskId));
      expect(inputs).toHaveLength(1);
      const payload = inputs[0]?.payload ?? "";
      expect(payload).toContain("NOT rejected");
      expect(payload).toContain("Which batch size, and measured against what?");
      expect(payload).toContain("Otherwise this looks right to me.");
      expect(payload).toContain(
        "`Stream rows in batches`: Which batch size, and measured against what?",
      );
      expect(inputs[0]).toMatchObject({
        triggeringEventId: acts[0]?.id,
        refId: planId,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("names the exact plan revision the comments are about", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // A plan number distinct from the task number and the cycle, so the
      // assertion below fails if either is printed in its place.
      const { scaffold, planId } = await seed(db, 41);
      const revised = await mcpSubmitPlan(
        db,
        buildMcpSession(scaffold, "coordinator", { requirePlanApproval: true }),
        "# Plan\n\nStream rows in batches of 500.",
        { currentPlanId: planId },
      );
      const [plan] = await db.select().from(plans).where(eq(plans.id, revised.planId));
      expect(plan?.revision).toBe(2);
      const [claim] = await db
        .select({ number: taskPlanCycleClaims.number })
        .from(taskPlanCycleClaims)
        .where(
          and(
            eq(taskPlanCycleClaims.taskId, scaffold.taskId),
            eq(taskPlanCycleClaims.cycle, plan?.cycle ?? -1),
          ),
        );
      expect(claim?.number).toBe(42);
      expect([scaffold.taskNumber, plan?.cycle]).not.toContain(42);

      await expect(
        caller(db, scaffold).commentOnPlan({
          projectId: scaffold.projectId,
          taskId: scaffold.taskId,
          planId: revised.planId,
          comments: COMMENTS,
          commandId: ulid(),
        }),
      ).resolves.toMatchObject({ ok: true });

      const [input] = await db
        .select({ payload: pendingAgentInputs.payload })
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, scaffold.taskId),
            eq(pendingAgentInputs.refId, revised.planId),
          ),
        );
      expect(input?.payload.split("\n")[0]).toBe(
        `The user commented on your plan unc://${scaffold.projectSlug}/plan/42-2. The plan is NOT rejected — it is still the current plan and still pending approval. Comments (line, quote, comment):`,
      );
      expect(input?.payload).toContain("Additional feedback: Otherwise this looks right to me.");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("replays one command id instead of sending twice", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { scaffold, planId } = await seed(db);
      const commandId = ulid();
      const request = {
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        planId,
        comments: COMMENTS,
        commandId,
      };
      const first = await caller(db, scaffold).commentOnPlan(request);
      const second = await caller(db, scaffold).commentOnPlan(request);
      expect(second).toMatchObject({
        ok: true,
        replayed: true,
        eventId: first.eventId,
        commandOutcome: {
          kind: "commentOnPlan",
          settleBy: "event",
          eventId: first.eventId,
          replayed: true,
        },
      });
      expect(first.commandOutcome).toMatchObject({ settleBy: "event", replayed: false });
      expect(
        await caller(db, scaffold).commandOutcomes({
          projectId: scaffold.projectId,
          taskId: scaffold.taskId,
          commands: [
            {
              kind: "commentOnPlan",
              commandId,
              requestHash: browserCommandRequestHash(request),
            },
          ],
        }),
      ).toMatchObject({ outcomes: [{ settleBy: "event", eventId: first.eventId }] });

      expect(
        await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, scaffold.taskId), eq(events.eventType, "UserPlanComments"))),
      ).toHaveLength(1);
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, scaffold.taskId)),
      ).toHaveLength(1);

      // Same id, different comments: a reused command, not a retry.
      await expect(
        caller(db, scaffold).commentOnPlan({
          ...request,
          comments: [{ quote: "", body: "Something else entirely." }],
        }),
      ).rejects.toThrow(/different browser request/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("associates refs from comment bodies and keeps review replay idempotent", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { scaffold, planId } = await seed(db);
      const draft = await draftWireframe(db, scaffold, "Plan comment draft");
      const request = {
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        planId,
        comments: [{ quote: "unc://wrong/wireframe/99", body: `Use ${draft.ref}` }],
        commandId: ulid(),
      };
      const first = await caller(db, scaffold).commentOnPlan(request);
      await expect(caller(db, scaffold).commentOnPlan(request)).resolves.toMatchObject({
        eventId: first.eventId,
        replayed: true,
      });
      expect(
        await db
          .select()
          .from(taskWireframeAttachments)
          .where(eq(taskWireframeAttachments.wireframeId, draft.wireframeId)),
      ).toHaveLength(1);
      expect(
        await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, scaffold.taskId), eq(events.eventType, "UserPlanComments"))),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("grants the documents comment bodies cite and hands them over in the comments input", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { scaffold, planId } = await seed(db);
      const document = await citableDocument(db, scaffold);
      await caller(db, scaffold).commentOnPlan({
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        planId,
        comments: [{ quote: "", body: `Follow ${document.wire}` }],
        commandId: ulid(),
      });
      expect(await attachedDocumentIds(db, scaffold.taskId)).toEqual([document.id]);
      const inputs = await db
        .select({
          kind: pendingAgentInputs.kind,
          targetAgentId: pendingAgentInputs.targetAgentId,
          payload: pendingAgentInputs.payload,
          coveredAttachmentNotices: pendingAgentInputs.coveredAttachmentNotices,
        })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, scaffold.taskId));
      expect(inputs.map((input) => input.kind)).toEqual(["plan_comments"]);
      expect(inputs[0]?.targetAgentId).toBe(scaffold.coordinator.id);
      expect(inputs[0]?.payload).toContain(document.wire);
      expect(inputs[0]?.coveredAttachmentNotices?.map((notice) => notice.revisionId)).toEqual([
        document.revision.id,
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("grants the documents a browser rejection cites", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { scaffold, planId } = await seed(db);
      const document = await citableDocument(db, scaffold);
      await caller(db, scaffold).rejectPlan({
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        feedback: `Rework it against ${document.wire}`,
        action: { kind: "reject_plan", ownerKind: "plan", ownerId: planId },
        commandId: ulid(),
      });
      expect(await attachedDocumentIds(db, scaffold.taskId)).toEqual([document.id]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rolls review persistence and earlier associations back for an invalid ref", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { scaffold, planId } = await seed(db);
      const draft = await draftWireframe(db, scaffold, "Rollback comment draft");
      await expect(
        caller(db, scaffold).commentOnPlan({
          projectId: scaffold.projectId,
          taskId: scaffold.taskId,
          planId,
          comments: [
            {
              quote: "",
              body: `${draft.ref} unc://${scaffold.projectSlug}/wireframe/2147483647`,
            },
          ],
          commandId: ulid(),
        }),
      ).rejects.toThrow(/wireframe is unavailable/);
      expect(
        await db
          .select()
          .from(taskWireframeAttachments)
          .where(eq(taskWireframeAttachments.wireframeId, draft.wireframeId)),
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, scaffold.taskId), eq(events.eventType, "UserPlanComments"))),
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, scaffold.taskId)),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a plan that is no longer pending", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { scaffold, planId } = await seed(db);
      await caller(db, scaffold).rejectPlan({
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        feedback: "Not this one",
        action: { kind: "reject_plan", ownerKind: "plan", ownerId: planId },
        commandId: ulid(),
      });

      await expect(
        caller(db, scaffold).commentOnPlan({
          projectId: scaffold.projectId,
          taskId: scaffold.taskId,
          planId,
          comments: COMMENTS,
          commandId: ulid(),
        }),
      ).rejects.toThrow(/not pending approval/);

      expect(
        await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, scaffold.taskId), eq(events.eventType, "UserPlanComments"))),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a plan that a replacement superseded", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { scaffold, planId } = await seed(db);
      await mcpSubmitPlan(
        db,
        buildMcpSession(scaffold, "coordinator", { requirePlanApproval: true }),
        "# Plan\n\nA second revision.",
        { currentPlanId: planId },
      );

      await expect(
        caller(db, scaffold).commentOnPlan({
          projectId: scaffold.projectId,
          taskId: scaffold.taskId,
          planId,
          comments: COMMENTS,
          commandId: ulid(),
        }),
      ).rejects.toThrow(/no longer the current plan/);

      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, scaffold.taskId)),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a task with no coordinator to send to", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { scaffold, planId } = await seed(db);
      await db
        .update(agents)
        .set({ lastLifecycleEventId: null })
        .where(eq(agents.taskId, scaffold.taskId));
      await db.delete(events).where(eq(events.agentId, scaffold.coordinator.id));
      await db.delete(agents).where(eq(agents.taskId, scaffold.taskId));

      await expect(
        caller(db, scaffold).commentOnPlan({
          projectId: scaffold.projectId,
          taskId: scaffold.taskId,
          planId,
          comments: COMMENTS,
          commandId: ulid(),
        }),
      ).rejects.toThrow(/no coordinator/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

it("enrolls a plan commenter and sends mentions only on first admission, never from quoted text", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const { scaffold, planId } = await seed(db);
    const peerId = await createParticipationPeer(db, scaffold.accountId);
    const quotedId = await createParticipationPeer(db, scaffold.accountId);
    const actor = caller(db, { ...scaffold, userId: peerId });
    const request = {
      projectId: scaffold.projectId,
      taskId: scaffold.taskId,
      planId,
      commandId: ulid(),
      comments: [
        {
          quote: `[Quoted](${formatUserMentionLink(quotedId)})`,
          body: `[Owner](${formatUserMentionLink(scaffold.userId)}) please review.`,
        },
      ],
    };
    await actor.commentOnPlan(request);
    await expectTaskParticipation(db, scaffold.taskId, scaffold.userId, [peerId]);
    const mentions = () =>
      db.select().from(userNotifications).where(eq(userNotifications.category, "mentioned"));
    expect(await mentions()).toEqual([
      expect.objectContaining({ userId: scaffold.userId, severity: "amber", state: "pending" }),
    ]);
    await db.transaction((tx) => ackTaskNotifications(tx, scaffold.userId, scaffold.taskId));
    await expect(actor.commentOnPlan(request)).resolves.toMatchObject({ replayed: true });
    expect(await mentions()).toEqual([
      expect.objectContaining({ userId: scaffold.userId, state: "acked" }),
    ]);
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it("does not enroll or ping humans from an automatically approved agent-authored plan", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const s = await scaffoldTask(db, {
      taskStatus: "planning",
      requirePlanApproval: false,
      withWorker: false,
    });
    const recipient = await createParticipationPeer(db, s.accountId);
    await mcpSubmitPlan(
      db,
      buildMcpSession(s, "coordinator", { requirePlanApproval: false }),
      `# Plan\n\n[Reviewer](${formatUserMentionLink(recipient)}) is quoted by the agent.`,
    );
    await expectTaskParticipation(db, s.taskId, s.userId);
    expect(
      await db.select().from(userNotifications).where(eq(userNotifications.category, "mentioned")),
    ).toEqual([]);
    expect(
      (await db.select().from(plans).where(eq(plans.taskId, s.taskId)))[0]?.approvalStatus,
    ).toBe("approved");
  } finally {
    await destroyTestDatabase(pglite);
  }
});
