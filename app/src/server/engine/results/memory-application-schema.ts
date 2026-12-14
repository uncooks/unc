import { z } from "zod";

export const resultMemoryApplicationSchema = z
  .object({
    ownerTaskId: z.string().min(1),
    destination: z.union([
      z.literal("shared"),
      z.object({ goalTaskId: z.string().min(1) }).strict(),
    ]),
    manifest: z.array(
      z.object({ stageId: z.string().min(1), revision: z.number().int().positive() }).strict(),
    ),
  })
  .strict();
export type ResultMemoryApplication = z.infer<typeof resultMemoryApplicationSchema>;
