import { describe, expect, it } from "vitest";
import {
  activityArraySchema,
  activityOrder,
  attentionArraySchema,
  attentionOrder,
  canonicalIdListSchema,
  canonicalizeActivity,
  canonicalizeAttention,
  canonicalizeIdList,
  canonicalizeMode,
  canonicalizeSet,
  isCanonical,
  isCanonicalIdList,
  modeArraySchema,
  modeOrder,
} from "@/lib/task-state/sets";
import {
  EXTERNAL_SURFACES,
  EXTERNAL_SURFACE_MATRIX,
  formatTaskStateForMcp,
  matchesTaskStateFilter,
  mcpTaskStateSchema,
  toMcpTaskState,
  trpcTaskStateSchema,
} from "@/lib/task-state/external";
import {
  taskAvailableActionSchema,
  taskPresentationSchema,
  toTaskPresentation,
} from "@/lib/task-state/presentation-dto";
import { type TaskStateDto } from "@/lib/task-state/dto";
import { baseState } from "./fixtures/state";
import {
  EffectIntentValidationError,
  validateEffectIntent,
  type TaskEffectIntent,
} from "@/server/task-state/effects/intents";

describe("sets", () => {
  /**
   * Canonically ordered set axes.
   *
   * The whole point of these axes is that two producers on different machines
   * serialize the same logical set identically. That only holds if (a) exactly
   * one function decides the order and (b) the wire schemas REJECT rather than
   * repair a non-canonical array — otherwise a producer that skipped the
   * canonicalizer is silently tolerated and the byte-identity claim is false.
   */

  describe("frozen vocabularies and their order", () => {
    it("attention order", () => {
      expect(attentionOrder).toEqual([
        "user_question",
        "finding_decision",
        "deliverable_review",
        "recovery",
      ]);
    });

    it("activity order", () => {
      expect(activityOrder).toEqual([
        "working",
        "dreaming",
        "plan_validation",
        "code_validation",
        "ci",
      ]);
    });

    it("mode order", () => {
      expect(modeOrder).toEqual(["quota_paused", "followup"]);
    });
  });

  describe("canonicalizeSet", () => {
    it.each([
      [
        ["recovery", "user_question"],
        ["user_question", "recovery"],
      ],
      [["user_question", "user_question"], ["user_question"]],
      [
        ["recovery", "deliverable_review", "user_question"],
        ["user_question", "deliverable_review", "recovery"],
      ],
      [[], []],
    ] as const)("%j -> %j", (input, expected) => {
      expect(canonicalizeSet(attentionOrder, input)).toEqual(expected);
    });

    it("is idempotent for every attention subset", () => {
      for (const member of attentionOrder) {
        const once = canonicalizeAttention([member, member]);
        expect(canonicalizeAttention(once)).toEqual(once);
      }
    });

    it("drops a value outside the closed vocabulary", () => {
      expect(canonicalizeAttention(["user_question", "not_a_member" as never])).toEqual([
        "user_question",
      ]);
    });

    it("orders activity by vocabulary index, not by insertion", () => {
      expect(canonicalizeActivity(["ci", "working", "code_validation", "dreaming"])).toEqual([
        "working",
        "dreaming",
        "code_validation",
        "ci",
      ]);
    });

    it("orders mode by vocabulary index, not by insertion", () => {
      expect(canonicalizeMode(["conversation" as never, "quota_paused", "followup"])).toEqual([
        "quota_paused",
        "followup",
      ]);
    });
  });

  describe("canonicalizeIdList", () => {
    it.each([
      [
        ["b", "a"],
        ["a", "b"],
      ],
      [
        ["a", "a", "b"],
        ["a", "b"],
      ],
      [
        ["01JB", "01JA"],
        ["01JA", "01JB"],
      ],
      [[], []],
    ] as const)("%j -> %j", (input, expected) => {
      expect(canonicalizeIdList(input)).toEqual(expected);
    });

    it("is idempotent", () => {
      const once = canonicalizeIdList(["q3", "q1", "q2", "q1"]);
      expect(canonicalizeIdList(once)).toEqual(once);
    });
  });

  describe("isCanonical / isCanonicalIdList", () => {
    it.each([
      [["user_question", "recovery"], true],
      [["recovery", "user_question"], false],
      [["user_question", "user_question"], false],
      [[], true],
    ] as const)("attention %j -> %s", (values, expected) => {
      expect(isCanonical(attentionOrder, values)).toBe(expected);
    });

    it.each([
      [["a", "b"], true],
      [["b", "a"], false],
      [["a", "a"], false],
      [[], true],
    ] as const)("id list %j -> %s", (values, expected) => {
      expect(isCanonicalIdList(values)).toBe(expected);
    });
  });

  describe("wire schemas enforce canonical form rather than repairing it", () => {
    it.each([
      ["attention", attentionArraySchema, ["user_question", "recovery"]],
      ["activity", activityArraySchema, ["working", "ci"]],
      ["mode", modeArraySchema, ["quota_paused", "followup"]],
    ] as const)("%s accepts a canonical array unchanged", (_name, schema, values) => {
      const parsed = schema.parse(values);
      expect(parsed).toEqual(values);
    });

    it.each([
      ["attention", attentionArraySchema, ["recovery", "user_question"]],
      ["activity", activityArraySchema, ["ci", "working"]],
      ["mode", modeArraySchema, ["conversation", "quota_paused"]],
    ] as const)("%s rejects a wrongly ordered array", (_name, schema, values) => {
      expect(schema.safeParse(values).success).toBe(false);
    });

    it.each([
      ["attention", attentionArraySchema, ["user_question", "user_question"]],
      ["activity", activityArraySchema, ["working", "working"]],
      ["mode", modeArraySchema, ["quota_paused", "quota_paused"]],
    ] as const)("%s rejects duplicates", (_name, schema, values) => {
      expect(schema.safeParse(values).success).toBe(false);
    });

    it.each([
      ["attention", attentionArraySchema],
      ["activity", activityArraySchema],
      ["mode", modeArraySchema],
    ] as const)("%s rejects a member outside its vocabulary", (_name, schema) => {
      expect(schema.safeParse(["running"] as never).success).toBe(false);
    });

    it("canonicalIdListSchema accepts an ascending deduplicated list", () => {
      expect(canonicalIdListSchema.parse(["a", "b", "c"])).toEqual(["a", "b", "c"]);
    });

    it.each([[["b", "a"]], [["a", "a"]], [[""]]] as const)(
      "canonicalIdListSchema rejects %j",
      (values) => {
        expect(canonicalIdListSchema.safeParse(values).success).toBe(false);
      },
    );

    it("a rejected array is never silently reordered on the way through", () => {
      const result = attentionArraySchema.safeParse(["recovery", "user_question"]);
      expect(result.success).toBe(false);
      // and the canonicalizer — the one place ordering is decided — would have fixed it
      expect(canonicalizeAttention(["recovery", "user_question"])).toEqual([
        "user_question",
        "recovery",
      ]);
    });
  });
});

describe("external", () => {
  function dto(): TaskStateDto {
    return {
      ...baseState(),
      availableActions: [
        { kind: "start_task", expectedRevision: 1, ownerKind: "task", ownerId: null },
        { kind: "abandon", expectedRevision: 1, ownerKind: "task", ownerId: null },
      ],
    };
  }

  describe("minimal task presentation", () => {
    it("strips lifecycle admission and owner projection fields", () => {
      const presentation = toTaskPresentation(dto());
      expect(taskPresentationSchema.parse(presentation)).toEqual(presentation);
      expect(Object.keys(presentation).sort()).toEqual(
        [
          "activity",
          "assessMode",
          "attention",
          "availableActions",
          "closure",
          "cycle",
          "finishedAt",
          "health",
          "mode",
          "outcome",
          "pausedAt",
          "pausedBy",
          "phase",
          "phaseChangedAt",
          "planGate",
        ].sort(),
      );
      expect(presentation.availableActions[0]).toEqual({
        kind: "start_task",
        ownerKind: "task",
        ownerId: null,
      });
      expect(presentation.pausedAt).toBeNull();
      expect(presentation.pausedBy).toBeNull();
      expect(presentation).not.toHaveProperty("revision");
      expect(presentation).not.toHaveProperty("currentPlanId");
    });

    it("requires category-correct exact action owners", () => {
      expect(
        taskAvailableActionSchema.safeParse({
          kind: "approve_plan",
          ownerKind: "plan",
          ownerId: "plan_1",
        }).success,
      ).toBe(true);
      expect(
        taskAvailableActionSchema.safeParse({
          kind: "approve_plan",
          ownerKind: "task",
          ownerId: null,
        }).success,
      ).toBe(false);
      expect(
        taskAvailableActionSchema.safeParse({
          kind: "approve_plan",
          ownerKind: "plan",
          ownerId: "plan_1",
          expectedRevision: 1,
        }).success,
      ).toBe(false);
    });
  });

  describe("external task state", () => {
    it("uses Dates for tRPC", () => {
      expect(trpcTaskStateSchema.parse(toTaskPresentation(dto())).phaseChangedAt).toBeInstanceOf(
        Date,
      );
    });

    it("keeps MCP structured and text projections minimal", () => {
      const state = baseState();
      const structured = toMcpTaskState(state);
      expect(mcpTaskStateSchema.parse(structured)).toEqual(structured);
      expect(structured).not.toHaveProperty("revision");
      expect(formatTaskStateForMcp(state)).toBe(
        ["phase: setup", "cycle: 1", "attention: none", "activity: none", "mode: none"].join("\n"),
      );
    });

    it("matches the client-side multi-axis filter", () => {
      expect(matchesTaskStateFilter(baseState(), { phase: ["setup"], outcome: [null] })).toBe(true);
      expect(matchesTaskStateFilter(baseState(), { phase: ["execute"] })).toBe(false);
    });

    it("lists every supported transport", () => {
      expect(Object.keys(EXTERNAL_SURFACE_MATRIX).sort()).toEqual([...EXTERNAL_SURFACES].sort());
    });
  });
});

describe("effect-intents", () => {
  const owner = {
    runtimeId: "runtime-1",
    agentId: "42",
    executionGeneration: 2,
    spawnIncarnationId: "8f0c2a4e-1b7d-4e3a-9c5f-2d6b8a1e4f70",
  };

  const startIntents: TaskEffectIntent[] = [
    {
      kind: "runtime_wake",
      target: "42",
      payload: { reason: "approved plan release", restartBudget: "none" },
      runtimeOwner: owner,
    },
    {
      kind: "runtime_spawn",
      target: "42",
      payload: { requestId: "spawn-request-1", restartBudget: "none" },
      runtimeOwner: owner,
    },
  ];

  describe("start effect turn epoch", () => {
    it.each(startIntents)("accepts $kind without a turn epoch", (intent) => {
      expect(validateEffectIntent(intent).runtimeOwner).toEqual(owner);
    });

    it.each(startIntents)("rejects $kind carrying a turn epoch", (intent) => {
      const withEpoch = {
        ...intent,
        runtimeOwner: { ...owner, turnEpoch: 1 },
      } as TaskEffectIntent;
      expect(() => validateEffectIntent(withEpoch)).toThrow(EffectIntentValidationError);
      expect(() => validateEffectIntent(withEpoch)).toThrow(/must not carry a turn epoch/);
    });
  });
});

describe("PAT-host legacy stop intents", () => {
  const owner = { runtimeId: "runtime", agentId: "42", executionGeneration: 0 };
  it("accepts generation-zero PAT retirement with an omitted incarnation", () => {
    expect(
      validateEffectIntent({
        kind: "runtime_stop",
        target: "42",
        payload: { reason: "PAT host retirement", patHostRetirement: true },
        runtimeOwner: owner,
      }).runtimeOwner,
    ).toEqual(owner);
  });
  it("requires an exact incarnation for ordinary stops and positive-generation PAT stops", () => {
    expect(() =>
      validateEffectIntent({
        kind: "runtime_stop",
        target: "42",
        payload: { reason: "user stop" },
        runtimeOwner: owner,
      }),
    ).toThrow(/requires the exact expected spawn incarnation/);
    expect(() =>
      validateEffectIntent({
        kind: "runtime_stop",
        target: "42",
        payload: { reason: "PAT host retirement", patHostRetirement: true },
        runtimeOwner: { ...owner, executionGeneration: 1 },
      }),
    ).toThrow(/requires the exact expected spawn incarnation/);
  });
});
