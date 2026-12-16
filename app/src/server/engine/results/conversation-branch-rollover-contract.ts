import { z } from "zod";
import { verifiedRepositoryOwnerSchema } from "@/server/git/verified-repository-owner";

export const conversationBranchRolloverPayloadSchema = z
  .object({
    resultId: z.string().min(1),
    attemptId: z.string().min(1),
    mergeSha: z.string().regex(/^[0-9a-f]{7,64}$/i),
    acceptedHeadSha: z.string().regex(/^[0-9a-f]{7,64}$/i),
    reviewId: z.string().min(1),
    acceptanceEventId: z.string().min(1),
    pinned: z
      .strictObject({
        accountId: z.string().min(1),
        projectId: z.string().min(1),
        remoteId: z.string().min(1),
        verifiedOwner: verifiedRepositoryOwnerSchema,
      })
      .optional(),
    repoUrl: z.string().min(1),
    gitProvider: z.enum(["github", "gitlab"]),
    baseBranch: z.string().min(1),
    runtimeId: z.string().min(1),
    participants: z.array(
      z
        .object({
          agentId: z.number().int().positive(),
          runtimeId: z.string().min(1).nullable(),
          generation: z.number().int().nonnegative(),
          incarnation: z.string().min(1).nullable(),
          sessionId: z.string().nullable(),
          branch: z.string().min(1),
          nextIncarnation: z.string().min(1),
          stopEffectId: z.string().min(1),
          wakeEffectId: z.string().min(1),
          needsStop: z.boolean(),
        })
        .strict(),
    ),
  })
  .strict();
