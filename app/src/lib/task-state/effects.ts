import type { FirstStartPrerequisiteRefusal } from "./first-start-provision";
/**
 * Durable effects and the runtime effect/signal contract.
 *
 * A transition commits, and only then does work leave the database. That work
 * is a DURABLE EFFECT: a row uniquely keyed by `(transitionId, effectKind,
 * target)`, claimed under a fenced lease, retried according to per-kind
 * semantics, and surfaced honestly as `ambiguous` when the world will not tell
 * us whether it happened.
 *
 * The hard-won lesson encoded here is that a transport acknowledgement is not
 * evidence. No runtime ack — spawn, stop, send-input, interrupt, cancel — on
 * its own authorizes a task-state transition. Evidence is a reconciled fact at
 * a matching generation/incarnation, and where that fact is unavailable the
 * contract retains ambiguity rather than guessing a task into irreversible
 * failure.
 *
 * Pure TS + Zod. No React, no Node built-ins, no value import from
 * `@/server/**`.
 */

import { z } from "zod";
import type { TaskState } from "@/lib/task-state/state";

// ---------------------------------------------------------------------------
// Effect vocabulary
// ---------------------------------------------------------------------------

export const taskEffectKindEnum = [
  "worktree_cleanup",
  "pr_close",
  "task_data_purge",
  "agent_session_purge",
  "repository_lineage_probe",
  "repository_mergeability_probe",
  "goal_cascade",
  "goal_reached_publish",
  "validation_runtime_deleted_notice",
  "queue_hint",
  "db_repair",
  "provider_merge_reconcile",
  "result_member_merge",
  "commit_artifact_reconcile",
  "git_push",
  "result_publish",
  "result_document_apply",
  "memory_repair_coordinator",
  "terminal_memory_repair",
  "memory_conflict_materialize",
  "memory_stage_discard",
  "memory_stage_publish_direct",
  "agent_spawn_request",
  "runtime_spawn",
  "runtime_stop",
  "input_interrupt",
  "replanning_interrupt",
  "runtime_wake",
  "runtime_input",
  "automatic_validation_kick",
  "automatic_plan_approval",
  "approved_plan_release",
  "chat_mention_route",
  "base_branch_provision",
  "conversation_branch_rollover",
  "web_push",
  "goal_child_replacement_retire",
  "validation_budget_failure",
  "coordinator_exhaustion_failure",
  "runtime_processing_failure",
  "webhook_merge_conflict_notice",
  "webhook_ci_completion",
] as const;
export type TaskEffectKind = (typeof taskEffectKindEnum)[number];
export const taskEffectKindSchema = z.enum(taskEffectKindEnum);

/**
 * Effect lifecycle.
 *
 * `ambiguous` is a first-class terminal-ish state, not an error: it means the
 * attempt may or may not have taken effect and no reconciliation can settle it.
 * A `runtime_input` effect in this state adds its exact id to the task's
 * `recovery` attention and waits for a human.
 */
export const taskEffectStatusEnum = [
  "pending",
  "leased",
  "succeeded",
  "ambiguous",
  "dead",
] as const;
export type TaskEffectStatus = (typeof taskEffectStatusEnum)[number];
export const taskEffectStatusSchema = z.enum(taskEffectStatusEnum);

/** How a stuck `runtime_input` effect may be resolved by a human. */
export const effectManualResolutionEnum = ["resend", "accept_as_delivered", "discard"] as const;
export type EffectManualResolution = (typeof effectManualResolutionEnum)[number];

export interface TaskEffectSemantics {
  /** Whether re-running the effect with the same input is harmless. */
  idempotent: boolean;
  /**
   * - `reconciled` — success is established by re-reading owner truth, not by an ack;
   * - `at_least_once` — duplicates are possible and accepted;
   * - `non_idempotent` — a second delivery is a real, user-visible duplicate.
   */
  delivery: "at_least_once" | "reconciled" | "non_idempotent";
  /**
   * - `free` — a worker may retry whenever the lease expires;
   * - `after_owner_reconciliation` — retry only after re-reading ActiveAgents /
   *   owner state against the persisted generation and incarnation;
   * - `manual_only` — never retried automatically.
   */
  retry: "free" | "after_owner_reconciliation" | "manual_only";
  /** Whether dispatch must carry and re-verify `TaskEffectRuntimeOwner`. */
  requiresRuntimeOwnerFences: boolean;
  /** Human resolutions offered for an `ambiguous` effect of this kind. */
  manualResolutions: readonly EffectManualResolution[];
}

/**
 * `satisfies Record<TaskEffectKind, TaskEffectSemantics>` — a new effect kind
 * cannot land without declaring whether retrying it is safe, which is precisely
 * the decision that turns a dispatcher sweep into a duplicate-work generator.
 */
export const EFFECT_SEMANTICS = {
  memory_repair_coordinator: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  terminal_memory_repair: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  memory_conflict_materialize: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  memory_stage_discard: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  memory_stage_publish_direct: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  webhook_merge_conflict_notice: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  webhook_ci_completion: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },

  conversation_branch_rollover: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  base_branch_provision: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  chat_mention_route: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  // Idempotent / reconcilable: re-running converges on the same world.
  pr_close: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  worktree_cleanup: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  agent_session_purge: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  repository_mergeability_probe: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  repository_lineage_probe: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  task_data_purge: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  goal_cascade: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  goal_reached_publish: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  validation_runtime_deleted_notice: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  queue_hint: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  db_repair: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  result_member_merge: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  provider_merge_reconcile: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  // Re-reads the branch and writes what it finds, so a second run over the
  // same branch writes the same rows. No owner fence: a rebase is a fact about
  // the branch whichever incarnation made it.
  commit_artifact_reconcile: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  // Owns one `git_push_requests` row. Re-sends reuse the row's id and body, so
  // the runtime starts the push at most once; the follow-ups are deduped by it.
  git_push: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  result_publish: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  result_document_apply: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  // Database-only parent of a runtime spawn/wake attempt. It owns the durable
  // request, while the runtime effect owns any eventual wire command.
  agent_spawn_request: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },

  // Runtime lifecycle: retry ONLY after reconciling ActiveAgents / owner state
  // against the persisted generation and incarnation.
  runtime_spawn: {
    idempotent: false,
    delivery: "reconciled",
    retry: "after_owner_reconciliation",
    requiresRuntimeOwnerFences: true,
    manualResolutions: [],
  },
  replanning_interrupt: {
    idempotent: true,
    delivery: "at_least_once",
    retry: "free",
    requiresRuntimeOwnerFences: true,
    manualResolutions: [],
  },
  input_interrupt: {
    idempotent: true,
    delivery: "at_least_once",
    retry: "free",
    requiresRuntimeOwnerFences: true,
    manualResolutions: [],
  },
  runtime_stop: {
    idempotent: false,
    delivery: "reconciled",
    retry: "after_owner_reconciliation",
    requiresRuntimeOwnerFences: true,
    manualResolutions: [],
  },
  runtime_wake: {
    idempotent: false,
    delivery: "reconciled",
    retry: "after_owner_reconciliation",
    requiresRuntimeOwnerFences: true,
    manualResolutions: [],
  },

  // Runtime input: genuinely non-idempotent. Commit-before-dispatch may retry,
  // but an UNACKNOWLEDGED attempt becomes ambiguous, adds its exact id to
  // recovery attention, and is never automatically replayed.
  runtime_input: {
    idempotent: false,
    delivery: "non_idempotent",
    retry: "manual_only",
    requiresRuntimeOwnerFences: true,
    manualResolutions: ["resend", "accept_as_delivered", "discard"],
  },

  // A plan submission owns this durable kick. Request creation is idempotent
  // against the exact active validation ref, so a crash can retry freely.
  automatic_validation_kick: {
    idempotent: true,
    delivery: "at_least_once",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  automatic_plan_approval: {
    idempotent: true,
    delivery: "at_least_once",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  approved_plan_release: {
    idempotent: true,
    delivery: "at_least_once",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },

  // Outbound provider calls: honestly at-least-once. Duplicates remain possible
  // wherever the provider offers no idempotency key of its own.
  web_push: {
    idempotent: false,
    delivery: "at_least_once",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  goal_child_replacement_retire: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  validation_budget_failure: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  runtime_processing_failure: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
  coordinator_exhaustion_failure: {
    idempotent: true,
    delivery: "reconciled",
    retry: "free",
    requiresRuntimeOwnerFences: false,
    manualResolutions: [],
  },
} satisfies Record<TaskEffectKind, TaskEffectSemantics>;

export const resultPublishStageEnum = [
  "intent",
  "push_reconciliation",
  "pr_lookup",
  "create_dispatched",
  "ambiguous_reconciliation",
  "finalize",
] as const;
export type ResultPublishStage = (typeof resultPublishStageEnum)[number];

// ---------------------------------------------------------------------------
// Effect identity and leasing
// ---------------------------------------------------------------------------

/**
 * The unique key of an effect row: `(transitionId, effectKind, target)`.
 *
 * Because the transition id is part of the key, arming is idempotent at the DB
 * level — a retried command that returns a `recorded_replay` cannot arm the
 * same effect twice. `target` disambiguates several effects of one kind from
 * one transition (two agents to stop, two pushes to send).
 */
export const taskEffectIdentitySchema = z
  .object({
    transitionId: z.ulid(),
    effectKind: taskEffectKindSchema,
    target: z.string().min(1),
  })
  .strict();

/**
 * The fencing token and its bookkeeping.
 *
 * Claims use `SELECT … FOR UPDATE SKIP LOCKED`, so every instance may run the
 * dispatcher sweep concurrently without two workers claiming one row.
 *
 * Every renew/complete/fail update is conditioned on
 * `state = 'leased' AND leaseToken = ?`. That single predicate is what stops an
 * expired worker from completing a row another instance has already reclaimed:
 * the reclaim issued a NEW token, so the old worker's update matches zero rows
 * and it learns it lost rather than overwriting the winner's result.
 *
 * `leaseExpiresAt` and every other timestamp use the DB clock. Process clock
 * skew across instances would otherwise decide who owns a lease.
 */
export const taskEffectLeaseSchema = z
  .object({
    leaseToken: z.string().min(1),
    leaseExpiresAt: z.date(),
    attempts: z.number().int().nonnegative(),
    lastError: z.string().nullable(),
  })
  .strict();

/** Documented leasing rules, so a Wave 1 implementer needs nothing else. */
export const EFFECT_LEASE_RULES = {
  claim: "SELECT … FOR UPDATE SKIP LOCKED, so concurrent sweeps never claim one row twice",
  mutateCondition:
    "renew/complete/fail all require `state = 'leased' AND leaseToken = ?`, so an expired worker cannot complete a row another instance has reclaimed under a new token",
  clock:
    "DB clock for availability, lease expiry and every recorded timestamp — never a process clock",
  arming:
    "unique (transitionId, effectKind, target) plus command idempotency prevents duplicate arming",
  sweep:
    "every instance may run the dispatcher sweep; process-local singletons are optimization only. Workers sweep expired leases at boot and on ticks, expose ambiguous/dead effects, and only re-arm records proven never dispatched",
  reentry:
    "effects that re-enter task state carry the originating transition, revision and cycle plus current owner fences",
  domainOutboxes:
    "existing durable Slack/poll/dev-task outboxes stay domain-owned and are armed inside the transition transaction, not wrapped in another outbox; each must demonstrate the same token/expiry/CAS property before it is declared multi-instance safe",
} as const;

/**
 * Owner identities a runtime effect record persists, per protocol v4.
 *
 * Declared locally rather than imported from `@/server/runtime/protocol`, so
 * this package imports nothing from `@/server/**`.
 */
export const taskEffectRuntimeOwnerSchema = z
  .object({
    runtimeId: z.string().min(1),
    agentId: z.string().min(1),
    executionGeneration: z.number().int().min(0).max(2_147_483_647),
    spawnIncarnationId: z.uuid().optional(),
    turnEpoch: z.number().int().min(0).max(2_147_483_647).optional(),
  })
  .strict();
export type TaskEffectRuntimeOwner = z.infer<typeof taskEffectRuntimeOwnerSchema>;

// ---------------------------------------------------------------------------
// Runtime ack semantics
// ---------------------------------------------------------------------------

export interface RuntimeAckRule {
  /** What receiving the ack actually proves. */
  ackMeans: string;
  /** The reconciled fact that DOES establish success. */
  evidenceOfSuccess: string;
  /** What to do when the ack arrived but the evidence did not. */
  ambiguityRule: string;
  /** Whether the ack alone may gate a task-state transition. Always false. */
  authorizesTransition: boolean;
}

/**
 * `satisfies Record<…, RuntimeAckRule>` over the five runtime commands.
 *
 * **Every entry has `authorizesTransition: false`, and that uniformity is the
 * contract.** Acks describe transport, not the world. Encoding it as a per-command
 * field rather than a comment means a future command must state its answer
 * explicitly, and a test pins that the answer is still `false` everywhere.
 */
export const RUNTIME_ACK_SEMANTICS = {
  spawn: {
    ackMeans:
      "reservation acceptance — the supervisor took the request, NOT that a process started",
    evidenceOfSuccess:
      "`AgentSpawned`, or a matching agent in ActiveAgents at the persisted generation/incarnation",
    ambiguityRule:
      "a retried logical spawn reuses its persisted incarnation; a lost ack together with matching generation/incarnation means in-progress success, not resend. An exact protocol-v6 `SpawnFailed` proves that incarnation cannot start; identity-free or mismatched failures remain nonterminal",
    authorizesTransition: false,
  },
  stop: {
    ackMeans: "the request was accepted; it does NOT prove supervisor exit",
    evidenceOfSuccess:
      "the agent absent from a later ActiveAgents snapshot, or an exit signal at the stored generation/incarnation",
    ambiguityRule:
      "stop intent is stored BEFORE dispatch, so a crash between the two is recoverable; retries reconcile generation/incarnation and tolerate an unknown-agent response after a prior success",
    authorizesTransition: false,
  },
  send_input: {
    ackMeans: "supervisor enqueue only",
    evidenceOfSuccess: "exact-generation `InputSent(triggeringEventId)`",
    ambiguityRule:
      "an ack without `InputSent` after runtime loss becomes ambiguous and is NEVER automatically replayed; the effect's exact id joins the task's recovery attention for manual resend / accept_as_delivered / discard",
    authorizesTransition: false,
  },
  conditional_interrupt: {
    ackMeans: "transport acceptance only — insufficient on its own",
    evidenceOfSuccess:
      "the inspected outcome: one of `applied`, `no_active_turn`, `incarnation_mismatch`, `turn_mismatch`",
    ambiguityRule:
      "an accepted transport ack whose outcome was never inspected proves nothing and must be treated as unresolved",
    authorizesTransition: false,
  },
  cancel_queued_input: {
    ackMeans: "best effort — the input may already have been delivered",
    evidenceOfSuccess: "none; there is no positive evidence of cancellation",
    ambiguityRule:
      "never authorizes a task transition under any circumstances; reconcile the input effect's own status instead",
    authorizesTransition: false,
  },
} satisfies Record<
  "spawn" | "stop" | "send_input" | "conditional_interrupt" | "cancel_queued_input",
  RuntimeAckRule
>;

export type RuntimeAckCommand = keyof typeof RUNTIME_ACK_SEMANTICS;

/** The outcomes a conditional interrupt MUST be inspected for. */
export const interruptOutcomeEnum = [
  "applied",
  "no_active_turn",
  "incarnation_mismatch",
  "turn_mismatch",
] as const;
export const interruptOutcomeSchema = z.enum(interruptOutcomeEnum);

/**
 * Reconnect ordering. Current truth first, history second — otherwise a
 * buffered older signal overwrites the snapshot that superseded it and the task
 * regresses a phase.
 */
export const RECONNECT_ORDERING = {
  rule: "process the ActiveAgents current-truth snapshot BEFORE any buffered older signal",
  bufferLoss:
    "the runtime buffer is bounded; losing its tail on reconnect is expected, not an error",
  consequence:
    "a buffered signal that contradicts the reconciled snapshot is stale and loses, so no phase regression is possible",
} as const;

/**
 * What remains genuinely unknowable, stated plainly so nobody 'fixes' it by
 * guessing.
 */
export const RESIDUAL_AMBIGUITY_NOTE = {
  scope:
    "identity-free or mismatched SpawnFailed signals cannot be guessed into irreversible failure; exact protocol-v6 generation/incarnation evidence can be terminal",
  failureCause:
    "structured failure cause remains a control-plane classification with an `unknown` fallback",
  livePidQuota: "a live-PID quota/auth error stays NONTERMINAL — the process is still there",
} as const;

/**
 * Cleanup ordering and its identity fences.
 *
 * The failure this prevents: a task closes, cleanup is armed, the user reopens
 * the task into a new cycle, and the delayed cleanup then deletes the worktree
 * of the RUNNING new generation. Rechecking the originating transition,
 * revision and cycle immediately before dispatch is what makes that impossible.
 */
export const CLEANUP_ORDERING = {
  recheckBeforeDispatch:
    "cleanup effects recheck their originating transition, revision and cycle immediately before dispatch",
  order: "stop precedes RemoveWorktree, session cleanup and upload cleanup",
  identityRequired:
    "delayed identity-free cleanup cannot touch a reopened or new-generation task — an effect with no owner identity is refused, not best-effort applied",
} as const;

// ---------------------------------------------------------------------------
// Composite auto-resume eligibility
// ---------------------------------------------------------------------------

/**
 * The exclusions `resumeInterruptedAgents` keeps once its legacy status checks
 * are replaced by the composite state. Each is a reason NOT to bring an
 * interrupted agent back automatically.
 *
 * **Every fence the live `resumeInterruptedAgents` query applies has exactly one
 * code here.** That query (`server/engine/lifecycle.ts`) selects an agent only
 * when it is `state: "unknown"` on the reconnecting runtime AND
 *
 * | live predicate | code |
 * |---|---|
 * | `sessionId IS NOT NULL` | `no_resumable_session` |
 * | `intentionalStopAt IS NULL` | `intentional_stop` |
 * | `shutdownRequestedAt IS NULL` | `graceful_shutdown` |
 * | `dreamingRequestedAt IS NULL` | `dreaming` |
 * | `errorType IS DISTINCT FROM 'nudge_loop'` | `nudge_loop_circuit_breaker` |
 * | `errorType IS DISTINCT FROM 'execution_repo_invalidated'` | `repo_invalidated` |
 * | `retryNotBefore IS NULL OR < now()` | `quota_or_window_blocked` (any armed retry, not only quota) |
 * | `tasks.status IN ('planning','running')` | `phase_not_resumable` (+ the more specific `task_closed` / `task_abandoned` / `dormant_assessment`) |
 *
 * The mapping is deliberately one-to-one rather than collapsed. An earlier draft
 * folded `shutdownRequestedAt` into `stopReason` — a *different* column — which
 * reported an agent in the ordinary worker shutdown/dream flow (only
 * `shutdownRequestedAt` set, `intentionalStopAt`/`stopReason` still NULL) as
 * ELIGIBLE, i.e. respawnable mid-shutdown. Two fences that happen to fire
 * together today are still two fences.
 *
 * Codes overlap on purpose: the check returns every applicable reason, so a
 * closed task reports `phase_not_resumable` *and* `task_closed`, and an
 * abandoned one adds `task_abandoned`. An operator reading the list sees the
 * general fence and its specific cause at once.
 */
export const autoResumeExclusionCodeEnum = [
  "intentional_stop",
  "graceful_shutdown",
  "dreaming",
  "quota_or_window_blocked",
  "repo_invalidated",
  "nudge_loop_circuit_breaker",
  "no_resumable_session",
  "phase_not_resumable",
  "dormant_assessment",
  "identity_mismatch",
  "task_closed",
  "task_abandoned",
  "task_paused",
] as const;
export type AutoResumeExclusionCode = (typeof autoResumeExclusionCodeEnum)[number];
export const autoResumeExclusionCodeSchema = z.enum(autoResumeExclusionCodeEnum);

export const AUTO_RESUME_EXCLUSIONS = {
  task_paused: { summary: "Task execution is paused by user; reconnect does not own its resume." },
  intentional_stop: {
    summary:
      "A user Stop buried this agent (`intentionalStopAt`, or a `stopReason` recorded without one). It was deliberately stopped; auto-resume must not dig it up.",
  },
  graceful_shutdown: {
    summary:
      "A graceful shutdown/retirement was requested (`shutdownRequestedAt`). This is its OWN fence, not a synonym for the intentional-stop columns: the ordinary worker shutdown path sets only this one, and respawning then would race a shutdown already in flight.",
  },
  dreaming: {
    summary:
      "The agent is mid-dream. A dream is a bounded shutdown pass, not an interruption to recover from.",
  },
  quota_or_window_blocked: {
    summary:
      "A recovery is already armed against this agent (`retry_not_before` in the future) or the runtime is outside its allowed window. Resuming would immediately fail again, or would race the owner that is already going to re-prompt it. The name predates the column generalizing from quota to every retryable provider failure; the fence deliberately covers all of them, and a second code for the non-quota half would report the same one fact twice.",
  },
  repo_invalidated: {
    summary:
      "The agent is marked `execution_repo_invalidated`: its repository or worktree is no longer valid. Unconditional — the marker itself is the evidence, and the task's deliverable does not weaken it.",
  },
  nudge_loop_circuit_breaker: {
    summary:
      "The system-input loop circuit breaker tripped this agent into `errored`. Resuming would restart the same runaway nudge loop the breaker exists to stop.",
  },
  no_resumable_session: {
    summary:
      "The agent has no provider session id, so there is no CLI transcript to resume. A respawn would silently start a fresh conversation instead of continuing the interrupted one.",
  },
  phase_not_resumable: {
    summary:
      "The task is closed, so it has no interrupted work to resume. Live `setup`, `plan`, `execute`, and non-dormant `assess` phases qualify.",
  },
  dormant_assessment: {
    summary:
      "The task is parked dormant in assessment. It wakes on the next message through the assess→execute guard, not through agent resumption.",
  },
  identity_mismatch: {
    summary:
      "The stored execution generation or spawn incarnation no longer matches the runtime's current truth — INCLUDING the one-sided case where exactly one of the two incarnations is absent. Resuming would act on a superseded incarnation.",
  },
  task_closed: {
    summary:
      "The task is closed. Nothing may run on it until an explicit reopen starts a new cycle.",
  },
  task_abandoned: {
    summary:
      "The task was abandoned, which is irreversible. Replacement is a new task via the clone policy, never a resumed agent.",
  },
} satisfies Record<AutoResumeExclusionCode, { summary: string }>;

/**
 * Runtime/agent facts the eligibility check needs, alongside the task-state
 * snapshot. Declared locally; read in the same DB-consistent transaction as the
 * snapshot.
 *
 * Each field names the `agents` column it is read from, so a reviewer can check
 * the fence table above against the live query without guessing which fact
 * stands for which column.
 */
export interface AutoResumeFacts {
  /** Target/goal scope can pause a validator whose own task is unpaused. */
  executionPaused?: boolean;
  agentId: string;
  /** `agents.sessionId` — the provider session `respawnAgent` resumes the transcript from. */
  sessionId: string | null;
  /** `agents.intentionalStopAt` — a user Stop. */
  intentionalStopAt: Date | null;
  /** `agents.stopReason` — why the stop happened; recorded for observability, and a stop marker in its own right. */
  stopReason: string | null;
  /**
   * `agents.shutdownRequestedAt` — a graceful shutdown/retirement in flight.
   *
   * A SEPARATE fact from the two above by design; see `graceful_shutdown`.
   */
  shutdownRequestedAt: Date | null;
  /** `agents.dreamingRequestedAt IS NOT NULL`. */
  isDreaming: boolean;
  /**
   * `agents.retryNotBefore` is set and still in the future — a quota park OR any
   * other armed retry. Deliberately unfiltered by `retry_reason`: auto-resume
   * respawns a dead process and must stand down for every armed recovery.
   */
  quotaBlocked: boolean;
  outsideRuntimeWindow: boolean;
  /** `agents.errorType === "execution_repo_invalidated"`. */
  repoInvalidated: boolean;
  /** `agents.errorType === "nudge_loop"` — the system-input circuit breaker. */
  nudgeLoopTripped: boolean;
  /** Generation/incarnation the control plane recorded when it last spawned. */
  storedExecutionGeneration: number;
  storedSpawnIncarnationId: string | null;
  /** Generation/incarnation the runtime currently reports for this agent. */
  currentExecutionGeneration: number;
  currentSpawnIncarnationId: string | null;
}

/** The live phases in which an interrupted agent may have work to resume. */
const AUTO_RESUME_LIVE_PHASES: readonly TaskState["phase"][] = [
  "setup",
  "plan",
  "execute",
  "assess",
];

/**
 * Whether an interrupted agent may be resumed automatically.
 *
 * Pure and total: it returns every applicable exclusion rather than
 * short-circuiting on the first, so an operator sees all the reasons at once
 * instead of fixing them one redeploy at a time. Exclusions come back sorted so
 * two callers comparing results always agree.
 *
 * **Identity is compared by plain equality, including the one-sided-null case.**
 * An earlier draft treated a `null` incarnation on either side as "not a
 * mismatch", to keep pre-incarnation agent rows resumable. That judgement is
 * REVERSED here: this contract governs post-cutover code, where a protocol v4
 * runtime always reports an incarnation, so a one-sided `null` means the two
 * sides genuinely disagree about which process is alive. Declining to
 * auto-resume one row is cheap; respawning a second process against a live
 * incarnation is not. Both sides `null` is still agreement (nothing has been
 * spawned to disagree about).
 *
 * **`repo_invalidated` is unconditional, and takes no `TaskStateContext`.** An
 * earlier draft gated it on `context.deliverable === "code"`, reasoning that an
 * answer-deliverable task has no repository to invalidate. That is an INFERENCE
 * about why a marker was written, and this contract exists to delete inferences:
 * the live `resumeInterruptedAgents` excludes `errorType =
 * 'execution_repo_invalidated'` for every task regardless of deliverable, and a
 * replacement contract must never be laxer than the query it replaces. With that
 * gate gone nothing here reads task configuration any more — every remaining
 * exclusion is decided by the state snapshot or the agent facts — so the
 * `context` parameter was dropped rather than kept as dead weight. Note that the
 * neighbouring `dormant_assessment` check needs only `state.phase` /
 * `state.assessMode`, not the context.
 */
export function isAutoResumeEligible(
  state: Pick<TaskState, "phase" | "outcome" | "assessMode" | "pausedAt">,
  facts: AutoResumeFacts,
): { eligible: boolean; exclusions: AutoResumeExclusionCode[] } {
  const exclusions: AutoResumeExclusionCode[] = [];

  if (state.pausedAt !== null || facts.executionPaused === true) exclusions.push("task_paused");
  if (!AUTO_RESUME_LIVE_PHASES.includes(state.phase)) exclusions.push("phase_not_resumable");
  if (state.phase === "closed") exclusions.push("task_closed");
  if (state.outcome === "abandoned") exclusions.push("task_abandoned");
  if (state.phase === "assess" && state.assessMode === "dormant") {
    exclusions.push("dormant_assessment");
  }
  if (facts.sessionId === null) exclusions.push("no_resumable_session");
  if (facts.intentionalStopAt !== null || facts.stopReason !== null) {
    exclusions.push("intentional_stop");
  }
  if (facts.shutdownRequestedAt !== null) exclusions.push("graceful_shutdown");
  if (facts.isDreaming) exclusions.push("dreaming");
  if (facts.quotaBlocked || facts.outsideRuntimeWindow) {
    exclusions.push("quota_or_window_blocked");
  }
  if (facts.repoInvalidated) exclusions.push("repo_invalidated");
  if (facts.nudgeLoopTripped) exclusions.push("nudge_loop_circuit_breaker");
  if (
    facts.storedExecutionGeneration !== facts.currentExecutionGeneration ||
    facts.storedSpawnIncarnationId !== facts.currentSpawnIncarnationId
  ) {
    exclusions.push("identity_mismatch");
  }

  exclusions.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { eligible: exclusions.length === 0, exclusions };
}

/** Why a child status notice was settled without admitting its input. */
export type ChildStatusDropReason =
  | "not_parent"
  | "parent_closed"
  | "stale_attempt"
  | "superseded"
  | "recipient_unavailable";

/** Settlement evidence carried by the effect kind that proves it. */
export interface TaskEffectResultByKind {
  db_repair:
    /** Committed reservation, independent of worker lease completion or pending-row lifetime. */
    | { goalQuestionNoticeDelivery: { questionId: string } }
    /** A child status transition's input, or its owner push, was admitted beside this reservation. */
    | { childStatusNoticeDelivery: { refId: string; via?: "push" } }
    /** A child status transition settled without admitting an input, and why. */
    | { childStatusNoticeDropped: { refId: string; reason: ChildStatusDropReason } }
    /** A `conversation_wake` repair records the `runtime_wake` it armed. */
    | {
        childEffectId: string;
        spawnIncarnationId: string;
        executionGeneration: number;
      };
  runtime_spawn:
    /** Safe public operational copy, persisted only after a typed runtime rejection. */
    | { typedRuntimeFailure: { message: string } }
    /** The catalog fence refused the exact first-start owner before the socket write. */
    | { catalogRefusedBeforeSend: true }
    | { firstStartPrerequisiteRefusal: FirstStartPrerequisiteRefusal };
  agent_spawn_request: {
    childEffectId: string;
    spawnIncarnationId: string;
    executionGeneration: number;
  };
  /** A manual-replacement stop records the replacement spawn it converted into. */
  runtime_stop:
    | {
        childEffectId: string;
        spawnIncarnationId: string;
        executionGeneration: number;
      }
    | { conversationStopConfirmed: true }
    | {
        invalidation: {
          witness?: { eventId: string; executionGeneration: number; worktreePath: string };
          /** StopAgent send fence: null names the baseline; absent means no version proof. */
          dispatchedWitnessId?: string | null;
          /** Listing observed at the StopAgent send fence; null means none. */
          dispatchedListingId?: string | null;
          stopAccepted?: true;
          /** Listing against which the accepted stop or exact exit was proved. */
          stopListingId?: string | null;
        };
      };
  repository_mergeability_probe: {
    headSha: string;
    baseSha: string;
    mergeable: boolean;
    /** Exact member-merge owner adopted when an ordinary probe settles. */
    adoptedParentEffectId?: string;
  };
  repository_lineage_probe: { verdict: "ancestor" | "not_ancestor" };
}
export type TaskEffectResult = TaskEffectResultByKind[keyof TaskEffectResultByKind];
