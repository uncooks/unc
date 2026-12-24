import { machineGuard, progressMachineInput } from "@/server/integrations/forge/machine-progress";
import {
  reclaimExpiredFrames,
  scalarRecoveryAllowed,
  afterDisposition,
  transportGuard,
} from "./input-transport";
import {
  childInputAdmission,
  lockLinkedChildInputParent,
  authorizePendingLinkedChildInput,
} from "./linked-child-input-authority";
import { obsoleteResolvedNoticeInTransaction } from "@/server/engine/memory/conflict-materialization";
import { recordConsumedGoalQuestionNotice } from "./goal-question-notice";
import { rearmIntegrationInputsOnTerminal } from "@/server/integrations/routing/claim-lifecycle";
import {
  requestPendingInputDrain,
  ensurePendingInputsDrainable,
  pendingInputDrainFollowup,
} from "@/server/engine/delivery";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import { OwnerContext } from "@/server/task-state/owner-context";
import type { PendingInputDrainProgress } from "./delivery";
import { TaskTerminalLeaseBusyError } from "@/server/task-state/terminal-lease";
import { withTaskTerminalLeaseRetry } from "@/server/db/retry";
import {
  lockDecisionRuntimeOwner,
  settleDecisionRuntimeInput,
  resetDecisionRuntimeInput,
} from "@/server/integrations/routing/decision-runtime-order";
import { pendingHandoffId, settleRemovedHandoffInput } from "./handoff-return-inputs";
import { parentFirstTaskOrder, rootCollabTaskSql } from "@/server/task-state/task-batch-locks";
import { armMemoryRetentionAfterPinRelease } from "@/server/engine/memory/stage-retention";
import { armTaskQuiescence, armTaskDataRetention } from "@/server/scheduler/due-work-producers";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { CLOSED_SUCCESS_INPUT_KINDS } from "@/server/engine/closed-task-input-admission";
import { lockGoalResultReviewConsumption } from "./goal-result-review";
import type { ValidationRemovalLocks } from "./validation-rounds";

import type { RuntimeStageResult } from "@/server/scheduler/types";
import { waitOnlyRecipientSql } from "@/server/engine/agent-input-capability";
/* oxlint-disable unc/no-owner-write-outside-task-boundary */
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { timestamptzArg } from "@/server/db/clock-arg";
import type { ChatDeliveryFailureCause } from "@/server/db/json-types";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  events,
  pendingAgentInputs,
  resultAttempts,
  taskStates,
  tasks,
  validations,
} from "@/server/db/schema";
import {
  collectTaskEventPublication,
  insertTaskEventRow,
  insertTaskEventRowIfAbsent,
  insertTaskEventRowsIfAbsent,
  publishInsertedTaskEvent,
  publishInsertedTaskEventToUi,
} from "@/server/engine/events";
import { isRuntimeConnected, authorityForRuntime } from "@/server/runtime/connection";

import {
  closeUnconsumedReplacementStartFailure,
  lockReplacementStartFailureParentRows,
  type ReplacementStartFailureOutcome,
  type ReplacementStartFailureParentLocks,
} from "@/server/engine/goal-child-replacement-start-failure";
import {
  COVERING_USER_ACT_EVENT_TYPES,
  EmittedSystemInputs,
} from "@/server/engine/pending-input-insert";
import { restoreCoveredAttachmentNoticesInTransaction } from "@/server/engine/document-attachments";
import { deferAfterCommit } from "@/server/task-state/effects/deferred-dispatch";
import type { PendingInputDispatchClaimIdentity } from "@/server/engine/delivery";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import type { Tx } from "@/server/task-state/tx";
import { endActivePollGuardrailEpisodeInTransaction } from "@/server/engine/poll-guardrails";
import {
  reservePendingInputCancellation,
  reservePendingInputCancellations,
} from "./pending-input-cancellations";
import { claimTaskCloseTransition } from "./close-transition";

export interface PendingInputExecutionIdentity {
  agentId: number;
  executionGeneration: number;
  spawnIncarnationId: string;
}

export interface DeliveredInputIdentity extends PendingInputExecutionIdentity {
  deliveryAttemptId: string;
}

export function pendingInputSuppressionKey(pendingInputId: string): string {
  return `system-input-terminal:${pendingInputId}`;
}

export type PendingInputTerminalRemovalReason =
  | "consumed"
  | "dropped"
  | "ttl"
  | "task_terminal"
  | "deliberate_stop";

export type PendingInputTerminalRemovalIdentity =
  | PendingInputDispatchClaimIdentity
  | {
      id: string;
      /** The all-null database constraint makes this a complete unclaimed identity. */
      deliveryAttemptId: null;
      sentSpawnIncarnationId: null;
    };

export function pendingInputTerminalRemovalIdentity(input: {
  id: string;
  deliveryAttemptId: string | null;
  sentSpawnIncarnationId: string | null;
}): PendingInputTerminalRemovalIdentity {
  if (input.deliveryAttemptId === null && input.sentSpawnIncarnationId === null) {
    return { id: input.id, deliveryAttemptId: null, sentSpawnIncarnationId: null };
  }
  if (input.deliveryAttemptId !== null && input.sentSpawnIncarnationId !== null) {
    return {
      id: input.id,
      deliveryAttemptId: input.deliveryAttemptId,
      sentSpawnIncarnationId: input.sentSpawnIncarnationId,
    };
  }
  throw new Error("pending input has an incomplete terminal-removal identity");
}

export interface PendingInputReplacementFailure {
  executionGeneration: number;
  spawnIncarnationId: string | null;
  error: string;
  commandId: string;
  parentLocks?: ReplacementStartFailureParentLocks;
  emitted?: EmittedSystemInputs;
}

export interface PendingInputTerminalRemovalResult {
  removed: boolean;
  replacementOutcome?: ReplacementStartFailureOutcome;
  failureEvent?: NonNullable<Awaited<ReturnType<typeof insertTaskEventRow>>>;
}

interface PendingInputPurgeReplacementFailure {
  executionGeneration: number;
  spawnIncarnationId: string;
  error: string;
  commandIdPrefix: string;
  parentLocks?: ReplacementStartFailureParentLocks;
  emitted?: EmittedSystemInputs;
}

const terminalIdentityWhere = (identity: PendingInputTerminalRemovalIdentity) =>
  and(
    eq(pendingAgentInputs.id, identity.id),
    identity.deliveryAttemptId === null
      ? isNull(pendingAgentInputs.deliveryAttemptId)
      : eq(pendingAgentInputs.deliveryAttemptId, identity.deliveryAttemptId),
    identity.sentSpawnIncarnationId === null
      ? isNull(pendingAgentInputs.sentSpawnIncarnationId)
      : eq(pendingAgentInputs.sentSpawnIncarnationId, identity.sentSpawnIncarnationId),
    identity.deliveryAttemptId === null
      ? isNull(pendingAgentInputs.dispatchClaimedAt)
      : isNotNull(pendingAgentInputs.dispatchClaimedAt),
  );

/**
 * The only claim-model terminal row removal seam.
 *
 * The exact current claim wins the delete. Domain delivery markers and a
 * UserChat failure event are committed beside it. Callers removing a first
 * assignment for anything other than consumption must supply enough evidence
 * to close a replacement whose first turn can no longer begin.
 */
export async function terminallyRemovePendingInput(
  tx: AppDbOrTx,
  input: Parameters<typeof removePendingInput>[1],
): Promise<PendingInputTerminalRemovalResult> {
  return removePendingInput(tx, input);
}

async function removePendingInput(
  tx: AppDbOrTx,
  input: {
    identity: PendingInputTerminalRemovalIdentity;
    reason: PendingInputTerminalRemovalReason;
    /** Exact runtime consumption/drop receipts already settle their held copy. */
    runtimeCopySettled?: boolean;
    correlatedConsumption?: DeliveredInputIdentity;
    cause?: ChatDeliveryFailureCause;
    replacementFailure?: PendingInputReplacementFailure;
    /**
     * The row left the queue unsent while its recipient still takes input
     * (a withdrawn or refused source): reserve the attachment notices it
     * stood in for. A collector receives their events; `true` publishes them
     * with this transaction.
     */
    restoreCoveredNotices?: true | EmittedSystemInputs;
  },
  lockedCandidate?: typeof pendingAgentInputs.$inferSelect,
  heldOwners?: { recipientTaskId: string; sourceChildTaskId: string },
): Promise<PendingInputTerminalRemovalResult> {
  if ("$client" in tx) {
    const committed = await withTaskTerminalLeaseRetry(tx, () =>
      tx.transaction(async (writer) => {
        const emitted = new EmittedSystemInputs();
        const result = await terminallyRemovePendingInput(writer, {
          ...input,
          ...(input.replacementFailure
            ? { replacementFailure: { ...input.replacementFailure, emitted } }
            : {}),
        });
        return { result, emitted };
      }),
    );
    if (input.replacementFailure?.emitted)
      input.replacementFailure.emitted.addCommitted(committed.emitted);
    else await committed.emitted.publish(tx);
    return committed.result;
  }

  const candidate =
    lockedCandidate ??
    (
      await tx
        .select()
        .from(pendingAgentInputs)
        .where(terminalIdentityWhere(input.identity))
        .limit(1)
    )[0];
  if (!candidate) return { removed: false };
  const guard = transportGuard(candidate);
  if (machineGuard(candidate) && input.reason === "consumed") {
    const observed = input.correlatedConsumption,
      a = guard?.attempt;
    if (
      !input.runtimeCopySettled ||
      !observed ||
      a?.phase !== "possible_send" ||
      observed.deliveryAttemptId !== a.attemptId ||
      observed.agentId !== a.agentId ||
      observed.spawnIncarnationId !== a.incarnation ||
      observed.executionGeneration !== a.executionGeneration
    )
      return { removed: false };
  }
  if (
    guard?.attempt?.phase === "possible_send" &&
    candidate.dispatchClaimedAt &&
    !input.runtimeCopySettled
  ) {
    const [recover] = await tx
      .select({ ok: scalarRecoveryAllowed() })
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.id, candidate.id));
    if (!recover?.ok) return { removed: false };
  }
  if (input.reason === "consumed") {
    const permission = await childInputAdmission(tx, candidate);
    await lockLinkedChildInputParent(tx, permission);
    if (!(await authorizePendingLinkedChildInput(tx, candidate, permission)))
      return { removed: false };
  }
  await lockDecisionRuntimeOwner(tx, candidate);
  if (pendingHandoffId(candidate)) {
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, candidate.taskId))
      .for(TASK_ROW_LOCK);
    if (input.reason === "consumed") {
      const receipt = input.correlatedConsumption;
      if (
        !receipt ||
        !input.runtimeCopySettled ||
        candidate.deliveryAttemptId !== receipt.deliveryAttemptId ||
        candidate.sentSpawnIncarnationId !== receipt.spawnIncarnationId ||
        candidate.targetAgentId !== receipt.agentId
      )
        throw new Error("handoff return consumption requires a correlated runtime receipt");
      const [owner] = await tx
        .select({ id: agents.id })
        .from(agents)
        .where(
          and(
            eq(agents.id, receipt.agentId),
            eq(agents.executionGeneration, receipt.executionGeneration),
            eq(agents.turnIncarnationId, receipt.spawnIncarnationId),
          ),
        )
        .for("update");
      if (!owner) return { removed: false };
    }
  }

  if (candidate.materialization) {
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, candidate.taskId))
      .for(TASK_ROW_LOCK);
    await tx
      .select({ taskId: taskStates.taskId })
      .from(taskStates)
      .where(eq(taskStates.taskId, candidate.taskId))
      .for("update");
    if (input.reason !== "consumed") {
      if (
        await obsoleteResolvedNoticeInTransaction(tx, {
          taskId: candidate.taskId,
          pendingInputId: candidate.id,
          recipientAgentId: candidate.targetAgentId,
          heads: candidate.materialization.heads,
        })
      )
        return { removed: true };
      // Live conflict notices are obligations, not TTL or terminal cleanup candidates.
      if (input.reason === "dropped" && input.runtimeCopySettled === true) {
        await tx
          .update(pendingAgentInputs)
          .set({
            dispatchClaimedAt: null,
            deliveryAttemptId: null,
            sentSpawnIncarnationId: null,
          })
          .where(terminalIdentityWhere(input.identity));
      }
      return { removed: false };
    }
  }

  // Unclaimed input and runtime drop receipts prove the dream never started.
  // Lock its owners before deleting the row, in the same order as dream admission.
  const releasesDream =
    candidate.kind === "memory_review" &&
    candidate.dispatchGuard?.kind === "dream" &&
    input.reason !== "consumed" &&
    (candidate.dispatchClaimedAt === null ||
      (input.reason === "dropped" && input.runtimeCopySettled === true));
  if (releasesDream) {
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, candidate.taskId))
      .for(TASK_ROW_LOCK);
    await tx
      .select({ taskId: taskStates.taskId })
      .from(taskStates)
      .where(eq(taskStates.taskId, candidate.taskId))
      .for("update");
    await tx
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.id, candidate.targetAgentId), eq(agents.taskId, candidate.taskId)))
      .for("update");
  }

  if (
    input.reason === "consumed" &&
    candidate.kind === "goal_child_notice" &&
    candidate.sourceChildTaskId &&
    candidate.refId?.startsWith("goal-child-question:")
  ) {
    await recordConsumedGoalQuestionNotice(tx, {
      childTaskId: candidate.sourceChildTaskId,
      goalTaskId: candidate.taskId,
      questionId: candidate.refId.slice("goal-child-question:".length),
    });
  }

  const removedAt = new Date();
  let removedByTransition = false;
  let replacementOutcome: ReplacementStartFailureOutcome | undefined;
  const initialAssignment =
    candidate.notificationId?.startsWith("first-start-assignment:") === true;
  if (initialAssignment && input.reason !== "consumed") {
    const [task] = await tx
      .select({ replacementSourceAttemptId: tasks.replacementSourceAttemptId })
      .from(tasks)
      .where(eq(tasks.id, candidate.taskId))
      .limit(1);
    if (task && task.replacementSourceAttemptId !== null) {
      const failure = input.replacementFailure;
      if (!failure) {
        throw new Error(
          "terminal removal of an unconsumed replacement assignment requires failure evidence",
        );
      }
      const emitted = failure.emitted ?? new EmittedSystemInputs();
      const outcome = await closeUnconsumedReplacementStartFailure(tx, {
        taskId: candidate.taskId,
        agentId: candidate.targetAgentId,
        executionGeneration: failure.executionGeneration,
        spawnIncarnationId: failure.spawnIncarnationId,
        error: failure.error,
        commandId: failure.commandId,
        assignment: candidate,
        parentLocks: failure.parentLocks,
        emitted,
      });
      if (outcome === "owner_changed" || outcome === "not_replacement") {
        throw new Error(`replacement start-failure settlement declined: ${outcome}`);
      }
      replacementOutcome = outcome;
      removedByTransition = outcome === "closed";
      if (outcome === "assignment_consumed") {
        await tx
          .update(tasks)
          .set({ initialAssignmentHandedOffAt: removedAt })
          .where(and(eq(tasks.id, candidate.taskId), isNull(tasks.initialAssignmentHandedOffAt)));
        OwnerContext.bound(tx)?.invalidate(tx, "task", candidate.taskId, [
          "initialAssignmentHandedOffAt",
        ]);
      }
      if (failure.emitted === undefined && emitted.size > 0) {
        throw new Error("replacement terminal removal requires an emitted-event collector");
      }
    }
  }

  const deleted = await tx
    .delete(pendingAgentInputs)
    .where(terminalIdentityWhere(input.identity))
    .returning();
  if (deleted.length !== 1) {
    return { removed: removedByTransition, ...(replacementOutcome ? { replacementOutcome } : {}) };
  }

  await settleDecisionRuntimeInput(tx, candidate);
  const removed = deleted[0];
  if (removed && machineGuard(removed))
    await progressMachineInput(tx, removed, input.reason === "consumed");
  if (removed && (transportGuard(removed) || removed.integrationDeliveryId))
    await afterDisposition(tx, removed, input.reason === "task_terminal");
  if (removed?.dispatchGuard?.kind === "forge_assignment" && input.reason !== "consumed") {
    const generation = removed.dispatchGuard.executionGeneration;
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Terminal disposition of the exact pending assignment.
    const [refused] = await tx
      .update(tasks)
      .set({
        integrationProvenance: sql`jsonb_set(${tasks.integrationProvenance},'{forgeAssignment,refused}','true')`,
      })
      .where(
        and(
          eq(tasks.id, removed.taskId),
          isNull(tasks.initialAssignmentHandedOffAt),
          sql`${tasks.integrationProvenance}#>>'{forgeAssignment,pendingId}'=${removed.id}`,
          sql`${tasks.integrationProvenance}#>>'{forgeAssignment,agentId}'=${String(removed.targetAgentId)}`,
          sql`${tasks.integrationProvenance}#>>'{forgeAssignment,executionGeneration}'=${String(generation)}`,
        ),
      )
      .returning({ id: tasks.id });
    if (refused && input.reason === "dropped") {
      // Archive may reopen on a new execution before the old assignment leaves the FIFO.
      // Retire that assignment, but only its own execution can fail the task.
      const [owner] = await tx
        .select({ id: agents.id })
        .from(agents)
        .where(
          and(
            eq(agents.taskId, removed.taskId),
            eq(agents.id, removed.targetAgentId),
            eq(agents.executionGeneration, generation),
          ),
        )
        .for("update");
      if (owner) await failForgeAssignment(tx, removed.taskId, removed.id);
    }
  }
  if (removed && input.restoreCoveredNotices && input.reason !== "consumed") {
    const restored =
      input.restoreCoveredNotices === true
        ? new EmittedSystemInputs()
        : input.restoreCoveredNotices;
    await restoreCoveredAttachmentNoticesInTransaction(
      tx,
      removed.coveredAttachmentNotices,
      restored,
    );
    if (input.restoreCoveredNotices === true) {
      restored.collectIn(tx);
      if (restored.size > 0)
        deferAfterCommit("covered attachment notice publication", (db) => restored.publish(db));
    }
  }
  if (removed) await settleRemovedHandoffInput(tx, removed, input.reason, removedAt);
  if (removed) {
    const [target] =
      heldOwners?.recipientTaskId === removed.taskId
        ? [{ taskId: removed.taskId }]
        : await tx
            .select({ taskId: agents.taskId })
            .from(agents)
            .where(eq(agents.id, removed.targetAgentId))
            .limit(1);
    await declareTaskEntitySources(tx, target?.taskId ?? removed.taskId, ["pending_agent_inputs"]);
  }
  if (removed && input.reason !== "consumed") {
    // SystemInputs carrying this row, plus the person's covering act. The act
    // goes first: it is the row chat marks when shown.
    const covered = await tx
      .select({ id: events.id, eventType: events.eventType })
      .from(events)
      .where(
        and(
          eq(events.taskId, removed.taskId),
          or(
            and(
              eq(events.eventType, "SystemInput"),
              or(
                sql`${events.payload}->>'pendingInputId' = ${removed.id}`,
                removed.triggeringEventId ? eq(events.id, removed.triggeringEventId) : undefined,
              ),
            ),
            removed.triggeringEventId
              ? and(
                  eq(events.id, removed.triggeringEventId),
                  inArray(events.eventType, [...COVERING_USER_ACT_EVENT_TYPES]),
                )
              : undefined,
          ),
        ),
      );
    const correlated = [
      ...covered.filter(({ eventType }) => eventType !== "SystemInput"),
      ...covered.filter(({ eventType }) => eventType === "SystemInput"),
    ];
    if (correlated.length) {
      const recorded = await insertTaskEventRowIfAbsent(tx, {
        taskId: removed.taskId,
        agentId: removed.targetAgentId,
        source: "system",
        eventType: "SystemInputSuppressed",
        ...(heldOwners ? { publication: "caller" as const } : {}),
        dedupeKey: pendingInputSuppressionKey(removed.id),
        payload: {
          type: "SystemInputSuppressed",
          pendingInputId: removed.id,
          systemInputEventIds: correlated.map(({ id }) => id),
          reason: input.reason,
          status:
            removed.dispatchClaimedAt === null || input.runtimeCopySettled === true
              ? "not_delivered"
              : "cancellation_unconfirmed",
        },
      });
      if (recorded.inserted) {
        if (heldOwners) {
          // The exact completion boundary captures the goal and publishes its card.
          // This suppression still draws its transcript row, without another refill.
          if (
            !collectPostcommitPublication(tx, `task-event:${recorded.row.id}`, (root) =>
              publishInsertedTaskEventToUi(root, recorded.row).then(() => undefined),
            )
          )
            throw new Error("question settlement requires a collecting transaction");
        } else await collectTaskEventPublication(tx, recorded.row);
      }
    }
  }
  const dreamGuard = removed?.dispatchGuard;
  if (releasesDream && removed && dreamGuard?.kind === "dream") {
    // Non-delivery leaves review eligibility open. A newer dream keeps its claim.
    await tx
      .update(agents)
      .set({ dreamingRequestedAt: null })
      .where(
        and(
          eq(agents.id, removed.targetAgentId),
          eq(agents.taskId, removed.taskId),
          eq(agents.executionGeneration, dreamGuard.executionGeneration),
          eq(agents.turnIncarnationId, dreamGuard.spawnIncarnationId),
          eq(agents.dreamingRequestedAt, new Date(dreamGuard.dreamingRequestedAt)),
        ),
      );
  }
  if (
    removed &&
    !input.runtimeCopySettled &&
    removed.deliveryAttemptId !== null &&
    removed.sentSpawnIncarnationId !== null
  ) {
    await reservePendingInputCancellation(tx, {
      agentId: removed.targetAgentId,
      deliveryAttemptId: removed.deliveryAttemptId,
      spawnIncarnationId: removed.sentSpawnIncarnationId,
    });
  }

  if (deleted[0]?.sourceChildTaskId)
    await armTaskDataRetention(tx, deleted[0].sourceChildTaskId, {
      taskAlreadyLocked: heldOwners?.sourceChildTaskId === deleted[0].sourceChildTaskId,
    });
  if (removed?.materialization) await armMemoryRetentionAfterPinRelease(tx, removed.taskId);

  if (candidate.chatOrigin) {
    const origin = candidate.chatOrigin;
    const common = { triggeringEventId: origin.userChatEventId, attemptId: origin.attemptId };
    const payload =
      input.reason === "consumed"
        ? { type: "UserChatAttemptDelivered" as const, ...common, recipient: origin.recipient }
        : origin.recipient
          ? {
              type: "UserChatRouteFailed" as const,
              ...common,
              recipient: origin.recipient,
              cause:
                input.reason === "deliberate_stop"
                  ? ("stopped" as const)
                  : input.cause === "deliberate_stop"
                    ? ("stopped" as const)
                    : (input.cause ??
                      (input.reason === "ttl" ? ("ttl" as const) : ("refused" as const))),
            }
          : {
              type: "UserChatDeliveryFailed" as const,
              ...common,
              reason: input.reason === "ttl" ? ("ttl" as const) : ("dropped" as const),
              cause:
                input.cause ??
                (input.reason === "deliberate_stop"
                  ? ("deliberate_stop" as const)
                  : input.reason === "ttl"
                    ? ("ttl" as const)
                    : ("refused" as const)),
            };
    const recorded = await insertTaskEventRowIfAbsent(tx, {
      taskId: candidate.taskId,
      agentId: candidate.targetAgentId,
      eventType: payload.type,
      source: "system",
      payload,
      dedupeKey: `chat-input-terminal:${candidate.id}`,
    });
    if (recorded.inserted) await collectTaskEventPublication(tx, recorded.row);
  }

  if (input.reason === "consumed") {
    if (initialAssignment) {
      await tx
        .update(tasks)
        .set({ initialAssignmentHandedOffAt: removedAt })
        .where(and(eq(tasks.id, candidate.taskId), isNull(tasks.initialAssignmentHandedOffAt)));
      OwnerContext.bound(tx)?.invalidate(tx, "task", candidate.taskId, [
        "initialAssignmentHandedOffAt",
      ]);
    }
    let deliveredValidationId = /^validation:([^:]+):assignment$/.exec(
      candidate.notificationId ?? "",
    )?.[1];
    if (
      !deliveredValidationId &&
      candidate.chatOrigin &&
      candidate.kind === "question" &&
      candidate.refId
    ) {
      const [pass] = await tx
        .select({ id: validations.id })
        .from(validations)
        .where(
          and(
            eq(validations.taskId, candidate.taskId),
            eq(validations.assignmentTodoId, candidate.refId),
          ),
        )
        .limit(1);
      deliveredValidationId = pass?.id;
    }
    if (deliveredValidationId) {
      await tx
        .update(validations)
        .set({ deliveredAt: removedAt })
        .where(and(eq(validations.id, deliveredValidationId), isNull(validations.deliveredAt)));
    }
    return { removed: true, ...(replacementOutcome ? { replacementOutcome } : {}) };
  }
  if (
    (input.reason === "dropped" || input.reason === "ttl" || input.reason === "deliberate_stop") &&
    candidate.triggeringEventId !== null &&
    candidate.chatOrigin === null
  ) {
    const [trigger] = await tx
      .select({ id: events.id })
      .from(events)
      .where(
        and(
          eq(events.id, candidate.triggeringEventId),
          eq(events.taskId, candidate.taskId),
          eq(events.eventType, "UserChat"),
        ),
      )
      .limit(1);
    if (trigger) {
      const inserted = await insertTaskEventRowIfAbsent(tx, {
        taskId: candidate.taskId,
        agentId: candidate.targetAgentId,
        eventType: "UserChatDeliveryFailed",
        source: "system",
        payload: {
          type: "UserChatDeliveryFailed",
          triggeringEventId: candidate.triggeringEventId,
          reason: input.reason === "ttl" ? "ttl" : "dropped",
          cause: input.cause ?? (input.reason === "dropped" ? "refused" : input.reason),
          attemptId: candidate.triggeringEventId,
        },
        dedupeKey: `pending-input-terminal:${candidate.id}:${input.reason}`,
      });
      if (inserted.inserted) await collectTaskEventPublication(tx, inserted.row);
      return {
        removed: true,
        ...(replacementOutcome ? { replacementOutcome } : {}),
        failureEvent: inserted.row ?? undefined,
      };
    }
  }
  return { removed: true, ...(replacementOutcome ? { replacementOutcome } : {}) };
}

/** Exact-claim match against a VALUES list; NULL claim columns match NULL. */
function terminalIdentitiesWhere(identities: readonly PendingInputTerminalRemovalIdentity[]): SQL {
  const values = sql.join(
    identities.map(
      (identity) =>
        sql`(${identity.id}::text, ${identity.deliveryAttemptId}::text, ${identity.sentSpawnIncarnationId}::text)`,
    ),
    sql`, `,
  );
  return sql`EXISTS (SELECT 1 FROM (VALUES ${values}) AS v(id, delivery_attempt_id, sent_spawn_incarnation_id)
    WHERE v.id = ${pendingAgentInputs.id}
      AND v.delivery_attempt_id IS NOT DISTINCT FROM ${pendingAgentInputs.deliveryAttemptId}
      AND v.sent_spawn_incarnation_id IS NOT DISTINCT FROM ${pendingAgentInputs.sentSpawnIncarnationId}
      AND (${pendingAgentInputs.dispatchClaimedAt} IS NULL) = (v.delivery_attempt_id IS NULL))`;
}

/**
 * Rows whose terminal removal carries per-row domain work: integration
 * decision order, handoff returns, conflict materializations, chat delivery
 * outcomes, replacement first assignments and dream releases.
 */
function needsPerRowTerminalRemoval(row: typeof pendingAgentInputs.$inferSelect): boolean {
  return (
    row.integrationDeliveryId !== null ||
    pendingHandoffId(row) !== null ||
    row.materialization !== null ||
    row.chatOrigin !== null ||
    row.triggeringEventId !== null ||
    row.notificationId?.startsWith("first-start-assignment:") === true ||
    (row.kind === "memory_review" && row.dispatchGuard?.kind === "dream")
  );
}

/**
 * `terminallyRemovePendingInput` for a set of exact identities whose runtime
 * copies are not settled (owner prompts dropped by a cancellation or verdict,
 * a terminal task's remaining queue).
 * Rows with per-row domain work take the single-row seam first; the rest are
 * locked in id order, deleted, and settled as sets. Returns the removed ids.
 */
export async function terminallyRemovePendingInputs(
  tx: Tx,
  input: {
    identities: readonly PendingInputTerminalRemovalIdentity[];
    reason: Extract<
      PendingInputTerminalRemovalReason,
      "dropped" | "task_terminal" | "deliberate_stop"
    >;
    cause?: ChatDeliveryFailureCause;
    validationLocks?: ValidationRemovalLocks;
  },
): Promise<string[]> {
  if (input.identities.length === 0) return [];
  const candidates = await tx
    .select()
    .from(pendingAgentInputs)
    .where(terminalIdentitiesWhere(input.identities))
    .orderBy(asc(pendingAgentInputs.id));
  const removedIds: string[] = [];
  const plain: PendingInputTerminalRemovalIdentity[] = [];
  for (const candidate of candidates) {
    if (!needsPerRowTerminalRemoval(candidate)) {
      plain.push(pendingInputTerminalRemovalIdentity(candidate));
      continue;
    }
    const result = await terminallyRemovePendingInput(tx, {
      identity: pendingInputTerminalRemovalIdentity(candidate),
      reason: input.reason,
      ...(input.cause ? { cause: input.cause } : {}),
    });
    if (result.removed) removedIds.push(candidate.id);
  }
  if (plain.length === 0) return removedIds;
  const where = terminalIdentitiesWhere(plain);
  if (
    !input.validationLocks ||
    !plain.every(({ id }) => input.validationLocks?.holdsInput(tx, id))
  ) {
    await tx
      .select({ id: pendingAgentInputs.id })
      .from(pendingAgentInputs)
      .where(where)
      .orderBy(asc(pendingAgentInputs.id))
      .for("update");
  }
  const removed = (await tx.delete(pendingAgentInputs).where(where).returning()).sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
  if (removed.length === 0) return removedIds;
  removedIds.push(...removed.map((row) => row.id));

  const targets = await tx
    .select({ id: agents.id, taskId: agents.taskId })
    .from(agents)
    .where(inArray(agents.id, [...new Set(removed.map((row) => row.targetAgentId))]));
  const targetTask = new Map(targets.map((target) => [target.id, target.taskId]));
  for (const taskId of [
    ...new Set(removed.map((row) => targetTask.get(row.targetAgentId) ?? row.taskId)),
  ].sort())
    await declareTaskEntitySources(tx, taskId, ["pending_agent_inputs"]);

  const covered = await tx
    .select({
      id: events.id,
      taskId: events.taskId,
      pendingInputId: sql<string>`${events.payload}->>'pendingInputId'`,
    })
    .from(events)
    .where(
      and(
        inArray(events.taskId, [...new Set(removed.map((row) => row.taskId))]),
        eq(events.eventType, "SystemInput"),
        inArray(
          sql`${events.payload}->>'pendingInputId'`,
          removed.map((row) => row.id),
        ),
      ),
    )
    .orderBy(asc(events.id));
  const suppressed = removed.flatMap((row) => {
    const systemInputEventIds = covered
      .filter((event) => event.taskId === row.taskId && event.pendingInputId === row.id)
      .map((event) => event.id);
    if (systemInputEventIds.length === 0) return [];
    return [
      {
        taskId: row.taskId,
        agentId: row.targetAgentId,
        source: "system" as const,
        eventType: "SystemInputSuppressed",
        dedupeKey: pendingInputSuppressionKey(row.id),
        payload: {
          type: "SystemInputSuppressed" as const,
          pendingInputId: row.id,
          systemInputEventIds,
          reason: input.reason,
          status:
            row.dispatchClaimedAt === null
              ? ("not_delivered" as const)
              : ("cancellation_unconfirmed" as const),
        },
      },
    ];
  });
  for (const row of await insertTaskEventRowsIfAbsent(tx, suppressed))
    await collectTaskEventPublication(tx, row);

  await reservePendingInputCancellations(
    tx,
    removed.flatMap((row) =>
      row.deliveryAttemptId !== null && row.sentSpawnIncarnationId !== null
        ? [
            {
              agentId: row.targetAgentId,
              deliveryAttemptId: row.deliveryAttemptId,
              spawnIncarnationId: row.sentSpawnIncarnationId,
            },
          ]
        : [],
    ),
    input.validationLocks,
  );
  for (const childId of [
    ...new Set(removed.flatMap((row) => (row.sourceChildTaskId ? [row.sourceChildTaskId] : []))),
  ].sort())
    await armTaskDataRetention(tx, childId);
  return removedIds;
}

/** Purge a deliberately stopped agent's inputs while retaining its exact current dream. */
export async function terminallyRemovePendingInputsForAgent(
  tx: AppDbOrTx,
  input: {
    taskId: string;
    agentId: number;
    reason: Extract<PendingInputTerminalRemovalReason, "deliberate_stop">;
    cause?: ChatDeliveryFailureCause;
    additionalRefIds?: readonly string[];
    replacementFailure?: PendingInputPurgeReplacementFailure;
    retainDream?: {
      executionGeneration: number;
      spawnIncarnationId: string;
      dreamingRequestedAt: string;
    };
  },
): Promise<(typeof pendingAgentInputs.$inferSelect)[]> {
  const rows = await tx
    .select()
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.taskId, input.taskId),
        input.additionalRefIds && input.additionalRefIds.length > 0
          ? or(
              eq(pendingAgentInputs.targetAgentId, input.agentId),
              inArray(pendingAgentInputs.refId, [...input.additionalRefIds]),
            )
          : eq(pendingAgentInputs.targetAgentId, input.agentId),
      ),
    )
    .orderBy(asc(pendingAgentInputs.id))
    .for("update");
  const removed: (typeof pendingAgentInputs.$inferSelect)[] = [];
  for (const row of rows) {
    const guard = row.dispatchGuard;
    if (
      input.retainDream &&
      row.targetAgentId === input.agentId &&
      row.kind === "memory_review" &&
      guard?.kind === "dream" &&
      guard.executionGeneration === input.retainDream.executionGeneration &&
      guard.spawnIncarnationId === input.retainDream.spawnIncarnationId &&
      guard.dreamingRequestedAt === input.retainDream.dreamingRequestedAt
    )
      continue;
    const result = await terminallyRemovePendingInput(tx, {
      identity: pendingInputTerminalRemovalIdentity(row),
      reason: input.reason,
      ...(input.cause ? { cause: input.cause } : {}),
      ...(input.replacementFailure && row.targetAgentId === input.agentId
        ? {
            replacementFailure: {
              executionGeneration: input.replacementFailure.executionGeneration,
              spawnIncarnationId: input.replacementFailure.spawnIncarnationId,
              error: input.replacementFailure.error,
              commandId: `${input.replacementFailure.commandIdPrefix}:${row.id}`,
              parentLocks: input.replacementFailure.parentLocks,
              emitted: input.replacementFailure.emitted,
            },
          }
        : {}),
    });
    if (result.removed) removed.push(row);
  }
  return removed;
}

/** Remove a filtered set that cannot contain replacement first assignments. */
export async function terminallyRemovePendingInputsMatching(
  tx: AppDbOrTx,
  input: {
    where: SQL | undefined;
    reason: PendingInputTerminalRemovalReason;
    cause?: ChatDeliveryFailureCause;
    /** Exact recipient/source owners already locked by the question completion boundary. */
    heldOwners?: { recipientTaskId: string; sourceChildTaskId: string };
    /** See `terminallyRemovePendingInput`; only for rows withdrawn on their own. */
    restoreCoveredNotices?: true;
  },
): Promise<(typeof pendingAgentInputs.$inferSelect)[]> {
  if (input.where === undefined) {
    throw new Error("terminal pending-input removal requires a filter");
  }
  if ("$client" in tx) {
    return tx.transaction((writer) => terminallyRemovePendingInputsMatching(writer, input));
  }
  const query = tx
    .select()
    .from(pendingAgentInputs)
    .where(input.where)
    .orderBy(asc(pendingAgentInputs.id));
  // Consumption may acquire legacy notice evidence owners before the pending row.
  const rows = await (input.reason === "consumed" ? query : query.for("update"));
  const removed: (typeof pendingAgentInputs.$inferSelect)[] = [];
  for (const row of rows) {
    const result = await removePendingInput(
      tx,
      {
        identity: pendingInputTerminalRemovalIdentity(row),
        reason: input.reason,
        ...(input.cause ? { cause: input.cause } : {}),
        ...(input.restoreCoveredNotices ? { restoreCoveredNotices: true as const } : {}),
      },
      input.heldOwners && input.reason !== "consumed" ? row : undefined,
      input.heldOwners,
    );
    if (result.removed) removed.push(row);
  }
  return removed;
}

/**
 * A parked task cannot treat an unclaimed todo reminder as wake demand.
 * Task and state locks serialize retirement with admission and resume.
 */
export async function retireDormantTodoReminders(tx: Tx, taskId: string): Promise<void> {
  await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).for(TASK_ROW_LOCK);
  const [state] = await tx
    .select({ phase: taskStates.phase, assessMode: taskStates.assessMode })
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId))
    .for("update");
  if (state?.phase !== "assess" || state.assessMode !== "dormant") return;
  await terminallyRemovePendingInputsMatching(tx, {
    where: and(
      eq(pendingAgentInputs.taskId, taskId),
      eq(pendingAgentInputs.kind, "incomplete_todos_nudge"),
      isNull(pendingAgentInputs.dispatchClaimedAt),
    ),
    reason: "dropped",
    cause: "refused",
  });
}

/**
 * Remove inputs owned by a terminal task and its outstanding goalie Result reviews.
 * The terminal seam also retracts claimed copies from the goalie's runtime queue.
 */
export async function terminallyRemovePendingInputsForTask(
  tx: AppDbOrTx,
  input: {
    taskId: string;
    reason: Extract<PendingInputTerminalRemovalReason, "task_terminal" | "deliberate_stop">;
    cause?: ChatDeliveryFailureCause;
    commandIdPrefix: string;
    replacementFailureError?: string;
    parentLocks?: ReplacementStartFailureParentLocks;
    emitted?: EmittedSystemInputs;
    /**
     * A successful close keeps the coordinator's claimed review dream: its
     * teardown waits for that dream. The row is rebound to the closed state's
     * phase transition, so the dream guard admits it, and a dispatch claim on
     * it stays where it is.
     */
    retainCoordinatorReviewDream?: boolean;
    /** The caller's transaction already holds the task row at the task-row lock. */
    taskRowHeld?: boolean;
  },
): Promise<number> {
  if ("$client" in tx) {
    const committed = await withTaskTerminalLeaseRetry(tx, () =>
      tx.transaction(async (writer) => {
        const emitted = new EmittedSystemInputs();
        const count = await terminallyRemovePendingInputsForTask(writer, { ...input, emitted });
        return { count, emitted };
      }),
    );
    if (input.emitted) input.emitted.addCommitted(committed.emitted);
    else await committed.emitted.publish(tx);
    return committed.count;
  }
  const parentLocks =
    input.parentLocks ?? (await lockReplacementStartFailureParentRows(tx, input.taskId));
  if (!input.taskRowHeld)
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, input.taskId))
      .for(TASK_ROW_LOCK);
  await rearmIntegrationInputsOnTerminal(tx, input.taskId);
  const rows = await tx
    .select({
      row: pendingAgentInputs,
      id: pendingAgentInputs.id,
      integrationDeliveryId: pendingAgentInputs.integrationDeliveryId,
      deliveryAttemptId: pendingAgentInputs.deliveryAttemptId,
      sentSpawnIncarnationId: pendingAgentInputs.sentSpawnIncarnationId,
      notificationId: pendingAgentInputs.notificationId,
      kind: pendingAgentInputs.kind,
      dispatchGuard: pendingAgentInputs.dispatchGuard,
      agentExecutionGeneration: agents.executionGeneration,
      agentSpawnIncarnationId: agents.turnIncarnationId,
      agentWireName: agents.wireName,
      agentDreamingRequestedAt: agents.dreamingRequestedAt,
    })
    .from(pendingAgentInputs)
    .leftJoin(agents, eq(agents.id, pendingAgentInputs.targetAgentId))
    .where(
      or(
        eq(pendingAgentInputs.taskId, input.taskId),
        and(
          eq(pendingAgentInputs.sourceChildTaskId, input.taskId),
          eq(pendingAgentInputs.kind, "goal_child_notice"),
        ),
      ),
    )
    .orderBy(asc(pendingAgentInputs.id))
    .for("update", { of: pendingAgentInputs });
  // Only a retained coordinator review dream reads the closed phase stamp.
  const closedPhaseChangedAt =
    input.retainCoordinatorReviewDream &&
    rows.some((row) => row.kind === "memory_review" && row.agentWireName === "coordinator")
      ? (
          await tx
            .select({ phaseChangedAt: taskStates.phaseChangedAt })
            .from(taskStates)
            .where(eq(taskStates.taskId, input.taskId))
            .limit(1)
        )[0]?.phaseChangedAt
      : undefined;
  let removed = 0;
  // Rows without per-row domain work are removed and settled as one set.
  const plain: PendingInputTerminalRemovalIdentity[] = [];
  for (const row of rows) {
    if (row.integrationDeliveryId) continue;
    if (
      row.kind === "task_assignment" &&
      row.dispatchGuard?.kind === "forge_assignment" &&
      row.dispatchGuard.attempt?.phase === "possible_send"
    ) {
      const attempt = row.dispatchGuard.attempt;
      if (
        attempt.pendingId === row.id &&
        attempt.attemptId === row.deliveryAttemptId &&
        attempt.incarnation === row.sentSpawnIncarnationId &&
        row.notificationId?.startsWith(`first-start-assignment:${input.taskId}:`)
      )
        continue;
    }
    if (!needsPerRowTerminalRemoval(row.row)) {
      plain.push(pendingInputTerminalRemovalIdentity(row));
      continue;
    }
    const guard = row.dispatchGuard;
    if (
      closedPhaseChangedAt !== undefined &&
      row.kind === "memory_review" &&
      row.agentWireName === "coordinator" &&
      guard?.kind === "dream" &&
      guard.phaseChangedAt !== undefined &&
      row.agentDreamingRequestedAt?.toISOString() === guard.dreamingRequestedAt
    ) {
      await tx
        .update(pendingAgentInputs)
        .set({
          dispatchGuard: { ...guard, phaseChangedAt: closedPhaseChangedAt.toISOString() },
        })
        .where(eq(pendingAgentInputs.id, row.id));
      continue;
    }
    const isInitialAssignment = row.notificationId?.startsWith("first-start-assignment:") === true;
    const executionGeneration = row.agentExecutionGeneration;
    const spawnIncarnationId = row.sentSpawnIncarnationId ?? row.agentSpawnIncarnationId;
    if (isInitialAssignment && executionGeneration === null) {
      throw new Error("terminal task purge lacks replacement assignment agent generation");
    }
    const result = await terminallyRemovePendingInput(tx, {
      identity: pendingInputTerminalRemovalIdentity(row),
      reason: input.reason,
      ...(input.cause ? { cause: input.cause } : {}),
      ...(executionGeneration !== null
        ? {
            replacementFailure: {
              executionGeneration,
              spawnIncarnationId,
              error:
                input.replacementFailureError ??
                "task became terminal before its initial assignment was consumed",
              commandId: `${input.commandIdPrefix}:${row.id}`,
              parentLocks,
              emitted: input.emitted,
            },
          }
        : {}),
    });
    if (result.removed) removed += 1;
  }
  const removedPlain = await terminallyRemovePendingInputs(tx, {
    identities: plain,
    reason: input.reason,
    ...(input.cause ? { cause: input.cause } : {}),
  });
  return removed + removedPlain.length;
}

const deliveredIdentityWhere = (identity: DeliveredInputIdentity) =>
  and(
    eq(pendingAgentInputs.targetAgentId, identity.agentId),
    eq(pendingAgentInputs.deliveryAttemptId, identity.deliveryAttemptId),
    eq(pendingAgentInputs.sentSpawnIncarnationId, identity.spawnIncarnationId),
    isNotNull(pendingAgentInputs.dispatchClaimedAt),
  );

export interface InitialAssignmentConsumptionEvidence {
  taskId: string;
  agentId: number;
  executionGeneration: number;
}

/** Settle exact turn-start evidence before receipt and pending-input locks. */
export async function settleInitialAssignmentConsumptionWithWriter(
  tx: Tx,
  notificationId: string,
  evidence: InitialAssignmentConsumptionEvidence,
): Promise<boolean> {
  const [task] = await tx
    .select({
      id: tasks.id,
      errorArchivedAt: tasks.errorArchivedAt,
      initialAssignmentHandedOffAt: tasks.initialAssignmentHandedOffAt,
      replacementSourceAttemptId: tasks.replacementSourceAttemptId,
    })
    .from(tasks)
    .where(eq(tasks.id, evidence.taskId))
    .for(TASK_ROW_LOCK)
    .limit(1);
  if (!task) return false;
  const [assignment] = await tx
    .select({ id: pendingAgentInputs.id })
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.notificationId, notificationId),
        eq(pendingAgentInputs.taskId, evidence.taskId),
        eq(pendingAgentInputs.targetAgentId, evidence.agentId),
      ),
    )
    .for("update")
    .limit(1);
  if (!assignment) return task.initialAssignmentHandedOffAt !== null;
  if (task.errorArchivedAt !== null && task.replacementSourceAttemptId === null) return false;

  const consumedAt = new Date();
  await tx
    .update(tasks)
    .set({ initialAssignmentHandedOffAt: consumedAt })
    .where(and(eq(tasks.id, evidence.taskId), isNull(tasks.initialAssignmentHandedOffAt)));
  OwnerContext.bound(tx)?.invalidate(tx, "task", evidence.taskId, ["initialAssignmentHandedOffAt"]);

  const sourceAttemptId = task.replacementSourceAttemptId;
  if (sourceAttemptId !== null) {
    const [state] = await tx
      .select({ cycle: taskStates.cycle })
      .from(taskStates)
      .where(eq(taskStates.taskId, evidence.taskId))
      .limit(1);
    if (!state) throw new Error("replacement task state is missing during assignment consumption");
    await armOriginKeyEffects(
      tx,
      {
        taskId: evidence.taskId,
        originKey: stableTaskEffectOriginKey(
          "replacement_consumption",
          `${evidence.taskId}:${sourceAttemptId}`,
        ),
        originCycle: state.cycle,
      },
      preallocateEffectIntents([
        {
          kind: "goal_child_replacement_retire",
          target: sourceAttemptId,
          payload: {},
        },
      ]),
    );
  }
  return true;
}

/** A runtime-named turn start is the only proof that a delivered input was consumed. */
export async function consumeDeliveredInput(
  tx: AppDbOrTx,
  identity: DeliveredInputIdentity,
): Promise<boolean> {
  if ("$client" in tx) {
    return tx.transaction((writer) => consumeDeliveredInput(writer, identity));
  }
  const [candidate] = await tx
    .select()
    .from(pendingAgentInputs)
    .where(deliveredIdentityWhere(identity))
    .limit(1);
  if (!candidate) return false;
  if (candidate.sentSpawnIncarnationId === null) return false;
  const permission = await childInputAdmission(tx, candidate);
  await lockLinkedChildInputParent(tx, permission);
  if (!(await authorizePendingLinkedChildInput(tx, candidate, permission))) return false;
  await lockDecisionRuntimeOwner(tx, candidate);
  if (pendingHandoffId(candidate))
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, candidate.taskId))
      .for(TASK_ROW_LOCK);
  if (candidate.notificationId?.startsWith("first-start-assignment:") === true) {
    await settleInitialAssignmentConsumptionWithWriter(tx, candidate.notificationId, {
      taskId: candidate.taskId,
      agentId: identity.agentId,
      executionGeneration: identity.executionGeneration,
    });
  }
  const consumedGoalResultAttemptId = await lockGoalResultReviewConsumption(tx, candidate);
  const [pending] = await tx
    .select({ id: pendingAgentInputs.id })
    .from(pendingAgentInputs)
    .where(and(eq(pendingAgentInputs.id, candidate.id), deliveredIdentityWhere(identity)))
    .limit(1)
    .for("update");
  if (!pending) return false;
  // Consumption removes the row that makes a pending polling interrupt skip.
  // Close the episode in this transaction so the interrupt cannot become
  // eligible in the gap after the runtime has absorbed the input.
  await endActivePollGuardrailEpisodeInTransaction(tx, identity.agentId, "pending_input");
  const removed = await terminallyRemovePendingInput(tx, {
    identity: {
      id: pending.id,
      deliveryAttemptId: identity.deliveryAttemptId,
      sentSpawnIncarnationId: candidate.sentSpawnIncarnationId,
    },
    reason: "consumed",
    runtimeCopySettled: true,
    correlatedConsumption: identity,
  });
  if (removed.removed && consumedGoalResultAttemptId !== null) {
    await tx
      .update(resultAttempts)
      .set({ goalieReviewConsumedNoticeId: candidate.notificationId })
      .where(eq(resultAttempts.id, consumedGoalResultAttemptId));
  }
  return removed.removed;
}

export const PENDING_INPUT_CLAIM_TTL_MS = 24 * 60 * 60 * 1_000;
export const PENDING_INPUT_IDLE_GRACE_MS = 5 * 60 * 1_000;
const LOST_PENDING_INPUT_SWEEP_LIMIT = 500;

/**
 * Release unconsumed dispatch claims an exact spawn incarnation held. Call it
 * only with proof that the incarnation is gone (its process exited, or its
 * spawn failed): a claim then names a send nothing will ever consume, and the
 * row returns to the queue for the next owner.
 */
export async function unclaimPendingInputsForIncarnation(
  tx: AppDbOrTx,
  agentId: number,
  spawnIncarnationId: string,
): Promise<number> {
  if ("$client" in tx)
    return tx.transaction((writer) =>
      unclaimPendingInputsForIncarnation(writer, agentId, spawnIncarnationId),
    );
  const [owner] = await tx
    .select({ taskId: agents.taskId })
    .from(agents)
    .where(eq(agents.id, agentId));
  if (owner)
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, owner.taskId))
      .for(TASK_ROW_LOCK);
  return unclaimPendingInputsUnderOwnerLock(tx, agentId, spawnIncarnationId);
}

/** Release claims for a proven-dead incarnation; the caller holds the task and agent locks. */
export async function unclaimPendingInputsUnderOwnerLock(
  tx: Tx,
  agentId: number,
  spawnIncarnationId: string,
): Promise<number> {
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- delivery claim metadata of a proven-dead incarnation.
  const unclaimed = await tx
    .update(pendingAgentInputs)
    .set({ dispatchClaimedAt: null, deliveryAttemptId: null, sentSpawnIncarnationId: null })
    .where(
      and(
        eq(pendingAgentInputs.targetAgentId, agentId),
        scalarRecoveryAllowed(),
        eq(pendingAgentInputs.sentSpawnIncarnationId, spawnIncarnationId),
      ),
    )
    .returning();
  for (const row of unclaimed) await resetDecisionRuntimeInput(tx, row);
  return unclaimed.length;
}

/**
 * Exact process death ends every reminder bound to an Idle of that incarnation:
 * the session it answered is gone, so it is dropped rather than re-armed. One
 * read also answers whether any unbound input still demands a start — a bound
 * reminder never does.
 */
export async function settleExitedIncarnationInputs(
  tx: Tx,
  agentId: number,
  spawnIncarnationId: string | null,
): Promise<{ startDemand: boolean; dropped: number }> {
  const boundToExit =
    spawnIncarnationId === null
      ? sql`false`
      : sql`${pendingAgentInputs.dispatchGuard} -> 'idle' ->> 'spawnIncarnationId' = ${spawnIncarnationId}`;
  const [read] = await tx
    .select({
      startDemand: sql<boolean>`coalesce(bool_or(${pendingAgentInputs.dispatchGuard} -> 'idle' IS NULL), false)`,
      bound: sql<
        { id: string; deliveryAttemptId: string | null; sentSpawnIncarnationId: string | null }[]
      >`coalesce(json_agg(json_build_object(
        'id', ${pendingAgentInputs.id},
        'deliveryAttemptId', ${pendingAgentInputs.deliveryAttemptId},
        'sentSpawnIncarnationId', ${pendingAgentInputs.sentSpawnIncarnationId}
      ) ORDER BY ${pendingAgentInputs.id}) FILTER (WHERE ${boundToExit}), '[]'::json)`,
    })
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.targetAgentId, agentId));
  let dropped = 0;
  for (const row of read?.bound ?? []) {
    const result = await removePendingInput(tx, {
      identity: pendingInputTerminalRemovalIdentity(row),
      reason: "dropped",
      runtimeCopySettled: true,
    });
    if (result.removed) dropped++;
  }
  return { startDemand: read?.startDemand ?? false, dropped };
}

/**
 * Ownerless-sweep targets over the input joined to its target. A runtime pass
 * skips recipients the capability decision would only queue.
 */
export function ownerlessPendingInputScopeSql(runtimeId?: string | SQL): SQL {
  return sql`${runtimeId === undefined ? sql`true` : sql`${agents.runtimeId} = ${runtimeId}`} AND NOT ${waitOnlyRecipientSql()}`;
}

/** Route every pending target through the capability decision in bounded keyset pages. */
export async function sweepOwnerlessPendingInputs(
  db: AppDb,
  opts: { runtimeId?: string; now?: Date; handledRecipients?: Set<number> } = {},
): Promise<RuntimeStageResult> {
  const scope = ownerlessPendingInputScopeSql(opts.runtimeId);
  const [highWater] = await db
    .select({ agentId: pendingAgentInputs.targetAgentId })
    .from(pendingAgentInputs)
    .innerJoin(agents, eq(agents.id, pendingAgentInputs.targetAgentId))
    .where(scope)
    .orderBy(desc(pendingAgentInputs.targetAgentId))
    .limit(1);
  if (!highWater) return { more: false, nextDueAt: null };

  let more = false;
  let continuation = false;
  let cursor: number | null = null;
  let nextDueAt: Date | null = null;
  for (;;) {
    const targets = await db
      .selectDistinct({ agentId: pendingAgentInputs.targetAgentId })
      .from(pendingAgentInputs)
      .innerJoin(agents, eq(agents.id, pendingAgentInputs.targetAgentId))
      .where(
        and(
          scope,
          cursor === null ? undefined : gt(pendingAgentInputs.targetAgentId, cursor),
          lte(pendingAgentInputs.targetAgentId, highWater.agentId),
        ),
      )
      .orderBy(asc(pendingAgentInputs.targetAgentId))
      .limit(LOST_PENDING_INPUT_SWEEP_LIMIT);
    if (targets.length === 0)
      return { more, ...(continuation ? { continuation: true } : {}), nextDueAt };
    for (const target of targets) {
      // One target that throws (a parked task with a corrupt episode owner)
      // must not stop the sweep for every other target.
      try {
        opts.handledRecipients?.add(target.agentId);
        // Shared attempts replace the runtime sweep's direct entry, including
        // waiting for a busy lane and observing its bounded-drain completion.
        let progress: PendingInputDrainProgress | undefined;
        const outcome = opts.handledRecipients
          ? await ensurePendingInputsDrainable(db, target.agentId, {
              runtimeId: opts.runtimeId,
              onDrainProgress: (observed) => {
                progress = observed;
              },
            })
          : await requestPendingInputDrain(db, target.agentId, {
              kind: "ensure",
              runtimeId: opts.runtimeId,
            });
        const followup = await pendingInputDrainFollowup(
          db,
          target.agentId,
          progress ??
            (outcome === "sent"
              ? { sent: 1, removed: 0, bounded: false, excludedRowIds: [], fenceExemptOnly: false }
              : undefined),
        );
        more ||= followup.more;
        continuation ||= followup.continuation === true;
      } catch (error) {
        if (error instanceof TaskTerminalLeaseBusyError) {
          nextDueAt ??= new Date((opts.now?.getTime() ?? Date.now()) + 250);
          continue;
        }
        console.error(
          `[pending-input] ownerless sweep failed for agent ${String(target.agentId)}:`,
          error,
        );
      }
    }
    cursor = targets.at(-1)?.agentId ?? null;
    if (cursor === null || cursor >= highWater.agentId)
      return { more, ...(continuation ? { continuation: true } : {}), nextDueAt };
  }
}

/** The claim and idle cutoffs a lost-delivery check at `now` compares against. */
export interface LostPendingInputCutoffs {
  claimCutoff: Date | SQL;
  idleCutoff: Date | SQL;
}

export function lostPendingInputCutoffs(now: Date): { claimCutoff: Date; idleCutoff: Date } {
  return {
    claimCutoff: new Date(now.getTime() - PENDING_INPUT_CLAIM_TTL_MS),
    idleCutoff: new Date(now.getTime() - PENDING_INPUT_IDLE_GRACE_MS),
  };
}

/**
 * A lost delivery claim `sweepLostPendingInputDeliveries` forgets, over the
 * input joined to its target. Without `cutoffs` it compares against `now()`.
 */
export function lostPendingInputCandidateSql(opts: {
  runtimeId?: string | SQL;
  cutoffs?: LostPendingInputCutoffs;
}): SQL {
  const { cutoffs } = opts;
  return (
    and(
      scalarRecoveryAllowed(),
      isNotNull(pendingAgentInputs.dispatchClaimedAt),
      isNotNull(pendingAgentInputs.deliveryAttemptId),
      isNotNull(pendingAgentInputs.sentSpawnIncarnationId),
      cutoffs === undefined
        ? sql`${pendingAgentInputs.dispatchClaimedAt} <= now() - interval '24 hours'`
        : sql`${pendingAgentInputs.dispatchClaimedAt} <= ${timestamptzArg(cutoffs.claimCutoff)}`,
      opts.runtimeId === undefined ? undefined : sql`${agents.runtimeId} = ${opts.runtimeId}`,
      eq(pendingAgentInputs.sentSpawnIncarnationId, agents.turnIncarnationId),
      isNotNull(agents.runtimeId),
      isNotNull(agents.pid),
      sql`${agents.runtimeObservedState} = 'idle'`,
      eq(agents.runtimeObservedSpawnIncarnationId, pendingAgentInputs.sentSpawnIncarnationId),
      isNotNull(agents.runtimeObservedAt),
      cutoffs === undefined
        ? sql`${agents.runtimeObservedAt} <= now() - interval '5 minutes'`
        : sql`${agents.runtimeObservedAt} <= ${timestamptzArg(cutoffs.idleCutoff)}`,
    ) ?? sql`true`
  );
}

/** When a claimed input of an observed-idle target becomes a lost delivery. */
export const lostPendingInputDueAtSql = sql`greatest(${pendingAgentInputs.dispatchClaimedAt} + interval '24 hours', ${agents.runtimeObservedAt} + interval '5 minutes')`;

export function lostPendingInputOwnerSql() {
  return and(
    isNotNull(pendingAgentInputs.dispatchClaimedAt),
    scalarRecoveryAllowed(),
    eq(pendingAgentInputs.sentSpawnIncarnationId, agents.turnIncarnationId),
    sql`${agents.runtimeObservedState} = 'idle'`,
    eq(agents.runtimeObservedSpawnIncarnationId, pendingAgentInputs.sentSpawnIncarnationId),
    isNotNull(agents.runtimeObservedAt),
    isNotNull(agents.pid),
  );
}

/** Claimed inputs whose lost-delivery deadline is still ahead, over the input joined to its target. */
export function lostPendingInputFutureSql(opts: {
  runtimeId?: string | SQL;
  now?: Date | SQL;
}): SQL {
  return (
    and(
      opts.runtimeId === undefined ? undefined : sql`${agents.runtimeId} = ${opts.runtimeId}`,
      lostPendingInputOwnerSql(),
      sql`${lostPendingInputDueAtSql} > ${opts.now !== undefined ? timestamptzArg(opts.now) : sql`now()`}`,
    ) ?? sql`true`
  );
}

/** Forget an old claim only with current, durable proof of a live idle owner. */
export async function sweepLostPendingInputDeliveries(
  db: AppDb,
  opts: { runtimeId?: string; now?: Date } = {},
): Promise<RuntimeStageResult> {
  const now = opts.now ?? new Date();
  await reclaimExpiredFrames(db, opts.runtimeId, opts.now);
  const { claimCutoff, idleCutoff } = lostPendingInputCutoffs(now);
  const candidateGuards = lostPendingInputCandidateSql({
    runtimeId: opts.runtimeId,
    cutoffs: opts.now === undefined ? undefined : { claimCutoff, idleCutoff },
  });
  const [highWater] = await db
    .select({
      dispatchClaimedAt: pendingAgentInputs.dispatchClaimedAt,
      id: pendingAgentInputs.id,
    })
    .from(pendingAgentInputs)
    .innerJoin(agents, eq(agents.id, pendingAgentInputs.targetAgentId))
    .where(candidateGuards)
    .orderBy(desc(pendingAgentInputs.dispatchClaimedAt), desc(pendingAgentInputs.id))
    .limit(1);
  const deadlines = await db
    .select({
      nextDueAt: sql<string | null>`min(${lostPendingInputDueAtSql})`,
    })
    .from(pendingAgentInputs)
    .innerJoin(agents, eq(agents.id, pendingAgentInputs.targetAgentId))
    .where(lostPendingInputFutureSql(opts));
  const deadline = deadlines[0]?.nextDueAt;
  const result = {
    more: false,
    nextDueAt: deadline && new Date(deadline) > now ? new Date(deadline) : null,
  };
  if (!highWater?.dispatchClaimedAt) return result;

  let cursor: { dispatchClaimedAt: Date; id: string } | null = null;
  const events: NonNullable<Awaited<ReturnType<typeof insertTaskEventRow>>>[] = [];
  // Target agents' tasks. The expired claim held that agent's quiescence (the
  // coordinator review dream waits on it), and an idle agent produces no Idle
  // that would retry once it is gone.
  for (;;) {
    const candidates = await db
      .select({
        id: pendingAgentInputs.id,
        taskId: pendingAgentInputs.taskId,
        agentId: pendingAgentInputs.targetAgentId,
        agentTaskId: agents.taskId,
        deliveryAttemptId: pendingAgentInputs.deliveryAttemptId,
        executionGeneration: agents.executionGeneration,
        spawnIncarnationId: pendingAgentInputs.sentSpawnIncarnationId,
        runtimeId: agents.runtimeId,
        dispatchClaimedAt: pendingAgentInputs.dispatchClaimedAt,
      })
      .from(pendingAgentInputs)
      .innerJoin(agents, eq(agents.id, pendingAgentInputs.targetAgentId))
      .where(
        and(
          candidateGuards,
          cursor === null
            ? undefined
            : or(
                gt(pendingAgentInputs.dispatchClaimedAt, cursor.dispatchClaimedAt),
                and(
                  eq(pendingAgentInputs.dispatchClaimedAt, cursor.dispatchClaimedAt),
                  gt(pendingAgentInputs.id, cursor.id),
                ),
              ),
          or(
            lt(pendingAgentInputs.dispatchClaimedAt, highWater.dispatchClaimedAt),
            and(
              eq(pendingAgentInputs.dispatchClaimedAt, highWater.dispatchClaimedAt),
              lte(pendingAgentInputs.id, highWater.id),
            ),
          ),
        ),
      )
      .orderBy(asc(pendingAgentInputs.dispatchClaimedAt), asc(pendingAgentInputs.id))
      .limit(LOST_PENDING_INPUT_SWEEP_LIMIT);
    if (candidates.length === 0) break;
    for (const candidate of candidates) {
      if (
        candidate.runtimeId === null ||
        candidate.deliveryAttemptId === null ||
        candidate.spawnIncarnationId === null ||
        candidate.dispatchClaimedAt === null ||
        !isRuntimeConnected(candidate.runtimeId)
      ) {
        continue;
      }
      const runtimeId = candidate.runtimeId;
      const deliveryAttemptId = candidate.deliveryAttemptId;
      const executionGeneration = candidate.executionGeneration;
      const spawnIncarnationId = candidate.spawnIncarnationId;
      let authority;
      try {
        authority = authorityForRuntime(runtimeId);
      } catch {
        continue;
      }
      if (!authority) continue;
      let replacementEvents = new EmittedSystemInputs();
      const result = await withTaskTerminalLeaseRetry(db, () =>
        authority.runFenced(db, async (tx) => {
          replacementEvents = new EmittedSystemInputs();
          const taskIds = [...new Set([candidate.taskId, candidate.agentTaskId])].sort();
          // A replacement's parent prefix holds its goal before the owner
          // batch, so every parent row this transaction locks (the replacement
          // goal and any root collab or goal owner) goes first, in one parent-first
          // batch. Without a replacement there is no prefix and the owner
          // batch alone is ordered.
          const [owner] = await tx
            .select({
              goalTaskId: tasks.goalTaskId,
              replacementSourceAttemptId: tasks.replacementSourceAttemptId,
            })
            .from(tasks)
            .where(eq(tasks.id, candidate.taskId))
            .limit(1);
          if (owner?.goalTaskId && owner.replacementSourceAttemptId) {
            await tx
              .select({ id: tasks.id })
              .from(tasks)
              .where(
                or(
                  eq(tasks.id, owner.goalTaskId),
                  and(inArray(tasks.id, taskIds), or(rootCollabTaskSql(), eq(tasks.kind, "goal"))),
                ),
              )
              .orderBy(...parentFirstTaskOrder)
              .for(TASK_ROW_LOCK);
          }
          const parentLocks = await lockReplacementStartFailureParentRows(tx, candidate.taskId);
          const lockedTasks = await tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(inArray(tasks.id, taskIds))
            .orderBy(...parentFirstTaskOrder)
            .for(TASK_ROW_LOCK);
          const lockedStates = await tx
            .select({ taskId: taskStates.taskId })
            .from(taskStates)
            .where(inArray(taskStates.taskId, taskIds))
            .orderBy(asc(taskStates.taskId))
            .for("update");
          if (lockedTasks.length !== taskIds.length || lockedStates.length !== taskIds.length) {
            return null;
          }
          const [agent] = await tx
            .select({
              runtimeId: agents.runtimeId,
              executionGeneration: agents.executionGeneration,
              spawnIncarnationId: agents.turnIncarnationId,
              pid: agents.pid,
              runtimeObservedState: agents.runtimeObservedState,
              runtimeObservedAt: agents.runtimeObservedAt,
              runtimeObservedSpawnIncarnationId: agents.runtimeObservedSpawnIncarnationId,
            })
            .from(agents)
            .where(and(eq(agents.id, candidate.agentId), eq(agents.taskId, candidate.agentTaskId)))
            .for("update")
            .limit(1);
          if (
            agent?.runtimeId !== runtimeId ||
            agent.executionGeneration !== executionGeneration ||
            agent.spawnIncarnationId !== spawnIncarnationId ||
            agent.pid === null ||
            agent.runtimeObservedState !== "idle" ||
            agent.runtimeObservedSpawnIncarnationId !== spawnIncarnationId ||
            agent.runtimeObservedAt === null ||
            agent.runtimeObservedAt > idleCutoff ||
            !isRuntimeConnected(runtimeId)
          ) {
            return null;
          }
          const [row] = await tx
            .select({ id: pendingAgentInputs.id })
            .from(pendingAgentInputs)
            .where(
              and(
                eq(pendingAgentInputs.id, candidate.id),
                eq(pendingAgentInputs.taskId, candidate.taskId),
                eq(pendingAgentInputs.targetAgentId, candidate.agentId),
                eq(pendingAgentInputs.deliveryAttemptId, deliveryAttemptId),
                eq(pendingAgentInputs.sentSpawnIncarnationId, spawnIncarnationId),
                lte(pendingAgentInputs.dispatchClaimedAt, claimCutoff),
              ),
            )
            .limit(1);
          if (!row) return null;
          const removed = await terminallyRemovePendingInput(tx, {
            identity: { id: row.id, deliveryAttemptId, sentSpawnIncarnationId: spawnIncarnationId },
            reason: "ttl",
            cause: "ttl",
            replacementFailure: {
              executionGeneration,
              spawnIncarnationId,
              error: "initial assignment delivery claim expired",
              commandId: `pending-input-ttl:${row.id}:${deliveryAttemptId}`,
              parentLocks,
              emitted: replacementEvents,
            },
          });
          if (removed.removed) await armTaskQuiescence(tx, candidate.agentTaskId);
          return removed;
        }),
      );
      if (!result) continue;
      if (result.failureEvent) events.push(result.failureEvent);
      await replacementEvents.publish(db, authority);
    }
    const last = candidates.at(-1);
    if (!last?.dispatchClaimedAt) break;
    cursor = { dispatchClaimedAt: last.dispatchClaimedAt, id: last.id };
    if (
      cursor.dispatchClaimedAt > highWater.dispatchClaimedAt ||
      (cursor.dispatchClaimedAt.getTime() === highWater.dispatchClaimedAt.getTime() &&
        cursor.id >= highWater.id)
    ) {
      break;
    }
  }
  for (const event of events) await publishInsertedTaskEvent(db, event);
  return result;
}

/**
 * Rows a closed task no longer owes (`closedTaskAdmitsPendingInput`). Integration
 * deliveries rearm through their routing claim and first-start assignments
 * settle with their replacement, so neither is swept here.
 */
const orphanInputCandidateSql = sql`${pendingAgentInputs.integrationDeliveryId} IS NULL
  AND coalesce(${pendingAgentInputs.notificationId}, '') NOT LIKE 'first-start-assignment:%'`;

const closedTaskOrphanOutcomeSql = (outcome: SQL) => sql`${outcome} IS DISTINCT FROM 'error'
  AND NOT (${outcome} = 'success' AND ${pendingAgentInputs.kind} IN (${sql.join(
    [...CLOSED_SUCCESS_INPUT_KINDS].map((kind) => sql`${kind}`),
    sql`, `,
  )}))`;

export const closedTaskOrphanSql = sql`${orphanInputCandidateSql}
  AND EXISTS (
    SELECT 1 FROM ${taskStates} s
    WHERE s.task_id = ${pendingAgentInputs.taskId} AND s.phase = 'closed'
      AND ${closedTaskOrphanOutcomeSql(sql`s.outcome`)}
  )`;

export function closedTaskPendingInputOrphanCandidatesSql(limit: number): SQL {
  // State lives on the task, not the pending row. Seek from the queue's
  // standalone-input subset, then check each candidate's current task state.
  return sql`
    WITH pending AS MATERIALIZED (
      SELECT task_id, kind FROM ${pendingAgentInputs} WHERE ${orphanInputCandidateSql}
    )
    SELECT DISTINCT p.task_id AS "taskId" FROM pending p
    WHERE (SELECT true FROM ${taskStates} s WHERE s.task_id = p.task_id AND s.phase = 'closed'
      AND s.outcome IS DISTINCT FROM 'error'
      AND NOT (s.outcome = 'success' AND p.kind IN (${sql.join(
        [...CLOSED_SUCCESS_INPUT_KINDS].map((kind) => sql`${kind}`),
        sql`, `,
      )})) LIMIT 1) IS TRUE
    ORDER BY p.task_id LIMIT ${limit}
  `;
}

/**
 * Terminally remove inputs left on closed tasks that owe them nothing. Closure
 * purges its queue under the task lock and inserts refuse a closed task, so
 * this only collects rows that predate that guard. One task per transaction.
 */
export async function purgeClosedTaskPendingInputOrphans(
  db: AppDb,
  options: { limit?: number; signal?: AbortSignal } = {},
): Promise<number> {
  const limit = options.limit ?? 50;
  if (!Number.isInteger(limit) || limit <= 0) throw new RangeError("invalid orphan sweep limit");
  options.signal?.throwIfAborted();
  const owners = (
    await db.execute<{ taskId: string }>(closedTaskPendingInputOrphanCandidatesSql(limit))
  ).rows;
  let removed = 0;
  for (const { taskId } of owners) {
    removed += await withTaskTerminalLeaseRetry(db, () => {
      options.signal?.throwIfAborted();
      return db.transaction(async (tx) => {
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, taskId))
          .for(TASK_ROW_LOCK);
        const rows = await tx
          .select()
          .from(pendingAgentInputs)
          .where(and(eq(pendingAgentInputs.taskId, taskId), closedTaskOrphanSql))
          .orderBy(asc(pendingAgentInputs.id))
          .for("update");
        if (rows.length === 0) return 0;
        const ids = await terminallyRemovePendingInputs(tx, {
          identities: rows.map((row) => pendingInputTerminalRemovalIdentity(row)),
          reason: "task_terminal",
        });
        return ids.length;
      });
    });
  }
  return removed;
}

/** A missing assignment and an explicitly dropped one share the same terminal command. */
export async function failForgeAssignment(
  db: AppDbOrTx,
  taskId: string,
  pendingId: string,
  precondition?: import("@/server/task-state/terminal-writers").TerminalPrecondition,
  options: { limitLockWaits?: true; signal?: AbortSignal } = {},
) {
  await claimTaskCloseTransition(db, taskId, {
    ...options,
    precondition,
    status: "failed",
    cause: "runtime",
    ingress: "scheduler",
    commandId: "forge-assignment-refused:" + pendingId,
    failureReason: "The initial Forge assignment could not be delivered.",
    reclaimWorktreesOnFailure: true,
  });
}
