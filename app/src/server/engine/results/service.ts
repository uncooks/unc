import {
  lockMcpPauseTaskOwners,
  assertMcpExecutionUnpaused,
  withMcpPauseScopeRetry,
} from "@/server/mcp/pause-authority";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { and, eq, isNull } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, resultAttempts, taskResults, taskStates, tasks } from "@/server/db/schema";
import { assertFindingDecisionsSettled } from "@/server/engine/findings";
import { McpToolError } from "@/server/engine/delivery";
import {
  formatDiffEntityRefRefusal,
  formatWorkerIntegrationGapMessage,
} from "@/server/engine/messages";
import { readDeliverableReviewOwnerId } from "@/server/engine/task-owner-state";
import { freezeResultRepositoryEvidence } from "./publication-intent";
import { resolveResultPolicy } from "./policy";
import {
  attemptAdmitsResubmission,
  commitResultSubmission,
  findResultSubmissionReplay,
  resultSubmissionPhaseError,
  taskPhaseAcceptsResultSubmission,
  validateResultRequest,
} from "./submission";
import type { ResultAttemptView, ResultPolicy, ResultSubmissionRequest } from "./types";
import { loadResultAttemptView } from "./view";
import { maybeAutoAcceptResultAttempt, maybeNotifyGoalieOfResultAttempt } from "./review";
import { loadWorkerIntegrationGap } from "./assessment-safety";
import { scanTaskDiffRefs } from "./diff-entity-refs";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

export interface SubmitResultIdentity {
  taskId: string;
  projectId: string;
  coordinatorAgentId: number;
  executionGeneration: number;
}

async function finishSubmittedAttempt(
  db: AppDb,
  taskId: string,
  view: ResultAttemptView,
): Promise<ResultAttemptView> {
  if (view.resultState === "open" && view.attemptState === "submitted") {
    if (!view.validation.required) {
      await maybeAutoAcceptResultAttempt(db, {
        taskId,
        attemptId: view.attemptId,
        ingress: "mcp_agent",
      });
    }
    await maybeNotifyGoalieOfResultAttempt(db, { taskId, attemptId: view.attemptId });
  }
  return loadResultAttemptView(db, {
    taskId,
    attemptId: view.attemptId,
    validationRequired: view.validation.required,
  });
}

async function findAuthorizedReplay(
  db: AppDb,
  identity: SubmitResultIdentity,
  request: ResultSubmissionRequest,
): Promise<ResultAttemptView | null> {
  return withMcpPauseScopeRetry(() =>
    db.transaction(async (rawTx) => {
      // eslint-disable-next-line @typescript-eslint/no-restricted-types -- Drizzle transactions intentionally omit only the root handle marker.
      const tx = rawTx as unknown as AppDb;
      const pauseOwner = { taskId: identity.taskId, agentId: identity.coordinatorAgentId };
      await lockMcpPauseTaskOwners(rawTx, pauseOwner);
      await assertMcpExecutionUnpaused(
        rawTx,
        { ...pauseOwner, role: "coordinator", isGoalie: false },
        "submit_result",
      );
      const [task] = await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.id, identity.taskId), eq(tasks.projectId, identity.projectId)))
        .for(TASK_ROW_LOCK)
        .limit(1);
      if (!task) throw new McpToolError("task not found");
      const [state] = await tx
        .select({
          cycle: taskStates.cycle,
          phase: taskStates.phase,
          assessMode: taskStates.assessMode,
        })
        .from(taskStates)
        .where(eq(taskStates.taskId, identity.taskId))
        .for("update")
        .limit(1);
      if (!state) throw new McpToolError("task state not found");
      const [coordinator] = await tx
        .select({ id: agents.id })
        .from(agents)
        .where(
          and(
            eq(agents.id, identity.coordinatorAgentId),
            eq(agents.taskId, identity.taskId),
            eq(agents.executionGeneration, identity.executionGeneration),
          ),
        )
        .for("update")
        .limit(1);
      if (!coordinator) throw new McpToolError("stale agent execution generation");
      const replay = await findResultSubmissionReplay(tx, {
        taskId: identity.taskId,
        expectedCycle: state.cycle,
        request,
      });
      if (replay?.resultState === "open" && replay.attemptState === "submitted") {
        const reviewOwnerId = await readDeliverableReviewOwnerId(tx, identity.taskId, state.cycle);
        if (
          state.phase !== "assess" ||
          state.assessMode !== "deliverable" ||
          reviewOwnerId !== replay.attemptId
        ) {
          throw new McpToolError("Result submission review owner is missing");
        }
      }
      return replay;
    }),
  );
}

/**
 * The fresh-submission fence: pause owners, the task row, the coordinator's
 * execution generation and a phase that accepts a Result, all locked.
 */
async function lockFreshSubmissionOwners(rawTx: AppDbOrTx, identity: SubmitResultIdentity) {
  // eslint-disable-next-line @typescript-eslint/no-restricted-types -- Drizzle transactions intentionally omit only the root handle marker.
  const tx = rawTx as unknown as AppDb;
  const pauseOwner = { taskId: identity.taskId, agentId: identity.coordinatorAgentId };
  await lockMcpPauseTaskOwners(rawTx, pauseOwner);
  await assertMcpExecutionUnpaused(
    rawTx,
    { ...pauseOwner, role: "coordinator", isGoalie: false },
    "submit_result",
  );
  const [task] = await tx
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, identity.taskId), eq(tasks.projectId, identity.projectId)))
    .for(TASK_ROW_LOCK)
    .limit(1);
  if (!task) throw new McpToolError("task not found");
  const [coordinator] = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(
      and(
        eq(agents.id, identity.coordinatorAgentId),
        eq(agents.taskId, identity.taskId),
        eq(agents.executionGeneration, identity.executionGeneration),
      ),
    )
    .for("update")
    .limit(1);
  if (!coordinator) throw new McpToolError("stale agent execution generation");
  const [state] = await tx
    .select({ cycle: taskStates.cycle, phase: taskStates.phase, planGate: taskStates.planGate })
    .from(taskStates)
    .where(eq(taskStates.taskId, identity.taskId))
    .for("update")
    .limit(1);
  if (!state) throw new McpToolError("task state not found");
  if (!taskPhaseAcceptsResultSubmission(task, state.phase)) {
    throw new McpToolError(resultSubmissionPhaseError(task, state));
  }
  return { tx, task, state };
}

async function authorizeFreshSubmission(
  db: AppDb,
  identity: SubmitResultIdentity,
  request: ResultSubmissionRequest,
): Promise<{ policy: ResultPolicy; expectedCycle: number }> {
  return withMcpPauseScopeRetry(() =>
    db.transaction(async (rawTx) => {
      const { tx, state } = await lockFreshSubmissionOwners(rawTx, identity);
      const [open] = await tx
        .select({
          id: taskResults.id,
          currentAttemptId: taskResults.currentAttemptId,
          cycle: taskResults.cycle,
        })
        .from(taskResults)
        .where(and(eq(taskResults.taskId, identity.taskId), eq(taskResults.state, "open")))
        .for("update")
        .limit(1);
      if (open?.cycle !== undefined && open.cycle !== state.cycle) {
        throw new McpToolError("an open Result belongs to another task cycle");
      }
      if (open?.currentAttemptId) {
        const [attempt] = await tx
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, open.currentAttemptId))
          .for("update")
          .limit(1);
        if (!attemptAdmitsResubmission(attempt?.state)) {
          throw new McpToolError("the current Result attempt is still active");
        }
      }
      await assertFindingDecisionsSettled(tx, { taskId: identity.taskId, kind: "result" });
      const policy = await resolveResultPolicy(tx, identity.taskId);
      validateResultRequest(request);
      return { policy, expectedCycle: state.cycle };
    }),
  );
}

/** Marks the task's one entity-ref refusal as spent. False when a concurrent submission already spent it. */
async function claimEntityRefWarning(db: AppDb, identity: SubmitResultIdentity): Promise<boolean> {
  return withMcpPauseScopeRetry(() =>
    db.transaction(async (rawTx) => {
      const { tx } = await lockFreshSubmissionOwners(rawTx, identity);
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- entity-ref warning stamp only; no task entity field reads it.
      const claimed = await tx
        .update(tasks)
        .set({ entityRefWarnedAt: new Date() })
        .where(and(eq(tasks.id, identity.taskId), isNull(tasks.entityRefWarnedAt)))
        .returning({ id: tasks.id });
      return claimed.length > 0;
    }),
  );
}

const ENTITY_REF_REFUSAL_LISTED = 20;

export async function submitResult(
  db: AppDb,
  identity: SubmitResultIdentity,
  request: ResultSubmissionRequest,
): Promise<ResultAttemptView> {
  const replay = await findAuthorizedReplay(db, identity, request);
  if (replay) {
    return finishSubmittedAttempt(db, identity.taskId, replay);
  }
  const { policy, expectedCycle } = await authorizeFreshSubmission(db, identity, request);
  const integrationGap = await loadWorkerIntegrationGap(
    db,
    identity.taskId,
    identity.coordinatorAgentId,
  );
  if (integrationGap) {
    throw new McpToolError(formatWorkerIntegrationGapMessage(integrationGap));
  }
  const repository = await freezeResultRepositoryEvidence(db, {
    taskId: identity.taskId,
    projectId: identity.projectId,
    policy,
  });
  if (repository) {
    const [task] = await db
      .select({ entityRefWarnedAt: tasks.entityRefWarnedAt })
      .from(tasks)
      .where(eq(tasks.id, identity.taskId))
      .limit(1);
    if (task?.entityRefWarnedAt === null) {
      const hits = await scanTaskDiffRefs(db, identity.taskId);
      if (hits.length > 0 && (await claimEntityRefWarning(db, identity))) {
        throw new McpToolError(
          formatDiffEntityRefRefusal(
            hits.slice(0, ENTITY_REF_REFUSAL_LISTED),
            Math.max(0, hits.length - ENTITY_REF_REFUSAL_LISTED),
          ),
        );
      }
    }
  }
  const committed = await commitResultSubmission(db, {
    ...identity,
    expectedCycle,
    request,
    repository,
  });
  return finishSubmittedAttempt(db, identity.taskId, committed);
}
