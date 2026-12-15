import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  formatArtifactRef,
  formatPlanRef,
  formatPlanRevisionRef,
  formatResultAttemptRef,
  formatResultItemRef,
  formatResultRef,
  formatTaskRef,
  formatTodoRef,
  formatValidationFindingRef,
  formatValidationRef,
  formatWireframeRef,
  formatWireframeRevisionRef,
} from "@/lib/unc-ref";
import {
  artifacts,
  plans,
  projectLinks,
  projects,
  resultAttempts,
  resultItems,
  taskAttachments,
  taskPlanCycleClaims,
  taskResults,
  todos,
  validationFindings,
  validations,
  wireframeRevisions,
  wireframes,
} from "@/server/db/schema";
import {
  assertRefReadableInTransaction,
  prelockExactRefHandoffAuthority,
  type RefAttachmentKey,
  resolveRefAttachmentHolders,
  wireframeRefAttachmentCoversSql,
} from "@/server/engine/ref-read-scope";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";
import { seedSubmittedResult } from "../helpers/result-fixtures";

describe("DB-only attachment read authority", () => {
  it("uses structural task ownership, preserves ordinary authority, and binds rechecks", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const host = await scaffoldTask(db, { withWorker: false });
      const source = await scaffoldTask(db, {
        accountId: host.accountId,
        userId: host.userId,
        taskNumber: 12,
        withWorker: false,
      });
      const recipient = buildMcpSession(host, "coordinator");
      const manager = buildMcpSession(host, "coordinator", { source: "client_mcp" });
      const sourceRef = formatTaskRef(source.projectSlug, source.taskNumber);
      const read = (
        ref: string,
        session = recipient,
        expected?: Awaited<ReturnType<typeof assertRefReadableInTransaction>>,
      ) =>
        db.transaction(async (tx) => {
          await prelockExactRefHandoffAuthority(tx, session, ref);
          return assertRefReadableInTransaction(tx, session, ref, expected);
        });
      await expect(read(sourceRef)).rejects.toThrow("Ref not found");
      const key = { kind: "task", retentionSourceTaskId: source.taskId } satisfies RefAttachmentKey;
      await db.insert(taskAttachments).values({
        ...key,
        id: "task-grant",
        independent: true,
        accountId: host.accountId,
        taskProjectId: host.projectId,
        taskId: host.taskId,
        sourceProjectId: source.projectId,
      });

      // Descendants added after the task grant are covered without new grants.
      await db.insert(todos).values({
        id: "source-todo",
        taskId: source.taskId,
        seq: 3,
        content: "Todo",
        kind: "todo",
        targetType: "agent",
        targetAgentId: source.coordinator.id,
      });
      await db.insert(taskPlanCycleClaims).values({
        projectId: source.projectId,
        number: 7,
        taskId: source.taskId,
        cycle: 1,
      });
      await db.insert(plans).values({
        id: "source-plan",
        taskId: source.taskId,
        content: "Plan",
        approvalStatus: "pending",
        cycle: 1,
        revision: 1,
        isCurrent: true,
      });
      const result = await seedSubmittedResult(db, source.taskId, "Result summary");
      const [resultRow] = await db
        .select({ number: taskResults.number })
        .from(taskResults)
        .where(eq(taskResults.id, result.resultId));
      const [attempt] = await db
        .select({ number: resultAttempts.attemptNumber })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, result.attemptId));
      if (!resultRow || !attempt) throw new Error("Missing Result");
      await db.insert(resultItems).values({
        id: "source-item",
        projectId: source.projectId,
        attemptId: result.attemptId,
        position: 0,
        registeredType: "task",
        role: "supporting",
        title: "Referenced task",
        displayMetadata: { task: sourceRef },
        directTaskId: source.taskId,
      });
      await db.insert(validations).values({
        id: "source-validation",
        projectId: source.projectId,
        number: 9,
        taskId: source.taskId,
        kind: "result",
        status: "completed",
        result: "Validation",
      });
      await db.insert(validationFindings).values({
        id: "source-finding",
        projectId: source.projectId,
        validationId: "source-validation",
        attemptId: result.attemptId,
        submittedHeadSha: "a".repeat(40),
        position: 0,
        severity: "MAJOR",
        title: "Finding",
        detail: "Finding detail",
        lineageRootFindingId: "source-finding",
      });
      await db.insert(artifacts).values({
        id: "source-artifact",
        projectId: source.projectId,
        taskId: source.taskId,
        agentId: source.coordinator.id,
        seq: 4,
        title: "Artifact",
        type: "commit",
        refData: {},
      });

      const nested = [
        formatTodoRef(source.projectSlug, source.taskNumber, 3),
        formatPlanRef(source.projectSlug, 7),
        formatPlanRevisionRef(source.projectSlug, 7, 1),
        formatResultRef(source.projectSlug, resultRow.number),
        formatResultAttemptRef(source.projectSlug, resultRow.number, attempt.number),
        formatResultItemRef(source.projectSlug, resultRow.number, attempt.number, 1),
        formatValidationRef(source.projectSlug, 9),
        formatValidationFindingRef(source.projectSlug, 9, 1),
      ];
      for (const ref of nested) {
        await expect(read(ref, manager)).resolves.toMatchObject({
          branch: "attachment",
          attachmentId: "task-grant",
          target: { ownerTaskId: source.taskId },
        });
      }
      const artifact = formatArtifactRef(source.projectSlug, 4);
      await expect(read(artifact)).rejects.toThrow("Ref not found");
      await expect(read(formatPlanRevisionRef(source.projectSlug, 7, 2))).rejects.toThrow(
        "Ref not found",
      );

      await db.insert(projectLinks).values({
        id: "ordinary-link",
        accountId: host.accountId,
        sourceProjectId: host.projectId,
        targetProjectId: source.projectId,
      });
      await expect(read(sourceRef)).resolves.toMatchObject({ branch: "link" });
      await expect(read(artifact, manager)).rejects.toThrow("Ref not found");
      const proof = await read(sourceRef, manager);
      await db
        .update(taskAttachments)
        .set({ revokedAt: new Date() })
        .where(eq(taskAttachments.id, "task-grant"));
      await expect(read(sourceRef, manager, proof)).rejects.toThrow("Ref not found");
      await expect(read(sourceRef)).resolves.toMatchObject({ branch: "link" });

      await db
        .update(projects)
        .set({ canvasDeletionStartedAt: new Date() })
        .where(eq(projects.id, source.projectId));
      await expect(read(sourceRef)).rejects.toThrow("Ref not found");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("admits a surviving exact wireframe grant but not its head, sibling or a pending copy", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const host = await scaffoldTask(db, { withWorker: false });
      const source = await scaffoldTask(db, {
        accountId: host.accountId,
        userId: host.userId,
        withWorker: false,
      });
      await db.insert(wireframes).values({
        id: "wire",
        projectId: source.projectId,
        seq: 5,
        title: "Wire",
        currentVersion: 2,
        currentRevisionId: "wire-2",
        sourceTaskId: source.taskId,
      });
      const sourceRevision = {
        projectId: source.projectId,
        wireframeId: "wire",
        canonicalJson: "{}",
        contentHash: "a".repeat(64),
        appearanceState: "neutral" as const,
        rationale: "Fixture",
        commandScope: "fixture",
        commandRequestHash: "b".repeat(64),
      };
      await db.insert(wireframeRevisions).values([
        { ...sourceRevision, id: "wire-1", version: 1, commandId: "one" },
        { ...sourceRevision, id: "wire-2", version: 2, commandId: "two", baseRevisionId: "wire-1" },
      ]);
      await db.insert(taskAttachments).values([
        {
          id: "pending-participation",
          kind: "wireframe",
          wireframeRole: "participation",
          accountId: host.accountId,
          taskProjectId: source.projectId,
          taskId: source.taskId,
          sourceProjectId: source.projectId,
          wireframeId: "wire",
          originPending: true,
        },
        {
          id: "exact-wire",
          kind: "wireframeRevision",
          wireframeRole: "citation",
          independent: true,
          accountId: host.accountId,
          taskProjectId: host.projectId,
          taskId: host.taskId,
          sourceProjectId: source.projectId,
          wireframeId: "wire",
          wireframeRevisionId: "wire-1",
        },
      ]);
      const reader = buildMcpSession(host, "coordinator");
      const read = (ref: string, session = reader) =>
        db.transaction((tx) => assertRefReadableInTransaction(tx, session, ref));
      const exact = formatWireframeRevisionRef(source.projectSlug, 5, 1);
      await expect(read(exact)).resolves.toMatchObject({
        branch: "attachment",
        attachmentId: "exact-wire",
      });
      await expect(read(formatWireframeRevisionRef(source.projectSlug, 5, 2))).rejects.toThrow(
        "Ref not found",
      );
      await expect(read(formatWireframeRef(source.projectSlug, 5))).rejects.toThrow(
        "Ref not found",
      );
      await expect(read(exact, buildMcpSession(source, "coordinator"))).rejects.toThrow(
        "Ref not found",
      );

      const holderTaskIds = await resolveRefAttachmentHolders(db, reader);
      const rows = await db
        .select({ id: wireframeRevisions.id })
        .from(wireframeRevisions)
        .where(
          wireframeRefAttachmentCoversSql({
            ...reader,
            holderTaskIds,
            sourceProjectId: wireframeRevisions.projectId,
            wireframeId: wireframeRevisions.wireframeId,
            revisionId: wireframeRevisions.id,
          }),
        );
      expect(rows).toEqual([{ id: "wire-1" }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
