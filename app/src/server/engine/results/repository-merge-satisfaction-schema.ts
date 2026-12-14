import { z } from "zod";
import { resultDocumentPublicationRefSchema } from "./document-publication-schema";

export const repositoryMergeSatisfactionSchema = z
  .object({
    receiptId: z.string().min(1),
    publicationId: z.string().min(1),
    reviewId: z.string().min(1),
    provider: z.enum(["github", "gitlab"]),
    providerPullRequestId: z.string().min(1),
    prNumber: z.number().int().positive(),
    headBranch: z.string().min(1),
    submittedHeadSha: z.string().min(1),
    terminalHeadSha: z.string().min(1),
    mergeCommitSha: z.string().min(1),
    reviewCommandId: z.string().min(1),
    reviewRequestHash: z.string().regex(/^[0-9a-f]{64}$/),
    memberMerge: z
      .object({
        commandRowId: z.string().min(1),
        actorUserId: z.string().min(1),
        commandId: z.string().min(1),
        requestHash: z.string().regex(/^[0-9a-f]{64}$/),
        /** The command's frozen Accept and publish choice. */
        documentPublication: resultDocumentPublicationRefSchema.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type ResultRepositoryMergeSatisfaction = z.infer<typeof repositoryMergeSatisfactionSchema>;
