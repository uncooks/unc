import { TRPCError } from "@trpc/server";
import * as z from "zod";
import {
  autoCompactTokensSchema,
  DEFAULT_AUTO_COMPACT_TOKENS,
  DEFAULT_MAX_COMPACTIONS,
  maxCompactionsSchema,
  projectModelMatchSchema,
} from "@/lib/model-compaction-policy";
import { validatorMaxTodosSchema } from "@/lib/project-session-policy";
import type { AppDb } from "@/server/db/client";
import { McpToolError } from "@/server/engine/delivery";
import {
  createProjectModel,
  deleteProjectModel,
  findProjectModelByMatch,
  getProjectSessionPolicy,
  listProjectModels,
  updateProjectModel,
  updateProjectSessionPolicy,
} from "@/server/engine/model-policy";
import { isProjectConfigError } from "@/server/engine/project-config-error";
import { publishProjectChanged, publishProjectModelChanged } from "@/server/engine/user-signals";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import type { RunMutationTool, RunTool, ToolRegistrar } from "../register-tools";

/** Manager-only agent session policy and per-model compaction overrides. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- JSON payload aliases support implicit index signatures.
export type ModelPolicyData = {
  auto_resume_on_quota: boolean;
  validator_context_limit: number;
  default_auto_compact_tokens: number;
  default_max_compactions: number;
  overrides: {
    model_match: string;
    auto_compact_tokens: number;
    max_compactions: number;
    enabled: boolean;
  }[];
};

/** Turns engine and router refusals into tool errors; internal failures stay failures. */
async function settingsCall<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Error && isProjectConfigError(error)) {
      throw new McpToolError(error.message);
    }
    if (error instanceof TRPCError && error.code !== "INTERNAL_SERVER_ERROR") {
      throw new McpToolError(error.message);
    }
    throw error;
  }
}

const modelMatchRefSchema = z
  .string()
  .describe(
    'Model match of the override, as shown by get_model_policy; "" is the all-models entry',
  );

export function registerManagerModelTools(
  server: ToolRegistrar,
  db: AppDb,
  session: ResolvedMcpSession,
  runTool: RunTool,
  runMutationTool: RunMutationTool,
): void {
  const { projectId } = session;
  const modelsChanged = {
    postCommit: (rootDb: AppDb) => publishProjectModelChanged(rootDb, projectId),
  };

  /* ——— Model policy ——— */

  server.registerTool(
    "get_model_policy",
    {
      description:
        "Show the project's agent session policy: auto-resume after a quota reset, the validator context limit, and per-model compaction overrides.",
      inputSchema: {},
    },
    async (input: Record<string, never>) =>
      runTool("get_model_policy", input, async (): Promise<ModelPolicyData> => {
        const policy = await settingsCall(() => getProjectSessionPolicy(db, projectId));
        const overrides = await listProjectModels(db, projectId);
        return {
          auto_resume_on_quota: policy.autoResumeOnQuota,
          validator_context_limit: policy.validatorMaxTodos,
          default_auto_compact_tokens: DEFAULT_AUTO_COMPACT_TOKENS,
          default_max_compactions: DEFAULT_MAX_COMPACTIONS,
          overrides: overrides.map((row) => ({
            model_match: row.modelMatch,
            auto_compact_tokens: row.autoCompactTokens,
            max_compactions: row.maxCompactions,
            enabled: row.enabled,
          })),
        };
      }),
  );

  server.registerTool(
    "update_model_policy",
    {
      description:
        "Change auto-resume after a quota reset and/or the validator context limit (completed todos before an idle validator session is recycled).",
      inputSchema: {
        auto_resume_on_quota: z
          .boolean()
          .optional()
          .describe("Resume quota-paused agents once quota is replenished"),
        validator_context_limit: validatorMaxTodosSchema
          .optional()
          .describe(
            "Number of completed validator todos before an idle validator session is recycled",
          ),
      },
    },
    async (input: { auto_resume_on_quota?: boolean; validator_context_limit?: number }) =>
      runMutationTool(
        "update_model_policy",
        input,
        async (toolDb) => {
          if (
            input.auto_resume_on_quota === undefined &&
            input.validator_context_limit === undefined
          ) {
            throw new McpToolError("no fields to update");
          }
          await updateProjectSessionPolicy(toolDb, projectId, {
            autoResumeOnQuota: input.auto_resume_on_quota,
            validatorMaxTodos: input.validator_context_limit,
          });
          return { ok: true as const };
        },
        {
          projectLock: "no key update",
          postCommit: (rootDb) => publishProjectChanged(rootDb, projectId),
        },
      ),
  );

  server.registerTool(
    "create_model_compaction",
    {
      description:
        "Add a compaction override for models whose id contains any of the comma-separated match terms. The longest matching term across enabled overrides wins.",
      inputSchema: {
        model_match: projectModelMatchSchema.describe(
          'Comma-separated, case-insensitive model id substrings; "" matches every model',
        ),
        auto_compact_tokens: autoCompactTokensSchema.describe(
          "Context tokens at which Claude auto-compacts",
        ),
        max_compactions: maxCompactionsSchema
          .optional()
          .describe(`Defaults to ${String(DEFAULT_MAX_COMPACTIONS)}`),
      },
    },
    async (input: { model_match: string; auto_compact_tokens: number; max_compactions?: number }) =>
      runMutationTool(
        "create_model_compaction",
        input,
        async (toolDb) => {
          const created = await settingsCall(() =>
            createProjectModel(toolDb, projectId, {
              modelMatch: input.model_match,
              autoCompactTokens: input.auto_compact_tokens,
              maxCompactions: input.max_compactions ?? DEFAULT_MAX_COMPACTIONS,
            }),
          );
          return { model_match: created.modelMatch };
        },
        modelsChanged,
      ),
  );

  server.registerTool(
    "update_model_compaction",
    {
      description:
        "Change a compaction override's match, tokens, max compactions or enabled state. Omitted fields keep their value.",
      inputSchema: {
        model_match: modelMatchRefSchema,
        new_model_match: projectModelMatchSchema.optional(),
        auto_compact_tokens: autoCompactTokensSchema.optional(),
        max_compactions: maxCompactionsSchema.optional(),
        enabled: z.boolean().optional(),
      },
    },
    async (input: {
      model_match: string;
      new_model_match?: string;
      auto_compact_tokens?: number;
      max_compactions?: number;
      enabled?: boolean;
    }) =>
      runMutationTool(
        "update_model_compaction",
        input,
        async (toolDb) => {
          if (
            input.new_model_match === undefined &&
            input.auto_compact_tokens === undefined &&
            input.max_compactions === undefined &&
            input.enabled === undefined
          ) {
            throw new McpToolError("no fields to update");
          }
          await settingsCall(async () => {
            const row = await findProjectModelByMatch(toolDb, projectId, input.model_match);
            await updateProjectModel(toolDb, projectId, row.id, {
              modelMatch: input.new_model_match,
              autoCompactTokens: input.auto_compact_tokens,
              maxCompactions: input.max_compactions,
              enabled: input.enabled,
            });
          });
          return { ok: true as const };
        },
        modelsChanged,
      ),
  );

  server.registerTool(
    "delete_model_compaction",
    {
      description:
        "Delete a compaction override; matching models fall back to other overrides or the defaults.",
      inputSchema: { model_match: modelMatchRefSchema },
    },
    async (input: { model_match: string }) =>
      runMutationTool(
        "delete_model_compaction",
        input,
        async (toolDb) => {
          await settingsCall(async () => {
            const row = await findProjectModelByMatch(toolDb, projectId, input.model_match);
            await deleteProjectModel(toolDb, projectId, row.id);
          });
          return { ok: true as const };
        },
        modelsChanged,
      ),
  );
}
