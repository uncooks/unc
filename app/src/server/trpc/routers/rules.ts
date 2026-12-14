import crypto from "node:crypto";
import { assertTrpcMarkdownDiagrams } from "@/server/trpc/markdown-diagrams";
import { TRPCError } from "@trpc/server";
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";

import {
  AGENT_RULE_CONTENT_MAX,
  AGENT_RULE_NAME_MAX,
  COMMAND_GUARDRAIL_NAME_MAX,
  COMMAND_GUARDRAIL_REASON_MAX,
  MODEL_MATCH_MAX,
  ORDERED_PROJECT_ITEM_POSITION_MAX,
  commandPrefixSchema,
} from "@/lib/agent-rules";
import {
  AGENT_AUDIENCE_ALL,
  POLL_GUARDRAIL_LIMITS,
  audienceNamesFromMask,
  isAgentAudienceMask,
  parsePollGuardrailSettings,
  pollGuardrailModeSchema,
} from "@/lib/guardrails";
import {
  autoCompactTokensSchema,
  maxCompactionsSchema,
  projectModelMatchSchema,
} from "@/lib/model-compaction-policy";
import { projectCommandGuardrails } from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
import {
  PollGuardrailRevisionConflictError,
  updateProjectPollGuardrailSettings,
} from "@/server/engine/project-guardrails";
import {
  createPromptRule,
  deletePromptRule,
  listPromptRules,
  reorderPromptRules,
  updatePromptRule,
} from "@/server/engine/prompt-rules";
import {
  createProjectModel,
  deleteProjectModel,
  listProjectModels,
  updateProjectModel,
} from "@/server/engine/model-policy";
import { publishProjectModelChanged, publishPromptRuleChanged } from "@/server/engine/user-signals";
import { getProjectForUser } from "@/server/trpc/access";
import { withProjectConfigErrors } from "@/server/trpc/project-config-errors";
import { protectedProcedure, router } from "@/server/trpc/init";

const projectIdSchema = z.string().min(1);
const idSchema = z.string().min(1);
const nameSchema = z.string().trim().min(1).max(AGENT_RULE_NAME_MAX);
const commandNameSchema = z.string().trim().min(1).max(COMMAND_GUARDRAIL_NAME_MAX);
const ruleContentSchema = z.string().trim().min(1).max(AGENT_RULE_CONTENT_MAX);
const reasonSchema = z.string().trim().min(1).max(COMMAND_GUARDRAIL_REASON_MAX);
const modelMatchSchema = z.string().trim().max(MODEL_MATCH_MAX);

const audienceMaskSchema = z
  .number()
  .int()
  .min(1)
  .max(AGENT_AUDIENCE_ALL)
  .refine((value) => isAgentAudienceMask(value), "Select at least one valid audience");
const orderedIdsSchema = z
  .array(idSchema)
  .max(10_000)
  .superRefine((ids, ctx) => {
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({ code: "custom", message: "Rule order cannot contain duplicate ids" });
    }
  });

const promptRuleFields = {
  name: nameSchema,
  content: ruleContentSchema,
  modelMatch: modelMatchSchema,
  audienceMask: audienceMaskSchema,
};

const commandDenialFields = {
  name: commandNameSchema,
  reason: reasonSchema,
  commandPrefix: commandPrefixSchema,
  modelMatch: modelMatchSchema,
  audienceMask: audienceMaskSchema,
};

function isPollRevisionConflict(error: Error): boolean {
  if (error instanceof PollGuardrailRevisionConflictError) return true;
  return (
    error.name === "PollGuardrailRevisionConflictError" ||
    error.message.includes("PollGuardrailRevisionConflictError") ||
    error.message.includes("Polling settings changed")
  );
}

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

async function nextCommandDenialPosition(tx: Tx, projectId: string): Promise<number> {
  const rows = await tx
    .select({ id: projectCommandGuardrails.id, position: projectCommandGuardrails.position })
    .from(projectCommandGuardrails)
    .where(eq(projectCommandGuardrails.projectId, projectId))
    .orderBy(asc(projectCommandGuardrails.position), asc(projectCommandGuardrails.id))
    .for("update");
  const last = rows.at(-1)?.position;
  if (last == null) return 0;
  if (last < ORDERED_PROJECT_ITEM_POSITION_MAX) return last + 1;
  for (const [position, row] of rows.entries()) {
    await tx
      .update(projectCommandGuardrails)
      .set({ position })
      .where(
        and(
          eq(projectCommandGuardrails.projectId, projectId),
          eq(projectCommandGuardrails.id, row.id),
        ),
      );
  }
  return rows.length;
}

export const rulesRouter = router({
  listProjectModels: protectedProcedure
    .input(z.object({ projectId: projectIdSchema }))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      return listProjectModels(ctx.db, input.projectId);
    }),

  createProjectModel: protectedProcedure
    .input(
      z.object({
        projectId: projectIdSchema,
        modelMatch: projectModelMatchSchema,
        autoCompactTokens: autoCompactTokensSchema,
        maxCompactions: maxCompactionsSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const { projectId, ...fields } = input;
      const created = await withProjectConfigErrors(() =>
        createProjectModel(ctx.db, projectId, fields),
      );
      await publishProjectModelChanged(ctx.db, projectId);
      return created;
    }),

  updateProjectModel: protectedProcedure
    .input(
      z
        .object({
          projectId: projectIdSchema,
          id: idSchema,
          modelMatch: projectModelMatchSchema.optional(),
          autoCompactTokens: autoCompactTokensSchema.optional(),
          maxCompactions: maxCompactionsSchema.optional(),
        })
        .refine(
          ({ modelMatch, autoCompactTokens, maxCompactions }) =>
            modelMatch !== undefined ||
            autoCompactTokens !== undefined ||
            maxCompactions !== undefined,
          { message: "Provide at least one field to update" },
        ),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const { projectId, id, ...patch } = input;
      const updated = await withProjectConfigErrors(() =>
        updateProjectModel(ctx.db, projectId, id, patch),
      );
      await publishProjectModelChanged(ctx.db, projectId);
      return updated;
    }),

  toggleProjectModel: protectedProcedure
    .input(z.object({ projectId: projectIdSchema, id: idSchema, enabled: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const updated = await withProjectConfigErrors(() =>
        updateProjectModel(ctx.db, input.projectId, input.id, { enabled: input.enabled }),
      );
      await publishProjectModelChanged(ctx.db, input.projectId);
      return updated;
    }),

  deleteProjectModel: protectedProcedure
    .input(z.object({ projectId: projectIdSchema, id: idSchema }))
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await withProjectConfigErrors(() => deleteProjectModel(ctx.db, input.projectId, input.id));
      await publishProjectModelChanged(ctx.db, input.projectId);
      return { ok: true as const };
    }),

  listPromptRules: protectedProcedure
    .input(z.object({ projectId: projectIdSchema }))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      return listPromptRules(ctx.db, input.projectId);
    }),

  createPromptRule: protectedProcedure
    .input(z.object({ projectId: projectIdSchema, ...promptRuleFields }))
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertTrpcMarkdownDiagrams([{ field: "content", markdown: input.content }]);
      const { projectId, ...fields } = input;
      const created = await createPromptRule(ctx.db, projectId, fields);
      await publishPromptRuleChanged(ctx.db, projectId);
      return created;
    }),

  updatePromptRule: protectedProcedure
    .input(
      z
        .object({
          projectId: projectIdSchema,
          id: idSchema,
          name: promptRuleFields.name.optional(),
          content: promptRuleFields.content.optional(),
          modelMatch: promptRuleFields.modelMatch.optional(),
          audienceMask: promptRuleFields.audienceMask.optional(),
        })
        .refine(
          ({ name, content, modelMatch, audienceMask }) =>
            name !== undefined ||
            content !== undefined ||
            modelMatch !== undefined ||
            audienceMask !== undefined,
          { message: "Provide at least one field to update" },
        ),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertTrpcMarkdownDiagrams([{ field: "content", markdown: input.content }]);
      const { projectId, id, ...patch } = input;
      const updated = await withProjectConfigErrors(() =>
        updatePromptRule(ctx.db, projectId, id, patch),
      );
      await publishPromptRuleChanged(ctx.db, projectId);
      return updated;
    }),

  togglePromptRule: protectedProcedure
    .input(z.object({ projectId: projectIdSchema, id: idSchema, enabled: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const updated = await withProjectConfigErrors(() =>
        updatePromptRule(ctx.db, input.projectId, input.id, { enabled: input.enabled }),
      );
      await publishPromptRuleChanged(ctx.db, input.projectId);
      return updated;
    }),

  deletePromptRule: protectedProcedure
    .input(z.object({ projectId: projectIdSchema, id: idSchema }))
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await withProjectConfigErrors(() => deletePromptRule(ctx.db, input.projectId, input.id));
      await publishPromptRuleChanged(ctx.db, input.projectId);
      return { ok: true as const };
    }),

  reorderPromptRules: protectedProcedure
    .input(z.object({ projectId: projectIdSchema, orderedIds: orderedIdsSchema }))
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await withProjectConfigErrors(() =>
        reorderPromptRules(ctx.db, input.projectId, input.orderedIds),
      );
      await publishPromptRuleChanged(ctx.db, input.projectId);
      return { ok: true as const };
    }),

  listCommandDenials: protectedProcedure
    .input(z.object({ projectId: projectIdSchema }))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      return ctx.db
        .select()
        .from(projectCommandGuardrails)
        .where(eq(projectCommandGuardrails.projectId, input.projectId))
        .orderBy(asc(projectCommandGuardrails.position), asc(projectCommandGuardrails.id));
    }),

  createCommandDenial: protectedProcedure
    .input(z.object({ projectId: projectIdSchema, ...commandDenialFields }))
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      return ctx.db.transaction(async (tx) => {
        const id = crypto.randomUUID();
        const position = await nextCommandDenialPosition(tx, input.projectId);
        const [created] = await tx
          .insert(projectCommandGuardrails)
          .values({ id, position, enabled: true, ...input })
          .returning();
        return created;
      });
    }),

  updateCommandDenial: protectedProcedure
    .input(
      z
        .object({
          projectId: projectIdSchema,
          id: idSchema,
          name: commandDenialFields.name.optional(),
          reason: commandDenialFields.reason.optional(),
          commandPrefix: commandDenialFields.commandPrefix.optional(),
          modelMatch: commandDenialFields.modelMatch.optional(),
          audienceMask: commandDenialFields.audienceMask.optional(),
        })
        .refine(
          ({ name, reason, commandPrefix, modelMatch, audienceMask }) =>
            name !== undefined ||
            reason !== undefined ||
            commandPrefix !== undefined ||
            modelMatch !== undefined ||
            audienceMask !== undefined,
          { message: "Provide at least one field to update" },
        ),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [existing] = await ctx.db
        .select()
        .from(projectCommandGuardrails)
        .where(
          and(
            eq(projectCommandGuardrails.projectId, input.projectId),
            eq(projectCommandGuardrails.id, input.id),
          ),
        )
        .limit(1);
      if (!existing)
        throw new TRPCError({ code: "NOT_FOUND", message: "Command denial not found" });
      const patch: Partial<typeof projectCommandGuardrails.$inferInsert> = {};
      if (input.name !== undefined) patch.name = input.name;
      if (input.reason !== undefined) patch.reason = input.reason;
      if (input.commandPrefix !== undefined) patch.commandPrefix = [...input.commandPrefix];
      if (input.modelMatch !== undefined) patch.modelMatch = input.modelMatch;
      if (input.audienceMask !== undefined) patch.audienceMask = input.audienceMask;
      const changed = Object.entries(patch).some(([key, value]) => {
        const previous = existing[key as keyof typeof existing];
        return Array.isArray(value)
          ? !Array.isArray(previous) || value.join("\u0000") !== previous.join("\u0000")
          : previous !== value;
      });
      if (!changed) return existing;
      const [updated] = await ctx.db
        .update(projectCommandGuardrails)
        .set({ ...patch, updatedAt: new Date() })
        .where(
          and(
            eq(projectCommandGuardrails.projectId, input.projectId),
            eq(projectCommandGuardrails.id, input.id),
          ),
        )
        .returning();
      return updated;
    }),

  toggleCommandDenial: protectedProcedure
    .input(z.object({ projectId: projectIdSchema, id: idSchema, enabled: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [existing] = await ctx.db
        .select()
        .from(projectCommandGuardrails)
        .where(
          and(
            eq(projectCommandGuardrails.projectId, input.projectId),
            eq(projectCommandGuardrails.id, input.id),
          ),
        )
        .limit(1);
      if (!existing)
        throw new TRPCError({ code: "NOT_FOUND", message: "Command denial not found" });
      if (existing.enabled === input.enabled) return existing;
      const [updated] = await ctx.db
        .update(projectCommandGuardrails)
        .set({ enabled: input.enabled, updatedAt: new Date() })
        .where(
          and(
            eq(projectCommandGuardrails.projectId, input.projectId),
            eq(projectCommandGuardrails.id, input.id),
          ),
        )
        .returning();
      return updated;
    }),

  deleteCommandDenial: protectedProcedure
    .input(z.object({ projectId: projectIdSchema, id: idSchema }))
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const deleted = await ctx.db
        .delete(projectCommandGuardrails)
        .where(
          and(
            eq(projectCommandGuardrails.projectId, input.projectId),
            eq(projectCommandGuardrails.id, input.id),
          ),
        )
        .returning();
      if (deleted.length === 0) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Command denial not found" });
      }
      return { ok: true as const };
    }),

  reorderCommandDenials: protectedProcedure
    .input(z.object({ projectId: projectIdSchema, orderedIds: orderedIdsSchema }))
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await ctx.db.transaction(async (tx) => {
        const current = await tx
          .select({ id: projectCommandGuardrails.id })
          .from(projectCommandGuardrails)
          .where(eq(projectCommandGuardrails.projectId, input.projectId))
          .for("update");
        const currentIds = new Set(current.map(({ id }) => id));
        if (
          currentIds.size !== input.orderedIds.length ||
          input.orderedIds.some((id) => !currentIds.has(id))
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Order must contain every command denial",
          });
        }
        for (const [position, id] of input.orderedIds.entries()) {
          await tx
            .update(projectCommandGuardrails)
            .set({ position })
            .where(
              and(
                eq(projectCommandGuardrails.projectId, input.projectId),
                eq(projectCommandGuardrails.id, id),
              ),
            );
        }
      });
      return { ok: true as const };
    }),

  getPollSettings: protectedProcedure
    .input(z.object({ projectId: projectIdSchema }))
    .query(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      return parsePollGuardrailSettings(project.pollGuardrailSettings);
    }),

  updatePollSettings: protectedProcedure
    .input(
      z
        .object({
          projectId: projectIdSchema,
          expectedRevision: z.number().int().min(0).max(ORDERED_PROJECT_ITEM_POSITION_MAX),
          mode: pollGuardrailModeSchema,
          audienceMask: z.number().int().min(0).max(AGENT_AUDIENCE_ALL),
          windowMs: z
            .number()
            .int()
            .min(POLL_GUARDRAIL_LIMITS.windowMs.min)
            .max(POLL_GUARDRAIL_LIMITS.windowMs.max),
          nudgeThreshold: z
            .number()
            .int()
            .min(POLL_GUARDRAIL_LIMITS.nudgeThreshold.min)
            .max(POLL_GUARDRAIL_LIMITS.nudgeThreshold.max),
          interruptThreshold: z
            .number()
            .int()
            .min(POLL_GUARDRAIL_LIMITS.interruptThreshold.min)
            .max(POLL_GUARDRAIL_LIMITS.interruptThreshold.max),
          interruptDelayMs: z
            .number()
            .int()
            .min(POLL_GUARDRAIL_LIMITS.interruptDelayMs.min)
            .max(POLL_GUARDRAIL_LIMITS.interruptDelayMs.max),
        })
        .superRefine((settings, ctx) => {
          if (settings.mode !== "off" && settings.audienceMask === 0) {
            ctx.addIssue({
              code: "custom",
              path: ["audienceMask"],
              message: "Select at least one audience unless polling protection is off",
            });
          }
          if (settings.interruptThreshold < settings.nudgeThreshold + 1) {
            ctx.addIssue({
              code: "custom",
              path: ["interruptThreshold"],
              message: "Interrupt threshold must be greater than nudge threshold",
            });
          }
          if (settings.interruptDelayMs >= settings.windowMs) {
            ctx.addIssue({
              code: "custom",
              path: ["interruptDelayMs"],
              message: "Interrupt delay must be shorter than the polling window",
            });
          }
        }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      try {
        return await ctx.db.transaction(async (tx) => {
          try {
            const result = await updateProjectPollGuardrailSettings(tx, {
              projectId: input.projectId,
              expectedRevision: input.expectedRevision,
              conflictError: () =>
                new TRPCError({
                  code: "CONFLICT",
                  message: "Polling settings changed; refresh and try again",
                }),
              input: {
                mode: input.mode,
                audiences: audienceNamesFromMask(input.audienceMask),
                windowMs: input.windowMs,
                nudgeThreshold: input.nudgeThreshold,
                interruptThreshold: input.interruptThreshold,
                interruptDelayMs: input.interruptDelayMs,
              },
            });
            return result.settings;
          } catch (error) {
            if (error instanceof Error && isPollRevisionConflict(error)) {
              throw new TRPCError({
                code: "CONFLICT",
                message: "Polling settings changed; refresh and try again",
              });
            }
            throw error;
          }
        });
      } catch (error) {
        if (error instanceof Error && isPollRevisionConflict(error)) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "Polling settings changed; refresh and try again",
          });
        }
        throw error;
      }
    }),
});
