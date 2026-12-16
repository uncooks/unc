import {
  mountedMetadataMode,
  projectRepositoryMetadata,
} from "@/server/git/project-repository-metadata";
import { taskRepositoryMode } from "@/server/git/task-repository";
import { mcpTaskVisibleSql } from "@/lib/manager-task-mcp-visibility";
import { preferredValidationEffort } from "@/server/engine/preferred-validation-effort";
import { assertGeneralWorkflow } from "@/server/engine/workflow-kind";
import { agentConfigSchema } from "@/server/runtime/protocol";
import { nextWorkflowPosition, normalizeAgentOverrides } from "@/server/engine/workflow-config";
import { resolveWorkflowList } from "@/server/engine/task-views";
import { cancellationCanvasPrelock } from "../cancellation-prelock";
import { lockNormalTaskCreation } from "@/server/db/normal-work-authority";
import { composeTaskFieldForAgent } from "@/server/integrations/routing/agent-text";
import {
  hasUntrustedSpan,
  UNTRUSTED_NOTICE,
  withoutUntrustedNotice,
} from "@/server/engine/messages/untrusted-input";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { projectRepoSelection } from "@/server/engine/repo";
import { aggregateAvailableAdapters } from "@/lib/available-adapters";
import { listAccountRuntimeCatalogs } from "@/server/runtime/account-catalog";
import { listEligibleRuntimeCatalogs } from "@/server/engine/runtime-resolution";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { ulid } from "ulid";
import * as z from "zod";
import { nameFieldSchema } from "@/lib/name-regex";
import { slugFieldSchema } from "@/lib/slug-regex";
import { taskContentSchema, taskTitleSchema, taskUpdateContentSchema } from "@/lib/task-schemas";
import { RUNTIME_ADAPTER_IDS } from "@/lib/adapter-types";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  memoryKinds,
  PROJECT_DESCRIPTION_MAX,
  projects,
  roles,
  taskStates,
  tasks,
  workflowDelegationStyleEnum,
  workflows,
  workflowRoles,
} from "@/server/db/schema";
import { memoryKindDescriptionSchema } from "@/lib/memory-kind-schema";
import { memoryKindNameSchema } from "@/server/mcp/memory-schemas";
import { mcpNullableInput } from "@/server/mcp/input-schemas";
import { UNC_KIND_NAME } from "@/server/engine/prompts/unc";
import { formatTaskRef, parseUncRef } from "@/lib/unc-ref";
import { describeDbError } from "@/server/db/error";
import { isUniqueViolation } from "@/server/db/errors";
import { McpToolError } from "@/server/engine/delivery";
import { rearmRosterScansForProject } from "@/server/integrations/slack/roster";
import { cancelCreatedTask } from "@/server/engine/task-cancel";
import { hasExactTerminalCommandReplay } from "@/server/task-state/terminal-writers";
import { commitSetupTaskEditForMcp as commitSetupTaskEdit } from "@/server/mcp/setup-task";
import {
  applyWorkflowDefaultValidatorRepairs,
  findExistingWorkflowValidatorViolation,
  findWorkflowValidatorViolation,
  lockAndValidateRoleValidatorMutation,
  lockProjectValidatorRoles,
  repairExistingWorkflowDefaultValidator,
  resolveDefaultValidatorRoleId,
} from "@/server/engine/validator-constraints";
import {
  assertWorkflowKindFlags,
  hasWorkflowKindChangeBlockers,
  lockWorkflowForKind,
  WORKFLOW_KIND_CONFLICT_MESSAGE,
  workflowKindChangeBlockedMessage,
  workflowKindChangeBlockers,
  workflowDeleteBlockers,
  workflowDeleteBlockedMessage,
  resolveGeneralTaskKindForWorkflow,
} from "@/server/engine/workflow-kind";
import {
  publishProjectChanged,
  publishRoleChanged,
  publishWorkflowChanged,
} from "@/server/engine/user-signals";
import {
  codeDeliverableNotReady,
  defaultTaskDeliverable,
  supportsTaskDeliverable,
} from "@/server/engine/repo";
import { taskCreationPolicy } from "@/lib/task-policy";
import { associateWireframeReferencesInTransaction } from "@/server/engine/wireframe-ref-ingress";
import {
  agentFilePathInputSchema,
  hasAtMostOneInput,
  hasExactlyOneInput,
  optionalInlineInput,
  requireInlineInput,
} from "@/server/mcp/path-inputs";
import { allocateProjectOwnedSerial, lockProjectInsertFence } from "@/server/engine/serials";
import { InvalidRoleScopeError, validateRoleScope } from "@/server/engine/role-scope";
import {
  createTaskWithLifecycle,
  withInferredProductReplay,
  DuplicateCreateClaim,
  recoverTaskCreateClaim,
} from "@/server/task-state/create";
import { taskStateStatusLabel, taskStatusEnum } from "@/lib/task-state/dashboard";
import { resolveTaskState } from "@/server/task-state/resolve";
import { taskStatePredicateOrMissing, taskStatusFilterSql } from "@/server/task-state/query";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { mcpToolCommandId } from "@/server/mcp/command-id";
import {
  plainText,
  withEntityRef,
  withMcpMeta,
  type RunMutationTool,
  type RunTool,
  type ToolRegistrar,
  type ToolCallExtra,
  unfencedMutationRunner,
} from "../register-tools";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];
type ManagerDb = AppDb | Tx;

/**
 * Enforce the validator constraints on a workflow's effective post-update role
 * set. Rules + rationale live in `engine/validator-constraints.ts`, shared with
 * the tRPC surface. Throws McpToolError on violation.
 */
async function assertWorkflowValidatorConstraints(
  db: ManagerDb,
  coordinatorRoleId: string,
  roleIds: string[],
  defaultValidatorRoleId: string | null,
): Promise<void> {
  const violation = await findWorkflowValidatorViolation(db, {
    coordinatorRoleId,
    roleIds,
    defaultValidatorRoleId,
  });
  if (violation) throw new McpToolError(violation);
}

/** Resolve an active role row by name within the manager's project. */
async function resolveActiveRoleByName(
  db: ManagerDb,
  projectId: string,
  name: string,
): Promise<typeof roles.$inferSelect> {
  const rows = await db
    .select()
    .from(roles)
    .where(and(eq(roles.projectId, projectId), eq(roles.name, name), isNull(roles.deletedAt)))
    .limit(1);
  const row = rows[0];
  if (!row) throw new McpToolError(`role "${name}" not active in project`);
  return row;
}

/** Resolve an active workflow row by name within the manager's project. */
async function resolveActiveWorkflowByName(
  db: ManagerDb,
  projectId: string,
  name: string,
): Promise<typeof workflows.$inferSelect> {
  const rows = await db
    .select()
    .from(workflows)
    .where(
      and(
        eq(workflows.projectId, projectId),
        eq(workflows.name, name),
        isNull(workflows.deletedAt),
      ),
    )
    .limit(1);
  const row = rows[0];
  if (!row) throw new McpToolError(`workflow "${name}" not active in project`);
  return row;
}

/**
 * Task kinds the manager's own MCP tools may resolve. `'manager'` tasks are
 * never reachable (a manager task is a per-user singleton provisioned by
 * `ensureManagerTask`, not a unit of work). `'goal'` IS reachable: the manager
 * creates goals (`create_task` on a goal workflow derives `kind='goal'`), so it
 * must be able to read and refine the backlog goals it wrote — a create-only
 * capability would leave it unable to fix its own typo. Mirrors the coordinator
 * MCP's `COORDINATOR_OPERABLE_TASK_KINDS` (coordinator.ts). Operating a *live*
 * goal is still the goalie's job, guarded by the same `created`-status gates
 * that apply to a regular task. `'collab'` is reachable for the same reason a
 * regular task is — it is a unit of work in the project's backlog/list; without
 * it every manager task tool throws "task not found" on one.
 */
const MANAGER_OPERABLE_TASK_KINDS = ["regular", "goal", "collab"] as const;

const DEFAULT_VALIDATOR_DESCRIPTION =
  "Default validator role. When omitted, keep a valid default or pick the sole active validator. Set null only if the workflow has no active validator members.";

function assertDistinctWorkerRoles(names: readonly string[]): void {
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) throw new McpToolError(`duplicate worker role "${name}"`);
    seen.add(name);
  }
}

const DELEGATION_STYLE_DESCRIPTION =
  "Coordinator delegation guidance for standard tasks: focused gives no parallelization goal; fan_out asks the coordinator to parallelize work across multiple workers";

/**
 * Resolve a manager-operable task by its canonical ref within the
 * manager's project. Rejects manager-kind tasks and cross-project access. Used
 * by `read`, `update_task`, and `cancel_task`.
 */
export async function resolveOperableTask(
  db: AppDb,
  projectId: string,
  projectSlug: string,
  taskRefValue: string,
): Promise<typeof tasks.$inferSelect> {
  const ref = parseUncRef(taskRefValue);
  if (ref?.kind !== "task" || ref.projectSlug !== projectSlug) {
    throw new McpToolError("invalid task_id");
  }
  const num = ref.taskNumber;
  const rows = await db
    .select()
    .from(tasks)
    .where(and(eq(tasks.projectId, projectId), eq(tasks.number, num)))
    .limit(1);
  const t = rows[0];
  if (!t) throw new McpToolError("task not found");
  if (!(MANAGER_OPERABLE_TASK_KINDS as readonly string[]).includes(t.kind)) {
    throw new McpToolError("task not found");
  }
  return t;
}

export const taskRefInputSchema = z
  .string()
  .refine((value) => parseUncRef(value)?.kind === "task", "Expected a canonical task ref");

export function registerManagerTools(
  server: ToolRegistrar,
  db: AppDb,
  session: ResolvedMcpSession,
  runTool: RunTool,
  runMutationTool: RunMutationTool = unfencedMutationRunner(db, runTool),
): void {
  const resourceMutationRunner =
    (publish: (rootDb: AppDb, projectId: string) => Promise<void>): RunMutationTool =>
    (toolName, input, mutate, options) =>
      runMutationTool(toolName, input, mutate, {
        ...options,
        postCommit: async (rootDb) => {
          await options?.postCommit?.(rootDb);
          await publish(rootDb, session.projectId);
        },
      });
  const runRoleMutationTool = resourceMutationRunner(publishRoleChanged);
  const runWorkflowMutationTool = resourceMutationRunner(publishWorkflowChanged);
  // Adding or removing a memory kind changes the project page's setup steps (`project.managerHome`).
  const runProjectMutationTool = resourceMutationRunner(publishProjectChanged);

  /* ——— Project ——— */

  server.registerTool(
    "get_project",
    { description: "Project and repository summary (no secrets)", inputSchema: {} },
    async () =>
      runTool("get_project", {}, async () => {
        // The Manager describes project defaults, not a task's checkout.
        const ownerProjectId = session.scopeProjectId ?? session.projectId;
        const rows = await db
          .select({ slug: projects.slug, description: projects.description })
          .from(projects)
          .where(and(eq(projects.id, ownerProjectId), eq(projects.accountId, session.accountId)))
          .limit(1);
        const p = rows[0];
        const repo = (
          await projectRepositoryMetadata(db, [ownerProjectId], mountedMetadataMode, {
            accountId: session.accountId,
          })
        ).get(ownerProjectId);
        if (!p || !repo) throw new McpToolError("project not found");
        const scoped = ownerProjectId !== session.projectId;
        return {
          id: session.projectWire,
          slug: session.projectSlug,
          repo_url: repo.summary.repoUrl,
          default_branch: repo.summary.defaultBranch,
          git_provider: repo.summary.gitProvider,
          description: p.description,
          ...(scoped ? { execution_project: p.slug, read_only: true } : {}),
        };
      }),
  );

  server.registerTool(
    "set_project_description",
    {
      description:
        "Set the project's description — what this project is and what it spans. It is injected into EVERY agent's prompt on every spawn (yours, coordinators', workers'), so keep it to what an agent needs to orient and route: the project's purpose, scope, and what it does NOT cover. Details belong in memory, which is retrieved on demand instead. Replaces the whole text; pass an empty string to clear it.",
      inputSchema: {
        description: z
          .string()
          .max(PROJECT_DESCRIPTION_MAX)
          .describe(
            `Project description, max ${String(PROJECT_DESCRIPTION_MAX)} characters. Empty string clears it.`,
          ),
      },
    },
    async (input) =>
      runMutationTool("set_project_description", input, async (db) => {
        const trimmed = input.description.trim();
        await db
          .update(projects)
          // Cleared to NULL, not "": absent is a real state — the prompt block
          // is omitted entirely rather than injecting an empty heading.
          .set({ description: trimmed.length > 0 ? trimmed : null })
          .where(eq(projects.id, session.projectId));
        await publishProjectChanged(db, session.projectId);
        return { description: trimmed.length > 0 ? trimmed : null };
      }),
  );

  server.registerTool(
    "get_models",
    {
      description:
        "List cached models for an agent type on the current runtime, or eligible account runtimes (including offline catalogs)",
      inputSchema: {
        agent_type: z.enum(RUNTIME_ADAPTER_IDS).describe("Adapter type (claude, codex, opencode)"),
      },
    },
    async (input) =>
      runTool("get_models", input, async () => {
        // Primary path: look up the runtime via the session's agent row.
        // PAT-backed agents have runtimeId=null, so fall through to the
        // account-level runtime lookup below.
        let runtimeId: string | null = null;
        if (session.source !== "client_mcp") {
          const agentRow = await db
            .select({ runtimeId: agents.runtimeId })
            .from(agents)
            .where(eq(agents.id, session.agentId))
            .limit(1);
          runtimeId = agentRow[0]?.runtimeId ?? null;
        }

        const catalogs = runtimeId
          ? await listAccountRuntimeCatalogs(db, session.accountId, runtimeId)
          : await listEligibleRuntimeCatalogs(db, {
              accountId: session.accountId,
              userId: session.userId ?? null,
            });
        if (catalogs.length === 0) throw new McpToolError("runtime not found");
        const models =
          aggregateAvailableAdapters(catalogs).find((adapter) => adapter.id === input.agent_type)
            ?.models ?? [];
        return {
          agent_type: input.agent_type,
          models: models.map((model) => model.id),
          entries: models.map(({ id, label, family, resolvesTo }) => ({
            id,
            ...(label === undefined ? {} : { label }),
            ...(family === undefined ? {} : { family }),
            ...(resolvesTo === undefined ? {} : { resolvesTo }),
          })),
        };
      }),
  );

  /* ——— Roles ——— */

  const resolveScopeProject = async (
    slug: string | null | undefined,
  ): Promise<string | null | undefined> => {
    if (slug === undefined) return undefined;
    if (slug === null) return null;
    const [project] = await db
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.accountId, session.accountId), eq(projects.slug, slug)))
      .limit(1);
    if (!project) throw new McpToolError(`scope project "${slug}" not found`);
    return project.id;
  };

  const scopeSlug = async (id: string | null): Promise<string | null> => {
    if (!id) return null;
    const [project] = await db
      .select({ slug: projects.slug })
      .from(projects)
      .where(eq(projects.id, id))
      .limit(1);
    return project?.slug ?? null;
  };

  server.registerTool(
    "list_roles",
    {
      description:
        "List active project roles, excluding the Manager role. Set include_deleted to also list archived roles.",
      inputSchema: { include_deleted: z.boolean().optional() },
    },
    async (input) =>
      runTool("list_roles", input, async () => {
        const proj = await db
          .select(projectRepoSelection())
          .from(projects)
          .where(eq(projects.id, session.projectId))
          .limit(1);
        const mgrRoleId = proj[0]?.managerRoleId;
        const conditions = [eq(roles.projectId, session.projectId)];
        if (!input.include_deleted) {
          conditions.push(isNull(roles.deletedAt));
        }
        const rows = await db
          .select()
          .from(roles)
          .where(and(...conditions));
        return {
          roles: await Promise.all(
            rows
              .filter((r) => r.id !== mgrRoleId)
              .map(async (r) => ({
                name: r.name,
                description: r.description,
                agent: r.agent,
                is_validator: r.isValidator,
                scope_project: await scopeSlug(r.scopeProjectId),
                deleted: r.deletedAt != null,
              })),
          ),
        };
      }),
  );

  server.registerTool(
    "get_role",
    {
      description:
        "Fetch a role by name. Returns plain text — name, description, agent config, and the full system prompt body.",
      inputSchema: {
        name: nameFieldSchema(256).describe("Role name"),
      },
    },
    async (input) =>
      runTool("get_role", input, async () => {
        const r = await resolveActiveRoleByName(db, session.projectId, input.name);
        const lines = [
          `name: ${r.name}`,
          `description: ${r.description}`,
          `agent_type: ${r.agent.type}`,
          `agent_model: ${r.agent.model}`,
          `is_validator: ${String(r.isValidator)}`,
          ...(r.scopeProjectId
            ? [`scope_project: ${(await scopeSlug(r.scopeProjectId)) ?? "none"}`]
            : []),
          "",
          r.systemPrompt,
        ];
        return plainText(lines.join("\n"));
      }),
  );

  server.registerTool(
    "create_role",
    {
      description:
        "Create a new role in the project. Roles define agent behavior via their system prompt.",
      inputSchema: {
        name: nameFieldSchema(256).describe("Role name, e.g. dev, test, coordinator"),
        description: z
          .string()
          .min(1)
          .max(80)
          .describe("Short human-readable label, e.g. Developer, Validator"),
        system_prompt: z
          .string()
          .min(1)
          .max(65535)
          .describe("System prompt in markdown format injected into agents spawned with this role"),
        agent_type: z.enum(RUNTIME_ADAPTER_IDS),
        agent_model: z
          .string()
          .min(1)
          .max(256)
          .describe("Model name applicable for this agent_type"),
        is_validator: z
          .boolean()
          .optional()
          .describe(
            "Mark as a validator role for plan and code review. A workflow with active validators must have a default validator.",
          ),
        scope_project: mcpNullableInput(z.string().min(1))
          .optional()
          .describe("Directly linked advisory project slug; null clears it"),
      },
    },
    async (input) =>
      runRoleMutationTool("create_role", input, async (db) => {
        const id = crypto.randomUUID();
        const agent = {
          type: input.agent_type,
          model: input.agent_model,
        };
        const trimmedDescription = input.description.trim();
        try {
          const scopeProjectId = await resolveScopeProject(input.scope_project);
          await validateRoleScope(
            db,
            session.projectId,
            scopeProjectId ?? null,
            input.is_validator ?? false,
          );
          await db.transaction(async (tx) => {
            await tx.insert(roles).values({
              id,
              projectId: session.projectId,
              name: input.name,
              description: trimmedDescription,
              systemPrompt: input.system_prompt,
              agent,
              isValidator: input.is_validator ?? false,
              scopeProjectId: scopeProjectId ?? null,
            });
            await rearmRosterScansForProject(tx, session.projectId);
          });
        } catch (err) {
          if (err instanceof InvalidRoleScopeError) throw new McpToolError(err.message);
          if (err instanceof Error && isUniqueViolation(err)) {
            throw new McpToolError(`role name "${input.name}" already in use`);
          }
          throw err;
        }
        // The role-name collision check ran against the old role set.
        return withEntityRef(
          {
            name: input.name,
            description: trimmedDescription,
            agent,
            scope_project: input.scope_project ?? null,
          },
          { kind: "role", roleId: id },
        );
      }),
  );

  server.registerTool(
    "update_role",
    {
      description:
        "Update an existing role's description, system prompt, or agent config. Looked up by name.",
      inputSchema: {
        name: nameFieldSchema(256).describe("Role name to update"),
        description: z
          .string()
          .min(1)
          .max(80)
          .optional()
          .describe("Short human-readable label, e.g. Developer, Validator"),
        system_prompt: z
          .string()
          .min(1)
          .max(65535)
          .optional()
          .describe("System prompt in markdown format"),
        agent_type: z
          .enum(RUNTIME_ADAPTER_IDS)
          .optional()
          .describe("Adapter type (claude, codex, opencode)"),
        agent_model: z
          .string()
          .min(1)
          .max(256)
          .optional()
          .describe("Model name (e.g. sonnet, opus, haiku)"),
        is_validator: z
          .boolean()
          .optional()
          .describe(
            "Mark/unmark as a validator role. A workflow may have several validator roles; its default validator is set automatically when only one remains.",
          ),
        scope_project: mcpNullableInput(z.string().min(1))
          .optional()
          .describe("Directly linked advisory project slug; null clears it"),
      },
    },
    async (input) =>
      runRoleMutationTool("update_role", input, async (db) => {
        const requestedScope = await resolveScopeProject(input.scope_project);
        return db.transaction(async (tx) => {
          const resolved = await resolveActiveRoleByName(tx, session.projectId, input.name);
          const [initial] = await tx
            .select()
            .from(roles)
            .where(eq(roles.id, resolved.id))
            .for("update")
            .limit(1);
          if (!initial) throw new McpToolError(`role "${input.name}" not found`);
          const [project] = await tx
            .select(projectRepoSelection())
            .from(projects)
            .where(eq(projects.id, session.projectId))
            .limit(1);
          if (initial.id === project?.managerRoleId) {
            throw new McpToolError(
              `Role "${input.name}" is the manager role; manager roles cannot be updated`,
            );
          }
          const locked =
            input.is_validator === undefined
              ? null
              : await lockAndValidateRoleValidatorMutation(tx, {
                  projectId: session.projectId,
                  roleId: initial.id,
                  action: input.is_validator ? "mark_validator" : "unmark_validator",
                });
          const existing = locked?.role ?? initial;
          if (locked?.violation) throw new McpToolError(locked.violation.message);
          const nextScope = requestedScope === undefined ? existing.scopeProjectId : requestedScope;
          try {
            await validateRoleScope(
              tx as never,
              session.projectId,
              nextScope,
              input.is_validator ?? existing.isValidator,
            );
          } catch (err) {
            if (err instanceof InvalidRoleScopeError) throw new McpToolError(err.message);
            throw err;
          }
          const patch: Partial<typeof roles.$inferInsert> = {};
          if (requestedScope !== undefined) patch.scopeProjectId = requestedScope;
          if (input.description !== undefined) patch.description = input.description.trim();
          if (input.system_prompt !== undefined) patch.systemPrompt = input.system_prompt;
          if (input.is_validator !== undefined) patch.isValidator = input.is_validator;
          if (input.agent_type !== undefined || input.agent_model !== undefined) {
            const type = input.agent_type ?? existing.agent.type;
            const effort = type === existing.agent.type ? existing.agent.effort : undefined;
            const config = agentConfigSchema.safeParse({
              type,
              model: input.agent_model ?? existing.agent.model,
              ...(effort === undefined ? {} : { effort }),
            });
            if (!config.success) throw new McpToolError("invalid agent config");
            patch.agent = config.data;
          }
          if (Object.keys(patch).length > 0) {
            await tx.update(roles).set(patch).where(eq(roles.id, existing.id));
          }
          if (locked) await applyWorkflowDefaultValidatorRepairs(tx, locked.defaultRepairs);
          return withEntityRef({ ok: true }, { kind: "role", roleId: existing.id });
        });
      }),
  );

  server.registerTool(
    "delete_role",
    {
      description: "Archive an active role by name. Validator constraints may block archival.",
      inputSchema: {
        name: nameFieldSchema(256).describe("Role name to archive"),
      },
    },
    async ({ name }) =>
      runRoleMutationTool("delete_role", { name }, async (db) => {
        return db.transaction(async (tx) => {
          const existing = await resolveActiveRoleByName(tx, session.projectId, name);
          const [project] = await tx
            .select(projectRepoSelection())
            .from(projects)
            .where(eq(projects.id, session.projectId))
            .limit(1);
          if (existing.id === project?.managerRoleId) {
            throw new McpToolError(
              `Role "${name}" is the manager role; manager roles cannot be deleted`,
            );
          }
          const locked = await lockAndValidateRoleValidatorMutation(tx, {
            projectId: session.projectId,
            roleId: existing.id,
            action: "archive",
          });
          if (locked.violation) throw new McpToolError(locked.violation.message);
          await tx.update(roles).set({ deletedAt: new Date() }).where(eq(roles.id, existing.id));
          await applyWorkflowDefaultValidatorRepairs(tx, locked.defaultRepairs);
          return withEntityRef({ ok: true }, { kind: "role", roleId: existing.id });
        });
      }),
  );

  server.registerTool(
    "restore_role",
    {
      description:
        "Restore the most recently archived role with this name. Refused if the name is already active.",
      inputSchema: {
        name: nameFieldSchema(256).describe("Role name to restore"),
      },
    },
    async ({ name }) =>
      runRoleMutationTool("restore_role", { name }, async (db) => {
        const rows = await db
          .select()
          .from(roles)
          .where(and(eq(roles.projectId, session.projectId), eq(roles.name, name)))
          .orderBy(desc(roles.deletedAt))
          .limit(1);
        const existing = rows[0];
        if (!existing) throw new McpToolError(`role "${name}" not found`);
        if (existing.deletedAt == null) {
          throw new McpToolError(`role "${name}" is already active`);
        }
        try {
          await db.transaction(async (tx) => {
            const locked = await lockAndValidateRoleValidatorMutation(tx, {
              projectId: session.projectId,
              roleId: existing.id,
              action: "restore",
            });
            if (locked.violation) throw new McpToolError(locked.violation.message);
            await tx.update(roles).set({ deletedAt: null }).where(eq(roles.id, existing.id));
            await applyWorkflowDefaultValidatorRepairs(tx, locked.defaultRepairs);
          });
        } catch (err) {
          if (err instanceof Error && isUniqueViolation(err)) {
            throw new McpToolError(`role name "${name}" already in use`);
          }
          throw err;
        }
        return withEntityRef({ ok: true }, { kind: "role", roleId: existing.id });
      }),
  );

  /* ——— Workflows ——— */

  server.registerTool(
    "list_workflows",
    {
      description: "List workflows in the project",
      inputSchema: { include_deleted: z.boolean().optional() },
    },
    async (input) =>
      runTool("list_workflows", input, async () => {
        const rows = await resolveWorkflowList(
          db,
          session.projectId,
          undefined,
          input.include_deleted,
        );
        return withMcpMeta(
          {
            workflows: rows.map((w) => ({
              name: w.name,
              coordinator_role: w.coordinatorRole,
              worker_roles: w.workerRoles,
              default_validator_role: w.defaultValidatorRole,
              is_goal_workflow: w.isGoalWorkflow,
              is_collab_workflow: w.isCollabWorkflow,
              delegation_style: w.delegationStyle,
              deleted: w.deletedAt !== null,
            })),
          },
          {
            presentation: {
              workflowRows: rows.map((w) => ({
                description: w.description,
                workerMemberships: w.workerMemberships,
              })),
            },
          },
        );
      }),
  );

  server.registerTool(
    "create_workflow",
    {
      description:
        "Create a workflow. A workflow pairs a coordinator role with available worker roles. Users select a workflow when creating a task.",
      inputSchema: {
        name: nameFieldSchema(256).describe("Workflow name, e.g. solo, dev, dev-test"),
        coordinator_role: nameFieldSchema(256).describe("Role name for the coordinator agent"),
        worker_roles: z
          .array(nameFieldSchema(256))
          .default([])
          .describe("Role names the coordinator can spawn as workers"),
        default_validator_role: mcpNullableInput(nameFieldSchema(256))
          .optional()
          .describe(DEFAULT_VALIDATOR_DESCRIPTION),
        is_goal_workflow: z
          .boolean()
          .default(false)
          .describe("Whether this workflow is a goal workflow"),
        is_collab_workflow: z
          .boolean()
          .default(false)
          .describe("Whether tasks created with this workflow are conversational collab tasks"),
        description: z.string().max(2000).default("").describe("Workflow description"),
        delegation_style: z
          .enum(workflowDelegationStyleEnum)
          .default("focused")
          .describe(DELEGATION_STYLE_DESCRIPTION),
      },
    },
    async (input) =>
      runWorkflowMutationTool("create_workflow", input, async (db) => {
        assertDistinctWorkerRoles(input.worker_roles);
        try {
          assertWorkflowKindFlags({
            isGoalWorkflow: input.is_goal_workflow,
            isCollabWorkflow: input.is_collab_workflow,
          });
        } catch {
          throw new McpToolError(WORKFLOW_KIND_CONFLICT_MESSAGE);
        }
        const id = crypto.randomUUID();
        try {
          await db.transaction(async (tx) => {
            const lockedRoles = await lockProjectValidatorRoles(tx, session.projectId);
            const coord = await resolveActiveRoleByName(
              tx,
              session.projectId,
              input.coordinator_role,
            );
            const workerRoleIds: string[] = [];
            for (const roleName of input.worker_roles) {
              const role = await resolveActiveRoleByName(tx, session.projectId, roleName);
              workerRoleIds.push(role.id);
            }
            const requestedDefault =
              input.default_validator_role === undefined
                ? undefined
                : input.default_validator_role === null
                  ? null
                  : (
                      await resolveActiveRoleByName(
                        tx,
                        session.projectId,
                        input.default_validator_role,
                      )
                    ).id;
            const defaultValidatorRoleId = resolveDefaultValidatorRoleId({
              roleIds: workerRoleIds,
              requestedDefaultValidatorRoleId: requestedDefault,
              roleRows: lockedRoles,
            });
            await assertWorkflowValidatorConstraints(
              tx,
              coord.id,
              workerRoleIds,
              defaultValidatorRoleId,
            );
            await tx.insert(workflows).values({
              id,
              projectId: session.projectId,
              name: input.name,
              coordinatorRoleId: coord.id,
              position: await nextWorkflowPosition(tx, session.projectId),
              isGoalWorkflow: input.is_goal_workflow,
              isCollabWorkflow: input.is_collab_workflow,
              description: input.description,
              delegationStyle: input.delegation_style,
            });
            if (workerRoleIds.length > 0) {
              await tx
                .insert(workflowRoles)
                .values(workerRoleIds.map((roleId) => ({ workflowId: id, roleId })));
            }
            if (defaultValidatorRoleId !== null) {
              await tx
                .update(workflows)
                .set({ defaultValidatorRoleId })
                .where(eq(workflows.id, id));
            }
          });
        } catch (err) {
          if (err instanceof Error && isUniqueViolation(err)) {
            throw new McpToolError(`workflow name "${input.name}" already in use`);
          }
          throw err;
        }
        return withEntityRef({ name: input.name }, { kind: "workflow", workflowId: id });
      }),
  );

  server.registerTool(
    "update_workflow",
    {
      description:
        "Update a workflow's coordinator or worker roles by name. Worker roles are replaced entirely when provided.",
      inputSchema: {
        name: nameFieldSchema(256).describe("Workflow name to update"),
        coordinator_role: nameFieldSchema(256).optional().describe("New coordinator role name"),
        worker_roles: z
          .array(nameFieldSchema(256))
          .optional()
          .describe("Full replacement list of worker role names"),
        default_validator_role: mcpNullableInput(nameFieldSchema(256))
          .optional()
          .describe(DEFAULT_VALIDATOR_DESCRIPTION),
        is_goal_workflow: z
          .boolean()
          .optional()
          .describe("Whether this workflow is a goal workflow"),
        is_collab_workflow: z
          .boolean()
          .optional()
          .describe("Whether tasks created with this workflow are conversational collab tasks"),
        description: z.string().max(2000).optional().describe("Workflow description"),
        delegation_style: z
          .enum(workflowDelegationStyleEnum)
          .optional()
          .describe(DELEGATION_STYLE_DESCRIPTION),
      },
    },
    async (input) =>
      runWorkflowMutationTool("update_workflow", input, async (db) => {
        if (input.worker_roles !== undefined) assertDistinctWorkerRoles(input.worker_roles);
        const resolved = await resolveActiveWorkflowByName(db, session.projectId, input.name);
        await db.transaction(async (tx) => {
          const lockedRoles = await lockProjectValidatorRoles(tx, session.projectId);
          const wf = await lockWorkflowForKind(tx, resolved.id, "update");
          if (wf?.projectId !== session.projectId || wf.deletedAt !== null) {
            throw new McpToolError(`workflow "${input.name}" not active in project`);
          }
          assertGeneralWorkflow(wf, (message) => new McpToolError(message));
          const nextCoordId =
            input.coordinator_role === undefined
              ? undefined
              : (await resolveActiveRoleByName(tx, session.projectId, input.coordinator_role)).id;
          let nextWorkerIds: string[] | undefined;
          if (input.worker_roles !== undefined) {
            nextWorkerIds = [];
            for (const roleName of input.worker_roles) {
              const role = await resolveActiveRoleByName(tx, session.projectId, roleName);
              nextWorkerIds.push(role.id);
            }
          }
          const nextFlags = {
            isGoalWorkflow: input.is_goal_workflow ?? wf.isGoalWorkflow,
            isCollabWorkflow: input.is_collab_workflow ?? wf.isCollabWorkflow,
          };
          try {
            assertWorkflowKindFlags(nextFlags);
          } catch {
            throw new McpToolError(WORKFLOW_KIND_CONFLICT_MESSAGE);
          }
          const effCoordId = nextCoordId ?? wf.coordinatorRoleId;
          const effWorkerIds =
            nextWorkerIds ??
            (
              await tx
                .select({ roleId: workflowRoles.roleId })
                .from(workflowRoles)
                .where(eq(workflowRoles.workflowId, wf.id))
            ).map((r) => r.roleId);
          const requestedDefault =
            input.default_validator_role === undefined
              ? undefined
              : input.default_validator_role === null
                ? null
                : (
                    await resolveActiveRoleByName(
                      tx,
                      session.projectId,
                      input.default_validator_role,
                    )
                  ).id;
          const effectiveDefaultValidatorRoleId = resolveDefaultValidatorRoleId({
            roleIds: effWorkerIds,
            requestedDefaultValidatorRoleId: requestedDefault,
            currentDefaultValidatorRoleId: wf.defaultValidatorRoleId,
            roleRows: lockedRoles,
          });
          await assertWorkflowValidatorConstraints(
            tx,
            effCoordId,
            effWorkerIds,
            effectiveDefaultValidatorRoleId,
          );
          const patch: Partial<typeof workflows.$inferInsert> = {};
          if (nextCoordId !== undefined) patch.coordinatorRoleId = nextCoordId;
          const workflowKindChanged =
            nextFlags.isGoalWorkflow !== wf.isGoalWorkflow ||
            nextFlags.isCollabWorkflow !== wf.isCollabWorkflow;
          if (workflowKindChanged) {
            const blockers = await workflowKindChangeBlockers(tx, wf.id, nextFlags);
            if (hasWorkflowKindChangeBlockers(blockers)) {
              throw new McpToolError(workflowKindChangeBlockedMessage(blockers, nextFlags));
            }
          }
          if (input.is_goal_workflow !== undefined) patch.isGoalWorkflow = input.is_goal_workflow;
          if (input.is_collab_workflow !== undefined)
            patch.isCollabWorkflow = input.is_collab_workflow;
          if (input.description !== undefined) patch.description = input.description;
          if (input.delegation_style !== undefined) patch.delegationStyle = input.delegation_style;
          if (nextWorkerIds === undefined) {
            patch.defaultValidatorRoleId = effectiveDefaultValidatorRoleId;
          }
          if (nextCoordId !== undefined || nextWorkerIds !== undefined) {
            patch.agentOverrides = await normalizeAgentOverrides(
              tx,
              session.projectId,
              effCoordId,
              effWorkerIds,
              wf.agentOverrides,
            );
          }
          if (Object.keys(patch).length > 0) {
            await tx.update(workflows).set(patch).where(eq(workflows.id, wf.id));
          }
          if (nextWorkerIds !== undefined) {
            await tx
              .update(workflows)
              .set({ defaultValidatorRoleId: null })
              .where(eq(workflows.id, wf.id));
            await tx.delete(workflowRoles).where(eq(workflowRoles.workflowId, wf.id));
            for (const roleId of nextWorkerIds) {
              await tx.insert(workflowRoles).values({ workflowId: wf.id, roleId });
            }
            if (effectiveDefaultValidatorRoleId !== null) {
              await tx
                .update(workflows)
                .set({ defaultValidatorRoleId: effectiveDefaultValidatorRoleId })
                .where(eq(workflows.id, wf.id));
            }
          }
        });
        return withEntityRef({ ok: true }, { kind: "workflow", workflowId: resolved.id });
      }),
  );

  server.registerTool(
    "delete_workflow",
    {
      description:
        "Archive an active workflow by name. Current loop references or queued integration deliveries block archival.",
      inputSchema: {
        name: nameFieldSchema(256).describe("Workflow name to archive"),
      },
    },
    async ({ name }) =>
      runWorkflowMutationTool("delete_workflow", { name }, async (db) => {
        const wf = await resolveActiveWorkflowByName(db, session.projectId, name);
        await db.transaction(async (tx) => {
          const locked = await lockWorkflowForKind(tx, wf.id, "update");
          if (locked?.deletedAt !== null) throw new McpToolError(`workflow "${name}" not found`);
          assertGeneralWorkflow(locked, (message) => new McpToolError(message));
          const blocker = workflowDeleteBlockedMessage(await workflowDeleteBlockers(tx, wf.id));
          if (blocker) throw new McpToolError(blocker);
          await tx.update(workflows).set({ deletedAt: new Date() }).where(eq(workflows.id, wf.id));
        });
        return withEntityRef({ ok: true }, { kind: "workflow", workflowId: wf.id });
      }),
  );

  server.registerTool(
    "restore_workflow",
    {
      description:
        "Restore the most recently archived workflow with this name. Refused if the name is already active or the validator configuration is invalid.",
      inputSchema: {
        name: nameFieldSchema(256).describe("Workflow name to restore"),
      },
    },
    async ({ name }) =>
      runWorkflowMutationTool("restore_workflow", { name }, async (db) => {
        const [candidate] = await db
          .select()
          .from(workflows)
          .where(and(eq(workflows.projectId, session.projectId), eq(workflows.name, name)))
          .orderBy(desc(workflows.deletedAt))
          .limit(1);
        if (!candidate) throw new McpToolError(`workflow "${name}" not found`);
        if (candidate.deletedAt == null) {
          throw new McpToolError(`workflow "${name}" is already active`);
        }
        try {
          await db.transaction(async (tx) => {
            await lockProjectValidatorRoles(tx, session.projectId);
            const wf = await lockWorkflowForKind(tx, candidate.id, "update");
            if (!wf || wf.deletedAt === null) {
              throw new McpToolError(`workflow "${name}" is already active`);
            }
            assertGeneralWorkflow(wf, (message) => new McpToolError(message));
            await repairExistingWorkflowDefaultValidator(tx, wf.id);
            const violation = await findExistingWorkflowValidatorViolation(tx, wf.id);
            if (violation) {
              throw new McpToolError(`cannot restore workflow "${name}": ${violation}`);
            }
            await tx.update(workflows).set({ deletedAt: null }).where(eq(workflows.id, wf.id));
          });
        } catch (err) {
          if (err instanceof Error && isUniqueViolation(err)) {
            throw new McpToolError(`workflow name "${name}" already in use`);
          }
          throw err;
        }
        return withEntityRef({ ok: true }, { kind: "workflow", workflowId: candidate.id });
      }),
  );

  /* ——— Tasks ——— */

  server.registerTool(
    "list_tasks",
    {
      description: "List the project's tasks and goals, optionally filtered by status",
      inputSchema: z.strictObject({
        status: z
          .array(z.enum(taskStatusEnum))
          .optional()
          .describe(
            "Only tasks in one of these statuses: created (not started), planning, running, review, completed, cancelled, failed. Omit for all.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .default(5)
          .describe("Max tasks to return (default 5)"),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .default(0)
          .describe("Number of tasks to skip for pagination (default 0)"),
      }),
    },
    async (input) =>
      runTool("list_tasks", input, async () => {
        const conditions = [
          eq(tasks.projectId, session.projectId),
          mcpTaskVisibleSql(session.taskId, tasks),
          // Goals included — the manager creates them, so it has to see them
          // (see MANAGER_OPERABLE_TASK_KINDS). Manager tasks stay excluded.
          inArray(tasks.kind, [...MANAGER_OPERABLE_TASK_KINDS]),
        ];
        const stateFilter = taskStatePredicateOrMissing(taskStatusFilterSql(input.status ?? []));
        if (stateFilter !== undefined) conditions.push(stateFilter);
        const rows = await db
          .select()
          .from(tasks)
          .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
          .where(and(...conditions))
          .orderBy(desc(tasks.number))
          .limit(input.limit + 1)
          .offset(input.offset);
        const hasMore = rows.length > input.limit;
        const page = hasMore ? rows.slice(0, input.limit) : rows;
        const projected = await Promise.all(
          page.map(async ({ tasks: t }) => {
            const state = await resolveTaskState(db, t.id);
            if (state === null) throw new McpToolError("task not found");
            return {
              id: formatTaskRef(session.projectSlug, t.number),
              status: taskStateStatusLabel(state),
              title: withoutUntrustedNotice(composeTaskFieldForAgent(t, "title")),
              slug: t.slug,
              ...(t.kind === "goal" ? { kind: "goal" as const } : {}),
              ...(t.brief ? { has_brief: true as const } : {}),
            };
          }),
        );
        return {
          ...(projected.some((task) => hasUntrustedSpan(task.title))
            ? { untrusted_notice: UNTRUSTED_NOTICE }
            : {}),
          tasks: projected,
          has_more: hasMore,
          ...(hasMore ? { next_offset: input.offset + input.limit } : {}),
        };
      }),
  );

  const managerCreateTaskInputShape = {
    slug: slugFieldSchema(31).describe("Short URL-safe task name"),
    title: taskTitleSchema.describe("Short one-sentence title for the task"),
    content: taskContentSchema.describe("What needs to be done, in markdown format"),
    workflow: z
      .string()
      .min(1)
      .describe(
        "Workflow name (as shown by list_workflows). Determines coordinator, worker roles, and task kind through is_goal_workflow/is_collab_workflow.",
      ),
    require_plan_approval: z
      .boolean()
      .optional()
      .describe(
        "If true, coordinator must submit a plan and wait for user approval before spawning workers (a collab facilitator before creating child tasks). Defaults to true, or false for a collab workflow.",
      ),
  };
  const managerCreateTaskInputSchema =
    session.source === "runtime"
      ? z
          .strictObject({
            ...managerCreateTaskInputShape,
            content: taskContentSchema.optional(),
            content_path: agentFilePathInputSchema.optional(),
          })
          .refine(
            (input) => hasExactlyOneInput(input.content, input.content_path),
            "Exactly one of content or content_path is required",
          )
      : z.strictObject(managerCreateTaskInputShape);
  server.registerTool(
    "create_task",
    {
      taskListPublication: "committed_creation",
      description:
        "Create a new top-level task. Workflow identity determines the stored task kind: standard creates regular, goal creates goal, and collab creates collab.",
      inputSchema: managerCreateTaskInputSchema,
    },
    async (
      rawInput: {
        slug: string;
        title: string;
        content?: string;
        content_path?: string;
        workflow: string;
        require_plan_approval?: boolean;
      },
      extra: ToolCallExtra,
    ) => {
      const input = {
        ...rawInput,
        content: requireInlineInput(
          rawInput.content,
          "content_path" in rawInput ? rawInput.content_path : undefined,
          "content_path",
        ),
      };
      return runMutationTool(
        "create_task",
        input,
        async (db) => {
          const wf = await resolveActiveWorkflowByName(db, session.projectId, input.workflow);
          const projectRows = await db
            .select(projectRepoSelection())
            .from(projects)
            .where(eq(projects.id, session.projectId))
            .limit(1);
          const project = projectRows[0];
          if (!project) throw new McpToolError("project not found");
          const userRows = await db
            .select({ createdBy: tasks.createdBy })
            .from(tasks)
            .where(eq(tasks.id, session.taskId))
            .limit(1);
          const createdBy = userRows[0]?.createdBy;
          if (!createdBy) throw new McpToolError("session task not found");

          const proposedId = ulid();
          const commandId = mcpToolCommandId(session, "create_task", extra.requestId);
          let taskId = proposedId;
          let newNumber = 0;
          let createRequest: Parameters<typeof createTaskWithLifecycle>[1] | undefined;
          try {
            await db.transaction(async (tx) => {
              await lockNormalTaskCreation(tx, session.projectId);
              await lockProjectInsertFence(tx, session.projectId);
              const lockedWorkflow = await lockWorkflowForKind(tx, wf.id, "share");
              if (
                lockedWorkflow?.projectId !== session.projectId ||
                lockedWorkflow.deletedAt !== null
              ) {
                throw new McpToolError(`workflow "${input.workflow}" not active in project`);
              }
              const kind = resolveGeneralTaskKindForWorkflow(
                lockedWorkflow,
                (message) => new McpToolError(message),
              );
              const mode = await taskRepositoryMode(tx, session.projectId);
              const deliverable =
                kind === "goal"
                  ? "code"
                  : kind === "collab"
                    ? "answer"
                    : mode === "legacy"
                      ? defaultTaskDeliverable(project)
                      : mode === "attached"
                        ? "code"
                        : "answer";
              const notReady =
                mode === "legacy" && (await codeDeliverableNotReady(tx, project, deliverable));
              if (notReady) throw new McpToolError(notReady.message);
              if (mode === "legacy" && !supportsTaskDeliverable(project, deliverable)) {
                throw new McpToolError("Goal tasks require a project with a repository");
              }
              const num = await allocateProjectOwnedSerial(tx, session.projectId, "task");
              newNumber = num;
              const creationPolicy = taskCreationPolicy({
                product: deliverable === "code" ? "code" : "other",
                autonomous: false,
              });
              const preferredEffort = await preferredValidationEffort(tx, {
                userId: createdBy,
                taskId: proposedId,
                kind,
                deliveryCode: creationPolicy.deliveryCode,
                currentEffort: "off",
                workflowId: lockedWorkflow.id,
              });
              createRequest = withInferredProductReplay({
                task: withTaskExecutionPolicy({
                  id: proposedId,
                  projectId: session.projectId,
                  number: num,
                  slug: input.slug,
                  title: input.title,
                  content: input.content,
                  kind,
                  ...creationPolicy,
                  ...(preferredEffort !== null ? { validationEffort: preferredEffort } : {}),
                  workflowId: lockedWorkflow.id,
                  requirePlanApproval: input.require_plan_approval ?? kind !== "collab",
                  createdBy,
                }),
                // The preferred effort is a mutable default, not request input.
                replayOmittedFields: ["validationEffort"],
                commandId,
                ingress: "mcp_agent",
                receipt: { scope: "task", scopeId: session.taskId },
              });
              taskId = await createTaskWithLifecycle(tx, createRequest);
              await associateWireframeReferencesInTransaction(tx, {
                kind: "author_controlled_wireframe_text",
                markdown: input.content,
                taskId,
                actor: { kind: "agent" },
              });
            });
          } catch (error) {
            if (
              createRequest === undefined ||
              (!(error instanceof DuplicateCreateClaim) &&
                (!(error instanceof Error) || error.name !== "DuplicateCreateClaim"))
            ) {
              throw error;
            }
            taskId = await recoverTaskCreateClaim(db, createRequest);
            const [winner] = await db
              .select({ number: tasks.number })
              .from(tasks)
              .where(eq(tasks.id, taskId))
              .limit(1);
            if (!winner) throw new Error("recorded manager task creation is missing");
            newNumber = winner.number;
          }

          return withEntityRef(
            {
              id: formatTaskRef(session.projectSlug, newNumber),
            },
            { kind: "task", taskDbId: taskId },
          );
        },
        // Account and project precede the session task the fence locks.
        { beforeTaskLock: (tx) => lockNormalTaskCreation(tx, session.projectId) },
      );
    },
  );

  const managerFillTaskDetailsInputSchema =
    session.source === "runtime"
      ? z
          .strictObject({
            task_id: taskRefInputSchema.describe("Canonical task ref"),
            title: taskTitleSchema.describe("Short one-sentence title"),
            content: taskContentSchema.optional(),
            content_path: agentFilePathInputSchema.optional(),
          })
          .refine(
            (input) => hasExactlyOneInput(input.content, input.content_path),
            "Exactly one of content or content_path is required",
          )
      : z.strictObject({
          task_id: taskRefInputSchema.describe("Canonical task ref"),
          title: taskTitleSchema.describe("Short one-sentence title"),
          content: taskContentSchema.describe("What needs to be done, in markdown"),
        });
  server.registerTool(
    "fill_task_details",
    {
      description:
        "Fill in task details for a brief-only task. Use this when a task was created from a brief and needs title and content populated before it can be started. The task's slug was already set at creation and cannot be changed here.",
      inputSchema: managerFillTaskDetailsInputSchema,
    },
    async (rawInput: {
      task_id: string;
      title: string;
      content?: string;
      content_path?: string;
    }) => {
      const { task_id, title } = rawInput;
      const content = requireInlineInput(
        rawInput.content,
        "content_path" in rawInput ? rawInput.content_path : undefined,
        "content_path",
      );
      return runMutationTool("fill_task_details", { task_id, title, content }, async (db) => {
        // Shares the kind gate with the other task tools — resolving by
        // number alone reached `kind='manager'` rows, which have no brief but
        // are not the manager's to rewrite either.
        const task = await resolveOperableTask(db, session.projectId, session.projectSlug, task_id);
        await commitSetupTaskEdit(
          db,
          {
            projectId: session.projectId,
            taskId: task.id,
            title,
            content,
            requireSetup: true,
            requireBrief: true,
            projectSupportsDeliverable: () => true,
          },
          {
            beforeCommit: async (tx) => {
              await associateWireframeReferencesInTransaction(tx, {
                kind: "author_controlled_wireframe_text",
                markdown: content,
                taskId: task.id,
                actor: { kind: "agent" },
              });
            },
          },
        );
        return { ok: true, title };
      });
    },
  );

  const managerUpdateTaskInputSchema =
    session.source === "runtime"
      ? z
          .strictObject({
            task_id: taskRefInputSchema.describe("Canonical task ref"),
            title: taskTitleSchema.optional(),
            content: taskUpdateContentSchema.optional(),
            content_path: agentFilePathInputSchema.optional(),
            brief: z
              .string()
              .max(65535)
              .optional()
              .describe("Brief — short description that seeded the task"),
          })
          .refine(
            (input) => hasAtMostOneInput(input.content, input.content_path),
            "content and content_path are mutually exclusive",
          )
      : z.strictObject({
          task_id: taskRefInputSchema.describe("Canonical task ref"),
          title: taskTitleSchema.optional(),
          content: taskUpdateContentSchema.optional(),
          brief: z
            .string()
            .max(65535)
            .optional()
            .describe("Brief — short description that seeded the task"),
        });
  server.registerTool(
    "update_task",
    {
      description:
        "Update a task's or goal's title/content/brief. Only allowed when it is in the `setup` phase (still in the backlog) — once it starts, its coordinator owns it.",
      inputSchema: managerUpdateTaskInputSchema,
    },
    async (rawInput: {
      task_id: string;
      title?: string;
      content?: string;
      content_path?: string;
      brief?: string;
    }) => {
      const input = {
        task_id: rawInput.task_id,
        title: rawInput.title,
        content: optionalInlineInput(
          rawInput.content,
          "content_path" in rawInput ? rawInput.content_path : undefined,
          "content_path",
        ),
        brief: rawInput.brief,
      };
      return runMutationTool("update_task", input, async (db) => {
        const t = await resolveOperableTask(
          db,
          session.projectId,
          session.projectSlug,
          input.task_id,
        );
        if (input.title === undefined && input.content === undefined && input.brief === undefined) {
          throw new McpToolError("no fields to update");
        }
        await commitSetupTaskEdit(
          db,
          {
            projectId: session.projectId,
            taskId: t.id,
            title: input.title,
            content: input.content,
            brief: input.brief,
            requireSetup: true,
            projectSupportsDeliverable: () => true,
          },
          {
            beforeCommit: async (tx) => {
              for (const markdown of [input.content, input.brief]) {
                if (markdown === undefined) continue;
                await associateWireframeReferencesInTransaction(tx, {
                  kind: "author_controlled_wireframe_text",
                  markdown,
                  taskId: t.id,
                  actor: { kind: "agent" },
                });
              }
            },
          },
        );
        return withEntityRef({ ok: true as const }, { kind: "task", taskDbId: t.id });
      });
    },
  );

  server.registerTool(
    "cancel_task",
    {
      description:
        "Cancel a backlog task. Required cleanup is queued; cancelling a goal queues closure of its still-open descendants. To cancel a planning or running task, ask the user to do it from the UI.",
      inputSchema: {
        task_id: taskRefInputSchema.describe("Canonical task ref"),
      },
    },
    async (input, extra) =>
      runMutationTool(
        "cancel_task",
        input,
        async (db) => {
          const t = await resolveOperableTask(
            db,
            session.projectId,
            session.projectSlug,
            input.task_id,
          );
          const commandId = mcpToolCommandId(session, "cancel_task", extra.requestId);
          if (
            await hasExactTerminalCommandReplay(db, {
              taskId: t.id,
              commandId,
              ingress: "mcp_agent",
              actionOwner: { ownerKind: "task", ownerId: null },
              proposal: {
                type: "close",
                fromPhase: "setup",
                closure: { outcome: "abandoned", cause: "agent" },
              },
            })
          ) {
            return withEntityRef({ ok: true as const }, { kind: "task", taskDbId: t.id });
          }
          const state = await resolveTaskState(db, t.id);
          if (state?.phase !== "setup") {
            throw new McpToolError(
              `Task ${input.task_id} cannot be cancelled (phase: ${state?.phase ?? "missing"}, required: setup)`,
            );
          }
          await cancelCreatedTask(db, {
            task: t,
            projectId: session.projectId,
            agentId: session.agentId,
            identity: {
              commandId,
              ingress: "mcp_agent",
            },
          });
          return withEntityRef({ ok: true as const }, { kind: "task", taskDbId: t.id });
        },
        cancellationCanvasPrelock(session, input.task_id),
      ),
  );

  /* ——— Memory Kinds ——— */

  server.registerTool(
    "create_memory_kind",
    {
      description:
        "Create a new memory kind for the project. Kinds categorize memories and guide granularity.",
      inputSchema: {
        name: memoryKindNameSchema.describe("Kind name (lowercase letters and hyphens only)"),
        description: memoryKindDescriptionSchema.describe(
          "What this kind represents and granularity guidance",
        ),
      },
    },
    async (input) =>
      runProjectMutationTool("create_memory_kind", input, async (db) => {
        if (input.name === UNC_KIND_NAME) {
          throw new McpToolError(
            "'unc' is a reserved kind, managed automatically at project creation.",
          );
        }
        const id = ulid();
        try {
          await db.transaction(async (tx) => {
            await tx.insert(memoryKinds).values({
              id,
              projectId: session.projectId,
              name: input.name,
              description: input.description,
            });
          });
        } catch (error) {
          if (error instanceof Error && isUniqueViolation(error)) {
            throw new McpToolError(
              `A memory kind named "${input.name}" already exists in this project.`,
            );
          }
          throw error;
        }
        return { name: input.name };
      }),
  );

  server.registerTool(
    "update_memory_kind",
    {
      description: "Update a memory kind's description by name.",
      inputSchema: {
        name: z.string().min(1).describe("Kind name to update"),
        description: memoryKindDescriptionSchema.describe("New description"),
      },
    },
    async (input) =>
      runMutationTool("update_memory_kind", input, async (db) => {
        const rows = await db
          .select()
          .from(memoryKinds)
          .where(
            and(eq(memoryKinds.projectId, session.projectId), eq(memoryKinds.name, input.name)),
          )
          .limit(1);
        if (!rows[0]) throw new McpToolError(`kind "${input.name}" not found`);
        await db
          .update(memoryKinds)
          .set({ description: input.description })
          .where(eq(memoryKinds.id, rows[0].id));
        return { ok: true };
      }),
  );

  server.registerTool(
    "delete_memory_kind",
    {
      description: "Delete a memory kind by name. Fails if memories still use this kind.",
      inputSchema: {
        name: z.string().min(1).describe("Kind name to delete"),
      },
    },
    async (input) =>
      runProjectMutationTool("delete_memory_kind", input, async (db) => {
        if (input.name === UNC_KIND_NAME) {
          throw new McpToolError("'unc' is a reserved kind and cannot be deleted.");
        }
        const [kind] = await db
          .select()
          .from(memoryKinds)
          .where(
            and(eq(memoryKinds.projectId, session.projectId), eq(memoryKinds.name, input.name)),
          )
          .limit(1);
        if (!kind) throw new McpToolError(`kind "${input.name}" not found`);
        try {
          await db.transaction(async (tx) => {
            await tx.delete(memoryKinds).where(eq(memoryKinds.id, kind.id));
          });
        } catch (error) {
          const code = describeDbError(error)?.code;
          // A referencing foreign key can report restrict_violation or foreign_key_violation.
          if (code === "23001" || code === "23503") {
            throw new McpToolError(
              `cannot delete kind "${input.name}" — memories still reference it. Delete or reassign those memories first.`,
            );
          }
          throw error;
        }
        return { ok: true };
      }),
  );
}
