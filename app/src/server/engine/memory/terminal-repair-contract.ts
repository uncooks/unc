import { z } from "zod";
import { successClosureCauseSchema } from "@/lib/task-state/axes";

export const terminalMemoryRepairPayloadSchema = z
  .object({
    projectId: z.string().min(1),
    closureStamp: z.object({ kind: z.literal("success"), stamp: z.iso.datetime() }).strict(),
    closedCycle: z.number().int().positive(),
    closureCause: successClosureCauseSchema,
    heads: z
      .array(
        z
          .object({
            stageId: z.string().min(1),
            revision: z.number().int().positive(),
            seq: z.number().int().positive(),
          })
          .strict(),
      )
      .min(1),
    repairCycle: z.number().int().positive().nullable(),
    repairOnly: z.boolean(),
  })
  .strict();

export interface TerminalMemoryRepairAuthority {
  effectId: string;
  leaseToken: string;
}
