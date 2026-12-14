import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import { archiveFailedTaskClosure } from "@/server/engine/archive-failure";
import { runGuardedReopenCommand } from "@/server/task-state/terminal-writers";
import { taskEffects, taskResults, resultAttempts } from "@/server/db/schema";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { resolveEffectiveDocumentAttachment } from "@/server/engine/document-effective-attachments";
import {
  resolveDocumentGoalContext,
  stageProposalsAtGoalInTransaction,
  discardGoalDocumentHeads,
  settleGoalDocumentHeadsPublished,
} from "@/server/engine/goal-document-staging";
import { resolveMcpDocumentRead } from "@/server/engine/documents";
import { resolveAuthorizedExactDocumentSnapshot } from "@/server/engine/document-snapshots";
import { freezeDocumentManifestForAgent } from "@/server/engine/document-manifest";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { buildMcpSession } from "../helpers/fixtures";
import { formatDocumentRef, parseDocumentTaskRefSource } from "@/lib/unc-ref";
import { documentProposals, goalDocumentHeads } from "@/server/db/schema";
import {
  insertDocumentFixtures,
  insertTaskDocumentAttachmentFixture,
} from "../helpers/document-fixtures";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { describeDbError } from "@/server/db/error";
import {
  documentKinds,
  documents,
  tasks,
  documentRevisions,
  taskDocumentAttachments,
  documentChangelog,
} from "@/server/db/schema";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import { ulid } from "ulid";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTwoFilesPatch } from "diff";

describe("documents-schema", () => {
  /**
   * DB-level invariants of `documents` — the ones the engine assumes and never
   * re-checks. Deletion behaviour through the real project/account routers lives
   * in `tests/trpc/integration-delete-regressions.test.ts`.
   */
  describe("documents schema constraints", () => {
    let db: TestDb;
    let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
    let s: ScaffoldResult;

    beforeAll(async () => {
      ({ db, pglite } = await createTestDatabase());
      s = await scaffoldTask(db, { taskNumber: 801, taskSlug: "documents-schema" });
    });

    afterAll(async () => {
      await destroyTestDatabase(pglite);
    });

    const insertDocument = (id: string, seq: number, taskId: string = s.taskId) =>
      insertDocumentFixtures(db, {
        id,
        projectId: s.projectId,
        taskId,
        sourceTaskId: taskId,
        sourceTaskNumber: s.taskNumber,
        sourceTaskTitle: "Documents schema source",
        seq,
        kind: GENERAL_DOCUMENT_KIND_NAME,
        title: `doc ${String(seq)}`,
        body: "## Goals\n\nShip it.",
      });

    it("keeps `seq` unique per project", async () => {
      await insertDocument("doc-a", 1);
      try {
        await insertDocument("doc-a-dup", 1);
        throw new Error("expected documents_project_seq_uidx");
      } catch (error) {
        const cause = describeDbError(error);
        expect(cause?.constraint).toBe("documents_project_seq_uidx");
        expect(cause?.code).toBe("23505");
      }
      // A different project may reuse the same seq — the id is `doc_<seq>` per
      // project, exactly like `task_<number>`.
      const other = await scaffoldTask(db, {
        accountId: s.accountId,
        userId: s.userId,
        taskNumber: 802,
        taskSlug: "documents-schema-other",
      });
      await insertDocumentFixtures(db, {
        id: "doc-other",
        projectId: other.projectId,
        taskId: other.taskId,
        sourceTaskId: other.taskId,
        sourceTaskNumber: other.taskNumber,
        sourceTaskTitle: "Other documents source",
        seq: 1,
        kind: GENERAL_DOCUMENT_KIND_NAME,
        title: "theirs",
        body: "",
      });
      await db.delete(documents).where(eq(documents.id, "doc-a"));
    });

    it("fences `kind` to a kind defined in the SAME project", async () => {
      const other = await scaffoldTask(db, {
        accountId: s.accountId,
        userId: s.userId,
        taskNumber: 804,
        taskSlug: "documents-schema-kind-fence",
      });
      await db.insert(documentKinds).values({
        id: ulid(),
        projectId: other.projectId,
        name: "runbook",
        description: "Operational runbooks.",
      });
      try {
        // `runbook` exists — in `other.projectId`. The key is composite, so it
        // does not reach across projects.
        await insertDocumentFixtures(db, {
          id: "doc-foreign-kind",
          projectId: s.projectId,
          taskId: s.taskId,
          sourceTaskId: s.taskId,
          sourceTaskNumber: s.taskNumber,
          sourceTaskTitle: "Documents schema source",
          seq: 90,
          kind: "runbook",
          title: "Borrowed vocabulary",
          body: "",
        });
        throw new Error("expected documents_project_kind_fkey");
      } catch (error) {
        const cause = describeDbError(error);
        expect(cause?.constraint).toBe("documents_project_kind_fkey");
        expect(cause?.code).toBe("23503");
      }
    });

    it("refuses to delete a kind a document is filed under", async () => {
      await db.insert(documentKinds).values({
        id: ulid(),
        projectId: s.projectId,
        name: "runbook",
        description: "Operational runbooks.",
      });
      await insertDocumentFixtures(db, {
        id: "doc-kind-guard",
        projectId: s.projectId,
        taskId: s.taskId,
        sourceTaskId: s.taskId,
        sourceTaskNumber: s.taskNumber,
        sourceTaskTitle: "Documents schema source",
        seq: 91,
        kind: "runbook",
        title: "Restart the world",
        body: "",
      });
      try {
        await db
          .delete(documentKinds)
          .where(and(eq(documentKinds.projectId, s.projectId), eq(documentKinds.name, "runbook")));
        throw new Error("expected documents_project_kind_fkey");
      } catch (error) {
        const cause = describeDbError(error);
        expect(cause?.constraint).toBe("documents_project_kind_fkey");
        // ON DELETE RESTRICT reports restrict_violation (23001) since PostgreSQL 18.
        expect(cause?.code).toBe("23001");
      }
      await db.delete(documents).where(eq(documents.id, "doc-kind-guard"));
    });

    it("requires a complete live projection and indexes title and body for search", async () => {
      try {
        await insertDocumentFixtures(db, {
          id: "doc-no-body",
          projectId: s.projectId,
          taskId: s.taskId,
          sourceTaskId: s.taskId,
          sourceTaskNumber: s.taskNumber,
          sourceTaskTitle: "Documents schema source",
          seq: 9,
          kind: GENERAL_DOCUMENT_KIND_NAME,
          title: "no body",
          body: sql`NULL`,
        });
        throw new Error("expected a live projection violation on documents.body");
      } catch (error) {
        const cause = describeDbError(error);
        expect(cause?.code).toBe("23514");
        expect(cause?.constraint).toBe("documents_projection_state_check");
      }

      await insertDocument("doc-searchable", 3);
      const [byBody] = await db
        .select({ id: documents.id })
        .from(documents)
        .where(
          eq(
            documents.id,
            db.select({ id: documents.id }).from(documents).where(
              // The search vector is generated from title (A) and body (B).
              // "ship" appears only in the body.
              eq(documents.id, "doc-searchable"),
            ),
          ),
        );
      expect(byBody?.id).toBe("doc-searchable");
      const hits = await pglite.query<{ id: string }>(
        `SELECT id FROM documents WHERE search_vec @@ plainto_tsquery('english', 'ship') AND id = 'doc-searchable'`,
      );
      expect(hits.rows.map((row) => row.id)).toEqual(["doc-searchable"]);
      const misses = await pglite.query<{ id: string }>(
        `SELECT id FROM documents WHERE search_vec @@ plainto_tsquery('english', 'kayak') AND id = 'doc-searchable'`,
      );
      expect(misses.rows).toEqual([]);
    });

    it("preserves a document and its body after source task deletion", async () => {
      const ownerTask = await scaffoldTask(db, {
        accountId: s.accountId,
        userId: s.userId,
        taskNumber: 803,
        taskSlug: "documents-schema-orphan",
      });
      await insertDocumentFixtures(db, {
        id: "doc-survivor",
        projectId: ownerTask.projectId,
        taskId: ownerTask.taskId,
        sourceTaskId: ownerTask.taskId,
        sourceTaskNumber: ownerTask.taskNumber,
        sourceTaskTitle: "Document source",
        seq: 1,
        kind: GENERAL_DOCUMENT_KIND_NAME,
        title: "Survivor",
        body: "## Goals\n\nShip it.",
      });

      await db.delete(tasks).where(eq(tasks.id, ownerTask.taskId));

      const row = (await db.select().from(documents).where(eq(documents.id, "doc-survivor")))[0];
      expect(row).toMatchObject({ taskId: null, sourceTaskId: null, body: "## Goals\n\nShip it." });
    });
  });
});

describe("document-revision-schema", () => {
  async function expectConstraint(promise: PromiseLike<object>, name: string): Promise<void> {
    try {
      await promise;
      throw new Error(`expected ${name}`);
    } catch (error) {
      expect(describeDbError(error)?.constraint).toBe(name);
    }
  }

  describe("document revision and attachment constraints", () => {
    let db: TestDb;
    let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
    let s: ScaffoldResult;

    beforeAll(async () => {
      ({ db, pglite } = await createTestDatabase());
      s = await scaffoldTask(db, { taskNumber: 1811, taskSlug: "document-revision-schema" });
      await insertDocumentFixtures(db, {
        id: "revision-doc",
        projectId: s.projectId,
        taskId: s.taskId,
        seq: 1,
        title: "Revision document",
        body: "## One\n\nBody",
        placement: "task",
        sourceTaskId: s.taskId,
        sourceTaskNumber: 1811,
        sourceTaskTitle: "Revision document",
        currentRevisionId: "revision-1",
        retentionState: "ordinary",
      });
      await db.insert(documentRevisions).values({
        id: "revision-1",
        projectId: s.projectId,
        documentId: "revision-doc",
        version: 1,
        canonicalMarkdown: "## One\n\nBody",
        contentHash: "md5:00000000000000000000000000000000",
        title: "Revision document",
        actorAgentId: s.coordinator.id,
        actingTaskId: s.taskId,
        rationale: "Initial revision",
        sourceKind: "agent",
      });
    });

    afterAll(async () => destroyTestDatabase(pglite));

    it("keeps document versions unique", async () => {
      await expectConstraint(
        db.insert(documentRevisions).values({
          id: "revision-duplicate",
          projectId: s.projectId,
          documentId: "revision-doc",
          version: 1,
          canonicalMarkdown: "duplicate",
          contentHash: "md5:11111111111111111111111111111111",
          title: "Revision document",
          rationale: "Duplicate",
          sourceKind: "backfill",
        }),
        "document_revisions_document_version_uidx",
      );
    });

    it("pins the exact revision until task cleanup", async () => {
      await insertTaskDocumentAttachmentFixture(db, {
        id: "attachment-1",
        projectId: s.projectId,
        documentId: "revision-doc",
        taskId: s.taskId,
        role: "dependency",
        consumedRevisionId: "revision-1",
        agentAccess: "edit",
        grantedByAgentId: s.coordinator.id,
      });
      await db.delete(tasks).where(eq(tasks.id, s.taskId));
      expect(
        await db
          .select()
          .from(taskDocumentAttachments)
          .where(eq(taskDocumentAttachments.id, "attachment-1")),
      ).toHaveLength(0);
      expect(
        await db.select().from(documents).where(eq(documents.id, "revision-doc")),
      ).toHaveLength(1);
      expect(
        await db.select().from(documentRevisions).where(eq(documentRevisions.id, "revision-1")),
      ).toHaveLength(1);
    });

    it("refuses a cross-project attachment", async () => {
      const other = await scaffoldTask(db, { taskNumber: 1812, taskSlug: "document-other" });
      await expectConstraint(
        insertTaskDocumentAttachmentFixture(db, {
          id: "attachment-cross-project",
          projectId: other.projectId,
          documentId: "revision-doc",
          taskId: other.taskId,
          role: "reference",
          consumedRevisionId: "revision-1",
          agentAccess: "read",
          grantedByAgentId: other.coordinator.id,
        }),
        "task_document_attachments_account_document_project_fkey",
      );
    });
  });
});

describe("document-persistence-foundation", () => {
  describe("document changelog persistence", () => {
    let db: TestDb;
    let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
    let s: ScaffoldResult;

    beforeAll(async () => {
      ({ db, pglite } = await createTestDatabase());
      s = await scaffoldTask(db, { taskNumber: 911, taskSlug: "document-changelog" });
    });

    afterAll(async () => {
      await destroyTestDatabase(pglite);
    });

    it("retains immutable document identity and the body patch after document deletion", async () => {
      await insertDocumentFixtures(db, {
        id: "document-db-id",
        projectId: s.projectId,
        taskId: s.taskId,
        sourceTaskId: s.taskId,
        sourceTaskNumber: s.taskNumber,
        sourceTaskTitle: "Persistence source",
        seq: 7,
        kind: GENERAL_DOCUMENT_KIND_NAME,
        title: "Persistence",
        body: "## Safety\n\nAfter",
        version: 2,
        createdByAgentId: s.coordinator.id,
        updatedByAgentId: s.coordinator.id,
      });
      const patch = createTwoFilesPatch(
        "body",
        "body",
        "## Safety\n\nBefore",
        "## Safety\n\nAfter",
      );
      await db.insert(documentChangelog).values({
        id: "change-db-id",
        projectId: s.projectId,
        documentId: "document-db-id",
        documentIdSnapshot: "document-db-id",
        documentSeq: 7,
        documentVersion: 2,
        taskId: s.taskId,
        agentId: s.coordinator.id,
        action: "patch",
        diff: { type: "document", body: { patch } },
        rationale: "Keep the persistence contract explicit.",
      });

      await db.delete(documents).where(eq(documents.id, "document-db-id"));

      const [change] = await db
        .select()
        .from(documentChangelog)
        .where(eq(documentChangelog.id, "change-db-id"));
      expect(change).toMatchObject({
        projectId: s.projectId,
        documentId: null,
        documentIdSnapshot: "document-db-id",
        documentSeq: 7,
        documentVersion: 2,
        taskId: s.taskId,
        action: "patch",
        rationale: "Keep the persistence contract explicit.",
      });
      expect(change?.diff).toEqual({ type: "document", body: { patch } });
      expect(change?.diff.body?.patch).toContain("-Before");
      expect(change?.diff.body?.patch).toContain("+After");
    });
  });
});

describe("goal document foundation", () => {
  it("inherits real grants, stages private tips across cycles, and keeps consumption separate", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskNumber: 901 });
      const goalId = ulid();
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          id: goalId,
          projectId: s.projectId,
          number: 902,
          slug: "document-goal",
          title: "Goal",
          content: "",
          createdBy: s.userId,
          deliveryCode: "not_required",
          resultRequirement: "required",
          kind: "goal",
          workflowId: s.workflowId,
        }),
        commandId: ulid(),
        ingress: "browser",
        receipt: { scope: "project", scopeId: s.projectId },
      });
      await db
        .update(tasks)
        .set({ goalTaskId: goalId, parentTaskId: goalId, relatedTaskId: goalId })
        .where(eq(tasks.id, s.taskId));
      await insertDocumentFixtures(db, {
        id: "goal-doc",
        placement: "library",
        projectId: s.projectId,
        seq: 1,
        title: "Shared",
        kind: "general",
        body: "base",
      });
      await db.insert(documentRevisions).values({
        id: "goal-base",
        projectId: s.projectId,
        documentId: "goal-doc",
        version: 1,
        title: "Shared",
        kind: "general",
        canonicalMarkdown: "base",
        contentHash: "base",
        sourceKind: "user",
        rationale: "test",
      });
      await db
        .update(documents)
        .set({ currentRevisionId: "goal-base" })
        .where(eq(documents.id, "goal-doc"));
      await insertTaskDocumentAttachmentFixture(db, {
        id: "goal-grant",
        grantedByUserId: s.userId,
        projectId: s.projectId,
        taskId: goalId,
        documentId: "goal-doc",
        role: "reference",
        agentAccess: "edit",
        consumedRevisionId: "goal-base",
      });
      await insertTaskDocumentAttachmentFixture(db, {
        id: "own-grant",
        grantedByUserId: s.userId,
        projectId: s.projectId,
        taskId: s.taskId,
        documentId: "goal-doc",
        role: "reference",
        agentAccess: "read",
        consumedRevisionId: "goal-base",
      });
      expect(
        await resolveEffectiveDocumentAttachment(db, { taskId: s.taskId, documentId: "goal-doc" }),
      ).toMatchObject({
        agentAccess: "edit",
        own: { id: "own-grant" },
        goal: { id: "goal-grant" },
      });
      const goal = await resolveDocumentGoalContext(db, s.taskId);
      if (!goal) throw new Error("missing goal");
      const proposalId = ulid();
      await db.insert(documentProposals).values({
        id: proposalId,
        accountId: s.accountId,
        documentProjectId: s.projectId,
        documentId: "goal-doc",
        number: 1,
        taskProjectId: s.projectId,
        taskId: s.taskId,
        taskCycle: 1,
        baseRevisionId: "goal-base",
        rootProposalId: proposalId,
        title: "Private",
        kind: "general",
        canonicalMarkdown: "private",
        contentHash: "private",
        rationale: "test",
        createdByAgentWireName: "coordinator",
      });
      await db.transaction((tx) =>
        stageProposalsAtGoalInTransaction(tx, { goal, proposalIds: [proposalId] }),
      );
      const [stagedProposal] = await db
        .select()
        .from(documentProposals)
        .where(eq(documentProposals.id, proposalId));
      if (!stagedProposal) throw new Error("missing staged proposal");
      const staleId = ulid();
      await db.insert(documentProposals).values({
        ...stagedProposal,
        id: staleId,
        number: 2,
        rootProposalId: staleId,
        state: "pending",
        decidedAt: null,
      });
      await expect(
        db.transaction((tx) =>
          stageProposalsAtGoalInTransaction(tx, { goal, proposalIds: [staleId] }),
        ),
      ).rejects.toThrow("stale");
      await db.execute(sql`UPDATE task_states SET cycle = cycle + 1 WHERE task_id = ${goalId}`);
      const session = buildMcpSession(s, "coordinator");
      const read = await resolveMcpDocumentRead(db, session, formatDocumentRef(s.projectSlug, 1));
      expect(read).toMatchObject({ body: "private", proposalId, revisionId: null });
      const exact = parseDocumentTaskRefSource(read.ref);
      if (!exact) throw new Error("missing exact ref");
      const unrelated = ulid();
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          id: unrelated,
          projectId: s.projectId,
          number: 903,
          slug: "unrelated-doc-reader",
          title: "Other",
          content: "",
          createdBy: s.userId,
          deliveryCode: "not_required",
          resultRequirement: "required",
          workflowId: s.workflowId,
        }),
        commandId: ulid(),
        ingress: "browser",
        receipt: { scope: "project", scopeId: s.projectId },
      });
      await expect(
        resolveAuthorizedExactDocumentSnapshot(db, { ...session, taskId: unrelated }, exact),
      ).rejects.toThrow("unavailable");
      const manifest = await db.transaction((tx) =>
        freezeDocumentManifestForAgent(tx, {
          taskId: s.taskId,
          agentId: s.coordinator.id,
          agentWireName: "coordinator",
        }),
      );
      expect(manifest).toMatchObject([{ proposalId, revisionId: null, ref: read.ref }]);
      const grants = await db
        .select()
        .from(taskDocumentAttachments)
        .where(eq(taskDocumentAttachments.documentId, "goal-doc"));
      expect(grants.every((grant) => grant.consumedRevisionId === "goal-base")).toBe(true);
      await db
        .update(taskDocumentAttachments)
        .set({ revokedAt: new Date(), revokedByUserId: s.userId })
        .where(eq(taskDocumentAttachments.id, "goal-grant"));
      expect(
        await resolveEffectiveDocumentAttachment(db, { taskId: s.taskId, documentId: "goal-doc" }),
      ).toMatchObject({ agentAccess: "read", goal: null });
      await db.update(tasks).set({ promotedToBacklogAt: new Date() }).where(eq(tasks.id, s.taskId));
      expect(await resolveDocumentGoalContext(db, s.taskId)).toBeNull();
      await db.transaction((tx) => discardGoalDocumentHeads(tx, goalId));
      expect(
        (await db.select().from(documentProposals).where(eq(documentProposals.id, proposalId)))[0]
          ?.state,
      ).toBe("cancelled");
      expect(
        (
          await db.select().from(goalDocumentHeads).where(eq(goalDocumentHeads.goalTaskId, goalId))
        )[0]?.state,
      ).toBe("discarded");
      const publishedId = ulid();
      const [original] = await db
        .select()
        .from(documentProposals)
        .where(eq(documentProposals.id, proposalId));
      if (!original) throw new Error("missing proposal");
      await db.insert(documentProposals).values({
        ...original,
        id: publishedId,
        number: 3,
        rootProposalId: publishedId,
        state: "staged",
        decidedAt: new Date(),
      });
      const headId = ulid();
      await db.insert(goalDocumentHeads).values({
        id: headId,
        goalTaskId: goalId,
        stagedInCycle: 2,
        documentProjectId: s.projectId,
        documentId: "goal-doc",
        proposalId: publishedId,
      });
      await db.transaction((tx) =>
        settleGoalDocumentHeadsPublished(tx, {
          goalTaskId: goalId,
          publications: [{ headId, generation: 1, revisionId: "goal-base" }],
        }),
      );
      expect(
        (await db.select().from(documentProposals).where(eq(documentProposals.id, publishedId)))[0]
          ?.state,
      ).toBe("applied");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("goal document terminal lifecycle", () => {
  async function seedGoal(db: TestDb) {
    const goal = await scaffoldTask(db, { withWorker: false });
    await db.update(tasks).set({ kind: "goal" }).where(eq(tasks.id, goal.taskId));
    const documentId = ulid();
    const proposalId = ulid();
    const headId = ulid();
    await insertDocumentFixtures(db, {
      id: documentId,
      placement: "library",
      projectId: goal.projectId,
      seq: 1,
      title: "Public",
      kind: "general",
      body: "public",
    });
    await db.insert(documentProposals).values({
      id: proposalId,
      accountId: goal.accountId,
      documentProjectId: goal.projectId,
      documentId,
      number: 1,
      taskProjectId: goal.projectId,
      taskId: goal.taskId,
      taskCycle: 1,
      rootProposalId: proposalId,
      title: "Private",
      kind: "general",
      canonicalMarkdown: "private",
      contentHash: "private",
      rationale: "Goal contribution",
      createdByAgentWireName: "coordinator",
      state: "staged",
      decidedAt: new Date(),
    });
    const [tip] = await db
      .select()
      .from(documentProposals)
      .where(eq(documentProposals.id, proposalId));
    if (!tip) throw new Error("missing staged tip");
    const ancestorId = ulid();
    await db
      .insert(documentProposals)
      .values({ ...tip, id: ancestorId, number: 2, rootProposalId: ancestorId });
    await db
      .update(documentProposals)
      .set({ baseProposalId: ancestorId })
      .where(eq(documentProposals.id, proposalId));
    await db.insert(goalDocumentHeads).values({
      id: headId,
      goalTaskId: goal.taskId,
      stagedInCycle: 1,
      documentProjectId: goal.projectId,
      documentId,
      proposalId,
    });
    return { ...goal, documentId, proposalId, headId };
  }

  async function assertDiscarded(db: TestDb, goal: Awaited<ReturnType<typeof seedGoal>>) {
    expect((await db.select().from(goalDocumentHeads))[0]?.state).toBe("discarded");
    expect((await db.select().from(documentProposals)).map((proposal) => proposal.state)).toEqual([
      "cancelled",
      "cancelled",
    ]);
    expect(
      (await db.select().from(documents).where(eq(documents.id, goal.documentId)))[0]?.body,
    ).toBe("public");
  }

  it.each(["user", "agent"] as const)(
    "discards private heads on %s cancellation/abandonment",
    async (cause) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const goal = await seedGoal(db);
        await claimTaskCloseTransition(db, goal.taskId, {
          status: "cancelled",
          cause,
          commandId: ulid(),
          ingress: "browser",
        });
        await assertDiscarded(db, goal);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("retains readable heads through retryable error and reopen, then discards on error archive", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const goal = await seedGoal(db);
      const closeError = () =>
        claimTaskCloseTransition(db, goal.taskId, {
          status: "failed",
          cause: "agent_exit",
          commandId: ulid(),
          ingress: "browser",
        });
      await closeError();
      expect((await db.select().from(goalDocumentHeads))[0]?.state).toBe("pending");
      expect((await db.select().from(documentProposals))[0]?.state).toBe("staged");
      const closed = await readTaskLifecycleState(db, goal.taskId);
      if (closed?.phase !== "closed") throw new Error("goal did not close");
      await runGuardedReopenCommand(db, {
        taskId: goal.taskId,
        terminalEventId: closed.transitionId,
        commandId: ulid(),
        expectedRevision: closed.revision,
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        proposal: { type: "retry_error", toPhase: "execute" },
      });
      expect((await readTaskLifecycleState(db, goal.taskId))?.cycle).toBe(2);
      expect((await db.select().from(goalDocumentHeads))[0]).toMatchObject({
        state: "pending",
        stagedInCycle: 1,
      });
      expect(
        await resolveMcpDocumentRead(
          db,
          buildMcpSession(goal, "coordinator", { taskKind: "goal" }),
          formatDocumentRef(goal.projectSlug, 1),
        ),
      ).toMatchObject({ body: "private", proposalId: goal.proposalId });
      await closeError();
      expect(
        await archiveFailedTaskClosure(db, {
          taskId: goal.taskId,
          projectId: goal.projectId,
          repoUrl: null,
          commandId: ulid(),
          ingress: "browser",
          actionOwner: { ownerKind: "task", ownerId: null },
        }),
      ).toEqual({ outcome: "archived" });
      await assertDiscarded(db, goal);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  async function armApplication(db: TestDb, goal: Awaited<ReturnType<typeof seedGoal>>) {
    const resultId = ulid();
    const attemptId = ulid();
    await db.insert(taskResults).values({
      id: resultId,
      projectId: goal.projectId,
      taskId: goal.taskId,
      cycle: 1,
      number: 1,
    });
    await db.insert(resultAttempts).values({
      id: attemptId,
      resultId,
      projectId: goal.projectId,
      taskId: goal.taskId,
      cycle: 1,
      attemptNumber: 1,
      commandId: ulid(),
      summary: "Goal result",
      requestHash: "a".repeat(64),
      validationRequired: false,
    });
    await db
      .update(taskResults)
      .set({ currentAttemptId: attemptId })
      .where(eq(taskResults.id, resultId));
    const payload = {
      projectId: goal.projectId,
      taskId: goal.taskId,
      resultId,
      attemptId,
      proposalIds: [],
      providerProposalIds: [],
      repositoryMergeRequired: false,
      startedEventId: ulid(),
      goalDocumentManifest: [
        {
          goalTaskId: goal.taskId,
          headId: goal.headId,
          documentId: goal.documentId,
          proposalId: goal.proposalId,
          generation: 1,
        },
      ],
    };
    const effectId = ulid();
    await db.insert(taskEffects).values({
      id: effectId,
      taskId: goal.taskId,
      originCycle: 1,
      effectKind: "result_document_apply",
      target: attemptId,
      payload,
    });
    return { effectId, payload };
  }

  it("refuses success without an application covering unpublished heads", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const goal = await seedGoal(db);
      await expect(
        claimTaskCloseTransition(db, goal.taskId, {
          status: "completed",
          cause: "user",
          commandId: ulid(),
          ingress: "browser",
        }),
      ).rejects.toThrow("published goal documents");
      expect((await readTaskLifecycleState(db, goal.taskId))?.phase).not.toBe("closed");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["pending", "leased", "ambiguous"] as const)(
    "allows success with a covering current-attempt %s application",
    async (state) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const goal = await seedGoal(db);
        const { effectId } = await armApplication(db, goal);
        await db
          .update(taskEffects)
          .set({
            state,
            leaseToken: state === "leased" ? ulid() : null,
            leaseExpiresAt: state === "leased" ? new Date(Date.now() + 60_000) : null,
          })
          .where(eq(taskEffects.id, effectId));
        await claimTaskCloseTransition(db, goal.taskId, {
          status: "completed",
          cause: "user",
          commandId: ulid(),
          ingress: "browser",
        });
        expect((await readTaskLifecycleState(db, goal.taskId))?.outcome).toBe("success");
        expect((await db.select().from(goalDocumentHeads))[0]?.state).toBe("pending");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([
    "generation",
    "head",
    "document",
    "proposal",
    "goal",
    "attempt",
    "cycle",
    "succeeded",
    "absent",
    "partial",
  ] as const)("refuses a %s manifest/application mismatch", async (mismatch) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const goal = await seedGoal(db);
      const { effectId, payload } = await armApplication(db, goal);
      const manifest = payload.goalDocumentManifest[0];
      if (!manifest) throw new Error("missing manifest");
      switch (mismatch) {
        case "generation":
          manifest.generation++;
          break;
        case "head":
          manifest.headId = ulid();
          break;
        case "document":
          manifest.documentId = ulid();
          break;
        case "proposal":
          manifest.proposalId = ulid();
          break;
        case "goal":
          manifest.goalTaskId = ulid();
          break;
        case "attempt": {
          const currentAttemptId = ulid();
          await db.insert(resultAttempts).values({
            id: currentAttemptId,
            resultId: payload.resultId,
            projectId: goal.projectId,
            taskId: goal.taskId,
            cycle: 1,
            attemptNumber: 2,
            commandId: ulid(),
            summary: "Repaired goal result",
            requestHash: "b".repeat(64),
            validationRequired: false,
          });
          await db
            .update(taskResults)
            .set({ currentAttemptId })
            .where(eq(taskResults.id, payload.resultId));
          break;
        }
        case "partial": {
          const documentId = ulid();
          const proposalId = ulid();
          await insertDocumentFixtures(db, {
            id: documentId,
            placement: "library",
            projectId: goal.projectId,
            seq: 2,
            title: "Other",
            kind: "general",
            body: "public",
          });
          const [proposal] = await db
            .select()
            .from(documentProposals)
            .where(eq(documentProposals.id, goal.proposalId));
          if (!proposal) throw new Error("missing proposal");
          await db.insert(documentProposals).values({
            ...proposal,
            id: proposalId,
            number: 3,
            documentId,
            baseProposalId: null,
            rootProposalId: proposalId,
          });
          await db.insert(goalDocumentHeads).values({
            id: ulid(),
            goalTaskId: goal.taskId,
            stagedInCycle: 1,
            documentProjectId: goal.projectId,
            documentId,
            proposalId,
          });
          break;
        }
        case "absent":
          payload.goalDocumentManifest = [];
          break;
        case "cycle":
          await db.update(taskEffects).set({ originCycle: 2 }).where(eq(taskEffects.id, effectId));
          break;
        case "succeeded":
          await db
            .update(taskEffects)
            .set({ state: "succeeded" })
            .where(eq(taskEffects.id, effectId));
          break;
      }
      await db.update(taskEffects).set({ payload }).where(eq(taskEffects.id, effectId));
      await expect(
        claimTaskCloseTransition(db, goal.taskId, {
          status: "completed",
          cause: "user",
          commandId: ulid(),
          ingress: "browser",
        }),
      ).rejects.toThrow("published goal documents");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("allows matched provider merge reconciliation without discarding private heads", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const goal = await seedGoal(db);
      await claimTaskCloseTransition(db, goal.taskId, {
        status: "completed",
        cause: "pr_merged",
        commandId: ulid(),
        ingress: "browser",
        effects: [
          {
            kind: "provider_merge_reconcile",
            target: goal.taskId,
            payload: { mode: "receipt", receiptId: ulid() },
          },
        ],
      });
      expect((await readTaskLifecycleState(db, goal.taskId))?.outcome).toBe("success");
      expect((await db.select().from(goalDocumentHeads))[0]?.state).toBe("pending");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
