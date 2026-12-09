import { z } from "zod";

export const goalDocumentManifestEntrySchema = z
  .object({
    goalTaskId: z.string().min(1),
    headId: z.string().min(1),
    documentId: z.string().min(1),
    proposalId: z.string().min(1),
    generation: z.number().int().positive(),
    publicationProposalId: z.string().min(1).optional(),
  })
  .strict();
export type GoalDocumentManifestEntry = z.infer<typeof goalDocumentManifestEntrySchema>;

export const goalDocumentPublicationActorSchema = z
  .object({
    agentId: z.number().int().positive(),
    cycle: z.number().int().positive(),
    acceptingUserId: z.string().min(1).nullable(),
  })
  .strict();
export type GoalDocumentPublicationActor = z.infer<typeof goalDocumentPublicationActorSchema>;

export function goalDocumentSelectedProposalId(entry: GoalDocumentManifestEntry): string {
  return entry.publicationProposalId ?? entry.proposalId;
}

export function resultDocumentApplicationActionId(
  attemptId: string,
  proposalId: string,
  entry?: GoalDocumentManifestEntry,
): string {
  return entry
    ? `result-goal-document-apply:${attemptId}:${entry.headId}:${String(entry.generation)}`
    : `result-document-apply:${attemptId}:${proposalId}`;
}

/** LIKE patterns for every action id `resultDocumentApplicationActionId` mints for one attempt. */
export function resultDocumentApplicationActionIdPatterns(attemptId: string): [string, string] {
  return [`result-document-apply:${attemptId}:%`, `result-goal-document-apply:${attemptId}:%`];
}

export const goalDocumentRepairRecordSchema = z
  .object({
    goalTaskId: z.string().min(1),
    headId: z.string().min(1),
    documentId: z.string().min(1),
    headProposalId: z.string().min(1),
    headGeneration: z.number().int().positive(),
    currentRevisionId: z.string().min(1),
    currentRevisionRef: z.string().min(1),
    headProposalRef: z.string().min(1),
  })
  .strict();
export type GoalDocumentRepairRecord = z.infer<typeof goalDocumentRepairRecordSchema>;
