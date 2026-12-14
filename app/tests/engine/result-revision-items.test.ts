import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, describe, expect, it } from "vitest";
import {
  documentProposals,
  resultAttempts,
  resultItems,
  taskDocumentAttachments,
} from "@/server/db/schema";
import {
  createDocumentAsHuman,
  mcpUpdateDocument,
  saveDocumentAsHuman,
} from "@/server/engine/documents";
import { collectResultItems } from "@/server/engine/results/items";
import { loadTaskResultViews } from "@/server/engine/results/task-view";
import type { ResultPolicy } from "@/server/engine/results/types";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { buildMcpSession } from "../helpers/fixtures";
import { seedAcceptedResult } from "../helpers/result-fixtures";
import {
  insertRevisionResultItem,
  revisionResultFixture,
  submitRevisionResult,
} from "../helpers/revision-result-fixtures";

const policy: ResultPolicy = {
  requirement: "required",
  deliveryCode: "not_required",
  primaryKind: "itemless",
  autonomous: false,
  conversation: false,
  goalParent: false,
  validationRequired: false,
  validationDispatchable: false,
};
type Fixture = Awaited<ReturnType<typeof revisionResultFixture>>;
function collect(db: TestDb, f: Fixture, ref = f.current.resultRef) {
  return collectResultItems(db, {
    projectId: f.task.projectId,
    taskId: f.task.taskId,
    attemptId: ulid(),
    policy,
    include: [ref],
    exclude: [],
    previousAttempt: null,
    repository: null,
    expectedCycle: 1,
  });
}
async function acceptedRevision(db: TestDb, f: Fixture, revisionId: string) {
  const accepted = await seedAcceptedResult(db, f.task.taskId, "Accepted revision", {
    acceptingReview: false,
  });
  await insertRevisionResultItem(db, {
    projectId: f.task.projectId,
    attemptId: accepted.attemptId,
    documentId: f.first.id,
    revisionId,
  });
  return accepted;
}

describe("Result revision item bases", () => {
  let cleanup: (() => Promise<void>) | undefined;
  afterEach(async () => cleanup?.());
  async function setup() {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    return { db, f: await revisionResultFixture(db) };
  }

  it("freezes the first consumed revision after advances and preserves it on command replay", async () => {
    const { db, f } = await setup();
    const prior = await acceptedRevision(db, f, f.first.revision.id);
    const submitted = await submitRevisionResult(db, f);
    const [item] = await db
      .select()
      .from(resultItems)
      .where(eq(resultItems.attemptId, submitted.attemptId));
    expect(item).toMatchObject({
      documentRevisionId: f.current.revision.id,
      baseDocumentRevisionId: f.first.revision.id,
    });
    await db
      .update(resultItems)
      .set({ documentRevisionId: f.second.revision.id })
      .where(eq(resultItems.attemptId, prior.attemptId));
    const replay = await submitRevisionResult(db, f);
    expect(replay.attemptId).toBe(submitted.attemptId);
    expect(
      await db.select().from(resultItems).where(eq(resultItems.attemptId, submitted.attemptId)),
    ).toEqual([item]);
    const view = await loadTaskResultViews(db, f.task.taskId);
    expect(view.currentResult?.attempts.at(-1)?.items[0]?.baseDocumentRevisionRef).toBe(
      f.first.resultRef,
    );
  });

  it("uses first consumption rather than the latest consumed revision without an accepted Result", async () => {
    const { db, f } = await setup();
    expect((await collect(db, f))[0]).toMatchObject({
      documentRevisionId: f.current.revision.id,
      baseDocumentRevisionId: f.first.revision.id,
    });
  });

  it("chooses the newest accepted Result containing this document and skips newer unrelated Results", async () => {
    const { db, f } = await setup();
    await acceptedRevision(db, f, f.first.revision.id);
    await acceptedRevision(db, f, f.second.revision.id);
    await seedAcceptedResult(db, f.task.taskId, "Unrelated accepted result", {
      acceptingReview: false,
    });
    expect((await collect(db, f))[0]?.baseDocumentRevisionId).toBe(f.second.revision.id);
  });

  it("requires the accepted Result's current attempt to be accepted", async () => {
    const { db, f } = await setup();
    const accepted = await acceptedRevision(db, f, f.second.revision.id);
    await db
      .update(resultAttempts)
      .set({ state: "changes_requested" })
      .where(eq(resultAttempts.id, accepted.attemptId));
    expect((await collect(db, f))[0]?.baseDocumentRevisionId).toBe(f.first.revision.id);
  });

  it("uses an applied proposal's committed revision as the accepted base", async () => {
    const { db, f } = await setup();
    const accepted = await seedAcceptedResult(db, f.task.taskId, "Accepted proposal", {
      acceptingReview: false,
    });
    const proposalId = ulid();
    await db.insert(documentProposals).values({
      id: proposalId,
      accountId: f.task.accountId,
      documentProjectId: f.task.projectId,
      documentId: f.first.id,
      number: 1,
      taskProjectId: f.task.projectId,
      taskId: f.task.taskId,
      taskCycle: 1,
      baseRevisionId: f.first.revision.id,
      rootProposalId: proposalId,
      title: f.second.title,
      kind: "general",
      canonicalMarkdown: f.second.body,
      contentHash: f.second.revision.contentHash,
      rationale: "Accepted proposal evidence",
      createdByAgentId: f.task.coordinator.id,
      createdByAgentWireName: "coordinator",
      state: "applied",
      appliedRevisionId: f.second.revision.id,
      decidedAt: new Date(),
      decidedByUserId: f.task.userId,
    });
    await db.insert(resultItems).values({
      id: ulid(),
      projectId: f.task.projectId,
      attemptId: accepted.attemptId,
      position: 0,
      registeredType: "document_proposal",
      role: "primary",
      title: f.second.title,
      documentId: f.first.id,
      documentProposalId: proposalId,
      displayMetadata: {},
    });
    expect((await collect(db, f))[0]?.baseDocumentRevisionId).toBe(f.second.revision.id);
  });

  it("uses empty as the base of a task-created document with no prior accepted output", async () => {
    const { db, f } = await setup();
    const own = await createDocumentAsHuman(db, f.actor, {
      placement: "task",
      taskId: f.task.taskId,
      title: "Task output",
      kind: "general",
      body: "New output",
      rationale: "Task created output",
    });
    expect((await collect(db, f, own.resultRef))[0]?.baseDocumentRevisionId).toBeNull();
  });

  it("uses prior accepted output before the empty base of a task-created document", async () => {
    const { db, f } = await setup();
    const own = await createDocumentAsHuman(db, f.actor, {
      placement: "task",
      taskId: f.task.taskId,
      title: "Task output",
      kind: "general",
      body: "Accepted output",
      rationale: "Create task-owned output.",
    });
    const accepted = await seedAcceptedResult(db, f.task.taskId, "Accepted task output", {
      acceptingReview: false,
    });
    await insertRevisionResultItem(db, {
      projectId: f.task.projectId,
      attemptId: accepted.attemptId,
      documentId: own.id,
      revisionId: own.revision.id,
    });
    expect((await collect(db, f, own.resultRef))[0]?.baseDocumentRevisionId).toBe(own.revision.id);
  });

  it("rejects stale and revoked evidence without persisting an attempt", async () => {
    const { db, f } = await setup();
    await expect(collect(db, f, f.second.resultRef)).rejects.toThrow(/current|stale/i);
    await db
      .update(taskDocumentAttachments)
      .set({ revokedAt: new Date(), revokedByUserId: f.task.userId })
      .where(eq(taskDocumentAttachments.id, f.grant.attachment.id));
    await expect(submitRevisionResult(db, f)).rejects.toThrow(/related/i);
    expect(await db.select().from(resultAttempts)).toEqual([]);
    expect(await db.select().from(resultItems)).toEqual([]);
  });

  describe("direct writes by the attached task", () => {
    async function attachment(db: TestDb, f: Fixture) {
      const [row] = await db
        .select()
        .from(taskDocumentAttachments)
        .where(eq(taskDocumentAttachments.id, f.grant.attachment.id));
      return row;
    }
    function directUpdate(db: TestDb, f: Fixture, version: number, body: string) {
      return mcpUpdateDocument(db, buildMcpSession(f.task, "coordinator"), {
        document_id: f.first.wire,
        version,
        body,
        rationale: "The attached task edits the document.",
      });
    }

    it("advances consumption to the written revision, so the task submits it on the first consumed base", async () => {
      const { db, f } = await setup();
      const written = await directUpdate(db, f, f.current.version, "Final\nKeep\nAdded\nWritten");
      expect(await attachment(db, f)).toMatchObject({
        consumedRevisionId: written.revision.id,
        firstConsumedRevisionId: f.first.revision.id,
      });
      const again = await directUpdate(db, f, written.version, "Final\nKeep\nAdded\nWritten twice");
      expect((await attachment(db, f))?.consumedRevisionId).toBe(again.revision.id);

      const submitted = await submitRevisionResult(db, f, "direct-write-submit", [again.resultRef]);
      const [item] = await db
        .select()
        .from(resultItems)
        .where(eq(resultItems.attemptId, submitted.attemptId));
      expect(item).toMatchObject({
        documentRevisionId: again.revision.id,
        baseDocumentRevisionId: f.first.revision.id,
      });
    });

    it("leaves consumption alone when another revision landed after the task's last read", async () => {
      const { db, f } = await setup();
      const foreign = await saveDocumentAsHuman(db, f.actor, {
        documentId: f.first.id,
        version: f.current.version,
        title: f.first.title,
        kind: f.first.kind,
        body: "Final\nKeep\nAdded\nForeign",
        rationale: "A human edits the document outside the task.",
      });
      const written = await directUpdate(db, f, foreign.version, "Final\nKeep\nAdded\nWritten");
      expect(await attachment(db, f)).toMatchObject({
        consumedRevisionId: f.current.revision.id,
        firstConsumedRevisionId: f.first.revision.id,
      });
      await expect(
        submitRevisionResult(db, f, "direct-write-unread", [written.resultRef]),
      ).rejects.toThrow(
        `document revision ${written.resultRef} is newer than your last read (${f.current.resultRef}); read the document again, then submit the revision you read`,
      );
      expect(await db.select().from(resultAttempts)).toEqual([]);
    });
  });
});
