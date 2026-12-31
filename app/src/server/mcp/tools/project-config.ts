import * as z from "zod";

import { AGENT_RULE_CONTENT_MAX, AGENT_RULE_NAME_MAX, MODEL_MATCH_MAX } from "@/lib/agent-rules";
import {
  AGENT_AUDIENCE_ALL,
  AGENT_AUDIENCES,
  audienceMaskFromNames,
  audienceNamesFromMask,
} from "@/lib/guardrails";
import type { AppDb } from "@/server/db/client";
import { McpToolError } from "@/server/engine/delivery";
import {
  createDocumentKind,
  deleteDocumentKind,
  findDocumentKindByName,
  updateDocumentKind,
} from "@/server/engine/document-kinds";
import { isProjectConfigError } from "@/server/engine/project-config-error";
import {
  createPromptRule,
  deletePromptRule,
  listPromptRules,
  reorderPromptRules,
  updatePromptRule,
} from "@/server/engine/prompt-rules";
import {
  createTaskLabel,
  deleteTaskLabel,
  findTaskLabelByName,
  labelDescriptionSchema,
  labelNameSchema,
  listTaskLabels,
  updateTaskLabel,
} from "@/server/engine/task-labels";
import {
  publishDocumentChanged,
  publishPromptRuleChanged,
  publishTaskLabelChanged,
} from "@/server/engine/user-signals";
import { documentKindNameSchema } from "@/server/mcp/document-schemas";
import { mcpNullableInput } from "@/server/mcp/input-schemas";
import {
  agentFilePathInputSchema,
  hasAtMostOneInput,
  hasExactlyOneInput,
  optionalInlineInput,
  requireInlineInput,
} from "@/server/mcp/path-inputs";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import {
  withMcpMeta,
  type RunMutationTool,
  type RunTool,
  type ToolRegistrar,
} from "../register-tools";

/**
 * Manager-only project settings that agents act through: prompt rules (Models
 * tab), task labels (Tasks tab) and document kind writes (Documents tab;
 * `list_document_kinds` is shared and registered with the document tools).
 * Persistence is the same engine code the settings UI's tRPC routers call.
 */

/** Runs a project-configuration helper, turning its refusals into tool errors. */
async function configCall<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Error && isProjectConfigError(error)) {
      throw new McpToolError(error.message);
    }
    throw error;
  }
}

const ruleNameSchema = z.string().trim().min(1).max(AGENT_RULE_NAME_MAX);
const ruleContentSchema = z.string().trim().min(1).max(AGENT_RULE_CONTENT_MAX);
const modelMatchSchema = z
  .string()
  .trim()
  .max(MODEL_MATCH_MAX)
  .describe(
    "Comma-separated, case-insensitive model id substrings the rule applies to; empty matches every model",
  );
const audiencesSchema = z.array(z.enum(AGENT_AUDIENCES)).min(1);
const ruleIdSchema = z.string().min(1).describe("Rule id, as shown by list_prompt_rules");
const kindDescriptionSchema = z.string().min(1).max(500);

export function registerManagerProjectConfigTools(
  server: ToolRegistrar,
  db: AppDb,
  session: ResolvedMcpSession,
  runTool: RunTool,
  runMutationTool: RunMutationTool,
): void {
  const projectId = session.projectId;
  const runtime = session.source === "runtime";
  const afterCommit = (publish: (rootDb: AppDb, projectId: string) => Promise<void>) => ({
    postCommit: (rootDb: AppDb) => publish(rootDb, projectId),
  });

  /* ——— Prompt rules ——— */

  server.registerTool(
    "list_prompt_rules",
    {
      description:
        "List the project's prompt rules in injection order. A rule's content is added to the prompt of every matching agent (audience and model) at spawn.",
      inputSchema: {},
    },
    async (input: Record<string, never>) =>
      runTool("list_prompt_rules", input, async () => {
        const rules = await listPromptRules(db, projectId);
        return {
          rules: rules.map((rule, index) => ({
            order: index + 1,
            id: rule.id,
            name: rule.name,
            enabled: rule.enabled,
            audiences:
              rule.audienceMask === AGENT_AUDIENCE_ALL
                ? null
                : audienceNamesFromMask(rule.audienceMask),
            model_match: rule.modelMatch,
            content: rule.content,
          })),
        };
      }),
  );

  const createRuleShape = {
    name: ruleNameSchema.describe("Short rule title"),
    content: ruleContentSchema.describe("Rule text, markdown"),
    model_match: modelMatchSchema.optional(),
    audiences: audiencesSchema
      .optional()
      .describe("Agents the rule applies to. Defaults to every agent"),
    enabled: z.boolean().optional().describe("Defaults to true"),
  };
  const createRuleSchema = runtime
    ? z
        .strictObject({
          ...createRuleShape,
          content: createRuleShape.content.optional(),
          content_path: agentFilePathInputSchema.optional(),
        })
        .refine(
          (input) => hasExactlyOneInput(input.content, input.content_path),
          "Exactly one of content or content_path is required",
        )
    : z.strictObject(createRuleShape);

  server.registerTool(
    "create_prompt_rule",
    {
      description:
        "Add a prompt rule at the end of the order. It applies to agents spawned after the change.",
      inputSchema: createRuleSchema,
    },
    async (rawInput: {
      name: string;
      content?: string;
      content_path?: string;
      model_match?: string;
      audiences?: (typeof AGENT_AUDIENCES)[number][];
      enabled?: boolean;
    }) => {
      const input = {
        name: rawInput.name,
        content: requireInlineInput(
          rawInput.content,
          "content_path" in rawInput ? rawInput.content_path : undefined,
          "content_path",
        ),
        model_match: rawInput.model_match,
        audiences: rawInput.audiences,
        enabled: rawInput.enabled,
      };
      return runMutationTool(
        "create_prompt_rule",
        input,
        async (toolDb) => {
          const created = await createPromptRule(toolDb, projectId, {
            name: input.name,
            content: input.content,
            modelMatch: input.model_match ?? "",
            audienceMask: input.audiences
              ? audienceMaskFromNames(input.audiences)
              : AGENT_AUDIENCE_ALL,
            enabled: input.enabled,
          });
          const rules = await listPromptRules(toolDb, projectId);
          const order = rules.findIndex((rule) => rule.id === created.id) + 1;
          return { id: created.id, name: created.name, order };
        },
        afterCommit(publishPromptRuleChanged),
      );
    },
  );

  const updateRuleShape = {
    id: ruleIdSchema,
    name: ruleNameSchema.optional(),
    content: ruleContentSchema.optional().describe("Whole new rule text, markdown"),
    model_match: modelMatchSchema.optional(),
    audiences: mcpNullableInput(audiencesSchema)
      .optional()
      .describe("Agents the rule applies to. Null resets to every agent"),
    enabled: z.boolean().optional(),
  };
  const updateRuleSchema = runtime
    ? z
        .strictObject({ ...updateRuleShape, content_path: agentFilePathInputSchema.optional() })
        .refine(
          (input) => hasAtMostOneInput(input.content, input.content_path),
          "content and content_path are mutually exclusive",
        )
    : z.strictObject(updateRuleShape);

  server.registerTool(
    "update_prompt_rule",
    {
      description:
        "Change a prompt rule's name, content, model match, audiences or enabled state. Omitted fields keep their value.",
      inputSchema: updateRuleSchema,
    },
    async (rawInput: {
      id: string;
      name?: string;
      content?: string;
      content_path?: string;
      model_match?: string;
      audiences?: (typeof AGENT_AUDIENCES)[number][] | null;
      enabled?: boolean;
    }) => {
      const input = {
        id: rawInput.id,
        name: rawInput.name,
        content: optionalInlineInput(
          rawInput.content,
          "content_path" in rawInput ? rawInput.content_path : undefined,
          "content_path",
        ),
        model_match: rawInput.model_match,
        audiences: rawInput.audiences,
        enabled: rawInput.enabled,
      };
      return runMutationTool(
        "update_prompt_rule",
        input,
        async (toolDb) => {
          if (
            input.name === undefined &&
            input.content === undefined &&
            input.model_match === undefined &&
            input.audiences === undefined &&
            input.enabled === undefined
          ) {
            throw new McpToolError("no fields to update");
          }
          await configCall(() =>
            updatePromptRule(toolDb, projectId, input.id, {
              name: input.name,
              content: input.content,
              modelMatch: input.model_match,
              audienceMask:
                input.audiences === undefined
                  ? undefined
                  : input.audiences === null
                    ? AGENT_AUDIENCE_ALL
                    : audienceMaskFromNames(input.audiences),
              enabled: input.enabled,
            }),
          );
          return { ok: true as const };
        },
        afterCommit(publishPromptRuleChanged),
      );
    },
  );

  server.registerTool(
    "delete_prompt_rule",
    {
      description: "Delete a prompt rule. To keep it but stop injecting it, disable it instead.",
      inputSchema: { id: ruleIdSchema },
    },
    async (input: { id: string }) =>
      runMutationTool(
        "delete_prompt_rule",
        input,
        async (toolDb) => {
          const name = await configCall(() => deletePromptRule(toolDb, projectId, input.id));
          return withMcpMeta({ ok: true }, { rowTarget: { name } });
        },
        afterCommit(publishPromptRuleChanged),
      ),
  );

  server.registerTool(
    "reorder_prompt_rules",
    {
      description:
        "Set the injection order of the prompt rules. ordered_ids must list every rule id exactly once.",
      inputSchema: {
        ordered_ids: z.array(ruleIdSchema).max(10_000).describe("Every rule id, in the new order"),
      },
    },
    async (input: { ordered_ids: string[] }) =>
      runMutationTool(
        "reorder_prompt_rules",
        input,
        async (toolDb) => {
          await configCall(() => reorderPromptRules(toolDb, projectId, input.ordered_ids));
          return { ok: true as const };
        },
        afterCommit(publishPromptRuleChanged),
      ),
  );

  /* ——— Task labels ——— */

  server.registerTool(
    "list_task_labels",
    {
      description:
        "List the project's task labels, which group backlog tasks in the sidebar and are referenced by loops.",
      inputSchema: {},
    },
    async (input: Record<string, never>) =>
      runTool("list_task_labels", input, async () => {
        const labels = await listTaskLabels(db, projectId);
        return {
          labels: labels.map((label) => ({ name: label.name, description: label.description })),
        };
      }),
  );

  server.registerTool(
    "create_task_label",
    {
      description: "Create a task label. Names are unique within the project.",
      inputSchema: {
        name: labelNameSchema.describe("Label name"),
        description: labelDescriptionSchema.describe("What the label groups"),
      },
    },
    async (input: { name: string; description: string }) =>
      runMutationTool(
        "create_task_label",
        input,
        async (toolDb) => {
          const created = await configCall(() => createTaskLabel(toolDb, projectId, input));
          return { name: created.name };
        },
        afterCommit(publishTaskLabelChanged),
      ),
  );

  server.registerTool(
    "update_task_label",
    {
      description: "Rename or redescribe a task label. Tasks keep their label across a rename.",
      inputSchema: {
        name: z.string().min(1).describe("Current label name"),
        new_name: labelNameSchema.optional().describe("New label name"),
        description: labelDescriptionSchema.optional().describe("New description"),
      },
    },
    async (input: { name: string; new_name?: string; description?: string }) =>
      runMutationTool(
        "update_task_label",
        input,
        async (toolDb) => {
          if (input.new_name === undefined && input.description === undefined) {
            throw new McpToolError("no fields to update");
          }
          await configCall(async () => {
            const label = await findTaskLabelByName(toolDb, projectId, input.name);
            await updateTaskLabel(toolDb, projectId, label.id, {
              name: input.new_name ?? label.name,
              description: input.description ?? label.description,
            });
          });
          return { ok: true as const };
        },
        afterCommit(publishTaskLabelChanged),
      ),
  );

  server.registerTool(
    "delete_task_label",
    {
      description: "Delete a task label. Its tasks stay, without a label.",
      inputSchema: { name: z.string().min(1).describe("Label name") },
    },
    async (input: { name: string }) =>
      runMutationTool(
        "delete_task_label",
        input,
        async (toolDb) => {
          const { unlabeledTaskIds } = await configCall(async () => {
            const label = await findTaskLabelByName(toolDb, projectId, input.name);
            return deleteTaskLabel(toolDb, projectId, label.id);
          });
          return { ok: true as const, unlabeled_tasks: unlabeledTaskIds.length };
        },
        afterCommit(publishTaskLabelChanged),
      ),
  );

  /* ——— Document kinds ——— */

  server.registerTool(
    "create_document_kind",
    {
      description:
        "Create a document kind. Kinds categorize documents; names are lowercase and cannot be renamed later.",
      inputSchema: {
        name: documentKindNameSchema.describe("Kind name (lowercase letters and hyphens)"),
        description: kindDescriptionSchema.describe("What documents of this kind hold"),
      },
    },
    async (input: { name: string; description: string }) =>
      runMutationTool(
        "create_document_kind",
        input,
        async (toolDb) => {
          const created = await configCall(() => createDocumentKind(toolDb, projectId, input));
          return { name: created.name };
        },
        afterCommit(publishDocumentChanged),
      ),
  );

  server.registerTool(
    "update_document_kind",
    {
      description: "Update a document kind's description by name. Reserved kinds included.",
      inputSchema: {
        name: z.string().min(1).describe("Kind name"),
        description: kindDescriptionSchema.describe("New description"),
      },
    },
    async (input: { name: string; description: string }) =>
      runMutationTool(
        "update_document_kind",
        input,
        async (toolDb) => {
          await configCall(async () => {
            const kind = await findDocumentKindByName(toolDb, projectId, input.name);
            await updateDocumentKind(toolDb, projectId, kind.id, input.description);
          });
          return { ok: true as const };
        },
        afterCommit(publishDocumentChanged),
      ),
  );

  server.registerTool(
    "delete_document_kind",
    {
      description:
        "Delete a document kind by name. Refused for reserved kinds and for kinds documents still use.",
      inputSchema: { name: z.string().min(1).describe("Kind name") },
    },
    async (input: { name: string }) =>
      runMutationTool(
        "delete_document_kind",
        input,
        async (toolDb) => {
          await configCall(async () => {
            const kind = await findDocumentKindByName(toolDb, projectId, input.name);
            await deleteDocumentKind(toolDb, projectId, kind.id);
          });
          return { ok: true as const };
        },
        afterCommit(publishDocumentChanged),
      ),
  );
}
