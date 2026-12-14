import { z } from "zod";

/** Decode-only vocabulary for persisted TaskStateTransition audit events. */
export const transitionGuardIdEnum = [
  "setup_to_plan_begin_authoring",
  "setup_to_execute_planless_start",
  "setup_to_closed_pre_start_abandon",
  "setup_to_closed_member_completion",
  "plan_to_execute_approved_release",
  "plan_to_closed",
  "execute_to_assess_quiescence",
  "execute_to_assess_goal_reached",
  "execute_to_assess_dormancy",
  "execute_to_closed",
  "assess_to_execute_resume",
  "assess_to_closed",
  "closed_to_plan_error_retry",
  "closed_to_execute_followup_or_retry",
] as const;
export const transitionGuardIdSchema = z.enum(transitionGuardIdEnum);
export const fixtureTransitionGuardId = "fixture_setup_to_preset" as const;
export const storedTransitionGuardIdSchema = z.union([
  transitionGuardIdSchema,
  z.literal(fixtureTransitionGuardId),
]);
