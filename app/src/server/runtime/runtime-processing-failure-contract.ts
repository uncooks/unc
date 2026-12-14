import { z } from "zod";
import { MAX_RUNTIME_AGENTS } from "@/lib/runtime-limits";

export const reportedProcessIdentitySchema = z
  .object({
    agentId: z.number().int().positive(),
    runtimeId: z.string().min(1),
    executionGeneration: z.number().int().nonnegative(),
    spawnIncarnationId: z.uuid(),
  })
  .strict();
export type ReportedProcessIdentity = z.infer<typeof reportedProcessIdentitySchema>;
export const reportedProcessIdentitiesSchema = z
  .array(reportedProcessIdentitySchema)
  .max(MAX_RUNTIME_AGENTS);
export const runtimeProcessingFailurePayloadSchema = z
  .object({
    signalId: z.uuid(),
    code: z.enum(["snapshot_task_group_skipped", "task_local_processing_failed"]),
    stage: z.string().min(1).max(128),
    agentId: z.number().int().positive().nullable(),
    reportedProcesses: reportedProcessIdentitiesSchema,
  })
  .strict();
export type RuntimeProcessingFailurePayload = z.infer<typeof runtimeProcessingFailurePayloadSchema>;
