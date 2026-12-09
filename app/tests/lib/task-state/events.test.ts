import { describe, expect, it } from "vitest";
import {
  TASK_STATE_REVISION_SKEW_MESSAGE,
  projectTaskStateToCard,
  taskViewsStateEnvelopeSchema,
} from "@/lib/task-state/dto";
import {
  LEGACY_DECODE_ONLY_taskStatusEnum,
  TASK_STATE_AXIS_COVERAGE,
  TASK_STATE_BASELINE_REVISION,
  TASK_STATE_TRANSITION_ADJACENCY_MESSAGE,
  TASK_STATE_TRANSITION_BASELINE_MESSAGE,
  taskStateAxisEnum,
  taskStateTransitionEventBaseSchema,
  taskStateTransitionEventSchema,
  type TaskStateTransitionEvent,
} from "@/lib/task-state/events";
import { taskPhaseEnum } from "@/lib/task-state/axes";
import { taskStateSchema, type TaskState } from "@/lib/task-state/state";
import { transitionGuardIdEnum } from "@/lib/task-state/historical-transition-guards";
import {
  assessState,
  baseState,
  closedState,
  executeState,
  planState,
  TRANSITION_ULID,
} from "./fixtures/state";

function transitionEvent(
  overrides: Partial<TaskStateTransitionEvent> = {},
): TaskStateTransitionEvent {
  return {
    type: "TaskStateTransition",
    transitionId: TRANSITION_ULID,
    commandId: "cmd-2",
    previousRevision: 1,
    revision: 2,
    changedAxes: ["phase"],
    state: projectTaskStateToCard(executeState({ revision: 2 })),
    guardId: "setup_to_execute_planless_start",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// changedAxes
// ---------------------------------------------------------------------------

describe("taskStateAxisEnum", () => {
  it("is a compile-time exact cover of the mutable state fields", () => {
    // `TASK_STATE_AXIS_COVERAGE` only type-checks when the axis union equals
    // the mutable-field union in BOTH directions.
    expect(TASK_STATE_AXIS_COVERAGE).toBe(true);
  });

  it("covers every state field except the five identity fields", () => {
    const identity = [
      "revision",
      "transitionId",
      "commandId",
      "initializedBy",
      "initializationVersion",
    ];
    const mutable = Object.keys(taskStateSchema.shape)
      .filter((k) => !identity.includes(k))
      .sort();
    expect([...taskStateAxisEnum].sort()).toEqual(mutable);
  });

  it("does not list revision — every transition changes it, so it carries no information", () => {
    expect([...taskStateAxisEnum]).not.toContain("revision");
  });

  it.each(taskStateAxisEnum)("%s is accepted in changedAxes", (axis) => {
    const parsed = taskStateTransitionEventSchema.parse(transitionEvent({ changedAxes: [axis] }));
    expect(parsed.changedAxes).toEqual([axis]);
  });

  it("accepts every axis at once", () => {
    const parsed = taskStateTransitionEventSchema.parse(
      transitionEvent({ changedAxes: [...taskStateAxisEnum] }),
    );
    expect(parsed.changedAxes).toHaveLength(taskStateAxisEnum.length);
  });

  it("rejects a legacy status field name as an axis", () => {
    const withLegacyAxis = { ...transitionEvent(), changedAxes: ["status"] };
    expect(taskStateTransitionEventSchema.safeParse(withLegacyAxis).success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// TaskStateTransition
// ---------------------------------------------------------------------------

describe("taskStateTransitionEventSchema", () => {
  it("round-trips a phase transition", () => {
    const event = transitionEvent();
    expect(taskStateTransitionEventSchema.parse(event)).toEqual(event);
  });

  it("round-trips through JSON — the card projection is date-free", () => {
    const event = transitionEvent({
      revision: 9,
      previousRevision: 8,
      state: projectTaskStateToCard(closedState({ revision: 9 })),
    });
    const wire = JSON.parse(JSON.stringify(event)) as Record<string, never>;
    expect(taskStateTransitionEventSchema.parse(wire)).toEqual(event);
  });

  it("allows a null previousRevision for a task's first snapshot", () => {
    const event = transitionEvent({
      previousRevision: null,
      revision: 1,
      state: projectTaskStateToCard(executeState({ revision: 1 })),
    });
    expect(taskStateTransitionEventSchema.parse(event).previousRevision).toBeNull();
  });

  it("allows a null commandId for a backfilled transition", () => {
    expect(
      taskStateTransitionEventSchema.parse(transitionEvent({ commandId: null })).commandId,
    ).toBeNull();
  });

  it("allows a null guardId for a same-phase transition", () => {
    const event = transitionEvent({
      guardId: null,
      changedAxes: ["attention", "pendingUserQuestionIds"],
    });
    expect(taskStateTransitionEventSchema.parse(event).guardId).toBeNull();
  });

  it.each(transitionGuardIdEnum)("accepts guardId %s", (guardId) => {
    expect(taskStateTransitionEventSchema.parse(transitionEvent({ guardId })).guardId).toBe(
      guardId,
    );
  });

  it("accepts an empty changedAxes array (a no-axis revision bump)", () => {
    expect(
      taskStateTransitionEventSchema.parse(transitionEvent({ changedAxes: [] })).changedAxes,
    ).toEqual([]);
  });

  it("is strict", () => {
    expect(
      taskStateTransitionEventSchema.safeParse({ ...transitionEvent(), taskId: "task_1" }).success,
    ).toBe(false);
  });

  it("rejects a non-ULID transitionId", () => {
    expect(
      taskStateTransitionEventSchema.safeParse(transitionEvent({ transitionId: "t-1" })).success,
    ).toBe(false);
  });

  it("rejects revision 0", () => {
    expect(taskStateTransitionEventSchema.safeParse(transitionEvent({ revision: 0 })).success).toBe(
      false,
    );
  });

  it("rejects a full state where the card projection is expected", () => {
    expect(
      taskStateTransitionEventSchema.safeParse({
        ...transitionEvent(),
        state: executeState({ revision: 2 }),
      }).success,
    ).toBe(false);
  });

  it("rejects the wrong `type` discriminator", () => {
    expect(
      taskStateTransitionEventSchema.safeParse({
        ...transitionEvent(),
        type: "UserUpdateTaskStatus",
      }).success,
    ).toBe(false);
  });

  it("carries the new phase vocabulary, never the legacy one", () => {
    const parsed = taskStateTransitionEventSchema.parse(
      transitionEvent({ state: projectTaskStateToCard(planState({ revision: 2 })) }),
    );
    expect(taskPhaseEnum).toContain(parsed.state.phase);
    expect([...LEGACY_DECODE_ONLY_taskStatusEnum]).not.toContain(parsed.state.phase);
  });
});

// ---------------------------------------------------------------------------
// Revision binding — the same fact is written three times and must never
// disagree: event.revision, state.revision, and previousRevision's adjacency.
// ---------------------------------------------------------------------------

/** Every state builder, so the matrices run against a whole phase, not one shape. */
const STATE_BUILDERS = [
  ["baseState", baseState],
  ["planState", planState],
  ["executeState", executeState],
  ["assessState", assessState],
  ["closedState", closedState],
] as const satisfies readonly (readonly [string, (o?: Partial<TaskState>) => TaskState])[];

/** An internally consistent event at `revision`, built from `build`. */
function honestEvent(
  revision: number,
  build: (o?: Partial<TaskState>) => TaskState = executeState,
): TaskStateTransitionEvent {
  return transitionEvent({
    revision,
    previousRevision: revision === 1 ? null : revision - 1,
    state: projectTaskStateToCard(build({ revision })),
  });
}

/** The issue paths a failed parse reports, dotted and sorted. */
function issuePaths(payload: TaskStateTransitionEvent): string[] {
  const result = taskStateTransitionEventSchema.safeParse(payload);
  if (result.success) throw new Error("expected a decode failure, got a successful parse");
  return result.error.issues.map((i) => i.path.map((p) => String(p)).join(".")).sort();
}

/** The issue messages a failed parse reports. */
function issueMessages(payload: TaskStateTransitionEvent): string[] {
  const result = taskStateTransitionEventSchema.safeParse(payload);
  if (result.success) throw new Error("expected a decode failure, got a successful parse");
  return result.error.issues.map((i) => i.message);
}

describe("event revision vs embedded state revision", () => {
  it.each(STATE_BUILDERS)("an honest event at every revision decodes (%s)", (_name, build) => {
    for (const revision of [1, 2, 3, 42, 1000]) {
      const event = honestEvent(revision, build);
      expect(taskStateTransitionEventSchema.parse(event)).toEqual(event);
    }
  });

  it("rejects an event whose revision runs AHEAD of its embedded state", () => {
    const skewed = transitionEvent({
      revision: 5,
      previousRevision: 4,
      state: projectTaskStateToCard(executeState({ revision: 3 })),
    });
    expect(issuePaths(skewed)).toEqual(["revision"]);
    expect(issueMessages(skewed)[0]).toContain(TASK_STATE_REVISION_SKEW_MESSAGE);
  });

  it("rejects an event whose revision LAGS its embedded state", () => {
    const skewed = transitionEvent({
      revision: 3,
      previousRevision: 2,
      state: projectTaskStateToCard(executeState({ revision: 5 })),
    });
    expect(issuePaths(skewed)).toEqual(["revision"]);
    expect(issueMessages(skewed)[0]).toContain(TASK_STATE_REVISION_SKEW_MESSAGE);
  });

  it.each(STATE_BUILDERS)("rejects an off-by-one skew in either direction (%s)", (_name, build) => {
    for (const delta of [-1, 1]) {
      const skewed = transitionEvent({
        revision: 7,
        previousRevision: 6,
        state: projectTaskStateToCard(build({ revision: 7 + delta })),
      });
      expect(issuePaths(skewed)).toEqual(["revision"]);
    }
  });

  it("reports the skew exactly ONCE — the rule is applied to the base, not inherited twice", () => {
    const skewed = transitionEvent({
      revision: 4,
      previousRevision: 3,
      state: projectTaskStateToCard(executeState({ revision: 9 })),
    });
    expect(issuePaths(skewed)).toHaveLength(1);
  });

  it("uses the same refinement the /ws envelopes use, so the surfaces cannot drift", () => {
    // Same shared function, same message constant — a change to one is a change
    // to all three, which is the whole point of not writing a third copy.
    const skewed = transitionEvent({
      revision: 2,
      previousRevision: 1,
      state: projectTaskStateToCard(executeState({ revision: 8 })),
    });
    const envelopeSkew = taskViewsStateEnvelopeSchema.safeParse({
      taskId: "task_1",
      revision: 2,
      state: executeState({ revision: 8 }),
    });
    expect(envelopeSkew.success).toBe(false);
    expect(issueMessages(skewed)[0]).toBe(
      envelopeSkew.success ? "" : envelopeSkew.error.issues[0]?.message,
    );
  });
});

describe("previousRevision adjacency", () => {
  it("the baseline revision is 1 — the only revision that can have no predecessor", () => {
    expect(TASK_STATE_BASELINE_REVISION).toBe(1);
  });

  it.each(STATE_BUILDERS)("the honest baseline decodes (%s)", (_name, build) => {
    const event = honestEvent(1, build);
    const parsed = taskStateTransitionEventSchema.parse(event);
    expect(parsed.previousRevision).toBeNull();
    expect(parsed.revision).toBe(TASK_STATE_BASELINE_REVISION);
  });

  it.each([2, 3, 9, 137])("the honest adjacent predecessor decodes at revision %i", (revision) => {
    const parsed = taskStateTransitionEventSchema.parse(honestEvent(revision));
    expect(parsed.previousRevision).toBe(revision - 1);
  });

  it.each([2, 3, 9, 137])(
    "rejects a null previousRevision at non-baseline revision %i",
    (revision) => {
      const orphan = transitionEvent({
        revision,
        previousRevision: null,
        state: projectTaskStateToCard(executeState({ revision })),
      });
      expect(issuePaths(orphan)).toEqual(["previousRevision"]);
      expect(issueMessages(orphan)[0]).toContain(TASK_STATE_TRANSITION_BASELINE_MESSAGE);
    },
  );

  it("rejects a non-null previousRevision ON the baseline", () => {
    const notBaseline = transitionEvent({
      revision: 1,
      previousRevision: 1,
      state: projectTaskStateToCard(executeState({ revision: 1 })),
    });
    expect(issuePaths(notBaseline)).toEqual(["previousRevision"]);
    expect(issueMessages(notBaseline)[0]).toContain(TASK_STATE_TRANSITION_BASELINE_MESSAGE);
  });

  // A gap means a lost or fabricated event; a predecessor at-or-beyond its own
  // successor is a backwards edge. Both are decode failures, not warnings.
  const REVISION = 7;
  it.each([
    ["a two-revision gap", REVISION - 2],
    ["a far-behind predecessor", 1],
    ["its own revision", REVISION],
    ["a predecessor from the future", REVISION + 1],
    ["a far-ahead predecessor", REVISION + 100],
  ])("rejects %s as a predecessor of revision 7", (_name, previousRevision) => {
    const gapped = transitionEvent({
      revision: REVISION,
      previousRevision,
      state: projectTaskStateToCard(executeState({ revision: REVISION })),
    });
    expect(issuePaths(gapped)).toEqual(["previousRevision"]);
    expect(issueMessages(gapped)[0]).toContain(TASK_STATE_TRANSITION_ADJACENCY_MESSAGE);
  });

  // 0 and negatives trip BOTH the field's own `int().min(1)` and the adjacency
  // refinement (zod v4 still runs the object refinements after a field issue).
  // Every issue lands on `previousRevision`, so a consumer reads one path.
  it.each([0, -1, -7])(
    "rejects %i as a predecessor, at the previousRevision path",
    (previousRevision) => {
      const impossible = transitionEvent({
        revision: REVISION,
        previousRevision,
        state: projectTaskStateToCard(executeState({ revision: REVISION })),
      });
      expect(new Set(issuePaths(impossible))).toEqual(new Set(["previousRevision"]));
      expect(
        issueMessages(impossible).some((m) => m.includes(TASK_STATE_TRANSITION_ADJACENCY_MESSAGE)),
      ).toBe(true);
    },
  );

  it("rejects a fractional predecessor", () => {
    const fractional = transitionEvent({
      revision: REVISION,
      previousRevision: 6.5,
      state: projectTaskStateToCard(executeState({ revision: REVISION })),
    });
    expect(new Set(issuePaths(fractional))).toEqual(new Set(["previousRevision"]));
  });

  it("reports BOTH rules when a payload breaks both, each exactly once", () => {
    const doublyWrong = transitionEvent({
      revision: 5,
      previousRevision: 2,
      state: projectTaskStateToCard(executeState({ revision: 6 })),
    });
    expect(issuePaths(doublyWrong)).toEqual(["previousRevision", "revision"]);
  });

  it("binds regardless of guard — a same-phase revision is still adjacency-checked", () => {
    const sameFrame = transitionEvent({
      guardId: null,
      changedAxes: ["attention"],
      revision: 4,
      previousRevision: 2,
      state: projectTaskStateToCard(executeState({ revision: 4 })),
    });
    expect(issuePaths(sameFrame)).toEqual(["previousRevision"]);
  });

  it("binds regardless of commandId — a backfill-produced transition is not exempt", () => {
    const backfilled = transitionEvent({
      commandId: null,
      revision: 4,
      previousRevision: 1,
      state: projectTaskStateToCard(executeState({ revision: 4 })),
    });
    expect(issuePaths(backfilled)).toEqual(["previousRevision"]);
    // …and its honest form, revision 2 adjacent to the backfilled baseline, decodes.
    const firstAfterBackfill = transitionEvent({
      commandId: null,
      revision: 2,
      previousRevision: 1,
      state: projectTaskStateToCard(executeState({ revision: 2 })),
    });
    expect(taskStateTransitionEventSchema.parse(firstAfterBackfill).previousRevision).toBe(1);
  });

  it("survives a JSON round-trip in both the honest and the skewed direction", () => {
    const honest = JSON.parse(JSON.stringify(honestEvent(6))) as Record<string, never>;
    expect(taskStateTransitionEventSchema.safeParse(honest).success).toBe(true);
    const skewed = JSON.parse(
      JSON.stringify(
        transitionEvent({
          revision: 6,
          previousRevision: 3,
          state: projectTaskStateToCard(executeState({ revision: 6 })),
        }),
      ),
    ) as Record<string, never>;
    expect(taskStateTransitionEventSchema.safeParse(skewed).success).toBe(false);
  });
});

describe("the unrefined base is what derivations must start from", () => {
  it("the refined schema THROWS on .pick()/.omit(), which is why the base is exported", () => {
    expect(() => taskStateTransitionEventSchema.pick({ revision: true })).toThrow(/refinements/);
    expect(() => taskStateTransitionEventSchema.omit({ state: true })).toThrow(/refinements/);
    expect(() => taskStateTransitionEventBaseSchema.pick({ revision: true })).not.toThrow();
  });

  it("the base carries the same shape but enforces NO revision binding", () => {
    expect(Object.keys(taskStateTransitionEventBaseSchema.shape).sort()).toEqual(
      [
        "type",
        "transitionId",
        "commandId",
        "previousRevision",
        "revision",
        "changedAxes",
        "state",
        "guardId",
      ].sort(),
    );
    const skewed = transitionEvent({
      revision: 5,
      previousRevision: 2,
      state: projectTaskStateToCard(executeState({ revision: 9 })),
    });
    // The base is the raw shape — a deriver re-applies the rules it wants, once.
    expect(taskStateTransitionEventBaseSchema.safeParse(skewed).success).toBe(true);
    expect(taskStateTransitionEventSchema.safeParse(skewed).success).toBe(false);
  });
});

describe("task state transition payloads", () => {
  it("the new writable payload's discriminator is not a legacy one", () => {
    expect(transitionEvent().type).toBe("TaskStateTransition");
    expect(["UserCreateTask", "UserUpdateTaskStatus"]).not.toContain(transitionEvent().type);
  });

  it("a same-phase revision carries no guard and no phase axis — so it cannot read as running->running", () => {
    const sameCycleQuestionOpened = transitionEvent({
      guardId: null,
      changedAxes: ["attention", "pendingUserQuestionIds"],
      revision: 3,
      previousRevision: 2,
      state: projectTaskStateToCard(executeState({ revision: 3 })),
    });
    const parsed = taskStateTransitionEventSchema.parse(sameCycleQuestionOpened);
    expect(parsed.guardId).toBeNull();
    expect(parsed.changedAxes).not.toContain("phase");
    // and there is simply nowhere in the payload to put a legacy from/to pair
    expect(Object.keys(parsed).sort()).toEqual(
      [
        "type",
        "transitionId",
        "commandId",
        "previousRevision",
        "revision",
        "changedAxes",
        "state",
        "guardId",
      ].sort(),
    );
  });
});
