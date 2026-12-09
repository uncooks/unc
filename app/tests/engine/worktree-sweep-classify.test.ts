import { describe, expect, it } from "vitest";
import {
  taskOutcomeEnum,
  taskPhaseEnum,
  type TaskOutcome,
  type TaskPhase,
} from "@/lib/task-state/axes";
import { agentStateEnum, type AgentState } from "@/server/db/schema";
import {
  classifyWorktree,
  sweepDecisionIsSafe,
  WORKTREE_SWEEP_GRACE_MS,
  type AgentContext,
} from "@/server/engine/worktree-sweep";

const NOW = 1_700_000_000_000;
const GRACE = WORKTREE_SWEEP_GRACE_MS;
const LIVE_AGENT_STATES = agentStateEnum.filter(
  (state): state is AgentState => state !== "unknown" && state !== "errored",
);
const ACTIVE_PHASES = taskPhaseEnum.filter((phase): phase is TaskPhase => phase !== "closed");

function ctx(input: {
  agentState: AgentState;
  phase?: TaskPhase;
  finishedAt?: Date | null;
  outcome?: TaskOutcome | null;
  errorArchived?: boolean;
  taskState?: "valid" | "missing" | "invalid";
}): AgentContext {
  const stateKind = input.taskState ?? "valid";
  return {
    agentState: input.agentState,
    errorArchived: input.errorArchived ?? false,
    taskState:
      stateKind === "valid"
        ? {
            phase: input.phase ?? "execute",
            finishedAt: input.finishedAt ?? null,
            outcome: input.outcome ?? null,
          }
        : null,
    repoUrl: "https://github.com/o/r",
  };
}

describe("classifyWorktree composite task state", () => {
  it("treats only an absent agent/task join as an orphan", () => {
    expect(classifyWorktree(undefined, NOW, GRACE)).toBe("sweep-orphan");
  });

  it.each(LIVE_AGENT_STATES)("preserves the live-agent veto for %s", (agentState) => {
    expect(
      classifyWorktree(
        ctx({ agentState, phase: "closed", finishedAt: new Date(NOW - GRACE * 10) }),
        NOW,
        GRACE,
      ),
    ).toBe("keep-agent-live");
  });

  it.each(["missing", "invalid"] as const)(
    "conservatively keeps an unknown agent when task state is %s",
    (taskState) => {
      expect(classifyWorktree(ctx({ agentState: "unknown", taskState }), NOW, GRACE)).toBe(
        "keep-task-state-unavailable",
      );
    },
  );

  it("conservatively keeps a closed-looking invalid state with no finishedAt", () => {
    expect(
      classifyWorktree(
        ctx({ agentState: "unknown", phase: "closed", finishedAt: null }),
        NOW,
        GRACE,
      ),
    ).toBe("keep-task-state-unavailable");
  });

  it.each(ACTIVE_PHASES)("keeps unknown worktrees while phase=%s", (phase) => {
    expect(classifyWorktree(ctx({ agentState: "unknown", phase }), NOW, GRACE)).toBe(
      "keep-task-active",
    );
  });

  it.each(ACTIVE_PHASES)("keeps errored worktrees recoverable while phase=%s", (phase) => {
    expect(classifyWorktree(ctx({ agentState: "errored", phase }), NOW, GRACE)).toBe(
      "keep-agent-recoverable",
    );
  });

  it("uses taskState.finishedAt as the grace anchor", () => {
    expect(
      classifyWorktree(
        ctx({ agentState: "unknown", phase: "closed", finishedAt: new Date(NOW - GRACE + 1) }),
        NOW,
        GRACE,
      ),
    ).toBe("keep-within-grace");
    expect(
      classifyWorktree(
        ctx({ agentState: "unknown", phase: "closed", finishedAt: new Date(NOW - GRACE) }),
        NOW,
        GRACE,
      ),
    ).toBe("sweep-aged");
  });

  it("ages off a failure the user archived, and holds one still inside the grace window", () => {
    for (const agentState of ["unknown", "errored"] as const) {
      const aged = ctx({
        agentState,
        phase: "closed",
        outcome: "error",
        errorArchived: true,
        finishedAt: new Date(NOW - GRACE * 100),
      });
      expect(classifyWorktree(aged, NOW, GRACE)).toBe("sweep-aged");
      expect(sweepDecisionIsSafe(aged, "sweep-aged")).toBe(true);
      expect(
        classifyWorktree(
          ctx({
            agentState,
            phase: "closed",
            outcome: "error",
            errorArchived: true,
            finishedAt: new Date(NOW - GRACE / 2),
          }),
          NOW,
          GRACE,
        ),
      ).toBe("keep-within-grace");
    }
  });

  /// A failure does not reclaim a worktree; only user action does.
  it("keeps an unarchived failed task's worktree at any age", () => {
    for (const agentState of ["unknown", "errored"] as const) {
      expect(
        classifyWorktree(
          ctx({
            agentState,
            phase: "closed",
            outcome: "error",
            finishedAt: new Date(NOW - GRACE * 100),
          }),
          NOW,
          GRACE,
        ),
      ).toBe("keep-task-failed");
    }
  });

  it("still ages off success and abandoned closures", () => {
    for (const outcome of ["success", "abandoned"] as const) {
      expect(
        classifyWorktree(
          ctx({
            agentState: "unknown",
            phase: "closed",
            outcome,
            finishedAt: new Date(NOW - GRACE * 10),
          }),
          NOW,
          GRACE,
        ),
      ).toBe("sweep-aged");
    }
  });

  it("ages off errored and unknown agents only after closed+grace", () => {
    for (const agentState of ["unknown", "errored"] as const) {
      expect(
        classifyWorktree(
          ctx({ agentState, phase: "closed", finishedAt: new Date(NOW - GRACE * 10) }),
          NOW,
          GRACE,
        ),
      ).toBe("sweep-aged");
    }
  });
});

describe("sweepDecisionIsSafe", () => {
  it("vetoes deletion for live, active, missing, and invalid contexts", () => {
    expect(
      sweepDecisionIsSafe(
        ctx({ agentState: "working", phase: "closed", finishedAt: new Date(NOW - GRACE * 10) }),
        "sweep-aged",
      ),
    ).toBe(false);
    expect(
      sweepDecisionIsSafe(ctx({ agentState: "unknown", phase: "execute" }), "sweep-aged"),
    ).toBe(false);
    expect(
      sweepDecisionIsSafe(ctx({ agentState: "unknown", taskState: "missing" }), "sweep-aged"),
    ).toBe(false);
    expect(
      sweepDecisionIsSafe(ctx({ agentState: "unknown", taskState: "invalid" }), "sweep-orphan"),
    ).toBe(false);
  });

  it("permits only a true orphan or closed aged dead owner", () => {
    const closed = ctx({
      agentState: "unknown",
      phase: "closed",
      finishedAt: new Date(NOW - GRACE * 10),
    });
    expect(sweepDecisionIsSafe(undefined, "sweep-orphan")).toBe(true);
    expect(sweepDecisionIsSafe(closed, "sweep-aged")).toBe(true);
  });

  /// The belt-and-braces half of the failed-task rule: even a forged verdict
  /// cannot delete a failed task's tree.
  it("vetoes a sweep verdict on a failed task", () => {
    expect(
      sweepDecisionIsSafe(
        ctx({
          agentState: "unknown",
          phase: "closed",
          outcome: "error",
          finishedAt: new Date(NOW - GRACE * 100),
        }),
        "sweep-aged",
      ),
    ).toBe(false);
  });

  it("never vetoes a classifier-produced decision across the matrix", () => {
    const outcomes: (TaskOutcome | null)[] = [null, ...taskOutcomeEnum];
    const states: AgentContext["taskState"][] = [
      null,
      ...taskPhaseEnum.flatMap((phase) =>
        outcomes.flatMap((outcome) => [
          { phase, finishedAt: null, outcome },
          { phase, finishedAt: new Date(NOW - GRACE * 10), outcome },
        ]),
      ),
    ];
    for (const agentState of agentStateEnum) {
      for (const taskState of states) {
        for (const errorArchived of [false, true]) {
          const candidate: AgentContext = {
            agentState,
            taskState,
            errorArchived,
            repoUrl: "https://github.com/o/r",
          };
          expect(sweepDecisionIsSafe(candidate, classifyWorktree(candidate, NOW, GRACE))).toBe(
            true,
          );
        }
      }
    }
  });
});
