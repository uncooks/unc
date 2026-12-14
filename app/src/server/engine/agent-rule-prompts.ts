import { hasManagerAuthority, managerAuthorityRole } from "@/lib/manager-authority";
import { and, asc, eq, inArray, or, sql, type SQLWrapper } from "drizzle-orm";
import {
  selectMatchingProjectItems,
  stableCommandGuardrailUnion,
  type CommandGuardrailPolicy,
} from "@/lib/agent-rules";
import type { AgentAudience } from "@/lib/guardrails";
import { markdownFence } from "@/lib/markdown-fence";
import type { AgentPromptSnapshotFingerprint } from "@/server/db/json-types";
import type { AppDb } from "@/server/db/client";
import {
  agentRules,
  agents,
  projectCommandGuardrails,
  projectLinks,
  memoryKinds,
  memories,
  projects,
  roles,
  tasks,
  type TaskKind,
} from "@/server/db/schema";
import { UNC_KIND_NAME } from "@/server/engine/prompts/unc";
import { MemoryReadScopeError } from "@/server/engine/memory/read-scope";
import { projectAccessSql } from "@/server/db/normal-work-authority";

export interface AgentAudienceFacts {
  isManager: boolean;
  isCoordinator: boolean;
  isValidator: boolean;
  taskKind: TaskKind;
}

/** Classify every runtime agent into exactly one prompt/policy audience. */
export function classifyAgentAudience(facts: AgentAudienceFacts): AgentAudience {
  if (facts.isManager) return "manager";
  if (facts.isCoordinator) {
    if (facts.taskKind === "goal") return "goalie";
    if (facts.taskKind === "collab") return "collab";
    return "coordinator";
  }
  return facts.isValidator ? "validator" : "worker";
}

export async function loadAgentAudience(db: AppDb, agentId: number): Promise<AgentAudience> {
  const rows = await db
    .select({
      managerRoleId: projects.managerRoleId,
      roleId: agents.roleId,
      wireName: agents.wireName,
      source: agents.source,
      isValidator: roles.isValidator,
      taskKind: tasks.kind,
      workflowId: tasks.workflowId,
    })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(roles, eq(roles.id, agents.roleId))
    .where(eq(agents.id, agentId))
    .limit(1);
  const row = rows[0];
  if (!row) throw new Error("Cannot classify prompt audience for missing agent");
  return classifyAgentAudience({
    isManager: hasManagerAuthority({
      ...row,
      role: managerAuthorityRole(row),
    }),
    isCoordinator: row.wireName === "coordinator",
    isValidator: row.isValidator,
    taskKind: row.taskKind,
  });
}

/**
 * Resolve the additive native-command deny policy for one prepared launch identity.
 * Executable policy is owned exclusively by the host project; projected projects
 * contribute prompt rules, never native command restrictions.
 */
export async function loadProjectCommandGuardrailPolicy(
  db: AppDb,
  opts: { projectId: string; fingerprint: AgentPromptSnapshotFingerprint },
): Promise<CommandGuardrailPolicy> {
  const rows = await db
    .select({
      id: projectCommandGuardrails.id,
      position: projectCommandGuardrails.position,
      modelMatch: projectCommandGuardrails.modelMatch,
      audienceMask: projectCommandGuardrails.audienceMask,
      enabled: projectCommandGuardrails.enabled,
      commandPrefix: projectCommandGuardrails.commandPrefix,
      name: projectCommandGuardrails.name,
      reason: projectCommandGuardrails.reason,
    })
    .from(projectCommandGuardrails)
    .where(eq(projectCommandGuardrails.projectId, opts.projectId))
    .orderBy(asc(projectCommandGuardrails.position), asc(projectCommandGuardrails.id));
  return resolveProjectCommandGuardrailPolicy(rows, opts.fingerprint);
}

type CommandGuardrailRow = Pick<
  typeof projectCommandGuardrails.$inferSelect,
  | "id"
  | "position"
  | "modelMatch"
  | "audienceMask"
  | "enabled"
  | "commandPrefix"
  | "name"
  | "reason"
>;

/** Ordered native policy rows for a DB-only launch preparation. */
export function projectCommandGuardrailRowsSql(projectId: SQLWrapper | string) {
  return sql<CommandGuardrailRow[]>`(SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id', project_command_guardrails.id, 'position', project_command_guardrails.position,
    'modelMatch', project_command_guardrails.model_match, 'audienceMask', project_command_guardrails.audience_mask,
    'enabled', project_command_guardrails.enabled, 'commandPrefix', project_command_guardrails.command_prefix,
    'name', project_command_guardrails.name, 'reason', project_command_guardrails.reason
  ) ORDER BY project_command_guardrails.position, project_command_guardrails.id), '[]'::jsonb)
  FROM project_command_guardrails WHERE project_command_guardrails.project_id = ${projectId})`;
}

export function resolveProjectCommandGuardrailPolicy(
  rows: readonly CommandGuardrailRow[],
  fingerprint: AgentPromptSnapshotFingerprint,
): CommandGuardrailPolicy {
  const policy = stableCommandGuardrailUnion(
    [rows],
    fingerprint.audience,
    fingerprint.agentConfig.model,
  );
  if (policy.commandPrefixes.length > 64) {
    throw new Error("Resolved command guardrail policy exceeds the runtime limit of 64 prefixes");
  }
  return policy;
}

interface PromptRuleRow {
  id: string;
  projectId: string;
  projectSlug: string;
  name: string;
  content: string;
  modelMatch: string;
  audienceMask: number;
  enabled: boolean;
  position: number;
}

export async function loadMatchingAgentRules(
  db: AppDb,
  opts: {
    hostProjectId: string;
    accountId: string;
    projectedProjectId?: string | null;
    audience: AgentAudience;
    model: string;
  },
): Promise<PromptRuleRow[]> {
  return (await loadAgentRuleContext(db, opts)).rules;
}

/** Resolve the authorized prompt projection once for rules and shared context. */
export async function loadAgentRuleContext(
  db: AppDb,
  opts: Parameters<typeof loadMatchingAgentRules>[1],
  memoryVisibility?: number,
) {
  const primaryId = opts.projectedProjectId ?? opts.hostProjectId;
  const projectIds = [...new Set([primaryId, opts.hostProjectId])];
  const rows = await db
    .select({
      project: { id: projects.id, slug: projects.slug, description: projects.description },
      linkedDescriptions:
        memoryVisibility === undefined
          ? sql<{ id: string; slug: string; description: string | null }[]>`'[]'::jsonb`
          : sql<
              { id: string; slug: string; description: string | null }[]
            >`CASE WHEN projects.id = ${primaryId} THEN
          (SELECT coalesce(jsonb_agg(jsonb_build_object('id', linked.id, 'slug', linked.slug, 'description', linked.description)), '[]'::jsonb)
           FROM project_links edge JOIN projects linked ON linked.id = edge.target_project_id
           WHERE edge.account_id = ${opts.accountId} AND edge.source_project_id = projects.id
             AND EXISTS (SELECT 1 FROM project_links host_grant
               WHERE host_grant.account_id = ${opts.accountId} AND host_grant.source_project_id = ${opts.hostProjectId}
                 AND host_grant.target_project_id = linked.id)) ELSE '[]'::jsonb END`,
      memoryLinkedProjects:
        memoryVisibility === undefined
          ? sql<{ id: string; slug: string }[]>`'[]'::jsonb`
          : sql<{ id: string; slug: string }[]>`CASE WHEN projects.id = ${primaryId} THEN
          (SELECT coalesce(jsonb_agg(to_jsonb(enabled_link)), '[]'::jsonb) FROM (
            SELECT linked.id, linked.slug FROM project_links edge JOIN projects linked ON linked.id = edge.target_project_id
            WHERE edge.source_project_id = ${opts.hostProjectId} AND linked.memory_enabled
              AND ${projectAccessSql(sql`linked.id`)} AND ${projectAccessSql(opts.hostProjectId)} LIMIT 20
          ) enabled_link) ELSE '[]'::jsonb END`,
      rules: sql<PromptRuleRow[]>`(SELECT coalesce(jsonb_agg(jsonb_build_object(
        'id', agent_rules.id, 'projectId', agent_rules.project_id, 'projectSlug', projects.slug,
        'name', agent_rules.name, 'content', agent_rules.content, 'modelMatch', agent_rules.model_match,
        'audienceMask', agent_rules.audience_mask, 'enabled', agent_rules.enabled, 'position', agent_rules.position
      ) ORDER BY agent_rules.position, agent_rules.id), '[]'::jsonb)
        FROM ${agentRules} WHERE agent_rules.project_id = projects.id)`,
      kinds:
        memoryVisibility === undefined
          ? sql<{ name: string; description: string }[]>`'[]'::jsonb`
          : sql<
              { name: string; description: string }[]
            >`(SELECT coalesce(jsonb_agg(jsonb_build_object(
          'name', memory_kinds.name, 'description', memory_kinds.description
        ) ORDER BY memory_kinds.name), '[]'::jsonb)
          FROM ${memoryKinds} WHERE memory_kinds.project_id = projects.id)`,
      readOnlyMemories:
        memoryVisibility === undefined
          ? sql<{ seq: number; description: string; content: string }[]>`'[]'::jsonb`
          : sql<
              { seq: number; description: string; content: string }[]
            >`(SELECT coalesce(jsonb_agg(jsonb_build_object(
          'seq', memories.seq, 'description', memories.description, 'content', memories.content)), '[]'::jsonb)
          FROM ${memories} WHERE memories.project_id = projects.id AND memories.read_only
            AND memories.migrated_to_rule_at IS NULL AND (memories.visibility & ${memoryVisibility}) <> 0)`,
      uncMemories:
        memoryVisibility === undefined
          ? sql<{ seq: number; description: string }[]>`'[]'::jsonb`
          : sql<
              { seq: number; description: string }[]
            >`(SELECT coalesce(jsonb_agg(jsonb_build_object(
          'seq', memories.seq, 'description', memories.description) ORDER BY memories.seq), '[]'::jsonb)
          FROM ${memories} JOIN ${memoryKinds} ON memory_kinds.id = memories.kind_id
          WHERE memories.project_id = projects.id AND memory_kinds.name = ${UNC_KIND_NAME}
            AND memories.migrated_to_rule_at IS NULL AND (memories.visibility & ${memoryVisibility}) <> 0)`,
    })
    .from(projects)
    .where(
      and(
        inArray(projects.id, projectIds),
        eq(projects.accountId, opts.accountId),
        projectAccessSql(projects.id),
        projectAccessSql(opts.hostProjectId),
        or(
          eq(projects.id, opts.hostProjectId),
          sql`EXISTS (SELECT 1 FROM ${projectLinks}
          WHERE project_links.account_id = ${opts.accountId}
            AND project_links.source_project_id = ${opts.hostProjectId}
            AND project_links.target_project_id = projects.id)`,
        ),
      ),
    );
  const readProjects = projectIds.map((id) => {
    const project = rows.find((row) => row.project.id === id)?.project;
    if (!project) throw new MemoryReadScopeError("Memory project is unavailable");
    return { id: project.id, slug: project.slug, projected: id !== opts.hostProjectId };
  });
  const byProject = new Map<string, PromptRuleRow[]>();
  for (const row of rows) byProject.set(row.project.id, row.rules);
  const rules = selectMatchingProjectItems(
    readProjects.map((project) => byProject.get(project.id) ?? []),
    opts.audience,
    opts.model,
  );
  return { readProjects, rules, rulesBlock: renderAgentRulesBlock(rules), projectContext: rows };
}

function flattenRuleLabel(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

/** Render all selected rules inside one deterministic, provenance-labelled block. */
export function renderAgentRulesBlock(rules: readonly PromptRuleRow[]): string {
  if (rules.length === 0) return "";
  const rendered = rules.map((rule) => {
    const fence = markdownFence(rule.content);
    return [
      `### ${flattenRuleLabel(rule.projectSlug)}/${flattenRuleLabel(rule.name)} (${rule.id})`,
      `${fence}markdown`,
      rule.content,
      fence,
    ].join("\n");
  });
  return `## Project Rules\n\n${rendered.join("\n\n")}`;
}
