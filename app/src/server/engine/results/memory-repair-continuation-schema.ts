import { z } from "zod";

export const managerResolvedMemoryHeadsSchema = z.array(
  z
    .object({
      stageId: z.string().min(1),
      revision: z.number().int().positive(),
      seq: z.number().int().positive(),
    })
    .strict(),
);
