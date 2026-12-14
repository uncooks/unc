import { z } from "zod";

const childTaskTransitionSchema = z.enum([
  "started",
  "plan_submitted",
  "result_submitted",
  "returned_to_work",
  "member_approved",
  "completed",
  "failed",
  "cancelled",
  "reopened",
  "crashed",
  "asked_question",
  "escalated_finding",
  "backlog_added",
  "replacement_failed",
  "retirement_failed",
  "validation_completed",
  "validation_stopped",
]);

export const childTaskTransitionPayloadSchema = z.strictObject({
  type: z.literal("ChildTaskTransition"),
  childTaskId: z.string().min(1).nullable(),
  transition: childTaskTransitionSchema,
  relatedTaskId: z.string().min(1).optional(),
  attemptId: z.string().min(1).optional(),
  planId: z.string().min(1).optional(),
});

export type ChildTaskTransitionPayload = Readonly<z.infer<typeof childTaskTransitionPayloadSchema>>;
