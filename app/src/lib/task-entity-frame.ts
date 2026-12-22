import { z } from "zod";
import { agentResourceUsageSchema } from "@/lib/agent-resource-usage";
import { taskEntityPatchJsonSchema } from "@/lib/task-state/entity";

export const taskEntityLazySliceEnum = [
  "plans",
  "todos",
  "results",
  "artifacts",
  "agents",
  "usage",
  "findings",
  "validation",
  "validationTargets",
  "taskMeta",
  "rollover",
  "runtime",
  "goal",
  "documents",
  "uncover",
  "projectSetup",
  "joinableRoles",
  "children",
] as const;
export type TaskEntityLazySlice = (typeof taskEntityLazySliceEnum)[number];

export const taskEntityActionTargetEnum = ["task.actions"] as const;

const wireDate = z.iso.datetime();

/**
 * Status fields of one `task.agentSlice` row (`AGENT_SLICE_STATUS_FIELDS`).
 * Dates travel as ISO strings; a diff carries only the changed fields.
 */
export const taskEntityAgentStatusPatchSchema = z
  .object({
    id: z.number().int(),
    state: z.string().optional(),
    hasProcess: z.boolean().optional(),
    resourceUsage: agentResourceUsageSchema.nullable().optional(),
    executionPaused: z.boolean().optional(),
    startPending: z.boolean().optional(),
    slotWait: z
      .object({
        runtimeId: z.string(),
        runtimeName: z.string(),
        reason: z.enum(["capacity", "limit_too_small"]),
      })
      .strict()
      .nullable()
      .optional(),
    hasStartOwner: z.boolean().optional(),
    startRequestedAt: wireDate.nullable().optional(),
    spawnIncarnationId: z.string().nullable().optional(),
    spawnTerminal: z.boolean().optional(),
    stopReason: z.string().nullable().optional(),
    hasSession: z.boolean().optional(),
    runtimeId: z.string().nullable().optional(),
    branchName: z.string().optional(),
    branchStatus: z
      .looseObject({ ahead: z.number(), behind: z.number(), base: z.string() })
      .nullable()
      .optional(),
    errorType: z.string().nullable().optional(),
    lastErrorKind: z.string().nullable().optional(),
    lastErrorMessage: z.string().nullable().optional(),
    retryNotBefore: wireDate.nullable().optional(),
    devServerUrl: z.string().nullable().optional(),
    playwrightSessions: z
      .array(z.looseObject({ name: z.string(), browser: z.string(), startedAt: z.number() }))
      .nullable()
      .optional(),
    runningMs: z.number().optional(),
    runningSince: wireDate.nullable().optional(),
    executionGeneration: z.number().int().optional(),
  })
  .strict();
export type TaskEntityAgentStatusPatch = z.infer<typeof taskEntityAgentStatusPatchSchema>;

const tokenCountsSchema = z
  .object({
    inputTokens: z.number(),
    outputTokens: z.number(),
    cacheReadTokens: z.number(),
    cacheWriteTokens: z.number(),
  })
  .strict();

/**
 * One agent's usage rows. `main: null` leaves the slice's row alone: it is the
 * per-message fallback for an agent without cumulative usage, which only a
 * fetch computes. `subagent`/`context: null` removes the row.
 */
export const taskEntityAgentUsagePatchSchema = z
  .object({
    agentId: z.number().int(),
    main: tokenCountsSchema.nullable(),
    subagent: tokenCountsSchema.extend({ runs: z.number() }).strict().nullable(),
    context: z
      .object({ tokensUsed: z.number(), tokensMax: z.number(), compactions: z.number() })
      .strict()
      .nullable(),
  })
  .strict();
export type TaskEntityAgentUsagePatch = z.infer<typeof taskEntityAgentUsagePatchSchema>;

export const taskEntityGoalChildExecutionPatchSchema = z
  .object({ runningMs: z.number(), openSince: z.array(wireDate) })
  .strict();
export type TaskEntityGoalChildExecutionPatch = z.infer<
  typeof taskEntityGoalChildExecutionPatchSchema
>;

/**
 * In-place update of `task.agentSlice`. `replace` carries every agent, every
 * usage entry and (goal tasks) the goal execution; otherwise only what changed
 * since `fromVersion`.
 */
export const taskEntityAgentPatchSchema = z
  .object({
    replace: z.boolean(),
    agents: z.array(taskEntityAgentStatusPatchSchema),
    usage: z.array(taskEntityAgentUsagePatchSchema),
    goalChildExecution: taskEntityGoalChildExecutionPatchSchema.optional(),
  })
  .strict();
export type TaskEntityAgentPatch = z.infer<typeof taskEntityAgentPatchSchema>;
export type TaskEntityActionTarget = (typeof taskEntityActionTargetEnum)[number];

/**
 * One committed task mutation. `entity: null` is a deletion tombstone and an
 * empty entity object is valid when only a lazy slice or action changed.
 */
export const taskEntityChangeFrameSchema = z
  .object({
    type: z.literal("TaskEntityChanged"),
    taskId: z.string().min(1),
    projectId: z.string().min(1),
    fromVersion: z.number().int().nonnegative().nullable(),
    toVersion: z.number().int().positive(),
    entity: taskEntityPatchJsonSchema.nullable(),
    lazySlices: z.array(z.enum(taskEntityLazySliceEnum)),
    actions: z.array(z.enum(taskEntityActionTargetEnum)),
    agentPatch: taskEntityAgentPatchSchema.optional(),
  })
  .strict()
  .superRefine((frame, ctx) => {
    if (frame.fromVersion !== null && frame.toVersion <= frame.fromVersion) {
      ctx.addIssue({
        code: "custom",
        path: ["toVersion"],
        message: "toVersion must advance fromVersion",
      });
    }
    if (frame.entity?.id !== undefined && frame.entity.id !== frame.taskId) {
      ctx.addIssue({ code: "custom", path: ["entity", "id"], message: "task id mismatch" });
    }
    if (frame.entity?.projectId !== undefined && frame.entity.projectId !== frame.projectId) {
      ctx.addIssue({
        code: "custom",
        path: ["entity", "projectId"],
        message: "project id mismatch",
      });
    }
    if (new Set(frame.lazySlices).size !== frame.lazySlices.length) {
      ctx.addIssue({ code: "custom", path: ["lazySlices"], message: "duplicate lazy slice" });
    }
    if (new Set(frame.actions).size !== frame.actions.length) {
      ctx.addIssue({ code: "custom", path: ["actions"], message: "duplicate action target" });
    }
    if (
      frame.entity !== null &&
      Object.keys(frame.entity).length === 0 &&
      frame.lazySlices.length === 0 &&
      frame.actions.length === 0 &&
      frame.agentPatch === undefined
    ) {
      ctx.addIssue({ code: "custom", path: ["entity"], message: "empty change frame" });
    }
  });

export type TaskEntityChangeFrame = z.infer<typeof taskEntityChangeFrameSchema>;

/**
 * The frame a subscriber that cannot apply `agentPatch` receives: the patched
 * parts become the lazy slices they would otherwise invalidate.
 */
export function withoutAgentPatch(frame: TaskEntityChangeFrame): TaskEntityChangeFrame {
  if (frame.agentPatch === undefined) return frame;
  const { agentPatch, ...legacy } = frame;
  const slices = new Set<TaskEntityLazySlice>(legacy.lazySlices);
  if (
    agentPatch.replace ||
    agentPatch.agents.length > 0 ||
    agentPatch.goalChildExecution !== undefined
  ) {
    slices.add("agents");
  }
  if (agentPatch.replace || agentPatch.usage.length > 0) slices.add("usage");
  return { ...legacy, lazySlices: taskEntityLazySliceEnum.filter((slice) => slices.has(slice)) };
}

export function serializeTaskEntityChangeFrame(frame: TaskEntityChangeFrame): string {
  return JSON.stringify(taskEntityChangeFrameSchema.parse(frame));
}
