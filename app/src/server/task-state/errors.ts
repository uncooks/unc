export class StaleTaskStateRevisionError extends Error {
  constructor(
    readonly taskId: string,
    readonly expectedRevision: number,
    readonly actualRevision: number,
  ) {
    super(
      `stale task-state revision for ${taskId}: expected ${String(expectedRevision)}, actual ${String(actualRevision)}`,
    );
    this.name = "StaleTaskStateRevisionError";
  }
}

export class TaskStateReplayConflictError extends Error {
  constructor(
    readonly taskId: string,
    readonly commandId: string,
  ) {
    super(`command ${commandId} was already used with a different payload for task ${taskId}`);
    this.name = "TaskStateReplayConflictError";
  }
}

export class IllegalTaskPhaseTransitionError extends Error {
  constructor(readonly detail: string) {
    super(detail);
    this.name = "IllegalTaskPhaseTransitionError";
  }
}
