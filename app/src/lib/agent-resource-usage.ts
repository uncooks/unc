import { z } from "zod";

export const agentResourceUsageSchema = z
  .object({
    rssBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    cpuPercent: z.number().nonnegative().nullable(),
  })
  .strict();

export type AgentResourceUsage = z.infer<typeof agentResourceUsageSchema>;
