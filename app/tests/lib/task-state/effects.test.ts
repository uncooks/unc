/**
 * Durable effects and the runtime ack contract.
 *
 * The load-bearing assertions here are the uniform ones: that no runtime ack
 * authorizes a transition, and that only the runtime effect kinds demand owner
 * fences. Both are stated as invariants rather than per-row prose so that
 * relaxing either is a deliberate edit to a failing test.
 */
import { describe, expect, it } from "vitest";
import {
  AUTO_RESUME_EXCLUSIONS,
  CLEANUP_ORDERING,
  EFFECT_LEASE_RULES,
  EFFECT_SEMANTICS,
  RECONNECT_ORDERING,
  RESIDUAL_AMBIGUITY_NOTE,
  RUNTIME_ACK_SEMANTICS,
  autoResumeExclusionCodeEnum,
  autoResumeExclusionCodeSchema,
  effectManualResolutionEnum,
  interruptOutcomeEnum,
  interruptOutcomeSchema,
  isAutoResumeEligible,
  taskEffectIdentitySchema,
  taskEffectKindEnum,
  taskEffectKindSchema,
  taskEffectLeaseSchema,
  taskEffectRuntimeOwnerSchema,
  taskEffectStatusEnum,
  taskEffectStatusSchema,
  type AutoResumeExclusionCode,
  type AutoResumeFacts,
  type RuntimeAckCommand,
} from "@/lib/task-state/effects";
import type { TaskState } from "@/lib/task-state/state";
import { EFFECT_INTENT_SPECS } from "@/server/task-state/effects/intents";
import { EFFECT_APPLICABILITY } from "@/server/task-state/effects/pre-execution";
import {
  assessState,
  baseState,
  closedState,
  executeState,
  FIXED_NOW,
  planState,
  TRANSITION_ULID,
} from "./fixtures/state";

const ACK_COMMANDS = [
  "spawn",
  "stop",
  "send_input",
  "conditional_interrupt",
  "cancel_queued_input",
] as const satisfies readonly RuntimeAckCommand[];

const INCARNATION_A = "0f1e2d3c-4b5a-4978-8796-a5b4c3d2e1f0";
const INCARNATION_B = "1a2b3c4d-5e6f-4a8b-9c0d-1e2f3a4b5c6d";

/** Facts for an agent that is cleanly interrupted and safe to bring back. */
function resumableFacts(overrides: Partial<AutoResumeFacts> = {}): AutoResumeFacts {
  return {
    agentId: "agent-1",
    sessionId: "sess-1",
    intentionalStopAt: null,
    stopReason: null,
    shutdownRequestedAt: null,
    isDreaming: false,
    quotaBlocked: false,
    outsideRuntimeWindow: false,
    repoInvalidated: false,
    nudgeLoopTripped: false,
    storedExecutionGeneration: 3,
    storedSpawnIncarnationId: INCARNATION_A,
    currentExecutionGeneration: 3,
    currentSpawnIncarnationId: INCARNATION_A,
    ...overrides,
  };
}

describe("frozen vocabularies", () => {
  it("effect kind vocabulary", () => {
    expect(taskEffectKindEnum).toEqual([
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
    ]);
  });

  it("effect status vocabulary", () => {
    expect(taskEffectStatusEnum).toEqual(["pending", "leased", "succeeded", "ambiguous", "dead"]);
  });

  it("manual resolution vocabulary", () => {
    expect(effectManualResolutionEnum).toEqual(["resend", "accept_as_delivered", "discard"]);
  });

  it("interrupt outcome vocabulary", () => {
    expect(interruptOutcomeEnum).toEqual([
      "applied",
      "no_active_turn",
      "incarnation_mismatch",
      "turn_mismatch",
    ]);
  });

  it.each(taskEffectKindEnum)("effect kind %s parses", (member) => {
    expect(taskEffectKindSchema.parse(member)).toBe(member);
  });

  it.each(taskEffectStatusEnum)("effect status %s parses", (member) => {
    expect(taskEffectStatusSchema.parse(member)).toBe(member);
  });

  it.each(interruptOutcomeEnum)("interrupt outcome %s parses", (member) => {
    expect(interruptOutcomeSchema.parse(member)).toBe(member);
  });

  it.each([
    ["effect kind", taskEffectKindSchema],
    ["effect status", taskEffectStatusSchema],
    ["interrupt outcome", interruptOutcomeSchema],
  ] as const)("%s rejects a value outside its vocabulary", (_name, schema) => {
    expect(schema.safeParse("acknowledged").success).toBe(false);
  });
});

describe("EFFECT_SEMANTICS", () => {
  it("covers exactly the effect kind vocabulary", () => {
    expect(Object.keys(EFFECT_SEMANTICS).sort()).toEqual([...taskEffectKindEnum].sort());
  });

  it.each(taskEffectKindEnum)("%s declares a complete semantics row", (kind) => {
    const rule = EFFECT_SEMANTICS[kind];
    expect(["at_least_once", "reconciled", "non_idempotent"]).toContain(rule.delivery);
    expect(["free", "after_owner_reconciliation", "manual_only"]).toContain(rule.retry);
    expect(typeof rule.idempotent).toBe("boolean");
    expect(typeof rule.requiresRuntimeOwnerFences).toBe("boolean");
    expect(Array.isArray(rule.manualResolutions)).toBe(true);
  });

  it("owner fences are required for runtime work and replanning interrupts", () => {
    for (const kind of taskEffectKindEnum) {
      expect(EFFECT_SEMANTICS[kind].requiresRuntimeOwnerFences).toBe(
        (kind.startsWith("runtime_") && kind !== "runtime_processing_failure") ||
          kind === "input_interrupt" ||
          kind === "replanning_interrupt",
      );
    }
  });

  it.each([
    "worktree_cleanup",
    "goal_cascade",
    "queue_hint",
    "db_repair",
    "provider_merge_reconcile",
    "result_member_merge",
    "commit_artifact_reconcile",
    "git_push",
    "agent_spawn_request",
    "goal_child_replacement_retire",
    "validation_budget_failure",
    "coordinator_exhaustion_failure",
    "runtime_processing_failure",
  ] as const)("%s is idempotent/reconcilable and retries freely", (kind) => {
    expect(EFFECT_SEMANTICS[kind].idempotent).toBe(true);
    expect(EFFECT_SEMANTICS[kind].delivery).toBe("reconciled");
    expect(EFFECT_SEMANTICS[kind].retry).toBe("free");
  });

  it("keeps agent spawn requests database-only", () => {
    expect(EFFECT_SEMANTICS.agent_spawn_request).toEqual({
      idempotent: true,
      delivery: "reconciled",
      retry: "free",
      requiresRuntimeOwnerFences: false,
      manualResolutions: [],
    });
  });

  it.each(["runtime_spawn", "runtime_stop", "runtime_wake"] as const)(
    "%s retries only after owner reconciliation",
    (kind) => {
      expect(EFFECT_SEMANTICS[kind].retry).toBe("after_owner_reconciliation");
      expect(EFFECT_SEMANTICS[kind].requiresRuntimeOwnerFences).toBe(true);
      expect(EFFECT_SEMANTICS[kind].idempotent).toBe(false);
    },
  );

  it("runtime_input is non-idempotent, manual-only, and offers all three resolutions", () => {
    const rule = EFFECT_SEMANTICS.runtime_input;
    expect(rule.idempotent).toBe(false);
    expect(rule.delivery).toBe("non_idempotent");
    expect(rule.retry).toBe("manual_only");
    expect(rule.manualResolutions).toEqual(["resend", "accept_as_delivered", "discard"]);
  });

  it("runtime_input is the only kind offering manual resolutions", () => {
    for (const kind of taskEffectKindEnum) {
      const expected = kind === "runtime_input" ? 3 : 0;
      expect(EFFECT_SEMANTICS[kind].manualResolutions).toHaveLength(expected);
    }
  });

  it.each(["web_push"] as const)("%s is honestly at-least-once", (kind) => {
    expect(EFFECT_SEMANTICS[kind].delivery).toBe("at_least_once");
    expect(EFFECT_SEMANTICS[kind].idempotent).toBe(false);
  });

  it("only manual_only kinds are non-idempotent deliveries", () => {
    for (const kind of taskEffectKindEnum) {
      if (EFFECT_SEMANTICS[kind].delivery === "non_idempotent") {
        expect(EFFECT_SEMANTICS[kind].retry).toBe("manual_only");
      }
    }
  });
});

describe("provider merge reconciliation contract", () => {
  const ids = {
    taskId: "task-1",
    resultId: "result-1",
    attemptId: "attempt-1",
    observationId: "observation-1",
  };

  it.each([
    { mode: "receipt", receiptId: "receipt-1" },
    {
      mode: "binding_repair",
      receiptId: "receipt-1",
      sourceReceiptId: "source-1",
      attemptId: ids.attemptId,
    },
  ])("accepts the $mode payload", (payload) => {
    expect(
      EFFECT_INTENT_SPECS.provider_merge_reconcile.payloadSchema.safeParse(payload).success,
    ).toBe(true);
  });

  it("rejects payload drift and remains applicable across lifecycle changes", () => {
    const schema = EFFECT_INTENT_SPECS.provider_merge_reconcile.payloadSchema;
    expect(schema.safeParse({ mode: "attempt", ...ids }).success).toBe(false);
    expect(
      schema.safeParse({ mode: "receipt", receiptId: "receipt-1", observedCycle: 1 }).success,
    ).toBe(false);
    expect(schema.safeParse({ mode: "inactive_no_result", ...ids }).success).toBe(false);
    expect(EFFECT_APPLICABILITY.provider_merge_reconcile).toBe("always");
  });
});

describe("result document application contract", () => {
  const payload = {
    projectId: "project-1",
    taskId: "task-1",
    resultId: "result-1",
    attemptId: "attempt-1",
    proposalIds: ["proposal-1"],
    providerProposalIds: [],
    repositoryMergeRequired: false,
    startedEventId: "event-1",
  };

  it("accepts its frozen intent and rejects payload drift", () => {
    const schema = EFFECT_INTENT_SPECS.result_document_apply.payloadSchema;
    expect(schema.safeParse(payload).success).toBe(true);
    expect(schema.safeParse({ ...payload, unexpected: true }).success).toBe(false);
    expect(schema.safeParse({ ...payload, startedEventId: undefined }).success).toBe(false);
  });

  it("accepts a strict frozen goal manifest with positive generations", () => {
    const schema = EFFECT_INTENT_SPECS.result_document_apply.payloadSchema;
    const entry = {
      goalTaskId: "task-1",
      headId: "head-1",
      documentId: "doc-1",
      proposalId: "proposal-1",
      generation: 1,
    };
    expect(schema.safeParse({ ...payload, goalDocumentManifest: [entry] }).success).toBe(true);
    for (const invalid of [
      { ...entry, generation: 0 },
      { ...entry, generation: 1.5 },
      { ...entry, headId: "" },
      { ...entry, unexpected: true },
    ]) {
      expect(schema.safeParse({ ...payload, goalDocumentManifest: [invalid] }).success).toBe(false);
    }
  });

  it("is retryable reconciliation fenced to the originating cycle", () => {
    expect(EFFECT_SEMANTICS.result_document_apply).toMatchObject({
      idempotent: true,
      delivery: "reconciled",
      retry: "free",
      requiresRuntimeOwnerFences: false,
    });
    expect(EFFECT_APPLICABILITY.result_document_apply).toBe("same_cycle");
  });
});

describe("effect identity and leasing", () => {
  it("accepts a well-formed identity", () => {
    const identity = {
      transitionId: TRANSITION_ULID,
      effectKind: "runtime_stop" as const,
      target: "agent-1",
    };
    expect(taskEffectIdentitySchema.parse(identity)).toEqual(identity);
  });

  it.each([
    ["a non-ULID transition id", { transitionId: "t1", effectKind: "db_repair", target: "x" }],
    [
      "an unknown effect kind",
      { transitionId: TRANSITION_ULID, effectKind: "email" as never, target: "x" },
    ],
    ["an empty target", { transitionId: TRANSITION_ULID, effectKind: "db_repair", target: "" }],
    [
      "an extra key",
      { transitionId: TRANSITION_ULID, effectKind: "db_repair", target: "x", attempts: 1 },
    ],
  ] as const)("rejects %s", (_name, payload) => {
    expect(taskEffectIdentitySchema.safeParse(payload).success).toBe(false);
  });

  it("accepts a well-formed lease", () => {
    const lease = {
      leaseToken: "lease-1",
      leaseExpiresAt: FIXED_NOW,
      attempts: 2,
      lastError: null,
    };
    expect(taskEffectLeaseSchema.parse(lease)).toEqual(lease);
  });

  it.each([
    [
      "an empty lease token",
      { leaseToken: "", leaseExpiresAt: FIXED_NOW, attempts: 0, lastError: null },
    ],
    [
      "negative attempts",
      { leaseToken: "l", leaseExpiresAt: FIXED_NOW, attempts: -1, lastError: null },
    ],
    [
      "an ISO expiry instead of a Date",
      { leaseToken: "l", leaseExpiresAt: FIXED_NOW.toISOString(), attempts: 0, lastError: null },
    ],
    [
      "an extra key",
      { leaseToken: "l", leaseExpiresAt: FIXED_NOW, attempts: 0, lastError: null, state: "leased" },
    ],
  ] as const)("rejects %s", (_name, payload) => {
    expect(taskEffectLeaseSchema.safeParse(payload).success).toBe(false);
  });

  it("documents the CAS predicate that stops an expired worker completing", () => {
    expect(EFFECT_LEASE_RULES.mutateCondition).toContain("leaseToken = ?");
    expect(EFFECT_LEASE_RULES.mutateCondition).toContain("state = 'leased'");
  });

  it("documents SKIP LOCKED claiming and the DB clock", () => {
    expect(EFFECT_LEASE_RULES.claim).toContain("SKIP LOCKED");
    expect(EFFECT_LEASE_RULES.clock).toContain("never a process clock");
  });

  it("documents that any instance may sweep", () => {
    expect(EFFECT_LEASE_RULES.sweep).toContain("every instance");
    expect(EFFECT_LEASE_RULES.sweep).toContain("proven never dispatched");
  });

  it("accepts a runtime owner with and without the optional fences", () => {
    const minimal = { runtimeId: "rt-1", agentId: "7", executionGeneration: 0 };
    expect(taskEffectRuntimeOwnerSchema.parse(minimal)).toEqual(minimal);
    const full = { ...minimal, spawnIncarnationId: INCARNATION_A, turnEpoch: 2 };
    expect(taskEffectRuntimeOwnerSchema.parse(full)).toEqual(full);
  });

  it.each([
    ["a negative generation", { runtimeId: "rt", agentId: "1", executionGeneration: -1 }],
    [
      "an out-of-range generation",
      { runtimeId: "rt", agentId: "1", executionGeneration: 2_147_483_648 },
    ],
    [
      "an out-of-range turn epoch",
      { runtimeId: "rt", agentId: "1", executionGeneration: 1, turnEpoch: 2_147_483_648 },
    ],
    [
      "a non-UUID incarnation",
      { runtimeId: "rt", agentId: "1", executionGeneration: 1, spawnIncarnationId: "x" },
    ],
    ["an extra key", { runtimeId: "rt", agentId: "1", executionGeneration: 1, pid: 42 }],
  ] as const)("rejects %s", (_name, payload) => {
    expect(taskEffectRuntimeOwnerSchema.safeParse(payload).success).toBe(false);
  });
});

describe("RUNTIME_ACK_SEMANTICS", () => {
  it("covers exactly the five runtime commands", () => {
    expect(Object.keys(RUNTIME_ACK_SEMANTICS).sort()).toEqual([...ACK_COMMANDS].sort());
  });

  it.each(ACK_COMMANDS)("%s declares all four fields with real prose", (command) => {
    const rule = RUNTIME_ACK_SEMANTICS[command];
    expect(rule.ackMeans.length).toBeGreaterThan(10);
    expect(rule.evidenceOfSuccess.length).toBeGreaterThan(3);
    expect(rule.ambiguityRule.length).toBeGreaterThan(10);
    expect(typeof rule.authorizesTransition).toBe("boolean");
  });

  it("NO runtime ack authorizes a task transition on its own", () => {
    for (const command of ACK_COMMANDS) {
      expect(RUNTIME_ACK_SEMANTICS[command].authorizesTransition).toBe(false);
    }
  });

  it("spawn ack is reservation acceptance, not process start", () => {
    expect(RUNTIME_ACK_SEMANTICS.spawn.ackMeans).toContain("reservation acceptance");
    expect(RUNTIME_ACK_SEMANTICS.spawn.evidenceOfSuccess).toContain("AgentSpawned");
    expect(RUNTIME_ACK_SEMANTICS.spawn.evidenceOfSuccess).toContain("ActiveAgents");
  });

  it("a retried spawn reuses its incarnation and a lost ack is not a resend", () => {
    expect(RUNTIME_ACK_SEMANTICS.spawn.ambiguityRule).toContain("reuses its persisted incarnation");
    expect(RUNTIME_ACK_SEMANTICS.spawn.ambiguityRule).toContain("not resend");
  });

  it("distinguishes exact SpawnFailed evidence from identity-free failures", () => {
    expect(RUNTIME_ACK_SEMANTICS.spawn.ambiguityRule).toContain("SpawnFailed");
    expect(RUNTIME_ACK_SEMANTICS.spawn.ambiguityRule).toContain("exact protocol-v6");
    expect(RUNTIME_ACK_SEMANTICS.spawn.ambiguityRule).toContain("identity-free or mismatched");
  });

  it("stop intent is stored before dispatch and ack does not prove exit", () => {
    expect(RUNTIME_ACK_SEMANTICS.stop.ackMeans).toContain("does NOT prove supervisor exit");
    expect(RUNTIME_ACK_SEMANTICS.stop.ambiguityRule).toContain("BEFORE dispatch");
    expect(RUNTIME_ACK_SEMANTICS.stop.ambiguityRule).toContain("unknown-agent");
  });

  it("send_input ack is enqueue only; InputSent is the evidence", () => {
    expect(RUNTIME_ACK_SEMANTICS.send_input.ackMeans).toContain("enqueue only");
    expect(RUNTIME_ACK_SEMANTICS.send_input.evidenceOfSuccess).toContain("InputSent");
    expect(RUNTIME_ACK_SEMANTICS.send_input.evidenceOfSuccess).toContain("triggeringEventId");
  });

  it("an unacknowledged send_input becomes ambiguous and is never auto-replayed", () => {
    expect(RUNTIME_ACK_SEMANTICS.send_input.ambiguityRule).toContain(
      "NEVER automatically replayed",
    );
    expect(RUNTIME_ACK_SEMANTICS.send_input.ambiguityRule).toContain("recovery attention");
  });

  it("conditional interrupt must be inspected for all four outcomes", () => {
    for (const outcome of interruptOutcomeEnum) {
      expect(RUNTIME_ACK_SEMANTICS.conditional_interrupt.evidenceOfSuccess).toContain(outcome);
    }
    expect(RUNTIME_ACK_SEMANTICS.conditional_interrupt.ackMeans).toContain("insufficient");
  });

  it("cancel_queued_input is best effort with no positive evidence", () => {
    expect(RUNTIME_ACK_SEMANTICS.cancel_queued_input.ackMeans).toContain("best effort");
    expect(RUNTIME_ACK_SEMANTICS.cancel_queued_input.evidenceOfSuccess).toContain("none");
    expect(RUNTIME_ACK_SEMANTICS.cancel_queued_input.ambiguityRule).toContain("never authorizes");
  });
});

describe("reconnect, residual ambiguity and cleanup ordering", () => {
  it("processes current truth before buffered older signals", () => {
    expect(RECONNECT_ORDERING.rule).toContain("ActiveAgents");
    expect(RECONNECT_ORDERING.rule).toContain("BEFORE");
    expect(RECONNECT_ORDERING.bufferLoss).toContain("expected");
    expect(RECONNECT_ORDERING.consequence).toContain("no phase regression");
  });

  it("keeps a live-PID quota error nonterminal", () => {
    expect(RESIDUAL_AMBIGUITY_NOTE.livePidQuota).toContain("NONTERMINAL");
    expect(RESIDUAL_AMBIGUITY_NOTE.failureCause).toContain("unknown");
    expect(RESIDUAL_AMBIGUITY_NOTE.scope).toContain("SpawnFailed");
    expect(RESIDUAL_AMBIGUITY_NOTE.scope).toContain("exact protocol-v6");
  });

  it("rechecks transition/revision/cycle immediately before dispatch", () => {
    expect(CLEANUP_ORDERING.recheckBeforeDispatch).toContain("transition");
    expect(CLEANUP_ORDERING.recheckBeforeDispatch).toContain("revision");
    expect(CLEANUP_ORDERING.recheckBeforeDispatch).toContain("cycle");
  });

  it("orders stop before worktree, session and upload cleanup", () => {
    expect(CLEANUP_ORDERING.order).toContain("stop precedes");
    expect(CLEANUP_ORDERING.order).toContain("RemoveWorktree");
  });

  it("refuses identity-free cleanup against a reopened task", () => {
    expect(CLEANUP_ORDERING.identityRequired).toContain("reopened");
    expect(CLEANUP_ORDERING.identityRequired).toContain("refused");
  });
});

describe("AUTO_RESUME_EXCLUSIONS", () => {
  it("covers exactly the exclusion vocabulary", () => {
    expect(Object.keys(AUTO_RESUME_EXCLUSIONS).sort()).toEqual(
      [...autoResumeExclusionCodeEnum].sort(),
    );
  });

  it.each(autoResumeExclusionCodeEnum)("%s carries prose", (code) => {
    expect(AUTO_RESUME_EXCLUSIONS[code].summary.length).toBeGreaterThan(20);
  });

  it.each(autoResumeExclusionCodeEnum)("%s parses through its schema", (code) => {
    expect(autoResumeExclusionCodeSchema.parse(code)).toBe(code);
  });

  it("rejects an exclusion code outside the vocabulary", () => {
    expect(autoResumeExclusionCodeSchema.safeParse("task_running").success).toBe(false);
  });

  it("retains every exclusion the legacy resumeInterruptedAgents had", () => {
    expect(autoResumeExclusionCodeEnum).toEqual([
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
    ]);
  });

  it("keeps the graceful-shutdown fence distinct from the intentional-stop one", () => {
    // The two are separate `agents` columns and the live query tests them
    // separately; collapsing them is the bug this pair of codes exists to stop.
    expect(AUTO_RESUME_EXCLUSIONS.graceful_shutdown.summary).not.toEqual(
      AUTO_RESUME_EXCLUSIONS.intentional_stop.summary,
    );
    expect(AUTO_RESUME_EXCLUSIONS.graceful_shutdown.summary).toContain("shutdownRequestedAt");
  });
});

describe("isAutoResumeEligible", () => {
  const EXCLUSION_CASES = [
    ["task_paused", executeState({ pausedAt: FIXED_NOW, pausedBy: "user" }), resumableFacts()],
    ["intentional_stop", executeState(), resumableFacts({ intentionalStopAt: FIXED_NOW })],
    ["graceful_shutdown", executeState(), resumableFacts({ shutdownRequestedAt: FIXED_NOW })],
    ["dreaming", executeState(), resumableFacts({ isDreaming: true })],
    ["quota_or_window_blocked", executeState(), resumableFacts({ quotaBlocked: true })],
    ["repo_invalidated", executeState(), resumableFacts({ repoInvalidated: true })],
    ["nudge_loop_circuit_breaker", executeState(), resumableFacts({ nudgeLoopTripped: true })],
    ["no_resumable_session", executeState(), resumableFacts({ sessionId: null })],
    ["phase_not_resumable", closedState(), resumableFacts()],
    ["dormant_assessment", assessState({ assessMode: "dormant", mode: [] }), resumableFacts()],
    ["identity_mismatch", executeState(), resumableFacts({ currentExecutionGeneration: 4 })],
    ["task_closed", closedState(), resumableFacts()],
    [
      "task_abandoned",
      closedState({ outcome: "abandoned", closure: { outcome: "abandoned", cause: "user" } }),
      resumableFacts(),
    ],
  ] as const satisfies readonly (readonly [AutoResumeExclusionCode, TaskState, AutoResumeFacts])[];

  it("keeps a validator stopped through its paused target even when its own task is unpaused", () => {
    expect(isAutoResumeEligible(executeState(), resumableFacts({ executionPaused: true }))).toEqual(
      { eligible: false, exclusions: ["task_paused"] },
    );
  });

  it("a cleanly interrupted agent on a live task is eligible", () => {
    const result = isAutoResumeEligible(executeState(), resumableFacts());
    expect(result).toEqual({ eligible: true, exclusions: [] });
  });

  it.each(EXCLUSION_CASES)("reports %s", (code, state, facts) => {
    const result = isAutoResumeEligible(state, facts);
    expect(result.exclusions).toContain(code);
    expect(result.eligible).toBe(false);
  });

  it("every exclusion code has a case that produces it", () => {
    const produced = new Set(EXCLUSION_CASES.map(([code]) => code));
    for (const code of autoResumeExclusionCodeEnum) {
      expect(produced.has(code)).toBe(true);
    }
  });

  it("returns exclusions sorted", () => {
    const result = isAutoResumeEligible(
      closedState({ outcome: "abandoned", closure: { outcome: "abandoned", cause: "user" } }),
      resumableFacts({ intentionalStopAt: FIXED_NOW, isDreaming: true, quotaBlocked: true }),
    );
    expect(result.exclusions).toEqual([...result.exclusions].sort());
    expect(result.exclusions).toEqual([
      "dreaming",
      "intentional_stop",
      "phase_not_resumable",
      "quota_or_window_blocked",
      "task_abandoned",
      "task_closed",
    ]);
  });

  it("a closed task is never eligible, whatever the agent facts say", () => {
    expect(isAutoResumeEligible(closedState(), resumableFacts()).eligible).toBe(false);
  });

  it("an abandoned task is never eligible and reports both closure exclusions", () => {
    const result = isAutoResumeEligible(
      closedState({ outcome: "abandoned", closure: { outcome: "abandoned", cause: "user" } }),
      resumableFacts(),
    );
    expect(result.eligible).toBe(false);
    // The general phase fence AND both specific closure reasons — the check
    // reports every applicable reason, it does not pick the most specific one.
    expect(result.exclusions).toEqual(["phase_not_resumable", "task_abandoned", "task_closed"]);
  });

  it("resumes every live phase and rejects closed tasks", () => {
    for (const state of [baseState(), planState(), executeState(), assessState()]) {
      expect(isAutoResumeEligible(state, resumableFacts()).exclusions).not.toContain(
        "phase_not_resumable",
      );
    }
    expect(isAutoResumeEligible(closedState(), resumableFacts()).exclusions).toContain(
      "phase_not_resumable",
    );
  });

  it("a shutdown-marked agent is ineligible even with null intentionalStopAt/stopReason", () => {
    // The normal worker shutdown/dream flow stamps ONLY `shutdownRequestedAt`.
    // Substituting `stopReason` for it — a different column — reported this
    // agent as eligible and could respawn it mid-shutdown.
    const facts = resumableFacts({
      shutdownRequestedAt: FIXED_NOW,
      intentionalStopAt: null,
      stopReason: null,
    });
    const result = isAutoResumeEligible(executeState(), facts);
    expect(result.eligible).toBe(false);
    expect(result.exclusions).toEqual(["graceful_shutdown"]);
  });

  it("an agent with no provider session cannot be resumed — there is no transcript", () => {
    const result = isAutoResumeEligible(executeState(), resumableFacts({ sessionId: null }));
    expect(result.exclusions).toEqual(["no_resumable_session"]);
  });

  it("the nudge-loop circuit breaker blocks resumption on its own", () => {
    const result = isAutoResumeEligible(executeState(), resumableFacts({ nudgeLoopTripped: true }));
    expect(result.exclusions).toEqual(["nudge_loop_circuit_breaker"]);
  });

  it("an outside-window runtime blocks resumption just like exhausted quota", () => {
    const result = isAutoResumeEligible(
      executeState(),
      resumableFacts({ outsideRuntimeWindow: true }),
    );
    expect(result.exclusions).toEqual(["quota_or_window_blocked"]);
  });

  it("does not treat a quota_paused presentation badge as admission authority", () => {
    const result = isAutoResumeEligible(executeState({ mode: ["quota_paused"] }), resumableFacts());
    expect(result.exclusions).toEqual([]);
  });

  it("does not treat a dreaming presentation badge as admission authority", () => {
    const result = isAutoResumeEligible(executeState({ activity: ["dreaming"] }), resumableFacts());
    expect(result.exclusions).toEqual([]);
  });

  it("a stopReason with no timestamp still counts as an intentional stop", () => {
    const result = isAutoResumeEligible(executeState(), resumableFacts({ stopReason: "retired" }));
    expect(result.exclusions).toEqual(["intentional_stop"]);
  });

  it("a mismatched spawn incarnation is an identity mismatch", () => {
    const result = isAutoResumeEligible(
      executeState(),
      resumableFacts({ currentSpawnIncarnationId: INCARNATION_B }),
    );
    expect(result.exclusions).toEqual(["identity_mismatch"]);
  });

  it("a ONE-SIDED null incarnation is a mismatch — declining to resume beats double-spawning", () => {
    for (const facts of [
      resumableFacts({ storedSpawnIncarnationId: null }),
      resumableFacts({ currentSpawnIncarnationId: null }),
    ]) {
      const result = isAutoResumeEligible(executeState(), facts);
      expect(result.eligible).toBe(false);
      expect(result.exclusions).toEqual(["identity_mismatch"]);
    }
  });

  it("but two absent incarnations agree — there is nothing to disagree about", () => {
    const facts = resumableFacts({
      storedSpawnIncarnationId: null,
      currentSpawnIncarnationId: null,
    });
    expect(isAutoResumeEligible(executeState(), facts).eligible).toBe(true);
  });

  it("repo invalidation blocks resumption unconditionally — the marker IS the evidence", () => {
    // Reversal of an earlier judgement that excused an answer-deliverable task
    // ("it has no repo to invalidate"). The live query excludes
    // `errorType = 'execution_repo_invalidated'` for every task regardless of
    // deliverable, and this contract must never be laxer than the query it
    // replaces. Task configuration is no longer an input here at all.
    const facts = resumableFacts({ repoInvalidated: true });
    for (const state of [executeState(), planState()]) {
      const result = isAutoResumeEligible(state, facts);
      expect(result.eligible).toBe(false);
      expect(result.exclusions).toEqual(["repo_invalidated"]);
    }
  });

  it("takes no TaskStateContext — nothing left in it reads task configuration", () => {
    expect(isAutoResumeEligible).toHaveLength(2);
  });

  it("only returns codes from the frozen vocabulary", () => {
    for (const [, state, facts] of EXCLUSION_CASES) {
      for (const code of isAutoResumeEligible(state, facts).exclusions) {
        expect(autoResumeExclusionCodeEnum).toContain(code);
      }
    }
  });
});
