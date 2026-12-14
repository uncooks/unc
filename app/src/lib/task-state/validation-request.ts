import * as z from "zod";

const executionOwnerSchema = z
  .object({
    id: z.number().int().positive(),
    executionGeneration: z.number().int().nonnegative(),
  })
  .strict();

export const validationTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("plan"), planId: z.string().min(1) }).strict(),
  z
    .object({
      kind: z.literal("result_attempt"),
      resultId: z.string().min(1),
      attemptId: z.string().min(1),
    })
    .strict(),
  z.object({ kind: z.literal("repository_head"), commitSha: z.string().min(1) }).strict(),
]);

/**
 * Exact durable target, coordinator generation and validator role for a
 * manual validation command. The pass runs on a fresh instance of that role,
 * so no validator agent is part of the witness.
 */
export const regularValidationRequestSchema = z
  .object({
    target: validationTargetSchema,
    coordinator: executionOwnerSchema,
    validatorRoleId: z.string().min(1),
  })
  .strict();

export const goalPlanValidationRequestSchema = z
  .object({
    kind: z.literal("goal_plan"),
    target: z.object({ kind: z.literal("plan"), planId: z.string().min(1) }).strict(),
    coordinator: executionOwnerSchema,
    validatorRoleId: z.string().min(1),
  })
  .strict();
export const validationRequestSchema = z.union([
  regularValidationRequestSchema,
  goalPlanValidationRequestSchema,
]);
export type GoalPlanValidationRequest = z.infer<typeof goalPlanValidationRequestSchema>;
export type RegularValidationRequest = z.infer<typeof regularValidationRequestSchema>;

export function goalPlanValidationRequestFromSnapshot(input: {
  planId: string;
  coordinatorRoleId: string;
  validatorRoleId: string | null;
  agents: readonly RenderedAgent[];
}): GoalPlanValidationRequest | null {
  const coordinator = input.agents.find((agent) => agent.wireName === "coordinator");
  if (!coordinator || !input.validatorRoleId) return null;
  return {
    kind: "goal_plan",
    target: { kind: "plan", planId: input.planId },
    coordinator: { id: coordinator.id, executionGeneration: coordinator.executionGeneration },
    validatorRoleId: input.validatorRoleId,
  };
}

export type ValidationTarget = z.infer<typeof validationTargetSchema>;
export type ManualValidationRequest = z.infer<typeof validationRequestSchema>;
export type ValidationRequest = RegularValidationRequest;

export function sameValidationRequest(
  left: ManualValidationRequest,
  right: ManualValidationRequest,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

interface RenderedAgent {
  id: number;
  roleId: string;
  wireName: string;
  executionGeneration: number;
}

/**
 * The manual validation witness for the task's default validator role
 * (`defaultValidatorRoleId` on the validation slice). Null when the
 * coordinator or the validator role is absent.
 */
export function validationRequestFromSnapshot(input: {
  target: ValidationTarget;
  coordinatorRoleId: string;
  validatorRoleId: string | null;
  agents: readonly RenderedAgent[];
}): RegularValidationRequest | null {
  const coordinator = input.agents.find((agent) => agent.wireName === "coordinator");
  if (!coordinator || input.validatorRoleId === null) return null;
  return {
    target: input.target,
    coordinator: {
      id: coordinator.id,
      executionGeneration: coordinator.executionGeneration,
    },
    validatorRoleId: input.validatorRoleId,
  };
}

/**
 * Why a validation witness could not be built from the snapshot, naming the
 * missing role or agent. Null when both owners are present.
 */
export function validationOwnersRefusal(input: {
  coordinatorRoleId: string;
  validatorRoleId: string | null;
  agents: readonly RenderedAgent[];
}): string | null {
  if (!input.validatorRoleId) return "This workflow has no validator role configured";
  if (input.agents.some((agent) => agent.wireName === "coordinator")) return null;
  const wires = input.agents.length
    ? [...new Set(input.agents.map((agent) => agent.wireName))].join(", ")
    : "none";
  return `No agent on this task has wire name coordinator (agent wire names: ${wires})`;
}
