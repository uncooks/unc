import { describe, expect, it } from "vitest";
import {
  AGENT_COLUMN_SOURCES,
  TASK_ENTITY_LAZY_SLICE_DEPENDENCIES,
  TASK_ENTITY_LIVE_FIELDS,
  taskEntityDependencySourceEnum,
  taskEntityImpactForSources,
} from "@/server/task-state/entity-dependencies";
import { recomputeTaskEntityFields } from "@/server/task-state/entity-recompute";
import { createTestDatabase, destroyTestDatabase, observeTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";

describe("task entity dependency inversion", () => {
  it("recomputes loop head identity for task identity writes", () => {
    expect(taskEntityImpactForSources(["tasks.identity"]).entityFields).toContain("loopId");
  });

  it("maps a volatile agent write without invalidating durable slices", () => {
    expect(taskEntityImpactForSources(["agents.live"])).toEqual({
      entityFields: [
        "agentWorking",
        "agentDreaming",
        "agentSlotWaiting",
        "degraded",
        "planValidationRunning",
        "codeValidationRunning",
        "quotaPausedUntil",
        "agentInputPending",
      ],
      internalFields: [],
      lazySlices: [],
      agentParts: [],
      actionsChanged: false,
    });
  });

  it("patches agent status, usage and goal execution in place instead of naming the agents slice", () => {
    expect(taskEntityImpactForSources(["agents.status"])).toMatchObject({
      lazySlices: [],
      agentParts: ["status"],
    });
    expect(taskEntityImpactForSources(["agents.usage"])).toMatchObject({
      lazySlices: ["usage"],
      agentParts: ["usage"],
    });
    expect(taskEntityImpactForSources(["agents.goal_execution"])).toMatchObject({
      lazySlices: [],
      agentParts: ["goalExecution"],
    });
    expect(taskEntityImpactForSources(["agents"]).agentParts).toEqual([
      "status",
      "usage",
      "goalExecution",
    ]);
    expect(TASK_ENTITY_LAZY_SLICE_DEPENDENCIES.agents).toEqual([
      "agents",
      "agents.detail",
      "projects.quota_policy",
      "tasks",
    ]);
  });

  it("maps exactly the agentSlice status columns to agents.status", () => {
    const status = Object.entries(AGENT_COLUMN_SOURCES)
      .filter(([, sources]) => (sources as readonly string[]).includes("agents.status"))
      .map(([column]) => column);
    expect(status).toEqual([
      "runtimeId",
      "executionGeneration",
      "state",
      "branchName",
      "pid",
      "sessionId",
      "turnIncarnationId",
      "runtimeSpawnTerminalIncarnationId",
      "stopReason",
      "errorType",
      "retryNotBefore",
      "lastErrorKind",
      "lastErrorMessage",
      "resourceUsage",
      "devServerUrl",
      "playwrightSessions",
      "runningMs",
      "runningSince",
      "branchStatus",
    ]);
    const detail = Object.entries(AGENT_COLUMN_SOURCES)
      .filter(([, sources]) => (sources as readonly string[]).includes("agents.detail"))
      .map(([column]) => column);
    expect(detail).toEqual([
      "id",
      "taskId",
      "roleId",
      "agentConfig",
      "wireName",
      "instanceIndex",
      "createdAt",
      "source",
    ]);
  });

  it("keeps a coarse source as a correctness-first fallback", () => {
    expect(taskEntityImpactForSources(["agents"]).lazySlices).toEqual([
      "agents",
      "usage",
      "validation",
      "joinableRoles",
    ]);
  });

  it("keeps validation and joinable roles off an agent state or detail change", () => {
    expect(taskEntityImpactForSources(["agents.live", "agents.detail"]).lazySlices).toEqual([
      "agents",
    ]);
    expect(taskEntityImpactForSources(["agents.roster"]).lazySlices).toEqual([
      "validation",
      "joinableRoles",
    ]);
  });

  it("maps only the agent identity columns to the roster source", () => {
    const roster = Object.entries(AGENT_COLUMN_SOURCES)
      .filter(([, sources]) => (sources as readonly string[]).includes("agents.roster"))
      .map(([column]) => column);
    expect(roster).toEqual(["id", "taskId", "roleId", "wireName", "instanceIndex"]);
  });

  it("keeps exact question and effect ids separate from their entity booleans", () => {
    expect(taskEntityImpactForSources(["todos"])).toEqual({
      entityFields: ["openUserQuestion"],
      internalFields: ["pendingUserQuestionIds"],
      lazySlices: ["todos"],
      agentParts: [],
      actionsChanged: true,
    });
    expect(taskEntityImpactForSources(["task_effects.runtime_input"])).toEqual({
      entityFields: ["hasAmbiguousRuntimeInputEffect"],
      internalFields: ["pendingRuntimeInputEffectIds"],
      lazySlices: [],
      agentParts: [],
      actionsChanged: true,
    });
  });

  it("maps Result mutations to both review fields", () => {
    expect(taskEntityImpactForSources(["result_attempts"])).toEqual({
      entityFields: [
        "reviewTargetId",
        "resultValidationOwed",
        "reviewChecksPending",
        "ciReportDueBy",
      ],
      internalFields: ["deliverableReviewOwner"],
      lazySlices: ["results", "validation", "validationTargets"],
      agentParts: [],
      actionsChanged: true,
    });
  });

  it("repaints only the CI handoff when its delivery settles", () => {
    expect(taskEntityImpactForSources(["integration_inbox_deliveries"])).toEqual({
      entityFields: ["ciOutcomeHandoff"],
      internalFields: [],
      lazySlices: [],
      agentParts: [],
      actionsChanged: false,
    });
    expect(taskEntityImpactForSources(["forge_ci_head_states"]).entityFields).toContain(
      "ciOutcomeHandoff",
    );
  });

  it("invalidates only Result review data for a validation-standing change", () => {
    expect(taskEntityImpactForSources(["result_attempts.validation_standing"])).toEqual({
      entityFields: ["resultValidationOwed"],
      internalFields: [],
      lazySlices: ["results", "validation"],
      agentParts: [],
      actionsChanged: true,
    });
  });

  it("invalidates validation targets when the active pass changes", () => {
    expect(taskEntityImpactForSources(["validations.active"])).toEqual({
      entityFields: [
        "planValidationRunning",
        "codeValidationRunning",
        "reviewChecksPending",
        "ciReportDueBy",
      ],
      internalFields: ["activePlanValidationRoundId", "activeResultValidationRoundId"],
      lazySlices: ["plans", "results", "validation", "validationTargets"],
      agentParts: [],
      actionsChanged: true,
    });
  });

  it("names the findings slice for a finding-decision write, without the reducer", () => {
    const impact = taskEntityImpactForSources(["validations.detail"]);
    expect(impact.lazySlices).toContain("findings");

    // The counterweight: `task.findingDecisionCards` reads no task phase, so a
    // plain phase transition must not name it. The reducer case below pins the
    // exact slice list that would break if `findings` picked up `reducer`.
    expect(taskEntityImpactForSources(["reducer"]).lazySlices).not.toContain("findings");
  });

  it("maps a reducer change to every reducer field and every live field", () => {
    const impact = taskEntityImpactForSources(["reducer"]);
    expect([...impact.entityFields].sort()).toEqual(
      [
        "cycle",
        "phase",
        "outcome",
        "closure",
        "planGate",
        "assessMode",
        "pausedAt",
        "pausedBy",
        "phaseChangedAt",
        "finishedAt",
        ...TASK_ENTITY_LIVE_FIELDS,
      ].sort(),
    );
    expect(impact.internalFields).toEqual([
      "currentPlanId",
      "activePlanValidationRoundId",
      "activeResultValidationRoundId",
      "pendingUserQuestionIds",
      "pendingRuntimeInputEffectIds",
      "deliverableReviewOwner",
    ]);
    expect(impact.lazySlices).toEqual([
      "plans",
      "results",
      "validation",
      "validationTargets",
      "rollover",
      "documents",
      "joinableRoles",
    ]);
    expect(impact.actionsChanged).toBe(true);
  });

  it("unions and deduplicates sources without changing registry order", () => {
    const impact = taskEntityImpactForSources([
      "todos.questions",
      "agents.live",
      "todos.questions",
    ]);
    expect(impact.entityFields).toEqual([
      "agentWorking",
      "agentDreaming",
      "agentSlotWaiting",
      "degraded",
      "openUserQuestion",
      "planValidationRunning",
      "codeValidationRunning",
      "quotaPausedUntil",
      "agentInputPending",
    ]);
    expect(impact.internalFields).toEqual(["pendingUserQuestionIds"]);
    expect(impact.lazySlices).toEqual(["todos"]);
    expect(impact.actionsChanged).toBe(true);
  });

  it("returns no dependents for an empty mutation", () => {
    expect(taskEntityImpactForSources([])).toEqual({
      entityFields: [],
      internalFields: [],
      lazySlices: [],
      agentParts: [],
      actionsChanged: false,
    });
  });

  it.each([
    ["artifacts", ["artifacts"]],
    ["artifacts.detail", ["artifacts", "validation"]],
    ["provider_event_receipts", ["artifacts"]],
    ["agents.goal_execution", []],
    ["task_effects.rollover", ["rollover"]],
    ["tasks.goal_policy", ["taskMeta"]],
    ["task_channels", ["results", "taskMeta"]],
    ["account_integration_entities.channel_name", ["taskMeta"]],
    ["project_webhook_destinations.name", ["taskMeta"]],
    ["documents", ["documents"]],
    ["document_changelog", ["documents"]],
    ["document_proposals", ["documents"]],
    ["task_attachments", ["documents"]],
  ] as const)("maps %s to its exact lazy slices", (source, lazySlices) => {
    expect(taskEntityImpactForSources([source]).lazySlices).toEqual(lazySlices);
  });

  it("pins every new lazy slice dependency list", () => {
    expect(TASK_ENTITY_LAZY_SLICE_DEPENDENCIES.artifacts).toEqual([
      "artifacts",
      "artifacts.detail",
      "provider_event_receipts",
    ]);
    expect(TASK_ENTITY_LAZY_SLICE_DEPENDENCIES.validation).toEqual([
      "validations",
      "validations.active",
      "validations.detail",
      "plans.current",
      "plans.detail",
      "reducer",
      "artifacts.detail",
      "agents",
      "agents.roster",
      "task_results",
      "result_attempts",
      "result_attempts.validation_standing",
      "result_validation_links",
      "result_items",
      "tasks",
    ]);
    expect(TASK_ENTITY_LAZY_SLICE_DEPENDENCIES.validationTargets).toEqual([
      "validations",
      "validations.active",
      "validations.detail",
      "plans.current",
      "plans.detail",
      "result_attempts",
      "task_results",
      "reducer",
    ]);
    expect(TASK_ENTITY_LAZY_SLICE_DEPENDENCIES.taskMeta).toEqual([
      "tasks",
      "tasks.goal_policy",
      "task_channels",
      "account_integration_entities.channel_name",
      "project_webhook_destinations.name",
    ]);
    expect(TASK_ENTITY_LAZY_SLICE_DEPENDENCIES.rollover).toEqual([
      "task_effects.rollover",
      "reducer",
    ]);
    expect(TASK_ENTITY_LAZY_SLICE_DEPENDENCIES.runtime).toEqual(["tasks"]);
    expect(TASK_ENTITY_LAZY_SLICE_DEPENDENCIES.goal).toEqual([]);
    expect(TASK_ENTITY_LAZY_SLICE_DEPENDENCIES.documents).toEqual([
      "documents",
      "document_revisions",
      "document_changelog",
      "document_proposals",
      "task_attachments",
      "reducer",
    ]);
    expect(TASK_ENTITY_LAZY_SLICE_DEPENDENCIES.projectSetup).toEqual([]);
    expect(TASK_ENTITY_LAZY_SLICE_DEPENDENCIES.joinableRoles).toEqual([
      "agents",
      "agents.roster",
      "reducer",
      "tasks",
    ]);
  });

  it("maps goal execution columns to the parent-goal source", () => {
    for (const column of ["id", "taskId", "state", "runningSince", "runningMs"] as const) {
      expect(AGENT_COLUMN_SOURCES[column]).toContain("agents.goal_execution");
    }
  });

  it("recomputes a scoped impact with one SELECT", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
      const observed = observeTestDatabase(pglite);
      const impact = taskEntityImpactForSources(["agents.live"]);

      const result = await observed.db.transaction((tx) =>
        recomputeTaskEntityFields(tx, fixture.taskId, impact),
      );

      expect(result).toEqual({
        redNotifiedAt: null,
        entity: {
          agentWorking: true,
          agentDreaming: false,
          agentSlotWaiting: false,
          degraded: false,
          planValidationRunning: false,
          codeValidationRunning: false,
          quotaPausedUntil: null,
          agentInputPending: false,
        },
        internal: {},
      });
      const selects = observed.queries.filter((query) => /^select\b/i.test(query.sql));
      expect(selects).toHaveLength(1);
      expect(selects[0]?.sql).not.toContain('join "queues"');
      expect(selects[0]?.sql).not.toContain('from "todos"');
      expect(selects[0]?.sql).not.toContain('from "task_effects"');
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("runs the full projection as one statement", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, {
        withWorker: false,
        coordinatorState: "working",
        taskTitle: "",
      });
      const observed = observeTestDatabase(pglite);
      const impact = taskEntityImpactForSources(taskEntityDependencySourceEnum);

      const result = await observed.db.transaction((tx) =>
        recomputeTaskEntityFields(tx, fixture.taskId, impact),
      );

      expect(result?.entity).toMatchObject({
        id: fixture.taskId,
        title: "",
        briefExcerpt: null,
        agentWorking: true,
        reviewTargetId: null,
      });
      expect(result?.internal).toMatchObject({
        currentPlanId: null,
        pendingUserQuestionIds: [],
        pendingRuntimeInputEffectIds: [],
        deliverableReviewOwner: null,
      });
      expect(observed.queries.filter((query) => /^select\b/i.test(query.sql))).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
