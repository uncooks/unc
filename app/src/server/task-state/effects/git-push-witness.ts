import { z } from "zod";
import { verifiedRepositoryOwnerSchema } from "@/server/git/verified-repository-owner";

/** The SSH admission proof is durable, but contains no SSH credential. */
export const sshPushExecutionSchema = z
  .object({
    worktreePath: z.string().min(1).max(4096),
    expectedExecutionGeneration: z.number().int().nonnegative(),
    expectedSpawnIncarnationId: z.uuid(),
    verifiedOwner: verifiedRepositoryOwnerSchema,
  })
  .strict();
