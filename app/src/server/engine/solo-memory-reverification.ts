import { eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { tasks, validations } from "@/server/db/schema";
import { loadPendingValidationMemoryChanges } from "@/server/engine/memory/changelog-lines";
import { formatMemoryReverificationAssignment } from "@/server/engine/messages";
import type { PlannedValidationPass } from "@/server/engine/validation";
import { validationTargetRef } from "@/server/engine/validation-assignment";
import {
  reporterRoleSlug,
  type ValidationRoundRequester,
  type ValidationRoundTarget,
} from "@/server/engine/validation-rounds";
import { resolveValidatorRole } from "@/server/engine/validator-selection";
import type { Tx } from "@/server/task-state/tx";

/**
 * One re-verification pass over a solo task's memory changes no Result pass
 * has reviewed, on the reviewer of the task's newest settled pass of any kind.
 * Null when nothing changed, validation never reviewed this task, or the
 * automatic re-verification cutoff covers that pass.
 */
export async function soloMemoryReverificationPass(
  db: AppDb | Tx,
  target: Extract<ValidationRoundTarget, { kind: "result" }>,
  targetRef?: string,
): Promise<{ pass: PlannedValidationPass; newestChangelogId: string } | null> {
  const memory = await loadPendingValidationMemoryChanges(db, target.taskId);
  if (memory.lines.length === 0 || memory.reviewer === null || memory.newestChangelogId === null)
    return null;
  const [source] = await db
    .select({
      requestedRoleId: validations.requestedRoleId,
      requestedRoleSlug: validations.requestedRoleSlug,
      automaticReverificationCutoffValidationNumber:
        tasks.automaticReverificationCutoffValidationNumber,
    })
    .from(validations)
    .innerJoin(tasks, eq(tasks.id, validations.taskId))
    .where(eq(validations.id, memory.reviewer.validationId))
    .limit(1);
  if (!source) return null;
  if (
    source.automaticReverificationCutoffValidationNumber !== null &&
    memory.reviewer.number <= source.automaticReverificationCutoffValidationNumber
  )
    return null;
  const requester: ValidationRoundRequester = {
    kind: "system",
    validatorOwnerTaskId: target.taskId,
  };
  const assignment = formatMemoryReverificationAssignment(
    targetRef ?? (await validationTargetRef(db, target)),
  );
  const roleSlug = await reporterRoleSlug(db, target.taskId, source);
  if (roleSlug !== null) {
    return {
      newestChangelogId: memory.newestChangelogId,
      pass: {
        roleSlug,
        reverifyValidationId: memory.reviewer.validationId,
        purpose: "reverify",
        requester,
        lineageRootFindingIds: [],
        assignment,
      },
    };
  }
  // The reviewer's role is gone: any eligible validator role takes it fresh.
  const selected = await resolveValidatorRole(db, {
    targetTaskId: target.taskId,
    validatorOwnerTaskId: target.taskId,
  });
  if (!selected.ok) return null;
  return {
    newestChangelogId: memory.newestChangelogId,
    pass: {
      roleSlug: selected.role.slug,
      purpose: "reverify",
      requester,
      lineageRootFindingIds: [],
      assignment,
    },
  };
}
