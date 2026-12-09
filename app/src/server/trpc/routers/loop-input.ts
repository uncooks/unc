import { maxRecordKeys } from "@/lib/record-key-count";
import { MAX_AGENT_OVERRIDES } from "@/server/trpc/input-bounds";
import { z } from "zod";
import { jsonValueSchema } from "@/lib/json-value";
import { TASK_SNAPSHOT_SCHEMA } from "@/server/integrations/routing/template-language/schema";
import { normalizeBranchTemplate } from "@/server/integrations/routing/template-language/structured";
import { agentConfigSchema } from "@/server/runtime/protocol";
import {
  DEFAULT_LOOP_MAX_REPEATS,
  LOOP_MAX_REPEATS_LIMIT,
  LOOP_RUNTIME_ROUTINGS,
} from "@/server/db/json-types";

const MAX_LOOP_EVENT_TYPES = 100;
const MAX_LOOP_OBJECT_KEYS = 1000;

export const jsonObjectSchema = z
  .record(z.string(), jsonValueSchema)
  .check(maxRecordKeys(MAX_LOOP_OBJECT_KEYS));
const afterClose = z
  .discriminatedUnion("mode", [
    z.strictObject({ mode: z.literal("stop"), ttlDays: z.number().int().min(0).max(365) }),
    z.strictObject({ mode: z.literal("reopen"), ttlDays: z.number().int().min(1).max(365) }),
  ])
  .describe(
    "What a matching event does after the task closed: stop = start fresh work, reopen = reopen the closed task. ttlDays bounds how long the closed task stays linked.",
  );

const PLACEHOLDERS =
  "Supports placeholders {event.<path>} and {payload.<path>}; list_loop_options provider=<p> lists the paths.";
const DESTINATION_FIELDS = Object.entries(TASK_SNAPSHOT_SCHEMA.properties ?? {})
  .map(([key, field]) => `task.${key} (${field.type}): ${field.description ?? ""}`)
  .join("; ");
const DESTINATION_PLACEHOLDERS = `${PLACEHOLDERS} Also supports {task.<field>} from the resolved existing task (not the event source), before applying the event. Unavailable values render empty. Task fields alone do not satisfy the message content requirement: use literal text, event.text, or an event content path. ${DESTINATION_FIELDS}.`;
const followup = z.strictObject({
  enabled: z.boolean(),
  message: z.string().max(65536).describe(DESTINATION_PLACEHOLDERS),
});
const repeatsFollowup = followup.extend({
  max: z
    .number()
    .int()
    .min(1)
    .max(LOOP_MAX_REPEATS_LIMIT)
    .nullable()
    .default(DEFAULT_LOOP_MAX_REPEATS)
    .describe("Max repeat events routing accepts for one task; null = unlimited."),
});
export const triggerSchema = z.strictObject({
  provider: z.string().min(1).max(200),
  eventTypes: z
    .array(z.string().min(1).max(200))
    .min(1)
    .max(MAX_LOOP_EVENT_TYPES)
    .refine((types) => new Set(types).size === types.length, "Duplicate event types"),
  subtype: z.string().min(1).max(200).optional(),
  filter: jsonValueSchema
    .default({})
    .describe(
      "Provider-side event filter keyed by the event type's filter fields (list_loop_options: trigger.filter fields).",
    ),
  routingKey: z
    .string()
    .min(1)
    .max(512)
    .optional()
    .describe(
      "Exclusive routing value (e.g. a channel) for event types flagged 'routing key': events carrying it route only to loops owning it.",
    ),
  conditions: z
    .array(
      z.strictObject({
        path: z
          .string()
          .max(512)
          .describe("Dotted field path such as event.text or payload.channel."),
        op: z.enum(["eq", "neq", "contains", "startsWith", "matches", "exists", "in"]),
        value: jsonValueSchema,
      }),
    )
    .max(100)
    .default([])
    .describe("All conditions must hold for the loop to match."),
  samplePayload: jsonValueSchema
    .optional()
    .describe(
      "Example payload; required only by event types flagged 'sample required' (e.g. webhooks), whose payload paths are inferred from it.",
    ),
  authorityConfig: jsonObjectSchema.describe(
    "Connection or trigger settings for the event type's authority kind; copy connection values from list_loop_options.",
  ),
});
const common = { name: z.string().trim().min(1).max(200), trigger: triggerSchema };
const createFields = {
  ...common,
  action: z.literal("create"),
  trigger: triggerSchema.extend({
    conditions: triggerSchema.shape.conditions.describe(
      "All conditions must hold. Only event and payload paths are allowed for create loops.",
    ),
  }),
  runAsUserId: z.string().min(1),
  workflowId: z.string().min(1),
  runtimeId: z.string().min(1).nullable().default(null),
  runtimeRouting: z
    .enum(LOOP_RUNTIME_ROUTINGS)
    .default("runtime")
    .describe(
      "runtime = a fixed runtime; initiator = the requester's eligible Dedicated runtime, with no fallback.",
    ),
  labelId: z.string().min(1).nullable().optional(),
  config: z.strictObject({
    title: z.string().min(1).max(65536).describe(`Created task title. ${PLACEHOLDERS}`),
    brief: z.string().max(65536).default("").describe(`Created task brief. ${PLACEHOLDERS}`),
    content: z.string().max(65536).default("").describe(`Created task content. ${PLACEHOLDERS}`),
    product: z.enum(["code", "other"]).default("other"),
    requirePlanApproval: z.boolean().default(false),
    validationEffort: z.enum(["off", "light", "medium", "full"]).default("off"),
    runDevServer: z.boolean().default(false),
    coordinatorAgentOverride: agentConfigSchema.nullable().default(null),
    workerAgentOverrides: z
      .record(z.string().min(1), agentConfigSchema)
      .check(maxRecordKeys(MAX_AGENT_OVERRIDES))
      .default({}),
    baseBranch: z
      .string()
      .nullable()
      .default(null)
      .transform((raw, ctx) => {
        const normalized = normalizeBranchTemplate(raw);
        if (!normalized.ok) {
          ctx.addIssue({ code: "custom", message: normalized.reason });
          return z.NEVER;
        }
        return normalized.value;
      }),
    workOn: z
      .enum(["new_branch", "trigger_pr_head"])
      .default("new_branch")
      .describe(
        "Code tasks: new_branch = branch from baseBranch; trigger_pr_head = work on the triggering PR's head (event types flagged 'work on PR head').",
      ),
    dedupeKeyTemplate: z
      .string()
      .max(65536)
      .nullable()
      .default(null)
      .describe(
        `Events rendering the same key reach the same open task instead of creating a new one. ${PLACEHOLDERS}`,
      ),
    followups: z
      .strictObject({ repeats: repeatsFollowup, replies: followup })
      .default({
        repeats: { enabled: false, message: "", max: DEFAULT_LOOP_MAX_REPEATS },
        replies: { enabled: false, message: "" },
      })
      .describe(
        `Messages sent to the existing task: repeats = a later event with the same dedupe key; replies = replies in the task's conversation. ${DESTINATION_PLACEHOLDERS}`,
      ),
    afterClose: afterClose.default({ mode: "stop", ttlDays: 7 }),
    channels: z
      .array(
        z.union([
          z
            .strictObject({ triggerOrigin: z.literal(true), result: z.boolean() })
            .describe(
              "The conversation that fired the trigger (Slack thread, PR); valid only for event types flagged 'trigger channel'.",
            ),
          z
            .strictObject({
              provider: z.string().min(1),
              kind: z.string().min(1),
              destination: jsonObjectSchema,
              result: z.boolean(),
              triggerOrigin: z.boolean(),
            })
            .describe(
              "A fixed destination; copy provider/kind/destination from list_loop_options channel destinations.",
            ),
        ]),
      )
      .max(50)
      .default([])
      .describe(
        "Conversations attached to every created task; the task can post there, and result=true also delivers its Result there.",
      ),
  }),
};
const followUpFields = {
  ...common,
  action: z.literal("follow_up"),
  trigger: triggerSchema.extend({
    conditions: triggerSchema.shape.conditions.describe(
      `All conditions must hold. Follow-up conditions may also use task.<field> after the destination is resolved; a failed condition skips the candidate. Unavailable values match exists:false. ${DESTINATION_FIELDS}.`,
    ),
  }),
  runAsUserId: z.string().min(1).nullable().optional(),
  config: z.strictObject({
    ownerResolver: z
      .string()
      .min(1)
      .max(1024)
      .describe(
        "How the existing task is found; one of the event type's follow-up resolver keys from list_loop_options.",
      ),
    messages: z
      .record(z.string().min(1), z.string().max(65536))
      .check(maxRecordKeys(MAX_LOOP_EVENT_TYPES))
      .describe(
        `Message sent to the owning task, keyed by event type. ${DESTINATION_PLACEHOLDERS}`,
      ),
    channelReplies: z
      .string()
      .max(65536)
      .default("")
      .describe(`Reply to the existing task. ${DESTINATION_PLACEHOLDERS}`),
    attachAsChannel: z.boolean().default(false),
    afterClose: afterClose.default({ mode: "reopen", ttlDays: 7 }),
  }),
};
export const createLoopInput = z.discriminatedUnion("action", [
  z.strictObject({ projectId: z.string().min(1), ...createFields }),
  z.strictObject({ projectId: z.string().min(1), ...followUpFields }),
]);
export const publishLoopInput = z.discriminatedUnion("action", [
  z.strictObject({ loopId: z.uuid(), ...createFields }),
  z.strictObject({ loopId: z.uuid(), ...followUpFields }),
]);
export type LoopDefinition = z.infer<typeof createLoopInput> | z.infer<typeof publishLoopInput>;
