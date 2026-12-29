import { resumeTaskFromReviewInTransaction } from "@/server/engine/review";
import { OwnerContext } from "@/server/task-state/owner-context";
import { isSpawnFailureFence } from "@/lib/agent-error-kind";
import { quotaAutoResumeForAgent } from "@/server/db/agent-retry";
import { isReversibleIdleRest } from "./idle-agent-rest";
/**
 * What a new todo does to a stopped target.
 *
 * `assign`, `ask_agent` and a user's chat `@mention` assignment all open a todo
 * only its target can close. A dropped delivery to a stopped target leaves the
 * caller waiting on work nobody starts, so giving a stopped worker new work
 * either brings it back, in the transaction that creates the todo, or refuses
 * before the todo exists. Decision per stop cause:
 *
 * | Target                                                        | New todo                               |
 * |---------------------------------------------------------------|----------------------------------------|
 * | `execution_repo_invalidated` (includes a fenced retire)       | refused: needs a human Start           |
 * | `nudge_loop`, agent caller                                    | refused: needs a human Start           |
 * | `nudge_loop`, user chat assignment                            | breaker reset (as the composer does)   |
 * | `spawn_failed`, agent caller                                 | queued until explicit user recovery    |
 * | `spawn_failed`, user chat assignment                          | failure fence reset                    |
 * | stop requested, process still alive                           | refused: assign again once stopped     |
 * | queued for dream-shutdown, not claimed yet                    | queued shutdown cancelled, stays live  |
 * | no process, stopped for good (retired, user Stop, shut down)  | revived: stop markers cleared          |
 * | anything else (live, dormancy park, plain dead row, quota)    | unchanged                              |
 *
 * Validators keep their own rules: only a validation pass (automatic, a
 * member's request or a goalie's `request_validation`) puts work on one, and
 * callers refuse them before this runs.
 *
 * A revived row with no process gets its input reserved in the same
 * transaction (`reserveRevivedTargetInputInTransaction`), so the spawn it
 * triggers finds the todo's text waiting for it.
 */
import { and, eq } from "drizzle-orm";
import { agents, roles, taskStates, type events } from "@/server/db/schema";
import { McpToolError, type DeliverOpts } from "@/server/engine/delivery";
import { DORMANCY_PARK_STOP_REASON } from "@/server/engine/dormancy-wake";
import { resetCounterForUserActionInTransaction } from "@/server/engine/system-input-counter";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import type { Tx } from "@/server/task-state/tx";
import type { AssessmentResumeResult, ReviewExitValidationPrelock } from "@/server/engine/review";

export type NewTodoTargetActor = "agent" | "user";

type TargetRow = typeof agents.$inferSelect;

export type NewTodoTargetDecision =
  | { kind: "unchanged" }
  | { kind: "refuse"; message: string }
  | { kind: "cancel_queued_shutdown" }
  | { kind: "revive"; clearStop: boolean; resetUserError: boolean; reserve: boolean };

function stopRequested(agent: TargetRow): boolean {
  return (
    agent.shutdownRequestedAt !== null ||
    (agent.intentionalStopAt !== null &&
      agent.stopReason !== DORMANCY_PARK_STOP_REASON &&
      !isReversibleIdleRest(agent))
  );
}

function hasNoProcess(agent: Pick<TargetRow, "state" | "pid">): boolean {
  return agent.state === "unknown" || (agent.state === "errored" && agent.pid === null);
}

/** Marker-only eligibility; callers check the compaction cap under the target lock. */
export function isRevivableStoppedAgent(
  agent: Pick<TargetRow, "state" | "pid" | "stopReason" | "errorType">,
  opts: { isValidator: boolean },
): boolean {
  return (
    !opts.isValidator &&
    agent.state === "unknown" &&
    agent.pid === null &&
    !isReversibleIdleRest(agent) &&
    !hasAgentRevivalFence(agent)
  );
}

function hasAgentRevivalFence(agent: Pick<TargetRow, "errorType">): boolean {
  return (
    agent.errorType === "execution_repo_invalidated" ||
    agent.errorType === "nudge_loop" ||
    isSpawnFailureFence(agent.errorType)
  );
}

/** Pure decision for one target row; see the module table. */
export function newTodoTargetDecision(
  agent: TargetRow,
  actor: NewTodoTargetActor,
): NewTodoTargetDecision {
  const wire = agent.wireName;
  if (agent.errorType === "execution_repo_invalidated") {
    return {
      kind: "refuse",
      message: `${wire}'s execution repository was invalidated; a user must Start it from the task page before it can take new work`,
    };
  }
  if (isSpawnFailureFence(agent.errorType) && actor === "agent") return { kind: "unchanged" };
  const resetUserError = hasAgentRevivalFence(agent);
  if (resetUserError && actor === "agent") {
    return {
      kind: "refuse",
      message: `${wire} was stopped by the loop breaker; a user must Start it from the task page before it can take new work`,
    };
  }
  if (stopRequested(agent)) {
    if (agent.pid !== null) {
      return {
        kind: "refuse",
        message: `${wire} is shutting down, use workers assign again once it has stopped`,
      };
    }
    return { kind: "revive", clearStop: true, resetUserError, reserve: hasNoProcess(agent) };
  }
  if (agent.dreamingQueuedAt !== null && !resetUserError) {
    return { kind: "cancel_queued_shutdown" };
  }
  if (resetUserError) {
    return { kind: "revive", clearStop: false, resetUserError, reserve: hasNoProcess(agent) };
  }
  return { kind: "unchanged" };
}

function sameDecision(a: NewTodoTargetDecision, b: NewTodoTargetDecision): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export interface NewTodoTargetOptions {
  actor: NewTodoTargetActor;
  /** Idempotency key for the nudge-loop reset event. */
  commandId?: string;
  assessmentResume?: DeliverOpts["assessmentResume"];
  /**
   * Revive a stopped target without leaving Result review: cross-task bridge
   * questions and answers must not invalidate a submitted Result.
   */
  preserveAssessment?: boolean;
}

export interface NewTodoTargetOutcome {
  /** Target label read under this transaction's task prefix. */
  agentWireName?: string;
  /**
   * The agent-row write the caller applies in its own boundary callback, right
   * after this returns: `clear_stop` clears every stop marker, including a
   * dream marker no process is left to act on.
   */
  write: "none" | "cancel_queued_shutdown" | "clear_stop";
  /** The row was revived with no process: reserve the input in this transaction. */
  reserve: boolean;
  /** Anything on the agent row changed; publish agent signals after commit. */
  agentChanged: boolean;
  /** The task left `assess` in this transaction; publish task-state signals. */
  resumed: boolean;
  /** What that review exit wrote, for its postcommit publication. */
  reviewExit: AssessmentResumeResult | null;
  /** Events written here, for `publishInsertedTaskEvent` after commit. */
  events: (typeof events.$inferSelect)[];
}

/**
 * Apply the module table inside the todo transaction. The caller's entity
 * boundary already holds the task row lock.
 *
 * Lock order: task (caller), task_states, then any agents the assess -> execute
 * resume locks in ascending id order, then the target. The target is read
 * unlocked first to decide whether resume is needed at all, then locked and
 * re-decided; a different answer rolls the whole transaction back.
 */
export async function prepareNewTodoTargetInTransaction(
  tx: Tx,
  input: {
    taskId: string;
    agentId: number;
    notificationId: string;
    /** Review-exit owners the root todo transaction locked before the task. */
    validationPrelock?: ReviewExitValidationPrelock;
  } & NewTodoTargetOptions,
): Promise<NewTodoTargetOutcome> {
  const unchanged: NewTodoTargetOutcome = {
    write: "none",
    reserve: false,
    agentChanged: false,
    resumed: false,
    reviewExit: null,
    events: [],
  };
  if (
    !OwnerContext.bound(tx)?.held(tx, "taskState", input.taskId, {
      lock: "no_key_update",
      fields: ["taskId"],
    })
  ) {
    await tx
      .select({ taskId: taskStates.taskId })
      .from(taskStates)
      .where(eq(taskStates.taskId, input.taskId))
      .for("update")
      .limit(1);
  }
  const read = async (lock: boolean) => {
    const query = tx
      .select({ agent: agents, isValidator: roles.isValidator })
      .from(agents)
      .innerJoin(roles, eq(roles.id, agents.roleId))
      .where(and(eq(agents.id, input.agentId), eq(agents.taskId, input.taskId)))
      .limit(1);
    const [row] = lock ? await query.for("update", { of: agents }) : await query;
    if (!row) throw new McpToolError("agent not found");
    return row;
  };

  const first = await read(false);
  unchanged.agentWireName = first.agent.wireName;
  if (first.isValidator) return unchanged;
  const decision = newTodoTargetDecision(first.agent, input.actor);
  if (decision.kind === "refuse") throw new McpToolError(decision.message);
  if (decision.kind === "unchanged") {
    if (input.actor !== "user" || (await quotaAutoResumeForAgent(tx, first.agent)))
      return unchanged;
    const locked = await read(true);
    if (!sameDecision(decision, newTodoTargetDecision(locked.agent, input.actor))) {
      throw new McpToolError(
        `${locked.agent.wireName} changed state while the todo was being created; retry`,
      );
    }
    const reset = await resetCounterForUserActionInTransaction(tx, locked.agent, {
      ...(input.commandId ? { commandId: `new-todo:${input.commandId}` } : {}),
    });
    return { ...unchanged, agentChanged: true, events: reset ? [reset] : [] };
  }

  let reviewExit: AssessmentResumeResult | null = null;
  if (decision.kind === "revive" && decision.reserve && input.preserveAssessment !== true) {
    const state = await readTaskLifecycleState(tx, input.taskId);
    if (state?.phase === "assess" && state.assessMode !== "dormant") {
      const result = await resumeTaskFromReviewInTransaction(tx, input.taskId, {
        userId: input.assessmentResume?.userId ?? "",
        source: input.assessmentResume?.source ?? "system",
        commandId: `resume-assess-input:${input.notificationId}`,
        ingress: input.assessmentResume?.ingress ?? "mcp_agent",
        ...(input.validationPrelock === undefined
          ? {}
          : { validationPrelock: input.validationPrelock }),
      });
      reviewExit = result !== null && !result.replayed ? result : null;
    }
  }
  const resumed = reviewExit !== null;

  const locked = await read(true);
  if (!sameDecision(decision, newTodoTargetDecision(locked.agent, input.actor))) {
    throw new McpToolError(
      `${locked.agent.wireName} changed state while the todo was being created; retry`,
    );
  }

  const written: (typeof events.$inferSelect)[] = [];
  if (
    (decision.kind === "revive" && decision.resetUserError) ||
    (input.actor === "user" && !(await quotaAutoResumeForAgent(tx, locked.agent)))
  ) {
    const reset = await resetCounterForUserActionInTransaction(tx, locked.agent, {
      ...(input.commandId ? { commandId: `new-todo:${input.commandId}` } : {}),
    });
    if (reset) written.push(reset);
  }
  if (decision.kind === "cancel_queued_shutdown") {
    return {
      agentWireName: locked.agent.wireName,
      write: "cancel_queued_shutdown",
      reserve: false,
      agentChanged: true,
      resumed,
      reviewExit,
      events: written,
    };
  }
  return {
    agentWireName: locked.agent.wireName,
    write: decision.clearStop ? "clear_stop" : "none",
    reserve: decision.reserve,
    agentChanged: true,
    resumed,
    reviewExit,
    events: written,
  };
}
