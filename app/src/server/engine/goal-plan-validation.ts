import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { readTaskLifecycleState } from "./task-lifecycle-state";
import { createHash } from "node:crypto";
import { and, eq, like } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { plans, tasks, validations } from "@/server/db/schema";
import { McpToolError } from "./mcp-tool-error";
import { prepareValidatorInstance } from "./goal-validator-instances";
import { openRound, type ValidationRoundPass } from "./validation-rounds";
import { planPassesForTarget } from "./validation";
import { publishTaskEntitySources } from "./user-signals";
import { publishInsertedTaskEvent } from "./events";
import { publishAndDispatchArmedSpawns } from "./spawn-repair";

export interface GoalPlanAuthority {
  origin: "goalie" | "browser";
  goalTaskId: string;
  planId: string;
  coordinator: { id: number; executionGeneration: number };
  validatorRoleId?: string;
  commandPrefix?: string;
  requestHash?: string;
}

export interface GoalPlanValidationInput {
  authority: GoalPlanAuthority;
  commandId: string;
  requesterUserId?: string;
  passes: readonly { roleSlug?: string; assignment: string }[];
}

/** Manual own-goal Plan admission; fresh passes provision inside the shared round transaction. */
export async function requestGoalPlanValidation(db: AppDb, input: GoalPlanValidationInput) {
  const authority = input.authority;
  const [task] = await db.select().from(tasks).where(eq(tasks.id, authority.goalTaskId)).limit(1);
  if (task?.kind !== "goal") throw new McpToolError("goal task not found");
  const target = { kind: "plan" as const, taskId: task.id, planId: authority.planId };
  const requester = {
    kind: authority.origin === "goalie" ? ("goalie" as const) : ("user" as const),
    validatorOwnerTaskId: task.id,
    requesterTaskId: task.id,
    ...(authority.origin === "goalie" ? { requestedByAgentId: authority.coordinator.id } : {}),
    ...(input.requesterUserId === undefined ? {} : { requesterUserId: input.requesterUserId }),
  };
  const commandPrefix = `goal-plan:${createHash("sha256").update(input.commandId).digest("hex")}:`;
  const requestHash = hashTaskStatePayload({
    authority,
    passes: input.passes,
    userId: input.requesterUserId,
  });
  const commandId = `${commandPrefix}${requestHash}`;
  const recorded = await db
    .select()
    .from(validations)
    .where(and(eq(validations.taskId, task.id), like(validations.commandId, `${commandPrefix}%`)))
    .orderBy(validations.attempt)
    .limit(1);
  if (recorded[0]) {
    if (recorded[0].roundId === null || recorded[0].commandId !== `${commandId}:1`)
      throw new McpToolError("validation command identity conflicts with another request");
    return { roundId: recorded[0].roundId, validationId: recorded[0].id, deduped: true };
  }
  const [plan] = await db
    .select({ approvalStatus: plans.approvalStatus })
    .from(plans)
    .where(and(eq(plans.id, target.planId), eq(plans.taskId, task.id), eq(plans.isCurrent, true)))
    .limit(1);
  if (
    plan?.approvalStatus !== "pending" ||
    (await readTaskLifecycleState(db, task.id))?.phase !== "plan"
  )
    throw new McpToolError("own goal Plan must be current and pending");
  if (authority.origin === "browser" && !input.requesterUserId)
    throw new McpToolError("goal validation requires a project member");
  const repairs = (await planPassesForTarget(db, target)).filter(
    (pass) => pass.purpose === "reverify",
  );
  const passes: ValidationRoundPass[] = [...repairs];
  // A goalie request runs on the fenced transaction: prepare one pass at a time.
  if (repairs.length === 0) {
    for (const pass of input.passes) {
      passes.push({
        ...pass,
        provision: await prepareValidatorInstance(db, {
          targetTaskId: task.id,
          ownerTaskId: task.id,
          ...(pass.roleSlug === undefined ? {} : { roleSlug: pass.roleSlug }),
        }),
      });
    }
  }
  const opened = await openRound(db, {
    target,
    requester,
    passes,
    commandId,
    goalPlanAuthority: { ...authority, commandPrefix, requestHash },
    ...(authority.origin === "browser" ? { participantUserId: input.requesterUserId } : {}),
  });
  for (const event of opened.assignmentEvents) await publishInsertedTaskEvent(db, event);
  await publishAndDispatchArmedSpawns(db, opened.armedSpawns);
  if (passes.some((pass) => pass.provision))
    await publishTaskEntitySources(db, [{ taskId: task.id, sources: ["agents"] }]);
  return {
    roundId: opened.roundId,
    validationId: opened.existingValidationId ?? opened.validations[0]?.validationId ?? "",
    deduped: opened.replayed ?? false,
  };
}
