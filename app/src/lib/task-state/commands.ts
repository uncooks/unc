/**
 * Command ingress identity for the composite task state.
 *
 * Every state-affecting command crosses one DB-coordinated boundary, and every
 * such command carries a DURABLE IDEMPOTENCY KEY that originated at its
 * ingress. The kernel never invents a fresh key for a replay: a retried
 * browser mutation, webhook delivery, Slack event, MCP tool call, scheduler
 * claim, effect callback or runtime signal reuses the id it was born with, so a
 * duplicate delivery returns the recorded transition instead of creating
 * another legal same-phase revision.
 *
 * Pure TS + Zod. No React, no Node built-ins, no value import from
 * `@/server/**`.
 */

import { z } from "zod";

// ---------------------------------------------------------------------------
// Ingress vocabulary and the identity matrix
// ---------------------------------------------------------------------------

/** Where a command entered the system. Determines what its stable id is made of. */
export const commandIngressEnum = [
  "browser",
  "git_webhook",
  "integration",
  "slack",
  "mcp_agent",
  "scheduler",
  "effect_callback",
  "runtime_signal",
  "active_agents_reconcile",
  "projection_repair",
] as const;
export type CommandIngress = (typeof commandIngressEnum)[number];
export const commandIngressSchema = z.enum(commandIngressEnum);

/**
 * What a pre-task command receipt is keyed by, when there is no task id yet.
 * Post-creation commands are always `task`-scoped via `(taskId, commandId)`.
 */
export const commandScopeEnum = ["task", "project", "provider", "global"] as const;
export type CommandScope = (typeof commandScopeEnum)[number];
export const commandScopeSchema = z.enum(commandScopeEnum);

export interface CommandIdentityRule {
  /** What the stable logical command id is derived from at this ingress. */
  idSource: string;
  /** The uniqueness scope a pre-task receipt uses for this ingress. */
  scope: CommandScope;
  /** Whether the ingress MUST supply an id, or the control plane may derive one. */
  required: boolean;
  notes: string;
}

/**
 * The end-to-end command identity table, one row per ingress.
 *
 * `satisfies Record<CommandIngress, …>` — a new ingress cannot land without
 * declaring where its idempotency key comes from, which is exactly the mistake
 * that would let a retried delivery double-apply.
 */
export const COMMAND_IDENTITY_MATRIX = {
  browser: {
    idSource: "Client-generated UUID/ULID persisted for retry",
    scope: "task",
    required: true,
    notes:
      "Browser/tRPC/WS mutation. Required together with the expected revision and the exact owner refs the action means to act on, so a stale approval cannot release a newer plan.",
  },
  git_webhook: {
    idSource: "Provider delivery UUID plus provider/project scope",
    scope: "provider",
    required: true,
    notes:
      "Git provider webhook. Receivers persist the receipt BEFORE handling, so a redelivery after a crash mid-handling is still recognised as a replay.",
  },
  integration: {
    idSource: "Durable integration_receipts.id",
    scope: "provider",
    required: true,
    notes:
      "Loop materialization uses loop:<loopId> as scopeId and the durable receipt id across retries and inbox retention.",
  },
  slack: {
    idSource: "Slack event id, or a stable team/channel/message/action tuple",
    scope: "provider",
    required: true,
    notes:
      "Slack event/action. The tuple fallback exists because not every interactive payload carries an event id.",
  },
  mcp_agent: {
    idSource: "Durable agent session plus tool-call/request identity",
    scope: "task",
    required: true,
    notes:
      "MCP/agent tool mutation. The identity is recorded by the control plane rather than trusted from the agent, so a replayed tool call cannot mint a new key.",
  },
  scheduler: {
    idSource: "Persisted scheduler work identity",
    scope: "task",
    required: true,
    notes: "Scheduler command. Retries reuse the durable work identity.",
  },
  effect_callback: {
    idSource: "`effectId` plus semantic step",
    scope: "task",
    required: true,
    notes:
      "Internal effect callback. Lease retries and other instances reuse it, so a re-claimed effect re-entering task state is the same logical command.",
  },
  runtime_signal: {
    idSource: "Protocol `signalId`",
    scope: "task",
    required: true,
    notes:
      "Runtime durable signal. The id is created ONCE when the runtime constructs the signal and preserved through buffering/replay. Existing generation/incarnation/turn fields remain validation fences, not substitutes for receipt identity. Protocol v4 signal variants without stable identity, including SpawnFailed, gain this field. Rust still receives no task status.",
  },
  active_agents_reconcile: {
    idSource: "Runtime snapshot/connection identity plus a deterministic snapshot digest",
    scope: "task",
    required: true,
    notes:
      "ActiveAgents reconciliation. Because the digest is deterministic, repeated identical reconciliation is a no-op rather than a stream of duplicate revisions.",
  },
  projection_repair: {
    idSource:
      "Task id plus the revision found broken (a reader healing a row), or a nonce (a writer refreshing after retiring an owner)",
    scope: "task",
    required: true,
    notes:
      "Self-heal of an owner-backed projection that lost its owner. A reader keys on the broken revision, so a breakage is repaired once no matter how many readers find it and concurrent finders collide on the receipt instead of writing a revision each. A writer that just retired an owner keys on a nonce instead, because the second stop of the same agent must not be swallowed as a replay. Never issued for a closed task.",
  },
} satisfies Record<CommandIngress, CommandIdentityRule>;

// ---------------------------------------------------------------------------
// Identity primitives
// ---------------------------------------------------------------------------

/**
 * A durable idempotency key. Deliberately a bounded opaque string rather than a
 * ULID: several ingresses supply provider-shaped ids (Slack event ids, git
 * delivery UUIDs, composite tuples) that are stable but not ULIDs.
 */
export const commandIdSchema = z.string().min(1).max(512);

/** SHA-256 of the canonicalized command payload, lowercase hex. */
export const PAYLOAD_HASH_HEX_LENGTH = 64;
export const payloadHashSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, "expected lowercase SHA-256 hex");

/** Exact causal ownership carried by automated terminal commands. */
export const terminalCommandEvidenceSchema = z.union([
  z
    .object({
      kind: z.literal("runtime_signal"),
      scope: z.literal("process"),
      runtimeId: z.string().min(1),
      agentId: z.string().min(1),
      executionGeneration: z.number().int().min(0).max(2_147_483_647),
      spawnIncarnationId: z.uuid(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("runtime_signal"),
      scope: z.literal("turn"),
      runtimeId: z.string().min(1),
      agentId: z.string().min(1),
      executionGeneration: z.number().int().min(0).max(2_147_483_647),
      spawnIncarnationId: z.uuid(),
      turnEpoch: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    })
    .strict(),
  z
    .object({
      kind: z.literal("effect_callback"),
      effectId: z.string().min(1),
      leaseToken: z.string().min(1),
    })
    .strict(),
]);
export type TerminalCommandEvidence = z.infer<typeof terminalCommandEvidenceSchema>;

// ---------------------------------------------------------------------------
// Command kinds
// ---------------------------------------------------------------------------

/**
 * Every command that may mutate a task-state snapshot.
 *
 * The first fifteen cross a named guarded phase edge (see `./transitions.ts`);
 * the rest are SAME-PHASE composite commands — legal revisions that change
 * gates, sets or exact refs without moving the phase.
 */
export const taskCommandKindEnum = [
  // guarded phase edges
  "begin_plan_authoring",
  "start_planless",
  "abandon_before_start",
  "fail_before_start",
  "complete_before_start",
  "release_approved_plan",
  "close_from_plan",
  "park_for_review",
  "goal_reached_for_review",
  "park_dormant",
  "close_from_execute",
  "resume_from_assess",
  "close_from_assess",
  "retry_error_from_plan",
  "reopen_followup_or_retry",
  // same-phase composite commands
  "open_user_question",
  "close_user_question",
  "arm_runtime_input_effect",
  "resolve_runtime_input_effect",
  "recompute_projections",
  "archive_error_closure",
  "set_plan_gate",
  "set_assess_mode",
  "park_review_dormant",
  "wake_review_dormant",
  "bind_result_review",
  "adopt_legacy_result_review",
  "prepare_deliverable_accept",
  "freeze_goal_child_writer",
  // Wave 2A bounded lifecycle-owner commands
  "submit_plan",
  "resubmit_plan",
  "request_plan_validation",
  "request_code_validation",
  "complete_plan_validation",
  "complete_code_validation",
  "cancel_plan_validation",
  "cancel_code_validation",
  "lose_plan_validator",
  "lose_code_validator",
  "approve_plan",
  "reject_plan",
  "recycle_validator",
  "claim_scheduler_slot",
] as const;
export type TaskCommandKind = (typeof taskCommandKindEnum)[number];
export const taskCommandKindSchema = z.enum(taskCommandKindEnum);

export interface TaskCommandRule {
  /** True when the command produces a new revision without moving the phase. */
  samePhase: boolean;
  /**
   * Whether the transaction must lock the project's card-counter row and
   * allocate a new card cursor before commit.
   *
   * Every entry is currently `true`, and that is the contract rather than an
   * oversight: the task card carries the task-state revision, so any command
   * that produces a revision changes the card. It is declared per command
   * anyway so the kernel reads one table instead of hard-coding "always", and
   * so a future non-revisioning command (a health annotation, a diagnostic
   * backfill note) can opt out without touching kernel code. A test pins the
   * current all-`true` shape, so flipping one is a deliberate act.
   */
  cardAffecting: boolean;
  /** The ingresses permitted to issue this command. */
  ingress: readonly CommandIngress[];
}

/**
 * `satisfies Record<TaskCommandKind, TaskCommandRule>` — every command kind
 * must declare its guard, its phase effect, its card effect and its permitted
 * ingresses.
 */
export const TASK_COMMAND_REGISTRY = {
  begin_plan_authoring: {
    samePhase: false,
    cardAffecting: true,
    ingress: ["browser", "mcp_agent", "scheduler"],
  },
  start_planless: {
    samePhase: false,
    cardAffecting: true,
    ingress: ["browser", "slack", "mcp_agent", "scheduler"],
  },
  abandon_before_start: {
    samePhase: false,
    cardAffecting: true,
    ingress: ["browser", "mcp_agent", "scheduler", "effect_callback"],
  },
  // No eligible runtime can start this setup task.
  fail_before_start: {
    samePhase: false,
    cardAffecting: true,
    ingress: ["scheduler"],
  },
  complete_before_start: {
    samePhase: false,
    cardAffecting: true,
    ingress: ["browser"],
  },
  release_approved_plan: {
    samePhase: false,
    cardAffecting: true,
    ingress: ["browser", "mcp_agent", "scheduler"],
  },
  close_from_plan: {
    samePhase: false,
    cardAffecting: true,
    ingress: ["browser", "mcp_agent", "scheduler", "runtime_signal", "effect_callback"],
  },
  park_for_review: {
    samePhase: false,
    cardAffecting: true,
    ingress: ["runtime_signal", "scheduler", "effect_callback", "mcp_agent"],
  },
  goal_reached_for_review: {
    samePhase: false,
    cardAffecting: true,
    ingress: ["mcp_agent"],
  },
  park_dormant: {
    samePhase: false,
    cardAffecting: true,
    ingress: ["scheduler"],
  },
  close_from_execute: {
    samePhase: false,
    cardAffecting: true,
    ingress: [
      "browser",
      "git_webhook",
      "slack",
      "mcp_agent",
      "scheduler",
      "effect_callback",
      "runtime_signal",
    ],
  },
  resume_from_assess: {
    samePhase: false,
    cardAffecting: true,
    ingress: ["browser", "git_webhook", "slack", "mcp_agent", "scheduler", "effect_callback"],
  },
  close_from_assess: {
    samePhase: false,
    cardAffecting: true,
    ingress: [
      "browser",
      "git_webhook",
      "slack",
      "mcp_agent",
      "scheduler",
      "effect_callback",
      "runtime_signal",
    ],
  },
  retry_error_from_plan: {
    samePhase: false,
    cardAffecting: true,
    // Explicit user intent only — never a webhook, CI check, scheduler tick or
    // runtime signal. `slack` qualifies because it carries a human reply in an
    // external chat thread, not because it is an automated provider callback.
    ingress: ["browser", "slack"],
  },
  reopen_followup_or_retry: {
    samePhase: false,
    cardAffecting: true,
    // A signed git comment is also explicit human intent. The engine admits
    // this ingress only when its caller supplies the stable provider delivery
    // identity; unrelated system/scheduler/runtime ingress remains forbidden.
    ingress: ["browser", "git_webhook", "slack"],
  },

  open_user_question: {
    samePhase: true,
    cardAffecting: true,
    ingress: ["mcp_agent"],
  },
  close_user_question: {
    samePhase: true,
    cardAffecting: true,
    ingress: ["browser", "slack", "mcp_agent", "effect_callback"],
  },
  arm_runtime_input_effect: {
    samePhase: true,
    cardAffecting: true,
    ingress: ["browser", "slack", "mcp_agent", "effect_callback"],
  },
  resolve_runtime_input_effect: {
    samePhase: true,
    cardAffecting: true,
    ingress: ["browser", "effect_callback", "runtime_signal"],
  },
  recompute_projections: {
    samePhase: true,
    cardAffecting: true,
    ingress: [
      "browser",
      "git_webhook",
      "slack",
      "mcp_agent",
      "scheduler",
      "effect_callback",
      "runtime_signal",
      "active_agents_reconcile",
      "projection_repair",
    ],
  },
  // Closing the book on a failed task. Same-phase because there is no
  // `closed -> closed` edge to take: the decision lives on the task row, and
  // this command exists so it cannot move without the revision moving with it.
  // `mcp_agent` is the goalie retiring a failed child of its own
  // (`cancel_child`), the one actor besides the user with standing to end
  // work it created. No scheduler, webhook or runtime signal may retire a
  // failure on anyone's behalf.
  archive_error_closure: {
    samePhase: true,
    cardAffecting: true,
    ingress: ["browser", "mcp_agent"],
  },
  set_plan_gate: {
    samePhase: true,
    cardAffecting: true,
    ingress: ["browser", "mcp_agent", "effect_callback"],
  },
  set_assess_mode: {
    samePhase: true,
    cardAffecting: true,
    ingress: ["scheduler", "effect_callback"],
  },
  park_review_dormant: {
    samePhase: true,
    cardAffecting: true,
    ingress: ["scheduler"],
  },
  wake_review_dormant: {
    samePhase: true,
    cardAffecting: true,
    ingress: ["browser", "slack", "effect_callback"],
  },
  bind_result_review: {
    samePhase: true,
    cardAffecting: true,
    ingress: ["mcp_agent"],
  },
  adopt_legacy_result_review: {
    samePhase: true,
    cardAffecting: true,
    ingress: ["mcp_agent"],
  },
  prepare_deliverable_accept: {
    samePhase: true,
    cardAffecting: true,
    ingress: ["browser", "mcp_agent"],
  },
  freeze_goal_child_writer: {
    samePhase: true,
    cardAffecting: true,
    ingress: ["mcp_agent"],
  },
  submit_plan: {
    samePhase: true,
    cardAffecting: true,
    ingress: ["mcp_agent"],
  },
  resubmit_plan: {
    samePhase: true,
    cardAffecting: true,
    ingress: ["mcp_agent"],
  },
  request_plan_validation: {
    samePhase: true,
    cardAffecting: true,
    ingress: ["browser", "mcp_agent", "effect_callback"],
  },
  request_code_validation: {
    samePhase: true,
    cardAffecting: true,
    ingress: ["browser", "mcp_agent", "effect_callback"],
  },
  complete_plan_validation: {
    samePhase: true,
    cardAffecting: true,
    ingress: ["mcp_agent", "runtime_signal"],
  },
  complete_code_validation: {
    samePhase: true,
    cardAffecting: true,
    ingress: ["mcp_agent", "runtime_signal"],
  },
  cancel_plan_validation: {
    samePhase: true,
    cardAffecting: true,
    ingress: ["browser", "mcp_agent", "effect_callback"],
  },
  cancel_code_validation: {
    samePhase: true,
    cardAffecting: true,
    ingress: ["browser", "mcp_agent", "effect_callback"],
  },
  lose_plan_validator: {
    samePhase: true,
    cardAffecting: true,
    ingress: ["runtime_signal", "active_agents_reconcile"],
  },
  lose_code_validator: {
    samePhase: true,
    cardAffecting: true,
    ingress: ["runtime_signal", "active_agents_reconcile"],
  },
  approve_plan: {
    samePhase: true,
    cardAffecting: true,
    ingress: ["browser", "slack"],
  },
  reject_plan: {
    samePhase: true,
    cardAffecting: true,
    ingress: ["browser", "slack"],
  },
  recycle_validator: {
    samePhase: true,
    cardAffecting: true,
    ingress: ["scheduler", "effect_callback"],
  },
  claim_scheduler_slot: {
    samePhase: true,
    cardAffecting: true,
    ingress: ["scheduler"],
  },
} satisfies Record<TaskCommandKind, TaskCommandRule>;

// ---------------------------------------------------------------------------
// Command and receipt shapes
// ---------------------------------------------------------------------------

/**
 * A post-creation command. Stored under a unique `(taskId, commandId)` key, so
 * a duplicate delivery of the same logical command returns the recorded
 * transition rather than producing a second revision.
 *
 * `expectedRevision` is the optimistic-concurrency fence: non-null asserts
 * "apply this only if the task is still at revision N". `null` means the caller
 * has no revision expectation (a reconciliation sweep, an effect callback that
 * carries its own owner fences instead).
 */
export const taskCommandSchema = z
  .object({
    taskId: z.string().min(1),
    commandId: commandIdSchema,
    kind: taskCommandKindSchema,
    ingress: commandIngressSchema,
    expectedRevision: z.number().int().min(1).nullable(),
    /** Optional exact cycle fence for ingress contracts that render it. */
    expectedCycle: z.number().int().min(1).optional(),
    payloadHash: payloadHashSchema,
    terminalEvidence: terminalCommandEvidenceSchema.optional(),
  })
  .strict();

/**
 * A creation receipt. Creation has no task id yet, so the receipt is keyed by
 * caller SCOPE plus command id in a global `command_receipts` table rather than
 * by task.
 *
 * The receipt, the new task, its cycle-1 snapshot and the response task id all
 * commit atomically. A duplicate create therefore returns the recorded task id
 * instead of creating a second task — including when the two attempts land on
 * different app instances before either has committed.
 */
export const preTaskCommandReceiptSchema = z
  .object({
    scope: commandScopeSchema,
    scopeId: z.string().min(1),
    commandId: commandIdSchema,
    payloadHash: payloadHashSchema,
    taskId: z.string().min(1),
    createdAt: z.date(),
  })
  .strict();

// ---------------------------------------------------------------------------
// Replay classification
// ---------------------------------------------------------------------------

export const commandReplayOutcomeEnum = [
  "fresh",
  "recorded_replay",
  "payload_mismatch_rejected",
] as const;
export type CommandReplayOutcome = (typeof commandReplayOutcomeEnum)[number];

/**
 * What to do with an incoming command whose key may already be recorded.
 *
 * - no stored row → `fresh`, execute it;
 * - stored row with the SAME payload hash → `recorded_replay`, return the
 *   recorded result without re-executing;
 * - stored row with a DIFFERENT payload hash → `payload_mismatch_rejected`.
 *
 * The third case is the important one. A key reused with a different payload is
 * a client bug or a key collision, and returning the recorded result would hand
 * the caller a transition belonging to unrelated work — silently, and with a
 * plausible-looking task id. Rejecting is the only honest answer.
 */
export function classifyCommandReplay(
  stored: { payloadHash: string } | null,
  incoming: { payloadHash: string },
): CommandReplayOutcome {
  if (stored === null) return "fresh";
  return stored.payloadHash === incoming.payloadHash
    ? "recorded_replay"
    : "payload_mismatch_rejected";
}

// Runtime-origin command identity fences.
export const runtimeSignalFencesSchema = z
  .object({
    executionGeneration: z.number().int().nonnegative(),
    spawnIncarnationId: z.uuid().optional(),
    turnEpoch: z.number().int().nonnegative().optional(),
  })
  .strict();

/**
 * Why runtime signals need a `signalId` of their own, on top of the fences.
 *
 * Wave 1 adds this field to the protocol v4 variants that lack stable identity
 * — `SpawnFailed` among them — and bumps the synchronized app/Rust protocol
 * version. Rust still receives no task status in either direction.
 */
export const RUNTIME_SIGNAL_IDENTITY_NOTE = {
  idField: "signalId",
  createdBy: "the runtime, once, when it constructs the signal",
  preservedThrough: "buffering and replay, including reconnect drain",
  fencesAreNotIdentity:
    "executionGeneration, spawnIncarnationId and turnEpoch remain validation fences — they establish that a signal still refers to the incarnation the control plane has in hand, but two distinct deliveries of the SAME signal carry identical fences, so fences can never answer 'have I already applied this?'",
  variantsGainingIdInWave1:
    "every protocol v4 buffered/replayable signal variant without stable identity, including SpawnFailed",
  rustReceivesNoTaskStatus: true,
} as const;
