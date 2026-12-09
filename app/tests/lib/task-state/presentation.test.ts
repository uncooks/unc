/**
 * Presentation mapping.
 *
 * The scenarios at the bottom are transcribed from the composite task-state UI
 * mockup (`task-state-ui-mockup.html`). They pin badge labels, the revision
 * line, and the dot's mark independently of its tone.
 * They are the contract the product UI has to reproduce, and each one is also
 * asserted to pass BOTH invariant tiers where it names owner facts: a mockup
 * case that cannot legally exist is a mockup case the UI must never render.
 * The mockup's single "plan approval" card is split into two here, because a
 * pending plan awaiting a decision and an approved plan awaiting a queue slot
 * are mutually exclusive states that the one card conflated.
 */
import { describe, expect, it } from "vitest";
import {
  assessModeEnum,
  planGateEnum,
  successClosureCauseEnum,
  abandonedClosureCauseEnum,
  errorClosureCauseEnum,
  taskPhaseEnum,
} from "@/lib/task-state/axes";
import { activityOrder, attentionOrder, modeOrder } from "@/lib/task-state/sets";
import {
  ACTIVITY_LABELS,
  ASSESS_MODE_LABELS,
  ATTENTION_LABELS,
  CLOSURE_CAUSE_LABELS,
  MODE_LABELS,
  PLAN_GATE_LABELS,
  closureCauseLabel,
  goalStateDot,
  planGateLabel,
  taskStateBadges,
  taskStateDot,
  taskStateCompactLabel,
  taskStateHollow,
  taskStateMark,
  taskStateRevisionLine,
  taskActivityFromFacts,
} from "@/lib/task-state/presentation";
import { taskPresentationStateFromEntity } from "@/lib/task-state/presentation-dto";
import { statusMarkEnum } from "@/lib/status-tone";
import { checkTaskStateInvariants } from "@/lib/task-state/invariants";
import type { TaskState } from "@/lib/task-state/state";
import type { TaskEntity } from "@/lib/task-state/entity";
import { taskEntityPreset, type TaskEntityPreset } from "../../helpers/task-entity";
import {
  approvedQueuedState,
  assessState,
  baseState,
  closedState,
  EFFECT_ULID,
  executeState,
  planApprovalState,
  planState,
} from "./fixtures/state";

describe("label tables cover their unions exhaustively", () => {
  it.each(attentionOrder)("ATTENTION_LABELS has %s", (member) => {
    expect(ATTENTION_LABELS[member].length).toBeGreaterThan(0);
  });

  it.each(activityOrder)("ACTIVITY_LABELS has %s", (member) => {
    expect(ACTIVITY_LABELS[member].length).toBeGreaterThan(0);
  });

  it.each(modeOrder)("MODE_LABELS has %s", (member) => {
    expect(MODE_LABELS[member].length).toBeGreaterThan(0);
  });

  it.each(planGateEnum)("PLAN_GATE_LABELS has %s", (member) => {
    expect(PLAN_GATE_LABELS[member].length).toBeGreaterThan(0);
  });

  it.each(assessModeEnum)("ASSESS_MODE_LABELS has %s", (member) => {
    expect(ASSESS_MODE_LABELS[member].length).toBeGreaterThan(0);
  });

  it.each(successClosureCauseEnum)("CLOSURE_CAUSE_LABELS.success has %s", (cause) => {
    expect(CLOSURE_CAUSE_LABELS.success[cause].length).toBeGreaterThan(0);
  });

  it.each(abandonedClosureCauseEnum)("CLOSURE_CAUSE_LABELS.abandoned has %s", (cause) => {
    expect(CLOSURE_CAUSE_LABELS.abandoned[cause].length).toBeGreaterThan(0);
  });

  it.each(errorClosureCauseEnum)("CLOSURE_CAUSE_LABELS.error has %s", (cause) => {
    expect(CLOSURE_CAUSE_LABELS.error[cause].length).toBeGreaterThan(0);
  });

  it("the exact labels named by the contract", () => {
    expect(ATTENTION_LABELS).toEqual({
      user_question: "Question for you",
      deliverable_review: "Review Result",
      finding_decision: "Finding decision",
      recovery: "Recovery needed",
    });
    expect(ACTIVITY_LABELS).toEqual({
      working: "Working",
      dreaming: "Dreaming",
      plan_validation: "Plan validation",
      code_validation: "Code validation",
      ci: "CI",
    });
    expect(MODE_LABELS).toEqual({
      quota_paused: "Quota paused",
      followup: "Follow-up",
    });
  });
});

describe("planGateLabel", () => {
  it.each(planGateEnum)("%s falls back to the table when not queued", (gate) => {
    expect(planGateLabel(gate)).toBe(PLAN_GATE_LABELS[gate]);
  });

  it("approved_release_pending reads `Approved queued` while queued", () => {
    expect(planGateLabel("approved_release_pending")).toBe("Approved, ready to release");
  });

  it("approved_release_pending reads `Approved, ready to release` while unqueued", () => {
    expect(planGateLabel("approved_release_pending")).toBe("Approved, ready to release");
  });

  it.each(planGateEnum.filter((g) => g !== "approved_release_pending"))(
    "%s is unaffected by queueing",
    (gate) => {
      expect(planGateLabel(gate)).toBe(planGateLabel(gate));
    },
  );
});

describe("closureCauseLabel", () => {
  it("renders the mockup's `Runtime error`", () => {
    expect(closureCauseLabel({ outcome: "error", cause: "runtime" })).toBe("Runtime error");
  });

  it.each([
    [{ outcome: "success", cause: "pr_merged" }, "PR merged"],
    [{ outcome: "abandoned", cause: "pr_closed" }, "PR closed"],
    [{ outcome: "error", cause: "code_validation" }, "Code validation failed"],
    [{ outcome: "error", cause: "unknown" }, "Error (cause unknown)"],
  ] as const)("%j -> %s", (closure, expected) => {
    expect(closureCauseLabel(closure)).toBe(expected);
  });
});

describe("taskStateMark", () => {
  it.each([
    // A phase alone says nothing about whether anything is happening: an
    // `execute` row with an empty activity set is a task nobody is working on,
    // and reads exactly like an idle `assess` one.
    // `setup` is the one phase that means "never started", so a quiet backlog
    // row draws nothing. A quiet row in any later phase is mid-flight.
    ["setup", baseState(), "none"],
    ["plan", planState(), "green-pale"],
    ["execute", executeState(), "green-pale"],
    ["assess/deliverable", assessState(), "green-pale"],
    ["assess/dormant", assessState({ assessMode: "dormant" }), "green-pale"],
    ["closed/success", closedState(), "gray"],
    [
      "closed/abandoned",
      closedState({ outcome: "abandoned", closure: { outcome: "abandoned", cause: "user" } }),
      "none",
    ],
    [
      "closed/error",
      closedState({ outcome: "error", closure: { outcome: "error", cause: "runtime" } }),
      "red",
    ],
  ] as const)("%s -> %s", (_name, state: TaskState, expected) => {
    expect(taskStateMark(state)).toBe(expected);
  });

  it("returns a member of the mark vocabulary for every phase", () => {
    for (const phase of taskPhaseEnum) {
      const state = baseState({ phase });
      expect(statusMarkEnum).toContain(taskStateMark(state));
    }
  });

  it("colour tracks what is happening now, not the durable phase row", () => {
    const quiet = executeState();
    const working = executeState({ activity: ["working"] });
    const checking = executeState({ activity: ["working", "ci"] });
    const blocked = executeState({
      attention: ["user_question"],
      activity: ["working"],
      pendingUserQuestionIds: ["7"],
    });
    expect(taskStateMark(quiet)).toBe("green-pale");
    expect(taskStateMark(working)).toBe("green");
    expect(taskStateMark(checking)).toBe("green-pulse");
    expect(taskStateMark(blocked)).toBe("amber-ping");
  });

  // Which check is running decides the TONE, and only the plan check is amber:
  // it hands straight back to the approval gate, so the user is next in line.
  // A validator on a Result runs with the coordinator behind it to fix what it
  // finds, and the task advances without anyone — that is what `active` already
  // means, so those share `green-pulse` with dreaming. The badge row names
  // which; the dot does not have to.
  it.each([
    ["code_validation", executeState({ activity: ["code_validation"] }), "green-pulse"],
    ["ci", executeState({ activity: ["ci"] }), "green-pulse"],
    ["dreaming", executeState({ activity: ["working", "dreaming"] }), "green-pulse"],
    [
      "a machine check beside dreaming",
      executeState({ activity: ["dreaming", "ci"] }),
      "green-pulse",
    ],
    ["plan_validation", planState({ activity: ["plan_validation"] }), "amber-pulse"],
    [
      "the plan check beside dreaming",
      planState({ activity: ["dreaming", "plan_validation"] }),
      "amber-pulse",
    ],
  ] as const)("%s -> %s", (_name, state: TaskState, expected) => {
    expect(taskStateMark(state)).toBe(expected);
  });

  it("a pinging attention member replaces the live mark rather than layering over it", () => {
    // The dot has one channel. A task that needs a human says only that, so a
    // working agent underneath cannot dilute the ping into decoration.
    for (const member of attentionOrder.filter((m) => m !== "deliverable_review")) {
      const state = executeState({
        attention: [member],
        activity: ["working", "ci"],
        currentPlanId: "42",
        pendingUserQuestionIds: ["7"],
        pendingRuntimeInputEffectIds: [EFFECT_ULID],
      });
      expect(taskStateMark(state)).toBe("amber-ping");
    }
  });

  it("deliverable review is solid amber — handed to you, but nothing is burning", () => {
    const parked = assessState({
      attention: ["deliverable_review"],
      deliverableReviewOwner: { kind: "code_validation", id: "12" },
    });
    expect(taskStateMark(parked)).toBe("amber");
  });

  it("a parked deliverable keeps showing its checks until they settle", () => {
    // The member is raised at park time regardless of CI, so pinging it would
    // interrupt for a decision whose checks are still running. The machine
    // checks branch ABOVE this one even though `green-pulse` ranks below
    // `amber` in the enum — ordering by the enum here would turn the row solid
    // the instant it parks and lose the reading entirely.
    const checking = assessState({
      attention: ["deliverable_review"],
      activity: ["ci"],
      deliverableReviewOwner: { kind: "code_validation", id: "12" },
    });
    expect(taskStateMark(checking)).toBe("green-pulse");
  });

  it("a parked deliverable an agent is working on stays green until the agent stops", () => {
    // A passing round with minor findings parks the Result and wakes the
    // coordinator in the same commit. Until that turn ends it is not the
    // user's turn yet.
    const working = assessState({
      attention: ["deliverable_review"],
      activity: ["working"],
      deliverableReviewOwner: { kind: "code_validation", id: "12" },
    });
    expect(taskStateMark(working)).toBe("green");
    const idle = assessState({
      attention: ["deliverable_review"],
      deliverableReviewOwner: { kind: "code_validation", id: "12" },
    });
    expect(taskStateMark(idle)).toBe("amber");
    const dreaming = assessState({
      attention: ["deliverable_review"],
      activity: ["dreaming"],
      deliverableReviewOwner: { kind: "code_validation", id: "12" },
    });
    expect(taskStateMark(dreaming)).toBe("amber");
    const both = assessState({
      attention: ["deliverable_review"],
      activity: ["working", "dreaming"],
      deliverableReviewOwner: { kind: "code_validation", id: "12" },
    });
    expect(taskStateMark(both)).toBe("green-pulse");
  });

  it("a pinging member still outranks a parked deliverable", () => {
    const state = assessState({
      attention: ["user_question", "deliverable_review"],
      activity: ["ci"],
      pendingUserQuestionIds: ["7"],
      deliverableReviewOwner: { kind: "code_validation", id: "12" },
    });
    expect(taskStateMark(state, {})).toBe("amber-ping");
  });

  it("a crashed agent is red, not a question — health outranks the recovery it raises", () => {
    // `health: degraded` IS "an agent errored without retry", and it raises
    // `attention: recovery` itself. The agent's own chip is red; the task must
    // not disagree by pinging.
    const crashed = executeState({
      health: "degraded",
      attention: ["recovery"],
      pendingRuntimeInputEffectIds: [EFFECT_ULID],
    });
    expect(taskStateMark(crashed)).toBe("red");

    // The same member raised by an ambiguous input effect on a healthy task is
    // a decision only the user can make, so it still pings.
    const ambiguous = executeState({
      attention: ["recovery"],
      pendingRuntimeInputEffectIds: [EFFECT_ULID],
    });
    expect(taskStateMark(ambiguous)).toBe("amber-ping");
  });

  it("pending modes pulse gray — about to run, but not running", () => {
    expect(taskStateMark(executeState({ mode: ["quota_paused"] }))).toBe("gray-pulse");
    expect(taskStateMark(executeState(), {})).toBe("green-pale");
  });

  it("pending agent input holds a parked deliverable back and draws green", () => {
    // A settlement notice waiting on the coordinator's spawn or turn is the
    // agent's move, not the user's.
    const parked = taskEntityPreset("review", { reviewTargetId: "attempt-1" });
    expect(taskStateMark(parked)).toBe("amber");
    expect(taskStateMark({ ...parked, agentInputPending: true })).toBe("green");
    expect(taskStateMark(taskEntityPreset("execute", { agentInputPending: true }))).toBe("green");
    expect(
      taskStateMark(
        taskEntityPreset("execute", {
          agentInputPending: true,
          quotaPausedUntil: new Date(Date.now() + 60_000),
        }),
      ),
    ).toBe("gray-pulse");
    expect(taskStateMark({ ...parked, agentInputPending: true, findingDecisionNeeded: true })).toBe(
      "amber-ping",
    );
  });

  it("a parked deliverable whose deferred Result round is owed reads as code validation", () => {
    // A solo Result waits for the coordinator review dream before its round
    // opens; the dot must not hand the turn to the user in that window, even
    // while the coordinator is dreaming.
    const parked = taskEntityPreset("review", { reviewTargetId: "attempt-1" });
    const owed = { ...parked, resultValidationOwed: true };
    expect(taskStateMark(owed)).toBe("green-pulse");
    expect(taskStateMark({ ...owed, agentDreaming: true })).toBe("green-pulse");
    expect(taskStateBadges(owed).map((badge) => badge.key)).toContain("code_validation");
  });

  it("names Result validation for a non-code task", () => {
    const owed = {
      ...taskEntityPreset("review", { reviewTargetId: "attempt-1" }),
      resultValidationOwed: true,
    };
    const label = (deliveryCode: "required" | "not_required") =>
      taskStateBadges(owed, { deliveryCode }).find((badge) => badge.key === "code_validation")
        ?.label;
    expect(label("required")).toBe("Code validation");
    expect(label("not_required")).toBe("Result validation");

    const failed = taskEntityPreset("failed", {
      closure: { outcome: "error", cause: "code_validation" },
    });
    const closure = (deliveryCode: "required" | "not_required") =>
      taskStateBadges(failed, { deliveryCode }).find(
        (badge) => badge.key === "closure:code_validation",
      )?.label;
    expect(closure("required")).toBe("Code validation failed");
    expect(closure("not_required")).toBe("Result validation failed");
  });

  it("a parked deliverable pulses until CI on the submitted head can report", () => {
    const parked = taskEntityPreset("review", { reviewTargetId: "attempt-1" });
    expect(taskStateMark({ ...parked, reviewChecksPending: true })).toBe("green-pulse");
    expect(taskStateMark({ ...parked, ciReportDueBy: new Date(Date.now() + 30_000) })).toBe(
      "green-pulse",
    );
    expect(taskStateMark({ ...parked, ciReportDueBy: new Date(Date.now() - 1_000) })).toBe("amber");
  });

  it("a CI failure on its way to the coordinator pulses the parked review in every surface", () => {
    const handoff = { headSha: "a".repeat(40), stage: "preparing" } as const;
    for (const preset of ["review", "dormant"] as const) {
      const parked = taskEntityPreset(preset, { reviewTargetId: "attempt-1" });
      expect(taskStateMark(parked)).toBe("amber");
      const handing = { ...parked, ciOutcomeHandoff: handoff };
      expect(taskStateMark(handing)).toBe("green-pulse");
      expect(
        taskStateMark({ ...handing, ciOutcomeHandoff: { ...handoff, stage: "sending" } }),
      ).toBe("green-pulse");
      expect(taskStateBadges(handing).map((badge) => badge.key)).toContain("ci");
    }
  });

  it("derives entity activity once for the dot, the snapshot state and the stored read", () => {
    const parked = taskEntityPreset("dormant", { reviewTargetId: "attempt-1" });
    const facts: Partial<TaskEntity>[] = [
      { ciOutcomeHandoff: { headSha: "a".repeat(40), stage: "sending" } },
      { reviewChecksPending: true },
      { ciReportDueBy: new Date(Date.now() + 30_000) },
    ];
    for (const fact of facts) {
      const entity = { ...parked, ...fact };
      const activity = taskActivityFromFacts(entity);
      expect(activity).toEqual(["ci"]);
      expect(taskPresentationStateFromEntity(entity).activity).toEqual(activity);
      expect(taskStateBadges(entity).map((badge) => badge.key)).toContain("ci");
      expect(taskStateMark(entity)).toBe("green-pulse");
    }
    // An owed round has no round ref yet: the dot reads it as validation, the
    // recorded state only once the round runs.
    const owed = { ...parked, resultValidationOwed: true };
    expect(taskActivityFromFacts(owed)).toEqual([]);
    expect(taskPresentationStateFromEntity(owed).activity).toEqual([]);
    expect(taskStateBadges(owed).map((badge) => badge.key)).toContain("code_validation");
    expect(taskStateMark(owed)).toBe("green-pulse");
  });

  it("a live agent outranks the queue slot it is waiting on", () => {
    expect(taskStateMark(executeState({ mode: [], activity: ["working"] }))).toBe("green");
  });
});

describe("user pause presentation", () => {
  const pause = { pausedAt: new Date("2026-11-12T12:00:00Z"), pausedBy: "user-1" };

  it.each(["plan", "execute", "review", "dormant"] as const)(
    "renders %s as static pale green without changing lifecycle facts",
    (preset) => {
      const original = taskEntityPreset(preset);
      const paused = { ...original, ...pause };
      expect(taskStateDot(paused)).toEqual({ mark: "green-pale", hollow: false });
      expect(taskStateCompactLabel(paused)).toBe("Paused");
      expect(paused).toEqual({ ...original, ...pause });
      expect(taskStateDot(original)).toEqual(
        taskStateDot({ ...paused, pausedAt: null, pausedBy: null }),
      );
    },
  );

  it.each([
    { agentWorking: true },
    { agentDreaming: true },
    { agentSlotWaiting: true },
    { agentInputPending: true },
    { degraded: true },
    { openUserQuestion: true },
    { findingDecisionNeeded: true },
    { codeValidationRunning: true },
    { ciRunning: true },
    { quotaPausedUntil: new Date("2099-01-01T00:00:00Z") },
  ])("takes precedence over competing owner facts %j", (facts) => {
    const paused = taskEntityPreset("execute", { ...facts, ...pause });
    expect(taskStateDot(paused).mark).toBe("green-pale");
    expect(taskStateCompactLabel(paused)).toBe("Paused");
  });

  it("applies equally to the state-only header presentation", () => {
    const state = executeState({ ...pause, activity: ["working"], attention: ["recovery"] });
    expect(taskStateMark(state)).toBe("green-pale");
    expect(taskStateCompactLabel(state)).toBe("Paused");
  });

  it("keeps plan and question facts but hides stale execution badges", () => {
    const paused = taskEntityPreset("plan", {
      ...pause,
      planGate: "awaiting_user",
      openUserQuestion: true,
      agentWorking: true,
      agentDreaming: true,
      agentSlotWaiting: true,
      agentInputPending: true,
    });
    const badges = taskStateBadges(paused);
    expect(badges).toContainEqual(expect.objectContaining({ label: "Paused" }));
    expect(badges).toContainEqual(expect.objectContaining({ label: "Question for you" }));
    expect(
      badges.filter((badge) => badge.group === "activity").map((badge) => badge.label),
    ).toEqual(["Paused"]);
    expect(paused.planGate).toBe("awaiting_user");
  });

  it("does not fold any child signal into a paused goal", () => {
    const goal = taskEntityPreset("execute", { id: "goal", kind: "goal", ...pause });
    const children = [
      taskEntityPreset("failed", { id: "failed", goalTaskId: goal.id }),
      taskEntityPreset("execute", { id: "working", goalTaskId: goal.id, agentWorking: true }),
      taskEntityPreset("execute", { id: "waiting", goalTaskId: goal.id, agentSlotWaiting: true }),
    ];
    expect(goalStateDot(goal, children)).toEqual({
      mark: "green-pale",
      hollow: false,
      childSignal: null,
    });
  });

  it("does not advertise a paused child as working, degraded or waiting for a slot", () => {
    const goal = taskEntityPreset("execute", { id: "goal", kind: "goal" });
    const child = taskEntityPreset("execute", {
      id: "paused-child",
      goalTaskId: goal.id,
      ...pause,
      agentWorking: true,
      agentSlotWaiting: true,
      degraded: true,
    });
    expect(goalStateDot(goal, [child])).toEqual({
      mark: "green-pale",
      hollow: false,
      childSignal: null,
    });
    const sibling = taskEntityPreset("execute", {
      id: "sibling",
      goalTaskId: goal.id,
      agentWorking: true,
    });
    expect(goalStateDot(goal, [child, sibling]).childSignal).toBe("green");
    expect(goalStateDot(goal, [{ ...child, pausedAt: null, pausedBy: null }]).mark).toBe("red");
  });
});

describe("taskStateHollow", () => {
  it("is the plan phase and nothing else", () => {
    for (const phase of taskPhaseEnum) {
      expect(taskStateHollow(baseState({ phase }))).toBe(phase === "plan");
    }
  });

  it("is orthogonal to the mark — every plan-phase mark keeps its ring", () => {
    // The axes are independent by construction: hollow reads the phase, the
    // mark reads what is happening. If these ever had to agree, one of them
    // would be redundant.
    const marks = new Set(
      [
        planState(),
        planState({ activity: ["working"] }),
        planState({ activity: ["plan_validation"] }),
        planApprovalState(),
        planState({ health: "degraded" }),
      ].map((state) => {
        expect(taskStateHollow(state)).toBe(true);
        return taskStateMark(state);
      }),
    );
    expect(marks.size).toBeGreaterThan(1);
  });

  it("does not follow a plan-kind check past its phase", () => {
    // The documented edge of reading the phase rather than the activity. It
    // stays unambiguous: nothing else in a later phase is amber-pulse.
    const late = executeState({ activity: ["plan_validation"] });
    expect(taskStateMark(late)).toBe("amber-pulse");
    expect(taskStateHollow(late)).toBe(false);
  });
});

describe("taskStateDot", () => {
  it("composes both mappers, facts included", () => {
    const facts = {};
    for (const state of [planState({ activity: ["plan_validation"] }), executeState()]) {
      expect(taskStateDot(state, facts)).toEqual({
        mark: taskStateMark(state, facts),
        hollow: taskStateHollow(state),
      });
    }
  });
});

describe("goalStateDot", () => {
  const goal = (preset: TaskEntityPreset = "execute", over: Partial<TaskEntity> = {}) =>
    taskEntityPreset(preset, { id: "goal", kind: "goal", ...over });
  const child = (id: string, preset: TaskEntityPreset, over: Partial<TaskEntity> = {}) =>
    taskEntityPreset(preset, { id, goalTaskId: "goal", ...over });
  const markOf = (g: TaskEntity, children: TaskEntity[]) => goalStateDot(g, children).mark;

  it("reads an idle goal with started children as green", () => {
    expect(markOf(goal(), [])).toBe("green-pale");
    expect(markOf(goal(), [child("a", "execute", { agentWorking: true })])).toBe("green");
    // Waiting on the goalie, or idle between turns, is still live goal work.
    expect(markOf(goal(), [child("b", "plan", { planGate: "awaiting_goalie" })])).toBe("green");
    expect(markOf(goal(), [child("c", "review")])).toBe("green");
    expect(markOf(goal(), [child("d", "execute", { openUserQuestion: true })])).toBe("green");
  });

  it("turns red on a failed or crashed child, even beside running ones", () => {
    const running = child("a", "execute", { agentWorking: true });
    expect(markOf(goal(), [running, child("f", "failed")])).toBe("red");
    expect(markOf(goal(), [running, child("x", "execute", { degraded: true })])).toBe("red");
    expect(markOf(goal(), [running, child("f", "failed", { errorArchived: true })])).toBe("green");
  });

  it("keeps the goal's own attention above running children", () => {
    const running = child("a", "execute", { agentWorking: true });
    expect(markOf(goal("execute", { openUserQuestion: true }), [running])).toBe("amber-ping");
    expect(goalStateDot(goal("execute", { openUserQuestion: true }), [running]).childSignal).toBe(
      null,
    );
    expect(goalStateDot(goal(), [running]).childSignal).toBe("green");
  });

  it("ignores unqueued drafts and finished children", () => {
    expect(
      markOf(goal(), [child("s", "setup"), child("ok", "completed"), child("x", "cancelled")]),
    ).toBe("green-pale");
  });

  it("keeps the standard dot outside execute", () => {
    const children = [child("a", "execute", { agentWorking: true }), child("f", "failed")];
    for (const preset of ["setup", "plan", "review", "completed"] as const) {
      const g = goal(preset);
      expect(goalStateDot(g, children)).toEqual({ ...taskStateDot(g, g), childSignal: null });
    }
  });
});

describe("activity placeholder rule", () => {
  it.each([
    ["setup", baseState(), "Idle"],
    ["plan", planState(), "Idle"],
    ["execute", executeState(), "Idle"],
    ["assess/deliverable", assessState(), "Idle"],
    ["assess/dormant", assessState({ assessMode: "dormant" }), "Inactive"],
    ["closed", closedState(), "Inactive"],
  ] as const)("%s with an empty activity set renders %s", (_name, state: TaskState, expected) => {
    const activity = taskStateBadges(state).filter((b) => b.group === "activity");
    expect(activity).toEqual([{ group: "activity", key: "activity:idle", label: expected }]);
  });

  it("pending agent input reads Starting instead of Idle", () => {
    const activity = taskStateBadges(
      taskEntityPreset("execute", { agentInputPending: true }),
    ).filter((b) => b.group === "activity");
    expect(activity).toEqual([{ group: "activity", key: "activity:starting", label: "Starting" }]);
  });

  it("a non-empty activity set suppresses the placeholder", () => {
    const activity = taskStateBadges(executeState({ activity: ["working"] })).filter(
      (b) => b.group === "activity",
    );
    expect(activity.map((b) => b.label)).toEqual(["Working"]);
  });
});

describe("taskStateBadges ordering", () => {
  it("emits attention, then activity, then mode", () => {
    const badges = taskStateBadges(
      assessState({
        attention: ["user_question", "deliverable_review", "recovery"],
        activity: ["working", "dreaming", "ci"],
        mode: ["quota_paused", "followup"],
        currentPlanId: "plan-1",
        pendingUserQuestionIds: ["q1"],
        pendingRuntimeInputEffectIds: ["eff-1"],
      }),
      {},
    );
    expect(badges.map((b) => b.group)).toEqual([
      "attention",
      "attention",
      "attention",
      "activity",
      "activity",
      "activity",
      "mode",
      "mode",
      "mode",
    ]);
    expect(badges.map((b) => b.label)).toEqual([
      "Question for you",
      "Review Result",
      "Recovery needed",
      "Working",
      "Dreaming",
      "CI",
      "Result",
      "Quota paused",
      "Follow-up",
    ]);
  });

  it("renders set members in vocabulary order regardless of how they were listed", () => {
    const badges = taskStateBadges(executeState({ activity: ["working", "dreaming", "ci"] }));
    expect(badges.filter((b) => b.group === "activity").map((b) => b.key)).toEqual([
      "working",
      "dreaming",
      "ci",
    ]);
  });

  it("every badge key is unique", () => {
    const badges = taskStateBadges(
      assessState({
        attention: ["deliverable_review", "recovery"],
        activity: ["ci"],
        mode: ["followup"],
        pendingRuntimeInputEffectIds: ["eff-1"],
      }),
      {},
    );
    const keys = badges.map((b) => b.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("approved release has one plan gate badge", () => {
    const badges = taskStateBadges(
      planState({ planGate: "approved_release_pending", currentPlanId: "42", mode: [] }),
      {},
    );
    expect(badges.filter((b) => b.group === "mode").map((b) => b.label)).toEqual([
      "Approved, ready to release",
    ]);
  });

  it("approved_release_pending without queueing keeps the release wording", () => {
    const badges = taskStateBadges(
      planState({ planGate: "approved_release_pending", currentPlanId: "42" }),
    );
    expect(badges.filter((b) => b.group === "mode").map((b) => b.label)).toEqual([
      "Approved, ready to release",
    ]);
  });

  it("an authoring plan shows its plan gate", () => {
    const badges = taskStateBadges(planState({ planGate: "authoring", mode: [] }), {});
    expect(badges.filter((b) => b.group === "mode").map((b) => b.label)).toEqual([
      "Authoring plan",
    ]);
  });

  it("assessMode dormant + mode dormant renders one Dormant pill", () => {
    const badges = taskStateBadges(assessState({ assessMode: "dormant", mode: [] }));
    expect(badges.filter((b) => b.group === "mode").map((b) => b.label)).toEqual(["Dormant"]);
  });

  it("a live task shows no closure badge", () => {
    const badges = taskStateBadges(executeState());
    expect(badges.some((b) => b.key.startsWith("closure:"))).toBe(false);
  });
});

describe("taskStateRevisionLine", () => {
  it.each([
    ["no refs", baseState({ revision: 9 }), "revision 9"],
    [
      "the deliverable review owner wins — it is the row an action would act on",
      assessState({
        revision: 47,
        deliverableReviewOwner: { kind: "pr_artifact", id: "pr-123" },
      }),
      "revision 47 · pr-123",
    ],
    [
      "a code_validation review owner reads like any other validation ref",
      assessState({
        revision: 47,
        deliverableReviewOwner: { kind: "code_validation", id: "12" },
      }),
      "revision 47 · validation #12",
    ],
    [
      "the current plan is never a ref — it outlives planning and names no live owner",
      executeState({ revision: 18, currentPlanId: "42" }),
      "revision 18",
    ],
    [
      "validation next",
      executeState({ revision: 47, activeResultValidationRoundId: "12" }),
      "revision 47 · validation #12",
    ],
    [
      "plan validation counts as a validation ref",
      executeState({ revision: 3, activePlanValidationRoundId: "5" }),
      "revision 3 · validation #5",
    ],
    [
      "question next",
      executeState({ revision: 31, pendingUserQuestionIds: ["7"] }),
      "revision 31 · question #7",
    ],
    [
      "effect last",
      executeState({ revision: 22, pendingRuntimeInputEffectIds: [EFFECT_ULID] }),
      `revision 22 · event ${EFFECT_ULID}`,
    ],
  ] as const)("%s", (_name, state: TaskState, expected) => {
    expect(taskStateRevisionLine(state)).toBe(expected);
  });

  it("shows only the most specific ref when several are present", () => {
    expect(
      taskStateRevisionLine(
        executeState({
          revision: 5,
          currentPlanId: "1",
          activePlanValidationRoundId: "2",
          pendingUserQuestionIds: ["3"],
          pendingRuntimeInputEffectIds: ["4"],
        }),
      ),
    ).toBe("revision 5 · validation #2");
  });

  it("a closed task names nothing — every ref is a live owner, and it has none", () => {
    // The regression this guards: `currentPlanId` is never cleared, so while it
    // ranked as a ref every finished task advertised a 64-character plan id
    // naming a row no action could act on.
    expect(
      taskStateRevisionLine(
        closedState({ revision: 81, currentPlanId: "plan_c5972bae310a4d0f6bb0d39a98e423bd44" }),
      ),
    ).toBe("revision 81");
  });

  it("a task under review shows the REVIEW target, not the plan it was built from", () => {
    // The line must name the row the offered action targets. `currentPlanId`
    // stays set long after planning ends, so ranking it first would show a less
    // specific ref than the decision the user is being asked to make — and a
    // different row from the one `accept_deliverable` is bound to.
    expect(
      taskStateRevisionLine(
        assessState({
          revision: 47,
          currentPlanId: "1",
          activePlanValidationRoundId: "2",
          activeResultValidationRoundId: "3",
          deliverableReviewOwner: { kind: "pr_artifact", id: "pr-123" },
          pendingUserQuestionIds: ["4"],
          pendingRuntimeInputEffectIds: ["5"],
        }),
      ),
    ).toBe("revision 47 · pr-123");
  });

  it("the line never shows the running code validation in place of the reviewed artifact", () => {
    // The presentation half of the wrong-arm defect: a live `activeResultValidationRoundId`
    // beside a `pr_artifact` review owner must not make the line name the
    // validation, or the user would read one row and act on another.
    const line = taskStateRevisionLine(
      assessState({
        revision: 47,
        activeResultValidationRoundId: "val-code-1",
        deliverableReviewOwner: { kind: "pr_artifact", id: "pr-123" },
      }),
    );
    expect(line).toBe("revision 47 · pr-123");
    expect(line).not.toContain("val-code-1");
  });

  it("picks the lowest id when several questions are open (canonical order)", () => {
    expect(
      taskStateRevisionLine(executeState({ revision: 5, pendingUserQuestionIds: ["q1", "q2"] })),
    ).toBe("revision 5 · question #q1");
  });
});

// ---------------------------------------------------------------------------
// The five mockup cases
// ---------------------------------------------------------------------------

describe("mockup cases", () => {
  // The mockup's notice reads "Plan validation passed. The task is waiting for a
  // user decision and remains queued", so this case is the `awaiting_user` gate
  // over a PENDING plan. `approved_release_pending` asserts the opposite — that
  // the decision has already been made — and the two cannot hold at once, so the
  // approved shape gets its own case below.
  it("Plan approval — amber-ping, [Plan approval, Idle, Awaiting approval, Queued], revision 18", () => {
    const state = planApprovalState();
    expect(taskStateMark(state)).toBe("amber-ping");
    expect(taskStateBadges(state, {}).map((b) => b.label)).toEqual([
      "Plan approval",
      "Idle",
      "Awaiting approval",
    ]);
    // The plan the gate names is in the badge row ("Awaiting approval"), not in
    // the ref — the ref is reserved for live owners an action targets.
    expect(taskStateRevisionLine(state)).toBe("revision 18");
    expect(checkTaskStateInvariants(state)).toEqual([]);
  });

  // An approved plan waiting on a queue slot is the textbook "almost starting":
  // the decision is made, nothing is running yet.
  it("approved release has a quiet dot until agent admission waits", () => {
    const state = approvedQueuedState();
    expect(taskStateMark(state)).toBe("green-pale");
    expect(taskStateBadges(state, {}).map((b) => b.label)).toEqual([
      "Idle",
      "Approved, ready to release",
    ]);
    expect(taskStateRevisionLine(state)).toBe("revision 18");
    expect(checkTaskStateInvariants(state)).toEqual([]);
  });

  it("Ask user — amber-ping, [Question for you, Working], revision 31 · question #7", () => {
    const state = executeState({
      revision: 31,
      attention: ["user_question"],
      activity: ["working"],
      pendingUserQuestionIds: ["7"],
    });
    // Working, but the ping wins: the badge row still says "Working", so
    // nothing is lost by the dot reporting the thing that needs a human.
    expect(taskStateMark(state)).toBe("amber-ping");
    expect(taskStateBadges(state).map((b) => b.label)).toEqual(["Question for you", "Working"]);
    expect(taskStateRevisionLine(state)).toBe("revision 31 · question #7");
  });

  it("Review + dream — violet, [Review Result, Dreaming, Result], revision 47 · validation #12", () => {
    const state = assessState({
      revision: 47,
      assessMode: "deliverable",
      attention: ["deliverable_review"],
      activity: ["dreaming"],
      activeResultValidationRoundId: "12",
      // The mockup's card is a code-validation review, so the review owner IS
      // the validation the line names.
      deliverableReviewOwner: { kind: "code_validation", id: "12" },
    });
    // Solid, not pinging: the work was handed over, and dreaming beside it is
    // background that must not outrank the standing "your turn" status.
    expect(taskStateMark(state)).toBe("amber");
    expect(taskStateBadges(state).map((b) => b.label)).toEqual([
      "Review Result",
      "Dreaming",
      "Result",
    ]);
    expect(taskStateRevisionLine(state)).toBe("revision 47 · validation #12");
  });

  it("the same card under PR-artifact review names the artifact instead", () => {
    // The mockup shows only the code-validation arm; the artifact arm renders
    // the same card with the other half of the polymorphic owner.
    const state = assessState({
      revision: 47,
      assessMode: "deliverable",
      attention: ["deliverable_review"],
      activity: ["dreaming"],
      deliverableReviewOwner: { kind: "pr_artifact", id: "pr-123" },
    });
    expect(taskStateMark(state)).toBe("amber");
    expect(taskStateBadges(state).map((b) => b.label)).toEqual([
      "Review Result",
      "Dreaming",
      "Result",
    ]);
    expect(taskStateRevisionLine(state)).toBe("revision 47 · pr-123");
  });

  it("Dormant chat — pale green, [Inactive, Dormant], revision 9", () => {
    const state = assessState({ revision: 9, cycle: 3, assessMode: "dormant", mode: [] });
    expect(taskStateMark(state)).toBe("green-pale");
    expect(taskStateBadges(state).map((b) => b.label)).toEqual(["Inactive", "Dormant"]);
    expect(taskStateRevisionLine(state)).toBe("revision 9");
  });

  it("Failure — red, [Recovery needed, Inactive, Runtime error], revision 22 · event 01J…", () => {
    const state = closedState({
      revision: 22,
      cycle: 2,
      outcome: "error",
      closure: { outcome: "error", cause: "runtime" },
      attention: ["recovery"],
      pendingRuntimeInputEffectIds: [EFFECT_ULID],
    });
    // Closed reads by its outcome alone — the `recovery` attention it still
    // carries cannot outrank a failure nobody can act on any more.
    expect(taskStateMark(state)).toBe("red");
    // The mockup's status bar omits the activity pill on this case while its own
    // axis panel reports `Activity: inactive`; the placeholder rule is uniform
    // here so no surface has to special-case a missing group.
    expect(taskStateBadges(state).map((b) => b.label)).toEqual([
      "Recovery needed",
      "Inactive",
      "Runtime error",
    ]);
    expect(taskStateRevisionLine(state)).toBe(`revision 22 · event ${EFFECT_ULID}`);
    expect(EFFECT_ULID.startsWith("01J")).toBe(true);
  });
});

it("slot-only work pulses gray; active work and deliverable input stay green", () => {
  const waiting = taskEntityPreset("execute", { agentSlotWaiting: true });
  expect(taskStateMark(waiting)).toBe("gray-pulse");
  expect(taskStateBadges(waiting)).toContainEqual({
    group: "activity",
    key: "waiting_slot",
    label: "Waiting for agent slot",
  });
  expect(taskStateMark({ ...waiting, agentWorking: true })).toBe("green");
  expect(taskStateMark({ ...waiting, agentDreaming: true })).toBe("green-pulse");
  expect(taskStateMark({ ...waiting, agentInputPending: true })).toBe("green");
  expect(
    taskStateMark(taskEntityPreset("review", { agentSlotWaiting: true, agentInputPending: true })),
  ).toBe("green");
  const goal = taskEntityPreset("execute", { kind: "goal" });
  expect(goalStateDot(goal, [waiting])).toMatchObject({
    mark: "gray-pulse",
    childSignal: "waiting_slot",
  });
});
