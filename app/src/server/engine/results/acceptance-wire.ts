import { collabParentAcceptanceSchema } from "./parent-acceptance-schema";
import { z } from "zod";
import { commandIngressSchema } from "@/lib/task-state/commands";
import { resultDocumentPublicationRefSchema } from "./document-publication-schema";

export const resultAcceptanceWireSchema = z
  .object({
    taskId: z.string().min(1),
    resultId: z.string().min(1),
    attemptId: z.string().min(1),
    actor: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("user"), id: z.string().min(1) }).strict(),
      z.object({ kind: z.literal("agent"), id: z.number().int().positive() }).strict(),
      z.object({ kind: z.literal("system"), ingress: commandIngressSchema }).strict(),
      z.object({ kind: z.literal("provider") }).strict(),
    ]),
    decision: z.literal("accept"),
    commandId: z.string().min(1),
    expectedRevision: z.number().int().positive().optional(),
    expectedCycle: z.number().int().positive().optional(),
    parentAcceptance: collabParentAcceptanceSchema.optional(),
    goalAcceptance: z
      .object({
        goalTaskId: z.string().min(1),
        goalieProcess: z
          .object({
            executionGeneration: z.number().int().nonnegative(),
            spawnIncarnationId: z.string().min(1).nullable(),
          })
          .strict(),
        acceptedHeadSha: z.string().min(1),
        mergeSha: z.string().min(1),
        branchFence: z
          .object({
            taskId: z.string().min(1),
            coordinatorAgentId: z.number().int().positive(),
            executionGeneration: z.number().int().nonnegative(),
            branch: z.string().min(1),
            headSha: z.string().min(1),
            revision: z.number().int().nonnegative(),
            freezeToken: z.string().min(1),
          })
          .strict(),
        ingressRequestHash: z.string().optional(),
      })
      .strict()
      .optional(),
    memberMergeEvidence: z
      .strictObject({
        prNumber: z.number().int().positive(),
        branch: z.string().min(1),
        submittedHeadSha: z.string().min(1),
        acceptedHeadSha: z.string().min(1),
        mergeSha: z.string().min(1),
      })
      .optional(),
    memberMergeClaim: z
      .strictObject({ commandRowId: z.string().min(1), claimToken: z.string().min(1) })
      .optional(),
    documentPublication: resultDocumentPublicationRefSchema.optional(),
    /** Accept and close: frozen so a deferred document application still closes. */
    closeTask: z.literal(true).optional(),
  })
  .strict();

/** Validate before serialization, then omit present undefined optionals from durable inert data. */
export function serializeResultAcceptance(
  value: z.input<typeof resultAcceptanceWireSchema>,
): z.infer<typeof resultAcceptanceWireSchema> {
  const evidence = value.goalAcceptance;
  const parsed = resultAcceptanceWireSchema.parse({
    ...value,
    ...(evidence
      ? {
          goalAcceptance: {
            ...evidence,
            branchFence: {
              taskId: evidence.branchFence.taskId,
              coordinatorAgentId: evidence.branchFence.coordinatorAgentId,
              executionGeneration: evidence.branchFence.executionGeneration,
              branch: evidence.branchFence.branch,
              headSha: evidence.branchFence.headSha,
              revision: evidence.branchFence.revision,
              freezeToken: evidence.branchFence.freezeToken,
            },
          },
        }
      : {}),
  });
  return resultAcceptanceWireSchema.parse(JSON.parse(JSON.stringify(parsed)));
}
