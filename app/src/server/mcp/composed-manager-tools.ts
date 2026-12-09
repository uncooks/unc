import { mcpTaskVisibleSql } from "@/lib/manager-task-mcp-visibility";
import * as z from "zod";
import { and, eq, isNull } from "drizzle-orm";
import type { ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { JsonValue } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import { tasks, workflows } from "@/server/db/schema";
import { isDescendantTask } from "@/server/engine/task-tree";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import { parseUncRef } from "@/lib/unc-ref";
import type { ResolvedMcpSession } from "./session";
import type { ToolRegistrar } from "./register-tools";

type Input = Record<string, JsonValue>;
type Schema = z.ZodObject<z.core.$ZodLooseShape, z.core.$strict>;
interface RegisteredTool {
  config: {
    description?: string;
    inputSchema?: Schema;
    taskListPublication?: "committed_creation";
  };
  callback: ToolCallback<z.ZodType<Input>>;
}

/** Capture both families before registering one closed schema/handler per name. */
export function composeManagerCoordinatorTools(
  target: ToolRegistrar,
  db: AppDb,
  session: ResolvedMcpSession,
) {
  const coordinator = new Map<string, RegisteredTool>();
  const manager = new Map<string, RegisteredTool>();
  const collect = (entries: Map<string, RegisteredTool>): ToolRegistrar => ({
    registerTool(name, config, callback) {
      if (entries.has(name)) throw new Error(`Duplicate family tool: ${name}`);
      // Family registration is heterogeneous; each selected callback is parsed against its own schema.
      const inputSchema =
        config.inputSchema === undefined
          ? undefined
          : config.inputSchema instanceof z.ZodType
            ? config.inputSchema
            : z.strictObject(config.inputSchema);
      entries.set(name, { config: { ...config, inputSchema }, callback } as RegisteredTool);
    },
  });
  return {
    coordinator: collect(coordinator),
    manager: collect(manager),
    register() {
      for (const name of new Set([...coordinator.keys(), ...manager.keys()])) {
        const c = coordinator.get(name);
        const m = manager.get(name);
        if (!c || !m) {
          const tool = c ?? m;
          if (tool)
            target.registerTool(
              name,
              {
                ...tool.config,
                inputSchema: tool.config.inputSchema as z.ZodType<Input> | undefined,
              },
              tool.callback,
            );
          continue;
        }
        // Adding a shared family name requires an explicit contract decision.
        if (
          ![
            "create_task",
            "list_tasks",
            "list_workflows",
            "get_project",
            "fill_task_details",
            "update_task",
            "cancel_task",
          ].includes(name)
        )
          throw new Error(`Uncomposed manager/coordinator tool: ${name}`);
        let schema = m.config.inputSchema;
        if (name === "create_task") {
          schema = c.config.inputSchema?.safeExtend({
            creation_scope: z
              .enum(["related", "top_level"])
              .optional()
              .describe(
                "Related backlog work by default; top_level creates independent work. Goal workflows or require_plan_approval select top_level unless explicitly incompatible.",
              ),
            require_plan_approval: z
              .boolean()
              .optional()
              .describe(
                "Selects top_level creation, including false. Collab always disables approval.",
              ),
          });
        } else if (name === "fill_task_details") {
          schema = c.config.inputSchema?.safeExtend({
            task_id: z
              .string()
              .min(1)
              .optional()
              .describe(
                "Omit or name your own task to fill its brief after start; other tasks must remain in setup",
              ),
          });
        } else if (name === "list_tasks") {
          schema = c.config.inputSchema;
        }
        target.registerTool(
          name,
          {
            ...m.config,
            description:
              name === "create_task"
                ? "Create backlog work. Standard/collab defaults to related; creation_scope: top_level requests independent work. Goal workflows and require_plan_approval select top_level. Manager coordinators must supply a non-Manager workflow."
                : name === "fill_task_details"
                  ? "Fill a brief-only task. Omit task_id for your own task after start; other tasks must be in setup."
                  : m.config.description,
            inputSchema: schema as z.ZodType<Input> | undefined,
          },
          async (input, extra) => {
            let selected = m;
            const forwarded = { ...input };
            if (name === "create_task") {
              const workflowName = typeof input.workflow === "string" ? input.workflow : undefined;
              const [workflow] = await db
                .select()
                .from(workflows)
                .where(
                  and(
                    eq(workflows.projectId, session.projectId),
                    isNull(workflows.deletedAt),
                    workflowName === undefined
                      ? eq(workflows.id, session.workflowId ?? "")
                      : eq(workflows.name, workflowName),
                  ),
                )
                .limit(1);
              if (
                !workflow ||
                workflow.isManagerWorkflow ||
                (workflowName === undefined && workflow.isGoalWorkflow)
              )
                throw new McpToolError(
                  "Supply an active standard, collab or goal workflow; the Manager workflow cannot create backlog tasks",
                );
              const wider = workflow.isGoalWorkflow || input.require_plan_approval !== undefined;
              const scope = input.creation_scope ?? (wider ? "top_level" : "related");
              if (scope === "related" && wider)
                throw new McpToolError(
                  "Goal workflows and require_plan_approval require creation_scope: top_level",
                );
              selected = scope === "related" ? c : m;
              forwarded.workflow = workflow.name;
              delete forwarded.creation_scope;
              if (selected === c) delete forwarded.require_plan_approval;
            } else if (name === "fill_task_details") {
              if (input.task_id === undefined || input.task_id === session.taskWire) {
                selected = c;
                delete forwarded.task_id;
              }
            } else if (name === "list_tasks") {
              // Both families apply MCP admission, never browser creator ownership.
              // Null is an explicit top-level filter and must retain coordinator semantics.
              if (typeof input.related_task_id === "string") {
                const ref = parseUncRef(input.related_task_id);
                if (ref?.kind !== "task" || ref.projectSlug !== session.projectSlug)
                  throw new McpToolError("invalid related_task_id");
                const [parent] = await db
                  .select({ id: tasks.id })
                  .from(tasks)
                  .where(
                    and(
                      eq(tasks.projectId, session.projectId),
                      eq(tasks.number, ref.taskNumber),
                      mcpTaskVisibleSql(session.taskId, tasks),
                    ),
                  )
                  .limit(1);
                if (!parent) throw new McpToolError("related task not found");
              }
              selected = input.related_task_id === undefined ? m : c;
            } else if (name === "update_task" || name === "cancel_task") {
              const number =
                typeof input.task_id === "string"
                  ? (() => {
                      const ref = parseUncRef(input.task_id);
                      return ref?.kind === "task" && ref.projectSlug === session.projectSlug
                        ? ref.taskNumber
                        : null;
                    })()
                  : null;
              const [task] =
                number === null
                  ? []
                  : await db
                      .select({ id: tasks.id })
                      .from(tasks)
                      .where(and(eq(tasks.projectId, session.projectId), eq(tasks.number, number)))
                      .limit(1);
              if (task && (await isDescendantTask(db, session.projectId, session.taskId, task.id)))
                selected = c;
            }
            const parsed = selected.config.inputSchema?.parse(forwarded) ?? forwarded;
            return selected.callback(parsed as Input, extra);
          },
        );
      }
    },
  };
}
