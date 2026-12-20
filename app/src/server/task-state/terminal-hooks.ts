import { armPrCleanup } from "@/server/engine/results/pr-cleanup";
import { armChildStatusNotice } from "@/server/engine/child-status-notice";
import { channelContextExistsSql } from "@/server/integrations/routing/channel-context";
import { settleOwnedHandoffReturns } from "@/server/engine/handoff-return";
import { discardGoalDocumentsOnTerminal } from "@/server/engine/goal-document-terminal";
import { loadWinningAcceptedResultWitnesses } from "@/server/engine/results/external-view";
import { parseProviderEventPayload } from "@/lib/provider-event-receipts";
import { unsettledHeadsExistSql } from "@/server/engine/memory/stage-apply";
import {
  armMemoryStageDiscard,
  armMemoryStagePublishDirect,
} from "@/server/engine/memory/stage-effects";
import { admitHandoffReturn } from "@/server/engine/handoff-result";
import { armChannelTerminalResult } from "@/server/integrations/outbound/lifecycle";
import { resultAudienceAllowedSql } from "@/server/integrations/outbound/channels";
import {
  releaseRoutingClaimsOnTerminal,
  routedTerminalInputsExistSql,
  terminalReleasableClaimsExistSql,
} from "@/server/integrations/routing/claim-lifecycle";
import { markChannelStatusDirty } from "@/server/integrations/outbound/status-snapshot";
import { and, eq, exists, ne, sql, type SQL } from "drizzle-orm";
import type { TaskState } from "@/lib/task-state/state";
import type { ClosingResult } from "@/lib/lifecycle-events";
import {
  pollGuardrailEpisodes,
  resultAttempts,
  taskChannels,
  taskHandoffs,
  taskResults,
  tasks,
  providerEventReceipts,
  resultItems,
  type TaskTerminalStatus,
} from "@/server/db/schema";
import { endTaskPollGuardrailEpisodes } from "@/server/engine/poll-guardrails";
import type { Tx } from "@/server/task-state/tx";

function terminalNotificationStatus(state: TaskState): TaskTerminalStatus {
  switch (state.outcome) {
    case "success":
      return "completed";
    case "abandoned":
      return "cancelled";
    case "error":
      return "failed";
    case null:
      throw new Error("terminal hook requires a closed outcome");
  }
}

export async function armTerminalTransactionHooks(
  tx: Tx,
  task: typeof tasks.$inferSelect,
  state: TaskState,
  /** The applied terminal lifecycle event; its `closed` notice is keyed by it. */
  terminalEventId: string,
  now: Date,
  terminalFailureReason?: string,
  memoryMergeReceiptId?: string,
  /** The `closingResult` the applied `TaskCompleted` names. */
  closingResult?: ClosingResult,
  /** The failed close arms cleanup that reclaims the task's worktrees. */
  worktreesReclaimed = false,
  projectMemoryMergeMatch = false,
): Promise<void> {
  const status = terminalNotificationStatus(state);
  // One applicability probe: a hook whose rows are absent skips its reads.
  const [facts] = await tx
    .select({
      channelContext: channelContextExistsSql(tx, task.id),
      routedInputs: routedTerminalInputsExistSql(tx, task.id),
      releasableClaims: terminalReleasableClaimsExistSql(tx, task.id),
      unsettledHeads: unsettledHeadsExistSql(tx, task.id),
      pollEpisodes: sql<boolean>`exists (${tx
        .select({ id: pollGuardrailEpisodes.id })
        .from(pollGuardrailEpisodes)
        .where(eq(pollGuardrailEpisodes.taskId, task.id))})`,
      handoff: sql<boolean>`exists (${tx
        .select({ id: taskHandoffs.id })
        .from(taskHandoffs)
        .where(eq(taskHandoffs.targetTaskIdentity, task.id))})`,
      resultChannels: sql<boolean>`exists (${tx
        .select({ id: taskChannels.id })
        .from(taskChannels)
        .where(
          and(
            eq(taskChannels.taskId, task.id),
            resultAudienceAllowedSql(task),
            ne(taskChannels.status, "closed"),
          ),
        )})`,
    })
    .from(sql`(SELECT 1) AS terminal_hook_facts`);
  if (!facts) throw new Error("terminal hook probe returned no row");
  await releaseRoutingClaimsOnTerminal(tx, task, state, now, facts);
  await markChannelStatusDirty(tx, task.id);
  if (state.outcome === "abandoned") {
    await armPrCleanup(tx, task.id);
    if (task.kind === "goal") await discardGoalDocumentsOnTerminal(tx, task.id);
    await armMemoryStageDiscard(tx, {
      taskId: task.id,
      stamp: { kind: "abandoned", stamp: state.phaseChangedAt.toISOString() },
    });
  }
  if (state.outcome === "success" && facts.unsettledHeads) {
    const submittedSnapshot = (branch: string | SQL, sha: string | SQL) =>
      tx
        .select({ id: taskResults.id })
        .from(taskResults)
        .innerJoin(resultAttempts, eq(resultAttempts.id, taskResults.currentAttemptId))
        .innerJoin(
          resultItems,
          and(
            eq(resultItems.attemptId, resultAttempts.id),
            eq(resultItems.role, "primary"),
            eq(resultItems.registeredType, "repository_snapshot"),
          ),
        )
        .where(
          and(
            eq(taskResults.taskId, task.id),
            eq(taskResults.cycle, state.cycle),
            eq(taskResults.state, "open"),
            eq(resultAttempts.state, "submitted"),
            eq(resultItems.snapshotBranch, branch),
            sql`lower(${resultItems.snapshotHeadSha}) = lower(${sha})`,
          ),
        )
        .limit(1);
    const [receipt] = memoryMergeReceiptId
      ? await tx
          .select({
            eventKind: providerEventReceipts.eventKind,
            eventPayload: providerEventReceipts.eventPayload,
            matched: projectMemoryMergeMatch
              ? sql<boolean>`${exists(
                  submittedSnapshot(
                    sql`${providerEventReceipts.eventPayload}->>'headBranch'`,
                    sql`${providerEventReceipts.eventPayload}->>'terminalHeadSha'`,
                  ),
                )}`
              : sql<null>`NULL`,
          })
          .from(providerEventReceipts)
          .where(eq(providerEventReceipts.id, memoryMergeReceiptId))
      : [];
    const merged =
      receipt?.eventKind === "pull_request_merged"
        ? parseProviderEventPayload(receipt.eventKind, receipt.eventPayload)
        : null;
    const matched =
      merged &&
      (projectMemoryMergeMatch
        ? receipt?.matched
        : (await submittedSnapshot(merged.headBranch, merged.terminalHeadSha))[0]);
    if (!matched)
      await armMemoryStagePublishDirect(tx, {
        taskId: task.id,
        stamp: { kind: "success", stamp: state.phaseChangedAt.toISOString() },
      });
  }
  if (facts.pollEpisodes) await endTaskPollGuardrailEpisodes(tx, task.id);
  if (facts.handoff) await admitHandoffReturn(tx, task.id);
  if (status === "failed") {
    await settleOwnedHandoffReturns(tx, [task.id], "source_failed");
  }
  await armChildStatusNotice(tx, {
    childId: task.id,
    child: task,
    status: "closed",
    discriminator: terminalEventId,
    worktreesReclaimed,
  });
  // Terminal snapshots feed open Result channels and origin failure notices.
  if (!facts.resultChannels && status !== "failed") return;
  const checkpointConversation =
    task.executionPolicy.retention === "conversation" &&
    task.executionPolicy.resultRequirement === "optional";
  // A member close names its Result, possibly from an earlier cycle; that Result
  // is the snapshot for every task kind. Checkpoint conversations otherwise
  // resolve their latest accepted checkpoint.
  const resolvesWinner =
    status === "completed" && (closingResult !== undefined || checkpointConversation);
  const winner = resolvesWinner
    ? (await loadWinningAcceptedResultWitnesses(tx, [task.id])).get(task.id)
    : undefined;
  if (closingResult !== undefined && winner?.attemptId !== closingResult.attemptId)
    throw new Error(`task ${task.id} closing Result does not resolve as its winner`);
  const [resultSnapshot] = resolvesWinner
    ? [winner]
    : status === "completed"
      ? await tx
          .select({
            attemptId: resultAttempts.id,
            summary: resultAttempts.summary,
          })
          .from(taskResults)
          .innerJoin(resultAttempts, eq(resultAttempts.id, taskResults.currentAttemptId))
          .where(and(eq(taskResults.taskId, task.id), eq(taskResults.cycle, state.cycle)))
          .limit(1)
      : [];
  const snapshot =
    status === "completed"
      ? (resultSnapshot?.summary ?? task.title)
      : status === "failed"
        ? (terminalFailureReason ?? null)
        : null;
  await armChannelTerminalResult(
    tx,
    task,
    state.transitionId,
    {
      status,
      summary:
        resultSnapshot?.summary ??
        snapshot ??
        (status === "cancelled"
          ? "Task cancelled."
          : status === "failed"
            ? "Task failed."
            : "Task completed."),
    },
    { hasResult: resultSnapshot !== undefined, attemptId: resultSnapshot?.attemptId },
  );
}
