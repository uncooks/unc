import { z } from "zod";

export const confidentialForgeChannelSchema = z.strictObject({
  channelId: z.uuid(),
  taskId: z.string(),
  targetKind: z.enum(["issue", "pr"]),
  number: z.number().int().positive(),
});
export type ConfidentialForgeChannel = z.infer<typeof confidentialForgeChannelSchema>;
