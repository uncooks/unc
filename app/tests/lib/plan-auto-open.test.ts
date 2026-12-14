import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  hasShownPlan,
  markPlanShown,
  nextPlanView,
  planAttention,
  planAwaitingUserApproval,
  planSuppressed,
  type PlanAttention,
  type PlanView,
} from "@/lib/plan-auto-open";
import { selectTaskStatusAgent } from "@/lib/task-status-agent";
import { planGateEnum, taskPhaseEnum, type PlanGate } from "@/lib/task-state/axes";
import { taskStateMark } from "@/lib/task-state/presentation";
import { planState } from "./task-state/fixtures/state";

type Step = PlanAttention | "user-open" | "user-close" | { gate: PlanGate };

/** Drive one Plan through the chat view's loop: each render applies
 *  `nextPlanView` with the real shown-plan record, then the effect marks the
 *  Plan shown while it is open. User clicks set the view directly, as the
 *  "Review plan" and Collapse/Discuss handlers do. Records the view after each
 *  step. */
function run(planId: string, steps: Step[]) {
  let view: PlanView = "closed";
  let attention: PlanAttention = "unknown";
  let gate: PlanGate = "awaiting_user";
  return steps.map((step) => {
    if (typeof step === "object") gate = step.gate;
    else if (step === "user-open") view = "user";
    else if (step === "user-close") view = "closed";
    else attention = step;
    view = nextPlanView({
      view,
      hasPlan: true,
      awaitingApproval: planAwaitingUserApproval({ phase: "plan", planGate: gate }),
      attention,
      shown: hasShownPlan(planId),
    });
    if (view !== "closed") markPlanShown(planId);
    return view;
  });
}

const memoryStorage = () => {
  const store = new Map<string, string>();
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
  };
};
const blockedStorage = {
  getItem: () => {
    throw new Error("blocked");
  },
  setItem: () => {
    throw new Error("blocked");
  },
};
const fullStorage = {
  getItem: () => null,
  setItem: () => {
    throw new Error("QuotaExceededError");
  },
};

/** Each test drives a fresh Plan id: the shown-plan set lives for the module. */
const freshPlan = () => crypto.randomUUID();

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("nextPlanView", () => {
  beforeEach(() => {
    vi.stubGlobal("sessionStorage", memoryStorage());
  });

  it("opens on the first idle", () => {
    expect(run(freshPlan(), ["idle"])).toEqual(["auto"]);
  });

  it("hides an auto-opened plan when the coordinator starts working", () => {
    expect(run(freshPlan(), ["idle", "yield"])).toEqual(["auto", "closed"]);
  });

  it("stays closed when the coordinator goes idle again without a new plan", () => {
    expect(run(freshPlan(), ["idle", "yield", "idle", "yield", "idle"])).toEqual([
      "auto",
      "closed",
      "closed",
      "closed",
      "closed",
    ]);
  });

  it("waits for the first real idle when the plan arrives while working", () => {
    expect(run(freshPlan(), ["yield", "yield", "idle"])).toEqual(["closed", "closed", "auto"]);
  });

  it("does not open or consume the one-time open while inputs are unknown", () => {
    // Plan slice loaded first; agentSlice / task.actions still pending, then
    // they report a working coordinator, then it goes idle.
    expect(run(freshPlan(), ["unknown", "unknown", "yield", "idle"])).toEqual([
      "closed",
      "closed",
      "closed",
      "auto",
    ]);
  });

  it("keeps an already shown plan closed on a fresh mount", () => {
    const planId = freshPlan();
    run(planId, ["idle", "user-close"]);
    expect(run(planId, ["unknown", "idle"])).toEqual(["closed", "closed"]);
  });

  it("keeps a user-opened plan open through working and idle", () => {
    expect(run(freshPlan(), ["yield", "user-open", "idle", "yield"])).toEqual([
      "closed",
      "user",
      "user",
      "user",
    ]);
  });

  it("keeps a user-opened plan closed after an explicit close at idle", () => {
    // Opened through Review plan while working, coordinator goes idle, then
    // Collapse/Discuss: the close must stick.
    expect(run(freshPlan(), ["yield", "user-open", "idle", "user-close", "idle"])).toEqual([
      "closed",
      "user",
      "user",
      "closed",
      "closed",
    ]);
  });

  it("keeps an auto-opened plan closed after an explicit close at idle", () => {
    expect(run(freshPlan(), ["idle", "user-close", "idle"])).toEqual(["auto", "closed", "closed"]);
  });

  it("does not consume first presentation before validation settles", () => {
    const planId = freshPlan();
    expect(run(planId, [{ gate: "authoring" }, "idle", { gate: "validating" }])).toEqual([
      "closed",
      "closed",
      "closed",
    ]);
    expect(hasShownPlan(planId)).toBe(false);
    expect(run(planId, [{ gate: "awaiting_user" }, "idle"])).toEqual(["closed", "auto"]);
  });

  it("waits for idle after validation settles without spending first presentation", () => {
    expect(
      run(freshPlan(), [
        { gate: "validating" },
        "yield",
        { gate: "awaiting_user" },
        "unknown",
        "idle",
      ]),
    ).toEqual(["closed", "closed", "closed", "closed", "auto"]);
  });

  it.each(["authoring", "validating"] as const)(
    "closes an automatic panel at %s and does not reopen after settlement",
    (gate) => {
      expect(run(freshPlan(), ["idle", { gate }, { gate: "awaiting_user" }])).toEqual([
        "auto",
        "closed",
        "closed",
      ]);
    },
  );

  it("allows manual review throughout validation and preserves an explicit close", () => {
    expect(
      run(freshPlan(), [
        { gate: "validating" },
        "idle",
        "user-open",
        { gate: "awaiting_user" },
        { gate: "validating" },
        "user-close",
        { gate: "awaiting_user" },
      ]),
    ).toEqual(["closed", "closed", "user", "user", "user", "closed", "closed"]);
  });

  it("closes when there is no plan", () => {
    for (const view of ["closed", "auto", "user"] as const) {
      expect(
        nextPlanView({
          view,
          hasPlan: false,
          awaitingApproval: true,
          attention: "idle",
          shown: false,
        }),
      ).toBe("closed");
    }
  });
});

describe("once per plan with failing storage", () => {
  for (const [name, storage] of [
    ["blocked", blockedStorage],
    ["full", fullStorage],
    ["missing", undefined],
  ] as const) {
    it(`stays closed after working then idle when storage is ${name}`, () => {
      vi.stubGlobal("sessionStorage", storage);
      expect(run(freshPlan(), ["idle", "yield", "idle"])).toEqual(["auto", "closed", "closed"]);
    });

    it(`keeps an explicit close when storage is ${name}`, () => {
      vi.stubGlobal("sessionStorage", storage);
      expect(run(freshPlan(), ["idle", "user-close", "idle"])).toEqual([
        "auto",
        "closed",
        "closed",
      ]);
    });
  }
});

describe("planAwaitingUserApproval", () => {
  it.each(planGateEnum)("matches the sidebar Plan approval ping for %s", (planGate) => {
    const state = planState({ planGate, attention: [], activity: [], mode: [] });
    const ready = planAwaitingUserApproval(state);
    expect(ready).toBe(planGate === "awaiting_user");
    expect(taskStateMark(state) === "amber-ping").toBe(ready);
    expect(
      nextPlanView({
        view: "closed",
        hasPlan: true,
        awaitingApproval: ready,
        attention: "idle",
        shown: false,
      }),
    ).toBe(ready ? "auto" : "closed");
  });

  it.each(taskPhaseEnum.filter((phase) => phase !== "plan"))(
    "does not offer approval presentation in phase %s",
    (phase) => {
      expect(planAwaitingUserApproval({ phase, planGate: "awaiting_user" })).toBe(false);
    },
  );

  it("waits for task state to load", () => {
    expect(planAwaitingUserApproval(null)).toBe(false);
    expect(planAwaitingUserApproval(undefined)).toBe(false);
  });
});

describe("planAttention", () => {
  it("is unknown until inputs are ready", () => {
    expect(
      planAttention({ inputsReady: false, coordinatorState: "idle", questionPending: false }),
    ).toBe("unknown");
  });

  it("yields to a working coordinator or a pending question", () => {
    expect(
      planAttention({ inputsReady: true, coordinatorState: "working", questionPending: false }),
    ).toBe("yield");
    expect(
      planAttention({ inputsReady: true, coordinatorState: "idle", questionPending: true }),
    ).toBe("yield");
  });

  it("is idle otherwise", () => {
    expect(
      planAttention({ inputsReady: true, coordinatorState: "idle", questionPending: false }),
    ).toBe("idle");
    expect(
      planAttention({ inputsReady: true, coordinatorState: null, questionPending: false }),
    ).toBe("idle");
  });
});

describe("coordinator selection for plan attention", () => {
  const coordinator = (state: string) => ({ id: 1, wireName: "coordinator", state });
  const other = (state: string) => ({ id: 2, wireName: "worker", state });

  function coordinatorAttention(agents: { id: number; wireName: string; state: string }[]) {
    const agent = selectTaskStatusAgent(agents, null, null);
    return planAttention({
      inputsReady: true,
      coordinatorState: agent?.state ?? null,
      questionPending: false,
    });
  }

  it("yields to a working coordinator next to an idle worker", () => {
    expect(coordinatorAttention([other("idle"), coordinator("working")])).toBe("yield");
  });

  it("ignores a working validator next to an idle coordinator", () => {
    expect(coordinatorAttention([other("working"), coordinator("idle")])).toBe("idle");
  });
});

describe("shown plan storage", () => {
  it("persists shown plan ids for a reload of the same tab", () => {
    const planId = freshPlan();
    const storage = memoryStorage();
    vi.stubGlobal("sessionStorage", storage);
    markPlanShown(planId);
    expect(storage.getItem(`unc.planShown.${planId}`)).toBe("1");
  });

  it("reads plan ids persisted by an earlier page load", () => {
    const planId = freshPlan();
    const storage = memoryStorage();
    storage.setItem(`unc.planShown.${planId}`, "1");
    vi.stubGlobal("sessionStorage", storage);
    expect(hasShownPlan(planId)).toBe(true);
    expect(hasShownPlan(freshPlan())).toBe(false);
  });

  it("treats unreadable storage as not shown and never throws", () => {
    vi.stubGlobal("sessionStorage", blockedStorage);
    const planId = freshPlan();
    expect(hasShownPlan(planId)).toBe(false);
    expect(() => {
      markPlanShown(planId);
    }).not.toThrow();
    expect(hasShownPlan(planId)).toBe(true);
  });
});

describe("message focus suppression", () => {
  const base = {
    view: "closed" as PlanView,
    hasPlan: true,
    awaitingApproval: true,
    attention: "idle" as PlanAttention,
    shown: false,
  };

  it("never auto-opens and closes an auto-opened panel, but keeps a user-opened one", () => {
    expect(nextPlanView({ ...base, suppressAuto: true })).toBe("closed");
    expect(nextPlanView({ ...base, view: "auto", suppressAuto: true })).toBe("closed");
    expect(nextPlanView({ ...base, view: "user", suppressAuto: true })).toBe("user");
    expect(nextPlanView({ ...base, suppressAuto: false })).toBe("auto");
  });

  it("holds back only the revision pending at landing once the request settles", () => {
    const a = { id: "plan-a", resolved: true };
    expect(
      planSuppressed({ requestActive: false, suppressed: null, pendingPlanId: "plan-a" }),
    ).toBe(false);
    expect(planSuppressed({ requestActive: false, suppressed: a, pendingPlanId: "plan-a" })).toBe(
      true,
    );
    expect(planSuppressed({ requestActive: false, suppressed: a, pendingPlanId: "plan-b" })).toBe(
      false,
    );
    expect(
      planSuppressed({
        requestActive: false,
        suppressed: { id: null, resolved: true },
        pendingPlanId: "plan-b",
      }),
    ).toBe(false);
  });

  it("holds back a plan slice that has not loaded yet", () => {
    expect(
      planSuppressed({
        requestActive: false,
        suppressed: { id: null, resolved: false },
        pendingPlanId: null,
      }),
    ).toBe(true);
  });

  it("holds back any revision while the request is still waiting", () => {
    const a = { id: "plan-a", resolved: true };
    // A -> B before the jump lands: B stays closed.
    expect(planSuppressed({ requestActive: true, suppressed: a, pendingPlanId: "plan-b" })).toBe(
      true,
    );
    // The same B after the request settles auto-opens.
    expect(planSuppressed({ requestActive: false, suppressed: a, pendingPlanId: "plan-b" })).toBe(
      false,
    );
  });
});
