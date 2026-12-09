import { readTaskExecutionPaused } from "@/server/task-state/pause-policy";
import type { QuiescenceOptions } from "./review";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { createHash } from "node:crypto";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { taskEventIdSql } from "@/server/engine/event-id";
import { ciCheckKey, deriveCiState, failingCiCheckKeys } from "@/lib/ci-status";
import { hasConversationRetention } from "@/lib/task-policy";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  artifacts,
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
import type { Tx } from "@/server/task-state/tx";

import {
  freezeForgeConnection,
  revalidateForgeConnection,
  hasForgeDestinationActivation,
} from "@/server/integrations/forge/authority";
import {
  forgeSubscriptionConfigSchema,
  forgeSubscriptionConnection,
  forgeSeedSystemKey,
  forgeHostSchema,
} from "@/server/integrations/forge/contracts";
import { isEligibleUncUser } from "@/server/integrations/routing/eligibility";
import { projectRepoSelection } from "@/server/engine/repo";
import { resolveProjectRepositoryId } from "@/server/git/connection";
import { parseGitLabRepoUrl } from "@/server/git/repo-url";

/** Source/project fences precede task owners. Enablement is read from the live seed. */
async function hasEnabledCiFollowUp(tx: Tx, projectId: string): Promise<boolean> {
  const [project] = await tx
    .select(projectRepoSelection())
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  if (!project?.repoUrl || !project.gitProvider) return false;
  const repositoryId = await resolveProjectRepositoryId(tx, project);
  if (!repositoryId) return false;
  const provider = project.gitProvider;
  const seeds = await tx
    .select({ head: projectLoops, subscription: projectSubscriptions })
    .from(projectLoops)
    .innerJoin(projectSubscriptions, eq(projectSubscriptions.loopId, projectLoops.id))
    .where(
      and(
        eq(projectLoops.projectId, projectId),
        eq(projectLoops.action, "follow_up"),
        eq(projectLoops.enabled, true),
        isNull(projectLoops.deletedAt),
        eq(projectSubscriptions.enabled, true),
        eq(projectSubscriptions.provider, provider),
      ),
    );
  for (const { head, subscription } of seeds) {
    if (
      head.systemKey !==
        forgeSeedSystemKey(
          provider,
          subscription.connectionKey,
          { host: forgeHostSchema.parse(new URL(project.repoUrl).host), id: repositoryId },
          "follow-up:ci",
        ) ||
      !subscription.eventTypes.includes(`${provider}.ci`)
    )
      continue;
    const config = forgeSubscriptionConfigSchema.safeParse(subscription.authorityConfig);
    if (
      !config.success ||
      config.data.repository.host !== forgeHostSchema.parse(new URL(project.repoUrl).host) ||
      config.data.repository.id !== repositoryId
    )
      continue;
    const frozen = await freezeForgeConnection(tx, {
      accountId: project.accountId,
      projectId,
      provider,
      config: forgeSubscriptionConnection(config.data),
      repository: {
        host: new URL(project.repoUrl).host,
        id: repositoryId,
        fullPath: parseGitLabRepoUrl(project.repoUrl).projectPath,
        url: project.repoUrl,
      },
    });
    if (
      !frozen ||
      !(await revalidateForgeConnection(tx, frozen, projectId)) ||
      !(await hasForgeDestinationActivation(tx, frozen, projectId))
    )
      continue;
    const [revision] = await tx
      .select()
      .from(projectLoopRevisions)
      .where(eq(projectLoopRevisions.id, head.currentRevisionId ?? ""))
      .limit(1);
    if (
      revision?.config.action !== "follow_up" ||
      revision.loopId !== head.id ||
      revision.projectId !== projectId ||
      !revision.runAsUserId ||
      !(await isEligibleUncUser(tx, {
        accountId: project.accountId,
        projectId,
        userId: revision.runAsUserId,
      }))
    )
      continue;
    // Source/project and the live revision's member precede loop and task owners.
    const [liveHead] = await tx
      .select()
      .from(projectLoops)
      .where(eq(projectLoops.id, head.id))
      .for("share")
      .limit(1);
    const [liveSubscription] = await tx
      .select()
      .from(projectSubscriptions)
      .where(eq(projectSubscriptions.id, subscription.id))
      .for("share")
      .limit(1);
    if (
      liveHead?.enabled &&
      !liveHead.deletedAt &&
      liveHead.currentRevisionId === revision.id &&
      liveSubscription?.enabled &&
      liveSubscription.loopId === liveHead.id &&
      liveSubscription.connectionKey === subscription.connectionKey &&
      JSON.stringify(liveSubscription.authorityConfig) ===
        JSON.stringify(subscription.authorityConfig) &&
      liveSubscription.eventTypes.includes(`${provider}.ci`)
    )
      return true;
  }
  return false;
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
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .limit(1);
  if (!owner) return false;
  const inserted = await db.transaction(async (tx) => {
    if (!(await hasEnabledCiFollowUp(tx, owner.projectId))) return null;
    const [locked] = await tx
      .select()
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .for(TASK_ROW_LOCK)
      .limit(1);
    if (!locked || locked.projectId !== owner.projectId || hasConversationRetention(locked))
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

    const ci = await settledFailingCi(tx, taskId);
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

/**
 * Failing checks off the newest PR artifact, once CI has settled. Returns
 * null while any check still runs, so GitHub's one-delivery-per-check stream
 * yields one reminder rather than one per red check.
 *
 * Display names come from the newest failing `WebhookCheckCompleted` for the
 * same head; a key without a matching name is shown without its `ci_` prefix.
 */
async function settledFailingCi(
  tx: Tx,
  taskId: string,
): Promise<{
  failingKeys: string[];
  failingChecks: string[];
  headSha: string | null;
  firstError: string | undefined;
} | null> {
  const [pr] = await tx
    .select({ refData: artifacts.refData })
    .from(artifacts)
    .where(and(eq(artifacts.taskId, taskId), eq(artifacts.type, "pr")))
    .orderBy(desc(artifacts.createdAt), desc(artifacts.id))
    .limit(1);
  if (!pr) return null;
  const state = deriveCiState(pr.refData);
  if (state.hasRunning) return null;
  const failingKeys = failingCiCheckKeys(pr.refData);
  if (failingKeys.length === 0) return null;
  const headSha = typeof pr.refData.headSha === "string" ? pr.refData.headSha : null;

  const recent = await tx
    .select({ payload: events.payload })
    .from(events)
    .where(
      and(
        eq(events.taskId, taskId),
        eq(events.eventType, "WebhookCheckCompleted"),
        sql`jsonb_array_length(coalesce(${events.payload}->'failed', '[]'::jsonb)) > 0`,
      ),
    )
    .orderBy(desc(events.createdAt), desc(events.id))
    .limit(50);
  const names = new Map<string, string>();
  for (const row of recent) {
    const payload = row.payload;
    if (payload.type !== "WebhookCheckCompleted") continue;
    if (headSha !== null && payload.headSha !== undefined && payload.headSha !== headSha) continue;
    for (const name of payload.failed) {
      const key = ciCheckKey(name);
      if (!names.has(key)) names.set(key, name);
    }
  }
  const failingChecks = failingKeys.map((key) => names.get(key) ?? key.slice("ci_".length));
  const firstKey = failingKeys[0];
  const firstErr = firstKey === undefined ? undefined : pr.refData[`${firstKey}_err`];
  return {
    failingKeys,
    failingChecks,
    headSha,
    firstError: typeof firstErr === "string" && firstErr ? firstErr : undefined,
  };
}
