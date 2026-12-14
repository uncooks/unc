import type { AppDb } from "@/server/db/client";
import type { ValidationFindingTarget } from "@/server/engine/findings";
import {
  validationTargetGateState,
  type ValidationTargetGateState,
} from "@/server/engine/findings";
import type { Tx } from "@/server/task-state/tx";

export interface ValidationCompletionGateInput {
  roundId: string;
  target: ValidationFindingTarget;
}

/** Read the canonical positive-transition predicate after a round settles. */
export function applyValidationCompletionGate(
  db: AppDb | Tx,
  taskId: string,
  input: ValidationCompletionGateInput,
): Promise<ValidationTargetGateState> {
  return validationTargetGateState(db, {
    taskId,
    roundId: input.roundId,
    target: input.target,
  });
}
