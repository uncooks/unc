import { seedPinnedGithubCredential } from "../helpers/verified-git-execution";
import { setDefaultProjectRemote } from "@/server/git/project-remotes";
import { attachTestRemote } from "../helpers/postgres-task-state";
import {
  activeDocumentTaskAttachmentSql,
  activeTaskAttachmentSql,
} from "@/server/db/task-attachment-rows";
import {
  updateTaskPolicy,
  buildMcpSession,
  scaffoldTask,
  type ScaffoldResult,
  scaffoldCollabChildAdmission,
  mcpTaskState,
  childStatusEffects,
  createValidatorTopology,
} from "../helpers/fixtures";
import { seedMemoryStageFixture, stagedWrite } from "../helpers/memory-stage-postgres";
import { publishTaskEntitySources } from "@/server/engine/user-signals";
import { createTaskEntityMutationBoundary } from "@/server/task-state/entity-mutation";
import { InMemoryTaskEntityStore } from "@/server/task-state/entity-store";
import {
  tasks,
  taskEffects,
  projectQuotaPolicyWork,
  agents,
  documentBindings,
  documents,
  projects,
  resultItems,
  runtimes,
  taskStates,
  taskAttachments,
  pollGuardrailEpisodes,
  memoryKinds,
  memoryStages,
  todos,
  validations,
  validationFindings,
  findingDecisions,
  ownerNotificationIntents,
  pendingAgentInputs,
  resultAttempts,
  taskResults,
} from "@/server/db/schema";
import { lockTaskOwner } from "@/server/task-state/owner-context";
import { and, eq, isNull, sql } from "drizzle-orm";
import {
  parseDocumentTaskRefSource,
  formatResultAttemptRef,
  formatTaskRef,
  formatTodoRef,
} from "@/lib/unc-ref";
import { afterAll, beforeAll, beforeEach, describe, expect, it, afterEach, vi } from "vitest";
import * as routedTaskStart from "@/server/engine/routed-task-start";
import { ulid } from "ulid";
import { setTestDb, type AppDb } from "@/server/db/client";
import {
  createDocumentProposal,
  documentProposalMutationCommand,
} from "@/server/engine/document-proposals";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { preflightProviderResultDocumentApplication } from "@/server/engine/results/provider-document-application";
import { lockProviderAgentBindingContext } from "@/server/integrations/access";
import { disconnectSlackInstallationStorage } from "@/server/integrations/slack/provider-storage";
import { toMcpTaskState, type McpTaskState } from "@/lib/task-state/external";
import {
  mutateProjectQuotaPolicy,
  publishProjectQuotaPolicyPage,
} from "@/server/engine/project-quota-policy";
import { maybePollLoopNudge } from "@/server/mcp/poll-loop";
import { registerCoordinatorTools } from "@/server/mcp/tools/coordinator";
import { withRuntimeMcpMutationFence } from "@/server/mcp/mutation-authority";
import { okJson, type RunMutationTool, type RunTool } from "@/server/mcp/register-tools";
import { type JsonValue } from "@/lib/json-value";
import { type ResolvedMcpSession } from "@/server/mcp/session";
import { resolveTaskState } from "@/server/task-state/resolve";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  pgErrorInfo,
  type PostgresSession,
  type PostgresTestEnv,
  instrumentPostgresPool,
  runPostgresCleanup,
} from "../helpers/postgres";
import {
  insertTaskWithBaselineState,
  seedProjectFixture,
  type ProjectFixture,
  buildTaskInsert,
} from "../helpers/postgres-task-state";
import {
  deadlockCount,
  expectProjectLockBeforeTaskLock,
  firstTransaction,
  isProjectRowLock,
  isTaskRowLock,
  nowaitProbe,
  transactions,
} from "../helpers/postgres-lock-probes";
import { seedSlackIntegration, type SlackIntegrationFixture } from "../helpers/slack";
import {
  seedProviderProposal,
  type ProviderProposalFixture,
} from "../helpers/provider-proposal-fixtures";
import { seedSubmittedResult, seedSubmittedGoalChildResult } from "../helpers/result-fixtures";
import { withTaskExecutionPolicy, taskCreationPolicy } from "@/lib/task-policy";
import { requestResultChangesAs } from "@/server/engine/results/review";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { requestTaskReplanning } from "@/server/engine/replanning";
import { releaseApprovedPlan } from "@/server/engine/plan";
import { seedValidationRound } from "../helpers/validation-v2-schema";
import { lockTaskBatch } from "@/server/task-state/task-batch-locks";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import { createDocumentAsHuman } from "@/server/engine/documents";
import { grantDocumentAttachmentAsHuman } from "@/server/engine/document-attachments";
import { taskRouter } from "@/server/trpc/routers/task";
import { createHash } from "node:crypto";
import {
  formatAskChildReplanPhaseRefusal,
  formatGoalChildStatusNotice,
} from "@/server/engine/messages";
import { cancelCreatedTask } from "@/server/engine/task-cancel";
import {
  reportGoalQuestionNotice,
  dispatchGoalQuestionNotice,
} from "@/server/engine/goal-question-notice";
import { terminallyRemovePendingInputsMatching } from "@/server/engine/pending-input-outbox";
import { flushBackgroundWork } from "@/server/engine/background";
import { handleMcpRequest } from "@/server/mcp/handler";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
import { TaskOwnerMutationConflictError } from "@/server/task-state/owner-mutations";
import { dispatchGoalAnswerPropagation } from "@/server/engine/goal-answer-propagation";
import { archiveFailedTaskClosure } from "@/server/engine/archive-failure";
import {
  acquireGoalChildEntry,
  assertGoalChildEntry,
  inheritedGoalChildEntry,
  type GoalChildEntry,
} from "@/server/engine/goal-child-entry";
import { beginParentAcquisition } from "@/server/task-state/entry-lock-order";
import {
  assertFoldInTarget,
  closeFoldedFollowUpInTransaction,
  prelockFoldInParentInTransaction,
} from "@/server/engine/fold-in";
import { discoverDirectHumanTaskRefsInTransaction } from "@/server/engine/document-ref-ingress";
import {
  lockTaskRefAttachmentAuthorityInTransaction,
  lockTaskRefAttachmentOwnersInTransaction,
} from "@/server/engine/task-ref-attachments";
import { lockNormalWorkAccounts, lockNormalWorkProjects } from "@/server/db/normal-work-authority";
import { closeConversationAsMember } from "@/server/engine/conversation-close";
import { cascadeGoalTerminal } from "@/server/engine/goal-terminal-cascade";
import { insertCreatedDraft, scaffoldDevTaskHandoff } from "../helpers/dev-task";
import { draftNoticeIsCurrent } from "@/server/engine/draft-notice";
import { notifyOwnerOfDescendantTask } from "@/server/engine/goal-bridge";
import { loadGoalCompletionBlockers } from "@/server/engine/goal-blockers";
import { runConversationRetention } from "@/server/engine/retention/conversation-retention";
import { handleTerminalMemoryRepair } from "@/server/engine/memory/terminal-repair";
import { applyDormancyPark } from "@/server/task-state/seams/dormancy";
import { conversationRetentionColumns } from "@/server/scheduler/due-work-jobs";
import {
  armForTest,
  claimRetention,
  RETENTION_NOW,
  DAY_MS,
  shifted,
} from "../helpers/retention-due-work";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { createTestRuntime, setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import { testSignalContext } from "../helpers/runtime-signal";
import { lockGoalChildParentRows } from "@/server/engine/goal-child-locks";
import { mcpSubmitPlan, recordPlanApproval } from "@/server/engine/plan";
import { decideFinding } from "@/server/engine/findings";
import {
  BrowserQuestionActionConflictError,
  answerQuestionCore,
  answerQuestionAsUser,
  dismissQuestionAsUser,
  runBrowserQuestionAction,
} from "@/server/engine/todos";
import { armGoalChildPlanHold, reportGoalPlanReview } from "@/server/engine/goal-plan-review";
import {
  mirrorChildQuestionToGoalie,
  notifyGoalieOfChild,
  flushGoalieOwnerNotificationIntents,
} from "@/server/engine/goal-bridge";
import { deliverOrQueueToAgent } from "@/server/engine/delivery";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import {
  runGuardedReopenCommand,
  runGuardedTerminalCommand,
} from "@/server/task-state/terminal-writers";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { raiseNotification } from "@/server/notifications/notifications";
import { childFailedSubjectRef } from "@/lib/notifications";
import { mcpCancelGoalChild } from "@/server/engine/goal-tools";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { EFFECT_HANDLERS } from "@/server/task-state/effects/routing";
import { deliverChildStatusNotice } from "@/server/engine/child-status-notice";

// The concurrency lane never loads the real model (the runner sets
// SKIP_EMBED_TESTS). save_memory embeds between its project read and its task
// lock, so a cold model load would hold the staged write short of the lock past
// the blocked-wait deadline. It gets a fixed unit vector.
vi.mock("@/server/engine/memory/embedding/embed", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/server/engine/memory/embedding/embed")>();
  const vector = (): number[] => Array.from({ length: 384 }, (_, index) => (index === 0 ? 1 : 0));
  return {
    ...original,
    embed: (texts: string[]) => Promise.resolve(texts.map(() => vector())),
    embedOne: () => Promise.resolve(vector()),
  };
});

/**
 * Project-then-tasks lock order against quota policy.
 *
 * `mutateProjectQuotaPolicy` locks the project `FOR NO KEY UPDATE`, then a page
 * of its tasks `FOR NO KEY UPDATE` (parent-first). A transaction that holds a task row and then
 * waits on the project in a conflicting mode closes a 40P01 cycle with it.
 */

type Settled = PromiseRejectedResult | { status: "fulfilled" };

function failureCode(reason: Error | string): string {
  return reason instanceof Error ? (pgErrorInfo(reason).code ?? reason.message) : reason;
}

/** Fail on any rejected racer, naming its SQLSTATE. */
function rejectFailures(results: readonly Settled[]): void {
  for (const result of results) {
    if (result.status === "rejected") {
      throw new Error(`race failed with ${failureCode(result.reason as Error | string)}`);
    }
  }
}

/** Fail on a deadlock victim; other rejections are the caller's to check. */
function rejectDeadlocks(results: readonly Settled[]): void {
  for (const result of results) {
    if (result.status === "rejected" && failureCode(result.reason as Error | string) === "40P01") {
      throw new Error("race failed with 40P01");
    }
  }
}

const INSTALLATION_LOCK =
  /\bfrom\s+"?account_integrations"?\s[\s\S]*\bfor\s+(update|no key update|share)\b/i;

describePostgres("project-then-tasks lock order", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let quota: PostgresSession;
  let gate: PostgresSession;
  let actor: PostgresSession;
  const actorLog: string[] = [];

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "project-task-order", schema: { kind: "app" } });
    seed = await env.session("seeder");
    quota = await env.session("quota policy writer");
    gate = await env.session("agent row gate");
    actor = await env.session("poll fence actor", {
      onQuery: (query) => {
        actorLog.push(query);
      },
    });
  }, 180_000);

  afterAll(async () => {
    await gate.query("ROLLBACK").catch(() => undefined);
    await env.destroy();
  });

  it.each([
    ["policy", false],
    ["policy", true],
    ["page", false],
    ["page", true],
    ["sources", false],
    ["sources", true],
  ] as const)(
    "%s publication and capture use parent-first locks (capture first: %s)",
    async (kind, captureFirst) => {
      const fixture = await seedProjectFixture(seed);
      const goalId = `z-goal-${ulid()}`;
      const childId = `a-child-${ulid()}`;
      await insertTaskWithBaselineState(seed, fixture, { taskId: goalId, number: 1, slug: "goal" });
      await seed.db.update(tasks).set({ kind: "goal" }).where(eq(tasks.id, goalId));
      await insertTaskWithBaselineState(seed, fixture, {
        taskId: childId,
        number: 2,
        slug: "child",
      });
      await seed.db
        .update(tasks)
        .set({ goalTaskId: goalId, parentTaskId: goalId })
        .where(eq(tasks.id, childId));
      await seed.db.insert(projectQuotaPolicyWork).values({
        projectId: fixture.projectId,
        claimToken: "batch-order",
        claimUntil: new Date(Date.now() + 60_000),
      });
      const [claimed] = await seed.db
        .select()
        .from(projectQuotaPolicyWork)
        .where(eq(projectQuotaPolicyWork.projectId, fixture.projectId));
      if (!claimed) throw new Error("missing quota work");
      const boundary = createTaskEntityMutationBoundary({
        store: new InMemoryTaskEntityStore(),
        publish: () => undefined,
      });
      const capture = () =>
        boundary.settle(
          actor.db.transaction((tx) =>
            boundary.captureCommittedBatchInTransaction(tx, [
              { taskId: childId, sources: ["tasks"] },
              { taskId: goalId, sources: ["tasks.goal_task"] },
            ]),
          ),
          [childId, goalId],
        );
      const publish = () =>
        kind === "policy"
          ? mutateProjectQuotaPolicy(quota.db, fixture.projectId, false, (tx) =>
              tx
                .update(projects)
                .set({ autoResumeOnQuota: false })
                .where(eq(projects.id, fixture.projectId)),
            )
          : kind === "page"
            ? publishProjectQuotaPolicyPage(quota.db, claimed)
            : publishTaskEntitySources(quota.db, [
                { taskId: childId, sources: ["tasks.title"] },
                { taskId: goalId, sources: ["tasks.title"] },
                { taskId: "missing-task", sources: ["tasks.title"] },
              ]);
      const before = await deadlockCount(env, [actor, quota]);
      await gate.query("BEGIN");
      await gate.query("SELECT id FROM tasks WHERE id = $1 FOR SHARE", [childId]);
      const first = captureFirst ? capture() : publish();
      const firstSettled = Promise.allSettled([first]);
      let secondSettled: Promise<(PromiseRejectedResult | { status: "fulfilled" })[]> | undefined;
      try {
        expect(
          await env.waitUntilBlocked(captureFirst ? actor : quota, { operation: first }),
        ).toContain(gate.pid);
        // This probe catches a lexical caller prelock even before a second writer starts.
        expect(
          await nowaitProbe(seed, "SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE NOWAIT", [
            goalId,
          ]),
        ).toBe("locked");
        const second = captureFirst ? publish() : capture();
        secondSettled = Promise.allSettled([second]);
        expect(
          await env.waitUntilBlocked(captureFirst ? quota : actor, { operation: second }),
        ).toContain(captureFirst ? actor.pid : quota.pid);
      } finally {
        await gate.query("ROLLBACK");
        rejectFailures(await firstSettled);
        if (secondSettled) rejectFailures(await secondSettled);
      }
      expect(await deadlockCount(env, [actor, quota])).toBe(before);
    },
  );

  it("orders a collab parent before its lower-id child against closed notice delivery", async () => {
    const fixture = await seedProjectFixture(seed);
    const collabId = `z-collab-${ulid()}`;
    const childId = `a-child-${ulid()}`;
    await insertTaskWithBaselineState(seed, fixture, {
      taskId: collabId,
      number: 1,
      slug: "collab",
    });
    await seed.db.update(tasks).set({ kind: "collab" }).where(eq(tasks.id, collabId));
    await seed.db.insert(agents).values({
      taskId: collabId,
      roleId: fixture.roleId,
      state: "idle",
      wireName: "coordinator",
      agentConfig: { type: "claude", model: "sonnet" },
      worktreePath: `/tmp/${collabId}`,
      branchName: `collab-${collabId}`,
    });
    await insertTaskWithBaselineState(seed, fixture, { taskId: childId, number: 2, slug: "child" });
    await seed.db.update(tasks).set({ parentTaskId: collabId }).where(eq(tasks.id, childId));
    await claimTaskCloseTransition(seed.db, childId, {
      status: "cancelled",
      cause: "user",
      commandId: `closed-notice-order:${childId}`,
      ingress: "browser",
    });
    const [notice] = await childStatusEffects(seed.db, childId);
    if (notice?.status !== "closed" || notice.parentTaskId !== collabId)
      throw new Error("closed notice was not armed");
    const boundary = createTaskEntityMutationBoundary({
      store: new InMemoryTaskEntityStore(),
      publish: () => undefined,
    });

    const before = await deadlockCount(env, [actor, quota]);
    await gate.query("BEGIN");
    await gate.query("SELECT id FROM tasks WHERE id = $1 FOR SHARE", [collabId]);
    const capture = boundary.settle(
      actor.db.transaction((tx) =>
        boundary.captureCommittedBatchInTransaction(tx, [
          { taskId: childId, sources: ["tasks"] },
          { taskId: collabId, sources: ["tasks"] },
        ]),
      ),
      [childId, collabId],
    );
    const captureSettled = Promise.allSettled([capture]);
    let deliverySettled: Promise<Settled[]> | undefined;
    let delivered: Promise<{ outcome: string }> | undefined;
    try {
      expect(await env.waitUntilBlocked(actor, { operation: capture })).toContain(gate.pid);
      // The batch waits on the collab parent without holding its lower-id child.
      expect(
        await nowaitProbe(seed, "SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE NOWAIT", [
          childId,
        ]),
      ).toBe("acquired");
      delivered = deliverChildStatusNotice(
        quota.db,
        notice.effect,
        `closed:${String(notice.discriminator)}`,
      );
      deliverySettled = Promise.allSettled([delivered]);
      expect(await env.waitUntilBlocked(quota, { operation: delivered })).not.toEqual([]);
    } finally {
      await gate.query("ROLLBACK");
      rejectFailures(await captureSettled);
      if (deliverySettled) rejectFailures(await deliverySettled);
    }
    expect(await delivered).toEqual({ outcome: "succeeded" });
    expect(await deadlockCount(env, [actor, quota])).toBe(before);
    const notices = await env.readCommitted<{ child_task_id: string; transition: string }>(
      `SELECT payload->>'childTaskId' AS child_task_id, payload->>'transition' AS transition
        FROM events WHERE task_id = $1 AND event_type = 'ChildTaskTransition'`,
      [collabId],
    );
    expect(notices).toEqual([{ child_task_id: childId, transition: "cancelled" }]);
    expect(
      await env.readCommitted(
        "SELECT ref_id FROM pending_agent_inputs WHERE task_id = $1 AND kind = 'child_status_notice'",
        [collabId],
      ),
    ).toEqual([{ ref_id: notice.refId }]);
  });

  it("locks a reviewed collab before its related goal", async () => {
    const collab = await scaffoldTask(seed.db, {
      withWorker: false,
      taskSlug: `rc-${ulid().toLowerCase()}`,
    });
    const goalId = await createTaskWithLifecycle(seed.db, {
      task: withTaskExecutionPolicy({
        id: `a-goal-${ulid()}`,
        projectId: collab.projectId,
        number: collab.taskNumber + 1,
        kind: "goal",
        workflowId: collab.workflowId,
        slug: `rg-${ulid().toLowerCase()}`,
        title: "Related goal",
        content: "Related to the reviewed collab",
        requirePlanApproval: false,
        createdBy: collab.userId,
      }),
      commandId: `fixture:related-goal:${ulid()}`,
      ingress: "browser",
      receipt: { scope: "project", scopeId: collab.projectId },
    });
    await seed.db
      .update(tasks)
      .set({ kind: "collab", relatedTaskId: goalId })
      .where(eq(tasks.id, collab.taskId));
    const submitted = await seedSubmittedResult(seed.db, collab.taskId, "Collab result");
    const batchLocker = await env.session("collab review batch locker");

    const before = await deadlockCount(env, [actor, batchLocker]);
    await gate.query("BEGIN");
    await gate.query("SELECT id FROM tasks WHERE id = $1 FOR SHARE", [collab.taskId]);
    const review = requestResultChangesAs(actor.db, {
      taskId: collab.taskId,
      resultId: submitted.resultId,
      attemptId: submitted.attemptId,
      actor: { kind: "user", id: collab.userId },
      feedback: "Revise the collab result",
      commandId: `changes-${ulid()}`,
    });
    const reviewSettled = Promise.allSettled([review]);
    let batchSettled: Promise<Settled[]> | undefined;
    try {
      expect(await env.waitUntilBlocked(actor, { operation: review })).toContain(gate.pid);
      // The review waits on the collab without holding its related goal.
      expect(
        await nowaitProbe(seed, "SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE NOWAIT", [
          goalId,
        ]),
      ).toBe("acquired");
      const batch = batchLocker.db.transaction((tx) => lockTaskBatch(tx, [goalId, collab.taskId]));
      batchSettled = Promise.allSettled([batch]);
      expect(await env.waitUntilBlocked(batchLocker, { operation: batch })).not.toEqual([]);
    } finally {
      await gate.query("ROLLBACK");
      rejectFailures(await reviewSettled);
      if (batchSettled) rejectFailures(await batchSettled);
    }
    expect(await deadlockCount(env, [actor, batchLocker])).toBe(before);
    expect(
      await env.readCommitted<{ state: string }>(
        "SELECT state FROM result_attempts WHERE id = $1",
        [submitted.attemptId],
      ),
    ).toEqual([{ state: "changes_requested" }]);
  });

  it("stages a goal-owned collab's memory with the collab before its goal prefix", async () => {
    const f = await seedMemoryStageFixture(seed);
    const goalId = await createTaskWithLifecycle(seed.db, {
      task: withTaskExecutionPolicy({
        id: `a-goal-${ulid()}`,
        projectId: f.scaffold.projectId,
        number: f.scaffold.taskNumber + 1,
        kind: "goal",
        workflowId: f.scaffold.workflowId,
        slug: `mg-${ulid().toLowerCase()}`,
        title: "Owning goal",
        content: "Owns the related collab",
        requirePlanApproval: false,
        createdBy: f.scaffold.userId,
      }),
      commandId: `fixture:memory-goal:${ulid()}`,
      ingress: "browser",
      receipt: { scope: "project", scopeId: f.scaffold.projectId },
    });
    await seed.db
      .update(tasks)
      .set({ kind: "collab", relatedTaskId: goalId })
      .where(eq(tasks.id, f.scaffold.taskId));
    const batchLocker = await env.session("goal-owned collab batch locker");

    const before = await deadlockCount(env, [actor, batchLocker]);
    await gate.query("BEGIN");
    await gate.query("SELECT id FROM tasks WHERE id = $1 FOR SHARE", [f.scaffold.taskId]);
    const staged = stagedWrite(
      actor,
      f,
      "save_memory",
      { description: "Collab fact", content: "Goal-owned collab knowledge", kind: f.kindName },
      { taskKind: "collab" },
    );
    const stagedSettled = Promise.allSettled([staged]);
    let batchSettled: Promise<Settled[]> | undefined;
    try {
      expect(await env.waitUntilBlocked(actor, { operation: staged })).toContain(gate.pid);
      // The staged write waits on the collab without holding its owning goal.
      expect(
        await nowaitProbe(seed, "SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE NOWAIT", [
          goalId,
        ]),
      ).toBe("acquired");
      const batch = batchLocker.db.transaction((tx) =>
        lockTaskBatch(tx, [goalId, f.scaffold.taskId]),
      );
      batchSettled = Promise.allSettled([batch]);
      expect(await env.waitUntilBlocked(batchLocker, { operation: batch })).not.toEqual([]);
    } finally {
      await gate.query("ROLLBACK");
      rejectFailures(await stagedSettled);
      if (batchSettled) rejectFailures(await batchSettled);
    }
    expect(await deadlockCount(env, [actor, batchLocker])).toBe(before);
    const saved = await staged;
    expect(
      await env.readCommitted("SELECT owner_task_id, status FROM memory_stages WHERE id = $1", [
        saved.stageId,
      ]),
    ).toEqual([{ owner_task_id: f.scaffold.taskId, status: "pending" }]);
  });

  it("retains the lexical quota cursor when a selected page member disappears before locking", async () => {
    const fixture = await seedProjectFixture(seed);
    const prefix = ulid();
    const ids: string[] = [];
    for (let index = 0; index < 101; index++) {
      const id =
        index === 100 ? `z-goal-${prefix}` : `a-${prefix}-${String(index).padStart(3, "0")}`;
      await insertTaskWithBaselineState(seed, fixture, { taskId: id, number: index + 1 });
      ids.push(id);
    }
    const goalId = ids[100];
    const cursorId = ids[99];
    if (!goalId || !cursorId) throw new Error("missing page fixtures");
    await seed.db.update(tasks).set({ kind: "goal" }).where(eq(tasks.id, goalId));
    const [beforeGoal] = await seed.db.select().from(tasks).where(eq(tasks.id, goalId));
    await gate.query("BEGIN");
    await gate.query("SELECT id FROM tasks WHERE id = $1 FOR SHARE", [goalId]);
    const run = mutateProjectQuotaPolicy(quota.db, fixture.projectId, false, (tx) =>
      tx
        .update(projects)
        .set({ autoResumeOnQuota: false })
        .where(eq(projects.id, fixture.projectId)),
    );
    const settled = Promise.allSettled([run]);
    try {
      expect(await env.waitUntilBlocked(quota, { operation: run })).toContain(gate.pid);
      await seed.db.delete(tasks).where(eq(tasks.id, cursorId));
    } finally {
      await gate.query("ROLLBACK");
      rejectFailures(await settled);
    }
    const [work] = await seed.db
      .select()
      .from(projectQuotaPolicyWork)
      .where(eq(projectQuotaPolicyWork.projectId, fixture.projectId));
    expect(work?.afterTaskId).toBe(cursorId);
    expect(work?.availableAt).not.toBeNull();
    const [stillLookahead] = await seed.db.select().from(tasks).where(eq(tasks.id, goalId));
    expect(stillLookahead?.cardChangeSeq).toBe(beforeGoal?.cardChangeSeq);
    const [claimed] = await seed.db
      .update(projectQuotaPolicyWork)
      .set({ claimToken: ulid(), claimUntil: new Date(Date.now() + 60_000), availableAt: null })
      .where(eq(projectQuotaPolicyWork.projectId, fixture.projectId))
      .returning();
    if (!claimed) throw new Error("missing quota page");
    await publishProjectQuotaPolicyPage(quota.db, claimed);
    const [published] = await seed.db.select().from(tasks).where(eq(tasks.id, goalId));
    expect(published?.cardChangeSeq).not.toBe(beforeGoal?.cardChangeSeq);
    const [done] = await seed.db
      .select()
      .from(projectQuotaPolicyWork)
      .where(eq(projectQuotaPolicyWork.projectId, fixture.projectId));
    expect(done?.availableAt).toBeNull();
  });

  describe("poll guardrail fence", () => {
    let fixture: ProjectFixture;
    let taskId: string;
    let runtimeId: string;
    let agentId: number;
    let taskState: McpTaskState;

    beforeEach(async () => {
      fixture = await seedProjectFixture(seed);
      taskId = await insertTaskWithBaselineState(seed, fixture, {
        number: 1,
        slug: "poll-quota-race",
      });
      runtimeId = `runtime-${ulid()}`;
      await seed.db.insert(runtimes).values({
        id: runtimeId,
        accountId: fixture.accountId,
        name: runtimeId,
        apiKeyHash: "0".repeat(64),
        status: "connected",
      });
      const resolved = await resolveTaskState(seed.db, taskId);
      if (resolved === null) throw new Error("poll task state missing");
      taskState = toMcpTaskState(resolved);
      const [agent] = await seed.db
        .insert(agents)
        .values({
          taskId,
          runtimeId,
          roleId: fixture.roleId,
          state: "working",
          agentConfig: { type: "claude", model: "sonnet" },
          worktreePath: "/tmp/poll-quota-race",
          branchName: "poll-quota-race",
          wireName: "coordinator",
          executionGeneration: 0,
          sessionId: "poll-session",
          turnIncarnationId: crypto.randomUUID(),
          turnEpoch: 1,
          pid: 4242,
        })
        .returning({ id: agents.id });
      if (!agent) throw new Error("coordinator insert failed");
      agentId = agent.id;
    }, 60_000);

    function session(): ResolvedMcpSession {
      return {
        agentId,
        roleId: fixture.roleId,
        agentWire: "coordinator",
        taskId,
        taskNumber: 1,
        taskWire: `unc://${fixture.projectId}/task/1`,
        projectId: fixture.projectId,
        projectSlug: fixture.projectId,
        projectWire: `project_${fixture.projectId}`,
        accountId: fixture.accountId,
        role: "coordinator",
        isValidator: false,
        agentState: "working",
        agentRuntimeId: runtimeId,
        executionGeneration: 0,
        taskKind: "regular",
        taskOrigin: "ui",
        taskDeliveryCode: "required",
        taskState,
        requirePlanApproval: false,
        validationEffort: "off",
        workflowId: fixture.workflowId,
        solo: true,
        source: "runtime",
        isGoalie: false,
        scopeTaskId: null,
        scopeProjectId: null,
        goalEscalationTaskId: null,
        memoryEnabled: true,
        memoryLinkedProjectAvailable: false,
        invocationScope: {
          runtimeCallId: null,
          mcpSessionId: `mcp-session-${String(agentId)}`,
          credentialNonce: `spawn-${String(agentId)}`,
        },
      };
    }

    async function currentPolicy(): Promise<boolean> {
      const [row] = await env.readCommitted<{ auto: boolean }>(
        "SELECT auto_resume_on_quota AS auto FROM projects WHERE id = $1",
        [fixture.projectId],
      );
      if (!row) throw new Error("project missing");
      return row.auto;
    }

    function flipPolicy(next: boolean, parked?: { entered: () => void; release: Promise<void> }) {
      return mutateProjectQuotaPolicy(quota.db, fixture.projectId, next, async (tx) => {
        await tx
          .update(projects)
          .set({ autoResumeOnQuota: next })
          .where(eq(projects.id, fixture.projectId));
        if (parked) {
          parked.entered();
          await parked.release;
        }
      });
    }

    function poll() {
      const current = session();
      return maybePollLoopNudge(actor.db, current, "read", { ref: current.taskWire });
    }

    async function queuePollInput() {
      const payload = "Committed input that can start a poll guardrail episode.";
      await seed.db.insert(pendingAgentInputs).values({
        id: ulid(),
        taskId,
        targetAgentId: agentId,
        kind: "integration_delivery",
        payload,
        contentHash: createHash("sha256").update(payload).digest("hex"),
      });
    }

    async function expectPollEpisode() {
      expect(
        await seed.db
          .select({
            waitingReason: pollGuardrailEpisodes.waitingReason,
            consecutivePolls: pollGuardrailEpisodes.consecutivePolls,
          })
          .from(pollGuardrailEpisodes)
          .where(
            and(eq(pollGuardrailEpisodes.agentId, agentId), isNull(pollGuardrailEpisodes.endedAt)),
          ),
      ).toEqual([{ waitingReason: "pending_input", consecutivePolls: 1 }]);
    }

    it("finishes a no-work poll without waiting for the quota writer", async () => {
      const next = !(await currentPolicy());
      const entered = barrier();
      const release = barrier();
      actorLog.length = 0;
      const quotaRun = flipPolicy(next, {
        entered: () => {
          entered.release();
        },
        release: release.wait,
      });
      let polling: ReturnType<typeof poll> | undefined;
      try {
        await entered.wait;
        polling = poll();
        await expect(env.waitUntilBlocked(actor, { operation: polling })).rejects.toThrow(
          "operation completed before blocking",
        );
        expect(await polling).toBeNull();
        expect(actorLog.some((query) => /^\s*begin\b/i.test(query))).toBe(false);
        expect(await currentPolicy()).toBe(!next);
        expect(
          await seed.db
            .select({ id: pollGuardrailEpisodes.id })
            .from(pollGuardrailEpisodes)
            .where(eq(pollGuardrailEpisodes.agentId, agentId)),
        ).toEqual([]);
      } finally {
        release.release();
        await Promise.allSettled([quotaRun, polling]);
      }
      await quotaRun;
      expect(await currentPolicy()).toBe(next);
    });

    it("waits on a quota writer's project before taking the task", async () => {
      await queuePollInput();
      const next = !(await currentPolicy());
      const before = await deadlockCount(env, [quota, actor]);
      const entered = barrier();
      const release = barrier();
      actorLog.length = 0;
      // Quota holds the project and the task page and parks inside its body.
      const quotaRun = flipPolicy(next, {
        entered: () => {
          entered.release();
        },
        release: release.wait,
      });
      let polling: ReturnType<typeof poll> | undefined;
      try {
        await entered.wait;
        polling = poll();
        expect(await env.waitUntilBlocked(actor, { operation: polling })).toEqual([quota.pid]);
        // The actor waits on the project; it took no task lock first.
        expect(firstTransaction(actorLog).some((query) => /from "tasks"/i.test(query))).toBe(false);
        expect(
          await env.readCommitted("SELECT id FROM poll_guardrail_episodes WHERE agent_id = $1", [
            agentId,
          ]),
        ).toEqual([]);
      } finally {
        release.release();
        await Promise.allSettled([quotaRun, polling]);
      }
      await Promise.all([quotaRun, polling]);
      await expectPollEpisode();
      expect(firstTransaction(actorLog).at(-1)).toMatch(/^commit/i);
      expect(await deadlockCount(env, [quota, actor])).toBe(before);
      expect(await currentPolicy()).toBe(next);
    });

    it("holds the project through the fence while quota policy queues behind it", async () => {
      await queuePollInput();
      const next = !(await currentPolicy());
      const before = await deadlockCount(env, [quota, actor]);
      actorLog.length = 0;
      // The gate holds the agent row: the fence parks on it after the task.
      await gate.query("BEGIN");
      let gateOpen = true;
      let polling: ReturnType<typeof poll> | undefined;
      let quotaRun: ReturnType<typeof flipPolicy> | undefined;
      try {
        await gate.query("SELECT id FROM agents WHERE id = $1 FOR UPDATE", [agentId]);
        polling = poll();
        expect(await env.waitUntilBlocked(actor, { operation: polling })).toEqual([gate.pid]);
        quotaRun = flipPolicy(next);
        expect(await env.waitUntilBlocked(quota, { operation: quotaRun })).toEqual([actor.pid]);
        await gate.query("ROLLBACK");
        gateOpen = false;
      } finally {
        if (gateOpen) await gate.query("ROLLBACK");
        rejectFailures(await Promise.allSettled([polling, quotaRun]));
      }
      await expectPollEpisode();
      expect(firstTransaction(actorLog).at(-1)).toMatch(/^commit/i);
      expect(await deadlockCount(env, [quota, actor])).toBe(before);
      expect(await currentPolicy()).toBe(next);
    });

    it("locks the project before the session task when coordinator create_task runs under the fence", async () => {
      type Handler = (input: object, extra: object) => Promise<{ isError?: true }>;
      const handlers = new Map<string, Handler>();
      const server = {
        registerTool(name: string, _config: object, handler: Handler) {
          handlers.set(name, handler);
          return {};
        },
        // oxlint-disable-next-line typescript/no-restricted-types -- the fake MCP server narrows SDK callback internals at the registration boundary
      } as unknown as Parameters<typeof registerCoordinatorTools>[0];
      await seed.query(
        `INSERT INTO project_serials (project_id, kind, value) VALUES ($1, 'task', 100)
         ON CONFLICT (project_id, kind) DO UPDATE SET value = GREATEST(project_serials.value, 100)`,
        [fixture.projectId],
      );
      const current = session();
      const runTool: RunTool = async (_name, _input, fn) => okJson((await fn()) as JsonValue);
      const runMutationTool: RunMutationTool = async (name, _input, fn, options) =>
        okJson(
          (await withRuntimeMcpMutationFence(actor.db, current, name, fn, options)) as JsonValue,
        );
      registerCoordinatorTools(server, actor.db, current, runTool, runMutationTool);
      const createTask = handlers.get("create_task");
      if (!createTask) throw new Error("create_task not registered");
      actorLog.length = 0;
      const result = await createTask(
        { slug: "fenced-child", title: "Fenced child", content: "Lock order probe." },
        { requestId: ulid() },
      );
      expect(result.isError).toBeUndefined();
      expectProjectLockBeforeTaskLock(firstTransaction(actorLog));
    });
  });

  describe("provider document application", () => {
    let holder: PostgresSession;
    let writer: PostgresSession;
    let probe: PostgresSession;

    interface ProviderFixture {
      task: ScaffoldResult;
      owner: ScaffoldResult;
      first: SlackIntegrationFixture;
      second: SlackIntegrationFixture;
      proposals: ProviderProposalFixture[];
      resultId: string;
      attemptId: string;
    }

    beforeAll(async () => {
      holder = await env.session("task project holder");
      writer = await env.session("installation writer");
      probe = await env.session("task row probe");
      for (const session of [actor, writer, holder]) {
        await session.query("SET statement_timeout = '20s'");
      }
      setTestDb(seed.db);
    }, 60_000);

    afterAll(async () => {
      setTestDb(null);
      await holder.query("ROLLBACK").catch(() => undefined);
    });

    async function providerFixture(
      input: { crossProject?: boolean; secondInstallation?: boolean; provisioning?: boolean } = {},
    ): Promise<ProviderFixture> {
      const task = await scaffoldTask(seed.db, {
        withWorker: false,
        taskSlug: `po-${ulid().toLowerCase()}`,
      });
      const owner = input.crossProject
        ? await scaffoldTask(seed.db, {
            accountId: task.accountId,
            userId: task.userId,
            withWorker: false,
            taskSlug: `pd-${ulid().toLowerCase()}`,
          })
        : task;
      const first = await seedSlackIntegration(seed.db, owner, {
        integration: { externalWorkspaceId: `T_${ulid()}` },
      });
      const second = input.secondInstallation
        ? await seedSlackIntegration(seed.db, owner, {
            integration: { externalWorkspaceId: `T_${ulid()}` },
          })
        : first;
      const proposals = [await seedProviderProposal(seed.db, task, owner, first, 1)];
      if (input.secondInstallation || input.provisioning) {
        proposals.push(await seedProviderProposal(seed.db, task, owner, second, 2));
      }
      const provisioned = proposals[1];
      if (input.provisioning && provisioned) {
        await seed.db
          .update(documentBindings)
          .set({ state: "provisioning" })
          .where(eq(documentBindings.id, provisioned.bindingId));
      }
      const submitted = await seedSubmittedResult(seed.db, task.taskId, "Apply provider proposals");
      await seed.db.insert(resultItems).values(
        proposals.map((proposal, position) => ({
          id: ulid(),
          projectId: task.projectId,
          attemptId: submitted.attemptId,
          position,
          registeredType: "document_proposal" as const,
          role: "primary" as const,
          title: proposal.proposal.title,
          displayMetadata: { document: proposal.resultRef },
          documentId: proposal.document.id,
          documentProposalId: proposal.proposal.id,
        })),
      );
      return { task, owner, first, second, proposals, ...submitted };
    }

    function preflight(
      f: ProviderFixture,
      options: Parameters<typeof preflightProviderResultDocumentApplication>[2] = {},
    ) {
      return preflightProviderResultDocumentApplication(
        actor.db,
        { taskId: f.task.taskId, resultId: f.resultId, attemptId: f.attemptId },
        options,
      );
    }

    async function agentTarget(f: ProviderFixture) {
      const [owner] = await seed.db
        .select({ cycle: taskStates.cycle, executionGeneration: agents.executionGeneration })
        .from(agents)
        .innerJoin(taskStates, eq(taskStates.taskId, agents.taskId))
        .where(and(eq(agents.id, f.task.coordinator.id), eq(agents.taskId, f.task.taskId)));
      if (!owner) throw new Error("coordinator missing");
      return {
        provider: "slack" as const,
        accountIntegrationId: f.first.integration.id,
        lifecycleRevision: f.first.integration.lifecycleRevision,
        accessRevision: f.first.integration.accessRevision,
        bindingId: f.first.binding.id,
        bindingRevision: f.first.binding.bindingRevision,
        projectId: f.owner.projectId,
        actorAgentId: f.task.coordinator.id,
        taskId: f.task.taskId,
        taskProjectId: f.task.projectId,
        taskCycle: owner.cycle,
        executionGeneration: owner.executionGeneration,
      };
    }

    function disconnect(installation: SlackIntegrationFixture) {
      return disconnectSlackInstallationStorage(writer.db, {
        accountIntegrationId: installation.integration.id,
        accountId: installation.integration.accountId,
        lifecycleRevision: installation.integration.lifecycleRevision,
        accessRevision: installation.integration.accessRevision,
      });
    }

    it("locks a cross-project task's project before the task row", async () => {
      const f = await providerFixture({ crossProject: true });
      const target = await agentTarget(f);
      await holder.query("BEGIN");
      let held = true;
      try {
        await holder.query("SELECT id FROM projects WHERE id = $1 FOR NO KEY UPDATE", [
          f.task.projectId,
        ]);
        const locking = actor.db.transaction((tx) => lockProviderAgentBindingContext(tx, target));
        expect(await env.waitUntilBlocked(actor)).toEqual([holder.pid]);
        // Parked on the task's project, the actor holds no task row yet.
        expect(
          await nowaitProbe(probe, "SELECT id FROM tasks WHERE id = $1 FOR UPDATE NOWAIT", [
            f.task.taskId,
          ]),
        ).toBe("acquired");
        await holder.query("ROLLBACK");
        held = false;
        await expect(locking).resolves.not.toBeNull();
      } finally {
        if (held) await holder.query("ROLLBACK");
      }
    });

    it("locks the actor task before its agent row, so a task-first writer cannot deadlock it", async () => {
      const f = await providerFixture();
      const target = await agentTarget(f);
      await holder.query("BEGIN");
      let held = true;
      try {
        await holder.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE", [f.task.taskId]);
        const locking = actor.db.transaction((tx) => lockProviderAgentBindingContext(tx, target));
        expect(await env.waitUntilBlocked(actor)).toEqual([holder.pid]);
        // Parked on the task, the actor holds no agent row a task-first writer updates next.
        expect(
          await nowaitProbe(probe, "SELECT id FROM agents WHERE id = $1 FOR UPDATE NOWAIT", [
            f.task.coordinator.id,
          ]),
        ).toBe("acquired");
        await holder.query(
          "UPDATE agents SET execution_generation = execution_generation WHERE id = $1",
          [f.task.coordinator.id],
        );
        await holder.query("COMMIT");
        held = false;
        await expect(locking).resolves.not.toBeNull();
      } finally {
        if (held) await holder.query("ROLLBACK");
      }
    });

    it("skips a held cross-project task project without waiting", async () => {
      const f = await providerFixture({ crossProject: true });
      const target = await agentTarget(f);
      await holder.query("BEGIN");
      try {
        await holder.query("SELECT id FROM projects WHERE id = $1 FOR NO KEY UPDATE", [
          f.task.projectId,
        ]);
        const locked = await actor.db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
          return lockProviderAgentBindingContext(tx, target, { skipLocked: true });
        });
        expect(locked).toBeNull();
      } finally {
        await holder.query("ROLLBACK");
      }
    });

    it("waits on a disconnecting installation before locking any project", async () => {
      const f = await providerFixture({ secondInstallation: true });
      // Discovery sorts installations by id; the disconnected one comes second.
      expect(f.first.integration.id < f.second.integration.id).toBe(true);
      const before = await deadlockCount(env, [writer, actor]);
      await gate.query("BEGIN");
      let gateOpen = true;
      try {
        // The writer locks the installation and parks on its binding.
        await gate.query("SELECT id FROM project_integrations WHERE id = $1 FOR UPDATE", [
          f.second.binding.id,
        ]);
        const disconnecting = disconnect(f.second);
        expect(await env.waitUntilBlocked(writer)).toEqual([gate.pid]);
        const planning = preflight(f);
        expect(await env.waitUntilBlocked(actor)).toEqual([writer.pid]);
        await gate.query("ROLLBACK");
        gateOpen = false;
        const results = await Promise.allSettled([disconnecting, planning]);
        rejectDeadlocks(results);
        expect(results[0]).toMatchObject({ status: "fulfilled", value: { retryRequired: true } });
        // The disconnected installation fails preflight; it does not deadlock it.
        expect(results[1]).toMatchObject({
          status: "rejected",
          reason: { message: "provider document application authority is unavailable" },
        });
      } finally {
        if (gateOpen) await gate.query("ROLLBACK");
      }
      expect(await deadlockCount(env, [writer, actor])).toBe(before);
    });

    it("holds both installations while a disconnect queues behind preflight", async () => {
      const f = await providerFixture({ secondInstallation: true });
      const before = await deadlockCount(env, [writer, actor]);
      await gate.query("BEGIN");
      let gateOpen = true;
      try {
        // Preflight takes its provider authorities, then parks on the attempt.
        await gate.query("SELECT id FROM result_attempts WHERE id = $1 FOR UPDATE", [f.attemptId]);
        const planning = preflight(f);
        expect(await env.waitUntilBlocked(actor)).toEqual([gate.pid]);
        const disconnecting = disconnect(f.second);
        expect(await env.waitUntilBlocked(writer)).toEqual([actor.pid]);
        await gate.query("ROLLBACK");
        gateOpen = false;
        const results = await Promise.allSettled([planning, disconnecting]);
        rejectDeadlocks(results);
        const [planned, disconnected] = results;
        if (planned.status !== "fulfilled") throw new Error("preflight failed");
        expect(planned.value.providerTargets).toHaveLength(2);
        expect(disconnected).toMatchObject({ status: "fulfilled", value: { retryRequired: true } });
      } finally {
        if (gateOpen) await gate.query("ROLLBACK");
      }
      expect(await deadlockCount(env, [writer, actor])).toBe(before);
    });

    it("rediscovers a binding that went live after its installation lock", async () => {
      const f = await providerFixture({ provisioning: true });
      const provisioned = f.proposals[1];
      if (!provisioned) throw new Error("provisioning proposal missing");
      await gate.query("BEGIN");
      let gateOpen = true;
      try {
        await gate.query("SELECT id FROM account_integrations WHERE id = $1 FOR UPDATE", [
          f.first.integration.id,
        ]);
        actorLog.length = 0;
        const planning = preflight(f);
        expect(await env.waitUntilBlocked(actor)).toEqual([gate.pid]);
        await seed.db
          .update(documentBindings)
          .set({ state: "live" })
          .where(eq(documentBindings.id, provisioned.bindingId));
        await gate.query("ROLLBACK");
        gateOpen = false;
        const planned = await planning;
        expect(planned.providerTargets).toHaveLength(2);
      } finally {
        if (gateOpen) await gate.query("ROLLBACK");
      }
      const [stale, current] = transactions(actorLog);
      if (!stale || !current) throw new Error("expected a rolled-back attempt and a retry");
      expect(stale.at(-1)).toMatch(/^rollback/i);
      expect(current.at(-1)).toMatch(/^commit/i);
      // The stale attempt locked nothing provider-side after a task row.
      const firstTask = stale.findIndex(isTaskRowLock);
      const late = firstTask < 0 ? [] : stale.slice(firstTask + 1);
      expect(
        late.filter((query) => isProjectRowLock(query) || INSTALLATION_LOCK.test(query)),
      ).toEqual([]);
    });

    it("locks provider projects before the repository merge task lock", async () => {
      const f = await providerFixture();
      actorLog.length = 0;
      // The satisfaction names no receipt, so preflight refuses it after
      // taking its locks. The order up to that point is what this checks.
      await expect(
        preflight(f, {
          repositoryMerge: {
            receiptId: "receipt",
            publicationId: "publication",
            reviewId: "review",
            provider: "github",
            providerPullRequestId: "pr",
            prNumber: 1,
            headBranch: "unc/provider-order/coordinator",
            submittedHeadSha: "a".repeat(40),
            terminalHeadSha: "a".repeat(40),
            mergeCommitSha: "b".repeat(40),
            reviewCommandId: "review-command",
            reviewRequestHash: "c".repeat(64),
          },
        }),
      ).rejects.toThrow();
      const statements = firstTransaction(actorLog);
      expectProjectLockBeforeTaskLock(statements);
      expect(statements.at(-1)).toMatch(/^rollback/i);
    });
  });

  describe("Result submission", () => {
    beforeAll(() => {
      setTestDb(seed.db);
    });

    afterAll(() => {
      setTestDb(null);
    });

    it("holds its task while quota policy waits, without locking the project after it", async () => {
      const task = await scaffoldTask(seed.db, {
        withWorker: false,
        taskSlug: `rs-${ulid().toLowerCase()}`,
      });
      // No repository delivery: the Result carries only the proposal.
      await updateTaskPolicy(seed.db, task.taskId, { deliveryCode: "not_required" });
      const session = buildMcpSession(task, "coordinator");
      const created = await createDocumentProposal(
        seed.db,
        session,
        {
          title: "Submission lock order",
          kind: "general",
          body: "Proposed content.",
          rationale: "Include a same-project document proposal in the Result.",
        },
        documentProposalMutationCommand(session, "create_document", 1),
      );
      const parsed = parseDocumentTaskRefSource(created.result_ref);
      if (parsed?.kind !== "documentProposal") throw new Error("proposal ref missing");
      const [document] = await seed.db
        .select({ id: documents.id })
        .from(documents)
        .where(
          and(eq(documents.projectId, task.projectId), eq(documents.seq, parsed.documentSequence)),
        );
      if (!document) throw new Error("proposed document missing");
      const [project] = await seed.db
        .select({ auto: projects.autoResumeOnQuota })
        .from(projects)
        .where(eq(projects.id, task.projectId));
      if (!project) throw new Error("project missing");
      const next = !project.auto;
      const before = await deadlockCount(env, [quota, actor]);
      await gate.query("BEGIN");
      let gateOpen = true;
      try {
        // The submission takes its task row, then parks on the proposed
        // document while it resolves the included items.
        await gate.query("SELECT id FROM documents WHERE id = $1 FOR UPDATE", [document.id]);
        actorLog.length = 0;
        const submitting = commitResultSubmission(actor.db, {
          taskId: task.taskId,
          projectId: task.projectId,
          coordinatorAgentId: task.coordinator.id,
          executionGeneration: 0,
          expectedCycle: 1,
          request: {
            commandId: `submit-${ulid()}`,
            summary: "Submit with a document proposal.",
            include: [created.result_ref],
          },
          repository: null,
        });
        expect(await env.waitUntilBlocked(actor)).toEqual([gate.pid]);
        // Quota policy takes the project, then waits on the submission's task.
        const quotaRun = mutateProjectQuotaPolicy(quota.db, task.projectId, next, async (tx) => {
          await tx
            .update(projects)
            .set({ autoResumeOnQuota: next })
            .where(eq(projects.id, task.projectId));
        });
        expect(await env.waitUntilBlocked(quota)).toEqual([actor.pid]);
        await gate.query("ROLLBACK");
        gateOpen = false;
        rejectFailures(await Promise.allSettled([submitting, quotaRun]));
      } finally {
        if (gateOpen) await gate.query("ROLLBACK");
      }
      expect(await deadlockCount(env, [quota, actor])).toBe(before);
      const [submission] = transactions(actorLog);
      if (!submission) throw new Error("submission transaction missing");
      expect(submission.at(-1)).toMatch(/^commit/i);
      const firstTask = submission.findIndex(isTaskRowLock);
      expect(firstTask).toBeGreaterThanOrEqual(0);
      expect(submission.slice(firstTask + 1).filter(isProjectRowLock)).toEqual([]);
    });
  });
  it("stages a runtime create while a conflicting project lock is held, without escalating its task fence", async () => {
    const f = await seedMemoryStageFixture(seed);
    await gate.query("BEGIN");
    await gate.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [f.scaffold.projectId]);
    await actor.query("SET statement_timeout='5s'");
    try {
      const saved = await stagedWrite(actor, f, "save_memory", {
        description: "Project independent",
        content: "Reusable task knowledge",
        kind: f.kindName,
      });
      expect(saved.id).toBe(1);
      expect(
        await env.readCommitted("SELECT owner_task_id,status FROM memory_stages WHERE id=$1", [
          saved.stageId,
        ]),
      ).toEqual([{ owner_task_id: f.scaffold.taskId, status: "pending" }]);
      expect(
        await env.readCommitted("SELECT count(*)::int AS count FROM memories WHERE project_id=$1", [
          f.scaffold.projectId,
        ]),
      ).toEqual([{ count: 0 }]);
    } finally {
      await gate.query("ROLLBACK");
      await actor.query("SET statement_timeout=0");
    }
  });
  it("locks a removed document's project before the task when a setup edit revokes it", async () => {
    const host = await scaffoldTask(seed.db, {
      taskNumber: 1,
      taskSlug: "setup-revoke",
      taskStatus: "created",
      withWorker: false,
    });
    const home = await scaffoldTask(seed.db, {
      accountId: host.accountId,
      userId: host.userId,
      taskNumber: 1,
      taskSlug: "document-home",
      withWorker: false,
    });
    const document = await createDocumentAsHuman(
      seed.db,
      { projectId: home.projectId, userId: host.userId },
      {
        placement: "library",
        title: "Cross-project reference",
        kind: GENERAL_DOCUMENT_KIND_NAME,
        body: "# Body",
        rationale: "Setup edit revoke lock order.",
      },
    );
    const caller = (session: PostgresSession) =>
      taskRouter.createCaller({
        db: session.db,
        session: {
          session: {
            id: "setup-revoke-lock-order",
            userId: host.userId,
            expiresAt: new Date(Date.now() + 86_400_000),
            token: "test",
            createdAt: new Date(),
            updatedAt: new Date(),
            activeOrganizationId: host.accountId,
          },
          user: {
            id: host.userId,
            name: host.userId,
            email: `${host.userId}@example.com`,
            emailVerified: true,
            image: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        },
      });
    const edit = (session: PostgresSession, content: string) =>
      caller(session).update({ projectId: host.projectId, taskId: host.taskId, content });
    const active = () =>
      seed.db
        .select({ documentId: taskAttachments.documentId })
        .from(taskAttachments)
        .where(
          and(
            eq(taskAttachments.taskId, host.taskId),
            activeDocumentTaskAttachmentSql(taskAttachments),
          ),
        );
    await edit(seed, `See [Doc](${document.wire})`);
    expect(await active()).toEqual([{ documentId: document.id }]);

    const before = await deadlockCount(env, [actor, gate]);
    await gate.query("BEGIN");
    // A project writer: it holds the document's project, then takes the task.
    await gate.query("SELECT id FROM projects WHERE id = $1 FOR NO KEY UPDATE", [home.projectId]);
    actorLog.length = 0;
    const removing = edit(actor, "See nothing");
    const settled = Promise.allSettled([removing]);
    let gateOpen = true;
    try {
      expect(await env.waitUntilBlocked(actor, { operation: removing })).toEqual([gate.pid]);
      // Parked on the document's project, the edit holds no task row yet.
      expect(
        await nowaitProbe(seed, "SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE NOWAIT", [
          host.taskId,
        ]),
      ).toBe("acquired");
      await gate.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE", [host.taskId]);
      await gate.query("COMMIT");
      gateOpen = false;
    } finally {
      if (gateOpen) await gate.query("ROLLBACK");
    }
    rejectFailures(await settled);
    expect(await deadlockCount(env, [actor, gate])).toBe(before);
    expect(await active()).toEqual([]);
    expectProjectLockBeforeTaskLock(firstTransaction(actorLog));
  });
});

interface GoalFixture {
  fixture: ProjectFixture;
  goalTaskId: string;

  session: ResolvedMcpSession;
}

describePostgres("goal child lock order", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let nextTaskNumber = 1;
  const gateQueries: string[] = [];
  const caseSessions: PostgresSession[] = [];

  async function caseSession(
    name: string,
    options?: Parameters<PostgresTestEnv["session"]>[1],
  ): Promise<PostgresSession> {
    const session = await env.session(name, options);
    caseSessions.push(session);
    return session;
  }

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "goal-child-order", schema: { kind: "app" } });
    seeder = await env.session("goal child seeder", {
      onQuery: (query) => gateQueries.push(query),
    });
    setTestDb(seeder.db);
  }, 180_000);

  afterEach(async () => {
    const sessions = caseSessions.splice(0);
    await runPostgresCleanup([
      () => flushBackgroundWork(),
      () => {
        setTestDb(seeder.db);
      },
      ...sessions.map((session) => () => session.end()),
      async () => {
        if (sessions.length === 0) return;
        expect(
          await env.readCommitted(
            `SELECT application_name FROM pg_stat_activity WHERE application_name IN (${sessions.map((_, index) => `$${String(index + 1)}`).join(", ")})`,
            sessions.map((session) => session.applicationName),
          ),
        ).toEqual([]);
      },
    ]);
  });

  afterAll(async () => {
    await flushBackgroundWork();
    setTestDb(null);
    await env.destroy();
  });

  async function expectChildOwnerUnlocked(childId: string) {
    const probe = await caseSession("child owner prefix probe");
    await probe.query("BEGIN");
    try {
      expect(
        await probe.query("SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE NOWAIT", [childId]),
      ).toEqual([{ id: childId }]);
    } finally {
      await probe.query("ROLLBACK");
    }
  }

  async function createGoal(goalTaskId = ulid(), existing?: ProjectFixture): Promise<GoalFixture> {
    const fixture = existing ?? (await seedProjectFixture(seeder));
    const number = (existing ? 10000 : 0) + nextTaskNumber++;
    await createTaskWithLifecycle(seeder.db, {
      task: withTaskExecutionPolicy({
        ...buildTaskInsert(fixture, { taskId: goalTaskId, number, slug: `goal-${String(number)}` }),
        ...taskCreationPolicy({ product: "code" }),
        kind: "goal",
        requirePlanApproval: false,
      }),
      commandId: `seed-goal-${goalTaskId}`,
      ingress: "scheduler",
      receipt: { scope: "task", scopeId: goalTaskId },
    });
    await seeder.db.transaction(async (tx) => {
      const [state] = await tx
        .select({ lastLifecycleEventId: taskStates.lastLifecycleEventId })
        .from(taskStates)
        .where(eq(taskStates.taskId, goalTaskId))
        .limit(1);
      if (!state?.lastLifecycleEventId) throw new Error("goal lifecycle head missing");
      await appendAndProjectTaskLifecycle(tx, {
        taskId: goalTaskId,
        dedupeKey: `seed-goal-execute-${goalTaskId}`,
        previousLifecycleEventId: state.lastLifecycleEventId,
        source: "system",
        payload: { type: "TaskExecutionStarted", cycle: 1, planId: null },
        lockOwners: () =>
          Promise.resolve({
            currentPlanId: null,
            activePlanValidationRoundId: null,
            currentResultId: null,
            currentResultAttemptId: null,
            activeResultValidationRoundId: null,
            currentRepositoryHead: null,
          }),
      });
    });
    const [agent] = await seeder.db
      .insert(agents)
      .values({
        taskId: goalTaskId,
        roleId: fixture.roleId,
        state: "working",
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: `/tmp/${goalTaskId}`,
        branchName: `goal-${goalTaskId}`,
        wireName: "coordinator",
        executionGeneration: 0,
      })
      .returning({ id: agents.id });
    if (!agent) throw new Error("goalie insert failed");

    await seeder.query(
      "INSERT INTO members (id, organization_id, user_id, role, created_at) VALUES ($1, $2, $3, 'owner', now()) ON CONFLICT DO NOTHING",
      [`member:${goalTaskId}`, fixture.accountId, fixture.userId],
    );
    return {
      fixture,
      goalTaskId,

      session: {
        agentId: agent.id,
        roleId: fixture.roleId,
        agentWire: "coordinator",
        taskId: goalTaskId,
        taskNumber: number,
        taskWire: `task_${String(number)}`,
        projectId: fixture.projectId,
        projectSlug: fixture.projectId,
        projectWire: `project_${fixture.projectId}`,
        accountId: fixture.accountId,
        role: "coordinator",
        isValidator: false,
        agentState: "working",
        agentRuntimeId: null,
        executionGeneration: 0,
        taskKind: "goal",
        taskOrigin: "ui",
        taskDeliveryCode: "required",
        taskState: mcpTaskState("running"),
        requirePlanApproval: false,
        validationEffort: "off",
        workflowId: fixture.workflowId,
        solo: true,
        source: "runtime",
        isGoalie: true,
        scopeTaskId: goalTaskId,
        scopeProjectId: null,
        goalEscalationTaskId: goalTaskId,
        memoryEnabled: false,
        memoryLinkedProjectAvailable: false,
        invocationScope: {
          runtimeCallId: null,
          mcpSessionId: `goal-session-${String(agent.id)}`,
          credentialNonce: `goal-generation-${String(agent.id)}`,
        },
      },
    };
  }

  async function createQueuedChild(goal: GoalFixture): Promise<{ id: string; number: number }> {
    const id = ulid();
    const number = nextTaskNumber++;
    await createTaskWithLifecycle(seeder.db, {
      task: withTaskExecutionPolicy({
        ...buildTaskInsert(goal.fixture, { taskId: id, number }),
        ...taskCreationPolicy({ product: "code", directGoalChild: true }),
        goalTaskId: goal.goalTaskId,
        parentTaskId: goal.goalTaskId,
        relatedTaskId: goal.goalTaskId,
      }),
      commandId: `seed-child-${id}`,
      ingress: "scheduler",
      receipt: { scope: "task", scopeId: id },
    });
    return { id, number };
  }

  it("commits a UUID goal's failed-child cancellation racing its ULID child's closed notice", async () => {
    const goal = await createGoal("f0000000-0000-4000-8000-000000000001");
    const child = await createQueuedChild(goal);
    expect(child.id < goal.goalTaskId).toBe(true);
    await installLegacyTaskStatusPreset(seeder.db, child.id, "running");
    await claimTaskCloseTransition(seeder.db, child.id, {
      status: "failed",
      cause: "agent_exit",
      commandId: `pg-closed-notice-fail:${child.id}`,
      ingress: "scheduler",
    });
    const [notice] = await childStatusEffects(seeder.db, child.id);
    if (notice?.status !== "closed") throw new Error("closed notice was not armed");
    // An existing episode must stay resolved even when the notice reaches
    // delivery after retirement.
    await seeder.db.transaction(async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, goal.goalTaskId))
        .for(TASK_ROW_LOCK);
      await raiseNotification(tx, {
        userId: goal.fixture.userId,
        taskId: goal.goalTaskId,
        category: "goalInput",
        subjectRef: childFailedSubjectRef(child.id),
        title: "Goal child failed",
        body: "Existing failed-child episode",
        url: "/",
      });
    });
    const holder = await caseSession("goal state holder");
    const cancelQueries: string[] = [];
    const notifyQueries: string[] = [];
    const canceller = await caseSession("failed-child canceller", {
      onQuery: (query) => {
        cancelQueries.push(query);
      },
    });
    const notifier = await caseSession("failed-child closed notice", {
      onQuery: (query) => {
        notifyQueries.push(query);
      },
    });

    // Park cancellation after its parent task lock and before its child lock.
    await holder.query("BEGIN");
    await holder.query("SELECT task_id FROM task_states WHERE task_id = $1 FOR UPDATE", [
      goal.goalTaskId,
    ]);
    const cancelled = mcpCancelGoalChild(
      canceller.db,
      goal.session,
      { task_id: formatTaskRef(goal.session.projectSlug, child.number) },
      { commandId: `pg-cancel-notice-race:${child.id}` },
    ).then(
      (value) => ({ status: "committed" as const, value }),
      (error: Error) => ({ status: "aborted" as const, error }),
    );
    let notified:
      | Promise<{ status: "committed"; value: object } | { status: "aborted"; error: Error }>
      | undefined;
    try {
      expect(await env.waitUntilBlocked(canceller)).toContain(holder.pid);
      notified = Promise.resolve(
        EFFECT_HANDLERS.db_repair(notice.effect, { db: notifier.db }),
      ).then(
        (value) => ({ status: "committed" as const, value }),
        (error: Error) => ({ status: "aborted" as const, error }),
      );
      expect(await env.waitUntilBlocked(notifier)).toContain(canceller.pid);
    } finally {
      await holder.query("COMMIT");
    }
    // Both production transactions must commit without a deadlock retry.
    expect(await cancelled).toEqual({
      status: "committed",
      value: { ok: true, taskDbId: child.id },
    });
    expect(await notified).toEqual({ status: "committed", value: { outcome: "succeeded" } });
    for (const queries of [cancelQueries, notifyQueries]) {
      const firstEnd = queries.find((query) => /^(commit|rollback)\b/i.test(query));
      expect(firstEnd).toMatch(/^commit\b/i);
    }
    expect(
      await env.readCommitted(
        "SELECT error_archived_at IS NOT NULL AS retired FROM tasks WHERE id = $1",
        [child.id],
      ),
    ).toEqual([{ retired: true }]);
    expect(
      await env.readCommitted(
        "SELECT result->'childStatusNoticeDropped'->>'reason' AS reason FROM task_effects WHERE id = $1",
        [notice.effect.id],
      ),
    ).toEqual([{ reason: "superseded" }]);
    expect(
      await env.readCommitted(
        "SELECT id FROM pending_agent_inputs WHERE source_child_task_id = $1",
        [child.id],
      ),
    ).toEqual([]);
    expect(
      await env.readCommitted(
        "SELECT id FROM events WHERE task_id = $1 AND event_type = 'ChildTaskTransition'",
        [goal.goalTaskId],
      ),
    ).toEqual([]);
    expect(
      await env.readCommitted("SELECT category, state FROM user_notifications WHERE task_id = $1", [
        goal.goalTaskId,
      ]),
    ).toEqual([{ category: "goalInput", state: "resolved" }]);
  });

  const producers = ["plan", "legacy-review", "result-review", "finding", "question"] as const;
  type Producer = (typeof producers)[number];

  async function prepareProducer(
    kind: Producer,
    goal: GoalFixture,
    child: { id: string; number: number },
    withAsker = false,
  ) {
    await installLegacyTaskStatusPreset(
      seeder.db,
      child.id,
      kind === "plan" ? "planning" : kind.endsWith("review") ? "review" : "running",
    );
    let capturedRef = `goal:${child.id}:escalation`;
    let notificationId: string | undefined;
    let emit: () => Promise<object | string | boolean | number>;
    if (kind === "plan") {
      const planId = ulid();
      await seeder.db
        .update(tasks)
        .set({ requirePlanApproval: true })
        .where(eq(tasks.id, child.id));
      await installExactCurrentPlanSnapshot(seeder.db, {
        taskId: child.id,
        planId,
        content: "Review child Plan",
      });
      capturedRef = `goal-plan-review:${planId}`;
      notificationId = capturedRef;
      const hold = { kind: "submission" as const, planId };
      await seeder.db.transaction((tx) =>
        armGoalChildPlanHold(tx, { childTaskId: child.id, planId, cycle: 1, hold }),
      );
      const [armed] = await seeder.db
        .select({ id: taskEffects.id })
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, child.id),
            eq(taskEffects.originKey, `goal_plan_submit:${planId}`),
          ),
        );
      if (!armed) throw new Error("Plan notice repair missing");
      emit = () =>
        reportGoalPlanReview(seeder.db, {
          effectId: armed.id,
          hold,
          goalTaskId: goal.goalTaskId,
          childTaskId: child.id,
          planId,
        });
    } else if (kind === "result-review") {
      await seeder.db.insert(agents).values({
        taskId: child.id,
        roleId: goal.fixture.roleId,
        state: "unknown",
        wireName: "coordinator",
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: "",
        branchName: "child-review",
      });
      const result = await seedSubmittedGoalChildResult(seeder.db, child.id);
      notificationId = `goal-result-review:${result.attempt_id}`;
      capturedRef = `goal:${child.id}:review:${result.attempt_id}`;
      emit = () =>
        notifyGoalieOfChild(seeder.db, {
          goalTaskId: goal.goalTaskId,
          childTaskId: child.id,
          reason: "review",
          attemptId: result.attempt_id,
        });
    } else if (kind === "legacy-review") {
      capturedRef = `goal:${child.id}:review:legacy`;
      emit = () =>
        notifyGoalieOfChild(seeder.db, {
          goalTaskId: goal.goalTaskId,
          childTaskId: child.id,
          reason: "review",
        });
    } else if (kind === "finding") {
      const validationId = ulid(),
        findingId = ulid(),
        decisionId = ulid();
      await seeder.db.insert(validations).values({
        id: validationId,
        projectId: goal.fixture.projectId,
        taskId: child.id,
        number: 1,
        kind: "result",
        status: "completed",
      });
      await seeder.db.insert(validationFindings).values({
        id: findingId,
        projectId: goal.fixture.projectId,
        validationId,
        position: 0,
        severity: "MAJOR",
        title: "Choose child repair",
        status: "open",
        decisionStatus: "pending",
        decision: null,
        lineageRootFindingId: findingId,
        proposal: "Choose repair",
        decisionOptions: ["Repair now", "Replace child"],
      });
      await seeder.db.insert(findingDecisions).values({
        id: decisionId,
        findingId,
        projectId: goal.fixture.projectId,
        seq: 1,
        decision: "needs_decision",
        actorKind: "coordinator",
        actorAgentId: goal.session.agentId,
      });
      await seeder.db.insert(ownerNotificationIntents).values({
        id: ulid(),
        projectId: goal.fixture.projectId,
        taskId: child.id,
        findingId,
        decisionId,
        payload: {
          projectId: goal.fixture.projectId,
          taskId: child.id,
          findingId,
          decisionId,
          decision: "needs_decision",
          actorAgentId: goal.session.agentId,
        },
      });
      capturedRef = `finding-decision:${decisionId}`;
      notificationId = capturedRef;
      emit = () => flushGoalieOwnerNotificationIntents(seeder.db, { taskId: child.id });
    } else {
      const [asker] = withAsker
        ? await seeder.db
            .insert(agents)
            .values({
              taskId: child.id,
              roleId: goal.fixture.roleId,
              state: "working",
              wireName: "coordinator",
              agentConfig: { type: "claude", model: "sonnet" },
              worktreePath: "",
              branchName: "question-asker",
            })
            .returning({ id: agents.id })
        : [];
      const [question] = await seeder.db
        .insert(todos)
        .values({
          id: ulid(),
          taskId: child.id,
          seq: 1,
          kind: "question",
          createdByAgentId: asker?.id ?? null,
          content: "What should the child do?",
          targetType: "user",
          targetUserId: goal.fixture.userId,
          targetUser: "user_joe",
        })
        .returning();
      if (!question) throw new Error("source question missing");
      capturedRef = `goal-child-question:${question.id}`;
      emit = () => mirrorChildQuestionToGoalie(seeder.db, question);
    }
    return {
      capturedRef,
      emit,
      captured: () =>
        deliverOrQueueToAgent(seeder.db, {
          taskId: goal.goalTaskId,
          targetAgentId: goal.session.agentId,
          kind: "goal_child_notice",
          sourceChildTaskId: child.id,
          refId: capturedRef,
          notificationId,
          payload: `Captured ${capturedRef}`,
          interruptAfterInput: false,
          forceQueue: true,
          assessmentIntent: "preserve",
        }),
    };
  }

  for (const kind of producers) {
    for (const order of ["retire-first", "notify-first"] as const) {
      it(`${kind}: ${order}, replay cannot leave pending retired-child work`, async () => {
        const goal = await createGoal();
        const child = await createQueuedChild(goal);
        const producer = await prepareProducer(kind, goal, child);
        if (order === "notify-first") {
          await producer.emit();
          await producer.emit();
          expect(
            await env.readCommitted(
              "SELECT kind FROM pending_agent_inputs WHERE source_child_task_id=$1",
              [child.id],
            ),
          ).toEqual([{ kind: "goal_child_notice" }]);
          if (kind === "question") {
            expect(
              await env.readCommitted(
                "SELECT completed FROM todos WHERE task_id=$1 AND kind='question'",
                [goal.goalTaskId],
              ),
            ).toEqual([{ completed: false }]);
          }
        }
        await mcpCancelGoalChild(
          seeder.db,
          goal.session,
          { task_id: formatTaskRef(goal.session.projectSlug, child.number) },
          { commandId: `matrix-retire:${child.id}` },
        );
        // Replaying the producer and a callback captured before retirement both
        // reach the source predicate; neither may recreate actionable work.
        await producer.emit();
        if (kind !== "question") await producer.captured();
        expect(
          await env.readCommitted(
            "SELECT id FROM pending_agent_inputs WHERE source_child_task_id=$1",
            [child.id],
          ),
        ).toEqual([]);
        expect(
          await env.readCommitted(
            "SELECT id FROM todos WHERE task_id=$1 AND kind='question' AND completed=false",
            [goal.goalTaskId],
          ),
        ).toEqual([]);
        expect(
          await env.readCommitted(
            "SELECT id FROM user_notifications WHERE task_id=$1 AND state='pending' AND category='goalInput'",
            [goal.goalTaskId],
          ),
        ).toEqual([]);
      });
    }
  }

  it("child retirement cancels an admitted runtime copy and suppresses its transcript exactly once", async () => {
    const goal = await createGoal();
    const child = await createQueuedChild(goal);
    const producer = await prepareProducer("legacy-review", goal, child);
    await producer.emit();
    const { runtimeId } = await createTestRuntime(seeder.db, {
      accountId: goal.fixture.accountId,
    });
    await seeder.db.update(agents).set({ runtimeId }).where(eq(agents.id, goal.session.agentId));
    const attempt = crypto.randomUUID();
    const incarnation = crypto.randomUUID();
    await seeder.query(
      "UPDATE pending_agent_inputs SET dispatch_claimed_at=now(),delivery_attempt_id=$2,sent_spawn_incarnation_id=$3 WHERE source_child_task_id=$1",
      [child.id, attempt, incarnation],
    );
    await mcpCancelGoalChild(
      seeder.db,
      goal.session,
      {
        task_id: formatTaskRef(goal.session.projectSlug, child.number),
      },
      { commandId: `claimed-retire:${child.id}` },
    );
    await producer.emit();
    expect(
      await seeder.query("SELECT id FROM pending_agent_inputs WHERE source_child_task_id=$1", [
        child.id,
      ]),
    ).toEqual([]);
    expect(
      await seeder.query(
        "SELECT delivery_attempt_id,spawn_incarnation_id FROM pending_input_cancellations WHERE delivery_attempt_id=$1",
        [attempt],
      ),
    ).toEqual([{ delivery_attempt_id: attempt, spawn_incarnation_id: incarnation }]);
    expect(
      await seeder.query(
        "SELECT payload->>'status' AS status FROM events WHERE task_id=$1 AND event_type='SystemInputSuppressed'",
        [goal.goalTaskId],
      ),
    ).toEqual([{ status: "cancellation_unconfirmed" }]);
  });

  it("measures source gate SQL without changing deterministic pins", async () => {
    for (const kind of ["plan", "legacy-review", "result-review", "finding", "question"] as const) {
      const goal = await createGoal();
      const child = await createQueuedChild(goal);
      const producer = await prepareProducer(kind, goal, child);
      const counts = () => ({
        statements: gateQueries.length,
        transactions: gateQueries.filter((q) => /^begin\b/i.test(q)).length,
      });
      gateQueries.length = 0;
      await producer.emit();
      const admission = counts();
      gateQueries.length = 0;
      await mcpCancelGoalChild(
        seeder.db,
        goal.session,
        {
          task_id: formatTaskRef(goal.session.projectSlug, child.number),
        },
        { commandId: `measure-retire:${child.id}` },
      );
      const retirement = counts();
      gateQueries.length = 0;
      await producer.emit();
      const replay = counts();
      console.info("GOAL_CHILD_INPUT_SQL", JSON.stringify({ kind, admission, retirement, replay }));
    }
    const goal = await createGoal();
    const child = await createQueuedChild(goal);
    await installLegacyTaskStatusPreset(seeder.db, child.id, "running");
    gateQueries.length = 0;
    await claimTaskCloseTransition(seeder.db, child.id, {
      status: "cancelled",
      cause: "user",
      commandId: `measure-terminal:${child.id}`,
      ingress: "browser",
    });
    console.info(
      "GOAL_CHILD_EMPTY_TERMINAL_SQL",
      JSON.stringify({
        statements: gateQueries.length,
        transactions: gateQueries.filter((q) => /^begin\b/i.test(q)).length,
      }),
    );
  });

  it("completing only the source question refuses a delayed mirror without retiring the child", async () => {
    const goal = await createGoal();
    const child = await createQueuedChild(goal);
    const producer = await prepareProducer("question", goal, child);
    await seeder.db
      .update(todos)
      .set({ completed: true, completedAt: new Date() })
      .where(eq(todos.taskId, child.id));
    expect(await producer.emit()).toBe(false);
    expect(
      await env.readCommitted("SELECT id FROM todos WHERE task_id=$1", [goal.goalTaskId]),
    ).toEqual([]);
  });

  it("ordinary child terminal transition holds the goal before admission without deadlocking", async () => {
    const goal = await createGoal("f0000000-0000-4000-8000-000000000002");
    const child = await createQueuedChild(goal);
    await installLegacyTaskStatusPreset(seeder.db, child.id, "running");
    const holder = await caseSession("ordinary terminal holder");
    const closer = await caseSession("ordinary terminal closer");
    const notifier = await caseSession("ordinary terminal notifier");
    await holder.query("BEGIN");
    await holder.query("SELECT task_id FROM task_states WHERE task_id=$1 FOR UPDATE", [
      goal.goalTaskId,
    ]);
    const closed = claimTaskCloseTransition(closer.db, child.id, {
      status: "cancelled",
      cause: "user",
      commandId: `ordinary-terminal:${child.id}`,
      ingress: "browser",
    }).then(
      (value) => ({ value }),
      (error: Error) => ({ error }),
    );
    let admitted:
      | Promise<{ value: Awaited<ReturnType<typeof deliverOrQueueToAgent>> } | { error: Error }>
      | undefined;
    try {
      expect(await env.waitUntilBlocked(closer)).toContain(holder.pid);
      await expectChildOwnerUnlocked(child.id);
      admitted = deliverOrQueueToAgent(notifier.db, {
        taskId: goal.goalTaskId,
        targetAgentId: goal.session.agentId,
        kind: "goal_child_notice",
        sourceChildTaskId: child.id,
        refId: `goal:${child.id}:escalation`,
        payload: "Escalation",
        interruptAfterInput: false,
        forceQueue: true,
      }).then(
        (value) => ({ value }),
        (error: Error) => ({ error }),
      );
      expect(await env.waitUntilBlocked(notifier)).toContain(closer.pid);
    } finally {
      await holder.query("COMMIT");
    }
    expect(await closed).toHaveProperty("value.id", child.id);
    expect(await admitted).toHaveProperty("value.outcome", "dropped");
    expect(
      await env.readCommitted("SELECT id FROM pending_agent_inputs WHERE source_child_task_id=$1", [
        child.id,
      ]),
    ).toEqual([]);
  });

  it("coordinator SpawnFailed holds the parent before its child and goal-side admission", async () => {
    const goal = await createGoal("f0000000-0000-4000-8000-000000000003");
    const child = await createQueuedChild(goal);
    await installLegacyTaskStatusPreset(seeder.db, child.id, "running");
    const { runtimeId } = await createTestRuntime(seeder.db, {
      accountId: goal.fixture.accountId,
    });
    const connectionId = crypto.randomUUID();
    const streamEpoch = crypto.randomUUID();
    const spawnIncarnationId = crypto.randomUUID();
    await seeder.db
      .update(runtimes)
      .set({ status: "connected", activeConnectionId: connectionId, activeConnectionSeq: 1 })
      .where(eq(runtimes.id, runtimeId));
    await setRuntimeStateStream(seeder.db, runtimeId, { epoch: streamEpoch, sequence: 0 });
    await seeder.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, child.id));
    const [agent] = await seeder.db
      .insert(agents)
      .values({
        taskId: child.id,
        roleId: goal.fixture.roleId,
        state: "working",
        wireName: "coordinator",
        runtimeId,
        turnIncarnationId: spawnIncarnationId,
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: "",
        branchName: "child",
      })
      .returning();
    if (!agent) throw new Error("child coordinator missing");
    await seedAgentLifecycleProjection(seeder.db, agent.id);
    const holder = await caseSession("SpawnFailed parent holder");
    const actor = await caseSession("SpawnFailed actor");
    const notifier = await caseSession("SpawnFailed admission");
    await holder.query("BEGIN");
    await holder.query("SELECT task_id FROM task_states WHERE task_id=$1 FOR UPDATE", [
      goal.goalTaskId,
    ]);
    setTestDb(actor.db);
    const failed = handleRuntimeSignal(
      {
        type: "SpawnFailed",
        streamEpoch,
        stateSequence: 1,
        agentId: String(agent.id),
        executionGeneration: 0,
        spawnIncarnationId,
        error: "coordinator could not start",
      },
      testSignalContext({
        runtimeId,
        connectionId,
        signalId: crypto.randomUUID(),
        sessionAuthority: sessionAuthority(runtimeId, connectionId, 1),
      }),
    ).then(
      (value) => ({ value }),
      (error: Error) => ({ error }),
    );
    let admitted:
      | Promise<{ value: Awaited<ReturnType<typeof deliverOrQueueToAgent>> } | { error: Error }>
      | undefined;
    try {
      expect(await env.waitUntilBlocked(actor)).toContain(holder.pid);
      await expectChildOwnerUnlocked(child.id);
      admitted = deliverOrQueueToAgent(notifier.db, {
        taskId: goal.goalTaskId,
        targetAgentId: goal.session.agentId,
        kind: "goal_child_notice",
        sourceChildTaskId: child.id,
        refId: `goal:${child.id}:escalation`,
        payload: "captured escalation",
        interruptAfterInput: false,
        forceQueue: true,
      }).then(
        (value) => ({ value }),
        (error: Error) => ({ error }),
      );
      expect(await env.waitUntilBlocked(notifier)).toContain(actor.pid);
    } finally {
      await holder.query("COMMIT");
    }
    expect(await failed).not.toHaveProperty("error");
    expect(await admitted).toHaveProperty("value.outcome", "dropped");
    expect(
      await seeder.query("SELECT phase,outcome FROM task_states WHERE task_id=$1", [child.id]),
    ).toEqual([{ phase: "closed", outcome: "error" }]);
    setTestDb(seeder.db);
    // The lost coordinator's terminal transaction armed the goalie's closed notice.
    const [closed] = await childStatusEffects(seeder.db, child.id);
    if (closed?.status !== "closed") throw new Error("closed notice was not armed");
    expect(closed.parentTaskId).toBe(goal.goalTaskId);
    expect(await EFFECT_HANDLERS.db_repair(closed.effect, { db: seeder.db })).toMatchObject({
      outcome: "succeeded",
    });
    const [input] = await env.readCommitted<{ payload: string }>(
      "SELECT payload FROM pending_agent_inputs WHERE task_id=$1 AND kind='child_status_notice'",
      [goal.goalTaskId],
    );
    expect(input?.payload).toMatch(
      new RegExp(`^failed unc://\\S+/task/${String(child.number)}\\nRead the child`),
    );
    expect(
      await env.readCommitted(
        "SELECT payload->>'transition' AS transition FROM events WHERE task_id=$1 AND event_type='ChildTaskTransition'",
        [goal.goalTaskId],
      ),
    ).toEqual([{ transition: "failed" }]);
  });

  for (const browser of [true, false]) {
    it(`non-goal ${browser ? "browser" : "local"} dismissal preserves its SQL baseline`, async () => {
      const f = await scaffoldTask(seeder.db, { taskStatus: "running", withWorker: false });
      const id = ulid();
      await seeder.db.insert(todos).values({
        id,
        taskId: f.taskId,
        seq: 1,
        kind: "question",
        content: "Dismiss?",
        targetType: "user",
        targetUser: "user_testuser",
        targetUserId: f.userId,
      });
      const queries: string[] = [];
      const actor = await caseSession("non-goal dismissal", { onQuery: (q) => queries.push(q) });
      const command = {
        commandId: `dismiss:${id}`,
        action: {
          kind: "dismiss_question" as const,
          ownerKind: "todo" as const,
          ownerId: id,
          expectedRevision: 1,
        },
      };
      if (browser)
        await runBrowserQuestionAction(
          actor.db,
          { taskId: f.taskId, todoSeq: 1, command },
          (guard) =>
            dismissQuestionAsUser(actor.db, {
              taskId: f.taskId,
              todoSeq: 1,
              message: "Dismiss",
              userWire: "user",
              userId: f.userId,
              browserAction: { ...guard, command },
            }),
        );
      else
        await dismissQuestionAsUser(actor.db, {
          taskId: f.taskId,
          todoSeq: 1,
          message: "Dismiss",
          userWire: "user",
          userId: f.userId,
        });
      console.info(
        "CI9_NONGOAL_DISMISS",
        JSON.stringify({
          browser,
          statements: queries.length,
          transactions: queries.filter((q) => /^begin\b/i.test(q)).length,
        }),
      );
      // Plain dismissal prose requires no citation-target discovery or revalidation.
      // Local dismissal resolves the sequence; the browser guard carries the exact todo id.
      expect(queries.length).toBe(browser ? 23 : 18);
      expect(await env.readCommitted("select completed from todos where id = $1", [id])).toEqual([
        { completed: true },
      ]);
    });
  }

  async function registeredAnswer(
    actor: PostgresSession,
    session: ResolvedMcpSession,
    seq: number,
    answer: string,
  ) {
    return registeredCall(actor, session, "answer_question", { id: seq, answer });
  }

  const registeredTokens = new WeakMap<ResolvedMcpSession, string>();
  async function registeredCall(
    actor: PostgresSession,
    session: ResolvedMcpSession,
    name: string,
    args: object,
    requestId = 1,
  ) {
    const token =
      registeredTokens.get(session) ??
      (await signMcpJwt(
        {
          sub: session.agentWire,
          task: formatTaskSessionClaimForTest(session.taskNumber),
          projectId: session.projectId,
          role: "coordinator",
          executionGeneration: session.executionGeneration,
        },
        getMcpJwtSecret(),
      ));
    registeredTokens.set(session, token);
    setTestDb(actor.db);
    try {
      const response = await handleMcpRequest(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: `Bearer ${token}`,
            "mcp-protocol-version": "2024-11-05",
            ...(name === "answer_question" ? { "x-unc-client": "todos" } : {}),
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: requestId,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        }),
      );
      expect(response.status).toBe(200);
      // eslint-disable-next-line @typescript-eslint/no-restricted-types -- JSON-RPC boundary response shape.
      return (await response.json()) as {
        result?: { isError?: boolean; content: { type: string; text: string }[] };
        error?: { message: string };
      };
    } finally {
      setTestDb(seeder.db);
    }
  }

  it("enclosed cancel_task refuses target child ownership without a receipt", async () => {
    const goal = await createGoal();
    const child = await createQueuedChild(goal);
    const [task] = await seeder.db.select().from(tasks).where(eq(tasks.id, child.id));
    if (!task) throw new Error("child missing");
    await seeder.db.transaction(async (tx) => {
      await lockTaskOwner(tx, undefined, child.id, "no_key_update");
      // eslint-disable-next-line @typescript-eslint/no-restricted-types -- Runtime mutation tools expose their open fence through the AppDb query surface.
      const enclosed = tx as unknown as AppDb;
      await expect(
        cancelCreatedTask(enclosed, {
          task,
          projectId: task.projectId,
          agentId: goal.session.agentId,
        }),
      ).rejects.toThrow("parent acquisition must precede child ownership");
    });
  });

  for (const name of ["cancel_task", "cancel_child"] as const) {
    for (const canvasFirst of [true, false]) {
      it(`registered ${name} commits against a ${canvasFirst ? "Canvas-first" : "cancellation-first"} writer without retries`, async () => {
        const goal = await createGoal();
        const child = await createQueuedChild(goal);
        const actor = await caseSession(`Canvas race ${name}`);
        const writer = await caseSession(`Canvas writer ${name}`);
        const gate = await caseSession(`Cancellation child gate ${name}`);
        const actorTrace = instrumentPostgresPool(actor.db.$client);
        const writerTrace = instrumentPostgresPool(writer.db.$client);
        actorTrace.start();
        writerTrace.start();
        const ref = formatTaskRef(goal.session.projectSlug, child.number);
        const args = name === "cancel_task" ? { task_id: ref } : { ref };
        const canvasSql = "SELECT pg_advisory_xact_lock(hashtextextended($1::text, $2::bigint))";
        await writer.query("BEGIN");
        if (canvasFirst) {
          await writer.query(canvasSql, [child.id, 0x43414e56]);
        } else {
          await gate.query("BEGIN");
          await gate.query("SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE", [child.id]);
        }
        const cancelled = registeredCall(actor, goal.session, name, args);
        const settled = Promise.allSettled([cancelled]);
        let canvasWait: ReturnType<PostgresSession["query"]> | undefined;
        try {
          expect(await env.waitUntilBlocked(actor)).toContain(canvasFirst ? writer.pid : gate.pid);
          if (!canvasFirst) {
            canvasWait = writer.query(canvasSql, [child.id, 0x43414e56]);
            void canvasWait.catch(() => undefined);
            expect(await env.waitUntilBlocked(writer)).toContain(actor.pid);
            await gate.query("COMMIT");
            await canvasWait;
          }
          // Canvas publication owns its advisory before the goal/child task-row prefix.
          await lockGoalChildParentRows(writer.db, {
            goalTaskId: goal.goalTaskId,
            goalieAgentId: null,
          });
          await writer.query("UPDATE tasks SET title = 'Canvas writer committed' WHERE id = $1", [
            child.id,
          ]);
          await writer.query("COMMIT");
          const response = await cancelled;
          expect(response.error).toBeUndefined();
          expect(response.result?.isError, response.result?.content[0]?.text).not.toBe(true);
          const replay = await registeredCall(actor, goal.session, name, args);
          expect(replay.error).toBeUndefined();
          expect(replay.result?.isError, replay.result?.content[0]?.text).not.toBe(true);
          // Include aborted attempts, savepoints and postcommit work, not only the final commit.
          for (const trace of [actorTrace, writerTrace]) {
            expect(trace.queries.filter((q) => q.error)).toEqual([]);
            expect(trace.queries.filter((q) => q.kind === "rollback")).toEqual([]);
          }
          expect(
            await env.readCommitted("SELECT phase,outcome FROM task_states WHERE task_id=$1", [
              child.id,
            ]),
          ).toEqual([{ phase: "closed", outcome: "abandoned" }]);
          expect(
            await env.readCommitted("SELECT title FROM tasks WHERE id=$1", [child.id]),
          ).toEqual([{ title: "Canvas writer committed" }]);
          expect(
            await env.readCommitted(
              "SELECT count(*)::int AS count FROM events WHERE task_id=$1 AND event_type='TaskCancelled'",
              [child.id],
            ),
          ).toEqual([{ count: 1 }]);
        } finally {
          await gate.query("ROLLBACK").catch(() => undefined);
          await writer.query("ROLLBACK").catch(() => undefined);
          await settled;
          await canvasWait?.catch(() => undefined);
          actorTrace.restore();
          writerTrace.restore();
        }
      });
    }
  }

  it("registered collab cancel_child takes its linked child's Canvas lock before the parent", async () => {
    const { parent, child, session } = await scaffoldCollabChildAdmission(seeder.db);
    const actor = await caseSession("collab cancel_child");
    const writer = await caseSession("collab child Canvas holder");
    const ref = formatTaskRef(child.projectSlug, child.taskNumber);
    await writer.query("BEGIN");
    await writer.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, $2::bigint))", [
      child.taskId,
      0x43414e56,
    ]);
    const cancelled = registeredCall(actor, session, "cancel_child", { ref });
    const settled = Promise.allSettled([cancelled]);
    try {
      expect(await env.waitUntilBlocked(actor, { operation: cancelled })).toEqual([writer.pid]);
      for (const id of [parent.taskId, child.taskId])
        expect(
          await nowaitProbe(seeder, "SELECT id FROM tasks WHERE id=$1 FOR UPDATE NOWAIT", [id]),
          id,
        ).toBe("acquired");
      await writer.query("COMMIT");
      const response = await cancelled;
      expect(response.error).toBeUndefined();
      expect(response.result?.isError, response.result?.content[0]?.text).not.toBe(true);
      expect(
        await env.readCommitted("SELECT phase,outcome FROM task_states WHERE task_id=$1", [
          child.taskId,
        ]),
      ).toEqual([{ phase: "closed", outcome: "abandoned" }]);
    } finally {
      await writer.query("ROLLBACK").catch(() => undefined);
      await settled;
    }
  });

  /** A submitted Result whose document proposal is bound to a provider installation. */
  async function submittedProviderResult(child: ScaffoldResult) {
    const slack = await seedSlackIntegration(seeder.db, child, {
      integration: { externalWorkspaceId: `T_${ulid()}` },
    });
    const proposal = await seedProviderProposal(seeder.db, child, child, slack, 1);
    const submitted = await seedSubmittedResult(seeder.db, child.taskId, "Review me");
    await seeder.db.insert(resultItems).values({
      id: ulid(),
      projectId: child.projectId,
      attemptId: submitted.attemptId,
      position: 0,
      registeredType: "document_proposal",
      role: "primary",
      title: proposal.proposal.title,
      displayMetadata: { document: proposal.resultRef },
      documentId: proposal.document.id,
      documentProposalId: proposal.proposal.id,
    });
    const [row] = await seeder.db
      .select({ resultNumber: taskResults.number, attemptNumber: resultAttempts.attemptNumber })
      .from(resultAttempts)
      .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
      .where(eq(resultAttempts.id, submitted.attemptId));
    if (!row) throw new Error("Result attempt fixture missing");
    return {
      ref: formatResultAttemptRef(child.projectSlug, row.resultNumber, row.attemptNumber),
      installationId: slack.integration.id,
    };
  }

  async function citedCollabDocument(parent: ScaffoldResult) {
    const home = await scaffoldTask(seeder.db, {
      accountId: parent.accountId,
      userId: parent.userId,
      withWorker: false,
      taskNumber: nextTaskNumber++,
      taskSlug: "cited-home",
    });
    const human = { projectId: home.projectId, userId: home.userId };
    const cited = await createDocumentAsHuman(seeder.db, human, {
      placement: "library",
      title: "Cited",
      kind: GENERAL_DOCUMENT_KIND_NAME,
      body: "# Cited",
      rationale: "Cited by the collab.",
    });
    await grantDocumentAttachmentAsHuman(seeder.db, human, {
      documentId: cited.id,
      taskId: parent.taskId,
      role: "reference",
      agentAccess: "edit",
    });
    return {
      projectId: home.projectId,
      documentId: cited.id,
      citation: `See ${cited.resultRef.replace(/-\d+$/, "")}`,
    };
  }

  it.each(["create_child", "ask_child", "request_changes"])(
    "registered collab %s locks a cited document's project before its task owners",
    async (name) => {
      let parent: ScaffoldResult;
      let session: ResolvedMcpSession;
      let destination: { projectId: string; taskId: string | null };
      let childScaffold: ScaffoldResult | null = null;
      if (name === "create_child") {
        const handoff = await scaffoldDevTaskHandoff(seeder.db);
        // The child's start is not under test; its runtime is a stub.
        vi.spyOn(routedTaskStart, "startRoutedTask").mockResolvedValue("waiting");
        parent = handoff.source;
        session = buildMcpSession(handoff.source, "coordinator", {
          taskKind: "collab",
          childParent: "collab",
          scopeTaskId: handoff.source.taskId,
        });
        destination = { projectId: handoff.target.projectId, taskId: null };
      } else {
        const f = await scaffoldCollabChildAdmission(seeder.db);
        parent = f.parent;
        session = f.session;
        destination = { projectId: f.child.projectId, taskId: f.child.taskId };
        childScaffold = f.child;
      }
      const cited = await citedCollabDocument(parent);
      const [child] = await seeder.db
        .select({ number: tasks.number, slug: projects.slug })
        .from(tasks)
        .innerJoin(projects, eq(projects.id, tasks.projectId))
        .where(eq(tasks.projectId, destination.projectId))
        .limit(1);
      if (!child) throw new Error("destination project fixture missing");
      const providerResult =
        name === "request_changes" && childScaffold
          ? await submittedProviderResult(childScaffold)
          : null;
      const args =
        name === "create_child"
          ? {
              title: "Cited child",
              assignment: cited.citation,
              workflow: "W",
              project: child.slug,
              product: "other",
            }
          : name === "ask_child"
            ? { ref: formatTaskRef(child.slug, child.number), content: cited.citation }
            : { ref: providerResult?.ref, assignment: cited.citation };
      const actor = await caseSession(`collab ${name} citation`);
      const holder = await caseSession("cited project holder");
      const bindingHolder = await caseSession("provider installation holder");
      const before = await deadlockCount(env, [actor, holder, bindingHolder]);
      const holdCitedProject = async () => {
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM projects WHERE id=$1 FOR NO KEY UPDATE", [
          cited.projectId,
        ]);
      };
      if (providerResult) {
        await bindingHolder.query("BEGIN");
        await bindingHolder.query("SELECT id FROM account_integrations WHERE id=$1 FOR UPDATE", [
          providerResult.installationId,
        ]);
      } else await holdCitedProject();
      const called = registeredCall(actor, session, name, args);
      const settled = Promise.allSettled([called]);
      try {
        if (providerResult) {
          // Binding authority first: parked on it, the actor holds no cited project or task.
          expect(await env.waitUntilBlocked(actor, { operation: called })).toEqual([
            bindingHolder.pid,
          ]);
          for (const [table, id] of [
            ["projects", cited.projectId],
            ["tasks", parent.taskId],
            ["tasks", destination.taskId ?? ""],
          ] as const)
            expect(
              await nowaitProbe(
                seeder,
                `SELECT id FROM ${table} WHERE id=$1 FOR NO KEY UPDATE NOWAIT`,
                [id],
              ),
              `${table}:${id}`,
            ).toBe("acquired");
          await holdCitedProject();
          await bindingHolder.query("COMMIT");
        }
        expect(await env.waitUntilBlocked(actor, { operation: called })).toEqual([holder.pid]);
        for (const id of [parent.taskId, destination.taskId].filter((id) => id !== null))
          expect(
            await nowaitProbe(seeder, "SELECT id FROM tasks WHERE id=$1 FOR UPDATE NOWAIT", [id]),
            id,
          ).toBe("acquired");
        // A project writer that then takes the collab's task must not close a cycle.
        await holder.query("SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE", [parent.taskId]);
        await holder.query("COMMIT");
        const response = await called;
        expect(response.error).toBeUndefined();
        expect(response.result?.isError, response.result?.content[0]?.text).not.toBe(true);
      } finally {
        await bindingHolder.query("ROLLBACK").catch(() => undefined);
        await holder.query("ROLLBACK").catch(() => undefined);
        await settled;
        vi.restoreAllMocks();
      }
      expect(await deadlockCount(env, [actor, holder, bindingHolder])).toBe(before);
      expect(
        await env.readCommitted(
          "SELECT a.document_id, a.agent_access FROM task_attachments a JOIN tasks t ON t.id = a.task_id WHERE t.project_id=$1",
          [destination.projectId],
        ),
      ).toEqual([{ document_id: cited.documentId, agent_access: "edit" }]);
    },
  );

  /** A child executing an approved Plan whose submitted Result is under a live validation round. */
  async function reviewedChildUnderValidation(child: ScaffoldResult) {
    const planId = ulid();
    await installExactCurrentPlanSnapshot(seeder.db, {
      taskId: child.taskId,
      planId,
      content: "Original plan",
      approvalStatus: "approved",
    });
    await releaseApprovedPlan(seeder.db, { taskId: child.taskId });
    await updateTaskPolicy(seeder.db, child.taskId, {
      deliveryCode: "not_required",
      resultRequirement: "required",
    });
    const submitted = await commitResultSubmission(seeder.db, {
      taskId: child.taskId,
      projectId: child.projectId,
      coordinatorAgentId: child.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: { commandId: ulid(), summary: "Reviewed evidence", include: [] },
      repository: null,
    });
    const topology = await createValidatorTopology(seeder.db, child, { count: 1 });
    const validator = topology.validators[0];
    if (!validator) throw new Error("validator fixture missing");
    const round = await seedValidationRound(seeder.db, child, {
      target: {
        targetKind: "result",
        resultId: submitted.resultId,
        attemptId: submitted.attemptId,
      },
      passes: [
        {
          kind: "result",
          status: "running",
          requestedRoleId: validator.roleId,
          requestedRoleSlug: validator.roleName,
          purpose: "fresh",
          isReverification: false,
          requesterKind: "system",
          validatorAgentId: validator.agent.id,
        },
      ],
    });
    return { planId, roundId: round.roundId };
  }

  it.each([
    ["goalie", "ask_child"],
    ["goalie", "browser Replan"],
    ["collab", "ask_child"],
    ["collab", "browser Replan"],
  ] as const)(
    "registered %s ask_child(return_to_planning) racing a browser Replan of its child: the first queued (%s) applies alone",
    async (parentKind, first) => {
      let parent: ScaffoldResult;
      let child: ScaffoldResult;
      let session: ResolvedMcpSession;
      let content = "Rework the Plan around the new API.";
      if (parentKind === "goalie") {
        parent = await scaffoldTask(seeder.db, {
          withWorker: false,
          taskNumber: nextTaskNumber++,
          taskSlug: "replan-goal",
        });
        await updateTaskPolicy(seeder.db, parent.taskId, { kind: "goal" });
        child = await scaffoldTask(seeder.db, {
          accountId: parent.accountId,
          userId: parent.userId,
          withWorker: false,
          taskNumber: nextTaskNumber++,
          taskSlug: "replan-goal-child",
          taskStatus: "planning",
          coordinatorState: "idle",
        });
        await updateTaskPolicy(seeder.db, child.taskId, {
          projectId: parent.projectId,
          goalTaskId: parent.taskId,
          parentTaskId: parent.taskId,
          relatedTaskId: parent.taskId,
        });
        child.projectId = parent.projectId;
        child.projectSlug = parent.projectSlug;
        session = buildMcpSession(parent, "coordinator", {
          taskKind: "goal",
          isGoalie: true,
          scopeTaskId: parent.taskId,
        });
      } else {
        const f = await scaffoldCollabChildAdmission(seeder.db, false, true);
        parent = f.parent;
        child = f.child;
        session = f.session;
        // The cited document's owner joins the collab's ordered owner batch.
        content = `${(await citedCollabDocument(parent)).citation} and rework the Plan.`;
      }
      const { planId, roundId } = await reviewedChildUnderValidation(child);
      const actor = await caseSession(`${parentKind} ask_child replan`);
      const browser = await caseSession(`${parentKind} browser replan`);
      const holder = await caseSession(`${parentKind} child holder`);
      const before = await deadlockCount(env, [actor, browser, holder]);
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM tasks WHERE id=$1 FOR UPDATE", [child.taskId]);
      const ask = () =>
        registeredCall(actor, session, "ask_child", {
          ref: formatTaskRef(child.projectSlug, child.taskNumber),
          content,
          return_to_planning: true,
        });
      const replan = () =>
        requestTaskReplanning(browser.db, {
          taskId: child.taskId,
          projectId: child.projectId,
          planId,
          userId: child.userId,
          commandId: ulid(),
          instructions: "Replace the reviewed Plan",
        });
      let asked: ReturnType<typeof ask> | undefined;
      let replanned: ReturnType<typeof replan> | undefined;
      const pending: Promise<object>[] = [];
      try {
        // The first contender queues on the child's task row before the second starts.
        if (first === "ask_child") {
          asked = ask();
          pending.push(asked);
          void Promise.allSettled([asked]);
          expect(await env.waitUntilBlocked(actor, { operation: asked })).toEqual([holder.pid]);
          replanned = replan();
        } else {
          replanned = replan();
          pending.push(replanned);
          void Promise.allSettled([replanned]);
          expect(await env.waitUntilBlocked(browser, { operation: replanned })).toEqual([
            holder.pid,
          ]);
          asked = ask();
        }
        pending.push(first === "ask_child" ? replanned : asked);
        void Promise.allSettled(pending);
        await env.waitUntilBlockedBy([actor, browser], holder);
      } finally {
        await holder.query("COMMIT");
        await Promise.allSettled(pending);
      }
      const askApplied = first === "ask_child";
      const askResponse = await asked;
      expect(askResponse.error).toBeUndefined();
      if (askApplied) {
        expect(askResponse.result?.isError, askResponse.result?.content[0]?.text).not.toBe(true);
        await expect(replanned).rejects.toThrow(/The executing Plan changed|no longer the current/);
      } else {
        await expect(replanned).resolves.toMatchObject({ ok: true });
        expect(askResponse.result?.isError).toBe(true);
        expect(askResponse.result?.content[0]?.text).toBe(
          `error: ${formatAskChildReplanPhaseRefusal("plan")}`,
        );
      }
      expect(await deadlockCount(env, [actor, browser, holder])).toBe(before);
      expect(
        await env.readCommitted<{ source: string }>(
          "SELECT source FROM events WHERE task_id=$1 AND event_type='TaskReplanningRequested'",
          [child.taskId],
        ),
      ).toEqual([{ source: askApplied ? "agent" : "user" }]);
      expect(
        await env.readCommitted<{ count: string }>(
          "SELECT count(*)::text AS count FROM todos WHERE task_id=$1 AND kind='question'",
          [child.taskId],
        ),
      ).toEqual([{ count: askApplied ? "1" : "0" }]);
      expect(
        await env.readCommitted("SELECT status FROM validation_rounds WHERE id=$1", [roundId]),
      ).toEqual([{ status: "cancelled" }]);
      expect(
        await env.readCommitted("SELECT phase FROM task_states WHERE task_id=$1", [child.taskId]),
      ).toEqual([{ phase: "plan" }]);
    },
  );

  async function scaffoldSameProjectCollabCreator() {
    const collab = await scaffoldTask(seeder.db, { withWorker: false });
    await updateTaskPolicy(seeder.db, collab.taskId, {
      kind: "collab",
      deliveryCode: "not_required",
    });
    const creator = await scaffoldTask(seeder.db, {
      accountId: collab.accountId,
      userId: collab.userId,
      withWorker: false,
      taskNumber: 90,
      coordinatorState: "working",
    });
    await updateTaskPolicy(seeder.db, creator.taskId, {
      projectId: collab.projectId,
      workflowId: collab.workflowId,
      userManaged: true,
    });
    await seeder.db
      .update(tasks)
      .set({ parentTaskId: collab.taskId })
      .where(eq(tasks.id, creator.taskId));
    const session = {
      ...buildMcpSession(creator, "coordinator"),
      projectId: collab.projectId,
      projectSlug: collab.projectSlug,
    };
    return { collab, creator, session };
  }

  /**
   * A collab whose only non-closed descendant is a started draft of its
   * completed child: the draft is owned but blocks nothing, so the collab may
   * close until that draft's own `create_task` adds a setup draft.
   */
  async function scaffoldStartedDraftCreator() {
    const collab = await scaffoldTask(seeder.db, { withWorker: false });
    await updateTaskPolicy(seeder.db, collab.taskId, {
      kind: "collab",
      deliveryCode: "not_required",
    });
    const child = await scaffoldTask(seeder.db, {
      accountId: collab.accountId,
      userId: collab.userId,
      withWorker: false,
      taskNumber: 89,
      taskStatus: "completed",
    });
    await updateTaskPolicy(seeder.db, child.taskId, {
      projectId: collab.projectId,
      workflowId: collab.workflowId,
    });
    await seeder.db
      .update(tasks)
      .set({ parentTaskId: collab.taskId })
      .where(eq(tasks.id, child.taskId));
    const draft = await scaffoldTask(seeder.db, {
      accountId: collab.accountId,
      userId: collab.userId,
      withWorker: false,
      taskNumber: 90,
      coordinatorState: "working",
    });
    await updateTaskPolicy(seeder.db, draft.taskId, {
      projectId: collab.projectId,
      workflowId: collab.workflowId,
    });
    await seeder.query(
      `UPDATE tasks SET related_task_id=$2, creation_command_scope='task',
         creation_command_scope_id=$2, creation_command_id=$3 WHERE id=$1`,
      [draft.taskId, child.taskId, `mcp:create_task:${ulid()}`],
    );
    await seeder.query(
      "UPDATE events SET source='agent' WHERE task_id=$1 AND event_type='TaskCreated'",
      [draft.taskId],
    );
    const session = {
      ...buildMcpSession(draft, "coordinator"),
      projectId: collab.projectId,
      projectSlug: collab.projectSlug,
    };
    return { collab, session };
  }

  const draftArgs = (slug: string) => ({ slug, title: `Draft ${slug}`, content: "Spun off." });

  it("create_task waits on its collab owner and refuses once a closer commits it closed", async () => {
    const { collab, session } = await scaffoldSameProjectCollabCreator();
    const actor = await caseSession("collab draft create_task");
    const closer = await caseSession("collab closer");
    await closer.query("BEGIN");
    await closer.query("SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE", [collab.taskId]);
    const created = registeredCall(actor, session, "create_task", draftArgs("after-close"));
    const settled = Promise.allSettled([created]);
    try {
      expect(await env.waitUntilBlocked(actor, { operation: created })).toEqual([closer.pid]);
      await closer.query(
        "UPDATE task_states SET phase='closed', outcome='success', closure_cause='user', finished_at=now() WHERE task_id=$1",
        [collab.taskId],
      );
      await closer.query("COMMIT");
      const response = await created;
      expect(response.result?.isError).toBe(true);
      expect(response.result?.content[0]?.text).toContain("owning task is closed");
      expect(await env.readCommitted("SELECT id FROM tasks WHERE slug='after-close'", [])).toEqual(
        [],
      );
    } finally {
      await closer.query("ROLLBACK").catch(() => undefined);
      await settled;
    }
  });

  it("member close waits on an in-flight create_task and refuses its committed draft", async () => {
    const { collab, session } = await scaffoldStartedDraftCreator();
    expect(await loadGoalCompletionBlockers(seeder.db, collab.projectId, collab.taskId)).toEqual(
      [],
    );
    const actor = await caseSession("collab draft create_task");
    const closer = await caseSession("collab member close");
    const gate = await caseSession("task serial gate");
    await seeder.query(
      `INSERT INTO project_serials (project_id, kind, value) VALUES ($1, 'task', 100)
       ON CONFLICT (project_id, kind) DO UPDATE SET value = GREATEST(project_serials.value, 100)`,
      [collab.projectId],
    );
    await gate.query("BEGIN");
    // A registered call first commits its poll observation, which locks the session
    // task, so a gate there parks that, not the fence. The number allocation
    // follows the owner locks: park create_task there.
    await gate.query(
      "SELECT 1 FROM project_serials WHERE project_id=$1 AND kind='task' FOR UPDATE",
      [collab.projectId],
    );
    const created = registeredCall(actor, session, "create_task", draftArgs("before-close"));
    let closing: ReturnType<typeof closeConversationAsMember> | undefined;
    const settled = Promise.allSettled([created]);
    try {
      expect(await env.waitUntilBlocked(actor, { operation: created })).toEqual([gate.pid]);
      closing = closeConversationAsMember(closer.db, {
        projectId: collab.projectId,
        taskId: collab.taskId,
        userId: collab.userId,
        commandId: `close-${ulid()}`,
        action: { kind: "close_conversation", ownerKind: "task", ownerId: null },
      });
      const closeSettled = Promise.allSettled([closing]);
      expect(await env.waitUntilBlocked(closer, { operation: closing })).toContain(actor.pid);
      await gate.query("COMMIT");
      const response = await created;
      expect(response.result?.isError, response.result?.content[0]?.text).not.toBe(true);
      const [closeResult] = await closeSettled;
      expect(closeResult.status).toBe("rejected");
      const drafts = await env.readCommitted<{ phase: string; number: number }>(
        "SELECT s.phase, t.number FROM tasks t JOIN task_states s ON s.task_id=t.id WHERE t.slug='before-close'",
        [],
      );
      expect(drafts.map((draft) => draft.phase)).toEqual(["setup"]);
      const draftRef = formatTaskRef(collab.projectSlug, drafts[0]?.number ?? 0);
      // The refusal names the draft and the tools that clear it.
      expect(closeResult.status === "rejected" && String(closeResult.reason)).toContain(
        `Untriaged created tasks: ${draftRef}. The collab coordinator folds each into a child (create_child, then cancel_task), cancels it (cancel_task), or hands it to the backlog (promote_task_to_backlog).`,
      );
    } finally {
      await gate.query("ROLLBACK").catch(() => undefined);
      await settled;
      await closing?.catch(() => undefined);
    }
  });

  it("a goal-owned collab draft and its child lock their shared owners in one order", async () => {
    const goal = await scaffoldTask(seeder.db, { withWorker: false, coordinatorState: "working" });
    await updateTaskPolicy(seeder.db, goal.taskId, { kind: "goal" });
    const member = async (number: number, set: Partial<typeof tasks.$inferInsert>) => {
      const s = await scaffoldTask(seeder.db, {
        accountId: goal.accountId,
        userId: goal.userId,
        withWorker: false,
        taskNumber: number,
        coordinatorState: "working",
      });
      await updateTaskPolicy(seeder.db, s.taskId, {
        projectId: goal.projectId,
        workflowId: goal.workflowId,
      });
      await seeder.db.update(tasks).set(set).where(eq(tasks.id, s.taskId));
      return s;
    };
    const child = await member(80, { parentTaskId: goal.taskId, goalTaskId: goal.taskId });
    // A started collab draft of the goal child: a root collab the goal owns.
    const collab = await member(81, {
      kind: "collab",
      relatedTaskId: child.taskId,
      creationCommandScope: "task",
      creationCommandScopeId: child.taskId,
      creationCommandId: `mcp:create_task:${ulid()}`,
    });
    await seeder.query(
      "UPDATE events SET source='agent' WHERE task_id=$1 AND event_type='TaskCreated'",
      [collab.taskId],
    );
    const grandchild = await member(82, { parentTaskId: collab.taskId });
    await seeder.query(
      `INSERT INTO project_serials (project_id, kind, value) VALUES ($1, 'task', 100)
       ON CONFLICT (project_id, kind) DO UPDATE SET value = GREATEST(project_serials.value, 100)`,
      [goal.projectId],
    );
    const sessionOf = (s: typeof goal) => ({
      ...buildMcpSession(s, "coordinator"),
      projectId: goal.projectId,
      projectSlug: goal.projectSlug,
    });
    const collabActor = await caseSession("collab draft create_task");
    const childActor = await caseSession("collab child create_task");
    const gate = await caseSession("goal row gate");
    const before = await deadlockCount(env, [collabActor, childActor]);
    await gate.query("BEGIN");
    await gate.query("SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE", [goal.taskId]);
    const fromCollab = registeredCall(
      collabActor,
      sessionOf(collab),
      "create_task",
      draftArgs("from-collab"),
    );
    const settled = [Promise.allSettled([fromCollab])];
    try {
      expect(await env.waitUntilBlocked(collabActor, { operation: fromCollab })).toEqual([
        gate.pid,
      ]);
      // The root collab sorts before its owning goal: the creator holds itself first.
      expect(
        await nowaitProbe(seeder, "SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE NOWAIT", [
          collab.taskId,
        ]),
      ).toBe("locked");
      const fromChild = registeredCall(
        childActor,
        sessionOf(grandchild),
        "create_task",
        draftArgs("from-collab-child"),
      );
      settled.push(Promise.allSettled([fromChild]));
      expect(await env.waitUntilBlocked(childActor, { operation: fromChild })).toEqual([
        collabActor.pid,
      ]);
      await gate.query("COMMIT");
      for (const response of await Promise.all([fromCollab, fromChild]))
        expect(response.result?.isError, response.result?.content[0]?.text).not.toBe(true);
      expect(await deadlockCount(env, [collabActor, childActor])).toBe(before);
    } finally {
      await gate.query("ROLLBACK").catch(() => undefined);
      await Promise.all(settled);
    }
  });

  it("goal notice admission for a collab draft never waits on the draft its creation locks first", async () => {
    const goal = await scaffoldTask(seeder.db, { withWorker: false, coordinatorState: "working" });
    await updateTaskPolicy(seeder.db, goal.taskId, { kind: "goal" });
    const child = await scaffoldTask(seeder.db, {
      accountId: goal.accountId,
      userId: goal.userId,
      withWorker: false,
      taskNumber: 83,
    });
    await updateTaskPolicy(seeder.db, child.taskId, {
      projectId: goal.projectId,
      workflowId: goal.workflowId,
    });
    await seeder.db
      .update(tasks)
      .set({ parentTaskId: goal.taskId, goalTaskId: goal.taskId })
      .where(eq(tasks.id, child.taskId));
    const draftOf = (number: number, kind: "regular" | "collab") =>
      insertCreatedDraft(seeder.db, {
        projectId: goal.projectId,
        creatorTaskId: child.taskId,
        userId: goal.userId,
        number,
        kind,
      });
    const collabDraft = await draftOf(84, "collab");
    const regularDraft = await draftOf(85, "regular");
    for (const draft of [collabDraft, regularDraft])
      await notifyOwnerOfDescendantTask(seeder.db, {
        ownerTaskId: goal.taskId,
        creatorTaskId: child.taskId,
        newTaskId: draft,
      });
    const notices = await seeder.db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.taskId, goal.taskId));
    const noticeFor = (draft: string) => {
      const notice = notices.find((row) => row.refId === `goal:descendant-task:${draft}`);
      if (!notice) throw new Error(`notice for ${draft} missing`);
      return notice;
    };
    const actor = await caseSession("goal notice admission");
    const gate = await caseSession("draft creation holder");
    // Admission holds the recipient goal, then checks the draft under lock.
    const admit = (draft: string) =>
      actor.db.transaction(async (tx) => {
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, goal.taskId))
          .for(TASK_ROW_LOCK);
        return draftNoticeIsCurrent(tx, noticeFor(draft), { lockChild: true });
      });
    for (const draft of [collabDraft, regularDraft]) {
      await gate.query("BEGIN");
      await gate.query("SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE", [draft]);
      const admitted = admit(draft);
      const settled = Promise.allSettled([admitted]);
      try {
        if (draft === collabDraft) {
          // A root collab precedes its goal: creation from it holds it first, so
          // admission must not wait on it while holding the goal.
          expect(await admitted).toBe(true);
        } else {
          // A regular draft follows its goal: admission may wait on it.
          expect(await env.waitUntilBlocked(actor, { operation: admitted })).toEqual([gate.pid]);
          await gate.query("COMMIT");
          expect(await admitted).toBe(true);
        }
      } finally {
        await gate.query("ROLLBACK").catch(() => undefined);
        await settled;
      }
    }
  });

  it("quota publication queues behind a create_task waiting on its collab owner without deadlock", async () => {
    const { collab, session } = await scaffoldSameProjectCollabCreator();
    const actor = await caseSession("collab draft create_task");
    const quota = await caseSession("collab project quota writer");
    const gate = await caseSession("collab owner gate");
    const before = await deadlockCount(env, [actor, quota]);
    await gate.query("BEGIN");
    await gate.query("SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE", [collab.taskId]);
    const created = registeredCall(actor, session, "create_task", draftArgs("under-quota"));
    const settled = Promise.allSettled([created]);
    let flipping: ReturnType<typeof mutateProjectQuotaPolicy> | undefined;
    try {
      expect(await env.waitUntilBlocked(actor, { operation: created })).toEqual([gate.pid]);
      flipping = mutateProjectQuotaPolicy(quota.db, collab.projectId, true, (tx) =>
        tx
          .update(projects)
          .set({ autoResumeOnQuota: true })
          .where(eq(projects.id, collab.projectId)),
      );
      expect(await env.waitUntilBlocked(quota, { operation: flipping })).toContain(actor.pid);
      await gate.query("COMMIT");
      const response = await created;
      expect(response.result?.isError, response.result?.content[0]?.text).not.toBe(true);
      await flipping;
      expect(await deadlockCount(env, [actor, quota])).toBe(before);
    } finally {
      await gate.query("ROLLBACK").catch(() => undefined);
      await settled;
      await flipping?.catch(() => undefined);
    }
  });

  it("registered promotion waits on quota's project before taking its goal and resets the local base", async () => {
    const goal = await createGoal();
    const child = await createQueuedChild(goal);
    const remote = await attachTestRemote(seeder, goal.fixture);
    await updateTaskPolicy(seeder.db, goal.goalTaskId, {
      deliveryCode: "required",
      remoteId: remote.id,
      baseBranch: "trunk",
    });
    await updateTaskPolicy(seeder.db, child.id, {
      deliveryCode: "required",
      remoteId: remote.id,
      baseBranch: "goal-" + goal.goalTaskId,
    });
    const actor = await caseSession("registered promotion");
    const writer = await caseSession("quota before promotion");
    const gate = await caseSession("quota gate");
    await gate.query("BEGIN");
    await gate.query("SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE", [child.id]);
    const [current] = await seeder.db
      .select()
      .from(projects)
      .where(eq(projects.id, goal.fixture.projectId));
    const next = !current?.autoResumeOnQuota;
    const save = mutateProjectQuotaPolicy(writer.db, goal.fixture.projectId, next, (tx) =>
      tx
        .update(projects)
        .set({ autoResumeOnQuota: next })
        .where(eq(projects.id, goal.fixture.projectId)),
    );
    let promoted: ReturnType<typeof registeredCall> | undefined;
    try {
      expect(await env.waitUntilBlocked(writer, { operation: save })).toContain(gate.pid);
      promoted = registeredCall(actor, goal.session, "promote_task_to_backlog", {
        task_id: formatTaskRef(goal.session.projectSlug, child.number),
      });
      expect(await env.waitUntilBlocked(actor, { operation: promoted })).toContain(writer.pid);
      const [waiting] = await seeder.query<{ query: string }>(
        "SELECT query FROM pg_stat_activity WHERE pid=$1",
        [actor.pid],
      );
      expect(waiting?.query).toMatch(/projects/i);
    } finally {
      await gate.query("ROLLBACK");
      await Promise.allSettled([save, promoted]);
    }
    await save;
    const response = await promoted;
    expect(response.error).toBeUndefined();
    expect(response.result?.isError, response.result?.content[0]?.text).not.toBe(true);
    const [row] = await seeder.db.select().from(tasks).where(eq(tasks.id, child.id));
    expect(row).toMatchObject({
      remoteId: remote.id,
      baseBranch: "trunk",
      goalTaskId: null,
      parentTaskId: null,
    });
  });

  it("selects the linked repository and fences registered collab branch edits by revision", async () => {
    const { source, target } = await scaffoldDevTaskHandoff(seeder.db);
    const actor = await caseSession("linked repository");
    const session = buildMcpSession(source, "coordinator", {
      taskKind: "collab",
      childParent: "collab",
      scopeTaskId: source.taskId,
    });
    const remote = await attachTestRemote(seeder, target, "linked");
    await seeder.db.transaction((tx) => setDefaultProjectRemote(tx, remote));
    await seedPinnedGithubCredential(seeder.db, target.accountId, [remote]);
    await seeder.query("DELETE FROM secrets WHERE scope_id=$1", [target.projectId]);
    for (const branch of [undefined, "main"]) {
      const title = branch ?? "Implicit";
      const result = await registeredCall(
        actor,
        session,
        "create_child",
        {
          title,
          assignment: "Implement child",
          workflow: "W",
          project: target.projectSlug,
          branch,
        },
        branch ? 2 : 1,
      );
      expect(result.result?.isError, result.result?.content[0]?.text).not.toBe(true);
      const [child] = await seeder.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.title, title), eq(tasks.projectId, target.projectId)));
      if (!child) throw new Error("Missing child");
      expect(child).toMatchObject({ remoteId: remote.id, baseBranch: branch ?? "trunk" });
      const args = {
        task_id: formatTaskRef(target.projectSlug, child.number),
        branch: "release/next",
        expected_card_change_seq: child.cardChangeSeq,
      };
      const response = await registeredCall(actor, session, "update_child", args);
      expect(response.result?.isError, response.result?.content[0]?.text).not.toBe(true);
      const stale = await registeredCall(actor, session, "update_child", {
        ...args,
        branch: "stale",
      });
      expect(stale.result?.isError ?? Boolean(stale.error)).toBe(true);
      const [saved] = await seeder.db.select().from(tasks).where(eq(tasks.id, child.id));
      expect(saved).toMatchObject({ remoteId: remote.id, baseBranch: "release/next" });
    }
  });

  it("goalie promotion of a collab draft takes the draft before its goal, as quota publication does", async () => {
    const goal = await createGoal();
    const creator = await createQueuedChild(goal);
    await attachTestRemote(seeder, goal.fixture);
    const number = nextTaskNumber++;
    const draft = await insertCreatedDraft(seeder.db, {
      projectId: goal.fixture.projectId,
      creatorTaskId: creator.id,
      userId: goal.fixture.userId,
      number,
      kind: "collab",
    });
    const actor = await caseSession("goalie collab draft promotion");
    const publisher = await caseSession("draft-then-goal batch holder");
    const before = await deadlockCount(env, [actor, publisher]);
    // Quota publication's `lockTaskBatch` order: the root collab draft, then its goal.
    await publisher.query("BEGIN");
    await publisher.query("SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE", [draft]);
    const promoted = registeredCall(actor, goal.session, "promote_task_to_backlog", {
      task_id: formatTaskRef(goal.session.projectSlug, number),
    });
    const settled = Promise.allSettled([promoted]);
    try {
      expect(await env.waitUntilBlocked(actor, { operation: promoted })).toEqual([publisher.pid]);
      // Promotion waits on the draft without holding the goal.
      expect(
        await nowaitProbe(seeder, "SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE NOWAIT", [
          goal.goalTaskId,
        ]),
      ).toBe("acquired");
      await publisher.query("SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE", [
        goal.goalTaskId,
      ]);
      await publisher.query("COMMIT");
      const response = await promoted;
      expect(response.error).toBeUndefined();
      expect(response.result?.isError, response.result?.content[0]?.text).not.toBe(true);
      expect(await deadlockCount(env, [actor, publisher])).toBe(before);
      expect(
        await env.readCommitted(
          "SELECT promoted_to_backlog_at IS NOT NULL AS promoted FROM tasks WHERE id=$1",
          [draft],
        ),
      ).toEqual([{ promoted: true }]);
    } finally {
      await publisher.query("ROLLBACK").catch(() => undefined);
      await settled;
    }
  });

  it("a linked collab draft's cascade locks the draft before its later-sorting admission parent", async () => {
    const { parent, child } = await scaffoldCollabChildAdmission(seeder.db);
    // Both are root collabs; a lower ULID sorts the draft before its owning collab.
    const draft = await insertCreatedDraft(seeder.db, {
      projectId: child.projectId,
      creatorTaskId: child.taskId,
      userId: parent.userId,
      number: 972,
      kind: "collab",
      id: `00${ulid().slice(2)}`,
    });
    expect(draft < parent.taskId).toBe(true);
    const actor = await caseSession("linked collab cascade");
    const creator = await caseSession("draft create_task owner prelock");
    const before = await deadlockCount(env, [actor, creator]);
    // `lockDraftOwnerCandidates` from the started draft: the draft, then its collab.
    await creator.query("BEGIN");
    await creator.query("SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE", [draft]);
    const cascading = cascadeGoalTerminal(actor.db, { id: parent.taskId }, null, "cancelled");
    const settled = Promise.allSettled([cascading]);
    try {
      expect(await env.waitUntilBlocked(actor, { operation: cascading })).toEqual([creator.pid]);
      // The cascade waits on the draft without holding the admission parent.
      expect(
        await nowaitProbe(seeder, "SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE NOWAIT", [
          parent.taskId,
        ]),
      ).toBe("acquired");
      await creator.query("SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE", [parent.taskId]);
      await creator.query("COMMIT");
      await cascading;
      expect(await deadlockCount(env, [actor, creator])).toBe(before);
      expect(
        await env.readCommitted("SELECT phase FROM task_states WHERE task_id=$1", [draft]),
      ).toEqual([{ phase: "closed" }]);
    } finally {
      await creator.query("ROLLBACK").catch(() => undefined);
      await settled;
    }
  });

  it("registered collab triage promotes a linked draft and cancels one behind its Canvas lock", async () => {
    const { parent, child, session } = await scaffoldCollabChildAdmission(seeder.db);
    const draft = (number: number) =>
      insertCreatedDraft(seeder.db, {
        projectId: child.projectId,
        creatorTaskId: child.taskId,
        userId: parent.userId,
        number,
      });
    const toPromote = await draft(970);
    const toCancel = await draft(971);
    const ref = (number: number) => formatTaskRef(child.projectSlug, number);
    const actor = await caseSession("collab draft triage");
    const writer = await caseSession("linked draft Canvas holder");

    const promoted = await registeredCall(actor, session, "promote_task_to_backlog", {
      task_id: ref(970),
    });
    expect(promoted.error).toBeUndefined();
    expect(promoted.result?.isError, promoted.result?.content[0]?.text).not.toBe(true);
    expect(
      await env.readCommitted(
        "SELECT promoted_to_backlog_at IS NOT NULL AS promoted, related_task_id FROM tasks WHERE id=$1",
        [toPromote],
      ),
    ).toEqual([{ promoted: true, related_task_id: child.taskId }]);

    await writer.query("BEGIN");
    await writer.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, $2::bigint))", [
      toCancel,
      0x43414e56,
    ]);
    const cancelled = registeredCall(actor, session, "cancel_task", { task_id: ref(971) });
    const settled = Promise.allSettled([cancelled]);
    try {
      // The linked draft's Canvas lock comes before any task row.
      expect(await env.waitUntilBlocked(actor, { operation: cancelled })).toEqual([writer.pid]);
      for (const id of [parent.taskId, toCancel])
        expect(
          await nowaitProbe(seeder, "SELECT id FROM tasks WHERE id=$1 FOR UPDATE NOWAIT", [id]),
          id,
        ).toBe("acquired");
      await writer.query("COMMIT");
      const response = await cancelled;
      expect(response.error).toBeUndefined();
      expect(response.result?.isError, response.result?.content[0]?.text).not.toBe(true);
      expect(
        await env.readCommitted("SELECT phase,outcome FROM task_states WHERE task_id=$1", [
          toCancel,
        ]),
      ).toEqual([{ phase: "closed", outcome: "abandoned" }]);
    } finally {
      await writer.query("ROLLBACK").catch(() => undefined);
      await settled;
    }
  });

  it("registered goalie cancel_task enters before owning its target goal child", async () => {
    const goal = await createGoal();
    const child = await createQueuedChild(goal);
    const actor = await caseSession("registered goalie cancel_task fence");
    const args = { task_id: formatTaskRef(goal.session.projectSlug, child.number) };
    const response = await registeredCall(actor, goal.session, "cancel_task", args);
    expect(response.error).toBeUndefined();
    expect(response.result?.isError, response.result?.content[0]?.text).not.toBe(true);
    expect(
      await env.readCommitted("SELECT phase,outcome FROM task_states WHERE task_id=$1", [child.id]),
    ).toEqual([{ phase: "closed", outcome: "abandoned" }]);
    const replay = await registeredCall(actor, goal.session, "cancel_task", args);
    expect(replay.result?.isError, replay.result?.content[0]?.text).not.toBe(true);
    expect(
      await env.readCommitted(
        "SELECT count(*)::int AS count FROM events WHERE task_id=$1 AND event_type='TaskCancelled'",
        [child.id],
      ),
    ).toEqual([{ count: 1 }]);
  });

  it("registered goalie MCP answer propagates exactly once without a self-parent receipt", async () => {
    const goal = await createGoal();
    const child = await createQueuedChild(goal);
    const producer = await prepareProducer("question", goal, child);
    const [asker] = await seeder.db
      .insert(agents)
      .values({
        taskId: child.id,
        roleId: goal.fixture.roleId,
        state: "working",
        wireName: "coordinator",
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: "",
        branchName: "child",
      })
      .returning();
    if (!asker) throw new Error("child asker missing");
    await seeder.db
      .update(todos)
      .set({ createdByAgentId: asker.id })
      .where(eq(todos.taskId, child.id));
    await producer.emit();
    const [source] = await seeder.db.select().from(todos).where(eq(todos.taskId, child.id));
    if (!source?.linkedTodoId) throw new Error("linked child question missing");
    const [mirror] = await seeder.db.select().from(todos).where(eq(todos.id, source.linkedTodoId));
    if (!mirror) throw new Error("goalie mirror missing");
    const actor = await caseSession("registered goalie answer fence");
    const result = await registeredAnswer(actor, goal.session, mirror.seq, "Use REST");
    expect(result.error).toBeUndefined();
    expect(result.result?.isError).not.toBe(true);
    expect(result.result?.content[0]?.text).toBe("ok");
    await flushBackgroundWork();
    await dispatchGoalAnswerPropagation(seeder.db, goal.goalTaskId, mirror.id);
    expect(
      await env.readCommitted("SELECT completed, resolution FROM todos WHERE id IN ($1,$2)", [
        source.id,
        mirror.id,
      ]),
    ).toEqual([
      { completed: true, resolution: "Use REST" },
      { completed: true, resolution: "Use REST" },
    ]);
    const answers = await env.readCommitted<{ payload: string }>(
      "SELECT payload FROM pending_agent_inputs WHERE task_id=$1 AND kind='question_answered'",
      [child.id],
    );
    expect(answers).toHaveLength(1);
    expect(answers[0]?.payload).toContain("Use REST");
    expect(
      await env.readCommitted("SELECT id FROM pending_agent_inputs WHERE source_child_task_id=$1", [
        child.id,
      ]),
    ).toEqual([]);
    // A repeated registered call and effect replay cannot deliver another answer.
    const replay = await registeredAnswer(actor, goal.session, mirror.seq, "Use REST");
    expect(replay.error).toBeUndefined();
    expect(replay.result).toEqual({
      isError: true,
      content: [{ type: "text", text: "error: todo already completed" }],
      _meta: { "unc/refusal": true },
    });
    await flushBackgroundWork();
    await dispatchGoalAnswerPropagation(seeder.db, goal.goalTaskId, mirror.id);
    expect(
      await env.readCommitted(
        "SELECT payload FROM pending_agent_inputs WHERE task_id=$1 AND kind='question_answered'",
        [child.id],
      ),
    ).toEqual(answers);
  });

  it("registered child MCP answer reuses the receipt from its enclosing prelock", async () => {
    const goal = await createGoal();
    const child = await createQueuedChild(goal);
    await (await prepareProducer("question", goal, child)).emit();
    const [agent] = await seeder.db
      .insert(agents)
      .values({
        taskId: child.id,
        roleId: goal.fixture.roleId,
        state: "working",
        wireName: "coordinator",
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: "",
        branchName: "child",
      })
      .returning();
    if (!agent) throw new Error("child agent missing");
    const session: ResolvedMcpSession = {
      ...goal.session,
      agentId: agent.id,
      taskId: child.id,
      taskNumber: child.number,
      taskWire: `task_${String(child.number)}`,
      taskKind: "regular",
      isGoalie: false,
      scopeTaskId: child.id,
      goalEscalationTaskId: goal.goalTaskId,
    };
    const holder = await caseSession("MCP answer prefix holder");
    const actor = await caseSession("MCP answer execution fence");
    await holder.query("BEGIN");
    await holder.query("SELECT task_id FROM task_states WHERE task_id=$1 FOR UPDATE", [
      goal.goalTaskId,
    ]);
    const answer = registeredAnswer(actor, session, 1, "MCP answer").then(
      (value) => ({ value }),
      (error: Error) => ({ error }),
    );
    try {
      await env.waitUntilBlocked(actor, { operation: answer });
      await expectChildOwnerUnlocked(child.id);
    } finally {
      await holder.query("COMMIT");
    }
    expect(await answer).toMatchObject({
      value: {
        result: {
          content: [{ type: "text", text: "ok" }],
        },
      },
    });
    expect(
      await env.readCommitted("SELECT id FROM todos WHERE task_id=$1 AND NOT completed", [
        goal.goalTaskId,
      ]),
    ).toEqual([]);
    expect(
      await env.readCommitted("SELECT id FROM pending_agent_inputs WHERE source_child_task_id=$1", [
        child.id,
      ]),
    ).toEqual([]);
  });

  for (const dismiss of [false, true])
    for (const goalieFirst of [false, true]) {
      it(`${dismiss ? "dismissal" : "answer"} races an actual goalie answer (${goalieFirst ? "goalie" : "human"} first)`, async () => {
        const goal = await createGoal();
        const child = await createQueuedChild(goal);
        await (await prepareProducer("question", goal, child, true)).emit();
        const [source] = await seeder.db.select().from(todos).where(eq(todos.taskId, child.id));
        if (!source?.linkedTodoId) throw new Error("linked source missing");
        const holder = await caseSession("goalie race holder");
        const human = await caseSession("human racing goalie");
        const goalie = await caseSession("goalie racing human");
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE", [goal.goalTaskId]);
        const observed = <T>(promise: Promise<T>) =>
          promise.then(
            (value) => ({ value }),
            (error: Error) => ({ error }),
          );
        const goalAnswer = () =>
          answerQuestionCore(goalie.db, {
            taskId: goal.goalTaskId,
            todoId: source.linkedTodoId ?? "",
            answers: ["Goalie answer"],
            senderWire: "coordinator",
            senderAgentId: null,
            caller: "system",
          });
        const humanAnswer = () =>
          completeSource(dismiss ? "browser dismiss" : "browser answer", human, goal, source);
        const first = observed(goalieFirst ? goalAnswer() : humanAnswer());
        let second: Promise<object> | undefined;
        try {
          await env.waitUntilBlocked(goalieFirst ? goalie : human, { operation: first });
          second = observed(goalieFirst ? humanAnswer() : goalAnswer());
          await env.waitUntilBlocked(goalieFirst ? human : goalie, { operation: second });
        } finally {
          await holder.query("COMMIT");
        }
        expect(await first).not.toHaveProperty("error");
        // Exact owner CAS may reject the loser; it must never deadlock or duplicate completion.
        const loser = await second;
        if ("error" in loser)
          expect(
            loser.error instanceof BrowserQuestionActionConflictError ||
              loser.error instanceof TaskOwnerMutationConflictError,
          ).toBe(true);
        await flushBackgroundWork();
        await dispatchGoalAnswerPropagation(seeder.db, goal.goalTaskId, source.linkedTodoId);
        expect(
          await env.readCommitted("SELECT completed FROM todos WHERE id=$1", [source.id]),
        ).toEqual([{ completed: true }]);
        expect(
          await env.readCommitted("SELECT id FROM todos WHERE task_id=$1 AND NOT completed", [
            goal.goalTaskId,
          ]),
        ).toEqual([]);
        expect(
          await env.readCommitted(
            "SELECT id FROM pending_agent_inputs WHERE source_child_task_id=$1",
            [child.id],
          ),
        ).toEqual([]);
        await expectOneChildAnswer(source);
        await replayCompletion(dismiss ? "browser dismiss" : "browser answer", human, goal, source);
        await dispatchGoalAnswerPropagation(seeder.db, goal.goalTaskId, source.linkedTodoId);
        await expectOneChildAnswer(source);
      });
    }

  for (const [completion, baseline, requiredStatements] of [
    ["browser answer", [22, 1, 2], 12],
    ["system answer", [20, 2, 3], 12],
    ["browser dismiss", [26, 1, 4], 12],
    ["local dismiss", [16, 2, 3], 13],
    ["MCP", [83, 5, 14], 10],
  ] as const) {
    it(`captures goal question completion without extra transactions/checkouts: ${completion}`, async () => {
      const goal = await createGoal();
      const child = await createQueuedChild(goal);
      await (await prepareProducer("question", goal, child)).emit();
      const [source] = await seeder.db.select().from(todos).where(eq(todos.taskId, child.id));
      if (!source) throw new Error("source missing");
      let session = goal.session;
      if (completion === "MCP") {
        const [agent] = await seeder.db
          .insert(agents)
          .values({
            taskId: child.id,
            roleId: goal.fixture.roleId,
            state: "working",
            wireName: "coordinator",
            agentConfig: { type: "claude", model: "sonnet" },
            worktreePath: "",
            branchName: "child",
          })
          .returning();
        if (!agent) throw new Error("child coordinator missing");
        session = {
          ...session,
          agentId: agent.id,
          taskId: child.id,
          taskNumber: child.number,
          taskWire: `task_${String(child.number)}`,
          taskKind: "regular",
          isGoalie: false,
          scopeTaskId: goal.goalTaskId,
          goalEscalationTaskId: goal.goalTaskId,
        };
      }
      await flushBackgroundWork();
      const actor = await caseSession(`completion SQL ${completion}`);
      const trace = instrumentPostgresPool(actor.db.$client);
      try {
        trace.start();
        if (completion === "MCP") {
          const response = await registeredAnswer(actor, session, source.seq, "MCP answer");
          expect(response.error).toBeUndefined();
          expect(response.result?.isError).not.toBe(true);
        } else await completeSource(completion, actor, goal, source);
        await flushBackgroundWork();
        trace.stop();
        const measured = [
          trace.queries.length,
          trace.queries.filter((q) => q.kind === "begin").length,
          trace.checkouts.length,
        ];
        console.info(
          "GOAL_QUESTION_COMPLETION_SQL",
          JSON.stringify({
            completion,
            baseline,
            measured,
            queries: trace.queries,
            checkouts: trace.checkouts,
          }),
        );
        const pausePrefixStatements = completion === "MCP" ? 13 : 0;
        const pauseAdvisoryCheckout = completion === "MCP" ? 1 : 0;
        if (completion === "MCP") {
          // The fixed prefix includes bounded reacquisition of already-held goal/state rows.
          // Base83 + original10 leaves four statements of slack at the measured no-pause89;
          // add only the thirteen pause-owner calls, not a new allowance over the final total.
          const applicability = trace.queries.filter(
            (q) => q.sql.startsWith("SELECT (") && q.sql.includes("WITH RECURSIVE applicable"),
          );
          expect({
            applicability: applicability.length,
            advisory: applicability.filter((q) => q.transaction === null).length,
            discoveries: trace.queries.filter((q) => q.sql.startsWith("WITH RECURSIVE applicable"))
              .length,
            taskKinds: trace.queries.filter((q) =>
              q.sql.startsWith('select "id", "kind" from "tasks"'),
            ).length,
            stateLocks: trace.queries.filter((q) =>
              q.sql.startsWith('select "task_id" from "task_states"'),
            ).length,
            goalieDiscovery: trace.queries.filter(
              (q) =>
                q.sql.includes('from "agents" inner join "tasks"') &&
                q.sql.includes('"agents"."wire_name"'),
            ).length,
            parentRows: trace.queries.filter(
              (q) =>
                q.sql.startsWith('select "id", "remote_id", "review_notify_retry_attempts"') &&
                q.sql.endsWith("for no key update"),
            ).length,
            fullStateLocks: trace.queries.filter(
              (q) =>
                q.sql.startsWith('select "task_id", "lifecycle_version"') &&
                q.sql.endsWith("for update"),
            ).length,
            agentOwnerLocks: trace.queries.filter(
              (q) =>
                q.sql.startsWith('select "id", "process_unconfirmed_at"') &&
                q.sql.includes('from "agents"') &&
                q.sql.endsWith("for update"),
            ).length,
          }).toEqual({
            applicability: 3,
            advisory: 1,
            discoveries: 2,
            taskKinds: 1,
            stateLocks: 2,
            goalieDiscovery: 1,
            parentRows: 4,
            fullStateLocks: 4,
            agentOwnerLocks: 1,
          });
          expect(
            Object.fromEntries(
              ["begin", "commit", "rollback", "savepoint", "release"].map((kind) => [
                kind,
                trace.queries.filter((q) => q.kind === kind).length,
              ]),
            ),
          ).toEqual({
            begin: 5,
            commit: 5,
            rollback: 0,
            savepoint: 0,
            release: 0,
          });
        }
        // MCP resolves the sequence inside its tool transaction, without a checkout of its own.
        const standaloneSeqLookups = trace.queries.filter(
          (q) =>
            q.transaction === null &&
            q.sql.startsWith('select "id" from "todos" where') &&
            q.sql.includes('"todos"."task_id" =') &&
            q.sql.includes('"todos"."seq" ='),
        );
        const sequenceAdvisoryCheckout = completion === "local dismiss" ? 1 : 0;
        expect(standaloneSeqLookups).toHaveLength(sequenceAdvisoryCheckout);
        expect(measured[0]).toBeLessThanOrEqual(
          baseline[0] + requiredStatements + pausePrefixStatements + sequenceAdvisoryCheckout,
        );
        expect(measured[1]).toBeLessThanOrEqual(baseline[1]);
        expect(measured[2]).toBeLessThanOrEqual(
          baseline[2] + pauseAdvisoryCheckout + sequenceAdvisoryCheckout,
        );
      } finally {
        trace.restore();
      }
      expect(
        await env.readCommitted(
          "SELECT id FROM pending_agent_inputs WHERE source_child_task_id=$1",
          [child.id],
        ),
      ).toEqual([]);
    });
  }

  async function expectOneChildAnswer(source: typeof todos.$inferSelect) {
    await flushBackgroundWork();
    expect(source.createdByAgentId).not.toBeNull();
    expect(
      await env.readCommitted(
        "SELECT ref_id FROM pending_agent_inputs WHERE task_id=$1 AND target_agent_id=$2 AND kind='question_answered'",
        [source.taskId, source.createdByAgentId],
      ),
    ).toEqual([{ ref_id: source.id }]);
    expect(
      await env.readCommitted(
        "SELECT count(*)::int AS count FROM events WHERE task_id=$1 AND event_type='SystemInput' AND payload->>'kind'='question_answered' AND payload->>'todoSeq'=$2",
        [source.taskId, String(source.seq)],
      ),
    ).toEqual([{ count: 1 }]);
  }

  async function replayCompletion(
    kind: (typeof completions)[number],
    actor: PostgresSession,
    goal: GoalFixture,
    source: typeof todos.$inferSelect,
    citation?: string,
  ) {
    try {
      await completeSource(kind, actor, goal, source, citation);
    } catch (error) {
      if (!(error instanceof BrowserQuestionActionConflictError))
        expect(error).toMatchObject({ message: "todo already completed" });
    }
  }

  const completions = [
    "browser answer",
    "system answer",
    "browser dismiss",
    "local dismiss",
  ] as const;
  async function completeSource(
    kind: (typeof completions)[number],
    actor: PostgresSession,
    goal: GoalFixture,
    source: typeof todos.$inferSelect,
    citation?: string,
  ) {
    const command = {
      commandId: `complete:${kind}:${source.id}`,
      action: {
        expectedRevision: 1,
        kind: kind.endsWith("dismiss")
          ? ("dismiss_question" as const)
          : ("answer_question" as const),
        ownerKind: "todo" as const,
        ownerId: source.id,
      },
    };
    if (kind.startsWith("browser"))
      return runBrowserQuestionAction(
        actor.db,
        { taskId: source.taskId, todoSeq: source.seq, command },
        (guard) =>
          kind.endsWith("dismiss")
            ? dismissQuestionAsUser(actor.db, {
                taskId: source.taskId,
                todoSeq: source.seq,
                userId: goal.fixture.userId,
                userWire: "user_joe",
                message: citation ? `Dismissed directly; see ${citation}` : "Dismissed directly",
                browserAction: { ...guard, command },
              })
            : answerQuestionAsUser(actor.db, {
                taskId: source.taskId,
                todoSeq: source.seq,
                projectId: goal.fixture.projectId,
                userId: goal.fixture.userId,
                userWire: "user_joe",
                answers: [citation ? `Direct answer; see ${citation}` : "Direct answer"],
                browserAction: { ...guard, command },
              }),
      );
    if (kind === "local dismiss")
      return dismissQuestionAsUser(actor.db, {
        taskId: source.taskId,
        todoSeq: source.seq,
        userId: goal.fixture.userId,
        userWire: "user_joe",
        message: "Dismissed directly",
      });
    return answerQuestionCore(actor.db, {
      taskId: source.taskId,
      todoId: source.id,
      answers: ["Direct answer"],
      senderWire: "user_joe",
      senderAgentId: null,
      caller: "system",
    });
  }

  it("browser replies with reciprocal goal citations share an ordered parent task prefix", async () => {
    const low = await createGoal("f0000000-0000-4000-8000-000000000101");
    const high = await createGoal("f0000000-0000-4000-8000-000000000102", low.fixture);
    const lowChild = await createQueuedChild(low);
    const highChild = await createQueuedChild(high);
    await prepareProducer("question", low, lowChild, true);
    await prepareProducer("question", high, highChild, true);
    const [lowQuestion] = await seeder.db.select().from(todos).where(eq(todos.taskId, lowChild.id));
    const [highQuestion] = await seeder.db
      .select()
      .from(todos)
      .where(eq(todos.taskId, highChild.id));
    if (!lowQuestion || !highQuestion) throw new Error("source questions missing");

    const holder = await caseSession("high goal state holder");
    const lowActor = await caseSession("answer citing the high goal");
    const highActor = await caseSession("dismissal citing the low goal");
    const before = await deadlockCount(env, [lowActor, highActor]);
    await holder.query("BEGIN");
    await holder.query("SELECT task_id FROM task_states WHERE task_id=$1 FOR UPDATE", [
      high.goalTaskId,
    ]);
    const observe = <T>(op: Promise<T>) =>
      op.then(
        (value) => ({ value }),
        (error: Error) => ({ error }),
      );
    const first = observe(
      completeSource(
        "browser dismiss",
        highActor,
        high,
        highQuestion,
        formatTaskRef(low.session.projectSlug, low.session.taskNumber),
      ),
    );
    let second: Promise<object> | undefined;
    try {
      expect(await env.waitUntilBlocked(highActor, { operation: first })).toEqual([holder.pid]);
      second = observe(
        completeSource(
          "browser answer",
          lowActor,
          low,
          lowQuestion,
          formatTaskRef(high.session.projectSlug, high.session.taskNumber),
        ),
      );
      expect(await env.waitUntilBlocked(lowActor, { operation: second })).toEqual([highActor.pid]);
      for (const child of [lowChild, highChild]) await expectChildOwnerUnlocked(child.id);
    } finally {
      await holder.query("COMMIT");
      await first;
      await second;
    }
    expect(await first).not.toHaveProperty("error");
    expect(await second).not.toHaveProperty("error");
    expect(await deadlockCount(env, [lowActor, highActor])).toBe(before);
    for (const [source, goalId] of [
      [lowQuestion, high.goalTaskId],
      [highQuestion, low.goalTaskId],
    ] as const) {
      expect(
        await env.readCommitted("SELECT completed FROM todos WHERE id=$1", [source.id]),
      ).toEqual([{ completed: true }]);
      expect(
        await seeder.db
          .select({ source: taskAttachments.retentionSourceTaskId })
          .from(taskAttachments)
          .where(
            and(
              eq(taskAttachments.taskId, source.taskId),
              eq(taskAttachments.kind, "task"),
              eq(taskAttachments.independent, true),
              activeTaskAttachmentSql(taskAttachments),
            ),
          ),
      ).toEqual([{ source: goalId }]);
    }
  });

  it("transactional completion requires its pre-issued entry, not matching parent rows", async () => {
    const goal = await createGoal();
    const child = await createQueuedChild(goal);
    await prepareProducer("question", goal, child, true);
    const [source] = await seeder.db.select().from(todos).where(eq(todos.taskId, child.id));
    if (!source) throw new Error("source question missing");
    await seeder.db.transaction(async (tx) => {
      await lockGoalChildParentRows(tx, { goalTaskId: goal.goalTaskId, goalieAgentId: null });
      await expect(
        // eslint-disable-next-line @typescript-eslint/no-restricted-types -- Mutation fences pass their Tx through the completion API's AppDb callback contract.
        answerQuestionCore(tx as unknown as AppDb, {
          taskId: child.id,
          todoId: source.id,
          answers: ["Unreceipted"],
          senderWire: "system",
          senderAgentId: null,
          caller: "system",
        }),
      ).rejects.toThrow("missing exact parent-first entry receipt");
      expect(
        await tx.select({ completed: todos.completed }).from(todos).where(eq(todos.id, source.id)),
      ).toEqual([{ completed: false }]);
    });
  });

  for (const completion of ["browser answer", "browser dismiss"] as const) {
    it(`${completion}: normal-work authority precedes the goal prefix`, async () => {
      const goal = await createGoal();
      const child = await createQueuedChild(goal);
      await prepareProducer("question", goal, child, true);
      const [source] = await seeder.db.select().from(todos).where(eq(todos.taskId, child.id));
      if (!source) throw new Error("missing source question");
      const holder = await caseSession("human completion account prefix");
      const actor = await caseSession("human completion after account");
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM accounts WHERE id=$1 FOR UPDATE", [
        goal.fixture.accountId,
      ]);
      const completionWork = completeSource(completion, actor, goal, source).then(
        (value) => ({ value }),
        (error: Error) => ({ error }),
      );
      try {
        expect(await env.waitUntilBlocked(actor, { operation: completionWork })).toContain(
          holder.pid,
        );
        await expectChildOwnerUnlocked(goal.goalTaskId);
        await expectChildOwnerUnlocked(child.id);
      } finally {
        await holder.query("COMMIT");
      }
      expect(await completionWork).not.toHaveProperty("error");
      expect(
        await env.readCommitted("SELECT completed FROM todos WHERE id=$1", [source.id]),
      ).toEqual([{ completed: true }]);
    });
  }

  for (const completion of ["browser answer", "browser dismiss"] as const) {
    it(`${completion} canonically cancels the claimed goalie copy exactly once`, async () => {
      const goal = await createGoal();
      const child = await createQueuedChild(goal);
      await (await prepareProducer("question", goal, child, true)).emit();
      const [source] = await seeder.db.select().from(todos).where(eq(todos.taskId, child.id));
      if (!source) throw new Error("source missing");
      const { runtimeId } = await createTestRuntime(seeder.db, {
        accountId: goal.fixture.accountId,
      });
      await seeder.db.update(agents).set({ runtimeId }).where(eq(agents.id, goal.session.agentId));
      const attempt = crypto.randomUUID(),
        incarnation = crypto.randomUUID();
      await seeder.query(
        "UPDATE pending_agent_inputs SET dispatch_claimed_at=now(),delivery_attempt_id=$2,sent_spawn_incarnation_id=$3 WHERE source_child_task_id=$1",
        [child.id, attempt, incarnation],
      );
      const actor = await caseSession("claimed question completion");
      await completeSource(completion, actor, goal, source);
      await completeSource(completion, actor, goal, source);
      await expectOneChildAnswer(source);
      await replayCompletion(completion, actor, goal, source);
      await expectOneChildAnswer(source);
      expect(
        await env.readCommitted(
          "SELECT id FROM pending_agent_inputs WHERE source_child_task_id=$1",
          [child.id],
        ),
      ).toEqual([]);
      expect(
        await env.readCommitted(
          "SELECT delivery_attempt_id FROM pending_input_cancellations WHERE delivery_attempt_id=$1",
          [attempt],
        ),
      ).toEqual([{ delivery_attempt_id: attempt }]);
      expect(
        await env.readCommitted(
          "SELECT payload->>'status' AS status FROM events WHERE task_id=$1 AND event_type='SystemInputSuppressed'",
          [goal.goalTaskId],
        ),
      ).toEqual([{ status: "cancellation_unconfirmed" }]);
    });
  }

  for (const completion of completions)
    for (const mirrorFirst of [false, true]) {
      it(`${completion}: ${mirrorFirst ? "mirror" : "completion"} first settles exact input without deadlock`, async () => {
        const goal = await createGoal();
        const child = await createQueuedChild(goal);
        const producer = await prepareProducer("question", goal, child, true);
        const [source] = await seeder.db.select().from(todos).where(eq(todos.taskId, child.id));
        if (!source) throw new Error("source missing");
        const citation = completion.startsWith("browser")
          ? formatTaskRef(goal.session.projectSlug, goal.session.taskNumber)
          : undefined;
        // Another source notice on the same child must survive exact-question settlement.
        await deliverOrQueueToAgent(seeder.db, {
          taskId: goal.goalTaskId,
          targetAgentId: goal.session.agentId,
          kind: "goal_child_notice",
          sourceChildTaskId: child.id,
          refId: `goal:${child.id}:escalation`,
          payload: `Other question ${child.id}`,
          interruptAfterInput: false,
          forceQueue: true,
        });
        const holder = await caseSession("completion prefix holder");
        const actor = await caseSession("direct completion");
        const mirror = await caseSession("concurrent mirror");
        await holder.query("BEGIN");
        await holder.query("SELECT task_id FROM task_states WHERE task_id=$1 FOR UPDATE", [
          goal.goalTaskId,
        ]);
        const observe = <T>(operation: Promise<T>) =>
          operation.then(
            (value) => ({ value }),
            (error: Error) => ({ error }),
          );
        const first = mirrorFirst
          ? observe(mirrorChildQuestionToGoalie(mirror.db, source))
          : observe(completeSource(completion, actor, goal, source, citation));
        let second: Promise<object> | undefined;
        try {
          await env.waitUntilBlocked(mirrorFirst ? mirror : actor, { operation: first });
          await expectChildOwnerUnlocked(child.id);
          second = mirrorFirst
            ? observe(completeSource(completion, actor, goal, source, citation))
            : observe(mirrorChildQuestionToGoalie(mirror.db, source));
          await env.waitUntilBlocked(mirrorFirst ? actor : mirror, { operation: second });
        } finally {
          await holder.query("COMMIT");
        }
        expect(await first).not.toHaveProperty("error");
        expect(await second).not.toHaveProperty("error");
        expect(
          await env.readCommitted(
            "SELECT id FROM todos WHERE task_id=$1 AND kind='question' AND NOT completed",
            [goal.goalTaskId],
          ),
        ).toEqual([]);
        expect(
          await env.readCommitted("SELECT completed FROM todos WHERE id=$1", [source.id]),
        ).toEqual([{ completed: true }]);
        expect(
          await env.readCommitted(
            "SELECT ref_id FROM pending_agent_inputs WHERE source_child_task_id=$1",
            [child.id],
          ),
        ).toEqual([{ ref_id: `goal:${child.id}:escalation` }]);
        await expectOneChildAnswer(source);
        if (citation) {
          expect(
            await seeder.db
              .select({ source: taskAttachments.retentionSourceTaskId })
              .from(taskAttachments)
              .where(
                and(
                  eq(taskAttachments.taskId, child.id),
                  eq(taskAttachments.kind, "task"),
                  eq(taskAttachments.independent, true),
                  activeTaskAttachmentSql(taskAttachments),
                ),
              ),
          ).toEqual([{ source: goal.goalTaskId }]);
        }
        // Delayed captured producers cannot recreate the mirror or its notice.
        expect(await producer.emit()).toBe(false);
        await replayCompletion(completion, actor, goal, source, citation);
        await expectOneChildAnswer(source);
        expect(
          await env.readCommitted(
            "SELECT ref_id FROM pending_agent_inputs WHERE source_child_task_id=$1",
            [child.id],
          ),
        ).toEqual([{ ref_id: `goal:${child.id}:escalation` }]);
      });
    }

  for (const completion of completions) {
    it(`${completion}: preserves goalie history and settles a legacy linked mirror on replay`, async () => {
      const goal = await createGoal();
      const child = await createQueuedChild(goal);
      const producer = await prepareProducer("question", goal, child, true);
      await producer.emit();
      const [source] = await seeder.db.select().from(todos).where(eq(todos.taskId, child.id));
      if (!source?.linkedTodoId) throw new Error("mirror missing");
      await seeder.db
        .update(todos)
        .set({ completed: true, completedAt: new Date(), resolution: "Goalie historical answer" })
        .where(eq(todos.id, source.linkedTodoId));
      const actor = await caseSession("history completion");
      await completeSource(completion, actor, goal, source);
      await expectOneChildAnswer(source);
      await replayCompletion(completion, actor, goal, source);
      await expectOneChildAnswer(source);
      expect(
        await env.readCommitted("SELECT completed, resolution FROM todos WHERE id=$1", [
          source.linkedTodoId,
        ]),
      ).toEqual([{ completed: true, resolution: "Goalie historical answer" }]);
      expect(
        await env.readCommitted(
          "SELECT id FROM pending_agent_inputs WHERE source_child_task_id=$1",
          [child.id],
        ),
      ).toEqual([]);
      expect(await producer.emit()).toBe(false);
      if (completion.startsWith("browser")) await completeSource(completion, actor, goal, source);
    });
  }

  /** The child's question-notice effects, selected by origin. */
  function questionNoticeEffects(childId: string) {
    return seeder.db
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, childId),
          eq(taskEffects.effectKind, "db_repair"),
          sql`starts_with(${taskEffects.originKey}, 'goal_question_notice:')`,
        ),
      );
  }

  async function rawLegacyQuestion(
    options: { completed?: boolean; pending?: "exact" | "hash" | "hash-null-ref" } = {},
  ) {
    const goal = await createGoal();
    const child = await createQueuedChild(goal);
    await installLegacyTaskStatusPreset(seeder.db, child.id, "running");
    const sourceId = ulid(),
      mirrorId = ulid();
    const completed = options.completed ?? false;
    const [source] = await seeder.db
      .insert(todos)
      .values({
        id: sourceId,
        taskId: child.id,
        seq: 1,
        kind: "question",
        content: "Raw legacy child question",
        targetType: "user",
        targetUserId: goal.fixture.userId,
        targetUser: "user_joe",
        completed,
        completedAt: completed ? new Date() : null,
      })
      .returning();
    await seeder.db.insert(todos).values({
      id: mirrorId,
      taskId: goal.goalTaskId,
      seq: 1,
      kind: "question",
      content: "Raw legacy goalie mirror",
      targetType: "agent",
      targetAgentId: goal.session.agentId,
      linkedTodoId: sourceId,
      completed,
      completedAt: completed ? new Date() : null,
    });
    await seeder.db.update(todos).set({ linkedTodoId: mirrorId }).where(eq(todos.id, sourceId));
    if (!source) throw new Error("raw legacy source missing");
    const [storedChild] = await seeder.db.select().from(tasks).where(eq(tasks.id, child.id));
    if (!storedChild) throw new Error("raw legacy child missing");
    const payload = formatGoalChildStatusNotice({
      projectSlug: goal.session.projectSlug,
      childNumber: child.number,
      childTitle: storedChild.title,
      reason: "escalation",
      questionRef: formatTodoRef(goal.session.projectSlug, goal.session.taskNumber, 1),
      questionSeq: 1,
    });
    const pendingId = options.pending ? ulid() : null;
    if (pendingId)
      await seeder.db.insert(pendingAgentInputs).values({
        id: pendingId,
        taskId: goal.goalTaskId,
        targetAgentId: goal.session.agentId,
        kind: "goal_child_notice",
        payload: options.pending === "exact" ? "Frozen legacy notice text" : payload,
        contentHash: createHash("sha256")
          .update(options.pending === "exact" ? "Frozen legacy notice text" : payload)
          .digest("hex"),
        notificationId: null,
        refId:
          options.pending === "exact"
            ? `goal-child-question:${sourceId}`
            : options.pending === "hash-null-ref"
              ? null
              : "legacy-escalation",
        sourceChildTaskId: child.id,
        dispatchClaimedAt: new Date("2026-01-01T00:00:00Z"),
        deliveryAttemptId: `legacy-delivery:${pendingId}`,
        sentSpawnIncarnationId: "legacy-incarnation",
      });
    expect(await questionNoticeEffects(child.id)).toEqual([]);
    return { goal, child, source: { ...source, linkedTodoId: mirrorId }, pendingId };
  }

  it("raw legacy open mirror without pending notice or ledger gets one reminder across replay and consumption", async () => {
    const { goal, child, source } = await rawLegacyQuestion();
    expect(await mirrorChildQuestionToGoalie(seeder.db, source)).toBe(true);
    await flushBackgroundWork();
    const [notice] = await seeder.db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.taskId, goal.goalTaskId));
    if (!notice) throw new Error("legacy reminder missing");
    expect(notice.notificationId).toBe(`goal-child-question:${source.id}`);
    await mirrorChildQuestionToGoalie(seeder.db, source);
    expect(
      await seeder.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, goal.goalTaskId)),
    ).toEqual([notice]);
    await terminallyRemovePendingInputsMatching(seeder.db, {
      where: eq(pendingAgentInputs.id, notice.id),
      reason: "consumed",
    });
    await mirrorChildQuestionToGoalie(seeder.db, source);
    await reportGoalQuestionNotice(seeder.db, {
      childTaskId: child.id,
      goalTaskId: goal.goalTaskId,
      questionId: source.id,
    });
    await flushBackgroundWork();
    expect(
      await seeder.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, goal.goalTaskId)),
    ).toEqual([]);
    const [effect] = await questionNoticeEffects(child.id);
    expect(effect?.result).toEqual({ goalQuestionNoticeDelivery: { questionId: source.id } });
  });

  it("raw completed legacy source replay creates no notice or intent", async () => {
    const { goal, child, source } = await rawLegacyQuestion({ completed: true });
    expect(await mirrorChildQuestionToGoalie(seeder.db, source)).toBe(false);
    await reportGoalQuestionNotice(seeder.db, {
      childTaskId: child.id,
      goalTaskId: goal.goalTaskId,
      questionId: source.id,
    });
    await flushBackgroundWork();
    expect(
      await seeder.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, goal.goalTaskId)),
    ).toEqual([]);
    expect(await questionNoticeEffects(child.id)).toEqual([]);
    expect(
      (await seeder.db.select().from(todos).where(eq(todos.id, source.linkedTodoId)))[0]?.completed,
    ).toBe(true);
  });

  it("normal completion settles a raw open legacy mirror before replay", async () => {
    const { goal, child, source } = await rawLegacyQuestion();
    await completeSource("system answer", seeder, goal, source);
    expect(
      (await seeder.db.select().from(todos).where(eq(todos.id, source.linkedTodoId)))[0]?.completed,
    ).toBe(true);
    expect(await mirrorChildQuestionToGoalie(seeder.db, source)).toBe(false);
    expect(
      await seeder.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, goal.goalTaskId)),
    ).toEqual([]);
    expect(await questionNoticeEffects(child.id)).toEqual([]);
  });

  it("new-format pending notice survives a crash before effect completion without legacy lookup SQL", async () => {
    const goal = await createGoal();
    const child = await createQueuedChild(goal);
    await prepareProducer("question", goal, child);
    const [source] = await seeder.db.select().from(todos).where(eq(todos.taskId, child.id));
    if (!source) throw new Error("new-format source missing");
    const queries: string[] = [];
    const actor = await caseSession("new-format notice replay SQL", {
      onQuery: (q) => queries.push(q),
    });
    for (const phase of ["create", "replay"] as const) {
      queries.length = 0;
      expect(
        await mirrorChildQuestionToGoalie(actor.db, source, {
          dispatchNotice: () => Promise.resolve(),
        }),
      ).toBe(true);
      expect(queries.some((q) => q.includes('"pending_agent_inputs"."content_hash" ='))).toBe(
        false,
      );
      console.log(
        "GOAL_QUESTION_CURRENT_REPLAY_SQL",
        JSON.stringify({
          phase,
          statements: queries.length,
          transactions: queries.filter((q) => q === "begin").length,
          queries,
        }),
      );
      if (phase === "create")
        await reportGoalQuestionNotice(seeder.db, {
          childTaskId: child.id,
          goalTaskId: goal.goalTaskId,
          questionId: source.id,
        });
    }
    const [notice] = await seeder.db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.sourceChildTaskId, child.id));
    const [armed] = await questionNoticeEffects(child.id);
    expect(armed?.state).toBe("pending");
    expect(armed?.result).toEqual({ goalQuestionNoticeDelivery: { questionId: source.id } });
    await dispatchGoalQuestionNotice(seeder.db, child.id, source.id);
    expect(
      await seeder.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.sourceChildTaskId, child.id)),
    ).toEqual([notice]);
    expect(await questionNoticeEffects(child.id)).toMatchObject([{ state: "succeeded" }]);
  });

  for (const legacy of [false, true]) {
    it(`recovers ${legacy ? "legacy linked" : "new committed"} mirror notice without duplicate intents`, async () => {
      const goal = await createGoal();
      const child = await createQueuedChild(goal);
      await prepareProducer("question", goal, child);
      const [source] = await seeder.db.select().from(todos).where(eq(todos.taskId, child.id));
      if (!source) throw new Error("question missing");
      if (legacy)
        await seeder.db.transaction(async (tx) => {
          const id = ulid();
          await tx.insert(todos).values({
            id,
            taskId: goal.goalTaskId,
            seq: 1,
            content: "Legacy question mirror",
            kind: "question",
            targetType: "agent",
            targetAgentId: goal.session.agentId,
            linkedTodoId: source.id,
          });
          await tx.update(todos).set({ linkedTodoId: id }).where(eq(todos.id, source.id));
        });
      // Stop at the postcommit boundary; a separate backend observes the durable obligation.
      expect(
        await mirrorChildQuestionToGoalie(seeder.db, source, {
          dispatchNotice: () => Promise.resolve(),
        }),
      ).toBe(true);
      expect(
        await env.readCommitted(
          "SELECT id FROM pending_agent_inputs WHERE source_child_task_id=$1",
          [child.id],
        ),
      ).toEqual([]);
      const effects = await env.readCommitted(
        "SELECT id, state FROM task_effects WHERE task_id=$1 AND effect_kind='db_repair' AND payload->>'repairKey' LIKE 'goal_question_notice:%'",
        [child.id],
      );
      expect(effects).toHaveLength(1);
      expect(effects[0]?.state).toBe("pending");
      const repair = await caseSession("question notice recovery");
      await dispatchGoalQuestionNotice(repair.db, child.id, source.id);
      expect(
        await env.readCommitted(
          "SELECT ref_id FROM pending_agent_inputs WHERE source_child_task_id=$1",
          [child.id],
        ),
      ).toEqual([{ ref_id: `goal-child-question:${source.id}` }]);
      for (let i = 0; i < 2; i++)
        expect(await mirrorChildQuestionToGoalie(repair.db, source)).toBe(true);
      const after = await env.readCommitted(
        "SELECT id, state FROM task_effects WHERE task_id=$1 AND effect_kind='db_repair' AND payload->>'repairKey' LIKE 'goal_question_notice:%'",
        [child.id],
      );
      expect(after).toHaveLength(1);
      expect(after[0]?.id).toBe(effects[0]?.id);
      expect(after[0]?.state).toBe("succeeded");
      expect(
        await env.readCommitted("SELECT id FROM todos WHERE task_id=$1 AND linked_todo_id=$2", [
          goal.goalTaskId,
          source.id,
        ]),
      ).toHaveLength(1);
      expect(
        await env.readCommitted(
          "SELECT id FROM pending_agent_inputs WHERE source_child_task_id=$1",
          [child.id],
        ),
      ).toHaveLength(1);
    });
  }

  for (const legacy of [false, true]) {
    it(`notice recovery never recreates a consumed ${legacy ? "legacy" : "current"} question notice`, async () => {
      const goal = await createGoal();
      const child = await createQueuedChild(goal);
      await prepareProducer("question", goal, child);
      const [source] = await seeder.db.select().from(todos).where(eq(todos.taskId, child.id));
      if (!source) throw new Error("source missing");
      await mirrorChildQuestionToGoalie(seeder.db, source, {
        dispatchNotice: () => Promise.resolve(),
      });
      const input = { childTaskId: child.id, goalTaskId: goal.goalTaskId, questionId: source.id };
      await reportGoalQuestionNotice(seeder.db, input);
      const [notice] = await seeder.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.sourceChildTaskId, child.id));
      if (!notice) throw new Error("question notice missing");
      if (legacy)
        await seeder.db
          .delete(taskEffects)
          .where(eq(taskEffects.originKey, `goal_question_notice:${source.id}`));
      await terminallyRemovePendingInputsMatching(seeder.db, {
        where: eq(pendingAgentInputs.id, notice.id),
        reason: "consumed",
      });
      await reportGoalQuestionNotice(seeder.db, input);
      await mirrorChildQuestionToGoalie(seeder.db, source);
      await flushBackgroundWork();
      expect(
        await env.readCommitted(
          "SELECT id FROM pending_agent_inputs WHERE source_child_task_id=$1",
          [child.id],
        ),
      ).toEqual([]);
      const effects = await seeder.db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.taskId, child.id));
      expect(
        effects.filter((effect) => effect.originKey === `goal_question_notice:${source.id}`),
      ).toHaveLength(1);
      expect(
        effects.find((effect) => effect.originKey === `goal_question_notice:${source.id}`)?.result,
      ).toEqual({ goalQuestionNoticeDelivery: { questionId: source.id } });
    });
  }

  it("distinct child questions retain separate notices and exact settlement", async () => {
    const goal = await createGoal();
    const child = await createQueuedChild(goal);
    await (await prepareProducer("question", goal, child)).emit();
    const [first] = await seeder.db.select().from(todos).where(eq(todos.taskId, child.id));
    const [second] = await seeder.db
      .insert(todos)
      .values({
        id: ulid(),
        taskId: child.id,
        seq: 2,
        kind: "question",
        content: "Another question",
        targetType: "user",
        targetUserId: goal.fixture.userId,
        targetUser: "user_joe",
      })
      .returning();
    if (!first || !second) throw new Error("source questions missing");
    await mirrorChildQuestionToGoalie(seeder.db, second);
    expect(
      await env.readCommitted(
        "SELECT ref_id FROM pending_agent_inputs WHERE source_child_task_id=$1 ORDER BY ref_id",
        [child.id],
      ),
    ).toEqual(
      [first, second]
        .map((q) => ({ ref_id: `goal-child-question:${q.id}` }))
        .sort((a, b) => a.ref_id.localeCompare(b.ref_id)),
    );
    const actor = await caseSession("exact question settlement");
    await completeSource("system answer", actor, goal, first);
    expect(
      await env.readCommitted(
        "SELECT ref_id FROM pending_agent_inputs WHERE source_child_task_id=$1",
        [child.id],
      ),
    ).toEqual([{ ref_id: `goal-child-question:${second.id}` }]);
    expect(
      await env.readCommitted(
        "SELECT completed FROM todos WHERE id=(SELECT linked_todo_id FROM todos WHERE id=$1)",
        [second.id],
      ),
    ).toEqual([{ completed: false }]);
  });

  it("refuses matching late entry acquisition after a real child owner lock without SQL", async () => {
    const goal = await createGoal();
    const child = await createQueuedChild(goal);
    const queries: string[] = [];
    const actor = await caseSession("late context", { onQuery: (q) => queries.push(q) });
    await actor.db.transaction(async (tx) => {
      await lockTaskOwner(tx, undefined, child.id, "no_key_update");
      const probe = await caseSession("late context lock probe");
      const blocked = probe.query("SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE", [child.id]);
      const observed = blocked.then(
        () => undefined,
        () => undefined,
      );
      try {
        expect(await env.waitUntilBlocked(probe, { operation: observed })).toContain(actor.pid);
        await tx.transaction(async (nested) => {
          const beforeNested = queries.length;
          await expect(acquireGoalChildEntry(nested, child.id, goal.goalTaskId)).rejects.toThrow(
            "precede child ownership",
          );
          expect(queries).toHaveLength(beforeNested);
        });
        const before = queries.length;
        await expect(acquireGoalChildEntry(tx, child.id, goal.goalTaskId)).rejects.toThrow(
          "precede child ownership",
        );
        expect(queries).toHaveLength(before);
      } finally {
        // Release the observing backend without waiting for the owner transaction.
        await seeder.query("SELECT pg_cancel_backend($1)", [probe.pid]);
        await observed.catch(() => undefined);
      }
    });
  });

  it("reuses only the receipt acquired before child ownership", async () => {
    const goal = await createGoal();
    const child = await createQueuedChild(goal);
    await seeder.db.transaction(async (tx) => {
      const release = beginParentAcquisition(tx, child.id);
      try {
        await tx.transaction(async (nested) => {
          await expect(acquireGoalChildEntry(nested, child.id, goal.goalTaskId)).rejects.toThrow(
            "precede child ownership",
          );
        });
      } finally {
        release();
      }
      const entry = await acquireGoalChildEntry(tx, child.id, goal.goalTaskId);
      await lockTaskOwner(tx, undefined, child.id, "no_key_update");
      expect(await acquireGoalChildEntry(tx, child.id, goal.goalTaskId)).toBe(entry);
      assertGoalChildEntry(tx, child.id, goal.goalTaskId, entry);
      expect(() => {
        assertGoalChildEntry(tx, child.id, goal.goalTaskId, entry && { ...entry });
      }).toThrow("receipt");
    });
  });

  it.each([false, true])(
    "inherits exact acquisition only during an actual savepoint (rollback: %s)",
    async (rollback) => {
      const goal = await createGoal();
      const child = await createQueuedChild(goal);
      let expired: GoalChildEntry | undefined;
      await seeder.db.transaction(async (outer) => {
        const parent = await acquireGoalChildEntry(outer, child.id, goal.goalTaskId);
        if (!parent) throw new Error("missing parent acquisition");
        await lockTaskOwner(outer, undefined, child.id, "no_key_update");
        const work = outer.transaction(async (nested) => {
          const current = inheritedGoalChildEntry(nested, parent);
          expired = current;
          expect(current.transaction).toBe(nested);
          expect(current.locked.prefix?.transaction).toBe(nested);
          expect(() => {
            assertGoalChildEntry(nested, child.id, goal.goalTaskId, parent);
          }).toThrow("receipt");
          expect(() => {
            assertGoalChildEntry(outer, child.id, goal.goalTaskId, parent);
          }).toThrow("receipt");
          await nested.transaction(async (inner) => {
            const inherited = inheritedGoalChildEntry(inner, parent);
            expect(inherited.transaction).toBe(inner);
            expect(inheritedGoalChildEntry(inner, current)).toBe(inherited);
            expect(await acquireGoalChildEntry(inner, child.id, goal.goalTaskId)).toBe(inherited);
          });
          if (rollback) throw new Error("rollback receipt child");
        });
        if (rollback) await expect(work).rejects.toThrow("rollback receipt child");
        else await work;
        assertGoalChildEntry(outer, child.id, goal.goalTaskId, parent);
        const stale = expired;
        if (!stale) throw new Error("missing child acquisition");
        expect(() => {
          assertGoalChildEntry(stale.transaction, child.id, goal.goalTaskId, stale);
        }).toThrow("receipt");
        expect(() => inheritedGoalChildEntry(outer, stale)).toThrow("lineage");
      });
      await seeder.db.transaction(async (unrelated) => {
        await acquireGoalChildEntry(unrelated, child.id, goal.goalTaskId);
        const stale = expired;
        if (!stale) throw new Error("missing child acquisition");
        expect(() => inheritedGoalChildEntry(unrelated, stale)).toThrow("lineage");
      });
    },
  );

  it("browser archive atomically settles a question and replays without revival", async () => {
    const goal = await createGoal();
    const child = await createQueuedChild(goal);
    const producer = await prepareProducer("question", goal, child);
    await producer.emit();
    await claimTaskCloseTransition(seeder.db, child.id, {
      status: "failed",
      cause: "agent_exit",
      commandId: `archive-fail:${child.id}`,
      ingress: "scheduler",
    });
    const input = {
      taskId: child.id,
      projectId: goal.fixture.projectId,
      repoUrl: null,
      commandId: `archive:${child.id}`,
      ingress: "browser" as const,
      actionOwner: { ownerKind: "task" as const, ownerId: null },
    };
    expect(await archiveFailedTaskClosure(seeder.db, input)).toEqual({ outcome: "archived" });
    expect(await archiveFailedTaskClosure(seeder.db, input)).toEqual({ outcome: "replayed" });
    await producer.emit();
    expect(
      await env.readCommitted("SELECT id FROM pending_agent_inputs WHERE source_child_task_id=$1", [
        child.id,
      ]),
    ).toEqual([]);
    expect(
      await env.readCommitted(
        "SELECT id FROM todos WHERE task_id=$1 AND kind='question' AND NOT completed",
        [goal.goalTaskId],
      ),
    ).toEqual([]);
  });

  const retirementEntries = ["retention", "memory reclose", "fold-in", "browser archive"] as const;
  async function retirementEntry(kind: (typeof retirementEntries)[number]) {
    const goal = await createGoal();
    const child = await createQueuedChild(goal);
    let close: (actor: PostgresSession) => Promise<void>;
    if (kind === "browser archive") {
      await installLegacyTaskStatusPreset(seeder.db, child.id, "failed");
      close = async (actor) => {
        expect(
          await archiveFailedTaskClosure(actor.db, {
            taskId: child.id,
            projectId: goal.fixture.projectId,
            commandId: `archive-order:${child.id}`,
            ingress: "browser",
            actionOwner: { ownerKind: "task", ownerId: null },
          }),
        ).toEqual({ outcome: "archived" });
      };
    } else if (kind === "fold-in") {
      close = async (actor) => {
        await actor.db.transaction(async (tx) => {
          const input = {
            projectId: goal.fixture.projectId,
            parentTaskId: goal.goalTaskId,
            followUpTaskId: child.id,
          };
          const target = await assertFoldInTarget(tx, input);
          const prepared = await discoverDirectHumanTaskRefsInTransaction(tx, {
            kind: "direct_human_message",
            normalizedText: "Fold it in",
            urlPolicy: null,
            taskId: goal.goalTaskId,
            userId: goal.fixture.userId,
            host: { projectId: input.projectId, accountId: goal.fixture.accountId },
            extraTaskIds: [child.id, ...target.validatorTaskIds],
          });
          const { refs } = prepared;
          if (!refs) throw new Error("missing fold-in preparation");
          await lockNormalWorkAccounts(tx, { accountIds: [goal.fixture.accountId] });
          await lockTaskRefAttachmentAuthorityInTransaction(tx, refs);
          await lockNormalWorkProjects(tx, prepared.projectIds);
          await prelockFoldInParentInTransaction(tx, prepared.taskIds, child.id, target);
          await lockTaskRefAttachmentOwnersInTransaction(tx, refs);
          const result = await closeFoldedFollowUpInTransaction(tx, {
            ...input,
            target,
            commandId: `fold-close:${child.id}`,
          });
          expect(result.result?.applied).toBe(true);
        });
      };
    } else if (kind === "retention") {
      await installLegacyTaskStatusPreset(seeder.db, child.id, "running");
      await updateTaskPolicy(seeder.db, child.id, {
        kind: "collab",
        origin: "channel",
        deliveryCode: "not_required",
        resultRequirement: "optional",
        dormancyStartedAt: shifted(-90 * DAY_MS - 1),
        dormantReleasedAt: null,
      });
      expect(
        await applyDormancyPark(seeder.db, {
          taskId: child.id,
          now: shifted(-90 * DAY_MS),
          anchor: shifted(-90 * DAY_MS - 1),
          agents: [],
        }),
      ).toHaveProperty("parked", true);
      await armForTest(seeder.db, conversationRetentionColumns, child.id);
      const claim = await claimRetention(seeder.db, conversationRetentionColumns, child.id);
      close = async (actor) => {
        expect(await runConversationRetention(actor.db, claim, RETENTION_NOW)).toBeNull();
      };
    } else {
      await installLegacyTaskStatusPreset(seeder.db, child.id, "running");
      const [agent] = await seeder.db
        .insert(agents)
        .values({
          taskId: child.id,
          roleId: goal.fixture.roleId,
          state: "unknown",
          wireName: "coordinator",
          agentConfig: { type: "claude", model: "sonnet" },
          worktreePath: "",
          branchName: "",
        })
        .returning();
      if (!agent) throw new Error("repair coordinator missing");
      const closed = await runGuardedTerminalCommand(seeder.db, {
        taskId: child.id,
        commandId: `memory-close:${child.id}`,
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        beforeTaskLock: async (tx) => {
          await acquireGoalChildEntry(tx, child.id, goal.goalTaskId);
        },
        proposal: {
          type: "close",
          fromPhase: "execute",
          closure: { outcome: "success", cause: "user" },
        },
      });
      const opened = await runGuardedReopenCommand(seeder.db, {
        taskId: child.id,
        terminalEventId: closed.eventId,
        commandId: `memory-reopen:${child.id}`,
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        proposal: { type: "success_followup", toPhase: "execute" },
        followupOwner: { agentId: agent.id, executionGeneration: 0, branchName: "" },
      });
      const kindId = ulid(),
        stageId = ulid();
      await seeder.db.insert(memoryKinds).values({
        id: kindId,
        projectId: goal.fixture.projectId,
        name: "entity",
        description: "Repair knowledge",
      });
      await seeder.db.insert(memoryStages).values({
        id: stageId,
        projectId: goal.fixture.projectId,
        ownerTaskId: child.id,
        seq: 1,
        cycle: closed.state.cycle,
        status: "applied",
        op: "create",
        baseKind: "none",
        description: "Settled",
        content: "Durable fact",
        kindId,
      });
      const [effect] = await seeder.db
        .insert(taskEffects)
        .values({
          id: ulid(),
          taskId: child.id,
          effectKind: "terminal_memory_repair",
          target: closed.state.phaseChangedAt.toISOString(),
          originCycle: opened.state.cycle,
          state: "leased",
          leaseToken: ulid(),
          leaseExpiresAt: new Date(Date.now() + 300000),
          payload: {
            projectId: goal.fixture.projectId,
            closureStamp: { kind: "success", stamp: closed.state.phaseChangedAt.toISOString() },
            closedCycle: closed.state.cycle,
            closureCause: "user",
            heads: [{ stageId, revision: 1, seq: 1 }],
            repairCycle: opened.state.cycle,
            repairOnly: true,
          },
        })
        .returning();
      if (!effect) throw new Error("repair lease missing");
      close = async (actor) => {
        expect(await handleTerminalMemoryRepair(actor.db, effect)).toHaveProperty(
          "outcome",
          "settled",
        );
      };
    }
    return { goal, child, close };
  }

  for (const entry of retirementEntries) {
    it(`${entry} retirement entry locks the goal before the child and admission`, async () => {
      const { goal, child, close } = await retirementEntry(entry);
      const holder = await caseSession(`${entry} prefix holder`),
        actor = await caseSession(`${entry} closer`),
        notifier = await caseSession(`${entry} notifier`);
      await holder.query("BEGIN");
      await holder.query("SELECT task_id FROM task_states WHERE task_id=$1 FOR UPDATE", [
        goal.goalTaskId,
      ]);
      const closing = close(actor).then(
        (value) => ({ value }),
        (error: Error) => ({ error }),
      );
      let admitted:
        | Promise<{ value: Awaited<ReturnType<typeof deliverOrQueueToAgent>> } | { error: Error }>
        | undefined;
      try {
        expect(await env.waitUntilBlocked(actor, { operation: closing })).toContain(holder.pid);
        await expectChildOwnerUnlocked(child.id);
        admitted = deliverOrQueueToAgent(notifier.db, {
          taskId: goal.goalTaskId,
          targetAgentId: goal.session.agentId,
          kind: "goal_child_notice",
          sourceChildTaskId: child.id,
          refId: `goal:${child.id}:escalation`,
          payload: `captured ${entry}`,
          interruptAfterInput: false,
          forceQueue: true,
        }).then(
          (value) => ({ value }),
          (error: Error) => ({ error }),
        );
        expect(await env.waitUntilBlocked(notifier, { operation: admitted })).toContain(actor.pid);
      } finally {
        await holder.query("COMMIT");
      }
      expect(await closing).not.toHaveProperty("error");
      expect(await admitted).toHaveProperty("value.outcome", "dropped");
      expect(
        await seeder.query("SELECT phase FROM task_states WHERE task_id=$1", [child.id]),
      ).toEqual([{ phase: "closed" }]);
      setTestDb(seeder.db);
    });
  }

  it("measures retirement entry SQL without changing deterministic pins", async () => {
    for (const entry of retirementEntries) {
      const { close } = await retirementEntry(entry);
      const queries: string[] = [];
      const actor = await caseSession(`measured ${entry}`, { onQuery: (q) => queries.push(q) });
      await close(actor);
      console.info(
        "GOAL_CHILD_RETIREMENT_SQL",
        JSON.stringify({
          entry,
          statements: queries.length,
          transactions: queries.filter((q) => /^begin\b/i.test(q)).length,
        }),
      );
      setTestDb(seeder.db);
    }
  });

  it("terminal entry refuses child ownership without an acquiring receipt", async () => {
    const goal = await createGoal();
    const child = await createQueuedChild(goal);
    await seeder.db.transaction(async (tx) => {
      await lockTaskOwner(tx, undefined, child.id, "no_key_update");
      await expect(
        claimTaskCloseTransition(tx, child.id, {
          status: "cancelled",
          cause: "goal_cascade",
          commandId: `late-terminal:${child.id}`,
          ingress: "scheduler",
        }),
      ).rejects.toThrow("missing exact parent-first entry receipt");
    });
  });

  it("uses a pre-child entry receipt without issuing redundant parent lock reads", async () => {
    const goal = await createGoal();
    const child = await createQueuedChild(goal);
    await installLegacyTaskStatusPreset(seeder.db, child.id, "running");
    const queries: string[] = [];
    const closer = await caseSession("already-parent-locked closer", {
      onQuery: (q) => queries.push(q),
    });
    await closer.db.transaction(async (tx) => {
      const entry = await acquireGoalChildEntry(
        tx,
        child.id,
        goal.goalTaskId,
        goal.session.agentId,
      );
      if (!entry) throw new Error("goal entry missing");
      const parent = entry.locked;
      const [heldTask] = await tx
        .select()
        .from(tasks)
        .where(eq(tasks.id, child.id))
        .for(TASK_ROW_LOCK);
      if (!heldTask) throw new Error("child missing");
      queries.length = 0;
      expect(
        await claimTaskCloseTransition(tx, child.id, {
          status: "cancelled",
          cause: "user",
          commandId: `held-terminal:${child.id}`,
          ingress: "browser",
          heldTask,
          goalParentPrefix: parent.prefix ?? undefined,
        }),
      ).not.toBeNull();
      expect(
        queries.filter((q) => /^select "id" from "tasks".*for no key update/i.test(q)),
      ).toEqual([]);
    });
  });

  for (const operation of [
    "Plan submit",
    "Plan approve",
    "finding escalation",
    "finding decision",
    "question completion",
  ] as const) {
    it(`child-only ${operation} commits while shared admission contends without a lock inversion`, async () => {
      const goal = await createGoal();
      const child = await createQueuedChild(goal);
      const kind = operation.startsWith("Plan")
        ? "plan"
        : operation.startsWith("finding")
          ? "finding"
          : "question";
      const producer = await prepareProducer(kind, goal, child);
      const [agent] = await seeder.db
        .insert(agents)
        .values({
          taskId: child.id,
          roleId: goal.fixture.roleId,
          state: "working",
          wireName: "coordinator",
          agentConfig: { type: "claude", model: "sonnet" },
          worktreePath: "",
          branchName: "child",
        })
        .returning();
      if (!agent) throw new Error("child agent missing");
      const holder = await caseSession(`holder for ${operation}`);
      const writer = await caseSession(`writer for ${operation}`);
      const admission = await caseSession(`admission for ${operation}`);
      const childSession: ResolvedMcpSession = {
        ...goal.session,
        agentId: agent.id,
        taskId: child.id,
        taskNumber: child.number,
        taskWire: `task_${String(child.number)}`,
        taskKind: "regular",
        isGoalie: false,
        goalEscalationTaskId: goal.goalTaskId,
        scopeTaskId: child.id,
        taskState: mcpTaskState(operation.startsWith("Plan") ? "planning" : "running"),
      };
      const [plan] = await seeder.query<{ id: string }>(
        "SELECT id FROM plans WHERE task_id=$1 AND is_current",
        [child.id],
      );
      const [finding] = await seeder.query<{ id: string }>(
        "SELECT vf.id FROM validation_findings vf JOIN validations v ON v.id=vf.validation_id WHERE v.task_id=$1",
        [child.id],
      );
      const [question] = await seeder.query<{ id: string }>(
        "SELECT id FROM todos WHERE task_id=$1 AND kind='question'",
        [child.id],
      );
      if (operation === "finding escalation") {
        await seeder.db
          .delete(ownerNotificationIntents)
          .where(eq(ownerNotificationIntents.taskId, child.id));
        await seeder.db
          .update(validationFindings)
          .set({ decisionStatus: "none" })
          .where(eq(validationFindings.id, finding?.id ?? ""));
      }
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE", [child.id]);
      const write = async () => {
        if (operation === "Plan submit") {
          return mcpSubmitPlan(writer.db, childSession, "Replacement child Plan", {
            commandId: `pair-submit:${child.id}`,
            currentPlanId: plan?.id,
          });
        }
        if (operation === "Plan approve") {
          if (!plan) throw new Error("Plan missing");
          return recordPlanApproval(writer.db, {
            taskId: child.id,
            planId: plan.id,
            userId: goal.fixture.userId,
            commandId: `pair-approve:${child.id}`,
          });
        }
        if (operation.startsWith("finding")) {
          if (!finding) throw new Error("finding missing");
          return decideFinding(writer.db, {
            findingId: finding.id,
            commandId: `pair-finding:${child.id}`,
            actor:
              operation === "finding escalation"
                ? { kind: "coordinator", agentId: agent.id }
                : { kind: "user", userId: goal.fixture.userId },
            decision: operation === "finding escalation" ? "needs_decision" : "answer",
            comment: "Choose the repair",
            options: operation === "finding escalation" ? ["Repair", "Replace"] : undefined,
            authorizedChange: operation === "finding decision" ? "Repair now" : undefined,
          });
        }
        if (!question) throw new Error("question missing");
        return answerQuestionCore(writer.db, {
          taskId: child.id,
          todoId: question.id,
          answers: ["Repair now"],
          senderWire: "user",
          senderAgentId: null,
          senderUserId: goal.fixture.userId,
          caller: "system",
        });
      };
      const written = write().then(
        (value) => ({ value }),
        (error: Error) => ({ error }),
      );
      let admitted:
        | Promise<{ value: Awaited<ReturnType<typeof deliverOrQueueToAgent>> } | { error: Error }>
        | undefined;
      try {
        expect(await env.waitUntilBlocked(writer)).toContain(holder.pid);
        admitted = deliverOrQueueToAgent(admission.db, {
          taskId: goal.goalTaskId,
          targetAgentId: goal.session.agentId,
          kind: "goal_child_notice",
          sourceChildTaskId: child.id,
          refId:
            operation === "finding escalation"
              ? `goal:${child.id}:escalation`
              : producer.capturedRef,
          payload: `pair ${operation}`,
          interruptAfterInput: false,
          forceQueue: true,
          assessmentIntent: "preserve",
        }).then(
          (value) => ({ value }),
          (error: Error) => ({ error }),
        );
        const blockers = await env.waitUntilBlocked(admission);
        expect(blockers.some((pid) => pid === holder.pid || pid === writer.pid)).toBe(true);
      } finally {
        await holder.query("COMMIT");
      }
      expect(await written).not.toHaveProperty("error");
      expect(await admitted).not.toHaveProperty("error");
      if (operation !== "finding escalation") {
        expect(
          await seeder.query("SELECT id FROM pending_agent_inputs WHERE source_child_task_id=$1", [
            child.id,
          ]),
        ).toEqual([]);
      }
    });
  }
});
