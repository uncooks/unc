import { LifecycleCorruptionError } from "@/server/lifecycle/reducer";
import { TaskStateReplayConflictError } from "@/server/task-state/errors";

export interface TaskLocalRuntimeProcessingSubject {
  taskId: string;
  agentId: number | null;
  taskCycle: number;
  stage: string;
}

/** A semantic failure at an exact, locked subject. Never infer this attribution from a message. */
export class TaskLocalRuntimeProcessingError extends Error {
  readonly taskId: string;
  readonly agentId: number | null;
  readonly taskCycle: number;
  readonly stage: string;

  constructor(subject: TaskLocalRuntimeProcessingSubject, cause: Error) {
    super(cause.message, { cause });
    this.name = "TaskLocalRuntimeProcessingError";
    this.taskId = subject.taskId;
    this.agentId = subject.agentId;
    this.taskCycle = subject.taskCycle;
    this.stage = subject.stage;
  }
}

/** Use only at a known single-subject operation, never around a multi-owner callback. */
export function asTaskLocalRuntimeProcessingError(
  error: Error,
  subject: TaskLocalRuntimeProcessingSubject,
): TaskLocalRuntimeProcessingError | null {
  if (error instanceof TaskLocalRuntimeProcessingError) {
    return error.taskId === subject.taskId &&
      error.agentId === subject.agentId &&
      error.taskCycle === subject.taskCycle
      ? error
      : null;
  }
  if (
    error instanceof LifecycleCorruptionError ||
    (error instanceof TaskStateReplayConflictError && error.taskId === subject.taskId)
  ) {
    return new TaskLocalRuntimeProcessingError(subject, error);
  }
  return null;
}
