import { describe, expect, it } from "vitest";
import {
  TASK_BRIEF_EXCERPT_MAX_LENGTH,
  taskEntityJsonSchema,
  taskEntityPatchJsonSchema,
  taskEntitySchema,
  type TaskEntity,
} from "@/lib/task-state/entity";
import { mergeTaskListDelta, taskMatchesListInput } from "@/lib/task-card-patch";
import { TaskEntityCache } from "@/lib/task-entity-cache";
import { type TaskStateCardProjection } from "@/lib/task-state/dto";
import { taskCardWireSchema, type TaskCardWire } from "@/lib/user-event-wire";
import { selectTaskArtifactInvalidation } from "@/lib/task-artifact-invalidation";
import { taskLinkStatusPresentation } from "@/lib/task-link-status";
import { taskEntityPreset } from "../helpers/task-entity";

describe("task-entity", () => {
  function entity(overrides: Partial<TaskEntity> = {}): TaskEntity {
    const now = new Date("2026-09-07T12:00:00.000Z");
    return {
      id: "task-1",
      projectId: "project-1",
      number: 1,
      slug: "task-1",
      kind: "regular",
      source: "user",
      loopId: null,
      title: "A task",
      briefExcerpt: null,
      deliveryCode: "required",
      createdBy: "user-1",
      participantUserIds: ["user-1"],
      relatedTaskId: null,
      labelId: null,
      textSeq: 0,
      goalTaskId: null,
      parentTaskId: null,
      userManaged: false,
      errorArchived: false,
      promotedToBacklogAt: null,
      progressPct: null,
      progressNote: null,
      cycle: 1,
      phase: "execute",
      outcome: null,
      closure: null,
      planGate: "none",
      assessMode: "none",
      phaseChangedAt: now,
      finishedAt: null,
      pausedAt: null,
      pausedBy: null,
      agentWorking: true,
      agentDreaming: false,
      agentSlotWaiting: false,
      degraded: false,
      codeTargetPushRefused: false,
      openUserQuestion: false,
      findingDecisionNeeded: false,
      ciRunning: false,
      hasAmbiguousRuntimeInputEffect: false,
      planValidationRunning: false,
      codeValidationRunning: false,
      quotaPausedUntil: null,
      followup: false,
      reviewTargetId: null,
      agentInputPending: false,
      resultValidationOwed: false,
      reviewChecksPending: false,
      ciReportDueBy: null,
      ciOutcomeHandoff: null,
      version: 7,
      updatedAt: now,
      ...overrides,
    };
  }

  describe("taskEntitySchema", () => {
    it("accepts the exact canonical shape and rejects card compatibility fields", () => {
      expect(taskEntitySchema.parse(entity())).toEqual(entity());
      expect(() => taskEntitySchema.parse({ ...entity(), state: {}, brief: "legacy" })).toThrow();
      expect(() => taskEntitySchema.parse({ ...entity(), recovery: true })).toThrow();
      for (const field of ["queueId", "queueName", "queuePosition", "queuedAt"]) {
        expect(taskEntitySchema.safeParse({ ...entity(), [field]: null }).success).toBe(false);
      }
    });

    it("bounds excerpts by Unicode characters without splitting surrogate pairs", () => {
      const exact = "😀".repeat(TASK_BRIEF_EXCERPT_MAX_LENGTH);
      expect(taskEntitySchema.parse(entity({ title: "", briefExcerpt: exact })).briefExcerpt).toBe(
        exact,
      );
      expect(() =>
        taskEntitySchema.parse(entity({ title: "", briefExcerpt: `${exact}😀` })),
      ).toThrow();
    });

    it("decodes the JSON codec to the same entity", () => {
      const value = entity({});
      expect(taskEntityJsonSchema.parse(JSON.parse(JSON.stringify(value)))).toEqual(value);
    });

    it.each(["regular", "goal", "manager", "collab"] as const)(
      "retains pause timestamps and attribution in %s cards and JSON patches",
      (kind) => {
        const pausedAt = new Date("2026-11-12T12:00:00.000Z");
        const value = entity({ kind, pausedAt, pausedBy: "user-1" });
        expect(taskEntitySchema.parse(value)).toEqual(value);
        expect(taskEntityJsonSchema.parse(JSON.parse(JSON.stringify(value)))).toEqual(value);
        expect(
          taskEntityPatchJsonSchema.parse({
            pausedAt: pausedAt.toISOString(),
            pausedBy: "user-1",
          }),
        ).toEqual({ pausedAt, pausedBy: "user-1" });
        expect(taskEntityPatchJsonSchema.parse({ pausedAt: null, pausedBy: null })).toEqual({
          pausedAt: null,
          pausedBy: null,
        });
      },
    );

    it.each([
      { pausedAt: new Date("2026-11-12T12:00:00Z"), pausedBy: null },
      { pausedAt: null, pausedBy: "user-1" },
    ])("rejects incoherent canonical pause metadata %j", (pause) => {
      const value = entity(pause);
      expect(taskEntitySchema.safeParse(value).success).toBe(false);
      expect(taskEntityJsonSchema.safeParse(JSON.parse(JSON.stringify(value))).success).toBe(false);
    });

    it("rejects terminal entities retaining pause metadata", () => {
      const closed = {
        ...taskEntityPreset("cancelled"),
        pausedAt: new Date("2026-11-12T12:00:00Z"),
        pausedBy: "user-1",
      };
      expect(taskEntitySchema.safeParse(closed).success).toBe(false);
      expect(taskEntityJsonSchema.safeParse(JSON.parse(JSON.stringify(closed))).success).toBe(
        false,
      );
    });
  });
});

describe("task-card-patch", () => {
  interface CardOverrides extends Partial<TaskCardWire> {
    state?: Partial<TaskStateCardProjection>;
    cardChangeSeq?: number;
  }

  function card(id: string, over: CardOverrides = {}): TaskCardWire {
    const { state: stateOverrides, cardChangeSeq, ...entityOverrides } = over;
    const state: TaskStateCardProjection = {
      revision: 1,
      cycle: 1,
      phase: "execute",
      outcome: null,
      closure: null,
      planGate: "none",
      assessMode: "none",
      attention: [],
      activity: ["working"],
      mode: [],
      health: "healthy",
      paused: false,
      pausedBy: null,
      ...stateOverrides,
    };
    const now = new Date("2026-09-07T12:00:00Z");
    return {
      id,
      projectId: "p-1",
      number: 1,
      slug: id,
      title: id,
      briefExcerpt: null,
      kind: "regular",
      source: "user",
      loopId: null,
      deliveryCode: "required",
      errorArchived: false,
      relatedTaskId: null,
      labelId: null,
      textSeq: 0,
      goalTaskId: null,
      parentTaskId: null,
      userManaged: false,
      createdBy: "u-1",
      participantUserIds: ["u-1"],
      promotedToBacklogAt: null,
      progressPct: null,
      progressNote: null,
      cycle: state.cycle,
      phase: state.phase,
      outcome: state.outcome,
      closure: state.closure,
      planGate: state.planGate,
      assessMode: state.assessMode,
      phaseChangedAt: now,
      finishedAt: state.phase === "closed" ? now : null,
      pausedAt: state.paused ? now : null,
      pausedBy: state.pausedBy,
      agentWorking: state.activity.includes("working"),
      agentDreaming: state.activity.includes("dreaming"),
      agentSlotWaiting: false,
      degraded: state.health === "degraded",
      codeTargetPushRefused: false,
      openUserQuestion: state.attention.includes("user_question"),
      findingDecisionNeeded: state.attention.includes("finding_decision"),
      ciRunning: state.activity.includes("ci"),
      hasAmbiguousRuntimeInputEffect:
        state.attention.includes("recovery") && state.health !== "degraded",
      planValidationRunning: state.activity.includes("plan_validation"),
      codeValidationRunning: state.activity.includes("code_validation"),
      quotaPausedUntil: state.mode.includes("quota_paused")
        ? new Date("2099-01-01T00:00:00Z")
        : null,
      followup: state.mode.includes("followup"),
      reviewTargetId: null,
      agentInputPending: false,
      resultValidationOwed: false,
      reviewChecksPending: false,
      ciReportDueBy: null,
      ciOutcomeHandoff: null,
      version: cardChangeSeq ?? 1,
      updatedAt: now,
      ...entityOverrides,
    };
  }

  describe("task card projection", () => {
    it("keeps a confirmed pause through stale unpaused cards and clears only on a newer resume", () => {
      const cache = new TaskEntityCache();
      const original = card("t1", { version: 4 });
      cache.hydrate("list", "list", { projectId: "p-1" }, [original]);
      const pausedAt = new Date("2026-11-12T12:00:00Z");
      const paused = { ...original, version: 5, pausedAt, pausedBy: "u-1" };
      expect(cache.apply("t1", paused)).toBe("applied");
      expect(cache.apply("t1", original)).toBe("ignored");
      expect((cache.materialize("list") as TaskCardWire[])[0]).toMatchObject({
        pausedAt,
        pausedBy: "u-1",
        phase: "execute",
      });
      expect(cache.apply("t1", { ...paused, version: 6, pausedAt: null, pausedBy: null })).toBe(
        "applied",
      );
      expect((cache.materialize("list") as TaskCardWire[])[0]).toMatchObject({
        pausedAt: null,
        pausedBy: null,
        phase: "execute",
      });
    });

    it("accepts the minimal date-free state", () => {
      const parsed = taskCardWireSchema.parse(card("t1"));
      expect(parsed).not.toHaveProperty("state");
      expect(parsed.phase).toBe("execute");
    });

    it("applies only a newer card version", () => {
      const cache = new TaskEntityCache();
      cache.hydrate("list", "list", { projectId: "p-1" }, [card("t1", { version: 4 })]);
      expect(cache.apply("t1", card("t1", { version: 3 }))).toBe("ignored");
      expect(cache.apply("t1", card("t1", { title: "new", version: 5 }))).toBe("applied");
      expect((cache.materialize("list") as TaskCardWire[])[0]?.title).toBe("new");
    });

    it("removes present cards and ignores absent insertions", () => {
      const cache = new TaskEntityCache();
      cache.hydrate("list", "list", { projectId: "p-1" }, [card("t1")]);
      expect(cache.apply("t1", null)).toBe("applied");
      expect(cache.materialize("list")).toEqual([]);
      expect(cache.apply("missing", { title: "partial", version: 2 })).toBe("invalid");
    });
  });

  describe("task list delta", () => {
    it("matches phase, archive, relation, and kind filters", () => {
      expect(taskMatchesListInput(card("t1"), {})).toBe(true);
      expect(
        taskMatchesListInput(
          card("t1", {
            state: {
              phase: "closed",
              outcome: "success",
              closure: { outcome: "success", cause: "user" },
              activity: [],
            },
          }),
          {},
        ),
      ).toBe(false);
      expect(
        taskMatchesListInput(card("t1", { relatedTaskId: "t0" }), { relatedTaskId: "t0" }),
      ).toBe(true);
      expect(taskMatchesListInput(card("t1", { kind: "manager" }), {})).toBe(false);
      expect(
        taskMatchesListInput(card("t1", { openUserQuestion: true }), {
          state: { attention: ["user_question"] },
        }),
      ).toBe(true);
      expect(taskMatchesListInput(card("t1"), { state: { attention: ["user_question"] } })).toBe(
        false,
      );
    });

    it("replaces, removes, and inserts matching cards in number order", () => {
      const list = [card("t2", { number: 2, version: 1 })];
      const result = mergeTaskListDelta(
        list,
        [
          card("t2", { number: 2, title: "changed", version: 2 }),
          card("t3", { number: 3, version: 3 }),
        ],
        { includeArchived: true },
      );
      expect(result).toEqual({
        needsRefetch: false,
        list: [
          expect.objectContaining({ id: "t3" }),
          expect.objectContaining({ title: "changed" }),
        ],
      });
    });

    it("requests a refetch for archive/reference membership ambiguity", () => {
      const result = mergeTaskListDelta(
        [card("t1")],
        [
          card("t1", {
            version: 2,
            state: {
              phase: "closed",
              outcome: "success",
              closure: { outcome: "success", cause: "user" },
              activity: [],
            },
          }),
        ],
        {},
      );
      expect(result).toEqual({ needsRefetch: true });
    });
  });
});

describe("task-artifact-invalidation", () => {
  const event = (id: string, type: string) => ({ id, payload: { type } });
  const select = (
    events: ReturnType<typeof event>[],
    maxJournalEventId: string | null = "B",
    seenEventIds = new Set<string>(),
    journalHydrated = true,
  ) => selectTaskArtifactInvalidation({ events, journalHydrated, maxJournalEventId, seenEventIds });
  describe("artifact invalidation event selection", () => {
    it("waits for journal hydration before treating socket catch-up as live", () => {
      const result = select([event("C", "ArtifactCreated")], null, new Set(), false);
      expect(result.invalidateArtifacts).toBe(false);
      expect([...result.observedEventIds]).toEqual([]);
    });
    it("ignores journal history and catch-up ids at or below the persisted cursor", () => {
      const result = select([event("A", "ArtifactCreated"), event("B", "WebhookCheckCompleted")]);
      expect(result.invalidateArtifacts).toBe(false);
      expect([...result.observedEventIds]).toEqual([]);
    });
    it.each([
      "ArtifactCreated",
      "WebhookCheckCompleted",
      "WebhookMergeConflict",
      "WebhookMergeabilityChanged",
    ])("invalidates for a new live %s event", (type) => {
      const result = select([event("C", type)]);
      expect(result.invalidateArtifacts).toBe(true);
      expect([...result.observedEventIds]).toEqual(["C"]);
    });
    it("dedupes seen and same-batch ids without mutating the caller's set", () => {
      const seen = new Set(["C"]);
      const result = select(
        [
          event("C", "ArtifactCreated"),
          event("D", "WebhookCheckCompleted"),
          event("D", "WebhookCheckCompleted"),
        ],
        "B",
        seen,
      );
      expect(result.invalidateArtifacts).toBe(true);
      expect([...result.observedEventIds]).toEqual(["D"]);
      expect([...seen]).toEqual(["C"]);
      expect(select([event("C", "ArtifactCreated")], "B", seen).invalidateArtifacts).toBe(false);
    });
    it("observes unrelated live events without invalidating artifacts", () => {
      const result = select([event("C", "AgentMessage")]);
      expect(result.invalidateArtifacts).toBe(false);
      expect([...result.observedEventIds]).toEqual(["C"]);
    });
    it("treats new events as live when the hydrated journal has no cursor", () => {
      expect(select([event("A", "ArtifactCreated")], null).invalidateArtifacts).toBe(true);
    });
  });
});

describe("task-link-status", () => {
  describe("task-link drawer status presentation", () => {
    it("shows real attention ahead of the parked conversation fallback", () => {
      expect(
        taskLinkStatusPresentation(taskEntityPreset("dormant", { openUserQuestion: true })),
      ).toEqual({ label: "Needs attention", tone: "attention" });
    });

    it("keeps an ordinary parked conversation idle", () => {
      expect(taskLinkStatusPresentation(taskEntityPreset("dormant"))).toEqual({
        label: "Idle",
        tone: "inactive",
      });
    });

    it("keeps a finite review task in review", () => {
      expect(taskLinkStatusPresentation(taskEntityPreset("review"))).toEqual({
        label: "Review",
        tone: "attention",
      });
    });

    it("keeps a failed task in the error state instead of relabeling it as pending", () => {
      expect(taskLinkStatusPresentation(taskEntityPreset("failed"))).toEqual({
        label: "Failed",
        tone: "error",
      });
    });
  });
});
