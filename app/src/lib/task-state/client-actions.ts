import type { TaskActionKind } from "@/lib/task-state/dto";
import type { TaskAvailableAction } from "@/lib/task-state/presentation-dto";

export interface TaskActionList {
  availableActions: readonly TaskAvailableAction[];
}

export function renderedTaskAction(
  state: TaskActionList | null | undefined,
  kind: TaskActionKind,
  ownerId?: string | null,
): TaskAvailableAction | null {
  if (!state) return null;
  return (
    state.availableActions.find(
      (action) => action.kind === kind && (ownerId === undefined || action.ownerId === ownerId),
    ) ?? null
  );
}

/**
 * Why `kind` is not among the rendered actions: the state has not loaded, or
 * the current phase does not offer it. Names the phase and what is offered.
 */
export function missingTaskActionReason(
  state: (TaskActionList & { phase?: string }) | null | undefined,
  kind: TaskActionKind,
): string {
  if (!state) return "task state hasn't loaded yet";
  const offered =
    state.availableActions.length > 0
      ? state.availableActions.map((action) => action.kind).join(", ")
      : "none";
  const phase = state.phase ? ` while the task is in ${state.phase}` : "";
  return `${kind} is not offered${phase} (offered: ${offered})`;
}

export interface TaskActionAttempt {
  action: TaskAvailableAction;
  commandId: string;
}

export interface AbandonActionIdentityAttempt {
  action: { kind: "abandon"; ownerKind: "task"; ownerId: null };
  commandId: string;
}

export function resolveAbandonActionIdentityAttempt(
  current: AbandonActionIdentityAttempt | null,
  action: TaskAvailableAction,
  createCommandId: () => string,
): AbandonActionIdentityAttempt {
  if (action.kind !== "abandon" || action.ownerKind !== "task" || action.ownerId !== null) {
    throw new Error("Expected an exact abandon action");
  }
  if (current) return current;
  return {
    action: { kind: "abandon", ownerKind: "task", ownerId: null },
    commandId: createCommandId(),
  };
}

function sameAction(left: TaskAvailableAction, right: TaskAvailableAction): boolean {
  return (
    left.kind === right.kind && left.ownerKind === right.ownerKind && left.ownerId === right.ownerId
  );
}

export function resolveTaskActionAttempt(
  current: TaskActionAttempt | null,
  action: TaskAvailableAction,
  createCommandId: () => string,
): TaskActionAttempt {
  return current && sameAction(current.action, action)
    ? current
    : { action, commandId: createCommandId() };
}

export function isAmbiguousTaskActionFailure(
  data: object | null | undefined,
  shape: object | null | undefined,
): boolean {
  return data == null && shape == null;
}

export function taskActionAttemptAfterFailure<T extends { commandId: string }>(
  current: T | null,
  data: object | null | undefined,
  shape: object | null | undefined,
): T | null {
  return isAmbiguousTaskActionFailure(data, shape) ? current : null;
}
