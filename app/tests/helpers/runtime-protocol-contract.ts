import { z } from "zod";
import { gitPushIdSchema } from "@/server/runtime/protocol";

export const gitPushStatusResultSchema = z
  .object({
    pushId: gitPushIdSchema,
    running: z.boolean(),
  })
  .strict();
