import type { ReportedProcessIdentity } from "@/server/runtime/runtime-processing-failure-contract";
import { isOrchestrationParentKind } from "./goal-child-locks";
import { NORMAL_RUNTIME_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import { recycleTerminalizedGoalValidatorsForTask } from "@/server/engine/validation";
import { terminalTeardownBackfillKey } from "@/server/engine/terminal-teardown-backfill";

import type { LockedLifecycleTaskPrefix } from "@/server/lifecycle/owner-locks";
import { acquireGoalChildEntry, assertGoalChildEntry } from "./goal-child-entry";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";
import { enclosedValidationEntityPublication } from "@/server/engine/validation-entity-publication";
import { and, eq, sql } from "drizzle-orm";
import type { CommandIngress, TerminalCommandEvidence } from "@/lib/task-state/commands";
import type { TaskClosure } from "@/lib/task-state/axes";
import type { AppDb } from "@/server/db/client";
import { taskHandoffs, taskEffects, tasks, validationRounds } from "@/server/db/schema";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import {
  runGuardedTerminalCommand,
  StaleTerminalProposalPhaseError,
  type TerminalPrecondition,
} from "@/server/task-state/terminal-writers";
import type { TaskEffectIntent } from "@/server/task-state/effects/intents";
import {
  withExactDormantReleaseOwnerMutation,
  type TaskOwnerMutation,
} from "@/server/task-state/owner-mutations";
import type { Tx } from "@/server/task-state/tx";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import {
  PENDING_INPUT_SEND_LEASE_MS,
  TaskTerminalLeaseBusyError,
} from "@/server/task-state/terminal-lease";
import { retryWhileBusy, type ContentionRetryOptions } from "@/server/db/retry";
import type { TaskStatusChangeReason } from "@/server/db/json-types";
import { lockCanvasTaskInTransaction } from "@/server/integrations/slack/canvas-lock";
import { requestCanvasSyncForTasks } from "@/server/integrations/slack/canvas-sync-requests";
import {
  cancelOpenResultInTransaction,
  cancelUnacceptableMergedResultInTransaction,
} from "@/server/engine/results/cancellation";
import type { ExternalResult } from "@/server/engine/results/external-view";
import type { ClosingResult } from "@/lib/lifecycle-events";
import {
  cancelRound,
  prelockCancelRoundOwnerTasks,
  prelockCancelRoundOwnersWithReplacementHint,
} from "@/server/engine/validation-rounds";
import { terminallyRemovePendingInputsForTask } from "@/server/engine/pending-input-outbox";
import {
  lockReplacementStartFailureParentRows,
  type ReplacementStartFailureParentLocks,
} from "@/server/engine/goal-child-replacement-start-failure";
import { EmittedSystemInputs } from "@/server/engine/pending-input-insert";
import { settleTerminalAgentSpawnRequests } from "@/server/engine/terminal-spawn-settlement";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import { limitLockWaits } from "@/server/runtime/authority-gate";

export interface CloseTransitionIdentity {
  commandId: string;
  ingress: CommandIngress;
  expectedRevision?: number;
  expectedCycle?: number;
  /** Required causal owner for runtime/effect-authored live-phase closure. */
  terminalEvidence?: TerminalCommandEvidence;
}

interface CloseTransitionOptions extends CloseTransitionIdentity {
  /** Authority and ancestor-owner prefix, before the child task owner. */
  beforeTaskLock?: (tx: Tx) => Promise<void>;
  /** Cap every lock wait of the close at 2 s, for a caller that runs it again later. */
  limitLockWaits?: true;
  actionOwner?:
    | { ownerKind: "task"; ownerId: null }
    | { ownerKind: "validation" | "artifact" | "result_attempt"; ownerId: string };
  /** Retention is the one terminal path that also permanently purges sessions/uploads. */
  purgeSessions?: boolean;
  deleteAllUploads?: boolean;
  reclaimWorktreesOnFailure?: boolean;
  eagerDevNotification?: boolean;
  acceptedResult?: ExternalResult;
  /** The accepted Result a member close names as final (see `closingResultSchema`). */
  closingResult?: ClosingResult;
  ownerMutations?: readonly TaskOwnerMutation[];
  /** Caller-owned intents armed in the SAME transaction as the close, for work
   * that must not be lost if the process dies right after the commit. */
  effects?: readonly TaskEffectIntent[];
  /** Legacy transcript projection written in the same winner transaction. */
  statusEvent?: {
    agentId?: number | null;
    reason?: TaskStatusChangeReason;
    originTaskId?: string;
  };
  /** Trusted server-owned failure detail, never a Result summary. */
  failureReason?: string;
  additionalExactStops?: readonly ReportedProcessIdentity[];
  /** Re-checks the caller's decision under the task lock (see `GuardedTerminalCommandInput`). */
  precondition?: TerminalPrecondition;
  providerOccurredAt?: Date;
  /** Publishes the winning close's changes beyond its owner rows, in its own commit's group. */
  commitPublication?: (root: AppDb) => Promise<void>;
  /**
   * The task row an enclosing transaction already holds locked. The close
   * reads its identity and kind without another query.
   */
  heldTask?: typeof tasks.$inferSelect;
  /** Consume the identities returned by an applied savepoint, never its preallocated IDs. */
  memberMerge?: {
    receiptId: string;
    applied: (eventId: string, effectId: string) => void;
  };
  goalParentPrefix?: LockedLifecycleTaskPrefix;
}

export type ClaimTaskCloseTransitionInput = CloseTransitionOptions &
  (
    | {
        status: "completed";
        cause: Extract<TaskClosure, { outcome: "success" }>["cause"];
      }
    | {
        status: "cancelled";
        cause: Extract<TaskClosure, { outcome: "abandoned" }>["cause"];
      }
    | {
        status: "failed";
        cause: Extract<TaskClosure, { outcome: "error" }>["cause"];
      }
  );

/**
 * Eagerly attempt the teardown continuation a close armed for the owners its
 * proposal could not carry. The row is durable and the outbox owns the retries,
 * so this only buys latency — and it is what makes the tail observable under
 * test, where the periodic sweep stands down.
 */
export async function dispatchPendingTeardownBackfill(db: AppDb, taskId: string): Promise<void> {
  const armed = await db
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, taskId),
        eq(taskEffects.effectKind, "db_repair"),
        eq(taskEffects.target, taskId),
        sql`${taskEffects.payload}->>'repairKey' = ${terminalTeardownBackfillKey(taskId)}`,
      ),
    );
  const effectIds = armed.map((effect) => effect.id);
  if (effectIds.length === 0) return;
  await runEffectSweep(db, {
    kinds: NORMAL_RUNTIME_EFFECT_KINDS,
    effectIds,
    limit: effectIds.length,
  });
}

/** Eagerly attempt every durable cascade still attached to this goal. */
export async function dispatchPendingGoalCascadeEffects(db: AppDb, goalId: string): Promise<void> {
  const armed = await db
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(and(eq(taskEffects.taskId, goalId), eq(taskEffects.effectKind, "goal_cascade")));
  const effectIds = armed.map((effect) => effect.id);
  if (effectIds.length > 0) {
    await runEffectSweep(db, {
      kinds: NORMAL_RUNTIME_EFFECT_KINDS,
      effectIds,
      limit: effectIds.length,
    });
  }
}

function closureFor(input: ClaimTaskCloseTransitionInput): TaskClosure {
  switch (input.status) {
    case "completed":
      return { outcome: "success", cause: input.cause };
    case "cancelled":
      return { outcome: "abandoned", cause: input.cause };
    case "failed":
      return { outcome: "error", cause: input.cause };
  }
}

function hasArrivalOrderedTerminalAuthority(input: ClaimTaskCloseTransitionInput): boolean {
  return (
    input.ingress === "browser" ||
    input.ingress === "slack" ||
    (input.status === "completed" && input.cause === "pr_merged") ||
    (input.status === "cancelled" && input.cause === "pr_closed")
  );
}

/**
 * Claim the canonical terminal edge and atomically arm every shared terminal
 * side effect. The guarded kernel owns the Slack send lease, poll/dev-task
 * projections, TaskStateTransition event and receipt.
 */
export async function claimTaskCloseTransition(
  db: AppDb | Tx,
  taskId: string,
  input: ClaimTaskCloseTransitionInput,
) {
  return closeTaskWithLifecycleAttempt(db, taskId, input, 0);
}

/**
 * A root terminal command waits out a live pending-input send lease: the budget
 * outlasts the lease window. Exhaustion rethrows `TaskTerminalLeaseBusyError`.
 */
const TERMINAL_SEND_LEASE_CONTENTION_RETRY = {
  budgetMs: PENDING_INPUT_SEND_LEASE_MS + 2_000,
  baseDelayMs: 25,
  maxDelayMs: 250,
} as const satisfies ContentionRetryOptions;

/** A provider fact has no caller to refresh, so it re-reads the phase a few times. */
const PROVIDER_CLOSE_STALE_PHASE_RETRIES = 3;

function isProviderOrderedClose(input: ClaimTaskCloseTransitionInput): boolean {
  return (
    (input.status === "completed" && input.cause === "pr_merged") ||
    (input.status === "cancelled" && input.cause === "pr_closed")
  );
}

async function closeTaskWithLifecycleAttempt(
  db: AppDb | Tx,
  taskId: string,
  input: ClaimTaskCloseTransitionInput,
  attempt: number,
): Promise<typeof tasks.$inferSelect | null> {
  const resolvedState = await readTaskLifecycleState(db, taskId);
  const held = "$client" in db ? undefined : input.heldTask;
  const task =
    held?.id === taskId
      ? held
      : (await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1))[0];
  if (task === undefined) return null;
  const state = resolvedState;
  if (state === null || (state.phase === "closed" && !hasArrivalOrderedTerminalAuthority(input))) {
    return null;
  }

  const ownerMutations: TaskOwnerMutation[] =
    input.status === "cancelled"
      ? withExactDormantReleaseOwnerMutation(input.ownerMutations ?? [], task)
      : [...(input.ownerMutations ?? [])];
  const effects: TaskEffectIntent[] = [...(input.effects ?? [])];

  const closure = closureFor(input);
  // A setup task that no runtime can ever start fails before start.
  const failsBeforeStart =
    closure.outcome === "error" && closure.cause === "runtime" && input.ingress === "scheduler";
  if (
    state.phase === "setup" &&
    closure.outcome !== "abandoned" &&
    !failsBeforeStart &&
    !(closure.outcome === "success" && closure.cause === "user" && input.acceptedResult)
  ) {
    throw new Error("setup completion requires an accepted member Result");
  }
  const proposal = (() => {
    if (state.phase === "closed") {
      return { type: "close" as const, fromPhase: "execute" as const, closure };
    }
    if (state.phase !== "setup") {
      return { type: "close" as const, fromPhase: state.phase, closure };
    }
    if (closure.outcome === "abandoned" || failsBeforeStart) {
      return { type: "close" as const, fromPhase: "setup" as const, closure };
    }
    if (closure.outcome === "success" && closure.cause === "user") {
      return {
        type: "close" as const,
        fromPhase: "setup" as const,
        closure: { outcome: "success" as const, cause: "user" as const },
      };
    }
    throw new Error("setup completion requires a member Result");
  })();
  const replacementNotices = new EmittedSystemInputs();
  const commitPublication = input.commitPublication;
  let commitPublicationPending = false as boolean;
  const recoverTransition = async (error: Error) => {
    // A competing terminal command is a normal lost claim. Preserve stale
    // revision errors on live tasks so interactive callers refresh the phase.
    const latest = await readTaskLifecycleState(db, taskId);
    if (latest?.phase === "closed") return { recovered: null };
    // The phase was read before the task lock. A provider merge or close is
    // an arrival-ordered fact, so it rebuilds its proposal from the phase a
    // concurrent writer (a change request, a resubmission) just committed.
    if (
      error instanceof StaleTerminalProposalPhaseError &&
      isProviderOrderedClose(input) &&
      attempt < PROVIDER_CLOSE_STALE_PHASE_RETRIES
    ) {
      return { recovered: await closeTaskWithLifecycleAttempt(db, taskId, input, attempt + 1) };
    }
    throw error;
  };
  const settleTransition = () => {
    const runTransition = async (tx: Tx) => {
      commitPublicationPending = false;
      if (input.limitLockWaits) await limitLockWaits(tx);
      // The Canvas advisory lock precedes every task row, the goal's included.
      if (input.status === "cancelled" || input.status === "failed") {
        await lockCanvasTaskInTransaction(tx, taskId);
      }
      await input.beforeTaskLock?.(tx);
      // Running rounds are cancelled below, and a goal reviewer's stop is armed
      // on the goal, so the goal owner locks before the child task.
      const prefix = input.goalParentPrefix;
      if (prefix && (prefix.transaction !== db || prefix.taskId !== task.parentTaskId))
        throw new Error("terminal goal prefix belongs to another transaction or goal");
      if ("$client" in db) await acquireGoalChildEntry(tx, taskId, task.parentTaskId);
      else assertGoalChildEntry(tx, taskId, task.parentTaskId);
      const replacementHint = input.memberMerge
        ? await prelockCancelRoundOwnersWithReplacementHint(tx, taskId)
        : (await prelockCancelRoundOwnerTasks(tx, taskId), undefined);
      let replacementParentLocks: ReplacementStartFailureParentLocks | undefined;
      if (input.status === "completed" || input.status === "cancelled") {
        // A queued replacement has no first-assignment row yet, but its clean
        // terminal close still releases the source attempt and carried findings.
        // Take the goal prefix before the child task regardless of row presence.
        replacementParentLocks = await lockReplacementStartFailureParentRows(
          tx,
          taskId,
          replacementHint,
        );
      }
      const result = await runGuardedTerminalCommand(tx, {
        taskId,
        memberMergeReceiptId: input.memberMerge?.receiptId,
        commandId: input.commandId,
        ingress: input.ingress,
        actionOwner: input.actionOwner ?? { ownerKind: "task", ownerId: null },
        terminalEvidence: input.terminalEvidence,
        failureReason: input.failureReason,
        additionalExactStops: input.additionalExactStops,
        precondition: input.precondition,
        proposal,
        ownerMutations,
        effects,
        cleanup: {
          ...(input.purgeSessions ? { purgeSessions: true } : {}),
          ...(input.deleteAllUploads ? { deleteAllUploads: true } : {}),
          ...(input.reclaimWorktreesOnFailure ? { reclaimWorktreesOnFailure: true } : {}),
        },
        statusEvent: input.statusEvent,
        providerOccurredAt: input.providerOccurredAt,
        ...(input.closingResult ? { closingResult: input.closingResult } : {}),
      });
      if (!result.replayed && result.applied && input.acceptedResult !== undefined) {
        await tx
          .update(taskHandoffs)
          .set({
            noticeDueAt: new Date(),
            terminalResult: {
              attemptId: input.acceptedResult.attemptId,
              summary: input.acceptedResult.summary
                .slice(0, 24_000)
                .replace(/[\uD800-\uDBFF]$/u, ""),
            },
          })
          .where(
            and(
              eq(taskHandoffs.targetTaskId, taskId),
              eq(taskHandoffs.terminalStatus, input.status),
              sql`${taskHandoffs.terminalResult}->>'attemptId' IS NULL`,
            ),
          );
      }
      if (
        !result.replayed &&
        result.applied &&
        (input.status === "cancelled" || input.status === "failed")
      ) {
        await cancelOpenResultInTransaction(tx, {
          taskId,
          expectedCycle: state.cycle,
        });
      }
      if (
        !result.replayed &&
        result.applied &&
        input.status === "completed" &&
        input.cause === "pr_merged"
      ) {
        // A merge can only accept a `submitted` attempt. Anything else on the
        // closing cycle's open Result is settled here, so a follow-up cycle
        // never meets it.
        await cancelUnacceptableMergedResultInTransaction(tx, {
          taskId,
          expectedCycle: state.cycle,
        });
      }
      if (!result.replayed && result.applied) {
        // The closed task can stop being a Canvas destination.
        await requestCanvasSyncForTasks(tx, [taskId]);
      }
      if (!result.replayed && result.applied) {
        const rounds = await tx
          .select({ id: validationRounds.id })
          .from(validationRounds)
          .where(and(eq(validationRounds.taskId, taskId), eq(validationRounds.status, "running")))
          .orderBy(validationRounds.id);
        // The terminal command owns the cursor and its caller publishes the complete entity.
        for (const round of rounds) {
          await cancelRound(
            tx,
            {
              roundId: round.id,
              reason: `Task ${input.status} before validation completed.`,
              commandId: `${input.commandId}:cancel-round:${round.id}`,
            },
            enclosedValidationEntityPublication(
              new Set(["reducer", "validations", "todos", "result_attempts"]),
            ),
          );
        }
      }
      if (
        !result.replayed &&
        result.applied &&
        (input.status === "completed" || input.status === "cancelled")
      ) {
        await settleTerminalAgentSpawnRequests(tx, taskId);
        await terminallyRemovePendingInputsForTask(tx, {
          taskId,
          reason: "task_terminal",
          commandIdPrefix: `${input.commandId}:pending-input-terminal`,
          parentLocks: replacementParentLocks,
          emitted: replacementNotices,
          retainCoordinatorReviewDream: input.status === "completed",
          // The guarded terminal command locked the task row above.
          taskRowHeld: true,
        });
      }
      if (commitPublication && !result.replayed && result.applied) {
        commitPublicationPending = !collectPostcommitPublication(
          tx,
          `task-entity:${taskId}:zz-publish:terminal:${input.commandId}`,
          commitPublication,
        );
      }
      return result;
    };
    // An enclosing owner transaction must unwind its savepoint before recovery
    // can read the latest phase. Only a root command can wait for a send lease.
    return "$client" in db
      ? runCloseTransitionOnRoot(db, runTransition, recoverTransition)
      : db.transaction(runTransition).catch(recoverTransition);
  };
  const transition = await settleTransition();
  if ("recovered" in transition) return transition.recovered;
  if (transition.replayed) return null;
  if (!transition.applied) {
    const [unchanged] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    return unchanged ?? null;
  }
  if (input.memberMerge && transition.memberMergeReceiptEffectId) {
    input.memberMerge.applied(transition.eventId, transition.memberMergeReceiptEffectId);
  }

  if ("$client" in db) {
    if (commitPublication && commitPublicationPending) await commitPublication(db);
    await replacementNotices.publish(db);
    await recycleTerminalizedGoalValidatorsForTask(db, taskId);
    // A close whose owner set outgrew one proposal armed a continuation for the
    // rest; give it the same eager first attempt the cascade gets.
    await dispatchTerminalTeardownBackfillOnRoot(db, taskId);
  }

  // Goal teardown is a leased outbox effect because every child terminal edge
  // must carry the exact callback lease as its causal evidence. Give the newly
  // armed effect one eager attempt for the synchronous UI/MCP contract; the
  // durable sweeper remains the retry owner after a crash or partial cascade.
  if (isOrchestrationParentKind(task.kind) && "$client" in db) {
    await dispatchPendingGoalCascadeEffects(db, task.id);
  }

  if (held?.id === taskId) return held;
  const [updated] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
  return updated ?? null;
}

async function runCloseTransitionOnRoot<T, TRecovered>(
  root: AppDb,
  run: (tx: Tx) => Promise<T>,
  recover: (error: Error) => Promise<TRecovered>,
): Promise<T | TRecovered> {
  return retryWhileBusy(() => withNotificationPublicationTransaction(root, run), {
    ...TERMINAL_SEND_LEASE_CONTENTION_RETRY,
    isBusy: (error) => error instanceof TaskTerminalLeaseBusyError,
  }).catch(recover);
}

async function dispatchTerminalTeardownBackfillOnRoot(root: AppDb, taskId: string): Promise<void> {
  await dispatchPendingTeardownBackfill(root, taskId).catch((error: Error) => {
    console.warn(`[terminal] cleanup backfill dispatch for ${taskId}:`, error);
  });
}
