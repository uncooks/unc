import { removalPending } from "@/server/engine/agent-data-removal-state";
import { runAfterCommit } from "@/server/task-state/effects/deferred-dispatch";
import { terminallyRemovePendingInputsForAgent } from "@/server/engine/pending-input-outbox";
import { EmittedSystemInputs } from "@/server/engine/pending-input-insert";
import { lockReplacementStartFailureParentRows } from "@/server/engine/goal-child-replacement-start-failure";
import { isReversibleIdleRest } from "./idle-agent-rest";
import type { FencedMutation } from "@/server/mcp/mutation-authority";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, roles, tasks, taskStates, todos, type EventSource } from "@/server/db/schema";
import {
  isStoppedAgentState,
  CLEARED_RETRY_MARKER,
  RETIRED_STOP_REASON,
  runningTimeFor,
  stoppedAtFor,
} from "@/server/db/lifecycle";
import {
  claimAgentRowWithFence,
  EXECUTION_REPO_INVALIDATED,
} from "@/server/engine/agent-execution-repo";
import { McpToolError, deliverOrQueueToAgent } from "@/server/engine/delivery";
import { appendTaskEvent } from "@/server/engine/events";
import { executeStopAgent } from "@/server/engine/lifecycle";
import { formatTodoCancelledLine } from "@/server/engine/messages";
import { publishCommittedTaskMutationWithoutPreImage } from "@/server/engine/user-signals";
import { ulid } from "ulid";
import {
  armValidatorRestartLoss,
  dispatchValidatorRestartLoss,
} from "@/server/engine/manual-agent-replacement";
import { failRunningValidationsForAgent } from "@/server/engine/validation";
import { cleanWorkspaceForStoppedAgent } from "@/server/engine/workspace-clean";
import { isRuntimeConnected } from "@/server/runtime/connection";
import { commitOptionalTaskCardMutation } from "@/server/task-state/card-publication";
import type { ReplacementStartFailureParentLocks } from "@/server/engine/goal-child-replacement-start-failure";
import {
  collectNotificationPublicationKeys,
  resolveNotificationSubjects,
} from "@/server/notifications/notifications";

/**
 * Retiring a dead agent — the escape hatch for a worker that can never finish
 * what it was given.
 *
 * A worker whose spawn failed (runtime out of disk, git error) or that errored
 * out holds an **open assignment todo nobody can complete**: `finish_assignment`
 * only accepts the todo's target, and no tool cancels a todo. That single row
 * wedges the whole task — `handleTaskQuiescence` keeps `errored` agents in its
 * live set and returns early unless every one of them is idle, and quiescence is
 * signal-driven, so once the coordinator goes idle nothing re-evaluates it. The
 * task sits in `running` forever.
 *
 * Retiring closes that loop: the row goes `unknown` (so it leaves the live set),
 * every todo the agent was party to is cancelled, the directives queued for
 * those todos are purged, and whoever was waiting on the other end is told.
 */

/**
 * Cancel every open todo the retired agent is party to and tell the counterpart.
 *
 * Claim semantics: ONE conditional `UPDATE … WHERE completed = false …
 * RETURNING`. A select-then-update would race a legitimate concurrent
 * `finish_assignment` / `answer_question` and overwrite a real outcome with
 * `cancelled: …`; the conditional claim means the winner keeps its resolution
 * and we simply never see the row.
 *
 * Scope — `targetType='agent'` todos that have lost the only party who could
 * close them:
 *   - anything TARGETING the retired agent (assignment / question / blocker):
 *     only its target may complete it, and that target is gone.
 *   - a `question` or `blocker` it CREATED: the reply has nowhere left to land,
 *     and the row sits open on a live counterpart, blocking quiescence.
 *
 * Deliberately NOT in scope: an `assignment` the retired agent created. Only a
 * coordinator creates assignments, and those target OTHER, healthy workers —
 * cancelling them on a coordinator stop would void live work mid-flight and make
 * every one of those workers fail its `finish_assignment`. A coordinator's open
 * `ask_user` is out of scope too: it targets a human, not this agent.
 */
/**
 * True when this row was deliberately stopped and nothing has brought it back.
 *
 * A notice aimed at such a row is worse than no notice. `deliverOrQueueToAgent`
 * cannot hand it over, so it persists a `pendingAgentInputs` row — and on a
 * finite task still in `execute` it arms a spawn repair on top, resurrecting an
 * agent somebody deliberately buried. The row that stays behind is exactly the
 * shape the purge in `releaseTodosForRetiredAgent` exists to prevent: nothing
 * can consume it, and `hasPendingAgentInput` keeps refusing `park_for_review`
 * while it stands. So the whole task ends up stuck on a courtesy message.
 *
 * Nothing is lost by skipping it. The cancellation is recorded on the todo
 * itself, and a manual Start re-reads the todo list.
 *
 * `CLEARED_INTENTIONAL_STOP` wipes the marker at every resurrection, so a
 * counterpart that has been started again is notified normally — as is an
 * ordinary dormant row, whose queued input has a wake coming for it.
 */
async function stoppedForGood(db: AppDb, counterpartId: number): Promise<boolean> {
  const [row] = await db
    .select({
      state: agents.state,
      pid: agents.pid,
      intentionalStopAt: agents.intentionalStopAt,
      stopReason: agents.stopReason,
    })
    .from(agents)
    .where(eq(agents.id, counterpartId))
    .limit(1);
  if (row === undefined) return true;
  return (
    !isReversibleIdleRest(row) &&
    row.intentionalStopAt !== null &&
    row.pid === null &&
    isStoppedAgentState(row.state)
  );
}

export async function releaseTodosForRetiredAgent(
  db: AppDb,
  opts: {
    taskId: string;
    agent: typeof agents.$inferSelect;
    reason: string;
    notify: boolean;
    retainCurrentDream?: boolean;
    skipValidationLoss?: boolean;
  },
): Promise<{ releasedCount: number }> {
  const agentId = opts.agent.id;
  const [task] = await db
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, opts.taskId))
    .limit(1);
  if (!task) return { releasedCount: 0 };

  // Shutdown admission can settle its validation before releasing the todos,
  // so the validation's own question keeps its resolution. Retirement and
  // exact exit captures own their loss separately.
  if (!opts.skipValidationLoss) {
    try {
      await failRunningValidationsForAgent(db, agentId, opts.agent.executionGeneration);
    } catch (err) {
      // Shutdown admission owns this settlement when the caller is in a transaction.
      if (!("$client" in db)) throw err;
      console.warn(`[agent-retire] fail running validations for ${String(agentId)}:`, err);
    }
  }

  let replacementNotices = new EmittedSystemInputs();
  let replacementParentLocks: ReplacementStartFailureParentLocks | undefined;
  const claimed = await commitOptionalTaskCardMutation(
    db,
    {
      taskId: opts.taskId,
      projectId: task.projectId,
      writerKind: "agent",
      entitySources: ["todos"],
      signals: [{ tag: "todoChanged" }],
      retryTerminalLease: true,
      beforeTaskLock: async (tx) => {
        replacementNotices = new EmittedSystemInputs();

        replacementParentLocks = await lockReplacementStartFailureParentRows(tx, opts.taskId);
      },
    },
    async (tx) => {
      // A new todo can revive the row between the stop and this release
      // (`todo-target-revival.ts`); it clears every stop marker in the todo
      // transaction. Under the row lock, a row with no marker left is live
      // again: its todos and queued inputs belong to the revived agent.
      const [current] = await tx
        .select({
          executionGeneration: agents.executionGeneration,
          turnIncarnationId: agents.turnIncarnationId,
          runtimeId: agents.runtimeId,
          intentionalStopAt: agents.intentionalStopAt,
          shutdownRequestedAt: agents.shutdownRequestedAt,
          dreamingQueuedAt: agents.dreamingQueuedAt,
          dreamingRequestedAt: agents.dreamingRequestedAt,
        })
        .from(agents)
        .where(eq(agents.id, agentId))
        .for("update")
        .limit(1);
      if (
        !current ||
        current.executionGeneration !== opts.agent.executionGeneration ||
        current.turnIncarnationId !== opts.agent.turnIncarnationId ||
        current.runtimeId !== opts.agent.runtimeId
      ) {
        return { changed: false, value: [] };
      }
      if (
        current.intentionalStopAt === null &&
        current.shutdownRequestedAt === null &&
        current.dreamingQueuedAt === null
      ) {
        return { changed: false, value: [] };
      }
      const rows = await tx
        .update(todos)
        .set({
          completed: true,
          completedAt: new Date(),
          resolution: `cancelled: ${opts.reason}`,
        })
        .where(
          and(
            eq(todos.taskId, opts.taskId),
            eq(todos.completed, false),
            eq(todos.targetType, "agent"),
            // Never touch half of a cross-task pair. A goal escalation mirrors a
            // child's question onto the goal task (`engine/goal-bridge.ts`,
            // `linkedTodoId`); cancelling only the goal-side row would leave the
            // child coordinator awaiting an answer whose only route just vanished.
            // Leaving the mirror open costs nothing here — the retired row is
            // `unknown`, so quiescence already ignores todos aimed at it — and it
            // survives intact for a later manual Start of the goalie.
            isNull(todos.linkedTodoId),
            or(
              and(
                eq(todos.targetAgentId, agentId),
                inArray(todos.kind, ["assignment", "question", "blocker"]),
              ),
              and(
                eq(todos.createdByAgentId, agentId),
                inArray(todos.kind, ["question", "blocker"]),
              ),
            ),
          ),
        )
        .returning();

      collectNotificationPublicationKeys(
        tx,
        await resolveNotificationSubjects(
          tx,
          rows.map((todo) => `todo:${todo.id}`),
        ),
      );

      // Final stops abandon every queued kind. A graceful shutdown can retain
      // the exact review it will finish before exiting. An unrelated surviving
      // row is undeliverable forever and still reads as live input to
      // `hasPendingAgentInput` (`task-state/owners.ts`), which blocks both
      // `park_for_review` and `park_dormant`: the task sits in `execute` with no
      // transition left to re-run and nothing to time it out.
      //
      // Rows keyed on a todo this pass cancelled go too, whoever they target.
      // An assignment queued with `refId = todo.id` must not survive the todo's
      // cancellation and reach a later manually started worker.
      const claimedIds = rows.map((r) => r.id);
      await terminallyRemovePendingInputsForAgent(tx, {
        taskId: opts.taskId,
        agentId,
        reason: "deliberate_stop",
        cause: "retired",
        additionalRefIds: claimedIds,
        ...(opts.retainCurrentDream && current.turnIncarnationId && current.dreamingRequestedAt
          ? {
              retainDream: {
                executionGeneration: current.executionGeneration,
                spawnIncarnationId: current.turnIncarnationId,
                dreamingRequestedAt: current.dreamingRequestedAt.toISOString(),
              },
            }
          : {}),
        ...(opts.agent.turnIncarnationId === null
          ? {}
          : {
              replacementFailure: {
                executionGeneration: opts.agent.executionGeneration,
                spawnIncarnationId: opts.agent.turnIncarnationId,
                error: "agent retired before consuming its initial assignment",
                commandIdPrefix: `agent-retire:${String(agentId)}:${String(opts.agent.executionGeneration)}`,
                parentLocks: replacementParentLocks,
                emitted: replacementNotices,
              },
            }),
      });
      return { changed: rows.length > 0, value: rows };
    },
  ).then((outcome) => outcome.value);
  await replacementNotices.publish(db);

  if (claimed.length === 0) return { releasedCount: 0 };

  if (!opts.notify) return { releasedCount: claimed.length };

  const notifyCounterparts = async (root: AppDb) => {
    for (const todo of claimed) {
      // The counterpart is the OTHER end of the todo: whoever delegated the work
      // to the retired agent, or whoever it was waiting on.
      const counterpartId =
        todo.targetAgentId === agentId ? todo.createdByAgentId : todo.targetAgentId;
      if (counterpartId == null || counterpartId === agentId) continue;
      if (await stoppedForGood(root, counterpartId)) continue;

      const line = formatTodoCancelledLine({
        kind: todo.kind,
        seq: todo.seq,
        agentWire: opts.agent.wireName,
        reason: opts.reason,
      });
      try {
        await deliverOrQueueToAgent(root, {
          taskId: opts.taskId,
          targetAgentId: counterpartId,
          payload: line,
          interruptAfterInput: false,
          kind: "todo_cancelled_notice",
          refId: todo.id,
          notificationId: `todo-retirement-cancelled:${todo.id}:${String(counterpartId)}`,
        });
      } catch (err) {
        console.warn(`[agent-retire] cancellation notice for todo ${todo.id}:`, err);
      }
    }
  };
  if ("$client" in db) await notifyCounterparts(db);
  else runAfterCommit(db, "agent retirement cancellation notices", notifyCounterparts);

  return { releasedCount: claimed.length };
}

export interface RetireOutcome {
  /** Open todos the retire cancelled. */
  releasedCount: number;
  /** A durable removal owns the runtime cleanup. */
  pendingRuntimeCleanup: boolean;
}

/**
 * Retire an agent that cannot come back on its own: mark the row deliberately
 * stopped, stop any surviving process, recover anything it was holding, and
 * release its todos.
 *
 * NOT the path for a healthy worker — `initiateAgentShutdown` (dream-then-exit)
 * owns that. This is for `errored` / `unknown` / unreachable rows, which that
 * path cannot serve at all: it throws when the runtime is disconnected, and
 * otherwise only queues a dream that `dispatchNextWorkerDream` skips for
 * non-live agents, leaving the row `errored` with a stale marker forever.
 */
export async function retireAgent(
  db: AppDb,
  agent: typeof agents.$inferSelect,
  opts: { reason: string; stopReason?: string; source: EventSource; fence?: FencedMutation },
): Promise<RetireOutcome> {
  // DB write BEFORE the runtime command — the stop-ordering invariant: the
  // `AgentExited` handler reads a pre-written `unknown` as "deliberately
  // stopped" and skips the coordinator→failed cascade.
  //
  // Two passes, because a retire can RACE a resurrection. The caller's `agent`
  // is a snapshot: between reading it and here, a manual Start (or a delivery
  // that beat the `RETIRED_STOP_REASON` guard in `tryAutoRespawn`) can have
  // spawned a fresh process and moved the row to `working` with a new
  // `runtimeId`. Deciding the stop off the stale snapshot would skip
  // `executeStopAgent` — leaving that process alive while the DB says retired
  // and its assignments are cancelled. So each pass re-reads the row it just
  // wrote (`returning()`) and stops whatever runtime handle that row carries;
  // the second pass catches a spawn that landed during the first stop. Bounded
  // at two — this is a race window, not a fight.
  let stopped = false;
  let pendingCleanup = false;
  let live: typeof agents.$inferSelect | undefined;
  // Re-derived at the top of every pass rather than read once: the resurrection
  // this loop exists to catch is a manual Start, which is also the one action
  // that clears the repository-invalidation fence. A snapshot taken before the
  // first pass would still claim the row is fenced on the second.
  let observed: typeof agents.$inferSelect = agent;
  const lossRepairIds: string[] = [];
  for (let pass = 0; pass < 2; pass++) {
    // A repository-invalidated row retains its marker. Its removal owns the
    // old process, which need not have the incarnation now on the row.
    const pending = new Set<number>();
    const claimIntent = (writer: AppDb, owner: typeof agents.$inferSelect) =>
      claimAgentRowWithFence(writer, {
        agent: owner,
        onClaimed: async (tx, claimed) => {
          if (
            claimed.runtimeId !== null &&
            (await removalPending(tx, claimed.runtimeId, claimed.id))
          )
            pending.add(claimed.id);

          const [role] = claimed.roleId
            ? await tx
                .select({ isValidator: roles.isValidator })
                .from(roles)
                .where(eq(roles.id, claimed.roleId))
                .limit(1)
            : [];
          const [state] = await tx
            .select({ cycle: taskStates.cycle })
            .from(taskStates)
            .where(eq(taskStates.taskId, claimed.taskId))
            .limit(1);
          if (!state) throw new Error("Retirement owner task state is missing");
          const repairId = await armValidatorRestartLoss(tx, {
            taskId: claimed.taskId,
            originCycle: state.cycle,
            agentId: claimed.id,
            executionGeneration: claimed.executionGeneration,
            ownerId: `retire:${ulid()}`,
            reason: "the validator agent was retired",
            mode: "retirement",
            // The role flag can change while a pass is running. It decides
            // only the empty witness; actual pass ownership decides loss.
            witnessWhenEmpty: role?.isValidator === true,
            witness: {
              runtimeId: claimed.runtimeId,
              spawnIncarnationId: claimed.turnIncarnationId,
            },
          });
          if (repairId !== null) lossRepairIds.push(repairId);
        },
        values: ({ observed: row, invalidated }) => ({
          state: invalidated ? "errored" : "unknown",
          pid: null,
          // Explicit rather than merely preserved by the CAS predicate: this is
          // the row's durable fence, and it must be impossible to read this
          // write as clearing it.
          errorType: invalidated ? EXECUTION_REPO_INVALIDATED : row.errorType,
          intentionalStopAt: invalidated ? (row.intentionalStopAt ?? new Date()) : new Date(),
          stopReason: invalidated
            ? EXECUTION_REPO_INVALIDATED
            : (opts.stopReason ?? RETIRED_STOP_REASON),
          shutdownRequestedAt: null,
          dreamingRequestedAt: null,
          dreamingQueuedAt: null,
          // The retry scan skips retired rows, so an armed provider retry would
          // never run yet keep reading as pending and keep a scheduler deadline.
          ...CLEARED_RETRY_MARKER,
          ...(invalidated
            ? { ...stoppedAtFor("errored"), ...runningTimeFor("errored") }
            : { ...stoppedAtFor("unknown"), ...runningTimeFor("unknown") }),
        }),
      });
    const claim = opts.fence
      ? await opts.fence(async (tx) => {
          const [owner] = await tx
            .select()
            .from(agents)
            .where(eq(agents.id, agent.id))
            .for("update")
            .limit(1);
          if (
            !owner ||
            owner.executionGeneration !== agent.executionGeneration ||
            owner.turnIncarnationId !== agent.turnIncarnationId ||
            owner.runtimeId !== agent.runtimeId
          ) {
            throw new McpToolError("stale or superseded stop owner");
          }
          return claimIntent(tx, owner);
        })
      : await claimIntent(db, observed);
    pendingCleanup = pending.has(agent.id);
    const executionInvalidated = claim.invalidated;
    observed = claim.updated ?? claim.observed;
    live = claim.updated ?? live;
    const rid = live?.runtimeId ?? claim.observed.runtimeId ?? agent.runtimeId;

    // A normal retirement also stops an in-flight spawn without a pid.
    if (!executionInvalidated && !pendingCleanup && rid && isRuntimeConnected(rid)) {
      try {
        await executeStopAgent({ ...(live ?? claim.observed), runtimeId: rid });
        stopped = true;
      } catch (err) {
        console.warn(`[agent-retire] stop agent ${String(agent.id)}:`, err);
      }
    }

    const [after] = await db.select().from(agents).where(eq(agents.id, agent.id)).limit(1);
    if (
      opts.fence &&
      (!after ||
        after.executionGeneration !== agent.executionGeneration ||
        after.turnIncarnationId !== agent.turnIncarnationId ||
        after.runtimeId !== agent.runtimeId)
    ) {
      break;
    }
    if (after) observed = after;
    // Settled means "the row still reads as what THIS pass wrote", which for a
    // fenced agent is `errored`, not `unknown`. Testing only for `unknown`
    // would never break on a fenced row: it would burn the second pass and fire
    // a second `executeStopAgent` on every such retire, with a "came back
    // during retire" warning describing a race that never happened.
    //
    // The MARKER is part of that test, not just the state. A row whose state
    // matches but whose marker no longer agrees with the classification we
    // wrote is precisely the hybrid this pass must correct — accepting it as
    // settled would skip the corrective pass and leave the disagreement
    // durable. A claim that never landed is never settled.
    const settled =
      claim.updated != null &&
      after?.state === (executionInvalidated ? "errored" : "unknown") &&
      (after.errorType === EXECUTION_REPO_INVALIDATED) === executionInvalidated;
    if (settled) break;
    console.warn(
      `[agent-retire] agent ${String(agent.id)} came back as ${after?.state ?? "?"} during retire — re-burying`,
    );
  }

  if (!pendingCleanup && observed.stopReason === RETIRED_STOP_REASON) {
    await cleanWorkspaceForStoppedAgent(db, observed);
  }

  await appendTaskEvent(db, {
    taskId: agent.taskId,
    agentId: agent.id,
    eventType: "StopAgent",
    source: opts.source,
    payload: { type: "StopAgent", userId: "", agentId: agent.wireName, stopped },
  });

  // Settle the committed loss captures before cancelling ordinary todos.
  for (const repairId of lossRepairIds) await dispatchValidatorRestartLoss(db, repairId);
  const released = await releaseTodosForRetiredAgent(db, {
    taskId: agent.taskId,
    agent: observed,
    reason: opts.reason,
    notify: true,
    skipValidationLoss: true,
  });

  await publishCommittedTaskMutationWithoutPreImage(db, {
    taskId: agent.taskId,
    signals: [{ tag: "agentChanged" }, { tag: "taskChanged" }],
  });

  return { ...released, pendingRuntimeCleanup: pendingCleanup };
}

/**
 * True when `stop_agent` must retire the target instead of asking it to dream
 * its way out.
 *
 * `errored` / `unknown` are the dead rows the dream path cannot serve at all.
 * The third arm is the never-launched one: no process (`pid == null`) on a
 * runtime we cannot reach, i.e. a spawn that died before it ever ran. A LIVE
 * worker (pid set) behind a transient WS drop is deliberately excluded — burying
 * it would cancel work still in flight and skip its memory review, so it keeps
 * the old "target runtime not connected" error and the coordinator can retry.
 */
export function agentNeedsRetire(agent: typeof agents.$inferSelect): boolean {
  if (agent.state === "errored" || agent.state === "unknown") return true;
  if (agent.pid != null) return false;
  return !agent.runtimeId || !isRuntimeConnected(agent.runtimeId);
}
