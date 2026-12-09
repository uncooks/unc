import { assertMarkdownDiagrams, type MarkdownField } from "@/server/diagrams/mermaid-check";
import type * as z from "zod";
import type { JsonValue } from "@/lib/json-value";
import { normalizeMarkdown } from "@/lib/normalize-markdown";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import type { MCP_PAUSE_TOOL_POLICIES } from "./pause-gate";
import type { ToolRegistrar } from "./register-tools";
import type { ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";

/**
 * Which input fields of a tool hold markdown that people read rendered
 * (`MarkdownView` / Milkdown): its mermaid diagrams must parse before the tool
 * runs. Inputs reach this point after the runtime expanded `*_path` fields
 * into their inline twin, so `submit_plan.path` is the plan itself.
 */
type ToolInput = Record<string, JsonValue>;
type GatedSchema = z.ZodType<ToolInput>;
type MarkdownFieldsOf = (input: ToolInput) => MarkdownField[];

export type McpDiagramToolPolicy = MarkdownFieldsOf | "none";

function text(input: ToolInput, key: string): MarkdownField {
  const value = input[key];
  return { field: key, markdown: typeof value === "string" ? value : undefined };
}

function fields(...keys: string[]): MarkdownFieldsOf {
  return (input) => keys.map((key) => text(input, key));
}

/** For tools that store `normalizeMarkdown(value)`: the stored text is checked. */
function normalizedFields(...keys: string[]): MarkdownFieldsOf {
  return (input) =>
    keys.map((key) => {
      const { field, markdown } = text(input, key);
      return {
        field,
        markdown: typeof markdown === "string" ? normalizeMarkdown(markdown) : markdown,
      };
    });
}

/** `key[i]` for an array of markdown strings. */
function textItems(input: ToolInput, key: string): MarkdownField[] {
  const value = input[key];
  if (!Array.isArray(value)) return [];
  return value.map((item, i) => ({
    field: `${key}[${String(i)}]`,
    markdown: typeof item === "string" ? item : undefined,
  }));
}

/** `key[i].sub` for an array of objects carrying markdown in `sub`. */
function objectItems(input: ToolInput, key: string, sub: string): MarkdownField[] {
  const value = input[key];
  if (!Array.isArray(value)) return [];
  return value.map((item, i) => {
    const markdown =
      typeof item === "object" && item !== null && !Array.isArray(item) ? item[sub] : null;
    return {
      field: `${key}[${String(i)}].${sub}`,
      markdown: typeof markdown === "string" ? markdown : undefined,
    };
  });
}

/**
 * Every registered tool is classified, like its pause policy: a new tool
 * cannot be registered without deciding whether its text renders as markdown.
 * `patch_memory` is "none" here because its input is a fragment; the patched
 * body is checked where it is computed (`tools/memory.ts`, `stage-store.ts`).
 */
export const MCP_DIAGRAM_TOOL_POLICIES = {
  accept: "none",
  add_worker: (input) => textItems(input, "assignments"),
  answer_question: fields("answer"),
  ask_agent: fields("content"),
  ask_child: fields("content"),
  ask_user: (input) => objectItems(input, "questions", "content"),
  assign: fields("content"),
  cancel_child: "none",
  cancel_task: "none",
  complete_todo: fields("resolution"),
  complete_validation: fields("summary"),
  create_child: normalizedFields("assignment", "content"),
  create_document: fields("body"),
  create_document_kind: "none",
  create_loop: "none",
  create_memory_kind: "none",
  create_model_compaction: "none",
  create_prompt_rule: fields("content"),
  create_role: fields("system_prompt"),
  create_task: fields("content"),
  create_task_label: "none",
  create_todo: fields("content"),
  create_workflow: "none",
  delete_document_kind: "none",
  delete_memory: "none",
  delete_memory_kind: "none",
  delete_model_compaction: "none",
  delete_prompt_rule: "none",
  delete_role: "none",
  delete_task_label: "none",
  delete_workflow: "none",
  diff_document: "none",
  fill_task_details: normalizedFields("content"),
  finding_decision: fields("comment"),
  finish_assignment: fields("outcome"),
  fork_agent: (input) => [...textItems(input, "assignments"), text(input, "source_assignment")],
  get_agent: "none",
  get_loop: "none",
  get_memory: "none",
  get_model_policy: "none",
  get_models: "none",
  get_project: "none",
  get_role: "none",
  get_todo: "none",
  list_agents: "none",
  list_channels: "none",
  list_document_kinds: "none",
  list_documents: "none",
  list_linked_dev_targets: "none",
  list_loop_options: "none",
  list_loops: "none",
  list_memory_kinds: "none",
  list_memory_projects: "none",
  list_participants: "none",
  list_prompt_rules: "none",
  list_roles: "none",
  list_task_labels: "none",
  list_tasks: "none",
  list_todos: "none",
  list_workflows: "none",
  memory_changelog: "none",
  memory_search: "none",
  patch_memory: "none",
  post_to_channel: "none",
  present_file: "none",
  present_wireframe: "none",
  promote_task_to_backlog: "none",
  raise_blocker: fields("content"),
  read: "none",
  read_channel: "none",
  reorder_prompt_rules: "none",
  repair_memory_conflict: (input) => (input.action === "resolve" ? [text(input, "content")] : []),
  report_finding: fields("detail"),
  request_changes: fields("assignment"),
  request_document_access: fields("message"),
  request_channel_attachment: fields("message"),
  request_validation: (input) => [
    text(input, "assignment"),
    ...objectItems(input, "validations", "assignment"),
  ],
  resolve_blocker: fields("resolution"),
  restore_role: "none",
  restore_task: "none",
  restore_workflow: "none",
  run_dev_server: "none",
  save_memory: fields("content"),
  set_task_progress: "none",
  set_progress: "none",
  set_project_description: "none",
  stop_agent: "none",
  stop_dev_server: "none",
  submit_plan: fields("path"),
  submit_result: fields("summary"),
  uncover_create_post: "none",
  uncover_create_topic: "none",
  uncover_feedback: "none",
  uncover_propose: "none",
  uncover_read: "none",
  uncover_search: "none",
  update_document: fields("body"),
  update_document_kind: "none",
  update_finding: fields("detail"),
  update_child: normalizedFields("content", "brief"),
  update_loop: "none",
  update_memory: fields("content"),
  update_memory_kind: "none",
  update_model_compaction: "none",
  update_model_policy: "none",
  update_prompt_rule: fields("content"),
  update_role: fields("system_prompt"),
  update_task: normalizedFields("content", "brief"),
  update_task_label: "none",
  update_workflow: "none",
} as const satisfies Record<keyof typeof MCP_PAUSE_TOOL_POLICIES, McpDiagramToolPolicy>;

export function mcpDiagramToolPolicy(toolName: string): McpDiagramToolPolicy {
  if (!Object.hasOwn(MCP_DIAGRAM_TOOL_POLICIES, toolName))
    throw new McpToolError(`Unclassified MCP diagram policy: ${toolName}`);
  return MCP_DIAGRAM_TOOL_POLICIES[toolName as keyof typeof MCP_DIAGRAM_TOOL_POLICIES];
}

/**
 * Wrap a registrar so every tool is classified at registration and a tool
 * with markdown fields refuses, before it runs, a call whose diagrams do not
 * parse. The refusal is an `McpToolError` the registrar reports as the tool's
 * error text.
 */
export function gateToolDiagrams(server: ToolRegistrar): ToolRegistrar {
  return {
    registerTool(name, config, callback) {
      const policy = mcpDiagramToolPolicy(name);
      if (policy === "none") {
        server.registerTool(name, config, callback);
        return;
      }
      // Diagram policies only name tools that take input, so the callback is
      // the (input, extra) form.
      const withInput = callback as ToolCallback<GatedSchema>;
      const gated: ToolCallback<GatedSchema> = async (input, extra) => {
        await assertMarkdownDiagrams(policy(input), (message) => new McpToolError(message));
        return withInput(input, extra);
      };
      server.registerTool(name, config, gated as typeof callback);
    },
  };
}
