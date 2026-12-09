import { z } from "zod";
import { RUNTIME_ADAPTER_IDS } from "@/lib/adapter-types";
import { jsonValueSchema } from "@/lib/json-value";

const taskKindSchema = z.enum(["regular", "manager", "goal", "collab"]);
const taskDeliveryCodeSchema = z.enum(["required", "not_required"]);
const taskResultRequirementSchema = z.enum(["required", "optional"]);
const taskOriginSchema = z.enum(["ui", "channel"]);
const validationEffortSchema = z.enum(["off", "light", "medium", "full"]);
const agentConfigSchema = z
  .object({
    type: z.enum(RUNTIME_ADAPTER_IDS),
    model: z.string().min(1).max(256),
    effort: z.string().min(1).max(256).optional(),
  })
  .strict();

/**
 * Date-bearing task row allowed in task snapshots and the `TaskViews.task`
 * slice. This is deliberately independent of the database row. In particular,
 * the legacy `status` and `finishedAt` columns are not accepted by this codec.
 */
export const clientTaskProjectionSchema = z
  .object({
    id: z.string(),
    slug: z.string(),
    projectId: z.string(),
    number: z.number().int(),
    kind: taskKindSchema,
    deliveryCode: taskDeliveryCodeSchema,
    resultRequirement: taskResultRequirementSchema,
    origin: taskOriginSchema,
    workflowId: z.string().nullable(),
    runtimeId: z.string().nullable(),
    relatedTaskId: z.string().nullable(),
    goalTaskId: z.string().nullable(),
    parentTaskId: z.string().nullable(),
    userManaged: z.boolean(),
    progressPct: z.number().int().nullable(),
    progressNote: z.string().nullable(),
    promotedToBacklogAt: z.date().nullable(),
    dormancyStartedAt: z.date().nullable(),
    dormancyBlockedReason: z.string().nullable(),
    ciGreenNotifiedAt: z.date().nullable(),
    goalMilestoneNotifiedAt: z.date().nullable(),
    title: z.string(),
    content: z.string(),
    brief: z.string(),
    requirePlanApproval: z.boolean(),
    runDevServer: z.boolean(),
    validationEffort: validationEffortSchema,
    goalChildValidationEffort: z.record(z.string(), validationEffortSchema).nullable(),
    baseBranch: z.string().nullable(),
    workerAgentOverrides: z.record(z.string(), agentConfigSchema).nullable(),
    dirty: z.boolean(),
    integrationOriginChannelKey: z.string().nullable(),
    createdBy: z.string(),
    participantUserIds: z.array(z.string().min(1)),
    eventsVisibleAfterId: z.string().nullable(),
    createdAt: z.date(),
    updatedAt: z.date(),
    cardChangeSeq: z.number().nullable(),
    errorArchivedAt: z.date().nullable(),
  })
  .strict();

export type ClientTaskProjection = z.infer<typeof clientTaskProjectionSchema>;

const slackOriginChannelKeySchema = z.tuple([
  z.literal("slack"),
  z.string().min(1),
  z.record(z.string(), jsonValueSchema),
]);

/** Presentation hint only; permalink lookup rechecks the exact core channel authority. */
export function isSlackOriginChannelKey(key: string | null): boolean {
  if (!key) return false;
  try {
    return slackOriginChannelKeySchema.safeParse(JSON.parse(key)).success;
  } catch {
    return false;
  }
}
