import type { AppDb } from "@/server/db/client";
import type { TaskDeliveryCode, TaskKind, ValidationEffort } from "@/server/db/schema";
import { taskSupportsValidation } from "@/lib/validation-effort";
import { resolveHasValidator } from "@/server/engine/task-views";
import { readUiPrefs } from "@/server/ui/ui-prefs";
import type { Tx } from "@/server/task-state/tx";

/**
 * The user's preferred validation effort to write onto a task that a browser
 * user creates with, or switches to, `workflowId`. Returns `null` when nothing
 * should change: the task already has an effort, cannot carry one
 * (`taskSupportsValidation`), the workflow has no validator by the same `resolveHasValidator`
 * rule that gates `setValidationEffort`, or the preference is `off`.
 *
 * A caller that writes the result onto an existing task must also clear
 * `automaticReverificationCutoffValidationNumber`, as every off-to-non-off
 * effort transition does.
 */
export async function preferredValidationEffort(
  db: AppDb | Tx,
  input: {
    userId: string;
    taskId: string;
    kind: TaskKind;
    deliveryCode: TaskDeliveryCode;
    currentEffort: ValidationEffort;
    workflowId: string | null;
  },
): Promise<ValidationEffort | null> {
  if (input.currentEffort !== "off") return null;
  if (!taskSupportsValidation(input)) return null;
  if (input.workflowId === null) return null;
  const { validationEffort } = await readUiPrefs(db, input.userId);
  if (validationEffort === "off") return null;
  const hasValidator = await resolveHasValidator(db, {
    id: input.taskId,
    workflowId: input.workflowId,
    kind: input.kind,
  });
  return hasValidator ? validationEffort : null;
}
