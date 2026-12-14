import { taskEntitySchema, type TaskEntity } from "@/lib/task-state/entity";
import { taskPresentationStateFromEntity } from "@/lib/task-state/presentation-dto";

export function taskEntityFixture(id: string, overrides: Partial<TaskEntity> = {}): TaskEntity {
  const now = new Date("2026-09-07T12:00:00Z");
  return taskEntitySchema.parse({
    id,
    projectId: "p-1",
    number: 1,
    slug: id,
    kind: "regular",
    source: "user",
    loopId: null,
    title: id,
    briefExcerpt: null,
    deliveryCode: "required",
    createdBy: "u-1",
    participantUserIds: overrides.participantUserIds ?? [overrides.createdBy ?? "u-1"],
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
    version: 1,
    updatedAt: now,
    ...overrides,
  });
}

export type TaskEntityPreset =
  | "setup"
  | "plan"
  | "execute"
  | "review"
  | "dormant"
  | "completed"
  | "cancelled"
  | "failed";

export function taskEntityPreset(
  preset: TaskEntityPreset,
  overrides: Partial<TaskEntity> = {},
): TaskEntity {
  const now = new Date("2026-09-07T12:00:00Z");
  const common: Partial<TaskEntity> = {
    agentWorking: false,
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
  };
  const id = overrides.id ?? `fixture-${preset}`;
  if (preset === "setup") {
    return taskEntityFixture(id, {
      ...common,
      phase: "setup",
      outcome: null,
      closure: null,
      planGate: "none",
      assessMode: "none",
      finishedAt: null,
      ...overrides,
    });
  }
  if (preset === "plan") {
    return taskEntityFixture(id, {
      ...common,
      phase: "plan",
      outcome: null,
      closure: null,
      planGate: "authoring",
      assessMode: "none",
      finishedAt: null,
      ...overrides,
    });
  }
  if (preset === "execute") {
    return taskEntityFixture(id, {
      ...common,
      phase: "execute",
      outcome: null,
      closure: null,
      planGate: "none",
      assessMode: "none",
      finishedAt: null,
      ...overrides,
    });
  }
  if (preset === "review" || preset === "dormant") {
    return taskEntityFixture(id, {
      ...common,
      phase: "assess",
      outcome: null,
      closure: null,
      planGate: "none",
      assessMode: preset === "review" ? "deliverable" : "dormant",
      finishedAt: null,
      ...overrides,
    });
  }
  const closure: NonNullable<TaskEntity["closure"]> =
    preset === "completed"
      ? { outcome: "success", cause: "user" }
      : preset === "cancelled"
        ? { outcome: "abandoned", cause: "user" }
        : { outcome: "error", cause: "other" };
  return taskEntityFixture(id, {
    ...common,
    phase: "closed",
    outcome: closure.outcome,
    closure,
    planGate: "none",
    assessMode: "none",
    finishedAt: now,
    ...overrides,
  });
}

export function taskSnapshotEnvelope(task: TaskEntity) {
  return {
    viewVersion: task.version,
    task: {
      ...task,
      origin: "ui" as const,
      schema: null,

      integrationOriginChannelKey: null,
      externalId: null,
      metadata: null,
      inputs: null,
      createdAt: task.updatedAt,
    },
    taskState: taskPresentationStateFromEntity(task),
    latestEventId: null,
  };
}
