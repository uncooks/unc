import { z } from "zod";
import type {
  MemoryConflictMessageInput,
  MemoryConflictMessageVariant,
} from "../messages/memory-conflicts";
import type { MemoryConflictHead } from "./conflict-materialization";

export interface RepairCoordinatorNotice {
  variant: MemoryConflictMessageVariant;
  seqs: MemoryConflictMessageInput["seqs"];
  heads: readonly (MemoryConflictHead & { managerResolved?: true })[];
  resultAttemptId: string;
  noticeBacked?: true;
}
export interface RepairCoordinatorObligationInput {
  projectId: string;
  taskId: string;
  notice: RepairCoordinatorNotice;
}
export const repairCoordinatorPayloadSchema = z
  .object({
    projectId: z.string().min(1),
    notice: z
      .object({
        variant: z.enum(["task", "goal_child", "goal", "completion", "postmerge"]),
        seqs: z
          .array(
            z
              .object({
                seq: z.number().int().positive(),
                categories: z.array(z.string()),
                path: z.string().min(1),
                currentDescription: z.string().nullable().optional(),
                proposedDescription: z.string().nullable().optional(),
              })
              .strict(),
          )
          .min(1),
        heads: z
          .array(
            z
              .object({
                stageId: z.string().min(1),
                revision: z.number().int().positive(),
                seq: z.number().int().positive(),
                managerResolved: z.literal(true).optional(),
              })
              .strict(),
          )
          .min(1),
        resultAttemptId: z.string().min(1),
        noticeBacked: z.literal(true).optional(),
      })
      .strict(),
  })
  .strict();
