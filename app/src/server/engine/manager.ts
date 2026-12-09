import { aggregateAvailableAdapters } from "@/lib/available-adapters";
import { listAccountRuntimeCatalogs } from "@/server/runtime/account-catalog";
import fs from "node:fs";
import path from "node:path";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { memoryKinds, projects, roles, workflows, workflowRoles } from "@/server/db/schema";
import {
  applyMemorySpans,
  formatMemoryKindsBlock,
  renderInitialMemorySection,
  loadUncSummary,
} from "@/server/engine/lifecycle";
import { joinPromptParts, type PromptPart } from "@/server/engine/prompt-parts";
import { DIAGRAMS_GUIDANCE } from "@/server/engine/prompts/diagrams";
import { listMemoryEnabledLinkedProjects } from "@/server/engine/memory/read-scope";
import {
  formatLinkedRepoPromptBlock,
  type LinkedRepoWorkspace,
} from "@/server/engine/linked-repos";

/** Name of the role every project creates for its manager. */
export const MANAGER_ROLE_NAME = "Manager";
/** Agent config of the Manager role a new project creates. */
export const MANAGER_DEFAULT_AGENT = { type: "claude", model: "opus" } as const;

export const MANAGER_SYSTEM_PROMPT = fs.readFileSync(
  path.join(process.cwd(), "src/server/engine/prompts/manager.md"),
  "utf-8",
);
export const MANAGER_DOCUMENT_GUIDANCE_MARKER = "<!-- unc:manager-document-guidance -->";
export const MANAGER_DOCUMENT_GUIDANCE = fs
  .readFileSync(path.join(process.cwd(), "src/server/engine/prompts/manager.documents.md"), "utf-8")
  .trim();

/** Document and diagrams guidance, placed at the marker in `manager.md`. */
export function managerDocumentGuidance(): string {
  return `${MANAGER_DOCUMENT_GUIDANCE}\n\n${DIAGRAMS_GUIDANCE}`;
}

/**
 * The built-in Manager instructions. The Manager role's own prompt holds only
 * the project's additions, which the coordinator prompt renders as its role.
 */
export function composeManagerSystemPrompt(): string {
  return MANAGER_SYSTEM_PROMPT.replace(MANAGER_DOCUMENT_GUIDANCE_MARKER, managerDocumentGuidance());
}

export type ManagerPromptPartId =
  | "template"
  | "project"
  | "linkedRepos"
  | "roles"
  | "workflows"
  | "availableModels"
  | "memory"
  | "systemMemories";

export interface ManagerPromptInput {
  memoryEnabled: boolean;
  projectSlug: string;
  projectDescription: string | null;
  linkedRepos: readonly LinkedRepoWorkspace[];
  /** `formatManagerRolesBlock` output. */
  rolesBlock: string;
  /** `formatManagerWorkflowsBlock` output. */
  workflowsBlock: string;
  /** `formatAvailableModelsBlock` output. */
  modelsBlock: string;
  /** `formatMemoryKindsBlock` output. */
  kindsBlock: string;
  memoryLinkedProjects: readonly { slug: string }[];
  /** `loadUncSummary` output for the manager audience. */
  uncBlock: string;
}

/** The project's non-manager roles with their agent config and a prompt excerpt. */
export function formatManagerRolesBlock(
  roleRows: readonly {
    name: string;
    description: string;
    agent: { type: string; model: string };
    systemPrompt: string;
  }[],
): string {
  if (roleRows.length === 0) return "(none)";
  return roleRows
    .map(
      (r) =>
        `- ${r.name} (${r.description}) [${r.agent.type}/${r.agent.model}]: ${r.systemPrompt.slice(0, 200)}`,
    )
    .join("\n");
}

/** The project's non-manager workflows by coordinator and worker role names. */
export function formatManagerWorkflowsBlock(
  workflowRows: readonly { name: string; coordinator: string; workers: readonly string[] }[],
): string {
  if (workflowRows.length === 0) return "(none)";
  return workflowRows
    .map((wf) => `- ${wf.name}: coordinator=${wf.coordinator}, workers=[${wf.workers.join(", ")}]`)
    .join("\n");
}

/** Adapters and models the account's runtimes offer. */
export function formatAvailableModelsBlock(
  adapters: readonly { id: string; models: readonly { id: string }[] }[],
): string {
  if (adapters.length === 0) return "(no runtimes)";
  return adapters
    .map((adapter) => `- ${adapter.id}: ${adapter.models.map((model) => model.id).join(", ")}`)
    .join("\n");
}

/**
 * The manager context a coordinator with manager authority receives first:
 * the built-in Manager instructions, the project's configuration surface, and
 * the manager's MCP-dialect memory sections. Rules, read-only memories, the
 * user handle, adapter guidance and the Manager role's prompt additions come
 * once, from the coordinator prompt.
 */
export function managerPromptParts(input: ManagerPromptInput): PromptPart<ManagerPromptPartId>[] {
  const description = input.projectDescription?.trim();
  return [
    {
      id: "template",
      text: applyMemorySpans(composeManagerSystemPrompt(), input.memoryEnabled),
    },
    // The project description, same injection as the coordinator/worker prompts
    // get via `buildSharedContext` — the manager needs it MOST, since it is the
    // agent that decides what work exists and who does it.
    {
      id: "project",
      text: [
        "[project]",
        `Slug: ${input.projectSlug}`,
        ...(description ? [`Description: ${description}`] : []),
      ].join("\n"),
    },
    { id: "linkedRepos", text: formatLinkedRepoPromptBlock(input.linkedRepos) },
    { id: "roles", text: `[roles]\n${input.rolesBlock}` },
    { id: "workflows", text: `[workflows]\n${input.workflowsBlock}` },
    { id: "availableModels", text: `[available models]\n${input.modelsBlock}` },
    {
      id: "memory",
      text: renderInitialMemorySection({
        memoryEnabled: input.memoryEnabled,
        kindsBlock: input.kindsBlock,
        linkedProjects: [...input.memoryLinkedProjects],
        usage: "param",
      }),
    },
    {
      id: "systemMemories",
      text: input.memoryEnabled ? `[unc system memories]\n${input.uncBlock}` : "",
    },
  ];
}

export async function buildManagerContext(
  db: AppDb,
  opts: {
    projectId: string;
    /**
     * Read-only checkouts the runtime will place in this manager's workspace,
     * resolved by the SPAWN SITE and passed in rather than re-resolved here:
     * the spawn site owns the resolved checkouts and corresponding prompt.
     */
    linkedRepos?: readonly LinkedRepoWorkspace[];
  },
): Promise<string> {
  const project = (
    await db.select().from(projects).where(eq(projects.id, opts.projectId)).limit(1)
  )[0];

  const roleRows = await db
    .select()
    .from(roles)
    .where(and(eq(roles.projectId, opts.projectId), isNull(roles.deletedAt)));

  const managerRoleId = project?.managerRoleId;

  const wfRows = await db
    .select()
    .from(workflows)
    .where(
      and(
        eq(workflows.projectId, opts.projectId),
        eq(workflows.isManagerWorkflow, false),
        isNull(workflows.deletedAt),
      ),
    );
  const workflowRows = [];
  for (const wf of wfRows) {
    const wrRows = await db
      .select({ roleId: workflowRoles.roleId })
      .from(workflowRoles)
      .where(eq(workflowRoles.workflowId, wf.id));
    workflowRows.push({
      name: wf.name,
      coordinator: roleRows.find((r) => r.id === wf.coordinatorRoleId)?.name ?? "?",
      workers: wrRows.flatMap((wr) => roleRows.find((r) => r.id === wr.roleId)?.name ?? []),
    });
  }

  const runtimeCatalogs = project ? await listAccountRuntimeCatalogs(db, project.accountId) : [];

  const kindRows = await db
    .select({ name: memoryKinds.name, description: memoryKinds.description })
    .from(memoryKinds)
    .where(eq(memoryKinds.projectId, opts.projectId))
    .orderBy(asc(memoryKinds.name));

  return joinPromptParts(
    managerPromptParts({
      // `memoryEnabled` defaults true for a missing project row, consistent
      // with `isMemoryEnabledForTask`'s same fallback.
      memoryEnabled: project?.memoryEnabled ?? true,
      projectSlug: project?.slug ?? "?",
      projectDescription: project?.description ?? null,
      linkedRepos: opts.linkedRepos ?? [],
      rolesBlock: formatManagerRolesBlock(roleRows.filter((r) => r.id !== managerRoleId)),
      workflowsBlock: formatManagerWorkflowsBlock(workflowRows),
      modelsBlock: formatAvailableModelsBlock(aggregateAvailableAdapters(runtimeCatalogs)),
      kindsBlock: formatMemoryKindsBlock(
        kindRows.map((kind) => ({ ...kind, projectSlug: project?.slug ?? "?" })),
        false,
      ),
      memoryLinkedProjects: await listMemoryEnabledLinkedProjects(db, opts.projectId),
      uncBlock: await loadUncSummary(db, opts.projectId, "manager"),
    }),
  );
}
