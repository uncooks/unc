/**
 * Command ingress identity.
 *
 * Two things are being pinned here. First, that every ingress declares where
 * its durable idempotency key comes from — a missing row is how a retried
 * delivery silently double-applies. Second, that the command registry and the
 * transition guards stay in bijection, so a guarded edge can never become
 * unreachable (or reachable through a command nobody declared).
 */
import { describe, expect, it } from "vitest";
import {
  COMMAND_IDENTITY_MATRIX,
  PAYLOAD_HASH_HEX_LENGTH,
  RUNTIME_SIGNAL_IDENTITY_NOTE,
  TASK_COMMAND_REGISTRY,
  classifyCommandReplay,
  commandIdSchema,
  commandIngressEnum,
  commandIngressSchema,
  commandReplayOutcomeEnum,
  commandScopeEnum,
  commandScopeSchema,
  payloadHashSchema,
  preTaskCommandReceiptSchema,
  runtimeSignalFencesSchema,
  taskCommandKindEnum,
  taskCommandSchema,
  type CommandIngress,
} from "@/lib/task-state/commands";
import { FIXED_NOW, TRANSITION_ULID } from "./fixtures/state";

/** Loose enough to build negative fixtures (wrong enum member, wrong type)
 *  without reaching for a banned `unknown`. */
type OverrideValue = string | number | null | Date;

const HASH_A = "a".repeat(PAYLOAD_HASH_HEX_LENGTH);
const HASH_B = "b".repeat(PAYLOAD_HASH_HEX_LENGTH);

function validCommand(overrides: Record<string, OverrideValue> = {}) {
  return {
    taskId: "task-1",
    commandId: "cmd-1",
    kind: "close_from_execute",
    ingress: "browser",
    expectedRevision: 4,
    payloadHash: HASH_A,
    ...overrides,
  };
}

function validReceipt(overrides: Record<string, OverrideValue> = {}) {
  return {
    scope: "provider",
    scopeId: "provider-1",
    commandId: "cmd-1",
    payloadHash: HASH_A,
    taskId: "task-1",
    createdAt: FIXED_NOW,
    ...overrides,
  };
}

describe("frozen vocabularies", () => {
  it("ingress vocabulary", () => {
    expect(commandIngressEnum).toEqual([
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
    ]);
  });

  it("scope vocabulary", () => {
    expect(commandScopeEnum).toEqual(["task", "project", "provider", "global"]);
  });

  it("replay outcome vocabulary", () => {
    expect(commandReplayOutcomeEnum).toEqual([
      "fresh",
      "recorded_replay",
      "payload_mismatch_rejected",
    ]);
  });

  it.each(commandIngressEnum)("ingress %s parses", (member) => {
    expect(commandIngressSchema.parse(member)).toBe(member);
  });

  it.each(commandScopeEnum)("scope %s parses", (member) => {
    expect(commandScopeSchema.parse(member)).toBe(member);
  });

  it.each([
    ["ingress", commandIngressSchema],
    ["scope", commandScopeSchema],
  ] as const)("%s rejects a value outside its vocabulary", (_name, schema) => {
    expect(schema.safeParse("carrier_pigeon").success).toBe(false);
  });
});

describe("COMMAND_IDENTITY_MATRIX", () => {
  it("covers exactly the ingress vocabulary", () => {
    expect(Object.keys(COMMAND_IDENTITY_MATRIX).sort()).toEqual([...commandIngressEnum].sort());
  });

  it.each(commandIngressEnum)("%s declares an id source, a scope and prose", (ingress) => {
    const rule = COMMAND_IDENTITY_MATRIX[ingress];
    expect(rule.idSource.length).toBeGreaterThan(10);
    expect(commandScopeEnum).toContain(rule.scope);
    expect(rule.notes.length).toBeGreaterThan(20);
  });

  it("every ingress requires an id — the kernel never invents one for a replay", () => {
    for (const ingress of commandIngressEnum) {
      expect(COMMAND_IDENTITY_MATRIX[ingress].required).toBe(true);
    }
  });

  it.each([
    ["browser", "task"],
    ["git_webhook", "provider"],
    ["integration", "provider"],
    ["slack", "provider"],
    ["mcp_agent", "task"],
    ["scheduler", "task"],
    ["effect_callback", "task"],
    ["runtime_signal", "task"],
    ["active_agents_reconcile", "task"],
  ] as const)("%s is scoped to %s", (ingress: CommandIngress, scope) => {
    expect(COMMAND_IDENTITY_MATRIX[ingress].scope).toBe(scope);
  });

  it("the git webhook row records the receipt before handling", () => {
    expect(COMMAND_IDENTITY_MATRIX.git_webhook.notes).toContain("BEFORE handling");
  });

  it("the runtime signal row keeps fences distinct from identity", () => {
    expect(COMMAND_IDENTITY_MATRIX.runtime_signal.idSource).toContain("signalId");
    expect(COMMAND_IDENTITY_MATRIX.runtime_signal.notes).toContain("SpawnFailed");
    expect(COMMAND_IDENTITY_MATRIX.runtime_signal.notes).toContain("no task status");
  });

  it("the ActiveAgents row makes repeated identical reconciliation a no-op", () => {
    expect(COMMAND_IDENTITY_MATRIX.active_agents_reconcile.notes).toContain("no-op");
  });
});

describe("TASK_COMMAND_REGISTRY", () => {
  it("covers exactly the command vocabulary", () => {
    expect(Object.keys(TASK_COMMAND_REGISTRY).sort()).toEqual([...taskCommandKindEnum].sort());
  });

  it.each(taskCommandKindEnum)("%s declares at least one permitted ingress", (kind) => {
    expect(TASK_COMMAND_REGISTRY[kind].ingress.length).toBeGreaterThan(0);
  });

  it.each(taskCommandKindEnum)("%s only names ingresses in the vocabulary", (kind) => {
    for (const ingress of TASK_COMMAND_REGISTRY[kind].ingress) {
      expect(commandIngressEnum).toContain(ingress);
    }
  });

  it.each(taskCommandKindEnum)("%s lists its ingresses without duplicates", (kind) => {
    const list = TASK_COMMAND_REGISTRY[kind].ingress;
    expect(new Set(list).size).toBe(list.length);
  });

  it("every command is card-affecting, because the card carries the revision", () => {
    for (const kind of taskCommandKindEnum) {
      expect(TASK_COMMAND_REGISTRY[kind].cardAffecting).toBe(true);
    }
  });

  it("pins the bounded same-phase composite command vocabulary", () => {
    const samePhase = taskCommandKindEnum.filter((k) => TASK_COMMAND_REGISTRY[k].samePhase);
    expect(samePhase).toEqual([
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
    ]);
  });

  it("reopen commands reject automated ingress except authenticated git success follow-up", () => {
    for (const kind of ["retry_error_from_plan", "reopen_followup_or_retry"] as const) {
      const ingress = TASK_COMMAND_REGISTRY[kind].ingress;
      expect(ingress).not.toContain("runtime_signal");
      expect(ingress).not.toContain("scheduler");
      expect(ingress).not.toContain("effect_callback");
      expect(ingress).toContain("browser");
    }
    expect(TASK_COMMAND_REGISTRY.retry_error_from_plan.ingress).not.toContain("git_webhook");
    expect(TASK_COMMAND_REGISTRY.reopen_followup_or_retry.ingress).toContain("git_webhook");
  });

  it("failing a setup task before start is a scheduler-only decision", () => {
    expect(TASK_COMMAND_REGISTRY.fail_before_start).toMatchObject({
      samePhase: false,
      ingress: ["scheduler"],
    });
  });

  it("dormancy parking is a scheduler-only decision", () => {
    expect(TASK_COMMAND_REGISTRY.park_dormant.ingress).toEqual(["scheduler"]);
  });

  it("only an agent may open a user question", () => {
    expect(TASK_COMMAND_REGISTRY.open_user_question.ingress).toEqual(["mcp_agent"]);
  });
});

describe("classifyCommandReplay", () => {
  it("no stored row is fresh", () => {
    expect(classifyCommandReplay(null, { payloadHash: HASH_A })).toBe("fresh");
  });

  it("a stored row with the same payload hash is a recorded replay", () => {
    expect(classifyCommandReplay({ payloadHash: HASH_A }, { payloadHash: HASH_A })).toBe(
      "recorded_replay",
    );
  });

  it("a stored row with a different payload hash is rejected, never returned", () => {
    expect(classifyCommandReplay({ payloadHash: HASH_A }, { payloadHash: HASH_B })).toBe(
      "payload_mismatch_rejected",
    );
  });

  it.each(commandReplayOutcomeEnum)("%s is a reachable outcome", (outcome) => {
    const reachable = [
      classifyCommandReplay(null, { payloadHash: HASH_A }),
      classifyCommandReplay({ payloadHash: HASH_A }, { payloadHash: HASH_A }),
      classifyCommandReplay({ payloadHash: HASH_A }, { payloadHash: HASH_B }),
    ];
    expect(reachable).toContain(outcome);
  });

  it("is total over every stored/incoming hash pairing", () => {
    for (const stored of [null, { payloadHash: HASH_A }, { payloadHash: HASH_B }]) {
      for (const incoming of [{ payloadHash: HASH_A }, { payloadHash: HASH_B }]) {
        expect(commandReplayOutcomeEnum).toContain(classifyCommandReplay(stored, incoming));
      }
    }
  });
});

describe("commandIdSchema and payloadHashSchema", () => {
  it.each([
    ["a client ULID", TRANSITION_ULID],
    ["a Slack event id", "Ev08K3M2QX"],
    ["a composite Slack tuple", "T01/C02/1712345678.000200/approve_plan"],
    ["a git delivery UUID", "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0"],
  ] as const)("accepts %s", (_name, id) => {
    expect(commandIdSchema.parse(id)).toBe(id);
  });

  it("rejects an empty command id", () => {
    expect(commandIdSchema.safeParse("").success).toBe(false);
  });

  it("rejects an absurdly long command id", () => {
    expect(commandIdSchema.safeParse("x".repeat(513)).success).toBe(false);
  });

  it("accepts a lowercase SHA-256 hex hash", () => {
    expect(payloadHashSchema.parse(HASH_A)).toBe(HASH_A);
  });

  it.each([
    ["uppercase hex", "A".repeat(64)],
    ["too short", "a".repeat(63)],
    ["too long", "a".repeat(65)],
    ["non-hex characters", "z".repeat(64)],
    ["empty", ""],
  ] as const)("rejects %s", (_name, value) => {
    expect(payloadHashSchema.safeParse(value).success).toBe(false);
  });
});

describe("taskCommandSchema", () => {
  it("accepts a well-formed post-creation command", () => {
    expect(taskCommandSchema.parse(validCommand())).toEqual(validCommand());
  });

  it("accepts a null expectedRevision — a reconciliation command has no expectation", () => {
    expect(
      taskCommandSchema.parse(validCommand({ expectedRevision: null })).expectedRevision,
    ).toBeNull();
  });

  it("is strict — an unmodelled key is rejected, not stripped", () => {
    expect(taskCommandSchema.safeParse(validCommand({ status: "running" })).success).toBe(false);
  });

  it.each([
    ["an unknown command kind", validCommand({ kind: "cancel_task" })],
    ["an unknown ingress", validCommand({ ingress: "carrier_pigeon" })],
    ["a zero expectedRevision", validCommand({ expectedRevision: 0 })],
    ["a fractional expectedRevision", validCommand({ expectedRevision: 2.5 })],
    ["an empty taskId", validCommand({ taskId: "" })],
    ["an empty commandId", validCommand({ commandId: "" })],
    ["a malformed payload hash", validCommand({ payloadHash: "nope" })],
  ] as const)("rejects %s", (_name, payload) => {
    expect(taskCommandSchema.safeParse(payload).success).toBe(false);
  });

  it.each(taskCommandKindEnum)("accepts kind %s", (kind) => {
    expect(taskCommandSchema.safeParse(validCommand({ kind })).success).toBe(true);
  });
});

describe("preTaskCommandReceiptSchema", () => {
  it("accepts a well-formed creation receipt", () => {
    expect(preTaskCommandReceiptSchema.parse(validReceipt())).toEqual(validReceipt());
  });

  it("is strict — an unmodelled key is rejected, not stripped", () => {
    expect(preTaskCommandReceiptSchema.safeParse(validReceipt({ projectId: "p1" })).success).toBe(
      false,
    );
  });

  it.each([
    ["an unknown scope", validReceipt({ scope: "workspace" })],
    ["an empty scopeId", validReceipt({ scopeId: "" })],
    ["a missing taskId", validReceipt({ taskId: "" })],
    ["an ISO string instead of a Date", validReceipt({ createdAt: FIXED_NOW.toISOString() })],
    ["a malformed payload hash", validReceipt({ payloadHash: HASH_A.toUpperCase() })],
  ] as const)("rejects %s", (_name, payload) => {
    expect(preTaskCommandReceiptSchema.safeParse(payload).success).toBe(false);
  });

  it.each(commandScopeEnum)("accepts scope %s", (scope) => {
    expect(preTaskCommandReceiptSchema.safeParse(validReceipt({ scope })).success).toBe(true);
  });

  it("carries the task id, so a duplicate create returns the recorded task", () => {
    const receipt = preTaskCommandReceiptSchema.parse(validReceipt());
    expect(receipt.taskId).toBe("task-1");
    expect(classifyCommandReplay(receipt, { payloadHash: HASH_A })).toBe("recorded_replay");
  });

  it("a create replayed with a different payload does not return the recorded task", () => {
    const receipt = preTaskCommandReceiptSchema.parse(validReceipt());
    expect(classifyCommandReplay(receipt, { payloadHash: HASH_B })).toBe(
      "payload_mismatch_rejected",
    );
  });
});

describe("runtime signal identity", () => {
  it("names signalId as the identity field", () => {
    expect(RUNTIME_SIGNAL_IDENTITY_NOTE.idField).toBe("signalId");
  });

  it("records that the runtime creates it once and preserves it through replay", () => {
    expect(RUNTIME_SIGNAL_IDENTITY_NOTE.createdBy).toContain("once");
    expect(RUNTIME_SIGNAL_IDENTITY_NOTE.preservedThrough).toContain("replay");
  });

  it("states that fences are not identity", () => {
    expect(RUNTIME_SIGNAL_IDENTITY_NOTE.fencesAreNotIdentity).toContain("executionGeneration");
    expect(RUNTIME_SIGNAL_IDENTITY_NOTE.fencesAreNotIdentity).toContain("spawnIncarnationId");
    expect(RUNTIME_SIGNAL_IDENTITY_NOTE.fencesAreNotIdentity).toContain("turnEpoch");
  });

  it("names SpawnFailed among the variants gaining the field", () => {
    expect(RUNTIME_SIGNAL_IDENTITY_NOTE.variantsGainingIdInWave1).toContain("SpawnFailed");
  });

  it("keeps task status out of the Rust runtime", () => {
    expect(RUNTIME_SIGNAL_IDENTITY_NOTE.rustReceivesNoTaskStatus).toBe(true);
  });

  it("accepts a fence bundle with only the always-present generation", () => {
    expect(runtimeSignalFencesSchema.parse({ executionGeneration: 0 })).toEqual({
      executionGeneration: 0,
    });
  });

  it("accepts a full fence bundle", () => {
    const fences = {
      executionGeneration: 7,
      spawnIncarnationId: "0f1e2d3c-4b5a-4978-8796-a5b4c3d2e1f0",
      turnEpoch: 3,
    };
    expect(runtimeSignalFencesSchema.parse(fences)).toEqual(fences);
  });

  it.each([
    ["a negative generation", { executionGeneration: -1 }],
    ["a non-UUID incarnation", { executionGeneration: 1, spawnIncarnationId: "nope" }],
    ["a negative turn epoch", { executionGeneration: 1, turnEpoch: -1 }],
    ["a signalId smuggled in as a fence", { executionGeneration: 1, signalId: "s1" }],
  ] as const)("rejects %s", (_name, payload) => {
    expect(runtimeSignalFencesSchema.safeParse(payload).success).toBe(false);
  });
});
