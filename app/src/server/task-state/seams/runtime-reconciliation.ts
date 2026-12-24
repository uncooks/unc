import { settleTransportReceipt, type TransportReceipt } from "@/server/engine/input-transport";
import { EFFECT_INTENT_SPECS } from "@/server/task-state/effects/intents";
import {
  sameVerifiedGitRepository,
  verifiedGitRepositorySchema,
  type VerifiedGitRepository,
} from "@/server/git/verified-repository-owner";
import {
  TaskLocalRuntimeProcessingError,
  asTaskLocalRuntimeProcessingError,
} from "@/server/runtime/task-local-processing-error";
import { LifecycleCorruptionError } from "@/server/lifecycle/reducer";
import { TaskStateReplayConflictError } from "@/server/task-state/errors";
import { armRuntimeProcessingFailure } from "@/server/runtime/runtime-processing-failure";
import { upsertRuntimeSignalRejection } from "@/server/runtime/signal-rejection-record";
import { runtimeSignalReceiptIdentity } from "@/server/runtime/signal-receipt-identity";
import type { ActiveAgentsOutcome } from "@/server/runtime/signal-execution";
import type { ReportedProcessIdentity } from "@/server/runtime/runtime-processing-failure-contract";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import type { AgentLifecycleEventPayload } from "@/lib/lifecycle-events";
import { MAX_RUNTIME_AGENTS } from "@/lib/runtime-limits";
import { withRuntimeFencedFrameRetry } from "@/server/runtime/fenced-frame-retry";
import { readTaskExecutionPausedBatch } from "@/server/task-state/pause-policy";
import {
  findTaskPauseStopsBatch,
  taskPauseExecutionKey,
  type TaskPauseExecution,
  rearmObservedTaskPauseStop,
  settleObservedTaskResumeLaunch,
} from "@/server/runtime/task-pause";
import { isDeepStrictEqual } from "node:util";
import { lifecycleTaskPrefixFromLockedRows } from "@/server/lifecycle/owner-locks";
import {
  appendAndProjectAgentLifecycleObservations,
  isObservationOnlyAgentReduction,
} from "@/server/lifecycle/projector";
import type { RuntimeSignalLifecycleOwnerRows } from "@/server/runtime/signal-owner-rows";
import { withTaskTerminalLeaseRetry } from "@/server/db/retry";
import { getColumns, sql } from "drizzle-orm";
import { isSpawnFailureFence } from "@/lib/agent-error-kind";
/**
 * ActiveAgents -> durable agent/task projection seam.
 *
 * `handleRuntimeSignal` invokes this synchronously in the ActiveAgents case,
 * before it can process any subsequently buffered runtime signals. Keep that
 * ordering: snapshot reconciliation and auto-resume must finish first.
 */
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { parentFirstTaskOrder, rootCollabTaskSql } from "@/server/task-state/task-batch-locks";
import { and, eq, inArray, isNotNull, isNull, notInArray, or } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  events,
  pendingAgentInputs,
  pollGuardrailEpisodes,
  taskEffects,
  taskAgentResumeOwners,
  taskStates,
  tasks,
} from "@/server/db/schema";
import {
  CLEARED_INTENTIONAL_STOP,
  CLEARED_RETRY_MARKER,
  FORK_SETUP_FAILED_STOP_REASON,
} from "@/server/db/lifecycle";
import {
  dispatchPendingInputsForAgent,
  ensurePendingInputsDrainable,
  rearmPendingInputClaimsForAgent,
} from "@/server/engine/delivery";
import {
  insertTaskEventRow,
  publishInsertedTaskEvent,
  publishInsertedTaskEventToUi,
} from "@/server/engine/events";
import { logStateDecision } from "@/server/logging/state-decisions";
import { resumeInterruptedAgents } from "@/server/engine/lifecycle";
import { armTaskQuiescence, collectTaskQuiescence } from "@/server/scheduler/due-work-producers";
import { consumptionRearmsReviewDream } from "@/server/engine/dream-eligibility";
import { dreamInputOutstanding } from "@/server/engine/dream-input";
import {
  recoverIdleRestInterruptedTurn,
  settleIdleRestStopFromExit,
} from "@/server/engine/idle-agent-park";
import { isReversibleIdleRest } from "@/server/engine/idle-agent-rest";
import { endActivePollGuardrailEpisode } from "@/server/engine/poll-guardrails";
import {
  EXECUTION_REPO_INVALIDATED,
  joinInvalidationWitness,
} from "@/server/engine/agent-execution-repo";
import { armCoordinatorNoRecoveryFailure } from "@/server/engine/coordinator-exhaustion";
import {
  armErrorOccurrenceFollowups,
  armRetryForError,
  confirmsKeptQuotaReport,
  errorOccurrenceAt,
  isResumeWarmupQuotaReplay,
  repeatsRecordedError,
  reportedAgentError,
} from "@/server/engine/agent-error-occurrence";
import type { EventPayloadJson } from "@/server/db/json-types";
import { isRetiredAgent } from "@/server/db/lifecycle";
import type { Tx } from "@/server/task-state/tx";
import {
  removeWorktreeCommand,
  sendRuntimeCommand,
  stopAgentCommand,
} from "@/server/runtime/commands";
import { type RuntimeSignal } from "@/server/runtime/protocol";
import { mapWireStateToDbAgentState } from "@/server/runtime/signals/agent-state";
import {
  SessionSupersededError,
  type AppDbOrTx,
  type SessionAuthority,
} from "@/server/runtime/session-authority";
import {
  installActiveAgentsSnapshotAfterRuntimeLock,
  type OrderedActiveAgentsSnapshot,
} from "@/server/runtime/state-stream-order";
import {
  admitRuntimeLiveTransitions,
  LIVE_AGENT_STATES,
  lockRuntimeCapacity,
} from "@/server/task-state/runtime-capacity";
import { settleRuntimeSpawnEffectsFromEvidence } from "@/server/task-state/effects/runtime-spawn-settlement";
import { recordDerivedTaskCardUpsert } from "@/server/task-state/card-publication";
import { lockLifecycleOwnerProjection } from "@/server/task-state/lifecycle-owner-projection";
import {
  canonicalOwnerMutationDate,
  TaskOwnerMutationConflictError,
  type TaskOwnerMutation,
} from "@/server/task-state/owner-mutations";
import {
  newRuntimeSignalTaskCard,
  appendRuntimeAgentLifecycle,
  appendRuntimeAgentLifecycleWithMutations,
  publishRuntimeLifecycleIntents,
} from "@/server/runtime/signals/lifecycle";
import { LifecycleDuplicateError, type LifecycleAppendResult } from "@/server/lifecycle/projector";
import {
  consumeDeliveredInput,
  terminallyRemovePendingInput,
  unclaimPendingInputsForIncarnation,
} from "@/server/engine/pending-input-outbox";
import {
  lockReplacementStartFailureParentRows,
  type ReplacementStartFailureParentLocks,
} from "@/server/engine/goal-child-replacement-start-failure";
import { EmittedSystemInputs } from "@/server/engine/pending-input-insert";
import {
  settleLostRuntimeCommands,
  stampRuntimeCommandProcessAbsence,
} from "@/server/engine/lost-runtime-commands";

export interface RuntimeReconciliationFollowup {
  /** Unknown snapshot agents use a stable orphan-agent key until they have a task owner. */
  taskId: string;
  run: () => Promise<void>;
}

/** Keep each task's callback order while allowing unrelated repairs to make progress. */
export async function runRuntimeReconciliationFollowups(
  followups: readonly RuntimeReconciliationFollowup[],
): Promise<void> {
  const tasks = new Map<string, RuntimeReconciliationFollowup[]>();
  for (const followup of followups) {
    const group = tasks.get(followup.taskId) ?? [];
    group.push(followup);
    tasks.set(followup.taskId, group);
  }
  const groups = [...tasks.values()];
  let next = 0;
  const workers = await Promise.allSettled(
    Array.from({ length: Math.min(4, groups.length) }, async () => {
      while (next < groups.length) {
        const group = groups[next++];
        if (!group) continue;
        try {
          for (const followup of group) await followup.run();
        } catch (error) {
          if (error instanceof SessionSupersededError) throw error;
          console.error("[runtime-reconciliation] task followup failed", group[0]?.taskId, error);
        }
      }
    }),
  );
  // A failed task cannot release the barrier while another task's tail is still running.
  for (const worker of workers) if (worker.status === "rejected") throw worker.reason;
}

type ActiveAgentsSignal = Extract<RuntimeSignal, { type: "ActiveAgents" }>;
type AgentRow = typeof agents.$inferSelect;

/** The due job settles whatever one snapshot's postcommit leaves behind. */
const LOST_RUNTIME_COMMANDS_PER_SNAPSHOT = 50;
export const ACTIVE_AGENTS_TASK_GROUP_BATCH_SIZE = 16;
const ACTIVE_AGENTS_DROPPED_DELIVERY_BATCH_SIZE = 500;

export class ActiveAgentsTaskGroupLimitError extends Error {
  constructor(readonly groupCount: number) {
    super(
      `ActiveAgents snapshot spans ${String(groupCount)} task groups; maximum is ${String(MAX_RUNTIME_AGENTS)}`,
    );
    this.name = "ActiveAgentsTaskGroupLimitError";
  }
}

function invalidationSupersedingGeneration(payload: typeof taskEffects.$inferSelect.payload) {
  if (
    typeof payload !== "object" ||
    payload === null ||
    !("executionInvalidationCleanup" in payload) ||
    typeof payload.executionInvalidationCleanup !== "object" ||
    payload.executionInvalidationCleanup === null ||
    !("supersedingExecutionGeneration" in payload.executionInvalidationCleanup)
  ) {
    return null;
  }
  const generation = payload.executionInvalidationCleanup.supersedingExecutionGeneration;
  return typeof generation === "number" && Number.isSafeInteger(generation) ? generation : null;
}

async function isExactInvalidationLiveWitness(
  tx: AppDbOrTx,
  agent: AgentRow,
  witness: {
    runtimeId: string;
    executionGeneration: number;
    spawnIncarnationId: string | null;
    worktreePath?: string | null;
  },
): Promise<boolean> {
  if (
    !witness.worktreePath ||
    witness.spawnIncarnationId === null ||
    agent.runtimeId !== witness.runtimeId ||
    agent.turnIncarnationId !== witness.spawnIncarnationId
  ) {
    return false;
  }
  if (
    witness.executionGeneration === agent.executionGeneration ||
    witness.executionGeneration === agent.executionGeneration - 1
  ) {
    return true;
  }
  const effects = await tx
    .select({
      runtimeId: taskEffects.runtimeId,
      executionGeneration: taskEffects.executionGeneration,
      spawnIncarnationId: taskEffects.spawnIncarnationId,
      payload: taskEffects.payload,
    })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, agent.taskId),
        eq(taskEffects.effectKind, "runtime_stop"),
        eq(taskEffects.agentId, String(agent.id)),
      ),
    )
    .limit(64);
  return effects.some(
    (effect) =>
      effect.runtimeId === witness.runtimeId &&
      effect.executionGeneration === witness.executionGeneration &&
      effect.spawnIncarnationId === witness.spawnIncarnationId &&
      invalidationSupersedingGeneration(effect.payload) === agent.executionGeneration,
  );
}

/**
 * An exact-identity Idle snapshot ends a dream whose prompt the agent already
 * consumed, as the runtime Idle signal's dream-complete branch does. A worker
 * shutdown dream is left to `settleAbandonedWorkerDream`, which this snapshot's
 * idle observation satisfies and which also stops the worker. The marker is
 * re-read because this snapshot's delivery dispositions may have released it.
 */
async function snapshotCompletesDream(
  tx: AppDbOrTx,
  cur: AgentRow,
  observedState: AgentRow["state"],
): Promise<boolean> {
  if (
    observedState !== "idle" ||
    cur.dreamingRequestedAt === null ||
    cur.shutdownRequestedAt !== null ||
    cur.retryNotBefore !== null ||
    cur.state === "errored"
  )
    return false;
  const [held] = await tx
    .select({ dreamingRequestedAt: agents.dreamingRequestedAt })
    .from(agents)
    .where(and(eq(agents.id, cur.id), eq(agents.dreamingRequestedAt, cur.dreamingRequestedAt)))
    .limit(1);
  if (!held) return false;
  return !(await dreamInputOutstanding(tx, cur));
}

/**
 * The socket loss that left this process unconfirmed also held back its
 * coordinator's provisional no-recovery close (the handler leaves it alone
 * while the process is unconfirmed). Once this reconciliation confirms the
 * process, present or gone, the occurrence is armed again under this lifecycle
 * event with whatever remains of its settle.
 */
async function rearmNoRecoveryAfterConfirmation(
  tx: Tx,
  agentId: number,
  lifecycleEventId: string,
): Promise<void> {
  const [agent] = await tx.select().from(agents).where(eq(agents.id, agentId)).limit(1);
  if (agent?.processUnconfirmedAt !== null) return;
  await armCoordinatorNoRecoveryFailure(tx, {
    agent,
    armedBy: { kind: "reconcile", lifecycleEventId },
  });
}

/**
 * Whether this snapshot reports an Idle that ends a turn the control plane did
 * not see end. The live Idle for it was buffered behind the snapshot and is
 * declined as superseded, so the snapshot owes that Idle's durable reactions.
 * `agents.turn_epoch` and `turn_incarnation_id` advance only on applied runtime
 * evidence and survive socket close, so an idle → idle turn that ran entirely
 * during an outage shows as a changed epoch, while a reconnect that observed
 * nothing new compares equal.
 */
export function snapshotRevealsUnobservedIdle(
  cur: Pick<AgentRow, "state" | "resumeNudgePending" | "turnIncarnationId" | "turnEpoch">,
  snap: { spawnIncarnationId?: string; turnEpoch?: number },
  observedState: AgentRow["state"],
): boolean {
  if (observedState !== "idle") return false;
  if (cur.state === "working" || cur.resumeNudgePending) return true;
  if ((snap.spawnIncarnationId ?? null) !== cur.turnIncarnationId) return true;
  return snap.turnEpoch !== undefined && snap.turnEpoch !== cur.turnEpoch;
}

function projectedAgentTiming(agent: AgentRow, state: AgentRow["state"], now: Date) {
  const wasRunningSince = agent.runningSince?.getTime();
  return {
    stoppedAt: state === "unknown" || state === "errored" ? now : null,
    runningMs:
      state === "working" || wasRunningSince === undefined
        ? agent.runningMs
        : agent.runningMs + Math.max(0, now.getTime() - wasRunningSince),
    runningSince: state === "working" ? (agent.runningSince ?? now) : null,
  };
}

export interface ReconcileActiveAgentsInput {
  runtimeId: string;
  signal: ActiveAgentsSignal;
  signalId?: string;
  envelope?: string;
  authority: SessionAuthority;
  /** Legacy promptness hint; durable SessionAuthority remains the correctness boundary. */
  isSessionAuthoritative?: () => boolean;
  /** Caller-owned because its transaction/command ordering is local to signals.ts. */
  refireExecutionInvalidationFence: (
    agent: AgentRow,
    worktreePath?: string,
    teardownGeneration?: number,
    liveWitness?: {
      reconciliationId: string;
      snapshotDedupeKey: string;
      runtimeId: string;
      executionGeneration: number;
      spawnIncarnationId: string;
      worktreePath: string;
    },
  ) => Promise<void>;
}

/** Indexed absent-owner scans used by ActiveAgents; stopped history is excluded. */
export function activeAgentsLiveOwnersQuery(tx: AppDbOrTx, runtimeId: string) {
  return tx
    .select()
    .from(agents)
    .where(and(eq(agents.runtimeId, runtimeId), inArray(agents.state, [...LIVE_AGENT_STATES])));
}

/**
 * Reported processes whose row is still `unknown`. Socket close skips those
 * rows, so the snapshot must prove such a process absent (clearing its pid) or
 * it would hold a capacity slot forever.
 */
export function activeAgentsUnconfirmedProcessOwnersQuery(tx: AppDbOrTx, runtimeId: string) {
  return tx
    .select()
    .from(agents)
    .where(
      and(
        eq(agents.runtimeId, runtimeId),
        or(
          and(isNotNull(agents.pid), eq(agents.state, "unknown")),
          isNotNull(agents.processUnconfirmedAt),
        ),
      ),
    );
}

export function activeAgentsForkCleanupOwnersQuery(tx: AppDbOrTx, runtimeId: string) {
  return tx
    .select()
    .from(agents)
    .where(and(eq(agents.runtimeId, runtimeId), isNotNull(agents.forkCleanupAttemptId)));
}

export function activeAgentsInvalidatedOwnersQuery(tx: AppDbOrTx, runtimeId: string) {
  return tx
    .select()
    .from(agents)
    .where(and(eq(agents.runtimeId, runtimeId), eq(agents.errorType, EXECUTION_REPO_INVALIDATED)));
}

/**
 * Retry-parked rows whose process was last seen through a socket close. The
 * close alone does not prove the process died, so the retry pass waits for
 * this snapshot to record its absence before replacing it.
 */
export function activeAgentsDisconnectedRetryOwnersQuery(tx: AppDbOrTx, runtimeId: string) {
  return tx
    .select(getColumns(agents))
    .from(agents)
    .innerJoin(events, eq(events.id, agents.lastLifecycleEventId))
    .where(
      and(
        eq(agents.runtimeId, runtimeId),
        isNotNull(agents.retryNotBefore),
        // Same rows as `state IN ('errored', 'unknown')` over the closed state
        // enum, but the planner cannot prove the predicate of the global
        // agents_scheduler_retry_resume_candidates_v2_idx from it. Otherwise a
        // runtime owning most agents makes that id-ordered index look cheapest
        // and the walk visits every foreign retry owner; this way the scan stays
        // on agents_runtime_retry_armed_idx for the target runtime.
        notInArray(agents.state, [...LIVE_AGENT_STATES]),
        isNull(agents.pid),
        eq(events.eventType, "AgentLifecycleDisconnected"),
      ),
    );
}

export async function reconcileActiveAgents(
  db: AppDb,
  input: ReconcileActiveAgentsInput,
): Promise<ActiveAgentsOutcome> {
  const { authority, runtimeId, signal } = input;
  const legacyPromptAuthority =
    authority.activeConnectionSeq === 0 && input.isSessionAuthoritative !== undefined;
  const promptAuthority = input.isSessionAuthoritative;
  const snapshotDecision = (
    decision: "obsolete" | "rejected" | "applied",
    reason: string,
  ): void => {
    logStateDecision({
      subject: "runtime",
      subjectId: runtimeId,
      decision,
      reason,
      site: "reconcile.active-agents",
      runtimeId,
      detail: {
        connection_id: signal.connectionId,
        snapshot_digest: signal.snapshotDigest,
        stream_epoch: signal.streamEpoch ?? null,
        high_water: signal.stateSequenceHighWater ?? null,
        agents: signal.agents.length,
      },
    });
  };
  const warnSuperseded = () => {
    snapshotDecision("obsolete", "session_superseded");
  };
  if (signal.streamEpoch === undefined || signal.stateSequenceHighWater === undefined) {
    snapshotDecision("rejected", "missing_stream_barrier");
    return { accepted: false, reason: "missing_stream_barrier" };
  }
  const orderedSnapshot: OrderedActiveAgentsSnapshot = {
    ...signal,
    streamEpoch: signal.streamEpoch,
    stateSequenceHighWater: signal.stateSequenceHighWater,
  };
  if (legacyPromptAuthority && promptAuthority && !promptAuthority()) {
    warnSuperseded();
    return { accepted: false, reason: "session_superseded" };
  }

  interface TaskGroup {
    reconciliations: {
      agent: AgentRow;
      mutation?: TaskOwnerMutation;
      observed: {
        executionGeneration: number;
        state: AgentRow["state"];
        pid: number | null;
        turnEpoch: number | null;
        spawnIncarnationId: string | null;
        at: Date;
      };
      obsoleteReason?: string;
    }[];
    settlements: {
      agentId: number;
      executionGeneration: number;
      spawnIncarnationId: string;
    }[];
  }
  type PostCommit = RuntimeReconciliationFollowup;
  interface CandidateEvidence {
    agentId: number;
    runtimeId: string | null;
    executionGeneration: number;
    spawnIncarnationId: string | null;
    reported: { executionGeneration: number; spawnIncarnationId: string | null } | null;
  }
  interface Participation {
    cycle: number;
    candidates: CandidateEvidence[];
  }
  const excluded = new Map<string, Participation & { error: TaskLocalRuntimeProcessingError }>();
  const excludedTaskIds = new Set<string>();
  let participating = new Map<string, Participation>();
  const reportedById = new Map(
    signal.agents.map((snap) => [
      Number(snap.agentId),
      {
        executionGeneration: snap.executionGeneration ?? 0,
        spawnIncarnationId: snap.spawnIncarnationId ?? null,
      },
    ]),
  );
  const rejected = (reason: string) => ({ installed: false as const, reason });

  const attemptStatus = { committed: false };
  const commitSnapshot = async () => {
    attemptStatus.committed = false;
    const result = await db.transaction(async (tx) => {
      participating = new Map();
      // The runtime row is the capacity serialization point; the stream cursor
      // follows it before any task/agent owner locks. Everything below remains
      // in this transaction, so admission or projection failure rolls the
      // barrier back together with every task/agent owner mutation.
      const runtime = await lockRuntimeCapacity(tx, runtimeId, { nonWaiting: true });
      if (!runtime) {
        snapshotDecision("obsolete", "runtime_missing");
        return rejected("runtime_missing");
      }
      if (
        runtime.activeConnectionId !== authority.connectionId ||
        runtime.activeConnectionSeq !== authority.activeConnectionSeq
      ) {
        snapshotDecision("obsolete", "authority_moved");
        return rejected("authority_moved");
      }
      if (!legacyPromptAuthority) {
        const installed = await installActiveAgentsSnapshotAfterRuntimeLock(
          tx,
          authority,
          orderedSnapshot,
        );
        if (!installed.installed) {
          snapshotDecision("obsolete", installed.reason);
          return rejected(installed.reason);
        }
      }

      snapshotDecision("applied", "reconciling");
      const snapshotIds = [
        ...new Set(
          signal.agents.flatMap((snap) => {
            const id = Number.parseInt(snap.agentId, 10);
            return Number.isNaN(id) ? [] : [id];
          }),
        ),
      ];
      // Never hydrate the runtime's stopped history. Snapshot owners are exact
      // PK lookups; absent owners are limited to the partial live and failed-
      // fork indexes because those are the only rows reconciliation can mutate.
      const candidates = activeAgentsLiveOwnersQuery(tx, runtimeId)
        .unionAll(activeAgentsUnconfirmedProcessOwnersQuery(tx, runtimeId))
        .unionAll(activeAgentsForkCleanupOwnersQuery(tx, runtimeId))
        .unionAll(activeAgentsInvalidatedOwnersQuery(tx, runtimeId))
        .unionAll(activeAgentsDisconnectedRetryOwnersQuery(tx, runtimeId))
        .unionAll(
          tx
            .select()
            .from(agents)
            .where(
              and(
                eq(agents.runtimeId, runtimeId),
                sql`EXISTS (
          SELECT 1 FROM task_effects pause_stop WHERE pause_stop.runtime_id=${runtimeId}
          AND pause_stop.agent_id=${agents.id}::text AND pause_stop.effect_kind='runtime_stop'
          AND pause_stop.state IN ('pending','leased','ambiguous') AND pause_stop.payload->'taskPause' IS NOT NULL
        )`,
              ),
            ),
        )
        .unionAll(
          tx
            .select(getColumns(agents))
            .from(agents)
            .innerJoin(pendingAgentInputs, eq(pendingAgentInputs.targetAgentId, agents.id))
            .where(eq(agents.runtimeId, runtimeId)),
        );
      const candidateQuery =
        snapshotIds.length === 0
          ? candidates
          : tx
              .select()
              .from(agents)
              .where(and(eq(agents.runtimeId, runtimeId), inArray(agents.id, snapshotIds)))
              .unionAll(candidates);
      const candidateOwners = candidateQuery.as("snapshot_candidate_owners");
      const candidateAgents = await tx
        .select({ agent: getColumns(candidateOwners), phase: taskStates.phase })
        .from(candidateOwners)
        .leftJoin(taskStates, eq(taskStates.taskId, candidateOwners.taskId));
      const dbAgentById = new Map<number, AgentRow>();
      const closedTaskIds = new Set<string>();
      for (const { agent, phase } of candidateAgents) {
        dbAgentById.set(agent.id, agent);
        if (phase === "closed") closedTaskIds.add(agent.taskId);
      }
      let dbAgents = [...dbAgentById.values()];
      const candidateTaskIds = [
        ...new Set([...dbAgents.map((agent) => agent.taskId), ...excludedTaskIds]),
      ];
      // A dropped first assignment can close a replacement and therefore needs
      // the goal prefix. The runtime lock stabilizes claim ownership while we
      // discover those exact rows and lock their parents before any child.
      const receipts = new Map<string, TransportReceipt>();
      const conflicts = new Set(signal.agents.flatMap((s) => s.pendingDeliveryIds ?? []));
      for (const snap of signal.agents) {
        if (!snap.spawnIncarnationId) continue;
        for (const disposition of snap.deliveryDispositions ?? []) {
          const receipt: TransportReceipt = {
            agentId: Number(snap.agentId),
            runtimeId,
            executionGeneration: snap.executionGeneration ?? 0,
            incarnation: snap.spawnIncarnationId,
            attemptId: disposition.id,
            verdict: disposition.disposition,
          };
          const prior = receipts.get(disposition.id);
          if (
            prior &&
            (prior.verdict !== receipt.verdict ||
              prior.agentId !== receipt.agentId ||
              prior.incarnation !== receipt.incarnation ||
              prior.executionGeneration !== receipt.executionGeneration)
          )
            conflicts.add(disposition.id);
          receipts.set(disposition.id, receipt);
        }
      }
      const droppedDeliveryByAttemptId = new Map<
        string,
        { agentId: number; spawnIncarnationId: string }
      >();
      for (const snap of signal.agents) {
        const agentId = Number.parseInt(snap.agentId, 10);
        if (Number.isNaN(agentId)) continue;
        const agent = dbAgentById.get(agentId);
        const executionGeneration = snap.executionGeneration ?? 0;
        const spawnIncarnationId = snap.spawnIncarnationId ?? null;
        if (
          !agent ||
          excludedTaskIds.has(agent.taskId) ||
          agent.errorType === EXECUTION_REPO_INVALIDATED ||
          agent.executionGeneration !== executionGeneration ||
          spawnIncarnationId === null ||
          agent.turnIncarnationId !== spawnIncarnationId ||
          (snap.turnEpoch !== undefined && snap.turnEpoch < agent.turnEpoch) ||
          agent.forkCleanupAttemptId !== null ||
          (agent.state === "errored" && agent.errorType === "nudge_loop") ||
          isSpawnFailureFence(agent.errorType) ||
          agent.intentionalStopAt !== null
        ) {
          continue;
        }
        const dbState = mapWireStateToDbAgentState(snap.state);
        if (
          closedTaskIds.has(agent.taskId) &&
          (LIVE_AGENT_STATES.includes(dbState as never) || (snap.pid ?? null) !== null)
        ) {
          continue;
        }
        const outstanding = new Set(snap.pendingDeliveryIds ?? []);
        for (const disposition of snap.deliveryDispositions ?? []) {
          if (disposition.disposition !== "dropped" || outstanding.has(disposition.id)) continue;
          droppedDeliveryByAttemptId.set(disposition.id, { agentId, spawnIncarnationId });
        }
      }

      for (const receipt of receipts.values()) {
        if (receipt.verdict === "dropped" && !conflicts.has(receipt.attemptId))
          droppedDeliveryByAttemptId.set(receipt.attemptId, {
            agentId: receipt.agentId,
            spawnIncarnationId: receipt.incarnation,
          });
      }
      const replacementParentLocksByTaskId = new Map<string, ReplacementStartFailureParentLocks>();
      const droppedAttemptIds = [...droppedDeliveryByAttemptId.keys()];
      const firstAssignmentTasks = new Map<string, string | null>();
      for (
        let offset = 0;
        offset < droppedAttemptIds.length;
        offset += ACTIVE_AGENTS_DROPPED_DELIVERY_BATCH_SIZE
      ) {
        const attemptIds = droppedAttemptIds.slice(
          offset,
          offset + ACTIVE_AGENTS_DROPPED_DELIVERY_BATCH_SIZE,
        );
        const rows = await tx
          .select({
            taskId: pendingAgentInputs.taskId,
            targetAgentId: pendingAgentInputs.targetAgentId,
            notificationId: pendingAgentInputs.notificationId,
            deliveryAttemptId: pendingAgentInputs.deliveryAttemptId,
            sentSpawnIncarnationId: pendingAgentInputs.sentSpawnIncarnationId,
            goalTaskId: tasks.goalTaskId,
          })
          .from(pendingAgentInputs)
          .innerJoin(tasks, eq(tasks.id, pendingAgentInputs.taskId))
          .where(
            and(
              inArray(pendingAgentInputs.deliveryAttemptId, attemptIds),
              isNotNull(pendingAgentInputs.dispatchClaimedAt),
            ),
          );
        for (const row of rows) {
          if (
            row.deliveryAttemptId === null ||
            row.sentSpawnIncarnationId === null ||
            row.notificationId?.startsWith("first-start-assignment:") !== true
          ) {
            continue;
          }
          const evidence = droppedDeliveryByAttemptId.get(row.deliveryAttemptId);
          if (
            evidence?.agentId !== row.targetAgentId ||
            evidence.spawnIncarnationId !== row.sentSpawnIncarnationId
          ) {
            continue;
          }
          firstAssignmentTasks.set(row.taskId, row.goalTaskId);
        }
      }
      const orderedFirstAssignmentTasks = [...firstAssignmentTasks].sort(
        ([leftTaskId, leftGoalTaskId], [rightTaskId, rightGoalTaskId]) =>
          (leftGoalTaskId ?? "\uffff").localeCompare(rightGoalTaskId ?? "\uffff") ||
          leftTaskId.localeCompare(rightTaskId),
      );
      // Every parent row this transaction locks (replacement goals, candidate
      // root collabs and goals) goes first, in one parent-first batch: a
      // replacement's goal prefix taken before a candidate root collab, or before a
      // candidate goal with a lower id, would invert the order batch
      // publication uses.
      const replacementGoalIds = [...firstAssignmentTasks.values()].filter(
        (goalId) => goalId !== null,
      );
      if (replacementGoalIds.length > 0) {
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(
            or(
              inArray(tasks.id, replacementGoalIds),
              candidateTaskIds.length === 0
                ? undefined
                : and(
                    inArray(tasks.id, candidateTaskIds),
                    or(rootCollabTaskSql(), eq(tasks.kind, "goal")),
                  ),
            ),
          )
          .orderBy(...parentFirstTaskOrder)
          .for(TASK_ROW_LOCK);
      }
      for (const [taskId] of orderedFirstAssignmentTasks) {
        replacementParentLocksByTaskId.set(
          taskId,
          await lockReplacementStartFailureParentRows(tx, taskId),
        );
      }
      const taskIdentities =
        candidateTaskIds.length === 0
          ? []
          : await tx
              .select()
              .from(tasks)
              .where(inArray(tasks.id, candidateTaskIds))
              .orderBy(...parentFirstTaskOrder)
              .for(TASK_ROW_LOCK);
      const stateByTaskId = new Map<string, typeof taskStates.$inferSelect>();
      if (taskIdentities.length > 0) {
        const taskIds = taskIdentities.map((task) => task.id).sort();
        const states = await tx
          .select()
          .from(taskStates)
          .where(inArray(taskStates.taskId, taskIds))
          .orderBy(taskStates.taskId)
          .for("update");
        closedTaskIds.clear();
        for (const state of states) {
          stateByTaskId.set(state.taskId, state);
          if (state.phase === "closed") closedTaskIds.add(state.taskId);
        }
      }
      for (const receipt of receipts.values()) {
        if (!conflicts.has(receipt.attemptId)) await settleTransportReceipt(tx, receipt);
      }
      const excludedCandidateIds = new Set(
        [...excluded.values()].flatMap(({ candidates }) =>
          candidates.map(({ agentId }) => agentId),
        ),
      );
      const lockedAgentIds = [
        ...new Set([...dbAgents.map((agent) => agent.id), ...excludedCandidateIds]),
      ].sort((left, right) => left - right);
      if (lockedAgentIds.length > 0) {
        dbAgents = await tx
          .select()
          .from(agents)
          .where(inArray(agents.id, lockedAgentIds))
          .orderBy(agents.id)
          .for("update");
        dbAgentById.clear();
        for (const agent of dbAgents) dbAgentById.set(agent.id, agent);
      }
      // Excluded rows still belong to the lock prefix; their projection is not processed.
      const skippedAgentIds = new Set(excludedCandidateIds);
      for (const agent of dbAgents) {
        if (excludedTaskIds.has(agent.taskId)) skippedAgentIds.add(agent.id);
      }
      const lockedExcludedAgents = dbAgents.filter((agent) => skippedAgentIds.has(agent.id));
      dbAgents = dbAgents.filter((agent) => !skippedAgentIds.has(agent.id));
      const lifecycleAgentIds = dbAgents.map(({ id }) => id);
      const evidenceByTask = new Map<string, CandidateEvidence[]>();
      for (const agent of dbAgents) {
        const evidence = evidenceByTask.get(agent.taskId) ?? [];
        evidence.push({
          agentId: agent.id,
          runtimeId: agent.runtimeId,
          executionGeneration: agent.executionGeneration,
          spawnIncarnationId: agent.turnIncarnationId,
          reported: reportedById.get(agent.id) ?? null,
        });
        evidenceByTask.set(agent.taskId, evidence);
      }
      // Pause guards are fresh under the runtime and candidate task/state/agent prefix.
      // Include reported predecessors independently of the current agent's launch identity.
      const pauseStopIdentities: TaskPauseExecution[] = dbAgents.flatMap((agent) =>
        agent.turnIncarnationId === null
          ? []
          : [
              {
                agentId: agent.id,
                runtimeId,
                executionGeneration: agent.executionGeneration,
                spawnIncarnationId: agent.turnIncarnationId,
              },
            ],
      );
      for (const snap of signal.agents) {
        const agentId = Number.parseInt(snap.agentId, 10);
        if (
          Number.isNaN(agentId) ||
          skippedAgentIds.has(agentId) ||
          snap.spawnIncarnationId == null
        )
          continue;
        pauseStopIdentities.push({
          agentId,
          runtimeId,
          executionGeneration: snap.executionGeneration ?? 0,
          spawnIncarnationId: snap.spawnIncarnationId,
        });
      }
      const pauseStopsByExecution = await findTaskPauseStopsBatch(tx, pauseStopIdentities);
      const pausedByAgentId = new Map(
        (
          await readTaskExecutionPausedBatch(
            tx,
            dbAgents.map((agent) => ({ taskId: agent.taskId, agentId: agent.id })),
          )
        ).map((row) => [row.agentId, row.paused]),
      );
      // Advisory demand is loaded only after owner locks; writers recheck their own claims.
      const [demand] = await tx
        .select({
          pending: sql<
            { agentId: number; claimed: boolean }[]
          >`coalesce((select jsonb_agg(jsonb_build_object(
          'agentId', ${pendingAgentInputs.targetAgentId}, 'claimed', ${pendingAgentInputs.dispatchClaimedAt} is not null))
          from ${pendingAgentInputs} where ${lifecycleAgentIds.length === 0 ? sql`false` : inArray(pendingAgentInputs.targetAgentId, lifecycleAgentIds)}), '[]'::jsonb)`,
          effects: sql<
            number[]
          >`array(select distinct ${taskEffects.agentId}::integer from ${taskEffects}
          where ${taskEffects.runtimeId} = ${runtimeId} and ${taskEffects.state} in ('pending', 'leased', 'ambiguous')
          and ${taskEffects.effectKind} in ('runtime_spawn', 'runtime_wake', 'db_repair') and ${taskEffects.agentId} ~ '^[0-9]+$' UNION SELECT ${taskAgentResumeOwners.agentId} FROM ${taskAgentResumeOwners} WHERE ${taskAgentResumeOwners.runtimeId}=${runtimeId} AND ${taskAgentResumeOwners.state}='launching')`,
          polls: sql<
            number[]
          >`array(select ${pollGuardrailEpisodes.agentId} from ${pollGuardrailEpisodes}
          where ${pollGuardrailEpisodes.endedAt} is null and ${lifecycleAgentIds.length === 0 ? sql`false` : inArray(pollGuardrailEpisodes.agentId, lifecycleAgentIds)})`,
        })
        .from(sql`(select 1) snapshot_demand`);
      if (!demand) throw new Error("snapshot demand read failed");
      const claimedInputAgentIds = new Set(
        demand.pending.filter((row) => row.claimed).map((row) => row.agentId),
      );
      const unclaimedInputAgentIds = new Set(
        demand.pending.filter((row) => !row.claimed).map((row) => row.agentId),
      );
      const spawnEffectAgentIds = new Set(demand.effects);
      const pollEpisodeAgentIds = new Set(demand.polls);
      const snapshotSet = new Set<number>();
      const mismatchedSnapshotIds = new Set<number>();
      const snapshotAgents = new Map<
        number,
        | {
            present: true;
            identity: { executionGeneration: number; spawnIncarnationId: string | null };
          }
        | { present: false }
      >();
      const groups = new Map<string, TaskGroup>();
      let promptSuperseded = false;
      const postCommit: PostCommit[] = [];
      const liveInvalidations = new Map<
        number,
        { executionGeneration: number; worktreePath: string }
      >();
      /**
       * Errored entries whose reported error the owner mutation writes; the
       * followups it owes (no_recovery, attention, retries exhaustion,
       * dispatch) arm after that owner's lifecycle append.
       */
      const errorFollowups = new Map<
        number,
        Omit<Parameters<typeof armErrorOccurrenceFollowups>[1], "armedBy">
      >();
      /**
       * The transcript rows owed by errored entries whose `AgentStateChanged`
       * this snapshot supersedes: its high-water acknowledges the queued frame
       * without applying it, so the row that frame would have written is
       * written here.
       */
      const errorTranscriptRows = new Map<number, EventPayloadJson>();
      // A claim in flight can block Idle quiescence. A dropped prompt starts
      // no turn whose Idle would rearm that task's demand. A dream this
      // snapshot completes arms it too, since its Idle signal is superseded.
      const quiescenceArmedTaskIds = new Set<string>();
      const afterCommitAgentWork: {
        agentId: number;
        taskId: string;
        previousState: AgentRow["state"];
        nextState: AgentRow["state"];
        runtimeState: AgentRow["state"];
        executionGeneration: number;
        spawnIncarnationId: string | null;
        dispatchAfterCommit: boolean;
      }[] = [];

      const groupFor = (taskId: string): TaskGroup => {
        const existing = groups.get(taskId);
        if (existing) return existing;
        // Admission caps newly admitted live agents at MAX_RUNTIME_AGENTS, the
        // same bound one snapshot accepts in task groups.
        if (groups.size + excludedTaskIds.size >= MAX_RUNTIME_AGENTS) {
          throw new ActiveAgentsTaskGroupLimitError(groups.size + excludedTaskIds.size + 1);
        }
        const created: TaskGroup = { reconciliations: [], settlements: [] };
        groups.set(taskId, created);
        const state = stateByTaskId.get(taskId);
        if (state)
          participating.set(taskId, {
            cycle: state.cycle,
            candidates: evidenceByTask.get(taskId) ?? [],
          });
        return created;
      };
      const reconcile = (
        agent: AgentRow,
        observed: TaskGroup["reconciliations"][number]["observed"],
        mutation?: TaskOwnerMutation,
        obsoleteReason?: string,
      ) => {
        groupFor(agent.taskId).reconciliations.push({
          agent,
          observed,
          ...(mutation ? { mutation } : {}),
          ...(obsoleteReason ? { obsoleteReason } : {}),
        });
      };
      const stopAfterCommit = (
        agentId: number,
        generation: number,
        reason: string,
        keepWorktree: boolean,
        spawnIncarnationId: string | null,
      ) => {
        if (spawnIncarnationId === null) return;
        postCommit.push({
          taskId: dbAgentById.get(agentId)?.taskId ?? `orphan-agent:${String(agentId)}`,
          run: async () => {
            await sendRuntimeCommand(
              runtimeId,
              stopAgentCommand(
                String(agentId),
                reason,
                keepWorktree,
                generation,
                spawnIncarnationId,
              ),
              undefined,
              authority,
            ).catch((error) => {
              console.warn(`[signals] stop agent ${String(agentId)} after reconciliation:`, error);
            });
          },
        });
      };

      const reportedProcessesByTask = new Map<string, ReportedProcessIdentity[]>();
      const excludedTaskByAgentId = new Map<number, string>();
      for (const [taskId, failure] of excluded)
        for (const candidate of failure.candidates)
          excludedTaskByAgentId.set(candidate.agentId, taskId);
      for (const agent of lockedExcludedAgents)
        if (excludedTaskIds.has(agent.taskId)) excludedTaskByAgentId.set(agent.id, agent.taskId);
      for (const [snapshotIndex, snap] of signal.agents.entries()) {
        if (legacyPromptAuthority && snapshotIndex > 0 && promptAuthority && !promptAuthority()) {
          promptSuperseded = true;
          break;
        }
        const id = Number.parseInt(snap.agentId, 10);
        if (Number.isNaN(id)) continue;
        const snapshotGeneration = snap.executionGeneration ?? 0;
        const snapshotIncarnation = snap.spawnIncarnationId ?? null;
        const excludedTaskId = excludedTaskByAgentId.get(id);
        if (excludedTaskId !== undefined) {
          snapshotSet.add(id);
          const failure = excluded.get(excludedTaskId);
          const state = stateByTaskId.get(excludedTaskId);
          const current = dbAgentById.get(id);
          // The reported process remains actionable even after the task changes cycle.
          if (
            !current ||
            current.taskId !== excludedTaskId ||
            current.runtimeId !== runtimeId ||
            current.executionGeneration !== snapshotGeneration ||
            current.turnIncarnationId !== snapshotIncarnation
          ) {
            stopAfterCommit(
              id,
              snapshotGeneration,
              "stale excluded execution identity",
              true,
              snapshotIncarnation,
            );
            continue;
          }
          if (!failure || !state || state.cycle !== failure.cycle) continue;
          if (state.phase === "closed") {
            const reportedState = mapWireStateToDbAgentState(snap.state);
            if (LIVE_AGENT_STATES.includes(reportedState as never) || (snap.pid ?? null) !== null)
              stopAfterCommit(id, snapshotGeneration, "task closed", true, snapshotIncarnation);
          } else if (snapshotIncarnation !== null) {
            const reports = reportedProcessesByTask.get(excludedTaskId) ?? [];
            if (!reports.some(({ agentId }) => agentId === id))
              reports.push({
                agentId: id,
                runtimeId,
                executionGeneration: snapshotGeneration,
                spawnIncarnationId: snapshotIncarnation,
              });
            reportedProcessesByTask.set(excludedTaskId, reports);
          }
          continue;
        }
        const cur = dbAgentById.get(id);
        const reported = {
          executionGeneration: snapshotGeneration,
          spawnIncarnationId: snapshotIncarnation,
          state: mapWireStateToDbAgentState(snap.state),
          pid: snap.pid ?? null,
          turnEpoch: snap.turnEpoch ?? null,
          // The one observation instant for this agent. The lifecycle fact
          // derives `runtimeIdleSince` from it and the owner mutation writes it
          // as `runtimeObservedAt`; separate clock reads drift under load.
          at: new Date(),
        };
        snapshotSet.add(id);
        if (cur) {
          snapshotAgents.set(id, {
            present: true,
            identity: {
              executionGeneration: snapshotGeneration,
              spawnIncarnationId: snapshotIncarnation,
            },
          });
        }

        if (cur?.errorType === EXECUTION_REPO_INVALIDATED) {
          const observedAt = reported.at;
          const observedState = mapWireStateToDbAgentState(snap.state);
          const liveWitness = await isExactInvalidationLiveWitness(tx, cur, {
            runtimeId,
            executionGeneration: snapshotGeneration,
            spawnIncarnationId: snapshotIncarnation,
            worktreePath: snap.worktreePath,
          });
          let mutation: TaskOwnerMutation | undefined;
          if (liveWitness && snap.worktreePath) {
            liveInvalidations.set(cur.id, {
              executionGeneration: snapshotGeneration,
              worktreePath: snap.worktreePath,
            });
            mutation = {
              ownerKind: "agent",
              ownerId: cur.id,
              expected: {
                runtimeId: cur.runtimeId,
                executionGeneration: cur.executionGeneration,
                turnIncarnationId: cur.turnIncarnationId,
                errorType: cur.errorType,
                worktreePath: cur.worktreePath,
                runtimeObservedState: cur.runtimeObservedState,
                runtimeObservedAt: canonicalOwnerMutationDate(cur.runtimeObservedAt),
                runtimeObservedSpawnIncarnationId: cur.runtimeObservedSpawnIncarnationId,
                runtimeObservedTurnEpoch: cur.runtimeObservedTurnEpoch,
              },
              changes: {
                runtimeId: cur.runtimeId,
                executionGeneration: cur.executionGeneration,
                turnIncarnationId: cur.turnIncarnationId,
                errorType: EXECUTION_REPO_INVALIDATED,
                worktreePath: snap.worktreePath,
                runtimeObservedState: observedState,
                runtimeObservedAt: canonicalOwnerMutationDate(observedAt),
                runtimeObservedSpawnIncarnationId: snapshotIncarnation,
                runtimeObservedTurnEpoch: snap.turnEpoch ?? null,
              },
            };
          }
          reconcile(
            cur,
            reported,
            mutation,
            mutation ? undefined : "execution_repository_invalidated",
          );
          mismatchedSnapshotIds.add(id);
          postCommit.push({
            taskId: cur.taskId,
            run: () =>
              input.refireExecutionInvalidationFence(
                cur,
                snap.worktreePath ?? cur.worktreePath,
                snapshotGeneration,
                liveWitness && snapshotIncarnation !== null && snap.worktreePath
                  ? {
                      reconciliationId: [
                        "active-agents",
                        signal.connectionId,
                        signal.streamEpoch,
                        String(signal.stateSequenceHighWater),
                        signal.snapshotDigest,
                        String(id),
                      ].join(":"),
                      snapshotDedupeKey: `runtime-signal:active-agents:${signal.connectionId}:${signal.streamEpoch}:${String(signal.stateSequenceHighWater)}:${signal.snapshotDigest}:${cur.taskId}:${String(id)}:agent`,
                      runtimeId,
                      executionGeneration: snapshotGeneration,
                      spawnIncarnationId: snapshotIncarnation,
                      worktreePath: snap.worktreePath,
                    }
                  : undefined,
              ),
          });
          continue;
        }
        const snapshotPauseStop =
          snapshotIncarnation === null
            ? undefined
            : pauseStopsByExecution.get(
                taskPauseExecutionKey({
                  agentId: id,
                  runtimeId,
                  executionGeneration: snapshotGeneration,
                  spawnIncarnationId: snapshotIncarnation,
                }),
              );
        if (
          snapshotPauseStop &&
          (cur?.executionGeneration !== snapshotGeneration ||
            cur.turnIncarnationId !== snapshotIncarnation)
        ) {
          mismatchedSnapshotIds.add(id);
          if (cur) reconcile(cur, reported, undefined, "task_pause_predecessor_observed");
          await rearmObservedTaskPauseStop(tx, snapshotPauseStop);
          continue;
        }
        if (cur?.executionGeneration !== snapshotGeneration) {
          mismatchedSnapshotIds.add(id);
          if (cur) {
            reconcile(cur, reported, undefined, "snapshot_execution_generation_mismatch");
          }
          stopAfterCommit(
            id,
            snapshotGeneration,
            "stale execution generation",
            true,
            snapshotIncarnation,
          );
          if (snap.worktreePath && snapshotIncarnation !== null) {
            const worktreePath = snap.worktreePath;
            let repository: VerifiedGitRepository | undefined;
            let conflicting = false;
            if (cur) {
              // This is a predecessor, not the current row's checkout. Recover
              // only the repository frozen for the exact reported launch.
              const launches = await tx
                .select({ payload: taskEffects.payload })
                .from(taskEffects)
                .where(
                  and(
                    eq(taskEffects.taskId, cur.taskId),
                    eq(taskEffects.agentId, String(id)),
                    eq(taskEffects.runtimeId, runtimeId),
                    eq(taskEffects.executionGeneration, snapshotGeneration),
                    eq(taskEffects.spawnIncarnationId, snapshotIncarnation),
                    eq(taskEffects.effectKind, "runtime_spawn"),
                  ),
                );
              for (const { payload } of launches) {
                if (typeof payload !== "object" || payload === null || !("launch" in payload))
                  continue;
                const launch = EFFECT_INTENT_SPECS.runtime_spawn.payloadSchema.safeParse(payload);
                if (!launch.success) {
                  conflicting = true;
                  break;
                }
                const config = launch.data.launch?.gitConfig;
                if (!config?.verifiedOwner) continue;
                const proof = verifiedGitRepositorySchema.safeParse({
                  repoUrl: config.repoUrl,
                  verifiedOwner: config.verifiedOwner,
                });
                if (
                  !proof.success ||
                  (repository && !sameVerifiedGitRepository(repository, proof.data))
                ) {
                  conflicting = true;
                  break;
                }
                repository = proof.data;
              }
            }
            if (!conflicting) {
              const command = removeWorktreeCommand(repository, worktreePath, {
                agentId: String(id),
                executionGeneration: snapshotGeneration,
                spawnIncarnationId: snapshotIncarnation,
              });
              postCommit.push({
                taskId: cur?.taskId ?? `orphan-agent:${String(id)}`,
                run: async () => {
                  // Historical predecessors without a frozen store witness
                  // still require runtime-local ownership proof.
                  await sendRuntimeCommand(runtimeId, command, undefined, authority).catch(
                    (error) => {
                      console.warn(
                        `[signals] remove stale worktree for agent ${String(id)}:`,
                        error,
                      );
                    },
                  );
                },
              });
            }
          }
          continue;
        }

        if (
          cur.turnIncarnationId !== snapshotIncarnation ||
          (snapshotIncarnation === null && cur.runtimeSpawnTerminalIncarnationId !== null)
        ) {
          mismatchedSnapshotIds.add(id);
          stopAfterCommit(
            id,
            snapshotGeneration,
            "stale spawn incarnation",
            true,
            snapshotIncarnation,
          );
          reconcile(cur, reported, undefined, "snapshot_spawn_incarnation_mismatch");
          continue;
        }
        if (snap.turnEpoch !== undefined && snap.turnEpoch < cur.turnEpoch) {
          mismatchedSnapshotIds.add(id);
          reconcile(cur, reported, undefined, "snapshot_turn_epoch_obsolete");
          continue;
        }
        const pauseStop = snapshotPauseStop;
        if (pauseStop || pausedByAgentId.get(id) !== false) {
          const observedState = mapWireStateToDbAgentState(snap.state);
          reconcile(cur, reported, {
            ownerKind: "agent",
            ownerId: id,
            ...(!LIVE_AGENT_STATES.includes(cur.state as never) &&
            LIVE_AGENT_STATES.includes(observedState as never)
              ? { liveTransitionRoute: "active_agents_snapshot" as const }
              : {}),
            expected: {
              runtimeId: cur.runtimeId,
              executionGeneration: cur.executionGeneration,
              turnIncarnationId: cur.turnIncarnationId,
              state: cur.state,
              pid: cur.pid,
            },
            changes: {
              runtimeId: cur.runtimeId,
              executionGeneration: cur.executionGeneration,
              turnIncarnationId: cur.turnIncarnationId,
              state: observedState,
              pid: snap.pid ?? null,
            },
          });
          mismatchedSnapshotIds.add(id);
          if (pauseStop) await rearmObservedTaskPauseStop(tx, pauseStop);
          else if (snapshotIncarnation !== null)
            stopAfterCommit(id, snapshotGeneration, "task paused", true, snapshotIncarnation);
          continue;
        }
        if (cur.forkCleanupAttemptId) {
          if (cur.intentionalStopAt === null) {
            // The fork attempt never settled (the app lost its waiter, e.g. it
            // restarted between commit and capture). Record it as a failed
            // fork in this transaction, so a settlement racing it cannot clear
            // the marker of a process this snapshot is about to stop.
            const now = reported.at;
            const dbState = mapWireStateToDbAgentState(snap.state);
            const mutation: TaskOwnerMutation = {
              ownerKind: "agent",
              ownerId: id,
              expected: {
                runtimeId: cur.runtimeId,
                executionGeneration: cur.executionGeneration,
                turnIncarnationId: cur.turnIncarnationId,
                state: cur.state,
                pid: cur.pid,
                forkCleanupAttemptId: cur.forkCleanupAttemptId,
                intentionalStopAt: cur.intentionalStopAt,
                stopReason: cur.stopReason,
                shutdownRequestedAt: canonicalOwnerMutationDate(cur.shutdownRequestedAt),
                runtimeObservedState: cur.runtimeObservedState,
                runtimeObservedAt: canonicalOwnerMutationDate(cur.runtimeObservedAt),
                runtimeObservedSpawnIncarnationId: cur.runtimeObservedSpawnIncarnationId,
                runtimeObservedTurnEpoch: cur.runtimeObservedTurnEpoch,
                stoppedAt: cur.stoppedAt,
                runningMs: cur.runningMs,
                runningSince: cur.runningSince,
              },
              changes: {
                runtimeId: cur.runtimeId,
                executionGeneration: cur.executionGeneration,
                turnIncarnationId: cur.turnIncarnationId,
                state: "errored",
                pid: null,
                forkCleanupAttemptId: cur.forkCleanupAttemptId,
                intentionalStopAt: canonicalOwnerMutationDate(now),
                stopReason: FORK_SETUP_FAILED_STOP_REASON,
                shutdownRequestedAt: canonicalOwnerMutationDate(now),
                runtimeObservedState: dbState,
                runtimeObservedAt: canonicalOwnerMutationDate(now),
                runtimeObservedSpawnIncarnationId: snapshotIncarnation,
                runtimeObservedTurnEpoch: snap.turnEpoch ?? null,
                ...projectedAgentTiming(cur, "errored", now),
              },
            };
            reconcile(cur, reported, mutation);
          } else {
            reconcile(cur, reported, undefined, "fork_cleanup_pending");
          }
          mismatchedSnapshotIds.add(id);
          stopAfterCommit(
            id,
            snapshotGeneration,
            "failed fork cleanup",
            false,
            snapshotIncarnation,
          );
          continue;
        }
        if (
          (cur.state === "errored" && cur.errorType === "nudge_loop") ||
          isSpawnFailureFence(cur.errorType)
        ) {
          const spawnFailed = isSpawnFailureFence(cur.errorType);
          reconcile(
            cur,
            reported,
            undefined,
            spawnFailed ? "spawn_failed_fenced" : "nudge_loop_fenced",
          );
          mismatchedSnapshotIds.add(id);
          stopAfterCommit(
            id,
            snapshotGeneration,
            spawnFailed
              ? "terminal spawn failure requires user recovery"
              : "system-input loop budget exceeded",
            true,
            snapshotIncarnation,
          );
          continue;
        }
        if (cur.intentionalStopAt != null) {
          reconcile(cur, reported, undefined, "intentional_stop_fenced");
          mismatchedSnapshotIds.add(id);
          stopAfterCommit(
            id,
            cur.executionGeneration,
            cur.stopReason ?? "stopped",
            true,
            snapshotIncarnation,
          );
          continue;
        }

        const dbState = mapWireStateToDbAgentState(snap.state);
        // A live agent the runtime still reports for a task that has since
        // closed. Projecting it would propose exactly the mutation the closed
        // phase forbids, which aborts the whole snapshot transaction — and
        // because the runtime replays the same snapshot on every reconnect,
        // that abort is a permanent reconnect loop rather than one lost
        // update. The agent is orphaned work, so stop it and leave the closed
        // task's owners alone.
        if (
          closedTaskIds.has(cur.taskId) &&
          (LIVE_AGENT_STATES.includes(dbState as never) || (snap.pid ?? null) !== null)
        ) {
          reconcile(cur, reported, undefined, "task_closed");
          mismatchedSnapshotIds.add(id);
          stopAfterCommit(id, snapshotGeneration, "task closed", true, snapshotIncarnation);
          continue;
        }
        const now = reported.at;
        // An idle observation does not settle the interrupted turn while the retry owns it.
        const retryOwnsIdle =
          dbState === "idle" &&
          cur.retryNotBefore !== null &&
          (cur.state === "errored" || cur.state === "unknown");
        const projectedState = retryOwnsIdle ? cur.state : dbState;
        const clearRetry = projectedState === "working" && cur.retryNotBefore !== null;
        const timing = projectedAgentTiming(cur, projectedState, now);
        const nextPid = snap.pid ?? null;
        const nextWorktreePath = snap.worktreePath ?? "";
        const nextTurnEpoch = snap.turnEpoch ?? cur.turnEpoch;
        let dispatchAfterCommit = false;
        let consumedInput = false;
        if (snapshotIncarnation !== null) {
          const outboxIdentity = {
            agentId: id,
            taskId: cur.taskId,
            runtimeId,
            executionGeneration: snapshotGeneration,
            spawnIncarnationId: snapshotIncarnation,
          };
          // A row re-sent under its original attempt id is outstanding again,
          // and the runtime retires the old verdict when it accepts the id. If
          // a snapshot ever says both at once, the outstanding half wins:
          // applying the stale half deletes or re-arms a delivery that is in
          // flight right now.
          const outstanding = new Set(snap.pendingDeliveryIds ?? []);
          for (const disposition of snap.deliveryDispositions ?? []) {
            if (outstanding.has(disposition.id) || conflicts.has(disposition.id)) continue;
            if (disposition.disposition === "started") {
              if (
                await consumeDeliveredInput(tx, {
                  ...outboxIdentity,
                  deliveryAttemptId: disposition.id,
                })
              ) {
                dispatchAfterCommit = true;
                consumedInput = true;
              }
            } else {
              const [pending] = await tx
                .select({
                  id: pendingAgentInputs.id,
                  taskId: pendingAgentInputs.taskId,
                  notificationId: pendingAgentInputs.notificationId,
                })
                .from(pendingAgentInputs)
                .where(
                  and(
                    eq(pendingAgentInputs.targetAgentId, id),
                    eq(pendingAgentInputs.deliveryAttemptId, disposition.id),
                    eq(pendingAgentInputs.sentSpawnIncarnationId, snapshotIncarnation),
                  ),
                )
                .limit(1);
              if (!pending) continue;
              const isFirstAssignment =
                pending.notificationId?.startsWith("first-start-assignment:") === true;
              const parentLocks = replacementParentLocksByTaskId.get(pending.taskId);
              if (isFirstAssignment && !parentLocks) {
                throw new Error("dropped first assignment lacks prepared replacement parent locks");
              }
              const emitted = new EmittedSystemInputs();
              const removed = await terminallyRemovePendingInput(tx, {
                identity: {
                  id: pending.id,
                  deliveryAttemptId: disposition.id,
                  sentSpawnIncarnationId: snapshotIncarnation,
                },
                reason: "dropped",
                runtimeCopySettled: true,
                cause: "refused",
                restoreCoveredNotices: emitted,
                replacementFailure: {
                  executionGeneration: snapshotGeneration,
                  spawnIncarnationId: snapshotIncarnation,
                  error: "runtime discarded initial assignment before consumption",
                  commandId: `active-agents-delivery-drop:${disposition.id}`,
                  parentLocks,
                  emitted,
                },
              });
              if (removed.removed && !quiescenceArmedTaskIds.has(cur.taskId)) {
                quiescenceArmedTaskIds.add(cur.taskId);
                await armTaskQuiescence(tx, cur.taskId);
              }
              if (removed.failureEvent) {
                const event = removed.failureEvent;
                postCommit.push({
                  taskId: cur.taskId,
                  run: async () => {
                    await publishInsertedTaskEvent(db, event);
                  },
                });
              }
              if (emitted.size > 0)
                postCommit.push({ taskId: cur.taskId, run: () => emitted.publish(db, authority) });
            }
          }
          if (dbState === "idle") {
            dispatchAfterCommit = dispatchAfterCommit || unclaimedInputAgentIds.has(id);
          }
        }
        // The Working signal for this input may arrive covered or find it
        // consumed, so the review stamp is rearmed here as well.
        const rearmDream = consumedInput && (await consumptionRearmsReviewDream(tx, cur, now));
        // The runtime's Idle for a finished dream is covered by this snapshot's
        // high-water and dropped as superseded, so the snapshot records the
        // completion the Idle signal would have. `cur` predates the delivery
        // dispositions above, and a dropped dream prompt releases the marker
        // without completion; only a marker still held completes.
        const dreamCompleted = await snapshotCompletesDream(tx, cur, dbState);
        // An Idle the control plane never applied (its signal superseded by
        // this snapshot's high-water) still owes the quiescence demand the live
        // Idle receipt arms in its transaction. The demand joins the snapshot's
        // batched due-work write, so changed tasks share one lock/update pair.
        if (
          (dreamCompleted || snapshotRevealsUnobservedIdle(cur, snap, dbState)) &&
          !quiescenceArmedTaskIds.has(cur.taskId)
        ) {
          quiescenceArmedTaskIds.add(cur.taskId);
          if (!collectTaskQuiescence(tx, cur.taskId)) await armTaskQuiescence(tx, cur.taskId);
        }
        // The process is present and live: whatever error the row last
        // recorded is over, so that occurrence can no longer fail the task.
        const recovered =
          !retryOwnsIdle &&
          LIVE_AGENT_STATES.includes(projectedState as never) &&
          cur.lastErrorAt !== null;
        // An errored entry names the error the runtime holds. A kind that
        // changed while the socket was down is applied exactly as the live
        // `AgentStateChanged(errored)` would have; an identical one is the
        // same occurrence and arms nothing new.
        const reportedError =
          dbState === "errored" && snap.errorType !== undefined && !isRetiredAgent(cur)
            ? reportedAgentError({ ...snap, errorType: snap.errorType })
            : null;
        const errorWrite =
          reportedError === null || isResumeWarmupQuotaReplay(reportedError, cur.lastSpawnAt, now)
            ? null
            : {
                retry: armRetryForError(cur, reportedError, now),
                errorDetail: reportedError.detail,
                lastErrorAt: await errorOccurrenceAt(tx, cur, reportedError, runtimeId, now),
              };
        if (reportedError !== null && errorWrite !== null) {
          errorFollowups.set(id, {
            agent: cur,
            reported: reportedError,
            ...errorWrite,
            now,
          });
          // A disconnect parked the row `unknown` without ending the error it
          // recorded, so the process re-reporting it is not a new occurrence.
          const shown =
            reportedError.kind === "quota_exceeded"
              ? await confirmsKeptQuotaReport(tx, cur, reportedError)
              : repeatsRecordedError(cur, reportedError, {
                  spawnIncarnationId: snap.spawnIncarnationId ?? null,
                  turnEpoch: snap.turnEpoch ?? null,
                });
          if (!shown)
            errorTranscriptRows.set(id, {
              type: "AgentStateChanged",
              agentId: String(id),
              executionGeneration: snap.executionGeneration,
              state: {
                newState: "errored",
                errorType: reportedError.kind,
                ...(snap.quotaResetTime !== undefined
                  ? { quotaResetTime: snap.quotaResetTime }
                  : {}),
                ...(snap.providerCode !== undefined ? { providerCode: snap.providerCode } : {}),
                ...(snap.errorMessage !== undefined ? { errorMessage: snap.errorMessage } : {}),
              },
            });
        }
        const mutation: TaskOwnerMutation = {
          ownerKind: "agent",
          ownerId: id,
          ...(!LIVE_AGENT_STATES.includes(cur.state as never) &&
          LIVE_AGENT_STATES.includes(projectedState as never)
            ? { liveTransitionRoute: "active_agents_snapshot" as const }
            : {}),
          expected: {
            runtimeId: cur.runtimeId,
            executionGeneration: cur.executionGeneration,
            state: cur.state,
            pid: cur.pid,
            worktreePath: cur.worktreePath,
            turnIncarnationId: cur.turnIncarnationId,
            turnEpoch: cur.turnEpoch,
            resumeNudgePending: cur.resumeNudgePending,
            intentionalStopAt: cur.intentionalStopAt,
            stopReason: cur.stopReason,
            stoppedAt: cur.stoppedAt,
            runningMs: cur.runningMs,
            runningSince: cur.runningSince,
            runtimeObservedState: cur.runtimeObservedState,
            runtimeObservedAt: canonicalOwnerMutationDate(cur.runtimeObservedAt),
            runtimeObservedSpawnIncarnationId: cur.runtimeObservedSpawnIncarnationId,
            runtimeObservedTurnEpoch: cur.runtimeObservedTurnEpoch,
            // Part of CLEARED_INTENTIONAL_STOP below, and the CAS refuses a
            // mutation whose expected keys do not match its changes.
            workspaceCleanedAt: canonicalOwnerMutationDate(cur.workspaceCleanedAt),
            workspaceCleanClaimId: cur.workspaceCleanClaimId,
            workspaceCleanClaimedAt: canonicalOwnerMutationDate(cur.workspaceCleanClaimedAt),
            ...(rearmDream || dreamCompleted
              ? { lastDreamCompletedAt: cur.lastDreamCompletedAt }
              : {}),
            ...(dreamCompleted ? { dreamingRequestedAt: cur.dreamingRequestedAt } : {}),
            ...(recovered ? { lastErrorAt: cur.lastErrorAt } : {}),
            ...(clearRetry
              ? { retryNotBefore: cur.retryNotBefore, retryReason: cur.retryReason }
              : {}),
            ...(errorWrite
              ? {
                  retryNotBefore: cur.retryNotBefore,
                  retryReason: cur.retryReason,
                  restartAttempts: cur.restartAttempts,
                  lastErrorKind: cur.lastErrorKind,
                  lastErrorProviderCode: cur.lastErrorProviderCode,
                  lastErrorMessage: cur.lastErrorMessage,
                  lastErrorAt: cur.lastErrorAt,
                }
              : {}),
          },
          changes: {
            runtimeId: cur.runtimeId,
            executionGeneration: cur.executionGeneration,
            state: projectedState,
            ...(rearmDream ? { lastDreamCompletedAt: null } : {}),
            ...(dreamCompleted ? { dreamingRequestedAt: null, lastDreamCompletedAt: now } : {}),
            pid: nextPid,
            worktreePath: nextWorktreePath,
            turnIncarnationId: snapshotIncarnation,
            turnEpoch: nextTurnEpoch,
            resumeNudgePending: false,
            runtimeObservedState: dbState,
            runtimeObservedAt: canonicalOwnerMutationDate(now),
            runtimeObservedSpawnIncarnationId: snapshotIncarnation,
            runtimeObservedTurnEpoch: snap.turnEpoch ?? null,
            ...CLEARED_INTENTIONAL_STOP,
            ...timing,
            ...(recovered ? { lastErrorAt: null } : {}),
            ...(clearRetry ? CLEARED_RETRY_MARKER : {}),
            ...(errorWrite
              ? {
                  ...errorWrite.retry,
                  ...errorWrite.errorDetail,
                  lastErrorAt: errorWrite.lastErrorAt,
                }
              : {}),
          },
        };
        reconcile(cur, reported, mutation);
        if (snap.spawnIncarnationId !== undefined && spawnEffectAgentIds.has(id)) {
          groupFor(cur.taskId).settlements.push({
            agentId: id,
            executionGeneration: snapshotGeneration,
            spawnIncarnationId: snap.spawnIncarnationId,
          });
        }
        if (claimedInputAgentIds.has(id) || pollEpisodeAgentIds.has(id) || dispatchAfterCommit)
          afterCommitAgentWork.push({
            agentId: id,
            taskId: cur.taskId,
            previousState: cur.state,
            nextState: projectedState,
            runtimeState: dbState,
            executionGeneration: snapshotGeneration,
            spawnIncarnationId: snapshotIncarnation,
            dispatchAfterCommit,
          });
      }

      for (const agent of promptSuperseded ? [] : dbAgents) {
        if (mismatchedSnapshotIds.has(agent.id) || snapshotSet.has(agent.id)) continue;
        const pauseStop =
          agent.turnIncarnationId === null
            ? undefined
            : pauseStopsByExecution.get(
                taskPauseExecutionKey({
                  agentId: agent.id,
                  runtimeId,
                  executionGeneration: agent.executionGeneration,
                  spawnIncarnationId: agent.turnIncarnationId,
                }),
              );
        if (pauseStop || pausedByAgentId.get(agent.id) !== false) {
          reconcile(
            agent,
            {
              executionGeneration: agent.executionGeneration,
              state: "unknown",
              pid: null,
              turnEpoch: null,
              spawnIncarnationId: agent.turnIncarnationId,
              at: new Date(),
            },
            {
              ownerKind: "agent",
              ownerId: agent.id,
              expected: {
                runtimeId: agent.runtimeId,
                executionGeneration: agent.executionGeneration,
                turnIncarnationId: agent.turnIncarnationId,
                state: agent.state,
                pid: agent.pid,
              },
              changes: {
                runtimeId: agent.runtimeId,
                executionGeneration: agent.executionGeneration,
                turnIncarnationId: agent.turnIncarnationId,
                state: "unknown",
                pid: null,
              },
            },
          );
          mismatchedSnapshotIds.add(agent.id);
          // Absence becomes proof only through the dispatch-relative loss predicate below.
          continue;
        }
        const pendingFork = await tx.execute(sql`SELECT 1 FROM fork_spawn_attempts
          WHERE agent_id = ${agent.id} AND generation = ${agent.executionGeneration}
          AND incarnation = ${agent.turnIncarnationId} AND state = 'reissue_pending' LIMIT 1`);
        if (pendingFork.rows.length > 0) continue;
        if (agent.errorType === EXECUTION_REPO_INVALIDATED) {
          const now = new Date();
          const mutation: TaskOwnerMutation = {
            ownerKind: "agent",
            ownerId: agent.id,
            expected: {
              runtimeId: agent.runtimeId,
              executionGeneration: agent.executionGeneration,
              turnIncarnationId: agent.turnIncarnationId,
              state: agent.state,
              pid: agent.pid,
              errorType: agent.errorType,
              runtimeObservedState: agent.runtimeObservedState,
              runtimeObservedAt: canonicalOwnerMutationDate(agent.runtimeObservedAt),
              runtimeObservedSpawnIncarnationId: agent.runtimeObservedSpawnIncarnationId,
              runtimeObservedTurnEpoch: agent.runtimeObservedTurnEpoch,
              stoppedAt: agent.stoppedAt,
              runningMs: agent.runningMs,
              runningSince: agent.runningSince,
            },
            changes: {
              runtimeId: agent.runtimeId,
              executionGeneration: agent.executionGeneration,
              turnIncarnationId: agent.turnIncarnationId,
              state: "errored",
              pid: null,
              errorType: EXECUTION_REPO_INVALIDATED,
              runtimeObservedState: "unknown",
              runtimeObservedAt: canonicalOwnerMutationDate(now),
              runtimeObservedSpawnIncarnationId: agent.turnIncarnationId,
              runtimeObservedTurnEpoch: null,
              ...projectedAgentTiming(agent, "errored", now),
            },
          };
          reconcile(
            agent,
            {
              executionGeneration: agent.executionGeneration,
              state: "unknown",
              pid: null,
              turnEpoch: null,
              spawnIncarnationId: agent.turnIncarnationId,
              at: now,
            },
            mutation,
          );
          mismatchedSnapshotIds.add(agent.id);
          postCommit.push({
            taskId: agent.taskId,
            run: () => input.refireExecutionInvalidationFence(agent),
          });
          continue;
        }
        if (agent.forkCleanupAttemptId) {
          const now = new Date();
          const mutation: TaskOwnerMutation = {
            ownerKind: "agent",
            ownerId: agent.id,
            expected: {
              runtimeId: agent.runtimeId,
              executionGeneration: agent.executionGeneration,
              turnIncarnationId: agent.turnIncarnationId,
              state: agent.state,
              pid: agent.pid,
              forkCleanupAttemptId: agent.forkCleanupAttemptId,
              intentionalStopAt: agent.intentionalStopAt,
              stopReason: agent.stopReason,
              shutdownRequestedAt: agent.shutdownRequestedAt,
              runtimeObservedState: agent.runtimeObservedState,
              runtimeObservedAt: canonicalOwnerMutationDate(agent.runtimeObservedAt),
              runtimeObservedSpawnIncarnationId: agent.runtimeObservedSpawnIncarnationId,
              runtimeObservedTurnEpoch: agent.runtimeObservedTurnEpoch,
              stoppedAt: agent.stoppedAt,
              runningMs: agent.runningMs,
              runningSince: agent.runningSince,
            },
            changes: {
              runtimeId: agent.runtimeId,
              executionGeneration: agent.executionGeneration,
              turnIncarnationId: agent.turnIncarnationId,
              state: "unknown",
              pid: null,
              forkCleanupAttemptId: null,
              // An attempt that never settled (no failure cleanup ran) is a
              // failed fork: it must not restart as a plain worker.
              intentionalStopAt: agent.intentionalStopAt ?? now,
              stopReason:
                agent.intentionalStopAt === null ? FORK_SETUP_FAILED_STOP_REASON : agent.stopReason,
              shutdownRequestedAt: null,
              runtimeObservedState: "unknown",
              runtimeObservedAt: canonicalOwnerMutationDate(now),
              runtimeObservedSpawnIncarnationId: agent.turnIncarnationId,
              runtimeObservedTurnEpoch: null,
              ...projectedAgentTiming(agent, "unknown", now),
            },
          };
          reconcile(
            agent,
            {
              executionGeneration: agent.executionGeneration,
              state: "unknown",
              pid: null,
              turnEpoch: null,
              spawnIncarnationId: agent.turnIncarnationId,
              at: now,
            },
            mutation,
          );
          continue;
        }
        if (agent.state === "unknown" || agent.state === "errored") {
          const now = new Date();
          const mutation: TaskOwnerMutation = {
            ownerKind: "agent",
            ownerId: agent.id,
            expected: {
              runtimeId: agent.runtimeId,
              executionGeneration: agent.executionGeneration,
              turnIncarnationId: agent.turnIncarnationId,
              state: agent.state,
              pid: agent.pid,
              devServerId: agent.devServerId,
              devServerUrl: agent.devServerUrl,
              playwrightSessions: agent.playwrightSessions,
              stoppedAt: agent.stoppedAt,
              runningMs: agent.runningMs,
              runningSince: agent.runningSince,
              runtimeObservedState: agent.runtimeObservedState,
              runtimeObservedAt: canonicalOwnerMutationDate(agent.runtimeObservedAt),
              runtimeObservedSpawnIncarnationId: agent.runtimeObservedSpawnIncarnationId,
              runtimeObservedTurnEpoch: agent.runtimeObservedTurnEpoch,
            },
            changes: {
              runtimeId: agent.runtimeId,
              executionGeneration: agent.executionGeneration,
              turnIncarnationId: agent.turnIncarnationId,
              state: agent.state,
              pid: null,
              devServerId: null,
              devServerUrl: null,
              playwrightSessions: null,
              runtimeObservedState: "unknown",
              runtimeObservedAt: canonicalOwnerMutationDate(now),
              runtimeObservedSpawnIncarnationId: agent.turnIncarnationId,
              runtimeObservedTurnEpoch: null,
              ...projectedAgentTiming(agent, agent.state, now),
            },
          };
          reconcile(
            agent,
            {
              executionGeneration: agent.executionGeneration,
              state: "unknown",
              pid: null,
              turnEpoch: null,
              spawnIncarnationId: agent.turnIncarnationId,
              at: now,
            },
            mutation,
          );
          continue;
        }
        const now = new Date();
        const mutation: TaskOwnerMutation = {
          ownerKind: "agent",
          ownerId: agent.id,
          expected: {
            runtimeId: agent.runtimeId,
            executionGeneration: agent.executionGeneration,
            turnIncarnationId: agent.turnIncarnationId,
            state: agent.state,
            pid: agent.pid,
            devServerId: agent.devServerId,
            devServerUrl: agent.devServerUrl,
            playwrightSessions: agent.playwrightSessions,
            resumeNudgePending: agent.resumeNudgePending,
            stoppedAt: agent.stoppedAt,
            runningMs: agent.runningMs,
            runningSince: agent.runningSince,
            runtimeObservedState: agent.runtimeObservedState,
            runtimeObservedAt: canonicalOwnerMutationDate(agent.runtimeObservedAt),
            runtimeObservedSpawnIncarnationId: agent.runtimeObservedSpawnIncarnationId,
            runtimeObservedTurnEpoch: agent.runtimeObservedTurnEpoch,
          },
          changes: {
            runtimeId: agent.runtimeId,
            executionGeneration: agent.executionGeneration,
            turnIncarnationId: agent.turnIncarnationId,
            state: "unknown",
            pid: null,
            devServerId: null,
            devServerUrl: null,
            playwrightSessions: null,
            resumeNudgePending: agent.state === "working" ? true : agent.resumeNudgePending,
            runtimeObservedState: "unknown",
            runtimeObservedAt: canonicalOwnerMutationDate(now),
            runtimeObservedSpawnIncarnationId: agent.turnIncarnationId,
            runtimeObservedTurnEpoch: null,
            ...projectedAgentTiming(agent, "unknown", now),
          },
        };
        reconcile(
          agent,
          {
            executionGeneration: agent.executionGeneration,
            state: "unknown",
            pid: null,
            turnEpoch: null,
            spawnIncarnationId: agent.turnIncarnationId,
            at: now,
          },
          mutation,
        );
      }

      const transitions: LifecycleAppendResult<void>[] = [];
      const capacityCandidates = [...groups.values()].flatMap((group) =>
        group.reconciliations.flatMap(({ mutation }) => {
          if (!mutation) return [];
          if (mutation.ownerKind !== "agent" || mutation.changes.state === undefined) return [];
          const agent = dbAgentById.get(mutation.ownerId);
          if (!agent || mutation.changes.state === agent.state) return [];
          return [
            {
              agentId: agent.id,
              executionGeneration: agent.executionGeneration,
              taskId: agent.taskId,
              wireName: agent.wireName,
              runtimeId: agent.runtimeId,
              state: agent.state,
              nextRuntimeId: runtime.id,
              nextState: mutation.changes.state,
            },
          ];
        }),
      );
      if (
        capacityCandidates.some(
          (candidate) =>
            !LIVE_AGENT_STATES.includes(candidate.state as never) &&
            LIVE_AGENT_STATES.includes(candidate.nextState as never),
        )
      ) {
        await admitRuntimeLiveTransitions(tx, {
          runtime,
          candidates: capacityCandidates,
          capacity: { kind: "unreserved" },
          // Only snapshot-present processes project a live state.
          observedProcesses: true,
        });
      }
      const deliveryDispositionAgentIds = new Set(
        signal.agents
          .filter((snap) => (snap.deliveryDispositions?.length ?? 0) > 0)
          .map((snap) => Number(snap.agentId)),
      );
      type ReconciledFact = Extract<
        AgentLifecycleEventPayload,
        { type: "AgentLifecycleReconciled" }
      >;
      const facts = new Map<number, ReconciledFact>();
      const observationBatch: Parameters<
        typeof appendAndProjectAgentLifecycleObservations
      >[1][number][] = [];
      for (const [taskId, group] of groups) {
        const task = taskIdentities.find((candidate) => candidate.id === taskId);
        const state = stateByTaskId.get(taskId);
        if (!task || !state) throw new Error("snapshot task prefix missing");
        group.reconciliations = group.reconciliations.filter((item) => {
          const { agent, mutation, observed, obsoleteReason } = item;
          const agentMutation = mutation?.ownerKind === "agent" ? mutation : undefined;
          let pid = agentMutation ? agent.pid : observed.pid;
          if (agentMutation && Object.prototype.hasOwnProperty.call(agentMutation.changes, "pid")) {
            const changedPid = agentMutation.changes.pid;
            if (changedPid === undefined)
              throw new TypeError("agent pid mutation cannot explicitly contain undefined");
            pid = changedPid;
          }
          const fact: ReconciledFact = {
            type: "AgentLifecycleReconciled",
            processAbsent: !snapshotSet.has(agent.id),
            agentId: agent.id,
            runtimeId,
            executionGeneration: observed.executionGeneration,
            spawnIncarnationId: observed.spawnIncarnationId,
            state: agentMutation?.changes.state ?? observed.state,
            pid,
            turnEpoch: observed.turnEpoch,
            runtimeObservedState: observed.state,
            runtimeObservedTurnEpoch: observed.state === "unknown" ? null : observed.turnEpoch,
            runtimeObservedAt: observed.at.toISOString(),
          };
          facts.set(agent.id, fact);
          if (
            agent.errorType === EXECUTION_REPO_INVALIDATED ||
            (fact.processAbsent && isReversibleIdleRest(agent)) ||
            (fact.pid === null &&
              (agent.devServerId !== null ||
                agent.devServerUrl !== null ||
                agent.playwrightSessions !== null)) ||
            !isObservationOnlyAgentReduction(agent, fact) ||
            agent.processUnconfirmedAt !== null ||
            deliveryDispositionAgentIds.has(agent.id) ||
            // Foreign process evidence requires the full obsolete-fact path.
            observed.executionGeneration !== agent.executionGeneration ||
            observed.spawnIncarnationId !== agent.turnIncarnationId ||
            // Observation-only reconciliation uses one state for both projections.
            (agent.retryNotBefore !== null && observed.state !== agent.state) ||
            obsoleteReason ||
            mutation?.ownerKind !== "agent" ||
            agent.lastLifecycleEventId === null ||
            !Object.entries(mutation.changes).every(([key, value]) => {
              if (key.startsWith("runtimeObserved")) return true;
              const current = agent[key as keyof AgentRow];
              const same = isDeepStrictEqual(
                current instanceof Date ? canonicalOwnerMutationDate(current) : current,
                value instanceof Date ? canonicalOwnerMutationDate(value) : value,
              );
              return same;
            })
          )
            return true;
          const commandId = `active-agents:${signal.connectionId}:${signal.streamEpoch}:${String(signal.stateSequenceHighWater)}:${signal.snapshotDigest}:${taskId}`;
          observationBatch.push({
            lockedTaskPrefix: lifecycleTaskPrefixFromLockedRows(tx, task, state),
            lockedSubject: agent,
            dedupeKey: `runtime-signal:${commandId}:${String(agent.id)}:agent`,
            payload: fact,
          });
          return false;
        });
      }
      observationBatch.sort(
        (left, right) =>
          left.lockedSubject.taskId.localeCompare(right.lockedSubject.taskId) ||
          left.lockedSubject.id - right.lockedSubject.id,
      );
      await appendAndProjectAgentLifecycleObservations(tx, observationBatch);
      const orderedTaskGroups = [...groups].sort(([left], [right]) => left.localeCompare(right));
      for (
        let batchStart = 0;
        batchStart < orderedTaskGroups.length;
        batchStart += ACTIVE_AGENTS_TASK_GROUP_BATCH_SIZE
      ) {
        const batch = orderedTaskGroups.slice(
          batchStart,
          batchStart + ACTIVE_AGENTS_TASK_GROUP_BATCH_SIZE,
        );
        for (const [taskId, group] of batch) {
          if (group.reconciliations.length === 0 && group.settlements.length === 0) continue;
          const commandId = `active-agents:${signal.connectionId}:${signal.streamEpoch}:${String(signal.stateSequenceHighWater)}:${signal.snapshotDigest}:${taskId}`;
          const task = taskIdentities.find((candidate) => candidate.id === taskId);
          if (!task) throw new Error(`Task ${taskId} does not exist`);
          const stateRow = stateByTaskId.get(taskId);
          if (!stateRow) throw new Error(`Task ${taskId} has no lifecycle projection`);
          const ownerMutations = group.reconciliations.flatMap(({ mutation }) =>
            mutation ? [mutation] : [],
          );
          const ownerProjection = await lockLifecycleOwnerProjection(
            tx,
            task,
            stateRow,
            ownerMutations,
            [],
            true,
          );
          const groupOwners = new Map<number, RuntimeSignalLifecycleOwnerRows>();
          let taskViewsChanged = false;
          // Absence that only settles an idle process rest is bookkeeping and
          // leaves `tasks.updated_at`, the dormancy clock, alone.
          let taskActivityChanged = false;
          for (const reconciliation of [...group.reconciliations].sort(
            (left, right) => left.agent.id - right.agent.id,
          )) {
            const { agent: current, mutation, observed, obsoleteReason } = reconciliation;
            const fact = facts.get(current.id);
            if (!fact) throw new Error("snapshot reconciliation fact missing");
            const { state } = fact;
            const owners: RuntimeSignalLifecycleOwnerRows = {
              transaction: tx,
              usable: true,
              task,
              state: stateRow,
              agent: dbAgentById.get(current.id) ?? current,
            };
            groupOwners.set(current.id, owners);
            const taskCard = newRuntimeSignalTaskCard({
              projectId: task.projectId,
              taskId,
              writerKind: "agent",
            });
            taskCard.owners = owners;
            const lifecycleInput = {
              taskId,
              taskCard,
              agentId: current.id,
              signalId: `${commandId}:${String(current.id)}`,
              payload: fact,
              ...(obsoleteReason ? { obsoleteReason } : {}),
              deferTaskCardCursor: true,
            } as const;
            const lifecycle = await (
              mutation
                ? appendRuntimeAgentLifecycleWithMutations(tx, {
                    ...lifecycleInput,
                    ownerMutations: [mutation],
                    lockedOwnerProjection: ownerProjection,
                  })
                : appendRuntimeAgentLifecycle(tx, lifecycleInput)
            ).catch((error: Error) => {
              if (error instanceof TaskLocalRuntimeProcessingError) {
                if (
                  error.taskId === taskId &&
                  error.taskCycle === stateRow.cycle &&
                  (error.agentId === null || error.agentId === current.id)
                )
                  throw error;
                throw new Error("snapshot scalar failure attribution mismatch", { cause: error });
              }
              if (
                (error instanceof TaskStateReplayConflictError && error.taskId === taskId) ||
                (error instanceof LifecycleCorruptionError &&
                  (error.subject === `agent ${String(current.id)} in task ${taskId}` ||
                    error.subject === `agent ${String(current.id)}`))
              ) {
                throw (
                  asTaskLocalRuntimeProcessingError(error, {
                    taskId,
                    agentId: current.id,
                    taskCycle: stateRow.cycle,
                    stage: "snapshot_scalar",
                  }) ?? error
                );
              }
              throw error;
            });
            const live = liveInvalidations.get(current.id);
            if (live && mutation)
              await joinInvalidationWitness(tx, current, { ...live, eventId: lifecycle.event.id });
            taskViewsChanged ||= lifecycle.publicationIntent !== null;
            transitions.push(lifecycle);
            if (current.processUnconfirmedAt !== null && current.lastErrorAt !== null) {
              await rearmNoRecoveryAfterConfirmation(tx, current.id, lifecycle.event.id);
            }
            const errorFollowup = obsoleteReason ? undefined : errorFollowups.get(current.id);
            const errorTranscriptRow = obsoleteReason
              ? undefined
              : errorTranscriptRows.get(current.id);
            if (errorTranscriptRow) {
              const row = await insertTaskEventRow(tx, {
                taskId,
                agentId: current.id,
                eventType: "AgentStateChanged",
                source: "runtime",
                payload: errorTranscriptRow,
              });
              // The lifecycle intent publishes the agent change; this row is
              // the transcript's alone.
              if (row)
                postCommit.push({
                  taskId,
                  run: async () => {
                    await publishInsertedTaskEventToUi(db, row, authority);
                  },
                });
            }
            if (errorFollowup) {
              const fenceEvents = await armErrorOccurrenceFollowups(tx, {
                ...errorFollowup,
                armedBy: { kind: "reconcile", lifecycleEventId: lifecycle.event.id },
              });
              for (const event of fenceEvents) {
                postCommit.push({
                  taskId,
                  run: async () => {
                    await publishInsertedTaskEventToUi(db, event, authority);
                  },
                });
              }
            }
            // The snapshot is the runtime's word that the rested process is gone.
            const restAbsent =
              mutation !== undefined &&
              !obsoleteReason &&
              !snapshotSet.has(current.id) &&
              isReversibleIdleRest(current);
            const restSettled = restAbsent && (await settleIdleRestStopFromExit(tx, current));
            if (lifecycle.publicationIntent !== null && !restSettled) taskActivityChanged = true;
            if (restAbsent) {
              if (restSettled) {
                const resumeEvent = (await recoverIdleRestInterruptedTurn(tx, current))?.event;
                if (resumeEvent)
                  postCommit.push({
                    taskId,
                    run: async () => {
                      await publishInsertedTaskEvent(db, resumeEvent);
                    },
                  });
              } else if (current.turnIncarnationId !== null) {
                // Absence alone starts recovery; the stop's state never gates it.
                await unclaimPendingInputsForIncarnation(tx, current.id, current.turnIncarnationId);
              }
              // The authoritative absence ends old claims before input recovery runs.
              const [pending] = await tx
                .select({ id: pendingAgentInputs.id })
                .from(pendingAgentInputs)
                .where(eq(pendingAgentInputs.targetAgentId, current.id))
                .limit(1);
              if (pending) {
                afterCommitAgentWork.push({
                  agentId: current.id,
                  taskId,
                  previousState: current.state,
                  nextState: state,
                  runtimeState: observed.state,
                  executionGeneration: observed.executionGeneration,
                  spawnIncarnationId: observed.spawnIncarnationId,
                  dispatchAfterCommit: true,
                });
              }
            }
          }
          if (taskViewsChanged) {
            await recordDerivedTaskCardUpsert(
              tx,
              { projectId: task.projectId, taskId, writerKind: "agent" },
              { touchUpdatedAt: taskActivityChanged },
            );
          }
          for (const settlement of group.settlements) {
            await settleRuntimeSpawnEffectsFromEvidence(
              tx,
              { runtimeId, ...settlement },
              groupOwners.get(settlement.agentId),
            );
            await settleObservedTaskResumeLaunch(tx, { runtimeId, ...settlement });
          }
        }
      }

      // Effect rows last: every owner lock above is already held.
      await stampRuntimeCommandProcessAbsence(tx, {
        runtimeId,
        connectionSeq: authority.activeConnectionSeq,
        instanceId: runtime.activeInstanceId,
        excludedTaskIds,
        reported: signal.agents.map((snap) => ({
          agentId: snap.agentId,
          executionGeneration: snap.executionGeneration ?? 0,
          spawnIncarnationId: snap.spawnIncarnationId ?? null,
        })),
      });

      const failureEffectIds: string[] = [];
      if (excluded.size) {
        if (!input.signalId || input.envelope === undefined)
          throw new Error("snapshot failure evidence requires an envelope identity");
        const detail = JSON.stringify({
          tasks: [...excluded].map(([taskId, failure]) => ({
            taskId,
            cycle: failure.cycle,
            agentId: failure.error.agentId,
            stage: failure.error.stage,
            cause:
              failure.error.cause instanceof LifecycleCorruptionError ||
              failure.error.cause instanceof TaskStateReplayConflictError
                ? `${failure.error.cause.name}: ${failure.error.cause.message.slice(0, 512)}`
                : "TaskLocalRuntimeProcessingError",
            candidates: failure.candidates.slice(0, MAX_RUNTIME_AGENTS),
            candidateCount: failure.candidates.length,
          })),
        });
        await upsertRuntimeSignalRejection(tx, {
          runtimeId,
          signalId: input.signalId,
          signalType: "ActiveAgents",
          code: "snapshot_task_group_skipped",
          detail,
          agentId: null,
          outboxOrdinal: null,
          payloadHash: runtimeSignalReceiptIdentity(signal).payloadHash,
          streamEpoch: orderedSnapshot.streamEpoch,
          stateSequence: orderedSnapshot.stateSequenceHighWater,
          envelope: input.envelope,
        });
        for (const [taskId, failure] of excluded) {
          const armed = await armRuntimeProcessingFailure(tx, {
            taskId,
            originCycle: failure.cycle,
            signalId: input.signalId,
            code: "snapshot_task_group_skipped",
            stage: failure.error.stage,
            agentId: failure.error.agentId,
            reportedProcesses: reportedProcessesByTask.get(taskId) ?? [],
          });
          if (armed.armed) failureEffectIds.push(armed.effectId);
        }
      }

      return {
        installed: true as const,
        failureEffectIds,
        skippedAgentIds,
        transitions,
        claimedInputAgentIds,
        pollEpisodeAgentIds,
        postCommit,
        afterCommitAgentWork,
        mismatchedSnapshotIds,
        snapshotAgents,
        promptSuperseded,
      };
    });
    attemptStatus.committed = true;
    return result;
  };

  let committed: Awaited<ReturnType<typeof commitSnapshot>> | undefined;
  for (;;) {
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          committed = await withTaskTerminalLeaseRetry(db, () =>
            withRuntimeFencedFrameRetry(commitSnapshot),
          );
          break;
        } catch (error) {
          if (attemptStatus.committed) throw error;
          if (error instanceof SessionSupersededError)
            return { accepted: false, reason: "session_superseded" };
          if (error instanceof LifecycleDuplicateError) {
            snapshotDecision("obsolete", "snapshot_replayed");
            return { accepted: false, reason: "snapshot_replayed" };
          }
          if (!(error instanceof TaskOwnerMutationConflictError) || attempt === 2) throw error;
        }
      }
      break;
    } catch (error) {
      if (attemptStatus.committed || !(error instanceof TaskLocalRuntimeProcessingError))
        throw error;
      const evidence = participating.get(error.taskId);
      if (
        !evidence ||
        evidence.cycle !== error.taskCycle ||
        excludedTaskIds.has(error.taskId) ||
        excluded.size >= MAX_RUNTIME_AGENTS ||
        (error.agentId !== null &&
          !evidence.candidates.some(({ agentId }) => agentId === error.agentId))
      )
        throw error;
      excludedTaskIds.add(error.taskId);
      excluded.set(error.taskId, { ...evidence, error });
      console.error(
        "[runtime-reconciliation] skipping failed snapshot task",
        {
          runtimeId,
          signalId: input.signalId,
          taskId: error.taskId,
          agentId: error.agentId,
          stage: error.stage,
        },
        error.cause,
      );
    }
  }
  if (committed?.installed !== true) {
    warnSuperseded();
    return { accepted: false, reason: committed?.reason ?? "snapshot_not_installed" };
  }
  if (committed.promptSuperseded) {
    warnSuperseded();
    return { accepted: false, reason: "session_superseded" };
  }
  for (const effectId of committed.failureEffectIds) {
    try {
      await runEffectSweep(db, {
        kinds: ["runtime_processing_failure"],
        effectIds: [effectId],
        limit: 1,
      });
    } catch (error) {
      console.error(
        "[runtime-reconciliation] eager task failure close failed",
        { runtimeId, effectId },
        error,
      );
    }
  }

  await publishRuntimeLifecycleIntents(
    db,
    committed.transitions.map((transition) => transition.publicationIntent),
    authority,
    { containTaskFailures: true },
  );
  const followups = [...committed.postCommit];
  for (const agent of committed.afterCommitAgentWork) {
    followups.push({
      taskId: agent.taskId,
      run: async () => {
        if (committed.claimedInputAgentIds.has(agent.agentId))
          await rearmPendingInputClaimsForAgent(db, agent.agentId, authority);
        if (agent.runtimeState !== "working" && committed.pollEpisodeAgentIds.has(agent.agentId)) {
          await endActivePollGuardrailEpisode(db, agent.agentId, "agent_stopped", authority);
        }
        let dispatchOutcome: Awaited<ReturnType<typeof dispatchPendingInputsForAgent>> | undefined;
        if (
          agent.dispatchAfterCommit ||
          (agent.runtimeState === "idle" && committed.claimedInputAgentIds.has(agent.agentId))
        ) {
          dispatchOutcome = await dispatchPendingInputsForAgent(db, agent.agentId, {
            authority,
          }).catch((error) => {
            console.warn(
              `[signals] dispatch pending inputs for reconnected agent ${String(agent.agentId)}:`,
              error,
            );
            return "failed" as const;
          });
        }
        if (
          dispatchOutcome === "start" ||
          dispatchOutcome === "drop" ||
          dispatchOutcome === "unavailable"
        ) {
          await ensurePendingInputsDrainable(db, agent.agentId, { authority });
        }
      },
    });
  }
  await runRuntimeReconciliationFollowups(followups);

  await resumeInterruptedAgents(db, {
    runtimeId,
    excludeAgentIds: committed.mismatchedSnapshotIds,
    excludedTaskIds,
    authority,
    snapshotAgents: committed.snapshotAgents,
  });
  await settleLostRuntimeCommands(db, {
    runtimeId,
    limit: LOST_RUNTIME_COMMANDS_PER_SNAPSHOT,
    excludedTaskIds,
  });
  return {
    accepted: true,
    epoch: orderedSnapshot.streamEpoch,
    highWater: orderedSnapshot.stateSequenceHighWater,
    skippedTaskIds: [...excludedTaskIds],
    skippedAgentIds: [...committed.skippedAgentIds],
  };
}
