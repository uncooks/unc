import { eq } from "drizzle-orm";
import { lockNormalWorkAccounts, lockNormalWorkProjects } from "@/server/db/normal-work-authority";
import type { Tx } from "@/server/task-state/tx";
import { extractDirectHumanTaskRefs, extractAgentTaskRefs } from "@/lib/document-ref-ingress";
import {
  applyTaskRefAttachmentsInTransaction,
  discoverTaskRefAttachmentsInTransaction,
  lockTaskRefAttachmentAuthorityInTransaction,
  lockTaskRefAttachmentOwnersInTransaction,
  promoteTaskRefAttachmentOwnersInTransaction,
  prelockTaskRefAttachmentsInTransaction,
  validateTaskRefAttachmentsInTransaction,
} from "@/server/engine/task-ref-attachments";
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
  tasks,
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
import { buildMcpSession, scaffoldCollabChildAdmission, scaffoldTask } from "../helpers/fixtures";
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

describe("accepted task-ref attachments", () => {
  const humanRefs = (normalizedText: string) =>
    extractDirectHumanTaskRefs({ kind: "direct_human_message", normalizedText, urlPolicy: null });

  it.each([false, true])(
    "reconciles from the combined setup without reviving untouched citations (independent first: %s)",
    async (independentFirst) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const host = await scaffoldTask(db, { withWorker: false });
        const source = await scaffoldTask(db, {
          accountId: host.accountId,
          userId: host.userId,
          withWorker: false,
        });
        const sourceRef = formatTaskRef(source.projectSlug, source.taskNumber);
        const lateRef = formatTodoRef(source.projectSlug, source.taskNumber, 3);
        const proposed = `${sourceRef} ${lateRef}`;
        const attach = (
          text: string,
          origin: "setup" | "independent",
          combined?: string,
          rollback = false,
        ) =>
          db.transaction(async (tx) => {
            const proof = await discoverTaskRefAttachmentsInTransaction(tx, {
              accountId: host.accountId,
              projectId: host.projectId,
              taskId: host.taskId,
              actor: { kind: "human", userId: host.userId },
              origin,
              refs: humanRefs(text),
              retainedSetupRefs: combined === undefined ? undefined : humanRefs(combined),
            });
            await prelockTaskRefAttachmentsInTransaction(tx, proof);
            return tx.transaction(async (writer) => {
              const admission = await validateTaskRefAttachmentsInTransaction(
                writer,
                proof,
                host.taskId,
              );
              const result = await applyTaskRefAttachmentsInTransaction(writer, admission);
              if (rollback) throw new Error("text did not commit");
              return result;
            });
          });
        const grants = () =>
          db.select().from(taskAttachments).where(eq(taskAttachments.taskId, host.taskId));

        await expect(attach(sourceRef, "independent", undefined, true)).rejects.toThrow(
          "text did not commit",
        );
        expect(await grants()).toHaveLength(0);
        if (independentFirst) await attach(sourceRef, "independent");
        await attach(proposed, "setup", proposed);
        const [initial] = await grants();
        expect(initial).toMatchObject({ kind: "task", setup: true, independent: independentFirst });

        await db.insert(todos).values({
          id: "late-citation",
          taskId: source.taskId,
          seq: 3,
          content: "Late todo",
          kind: "todo",
          targetType: "agent",
          targetAgentId: source.coordinator.id,
        });
        // Only a new content field is accepted. A skipped brief citation is
        // now resolvable but must not be admitted by retention reconciliation.
        await attach("new content", "setup", `${proposed} new content`);
        expect(await grants()).toEqual([initial]);
        if (!independentFirst) await attach(sourceRef, "independent");
        expect(await grants()).toMatchObject([{ id: initial?.id, setup: true, independent: true }]);
        expect(await attach("", "setup", "")).toEqual({ releasedSourceTaskIds: [] });
        expect(await grants()).toMatchObject([
          { id: initial?.id, setup: false, independent: true },
        ]);

        await attach(lateRef, "setup", lateRef);
        expect(await grants()).toHaveLength(2);
        expect(await attach("", "setup", "")).toEqual({ releasedSourceTaskIds: [source.taskId] });
        expect(await grants()).toMatchObject([
          { id: initial?.id, setup: false, independent: true },
        ]);
        const [armed] = await db
          .select({ dueAt: tasks.taskDataRetentionDueAt })
          .from(tasks)
          .where(eq(tasks.id, source.taskId));
        expect(armed?.dueAt).toBeInstanceOf(Date);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("promotes a resource-free physical owner prefix only after successful savepoint release", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const host = await scaffoldTask(db, { withWorker: false });
      await db.transaction(async (tx) => {
        const proof = await discoverTaskRefAttachmentsInTransaction(tx, {
          accountId: host.accountId,
          projectId: host.projectId,
          taskId: host.taskId,
          actor: { kind: "human", userId: host.userId },
          origin: "independent",
          refs: humanRefs(formatTaskRef(host.projectSlug, host.taskNumber)),
        });
        await lockNormalWorkAccounts(tx, { accountIds: [host.accountId] });
        await lockTaskRefAttachmentAuthorityInTransaction(tx, proof);
        await lockNormalWorkProjects(tx, proof.projectIds);
        const abandoned: Tx[] = [];
        await expect(
          tx.transaction(async (sp) => {
            abandoned.push(sp);
            await lockTaskRefAttachmentOwnersInTransaction(sp, proof);
            throw new Error("validator set grew");
          }),
        ).rejects.toThrow("validator set grew");
        const [rolledBack] = abandoned;
        if (!rolledBack) throw new Error("Missing rolled-back savepoint");
        expect(() => {
          promoteTaskRefAttachmentOwnersInTransaction(tx, rolledBack, proof);
        }).toThrow("requires a released savepoint");
        await expect(
          validateTaskRefAttachmentsInTransaction(tx, proof, host.taskId),
        ).rejects.toThrow("owner batch is required");

        const released = await tx.transaction(async (sp) => {
          await lockTaskRefAttachmentOwnersInTransaction(sp, proof);
          return sp;
        });
        promoteTaskRefAttachmentOwnersInTransaction(tx, released, proof);
        const admission = await validateTaskRefAttachmentsInTransaction(tx, proof, host.taskId);
        await applyTaskRefAttachmentsInTransaction(tx, admission);
      });
      expect(await db.select().from(taskAttachments)).toMatchObject([
        { taskId: host.taskId, retentionSourceTaskId: host.taskId, independent: true },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses an unreadable foreign delegation atomically and carries an exact destination-local skip", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { child, parent, session } = await scaffoldCollabChildAdmission(db);
      const unavailable = await scaffoldTask(db, {
        accountId: parent.accountId,
        userId: parent.userId,
        withWorker: false,
      });
      const sourceRef = formatTaskRef(parent.projectSlug, parent.taskNumber);
      const unknownForeign = formatTaskRef(unavailable.projectSlug, unavailable.taskNumber);
      const localSkip = formatWireframeRef(child.projectSlug, 999);
      const delegate = (markdown: string) =>
        db.transaction(async (tx) => {
          const proof = await discoverTaskRefAttachmentsInTransaction(tx, {
            accountId: child.accountId,
            projectId: child.projectId,
            taskId: child.taskId,
            actor: { kind: "agent", session },
            origin: "independent",
            refs: extractAgentTaskRefs(markdown),
          });
          await prelockTaskRefAttachmentsInTransaction(tx, proof);
          const admission = await validateTaskRefAttachmentsInTransaction(tx, proof, child.taskId);
          await applyTaskRefAttachmentsInTransaction(tx, admission);
          return admission.preparedWireframeCitations;
        });
      await expect(delegate(`${sourceRef} and ${unknownForeign}`)).rejects.toThrow("not readable");
      expect(await db.select().from(taskAttachments)).toEqual([]);
      expect(await delegate(`${sourceRef} and ${localSkip}`)).toEqual([
        {
          taskId: child.taskId,
          accountId: child.accountId,
          hostProjectId: child.projectId,
          value: localSkip,
          target: null,
        },
      ]);
      const authority = await assertRefReadableInTransaction(
        db,
        buildMcpSession(child, "coordinator"),
        sourceRef,
      );
      expect(authority).toMatchObject({
        branch: "attachment",
        target: { ownerTaskId: parent.taskId },
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
