import { describe, expect, it } from "vitest";
import {
  CLOSURE_CAUSES,
  abandonedClosureCauseEnum,
  assessModeEnum,
  assessModeSchema,
  errorClosureCauseEnum,
  isClosureCauseFor,
  planGateEnum,
  planGateSchema,
  successClosureCauseEnum,
  taskClosureSchema,
  taskOutcomeEnum,
  taskOutcomeSchema,
  taskPhaseEnum,
  taskPhaseSchema,
  taskStateHealthEnum,
  taskStateHealthSchema,
  type TaskOutcome,
} from "@/lib/task-state/axes";
import { type JsonValue } from "@/lib/json-value";
import { taskCreationPolicy } from "@/lib/task-policy";
import {
  fromTaskStateJson,
  taskStateContextSchema,
  taskStateJsonSchema,
  taskStateSchema,
  toTaskStateJson,
  type TaskState,
} from "@/lib/task-state/state";
import {
  assessState,
  baseState,
  closedState,
  executeState,
  planState,
  TRANSITION_ULID,
  FIXED_NOW,
} from "./fixtures/state";
import {
  TASK_STATE_INVARIANT_RULES,
  TaskStateInvariantError,
  assertTaskStateValid,
  checkTaskStateEntityInvariants,
  checkTaskStateInvariants,
  checkTaskStateStructuralInvariants,
  taskStateViolationCodeEnum,
  type TaskStateEntityInvariantInput,
  type TaskStateViolationCode,
} from "@/lib/task-state/invariants";
import {
  codeValidationCoversArtifact,
  codeValidationTopologyIsEligible,
} from "@/lib/task-state/validation-freshness";

describe("axes", () => {
  /**
   * Scalar axes of the frozen composite task-state contract.
   *
   * These tests exist to make the vocabulary itself hard to change by accident:
   * every literal is pinned, every enum member round-trips through its schema,
   * and the closure discriminated union is proven to reject a cause borrowed from
   * another outcome.
   */

  describe("frozen literals", () => {
    it("phase vocabulary", () => {
      expect(taskPhaseEnum).toEqual(["setup", "plan", "execute", "assess", "closed"]);
    });

    it("outcome vocabulary", () => {
      expect(taskOutcomeEnum).toEqual(["success", "abandoned", "error"]);
    });

    it("plan gate vocabulary", () => {
      expect(planGateEnum).toEqual([
        "none",
        "authoring",
        "validating",
        "awaiting_user",
        "awaiting_goalie",
        "approved_release_pending",
      ]);
    });

    it("assess mode vocabulary", () => {
      expect(assessModeEnum).toEqual(["none", "deliverable", "dormant"]);
    });

    it("health vocabulary", () => {
      expect(taskStateHealthEnum).toEqual(["healthy", "degraded"]);
    });

    it("success closure causes", () => {
      expect(successClosureCauseEnum).toEqual([
        "user",
        "agent",
        "pr_merged",
        "conversation",
        "goal",
        "periodic",
        "other",
        "unknown",
      ]);
    });

    it("abandoned closure causes", () => {
      expect(abandonedClosureCauseEnum).toEqual([
        "user",
        "agent",
        "pr_closed",
        "goal_cascade",
        "retention",
        "other",
        "unknown",
      ]);
    });

    it("error closure causes", () => {
      expect(errorClosureCauseEnum).toEqual([
        "agent_exit",
        "plan_validation",
        "code_validation",
        "runtime",
        "external",
        "other",
        "unknown",
      ]);
    });
  });

  describe("every enum member parses through its schema", () => {
    it.each(taskPhaseEnum)("phase %s", (member) => {
      expect(taskPhaseSchema.parse(member)).toBe(member);
    });

    it.each(taskOutcomeEnum)("outcome %s", (member) => {
      expect(taskOutcomeSchema.parse(member)).toBe(member);
    });

    it.each(planGateEnum)("planGate %s", (member) => {
      expect(planGateSchema.parse(member)).toBe(member);
    });

    it.each(assessModeEnum)("assessMode %s", (member) => {
      expect(assessModeSchema.parse(member)).toBe(member);
    });

    it.each(taskStateHealthEnum)("health %s", (member) => {
      expect(taskStateHealthSchema.parse(member)).toBe(member);
    });
  });

  describe("unknown members are rejected", () => {
    it.each([
      ["phase", taskPhaseSchema],
      ["outcome", taskOutcomeSchema],
      ["planGate", planGateSchema],
      ["assessMode", assessModeSchema],
      ["health", taskStateHealthSchema],
    ] as const)("%s rejects a value outside its vocabulary", (_name, schema) => {
      expect(schema.safeParse("running").success).toBe(false);
    });
  });

  describe("CLOSURE_CAUSES", () => {
    it.each(taskOutcomeEnum)("%s has a non-empty cause list", (outcome) => {
      expect(CLOSURE_CAUSES[outcome].length).toBeGreaterThan(0);
    });

    it("covers exactly the three outcomes", () => {
      expect(Object.keys(CLOSURE_CAUSES).sort()).toEqual([...taskOutcomeEnum].sort());
    });

    it("every outcome offers an `unknown` fallback for the backfill", () => {
      for (const outcome of taskOutcomeEnum) {
        expect((CLOSURE_CAUSES[outcome] as readonly string[]).includes("unknown")).toBe(true);
      }
    });
  });

  describe("isClosureCauseFor", () => {
    it.each([
      ["success", "pr_merged", true],
      ["success", "pr_closed", false],
      ["abandoned", "pr_closed", true],
      ["abandoned", "pr_merged", false],
      ["error", "runtime", true],
      ["error", "retention", false],
      ["error", "not_a_cause", false],
    ] as const)("%s/%s -> %s", (outcome: TaskOutcome, cause: string, expected: boolean) => {
      expect(isClosureCauseFor(outcome, cause)).toBe(expected);
    });
  });

  describe("taskClosureSchema", () => {
    it.each(successClosureCauseEnum)("accepts success/%s", (cause) => {
      expect(taskClosureSchema.parse({ outcome: "success", cause })).toEqual({
        outcome: "success",
        cause,
      });
    });

    it.each(abandonedClosureCauseEnum)("accepts abandoned/%s", (cause) => {
      expect(taskClosureSchema.parse({ outcome: "abandoned", cause })).toEqual({
        outcome: "abandoned",
        cause,
      });
    });

    it.each(errorClosureCauseEnum)("accepts error/%s", (cause) => {
      expect(taskClosureSchema.parse({ outcome: "error", cause })).toEqual({
        outcome: "error",
        cause,
      });
    });

    it.each([
      ["success", "runtime"],
      ["success", "goal_cascade"],
      ["abandoned", "pr_merged"],
      ["abandoned", "agent_exit"],
      ["error", "periodic"],
      ["error", "pr_closed"],
    ] as const)("rejects %s borrowing the %s cause", (outcome, cause) => {
      expect(taskClosureSchema.safeParse({ outcome, cause }).success).toBe(false);
    });

    it("rejects an unknown outcome discriminator", () => {
      expect(taskClosureSchema.safeParse({ outcome: "cancelled", cause: "user" }).success).toBe(
        false,
      );
    });

    it("is strict — an extra key is rejected rather than stripped", () => {
      expect(
        taskClosureSchema.safeParse({ outcome: "success", cause: "user", note: "hi" }).success,
      ).toBe(false);
    });
  });
});

describe("state", () => {
  /**
   * The composite state object and its two transport variants.
   *
   * The `Date`-bearing and plain-JSON shapes are deliberately NOT
   * interchangeable: mixing them is the failure mode where a surface declares one
   * contract and `JSON.stringify` ships the other. These tests pin that they
   * reject each other's payloads, and that the conversion pair is lossless.
   */

  const CANONICAL_STATES = [
    ["setup", baseState()],
    ["plan", planState({ currentPlanId: "plan-1" })],
    ["execute", executeState({ activity: ["working"], mode: ["followup"] })],
    [
      "assess/deliverable",
      assessState({
        attention: ["deliverable_review"],
        deliverableReviewOwner: { kind: "pr_artifact", id: "pr-1" },
      }),
    ],
    ["assess/dormant", assessState({ assessMode: "dormant", mode: [] })],
    ["closed/success", closedState()],
    [
      "closed/error",
      closedState({
        outcome: "error",
        closure: { outcome: "error", cause: "runtime" },
        attention: ["recovery"],
        pendingRuntimeInputEffectIds: ["eff-1"],
      }),
    ],
    ["degraded", executeState({ health: "degraded", attention: ["recovery"] })],
  ] as const satisfies readonly (readonly [string, TaskState])[];

  describe("taskStateSchema", () => {
    it.each(CANONICAL_STATES)("accepts the %s snapshot", (_name, state) => {
      expect(taskStateSchema.parse(state)).toEqual(state);
    });

    it("is strict — an unmodelled key is rejected, not stripped", () => {
      expect(taskStateSchema.safeParse({ ...baseState(), status: "running" }).success).toBe(false);
    });

    it("rejects revision 0", () => {
      expect(taskStateSchema.safeParse(baseState({ revision: 0 })).success).toBe(false);
    });

    it("rejects cycle 0", () => {
      expect(taskStateSchema.safeParse(baseState({ cycle: 0 })).success).toBe(false);
    });

    it("rejects a non-integer revision", () => {
      expect(taskStateSchema.safeParse(baseState({ revision: 1.5 })).success).toBe(false);
    });

    it("rejects a transitionId that is not a ULID", () => {
      expect(taskStateSchema.safeParse(baseState({ transitionId: "not-a-ulid" })).success).toBe(
        false,
      );
    });

    it("accepts a well-formed ULID transitionId", () => {
      expect(taskStateSchema.parse(baseState()).transitionId).toBe(TRANSITION_ULID);
    });

    it("rejects a non-canonical attention array", () => {
      expect(
        taskStateSchema.safeParse(executeState({ attention: ["recovery", "user_question"] }))
          .success,
      ).toBe(false);
    });

    it("rejects a non-canonical pendingUserQuestionIds list", () => {
      expect(
        taskStateSchema.safeParse(executeState({ pendingUserQuestionIds: ["q2", "q1"] })).success,
      ).toBe(false);
    });

    it("rejects an unknown phase literal", () => {
      expect(taskStateSchema.safeParse(baseState({ phase: "running" as never })).success).toBe(
        false,
      );
    });

    it("rejects a closure whose cause belongs to another outcome", () => {
      expect(
        taskStateSchema.safeParse(
          closedState({ closure: { outcome: "success", cause: "runtime" } as never }),
        ).success,
      ).toBe(false);
    });
  });

  describe("taskStateContextSchema", () => {
    it("accepts canonical task policy and consumer axes", () => {
      const policy = taskCreationPolicy({ product: "code", directGoalChild: true });
      expect(policy).toEqual({ deliveryCode: "required", resultRequirement: "required" });
      const ctx = { kind: "goal", deliveryCode: policy.deliveryCode, origin: "channel" } as const;
      expect(taskStateContextSchema.parse(ctx)).toEqual(ctx);
    });

    it.each([
      [{ kind: "wat", deliveryCode: "required", origin: "ui" }],
      [{ kind: "regular", lifecycle: "eternal", deliveryCode: "required", origin: "ui" }],
      [{ kind: "regular", deliveryCode: "sometimes", origin: "ui" }],
      [{ kind: "regular", deliveryCode: "required", origin: "sms" }],
    ] as const)("rejects %j", (ctx) => {
      expect(taskStateContextSchema.safeParse(ctx as never).success).toBe(false);
    });

    it("is strict", () => {
      expect(
        taskStateContextSchema.safeParse({
          kind: "regular",
          deliveryCode: "required",
          origin: "ui",
          status: "running",
        }).success,
      ).toBe(false);
    });
  });

  describe("JSON variant round-trip", () => {
    it.each(CANONICAL_STATES)(
      "%s survives toTaskStateJson -> fromTaskStateJson",
      (_name, state) => {
        expect(fromTaskStateJson(toTaskStateJson(state))).toEqual(state);
      },
    );

    it.each(CANONICAL_STATES)("%s serializes its timestamps as ISO-8601", (_name, state) => {
      const json = toTaskStateJson(state);
      expect(json.phaseChangedAt).toBe(state.phaseChangedAt.toISOString());
      expect(json.finishedAt).toBe(
        state.finishedAt === null ? null : state.finishedAt.toISOString(),
      );
    });

    it.each(CANONICAL_STATES)("%s parses through taskStateJsonSchema", (_name, state) => {
      const json = toTaskStateJson(state);
      expect(taskStateJsonSchema.parse(json)).toEqual(json);
    });

    it("survives an actual JSON.stringify/parse trip", () => {
      const state = closedState({ pendingUserQuestionIds: ["q1", "q2"] });
      const wire = JSON.parse(JSON.stringify(toTaskStateJson(state))) as JsonValue;
      expect(fromTaskStateJson(taskStateJsonSchema.parse(wire))).toEqual(state);
    });
  });

  describe("the two variants reject each other's payloads", () => {
    it("taskStateSchema rejects a plain-JSON frame with string dates", () => {
      const json = toTaskStateJson(closedState());
      expect(taskStateSchema.safeParse(json).success).toBe(false);
    });

    it("taskStateJsonSchema accepts that same plain-JSON frame", () => {
      const json = toTaskStateJson(closedState());
      expect(taskStateJsonSchema.safeParse(json).success).toBe(true);
    });

    it("taskStateJsonSchema rejects a Date-bearing snapshot", () => {
      expect(taskStateJsonSchema.safeParse(closedState()).success).toBe(false);
    });

    it("taskStateSchema accepts that same Date-bearing snapshot", () => {
      expect(taskStateSchema.safeParse(closedState()).success).toBe(true);
    });

    it("taskStateJsonSchema rejects a non-ISO date string", () => {
      const json = { ...toTaskStateJson(baseState()), phaseChangedAt: "2026-01-01" };
      expect(taskStateJsonSchema.safeParse(json).success).toBe(false);
    });
  });
});

describe("invariants", () => {
  function codes(state: TaskState): TaskStateViolationCode[] {
    return checkTaskStateInvariants(state).map((violation) => violation.code);
  }

  const INVALID: Record<TaskStateViolationCode, TaskState> = {
    outcome_requires_closed: baseState({ outcome: "success" }),
    closed_requires_outcome: closedState({ outcome: null, closure: null }),
    closed_requires_cause_matching_outcome: closedState({
      closure: { outcome: "error", cause: "runtime" },
    }),
    plan_gate_only_in_plan: assessState({ planGate: "authoring" }),
    plan_requires_plan_gate: planState({ planGate: "none" }),
    assess_mode_only_in_assess: planState({ assessMode: "deliverable" }),
    assess_requires_mode: assessState({ assessMode: "none" }),
    setup_forbids_gates: baseState({ planGate: "authoring" }),
    execute_forbids_gates: executeState({ assessMode: "deliverable" }),
    closed_forbids_gates: closedState({ planGate: "authoring" }),
    finished_at_requires_closed: executeState({ finishedAt: FIXED_NOW }),
    closed_requires_finished_at: closedState({ finishedAt: null }),
    unknown_closure_cause_forbidden: closedState({
      closure: { outcome: "success", cause: "unknown" },
    }),
    cycle_must_be_positive: baseState({ cycle: 0 }),
    revision_must_be_positive: baseState({ revision: 0 }),
    closed_forbids_live_activity: closedState({ activity: ["working"] }),
    approved_release_requires_plan_ref: planState({
      planGate: "approved_release_pending",
      currentPlanId: null,
    }),
    attention_ref_missing: executeState({ attention: ["user_question"] }),
    activity_ref_missing: executeState({
      activity: ["plan_validation"],
      activePlanValidationRoundId: null,
    }),
    array_not_canonical: executeState({ mode: ["followup", "quota_paused"] }),
    id_list_not_canonical: executeState({ pendingUserQuestionIds: ["q2", "q1"] }),
  };

  describe("task-state invariant registry", () => {
    it("has one rule and one failing example for every code", () => {
      expect(Object.keys(TASK_STATE_INVARIANT_RULES).sort()).toEqual(
        [...taskStateViolationCodeEnum].sort(),
      );
      for (const code of taskStateViolationCodeEnum) expect(codes(INVALID[code])).toContain(code);
    });

    it("accepts a quiet state", () => {
      expect(checkTaskStateInvariants(baseState())).toEqual([]);
      expect(() => {
        assertTaskStateValid(baseState());
      }).not.toThrow();
    });

    it("throws the typed error with structural findings", () => {
      expect(() => {
        assertTaskStateValid(INVALID.closed_forbids_live_activity);
      }).toThrow(TaskStateInvariantError);
    });
  });

  describe("schema-local invariant split", () => {
    it("the stored checker accepts the 13-field projection without entity defaults", () => {
      const state = planState();
      expect(
        checkTaskStateStructuralInvariants({
          revision: state.revision,
          cycle: state.cycle,
          phase: state.phase,
          outcome: state.outcome,
          closure: state.closure,
          planGate: state.planGate,
          assessMode: state.assessMode,
          finishedAt: state.finishedAt,
        }),
      ).toEqual([]);
    });

    it("the entity checker owns live members, references, and canonical arrays", () => {
      const state: TaskStateEntityInvariantInput = executeState({
        attention: ["user_question"],
        activity: ["code_validation"],
        pendingUserQuestionIds: [],
        activeResultValidationRoundId: null,
      });
      expect(checkTaskStateEntityInvariants(state).map((violation) => violation.code)).toEqual([
        "attention_ref_missing",
        "activity_ref_missing",
      ]);
    });

    it("requires an exact review owner for deliverable review attention", () => {
      expect(
        checkTaskStateEntityInvariants(
          assessState({ attention: ["deliverable_review"], deliverableReviewOwner: null }),
        ).map((violation) => violation.code),
      ).toContain("attention_ref_missing");
    });
  });
});

describe("validation-freshness", () => {
  const host = { executionRepo: { readOnly: false } };
  const advisory = { executionRepo: { readOnly: true } };

  describe("code validation freshness", () => {
    it("is anchored only to code-producing artifacts, not later PR metadata", () => {
      const commitAt = new Date("2026-08-18T01:00:00Z");
      const validationAt = new Date("2026-08-18T01:01:00Z");
      const laterPrMetadataAt = new Date("2026-08-18T01:02:00Z");

      expect(codeValidationCoversArtifact(validationAt, commitAt)).toBe(true);
      // The PR timestamp is intentionally not an input to the shared predicate.
      expect(laterPrMetadataAt > validationAt).toBe(true);
    });

    it.each([
      ["coordinator is advisory", advisory, host, 1, true, false],
      ["validator is advisory", host, advisory, 1, true, false],
      ["coordinator is absent", null, host, 1, true, false],
      ["validator is absent", host, null, 1, true, false],
      ["validator topology is ambiguous", host, host, 2, false, false],
      ["coordinator and one validator are writable", host, host, 1, true, true],
      ["multiple roles use the configured default", host, host, 2, true, true],
      [
        "legacy host snapshots are absent",
        { executionRepo: null },
        { executionRepo: null },
        1,
        true,
        true,
      ],
    ] as const)(
      "marks code validation eligibility when %s",
      (_name, coordinator, validator, roleCount, hasDefault, eligible) => {
        expect(
          codeValidationTopologyIsEligible({
            coordinator,
            validatorTopology: {
              eligibleRoles: Array.from({ length: roleCount }, (_, index) => ({
                id: String(index),
              })),
              defaultRole: hasDefault ? { id: "0" } : null,
            },
            validator,
          }),
        ).toBe(eligible);
      },
    );
  });
});
