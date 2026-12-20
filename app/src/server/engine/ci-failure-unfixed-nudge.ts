import { readTaskExecutionPaused } from "@/server/task-state/pause-policy";
import type { QuiescenceOptions } from "./review";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { createHash } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { ulid } from "ulid";
import { taskEventIdSql } from "@/server/engine/event-id";
import { deriveCiState, failingCiCheckKeys, readGitlabCiScope } from "@/lib/ci-status";
import { hasConversationRetention } from "@/lib/task-policy";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  forgeCiHeadStates,
  integrationInbox,
  resultAttemptPublications,
  events,
  pendingAgentInputs,
  projects,
  projectSubscriptions,
  projectLoops,
  projectLoopRevisions,
  resultAttempts,
  taskResults,
  tasks,
  todos,
  validations,
} from "@/server/db/schema";
import { agentIsAwaitingResponse } from "@/server/engine/awaiting-response";
import { taskWorkersEngaged } from "@/server/engine/delegated-work";
import { deliverOrQueueToAgent } from "@/server/engine/delivery";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import { formatCiFailureUnfixedNudge } from "@/server/engine/messages";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import {
  nudgePhaseAllows,
  planningNudgeDispatchFence,
  readNudgePhaseFacts,
} from "@/server/engine/planning-nudges";
import { assertAttemptOwnsRepositoryHead } from "@/server/engine/results/items";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import { coordinatorProvablyIdle } from "@/server/engine/unsubmitted-result-nudge";
import { failingCheckNames } from "@/server/engine/ci-failing-check-names";
import type { Tx } from "@/server/task-state/tx";

import {
  lockForgeRemoteAuthority,
  matchesForgeRemoteSubscription,
  prepareForgeRemoteAuthority,
} from "@/server/integrations/forge/remote-authority";
import {
  forgeCiPayloadSchema,
  forgeConnectionKey,
  forgeRemoteSubscriptionConfigSchema,
  forgeSeedSystemKey,
} from "@/server/integrations/forge/contracts";
import { lockedCiTask, pinnedSource } from "@/server/integrations/forge/ci-pinned-owners";
import { currentProof, episodes, proofOwners } from "@/server/integrations/forge/ci-gitlab";
import { isEligibleUncUser } from "@/server/integrations/routing/eligibility";
import type { RemoteRef } from "@/server/git/remote-connection";

/** Lock this attachment's active subscription and Run-as member before the task. */
async function hasEnabledCiFollowUp(tx: Tx, ref: RemoteRef): Promise<boolean> {
  const frozen = await prepareForgeRemoteAuthority(tx, ref);
  if (!frozen || !(await lockForgeRemoteAuthority(tx, frozen, { activation: "enabled" })))
    return false;
  const { projectId, accountId } = ref;
  const { provider } = frozen;
  const connectionKey = forgeConnectionKey(provider, frozen.config);
  const event = `${provider}.ci`;
  const systemKey = forgeSeedSystemKey(provider, connectionKey, frozen.repository, "follow-up:ci");
  const [seed] = await tx
    .select({
      head: projectLoops,
      subscription: projectSubscriptions,
      revision: projectLoopRevisions,
    })
    .from(projectLoops)
    .innerJoin(projectSubscriptions, eq(projectSubscriptions.loopId, projectLoops.id))
    .innerJoin(projectLoopRevisions, eq(projectLoopRevisions.id, projectLoops.currentRevisionId))
    .where(
      and(
        eq(projectLoops.projectId, projectId),
        eq(projectLoops.systemKey, systemKey),
        eq(projectLoops.action, "follow_up"),
        eq(projectLoops.enabled, true),
        isNull(projectLoops.deletedAt),
        eq(projectSubscriptions.accountId, accountId),
        eq(projectSubscriptions.projectId, projectId),
        eq(projectSubscriptions.connectionKey, connectionKey),
        eq(projectSubscriptions.enabled, true),
        eq(projectSubscriptions.provider, provider),
        eq(projectLoopRevisions.projectId, projectId),
        eq(projectLoopRevisions.loopId, projectLoops.id),
      ),
    )
    .limit(1);
  if (seed?.revision.config.action !== "follow_up" || !seed.revision.runAsUserId) return false;
  if (!(await isEligibleUncUser(tx, { accountId, projectId, userId: seed.revision.runAsUserId })))
    return false;
  const [head] = await tx
    .select()
    .from(projectLoops)
    .where(eq(projectLoops.id, seed.head.id))
    .for("share");
  const [subscription] = await tx
    .select()
    .from(projectSubscriptions)
    .where(eq(projectSubscriptions.id, seed.subscription.id))
    .for("share");
  const config = forgeRemoteSubscriptionConfigSchema.safeParse(subscription?.authorityConfig);
  return (
    !!head?.enabled &&
    !head.deletedAt &&
    head.currentRevisionId === seed.revision.id &&
    !!subscription?.enabled &&
    subscription.loopId === head.id &&
    subscription.projectId === projectId &&
    subscription.accountId === accountId &&
    subscription.provider === provider &&
    subscription.connectionKey === connectionKey &&
    subscription.eventTypes.includes(event) &&
    config.success &&
    matchesForgeRemoteSubscription(frozen, config.data)
  );
}

const KIND = "ci_failure_unfixed_nudge";

/**
 * Remind an idle coordinator whose Result attempt is under review that the
 * PR's CI is still red on the current submitted repository snapshot's head.
 *
 * Fired from `handleTaskQuiescence` in the `assess` + review-owner branch
 * only. It owns the newest attempt in `submitted`; `unsubmitted_result_nudge`
 * owns every attempt state that admits resubmission, so the two never speak
 * about the same state. Nothing polls: a parked coordinator hears this only
 * after something else (usually the CI failure notice) woke it and it went
 * idle again.
 *
 * Sent once per (cycle, head sha, failing check set) through the event
 * `dedupe_key`. Going idle after it is the acknowledgment. A new head or a
 * changed failing set re-arms it.
 *
 * Every guard is re-read inside the receipt transaction under the task row
 * lock, so what the pre-checks saw is what the insert commits against.
 */
export async function maybeFireCiFailureUnfixedNudge(
  db: AppDb,
  taskId: string,
  coordinator: typeof agents.$inferSelect,
  options: QuiescenceOptions = {},
): Promise<boolean> {
  if (!(await coordinatorProvablyIdle(db, coordinator))) return false;
  if (coordinator.taskId !== taskId) return false;
  if (await agentIsAwaitingResponse(db, coordinator.id)) return false;

  const [owner] = await db
    .select({ projectId: tasks.projectId, accountId: projects.accountId, remoteId: tasks.remoteId })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, taskId))
    .limit(1);
  if (!owner?.remoteId) return false;
  const ref = { ...owner, remoteId: owner.remoteId };
  const inserted = await db.transaction(async (tx) => {
    if (!(await hasEnabledCiFollowUp(tx, ref))) return null;
    const [locked] = await tx
      .select()
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .for(TASK_ROW_LOCK)
      .limit(1);
    if (
      !locked ||
      locked.projectId !== ref.projectId ||
      locked.remoteId !== ref.remoteId ||
      hasConversationRetention(locked)
    )
      return null;
    if (await readTaskExecutionPaused(tx, { taskId, agentId: coordinator.id })) return null;
    const state = await readTaskLifecycleState(tx, taskId);
    if (state?.phase !== "assess") return null;
    const facts = await readNudgePhaseFacts(tx, taskId);
    if (!facts || !nudgePhaseAllows(KIND, facts.phase, facts)) return null;

    const [agent] = await tx
      .select()
      .from(agents)
      .where(eq(agents.id, coordinator.id))
      .for("update")
      .limit(1);
    if (!agent || agent.taskId !== taskId) return null;
    if (!(await coordinatorProvablyIdle(tx, agent))) return null;

    // Whatever is queued (often the CI notice itself) has not been read yet.
    const [queued] = await tx
      .select({ id: pendingAgentInputs.id })
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, agent.id))
      .limit(1);
    if (queued) return null;
    const [openTodo] = await tx
      .select({ id: todos.id })
      .from(todos)
      .where(and(eq(todos.targetAgentId, agent.id), eq(todos.completed, false)))
      .limit(1);
    if (openTodo) return null;
    if (await taskWorkersEngaged(tx, { taskId, coordinatorAgentId: agent.id })) return null;
    const [runningValidation] = await tx
      .select({ id: validations.id })
      .from(validations)
      .where(and(eq(validations.taskId, taskId), eq(validations.status, "running")))
      .limit(1);
    if (runningValidation) return null;

    const attemptId = await currentSubmittedAttemptId(tx, taskId, state.cycle);
    if (attemptId === null) return null;

    const ci = await settledFailingCi(tx, taskId, attemptId, ref.remoteId);
    if (!ci?.headSha || !(await assertAttemptOwnsRepositoryHead(tx, attemptId, ci.headSha))) {
      return null;
    }

    const setHash = createHash("sha256").update(ci.failingKeys.join("\n")).digest("hex");
    const dedupeKey = `ci-failure-unfixed-nudge:${String(state.cycle)}:${ci.headSha}:${setHash.slice(0, 16)}`;
    const nudgeText = formatCiFailureUnfixedNudge({
      failingChecks: ci.failingChecks,
      headSha: ci.headSha,
      firstCiError: ci.firstError,
    });
    const [event] = await tx
      .insert(events)
      .values({
        id: taskEventIdSql(taskId),
        taskId,
        agentId: agent.id,
        eventType: "SystemInput",
        source: "system",
        dedupeKey,
        payload: { type: "SystemInput", kind: KIND, text: nudgeText },
      })
      .onConflictDoNothing()
      .returning();
    if (!event) return null;

    // Event and outbox row commit together, so a coordinator that disconnects
    // or starts a turn before the send still reads the reminder off the drain.
    const pendingInputId = ulid();
    const outbox = await insertPendingAgentInput(
      tx,
      {
        id: pendingInputId,
        taskId,
        targetAgentId: agent.id,
        payload: nudgeText,
        kind: "ci_failure_unfixed_nudge",
        triggeringEventId: event.id,
        notificationId: event.id,
      },
      { coveredByEventId: event.id },
      { reserveForOwner: true },
    );
    return {
      event,
      nudgeText,
      pendingInputId,
      executionGeneration: agent.executionGeneration,
      reservation: outbox.reservation,
    };
  });
  if (!inserted) return false;

  await publishInsertedTaskEvent(db, inserted.event);
  try {
    await deliverOrQueueToAgent(db, {
      taskId,
      targetAgentId: coordinator.id,
      payload: inserted.nudgeText,
      interruptAfterInput: false,
      kind: KIND,
      recordSystemInput: false,
      triggeringEventId: inserted.event.id,
      pendingInputId: inserted.pendingInputId,
      reservedNotificationId: inserted.event.id,
      reservation: inserted.reservation,
      // The attempt stays under review. The reminder observes; it never owns
      // the assess -> execute edge.
      assessmentOwnershipPrepared: true,
      expectedExecutionGeneration: inserted.executionGeneration,
      dispatchFence: planningNudgeDispatchFence(db, taskId, KIND),
    });
  } catch (err) {
    if (options.propagateErrors) throw err;
    console.warn(`[quiescence] unfixed-ci nudge to coordinator ${String(coordinator.id)}:`, err);
    // The pending row survives the failure, so the drain still delivers it.
  }
  return true;
}

async function currentSubmittedAttemptId(
  tx: Tx,
  taskId: string,
  cycle: number,
): Promise<string | null> {
  const [current] = await tx
    .select({ id: resultAttempts.id })
    .from(taskResults)
    .innerJoin(resultAttempts, eq(resultAttempts.id, taskResults.currentAttemptId))
    .where(
      and(
        eq(taskResults.taskId, taskId),
        eq(taskResults.cycle, cycle),
        eq(taskResults.state, "open"),
        eq(resultAttempts.state, "submitted"),
      ),
    )
    .limit(1);
  return current?.id ?? null;
}

/** Only the current published request's covered failing inventory may remind. */
async function settledFailingCi(tx: Tx, taskId: string, attemptId: string, remoteId: string) {
  const [publication] = await tx
    .select({ id: resultAttemptPublications.id, sha: resultAttemptPublications.submittedHeadSha })
    .from(resultAttemptPublications)
    .where(
      and(
        eq(resultAttemptPublications.taskId, taskId),
        eq(resultAttemptPublications.attemptId, attemptId),
      ),
    );
  if (!publication) return null;
  const { sha } = publication;
  const owner = await lockedCiTask(tx, taskId, sha);
  const attempt = owner?.attempt;
  if (
    !owner ||
    owner.displaced ||
    owner.pin.remoteId !== remoteId ||
    attempt?.link.attemptId !== attemptId ||
    attempt.designation?.id !== publication.id
  )
    return null;
  const source = pinnedSource(owner.pin);
  const [head] = await tx
    .select()
    .from(forgeCiHeadStates)
    .where(
      and(
        eq(forgeCiHeadStates.accountId, owner.pin.accountId),
        eq(forgeCiHeadStates.provider, source.provider),
        eq(forgeCiHeadStates.host, source.host),
        eq(forgeCiHeadStates.forgeRepoId, source.forgeRepoId),
        eq(forgeCiHeadStates.headSha, sha),
      ),
    )
    .for("share");
  if (!head) return null;
  const { designation, pr } = attempt;
  if (head.provider === "gitlab") {
    const proof = (await proofOwners(tx, head)).find(
      (p) =>
        p.taskId === taskId &&
        p.mr === designation.providerPullRequestNumber &&
        p.requestId === designation.providerPullRequestId &&
        (pr ? p.id === pr.id : p.linked),
    );
    if (currentProof(head, proof?.proof) !== "failed") return null;
    if (!pr) {
      const episode = (await episodes(tx, head)).find(
        (e) =>
          e.mr === proof?.mr &&
          e.requestId === proof.requestId &&
          e.revision === head.demandRevision &&
          e.outcome === "failed",
      );
      if (!episode) return null;
      const [row] = await tx
        .select({ payload: integrationInbox.payload })
        .from(integrationInbox)
        .where(eq(integrationInbox.id, episode.id));
      const payload = forgeCiPayloadSchema.safeParse(row?.payload).data;
      const jobs = payload?.failedJobs ?? [];
      if (jobs.length === 0) return null;
      return {
        headSha: sha,
        failingKeys: jobs.map(({ checkName }) => checkName).sort(),
        failingChecks: jobs.map(({ name }) => name).sort(),
        firstError: undefined,
      };
    }
  } else if (
    head.coveredDemandRevision !== head.demandRevision ||
    head.inventoryStatus !== "failed"
  )
    return null;
  if (!pr || deriveCiState(pr.refData).hasRunning) return null;
  const failingKeys = failingCiCheckKeys(pr.refData);
  if (!failingKeys.length) return null;
  const scope = readGitlabCiScope(pr.refData);
  const firstError = scope ? scope.failures[0]?.error : pr.refData[`${failingKeys[0]}_err`];
  return {
    failingKeys,
    failingChecks: await failingCheckNames(tx, taskId, pr.refData),
    headSha: sha,
    firstError: typeof firstError === "string" && firstError ? firstError : undefined,
  };
}
