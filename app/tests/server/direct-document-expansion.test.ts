import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  documentKinds,
  documentProposals,
  documentRevisions,
  documents,
  taskAttachments,
  todos,
  wireframes,
} from "@/server/db/schema";
import {
  activeTaskAttachmentSql,
  asDocumentTaskAttachment,
  taskAttachmentConflictWhereSql,
  type DocumentTaskAttachmentRow,
  type TaskAttachmentRow,
} from "@/server/db/task-attachment-rows";
import { describeDbError } from "@/server/db/error";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import {
  insertDocumentFixtures,
  insertTaskDocumentAttachmentFixture,
} from "../helpers/document-fixtures";

/** Narrow identity and revision attachments without conflating citations with local usage. */
function asWireframeTaskAttachment(row: TaskAttachmentRow) {
  if (
    row.wireframeId === null ||
    row.wireframeRole === null ||
    (row.kind !== "wireframe" && row.kind !== "wireframeRevision")
  ) {
    throw new Error("Expected a complete wireframe attachment row");
  }
  if (row.kind === "wireframeRevision") {
    if (row.wireframeRevisionId === null || row.wireframeRole !== "citation")
      throw new Error("Expected an exact wireframe revision citation");
    return {
      ...row,
      kind: row.kind,
      wireframeId: row.wireframeId,
      wireframeRevisionId: row.wireframeRevisionId,
      wireframeRole: row.wireframeRole,
    };
  }
  if (row.wireframeRevisionId !== null) throw new Error("Expected a wireframe identity attachment");
  return {
    ...row,
    kind: row.kind,
    wireframeId: row.wireframeId,
    wireframeRevisionId: row.wireframeRevisionId,
    wireframeRole: row.wireframeRole,
  };
}

type WireframeTaskAttachmentRow = ReturnType<typeof asWireframeTaskAttachment>;

async function expectConstraint(promise: PromiseLike<object>, name: string): Promise<void> {
  try {
    await promise;
    throw new Error(`expected ${name}`);
  } catch (error) {
    expect(describeDbError(error)?.constraint).toBe(name);
  }
}

describe("direct document expansion constraints", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let owner: ScaffoldResult;
  let consumer: ScaffoldResult;

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
    owner = await scaffoldTask(db, {
      taskNumber: 18_301,
      taskSlug: "direct-document-owner",
    });
    consumer = await scaffoldTask(db, {
      accountId: owner.accountId,
      userId: owner.userId,
      taskNumber: 18_302,
      taskSlug: "direct-document-consumer",
    });
  });

  afterAll(async () => destroyTestDatabase(pglite));

  it("requires a real source owner and cascades an exact target grant on forced deletion", async () => {
    await db.insert(todos).values({
      id: "attached-exact-todo",
      taskId: owner.taskId,
      seq: 1,
      content: "Check the grant source",
      kind: "question",
      targetType: "user",
      targetUser: "reader",
      targetUserId: owner.userId,
    });
    const target = {
      accountId: owner.accountId,
      taskProjectId: consumer.projectId,
      taskId: consumer.taskId,
      sourceProjectId: owner.projectId,
      kind: "todo" as const,
      todoId: "attached-exact-todo",
      retentionSourceTaskId: owner.taskId,
    };
    await expectConstraint(
      db.insert(taskAttachments).values({
        ...target,
        id: "origin-missing",
      }),
      "task_attachments_origin_check",
    );
    await expectConstraint(
      db.insert(taskAttachments).values({
        ...target,
        id: "wrong-source-owner",
        sourceProjectId: consumer.projectId,
        retentionSourceTaskId: consumer.taskId,
        setup: true,
      }),
      "task_attachments_todo_target_fkey",
    );
    await expectConstraint(
      db.insert(taskAttachments).values({
        ...target,
        id: "target-ambiguous",
        artifactId: "not-an-artifact",
        setup: true,
      }),
      "task_attachments_target_check",
    );
    await db.insert(taskAttachments).values({
      ...target,
      id: "valid-todo-grant",
      setup: true,
    });
    await db.delete(todos).where(eq(todos.id, target.todoId));
    expect(
      await db.select().from(taskAttachments).where(eq(taskAttachments.id, "valid-todo-grant")),
    ).toEqual([]);
  });

  it("separates wireframe participation from citations and treats pending copies as inert", async () => {
    await db.insert(wireframes).values({
      id: "expanded-wireframe",
      projectId: owner.projectId,
      seq: 1,
      title: "Expanded wireframe",
      currentRevisionId: "expanded-wireframe-revision",
      currentVersion: 1,
    });
    const target = {
      accountId: owner.accountId,
      taskProjectId: owner.projectId,
      taskId: owner.taskId,
      sourceProjectId: owner.projectId,
      kind: "wireframe" as const,
      wireframeId: "expanded-wireframe",
    };
    await db.insert(taskAttachments).values({
      ...target,
      id: "pending-wireframe",
      originPending: true,
      wireframeRole: "participation",
    });
    await db.insert(taskAttachments).values({
      ...target,
      id: "wireframe-citation",
      independent: true,
      wireframeRole: "citation",
    });
    await db
      .insert(taskAttachments)
      .values({
        ...target,
        id: "wireframe-repeated-citation",
        setup: true,
        wireframeRole: "citation",
      })
      .onConflictDoUpdate({
        target: [
          taskAttachments.taskId,
          taskAttachments.wireframeId,
          taskAttachments.wireframeRole,
        ],
        targetWhere: taskAttachmentConflictWhereSql(taskAttachments, "wireframe"),
        set: { setup: true },
      });
    const active: WireframeTaskAttachmentRow[] = (
      await db
        .select()
        .from(taskAttachments)
        .where(
          and(
            eq(taskAttachments.wireframeId, target.wireframeId),
            activeTaskAttachmentSql(taskAttachments),
          ),
        )
    ).map(asWireframeTaskAttachment);
    expect(active).toMatchObject([
      { id: "wireframe-citation", wireframeRole: "citation", setup: true, independent: true },
    ]);
    await expectConstraint(
      db.insert(taskAttachments).values({
        ...target,
        id: "cross-project-participation",
        taskProjectId: consumer.projectId,
        taskId: consumer.taskId,
        independent: true,
        wireframeRole: "participation",
      }),
      "task_attachments_wireframe_role_check",
    );
  });

  it("indexes all attachment foreign keys for purge, including revoked rows", async () => {
    const missingIndexes = await pglite.query<{ conname: string }>(`
      SELECT fk.conname
      FROM pg_constraint fk
      WHERE fk.conrelid = 'task_attachments'::regclass
        AND fk.contype = 'f'
        AND NOT EXISTS (
          SELECT 1
          FROM pg_index i
          WHERE i.indrelid = fk.conrelid
            AND i.indpred IS NULL
            AND i.indisvalid
            AND ARRAY(
              SELECT col FROM unnest(i.indkey) WITH ORDINALITY AS k(col, ord)
              ORDER BY ord LIMIT cardinality(fk.conkey)
            ) = fk.conkey
        )
      ORDER BY fk.conname
    `);
    expect(missingIndexes.rows).toEqual([]);
  });

  it("accepts only empty reserved projections and complete positive live projections", async () => {
    await db.insert(documents).values({
      id: "reserved-document",
      projectId: owner.projectId,
      placement: "library",
      state: "reserved",
      seq: 91,
    });
    const [reserved] = await db
      .select()
      .from(documents)
      .where(eq(documents.id, "reserved-document"));
    expect(reserved).toMatchObject({
      state: "reserved",
      currentRevisionId: null,
      kind: null,
      title: null,
      body: null,
      version: null,
    });

    for (const [id, values] of [
      ["reserved-with-title", { state: "reserved" as const, title: "leak" }],
      [
        "live-without-body",
        {
          state: "live" as const,
          currentRevisionId: "missing-revision",
          kind: "general",
          title: "Incomplete",
          version: 1,
        },
      ],
      [
        "live-at-version-zero",
        {
          state: "live" as const,
          currentRevisionId: "missing-revision",
          kind: "general",
          title: "Incomplete",
          body: "Body",
          version: 0,
        },
      ],
    ] as const) {
      await expectConstraint(
        db.insert(documents).values({
          id,
          projectId: owner.projectId,
          placement: "library",
          seq: id === "reserved-with-title" ? 92 : id === "live-without-body" ? 93 : 94,
          ...values,
        }),
        "documents_projection_state_check",
      );
    }
  });

  it("stores revision kind as an exact historical snapshot without a live vocabulary FK", async () => {
    await db.insert(documentKinds).values({
      id: ulid(),
      projectId: owner.projectId,
      name: "runbook",
      description: "Operational instructions.",
    });
    await insertDocumentFixtures(db, {
      id: "kind-history-document",
      projectId: owner.projectId,
      taskId: owner.taskId,
      sourceTaskId: owner.taskId,
      sourceTaskNumber: owner.taskNumber,
      sourceTaskTitle: "Kind history",
      currentRevisionId: "kind-history-revision-2",
      seq: 95,
      kind: "general",
      title: "Kind history",
      body: "Second",
      version: 2,
    });
    await db.insert(documentRevisions).values([
      {
        id: "kind-history-revision-1",
        projectId: owner.projectId,
        documentId: "kind-history-document",
        version: 1,
        canonicalMarkdown: "First",
        contentHash: `sha256:${"1".repeat(64)}`,
        title: "Kind history",
        kind: "general",
        rationale: "First snapshot.",
        sourceKind: "agent",
      },
      {
        id: "kind-history-revision-2",
        projectId: owner.projectId,
        documentId: "kind-history-document",
        version: 2,
        canonicalMarkdown: "Second",
        contentHash: `sha256:${"2".repeat(64)}`,
        title: "Kind history",
        kind: "runbook",
        rationale: "Second snapshot.",
        sourceKind: "agent",
      },
    ]);

    await db
      .delete(documentKinds)
      .where(and(eq(documentKinds.projectId, owner.projectId), eq(documentKinds.name, "runbook")));

    const history = await db
      .select({ version: documentRevisions.version, kind: documentRevisions.kind })
      .from(documentRevisions)
      .where(eq(documentRevisions.documentId, "kind-history-document"))
      .orderBy(asc(documentRevisions.version));
    expect(history).toEqual([
      { version: 1, kind: "general" },
      { version: 2, kind: "runbook" },
    ]);
  });

  it("fences proposal ownership, ancestry, numbering, and decisions", async () => {
    await db.insert(documents).values({
      id: "proposal-reservation",
      projectId: owner.projectId,
      placement: "library",
      state: "reserved",
      seq: 96,
    });
    const proposal = {
      id: "proposal-root",
      accountId: owner.accountId,
      documentProjectId: owner.projectId,
      documentId: "proposal-reservation",
      number: 1,
      taskProjectId: consumer.projectId,
      taskId: consumer.taskId,
      taskCycle: 1,
      rootProposalId: "proposal-root",
      title: "Created through review",
      kind: "general",
      canonicalMarkdown: "# Created through review",
      contentHash: `sha256:${"3".repeat(64)}`,
      rationale: "Create the document.",
      createdByAgentId: consumer.coordinator.id,
      createdByAgentWireName: consumer.coordinator.wireName,
    } satisfies typeof documentProposals.$inferInsert;
    await db.insert(documentProposals).values(proposal);

    await expectConstraint(
      db.insert(documentProposals).values({ ...proposal, id: "proposal-number-duplicate" }),
      "document_proposals_document_number_uidx",
    );
    await expectConstraint(
      db.insert(documentProposals).values({
        ...proposal,
        id: "proposal-wrong-owner",
        number: 2,
        documentProjectId: consumer.projectId,
      }),
      "document_proposals_document_fkey",
    );
    await expectConstraint(
      db.insert(documentProposals).values({
        ...proposal,
        id: "proposal-half-decision",
        number: 3,
        rootProposalId: "proposal-root",
        state: "rejected",
      }),
      "document_proposals_decision_check",
    );
  });

  it("allows one active cross-project same-account grant and retains revoked evidence", async () => {
    await insertDocumentFixtures(db, {
      id: "cross-project-document",
      projectId: owner.projectId,
      taskId: owner.taskId,
      sourceTaskId: owner.taskId,
      sourceTaskNumber: owner.taskNumber,
      sourceTaskTitle: "Cross-project source",
      currentRevisionId: "cross-project-revision",
      seq: 97,
      title: "Cross-project document",
      body: "Approved",
    });
    await db.insert(documentRevisions).values({
      id: "cross-project-revision",
      projectId: owner.projectId,
      documentId: "cross-project-document",
      version: 1,
      canonicalMarkdown: "Approved",
      contentHash: `sha256:${"4".repeat(64)}`,
      title: "Cross-project document",
      kind: "general",
      rationale: "Approved snapshot.",
      sourceKind: "agent",
    });
    const expandedDocument = {
      accountId: owner.accountId,
      taskProjectId: consumer.projectId,
      taskId: consumer.taskId,
      sourceProjectId: owner.projectId,
      kind: "document" as const,
      documentId: "cross-project-document",
      role: "dependency" as const,
      consumedRevisionId: "cross-project-revision",
      firstConsumedRevisionId: "cross-project-revision",
      grantedByUserId: owner.userId,
      independent: true,
    };
    await expectConstraint(
      db.insert(taskAttachments).values({
        ...expandedDocument,
        id: "document-missing-access",
      }),
      "task_attachments_document_fields_check",
    );
    const upgraded: DocumentTaskAttachmentRow[] = (
      await db
        .insert(taskAttachments)
        .values({ ...expandedDocument, id: "expanded-document", agentAccess: "edit" })
        .returning()
    ).map(asDocumentTaskAttachment);
    expect(upgraded).toMatchObject([
      {
        sourceProjectId: owner.projectId,
        firstConsumedRevisionId: expandedDocument.firstConsumedRevisionId,
        agentAccess: "edit",
      },
    ]);
    await expectConstraint(
      insertTaskDocumentAttachmentFixture(db, {
        id: "cross-project-active-duplicate",
        projectId: consumer.projectId,
        documentId: "cross-project-document",
        taskId: consumer.taskId,
        role: "reference",
        consumedRevisionId: "cross-project-revision",
        grantedByUserId: owner.userId,
      }),
      "task_attachments_active_document_uidx",
    );

    await db
      .update(taskAttachments)
      .set({ revokedAt: new Date(), revokedByUserId: owner.userId })
      .where(eq(taskAttachments.id, "expanded-document"));
    await insertTaskDocumentAttachmentFixture(db, {
      id: "cross-project-regrant",
      projectId: consumer.projectId,
      documentId: "cross-project-document",
      taskId: consumer.taskId,
      role: "reference",
      consumedRevisionId: "cross-project-revision",
      grantedByUserId: owner.userId,
    });
    expect(
      await db
        .select({ id: taskAttachments.id, revokedAt: taskAttachments.revokedAt })
        .from(taskAttachments)
        .where(eq(taskAttachments.documentId, "cross-project-document")),
    ).toHaveLength(2);

    const outsider = await scaffoldTask(db, {
      taskNumber: 18_303,
      taskSlug: "direct-document-other-account",
    });
    await expectConstraint(
      db.insert(taskAttachments).values({
        kind: "document",
        independent: true,
        id: "cross-project-wrong-account",
        accountId: outsider.accountId,
        sourceProjectId: owner.projectId,
        documentId: "cross-project-document",
        taskProjectId: outsider.projectId,
        taskId: outsider.taskId,
        role: "reference",
        consumedRevisionId: "cross-project-revision",
        firstConsumedRevisionId: "cross-project-revision",
        grantedByUserId: owner.userId,
        agentAccess: "read",
      }),
      "task_attachments_account_source_fkey",
    );
  });

  it("contains no discarded subject or attachment-consumption relations", async () => {
    const relations = await pglite.query<{ relname: string }>(`
      SELECT relname
      FROM pg_class
      WHERE relnamespace = 'public'::regnamespace
        AND (relname ILIKE '%document_subject%' OR relname ILIKE '%attachment_consumption%')
      ORDER BY relname
    `);
    expect(relations.rows).toEqual([]);

    const obsoleteColumns = await pglite.query<{ table_name: string; column_name: string }>(`
      SELECT table_name, column_name
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND column_name IN ('subject_id', 'document_subject_id', 'base_document_id', 'applied_document_id')
      ORDER BY table_name, column_name
    `);
    expect(obsoleteColumns.rows).toEqual([]);
  });

  it("requires final attachment ownership after the generated contraction", async () => {
    const columns = await pglite.query<{ column_name: string; is_nullable: string }>(`
      SELECT column_name, is_nullable
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'task_attachments'
        AND column_name IN ('account_id', 'task_project_id')
      ORDER BY column_name
    `);
    expect(columns.rows).toEqual([
      { column_name: "account_id", is_nullable: "NO" },
      { column_name: "task_project_id", is_nullable: "NO" },
    ]);
    const receiptColumn = await pglite.query<{ is_nullable: string }>(`
      SELECT is_nullable
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'integration_action_receipts'
        AND column_name = 'acting_task_project_id'
    `);
    expect(receiptColumn.rows).toEqual([{ is_nullable: "YES" }]);
    const receiptPair = await pglite.query<{ constraint_name: string }>(`
      SELECT constraint_name
      FROM information_schema.table_constraints
      WHERE table_schema = 'public'
        AND table_name = 'integration_action_receipts'
        AND constraint_name = 'integration_action_receipts_task_project_pair_check'
    `);
    expect(receiptPair.rows).toEqual([
      { constraint_name: "integration_action_receipts_task_project_pair_check" },
    ]);
  });
});
