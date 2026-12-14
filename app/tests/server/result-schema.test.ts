import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  documentRevisions,
  documents,
  resultAttempts,
  resultItems,
  resultReviews,
  resultValidationLinks,
  taskResults,
  validations,
} from "@/server/db/schema";
import { describeDbError } from "@/server/db/error";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { insertDocumentFixtures } from "../helpers/document-fixtures";

async function expectConstraint(promise: PromiseLike<object>, name: string): Promise<void> {
  try {
    await promise;
    throw new Error(`expected ${name}`);
  } catch (error) {
    expect(describeDbError(error)?.constraint).toBe(name);
  }
}

describe("Result schema constraints", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let s: ScaffoldResult;
  let other: ScaffoldResult;

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
    s = await scaffoldTask(db, { taskNumber: 1801, taskSlug: "result-schema" });
    other = await scaffoldTask(db, { taskNumber: 1802, taskSlug: "result-schema-other" });
    await db.insert(taskResults).values({
      id: "result-a",
      projectId: s.projectId,
      taskId: s.taskId,
      cycle: 1,
      number: 1,
    });
    await db.insert(resultAttempts).values({
      id: "attempt-a1",
      projectId: s.projectId,
      taskId: s.taskId,
      cycle: 1,
      resultId: "result-a",
      attemptNumber: 1,
      coordinatorAgentId: s.coordinator.id,
      commandId: "submit-a1",
      summary: "Exact result",
      requestHash: "a".repeat(64),
      validationRequired: false,
    });
    await db.insert(taskResults).values({
      id: "result-other",
      projectId: other.projectId,
      taskId: other.taskId,
      cycle: 1,
      number: 1,
      state: "cancelled",
    });
    await db.insert(taskResults).values([
      {
        id: "result-cancelled-related",
        projectId: s.projectId,
        taskId: s.taskId,
        cycle: 1,
        number: 4,
        state: "cancelled",
      },
      {
        id: "result-accepted-related",
        projectId: s.projectId,
        taskId: s.taskId,
        cycle: 1,
        number: 3,
        state: "accepted",
        acceptanceCause: "provider_merge",
        acceptedAt: new Date(),
      },
    ]);
    await db.insert(resultAttempts).values({
      id: "attempt-other-1",
      projectId: other.projectId,
      taskId: other.taskId,
      cycle: 1,
      resultId: "result-other",
      attemptNumber: 1,
      commandId: "submit-other-1",
      summary: "Other result",
      requestHash: "c".repeat(64),
      validationRequired: false,
      state: "cancelled",
    });
  });

  afterAll(async () => destroyTestDatabase(pglite));

  it("allows only one open Result per task", async () => {
    await expectConstraint(
      db.insert(taskResults).values({
        id: "result-open-duplicate",
        projectId: s.projectId,
        taskId: s.taskId,
        cycle: 1,
        number: 2,
      }),
      "task_results_open_task_uidx",
    );
  });

  it("deduplicates result attempt commands within a task cycle", async () => {
    await expectConstraint(
      db.insert(resultAttempts).values({
        id: "attempt-duplicate-command",
        projectId: s.projectId,
        taskId: s.taskId,
        cycle: 1,
        resultId: "result-a",
        attemptNumber: 2,
        coordinatorAgentId: s.coordinator.id,
        commandId: "submit-a1",
        summary: "Duplicate command",
        requestHash: "d".repeat(64),
        validationRequired: false,
      }),
      "result_attempts_task_cycle_command_uidx",
    );
  });

  it("allows a command id to be reused in a later task cycle", async () => {
    const cycleTask = await scaffoldTask(db, {
      taskNumber: 1803,
      taskSlug: "result-schema-cycle",
    });
    const commandId = "submit-result";

    for (const cycle of [1, 2]) {
      const resultId = `cycle-result-${String(cycle)}`;
      const attemptId = `cycle-attempt-${String(cycle)}`;
      await db.insert(taskResults).values({
        id: resultId,
        projectId: cycleTask.projectId,
        taskId: cycleTask.taskId,
        cycle,
        number: cycle,
        state: "accepted",
        acceptanceCause: "historical_success",
        acceptedAt: new Date(),
      });
      await db.insert(resultAttempts).values({
        id: attemptId,
        projectId: cycleTask.projectId,
        taskId: cycleTask.taskId,
        resultId,
        cycle,
        attemptNumber: 1,
        commandId,
        summary: `Cycle ${String(cycle)} result`,
        requestHash: String(cycle).repeat(64),
        validationRequired: false,
        state: "accepted",
      });
    }
  });

  it("fences the current attempt to its own Result", async () => {
    await expectConstraint(
      db
        .update(taskResults)
        .set({ currentAttemptId: "attempt-other-1" })
        .where(eq(taskResults.id, "result-a")),
      "task_results_current_attempt_fkey",
    );
    await db
      .update(taskResults)
      .set({ currentAttemptId: "attempt-a1" })
      .where(eq(taskResults.id, "result-a"));
  });

  it("preserves cross-project Result history when its document source is deleted", async () => {
    await insertDocumentFixtures(db, {
      id: "cross-project-result-document",
      projectId: other.projectId,
      taskId: other.taskId,
      sourceTaskId: other.taskId,
      sourceTaskNumber: other.taskNumber,
      sourceTaskTitle: "Cross-project source",
      currentRevisionId: "cross-project-result-revision",
      seq: 91,
      title: "External evidence",
      body: "## Evidence\n\nExact.",
    });
    await db.insert(documentRevisions).values({
      id: "cross-project-result-revision",
      projectId: other.projectId,
      documentId: "cross-project-result-document",
      version: 1,
      canonicalMarkdown: "## Evidence\n\nExact.",
      contentHash: `sha256:${"1".repeat(64)}`,
      title: "External evidence",
      kind: "general",
      rationale: "Cross-project source fixture.",
      sourceKind: "backfill",
    });
    await db.insert(resultItems).values({
      id: "cross-project-result-item",
      projectId: s.projectId,
      attemptId: "attempt-a1",
      position: 991,
      registeredType: "document_revision",
      role: "primary",
      title: "External evidence",
      displayMetadata: {
        document: "unc://external/doc/91@1",
        contentHash: `sha256:${"1".repeat(64)}`,
      },
      documentId: "cross-project-result-document",
      documentRevisionId: "cross-project-result-revision",
    });

    await db.delete(documents).where(eq(documents.id, "cross-project-result-document"));

    const [item] = await db
      .select()
      .from(resultItems)
      .where(eq(resultItems.id, "cross-project-result-item"));
    expect(item).toMatchObject({
      registeredType: "document_revision",
      documentId: null,
      documentRevisionId: null,
      title: "External evidence",
    });
  });

  it.each([
    {
      id: "half-null-document-revision",
      position: 992,
      registeredType: "document_revision" as const,
      documentRevisionId: "revision-without-document",
    },
    {
      id: "half-null-document-proposal",
      position: 993,
      registeredType: "document_proposal" as const,
      documentProposalId: "proposal-without-document",
    },
  ])("rejects $registeredType source ids without their document id", async (source) => {
    await expectConstraint(
      db.insert(resultItems).values({
        ...source,
        projectId: s.projectId,
        attemptId: "attempt-a1",
        role: "primary",
        title: "Half-null source",
        displayMetadata: {},
      }),
      "result_items_source_shape_check",
    );
  });

  it.todo("rejects a provider observation id without its document id after contraction");

  it("allows evidence-backed acceptance without inventing an actor", async () => {
    await db.insert(taskResults).values({
      id: "result-historical",
      projectId: other.projectId,
      taskId: other.taskId,
      cycle: 1,
      number: 2,
      state: "accepted",
      acceptanceCause: "historical_success",
      acceptedAt: new Date(),
    });
    await expectConstraint(
      db.insert(taskResults).values({
        id: "result-one-sided-actor",
        projectId: other.projectId,
        taskId: other.taskId,
        cycle: 1,
        number: 3,
        state: "accepted",
        acceptanceActorKind: "user",
        acceptanceCause: "member_override",
        acceptedAt: new Date(),
      }),
      "task_results_acceptance_actor_check",
    );
  });

  it("refuses partial acceptance metadata on non-accepted Results", async () => {
    await expectConstraint(
      db.insert(taskResults).values({
        id: "result-cancelled-with-cause",
        projectId: other.projectId,
        taskId: other.taskId,
        cycle: 1,
        number: 3,
        state: "cancelled",
        acceptanceCause: "historical_success",
      }),
      "task_results_acceptance_check",
    );
    await expectConstraint(
      db.insert(taskResults).values({
        id: "result-cancelled-with-time",
        projectId: other.projectId,
        taskId: other.taskId,
        cycle: 1,
        number: 3,
        state: "cancelled",
        acceptedAt: new Date(),
      }),
      "task_results_acceptance_check",
    );
  });

  it("enforces cause-specific acceptance authority", async () => {
    const accepted = {
      projectId: other.projectId,
      taskId: other.taskId,
      cycle: 1,
      number: 3,
      state: "accepted" as const,
      acceptedAt: new Date(),
    };
    for (const [id, acceptanceCause] of [
      ["result-actorless-member-acceptance", "member_acceptance"],
      ["result-actorless-member-override", "member_override"],
      ["result-actorless-goalie-acceptance", "goalie_acceptance"],
    ] as const) {
      await expectConstraint(
        db.insert(taskResults).values({ id, ...accepted, acceptanceCause }),
        "task_results_acceptance_authority_check",
      );
    }
    await expectConstraint(
      db.insert(taskResults).values({
        id: "result-provider-with-actor",
        ...accepted,
        acceptanceCause: "provider_merge",
        acceptanceActorKind: "user",
        acceptanceActorId: other.userId,
      }),
      "task_results_acceptance_authority_check",
    );
    for (const [id, acceptanceCause, acceptanceActorKind] of [
      ["result-member-with-agent", "member_acceptance", "agent"],
      ["result-goalie-with-user", "goalie_acceptance", "user"],
    ] as const) {
      await expectConstraint(
        db.insert(taskResults).values({
          id,
          ...accepted,
          acceptanceCause,
          acceptanceActorKind,
          acceptanceActorId: "wrong-authority",
        }),
        "task_results_acceptance_authority_check",
      );
    }
    await expectConstraint(
      db.insert(taskResults).values({
        id: "result-arbitrary-cause",
        ...accepted,
        acceptanceCause: "arbitrary" as never,
      }),
      "task_results_acceptance_cause_check",
    );

    await db.insert(taskResults).values([
      {
        id: "result-automatic-accepted",
        ...accepted,
        acceptanceCause: "automatic_acceptance",
      },
      {
        id: "result-member-accepted",
        ...accepted,
        number: 4,
        acceptanceCause: "member_acceptance",
        acceptanceActorKind: "user",
        acceptanceActorId: other.userId,
      },
      {
        id: "result-goalie-accepted",
        ...accepted,
        number: 5,
        acceptanceCause: "goalie_acceptance",
        acceptanceActorKind: "agent",
        acceptanceActorId: String(other.coordinator.id),
      },
    ]);
  });

  it("fences reviews to the project, task, Result, and attempt", async () => {
    await expectConstraint(
      db.insert(resultReviews).values({
        actionEventId: crypto.randomUUID(),
        id: "review-wrong-task",
        projectId: other.projectId,
        taskId: other.taskId,
        resultId: "result-a",
        attemptId: "attempt-a1",
        decision: "accept",
        actorUserId: other.userId,
        ingress: "browser",
        commandId: "review-wrong-task",
        requestHash: "a".repeat(64),
        actionRevision: 1,
      }),
      "result_reviews_attempt_fkey",
    );
    await expectConstraint(
      db.insert(resultReviews).values({
        id: "review-wrong-goal-project",
        projectId: s.projectId,
        taskId: s.taskId,
        resultId: "result-a",
        attemptId: "attempt-a1",
        decision: "accept",
        actorUserId: s.userId,
        ingress: "browser",
        owningGoalTaskId: other.taskId,
        acceptedHeadSha: "a".repeat(40),
        goalMergeSha: "b".repeat(40),
        commandId: "review-wrong-goal-project",
        requestHash: "b".repeat(64),
        actionRevision: 1,
      }),
      "result_reviews_owning_goal_task_fkey",
    );
  });

  it("allows actorless automatic acceptance but not actorless interactive review", async () => {
    await db.insert(resultReviews).values({
      id: "review-automatic",
      projectId: s.projectId,
      taskId: s.taskId,
      resultId: "result-a",
      attemptId: "attempt-a1",
      decision: "accept",
      ingress: "mcp_agent",
      commandId: "review-automatic",
      requestHash: "d".repeat(64),
      actionRevision: 1,
    });
    await expectConstraint(
      db.insert(resultReviews).values({
        actionEventId: crypto.randomUUID(),
        id: "review-actorless-changes",
        projectId: s.projectId,
        taskId: s.taskId,
        resultId: "result-a",
        attemptId: "attempt-a1",
        decision: "changes_requested",
        ingress: "browser",
        feedback: "Actor required",
        commandId: "review-actorless-changes",
        requestHash: "e".repeat(64),
        actionRevision: 1,
      }),
      "result_reviews_exact_actor_check",
    );
  });

  it("reserves one task-actor review command across Result attempts", async () => {
    await db.insert(resultAttempts).values({
      id: "attempt-a2",
      projectId: s.projectId,
      taskId: s.taskId,
      cycle: 1,
      resultId: "result-a",
      attemptNumber: 2,
      coordinatorAgentId: s.coordinator.id,
      commandId: "submit-a2",
      summary: "Second exact result",
      requestHash: "e".repeat(64),
      validationRequired: false,
    });
    const base = {
      projectId: s.projectId,
      taskId: s.taskId,
      resultId: "result-a",
      decision: "accept" as const,
      actorUserId: s.userId,
      ingress: "browser" as const,
      commandId: "review-command-across-attempts",
      actionRevision: 1,
    };
    await db.insert(resultReviews).values({
      id: "review-command-a1",
      ...base,
      attemptId: "attempt-a1",
      requestHash: "f".repeat(64),
    });
    await expectConstraint(
      db.insert(resultReviews).values({
        id: "review-command-a2",
        ...base,
        attemptId: "attempt-a2",
        requestHash: "0".repeat(64),
      }),
      "result_reviews_task_authority_uidx",
    );
  });

  it("requires exactly one typed item source", async () => {
    const base = {
      projectId: s.projectId,
      attemptId: "attempt-a1",
      position: 0,
      registeredType: "task" as const,
      role: "primary" as const,
      title: "Task snapshot",
      displayMetadata: {},
    };
    await expectConstraint(
      db.insert(resultItems).values({ id: "item-empty", ...base }),
      "result_items_exactly_one_source_check",
    );
    await db.insert(resultItems).values({ id: "item-task", ...base, directTaskId: s.taskId });
    await expectConstraint(
      db.insert(resultItems).values({
        id: "item-two",
        ...base,
        position: 1,
        directTaskId: s.taskId,
        acceptedResultId: "result-a",
        acceptedResultState: "accepted",
      }),
      "result_items_exactly_one_source_check",
    );
  });

  it("allows related items to name only accepted Results", async () => {
    const base = {
      projectId: s.projectId,
      attemptId: "attempt-a1",
      registeredType: "related_result" as const,
      acceptedResultState: "accepted" as const,
      role: "supporting" as const,
      title: "Related Result",
      displayMetadata: {},
    };
    await expectConstraint(
      db.insert(resultItems).values({
        id: "item-related-open",
        ...base,
        position: 2,
        acceptedResultId: "result-a",
      }),
      "result_items_accepted_result_state_fkey",
    );
    await expectConstraint(
      db.insert(resultItems).values({
        id: "item-related-cancelled",
        ...base,
        position: 2,
        acceptedResultId: "result-cancelled-related",
      }),
      "result_items_accepted_result_state_fkey",
    );
    await db.insert(resultItems).values({
      id: "item-related-accepted",
      ...base,
      position: 2,
      acceptedResultId: "result-accepted-related",
    });
  });

  it("prevents one validation from linking to two attempts", async () => {
    await db.insert(validations).values({
      id: "validation-result",
      taskId: s.taskId,
      projectId: sql`(SELECT project_id FROM tasks WHERE id = ${s.taskId})`,
      number: 20001,
      kind: "result",
    });
    await db.insert(resultValidationLinks).values({
      id: "validation-link-a",
      projectId: s.projectId,
      taskId: s.taskId,
      resultId: "result-a",
      attemptId: "attempt-a1",
      validationId: "validation-result",
      validationTaskId: s.taskId,
    });
    await expectConstraint(
      db.insert(resultValidationLinks).values({
        id: "validation-link-b",
        projectId: s.projectId,
        taskId: s.taskId,
        resultId: "result-a",
        attemptId: "attempt-a1",
        validationId: "validation-result",
        validationTaskId: s.taskId,
      }),
      "result_validation_links_validation_uidx",
    );
  });

  it("fences validation links to the attempt task", async () => {
    await db.insert(validations).values({
      id: "validation-other-task",
      taskId: other.taskId,
      projectId: sql`(SELECT project_id FROM tasks WHERE id = ${other.taskId})`,
      number: 20002,
      kind: "result",
    });
    await expectConstraint(
      db.insert(resultValidationLinks).values({
        id: "validation-link-wrong-task",
        projectId: s.projectId,
        taskId: s.taskId,
        resultId: "result-a",
        attemptId: "attempt-a1",
        validationId: "validation-other-task",
        validationTaskId: s.taskId,
      }),
      "result_validation_links_validation_fkey",
    );
  });
});
