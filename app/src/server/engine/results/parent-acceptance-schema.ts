import { z } from "zod";

export const collabParentAcceptanceSchema = z.strictObject({
  kind: z.literal("collab_parent"),
  parentTaskId: z.string().min(1),
  admissionId: z.string().min(1).nullable(),
  actorAgentId: z.number().int().positive(),
});
export type CollabParentAcceptance = z.infer<typeof collabParentAcceptanceSchema>;
