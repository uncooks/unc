import { sqlProfileFixture } from "./sql-profile/context";
import { and, eq, sql } from "drizzle-orm";
import { getTaskEntityStore } from "@/server/process-task-entity-store";
import { ulid } from "ulid";
import {
  agents,
  plans,
  projects,
  resultAttempts,
  resultItems,
  resultReviews,
  taskResults,
  taskStates,
  tasks,
  validations,
} from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
import type { TaskEntityDependencySource } from "@/server/task-state/entity-dependencies";
import { createTaskEntityMutationBoundary } from "@/server/task-state/entity-mutation";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import { allocateTaskOwnedProjectSerial } from "@/server/engine/serials";
import type { Tx } from "@/server/task-state/tx";
import { formatResultAttemptRef } from "@/lib/unc-ref";
import { drainResultInputInvalidationIntents } from "@/server/engine/results/input-invalidation-intents";
import {
  createDocumentProposal,
  documentProposalMutationCommand,
} from "@/server/engine/document-proposals";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { acceptResultAttempt } from "@/server/engine/results/review";
import { resolveTaskState } from "@/server/task-state/resolve";
import { buildMcpSession, type ScaffoldResult } from "./fixtures";

async function runFixtureMutation<T>(
  db: AppDb,
  taskId: string,
  sources: readonly TaskEntityDependencySource[],
  mutate: (tx: Tx) => Promise<T>,
): Promise<T> {
  const boundary = createTaskEntityMutationBoundary({
    db,
    store: getTaskEntityStore(),
    publish: () => undefined,
  });
  boundary.evict([taskId]);
  try {
    const transaction = db.transaction((tx) =>
      boundary.mutateInTransaction(tx, taskId, async (ownerTx) => ({
        value: await mutate(ownerTx),
        sources,
      })),
    );
    return await boundary.settle(transaction, [taskId]);
  } finally {
    // Fixture callers commonly append more owner rows directly. Leave the task
    // cold rather than pretending this helper owns their later mutations too.
    boundary.evict([taskId]);
  }
}

async function writeCompatibilityReviewCache(
  tx: Tx,
  taskId: string,
  attemptId: string,
  addReviewAttention: boolean,
): Promise<void> {
  const available = await tx.execute(sql`
    SELECT 1
      FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'task_states'
       AND column_name = 'deliverable_review_owner_kind'
  `);
  if (available.rows.length === 0) return;
  await tx.execute(sql`
    UPDATE task_states
       SET active_code_validation_id = NULL,
           deliverable_review_owner_kind = 'result_attempt',
           deliverable_review_owner_id = ${attemptId},
           attention = CASE
             WHEN ${addReviewAttention} = false
               OR attention @> '["deliverable_review"]'::jsonb THEN attention
             ELSE attention || '["deliverable_review"]'::jsonb
           END
     WHERE task_id = ${taskId}
  `);
}

async function appendSubmittedResultLifecycle(
  tx: Tx,
  input: {
    taskId: string;
    cycle: number;
    previousLifecycleEventId: string;
    resultId: string;
    attemptId: string;
    commandId: string;
    addReviewAttention: boolean;
  },
): Promise<{ submittedEventId: string; assessmentEventId: string; lifecycleHead: string }> {
  const [currentPlan] = await tx
    .select({ id: plans.id })
    .from(plans)
    .where(
      and(eq(plans.taskId, input.taskId), eq(plans.cycle, input.cycle), eq(plans.isCurrent, true)),
    )
    .limit(1);
  const [activePlanValidation] = await tx
    .select({ id: validations.id })
    .from(validations)
    .where(
      and(
        eq(validations.taskId, input.taskId),
        eq(validations.kind, "plan"),
        eq(validations.status, "running"),
      ),
    )
    .limit(1);
  await tx
    .update(validations)
    .set({ status: "cancelled", completedAt: new Date() })
    .where(
      and(
        eq(validations.taskId, input.taskId),
        eq(validations.kind, "result"),
        eq(validations.status, "running"),
      ),
    );
  const ownerSnapshot = {
    currentPlanId: currentPlan?.id ?? null,
    activePlanValidationRoundId: activePlanValidation?.id ?? null,
    currentResultId: input.resultId,
    currentResultAttemptId: input.attemptId,
    activeResultValidationRoundId: null,
    currentRepositoryHead: null,
  };
  const submitted = await appendAndProjectTaskLifecycle(tx, {
    taskId: input.taskId,
    dedupeKey: `fixture-result-submit:${input.commandId}`,
    previousLifecycleEventId: input.previousLifecycleEventId,
    source: "agent",
    payload: {
      type: "ResultSubmitted",
      cycle: input.cycle,
      resultId: input.resultId,
      attemptId: input.attemptId,
    },
    lockOwners: () => Promise.resolve(ownerSnapshot),
  });
  if (!submitted.applied) throw new Error("submitted Result fixture event is obsolete");
  const assessment = await appendAndProjectTaskLifecycle(tx, {
    taskId: input.taskId,
    dedupeKey: `fixture-result-assessment:${input.attemptId}`,
    previousLifecycleEventId: submitted.event.id,
    source: "agent",
    payload: {
      type: "TaskAssessmentStarted",
      cycle: input.cycle,
      resultId: input.resultId,
    },
    lockOwners: () => Promise.resolve(ownerSnapshot),
  });
  if (!assessment.applied) throw new Error("submitted Result assessment event is obsolete");
  const ready = await appendAndProjectTaskLifecycle(tx, {
    taskId: input.taskId,
    dedupeKey: `fixture-result-ready:${input.attemptId}`,
    previousLifecycleEventId: assessment.event.id,
    source: "system",
    payload: {
      type: "ResultReadyForReview",
      cycle: input.cycle,
      resultId: input.resultId,
      attemptId: input.attemptId,
    },
    lockOwners: () => Promise.resolve(ownerSnapshot),
  });
  if (!ready.applied) throw new Error("submitted Result review event is obsolete");
  await writeCompatibilityReviewCache(tx, input.taskId, input.attemptId, input.addReviewAttention);
  return {
    submittedEventId: submitted.event.id,
    assessmentEventId: assessment.event.id,
    lifecycleHead: ready.event.id,
  };
}

export const seedAcceptedResult = sqlProfileFixture("seedAcceptedResult", seedAcceptedResultImpl);

async function seedAcceptedResultImpl(
  db: AppDb,
  taskId: string,
  summary: string,
  options: Readonly<{ acceptingReview?: boolean }> = {},
) {
  return runFixtureMutation(
    db,
    taskId,
    ["task_results", "result_attempts", "result_reviews"],
    async (tx) => {
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
      const [state] = await tx
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, taskId))
        .limit(1);
      if (!task || !state) throw new Error("accepted Result fixture is incomplete");
      const resultId = ulid();
      const attemptId = ulid();
      const serial = await allocateTaskOwnedProjectSerial(tx, taskId, "result");
      await tx.insert(taskResults).values({
        id: resultId,
        projectId: task.projectId,
        taskId,
        cycle: state.cycle,
        number: serial.number,
      });
      await tx.insert(resultAttempts).values({
        id: attemptId,
        projectId: task.projectId,
        taskId,
        resultId,
        cycle: state.cycle,
        attemptNumber: 1,
        commandId: `fixture-accepted-result:${attemptId}`,
        summary,
        requestHash: "f".repeat(64),
        validationRequired: false,
        state: "accepted",
      });
      await tx
        .update(taskResults)
        .set({
          currentAttemptId: attemptId,
          state: "accepted",
          acceptanceCause: "automatic_acceptance",
          acceptedAt: new Date(),
        })
        .where(eq(taskResults.id, resultId));
      if (options.acceptingReview !== false) {
        await tx.insert(resultReviews).values({
          id: ulid(),
          projectId: task.projectId,
          taskId,
          resultId,
          attemptId,
          decision: "accept",
          ingress: "projection_repair",
          actionEventId: state.lastLifecycleEventId,
          commandId: `fixture-accepted-result-review:${attemptId}`,
          requestHash: "a".repeat(64),
          actionRevision: 1,
        });
      }
      return { resultId, attemptId };
    },
  );
}

/**
 * Run every due Result input invalidation intent, batch after batch, the way
 * successive scheduler ticks would. Rows backed off into the future stay.
 */
export const drainAllResultInputInvalidationIntents = sqlProfileFixture(
  "drainAllResultInputInvalidationIntents",
  drainAllResultInputInvalidationIntentsImpl,
);

async function drainAllResultInputInvalidationIntentsImpl(db: AppDb): Promise<void> {
  for (let batch = 0; batch < 20; batch++) {
    const drained = await drainResultInputInvalidationIntents(db);
    if (drained.claimed === 0) return;
  }
  throw new Error("Result input invalidation intents did not drain");
}

export const seedSubmittedResult = sqlProfileFixture(
  "seedSubmittedResult",
  seedSubmittedResultImpl,
);

async function seedSubmittedResultImpl(db: AppDb, taskId: string, summary: string) {
  return runFixtureMutation(
    db,
    taskId,
    ["task_results", "result_attempts", "validations.active", "reducer"],
    async (tx) => {
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
      const [state] = await tx
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, taskId))
        .limit(1);
      const [coordinator] = await tx
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.taskId, taskId), eq(agents.wireName, "coordinator")))
        .limit(1);
      if (!task || !state || !coordinator) {
        throw new Error("submitted Result fixture is incomplete");
      }
      if (!state.lastLifecycleEventId) {
        throw new Error("submitted Result fixture has no lifecycle head");
      }
      const resultId = ulid();
      const attemptId = ulid();
      const commandId = `fixture-submitted-result:${attemptId}`;
      const serial = await allocateTaskOwnedProjectSerial(tx, taskId, "result");
      await tx.insert(taskResults).values({
        id: resultId,
        projectId: task.projectId,
        taskId,
        cycle: state.cycle,
        number: serial.number,
      });
      await tx.insert(resultAttempts).values({
        id: attemptId,
        projectId: task.projectId,
        taskId,
        resultId,
        cycle: state.cycle,
        attemptNumber: 1,
        coordinatorAgentId: coordinator.id,
        commandId,
        summary,
        requestHash: "e".repeat(64),
        validationRequired: false,
      });
      await tx
        .update(taskResults)
        .set({ currentAttemptId: attemptId })
        .where(eq(taskResults.id, resultId));
      await appendSubmittedResultLifecycle(tx, {
        taskId,
        cycle: state.cycle,
        previousLifecycleEventId: state.lastLifecycleEventId,
        resultId,
        attemptId,
        commandId,
        addReviewAttention: true,
      });
      return { resultId, attemptId };
    },
  );
}

export interface SeedSubmittedResultV2Options {
  summary?: string;
  attemptNumber?: number;
}

export interface SeedSubmittedResultV2Result {
  resultId: string;
  attemptId: string;
  attemptNumber: number;
  attemptIds: string[];
}

/**
 * Result fixture reserved for validation-v2 suites. It can put the current
 * Result at any attempt number without changing the broad legacy helper.
 */
export const seedSubmittedResultV2 = sqlProfileFixture(
  "seedSubmittedResultV2",
  seedSubmittedResultV2Impl,
);

async function seedSubmittedResultV2Impl(
  db: AppDb,
  taskId: string,
  options: SeedSubmittedResultV2Options = {},
): Promise<SeedSubmittedResultV2Result> {
  const attemptNumber = options.attemptNumber ?? 1;
  if (!Number.isInteger(attemptNumber) || attemptNumber < 1) {
    throw new Error("Result attempt number must be a positive integer");
  }
  const summary = options.summary ?? "Validation v2 Result fixture";
  const seeded = await seedSubmittedResult(db, taskId, summary);
  if (attemptNumber === 1) {
    return { ...seeded, attemptNumber, attemptIds: [seeded.attemptId] };
  }

  return runFixtureMutation(
    db,
    taskId,
    ["task_results", "result_attempts", "reducer"],
    async (tx) => {
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
      const [result] = await tx
        .select()
        .from(taskResults)
        .where(eq(taskResults.id, seeded.resultId))
        .limit(1);
      const [firstAttempt] = await tx
        .select()
        .from(resultAttempts)
        .where(eq(resultAttempts.id, seeded.attemptId))
        .limit(1);
      if (!task || !result || !firstAttempt) {
        throw new Error("numbered Result fixture is incomplete");
      }

      await tx
        .update(resultAttempts)
        .set({ state: "changes_requested", updatedAt: new Date() })
        .where(eq(resultAttempts.id, firstAttempt.id));
      const attemptIds = [firstAttempt.id];
      let currentAttemptId = firstAttempt.id;
      for (let number = 2; number <= attemptNumber; number += 1) {
        const attemptId = ulid();
        const commandId = `fixture-result-attempt-${String(number)}:${attemptId}`;
        const isCurrent = number === attemptNumber;
        const requestHash = (number % 16).toString(16).repeat(64);
        await tx.insert(resultAttempts).values({
          id: attemptId,
          projectId: task.projectId,
          taskId,
          resultId: result.id,
          cycle: result.cycle,
          attemptNumber: number,
          coordinatorAgentId: firstAttempt.coordinatorAgentId,
          commandId,
          summary: `${summary} attempt ${String(number)}`,
          requestHash,
          validationRequired: false,
          state: isCurrent ? "submitted" : "changes_requested",
        });
        attemptIds.push(attemptId);
        currentAttemptId = attemptId;
      }
      await tx
        .update(taskResults)
        .set({ currentAttemptId, state: "open", acceptanceCause: null, acceptedAt: null })
        .where(eq(taskResults.id, result.id));
      await writeCompatibilityReviewCache(tx, taskId, currentAttemptId, true);
      return {
        resultId: result.id,
        attemptId: currentAttemptId,
        attemptNumber,
        attemptIds,
      };
    },
  );
}

export const seedResultAtAttemptNumber = sqlProfileFixture(
  "seedResultAtAttemptNumber",
  seedResultAtAttemptNumberImpl,
);

function seedResultAtAttemptNumberImpl(
  db: AppDb,
  taskId: string,
  attemptNumber: number,
  summary?: string,
): Promise<SeedSubmittedResultV2Result> {
  return seedSubmittedResultV2(db, taskId, { attemptNumber, summary });
}

export const seedResultAtAttemptFive = sqlProfileFixture(
  "seedResultAtAttemptFive",
  seedResultAtAttemptFiveImpl,
);

function seedResultAtAttemptFiveImpl(
  db: AppDb,
  taskId: string,
  summary?: string,
): Promise<SeedSubmittedResultV2Result> {
  return seedResultAtAttemptNumber(db, taskId, 5, summary);
}

export interface SeedGoalChildResultAtAttemptFiveOptions {
  summary?: string;
  snapshotBranch?: string;
  snapshotHeadSha?: string;
}

export interface SeedGoalChildResultAtAttemptFiveResult {
  result_id: string;
  attempt_id: string;
  attempt_ref: string;
  owner_ref: string;
  attempt_ids: string[];
  deliverable_review_owner: {
    owner_kind: "result_attempt";
    owner_id: string;
  };
}

export const seedSubmittedGoalChildResult = sqlProfileFixture(
  "seedSubmittedGoalChildResult",
  seedSubmittedGoalChildResultImpl,
);

async function seedSubmittedGoalChildResultImpl(db: AppDb, taskId: string) {
  return runFixtureMutation(
    db,
    taskId,
    ["agents", "task_results", "result_attempts", "result_items", "validations.active", "reducer"],
    async (tx) => {
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
      const [state] = await tx
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, taskId))
        .limit(1);
      let [coordinator] = await tx
        .select()
        .from(agents)
        .where(and(eq(agents.taskId, taskId), eq(agents.wireName, "coordinator")))
        .limit(1);
      if (!task || !state) throw new Error("goal-child Result fixture is incomplete");
      if (!state.lastLifecycleEventId) {
        throw new Error("goal-child Result fixture has no lifecycle head");
      }
      if (!coordinator && task.goalTaskId) {
        const [goalie] = await tx
          .select()
          .from(agents)
          .where(and(eq(agents.taskId, task.goalTaskId), eq(agents.wireName, "coordinator")))
          .limit(1);
        if (goalie) {
          [coordinator] = await tx
            .insert(agents)
            .values({
              taskId,
              roleId: goalie.roleId,
              state: "unknown",
              agentConfig: goalie.agentConfig,
              worktreePath: `/tmp/${taskId}`,
              branchName: `unc/${task.slug}/coordinator`,
              wireName: "coordinator",
              instanceIndex: 1,
            })
            .returning();
        }
      }
      if (!coordinator) throw new Error("goal-child Result fixture needs a coordinator");
      const [project] = await tx
        .select({ slug: projects.slug })
        .from(projects)
        .where(eq(projects.id, task.projectId))
        .limit(1);
      if (!project) throw new Error("goal-child Result fixture project is missing");
      const resultId = ulid();
      const attemptId = ulid();
      const commandId = `fixture-result:${attemptId}`;
      const serial = await allocateTaskOwnedProjectSerial(tx, taskId, "result");
      await tx.insert(taskResults).values({
        id: resultId,
        projectId: task.projectId,
        taskId,
        cycle: state.cycle,
        number: serial.number,
      });
      await tx.insert(resultAttempts).values({
        id: attemptId,
        projectId: task.projectId,
        taskId,
        cycle: state.cycle,
        resultId,
        attemptNumber: 1,
        coordinatorAgentId: coordinator.id,
        commandId,
        summary: "Goal child Result fixture",
        requestHash: "1".repeat(64),
        validationRequired: false,
      });
      await tx.insert(resultItems).values({
        id: ulid(),
        projectId: task.projectId,
        attemptId,
        position: 0,
        registeredType: "goal_child_snapshot",
        role: "primary",
        title: coordinator.branchName,
        displayMetadata: {
          branch: coordinator.branchName,
          headSha: "a".repeat(40),
        },
        snapshotSourceTaskId: taskId,
        snapshotBranch: coordinator.branchName,
        snapshotHeadSha: "a".repeat(40),
        snapshotProvider: "github",
      });
      await tx
        .update(taskResults)
        .set({ currentAttemptId: attemptId })
        .where(eq(taskResults.id, resultId));
      await appendSubmittedResultLifecycle(tx, {
        taskId,
        cycle: state.cycle,
        previousLifecycleEventId: state.lastLifecycleEventId,
        resultId,
        attemptId,
        commandId,
        addReviewAttention: false,
      });
      return {
        result_id: resultId,
        attempt_id: attemptId,
        attempt_ref: formatResultAttemptRef(project.slug, serial.number, 1),
        owner_ref: formatResultAttemptRef(project.slug, serial.number, 1),
        deliverable_review_owner: {
          owner_kind: "result_attempt" as const,
          owner_id: attemptId,
        },
      };
    },
  );
}

/**
 * Seed a goal-child Result with five real attempts and a frozen snapshot on
 * the submitted fifth attempt. Replacement-child tests need the complete
 * attempt chain rather than changing attempt 1's number in place.
 */
export const seedGoalChildResultAtAttemptFive = sqlProfileFixture(
  "seedGoalChildResultAtAttemptFive",
  seedGoalChildResultAtAttemptFiveImpl,
);

async function seedGoalChildResultAtAttemptFiveImpl(
  db: AppDb,
  taskId: string,
  options: SeedGoalChildResultAtAttemptFiveOptions = {},
): Promise<SeedGoalChildResultAtAttemptFiveResult> {
  const first = await seedSubmittedGoalChildResult(db, taskId);
  return runFixtureMutation(
    db,
    taskId,
    ["task_results", "result_attempts", "result_items", "reducer"],
    async (tx) => {
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
      const [result] = await tx
        .select()
        .from(taskResults)
        .where(eq(taskResults.id, first.result_id))
        .limit(1);
      const [firstAttempt] = await tx
        .select()
        .from(resultAttempts)
        .where(eq(resultAttempts.id, first.attempt_id))
        .limit(1);
      const [firstSnapshot] = await tx
        .select()
        .from(resultItems)
        .where(
          and(
            eq(resultItems.attemptId, first.attempt_id),
            eq(resultItems.registeredType, "goal_child_snapshot"),
            eq(resultItems.role, "primary"),
            eq(resultItems.position, 0),
          ),
        )
        .limit(1);
      const [project] = task
        ? await tx
            .select({ slug: projects.slug })
            .from(projects)
            .where(eq(projects.id, task.projectId))
            .limit(1)
        : [];
      if (!task || !result || !firstAttempt || !firstSnapshot || !project) {
        throw new Error("capped goal-child Result fixture is incomplete");
      }

      const summary = options.summary ?? "Goal child Result fixture";
      await tx
        .update(resultAttempts)
        .set({ state: "changes_requested", updatedAt: new Date() })
        .where(eq(resultAttempts.id, firstAttempt.id));
      const attemptIds = [firstAttempt.id];
      let currentAttemptId = firstAttempt.id;
      for (let attemptNumber = 2; attemptNumber <= 5; attemptNumber += 1) {
        const attemptId = ulid();
        const commandId = `fixture-goal-child-result-attempt-${String(attemptNumber)}:${attemptId}`;
        const requestHash = attemptNumber.toString(16).repeat(64);
        const submitted = attemptNumber === 5;
        await tx.insert(resultAttempts).values({
          id: attemptId,
          projectId: task.projectId,
          taskId,
          resultId: result.id,
          cycle: result.cycle,
          attemptNumber,
          coordinatorAgentId: firstAttempt.coordinatorAgentId,
          commandId,
          summary: `${summary} attempt ${String(attemptNumber)}`,
          requestHash,
          validationRequired: false,
          state: submitted ? "submitted" : "changes_requested",
        });
        attemptIds.push(attemptId);
        currentAttemptId = attemptId;
      }

      const snapshotBranch = options.snapshotBranch ?? firstSnapshot.snapshotBranch;
      const snapshotHeadSha = options.snapshotHeadSha ?? firstSnapshot.snapshotHeadSha;
      if (!snapshotBranch || !snapshotHeadSha) {
        throw new Error("capped goal-child Result fixture snapshot is incomplete");
      }
      await tx.insert(resultItems).values({
        id: ulid(),
        projectId: task.projectId,
        attemptId: currentAttemptId,
        position: 0,
        registeredType: "goal_child_snapshot",
        role: "primary",
        title: snapshotBranch,
        displayMetadata: { branch: snapshotBranch, headSha: snapshotHeadSha },
        snapshotSourceTaskId: taskId,
        snapshotBranch,
        snapshotHeadSha,
        snapshotProvider: firstSnapshot.snapshotProvider ?? "github",
      });
      await tx
        .update(taskResults)
        .set({ currentAttemptId, state: "open", acceptanceCause: null, acceptedAt: null })
        .where(eq(taskResults.id, result.id));
      await writeCompatibilityReviewCache(tx, taskId, currentAttemptId, true);

      const attemptRef = formatResultAttemptRef(project.slug, result.number, 5);
      return {
        result_id: result.id,
        attempt_id: currentAttemptId,
        attempt_ref: attemptRef,
        owner_ref: attemptRef,
        attempt_ids: attemptIds,
        deliverable_review_owner: {
          owner_kind: "result_attempt" as const,
          owner_id: currentAttemptId,
        },
      };
    },
  );
}

/** Dedicated v2 entry point so goal-result callers do not change the legacy helper. */
export const seedSubmittedGoalChildResultV2 = sqlProfileFixture(
  "seedSubmittedGoalChildResultV2",
  seedSubmittedGoalChildResultV2Impl,
);

function seedSubmittedGoalChildResultV2Impl(db: AppDb, taskId: string) {
  return seedSubmittedGoalChildResult(db, taskId);
}

let conversationProposalSequence = 0;

/**
 * Submit one repository-free Result in the task's current cycle through the
 * real submission path. A conversational Result needs a primary item, so the
 * Result includes a fresh document proposal.
 */
export async function submitConversationResult(db: AppDb, s: ScaffoldResult, tag: string) {
  const state = await resolveTaskState(db, s.taskId);
  if (!state) throw new Error("task state missing");
  const session = buildMcpSession(s, "coordinator", {
    taskDeliveryCode: "not_required",
    isSlackTask: true,
  });
  const proposal = await createDocumentProposal(
    db,
    session,
    {
      title: `Conversation checkpoint ${tag}`,
      kind: "general",
      body: "Verified durable checkpoint.",
      rationale: "Record the verified checkpoint.",
    },
    documentProposalMutationCommand(session, "create_document", ++conversationProposalSequence),
  );
  return commitResultSubmission(db, {
    taskId: s.taskId,
    projectId: s.projectId,
    coordinatorAgentId: s.coordinator.id,
    executionGeneration: 0,
    expectedCycle: state.cycle,
    request: {
      commandId: `${tag}-submit`,
      summary: `Conversation Result ${tag}`,
      include: [proposal.result_ref],
    },
    repository: null,
  });
}

/** Submit and accept, as the scaffold's member, one repository-free Result in the current cycle. */
export async function acceptConversationResult(db: AppDb, s: ScaffoldResult, tag: string) {
  const attempt = await submitConversationResult(db, s, tag);
  await acceptResultAttempt(db, {
    taskId: s.taskId,
    resultId: attempt.resultId,
    attemptId: attempt.attemptId,
    actor: { kind: "user", id: s.userId },
    decision: "accept",
    commandId: `${tag}-accept`,
  });
  return attempt;
}
